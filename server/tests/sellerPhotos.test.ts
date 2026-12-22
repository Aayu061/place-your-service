import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import app from '../src/app.js';
import { env } from '../src/config/env.js';
import { getSupabaseClient } from '../src/lib/supabase.js';
import { integrationService } from '../src/services/integration.service.js';
import { ESS_PRODUCT_PHOTOS_BUCKET, productPhotoStorage } from '../src/services/mediaStorage.service.js';
import { listingsService } from '../src/services/marketplace/listings.service.js';
import { isListingPhotoUrl, submitIssues } from '../src/validators/listing.validator.js';
import type { EssActor } from '../src/middleware/essActor.js';
import { AppError } from '../src/utils/errors.js';
import { LISTING, TOKENS, installSellerDb, signedSend, type Row, type SellerFake } from './helpers/sellerFakeDb.js';

vi.mock('../src/lib/supabase.js', () => ({ getSupabaseClient: vi.fn() }));

/**
 * S14 R2.2 Task 5: seller photos live in `ess-product-photos/sellers/<seller_code>/<IST date>/<uuid>.<ext>`. The code comes
 * from the session only. A seller imageUrl is valid only inside its own folder: checked at submit, and again (on its own)
 * when ESS approves a seller-authored revision. Seller A is Acme (sel-1, SEL-0001); seller B is Bright Cool (sel-5, SEL-0005).
 */

const SELLER = '/api/v1/ess/seller';
const BASE = `${env.SUPABASE_URL.replace(/\/+$/, '')}/storage/v1/object/public/${ESS_PRODUCT_PHOTOS_BUCKET}/`;
const UUID = '0b1c2d3e-0000-4000-8000-000000000001';
const OWN = `${BASE}sellers/SEL-0001/2026-12-21/${UUID}.jpg`;
const OTHERS = `${BASE}sellers/SEL-0005/2026-12-21/${UUID}.jpg`;
const ESS_DATE = `${BASE}2026-12-21/${UUID}.jpg`;
const A_OWNER = { sellerCode: 'SEL-0001' };
const GOOD = {
  name: 'Acme Inverter 1T', category: 'new_ac', brand: 'Acme', modelNumber: 'AC-100', warranty: '1 year', countryOfOrigin: 'India',
  price: 30000, mrp: 36000, imageUrl: OWN, starRating: '3', manufacturerName: 'Acme Traders Pvt Ltd',
  manufacturerAddress: 'Plot 4, MIDC, Pune 411001', consumerCare: '1800-000-1111',
};
const ADMIN: EssActor = { profileId: 'u-ess', email: 'ess@ess.test', name: 'ESS Staff', roles: ['ESS_ADMIN'], isPysAdmin: true };
const SELLER_PHOTO_TEXT = 'Use a photo you uploaded for this seller.';
const STAFF_PHOTO_TEXT = 'Use a photo uploaded to the ESS product photos';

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

describe('1. the seller upload link', () => {
  const PATH = /^sellers\/SEL-0001\/\d{4}-\d{2}-\d{2}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png$/;

  it('upload path is sellers/<session code>/<date>/<uuid>.<ext> and ignores any path-like field in the body', async () => {
    const res = await asA('POST', '/product-photos/upload-link', {
      contentType: 'image/png', sizeBytes: 120_000,
      path: 'sellers/SEL-0005/2026-12-21/x.png', sellerCode: 'SEL-0005', folder: '../2026-12-21', sellerId: 'sel-5',
    });
    expect(res.status).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.data.path).toMatch(PATH);
    expect(res.body.data.publicUrl).toBe(`https://x.supabase.co/storage/v1/object/public/${ESS_PRODUCT_PHOTOS_BUCKET}/${res.body.data.path}`);
    expect(fake.storage.buckets.every((b) => b === ESS_PRODUCT_PHOTOS_BUCKET)).toBe(true);
    expect(fake.storage.createSignedUploadUrl).toHaveBeenCalledTimes(1);
    expect(fake.storage.createSignedUploadUrl).toHaveBeenCalledWith(res.body.data.path);
    // seller B, same body: B's own folder
    const b = await asB('POST', '/product-photos/upload-link', { contentType: 'image/webp', sizeBytes: 10, sellerCode: 'SEL-0001' });
    expect(b.status).toBe(201);
    expect(b.body.data.path).toMatch(/^sellers\/SEL-0005\/\d{4}-\d{2}-\d{2}\/[0-9a-f-]{36}\.webp$/);
    // the upload link is audited as nothing (no row written anywhere)
    expect(fake.db.activity_logs).toEqual([]);
  });

  it('wrong type or over 5 MB -> 422, storage never asked', async () => {
    for (const body of [{ contentType: 'image/gif', sizeBytes: 10 }, { contentType: 'image/png', sizeBytes: 5 * 1024 * 1024 + 1 }, { contentType: 'image/png' }]) {
      const res = await asA('POST', '/product-photos/upload-link', body);
      expect(res.status, JSON.stringify(body)).toBe(422);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
    expect(fake.storage.createSignedUploadUrl).not.toHaveBeenCalled();
  });

  it('createSellerUploadLink refuses a malformed seller code and the same types and sizes as the admin link', async () => {
    await expect(productPhotoStorage.createSellerUploadLink('../ESS', { contentType: 'image/png', sizeBytes: 10 })).rejects.toThrow();
    await expect(productPhotoStorage.createSellerUploadLink('sel-0001', { contentType: 'image/png', sizeBytes: 10 })).rejects.toThrow();
    await expect(productPhotoStorage.createSellerUploadLink('SEL-0001', { contentType: 'image/gif', sizeBytes: 10 })).rejects.toThrow(/JPEG, PNG or WebP/);
    await expect(productPhotoStorage.createSellerUploadLink('SEL-0001', { contentType: 'image/png', sizeBytes: 5 * 1024 * 1024 + 1 })).rejects.toThrow(/5 MB/);
    expect(fake.storage.createSignedUploadUrl).not.toHaveBeenCalled();
    const ok = await productPhotoStorage.createSellerUploadLink('SEL-0001', { contentType: 'image/jpeg', sizeBytes: 10 });
    expect(ok.path).toMatch(/^sellers\/SEL-0001\/\d{4}-\d{2}-\d{2}\/[0-9a-f-]{36}\.jpg$/);
  });
});

describe('isListingPhotoUrl with an owner (seller rule)', () => {
  it('2. own-folder URL accepted', () => {
    for (const ext of ['jpg', 'png', 'webp']) expect(isListingPhotoUrl(`${BASE}sellers/SEL-0001/2026-12-21/${UUID}.${ext}`, A_OWNER), ext).toBe(true);
  });

  it("3. another seller's folder refused", () => {
    expect(isListingPhotoUrl(OTHERS, A_OWNER)).toBe(false);
    expect(isListingPhotoUrl(`${BASE}sellers/SEL-00011/2026-12-21/${UUID}.jpg`, A_OWNER)).toBe(false);
    expect(isListingPhotoUrl(`${BASE}sellers/SEL-000/2026-12-21/${UUID}.jpg`, A_OWNER)).toBe(false);
    expect(isListingPhotoUrl(`${BASE}sellers/sel-0001/2026-12-21/${UUID}.jpg`, A_OWNER)).toBe(false);
  });

  it('4. ESS date folder refused for a seller', () => {
    expect(isListingPhotoUrl(ESS_DATE, A_OWNER)).toBe(false);
    expect(isListingPhotoUrl(`${BASE}ac-1.jpg`, A_OWNER)).toBe(false);
    // and any other shape inside its own folder
    for (const tail of [`${UUID}.jpg`, `2026-12-21/x/${UUID}.jpg`, '2026-12-21/photo.jpg', `2026-12-21/${UUID}.gif`, `2026-12-21/${UUID}.JPG`, `2026-12-21/${UUID}.jpeg`, `12-21/${UUID}.jpg`]) {
      expect(isListingPhotoUrl(`${BASE}sellers/SEL-0001/${tail}`, A_OWNER), tail).toBe(false);
    }
  });

  it('5. outside origin, query, hash, "..", "%2e" or a backslash refused', () => {
    const tricks = [
      `https://evil.example.com/storage/v1/object/public/${ESS_PRODUCT_PHOTOS_BUCKET}/sellers/SEL-0001/2026-12-21/${UUID}.jpg`,
      `${OWN}?x=1`,
      `${OWN}#frag`,
      `${BASE}sellers/SEL-0001/../SEL-0005/2026-12-21/${UUID}.jpg`,
      `${BASE}sellers/SEL-0005/../SEL-0001/2026-12-21/${UUID}.jpg`,
      `${BASE}sellers/SEL-0001/%2e%2e/SEL-0005/2026-12-21/${UUID}.jpg`,
      `${BASE}sellers/SEL-0001/%2E%2E/2026-12-21/${UUID}.jpg`,
      `${BASE}sellers/SEL-0001/%2E./2026-12-21/${UUID}.jpg`,
      `${BASE}sellers/SEL-0001\\2026-12-21\\${UUID}.jpg`,
      `${BASE}sellers%2FSEL-0001%2F2026-12-21%2F${UUID}.jpg`,
      `${env.SUPABASE_URL}/storage/v1/object/public/other-bucket/sellers/SEL-0001/2026-12-21/${UUID}.jpg`,
      OWN.replace('https://', 'https://user:pw@'),
      OWN.replace(/^https?:/, 'ftp:'),
      'not a url',
      '',
    ];
    for (const t of tricks) expect(isListingPhotoUrl(t, A_OWNER), t).toBe(false);
  });

  it('a malformed owner code accepts nothing', () => {
    expect(isListingPhotoUrl(`${BASE}sellers/x/2026-12-21/${UUID}.jpg`, { sellerCode: 'x' })).toBe(false);
    expect(isListingPhotoUrl(`${BASE}sellers/.*/2026-12-21/${UUID}.jpg`, { sellerCode: '.*' })).toBe(false);
  });

  it('6. staff rule unchanged', () => {
    // without an owner: any photo file of the bucket, an ESS date folder and seller folders included
    for (const ok of [ESS_DATE, OWN, OTHERS, `${BASE}ac-1.jpg`, `${BASE}a.JPEG`]) expect(isListingPhotoUrl(ok), ok).toBe(true);
    for (const bad of [`${OWN}?x=1`, `${BASE}sellers/SEL-0001/../a.jpg`, `${BASE}a%2ejpg`, `${BASE}a\\b.jpg`, 'https://example.com/a.jpg', `${BASE}a.gif`]) {
      expect(isListingPhotoUrl(bad), bad).toBe(false);
    }
    expect(submitIssues({ ...GOOD, imageUrl: ESS_DATE } as any)).toEqual([]);
    expect(submitIssues({ ...GOOD, imageUrl: 'https://example.com/a.jpg' } as any)).toEqual([{ field: 'imageUrl', message: STAFF_PHOTO_TEXT }]);
    // with the owner: the seller text
    expect(submitIssues({ ...GOOD, imageUrl: ESS_DATE } as any, A_OWNER)).toEqual([{ field: 'imageUrl', message: SELLER_PHOTO_TEXT }]);
    expect(submitIssues({ ...GOOD } as any, A_OWNER)).toEqual([]);
  });
});

describe('7. seller submit', () => {
  async function draftOf(imageUrl: string) {
    const created = await asA('POST', '/listings', { payload: { ...GOOD, imageUrl } });
    expect(created.status).toBe(201);
    return created.body.data.id as string;
  }

  it('seller submit with a foreign photo → 422 on imageUrl "Use a photo you uploaded for this seller."', async () => {
    for (const foreign of [OTHERS, ESS_DATE, `${BASE}ac-1.jpg`]) {
      // R2.2b: such a draft can no longer be saved, so an older one is put straight into the database
      const id = await draftOf(OWN);
      fake.db.ess_product_revisions.find((r) => r.id === id)!.payload.imageUrl = foreign;
      const before = structuredClone(fake.db.ess_product_revisions);
      const res = await asA('POST', `/listings/${id}/submit`);
      expect(res.status, foreign).toBe(422);
      expect(res.body.error.details).toEqual([expect.objectContaining({ field: 'imageUrl', message: SELLER_PHOTO_TEXT })]);
      expect(fake.db.ess_product_revisions).toEqual(before);
      expect((await asA('POST', `/listings/${id}/withdraw`)).status).toBe(200);
    }
  });

  it('an own-folder photo submits (200)', async () => {
    const id = await draftOf(OWN);
    const res = await asA('POST', `/listings/${id}/submit`);
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('SUBMITTED');
  });

  it('a change draft that sets a foreign photo is refused too; one that leaves the photo alone is not judged on it', async () => {
    const change = await asA('POST', `/products/${LISTING.acmeProduct}/revisions`, { payload: { imageUrl: OWN } });
    expect(change.status).toBe(201);
    fake.db.ess_product_revisions.find((r) => r.id === change.body.data.id)!.payload.imageUrl = OTHERS;
    const res = await asA('POST', `/listings/${change.body.data.id}/submit`);
    expect(res.status).toBe(422);
    expect(res.body.error.details).toEqual([expect.objectContaining({ field: 'imageUrl', message: SELLER_PHOTO_TEXT })]);
    expect((await asA('POST', `/listings/${change.body.data.id}/withdraw`)).status).toBe(200);
    const price = await asA('POST', `/products/${LISTING.acmeProduct}/revisions`, { payload: { price: 29000 } });
    expect((await asA('POST', `/listings/${price.body.data.id}/submit`)).status).toBe(200);
  });
});

describe('8. approval re-checks the photo of a seller-authored revision', () => {
  const STAMP = '2026-12-21T09:00:00.000001+00:00';
  /** A SUBMITTED revision put straight into the database: submit never ran, so approve must check on its own. */
  function submitted(over: Row): Row {
    const row: Row = {
      id: `0a000000-0000-4000-8000-${String(Math.floor(Math.random() * 1e12)).padStart(12, '0')}`, product_id: 'acme-new-1', seller_id: 'sel-1',
      kind: 'NEW', payload: { ...GOOD }, status: 'SUBMITTED', base_updated_at: null, before: null, author_kind: 'SELLER', created_by: 'u-owner',
      submitted_at: STAMP, submitted_by: 'u-owner', reviewed_at: null, reviewed_by: null, review_reason: null, created_at: STAMP, updated_at: STAMP,
      ...over,
    };
    fake.db.ess_product_revisions.push(row);
    return row;
  }
  const approveCalls = () => fake.rpc.mock.calls.filter(([fn]) => fn === 'approve_ess_product_revision');
  /** The approve function, as far as this test needs it: mark the revision APPROVED. */
  function approveRpcOk() {
    const inner = fake.rpc.getMockImplementation()!;
    fake.rpc.mockImplementation(async (fn: string, args: any) => {
      if (fn !== 'approve_ess_product_revision') return inner(fn, args);
      const rev = fake.db.ess_product_revisions.find((r) => r.id === args.p_revision)!;
      Object.assign(rev, { status: 'APPROVED', reviewed_by: args.p_actor, reviewed_at: STAMP });
      return { data: { productId: rev.product_id, kind: rev.kind }, error: null };
    });
  }

  it('approve of a SELLER-authored revision whose imageUrl is outside that seller\'s folder → 409 PHOTO_NOT_SELLERS "This photo does not belong to the seller. Reject the listing."', async () => {
    approveRpcOk();
    const bad = [
      OTHERS,
      ESS_DATE,
      `${BASE}ac-1.jpg`,
      `${BASE}sellers/SEL-0001/../SEL-0005/2026-12-21/${UUID}.jpg`,
      `${BASE}sellers/SEL-0001/%2E%2E/2026-12-21/${UUID}.jpg`,
      `${BASE}sellers/SEL-0001\\2026-12-21\\${UUID}.jpg`,
      `${OWN}?v=2`,
      'https://example.com/a.jpg',
    ];
    for (const imageUrl of bad) {
      const rev = submitted({ payload: { ...GOOD, imageUrl } });
      const before = structuredClone(rev);
      const err = await listingsService.approve(ADMIN, rev.id, rev.updated_at).then(
        () => null,
        (e) => e,
      );
      expect(err, imageUrl).toBeInstanceOf(AppError);
      expect(err).toMatchObject({ statusCode: 409, code: 'PHOTO_NOT_SELLERS', message: 'This photo does not belong to the seller. Reject the listing.' });
      expect(rev).toEqual(before);
    }
    // a CHANGE revision of B's product carrying A's photo: checked against B (the revision's seller), not the photo's
    const change = submitted({ seller_id: 'sel-5', product_id: LISTING.otherProduct, kind: 'CHANGE', payload: { imageUrl: OWN }, created_by: 'u-other' });
    await expect(listingsService.approve(ADMIN, change.id, change.updated_at)).rejects.toMatchObject({ code: 'PHOTO_NOT_SELLERS' });
    expect(approveCalls()).toEqual([]);
    expect(fake.db.activity_logs.filter((l) => l.action === 'ESS_LISTING_APPROVED')).toEqual([]);
  });

  it('an own-folder photo, no photo, or a STAFF-authored revision with an ESS photo goes on to the database function', async () => {
    approveRpcOk();
    const own = submitted({});
    expect((await listingsService.approve(ADMIN, own.id, own.updated_at)).status).toBe('APPROVED');
    const noPhoto = submitted({ kind: 'CHANGE', product_id: LISTING.acmeProduct, payload: { price: 29000 } });
    expect((await listingsService.approve(ADMIN, noPhoto.id, noPhoto.updated_at)).status).toBe('APPROVED');
    const staff = submitted({ author_kind: 'STAFF', created_by: 'u-ess', submitted_by: 'u-ess', product_id: 'acme-new-2', payload: { ...GOOD, imageUrl: ESS_DATE } });
    expect((await listingsService.approve(ADMIN, staff.id, staff.updated_at)).status).toBe('APPROVED');
    expect(approveCalls().map(([, a]) => a.p_revision)).toEqual([own.id, noPhoto.id, staff.id]);
  });

  it('an unknown revision id still answers 404 from the database function', async () => {
    fake.rpc.mockImplementation(async (fn: string) =>
      fn === 'approve_ess_product_revision' ? { data: null, error: { code: 'P0001', message: 'REVISION_NOT_FOUND: does not exist' } } : { data: null, error: null },
    );
    await expect(listingsService.approve(ADMIN, '0a000000-0000-4000-8000-0000000000ff', STAMP)).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe('9. the admin photo picker', () => {
  it('admin photo list never includes sellers/ paths', async () => {
    fake.storage.listing[''] = [{ name: 'sellers' }, { name: '2026-12-21' }, { name: 'SEL-0001' }];
    fake.storage.listing['2026-12-21'] = [{ name: `${UUID}.jpg`, created_at: '2026-12-21T10:00:00Z' }];
    fake.storage.listing.sellers = [{ name: 'SEL-0001' }];
    fake.storage.listing['sellers/SEL-0001'] = [{ name: '2026-12-21' }];
    fake.storage.listing['sellers/SEL-0001/2026-12-21'] = [{ name: `${UUID}.png` }];
    const photos = await productPhotoStorage.list();
    expect(photos.map((p) => p.path)).toEqual([`2026-12-21/${UUID}.jpg`]);
    expect(photos.some((p) => p.path.startsWith('sellers/') || p.publicUrl.includes('/sellers/'))).toBe(false);
    expect(fake.storage.list.mock.calls.map(([prefix]) => prefix)).toEqual(['', '2026-12-21']);
  });
});
