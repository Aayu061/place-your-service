import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import app from '../src/app.js';
import { getSupabaseClient } from '../src/lib/supabase.js';
import { integrationService } from '../src/services/integration.service.js';
import { enquiriesService } from '../src/services/marketplace/enquiries.service.js';
import { handoverCustomer } from '../src/services/marketplace/handover.js';
import { TOKENS, installSellerDb, signedSend, type Row, type SellerFake } from './helpers/sellerFakeDb.js';

vi.mock('../src/lib/supabase.js', () => ({ getSupabaseClient: vi.fn() }));

/**
 * S14 R2.3 Task 3: what a seller may read. sel-1 (TOKENS.owner) is the seller under test, sel-5 another active one,
 * sel-2 suspended, sel-3 pending, sel-4 rejected.
 */

const ROOT = '/api/v1/ess/seller';
const SUSPENDED_TEXT = 'Your seller account is suspended. Customer details are not available.';
const LINE_KEYS = [
  'closeReason', 'customer', 'customerRemoved', 'intakeNumber', 'late', 'lineId', 'listedPrice', 'notes', 'priceDueAt', 'productId', 'productName',
  'quantity', 'quote', 'receivedAt', 'sentAt', 'status',
];
const CUSTOMER_KEYS = ['area', 'city', 'message', 'name', 'phone', 'pincode'];

let fake: SellerFake;
beforeEach(() => {
  vi.stubEnv('SELLER_PORTAL_ENABLED', 'true');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-07T06:00:00Z')); // Monday 11:30 IST
  fake = installSellerDb();
  fake.db.web_intake_items = [];
  integrationService.clearCache();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const intake = (n: string, over: Row = {}): Row => ({
  id: `intake-${n}`, intake_number: `WEB-${n}`, tracking_code: `ESS-TRACK-${n}`, kind: 'PRODUCT_ENQUIRY', status: 'APPROVED',
  contact_name: 'Priya Shah', contact_phone: '9820011122', contact_email: 'priya@example.com', area: 'Chembur',
  address_line: '12 Palm Road', landmark: 'Near the temple', city: 'Mumbai', pincode: '400071', message: 'Call after 6 pm',
  created_at: '2026-12-04T05:00:00Z', reviewed_at: '2026-12-04T06:00:00Z', privacy_notice_version: '2026-12-01', ...over,
});

function addLine(id: string, over: Row = {}, intakeOver: Row = {}): Row {
  const i = intake(id, intakeOver);
  const row: Row = {
    id, intake_id: i.id, line_no: 1, item_type: 'PRODUCT', product_id: 'acme-split-15', seller_id: 'sel-1', item_name: `AC ${id}`,
    quantity: 1, notes: null, line_status: 'QUOTE_PENDING', price_snapshot: { total: 39000 }, quote_total: null, quote_note: null,
    quoted_at: null, quoted_by: null, quoted_via: null, seller_notified_at: '2026-12-04T07:00:00+00:00', seller_notified_by: null,
    close_reason: null, close_note: null, customer_removed_at: null, customer_removed_by: null, created_at: '2026-12-04T05:00:00Z', intake: i, ...over,
  };
  fake.db.web_intake_items.push(row);
  return row;
}

const get = (path: string, token: string = TOKENS.owner) => signedSend('GET', `${ROOT}${path}`, app, request, { token });
const ids = async (path: string, token?: string): Promise<string[]> => {
  const res = await get(path, token);
  expect(res.status).toBe(200);
  return res.body.data.enquiries.map((e: Row) => e.lineId);
};

describe('GET /enquiries: which lines', () => {
  it("lists only this seller's handed-over lines of approved enquiries", async () => {
    addLine('mine');
    addLine('theirs', { seller_id: 'sel-5' });
    addLine('not-sent', { seller_notified_at: null });
    addLine('not-approved', {}, { status: 'PENDING_REVIEW' });
    addLine('service', { item_type: 'SERVICE' });
    expect(await ids('/enquiries')).toEqual(['mine']);
    expect(await ids('/enquiries', TOKENS.otherSeller)).toEqual(['theirs']);
  });

  it('each tab has its own statuses; no tab -> waiting', async () => {
    addLine('w');
    addLine('s', { line_status: 'QUOTED', quote_total: 40000, quoted_at: '2026-12-05T05:00:00+00:00', quoted_via: 'SELLER' });
    addLine('sold', { line_status: 'FULFILLED' });
    addLine('lost', { line_status: 'CANCELLED', close_reason: 'OTHER' });
    expect(await ids('/enquiries')).toEqual(['w']);
    expect(await ids('/enquiries?tab=waiting')).toEqual(['w']);
    expect(await ids('/enquiries?tab=sent')).toEqual(['s']);
    expect((await ids('/enquiries?tab=closed')).sort()).toEqual(['lost', 'sold']);
  });

  it('waiting: oldest hand-over first; sent and closed: newest first; line id breaks ties', async () => {
    for (const [status, prefix] of [['QUOTE_PENDING', 'w'], ['QUOTED', 's'], ['FULFILLED', 'c']]) {
      addLine(`${prefix}-new`, { line_status: status, seller_notified_at: '2026-12-05T07:00:00+00:00' });
      addLine(`${prefix}-b`, { line_status: status });
      addLine(`${prefix}-a`, { line_status: status });
    }
    expect(await ids('/enquiries?tab=waiting')).toEqual(['w-a', 'w-b', 'w-new']);
    expect(await ids('/enquiries?tab=sent')).toEqual(['s-new', 's-a', 's-b']);
    expect(await ids('/enquiries?tab=closed')).toEqual(['c-new', 'c-a', 'c-b']);
  });

  it('20 a page, hasMore true at 21', async () => {
    for (let n = 1; n <= 20; n += 1) addLine(`l${String(n).padStart(2, '0')}`);
    let res = await get('/enquiries');
    expect(res.body.data).toMatchObject({ page: 1, hasMore: false });
    expect(res.body.data.enquiries).toHaveLength(20);
    addLine('l21');
    res = await get('/enquiries');
    expect(res.body.data).toMatchObject({ page: 1, hasMore: true });
    expect(res.body.data.enquiries).toHaveLength(20);
    res = await get('/enquiries?page=2');
    expect(res.body.data).toMatchObject({ page: 2, hasMore: false });
    expect(res.body.data.enquiries.map((e: Row) => e.lineId)).toEqual(['l21']);
  });

  it('unknown tab or page 0 -> 422; a sellerId in the query changes nothing', async () => {
    addLine('mine');
    addLine('theirs', { seller_id: 'sel-5' });
    for (const q of ['?tab=all', '?page=0', '?page=x']) expect((await get(`/enquiries${q}`)).status, q).toBe(422);
    expect(await ids('/enquiries?sellerId=sel-5&seller_id=sel-5')).toEqual(['mine']);
  });
});

describe('GET /enquiries: which fields', () => {
  it('has exactly the SellerEnquiryLine keys and exactly the HandoverCustomer keys', async () => {
    addLine('l1', {
      quantity: 2, notes: 'Installation needed', line_status: 'QUOTED', quote_total: '40000', quote_note: 'Fitting extra',
      quoted_at: '2026-12-05T05:00:00+00:00', quoted_via: 'STAFF', quoted_by: 'staff-secret-id',
    });
    const res = await get('/enquiries?tab=sent');
    expect(res.headers['cache-control']).toBe('no-store');
    const [line] = res.body.data.enquiries;
    expect(Object.keys(res.body.data).sort()).toEqual(['enquiries', 'hasMore', 'page']);
    expect(Object.keys(line).sort()).toEqual(LINE_KEYS);
    expect(Object.keys(line.customer).sort()).toEqual(CUSTOMER_KEYS);
    expect(line).toEqual({
      lineId: 'l1', intakeNumber: 'WEB-l1', receivedAt: '2026-12-04T05:00:00Z', sentAt: '2026-12-04T07:00:00+00:00',
      productId: 'acme-split-15', productName: 'AC l1', quantity: 2, notes: 'Installation needed', status: 'QUOTED', listedPrice: 39000,
      quote: { total: 40000, note: 'Fitting extra', at: '2026-12-05T05:00:00+00:00', via: 'STAFF' },
      priceDueAt: null, late: false, closeReason: null, customerRemoved: false,
      customer: { name: 'Priya Shah', phone: '9820011122', area: 'Chembur', city: 'Mumbai', pincode: '400071', message: 'Call after 6 pm' },
    });
  });

  it("the raw body holds none of: tracking code, landmark, contact email, close_note text, the other seller's product, staff ids", async () => {
    addLine('mine', { close_note: 'STAFF-PRIVATE-NOTE', seller_notified_by: 'staff-secret-id', quoted_by: 'staff-secret-id' });
    addLine('closed', { line_status: 'FULFILLED', close_note: 'STAFF-PRIVATE-NOTE' });
    addLine('rival', { seller_id: 'sel-5', item_name: 'RIVAL-PRODUCT' });
    for (const tab of ['waiting', 'closed']) {
      const raw = (await get(`/enquiries?tab=${tab}`)).text;
      for (const s of ['ESS-TRACK', 'Near the temple', 'priya@example.com', 'STAFF-PRIVATE-NOTE', 'staff-secret-id', 'RIVAL-PRODUCT', '12 Palm Road']) {
        expect(raw, `${tab}: ${s}`).not.toContain(s);
      }
    }
  });

  it('the database is never asked for the tracking code, landmark or staff note', async () => {
    addLine('mine');
    const client = vi.mocked(getSupabaseClient)() as any;
    const selects: string[] = [];
    const from = client.from;
    client.from = (t: string) => {
      const q = from(t);
      const select = q.select;
      q.select = (columns: string) => {
        if (t === 'web_intake_items') selects.push(columns);
        return select(columns);
      };
      return q;
    };
    await get('/enquiries');
    await get('/overview');
    expect(selects).toHaveLength(2);
    // without this column a removed customer would silently show again
    expect(selects[0]).toContain('customer_removed_at');
    for (const s of selects) {
      expect(s).not.toMatch(/tracking_code|landmark|close_note|_by\b|\*/);
      // without !inner PostgREST keeps a line whose enquiry is not approved (the fake database would not)
      expect(s).toContain('web_intakes!inner(');
    }
  });

  it('address_line is the area only for a PRODUCT_ENQUIRY without an area', async () => {
    addLine('ac', {}, { area: null });
    addLine('basket', {}, { area: null, kind: 'BASKET' });
    const res = await get('/enquiries');
    const area = Object.fromEntries(res.body.data.enquiries.map((e: Row) => [e.lineId, e.customer.area]));
    expect(area).toEqual({ ac: '12 Palm Road', basket: null });
  });

  it('the email stays out while the consent gates are closed', () => {
    expect(Object.keys(handoverCustomer(intake('x') as any)).sort()).toEqual(CUSTOMER_KEYS);
  });

  it('CANCELLED -> customer null; FULFILLED -> customer present', async () => {
    addLine('sold', { line_status: 'FULFILLED' });
    addLine('lost', { line_status: 'CANCELLED', close_reason: 'CUSTOMER_NOT_INTERESTED' });
    const res = await get('/enquiries?tab=closed');
    const by = Object.fromEntries(res.body.data.enquiries.map((e: Row) => [e.lineId, e]));
    expect(by.lost.customer).toBeNull();
    expect(by.lost.closeReason).toBe('CUSTOMER_NOT_INTERESTED');
    expect(by.sold.customer.phone).toBe('9820011122');
    for (const s of ['Priya Shah', '9820011122']) expect(JSON.stringify(by.lost)).not.toContain(s);
  });

  it('not taken: no line note and no quote note (free text can name the customer); sold keeps both', async () => {
    const texts = { notes: 'Ring Priya on 9820011122', quote_total: 40000, quote_note: 'Priya wants Sunday', quoted_at: '2026-12-05T05:00:00+00:00' };
    addLine('lost', { ...texts, line_status: 'CANCELLED', close_reason: 'OTHER' });
    addLine('sold', { ...texts, line_status: 'FULFILLED' });
    const res = await get('/enquiries?tab=closed');
    const by = Object.fromEntries(res.body.data.enquiries.map((e: Row) => [e.lineId, e]));
    expect(by.lost).toMatchObject({ notes: null, quote: { total: 40000, note: null }, customer: null });
    expect(JSON.stringify(by.lost)).not.toContain('Priya');
    expect(by.sold).toMatchObject({ notes: texts.notes, quote: { note: texts.quote_note } });
  });

  it('priceDueAt is two working days after the hand-over; late from then on, also once escalated', async () => {
    addLine('due');
    const line = async () => (await get('/enquiries')).body.data.enquiries[0];
    const first = await line();
    expect(first.late).toBe(false);
    expect(new Date(first.priceDueAt).getTime()).toBeGreaterThan(Date.now());
    vi.setSystemTime(new Date(new Date(first.priceDueAt).getTime() + 60_000));
    expect((await line()).late).toBe(true);
    vi.setSystemTime(new Date('2027-01-15T06:00:00Z'));
    expect((await line()).late).toBe(true);
  });
});

describe('GET /overview', () => {
  it("counts this seller's waiting lines that were handed over", async () => {
    addLine('escalated', { seller_notified_at: '2026-11-02T07:00:00+00:00' });
    addLine('overdue', { seller_notified_at: '2026-12-02T07:00:00+00:00' });
    addLine('on-time', { seller_notified_at: '2026-12-07T05:00:00+00:00' });
    addLine('sent', { line_status: 'QUOTED' });
    addLine('not-sent', { seller_notified_at: null });
    addLine('not-approved', {}, { status: 'PENDING_REVIEW' });
    addLine('theirs', { seller_id: 'sel-5' });
    const res = await get('/overview?sellerId=sel-5');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.data).toEqual({ enquiries: { waiting: 3, overdue: 1, escalated: 1 }, listings: { live: 1, waiting: 0, drafts: 0 }, unread: 0 });
  });
});

describe('a seller that is not ACTIVE', () => {
  it.each([
    ['suspended', 'sel-2', TOKENS.suspended, SUSPENDED_TEXT],
    ['pending', 'sel-3', TOKENS.pending, 'Your seller account is not active.'],
    ['rejected', 'sel-4', TOKENS.rejected, 'Your seller account is not active.'],
  ])('%s: /enquiries 403 with no customer data, /overview 200 with counts only', async (_name, sellerId, token, message) => {
    addLine('held', { seller_id: sellerId });
    for (const tab of ['waiting', 'sent', 'closed']) {
      const res = await get(`/enquiries?tab=${tab}`, token);
      expect(res.status).toBe(403);
      expect(res.body.error.message).toBe(message);
      for (const s of ['Priya', '9820011122', 'WEB-held']) expect(res.text).not.toContain(s);
    }
    const overview = await get('/overview', token);
    expect(overview.status).toBe(200);
    expect(overview.body.data).toEqual({
      enquiries: { waiting: 1, overdue: expect.any(Number), escalated: expect.any(Number) },
      // only the suspended seller has a live product in the fixtures; pending and rejected have none
      listings: { live: sellerId === 'sel-2' ? 1 : 0, waiting: 0, drafts: 0 },
      unread: 0,
    });
    expect(overview.text).not.toContain('Priya');
  });

  it('suspended: the exact suspended sentence; after reactivation the same line is back', async () => {
    addLine('held', { seller_id: 'sel-2' });
    expect((await get('/enquiries', TOKENS.suspended)).body.error.message).toBe(SUSPENDED_TEXT);
    fake.db.sellers.find((s) => s.id === 'sel-2')!.status = 'ACTIVE';
    expect(await ids('/enquiries', TOKENS.suspended)).toEqual(['held']);
  });
});

/* ------------------------------------------------------------------ Task 4: price and close */

const NOTE_REFUSED = 'Links, email addresses and payment IDs are not allowed in this note.';
const LIMIT_TEXT = 'You changed this price 3 times today. Try again tomorrow or call ESS.';
const post = (path: string, body: unknown, token: string = TOKENS.owner) => signedSend('POST', `${ROOT}${path}`, app, request, { token, body });
const quote = (id: string, body: Row) => post(`/enquiries/${id}/quote`, { note: null, expectedQuotedAt: null, ...body });
const close = (id: string, body: unknown) => post(`/enquiries/${id}/close`, body);
const row = (id: string) => fake.db.web_intake_items.find((r) => r.id === id)!;
const events = () => (fake.db.outbound_events ?? []) as Row[];
const written = () => structuredClone({ i: fake.db.web_intake_items, e: events(), a: fake.db.activity_logs });
const later = (minutes: number) => vi.setSystemTime(new Date(Date.now() + minutes * 60_000));
const messages = (res: any): string[] => res.body.error.details.map((d: Row) => d.message);
/** One price save a minute after the last, from the page as it is now. */
const reprice = async (id: string, total: number) => {
  later(1);
  return quote(id, { total, expectedQuotedAt: row(id).quoted_at });
};
const staffPost = (path: string, body: unknown) => {
  fake.db.integration_client_keys[0].integration_clients.scopes = ['seller:access', 'admin:access'];
  integrationService.clearCache();
  fake.db.app_role_grants.push({ id: 'g-ess', profile_id: 'u-ess', role: 'ESS_STAFF', revoked_at: null });
  return signedSend('POST', `/api/v1/ess/admin${path}`, app, request, { token: TOKENS.essStaff, body });
};

describe('POST /enquiries/:lineId/quote', () => {
  it('line QUOTED, quoted_via SELLER, one WEB_ENQUIRY_QUOTED event; no note text in the event or activity', async () => {
    addLine('l1');
    const res = await quote('l1', { total: 40000, note: 'Priya pays on fitting' });
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.data).toEqual({ lineId: 'l1', status: 'QUOTED', updated: false, emailed: true });
    expect(row('l1')).toMatchObject({ line_status: 'QUOTED', quote_total: 40000, quote_note: 'Priya pays on fitting', quoted_via: 'SELLER', quoted_by: 'u-owner' });
    expect(events()).toEqual([expect.objectContaining({ event_type: 'WEB_ENQUIRY_QUOTED', aggregate_id: 'l1' })]);
    expect(fake.db.activity_logs).toHaveLength(1);
    expect(JSON.stringify([events(), fake.db.activity_logs])).not.toContain('Priya');
  });

  it('expectedQuotedAt is required and an ISO time or null; a price is required', async () => {
    addLine('l1');
    const before = written();
    for (const body of [{ total: 40000 }, { total: 40000, expectedQuotedAt: 'yesterday' }, { expectedQuotedAt: null }, { total: 0, expectedQuotedAt: null }]) {
      expect((await post('/enquiries/l1/quote', body)).status, JSON.stringify(body)).toBe(422);
    }
    expect(written()).toEqual(before);
  });

  it('the staff price changed after the page was opened -> 409, staff price kept', async () => {
    addLine('l1', { line_status: 'QUOTED', quote_total: 41000, quoted_at: '2026-12-07T05:00:00+00:00', quoted_via: 'STAFF' });
    const before = written();
    for (const expectedQuotedAt of [null, '2026-12-05T05:00:00Z']) {
      const res = await quote('l1', { total: 39000, expectedQuotedAt });
      expect(res.status).toBe(409);
      expect(res.body.error.message).toBe('This enquiry changed, reload it.');
    }
    expect(written()).toEqual(before);
  });

  it.each([
    'pay at https://x.y', 'HTTP://pay', 'www.shop.example', 'name@okbank', 'see mysite.in',
    'bit.ly/abc', 'goo.gl/x', 'forms.gle/x', 'coolco.shop/pay', 'shop.xyz', 'hxxp://a.app',
    'name\uFF20okbank', // full-width @
    'mysite\uFF0Ecom', // full-width dot
    'mysite.c\u200Bom', 'mysite\u00AD.in', // zero-width space, soft hyphen
  ])('note "%s" -> 422', async (note) => {
    addLine('l1');
    const before = written();
    const res = await quote('l1', { total: 40000, note });
    expect(res.status).toBe(422);
    expect(messages(res)).toContain(NOTE_REFUSED);
    expect(written()).toEqual(before);
  });

  it.each(['1½ ton', 'Rs.500/unit', 'sq.ft/unit', '9 a.m. to 6 p.m.', 'Ｂlue\u200B one'])('note "%s" is accepted and stored as typed', async (note) => {
    addLine('l1');
    expect((await quote('l1', { total: 40000, note })).status).toBe(200);
    expect(row('l1').quote_note).toBe(note);
  });

  it('note "1.5 ton, fitting ₹1,500 extra. Call 98200 12345" is accepted; 501 characters are not', async () => {
    addLine('l1');
    expect((await quote('l1', { total: 40000, note: 'x'.repeat(501) })).status).toBe(422);
    expect((await quote('l1', { total: 40000, note: '1.5 ton, fitting ₹1,500 extra. Call 98200 12345' })).status).toBe(200);
  });
});

describe('seller price change limit', () => {
  it('the fourth change within 24 hours -> 409 PRICE_CHANGE_LIMIT, nothing saved; staff can still change it; free after 24 hours', async () => {
    addLine('l1');
    for (const total of [40000, 39000, 38000, 37000]) expect((await reprice('l1', total)).status, String(total)).toBe(200);
    const before = written();
    const res = await reprice('l1', 36000);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'PRICE_CHANGE_LIMIT', message: LIMIT_TEXT });
    expect(written()).toEqual(before);
    later(1);
    expect((await staffPost('/enquiries/l1/quote', { total: 35000 })).status).toBe(200);
    expect(row('l1')).toMatchObject({ quote_total: 35000, quoted_via: 'STAFF' });
    later(24 * 60 + 1);
    expect((await reprice('l1', 34000)).status).toBe(200);
  });

  /** Four price events of `l1` in the last day, none for its current price time: e.g. saved by staff. */
  const atLimit = () => {
    addLine('l1', { line_status: 'QUOTED', quote_total: 40000, quote_note: null, quoted_at: '2026-12-07T05:30:00+00:00', quoted_via: 'STAFF' });
    fake.db.outbound_events = [1, 2, 3, 4].map((n) => ({
      event_type: 'WEB_ENQUIRY_QUOTED', aggregate_type: 'WEB_INTAKE_ITEM', aggregate_id: 'l1', idempotency_key: `earlier-${n}`,
      created_at: `2026-12-07T0${n}:00:00.000Z`,
    }));
  };

  it('staff and requeued events count; events of another line or older than 24 hours do not', async () => {
    atLimit();
    expect((await reprice('l1', 39000)).status).toBe(409);
    fake.db.outbound_events[0].aggregate_id = 'other-line';
    fake.db.outbound_events[1].created_at = '2026-12-06T05:00:00.000Z';
    expect((await reprice('l1', 39000)).status).toBe(200);
  });

  it('the same price again is never blocked: a missing email is queued, a queued one answers emailed false', async () => {
    atLimit();
    const save = () => quote('l1', { total: 40000, expectedQuotedAt: null });
    const first = await save();
    expect(first.status).toBe(200);
    expect(first.body.data.emailed).toBe(true);
    expect(events()).toHaveLength(5);
    const second = await save();
    expect(second.status).toBe(200);
    expect(second.body.data.emailed).toBe(false);
    expect(events()).toHaveLength(5);
  });
});

describe('POST /enquiries/:lineId/close', () => {
  it('SOLD -> FULFILLED; NOT_TAKEN with a reason -> CANCELLED; no note text in the activity', async () => {
    addLine('sold');
    addLine('lost');
    addLine('other');
    expect((await close('sold', { result: 'SOLD' })).body.data).toEqual({ lineId: 'sold', status: 'FULFILLED' });
    expect((await close('lost', { result: 'NOT_TAKEN', reason: 'CUSTOMER_NOT_INTERESTED' })).body.data).toEqual({ lineId: 'lost', status: 'CANCELLED' });
    expect((await close('other', { result: 'NOT_TAKEN', reason: 'OTHER', note: 'Priya moved away' })).status).toBe(200);
    expect(row('lost')).toMatchObject({ line_status: 'CANCELLED', close_reason: 'CUSTOMER_NOT_INTERESTED' });
    expect(row('other')).toMatchObject({ line_status: 'CANCELLED', close_reason: 'OTHER', close_note: 'Priya moved away' });
    expect(fake.db.activity_logs).toHaveLength(3);
    expect(JSON.stringify(fake.db.activity_logs)).not.toContain('Priya');
  });

  describe('a close note on a line that already has one', () => {
    const sellerCloses = async (old: string | null, note?: string) => {
      addLine('l1', { close_note: old });
      expect((await close('l1', { result: 'NOT_TAKEN', reason: 'CUSTOMER_NOT_INTERESTED', note })).status).toBe(200);
      return row('l1').close_note as string | null;
    };

    it('seller: the old note is kept and the seller note is added under it', async () => {
      expect(await sellerCloses('Called twice', 'Bought elsewhere')).toBe('Called twice\nSeller: Bought elsewhere');
    });

    it('seller: no old note -> the note as typed; no new note -> the old note stays', async () => {
      expect(await sellerCloses(null, 'Bought elsewhere')).toBe('Bought elsewhere');
      fake.db.web_intake_items = [];
      expect(await sellerCloses('Called twice')).toBe('Called twice');
    });

    // the database allows 500 characters; "\nSeller: " takes 9 of them
    it.each([
      [480, 'n'.repeat(11)],
      [490, 'n'],
    ])('seller: after an old note of %i characters only the seller part is shortened', async (length, kept) => {
      const saved = await sellerCloses('o'.repeat(length), 'n'.repeat(500));
      expect(saved).toBe(`${'o'.repeat(length)}\nSeller: ${kept}`);
      expect(saved).toHaveLength(500);
    });

    it.each([491, 500])('seller: no room after an old note of %i characters -> the old note alone', async (length) => {
      expect(await sellerCloses('o'.repeat(length), 'Bought elsewhere')).toBe('o'.repeat(length));
    });

    it('seller: shortening never splits an emoji (the database counts characters, not UTF-16 units)', async () => {
      expect(await sellerCloses('o'.repeat(489), '😀😀😀')).toBe(`${'o'.repeat(489)}\nSeller: 😀😀`);
    });

    it('staff: the close note still replaces the old one', async () => {
      addLine('l1', { close_note: 'Called twice' });
      expect((await staffPost('/enquiries/l1/close', { result: 'SOLD', note: 'Delivered' })).status).toBe(200);
      expect(row('l1').close_note).toBe('Delivered');
    });
  });

  it('OTHER without a note, a staff reason, a missing reason, a reason with SOLD -> 422, nothing written', async () => {
    addLine('l1');
    const before = written();
    for (const note of [undefined, null, '   ']) {
      const res = await close('l1', { result: 'NOT_TAKEN', reason: 'OTHER', note });
      expect(res.status).toBe(422);
      expect(messages(res)).toContain('Write a short note for ESS');
    }
    for (const body of [
      { result: 'NOT_TAKEN', reason: 'SELLER_NO_RESPONSE', note: 'x' },
      { result: 'NOT_TAKEN' },
      { result: 'SOLD', reason: 'OTHER' },
      { result: 'NOT_TAKEN', reason: 'OTHER', note: 'x'.repeat(501) },
    ]) {
      expect((await close('l1', body)).status, JSON.stringify(body)).toBe(422);
    }
    expect(written()).toEqual(before);
  });
});

describe('POST price and close: what is out of reach', () => {
  it("another seller's line, an unknown line and a line not handed over -> 404 and nothing written", async () => {
    addLine('theirs', { seller_id: 'sel-5' });
    addLine('not-sent', { seller_notified_at: null });
    // not handed over is 404 before "not approved" is told
    addLine('not-sent-pending', { seller_notified_at: null }, { status: 'PENDING_REVIEW' });
    const before = written();
    // the same answer for all of them: a seller must not learn that another seller's line id exists
    const answer = (res: any) => {
      const { requestId: _r, timestamp: _t, ...error } = res.body.error;
      return { status: res.status, success: res.body.success, error };
    };
    const notFound = { status: 404, success: false, error: { code: 'NOT_FOUND', message: 'Enquiry not found' } };
    for (const id of ['theirs', 'unknown', 'not-sent', 'not-sent-pending']) {
      expect(answer(await quote(id, { total: 40000 })), `quote ${id}`).toEqual(notFound);
      expect(answer(await close(id, { result: 'SOLD' })), `close ${id}`).toEqual(notFound);
    }
    expect(written()).toEqual(before);
  });

  it('a closed line -> 409 for both', async () => {
    addLine('sold', { line_status: 'FULFILLED' });
    addLine('lost', { line_status: 'CANCELLED', close_reason: 'OTHER' });
    const before = written();
    for (const id of ['sold', 'lost']) {
      expect((await quote(id, { total: 40000 })).status).toBe(409);
      expect((await close(id, { result: 'SOLD' })).status).toBe(409);
    }
    expect(written()).toEqual(before);
  });

  it('a sellerId, quotedVia or status in either body -> 422', async () => {
    addLine('l1');
    const before = written();
    for (const extra of [{ sellerId: 'sel-5' }, { quotedVia: 'STAFF' }, { status: 'FULFILLED' }]) {
      expect((await quote('l1', { total: 40000, ...extra })).status, JSON.stringify(extra)).toBe(422);
      expect((await close('l1', { result: 'SOLD', ...extra })).status, JSON.stringify(extra)).toBe(422);
    }
    expect(written()).toEqual(before);
  });

  it('there is no seller route for handover, handover-text or note', async () => {
    addLine('l1');
    expect((await post('/enquiries/l1/handover', {})).status).toBe(404);
    expect((await get('/enquiries/l1/handover-text')).status).toBe(404);
    expect((await post('/enquiries/l1/note', { note: 'x' })).status).toBe(404);
    expect(row('l1').close_note).toBeNull();
  });

  it('admin and seller routes reach the same quoteEnquiry and closeEnquiry', async () => {
    const quoted = vi.spyOn(enquiriesService, 'quoteEnquiry');
    const closed = vi.spyOn(enquiriesService, 'closeEnquiry');
    addLine('l1');
    expect((await quote('l1', { total: 40000 })).status).toBe(200);
    expect((await staffPost('/enquiries/l1/quote', { total: 39000 })).status).toBe(200);
    expect((await close('l1', { result: 'SOLD' })).status).toBe(200);
    addLine('l2');
    expect((await staffPost('/enquiries/l2/close', { result: 'SOLD' })).status).toBe(200);
    const who = (spy: { mock: { calls: any[][] } }) => spy.mock.calls.map(([actor, scope]) => [actor.kind, scope]);
    const both = [['SELLER', { kind: 'SELLER', sellerId: 'sel-1' }], ['STAFF', { kind: 'ALL' }]];
    expect(who(quoted)).toEqual(both);
    expect(who(closed)).toEqual(both);
  });
});

/* ------------------------------------------------------------------ R2.4 Task 6: remove the customer details */

const OPEN_TEXT = "Close this seller's other lines of this enquiry first.";
const NOT_PASSED = 'This enquiry was not passed to a seller.';
/** Every piece of the customer in the fixtures, and the free text of the removed lines. */
const SECRETS = [
  'Priya', 'Shah', '9820011122', 'priya@example.com', '12 Palm Road', 'Chembur', '400071', 'Near the temple', 'Call after 6 pm',
  'LINE-NOTE', 'QUOTE-NOTE',
];
const remove = (id: string) => staffPost(`/enquiries/${id}/remove-customer`, {});
const sameEnquiry = (id: string, lineId: string, over: Row = {}) => addLine(lineId, { intake_id: `intake-${id}`, intake: intake(id), ...over });
const sold: Row = { line_status: 'FULFILLED', notes: 'LINE-NOTE', quote_total: 40000, quote_note: 'QUOTE-NOTE', quoted_at: '2026-12-05T05:00:00+00:00', quoted_via: 'SELLER' };
const removalRows = () => (fake.db.activity_logs as Row[]).filter((a) => a.action === 'ESS_ENQUIRY_CUSTOMER_REMOVED');

describe('POST admin /enquiries/:lineId/remove-customer', () => {
  it('SOLD: every line of the same seller in the same enquiry is stamped; the seller gets customer, notes and quote.note null and customerRemoved true', async () => {
    addLine('a', sold);
    sameEnquiry('a', 'b', { ...sold, line_no: 2 });
    sameEnquiry('a', 'lost', { ...sold, line_no: 3, line_status: 'CANCELLED', close_reason: 'OTHER' });
    sameEnquiry('a', 'never-sent', { ...sold, line_no: 4, line_status: 'CANCELLED', close_reason: 'OTHER', seller_notified_at: null });
    addLine('elsewhere', sold);
    const res = await remove('b');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(Object.keys(res.body.data).sort()).toEqual(['lineId', 'lineIds', 'removedAt']);
    expect(res.body.data).toMatchObject({ lineId: 'b', removedAt: new Date().toISOString() });
    expect([...res.body.data.lineIds].sort()).toEqual(['a', 'b', 'lost', 'never-sent']);
    for (const id of ['a', 'b', 'lost', 'never-sent']) {
      expect(row(id), id).toMatchObject({ customer_removed_at: res.body.data.removedAt, customer_removed_by: 'u-ess' });
    }
    expect(row('elsewhere').customer_removed_at ?? null).toBeNull();
    // the stored data stays: ESS keeps its copy
    expect(row('a')).toMatchObject({ notes: 'LINE-NOTE', quote_note: 'QUOTE-NOTE', line_status: 'FULFILLED' });
    expect(row('a').intake.contact_phone).toBe('9820011122');

    row('elsewhere').line_status = 'CANCELLED'; // keeps the other enquiry out of the text checks below
    row('elsewhere').intake = intake('elsewhere', { contact_name: 'X', contact_phone: '1', message: null, area: null, pincode: null });
    row('elsewhere').notes = row('elsewhere').quote_note = null;
    const closed = await get('/enquiries?tab=closed');
    for (const s of SECRETS) expect(closed.text, s).not.toContain(s);
    const by = Object.fromEntries(closed.body.data.enquiries.map((e: Row) => [e.lineId, e]));
    for (const id of ['a', 'b', 'lost']) {
      expect(Object.keys(by[id]).sort()).toEqual(LINE_KEYS);
      expect(by[id], id).toMatchObject({ customer: null, notes: null, quote: { total: 40000, note: null }, customerRemoved: true });
    }
    expect(by.elsewhere.customerRemoved).toBe(false);
    expect(by['never-sent']).toBeUndefined();
  });

  it('no seller answer holds the customer afterwards: every tab, quote, close, overview, activity, messages', async () => {
    addLine('a', sold);
    expect((await remove('a')).status).toBe(200);
    const answers = [
      ...(await Promise.all(['waiting', 'sent', 'closed'].map((tab) => get(`/enquiries?tab=${tab}`)))),
      await quote('a', { total: 41000, expectedQuotedAt: row('a').quoted_at }),
      await close('a', { result: 'SOLD' }),
      await close('a', { result: 'NOT_TAKEN', reason: 'OTHER', note: 'x' }),
      await get('/overview'),
      await get('/activity'),
      await get('/notifications'),
    ];
    expect(answers.map((a) => a.status)).toEqual([200, 200, 200, 409, 409, 409, 200, 200, 200]);
    for (const a of answers) for (const s of SECRETS) expect(a.text, s).not.toContain(s);
  });

  it("another seller's line in the same enquiry is not touched", async () => {
    addLine('a', sold);
    sameEnquiry('a', 'rival', { seller_id: 'sel-5', line_status: 'QUOTE_PENDING' });
    const res = await remove('a');
    expect(res.status).toBe(200);
    expect(res.body.data.lineIds).toEqual(['a']);
    expect(row('rival').customer_removed_at ?? null).toBeNull();
    const [line] = (await get('/enquiries', TOKENS.otherSeller)).body.data.enquiries;
    expect(line).toMatchObject({ lineId: 'rival', customerRemoved: false, customer: { phone: '9820011122' } });
  });

  it.each(['QUOTE_PENDING', 'QUOTED'])('an open line (%s) of this seller in this enquiry -> 409, nothing written', async (status) => {
    addLine('a', sold);
    sameEnquiry('a', 'open', { line_status: status, seller_notified_at: null });
    const before = written();
    for (const id of ['a', 'open']) {
      const res = await remove(id);
      expect(res.status, id).toBe(409);
      expect(res.body.error.message, id).toBe(OPEN_TEXT);
    }
    expect(written()).toEqual(before);
  });

  it('a second call returns the first time and writes no second activity row', async () => {
    addLine('a', sold);
    sameEnquiry('a', 'b', sold);
    const first = await remove('a');
    later(90);
    const again = await remove('b');
    expect(again.status).toBe(200);
    expect(again.body.data).toMatchObject({ lineId: 'b', removedAt: first.body.data.removedAt });
    expect([...again.body.data.lineIds].sort()).toEqual(['a', 'b']);
    expect(row('b').customer_removed_at).toBe(first.body.data.removedAt);
    expect(removalRows()).toHaveLength(1);
  });

  it("ESS's own line, or no line of this seller was ever handed over -> 409", async () => {
    addLine('ess', { ...sold, seller_id: 'sel-ess' });
    addLine('direct', { ...sold, seller_notified_at: null });
    const before = written();
    for (const id of ['ess', 'direct']) {
      const res = await remove(id);
      expect(res.status, id).toBe(409);
      expect(res.body.error.message, id).toBe(NOT_PASSED);
    }
    expect(written()).toEqual(before);
  });

  it('unknown and service lines are 404, an unapproved enquiry 409', async () => {
    addLine('service', { ...sold, item_type: 'SERVICE' });
    addLine('unapproved', sold, { status: 'PENDING_REVIEW' });
    expect((await remove('nope')).status).toBe(404);
    expect((await remove('service')).status).toBe(404);
    expect((await remove('unapproved')).status).toBe(409);
  });

  it('activity ESS_ENQUIRY_CUSTOMER_REMOVED: line id, line count and seller id, no customer data', async () => {
    addLine('a', sold);
    // the line staff clicked was never handed over itself: the row still carries the seller
    sameEnquiry('a', 'b', { ...sold, seller_notified_at: null });
    await remove('b');
    expect(removalRows()).toEqual([
      expect.objectContaining({
        entity_type: 'WEB_INTAKE', entity_id: 'intake-a', seller_id: 'sel-1', actor_profile_id: 'u-ess', actor_kind: 'PYS_STAFF',
        details: { lineId: 'b', lineCount: 2 },
      }),
    ]);
    for (const s of SECRETS) expect(JSON.stringify(removalRows()), s).not.toContain(s);
    const activity = await get('/activity');
    expect(activity.body.data.items).toEqual([expect.objectContaining({ action: 'ESS_ENQUIRY_CUSTOMER_REMOVED', who: 'ESS', subject: 'WEB-a', detail: null })]);
  });

  it('staff keep seeing the customer; the staff list gains only customerRemovedAt', async () => {
    addLine('a', sold);
    addLine('other', sold);
    const { removedAt } = (await remove('a')).body.data;
    const res = await signedSend('GET', '/api/v1/ess/admin/enquiries', app, request, { token: TOKENS.essStaff });
    const by = Object.fromEntries(res.body.data.enquiries.map((e: Row) => [e.lineId, e]));
    expect(by.a).toMatchObject({ customerRemovedAt: removedAt, notes: 'LINE-NOTE', quote: { note: 'QUOTE-NOTE' }, customer: { name: 'Priya Shah', phone: '9820011122' } });
    expect(by.other.customerRemovedAt).toBeNull();
    expect(Object.keys(by.a).sort()).toEqual([
      'closeNote', 'closeReason', 'customer', 'customerRemovedAt', 'due', 'intakeNumber', 'lineId', 'listedPrice', 'notes',
      'productId', 'productName', 'quantity', 'quote', 'quotedVia', 'receivedAt', 'seller', 'sellerNotifiedAt',
      'sellerNotifiedVia', 'status', 'trackingCode', 'waitingSince',
    ]);
  });

  it('no seller route can set or clear it', async () => {
    addLine('a', sold);
    fake.db.integration_client_keys[0].integration_clients.scopes = ['seller:access', 'admin:access'];
    integrationService.clearCache();
    expect((await post('/enquiries/a/remove-customer', {})).status).toBe(404);
    expect((await signedSend('POST', '/api/v1/ess/admin/enquiries/a/remove-customer', app, request, { token: TOKENS.owner, body: {} })).status).toBe(403);
    expect(row('a').customer_removed_at ?? null).toBeNull();
    await remove('a');
    const before = written();
    for (const res of [await quote('a', { total: 1, customerRemovedAt: null }), await close('a', { result: 'SOLD', customer_removed_at: null })]) {
      expect(res.status).toBe(422);
    }
    expect(written()).toEqual(before);
    await expect(
      enquiriesService.removeCustomer({ kind: 'SELLER' } as any, { kind: 'SELLER', sellerId: 'sel-1' }, 'a'),
    ).rejects.toThrow(/Only ESS staff/);
  });
});
