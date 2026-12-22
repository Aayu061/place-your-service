import { z } from 'zod';
import { env } from '../config/env.js';
import { ESS_PRODUCT_PHOTOS_BUCKET, SELLER_CODE_PATTERN } from '../services/mediaStorage.service.js';
import { LISTING_APPROVAL_FIELDS } from '../services/marketplace/listingFields.js';

/**
 * Inputs of the ESS admin listing routes (S14 F3).
 *
 * `listingDraftSchema` is the payload of a draft: only the 21 approval fields, all optional (a draft may be incomplete),
 * `.strict()` so `isPublished`, `sellerId`, `displayOrder`, `id`, `stock` or any unknown key is refused (422) and can never
 * reach `ess_products`. Text is kept exactly as typed (trimmed only): it is shown as text, never as markup (Review Focus 5).
 * `submitIssues` is the stricter check that runs when a draft is sent for review.
 */

const MAX_PRICE = 10_000_000;
export const LISTING_CATEGORIES = ['new_ac', 'residential', 'commercial', 'industrial'] as const;
const NOT_NEW_CATEGORY = /refurb|used|second|spare/i;

const blankToNull = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? null : v);
const nullableText = (max: number) => z.preprocess(blankToNull, z.string().trim().max(max).nullable()).optional();
const money = z.number().finite().min(0).max(MAX_PRICE);

export const listingDraftSchema = z
  .object({
    name: z.string().trim().min(2).max(200).optional(),
    category: z.string().trim().regex(/^[a-z_]{2,40}$/, 'Use lowercase letters and _').optional(),
    brand: nullableText(60),
    modelNumber: nullableText(80),
    tonnage: nullableText(20),
    starRating: nullableText(20),
    price: money.optional(),
    mrp: money.nullable().optional(),
    isCustomQuote: z.boolean().optional(),
    description: nullableText(4000),
    coolingCapacity: nullableText(60),
    powerConsumption: nullableText(60),
    refrigerant: nullableText(40),
    noiseLevel: nullableText(40),
    dimensions: nullableText(120),
    keyFeatures: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
    imageUrl: z.preprocess(blankToNull, z.string().trim().url().max(1000).nullable()).optional(),
    warranty: nullableText(200),
    countryOfOrigin: nullableText(80),
    spaceType: nullableText(60),
    idealFor: nullableText(120),
    manufacturerName: nullableText(200),
    manufacturerAddress: nullableText(500),
    consumerCare: nullableText(300),
  } satisfies Record<(typeof LISTING_APPROVAL_FIELDS)[number], z.ZodType>)
  .strict()
  .superRefine((v, ctx) => {
    if (typeof v.price === 'number' && typeof v.mrp === 'number' && v.price > v.mrp) {
      ctx.addIssue({ code: 'custom', path: ['price'], message: 'Selling price cannot be above the MRP' });
    }
  });
export type ListingPayload = z.infer<typeof listingDraftSchema>;

export interface SubmitIssue {
  field: string;
  message: string;
}

const isText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
const isMoney = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= MAX_PRICE;

/** The only image address a listing may use: a public file of the product-photo bucket. */
export function photoUrlPrefix(): string {
  return `${env.SUPABASE_URL.replace(/\/+$/, '')}/storage/v1/object/public/${ESS_PRODUCT_PHOTOS_BUCKET}/`;
}

/** Whose photo a listing must use: a seller's payload may only use that seller's own folder. */
export interface PhotoOwner {
  sellerCode: string;
}

const UUID_NAME = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

/**
 * True for exactly one kind of address: a JPEG, PNG or WebP file in the public product-photo bucket of this
 * project's storage. The address is parsed, never prefix-matched, so `..`, `%2e`, a backslash, a query or a
 * fragment cannot steer it into another folder, bucket or site.
 *
 * With `owner` (S14 R2.2, a seller's payload) the path must be exactly
 * `/storage/v1/object/public/ess-product-photos/sellers/<code>/<yyyy-mm-dd>/<uuid>.<jpg|png|webp>`, the shape the seller
 * upload link makes: never another seller's folder, never an ESS date folder. Without it, the staff rule (any photo file
 * of the bucket).
 */
export function isListingPhotoUrl(value: string, owner?: PhotoOwner): boolean {
  if (/\.\.|%2e|\\/i.test(value)) return false;
  let url: URL;
  let base: URL;
  try {
    url = new URL(value);
    base = new URL(photoUrlPrefix());
  } catch {
    return false;
  }
  if (url.origin !== base.origin || url.search || url.hash) return false;
  const bucketPath = `/storage/v1/object/public/${ESS_PRODUCT_PHOTOS_BUCKET}/`;
  if (!url.pathname.startsWith(bucketPath)) return false;
  if (owner) {
    if (url.username || url.password) return false;
    if (typeof owner.sellerCode !== 'string' || !SELLER_CODE_PATTERN.test(owner.sellerCode)) return false;
    // the code is [A-Z0-9-] only (checked above), so it is safe inside the pattern
    const exact = new RegExp(`^/sellers/${owner.sellerCode}/\\d{4}-\\d{2}-\\d{2}/${UUID_NAME}\\.(jpg|png|webp)$`);
    return exact.test(url.pathname.slice(bucketPath.length - 1));
  }
  const last = url.pathname.slice(url.pathname.lastIndexOf('/') + 1);
  return /\.(jpe?g|png|webp)$/i.test(last);
}

/** The path inside the bucket of an address isListingPhotoUrl accepts; null for anything else. */
export function listingPhotoPath(value: string): string | null {
  if (!isListingPhotoUrl(value)) return null;
  try {
    return decodeURIComponent(new URL(value).pathname.slice(`/storage/v1/object/public/${ESS_PRODUCT_PHOTOS_BUCKET}/`.length));
  } catch {
    return null;
  }
}

export const SELLER_PHOTO_TEXT = 'Use a photo you uploaded for this seller.';

/**
 * What is still wrong with a listing before it may go for review. Tolerates any value types (a draft is only
 * zod-checked field by field), so a wrong type is reported, never thrown. `photoOwner` (a seller's submit) narrows the
 * photo rule to that seller's own folder.
 */
export function submitIssues(payload: ListingPayload, photoOwner?: PhotoOwner): SubmitIssue[] {
  const p = payload as Record<string, unknown>;
  const issues: SubmitIssue[] = [];
  const add = (field: string, message: string) => issues.push({ field, message });

  const required: Array<[string, string]> = [
    ['name', 'Enter the product name'],
    ['brand', 'Enter the brand'],
    ['modelNumber', 'Enter the model number'],
    ['warranty', 'Enter the warranty'],
    ['countryOfOrigin', 'Enter the country of origin'],
    ['starRating', 'Enter the star rating'],
    ['manufacturerName', 'Enter the manufacturer or importer'],
    ['manufacturerAddress', 'Enter the manufacturer or importer address'],
    ['consumerCare', 'Enter the consumer care phone or email'],
  ];
  for (const [field, message] of required) if (!isText(p[field])) add(field, message);

  const { price, mrp } = p;
  if (price !== undefined && price !== null && !isMoney(price)) {
    add('price', `Price must be a number from 0 to ${MAX_PRICE.toLocaleString('en-IN')}`);
  } else if (p.isCustomQuote !== true && !(typeof price === 'number' && price > 0)) {
    add('price', 'Enter a price above 0, or mark the listing as price on request');
  }
  if (mrp === undefined || mrp === null || mrp === 0) {
    add('mrp', 'Enter the MRP');
  } else if (!isMoney(mrp) || mrp < 1) {
    add('mrp', `MRP must be a number from 1 to ${MAX_PRICE.toLocaleString('en-IN')}`);
  } else if (typeof price === 'number' && typeof mrp === 'number' && isMoney(price) && price > 0 && price > mrp) {
    add('price', 'Selling price cannot be above the MRP');
  }

  const category = p.category;
  if (typeof category !== 'string' || !(LISTING_CATEGORIES as readonly string[]).includes(category) || NOT_NEW_CATEGORY.test(category)) {
    add('category', 'Choose a category: new AC, residential, commercial or industrial');
  }

  const image = p.imageUrl;
  if (!isText(image) || !isListingPhotoUrl(image, photoOwner)) {
    add('imageUrl', photoOwner ? SELLER_PHOTO_TEXT : 'Use a photo uploaded to the ESS product photos');
  }
  return issues;
}

/* ------------------------------------------------------------------ route inputs */

/** An ISO-like timestamp exactly as the database returned it (microseconds and offset kept); never re-parsed. */
export const expectedUpdatedAt = z
  .string()
  .trim()
  .max(40)
  .regex(/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}(:?\d{2})?)?$/, 'Use the timestamp the listing was loaded with');

export const revisionIdParamSchema = z.object({ id: z.string().uuid('Not a valid listing id') });

export const listingsQuerySchema = z.object({
  status: z.enum(['DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED', 'WITHDRAWN']).optional(),
  sellerId: z.string().trim().uuid('Not a valid seller id').optional(),
  page: z.coerce.number().int('Not a valid page').min(0, 'Not a valid page').max(100000, 'Not a valid page').optional(),
});

export const listingCreateSchema = z.object({ sellerId: z.string().uuid('Not a valid seller id'), payload: listingDraftSchema }).strict();
export const changeDraftSchema = z.object({ payload: listingDraftSchema }).strict();
export const listingEditSchema = z.object({ payload: listingDraftSchema, expectedUpdatedAt }).strict();
export const listingApproveSchema = z.object({ expectedUpdatedAt }).strict();
export const listingRejectSchema = z
  .object({ reason: z.string().trim().min(1, 'A reason is required').max(500), expectedUpdatedAt })
  .strict();
/** ESS Admin closes a seller's unsent draft: the reason is shown to the seller. */
export const listingCloseSchema = listingRejectSchema;
export const stockSchema = z.object({ stock: z.number().int().min(0).max(100_000) }).strict();
export const displayOrderSchema = z.object({ displayOrder: z.number().int().min(0).max(100_000) }).strict();

/*
 * S14 R2.2: the seller routes (/api/v1/ess/seller). The seller id always comes from the session: a body never carries
 * one (`.strict()` refuses it, and `listingDraftSchema` refuses `sellerId`, `displayOrder`, `stock` and `isPublished`
 * inside the payload), and the list query has no `sellerId` (an unknown query key is dropped, so it is never used).
 * The stock body is `stockSchema`, as for staff.
 */
export const sellerListingCreateSchema = z.object({ payload: listingDraftSchema }).strict();
export const sellerChangeDraftSchema = z.object({ payload: listingDraftSchema }).strict();
export const sellerListingEditSchema = z.object({ payload: listingDraftSchema, expectedUpdatedAt }).strict();
/** `view=new`: the new listings that are not live (every status but APPROVED). */
export const sellerListingsQuerySchema = listingsQuerySchema.omit({ sellerId: true }).extend({ view: z.enum(['new']).optional() });
export const sellerProductsQuerySchema = listingsQuerySchema.pick({ page: true });
