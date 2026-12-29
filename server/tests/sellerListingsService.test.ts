import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { env } from '../src/config/env.js';
import { getSupabaseClient } from '../src/lib/supabase.js';
import {
  listingsService,
  sellerListingActor,
  staffListingActor,
  type ListingActor,
} from '../src/services/marketplace/listings.service.js';
import { LISTING_COLUMN, type ListingField } from '../src/services/marketplace/listingFields.js';
import { staffScope } from '../src/services/marketplace/scope.js';
import { sellerScopeOf, type SellerActor } from '../src/middleware/sellerActor.js';
import type { EssActor } from '../src/middleware/essActor.js';

vi.mock('../src/lib/supabase.js', () => ({ getSupabaseClient: vi.fn() }));

/**
 * S14 R2.2 Task 3: listingsService with a seller actor. The authoring side decides who may edit, submit or withdraw a
 * draft; a take-down remembers who did it; seller answers never name ESS staff; seller writes are audited as SELLER.
 * Called on the service directly (no route): Task 4 repeats the key cases over HTTP.
 */

const PHOTO = `${env.SUPABASE_URL}/storage/v1/object/public/ess-product-photos/ac-1.jpg`;
const GOOD = {
  name: 'Voltas 1.5T Split', category: 'new_ac', brand: 'Voltas', modelNumber: 'V-185', warranty: '1 year', countryOfOrigin: 'India',
  price: 39000, mrp: 45000, imageUrl: PHOTO,
  starRating: '5', manufacturerName: 'Voltas Ltd', manufacturerAddress: 'Voltas House, Chinchpokli, Mumbai 400033', consumerCare: '1800-266-4545',
};
/** Seller A's payload: since Task 5 a seller may only send its own folder's photo for review (sellerCode OUTA). */
const GOOD_A = {
  ...GOOD,
  imageUrl: `${env.SUPABASE_URL}/storage/v1/object/public/ess-product-photos/sellers/OUTA/2026-12-19/0b1c2d3e-0000-4000-8000-00000000000a.jpg`,
};

const ESS_ID = randomUUID();
const A_ID = randomUUID();
const B_ID = randomUUID();

const STAFF: EssActor = { profileId: 'ess-staff-user', email: null, name: 'Shop Staff', roles: ['ESS_STAFF'], isPysAdmin: false };
const ADMIN: EssActor = { profileId: 'admin-user', email: null, name: 'Ravi Admin', roles: ['ESS_ADMIN'], isPysAdmin: false };
const sellerUser = (over: Partial<SellerActor>): SellerActor => ({
  profileId: 'seller-a1', sellerUserId: 'su-a1', sellerId: A_ID, sellerCode: 'OUTA', sellerName: 'Dealer A', sellerStatus: 'ACTIVE',
  role: 'OWNER', mustChangePassword: false, accessExpiresAt: null, ...over,
});
const A1 = sellerUser({});
const A2 = sellerUser({ profileId: 'seller-a2', sellerUserId: 'su-a2', role: 'MEMBER' });
const B1 = sellerUser({ profileId: 'seller-b1', sellerUserId: 'su-b1', sellerId: B_ID, sellerCode: 'OUTB', sellerName: 'Dealer B' });

const asA1: ListingActor = sellerListingActor(A1);
const asA2: ListingActor = sellerListingActor(A2);
const asStaff: ListingActor = staffListingActor(STAFF);
const scopeA = sellerScopeOf(A1);
const all = staffScope();

const STAFF_DRAFT_TEXT = 'ESS is preparing a change to this listing.';
const SELLER_DRAFT_TEXT = 'This draft belongs to the seller. Approve or reject it.';

/* ------------------------------------------------------------------ fake database */
type Row = Record<string, any>;
let db: Record<string, Row[]>;
let stampN: number;
let productUpdates: number;
const stamp = () => `2026-12-19T10:00:00.${String(++stampN).padStart(6, '0')}+00:00`;
const OPEN = ['DRAFT', 'SUBMITTED'];
const FINISHED = ['APPROVED', 'REJECTED', 'WITHDRAWN'];

function query(table: string) {
  const filters: Array<(r: Row) => boolean> = [];
  const orders: Array<[string, boolean]> = [];
  let op: 'select' | 'insert' | 'update' = 'select';
  let payload: any = null;
  let cols = '*';
  let max = Infinity;
  let offset = 0;
  const rows = () => (db[table] ??= []);
  // Like PostgREST: only the requested columns of the two listing tables, so a missing column fails a test.
  const project = (rs: Row[]) => {
    if (!['ess_products', 'ess_product_revisions'].includes(table) || cols === '*') return rs;
    const names = cols.split(',').map((c) => c.trim());
    return rs.map((r) => Object.fromEntries(names.map((n) => [n, r[n]])));
  };
  const run = async () => {
    if (op === 'insert') {
      const items = Array.isArray(payload) ? payload : [payload];
      const out: Row[] = [];
      for (const it of items) {
        if (table === 'ess_product_revisions' && rows().some((r) => r.product_id === it.product_id && OPEN.includes(r.status))) {
          return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "uq_revisions_one_open"' } };
        }
        const row =
          table === 'ess_product_revisions'
            ? { id: randomUUID(), status: 'DRAFT', before: null, base_updated_at: null, author_kind: 'STAFF', submitted_at: null, submitted_by: null, reviewed_at: null, reviewed_by: null, review_reason: null, created_at: stamp(), updated_at: stamp(), ...it }
            : { id: `${table}-${rows().length + 1}`, ...it };
        rows().push(row);
        out.push(row);
      }
      return { data: project(structuredClone(out)), error: null };
    }
    let matched = rows().filter((r) => filters.every((f) => f(r)));
    if (op === 'update') {
      if (table === 'ess_product_revisions' && matched.some((r) => FINISHED.includes(r.status))) {
        return { data: null, error: { code: '23514', message: 'ess_product_revisions: a finished revision cannot be changed or deleted' } };
      }
      if (table === 'ess_products') productUpdates += matched.length;
      for (const r of matched) {
        Object.assign(r, payload);
        if (table === 'ess_product_revisions' || table === 'ess_products') r.updated_at = stamp();
      }
      return { data: project(structuredClone(matched)), error: null };
    }
    for (const [col, asc] of [...orders].reverse()) {
      matched = [...matched].sort((a, b) => (a[col] === b[col] ? 0 : (a[col] < b[col] ? -1 : 1) * (asc ? 1 : -1)));
    }
    return { data: project(structuredClone(matched.slice(offset, offset + max))), error: null };
  };
  const b: any = {
    select: (c?: string) => ((cols = c ?? '*'), b),
    insert: (p: any) => ((op = 'insert'), (payload = p), b),
    update: (p: any) => ((op = 'update'), (payload = p), b),
    eq: (c: string, v: any) => (filters.push((r) => r[c] === v), b),
    in: (c: string, vs: any[]) => (filters.push((r) => vs.includes(r[c])), b),
    is: (c: string, v: any) => (filters.push((r) => (r[c] ?? null) === v), b),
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
}

/** Stand-in for approve_ess_product_revision / reject_ess_product_revision (the happy path and NOT_SUBMITTED). */
function rpc(name: string, a: any) {
  const rev = db.ess_product_revisions.find((r) => r.id === a.p_revision);
  if (!rev) return { data: null, error: { code: 'P0001', message: 'REVISION_NOT_FOUND: does not exist' } };
  if (rev.status !== 'SUBMITTED') return { data: null, error: { code: 'P0001', message: `NOT_SUBMITTED: revision is ${rev.status}` } };
  if (name === 'reject_ess_product_revision') {
    Object.assign(rev, { status: 'REJECTED', review_reason: a.p_reason, reviewed_by: a.p_actor, reviewed_at: stamp(), updated_at: stamp() });
    return { data: null, error: null };
  }
  let live = db.ess_products.find((p) => p.id === rev.product_id);
  if (!live) {
    live = { id: rev.product_id, seller_id: rev.seller_id, is_published: true, taken_down_by_kind: null, stock: 0, in_stock: false, display_order: 100 };
    db.ess_products.push(live);
  }
  for (const [k, v] of Object.entries(rev.payload)) live[LISTING_COLUMN[k as ListingField]] = v;
  live.updated_at = stamp();
  Object.assign(rev, { status: 'APPROVED', before: {}, reviewed_by: a.p_actor, reviewed_at: stamp(), updated_at: stamp() });
  return { data: { productId: rev.product_id, kind: rev.kind }, error: null };
}

const liveProduct = (over: Row = {}): Row => ({
  id: 'a-voltas', seller_id: A_ID, name: 'Voltas 1.5T', category: 'new_ac', brand: 'Voltas', model_number: 'V1', tonnage: '1.5', star_rating: '5',
  price: 40000, mrp: 48000, is_custom_quote: false, description: 'Good AC', key_features: ['Inverter'], image_url: PHOTO, warranty: '1 year',
  country_of_origin: 'India', manufacturer_name: 'Voltas Ltd', manufacturer_address: 'Voltas House, Mumbai', consumer_care: '1800-266-4545',
  stock: 5, in_stock: true, is_published: true, taken_down_by_kind: null, display_order: 10, updated_at: '2026-12-01T00:00:00.123456+00:00', ...over,
});

beforeEach(() => {
  stampN = 0;
  productUpdates = 0;
  db = {
    sellers: [
      { id: ESS_ID, seller_code: 'ESS', legal_name: 'Extreme Sales & Services', trade_name: null, is_first_party: true, status: 'ACTIVE' },
      { id: A_ID, seller_code: 'OUTA', legal_name: 'Dealer A Pvt Ltd', trade_name: 'Dealer A', is_first_party: false, status: 'ACTIVE' },
      { id: B_ID, seller_code: 'OUTB', legal_name: 'Dealer B Pvt Ltd', trade_name: 'Dealer B', is_first_party: false, status: 'ACTIVE' },
    ],
    ess_products: [liveProduct()],
    ess_product_revisions: [],
    profiles: [
      { id: 'admin-user', full_name: 'Ravi Admin' },
      { id: 'ess-staff-user', full_name: 'Shop Staff' },
      { id: 'seller-a1', full_name: 'Asha Seller' },
      { id: 'seller-a2', full_name: 'Arun Member' },
      { id: 'seller-b1', full_name: 'Bina Other' },
    ],
    activity_logs: [],
  };
  vi.mocked(getSupabaseClient).mockReturnValue({
    from: (t: string) => query(t),
    storage: { from: () => ({ info: async () => ({ data: { contentType: 'image/jpeg', size: 200_000 }, error: null }) }) },
    rpc: async (name: string, args: any) => rpc(name, args),
  } as any);
});
afterEach(() => vi.restoreAllMocks());

const revision = (id: string) => db.ess_product_revisions.find((r) => r.id === id)!;
const product = (id = 'a-voltas') => db.ess_products.find((p) => p.id === id)!;
const logsOf = (action: string) => db.activity_logs.filter((l) => l.action === action);

async function rejection(p: Promise<unknown>): Promise<any> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error('expected a rejection');
}

/** A CHANGE draft on A's product, written by the given side. */
async function changeDraft(actor: ListingActor, payload: Row = { price: 36000 }) {
  return listingsService.createChangeDraft(actor, actor.kind === 'SELLER' ? scopeA : all, 'a-voltas', payload);
}

/* ================================================================== tests */
describe('seller author and audit', () => {
  it('1. seller draft stores author_kind SELLER and created_by = seller profile (submitted_by too)', async () => {
    const view = await listingsService.createNewDraft(asA1, scopeA, { sellerId: A_ID, payload: GOOD_A });
    const row = revision(view.id);
    expect(row).toMatchObject({ author_kind: 'SELLER', created_by: 'seller-a1', seller_id: A_ID, kind: 'NEW', status: 'DRAFT' });
    expect(view).toMatchObject({ authorKind: 'SELLER', createdBy: 'seller-a1', createdByName: 'Asha Seller', sellerId: A_ID });
    const sent = await listingsService.submit(asA1, scopeA, view.id);
    expect(revision(view.id)).toMatchObject({ status: 'SUBMITTED', submitted_by: 'seller-a1' });
    expect(sent.submittedBy).toBe('seller-a1');
    const change = await changeDraft(asA1);
    expect(revision(change.id)).toMatchObject({ author_kind: 'SELLER', created_by: 'seller-a1', kind: 'CHANGE' });
  });

  it('staff drafts still store author_kind STAFF and created_by = the staff profile', async () => {
    const view = await changeDraft(asStaff);
    expect(revision(view.id)).toMatchObject({ author_kind: 'STAFF', created_by: 'ess-staff-user' });
    expect(view.authorKind).toBe('STAFF');
  });

  it('2. seller writes log actorKind SELLER and the session sellerId (draft, submit, withdraw, stock, take-down, put-back)', async () => {
    const created = await listingsService.createNewDraft(asA1, scopeA, { sellerId: A_ID, payload: GOOD_A });
    await listingsService.submit(asA1, scopeA, created.id);
    await listingsService.withdraw(asA1, scopeA, created.id);
    const change = await changeDraft(asA1);
    await listingsService.withdraw(asA1, scopeA, change.id);
    await listingsService.setStock(asA1, scopeA, 'a-voltas', 3);
    await listingsService.setPublished(asA1, scopeA, 'a-voltas', false);
    await listingsService.setPublished(asA1, scopeA, 'a-voltas', true);
    const actions = db.activity_logs.map((l) => l.action);
    expect(actions).toEqual([
      'ESS_LISTING_DRAFTED', 'ESS_LISTING_SUBMITTED', 'ESS_LISTING_WITHDRAWN', 'ESS_LISTING_DRAFTED', 'ESS_LISTING_WITHDRAWN',
      'ESS_PRODUCT_STOCK_SET', 'ESS_PRODUCT_TAKEN_DOWN', 'ESS_PRODUCT_PUT_BACK',
    ]);
    for (const l of db.activity_logs) {
      expect(l, l.action).toMatchObject({ actor_profile_id: 'seller-a1', actor_kind: 'SELLER', seller_id: A_ID, entity_type: 'ESS_PRODUCT' });
    }
  });

  it('staff writes carry the staff actor_kind and the seller of the row written (R2.4)', async () => {
    const change = await changeDraft(asStaff);
    await listingsService.submit(asStaff, all, change.id);
    await listingsService.setStock(asStaff, all, 'a-voltas', 2);
    await listingsService.setPublished(asStaff, all, 'a-voltas', false);
    await listingsService.approve(ADMIN, change.id, revision(change.id).updated_at);
    for (const l of db.activity_logs) {
      expect(l, l.action).toMatchObject({ actor_kind: 'ESS_STAFF', seller_id: A_ID });
    }
    expect(db.activity_logs.map((l) => l.actor_profile_id)).toEqual(['ess-staff-user', 'ess-staff-user', 'ess-staff-user', 'ess-staff-user', 'admin-user']);
  });

  it('a seller actor with another seller\'s scope (or the staff scope) is refused before anything is read or written', async () => {
    for (const scope of [sellerScopeOf(B1), all]) {
      const e = await rejection(listingsService.setStock(asA1, scope, 'a-voltas', 1));
      expect(e.statusCode).toBe(403);
      const d = await rejection(listingsService.createNewDraft(asA1, scope, { sellerId: A_ID, payload: GOOD }));
      expect(d.statusCode).toBe(403);
    }
    expect(productUpdates).toBe(0);
    expect(db.ess_product_revisions).toHaveLength(0);
    expect(db.activity_logs).toHaveLength(0);
  });
});

describe('authoring side', () => {
  it('3. a seller cannot edit, submit or withdraw a STAFF draft: 409 "ESS is preparing a change to this listing."', async () => {
    const draft = await changeDraft(asStaff);
    const before = structuredClone(revision(draft.id));
    for (const call of [
      () => listingsService.editDraft(asA1, scopeA, draft.id, { price: 1 }, before.updated_at),
      () => listingsService.submit(asA1, scopeA, draft.id),
      () => listingsService.withdraw(asA1, scopeA, draft.id),
    ]) {
      const e = await rejection(call());
      expect(e).toMatchObject({ statusCode: 409, message: STAFF_DRAFT_TEXT });
    }
    expect(revision(draft.id)).toEqual(before);
    // also once ESS has sent it for review
    await listingsService.submit(asStaff, all, draft.id);
    expect((await rejection(listingsService.withdraw(asA1, scopeA, draft.id))).message).toBe(STAFF_DRAFT_TEXT);
    expect(revision(draft.id).status).toBe('SUBMITTED');
    expect(db.activity_logs.filter((l) => l.actor_kind === 'SELLER')).toHaveLength(0);
  });

  it('4. staff cannot edit, submit or withdraw a SELLER draft: 409 "This draft belongs to the seller. Approve or reject it." (approve and reject still work)', async () => {
    const draft = await changeDraft(asA1);
    const before = structuredClone(revision(draft.id));
    for (const call of [
      () => listingsService.editDraft(asStaff, all, draft.id, { price: 1 }, before.updated_at),
      () => listingsService.submit(asStaff, all, draft.id),
      () => listingsService.withdraw(asStaff, all, draft.id),
    ]) {
      const e = await rejection(call());
      expect(e).toMatchObject({ statusCode: 409, message: SELLER_DRAFT_TEXT });
    }
    expect(revision(draft.id)).toEqual(before);
    await listingsService.submit(asA1, scopeA, draft.id);
    expect((await rejection(listingsService.withdraw(asStaff, all, draft.id))).message).toBe(SELLER_DRAFT_TEXT);

    const approved = await listingsService.approve(ADMIN, draft.id, revision(draft.id).updated_at);
    expect(approved).toMatchObject({ status: 'APPROVED', authorKind: 'SELLER' });
    expect(product().price).toBe(36000);

    const second = await changeDraft(asA1, { price: 35000 });
    await listingsService.submit(asA1, scopeA, second.id);
    const rejected = await listingsService.reject(ADMIN, second.id, 'Price too low', revision(second.id).updated_at);
    expect(rejected).toMatchObject({ status: 'REJECTED', reviewReason: 'Price too low', authorKind: 'SELLER' });
  });

  it('5. any user of the seller can edit another user\'s seller draft (authoring side, not person)', async () => {
    const draft = await changeDraft(asA1);
    const edited = await listingsService.editDraft(asA2, scopeA, draft.id, { price: 34000 }, revision(draft.id).updated_at);
    expect(edited.payload).toEqual({ price: 34000 });
    expect(revision(draft.id).created_by).toBe('seller-a1'); // attribution only
    const sent = await listingsService.submit(asA2, scopeA, draft.id);
    expect(sent.submittedBy).toBe('seller-a2');
    const back = await listingsService.withdraw(asA1, scopeA, draft.id);
    expect(back.status).toBe('WITHDRAWN');
  });

  it('6. a seller starting a change while an ESS draft is open gets the same 409 text; the ESS draft is untouched', async () => {
    const draft = await changeDraft(asStaff);
    const before = structuredClone(db.ess_product_revisions);
    const e = await rejection(changeDraft(asA1, { price: 30000 }));
    expect(e).toMatchObject({ statusCode: 409, message: STAFF_DRAFT_TEXT });
    expect(db.ess_product_revisions).toEqual(before);
    expect(revision(draft.id).payload).toEqual({ price: 36000 });
    expect(db.activity_logs.filter((l) => l.actor_kind === 'SELLER')).toHaveLength(0);
  });

  it('staff starting a change while a seller draft is open gets the seller-draft text', async () => {
    await changeDraft(asA1);
    const e = await rejection(changeDraft(asStaff, { price: 30000 }));
    expect(e).toMatchObject({ statusCode: 409, message: SELLER_DRAFT_TEXT });
    expect(db.ess_product_revisions).toHaveLength(1);
  });

  it('a second change on the same side keeps the existing "already has an open draft" answer', async () => {
    await changeDraft(asA1);
    const e = await rejection(changeDraft(asA2, { price: 30000 }));
    expect(e).toMatchObject({ statusCode: 409, message: 'This product already has an open draft' });
  });
});

describe('take-down rule', () => {
  it('7. seller put-back after a STAFF take-down -> 409 TAKEN_DOWN_BY_ESS; the product stays down', async () => {
    await listingsService.setPublished(asStaff, all, 'a-voltas', false);
    expect(product()).toMatchObject({ is_published: false, taken_down_by_kind: 'STAFF' });
    const before = structuredClone(product());
    const logsBefore = db.activity_logs.length;
    const updatesBefore = productUpdates;

    const e = await rejection(listingsService.setPublished(asA1, scopeA, 'a-voltas', true));
    expect(e).toMatchObject({ statusCode: 409, code: 'TAKEN_DOWN_BY_ESS', message: 'ESS took this product down. Contact ESS.' });
    expect(product().is_published).toBe(false);
    expect(product().taken_down_by_kind).toBe('STAFF');
    expect(product().updated_at).toBe(before.updated_at);
    expect(product()).toEqual(before);
    expect(productUpdates).toBe(updatesBefore);
    expect(db.activity_logs).toHaveLength(logsBefore);
  });

  it('8. a seller take-down sets SELLER; the seller can put it back', async () => {
    const down = await listingsService.setPublished(asA1, scopeA, 'a-voltas', false);
    expect(down).toMatchObject({ productId: 'a-voltas', isPublished: false, takenDownBy: 'SELLER' });
    expect(product()).toMatchObject({ is_published: false, taken_down_by_kind: 'SELLER' });
    const up = await listingsService.setPublished(asA2, scopeA, 'a-voltas', true);
    expect(up).toMatchObject({ isPublished: true, takenDownBy: null });
    expect(product()).toMatchObject({ is_published: true, taken_down_by_kind: null });
  });

  it('9. a seller take-down of a STAFF-hidden product keeps STAFF', async () => {
    product().is_published = false;
    product().taken_down_by_kind = 'STAFF';
    const res = await listingsService.setPublished(asA1, scopeA, 'a-voltas', false);
    expect(res.takenDownBy).toBe('STAFF');
    expect(product().taken_down_by_kind).toBe('STAFF');
    expect((await rejection(listingsService.setPublished(asA1, scopeA, 'a-voltas', true))).code).toBe('TAKEN_DOWN_BY_ESS');
  });

  it('a staff take-down of a SELLER-hidden product makes it STAFF', async () => {
    await listingsService.setPublished(asA1, scopeA, 'a-voltas', false);
    await listingsService.setPublished(asStaff, all, 'a-voltas', false);
    expect(product().taken_down_by_kind).toBe('STAFF');
  });

  it.each(['STAFF', 'SELLER'])('10. staff put back a %s take-down and clear the value', async (kind) => {
    product().is_published = false;
    product().taken_down_by_kind = kind;
    const res = await listingsService.setPublished(asStaff, all, 'a-voltas', true);
    expect(res).toMatchObject({ isPublished: true, takenDownBy: null });
    expect(product()).toMatchObject({ is_published: true, taken_down_by_kind: null });
  });

  // An API server without the column (R2.1, during the release or after an API rollback) writes is_published only.
  it('hidden with no value counts as an ESS take-down: shown as STAFF, and a seller put-back is 409, nothing written', async () => {
    Object.assign(product(), { is_published: false, taken_down_by_kind: null });
    const before = structuredClone(product());
    const updatesBefore = productUpdates;

    const e = await rejection(listingsService.setPublished(asA1, scopeA, 'a-voltas', true));
    expect(e).toMatchObject({ statusCode: 409, code: 'TAKEN_DOWN_BY_ESS', message: 'ESS took this product down. Contact ESS.' });
    expect(product()).toEqual(before);
    expect(productUpdates).toBe(updatesBefore);

    expect((await listingsService.listProducts(scopeA)).products.find((p) => p.productId === 'a-voltas')).toMatchObject({ isPublished: false, takenDownBy: 'STAFF' });
    expect((await listingsService.setStock(asA1, scopeA, 'a-voltas', 3)).takenDownBy).toBe('STAFF');
    // taking it down again does not hand it to the seller
    expect((await listingsService.setPublished(asA1, scopeA, 'a-voltas', false)).takenDownBy).toBe('STAFF');
    expect(product()).toMatchObject({ is_published: false, taken_down_by_kind: 'STAFF' });
  });

  it('shown with a stale STAFF is nobody\'s take-down: a seller take-down stores SELLER and the seller can put it back', async () => {
    Object.assign(product(), { is_published: true, taken_down_by_kind: 'STAFF' });
    expect((await listingsService.listProducts(scopeA)).products.find((p) => p.productId === 'a-voltas')).toMatchObject({ isPublished: true, takenDownBy: null });
    expect((await listingsService.setStock(asA1, scopeA, 'a-voltas', 3)).takenDownBy).toBeNull();

    expect((await listingsService.setPublished(asA1, scopeA, 'a-voltas', false)).takenDownBy).toBe('SELLER');
    expect(product()).toMatchObject({ is_published: false, taken_down_by_kind: 'SELLER' });
    expect(await listingsService.setPublished(asA1, scopeA, 'a-voltas', true)).toMatchObject({ isPublished: true, takenDownBy: null });
    expect(product()).toMatchObject({ is_published: true, taken_down_by_kind: null });
  });

  it('stock answers carry takenDownBy too, and stock never changes it', async () => {
    product().is_published = false;
    product().taken_down_by_kind = 'STAFF';
    const res = await listingsService.setStock(asA1, scopeA, 'a-voltas', 0);
    expect(res).toMatchObject({ stock: 0, inStock: false, isPublished: false, takenDownBy: 'STAFF' });
  });
});

describe('names', () => {
  /** On A's product: a staff draft approved, then a seller draft rejected. */
  async function history() {
    const staffDraft = await changeDraft(asStaff, { price: 39000 });
    await listingsService.submit(asStaff, all, staffDraft.id);
    await listingsService.approve(ADMIN, staffDraft.id, revision(staffDraft.id).updated_at);
    const sellerDraft = await changeDraft(asA2, { price: 38000 });
    await listingsService.submit(asA2, scopeA, sellerDraft.id);
    await listingsService.reject(ADMIN, sellerDraft.id, 'Too low', revision(sellerDraft.id).updated_at);
    return { staffDraft, sellerDraft };
  }

  it('11. seller-scope views: staff createdByName and reviewedByName become "ESS team"; the seller user\'s own name stays', async () => {
    const { staffDraft, sellerDraft } = await history();
    const staffView = await listingsService.getRevision(scopeA, staffDraft.id);
    expect(staffView).toMatchObject({ authorKind: 'STAFF', createdByName: 'ESS team', reviewedByName: 'ESS team' });
    const sellerView = await listingsService.getRevision(scopeA, sellerDraft.id);
    expect(sellerView).toMatchObject({ authorKind: 'SELLER', createdByName: 'Arun Member', reviewedByName: 'ESS team' });

    const answers = [
      staffView, sellerView,
      await listingsService.listRevisions(scopeA, {}),
      await listingsService.history(scopeA, 'a-voltas'),
      await listingsService.listProducts(scopeA),
    ];
    const text = JSON.stringify(answers);
    expect(text).not.toContain('Ravi Admin');
    expect(text).not.toContain('Shop Staff');
    expect(text).toContain('Arun Member');
  });

  it('seller-scope write answers map names too (a seller withdrawing their draft sees no staff name)', async () => {
    const draft = await changeDraft(asA1);
    const out = await listingsService.withdraw(asA1, scopeA, draft.id);
    expect(out.createdByName).toBe('Asha Seller');
    expect(out.reviewedByName).toBeNull();
  });

  it('12. staff-scope views are unchanged (names kept)', async () => {
    const { staffDraft, sellerDraft } = await history();
    expect(await listingsService.getRevision(all, staffDraft.id)).toMatchObject({ createdByName: 'Shop Staff', reviewedByName: 'Ravi Admin' });
    expect(await listingsService.getRevision(all, sellerDraft.id)).toMatchObject({ createdByName: 'Arun Member', reviewedByName: 'Ravi Admin' });
    const listed = (await listingsService.listRevisions(all, {})).revisions.map((r) => [r.createdByName, r.reviewedByName]);
    expect(listed).toEqual(expect.arrayContaining([['Shop Staff', 'Ravi Admin'], ['Arun Member', 'Ravi Admin']]));
  });
});

describe('listProducts', () => {
  it('13. listProducts(SELLER scope) returns only that seller\'s products, with openRevision, takenDownBy and lastRejection', async () => {
    db.ess_products.push(
      liveProduct({ id: 'a-hidden', name: 'Hidden AC', price: null, stock: 0, is_published: false, taken_down_by_kind: 'STAFF' }),
      liveProduct({ id: 'a-rejected', name: 'Rejected AC', price: 25000, stock: 2 }),
      liveProduct({ id: 'b-only', seller_id: B_ID, name: 'B AC' }),
      liveProduct({ id: 'ess-only', seller_id: ESS_ID, name: 'ESS AC' }),
    );
    const open = await changeDraft(asStaff);
    // a-rejected: approved once, then a later change rejected
    for (const [price, verdict] of [[24000, 'approve'], [23000, 'reject']] as const) {
      const d = await listingsService.createChangeDraft(asA1, scopeA, 'a-rejected', { price });
      await listingsService.submit(asA1, scopeA, d.id);
      if (verdict === 'approve') await listingsService.approve(ADMIN, d.id, revision(d.id).updated_at);
      else await listingsService.reject(ADMIN, d.id, 'Photo is blurred', revision(d.id).updated_at);
    }
    const rejectedAt = db.ess_product_revisions.find((r) => r.status === 'REJECTED')!.reviewed_at;

    const { products: list } = await listingsService.listProducts(scopeA);
    expect(list.map((p) => p.productId).sort()).toEqual(['a-hidden', 'a-rejected', 'a-voltas']);
    const by = Object.fromEntries(list.map((p) => [p.productId, p]));
    expect(by['a-voltas']).toEqual({
      productId: 'a-voltas', name: 'Voltas 1.5T', price: 40000, stock: 5, isPublished: true, takenDownBy: null,
      openRevision: { id: open.id, status: 'DRAFT', authorKind: 'STAFF' }, lastRejection: null, lastClosed: null,
    });
    expect(by['a-hidden']).toEqual({
      productId: 'a-hidden', name: 'Hidden AC', price: null, stock: 0, isPublished: false, takenDownBy: 'STAFF', openRevision: null, lastRejection: null, lastClosed: null,
    });
    expect(by['a-rejected']).toMatchObject({ price: 24000, openRevision: null, lastRejection: { reason: 'Photo is blurred', at: rejectedAt } });

    // a later approval clears the rejection
    const again = await listingsService.createChangeDraft(asA1, scopeA, 'a-rejected', { price: 22000 });
    await listingsService.submit(asA1, scopeA, again.id);
    expect((await listingsService.listProducts(scopeA)).products.find((p) => p.productId === 'a-rejected')!).toMatchObject({
      openRevision: { id: again.id, status: 'SUBMITTED', authorKind: 'SELLER' },
      lastRejection: { reason: 'Photo is blurred' },
    });
    await listingsService.approve(ADMIN, again.id, revision(again.id).updated_at);
    expect((await listingsService.listProducts(scopeA)).products.find((p) => p.productId === 'a-rejected')!.lastRejection).toBeNull();

    expect((await listingsService.listProducts(sellerScopeOf(B1))).products.map((p) => p.productId)).toEqual(['b-only']);
  });

  it('a seller with no products gets an empty list', async () => {
    db.ess_products = [];
    expect(await listingsService.listProducts(scopeA)).toEqual({ products: [], page: 0, hasMore: false });
  });
});
