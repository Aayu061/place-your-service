import { NextFunction, Request, RequestHandler, Response } from 'express';
import rateLimit, { MemoryStore } from 'express-rate-limit';
import { env } from '../config/env.js';
import { sendError } from '../utils/apiResponse.js';

/**
 * S14 R2.5: one seller cannot slow down the shop. In memory is enough: one server.
 * Created once, here: a limiter made per route would multiply the limits.
 */
export const sellerLimitStores = {
  requests: new MemoryStore(),
  writes: new MemoryStore(),
  uploads: new MemoryStore(),
  signIn: new MemoryStore(),
  /** The seller area's per-address limit (app.ts). */
  sellerAddress: new MemoryStore(),
};

function limiter(store: MemoryStore, windowMs: number, max: number, keyGenerator?: (req: Request) => string, skip?: (req: Request) => boolean) {
  return rateLimit({
    windowMs,
    max,
    store,
    standardHeaders: true,
    legacyHeaders: false,
    ...(keyGenerator ? { keyGenerator } : {}),
    ...(skip ? { skip } : {}),
    handler: (_req: Request, res: Response) => {
      sendError(res, 429, 'SELLER_RATE_LIMITED', 'Too many requests. Please wait a few minutes.');
    },
  });
}

const bySellerUser = (req: Request) => req.sellerActor!.sellerUserId;
const isRead = (req: Request) => req.method === 'GET' || req.method === 'HEAD';

const requests = limiter(sellerLimitStores.requests, env.RATE_LIMIT_WINDOW_MS, env.SELLER_RATE_LIMIT_REQUESTS, bySellerUser);
const writes = limiter(sellerLimitStores.writes, env.RATE_LIMIT_WINDOW_MS, env.SELLER_RATE_LIMIT_WRITES, bySellerUser, isRead);
const uploads = limiter(sellerLimitStores.uploads, env.SELLER_UPLOAD_LIMIT_WINDOW_MS, env.SELLER_RATE_LIMIT_UPLOADS, bySellerUser);

/** Per calling address, for the signed sign-in routes only: they need no session. */
export const signInAddressLimiter = limiter(sellerLimitStores.signIn, env.RATE_LIMIT_WINDOW_MS, env.SIGN_IN_RATE_LIMIT_MAX);

/** Runs after requireSellerUser has set req.sellerActor. `photoUpload`: the route hands out a photo upload link. */
export function applySellerUserLimits(req: Request, res: Response, next: NextFunction, photoUpload = false): void {
  const chain: RequestHandler[] = photoUpload ? [requests, writes, uploads] : [requests, writes];
  const run = (i: number): void => {
    if (i === chain.length) return next();
    chain[i](req, res, (err?: unknown) => (err ? next(err) : run(i + 1)));
  };
  run(0);
}

/** For tests: forgets every count. */
export function resetSellerLimits(): void {
  for (const store of Object.values(sellerLimitStores)) void store.resetAll();
}
