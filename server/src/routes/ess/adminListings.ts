import { Router, Request, Response, NextFunction } from 'express';
import { requireIntegrationClient } from '../../middleware/integrationAuth.js';
import { requireEssRole } from '../../middleware/essActor.js';
import { validate } from '../../middleware/validate.js';
import { sendSuccess } from '../../utils/apiResponse.js';
import { listingsService, staffListingActor } from '../../services/marketplace/listings.service.js';
import { staffScope } from '../../services/marketplace/scope.js';
import { productIdParamSchema } from '../../validators/ess.validator.js';
import {
  changeDraftSchema,
  displayOrderSchema,
  listingApproveSchema,
  listingCloseSchema,
  listingCreateSchema,
  listingEditSchema,
  listingRejectSchema,
  listingsQuerySchema,
  revisionIdParamSchema,
  stockSchema,
} from '../../validators/listing.validator.js';

/**
 * ESS admin: listings (S14 F3), at /api/v1/ess/admin/listings and /api/v1/ess/admin/products/:id/... R1 has no seller logins, so
 * every request acts with the staff scope (all sellers); a seller id in the body or query only narrows it, and the acting
 * person comes from the session, never from the request.
 *
 * ESS Staff: draft, edit, send for review, withdraw, history, stock, take down / put back. The writes act as
 * `staffListingActor(req.essActor!)`: staff may approve or reject a seller's draft but never edit it (R2.2).
 * ESS Admin: also approve, reject, close a seller's unsent draft (R2.2b) and the display order.
 */
export const adminListingsRouter = Router();

const wrap =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) =>
    fn(req, res).catch(next);

const staff = [requireIntegrationClient('admin:access'), requireEssRole('ESS_STAFF')];
const admin = [requireIntegrationClient('admin:access'), requireEssRole('ESS_ADMIN')];
const id = (req: Request) => String(req.params.id);

adminListingsRouter.get(
  '/listings',
  ...staff,
  validate({ query: listingsQuerySchema }),
  wrap(async (req, res) => {
    const { status, sellerId, page } = req.query as { status?: any; sellerId?: string; page?: number | string };
    // { revisions, page, hasMore }: older ESS-web builds read only `revisions` (the newest page), so they keep working
    sendSuccess(res, await listingsService.listRevisions(staffScope(), { status, requestedSellerId: sellerId, page: page === undefined ? undefined : Number(page) }));
  }),
);

adminListingsRouter.get(
  '/listings/:id',
  ...staff,
  validate({ params: revisionIdParamSchema }),
  wrap(async (req, res) => sendSuccess(res, await listingsService.getRevision(staffScope(), id(req)))),
);

adminListingsRouter.post(
  '/listings',
  ...staff,
  validate({ body: listingCreateSchema }),
  wrap(async (req, res) => sendSuccess(res, await listingsService.createNewDraft(staffListingActor(req.essActor!), staffScope(), req.body), 201)),
);

adminListingsRouter.post(
  '/products/:id/revisions',
  ...staff,
  validate({ params: productIdParamSchema, body: changeDraftSchema }),
  wrap(async (req, res) => sendSuccess(res, await listingsService.createChangeDraft(staffListingActor(req.essActor!), staffScope(), id(req), req.body.payload), 201)),
);

adminListingsRouter.patch(
  '/listings/:id',
  ...staff,
  validate({ params: revisionIdParamSchema, body: listingEditSchema }),
  wrap(async (req, res) =>
    sendSuccess(res, await listingsService.editDraft(staffListingActor(req.essActor!), staffScope(), id(req), req.body.payload, req.body.expectedUpdatedAt)),
  ),
);

adminListingsRouter.post(
  '/listings/:id/submit',
  ...staff,
  validate({ params: revisionIdParamSchema }),
  wrap(async (req, res) => sendSuccess(res, await listingsService.submit(staffListingActor(req.essActor!), staffScope(), id(req)))),
);

adminListingsRouter.post(
  '/listings/:id/withdraw',
  ...staff,
  validate({ params: revisionIdParamSchema }),
  wrap(async (req, res) => sendSuccess(res, await listingsService.withdraw(staffListingActor(req.essActor!), staffScope(), id(req)))),
);

adminListingsRouter.post(
  '/listings/:id/approve',
  ...admin,
  validate({ params: revisionIdParamSchema, body: listingApproveSchema }),
  wrap(async (req, res) => sendSuccess(res, await listingsService.approve(req.essActor!, id(req), req.body.expectedUpdatedAt))),
);

adminListingsRouter.post(
  '/listings/:id/reject',
  ...admin,
  validate({ params: revisionIdParamSchema, body: listingRejectSchema }),
  wrap(async (req, res) => sendSuccess(res, await listingsService.reject(req.essActor!, id(req), req.body.reason, req.body.expectedUpdatedAt))),
);

adminListingsRouter.post(
  '/listings/:id/close',
  ...admin,
  validate({ params: revisionIdParamSchema, body: listingCloseSchema }),
  wrap(async (req, res) => sendSuccess(res, await listingsService.closeDraft(req.essActor!, id(req), req.body.reason, req.body.expectedUpdatedAt))),
);

adminListingsRouter.get(
  '/products/:id/history',
  ...staff,
  validate({ params: productIdParamSchema }),
  wrap(async (req, res) => sendSuccess(res, { revisions: await listingsService.history(staffScope(), id(req)) })),
);

/* Immediate changes: no revision, no approval. */
adminListingsRouter.put(
  '/products/:id/stock',
  ...staff,
  validate({ params: productIdParamSchema, body: stockSchema }),
  wrap(async (req, res) => sendSuccess(res, await listingsService.setStock(staffListingActor(req.essActor!), staffScope(), id(req), req.body.stock))),
);

adminListingsRouter.post(
  '/products/:id/take-down',
  ...staff,
  validate({ params: productIdParamSchema }),
  wrap(async (req, res) => sendSuccess(res, await listingsService.setPublished(staffListingActor(req.essActor!), staffScope(), id(req), false))),
);

adminListingsRouter.post(
  '/products/:id/put-back',
  ...staff,
  validate({ params: productIdParamSchema }),
  wrap(async (req, res) => sendSuccess(res, await listingsService.setPublished(staffListingActor(req.essActor!), staffScope(), id(req), true))),
);

adminListingsRouter.put(
  '/products/:id/display-order',
  ...admin,
  validate({ params: productIdParamSchema, body: displayOrderSchema }),
  wrap(async (req, res) => sendSuccess(res, await listingsService.setDisplayOrder(req.essActor!, id(req), req.body.displayOrder))),
);
