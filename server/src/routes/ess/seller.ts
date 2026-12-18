import { Router, Request, Response, NextFunction } from 'express';
import { requireIntegrationClient } from '../../middleware/integrationAuth.js';
import { requireSellerUser } from '../../middleware/sellerActor.js';
import { sendError, sendSuccess } from '../../utils/apiResponse.js';
import { AppError, BadRequestError } from '../../utils/errors.js';
import { getSupabaseClient } from '../../lib/supabase.js';
import { logActivity } from '../../services/audit.service.js';
import { isSellerPortalEnabled } from '../../services/marketplace/sellerPortal.js';
import { SELLER_USER_ENTITY } from '../../services/marketplace/sellerUsers.service.js';
import { logger } from '../../utils/logger.js';
import { sellerPasswordSchema } from '../../validators/sellerPortal.validator.js';

/**
 * S14 R2.1: the seller area (/api/v1/ess/seller). Every route needs the ESS server's signed request (scope
 * seller:access) AND a signed-in seller user (X-PYS-Actor-Token). The seller id always comes from req.sellerActor.
 * Off (SELLER_PORTAL_ENABLED) every route answers 503. Every response is no-store.
 */
export const essSellerRouter = Router();

const wrap =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) =>
    fn(req, res).catch(next);

const MAX_PASSWORD_BODY_BYTES = 2048;

essSellerRouter.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

const signed = requireIntegrationClient('seller:access');
const firstAccess = { allowBeforePasswordChange: true, allowSuspended: true } as const;

// Every route, now and later, needs the signed ESS request, and then the switch: off, every path under /seller answers
// 503 before any session lookup (requireSellerUser keeps its own check as a backstop).
essSellerRouter.use(signed);
essSellerRouter.use((_req, res, next) => {
  if (!isSellerPortalEnabled()) {
    sendError(res, 503, 'SELLER_PORTAL_DISABLED', 'The seller area is not available yet.');
    return;
  }
  next();
});

essSellerRouter.get(
  '/me',
  requireSellerUser(firstAccess),
  wrap(async (req, res) => {
    const a = req.sellerActor!;
    const { data, error } = await getSupabaseClient().from('profiles').select('full_name, email').eq('id', a.profileId).maybeSingle();
    if (error) throw new AppError(500, 'INTERNAL_SERVER_ERROR', 'Could not load your account.');
    return sendSuccess(res, {
      name: (data as any)?.full_name ?? null,
      email: (data as any)?.email ?? null,
      role: a.role,
      seller: { id: a.sellerId, code: a.sellerCode, name: a.sellerName, status: a.sellerStatus },
      mustChangePassword: a.mustChangePassword,
    });
  }),
);

/** The body is parsed globally (up to 1 MB, needed to verify the signature); this route allows only 2 KB. */
function limitBody(req: Request, _res: Response, next: NextFunction): void {
  const size = req.rawBody?.length ?? Number(req.headers['content-length'] ?? 0);
  if (size > MAX_PASSWORD_BODY_BYTES) {
    next(new AppError(413, 'PAYLOAD_TOO_LARGE', 'That request is too large.'));
    return;
  }
  next();
}

/**
 * The FIRST password only (after an invite or a reissue). Once it is set this route refuses (409): changing a known
 * password needs the current one, which is a later phase.
 */
essSellerRouter.post(
  '/password',
  requireSellerUser(firstAccess),
  limitBody,
  wrap(async (req, res) => {
    const a = req.sellerActor!;
    if (!a.mustChangePassword) throw new AppError(409, 'PASSWORD_ALREADY_SET', 'Your password is already set.');
    // 400 with a fixed message from the schema; the value itself is never in it.
    const parsed = sellerPasswordSchema.safeParse(req.body);
    if (!parsed.success) throw new BadRequestError(parsed.error.issues[0]?.message ?? 'Please check the password and try again.');
    const { password } = parsed.data;
    const supabase = getSupabaseClient();
    // Nothing from either call is logged or returned: a failure says only which step failed.
    const updated = await supabase.auth.admin.updateUserById(a.profileId, { password });
    if (updated.error) {
      logger.warn('Seller password update failed', { stage: 'AUTH_USER', sellerId: a.sellerId, profileId: a.profileId });
      throw new AppError(500, 'INTERNAL_SERVER_ERROR', 'Could not save your password. Please try again.');
    }
    const marked = await supabase.rpc('mark_seller_password_changed', { p_profile: a.profileId });
    if (marked.error) {
      logger.warn('Seller password update failed', { stage: 'MEMBERSHIP', sellerId: a.sellerId, profileId: a.profileId });
      throw new AppError(500, 'INTERNAL_SERVER_ERROR', 'Could not save your password. Please try again.');
    }
    await logActivity({
      actorProfileId: a.profileId,
      actorKind: 'SELLER',
      sellerId: a.sellerId,
      action: 'SELLER_PASSWORD_SET',
      entityType: SELLER_USER_ENTITY,
      entityId: a.sellerUserId,
    });
    return sendSuccess(res, { ok: true });
  }),
);
