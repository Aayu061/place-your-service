import { createHmac } from 'node:crypto';
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';
import { clearVisitorKey, isClientIpHash, recordVisitorHit, visitorWindowStart } from './visitorLimits.js';

/**
 * S14 R2.5: counts password sign-in tries (website staff and sellers, and PYS /auth/login) BEFORE the password is
 * checked, so tries sent at the same moment cannot slip through. Nothing here looks at whether an account exists.
 * Only keyed hashes are stored; no email, address or key is ever logged or put in an error.
 */
type Counter = 'visitor-email' | 'visitor' | 'email';
const LIMITS: Record<Counter, { max: number; windowMinutes: number }> = {
  'visitor-email': { max: 8, windowMinutes: 15 },
  visitor: { max: 40, windowMinutes: 15 },
  email: { max: 100, windowMinutes: 60 },
};

/** A sign-in check could not be made (a database or sign-in service failure). Answered as it is (503), without the cause. */
export class SignInCheckUnavailableError extends AppError {
  constructor() {
    super(503, 'SIGN_IN_CHECK_UNAVAILABLE', 'Sign-in is not available right now. Please try again in a minute.');
  }
}

/**
 * True when Supabase itself refused the credentials or token (4xx, but not "too many requests"). Anything else (no
 * status, no connection, 429, 5xx) is an outage: it says nothing about what was sent. A 401 or 403 can also mean that
 * the server's own key is wrong, so callers log the status (only that: never the message, email or token).
 */
export function isSupabaseRefusal(error: { status?: number }): boolean {
  const status = error.status ?? 0;
  return status >= 400 && status < 500 && status !== 429;
}

/** The same words for a known and an unknown email. */
export function signInLimitedError(retryAfterMinutes: number): AppError {
  const wait = retryAfterMinutes === 1 ? '1 minute' : `${retryAfterMinutes} minutes`;
  return new AppError(429, 'SIGN_IN_LIMITED', `Too many sign-in tries. Please try again in ${wait}.`, { retryAfterMinutes });
}

/** The key is derived from the server's integration secret (no new setting needed). */
function counterKey(counter: Counter, value: string): string {
  const secret = env.INTEGRATION_SECRET_KEY ?? (env.NODE_ENV === 'production' ? null : 'dev-only-sign-in-key');
  if (!secret) throw new Error('INTEGRATION_SECRET_KEY is required to count sign-in tries');
  const key = createHmac('sha256', secret).update('ess-sign-in-v1').digest();
  return createHmac('sha256', key).update(`signin:${counter}:${value}`).digest('hex');
}

function keysFor(rawEmail: string, clientIpHash: unknown): Record<Counter, string> {
  const email = rawEmail.trim().toLowerCase();
  // A missing or malformed fingerprint does not switch the limit off: all such calls share one visitor key.
  const visitor = isClientIpHash(clientIpHash) ? clientIpHash : 'unknown';
  return {
    'visitor-email': counterKey('visitor-email', `${visitor}:${email}`),
    visitor: counterKey('visitor', visitor),
    email: counterKey('email', email),
  };
}

/** Runs the database work; any failure becomes one fixed 503 and a log line that names only the step. */
async function orUnavailable<T>(stage: 'COUNT' | 'CLEAR', work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch {
    logger.error('Sign-in tries could not be checked', { stage });
    throw new SignInCheckUnavailableError();
  }
}

/** Counts one try. Stops at the first counter that refuses, so a refused try never uses up a later (shared) counter. */
export function countSignInAttempt(
  email: string,
  clientIpHash: unknown,
): Promise<{ allowed: true } | { allowed: false; retryAfterMinutes: number }> {
  return orUnavailable('COUNT', async () => {
    const keys = keysFor(email, clientIpHash);
    for (const counter of ['visitor-email', 'visitor', 'email'] as const) {
      const { max, windowMinutes } = LIMITS[counter];
      const hits = await recordVisitorHit(keys[counter], windowMinutes);
      if (!(hits >= 1)) throw new Error('No count came back'); // never read as "no tries yet"
      if (hits > max) {
        const startedAt = await visitorWindowStart(keys[counter]);
        const left = startedAt === null ? windowMinutes : Math.ceil((startedAt - Date.now()) / 60_000 + windowMinutes);
        // the cap: this server's clock may be a little behind the database's
        return { allowed: false as const, retryAfterMinutes: Math.min(windowMinutes, Math.max(1, left)) };
      }
    }
    return { allowed: true as const };
  });
}

/** After a good sign-in. The visitor counter stays: it is shared by everyone behind the same address. */
export function clearSignInAttempts(email: string, clientIpHash: unknown): Promise<void> {
  return orUnavailable('CLEAR', async () => {
    const keys = keysFor(email, clientIpHash);
    await clearVisitorKey(keys['visitor-email']);
    await clearVisitorKey(keys.email);
  });
}
