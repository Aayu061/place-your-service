import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import app from '../src/app.js';
import { getSupabaseClient } from '../src/lib/supabase.js';
import { essSellerRouter } from '../src/routes/ess/seller.js';
import { integrationService } from '../src/services/integration.service.js';
import { signRequest } from '../src/utils/integrationSignature.js';
import { KEY_ID, SECRET, TOKENS, installSellerDb } from './helpers/sellerFakeDb.js';

vi.mock('../src/lib/supabase.js', () => ({ getSupabaseClient: vi.fn() }));

/** Every route on the seller router. A route missing here (or an entry with no route) fails the first test. */
const SELLER_ACCESS: string[] = ['GET /me', 'POST /password'];

function mountPath(layer: any): string {
  const src: string = layer.regexp?.source ?? '';
  if (layer.regexp?.fast_slash || src === '^\\/?(?=\\/|$)') return '';
  return src.replace('\\/?(?=\\/|$)', '').replace(/^\^/, '').replace(/\\\//g, '/');
}
function walk(stack: any[], prefix = ''): string[] {
  const out: string[] = [];
  for (const layer of stack) {
    if (layer.route) {
      for (const method of Object.keys(layer.route.methods)) {
        if (layer.route.methods[method]) out.push(`${method.toUpperCase()} ${(prefix + layer.route.path).replace(/(.)\/$/, '$1')}`);
      }
    } else if (layer.name === 'router' && layer.handle?.stack) out.push(...walk(layer.handle.stack, prefix + mountPath(layer)));
  }
  return out;
}

const ROOT = '/api/v1/ess/seller';
function send(method: string, path: string, opts: { signed?: boolean; token?: string; scopes?: string[] } = {}) {
  const url = `${ROOT}${path}`;
  const raw = method === 'POST' ? JSON.stringify({ password: 'correct horse battery staple' }) : '';
  let r = (request(app) as any)[method.toLowerCase()](url);
  if (opts.signed !== false) r = r.set(signRequest({ keyId: KEY_ID, secret: SECRET, method, pathWithQuery: url, body: raw }));
  if (opts.token) r = r.set('X-PYS-Actor-Token', opts.token);
  if (raw) r = r.set('Content-Type', 'application/json').send(raw);
  return r;
}

beforeEach(() => {
  vi.stubEnv('SELLER_PORTAL_ENABLED', 'true');
  installSellerDb();
  integrationService.clearCache();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('router-level switch and signature (T2-1)', () => {
  it('switch off: any path under /seller answers 503, also one with no route, before any session lookup', async () => {
    vi.stubEnv('SELLER_PORTAL_ENABLED', 'false');
    const db = vi.mocked(getSupabaseClient)() as any;
    for (const [m, p] of [['GET', '/me'], ['GET', '/not-a-route'], ['POST', '/password']]) {
      const res = await send(m, p, { token: TOKENS.owner });
      expect(res.status, `${m} ${p}`).toBe(503);
      expect(res.body.error.code).toBe('SELLER_PORTAL_DISABLED');
      expect(res.headers['cache-control']).toBe('no-store');
    }
    expect(db.auth.getUser).not.toHaveBeenCalled();
  });

  it('an unsigned request is 401 even for a path with no route, switch on or off', async () => {
    for (const v of ['true', 'false']) {
      vi.stubEnv('SELLER_PORTAL_ENABLED', v);
      expect((await send('GET', '/not-a-route', { signed: false })).status).toBe(401);
    }
  });
});

describe('seller route access table', () => {
  it('every route is in the table and every table entry has a route', () => {
    const routes = walk((essSellerRouter as any).stack).sort();
    expect(routes).toEqual([...SELLER_ACCESS].sort());
    expect(new Set(routes).size).toBe(routes.length);
  });

  describe.each(SELLER_ACCESS)('%s', (key) => {
    const [method, path] = key.split(' ');
    it('unsigned -> 401', async () => {
      expect((await send(method, path, { signed: false, token: TOKENS.owner })).status).toBe(401);
    });
    it('a key without seller:access (admin:access only) -> 403', async () => {
      const db = vi.mocked(getSupabaseClient)();
      const rows = (await (db as any).from('integration_client_keys').select()).data as any[];
      rows[0].integration_clients.scopes = ['admin:access'];
      integrationService.clearCache();
      expect((await send(method, path, { token: TOKENS.owner })).status).toBe(403);
    });
    it('no session -> 401', async () => {
      expect((await send(method, path)).status).toBe(401);
    });
    it('an ESS staff session -> 403', async () => {
      expect((await send(method, path, { token: TOKENS.essStaff })).status).toBe(403);
    });
    it('a customer-portal session token sent as the actor token (getUser refuses it) -> 401', async () => {
      const db = vi.mocked(getSupabaseClient)() as any;
      const res = await send(method, path, { token: 'portal-session-token-ab12cd34' });
      expect(res.status).toBe(401);
      expect(db.auth.getUser).toHaveBeenCalledWith('portal-session-token-ab12cd34');
    });
    it('a customer-portal session token (wrong header) -> 401', async () => {
      const url = `${ROOT}${path}`;
      const raw = method === 'POST' ? '{}' : '';
      let r = (request(app) as any)[method.toLowerCase()](url).set(signRequest({ keyId: KEY_ID, secret: SECRET, method, pathWithQuery: url, body: raw }));
      r = r.set('X-PYS-Customer-Session', TOKENS.owner);
      if (raw) r = r.set('Content-Type', 'application/json').send(raw);
      expect((await r).status).toBe(401);
    });
    it('a revoked seller user -> 403', async () => {
      expect((await send(method, path, { token: TOKENS.revoked })).status).toBe(403);
    });
    it('a stale or ended session -> 401', async () => {
      expect((await send(method, path, { token: TOKENS.gone })).status).toBe(401);
      expect((await send(method, path, { token: TOKENS.stale })).status).toBe(401);
    });
  });
});
