import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getSupabaseClient } from '../src/lib/supabase.js';
import { outboxService, OutboundEvent, PermanentOutboxError } from '../src/services/outbox.service.js';
import { handleEnquiryHandover, queueEnquiryHandover, registerEnquiryHandover } from '../src/services/marketplace/enquiryHandover.js';
import { logger } from '../src/utils/logger.js';

vi.mock('../src/lib/supabase.js', () => ({ getSupabaseClient: vi.fn() }));

type Row = Record<string, any>;
let db: Record<string, Row[]>;
let writes: string[];
/** Returns a database error instead of running the matching call. */
let failWhen: ((table: string, op: string, filters: Row) => boolean) | null;

function query(table: string) {
  const tests: Array<(r: Row) => boolean> = [];
  const eqs: Row = {};
  let op: 'select' | 'insert' | 'update' = 'select';
  let payload: any = null;
  const run = async () => {
    if (failWhen?.(table, op, eqs)) return { data: null, error: { message: 'connection lost' } };
    const rows = (db[table] ??= []);
    if (op === 'insert') {
      writes.push(`insert ${table}`);
      rows.push({ ...payload });
      return { data: [payload], error: null };
    }
    const matched = rows.filter((r) => tests.every((t) => t(r)));
    if (op === 'update') {
      matched.forEach((r) => Object.assign(r, payload));
      if (matched.length) writes.push(`update ${table}`);
    }
    return { data: matched.map((r) => ({ ...r })), error: null };
  };
  const b: any = {
    select: () => b,
    insert: (p: any) => ((op = 'insert'), (payload = p), b),
    update: (p: any) => ((op = 'update'), (payload = p), b),
    eq: (c: string, v: any) => ((eqs[c] = v), tests.push((r) => r[c] === v), b),
    is: (c: string, v: any) => (tests.push((r) => (r[c] ?? null) === v), b),
    in: (c: string, vs: any[]) => (tests.push((r) => vs.includes(r[c])), b),
    maybeSingle: async () => {
      const r = await run();
      return { data: r.data?.[0] ?? null, error: r.error };
    },
    then: (res: any, rej: any) => run().then(res, rej),
  };
  return b;
}

const line = (id: string, sellerId: string, over: Row = {}): Row => ({
  id, intake_id: 'intake-1', seller_id: sellerId, item_type: 'PRODUCT', line_status: 'QUOTE_PENDING',
  seller_notified_at: null, seller_notified_by: null, updated_at: '2026-12-01T00:00:00.000Z', ...over,
});
const seller = (id: string, over: Row = {}): Row => ({ id, status: 'ACTIVE', is_first_party: false, ...over });
const user = (id: string, sellerId: string, over: Row = {}): Row => ({ id, seller_id: sellerId, revoked_at: null, must_change_password: false, ...over });

/** An old event on purpose: the 24-hour rule of the customer emails does not apply to the hand-over. */
const event = (payload: Record<string, unknown> = { intakeId: 'intake-1' }): OutboundEvent => ({
  id: 'evt-1', event_type: 'SELLER_ENQUIRY_HANDOVER', aggregate_type: 'WEB_INTAKE', aggregate_id: 'intake-1',
  payload, attempt_count: 1, max_attempts: 8, created_at: '2026-01-01T00:00:00.000Z',
});

const stamped = () => db.web_intake_items.filter((l) => l.seller_notified_at).map((l) => l.id).sort();
const byId = (id: string) => db.web_intake_items.find((l) => l.id === id)!;

beforeEach(() => {
  vi.stubEnv('SELLER_PORTAL_ENABLED', 'true');
  vi.stubEnv('EMAIL_AUTO_SEND_CUSTOMER_UPDATES', 'false'); // the email switch does not apply either
  writes = [];
  failWhen = null;
  db = {
    web_intakes: [{ id: 'intake-1', status: 'APPROVED', contact_name: 'Asha Patil', contact_phone: '9820099887' }],
    web_intake_items: [line('l1', 'sel-1'), line('l2', 'sel-1')],
    sellers: [seller('sel-1'), seller('sel-2')],
    seller_users: [user('su-1', 'sel-1')],
    activity_logs: [],
    outbound_events: [],
  };
  vi.mocked(getSupabaseClient).mockReturnValue({ from: (t: string) => query(t) } as any);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  outboxService.unregisterAll();
});

describe('seller enquiry hand-over after approval (S14 R2.3)', () => {
  it('stamps the QUOTE_PENDING lines of an ACTIVE outside seller with a usable login; notified_by stays null; returns DONE', async () => {
    db.web_intake_items.push(
      line('quoted', 'sel-1', { line_status: 'QUOTED' }),
      line('cancelled', 'sel-1', { line_status: 'CANCELLED' }),
      line('service', 'sel-1', { item_type: 'SERVICE' }),
      line('elsewhere', 'sel-1', { intake_id: 'intake-2' }),
    );
    expect(await handleEnquiryHandover(event())).toBe('DONE');
    expect(stamped()).toEqual(['l1', 'l2']);
    expect(byId('l1').seller_notified_by).toBeNull();
    expect(Date.parse(byId('l1').seller_notified_at)).toBeGreaterThan(Date.now() - 60_000);
    expect(byId('l1').updated_at).toBe(byId('l1').seller_notified_at);
  });

  it.each<[string, () => void]>([
    ['switch off', () => vi.stubEnv('SELLER_PORTAL_ENABLED', '')],
    ['seller SUSPENDED', () => (db.sellers[0].status = 'SUSPENDED')],
    ['no user', () => (db.seller_users = [])],
    ['user revoked', () => (db.seller_users[0].revoked_at = '2026-12-01T00:00:00Z')],
    ['first password not set', () => (db.seller_users[0].must_change_password = true)],
    ['first-party seller', () => (db.sellers[0].is_first_party = true)],
    ['intake not APPROVED', () => (db.web_intakes[0].status = 'PENDING_REVIEW')],
  ])('%s -> no line changes, SKIPPED', async (_name, arrange) => {
    arrange();
    expect(await handleEnquiryHandover(event())).toBe('SKIPPED');
    expect(stamped()).toEqual([]);
    expect(writes).toEqual([]);
  });

  it('two sellers, only one with a login: only that seller\'s lines are stamped', async () => {
    db.web_intake_items.push(line('o1', 'sel-2'));
    expect(await handleEnquiryHandover(event())).toBe('DONE');
    expect(stamped()).toEqual(['l1', 'l2']);
  });

  it('second seller fails -> throws; the retry stamps it and leaves the first seller\'s time unchanged', async () => {
    db.web_intake_items.push(line('o1', 'sel-2'));
    db.seller_users.push(user('su-2', 'sel-2'));
    failWhen = (table, op, eqs) => table === 'web_intake_items' && op === 'update' && eqs.seller_id === 'sel-2';
    await expect(handleEnquiryHandover(event())).rejects.toThrow(/connection lost/);
    expect(stamped()).toEqual(['l1', 'l2']);
    const first = '2026-12-01T10:00:00.000Z';
    byId('l1').seller_notified_at = first;
    failWhen = null;
    expect(await handleEnquiryHandover(event())).toBe('DONE');
    expect(stamped()).toEqual(['l1', 'l2', 'o1']);
    expect(byId('l1').seller_notified_at).toBe(first);
    expect(db.activity_logs.map((a) => a.seller_id)).toEqual(['sel-1', 'sel-2']);
  });

  it.each(['web_intakes', 'web_intake_items', 'sellers', 'seller_users'])('a failed read of %s throws, so the event is retried', async (failing) => {
    failWhen = (table, op) => table === failing && op === 'select';
    await expect(handleEnquiryHandover(event())).rejects.toThrow(/connection lost/);
    expect(stamped()).toEqual([]);
  });

  it('lines staff already handed over keep their time and notified_by', async () => {
    const at = '2026-12-02T08:00:00.000Z';
    Object.assign(byId('l1'), { seller_notified_at: at, seller_notified_by: 'u-staff' });
    expect(await handleEnquiryHandover(event())).toBe('DONE');
    expect(byId('l1')).toMatchObject({ seller_notified_at: at, seller_notified_by: 'u-staff' });
    expect(byId('l2').seller_notified_at).not.toBeNull();
    expect(db.activity_logs[0].details.lineCount).toBe(1);
    // run again: nothing left, no second activity row
    expect(await handleEnquiryHandover(event())).toBe('SKIPPED');
    expect(db.activity_logs).toHaveLength(1);
  });

  it('one ESS_ENQUIRY_HANDED_OVER activity per seller: actorKind SYSTEM, sellerId, lineCount; no customer data', async () => {
    db.web_intake_items.push(line('o1', 'sel-2'));
    db.seller_users.push(user('su-2', 'sel-2'), user('su-3', 'sel-2'));
    await handleEnquiryHandover(event());
    const row = (sellerId: string, lineCount: number) => ({
      actor_profile_id: null, actor_kind: 'SYSTEM', seller_id: sellerId, action: 'ESS_ENQUIRY_HANDED_OVER',
      entity_type: 'WEB_INTAKE', entity_id: 'intake-1', details: { sellerId, lineCount }, ip_address: null,
    });
    expect(db.activity_logs).toEqual([row('sel-1', 2), row('sel-2', 1)]);
  });

  it('a payload without intakeId is a PermanentOutboxError', async () => {
    await expect(handleEnquiryHandover(event({}))).rejects.toBeInstanceOf(PermanentOutboxError);
  });

  it('queues one event per enquiry, ids only, and registers its handler', async () => {
    const enqueue = vi.spyOn(outboxService, 'enqueue');
    await queueEnquiryHandover('intake-1');
    expect(enqueue).toHaveBeenCalledWith({
      eventType: 'SELLER_ENQUIRY_HANDOVER', aggregateType: 'WEB_INTAKE', aggregateId: 'intake-1',
      payload: { intakeId: 'intake-1' }, idempotencyKey: 'seller-handover:intake-1',
    });
    registerEnquiryHandover();
    expect(outboxService.registeredTypes()).toEqual(['SELLER_ENQUIRY_HANDOVER']);
  });

  it('a queue failure never throws; the warning holds the intake id only', async () => {
    vi.spyOn(outboxService, 'enqueue').mockRejectedValue(new Error('insert failed for 9820099887'));
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    await expect(queueEnquiryHandover('intake-1')).resolves.toBeUndefined();
    expect(warn.mock.calls).toEqual([['Seller enquiry hand-over was not queued', { intakeId: 'intake-1' }]]);
  });
});
