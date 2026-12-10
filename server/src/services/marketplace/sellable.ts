/**
 * S14 F1: the one rule that decides whether a customer may see or enquire about a product.
 *
 * `MARKETPLACE_ENABLED` controls outside-seller listings only. ESS's own (first-party) products ignore
 * it and follow their own publication state; outside sellers' products are hidden and cannot be put in a
 * new enquiry while it is off. Lines already approved by PYS are not affected (they never come here).
 */

/** On only for the exact value `true` (after trim and lower-case), like PORTAL_ENABLED. Read per call. */
export function isMarketplaceEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MARKETPLACE_ENABLED?.trim().toLowerCase() === 'true';
}

/**
 * Sellable = seller ACTIVE, product published, and either first party or the marketplace switch on.
 * A missing seller or an unknown publication state is never sellable (both columns are NOT NULL).
 */
export function isSellable(
  p: { is_published: boolean | null },
  s: { status: string; is_first_party: boolean } | null,
  marketplaceOn: boolean,
): boolean {
  if (!s || s.status !== 'ACTIVE') return false;
  if (p.is_published !== true) return false;
  return s.is_first_party === true || marketplaceOn;
}
