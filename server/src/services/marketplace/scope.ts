import { ForbiddenError, NotFoundError } from '../../utils/errors.js';

/**
 * S14 seller scope (the R2 hook). Every marketplace service takes a SellerScope from the session:
 * R1 staff get `{ kind: 'ALL' }`, R2 seller logins `{ kind: 'SELLER', sellerId }`.
 *
 * A seller id from the query, body or path can only narrow a scope, never replace it, and it reaches a
 * query only through `resolveSellerFilter`. Services never take a bare `sellerId` for filtering.
 */

export type SellerScope = { kind: 'ALL' } | { kind: 'SELLER'; sellerId: string };

export type SellerFilter = { kind: 'ANY' } | { kind: 'ONE'; sellerId: string } | { kind: 'NONE' };

/** R1: ESS staff act for every seller. */
export function staffScope(): SellerScope {
  return { kind: 'ALL' };
}

/**
 * | Scope      | Requested | Result |
 * |------------|-----------|--------|
 * | ALL        | none      | ANY    |
 * | ALL        | X         | ONE X  |
 * | SELLER S   | none      | ONE S  |
 * | SELLER S   | S         | ONE S  |
 * | SELLER S   | X ≠ S     | NONE (empty list / 404) |
 *
 * null, '' and blank requests count as none.
 */
export function resolveSellerFilter(scope: SellerScope, requestedSellerId?: string | null): SellerFilter {
  const requested = typeof requestedSellerId === 'string' && requestedSellerId.trim() !== '' ? requestedSellerId : null;
  if (scope.kind === 'ALL') return requested === null ? { kind: 'ANY' } : { kind: 'ONE', sellerId: requested };
  if (requested === null || requested === scope.sellerId) return { kind: 'ONE', sellerId: scope.sellerId };
  return { kind: 'NONE' };
}

/**
 * Applies a resolved filter to a query. Returns null for NONE: the caller returns `[]` (or 404) without
 * running the query.
 */
export function applySellerFilter<Q extends { eq(col: string, v: string): Q }>(
  q: Q,
  filter: SellerFilter,
  column = 'seller_id',
): Q | null {
  if (filter.kind === 'NONE') return null;
  if (filter.kind === 'ONE') return q.eq(column, filter.sellerId);
  return q;
}

/**
 * For actions only ESS staff may take on seller data (add a seller, approve or reject a listing): a seller login
 * (R2) is refused even if a route were ever opened to it by mistake.
 */
export function requireStaffScope(scope: SellerScope, action: string): void {
  if (scope.kind !== 'ALL') throw new ForbiddenError(`Only ESS staff can ${action}.`);
}

/**
 * For a single record already loaded: outside the scope → 404 (never 403), so another seller's ids
 * are not confirmed to exist.
 */
export function assertInScope(scope: SellerScope, sellerId: string): void {
  if (scope.kind === 'SELLER' && scope.sellerId !== sellerId) throw new NotFoundError('Not found');
}
