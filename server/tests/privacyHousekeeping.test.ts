import { describe, it, expect, vi, beforeEach } from 'vitest';
import { getSupabaseClient } from '../src/lib/supabase.js';
import {
  INTAKE_IP_FINGERPRINT_DAYS,
  REJECTED_REQUEST_DAYS,
  TRACKING_FAILURE_DAYS,
  privacyHousekeepingService,
} from '../src/services/privacyHousekeeping.service.js';

vi.mock('../src/lib/supabase.js', () => ({ getSupabaseClient: vi.fn() }));

type Call = { table: string; op: string; args: unknown[] };

/** Records every query step; each table answers with the result given for it. */
function fakeDb(results: Record<string, { data: unknown[] | null; error: unknown }>) {
  const calls: Call[] = [];
  const from = (table: string) => {
    const chain: Record<string, unknown> = {};
    for (const op of ['update', 'delete', 'lt', 'not', 'or', 'eq']) {
      chain[op] = (...args: unknown[]) => {
        calls.push({ table, op, args });
        return chain;
      };
    }
    chain.select = async () => results[table];
    return chain;
  };
  vi.mocked(getSupabaseClient).mockReturnValue({ from: vi.fn(from) } as never);
  return calls;
}

beforeEach(() => vi.mocked(getSupabaseClient).mockReset());

describe('S12 / E2: internet-address fingerprints are removed when no longer needed', () => {
  const now = new Date('2026-12-31T10:00:00.000Z');

  it('clears the fingerprint (only) on requests older than the period, and deletes old unlocked tracking counters', async () => {
    const calls = fakeDb({
      web_intakes: { data: [{ id: 'a' }, { id: 'b' }], error: null },
      tracking_lookup_failures: { data: [{ key_hash: 'k' }], error: null },
    });
    const res = await privacyHousekeepingService.purgeOldIpFingerprints(now);
    expect(res).toEqual({ intakes: 2, trackingFailures: 1 });

    const intake = calls.filter((c) => c.table === 'web_intakes');
    expect(intake).toEqual([
      { table: 'web_intakes', op: 'update', args: [{ client_ip_hash: null }] },
      { table: 'web_intakes', op: 'lt', args: ['created_at', new Date(now.getTime() - INTAKE_IP_FINGERPRINT_DAYS * 86_400_000).toISOString()] },
      { table: 'web_intakes', op: 'not', args: ['client_ip_hash', 'is', null] },
    ]);
    expect(calls.some((c) => c.table === 'web_intakes' && c.op === 'delete')).toBe(false); // the request itself stays

    const tracking = calls.filter((c) => c.table === 'tracking_lookup_failures');
    expect(tracking[0]).toEqual({ table: 'tracking_lookup_failures', op: 'delete', args: [] });
    expect(tracking[1]).toEqual({
      table: 'tracking_lookup_failures',
      op: 'lt',
      args: ['updated_at', new Date(now.getTime() - TRACKING_FAILURE_DAYS * 86_400_000).toISOString()],
    });
    // A counter that is still locking someone out is never deleted early.
    expect(tracking[2]).toEqual({ table: 'tracking_lookup_failures', op: 'or', args: [`locked_until.is.null,locked_until.lt.${now.toISOString()}`] });
  });

  it('the proposed periods (to be confirmed, Q5): 30 days for requests, 2 days for tracking counters', () => {
    expect(INTAKE_IP_FINGERPRINT_DAYS).toBe(30);
    expect(TRACKING_FAILURE_DAYS).toBe(2);
  });

  it('a failed step is reported as null and does not stop the other', async () => {
    fakeDb({
      web_intakes: { data: null, error: { message: 'down' } },
      tracking_lookup_failures: { data: [], error: null },
    });
    expect(await privacyHousekeepingService.purgeOldIpFingerprints(now)).toEqual({ intakes: null, trackingFailures: 0 });
  });
});

describe('rejected website requests are deleted 30 days after the rejection', () => {
  const now = new Date('2026-12-31T10:00:00.000Z');
  const DAY = 86_400_000;
  type Row = { id: string; status: string; reviewed_at: string | null };
  const row = (id: string, status: string, days: number | null): Row => ({
    id,
    status,
    reviewed_at: days === null ? null : new Date(now.getTime() - days * DAY).toISOString(),
  });

  /** A small database that really filters, so a missing condition deletes the wrong row and the test sees it. */
  function realDb(intakes: Row[], linked: string[] = [], fail: Partial<Record<'read' | 'sellers' | 'delete', true>> = {}) {
    const store = { intakes, onRead: () => {} };
    const from = (table: string) => {
      const tests: Array<(r: any) => boolean> = [];
      let deleting = false;
      let max = Infinity;
      const chain: any = {
        select: () => chain,
        order: () => chain,
        limit: (n: number) => ((max = n), chain),
        delete: () => ((deleting = true), chain),
        eq: (c: string, v: unknown) => (tests.push((r) => r[c] === v), chain),
        lt: (c: string, v: string) => (tests.push((r) => r[c] !== null && r[c] < v), chain),
        in: (c: string, v: unknown[]) => (tests.push((r) => v.includes(r[c])), chain),
        then: (done: (r: unknown) => unknown) => {
          const kind = table === 'sellers' ? 'sellers' : deleting ? 'delete' : 'read';
          if (fail[kind]) return done({ data: null, error: { message: 'down' } });
          const rows = table === 'sellers' ? linked.map((id) => ({ created_from_intake_id: id })) : store.intakes;
          const hit = rows.filter((r) => tests.every((t) => t(r))).slice(0, max);
          if (deleting) {
            // The foreign key: one linked row makes the whole statement fail.
            if (hit.some((r: any) => linked.includes(r.id))) return done({ data: null, error: { code: '23503', message: 'fk' } });
            store.intakes = store.intakes.filter((r) => !hit.includes(r as never));
          }
          if (kind === 'read') store.onRead();
          return done({ data: hit, error: null });
        },
      };
      return chain;
    };
    vi.mocked(getSupabaseClient).mockReturnValue({ from: vi.fn(from) } as never);
    return store;
  }
  const left = (store: { intakes: Row[] }) => store.intakes.map((r) => r.id);

  it('deletes only REJECTED ones whose rejection is more than 30 days ago', async () => {
    expect(REJECTED_REQUEST_DAYS).toBe(30);
    const store = realDb([
      row('old', 'REJECTED', 31),
      row('today', 'REJECTED', 0),
      row('almost', 'REJECTED', 29.9),
      row('no-date', 'REJECTED', null),
      ...['PENDING_REVIEW', 'APPROVED', 'SPAM', 'DUPLICATE', 'WITHDRAWN', 'IMPORTED_ARCHIVE'].map((s) => row(s, s, 400)),
    ]);
    expect(await privacyHousekeepingService.purgeRejectedRequests(now)).toBe(1);
    expect(left(store)).toEqual(['today', 'almost', 'no-date', 'PENDING_REVIEW', 'APPROVED', 'SPAM', 'DUPLICATE', 'WITHDRAWN', 'IMPORTED_ARCHIVE']);
  });

  it('keeps a request that a seller was made from, and still deletes the others', async () => {
    const store = realDb([row('linked', 'REJECTED', 60), row('old', 'REJECTED', 60)], ['linked']);
    expect(await privacyHousekeepingService.purgeRejectedRequests(now)).toBe(1);
    expect(left(store)).toEqual(['linked']);
  });

  it('checks the status again when it deletes', async () => {
    const store = realDb([row('changed', 'REJECTED', 60)]);
    store.onRead = () => (store.intakes = [row('changed', 'APPROVED', 60)]);
    expect(await privacyHousekeepingService.purgeRejectedRequests(now)).toBe(0);
    expect(left(store)).toEqual(['changed']);
  });

  it.each(['read', 'sellers', 'delete'] as const)('deletes nothing and says null when the %s step fails', async (step) => {
    const store = realDb([row('old', 'REJECTED', 60)], [], { [step]: true });
    expect(await privacyHousekeepingService.purgeRejectedRequests(now)).toBeNull();
    expect(left(store)).toEqual(['old']);
  });

  it('nothing to delete: 0', async () => {
    realDb([row('today', 'REJECTED', 0)]);
    expect(await privacyHousekeepingService.purgeRejectedRequests(now)).toBe(0);
  });
});
