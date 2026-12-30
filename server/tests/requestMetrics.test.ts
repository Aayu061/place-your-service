import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RequestMetricsService, requestMetrics, routePattern } from '../src/services/requestMetrics.service.js';
import { requestLoggerMiddleware } from '../src/middleware/logger.js';
import { logger } from '../src/utils/logger.js';
import { app } from '../src/app.js';
import * as supabaseLib from '../src/lib/supabase.js';

const T0 = Date.parse('2026-12-31T06:00:00Z');
const MIN = 60_000;
const hit = (m: RequestMetricsService, n: number, over: Partial<{ ms: number; status: number; route: string }> = {}, at = T0) => {
  for (let i = 0; i < n; i++) m.record({ method: 'GET', route: '/customers', status: 200, ms: 50, ...over }, at);
};

describe('request metrics', () => {
  let m: RequestMetricsService;
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.restoreAllMocks();
    m = new RequestMetricsService();
    warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  });

  it('100 requests of 1..100 ms -> p50 50, p95 95; slowest route first', () => {
    for (let ms = 1; ms <= 100; ms++) m.record({ method: 'GET', route: '/a', status: ms <= 3 ? 500 : 404, ms }, T0);
    hit(m, 1, { ms: 900 });
    const { routes, windowMinutes } = m.summary(new Date(T0));
    expect(windowMinutes).toBe(15);
    expect(routes.map((r) => r.route)).toEqual(['/customers', '/a']);
    expect(routes[1]).toEqual({ method: 'GET', route: '/a', count: 100, p50: 50, p95: 95, errorRate: 0.03 });
  });

  it('requests older than 15 minutes drop out; at most 1,000 samples a route are kept', () => {
    hit(m, 1200);
    expect(m.summary(new Date(T0 + 14 * MIN)).routes[0].count).toBe(1000);
    expect(m.summary(new Date(T0 + 15 * MIN)).routes).toEqual([]);
  });

  it('19 slow requests -> no alert; 20 -> one; again within the hour -> none; after the hour -> one more', () => {
    hit(m, 19, { ms: 2500 });
    m.checkAlerts(new Date(T0));
    expect(warn).not.toHaveBeenCalled();
    hit(m, 1, { ms: 2500 });
    m.checkAlerts(new Date(T0));
    m.checkAlerts(new Date(T0 + MIN));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('LATENCY_SLOW', { method: 'GET', route: '/customers', count: 20, p95: 2500, errorRate: 0 });
    hit(m, 20, { ms: 2500 }, T0 + 61 * MIN);
    m.checkAlerts(new Date(T0 + 61 * MIN));
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('more than 5 % server errors -> ERRORS_HIGH; exactly 5 % -> none', () => {
    hit(m, 19);
    hit(m, 1, { status: 503 });
    m.checkAlerts(new Date(T0));
    expect(warn).not.toHaveBeenCalled();
    hit(m, 1, { status: 503 });
    m.checkAlerts(new Date(T0));
    expect(warn).toHaveBeenCalledWith('ERRORS_HIGH', expect.objectContaining({ route: '/customers' }));
  });
});

describe('what the server records', () => {
  const seen = () => vi.mocked(requestMetrics.record).mock.calls.map(([e]) => `${e.method} ${e.route} ${e.status}`);
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(requestMetrics, 'record').mockImplementation(() => {});
  });

  it('uses the route pattern, also for an error answer: two customers are one route, no id is kept', async () => {
    const small = express();
    small.use(requestLoggerMiddleware);
    const api = express.Router();
    const customers = express.Router();
    customers.get('/', (_req, res) => void res.json({}));
    customers.get('/:id', (_req, res) => void res.json({}));
    customers.get('/:id/fail', (_req, _res, next) => next(new Error('x')));
    api.use('/customers', customers);
    small.use('/api/v1', api);
    small.use(((_e, _req, res, _next) => void res.status(500).json({})) as express.ErrorRequestHandler);
    for (const p of ['/customers', '/customers/1?search=98', '/customers/ravi-kumar', '/customers/2/fail', '/nothing/9876543210']) {
      await request(small).get(`/api/v1${p}`);
    }
    expect(seen()).toEqual([
      'GET /customers 200', 'GET /customers/:id 200', 'GET /customers/:id 200', 'GET /customers/:id/fail 500', 'GET unmatched 404',
    ]);
  });

  it('a mount path that is not a fixed word is hidden', () => {
    expect(routePattern({ originalUrl: '/api/v1/x/9f1c/end', route: { path: '/end' } } as never)).toBe('/x/:id/end');
  });

  it('health pings are not counted', async () => {
    vi.spyOn(supabaseLib, 'checkSupabaseConnection').mockResolvedValue({ connected: true, latencyMs: 1 });
    await request(app).get('/');
    await request(app).get('/api/v1/health');
    await request(app).get('/api/v1/health/ready');
    expect(seen()).toEqual([]);
  });
});
