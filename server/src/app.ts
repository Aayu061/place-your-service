import express, { Express } from 'express';
import compression from 'compression';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { env } from './config/env.js';
import { requestIdMiddleware } from './middleware/requestId.js';
import { requestLoggerMiddleware } from './middleware/logger.js';
import { ForbiddenError } from './utils/errors.js';
import { errorHandlerMiddleware, notFoundHandler } from './middleware/errorHandler.js';
import apiV1Router from './routes/index.js';
import webhookRouter from './routes/webhook.routes.js';
import { countByAddress, sellerLimitStores, signInAddressLimiter } from './middleware/sellerLimits.js';

/** The ESS website's per-address limit is this many times the global one (see 6b in createApp). */
export const ESS_RATE_LIMIT_FACTOR = 10;

/** True for /api/v1/ess and anything under it (path without the query). */
export function isEssPath(cleanPath: string): boolean {
  return cleanPath === '/api/v1/ess' || cleanPath.startsWith('/api/v1/ess/');
}

/**
 * Which limit counts a call, from the path Express itself routes by (req.path at app level: no query, and no host when
 * the request target is "http://host/path"). Express ignores letter case and one extra slash at each router, so both
 * are evened out here: no spelling of a path lands in another path's limit.
 */
function limitKindOf(reqPath: string): 'sign-in' | 'seller' | 'ess' | 'global' {
  const path = reqPath.toLowerCase().replace(/\/{2,}/g, '/');
  if (/^\/api\/v1\/ess\/(admin|seller)\/sign-in(\/|$)/.test(path)) return 'sign-in';
  if (/^\/api\/v1\/ess\/seller(\/|$)/.test(path)) return 'seller';
  return isEssPath(path) ? 'ess' : 'global';
}

const TOO_MANY = { code: 'RATE_LIMIT_EXCEEDED', message: 'Too many requests from this IP. Please try again later.' };
const sellerAddressLimiter = countByAddress(sellerLimitStores.sellerAddress, env.RATE_LIMIT_MAX * ESS_RATE_LIMIT_FACTOR, TOO_MANY.code, TOO_MANY.message);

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

        // A refusal, not a fault of this server: 403, so it does not fill the crash list.
        return callback(new ForbiddenError(`CORS blocked: Origin ${origin} not permitted.`));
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

  // 6. Rate limits: every call is counted by exactly one of the limiters below (limitKindOf).
  const globalLimiter = express.Router();
  globalLimiter.use('/api/', rateLimit({
    windowMs: env.RATE_LIMIT_WINDOW_MS,
    max: env.RATE_LIMIT_MAX,
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) => {
      // Health check and readiness endpoints must never be blocked by API rate limiting
      const cleanPath = req.originalUrl.split('?')[0].replace(/\/+$/, '');
      return cleanPath === '/api/v1/health' || cleanPath === '/api/v1/health/ready' || cleanPath === '/health';
    },
    message: { success: false, error: TOO_MANY },
  }));

  // 6b. ESS website (signed server-to-server calls). Every website visitor arrives from the website's few server
  // addresses, so the per-address limit is ESS_RATE_LIMIT_FACTOR times the global one. Signatures, nonces and the
  // per-visitor / per-account limits of each route still apply. A forged request is still bounded by this limit.
  // S14 R2.5: seller paths have their own limit of the same size, and the sign-in paths their own, so neither a busy
  // seller nor sign-in tries can use up the shop's. Those two bound only calls nobody has identified; a verified call
  // is counted per seller user or per visitor instead (sellerLimits.ts). On the sign-in paths the address limit refuses
  // nothing here: only a call that then fails the signature check gets its 429 (integrationAuth.ts).
  const essLimiter = rateLimit({
    windowMs: env.RATE_LIMIT_WINDOW_MS,
    max: env.RATE_LIMIT_MAX * ESS_RATE_LIMIT_FACTOR,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, error: TOO_MANY },
  });
  const limiters = { 'sign-in': signInAddressLimiter, seller: sellerAddressLimiter, ess: essLimiter, global: globalLimiter };
  app.use((req, res, next) => limiters[limitKindOf(req.path)](req, res, next));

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
