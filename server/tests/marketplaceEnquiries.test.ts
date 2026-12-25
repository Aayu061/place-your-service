import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import app from '../src/app.js';
import { getSupabaseClient } from '../src/lib/supabase.js';
import { sealSecret } from '../src/utils/secretBox.js';
import { signRequest } from '../src/utils/integrationSignature.js';
import { integrationService } from '../src/services/integration.service.js';
import { logActivity } from '../src/services/audit.service.js';
import { sellerHandoverText, HANDOVER_EMAIL_CONSENT_VERSIONS } from '../src/services/marketplace/handover.js';
import { handleEnquiryQuoted } from '../src/services/notifications/customerNotifier.js';
import { emailOutboxService } from '../src/services/email/emailOutbox.service.js';
import { buildEnquiryQuoteEmail } from '../src/services/notifications/customerEmailTemplates.js';
import { essSiteService } from '../src/services/essSite.service.js';
import { enquiriesService } from '../src/services/marketplace/enquiries.service.js';
import { sellerListingActor } from '../src/services/marketplace/listings.service.js';
import { outboxService } from '../src/services/outbox.service.js';
import type { SellerActor } from '../src/middleware/sellerActor.js';

vi.mock('../src/lib/supabase.js', () => ({ getSupabaseClient: vi.fn() }));
vi.mock('../src/services/audit.service.js', () => ({ logActivity: vi.fn(async () => undefined) }));
vi.mock('../src/services/email/emailOutbox.service.js', () => ({ emailOutboxService: { enqueueAndSend: vi.fn() } }));

const KEY_ID = 'essweb_00aa11bb22cc';
const SECRET = 'stage-b-test-secret-0123456789abcdef';
const BASE = '/api/v1/ess/admin';

type Row = Record<string, any>;
let db: Record<string, Row[]>;

/** Fake PostgREST: select / insert / update / delete / eq / neq / in / is / gte / order / limit / maybeSingle / single. */
function query(table: string) {
  const filters: Array<(r: Row) => boolean> = [];
  let op: 'select' | 'insert' | 'update' | 'delete' = 'select';
  let payload: any = null;
  let head = false;
  const rows = () => (db[table] ??= []);
  const valueAt = (r: Row, path: string) => path.split('.').reduce<any>((v, k) => (Array.isArray(v) ? v[0] : v)?.[k], r);
  const run = async () => {
    if (op === 'insert') {
      const items = Array.isArray(payload) ? payload : [payload];
      // idempotency_key is UNIQUE in the database; NULLs do not collide.
      if (items.some((it: Row) => it.idempotency_key != null && rows().some((r) => r.idempotency_key === it.idempotency_key))) {
        return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } };
      }
      const out = items.map((it: Row, i: number) => ({ id: `${table}-${rows().length + i + 1}`, ...it }));
      rows().push(...out);
      return { data: out, error: null };
    }
    const matched = rows().filter((r) => filters.every((f) => f(r)));
    if (op === 'update') matched.forEach((r) => Object.assign(r, payload));
    if (op === 'delete') db[table] = rows().filter((r) => !matched.includes(r));
    return { data: head ? null : matched, error: null, count: matched.length };
  };
  const b: any = {
    select: (_c?: string, o?: { head?: boolean }) => ((head = Boolean(o?.head)), b),
    insert: (p: any) => ((op = 'insert'), (payload = p), b),
    update: (p: any) => ((op = 'update'), (payload = p), b),
    delete: () => ((op = 'delete'), b),
    eq: (c: string, v: any) => (filters.push((r) => valueAt(r, c) === v), b),
    neq: (c: string, v: any) => (filters.push((r) => valueAt(r, c) !== v), b),
    in: (c: string, vs: any[]) => (filters.push((r) => vs.includes(valueAt(r, c))), b),
    is: (c: string, v: any) => (filters.push((r) => (valueAt(r, c) ?? null) === v), b),
    gte: (c: string, v: any) => (filters.push((r) => valueAt(r, c) >= v), b),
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

const SELLERS = [
  { id: 'seller-ess', seller_code: 'ESS', legal_name: 'Extreme Sales & Services', trade_name: null, is_first_party: true, status: 'ACTIVE' },
  { id: 'seller-out1', seller_code: 'OUT1', legal_name: 'OUT1 Traders Pvt Ltd', trade_name: 'OUT1 Traders', is_first_party: false, status: 'ACTIVE' },
  { id: 'seller-susp', seller_code: 'SUSP', legal_name: 'Suspended Dealer', trade_name: null, is_first_party: false, status: 'SUSPENDED' },
];

const intakeE = {
  id: 'intake-e', intake_number: 'WEB-2026-000088', tracking_code: 'ESS-EEEE-EEEE', kind: 'PRODUCT_ENQUIRY', status: 'APPROVED',
  contact_name: 'Priya Shah', contact_phone: '9820011122', contact_email: 'priya@example.com', city: 'Thane', area: null,
  address_line: 'Vashi Sector 17', landmark: 'Near the temple', pincode: '400703', message: 'Need it soon', created_at: '2026-12-07T04:00:00Z',
  reviewed_at: '2026-12-07T05:00:00Z', privacy_notice_version: '2026-12-01',
};
const mkLine = (id: string, sellerId: string, over: Row = {}) => ({
  id, intake_id: 'intake-e', line_no: 1, item_type: 'PRODUCT', product_id: `p-${sellerId}`, seller_id: sellerId, item_name: `AC ${id}`,
  quantity: 1, notes: null, line_status: 'QUOTE_PENDING', price_snapshot: { total: 42000, label: 'x' }, quote_total: null, quote_note: null,
  quoted_at: null, seller_notified_at: null, seller_notified_by: null, quoted_via: null, close_reason: null, close_note: null, customer_removed_at: null, customer_removed_by: null,
  created_at: '2026-12-07T04:00:00Z', intake: intakeE, ...over,
});

function installDb() {
  db = {
    integration_client_keys: [
      {
        id: 'key-row-1', key_id: KEY_ID, secret_ciphertext: sealSecret(SECRET), status: 'ACTIVE', expires_at: null,
        integration_clients: { id: 'client-1', client_code: 'ESS_WEB', scopes: ['admin:access'], is_active: true },
      },
    ],
    integration_request_nonces: [],
    sellers: structuredClone(SELLERS),
    web_intake_items: [
      mkLine('line-ess', 'seller-ess'),
      mkLine('line-out', 'seller-out1', { line_no: 2 }),
      mkLine('line-out2', 'seller-out1', { line_no: 3, item_name: 'AC out2', notes: 'Wall mount' }),
      mkLine('line-susp', 'seller-susp', { line_no: 4 }),
      mkLine('line-svc', 'seller-ess', { item_type: 'SERVICE', line_no: 5 }),
      mkLine('line-unapproved', 'seller-ess', { line_status: 'PENDING', line_no: 6 }),
    ],
    outbound_events: [],
    profiles: [{ id: 'ess-staff-user', full_name: 'Shop Staff', email: 'shop@ess.test' }],
    staff: [],
    app_role_grants: [{ id: 'g1', profile_id: 'ess-staff-user', role: 'ESS_STAFF', revoked_at: null }],
    ess_products: [],
    web_intakes: [],
    tracking_lookup_failures: [],
    site_content_blocks: [],
  };
  vi.mocked(getSupabaseClient).mockReturnValue({
    from: (t: string) => query(t),
    auth: {
      getUser: async (token: string) =>
        token === 'staff-token' ? { data: { user: { id: 'ess-staff-user', email: 'x@x' } }, error: null } : { data: { user: null }, error: { message: 'bad' } },
    },
  } as any);
}

function signed(method: 'get' | 'post', path: string, body?: unknown) {
  const raw = body === undefined ? '' : JSON.stringify(body);
  const headers = signRequest({ keyId: KEY_ID, secret: SECRET, method: method.toUpperCase(), pathWithQuery: path, body: raw });
  let r = (request(app) as any)[method](path).set(headers).set('X-PYS-Actor-Token', 'staff-token');
  if (body !== undefined) r = r.set('Content-Type', 'application/json').send(raw);
  return r;
}
const line = (id: string) => db.web_intake_items.find((r) => r.id === id)!;
const quote = (id: string, body: unknown) => signed('post', `${BASE}/enquiries/${id}/quote`, body);
const close = (id: string, body: unknown) => signed('post', `${BASE}/enquiries/${id}/close`, body);
const handover = (id: string) => signed('post', `${BASE}/enquiries/${id}/handover`, {});
const handoverText = (id: string) => signed('get', `${BASE}/enquiries/${id}/handover-text`);
const note = (id: string, body: unknown) => signed('post', `${BASE}/enquiries/${id}/note`, body);
const activityCalls = (action: string) => vi.mocked(logActivity).mock.calls.map((c) => c[0] as any).filter((a) => a.action === action);

beforeEach(() => {
  installDb();
  integrationService.clearCache();
  vi.mocked(logActivity).mockClear();
  delete process.env.MARKETPLACE_ENABLED;
});
afterEach(() => vi.restoreAllMocks());

describe('F6-02 quote needs the hand-over for an outside seller', () => {
  it('outside line before hand-over -> 409; ESS line needs none', async () => {
    const out = await quote('line-out', { total: 40000 });
    expect(out.status).toBe(409);
    expect(line('line-out').line_status).toBe('QUOTE_PENDING');
    const ess = await quote('line-ess', { total: 40000 });
    expect(ess.status).toBe(200);
    expect(line('line-ess')).toMatchObject({ line_status: 'QUOTED', quoted_via: 'STAFF', quote_total: 40000 });
  });
  it('after hand-over an outside line can be priced', async () => {
    expect((await handover('line-out')).status).toBe(200);
    const res = await quote('line-out', { total: 39000 });
    expect(res.status).toBe(200);
    expect(line('line-out')).toMatchObject({ line_status: 'QUOTED', quoted_via: 'STAFF' });
  });
});

describe('F6-03 price and note limits', () => {
  it.each([0, -1, 10_000_001])('price %s -> 422', async (total) => {
    expect((await quote('line-ess', { total })).status).toBe(422);
  });
  it('note of 501 characters -> 422; 500 is fine', async () => {
    expect((await quote('line-ess', { total: 100, note: 'x'.repeat(501) })).status).toBe(422);
    expect((await quote('line-ess', { total: 100, note: 'x'.repeat(500) })).status).toBe(200);
  });
  it('the upper limit 10,000,000 is accepted; a sellerId in the body is refused', async () => {
    expect((await quote('line-ess', { total: 10_000_000 })).status).toBe(200);
    expect((await quote('line-ess', { total: 100, sellerId: 'seller-out1' })).status).toBe(422);
  });
});

describe('F6-04 quote events', () => {
  it('quote -> one outbox event; identical resave -> none; new price -> updated', async () => {
    const first = await quote('line-ess', { total: 40000, note: 'with fitting' });
    expect(first.body.data).toMatchObject({ status: 'QUOTED', updated: false, emailed: true });
    expect(db.outbound_events).toHaveLength(1);
    const same = await quote('line-ess', { total: 40000, note: 'with fitting' });
    expect(same.body.data).toMatchObject({ updated: true, emailed: false });
    expect(db.outbound_events).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 5));
    const changed = await quote('line-ess', { total: 39000, note: 'with fitting' });
    expect(changed.body.data).toMatchObject({ updated: true, emailed: true });
    expect(db.outbound_events).toHaveLength(2);
    expect(activityCalls('ESS_ENQUIRY_QUOTED')).toHaveLength(1);
    expect(activityCalls('ESS_ENQUIRY_REQUOTED')).toHaveLength(1);
  });
});

describe('F6-05 / F6-15 close', () => {
  it('SOLD and NOT_TAKEN; a quote or close afterwards -> 409', async () => {
    expect((await close('line-ess', { result: 'SOLD' })).body.data).toMatchObject({ lineId: 'line-ess', status: 'FULFILLED' });
    expect((await quote('line-ess', { total: 100 })).status).toBe(409);
    expect((await close('line-ess', { result: 'NOT_TAKEN', reason: 'OTHER' })).status).toBe(409);
    expect((await close('line-out', { result: 'NOT_TAKEN', reason: 'SELLER_NO_RESPONSE', note: 'Called twice' })).body.data.status).toBe('CANCELLED');
    expect((await quote('line-out', { total: 5 })).status).toBe(409);
    expect((await close('line-out', { result: 'SOLD' })).status).toBe(409);
  });
  it('NOT_TAKEN needs a reason from the three; the reason is stored and logged; the note is not logged', async () => {
    expect((await close('line-out', { result: 'NOT_TAKEN' })).status).toBe(422);
    expect((await close('line-out', { result: 'NOT_TAKEN', reason: 'BECAUSE' })).status).toBe(422);
    expect((await close('line-out', { result: 'NOT_TAKEN', reason: 'OTHER', note: 'y'.repeat(501) })).status).toBe(422);
    expect(line('line-out').line_status).toBe('QUOTE_PENDING');
    const ok = await close('line-out', { result: 'NOT_TAKEN', reason: 'CUSTOMER_NOT_INTERESTED', note: 'Phone 9820011122 said no' });
    expect(ok.status).toBe(200);
    expect(line('line-out')).toMatchObject({ line_status: 'CANCELLED', close_reason: 'CUSTOMER_NOT_INTERESTED', close_note: 'Phone 9820011122 said no' });
    const logs = activityCalls('ESS_ENQUIRY_CLOSED');
    expect(logs).toHaveLength(1);
    expect(logs[0].details).toEqual({ lineId: 'line-out', result: 'NOT_TAKEN', reason: 'CUSTOMER_NOT_INTERESTED' });
  });
  it('SOLD takes no reason (422 if sent); the close note is optional', async () => {
    expect((await close('line-ess', { result: 'SOLD', reason: 'OTHER' })).status).toBe(422);
    expect((await close('line-ess', { result: 'SOLD', note: 'Delivered' })).status).toBe(200);
    expect(line('line-ess')).toMatchObject({ line_status: 'FULFILLED', close_reason: null, close_note: 'Delivered' });
    expect(activityCalls('ESS_ENQUIRY_CLOSED')[0].details).toEqual({ lineId: 'line-ess', result: 'SOLD', reason: null });
  });
});

describe('F6-06 suspended seller', () => {
  it('handover 409, quote 409, close SOLD 409, close not taken 200, note 200', async () => {
    expect((await handover('line-susp')).status).toBe(409);
    line('line-susp').seller_notified_at = '2026-12-08T05:00:00Z'; // even if it was handed over before the suspension
    expect((await quote('line-susp', { total: 100 })).status).toBe(409);
    expect((await close('line-susp', { result: 'SOLD' })).status).toBe(409);
    expect((await note('line-susp', { note: 'Chased' })).status).toBe(200);
    expect((await close('line-susp', { result: 'NOT_TAKEN', reason: 'SELLER_NO_RESPONSE' })).status).toBe(200);
    expect(line('line-susp').line_status).toBe('CANCELLED');
  });
  it('R10-5 amended: a QUOTED line of a suspended seller can be closed SOLD; a QUOTE_PENDING one cannot', async () => {
    expect((await close('line-susp', { result: 'SOLD' })).status).toBe(409); // still QUOTE_PENDING
    expect(line('line-susp').line_status).toBe('QUOTE_PENDING');
    line('line-susp').line_status = 'QUOTED';
    line('line-susp').quote_total = 40000;
    const res = await close('line-susp', { result: 'SOLD' });
    expect(res.status).toBe(200);
    expect(line('line-susp').line_status).toBe('FULFILLED');
    // the other actions stay refused for the suspended seller
    line('line-susp').line_status = 'QUOTED';
    expect((await quote('line-susp', { total: 100 })).status).toBe(409);
    expect((await handover('line-susp')).status).toBe(409);
  });
  it('R10-5: a QUOTED line of a PENDING_REVIEW seller cannot be closed SOLD (only SUSPENDED qualifies)', async () => {
    db.sellers.find((r: any) => r.id === 'seller-susp').status = 'PENDING_REVIEW';
    line('line-susp').line_status = 'QUOTED';
    expect((await close('line-susp', { result: 'SOLD' })).status).toBe(409);
    expect(line('line-susp').line_status).toBe('QUOTED');
  });
});

describe('F6-07 unknown, service and unapproved lines', () => {
  it('unknown line 404; service line 404; unapproved line 409', async () => {
    for (const call of [
      () => quote('nope', { total: 100 }),
      () => close('nope', { result: 'SOLD' }),
      () => handover('nope'),
      () => handoverText('nope'),
      () => note('nope', { note: 'x' }),
    ]) expect((await call()).status).toBe(404);
    expect((await quote('line-svc', { total: 100 })).status).toBe(404);
    expect((await handover('line-svc')).status).toBe(404);
    expect((await quote('line-unapproved', { total: 100 })).status).toBe(409);
    expect((await close('line-unapproved', { result: 'NOT_TAKEN', reason: 'OTHER' })).status).toBe(409);
  });
  it('a line whose enquiry is not approved is refused even if its own status looks open', async () => {
    line('line-ess').intake = { ...intakeE, status: 'PENDING_REVIEW' };
    expect((await quote('line-ess', { total: 100 })).status).toBe(409);
  });
});

describe('hand-over (R10-3, R10-4, R10-7)', () => {
  it('marks every open line of that seller in that enquiry, once; a second call is a no-op', async () => {
    db.web_intake_items.push(mkLine('line-out-other-intake', 'seller-out1', { intake_id: 'intake-z', intake: { ...intakeE, id: 'intake-z' } }));
    const res = await handover('line-out');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ lineId: 'line-out', alreadySent: false });
    expect([...res.body.data.lineIds].sort()).toEqual(['line-out', 'line-out2']);
    expect(line('line-out').seller_notified_by).toBe('ess-staff-user');
    expect(line('line-out2').seller_notified_at).toBe(line('line-out').seller_notified_at);
    expect(line('line-ess').seller_notified_at).toBeNull();
    expect(line('line-out-other-intake').seller_notified_at).toBeNull();
    const logs = activityCalls('ESS_ENQUIRY_HANDED_OVER');
    expect(logs).toHaveLength(1);
    expect(JSON.stringify(logs[0].details)).not.toMatch(/Priya|9820011122|priya@/);
    const again = await handover('line-out2');
    expect(again.body.data).toMatchObject({ alreadySent: true, sellerNotifiedAt: line('line-out').seller_notified_at });
    expect(activityCalls('ESS_ENQUIRY_HANDED_OVER')).toHaveLength(1);
  });
  it('an ESS line needs no hand-over (409, also for the text)', async () => {
    expect((await handover('line-ess')).status).toBe(409);
    expect((await handoverText('line-ess')).status).toBe(409);
  });
  it('a closed line cannot be handed over (409)', async () => {
    line('line-out').line_status = 'CANCELLED';
    expect((await handover('line-out')).status).toBe(409);
  });
  it('a write that finds the line changed since it was read answers 409 "reload" and has no side effect', async () => {
    const real: any = getSupabaseClient();
    let tripped = false;
    vi.mocked(getSupabaseClient).mockReturnValue({
      auth: real.auth,
      from: (t: string) => {
        const q = real.from(t);
        if (t !== 'web_intake_items') return q;
        const origUpdate = q.update;
        q.update = (p: any) => {
          if (!tripped) {
            tripped = true;
            // someone else closed them between the read and the write (new row objects: the service keeps the rows it read)
            db.web_intake_items = db.web_intake_items.map((r) => (['line-ess', 'line-out'].includes(r.id) ? { ...r, line_status: 'CANCELLED' } : r));
          }
          return origUpdate(p);
        };
        return q;
      },
    } as any);
    const res = await quote('line-ess', { total: 100 });
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/changed, reload/i);
    expect(db.outbound_events).toHaveLength(0);
    expect(activityCalls('ESS_ENQUIRY_QUOTED')).toHaveLength(0);
    tripped = false;
    db.web_intake_items = db.web_intake_items.map((r) => (r.id === 'line-out' ? { ...r, line_status: 'QUOTE_PENDING' } : r));
    const h = await handover('line-out');
    expect(h.status).toBe(409);
    expect(activityCalls('ESS_ENQUIRY_HANDED_OVER')).toHaveLength(0);
    // the open sibling must not be marked either: no write at all when the target line lost the race
    expect(line('line-out2').seller_notified_at).toBeNull();
    expect(line('line-out2').seller_notified_by).toBeNull();
    expect(line('line-out').seller_notified_at).toBeNull();
  });
  it('a concurrent hand-over that already notified the line answers alreadySent, with no write and no activity', async () => {
    const real: any = getSupabaseClient();
    let tripped = false;
    vi.mocked(getSupabaseClient).mockReturnValue({
      auth: real.auth,
      from: (t: string) => {
        const q = real.from(t);
        if (t !== 'web_intake_items') return q;
        const origUpdate = q.update;
        q.update = (p: any) => {
          if (!tripped) {
            tripped = true;
            // someone else handed the lines over between our read and our write
            db.web_intake_items = db.web_intake_items.map((r) =>
              ['line-out', 'line-out2'].includes(r.id) ? { ...r, seller_notified_at: '2026-12-09T05:00:00Z', seller_notified_by: 'other-staff' } : r,
            );
          }
          return origUpdate(p);
        };
        return q;
      },
    } as any);
    const res = await handover('line-out');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ lineId: 'line-out', alreadySent: true, sellerNotifiedAt: '2026-12-09T05:00:00Z' });
    expect(line('line-out').seller_notified_by).toBe('other-staff');
    expect(activityCalls('ESS_ENQUIRY_HANDED_OVER')).toHaveLength(0);
  });
});

describe('R2.4 remove customer: a second staff member or a line changing in between', () => {
  const removeCustomer = (id: string) => signed('post', `${BASE}/enquiries/${id}/remove-customer`, {});
  beforeEach(() => {
    for (const id of ['line-out', 'line-out2']) Object.assign(line(id), { line_status: 'FULFILLED', seller_notified_at: '2026-12-08T05:00:00Z' });
  });
  /** Runs `change` once, just before the service's first write to the enquiry lines (new row objects, as a re-read would give). */
  const beforeWrite = (ids: string[], over: Row) => {
    const real: any = getSupabaseClient();
    let tripped = false;
    vi.mocked(getSupabaseClient).mockReturnValue({
      auth: real.auth,
      from: (t: string) => {
        const q = real.from(t);
        if (t !== 'web_intake_items') return q;
        const origUpdate = q.update;
        q.update = (p: any) => {
          if (!tripped) {
            tripped = true;
            db.web_intake_items = db.web_intake_items.map((r) => (ids.includes(r.id) ? { ...r, ...over } : r));
          }
          return origUpdate(p);
        };
        return q;
      },
    } as any);
  };

  it('someone else removed it in between: their time is the answer, no second activity row', async () => {
    beforeWrite(['line-out', 'line-out2'], { customer_removed_at: '2026-12-09T05:00:00Z', customer_removed_by: 'other-staff' });
    const res = await removeCustomer('line-out');
    expect(res.status).toBe(200);
    expect(res.body.data.removedAt).toBe('2026-12-09T05:00:00Z');
    expect([...res.body.data.lineIds].sort()).toEqual(['line-out', 'line-out2']);
    expect(line('line-out').customer_removed_by).toBe('other-staff');
    expect(activityCalls('ESS_ENQUIRY_CUSTOMER_REMOVED')).toHaveLength(0);
  });

  it('a line no longer closed at the write -> 409, never a success for part of the lines', async () => {
    beforeWrite(['line-out2'], { line_status: 'QUOTED' });
    const res = await removeCustomer('line-out');
    expect(res.status).toBe(409);
    expect(res.body.error.message).toBe('This enquiry changed, reload it.');
    expect(line('line-out2').customer_removed_at ?? null).toBeNull();
    // what was hidden stays hidden and is logged with the count really written
    expect(line('line-out').customer_removed_by).toBe('ess-staff-user');
    expect(activityCalls('ESS_ENQUIRY_CUSTOMER_REMOVED').map((a) => a.details)).toEqual([{ lineId: 'line-out', lineCount: 1 }]);
  });
});

describe('GET /handover-text (M-6, M-7)', () => {
  it('equals sellerHandoverText for that seller\'s open lines in that enquiry only', async () => {
    const res = await handoverText('line-out');
    expect(res.status).toBe(200);
    const expected = sellerHandoverText(
      { intakeNumber: 'WEB-2026-000088', name: 'Priya Shah', phone: '9820011122', email: null, area: 'Vashi Sector 17', city: 'Thane', pincode: '400703', message: 'Need it soon' },
      [{ productName: 'AC line-out', quantity: 1, note: null }, { productName: 'AC out2', quantity: 1, note: 'Wall mount' }],
      { name: 'OUT1 Traders' },
    );
    expect(res.body.data.text).toBe(expected);
    expect(res.body.data.text).not.toContain('AC line-ess');
    expect(res.body.data.text).not.toMatch(/priya@example|ESS-EEEE|temple|40000|42000/);
    expect(res.body.data.sellerNotifiedAt).toBeNull();
  });
  it('M-6: area = intake.area; address_line only for a PRODUCT_ENQUIRY; landmark never', async () => {
    line('line-out').intake = { ...intakeE, area: 'Powai' };
    const withArea = (await handoverText('line-out')).body.data.text as string;
    expect(withArea).toContain('Area: Powai');
    expect(withArea).not.toContain('Vashi Sector 17');
    line('line-out').intake = { ...intakeE, kind: 'BASKET' };
    const basket = (await handoverText('line-out')).body.data.text as string;
    expect(basket).not.toContain('Vashi Sector 17');
    expect(basket).not.toContain('Area:');
    expect(basket).not.toContain('temple');
  });
  it('M-7: the email needs the switch AND a listed consent version; today neither, so never', async () => {
    expect(HANDOVER_EMAIL_CONSENT_VERSIONS).toEqual([]);
    expect((await handoverText('line-out')).body.data.text).not.toContain('priya@example.com');
  });
});

describe('F6-16 nothing happens without a request', () => {
  it('the new modules register no timer or cron', () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), '../src/services/marketplace');
    for (const f of ['workingDays.ts', 'lineRules.ts']) {
      expect(readFileSync(join(dir, f), 'utf8'), f).not.toMatch(/setInterval|setTimeout|node-cron|cron\.schedule|schedule\(/);
    }
  });
  it('importing them sets no timer', async () => {
    const si = vi.spyOn(globalThis, 'setInterval');
    const st = vi.spyOn(globalThis, 'setTimeout');
    vi.resetModules();
    await import('../src/services/marketplace/workingDays.js');
    await import('../src/services/marketplace/lineRules.js');
    expect(si).not.toHaveBeenCalled();
    expect(st).not.toHaveBeenCalled();
  });
  it('a deadline passing changes nothing: listing flags a line but writes nothing', async () => {
    const strip = (rows: Row[]) => rows.map(({ intake: _i, ...r }) => r);
    const before = structuredClone(strip(db.web_intake_items));
    const res = await signed('get', `${BASE}/enquiries`);
    expect(res.status).toBe(200);
    expect(strip(db.web_intake_items)).toEqual(before);
    expect(db.outbound_events).toHaveLength(0);
  });
});

describe('chase note (R10-8)', () => {
  it('stores close_note on an open line, logs ESS_ENQUIRY_NOTED without the text, keeps the line open', async () => {
    const res = await note('line-out', { note: 'Chased by phone 9820011122' });
    expect(res.status).toBe(200);
    expect(line('line-out')).toMatchObject({ close_note: 'Chased by phone 9820011122', line_status: 'QUOTE_PENDING' });
    const logs = activityCalls('ESS_ENQUIRY_NOTED');
    expect(logs).toHaveLength(1);
    expect(logs[0].details).toEqual({ lineId: 'line-out' });
  });
  it('1..500 characters only; a closed line -> 409', async () => {
    expect((await note('line-out', { note: '' })).status).toBe(422);
    expect((await note('line-out', { note: 'x'.repeat(501) })).status).toBe(422);
    expect((await note('line-out', { note: 'x'.repeat(500) })).status).toBe(200);
    line('line-out').line_status = 'FULFILLED';
    expect((await note('line-out', { note: 'late' })).status).toBe(409);
  });
});

describe('Review Focus 3 and 4 (the switch and the product never block an approved line)', () => {
  it('switch off: an approved OUT1 line can still be handed over, quoted and closed', async () => {
    process.env.MARKETPLACE_ENABLED = 'false';
    expect((await handover('line-out')).status).toBe(200);
    expect((await quote('line-out', { total: 39000 })).status).toBe(200);
    expect((await close('line-out', { result: 'SOLD' })).status).toBe(200);
  });
  it('product taken down or deleted: its open line can still be quoted and closed', async () => {
    db.ess_products = [{ id: 'p-seller-ess', is_published: false }];
    line('line-ess').product_id = null; // product removed
    expect((await quote('line-ess', { total: 40000 })).status).toBe(200);
    expect((await close('line-ess', { result: 'SOLD' })).status).toBe(200);
  });
});

describe('GET /enquiries DTO (R10-14) and scope', () => {
  it('lists every seller\'s approved lines with seller, due state and close fields; closed lines keep the reason', async () => {
    line('line-susp').line_status = 'CANCELLED';
    line('line-susp').close_reason = 'SELLER_NO_RESPONSE';
    line('line-out').seller_notified_at = '2026-12-08T05:00:00Z';
    const res = await signed('get', `${BASE}/enquiries`);
    expect(res.status).toBe(200);
    const list = res.body.data.enquiries as any[];
    expect(list.map((e) => e.lineId).sort()).toEqual(['line-ess', 'line-out', 'line-out2', 'line-susp']);
    const out = list.find((e) => e.lineId === 'line-out');
    expect(out.seller).toEqual({ id: 'seller-out1', code: 'OUT1', name: 'OUT1 Traders', isFirstParty: false, status: 'ACTIVE' });
    expect(out).toMatchObject({
      sellerNotifiedAt: '2026-12-08T05:00:00Z', waitingSince: '2026-12-07T05:00:00Z', closeReason: null, closeNote: null, quotedVia: null,
      status: 'QUOTE_PENDING',
    });
    expect(out.due).toMatchObject({ handoverDueAt: null, priceDueAt: '2026-12-10T10:30:00+05:30', escalateAt: '2026-12-14T10:30:00+05:30' });
    expect(['ON_TIME', 'OVERDUE', 'ESCALATE']).toContain(out.due.flag);
    expect(list.find((e) => e.lineId === 'line-ess').seller).toMatchObject({ code: 'ESS', name: 'Extreme Sales & Services', isFirstParty: true });
    expect(list.find((e) => e.lineId === 'line-ess').due.handoverDueAt).toBeNull();
    expect(list.find((e) => e.lineId === 'line-susp')).toMatchObject({ closeReason: 'SELLER_NO_RESPONSE', due: { flag: null } });
  });
  it('waitingSince for a priced line is the time of the price; the approval time falls back to created_at', async () => {
    Object.assign(line('line-ess'), { line_status: 'QUOTED', quote_total: 100, quoted_at: '2026-12-09T05:00:00Z', quoted_via: 'STAFF' });
    line('line-out').intake = { ...intakeE, reviewed_at: null };
    const list = (await signed('get', `${BASE}/enquiries`)).body.data.enquiries as any[];
    expect(list.find((e) => e.lineId === 'line-ess')).toMatchObject({ waitingSince: '2026-12-09T05:00:00Z', quotedVia: 'STAFF' });
    expect(list.find((e) => e.lineId === 'line-out').waitingSince).toBe('2026-12-07T04:00:00Z');
  });
  it('?sellerId only narrows', async () => {
    const one = (await signed('get', `${BASE}/enquiries?sellerId=seller-out1`)).body.data.enquiries as any[];
    expect(one.map((e) => e.lineId).sort()).toEqual(['line-out', 'line-out2']);
    expect((await signed('get', `${BASE}/enquiries?sellerId=nobody`)).body.data.enquiries).toEqual([]);
  });
  it('overview counts overdue and escalated open lines', async () => {
    line('line-out').seller_notified_at = '2026-12-01T05:00:00Z'; // long past 5 working days
    const res = await signed('get', `${BASE}/overview`);
    expect(res.status).toBe(200);
    expect(res.body.data.enquiries.escalate).toBe(1);
    expect(res.body.data.enquiries.overdue).toBeGreaterThanOrEqual(2); // line-ess (price due) and line-out2 (hand-over due)
  });
});

describe('F6-08 quote email names the seller', () => {
  const send = vi.mocked(emailOutboxService.enqueueAndSend);
  const emailEvent = {
    id: 'e1', event_type: 'WEB_ENQUIRY_QUOTED', aggregate_type: 'X', aggregate_id: null, payload: { lineId: 'line-a', version: 'v1' },
    attempt_count: 1, max_attempts: 8, created_at: new Date().toISOString(),
  };
  beforeEach(() => {
    send.mockReset();
    send.mockResolvedValue({ delivery: { status: 'SENT' } } as any);
  });
  it('shows "Price from <seller>" with the seller name escaped, and no other customer\'s data', async () => {
    db.web_intake_items = [
      {
        id: 'line-a', item_name: 'AC <b>x</b>', quantity: 1, quote_total: 39000, quote_note: null, seller_id: 'seller-out1',
        seller: { trade_name: 'OUT1 <script>Traders', legal_name: 'x' },
        web_intakes: { id: 'intake-e', tracking_code: 'ESS-EEEE-EEEE', contact_name: 'Priya', contact_email: 'priya@example.com' },
      },
      { id: 'line-other', web_intakes: { contact_name: 'Other Customer', contact_email: 'other@example.com' } },
    ];
    await handleEnquiryQuoted(emailEvent as any);
    const arg = send.mock.calls[0][0] as any;
    expect(arg.html).toContain('Price from OUT1 &lt;script&gt;Traders');
    expect(arg.html).not.toContain('<script>');
    expect(arg.text).toContain('Price from OUT1 <script>Traders');
    expect(arg.text).toContain('Seller: OUT1 <script>Traders');
    expect(arg.html + arg.text).not.toMatch(/Other Customer|other@example/);
    expect(arg.html).toContain('Price per AC (incl. GST)');
    expect(arg.subject).toContain('Price for your AC enquiry');
  });
  it('line breaks in the note cannot imitate ESS lines in the plain text; the HTML is unchanged', () => {
    const email = (note: string) =>
      buildEnquiryQuoteEmail({ updated: false, contactName: 'P', productName: 'AC', quantity: 1, total: 100, note, trackingCode: 'T', sellerName: null });
    const mail = email('Fitting extra\r\nTracking code: X\n\nPay  now');
    expect(mail.text).toContain('Note from the seller: Fitting extra Tracking code: X Pay now\nTracking code: T');
    expect(mail.text).not.toContain('\nTracking code: X');
    expect(mail.html).toContain('Fitting extra\r\nTracking code: X\n\nPay  now');
  });
  it('falls back to "the seller" when the seller is missing', () => {
    const c = buildEnquiryQuoteEmail({ updated: false, contactName: 'P', productName: 'AC', quantity: 1, total: 100, note: null, trackingCode: 'T', sellerName: null });
    expect(c.text).toContain('Price from the seller');
  });
});

describe('F6-09 tracking shows who the price is from', () => {
  const trackRow = (over: Row = {}) => ({
    id: 'intake-t', intake_number: 'WEB-2026-000090', tracking_code: 'ESS-TTTT-TTTT', kind: 'PRODUCT_ENQUIRY', status: 'APPROVED',
    phone_normalized: '9820011122', area: null, city: 'Thane', created_at: '2026-12-07T04:00:00Z', service_request_id: null, sr: null,
    items: [
      { line_no: 1, item_type: 'PRODUCT', item_name: 'AC one', quantity: 1, line_status: 'QUOTED', quote_total: 39000, price_snapshot: { total: 42000, label: 'x' }, seller: { trade_name: 'OUT1 Traders', legal_name: 'OUT1 Traders Pvt Ltd' } },
      { line_no: 2, item_type: 'PRODUCT', item_name: 'AC two', quantity: 1, line_status: 'QUOTED', quote_total: 41000, price_snapshot: null, seller: null },
      { line_no: 3, item_type: 'PRODUCT', item_name: 'AC three', quantity: 1, line_status: 'QUOTE_PENDING', quote_total: null, price_snapshot: { total: 50000, label: 'Listed' }, seller: { trade_name: 'OUT1 Traders' } },
    ],
    ...over,
  });
  it('"Price from OUT1 Traders" with the right amount; unknown seller falls back; unpriced lines unchanged; no other seller data', async () => {
    db.web_intakes = [trackRow()];
    const res = await essSiteService.track({ code: 'ESS-TTTT-TTTT', phone: '9820011122' });
    expect(res.items[0]).toMatchObject({ status: 'QUOTED', price: { total: 39000, label: 'Price from OUT1 Traders' } });
    expect(res.items[1].price).toEqual({ total: 41000, label: 'Price from the seller' });
    expect(res.items[2].price).toEqual({ total: 50000, label: 'Listed' });
    expect(JSON.stringify(res)).not.toMatch(/Pvt Ltd|seller_id|trade_name/);
  });
  it('the seller name is plain text (the website escapes it)', async () => {
    const row = trackRow();
    row.items[0].seller = { trade_name: 'A <i>B</i>' };
    db.web_intakes = [row];
    const res = await essSiteService.track({ code: 'ESS-TTTT-TTTT', phone: '9820011122' });
    expect(res.items[0].price?.label).toBe('Price from A <i>B</i>');
  });
});

describe('R2.3 seller actor and safe re-pricing', () => {
  const sellerActor: SellerActor = {
    profileId: 'seller-person', sellerUserId: 'su-1', sellerId: 'seller-out1', sellerCode: 'OUT1', sellerName: 'OUT1 Traders',
    sellerStatus: 'ACTIVE', role: 'OWNER', mustChangePassword: false, accessExpiresAt: null,
  };
  const SENT_AT = '2026-12-08T05:00:00Z';
  /** Runs `change` once, just before the service's first write to the enquiry lines. */
  const beforeFirstLineWrite = (change: () => void) => {
    const real: any = getSupabaseClient();
    let tripped = false;
    vi.mocked(getSupabaseClient).mockReturnValue({
      auth: real.auth,
      from: (t: string) => {
        const q = real.from(t);
        if (t !== 'web_intake_items') return q;
        const origUpdate = q.update;
        q.update = (p: any) => {
          if (!tripped) {
            tripped = true;
            change();
          }
          return origUpdate(p);
        };
        return q;
      },
    } as any);
  };
  /** New row object: the service keeps the rows it has already read. */
  const replaceLine = (id: string, over: Row) => {
    db.web_intake_items = db.web_intake_items.map((r) => (r.id === id ? { ...r, ...over } : r));
  };
  const priced = (quotedAt: string, over: Row = {}) => ({ line_status: 'QUOTED', quote_total: 40000, quoted_at: quotedAt, quoted_via: 'STAFF', ...over });
  const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();

  it('a seller actor: quoted_via SELLER, activity has actorKind SELLER and sellerId; staff rows carry the staff kind, and no seller for a line never handed over', async () => {
    line('line-out').seller_notified_at = SENT_AT;
    await enquiriesService.quoteEnquiry(sellerListingActor(sellerActor), { kind: 'SELLER', sellerId: 'seller-out1' }, 'line-out', { total: 39000 });
    expect(line('line-out')).toMatchObject({ quoted_via: 'SELLER', quoted_by: 'seller-person' });
    expect(logActivity).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'ESS_ENQUIRY_QUOTED', actorProfileId: 'seller-person', actorKind: 'SELLER', sellerId: 'seller-out1' }),
    );
    expect((await quote('line-ess', { total: 100 })).status).toBe(200);
    expect(line('line-ess')).toMatchObject({ quoted_via: 'STAFF', quoted_by: 'ess-staff-user' });
    const staffRow = activityCalls('ESS_ENQUIRY_QUOTED')[1];
    expect(staffRow).toMatchObject({ actorKind: 'ESS_STAFF' }); // R2.4
    expect(staffRow).not.toHaveProperty('sellerId');
  });

  it.each([
    ['a priced line', priced('2026-12-09T05:00:00Z')],
    ['a line with no price time', priced('2026-12-09T05:00:00Z', { quoted_at: null })],
  ])('%s: a price saved by someone else between the read and the write -> 409 "This enquiry changed, reload it.", price kept', async (_n, state) => {
    Object.assign(line('line-ess'), state);
    beforeFirstLineWrite(() => replaceLine('line-ess', { quote_total: 35000, quoted_at: '2026-12-09T06:00:00Z' }));
    const res = await quote('line-ess', { total: 38000 });
    expect(res.status).toBe(409);
    expect(res.body.error.message).toBe('This enquiry changed, reload it.');
    expect(line('line-ess').quote_total).toBe(35000);
    expect(db.outbound_events).toHaveLength(0);
  });

  it('expectedQuotedAt that is not the current quoted_at -> 409; the same instant in another ISO format is accepted', async () => {
    const actor = sellerListingActor(sellerActor);
    const save = (total: number, expectedQuotedAt: string | null) =>
      enquiriesService.quoteEnquiry(actor, { kind: 'SELLER', sellerId: 'seller-out1' }, 'line-out', { total, expectedQuotedAt });
    Object.assign(line('line-out'), priced('2026-12-09T05:00:00+00:00', { seller_notified_at: SENT_AT }));
    for (const stale of ['2026-12-09T04:00:00Z', null]) {
      await expect(save(38000, stale)).rejects.toMatchObject({ statusCode: 409, message: 'This enquiry changed, reload it.' });
    }
    expect(line('line-out').quote_total).toBe(40000);
    await expect(save(38000, '2026-12-09T10:30:00.000+05:30')).resolves.toMatchObject({ emailed: true });
    expect(line('line-out').quote_total).toBe(38000);
    // a line never priced: null matches, a time does not
    Object.assign(line('line-out2'), { seller_notified_at: SENT_AT });
    const first = (expectedQuotedAt: string | null) =>
      enquiriesService.quoteEnquiry(actor, { kind: 'SELLER', sellerId: 'seller-out1' }, 'line-out2', { total: 100, expectedQuotedAt });
    await expect(first('2026-12-09T05:00:00Z')).rejects.toMatchObject({ statusCode: 409 });
    await expect(first(null)).resolves.toMatchObject({ status: 'QUOTED' });
  });

  it('price saved but the event is missing: saving the same price again within 24 hours queues it once, emailed true', async () => {
    const at = hoursAgo(1).replace('Z', '+00:00');
    Object.assign(line('line-ess'), priced(at));
    const first = await quote('line-ess', { total: 40000 });
    expect(first.body.data).toMatchObject({ updated: true, emailed: true });
    const version = new Date(at).toISOString();
    expect(db.outbound_events).toEqual([
      expect.objectContaining({
        event_type: 'WEB_ENQUIRY_QUOTED', aggregate_id: 'line-ess', idempotency_key: `enquiry-quote:line-ess:${version}`,
        payload: { lineId: 'line-ess', intakeId: 'intake-e', updated: false, version },
      }),
    ]);
    expect((await quote('line-ess', { total: 40000 })).body.data.emailed).toBe(false);
    expect(db.outbound_events).toHaveLength(1);
    expect(line('line-ess').quoted_at).toBe(at);
  });

  it('the email failed to queue: Send again from the same old page queues it once; a different price is still 409', async () => {
    line('line-out').seller_notified_at = SENT_AT;
    const send = (total: number) =>
      enquiriesService.quoteEnquiry(sellerListingActor(sellerActor), { kind: 'SELLER', sellerId: 'seller-out1' }, 'line-out', { total, expectedQuotedAt: null });
    vi.spyOn(outboxService, 'enqueue').mockRejectedValueOnce(new Error('queue down'));
    await expect(send(39000)).rejects.toThrow('queue down');
    expect(line('line-out')).toMatchObject({ line_status: 'QUOTED', quote_total: 39000 });
    expect(db.outbound_events).toHaveLength(0);
    await expect(send(39000)).resolves.toMatchObject({ emailed: true });
    expect(db.outbound_events).toHaveLength(1);
    expect(activityCalls('ESS_ENQUIRY_QUOTED')).toEqual([
      expect.objectContaining({ actorKind: 'SELLER', sellerId: 'seller-out1', details: { lineId: 'line-out', total: 39000, requeued: true } }),
    ]);
    await expect(send(38000)).rejects.toMatchObject({ statusCode: 409, message: 'This enquiry changed, reload it.' });
    expect(line('line-out').quote_total).toBe(39000);
    expect(db.outbound_events).toHaveLength(1);
  });

  it('two retries at the same time queue one event only', async () => {
    Object.assign(line('line-ess'), priced(hoursAgo(1)));
    const retry = () => enquiriesService.quoteEnquiry(sellerListingActor(sellerActor), { kind: 'ALL' }, 'line-ess', { total: 40000 });
    const both = await Promise.all([retry(), retry()]);
    expect(both.map((r) => r.emailed)).toEqual([true, true]); // both found it missing; the unique key keeps one
    expect(db.outbound_events).toHaveLength(1);
  });

  it('a missing event of a re-price is queued as an updated price', async () => {
    Object.assign(line('line-ess'), priced(hoursAgo(1)));
    db.outbound_events = [{ event_type: 'WEB_ENQUIRY_QUOTED', aggregate_type: 'WEB_INTAKE_ITEM', aggregate_id: 'line-ess', idempotency_key: 'enquiry-quote:line-ess:older' }];
    expect((await quote('line-ess', { total: 40000 })).body.data.emailed).toBe(true);
    expect(db.outbound_events[1].payload.updated).toBe(true);
  });

  it('a price older than 24 hours is not queued again', async () => {
    Object.assign(line('line-ess'), priced(hoursAgo(25)));
    expect((await quote('line-ess', { total: 40000 })).body.data.emailed).toBe(false);
    expect(db.outbound_events).toHaveLength(0);
  });

  it('the same price again with the event present -> no new event, emailed false', async () => {
    expect((await quote('line-ess', { total: 40000 })).status).toBe(200);
    const same = await quote('line-ess', { total: 40000 });
    expect(same.body.data).toMatchObject({ updated: true, emailed: false });
    expect(db.outbound_events).toHaveLength(1);
  });

  it('sellerNotifiedVia: AUTO when notified_by is null, STAFF when set, null when not notified', async () => {
    line('line-out').seller_notified_at = SENT_AT;
    Object.assign(line('line-out2'), { seller_notified_at: SENT_AT, seller_notified_by: 'ess-staff-user' });
    const list = (await signed('get', `${BASE}/enquiries`)).body.data.enquiries as any[];
    const via = (id: string) => list.find((e) => e.lineId === id).sellerNotifiedVia;
    expect(via('line-out')).toBe('AUTO');
    expect(via('line-out2')).toBe('STAFF');
    expect(via('line-ess')).toBeNull();
  });
});

describe('R2.3 staff quote: optional expectedQuotedAt', () => {
  const current = '2026-12-09T05:00:00+00:00';
  const priced = () => Object.assign(line('line-ess'), { line_status: 'QUOTED', quote_total: 40000, quoted_at: current, quoted_via: 'SELLER' });

  it.each(['2026-12-09T04:00:00Z', null])('an old value (%s) -> 409 as for sellers, the price kept', async (expectedQuotedAt) => {
    priced();
    const res = await quote('line-ess', { total: 38000, expectedQuotedAt });
    expect(res.status).toBe(409);
    expect(res.body.error.message).toBe('This enquiry changed, reload it.');
    expect(line('line-ess').quote_total).toBe(40000);
    expect(db.outbound_events).toHaveLength(0);
  });

  it('the current value saves; absent saves over any price; not a time -> 422', async () => {
    priced();
    expect((await quote('line-ess', { total: 38000, expectedQuotedAt: 'yesterday' })).status).toBe(422);
    expect((await quote('line-ess', { total: 38000, expectedQuotedAt: current })).status).toBe(200);
    expect((await quote('line-ess', { total: 37000 })).status).toBe(200);
    expect(line('line-ess').quote_total).toBe(37000);
  });
});
