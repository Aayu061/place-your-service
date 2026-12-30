import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { createHash } from 'node:crypto';
import app from '../src/app.js';
import { requireCustomerAuth } from '../src/middleware/customerAuth.js';
import { getSupabaseClient } from '../src/lib/supabase.js';
import { integrationService } from '../src/services/integration.service.js';
import { resetSellerLimits } from '../src/middleware/sellerLimits.js';
import { signRequest } from '../src/utils/integrationSignature.js';
import { signTechToken } from '../src/utils/techAuth.js';
import { generateCustomerToken } from '../src/utils/customerAuth.js';
import { KEY_ID, LISTING, SECRET, TOKENS, fakeJwt, installSellerDb, type SellerFake } from './helpers/sellerFakeDb.js';
import { SIGNED_NO_SESSION } from './helpers/signInRoutes.js';

/**
 * S14 R2.5 (F10-01, -02, -04, -05): a seller token on every route of the server. The test walks the real app, so a new
 * route is covered by itself: unless it is added to the written list below, it has to refuse a seller.
 *
 * "No service is called" is checked twice. The last handler of every route (outside /ess/portal, whose session check
 * is inside the handler) is replaced by a stand-in that only records that it was reached. And the fake database
 * records every table, rpc, storage and account call: a refused call may only look up who the caller is, and writes
 * nothing but the signature check's own records.
 *
 * Limit: routes and routers are walked. A plain app.use function that answered requests by itself would not be seen.
 */

vi.hoisted(() => {
  // one run makes far more calls from one address and one seller user than the limits allow
  for (const name of [
    'RATE_LIMIT_MAX',
    'SELLER_RATE_LIMIT_REQUESTS',
    'SELLER_RATE_LIMIT_WRITES',
    'SELLER_RATE_LIMIT_UPLOADS',
    'SIGN_IN_RATE_LIMIT_MAX',
  ]) process.env[name] = '100000';
});
vi.mock('../src/lib/supabase.js', () => ({ getSupabaseClient: vi.fn(), createAuthClient: vi.fn() }));

/* ------------------------------------------------------------------ the written list: routes without a sign-in */
/** Health checks, sign-in of staff and technicians, the public website's own pages, the mail provider's webhook. */
const PUBLIC = [
  'GET /',
  'HEAD /',
  'GET /api/v1/health',
  'GET /api/v1/health/ready',
  'GET /api/v1/health/alerts', // names of alerts only, for the uptime job
  'GET /api/v1/catalog',
  'POST /api/v1/auth/login',
  'POST /api/v1/auth/logout',
  'POST /api/v1/tech/login',
  'GET /api/v1/portal/track',
  'POST /api/v1/webhooks/resend',
];
/** Signed by the ESS website's server; no person is signed in. */
const SIGNED_SITE = [
  'GET /api/v1/ess/ping',
  'GET /api/v1/ess/catalog',
  'POST /api/v1/ess/intakes',
  'GET /api/v1/ess/products',
  'GET /api/v1/ess/products/:id',
  'GET /api/v1/ess/content',
  'GET /api/v1/ess/areas',
  'GET /api/v1/ess/serviceability/:pincode',
  'POST /api/v1/ess/track',
  'GET /api/v1/ess/portal/status',
];
/** Signed by the ESS website's server: the steps of signing in and out. */
const SIGN_IN = [
  ...['admin', 'seller'].flatMap((area) => SIGNED_NO_SESSION.map((key) => key.replace(' ', ` /api/v1/ess/${area}`))),
  'POST /api/v1/ess/portal/code',
  'POST /api/v1/ess/portal/sign-in',
  'POST /api/v1/ess/portal/sign-out',
];
/** The old PYS customer portal: paused, everybody gets 503 before anything runs. */
const PAUSED = [
  'POST /api/v1/portal/auth/login',
  'GET /api/v1/portal/overview',
  'POST /api/v1/portal/book-service',
  'POST /api/v1/portal/register-asset',
];
const WITHOUT_SIGN_IN = [...PUBLIC, ...SIGNED_SITE, ...SIGN_IN, ...PAUSED];

/* ------------------------------------------------------------------ walk the Express 4 app */
function mountPath(layer: any): string {
  const src: string = layer.regexp?.source ?? '';
  if (layer.regexp?.fast_slash || src === '^\\/?(?=\\/|$)') return '';
  const path = src.replace('\\/?(?=\\/|$)', '').replace(/^\^/, '').replace(/\\\//g, '/');
  if (!/^(\/[\w-]+)+$/.test(path)) throw new Error(`a router is mounted on a path this walk cannot read: ${src}`);
  return path;
}

interface Found {
  key: string;
  route: any;
}

function walk(stack: any[], prefix = ''): Found[] {
  const out: Found[] = [];
  for (const layer of stack) {
    if (layer.route) {
      if (typeof layer.route.path !== 'string') throw new Error(`a route path that is not text under ${prefix}`);
      const full = (prefix + layer.route.path).replace(/(.)\/$/, '$1'); // a nested router's '/' is its mount path
      for (const method of Object.keys(layer.route.methods)) {
        const methods = method === '_all' ? ['get', 'post', 'put', 'patch', 'delete'] : [method];
        for (const m of methods) out.push({ key: `${m.toUpperCase()} ${full}`, route: layer.route });
      }
    } else if (layer.handle?.stack) {
      out.push(...walk(layer.handle.stack, prefix + mountPath(layer)));
    } else if (layer.name === 'mounted_app') {
      throw new Error(`a mounted app under ${prefix} is not walked`);
    }
  }
  return out;
}

const found = walk((app as any)._router.stack);
const ROUTES = [...new Set(found.map((f) => f.key))].sort();

/** Set by each request to a stubbed route that got past every guard. */
let reached: string[] = [];
/** True only where a test needs the real answer (F10-05). */
let runHandlers = false;
const PASSED = 299;
const stubbed = new WeakSet<object>();
for (const { key, route } of found) {
  if (key.includes(' /api/v1/ess/portal/')) continue;
  const method = key.split(' ')[0].toLowerCase();
  const last = [...route.stack].reverse().find((l: any) => !l.method || l.method === method);
  if (!last || stubbed.has(last)) continue;
  stubbed.add(last);
  const real = last.handle;
  last.handle = (req: any, res: any, next: any) => {
    reached.push(`${req.method} ${req.originalUrl}`);
    if (runHandlers) return real(req, res, next);
    res.status(PASSED).end();
  };
}

/* ------------------------------------------------------------------ groups */
const inArea = (area: string) => (key: string) => key.includes(` /api/v1/ess/${area}/`);
const open = new Set(WITHOUT_SIGN_IN);
const closed = ROUTES.filter((k) => !open.has(k));
const ADMIN_ROUTES = closed.filter(inArea('admin'));
const SELLER_ROUTES = closed.filter(inArea('seller'));
const CUSTOMER_ROUTES = closed.filter(inArea('portal'));
/** Everything else that needs a sign-in: PYS staff and technician routes, and any new route. */
const STAFF_ROUTES = closed.filter((k) => !inArea('admin')(k) && !inArea('seller')(k) && !inArea('portal')(k));
const isTech = (key: string) => key.includes(' /api/v1/tech/');

/* ------------------------------------------------------------------ valid-looking paths, so validation cannot answer first */
const ID = '0c000000-0000-4000-8000-000000000001';
const PARAMS: Record<string, string> = {
  id: ID,
  lineId: ID,
  deliveryId: ID,
  userId: ID,
  intakeId: ID,
  transactionId: ID,
  key: 'business.identity',
  code: 'AC_SERVICE',
  prefix: '400',
  pincode: '400001',
  kind: 'customers',
  clientCode: 'ESS_WEB',
  keyId: KEY_ID,
  number: 'SR-20261225-1234',
  assetId: ID,
  customerId: ID,
  scheduleId: ID,
  siteId: ID,
};
const concrete = (path: string) =>
  path.replace(/:([A-Za-z]+)/g, (_, name: string) => {
    if (!PARAMS[name]) throw new Error(`no sample value for :${name} (${path})`);
    return PARAMS[name];
  });

/* ------------------------------------------------------------------ requests */
interface Creds {
  bearer?: string;
  apiKey?: string;
  actor?: string;
  session?: string;
  /** Leave the website's signature off an /ess path. */
  unsigned?: boolean;
}

async function send(key: string, creds: Creds = {}, path = concrete(key.split(' ')[1]), body: unknown = {}) {
  const method = key.split(' ')[0];
  const raw = method === 'GET' || method === 'HEAD' ? '' : JSON.stringify(body);
  let r = (request(app) as any)[method.toLowerCase()](path);
  if (path.startsWith('/api/v1/ess/') && !creds.unsigned) r = r.set(signRequest({ keyId: KEY_ID, secret: SECRET, method, pathWithQuery: path, body: raw }));
  if (creds.bearer) r = r.set('Authorization', `Bearer ${creds.bearer}`);
  if (creds.apiKey) r = r.set('X-API-Key', creds.apiKey);
  if (creds.actor) r = r.set('X-PYS-Actor-Token', creds.actor);
  if (creds.session) r = r.set('X-PYS-Customer-Session', creds.session);
  if (raw) r = r.set('Content-Type', 'application/json').send(raw);
  const res = await r;
  expect(res.status, `${key} was rate limited: the test limits are too low`).not.toBe(429);
  return res;
}

/** A token in every header a guard could read it from. */
const everywhere = (token: string): Creds => ({ bearer: token, apiKey: token, actor: token, session: token });

/* ------------------------------------------------------------------ fake database, watched */
let fake: SellerFake;
let calls: string[] = [];
/** Signature checks: the website's key and its one-time numbers. */
const SIGNATURE_TABLES = ['integration_client_keys', 'integration_request_nonces', 'integration_clients'];

/** What the signature check writes: the used one-time number, and when the key was last used. */
const SIGNATURE_WRITES = ['insert:integration_request_nonces', 'update:integration_client_keys', 'update:integration_clients'];

/**
 * Calls that are more than finding out who the caller is. `identity` tables may only be read (`from:`); every write is
 * recorded under its own name, so it counts, except the signature check's where a signature is checked.
 */
const beyond = (identity: string[]) => {
  const allowed = new Set(identity.map((t) => `from:${t}`));
  if (identity.includes('integration_client_keys')) for (const write of SIGNATURE_WRITES) allowed.add(write);
  return calls.filter((c) => !allowed.has(c));
};

const PEOPLE = {
  pysAdmin: fakeJwt({ sub: 'u-pys-admin', session_id: 's-pys-admin' }),
  pysStaff: fakeJwt({ sub: 'u-pys-staff', session_id: 's-pys-staff' }),
  essAdmin: fakeJwt({ sub: 'u-ess-admin', session_id: 's-ess-admin' }),
  essStaff: fakeJwt({ sub: 'u-ess-staff', session_id: 's-ess-staff' }),
  pysAdminWithCode: fakeJwt({ sub: 'u-pys-admin', session_id: 's-pys-admin-2', aal: 'aal2' }),
  essAdminWithCode: fakeJwt({ sub: 'u-ess-admin', session_id: 's-ess-admin-2', aal: 'aal2' }),
};

beforeEach(() => {
  vi.stubEnv('SELLER_PORTAL_ENABLED', 'true');
  vi.stubEnv('PORTAL_ENABLED', 'true');
  for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
  fake = installSellerDb();
  integrationService.clearCache();
  resetSellerLimits();
  reached = [];
  calls = [];
  runHandlers = false;

  fake.db.integration_client_keys[0].integration_clients.scopes = [
    'admin:access', 'seller:access', 'portal:access', 'catalog:read', 'intake:write', 'products:read', 'content:read', 'areas:read', 'track:read',
  ];
  for (const sub of ['u-pys-admin', 'u-pys-staff', 'u-ess-admin', 'u-ess-staff']) fake.db.profiles.push({ id: sub, full_name: sub, email: `${sub}@x` });
  fake.db.staff.push(
    { id: 'st-admin', profile_id: 'u-pys-admin', role: 'ADMIN', is_active: true },
    { id: 'st-staff', profile_id: 'u-pys-staff', role: 'STAFF', is_active: true },
  );
  fake.db.app_role_grants.push(
    { id: 'g-ea', profile_id: 'u-ess-admin', role: 'ESS_ADMIN', revoked_at: null },
    { id: 'g-es', profile_id: 'u-ess-staff', role: 'ESS_STAFF', revoked_at: null },
  );

  fake.db.technicians = [
    { id: ID, technician_code: 'TECH-001', name: 'Tech', phone: '9000000000', status: 'AVAILABLE', is_active: true, token_version: 0, pin_reset_required: false },
  ];
  fake.db.customers = [{ id: ID, customer_code: 'CUST-1', name: 'Customer', phone: '9000000000', email: null, is_active: true }];
  fake.db.customer_portal_sessions = [
    {
      id: 'sess-1',
      customer_id: ID,
      token_hash: createHash('sha256').update(SESSION).digest('hex'),
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      last_seen_at: new Date().toISOString(),
      revoked_at: null,
    },
  ];
  fake.db.customer_portal_accounts = [{ customer_id: ID, enabled: true }];

  const sellerGetUser = fake.getUser.getMockImplementation()!;
  const own = new Map(Object.entries(PEOPLE).map(([, token]) => [token, JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).sub as string]));
  fake.getUser.mockImplementation(async (token: string) =>
    own.has(token) ? { data: { user: { id: own.get(token), email: `${own.get(token)}@x` } }, error: null } : sellerGetUser(token),
  );

  const client = vi.mocked(getSupabaseClient)() as any;
  const from = client.from;
  const nonces = new Set<string>();
  client.from = (table: string) => {
    calls.push(`from:${table}`);
    const query = from(table);
    if (table === 'integration_request_nonces') {
      // as the database: (client_id, nonce) is unique
      const insert = query.insert;
      query.insert = (row: any) => {
        const id = `${row.client_id}/${row.nonce}`;
        if (nonces.has(id)) return Promise.resolve({ data: null, error: { code: '23505', message: 'duplicate key' } });
        nonces.add(id);
        return insert(row);
      };
    }
    for (const op of ['insert', 'update', 'upsert', 'delete']) {
      const write = query[op];
      query[op] = (...args: unknown[]) => (calls.push(`${op}:${table}`), write(...args));
    }
    return query;
  };
  const rpc = client.rpc;
  client.rpc = (fn: string, args: unknown) => (calls.push(`rpc:${fn}`), rpc(fn, args));
  const storageFrom = client.storage.from;
  client.storage.from = (bucket: string) => (calls.push(`storage:${bucket}`), storageFrom(bucket));
  fake.updateUserById.mockImplementation(async () => (calls.push('auth.admin.updateUserById'), { data: {}, error: null }));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** One call per route and token; collects every wrong answer, so a failure names all the open routes at once. */
async function refusals(routes: string[], tokens: Record<string, Creds>, expected: (key: string, who: string) => number, identity: string[]) {
  const wrong: string[] = [];
  for (const key of routes) {
    for (const [who, creds] of Object.entries(tokens)) {
      reached = [];
      calls = [];
      const res = await send(key, creds);
      const want = expected(key, who);
      if (res.status !== want) wrong.push(`${key} [${who}]: ${res.status}, expected ${want}`);
      if (reached.length > 0) wrong.push(`${key} [${who}]: the handler was reached`);
      if (beyond(identity).length > 0) wrong.push(`${key} [${who}]: ${beyond(identity).join(', ')}`);
    }
  }
  return wrong;
}

/** A technician and a PYS portal customer, with the token each really gets. */
const technicianToken = () => signTechToken({ id: ID, technicianCode: 'TECH-001', name: 'Tech', phone: '9000000000', tokenVersion: 0 });
const customerToken = () => generateCustomerToken({ id: ID, customerCode: 'CUST-1', phone: '9000000000', name: 'Customer' });
/** A website customer's session token, of the real shape; its live session and enabled account are seeded below. */
const SESSION = 'websiteCustomerSession_0123456789-abcdefghi';

const SELLERS: Record<string, Creds> = {
  owner: everywhere(TOKENS.owner),
  'first password still due': everywhere(TOKENS.fresh),
  'suspended seller': everywhere(TOKENS.suspended),
};

/* ------------------------------------------------------------------ tests */
describe('a seller token on every route (F10)', { timeout: 120_000 }, () => {
  it('the walk finds the routes, the nested routers included', () => {
    expect(ROUTES.length).toBeGreaterThanOrEqual(250);
    expect(STAFF_ROUTES.length).toBeGreaterThanOrEqual(150);
    expect(ADMIN_ROUTES.length).toBeGreaterThanOrEqual(59);
    expect(SELLER_ROUTES.length).toBeGreaterThanOrEqual(27);
    expect(CUSTOMER_ROUTES.length).toBeGreaterThanOrEqual(14);
    for (const key of [
      'GET /api/v1/staff',
      'DELETE /api/v1/amc-contracts/plans/:id',
      'POST /api/v1/ess/admin/sellers/:id/users/:userId/reissue',
      'PUT /api/v1/ess/admin/products/:id/stock',
      'GET /api/v1/tech/jobs/:id',
      'GET /api/v1/admin/database/backup',
    ]) expect(ROUTES).toContain(key);
  });

  it('the list of routes without a sign-in equals a written list (health, public site, sign-in routes)', async () => {
    expect(new Set(WITHOUT_SIGN_IN).size).toBe(WITHOUT_SIGN_IN.length);
    // asked with no person at all (the ESS routes still signed by the website): who does not answer 401 or 403?
    const answered: string[] = [];
    for (const key of ROUTES) {
      const res = await send(key);
      // the customer sign-in refuses a wrong code with 401: that is its answer, not a missing session
      if ((res.status !== 401 && res.status !== 403) || res.body?.error?.code === 'CODE_REJECTED') answered.push(key);
      if (PAUSED.includes(key)) expect(res.status, key).toBe(503);
    }
    // /sign-in/success answers an empty body with 422 before it looks for the session: listed with the sign-in routes
    // (that it does need a valid token is checked in routeAccessTable and sellerRouteAccess)
    expect(answered.sort()).toEqual([...WITHOUT_SIGN_IN].sort());
  });

  it('every route signed by the website refuses an unsigned call, also one with a seller token', async () => {
    const signedRoutes = [...SIGNED_SITE, ...SIGN_IN];
    expect(signedRoutes.every((k) => k.includes(' /api/v1/ess/'))).toBe(true);
    const wrong: string[] = [];
    for (const key of signedRoutes) {
      reached = [];
      calls = [];
      const res = await send(key, { ...everywhere(TOKENS.owner), unsigned: true });
      // the code too: the customer sign-in answers 401 to a wrong code as well
      if (res.status !== 401 || res.body?.error?.code !== 'INVALID_SIGNATURE') wrong.push(`${key}: ${res.status}`);
      if (reached.length > 0) wrong.push(`${key}: the handler was reached`);
      if (calls.length > 0) wrong.push(`${key}: ${calls.join(', ')}`);
    }
    expect(wrong).toEqual([]);
  });

  it('a route without a sign-in treats a seller token like no person: same answer, same database calls', async () => {
    const outcome = async (key: string, creds: Creds) => {
      reached = [];
      calls = [];
      const res = await send(key, creds);
      const database = [...new Set(calls)].filter((c) => !SIGNATURE_TABLES.some((t) => c.endsWith(`:${t}`))).sort();
      return { status: res.status, code: res.body?.error?.code, reached: reached.length, database };
    };
    for (const key of WITHOUT_SIGN_IN) {
      const nobody = await outcome(key, {});
      // sign-out ends the session named in the header, by its hash: with a seller token that is an update of no row
      const expected =
        key === 'POST /api/v1/ess/portal/sign-out'
          ? { ...nobody, database: ['from:customer_portal_sessions', 'update:customer_portal_sessions'] }
          : nobody;
      for (const [who, creds] of Object.entries(SELLERS)) expect(await outcome(key, creds), `${key} [${who}]`).toEqual(expected);
    }
    expect(fake.db.customer_portal_sessions.map((s) => s.revoked_at)).toEqual([null]);
  });

  it('the paused PYS customer portal stays shut for a seller token: 503, nothing runs', async () => {
    expect(await refusals(PAUSED, SELLERS, () => 503, [])).toEqual([]);
  });

  it('F10-01: a seller token on every PYS staff route -> 401 or 403, and no service is called', async () => {
    // 403: a known person without a staff record. Technician routes take only their own token: 401.
    expect(await refusals(STAFF_ROUTES, SELLERS, (key) => (isTech(key) ? 401 : 403), ['profiles', 'staff'])).toEqual([]);
  });

  it('F10-01 control: a PYS Admin passes the same guards, so the refusals above are about the seller', async () => {
    const wrong: string[] = [];
    for (const key of STAFF_ROUTES.filter((k) => !isTech(k))) {
      const res = await send(key, { bearer: PEOPLE.pysAdmin });
      if (res.status === 401 || res.status === 403) wrong.push(`${key}: ${res.status}`);
    }
    expect(wrong).toEqual([]);
  });

  it('F10-02: a signed request with a seller token on every ESS admin route -> 403', async () => {
    const identity = [...SIGNATURE_TABLES, 'profiles', 'app_role_grants', 'staff'];
    expect(await refusals(ADMIN_ROUTES, SELLERS, () => 403, identity)).toEqual([]);
  });

  it('F10-02 control: an ESS Admin passes the same guards', async () => {
    const wrong: string[] = [];
    for (const key of ADMIN_ROUTES) {
      const res = await send(key, { actor: PEOPLE.essAdmin });
      if (res.status === 401 || res.status === 403) wrong.push(`${key}: ${res.status}`);
    }
    expect(wrong).toEqual([]);
  });

  describe('the second sign-in step (STAFF_2STEP_REQUIRED=true)', () => {
    const PYS_ROUTES = STAFF_ROUTES.filter((k) => !isTech(k));
    beforeEach(() => vi.stubEnv('STAFF_2STEP_REQUIRED', 'true'));

    it('a PYS Admin with only the password -> 403 SECOND_STEP_REQUIRED on every staff route', async () => {
      expect(await refusals(PYS_ROUTES, { 'PYS Admin': { bearer: PEOPLE.pysAdmin } }, () => 403, ['profiles', 'staff'])).toEqual([]);
      expect((await send('GET /api/v1/auth/me', { bearer: PEOPLE.pysAdmin })).body.error.code).toBe('SECOND_STEP_REQUIRED');
    });

    it('a PYS Admin and an ESS Admin with only the password -> 403 on every ESS admin route', async () => {
      const who = { 'PYS Admin': { actor: PEOPLE.pysAdmin }, 'ESS Admin': { actor: PEOPLE.essAdmin } };
      const identity = [...SIGNATURE_TABLES, 'profiles', 'app_role_grants', 'staff'];
      expect(await refusals(ADMIN_ROUTES, who, () => 403, identity)).toEqual([]);
      expect((await send('GET /api/v1/ess/admin/me', { actor: PEOPLE.essAdmin })).body.error.code).toBe('SECOND_STEP_REQUIRED');
    });

    it('with the code given both pass everywhere', async () => {
      const wrong: string[] = [];
      for (const key of PYS_ROUTES) if ((await send(key, { bearer: PEOPLE.pysAdminWithCode })).status === 403) wrong.push(key);
      for (const key of ADMIN_ROUTES) if ((await send(key, { actor: PEOPLE.essAdminWithCode })).status === 403) wrong.push(key);
      expect(wrong).toEqual([]);
    });

    it('PYS Staff and ESS Staff who set it up themselves need the code too', async () => {
      const known = fake.getUser.getMockImplementation()!;
      fake.getUser.mockImplementation(async (token: string) => {
        const answer = await known(token);
        return { ...answer, data: { user: { ...answer.data.user, factors: [{ status: 'verified' }] } } };
      });
      for (const [key, creds] of [
        ['GET /api/v1/customers', { bearer: PEOPLE.pysStaff }],
        ['GET /api/v1/ess/admin/me', { actor: PEOPLE.essStaff }],
      ] as const) expect((await send(key, creds)).body?.error?.code, key).toBe('SECOND_STEP_REQUIRED');
      expect(reached).toEqual([]);
    });

    it('staff without a set-up, technicians and sellers: no change', async () => {
      expect((await send('GET /api/v1/customers', { bearer: PEOPLE.pysStaff })).status).toBe(PASSED);
      expect((await send('GET /api/v1/ess/admin/me', { actor: PEOPLE.essStaff })).status).toBe(PASSED);
      expect((await send('GET /api/v1/tech/me', { bearer: technicianToken() })).status).toBe(PASSED);
      expect((await send('GET /api/v1/ess/seller/products', { actor: TOKENS.owner })).status).toBe(PASSED);
    });
  });

  it('F10-04: staff, ESS-role and customer tokens on every seller route -> 401 or 403', async () => {
    const tokens: Record<string, Creds> = {
      'PYS Admin': everywhere(PEOPLE.pysAdmin),
      'PYS Staff': everywhere(PEOPLE.pysStaff),
      'ESS Admin': everywhere(PEOPLE.essAdmin),
      'ESS Staff': everywhere(PEOPLE.essStaff),
      technician: everywhere(technicianToken()),
      'PYS portal customer': everywhere(customerToken()),
      'website customer session': everywhere(SESSION),
      'website customer session in its own header': { session: SESSION },
    };
    const supabaseUsers = ['PYS Admin', 'PYS Staff', 'ESS Admin', 'ESS Staff'];
    const expected = (_key: string, who: string) => (supabaseUsers.includes(who) ? 403 : 401);
    expect(await refusals(SELLER_ROUTES, tokens, expected, [...SIGNATURE_TABLES, 'seller_users'])).toEqual([]);
  });

  it.each([
    ['PYS Staff', 'GET /api/v1/customers', () => ({ bearer: PEOPLE.pysStaff })],
    ['ESS Staff', 'GET /api/v1/ess/admin/me', () => ({ actor: PEOPLE.essStaff })],
    ['technician', 'GET /api/v1/tech/me', () => ({ bearer: technicianToken() })],
  ])('F10-04 control: the %s token is a working one', async (_who, key, creds) => {
    expect((await send(key, creds())).status).toBe(PASSED);
    expect(reached).toHaveLength(1);
  });

  it('F10-04 control: the website customer session is a working one', async () => {
    // the /ess/portal handlers run for real; this one only ends the customer's sessions
    expect((await send('POST /api/v1/ess/portal/sign-out-all', { session: SESSION })).status).toBe(200);
  });

  it('F10-04 control: the PYS portal customer token is a working one', async () => {
    // its routes are paused (503 before any check), so the guard is asked directly
    const req = { headers: { authorization: `Bearer ${customerToken()}` } } as unknown as Parameters<typeof requireCustomerAuth>[0];
    const next = vi.fn();
    await requireCustomerAuth(req, {} as Parameters<typeof requireCustomerAuth>[1], next);
    expect(next).toHaveBeenCalledWith();
    expect(req.customer?.id).toBe(ID);
  });

  it('F10-04 control: a seller owner passes the same guards', async () => {
    const wrong: string[] = [];
    for (const key of SELLER_ROUTES) {
      const res = await send(key, { actor: TOKENS.owner });
      if (res.status === 401 || res.status === 403) wrong.push(`${key}: ${res.status}`);
    }
    expect(wrong).toEqual([]);
  });

  it('a seller token on every customer route of the website -> 401, nothing but the session lookup', async () => {
    const identity = [...SIGNATURE_TABLES, 'customer_portal_sessions'];
    expect(await refusals(CUSTOMER_ROUTES, SELLERS, () => 401, identity)).toEqual([]);
  });

  it.each([
    ['read', 'GET /api/v1/ess/seller/products', '/api/v1/ess/seller/products', undefined],
    ['write', 'PUT /api/v1/ess/seller/products/:id/stock', `/api/v1/ess/seller/products/${LISTING.acmeProduct}/stock`, { stock: 3 }],
  ])('F10-05: a replayed signed request on a seller %s -> 401', async (_kind, key, path, body) => {
    runHandlers = true;
    const method = key.split(' ')[0];
    const raw = body === undefined ? '' : JSON.stringify(body);
    const headers = { ...signRequest({ keyId: KEY_ID, secret: SECRET, method, pathWithQuery: path, body: raw }), 'X-PYS-Actor-Token': TOKENS.owner };
    const go = () => {
      let r = (request(app) as any)[method.toLowerCase()](path).set(headers);
      if (raw) r = r.set('Content-Type', 'application/json').send(raw);
      return r;
    };
    expect((await go()).status).toBe(200);
    expect(reached).toHaveLength(1);
    reached = [];
    calls = [];
    const again = await go();
    expect(again.status).toBe(401);
    expect(again.body.error.code).toBe('INVALID_SIGNATURE');
    expect(reached).toEqual([]);
    expect(beyond(SIGNATURE_TABLES)).toEqual([]);
    expect(fake.db.activity_logs).toHaveLength(body === undefined ? 0 : 1);
  });
});
