import { Router, Request, Response, NextFunction } from 'express';
import { requireIntegrationClient } from '../../middleware/integrationAuth.js';
import { signInVisitorLimiter } from '../../middleware/sellerLimits.js';
import { requireEssRole } from '../../middleware/essActor.js';
import { validate } from '../../middleware/validate.js';
import { sendSuccess } from '../../utils/apiResponse.js';
import { essAdminService } from '../../services/essAdmin.service.js';
import { essInsightsService } from '../../services/essInsights.service.js';
import { intakeService } from '../../services/intake.service.js';
import { enquiriesService } from '../../services/marketplace/enquiries.service.js';
import { staffListingActor } from '../../services/marketplace/listings.service.js';
import { sellerChangeRequestsService } from '../../services/marketplace/sellerChangeRequests.service.js';
import { staffScope } from '../../services/marketplace/scope.js';
import { adminSellersRouter } from './adminSellers.js';
import { adminListingsRouter } from './adminListings.js';
import { essSignInRouter } from './signIn.js';
import { productPhotoStorage } from '../../services/mediaStorage.service.js';
import { deleteProductPhoto } from '../../services/productPhotos.service.js';
import { AppError } from '../../utils/errors.js';
import {
  amcPricePatchSchema,
  catalogDisplayPatchSchema,
  contentDraftSchema,
  contentKeyParamSchema,
  enquiryCloseSchema,
  enquiryLineParamSchema,
  enquiryListQuerySchema,
  enquiryNoteSchema,
  enquiryQuoteSchema,
  grantIdParamSchema,
  leadsQuerySchema,
  prefixParamSchema,
  priceCodeParamSchema,
  productPhotoDeleteSchema,
  productPhotoUploadSchema,
  roleGrantSchema,
  serviceAreaSchema,
  servicePricePatchSchema,
} from '../../validators/ess.validator.js';
import {
  adminChangeRequestsQuerySchema,
  changeRequestApplySchema,
  changeRequestIdParamSchema,
  changeRequestRejectSchema,
} from '../../validators/seller.validator.js';

/**
 * ESS admin area (/api/v1/ess/admin). Every route needs BOTH a signed request from the ESS
 * server (scope admin:access) AND the signed-in person's session (X-PYS-Actor-Token) with an
 * ESS role. ESS Staff: overview, leads, products, content drafts. ESS Admin: also publishing,
 * business/legal content, what the website shows, service areas and users.
 * Only the two /sign-in routes (S14 R2.5) need no session: the signed request alone.
 */
export const essAdminRouter = Router();

const wrap =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) =>
    fn(req, res).catch(next);

const staff = [requireIntegrationClient('admin:access'), requireEssRole('ESS_STAFF')];
const admin = [requireIntegrationClient('admin:access'), requireEssRole('ESS_ADMIN')];

/** A bad photo path is 400 (not the usual 422), and nothing past this point runs. */
const photoPathBody = (req: Request, _res: Response, next: NextFunction) => {
  const parsed = productPhotoDeleteSchema.safeParse(req.body);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message, code: i.code }));
    return next(new AppError(400, 'VALIDATION_ERROR', 'Request validation failed', details));
  }
  req.body = parsed.data;
  next();
};

essAdminRouter.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

essAdminRouter.use('/sign-in', requireIntegrationClient('admin:access'), signInVisitorLimiter, essSignInRouter);

essAdminRouter.get('/me', ...staff, wrap(async (req, res) => sendSuccess(res, essAdminService.me(req.essActor!))));

essAdminRouter.get('/overview', ...staff, wrap(async (_req, res) => sendSuccess(res, await essAdminService.overview())));
essAdminRouter.get('/insights', ...staff, wrap(async (_req, res) => sendSuccess(res, await essInsightsService.adminInsights())));

/** Read-only view of website requests; approving happens in the PYS Approval Inbox. */
essAdminRouter.get(
  '/leads',
  ...staff,
  validate({ query: leadsQuerySchema }),
  wrap(async (req, res) => sendSuccess(res, await intakeService.list(req.query as any)))
);

/* sellers (S14 F2) */
essAdminRouter.use('/sellers', adminSellersRouter);

/* what a seller OWNER asked ESS to change (S14 R2.4): ESS Admin only */
essAdminRouter.get(
  '/change-requests',
  ...admin,
  validate({ query: adminChangeRequestsQuerySchema }),
  wrap(async (req, res) => {
    const { status, page } = req.query as unknown as { status: 'PENDING' | 'DECIDED'; page: number };
    sendSuccess(res, await sellerChangeRequestsService.listForStaff(req.essActor!, staffScope(), status, page));
  }),
);
essAdminRouter.post(
  '/change-requests/:id/apply',
  ...admin,
  validate({ params: changeRequestIdParamSchema, body: changeRequestApplySchema }),
  wrap(async (req, res) =>
    sendSuccess(res, {
      request: await sellerChangeRequestsService.apply(req.essActor!, staffScope(), String(req.params.id), {
        confirmDuplicateGstin: req.body.confirmDuplicateGstin === true,
      }),
    }),
  ),
);
essAdminRouter.post(
  '/change-requests/:id/reject',
  ...admin,
  validate({ params: changeRequestIdParamSchema, body: changeRequestRejectSchema }),
  wrap(async (req, res) =>
    sendSuccess(res, { request: await sellerChangeRequestsService.reject(req.essActor!, staffScope(), String(req.params.id), req.body.reason) }),
  ),
);

/* products: the list; listing drafts, approval, stock and take-down are in adminListings (S14 F3) */
essAdminRouter.get('/products', ...staff, wrap(async (_req, res) => sendSuccess(res, { products: await essAdminService.listProducts() })));
essAdminRouter.use(adminListingsRouter);
/* product photos (S10): list uploaded photos; a one-time link the browser uploads one photo to; delete an unused one */
essAdminRouter.get('/product-photos', ...staff, wrap(async (_req, res) => sendSuccess(res, { photos: await productPhotoStorage.list() })));
essAdminRouter.post(
  '/product-photos/upload-link',
  ...staff,
  validate({ body: productPhotoUploadSchema }),
  wrap(async (req, res) => sendSuccess(res, await productPhotoStorage.createUploadLink(req.body), 201))
);
essAdminRouter.post(
  '/product-photos/delete',
  ...staff,
  photoPathBody,
  wrap(async (req, res) => sendSuccess(res, await deleteProductPhoto(req.body.path, req.essActor!)))
);

/* content */
essAdminRouter.get('/content', ...staff, wrap(async (_req, res) => sendSuccess(res, { blocks: await essAdminService.listContent() })));
essAdminRouter.get(
  '/content/:key',
  ...staff,
  validate({ params: contentKeyParamSchema }),
  wrap(async (req, res) => sendSuccess(res, await essAdminService.getContent(String(req.params.key))))
);
essAdminRouter.put(
  '/content/:key',
  ...staff,
  validate({ params: contentKeyParamSchema, body: contentDraftSchema }),
  wrap(async (req, res) => sendSuccess(res, await essAdminService.saveDraft(String(req.params.key), req.body.body, req.essActor!)))
);
essAdminRouter.post(
  '/content/:key/publish',
  ...admin,
  validate({ params: contentKeyParamSchema }),
  wrap(async (req, res) => sendSuccess(res, await essAdminService.publish(String(req.params.key), req.essActor!)))
);

/* what the website shows (prices stay with PYS Admin) */
essAdminRouter.get('/catalog-display', ...staff, wrap(async (_req, res) => sendSuccess(res, await essAdminService.getCatalogDisplay())));
essAdminRouter.patch(
  '/catalog-display',
  ...admin,
  validate({ body: catalogDisplayPatchSchema }),
  wrap(async (req, res) => sendSuccess(res, await essAdminService.updateCatalogDisplay(req.body.items, req.essActor!)))
);

/* prices of services and AMC plans (PR 10): staff read, admin saves one row at a time */
essAdminRouter.get('/prices', ...staff, wrap(async (_req, res) => sendSuccess(res, await essAdminService.getPrices())));
essAdminRouter.patch(
  '/prices/services/:code',
  ...admin,
  validate({ params: priceCodeParamSchema, body: servicePricePatchSchema }),
  wrap(async (req, res) => sendSuccess(res, await essAdminService.updateServicePrice(String(req.params.code), req.body, req.essActor!)))
);
essAdminRouter.patch(
  '/prices/amc/:code',
  ...admin,
  validate({ params: priceCodeParamSchema, body: amcPricePatchSchema }),
  wrap(async (req, res) => sendSuccess(res, await essAdminService.updateAmcPrice(String(req.params.code), req.body, req.essActor!)))
);

/* service areas */
essAdminRouter.get('/service-areas', ...staff, wrap(async (_req, res) => sendSuccess(res, { areas: await essAdminService.listAreas() })));
essAdminRouter.put(
  '/service-areas',
  ...admin,
  validate({ body: serviceAreaSchema }),
  wrap(async (req, res) => sendSuccess(res, { areas: await essAdminService.upsertArea(req.body, req.essActor!) }))
);
essAdminRouter.delete(
  '/service-areas/:prefix',
  ...admin,
  validate({ params: prefixParamSchema }),
  wrap(async (req, res) => sendSuccess(res, { areas: await essAdminService.deleteArea(String(req.params.prefix), req.essActor!) }))
);

/* users & roles */
/* AC enquiries (S14 F6): staff hand each approved line to its seller, record the seller's price and close it.
   R1 has no seller logins, so every request acts with the staff scope (all sellers); a `sellerId` in the query only narrows the
   list, and one in the body is refused. */
essAdminRouter.get(
  '/enquiries',
  ...staff,
  validate({ query: enquiryListQuerySchema }),
  wrap(async (req, res) =>
    sendSuccess(res, {
      enquiries: await enquiriesService.listEnquiries(staffListingActor(req.essActor!), staffScope(), { requestedSellerId: (req.query as { sellerId?: string }).sellerId }),
    }),
  ),
);
essAdminRouter.post(
  '/enquiries/:lineId/quote',
  ...staff,
  validate({ params: enquiryLineParamSchema, body: enquiryQuoteSchema }),
  wrap(async (req, res) => sendSuccess(res, await enquiriesService.quoteEnquiry(staffListingActor(req.essActor!), staffScope(), String(req.params.lineId), req.body))),
);
essAdminRouter.post(
  '/enquiries/:lineId/close',
  ...staff,
  validate({ params: enquiryLineParamSchema, body: enquiryCloseSchema }),
  wrap(async (req, res) => sendSuccess(res, await enquiriesService.closeEnquiry(staffListingActor(req.essActor!), staffScope(), String(req.params.lineId), req.body))),
);
essAdminRouter.post(
  '/enquiries/:lineId/handover',
  ...staff,
  validate({ params: enquiryLineParamSchema }),
  wrap(async (req, res) => sendSuccess(res, await enquiriesService.handoverEnquiry(staffListingActor(req.essActor!), staffScope(), String(req.params.lineId)))),
);
/* R2.4: hide the customer of a finished enquiry from its seller, for good. ESS keeps its own copy. */
essAdminRouter.post(
  '/enquiries/:lineId/remove-customer',
  ...staff,
  validate({ params: enquiryLineParamSchema }),
  wrap(async (req, res) => sendSuccess(res, await enquiriesService.removeCustomer(staffListingActor(req.essActor!), staffScope(), String(req.params.lineId)))),
);
essAdminRouter.get(
  '/enquiries/:lineId/handover-text',
  ...staff,
  validate({ params: enquiryLineParamSchema }),
  wrap(async (req, res) => sendSuccess(res, await enquiriesService.getHandoverText(staffListingActor(req.essActor!), staffScope(), String(req.params.lineId)))),
);
essAdminRouter.post(
  '/enquiries/:lineId/note',
  ...staff,
  validate({ params: enquiryLineParamSchema, body: enquiryNoteSchema }),
  wrap(async (req, res) => sendSuccess(res, await enquiriesService.setEnquiryNote(staffListingActor(req.essActor!), staffScope(), String(req.params.lineId), req.body.note))),
);

essAdminRouter.get('/users', ...admin, wrap(async (_req, res) => sendSuccess(res, { users: await essAdminService.listUsers() })));
essAdminRouter.post(
  '/users',
  ...admin,
  validate({ body: roleGrantSchema }),
  wrap(async (req, res) => sendSuccess(res, await essAdminService.grantRole(req.body, req.essActor!), 201))
);
essAdminRouter.delete(
  '/users/:id',
  ...admin,
  validate({ params: grantIdParamSchema }),
  wrap(async (req, res) => sendSuccess(res, { users: await essAdminService.revokeRole(String(req.params.id), req.essActor!) }))
);
