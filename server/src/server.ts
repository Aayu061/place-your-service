import { isSecondStepRequired } from './utils/secondStep.js';
import { app } from './app.js';
import { env } from './config/env.js';
import { logger } from './utils/logger.js';
import { Server } from 'node:http';
import { startReportEmailDeliveryWorker } from './services/reportEmail.service.js';
import { emailOutboxService } from './services/email/emailOutbox.service.js';
import { operationsService } from './services/operations.service.js';
import { telemetryLogService } from './services/telemetryLog.service.js';
import { requestMetrics } from './services/requestMetrics.service.js';
import { outboxService } from './services/outbox.service.js';
import { customerAccountService } from './services/customerAccount.service.js';
import { warrantyVisitsService } from './services/warrantyVisits.service.js';
import { privacyHousekeepingService } from './services/privacyHousekeeping.service.js';
import { registerCustomerNotifier } from './services/notifications/customerNotifier.js';
import { registerEssRevalidate } from './services/notifications/essRevalidate.js';
import { registerEnquiryHandover } from './services/marketplace/enquiryHandover.js';
import { sellerNotificationsService } from './services/marketplace/sellerNotifications.service.js';

let server: Server | null = null;
let reportEmailWorker: NodeJS.Timeout | null = null;
let outboxEmailWorker: NodeJS.Timeout | null = null;
let notificationWorker: NodeJS.Timeout | null = null;
let outboundEventWorker: NodeJS.Timeout | null = null;
let latencyWorker: NodeJS.Timeout | null = null;
let warrantyVisitsWorker: NodeJS.Timeout | null = null;

/** Free warranty visits for ACs saved before PYS planned them, or whose visits could not be made at the time. */
function planWarrantyVisits(): void {
  void warrantyVisitsService.planMissing().catch((error) => logger.error('Planning warranty visits failed', {
    error: error instanceof Error ? error.message : 'Unknown worker error',
  }));
}

function startServer(): void {
  const port = env.PORT;

  server = app.listen(port, '0.0.0.0', () => {
    logger.info(`Place Your Service API server started`, {
      port,
      environment: env.NODE_ENV,
      staffSecondStep: isSecondStepRequired() ? 'on' : 'off',
      pid: process.pid,
    });
    reportEmailWorker = startReportEmailDeliveryWorker();
    outboxEmailWorker = setInterval(() => {
      void emailOutboxService.processPending().catch((error) => logger.error('Unified email outbox worker failed', {
        error: error instanceof Error ? error.message : 'Unknown worker error',
      }));
    }, 60 * 1000);
    outboxEmailWorker.unref();
    notificationWorker = setInterval(() => {
      void operationsService.generateNotifications().catch((error) => logger.error('Scheduled notification generation failed', {
        error: error instanceof Error ? error.message : 'Unknown worker error',
      }));
      void emailOutboxService.runAmcExpiryReminders().catch((error) => logger.error('AMC expiry reminder worker failed', {
        error: error instanceof Error ? error.message : 'Unknown worker error',
      }));
      // S14 R2.4: "your price is late" messages. Never throws; does nothing while the seller area is off.
      void sellerNotificationsService.notifyLatePrices();
    }, 10 * 60 * 1000);
    notificationWorker.unref();
    registerCustomerNotifier();
    registerEssRevalidate();
    registerEnquiryHandover();
    let housekeepingTick = 0;
    outboundEventWorker = setInterval(() => {
      void outboxService.processPending().catch((error) => logger.error('Outbound event worker failed', {
        error: error instanceof Error ? error.message : 'Unknown worker error',
      }));
      housekeepingTick = (housekeepingTick + 1) % 20;
      if (housekeepingTick === 0) {
        void outboxService.housekeeping();
        void customerAccountService.purgeOldSignInData().catch(() => logger.warn('Website sign-in housekeeping failed'));
        // S12 / E2: internet-address fingerprints are kept only as long as they are needed.
        void privacyHousekeepingService.purgeOldIpFingerprints().catch(() => logger.warn('Fingerprint housekeeping failed'));
        // Rejected website requests are deleted 30 days after the rejection.
        void privacyHousekeepingService.purgeRejectedRequests().catch(() => logger.warn('Rejected request housekeeping failed'));
        // Cancelled service requests are deleted 30 days after the cancelling.
        void privacyHousekeepingService.purgeCancelledRequests().catch(() => logger.warn('Cancelled request housekeeping failed'));
      }
    }, 30 * 1000);
    outboundEventWorker.unref();
    latencyWorker = setInterval(() => requestMetrics.checkAlerts(), 60 * 1000);
    latencyWorker.unref();
    planWarrantyVisits();
    warrantyVisitsWorker = setInterval(planWarrantyVisits, 6 * 60 * 60 * 1000);
    warrantyVisitsWorker.unref();
    void operationsService.generateNotifications().catch((error) => logger.error('Initial notification generation failed', {
      error: error instanceof Error ? error.message : 'Unknown worker error',
    }));
  });

  // Graceful shutdown handling
  const shutdown = (signal: string) => {
    logger.info(`Received ${signal}. Initiating graceful shutdown...`);
    if (reportEmailWorker) clearInterval(reportEmailWorker);
    if (outboxEmailWorker) clearInterval(outboxEmailWorker);
    if (notificationWorker) clearInterval(notificationWorker);
    if (outboundEventWorker) clearInterval(outboundEventWorker);
    if (latencyWorker) clearInterval(latencyWorker);
    if (warrantyVisitsWorker) clearInterval(warrantyVisitsWorker);

    if (server) {
      server.close((err) => {
        if (err) {
          logger.error('Error during HTTP server shutdown', { error: err.message });
          process.exit(1);
        }
        logger.info('HTTP server closed successfully. Process exiting.');
        process.exit(0);
      });

      // Force shutdown after 10 seconds if hanging
      setTimeout(() => {
        logger.error('Graceful shutdown timeout exceeded. Forcefully terminating process.');
        process.exit(1);
      }, 10000).unref();
    } else {
      process.exit(0);
    }
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  process.on('unhandledRejection', (reason) => {
    const errorMsg = reason instanceof Error ? reason.message : String(reason);
    const errorStack = reason instanceof Error ? reason.stack : undefined;
    logger.error('Unhandled Promise Rejection detected', { reason: errorMsg });
    void telemetryLogService.recordCrash({
      service: 'PYS',
      errorName: 'UnhandledPromiseRejection',
      message: errorMsg,
      stack: errorStack,
    });
  });

  process.on('uncaughtException', async (error) => {
    logger.error('Uncaught Exception detected. Terminating process.', {
      error: error.message,
      stack: error.stack,
    });
    try {
      await telemetryLogService.recordCrash({
        service: 'PYS',
        errorName: error.name || 'UncaughtException',
        message: error.message,
        stack: error.stack,
      });
    } catch {
      // Ignore fallback failures during terminal shutdown
    }
    process.exit(1);
  });
}

// Start if not loaded in test runner
if (process.env.NODE_ENV !== 'test') {
  startServer();
}

export { server, startServer };
