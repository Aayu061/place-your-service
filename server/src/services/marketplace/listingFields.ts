/**
 * S14 F3: how each editable product field of a listing is treated.
 *
 * - APPROVAL fields change what the customer is told; an outside seller's edit waits for ESS approval.
 * - IMMEDIATE fields (stock, take down / put back) apply at once.
 * - ADMIN_ONLY fields are set by ESS staff only and are never part of a seller's draft.
 *
 * Every key of the product schema (`productBase` in ess.validator.ts) except `id` is in exactly one list
 * (test F3-05), so a new product field cannot be added without deciding how it is reviewed.
 */

export const LISTING_APPROVAL_FIELDS = [
  'name',
  'category',
  'brand',
  'modelNumber',
  'tonnage',
  'starRating',
  'price',
  'mrp',
  'isCustomQuote',
  'description',
  'coolingCapacity',
  'powerConsumption',
  'refrigerant',
  'noiseLevel',
  'dimensions',
  'keyFeatures',
  'imageUrl',
  'warranty',
  'countryOfOrigin',
  'spaceType',
  'idealFor',
  'manufacturerName',
  'manufacturerAddress',
  'consumerCare',
] as const;

export const LISTING_IMMEDIATE_FIELDS = ['stock', 'isPublished'] as const;

export const LISTING_ADMIN_ONLY_FIELDS = ['displayOrder'] as const;

export type ListingApprovalField = (typeof LISTING_APPROVAL_FIELDS)[number];
export type ListingImmediateField = (typeof LISTING_IMMEDIATE_FIELDS)[number];
export type ListingAdminOnlyField = (typeof LISTING_ADMIN_ONLY_FIELDS)[number];
export type ListingField = ListingApprovalField | ListingImmediateField | ListingAdminOnlyField;

/** camelCase field → `ess_products` column (the same pairs as the database approve function writes). */
export const LISTING_COLUMN: Record<ListingField, string> = {
  name: 'name',
  category: 'category',
  brand: 'brand',
  modelNumber: 'model_number',
  tonnage: 'tonnage',
  starRating: 'star_rating',
  price: 'price',
  mrp: 'mrp',
  isCustomQuote: 'is_custom_quote',
  description: 'description',
  coolingCapacity: 'cooling_capacity',
  powerConsumption: 'power_consumption',
  refrigerant: 'refrigerant',
  noiseLevel: 'noise_level',
  dimensions: 'dimensions',
  keyFeatures: 'key_features',
  imageUrl: 'image_url',
  warranty: 'warranty',
  countryOfOrigin: 'country_of_origin',
  spaceType: 'space_type',
  idealFor: 'ideal_for',
  manufacturerName: 'manufacturer_name',
  manufacturerAddress: 'manufacturer_address',
  consumerCare: 'consumer_care',
  stock: 'stock',
  isPublished: 'is_published',
  displayOrder: 'display_order',
};
