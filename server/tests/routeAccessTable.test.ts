import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import app from '../src/app.js';
import { essAdminRouter } from '../src/routes/ess/admin.js';
import { getSupabaseClient } from '../src/lib/supabase.js';
import { sealSecret } from '../src/utils/secretBox.js';
import { signRequest } from '../src/utils/integrationSignature.js';
import { integrationService } from '../src/services/integration.service.js';

vi.mock('../src/lib/supabase.js', () => ({ getSupabaseClient: vi.fn() }));

/**
 * X-07: who may call every ESS admin route. The table below is the contract. The test walks the router, so a
 * new route that is not in the table fails, and so does a table entry with no route. For each route it then
 * checks the four refusals that must hold whatever the route does.
 *
 *  staff = ESS Staff or ESS Admin (PYS Admin counts as ESS Admin); admin = ESS Admin only.
 *  Listings (S14 F3): staff draft, edit, submit, withdraw and change stock / take down; admin approves, rejects and orders.
 *  PATCH /sellers/:id is `staff` at the route: the service answers 403 unless the seller is PENDING_REVIEW or the
 *  caller is ESS Admin (marketplaceSellers.test.ts, F2-09).
 */
const ACCESS: Record<string, 'staff' | 'admin'> = {
  'GET /me': 'staff',
  'GET /overview': 'staff',
  'GET /leads': 'staff',
  'GET /products': 'staff',
  'GET /product-photos': 'staff',
  'POST /product-photos/upload-link': 'staff',
  'POST /product-photos/delete': 'staff',
  'GET /content': 'staff',
  'GET /content/:key': 'staff',
  'PUT /content/:key': 'staff',
  'POST /content/:key/publish': 'admin',
  'GET /catalog-display': 'staff',
  'PATCH /catalog-display': 'admin',
  'GET /prices': 'staff',
  'PATCH /prices/services/:code': 'admin',
  'PATCH /prices/amc/:code': 'admin',
  'GET /service-areas': 'staff',
  'PUT /service-areas': 'admin',
  'DELETE /service-areas/:prefix': 'admin',
  'GET /enquiries': 'staff',
  'POST /enquiries/:lineId/quote': 'staff',
  'POST /enquiries/:lineId/close': 'staff',
  'POST /enquiries/:lineId/handover': 'staff',
  'GET /enquiries/:lineId/handover-text': 'staff',
  'POST /enquiries/:lineId/note': 'staff',
  'POST /enquiries/:lineId/remove-customer': 'staff',
  'GET /users': 'admin',
  'POST /users': 'admin',
  'DELETE /users/:id': 'admin',
  'GET /change-requests': 'admin',
  'POST /change-requests/:id/apply': 'admin',
  'POST /change-requests/:id/reject': 'admin',
  'GET /sellers': 'staff',
  'GET /sellers/:id': 'staff',
  'POST /sellers': 'staff',
  'GET /sellers/from-request/:intakeId': 'admin',
  'POST /sellers/from-request/:intakeId': 'admin',
  'PATCH /sellers/:id': 'staff',
  'POST /sellers/:id/verification': 'admin',
  'POST /sellers/:id/status': 'admin',
  'GET /sellers/:id/users': 'admin',
  'POST /sellers/:id/users': 'admin',
  'POST /sellers/:id/users/:userId/reissue': 'admin',
  'DELETE /sellers/:id/users/:userId': 'admin',
  'GET /listings': 'staff',
  'GET /listings/:id': 'staff',
  'POST /listings': 'staff',
  'PATCH /listings/:id': 'staff',
  'POST /listings/:id/submit': 'staff',
  'POST /listings/:id/withdraw': 'staff',
  'POST /listings/:id/approve': 'admin',
  'POST /listings/:id/reject': 'admin',
  'POST /listings/:id/close': 'admin',
  'POST /products/:id/revisions': 'staff',
  'GET /products/:id/history': 'staff',
  'PUT /products/:id/stock': 'staff',
  'POST /products/:id/take-down': 'staff',
  'POST /products/:id/put-back': 'staff',
  'PUT /products/:id/display-order': 'admin',
};

/** S14 R2.5: signed, no session. Counting sign-in tries: exactly these two routes answer without an ESS session. */
const SIGNED_NO_SESSION = ['POST /sign-in/attempt', 'POST /sign-in/success'];

/* ------------------------------------------------------------------ walk the Express 4 router */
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
        const full = (prefix + layer.route.path).replace(/(.)\/$/, '$1'); // a nested router's '/' is its mount path
        if (layer.route.methods[method]) out.push(`${method.toUpperCase()} ${full}`);
      }
    } else if (layer.name === 'router' && layer.handle?.stack) {
      out.push(...walk(layer.handle.stack, prefix + mountPath(layer)));
    }
  }
  return out;
}

/* ------------------------------------------------------------------ fake database */
const KEY_ID = 'essweb_00aa11bb22cc';
const SECRET = 'access-table-secret-0123456789abcdef';
type Row = Record<string, any>;
let db: Record<string, Row[]>;

function query(table: string) {
  const filters: Array<(r: Row) => boolean> = [];
  let op: 'select' | 'insert' | 'update' | 'delete' = 'select';
  let payload: any = null;
  const rows = () => (db[table] ??= []);
  const run = async () => {
    if (op === 'insert') {
      const items = Array.isArray(payload) ? payload : [payload];
      rows().push(...items.map((it: Row) => ({ id: `${table}-${rows().length + 1}`, ...it })));
      return { data: items, error: null };
    }
    const matched = rows().filter((r) => filters.every((f) => f(r)));
    if (op === 'update') matched.forEach((r) => Object.assign(r, payload));
    if (op === 'delete') db[table] = rows().filter((r) => !matched.includes(r));
    return { data: matched, error: null };
  };
  const b: any = {
    select: () => b,
    insert: (p: any) => ((op = 'insert'), (payload = p), b),
    update: (p: any) => ((op = 'update'), (payload = p), b),
    delete: () => ((op = 'delete'), b),
    eq: (c: string, v: any) => (c.includes('.') ? b : (filters.push((r) => r[c] === v), b)),
    is: (c: string, v: any) => (filters.push((r) => (r[c] ?? null) === v), b),
    in: (c: string, vs: any[]) => (filters.push((r) => vs.includes(r[c])), b),
    order: () => b,
    limit: () => b,
    maybeSingle: async () => {
      const r = await run();
      return { data: Array.isArray(r.data) ? r.data[0] ?? null : r.data, error: r.error };
    },
    single: async () => b.maybeSingle(),
    then: (res: any, rej: any) => run().then(res, rej),
  };
  return b;
}

function installDb() {
  db = {
    integration_client_keys: [
      {
        id: 'key-row-1', key_id: KEY_ID, secret_ciphertext: sealSecret(SECRET), status: 'ACTIVE', expires_at: null,
        integration_clients: { id: 'client-1', client_code: 'ESS_WEB', scopes: ['admin:access'], is_active: true },
      },
    ],
    integration_request_nonces: [],
    profiles: [
      { id: 'admin-user', full_name: 'Owner', email: 'owner@ess.test' },
      { id: 'ess-staff-user', full_name: 'Shop Staff', email: 'shop@ess.test' },
      { id: 'nobody-user', full_name: 'Nobody', email: 'nobody@ess.test' },
    ],
    staff: [{ id: 'staff-1', profile_id: 'admin-user', role: 'ADMIN', is_active: true }],
    app_role_grants: [{ id: 'g1', profile_id: 'ess-staff-user', role: 'ESS_STAFF', revoked_at: null }],
  };
  const tokens: Record<string, string> = { 'admin-token': 'admin-user', 'staff-token': 'ess-staff-user', 'nobody-token': 'nobody-user' };
  vi.mocked(getSupabaseClient).mockReturnValue({
    from: (t: string) => query(t),
    auth: {
      getUser: async (token: string) =>
        tokens[token]
          ? { data: { user: { id: tokens[token], email: `${tokens[token]}@x` } }, error: null }
          : { data: { user: null }, error: { message: 'bad token', status: 403 } },
    },
  } as any);
}

const ROOT = '/api/v1/ess/admin';
const concrete = (path: string) => path.replace(/:[A-Za-z]+/g, 'x');

function send(method: string, path: string, opts: { signed: boolean; token?: string }) {
  const url = `${ROOT}${concrete(path)}`;
  const verb = method.toLowerCase();
  let r = (request(app) as any)[verb](url);
  if (opts.signed) r = r.set(signRequest({ keyId: KEY_ID, secret: SECRET, method, pathWithQuery: url, body: '' }));
  if (opts.token) r = r.set('X-PYS-Actor-Token', opts.token);
  return r;
}

beforeEach(() => {
  installDb();
  integrationService.clearCache();
});
afterEach(() => vi.restoreAllMocks());

describe('X-07 ESS admin route access table', () => {
  const routes = walk((essAdminRouter as any).stack).sort();

  it('every route is in the table and every table entry has a route', () => {
    expect(routes).toEqual([...Object.keys(ACCESS), ...SIGNED_NO_SESSION].sort());
    expect(new Set(routes).size).toBe(routes.length);
  });

  describe.each(Object.entries(ACCESS))('%s (%s)', (key, level) => {
    const [method, path] = key.split(' ');
    it('unsigned request -> 401', async () => {
      expect((await send(method, path, { signed: false, token: 'admin-token' })).status).toBe(401);
    });
    it('signed but no actor token -> 401', async () => {
      expect((await send(method, path, { signed: true })).status).toBe(401);
    });
    it('signed with the token of a person without an ESS role -> 403', async () => {
      expect((await send(method, path, { signed: true, token: 'nobody-token' })).status).toBe(403);
    });
    it('an invalid actor token -> 401', async () => {
      expect((await send(method, path, { signed: true, token: 'bogus' })).status).toBe(401);
    });
    if (level === 'admin') {
      it('ESS Staff -> 403', async () => {
        expect((await send(method, path, { signed: true, token: 'staff-token' })).status).toBe(403);
      });
    }
  });

  it.each(SIGNED_NO_SESSION)('%s (signed, no session): unsigned -> 401, without admin:access -> 403', async (key) => {
    const [method, path] = key.split(' ');
    expect((await send(method, path, { signed: false, token: 'admin-token' })).status).toBe(401);
    db.integration_client_keys[0].integration_clients.scopes = ['seller:access'];
    integrationService.clearCache();
    expect((await send(method, path, { signed: true, token: 'admin-token' })).status).toBe(403);
  });

  it('attempt never looks at a session; success needs a valid token but no ESS role', async () => {
    expect((await send('POST', '/sign-in/attempt', { signed: true, token: 'bogus' })).status).toBe(422); // no email sent
    expect((await send('POST', '/sign-in/success', { signed: true })).status).toBe(401);
    expect((await send('POST', '/sign-in/success', { signed: true, token: 'bogus' })).status).toBe(401);
    expect((await send('POST', '/sign-in/success', { signed: true, token: 'nobody-token' })).status).toBe(200);
  });
});
