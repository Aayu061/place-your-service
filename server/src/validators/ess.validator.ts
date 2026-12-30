import { z } from 'zod';
import { indianMobile } from './intake.validator.js';

/**
 * Inputs of the signed ESS website API (/api/v1/ess): public reads, tracking and the ESS admin area.
 * Validation errors answer 422 like the rest of /api/v1/ess.
 */

const blankToUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);
const optionalText = (max: number) => z.preprocess(blankToUndefined, z.string().trim().min(1).max(max).optional());
const nullableText = (max: number) =>
  z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? null : v), z.string().trim().max(max).nullable().optional());

export const CONTENT_KEY_RE = /^[a-z0-9]+(\.[a-z0-9-]+)*$/;
export const contentKey = z.string().trim().max(80).regex(CONTENT_KEY_RE, 'Invalid content key');

/* ------------------------------------------------------------- public reads */

export const contentQuerySchema = z.object({
  keys: z
    .string()
    .trim()
    .min(1, 'keys is required')
    .transform((v) => [...new Set(v.split(',').map((k) => k.trim()).filter(Boolean))])
    .pipe(z.array(contentKey).min(1).max(20)),
});

export const pincodeParamSchema = z.object({
  pincode: z.string().trim().regex(/^[1-9][0-9]{5}$/, 'Pincode is 6 digits'),
});

export const productIdParamSchema = z.object({
  id: z.string().trim().min(1).max(100),
});

/** S10: ask for a one-time upload link for a product photo (the bucket enforces the same limits). */
export const productPhotoUploadSchema = z.object({
  contentType: z.enum(['image/jpeg', 'image/png', 'image/webp']),
  sizeBytes: z.number().int().min(1).max(5 * 1024 * 1024),
});

/**
 * S14 R2.2b: delete one ESS product photo. Exactly the shape the staff upload link makes (`<date>/<uuid>.<ext>`), so a
 * seller folder, `..` or a LIKE wildcard can never get through.
 */
export const productPhotoDeleteSchema = z
  .object({
    path: z.string().regex(/^\d{4}-\d{2}-\d{2}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$/, 'Not a product photo'),
  })
  .strict();

export const trackSchema = z
  .object({
    code: z.string().trim().min(6).max(20),
    phone: indianMobile,
    clientIpHash: optionalText(128),
  })
  .strict();
export type TrackInput = z.infer<typeof trackSchema>;

/* ------------------------------------------------------------- ESS admin */

const money = z.number().finite().min(0).max(10_000_000);

const productBase = z
  .object({
    id: z.preprocess(blankToUndefined, z.string().trim().regex(/^[a-z0-9][a-z0-9-]{1,80}$/, 'Use lowercase letters, digits and -').optional()),
    name: z.string().trim().min(2).max(200),
    category: z.string().trim().regex(/^[a-z_]{2,40}$/).default('new_ac'),
    brand: nullableText(60),
    modelNumber: nullableText(80),
    tonnage: nullableText(20),
    starRating: nullableText(20),
    price: money.nullable().optional(),
    mrp: money.nullable().optional(),
    stock: z.number().int().min(0).max(100_000).optional(),
    isCustomQuote: z.boolean().optional(),
    description: nullableText(4000),
    coolingCapacity: nullableText(60),
    powerConsumption: nullableText(60),
    refrigerant: nullableText(40),
    noiseLevel: nullableText(40),
    dimensions: nullableText(120),
    warranty: nullableText(200),
    keyFeatures: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
    imageUrl: z.preprocess(blankToUndefined, z.string().trim().url().max(1000).nullable().optional()),
    spaceType: nullableText(60),
    idealFor: nullableText(120),
    countryOfOrigin: nullableText(80),
    manufacturerName: nullableText(200),
    manufacturerAddress: nullableText(500),
    consumerCare: nullableText(300),
    isPublished: z.boolean().optional(),
    displayOrder: z.number().int().min(0).max(100_000).optional(),
  })
  .strict();

/** The product's column names, for the field-classification test (F3-05). Not a schema: nothing may parse a product body with it. */
export const PRODUCT_SCHEMA_KEYS: readonly string[] = Object.keys(productBase.shape);

/** Draft body of a content block: any JSON object, size-limited (checked again in the service). */
export const contentDraftSchema = z
  .object({ body: z.record(z.string(), z.unknown()) })
  .strict();

/** The business details block drives the footer, legal pages and emails; its shape is fixed. */
export const businessIdentitySchema = z
  .object({
    legalName: z.string().trim().min(2).max(200),
    tradeName: z.string().trim().min(2).max(200),
    proprietorName: z.string().trim().max(120).nullable(),
    gstin: z.string().trim().regex(/^[0-9]{2}[A-Z0-9]{13}$/, 'GSTIN is 15 characters').nullable(),
    address: z.string().trim().min(5).max(500),
    phone: z.string().trim().min(6).max(20),
    whatsapp: z.string().trim().max(20).nullable(),
    email: z.string().trim().email().max(254),
    hours: z.string().trim().min(2).max(120),
    warrantyDays: z.number().int().min(0).max(3650),
    grievanceOfficer: z
      .object({
        name: z.string().trim().max(120).nullable(),
        email: z.string().trim().email().max(254).nullable(),
        phone: z.string().trim().max(20).nullable(),
      })
      .strict(),
  })
  .strict();

export const catalogDisplayPatchSchema = z
  .object({
    items: z
      .array(
        z
          .object({
            type: z.enum(['SERVICE', 'AMC']),
            code: z.string().trim().regex(/^[A-Za-z0-9-]{1,60}$/, 'Invalid code'),
            isPublic: z.boolean().optional(),
            displayOrder: z.number().int().min(0).max(100_000).optional(),
          })
          .strict()
      )
      .min(1)
      .max(200),
  })
  .strict();

/* ---- price editor (PR 10) ---- */
const moneySchema = z
  .number()
  .min(0.01, 'A price must be at least 0.01')
  .max(10_000_000)
  .refine((n) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6, 'At most 2 decimal places');
const gstRateSchema = z.union([z.literal(0), z.literal(5), z.literal(12), z.literal(18), z.literal(28), z.literal(40)]);
const expectedUpdatedAtSchema = z.iso.datetime({ offset: true });
const priceCodeSchema = z.string().trim().regex(/^[A-Za-z0-9-]{1,60}$/, 'Invalid code');

export const priceCodeParamSchema = z.object({ code: priceCodeSchema });

export const servicePricePatchSchema = z
  .object({
    expectedUpdatedAt: expectedUpdatedAtSchema,
    name: z.string().trim().min(2).max(150).optional(),
    basePrice: moneySchema.nullable().optional(),
    gstRatePercent: gstRateSchema.optional(),
  })
  .strict()
  .refine((b) => b.name !== undefined || b.basePrice !== undefined || b.gstRatePercent !== undefined, 'Nothing to change');

export const amcPricePatchSchema = z
  .object({
    expectedUpdatedAt: expectedUpdatedAtSchema,
    name: z.string().trim().min(2).max(150).optional(),
    rates: z
      .object({
        splitSmall: moneySchema.nullable().optional(),
        splitLarge: moneySchema.nullable().optional(),
        windowSmall: moneySchema.nullable().optional(),
        windowLarge: moneySchema.nullable().optional(),
        flat: moneySchema.nullable().optional(),
      })
      .strict()
      .optional(),
    gstRatePercent: gstRateSchema.optional(),
  })
  .strict()
  .refine(
    (b) =>
      b.name !== undefined ||
      b.gstRatePercent !== undefined ||
      (b.rates !== undefined && Object.values(b.rates).some((v) => v !== undefined)),
    'Nothing to change'
  );

export const serviceAreaSchema = z
  .object({
    pincodePrefix: z.string().trim().regex(/^[1-9][0-9]{1,5}$/, 'Use 2–6 digits of the pincode'),
    label: z.string().trim().min(2).max(120),
    isActive: z.boolean().default(true),
    notes: nullableText(300),
  })
  .strict();

const quoteTotal = money.refine((n) => n > 0, 'Enter the price');
/** The price time the person's page showed; null: no price yet. */
const expectedQuotedAt = z.iso.datetime({ offset: true }).nullable();

/**
 * Price for one AC enquiry line as staff send it (per unit, GST included). Note up to 500 characters (S14 R10-11).
 * Without expectedQuotedAt the price is saved whatever the page showed.
 */
export const enquiryQuoteSchema = z
  .object({ total: quoteTotal, note: nullableText(500), expectedQuotedAt: expectedQuotedAt.optional() })
  .strict();

/** A seller's note goes into an email sent in ESS's name: no link, email address or payment ID. */
const LINK_OR_PAYMENT_ID = /(:\/\/|www\.|@|\b[a-z0-9-]+\.(com|in|net|org|co|link|me|io|ly|gl|gle|shop|store|xyz|app|site|online|info|biz|page|cc)\b)/i;
/** Full-width and invisible characters must not hide one. Only this copy is tested: the note is stored as typed. */
const hasLinkOrPaymentId = (note: string) => LINK_OR_PAYMENT_ID.test(note.normalize('NFKC').replace(/[\u00AD\u200B-\u200D\u2060\uFEFF]/g, ''));
export const sellerEnquiryQuoteSchema = z
  .object({
    total: quoteTotal,
    note: nullableText(500).refine((v) => v == null || !hasLinkOrPaymentId(v), 'Links, email addresses and payment IDs are not allowed in this note.'),
    expectedQuotedAt,
  })
  .strict();

/** Why an enquiry line was closed as not taken (S14 F6). */
export const ENQUIRY_CLOSE_REASONS = ['SELLER_NO_RESPONSE', 'CUSTOMER_NOT_INTERESTED', 'OTHER'] as const;
export type EnquiryCloseReason = (typeof ENQUIRY_CLOSE_REASONS)[number];

/** NOT_TAKEN needs a reason; SOLD takes none. The note is optional free text, never logged. */
export const enquiryCloseSchema = z
  .object({
    result: z.enum(['SOLD', 'NOT_TAKEN']),
    reason: z.enum(ENQUIRY_CLOSE_REASONS).optional(),
    note: nullableText(500),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.result === 'NOT_TAKEN' && !v.reason) ctx.addIssue({ code: 'custom', path: ['reason'], message: 'Choose why it was not taken' });
    if (v.result === 'SOLD' && v.reason) ctx.addIssue({ code: 'custom', path: ['reason'], message: 'A reason is only for "not taken"' });
  });

/** The seller's close: SELLER_NO_RESPONSE is a staff reason, and "OTHER" must say why (ESS reads the note). */
export const sellerEnquiryCloseSchema = z
  .object({
    result: z.enum(['SOLD', 'NOT_TAKEN']),
    reason: z.enum(['CUSTOMER_NOT_INTERESTED', 'OTHER']).optional(),
    note: nullableText(500),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.result === 'NOT_TAKEN' && !v.reason) ctx.addIssue({ code: 'custom', path: ['reason'], message: 'Choose why it was not taken' });
    if (v.result === 'SOLD' && v.reason) ctx.addIssue({ code: 'custom', path: ['reason'], message: 'A reason is only for "not taken"' });
    if (v.reason === 'OTHER' && !v.note) ctx.addIssue({ code: 'custom', path: ['note'], message: 'Write a short note for ESS' });
  });

/** A chase note on an open line ("keeps it open with a note"). */
export const enquiryNoteSchema = z.object({ note: z.string().trim().min(1, 'Write a note').max(500) }).strict();

/** `sellerId` can only narrow the list (resolveSellerFilter). */
export const enquiryListQuerySchema = z.object({ sellerId: z.string().trim().min(1).max(100).optional() });
/** The seller area's list. Unknown keys (a sellerId) are dropped: the seller comes from the session only. */
export const sellerEnquiriesQuerySchema = z.object({
  tab: z.preprocess(blankToUndefined, z.enum(['waiting', 'sent', 'closed']).default('waiting')),
  page: z.preprocess((v) => (v === undefined || v === '' ? 1 : Number(v)), z.number().int().min(1).max(10_000)),
});
/** The seller area's activity page. Unknown keys (a sellerId) are dropped. */
export const sellerActivityQuerySchema = z.object({
  page: z.preprocess((v) => (v === undefined || v === '' ? 1 : Number(v)), z.number().int().min(1).max(10_000)),
});
/** The seller area's messages. Unknown keys (a sellerId) are dropped. */
export const sellerNotificationsQuerySchema = z.object({
  page: z.preprocess((v) => (v === undefined || v === '' ? 1 : Number(v)), z.number().int().min(1).max(10_000)),
});
export const notificationIdParamSchema = z.object({ id: z.string().uuid('Not a valid message id') });
/** The messages on one page, by exact id. */
export const sellerNotificationsReadSchema = z.object({ ids: z.array(z.string().uuid()).min(1).max(20) }).strict();
export const enquiryLineParamSchema = z.object({ lineId: z.string().trim().min(1).max(100) });

export const roleGrantSchema = z
  .object({
    email: z.string().trim().toLowerCase().email().max(254),
    fullName: optionalText(120),
    role: z.enum(['ESS_ADMIN', 'ESS_STAFF']),
  })
  .strict();

/** S14 R2.5: before a password check. A missing or malformed clientIpHash is never refused (one shared visitor key). */
export const signInAttemptSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  clientIpHash: z.unknown().optional(),
});
/** After a good sign-in. Not strict: a body email is dropped, the email comes only from the token. */
export const signInSuccessSchema = z.object({ clientIpHash: z.unknown().optional() });

export const grantIdParamSchema = z.object({ id: z.string().uuid() });
export const contentKeyParamSchema = z.object({ key: contentKey });
export const prefixParamSchema = z.object({ prefix: z.string().regex(/^[1-9][0-9]{1,5}$/) });

export const leadsQuerySchema = z.object({
  status: z.preprocess(blankToUndefined, z.enum(['PENDING_REVIEW', 'APPROVED', 'REJECTED', 'DUPLICATE', 'SPAM']).optional()),
  kind: z.preprocess(
    blankToUndefined,
    z.enum(['SERVICE_BOOKING', 'AMC_REQUEST', 'PRODUCT_ENQUIRY', 'CONTACT', 'BASKET', 'SELLER_INTEREST']).optional()
  ),
  /** '1' leaves rejected requests out. A status filter wins. */
  hideRejected: z.preprocess(blankToUndefined, z.enum(['1']).optional()),
  search: z.preprocess(blankToUndefined, z.string().trim().max(100).optional()),
  page: z.preprocess((v) => (v === undefined || v === '' ? 1 : Number(v)), z.number().int().min(1).max(10_000)),
  pageSize: z.preprocess((v) => (v === undefined || v === '' ? 25 : Number(v)), z.number().int().min(1).max(100)),
});
