// Drawn to You live service worker, scoped to /live/ only.
const CACHE = 'dty-live-v1';
const ASSETS = ['./', 'draw.html', 'lock.html', 'nostr-crypto.js', 'sync.js', 'draw.webmanifest', 'lock.webmanifest',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png', 'icons/apple-touch-icon.png'];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await Promise.all(ASSETS.map((a) => cache.add(new Request(a, { cache: 'reload' })).catch(() => {})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k.startsWith('dty-live-') && k !== CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // ntfy and fonts go straight to the network
  event.respondWith((async () => {
    try {
      const fresh = await fetch(req);
      if (fresh.ok) { const cache = await caches.open(CACHE); cache.put(req, fresh.clone()); }
      return fresh;
    } catch {
      const cached = await caches.match(req, { ignoreSearch: true });
      if (cached) return cached;
      if (req.mode === 'navigate') {
        const page = await caches.match(url.pathname.endsWith('lock.html') ? 'lock.html' : 'draw.html');
        if (page) return page;
      }
      return new Response('Offline', { status: 503 });
    }
  })());
});
