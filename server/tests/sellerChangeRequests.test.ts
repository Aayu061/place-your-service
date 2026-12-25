import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import app from '../src/app.js';
import { getSupabaseClient } from '../src/lib/supabase.js';
import { integrationService } from '../src/services/integration.service.js';
import { CHANGE_FIELDS } from '../src/services/marketplace/sellerChangeRequests.service.js';
import { TOKENS, installSellerDb, signedSend, type Row, type SellerFake } from './helpers/sellerFakeDb.js';

vi.mock('../src/lib/supabase.js', () => ({ getSupabaseClient: vi.fn() }));

/** S14 R2.4 Task 4: GET /company, GET and POST /change-requests (/api/v1/ess/seller). */

const WAITING = 'You already have a request waiting for ESS.';
const NOTHING = 'Change at least one detail.';

let fake: SellerFake;
let db: SellerFake['db'];
const seller = (id: string) => db.sellers.find((s) => s.id === id)!;

beforeEach(() => {
  vi.stubEnv('SELLER_PORTAL_ENABLED', 'true');
  fake = installSellerDb();
  db = fake.db;
  integrationService.clearCache();
  // sel-1: a complete ACTIVE seller, with the columns an answer must never show
  Object.assign(seller('sel-1'), {
    gstin: '27AAAAA0000A1Z5', address: '1 MG Road, Thane', phone: '9820000001', email: 'shop@acme.test',
    grievance_officer_name: 'Ravi', grievance_officer_email: null, grievance_officer_phone: '9820000002',
    return_policy: 'Seven days', status_reason: 'INTERNAL-REASON', agreement_accepted_on: '2026-01-15',
    verification: { note: 'INTERNAL-CHECK' }, verified_by: 'u-ess', verified_at: '2026-01-16T00:00:00Z',
  });
  // a second MEMBER of sel-1 past the first password
  db.seller_users.find((u) => u.id === 'su-2')!.must_change_password = false;
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const ROOT = '/api/v1/ess/seller';
const get = (path: string, token: string = TOKENS.owner) => signedSend('GET', `${ROOT}${path}`, app, request, { token });
const post = (body: unknown, token: string = TOKENS.owner) => signedSend('POST', `${ROOT}/change-requests`, app, request, { token, body });
const ask = (changes: Row, token?: string) => post({ changes }, token);
const stored = () => db.seller_change_requests as Row[];
const logs = () => db.activity_logs.filter((l) => l.action === 'SELLER_CHANGE_REQUESTED');
const SECRETS = /INTERNAL-|2026-01-1|u-ess|verification|statusReason|status_reason|agreement|reviewed|requested_by|seller_id|sellerId/;

describe('GET /company', () => {
  it('OWNER: the ten details, canRequest true, nothing waiting', async () => {
    const res = await get('/company');
    expect(res.status, res.text).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.data).toEqual({
      company: {
        legalName: 'Acme Traders Pvt Ltd', tradeName: 'Acme', gstin: '27AAAAA0000A1Z5', address: '1 MG Road, Thane', phone: '9820000001',
        email: 'shop@acme.test', grievanceOfficerName: 'Ravi', grievanceOfficerEmail: null, grievanceOfficerPhone: '9820000002',
        returnPolicy: 'Seven days',
      },
      canRequest: true,
      pending: null,
    });
    expect(Object.keys(res.body.data.company)).toEqual([...CHANGE_FIELDS]);
  });

  it('MEMBER: GET 200 with canRequest false, POST 403 OWNER_ONLY', async () => {
    const res = await get('/company', TOKENS.fresh);
    expect(res.status, res.text).toBe(200);
    expect(res.body.data.canRequest).toBe(false);
    const sent = await ask({ phone: '9000000000' }, TOKENS.fresh);
    expect(sent.status).toBe(403);
    expect(sent.body.error).toMatchObject({ code: 'OWNER_ONLY', message: 'Only the owner login can ask for this change.' });
    expect(stored()).toEqual([]);
    expect(logs()).toEqual([]);
  });

  it('suspended: GET 200 with canRequest false, POST 403', async () => {
    const res = await get('/company', TOKENS.suspended);
    expect(res.status, res.text).toBe(200);
    expect(res.body.data.canRequest).toBe(false);
    expect(res.body.data.company.legalName).toBe('Other Co');
    expect(res.body.data.company.gstin).toBeNull();
    const sent = await ask({ phone: '9000000000' }, TOKENS.suspended);
    expect(sent.status).toBe(403);
    expect(sent.body.error.message).toBe('Your seller account is suspended.');
    expect(stored()).toEqual([]);
  });
});

describe('POST /change-requests', () => {
  it('line endings are no change: CRLF and LF count as the same text', async () => {
    Object.assign(seller('sel-1'), { address: '1 MG Road\r\nThane', return_policy: 'Seven days\nwith bill' });
    const res = await ask({ address: '1 MG Road\nThane', returnPolicy: 'Seven days\r\nwith bill' });
    expect(res.status, res.text).toBe(422);
    expect(res.body.error.message).toBe(NOTHING);
    expect(stored()).toEqual([]);
  });

  it('a multi-line value is stored with LF, and so is its base', async () => {
    seller('sel-1').address = '1 MG Road\r\nThane';
    const res = await ask({ address: '2 MG Road\r\nThane' });
    expect(res.status, res.text).toBe(201);
    expect(stored()[0].payload).toEqual({ address: '2 MG Road\nThane' });
    expect(stored()[0].base).toEqual({ address: '1 MG Road\nThane' });
    expect((await get('/company')).body.data.company.address).toBe('1 MG Road\nThane');
  });

  it('a stored GSTIN that is not valid cannot be emptied', async () => {
    seller('sel-1').gstin = 'NOT-A-GSTIN';
    const res = await ask({ gstin: '' });
    expect(res.status, res.text).toBe(422);
    expect(res.body.error.details).toEqual([{ field: 'changes.gstin', message: 'A valid GSTIN (format and state code) is required', code: 'required' }]);
    expect(stored()).toEqual([]);
  });

  it('a suspended MEMBER is told the account is suspended, not OWNER_ONLY', async () => {
    db.seller_users.find((u) => u.id === 'su-3')!.role = 'MEMBER';
    const res = await ask({ phone: '9000000000' }, TOKENS.suspended);
    expect(res.status, res.text).toBe(403);
    expect(res.body.error).toMatchObject({ code: 'FORBIDDEN', message: 'Your seller account is suspended.' });
    expect(stored()).toEqual([]);
  });

  it('OWNER: stores only fields that differ, with base = the current values; activity SELLER_CHANGE_REQUESTED holds field names, no values', async () => {
    const before = structuredClone(seller('sel-1'));
    const res = await ask({ phone: ' 9111111111 ', tradeName: 'Acme', grievanceOfficerEmail: 'help@acme.test', returnPolicy: 'Ten days' });
    expect(res.status, res.text).toBe(201);
    expect(stored()).toHaveLength(1);
    expect(stored()[0]).toMatchObject({ seller_id: 'sel-1', requested_by: 'u-owner', status: 'PENDING' });
    expect(stored()[0].payload).toEqual({ phone: '9111111111', grievanceOfficerEmail: 'help@acme.test', returnPolicy: 'Ten days' });
    expect(stored()[0].base).toEqual({ phone: '9820000001', grievanceOfficerEmail: null, returnPolicy: 'Seven days' });
    expect(res.body.data.request).toEqual({
      id: stored()[0].id,
      status: 'PENDING',
      changes: [
        { field: 'phone', from: '9820000001', to: '9111111111' },
        { field: 'grievanceOfficerEmail', from: null, to: 'help@acme.test' },
        { field: 'returnPolicy', from: 'Seven days', to: 'Ten days' },
      ],
      at: stored()[0].created_at,
      decidedAt: null,
      reason: null,
    });
    // nothing changes on the seller until ESS decides
    expect(seller('sel-1')).toEqual(before);
    expect(logs()).toHaveLength(1);
    expect(logs()[0]).toMatchObject({ actor_profile_id: 'u-owner', actor_kind: 'SELLER', seller_id: 'sel-1', entity_id: stored()[0].id });
    expect(logs()[0].details).toEqual({ fields: ['phone', 'grievanceOfficerEmail', 'returnPolicy'] });
    expect(JSON.stringify(logs()[0])).not.toMatch(/9111111111|9820000001|help@acme|days/);

    const company = await get('/company');
    expect(company.body.data.canRequest).toBe(false);
    expect(company.body.data.pending).toEqual(res.body.data.request);
    // a MEMBER sees the waiting request too
    expect((await get('/company', TOKENS.fresh)).body.data.pending).toEqual(res.body.data.request);
    const activity = await get('/activity');
    expect(activity.body.data.items[0]).toMatchObject({ who: 'YOU', action: 'SELLER_CHANGE_REQUESTED', detail: 'phone, grievanceOfficerEmail, returnPolicy' });
  });

  it('a detail cleared that the seller may do without is stored as null; the GSTIN is stored upper case', async () => {
    const res = await ask({ tradeName: '  ', gstin: ' 27bbbbb1111b1z5 ' });
    expect(res.status, res.text).toBe(201);
    expect(stored()[0].payload).toEqual({ tradeName: null, gstin: '27BBBBB1111B1Z5' });
    expect(stored()[0].base).toEqual({ tradeName: 'Acme', gstin: '27AAAAA0000A1Z5' });
  });

  it.each([
    ['the current values', { legalName: 'Acme Traders Pvt Ltd', gstin: '27aaaaa0000a1z5', grievanceOfficerEmail: '' }],
    ['no field at all', {}],
  ])('nothing differs (%s) -> 422 "Change at least one detail."', async (_what, changes) => {
    const res = await ask(changes);
    expect(res.status).toBe(422);
    expect(JSON.stringify(res.body.error)).toContain(NOTHING);
    expect(stored()).toEqual([]);
    expect(logs()).toEqual([]);
  });

  it.each(['status', 'sellerCode', 'agreementAcceptedOn', 'isFirstParty', 'sellerId'])('%s in the body -> 422', async (key) => {
    const value = key === 'isFirstParty' ? true : key === 'sellerId' ? 'sel-5' : key === 'status' ? 'ACTIVE' : '2026-01-01';
    for (const body of [{ changes: { phone: '9111111111', [key]: value } }, { changes: { phone: '9111111111' }, [key]: value }]) {
      const res = await post(body);
      expect(res.status, JSON.stringify(body)).toBe(422);
    }
    expect(stored()).toEqual([]);
  });

  it('no changes object, a value the seller rules refuse, or a null legal name -> 422 on the field', async () => {
    expect((await post({})).status).toBe(422);
    for (const [field, value] of [['legalName', null], ['legalName', 'A'], ['gstin', '123'], ['phone', '1'.repeat(21)], ['returnPolicy', 'x'.repeat(2001)]] as const) {
      const res = await ask({ [field]: value });
      expect(res.status, field).toBe(422);
      expect(res.body.error.details[0].field).toBe(`changes.${field}`);
    }
    expect(stored()).toEqual([]);
  });

  it.each([
    [{ address: '' }, 'address', 'Address is required'],
    [{ gstin: null }, 'gstin', 'A valid GSTIN (format and state code) is required'],
    [{ grievanceOfficerPhone: '' }, 'grievanceOfficerPhone', 'Grievance officer phone or email is required'],
    [{ returnPolicy: '' }, 'returnPolicy', 'Return policy is required'],
  ])('emptying a detail an active seller must keep (%j) -> 422 naming the field', async (changes, field, message) => {
    const res = await ask(changes);
    expect(res.status, res.text).toBe(422);
    expect(res.body.error.message).toBe('An active seller must keep its required details');
    expect(res.body.error.details).toEqual([{ field: `changes.${field}`, message, code: 'required' }]);
    expect(stored()).toEqual([]);
    expect(logs()).toEqual([]);
  });

  it('a detail that was already missing does not block another change', async () => {
    seller('sel-1').return_policy = null;
    const res = await ask({ phone: '9111111111' });
    expect(res.status, res.text).toBe(201);
  });

  it('a GSTIN another seller has -> 201; the answer does not say so', async () => {
    seller('sel-5').gstin = '27CCCCC2222C1Z5';
    const res = await ask({ gstin: '27CCCCC2222C1Z5' });
    expect(res.status, res.text).toBe(201);
    expect(res.text).not.toMatch(/SEL-0005|Bright|DUPLICATE|already/i);
    expect(Object.keys(res.body.data.request)).toEqual(['id', 'status', 'changes', 'at', 'decidedAt', 'reason']);
  });

  it('a second open request -> 409 "You already have a request waiting for ESS.", from the check', async () => {
    expect((await ask({ phone: '9111111111' })).status).toBe(201);
    const res = await ask({ phone: '9222222222' });
    expect(res.status).toBe(409);
    expect(res.body.error.message).toBe(WAITING);
    expect(stored()).toHaveLength(1);
    expect(logs()).toHaveLength(1);
  });

  it('... and from the database\'s 23505 when two arrive at once', async () => {
    const client: any = vi.mocked(getSupabaseClient)();
    // the check finds nothing (the other request is not committed yet); the insert then hits the unique index
    vi.mocked(getSupabaseClient).mockReturnValue({
      ...client,
      from: (t: string) => {
        const q = client.from(t);
        if (t === 'seller_change_requests') {
          const { insert, maybeSingle } = q;
          let inserting = false;
          q.insert = (p: unknown) => ((inserting = true), insert(p));
          // only the look-up finds nothing; the insert (read back with single()) answers as the database
          q.maybeSingle = async () => (inserting ? maybeSingle() : { data: null, error: null });
        }
        return q;
      },
    });
    stored().push({ id: 'req-other', seller_id: 'sel-1', status: 'PENDING', payload: {}, base: {} });
    const res = await ask({ phone: '9111111111' });
    expect(res.status, res.text).toBe(409);
    expect(res.body.error.message).toBe(WAITING);
    expect(logs()).toEqual([]);
  });

  it('after ESS decided the last one, a new one may be sent', async () => {
    stored().push({ id: 'req-old', seller_id: 'sel-1', status: 'REJECTED', payload: { phone: '1' }, base: { phone: null }, reason: 'No', created_at: '2026-12-01T00:00:00Z' });
    expect((await ask({ phone: '9111111111' })).status).toBe(201);
  });
});

describe('GET /change-requests', () => {
  const old = (n: number, over: Row = {}): Row => ({
    id: `req-${String(n).padStart(2, '0')}`, seller_id: 'sel-1', requested_by: 'u-owner', status: 'REJECTED',
    payload: { phone: `p${n}` }, base: { phone: null }, reviewed_by: 'u-ess', reviewed_at: '2026-12-05T00:00:00Z', reason: 'Call us',
    created_at: `2026-12-01T00:00:${String(n).padStart(2, '0')}Z`, ...over,
  });

  it('this seller\'s requests only, newest first, 20 a page, without the reviewer', async () => {
    for (let n = 1; n <= 21; n++) stored().push(old(n));
    stored().push(old(99, { id: 'req-other', seller_id: 'sel-5' }));
    const first = await get('/change-requests');
    expect(first.status, first.text).toBe(200);
    expect(first.body.data).toMatchObject({ page: 1, hasMore: true });
    expect(first.body.data.requests).toHaveLength(20);
    expect(first.body.data.requests[0]).toEqual({
      id: 'req-21', status: 'REJECTED', changes: [{ field: 'phone', from: null, to: 'p21' }],
      at: '2026-12-01T00:00:21Z', decidedAt: '2026-12-05T00:00:00Z', reason: 'Call us',
    });
    expect(first.text).not.toMatch(/u-ess|u-owner|req-other/);
    const second = await get('/change-requests?page=2&sellerId=sel-5');
    expect(second.body.data).toMatchObject({ page: 2, hasMore: false });
    expect(second.body.data.requests.map((r: Row) => r.id)).toEqual(['req-01']);
  });

  it('a MEMBER and a suspended seller may read; a bad page is 422', async () => {
    expect((await get('/change-requests', TOKENS.fresh)).status).toBe(200);
    expect((await get('/change-requests', TOKENS.suspended)).body.data).toEqual({ requests: [], page: 1, hasMore: false });
    expect((await get('/change-requests?page=0')).status).toBe(422);
  });
});

describe('what the answers never hold', () => {
  it('the answers hold no verification, status reason, agreement date or reviewer', async () => {
    const sent = await ask({ phone: '9111111111' });
    for (const res of [sent, await get('/company'), await get('/change-requests')]) {
      expect(res.status).toBeLessThan(300);
      expect(res.text).not.toMatch(SECRETS);
    }
  });
});

describe('the fake apply_seller_change_request answers as the database function', () => {
  const apply = (p_request: string, p_seller_updated_at: string | null, p_updates: unknown = {}) =>
    fake.rpc('apply_seller_change_request', { p_request, p_actor: 'u-ess', p_seller_updated_at, p_updates });

  it('unknown, changed seller, bad key, then applied once', async () => {
    seller('sel-1').updated_at = 't1';
    stored().push({ id: 'req-1', seller_id: 'sel-1', status: 'PENDING', payload: {}, base: {} });
    expect((await apply('req-x', 't1')).error.message).toMatch(/^REQUEST_NOT_FOUND/);
    expect((await apply('req-1', 't0')).error.message).toMatch(/^SELLER_CHANGED/);
    expect((await apply('req-1', 't1', { status: 'ACTIVE' })).error.message).toMatch(/^INVALID_PAYLOAD/);
    expect((await apply('req-1', 't1', { legal_name: null })).error.code).toBe('23502');
    expect((await apply('req-1', 't1', { phone: '9' })).error).toBeNull();
    expect(seller('sel-1').phone).toBe('9');
    expect(seller('sel-1').updated_at).not.toBe('t1');
    expect(stored()[0]).toMatchObject({ status: 'APPLIED', reviewed_by: 'u-ess' });
    expect((await apply('req-1', 't1')).error.message).toMatch(/^NOT_PENDING/);
  });
});
