import { NextFunction, Request, RequestHandler, Response } from 'express';
import rateLimit, { MemoryStore, type RateLimitInfo } from 'express-rate-limit';
import { env } from '../config/env.js';
import { isClientIpHash } from '../services/visitorLimits.js';
import { sendError } from '../utils/apiResponse.js';

/**
 * S14 R2.5: request limits for the seller area and the sign-in paths. In memory is enough: one server.
 *
 * Every website visitor and seller arrives from the website's few server addresses, so a count per address is shared by
 * all of them. It bounds only calls nobody has identified: each call is counted there first, and given back once the
 * signature (sign-in paths) or the seller session (seller paths) is verified. From then on it counts for that visitor
 * or that seller user alone, so nobody can use up the limit of the others.
 *
 * Strangers may arrive from that same address too (the hosting proxy decides what req.ip is). So on the sign-in paths a
 * full address refuses nothing by itself: the signature is still checked, and only a call that fails it gets the 429.
 */

/** A count per address from which a call can be given back. */
export class AddressStore extends MemoryStore {
  /** Not for a window that began after the call was counted, never below zero, and all in one step (no await). */
  giveBack(key: string, resetAt: number): void {
    const client = this.current.get(key) ?? this.previous.get(key);
    if (client && client.resetTime.getTime() === resetAt && client.totalHits > 0) client.totalHits--;
  }
}

/** Created once, here: a limiter made per route would multiply the limits. */
export const sellerLimitStores = {
  requests: new MemoryStore(),
  writes: new MemoryStore(),
  uploads: new MemoryStore(),
  /** Sign-in calls not (yet) verified, per address. */
  signIn: new AddressStore(),
  /** Verified sign-in calls, per visitor fingerprint. */
  signInVisitor: new MemoryStore(),
  /** Seller calls without a known seller user (yet), per address (the limiter is in app.ts). */
  sellerAddress: new AddressStore(),
};

const LIMITED = ['SELLER_RATE_LIMITED', 'Too many requests. Please wait a few minutes.'] as const;

/** Where a call was counted by address. The key is kept: req.ip is gone when the caller has hung up. */
const countedAt = new WeakMap<Request, { store: AddressStore; key: string; resetAt: number }>();

/** Calls that arrived with their address over its limit and may still prove themselves; the value is the Retry-After. */
const addressFull = new WeakMap<Request, string>();

/** True when only a valid signature can still get this call through (sign-in paths). */
export const isAddressFull = (req: Request): boolean => addressFull.has(req);

/** The 429 for such a call, once its signature check has failed. */
export function refuseFullAddress(req: Request, res: Response): void {
  res.setHeader('Retry-After', addressFull.get(req)!);
  sendError(res, 429, ...LIMITED);
}

/**
 * A limit per calling address (req.ip) whose count can be given back with giveBackAddressCount. `signedMayPass`: over
 * the limit the call goes on, marked, and requireIntegrationClient refuses it unless its signature is valid.
 */
export function countByAddress(store: AddressStore, max: number, code: string, message: string, signedMayPass = false): RequestHandler {
  const remember = (req: Request) => {
    const { resetTime } = (req as Request & { rateLimit: RateLimitInfo }).rateLimit;
    countedAt.set(req, { store, key: req.ip!, resetAt: resetTime!.getTime() });
  };
  const limit = rateLimit({
    windowMs: env.RATE_LIMIT_WINDOW_MS,
    max,
    store,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res, next) => {
      // A refused call is never verified, so its count would stay: after a burst the address would be blocked for the
      // rest of the window. Taken off at once, the count stays at the limit.
      remember(req);
      giveBackAddressCount(req);
      if (signedMayPass) {
        addressFull.set(req, String(res.getHeader('Retry-After')));
        res.removeHeader('Retry-After'); // not for the answer to a call that passes
        next();
        return;
      }
      sendError(res, 429, code, message);
    },
  });
  return (req, res, next) =>
    limit(req, res, (err?: unknown) => {
      if (!err && !addressFull.has(req)) remember(req);
      next(err);
    });
}

/** Takes the call off its address count, once. ONLY after the signature or the seller session has been verified. */
export function giveBackAddressCount(req: Request): void {
  const counted = countedAt.get(req);
  if (!counted) return;
  countedAt.delete(req);
  counted.store.giveBack(counted.key, counted.resetAt);
}

function limiter(store: MemoryStore, windowMs: number, max: number, keyGenerator: (req: Request) => string, skip?: (req: Request) => boolean) {
  return rateLimit({
    windowMs,
    max,
    store,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator,
    ...(skip ? { skip } : {}),
    handler: (_req: Request, res: Response) => {
      sendError(res, 429, ...LIMITED);
    },
  });
}

/** Sign-in routes, before the signature check: counts there, refuses only calls that then fail the check. */
export const signInAddressLimiter = countByAddress(sellerLimitStores.signIn, env.SIGN_IN_RATE_LIMIT_MAX, ...LIMITED, true);

const byVisitor = limiter(
  sellerLimitStores.signInVisitor,
  env.RATE_LIMIT_WINDOW_MS,
  env.SIGN_IN_RATE_LIMIT_MAX,
  // Made and signed by the website. A missing or malformed one does not switch the limit off: they share one count.
  (req) => (isClientIpHash(req.body?.clientIpHash) ? req.body.clientIpHash : 'unknown'),
);

/** Runs right after the signature check of the sign-in routes: the fingerprint can be trusted only then. */
export function signInVisitorLimiter(req: Request, res: Response, next: NextFunction): void {
  giveBackAddressCount(req);
  byVisitor(req, res, next);
}

/** The seller_users id each call is counted under. */
const sellerUserOf = new WeakMap<Request, string>();
const bySellerUser = (req: Request) => sellerUserOf.get(req)!;
const isRead = (req: Request) => req.method === 'GET' || req.method === 'HEAD';

const requests = limiter(sellerLimitStores.requests, env.RATE_LIMIT_WINDOW_MS, env.SELLER_RATE_LIMIT_REQUESTS, bySellerUser);
const writes = limiter(sellerLimitStores.writes, env.RATE_LIMIT_WINDOW_MS, env.SELLER_RATE_LIMIT_WRITES, bySellerUser, isRead);
const uploads = limiter(sellerLimitStores.uploads, env.SELLER_UPLOAD_LIMIT_WINDOW_MS, env.SELLER_RATE_LIMIT_UPLOADS, bySellerUser);

/**
 * Called by requireSellerUser once the session belongs to this seller user. False: over a limit, and the 429 has been
 * sent. `photoUpload`: the route hands out a photo upload link.
 */
export async function withinSellerUserLimits(req: Request, res: Response, sellerUserId: string, photoUpload: boolean): Promise<boolean> {
  giveBackAddressCount(req);
  sellerUserOf.set(req, sellerUserId);
  for (const limit of photoUpload ? [requests, writes, uploads] : [requests, writes]) {
    let passed = false;
    let failure: unknown;
    await limit(req, res, (err?: unknown) => {
      passed = !err;
      failure = err;
    });
    // A limiter that failed has sent nothing: the caller must answer, or the request would hang.
    if (failure) throw failure;
    if (!passed) return false;
  }
  return true;
}

/** For tests: forgets every count. */
export function resetSellerLimits(): void {
  for (const store of Object.values(sellerLimitStores)) void store.resetAll();
}
