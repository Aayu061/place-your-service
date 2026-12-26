import { vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { getSupabaseClient } from '../../src/lib/supabase.js';
import { sealSecret } from '../../src/utils/secretBox.js';
import { signRequest } from '../../src/utils/integrationSignature.js';
import { recordPortalVisitorHit } from './portalFakeDb.js';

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
  /** R2.2: the owner of a second ACTIVE seller (sel-5), for "seller A ≠ seller B" tests. */
  otherSeller: fakeJwt({ sub: 'u-other', session_id: 'sess-other', iat: 1 }),
};

/**
 * R2.2 listing fixtures: one live product and one approved NEW revision for sel-1 (Acme), sel-2 (suspended) and sel-5
 * (another active seller). Revision ids are UUIDs (the routes check the id shape).
 */
export const LISTING = {
  acmeProduct: 'acme-split-15',
  suspProduct: 'other-split-10',
  otherProduct: 'bright-split-20',
  acmeRevision: '0a000000-0000-4000-8000-000000000001',
  suspRevision: '0a000000-0000-4000-8000-000000000002',
  otherRevision: '0a000000-0000-4000-8000-000000000005',
} as const;

const NOTIFICATIONS = 'seller_notifications';
const CHANGE_REQUESTS = 'seller_change_requests';
/** The keys apply_seller_change_request accepts (sellers columns). */
const APPLY_KEYS = [
  'legal_name', 'trade_name', 'gstin', 'address', 'phone', 'email', 'grievance_officer_name', 'grievance_officer_email',
  'grievance_officer_phone', 'return_policy', 'verification', 'verified_at', 'verified_by', 'reverify_due_on',
];
const MAX_ROWS = 1000;
const LISTING_TABLES = ['ess_products', 'ess_product_revisions'];
const OPEN_STATUSES = ['DRAFT', 'SUBMITTED'];
let stampN = 0;
const stamp = () => `2026-12-21T10:00:00.${String(++stampN).padStart(6, '0')}+00:00`;

function liveRow(id: string, sellerId: string, name: string): Row {
  return {
    id, seller_id: sellerId, name, category: 'new_ac', brand: 'Voltas', model_number: `M-${id}`, tonnage: '1.5', star_rating: '5',
    price: 40000, mrp: 48000, is_custom_quote: false, description: 'Good AC', key_features: ['Inverter'], image_url: null,
    warranty: '1 year', country_of_origin: 'India', manufacturer_name: 'Voltas Ltd', manufacturer_address: 'Voltas House, Mumbai',
    consumer_care: '1800-266-4545', stock: 5, in_stock: true, is_published: true, taken_down_by_kind: null, display_order: 10,
    updated_at: '2026-12-01T00:00:00.123456+00:00',
  };
}
function approvedRevision(id: string, productId: string, sellerId: string, author: string): Row {
  return {
    id, product_id: productId, seller_id: sellerId, kind: 'NEW', payload: { name: productId }, status: 'APPROVED', base_updated_at: null,
    before: {}, author_kind: 'SELLER', created_by: author, submitted_at: '2026-11-30T00:00:00+00:00', submitted_by: author,
    reviewed_at: '2026-12-01T00:00:00+00:00', reviewed_by: 'u-ess', review_reason: null,
    created_at: '2026-11-30T00:00:00.000001+00:00', updated_at: '2026-12-01T00:00:00.000001+00:00',
  };
}

const QUERY = (db: Record<string, Row[]>, table: string) => {
  const filters: Array<(r: Row) => boolean> = [];
  const orders: Array<[string, boolean]> = [];
  let op: 'select' | 'insert' | 'update' | 'upsert' | 'delete' = 'select';
  let payload: any = null;
  let counting = false;
  let headOnly = false;
  let max = Infinity;
  let offset = 0;
  const rows = () => (db[table] ??= []);
  // R2.2: the two listing tables behave a little more like PostgREST (copies out, revision defaults, the one-open-draft
  // index, updated_at moved on every write). Every other table keeps the R2.1 behaviour (live rows out).
  const listing = LISTING_TABLES.includes(table);
  const out = (rs: Row[]) => (listing || table === NOTIFICATIONS || table === CHANGE_REQUESTS ? structuredClone(rs) : rs);
  const run = async () => {
    // R2.4 seller_notifications, as the database: source_key is unique; id and created_at by default.
    const known = (key: unknown) => rows().some((r) => r.source_key === key);
    const notification = (it: Row) => ({ id: randomUUID(), created_at: new Date().toISOString(), read_at: null, read_by: null, ...it });
    if (op === 'upsert') {
      // service_role may UPDATE only read_at and read_by, so only ON CONFLICT (source_key) DO NOTHING is allowed.
      const made: Row[] = [];
      for (const it of Array.isArray(payload) ? payload : [payload]) {
        if (known(it.source_key)) continue;
        made.push(notification(it));
        rows().push(made[made.length - 1]);
      }
      return { data: out(made), error: null };
    }
    if (op === 'insert') {
      const items = Array.isArray(payload) ? payload : [payload];
      if (table === 'ess_product_revisions') {
        const made: Row[] = [];
        for (const it of items) {
          if (rows().some((r) => r.product_id === it.product_id && OPEN_STATUSES.includes(r.status))) {
            return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "uq_revisions_one_open"' } };
          }
          const at = stamp();
          made.push({
            id: randomUUID(), status: 'DRAFT', before: null, base_updated_at: null, author_kind: 'STAFF', submitted_at: null, submitted_by: null,
            reviewed_at: null, reviewed_by: null, review_reason: null, created_at: at, updated_at: at, ...it,
          });
        }
        rows().push(...made);
        return { data: out(made), error: null };
      }
      if (table === 'outbound_events') {
        // as the database: created_at by default, idempotency_key unique
        if (items.some((it) => it.idempotency_key != null && rows().some((r) => r.idempotency_key === it.idempotency_key))) {
          return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } };
        }
        rows().push(...items.map((it) => ({ created_at: new Date().toISOString(), ...it })));
        return { data: items, error: null };
      }
      if (table === 'activity_logs') {
        // as the database: id and created_at by default
        rows().push(...items.map((it) => ({ id: randomUUID(), created_at: new Date().toISOString(), ...it })));
        return { data: items, error: null };
      }
      if (table === CHANGE_REQUESTS) {
        // as the database: defaults, NOT NULL, and one PENDING request per seller
        const made: Row[] = [];
        for (const it of items) {
          if (!it.seller_id || !it.requested_by || !it.payload || !it.base) {
            return { data: null, error: { code: '23502', message: 'null value violates not-null constraint' } };
          }
          const row = { id: randomUUID(), status: 'PENDING', reviewed_by: null, reviewed_at: null, reason: null, created_at: new Date().toISOString(), ...it };
          if (row.status === 'PENDING' && [...rows(), ...made].some((r) => r.seller_id === row.seller_id && r.status === 'PENDING')) {
            return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "uq_seller_change_requests_one_pending"' } };
          }
          made.push(row);
        }
        rows().push(...made);
        return { data: out(made), error: null };
      }
      if (table === NOTIFICATIONS) {
        if (items.some((it) => known(it.source_key))) return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } };
        const made = items.map(notification);
        rows().push(...made);
        return { data: out(made), error: null };
      }
      rows().push(...items);
      return { data: items, error: null };
    }
    let matched = rows().filter((r) => filters.every((f) => f(r)));
    if (op === 'delete') {
      db[table] = rows().filter((r) => !matched.includes(r));
      return { data: null, error: null };
    }
    if (op === 'update') {
      if (table === NOTIFICATIONS && Object.keys(payload).some((k) => k !== 'read_at' && k !== 'read_by')) {
        return { data: null, error: { code: '42501', message: 'permission denied for table seller_notifications' } };
      }
      if (table === CHANGE_REQUESTS) {
        // column grants, then the trigger that keeps a decided request as it is
        if (Object.keys(payload).some((k) => !['status', 'reviewed_by', 'reviewed_at', 'reason'].includes(k))) {
          return { data: null, error: { code: '42501', message: 'permission denied for table seller_change_requests' } };
        }
        if (matched.some((r) => r.status !== 'PENDING')) {
          return { data: null, error: { code: '23514', message: 'seller_change_requests: a decided request cannot be changed' } };
        }
        // the two CHECKs: decided means a reviewer and a time (and only then); a rejection needs a reason
        const bad = matched.some((r) => {
          const n = { ...r, ...payload };
          const decided = n.status !== 'PENDING';
          return decided !== (n.reviewed_by != null) || decided !== (n.reviewed_at != null) || (n.status === 'REJECTED' && !String(n.reason ?? '').trim());
        });
        if (bad) return { data: null, error: { code: '23514', message: 'violates check constraint on seller_change_requests' } };
      }
      matched.forEach((r) => {
        Object.assign(r, payload);
        if (listing) r.updated_at = stamp();
      });
      return { data: out(matched), error: null };
    }
    for (const [col, asc] of [...orders].reverse()) {
      matched = [...matched].sort((a, b) => (a[col] === b[col] ? 0 : (a[col] < b[col] ? -1 : 1) * (asc ? 1 : -1)));
    }
    // `count: 'exact'` counts every match; PostgREST never returns more than 1000 rows.
    const count = counting ? matched.length : null;
    return { data: headOnly ? null : out(matched.slice(offset, offset + Math.min(max, MAX_ROWS))), count, error: null };
  };
  const b: any = {
    select: (_columns?: string, opts?: { count?: 'exact'; head?: boolean }) => {
      if (opts?.count) counting = true;
      if (opts?.head) headOnly = true;
      return b;
    },
    upsert: (p: any, opts?: { onConflict?: string; ignoreDuplicates?: boolean }) => {
      if (table !== NOTIFICATIONS || opts?.onConflict !== 'source_key' || opts.ignoreDuplicates !== true) {
        throw new Error(`fake database: upsert on ${table} is only supported as ignore duplicates on source_key`);
      }
      return (op = 'upsert'), (payload = p), b;
    },
    insert: (p: any) => ((op = 'insert'), (payload = p), b),
    update: (p: any) => ((op = 'update'), (payload = p), b),
    delete: () => {
      if (table !== 'customer_portal_visitor_limits') throw new Error(`fake database: delete on ${table} is not supported`);
      return (op = 'delete'), b;
    },
    // `embedded.column` reads a row's embedded record (web_intake_items rows carry their `intake`)
    eq: (c: string, v: any) => (filters.push((r) => c.split('.').reduce<any>((o, k) => o?.[k], r) === v), b),
    not: (c: string, op: string, v: any) => {
      if (op !== 'is') throw new Error(`fake database: not ${op} is not supported`);
      filters.push((r) => (r[c] ?? null) !== v);
      return b;
    },
    // a null column never matches a comparison
    gte: (c: string, v: any) => (filters.push((r) => r[c] != null && r[c] >= v), b),
    lte: (c: string, v: any) => (filters.push((r) => r[c] != null && r[c] <= v), b),
    neq: (c: string, v: any) => (filters.push((r) => r[c] !== v), b),
    is: (c: string, v: any) => (filters.push((r) => (r[c] ?? null) === v), b),
    in: (c: string, vs: any[]) => (filters.push((r) => vs.includes(r[c])), b),
    // SQL LIKE with `%` and `_`; `payload->>imageUrl` reads a text value out of a jsonb column
    like: (c: string, pattern: string) => {
      const [col, key] = c.split('->>');
      const source = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '[\\s\\S]*').replace(/_/g, '[\\s\\S]');
      const re = new RegExp(`^${source}$`);
      filters.push((r) => {
        const v = key ? r[col]?.[key] : r[col];
        return typeof v === 'string' && re.test(v);
      });
      return b;
    },
    order: (c: string, o?: { ascending?: boolean }) => (orders.push([c, o?.ascending !== false]), b),
    limit: (n: number) => ((max = n), b),
    range: (from: number, to: number) => ((offset = from), (max = to - from + 1), b),
    maybeSingle: async () => {
      const r = await run();
      return { data: Array.isArray(r.data) ? r.data[0] ?? null : r.data, error: r.error };
    },
    single: async () => b.maybeSingle(),
    then: (res: any, rej: any) => run().then(res, rej),
  };
  return b;
};

/**
 * R2.2 Task 5: a stand-in for Supabase storage (never the real one). `listing[prefix]` is what `list(prefix)` returns.
 * R2.2b: `info(path)` finds a 200 KB JPEG for every path, unless `files[path]` says otherwise (null = no such file).
 */
export interface FakeStorage {
  buckets: string[];
  listing: Record<string, Array<{ name: string; created_at?: string }>>;
  createSignedUploadUrl: ReturnType<typeof vi.fn>;
  list: ReturnType<typeof vi.fn>;
  files: Record<string, { contentType?: string; size?: number } | null>;
  info: ReturnType<typeof vi.fn>;
  remove: ReturnType<typeof vi.fn>;
}

function fakeStorage(): { storage: FakeStorage; client: { from: (bucket: string) => unknown } } {
  const buckets: string[] = [];
  const listing: FakeStorage['listing'] = {};
  const createSignedUploadUrl = vi.fn(async (path: string) => ({ data: { signedUrl: `https://x.supabase.co/upload/${path}?token=t`, token: 't' }, error: null }));
  const list = vi.fn(async (prefix: string) => ({ data: listing[prefix] ?? [], error: null }));
  const files: FakeStorage['files'] = {};
  const info = vi.fn(async (path: string): Promise<any> =>
    files[path] === null
      ? { data: null, error: { message: 'Object not found', status: 400, statusCode: '404' } }
      : { data: files[path] ?? { contentType: 'image/jpeg', size: 200_000 }, error: null },
  );
  const remove = vi.fn(async (paths: string[]): Promise<any> => ({ data: paths.map((name) => ({ name })), error: null }));
  const storage: FakeStorage = { buckets, listing, createSignedUploadUrl, list, files, info, remove };
  return {
    storage,
    client: {
      from: (bucket: string) => {
        buckets.push(bucket);
        return {
          createSignedUploadUrl,
          list,
          info,
          remove,
          getPublicUrl: (path: string) => ({ data: { publicUrl: `https://x.supabase.co/storage/v1/object/public/${bucket}/${path}` } }),
        };
      },
    },
  };
}

export interface SellerFake {
  db: Record<string, Row[]>;
  rpc: ReturnType<typeof vi.fn>;
  updateUserById: ReturnType<typeof vi.fn>;
  getUser: ReturnType<typeof vi.fn>;
  storage: FakeStorage;
}

/** R2.4: the answers of apply_seller_change_request (migration 20261220000000), with its effect on the two tables. */
function applyChangeRequest(db: Record<string, Row[]>, args: any) {
  const refuse = (message: string, code = 'P0001') => ({ data: null, error: { code, message } });
  const updates = args.p_updates;
  if (!args.p_actor) return refuse('INVALID_PAYLOAD: actor required');
  if (!updates || typeof updates !== 'object' || Array.isArray(updates)) return refuse('INVALID_PAYLOAD: the updates must be a JSON object');
  if (Object.keys(updates).some((k) => !APPLY_KEYS.includes(k))) return refuse('INVALID_PAYLOAD: not a field a change request can set');
  const request = db.seller_change_requests.find((r) => r.id === args.p_request);
  if (!request) return refuse(`REQUEST_NOT_FOUND: change request ${args.p_request} does not exist`);
  if (request.status !== 'PENDING') return refuse(`NOT_PENDING: change request ${args.p_request} is ${request.status}`);
  const seller = db.sellers.find((s) => s.id === request.seller_id)!;
  if ((seller.updated_at ?? null) !== (args.p_seller_updated_at ?? null)) return refuse('SELLER_CHANGED: the seller has changed since it was read');
  if ('legal_name' in updates && updates.legal_name === null) return refuse('null value in column "legal_name" violates not-null constraint', '23502');
  if (Object.keys(updates).length > 0) Object.assign(seller, updates, { updated_at: stamp() });
  Object.assign(request, { status: 'APPLIED', reviewed_by: args.p_actor, reviewed_at: new Date().toISOString() });
  return { data: null, error: null };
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
      { id: 'u-other', full_name: 'Bina Other', email: 'bina@other.test' },
    ],
    sellers: [
      { id: 'sel-1', seller_code: 'SEL-0001', legal_name: 'Acme Traders Pvt Ltd', trade_name: 'Acme', status: 'ACTIVE' },
      { id: 'sel-2', seller_code: 'SEL-0002', legal_name: 'Other Co', trade_name: null, status: 'SUSPENDED' },
      { id: 'sel-3', seller_code: 'SEL-0003', legal_name: 'Waiting Co', trade_name: null, status: 'PENDING_REVIEW' },
      { id: 'sel-4', seller_code: 'SEL-0004', legal_name: 'Refused Co', trade_name: null, status: 'REJECTED' },
      // ESS's own seller: can never have seller users (R2.2); a row here can only come from before the migration guard
      { id: 'sel-ess', seller_code: 'ESS', legal_name: 'Extreme Sales & Services', trade_name: null, status: 'ACTIVE', is_first_party: true },
      { id: 'sel-5', seller_code: 'SEL-0005', legal_name: 'Bright Cool LLP', trade_name: 'Bright Cool', status: 'ACTIVE' },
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
      { id: 'su-13', profile_id: 'u-other', seller_id: 'sel-5', role: 'OWNER', must_change_password: false, access_expires_at: null, revoked_at: null },
    ],
    staff: [
      { id: 'st-1', profile_id: 'u-both', role: 'TECHNICIAN', is_active: true },
      { id: 'st-2', profile_id: 'u-ess', role: 'ADMIN', is_active: true },
      { id: 'st-3', profile_id: 'u-former', role: 'TECHNICIAN', is_active: false },
    ],
    app_role_grants: [{ id: 'g1', profile_id: 'u-grant', role: 'ESS_STAFF', revoked_at: null }],
    activity_logs: [],
    web_intake_items: [],
    seller_notifications: [],
    seller_change_requests: [],
    ess_products: [
      liveRow(LISTING.acmeProduct, 'sel-1', 'Acme Split 1.5T'),
      liveRow(LISTING.suspProduct, 'sel-2', 'Other Split 1T'),
      liveRow(LISTING.otherProduct, 'sel-5', 'Bright Split 2T'),
    ],
    ess_product_revisions: [
      approvedRevision(LISTING.acmeRevision, LISTING.acmeProduct, 'sel-1', 'u-owner'),
      approvedRevision(LISTING.suspRevision, LISTING.suspProduct, 'sel-2', 'u-susp'),
      approvedRevision(LISTING.otherRevision, LISTING.otherProduct, 'sel-5', 'u-other'),
    ],
  };
  const bySub = new Map(Object.values(TOKENS).map((t) => [t, JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString()).sub as string]));
  const getUser = vi.fn(async (token: string) =>
    bySub.has(token)
      ? { data: { user: { id: bySub.get(token), email: `${bySub.get(token)}@x`, user_metadata: { must_change_password: false } } }, error: null }
      : { data: { user: null }, error: { message: 'bad token', status: 403 } },
  );
  const verdicts: Record<string, string> = { 'sess-gone': 'NO_SESSION', 'sess-stale': 'STALE_SESSION' };
  const rpc = vi.fn(async (fn: string, args: any) => {
    if (fn === 'seller_session_check') {
      if (args.p_session === 'sess-boom') return { data: null, error: { message: 'relation auth.sessions does not exist' } };
      return { data: verdicts[args.p_session] ?? 'OK', error: null };
    }
    if (fn === 'mark_seller_password_changed') return { data: null, error: null };
    if (fn === 'record_portal_visitor_hit') return { data: recordPortalVisitorHit(db, args), error: null };
    if (fn === 'apply_seller_change_request') return applyChangeRequest(db, args);
    return { data: null, error: { message: 'unknown rpc' } };
  });
  const updateUserById = vi.fn(async () => ({ data: {}, error: null }));
  const { storage, client: storageClient } = fakeStorage();
  vi.mocked(getSupabaseClient).mockReturnValue({
    from: (t: string) => QUERY(db, t),
    rpc,
    auth: { getUser, admin: { updateUserById } },
    storage: storageClient,
  } as any);
  return { db, rpc, updateUserById, getUser, storage };
}

export function signedSend(method: string, url: string, app: any, request: any, opts: { token?: string; body?: unknown; signed?: boolean } = {}) {
  const raw = opts.body === undefined ? '' : JSON.stringify(opts.body);
  let r = (request(app) as any)[method.toLowerCase()](url);
  if (opts.signed !== false) r = r.set(signRequest({ keyId: KEY_ID, secret: SECRET, method, pathWithQuery: url, body: raw }));
  if (opts.token) r = r.set('X-PYS-Actor-Token', opts.token);
  if (opts.body !== undefined) r = r.set('Content-Type', 'application/json').send(raw);
  return r;
}
