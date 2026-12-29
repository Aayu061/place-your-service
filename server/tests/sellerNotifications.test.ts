import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import app from '../src/app.js';
import { getSupabaseClient } from '../src/lib/supabase.js';
import { integrationService } from '../src/services/integration.service.js';
import { sellerNotificationsService } from '../src/services/marketplace/sellerNotifications.service.js';
import { logger } from '../src/utils/logger.js';
import { LISTING, TOKENS, installSellerDb, signedSend, type Row, type SellerFake } from './helpers/sellerFakeDb.js';

vi.mock('../src/lib/supabase.js', () => ({ getSupabaseClient: vi.fn() }));

/** S14 R2.4 Task 3: seller messages, the "price is late" tick and the Home counts. sel-1 (TOKENS.owner) is under test. */

const ROOT = '/api/v1/ess/seller';
const MESSAGE_KEYS = ['at', 'id', 'kind', 'note', 'read', 'revisionId', 'subject'];
const NOW = new Date('2026-12-07T06:00:00Z'); // Monday 11:30 IST
/** Thursday: the price was due on Saturday, so the line is late on Monday. */
const LATE_HANDOVER = '2026-12-03T07:00:00+00:00';
const INTAKE_ID = '0c000000-0000-4000-8000-000000000001';

let fake: SellerFake;
beforeEach(() => {
  vi.stubEnv('SELLER_PORTAL_ENABLED', 'true');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  fake = installSellerDb();
  fake.db.web_intake_items = [];
  for (const s of fake.db.sellers) s.is_first_party ??= false;
  integrationService.clearCache();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const msgId = (n: number) => `0b000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
let seq = 0;
/** A stored message of sel-1; a later call is newer. */
function message(over: Row = {}): Row {
  seq += 1;
  const made: Row = {
    id: msgId(seq), seller_id: 'sel-1', kind: 'SELLER_SUSPENDED', entity_id: null, subject: null, note: null, source_key: `test:${seq}`,
    created_at: `2026-12-05T10:00:00.${String(seq).padStart(6, '0')}+00:00`, read_at: null, read_by: null, ...over,
  };
  fake.db.seller_notifications.push(made);
  return made;
}
const stored = (id: string) => fake.db.seller_notifications.find((m) => m.id === id)!;

const get = (path: string, token: string = TOKENS.owner) => signedSend('GET', `${ROOT}${path}`, app, request, { token });
const post = (path: string, body?: unknown, token: string = TOKENS.owner) => signedSend('POST', `${ROOT}${path}`, app, request, { token, body });
const messages = async (query = '', token?: string): Promise<Row[]> => {
  const res = await get(`/notifications${query}`, token);
  expect(res.status, res.text).toBe(200);
  return res.body.data.messages;
};

interface LineOptions {
  id: string;
  intakeId?: string;
  sellerId?: string;
  over?: Row;
  intake?: Row;
}
function addLine({ id, intakeId = id, sellerId = 'sel-1', over = {}, intake = {} }: LineOptions): Row {
  const row: Row = {
    id, intake_id: intakeId, item_type: 'PRODUCT', seller_id: sellerId, line_status: 'QUOTE_PENDING', seller_notified_at: LATE_HANDOVER,
    intake: { intake_number: `WEB-${intakeId}`, status: 'APPROVED', contact_name: 'Priya Shah', contact_phone: '9820011122', ...intake },
    // the embedded seller: the sellers row itself, so a status change shows
    seller: fake.db.sellers.find((s) => s.id === sellerId),
    ...over,
  };
  fake.db.web_intake_items.push(row);
  return row;
}
const overdue = () => fake.db.seller_notifications.filter((m) => m.kind === 'ENQUIRY_OVERDUE');

/** Changes the query builder of one table, the rest of the fake database as it is. */
function patchTable(table: string, patch: (q: any) => void) {
  const client = vi.mocked(getSupabaseClient)() as any;
  const from = client.from;
  client.from = (t: string) => {
    const q = from(t);
    if (t === table) patch(q);
    return q;
  };
}

describe('GET /notifications', () => {
  it('lists own messages only; another seller\'s id on /read -> 404 with the unknown-id body', async () => {
    const mine = message();
    const theirs = message({ seller_id: 'sel-5' });
    expect((await messages()).map((m) => m.id)).toEqual([mine.id]);
    expect((await messages('?sellerId=sel-5')).map((m) => m.id)).toEqual([mine.id]);
    const other = await post(`/notifications/${theirs.id}/read`);
    const unknown = await post(`/notifications/${msgId(999_999)}/read`);
    expect(other.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(other.body.error).toEqual(unknown.body.error);
    expect(stored(theirs.id).read_at).toBeNull();
  });

  it('20 a page, newest first, id breaks ties; page 0 -> 422', async () => {
    const all = Array.from({ length: 21 }, () => message());
    const twin = message({ created_at: all[20].created_at });
    let res = await get('/notifications');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.data).toMatchObject({ page: 1, hasMore: true });
    expect(res.body.data.messages).toHaveLength(20);
    expect(res.body.data.messages.slice(0, 3).map((m: Row) => m.id)).toEqual([twin.id, all[20].id, all[19].id]);
    res = await get('/notifications?page=2');
    expect(res.body.data).toMatchObject({ page: 2, hasMore: false });
    expect(res.body.data.messages.map((m: Row) => m.id)).toEqual([all[1].id, all[0].id]);
    expect((await get('/notifications?page=0')).status).toBe(422);
  });

  it('has exactly the SellerMessage keys; an enquiry message carries no intake id', async () => {
    message({ kind: 'ENQUIRY_ASSIGNED', entity_id: INTAKE_ID, subject: 'WEB-7', source_key: `enquiry:${INTAKE_ID}:sel-1` });
    message({ kind: 'CHANGE_REQUEST_DECIDED', entity_id: INTAKE_ID, subject: 'APPLIED' });
    message({ kind: 'LISTING_REJECTED', entity_id: LISTING.acmeRevision, subject: 'Acme Split', note: 'Photo is unclear', read_at: '2026-12-06T00:00:00Z', read_by: 'u-owner' });
    const res = await get('/notifications');
    const [listing, change, enquiry] = res.body.data.messages;
    for (const m of res.body.data.messages) expect(Object.keys(m).sort()).toEqual(MESSAGE_KEYS);
    expect(listing).toEqual({
      id: listing.id, kind: 'LISTING_REJECTED', subject: 'Acme Split', note: 'Photo is unclear', revisionId: LISTING.acmeRevision,
      at: stored(listing.id).created_at, read: true,
    });
    expect(enquiry).toMatchObject({ subject: 'WEB-7', revisionId: null, read: false });
    expect(change.revisionId).toBeNull();
    for (const secret of [INTAKE_ID, 'source_key', 'enquiry:', 'u-owner', 'sel-1']) expect(res.text).not.toContain(secret);
  });
});

describe('marking read', () => {
  it('read twice keeps the first read_at and read_by', async () => {
    const m = message();
    const first = await post(`/notifications/${m.id}/read`);
    expect(first.status, first.text).toBe(200);
    expect(first.body.data).toEqual({ id: m.id });
    expect(stored(m.id)).toMatchObject({ read_at: NOW.toISOString(), read_by: 'u-owner' });
    vi.setSystemTime(new Date('2026-12-07T08:00:00Z'));
    // another user of the same seller: the read state is the seller's, and the first reader stays
    const second = await post(`/notifications/${m.id}/read`, undefined, TOKENS.formerStaff);
    expect(second.status).toBe(200);
    expect(second.body.data).toEqual({ id: m.id });
    expect(stored(m.id)).toMatchObject({ read_at: NOW.toISOString(), read_by: 'u-owner' });
  });

  it('read marks exactly the ids sent; a new message stays unread; another seller\'s id in the list is ignored and not counted', async () => {
    const a = message();
    const b = message();
    const already = message({ read_at: '2026-12-06T00:00:00Z', read_by: 'u-fresh' });
    const theirs = message({ seller_id: 'sel-5' });
    // committed late: an earlier time than the page's messages, and not on the page
    const late = message({ created_at: '2026-12-01T00:00:00+00:00' });
    const res = await post('/notifications/read', { ids: [a.id, b.id, already.id, theirs.id] });
    expect(res.status, res.text).toBe(200);
    expect(res.body.data).toEqual({ marked: 2 });
    for (const m of [a, b]) expect(stored(m.id)).toMatchObject({ read_at: NOW.toISOString(), read_by: 'u-owner' });
    expect(stored(already.id)).toMatchObject({ read_at: '2026-12-06T00:00:00Z', read_by: 'u-fresh' });
    expect(stored(theirs.id).read_at).toBeNull();
    expect(stored(late.id).read_at).toBeNull();
  });

  it('ids: 1 to 20 uuids, nothing else (422)', async () => {
    const m = message();
    for (const body of [{}, { ids: [] }, { ids: ['x'] }, { ids: Array.from({ length: 21 }, (_, i) => msgId(i + 1)) }, { ids: [m.id], before: '2026-12-07' }]) {
      expect((await post('/notifications/read', body)).status, JSON.stringify(body)).toBe(422);
    }
    expect((await post('/notifications/not-a-uuid/read')).status).toBe(422);
    expect(stored(m.id).read_at).toBeNull();
  });

  it('suspended: GET 200, both POSTs 403', async () => {
    const m = message({ seller_id: 'sel-2' });
    expect((await messages('', TOKENS.suspended)).map((x) => x.id)).toEqual([m.id]);
    for (const res of [
      await post(`/notifications/${m.id}/read`, undefined, TOKENS.suspended),
      await post('/notifications/read', { ids: [m.id] }, TOKENS.suspended),
    ]) {
      expect(res.status).toBe(403);
      expect(res.body.error.message).toBe('Your seller account is suspended.');
    }
    expect(stored(m.id).read_at).toBeNull();
  });
});

describe('GET /overview', () => {
  it('overview: live = published, waiting = SUBMITTED, drafts = DRAFT, unread; more than 1,000 rows are counted correctly', async () => {
    const product = (i: number, over: Row) => ({ id: `p-${i}`, seller_id: 'sel-1', is_published: true, ...over });
    const revision = (i: number, over: Row) => ({ id: `r-${i}`, product_id: `p-${i}`, seller_id: 'sel-1', ...over });
    fake.db.ess_products = [
      ...Array.from({ length: 1001 }, (_, i) => product(i, {})),
      product(2000, { is_published: false }),
      product(2001, { seller_id: 'sel-5' }),
    ];
    fake.db.ess_product_revisions = [
      ...Array.from({ length: 1002 }, (_, i) => revision(i, { status: 'SUBMITTED' })),
      ...Array.from({ length: 1003 }, (_, i) => revision(5000 + i, { status: 'DRAFT' })),
      revision(9000, { status: 'REJECTED' }),
      revision(9001, { status: 'SUBMITTED', seller_id: 'sel-5' }),
      revision(9002, { status: 'DRAFT', seller_id: 'sel-5' }),
    ];
    for (let i = 0; i < 1004; i += 1) message();
    message({ read_at: '2026-12-06T00:00:00Z' });
    message({ seller_id: 'sel-5' });
    const res = await get('/overview');
    expect(res.status, res.text).toBe(200);
    expect(res.body.data).toEqual({
      enquiries: { waiting: 0, overdue: 0, escalated: 0 },
      listings: { live: 1001, waiting: 1002, drafts: 1003 },
      unread: 1004,
    });
  });
});

describe('late price tick', () => {
  it('late price: one ENQUIRY_OVERDUE per enquiry and seller after 2 working days, key overdue:<intake id>:<seller id>; two late lines or a second tick add none', async () => {
    addLine({ id: 'a', intakeId: INTAKE_ID });
    addLine({ id: 'b', intakeId: INTAKE_ID });
    addLine({ id: 'c', intakeId: INTAKE_ID, sellerId: 'sel-5' });
    // Saturday: the price is due on Tuesday
    addLine({ id: 'on-time', over: { seller_notified_at: '2026-12-05T07:00:00+00:00' } });
    expect(await sellerNotificationsService.notifyLatePrices()).toBe(2);
    expect(overdue().map((m) => m.source_key).sort()).toEqual([`overdue:${INTAKE_ID}:sel-1`, `overdue:${INTAKE_ID}:sel-5`]);
    expect(overdue().find((m) => m.seller_id === 'sel-1')).toMatchObject({ entity_id: INTAKE_ID, subject: `WEB-${INTAKE_ID}`, read_at: null });
    expect(JSON.stringify(overdue())).not.toMatch(/Priya|9820011122/);
    const first = structuredClone(overdue());
    expect(await sellerNotificationsService.notifyLatePrices()).toBe(0);
    expect(overdue()).toEqual(first);
  });

  it('the time given decides what is late', async () => {
    addLine({ id: 'a', over: { seller_notified_at: '2026-12-05T07:00:00+00:00' } });
    expect(await sellerNotificationsService.notifyLatePrices(new Date('2026-12-08T06:59:00Z'))).toBe(0);
    expect(await sellerNotificationsService.notifyLatePrices(new Date('2026-12-08T07:00:00Z'))).toBe(1);
  });

  const SKIPPED: Record<string, () => void> = {
    priced: () => addLine({ id: 'a', over: { line_status: 'QUOTED' } }),
    closed: () => addLine({ id: 'a', over: { line_status: 'CANCELLED' } }),
    'not handed over': () => addLine({ id: 'a', over: { seller_notified_at: null } }),
    'handed over 15 days ago': () => addLine({ id: 'a', over: { seller_notified_at: '2026-11-22T05:00:00+00:00' } }),
    'seller suspended': () => addLine({ id: 'a', sellerId: 'sel-2' }),
    'first-party seller': () => addLine({ id: 'a', sellerId: 'sel-ess' }),
    'enquiry not approved': () => addLine({ id: 'a', intake: { status: 'PENDING_REVIEW' } }),
    'a service line': () => addLine({ id: 'a', over: { item_type: 'SERVICE' } }),
    'switch off': () => {
      vi.stubEnv('SELLER_PORTAL_ENABLED', 'false');
      addLine({ id: 'a' });
    },
  };
  it.each(Object.keys(SKIPPED))('%s -> no late message', async (name) => {
    SKIPPED[name]();
    expect(await sellerNotificationsService.notifyLatePrices()).toBe(0);
    expect(overdue()).toEqual([]);
  });

  it('switch off: the database is not touched', async () => {
    vi.stubEnv('SELLER_PORTAL_ENABLED', 'false');
    vi.mocked(getSupabaseClient).mockClear();
    await sellerNotificationsService.notifyLatePrices();
    expect(getSupabaseClient).not.toHaveBeenCalled();
  });

  it('asks only with inner joins, so another enquiry or seller status drops the line', async () => {
    addLine({ id: 'a' });
    const selects: string[] = [];
    patchTable('web_intake_items', (q) => {
      const select = q.select;
      q.select = (columns: string) => (selects.push(columns), select(columns));
    });
    await sellerNotificationsService.notifyLatePrices();
    expect(selects.length).toBeGreaterThan(0);
    for (const s of selects) {
      expect(s).toContain('web_intakes!inner(');
      expect(s).toContain('sellers!inner(');
      expect(s).not.toMatch(/contact_|tracking_code|\*/);
    }
  });

  it('a line priced between the read and the insert gets no message', async () => {
    const line = addLine({ id: 'a' });
    let reads = 0;
    patchTable('web_intake_items', () => {
      reads += 1;
      if (reads === 2) line.line_status = 'QUOTED';
    });
    expect(await sellerNotificationsService.notifyLatePrices()).toBe(0);
    expect(reads).toBe(2);
    expect(overdue()).toEqual([]);
  });

  it('more than 1,000 waiting lines are all read', async () => {
    for (let i = 0; i < 1001; i += 1) addLine({ id: `l-${String(i).padStart(4, '0')}` });
    expect(await sellerNotificationsService.notifyLatePrices()).toBe(1001);
    expect(overdue()).toHaveLength(1001);
  });

  it('one failing insert does not stop the other lines; the tick never throws and logs ids only', async () => {
    addLine({ id: 'a' });
    addLine({ id: 'b' });
    addLine({ id: 'c' });
    const warn = vi.spyOn(logger, 'warn');
    patchTable('seller_notifications', (q) => {
      const upsert = q.upsert;
      q.upsert = (row: Row, opts: any) => {
        if (row.entity_id === 'a') return { select: async () => ({ data: null, error: { message: 'PRIVATE-TEXT' } }) };
        if (row.entity_id === 'b') throw new Error('PRIVATE-TEXT');
        return upsert(row, opts);
      };
    });
    expect(await sellerNotificationsService.notifyLatePrices()).toBe(1);
    expect(overdue().map((m) => m.entity_id)).toEqual(['c']);
    expect(warn.mock.calls.map((c) => c[1])).toEqual([{ intakeId: 'a', sellerId: 'sel-1' }, { intakeId: 'b', sellerId: 'sel-1' }]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('PRIVATE-TEXT');
  });

  it('a database error is logged with its code only, never its message or details', async () => {
    addLine({ id: 'a' });
    const error = { code: '42501', message: 'PRIVATE-TEXT', details: 'PRIVATE-TEXT', hint: 'PRIVATE-TEXT' };
    const warn = vi.spyOn(logger, 'warn');
    patchTable('seller_notifications', (q) => {
      q.upsert = () => ({ select: async () => ({ data: null, error }) });
    });
    expect(await sellerNotificationsService.notifyLatePrices()).toBe(0);
    expect(warn.mock.calls.map((c) => c[1])).toStrictEqual([{ intakeId: 'a', sellerId: 'sel-1', code: '42501' }]);

    warn.mockClear();
    patchTable('web_intake_items', (q) => {
      q.range = () => Promise.resolve({ data: null, error: { ...error, code: 'PGRST116' } });
    });
    expect(await sellerNotificationsService.notifyLatePrices()).toBe(0);
    expect(warn.mock.calls.map((c) => c[1])).toStrictEqual([{ code: 'PGRST116' }]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('PRIVATE-TEXT');
  });

  it('a failing read is logged, not thrown', async () => {
    const warn = vi.spyOn(logger, 'warn');
    vi.mocked(getSupabaseClient).mockImplementation(() => {
      throw new Error('PRIVATE-TEXT');
    });
    await expect(sellerNotificationsService.notifyLatePrices()).resolves.toBe(0);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('PRIVATE-TEXT');
  });
});
