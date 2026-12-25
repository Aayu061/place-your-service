import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import app from '../src/app.js';
import { resetSellerLimits } from '../src/middleware/sellerLimits.js';
import { integrationService } from '../src/services/integration.service.js';
import { LISTING, TOKENS, installSellerDb, signedSend, type SellerFake } from './helpers/sellerFakeDb.js';

vi.mock('../src/lib/supabase.js', () => ({ getSupabaseClient: vi.fn(), createAuthClient: vi.fn() }));

const SELLER = '/api/v1/ess/seller';
const ADMIN = '/api/v1/ess/admin';
const TEXT = 'Too many requests. Please wait a few minutes.';

let fake: SellerFake;
beforeEach(() => {
  vi.stubEnv('SELLER_PORTAL_ENABLED', 'true');
  fake = installSellerDb();
  fake.db.integration_client_keys[0].integration_clients.scopes = ['seller:access', 'admin:access'];
  integrationService.clearCache();
  resetSellerLimits(); // also the two per-address ones, so no test counts another's calls
  for (const m of ['log', 'warn', 'error', 'debug'] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const call = (method: string, url: string, token?: string, body?: unknown) => signedSend(method, url, app, request, { token, body });
const me = (token = TOKENS.owner) => call('GET', `${SELLER}/me`, token);
const stock = (token = TOKENS.owner, product: string = LISTING.acmeProduct) => call('PUT', `${SELLER}/products/${product}/stock`, token, { stock: 3 });
const uploadLink = (token = TOKENS.owner) => call('POST', `${SELLER}/product-photos/upload-link`, token, { contentType: 'image/jpeg', sizeBytes: 1000 });
const unsigned = (url: string) => request(app).get(url);
const signInTry = () => request(app).post(`${SELLER}/sign-in/attempt`).send({});

async function times(n: number, send: () => PromiseLike<{ status: number }>) {
  const statuses: number[] = [];
  for (let i = 0; i < n; i++) statuses.push((await send()).status);
  return statuses;
}
const expectRefused = (res: any) => {
  expect(res.status).toBe(429);
  expect(res.body).toEqual({ success: false, error: { code: 'SELLER_RATE_LIMITED', message: TEXT } });
};

describe('limits per seller user', { timeout: 30_000 }, () => { // hundreds of requests each
  it('300 requests, then 429; admin and the public site routes still answer; another user is not affected', async () => {
    expect(await times(300, () => me())).not.toContain(429);
    expectRefused(await me());
    expect((await call('GET', `${ADMIN}/me`, TOKENS.essStaff)).status).toBe(200);
    expect((await call('GET', '/api/v1/ess/ping')).status).toBe(200);
    expect((await me(TOKENS.otherSeller)).status).toBe(200);
    expectRefused(await me());
  });

  it('counted by seller user, not by token or address: another session and address of the same user is still refused', async () => {
    await times(300, () => me());
    expectRefused(await me().set('X-Forwarded-For', '198.51.100.9'));
  });

  it('reads do not use up writes: 100 reads, then 60 writes, then 429 for a write while reads still answer', async () => {
    expect(await times(100, () => me())).not.toContain(429);
    expect(await times(60, () => stock())).not.toContain(429);
    expectRefused(await stock());
    expect((await me()).status).toBe(200);
  });

  it('61 writes spread over listing, stock and enquiry routes hit the one write limit', async () => {
    const writes = [
      () => call('POST', `${SELLER}/listings/${LISTING.acmeRevision}/submit`, TOKENS.owner),
      () => stock(),
      () => call('POST', `${SELLER}/enquiries/line-1/quote`, TOKENS.owner, {}),
    ];
    let i = 0;
    expect(await times(60, () => writes[i++ % 3]())).not.toContain(429);
    for (const write of writes) expectRefused(await write());
  });

  it('30 photo upload links an hour: the 31st is refused, other writes still pass, another user still gets one', async () => {
    expect(await times(30, () => uploadLink())).toEqual(Array(30).fill(201));
    expectRefused(await uploadLink());
    expect(fake.storage.createSignedUploadUrl).toHaveBeenCalledTimes(30);
    expect((await stock()).status).not.toBe(429);
    expect((await uploadLink(TOKENS.otherSeller)).status).toBe(201);
  });
});

describe('limits per calling address', { timeout: 30_000 }, () => {
  const limitOf = async (r: PromiseLike<{ headers: Record<string, string> }>) => (await r).headers['ratelimit-limit'];

  it('today\'s numbers stay: ESS and admin 1000, the public API 100; seller paths 1000, sign-in 300', async () => {
    expect(await limitOf(call('GET', '/api/v1/ess/ping'))).toBe('1000');
    expect(await limitOf(unsigned(`${ADMIN}/me`))).toBe('1000');
    expect(await limitOf(unsigned('/api/v1/no-such-route'))).toBe('100');
    expect(await limitOf(unsigned(`${SELLER}/me`))).toBe('1000');
    expect(await limitOf(signInTry())).toBe('300');
    expect(await limitOf(request(app).post(`${ADMIN}/sign-in/attempt`).send({}))).toBe('300');
  });

  it('seller calls do not use up the shop\'s limit, and an unsigned caller is still bounded by address', async () => {
    const left = async () => Number((await call('GET', '/api/v1/ess/ping')).headers['ratelimit-remaining']);
    const before = await left();
    expect(await times(1000, () => unsigned(`${SELLER}/me`))).not.toContain(429);
    const no = await unsigned(`${SELLER}/me`);
    expect(no.status).toBe(429);
    expect(no.body.error.code).toBe('RATE_LIMIT_EXCEEDED');
    expect(await left()).toBe(before - 1);
    // any spelling Express routes to the seller router counts here, never against the shop
    expect((await unsigned('/api/v1/ess/Seller/me')).status).toBe(429);
    expect(await left()).toBe(before - 2);
  });

  it('a full sign-in limiter (both paths, 300) leaves public, admin and seller routes answering', async () => {
    expect(await times(300, signInTry)).not.toContain(429);
    expectRefused(await signInTry());
    expectRefused(await request(app).post(`${ADMIN}/sign-in/success`).send({}));
    expectRefused(await request(app).post('/api/v1/ess/seller/Sign-In/attempt').send({}));
    expect((await call('GET', '/api/v1/ess/ping')).status).toBe(200);
    expect((await call('GET', `${ADMIN}/me`, TOKENS.essStaff)).status).toBe(200);
    expect((await me()).status).toBe(200);
  });

  it('sign-in tries use up neither the shop\'s nor the seller area\'s limit', async () => {
    const left = async (url: string) => Number((await unsigned(url)).headers['ratelimit-remaining']);
    const shop = await left(`${ADMIN}/me`);
    const seller = await left(`${SELLER}/me`);
    await times(5, signInTry);
    await times(5, () => request(app).post(`${ADMIN}/sign-in/attempt`).send({}));
    expect(await left(`${ADMIN}/me`)).toBe(shop - 1);
    expect(await left(`${SELLER}/me`)).toBe(seller - 1);
  });
});
