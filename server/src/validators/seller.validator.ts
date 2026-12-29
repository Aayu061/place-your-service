import { z } from 'zod';
import { getIstTodayIso } from '../utils/date.js';
import { isValidGstin, normalizeGstin } from '../services/marketplace/sellerRules.js';

/**
 * Inputs of the ESS admin seller routes (S14 F2). Every schema is .strict(): a body that carries `status`,
 * `sellerCode` (on update), `verifiedBy`, `isFirstParty` or anything else unknown is refused with 422.
 * Text limits match the CHECKs on public.sellers (20261119010000_ess_storefront_foundations.sql).
 */

const blankToNull = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? null : v);
const requiredText = (min: number, max: number) => z.string().trim().min(min).max(max);
const nullableText = (max: number) => z.preprocess(blankToNull, z.string().trim().max(max).nullable());

const gstin = z.preprocess(
  blankToNull,
  z
    .string()
    .transform(normalizeGstin)
    .refine(isValidGstin, 'Enter a valid 15-character GSTIN with a real state code')
    .nullable(),
);

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .refine((s) => {
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
  }, 'Not a real date');
const notFuture = (s: string) => s <= getIstTodayIso();

const sellerFields = {
  legalName: requiredText(2, 200),
  tradeName: nullableText(200),
  gstin,
  address: nullableText(500),
  phone: nullableText(20),
  email: nullableText(254),
  grievanceOfficerName: nullableText(120),
  grievanceOfficerEmail: nullableText(254),
  grievanceOfficerPhone: nullableText(20),
  returnPolicy: nullableText(2000),
  agreementAcceptedOn: z.preprocess(blankToNull, isoDate.refine(notFuture, 'The agreement date cannot be in the future').nullable()),
};

export const sellerCode = z
  .string()
  .trim()
  .transform((s) => s.toUpperCase())
  .pipe(z.string().regex(/^[A-Z0-9][A-Z0-9-]{1,30}$/, '2 to 31 capital letters, digits or dashes'));

export const sellerCreateSchema = z
  .object({
    sellerCode,
    ...sellerFields,
    tradeName: sellerFields.tradeName.optional(),
    gstin: sellerFields.gstin.optional(),
    address: sellerFields.address.optional(),
    phone: sellerFields.phone.optional(),
    email: sellerFields.email.optional(),
    grievanceOfficerName: sellerFields.grievanceOfficerName.optional(),
    grievanceOfficerEmail: sellerFields.grievanceOfficerEmail.optional(),
    grievanceOfficerPhone: sellerFields.grievanceOfficerPhone.optional(),
    returnPolicy: sellerFields.returnPolicy.optional(),
    agreementAcceptedOn: sellerFields.agreementAcceptedOn.optional(),
    confirmDuplicateGstin: z.boolean().optional(),
  })
  .strict();
export type SellerCreateBody = z.infer<typeof sellerCreateSchema>;
/** What the service stores: the body without the confirmation flag. */
export type SellerInput = Omit<SellerCreateBody, 'confirmDuplicateGstin'>;

export const sellerPatchSchema = z
  .object({
    legalName: sellerFields.legalName.optional(),
    tradeName: sellerFields.tradeName.optional(),
    gstin: sellerFields.gstin.optional(),
    address: sellerFields.address.optional(),
    phone: sellerFields.phone.optional(),
    email: sellerFields.email.optional(),
    grievanceOfficerName: sellerFields.grievanceOfficerName.optional(),
    grievanceOfficerEmail: sellerFields.grievanceOfficerEmail.optional(),
    grievanceOfficerPhone: sellerFields.grievanceOfficerPhone.optional(),
    returnPolicy: sellerFields.returnPolicy.optional(),
    agreementAcceptedOn: sellerFields.agreementAcceptedOn.optional(),
    confirmDuplicateGstin: z.boolean().optional(),
  })
  .strict();
export type SellerPatchBody = z.infer<typeof sellerPatchSchema>;
export type SellerPatch = Omit<SellerPatchBody, 'confirmDuplicateGstin'>;

/**
 * S14 R2.4: what a seller OWNER may ask ESS to change, with the rules of sellerPatchSchema. Strict at both levels: status,
 * seller code, agreement date, seller id and anything else is refused.
 */
export const sellerChangeRequestSchema = z
  .object({
    changes: sellerPatchSchema
      .omit({ agreementAcceptedOn: true, confirmDuplicateGstin: true })
      .refine((c) => Object.values(c).some((v) => v !== undefined), 'Change at least one detail.'),
  })
  .strict();
export type SellerChangeRequestBody = z.infer<typeof sellerChangeRequestSchema>;

/** The seller area's request list. Unknown keys (a sellerId) are dropped. */
export const sellerChangeRequestsQuerySchema = z.object({
  page: z.preprocess((v) => (v === undefined || v === '' ? 1 : Number(v)), z.number().int().min(1).max(10_000)),
});

/** ESS Admin and change requests (R2.4). */
export const changeRequestIdParamSchema = z.object({ id: z.guid() });
export const adminChangeRequestsQuerySchema = sellerChangeRequestsQuerySchema.extend({
  status: z.enum(['PENDING', 'DECIDED']).default('PENDING'),
});
export const changeRequestApplySchema = z.object({ confirmDuplicateGstin: z.boolean().optional() }).strict();
export const changeRequestRejectSchema = z.object({ reason: z.string().trim().min(1, 'Write a reason').max(500) }).strict();

/**
 * What the ESS Admin checked (spec F2 "Verification procedure"): GST portal status and legal name seen, how the
 * phone number on record was confirmed, the date checked, a note. Who recorded it and when come from the session.
 */
export const verificationSchema = z
  .object({
    checkedOn: isoDate.refine(notFuture, 'The check date cannot be in the future').optional(),
    portalStatus: z.literal('ACTIVE', { error: 'The GSTIN must show Active on the GST portal' }),
    legalNameSeen: requiredText(2, 200),
    phoneConfirmedVia: requiredText(2, 200),
    note: z.preprocess(blankToNull, z.string().trim().max(1000).nullable()).optional(),
  })
  .strict();
export type VerificationInput = z.infer<typeof verificationSchema>;

export const sellerStatusSchema = z
  .object({
    to: z.enum(['PENDING_REVIEW', 'ACTIVE', 'SUSPENDED', 'REJECTED']),
    reason: z.preprocess(blankToNull, z.string().trim().max(500).nullable()).optional(),
  })
  .strict();
export type SellerStatusBody = z.infer<typeof sellerStatusSchema>;

export const sellerIdParamSchema = z.object({ id: z.guid() });
/** The request (web_intakes row) a seller is created from; the id comes only from the path. */
export const intakeIdParamSchema = z.object({ intakeId: z.guid() });

/** ESS Admin: invite a seller user (S14 R2.1). The seller comes from the path only; unknown fields are refused. */
export const sellerUserInviteSchema = z
  .object({
    email: z.string().trim().toLowerCase().max(254).email('Enter a valid email address'),
    fullName: requiredText(2, 120),
    role: z.enum(['OWNER', 'MEMBER']),
  })
  .strict();
export type SellerUserInviteInput = z.infer<typeof sellerUserInviteSchema>;

export const sellerUserParamSchema = z.object({ id: z.guid(), userId: z.guid() });
