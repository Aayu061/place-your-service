import type { Request } from 'express';
import { logger } from '../utils/logger.js';

const WINDOW_MINUTES = 15;
const WINDOW_MS = WINDOW_MINUTES * 60_000;
const HOUR_MS = 60 * 60_000;
/** The GitHub check that emails the owner runs only every 4 to 8 hours, so an alert stays visible longer than that. */
const ALERT_VISIBLE_MS = 12 * HOUR_MS;
const MAX_SAMPLES = 1000;
const MIN_REQUESTS = 20;
const SLOW_P95_MS = 2000;
const MAX_ERROR_RATE = 0.05;

export type RequestAlert = 'LATENCY_SLOW' | 'ERRORS_HIGH';

interface Sample { at: number; ms: number; failed: boolean }

export interface RouteLatency { method: string; route: string; count: number; p50: number; p95: number; errorRate: number }
export interface LatencySummary { windowMinutes: 15; since: string; routes: RouteLatency[] }

/**
 * The route as written in the code ("/customers/:id"), never the address with its ids. Built from the address and the
 * route's own path, because req.baseUrl is already reset when an error answer is finished.
 */
export function routePattern(req: Pick<Request, 'originalUrl' | 'route'>): string {
  const own = (req.route as { path?: unknown } | undefined)?.path;
  if (typeof own !== 'string') return 'unmatched';
  const ownParts = own.split('/').filter(Boolean);
  const parts = req.originalUrl.split('?')[0].split('/').filter(Boolean);
  const mount = parts.slice(0, Math.max(parts.length - ownParts.length, 0));
  // Mount paths are fixed words; anything else is hidden all the same.
  const prefix = mount.map((p) => (/^[a-z][a-z0-9-]*$/.test(p) && p.length <= 30 ? p : ':id'));
  return `/${[...prefix, ...ownParts].join('/')}`.replace(/^\/api\/v1(?=\/)/, '');
}

const percentile = (sorted: number[], q: number) => sorted[Math.max(Math.ceil(sorted.length * q) - 1, 0)];

/** Response times per route, in this server's memory: empty after a restart (`since` says from when). */
export class RequestMetricsService {
  private readonly since = new Date().toISOString();
  private readonly samples = new Map<string, Sample[]>();
  /** `${alert} ${route key}` -> when it was last written to the log. */
  private readonly logged = new Map<string, number>();
  private readonly lastSeen = new Map<RequestAlert, number>();

  record(e: { method: string; route: string; status: number; ms: number }, at = Date.now()): void {
    const key = `${e.method} ${e.route}`;
    const list = this.samples.get(key) ?? [];
    list.push({ at, ms: e.ms, failed: e.status >= 500 });
    if (list.length > MAX_SAMPLES) list.shift();
    this.samples.set(key, list);
  }

  summary(now = new Date()): LatencySummary {
    const oldest = now.getTime() - WINDOW_MS;
    const routes: RouteLatency[] = [];
    for (const [key, all] of this.samples) {
      const recent = all.filter((s) => s.at > oldest);
      if (recent.length === 0) {
        this.samples.delete(key);
        continue;
      }
      this.samples.set(key, recent);
      const times = recent.map((s) => s.ms).sort((a, b) => a - b);
      const space = key.indexOf(' ');
      routes.push({
        method: key.slice(0, space),
        route: key.slice(space + 1),
        count: recent.length,
        p50: percentile(times, 0.5),
        p95: percentile(times, 0.95),
        errorRate: recent.filter((s) => s.failed).length / recent.length,
      });
    }
    routes.sort((a, b) => b.p95 - a.p95);
    return { windowMinutes: WINDOW_MINUTES, since: this.since, routes };
  }

  /** Writes one WARN per route per hour. Run every minute (server.ts). */
  checkAlerts(now = new Date()): void {
    const time = now.getTime();
    for (const r of this.summary(now).routes) {
      if (r.count < MIN_REQUESTS) continue;
      if (r.p95 > SLOW_P95_MS) this.raise('LATENCY_SLOW', r, time);
      if (r.errorRate > MAX_ERROR_RATE) this.raise('ERRORS_HIGH', r, time);
    }
  }

  /** The alerts seen in the last 12 hours: names only. */
  activeAlerts(now = new Date()): RequestAlert[] {
    return [...this.lastSeen].filter(([, at]) => now.getTime() - at < ALERT_VISIBLE_MS).map(([name]) => name).sort();
  }

  private raise(name: RequestAlert, r: RouteLatency, time: number): void {
    this.lastSeen.set(name, time);
    const key = `${name} ${r.method} ${r.route}`;
    if (time - (this.logged.get(key) ?? -Infinity) < HOUR_MS) return;
    this.logged.set(key, time);
    logger.warn(name, { method: r.method, route: r.route, count: r.count, p95: r.p95, errorRate: Number(r.errorRate.toFixed(3)) });
  }
}

export const requestMetrics = new RequestMetricsService();
