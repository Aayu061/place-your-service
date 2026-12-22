export type TakenDownBy = 'STAFF' | 'SELLER';

/**
 * Who took a product down, read from both columns: shown -> null; hidden with no value -> STAFF; otherwise the stored
 * value. An API server without `taken_down_by_kind` (R2.1, during a release or after a rollback) writes `is_published`
 * only, so the column alone can be missing on a hidden product or stale on a shown one. STAFF is the safe side: only ESS
 * can then show the product again. Never read `taken_down_by_kind` without this.
 */
export function takenDownBy(row: { is_published?: unknown; taken_down_by_kind?: unknown }): TakenDownBy | null {
  if (row.is_published !== false) return null;
  return row.taken_down_by_kind === 'SELLER' ? 'SELLER' : 'STAFF';
}
