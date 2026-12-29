// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fillServiceWorker, releaseFiles } from '../../vite.swPlugin';

const source = readFileSync(path.resolve(__dirname, '../../public/sw.js'), 'utf8');
const ORIGIN = 'https://pys.example';
const release = {
  id: 'r2',
  precache: ['/', '/favicon.svg', '/assets/index-2.js', '/assets/Tech-2.js'],
  assets: ['/assets/index-2.js', '/assets/Tech-2.js', '/assets/Admin-2.js'],
};

const html = (body = '<script src="/assets/index-2.js"></script>') =>
  new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } });
const script = (body = 'js') => new Response(body, { headers: { 'content-type': 'text/javascript' } });

const key = (request: string | { url: string }) => {
  const url = new URL(typeof request === 'string' ? request : request.url, ORIGIN);
  return url.pathname + url.search;
};

let stores: Map<string, Map<string, Response>>;
let server: (path: string) => Response | Promise<Response>;
let listeners: Record<string, (event: never) => void>;

const cacheOf = (name: string) => {
  if (!stores.has(name)) stores.set(name, new Map());
  const entries = stores.get(name)!;
  return {
    match: async (request: string | { url: string }) => entries.get(key(request))?.clone(),
    put: async (request: string | { url: string }, response: Response) => void entries.set(key(request), response),
    addAll: async (urls: string[]) => {
      for (const url of urls) entries.set(url, await server(url));
    },
  };
};
const caches = {
  open: async (name: string) => cacheOf(name),
  keys: async () => [...stores.keys()],
  delete: async (name: string) => stores.delete(name),
  match: async (request: string | { url: string }) => {
    for (const name of stores.keys()) {
      const found = await cacheOf(name).match(request);
      if (found) return found;
    }
    return undefined;
  },
};
const fetch = vi.fn(async (request: string | { url: string }) => server(key(request)));

function start(filled = release) {
  listeners = {};
  const self = {
    location: { origin: ORIGIN },
    skipWaiting: () => {},
    clients: { claim: async () => {} },
    addEventListener: (type: string, listener: (event: never) => void) => void (listeners[type] = listener),
  };
  new Function('self', 'caches', 'fetch', fillServiceWorker(source, filled))(self, caches, fetch);
}
const lifecycle = async (type: 'install' | 'activate') => {
  let work: Promise<unknown> = Promise.resolve();
  (listeners[type] as (e: unknown) => void)({ waitUntil: (p: Promise<unknown>) => void (work = p) });
  await work;
};
/** What the worker answers, or undefined when it leaves the request alone. */
const ask = (url: string, over: { method?: string; mode?: string } = {}) => {
  let answer: Promise<Response> | undefined;
  (listeners.fetch as (e: unknown) => void)({
    request: { url: new URL(url, ORIGIN).href, method: 'GET', mode: 'cors', ...over },
    respondWith: (p: Promise<Response>) => void (answer = p),
  });
  return answer;
};
const page = (url = '/?portal=tech') => ask(url, { mode: 'navigate' })!;

const online = (path: string) =>
  path === '/' || path.startsWith('/?') ? html() : script(path);
const offline = () => Promise.reject(new TypeError('Failed to fetch'));

beforeEach(() => {
  stores = new Map();
  server = online;
  fetch.mockClear();
});

describe('I1: the service worker', () => {
  it('keeps the page and every technician file at install, so the app opens with no internet', async () => {
    start();
    await lifecycle('install');
    await lifecycle('activate');
    server = offline;
    expect(await (await page()).text()).toContain('/assets/index-2.js');
    expect(await (await page('/tech?techTab=jobs')).text()).toContain('/assets/index-2.js');
    expect(await (await ask('/assets/Tech-2.js')!).text()).toBe('/assets/Tech-2.js');
  });

  it.each([
    ['a script answered with the page', (p: string) => (p === '/assets/Tech-2.js' ? html() : online(p))],
    ['a script answered with an error', (p: string) => (p === '/assets/Tech-2.js' ? new Response('', { status: 500 }) : online(p))],
    ['a page that is not HTML', (p: string) => (p === '/' ? script('{}') : online(p))],
    ['a failed page', (p: string) => (p === '/' ? new Response('<html>', { status: 503, headers: { 'content-type': 'text/html' } }) : online(p))],
    ['the page of another release', (p: string) => (p === '/' ? html('<script src="/assets/index-3.js"></script>') : online(p))],
  ])('does not install over %s, so the earlier copy stays', async (_name, answer) => {
    stores.set('pys-app-shell-v3-r1', new Map([['/', html('old')]]));
    server = answer;
    start();
    await expect(lifecycle('install')).rejects.toThrow();
    server = offline;
    expect(await (await caches.match('/'))!.text()).toBe('old');
  });

  it('takes the page from the network first, and never writes it over the kept one', async () => {
    start();
    await lifecycle('install');
    server = () => html('new release');
    expect(await (await page()).text()).toBe('new release');
    server = () => new Response('broken', { status: 500 });
    expect((await page()).status).toBe(500);
    server = offline;
    expect(await (await page()).text()).toContain('index-2');
  });

  it('connected, but no data comes: the kept page after 5 seconds; the server page while it is quicker', async () => {
    server = (p) => (p === '/' ? html() : script());
    start();
    await lifecycle('install');
    vi.useFakeTimers();
    try {
      server = () => new Promise<Response>(() => {});
      let shown: string | undefined;
      void ask('/?portal=tech', { mode: 'navigate' })!.then(async (r) => (shown = await r.text()));
      await vi.advanceTimersByTimeAsync(4900);
      expect(shown).toBeUndefined();
      await vi.advanceTimersByTimeAsync(200);
      expect(shown).toContain('/assets/index-2.js');

      server = () => new Promise<Response>((done) => setTimeout(() => done(html('NEW')), 3000));
      const quick = ask('/?portal=tech', { mode: 'navigate' })!.then((r) => r.text());
      await vi.advanceTimersByTimeAsync(3000);
      expect(await quick).toBe('NEW');

      // An office page of an earlier release could want files that are gone, so the office waits.
      server = () => new Promise<Response>((done) => setTimeout(() => done(html('OFFICE')), 9000));
      const office = ask('/', { mode: 'navigate' })!.then((r) => r.text());
      await vi.advanceTimersByTimeAsync(9000);
      expect(await office).toBe('OFFICE');
    } finally {
      vi.useRealTimers();
    }
  });

  it('asks once more, past the phone\'s own cache, for a file that came back as a page', async () => {
    let asked = 0;
    server = (p) => (p === '/' ? html() : p === '/assets/Tech-2.js' && ++asked === 1 ? html() : script());
    start();
    await lifecycle('install');
    expect(asked).toBe(2);
    expect(fetch.mock.calls.filter((c) => (c as unknown[])[0] === '/assets/Tech-2.js').at(-1)).toEqual(['/assets/Tech-2.js', { cache: 'reload' }]);
  });

  it('leaves the API, sign-in, other origins and sending alone', async () => {
    start();
    await lifecycle('install');
    expect(ask('/api/v1/tech/jobs')).toBeUndefined();
    expect(ask('/auth/callback')).toBeUndefined();
    expect(ask('https://fonts.gstatic.com/a.woff2')).toBeUndefined();
    expect(ask('/assets/x.js', { method: 'POST' })).toBeUndefined();
  });

  it('keeps an office file when it is first used, but no failed or HTML answer in its place', async () => {
    start();
    await lifecycle('install');
    server = () => html();
    await ask('/assets/Admin-2.js');
    server = () => new Response('', { status: 404 });
    await ask('/assets/Admin-2.js');
    server = offline;
    expect((await ask('/assets/Admin-2.js')!).type).toBe('error');
    server = online;
    await ask('/assets/Admin-2.js');
    server = offline;
    expect(await (await ask('/assets/Admin-2.js')!).text()).toBe('/assets/Admin-2.js');
  });

  it('keeps nothing beyond its own release, and drops the earlier ones', async () => {
    stores.set('pys-app-shell-v2', new Map([['/', html('old')]]));
    stores.set('pys-app-shell-v3-r1', new Map([['/assets/index-1.js', script()]]));
    start();
    await lifecycle('install');
    await lifecycle('activate');
    await ask('/assets/index-9.js');
    expect([...stores.keys()]).toEqual(['pys-app-shell-v3-r2']);
    expect([...stores.get('pys-app-shell-v3-r2')!.keys()].sort()).toEqual([...release.precache].sort());
  });
});

describe('I1: what the build tells the worker', () => {
  const chunk = (fileName: string, over: Record<string, unknown> = {}) => [fileName, {
    type: 'chunk', fileName, isEntry: false, facadeModuleId: null, imports: [], dynamicImports: [], ...over,
  }];
  const bundle = Object.fromEntries([
    chunk('assets/index.js', {
      isEntry: true, imports: ['assets/react.js'], dynamicImports: ['assets/Tech.js', 'assets/Admin.js'],
      viteMetadata: { importedCss: new Set(['assets/index.css']), importedAssets: new Set() },
    }),
    chunk('assets/react.js'),
    chunk('assets/Admin.js', { imports: ['assets/Table.js'] }),
    chunk('assets/Table.js'),
    chunk('assets/Tech.js', {
      facadeModuleId: 'C:/x/src/pages/technician/TechnicianPortal.tsx',
      imports: ['assets/index.js', 'assets/shared.js'], dynamicImports: ['assets/Later.js'],
      viteMetadata: { importedCss: new Set(['assets/Tech.css']), importedAssets: new Set() },
    }),
    chunk('assets/shared.js'),
    chunk('assets/Later.js'),
    ['assets/index.css', { type: 'asset', fileName: 'assets/index.css' }],
    ['assets/Tech.css', { type: 'asset', fileName: 'assets/Tech.css' }],
    ['index.html', { type: 'asset', fileName: 'index.html' }],
  ]);

  it('lists what the technician needs, also what loads only when a screen opens, and not the office screens', () => {
    const { precache, assets } = releaseFiles(bundle as never);
    for (const file of ['index.js', 'react.js', 'index.css', 'Tech.js', 'Tech.css', 'shared.js', 'Later.js']) {
      expect(precache).toContain(`/assets/${file}`);
    }
    expect(precache).toContain('/');
    expect(precache).not.toContain('/assets/Admin.js');
    expect(precache).not.toContain('/assets/Table.js');
    expect(assets).toContain('/assets/Admin.js');
    expect(assets).not.toContain('/index.html');
  });

  it('fails the build when the technician portal or the placeholder is gone', () => {
    expect(() => releaseFiles({} as never)).toThrow();
    expect(() => fillServiceWorker('no placeholder', release)).toThrow();
  });
});
