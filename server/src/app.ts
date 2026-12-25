import express, { Express } from 'express';
import compression from 'compression';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit, { MemoryStore } from 'express-rate-limit';
import { env } from './config/env.js';
import { requestIdMiddleware } from './middleware/requestId.js';
import { requestLoggerMiddleware } from './middleware/logger.js';
import { errorHandlerMiddleware, notFoundHandler } from './middleware/errorHandler.js';
import apiV1Router from './routes/index.js';
import webhookRouter from './routes/webhook.routes.js';
import { sellerLimitStores, signInAddressLimiter } from './middleware/sellerLimits.js';

/** The ESS website's per-address limit is this many times the global one (see 6b in createApp). */
export const ESS_RATE_LIMIT_FACTOR = 10;

/** True for /api/v1/ess and anything under it (path without the query). */
export function isEssPath(cleanPath: string): boolean {
  return cleanPath === '/api/v1/ess' || cleanPath.startsWith('/api/v1/ess/');
}

/** The path as Express routes it (any letter case), for choosing which ESS limit counts a request. */
const routedPath = (originalUrl: string) => originalUrl.split('?')[0].toLowerCase();
const isSellerPath = (path: string) => path === '/api/v1/ess/seller' || path.startsWith('/api/v1/ess/seller/');
const isSignInPath = (path: string) => /^\/api\/v1\/ess\/(admin|seller)\/sign-in\//.test(path);

/** A per-address limit for ESS paths, ESS_RATE_LIMIT_FACTOR times the global one. */
function essAddressLimiter(skip: (path: string) => boolean, store?: MemoryStore) {
  return rateLimit({
    windowMs: env.RATE_LIMIT_WINDOW_MS,
    max: env.RATE_LIMIT_MAX * ESS_RATE_LIMIT_FACTOR,
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) => skip(routedPath(req.originalUrl)),
    ...(store ? { store } : {}),
    message: {
      success: false,
      error: { code: 'RATE_LIMIT_EXCEEDED', message: 'Too many requests from this IP. Please try again later.' },
    },
  });
}
const sellerAddressLimiter = essAddressLimiter(isSignInPath, sellerLimitStores.sellerAddress);

export function createApp(): Express {
  const app = express();

  // Trust first proxy hop (Render / Cloudflare / reverse proxy) for accurate IP resolution in express-rate-limit
  app.set('trust proxy', 1);

  // Compress JSON/text API responses while skipping already-compressed binary exports
  app.use(
    compression({
      filter: (req, res) => {
        if (req.headers['x-no-compression']) return false;
        const ct = String(res.getHeader('Content-Type') || '');
        if (ct.includes('spreadsheetml') || ct.includes('octet-stream')) return false;
        return compression.filter(req, res);
      },
    })
  );

  // 1. Security Headers via Helmet
  app.use(
    helmet({
      contentSecurityPolicy: env.NODE_ENV === 'production' ? undefined : false,
      crossOriginEmbedderPolicy: false,
      frameguard: { action: 'deny' },
      xContentTypeOptions: true,
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
      hsts: env.NODE_ENV === 'production' ? { maxAge: 31536000, includeSubDomains: true } : false,
    })
  );

  // 2. CORS Configuration
  const allowedOrigins = env.CORS_ORIGIN.split(',').map((origin) => origin.trim());
  app.use(
    cors({
      origin: (origin, callback) => {
        // Allow requests with no origin (e.g. mobile apps, curl, server-to-server)
        if (!origin) return callback(null, true);

        // Allow configured origins
        if (allowedOrigins.includes(origin) || (env.NODE_ENV !== 'production' && origin.startsWith('http://localhost:'))) {
          return callback(null, true);
        }

        return callback(new Error(`CORS blocked: Origin ${origin} not permitted.`));
      },
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-Id', 'X-API-Key'],
      exposedHeaders: ['X-Request-Id'],
    })
  );

  // 3. Body Parsing
  app.use('/api/v1/webhooks', webhookRouter);

  // Keep the exact bytes so signed integration requests (/api/v1/ess) can be verified.
  app.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        (req as unknown as { rawBody?: Buffer }).rawBody = buf;
      },
    })
  );
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));

  // 4. Request Correlation ID
  app.use(requestIdMiddleware);

  // 5. Request Logging
  app.use(requestLoggerMiddleware);

  // 6. Global Rate Limiter
  const limiter = rateLimit({
    windowMs: env.RATE_LIMIT_WINDOW_MS,
    max: env.RATE_LIMIT_MAX,
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) => {
      // Health check and readiness endpoints must never be blocked by API rate limiting
      const cleanPath = req.originalUrl.split('?')[0].replace(/\/+$/, '');
      if (cleanPath === '/api/v1/health' || cleanPath === '/api/v1/health/ready' || cleanPath === '/health') return true;
      // The ESS website calls from a few shared server addresses for every visitor; it has its own limit below.
      return isEssPath(cleanPath);
    },
    message: {
      success: false,
      error: {
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Too many requests from this IP. Please try again later.',
      },
    },
  });
  app.use('/api/', limiter);

  // 6b. ESS website (signed server-to-server calls). Every website visitor arrives from the website's few server
  // addresses, so the per-address limit is ESS_RATE_LIMIT_FACTOR times the global one. Signatures, nonces and the
  // per-visitor / per-account limits of each route still apply. A forged request is still bounded by this limit.
  // S14 R2.5: seller paths have their own limit of the same size, and the two sign-in paths their own, so neither a
  // busy seller nor sign-in tries can use up the shop's. Seller users are also limited one by one (sellerLimits.ts).
  const essLimiter = essAddressLimiter((path) => isSellerPath(path) || isSignInPath(path));
  app.use('/api/v1/ess', essLimiter);
  app.use('/api/v1/ess/seller', sellerAddressLimiter);
  app.use('/api/v1/ess', (req, res, next) => (isSignInPath(routedPath(req.originalUrl)) ? signInAddressLimiter(req, res, next) : next()));

  // 7. Root service status handlers for platform HTTP/HEAD probes (e.g., Render startup checks)
  app.head('/', (_req, res) => {
    res.status(200).end();
  });
  app.get('/', (_req, res) => {
    res.status(200).json({
      success: true,
      service: 'place-your-service-api',
      status: 'ok',
      health: '/api/v1/health',
    });
  });

  // 8. Versioned API Routes
  app.use('/api/v1', apiV1Router);

  // 9. 404 Not Found Handler
  app.use(notFoundHandler);

  // 10. Centralized Error Handler
  app.use(errorHandlerMiddleware);

  return app;
}

export const app = createApp();
export default app;
