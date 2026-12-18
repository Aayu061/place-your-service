/**
 * S14 R2.1: the seller portal switch. On only for the exact value `true` (after trim and lower-case), read per
 * call like `isMarketplaceEnabled`, so a Render env change takes effect without code changes. Off: every
 * /api/v1/ess/seller/* route answers 503 SELLER_PORTAL_DISABLED. Admin routes are not affected.
 */
export function isSellerPortalEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SELLER_PORTAL_ENABLED?.trim().toLowerCase() === 'true';
}
