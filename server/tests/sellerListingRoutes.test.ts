import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import app from '../src/app.js';
import { env } from '../src/config/env.js';
import { getSupabaseClient } from '../src/lib/supabase.js';
import { essSellerRouter } from '../src/routes/ess/seller.js';
import { integrationService } from '../src/services/integration.service.js';
import { listingsService } from '../src/services/marketplace/listings.service.js';
import { LISTING, TOKENS, installSellerDb, signedSend, type SellerFake } from './helpers/sellerFakeDb.js';

vi.mock('../src/lib/supabase.js', () => ({ getSupabaseClient: vi.fn() }));

/**
 * S14 R2.2 Task 4: the seller listing and inventory routes over HTTP. Seller A is Acme (sel-1, TOKENS.owner); seller B is
 * Bright Cool (sel-5, TOKENS.otherSeller). The seller id only ever comes from the session.
 */

const SELLER = '/api/v1/ess/seller';
const ADMIN = '/api/v1/ess/admin';
const A = 'sel-1';
const B = 'sel-5';
const PHOTO = `${env.SUPABASE_URL}/storage/v1/object/public/ess-product-photos/sellers/SEL-0001/2026-12-21/0b1c2d3e-0000-4000-8000-000000000001.jpg`;
const GOOD = {
  name: 'Acme Inverter 1T', category: 'new_ac', brand: 'Acme', modelNumber: 'AC-100', warranty: '1 year', countryOfOrigin: 'India',
  price: 30000, mrp: 36000, imageUrl: PHOTO, starRating: '3', manufacturerName: 'Acme Traders Pvt Ltd',
  manufacturerAddress: 'Plot 4, MIDC, Pune 411001', consumerCare: '1800-000-1111',
};

let fake: SellerFake;
beforeEach(() => {
  vi.stubEnv('SELLER_PORTAL_ENABLED', 'true');
  fake = installSellerDb();
  integrationService.clearCache();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const asA = (method: string, path: string, body?: unknown) => signedSend(method, `${SELLER}${path}`, app, request, { token: TOKENS.owner, body });
const product = (id: string) => fake.db.ess_products.find((p) => p.id === id)!;
const revision = (id: string) => fake.db.ess_product_revisions.find((r) => r.id === id)!;
/** Everything a write could touch. */
const writable = () => structuredClone({ p: fake.db.ess_products, r: fake.db.ess_product_revisions, l: fake.db.activity_logs });

/** B's open draft on B's product, so the revision routes have a live target that is not A's. */
function openDraftOfB(): string {
  const id = '0a000000-0000-4000-8000-0000000000b1';
  fake.db.ess_product_revisions.push({
    id, product_id: LISTING.otherProduct, seller_id: B, kind: 'CHANGE', payload: { price: 1 }, status: 'DRAFT', base_updated_at: null,
    before: null, author_kind: 'SELLER', created_by: 'u-other', submitted_at: null, submitted_by: null, reviewed_at: null,
    reviewed_by: null, review_reason: null, created_at: '2026-12-20T00:00:00.000001+00:00', updated_at: '2026-12-20T00:00:00.000001+00:00',
  });
  return id;
}

describe("another seller's product or revision id -> 404 (every :id route), nothing written", () => {
  const B_DRAFT = '0a000000-0000-4000-8000-0000000000b1';
  const calls: Array<[string, string, unknown?]> = [
    ['GET', `/products/${LISTING.otherProduct}/history`],
    ['GET', `/listings/${LISTING.otherRevision}`],
    ['GET', `/listings/${B_DRAFT}`],
    ['POST', `/products/${LISTING.otherProduct}/revisions`, { payload: { price: 35000 } }],
    ['PATCH', `/listings/${B_DRAFT}`, { payload: { price: 2 }, expectedUpdatedAt: '2026-12-20T00:00:00.000001+00:00' }],
    ['POST', `/listings/${B_DRAFT}/submit`],
    ['POST', `/listings/${B_DRAFT}/withdraw`],
    ['PUT', `/products/${LISTING.otherProduct}/stock`, { stock: 0 }],
    ['POST', `/products/${LISTING.otherProduct}/take-down`],
    ['POST', `/products/${LISTING.otherProduct}/put-back`],
  ];
  it.each(calls)('%s %s', async (method, path, body) => {
    openDraftOfB();
    product(LISTING.otherProduct).is_published = false; // so a put-back would change something
    const before = writable();
    const res = await asA(method, path, body);
    expect(res.status).toBe(404);
    expect(res.body.error.message).toMatch(/^(Product|Listing) not found$/);
    expect(writable()).toEqual(before);
  });

  it('the same ids work for their own seller (the 404 is the scope, not a bad id)', async () => {
    openDraftOfB();
    const res = await signedSend('GET', `${SELLER}/listings/${B_DRAFT}`, app, request, { token: TOKENS.otherSeller });
    expect(res.status).toBe(200);
    expect(res.body.data.sellerId).toBe(B);
  });
});

describe('sellerId in body or query is refused or ignored, never used', () => {
  it('POST /listings with a sellerId -> refused (validation), nothing written; even its own id', async () => {
    for (const sellerId of [B, A]) {
      const before = writable();
      const res = await asA('POST', '/listings', { sellerId, payload: { name: 'Sneaky AC' } });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(writable()).toEqual(before);
    }
  });

  it('a sellerId inside the payload, or next to it on a change or an edit, is refused', async () => {
    const created = await asA('POST', '/listings', { payload: { name: 'Acme Draft' } });
    expect(created.status).toBe(201);
    const before = writable();
    const tries: Array<[string, string, unknown]> = [
      ['POST', '/listings', { payload: { name: 'Sneaky AC', sellerId: B } }],
      ['POST', `/products/${LISTING.acmeProduct}/revisions`, { sellerId: B, payload: { price: 1 } }],
      ['PATCH', `/listings/${created.body.data.id}`, { sellerId: B, payload: { price: 1 }, expectedUpdatedAt: created.body.data.updatedAt }],
      ['PATCH', `/listings/${created.body.data.id}`, { payload: { price: 1, sellerId: B }, expectedUpdatedAt: created.body.data.updatedAt }],
    ];
    for (const [m, p, body] of tries) expect((await asA(m, p, body)).status, `${m} ${p}`).toBe(422);
    expect(writable()).toEqual(before);
  });

  it('POST /listings takes the seller from the session', async () => {
    const res = await asA('POST', '/listings', { payload: { name: 'Acme Draft' } });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ sellerId: A, authorKind: 'SELLER', status: 'DRAFT', kind: 'NEW' });
    expect(revision(res.body.data.id)).toMatchObject({ seller_id: A, author_kind: 'SELLER', created_by: 'u-owner' });
  });

  it("GET /listings?sellerId=B -> only A's rows (the query value is ignored)", async () => {
    openDraftOfB();
    for (const q of [`?sellerId=${B}`, `?sellerId=${A}`, '?sellerId=not-a-uuid', '']) {
      const res = await asA('GET', `/listings${q}`);
      expect(res.status, q).toBe(200);
      expect(res.body.data.revisions.map((r: any) => r.sellerId), q).toEqual([A]);
      expect(res.body.data.revisions.map((r: any) => r.id), q).toEqual([LISTING.acmeRevision]);
    }
  });

  it("GET /products lists only A's products", async () => {
    const res = await asA('GET', '/products');
    expect(res.status).toBe(200);
    expect(res.body.data.products.map((p: any) => p.productId)).toEqual([LISTING.acmeProduct]);
  });

  it('GET /listings still checks status and page', async () => {
    expect((await asA('GET', '/listings?status=LIVE')).status).toBe(422);
    expect((await asA('GET', '/listings?page=-1')).status).toBe(422);
    expect((await asA('GET', '/listings?status=APPROVED&page=0')).status).toBe(200);
  });
});

describe('displayOrder in a seller payload is refused', () => {
  it('POST /listings, POST revisions and PATCH refuse displayOrder (in the payload or beside it); nothing written', async () => {
    const created = await asA('POST', '/listings', { payload: { name: 'Acme Draft' } });
    const before = writable();
    const tries: Array<[string, string, unknown]> = [
      ['POST', '/listings', { payload: { name: 'Acme AC', displayOrder: 1 } }],
      ['POST', '/listings', { displayOrder: 1, payload: { name: 'Acme AC' } }],
      ['POST', `/products/${LISTING.acmeProduct}/revisions`, { payload: { displayOrder: 1 } }],
      ['PATCH', `/listings/${created.body.data.id}`, { payload: { displayOrder: 1 }, expectedUpdatedAt: created.body.data.updatedAt }],
    ];
    for (const [m, p, body] of tries) {
      const res = await asA(m, p, body);
      expect(res.status, `${m} ${p}`).toBe(422);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
    expect(writable()).toEqual(before);
  });
});

describe('a seller works on its own listings over HTTP', () => {
  it('draft -> edit -> submit -> withdraw; the writes are audited as SELLER with the session seller id', async () => {
    const created = await asA('POST', '/listings', { payload: { name: GOOD.name } });
    expect(created.status).toBe(201);
    const id = created.body.data.id;
    const edited = await asA('PATCH', `/listings/${id}`, { payload: GOOD, expectedUpdatedAt: created.body.data.updatedAt });
    expect(edited.status).toBe(200);
    expect(edited.body.data.payload).toMatchObject({ brand: 'Acme', price: 30000 });
    const stale = await asA('PATCH', `/listings/${id}`, { payload: { ...GOOD, price: 1 }, expectedUpdatedAt: created.body.data.updatedAt });
    expect(stale.status).toBe(409);
    const sent = await asA('POST', `/listings/${id}/submit`);
    expect(sent.status).toBe(200);
    expect(sent.body.data.status).toBe('SUBMITTED');
    const back = await asA('POST', `/listings/${id}/withdraw`);
    expect(back.status).toBe(200);
    expect(back.body.data.status).toBe('WITHDRAWN');
    const logs = fake.db.activity_logs.filter((l) => String(l.action).startsWith('ESS_LISTING_'));
    expect(logs.map((l) => l.action)).toEqual(['ESS_LISTING_DRAFTED', 'ESS_LISTING_SUBMITTED', 'ESS_LISTING_WITHDRAWN']); // an edit is not logged (as for staff)
    for (const l of logs) expect(l).toMatchObject({ actor_kind: 'SELLER', seller_id: A, actor_profile_id: 'u-owner' });
  });

  it('a change draft on its own product -> 201; the history shows it', async () => {
    const res = await asA('POST', `/products/${LISTING.acmeProduct}/revisions`, { payload: { price: 38000 } });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ kind: 'CHANGE', productId: LISTING.acmeProduct, authorKind: 'SELLER' });
    const history = await asA('GET', `/products/${LISTING.acmeProduct}/history`);
    expect(history.status).toBe(200);
    expect(history.body.data.revisions.map((r: any) => r.id)).toEqual([res.body.data.id, LISTING.acmeRevision]);
    // the staff reviewer of the approved revision is shown as "ESS team" (no staff name in a seller answer)
    expect(history.body.data.revisions[1].reviewedByName).toBe('ESS team');
  });

  it('stock, take-down and put-back of its own product', async () => {
    const stock = await asA('PUT', `/products/${LISTING.acmeProduct}/stock`, { stock: 0 });
    expect(stock.status).toBe(200);
    expect(stock.body.data).toMatchObject({ stock: 0, inStock: false });
    expect((await asA('PUT', `/products/${LISTING.acmeProduct}/stock`, { stock: -1 })).status).toBe(422);
    const down = await asA('POST', `/products/${LISTING.acmeProduct}/take-down`);
    expect(down.status).toBe(200);
    expect(down.body.data).toMatchObject({ isPublished: false, takenDownBy: 'SELLER' });
    const up = await asA('POST', `/products/${LISTING.acmeProduct}/put-back`);
    expect(up.status).toBe(200);
    expect(up.body.data).toMatchObject({ isPublished: true, takenDownBy: null });
    const logs = fake.db.activity_logs.filter((l) => String(l.action).startsWith('ESS_PRODUCT_'));
    expect(logs.map((l) => l.action)).toEqual(['ESS_PRODUCT_STOCK_SET', 'ESS_PRODUCT_TAKEN_DOWN', 'ESS_PRODUCT_PUT_BACK']);
    for (const l of logs) expect(l).toMatchObject({ actor_kind: 'SELLER', seller_id: A });
  });

  it('Review Focus 2: put-back after an ESS take-down -> 409 TAKEN_DOWN_BY_ESS; the product stays down; nothing written', async () => {
    Object.assign(product(LISTING.acmeProduct), { is_published: false, taken_down_by_kind: 'STAFF' });
    const before = writable();
    const res = await asA('POST', `/products/${LISTING.acmeProduct}/put-back`);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'TAKEN_DOWN_BY_ESS', message: 'ESS took this product down. Contact ESS.' });
    expect(product(LISTING.acmeProduct)).toMatchObject({ is_published: false, taken_down_by_kind: 'STAFF' });
    expect(writable()).toEqual(before);
    // a seller take-down of an ESS take-down keeps it ESS's
    expect((await asA('POST', `/products/${LISTING.acmeProduct}/take-down`)).body.data.takenDownBy).toBe('STAFF');
  });

  it('every seller answer is no-store', async () => {
    for (const [m, p] of [['GET', '/products'], ['GET', '/listings'], ['POST', `/products/${LISTING.acmeProduct}/take-down`]]) {
      expect((await asA(m, p)).headers['cache-control'], `${m} ${p}`).toBe('no-store');
    }
  });
});

describe('contract: admin and seller routes reach the same listingsService functions', () => {
  const METHODS = ['createNewDraft', 'createChangeDraft', 'editDraft', 'submit', 'withdraw', 'history', 'setStock', 'setPublished'] as const;
  const REV = '0a000000-0000-4000-8000-0000000000c1';
  const STAMP = '2026-12-21T00:00:00.000001+00:00';
  // the same calls on both sides; the admin create also names its seller
  const calls = (side: 'admin' | 'seller'): Array<[string, string, unknown?]> => [
    ['POST', '/listings', side === 'admin' ? { sellerId: '0a000000-0000-4000-8000-0000000000d1', payload: { name: 'X AC' } } : { payload: { name: 'X AC' } }],
    ['POST', `/products/${LISTING.acmeProduct}/revisions`, { payload: { price: 1 } }],
    ['PATCH', `/listings/${REV}`, { payload: { price: 1 }, expectedUpdatedAt: STAMP }],
    ['POST', `/listings/${REV}/submit`],
    ['POST', `/listings/${REV}/withdraw`],
    ['GET', `/products/${LISTING.acmeProduct}/history`],
    ['PUT', `/products/${LISTING.acmeProduct}/stock`, { stock: 1 }],
    ['POST', `/products/${LISTING.acmeProduct}/take-down`],
    ['POST', `/products/${LISTING.acmeProduct}/put-back`],
  ];

  it('each function is called once from the admin route and once from the seller route, the seller with its own scope', async () => {
    const rows = (await (getSupabaseClient() as any).from('integration_client_keys').select()).data as any[];
    rows[0].integration_clients.scopes = ['seller:access', 'admin:access'];
    integrationService.clearCache();
    const spies = Object.fromEntries(
      METHODS.map((m) => [m, vi.spyOn(listingsService, m as any).mockResolvedValue((m === 'history' ? [{ id: REV }] : { id: REV }) as never)]),
    ) as Record<(typeof METHODS)[number], ReturnType<typeof vi.spyOn>>;

    for (const [m, p, body] of calls('admin')) {
      const res = await signedSend(m, `${ADMIN}${p}`, app, request, { token: TOKENS.essStaff, body });
      expect(res.status, `admin ${m} ${p}`).toBeLessThan(300);
    }
    const adminCalls = Object.fromEntries(METHODS.map((m) => [m, spies[m].mock.calls.length]));
    for (const [m, p, body] of calls('seller')) {
      const res = await asA(m, p, body);
      expect(res.status, `seller ${m} ${p}`).toBeLessThan(300);
    }

    for (const m of METHODS) {
      const expected = m === 'setPublished' ? 2 : 1; // take-down and put-back
      expect(adminCalls[m], `admin ${m}`).toBe(expected);
      expect(spies[m].mock.calls.length - adminCalls[m], `seller ${m}`).toBe(expected);
      for (const args of spies[m].mock.calls.slice(adminCalls[m])) {
        const scope = m === 'history' ? args[0] : args[1];
        expect(scope, m).toEqual({ kind: 'SELLER', sellerId: A });
        if (m !== 'history') expect(args[0], m).toMatchObject({ kind: 'SELLER', seller: { sellerId: A, profileId: 'u-owner' } });
      }
    }
    // the seller create names its seller from the session
    expect(spies.createNewDraft.mock.calls[1][2]).toEqual({ sellerId: A, payload: { name: 'X AC' } });
    expect(spies.setPublished.mock.calls.slice(2).map((c) => c[3])).toEqual([false, true]);
  });

  it('GET /products and GET /listings, /listings/:id call listProducts, listRevisions and getRevision with the seller scope', async () => {
    const listProducts = vi.spyOn(listingsService, 'listProducts').mockResolvedValue({ products: [], page: 0, hasMore: false });
    const listRevisions = vi.spyOn(listingsService, 'listRevisions').mockResolvedValue({ revisions: [], page: 0, hasMore: false });
    const getRevision = vi.spyOn(listingsService, 'getRevision').mockResolvedValue({ id: REV } as never);
    expect((await asA('GET', '/products')).body.data).toEqual({ products: [], page: 0, hasMore: false });
    await asA('GET', `/listings?status=DRAFT&page=2&sellerId=${B}`);
    await asA('GET', `/listings/${REV}`);
    expect(listProducts).toHaveBeenCalledWith({ kind: 'SELLER', sellerId: A }, { page: undefined });
    expect(listRevisions).toHaveBeenCalledWith({ kind: 'SELLER', sellerId: A }, { status: 'DRAFT', page: 2 });
    expect(getRevision).toHaveBeenCalledWith({ kind: 'SELLER', sellerId: A }, REV);
  });
});

describe('no approve, reject or display-order route exists under /seller', () => {
  it('the router has no such route', () => {
    const paths: string[] = (essSellerRouter as any).stack.filter((l: any) => l.route).map((l: any) => String(l.route.path));
    expect(paths.length).toBeGreaterThan(2);
    for (const p of paths) expect(p).not.toMatch(/approve|reject|display-order/);
  });

  it('calling them answers 404 and never reaches the service', async () => {
    const approve = vi.spyOn(listingsService, 'approve');
    const reject = vi.spyOn(listingsService, 'reject');
    const order = vi.spyOn(listingsService, 'setDisplayOrder');
    for (const [m, p, body] of [
      ['POST', `/listings/${LISTING.acmeRevision}/approve`, { expectedUpdatedAt: '2026-12-01T00:00:00.000001+00:00' }],
      ['POST', `/listings/${LISTING.acmeRevision}/reject`, { reason: 'x', expectedUpdatedAt: '2026-12-01T00:00:00.000001+00:00' }],
      ['PUT', `/products/${LISTING.acmeProduct}/display-order`, { displayOrder: 1 }],
    ] as Array<[string, string, unknown]>) {
      expect((await asA(m, p, body)).status, `${m} ${p}`).toBe(404);
    }
    for (const s of [approve, reject, order]) expect(s).not.toHaveBeenCalled();
  });
});
