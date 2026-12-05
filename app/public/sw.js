// TE-06: makes the till's app shell available offline, so a register that is
// reloaded or restarted with no connection still opens. Served by
// src/offlineShell.js, which fills in the file list and a version (a hash of
// the files) below; a new release gets a new cache and the old one is removed.
//
// Network first: online, every file comes from the server, so a release is
// picked up at once; the copy kept here is only used when the server cannot be
// reached (or takes longer than 4 s). API calls are never cached: the till's
// data lives in IndexedDB (localStore.js).
const VERSION = '__VERSION__';
const PRECACHE = __PRECACHE__;
const CACHE = `tillcloud-shell-${VERSION}`;
const TIMEOUT_MS = 4000;

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(PRECACHE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) if (name.startsWith('tillcloud-shell-') && name !== CACHE) await caches.delete(name);
    await self.clients.claim();
  })());
});

function cacheable(url, request) {
  return request.method === 'GET' && url.origin === self.location.origin
    && !url.pathname.startsWith('/api/') && url.pathname !== '/sw.js';
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (!cacheable(url, event.request)) return;
  // Every page of the app is index.html (routes are in the hash).
  const key = event.request.mode === 'navigate' ? '/index.html' : url.pathname;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const network = fetch(event.request).then((res) => {
      if (res.ok && res.type === 'basic') cache.put(key, res.clone());
      return res;
    });
    const cached = await cache.match(key);
    if (!cached) return network;
    const timeout = new Promise((resolve) => setTimeout(() => resolve(cached), TIMEOUT_MS));
    return Promise.race([network.catch(() => cached), timeout]);
  })());
});
