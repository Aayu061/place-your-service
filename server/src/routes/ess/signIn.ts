import { Router, Request, Response, NextFunction } from 'express';
import { validate } from '../../middleware/validate.js';
import { ESS_ACTOR_HEADER } from '../../middleware/essActor.js';
import { getSupabaseClient } from '../../lib/supabase.js';
import { sendError, sendSuccess } from '../../utils/apiResponse.js';
import { UnauthorizedError } from '../../utils/errors.js';
import {
  SignInCheckUnavailableError,
  clearSignInAttempts,
  countSignInAttempt,
  signInLimitedError,
} from '../../services/signInLimits.service.js';
import { signInAttemptSchema, signInSuccessSchema } from '../../validators/ess.validator.js';

/**
 * S14 R2.5: the website asks here before each password check and reports a good sign-in after it. Mounted at /sign-in on
 * the seller and the admin router, each BEHIND its own signature check (and the seller switch). These two routes are the
 * only ones there that need no user session.
 */
export const essSignInRouter = Router();

const wrap =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) =>
    fn(req, res).catch((err) => {
      // Answered here: the error handler would add a crash record with the caller's address.
      if (err instanceof SignInCheckUnavailableError) return sendError(res, err.statusCode, err.code, err.message);
      next(err);
    });

essSignInRouter.post(
  '/attempt',
  validate({ body: signInAttemptSchema }),
  wrap(async (req, res) => {
    const result = await countSignInAttempt(req.body.email, req.body.clientIpHash);
    if (!result.allowed) throw signInLimitedError(result.retryAfterMinutes);
    return sendSuccess(res, { allowed: true });
  }),
);

/** The email of a valid access token; anything else, a failed lookup included, is null. */
async function emailOfToken(token: string): Promise<string | null> {
  try {
    const { data, error } = await getSupabaseClient().auth.getUser(token);
    return error ? null : data?.user?.email || null;
  } catch {
    return null;
  }
}

essSignInRouter.post(
  '/success',
  validate({ body: signInSuccessSchema }),
  wrap(async (req, res) => {
    const raw = req.headers[ESS_ACTOR_HEADER];
    const token = (Array.isArray(raw) ? raw[0] : raw ?? '').trim();
    const email = token ? await emailOfToken(token) : null;
    if (!email) throw new UnauthorizedError('Your session has expired. Please sign in again.');
    await clearSignInAttempts(email, req.body.clientIpHash);
    return sendSuccess(res, { ok: true });
  }),
);
