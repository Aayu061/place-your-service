import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import app from '../src/app.js';
import { env } from '../src/config/env.js';
import { getSupabaseClient } from '../src/lib/supabase.js';
import { sealSecret } from '../src/utils/secretBox.js';
import { signRequest } from '../src/utils/integrationSignature.js';
import { integrationService } from '../src/services/integration.service.js';
import { listingsService, staffListingActor } from '../src/services/marketplace/listings.service.js';
import { LISTING_COLUMN, type ListingField } from '../src/services/marketplace/listingFields.js';
import { NotFoundError } from '../src/utils/errors.js';
import type { EssActor } from '../src/middleware/essActor.js';
import { listingDraftSchema, submitIssues, photoUrlPrefix } from '../src/validators/listing.validator.js';

vi.mock('../src/lib/supabase.js', () => ({ getSupabaseClient: vi.fn() }));

const PHOTO = `${env.SUPABASE_URL}/storage/v1/object/public/ess-product-photos/ac-1.jpg`;
const GOOD = {
  name: 'Voltas 1.5T Split', category: 'new_ac', brand: 'Voltas', modelNumber: 'V-185', warranty: '1 year', countryOfOrigin: 'India',
  price: 39000, mrp: 45000, imageUrl: PHOTO,
  starRating: '5', manufacturerName: 'Voltas Ltd', manufacturerAddress: 'Voltas House, Chinchpokli, Mumbai 400033', consumerCare: '1800-266-4545',
};

/* ================================================================== validator (no database) */
describe('F3-01 submitIssues: required fields', () => {
  it('a complete listing has no issues', () => expect(submitIssues(GOOD as any)).toEqual([]));
  it.each(['name', 'brand', 'modelNumber', 'warranty', 'countryOfOrigin'])('%s missing (or blank) is named', (field) => {
    for (const v of [undefined, null, '   ']) {
      const payload: any = { ...GOOD, [field]: v };
      expect(submitIssues(payload).map((i) => i.field)).toEqual([field]);
    }
  });
});

describe('PR9 submitIssues: legal details', () => {
  const MSG: Record<string, string> = {
    mrp: 'Enter the MRP', starRating: 'Enter the star rating', manufacturerName: 'Enter the manufacturer or importer',
    manufacturerAddress: 'Enter the manufacturer or importer address', consumerCare: 'Enter the consumer care phone or email',
  };
  it.each(Object.keys(MSG))('%s missing (or blank) is refused with the exact message', (field) => {
    for (const v of [undefined, null, '   ']) {
      if (field === 'mrp' && v === '   ') continue;
      expect(submitIssues({ ...GOOD, [field]: v } as any)).toEqual([{ field, message: MSG[field] }]);
    }
  });
  it('MRP 0 is refused; negative, non-number and above 1 crore are refused; 1 and 1 crore are fine', () => {
    expect(submitIssues({ ...GOOD, mrp: 0, price: 0, isCustomQuote: true } as any)).toEqual([{ field: 'mrp', message: 'Enter the MRP' }]);
    for (const mrp of [-5, 'abc', 10_000_001]) {
      expect(submitIssues({ ...GOOD, mrp, price: 0, isCustomQuote: true } as any).map((i) => i.field), String(mrp)).toEqual(['mrp']);
    }
    expect(submitIssues({ ...GOOD, mrp: 1, price: 1 } as any)).toEqual([]);
    expect(submitIssues({ ...GOOD, mrp: 10_000_000, price: 1000 } as any)).toEqual([]);
  });
  it('price on request still needs an MRP', () => {
    expect(submitIssues({ ...GOOD, price: 0, isCustomQuote: true } as any)).toEqual([]);
    expect(submitIssues({ ...GOOD, price: 0, isCustomQuote: true, mrp: null } as any).map((i) => i.field)).toEqual(['mrp']);
  });
  it('over-long text is refused by the draft schema (200 / 500 / 300)', () => {
    for (const [k, max] of [['manufacturerName', 200], ['manufacturerAddress', 500], ['consumerCare', 300]] as const) {
      expect(listingDraftSchema.safeParse({ [k]: 'x'.repeat(max) }).success, k).toBe(true);
      expect(listingDraftSchema.safeParse({ [k]: 'x'.repeat(max + 1) }).success, k).toBe(false);
    }
  });
  it('a draft without any of them saves (schema)', () => {
    expect(listingDraftSchema.safeParse({ name: 'Draft AC' }).success).toBe(true);
  });
});

describe('F3-02 submitIssues: money', () => {
  const fields = (p: any) => submitIssues({ ...GOOD, ...p }).map((i) => i.field);
  it('price 0 needs a custom quote', () => {
    expect(fields({ price: 0 })).toEqual(['price']);
    expect(fields({ price: 0, isCustomQuote: true })).toEqual([]);
    expect(fields({ price: undefined, isCustomQuote: true })).toEqual([]);
  });
  it('price above the MRP, negative, above 1 crore and not a number are refused', () => {
    expect(fields({ price: 50000 })).toEqual(['price']);
    expect(fields({ price: -1 })).toEqual(['price']);
    expect(fields({ price: 10_000_001, mrp: 10_000_000 })).toEqual(['price']);
    expect(fields({ price: 'abc' })).toEqual(['price']);
    expect(fields({ price: 10_000_000, mrp: 10_000_000 })).toEqual([]);
  });
  it('the draft schema also refuses the same numbers', () => {
    for (const price of [-1, 10_000_001, 'abc']) expect(listingDraftSchema.safeParse({ price }).success, String(price)).toBe(false);
    expect(listingDraftSchema.safeParse({ price: 50000, mrp: 45000 }).success).toBe(false);
  });
});

describe('F3-03 submitIssues: category', () => {
  it.each(['refurbished', 'used_ac', 'spares', 'second_hand', 'Spare_Parts'])('%s is refused', (category) => {
    expect(submitIssues({ ...GOOD, category } as any).map((i) => i.field)).toEqual(['category']);
  });
  it.each(['new_ac', 'residential', 'commercial', 'industrial'])('%s is allowed', (category) => {
    expect(submitIssues({ ...GOOD, category } as any)).toEqual([]);
  });
  it('a missing category is refused', () => expect(submitIssues({ ...GOOD, category: undefined } as any).map((i) => i.field)).toEqual(['category']));
});

describe('F3-04 submitIssues: photo', () => {
  it('another site is refused, the bucket public URL is ok', () => {
    expect(submitIssues({ ...GOOD, imageUrl: 'https://example.com/a.jpg' }).map((i) => i.field)).toEqual(['imageUrl']);
    expect(submitIssues({ ...GOOD, imageUrl: `${photoUrlPrefix()}a.jpg` })).toEqual([]);
    expect(submitIssues({ ...GOOD, imageUrl: `${env.SUPABASE_URL}/storage/v1/object/public/other-bucket/a.jpg` }).map((i) => i.field)).toEqual(['imageUrl']);
    expect(submitIssues({ ...GOOD, imageUrl: undefined }).map((i) => i.field)).toEqual(['imageUrl']);
  });

  const refused = (imageUrl: string) => submitIssues({ ...GOOD, imageUrl }).map((i) => i.field);
  it('a path that climbs out of the bucket is refused (plain, encoded, backslash)', () => {
    expect(refused(`${photoUrlPrefix()}../other-bucket/x.jpg`)).toEqual(['imageUrl']);
    expect(refused(`${photoUrlPrefix()}%2e%2e/other-bucket/x.jpg`)).toEqual(['imageUrl']);
    expect(refused(`${photoUrlPrefix()}%2E%2E/other-bucket/x.jpg`)).toEqual(['imageUrl']);
    expect(refused(`${photoUrlPrefix()}a\\..\\x.jpg`)).toEqual(['imageUrl']);
  });
  it('another origin with the same path is refused', () => {
    expect(refused('https://evil.example.com/storage/v1/object/public/ess-product-photos/a.jpg')).toEqual(['imageUrl']);
  });
  it('only jpg, jpeg, png and webp files count', () => {
    expect(refused(`${photoUrlPrefix()}a.gif`)).toEqual(['imageUrl']);
    expect(refused(`${photoUrlPrefix()}a.svg`)).toEqual(['imageUrl']);
    expect(refused(`${photoUrlPrefix()}a`)).toEqual(['imageUrl']);
  });
  it('a query or a fragment is refused', () => {
    expect(refused(`${photoUrlPrefix()}a.jpg?x=1`)).toEqual(['imageUrl']);
    expect(refused(`${photoUrlPrefix()}a.jpg#top`)).toEqual(['imageUrl']);
  });
  it('a normal bucket file is accepted (.webp, .JPG, .jpeg, .png, dated folder)', () => {
    for (const name of ['a.webp', 'b.JPG', 'c.jpeg', 'd.PNG', '2026-12-10/0a1b2c3d-0000-4000-8000-000000000001.webp']) {
      expect(submitIssues({ ...GOOD, imageUrl: `${photoUrlPrefix()}${name}` })).toEqual([]);
    }
  });
});

describe('Review Focus 2: listingDraftSchema is strict', () => {
  it.each([
    ['isPublished', true], ['sellerId', 'x'], ['displayOrder', 1], ['id', 'abc-def'], ['stock', 5], ['foo', 'bar'], ['in_stock', true],
  ])('refuses %s', (key, value) => {
    expect(listingDraftSchema.safeParse({ name: 'Valid name', [key]: value }).success).toBe(false);
  });
  it('accepts an empty draft and each approval field', () => {
    expect(listingDraftSchema.safeParse({}).success).toBe(true);
    expect(listingDraftSchema.safeParse({ ...GOOD, keyFeatures: ['Inverter'], description: 'Text', isCustomQuote: false }).success).toBe(true);
  });
  it('blank text becomes null; text is kept as typed (trimmed only)', () => {
    expect(listingDraftSchema.parse({ brand: '  ' }).brand).toBeNull();
    expect(listingDraftSchema.parse({ name: '  <b>Hi</b> AC ' }).name).toBe('<b>Hi</b> AC');
  });
});

/* ================================================================== API (fake database) */
const KEY_ID = 'essweb_00aa11bb22cc';
const SECRET = 'listing-test-secret-0123456789abcdef';
const ALL_SCOPES = ['catalog:read', 'intake:write', 'track:read', 'products:read', 'content:read', 'areas:read', 'admin:access'];
const BASE = '/api/v1/ess/admin';

type Row = Record<string, any>;
let db: Record<string, Row[]>;
let stampN: number;
let productUpdates: number;
let rpcLog: Array<[string, any]>;
let rpcForced: Record<string, { code: string; message: string } | undefined>;

const ESS_ID = randomUUID();
const OUT1_ID = randomUUID();
const stamp = () => `2026-12-10T10:00:00.${String(++stampN).padStart(6, '0')}+00:00`;
const FINISHED = ['APPROVED', 'REJECTED', 'WITHDRAWN'];
const OPEN = ['DRAFT', 'SUBMITTED'];

function query(table: string) {
  const filters: Array<(r: Row) => boolean> = [];
  const orders: Array<[string, boolean]> = [];
  let op: 'select' | 'insert' | 'update' | 'delete' = 'select';
  let payload: any = null;
  let cols = '*';
  let max = Infinity;
  let offset = 0;
  const rows = () => (db[table] ??= []);
  // Like PostgREST, return only the requested columns (plain comma-separated lists) so a missing column fails a test.
  const project = (rs: Row[]) => {
    if (!['ess_products', 'ess_product_revisions'].includes(table) || cols === '*' || cols.includes('(')) return rs;
    const names = cols.split(',').map((c) => c.trim());
    return rs.map((r) => Object.fromEntries(names.map((n) => [n, r[n]])));
  };
  const run = async () => {
    if (op === 'insert') {
      const items = Array.isArray(payload) ? payload : [payload];
      const out: Row[] = [];
      for (const it of items) {
        if (table === 'ess_product_revisions') {
          if (rows().some((r) => r.product_id === it.product_id && OPEN.includes(r.status))) {
            return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "uq_revisions_one_open"' } };
          }
          const row = {
            id: randomUUID(), status: 'DRAFT', before: null, base_updated_at: null, author_kind: 'STAFF', submitted_at: null, submitted_by: null,
            reviewed_at: null, reviewed_by: null, review_reason: null, created_at: stamp(), updated_at: stamp(), ...it,
          };
          rows().push(row);
          out.push(row);
        } else {
          const row = { id: `${table}-${rows().length + 1}`, ...it };
          rows().push(row);
          out.push(row);
        }
      }
      return { data: project(structuredClone(out)), error: null };
    }
    let matched = rows().filter((r) => filters.every((f) => f(r)));
    if (op === 'update') {
      if (table === 'ess_product_revisions' && matched.some((r) => FINISHED.includes(r.status))) {
        return { data: null, error: { code: '23514', message: `ess_product_revisions: a ${matched.find((r) => FINISHED.includes(r.status))!.status} revision cannot be changed or deleted` } };
      }
      if (table === 'ess_products') productUpdates += matched.length;
      for (const r of matched) {
        Object.assign(r, payload);
        if (table === 'ess_product_revisions' || table === 'ess_products') r.updated_at = stamp();
      }
      return { data: project(structuredClone(matched)), error: null };
    }
    for (const [col, asc] of [...orders].reverse()) {
      matched = [...matched].sort((a, b) => (a[col] === b[col] ? 0 : (a[col] < b[col] ? -1 : 1) * (asc ? 1 : -1)));
    }
    let out = project(structuredClone(matched.slice(offset, offset + max)));
    if (table === 'ess_products' && cols.includes('seller:')) {
      out = out.map((r) => ({ ...r, seller: structuredClone(db.sellers.find((s) => s.id === r.seller_id) ?? null) }));
    }
    return { data: out, error: null };
  };
  const b: any = {
    select: (c?: string) => ((cols = c ?? '*'), b),
    insert: (p: any) => ((op = 'insert'), (payload = p), b),
    update: (p: any) => ((op = 'update'), (payload = p), b),
    delete: () => ((op = 'delete'), b),
    eq: (c: string, v: any) => (filters.push((r) => r[c] === v), b),
    neq: (c: string, v: any) => (filters.push((r) => r[c] !== v), b),
    in: (c: string, vs: any[]) => (filters.push((r) => vs.includes(r[c])), b),
    is: (c: string, v: any) => (filters.push((r) => (r[c] ?? null) === v), b),
    gte: () => b,
    or: () => b,
    order: (c: string, o?: { ascending?: boolean }) => (orders.push([c, o?.ascending !== false]), b),
    limit: (n: number) => ((max = n), b),
    range: (from: number, to: number) => ((offset = from), (max = to - from + 1), b),
    maybeSingle: async () => {
      const r = await run();
      return { data: Array.isArray(r.data) ? r.data[0] ?? null : r.data, error: r.error };
    },
    single: async () => b.maybeSingle(),
    then: (res: any, rej: any) => run().then(res, rej),
  };
  return b;
}

const perr = (code: string, msg: string) => ({ data: null, error: { code: 'P0001', message: `${code}: ${msg}` } });

/** Stand-in for public.approve_ess_product_revision / reject_ess_product_revision: same checks, same order, same code prefixes. */
function rpc(name: string, a: any) {
  rpcLog.push([name, a]);
  const forced = rpcForced[name];
  if (forced) return { data: null, error: forced };
  const rev = db.ess_product_revisions.find((r) => r.id === a.p_revision);
  if (!rev) return perr('REVISION_NOT_FOUND', 'does not exist');
  if (rev.status !== 'SUBMITTED') return perr('NOT_SUBMITTED', `revision is ${rev.status}`);
  if (rev.updated_at !== a.p_expected_updated_at) return perr('STALE_REVISION', 'changed since it was loaded');
  if (name === 'reject_ess_product_revision') {
    if (!a.p_reason || !String(a.p_reason).trim()) return perr('REASON_REQUIRED', 'a rejection needs a reason');
    Object.assign(rev, { status: 'REJECTED', review_reason: String(a.p_reason).trim(), reviewed_by: a.p_actor, reviewed_at: stamp(), updated_at: stamp() });
    return { data: null, error: null };
  }
  const seller = db.sellers.find((s) => s.id === rev.seller_id);
  if (seller?.status !== 'ACTIVE') return perr('SELLER_NOT_ACTIVE', `the seller is ${seller?.status ?? 'missing'}`);
  let live = db.ess_products.find((p) => p.id === rev.product_id);
  let before: Row = {};
  if (rev.kind === 'NEW') {
    if (live) return perr('PRODUCT_EXISTS', 'already exists');
    live = { id: rev.product_id, seller_id: rev.seller_id, is_published: true, stock: 0, in_stock: false, display_order: 100, price: 0, updated_at: stamp() };
    db.ess_products.push(live);
  } else {
    if (!live) return perr('PRODUCT_MISSING', 'does not exist');
    if (live.seller_id !== rev.seller_id) return perr('SELLER_MISMATCH', 'another seller');
    if (live.updated_at !== rev.base_updated_at) return perr('LIVE_CHANGED', 'changed after the draft');
    for (const k of Object.keys(rev.payload)) before[k] = live[LISTING_COLUMN[k as ListingField]] ?? null;
  }
  for (const [k, v] of Object.entries(rev.payload)) live[LISTING_COLUMN[k as ListingField]] = v;
  if ('price' in rev.payload) live.price_display = `₹${Number(rev.payload.price).toLocaleString('en-IN')}`;
  live.updated_at = stamp();
  Object.assign(rev, { status: 'APPROVED', before, reviewed_by: a.p_actor, reviewed_at: stamp(), updated_at: stamp() });
  return { data: { productId: rev.product_id, kind: rev.kind }, error: null };
}

const ESS_ROW = {
  id: ESS_ID, seller_code: 'ESS', legal_name: 'Extreme Sales & Services', trade_name: 'Extreme Sales & Services', gstin: '27ANTPP9778J1ZO',
  address: 'Chembur, Mumbai', phone: '+91 7977805245', email: 'extremess0121@gmail.com', grievance_officer_name: null,
  grievance_officer_email: 'extremess0121@gmail.com', grievance_officer_phone: null, return_policy: null, is_first_party: true, status: 'ACTIVE',
};
const OUT1_ROW = {
  id: OUT1_ID, seller_code: 'OUT1', legal_name: 'Outside Dealer Pvt Ltd', trade_name: 'Outside Dealer', gstin: '27AAAAA0000A1Z5', address: 'Thane',
  phone: '+91 9000000001', email: 'dealer@example.com', grievance_officer_name: 'G Officer', grievance_officer_email: 'g@example.com',
  grievance_officer_phone: null, return_policy: '7 days', is_first_party: false, status: 'ACTIVE',
};
const liveProduct = (over: Row = {}): Row => ({
  id: 'voltas-15-aaaaaa', seller_id: ESS_ID, name: 'Voltas 1.5T', category: 'new_ac', brand: 'Voltas', model_number: 'V1', tonnage: '1.5', star_rating: '5',
  price: 40000, mrp: 48000, is_custom_quote: false, description: 'Good AC', cooling_capacity: null, power_consumption: null, refrigerant: null,
  noise_level: null, dimensions: null, key_features: ['Inverter'], image_url: PHOTO, warranty: '1 year', country_of_origin: 'India', manufacturer_name: 'Voltas Ltd', manufacturer_address: 'Voltas House, Mumbai', consumer_care: '1800-266-4545', space_type: null,
  ideal_for: null, stock: 5, in_stock: true, is_published: true, display_order: 10, price_display: '₹40,000', updated_at: '2026-12-01T00:00:00.123456+00:00', ...over,
});

function installDb() {
  stampN = 0;
  productUpdates = 0;
  rpcLog = [];
  rpcForced = {};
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
    sellers: [{ ...ESS_ROW }, { ...OUT1_ROW }],
    ess_products: [],
    ess_product_revisions: [],
    profiles: [
      { id: 'admin-user', full_name: 'Owner', email: 'owner@ess.test' },
      { id: 'ess-staff-user', full_name: 'Shop Staff', email: 'shop@ess.test' },
      { id: 'nobody-user', full_name: 'Nobody', email: 'nobody@ess.test' },
    ],
    staff: [{ id: 'staff-1', profile_id: 'admin-user', role: 'ADMIN', is_active: true }],
    app_role_grants: [{ id: 'g1', profile_id: 'ess-staff-user', role: 'ESS_STAFF', revoked_at: null }],
  };
  const tokens: Record<string, string> = { 'admin-token': 'admin-user', 'staff-token': 'ess-staff-user', 'nobody-token': 'nobody-user' };
  vi.mocked(getSupabaseClient).mockReturnValue({
    storage: { from: () => ({ info: async () => ({ data: { contentType: 'image/jpeg', size: 200_000 }, error: null }) }) },
    from: (t: string) => query(t),
    rpc: async (name: string, args: any) =>
      name === 'approve_ess_product_revision' || name === 'reject_ess_product_revision' ? rpc(name, args) : { data: null, error: null },
    auth: {
      getUser: async (token: string) =>
        tokens[token]
          ? { data: { user: { id: tokens[token], email: `${tokens[token]}@x` } }, error: null }
          : { data: { user: null }, error: { message: 'bad token' } },
    },
  } as any);
}

type Verb = 'get' | 'post' | 'put' | 'patch' | 'delete';
function signed(method: Verb, path: string, token: string | null, body?: unknown, extra: Record<string, string> = {}) {
  const raw = body === undefined ? '' : JSON.stringify(body);
  const headers = signRequest({ keyId: KEY_ID, secret: SECRET, method: method.toUpperCase(), pathWithQuery: path, body: raw });
  let r = (request(app) as any)[method](path).set(headers).set(extra);
  if (token) r = r.set('X-PYS-Actor-Token', token);
  if (body !== undefined) r = r.set('Content-Type', 'application/json').send(raw);
  return r;
}
const asAdmin = (m: Verb, p: string, b?: unknown) => signed(m, `${BASE}${p}`, 'admin-token', b);
const asStaff = (m: Verb, p: string, b?: unknown) => signed(m, `${BASE}${p}`, 'staff-token', b);
const publicGet = (p: string) => signed('get', `/api/v1/ess${p}`, null);
const actions = (action: string) => db.activity_logs.filter((l) => l.action === action);
const revision = (id: string) => db.ess_product_revisions.find((r) => r.id === id)!;
const product = (id: string) => db.ess_products.find((p) => p.id === id)!;

/** A new draft by staff for a seller, submitted. Returns the revision as the API shows it. */
async function submittedNew(sellerId = OUT1_ID, payload: Row = GOOD) {
  const created = await asStaff('post', '/listings', { sellerId, payload });
  expect(created.status).toBe(201);
  const sub = await asStaff('post', `/listings/${created.body.data.id}/submit`);
  expect(sub.status).toBe(200);
  return sub.body.data;
}
/** A live ESS product with a submitted price change. */
async function submittedChange(payload: Row = { price: 36000 }) {
  db.ess_products.push(liveProduct());
  const created = await asStaff('post', '/products/voltas-15-aaaaaa/revisions', { payload });
  expect(created.status).toBe(201);
  const sub = await asStaff('post', `/listings/${created.body.data.id}/submit`);
  expect(sub.status).toBe(200);
  return sub.body.data;
}

const original = process.env.MARKETPLACE_ENABLED;
beforeEach(() => {
  installDb();
  integrationService.clearCache();
  process.env.MARKETPLACE_ENABLED = 'true';
});
afterEach(() => {
  vi.restoreAllMocks();
  if (original === undefined) delete process.env.MARKETPLACE_ENABLED;
  else process.env.MARKETPLACE_ENABLED = original;
});

describe('F3 listing routes', () => {
  const enquiryFor = (productId: string) =>
    signed('post', '/api/v1/ess/intakes', null, {
      kind: 'PRODUCT_ENQUIRY', externalReferenceId: `ext-${productId}`, contact: { name: 'Priya Shah', phone: '+91 98200 11122' },
      consent: { privacy: true }, items: [{ type: 'PRODUCT', productId }],
    }, { 'Idempotency-Key': `idem-${productId}-abcdefgh` });

  it('F3-06 a new draft (and a submitted one) is absent from the public list, page and basket check', async () => {
    const created = await asStaff('post', '/listings', { sellerId: OUT1_ID, payload: GOOD });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ kind: 'NEW', status: 'DRAFT', sellerId: OUT1_ID, sellerName: 'Outside Dealer', createdBy: 'ess-staff-user', createdByName: 'Shop Staff', before: null, live: null });
    const productId = created.body.data.productId;
    expect(productId).toMatch(/^voltas-1-5t-split-[0-9a-f]{6}$/);
    for (const stage of ['draft', 'submitted']) {
      if (stage === 'submitted') expect((await asStaff('post', `/listings/${created.body.data.id}/submit`)).status).toBe(200);
      expect(db.ess_products).toHaveLength(0);
      expect((await publicGet('/products')).body.data.products).toEqual([]);
      expect((await publicGet(`/products/${productId}`)).status).toBe(404);
      const basket = await enquiryFor(productId);
      expect(basket.status).toBe(422);
      expect(basket.body.error.details).toEqual([expect.objectContaining({ message: 'This AC is no longer available' })]);
    }
    expect(db.web_intakes).toHaveLength(0);
  });

  it('F3-07 approve NEW: the product is listed with the right seller; activity and view say who and when', async () => {
    const sub = await submittedNew();
    const ok = await asAdmin('post', `/listings/${sub.id}/approve`, { expectedUpdatedAt: sub.updatedAt });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ status: 'APPROVED', reviewedBy: 'admin-user', reviewedByName: 'Owner' });
    expect(ok.body.data.live).toMatchObject({ name: 'Voltas 1.5T Split', price: 39000, stock: 0, isPublished: true });
    expect(product(sub.productId)).toMatchObject({ seller_id: OUT1_ID, name: 'Voltas 1.5T Split', price: 39000 });
    const list = (await publicGet('/products')).body.data.products;
    expect(list.map((p: any) => p.id)).toEqual([sub.productId]);
    expect(list[0].seller).toMatchObject({ code: 'OUT1', isFirstParty: false });
    expect(rpcLog).toEqual([['approve_ess_product_revision', { p_revision: sub.id, p_actor: 'admin-user', p_expected_updated_at: sub.updatedAt }]]);
    for (const [action, n] of [['ESS_LISTING_DRAFTED', 1], ['ESS_LISTING_SUBMITTED', 1], ['ESS_LISTING_APPROVED', 1]] as const) expect(actions(action), action).toHaveLength(n);
    expect(actions('ESS_LISTING_APPROVED')[0]).toMatchObject({ entity_type: 'ESS_PRODUCT', actor_profile_id: 'admin-user', details: { productId: sub.productId, revisionId: sub.id } });
  });

  it('PR9 approval passes the 3 legal keys through; the public and admin DTOs carry them', async () => {
    const sub = await submittedNew();
    expect(sub.payload).toMatchObject({ manufacturerName: 'Voltas Ltd', manufacturerAddress: GOOD.manufacturerAddress, consumerCare: '1800-266-4545' });
    expect((await asAdmin('post', `/listings/${sub.id}/approve`, { expectedUpdatedAt: sub.updatedAt })).status).toBe(200);
    expect(product(sub.productId)).toMatchObject({ manufacturer_name: 'Voltas Ltd', manufacturer_address: GOOD.manufacturerAddress, consumer_care: '1800-266-4545' });
    const legal = { manufacturerName: 'Voltas Ltd', manufacturerAddress: GOOD.manufacturerAddress, consumerCare: '1800-266-4545' };
    expect((await publicGet(`/products/${sub.productId}`)).body.data).toMatchObject(legal);
    expect((await publicGet('/products')).body.data.products[0]).toMatchObject(legal);
    const admin = (await asStaff('get', '/products')).body.data.products.find((p: any) => p.id === sub.productId);
    expect(admin).toMatchObject(legal);
  });

  it('PR9 a product without the new columns (old row) is null in both DTOs', async () => {
    const row = liveProduct();
    delete (row as any).manufacturer_name; delete (row as any).manufacturer_address; delete (row as any).consumer_care;
    db.ess_products.push(row);
    expect((await publicGet('/products/voltas-15-aaaaaa')).body.data).toMatchObject({ manufacturerName: null, manufacturerAddress: null, consumerCare: null });
    expect((await asStaff('get', '/products')).body.data.products[0]).toMatchObject({ manufacturerName: null, manufacturerAddress: null, consumerCare: null });
  });

  it('PR9 submit of a new listing without the legal fields is 422 naming them; a draft saves', async () => {
    const { manufacturerName, manufacturerAddress, consumerCare, starRating, mrp, ...rest } = GOOD;
    const created = await asStaff('post', '/listings', { sellerId: OUT1_ID, payload: rest });
    expect(created.status).toBe(201);
    const res = await asStaff('post', `/listings/${created.body.data.id}/submit`);
    expect(res.status).toBe(422);
    expect(res.body.error.details).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: 'mrp', message: 'Enter the MRP' }),
      expect.objectContaining({ field: 'starRating', message: 'Enter the star rating' }),
      expect.objectContaining({ field: 'manufacturerName', message: 'Enter the manufacturer or importer' }),
      expect.objectContaining({ field: 'manufacturerAddress', message: 'Enter the manufacturer or importer address' }),
      expect.objectContaining({ field: 'consumerCare', message: 'Enter the consumer care phone or email' }),
    ]));
  });

  it('PR9 an over-long manufacturer name is 422 on save', async () => {
    const res = await asStaff('post', '/listings', { sellerId: OUT1_ID, payload: { name: 'Draft AC', manufacturerName: 'x'.repeat(201) } });
    expect(res.status).toBe(422);
  });

  it('F3-08 a pending change keeps the old price public; after approve, the new one', async () => {
    const sub = await submittedChange({ price: 36000 });
    expect(sub).toMatchObject({ kind: 'CHANGE', status: 'SUBMITTED', before: { price: 40000 }, payload: { price: 36000 }, live: { price: 40000 } });
    expect(sub.baseUpdatedAt).toBe('2026-12-01T00:00:00.123456+00:00');
    expect((await publicGet('/products/voltas-15-aaaaaa')).body.data.price).toBe(40000);
    expect((await asAdmin('post', `/listings/${sub.id}/approve`, { expectedUpdatedAt: sub.updatedAt })).status).toBe(200);
    expect((await publicGet('/products/voltas-15-aaaaaa')).body.data.price).toBe(36000);
    expect(revision(sub.id).before).toEqual({ price: 40000 });
  });

  it('PR9 M-1 pinned: a price-only CHANGE on a legacy live product with no legal details CAN be submitted (a CHANGE is judged only on the fields it touches)', async () => {
    db.ess_products.push(liveProduct({ manufacturer_name: null, manufacturer_address: null, consumer_care: null }));
    const created = await asStaff('post', '/products/voltas-15-aaaaaa/revisions', { payload: { price: 36000 } });
    expect(created.status).toBe(201);
    const sub = await asStaff('post', `/listings/${created.body.data.id}/submit`);
    expect(sub.status).toBe(200);
    expect(sub.body.data).toMatchObject({ kind: 'CHANGE', status: 'SUBMITTED', payload: { price: 36000 } });
    // touching the MRP does judge the MRP (still valid here), but never the untouched legal fields
    expect(product('voltas-15-aaaaaa')).toMatchObject({ manufacturer_name: null, manufacturer_address: null, consumer_care: null });
  });

  it('F3-09 reject: live unchanged, reason stored, a new draft is allowed', async () => {
    const sub = await submittedChange({ price: 36000 });
    const live = structuredClone(product('voltas-15-aaaaaa'));
    const res = await asAdmin('post', `/listings/${sub.id}/reject`, { reason: ' Price too low ', expectedUpdatedAt: sub.updatedAt });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'REJECTED', reviewReason: 'Price too low', reviewedBy: 'admin-user' });
    expect(product('voltas-15-aaaaaa')).toEqual(live);
    expect(actions('ESS_LISTING_REJECTED')).toHaveLength(1);
    expect((await asStaff('post', '/products/voltas-15-aaaaaa/revisions', { payload: { price: 38000 } })).status).toBe(201);
    // a reason is required
    const sub2 = (await asStaff('post', `/listings/${(await asStaff('get', '/products/voltas-15-aaaaaa/history')).body.data.revisions[0].id}/submit`)).body.data;
    expect((await asAdmin('post', `/listings/${sub2.id}/reject`, { reason: '  ', expectedUpdatedAt: sub2.updatedAt })).status).toBe(422);
  });

  it('F3-10 a second open draft is 409; editing a submitted listing is 409; withdraw then a new draft works', async () => {
    db.ess_products.push(liveProduct());
    const first = await asStaff('post', '/products/voltas-15-aaaaaa/revisions', { payload: { price: 36000 } });
    expect(first.status).toBe(201);
    const second = await asStaff('post', '/products/voltas-15-aaaaaa/revisions', { payload: { price: 35000 } });
    expect(second.status).toBe(409);
    expect(second.body.error.message).toBe('This product already has an open draft');

    const sub = await asStaff('post', `/listings/${first.body.data.id}/submit`);
    const edit = await asStaff('patch', `/listings/${first.body.data.id}`, { payload: { price: 34000 }, expectedUpdatedAt: sub.body.data.updatedAt });
    expect(edit.status).toBe(409);
    expect(revision(first.body.data.id).payload).toEqual({ price: 36000 });

    const wd = await asStaff('post', `/listings/${first.body.data.id}/withdraw`);
    expect(wd.status).toBe(200);
    expect(wd.body.data.status).toBe('WITHDRAWN');
    expect((await asStaff('post', `/listings/${first.body.data.id}/withdraw`)).status).toBe(409);
    expect((await asStaff('post', '/products/voltas-15-aaaaaa/revisions', { payload: { price: 35000 } })).status).toBe(201);
    expect(actions('ESS_LISTING_WITHDRAWN')).toHaveLength(1);
  });

  it('a draft is edited in place (payload replaced) with the updatedAt it was loaded with; a stale one is 409', async () => {
    const created = await asStaff('post', '/listings', { sellerId: OUT1_ID, payload: { name: 'Draft AC' } });
    const edited = await asStaff('patch', `/listings/${created.body.data.id}`, { payload: GOOD, expectedUpdatedAt: created.body.data.updatedAt });
    expect(edited.status).toBe(200);
    expect(edited.body.data.payload).toEqual(GOOD);
    expect(edited.body.data.updatedAt).not.toBe(created.body.data.updatedAt);
    const stale = await asStaff('patch', `/listings/${created.body.data.id}`, { payload: { name: 'Other AC' }, expectedUpdatedAt: created.body.data.updatedAt });
    expect(stale.status).toBe(409);
    expect(revision(created.body.data.id).payload).toEqual(GOOD);
  });

  it('submit refuses an incomplete listing with the fields named (422); a change is judged on what it changes', async () => {
    const created = await asStaff('post', '/listings', { sellerId: OUT1_ID, payload: { name: 'Draft AC', price: 100, imageUrl: 'https://example.com/a.jpg' } });
    const res = await asStaff('post', `/listings/${created.body.data.id}/submit`);
    expect(res.status).toBe(422);
    expect(res.body.error.details.map((d: any) => d.field).sort()).toEqual(['brand', 'category', 'consumerCare', 'countryOfOrigin', 'imageUrl', 'manufacturerAddress', 'manufacturerName', 'modelNumber', 'mrp', 'starRating', 'warranty']);
    expect(revision(created.body.data.id).status).toBe('DRAFT');

    // a legacy live product with an outside photo and no brand: a price-only change still goes for review
    db.ess_products.push(liveProduct({ id: 'legacy-1', image_url: 'https://example.com/old.jpg', brand: null }));
    const ch = await asStaff('post', '/products/legacy-1/revisions', { payload: { price: 39000 } });
    expect((await asStaff('post', `/listings/${ch.body.data.id}/submit`)).status).toBe(200);
  });

  it('F3-11 a second approve is 409 "not waiting for review"', async () => {
    const sub = await submittedNew();
    expect((await asAdmin('post', `/listings/${sub.id}/approve`, { expectedUpdatedAt: sub.updatedAt })).status).toBe(200);
    const again = await asAdmin('post', `/listings/${sub.id}/approve`, { expectedUpdatedAt: sub.updatedAt });
    expect(again.status).toBe(409);
    expect(again.body.error.message).toBe('This listing is not waiting for review');
    expect(db.ess_products).toHaveLength(1);
  });

  it('F3-12 LIVE_CHANGED is 409 with the "review it again" message', async () => {
    const sub = await submittedChange({ price: 36000 });
    product('voltas-15-aaaaaa').updated_at = '2026-12-09T00:00:00.000001+00:00'; // someone changed the product outside this flow
    const res = await asAdmin('post', `/listings/${sub.id}/approve`, { expectedUpdatedAt: sub.updatedAt });
    expect(res.status).toBe(409);
    expect(res.body.error.message).toBe('The live product changed since this draft was made, review it again');
    expect(product('voltas-15-aaaaaa').price).toBe(40000);
  });

  it('F3-13 SELLER_NOT_ACTIVE is 409', async () => {
    const sub = await submittedNew();
    db.sellers.find((s) => s.id === OUT1_ID)!.status = 'SUSPENDED';
    const res = await asAdmin('post', `/listings/${sub.id}/approve`, { expectedUpdatedAt: sub.updatedAt });
    expect(res.status).toBe(409);
    expect(res.body.error.message).toBe('This seller is not active');
    expect(db.ess_products).toHaveLength(0);
  });

  it('F3-14 stock and take-down apply at once (one product update, no revision); put-back needs no approval', async () => {
    db.ess_products.push(liveProduct());
    const updatesBefore = productUpdates;
    const stock = await asStaff('put', '/products/voltas-15-aaaaaa/stock', { stock: 0 });
    expect(stock.status).toBe(200);
    expect(productUpdates - updatesBefore).toBe(1);
    expect(stock.body.data).toMatchObject({ productId: 'voltas-15-aaaaaa', stock: 0, inStock: false, isPublished: true });
    expect(product('voltas-15-aaaaaa')).toMatchObject({ stock: 0, in_stock: false });
    const five = await asStaff('put', '/products/voltas-15-aaaaaa/stock', { stock: 5 });
    expect(five.body.data).toMatchObject({ stock: 5, inStock: true });
    expect((await asStaff('put', '/products/voltas-15-aaaaaa/stock', { stock: 0 })).body.data.inStock).toBe(false);
    expect(productUpdates - updatesBefore).toBe(3);
    expect((await publicGet('/products/voltas-15-aaaaaa')).body.data.inStock).toBe(false);

    const down = await asStaff('post', '/products/voltas-15-aaaaaa/take-down');
    expect(down.status).toBe(200);
    expect(productUpdates - updatesBefore).toBe(4);
    expect(product('voltas-15-aaaaaa').is_published).toBe(false);
    expect((await publicGet('/products/voltas-15-aaaaaa')).status).toBe(404);

    expect((await asStaff('post', '/products/voltas-15-aaaaaa/put-back')).status).toBe(200);
    expect(product('voltas-15-aaaaaa').is_published).toBe(true);
    expect((await publicGet('/products/voltas-15-aaaaaa')).status).toBe(200);
    expect(db.ess_product_revisions).toHaveLength(0);
    expect(actions('ESS_PRODUCT_STOCK_SET')[0]).toMatchObject({ entity_type: 'ESS_PRODUCT', details: expect.objectContaining({ productId: 'voltas-15-aaaaaa' }) });
    expect(actions('ESS_PRODUCT_TAKEN_DOWN')).toHaveLength(1);
    expect(actions('ESS_PRODUCT_PUT_BACK')).toHaveLength(1);
  });

  it('R2.2 a staff take-down records STAFF and the answer says so; put-back clears it (staff may put back a seller take-down)', async () => {
    db.ess_products.push(liveProduct({ seller_id: OUT1_ID }));
    const down = await asStaff('post', '/products/voltas-15-aaaaaa/take-down');
    expect(down.body.data).toMatchObject({ isPublished: false, takenDownBy: 'STAFF' });
    expect(product('voltas-15-aaaaaa').taken_down_by_kind).toBe('STAFF');
    const up = await asStaff('post', '/products/voltas-15-aaaaaa/put-back');
    expect(up.body.data).toMatchObject({ isPublished: true, takenDownBy: null });
    Object.assign(product('voltas-15-aaaaaa'), { is_published: false, taken_down_by_kind: 'SELLER' });
    expect((await asStaff('post', '/products/voltas-15-aaaaaa/put-back')).status).toBe(200);
    expect(product('voltas-15-aaaaaa')).toMatchObject({ is_published: true, taken_down_by_kind: null });
  });

  it('R2.2 the admin routes cannot edit, send or withdraw a seller\'s draft (409), but ESS Admin can approve or reject it', async () => {
    db.ess_products.push(liveProduct({ seller_id: OUT1_ID }));
    const TEXT = 'This draft belongs to the seller. Approve or reject it.';
    const sellerDraft = (status: string): Row => ({
      id: randomUUID(), product_id: 'voltas-15-aaaaaa', seller_id: OUT1_ID, kind: 'CHANGE', payload: { price: 36000 }, status,
      base_updated_at: '2026-12-01T00:00:00.123456+00:00', before: null, author_kind: 'SELLER', created_by: 'seller-person',
      submitted_at: null, submitted_by: null, reviewed_at: null, reviewed_by: null, review_reason: null, created_at: stamp(), updated_at: stamp(),
    });
    const draft = sellerDraft('DRAFT');
    db.ess_product_revisions.push(draft);
    const before = structuredClone(draft);
    for (const res of [
      await asStaff('patch', `/listings/${draft.id}`, { payload: { price: 1 }, expectedUpdatedAt: draft.updated_at }),
      await asStaff('post', `/listings/${draft.id}/submit`),
      await asStaff('post', `/listings/${draft.id}/withdraw`),
      await asStaff('post', '/products/voltas-15-aaaaaa/revisions', { payload: { price: 30000 } }),
    ]) {
      expect(res.status).toBe(409);
      expect(res.body.error.message).toBe(TEXT);
    }
    expect(revision(draft.id)).toEqual(before);
    expect(db.ess_product_revisions).toHaveLength(1);

    draft.status = 'SUBMITTED';
    const approved = await asAdmin('post', `/listings/${draft.id}/approve`, { expectedUpdatedAt: draft.updated_at });
    expect(approved.status).toBe(200);
    expect(approved.body.data).toMatchObject({ status: 'APPROVED', authorKind: 'SELLER' });
    const second = sellerDraft('SUBMITTED');
    second.base_updated_at = product('voltas-15-aaaaaa').updated_at;
    db.ess_product_revisions.push(second);
    const rejected = await asAdmin('post', `/listings/${second.id}/reject`, { reason: 'Wrong price', expectedUpdatedAt: second.updated_at });
    expect(rejected.status).toBe(200);
    expect(rejected.body.data).toMatchObject({ status: 'REJECTED', reviewReason: 'Wrong price' });
  });

  it('stock must be a whole number from 0 to 100000, and nothing else is accepted in the body', async () => {
    db.ess_products.push(liveProduct());
    for (const body of [{ stock: -1 }, { stock: 1.5 }, { stock: 100001 }, { stock: '3' }, {}, { stock: 1, isPublished: false }]) {
      expect((await asStaff('put', '/products/voltas-15-aaaaaa/stock', body)).status, JSON.stringify(body)).toBe(422);
    }
    expect(productUpdates).toBe(0);
  });

  it('F3-15 staff approve is 403; PATCH and POST /products are gone (404)', async () => {
    const sub = await submittedNew();
    expect((await asStaff('post', `/listings/${sub.id}/approve`, { expectedUpdatedAt: sub.updatedAt })).status).toBe(403);
    expect((await asStaff('post', `/listings/${sub.id}/reject`, { reason: 'No', expectedUpdatedAt: sub.updatedAt })).status).toBe(403);
    expect(revision(sub.id).status).toBe('SUBMITTED');
    db.ess_products.push(liveProduct());
    expect((await asStaff('patch', '/products/voltas-15-aaaaaa', { price: 1 })).status).toBe(404);
    expect((await asStaff('post', '/products', { name: 'Voltas 1T', price: 1 })).status).toBe(404);
    expect(product('voltas-15-aaaaaa').price).toBe(40000);
  });

  it('Review Focus 1: approving a listing that changed after it was opened is 409 "review it again"', async () => {
    const sub = await submittedNew();
    // the author changes the listing after the admin opened it (updated_at moves on)
    revision(sub.id).updated_at = stamp();
    const res = await asAdmin('post', `/listings/${sub.id}/approve`, { expectedUpdatedAt: sub.updatedAt });
    expect(res.status).toBe(409);
    expect(res.body.error.message).toBe('This listing changed, review it again');
    expect(db.ess_products).toHaveLength(0);
    const rej = await asAdmin('post', `/listings/${sub.id}/reject`, { reason: 'x', expectedUpdatedAt: sub.updatedAt });
    expect(rej.status).toBe(409);
    expect(revision(sub.id).status).toBe('SUBMITTED');
  });

  it('approve and reject need expectedUpdatedAt in an ISO-like form, passed to the database exactly as sent', async () => {
    const sub = await submittedNew();
    expect((await asAdmin('post', `/listings/${sub.id}/approve`, {})).status).toBe(422);
    expect((await asAdmin('post', `/listings/${sub.id}/approve`, { expectedUpdatedAt: 'yesterday' })).status).toBe(422);
    expect(rpcLog).toHaveLength(0);
    expect(sub.updatedAt).toMatch(/\.\d{6}\+00:00$/); // microseconds survive the round trip through the API
    expect((await asAdmin('post', `/listings/${sub.id}/approve`, { expectedUpdatedAt: sub.updatedAt })).status).toBe(200);
    expect(rpcLog[0][1].p_expected_updated_at).toBe(sub.updatedAt);
  });

  it('Review Focus 2: a payload with isPublished, sellerId, displayOrder, id, stock or an unknown key is 422 and writes nothing', async () => {
    db.ess_products.push(liveProduct());
    for (const [key, value] of [['isPublished', true], ['sellerId', ESS_ID], ['displayOrder', 1], ['id', 'x-1'], ['stock', 9], ['foo', 1]] as const) {
      const bad = { ...GOOD, [key]: value };
      expect((await asStaff('post', '/listings', { sellerId: OUT1_ID, payload: bad })).status, key).toBe(422);
      expect((await asStaff('post', '/products/voltas-15-aaaaaa/revisions', { payload: bad })).status, key).toBe(422);
    }
    expect((await asStaff('post', '/listings', { sellerId: OUT1_ID, payload: GOOD, isPublished: true })).status).toBe(422);
    expect(db.ess_product_revisions).toHaveLength(0);
    expect(productUpdates).toBe(0);
  });

  it('Review Focus 5: script and HTML in listing text is stored and returned exactly as typed', async () => {
    const payload = { ...GOOD, name: '<script>alert(1)</script> AC', description: '<img src=x onerror=alert(1)> & "quotes"', keyFeatures: ['<b>Inverter</b>'], warranty: '<i>1 year</i>' };
    const created = await asStaff('post', '/listings', { sellerId: OUT1_ID, payload });
    expect(created.status).toBe(201);
    expect(created.body.data.payload).toEqual(payload);
    expect(revision(created.body.data.id).payload).toEqual(payload);
    const got = await asStaff('get', `/listings/${created.body.data.id}`);
    expect(got.body.data.payload).toEqual(payload);
    expect(got.headers['content-type']).toMatch(/application\/json/);
  });

  it('a new draft needs a name (422 on "payload.name"); the other fields wait until submit', async () => {
    const res = await asStaff('post', '/listings', { sellerId: OUT1_ID, payload: { brand: 'Voltas' } });
    expect(res.status).toBe(422);
    expect(JSON.stringify(res.body.error.details)).toContain('name');
    expect((await asStaff('post', '/listings', { sellerId: OUT1_ID, payload: { name: 'Just a name' } })).status).toBe(201);
  });

  it('a new draft is allowed for an ACTIVE or PENDING_REVIEW seller; not for another status or an unknown seller', async () => {
    const mk = async (status: string) => {
      const id = randomUUID();
      db.sellers.push({ ...OUT1_ROW, id, seller_code: `S-${status}`, status });
      return asStaff('post', '/listings', { sellerId: id, payload: { name: 'Draft AC' } });
    };
    expect((await mk('PENDING_REVIEW')).status).toBe(201);
    for (const status of ['SUSPENDED', 'REJECTED']) {
      const res = await mk(status);
      expect(res.status, status).toBe(409);
      expect(res.body.error.message).toBe('This seller is not active');
    }
    expect((await asStaff('post', '/listings', { sellerId: randomUUID(), payload: { name: 'Draft AC' } })).status).toBe(404);
  });

  it('a change draft follows the product\'s seller and the same rule; an unknown product is 404', async () => {
    db.ess_products.push(liveProduct({ id: 'out-1', seller_id: OUT1_ID }));
    db.sellers.find((s) => s.id === OUT1_ID)!.status = 'SUSPENDED';
    const res = await asStaff('post', '/products/out-1/revisions', { payload: { price: 1000 } });
    expect(res.status).toBe(409);
    expect(res.body.error.message).toBe('This seller is not active');
    expect((await asStaff('post', '/products/nope/revisions', { payload: { price: 1 } })).status).toBe(404);
    db.sellers.find((s) => s.id === OUT1_ID)!.status = 'ACTIVE';
    const ok = await asStaff('post', '/products/out-1/revisions', { payload: { price: 1000 } });
    expect(ok.status).toBe(201);
    expect(ok.body.data).toMatchObject({ sellerId: OUT1_ID, baseUpdatedAt: '2026-12-01T00:00:00.123456+00:00' });
    expect(revision(ok.body.data.id).author_kind).toBe('STAFF');
    // an empty change is refused
    revision(ok.body.data.id).status = 'WITHDRAWN';
    expect((await asStaff('post', '/products/out-1/revisions', { payload: {} })).status).toBe(422);
  });

  it('listing and viewing: filters narrow, the view carries names, before and live', async () => {
    const a = await submittedNew();
    db.ess_products.push(liveProduct());
    const b = (await asStaff('post', '/products/voltas-15-aaaaaa/revisions', { payload: { price: 36000, description: 'New text' } })).body.data;
    expect(b).toMatchObject({ status: 'DRAFT', before: { price: 40000, description: 'Good AC' }, sellerName: 'Extreme Sales & Services' });

    const all = await asStaff('get', '/listings');
    expect(all.body.data.revisions.map((r: any) => r.id).sort()).toEqual([a.id, b.id].sort());
    expect((await asStaff('get', '/listings?status=SUBMITTED')).body.data.revisions.map((r: any) => r.id)).toEqual([a.id]);
    expect((await asStaff('get', `/listings?sellerId=${ESS_ID}`)).body.data.revisions.map((r: any) => r.id)).toEqual([b.id]);
    expect((await asStaff('get', '/listings?status=BOGUS')).status).toBe(422);
    expect((await asStaff('get', '/listings?sellerId=not-a-uuid')).status).toBe(422);
    const one = await asStaff('get', `/listings/${a.id}`);
    expect(Object.keys(one.body.data).sort()).toEqual([
      'authorKind', 'baseUpdatedAt', 'before', 'closedByEss', 'createdAt', 'createdBy', 'createdByName', 'id', 'kind', 'live', 'payload', 'productId', 'reviewReason', 'reviewedAt',
      'reviewedBy', 'reviewedByName', 'sellerId', 'sellerName', 'status', 'submittedAt', 'submittedBy', 'updatedAt',
    ]);
    expect(one.body.data).toMatchObject({ submittedBy: 'ess-staff-user', before: null });
    expect((await asStaff('get', `/listings/${randomUUID()}`)).status).toBe(404);
    expect((await asStaff('get', '/listings/not-a-uuid')).status).toBe(422);
  });

  it('history of a product lists its revisions newest first, with names', async () => {
    const sub = await submittedChange({ price: 36000 });
    await asAdmin('post', `/listings/${sub.id}/reject`, { reason: 'No', expectedUpdatedAt: sub.updatedAt });
    const second = (await asStaff('post', '/products/voltas-15-aaaaaa/revisions', { payload: { price: 38000 } })).body.data;
    const hist = await asStaff('get', '/products/voltas-15-aaaaaa/history');
    expect(hist.status).toBe(200);
    expect(hist.body.data.revisions.map((r: any) => r.id)).toEqual([second.id, sub.id]);
    expect(hist.body.data.revisions[1]).toMatchObject({ status: 'REJECTED', reviewedByName: 'Owner', createdByName: 'Shop Staff', reviewReason: 'No' });
  });

  it('an immediate write keeps a pending change approvable: it re-bases the draft; an admin with the old page must reload', async () => {
    const sub = await submittedChange({ price: 36000 });
    expect((await asStaff('put', '/products/voltas-15-aaaaaa/stock', { stock: 2 })).status).toBe(200);
    expect(revision(sub.id).base_updated_at).toBe(product('voltas-15-aaaaaa').updated_at);
    const old = await asAdmin('post', `/listings/${sub.id}/approve`, { expectedUpdatedAt: sub.updatedAt });
    expect(old.status).toBe(409);
    expect(old.body.error.message).toBe('This listing changed, review it again');
    const fresh = (await asAdmin('get', `/listings/${sub.id}`)).body.data;
    expect(fresh.live).toMatchObject({ stock: 2 });
    const ok = await asAdmin('post', `/listings/${sub.id}/approve`, { expectedUpdatedAt: fresh.updatedAt });
    expect(ok.status).toBe(200);
    expect(product('voltas-15-aaaaaa')).toMatchObject({ price: 36000, stock: 2 });
    // take-down and display order re-base the same way
    const sub2 = (await asStaff('post', `/listings/${(await asStaff('post', '/products/voltas-15-aaaaaa/revisions', { payload: { price: 35000 } })).body.data.id}/submit`)).body.data;
    expect((await asStaff('post', '/products/voltas-15-aaaaaa/take-down')).status).toBe(200);
    expect((await asAdmin('put', '/products/voltas-15-aaaaaa/display-order', { displayOrder: 3 })).status).toBe(200);
    expect(revision(sub2.id).base_updated_at).toBe(product('voltas-15-aaaaaa').updated_at);
    expect((await asAdmin('post', `/listings/${sub2.id}/approve`, { expectedUpdatedAt: (await asAdmin('get', `/listings/${sub2.id}`)).body.data.updatedAt })).status).toBe(200);
    expect(product('voltas-15-aaaaaa')).toMatchObject({ price: 35000, is_published: false, display_order: 3 });
  });

  it('display order is for ESS Admin only', async () => {
    db.ess_products.push(liveProduct());
    expect((await asStaff('put', '/products/voltas-15-aaaaaa/display-order', { displayOrder: 3 })).status).toBe(403);
    expect(product('voltas-15-aaaaaa').display_order).toBe(10);
    expect((await asAdmin('put', '/products/voltas-15-aaaaaa/display-order', { displayOrder: 3 })).status).toBe(200);
    expect(product('voltas-15-aaaaaa').display_order).toBe(3);
    expect((await asAdmin('put', '/products/voltas-15-aaaaaa/display-order', { displayOrder: -1 })).status).toBe(422);
    expect((await asAdmin('put', '/products/nope/display-order', { displayOrder: 3 })).status).toBe(404);
  });

  it('the admin product list shows each product\'s open draft', async () => {
    db.ess_products.push(liveProduct(), liveProduct({ id: 'plain-1', name: 'Plain AC' }));
    const draft = (await asStaff('post', '/products/voltas-15-aaaaaa/revisions', { payload: { price: 36000 } })).body.data;
    const list = (await asStaff('get', '/products')).body.data.products;
    expect(list.find((p: any) => p.id === 'voltas-15-aaaaaa').pendingRevision).toEqual({ id: draft.id, status: 'DRAFT' });
    expect(list.find((p: any) => p.id === 'plain-1').pendingRevision).toBeNull();
  });

  describe('error map for approve and reject', () => {
    const forced = (code: string, message: string) => (rpcForced.approve_ess_product_revision = { code, message });
    const body = { expectedUpdatedAt: '2026-12-10T10:00:00.000001+00:00' };
    const id = randomUUID();
    it.each([
      ['REVISION_NOT_FOUND', 404, 'Listing not found'],
      ['NOT_SUBMITTED', 409, 'This listing is not waiting for review'],
      ['STALE_REVISION', 409, 'This listing changed, review it again'],
      ['LIVE_CHANGED', 409, 'The live product changed since this draft was made, review it again'],
      ['PRODUCT_EXISTS', 409, 'A product with this id already exists'],
      ['PRODUCT_MISSING', 409, 'The live product no longer exists'],
      ['SELLER_MISMATCH', 409, 'This listing belongs to another seller'],
      ['SELLER_NOT_ACTIVE', 409, 'This seller is not active'],
    ])('%s -> %i', async (code, status, message) => {
      forced('P0001', `${code}: detail`);
      const res = await asAdmin('post', `/listings/${id}/approve`, body);
      expect(res.status).toBe(status);
      expect(res.body.error.message).toBe(message);
    });
    it('INVALID_PAYLOAD -> 422 with the database text after the prefix', async () => {
      forced('P0001', 'INVALID_PAYLOAD: price must be above 0');
      const res = await asAdmin('post', `/listings/${id}/approve`, body);
      expect(res.status).toBe(422);
      expect(res.body.error.message).toBe('price must be above 0');
    });
    it('REASON_REQUIRED -> 422 on reject', async () => {
      rpcForced.reject_ess_product_revision = { code: 'P0001', message: 'REASON_REQUIRED: a rejection needs a reason' };
      expect((await asAdmin('post', `/listings/${id}/reject`, { reason: 'x', ...body })).status).toBe(422);
    });
    it.each([['22P02'], ['23502'], ['22003']])('table error %s -> 422', async (code) => {
      forced(code, 'invalid input syntax');
      expect((await asAdmin('post', `/listings/${id}/approve`, body)).status).toBe(422);
    });
    it('23514 from the revisions trigger -> 409 "not waiting for review"', async () => {
      forced('23514', 'ess_product_revisions: a APPROVED revision cannot be changed or deleted');
      const res = await asAdmin('post', `/listings/${id}/approve`, body);
      expect(res.status).toBe(409);
      expect(res.body.error.message).toBe('This listing is not waiting for review');
    });
    it.each([['40001'], ['40P01']])('%s -> retryable 409', async (code) => {
      forced(code, 'could not serialize');
      const res = await asAdmin('post', `/listings/${id}/approve`, body);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('RETRYABLE_CONFLICT');
    });
    it('an unknown error is 500 and never leaks the database text', async () => {
      forced('XX000', 'relation "ess_secret_table" exploded');
      const res = await asAdmin('post', `/listings/${id}/approve`, body);
      expect(res.status).toBe(500);
      expect(JSON.stringify(res.body)).not.toContain('ess_secret_table');
    });
  });
});

describe('listingsService scope', () => {
  const actor: EssActor = { profileId: 'ess-staff-user', email: null, name: null, roles: ['ESS_STAFF'], isPysAdmin: false };
  it('a SELLER scope cannot draft for, read or change another seller\'s records, whatever sellerId is asked for', async () => {
    const scopeS = { kind: 'SELLER', sellerId: ESS_ID } as const;
    await expect(listingsService.createNewDraft(staffListingActor(actor), scopeS, { sellerId: OUT1_ID, payload: { name: 'Draft AC' } })).rejects.toBeInstanceOf(NotFoundError);
    expect(db.ess_product_revisions).toHaveLength(0);
    const own = await listingsService.createNewDraft(staffListingActor(actor), scopeS, { sellerId: ESS_ID, payload: { name: 'Draft AC' } });
    expect(own.sellerId).toBe(ESS_ID);
    db.ess_products.push(liveProduct({ id: 'out-p', seller_id: OUT1_ID }));
    await expect(listingsService.createChangeDraft(staffListingActor(actor), scopeS, 'out-p', { price: 1 })).rejects.toBeInstanceOf(NotFoundError);
    expect((await listingsService.listRevisions(scopeS, { requestedSellerId: OUT1_ID })).revisions).toEqual([]);
    expect((await listingsService.listRevisions(scopeS, {})).revisions.map((r) => r.sellerId)).toEqual([ESS_ID]);
    expect(await listingsService.history(scopeS, 'out-p')).toEqual([]);
  });
  it('lists revisions 100 per page, newest first, and says when there are more (nothing past 500 is lost)', async () => {
    for (let i = 0; i < 620; i += 1) {
      const n = String(i).padStart(4, '0');
      db.ess_product_revisions.push({
        id: `rev-${n}`, product_id: `p-${n}`, seller_id: ESS_ID, kind: 'NEW', status: 'SUBMITTED', payload: { name: `AC ${n}` },
        base_updated_at: null, before: null, author_kind: 'STAFF', created_by: 'staff-1', submitted_at: null, submitted_by: null,
        reviewed_at: null, reviewed_by: null, review_reason: null, created_at: `2026-12-01T00:00:00.${n}Z`, updated_at: `u-${n}`,
      });
    }
    const all = { kind: 'ALL' } as const;
    const first = await listingsService.listRevisions(all, { status: 'SUBMITTED' });
    expect(first.page).toBe(0);
    expect(first.revisions).toHaveLength(100);
    expect(first.hasMore).toBe(true);
    expect(first.revisions[0].productId).toBe('p-0619');
    const sixth = await listingsService.listRevisions(all, { status: 'SUBMITTED', page: 5 });
    // page 5 = items 500..599, newest first: past the old 500 cap
    expect(sixth.revisions).toHaveLength(100);
    expect(sixth.revisions[0].productId).toBe('p-0119');
    expect(sixth.revisions.at(-1)!.productId).toBe('p-0020');
    expect(sixth.hasMore).toBe(true);
    const last = await listingsService.listRevisions(all, { status: 'SUBMITTED', page: 6 });
    expect(last.revisions).toHaveLength(20);
    expect(last.hasMore).toBe(false);
    expect(last.revisions.at(-1)!.productId).toBe('p-0000');
    const seen = new Set<string>();
    for (let page = 0; page <= 6; page += 1) for (const r of (await listingsService.listRevisions(all, { status: 'SUBMITTED', page })).revisions) seen.add(r.id);
    expect(seen.size).toBe(620);
  });

  it('approve and reject refuse a caller who is not ESS Admin, even called directly', async () => {
    await expect(listingsService.approve(actor, randomUUID(), '2026-12-10T10:00:00+00:00')).rejects.toMatchObject({ statusCode: 403 });
    await expect(listingsService.reject(actor, randomUUID(), 'No', '2026-12-10T10:00:00+00:00')).rejects.toMatchObject({ statusCode: 403 });
    await expect(listingsService.setDisplayOrder(actor, 'x', 1)).rejects.toMatchObject({ statusCode: 403 });
    expect(rpcLog).toEqual([]);
  });
});
