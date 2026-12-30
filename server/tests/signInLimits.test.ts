import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import request from 'supertest';
import app from '../src/app.js';
import { createAuthClient, getSupabaseClient } from '../src/lib/supabase.js';
import { integrationService } from '../src/services/integration.service.js';
import { clearSignInAttempts, countSignInAttempt } from '../src/services/signInLimits.service.js';
import { telemetryLogService } from '../src/services/telemetryLog.service.js';
import { createStaffSchema } from '../src/validators/staff.validator.js';
import { TOKENS, installSellerDb, signedSend, type Row, type SellerFake } from './helpers/sellerFakeDb.js';

vi.mock('../src/lib/supabase.js', () => ({ getSupabaseClient: vi.fn(), createAuthClient: vi.fn() }));

const SELLER = '/api/v1/ess/seller';
const ADMIN = '/api/v1/ess/admin';
const MIN = 60_000;
const EMAIL = 'seller@shop.in';
const visitor = (n: number) => n.toString(16).padStart(64, '0');
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

let fake: SellerFake;
let printed: string[];
const rows = (): Row[] => (fake.db.customer_portal_visitor_limits ??= []);
const setScopes = (...scopes: string[]) => {
  fake.db.integration_client_keys[0].integration_clients.scopes = scopes;
  integrationService.clearCache();
};
const attempt = (body: unknown, root = SELLER, opts: { signed?: boolean } = {}) =>
  signedSend('POST', `${root}/sign-in/attempt`, app, request, { body, ...opts });
const success = (token: string | undefined, body: unknown = {}, root = SELLER) =>
  signedSend('POST', `${root}/sign-in/success`, app, request, { body, token });
async function tryTimes(n: number, email: string, hash: unknown) {
  const out: boolean[] = [];
  for (let i = 0; i < n; i++) out.push((await countSignInAttempt(email, hash)).allowed);
  return out;
}
const hitsList = () => rows().map((r) => r.hits).sort((a, b) => a - b);

beforeEach(() => {
  vi.stubEnv('SELLER_PORTAL_ENABLED', 'true');
  fake = installSellerDb();
  setScopes('seller:access', 'admin:access');
  printed = [];
  for (const m of ['log', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void printed.push(a.map(String).join(' ')));
  }
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('counting sign-in tries', () => {
  it('allows 8 tries for one visitor and email, refuses the 9th with the minutes left; allowed again after the window', async () => {
    for (let i = 0; i < 8; i++) {
      const ok = await attempt({ email: EMAIL, clientIpHash: visitor(1) });
      expect(ok.status).toBe(200);
      expect(ok.body.data).toEqual({ allowed: true });
      expect(ok.headers['cache-control']).toBe('no-store');
    }
    const no = await attempt({ email: EMAIL, clientIpHash: visitor(1) });
    expect(no.status).toBe(429);
    expect(no.body.error.code).toBe('SIGN_IN_LIMITED');
    expect(no.body.error.details).toEqual({ retryAfterMinutes: 15 });
    for (const r of rows()) r.window_started_at = ago(15 * MIN + 1000);
    expect((await attempt({ email: EMAIL, clientIpHash: visitor(1) })).status).toBe(200);
  });

  it('a different email from the same visitor is still allowed after a colleague is limited', async () => {
    expect((await tryTimes(9, EMAIL, visitor(1))).at(-1)).toBe(false);
    expect(await tryTimes(1, 'colleague@shop.in', visitor(1))).toEqual([true]);
  });

  it('41st try from one visitor over many emails -> 429; 101st try for one email over many visitors -> 429', async () => {
    for (let i = 0; i < 40; i++) expect((await countSignInAttempt(`p${i}@shop.in`, visitor(1))).allowed).toBe(true);
    const visitorFull = await attempt({ email: 'p40@shop.in', clientIpHash: visitor(1) });
    expect(visitorFull.status).toBe(429);
    expect(visitorFull.body.error.details).toEqual({ retryAfterMinutes: 15 });

    for (let i = 0; i < 100; i++) expect((await countSignInAttempt(EMAIL, visitor(100 + i))).allowed).toBe(true);
    const emailFull = await attempt({ email: EMAIL, clientIpHash: visitor(999) });
    expect(emailFull.status).toBe(429);
    expect(emailFull.body.error.details).toEqual({ retryAfterMinutes: 60 });
  });

  it('10 tries sent at the same moment: 8 pass, 2 are refused', async () => {
    const all = await Promise.all(Array.from({ length: 10 }, () => countSignInAttempt(EMAIL, visitor(1))));
    expect(all.filter((r) => r.allowed)).toHaveLength(8);
  });

  it('9 good sign-ins in a row from one visitor are all allowed (success clears visitor+email)', async () => {
    const body = { email: 'asha@seller.test', clientIpHash: visitor(1) };
    fake.getUser.mockResolvedValue({ data: { user: { id: 'u-owner', email: 'Asha@seller.test' } }, error: null });
    for (let i = 0; i < 9; i++) {
      expect((await attempt(body)).status).toBe(200);
      expect((await success(TOKENS.owner, { clientIpHash: visitor(1) })).status).toBe(200);
    }
  });

  it('one person refused 50 times on one email does not use up the visitor counter for colleagues', async () => {
    expect((await tryTimes(58, EMAIL, visitor(1))).filter(Boolean)).toHaveLength(8);
    expect((await tryTimes(32, 'c1@shop.in', visitor(1))).filter(Boolean)).toHaveLength(8);
    for (let i = 0; i < 24; i++) expect((await countSignInAttempt(`d${i}@shop.in`, visitor(1))).allowed).toBe(true);
  });

  it('" Seller@Shop.IN " and "seller@shop.in" share one counter', async () => {
    for (let i = 0; i < 4; i++) {
      expect((await attempt({ email: ' Seller@Shop.IN ', clientIpHash: visitor(1) })).status).toBe(200);
      expect((await attempt({ email: EMAIL, clientIpHash: visitor(1) })).status).toBe(200);
    }
    expect((await attempt({ email: ' Seller@Shop.IN ', clientIpHash: visitor(1) })).status).toBe(429);
    expect(rows()).toHaveLength(3);
  });

  it('unknown and known emails give the same answer and the same database calls', async () => {
    const seen: unknown[] = [];
    for (const [email, v] of [['asha@seller.test', 1], ['nobody@nowhere.test', 2]] as const) {
      const from = vi.spyOn(vi.mocked(getSupabaseClient)() as any, 'from');
      fake.rpc.mockClear();
      const answers = [];
      for (let i = 0; i < 9; i++) {
        const r = await attempt({ email, clientIpHash: visitor(v) });
        answers.push([r.status, r.body]);
      }
      seen.push({
        answers,
        rpc: fake.rpc.mock.calls.map(([fn, a]) => [fn, a.p_window_minutes]),
        // the integration tables belong to the signature check; its key lookup is cached after the first call
        from: from.mock.calls.map(([t]) => t).filter((t) => !String(t).startsWith('integration_')),
      });
      from.mockRestore();
    }
    expect(seen[0]).toEqual(seen[1]);
    expect((seen[0] as any).from).toEqual(['customer_portal_visitor_limits']); // no profile, staff or seller lookup
    expect(fake.getUser).not.toHaveBeenCalled();
  });

  it('a missing or malformed clientIpHash uses one shared visitor key', async () => {
    const bad = [undefined, null, '', 'short', 'Z'.repeat(64), 'A'.repeat(64), 12, { a: 1 }];
    for (const clientIpHash of bad) expect((await attempt({ email: EMAIL, clientIpHash })).status).toBe(200);
    expect(rows()).toHaveLength(3);
    expect(hitsList()).toEqual([8, 8, 8]);
    expect((await attempt({ email: EMAIL })).status).toBe(429);
  });

  it('a value that is not an email, or is over 254 characters -> 422 and nothing is counted', async () => {
    for (const email of [undefined, '', 'not-an-email', 7, `${'a'.repeat(60)}@${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.${'e'.repeat(20)}.in`]) {
      const res = await attempt({ email, clientIpHash: visitor(1) });
      expect(res.status).toBe(422);
      if (typeof email === 'string' && email) expect(JSON.stringify(res.body)).not.toContain(email);
    }
    expect(rows()).toHaveLength(0);
  });

  it('a refused try is not counted in any later counter', async () => {
    await tryTimes(12, EMAIL, visitor(1));
    expect(hitsList()).toEqual([8, 8, 12]); // visitor and email stay at 8
    fake.db.customer_portal_visitor_limits = [];
    for (let i = 0; i < 41; i++) await countSignInAttempt(`p${i}@shop.in`, visitor(2));
    // refused by the visitor counter: the 41st email has a visitor+email row and no email row
    expect(rows()).toHaveLength(41 + 1 + 40);
  });

  it('minutes left = window start + window - now, rounded up, at least 1; the full window when the row is gone', async () => {
    await tryTimes(8, EMAIL, visitor(1));
    const own = rows().find((r) => r.hits === 8)!; // first row written: visitor+email
    const left = async (startedAgoMs: number) => {
      own.window_started_at = ago(startedAgoMs);
      return countSignInAttempt(EMAIL, visitor(1));
    };
    expect(await left(4 * MIN + 30_000)).toEqual({ allowed: false, retryAfterMinutes: 11 });
    expect(await left(14 * MIN + 50_000)).toEqual({ allowed: false, retryAfterMinutes: 1 });
    // this server's clock a little behind the database's: never more than the window
    expect(await left(-20_000)).toEqual({ allowed: false, retryAfterMinutes: 15 });

    // the window ends, or the row is deleted, between the count and the read
    const real = fake.rpc.getMockImplementation()!;
    fake.rpc.mockImplementationOnce(async (fn: string, args: any) => {
      const r = await real(fn, args);
      own.window_started_at = ago(16 * MIN);
      return { ...(r as object), data: 9 };
    });
    expect(await countSignInAttempt(EMAIL, visitor(1))).toEqual({ allowed: false, retryAfterMinutes: 1 });
    fake.rpc.mockImplementationOnce(async () => {
      fake.db.customer_portal_visitor_limits = [];
      return { data: 9, error: null };
    });
    expect(await countSignInAttempt(EMAIL, visitor(1))).toEqual({ allowed: false, retryAfterMinutes: 15 });
  });
});

describe('after a good sign-in', () => {
  it("success clears visitor+email and email, never the visitor counter; it uses the token's email and ignores a body email", async () => {
    // the fake's getUser gives u-owner the email "u-owner@x"
    await tryTimes(3, 'u-owner@x', visitor(1));
    await tryTimes(2, 'victim@shop.in', visitor(1));
    expect(hitsList()).toEqual([2, 2, 3, 3, 5]);
    const res = await success(TOKENS.owner, { clientIpHash: visitor(1), email: 'victim@shop.in' });
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain('@');
    expect(hitsList()).toEqual([2, 2, 5]); // the victim's two counters and the visitor counter are left
  });

  it('success with a bad token -> 401 and clears nothing', async () => {
    await tryTimes(3, 'u-owner@x', visitor(1));
    const before = structuredClone(rows());
    for (const root of [SELLER, ADMIN]) {
      expect((await success('bogus', { clientIpHash: visitor(1) }, root)).status).toBe(401);
      expect((await success(undefined, { clientIpHash: visitor(1) }, root)).status).toBe(401);
    }
    fake.getUser.mockResolvedValueOnce({ data: { user: { id: 'u-owner', email: '' } }, error: null });
    expect((await success(TOKENS.owner, { clientIpHash: visitor(1) })).status).toBe(401);
    expect(rows()).toEqual(before);
  });
});

describe('success while the sign-in service is down', () => {
  it.each([
    ['a thrown error', () => fake.getUser.mockRejectedValueOnce(new Error(`network ${EMAIL} ${TOKENS.owner}`))],
    ['no connection (status 0)', () => fake.getUser.mockResolvedValueOnce({ data: { user: null }, error: { message: `fetch failed ${EMAIL}`, status: 0 } })],
    ['a 5xx answer', () => fake.getUser.mockResolvedValueOnce({ data: { user: null }, error: { message: 'bad gateway', status: 502 } })],
    ['too many requests', () => fake.getUser.mockResolvedValueOnce({ data: { user: null }, error: { message: 'slow down', status: 429 } })],
    ['an error without a status', () => fake.getUser.mockResolvedValueOnce({ data: { user: null }, error: { message: 'unknown' } })],
  ])('%s -> 503 and a log line without token or email; nothing is cleared', async (_name, breakIt) => {
    await tryTimes(3, 'u-owner@x', visitor(1));
    const before = structuredClone(rows());
    const crash = vi.spyOn(telemetryLogService, 'recordCrash');
    breakIt();
    const res = await success(TOKENS.owner, { clientIpHash: visitor(1) });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('SIGN_IN_CHECK_UNAVAILABLE');
    expect(crash).not.toHaveBeenCalled();
    expect(printed.join('\n')).toContain('The session could not be checked after a sign-in');
    for (const secret of [EMAIL, TOKENS.owner, 'u-owner@x', visitor(1)]) expect(printed.join('\n')).not.toContain(secret);
    expect(rows()).toEqual(before);
  });

  it('an ended session (400) is a bad token: 401', async () => {
    fake.getUser.mockResolvedValueOnce({ data: { user: null }, error: { message: 'Auth session missing!', status: 400 } });
    expect((await success(TOKENS.owner)).status).toBe(401);
  });

  it("a refusal logs Supabase's status (401 = the server's own key), and no message, email or token", async () => {
    fake.getUser.mockResolvedValueOnce({ data: { user: null }, error: { message: `RAW Invalid API key ${EMAIL}`, status: 401 } });
    expect((await success(TOKENS.owner, { clientIpHash: visitor(1) })).status).toBe(401);
    const log = printed.join('\n');
    expect(log).toContain('"supabaseStatus":401');
    for (const secret of ['RAW', EMAIL, TOKENS.owner, visitor(1)]) expect(log).not.toContain(secret);
  });
});

describe('PYS /auth/login', () => {
  const signInWithPassword = vi.fn();
  const login = (email: string, password = 'oldpass8', ip = '203.0.113.7') =>
    request(app).post('/api/v1/auth/login').set('X-Forwarded-For', ip).send({ email, password });
  const ipHash = (ip: string) => createHash('sha256').update(ip).digest('hex');
  const right = (id: string) => ({ data: { session: { access_token: 'at', refresh_token: 'rt', expires_at: 1 }, user: { id } }, error: null });
  const wrong = { data: { session: null, user: null }, error: { message: 'Invalid login credentials', status: 400 } };

  beforeEach(() => {
    signInWithPassword.mockReset().mockResolvedValue(wrong);
    vi.mocked(createAuthClient).mockReturnValue({ auth: { signInWithPassword } } as any);
  });

  it('PYS /auth/login counts the same email counters (visitor key from req.ip, hashed); limited -> 429', async () => {
    for (let i = 0; i < 8; i++) expect((await login('ESS@ess.test')).status).toBe(401);
    expect(hitsList()).toEqual([8, 8, 8]);
    const no = await login('ess@ess.test');
    expect(no.status).toBe(429);
    expect(no.body.error).toMatchObject({ code: 'SIGN_IN_LIMITED', details: { retryAfterMinutes: 15 } });
    expect(signInWithPassword).toHaveBeenCalledTimes(8); // counted before the password check

    // the email counter is the one the website uses too; the visitor counters differ (there the website's own fingerprint)
    expect((await countSignInAttempt('ess@ess.test', ipHash('203.0.113.7'))).allowed).toBe(false);
    expect((await countSignInAttempt('ess@ess.test', visitor(5))).allowed).toBe(true);
    expect(hitsList()).toContain(9); // the email counter: 8 from here and 1 from the website
    expect((await login('ess@ess.test', 'x', '203.0.113.8')).status).toBe(401); // another address may still try
  });

  it('a good staff sign-in clears visitor+email and email', async () => {
    await login('ess@ess.test');
    signInWithPassword.mockResolvedValue(right('u-ess'));
    expect((await login('ess@ess.test')).status).toBe(200);
    expect(hitsList()).toEqual([2]);
  });

  it('a good staff sign-in still works when the counters cannot be cleared', async () => {
    signInWithPassword.mockResolvedValue(right('u-ess'));
    const client = vi.mocked(getSupabaseClient)() as any;
    const realFrom = client.from;
    client.from = (t: string) => {
      const b = realFrom(t);
      if (t === 'customer_portal_visitor_limits') b.delete = () => ({ eq: async () => ({ error: { message: 'down' } }) });
      return b;
    };
    expect((await login('ess@ess.test')).status).toBe(200);
  });

  it('/auth/login: the right password of a person who is not staff gives the same 401 text as a wrong password', async () => {
    const bad = await login('asha@seller.test');
    signInWithPassword.mockResolvedValue(right('u-owner'));
    const good = await login('asha@seller.test');
    expect(bad.status).toBe(401);
    expect([good.status, good.body]).toEqual([bad.status, bad.body]);
    expect(hitsList()).toEqual([2, 2, 2]); // nothing cleared: that would show it too
  });

  const failed = (error: unknown) => ({ data: { session: null, user: null }, error });
  it.each([
    ['a thrown error', () => signInWithPassword.mockRejectedValueOnce(new Error('network RAW ess@ess.test 203.0.113.7'))],
    ['no connection (status 0)', () => signInWithPassword.mockResolvedValueOnce(failed({ message: 'RAW fetch failed', status: 0 }))],
    ['a 5xx answer', () => signInWithPassword.mockResolvedValueOnce(failed({ message: 'RAW bad gateway', status: 502 }))],
    ['too many requests', () => signInWithPassword.mockResolvedValueOnce(failed({ message: 'RAW slow down', status: 429 }))],
    ['an error without a status', () => signInWithPassword.mockResolvedValueOnce(failed({ message: 'RAW unknown' }))],
  ])('a sign-in outage (%s) is 503, not "wrong password", and nothing raw is logged', async (_name, breakIt) => {
    const crash = vi.spyOn(telemetryLogService, 'recordCrash');
    breakIt();
    const res = await login('ess@ess.test');
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('SIGN_IN_CHECK_UNAVAILABLE');
    expect(crash).not.toHaveBeenCalled();
    const log = printed.join('\n');
    expect(log).toContain('The password could not be checked at sign-in');
    for (const secret of ['RAW', 'ess@ess.test']) expect(log).not.toContain(secret);
    expect(hitsList()).toEqual([1, 1, 1]); // the try stays counted
  });

  it.each([400, 401, 403])('a refusal by Supabase (%i) stays the same 401; the log has its status, not its text', async (status) => {
    signInWithPassword.mockResolvedValue(failed({ message: 'RAW Invalid login credentials ess@ess.test', status }));
    const res = await login('ess@ess.test');
    expect(res.status).toBe(401);
    expect(res.body.error.message).toBe('Invalid email or password. Please check your credentials.');
    const log = printed.join('\n');
    expect(log).toContain(`"supabaseStatus":${status}`);
    for (const secret of ['RAW', 'ess@ess.test', 'oldpass8']) expect(log).not.toContain(secret);
  });

  /** Makes one table's `.single()` answer with this error (or throw it). */
  const breakRead = (table: string, error: unknown, thrown = false) => {
    const client = vi.mocked(getSupabaseClient)() as any;
    const realFrom = client.from;
    client.from = (t: string) => {
      const b = realFrom(t);
      if (t === table) b.single = async () => { if (thrown) throw error; return { data: null, error }; };
      return b;
    };
  };

  it.each([
    ['profiles', false], ['staff', false], ['profiles', true], ['staff', true],
  ])('a failed read of %s after the right password (thrown: %s) -> 503, not "wrong password"', async (table, thrown) => {
    signInWithPassword.mockResolvedValue(right('u-ess'));
    breakRead(table, thrown ? new Error('network ess@ess.test') : { code: '57014', message: 'statement timeout ess@ess.test' }, thrown);
    const crash = vi.spyOn(telemetryLogService, 'recordCrash');
    const res = await login('ess@ess.test');
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('SIGN_IN_CHECK_UNAVAILABLE');
    expect(crash).not.toHaveBeenCalled();
    const log = printed.join('\n');
    expect(log).toContain('The staff record could not be read at sign-in');
    expect(log).not.toContain('No staff record');
    expect(JSON.stringify([fake.db.system_error_logs ?? [], log, res.body])).not.toMatch(/ess@ess\.test|203\.0\.113\.7/);
  });

  it.each(['profiles', 'staff'])('no row in %s (PGRST116) after the right password -> the wrong-password 401', async (table) => {
    signInWithPassword.mockResolvedValue(right('u-ess'));
    breakRead(table, { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' });
    const res = await login('ess@ess.test');
    expect(res.status).toBe(401);
    expect(res.body.error.message).toBe('Invalid email or password. Please check your credentials.');
    expect(printed.join('\n')).toContain('No staff record');
  });

  it.each([
    { code: 'PGRST116', message: 'no rows' },
    { code: '57014', message: 'timeout' },
  ])('GET /auth/me answers as before (404) for a staff read error $code', async (error) => {
    const { authService } = await import('../src/services/auth.service.js');
    breakRead('staff', error);
    await expect(authService.getCurrentUser('u-ess')).rejects.toMatchObject({ statusCode: 404, code: 'NOT_FOUND', message: 'Staff authorization record not found' });
  });

  // One email from two addresses: 3 rows when both are one visitor, 5 when they are two.
  it.each([
    ['two addresses in one /64', '2001:db8:1:2::1', '2001:db8:1:2:ffff:eeee:dddd:cccc', 3],
    ['two /64s', '2001:db8:1:2::1', '2001:db8:1:3::1', 5],
    ['compressed, full and upper case forms', '2001:db8::1', '2001:0DB8:0000:0000:0000:0000:0000:0002', 3],
    ['"::" inside the first half', '2001:db8::5:0:0:0:1', '2001:db8:0:5::9', 3],
    ['a zone id', 'fe80::1%eth0', 'fe80::2', 3],
    ['::ffff: IPv4', '::ffff:1.2.3.4', '1.2.3.4', 3],
    ['::ffff: IPv4 in hex', '::ffff:102:304', '1.2.3.4', 3],
    ['::ffff: IPv4 written in full', '0:0:0:0:0:FFFF:0102:0304', '1.2.3.4', 3],
    ['two ::ffff: IPv4 addresses', '::ffff:1.2.3.4', '::ffff:1.2.3.5', 5],
    ['two IPv4 addresses', '1.2.3.4', '1.2.3.5', 5],
  ])('visitor address: %s (%s, %s) -> %i rows', async (_name, a, b, count) => {
    await login('ess@ess.test', 'x', a);
    await login('ess@ess.test', 'x', b);
    expect(rows()).toHaveLength(count);
  });

  it('visitor address: anything unreadable shares the "unknown" visitor', async () => {
    for (const bad of ['garbage', '1.2.3.4%x', '999.1.1.1', '1:2:3']) await login('ess@ess.test', 'x', bad);
    await countSignInAttempt('ess@ess.test', undefined);
    expect(hitsList()).toEqual([5, 5, 5]);
  });

  it('a new staff password of 9 characters -> 422; signing in with an old 8 character one still works', async () => {
    const staff = { email: 'new@pys.test', fullName: 'New Person' };
    const nine = await request(app).post('/api/v1/staff').set('Authorization', `Bearer ${TOKENS.essStaff}`).send({ ...staff, password: '123456789' });
    expect(nine.status).toBe(422);
    expect(nine.body.error.details).toMatchObject([{ field: 'password', message: 'Password must be at least 10 characters' }]);
    expect(createStaffSchema.body.safeParse({ ...staff, password: '1234567890' }).success).toBe(true);
    signInWithPassword.mockResolvedValue(right('u-ess'));
    expect((await login('ess@ess.test', 'oldpass8')).status).toBe(200);
  });

  it('a database error -> 503 and the password is never checked; the address is not stored', async () => {
    fake.rpc.mockResolvedValue({ data: null, error: { message: 'down' } });
    const crash = vi.spyOn(telemetryLogService, 'recordCrash');
    const res = await login('ess@ess.test');
    expect(crash).not.toHaveBeenCalled(); // a crash record holds the caller's address
    expect(res.status).toBe(503);
    expect(signInWithPassword).not.toHaveBeenCalled();
    expect(JSON.stringify([fake.db, printed, res.body])).not.toContain('203.0.113.7');
  });
});

describe('failing closed, and what is kept', () => {
  it('a database error -> 503, never allowed: true', async () => {
    const broken: Array<() => void> = [
      () => fake.rpc.mockResolvedValue({ data: null, error: { message: `boom ${EMAIL}` } }),
      () => fake.rpc.mockRejectedValue(new Error(`network ${EMAIL}`)),
      () => fake.rpc.mockResolvedValue({ data: null, error: null }), // no count is not "0 tries"
    ];
    for (const breakIt of broken) {
      breakIt();
      for (const root of [SELLER, ADMIN]) {
        const res = await attempt({ email: EMAIL, clientIpHash: visitor(1) }, root);
        expect(res.status).toBe(503);
        expect(res.body.data).toBeUndefined();
        expect(JSON.stringify(res.body)).not.toContain(EMAIL);
      }
    }
    // clearing
    const client = vi.mocked(getSupabaseClient)() as any;
    const realFrom = client.from;
    client.from = (t: string) => (t === 'customer_portal_visitor_limits' ? { delete: () => ({ eq: async () => ({ error: { message: 'down' } }) }) } : realFrom(t));
    expect((await success(TOKENS.owner, { clientIpHash: visitor(1) })).status).toBe(503);
    expect(printed.join('\n')).not.toContain(EMAIL);
  });

  it('stored keys, logs and errors contain no email and no client hash', async () => {
    const telemetry = vi.spyOn(telemetryLogService, 'addLog');
    const answers: unknown[] = [];
    for (let i = 0; i < 9; i++) answers.push((await attempt({ email: EMAIL, clientIpHash: visitor(1) })).body);
    await success(TOKENS.owner, { clientIpHash: visitor(1) });
    await clearSignInAttempts('other@shop.in', visitor(1));
    fake.rpc.mockResolvedValue({ data: null, error: { message: `key for ${EMAIL} ${visitor(1)}` } });
    answers.push((await attempt({ email: EMAIL, clientIpHash: visitor(1) })).body);

    expect(rows().length).toBeGreaterThan(0);
    for (const r of rows()) expect(r.key_hash).toMatch(/^[0-9a-f]{64}$/);
    const plain = (v: string) => createHash('sha256').update(v).digest('hex');
    const everything = JSON.stringify([rows(), fake.db.activity_logs, fake.db.system_error_logs ?? [], telemetry.mock.calls, answers, printed]);
    for (const secret of [EMAIL, 'shop.in', visitor(1), TOKENS.owner, plain(EMAIL), plain(visitor(1))]) expect(everything).not.toContain(secret);
  });

  it('unsigned -> 401, wrong scope -> 403; seller switch off -> 503 on the seller router only; the admin router still answers', async () => {
    const body = { email: EMAIL, clientIpHash: visitor(1) };
    for (const root of [SELLER, ADMIN]) {
      for (const path of ['attempt', 'success']) {
        const url = `${root}/sign-in/${path}`;
        expect((await signedSend('POST', url, app, request, { body, token: TOKENS.owner, signed: false })).status).toBe(401);
        setScopes(root === SELLER ? 'admin:access' : 'seller:access');
        expect((await signedSend('POST', url, app, request, { body, token: TOKENS.owner })).status).toBe(403);
        setScopes('seller:access', 'admin:access');
      }
    }
    expect(rows()).toHaveLength(0);
    vi.stubEnv('SELLER_PORTAL_ENABLED', 'false');
    expect((await attempt(body)).body.error.code).toBe('SELLER_PORTAL_DISABLED');
    expect((await success(TOKENS.owner)).status).toBe(503);
    expect(rows()).toHaveLength(0);
    const admin = await attempt(body, ADMIN);
    expect(admin.status).toBe(200);
    expect(admin.headers['cache-control']).toBe('no-store');
    expect((await success(TOKENS.essStaff, {}, ADMIN)).status).toBe(200);
  });

  it('the seller and the admin router share the same counters', async () => {
    for (let i = 0; i < 8; i++) expect((await attempt({ email: EMAIL, clientIpHash: visitor(1) }, i % 2 ? SELLER : ADMIN)).status).toBe(200);
    expect((await attempt({ email: EMAIL, clientIpHash: visitor(1) }, ADMIN)).status).toBe(429);
  });
});
