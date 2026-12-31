import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import request from 'supertest';
import { createClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fetchWithTimeout, withDbTimeout } from '../src/utils/fetchWithTimeout.js';
import { requestIdMiddleware } from '../src/middleware/requestId.js';
import { errorHandlerMiddleware } from '../src/middleware/errorHandler.js';
import { BadRequestError } from '../src/utils/errors.js';

/** A stand-in Supabase on this PC: /never paths never answer, /half sends half an answer, the rest answers at once. */
let base = '';
let calls: string[] = [];
const server = http.createServer((req, res) => {
  calls.push(`${req.method} ${req.url}`);
  if (req.url!.includes('never')) return;
  if (req.url!.includes('half')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('[{"id":');
    return;
  }
  if (req.url!.includes('empty')) {
    res.writeHead(204).end();
    return;
  }
  if (req.url!.includes('slow')) {
    setTimeout(() => res.writeHead(200, { 'Content-Type': 'application/json' }).end('[]'), 200);
    return;
  }
  res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Range': '0-0/1' }).end('[{"id":1}]');
});

beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});
beforeEach(() => {
  calls = [];
});

const limited = fetchWithTimeout({ dbMs: 80, storageMs: 400 });
const elapsed = async (fn: () => Promise<unknown>) => {
  const start = Date.now();
  const error = await fn().then(() => null, (e) => e as Error);
  return { ms: Date.now() - start, error };
};

describe('fetchWithTimeout', () => {
  it('a database call that never answers ends after dbMs; a storage call after storageMs', async () => {
    const db = await elapsed(() => limited(`${base}/rest/v1/never`));
    expect(db.error?.name).toBe('AbortError');
    expect(db.ms).toBeGreaterThanOrEqual(70);
    expect(db.ms).toBeLessThan(350);
    const storage = await elapsed(() => limited(`${base}/storage/v1/never`));
    expect(storage.error?.name).toBe('AbortError');
    expect(storage.ms).toBeGreaterThanOrEqual(390);
  });

  it('an answer that stops halfway ends too', async () => {
    expect((await elapsed(() => limited(`${base}/rest/v1/half`))).error?.name).toBe('AbortError');
  });

  it('passes a normal answer through: status, headers and body; also one without a body', async () => {
    const roomy = fetchWithTimeout({ dbMs: 5000, storageMs: 5000 }); // a busy PC can need more than 80 ms
    const ok = await roomy(`${base}/rest/v1/ok`);
    expect([ok.status, ok.headers.get('content-range'), await ok.json()]).toEqual([200, '0-0/1', [{ id: 1 }]]);
    expect((await roomy(`${base}/rest/v1/empty`)).status).toBe(204);
  });

  it("a caller's own abort signal still works", async () => {
    const own = new AbortController();
    setTimeout(() => own.abort(new Error('caller stopped')), 20);
    const r = await elapsed(() => limited(`${base}/storage/v1/never`, { signal: own.signal }));
    expect(r.error?.message).toBe('caller stopped');
    expect(r.ms).toBeLessThan(300);
  });

  it('withDbTimeout gives one piece of work a longer limit', async () => {
    expect((await elapsed(() => limited(`${base}/rest/v1/slow`))).error?.name).toBe('AbortError');
    expect((await withDbTimeout(1000, () => limited(`${base}/rest/v1/slow`))).status).toBe(200);
  });

  it('supabase-js does not repeat a read that ran out of time', async () => {
    const client = createClient(base, 'test-key', { auth: { persistSession: false }, global: { fetch: limited } });
    const { error } = await client.from('never').select('id');
    expect(error?.message).toContain('No answer within 80 ms');
    expect(calls).toHaveLength(1);
  });
});

describe('a request whose database call ran out of time', () => {
  const app = express();
  app.use(requestIdMiddleware);
  const client = () => createClient(base, 'test-key', { auth: { persistSession: false }, global: { fetch: limited } });
  // As the services do: any database error becomes their own 400.
  const failing: express.RequestHandler = async (_req, _res, next) => {
    const { error } = await client().from('never').select('id');
    next(error ? new BadRequestError('Failed to load.') : undefined);
  };
  app.get('/timeout', failing);
  app.post('/timeout', failing);
  app.get('/other', (_req, _res, next) => next(new BadRequestError('Plain mistake.')));
  app.get('/survives', async (_req, res) => {
    await client().from('never').select('id');
    res.json({ ok: true });
  });
  app.use(errorHandlerMiddleware);

  it('GET -> 504 TIMEOUT, asks to try again', async () => {
    const res = await request(app).get('/timeout');
    expect(res.status).toBe(504);
    expect(res.body.error).toMatchObject({ code: 'TIMEOUT', message: 'The server took too long. Please try again.' });
  });

  it('a write -> 504 TIMEOUT, never says that nothing was saved', async () => {
    const res = await request(app).post('/timeout');
    expect(res.status).toBe(504);
    expect(res.body.error).toMatchObject({ code: 'TIMEOUT', message: 'This took too long. Reload to check whether it was saved.' });
  });

  it('other errors keep their own status, also while another request runs out of time', async () => {
    const [slow, other] = await Promise.all([request(app).get('/timeout'), request(app).get('/other')]);
    expect([slow.status, other.status]).toEqual([504, 400]);
  });

  it('a route that manages without the slow call still answers normally', async () => {
    expect((await request(app).get('/survives')).status).toBe(200);
  });
});
