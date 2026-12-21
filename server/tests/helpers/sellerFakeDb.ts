import { vi } from 'vitest';
import { getSupabaseClient } from '../../src/lib/supabase.js';
import { sealSecret } from '../../src/utils/secretBox.js';
import { signRequest } from '../../src/utils/integrationSignature.js';

export const KEY_ID = 'essweb_00aa11bb22cc';
export const SECRET = 'seller-test-secret-0123456789abcdef';
export type Row = Record<string, any>;

/** A token with a session_id claim, shaped like a Supabase access token (the signature is not checked here: getUser is mocked). */
export function fakeJwt(claims: Record<string, unknown>): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(claims)}.sig`;
}

export const TOKENS = {
  owner: fakeJwt({ sub: 'u-owner', session_id: 'sess-owner', iat: 1 }),
  fresh: fakeJwt({ sub: 'u-fresh', session_id: 'sess-fresh', iat: 1 }),
  suspended: fakeJwt({ sub: 'u-susp', session_id: 'sess-susp', iat: 1 }),
  noSession: fakeJwt({ sub: 'u-owner' }),
  gone: fakeJwt({ sub: 'u-owner', session_id: 'sess-gone', iat: 9999999999 }),
  stale: fakeJwt({ sub: 'u-owner', session_id: 'sess-stale', iat: 9999999999 }),
  boom: fakeJwt({ sub: 'u-owner', session_id: 'sess-boom' }),
  revoked: fakeJwt({ sub: 'u-revoked', session_id: 'sess-revoked' }),
  staffToo: fakeJwt({ sub: 'u-both', session_id: 'sess-both' }),
  grantToo: fakeJwt({ sub: 'u-grant', session_id: 'sess-grant' }),
  essStaff: fakeJwt({ sub: 'u-ess', session_id: 'sess-ess' }),
  expired: fakeJwt({ sub: 'u-expired', session_id: 'sess-expired' }),
  notDelivered: fakeJwt({ sub: 'u-nd', session_id: 'sess-nd' }),
  pending: fakeJwt({ sub: 'u-pending', session_id: 'sess-pending' }),
  rejected: fakeJwt({ sub: 'u-rejected', session_id: 'sess-rejected' }),
  formerStaff: fakeJwt({ sub: 'u-former', session_id: 'sess-former' }),
  firstParty: fakeJwt({ sub: 'u-fp', session_id: 'sess-fp' }),
};

const QUERY = (db: Record<string, Row[]>, table: string) => {
  const filters: Array<(r: Row) => boolean> = [];
  let op: 'select' | 'insert' | 'update' = 'select';
  let payload: any = null;
  const rows = () => (db[table] ??= []);
  const run = async () => {
    if (op === 'insert') {
      const items = Array.isArray(payload) ? payload : [payload];
      rows().push(...items);
      return { data: items, error: null };
    }
    const matched = rows().filter((r) => filters.every((f) => f(r)));
    if (op === 'update') matched.forEach((r) => Object.assign(r, payload));
    return { data: matched, error: null };
  };
  const b: any = {
    select: () => b,
    insert: (p: any) => ((op = 'insert'), (payload = p), b),
    update: (p: any) => ((op = 'update'), (payload = p), b),
    eq: (c: string, v: any) => (filters.push((r) => r[c] === v), b),
    is: (c: string, v: any) => (filters.push((r) => (r[c] ?? null) === v), b),
    maybeSingle: async () => {
      const r = await run();
      return { data: Array.isArray(r.data) ? r.data[0] ?? null : r.data, error: r.error };
    },
    then: (res: any, rej: any) => run().then(res, rej),
  };
  return b;
};

export interface SellerFake {
  db: Record<string, Row[]>;
  rpc: ReturnType<typeof vi.fn>;
  updateUserById: ReturnType<typeof vi.fn>;
  getUser: ReturnType<typeof vi.fn>;
}

/** Installs the fake database + Supabase client. The caller must `vi.mock('../src/lib/supabase.js', ...)`. */
export function installSellerDb(): SellerFake {
  const db: Record<string, Row[]> = {
    integration_client_keys: [
      {
        id: 'key-row-1', key_id: KEY_ID, secret_ciphertext: sealSecret(SECRET), status: 'ACTIVE', expires_at: null,
        integration_clients: { id: 'client-1', client_code: 'ESS_WEB', scopes: ['seller:access'], is_active: true },
      },
    ],
    integration_request_nonces: [],
    profiles: [
      { id: 'u-owner', full_name: 'Asha Seller', email: 'asha@seller.test' },
      { id: 'u-fresh', full_name: 'Fresh Person', email: 'fresh@seller.test' },
      { id: 'u-susp', full_name: 'Susp Person', email: 'susp@seller.test' },
      { id: 'u-revoked', full_name: 'Gone Person', email: 'gone@seller.test' },
      { id: 'u-both', full_name: 'Both', email: 'both@seller.test' },
      { id: 'u-grant', full_name: 'Grant', email: 'grant@seller.test' },
      { id: 'u-ess', full_name: 'ESS Staff', email: 'ess@ess.test' },
      { id: 'u-expired', full_name: 'Late', email: 'late@seller.test' },
      { id: 'u-nd', full_name: 'Not Delivered', email: 'nd@seller.test' },
      { id: 'u-pending', full_name: 'Pending Seller', email: 'pending@seller.test' },
      { id: 'u-rejected', full_name: 'Rejected Seller', email: 'rejected@seller.test' },
      { id: 'u-former', full_name: 'Former Staff', email: 'former@seller.test' },
      { id: 'u-fp', full_name: 'First Party', email: 'fp@seller.test' },
    ],
    sellers: [
      { id: 'sel-1', seller_code: 'SEL-0001', legal_name: 'Acme Traders Pvt Ltd', trade_name: 'Acme', status: 'ACTIVE' },
      { id: 'sel-2', seller_code: 'SEL-0002', legal_name: 'Other Co', trade_name: null, status: 'SUSPENDED' },
      { id: 'sel-3', seller_code: 'SEL-0003', legal_name: 'Waiting Co', trade_name: null, status: 'PENDING_REVIEW' },
      { id: 'sel-4', seller_code: 'SEL-0004', legal_name: 'Refused Co', trade_name: null, status: 'REJECTED' },
      // ESS's own seller: can never have seller users (R2.2); a row here can only come from before the migration guard
      { id: 'sel-ess', seller_code: 'ESS', legal_name: 'Extreme Sales & Services', trade_name: null, status: 'ACTIVE', is_first_party: true },
    ],
    seller_users: [
      { id: 'su-1', profile_id: 'u-owner', seller_id: 'sel-1', role: 'OWNER', must_change_password: false, access_expires_at: null, revoked_at: null },
      { id: 'su-2', profile_id: 'u-fresh', seller_id: 'sel-1', role: 'MEMBER', must_change_password: true, access_expires_at: new Date(Date.now() + 3600_000).toISOString(), revoked_at: null },
      { id: 'su-3', profile_id: 'u-susp', seller_id: 'sel-2', role: 'OWNER', must_change_password: false, access_expires_at: null, revoked_at: null },
      { id: 'su-4', profile_id: 'u-revoked', seller_id: 'sel-1', role: 'MEMBER', must_change_password: false, access_expires_at: null, revoked_at: '2026-12-01T00:00:00Z' },
      { id: 'su-5', profile_id: 'u-both', seller_id: 'sel-1', role: 'MEMBER', must_change_password: false, access_expires_at: null, revoked_at: null },
      { id: 'su-6', profile_id: 'u-grant', seller_id: 'sel-1', role: 'MEMBER', must_change_password: false, access_expires_at: null, revoked_at: null },
      { id: 'su-7', profile_id: 'u-expired', seller_id: 'sel-1', role: 'MEMBER', must_change_password: true, access_expires_at: new Date(Date.now() - 3600_000).toISOString(), revoked_at: null },
      { id: 'su-8', profile_id: 'u-nd', seller_id: 'sel-1', role: 'MEMBER', must_change_password: true, access_expires_at: null, revoked_at: null },
      { id: 'su-9', profile_id: 'u-pending', seller_id: 'sel-3', role: 'OWNER', must_change_password: false, access_expires_at: null, revoked_at: null },
      { id: 'su-10', profile_id: 'u-rejected', seller_id: 'sel-4', role: 'OWNER', must_change_password: false, access_expires_at: null, revoked_at: null },
      { id: 'su-11', profile_id: 'u-former', seller_id: 'sel-1', role: 'MEMBER', must_change_password: false, access_expires_at: null, revoked_at: null },
      { id: 'su-12', profile_id: 'u-fp', seller_id: 'sel-ess', role: 'OWNER', must_change_password: false, access_expires_at: null, revoked_at: null },
    ],
    staff: [
      { id: 'st-1', profile_id: 'u-both', role: 'TECHNICIAN', is_active: true },
      { id: 'st-2', profile_id: 'u-ess', role: 'ADMIN', is_active: true },
      { id: 'st-3', profile_id: 'u-former', role: 'TECHNICIAN', is_active: false },
    ],
    app_role_grants: [{ id: 'g1', profile_id: 'u-grant', role: 'ESS_STAFF', revoked_at: null }],
    activity_logs: [],
  };
  const bySub = new Map(Object.values(TOKENS).map((t) => [t, JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString()).sub as string]));
  const getUser = vi.fn(async (token: string) =>
    bySub.has(token)
      ? { data: { user: { id: bySub.get(token), email: `${bySub.get(token)}@x`, user_metadata: { must_change_password: false } } }, error: null }
      : { data: { user: null }, error: { message: 'bad token' } },
  );
  const verdicts: Record<string, string> = { 'sess-gone': 'NO_SESSION', 'sess-stale': 'STALE_SESSION' };
  const rpc = vi.fn(async (fn: string, args: any) => {
    if (fn === 'seller_session_check') {
      if (args.p_session === 'sess-boom') return { data: null, error: { message: 'relation auth.sessions does not exist' } };
      return { data: verdicts[args.p_session] ?? 'OK', error: null };
    }
    if (fn === 'mark_seller_password_changed') return { data: null, error: null };
    return { data: null, error: { message: 'unknown rpc' } };
  });
  const updateUserById = vi.fn(async () => ({ data: {}, error: null }));
  vi.mocked(getSupabaseClient).mockReturnValue({
    from: (t: string) => QUERY(db, t),
    rpc,
    auth: { getUser, admin: { updateUserById } },
  } as any);
  return { db, rpc, updateUserById, getUser };
}

export function signedSend(method: string, url: string, app: any, request: any, opts: { token?: string; body?: unknown; signed?: boolean } = {}) {
  const raw = opts.body === undefined ? '' : JSON.stringify(opts.body);
  let r = (request(app) as any)[method.toLowerCase()](url);
  if (opts.signed !== false) r = r.set(signRequest({ keyId: KEY_ID, secret: SECRET, method, pathWithQuery: url, body: raw }));
  if (opts.token) r = r.set('X-PYS-Actor-Token', opts.token);
  if (opts.body !== undefined) r = r.set('Content-Type', 'application/json').send(raw);
  return r;
}
