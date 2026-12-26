import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import app from '../src/app.js';
import { getSupabaseClient } from '../src/lib/supabase.js';
import { sealSecret } from '../src/utils/secretBox.js';
import { signRequest } from '../src/utils/integrationSignature.js';
import { integrationService } from '../src/services/integration.service.js';
import { essInsightsService } from '../src/services/essInsights.service.js';
import { istDay, lastIstDays, readAll } from '../src/services/marketplace/istDays.js';

vi.mock('../src/lib/supabase.js', () => ({ getSupabaseClient: vi.fn() }));

/** Task 6 (new look): the numbers of the ESS admin Overview. */

type Row = Record<string, any>;
let db: Record<string, Row[]>;
/** Every row count a table answered with, and the columns asked for. */
let selects: Array<{ table: string; columns: string }>;
/** Tables whose reads answer with an error. */
let failing: Set<string>;

/** The columns of the migrations: the fake refuses any other name, as the real database does. */
const COLUMNS: Record<string, string[]> = {
  web_intakes: ['id', 'intake_number', 'kind', 'status', 'contact_name', 'contact_phone', 'contact_email', 'area', 'address_line', 'created_at', 'reviewed_at'],
  web_intake_items: ['id', 'intake_id', 'item_type', 'product_id', 'seller_id', 'item_name', 'line_status', 'quoted_at', 'seller_notified_at', 'created_at'],
  sellers: ['id', 'legal_name', 'trade_name', 'is_first_party', 'phone'],
  ess_products: ['id', 'name', 'image_url', 'is_published', 'seller_id'],
  ess_product_revisions: ['product_id', 'payload', 'created_at'],
  activity_logs: ['id', 'action', 'actor_profile_id', 'entity_type', 'entity_id', 'details', 'created_at'],
};
/** `alias:table` embeds: how a row of the outer table finds them. */
const EMBEDS: Record<string, (r: Row) => Row | Row[] | undefined> = {
  'web_intakes.web_intake_items': (r) => db.web_intake_items.filter((i) => i.intake_id === r.id),
  'web_intake_items.web_intakes': (r) => db.web_intakes.find((i) => i.id === r.intake_id),
  'web_intake_items.sellers': (r) => db.sellers.find((s) => s.id === r.seller_id),
};

interface Node { column?: string; alias?: string; table?: string; inner?: boolean; children?: Node[] }
function parse(text: string): Node[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = '';
  for (const c of text) {
    if (c === '(') depth++;
    if (c === ')') depth--;
    if (c === ',' && depth === 0) { parts.push(cur); cur = ''; } else cur += c;
  }
  parts.push(cur);
  return parts.map((p) => p.trim()).filter(Boolean).map((p) => {
    const embed = /^(\w+):(\w+)(!inner)?\((.*)\)$/s.exec(p);
    return embed ? { alias: embed[1], table: embed[2], inner: !!embed[3], children: parse(embed[4]) } : { column: p };
  });
}
function check(table: string, column: string) {
  if (!COLUMNS[table]?.includes(column)) throw new Error(`fake database: column ${table}.${column} does not exist`);
}
function project(table: string, row: Row, nodes: Node[]): Row {
  const out: Row = {};
  for (const n of nodes) {
    if (n.column) {
      check(table, n.column);
      out[n.column] = row[n.column] ?? null;
    } else {
      const found = EMBEDS[`${table}.${n.table}`](row);
      out[n.alias!] = Array.isArray(found)
        ? found.map((r) => project(n.table!, r, n.children!))
        : found ? project(n.table!, found, n.children!) : null;
    }
  }
  return out;
}

const MAX_ROWS = 1000;
let serverLimit = MAX_ROWS;

function query(table: string) {
  const filters: Array<(r: Row) => boolean> = [];
  const orders: Array<[string, boolean]> = [];
  let nodes: Node[] = [];
  let offset = 0;
  let max = Infinity;
  const read = (row: Row, path: string): any => {
    const [head, column] = path.split('.');
    if (!column) { check(table, head); return row[head] ?? null; }
    const node = nodes.find((n) => n.alias === head);
    if (!node) throw new Error(`fake database: ${head} is filtered but not embedded`);
    check(node.table!, column);
    const found = EMBEDS[`${table}.${node.table}`](row) as Row | undefined;
    return found?.[column] ?? null;
  };
  // As PostgREST: a filter on an embed drops the outer row only with !inner; without it the row stays.
  const keeps = (path: string) => path.includes('.') && nodes.find((n) => n.alias === path.split('.')[0])?.inner === false;
  const where = (path: string, ok: (v: any) => boolean) => (filters.push((r) => ok(read(r, path)) || keeps(path)), b);
  const run = async () => {
    if (failing.has(table)) return { data: null, error: { message: `${table} is down` } };
    const matched = (db[table] ?? []).filter((r) => filters.every((f) => f(r)));
    matched.sort((a, z) => {
      for (const [col, asc] of orders) {
        check(table, col);
        if (a[col] !== z[col]) return (a[col] < z[col] ? -1 : 1) * (asc ? 1 : -1);
      }
      return 0;
    });
    const page = matched.slice(offset, offset + Math.min(max, serverLimit));
    return { data: page.map((r) => project(table, r, nodes)), error: null };
  };
  const b: any = {
    select: (columns: string) => (selects.push({ table, columns }), (nodes = parse(columns)), b),
    eq: (c: string, v: any) => where(c, (x) => x === v),
    neq: (c: string, v: any) => where(c, (x) => x !== v),
    gte: (c: string, v: any) => where(c, (x) => x != null && Date.parse(x) >= Date.parse(v)),
    in: (c: string, vs: any[]) => where(c, (x) => vs.includes(x)),
    order: (c: string, o?: { ascending?: boolean }) => (orders.push([c, o?.ascending !== false]), b),
    limit: (n: number) => ((max = n), b),
    range: (from: number, to: number) => ((offset = from), (max = to - from + 1), b),
    is: (c: string, v: any) => (filters.push((r) => (r[c] ?? null) === v), b),
    maybeSingle: async () => ({ data: (db[table] ?? []).filter((r) => filters.every((f) => f(r)))[0] ?? null, error: null }),
    then: (res: any, rej: any) => run().then(res, rej),
  };
  return b;
}

/** Saturday 26 Dec 2026, 15:30 in India. */
const NOW = '2026-12-26T10:00:00.000Z';
let n = 0;
const id = (prefix: string) => `${prefix}-${String(++n).padStart(5, '0')}`;
function intake(kind: string, over: Row = {}, items: Row[] = []): Row {
  const row = {
    id: id('in'), intake_number: `WI-${n}`, kind, status: 'PENDING_REVIEW', created_at: '2026-12-26T05:00:00+00:00', reviewed_at: null,
    contact_name: 'Secret Customer', contact_phone: '9999999999', contact_email: 'secret@customer.test', area: 'Secret Area',
    address_line: '1 Secret Street', ...over,
  };
  db.web_intakes.push(row);
  for (const item of items) line(row, item);
  return row;
}
function line(parent: Row, over: Row = {}): Row {
  const row = {
    id: id('li'), intake_id: parent.id, item_type: 'PRODUCT', product_id: null, seller_id: 'sel-ess', item_name: 'Split AC',
    line_status: 'PENDING', quoted_at: null, seller_notified_at: null, created_at: parent.created_at, ...over,
  };
  db.web_intake_items.push(row);
  return row;
}
const activity = (action: string, over: Row = {}) => {
  const row = { id: id('log'), action, entity_id: null, details: {}, created_at: '2026-12-26T04:00:00+00:00', actor_profile_id: 'u-staff', ...over };
  db.activity_logs.push(row);
  return row;
};

beforeEach(() => {
  n = 0;
  serverLimit = MAX_ROWS;
  selects = [];
  failing = new Set();
  db = {
    web_intakes: [], web_intake_items: [], ess_products: [], ess_product_revisions: [], activity_logs: [],
    sellers: [
      { id: 'sel-ess', legal_name: 'Extreme Sales & Services', trade_name: null, is_first_party: true },
      { id: 'sel-1', legal_name: 'Acme Traders Pvt Ltd', trade_name: 'Acme', is_first_party: false },
    ],
  };
  vi.mocked(getSupabaseClient).mockReturnValue({ from: (t: string) => query(t) } as any);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW));
});
afterEach(() => vi.useRealTimers());

const insights = () => essInsightsService.adminInsights();
const sum = (xs: number[]) => xs.reduce((a, x) => a + x, 0);

describe('India days', () => {
  it('2026-12-25T18:40:00Z counts on 2026-12-26', () => {
    expect(istDay('2026-12-25T18:40:00Z')).toBe('2026-12-26'); // 00:10 in India
    expect(istDay('2026-12-25T18:29:59Z')).toBe('2026-12-25');
    expect(istDay('2026-12-25T18:40:00+00:00')).toBe('2026-12-26');
  });
  it('lastIstDays: oldest first, today (India) last, across a month and a year', () => {
    expect(lastIstDays(3, '2026-12-31T19:00:00Z')).toEqual(['2026-12-30', '2026-12-31', '2027-01-01']);
  });
  it('a request at 00:10 India time counts on the Indian day; one before the 30 days does not', async () => {
    intake('SERVICE_BOOKING', { created_at: '2026-12-25T18:40:00+00:00' });
    intake('SERVICE_BOOKING', { created_at: '2026-11-26T18:30:00+00:00' }); // 00:00 on 27 Nov: the first day
    intake('SERVICE_BOOKING', { created_at: '2026-11-26T18:29:59+00:00' }); // 26 Nov: outside
    const out = await insights();
    expect(out.days).toHaveLength(30);
    expect(out.days[0]).toBe('2026-11-27');
    expect(out.days[29]).toBe('2026-12-26');
    expect(out.requests.service[29]).toBe(1);
    expect(out.requests.service[0]).toBe(1);
    expect(sum(out.requests.service)).toBe(2);
  });
});

describe('readAll', () => {
  const rows = Array.from({ length: 25 }, (_, i) => i);
  it('reads everything when the server gives smaller pages than asked for', async () => {
    const page = vi.fn(async (from: number, to: number) => ({ data: rows.slice(from, Math.min(to + 1, from + 7)), error: null }));
    expect(await readAll(page)).toEqual(rows);
    expect(page).toHaveBeenCalledTimes(5); // 7, 7, 7, 4, then the empty page
  });
  it('stops with an error when a server ignores the range, instead of looping for ever', async () => {
    const same = Array.from({ length: 1000 }, (_, i) => i);
    await expect(readAll(async () => ({ data: same, error: null }))).rejects.toThrow(/too many rows/i);
  });
  it('a failed page is an error, never a short answer', async () => {
    await expect(readAll(async () => ({ data: null, error: { message: 'boom' } }))).rejects.toThrow('boom');
  });
});

describe('admin insights', () => {
  it('1,250 requests are all counted', async () => {
    for (let i = 0; i < 1250; i++) intake('SERVICE_BOOKING');
    const out = await insights();
    expect(out.requests.service[29]).toBe(1250);
    expect(out.week.now).toBe(1250);
    expect(out.kinds.month.service).toBe(1250);
  });

  it('all counts stay exact when the server limit is below the page asked for', async () => {
    serverLimit = 100;
    for (let i = 0; i < 250; i++) intake('PRODUCT_ENQUIRY', { status: 'APPROVED', reviewed_at: NOW }, [{ line_status: 'QUOTE_PENDING' }]);
    const out = await insights();
    expect(out.week.now).toBe(250);
    expect(out.needPrice.total).toBe(250);
    expect(out.steps.asked).toBe(250);
  });

  it('no requests: 30 zeros, steps all 0, empty lists', async () => {
    const out = await insights();
    const zeros = Array(30).fill(0);
    const none = { service: 0, newAc: 0, amc: 0, message: 0 };
    expect(out.days).toHaveLength(30);
    expect(out.requests).toEqual({ service: zeros, newAc: zeros });
    expect(out.kinds).toEqual({ week: none, month: none });
    expect(out.week).toEqual({ now: 0, before: 0 });
    expect(out.needPrice).toEqual({ total: 0, late: 0 });
    expect(out.steps).toEqual({ asked: 0, sentToSeller: 0, priced: 0, sold: 0 });
    expect(out.topProducts).toEqual([]);
    expect(out.activity).toEqual([]);
  });

  it('this week is the last 7 India days, before is the 7 before them', async () => {
    intake('CONTACT', { created_at: '2026-12-19T18:30:00+00:00' }); // 00:00 on 20 Dec
    intake('CONTACT', { created_at: '2026-12-19T18:29:00+00:00' }); // 19 Dec
    intake('AMC_REQUEST', { created_at: '2026-12-12T18:30:00+00:00' }); // 13 Dec
    intake('AMC_REQUEST', { created_at: '2026-12-12T18:29:00+00:00' }); // 12 Dec
    const out = await insights();
    expect(out.week).toEqual({ now: 1, before: 2 });
    expect(out.kinds.week).toEqual({ service: 0, newAc: 0, amc: 0, message: 1 });
    expect(out.kinds.month).toEqual({ service: 0, newAc: 0, amc: 2, message: 2 });
  });

  it('each kind of request', async () => {
    intake('SERVICE_BOOKING');
    intake('PRODUCT_ENQUIRY');
    intake('AMC_REQUEST');
    intake('AMC_RENEWAL');
    intake('CONTACT');
    intake('SELLER_INTEREST');
    intake('BASKET', {}, [{ item_type: 'AMC' }]);
    intake('PROFILE_CHANGE'); // none of the four kinds
    const out = await insights();
    expect(out.kinds.week).toEqual({ service: 1, newAc: 1, amc: 3, message: 2 });
    expect(out.week.now).toBe(7);
  });

  it('spam and imported archive are left out', async () => {
    intake('PRODUCT_ENQUIRY', { status: 'SPAM' }, [{ product_id: 'p1' }]);
    intake('PRODUCT_ENQUIRY', { status: 'IMPORTED_ARCHIVE' }, [{ product_id: 'p1' }]);
    intake('SERVICE_BOOKING', { status: 'REJECTED' });
    const out = await insights();
    expect(out.kinds.month).toEqual({ service: 1, newAc: 0, amc: 0, message: 0 });
    expect(out.week.now).toBe(1);
    expect(out.steps.asked).toBe(0);
    expect(out.topProducts).toEqual([]);
  });

  it('a basket with a service and an AC counts in both kinds and once in week', async () => {
    intake('BASKET', {}, [{ item_type: 'SERVICE' }, { item_type: 'PRODUCT' }, { item_type: 'PRODUCT' }]);
    const out = await insights();
    expect(out.kinds.week).toEqual({ service: 1, newAc: 1, amc: 0, message: 0 });
    expect(out.week.now).toBe(1);
    expect(out.requests.service[29]).toBe(1);
    expect(out.requests.newAc[29]).toBe(1);
  });

  it("needPrice: an ESS line past its deadline is late; an outside seller's line is not counted", async () => {
    const approved = (over: Row) => intake('PRODUCT_ENQUIRY', { status: 'APPROVED', ...over });
    // approved Monday 21 Dec: 2 working days are over
    line(approved({ reviewed_at: '2026-12-21T05:00:00+00:00' }), { line_status: 'QUOTE_PENDING' });
    // approved today: on time
    line(approved({ reviewed_at: '2026-12-26T05:00:00+00:00' }), { line_status: 'QUOTE_PENDING' });
    // outside seller, long past
    line(approved({ reviewed_at: '2026-12-01T05:00:00+00:00' }), { line_status: 'QUOTE_PENDING', seller_id: 'sel-1' });
    // already priced; and a line of an enquiry that is not approved
    line(approved({ reviewed_at: '2026-12-01T05:00:00+00:00' }), { line_status: 'QUOTED' });
    line(intake('PRODUCT_ENQUIRY', { status: 'WITHDRAWN' }), { line_status: 'QUOTE_PENDING' });
    expect((await insights()).needPrice).toEqual({ total: 2, late: 1 });
  });

  it('needPrice counts a waiting line older than the 30 days of the chart', async () => {
    const old = intake('PRODUCT_ENQUIRY', { status: 'APPROVED', created_at: '2026-09-01T05:00:00+00:00', reviewed_at: '2026-09-01T05:00:00+00:00' });
    line(old, { line_status: 'QUOTE_PENDING' });
    expect((await insights()).needPrice).toEqual({ total: 1, late: 1 });
  });

  it('an ESS line sold without a hand-over: asked 1, sentToSeller 1, priced 1, sold 1', async () => {
    intake('PRODUCT_ENQUIRY', { status: 'APPROVED' }, [{ line_status: 'FULFILLED' }]);
    expect((await insights()).steps).toEqual({ asked: 1, sentToSeller: 1, priced: 1, sold: 1 });
  });

  it('steps are cumulative', async () => {
    intake('BASKET', { status: 'APPROVED' }, [
      { item_type: 'SERVICE', line_status: 'FULFILLED' }, // not an AC
      { line_status: 'PENDING' },
      { line_status: 'QUOTE_PENDING', seller_id: 'sel-1', seller_notified_at: NOW },
      { line_status: 'QUOTED', quoted_at: NOW },
      { line_status: 'CANCELLED', seller_id: 'sel-1', seller_notified_at: NOW, quoted_at: NOW },
      { line_status: 'FULFILLED' },
    ]);
    expect((await insights()).steps).toEqual({ asked: 5, sentToSeller: 4, priced: 3, sold: 1 });
  });

  it('most asked: at most 4, by number of lines, with the product name and photo', async () => {
    for (const [pid, times] of [['p1', 1], ['p2', 5], ['p3', 3], ['p4', 4], ['p5', 2]] as const) {
      db.ess_products.push({ id: pid, name: `Name ${pid}`, image_url: `https://img.test/${pid}.jpg` });
      for (let i = 0; i < times; i++) intake('PRODUCT_ENQUIRY', {}, [{ product_id: pid }]);
    }
    expect((await insights()).topProducts).toEqual([
      { id: 'p2', name: 'Name p2', photoUrl: 'https://img.test/p2.jpg', count: 5 },
      { id: 'p4', name: 'Name p4', photoUrl: 'https://img.test/p4.jpg', count: 4 },
      { id: 'p3', name: 'Name p3', photoUrl: 'https://img.test/p3.jpg', count: 3 },
      { id: 'p5', name: 'Name p5', photoUrl: 'https://img.test/p5.jpg', count: 2 },
    ]);
  });

  it('a taken-down or deleted product still has its name; photoUrl may be null', async () => {
    db.ess_products.push({ id: 'p-down', name: 'Taken Down AC', image_url: null, is_published: false });
    intake('PRODUCT_ENQUIRY', {}, [{ product_id: 'p-down', item_name: 'Old name' }, { product_id: null, item_name: 'Deleted AC' }]);
    intake('PRODUCT_ENQUIRY', {}, [{ product_id: null, item_name: 'Deleted AC' }]);
    expect((await insights()).topProducts).toEqual([
      { id: 'Deleted AC', name: 'Deleted AC', photoUrl: null, count: 2 },
      { id: 'p-down', name: 'Taken Down AC', photoUrl: null, count: 1 },
    ]);
  });

  it('activity has only id, at, action, subject; an unlisted action is absent', async () => {
    const enquiry = intake('PRODUCT_ENQUIRY', { intake_number: 'WI-100' });
    db.ess_products.push({ id: 'p1', name: 'Voltas 1.5T', image_url: null });
    db.ess_product_revisions.push({ product_id: 'p-new', payload: { name: 'Draft AC' }, created_at: NOW });
    const at = (h: number) => ({ created_at: `2026-12-26T0${h}:00:00+00:00` });
    activity('ESS_ROLE_GRANTED', { ...at(9), details: { email: 'person@ess.test' } });
    activity('SELLER_PASSWORD_SET', at(9));
    const quoted = activity('ESS_ENQUIRY_QUOTED', { ...at(8), entity_id: enquiry.id, details: { total: 5 } });
    const listed = activity('ESS_LISTING_APPROVED', { ...at(7), details: { productId: 'p1' } });
    const drafted = activity('ESS_LISTING_DRAFTED', { ...at(6), details: { productId: 'p-new' } });
    const seller = activity('ESS_SELLER_VERIFIED', { ...at(5), entity_id: 'sel-1' });
    const price = activity('ESS_PRICE_UPDATED', { ...at(4), details: { code: 'X' } });
    const gone = activity('ESS_PRODUCT_TAKEN_DOWN', { ...at(3), details: { productId: 'p-gone' } });
    activity('ESS_CONTENT_PUBLISHED', at(2)); // the seventh: over the limit
    const out = await insights();
    expect(out.activity).toEqual([
      { id: quoted.id, at: quoted.created_at, action: 'ESS_ENQUIRY_QUOTED', subject: 'WI-100' },
      { id: listed.id, at: listed.created_at, action: 'ESS_LISTING_APPROVED', subject: 'Voltas 1.5T' },
      { id: drafted.id, at: drafted.created_at, action: 'ESS_LISTING_DRAFTED', subject: 'Draft AC' },
      { id: seller.id, at: seller.created_at, action: 'ESS_SELLER_VERIFIED', subject: 'Acme' },
      { id: price.id, at: price.created_at, action: 'ESS_PRICE_UPDATED', subject: null },
      { id: gone.id, at: gone.created_at, action: 'ESS_PRODUCT_TAKEN_DOWN', subject: null },
    ]);
  });

  it.each(['web_intakes', 'web_intake_items', 'activity_logs', 'ess_products', 'sellers'])('a failed read of %s makes the call fail, never a zero', async (table) => {
    const enquiry = intake('PRODUCT_ENQUIRY', { status: 'APPROVED' }, [{ product_id: 'p1' }]);
    activity('ESS_SELLER_VERIFIED', { entity_id: 'sel-1' });
    activity('ESS_ENQUIRY_QUOTED', { entity_id: enquiry.id });
    failing.add(table);
    await expect(insights()).rejects.toThrow(`${table} is down`);
  });

  it('never asks for or returns customer data', async () => {
    intake('PRODUCT_ENQUIRY', { status: 'APPROVED', reviewed_at: NOW }, [{ line_status: 'QUOTE_PENDING' }]);
    const out = await insights();
    expect(JSON.stringify(out)).not.toMatch(/secret|9999999999/i);
    expect(selects.map((s) => s.columns).join(' ')).not.toMatch(/contact_|phone|email|address|area|city|pincode|message|full_name|\*/);
  });
});

/* ------------------------------------------------------------------ the route */
const KEY_ID = 'essweb_00aa11bb22cc';
const SECRET = 'insights-test-secret-0123456789abcdef';
const PATH = '/api/v1/ess/admin/insights';
const TOKENS: Record<string, string> = { 'staff-token': 'u-staff', 'seller-token': 'u-seller', 'customer-token': 'u-customer' };

describe('GET /ess/admin/insights', () => {
  beforeEach(() => {
    Object.assign(db, {
      integration_client_keys: [{
        id: 'key-row-1', key_id: KEY_ID, secret_ciphertext: sealSecret(SECRET), status: 'ACTIVE', expires_at: null,
        integration_clients: { id: 'client-1', client_code: 'ESS_WEB', scopes: ['admin:access'], is_active: true },
      }],
      integration_request_nonces: [],
      profiles: Object.values(TOKENS).map((p) => ({ id: p, full_name: p, email: `${p}@x.test` })),
      app_role_grants: [{ id: 'g1', profile_id: 'u-staff', role: 'ESS_STAFF', revoked_at: null }],
      seller_users: [{ id: 'su-1', profile_id: 'u-seller', seller_id: 'sel-1' }],
      staff: [],
    });
    const plain = (table: string) => {
      const filters: Array<(r: Row) => boolean> = [];
      const rows = () => (db[table] ??= []).filter((r) => filters.every((f) => f(r)));
      const p: any = {
        select: () => p, update: () => p, order: () => p, limit: () => p,
        insert: (x: any) => (db[table].push(...(Array.isArray(x) ? x : [x])), p),
        eq: (c: string, v: any) => (filters.push((r) => r[c] === v), p),
        is: (c: string, v: any) => (filters.push((r) => (r[c] ?? null) === v), p),
        maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
        single: async () => p.maybeSingle(),
        then: (res: any, rej: any) => Promise.resolve({ data: rows(), error: null }).then(res, rej),
      };
      return p;
    };
    vi.mocked(getSupabaseClient).mockReturnValue({
      from: (t: string) => (t in COLUMNS ? query(t) : plain(t)),
      auth: {
        getUser: async (token: string) =>
          TOKENS[token]
            ? { data: { user: { id: TOKENS[token] } }, error: null }
            : { data: { user: null }, error: { message: 'bad token', status: 403 } },
      },
    } as any);
    integrationService.clearCache();
  });

  const get = (token?: string) => {
    const r = request(app).get(PATH).set(signRequest({ keyId: KEY_ID, secret: SECRET, method: 'GET', pathWithQuery: PATH, body: '' }));
    return token ? r.set('X-PYS-Actor-Token', token) : r;
  };

  it('ESS staff 200; seller, customer and no token refused; answer is no-store', async () => {
    const ok = await get('staff-token');
    expect(ok.status).toBe(200);
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(ok.body.data.days).toHaveLength(30);
    expect((await get('seller-token')).status).toBe(403);
    expect((await get('customer-token')).status).toBe(403);
    expect((await get()).status).toBe(401);
    expect((await request(app).get(PATH).set('X-PYS-Actor-Token', 'staff-token')).status).toBe(401);
  });
});
