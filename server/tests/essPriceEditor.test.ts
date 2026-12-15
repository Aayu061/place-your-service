import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import app from '../src/app.js';
import { getSupabaseClient } from '../src/lib/supabase.js';
import { sealSecret } from '../src/utils/secretBox.js';
import { signRequest } from '../src/utils/integrationSignature.js';
import { integrationService } from '../src/services/integration.service.js';
import { catalogService, priceBreakup } from '../src/services/catalog.service.js';

vi.mock('../src/lib/supabase.js', () => ({ getSupabaseClient: vi.fn() }));

/** ESS admin price editor (PR 10): GET /prices, PATCH /prices/services/:code, PATCH /prices/amc/:code. */

const KEY_ID = 'essweb_00aa11bb22cc';
const SECRET = 'price-editor-secret-0123456789abcdef';
const ROOT = '/api/v1/ess/admin';
const T0 = '2026-12-15T10:00:00.123456+00:00'; // microseconds, as Postgres returns them

type Row = Record<string, any>;
let db: Record<string, Row[]>;
let updates: Array<{ table: string; payload: Row; filters: Array<[string, any]> }>;
let clock: number;
let failUpdate: boolean;

/** Minimal PostgREST stand-in. An update with a stale `updated_at` filter matches nothing, like the real thing. */
function query(table: string) {
  const filters: Array<[string, any]> = [];
  let op: 'select' | 'insert' | 'update' = 'select';
  let payload: any = null;
  const rows = () => (db[table] ??= []);
  const run = async () => {
    if (op === 'insert') {
      const items = Array.isArray(payload) ? payload : [payload];
      rows().push(...items.map((it: Row) => ({ id: `${table}-${rows().length + 1}`, ...it })));
      return { data: items, error: null };
    }
    const matched = rows().filter((r) => filters.every(([c, v]) => r[c] === v));
    if (op === 'update') {
      updates.push({ table, payload, filters: [...filters] });
      if (failUpdate) return { data: null, error: { code: '23514', message: 'check failed' } };
      matched.forEach((r) => {
        Object.assign(r, payload);
        // services: the touch trigger sets a new microsecond updated_at; amc_plans: the value the API sent
        if (table === 'service_catalog_items') r.updated_at = `2026-12-15T11:00:00.${String(++clock).padStart(6, '0')}+00:00`;
      });
      if (matched.length > 0) db.catalog_meta[0].version += 1; // trg_*_catalog_version
    }
    return { data: matched, error: null };
  };
  const b: any = {
    select: () => b,
    insert: (p: any) => ((op = 'insert'), (payload = p), b),
    update: (p: any) => ((op = 'update'), (payload = p), b),
    eq: (c: string, v: any) => (c.includes('.') ? b : (filters.push([c, v]), b)),
    is: (c: string, v: any) => (filters.push([c, v]), b),
    order: () => b,
    limit: () => b,
    maybeSingle: async () => {
      const r = await run();
      return { data: Array.isArray(r.data) ? r.data[0] ?? null : r.data, error: r.error };
    },
    single: async () => b.maybeSingle(),
    then: (res: any, rej: any) => run().then(res, rej),
  };
  return b;
}

const service = (over: Row = {}): Row => ({
  id: 's1', code: 'SVC-DRY', name: 'Dry service', category: 'CLEANING', pricing_model: 'FIXED', base_price: '1000.00',
  gst_rate_percent: '18.00', is_public: true, is_active: true, display_order: 1, updated_at: T0, ...over,
});
const plan = (over: Row = {}): Row => ({
  id: 'p1', public_code: 'SAMC-1', plan_code: 'SEMI-COMP-SPLIT', name: 'Semi AMC', category: 'SEMI', pricing_model: 'TIERED_TONNAGE',
  rate_split_small: '1800.00', rate_split_large: '2000.00', rate_window_small: null, rate_window_large: null, rate_flat: null,
  gst_rate_percent: '0.00', is_public: true, is_active: true, display_order: 1, updated_at: T0, ...over,
});

function installDb() {
  clock = 0;
  failUpdate = false;
  updates = [];
  db = {
    integration_client_keys: [
      {
        id: 'key-row-1', key_id: KEY_ID, secret_ciphertext: sealSecret(SECRET), status: 'ACTIVE', expires_at: null,
        integration_clients: { id: 'client-1', client_code: 'ESS_WEB', scopes: ['admin:access'], is_active: true },
      },
    ],
    integration_request_nonces: [],
    activity_logs: [],
    catalog_meta: [{ version: 5 }],
    profiles: [
      { id: 'admin-user', full_name: 'Owner', email: 'owner@ess.test' },
      { id: 'ess-staff-user', full_name: 'Shop Staff', email: 'shop@ess.test' },
    ],
    staff: [{ id: 'staff-1', profile_id: 'admin-user', role: 'ADMIN', is_active: true }],
    app_role_grants: [{ id: 'g1', profile_id: 'ess-staff-user', role: 'ESS_STAFF', revoked_at: null }],
    service_catalog_items: [
      service(),
      service({ id: 's2', code: 'SVC-PCB', name: 'PCB repair', pricing_model: 'QUOTE_AFTER_DIAGNOSIS', base_price: null, display_order: 2, is_public: false, is_active: false }),
    ],
    amc_plans: [
      plan(),
      plan({ id: 'p2', public_code: null, plan_code: 'ORD-4', name: 'Ordinary', display_order: 2, is_public: false }),
      plan({ id: 'p3', public_code: 'FLAT-1', plan_code: 'FLAT-PLAN', pricing_model: 'FLAT_PER_UNIT', rate_split_small: null, rate_split_large: null, rate_flat: '999.00', display_order: 3 }),
    ],
  };
  const tokens: Record<string, string> = { 'admin-token': 'admin-user', 'staff-token': 'ess-staff-user' };
  vi.mocked(getSupabaseClient).mockReturnValue({
    from: (t: string) => query(t),
    auth: {
      getUser: async (token: string) =>
        tokens[token]
          ? { data: { user: { id: tokens[token], email: `${tokens[token]}@x` } }, error: null }
          : { data: { user: null }, error: { message: 'bad token' } },
    },
  } as any);
}

function signed(method: 'get' | 'patch', path: string, token: string, body?: unknown) {
  const raw = body === undefined ? '' : JSON.stringify(body);
  const headers = signRequest({ keyId: KEY_ID, secret: SECRET, method: method.toUpperCase(), pathWithQuery: path, body: raw });
  let r = (request(app) as any)[method](path).set(headers).set('X-PYS-Actor-Token', token);
  if (body !== undefined) r = r.set('Content-Type', 'application/json').send(raw);
  return r;
}
const getPrices = (token = 'admin-token') => signed('get', `${ROOT}/prices`, token);
const patchService = (code: string, body: unknown, token = 'admin-token') => signed('patch', `${ROOT}/prices/services/${code}`, token, body);
const patchAmc = (code: string, body: unknown, token = 'admin-token') => signed('patch', `${ROOT}/prices/amc/${code}`, token, body);
const priceLogs = () => db.activity_logs.filter((l) => l.action === 'ESS_PRICE_UPDATED');

beforeEach(() => {
  installDb();
  integrationService.clearCache();
  catalogService.clearCache();
});
afterEach(() => vi.restoreAllMocks());

describe('GET /prices', () => {
  it('lists every service and plan (hidden ones too) in the agreed shape, with the catalog total', async () => {
    const res = await getPrices();
    expect(res.status).toBe(200);
    expect(res.body.data.services).toEqual([
      { code: 'SVC-DRY', name: 'Dry service', category: 'CLEANING', pricingModel: 'FIXED', basePrice: 1000, gstRatePercent: 18, total: 1180, isPublic: true, isActive: true, updatedAt: T0 },
      { code: 'SVC-PCB', name: 'PCB repair', category: 'CLEANING', pricingModel: 'QUOTE_AFTER_DIAGNOSIS', basePrice: null, gstRatePercent: 18, total: null, isPublic: false, isActive: false, updatedAt: T0 },
    ]);
    expect(res.body.data.amcPlans.map((p: any) => p.code)).toEqual(['SAMC-1', 'ORD-4', 'FLAT-1']); // public_code, else plan_code
    expect(res.body.data.amcPlans[0]).toEqual({
      code: 'SAMC-1', planCode: 'SEMI-COMP-SPLIT', name: 'Semi AMC', category: 'SEMI', pricingModel: 'TIERED_TONNAGE',
      rates: { splitSmall: 1800, splitLarge: 2000, windowSmall: null, windowLarge: null, flat: null }, gstRatePercent: 0, isPublic: true, isActive: true, updatedAt: T0,
    });
    expect(res.body.data.amcPlans[1]).toMatchObject({ code: 'ORD-4', isPublic: false, isActive: true });
  });

  it('total uses the same rounding as the public catalog', async () => {
    db.service_catalog_items[0].base_price = '1015.25';
    const res = await getPrices();
    expect(res.body.data.services[0].total).toBe(priceBreakup('1015.25', 18)!.total);
    expect(res.body.data.services[0].total).toBe(1198); // 1015.25 + 182.75
  });

  it('ESS staff may read', async () => {
    expect((await getPrices('staff-token')).status).toBe(200);
  });
});

describe('access', () => {
  it('ESS staff are refused on both PATCH routes and nothing changes', async () => {
    expect((await patchService('SVC-DRY', { expectedUpdatedAt: T0, basePrice: 1200 }, 'staff-token')).status).toBe(403);
    expect((await patchAmc('SAMC-1', { expectedUpdatedAt: T0, gstRatePercent: 5 }, 'staff-token')).status).toBe(403);
    expect(updates).toEqual([]);
  });
});

describe('validation', () => {
  const ok = { expectedUpdatedAt: T0 };
  it.each([
    ['GST 17', { ...ok, gstRatePercent: 17 }],
    ['3 decimals', { ...ok, basePrice: 10.123 }],
    ['negative', { ...ok, basePrice: -1 }],
    ['zero price', { ...ok, basePrice: 0 }],
    ['too large', { ...ok, basePrice: 10000001 }],
    ['unknown field', { ...ok, basePrice: 10, isPublic: false }],
    ['empty body', {}],
    ['only expectedUpdatedAt', { ...ok }],
    ['no expectedUpdatedAt', { basePrice: 10 }],
    ['bad expectedUpdatedAt', { expectedUpdatedAt: 'yesterday', basePrice: 10 }],
    ['name too short', { ...ok, name: ' a ' }],
    ['name too long', { ...ok, name: 'x'.repeat(151) }],
  ])('service: %s -> 422', async (_n, body) => {
    expect((await patchService('SVC-DRY', body)).status).toBe(422);
    expect(updates).toEqual([]);
  });

  it.each([
    ['GST 17', { ...ok, gstRatePercent: 17 }],
    ['3 decimals', { ...ok, rates: { flat: 1.001 } }],
    ['negative', { ...ok, rates: { splitSmall: -5 } }],
    ['zero rate', { ...ok, rates: { flat: 0 } }],
    ['unknown rate', { ...ok, rates: { cassette: 5 } }],
    ['unknown field', { ...ok, pricingModel: 'FLAT_PER_UNIT' }],
    ['empty body', {}],
    ['empty rates', { ...ok, rates: {} }],
  ])('amc: %s -> 422', async (_n, body) => {
    expect((await patchAmc('SAMC-1', body)).status).toBe(422);
    expect(updates).toEqual([]);
  });

  it('a bad code in the path -> 422', async () => {
    expect((await patchService('x,code.neq.0', { ...ok, basePrice: 5 })).status).toBe(422);
  });
});

describe('PATCH /prices/services/:code', () => {
  it('404 for an unknown code', async () => {
    expect((await patchService('NOPE', { expectedUpdatedAt: T0, basePrice: 5 })).status).toBe(404);
  });

  it('409 PRICE_CHANGED when someone saved first (even by one microsecond)', async () => {
    const res = await patchService('SVC-DRY', { expectedUpdatedAt: '2026-12-15T10:00:00.123457+00:00', basePrice: 1200 });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('PRICE_CHANGED');
    expect(res.body.error.message).toBe('Someone changed this price. Reload to see it.');
    expect(db.service_catalog_items[0].base_price).toBe('1000.00');
    expect(priceLogs()).toEqual([]);
  });

  it('QUOTE_AFTER_DIAGNOSIS: a price is refused; clearing the price of a priced service is refused', async () => {
    const withPrice = await patchService('SVC-PCB', { expectedUpdatedAt: T0, basePrice: 500 });
    expect(withPrice.status).toBe(422);
    expect(withPrice.body.error.message).toMatch(/quote after diagnosis/i);
    const clearFixed = await patchService('SVC-DRY', { expectedUpdatedAt: T0, basePrice: null });
    expect(clearFixed.status).toBe(422);
    expect(updates).toEqual([]);
    const ok = await patchService('SVC-PCB', { expectedUpdatedAt: T0, basePrice: null, name: 'PCB fix' });
    expect(ok.status).toBe(200);
    expect(ok.body.data.name).toBe('PCB fix');
    expect(ok.body.data.total).toBeNull();
  });

  it('GST 40 is refused for services (the database allows 0 to 28 there)', async () => {
    expect((await patchService('SVC-DRY', { expectedUpdatedAt: T0, gstRatePercent: 40 })).status).toBe(422);
    expect(updates).toEqual([]);
  });

  it('saves only the given fields, guarded by the exact updated_at, and returns the new row', async () => {
    const stale = vi.spyOn(catalogService, 'markStale');
    const res = await patchService('SVC-DRY', { expectedUpdatedAt: T0, basePrice: 1015.25, gstRatePercent: 18 });
    expect(res.status).toBe(200);
    expect(updates).toHaveLength(1);
    expect(updates[0].table).toBe('service_catalog_items');
    expect(updates[0].payload).toEqual({ base_price: 1015.25, gst_rate_percent: 18 });
    expect(updates[0].filters).toContainEqual(['updated_at', T0]); // the database string, untouched
    expect(res.body.data).toMatchObject({ code: 'SVC-DRY', basePrice: 1015.25, gstRatePercent: 18, total: 1198, name: 'Dry service' });
    expect(res.body.data.updatedAt).not.toBe(T0);
    expect(db.catalog_meta[0].version).toBe(6); // trigger bumps the version -> ESS_REVALIDATE
    expect(stale).toHaveBeenCalled();
    expect(priceLogs()).toHaveLength(1);
    expect(priceLogs()[0]).toMatchObject({
      actor_profile_id: 'admin-user', entity_type: 'CATALOG', entity_id: null,
      details: { type: 'SERVICE', code: 'SVC-DRY', before: { basePrice: 1000 }, after: { basePrice: 1015.25 } },
    });
  });

  it('a second save with the old updated_at is refused', async () => {
    expect((await patchService('SVC-DRY', { expectedUpdatedAt: T0, basePrice: 1100 })).status).toBe(200);
    const again = await patchService('SVC-DRY', { expectedUpdatedAt: T0, basePrice: 1200 });
    expect(again.status).toBe(409);
    expect(db.service_catalog_items[0].base_price).toBe(1100);
  });

  it('the public catalog total reflects the new base and GST', async () => {
    const res = await patchService('SVC-DRY', { expectedUpdatedAt: T0, basePrice: 2000, gstRatePercent: 12 });
    expect(res.body.data.total).toBe(2240);
    const row = db.service_catalog_items[0];
    expect(priceBreakup(row.base_price, row.gst_rate_percent)?.total).toBe(2240);
  });

  it('logs only the fields whose value changed; an unchanged save still saves and logs empty before/after', async () => {
    const res = await patchService('SVC-DRY', { expectedUpdatedAt: T0, name: 'Dry service', basePrice: 1200, gstRatePercent: 18 });
    expect(res.status).toBe(200);
    expect(priceLogs()[0].details).toMatchObject({ before: { basePrice: 1000 }, after: { basePrice: 1200 } });
    expect(Object.keys(priceLogs()[0].details.before)).toEqual(['basePrice']);
    const same = await patchService('SVC-DRY', { expectedUpdatedAt: res.body.data.updatedAt, basePrice: 1200 });
    expect(same.status).toBe(200);
    expect(same.body.data.updatedAt).not.toBe(res.body.data.updatedAt);
    expect(priceLogs()[1].details).toMatchObject({ type: 'SERVICE', code: 'SVC-DRY', before: {}, after: {} });
  });

  it('a database refusal is not a 500 and is not logged as saved', async () => {
    failUpdate = true;
    const res = await patchService('SVC-DRY', { expectedUpdatedAt: T0, basePrice: 5 });
    expect(res.status).toBe(400);
    expect(priceLogs()).toEqual([]);
  });
});

describe('PATCH /prices/amc/:code', () => {
  it('finds a plan by public code or by plan code; 404 for unknown', async () => {
    expect((await patchAmc('ORD-4', { expectedUpdatedAt: T0, gstRatePercent: 5 })).status).toBe(200);
    expect((await patchAmc('SAMC-1', { expectedUpdatedAt: T0, gstRatePercent: 5 })).status).toBe(200);
    expect((await patchAmc('NOPE', { expectedUpdatedAt: T0, gstRatePercent: 5 })).status).toBe(404);
  });

  it('409 PRICE_CHANGED on a stale updatedAt', async () => {
    const res = await patchAmc('SAMC-1', { expectedUpdatedAt: '2026-12-15T09:00:00+00:00', rates: { splitSmall: 1 } });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('PRICE_CHANGED');
  });

  it('TIERED_TONNAGE must keep one tier rate; FLAT_PER_UNIT must keep flat', async () => {
    const clearAll = await patchAmc('SAMC-1', { expectedUpdatedAt: T0, rates: { splitSmall: null, splitLarge: null } });
    expect(clearAll.status).toBe(422);
    expect(clearAll.body.error.message).toMatch(/at least one/i);
    expect(updates).toEqual([]);
    // moving the rates onto another tier in the same save is fine
    const move = await patchAmc('SAMC-1', { expectedUpdatedAt: T0, rates: { splitSmall: null, splitLarge: null, windowSmall: 900 } });
    expect(move.status).toBe(200);

    const noFlat = await patchAmc('FLAT-1', { expectedUpdatedAt: T0, rates: { flat: null } });
    expect(noFlat.status).toBe(422);
    expect(noFlat.body.error.message).toMatch(/flat/i);
    expect(db.amc_plans[2].rate_flat).toBe('999.00');
  });

  it('saves only the given rates, leaves other columns alone, logs before/after and bumps the version', async () => {
    const stale = vi.spyOn(catalogService, 'markStale');
    const res = await patchAmc('SAMC-1', { expectedUpdatedAt: T0, rates: { splitSmall: 1900.5 } });
    expect(res.status).toBe(200);
    expect(updates).toHaveLength(1);
    expect(Object.keys(updates[0].payload).sort()).toEqual(['rate_split_small', 'updated_at']);
    expect(updates[0].payload.rate_split_small).toBe(1900.5);
    expect(updates[0].filters).toContainEqual(['updated_at', T0]);
    expect(res.body.data.rates).toEqual({ splitSmall: 1900.5, splitLarge: 2000, windowSmall: null, windowLarge: null, flat: null });
    expect(res.body.data.pricingModel).toBe('TIERED_TONNAGE');
    expect(res.body.data.updatedAt).not.toBe(T0);
    expect(db.catalog_meta[0].version).toBe(6);
    expect(stale).toHaveBeenCalled();
    expect(priceLogs()[0]).toMatchObject({
      entity_type: 'CATALOG', entity_id: null,
      details: { type: 'AMC', code: 'SAMC-1', before: { rates: { splitSmall: 1800 } }, after: { rates: { splitSmall: 1900.5 } } },
    });
  });

  it('renames a plan (trimmed) and changes GST', async () => {
    const res = await patchAmc('SAMC-1', { expectedUpdatedAt: T0, name: '  Semi AMC Plus ', gstRatePercent: 18 });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ name: 'Semi AMC Plus', gstRatePercent: 18 });
  });

  it('logs only the changed rate keys; an unchanged save still saves and logs empty before/after', async () => {
    const res = await patchAmc('SAMC-1', { expectedUpdatedAt: T0, name: 'Semi AMC', rates: { splitSmall: 1900, splitLarge: 2000 } });
    expect(res.status).toBe(200);
    expect(priceLogs()[0].details).toMatchObject({ before: { rates: { splitSmall: 1800 } }, after: { rates: { splitSmall: 1900 } } });
    expect(Object.keys(priceLogs()[0].details.before)).toEqual(['rates']);
    expect(Object.keys(priceLogs()[0].details.before.rates)).toEqual(['splitSmall']);
    const same = await patchAmc('SAMC-1', { expectedUpdatedAt: res.body.data.updatedAt, rates: { splitSmall: 1900 }, gstRatePercent: 0 });
    expect(same.status).toBe(200);
    expect(priceLogs()[1].details).toMatchObject({ type: 'AMC', code: 'SAMC-1', before: {}, after: {} });
  });

  it('a second save with the old expectedUpdatedAt is refused with 409 PRICE_CHANGED', async () => {
    const first = await patchAmc('SAMC-1', { expectedUpdatedAt: T0, rates: { splitSmall: 1850 } });
    expect(first.status).toBe(200);
    expect(first.body.data.updatedAt).not.toBe(T0);
    const again = await patchAmc('SAMC-1', { expectedUpdatedAt: T0, rates: { splitSmall: 1950 } });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('PRICE_CHANGED');
    expect(db.amc_plans[0].rate_split_small).toBe(1850);
  });
});
