import { describe, it, expect } from 'vitest';
import { isMarketplaceEnabled, isSellable } from '../src/services/marketplace/sellable.js';
import {
  LISTING_APPROVAL_FIELDS,
  LISTING_IMMEDIATE_FIELDS,
  LISTING_ADMIN_ONLY_FIELDS,
  LISTING_COLUMN,
} from '../src/services/marketplace/listingFields.js';
import {
  applySellerFilter,
  assertInScope,
  resolveSellerFilter,
  staffScope,
  type SellerFilter,
  type SellerScope,
} from '../src/services/marketplace/scope.js';
import { productInputSchema } from '../src/validators/ess.validator.js';
import { NotFoundError } from '../src/utils/errors.js';

/* ================================================================== F1: one sellable rule */
describe('isSellable truth table (F1-01)', () => {
  const STATUSES = ['PENDING_REVIEW', 'ACTIVE', 'SUSPENDED', 'REJECTED'];
  const cases: Array<[string, boolean, boolean, boolean]> = [];
  for (const status of STATUSES)
    for (const published of [true, false])
      for (const firstParty of [true, false])
        for (const on of [true, false]) cases.push([status, published, firstParty, on]);

  it('covers all 32 combinations', () => expect(cases).toHaveLength(32));

  it.each(cases)('status=%s published=%s firstParty=%s switch=%s', (status, published, firstParty, on) => {
    const expected = status === 'ACTIVE' && published && (firstParty || on);
    expect(isSellable({ is_published: published }, { status, is_first_party: firstParty }, on)).toBe(expected);
  });

  it('a product without a seller, or with an unknown publication state, is never sellable', () => {
    expect(isSellable({ is_published: true }, null, true)).toBe(false);
    expect(isSellable({ is_published: null }, { status: 'ACTIVE', is_first_party: true }, true)).toBe(false);
  });
});

describe('switch values (F1-02)', () => {
  it.each(['true', 'TRUE', ' true ', 'True'])('%j turns the marketplace on', (v) => {
    expect(isMarketplaceEnabled({ MARKETPLACE_ENABLED: v } as NodeJS.ProcessEnv)).toBe(true);
  });
  it.each(['1', 'yes', '', 'false', 'on', 'truee'])('%j keeps it off', (v) => {
    expect(isMarketplaceEnabled({ MARKETPLACE_ENABLED: v } as NodeJS.ProcessEnv)).toBe(false);
  });
  it('unset keeps it off', () => {
    expect(isMarketplaceEnabled({} as NodeJS.ProcessEnv)).toBe(false);
    expect(isMarketplaceEnabled({ MARKETPLACE_ENABLED: undefined } as NodeJS.ProcessEnv)).toBe(false);
  });
  it('reads process.env per call by default', () => {
    const original = process.env.MARKETPLACE_ENABLED;
    try {
      process.env.MARKETPLACE_ENABLED = 'true';
      expect(isMarketplaceEnabled()).toBe(true);
      process.env.MARKETPLACE_ENABLED = 'false';
      expect(isMarketplaceEnabled()).toBe(false);
      delete process.env.MARKETPLACE_ENABLED;
      expect(isMarketplaceEnabled()).toBe(false);
    } finally {
      if (original === undefined) delete process.env.MARKETPLACE_ENABLED;
      else process.env.MARKETPLACE_ENABLED = original;
    }
  });
});

/* ================================================================== F3-05: listing field classification */
describe('field classification (F3-05)', () => {
  const productKeys = Object.keys(productInputSchema.shape).filter((k) => k !== 'id');
  const lists: Record<string, readonly string[]> = {
    approval: LISTING_APPROVAL_FIELDS,
    immediate: LISTING_IMMEDIATE_FIELDS,
    adminOnly: LISTING_ADMIN_ONLY_FIELDS,
  };

  it('reads the product schema keys', () => expect(productKeys.length).toBeGreaterThan(20));

  it.each(productKeys)('%s is in exactly one list', (key) => {
    const hits = Object.entries(lists).filter(([, l]) => l.includes(key)).map(([n]) => n);
    expect(hits).toHaveLength(1);
  });

  it('the lists name no field the product schema does not have, and never id', () => {
    const all = [...LISTING_APPROVAL_FIELDS, ...LISTING_IMMEDIATE_FIELDS, ...LISTING_ADMIN_ONLY_FIELDS] as string[];
    expect(all.filter((k) => !productKeys.includes(k))).toEqual([]);
    expect(all).not.toContain('id');
    expect(new Set(all).size).toBe(all.length);
  });

  it('stock and isPublished are immediate; displayOrder is admin only', () => {
    expect([...LISTING_IMMEDIATE_FIELDS].sort()).toEqual(['isPublished', 'stock']);
    expect([...LISTING_ADMIN_ONLY_FIELDS]).toEqual(['displayOrder']);
  });

  it('LISTING_COLUMN maps every listed field to its snake_case column', () => {
    const all = [...LISTING_APPROVAL_FIELDS, ...LISTING_IMMEDIATE_FIELDS, ...LISTING_ADMIN_ONLY_FIELDS] as string[];
    expect(Object.keys(LISTING_COLUMN).sort()).toEqual([...all].sort());
    for (const k of all) {
      expect((LISTING_COLUMN as Record<string, string>)[k]).toBe(k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`));
    }
  });
});

/* ================================================================== seller scope (R2 hook) */
describe('resolveSellerFilter', () => {
  const ALL: SellerScope = { kind: 'ALL' };
  const S: SellerScope = { kind: 'SELLER', sellerId: 'S' };

  it('staffScope is ALL', () => expect(staffScope()).toEqual({ kind: 'ALL' }));

  it.each<[string, SellerScope, string | null | undefined, SellerFilter]>([
    ['ALL, none', ALL, undefined, { kind: 'ANY' }],
    ['ALL, X', ALL, 'X', { kind: 'ONE', sellerId: 'X' }],
    ['SELLER S, none', S, undefined, { kind: 'ONE', sellerId: 'S' }],
    ['SELLER S, S', S, 'S', { kind: 'ONE', sellerId: 'S' }],
    ['SELLER S, X', S, 'X', { kind: 'NONE' }],
  ])('%s', (_label, scope, requested, expected) => {
    expect(resolveSellerFilter(scope, requested)).toEqual(expected);
  });

  it('null and empty-string requests are treated as none', () => {
    for (const r of [null, '', '   ']) {
      expect(resolveSellerFilter(ALL, r)).toEqual({ kind: 'ANY' });
      expect(resolveSellerFilter(S, r)).toEqual({ kind: 'ONE', sellerId: 'S' });
    }
  });
});

describe('applySellerFilter', () => {
  function fakeQuery() {
    const calls: Array<[string, string]> = [];
    let executed = false;
    const q = {
      calls,
      get executed() {
        return executed;
      },
      eq(col: string, v: string) {
        calls.push([col, v]);
        return q;
      },
      then(res: (v: { data: unknown[] }) => unknown) {
        executed = true;
        return Promise.resolve({ data: [{ id: 'row' }] }).then(res);
      },
    };
    return q;
  }
  /** The caller pattern every service uses. */
  async function listVia(filter: SellerFilter, column?: string) {
    const q = fakeQuery();
    const filtered = applySellerFilter(q, filter, column);
    if (!filtered) return { q, rows: [] as unknown[] };
    const { data } = await filtered;
    return { q, rows: data };
  }

  it('ANY adds no filter', async () => {
    const { q, rows } = await listVia({ kind: 'ANY' });
    expect(q.calls).toEqual([]);
    expect(rows).toHaveLength(1);
  });

  it("ONE adds eq('seller_id', id)", async () => {
    const { q } = await listVia({ kind: 'ONE', sellerId: 'S' });
    expect(q.calls).toEqual([['seller_id', 'S']]);
  });

  it('ONE honours another column name', async () => {
    const { q } = await listVia({ kind: 'ONE', sellerId: 'S' }, 'product.seller_id');
    expect(q.calls).toEqual([['product.seller_id', 'S']]);
  });

  it('NONE runs no query and the caller returns []', async () => {
    const q = fakeQuery();
    expect(applySellerFilter(q, { kind: 'NONE' })).toBeNull();
    const { q: q2, rows } = await listVia({ kind: 'NONE' });
    expect(rows).toEqual([]);
    expect(q2.executed).toBe(false);
    expect(q2.calls).toEqual([]);
  });
});

describe('assertInScope', () => {
  it('ALL allows any seller', () => {
    expect(() => assertInScope({ kind: 'ALL' }, 'X')).not.toThrow();
  });
  it('SELLER S allows S', () => {
    expect(() => assertInScope({ kind: 'SELLER', sellerId: 'S' }, 'S')).not.toThrow();
  });
  it('a SELLER scope with another id throws NotFoundError (404, never 403)', () => {
    let err: unknown;
    try {
      assertInScope({ kind: 'SELLER', sellerId: 'S' }, 'X');
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(NotFoundError);
    expect((err as NotFoundError).statusCode).toBe(404);
  });
});
