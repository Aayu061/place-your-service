// Place Your Service: service worker: the app opens with no internet.
// Never caches /api/*, /auth/*, Supabase, other origins, or anything that was not asked with GET.
const RELEASE = { id: 'dev', precache: ['/', '/favicon.svg', '/manifest.webmanifest'], assets: [] }; // filled in by the build
// One cache for each release: the page in it and its files always belong together.
const SHELL_CACHE = `pys-app-shell-v3-${RELEASE.id}`;
const MATCH = { ignoreVary: true };
// Connected, but no data comes: a technician gets the kept page after this long. The office waits for the server.
const PAGE_WAIT_MS = 5000;

const isPage = (response) => (response.headers.get('content-type') || '').includes('text/html');
// The host answers a file it does not have with the page, so a file must not be HTML.
const isFile = (response) => response.ok && !isPage(response);

async function fetchForKeeping(url) {
  // Only files under /assets/ get a new name when they change.
  let response = await fetch(url, url.startsWith('/assets/') ? undefined : { cache: 'no-cache' });
  // The phone's own cache can hold a page under a file's name: ask the server itself once.
  if (url.startsWith('/assets/') && !isFile(response)) response = await fetch(url, { cache: 'reload' });
  let good = url === '/' ? response.ok && isPage(response) : isFile(response);
  if (good && url === '/') {
    // A page of another release would be kept without its files.
    const html = await response.clone().text();
    good = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].every((m) => RELEASE.assets.includes(m[1]));
  }
  if (!good) throw new Error(`Not kept: ${url}`);
  return response;
}

// All or nothing. When it fails the earlier worker and its copy stay, and the next visit tries again.
async function keepRelease() {
  const cache = await caches.open(SHELL_CACHE);
  await Promise.all(RELEASE.precache.map(async (url) => cache.put(url, await fetchForKeeping(url))));
  await self.skipWaiting();
}

self.addEventListener('install', (event) => {
  event.waitUntil(keepRelease());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== SHELL_CACHE).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

// A built file never changes under its name, so the kept one is as good as the server's.
async function builtFile(request, path) {
  const cache = await caches.open(SHELL_CACHE);
  const kept = await cache.match(path, MATCH);
  if (kept) return kept;
  try {
    const response = await fetch(request);
    if (RELEASE.assets.includes(path) && isFile(response)) {
      cache.put(path, response.clone()).catch(() => undefined);
    }
    return response;
  } catch {
    return Response.error();
  }
}

// The page and the rest: network first, so a new release shows at once.
async function fromNetwork(request) {
  const isNavigation = request.mode === 'navigate';
  const url = new URL(request.url);
  const isTechnician = url.pathname.startsWith('/tech') || url.searchParams.get('portal') === 'tech';
  const keptCopy = async () => {
    const cache = await caches.open(SHELL_CACHE);
    return (await cache.match(request, MATCH)) || (isNavigation && (await cache.match('/', MATCH))) || null;
  };
  const answer = fetch(request);
  let timer;
  try {
    if (!isNavigation || !isTechnician) return await answer;
    const late = new Promise((resolve) => {
      timer = setTimeout(() => resolve(keptCopy().catch(() => null)), PAGE_WAIT_MS);
    });
    // With nothing kept, the server's answer is waited for however long it takes.
    return (await Promise.race([answer, late])) || (await answer);
  } catch {
    // Never undefined, which throws "Failed to convert value to 'Response'".
    return (await keptCopy()) || Response.error();
  } finally {
    clearTimeout(timer);
    answer.catch(() => undefined);
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/auth/')) return;

  event.respondWith(
    url.pathname.startsWith('/assets/') ? builtFile(request, url.pathname) : fromNetwork(request)
  );
});
