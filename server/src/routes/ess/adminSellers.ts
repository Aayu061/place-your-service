import { Router, Request, Response, NextFunction } from 'express';
import { requireIntegrationClient } from '../../middleware/integrationAuth.js';
import { requireEssRole } from '../../middleware/essActor.js';
import { validate } from '../../middleware/validate.js';
import { sendSuccess } from '../../utils/apiResponse.js';
import { sellersService } from '../../services/marketplace/sellers.service.js';
import { sellerUsersService } from '../../services/marketplace/sellerUsers.service.js';
import { staffScope } from '../../services/marketplace/scope.js';
import {
  intakeIdParamSchema,
  sellerCreateSchema,
  sellerIdParamSchema,
  sellerPatchSchema,
  sellerStatusSchema,
  sellerUserInviteSchema,
  sellerUserParamSchema,
  verificationSchema,
} from '../../validators/seller.validator.js';

/**
 * ESS admin: sellers (S14 F2), mounted at /api/v1/ess/admin/sellers. R1 has no seller logins, so every
 * request acts with the staff scope (all sellers); a seller id in the body or query never changes that.
 *
 * ESS Staff: list, view, add, and edit a seller that is still PENDING_REVIEW.
 * ESS Admin: also edit any other seller, record the verification, approve / reject / suspend / reactivate.
 */
export const adminSellersRouter = Router();

const wrap =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) =>
    fn(req, res).catch(next);

const staff = [requireIntegrationClient('admin:access'), requireEssRole('ESS_STAFF')];
const admin = [requireIntegrationClient('admin:access'), requireEssRole('ESS_ADMIN')];

adminSellersRouter.get('/', ...staff, wrap(async (_req, res) => sendSuccess(res, { sellers: await sellersService.list(staffScope()) })));

/** Registered before '/:id' so that 'from-request' is never read as a seller id. ESS Admin only (R12-6). */
adminSellersRouter.get(
  '/from-request/:intakeId',
  ...admin,
  validate({ params: intakeIdParamSchema }),
  wrap(async (req, res) => sendSuccess(res, await sellersService.getRequestPrefill(req.essActor!, String(req.params.intakeId)))),
);

adminSellersRouter.post(
  '/from-request/:intakeId',
  ...admin,
  validate({ params: intakeIdParamSchema, body: sellerCreateSchema }),
  wrap(async (req, res) => {
    const { confirmDuplicateGstin, ...input } = req.body;
    sendSuccess(
      res,
      await sellersService.createFromRequest(req.essActor!, staffScope(), String(req.params.intakeId), input, { confirmDuplicateGstin: confirmDuplicateGstin === true }),
      201,
    );
  }),
);

adminSellersRouter.get(
  '/:id',
  ...staff,
  validate({ params: sellerIdParamSchema }),
  wrap(async (req, res) => sendSuccess(res, await sellersService.get(staffScope(), String(req.params.id)))),
);

adminSellersRouter.post(
  '/',
  ...staff,
  validate({ body: sellerCreateSchema }),
  wrap(async (req, res) => {
    const { confirmDuplicateGstin, ...input } = req.body;
    sendSuccess(res, await sellersService.create(req.essActor!, staffScope(), input, { confirmDuplicateGstin: confirmDuplicateGstin === true }), 201);
  }),
);

/** Staff may edit a PENDING_REVIEW seller; for any other status the service answers 403 unless ESS Admin. */
adminSellersRouter.patch(
  '/:id',
  ...staff,
  validate({ params: sellerIdParamSchema, body: sellerPatchSchema }),
  wrap(async (req, res) => {
    const { confirmDuplicateGstin, ...patch } = req.body;
    sendSuccess(res, await sellersService.update(req.essActor!, staffScope(), String(req.params.id), patch, { confirmDuplicateGstin: confirmDuplicateGstin === true }));
  }),
);

adminSellersRouter.post(
  '/:id/verification',
  ...admin,
  validate({ params: sellerIdParamSchema, body: verificationSchema }),
  wrap(async (req, res) => sendSuccess(res, await sellersService.recordVerification(req.essActor!, staffScope(), String(req.params.id), req.body))),
);

adminSellersRouter.post(
  '/:id/status',
  ...admin,
  validate({ params: sellerIdParamSchema, body: sellerStatusSchema }),
  wrap(async (req, res) =>
    sendSuccess(res, await sellersService.changeStatus(req.essActor!, staffScope(), String(req.params.id), req.body.to, req.body.reason ?? null)),
  ),
);

/**
 * Seller users (S14 R2.1), ESS Admin only. The seller id is the path id; a user id of another seller is a 404.
 * Invite and reissue answers carry the one-time link, so every answer here is no-store.
 */
const noStore = (_req: Request, res: Response, next: NextFunction) => {
  res.set('Cache-Control', 'no-store');
  next();
};

adminSellersRouter.get(
  '/:id/users',
  noStore,
  ...admin,
  validate({ params: sellerIdParamSchema }),
  wrap(async (req, res) => sendSuccess(res, { users: await sellerUsersService.list(String(req.params.id)) })),
);

adminSellersRouter.post(
  '/:id/users',
  noStore,
  ...admin,
  validate({ params: sellerIdParamSchema, body: sellerUserInviteSchema }),
  wrap(async (req, res) => sendSuccess(res, await sellerUsersService.invite(String(req.params.id), req.body, req.essActor!), 201)),
);

adminSellersRouter.post(
  '/:id/users/:userId/reissue',
  noStore,
  ...admin,
  validate({ params: sellerUserParamSchema }),
  wrap(async (req, res) => sendSuccess(res, await sellerUsersService.reissue(String(req.params.id), String(req.params.userId), req.essActor!))),
);

adminSellersRouter.delete(
  '/:id/users/:userId',
  noStore,
  ...admin,
  validate({ params: sellerUserParamSchema }),
  wrap(async (req, res) => sendSuccess(res, { user: await sellerUsersService.revoke(String(req.params.id), String(req.params.userId), req.essActor!) })),
);
