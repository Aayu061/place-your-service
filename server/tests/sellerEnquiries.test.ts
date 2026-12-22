import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import app from '../src/app.js';
import { getSupabaseClient } from '../src/lib/supabase.js';
import { integrationService } from '../src/services/integration.service.js';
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
  'closeReason', 'customer', 'intakeNumber', 'late', 'lineId', 'listedPrice', 'notes', 'priceDueAt', 'productId', 'productName',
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
    close_reason: null, close_note: null, created_at: '2026-12-04T05:00:00Z', intake: i, ...over,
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
      priceDueAt: null, late: false, closeReason: null,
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
    for (const s of selects) expect(s).not.toMatch(/tracking_code|landmark|close_note|_by\b|\*/);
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
    expect(res.body.data).toEqual({ enquiries: { waiting: 3, overdue: 1, escalated: 1 } });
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
    expect(overview.body.data).toEqual({ enquiries: { waiting: 1, overdue: expect.any(Number), escalated: expect.any(Number) } });
    expect(overview.text).not.toContain('Priya');
  });

  it('suspended: the exact suspended sentence; after reactivation the same line is back', async () => {
    addLine('held', { seller_id: 'sel-2' });
    expect((await get('/enquiries', TOKENS.suspended)).body.error.message).toBe(SUSPENDED_TEXT);
    fake.db.sellers.find((s) => s.id === 'sel-2')!.status = 'ACTIVE';
    expect(await ids('/enquiries', TOKENS.suspended)).toEqual(['held']);
  });
});
