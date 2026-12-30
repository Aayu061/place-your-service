import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import app from '../src/app.js';
import { getSupabaseClient } from '../src/lib/supabase.js';
import { integrationService } from '../src/services/integration.service.js';
import { sellerInsightsService } from '../src/services/marketplace/sellerInsights.service.js';
import { addWorkingDays, PRICE_DUE_DAYS } from '../src/services/marketplace/workingDays.js';
import { ForbiddenError } from '../src/utils/errors.js';
import { TOKENS, installSellerDb, signedSend, type Row, type SellerFake } from './helpers/sellerFakeDb.js';

vi.mock('../src/lib/supabase.js', () => ({ getSupabaseClient: vi.fn() }));

/**
 * GET /ess/seller/insights: the numbers of the seller Home. sel-1 (TOKENS.owner) is the seller under test, sel-5
 * another active one.
 */

const PATH = '/api/v1/ess/seller/insights';
const NOW = '2026-12-21T06:00:00Z'; // Monday 11:30 IST
const SENT = '2026-12-14T06:00:00+00:00'; // Monday 11:30 IST; the price is due Wednesday 11:30 IST
const DUE = '2026-12-16T06:00:00.000Z';
const BEFORE_DUE = '2026-12-15T06:00:00+00:00';
const AFTER_DUE = '2026-12-18T06:00:00+00:00';

let fake: SellerFake;
/** Tables whose reads answer with an error. */
let failing: Set<string>;
/** Every select of the call: the table and the columns. */
let selects: Array<{ table: string; columns: string; filters: string[]; orders: string[] }>;

beforeEach(() => {
  vi.stubEnv('SELLER_PORTAL_ENABLED', 'true');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW));
  fake = installSellerDb();
  fake.db.web_intake_items = [];
  failing = new Set();
  selects = [];
  const client = vi.mocked(getSupabaseClient)() as any;
  const from = client.from;
  client.from = (table: string) => {
    const q = from(table);
    const select = q.select;
    const eq = q.eq;
    const order = q.order;
    let seen: (typeof selects)[number] | undefined;
    q.select = (columns: string) => {
      seen = { table, columns, filters: [], orders: [] };
      selects.push(seen);
      return select(columns);
    };
    q.eq = (c: string, v: unknown) => {
      seen?.filters.push(`${c}=${v}`);
      return eq(c, v);
    };
    q.order = (c: string, o?: unknown) => {
      seen?.orders.push(c);
      return order(c, o);
    };
    const then = q.then;
    q.then = (res: any, rej: any) => (failing.has(table) ? Promise.resolve({ data: null, error: { message: `${table} is down` } }).then(res, rej) : then(res, rej));
    return q;
  };
  integrationService.clearCache();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

let n = 0;
/** One AC line sent to sel-1 at SENT, waiting for a price. */
function addLine(over: Row = {}, intakeOver: Row = {}): Row {
  const id = over.id ?? `line-${++n}`;
  const row: Row = {
    id, intake_id: `intake-${id}`, line_no: 1, item_type: 'PRODUCT', product_id: 'acme-split-15', seller_id: 'sel-1', item_name: 'Acme AC',
    quantity: 1, notes: 'CUSTOMER-LINE-NOTE', line_status: 'QUOTE_PENDING', quote_total: null, quote_note: null, quoted_at: null,
    seller_notified_at: SENT, created_at: SENT,
    intake: {
      id: `intake-${id}`, intake_number: `WEB-SECRET-${id}`, tracking_code: 'ESS-TRACK-SECRET', status: 'APPROVED', contact_name: 'Priya Shah',
      contact_phone: '9820011122', created_at: SENT, reviewed_at: SENT, ...intakeOver,
    },
    ...over,
  };
  fake.db.web_intake_items.push(row);
  return row;
}
const quoted = (at: string, over: Row = {}) => addLine({ line_status: 'QUOTED', quote_total: 40000, quoted_at: at, quote_note: 'CUSTOMER-QUOTE-NOTE', ...over });
function logRow(lineId: string, at: string, over: Row = {}): void {
  fake.db.activity_logs.push({
    id: `log-${fake.db.activity_logs.length + 1}`, seller_id: 'sel-1', action: 'ESS_ENQUIRY_QUOTED', actor_profile_id: 'ACTOR-SECRET',
    entity_type: 'WEB_INTAKE', entity_id: `intake-${lineId}`, details: { lineId, total: 40000, extra: 'DETAIL-SECRET' }, created_at: at, ...over,
  });
}

const get = (token: string = TOKENS.owner, query = '') => signedSend('GET', `${PATH}${query}`, app, request, { token });
const data = async (token?: string) => {
  const res = await get(token);
  expect(res.status, res.text).toBe(200);
  return res.body.data;
};
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

it('the deadline used here is the one the service uses', () => {
  expect(new Date(addWorkingDays(SENT, PRICE_DUE_DAYS)).toISOString()).toBe(DUE);
});

describe('the shape', () => {
  it('no enquiry at all: 30 India days of zeros, no answered share, no products', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const out = res.body.data;
    expect(Object.keys(out).sort()).toEqual(['answered', 'days', 'enquiries', 'month', 'topProducts']);
    expect(out.days).toHaveLength(30);
    expect([out.days[0], out.days[29]]).toEqual(['2026-11-22', '2026-12-21']);
    expect(out.enquiries).toEqual(Array(30).fill(0));
    expect(out).toMatchObject({ month: { now: 0, before: 0 }, answered: null, topProducts: [] });
  });
});

describe('enquiries a day and a month', () => {
  it('counts each line on the India day ESS sent it, not the day the customer asked', async () => {
    addLine({ seller_notified_at: '2026-12-20T18:40:00+00:00' }, { created_at: '2026-12-01T05:00:00Z' }); // 21 Dec 00:10 IST
    addLine({ seller_notified_at: '2026-12-20T18:20:00+00:00' }); // 20 Dec 23:50 IST
    const out = await data();
    expect([out.enquiries[28], out.enquiries[29], sum(out.enquiries)]).toEqual([1, 1, 2]);
  });

  it('sent on 2026-12-31T19:00:00Z counts in January 2027', async () => {
    vi.setSystemTime(new Date('2027-01-02T06:00:00Z'));
    addLine({ seller_notified_at: '2026-12-31T19:00:00+00:00' }); // 1 Jan 00:30 IST
    addLine({ seller_notified_at: '2026-12-31T18:00:00+00:00' }); // 31 Dec 23:30 IST
    addLine({ seller_notified_at: '2026-11-30T18:40:00+00:00' }); // 1 Dec 00:10 IST
    addLine({ seller_notified_at: '2026-11-30T18:20:00+00:00' }); // 30 Nov: neither month
    const out = await data();
    expect(out.month).toEqual({ now: 1, before: 2 });
    expect(out.enquiries[out.days.indexOf('2027-01-01')]).toBe(1);
  });

  it('the month before is complete even when 30 days do not reach its start', async () => {
    addLine({ seller_notified_at: '2026-11-01T05:00:00+00:00' }); // older than 30 days
    addLine();
    const out = await data();
    expect(out.month).toEqual({ now: 1, before: 1 });
    expect(sum(out.enquiries)).toBe(1);
  });

  it('on 1 March the 30 days reach back into January, which is in neither month', async () => {
    vi.setSystemTime(new Date('2027-03-01T06:00:00Z'));
    addLine({ seller_notified_at: '2027-01-31T06:00:00+00:00' });
    const out = await data();
    expect(out.days[0]).toBe('2027-01-31');
    expect(out.enquiries[0]).toBe(1);
    expect(out.month).toEqual({ now: 0, before: 0 });
  });

  it('every status counts: a sold or not-taken enquiry was still sent', async () => {
    for (const line_status of ['QUOTE_PENDING', 'QUOTED', 'FULFILLED', 'CANCELLED']) addLine({ line_status });
    expect(sum((await data()).enquiries)).toBe(4);
  });
});

describe('answered in time', () => {
  it('first price late, new price later: counts as late', async () => {
    const line = quoted(AFTER_DUE);
    line.quoted_at = '2026-12-20T06:00:00+00:00';
    logRow(line.id, AFTER_DUE);
    logRow(line.id, '2026-12-20T06:00:00+00:00', { action: 'ESS_ENQUIRY_REQUOTED' });
    expect((await data()).answered).toEqual({ onTime: 0, total: 1 });
  });

  it('first price in time, new price after the deadline: counts as in time', async () => {
    const line = quoted(AFTER_DUE);
    logRow(line.id, BEFORE_DUE);
    logRow(line.id, AFTER_DUE, { action: 'ESS_ENQUIRY_REQUOTED' });
    expect((await data()).answered).toEqual({ onTime: 1, total: 1 });
  });

  it('two first-price rows (a queued-again email): the oldest one is the first price', async () => {
    const line = quoted(AFTER_DUE);
    logRow(line.id, AFTER_DUE, { details: { lineId: line.id, requeued: true } });
    logRow(line.id, BEFORE_DUE);
    expect((await data()).answered).toEqual({ onTime: 1, total: 1 });
  });

  it('no first-price row (its email could not be queued): the oldest new-price row counts', async () => {
    const line = quoted(AFTER_DUE);
    logRow(line.id, BEFORE_DUE, { action: 'ESS_ENQUIRY_REQUOTED' });
    logRow(line.id, AFTER_DUE, { action: 'ESS_ENQUIRY_REQUOTED' });
    expect((await data()).answered).toEqual({ onTime: 1, total: 1 });
  });

  it('a line of 25 days ago: its first price is still read from the log', async () => {
    const line = quoted(AFTER_DUE, { seller_notified_at: '2026-11-26T06:00:00+00:00' });
    logRow(line.id, '2026-11-27T06:00:00+00:00');
    expect((await data()).answered).toEqual({ onTime: 1, total: 1 });
  });

  it('only a late queued-again row: the price was saved before it, so quoted_at counts', async () => {
    const line = quoted(BEFORE_DUE);
    logRow(line.id, AFTER_DUE, { details: { lineId: line.id, requeued: true } });
    expect((await data()).answered).toEqual({ onTime: 1, total: 1 });
  });

  it('no log row: quoted_at is used', async () => {
    quoted(BEFORE_DUE);
    quoted(AFTER_DUE);
    expect((await data()).answered).toEqual({ onTime: 1, total: 2 });
  });

  it('a price exactly at the deadline is not in time; one millisecond before it is', async () => {
    quoted(DUE);
    expect((await data()).answered).toEqual({ onTime: 0, total: 1 });
    quoted('2026-12-16T05:59:59.999Z');
    expect((await data()).answered).toEqual({ onTime: 1, total: 2 });
  });

  it('still waiting after the deadline counts in total; before it, not at all', async () => {
    addLine();
    vi.setSystemTime(new Date(Date.parse(DUE) - 1000));
    expect((await data()).answered).toBeNull();
    vi.setSystemTime(new Date(DUE));
    expect((await data()).answered).toEqual({ onTime: 0, total: 1 });
  });

  it('nothing answered yet: answered is null', async () => {
    addLine({ seller_notified_at: NOW });
    addLine({ line_status: 'CANCELLED' }); // closed without a price
    addLine({ line_status: 'FULFILLED' }); // no price kept
    expect((await data()).answered).toBeNull();
  });

  it('a priced line that is closed afterwards still counts', async () => {
    quoted(BEFORE_DUE, { line_status: 'FULFILLED' });
    quoted(BEFORE_DUE, { line_status: 'CANCELLED' });
    expect((await data()).answered).toEqual({ onTime: 2, total: 2 });
  });

  it('only lines sent in the last 30 days', async () => {
    quoted('2026-11-02T06:00:00+00:00', { seller_notified_at: '2026-11-01T05:00:00+00:00' });
    addLine({ seller_notified_at: '2026-11-21T05:00:00+00:00' });
    expect((await data()).answered).toBeNull();
    addLine({ seller_notified_at: '2026-11-21T19:00:00+00:00' }); // 22 Nov 00:30 IST: day 1
    expect((await data()).answered).toEqual({ onTime: 0, total: 1 });
  });
});

describe('most asked ACs', () => {
  it('at most 4, most lines first, with the live name and photo', async () => {
    const own = fake.db.ess_products.find((p) => p.seller_id === 'sel-1')!;
    own.image_url = 'https://x/acme.jpg';
    for (let i = 0; i < 3; i += 1) addLine({ product_id: own.id, item_name: 'old name' });
    for (const [name, count] of [['B', 2], ['C', 2], ['D', 1], ['E', 1]] as const) {
      for (let i = 0; i < count; i += 1) addLine({ product_id: null, item_name: name });
    }
    expect((await data()).topProducts).toEqual([
      { id: own.id, name: own.name, photoUrl: 'https://x/acme.jpg', count: 3 },
      { id: 'B', name: 'B', photoUrl: null, count: 2 },
      { id: 'C', name: 'C', photoUrl: null, count: 2 },
      { id: 'D', name: 'D', photoUrl: null, count: 1 },
    ]);
  });

  it('only lines of the last 30 days', async () => {
    addLine({ seller_notified_at: '2026-11-01T05:00:00+00:00' });
    expect((await data()).topProducts).toEqual([]);
  });

  it("never takes the name or photo of another seller's product", async () => {
    const theirs = fake.db.ess_products.find((p) => p.seller_id === 'sel-5')!;
    theirs.image_url = 'https://x/RIVAL.jpg';
    addLine({ product_id: theirs.id, item_name: 'Name on my line' });
    expect((await data()).topProducts).toEqual([{ id: theirs.id, name: 'Name on my line', photoUrl: null, count: 1 }]);
  });
});

describe('only this seller, only what was sent', () => {
  it("another seller's lines and log rows never count", async () => {
    addLine({ seller_id: 'sel-5', item_name: 'RIVAL-PRODUCT', product_id: null });
    quoted(BEFORE_DUE, { seller_id: 'sel-5', item_name: 'RIVAL-PRODUCT', product_id: null });
    const mine = quoted(AFTER_DUE);
    // another seller's row naming my line must not make my late price an early one
    logRow(mine.id, BEFORE_DUE, { seller_id: 'sel-5' });
    logRow(mine.id, BEFORE_DUE, { seller_id: null });
    const res = await get(TOKENS.owner, '?sellerId=sel-5&seller_id=sel-5');
    expect(res.body.data.answered).toEqual({ onTime: 0, total: 1 });
    expect(sum(res.body.data.enquiries)).toBe(1);
    expect(res.body.data.month).toEqual({ now: 1, before: 0 });
    expect(res.text).not.toContain('RIVAL');
    const other = await data(TOKENS.otherSeller);
    expect(sum(other.enquiries)).toBe(2);
    expect(other.answered).toEqual({ onTime: 1, total: 2 });
  });

  it('lines not sent to the seller yet, or of an enquiry not approved, never count', async () => {
    addLine({ seller_notified_at: null });
    addLine({}, { status: 'PENDING_REVIEW' });
    addLine({}, { status: 'REJECTED' });
    addLine({ item_type: 'SERVICE' });
    const out = await data();
    expect(out.enquiries).toEqual(Array(30).fill(0));
    expect(out).toMatchObject({ month: { now: 0, before: 0 }, answered: null, topProducts: [] });
  });

  it('every read is limited to the seller, and the lines to approved enquiries with !inner', async () => {
    quoted(BEFORE_DUE);
    selects = [];
    await sellerInsightsService.getSellerInsights({ kind: 'SELLER', sellerId: 'sel-1' });
    expect([...new Set(selects.map((s) => s.table))].sort()).toEqual(['activity_logs', 'ess_products', 'web_intake_items']);
    for (const s of selects) expect(s.filters, s.table).toContain('seller_id=sel-1');
    for (const s of selects.filter((x) => x.table === 'web_intake_items')) expect(s.columns).toContain('web_intakes!inner(');
  });

  it('reads in pages in a fixed order: rows with the same time are ordered by id', async () => {
    quoted(BEFORE_DUE);
    await data();
    const orders = (table: string) => [...new Set(selects.filter((x) => x.table === table).map((x) => x.orders.join()))];
    expect(orders('web_intake_items')).toEqual(['seller_notified_at,id']);
    expect(orders('activity_logs')).toEqual(['created_at,id']);
  });

  it('refuses a staff scope before reading anything', async () => {
    selects = [];
    await expect(sellerInsightsService.getSellerInsights({ kind: 'ALL' })).rejects.toBeInstanceOf(ForbiddenError);
    expect(selects).toEqual([]);
  });

  it('the answer has no customer, enquiry number, actor or log details', async () => {
    const line = quoted(BEFORE_DUE);
    addLine();
    logRow(line.id, BEFORE_DUE);
    selects = [];
    const res = await get();
    for (const secret of ['Priya', '9820011122', 'WEB-SECRET', 'ESS-TRACK', 'CUSTOMER-', 'ACTOR-SECRET', 'DETAIL-SECRET', 'intake-', 'log-', line.id]) {
      expect(res.text, secret).not.toContain(secret);
    }
    for (const s of selects.filter((x) => ['web_intake_items', 'activity_logs'].includes(x.table))) {
      expect(s.columns).not.toMatch(/contact_|address|pincode|message|notes|quote_note|tracking_code|intake_number|actor|\*/);
    }
  });
});

describe('large and failed reads', () => {
  it('1,250 lines are all counted', async () => {
    for (let i = 0; i < 1250; i += 1) {
      const line = quoted(AFTER_DUE, { id: `bulk-${String(i).padStart(4, '0')}` });
      logRow(line.id, BEFORE_DUE);
    }
    const out = await data();
    expect(sum(out.enquiries)).toBe(1250);
    expect(out.month).toEqual({ now: 1250, before: 0 });
    expect(out.answered).toEqual({ onTime: 1250, total: 1250 });
    expect(out.topProducts.map((p: Row) => p.count)).toEqual([1250]);
  });

  it.each(['web_intake_items', 'activity_logs', 'ess_products'])('a failed read of %s is an error, never a zero', async (table) => {
    addLine();
    failing.add(table);
    await expect(sellerInsightsService.getSellerInsights({ kind: 'SELLER', sellerId: 'sel-1' })).rejects.toThrow(`${table} is down`);
    const res = await get();
    expect(res.status).toBe(500);
    expect(res.body.data).toBeUndefined();
    expect(res.text).not.toContain('Priya');
  });
});

describe('who may read it: the same answers as /overview', () => {
  const both = async (token?: string) => {
    const send = (path: string) => signedSend('GET', `/api/v1/ess/seller${path}`, app, request, token ? { token } : {});
    const [a, b] = [await send('/overview'), await send('/insights')];
    expect(b.status).toBe(a.status);
    expect(b.body.error).toEqual(a.body.error);
    return b.status;
  };

  it('seller area off -> 503', async () => {
    vi.stubEnv('SELLER_PORTAL_ENABLED', 'false');
    expect(await both(TOKENS.owner)).toBe(503);
  });

  it.each([
    ['suspended', TOKENS.suspended, 200],
    ['pending', TOKENS.pending, 200],
    ['rejected', TOKENS.rejected, 200],
    ['on the first password', TOKENS.fresh, 403],
    ['revoked', TOKENS.revoked, 403],
    ['staff', TOKENS.essStaff, 403],
    ['a customer-portal token', 'portal-session-token-ab12cd34', 401],
    ['no token', undefined, 401],
  ] as const)('%s', async (_who, token, status) => {
    expect(await both(token)).toBe(status);
  });
});
