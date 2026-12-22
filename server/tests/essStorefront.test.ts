import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import app from '../src/app.js';
import { getSupabaseClient } from '../src/lib/supabase.js';
import { sealSecret } from '../src/utils/secretBox.js';
import { signRequest, canonicalString, computeSignature } from '../src/utils/integrationSignature.js';
import { integrationService } from '../src/services/integration.service.js';
import { catalogService, type PublicCatalog, type CatalogServiceItem, type CatalogAmcPlan } from '../src/services/catalog.service.js';
import { amcPriceFor, productPriceFor, servicePriceFor } from '../src/services/basketPricing.js';
import { createIntakeSchema } from '../src/validators/intake.validator.js';
import { hashKey } from '../src/services/essSite.service.js';
import { handleEssRevalidate } from '../src/services/notifications/essRevalidate.js';
import { buildIntakeReceiptEmail } from '../src/services/notifications/customerEmailTemplates.js';
import { basketLines } from '../src/services/notifications/customerNotifier.js';
import { env } from '../src/config/env.js';
import { ESS_RATE_LIMIT_FACTOR } from '../src/app.js';
import { PermanentOutboxError } from '../src/services/outbox.service.js';
import { submitWebIntake, INTAKE_KEYS, ITEM_KEYS } from './helpers/fakeSubmitWebIntake.js';

vi.mock('../src/lib/supabase.js', () => ({ getSupabaseClient: vi.fn() }));

const KEY_ID = 'essweb_00aa11bb22cc';
const SECRET = 'stage-b-test-secret-0123456789abcdef';
const ALL_SCOPES = ['catalog:read', 'intake:write', 'track:read', 'products:read', 'content:read', 'areas:read', 'admin:access'];

/* ------------------------------------------------------------------ fake database */
type Row = Record<string, any>;
let db: Record<string, Row[]>;
let rpcCalls: Array<[string, any]>;
let rpcResults: Record<string, (args: any) => any>;
let updatedTables: string[];
let seq = 0;

function query(table: string) {
  const filters: Array<(r: Row) => boolean> = [];
  let op: 'select' | 'insert' | 'update' | 'delete' | 'upsert' = 'select';
  let payload: any = null;
  let head = false;
  const rows = () => (db[table] ??= []);
  const run = async () => {
    if (op === 'insert' || op === 'upsert') {
      const items = Array.isArray(payload) ? payload : [payload];
      const out: Row[] = [];
      for (const it of items) {
        if (op === 'upsert') {
          const key = table === 'site_content_blocks' ? 'key' : table === 'service_areas' ? 'pincode_prefix' : 'id';
          const existing = rows().find((r) => r[key] === it[key]);
          if (existing) {
            Object.assign(existing, it);
            out.push(existing);
            continue;
          }
        }
        if (table === 'app_role_grants' && rows().some((r) => r.profile_id === it.profile_id && r.role === it.role && !r.revoked_at)) {
          return { data: null, error: { code: '23505', message: 'duplicate' } };
        }
        // Stand-in for trg_app_role_grants_not_seller_user (S14 R2.1).
        if (table === 'app_role_grants' && (db.__sellerUserProfiles as unknown as string[] | undefined)?.includes(it.profile_id)) {
          return { data: null, error: { code: 'P0001', message: 'PERSON_IS_SELLER_USER: this person is an active seller user and cannot have an ESS role' } };
        }
        if (table === 'web_intake_items' && db.__failItems) return { data: null, error: { code: '23514', message: 'boom' } };
        const row =
          table === 'web_intakes'
            ? { id: `intake-${++seq}`, tracking_code: `ESS-AAAA-${String(seq).padStart(4, '2')}`, created_at: new Date().toISOString(), ...it }
            : { id: `${table}-${++seq}`, ...it };
        rows().push(row);
        out.push(row);
      }
      return { data: out, error: null };
    }
    const matched = rows().filter((r) => filters.every((f) => f(r)));
    if (op === 'update') {
      matched.forEach((r) => Object.assign(r, payload));
      return { data: matched, error: null };
    }
    if (op === 'delete') {
      db[table] = rows().filter((r) => !matched.includes(r));
      return { data: matched, error: null };
    }
    return { data: head ? null : matched, error: null, count: matched.length };
  };
  const b: any = {
    select: (_c?: string, o?: { head?: boolean }) => ((head = Boolean(o?.head)), b),
    insert: (p: any) => ((op = 'insert'), (payload = p), b),
    upsert: (p: any) => ((op = 'upsert'), (payload = p), b),
    update: (p: any) => ((op = 'update'), (payload = p), updatedTables.push(table), b),
    delete: () => ((op = 'delete'), b),
    eq: (c: string, v: any) => {
      if (c.includes('.')) return b; // embedded filters (e.g. integration_clients.client_code) ignored
      filters.push((r) => r[c] === v);
      return b;
    },
    neq: (c: string, v: any) => (filters.push((r) => r[c] !== v), b),
    gte: (c: string, v: any) => (filters.push((r) => r[c] >= v), b),
    is: (c: string, v: any) => (filters.push((r) => (r[c] ?? null) === v), b),
    in: (c: string, vs: any[]) => (filters.push((r) => vs.includes(r[c])), b),
    // PostgREST-like: `%`/`*` any run, `_` one character, backslash escapes (so unescaped input is caught).
    ilike: (c: string, v: string) => {
      const lit = (ch: string) => ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      let src = '';
      for (let i = 0; i < v.length; i++) {
        const ch = v[i];
        if (ch === '\\' && i + 1 < v.length) src += lit(v[++i]);
        else if (ch === '%' || ch === '*') src += '.*';
        else if (ch === '_') src += '.';
        else src += lit(ch);
      }
      const re = new RegExp(`^${src}$`, 'is');
      filters.push((r) => re.test(String(r[c] ?? '')));
      return b;
    },
    or: () => b,
    order: () => b,
    limit: () => b,
    range: () => b,
    maybeSingle: async () => {
      const r = await run();
      return { data: Array.isArray(r.data) ? r.data[0] ?? null : r.data, error: r.error };
    },
    single: async () => b.maybeSingle(),
    then: (res: any, rej: any) => run().then(res, rej),
  };
  return b;
}

const ESS_SELLER = {
  seller_code: 'ESS', legal_name: 'Extreme Sales & Services', trade_name: 'Extreme Sales & Services', gstin: '27ANTPP9778J1ZO',
  address: 'Chembur, Mumbai', phone: '+91 7977805245', email: 'extremess0121@gmail.com', grievance_officer_name: null,
  grievance_officer_email: 'extremess0121@gmail.com', grievance_officer_phone: null, return_policy: null, is_first_party: true, status: 'ACTIVE',
};

// Internal review/verification fields a raw DB row would carry; the public mapper must never pass them through (F4-06).
const INTERNAL_FIELDS = {
  verification: { state: 'VERIFIED', checked_by: 'admin-user' },
  status_reason: 'internal note', review_reason: 'internal review', verified_by: 'admin-user',
  payload: { raw: true }, before: { price: 1 },
  statusReason: 'internal note', reviewReason: 'internal review', verifiedBy: 'admin-user',
};

function installDb() {
  seq = 0;
  db = {
    integration_client_keys: [
      {
        id: 'key-row-1', key_id: KEY_ID, secret_ciphertext: sealSecret(SECRET), status: 'ACTIVE', expires_at: null,
        integration_clients: { id: 'client-1', client_code: 'ESS_WEB', scopes: ALL_SCOPES, is_active: true },
      },
    ],
    integration_request_nonces: [],
    idempotency_records: [],
    web_intakes: [],
    web_intake_items: [],
    activity_logs: [],
    sellers: [{ id: 'seller-ess', ...ESS_SELLER }],
    ess_products: [
      { id: 'lg-15', name: 'LG 1.5T Split', category: 'new_ac', price: 42000, mrp: 52000, in_stock: true, is_published: true, seller_id: 'seller-ess', display_order: 1, ...INTERNAL_FIELDS, seller: { ...ESS_SELLER, ...INTERNAL_FIELDS } },
      { id: 'hidden', name: 'Hidden AC', category: 'new_ac', price: 30000, in_stock: true, is_published: false, seller_id: 'seller-ess', seller: ESS_SELLER },
      { id: 'suspended', name: 'Suspended seller AC', category: 'new_ac', price: 30000, in_stock: true, is_published: true, seller_id: 's2', seller: { ...ESS_SELLER, seller_code: 'X', status: 'SUSPENDED' } },
    ],
    site_content_blocks: [
      { key: 'home.hero', draft_body: { headline: 'Draft' }, published_body: { headline: 'Live' }, published_version: 3, published_at: '2026-11-19T00:00:00Z' },
      { key: 'faq', draft_body: { items: [] }, published_body: null, published_version: 0 },
      { key: 'business.identity', draft_body: {}, published_body: {}, published_version: 1 },
    ],
    site_content_versions: [],
    service_areas: [
      { pincode_prefix: '400', label: 'Mumbai, Thane & Navi Mumbai', is_active: true },
      { pincode_prefix: '400099', label: 'Airport (not served)', is_active: false },
    ],
    tracking_lookup_failures: [],
    service_schedules: [],
    technicians: [{ id: 'tech-1', name: 'Ramesh Kumar Yadav' }],
    profiles: [
      { id: 'admin-user', full_name: 'Owner', email: 'owner@ess.test' },
      { id: 'ess-staff-user', full_name: 'Shop Staff', email: 'shop@ess.test' },
      { id: 'nobody-user', full_name: 'Nobody', email: 'nobody@ess.test' },
    ],
    staff: [{ id: 'staff-1', profile_id: 'admin-user', role: 'ADMIN', is_active: true }],
    app_role_grants: [{ id: '0f5c3b8e-1d2a-4c6e-9b7a-3e2d1c0b9a88', profile_id: 'ess-staff-user', role: 'ESS_STAFF', revoked_at: null }],
    service_catalog_items: [{ code: 'SVC-DRY', is_public: true, display_order: 1 }],
    amc_plans: [],
  };
  rpcCalls = [];
  updatedTables = [];
  rpcResults = {
    generate_business_numbers: () => ({ data: ['WEB-2026-000009'], error: null }),
    submit_web_intake: (a) => submitWebIntake(db, a),
    record_tracking_failure: () => ({ data: null, error: null }),
    publish_site_content: (a) => ({ data: { key: a.p_key, version: 4 }, error: null }),
    // Stand-in for public.ess_update_catalog_display: same matching rules, all or nothing.
    ess_update_catalog_display: ({ p_items }) => {
      const before = structuredClone({ services: db.service_catalog_items, plans: db.amc_plans });
      for (const it of p_items) {
        const rows =
          it.type === 'SERVICE'
            ? db.service_catalog_items.filter((r) => r.code === it.code)
            : db.amc_plans.filter((r) => r.public_code === it.code || r.plan_code === it.code);
        if (rows.length === 0) {
          db.service_catalog_items = before.services;
          db.amc_plans = before.plans;
          return { data: null, error: { code: 'P0002', message: `${it.type === 'SERVICE' ? 'Service' : 'AMC plan'} ${it.code} not found` } };
        }
        for (const r of rows) {
          if (it.isPublic !== undefined) r.is_public = it.isPublic;
          if (it.displayOrder !== undefined) r.display_order = it.displayOrder;
        }
      }
      return { data: null, error: null };
    },
  };
  const tokens: Record<string, string> = { 'admin-token': 'admin-user', 'staff-token': 'ess-staff-user', 'nobody-token': 'nobody-user' };
  vi.mocked(getSupabaseClient).mockReturnValue({
    from: (t: string) => query(t),
    rpc: async (name: string, args: any) => {
      rpcCalls.push([name, args]);
      return rpcResults[name]?.(args) ?? { data: null, error: null };
    },
    auth: {
      getUser: async (token: string) =>
        tokens[token]
          ? { data: { user: { id: tokens[token], email: `${tokens[token]}@x` } }, error: null }
          : { data: { user: null }, error: { message: 'bad token' } },
      admin: {
        createUser: async ({ email }: { email: string }) => ({ data: { user: { id: `new-${email}` } }, error: null }),
      },
    },
  } as any);
}

/* ------------------------------------------------------------------ catalog fixture */
const svc = (over: Partial<CatalogServiceItem>): CatalogServiceItem => ({
  code: 'SVC-JET-WASH', name: 'Jet wash', shortDescription: null, includes: [], excludes: [], category: 'CLEANING',
  requestType: 'GENERAL_SERVICE', serviceType: 'GENERAL_SERVICE', pricingModel: 'FIXED',
  price: { base: 1015.25, gstRatePercent: 18, gst: 182.75, total: 1198 }, priceMatrix: [], sacCode: '9987',
  durationMinutes: 60, warrantyDays: 30, appliesToAcTypes: [], formSchema: null, legacyCodes: [], isPublic: true, isActive: true,
  displayOrder: 1, ...over,
});
const plan: CatalogAmcPlan = {
  code: 'ORD-4', planCode: 'ORD-4', name: 'Ordinary 4 services', category: 'ORDINARY', description: null, coverageSummary: null,
  visitsPerYear: 4, frequency: 'QUARTERLY', appliesToAcTypes: ['SPLIT', 'WINDOW'], maxEquipmentAgeYears: null, hasGasCharging: false,
  hasSpareParts: false, hasUnlimitedComplaints: true, pricingModel: 'RATE_CARD',
  rates: {
    splitSmall: { base: 1800, gstRatePercent: 0, gst: 0, total: 1800 },
    splitLarge: { base: 2000, gstRatePercent: 0, gst: 0, total: 2000 },
    windowSmall: { base: 1300, gstRatePercent: 0, gst: 0, total: 1300 },
    windowLarge: null,
    flat: null,
  },
  sacCode: null, legacyCodes: [],
};
const catalog: PublicCatalog = {
  version: 5, generatedAt: '2026-11-19T00:00:00Z', currency: 'INR',
  services: [
    svc({}),
    svc({
      code: 'SVC-GAS', name: 'Gas charging', pricingModel: 'FROM', price: { base: 1568, gstRatePercent: 18, gst: 282.24, total: 1850.24 },
      priceMatrix: [{ acType: 'SPLIT', tonnageMin: 1.5, tonnageMax: 2.0, base: 2000, gstRatePercent: 18, gst: 360, total: 2360 }],
    }),
    svc({ code: 'SVC-PCB', name: 'PCB repair', pricingModel: 'QUOTE_AFTER_DIAGNOSIS', price: null }),
  ],
  amcPlans: [plan],
};

/* ------------------------------------------------------------------ helpers */
let counter = 0;
function signed(method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string, body?: unknown, extra: Record<string, string> = {}) {
  const raw = body === undefined ? '' : JSON.stringify(body);
  const headers = signRequest({ keyId: KEY_ID, secret: SECRET, method: method.toUpperCase(), pathWithQuery: path, body: raw });
  let r = (request(app) as any)[method](path).set(headers);
  for (const [k, v] of Object.entries(extra)) r = r.set(k, v);
  if (body !== undefined) r = r.set('Content-Type', 'application/json').send(raw);
  return r;
}
const asActor = (token: string) => ({ 'X-PYS-Actor-Token': token });

const basketBody = (items: unknown[], over: Record<string, unknown> = {}) => ({
  kind: 'BASKET',
  externalReferenceId: `basket-${++counter}`,
  contact: { name: 'Priya Shah', phone: '+91 98200 11122', email: 'priya@example.com' },
  address: { line: '12 Palm Road', city: 'Mumbai', pincode: '400071' },
  consent: { privacy: true },
  items,
  ...over,
});

beforeEach(() => {
  installDb();
  integrationService.clearCache();
  catalogService.clearCache();
  vi.spyOn(catalogService, 'getPublicCatalog').mockResolvedValue(catalog);
});
afterEach(() => vi.restoreAllMocks());

/* ================================================================== pricing */
describe('basket pricing', () => {
  it('uses the matching price-matrix row, else the base price; quote-only services have no price', () => {
    const gas = catalog.services[1];
    expect(servicePriceFor(gas, { type: 'SPLIT', tonnage: 1.5 })).toMatchObject({ total: 2360, label: 'Gas charging (split, 1.5 ton)' });
    expect(servicePriceFor(gas, { type: 'WINDOW', tonnage: 1.5 })).toMatchObject({ total: 1850.24, label: 'Gas charging (from)' });
    expect(servicePriceFor(catalog.services[0])).toMatchObject({ total: 1198, label: 'Jet wash' });
    expect(servicePriceFor(catalog.services[2], { type: 'SPLIT', tonnage: 1.5 })).toBeNull();
  });

  it('AMC uses the rate card by AC type and size; outside the card it is priced after inspection', () => {
    expect(amcPriceFor(plan, { type: 'SPLIT', tonnage: 1 })?.total).toBe(1800);
    expect(amcPriceFor(plan, { type: 'SPLIT', tonnage: 2 })?.total).toBe(2000);
    expect(amcPriceFor(plan, { type: 'WINDOW', tonnage: 0.75 })?.total).toBe(1300);
    expect(amcPriceFor(plan, { type: 'WINDOW', tonnage: 2 })).toBeNull(); // no window-large rate
    expect(amcPriceFor(plan, { type: 'SPLIT', tonnage: 3 })).toBeNull(); // > 2.2 ton
    expect(amcPriceFor(plan, { type: 'CASSETTE', tonnage: 2 })).toBeNull();
    expect(amcPriceFor(plan)).toBeNull();
    expect(amcPriceFor({ ...plan, rates: { ...plan.rates, flat: { base: 999, gstRatePercent: 0, gst: 0, total: 999 } } })?.total).toBe(999);
  });

  it('products keep only their GST-inclusive listed price', () => {
    expect(productPriceFor('LG', 42000)).toEqual({ total: 42000, label: 'LG (listed price incl. GST)' });
    expect(productPriceFor('LG', 0)).toBeNull();
    expect(productPriceFor('LG', null)).toBeNull();
  });
});

/* ================================================================== validation */
describe('basket validation', () => {
  const base = { contact: { name: 'Priya', phone: '9820011122' }, consent: { privacy: true } };
  it('a basket needs items; other kinds may not carry items', () => {
    expect(createIntakeSchema.safeParse({ ...base, kind: 'BASKET' }).success).toBe(false);
    const r = createIntakeSchema.safeParse({ ...base, kind: 'CONTACT', items: [{ type: 'PRODUCT', productId: 'lg-15' }] });
    expect(r.success).toBe(false);
  });

  it('address is required only when the basket includes a visit', () => {
    expect(createIntakeSchema.safeParse({ ...base, kind: 'BASKET', items: [{ type: 'PRODUCT', productId: 'lg-15' }] }).success).toBe(true);
    const r = createIntakeSchema.safeParse({ ...base, kind: 'BASKET', items: [{ type: 'SERVICE', serviceCode: 'svc-dry' }] });
    expect(r.success).toBe(false);
    expect(r.error?.issues.map((i) => i.path.join('.'))).toContain('address');
  });

  it('each line names exactly the reference its type needs', () => {
    const bad = createIntakeSchema.safeParse({
      ...base, kind: 'BASKET', items: [{ type: 'PRODUCT', productId: 'x', serviceCode: 'SVC-DRY' }, { type: 'AMC' }],
    });
    expect(bad.success).toBe(false);
    const paths = bad.error!.issues.map((i) => i.path.join('.'));
    expect(paths).toEqual(expect.arrayContaining(['items.0.serviceCode', 'items.1.amcPlanCode']));
  });

  it('a dealer-interest request needs no address', () => {
    expect(createIntakeSchema.safeParse({ ...base, kind: 'SELLER_INTEREST', request: { message: 'We sell Daikin' } }).success).toBe(true);
  });
});

/* ================================================================== baskets via the API */
describe('POST /api/v1/ess/intakes (basket)', () => {
  const post = (body: unknown) => signed('post', '/api/v1/ess/intakes', body, { 'Idempotency-Key': `idem-${++counter}-abcdefgh` });

  it('stores the basket and one line per item with the price the customer saw', async () => {
    const res = await post(
      basketBody([
        { type: 'SERVICE', serviceCode: 'SVC-GAS', quantity: 2, ac: { type: 'SPLIT', tonnage: 1.5 } },
        { type: 'AMC', amcPlanCode: 'ord-4', ac: { type: 'SPLIT', tonnage: 1 } },
        { type: 'PRODUCT', productId: 'lg-15' },
      ])
    );
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ intakeNumber: 'WEB-2026-000009', status: 'PENDING_REVIEW' });
    expect(db.web_intakes).toHaveLength(1);
    expect(db.web_intakes[0]).toMatchObject({ kind: 'BASKET', contact_phone: '9820011122' });
    const lines = db.web_intake_items;
    expect(lines.map((l) => [l.line_no, l.item_type, l.item_name, l.quantity])).toEqual([
      [1, 'SERVICE', 'Gas charging', 2],
      [2, 'AMC', 'Ordinary 4 services', 1],
      [3, 'PRODUCT', 'LG 1.5T Split', 1],
    ]);
    expect(lines.every((l) => l.intake_id === db.web_intakes[0].id)).toBe(true);
    expect(lines[0].price_snapshot.total).toBe(2360);
    expect(lines[1]).toMatchObject({ amc_plan_code: 'ORD-4', price_snapshot: expect.objectContaining({ total: 1800 }) });
    expect(lines[2]).toMatchObject({ product_id: 'lg-15', seller_id: 'seller-ess', price_snapshot: { total: 42000, label: expect.any(String) } });
  });

  it('rejects unknown or withdrawn items with the line path and stores nothing', async () => {
    const res = await post(
      basketBody([
        { type: 'SERVICE', serviceCode: 'SVC-NOPE' },
        { type: 'AMC', amcPlanCode: 'NOPE' },
        { type: 'PRODUCT', productId: 'hidden' },
        { type: 'PRODUCT', productId: 'suspended' },
      ])
    );
    expect(res.status).toBe(422);
    expect(res.body.error.details.map((d: any) => d.field)).toEqual([
      'items.0.serviceCode', 'items.1.amcPlanCode', 'items.2.productId', 'items.3.productId',
    ]);
    expect(db.web_intakes).toHaveLength(0);
  });

  it('stores nothing if the one submit_web_intake call fails (no enquiry, line or outbox row)', async () => {
    db.__failItems = [] as any;
    const res = await post(basketBody([{ type: 'PRODUCT', productId: 'lg-15' }]));
    expect(res.status).toBe(500);
    expect(db.web_intakes).toHaveLength(0);
    expect(db.web_intake_items).toHaveLength(0);
    expect(db.outbound_events ?? []).toHaveLength(0);
  });
});

/* ================================================================== public reads */
describe('ESS website reads', () => {
  it('requires a signed request', async () => {
    expect((await request(app).get('/api/v1/ess/products')).status).toBe(401);
  });

  it('lists only published products of active sellers, with the seller disclosure', async () => {
    const res = await signed('get', '/api/v1/ess/products');
    expect(res.status).toBe(200);
    expect(res.body.data.products.map((p: any) => p.id)).toEqual(['lg-15']);
    expect(res.body.data.products[0]).toMatchObject({
      price: 42000, mrp: 52000,
      seller: { code: 'ESS', legalName: 'Extreme Sales & Services', gstin: '27ANTPP9778J1ZO', isFirstParty: true },
    });
    expect((await signed('get', '/api/v1/ess/products/hidden')).status).toBe(404);
    expect((await signed('get', '/api/v1/ess/products/lg-15')).body.data.name).toBe('LG 1.5T Split');
  });

  it('F4-06 public product JSON carries no internal seller or review fields', async () => {
    const banned = ['verification', 'statusReason', 'reviewReason', 'payload', 'before', 'verifiedBy', 'status_reason', 'review_reason', 'verified_by'];
    const keysOf = (v: unknown): string[] =>
      Array.isArray(v) ? v.flatMap(keysOf) : v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => [k, ...keysOf(x)]) : [];
    const list = await signed('get', '/api/v1/ess/products');
    const one = await signed('get', '/api/v1/ess/products/lg-15');
    expect(list.status).toBe(200);
    expect(one.status).toBe(200);
    expect(list.body.data.products.length).toBeGreaterThan(0);
    for (const body of [list.body, one.body]) {
      const keys = keysOf(body);
      expect(keys).toContain('seller');
      for (const k of banned) expect(keys).not.toContain(k);
    }
  });

  it('returns published content only (never drafts) and validates keys', async () => {
    const res = await signed('get', '/api/v1/ess/content?keys=home.hero,faq,missing.key');
    expect(res.status).toBe(200);
    expect(res.body.data.blocks).toEqual({ 'home.hero': { version: 3, body: { headline: 'Live' }, publishedAt: '2026-11-19T00:00:00Z' } });
    expect((await signed('get', '/api/v1/ess/content?keys=Bad_Key')).status).toBe(422);
  });

  it('answers whether a pincode is served (longest prefix wins)', async () => {
    expect((await signed('get', '/api/v1/ess/serviceability/400071')).body.data).toEqual({
      pincode: '400071', serviceable: true, area: 'Mumbai, Thane & Navi Mumbai',
    });
    expect((await signed('get', '/api/v1/ess/serviceability/400099')).body.data.serviceable).toBe(false);
    expect((await signed('get', '/api/v1/ess/serviceability/560001')).body.data.serviceable).toBe(false);
    expect((await signed('get', '/api/v1/ess/serviceability/12')).status).toBe(422);
  });
});

/* ================================================================== tracking */
describe('POST /api/v1/ess/track', () => {
  const CODE = 'ESS-ABCD-EFGH';
  beforeEach(() => {
    db.web_intakes.push({
      id: 'intake-t', intake_number: 'WEB-2026-000001', tracking_code: CODE, kind: 'BASKET', status: 'PENDING_REVIEW',
      phone_normalized: '9820011122', area: 'Chembur', city: 'Mumbai', preferred_date: '2026-11-25', preferred_slot: 'MORNING',
      created_at: '2026-11-19T05:00:00Z', service_request_id: null,
      items: [
        { line_no: 2, item_type: 'PRODUCT', item_name: 'LG 1.5T Split', quantity: 1, line_status: 'PENDING', price_snapshot: { total: 42000, label: 'x' } },
        { line_no: 1, item_type: 'SERVICE', item_name: 'Jet wash', quantity: 2, line_status: 'PENDING', price_snapshot: null },
      ],
      sr: null,
    });
  });
  const track = (code: string, phone: string, clientIpHash?: string) =>
    signed('post', '/api/v1/ess/track', { code, phone, ...(clientIpHash ? { clientIpHash } : {}) });

  it('a wrong phone or code gives the same answer and counts towards the lockout', async () => {
    const a = await track(CODE, '9820000000', 'iphash-123456');
    const b = await track('ESS-ZZZZ-ZZZZ', '9820011122');
    expect(a.status).toBe(404);
    expect(b.status).toBe(404);
    expect(a.body.error.message).toBe(b.body.error.message);
    const keys = rpcCalls.filter(([n]) => n === 'record_tracking_failure').map(([, a2]) => a2.p_key_hash);
    expect(keys).toEqual([hashKey('code', CODE), hashKey('ip', 'iphash-123456'), hashKey('code', 'ESS-ZZZZ-ZZZZ')]);
  });

  it('locked codes answer 429 without looking the request up', async () => {
    db.tracking_lookup_failures.push({ key_hash: hashKey('code', CODE), failures: 10, locked_until: new Date(Date.now() + 60_000).toISOString() });
    const res = await track(CODE, '9820011122');
    expect(res.status).toBe(429);
  });

  it('shows a pending basket with its lines in order', async () => {
    const res = await track(CODE.toLowerCase(), '+91 98200 11122');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      trackingCode: CODE, status: { code: 'RECEIVED', step: 1 }, requestNumber: null, area: 'Chembur, Mumbai', visit: null,
      preferred: { date: '2026-11-25', slot: 'MORNING' },
    });
    expect(res.body.data.steps).toHaveLength(6);
    expect(res.body.data.items.map((i: any) => [i.name, i.status])).toEqual([['Jet wash', 'PENDING'], ['LG 1.5T Split', 'PENDING']]);
    expect(JSON.stringify(res.body.data)).not.toMatch(/9820011122|address/);
  });

  it('after approval follows the job and shows only the technician first name', async () => {
    Object.assign(db.web_intakes[0], { status: 'APPROVED', sr: { id: 'sr-1', request_number: 'SR-2026-958880', status: 'SCHEDULED' } });
    db.web_intakes[0].items[0].line_status = 'QUOTE_PENDING';
    db.service_schedules.push({ service_request_id: 'sr-1', status: 'SCHEDULED', scheduled_date: '2026-11-26', start_time: '09:00:00', end_time: '12:00:00', technician_id: 'tech-1' });
    const res = await track(CODE, '9820011122');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      requestNumber: 'SR-2026-958880', status: { code: 'TECHNICIAN_ASSIGNED' },
      visit: { date: '2026-11-26', startTime: '09:00', endTime: '12:00', technicianFirstName: 'Ramesh' },
    });
    expect(JSON.stringify(res.body.data)).not.toContain('Yadav');
    expect(res.body.data.items.find((i: any) => i.name === 'LG 1.5T Split').status).toBe('SELLER_WILL_QUOTE');
  });
});

/* ================================================================== ESS admin */
describe('ESS admin area', () => {
  it('needs both the signed ESS request and a signed-in person with an ESS role', async () => {
    expect((await request(app).get('/api/v1/ess/admin/me').set(asActor('admin-token'))).status).toBe(401);
    expect((await signed('get', '/api/v1/ess/admin/me')).status).toBe(401);
    expect((await signed('get', '/api/v1/ess/admin/me', undefined, asActor('bad-token'))).status).toBe(401);
    expect((await signed('get', '/api/v1/ess/admin/me', undefined, asActor('nobody-token'))).status).toBe(403);
  });

  it('PYS Admin is ESS Admin; ESS Staff keeps the staff role', async () => {
    expect((await signed('get', '/api/v1/ess/admin/me', undefined, asActor('admin-token'))).body.data).toMatchObject({
      roles: ['ESS_ADMIN'], isPysAdmin: true,
    });
    expect((await signed('get', '/api/v1/ess/admin/me', undefined, asActor('staff-token'))).body.data.roles).toEqual(['ESS_STAFF']);
  });

  it('staff edit drafts; only admins publish or touch business details', async () => {
    const draft = await signed('put', '/api/v1/ess/admin/content/home.hero', { body: { headline: 'Cool Mumbai' } }, asActor('staff-token'));
    expect(draft.status).toBe(200);
    expect(db.site_content_blocks.find((b) => b.key === 'home.hero')!.draft_body).toEqual({ headline: 'Cool Mumbai' });
    expect(db.site_content_blocks.find((b) => b.key === 'home.hero')!.published_body).toEqual({ headline: 'Live' });

    expect((await signed('post', '/api/v1/ess/admin/content/home.hero/publish', undefined, asActor('staff-token'))).status).toBe(403);
    expect(
      (await signed('put', '/api/v1/ess/admin/content/business.identity', { body: { legalName: 'X' } }, asActor('staff-token'))).status
    ).toBe(403);

    const pub = await signed('post', '/api/v1/ess/admin/content/home.hero/publish', undefined, asActor('admin-token'));
    expect(pub.status).toBe(200);
    expect(rpcCalls).toContainEqual(['publish_site_content', { p_key: 'home.hero', p_actor: 'admin-user' }]);
  });

  it('business details must have the full, valid shape', async () => {
    const res = await signed('put', '/api/v1/ess/admin/content/business.identity', { body: { legalName: 'X', gstin: 'bad' } }, asActor('admin-token'));
    expect(res.status).toBe(422);
    const fields = res.body.error.details.map((d: any) => d.field);
    expect(fields).toEqual(expect.arrayContaining(['body.gstin', 'body.address', 'body.email']));
  });

  it('products are no longer written directly: POST and PATCH /products are gone (listings go through review)', async () => {
    const before = structuredClone(db.ess_products);
    expect((await signed('post', '/api/v1/ess/admin/products', { name: 'Voltas 1T Window', price: 28000, mrp: 33000, stock: 2 }, asActor('staff-token'))).status).toBe(404);
    expect((await signed('patch', '/api/v1/ess/admin/products/lg-15', { price: 60000 }, asActor('staff-token'))).status).toBe(404);
    expect(db.ess_products).toEqual(before);
  });

  it('only admins change service areas and what the website shows; codes are strict', async () => {
    const area = { pincodePrefix: '4102', label: 'Panvel', isActive: true };
    expect((await signed('put', '/api/v1/ess/admin/service-areas', area, asActor('staff-token'))).status).toBe(403);
    const ok = await signed('put', '/api/v1/ess/admin/service-areas', area, asActor('admin-token'));
    expect(ok.status).toBe(200);
    expect(ok.body.data.areas.map((a: any) => a.pincodePrefix)).toContain('4102');

    const injection = await signed(
      'patch', '/api/v1/ess/admin/catalog-display', { items: [{ type: 'AMC', code: 'x,plan_code.neq.0', isPublic: false }] }, asActor('admin-token')
    );
    expect(injection.status).toBe(422);
    const display = await signed('patch', '/api/v1/ess/admin/catalog-display', { items: [{ type: 'SERVICE', code: 'SVC-DRY', isPublic: false }] }, asActor('admin-token'));
    expect(display.status).toBe(200);
    expect(db.service_catalog_items[0].is_public).toBe(false);
  });

  describe('what the website shows is saved all or nothing', () => {
    const PATH = '/api/v1/ess/admin/catalog-display';
    const saveCalls = () => rpcCalls.filter(([n]) => n === 'ess_update_catalog_display');
    const displayLogs = () => db.activity_logs.filter((l) => l.action === 'ESS_CATALOG_DISPLAY_UPDATED');
    beforeEach(() => {
      db.amc_plans = [
        { id: 'plan-1', public_code: 'SAMC-1', plan_code: 'SEMI-COMP-SPLIT', name: 'Semi AMC', is_public: true, is_active: true, display_order: 10 },
        { id: 'plan-2', public_code: null, plan_code: 'ORD-4', name: 'Ordinary', is_public: false, is_active: true, display_order: 20 },
      ];
    });

    it('saves in one database step, logs it, re-checks the catalogue and returns the list', async () => {
      const stale = vi.spyOn(catalogService, 'markStale');
      const items = [
        { type: 'SERVICE', code: 'SVC-DRY', isPublic: false, displayOrder: 5 },
        { type: 'AMC', code: 'SAMC-1', displayOrder: 2 },
        { type: 'AMC', code: 'ORD-4', isPublic: true },
        { type: 'SERVICE', code: 'SVC-DRY' }, // nothing to change: skipped
      ];
      const res = await signed('patch', PATH, { items }, asActor('admin-token'));
      expect(res.status).toBe(200);
      expect(saveCalls()).toEqual([
        ['ess_update_catalog_display', { p_items: items.slice(0, 3) }],
      ]);
      expect(updatedTables).not.toContain('service_catalog_items'); // no row-by-row writes any more
      expect(updatedTables).not.toContain('amc_plans');
      expect(stale).toHaveBeenCalledTimes(1);
      expect(displayLogs()).toHaveLength(1);
      expect(displayLogs()[0]).toMatchObject({ actor_profile_id: 'admin-user', entity_type: 'CATALOG', details: { items } });
      expect(res.body.data.services.map((s: any) => [s.code, s.isPublic, s.displayOrder])).toEqual([['SVC-DRY', false, 5]]);
      expect(res.body.data.amcPlans.map((p: any) => [p.code, p.isPublic, p.displayOrder])).toEqual([
        ['SAMC-1', true, 2],
        ['ORD-4', true, 20],
      ]);
    });

    it('an unknown code changes nothing: 404 with the same message, no activity log, catalogue still re-checked', async () => {
      const stale = vi.spyOn(catalogService, 'markStale');
      const res = await signed(
        'patch', PATH,
        { items: [{ type: 'SERVICE', code: 'SVC-DRY', isPublic: false }, { type: 'AMC', code: 'GONE-1', isPublic: false }] },
        asActor('admin-token')
      );
      expect(res.status).toBe(404);
      expect(res.body.error.message).toBe('AMC plan GONE-1 not found');
      expect(saveCalls()).toHaveLength(1);
      expect(db.service_catalog_items[0].is_public).toBe(true); // the valid row was not saved either
      expect(displayLogs()).toHaveLength(0);
      expect(stale).toHaveBeenCalledTimes(1);

      const svc404 = await signed('patch', PATH, { items: [{ type: 'SERVICE', code: 'SVC-GONE', displayOrder: 1 }] }, asActor('admin-token'));
      expect(svc404.status).toBe(404);
      expect(svc404.body.error.message).toBe('Service SVC-GONE not found');
    });

    it('a database failure keeps today\'s answers and the catalogue is still re-checked', async () => {
      const stale = vi.spyOn(catalogService, 'markStale');
      const body = { items: [{ type: 'SERVICE', code: 'SVC-DRY', isPublic: false }] };

      rpcResults.ess_update_catalog_display = () => ({ data: null, error: { code: '23514', message: 'check violation' } });
      const bad = await signed('patch', PATH, body, asActor('admin-token'));
      expect(bad.status).toBe(400);
      expect(bad.body.error.message).toBe('Could not update what the website shows: some values are not valid');

      rpcResults.ess_update_catalog_display = () => ({ data: null, error: { code: 'XX000', message: 'connection lost' } });
      const down = await signed('patch', PATH, body, asActor('admin-token'));
      expect(down.status).toBe(500);
      // Unexpected errors reach the website as a plain message with a reference, never the database text.
      expect(down.body.error.message).toMatch(/^Something went wrong on our side\. Reference: /);
      expect(JSON.stringify(down.body)).not.toContain('connection lost');

      expect(stale).toHaveBeenCalledTimes(2);
      expect(displayLogs()).toHaveLength(0);
    });

    it('skips the database call when no item has anything to change', async () => {
      const stale = vi.spyOn(catalogService, 'markStale');
      const res = await signed('patch', PATH, { items: [{ type: 'AMC', code: 'SAMC-1' }] }, asActor('admin-token'));
      expect(res.status).toBe(200);
      expect(saveCalls()).toHaveLength(0);
      expect(stale).toHaveBeenCalledTimes(1);
      expect(displayLogs()).toHaveLength(1); // as before: the request itself is recorded
    });

    it('ESS Staff are still refused and nothing is called', async () => {
      const res = await signed('patch', PATH, { items: [{ type: 'SERVICE', code: 'SVC-DRY', isPublic: false }] }, asActor('staff-token'));
      expect(res.status).toBe(403);
      expect(saveCalls()).toHaveLength(0);
      expect(db.service_catalog_items[0].is_public).toBe(true);
    });
  });

  it('admins give roles (new accounts get a one-time password) and cannot remove their own admin role', async () => {
    const res = await signed('post', '/api/v1/ess/admin/users', { email: 'New.Person@ESS.test', role: 'ESS_STAFF', fullName: 'New Person' }, asActor('admin-token'));
    expect(res.status).toBe(201);
    expect(res.body.data.temporaryPassword).toMatch(/.{12,}/);
    expect(db.app_role_grants.at(-1)).toMatchObject({ profile_id: 'new-new.person@ess.test', role: 'ESS_STAFF', granted_by: 'admin-user' });

    const again = await signed('post', '/api/v1/ess/admin/users', { email: 'shop@ess.test', role: 'ESS_STAFF' }, asActor('admin-token'));
    expect(again.status).toBe(409);

    // An email with `_` or `%` must not match (and give a role to) someone else's account.
    for (const email of ['sho_@ess.test', 'ow_er@ess.test']) {
      const wild = await signed('post', '/api/v1/ess/admin/users', { email, role: 'ESS_ADMIN' }, asActor('admin-token'));
      expect(wild.status).toBe(201);
      expect(db.app_role_grants.at(-1)!.profile_id).toBe(`new-${email}`);
    }
    expect(db.app_role_grants.some((g) => g.profile_id === 'ess-staff-user' && g.role === 'ESS_ADMIN')).toBe(false);

    db.app_role_grants.push({ id: '1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d', profile_id: 'ess-staff-user', role: 'ESS_ADMIN', revoked_at: null });
    const self = await signed('delete', '/api/v1/ess/admin/users/1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d', undefined, asActor('staff-token'));
    expect(self.status).toBe(400);
  });

  it('an ESS role for a person who is a seller user is refused with the plain reason (409), never a 500 or the database text', async () => {
    (db as any).__sellerUserProfiles = ['nobody-user'];
    const res = await signed('post', '/api/v1/ess/admin/users', { email: 'nobody@ess.test', role: 'ESS_STAFF' }, asActor('admin-token'));
    expect(res.status).toBe(409);
    expect(res.body.error.message).toBe('This person is a seller user and cannot have an ESS role.');
    expect(JSON.stringify(res.body)).not.toContain('PERSON_IS_SELLER_USER');
    expect(db.app_role_grants.some((g) => g.profile_id === 'nobody-user')).toBe(false);
  });
});

/* ================================================================== emails + revalidate */
describe('receipt email and website refresh', () => {
  it('lists basket items and treats dealer interest like a message', () => {
    const lines = basketLines({ items: [{ line_no: 2, item_name: 'LG 1.5T', quantity: 1 }, { line_no: 1, item_name: 'Jet wash', quantity: 2 }] });
    expect(lines).toEqual(['Jet wash x2', 'LG 1.5T']);
    const basket = buildIntakeReceiptEmail({ contactName: 'Priya', intakeNumber: 'WEB-1', trackingCode: 'ESS-AAAA-BBBB', kind: 'BASKET', items: lines });
    expect(basket.text).toContain('Jet wash x2, LG 1.5T');
    const dealer = buildIntakeReceiptEmail({ contactName: 'Raj', intakeNumber: 'WEB-2', trackingCode: 'ESS-AAAA-CCCC', kind: 'SELLER_INTEREST' });
    expect(dealer.subject).toContain('We received your message');
  });

  describe('ESS_REVALIDATE handler', () => {
    const event = (over: Record<string, unknown> = {}) =>
      ({ id: 'evt-1', event_type: 'ESS_REVALIDATE', payload: { topic: 'catalog' }, created_at: new Date().toISOString(), ...over }) as any;
    let saved: string | undefined;
    beforeEach(() => {
      saved = env.ESS_REVALIDATE_URL;
    });
    afterEach(() => {
      (env as any).ESS_REVALIDATE_URL = saved;
    });

    it('is skipped until the new site has a refresh address, and for stale events', async () => {
      (env as any).ESS_REVALIDATE_URL = undefined;
      expect(await handleEssRevalidate(event(), vi.fn())).toBe('SKIPPED');
      (env as any).ESS_REVALIDATE_URL = 'https://ess.example/api/revalidate';
      expect(await handleEssRevalidate(event({ created_at: '2020-01-01T00:00:00Z' }), vi.fn())).toBe('SKIPPED');
    });

    it('posts a request ESS can verify with its own key', async () => {
      (env as any).ESS_REVALIDATE_URL = 'https://ess.example/api/revalidate?x=1';
      const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 }));
      expect(await handleEssRevalidate(event(), fetchImpl as any)).toBe('DONE');
      const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe('https://ess.example/api/revalidate?x=1');
      const h = init.headers as Record<string, string>;
      expect(h['X-PYS-Key-Id']).toBe(KEY_ID);
      const expected = computeSignature(
        SECRET,
        canonicalString({ timestamp: h['X-PYS-Timestamp'], nonce: h['X-PYS-Nonce'], method: 'POST', pathWithQuery: '/api/revalidate?x=1', body: init.body as string })
      );
      expect(h['X-PYS-Signature']).toBe(expected);
    });

    it('a refused refresh is not retried; a server error is', async () => {
      (env as any).ESS_REVALIDATE_URL = 'https://ess.example/api/revalidate';
      await expect(handleEssRevalidate(event(), (async () => new Response('', { status: 401 })) as any)).rejects.toBeInstanceOf(PermanentOutboxError);
      await expect(handleEssRevalidate(event(), (async () => new Response('', { status: 503 })) as any)).rejects.not.toBeInstanceOf(PermanentOutboxError);
      await expect(handleEssRevalidate(event({ payload: {} }), vi.fn() as any)).rejects.toBeInstanceOf(PermanentOutboxError);
    });
  });
});

/* ================================================================== AC enquiries (plan 3) */
describe('AC enquiry with several ACs', () => {
  const base = { contact: { name: 'Priya', phone: '9820011122' }, consent: { privacy: true } };
  const enquiryBody = (items: unknown[], over: Record<string, unknown> = {}) => ({
    kind: 'PRODUCT_ENQUIRY',
    externalReferenceId: `enq-${++counter}`,
    contact: { name: 'Priya Shah', phone: '+91 98200 11122' },
    consent: { privacy: true },
    items,
    ...over,
  });

  it('an enquiry may carry up to 10 AC lines, and only ACs', () => {
    expect(createIntakeSchema.safeParse({ ...base, kind: 'PRODUCT_ENQUIRY', items: [{ type: 'PRODUCT', productId: 'lg-15', notes: 'Installation needed' }] }).success).toBe(true);
    expect(createIntakeSchema.safeParse({ ...base, kind: 'PRODUCT_ENQUIRY' }).success).toBe(true);
    expect(createIntakeSchema.safeParse({ ...base, kind: 'PRODUCT_ENQUIRY', items: [{ type: 'SERVICE', serviceCode: 'SVC-DRY' }] }).success).toBe(false);
    const eleven = Array.from({ length: 11 }, (_, i) => ({ type: 'PRODUCT', productId: `p-${i}` }));
    expect(createIntakeSchema.safeParse({ ...base, kind: 'PRODUCT_ENQUIRY', items: eleven }).success).toBe(false);
  });

  it('stores one line per AC with its seller and listed price', async () => {
    const res = await signed('post', '/api/v1/ess/intakes', enquiryBody([{ type: 'PRODUCT', productId: 'lg-15', quantity: 2, notes: 'Installation needed' }]), {
      'Idempotency-Key': `enq-key-${counter}`,
    });
    expect(res.status).toBe(201);
    expect(db.web_intakes[0]).toMatchObject({ kind: 'PRODUCT_ENQUIRY' });
    expect(db.web_intake_items).toHaveLength(1);
    expect(db.web_intake_items[0]).toMatchObject({ item_type: 'PRODUCT', product_id: 'lg-15', seller_id: 'seller-ess', quantity: 2, notes: 'Installation needed' });
    expect(db.web_intake_items[0].price_snapshot.total).toBe(42000);
  });

  it('refuses an AC that is no longer listed, naming the line', async () => {
    const res = await signed('post', '/api/v1/ess/intakes', enquiryBody([{ type: 'PRODUCT', productId: 'hidden' }]), { 'Idempotency-Key': `enq-key-x-${counter}` });
    expect(res.status).toBe(422);
    expect(res.body.error.details.map((d: any) => d.field)).toContain('items.0.productId');
    expect(db.web_intakes).toHaveLength(0);
  });

  it('tracking shows the price the seller sent', async () => {
    db.web_intakes.push({
      id: 'intake-q', intake_number: 'WEB-2026-000077', tracking_code: 'ESS-QQQQ-QQQQ', kind: 'PRODUCT_ENQUIRY', status: 'APPROVED',
      phone_normalized: '9820011122', area: null, city: 'Thane', created_at: '2026-11-20T05:00:00Z', service_request_id: null, sr: null,
      items: [{ line_no: 1, item_type: 'PRODUCT', item_name: 'LG 1.5T Split', quantity: 1, line_status: 'QUOTED', quote_total: 40500, price_snapshot: { total: 42000, label: 'x' } }],
    });
    const res = await signed('post', '/api/v1/ess/track', { code: 'ESS-QQQQ-QQQQ', phone: '9820011122' });
    expect(res.status).toBe(200);
    expect(res.body.data.items[0]).toMatchObject({ status: 'QUOTED', price: { total: 40500, label: 'Price from the seller' } });
  });
});

describe('seller AC enquiries (ESS admin)', () => {
  const intake = { id: 'intake-e', intake_number: 'WEB-2026-000088', tracking_code: 'ESS-EEEE-EEEE', contact_name: 'Priya Shah', contact_phone: '9820011122', contact_email: 'priya@example.com', city: 'Thane', area: 'Vashi', pincode: '400703', message: 'Need it soon', status: 'APPROVED', created_at: '2026-11-20T05:00:00Z' };
  beforeEach(() => {
    db.outbound_events = [];
    db.sellers.push({ id: 's2', seller_code: 'OUT1', legal_name: 'Other Seller Pvt Ltd', trade_name: 'Other Seller', is_first_party: false, status: 'ACTIVE' });
    db.web_intake_items.push(
      { id: 'line-a', intake_id: 'intake-e', line_no: 1, item_type: 'PRODUCT', product_id: 'lg-15', seller_id: 'seller-ess', item_name: 'LG 1.5T Split', quantity: 1, notes: 'Installation needed', line_status: 'QUOTE_PENDING', price_snapshot: { total: 42000, label: 'x' }, intake },
      { id: 'line-b', intake_id: 'intake-e', line_no: 2, item_type: 'PRODUCT', product_id: 'other', seller_id: 's2', item_name: 'Other seller AC', quantity: 1, line_status: 'QUOTE_PENDING', price_snapshot: null, intake },
      { id: 'line-c', intake_id: 'intake-x', line_no: 1, item_type: 'PRODUCT', product_id: 'lg-15', seller_id: 'seller-ess', item_name: 'LG 1.5T Split', quantity: 1, line_status: 'PENDING', price_snapshot: null, intake: { ...intake, id: 'intake-x', status: 'PENDING_REVIEW' } },
    );
  });
  const get = (token: string) => signed('get', '/api/v1/ess/admin/enquiries', undefined, asActor(token));

  it('shows approved enquiry lines of every seller (staff scope), never unapproved ones, with the customer to call', async () => {
    const res = await get('staff-token');
    expect(res.status).toBe(200);
    expect(res.body.data.enquiries.map((e: any) => e.lineId)).toEqual(['line-a', 'line-b']);
    expect(res.body.data.enquiries[0]).toMatchObject({
      intakeNumber: 'WEB-2026-000088', productName: 'LG 1.5T Split', quantity: 1, notes: 'Installation needed', status: 'QUOTE_PENDING',
      listedPrice: 42000, customer: { name: 'Priya Shah', phone: '9820011122', email: 'priya@example.com', area: 'Vashi', city: 'Thane', pincode: '400703' },
    });
    expect((await get('nobody-token')).status).toBe(403);
  });

  it('sending a price marks the line "Price sent" and queues the customer email', async () => {
    const res = await signed('post', '/api/v1/ess/admin/enquiries/line-a/quote', { total: 40500, note: 'Includes installation' }, asActor('staff-token'));
    expect(res.status).toBe(200);
    expect(db.web_intake_items[0]).toMatchObject({ line_status: 'QUOTED', quote_total: 40500, quote_note: 'Includes installation', quoted_by: 'ess-staff-user' });
    expect(db.web_intake_items[0].quoted_at).toBeTruthy();
    expect(db.outbound_events).toEqual([expect.objectContaining({ event_type: 'WEB_ENQUIRY_QUOTED', aggregate_id: 'line-a' })]);
  });

  it('cannot price an outside seller\'s line before hand-over, or one that is not approved yet', async () => {
    expect((await signed('post', '/api/v1/ess/admin/enquiries/line-b/quote', { total: 1000 }, asActor('staff-token'))).status).toBe(409);
    expect((await signed('post', '/api/v1/ess/admin/enquiries/line-c/quote', { total: 1000 }, asActor('staff-token'))).status).toBe(409);
    expect((await signed('post', '/api/v1/ess/admin/enquiries/line-a/quote', { total: -5 }, asActor('staff-token'))).status).toBe(422);
  });

  it('S08: re-pricing a quoted line queues an "updated price" email each time, even back to an earlier price', async () => {
    const quote = (total: number, note?: string) => signed('post', '/api/v1/ess/admin/enquiries/line-a/quote', { total, ...(note ? { note } : {}) }, asActor('staff-token'));
    expect((await quote(40500)).body.data).toMatchObject({ status: 'QUOTED', updated: false, emailed: true });
    await new Promise((r) => setTimeout(r, 5)); // distinct quoted_at versions
    expect((await quote(39000)).body.data).toMatchObject({ updated: true, emailed: true });
    await new Promise((r) => setTimeout(r, 5));
    expect((await quote(40500)).body.data).toMatchObject({ updated: true, emailed: true });
    const events = db.outbound_events.filter((e: any) => e.event_type === 'WEB_ENQUIRY_QUOTED');
    expect(events).toHaveLength(3);
    expect(events.map((e: any) => e.payload.updated)).toEqual([false, true, true]);
    expect(new Set(events.map((e: any) => e.idempotency_key)).size).toBe(3);
    expect(db.web_intake_items[0].quote_total).toBe(40500);
  });

  it('S08: saving the same price and note again changes nothing and sends no email', async () => {
    await signed('post', '/api/v1/ess/admin/enquiries/line-a/quote', { total: 40500, note: 'Includes installation' }, asActor('staff-token'));
    const again = await signed('post', '/api/v1/ess/admin/enquiries/line-a/quote', { total: 40500, note: 'Includes installation' }, asActor('staff-token'));
    expect(again.body.data).toMatchObject({ updated: true, emailed: false });
    expect(db.outbound_events.filter((e: any) => e.event_type === 'WEB_ENQUIRY_QUOTED')).toHaveLength(1);
  });

  it('S08: a closed line cannot be re-priced', async () => {
    db.web_intake_items[0].line_status = 'FULFILLED';
    expect((await signed('post', '/api/v1/ess/admin/enquiries/line-a/quote', { total: 39000 }, asActor('staff-token'))).status).toBe(409);
  });

  it('closes a line as sold or not taken', async () => {
    expect((await signed('post', '/api/v1/ess/admin/enquiries/line-a/close', { result: 'SOLD' }, asActor('staff-token'))).status).toBe(200);
    expect(db.web_intake_items[0].line_status).toBe('FULFILLED');
    db.web_intake_items[0].line_status = 'QUOTED';
    await signed('post', '/api/v1/ess/admin/enquiries/line-a/close', { result: 'NOT_TAKEN', reason: 'OTHER' }, asActor('staff-token'));
    expect(db.web_intake_items[0].line_status).toBe('CANCELLED');
  });
});

/* ================================================================== S14 F1: marketplace switch */
describe('marketplace switch (MARKETPLACE_ENABLED)', () => {
  const OUT1_SELLER = {
    seller_code: 'OUT1', legal_name: 'Outside Dealer Pvt Ltd', trade_name: 'Outside Dealer', gstin: '27AAAAA0000A1Z5',
    address: 'Thane', phone: '+91 9000000001', email: 'dealer@example.com', grievance_officer_name: 'G Officer',
    grievance_officer_email: 'grievance@example.com', grievance_officer_phone: null, return_policy: '7 days', is_first_party: false, status: 'ACTIVE',
  };
  const original = process.env.MARKETPLACE_ENABLED;
  const setSwitch = (v: string | undefined) => {
    if (v === undefined) delete process.env.MARKETPLACE_ENABLED;
    else process.env.MARKETPLACE_ENABLED = v;
  };
  const enquiry = (productId: string, kind: 'PRODUCT_ENQUIRY' | 'BASKET' = 'PRODUCT_ENQUIRY') =>
    signed(
      'post',
      '/api/v1/ess/intakes',
      {
        kind,
        externalReferenceId: `mkt-${++counter}`,
        contact: { name: 'Priya Shah', phone: '+91 98200 11122' },
        consent: { privacy: true, noticeVersion: '2026-12-01' }, // required once an outside seller's AC is in the enquiry (R9-1)
        items: [{ type: 'PRODUCT', productId }],
      },
      { 'Idempotency-Key': `mkt-key-${counter}-abcdefgh` },
    );

  beforeEach(() => {
    db.sellers.push({ id: 'seller-out1', ...OUT1_SELLER });
    db.ess_products.push({
      id: 'out1-ac', name: 'Dealer 1.5T Split', category: 'new_ac', price: 39000, mrp: 45000, in_stock: true, is_published: true,
      seller_id: 'seller-out1', display_order: 2, seller: OUT1_SELLER,
    });
  });
  afterEach(() => setSwitch(original));

  it('F1-03 switch off (unset or not exactly "true"): an outside seller\'s product is not listed and does not open', async () => {
    for (const v of [undefined, 'false', '1', 'yes', '']) {
      setSwitch(v);
      const list = await signed('get', '/api/v1/ess/products');
      expect(list.status).toBe(200);
      expect(list.body.data.products.map((p: any) => p.id)).toEqual(['lg-15']);
      expect((await signed('get', '/api/v1/ess/products/out1-ac')).status).toBe(404);
    }
  });

  it('F1-04 switch off: a basket or enquiry with it → 422 "This AC is no longer available", nothing stored', async () => {
    setSwitch(undefined);
    for (const kind of ['BASKET', 'PRODUCT_ENQUIRY'] as const) {
      const res = await enquiry('out1-ac', kind);
      expect(res.status).toBe(422);
      expect(res.body.error.details).toEqual([expect.objectContaining({ field: 'items.0.productId', message: 'This AC is no longer available' })]);
    }
    expect(db.web_intakes).toHaveLength(0);
    expect(db.web_intake_items).toHaveLength(0);
  });

  it('F1-05 switch on: listed with its seller, opens, and an enquiry is accepted with seller_id = OUT1', async () => {
    setSwitch(' TRUE ');
    const list = await signed('get', '/api/v1/ess/products');
    expect(list.body.data.products.map((p: any) => p.id)).toEqual(['lg-15', 'out1-ac']);
    const one = await signed('get', '/api/v1/ess/products/out1-ac');
    expect(one.status).toBe(200);
    expect(one.body.data).toMatchObject({ id: 'out1-ac', price: 39000, seller: { code: 'OUT1', isFirstParty: false } });
    const res = await enquiry('out1-ac');
    expect(res.status).toBe(201);
    expect(db.web_intake_items).toEqual([
      expect.objectContaining({ item_type: 'PRODUCT', product_id: 'out1-ac', seller_id: 'seller-out1', item_name: 'Dealer 1.5T Split' }),
    ]);
  });

  it('F1-05 switch on still hides an outside product that is unpublished or whose seller is not ACTIVE', async () => {
    setSwitch('true');
    db.ess_products.push(
      { id: 'out1-hidden', name: 'Hidden', category: 'new_ac', price: 1, in_stock: true, is_published: false, seller_id: 'seller-out1', seller: OUT1_SELLER },
      { id: 'out2-susp', name: 'Suspended', category: 'new_ac', price: 1, in_stock: true, is_published: true, seller_id: 'seller-out2', seller: { ...OUT1_SELLER, seller_code: 'OUT2', status: 'SUSPENDED' } },
    );
    const list = await signed('get', '/api/v1/ess/products');
    expect(list.body.data.products.map((p: any) => p.id)).toEqual(['lg-15', 'out1-ac']);
    expect((await signed('get', '/api/v1/ess/products/out1-hidden')).status).toBe(404);
    expect((await signed('get', '/api/v1/ess/products/out2-susp')).status).toBe(404);
    expect((await enquiry('out2-susp')).status).toBe(422);
  });

  it('F1-06 an ESS product gives an identical response with the switch on and off', async () => {
    const snapshot = async (v: string | undefined) => {
      setSwitch(v);
      const list = await signed('get', '/api/v1/ess/products');
      const one = await signed('get', '/api/v1/ess/products/lg-15');
      const res = await enquiry('lg-15');
      const line = db.web_intake_items.at(-1)!;
      const { intake_id: _i, id: _id, ...lineShape } = line;
      return {
        listed: list.body.data.products.find((p: any) => p.id === 'lg-15'),
        oneStatus: one.status,
        one: one.body.data,
        enquiryStatus: res.status,
        line: lineShape,
      };
    };
    const off = await snapshot(undefined);
    const on = await snapshot('true');
    expect(off.oneStatus).toBe(200);
    expect(off.enquiryStatus).toBe(201);
    expect(on).toEqual(off);
    expect(JSON.stringify(on.one)).toBe(JSON.stringify(off.one));
    // Unpublished ESS products stay hidden either way.
    expect((await signed('get', '/api/v1/ess/products/hidden')).status).toBe(404);
  });
});

/* ================================================================== S14 R1 PR 6: seller per line, one RPC, idempotency */
describe('S14 R1 PR 6: seller per enquiry line and idempotent submit', () => {
  const OUT1 = {
    seller_code: 'OUT1', legal_name: 'Outside Dealer Pvt Ltd', trade_name: 'Outside Dealer', gstin: '27AAAAA0000A1Z5', address: 'Thane',
    phone: '+91 9000000001', email: 'dealer@example.com', grievance_officer_name: 'G Officer', grievance_officer_email: 'g@example.com',
    grievance_officer_phone: null, return_policy: '7 days', is_first_party: false, status: 'ACTIVE',
  };
  const original = process.env.MARKETPLACE_ENABLED;
  const CRID = '7b1f3c52-9a4e-4d6b-8c21-0e5f6a7b8c9d';
  const enquiry = (items: unknown[], over: Record<string, unknown> = {}) => ({
    kind: 'PRODUCT_ENQUIRY',
    externalReferenceId: `pr6-${++counter}`,
    contact: { name: 'Priya Shah', phone: '+91 98200 11122', email: 'Priya@Example.com' },
    consent: { privacy: true, noticeVersion: '2026-12-01' },
    items,
    ...over,
  });
  const send = (body: unknown, extra: Record<string, string> = {}) =>
    signed('post', '/api/v1/ess/intakes', body, { 'Idempotency-Key': `pr6-key-${++counter}-abcdefgh`, ...extra });
  const submitCalls = () => rpcCalls.filter(([n]) => n === 'submit_web_intake');
  const actor = { profileId: 'admin-user', email: null, name: null, roles: ['ESS_ADMIN'], isPysAdmin: true } as any;

  beforeEach(() => {
    process.env.MARKETPLACE_ENABLED = 'true';
    db.sellers.push({ id: 'seller-out1', ...OUT1 });
    db.ess_products.push({
      id: 'out1-ac', name: 'Dealer 1.5T Split', category: 'new_ac', price: 39000, mrp: 45000, in_stock: true, is_published: true,
      seller_id: 'seller-out1', display_order: 2, seller: OUT1,
    });
  });
  afterEach(() => {
    if (original === undefined) delete process.env.MARKETPLACE_ENABLED;
    else process.env.MARKETPLACE_ENABLED = original;
  });

  it('F5-01 a basket with ESS and OUT1 products: each line has its own seller_id and keeps its price_snapshot', async () => {
    const res = await send(enquiry([{ type: 'PRODUCT', productId: 'lg-15' }, { type: 'PRODUCT', productId: 'out1-ac', quantity: 2 }]));
    expect(res.status).toBe(201);
    expect(db.web_intake_items.map((l) => [l.line_no, l.product_id, l.seller_id, l.price_snapshot.total])).toEqual([
      [1, 'lg-15', 'seller-ess', 42000],
      [2, 'out1-ac', 'seller-out1', 39000],
    ]);
  });

  it('F5-02 a seller_id or price in the request is refused (strict schema); the line takes both from the product row', async () => {
    const smuggled = await send(enquiry([{ type: 'PRODUCT', productId: 'out1-ac', seller_id: 'seller-ess', sellerId: 'seller-ess', price: 1 }]));
    expect(smuggled.status).toBe(422);
    expect((await send(enquiry([{ type: 'PRODUCT', productId: 'out1-ac' }], { sellerId: 'seller-ess', price: 1 }))).status).toBe(422);
    expect(db.web_intakes).toHaveLength(0);
    const ok = await send(enquiry([{ type: 'PRODUCT', productId: 'out1-ac' }]));
    expect(ok.status).toBe(201);
    expect(db.web_intake_items[0]).toMatchObject({ seller_id: 'seller-out1', price_snapshot: { total: 39000 } });
  });

  it('F5-03 one unavailable line fails the whole enquiry with 422 naming items.N.productId, and the RPC is never called', async () => {
    const res = await send(enquiry([{ type: 'PRODUCT', productId: 'lg-15' }, { type: 'PRODUCT', productId: 'out1-ac' }, { type: 'PRODUCT', productId: 'hidden' }]));
    expect(res.status).toBe(422);
    expect(res.body.error.details.map((d: any) => d.field)).toEqual(['items.2.productId']);
    expect(submitCalls()).toHaveLength(0);
    expect(db.web_intakes).toHaveLength(0);
  });

  describe('R9-1 notice version', () => {
    it('is required (422 at consent.noticeVersion) when a line belongs to an outside seller, for an enquiry and for a basket', async () => {
      for (const kind of ['PRODUCT_ENQUIRY', 'BASKET'] as const) {
        const res = await send(enquiry([{ type: 'PRODUCT', productId: 'out1-ac' }], { kind, consent: { privacy: true }, address: { line: '12 Palm Road', city: 'Mumbai' } }));
        expect(res.status).toBe(422);
        expect(res.body.error.details).toEqual([expect.objectContaining({ field: 'consent.noticeVersion' })]);
      }
      expect(submitCalls()).toHaveLength(0);
    });

    it('is not required for ESS-only enquiries, and any non-empty string is accepted for outside sellers (ESS-web owns the version)', async () => {
      expect((await send(enquiry([{ type: 'PRODUCT', productId: 'lg-15' }], { consent: { privacy: true } }))).status).toBe(201);
      expect((await send(enquiry([{ type: 'PRODUCT', productId: 'out1-ac' }], { consent: { privacy: true, noticeVersion: 'PENDING-OWNER-WORDING' } }))).status).toBe(201);
    });
  });

  describe('F5-04 idempotency', () => {
    const one = (): Record<string, any> => enquiry([{ type: 'PRODUCT', productId: 'lg-15' }], { externalReferenceId: undefined, clientRequestId: CRID });

    it('(a) the same clientRequestId and payload twice: one enquiry, equal bodies, the second is a 200', async () => {
      const first = await send(one());
      const second = await send(one());
      expect(first.status).toBe(201);
      expect(second.status).toBe(200);
      expect(second.body.data).toEqual(first.body.data);
      expect(db.web_intakes).toHaveLength(1);
      expect(db.web_intake_items).toHaveLength(1);
      expect(submitCalls()[0][1]).toMatchObject({ p_client_request_id: CRID, p_fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/) });
    });

    it('(a) a retry that differs only in timer, IP hash and consent flags still replays', async () => {
      const first = await send({ ...one(), meta: { elapsedMs: 40_000, clientIpHash: 'a' } });
      const second = await send({ ...one(), meta: { elapsedMs: 90_000, clientIpHash: 'b' }, consent: { privacy: true, marketing: true } });
      expect(second.status).toBe(200);
      expect(second.body.data).toEqual(first.body.data);
    });

    it('(b) the same id with a different phone, or different items: 409 REQUEST_ALREADY_SENT with nothing about the first enquiry', async () => {
      const first = await send(one());
      const otherPhone = await send({ ...one(), contact: { name: 'Priya Shah', phone: '9820099999' } });
      const otherItems = await send({ ...one(), items: [{ type: 'PRODUCT', productId: 'out1-ac' }] });
      for (const res of [otherPhone, otherItems]) {
        expect(res.status).toBe(409);
        expect(res.body.error).toMatchObject({ code: 'REQUEST_ALREADY_SENT', message: 'This form was already sent. Please reload the page and try again.' });
        const text = JSON.stringify(res.body);
        for (const secret of [first.body.data.intakeNumber, first.body.data.trackingCode, 'Priya', '9820011122', '9820099999', 'priya@example.com']) {
          expect(text).not.toContain(secret);
        }
        expect(res.body.data).toBeUndefined();
      }
      expect(db.web_intakes).toHaveLength(1);
    });

    it('(b) the mismatch is logged as INTAKE_IDEMPOTENCY_MISMATCH with the kind and the id only', async () => {
      const { logger } = await import('../src/utils/logger.js');
      const warn = vi.spyOn(logger, 'warn').mockImplementation((() => logger) as any);
      await send(one());
      await send({ ...one(), contact: { name: 'Priya Shah', phone: '9820099999' } });
      const call = warn.mock.calls.find((c) => c[0] === 'INTAKE_IDEMPOTENCY_MISMATCH');
      expect(call).toBeTruthy();
      expect(call![1]).toEqual({ kind: 'PRODUCT_ENQUIRY', clientRequestId: CRID });
    });

    it('(c) two concurrent submits with one id: exactly one enquiry and identical bodies', async () => {
      const [a, b] = await Promise.all([send(one()), send(one())]);
      expect(db.web_intakes).toHaveLength(1);
      expect(db.web_intake_items).toHaveLength(1);
      expect([a.status, b.status].sort()).toEqual([200, 201]);
      expect(a.body.data).toEqual(b.body.data);
    });

    it('(d) a clientRequestId that is not a UUID (even 36 characters long) is 422 and nothing is stored', async () => {
      for (const bad of ['abc', 'x'.repeat(36), `${CRID}X`]) {
        const res = await send({ ...one(), clientRequestId: bad });
        expect(res.status).toBe(422);
        expect(res.body.error.details.map((d: any) => d.field)).toContain('clientRequestId');
      }
      expect(submitCalls()).toHaveLength(0);
    });

    it('(e) without a clientRequestId nothing changes: null id and fingerprint, two sends make two enquiries', async () => {
      const body = () => enquiry([{ type: 'PRODUCT', productId: 'lg-15' }], { externalReferenceId: undefined });
      expect((await send(body())).status).toBe(201);
      expect((await send(body())).status).toBe(201);
      expect(db.web_intakes).toHaveLength(2);
      expect(submitCalls().map((c) => [c[1].p_client_request_id, c[1].p_fingerprint])).toEqual([[null, null], [null, null]]);
    });

    it('(g) a replay of a first submit that was stored as SPAM returns the same generic spam response', async () => {
      const spam = () => ({ ...one(), meta: { honeypot: 'http://spam', elapsedMs: 40_000 } });
      const first = await send(spam());
      const second = await send(spam());
      expect(first.body.data.status).toBe('SPAM');
      expect(second.status).toBe(200);
      expect(second.body.data).toEqual(first.body.data);
      expect(Object.keys(second.body.data).sort()).toEqual(['intakeNumber', 'status', 'trackingCode']);
      expect(db.web_intakes).toHaveLength(1);
    });

    it('(h) the submit makes exactly one submit_web_intake call and never inserts into or deletes from the intake tables', async () => {
      const touched: string[] = [];
      const client: any = vi.mocked(getSupabaseClient)();
      const realFrom = client.from;
      client.from = (t: string) => {
        const q = realFrom(t);
        if (t === 'web_intakes' || t === 'web_intake_items') {
          for (const op of ['insert', 'delete', 'upsert', 'update']) {
            const orig = q[op];
            q[op] = (...a: any[]) => (touched.push(`${t}.${op}`), orig(...a));
          }
        }
        return q;
      };
      const res = await send(one());
      expect(res.status).toBe(201);
      expect(submitCalls()).toHaveLength(1);
      expect(touched).toEqual([]);
      expect(db.web_intakes).toHaveLength(1);
    });

    it('(h) an RPC error is a generic 500 and the fake holds no enquiry, line or outbox row', async () => {
      db.__failItems = [] as any;
      const res = await send(enquiry([{ type: 'PRODUCT', productId: 'lg-15' }]));
      expect(res.status).toBe(500);
      expect(JSON.stringify(res.body)).not.toMatch(/boom|23514/);
      expect(submitCalls()).toHaveLength(1);
      expect(db.web_intakes).toHaveLength(0);
      expect(db.web_intake_items).toHaveLength(0);
      expect(db.outbound_events ?? []).toHaveLength(0);
    });

    it('(h) INVALID_PAYLOAD, 40001 and an odd result are all a generic 500', async () => {
      for (const result of [
        { data: null, error: { code: 'P0001', message: 'INVALID_PAYLOAD: not an enquiry field: x' } },
        { data: null, error: { code: '40001', message: 'retry-me' } },
        { data: { outcome: 'WHAT' }, error: null },
        { data: null, error: null },
      ]) {
        rpcResults.submit_web_intake = () => result;
        const res = await send(enquiry([{ type: 'PRODUCT', productId: 'lg-15' }]));
        expect(res.status).toBe(500);
        expect(JSON.stringify(res.body)).not.toMatch(/INVALID_PAYLOAD|40001|retry-me/);
      }
    });

    describe('R9-15 an existing clientRequestId is settled before any catalogue check', () => {
      const out = (over: Record<string, any> = {}): Record<string, any> =>
        enquiry([{ type: 'PRODUCT', productId: 'out1-ac' }], { externalReferenceId: undefined, clientRequestId: CRID, ...over });
      const lookups = () => rpcCalls.filter(([n]) => n === 'submit_web_intake');

      it('an identical retry after the product is unpublished replays the original body (200)', async () => {
        const first = await send(out());
        expect(first.status).toBe(201);
        db.ess_products.find((p) => p.id === 'out1-ac')!.is_published = false;
        const retry = await send(out());
        expect(retry.status).toBe(200);
        expect(retry.body.data).toEqual(first.body.data);
        expect(db.web_intakes).toHaveLength(1);
        expect(lookups()).toHaveLength(1); // answered by the read-only lookup, no second RPC
      });

      it('an identical retry after MARKETPLACE_ENABLED goes off replays the original body (200)', async () => {
        const first = await send(out());
        delete process.env.MARKETPLACE_ENABLED;
        const retry = await send(out());
        expect(retry.status).toBe(200);
        expect(retry.body.data).toEqual(first.body.data);
        expect(db.web_intakes).toHaveLength(1);
      });

      it('an edited resend after the product became unavailable still gets the 409, with no data', async () => {
        const first = await send(out());
        db.ess_products.find((p) => p.id === 'out1-ac')!.is_published = false;
        const res = await send(out({ contact: { name: 'Priya Shah', phone: '9820099999' } }));
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('REQUEST_ALREADY_SENT');
        expect(res.body.data).toBeUndefined();
        expect(JSON.stringify(res.body)).not.toContain(first.body.data.intakeNumber);
      });

      it('a NEW id with an unavailable product still gets the 422', async () => {
        db.ess_products.find((p) => p.id === 'out1-ac')!.is_published = false;
        const res = await send(out({ clientRequestId: '22222222-3333-4444-8555-666666666666' }));
        expect(res.status).toBe(422);
        expect(res.body.error.details.map((d: any) => d.field)).toEqual(['items.0.productId']);
        expect(db.web_intakes).toHaveLength(0);
      });

      it('without a clientRequestId nothing changes: an unavailable product is 422 even when the same content was stored', async () => {
        const body = () => out({ clientRequestId: undefined });
        expect((await send(body())).status).toBe(201);
        db.ess_products.find((p) => p.id === 'out1-ac')!.is_published = false;
        expect((await send(body())).status).toBe(422);
      });

      it('a lookup error is a generic 500', async () => {
        const client: any = vi.mocked(getSupabaseClient)();
        const realFrom = client.from;
        client.from = (t: string) => {
          if (t !== 'web_intakes') return realFrom(t);
          const q = realFrom(t);
          q.maybeSingle = async () => ({ data: null, error: { code: 'XX000', message: 'db-secret-detail' } });
          return q;
        };
        const res = await send(out());
        expect(res.status).toBe(500);
        expect(JSON.stringify(res.body)).not.toContain('db-secret-detail');
        expect(lookups()).toHaveLength(0);
      });
    });

    describe('R9-2b both ids sent (as ESS-web sends them)', () => {
      const both = (over: Record<string, any> = {}): Record<string, any> => ({
        ...enquiry([{ type: 'PRODUCT', productId: 'lg-15' }], { externalReferenceId: 'web-both-1', clientRequestId: CRID }),
        address: { line: '12 Palm Road', city: 'Mumbai' },
        ...over,
      });
      const noLeak = (res: any, first: any) => {
        expect(res.status).toBe(409);
        expect(res.body.error).toMatchObject({ code: 'REQUEST_ALREADY_SENT', message: 'This form was already sent. Please reload the page and try again.' });
        expect(res.body.data).toBeUndefined();
        const text = JSON.stringify(res.body);
        for (const s of [first.body.data.intakeNumber, first.body.data.trackingCode, 'Priya', '9820011122', '9820099999', 'Palm']) expect(text).not.toContain(s);
      };

      it('the same content twice: 201 then 200 with an equal body, one enquiry', async () => {
        const first = await send(both());
        const second = await send(both());
        expect(first.status).toBe(201);
        expect(second.status).toBe(200);
        expect(second.body.data).toEqual(first.body.data);
        expect(db.web_intakes).toHaveLength(1);
      });

      it('a changed phone: 409 with no enquiry data, nothing new stored', async () => {
        const first = await send(both());
        noLeak(await send(both({ contact: { name: 'Priya Shah', phone: '9820099999' } })), first);
        expect(db.web_intakes).toHaveLength(1);
      });

      it('a changed address line: 409', async () => {
        const first = await send(both());
        noLeak(await send(both({ address: { line: '14 Palm Road', city: 'Mumbai' } })), first);
        expect(db.web_intakes).toHaveLength(1);
      });

      it('a 23505 on external_reference_id from the RPC (one id rotated, the other not): 409 with no data', async () => {
        const first = await send(both());
        rpcResults.submit_web_intake = () => ({ data: null, error: { code: '23505', message: 'duplicate key' } });
        noLeak(await send(both({ clientRequestId: '11111111-2222-4333-8444-555555555555' })), first);
      });
    });

    it('a 23505 on external_reference_id from the RPC returns the enquiry that won, as the old insert did', async () => {
      const ext = `race-${++counter}`;
      let first = true;
      rpcResults.submit_web_intake = (a: any) => {
        if (first) {
          first = false;
          db.web_intakes.push({ id: 'intake-w', intake_number: 'WEB-WON', tracking_code: 'ESS-WON', status: 'PENDING_REVIEW', source_channel: 'EXTREME_SALES_SERVICES', external_reference_id: ext });
          return { data: null, error: { code: '23505', message: 'duplicate key' } };
        }
        return submitWebIntake(db, a);
      };
      const res = await send(enquiry([{ type: 'PRODUCT', productId: 'lg-15' }], { externalReferenceId: ext }));
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ intakeNumber: 'WEB-WON', trackingCode: 'ESS-WON', status: 'PENDING_REVIEW' });
    });
  });

  it('R9-2 the row and line keys sent to the RPC are a subset of c_intake_keys / c_item_keys parsed from the migration', async () => {
    db.service_catalog_items.push({ code: 'SVC-JET-WASH', is_active: true });
    await send(enquiry([{ type: 'PRODUCT', productId: 'lg-15' }, { type: 'PRODUCT', productId: 'out1-ac' }], { clientRequestId: CRID }));
    await send({
      kind: 'BASKET', contact: { name: 'Priya Shah', phone: '9820011122' }, address: { line: '12 Palm Road', area: 'Chembur', landmark: 'Temple', city: 'Mumbai', pincode: '400071' },
      ac: { type: 'SPLIT', brand: 'LG', tonnage: 1.5, inverter: 'YES', ageYears: 3, units: 2 },
      request: { serviceCode: 'SVC-JET-WASH', amcPlanCode: 'ORD-4', message: 'hi', preferredDate: '2099-01-01', preferredSlot: 'MORNING' },
      consent: { privacy: true, marketing: true, noticeVersion: 'v' }, meta: { clientIpHash: 'h', honeypot: '', elapsedMs: 9000 },
      items: [{ type: 'SERVICE', serviceCode: 'SVC-GAS', ac: { type: 'SPLIT', tonnage: 1.5, brand: 'LG' }, notes: 'n' }, { type: 'AMC', amcPlanCode: 'ORD-4' }],
    });
    const calls = submitCalls();
    expect(calls).toHaveLength(2);
    for (const [, args] of calls) {
      for (const k of Object.keys(args.p_intake)) expect(INTAKE_KEYS).toContain(k);
      for (const line of args.p_items) for (const k of Object.keys(line)) expect(ITEM_KEYS).toContain(k);
      expect(Object.keys(args).sort()).toEqual(['p_client_request_id', 'p_fingerprint', 'p_intake', 'p_items']);
    }
    expect(calls[0][1].p_intake).not.toHaveProperty('client_request_id'); // stored from the parameter, not the row
  });

  it('F5-07 before approval a line is absent from GET /ess/admin/enquiries, after approval it is listed', async () => {
    const res = await send(enquiry([{ type: 'PRODUCT', productId: 'lg-15' }]));
    expect(res.status).toBe(201);
    const intake = db.web_intakes[0];
    db.web_intake_items[0].intake = intake; // the embedded join the real query returns
    const before = await signed('get', '/api/v1/ess/admin/enquiries', undefined, asActor('staff-token'));
    expect(before.body.data.enquiries).toEqual([]);
    intake.status = 'APPROVED';
    db.web_intake_items[0].line_status = 'QUOTE_PENDING';
    const after = await signed('get', '/api/v1/ess/admin/enquiries', undefined, asActor('staff-token'));
    expect(after.body.data.enquiries).toHaveLength(1);
  });

  describe('F5-09 spam controls still apply', () => {
    it('a filled honeypot is stored as SPAM through the RPC, with the generic 201 answer', async () => {
      const res = await send(enquiry([{ type: 'PRODUCT', productId: 'lg-15' }], { meta: { honeypot: 'http://x', elapsedMs: 40_000 } }));
      expect(res.status).toBe(201);
      expect(res.body.data.status).toBe('SPAM');
      expect(submitCalls()[0][1].p_intake).toMatchObject({ status: 'SPAM', spam_score: 100 });
    });

    it('a fast submit still adds 50 to spam_score and is not marked SPAM', async () => {
      const res = await send(enquiry([{ type: 'PRODUCT', productId: 'lg-15' }], { meta: { elapsedMs: 800 } }));
      expect(res.body.data.status).toBe('PENDING_REVIEW');
      expect(submitCalls()[0][1].p_intake).toMatchObject({ status: 'PENDING_REVIEW', spam_score: 50 });
    });

    it('the per-address limiter is mounted on /api/v1/ess, and the route still needs a signature and an Idempotency-Key', async () => {
      const sent = await send(enquiry([{ type: 'PRODUCT', productId: 'lg-15' }]));
      expect(sent.headers['ratelimit-limit']).toBe(String(env.RATE_LIMIT_MAX * ESS_RATE_LIMIT_FACTOR));
      const raw = JSON.stringify(enquiry([{ type: 'PRODUCT', productId: 'lg-15' }]));
      const noKey = await request(app)
        .post('/api/v1/ess/intakes')
        .set(signRequest({ keyId: KEY_ID, secret: SECRET, method: 'POST', pathWithQuery: '/api/v1/ess/intakes', body: raw }))
        .set('Content-Type', 'application/json')
        .send(raw);
      expect(noKey.status).toBe(400);
      expect((await request(app).post('/api/v1/ess/intakes').send(raw)).status).toBe(401);
    });
  });

  describe('Review focus 4: a product taken down while its enquiry is open', () => {
    it('keeps every existing line unchanged (snapshot kept) and the line can still be quoted and closed', async () => {
      const res = await send(enquiry([{ type: 'PRODUCT', productId: 'lg-15', quantity: 2 }]));
      expect(res.status).toBe(201);
      const intake = db.web_intakes[0];
      const line = db.web_intake_items[0];
      intake.status = 'APPROVED';
      line.line_status = 'QUOTE_PENDING';
      line.intake = intake;
      const snapshot = structuredClone(line);
      const { listingsService, staffListingActor } = await import('../src/services/marketplace/listings.service.js');
      const { staffScope } = await import('../src/services/marketplace/scope.js');
      await listingsService.setPublished(staffListingActor(actor), staffScope(), 'lg-15', false);
      expect(db.ess_products.find((p) => p.id === 'lg-15')!.is_published).toBe(false);
      expect(db.web_intake_items).toHaveLength(1);
      expect(db.web_intake_items[0]).toEqual(snapshot);
      const quote = await signed('post', `/api/v1/ess/admin/enquiries/${line.id}/quote`, { total: 40500 }, asActor('staff-token'));
      expect(quote.status).toBe(200);
      const close = await signed('post', `/api/v1/ess/admin/enquiries/${line.id}/close`, { result: 'SOLD' }, asActor('staff-token'));
      expect(close.status).toBe(200);
      expect(db.web_intake_items[0]).toMatchObject({ line_status: 'FULFILLED', product_id: 'lg-15', price_snapshot: snapshot.price_snapshot });
    });
  });
});
