import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import app from '../src/app.js';
import { env } from '../src/config/env.js';
import { getSupabaseClient } from '../src/lib/supabase.js';
import { integrationService } from '../src/services/integration.service.js';
import { ESS_PRODUCT_PHOTOS_BUCKET } from '../src/services/mediaStorage.service.js';
import { PRODUCT_PAGE_SIZE, listingsService, staffListingActor } from '../src/services/marketplace/listings.service.js';
import { staffScope } from '../src/services/marketplace/scope.js';
import type { EssActor } from '../src/middleware/essActor.js';
import { LISTING, TOKENS, installSellerDb, signedSend, type Row, type SellerFake } from './helpers/sellerFakeDb.js';

vi.mock('../src/lib/supabase.js', () => ({ getSupabaseClient: vi.fn() }));

/**
 * S14 R2.2b, the work ChatGPT required before the seller portal is switched on: ESS closes an abandoned seller draft, ESS
 * takes over a seller's take-down without publishing, the photo file itself is checked, and long lists come in pages.
 */

const SELLER = '/api/v1/ess/seller';
const BASE = `${env.SUPABASE_URL.replace(/\/+$/, '')}/storage/v1/object/public/${ESS_PRODUCT_PHOTOS_BUCKET}/`;
const UUID = '0b1c2d3e-0000-4000-8000-000000000001';
const OWN_PATH = `sellers/SEL-0001/2026-12-21/${UUID}.jpg`;
const OWN = BASE + OWN_PATH;
const OTHERS = `${BASE}sellers/SEL-0005/2026-12-21/${UUID}.jpg`;
const ESS_DATE = `${BASE}2026-12-21/${UUID}.jpg`;
const GOOD = {
  name: 'Acme Inverter 1T', category: 'new_ac', brand: 'Acme', modelNumber: 'AC-100', warranty: '1 year', countryOfOrigin: 'India',
  price: 30000, mrp: 36000, imageUrl: OWN, starRating: '3', manufacturerName: 'Acme Traders Pvt Ltd',
  manufacturerAddress: 'Plot 4, MIDC, Pune 411001', consumerCare: '1800-000-1111',
};
const ADMIN: EssActor = { profileId: 'u-ess', email: 'ess@ess.test', name: 'ESS Staff', roles: ['ESS_ADMIN'], isPysAdmin: false };
const STAFF: EssActor = { ...ADMIN, roles: ['ESS_STAFF'] };
const MISSING = 'This photo is no longer available. Upload it again.';
const BAD_FILE = 'This photo cannot be used. Upload a JPEG, PNG or WebP photo smaller than 5 MB.';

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
const asB = (method: string, path: string, body?: unknown) => signedSend(method, `${SELLER}${path}`, app, request, { token: TOKENS.otherSeller, body });
const revision = (id: string) => fake.db.ess_product_revisions.find((r) => r.id === id)!;
const product = (id: string) => fake.db.ess_products.find((p) => p.id === id)!;
const logs = (action: string) => fake.db.activity_logs.filter((l) => l.action === action);
const approveCalls = () => fake.rpc.mock.calls.filter(([fn]) => fn === 'approve_ess_product_revision');

async function newDraft(payload: Row = GOOD): Promise<string> {
  const res = await asA('POST', '/listings', { payload });
  expect(res.status).toBe(201);
  return res.body.data.id;
}

describe('ESS closes a seller draft', () => {
  it('keeps the draft and its details, records admin, time and reason, and audits it', async () => {
    const id = await newDraft();
    const payload = structuredClone(revision(id).payload);
    const view = await listingsService.closeDraft(ADMIN, id, '  Left open since May  ', revision(id).updated_at);
    expect(view).toMatchObject({ status: 'WITHDRAWN', closedByEss: true, reviewReason: 'Left open since May', reviewedBy: 'u-ess' });
    expect(revision(id)).toMatchObject({ status: 'WITHDRAWN', reviewed_by: 'u-ess', review_reason: 'Left open since May', payload, created_by: 'u-owner' });
    expect(Number.isNaN(Date.parse(revision(id).reviewed_at))).toBe(false);
    expect(logs('ESS_LISTING_CLOSED')).toEqual([
      expect.objectContaining({ actor_profile_id: 'u-ess', details: expect.objectContaining({ revisionId: id, reason: 'Left open since May', sellerId: 'sel-1' }) }),
    ]);
  });

  it('the seller is told: reason shown, no ESS name, and the product can be changed again', async () => {
    const draft = await asA('POST', `/products/${LISTING.acmeProduct}/revisions`, { payload: { price: 1000 } });
    const id = draft.body.data.id;
    await listingsService.closeDraft(ADMIN, id, 'Wrong price', revision(id).updated_at);
    const one = (await asA('GET', `/products/${LISTING.acmeProduct}`)).body.data.product;
    expect(one).toMatchObject({ openRevision: null, lastRejection: null, lastClosed: { id, reason: 'Wrong price' } });
    const seen = (await asA('GET', `/listings/${id}`)).body.data;
    expect(seen).toMatchObject({ closedByEss: true, reviewReason: 'Wrong price', reviewedByName: 'ESS team' });
    expect(JSON.stringify(seen)).not.toContain('ESS Staff');
    expect((await asA('POST', `/products/${LISTING.acmeProduct}/revisions`, { payload: { price: 2000 } })).status).toBe(201);
  });

  it("a seller's own withdrawal is not shown as closed by ESS", async () => {
    const id = await newDraft();
    const res = await asA('POST', `/listings/${id}/withdraw`);
    expect(res.body.data).toMatchObject({ status: 'WITHDRAWN', closedByEss: false, reviewedAt: null });
  });

  it('refuses a changed draft, a sent listing, a finished one, an ESS draft, no reason and a non-admin; nothing is written', async () => {
    const id = await newDraft();
    const old = revision(id).updated_at;
    expect((await asA('PATCH', `/listings/${id}`, { payload: { ...GOOD, price: 31000 }, expectedUpdatedAt: old })).status).toBe(200);
    const staffDraft = await listingsService.createChangeDraft(staffListingActor(STAFF), staffScope(), LISTING.acmeProduct, { price: 39000 });
    const before = structuredClone(fake.db.ess_product_revisions);
    const now = revision(id).updated_at;
    await expect(listingsService.closeDraft(ADMIN, id, 'Old', old)).rejects.toMatchObject({ statusCode: 409, message: 'This listing changed. Reload it and try again.' });
    await expect(listingsService.closeDraft(ADMIN, id, '   ', now)).rejects.toMatchObject({ statusCode: 422 });
    await expect(listingsService.closeDraft(STAFF, id, 'Old', now)).rejects.toMatchObject({ statusCode: 403 });
    await expect(listingsService.closeDraft(ADMIN, staffDraft.id, 'Old', staffDraft.updatedAt)).rejects.toMatchObject({ statusCode: 409, message: 'This draft belongs to ESS. Withdraw it instead.' });
    await expect(listingsService.closeDraft(ADMIN, LISTING.acmeRevision, 'Old', now)).rejects.toMatchObject({ statusCode: 409 });
    expect(fake.db.ess_product_revisions).toEqual(before);
    expect((await asA('POST', `/listings/${id}/submit`)).status).toBe(200);
    await expect(listingsService.closeDraft(ADMIN, id, 'Old', revision(id).updated_at)).rejects.toMatchObject({
      statusCode: 409, message: 'The seller sent this listing for review. Approve or reject it.',
    });
    expect(logs('ESS_LISTING_CLOSED')).toEqual([]);
  });

  it('a save that lands between the read and the write wins: 409, the draft stays open', async () => {
    const id = await newDraft();
    const shown = revision(id).updated_at;
    const client = getSupabaseClient() as any;
    let reads = 0;
    vi.mocked(getSupabaseClient).mockReturnValue({
      ...client,
      from: (t: string) => {
        // the second use of the revisions table is the guarded write: the seller's save lands just before it
        if (t === 'ess_product_revisions' && ++reads === 2) revision(id).updated_at = 'moved';
        return client.from(t);
      },
    });
    await expect(listingsService.closeDraft(ADMIN, id, 'Old', shown)).rejects.toMatchObject({ statusCode: 409 });
    expect(revision(id)).toMatchObject({ status: 'DRAFT', review_reason: null });
  });
});

describe('ESS takes over a take-down by the seller', () => {
  it('changes who holds it, never publishes it, says so in the audit, and the seller cannot put it back', async () => {
    expect((await asA('POST', `/products/${LISTING.acmeProduct}/take-down`)).status).toBe(200);
    const seen: unknown[] = [];
    const row = product(LISTING.acmeProduct);
    let hidden = row.is_published;
    Object.defineProperty(row, 'is_published', { configurable: true, enumerable: true, get: () => hidden, set: (v) => (seen.push(v), (hidden = v)) });
    const res = await listingsService.setPublished(staffListingActor(STAFF), staffScope(), LISTING.acmeProduct, false);
    expect(res).toMatchObject({ isPublished: false, takenDownBy: 'STAFF' });
    expect(seen).toEqual([false]);
    const taken = logs('ESS_PRODUCT_TAKEN_DOWN');
    expect(taken).toHaveLength(2);
    expect(taken[0].details).not.toHaveProperty('previouslyTakenDownBy');
    expect(taken[1]).toMatchObject({ actor_profile_id: 'u-ess', details: { productId: LISTING.acmeProduct, previouslyTakenDownBy: 'SELLER' } });
    const back = await asA('POST', `/products/${LISTING.acmeProduct}/put-back`);
    expect(back.status).toBe(409);
    expect(back.body.error.code).toBe('TAKEN_DOWN_BY_ESS');
  });
});

describe('the photo file itself is checked', () => {
  it('a seller draft with a foreign, external, missing or unusable photo is not saved (422 on the photo)', async () => {
    const count = fake.db.ess_product_revisions.length;
    fake.storage.files[OWN_PATH] = null;
    const tries: Array<[string, string]> = [
      [OTHERS, 'Use a photo you uploaded for this seller.'],
      [ESS_DATE, 'Use a photo you uploaded for this seller.'],
      ['https://example.com/a.jpg', 'Use a photo you uploaded for this seller.'],
      [OWN, MISSING],
    ];
    for (const [imageUrl, message] of tries) {
      for (const path of ['/listings', `/products/${LISTING.acmeProduct}/revisions`]) {
        const res = await asA('POST', path, { payload: { name: 'X AC', imageUrl } });
        expect(res.status, imageUrl).toBe(422);
        expect(res.body.error.details).toEqual([expect.objectContaining({ field: 'payload.imageUrl', message })]);
      }
    }
    // storage is asked only about an address that passed, and with the plain path
    expect(new Set(fake.storage.info.mock.calls.map(([p]) => p))).toEqual(new Set([OWN_PATH]));
    for (const file of [{ contentType: 'text/html', size: 10 }, { contentType: 'image/svg+xml', size: 10 }, { contentType: 'image/png', size: 5 * 1024 * 1024 + 1 }, { contentType: 'image/png', size: 0 }, { size: 10 }, { contentType: 'image/png' }]) {
      fake.storage.files[OWN_PATH] = file;
      const res = await asA('POST', '/listings', { payload: { name: 'X AC', imageUrl: OWN } });
      expect(res.status, JSON.stringify(file)).toBe(422);
      expect(res.body.error.details[0].message).toBe(BAD_FILE);
    }
    expect(fake.db.ess_product_revisions).toHaveLength(count);
  });

  it('editing other fields does not judge the photo again; changing the photo does', async () => {
    const id = await newDraft();
    fake.storage.files[OWN_PATH] = null;
    const ok = await asA('PATCH', `/listings/${id}`, { payload: { ...GOOD, price: 29000 }, expectedUpdatedAt: revision(id).updated_at });
    expect(ok.status).toBe(200);
    const bad = await asA('PATCH', `/listings/${id}`, { payload: { ...GOOD, imageUrl: OTHERS }, expectedUpdatedAt: revision(id).updated_at });
    expect(bad.status).toBe(422);
    expect((await asA('PATCH', `/listings/${id}`, { payload: { ...GOOD, imageUrl: null }, expectedUpdatedAt: revision(id).updated_at })).status).toBe(200);
  });

  it('a photo gone after the draft was saved stops the submit (422); put back, it goes through', async () => {
    const id = await newDraft();
    fake.storage.files[OWN_PATH] = null;
    const res = await asA('POST', `/listings/${id}/submit`);
    expect(res.status).toBe(422);
    expect(res.body.error.details).toEqual([expect.objectContaining({ field: 'imageUrl', message: MISSING })]);
    expect(revision(id).status).toBe('DRAFT');
    delete fake.storage.files[OWN_PATH];
    expect((await asA('POST', `/listings/${id}/submit`)).status).toBe(200);
  });

  it('a photo gone after the submit stops the approval (409), reject still works its own way', async () => {
    const id = await newDraft();
    await asA('POST', `/listings/${id}/submit`);
    fake.storage.files[OWN_PATH] = null;
    await expect(listingsService.approve(ADMIN, id, revision(id).updated_at)).rejects.toMatchObject({ statusCode: 409, code: 'PHOTO_MISSING' });
    fake.storage.files[OWN_PATH] = { contentType: 'text/html', size: 10 };
    await expect(listingsService.approve(ADMIN, id, revision(id).updated_at)).rejects.toMatchObject({ statusCode: 409, code: 'PHOTO_BAD_FILE' });
    expect(approveCalls()).toEqual([]);
  });

  it('storage not answering is never "fine": 503, nothing written, nothing approved', async () => {
    const id = await newDraft();
    const other = await asA('POST', `/products/${LISTING.acmeProduct}/revisions`, { payload: { imageUrl: OWN } });
    expect((await asA('POST', `/listings/${other.body.data.id}/submit`)).status).toBe(200);
    const before = structuredClone(fake.db.ess_product_revisions);
    for (const fail of [async () => ({ data: null, error: { message: 'down', status: 500, statusCode: '500' } }), async () => { throw new Error('network'); }]) {
      fake.storage.info.mockImplementation(fail as any);
      expect((await asA('POST', '/listings', { payload: GOOD })).status).toBe(503);
      expect((await asA('POST', `/listings/${id}/submit`)).status).toBe(503);
      await expect(listingsService.approve(ADMIN, other.body.data.id, revision(other.body.data.id).updated_at)).rejects.toMatchObject({ statusCode: 503 });
    }
    expect(fake.db.ess_product_revisions).toEqual(before);
    expect(approveCalls()).toEqual([]);
  });

  it("ESS staff: an ESS photo or that seller's own photo is fine; another seller's, also when disguised, is refused at submit and approval", async () => {
    const act = staffListingActor(STAFF);
    const draft = async (imageUrl: string) => (await listingsService.createChangeDraft(act, staffScope(), LISTING.acmeProduct, { imageUrl })).id;
    for (const good of [ESS_DATE, OWN]) {
      const id = await draft(good);
      expect((await listingsService.submit(act, staffScope(), id)).status, good).toBe('SUBMITTED');
      await listingsService.withdraw(act, staffScope(), id);
    }
    for (const bad of [OTHERS, OTHERS.replace('sellers/SEL-0005/', 'sellers%2FSEL-0005%2F'), OTHERS.replace('/sellers/', '//sellers/'), `${BASE}a%3Fb.jpg`, `${BASE}2026-12-23/%61.jpg`, `${BASE}./2026-12-23/a.jpg`, `${BASE}2026-12-23/a.jpg?`]) {
      const id = await draft(bad);
      await expect(listingsService.submit(act, staffScope(), id), bad).rejects.toMatchObject({ statusCode: 422 });
      Object.assign(revision(id), { status: 'SUBMITTED' });
      await expect(listingsService.approve(ADMIN, id, revision(id).updated_at), bad).rejects.toMatchObject({ statusCode: 409, code: 'PHOTO_NOT_ALLOWED' });
      await listingsService.withdraw(act, staffScope(), id);
    }
    expect(approveCalls()).toEqual([]);
  });
});

describe('long lists come in pages', () => {
  it('seller products: every product exactly once, by name then id, and the last page says so', async () => {
    const extra = PRODUCT_PAGE_SIZE + 10;
    for (let i = 0; i < extra; i++) fake.db.ess_products.push({ ...structuredClone(product(LISTING.acmeProduct)), id: `bulk-${String(i).padStart(3, '0')}`, name: `Bulk ${i % 3}` });
    const first = (await asA('GET', '/products')).body.data;
    const second = (await asA('GET', '/products?page=1')).body.data;
    expect([first.page, first.hasMore, first.products.length]).toEqual([0, true, PRODUCT_PAGE_SIZE]);
    expect([second.page, second.hasMore, second.products.length]).toEqual([1, false, 11]);
    const ids = [...first.products, ...second.products].map((p: any) => p.productId);
    expect(new Set(ids).size).toBe(extra + 1);
    const names = [...first.products, ...second.products].map((p: any) => `${p.name}|${p.productId}`);
    expect(names).toEqual([...names].sort());
    expect((await asA('GET', '/products?page=9')).body.data).toEqual({ products: [], page: 9, hasMore: false });
    expect((await asA('GET', '/products?page=-1')).status).toBe(422);
  });

  it('exactly one full page has no next page', async () => {
    for (let i = 0; i < PRODUCT_PAGE_SIZE - 1; i++) fake.db.ess_products.push({ ...structuredClone(product(LISTING.acmeProduct)), id: `bulk-${i}` });
    expect((await asA('GET', '/products')).body.data).toMatchObject({ hasMore: false });
  });

  it("one product: the seller's own, 404 for another seller's or an unknown one", async () => {
    expect((await asA('GET', `/products/${LISTING.acmeProduct}`)).body.data.product).toMatchObject({ productId: LISTING.acmeProduct, stock: 5 });
    expect((await asB('GET', `/products/${LISTING.acmeProduct}`)).status).toBe(404);
    expect((await asA('GET', '/products/nope')).status).toBe(404);
  });

  it('view=new: past 100, only new listings that are not live, nothing lost, nothing of another seller', async () => {
    const at = (i: number) => `2026-12-20T00:00:00.${String(i).padStart(6, '0')}+00:00`;
    for (let i = 0; i < 130; i++) {
      fake.db.ess_product_revisions.push({
        ...structuredClone(revision(LISTING.acmeRevision)), id: `new-${String(i).padStart(3, '0')}`, product_id: `new-${i}`, status: i % 2 ? 'DRAFT' : 'REJECTED', created_at: at(i),
      });
    }
    fake.db.ess_product_revisions.push({ ...structuredClone(revision(LISTING.acmeRevision)), id: 'chg', kind: 'CHANGE', status: 'DRAFT', created_at: at(999) });
    const first = (await asA('GET', '/listings?view=new')).body.data;
    const second = (await asA('GET', '/listings?view=new&page=1')).body.data;
    expect([first.revisions.length, first.hasMore, second.revisions.length, second.hasMore]).toEqual([100, true, 30, false]);
    const ids = [...first.revisions, ...second.revisions].map((r: any) => r.id);
    expect(new Set(ids).size).toBe(130);
    expect(ids).not.toContain('chg');
    expect((await asB('GET', '/listings?view=new')).body.data.revisions).toEqual([]);
  });
});
