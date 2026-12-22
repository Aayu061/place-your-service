import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import app from '../src/app.js';
import { env } from '../src/config/env.js';
import { getSupabaseClient } from '../src/lib/supabase.js';
import { integrationService } from '../src/services/integration.service.js';
import { ESS_PRODUCT_PHOTOS_BUCKET } from '../src/services/mediaStorage.service.js';
import { TOKENS, installSellerDb, signedSend, type Row, type SellerFake } from './helpers/sellerFakeDb.js';

vi.mock('../src/lib/supabase.js', () => ({ getSupabaseClient: vi.fn() }));

/** S14 R2.2b: ESS staff delete an uploaded ESS product photo, only while nothing uses it. */

const URL = '/api/v1/ess/admin/product-photos/delete';
const BASE = `${env.SUPABASE_URL.replace(/\/+$/, '')}/storage/v1/object/public/${ESS_PRODUCT_PHOTOS_BUCKET}/`;
const PATH = '2026-12-23/0b1c2d3e-0000-4000-8000-00000000000a.png';
const OTHER = '2026-12-23/0b1c2d3e-0000-4000-8000-00000000000b.png';

const PRODUCT_TEXT = "This photo is used by a product. Change the product's photo first.";
const LISTING_TEXT = 'This photo is used by a listing. Change or close that listing first.';
const APPROVED_TEXT = 'This photo belongs to an approved listing and is kept for the record.';

let fake: SellerFake;
beforeEach(() => {
  fake = installSellerDb();
  fake.db.integration_client_keys[0].integration_clients.scopes = ['admin:access'];
  integrationService.clearCache();
});
afterEach(() => vi.restoreAllMocks());

const send = (body: unknown, token: string | undefined = TOKENS.grantToo) => signedSend('POST', URL, app, request, { token, body });
const del = (path: string = PATH) => send({ path });
const product = (imageUrl: string) => (fake.db.ess_products[0].image_url = imageUrl);
const revision = (status: string, imageUrl: string) =>
  fake.db.ess_product_revisions.push({ id: `rev-${status}`, product_id: 'p-new', status, payload: { imageUrl } } as Row);

/** Makes one usage read answer with a database error: the product read, or the revision read for one status. */
function breakRead(table: string, status?: string) {
  const client = vi.mocked(getSupabaseClient)() as any;
  vi.mocked(getSupabaseClient).mockReturnValue({
    ...client,
    from: (t: string) => {
      const q = client.from(t);
      if (t !== table) return q;
      let wanted = status === undefined;
      const inner = q.in;
      q.in = (c: string, vs: string[]) => {
        if (c === 'status' && status && vs.includes(status)) wanted = true;
        return inner(c, vs);
      };
      const run = q.then;
      q.then = (res: any, rej: any) =>
        wanted ? Promise.resolve({ data: null, error: { message: 'connection lost' } }).then(res, rej) : run(res, rej);
      return q;
    },
  });
}

const nothingDeleted = () => {
  expect(fake.storage.remove).not.toHaveBeenCalled();
  expect(fake.db.activity_logs).toEqual([]);
};

describe('a photo nothing uses', () => {
  it('is removed from the product photo bucket, answered and logged', async () => {
    product(`${BASE}${OTHER}`);
    revision('SUBMITTED', `${BASE}${OTHER}`);
    const res = await del();
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.data).toEqual({ deleted: true, path: PATH });
    expect(fake.storage.remove).toHaveBeenCalledTimes(1);
    expect(fake.storage.remove).toHaveBeenCalledWith([PATH]);
    expect(fake.storage.buckets).toEqual([ESS_PRODUCT_PHOTOS_BUCKET]);
    expect(fake.db.activity_logs).toHaveLength(1);
    expect(fake.db.activity_logs[0]).toMatchObject({
      actor_profile_id: 'u-grant', action: 'ESS_PRODUCT_PHOTO_DELETED', entity_type: 'PRODUCT_PHOTO', details: { path: PATH },
    });
  });

  it('jpg and webp names are accepted', async () => {
    for (const ext of ['jpg', 'webp']) expect((await del(PATH.replace('png', ext))).status, ext).toBe(200);
  });

  it('REJECTED and WITHDRAWN listings do not block', async () => {
    revision('REJECTED', `${BASE}${PATH}`);
    revision('WITHDRAWN', `${BASE}${PATH}`);
    expect((await del()).status).toBe(200);
    expect(fake.storage.remove).toHaveBeenCalledWith([PATH]);
  });

  it('a file that is already gone is still a success, with no log row', async () => {
    fake.storage.remove.mockResolvedValueOnce({ data: [], error: null });
    const res = await del();
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ deleted: true, path: PATH });
    expect(fake.db.activity_logs).toEqual([]);
  });

  it('a failed log write does not fail the delete', async () => {
    const client = vi.mocked(getSupabaseClient)() as any;
    vi.mocked(getSupabaseClient).mockReturnValue({
      ...client,
      from: (t: string) => (t === 'activity_logs' ? { insert: async () => ({ error: { message: 'down' } }) } : client.from(t)),
    });
    expect((await del()).status).toBe(200);
  });
});

describe('a photo in use is kept', () => {
  const refused = async (message: string) => {
    const res = await del();
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('PHOTO_IN_USE');
    expect(res.body.error.message).toBe(message);
    nothingDeleted();
  };

  it('by a product', async () => {
    product(`${BASE}${PATH}`);
    await refused(PRODUCT_TEXT);
  });

  it('by a product on any host, with a query string or a fragment', async () => {
    for (const url of [
      `https://old.example.com/storage/v1/object/public/${ESS_PRODUCT_PHOTOS_BUCKET}/${PATH}`,
      `${BASE}${PATH}?v=2`,
      `${BASE}${PATH}#top`,
    ]) {
      product(url);
      await refused(PRODUCT_TEXT);
    }
  });

  it('by a draft or a submitted listing', async () => {
    for (const status of ['DRAFT', 'SUBMITTED']) {
      fake.db.ess_product_revisions.length = 0;
      revision(status, `${BASE}${PATH}?v=1`);
      await refused(LISTING_TEXT);
    }
  });

  it('by an approved listing in the history', async () => {
    revision('APPROVED', `${BASE}${PATH}`);
    await refused(APPROVED_TEXT);
  });

  it('by the record of what an approved change replaced', async () => {
    revision('APPROVED', `${BASE}${OTHER}`);
    Object.assign(fake.db.ess_product_revisions.at(-1)!, { before: { imageUrl: `${BASE}${PATH}` } });
    await refused(APPROVED_TEXT);
  });

  it('a product is named before a listing, an open listing before the history', async () => {
    revision('APPROVED', `${BASE}${PATH}`);
    revision('DRAFT', `${BASE}${PATH}`);
    await refused(LISTING_TEXT);
    product(`${BASE}${PATH}`);
    await refused(PRODUCT_TEXT);
  });
});

describe('failures', () => {
  it('a failed read of the replaced values deletes nothing', async () => {
    const client = vi.mocked(getSupabaseClient)() as any;
    vi.mocked(getSupabaseClient).mockReturnValue({
      ...client,
      from: (t: string) => {
        const q = client.from(t);
        const like = q.like;
        q.like = (c: string, pattern: string) => {
          if (c === 'before->>imageUrl') q.then = (res: any, rej: any) => Promise.resolve({ data: null, error: { message: 'connection lost' } }).then(res, rej);
          return like(c, pattern);
        };
        return q;
      },
    });
    expect((await del()).status).toBe(500);
    nothingDeleted();
  });

  it.each([
    ['products', 'ess_products', undefined],
    ['open listings', 'ess_product_revisions', 'DRAFT'],
    ['approved listings', 'ess_product_revisions', 'APPROVED'],
  ])('a failed read of %s deletes nothing', async (_name, table, status) => {
    breakRead(table, status);
    const res = await del();
    expect(res.status).toBe(500);
    nothingDeleted();
  });

  it('a storage error or a thrown storage call is 503, with no log row', async () => {
    fake.storage.remove.mockResolvedValueOnce({ data: null, error: { message: 'bucket down' } });
    fake.storage.remove.mockRejectedValueOnce(new Error('network'));
    for (let i = 0; i < 2; i++) {
      const res = await del();
      expect(res.status).toBe(503);
      expect(res.body.error).toMatchObject({ code: 'PHOTO_DELETE_UNAVAILABLE', message: 'The photo could not be deleted just now. Please try again.' });
    }
    expect(fake.db.activity_logs).toEqual([]);
  });
});

describe('what may be asked', () => {
  it.each([
    ['a seller folder', { path: `sellers/SEL-0001/${PATH}` }],
    ['a seller folder through ..', { path: `2026-12-23/../sellers/SEL-0001/${PATH}` }],
    ['..', { path: `../${PATH}` }],
    ['an encoded slash', { path: PATH.replace('/', '%2F') }],
    ['an uppercase uuid', { path: PATH.replace('00000000000a', '00000000000A') }],
    ['an uppercase extension', { path: PATH.replace('png', 'PNG') }],
    ['another extension', { path: PATH.replace('png', 'gif') }],
    ['a trailing newline', { path: `${PATH}\n` }],
    ['a leading slash', { path: `/${PATH}` }],
    ['a full address', { path: `${BASE}${PATH}` }],
    ['a query string', { path: `${PATH}?x=1` }],
    ['a LIKE wildcard', { path: '%' }],
    ['no path', {}],
    ['a path that is not text', { path: [PATH] }],
    ['an extra field', { path: PATH, bucket: 'service-report-media' }],
  ])('%s is 400 and storage is never called', async (_name, body) => {
    const res = await send(body);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(fake.storage.buckets).toEqual([]);
    nothingDeleted();
  });

  it('a seller login is 403, no token and no signature are 401', async () => {
    expect((await send({ path: PATH }, TOKENS.owner)).status).toBe(403);
    expect((await signedSend('POST', URL, app, request, { body: { path: PATH } })).status).toBe(401);
    expect((await signedSend('POST', URL, app, request, { token: TOKENS.grantToo, body: { path: PATH }, signed: false })).status).toBe(401);
    nothingDeleted();
  });

  it('a server key without the admin scope is 403', async () => {
    fake.db.integration_client_keys[0].integration_clients.scopes = ['seller:access'];
    integrationService.clearCache();
    expect((await del()).status).toBe(403);
    nothingDeleted();
  });
});
