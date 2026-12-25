import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import app from '../src/app.js';
import { getSupabaseClient } from '../src/lib/supabase.js';
import { essSellerRouter } from '../src/routes/ess/seller.js';
import { resetSellerLimits, sellerLimitStores } from '../src/middleware/sellerLimits.js';
import { integrationService } from '../src/services/integration.service.js';
import { signRequest } from '../src/utils/integrationSignature.js';
import { KEY_ID, LISTING, SECRET, TOKENS, installSellerDb, type SellerFake } from './helpers/sellerFakeDb.js';

vi.mock('../src/lib/supabase.js', () => ({ getSupabaseClient: vi.fn() }));

/** Every route on the seller router. A route missing here (or an entry with no route) fails the first test. */
const SELLER_ACCESS: string[] = [
  'GET /me',
  'POST /password',
  // R2.2 seller listings and inventory (12 routes), and the seller photo upload link (Task 5)
  'GET /products',
  'GET /products/:id',
  'GET /products/:id/history',
  'GET /listings',
  'GET /listings/:id',
  'POST /listings',
  'POST /products/:id/revisions',
  'PATCH /listings/:id',
  'POST /listings/:id/submit',
  'POST /listings/:id/withdraw',
  'PUT /products/:id/stock',
  'POST /products/:id/take-down',
  'POST /products/:id/put-back',
  'POST /product-photos/upload-link',
  // R2.3 seller enquiries
  'GET /enquiries',
  'GET /overview',
  'POST /enquiries/:lineId/quote',
  'POST /enquiries/:lineId/close',
  // R2.4: what was done on the seller's account (falls into the listing rules: readable while not active)
  'GET /activity',
  // R2.4: the seller's messages (listing rules: readable while not active, marking read is a write)
  'GET /notifications',
  'POST /notifications/:id/read',
  'POST /notifications/read',
  // R2.4: company details and change requests (listing rules; sending is for the OWNER login only)
  'GET /company',
  'GET /change-requests',
  'POST /change-requests',
];
/** R2.5: signed, no session. Counting sign-in tries: exactly these two routes answer without a seller session. */
const SIGNED_NO_SESSION = ['POST /sign-in/attempt', 'POST /sign-in/success'];
/** Customer data: 403 for every seller that is not ACTIVE, reads included. */
const ENQUIRY_ROUTES = new Set(['GET /enquiries', 'POST /enquiries/:lineId/quote', 'POST /enquiries/:lineId/close']);
/** The two R2.1 routes a person reaches before the first password and while the seller is not active. */
const FIRST_ACCESS = new Set(['GET /me', 'POST /password']);
const LISTING_ROUTES = SELLER_ACCESS.filter((k) => !FIRST_ACCESS.has(k) && !ENQUIRY_ROUTES.has(k) && k !== 'GET /overview');

const MESSAGE_ID = '0b000000-0000-4000-8000-000000000001';

/** A concrete path: :id becomes a product or revision of the given seller (sel-1 unless said), :lineId an enquiry line. */
function concrete(path: string, seller: 'acme' | 'susp' = 'acme'): string {
  return path
    .replace(':lineId', 'line-1')
    .replace('/notifications/:id', `/notifications/${MESSAGE_ID}`)
    .replace('/listings/:id', `/listings/${seller === 'acme' ? LISTING.acmeRevision : LISTING.suspRevision}`)
    .replace('/products/:id', `/products/${seller === 'acme' ? LISTING.acmeProduct : LISTING.suspProduct}`);
}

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

let fake: SellerFake;
beforeEach(() => {
  vi.stubEnv('SELLER_PORTAL_ENABLED', 'true');
  fake = installSellerDb();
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
    expect(routes).toEqual([...SELLER_ACCESS, ...SIGNED_NO_SESSION].sort());
    expect(new Set(routes).size).toBe(routes.length);
  });

  describe.each(SELLER_ACCESS)('%s', (key) => {
    const [method, pattern] = key.split(' ');
    const path = concrete(pattern);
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
    it('counted per seller user: over the request limit (and for a write the write limit) -> 429', async () => {
      const over = async (store: (typeof sellerLimitStores)['requests'], limit: number) => {
        resetSellerLimits();
        for (let i = 0; i < limit; i++) await store.increment('su-1'); // the owner's seller_users id
        const res = await send(method, path, { token: TOKENS.owner });
        expect(res.status).toBe(429);
        expect(res.body.error.code).toBe('SELLER_RATE_LIMITED');
      };
      await over(sellerLimitStores.requests, 300);
      if (method !== 'GET') await over(sellerLimitStores.writes, 60);
    });
    it('switch off -> 503 SELLER_PORTAL_DISABLED, before any session lookup', async () => {
      vi.stubEnv('SELLER_PORTAL_ENABLED', 'false');
      const res = await send(method, path, { token: TOKENS.owner });
      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe('SELLER_PORTAL_DISABLED');
      expect(fake.getUser).not.toHaveBeenCalled();
    });
  });
});

describe('signed, no session: the two sign-in routes (R2.5)', () => {
  it.each(SIGNED_NO_SESSION)('%s: unsigned -> 401, without seller:access -> 403, switch off -> 503', async (key) => {
    const [method, path] = key.split(' ');
    expect((await send(method, path, { signed: false, token: TOKENS.owner })).status).toBe(401);
    fake.db.integration_client_keys[0].integration_clients.scopes = ['admin:access'];
    integrationService.clearCache();
    expect((await send(method, path, { token: TOKENS.owner })).status).toBe(403);
    fake.db.integration_client_keys[0].integration_clients.scopes = ['seller:access'];
    integrationService.clearCache();
    vi.stubEnv('SELLER_PORTAL_ENABLED', 'false');
    expect((await send(method, path, { token: TOKENS.owner })).status).toBe(503);
    expect(fake.getUser).not.toHaveBeenCalled();
  });

  it('attempt never looks at a session; success needs a valid token but no seller membership', async () => {
    expect((await send('POST', '/sign-in/attempt', { token: 'bogus' })).status).toBe(422); // the body has no email
    expect(fake.getUser).not.toHaveBeenCalled();
    expect((await send('POST', '/sign-in/success')).status).toBe(401);
    expect((await send('POST', '/sign-in/success', { token: 'bogus' })).status).toBe(401);
    expect((await send('POST', '/sign-in/success', { token: TOKENS.revoked })).status).toBe(200);
  });
});

/** Everything a write could touch: the two listing tables, the enquiry lines and events, the messages, the audit log and the photo storage (upload links). */
const writable = () =>
  structuredClone({ p: fake.db.ess_products, r: fake.db.ess_product_revisions, l: fake.db.activity_logs, i: fake.db.web_intake_items, e: fake.db.outbound_events, n: fake.db.seller_notifications, c: fake.db.seller_change_requests, u: fake.storage.createSignedUploadUrl.mock.calls });

describe('seller listing routes: first password and non-active sellers (R2.2)', () => {
  describe.each(LISTING_ROUTES)('%s', (key) => {
    const [method, pattern] = key.split(' ');
    const isRead = method === 'GET';

    it('a seller still on the first password -> 403 PASSWORD_CHANGE_REQUIRED', async () => {
      const res = await send(method, concrete(pattern), { token: TOKENS.fresh });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');
    });

    it(isRead ? 'a suspended seller can read it: 200, no-store' : 'a suspended seller -> 403 "suspended", and nothing is written', async () => {
      const before = writable();
      const res = await send(method, concrete(pattern, 'susp'), { token: TOKENS.suspended });
      expect(res.headers['cache-control']).toBe('no-store');
      if (isRead) {
        expect(res.status).toBe(200);
      } else {
        expect(res.status).toBe(403);
        expect(res.body.error.message).toBe('Your seller account is suspended.');
      }
      expect(writable()).toEqual(before);
    });

    it(isRead ? 'a pending or rejected seller can read it too' : 'a pending or rejected seller -> 403 "not active", and nothing is written', async () => {
      const before = writable();
      for (const token of [TOKENS.pending, TOKENS.rejected]) {
        const res = await send(method, concrete(pattern, 'susp'), { token });
        if (isRead) {
          // the ids are the suspended seller's (another seller to them): a by-id read is 404, a list is 200
          expect(res.status).toBe(pattern.includes(':id') ? 404 : 200);
        } else {
          expect(res.status).toBe(403);
          expect(res.body.error.message).toBe('Your seller account is not active.');
        }
      }
      expect(writable()).toEqual(before);
    });
  });

  it('a suspended seller\'s GETs answer its own rows', async () => {
    const products = await send('GET', '/products', { token: TOKENS.suspended });
    expect(products.body.data.products.map((p: any) => p.productId)).toEqual([LISTING.suspProduct]);
    const listings = await send('GET', '/listings', { token: TOKENS.suspended });
    expect(listings.body.data.revisions.map((r: any) => r.id)).toEqual([LISTING.suspRevision]);
  });
});

describe('seller enquiry routes: first password and non-active sellers (R2.3)', () => {
  it.each([...ENQUIRY_ROUTES, 'GET /overview'])('%s: a seller still on the first password -> 403 PASSWORD_CHANGE_REQUIRED', async (key) => {
    const [method, path] = key.split(' ');
    const res = await send(method, path, { token: TOKENS.fresh });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');
  });

  it.each([...ENQUIRY_ROUTES])('%s: every seller that is not ACTIVE -> 403, reads included', async (key) => {
    const [method, path] = key.split(' ');
    const before = writable();
    const suspended = await send(method, path, { token: TOKENS.suspended });
    expect(suspended.status).toBe(403);
    expect(suspended.body.error.message).toBe('Your seller account is suspended. Customer details are not available.');
    for (const token of [TOKENS.pending, TOKENS.rejected]) {
      const res = await send(method, path, { token });
      expect(res.status).toBe(403);
      expect(res.body.error.message).toBe('Your seller account is not active.');
    }
    expect(writable()).toEqual(before);
  });
});
