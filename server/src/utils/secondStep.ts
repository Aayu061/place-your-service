import { SecondStepRequiredError } from './errors.js';
import { logger } from './logger.js';

/** Setting on Render. Only "true" switches it on. */
export function isSecondStepRequired(): boolean {
  return process.env.STAFF_2STEP_REQUIRED?.trim().toLowerCase() === 'true';
}

/**
 * How the person signed in: 'aal2' = password and code. Only for a token that auth.getUser has ALREADY accepted: the
 * signature is not checked here. Anything unclear counts as password only.
 */
export function tokenLevel(token: string): 'aal1' | 'aal2' {
  try {
    const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    return claims.aal === 'aal2' ? 'aal2' : 'aal1';
  } catch {
    return 'aal1';
  }
}

/** Refuses a password-only session of a person who must use the code, or who has set it up themselves. */
export function assertSecondStep(token: string, user: { id?: string; factors?: Array<{ status: string }> }, mustUse: boolean): void {
  if (!isSecondStepRequired() || tokenLevel(token) === 'aal2') return;
  if (!mustUse && !user.factors?.some((f) => f.status === 'verified')) return;
  logger.warn('Password-only session refused: the second sign-in step is missing', { profileId: user.id });
  throw new SecondStepRequiredError();
}
