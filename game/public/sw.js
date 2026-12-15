/* BeatPilot service worker: cache-first for the app shell, built assets and charts.
 * Bump CACHE_VERSION on any release that must invalidate old caches.
 * All URLs are resolved against the SW scope, so it works under a sub-path (GitHub Pages, base './'). */
const CACHE_VERSION = 'v1';
const CACHE_NAME = `beatpilot-${CACHE_VERSION}`;
const SCOPE = self.registration ? self.registration.scope : self.location.href.replace(/sw\.js.*$/, '');
const abs = (p) => new URL(p, SCOPE).href;

const SHELL = [
  './',
  'index.html',
  'manifest.webmanifest',
  'icons/favicon.svg',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/apple-touch-icon.png',
  'charts/index.json',
];

async function precache() {
  const cache = await caches.open(CACHE_NAME);
  // Individual adds so one missing optional file does not abort install.
  await Promise.all(SHELL.map((p) => cache.add(abs(p)).catch(() => undefined)));
  // Pre-cache every built-in chart listed in charts/index.json.
  try {
    const res = await cache.match(abs('charts/index.json'));
    const list = res ? await res.json() : [];
    if (Array.isArray(list)) {
      await Promise.all(
        list
          .filter((c) => c && typeof c.url === 'string')
          .map((c) => cache.add(abs(c.url)).catch(() => undefined)),
      );
    }
  } catch {
    /* offline install or malformed index: charts get cached on first use instead */
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(precache().then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.filter((k) => k.startsWith('beatpilot-') && k !== CACHE_NAME).map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

async function fromNetwork(request, cache) {
  const res = await fetch(request);
  if (res && res.ok && (res.type === 'basic' || res.type === 'default')) {
    cache.put(request, res.clone()).catch(() => undefined);
  }
  return res;
}

async function handle(event) {
  const { request } = event;
  const cache = await caches.open(CACHE_NAME);
  const isNav = request.mode === 'navigate';
  // Navigations share one cache entry (index.html), ignoring query strings.
  const key = isNav ? abs('index.html') : request;
  const cached = await cache.match(key, { ignoreSearch: isNav });
  if (cached) {
    // Cache-first; refresh the HTML shell in the background so the next load picks up new hashed assets.
    if (isNav) event.waitUntil(fromNetwork(new Request(abs('index.html')), cache).catch(() => undefined));
    return cached;
  }
  try {
    const res = await fromNetwork(request, cache);
    if (isNav && res.ok) cache.put(abs('index.html'), res.clone()).catch(() => undefined);
    return res;
  } catch (err) {
    if (isNav) {
      const shell = (await cache.match(abs('index.html'))) || (await cache.match(abs('./')));
      if (shell) return shell;
    }
    throw err;
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return; // never intercept cross-origin
  if (!url.href.startsWith(SCOPE)) return;
  if (url.pathname.endsWith('/sw.js')) return;
  event.respondWith(handle(event));
});

self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING') self.skipWaiting();
});
