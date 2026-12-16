import { Router, Request, Response, NextFunction } from 'express';
import { requireIntegrationClient } from '../../middleware/integrationAuth.js';
import { requireEssRole } from '../../middleware/essActor.js';
import { validate } from '../../middleware/validate.js';
import { sendSuccess } from '../../utils/apiResponse.js';
import { sellersService } from '../../services/marketplace/sellers.service.js';
import { staffScope } from '../../services/marketplace/scope.js';
import {
  intakeIdParamSchema,
  sellerCreateSchema,
  sellerIdParamSchema,
  sellerPatchSchema,
  sellerStatusSchema,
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
