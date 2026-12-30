import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { app } from '../src/app.js';
import * as supabaseLib from '../src/lib/supabase.js';
import { HealthAlertsService, healthAlertsService } from '../src/services/healthAlerts.service.js';
import { RequestMetricsService, requestMetrics } from '../src/services/requestMetrics.service.js';

const NOW = Date.parse('2026-12-31T06:00:00Z');
const MIN = 60_000;

/** Answers with the rows that pass the real filters of each query. */
let rows: Record<string, Array<Record<string, unknown>>>;
let dbError: { message: string } | null;
let reads: number;
function useFakeDb() {
  vi.spyOn(supabaseLib, 'getSupabaseClient').mockReturnValue({
    from: (table: string) => {
      reads += 1;
      let found = rows[table] ?? [];
      const q: Record<string, unknown> = {
        select: () => q,
        limit: () => q,
        eq: (c: string, v: unknown) => ((found = found.filter((r) => r[c] === v)), q),
        in: (c: string, v: unknown[]) => ((found = found.filter((r) => v.includes(r[c]))), q),
        lt: (c: string, v: string) => ((found = found.filter((r) => String(r[c]) < v)), q),
        gt: (c: string, v: string) => ((found = found.filter((r) => String(r[c]) > v)), q),
        then: (r: (v: unknown) => void) => r({ data: dbError ? null : found, error: dbError }),
      };
      return q;
    },
  } as never);
}
const ago = (min: number) => new Date(NOW - min * MIN).toISOString();

describe('health alerts', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    rows = {};
    dbError = null;
    reads = 0;
    useFakeDb();
  });

  it.each([
    ['email waiting 61 minutes', 'email_deliveries', { retryable: true, status: 'FAILED', created_at: ago(61), updated_at: ago(5) }, true],
    ['email waiting 59 minutes', 'email_deliveries', { retryable: true, status: 'PENDING', created_at: ago(59), updated_at: ago(59) }, false],
    ['email refused for good (wrong address, old sign-in code)', 'email_deliveries', { retryable: false, status: 'FAILED', created_at: ago(90), updated_at: ago(90) }, false],
    ['email sent', 'email_deliveries', { retryable: false, status: 'SENT', created_at: ago(90), updated_at: ago(90) }, false],
    ['email given up two days ago', 'email_deliveries', { retryable: true, status: 'FAILED', created_at: ago(3000), updated_at: ago(2880) }, false],
    ['report email waiting', 'service_report_email_deliveries', { retryable: true, status: 'PENDING', created_at: ago(61), updated_at: ago(61) }, true],
    ['event waiting', 'outbound_events', { status: 'PENDING', created_at: ago(61), updated_at: ago(61) }, true],
    ['event given up an hour ago', 'outbound_events', { status: 'DEAD', created_at: ago(70), updated_at: ago(60) }, true],
    ['event given up 25 hours ago', 'outbound_events', { status: 'DEAD', created_at: ago(1600), updated_at: ago(1500) }, false],
    ['event done', 'outbound_events', { status: 'DONE', created_at: ago(90), updated_at: ago(90) }, false],
  ])('%s', async (_name, table, row, stuck) => {
    rows[table] = [row];
    expect(await new HealthAlertsService().current(NOW)).toEqual({ ok: !stuck, alerts: stuck ? ['JOBS_STUCK'] : [] });
  });

  it('a slow or failing route is an alert, for 12 hours after it was last seen', () => {
    const m = new RequestMetricsService();
    for (let i = 0; i < 20; i++) m.record({ method: 'GET', route: '/a', status: 500, ms: 3000 }, NOW);
    m.checkAlerts(new Date(NOW));
    expect(m.activeAlerts(new Date(NOW))).toEqual(['ERRORS_HIGH', 'LATENCY_SLOW']);
    expect(m.activeAlerts(new Date(NOW + 11 * 60 * MIN))).toHaveLength(2);
    expect(m.activeAlerts(new Date(NOW + 12 * 60 * MIN))).toEqual([]);
  });

  it('many calls cause one look at the database a minute, also when it fails', async () => {
    const s = new HealthAlertsService();
    await Promise.all(Array.from({ length: 50 }, () => s.current(NOW)));
    expect(reads).toBe(4);
    dbError = { message: 'password authentication failed' };
    await s.current(NOW + MIN);
    expect(await s.current(NOW + MIN + 1)).toEqual({ ok: false, alerts: [] });
    expect(reads).toBe(8);
  });

  it('GET /api/v1/health/alerts: 200 with ok only; 503 with names only, no detail', async () => {
    Object.assign(healthAlertsService, { last: null });
    const fine = await request(app).get('/api/v1/health/alerts');
    expect([fine.status, fine.body]).toEqual([200, { ok: true }]);

    vi.spyOn(requestMetrics, 'activeAlerts').mockReturnValue(['LATENCY_SLOW']);
    const slow = await request(app).get('/api/v1/health/alerts');
    expect([slow.status, slow.body]).toEqual([503, { ok: false, alerts: ['LATENCY_SLOW'] }]);

    vi.mocked(requestMetrics.activeAlerts).mockReturnValue([]);
    Object.assign(healthAlertsService, { last: null });
    dbError = { message: 'password authentication failed' };
    const broken = await request(app).get('/api/v1/health/alerts');
    expect([broken.status, broken.body]).toEqual([503, { ok: false, alerts: [] }]);
  });
});
