import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
import { PGlite } from '@electric-sql/pglite';
import { getSupabaseClient } from '../src/lib/supabase.js';
import { countSignInAttempt } from '../src/services/signInLimits.service.js';
import { visitorAddress } from '../src/utils/visitorAddress.js';
import { essSellerRouter } from '../src/routes/ess/seller.js';

vi.mock('../src/lib/supabase.js', () => ({ getSupabaseClient: vi.fn(), createAuthClient: vi.fn() }));

// S14 R2.5 Task 6: the F10 security run is RUN only on staging, by the controller. Here: its refusals (before any
// connection), its clean-up (on a small made-up database in this process) and the lists it works from. No network.
const require_ = createRequire(__filename);
const SCRIPT = path.join(__dirname, '..', 'scripts', 'seller-security.staging.cjs');
const SQL_TEST = path.join(__dirname, '..', '..', 'supabase', 'tests', 'seller_privileges.staging.sql');
const STAGING_REF = 'eqhnaarawjbnjikajfpz';
const LIVE_REF = 'jvccvdxfilzlncbgiplk';
const RUN = 'abc123';
const OTHER = 'def456';
const YES = ['--confirm-staging-writes'];

/** A full staging-looking environment. Nothing in it is a real secret; the script never gets past its guard here. */
const GOOD: Record<string, string> = {
  STAGING_DATABASE_URL: `postgresql://postgres:not-a-password@db.${STAGING_REF}.supabase.co:5432/postgres`,
  STAGING_SUPABASE_URL: `https://${STAGING_REF}.supabase.co`,
  STAGING_SUPABASE_ANON_KEY: 'sb_publishable_not-a-key',
  STAGING_SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_not-a-key',
  STAGING_ESS_KEY_ID: 'ess_web_test_key',
  STAGING_ESS_SECRET: 'not-a-secret-value',
  PYS_LOCAL_URL: 'http://127.0.0.1:4021',
  WEB_LOCAL_URL: 'http://localhost:3117',
  R25_BOX_KEY: 'not-a-box-key',
  R25_RUNS_FILE: 'C:/nowhere/runs.txt',
  R25_CHECKS_FILE: 'C:/nowhere/checks.txt',
};

const S = require_(SCRIPT);
const src = fs.readFileSync(SCRIPT, 'utf8');
afterEach(() => vi.unstubAllEnvs());

describe('seller-security staging script: refusals (no network)', () => {
  const spawn = (env: Record<string, string>, args: string[] = []) =>
    spawnSync(process.execPath, [SCRIPT, ...args], { env: { ...process.env, ...env }, encoding: 'utf8', timeout: 20000 });

  it('passes a full staging environment with the confirmation (it is never run here)', () => {
    const g = S.guard(GOOD, YES);
    expect(g.ok).toBe(true);
    expect(g.cfg.emailDomain).toBe('example.com');
  });

  it('refuses without the confirmation, as a process, before anything is opened', () => {
    const r = spawn(GOOD);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('--confirm-staging-writes');
    expect(r.stdout).toBe('');
  });

  it.each([
    ['STAGING_DATABASE_URL', 'postgres://x@live.example/postgres'],
    ['STAGING_DATABASE_URL', `postgresql://postgres:x@db.${LIVE_REF}.supabase.co:5432/postgres`],
    ['STAGING_SUPABASE_URL', `https://${LIVE_REF}.supabase.co`],
    ['STAGING_SUPABASE_URL', `https://${STAGING_REF}.supabase.co.evil.example`],
    ['PYS_LOCAL_URL', 'https://place-your-service-api-sg.onrender.com'],
    ['WEB_LOCAL_URL', 'https://ess.example'],
    ['WEB_LOCAL_URL', 'http://localhost'],
    ['WEB_LOCAL_URL', 'http://localhost:3117/seller'],
    ['STAGING_SUPABASE_SERVICE_ROLE_KEY', ''],
    ['STAGING_ESS_SECRET', ''],
    ['R25_BOX_KEY', ''],
    ['R25_RUNS_FILE', ''],
    ['R25_CHECKS_FILE', ''],
  ])('refuses %s = "%s" and never echoes it', (name, value) => {
    const g = S.guard({ ...GOOD, [name]: value }, YES);
    expect(g.ok).toBe(false);
    if (value) expect(g.text).not.toContain(value);
  });

  it('a refusal as a process exits 1 and prints no key or address', () => {
    const r = spawn({ ...GOOD, WEB_LOCAL_URL: 'https://ess.example' }, YES);
    expect(r.status).toBe(1);
    expect(`${r.stdout}${r.stderr}`).not.toMatch(/ess\.example|not-a-key|not-a-password/);
  });
});

describe('seller-security staging script: every write names one run', () => {
  const Q: Record<string, string> = S.sqlFor(RUN);
  const writes = Object.entries(Q).filter(([, s]) => /^\s*(DELETE|UPDATE)\b/i.test(s));

  it.each(['', '%', 'abc12', 'abc1234', "a'b'c1", 'ABC123', undefined])('refuses the run id %j', (r) => {
    expect(() => S.sqlFor(r)).toThrow(/REFUSED/);
  });

  it('every UPDATE and DELETE is limited to this run (by its marker, or by exact counter keys)', () => {
    expect(writes.length).toBeGreaterThan(15);
    for (const [name, s] of writes) {
      expect(s, name).toMatch(/\bWHERE\b/i);
      if (/customer_portal_visitor_limits/.test(s)) expect(s, name).toMatch(/WHERE key_hash = ANY\(\$1::text\[\]\)$/);
      else if (name === 'delEvents') expect(s, name).toContain('ANY($1::uuid[])');
      else expect(s, name).toMatch(/r25te-abc123-|R25TE-ABC123-|R25TE abc123 /);
    }
  });

  it('never deletes people, sign-ins, sellers or activity, never truncates or switches a trigger off', () => {
    for (const text of [JSON.stringify(Q), src]) {
      expect(text).not.toMatch(/DELETE FROM (public\.(profiles|sellers|activity_logs)|auth\.users)\b/i);
      expect(text).not.toMatch(/TRUNCATE public|DISABLE\s+TRIGGER|session_replication_role/i);
    }
    // no other DELETE or UPDATE statement hides outside sqlFor
    const outside = src.slice(0, src.indexOf('function sqlFor')) + src.slice(src.indexOf('// end of sqlFor'));
    expect(outside).not.toMatch(/['"`]\s*(DELETE FROM|UPDATE \w+\.|INSERT INTO)/i);
  });

  it('never asks Supabase for a real "forgot password" email', () => {
    expect(src).not.toMatch(/resetPasswordForEmail\(|inviteUserByEmail\(|signInWithOtp\(/);
  });

  it('no console line prints a token, link, password or email', () => {
    for (const l of src.split('\n').filter((x) => /console\.(log|error)/.test(x))) {
      expect(l).not.toMatch(/\.access\b|\.refresh\b|setPasswordLink|\bpw\b|\.email\b|token_hash|\.token\b/);
    }
  });

  it('hides emails, keys, tokens, addresses and phones in what it prints', () => {
    const shown = S.hide(`a@b.co sb_secret_aaaaaaaaaaaa eyJhbGciOi.eyJzdWIi.sig 9000000101 2001:db8:abc1:2301::1 token_hash=${'a'.repeat(56)}`);
    expect(shown).not.toMatch(/a@b|sb_secret|eyJ|90000001|2001:db8|aaaaaa/);
  });
});

describe('seller-security staging script: the lists it works from', () => {
  it('has every seller route with an id in its address, and no other', () => {
    const routes = (essSellerRouter as any).stack
      .filter((l: any) => l.route && /:/.test(l.route.path))
      .flatMap((l: any) => Object.keys(l.route.methods).map((m) => `${m.toUpperCase()} ${l.route.path}`))
      .sort();
    expect(routes.length).toBeGreaterThan(10);
    expect(S.ID_ROUTES.map((r: any) => `${r.method} ${r.path}`).sort()).toEqual(routes);
  });

  it('makes exactly the counter keys the server writes', async () => {
    const used: string[] = [];
    vi.mocked(getSupabaseClient).mockReturnValue({ rpc: async (_n: string, a: any) => (used.push(a.p_key_hash), { data: 1, error: null }) } as any);
    const { env } = await import('../src/config/env.js');
    const before = env.INTEGRATION_SECRET_KEY;
    (env as any).INTEGRATION_SECRET_KEY = 'box';
    try {
      const v = S.fingerprints(RUN, 'secret').web[0];
      await countSignInAttempt(' Seller@Example.com ', v);
      expect(used).toEqual([S.counterKey('box', 'visitor-email', `${v}:seller@example.com`), S.counterKey('box', 'visitor', v), S.counterKey('box', 'email', 'seller@example.com')]);
      const all = S.counterKeys({ boxKey: 'box', essSecret: 'secret' }, RUN, ['Seller@example.com']);
      expect(all).toEqual(expect.arrayContaining(used));
      expect(all.every((k: string) => /^[0-9a-f]{64}$/.test(k))).toBe(true);
    } finally {
      (env as any).INTEGRATION_SECRET_KEY = before;
    }
  });

  it.each(['abc123', '000000', '00a00b', 'ffffff'])('made-up visitor addresses of run %s are documentation addresses, one connection each, read as the server reads them', (run) => {
    const ips: string[] = S.visitorsOf(run);
    expect(ips.every((ip) => ip.startsWith('2001:db8:'))).toBe(true);
    expect(new Set(ips.map((ip) => visitorAddress(ip))).size).toBe(ips.length);
    expect(ips.map((ip) => S.network(ip))).toEqual(ips.map((ip) => visitorAddress(ip)));
    for (const ip of ['::1', '127.0.0.1', '::ffff:127.0.0.1']) expect(S.network(ip)).toBe(visitorAddress(ip));
  });

  it('F10-03 bodies and filters: an insert that must break a NOT NULL rule, a filter that no row can match', () => {
    const cols = [
      { name: 'id', notnull: true, made: false },
      { name: 'n', notnull: true, made: true },
      { name: 'note', notnull: false, made: false },
    ];
    expect(S.brokenRow(cols)).toEqual({ id: null });
    expect(S.brokenRow([{ name: 'note', notnull: false, made: false }])).toBeNull();
    expect(S.noRow(cols)).toBe('and=(id.is.null,id.not.is.null)');
  });

  it('finds what must not be in server output, and says only which kind', () => {
    const jwt = `eyJhbGciOiJIUzI1NiJ9.${'a'.repeat(20)}.${'b'.repeat(20)}`;
    expect(S.leaks('all fine\n12:00 GET /seller 200')).toEqual([]);
    const cases: Array<[string, string]> = [['x r25te-abc123-a@example.com', 'email'], [jwt, 'token'], [`token_hash=${'0'.repeat(56)}`, 'link'], ['sb_secret_abcdefghijkl', 'key'], ['R25te-abcdefghijkl', 'password'], ['from 2001:db8:abc1:2301::1', 'address'], ['call 9000000101', 'phone']];
    for (const [text, kind] of cases) expect(S.leaks(text), kind).toEqual([kind]);
  });

  it('finds every internet address and every "ip" field, and no time, version, id or port', () => {
    for (const t of ['{"message":"x","ip":"::1"}', '{"ip":null}', "{ ip: '10.0.0.9' }", '{"ipAddress":"x"}', 'from 203.0.113.7.', 'at 127.0.0.1:4021', '[::1]:3117', '::ffff:127.0.0.1', 'peer 2600:1f18:22::5: refused', '2001:db8:abc1:2301::/64', 'fe80::1%eth0'])
      expect(S.leaks(t), t).toEqual(['address']);
    for (const t of ['{"timestamp":"2026-12-25T14:31:12.705Z"}', '12:00:01 GET /x', 'Next.js 16.4.6', 'zip: 400001', 'Foo::bar node::x', '3f2a1b4c-0000-4000-8000-1234567890ab', 'READY PYS 2b919d0', 'http://localhost:3117', 'ships: 3'])
      expect(S.leaks(t), t).toEqual([]);
  });

  it('server output: blanks only the link token of a "next dev" request line, and looks for the real tokens in the rest', () => {
    const link = 'ab12'.repeat(14);
    const sig = 'S1g_'.repeat(10);
    const known = new Set([link, sig, 'refresh12345'].map((t) => S.tokenPrint(t)));
    const dev = (path: string) => ` GET ${path} 200 in 51ms (next.js: 3ms)`;
    const scan = (lines: string[], web = true) => S.scanOutput(lines.join('\n'), { web, known, secrets: ['the-signing-secret'] });
    const kinds = (r: any) => r.found.flatMap((f: any) => f.kinds);

    const fine = scan(['   - Local:         http://127.0.0.1:3117', dev(`/seller/welcome?token_hash=${link}&step=x`), dev('/seller/login')]);
    expect(fine).toMatchObject({ found: [], blanked: 1, blankedReal: 1, start: 1, blocked: [] });
    expect(scan([dev('/seller/welcome?token_hash=somebodyelse')])).toMatchObject({ found: [], blanked: 1, blankedReal: 0 });
    // everything else in a request line is looked at
    expect(kinds(scan([dev('/seller?email=a@example.com')]))).toEqual(['email']);
    expect(kinds(scan([dev(`/seller/${link}`)]))).toEqual(['real token']);
    expect(kinds(scan([dev('/x?from=203.0.113.7')]))).toEqual(['address']);
    // the token anywhere else, whatever is written around it
    expect(kinds(scan([`redirect to /seller/welcome?token_hash=${link}`]))).toEqual(['link', 'real token']);
    expect(kinds(scan([dev(`/seller/welcome?token_hash=${link}`)], false))).toEqual(['link', 'real token']);
    expect(kinds(scan([`x="${link}"`, 'session refresh12345.', `h.p.${sig}`]))).toEqual(['real token', 'real token', 'real token']);
    expect(kinds(scan(['key the-signing-secret']))).toEqual(['key']);
    // the picture server's own address, which next dev prints when this PC's name service gives a special one: a server, no visitor
    const picture = (host: string, rest = '') => ` x upstream image https://${host}/storage/v1/object/public/ess-product-photos/a.png hostname resolved to private IP ["64:ff9b::a00:1","10.1.1.1"]${rest}`;
    expect(scan([picture(`${STAGING_REF}.supabase.co`)])).toMatchObject({ found: [], imageServer: 1 });
    expect(kinds(scan([picture('other.example')]))).toEqual(['address']);
    expect(kinds(scan([picture(`${STAGING_REF}.supabase.co`, ' for 203.0.113.7')]))).toEqual(['address']);
    expect(kinds(scan([picture(`${STAGING_REF}.supabase.co`)], false))).toEqual(['address']);
    // a refused connection is told with its host
    expect(scan(['BLOCKED-CONNECTION registry.npmjs.org', 'BLOCKED-CONNECTION api.resend.com', 'BLOCKED-CONNECTION api.resend.com']).blocked).toEqual(['registry.npmjs.org', 'api.resend.com', 'api.resend.com']);
  });

  it('prints no address when it shows a line', () => {
    expect(S.hide('{"ip":"203.0.113.7"} [2600:1f18:22::5]:80')).not.toMatch(/203\.0|2600/);
  });

  it('storage: only a refusal by the access rules counts as a refusal of an upload', () => {
    const rls = 'new row violates row-level security policy';
    expect(S.refusedByRule({ status: 400, json: { statusCode: '403', message: rls } })).toBe(true);
    expect(S.refusedByRule({ status: 403, json: { message: rls } })).toBe(true);
    expect(S.refusedByRule({ status: 400, json: { statusCode: '415', message: 'mime type text/plain is not supported' } })).toBe(false);
    expect(S.refusedByRule({ status: 403, json: { statusCode: '403', message: 'Invalid Compact JWS' } })).toBe(false);
    expect(S.refusedByRule({ status: 400, json: { statusCode: '404', message: 'Bucket not found' } })).toBe(false);
    expect(S.refusedByRule({ status: 200, json: { Key: 'x' } })).toBe(false);
  });

  it('server output: a line that holds a key, a password, a link or a token is never shown', () => {
    const line = 'x the-signing-secret R25te-abcdefghijkl';
    expect(S.firstToShow([{ kinds: ['address'], line: 'from 203.0.113.7' }])).toBe('from <address>');
    for (const kind of ['key', 'password', 'link', 'token', 'real token']) expect(S.firstToShow([{ kinds: ['address'], line: 'from 203.0.113.7' }, { kinds: ['address', kind], line }]), kind).toBe('');
    expect(S.firstToShow([])).toBe('');
  });

  it('storage: too many requests or a server error is no proof that nothing can be read', () => {
    expect([200, 400, 401, 403, 404].every(S.clearAnswer)).toBe(true);
    expect([429, 500, 502, 503, 504, 0].some(S.clearAnswer)).toBe(false);
  });

  it('F10-03: a sweep where the tables were mostly not found proves nothing', () => {
    expect(S.mostlyDenied({ 42501: 200, PGRST205: 4 })).toBe(true);
    expect(S.mostlyDenied({ 42501: 100, PGRST205: 104 })).toBe(false);
    expect(S.mostlyDenied({ PGRST205: 204 })).toBe(false);
    expect(S.mostlyDenied({})).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('seller-security staging script: the clean-up, on a small made-up database', () => {
  let db: PGlite;
  const cfg = { supaUrl: 'http://fake', serviceKey: 'k', boxKey: 'box', essSecret: 'secret' };
  const count = async (sql: string) => Number((await db.query<{ n: number }>(`SELECT count(*)::int n FROM ${sql}`)).rows[0].n);
  const one = async (sql: string, p: unknown[] = []) => (await db.query<any>(sql, p)).rows[0];
  const banned: string[] = [];
  const auth = {
    admin: () => ({
      updateUserById: async (id: string, o: any) => {
        expect(o.ban_duration).toBe('876000h');
        expect(o.password.length).toBeGreaterThan(20);
        banned.push(id);
        await db.query("UPDATE auth.users SET banned_until = now() + interval '100 years' WHERE id = $1", [id]);
        return { error: null };
      },
    }),
  };

  async function fill(run: string) {
    const mail = (l: string) => `r25te-${run}-${l}@example.com`;
    const code = `R25TE-${run.toUpperCase()}-A`;
    const u = (await one('INSERT INTO auth.users(email) VALUES ($1) RETURNING id', [mail('admin')])).id;
    await db.query('INSERT INTO public.profiles VALUES ($1, $2, $3)', [u, 'x', mail('admin')]);
    await db.query('INSERT INTO auth.sessions(user_id) VALUES ($1)', [u]);
    await db.query('INSERT INTO public.staff VALUES ($1)', [u]);
    await db.query('INSERT INTO public.app_role_grants VALUES ($1)', [u]);
    const s = (await one("INSERT INTO public.sellers(seller_code, status, is_first_party) VALUES ($1, 'ACTIVE', false) RETURNING id", [code])).id;
    await db.query('INSERT INTO public.seller_users VALUES ($1, $2)', [s, u]);
    await db.query('INSERT INTO public.seller_notifications(seller_id) VALUES ($1)', [s]);
    await db.query('INSERT INTO public.seller_change_requests(seller_id) VALUES ($1)', [s]);
    await db.query('INSERT INTO public.ess_products VALUES ($1, $2)', [`r25te-${run}-pa`, s]);
    await db.query("INSERT INTO public.ess_product_revisions(seller_id, status) VALUES ($1, 'DRAFT'), ($1, 'APPROVED')", [s]);
    const c = (await one('INSERT INTO public.customers(email, name, notes) VALUES ($1, $2, $3) RETURNING id', [mail('c1'), `R25TE ${run} Person 1`, 'Created from website request 1'])).id;
    await db.query('INSERT INTO public.customer_sites(customer_id) VALUES ($1)', [c]);
    await db.query('INSERT INTO public.service_requests(customer_id) VALUES ($1)', [c]);
    const i = (await one('INSERT INTO public.web_intakes(contact_email, contact_name) VALUES ($1, $2) RETURNING id', [mail('c1'), `R25TE ${run} Person 1`])).id;
    const l = (await one('INSERT INTO public.web_intake_items(intake_id, seller_id) VALUES ($1, $2) RETURNING id', [i, s])).id;
    await db.query("INSERT INTO public.outbound_events(aggregate_id, payload) VALUES ($1, '{}'), ($2, '{}')", [i, l]);
    const d = (await one("INSERT INTO public.email_deliveries(entity_id, recipient_email) VALUES ($1, $2) RETURNING id", [l, mail('c1')])).id;
    await db.query('INSERT INTO public.email_delivery_attempts(delivery_id) VALUES ($1)', [d]);
    await db.query('INSERT INTO public.idempotency_records VALUES ($1)', [`r25te-${run}-1:aa`]);
    await db.query("INSERT INTO storage.objects(bucket_id, name) VALUES ('ess-product-photos', $1), ('ess-product-photos', $2)", [`sellers/${code}/a.png`, `r25te-${run}-control.png`]);
    await db.query('INSERT INTO public.activity_logs(actor_profile_id, seller_id) VALUES ($1, $2)', [u, s]);
    for (const k of S.counterKeys(cfg, run, [mail('admin')]).slice(0, 3)) await db.query('INSERT INTO public.customer_portal_visitor_limits(key_hash, hits) VALUES ($1, 9)', [k]);
  }

  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`CREATE SCHEMA auth; CREATE SCHEMA storage;
      CREATE TABLE auth.users(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text, banned_until timestamptz);
      CREATE TABLE auth.sessions(user_id uuid);
      CREATE TABLE storage.objects(bucket_id text, name text);
      CREATE TABLE public.profiles(id uuid PRIMARY KEY, full_name text, email text);
      CREATE TABLE public.staff(profile_id uuid); CREATE TABLE public.app_role_grants(profile_id uuid);
      CREATE TABLE public.sellers(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), seller_code text, status text, is_first_party boolean);
      CREATE TABLE public.seller_users(seller_id uuid, profile_id uuid);
      CREATE TABLE public.seller_notifications(seller_id uuid); CREATE TABLE public.seller_change_requests(seller_id uuid);
      CREATE TABLE public.ess_products(id text, seller_id uuid); CREATE TABLE public.ess_product_revisions(seller_id uuid, status text);
      CREATE TABLE public.customers(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text, name text, notes text);
      CREATE TABLE public.customer_sites(id uuid DEFAULT gen_random_uuid(), customer_id uuid REFERENCES public.customers);
      CREATE TABLE public.service_requests(id uuid DEFAULT gen_random_uuid(), customer_id uuid REFERENCES public.customers);
      CREATE TABLE public.web_intakes(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), contact_email text, contact_name text);
      CREATE TABLE public.web_intake_items(id uuid DEFAULT gen_random_uuid(), intake_id uuid REFERENCES public.web_intakes ON DELETE CASCADE, seller_id uuid);
      CREATE TABLE public.outbound_events(aggregate_id uuid, payload jsonb);
      CREATE TABLE public.email_deliveries(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), entity_id uuid, recipient_email text);
      CREATE TABLE public.email_delivery_attempts(delivery_id uuid REFERENCES public.email_deliveries ON DELETE RESTRICT);
      CREATE TABLE public.idempotency_records(idempotency_key text); CREATE TABLE public.activity_logs(actor_profile_id uuid, seller_id uuid);
      CREATE TABLE public.customer_portal_visitor_limits(key_hash text PRIMARY KEY, hits int, window_started_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());`);
    await fill(RUN);
    await fill(OTHER);
    await db.query("INSERT INTO public.customer_portal_visitor_limits(key_hash, hits) VALUES ($1, 3)", ['f'.repeat(64)]);
    await db.query("INSERT INTO public.customers(email, name, notes) VALUES ('someone@example.com', 'Somebody', 'x')");
  }, 60_000);

  it('counts what is left before, removes this run, keeps the other run and everybody else, and repeats safely', async () => {
    const removed: string[] = [];
    vi.stubGlobal('fetch', async (url: string, o: any) => {
      expect(o.method).toBe('DELETE');
      const bucket = String(url).split('/').pop();
      for (const name of JSON.parse(o.body).prefixes) {
        removed.push(name);
        await db.query('DELETE FROM storage.objects WHERE bucket_id = $1 AND name = $2', [bucket, name]);
      }
      return new Response('[]');
    });
    try {
      const before = await S.leftOf(db, cfg, RUN);
      expect(S.notZero(before)).toMatch(/counters=3/);
      for (const n of Object.values(before)) expect(n).toBeGreaterThan(0); // every count can fail
      const { left, kept } = await S.cleanup(db, cfg, auth, RUN);
      expect(S.notZero(left)).toBe('');
      expect(kept).toMatchObject({ suspendedSellers: 1, profiles: 1, bannedUsers: 1, finishedRevisions: 1, activityRows: 1 });
      expect(removed.sort()).toEqual([`r25te-${RUN}-control.png`, `sellers/R25TE-${RUN.toUpperCase()}-A/a.png`]);
      expect(banned).toHaveLength(1);
      expect((await S.leftOf(db, cfg, OTHER))).toEqual(before); // the other run is untouched
      expect(await count("public.customers WHERE name = 'Somebody'")).toBe(1);
      expect(await count(`public.customer_portal_visitor_limits WHERE key_hash = '${'f'.repeat(64)}'`)).toBe(1);
      expect(await count('public.activity_logs')).toBe(2);
      const again = await S.cleanup(db, cfg, auth, RUN);
      expect(S.notZero(again.left)).toBe('');
      expect(banned).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('moves back only the counter rows named by exact key', async () => {
    const keys = S.counterKeys(cfg, OTHER, [`r25te-${OTHER}-admin@example.com`]).slice(0, 3);
    await db.query(S.sqlFor(OTHER).moveCounters, [keys, 61]);
    expect(await count("public.customer_portal_visitor_limits WHERE window_started_at < now() - interval '60 minutes'")).toBe(3);
  });

  it('a clean-up that fails in the middle keeps the rows and says so', async () => {
    const broken = { query: (q: string, p?: unknown[]) => (/DELETE FROM public\.staff/.test(q) ? Promise.reject(new Error('lost')) : db.query(q, p as any[])) };
    vi.stubGlobal('fetch', async () => new Response('[]'));
    try {
      await expect(S.cleanup(broken, cfg, auth, OTHER)).rejects.toThrow('lost');
      expect(await count(`public.web_intakes WHERE contact_email LIKE 'r25te-${OTHER}-%'`)).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('seller_privileges.staging.sql', () => {
  it('can leave nothing behind and only reads the catalogue', () => {
    const { checkTestFile } = require_('../scripts/staging-sql-test-lib.cjs');
    const sql = fs.readFileSync(SQL_TEST, 'utf8');
    expect(checkTestFile(sql).expectedRows).toBeGreaterThan(8);
    const code = sql.replace(/^\s*--.*$/gm, '');
    expect(code).not.toMatch(/\b(UPDATE|DELETE FROM|TRUNCATE TABLE|DROP|ALTER)\s+(public|storage|auth)\./i);
    expect(code).toMatch(/has_function_privilege/);
    expect(code).toMatch(/get_user_role\(uuid\)/);
    // later objects: tried with real probes made in this transaction, not read from pg_default_acl (which cannot show the built-in rights)
    expect(code).not.toMatch(/pg_default_acl/);
    for (const kind of ['TABLE', 'SEQUENCE', 'FUNCTION']) expect(code).toMatch(new RegExp(`CREATE ${kind} public\\.r25te_later`));
    expect(code).not.toMatch(/GRANT[^;]*r25te_later/);
    expect(code.trim()).toMatch(/ROLLBACK;$/);
  });
});
