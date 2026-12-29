import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import app from '../src/app.js';
import { getSupabaseClient } from '../src/lib/supabase.js';
import { requireSellerUser, sellerScopeOf } from '../src/middleware/sellerActor.js';
import { errorHandlerMiddleware } from '../src/middleware/errorHandler.js';
import { isSellerPortalEnabled } from '../src/services/marketplace/sellerPortal.js';
import { integrationService } from '../src/services/integration.service.js';
import { TOKENS, SellerFake, installSellerDb, signedSend } from './helpers/sellerFakeDb.js';

vi.mock('../src/lib/supabase.js', () => ({ getSupabaseClient: vi.fn() }));

const EXPIRED = 'Your session has expired. Please sign in again.';
const NO_ACCESS = 'This account has no access to the seller area.';
let fake: SellerFake;

/** A tiny app with the middleware alone (no signature), so each option can be tested on its own. */
function probeApp() {
  const a = express();
  a.get('/default', requireSellerUser(), (req, res) => res.json({ sellerId: req.sellerActor!.sellerId, scope: sellerScopeOf(req.sellerActor!) }));
  a.get('/first-access', requireSellerUser({ allowBeforePasswordChange: true }), (_req, res) => res.json({ ok: true }));
  a.get('/susp-ok', requireSellerUser({ allowSuspended: true }), (_req, res) => res.json({ ok: true }));
  // R2.2: a non-ACTIVE seller may read (GET) but never write
  a.all('/read-only', requireSellerUser({ readOnlyWhenNotActive: true }), (req, res) => res.json({ ok: true, method: req.method }));
  // R2.4: the OWNER login only
  a.post('/owner-only', requireSellerUser({ ownerOnly: true }), (_req, res) => res.json({ ok: true }));
  a.use(errorHandlerMiddleware);
  return a;
}
const probe = (path: string, token?: string, method: 'get' | 'post' | 'put' | 'patch' | 'delete' = 'get') => {
  const r = (request(probeApp()) as any)[method](path);
  return token ? r.set('X-PYS-Actor-Token', token) : r;
};

beforeEach(() => {
  vi.stubEnv('SELLER_PORTAL_ENABLED', 'true');
  fake = installSellerDb();
  integrationService.clearCache();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('isSellerPortalEnabled', () => {
  it('is on only for the exact value true (trim, lower-case)', () => {
    expect(isSellerPortalEnabled({ SELLER_PORTAL_ENABLED: ' TRUE ' } as any)).toBe(true);
    for (const v of [undefined, '', 'false', '1', 'yes', 'truee']) {
      expect(isSellerPortalEnabled({ SELLER_PORTAL_ENABLED: v } as any)).toBe(false);
    }
  });
});

describe('requireSellerUser', () => {
  it('switch off -> 503 SELLER_PORTAL_DISABLED before any token lookup', async () => {
    vi.stubEnv('SELLER_PORTAL_ENABLED', 'false');
    const res = await probe('/default', TOKENS.owner);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('SELLER_PORTAL_DISABLED');
    expect(fake.getUser).not.toHaveBeenCalled();
    expect(fake.rpc).not.toHaveBeenCalled();
  });

  it('no token -> 401', async () => {
    expect((await probe('/default')).status).toBe(401);
    expect(fake.getUser).not.toHaveBeenCalled();
  });

  it('an invalid token (getUser error) -> 401 with the fixed message', async () => {
    const res = await probe('/default', 'bogus');
    expect(res.status).toBe(401);
    expect(res.body.error.message).toBe(EXPIRED);
  });

  it('a valid seller session -> actor from the table, scope SELLER with the seller id', async () => {
    const res = await probe('/default', TOKENS.owner);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ sellerId: 'sel-1', scope: { kind: 'SELLER', sellerId: 'sel-1' } });
    expect(fake.rpc).toHaveBeenCalledWith('seller_session_check', { p_profile: 'u-owner', p_session: 'sess-owner' });
  });

  it('no active seller_users row (revoked, or none) -> 403', async () => {
    for (const t of [TOKENS.revoked, TOKENS.essStaff]) {
      const res = await probe('/default', t);
      expect(res.status).toBe(403);
      expect(res.body.error.message).toBe(NO_ACCESS);
    }
  });

  it.each([
    ['NO_SESSION', TOKENS.gone],
    ['STALE_SESSION', TOKENS.stale],
  ])('session check %s -> 401 with the fixed message', async (_name, token) => {
    const res = await probe('/default', token);
    expect(res.status).toBe(401);
    expect(res.body.error.message).toBe(EXPIRED);
  });

  it('the session check erroring -> 401 (fails closed)', async () => {
    const res = await probe('/default', TOKENS.boom);
    expect(res.status).toBe(401);
    expect(res.body.error.message).toBe(EXPIRED);
  });

  it('the session check throwing -> 401 (fails closed)', async () => {
    fake.rpc.mockRejectedValueOnce(new Error('network down'));
    expect((await probe('/default', TOKENS.owner)).status).toBe(401);
  });

  it('a token without session_id -> 401, and the check is not called', async () => {
    const res = await probe('/default', TOKENS.noSession);
    expect(res.status).toBe(401);
    expect(fake.rpc).not.toHaveBeenCalled();
  });

  it('the JWT iat is never consulted: a far-future iat changes nothing either way', async () => {
    expect((await probe('/default', TOKENS.gone)).status).toBe(401); // iat far in the future, session gone
    expect((await probe('/default', TOKENS.owner)).status).toBe(200); // iat 1 (long ago), session fine
  });

  it('a person who also has an active staff row or an ESS grant -> 403', async () => {
    for (const t of [TOKENS.staffToo, TOKENS.grantToo]) {
      const res = await probe('/default', t);
      expect(res.status).toBe(403);
      expect(res.body.error.message).toBe(NO_ACCESS);
    }
  });

  it('must_change_password: refused with PASSWORD_CHANGE_REQUIRED except where allowBeforePasswordChange is set', async () => {
    const refused = await probe('/default', TOKENS.fresh);
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');
    expect((await probe('/susp-ok', TOKENS.fresh)).body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');
    expect((await probe('/first-access', TOKENS.fresh)).status).toBe(200);
  });

  it('must_change_password and past access_expires_at -> 403 ACCESS_EXPIRED, even where first access is allowed', async () => {
    for (const path of ['/default', '/first-access']) {
      const res = await probe(path, TOKENS.expired);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('ACCESS_EXPIRED');
    }
  });

  it('user_metadata.must_change_password = false does not override the column', async () => {
    // the fake getUser already returns user_metadata.must_change_password = false for everyone
    const res = await probe('/default', TOKENS.fresh);
    expect(res.body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');
  });

  it('I-1: a first password due with no window (the link was never delivered) -> 403 ACCESS_EXPIRED, also on first-access routes', async () => {
    for (const path of ['/default', '/first-access', '/susp-ok']) {
      const res = await probe(path, TOKENS.notDelivered);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('ACCESS_EXPIRED');
    }
  });

  it('M-3: a seller in PENDING_REVIEW or REJECTED is refused like a suspended one, and let through with allowSuspended', async () => {
    for (const t of [TOKENS.pending, TOKENS.rejected]) {
      const refused = await probe('/default', t);
      expect(refused.status).toBe(403);
      expect(refused.body.error.message).toBe('Your seller account is not active.');
      expect((await probe('/susp-ok', t)).status).toBe(200);
    }
  });

  it('T2-6: former (inactive) staff are not locked out', async () => {
    expect((await probe('/default', TOKENS.formerStaff)).status).toBe(200);
  });

  it('T2-6: a missing seller row -> 403', async () => {
    fake.db.sellers = fake.db.sellers.filter((x) => x.id !== 'sel-1');
    const res = await probe('/default', TOKENS.owner);
    expect(res.status).toBe(403);
    expect(res.body.error.message).toBe(NO_ACCESS);
  });

  it.each(['sellers', 'staff', 'app_role_grants', 'profiles'])('T2-6: the %s query answering an error -> 401', async (table) => {
    const client: any = vi.mocked(getSupabaseClient)();
    vi.mocked(getSupabaseClient).mockReturnValue({
      ...client,
      from: (t: string) => {
        if (t !== table) return client.from(t);
        const failing: any = { then: (res: any) => res({ data: null, error: { message: 'down' } }) };
        for (const m of ['select', 'eq', 'is']) failing[m] = () => failing;
        failing.maybeSingle = async () => ({ data: null, error: { message: 'down' } });
        return failing;
      },
    });
    const res = await probe('/default', TOKENS.owner);
    expect(res.status).toBe(401);
    expect(res.body.error.message).toBe(EXPIRED);
  });

  it('T2-2: getUser throwing (a network error) -> 401, not 500', async () => {
    fake.getUser.mockRejectedValueOnce(new Error('fetch failed'));
    const res = await probe('/default', TOKENS.owner);
    expect(res.status).toBe(401);
    expect(res.body.error.message).toBe(EXPIRED);
  });

  it('T2-2: a query that rejects instead of answering -> 401, not 500', async () => {
    const client: any = vi.mocked(getSupabaseClient)();
    vi.mocked(getSupabaseClient).mockReturnValue({
      ...client,
      from: (t: string) => {
        if (t !== 'staff') return client.from(t);
        const failing: any = { then: (_res: any, rej: any) => rej(new Error('socket hang up')) };
        for (const m of ['select', 'eq', 'is']) failing[m] = () => failing;
        failing.maybeSingle = async () => { throw new Error('socket hang up'); };
        return failing;
      },
    });
    const res = await probe('/default', TOKENS.owner);
    expect(res.status).toBe(401);
    expect(res.body.error.message).toBe(EXPIRED);
  });

  it('a person of a SUSPENDED seller: refused without allowSuspended, let through with it', async () => {
    const refused = await probe('/default', TOKENS.suspended);
    expect(refused.status).toBe(403);
    expect(refused.body.error.message).toBe('Your seller account is suspended.');
    expect((await probe('/susp-ok', TOKENS.suspended)).status).toBe(200);
  });

  describe('R2.2 readOnlyWhenNotActive', () => {
    const WRITES = ['post', 'put', 'patch', 'delete'] as const;

    it('readOnlyWhenNotActive: a SUSPENDED seller\'s GET passes', async () => {
      const res = await probe('/read-only', TOKENS.suspended);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true, method: 'GET' });
    });

    it.each(WRITES)('%s -> 403 "Your seller account is suspended."', async (method) => {
      const res = await probe('/read-only', TOKENS.suspended, method);
      expect(res.status).toBe(403);
      expect(res.body.error.message).toBe('Your seller account is suspended.');
    });

    it('PENDING_REVIEW (and REJECTED) -> 403 "Your seller account is not active." on writes; GET passes', async () => {
      for (const t of [TOKENS.pending, TOKENS.rejected]) {
        expect((await probe('/read-only', t)).status).toBe(200);
        for (const method of WRITES) {
          const res = await probe('/read-only', t, method);
          expect(res.status).toBe(403);
          expect(res.body.error.message).toBe('Your seller account is not active.');
        }
      }
    });

    it('an ACTIVE seller may write', async () => {
      for (const method of WRITES) expect((await probe('/read-only', TOKENS.owner, method)).status).toBe(200);
    });

    it('the first password is still required first, even for a GET', async () => {
      Object.assign(fake.db.seller_users.find((u) => u.id === 'su-3')!, { must_change_password: true, access_expires_at: new Date(Date.now() + 3600_000).toISOString() });
      for (const method of ['get', 'post'] as const) {
        const res = await probe('/read-only', TOKENS.suspended, method);
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');
      }
    });

    it('without the option a suspended seller\'s GET is still refused', async () => {
      expect((await probe('/default', TOKENS.suspended)).status).toBe(403);
    });
  });

  it('ownerOnly: a MEMBER -> 403 OWNER_ONLY, an OWNER passes; checked after the status', async () => {
    fake.db.seller_users.find((u) => u.id === 'su-2')!.must_change_password = false;
    const member = await probe('/owner-only', TOKENS.fresh, 'post');
    expect(member.status).toBe(403);
    expect(member.body.error).toMatchObject({ code: 'OWNER_ONLY', message: 'Only the owner login can ask for this change.' });
    expect((await probe('/owner-only', TOKENS.owner, 'post')).status).toBe(200);
    fake.db.seller_users.find((u) => u.id === 'su-3')!.role = 'MEMBER';
    expect((await probe('/owner-only', TOKENS.suspended, 'post')).body.error.message).toBe('Your seller account is suspended.');
  });

  it('a first-party membership -> 403 SELLER_IS_FIRST_PARTY on every kind of route', async () => {
    for (const [path, method] of [['/default', 'get'], ['/first-access', 'get'], ['/susp-ok', 'get'], ['/read-only', 'get'], ['/read-only', 'post']] as const) {
      const res = await probe(path, TOKENS.firstParty, method);
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(res.body.error).toMatchObject({ code: 'SELLER_IS_FIRST_PARTY', message: "ESS's own seller cannot have seller users." });
    }
  });

  it('a database error loading the membership -> 401 (fails closed)', async () => {
    vi.mocked(getSupabaseClient).mockReturnValue({
      from: () => ({ select: () => ({ eq: () => ({ is: () => ({ maybeSingle: async () => ({ data: null, error: { message: 'down' } }) }) }) }) }),
      auth: { getUser: async () => ({ data: { user: { id: 'u-owner' } }, error: null }) },
      rpc: vi.fn(),
    } as any);
    expect((await probe('/default', TOKENS.owner)).status).toBe(401);
  });
});

describe('GET /api/v1/ess/seller/me', () => {
  const get = (token: string) => signedSend('GET', '/api/v1/ess/seller/me', app, request, { token });

  it('returns the account and seller, no-store', async () => {
    const res = await get(TOKENS.owner);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.data).toEqual({
      name: 'Asha Seller',
      email: 'asha@seller.test',
      role: 'OWNER',
      seller: { id: 'sel-1', code: 'SEL-0001', name: 'Acme', status: 'ACTIVE' },
      mustChangePassword: false,
    });
  });

  it('works before the first password is set', async () => {
    const res = await get(TOKENS.fresh);
    expect(res.status).toBe(200);
    expect(res.body.data.mustChangePassword).toBe(true);
  });

  it('a suspended seller sees sellerStatus SUSPENDED (name falls back to the legal name)', async () => {
    const res = await get(TOKENS.suspended);
    expect(res.status).toBe(200);
    expect(res.body.data.seller).toEqual({ id: 'sel-2', code: 'SEL-0002', name: 'Other Co', status: 'SUSPENDED' });
  });

  it('after the first-access window it is ACCESS_EXPIRED', async () => {
    const res = await get(TOKENS.expired);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('ACCESS_EXPIRED');
  });

  it('switch off -> 503 for a signed request', async () => {
    vi.stubEnv('SELLER_PORTAL_ENABLED', 'false');
    const res = await get(TOKENS.owner);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('SELLER_PORTAL_DISABLED');
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('is not influenced by a seller id in the query', async () => {
    const res = await signedSend('GET', '/api/v1/ess/seller/me?sellerId=sel-2', app, request, { token: TOKENS.owner });
    expect(res.body.data.seller.id).toBe('sel-1');
  });
});

describe('POST /api/v1/ess/seller/password', () => {
  const PASSWORD = 'correct horse battery staple';
  const post = (token: string, body: unknown) => signedSend('POST', '/api/v1/ess/seller/password', app, request, { token, body });
  let out: string[];

  beforeEach(() => {
    out = [];
    for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void out.push(a.map(String).join(' ')));
    }
  });

  const expectNoSecrets = (res: any, ...secrets: string[]) => {
    const everything = JSON.stringify([out, res.body, fake.db.activity_logs]);
    for (const s of secrets) expect(everything).not.toContain(s);
  };

  it('sets the password, clears the first-access flags, logs without the password', async () => {
    const res = await post(TOKENS.fresh, { password: PASSWORD });
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(fake.updateUserById).toHaveBeenCalledWith('u-fresh', { password: PASSWORD });
    expect(fake.rpc).toHaveBeenCalledWith('mark_seller_password_changed', { p_profile: 'u-fresh' });
    const log = fake.db.activity_logs[0];
    expect(log).toMatchObject({ action: 'SELLER_PASSWORD_SET', actor_kind: 'SELLER', seller_id: 'sel-1', actor_profile_id: 'u-fresh' });
    expectNoSecrets(res, PASSWORD, TOKENS.fresh);
  });

  it('a body over 2 KB -> 413', async () => {
    const res = await post(TOKENS.fresh, { password: 'x'.repeat(3000) });
    expect(res.status).toBe(413);
    expect(fake.updateUserById).not.toHaveBeenCalled();
    expectNoSecrets(res, 'xxxxxxxxxx');
  });

  it.each([
    ['too short', 'short-one'],
    ['over 72', 'a1'.repeat(37)],
    ['one character repeated', 'aaaaaaaaaaaa'],
  ])('a password that is %s -> 400, never echoed', async (_n, password) => {
    const res = await post(TOKENS.fresh, { password });
    expect(res.status).toBe(400);
    expect(fake.updateUserById).not.toHaveBeenCalled();
    expectNoSecrets(res, password, TOKENS.fresh);
  });

  it('an extra key or a missing password -> 400', async () => {
    expect((await post(TOKENS.fresh, { password: PASSWORD, sellerId: 'sel-2' })).status).toBe(400);
    expect((await post(TOKENS.fresh, {})).status).toBe(400);
    expect(fake.updateUserById).not.toHaveBeenCalled();
  });

  it('a Supabase failure -> 500 with no password or token anywhere', async () => {
    fake.updateUserById.mockResolvedValueOnce({ data: null, error: { message: `weak: ${PASSWORD} ${TOKENS.fresh}` } } as any);
    const res = await post(TOKENS.fresh, { password: PASSWORD });
    expect(res.status).toBe(500);
    expect(fake.rpc).not.toHaveBeenCalledWith('mark_seller_password_changed', expect.anything());
    expectNoSecrets(res, PASSWORD, TOKENS.fresh);
  });

  it('a failing mark_seller_password_changed -> 500 with no secrets', async () => {
    fake.rpc.mockImplementation(async (fn: string) =>
      fn === 'mark_seller_password_changed' ? { data: null, error: { message: `bad ${PASSWORD}` } } : { data: 'OK', error: null },
    );
    const res = await post(TOKENS.fresh, { password: PASSWORD });
    expect(res.status).toBe(500);
    expectNoSecrets(res, PASSWORD, TOKENS.fresh);
  });

  it('the seller id in the audit row is the session\'s, not the request\'s; one entity type (M-1)', async () => {
    // a suspended seller's new user may still set their first password
    Object.assign(fake.db.seller_users.find((u) => u.id === 'su-3')!, { must_change_password: true, access_expires_at: new Date(Date.now() + 3600_000).toISOString() });
    expect((await post(TOKENS.suspended, { password: PASSWORD })).status).toBe(200);
    expect(fake.db.activity_logs[0]).toMatchObject({ seller_id: 'sel-2', entity_type: 'SELLER_USER', entity_id: 'su-3' });
  });

  it('I-2: once the first password is set, the route answers 409 PASSWORD_ALREADY_SET and calls nothing', async () => {
    const res = await post(TOKENS.owner, { password: PASSWORD });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'PASSWORD_ALREADY_SET', message: 'Your password is already set.' });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(fake.updateUserById).not.toHaveBeenCalled();
    expect(fake.rpc).not.toHaveBeenCalledWith('mark_seller_password_changed', expect.anything());
    expect(fake.db.activity_logs).toHaveLength(0);
    expectNoSecrets(res, PASSWORD, TOKENS.owner);
  });

  it('T2-3: 72 characters but more than 72 bytes -> 400 with a plain reason, never echoed', async () => {
    const password = 'é'.repeat(40); // 40 characters, 80 bytes
    const res = await post(TOKENS.fresh, { password });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe('This password is too long. Some characters count as more than one.');
    expect(fake.updateUserById).not.toHaveBeenCalled();
    expectNoSecrets(res, password, TOKENS.fresh);
  });

  it('T2-3: exactly 72 bytes is accepted', async () => {
    expect((await post(TOKENS.fresh, { password: 'ab'.repeat(36) })).status).toBe(200);
  });

  it('switch off -> 503, nothing changed', async () => {
    vi.stubEnv('SELLER_PORTAL_ENABLED', 'false');
    const res = await post(TOKENS.fresh, { password: PASSWORD });
    expect(res.status).toBe(503);
    expect(fake.updateUserById).not.toHaveBeenCalled();
  });
});
