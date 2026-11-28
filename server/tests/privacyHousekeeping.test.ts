import { describe, it, expect, vi, beforeEach } from 'vitest';
import { getSupabaseClient } from '../src/lib/supabase.js';
import {
  INTAKE_IP_FINGERPRINT_DAYS,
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
