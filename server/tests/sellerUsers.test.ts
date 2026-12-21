import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import app from '../src/app.js';
import { env } from '../src/config/env.js';
import { getSupabaseClient } from '../src/lib/supabase.js';
import { sealSecret } from '../src/utils/secretBox.js';
import { signRequest } from '../src/utils/integrationSignature.js';
import { integrationService } from '../src/services/integration.service.js';
import { sellerUsersService } from '../src/services/marketplace/sellerUsers.service.js';
import type { EssActor } from '../src/middleware/essActor.js';

vi.mock('../src/lib/supabase.js', () => ({ getSupabaseClient: vi.fn() }));

/**
 * S14 R2.1 Task 3: ESS Admin invites, reissues and revokes seller users. The database and Supabase Auth are in-memory
 * fakes that behave like the Task 1 functions (same refusal codes), so a retry after a partial failure is real behaviour.
 */

const SITE = 'https://ess.example.test';
const SELLER = 'sel-1';
const OTHER_SELLER = 'sel-2';
const ADMIN: EssActor = { profileId: 'admin-1', email: 'admin@ess.test', name: 'Admin', roles: ['ESS_ADMIN'], isPysAdmin: false };

// Strings that must never reach a log, activity detail, error body or thrown message.
const SECRETS = ['hash-', 'ACTION-LINK-SECRET', 'EMAIL-OTP-SECRET', '/seller/welcome?token_hash'];

type Row = Record<string, any>;
let db: Record<string, Row[]>;
let authUsers: Map<string, { id: string; email: string; app_metadata: Record<string, unknown>; password?: string }>;
let counters: { createUser: number; generateLink: number; deleteUser: number; add: number; reissue: number; revoke: number; rotate: number };
let fail: { createUser?: boolean; profileUpsert?: boolean; add?: string; deleteUser?: boolean; generateLink?: boolean; reissue?: string; revoke?: string; getUserById?: boolean; rotate?: boolean; profileSelect?: boolean };
/** The order of the three delivery steps: 'rotate' (new random password), 'link', 'stamp' (reissue_seller_access). */
let order: string[];
/** Every random password the service set: none may ever reach a log, an activity row or an error. */
let rotatedPasswords: string[];
let logged: string[];
let nextId: number;
let linkSeq: number;

const MSG: Record<string, string> = {
  SELLER_NOT_ACTIVE: 'SELLER_NOT_ACTIVE: the seller is SUSPENDED',
  SELLER_USER_LIMIT: 'SELLER_USER_LIMIT: a seller can have at most 3 active users',
  PERSON_IS_STAFF: 'PERSON_IS_STAFF: this person is active staff',
  PERSON_HAS_ESS_ROLE: 'PERSON_HAS_ESS_ROLE: this person has an active ESS role',
  PERSON_IS_SELLER_USER: 'PERSON_IS_SELLER_USER: this person is already an active seller user',
  NOT_ACTIVE: 'NOT_ACTIVE: this seller user is not active',
  SELLER_IS_FIRST_PARTY: "SELLER_IS_FIRST_PARTY: ESS's own seller cannot have seller users",
};
const refuse = (code: string) => ({ data: null, error: { message: MSG[code] ?? `${code}: refused`, code: 'P0001' } });

function query(table: string) {
  const filters: Array<(r: Row) => boolean> = [];
  let op: 'select' | 'insert' | 'upsert' | 'update' = 'select';
  let payload: any = null;
  const rows = () => (db[table] ??= []);
  const run = async () => {
    if (op === 'insert') {
      rows().push(...(Array.isArray(payload) ? payload : [payload]));
      return { data: payload, error: null };
    }
    if (op === 'upsert') {
      if (fail.profileUpsert) return { data: null, error: { message: 'profile upsert failed' } };
      const i = rows().findIndex((r) => r.id === payload.id);
      if (i >= 0) Object.assign(rows()[i], payload);
      else rows().push({ ...payload });
      return { data: rows().find((r) => r.id === payload.id), error: null };
    }
    if (op === 'select' && table === 'profiles' && fail.profileSelect) return { data: null, error: { message: 'profiles down' } };
    const matched = rows().filter((r) => filters.every((f) => f(r)));
    if (op === 'update') matched.forEach((r) => Object.assign(r, payload));
    return { data: matched, error: null };
  };
  const b: any = {
    select: () => b,
    insert: (p: any) => ((op = 'insert'), (payload = p), b),
    update: (p: any) => ((op = 'update'), (payload = p), b),
    upsert: (p: any) => ((op = 'upsert'), (payload = p), b),
    eq: (c: string, v: any) => (filters.push((r) => r[c] === v), b),
    is: (c: string, v: any) => (filters.push((r) => (r[c] ?? null) === v), b),
    in: (c: string, vs: any[]) => (filters.push((r) => vs.includes(r[c])), b),
    ilike: (c: string, v: string) => (filters.push((r) => String(r[c] ?? '').toLowerCase() === v.replace(/\\/g, '').toLowerCase()), b),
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

const active = (r: Row) => r.revoked_at == null;

function rpc(fn: string, a: any) {
  const staffActive = (p: string) => db.staff.some((s) => s.profile_id === p && s.is_active);
  if (fn === 'add_seller_user') {
    counters.add++;
    if (fail.add) return refuse(fail.add);
    const seller = db.sellers.find((s) => s.id === a.p_seller);
    if (seller?.is_first_party) return refuse('SELLER_IS_FIRST_PARTY');
    if (seller?.status !== 'ACTIVE') return refuse('SELLER_NOT_ACTIVE');
    if (staffActive(a.p_profile)) return refuse('PERSON_IS_STAFF');
    if (db.app_role_grants.some((g) => g.profile_id === a.p_profile && g.revoked_at == null)) return refuse('PERSON_HAS_ESS_ROLE');
    if (db.seller_users.some((u) => u.profile_id === a.p_profile && active(u))) return refuse('PERSON_IS_SELLER_USER');
    if (db.seller_users.filter((u) => u.seller_id === a.p_seller && active(u)).length >= 3) return refuse('SELLER_USER_LIMIT');
    const row = { id: `su-new-${++nextId}`, profile_id: a.p_profile, seller_id: a.p_seller, role: a.p_role, granted_by: a.p_actor, granted_at: '2026-12-17T00:00:00Z', revoked_at: null, must_change_password: true, access_expires_at: null };
    db.seller_users.push(row);
    return { data: { ...row }, error: null };
  }
  if (fn === 'reissue_seller_access') {
    counters.reissue++;
    order.push('stamp');
    if (fail.reissue) return refuse(fail.reissue);
    const row = db.seller_users.find((u) => u.id === a.p_user && active(u));
    if (!row) return refuse('NOT_ACTIVE');
    Object.assign(row, { must_change_password: true, access_expires_at: a.p_expires_at });
    return { data: { ...row }, error: null };
  }
  if (fn === 'revoke_seller_user') {
    counters.revoke++;
    if (fail.revoke) return refuse(fail.revoke);
    const row = db.seller_users.find((u) => u.id === a.p_user && active(u));
    if (!row) return refuse('NOT_ACTIVE');
    row.revoked_at = '2026-12-17T01:00:00Z';
    return { data: { ...row }, error: null };
  }
  return { data: null, error: { message: 'unknown rpc' } };
}

let tokens: Record<string, string> = {};
const auth = {
  getUser: async (t: string) =>
    tokens[t] ? { data: { user: { id: tokens[t], email: `${tokens[t]}@x` } }, error: null } : { data: { user: null }, error: { message: 'bad token' } },
  admin: {
    createUser: vi.fn(async (a: any) => {
      counters.createUser++;
      if (fail.createUser) return { data: { user: null }, error: { message: 'boom' } };
      if ([...authUsers.values()].some((u) => u.email === a.email)) return { data: { user: null }, error: { message: 'A user with this email address has already been registered' } };
      const id = `auth-${++nextId}`;
      authUsers.set(id, { id, email: a.email, app_metadata: a.app_metadata ?? {} });
      return { data: { user: { id, email: a.email } }, error: null };
    }),
    getUserById: vi.fn(async (id: string) => {
      if (fail.getUserById) return { data: { user: null }, error: { message: 'lookup failed' } };
      const u = authUsers.get(id);
      return u ? { data: { user: u }, error: null } : { data: { user: null }, error: { message: 'not found' } };
    }),
    deleteUser: vi.fn(async (id: string) => {
      counters.deleteUser++;
      if (fail.deleteUser) return { data: null, error: { message: 'delete failed' } };
      authUsers.delete(id);
      db.profiles = db.profiles.filter((p) => p.id !== id);
      return { data: {}, error: null };
    }),
    updateUserById: vi.fn(async (id: string, attrs: any) => {
      counters.rotate++;
      order.push('rotate');
      rotatedPasswords.push(attrs.password);
      if (fail.rotate) return { data: { user: null }, error: { message: `password rejected: ${attrs.password}` } };
      const u = authUsers.get(id);
      if (u) u.password = attrs.password;
      return { data: { user: { id } }, error: null };
    }),
    generateLink: vi.fn(async (a: any) => {
      counters.generateLink++;
      order.push('link');
      if (fail.generateLink) return { data: null, error: { message: 'link failed' } };
      return {
        data: {
          properties: { hashed_token: `hash-${++linkSeq}`, action_link: 'https://x.supabase.co/ACTION-LINK-SECRET', email_otp: 'EMAIL-OTP-SECRET', verification_type: a.type },
          user: { id: 'x' },
        },
        error: null,
      };
    }),
  },
};

function install() {
  nextId = 100;
  linkSeq = 0;
  counters = { createUser: 0, generateLink: 0, deleteUser: 0, add: 0, reissue: 0, revoke: 0, rotate: 0 };
  fail = {};
  order = [];
  rotatedPasswords = [];
  logged = [];
  authUsers = new Map();
  tokens = {};
  db = {
    sellers: [
      { id: SELLER, status: 'ACTIVE' },
      { id: OTHER_SELLER, status: 'ACTIVE' },
      { id: 'sel-susp', status: 'SUSPENDED' },
      { id: 'sel-ess', status: 'ACTIVE', is_first_party: true },
    ],
    profiles: [
      { id: 'admin-1', full_name: 'Admin', email: 'admin@ess.test' },
      { id: 'staff-p', full_name: 'Staffer', email: 'staffer@pys.test' },
      { id: 'cust-p', full_name: 'Customer', email: 'customer@mail.test' },
      { id: 'owner-p', full_name: 'Asha Owner', email: 'asha@seller.test' },
      { id: 'other-p', full_name: 'Other Person', email: 'other@seller.test' },
    ],
    staff: [{ id: 'st-1', profile_id: 'staff-p', role: 'TECHNICIAN', is_active: true }],
    app_role_grants: [],
    seller_users: [
      { id: 'su-owner', profile_id: 'owner-p', seller_id: SELLER, role: 'OWNER', granted_at: '2026-12-10T00:00:00Z', revoked_at: null, must_change_password: false, access_expires_at: null },
      { id: 'su-other', profile_id: 'other-p', seller_id: OTHER_SELLER, role: 'OWNER', granted_at: '2026-12-10T00:00:00Z', revoked_at: null, must_change_password: false, access_expires_at: null },
    ],
    activity_logs: [],
  };
  authUsers.set('cust-p', { id: 'cust-p', email: 'customer@mail.test', app_metadata: { provider: 'email' } });
  authUsers.set('staff-p', { id: 'staff-p', email: 'staffer@pys.test', app_metadata: { provider: 'email' } });
  authUsers.set('owner-p', { id: 'owner-p', email: 'asha@seller.test', app_metadata: { created_for: 'SELLER_INVITE' } });
  vi.mocked(getSupabaseClient).mockReturnValue({ from: (t: string) => query(t), rpc: async (fn: string, a: any) => rpc(fn, a), auth } as any);
}

const INPUT = { email: 'new@seller.test', fullName: 'New Person', role: 'MEMBER' as const };
const link = (n: number) => `${SITE}/seller/welcome?token_hash=hash-${n}&type=recovery`;
const members = (sellerId = SELLER) => db.seller_users.filter((u) => u.seller_id === sellerId && active(u));

async function rejection(p: Promise<unknown>): Promise<any> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error('expected a rejection');
}

/** No secret string anywhere a person or a log reader could see it. */
function expectNoSecrets(thrown: unknown[] = []) {
  const everything = JSON.stringify({
    logs: logged,
    activity: db.activity_logs.map((r) => r.details),
    thrown: thrown.map((e: any) => ({ message: e?.message, code: e?.code, details: e?.details })),
  });
  for (const s of [...SECRETS, ...rotatedPasswords]) expect(everything).not.toContain(s);
}

beforeEach(() => {
  install();
  (env as any).ESS_SITE_URL = SITE;
  for (const m of ['log', 'warn', 'error', 'info', 'debug'] as const) vi.spyOn(console, m).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(' ')));
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-17T10:00:00.000Z'));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete (env as any).ESS_SITE_URL;
  integrationService.clearCache();
});

describe('invite', () => {
  it('creates the account without a password, adds the member, makes a 24 hour link', async () => {
    const out = await sellerUsersService.invite(SELLER, INPUT, ADMIN);

    expect(auth.admin.createUser).toHaveBeenCalledTimes(1);
    const arg = auth.admin.createUser.mock.calls[0][0] as any;
    expect(arg.email).toBe('new@seller.test');
    expect(arg.email_confirm).toBe(true);
    expect(arg).not.toHaveProperty('password');
    expect(arg.app_metadata).toEqual({ created_for: 'SELLER_INVITE' });
    expect(auth.admin.generateLink).toHaveBeenCalledWith({ type: 'recovery', email: 'new@seller.test' });
    expect(out.setPasswordLink).toBe(link(1));
    expect(out.expiresAt).toBe('2026-12-18T10:00:00.000Z');
    expect(out.user).toMatchObject({ email: 'new@seller.test', name: 'New Person', role: 'MEMBER', mustChangePassword: true, state: 'INVITED', accessExpiresAt: '2026-12-18T10:00:00.000Z' });
    expect(members()).toHaveLength(2);
    expect(db.profiles.find((p) => p.email === 'new@seller.test')).toMatchObject({ full_name: 'New Person' });
    expect(db.activity_logs).toHaveLength(1);
    expect(db.activity_logs[0]).toMatchObject({ action: 'SELLER_USER_INVITED', entity_type: 'SELLER_USER', actor_profile_id: 'admin-1', seller_id: SELLER, actor_kind: 'ESS_STAFF', details: { role: 'MEMBER', email: 'new@seller.test' } });
    expectNoSecrets();
  });

  it('a PYS Admin is recorded as PYS_STAFF', async () => {
    await sellerUsersService.invite(SELLER, INPUT, { ...ADMIN, isPysAdmin: true });
    expect(db.activity_logs[0].actor_kind).toBe('PYS_STAFF');
  });

  it('sets nothing up and creates no account when ESS_SITE_URL is missing', async () => {
    delete (env as any).ESS_SITE_URL;
    const e = await rejection(sellerUsersService.invite(SELLER, INPUT, ADMIN));
    expect(e.statusCode).toBe(500);
    expect(e.message).toBe('ESS_SITE_URL is not set.');
    expect(counters.createUser).toBe(0);
    expect(counters.add).toBe(0);
  });

  it.each([
    ['SELLER_NOT_ACTIVE', 'Only an active seller can have users.'],
    ['SELLER_USER_LIMIT', 'This seller already has 3 users.'],
    ['PERSON_IS_STAFF', 'This email belongs to PYS or ESS staff and cannot be a seller user.'],
    ['PERSON_HAS_ESS_ROLE', 'This email belongs to PYS or ESS staff and cannot be a seller user.'],
  ])('add_seller_user refusing %s answers 409 and cleans up the new account', async (code, text) => {
    fail.add = code;
    const e = await rejection(sellerUsersService.invite(SELLER, INPUT, ADMIN));
    expect(e.statusCode).toBe(409);
    expect(e.message).toBe(text);
    expect(counters.deleteUser).toBe(1);
    expect(authUsers.size).toBe(3);
    expectNoSecrets([e]);
  });

  it('add_seller_user refusing PERSON_IS_SELLER_USER answers 409 and does NOT remove the account (another press made it a member)', async () => {
    fail.add = 'PERSON_IS_SELLER_USER';
    const e = await rejection(sellerUsersService.invite(SELLER, INPUT, ADMIN));
    expect(e).toMatchObject({ statusCode: 409, message: 'This person is already a user of a seller.' });
    expect(counters.deleteUser).toBe(0);
    expect(logged.some((l) => l.includes('SELLER_INVITE_CLEANUP_PENDING'))).toBe(false);
    expectNoSecrets([e]);
  });

  it('I-1: the delivery order is rotate (a random password), then link, then stamp', async () => {
    const out = await sellerUsersService.invite(SELLER, INPUT, ADMIN);
    expect(order).toEqual(['rotate', 'link', 'stamp']);
    expect(auth.admin.updateUserById).toHaveBeenCalledWith(out.user.profileId, { password: expect.any(String) });
    expect(rotatedPasswords[0]).toMatch(/^[A-Za-z0-9_-]{43}$/); // 32 random bytes, base64url
    expect(JSON.stringify(out)).not.toContain(rotatedPasswords[0]);
    expectNoSecrets();
  });

  describe('two presses for a new email at the same moment (T3-1)', () => {
    it('createUser says the email exists (code email_exists) because the other press just made it: the profile is read again and the pending member is finished', async () => {
      auth.admin.createUser.mockImplementationOnce(async (a: any) => {
        counters.createUser++;
        // The other press got there first: account, profile and pending membership exist now.
        authUsers.set('auth-other', { id: 'auth-other', email: a.email, app_metadata: { created_for: 'SELLER_INVITE' } });
        db.profiles.push({ id: 'auth-other', email: a.email, full_name: 'New Person' });
        db.seller_users.push({ id: 'su-other-press', profile_id: 'auth-other', seller_id: SELLER, role: 'MEMBER', granted_at: 'g', revoked_at: null, must_change_password: true, access_expires_at: null });
        return { data: { user: null }, error: { code: 'email_exists', message: 'Conflict' } } as any;
      });
      const out = await sellerUsersService.invite(SELLER, INPUT, ADMIN);
      expect(out.user.id).toBe('su-other-press');
      expect(counters.add).toBe(0);
      expect(counters.deleteUser).toBe(0);
      expect(db.seller_users.filter((u) => u.profile_id === 'auth-other')).toHaveLength(1);
      expect(out.setPasswordLink).toBe(link(1));
    });

    it('the other press made the account but has not added it yet: this press adds it, once', async () => {
      auth.admin.createUser.mockImplementationOnce(async (a: any) => {
        counters.createUser++;
        authUsers.set('auth-other', { id: 'auth-other', email: a.email, app_metadata: { created_for: 'SELLER_INVITE' } });
        db.profiles.push({ id: 'auth-other', email: a.email, full_name: 'New Person' });
        return { data: { user: null }, error: { code: 'email_exists', message: 'A user with this email address has already been registered' } } as any;
      });
      const out = await sellerUsersService.invite(SELLER, INPUT, ADMIN);
      expect(out.user.profileId).toBe('auth-other');
      expect(counters.add).toBe(1);
      expect(members()).toHaveLength(2);
    });

    it('email_exists is recognised by its code even when the text says nothing (no profile: another kind of account)', async () => {
      auth.admin.createUser.mockResolvedValueOnce({ data: { user: null }, error: { code: 'email_exists', message: 'Conflict' } } as any);
      const e = await rejection(sellerUsersService.invite(SELLER, INPUT, ADMIN));
      expect(e).toMatchObject({ statusCode: 409, message: 'This email already has an account; ask PYS Admin.' });
      expect(counters.add).toBe(0);
    });
  });

  describe('R2.2 first-party seller', () => {
    const FIRST_PARTY = { statusCode: 409, code: 'SELLER_IS_FIRST_PARTY', message: "ESS's own seller cannot have seller users." };

    it('invite onto the first-party seller -> 409 SELLER_IS_FIRST_PARTY before any account is made', async () => {
      const e = await rejection(sellerUsersService.invite('sel-ess', INPUT, ADMIN));
      expect(e).toMatchObject(FIRST_PARTY);
      expect(counters).toMatchObject({ createUser: 0, add: 0, generateLink: 0, rotate: 0 });
      expect(members('sel-ess')).toHaveLength(0);
      expect(db.activity_logs).toHaveLength(0);
    });

    it('also for an existing account (no lookup, no add)', async () => {
      const e = await rejection(sellerUsersService.invite('sel-ess', { ...INPUT, email: 'customer@mail.test' }, ADMIN));
      expect(e).toMatchObject(FIRST_PARTY);
      expect(counters.add).toBe(0);
      expect(auth.admin.getUserById).not.toHaveBeenCalled();
    });

    it('the database code SELLER_IS_FIRST_PARTY from add_seller_user is mapped to the same 409, and the new account is removed', async () => {
      fail.add = 'SELLER_IS_FIRST_PARTY';
      const e = await rejection(sellerUsersService.invite(SELLER, INPUT, ADMIN));
      expect(e).toMatchObject(FIRST_PARTY);
      expect(counters.deleteUser).toBe(1);
      expect(authUsers.size).toBe(3);
      expectNoSecrets([e]);
    });
  });

  it('refuses a seller that is not ACTIVE before creating any account', async () => {
    const e = await rejection(sellerUsersService.invite('sel-susp', INPUT, ADMIN));
    expect(e).toMatchObject({ statusCode: 409, message: 'Only an active seller can have users.' });
    expect(counters.createUser).toBe(0);
  });

  it('an unknown seller is a 404 and creates nothing', async () => {
    const e = await rejection(sellerUsersService.invite('nope', INPUT, ADMIN));
    expect(e.statusCode).toBe(404);
    expect(counters.createUser).toBe(0);
  });

  it('a 4th user is refused by the database function (limit 3)', async () => {
    db.seller_users.push(
      { id: 'a', profile_id: 'p-a', seller_id: SELLER, role: 'MEMBER', revoked_at: null },
      { id: 'b', profile_id: 'p-b', seller_id: SELLER, role: 'MEMBER', revoked_at: null },
    );
    const e = await rejection(sellerUsersService.invite(SELLER, INPUT, ADMIN));
    expect(e).toMatchObject({ statusCode: 409, message: 'This seller already has 3 users.' });
    expect(authUsers.has('auth-101')).toBe(false);
  });

  it('Review focus 5: a staff email is refused with the staff reason, and nothing is created or changed', async () => {
    const e = await rejection(sellerUsersService.invite(SELLER, { ...INPUT, email: 'Staffer@PYS.test' }, ADMIN));
    expect(e).toMatchObject({ statusCode: 409, message: 'This email belongs to PYS or ESS staff and cannot be a seller user.' });
    expect(counters.createUser).toBe(0);
    expect(counters.add).toBe(0);
    expect(counters.generateLink).toBe(0);
    expect(members()).toHaveLength(1);
  });

  it('an email with an ESS role is refused with the staff reason', async () => {
    db.app_role_grants.push({ id: 'g1', profile_id: 'cust-p', role: 'ESS_STAFF', revoked_at: null });
    const e = await rejection(sellerUsersService.invite(SELLER, { ...INPUT, email: 'customer@mail.test' }, ADMIN));
    expect(e.message).toBe('This email belongs to PYS or ESS staff and cannot be a seller user.');
    expect(counters.add).toBe(0);
  });

  it('an email that already has another kind of account is refused', async () => {
    const e = await rejection(sellerUsersService.invite(SELLER, { ...INPUT, email: 'customer@mail.test' }, ADMIN));
    expect(e).toMatchObject({ statusCode: 409, message: 'This email already has an account; ask PYS Admin.' });
    expect(counters.createUser).toBe(0);
    expect(counters.add).toBe(0);
  });

  it('an auth account without a profile (createUser says it exists) is refused the same way', async () => {
    authUsers.set('ghost', { id: 'ghost', email: 'new@seller.test', app_metadata: {} });
    const e = await rejection(sellerUsersService.invite(SELLER, INPUT, ADMIN));
    expect(e).toMatchObject({ statusCode: 409, message: 'This email already has an account; ask PYS Admin.' });
    expect(counters.add).toBe(0);
  });

  it('a failed account lookup is a 500 with the AUTH_USER stage and no email in the log', async () => {
    fail.getUserById = true;
    const e = await rejection(sellerUsersService.invite(OTHER_SELLER, { ...INPUT, email: 'customer@mail.test' }, ADMIN));
    expect(e.statusCode).toBe(500);
    expect(e.message).not.toContain('customer@mail.test');
    const entry = logged.map((l) => JSON.parse(l)).find((l) => l.stage);
    expect(entry).toMatchObject({ stage: 'AUTH_USER', sellerId: OTHER_SELLER });
  });

  it('a profile that cannot be saved removes the account it just created', async () => {
    fail.profileUpsert = true;
    const e = await rejection(sellerUsersService.invite(SELLER, INPUT, ADMIN));
    expect(e.statusCode).toBe(500);
    expect(counters.deleteUser).toBe(1);
    expect(counters.add).toBe(0);
    expect(authUsers.size).toBe(3);
  });

  it('createUser failing is a 500 and nothing else runs', async () => {
    fail.createUser = true;
    const e = await rejection(sellerUsersService.invite(SELLER, INPUT, ADMIN));
    expect(e.statusCode).toBe(500);
    expect(counters.add).toBe(0);
    expectNoSecrets([e]);
  });

  describe('failure at the membership step (B)', () => {
    it('deletes the account this call created; nothing stays behind', async () => {
      fail.add = 'SELLER_USER_LIMIT';
      await rejection(sellerUsersService.invite(SELLER, INPUT, ADMIN));
      expect(auth.admin.deleteUser).toHaveBeenCalledWith('auth-101');
      expect([...authUsers.keys()].some((k) => k === 'auth-101')).toBe(false);
      expect(db.profiles.some((p) => p.email === 'new@seller.test')).toBe(false);
      expect(members()).toHaveLength(1);
    });

    it('if the delete fails, logs SELLER_INVITE_CLEANUP_PENDING with the id only, and the retry reuses the same account', async () => {
      fail.add = 'SELLER_USER_LIMIT';
      fail.deleteUser = true;
      await rejection(sellerUsersService.invite(SELLER, INPUT, ADMIN));
      const entry = logged.map((l) => JSON.parse(l)).find((l) => l.message === 'SELLER_INVITE_CLEANUP_PENDING');
      expect(entry).toBeDefined();
      expect(entry.userId).toBe('auth-101');
      expect(JSON.stringify(entry)).not.toContain('new@seller.test');

      fail.add = undefined;
      fail.deleteUser = false;
      const out = await sellerUsersService.invite(SELLER, INPUT, ADMIN);
      expect(counters.createUser).toBe(1);
      expect(out.user.profileId).toBe('auth-101');
      expect(members()).toHaveLength(2);
      expectNoSecrets();
    });
  });

  describe('failure at the link step (C) and double presses', () => {
    it('answers 500 "Invitation not finished. Press Reissue access." and the user shows as not delivered', async () => {
      fail.generateLink = true;
      const e = await rejection(sellerUsersService.invite(SELLER, INPUT, ADMIN));
      expect(e).toMatchObject({ statusCode: 500, message: 'Invitation not finished. Press Reissue access.' });
      const row = db.seller_users.find((u) => u.profile_id === 'auth-101')!;
      expect(row.access_expires_at ?? null).toBeNull();
      const list = await sellerUsersService.list(SELLER);
      expect(list.find((u) => u.profileId === 'auth-101')!.state).toBe('NOT_DELIVERED');
      const entry = logged.map((l) => JSON.parse(l)).find((l) => l.stage);
      expect(entry).toEqual(expect.objectContaining({ stage: 'LINK', sellerId: SELLER, profileId: 'auth-101' }));
      expect(Object.keys(entry).sort()).toEqual(['level', 'message', 'profileId', 'sellerId', 'stage', 'timestamp']);
      expectNoSecrets([e]);
    });

    it('a failure to stamp the first-access window is also "not finished"', async () => {
      fail.reissue = 'INVALID_EXPIRY';
      const e = await rejection(sellerUsersService.invite(SELLER, INPUT, ADMIN));
      expect(e.message).toBe('Invitation not finished. Press Reissue access.');
      expectNoSecrets([e]);
    });

    it('Review focus 3: a retry does not add the member again; it only reissues and makes a link', async () => {
      fail.generateLink = true;
      await rejection(sellerUsersService.invite(SELLER, INPUT, ADMIN));
      fail.generateLink = false;
      const addsBefore = counters.add;
      const out = await sellerUsersService.invite(SELLER, INPUT, ADMIN);

      expect(counters.add).toBe(addsBefore);
      expect(counters.createUser).toBe(1);
      expect(counters.reissue).toBe(1);
      expect(out.setPasswordLink).toMatch(/^https:\/\/ess\.example\.test\/seller\/welcome\?token_hash=hash-\d+&type=recovery$/);
      expect(out.user.state).toBe('INVITED');
      expect(authUsers.size).toBe(4);
      expect(db.seller_users.filter((u) => u.profile_id === 'auth-101')).toHaveLength(1);
      expect(members()).toHaveLength(2);
    });

    it('Review focus 3: pressing Invite twice gives one account, one membership and a working second link', async () => {
      const first = await sellerUsersService.invite(SELLER, INPUT, ADMIN);
      const second = await sellerUsersService.invite(SELLER, { ...INPUT, email: ' NEW@seller.test ' }, ADMIN);
      expect(counters.createUser).toBe(1);
      expect(counters.add).toBe(1);
      expect(db.seller_users.filter((u) => u.profile_id === first.user.profileId)).toHaveLength(1);
      expect(second.user.id).toBe(first.user.id);
      expect(second.setPasswordLink).not.toBe(first.setPasswordLink);
      expect(second.setPasswordLink).toBe(link(2));
      expect(second.user.state).toBe('INVITED');
    });

    it('does not reissue a member who has already set a password: that is a refusal', async () => {
      const e = await rejection(sellerUsersService.invite(SELLER, { ...INPUT, email: 'asha@seller.test' }, ADMIN));
      expect(e).toMatchObject({ statusCode: 409, message: 'This person is already a user of a seller.' });
      expect(counters.reissue).toBe(0);
      expect(counters.generateLink).toBe(0);
    });

    it('a person who belongs to another seller is refused', async () => {
      authUsers.set('other-p', { id: 'other-p', email: 'other@seller.test', app_metadata: { created_for: 'SELLER_INVITE' } });
      const e = await rejection(sellerUsersService.invite(SELLER, { ...INPUT, email: 'other@seller.test' }, ADMIN));
      expect(e).toMatchObject({ statusCode: 409, message: 'This person is already a user of a seller.' });
      expect(counters.generateLink).toBe(0);
    });
  });

  it('a malformed generateLink answer (no hashed_token) is "not finished" and the answer is not logged', async () => {
    auth.admin.generateLink.mockResolvedValueOnce({ data: { properties: { action_link: 'https://x/ACTION-LINK-SECRET' } }, error: null } as any);
    const e = await rejection(sellerUsersService.invite(SELLER, INPUT, ADMIN));
    expect(e.message).toBe('Invitation not finished. Press Reissue access.');
    expectNoSecrets([e]);
  });
});

describe('reissue', () => {
  const addPending = async () => {
    const out = await sellerUsersService.invite(SELLER, INPUT, ADMIN);
    return out.user;
  };

  it('calls reissue_seller_access and returns a new 24 hour link', async () => {
    const u = await addPending();
    vi.setSystemTime(new Date('2026-12-17T12:00:00.000Z'));
    const out = await sellerUsersService.reissue(SELLER, u.id, ADMIN);
    expect(counters.reissue).toBe(2);
    expect(out.setPasswordLink).toBe(link(2));
    expect(out.expiresAt).toBe('2026-12-18T12:00:00.000Z');
    expect(out.user.state).toBe('INVITED');
    const log = db.activity_logs.find((r) => r.action === 'SELLER_ACCESS_REISSUED')!;
    expect(log).toMatchObject({ entity_id: u.id, seller_id: SELLER, details: { expiresAt: '2026-12-18T12:00:00.000Z' } });
    expectNoSecrets();
  });

  it('I-1: rotates the password before the link and the stamp, so the old password stops working', async () => {
    authUsers.get('owner-p')!.password = 'the-old-password-1';
    const out = await sellerUsersService.reissue(SELLER, 'su-owner', ADMIN);
    expect(order).toEqual(['rotate', 'link', 'stamp']);
    expect(auth.admin.updateUserById).toHaveBeenCalledWith('owner-p', { password: expect.any(String) });
    expect(authUsers.get('owner-p')!.password).not.toBe('the-old-password-1');
    expect(JSON.stringify(out)).not.toContain(rotatedPasswords[0]);
    expectNoSecrets();
  });

  it('I-1: a failed rotation changes nothing: no link, no stamp, the fixed text, no secret', async () => {
    fail.rotate = true;
    const e = await rejection(sellerUsersService.reissue(SELLER, 'su-owner', ADMIN));
    expect(e).toMatchObject({ statusCode: 500, message: 'Could not make the link. Try Reissue access again.' });
    expect(counters.generateLink).toBe(0);
    expect(counters.reissue).toBe(0);
    expect(db.seller_users.find((u) => u.id === 'su-owner')).toMatchObject({ must_change_password: false, access_expires_at: null });
    expect(db.activity_logs).toHaveLength(0);
    const entry = logged.map((l) => JSON.parse(l)).find((l) => l.stage);
    expect(entry).toMatchObject({ stage: 'PASSWORD', sellerId: SELLER, profileId: 'owner-p' });
    expectNoSecrets([e]);
  });

  it('I-1: a failed rotation on invite is "not finished" and nothing else runs', async () => {
    fail.rotate = true;
    const e = await rejection(sellerUsersService.invite(SELLER, INPUT, ADMIN));
    expect(e.message).toBe('Invitation not finished. Press Reissue access.');
    expect(counters.generateLink).toBe(0);
    expect(counters.reissue).toBe(0);
    expectNoSecrets([e]);
  });

  it('works for a member who has a password too (they set a new one)', async () => {
    const out = await sellerUsersService.reissue(SELLER, 'su-owner', ADMIN);
    expect(out.user.mustChangePassword).toBe(true);
  });

  it('a revoked user is 404 and no link is made', async () => {
    const u = await addPending();
    await sellerUsersService.revoke(SELLER, u.id, ADMIN);
    const links = counters.generateLink;
    const e = await rejection(sellerUsersService.reissue(SELLER, u.id, ADMIN));
    expect(e.statusCode).toBe(404);
    expect(counters.generateLink).toBe(links);
  });

  it('the user of another seller is 404 and nothing happens', async () => {
    const e = await rejection(sellerUsersService.reissue(SELLER, 'su-other', ADMIN));
    expect(e.statusCode).toBe(404);
    expect(counters.reissue).toBe(0);
    expect(counters.generateLink).toBe(0);
  });

  it('a link that cannot be made is a 500 without secrets, and the old sessions are not touched', async () => {
    fail.generateLink = true;
    const e = await rejection(sellerUsersService.reissue(SELLER, 'su-owner', ADMIN));
    expect(e.statusCode).toBe(500);
    expect(e.message).toBe('Could not make the link. Try Reissue access again.');
    expect(counters.reissue).toBe(0);
    expectNoSecrets([e]);
  });

  it('revoked at the same moment (NOT_ACTIVE from the database) is 404', async () => {
    fail.reissue = 'NOT_ACTIVE';
    expect((await rejection(sellerUsersService.reissue(SELLER, 'su-owner', ADMIN))).statusCode).toBe(404);
  });

  it('an unexpected database code is a generic 500', async () => {
    fail.reissue = 'WEIRD';
    const e = await rejection(sellerUsersService.reissue(SELLER, 'su-owner', ADMIN));
    expect(e.statusCode).toBe(500);
    expect(e.message).not.toContain('WEIRD');
    expectNoSecrets([e]);
  });
});

describe('revoke', () => {
  it('calls revoke_seller_user and answers the REVOKED user', async () => {
    const out = await sellerUsersService.revoke(SELLER, 'su-owner', ADMIN);
    expect(counters.revoke).toBe(1);
    expect(out).toMatchObject({ id: 'su-owner', state: 'REVOKED' });
    expect(out.revokedAt).toBeTruthy();
    expect(db.activity_logs[0]).toMatchObject({ action: 'SELLER_USER_REVOKED', entity_id: 'su-owner', seller_id: SELLER, details: {} });
  });

  it('a failed profile read after a successful revoke still answers the REVOKED user (without name and email)', async () => {
    fail.profileSelect = true;
    const out = await sellerUsersService.revoke(SELLER, 'su-owner', ADMIN);
    expect(out).toMatchObject({ id: 'su-owner', state: 'REVOKED', name: null, email: null });
    expect(db.activity_logs[0]).toMatchObject({ action: 'SELLER_USER_REVOKED' });
  });

  it('a second revoke is 404', async () => {
    await sellerUsersService.revoke(SELLER, 'su-owner', ADMIN);
    const e = await rejection(sellerUsersService.revoke(SELLER, 'su-owner', ADMIN));
    expect(e.statusCode).toBe(404);
  });

  it('a user of another seller is 404 and untouched', async () => {
    const e = await rejection(sellerUsersService.revoke(SELLER, 'su-other', ADMIN));
    expect(e.statusCode).toBe(404);
    expect(counters.revoke).toBe(0);
    expect(db.seller_users.find((u) => u.id === 'su-other')!.revoked_at).toBeNull();
  });

  it('the database saying NOT_ACTIVE (a race) is also 404', async () => {
    fail.revoke = 'NOT_ACTIVE';
    expect((await rejection(sellerUsersService.revoke(SELLER, 'su-owner', ADMIN))).statusCode).toBe(404);
  });

  it('UNKNOWN_ACTOR and other codes are a generic 500', async () => {
    fail.revoke = 'UNKNOWN_ACTOR';
    const e = await rejection(sellerUsersService.revoke(SELLER, 'su-owner', ADMIN));
    expect(e.statusCode).toBe(500);
    expect(e.message).not.toContain('UNKNOWN_ACTOR');
  });
});

describe('list', () => {
  it('shows each user of the seller with name, email and a state', async () => {
    const now = Date.now();
    db.profiles.push({ id: 'p-new', full_name: 'Fresh', email: 'fresh@seller.test' }, { id: 'p-nd', full_name: 'Not Sent', email: 'nd@seller.test' }, { id: 'p-ex', full_name: 'Late', email: 'late@seller.test' }, { id: 'p-rv', full_name: 'Gone', email: 'gone@seller.test' });
    db.seller_users.push(
      { id: 'su-inv', profile_id: 'p-new', seller_id: SELLER, role: 'MEMBER', granted_at: 'g', revoked_at: null, must_change_password: true, access_expires_at: new Date(now + 3600_000).toISOString() },
      { id: 'su-nd', profile_id: 'p-nd', seller_id: SELLER, role: 'MEMBER', granted_at: 'g', revoked_at: null, must_change_password: true, access_expires_at: null },
      { id: 'su-ex', profile_id: 'p-ex', seller_id: SELLER, role: 'MEMBER', granted_at: 'g', revoked_at: null, must_change_password: true, access_expires_at: new Date(now - 3600_000).toISOString() },
      { id: 'su-rv', profile_id: 'p-rv', seller_id: SELLER, role: 'MEMBER', granted_at: 'g', revoked_at: '2026-12-01T00:00:00Z', must_change_password: false, access_expires_at: null },
    );
    const list = await sellerUsersService.list(SELLER);
    const state = (id: string) => list.find((u) => u.id === id)!.state;
    expect(state('su-owner')).toBe('ACTIVE');
    expect(state('su-inv')).toBe('INVITED');
    expect(state('su-nd')).toBe('NOT_DELIVERED');
    expect(state('su-ex')).toBe('EXPIRED');
    expect(state('su-rv')).toBe('REVOKED');
    expect(list.find((u) => u.id === 'su-other')).toBeUndefined();
    expect(list.find((u) => u.id === 'su-owner')).toEqual({
      id: 'su-owner', profileId: 'owner-p', name: 'Asha Owner', email: 'asha@seller.test', role: 'OWNER', grantedAt: '2026-12-10T00:00:00Z',
      revokedAt: null, mustChangePassword: false, accessExpiresAt: null, state: 'ACTIVE',
    });
  });

  it('an unknown seller is 404', async () => {
    expect((await rejection(sellerUsersService.list('nope'))).statusCode).toBe(404);
  });
});

/* ---------------------------------------------------------------- routes */
describe('ESS Admin routes', () => {
  const KEY_ID = 'essweb_00aa11bb22cc';
  const SECRET = 'seller-users-secret-0123456789abcdef';
  const SELLER_UUID = '11111111-1111-4111-8111-111111111111';
  const OTHER_UUID = '22222222-2222-4222-8222-222222222222';
  const USER_UUID = '33333333-3333-4333-8333-333333333333';
  const OTHER_USER_UUID = '44444444-4444-4444-8444-444444444444';

  beforeEach(() => {
    vi.useRealTimers();
    install();
    db.sellers = [{ id: SELLER_UUID, status: 'ACTIVE' }, { id: OTHER_UUID, status: 'ACTIVE' }];
    db.seller_users = [
      { id: USER_UUID, profile_id: 'owner-p', seller_id: SELLER_UUID, role: 'OWNER', granted_at: 'g', revoked_at: null, must_change_password: false, access_expires_at: null },
      { id: OTHER_USER_UUID, profile_id: 'other-p', seller_id: OTHER_UUID, role: 'OWNER', granted_at: 'g', revoked_at: null, must_change_password: false, access_expires_at: null },
    ];
    db.profiles.push({ id: 'ess-staff', full_name: 'Shop Staff', email: 'shop@ess.test' });
    db.staff = [{ id: 'st-0', profile_id: 'admin-1', role: 'ADMIN', is_active: true }];
    db.app_role_grants = [{ id: 'g1', profile_id: 'ess-staff', role: 'ESS_STAFF', revoked_at: null }];
    db.integration_client_keys = [
      { id: 'key-row-1', key_id: KEY_ID, secret_ciphertext: sealSecret(SECRET), status: 'ACTIVE', expires_at: null, integration_clients: { id: 'client-1', client_code: 'ESS_WEB', scopes: ['admin:access'], is_active: true } },
    ];
    db.integration_request_nonces = [];
    tokens = { 'admin-token': 'admin-1', 'staff-token': 'ess-staff' };
    integrationService.clearCache();
  });

  function call(method: string, path: string, opts: { token?: string; body?: unknown } = { token: 'admin-token' }) {
    const url = `/api/v1/ess/admin/sellers${path}`;
    const raw = opts.body === undefined ? '' : JSON.stringify(opts.body);
    let r = (request(app) as any)[method.toLowerCase()](url).set(signRequest({ keyId: KEY_ID, secret: SECRET, method, pathWithQuery: url, body: raw }));
    if (opts.token) r = r.set('X-PYS-Actor-Token', opts.token);
    if (opts.body !== undefined) r = r.set('Content-Type', 'application/json').send(raw);
    return r;
  }

  it('GET lists users, no-store', async () => {
    const res = await call('GET', `/${SELLER_UUID}/users`);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.data.users).toHaveLength(1);
    expect(res.body.data.users[0].email).toBe('asha@seller.test');
  });

  it('POST invites: 201, the link only in this answer, no-store', async () => {
    const res = await call('POST', `/${SELLER_UUID}/users`, { token: 'admin-token', body: INPUT });
    expect(res.status).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.data.setPasswordLink).toBe(link(1));
    expect(res.body.data.user.email).toBe('new@seller.test');
    expectNoSecrets();
  });

  it('a failed invite answers the fixed text and no secret', async () => {
    fail.generateLink = true;
    const res = await call('POST', `/${SELLER_UUID}/users`, { token: 'admin-token', body: INPUT });
    expect(res.status).toBe(500);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(JSON.stringify(res.body)).toContain('Invitation not finished. Press Reissue access.');
    expect(JSON.stringify(res.body)).not.toContain('hash-');
    expectNoSecrets();
  });

  it('POST rejects unknown or missing fields and a bad role with 422 (a body sellerId changes nothing)', async () => {
    for (const body of [{ ...INPUT, sellerId: OTHER_UUID }, { ...INPUT, role: 'ADMIN' }, { email: 'x@y.test', role: 'MEMBER' }, { ...INPUT, email: 'not-an-email' }]) {
      const res = await call('POST', `/${SELLER_UUID}/users`, { token: 'admin-token', body });
      expect(res.status).toBe(422);
    }
    expect(counters.createUser).toBe(0);
  });

  it('reissue: 200 with a new link; a user of another seller is 404', async () => {
    const ok = await call('POST', `/${SELLER_UUID}/users/${USER_UUID}/reissue`);
    expect(ok.status).toBe(200);
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(ok.body.data.setPasswordLink).toBe(link(1));
    const other = await call('POST', `/${SELLER_UUID}/users/${OTHER_USER_UUID}/reissue`);
    expect(other.status).toBe(404);
  });

  it('DELETE revokes; a second DELETE and another seller\'s user are 404', async () => {
    const ok = await call('DELETE', `/${SELLER_UUID}/users/${USER_UUID}`);
    expect(ok.status).toBe(200);
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(ok.body.data.user.state).toBe('REVOKED');
    expect((await call('DELETE', `/${SELLER_UUID}/users/${USER_UUID}`)).status).toBe(404);
    expect((await call('DELETE', `/${SELLER_UUID}/users/${OTHER_USER_UUID}`)).status).toBe(404);
  });

  it('POST onto the first-party seller -> 409 SELLER_IS_FIRST_PARTY, no-store, nothing created', async () => {
    const FP_UUID = '55555555-5555-4555-8555-555555555555';
    db.sellers.push({ id: FP_UUID, status: 'ACTIVE', is_first_party: true });
    const res = await call('POST', `/${FP_UUID}/users`, { token: 'admin-token', body: INPUT });
    expect(res.status).toBe(409);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.error).toMatchObject({ code: 'SELLER_IS_FIRST_PARTY', message: "ESS's own seller cannot have seller users." });
    expect(counters.createUser).toBe(0);
  });

  it('ESS Staff (not Admin) is refused on all four routes', async () => {
    const t = { token: 'staff-token' };
    expect((await call('GET', `/${SELLER_UUID}/users`, t)).status).toBe(403);
    expect((await call('POST', `/${SELLER_UUID}/users`, { ...t, body: INPUT })).status).toBe(403);
    expect((await call('POST', `/${SELLER_UUID}/users/${USER_UUID}/reissue`, t)).status).toBe(403);
    expect((await call('DELETE', `/${SELLER_UUID}/users/${USER_UUID}`, t)).status).toBe(403);
  });
});
