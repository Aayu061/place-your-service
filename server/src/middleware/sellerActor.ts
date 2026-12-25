import { Request, Response, NextFunction } from 'express';
import { getSupabaseClient } from '../lib/supabase.js';
import { AppError, ForbiddenError, UnauthorizedError } from '../utils/errors.js';
import { sendError } from '../utils/apiResponse.js';
import { logger } from '../utils/logger.js';
import { ESS_ACTOR_HEADER } from './essActor.js';
import { withinSellerUserLimits } from './sellerLimits.js';
import { isSellerPortalEnabled } from '../services/marketplace/sellerPortal.js';
import type { SellerScope } from '../services/marketplace/scope.js';

export type SellerStatus = 'PENDING_REVIEW' | 'ACTIVE' | 'SUSPENDED' | 'REJECTED';

export interface SellerActor {
  profileId: string;
  sellerUserId: string;
  sellerId: string;
  sellerCode: string;
  sellerName: string;
  sellerStatus: SellerStatus;
  role: 'OWNER' | 'MEMBER';
  mustChangePassword: boolean;
  accessExpiresAt: string | null;
}

declare module 'express-serve-static-core' {
  interface Request {
    sellerActor?: SellerActor;
  }
}

export interface RequireSellerUserOptions {
  /** Let a person who still has to set their first password through (only /me and /password). */
  allowBeforePasswordChange?: boolean;
  /**
   * Let a person of a seller that is not ACTIVE (SUSPENDED, PENDING_REVIEW or REJECTED) through: only /me and /password,
   * so the person sees why and can still finish their first password.
   */
  allowSuspended?: boolean;
  /**
   * R2.2: a person of a seller that is not ACTIVE may read (GET, HEAD) and nothing else: every other method is refused
   * with the same 403 as without the option. The first password is still required first.
   */
  readOnlyWhenNotActive?: boolean;
  /** R2.3: what a SUSPENDED seller is told on this route, in place of the usual sentence. */
  suspendedMessage?: string;
  /** R2.4: only the OWNER login; a MEMBER is 403 OWNER_ONLY. Checked after the seller's status. */
  ownerOnly?: boolean;
  /** R2.5: the route hands out a photo upload link, which has its own hourly limit. */
  photoUpload?: boolean;
}

const EXPIRED = 'Your session has expired. Please sign in again.';
const SUSPENDED = 'Your seller account is suspended.';
const NOT_ACTIVE = 'Your seller account is not active.';
const FIRST_PARTY = "ESS's own seller cannot have seller users.";
const OWNER_ONLY = 'Only the owner login can ask for this change.';
const READ_METHODS = new Set(['GET', 'HEAD']);

/** The seller id for services always comes from the session, never from the body, query or path. */
export function sellerScopeOf(actor: SellerActor): SellerScope {
  return { kind: 'SELLER', sellerId: actor.sellerId };
}

/**
 * The `session_id` claim of an access token. Called only after Supabase has validated the token (getUser), so the
 * signature and expiry are already checked; this just reads the claim. The `iat` claim is never used.
 */
function sessionIdOf(token: string): string | null {
  try {
    const part = token.split('.')[1];
    if (!part) return null;
    const claims = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as { session_id?: unknown };
    return typeof claims.session_id === 'string' && claims.session_id !== '' ? claims.session_id : null;
  } catch {
    return null;
  }
}

/**
 * Resolves the seller user behind a request. Runs AFTER requireIntegrationClient('seller:access'): the request must be
 * signed by the ESS server AND carry a valid seller session. Fails closed: any error while checking the session is a 401.
 * As soon as the session belongs to a known seller user, the call is counted against that user's limits (R2.5), also
 * when it is refused (403) further on. So a new route has the limits by default.
 */
export function requireSellerUser(opts: RequireSellerUserOptions = {}) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      if (!isSellerPortalEnabled()) {
        sendError(res, 503, 'SELLER_PORTAL_DISABLED', 'The seller area is not available yet.');
        return;
      }

      const raw = req.headers[ESS_ACTOR_HEADER];
      const token = (Array.isArray(raw) ? raw[0] : raw ?? '').trim();
      if (!token) throw new UnauthorizedError('Please sign in to the seller area.');

      const supabase = getSupabaseClient();
      const { data: authData, error: authError } = await supabase.auth.getUser(token);
      if (authError || !authData?.user) throw new UnauthorizedError(EXPIRED);
      const profileId = authData.user.id;

      // Only the table counts: never user_metadata, which the person can edit from the browser.
      const { data: member, error: memberError } = await supabase
        .from('seller_users')
        .select('id, seller_id, role, must_change_password, access_expires_at')
        .eq('profile_id', profileId)
        .is('revoked_at', null)
        .maybeSingle();
      if (memberError) throw new UnauthorizedError(EXPIRED);
      if (!member) throw new ForbiddenError('This account has no access to the seller area.');

      // The session behind this access token must still exist and be newer than any reissue or revoke.
      const sessionId = sessionIdOf(token);
      if (!sessionId) throw new UnauthorizedError(EXPIRED);
      let verdict: unknown;
      try {
        const { data, error } = await supabase.rpc('seller_session_check', { p_profile: profileId, p_session: sessionId });
        if (error) throw new Error('session check failed');
        verdict = data;
      } catch {
        logger.warn('Seller session check failed', { stage: 'SESSION_CHECK', profileId });
        throw new UnauthorizedError(EXPIRED);
      }
      if (verdict !== 'OK') throw new UnauthorizedError(EXPIRED);

      // A known seller user from here on: counted for this person alone, whatever the answer below is.
      if (!(await withinSellerUserLimits(req, res, (member as any).id, opts.photoUpload === true))) return; // 429 sent

      const [sellerRes, staffRes, grantRes, profileRes] = await Promise.all([
        supabase.from('sellers').select('id, seller_code, legal_name, trade_name, status, is_first_party').eq('id', (member as any).seller_id).maybeSingle(),
        supabase.from('staff').select('is_active').eq('profile_id', profileId).maybeSingle(),
        supabase.from('app_role_grants').select('role').eq('profile_id', profileId).is('revoked_at', null),
        supabase.from('profiles').select('id').eq('id', profileId).maybeSingle(),
      ]);
      if (sellerRes.error || staffRes.error || grantRes.error || profileRes.error) throw new UnauthorizedError(EXPIRED);
      const seller = sellerRes.data as any;
      if (!seller || !profileRes.data) throw new ForbiddenError('This account has no access to the seller area.');

      // Defence in depth: the database already keeps the two roles apart.
      if ((staffRes.data as any)?.is_active || ((grantRes.data as unknown[] | null) ?? []).length > 0) {
        logger.warn('Seller session refused: person also has an ESS role', { profileId });
        throw new ForbiddenError('This account has no access to the seller area.');
      }

      // Backstop (R2.2): the invite and add_seller_user already refuse ESS's own seller; a membership that slipped
      // through anyway gets nothing, whatever the route.
      if (seller.is_first_party === true) {
        logger.warn('Seller session refused: first-party seller', { profileId });
        throw new AppError(403, 'SELLER_IS_FIRST_PARTY', FIRST_PARTY);
      }

      const m = member as any;
      const mustChangePassword = m.must_change_password === true;
      const accessExpiresAt: string | null = m.access_expires_at ?? null;
      // A first password is due: only inside the window of a link that was delivered. No window (the link step never
      // finished, NOT_DELIVERED) is closed too: fail closed until ESS reissues.
      if (mustChangePassword && (!accessExpiresAt || !(Date.now() <= new Date(accessExpiresAt).getTime()))) {
        throw new AppError(403, 'ACCESS_EXPIRED', 'Your first-access link has expired. Ask ESS to send a new one.');
      }
      if (mustChangePassword && !opts.allowBeforePasswordChange) {
        throw new AppError(403, 'PASSWORD_CHANGE_REQUIRED', 'Please set your password first.');
      }
      const readOnlyPass = opts.readOnlyWhenNotActive === true && READ_METHODS.has(req.method.toUpperCase());
      if (seller.status !== 'ACTIVE' && !opts.allowSuspended && !readOnlyPass) {
        throw new ForbiddenError(seller.status === 'SUSPENDED' ? opts.suspendedMessage ?? SUSPENDED : NOT_ACTIVE);
      }
      if (opts.ownerOnly && m.role !== 'OWNER') throw new AppError(403, 'OWNER_ONLY', OWNER_ONLY);

      req.sellerActor = {
        profileId,
        sellerUserId: m.id,
        sellerId: seller.id,
        sellerCode: seller.seller_code,
        sellerName: seller.trade_name || seller.legal_name,
        sellerStatus: seller.status,
        role: m.role,
        mustChangePassword,
        accessExpiresAt,
      };
      next();
    } catch (err) {
      if (err instanceof AppError) {
        next(err);
        return;
      }
      // Anything unexpected (a thrown network error, a rejected query) is a refusal too: 401, never a 500.
      logger.warn('Seller session check failed', { stage: 'UNEXPECTED' });
      next(new UnauthorizedError(EXPIRED));
    }
  };
}
