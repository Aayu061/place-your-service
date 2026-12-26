import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import app from '../src/app.js';
import { integrationService } from '../src/services/integration.service.js';
import { enquiriesService } from '../src/services/marketplace/enquiries.service.js';
import { listingsService, staffListingActor } from '../src/services/marketplace/listings.service.js';
import { sellersService } from '../src/services/marketplace/sellers.service.js';
import type { EssActor } from '../src/middleware/essActor.js';
import type { SellerScope } from '../src/services/marketplace/scope.js';
import { LISTING, TOKENS, installSellerDb, signedSend, type Row, type SellerFake } from './helpers/sellerFakeDb.js';

vi.mock('../src/lib/supabase.js', () => ({ getSupabaseClient: vi.fn() }));

/** S14 R2.4 Task 2: staff log rows carry the seller id, and GET /ess/seller/activity. */

const ALL: SellerScope = { kind: 'ALL' };
const STAFF: EssActor = { profileId: 'u-ess', email: null, name: 'ESS Staff', roles: ['ESS_STAFF'], isPysAdmin: false };
const ADMIN: EssActor = { ...STAFF, roles: ['ESS_ADMIN'] };
const PYS_ADMIN: EssActor = { ...ADMIN, isPysAdmin: true };
const asStaff = staffListingActor(STAFF);

let fake: SellerFake;
let db: SellerFake['db'];
beforeEach(() => {
  vi.stubEnv('SELLER_PORTAL_ENABLED', 'true');
  fake = installSellerDb();
  db = fake.db;
  integrationService.clearCache();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const intake = (id: string, number: string): Row => ({
  id, intake_number: number, status: 'APPROVED', contact_name: 'Priya Customer', contact_phone: '9820011122', contact_email: null,
  area: null, city: 'Thane', pincode: '400703', message: null, created_at: '2026-12-01T05:00:00Z', reviewed_at: '2026-12-01T06:00:00Z',
});
const line = (id: string, intakeId: string, sellerId: string, over: Row = {}): Row => ({
  id, intake_id: intakeId, line_no: 1, item_type: 'PRODUCT', product_id: LISTING.acmeProduct, seller_id: sellerId, item_name: 'Acme Split 1.5T',
  quantity: 1, notes: null, line_status: 'QUOTE_PENDING', price_snapshot: null, quote_total: null, quote_note: null, quoted_at: null,
  seller_notified_at: '2026-12-01T07:00:00Z', close_reason: null, close_note: null, intake: intake(intakeId, `WEB-${intakeId}`), ...over,
});

let n = 0;
/** A seeded activity row of sel-1; `at` counts up, so a later call is newer. */
function row(action: string, over: Row = {}): Row {
  n += 1;
  const made: Row = {
    id: `act-${String(n).padStart(4, '0')}`, created_at: `2026-12-10T10:00:${String(n % 60).padStart(2, '0')}.${String(n).padStart(6, '0')}+00:00`,
    action, entity_type: 'ESS_PRODUCT', entity_id: null, details: {}, actor_profile_id: 'u-ess', actor_kind: 'ESS_STAFF', seller_id: 'sel-1',
    ip_address: '203.0.113.9', ...over,
  };
  db.activity_logs.push(made);
  return made;
}

const get = (query = '', token: string = TOKENS.owner) => signedSend('GET', `/api/v1/ess/seller/activity${query}`, app, request, { token });
const items = async (query = '', token: string = TOKENS.owner) => {
  const res = await get(query, token);
  expect(res.status, res.text).toBe(200);
  return res.body.data.items as Row[];
};
const logOf = (action: string) => db.activity_logs.filter((l) => l.action === action);

describe('staff rows carry the seller id', () => {
  const withRpc = () => {
    const base = fake.rpc.getMockImplementation()!;
    fake.rpc.mockImplementation(async (fn: string, args: any) => {
      if (fn === 'approve_ess_product_revision') return { data: { productId: LISTING.acmeProduct }, error: null };
      if (fn === 'reject_ess_product_revision') return { data: null, error: null };
      return base(fn, args);
    });
  };
  const submitted = (id: string, author = 'STAFF') => {
    db.ess_product_revisions.push({
      id, product_id: LISTING.acmeProduct, seller_id: 'sel-1', kind: 'CHANGE', payload: { price: 39000 }, status: 'SUBMITTED', base_updated_at: null,
      before: null, author_kind: author, created_by: 'u-ess', reviewed_at: null, reviewed_by: null, review_reason: null, updated_at: 'r-1',
    });
  };
  const carries = (actions: string[], kind = 'ESS_STAFF', sellerId = 'sel-1') => {
    for (const a of actions) {
      expect(logOf(a), a).toHaveLength(1);
      expect(logOf(a)[0], a).toMatchObject({ seller_id: sellerId, actor_kind: kind });
    }
  };

  it('draft, submit, withdraw, stock, take-down, put-back and display order', async () => {
    const draft = await listingsService.createChangeDraft(asStaff, ALL, LISTING.acmeProduct, { price: 39000 });
    await listingsService.submit(asStaff, ALL, draft.id);
    await listingsService.withdraw(asStaff, ALL, draft.id);
    const stock = await listingsService.setStock(asStaff, ALL, LISTING.acmeProduct, 2);
    const down = await listingsService.setPublished(asStaff, ALL, LISTING.acmeProduct, false);
    await listingsService.setPublished(asStaff, ALL, LISTING.acmeProduct, true);
    const order = await listingsService.setDisplayOrder(ADMIN, LISTING.acmeProduct, 3);
    carries(['ESS_LISTING_DRAFTED', 'ESS_LISTING_SUBMITTED', 'ESS_LISTING_WITHDRAWN', 'ESS_PRODUCT_STOCK_SET', 'ESS_PRODUCT_TAKEN_DOWN', 'ESS_PRODUCT_PUT_BACK', 'ESS_PRODUCT_DISPLAY_ORDER_SET']);
    // the seller id stays inside the service: the answers of the immediate changes are unchanged
    for (const out of [stock, down, order]) expect(out).not.toHaveProperty('sellerId');
  });

  it('approve, reject and close draft; a PYS Admin is PYS_STAFF', async () => {
    withRpc();
    submitted('0a000000-0000-4000-8000-0000000000a1');
    await listingsService.approve(ADMIN, '0a000000-0000-4000-8000-0000000000a1', 'r-1');
    carries(['ESS_LISTING_APPROVED']);
    await listingsService.reject(PYS_ADMIN, '0a000000-0000-4000-8000-0000000000a1', 'Wrong price', 'r-1');
    carries(['ESS_LISTING_REJECTED'], 'PYS_STAFF');
    db.ess_product_revisions = db.ess_product_revisions.filter((r) => r.status !== 'SUBMITTED');
    submitted('0a000000-0000-4000-8000-0000000000a2', 'SELLER');
    db.ess_product_revisions.at(-1)!.status = 'DRAFT';
    await listingsService.closeDraft(ADMIN, '0a000000-0000-4000-8000-0000000000a2', 'Abandoned', db.ess_product_revisions.at(-1)!.updated_at);
    carries(['ESS_LISTING_CLOSED']);
  });

  it('quote, requote, note, close and hand-over of an enquiry line', async () => {
    db.web_intake_items = [line('l-1', 'in-1', 'sel-1'), line('l-2', 'in-2', 'sel-1', { seller_notified_at: null })];
    await enquiriesService.handoverEnquiry(asStaff, ALL, 'l-2');
    await enquiriesService.quoteEnquiry(asStaff, ALL, 'l-1', { total: 39000 });
    await enquiriesService.quoteEnquiry(asStaff, ALL, 'l-1', { total: 38000 });
    await enquiriesService.setEnquiryNote(asStaff, ALL, 'l-1', 'chasing');
    await enquiriesService.closeEnquiry(asStaff, ALL, 'l-1', { result: 'SOLD' });
    carries(['ESS_ENQUIRY_HANDED_OVER', 'ESS_ENQUIRY_QUOTED', 'ESS_ENQUIRY_REQUOTED', 'ESS_ENQUIRY_NOTED', 'ESS_ENQUIRY_CLOSED']);
    const seen = await items();
    expect(seen.map((i) => [i.action, i.subject, i.detail]).sort()).toEqual([
      ['ESS_ENQUIRY_CLOSED', 'WEB-in-1', 'SOLD'],
      ['ESS_ENQUIRY_HANDED_OVER', 'WEB-in-2', null],
      ['ESS_ENQUIRY_QUOTED', 'WEB-in-1', '39000'],
      ['ESS_ENQUIRY_REQUOTED', 'WEB-in-1', '38000'],
    ]);
  });

  it('seller status and identity changes', async () => {
    Object.assign(db.sellers.find((s) => s.id === 'sel-2')!, { address: 'Old' });
    await sellersService.update(ADMIN, ALL, 'sel-2', { address: 'New address' });
    await sellersService.changeStatus(PYS_ADMIN, ALL, 'sel-1', 'SUSPENDED', 'Complaints');
    expect(logOf('ESS_SELLER_UPDATED')[0]).toMatchObject({ seller_id: 'sel-2', actor_kind: 'ESS_STAFF' });
    expect(logOf('ESS_SELLER_STATUS_CHANGED')[0]).toMatchObject({ seller_id: 'sel-1', actor_kind: 'PYS_STAFF' });
    expect((await items()).map((i) => [i.action, i.detail])).toEqual([['ESS_SELLER_STATUS_CHANGED', 'SUSPENDED']]);
    expect((await items('', TOKENS.suspended)).map((i) => [i.action, i.detail])).toEqual([['ESS_SELLER_UPDATED', 'address']]);
  });

  it('staff close a line that was never handed over -> no seller id on the row; the seller sees nothing', async () => {
    db.web_intake_items = [line('l-1', 'in-1', 'sel-1', { seller_notified_at: null })];
    await enquiriesService.setEnquiryNote(asStaff, ALL, 'l-1', 'chasing');
    await enquiriesService.closeEnquiry(asStaff, ALL, 'l-1', { result: 'NOT_TAKEN', reason: 'OTHER' });
    for (const l of db.activity_logs) {
      expect(l).not.toHaveProperty('seller_id');
      expect(l).toMatchObject({ actor_kind: 'ESS_STAFF' });
    }
    expect(await items()).toEqual([]);
  });

  it('staff work on an ESS (first-party) listing carries the ESS seller id and is seen by no outside seller', async () => {
    db.ess_products.push({ ...db.ess_products[0], id: 'ess-own', seller_id: 'sel-ess', name: 'ESS Own AC' });
    await listingsService.setStock(asStaff, ALL, 'ess-own', 4);
    carries(['ESS_PRODUCT_STOCK_SET'], 'ESS_STAFF', 'sel-ess');
    for (const token of [TOKENS.owner, TOKENS.suspended, TOKENS.otherSeller]) expect(await items('', token)).toEqual([]);
  });
});

describe('GET /activity', () => {
  it('lists only this seller\'s rows of whitelisted actions, newest first; 21 rows -> hasMore; the id breaks ties', async () => {
    for (let i = 0; i < 19; i++) row('ESS_LISTING_SUBMITTED');
    const tie = '2026-12-11T00:00:00.000001+00:00';
    row('ESS_LISTING_APPROVED', { id: 'tie-a', created_at: tie });
    row('ESS_LISTING_REJECTED', { id: 'tie-b', created_at: tie });
    row('ESS_LISTING_APPROVED', { id: 'foreign', seller_id: 'sel-5', created_at: tie });
    row('ESS_LISTING_APPROVED', { id: 'nobody', seller_id: null, created_at: tie });
    const first = await get();
    expect(first.body.data.page).toBe(1);
    expect(first.body.data.hasMore).toBe(true);
    expect(first.body.data.items).toHaveLength(20);
    expect(first.body.data.items.slice(0, 2).map((i: Row) => i.id)).toEqual(['tie-b', 'tie-a']);
    const second = await get('?page=2');
    expect(second.body.data).toMatchObject({ page: 2, hasMore: false });
    expect(second.body.data.items).toHaveLength(1);
    expect((await items('', TOKENS.otherSeller)).map((i) => i.id)).toEqual(['foreign']);
  });

  it('subjects and details of every whitelisted action', async () => {
    db.web_intake_items = [line('l-1', 'in-1', 'sel-1')];
    const p = { details: { productId: LISTING.acmeProduct } };
    const enq = (details: Row) => ({ entity_type: 'WEB_INTAKE', entity_id: 'in-1', details });
    const name = 'Acme Split 1.5T';
    const number = 'WEB-in-1';
    const cases: Array<[string, Row, string | null, string | null]> = [
      ...['DRAFTED', 'SUBMITTED', 'WITHDRAWN', 'APPROVED', 'REJECTED', 'CLOSED'].map((s): [string, Row, string, null] => [`ESS_LISTING_${s}`, p, name, null]),
      ['ESS_PRODUCT_STOCK_SET', { details: { productId: LISTING.acmeProduct, stock: 0 } }, name, '0'],
      ['ESS_PRODUCT_TAKEN_DOWN', p, name, null],
      ['ESS_PRODUCT_PUT_BACK', p, name, null],
      ['ESS_ENQUIRY_HANDED_OVER', enq({ sellerId: 'sel-1', lineCount: 1 }), number, null],
      ['ESS_ENQUIRY_QUOTED', enq({ lineId: 'l-1', total: 39000 }), number, '39000'],
      ['ESS_ENQUIRY_REQUOTED', enq({ lineId: 'l-1', total: 38000.5, previousTotal: 39000 }), number, '38000.5'],
      ['ESS_ENQUIRY_CLOSED', enq({ lineId: 'l-1', result: 'NOT_TAKEN', reason: 'SELLER_NO_RESPONSE' }), number, 'NOT_TAKEN'],
      ['ESS_ENQUIRY_CUSTOMER_REMOVED', enq({ lineId: 'l-1', lineCount: 1 }), number, null],
      ['ESS_SELLER_STATUS_CHANGED', { details: { from: 'ACTIVE', to: 'SUSPENDED', reason: 'x' } }, null, 'SUSPENDED'],
      ['ESS_SELLER_UPDATED', { details: { fields: ['legalName', 'address'], reason: 'IDENTITY_CHANGED' } }, null, 'legalName, address'],
      ['SELLER_CHANGE_REQUESTED', { details: { fields: ['phone', 'returnPolicy'] } }, null, 'phone, returnPolicy'],
      ['SELLER_CHANGE_REJECTED', { details: { fields: ['gstin'] } }, null, 'gstin'],
      ['SELLER_USER_INVITED', { details: { role: 'MEMBER', email: 'new@seller.test' } }, null, null],
      ['SELLER_ACCESS_REISSUED', { details: { expiresAt: 'x' } }, null, null],
      ['SELLER_USER_REVOKED', {}, null, null],
      ['SELLER_PASSWORD_SET', {}, null, null],
    ];
    for (const [action, over] of cases) row(action, over);
    const out = [...(await items()), ...(await items('?page=2'))].reverse();
    expect(out.map((i) => [i.action, i.subject, i.detail])).toEqual(cases.map(([a, , s, d]) => [a, s, d]));
    expect(Object.keys(out[0]).sort()).toEqual(['action', 'at', 'detail', 'id', 'name', 'subject', 'who']);
    expect(out[0].at).toBe(db.activity_logs[0].created_at);
  });

  it('missing or unexpected details give null, never a crash or the raw value', async () => {
    db.web_intake_items = [line('l-1', 'in-1', 'sel-1')];
    row('ESS_PRODUCT_STOCK_SET', { details: null });
    row('ESS_PRODUCT_STOCK_SET', { details: { productId: 7, stock: 'SECRET-STOCK' } });
    row('ESS_ENQUIRY_QUOTED', { entity_id: null, details: { total: 'SECRET-TOTAL' } });
    row('ESS_ENQUIRY_CLOSED', { entity_id: 'in-1', details: { result: 'SECRET-RESULT' } });
    row('ESS_SELLER_STATUS_CHANGED', { details: { to: 'SECRET-STATUS' } });
    row('ESS_SELLER_UPDATED', { details: { fields: 'SECRET-FIELDS' } });
    row('ESS_SELLER_UPDATED', { details: { fields: ['SECRET-VALUE', { a: 1 }] } });
    row('ESS_SELLER_UPDATED', { details: 'SECRET-DETAILS' });
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('SECRET');
    for (const i of res.body.data.items) expect(i.detail).toBeNull();
  });

  it('the raw body holds no staff name, staff id, ip, status reason, SELLER_NO_RESPONSE, invited email, line id or intake id', async () => {
    db.web_intake_items = [line('line-secret-1', 'intake-secret-1', 'sel-1', { intake: intake('intake-secret-1', 'WEB-55') })];
    const enq = (details: Row) => ({ entity_type: 'WEB_INTAKE', entity_id: 'intake-secret-1', details: { lineId: 'line-secret-1', ...details } });
    row('ESS_ENQUIRY_CLOSED', enq({ result: 'NOT_TAKEN', reason: 'SELLER_NO_RESPONSE' }));
    row('ESS_ENQUIRY_HANDED_OVER', enq({ sellerId: 'sel-1', lineCount: 1 }));
    row('ESS_SELLER_STATUS_CHANGED', { entity_type: 'ESS_SELLER', entity_id: 'sel-1', details: { from: 'ACTIVE', to: 'SUSPENDED', reason: 'internal status reason' } });
    row('SELLER_USER_INVITED', { entity_type: 'SELLER_USER', entity_id: 'su-secret', details: { role: 'MEMBER', email: 'invited@secret.test' } });
    row('ESS_LISTING_CLOSED', { details: { productId: LISTING.acmeProduct, revisionId: 'rev-secret', reason: 'close reason text', sellerId: 'sel-1' } });
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body.data.items).toHaveLength(5);
    for (const secret of [
      'ESS Staff', 'u-ess', '203.0.113.9', 'internal status reason', 'close reason text', 'SELLER_NO_RESPONSE', 'invited@secret.test', 'line-secret', 'intake-secret',
      'rev-secret', 'su-secret', 'Priya', '9820011122', 'ip_address', 'details',
    ]) {
      expect(res.text, secret).not.toContain(secret);
    }
  });

  it('ESS_ENQUIRY_NOTED, ESS_SELLER_VERIFIED, ESS_PRODUCT_DISPLAY_ORDER_SET and an unknown action never appear', async () => {
    for (const a of ['ESS_ENQUIRY_NOTED', 'ESS_SELLER_VERIFIED', 'ESS_PRODUCT_DISPLAY_ORDER_SET', 'ESS_SELLER_CREATED', 'SOMETHING_NEW', 'toString']) row(a);
    const res = await get();
    expect(res.body.data).toEqual({ items: [], page: 1, hasMore: false });
  });

  it('YOU for my own row, COLLEAGUE with the name for another user of the same seller, ESS without a name for staff and SYSTEM', async () => {
    row('SELLER_PASSWORD_SET', { actor_profile_id: 'u-owner', actor_kind: 'SELLER' });
    row('SELLER_PASSWORD_SET', { actor_profile_id: 'u-fresh', actor_kind: 'SELLER' });
    row('ESS_SELLER_UPDATED', { actor_profile_id: 'u-ess', actor_kind: 'PYS_STAFF' });
    row('ESS_ENQUIRY_HANDED_OVER', { actor_profile_id: null, actor_kind: 'SYSTEM', entity_id: 'in-none' });
    row('ESS_SELLER_UPDATED', { actor_profile_id: 'u-ess', actor_kind: null });
    expect((await items()).reverse().map((i) => [i.who, i.name])).toEqual([
      ['YOU', null],
      ['COLLEAGUE', 'Fresh Person'],
      ['ESS', null],
      ['ESS', null],
      ['ESS', null],
    ]);
  });

  it('another seller\'s enquiry number or product name is never looked up into this seller\'s row', async () => {
    db.web_intake_items = [line('l-x', 'in-x', 'sel-5'), line('l-un', 'in-un', 'sel-1', { seller_notified_at: null })];
    row('ESS_ENQUIRY_QUOTED', { entity_id: 'in-x' });
    row('ESS_ENQUIRY_QUOTED', { entity_id: 'in-un' });
    row('ESS_PRODUCT_TAKEN_DOWN', { details: { productId: LISTING.otherProduct } });
    const res = await get();
    expect(res.body.data.items.map((i: Row) => i.subject)).toEqual([null, null, null]);
    expect(res.text).not.toContain('Bright');
    expect(res.text).not.toContain('WEB-in');
  });

  it('a deleted product still shows a name from its revision, else null', async () => {
    const rev = (id: string, productId: string, sellerId: string, payload: Row, at: string): Row => ({ id, product_id: productId, seller_id: sellerId, payload, created_at: at });
    db.ess_product_revisions.push(
      rev('r-1', 'gone-ac', 'sel-1', { name: 'First name' }, '2026-12-01T00:00:00Z'),
      rev('r-2', 'gone-ac', 'sel-1', { name: 'Last name' }, '2026-12-02T00:00:00Z'),
      rev('r-3', 'gone-ac', 'sel-1', { price: 1 }, '2026-12-03T00:00:00Z'),
      rev('r-4', 'nameless', 'sel-1', { price: 1 }, '2026-12-03T00:00:00Z'),
      rev('r-5', 'nameless', 'sel-5', { name: 'Foreign name' }, '2026-12-03T00:00:00Z'),
    );
    row('ESS_PRODUCT_TAKEN_DOWN', { details: { productId: 'gone-ac' } });
    row('ESS_PRODUCT_TAKEN_DOWN', { details: { productId: 'nameless' } });
    expect((await items()).reverse().map((i) => i.subject)).toEqual(['Last name', null]);
  });

  it('suspended -> 200; page 0 -> 422; sellerId in the query -> no change', async () => {
    row('ESS_LISTING_SUBMITTED', { seller_id: 'sel-2', id: 'susp-row' });
    row('ESS_LISTING_SUBMITTED', { id: 'acme-row' });
    row('ESS_LISTING_SUBMITTED', { seller_id: 'sel-5', id: 'other-row' });
    expect((await items('', TOKENS.suspended)).map((i) => i.id)).toEqual(['susp-row']);
    expect((await get('?page=0')).status).toBe(422);
    expect((await get('?page=abc')).status).toBe(422);
    expect((await items('?sellerId=sel-5&seller_id=sel-5')).map((i) => i.id)).toEqual(['acme-row']);
  });
});
