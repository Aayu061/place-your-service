import { Router, Request, Response, NextFunction } from 'express';
import { essSignInRouter } from './signIn.js';
import { requireIntegrationClient } from '../../middleware/integrationAuth.js';
import { requireSellerUser, sellerScopeOf } from '../../middleware/sellerActor.js';
import { signInVisitorLimiter } from '../../middleware/sellerLimits.js';
import { validate } from '../../middleware/validate.js';
import { sendError, sendSuccess } from '../../utils/apiResponse.js';
import { AppError, BadRequestError, NotFoundError } from '../../utils/errors.js';
import { getSupabaseClient } from '../../lib/supabase.js';
import { logActivity } from '../../services/audit.service.js';
import { productPhotoStorage } from '../../services/mediaStorage.service.js';
import { isSellerPortalEnabled } from '../../services/marketplace/sellerPortal.js';
import { listingsService, sellerListingActor } from '../../services/marketplace/listings.service.js';
import { SELLER_USER_ENTITY } from '../../services/marketplace/sellerUsers.service.js';
import { logger } from '../../utils/logger.js';
import { sellerPasswordSchema } from '../../validators/sellerPortal.validator.js';
import { sellerChangeRequestSchema, sellerChangeRequestsQuerySchema } from '../../validators/seller.validator.js';
import {
  enquiryLineParamSchema,
  notificationIdParamSchema,
  productIdParamSchema,
  productPhotoUploadSchema,
  sellerActivityQuerySchema,
  sellerEnquiriesQuerySchema,
  sellerEnquiryCloseSchema,
  sellerEnquiryQuoteSchema,
  sellerNotificationsQuerySchema,
  sellerNotificationsReadSchema,
} from '../../validators/ess.validator.js';
import { enquiriesService, type SellerEnquiryTab } from '../../services/marketplace/enquiries.service.js';
import { sellerActivityService } from '../../services/marketplace/sellerActivity.service.js';
import { sellerChangeRequestsService } from '../../services/marketplace/sellerChangeRequests.service.js';
import { sellerInsightsService } from '../../services/marketplace/sellerInsights.service.js';
import { sellerNotificationsService } from '../../services/marketplace/sellerNotifications.service.js';
import {
  revisionIdParamSchema,
  sellerChangeDraftSchema,
  sellerListingCreateSchema,
  sellerListingEditSchema,
  sellerListingsQuerySchema,
  sellerProductsQuerySchema,
  stockSchema,
} from '../../validators/listing.validator.js';

/**
 * S14 R2.1: the seller area (/api/v1/ess/seller). Every route needs the ESS server's signed request (scope
 * seller:access) AND a signed-in seller user (X-PYS-Actor-Token). The seller id always comes from req.sellerActor.
 * Only the two /sign-in routes (R2.5) need no seller session.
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
essSellerRouter.use('/sign-in', signInVisitorLimiter); // before the switch: staff sign-ins share the address count
essSellerRouter.use((_req, res, next) => {
  if (!isSellerPortalEnabled()) {
    sendError(res, 503, 'SELLER_PORTAL_DISABLED', 'The seller area is not available yet.');
    return;
  }
  next();
});

essSellerRouter.use('/sign-in', essSignInRouter);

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

/* ------------------------------------------------------------------ R2.2: listings and inventory */

/*
 * The same listingsService as the admin routes, with the session's seller scope and seller actor: the seller id comes
 * only from req.sellerActor, never from the body, query or path (another seller's id is 404). A seller that is not
 * ACTIVE may read (GET) but every write is 403. There is no approve, reject or display-order route here.
 */
const seller = requireSellerUser({ readOnlyWhenNotActive: true });
const scopeOf = (req: Request) => sellerScopeOf(req.sellerActor!);
const actorOf = (req: Request) => sellerListingActor(req.sellerActor!);
const id = (req: Request) => String(req.params.id);

essSellerRouter.get(
  '/products',
  seller,
  validate({ query: sellerProductsQuerySchema }),
  wrap(async (req, res) => {
    const { page } = req.query as { page?: number | string };
    // { products, page, hasMore }: an older ESS-web build reads only `products` (the first page)
    return sendSuccess(res, await listingsService.listProducts(scopeOf(req), { page: page === undefined ? undefined : Number(page) }));
  }),
);

essSellerRouter.get(
  '/products/:id',
  seller,
  validate({ params: productIdParamSchema }),
  wrap(async (req, res) => sendSuccess(res, { product: await listingsService.getProductSummary(scopeOf(req), id(req)) })),
);

essSellerRouter.get(
  '/products/:id/history',
  seller,
  validate({ params: productIdParamSchema }),
  wrap(async (req, res) => {
    const revisions = await listingsService.history(scopeOf(req), id(req));
    // Every product of an outside seller came through a revision, so none in scope means the product is not theirs
    // (or does not exist): 404, as for every other id route.
    if (revisions.length === 0) throw new NotFoundError('Product not found');
    return sendSuccess(res, { revisions });
  }),
);

essSellerRouter.get(
  '/listings',
  seller,
  validate({ query: sellerListingsQuerySchema }),
  wrap(async (req, res) => {
    const { status, page, view } = req.query as { status?: any; page?: number | string; view?: 'new' };
    return sendSuccess(
      res,
      await listingsService.listRevisions(scopeOf(req), { status, page: page === undefined ? undefined : Number(page), ...(view === 'new' ? { newNotLive: true } : {}) }),
    );
  }),
);

essSellerRouter.get(
  '/listings/:id',
  seller,
  validate({ params: revisionIdParamSchema }),
  wrap(async (req, res) => sendSuccess(res, await listingsService.getRevision(scopeOf(req), id(req)))),
);

essSellerRouter.post(
  '/listings',
  seller,
  validate({ body: sellerListingCreateSchema }),
  wrap(async (req, res) => {
    const a = req.sellerActor!;
    return sendSuccess(res, await listingsService.createNewDraft(sellerListingActor(a), sellerScopeOf(a), { sellerId: a.sellerId, payload: req.body.payload }), 201);
  }),
);

essSellerRouter.post(
  '/products/:id/revisions',
  seller,
  validate({ params: productIdParamSchema, body: sellerChangeDraftSchema }),
  wrap(async (req, res) => sendSuccess(res, await listingsService.createChangeDraft(actorOf(req), scopeOf(req), id(req), req.body.payload), 201)),
);

essSellerRouter.patch(
  '/listings/:id',
  seller,
  validate({ params: revisionIdParamSchema, body: sellerListingEditSchema }),
  wrap(async (req, res) =>
    sendSuccess(res, await listingsService.editDraft(actorOf(req), scopeOf(req), id(req), req.body.payload, req.body.expectedUpdatedAt)),
  ),
);

essSellerRouter.post(
  '/listings/:id/submit',
  seller,
  validate({ params: revisionIdParamSchema }),
  wrap(async (req, res) => sendSuccess(res, await listingsService.submit(actorOf(req), scopeOf(req), id(req)))),
);

essSellerRouter.post(
  '/listings/:id/withdraw',
  seller,
  validate({ params: revisionIdParamSchema }),
  wrap(async (req, res) => sendSuccess(res, await listingsService.withdraw(actorOf(req), scopeOf(req), id(req)))),
);

/* Immediate changes: no revision, no approval. A seller cannot put back what ESS took down (409 TAKEN_DOWN_BY_ESS). */
essSellerRouter.put(
  '/products/:id/stock',
  seller,
  validate({ params: productIdParamSchema, body: stockSchema }),
  wrap(async (req, res) => sendSuccess(res, await listingsService.setStock(actorOf(req), scopeOf(req), id(req), req.body.stock))),
);

essSellerRouter.post(
  '/products/:id/take-down',
  seller,
  validate({ params: productIdParamSchema }),
  wrap(async (req, res) => sendSuccess(res, await listingsService.setPublished(actorOf(req), scopeOf(req), id(req), false))),
);

essSellerRouter.post(
  '/products/:id/put-back',
  seller,
  validate({ params: productIdParamSchema }),
  wrap(async (req, res) => sendSuccess(res, await listingsService.setPublished(actorOf(req), scopeOf(req), id(req), true))),
);

/*
 * R2.2 Task 5: a one-time upload link into the seller's own photo folder, sellers/<seller_code>/<IST date>/<uuid>.<ext>.
 * The code comes only from the session; any other field of the body (a path, a code, a folder) is dropped by the schema
 * and never used. Type and the 5 MB limit as for the admin link.
 */
essSellerRouter.post(
  '/product-photos/upload-link',
  requireSellerUser({ readOnlyWhenNotActive: true, photoUpload: true }),
  validate({ body: productPhotoUploadSchema }),
  wrap(async (req, res) => sendSuccess(res, await productPhotoStorage.createSellerUploadLink(req.sellerActor!.sellerCode, req.body), 201)),
);

/* ------------------------------------------------------------------ R2.3: enquiries */

/*
 * Customer data: a seller that is not ACTIVE is refused, reads included. Only the counts stay readable. There is no
 * hand-over, hand-over text or note route here: those are staff work.
 */
const enquirySeller = requireSellerUser({ suspendedMessage: 'Your seller account is suspended. Customer details are not available.' });

essSellerRouter.get(
  '/enquiries',
  enquirySeller,
  validate({ query: sellerEnquiriesQuerySchema }),
  wrap(async (req, res) => {
    const { tab, page } = req.query as unknown as { tab: SellerEnquiryTab; page: number };
    return sendSuccess(res, await enquiriesService.listSellerEnquiries(scopeOf(req), { tab, page }));
  }),
);

essSellerRouter.post(
  '/enquiries/:lineId/quote',
  enquirySeller,
  validate({ params: enquiryLineParamSchema, body: sellerEnquiryQuoteSchema }),
  wrap(async (req, res) => sendSuccess(res, await enquiriesService.quoteEnquiry(actorOf(req), scopeOf(req), String(req.params.lineId), req.body))),
);

essSellerRouter.post(
  '/enquiries/:lineId/close',
  enquirySeller,
  validate({ params: enquiryLineParamSchema, body: sellerEnquiryCloseSchema }),
  wrap(async (req, res) => sendSuccess(res, await enquiriesService.closeEnquiry(actorOf(req), scopeOf(req), String(req.params.lineId), req.body))),
);

/* ------------------------------------------------------------------ R2.4: activity */

/* What was done on the seller's account. Read only, so a seller that is not ACTIVE may read it too. */
essSellerRouter.get(
  '/activity',
  seller,
  validate({ query: sellerActivityQuerySchema }),
  wrap(async (req, res) => {
    const { page } = req.query as unknown as { page: number };
    return sendSuccess(res, await sellerActivityService.listSellerActivity(req.sellerActor!, page));
  }),
);

/* ------------------------------------------------------------------ R2.4: messages and Home counts */

/* Read state is shared by the seller's users. Marking is a write, so a seller that is not ACTIVE may only read. */
essSellerRouter.get(
  '/notifications',
  seller,
  validate({ query: sellerNotificationsQuerySchema }),
  wrap(async (req, res) => {
    const { page } = req.query as unknown as { page: number };
    return sendSuccess(res, await sellerNotificationsService.listMessages(scopeOf(req), page));
  }),
);

essSellerRouter.post(
  '/notifications/read',
  seller,
  validate({ body: sellerNotificationsReadSchema }),
  wrap(async (req, res) => sendSuccess(res, await sellerNotificationsService.markManyRead(req.sellerActor!, req.body.ids))),
);

essSellerRouter.post(
  '/notifications/:id/read',
  seller,
  validate({ params: notificationIdParamSchema }),
  wrap(async (req, res) => sendSuccess(res, await sellerNotificationsService.markRead(req.sellerActor!, id(req)))),
);

essSellerRouter.get(
  '/overview',
  seller,
  wrap(async (req, res) => {
    const scope = scopeOf(req);
    const [enquiries, listings, unread] = await Promise.all([
      enquiriesService.sellerEnquiryCounts(scope),
      listingsService.sellerListingCounts(scope),
      sellerNotificationsService.unreadCount(scope),
    ]);
    return sendSuccess(res, { enquiries, listings, unread });
  }),
);

/* The numbers of the seller Home. Read only and no customer data, so as /overview. */
essSellerRouter.get(
  '/insights',
  seller,
  wrap(async (req, res) => sendSuccess(res, await sellerInsightsService.getSellerInsights(scopeOf(req)))),
);

/* ------------------------------------------------------------------ R2.4: company details and change requests */

/* Readable by every seller user, also while not active. Only the OWNER of an ACTIVE seller may send a request. */
essSellerRouter.get(
  '/company',
  seller,
  wrap(async (req, res) => sendSuccess(res, await sellerChangeRequestsService.getCompany(req.sellerActor!))),
);

essSellerRouter.get(
  '/change-requests',
  seller,
  validate({ query: sellerChangeRequestsQuerySchema }),
  wrap(async (req, res) => {
    const { page } = req.query as unknown as { page: number };
    return sendSuccess(res, await sellerChangeRequestsService.listChangeRequests(scopeOf(req), page));
  }),
);

essSellerRouter.post(
  '/change-requests',
  requireSellerUser({ ownerOnly: true }),
  validate({ body: sellerChangeRequestSchema }),
  wrap(async (req, res) =>
    sendSuccess(res, { request: await sellerChangeRequestsService.createChangeRequest(req.sellerActor!, req.body.changes) }, 201),
  ),
);
