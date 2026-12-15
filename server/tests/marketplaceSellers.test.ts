import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import app from '../src/app.js';
import { getSupabaseClient } from '../src/lib/supabase.js';
import { sealSecret } from '../src/utils/secretBox.js';
import { signRequest } from '../src/utils/integrationSignature.js';
import { integrationService } from '../src/services/integration.service.js';
import { sellersService } from '../src/services/marketplace/sellers.service.js';
import { getIstTodayIso } from '../src/utils/date.js';
import type { EssActor } from '../src/middleware/essActor.js';
import {
  SELLER_TRANSITIONS,
  SELLER_STATUSES,
  IDENTITY_FIELDS,
  canTransition,
  missingForActivation,
  isReverifyOverdue,
  isValidGstin,
  addTwelveMonths,
  type SellerRecord,
  type SellerStatus,
} from '../src/services/marketplace/sellerRules.js';
vi.mock('../src/lib/supabase.js', () => ({ getSupabaseClient: vi.fn() }));

import { sellerCreateSchema, sellerPatchSchema, verificationSchema, sellerStatusSchema } from '../src/validators/seller.validator.js';
import { submitWebIntake } from './helpers/fakeSubmitWebIntake.js';

const TODAY = '2026-12-10';
const complete: SellerRecord = {
  legal_name: 'Cool Air Traders', address: 'Thane', phone: '+91 9000000001', email: 'cool@example.com', gstin: '27ANTPP9778J1ZO',
  grievance_officer_name: 'G Officer', grievance_officer_email: 'g@example.com', grievance_officer_phone: null, return_policy: '7 days',
  agreement_accepted_on: '2026-12-01', verification: { checkedOn: '2026-12-02' },
};

describe('F2-01 activation fields', () => {
  it('a complete record misses nothing', () => expect(missingForActivation(complete, TODAY)).toEqual([]));

  const cases: Array<[string, Partial<SellerRecord>]> = [
    ['legalName', { legal_name: null }],
    ['address', { address: '  ' }],
    ['phone', { phone: null }],
    ['email', { email: '' }],
    ['gstin', { gstin: null }],
    ['grievanceOfficerName', { grievance_officer_name: null }],
    ['grievanceContact', { grievance_officer_email: null, grievance_officer_phone: null }],
    ['returnPolicy', { return_policy: null }],
    ['agreementAcceptedOn', { agreement_accepted_on: null }],
    ['verification', { verification: null }],
  ];
  it.each(cases)('%s missing alone is the only name reported', (name, patch) => {
    expect(missingForActivation({ ...complete, ...patch }, TODAY)).toEqual([name]);
  });

  it('grievance contact is met by an email alone or a phone alone', () => {
    expect(missingForActivation({ ...complete, grievance_officer_email: null, grievance_officer_phone: '9000000002' }, TODAY)).toEqual([]);
    expect(missingForActivation({ ...complete, grievance_officer_email: 'g@example.com', grievance_officer_phone: null }, TODAY)).toEqual([]);
  });
  it('an agreement date in the future or an invalid stored GSTIN counts as missing', () => {
    expect(missingForActivation({ ...complete, agreement_accepted_on: '2026-12-11' }, TODAY)).toEqual(['agreementAcceptedOn']);
    expect(missingForActivation({ ...complete, gstin: '99ANTPP9778J1ZO' }, TODAY)).toEqual(['gstin']);
  });
});

describe('F2-02 GSTIN', () => {
  const body = { sellerCode: 'OUT1', legalName: 'Cool Air Traders' };
  it('valid passes, lower case is normalised', () => {
    expect(sellerCreateSchema.parse({ ...body, gstin: '27ANTPP9778J1ZO' }).gstin).toBe('27ANTPP9778J1ZO');
    expect(sellerCreateSchema.parse({ ...body, gstin: ' 27antpp9778j1zo ' }).gstin).toBe('27ANTPP9778J1ZO');
    expect(isValidGstin('27antpp9778j1zo')).toBe(true);
  });
  it('14 and 16 characters are refused', () => {
    expect(sellerCreateSchema.safeParse({ ...body, gstin: '27ANTPP9778J1Z' }).success).toBe(false);
    expect(sellerCreateSchema.safeParse({ ...body, gstin: '27ANTPP9778J1ZOO' }).success).toBe(false);
  });
  it('state code 99 (and an unknown code) is refused', () => {
    expect(sellerCreateSchema.safeParse({ ...body, gstin: '99ANTPP9778J1ZO' }).success).toBe(false);
    expect(isValidGstin('00ANTPP9778J1ZO')).toBe(false);
  });
  it('blank clears it to null; absent stays absent on a patch', () => {
    expect(sellerPatchSchema.parse({ gstin: '' }).gstin).toBeNull();
    expect(sellerPatchSchema.parse({ legalName: 'Ab' })).not.toHaveProperty('gstin');
  });
});

describe('F2-03 status transitions', () => {
  it('every listed pair is allowed and every other pair is refused', () => {
    for (const from of SELLER_STATUSES) {
      for (const to of SELLER_STATUSES) {
        expect(canTransition(from, to), `${from} -> ${to}`).toBe(SELLER_TRANSITIONS[from].includes(to));
      }
    }
    expect(SELLER_TRANSITIONS).toEqual({
      PENDING_REVIEW: ['ACTIVE', 'REJECTED'], ACTIVE: ['SUSPENDED'], SUSPENDED: ['ACTIVE'], REJECTED: ['PENDING_REVIEW'],
    } satisfies Record<SellerStatus, SellerStatus[]>);
    const allowed = SELLER_STATUSES.flatMap((f) => SELLER_TRANSITIONS[f].map((t) => `${f}>${t}`));
    expect(allowed).toHaveLength(5);
    expect(canTransition('REJECTED', 'ACTIVE')).toBe(false);
    expect(canTransition('ACTIVE', 'ACTIVE')).toBe(false);
  });
  it('identity fields', () => expect([...IDENTITY_FIELDS]).toEqual(['legalName', 'gstin', 'address']));
});

describe('re-verification', () => {
  it('is overdue from one day after reverify_due_on, not on the day', () => {
    expect(isReverifyOverdue({ reverify_due_on: '2026-12-10' }, '2026-12-10')).toBe(false);
    expect(isReverifyOverdue({ reverify_due_on: '2026-12-10' }, '2026-12-11')).toBe(true);
    expect(isReverifyOverdue({ reverify_due_on: null }, '2030-01-01')).toBe(false);
    // no verification left (identity edit): overdue on the due day itself
    expect(isReverifyOverdue({ reverify_due_on: '2026-12-10', verification: null }, '2026-12-10')).toBe(true);
    expect(isReverifyOverdue({ reverify_due_on: '2026-12-10', verification: null }, '2026-12-09')).toBe(false);
    expect(isReverifyOverdue({ reverify_due_on: '2026-12-10', verification: { checkedOn: 'x' } }, '2026-12-10')).toBe(false);
  });
  it('twelve months later, 29 Feb clamps to 28 Feb', () => {
    expect(addTwelveMonths('2026-12-10')).toBe('2027-12-10');
    expect(addTwelveMonths('2028-02-29')).toBe('2029-02-28');
  });
});

describe('validators', () => {
  it('strict: status, sellerCode change, verifiedBy, isFirstParty are refused on a patch', () => {
    for (const extra of [{ status: 'ACTIVE' }, { sellerCode: 'NEW' }, { verifiedBy: 'x' }, { isFirstParty: true }]) {
      expect(sellerPatchSchema.safeParse({ legalName: 'Valid Name', ...extra }).success, JSON.stringify(extra)).toBe(false);
    }
  });
  it('create needs a code and a legal name, code is upper-cased and shape-checked', () => {
    expect(sellerCreateSchema.parse({ sellerCode: 'out-1', legalName: 'Cool Air' }).sellerCode).toBe('OUT-1');
    expect(sellerCreateSchema.safeParse({ sellerCode: 'x', legalName: 'Cool Air' }).success).toBe(false);
    expect(sellerCreateSchema.safeParse({ sellerCode: 'OUT1' }).success).toBe(false);
  });
  it('text limits match the table', () => {
    expect(sellerPatchSchema.safeParse({ address: 'a'.repeat(501) }).success).toBe(false);
    expect(sellerPatchSchema.safeParse({ returnPolicy: 'a'.repeat(2001) }).success).toBe(false);
    expect(sellerPatchSchema.safeParse({ phone: '1'.repeat(21) }).success).toBe(false);
    expect(sellerPatchSchema.safeParse({ grievanceOfficerName: 'a'.repeat(121) }).success).toBe(false);
  });
  it('agreement date may not be in the future', () => {
    expect(sellerPatchSchema.safeParse({ agreementAcceptedOn: '2099-01-01' }).success).toBe(false);
    expect(sellerPatchSchema.safeParse({ agreementAcceptedOn: '2026-02-30' }).success).toBe(false);
  });
  it('verification: portal status must be ACTIVE; strict', () => {
    const ok = { portalStatus: 'ACTIVE', legalNameSeen: 'Cool Air Traders', phoneConfirmedVia: 'Called the number on record' };
    expect(verificationSchema.safeParse(ok).success).toBe(true);
    expect(verificationSchema.safeParse({ ...ok, portalStatus: 'CANCELLED' }).success).toBe(false);
    expect(verificationSchema.safeParse({ ...ok, verifiedBy: 'x' }).success).toBe(false);
  });
  it('status body: reason is optional here (the service requires it for reject and suspend)', () => {
    expect(sellerStatusSchema.safeParse({ to: 'ACTIVE' }).success).toBe(true);
    expect(sellerStatusSchema.safeParse({ to: 'DELETED' }).success).toBe(false);
  });
});


/* ================================================================== API (fake database) */
const KEY_ID = 'essweb_00aa11bb22cc';
const SECRET = 'seller-test-secret-0123456789abcdef';
const ALL_SCOPES = ['catalog:read', 'intake:write', 'track:read', 'products:read', 'content:read', 'areas:read', 'admin:access'];
const BASE = '/api/v1/ess/admin/sellers';

type Row = Record<string, any>;
let db: Record<string, Row[]>;
/** Set to make the next write to `sellers` fail with this database error. */
let writeError: { code: string; message: string; details?: string } | null;
let sellerUpdates: number;

const ESS_ID = randomUUID();

function query(table: string) {
  const filters: Array<(r: Row) => boolean> = [];
  let op: 'select' | 'insert' | 'update' | 'delete' = 'select';
  let payload: any = null;
  const rows = () => (db[table] ??= []);
  const run = async () => {
    if (table === 'sellers' && (op === 'insert' || op === 'update') && writeError) {
      const e = writeError;
      writeError = null;
      return { data: null, error: e };
    }
    if (op === 'insert') {
      const items = Array.isArray(payload) ? payload : [payload];
      const out: Row[] = [];
      for (const it of items) {
        if (table === 'sellers') {
          if (rows().some((r) => r.seller_code === it.seller_code)) {
            return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "sellers_seller_code_key"', details: `Key (seller_code)=(${it.seller_code}) already exists.` } };
          }
          if (it.created_from_intake_id && rows().some((r) => r.created_from_intake_id === it.created_from_intake_id)) {
            return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "sellers_created_from_intake_id_key"' } };
          }
        }
        const row = table === 'sellers' ? { id: randomUUID(), created_at: '2026-12-10T00:00:00Z', updated_at: '2026-12-10T00:00:00.111222+00:00', ...it } : { id: `${table}-${rows().length + 1}`, ...it };
        rows().push(row);
        out.push(row);
      }
      return { data: out, error: null };
    }
    const matched = rows().filter((r) => filters.every((f) => f(r)));
    if (op === 'update') {
      if (table === 'sellers') sellerUpdates += matched.length;
      matched.forEach((r) => Object.assign(r, payload));
      return { data: matched, error: null };
    }
    // A read returns copies, like the database: the service must not see later changes to the stored row.
    return { data: table === 'sellers' ? matched.map((r) => structuredClone(r)) : matched, error: null };
  };
  const b: any = {
    select: () => b,
    insert: (p: any) => ((op = 'insert'), (payload = p), b),
    update: (p: any) => ((op = 'update'), (payload = p), b),
    delete: () => ((op = 'delete'), b),
    eq: (c: string, v: any) => (filters.push((r) => r[c] === v), b),
    neq: (c: string, v: any) => (filters.push((r) => r[c] !== v), b),
    in: (c: string, vs: any[]) => (filters.push((r) => vs.includes(r[c])), b),
    is: (c: string, v: any) => (filters.push((r) => (r[c] ?? null) === v), b),
    gte: () => b,
    or: () => b,
    order: () => b,
    limit: () => b,
    range: () => b,
    maybeSingle: async () => {
      const r = await run();
      return { data: Array.isArray(r.data) ? r.data[0] ?? null : r.data, error: r.error };
    },
    single: async () => b.maybeSingle(),
    then: (res: any, rej: any) => run().then(res, rej),
  };
  return b;
}

const ESS_ROW = {
  id: ESS_ID, seller_code: 'ESS', legal_name: 'Extreme Sales & Services', trade_name: 'Extreme Sales & Services', gstin: '27ANTPP9778J1ZO',
  address: 'Chembur, Mumbai', phone: '+91 7977805245', email: 'extremess0121@gmail.com', grievance_officer_name: null,
  grievance_officer_email: 'extremess0121@gmail.com', grievance_officer_phone: null, return_policy: null, is_first_party: true,
  status: 'ACTIVE', verification: null, updated_at: '2026-12-01T00:00:00.123456+00:00',
};
const OUT_GSTIN = '27AAAAA0000A1Z5';
const outRow = (over: Row = {}): Row => ({
  id: randomUUID(), seller_code: 'OUT1', legal_name: 'Outside Dealer Pvt Ltd', trade_name: 'Outside Dealer', gstin: OUT_GSTIN,
  address: 'Thane', phone: '+91 9000000001', email: 'dealer@example.com', grievance_officer_name: 'G Officer',
  grievance_officer_email: 'grievance@example.com', grievance_officer_phone: null, return_policy: '7 days', is_first_party: false,
  status: 'ACTIVE', status_reason: null, agreement_accepted_on: '2026-12-01', verified_at: '2026-12-02T00:00:00Z', verified_by: 'admin-user',
  verification: { checkedOn: '2026-12-02' }, reverify_due_on: '2027-12-02', created_from_intake_id: null, updated_at: '2026-12-05T10:00:00.654321+00:00', ...over,
});

function installDb() {
  writeError = null;
  sellerUpdates = 0;
  db = {
    integration_client_keys: [
      {
        id: 'key-row-1', key_id: KEY_ID, secret_ciphertext: sealSecret(SECRET), status: 'ACTIVE', expires_at: null,
        integration_clients: { id: 'client-1', client_code: 'ESS_WEB', scopes: ALL_SCOPES, is_active: true },
      },
    ],
    integration_request_nonces: [],
    idempotency_records: [],
    web_intakes: [],
    web_intake_items: [],
    activity_logs: [],
    sellers: [{ ...ESS_ROW }],
    ess_products: [],
    ess_product_revisions: [],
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
    rpc: async (name: string, args: any) =>
      name === 'generate_business_numbers'
        ? { data: ['WEB-2026-000001'], error: null }
        : name === 'submit_web_intake'
          ? submitWebIntake(db, args)
          : { data: null, error: null },
    auth: {
      getUser: async (token: string) =>
        tokens[token]
          ? { data: { user: { id: tokens[token], email: `${tokens[token]}@x` } }, error: null }
          : { data: { user: null }, error: { message: 'bad token' } },
    },
  } as any);
}

function signed(method: 'get' | 'post' | 'patch', path: string, token: string | null, body?: unknown) {
  const raw = body === undefined ? '' : JSON.stringify(body);
  const headers = signRequest({ keyId: KEY_ID, secret: SECRET, method: method.toUpperCase(), pathWithQuery: path, body: raw });
  let r = (request(app) as any)[method](path).set(headers);
  if (token) r = r.set('X-PYS-Actor-Token', token);
  if (body !== undefined) r = r.set('Content-Type', 'application/json').send(raw);
  return r;
}
const asAdmin = (m: 'get' | 'post' | 'patch', p: string, b?: unknown) => signed(m, p, 'admin-token', b);
const asStaff = (m: 'get' | 'post' | 'patch', p: string, b?: unknown) => signed(m, p, 'staff-token', b);
const actions = (action: string) => db.activity_logs.filter((l) => l.action === action);
const sellerRow = (id: string) => db.sellers.find((s) => s.id === id)!;

const newSeller = { sellerCode: 'OUT1', legalName: 'Outside Dealer Pvt Ltd' };
const verificationBody = { portalStatus: 'ACTIVE', legalNameSeen: 'Outside Dealer Pvt Ltd', phoneConfirmedVia: 'Called the number on record', checkedOn: '2026-12-02' };

beforeEach(() => {
  installDb();
  integrationService.clearCache();
});
afterEach(() => vi.restoreAllMocks());

describe('F2 seller routes', () => {
  it('F2-04 staff adds a pending seller (201) but cannot change its status (403)', async () => {
    const created = await asStaff('post', BASE, newSeller);
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ code: 'OUT1', status: 'PENDING_REVIEW', isFirstParty: false, productCounts: { live: 0, pending: 0 } });
    expect(created.body.data.missingForActivation).toContain('verification');
    const res = await asStaff('post', `${BASE}/${created.body.data.id}/status`, { to: 'ACTIVE' });
    expect(res.status).toBe(403);
    expect(sellerRow(created.body.data.id).status).toBe('PENDING_REVIEW');
    expect(actions('ESS_SELLER_CREATED')).toHaveLength(1);
    expect(actions('ESS_SELLER_CREATED')[0]).toMatchObject({ entity_type: 'ESS_SELLER', entity_id: created.body.data.id, actor_profile_id: 'ess-staff-user' });
  });

  it('F2-05 admin activates a complete, verified seller: ACTIVE, verified_by set, one status activity row', async () => {
    const created = await asStaff('post', BASE, newSeller);
    const id = created.body.data.id;
    const fill = await asStaff('patch', `${BASE}/${id}`, {
      gstin: OUT_GSTIN, address: 'Thane', phone: '+91 9000000001', email: 'dealer@example.com', grievanceOfficerName: 'G Officer',
      grievanceOfficerPhone: '9000000002', returnPolicy: '7 days', agreementAcceptedOn: '2026-12-01',
    });
    expect(fill.status).toBe(200);
    expect(fill.body.data.missingForActivation).toEqual(['verification']);
    const ver = await asAdmin('post', `${BASE}/${id}/verification`, verificationBody);
    expect(ver.status).toBe(200);
    expect(ver.body.data).toMatchObject({ verifiedBy: 'admin-user', reverifyDueOn: '2027-12-02', reverifyOverdue: false });
    expect(ver.body.data.verification).toMatchObject({ checkedOn: '2026-12-02', portalStatus: 'ACTIVE', recordedBy: 'admin-user' });
    expect(sellerRow(id).verified_at).toEqual(expect.any(String));
    const res = await asAdmin('post', `${BASE}/${id}/status`, { to: 'ACTIVE' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'ACTIVE', verifiedBy: 'admin-user' });
    expect(sellerRow(id)).toMatchObject({ status: 'ACTIVE', verified_by: 'admin-user' });
    expect(actions('ESS_SELLER_STATUS_CHANGED')).toHaveLength(1);
    expect(actions('ESS_SELLER_STATUS_CHANGED')[0]).toMatchObject({
      entity_type: 'ESS_SELLER', entity_id: id, actor_profile_id: 'admin-user', details: { from: 'PENDING_REVIEW', to: 'ACTIVE' },
    });
    expect(actions('ESS_SELLER_VERIFIED')).toHaveLength(1);
  });

  it('F2-06 reject or suspend without a reason (missing or blank) -> 422 naming reason; nothing changes', async () => {
    const pending = outRow({ status: 'PENDING_REVIEW' });
    const active = outRow({ seller_code: 'OUT2', gstin: null });
    db.sellers.push(pending, active);
    for (const [row, to] of [[pending, 'REJECTED'], [active, 'SUSPENDED']] as const) {
      for (const body of [{ to }, { to, reason: '   ' }]) {
        const res = await asAdmin('post', `${BASE}/${row.id}/status`, body);
        expect(res.status).toBe(422);
        expect(res.body.error.details).toEqual([expect.objectContaining({ field: 'reason' })]);
      }
    }
    expect(pending.status).toBe('PENDING_REVIEW');
    expect(active.status).toBe('ACTIVE');
    const ok = await asAdmin('post', `${BASE}/${active.id}/status`, { to: 'SUSPENDED', reason: 'Complaints' });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ status: 'SUSPENDED', statusReason: 'Complaints' });
    expect(actions('ESS_SELLER_STATUS_CHANGED')[0].details).toMatchObject({ from: 'ACTIVE', to: 'SUSPENDED', reason: 'Complaints' });
  });

  it('F2-07 duplicate code -> 409; duplicate GSTIN -> 409 DUPLICATE_GSTIN unless confirmed (create and patch)', async () => {
    db.sellers.push(outRow());
    const dupCode = await asStaff('post', BASE, { sellerCode: 'out1', legalName: 'Someone Else' });
    expect(dupCode.status).toBe(409);
    expect(dupCode.body.error.code).toBe('DUPLICATE_SELLER_CODE');

    const body = { sellerCode: 'OUT2', legalName: 'Second Dealer', gstin: OUT_GSTIN.toLowerCase() };
    const warn = await asStaff('post', BASE, body);
    expect(warn.status).toBe(409);
    expect(warn.body.error.code).toBe('DUPLICATE_GSTIN');
    expect(db.sellers).toHaveLength(2);
    const confirmed = await asStaff('post', BASE, { ...body, confirmDuplicateGstin: true });
    expect(confirmed.status).toBe(201);
    expect(confirmed.body.data.gstin).toBe(OUT_GSTIN);
    expect(db.sellers.some((s) => s.seller_code === 'OUT2')).toBe(true);

    const third = await asStaff('post', BASE, { sellerCode: 'OUT3', legalName: 'Third Dealer' });
    const patchWarn = await asStaff('patch', `${BASE}/${third.body.data.id}`, { gstin: OUT_GSTIN });
    expect(patchWarn.status).toBe(409);
    expect(patchWarn.body.error.code).toBe('DUPLICATE_GSTIN');
    const patchOk = await asStaff('patch', `${BASE}/${third.body.data.id}`, { gstin: OUT_GSTIN, confirmDuplicateGstin: true });
    expect(patchOk.status).toBe(200);
  });

  it('F2-08 any status change of ESS (first party) -> 409 before the update', async () => {
    for (const to of ['SUSPENDED', 'REJECTED', 'ACTIVE', 'PENDING_REVIEW']) {
      const res = await asAdmin('post', `${BASE}/${ESS_ID}/status`, { to, reason: 'x' });
      expect(res.status).toBe(409);
    }
    expect(sellerUpdates).toBe(0);
    expect(sellerRow(ESS_ID).status).toBe('ACTIVE');
    expect(actions('ESS_SELLER_STATUS_CHANGED')).toHaveLength(0);
  });

  it('F2-09 staff PATCH of an ACTIVE seller -> 403 and nothing changes; staff may edit a pending one; admin may edit ACTIVE', async () => {
    const active = outRow();
    const pending = outRow({ seller_code: 'OUT2', gstin: null, status: 'PENDING_REVIEW', verification: null });
    db.sellers.push(active, pending);
    const refused = await asStaff('patch', `${BASE}/${active.id}`, { phone: '+91 9111111111' });
    expect(refused.status).toBe(403);
    expect(active.phone).toBe('+91 9000000001');
    expect((await asStaff('patch', `${BASE}/${pending.id}`, { phone: '+91 9222222222' })).status).toBe(200);
    expect(pending.phone).toBe('+91 9222222222');
    const ok = await asAdmin('patch', `${BASE}/${active.id}`, { phone: '+91 9111111111' });
    expect(ok.status).toBe(200);
    expect(actions('ESS_SELLER_UPDATED')[1].details).toEqual({ fields: ['phone'] });
  });

  it('F2-15 activating without a recorded verification -> 422 naming verification; one issue per missing field', async () => {
    const noVerification = outRow({ status: 'PENDING_REVIEW', verification: null, verified_at: null, verified_by: null });
    const bare = outRow({
      seller_code: 'BARE', gstin: null, status: 'PENDING_REVIEW', verification: null, address: null, phone: null, email: null,
      grievance_officer_name: null, grievance_officer_email: null, grievance_officer_phone: null, return_policy: null, agreement_accepted_on: null,
    });
    db.sellers.push(noVerification, bare);
    const one = await asAdmin('post', `${BASE}/${noVerification.id}/status`, { to: 'ACTIVE' });
    expect(one.status).toBe(422);
    expect(one.body.error.details).toEqual([expect.objectContaining({ field: 'verification', code: 'required' })]);
    const all = await asAdmin('post', `${BASE}/${bare.id}/status`, { to: 'ACTIVE' });
    expect(all.status).toBe(422);
    expect(all.body.error.details.map((d: any) => d.field)).toEqual([
      'address', 'phone', 'email', 'gstin', 'grievanceOfficerName', 'grievanceContact', 'returnPolicy', 'agreementAcceptedOn', 'verification',
    ]);
    expect(noVerification.status).toBe('PENDING_REVIEW');
    expect(actions('ESS_SELLER_STATUS_CHANGED')).toHaveLength(0);
  });

  it('F2-16 admin changes legal name of an ACTIVE seller -> verification cleared, re-check due today, activity IDENTITY_CHANGED', async () => {
    const active = outRow();
    db.sellers.push(active);
    const res = await asAdmin('patch', `${BASE}/${active.id}`, { legalName: 'Renamed Dealer Pvt Ltd' });
    expect(res.status).toBe(200);
    const today = getIstTodayIso();
    expect(active).toMatchObject({ legal_name: 'Renamed Dealer Pvt Ltd', verification: null, verified_at: null, verified_by: null, reverify_due_on: today, status: 'ACTIVE' });
    expect(res.body.data).toMatchObject({ verification: null, reverifyDueOn: today, status: 'ACTIVE', reverifyOverdue: true });
    expect(actions('ESS_SELLER_UPDATED')[0].details).toEqual({ fields: ['legalName'], reason: 'IDENTITY_CHANGED' });
    // a non-identity edit leaves the re-check date alone
    const other = await asAdmin('patch', `${BASE}/${active.id}`, { returnPolicy: '10 days' });
    expect(other.status).toBe(200);
    expect(active.reverify_due_on).toBe(today);
  });

  it('F2-16 identity edit on a SUSPENDED seller -> re-check due today and overdue the same day', async () => {
    const sus = outRow({ status: 'SUSPENDED' });
    db.sellers.push(sus);
    const res = await asAdmin('patch', `${BASE}/${sus.id}`, { gstin: '27ddddd3333d1z5' });
    expect(res.status).toBe(200);
    const today = getIstTodayIso();
    expect(sus).toMatchObject({ verification: null, reverify_due_on: today, status: 'SUSPENDED' });
    expect(res.body.data).toMatchObject({ verification: null, reverifyDueOn: today, reverifyOverdue: true });
  });

  it('F2-16 gstin and address changes also reset; an unchanged value does not', async () => {
    const a = outRow();
    const b = outRow({ seller_code: 'OUT2', gstin: '27BBBBB1111B1Z5' });
    db.sellers.push(a, b);
    await asAdmin('patch', `${BASE}/${a.id}`, { address: 'Thane' }); // same value
    expect(a.verification).not.toBeNull();
    await asAdmin('patch', `${BASE}/${a.id}`, { address: 'Pune' });
    expect(a.verification).toBeNull();
    await asAdmin('patch', `${BASE}/${b.id}`, { gstin: '27ccccc2222c1z5' });
    expect(b).toMatchObject({ gstin: '27CCCCC2222C1Z5', verification: null });
  });

  it('an ACTIVE seller cannot be edited into an incomplete one (422)', async () => {
    const active = outRow();
    db.sellers.push(active);
    const res = await asAdmin('patch', `${BASE}/${active.id}`, { phone: '' });
    expect(res.status).toBe(422);
    expect(res.body.error.details).toEqual([expect.objectContaining({ field: 'phone' })]);
    expect(active.phone).toBe('+91 9000000001');
  });

  it.each([{ status: 'ACTIVE' }, { sellerCode: 'NEWCODE' }, { verifiedBy: 'admin-user' }, { isFirstParty: true }])(
    'a patch body with %j -> 422, nothing changed',
    async (extra) => {
      const pending = outRow({ status: 'PENDING_REVIEW' });
      db.sellers.push(pending);
      const res = await asAdmin('patch', `${BASE}/${pending.id}`, { phone: '+91 9333333333', ...extra });
      expect(res.status).toBe(422);
      expect(pending.phone).toBe('+91 9000000001');
      expect(sellerUpdates).toBe(0);
    },
  );

  it('a create body with status, isFirstParty or verifiedBy -> 422', async () => {
    for (const extra of [{ status: 'ACTIVE' }, { isFirstParty: true }, { verifiedBy: 'x' }]) {
      expect((await asStaff('post', BASE, { ...newSeller, ...extra })).status).toBe(422);
    }
    expect(db.sellers).toHaveLength(1);
  });

  it('verification: staff 403, admin records; checked date + 12 months; future date and non-Active portal -> 422', async () => {
    const pending = outRow({ status: 'PENDING_REVIEW', verification: null, verified_at: null, verified_by: null, reverify_due_on: null });
    db.sellers.push(pending);
    expect((await asStaff('post', `${BASE}/${pending.id}/verification`, verificationBody)).status).toBe(403);
    expect((await asAdmin('post', `${BASE}/${pending.id}/verification`, { ...verificationBody, checkedOn: '2099-01-01' })).status).toBe(422);
    expect((await asAdmin('post', `${BASE}/${pending.id}/verification`, { ...verificationBody, portalStatus: 'CANCELLED' })).status).toBe(422);
    expect(pending.verification).toBeNull();
    const ok = await asAdmin('post', `${BASE}/${pending.id}/verification`, { ...verificationBody, checkedOn: '2026-12-09', note: 'Checked portal' });
    expect(ok.status).toBe(200);
    expect(pending.reverify_due_on).toBe('2027-12-09');
    expect(pending.verification.note).toBe('Checked portal');
  });

  it('overdue re-check is flagged and the seller stays ACTIVE', async () => {
    const s = outRow({ reverify_due_on: '2020-01-01' });
    db.sellers.push(s);
    const res = await asStaff('get', `${BASE}/${s.id}`);
    expect(res.body.data).toMatchObject({ status: 'ACTIVE', reverifyOverdue: true });
  });

  it('list and get: staff see every seller with product counts; unknown id -> 404', async () => {
    const s = outRow();
    db.sellers.push(s);
    db.ess_products.push({ id: 'p1', seller_id: s.id, is_published: true }, { id: 'p2', seller_id: s.id, is_published: false }, { id: 'p3', seller_id: ESS_ID, is_published: true });
    db.ess_product_revisions.push({ id: 'r1', seller_id: s.id, status: 'SUBMITTED' }, { id: 'r2', seller_id: s.id, status: 'DRAFT' });
    const list = await asStaff('get', BASE);
    expect(list.status).toBe(200);
    expect(list.body.data.sellers.map((x: any) => x.code).sort()).toEqual(['ESS', 'OUT1']);
    expect(list.body.data.sellers.find((x: any) => x.code === 'OUT1').productCounts).toEqual({ live: 1, pending: 1 });
    expect(list.body.data.sellers.find((x: any) => x.code === 'ESS').productCounts).toEqual({ live: 1, pending: 0 });
    expect((await asStaff('get', `${BASE}/${s.id}`)).body.data.productCounts).toEqual({ live: 1, pending: 1 });
    expect((await asStaff('get', `${BASE}/${randomUUID()}`)).status).toBe(404);
    expect((await asStaff('get', `${BASE}/not-an-id`)).status).toBe(422);
  });

  it('invalid transitions -> 409 (REJECTED to ACTIVE, ACTIVE to ACTIVE); reopening a rejected seller clears the reason', async () => {
    const rejected = outRow({ status: 'REJECTED', verification: null, status_reason: 'Papers missing' });
    const active = outRow({ seller_code: 'OUT2' });
    db.sellers.push(rejected, active);
    expect((await asAdmin('post', `${BASE}/${rejected.id}/status`, { to: 'ACTIVE' })).status).toBe(409);
    expect((await asAdmin('post', `${BASE}/${active.id}/status`, { to: 'ACTIVE' })).status).toBe(409);
    const reopen = await asAdmin('post', `${BASE}/${rejected.id}/status`, { to: 'PENDING_REVIEW' });
    expect(reopen.status).toBe(200);
    expect(reopen.body.data.statusReason).toBeNull();
  });
});

describe('F2-11 suspension hides a seller\'s products from the shop', () => {
  const original = process.env.MARKETPLACE_ENABLED;
  afterEach(() => {
    if (original === undefined) delete process.env.MARKETPLACE_ENABLED;
    else process.env.MARKETPLACE_ENABLED = original;
  });

  const shop = (method: 'get' | 'post', path: string, body?: unknown, extra: Record<string, string> = {}) => {
    const raw = body === undefined ? '' : JSON.stringify(body);
    const headers = signRequest({ keyId: KEY_ID, secret: SECRET, method: method.toUpperCase(), pathWithQuery: path, body: raw });
    let r = (request(app) as any)[method](path).set(headers);
    for (const [k, v] of Object.entries(extra)) r = r.set(k, v);
    if (body !== undefined) r = r.set('Content-Type', 'application/json').send(raw);
    return r;
  };
  const basket = (n: number) =>
    shop(
      'post',
      '/api/v1/ess/intakes',
      {
        kind: 'BASKET', externalReferenceId: `f211-${n}`, contact: { name: 'Priya Shah', phone: '+91 98200 11122' },
        consent: { privacy: true, noticeVersion: '2026-12-01' }, items: [{ type: 'PRODUCT', productId: 'out1-ac' }],
      },
      { 'Idempotency-Key': `f211-key-${n}-abcdefgh` },
    );

  it('suspend -> gone from list, page and basket check; reactivate -> back', async () => {
    process.env.MARKETPLACE_ENABLED = 'true';
    const s = outRow();
    db.sellers.push(s);
    // the product's embedded seller is the live sellers row, as the database join would return it
    const product: Row = { id: 'out1-ac', name: 'Dealer 1.5T Split', category: 'new_ac', price: 39000, mrp: 45000, in_stock: true, is_published: true, seller_id: s.id, display_order: 2 };
    Object.defineProperty(product, 'seller', { get: () => s, enumerable: true });
    db.ess_products.push(product);

    expect((await shop('get', '/api/v1/ess/products')).body.data.products.map((p: any) => p.id)).toEqual(['out1-ac']);
    expect((await shop('get', '/api/v1/ess/products/out1-ac')).status).toBe(200);

    const susp = await asAdmin('post', `${BASE}/${s.id}/status`, { to: 'SUSPENDED', reason: 'Complaints' });
    expect(susp.status).toBe(200);
    expect((await shop('get', '/api/v1/ess/products')).body.data.products).toEqual([]);
    expect((await shop('get', '/api/v1/ess/products/out1-ac')).status).toBe(404);
    const blocked = await basket(1);
    expect(blocked.status).toBe(422);
    expect(db.web_intakes).toHaveLength(0);

    const react = await asAdmin('post', `${BASE}/${s.id}/status`, { to: 'ACTIVE' });
    expect(react.status).toBe(200);
    expect((await shop('get', '/api/v1/ess/products')).body.data.products.map((p: any) => p.id)).toEqual(['out1-ac']);
    expect((await shop('get', '/api/v1/ess/products/out1-ac')).status).toBe(200);
    expect((await basket(2)).status).toBe(201);
  });
});

describe('database errors map to the right answer', () => {
  const actor: EssActor = { profileId: 'admin-user', email: null, name: 'Owner', roles: ['ESS_ADMIN'], isPysAdmin: true };

  it('sellers_guard 23514 -> 409; other 23514, 22P02, 23502, 22003 -> 422; 40001, 40P01 -> retryable 409', async () => {
    const s = outRow({ status: 'PENDING_REVIEW' });
    db.sellers.push(s);
    const cases: Array<[any, number, string?]> = [
      [{ code: '23514', message: 'sellers_guard: the first-party seller cannot leave ACTIVE' }, 409],
      [{ code: '23514', message: 'new row violates check constraint "sellers_phone_check"' }, 422],
      [{ code: '22P02', message: 'invalid input syntax' }, 422],
      [{ code: '23502', message: 'null value in column' }, 422],
      [{ code: '22003', message: 'out of range' }, 422],
      [{ code: '40001', message: 'could not serialize' }, 409, 'RETRYABLE_CONFLICT'],
      [{ code: '40P01', message: 'deadlock detected' }, 409, 'RETRYABLE_CONFLICT'],
    ];
    for (const [err, status, code] of cases) {
      writeError = err;
      const res = await asAdmin('post', `${BASE}/${s.id}/status`, { to: 'REJECTED', reason: 'No' });
      expect(res.status, err.code).toBe(status);
      if (code) expect(res.body.error.code).toBe(code);
      expect(JSON.stringify(res.body)).not.toContain('sellers_phone_check');
      expect(s.status).toBe('PENDING_REVIEW');
    }
  });

  it('a seller already created from the same request -> 409 INTAKE_ALREADY_CONVERTED', async () => {
    const intakeId = randomUUID();
    const first = await sellersService.create(actor, { kind: 'ALL' }, { sellerCode: 'FROM1', legalName: 'From Intake' }, { confirmDuplicateGstin: false, fromIntakeId: intakeId });
    expect(sellerRow(first.id).created_from_intake_id).toBe(intakeId);
    await expect(
      sellersService.create(actor, { kind: 'ALL' }, { sellerCode: 'FROM2', legalName: 'From Intake 2' }, { confirmDuplicateGstin: false, fromIntakeId: intakeId }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'INTAKE_ALREADY_CONVERTED' });
  });

  it('a status change that loses a race (status moved meanwhile) -> retryable 409, nothing written', async () => {
    const s = outRow({ status: 'PENDING_REVIEW' });
    db.sellers.push(s);
    const base = getSupabaseClient() as any;
    let moved = false;
    vi.mocked(getSupabaseClient).mockReturnValue({
      ...base,
      from: (t: string) => {
        const b = base.from(t);
        if (t === 'sellers' && !moved) {
          const origUpdate = b.update;
          b.update = (p: any) => {
            moved = true;
            s.status = 'REJECTED'; // another admin got there first
            return origUpdate(p);
          };
        }
        return b;
      },
    } as any);
    const res = await asAdmin('post', `${BASE}/${s.id}/status`, { to: 'ACTIVE' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('RETRYABLE_CONFLICT');
    expect(s.status).toBe('REJECTED');
    expect(actions('ESS_SELLER_STATUS_CHANGED')).toHaveLength(0);
  });

  /** Lets `change` run on the seller row just before the service's guarded write, as a concurrent request would. */
  const raceOnWrite = (s: Row, change: (s: Row) => void) => {
    const base = getSupabaseClient() as any;
    let fired = false;
    vi.mocked(getSupabaseClient).mockReturnValue({
      ...base,
      from: (t: string) => {
        const b = base.from(t);
        if (t === 'sellers') {
          const origUpdate = b.update;
          b.update = (p: any) => {
            if (!fired) {
              fired = true;
              change(s);
              s.updated_at = '2026-12-10T05:00:00.999999+00:00'; // the concurrent write moved it
            }
            return origUpdate(p);
          };
        }
        return b;
      },
    } as any);
  };

  it('activation loses to a PATCH that cleared the verification after the row was loaded -> 409, stays PENDING_REVIEW, no activity', async () => {
    const s = outRow({ status: 'PENDING_REVIEW' });
    db.sellers.push(s);
    raceOnWrite(s, (r) => Object.assign(r, { legal_name: 'Renamed Pvt Ltd', verification: null, verified_at: null, verified_by: null }));
    const res = await asAdmin('post', `${BASE}/${s.id}/status`, { to: 'ACTIVE' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('RETRYABLE_CONFLICT');
    expect(s.status).toBe('PENDING_REVIEW');
    expect(actions('ESS_SELLER_STATUS_CHANGED')).toHaveLength(0);
  });

  it('activation loses to a PATCH that blanked a required field after the load -> 409', async () => {
    const s = outRow({ status: 'PENDING_REVIEW' });
    db.sellers.push(s);
    raceOnWrite(s, (r) => Object.assign(r, { phone: null }));
    expect((await asAdmin('post', `${BASE}/${s.id}/status`, { to: 'ACTIVE' })).status).toBe(409);
    expect(s.status).toBe('PENDING_REVIEW');
  });

  it('recording a verification loses to an identity change after the load -> 409, verification not written, no activity', async () => {
    const s = outRow({ status: 'PENDING_REVIEW', verification: null, verified_at: null, verified_by: null, reverify_due_on: null });
    db.sellers.push(s);
    raceOnWrite(s, (r) => Object.assign(r, { legal_name: 'Renamed Pvt Ltd' }));
    const res = await asAdmin('post', `${BASE}/${s.id}/verification`, verificationBody);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('RETRYABLE_CONFLICT');
    expect(s.verification).toBeNull();
    expect(s.verified_by).toBeNull();
    expect(actions('ESS_SELLER_VERIFIED')).toHaveLength(0);
  });

  it('a PATCH loses to a concurrent change of the same row -> 409, no activity', async () => {
    const s = outRow({ status: 'PENDING_REVIEW' });
    db.sellers.push(s);
    raceOnWrite(s, (r) => Object.assign(r, { email: 'other@example.com' }));
    expect((await asStaff('patch', `${BASE}/${s.id}`, { phone: '+91 9444444444' })).status).toBe(409);
    expect(s.phone).toBe('+91 9000000001');
    expect(actions('ESS_SELLER_UPDATED')).toHaveLength(0);
  });

  it('every successful write sets updated_at to a new value', async () => {
    const s = outRow({ status: 'PENDING_REVIEW', verification: null, verified_at: null });
    db.sellers.push(s);
    let before = s.updated_at;
    await asAdmin('post', `${BASE}/${s.id}/verification`, verificationBody);
    expect(s.updated_at).not.toBe(before);
    before = s.updated_at;
    await new Promise((r) => setTimeout(r, 5));
    await asAdmin('patch', `${BASE}/${s.id}`, { returnPolicy: '30 days' });
    expect(s.updated_at).not.toBe(before);
    before = s.updated_at;
    await new Promise((r) => setTimeout(r, 5));
    await asAdmin('post', `${BASE}/${s.id}/status`, { to: 'ACTIVE' });
    expect(s.status).toBe('ACTIVE');
    expect(s.updated_at).not.toBe(before);
  });
});

describe('F7 create a seller from a dealer request (Task 12a)', () => {
  const FROM = `${BASE}/from-request`;
  const intakeRow = (over: Row = {}): Row => ({
    id: randomUUID(), intake_number: 'WEB-2026-000042', tracking_code: 'TRK-SECRET', kind: 'SELLER_INTEREST', status: 'PENDING_REVIEW',
    contact_name: 'Ramesh Dealer', contact_phone: '+91 9000000042', contact_email: 'ramesh@example.com', area: 'Thane', address_line: '12 Secret Street',
    city: 'Thane', pincode: '400601', message: 'Cool Air Traders, GSTIN 27AAAAA0000A1Z5, we sell split ACs', ...over,
  });
  const seed = (over: Row = {}) => {
    const row = intakeRow(over);
    db.web_intakes.push(row);
    return row;
  };
  const dealer = { sellerCode: 'DLR1', legalName: 'Cool Air Traders Pvt Ltd' };

  it('F7-01 POST creates a PENDING_REVIEW seller linked to the request, with the activity row', async () => {
    const intake = seed();
    const res = await asAdmin('post', `${FROM}/${intake.id}`, { ...dealer, phone: '+91 9000000042', email: 'ramesh@example.com' });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ code: 'DLR1', status: 'PENDING_REVIEW', isFirstParty: false, createdFromIntakeId: intake.id });
    const row = sellerRow(res.body.data.id);
    expect(row).toMatchObject({ status: 'PENDING_REVIEW', created_from_intake_id: intake.id, is_first_party: false });
    expect(actions('ESS_SELLER_CREATED')).toHaveLength(1);
    expect(actions('ESS_SELLER_CREATED')[0]).toMatchObject({
      entity_type: 'ESS_SELLER', entity_id: res.body.data.id, actor_profile_id: 'admin-user', details: { fromIntakeId: intake.id },
    });
  });

  it('F7-01 an APPROVED request may also become a seller', async () => {
    const intake = seed({ status: 'APPROVED' });
    expect((await asAdmin('post', `${FROM}/${intake.id}`, dealer)).status).toBe(201);
  });

  it('F7-02 the second time -> 409 INTAKE_ALREADY_CONVERTED (pre-check), no second seller', async () => {
    const intake = seed();
    expect((await asAdmin('post', `${FROM}/${intake.id}`, dealer)).status).toBe(201);
    const again = await asAdmin('post', `${FROM}/${intake.id}`, { sellerCode: 'DLR2', legalName: 'Another Name' });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('INTAKE_ALREADY_CONVERTED');
    expect(again.body.error.message).toBe('A seller was already created from this request');
    expect(db.sellers.filter((s) => s.created_from_intake_id === intake.id)).toHaveLength(1);
    expect((await asAdmin('get', `${FROM}/${intake.id}`)).status).toBe(409);
  });

  it('F7-02 the race path: the unique column answers 23505 -> the same 409, nothing leaks', async () => {
    const intake = seed();
    writeError = {
      code: '23505', message: 'duplicate key value violates unique constraint "sellers_created_from_intake_id_key"',
      details: 'Key (created_from_intake_id)=(secret) already exists.',
    };
    const res = await asAdmin('post', `${FROM}/${intake.id}`, dealer);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INTAKE_ALREADY_CONVERTED');
    expect(JSON.stringify(res.body)).not.toMatch(/duplicate key|constraint|secret/);
    expect(actions('ESS_SELLER_CREATED')).toHaveLength(0);
  });

  it('F7-02 wrong kind or status -> 409 with the right words; allowed statuses pass', async () => {
    for (const kind of ['CONTACT', 'BASKET', 'SERVICE_BOOKING']) {
      const r = await asAdmin('post', `${FROM}/${seed({ kind }).id}`, dealer);
      expect(r.status, kind).toBe(409);
      expect(r.body.error.message).toBe('This request is not a seller request.');
    }
    for (const status of ['SPAM', 'REJECTED', 'DUPLICATE', 'WITHDRAWN', 'IMPORTED_ARCHIVE']) {
      const intake = seed({ status });
      const r = await asAdmin('post', `${FROM}/${intake.id}`, dealer);
      expect(r.status, status).toBe(409);
      expect(r.body.error.message).toBe('This request cannot become a seller.');
      expect((await asAdmin('get', `${FROM}/${intake.id}`)).status, `GET ${status}`).toBe(409);
    }
    expect(db.sellers).toHaveLength(1); // only ESS
    // the kind is checked before the status
    const both = await asAdmin('post', `${FROM}/${seed({ kind: 'CONTACT', status: 'SPAM' }).id}`, dealer);
    expect(both.body.error.message).toBe('This request is not a seller request.');
  });

  it('F7-02 unknown request -> 404; not a uuid -> 422; nothing written', async () => {
    const missing = await asAdmin('post', `${FROM}/${randomUUID()}`, dealer);
    expect(missing.status).toBe(404);
    expect((await asAdmin('get', `${FROM}/${randomUUID()}`)).status).toBe(404);
    const bad = await asAdmin('post', `${FROM}/not-a-uuid`, dealer);
    expect(bad.status).toBe(422);
    expect((await asAdmin('get', `${FROM}/not-a-uuid`)).status).toBe(422);
    expect(db.sellers).toHaveLength(1);
  });

  it('a fromIntakeId (or any unknown key) in the body is refused 422; the id comes only from the path', async () => {
    const intake = seed();
    const other = seed({ intake_number: 'WEB-2026-000043' });
    for (const extra of [{ fromIntakeId: other.id }, { createdFromIntakeId: other.id }, { status: 'ACTIVE' }]) {
      const res = await asAdmin('post', `${FROM}/${intake.id}`, { ...dealer, ...extra });
      expect(res.status, JSON.stringify(extra)).toBe(422);
    }
    expect(db.sellers).toHaveLength(1);
  });

  it('a duplicate GSTIN still needs confirmDuplicateGstin on this route', async () => {
    db.sellers.push(outRow());
    const intake = seed();
    const body = { ...dealer, gstin: OUT_GSTIN };
    const warn = await asAdmin('post', `${FROM}/${intake.id}`, body);
    expect(warn.status).toBe(409);
    expect(warn.body.error.code).toBe('DUPLICATE_GSTIN');
    expect((await asAdmin('post', `${FROM}/${intake.id}`, { ...body, confirmDuplicateGstin: true })).status).toBe(201);
  });

  it('GET pre-fill returns exactly the agreed keys and nothing else of the request', async () => {
    const intake = seed();
    const res = await asAdmin('get', `${FROM}/${intake.id}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      intakeId: intake.id, intakeNumber: 'WEB-2026-000042', status: 'PENDING_REVIEW',
      contact: { name: 'Ramesh Dealer', phone: '+91 9000000042', email: 'ramesh@example.com' },
      message: 'Cool Air Traders, GSTIN 27AAAAA0000A1Z5, we sell split ACs',
    });
    expect(JSON.stringify(res.body)).not.toMatch(/TRK-SECRET|Secret Street|400601/);
  });

  it('GET pre-fill: email and message are null when absent', async () => {
    const intake = seed({ contact_email: null, message: null });
    const res = await asAdmin('get', `${FROM}/${intake.id}`);
    expect(res.body.data.contact.email).toBeNull();
    expect(res.body.data.message).toBeNull();
    expect(Object.keys(res.body.data).sort()).toEqual(['contact', 'intakeId', 'intakeNumber', 'message', 'status']);
    expect(Object.keys(res.body.data.contact).sort()).toEqual(['email', 'name', 'phone']);
  });

  it('GET /sellers/from-request/:id is not swallowed by GET /sellers/:id', async () => {
    const intake = seed();
    const res = await asAdmin('get', `${FROM}/${intake.id}`);
    expect(res.body.data).toHaveProperty('intakeNumber');
  });

  it('ESS Staff gets 403 on both routes and nothing is created; unsigned or no session -> 401', async () => {
    const intake = seed();
    expect((await asStaff('get', `${FROM}/${intake.id}`)).status).toBe(403);
    const post = await asStaff('post', `${FROM}/${intake.id}`, dealer);
    expect(post.status).toBe(403);
    expect(db.sellers).toHaveLength(1);
    expect((await signed('get', `${FROM}/${intake.id}`, null)).status).toBe(401);
    expect((await signed('post', `${FROM}/${intake.id}`, null, dealer)).status).toBe(401);
    expect((await request(app).get(`${FROM}/${intake.id}`)).status).toBe(401);
  });
});
