import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import request from 'supertest';
import app from '../src/app.js';
import { AddressStore, countByAddress, giveBackAddressCount, resetSellerLimits, sellerLimitStores } from '../src/middleware/sellerLimits.js';
import { getSupabaseClient } from '../src/lib/supabase.js';
import { integrationService } from '../src/services/integration.service.js';
import { signRequest } from '../src/utils/integrationSignature.js';
import { KEY_ID, LISTING, SECRET, TOKENS, installSellerDb, signedSend, type SellerFake } from './helpers/sellerFakeDb.js';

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

describe('a limiter that fails', () => {
  it.each(['requests', 'writes', 'uploads'] as const)('the %s count cannot be read: the call is answered (401), it does not hang, nothing runs', async (name) => {
    vi.spyOn(sellerLimitStores[name], 'increment').mockRejectedValue(new Error('store down'));
    const res = await uploadLink().timeout(3000);
    expect(res.status).toBe(401);
    expect(fake.storage.createSignedUploadUrl).not.toHaveBeenCalled();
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
    // another letter case is the same path to Express; the other spellings are tested below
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

/** One address for the tests below, so its bucket can be read and filled. */
const IP = '198.51.100.7';
const visitor = (n: number) => n.toString(16).padStart(64, '0');
const hits = async (store: { get(key: string): Promise<{ totalHits: number } | undefined> }, key = IP) => (await store.get(key))?.totalHits ?? 0;
const fill = async (store: { increment(key: string): Promise<unknown> }, n: number, key = IP) => {
  for (let i = 0; i < n; i++) await store.increment(key);
};
const from = (r: any, ip = IP) => r.set('X-Forwarded-For', ip);
/** Signed, and refused for its body (422) after the limits, so no try is counted in the database. */
const signedTry = (clientIpHash?: unknown, root = SELLER) => from(call('POST', `${root}/sign-in/attempt`, undefined, { clientIpHash }));

describe('one seller user cannot use up the limit of the others', { timeout: 60_000 }, () => {
  it('user A sends 1100 requests: only A is refused, and nothing stays on the shared address', async () => {
    const statuses = await times(1100, () => from(me()));
    expect(statuses.filter((s) => s === 200)).toHaveLength(300);
    expect(statuses.filter((s) => s === 429)).toHaveLength(800);
    expect((await from(me(TOKENS.otherSeller))).status).toBe(200);
    expect(await hits(sellerLimitStores.sellerAddress)).toBe(0);
  });

  it.each([
    ['a MEMBER on an owner route', TOKENS.formerStaff, 'su-11', '/change-requests'],
    ['a suspended seller that writes', TOKENS.suspended, 'su-3', '/listings'],
    ['a person still on the first password', TOKENS.fresh, 'su-2', '/listings'],
    ['a person who also has a staff role', TOKENS.staffToo, 'su-5', '/listings'],
  ])('%s: the 403s count for that user, not for the address', async (_name, token, id, path) => {
    const send = () => from(call('POST', `${SELLER}${path}`, token, {}));
    expect(await times(60, send)).toEqual(Array(60).fill(403));
    expectRefused(await send());
    expect(await hits(sellerLimitStores.requests, id)).toBe(61);
    expect(await hits(sellerLimitStores.sellerAddress)).toBe(0);
    expect((await from(stock())).status).not.toBe(429);
  });

  it('calls without a known seller user stay counted by address: unsigned, bad signature, no session, bad or ended session, no membership', async () => {
    const url = `${SELLER}/me`;
    const sent = [
      from(unsigned(url)),
      from(call('GET', url, TOKENS.owner)).set('X-PYS-Signature', 'bad'),
      from(call('GET', url)),
      from(me('bogus')),
      from(me(TOKENS.gone)),
      from(me(TOKENS.revoked)),
      from(me(TOKENS.essStaff)),
    ];
    for (const r of sent) expect([401, 403]).toContain((await r).status);
    expect(await hits(sellerLimitStores.sellerAddress)).toBe(sent.length);
    await fill(sellerLimitStores.sellerAddress, 1000 - sent.length);
    expect((await from(me('bogus'))).body.error.code).toBe('RATE_LIMIT_EXCEEDED');
  });
});

describe('one visitor cannot block sign-in for the others', { timeout: 60_000 }, () => {
  it('301 signed tries of one fingerprint (both areas) -> 429 before any database call; everybody else still answers', async () => {
    let i = 0;
    expect(await times(300, () => signedTry(visitor(1), i++ % 2 ? SELLER : ADMIN))).toEqual(Array(300).fill(422));
    for (const root of [SELLER, ADMIN]) {
      const no = await from(call('POST', `${root}/sign-in/attempt`, undefined, { email: 'a@shop.in', clientIpHash: visitor(1) }));
      expectRefused(no);
      expect(no.headers['ratelimit-limit']).toBe('300');
    }
    expect(fake.rpc).not.toHaveBeenCalled();
    expect(await hits(sellerLimitStores.signIn)).toBe(0);
    for (const root of [SELLER, ADMIN]) {
      expect((await from(call('POST', `${root}/sign-in/attempt`, undefined, { email: 'a@shop.in', clientIpHash: visitor(2) }))).status).toBe(200);
    }
    expect((await from(me())).status).toBe(200);
    expect((await from(call('GET', `${ADMIN}/me`, TOKENS.essStaff))).status).toBe(200);
    expect((await from(call('GET', '/api/v1/ess/ping'))).status).toBe(200);
  });

  it('missing and malformed fingerprints share one count', async () => {
    const bad = [undefined, null, '', 'short', 'Z'.repeat(64), 'A'.repeat(64), 12, { a: 1 }];
    let i = 0;
    expect(await times(300, () => signedTry(bad[i++ % bad.length]))).not.toContain(429);
    for (const value of bad) expectRefused(await signedTry(value));
    expect((await signedTry(visitor(3))).status).toBe(422);
  });

  it('with the seller switch off, signed seller tries still do not use up the staff sign-in', async () => {
    vi.stubEnv('SELLER_PORTAL_ENABLED', 'false');
    expect((await signedTry(visitor(1))).status).toBe(503);
    expect(await hits(sellerLimitStores.signIn)).toBe(0);
    expect(await hits(sellerLimitStores.signInVisitor, visitor(1))).toBe(1);
  });

  it('an unsigned or badly signed flood is bounded by address, whatever fingerprint it claims', async () => {
    let i = 0;
    const flood = () => {
      const r = from(request(app).post(`${i % 2 ? SELLER : ADMIN}/sign-in/attempt`));
      return (i % 3 ? r : r.set('X-PYS-Signature', 'bad')).send({ clientIpHash: visitor(i++) });
    };
    expect(await times(300, flood)).toEqual(Array(300).fill(401));
    expectRefused(await flood());
    expect(await hits(sellerLimitStores.signInVisitor, visitor(1))).toBe(0);
    expect((await signedTry(visitor(1)).set('X-Forwarded-For', '198.51.100.8')).status).toBe(422);
  });
});

// S14 R2.5 final review: behind the hosting proxy strangers and the website may share one address.
describe('strangers on the website\'s own address cannot use up the sign-in limit', { timeout: 60_000 }, () => {
  const URL = `${SELLER}/sign-in/attempt`;
  const BODY = { email: 'a@shop.in', clientIpHash: visitor(1) };
  const goodTry = (root = SELLER) => from(call('POST', `${root}/sign-in/attempt`, undefined, BODY));
  const badSignature = (keyId = KEY_ID) =>
    from(call('POST', URL, undefined, BODY)).set('X-PYS-Key-Id', keyId).set('X-PYS-Signature', 'ab'.repeat(32));
  let read: ReturnType<typeof vi.fn>;
  /** Database calls so far, by table. */
  const calls = (table?: string) => read.mock.calls.filter(([t]) => !table || t === table).length;
  beforeEach(() => {
    const client = vi.mocked(getSupabaseClient)() as any;
    read = vi.spyOn(client, 'from') as any;
  });

  it('400 unsigned, then 400 badly signed calls: 401, then 429; a signed sign-in from the same address still gets 200', async () => {
    const unsignedFlood = await times(400, () => from(signInTry()));
    expect(unsignedFlood).toEqual([...Array(300).fill(401), ...Array(100).fill(429)]);
    expect(calls()).toBe(0); // no signature headers: no database call
    expect(fake.rpc).not.toHaveBeenCalled();
    expect(await times(400, () => badSignature())).toEqual(Array(400).fill(429));
    expect(calls()).toBe(1); // the keys, read once a minute at most
    for (const root of [SELLER, ADMIN]) {
      const ok = await goodTry(root);
      expect(ok.status).toBe(200);
      expect(ok.headers['retry-after']).toBeUndefined();
    }
    expect(await hits(sellerLimitStores.signInVisitor, visitor(1))).toBe(2);
    expectRefused(await from(signInTry()));
    expect(Number((await from(signInTry())).headers['retry-after'])).toBeGreaterThan(0);
  });

  it('400 badly signed calls alone: 401, then 429; two key reads in all, no nonce stored', async () => {
    expect(await times(400, () => badSignature())).toEqual([...Array(300).fill(401), ...Array(100).fill(429)]);
    expect(calls()).toBe(2);
    expect(calls('integration_request_nonces')).toBe(0);
    expect((await goodTry()).status).toBe(200);
  });

  it('a new made-up key id in every call costs no key read each once the address is full', async () => {
    await fill(sellerLimitStores.signIn, 300);
    let i = 0;
    expect(await times(50, () => badSignature(`essweb_${String(i++).padStart(12, '0')}`))).toEqual(Array(50).fill(429));
    const together = await Promise.all(Array.from({ length: 20 }, () => badSignature()));
    expect(together.map((r) => r.status)).toEqual(Array(20).fill(429));
    expect(calls()).toBe(1);
    expect((await goodTry()).status).toBe(200);
  });

  it('address full and the keys cannot be read: refused, one read for all of them, and it recovers', async () => {
    await fill(sellerLimitStores.signIn, 300);
    const real = read.getMockImplementation();
    read.mockImplementation(() => { throw new Error('down'); });
    expect(await times(10, () => badSignature())).toEqual(Array(10).fill(429));
    expect(calls()).toBe(1);
    if (real) read.mockImplementation(real); else read.mockRestore();
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 6_000);
    expect((await goodTry()).status).toBe(200);
  });

  it('address full: a revoked or expired key and a key of a switched-off client stay refused', async () => {
    const row = fake.db.integration_client_keys[0];
    for (const change of [{ status: 'REVOKED' }, { expires_at: '2020-01-01T00:00:00Z' }, { integration_clients: { ...row.integration_clients, is_active: false } }]) {
      fake.db.integration_client_keys[0] = { ...row, ...change };
      integrationService.clearCache();
      await fill(sellerLimitStores.signIn, 300);
      expect((await goodTry()).status).toBe(429);
    }
  });

  it('a replayed signature stays refused, before and after the address is full', async () => {
    const headers = signRequest({ keyId: KEY_ID, secret: SECRET, method: 'POST', pathWithQuery: URL, body: JSON.stringify(BODY) });
    // the nonce is unique in the real table; the fake keeps every row
    const seen = new Set<string>();
    vi.spyOn(integrationService, 'consumeNonce').mockImplementation(async (_client, nonce) => !seen.has(nonce) && !!seen.add(nonce));
    const send = () => from(request(app).post(URL).set(headers).set('Content-Type', 'application/json').send(JSON.stringify(BODY)));
    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(401);
    await fill(sellerLimitStores.signIn, 300);
    expectRefused(await send());
    expect((await goodTry()).status).toBe(200);
  });
});

describe('giving a call back to the address count', () => {
  it('under the same key, an IPv6 address too; many at the same moment leave nothing behind', async () => {
    const v6 = '2001:db8:1:2::9';
    await fill(sellerLimitStores.sellerAddress, 5, v6);
    const all = await Promise.all(Array.from({ length: 40 }, () => from(me(), v6)));
    expect(all.map((r) => r.status)).toEqual(Array(40).fill(200));
    expect(await hits(sellerLimitStores.sellerAddress, v6)).toBe(5);
  });

  it('a call refused by the address limit does not pile up: it could never be given back', async () => {
    await fill(sellerLimitStores.sellerAddress, 1000);
    await fill(sellerLimitStores.signIn, 300);
    for (let i = 0; i < 5; i++) {
      expect((await from(me())).status).toBe(429);
      expect((await from(signInTry())).status).toBe(429); // unsigned: only such calls are refused by address here
      expect((await signedTry(visitor(1))).status).toBe(422); // signed: passes, and takes nothing off the count
    }
    expect(await hits(sellerLimitStores.sellerAddress)).toBe(1000);
    expect(await hits(sellerLimitStores.signIn)).toBe(300);
  });

  it('nothing is taken from a window that began after the call was counted, nor from a forgotten count', async () => {
    const store = sellerLimitStores.sellerAddress;
    const real = fake.getUser.getMockImplementation()!;
    fake.getUser.mockImplementationOnce(async (token: string) => {
      (await store.get(IP))!.resetTime.setTime(Date.now() - 1); // the window ends while the session is checked
      await store.increment(IP);
      (await store.get(IP))!.resetTime.setTime(Date.now() + 2_000_000); // later than the first window's end, as in real life
      return real(token);
    });
    expect((await from(me())).status).toBe(200);
    expect(await hits(store)).toBe(1);

    fake.getUser.mockImplementationOnce(async (token: string) => {
      await store.resetKey(IP);
      return real(token);
    });
    expect((await from(me())).status).toBe(200);
    expect(await store.get(IP)).toBeUndefined();
  });

  it('happens once, and never goes below zero', async () => {
    const store = new AddressStore();
    const small = express();
    small.set('trust proxy', 1);
    small.get('/', countByAddress(store, 10, 'FULL', 'full'), (req, res) => {
      if (req.query.emptied) store.current.get(IP)!.totalHits = 0;
      giveBackAddressCount(req);
      giveBackAddressCount(req);
      res.end();
    });
    await fill(store, 3);
    await from(request(small).get('/'));
    expect(await hits(store)).toBe(3);
    await from(request(small).get('/?emptied=1'));
    expect(await hits(store)).toBe(0);
    store.shutdown();
  });
});

describe('every spelling Express routes to a router gets that router\'s limiter', () => {
  /** Sends the request target exactly as given (supertest cannot send "GET http://host/path"). */
  const raw = (method: string, target: string) =>
    new Promise<{ status: number; code: string; limit: unknown }>((resolve, reject) => {
      const server = app.listen(0, '127.0.0.1', () => {
        const req = http.request({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, method, path: target, headers: { 'X-Forwarded-For': IP } }, (res) => {
          let text = '';
          res.on('data', (c) => (text += c));
          res.on('end', () => {
            server.close();
            resolve({ status: res.statusCode!, code: JSON.parse(text).error.code, limit: res.headers['ratelimit-limit'] });
          });
        });
        req.on('error', reject);
        req.end();
      });
    });

  it.each([
    '/api/v1/ess//seller/me', '/api/v1//ess/seller/me', '/api/v1//ess//seller//me', '/api/v1/ess/SELLER/me?x=/sign-in/',
    'http://h/api/v1/ess/seller/me', 'http://h/api/v1//ess//seller/me',
  ])('seller: %s', async (target) => {
    expect(await raw('GET', target)).toEqual({ status: 401, code: 'INVALID_SIGNATURE', limit: '1000' }); // it does reach the router
    expect(await hits(sellerLimitStores.sellerAddress)).toBe(1);
    await fill(sellerLimitStores.sellerAddress, 999);
    expect(await raw('GET', target)).toMatchObject({ status: 429, code: 'RATE_LIMIT_EXCEEDED' });
  });

  it.each([
    '/api/v1/ess/seller//sign-in/attempt', '/api/v1/ess//admin/sign-in//attempt', '/api/v1//ess/seller/sign-in/attempt', '/api/v1/ess/admin/Sign-In',
    'http://h/api/v1/ess/seller/sign-in/attempt', 'http://h/api/v1/ess/admin//sign-in/success',
  ])('sign-in: %s', async (target) => {
    expect(await raw('POST', target)).toEqual({ status: 401, code: 'INVALID_SIGNATURE', limit: '300' });
    expect(await hits(sellerLimitStores.signIn)).toBe(1);
    expect(await hits(sellerLimitStores.sellerAddress)).toBe(0);
    await fill(sellerLimitStores.signIn, 299);
    expect(await raw('POST', target)).toMatchObject({ status: 429, code: 'SELLER_RATE_LIMITED' });
  });

  it.each([
    ['/api/v1/ess//ping', '1000'], ['/api/v1/ESS/ping', '1000'], ['http://h/api/v1/ess/admin/me', '1000'],
    ['/api/v1/essential', '100'], ['http://h/api/v1/no-such-route', '100'],
  ])('others keep today\'s limit: %s -> %s', async (target, limit) => {
    expect((await raw('GET', target)).limit).toBe(limit);
    expect(await hits(sellerLimitStores.sellerAddress)).toBe(0);
    expect(await hits(sellerLimitStores.signIn)).toBe(0);
  });
});
