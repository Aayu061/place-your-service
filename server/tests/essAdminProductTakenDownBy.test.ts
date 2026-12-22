import { describe, it, expect, vi, beforeEach } from 'vitest';
import { getSupabaseClient } from '../src/lib/supabase.js';
import { essAdminService } from '../src/services/essAdmin.service.js';

vi.mock('../src/lib/supabase.js', () => ({ getSupabaseClient: vi.fn() }));

/** S14 R2.2 (R22-14): the admin product answers carry takenDownBy so ESS-web can say who took a listing down. */

const base = { name: 'AC', category: 'AC', stock: 1, in_stock: true, is_published: false, display_order: 1 };
const products = [
  { ...base, id: 'p-staff', taken_down_by_kind: 'STAFF' },
  { ...base, id: 'p-seller', taken_down_by_kind: 'SELLER' },
  { ...base, id: 'p-live', is_published: true, taken_down_by_kind: null },
  { ...base, id: 'p-hidden-null', taken_down_by_kind: null }, // hidden by an API server without the column
  { ...base, id: 'p-shown-stale', is_published: true, taken_down_by_kind: 'STAFF' }, // put back by one
  { ...base, id: 'p-old' }, // column absent from the row
];

function chain(data: any[]) {
  const b: any = { select: () => b, order: () => b, in: () => b, then: (res: any) => res({ data, error: null }) };
  return b;
}

beforeEach(() => {
  vi.mocked(getSupabaseClient).mockReturnValue({
    from: (table: string) => chain(table === 'ess_products' ? products : []),
  } as any);
});

describe('essAdminService.listProducts takenDownBy', () => {
  it('is read with the shown state: shown -> null, hidden with no value -> STAFF', async () => {
    const list = await essAdminService.listProducts();
    const by = Object.fromEntries(list.map((p) => [p.id, p.takenDownBy]));
    expect(by).toEqual({
      'p-staff': 'STAFF', 'p-seller': 'SELLER', 'p-live': null, 'p-hidden-null': 'STAFF', 'p-shown-stale': null, 'p-old': 'STAFF',
    });
  });
});
