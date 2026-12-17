const CACHE = 'nchat-pages-v4';

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((key) => key !== CACHE && !key.startsWith('dty-live-')).map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET') return;
  if (url.origin !== self.location.origin) return;
  if (url.pathname.includes('/api/') || url.pathname.endsWith('/ws')) return;
  if (event.request.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const fresh = await fetch(event.request);
        const cache = await caches.open(CACHE);
        cache.put('shell', fresh.clone());
        return fresh;
      } catch {
        const cache = await caches.open(CACHE);
        const shell = await cache.match('shell');
        return shell || new Response('Drawn to You is offline. Open it once while you are online.', {
          status: 503,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        });
      }
    })());
    return;
  }
  event.respondWith((async () => {
    try {
      const fresh = await fetch(event.request);
      if (fresh.ok) {
        const cache = await caches.open(CACHE);
        cache.put(event.request, fresh.clone());
      }
      return fresh;
    } catch {
      const cached = await caches.match(event.request);
      if (cached) return cached;
      throw new Error('offline');
    }
  })());
});

function notificationOptions(data) {
  const icon = new URL('icons/icon-192.png', self.registration.scope).href;
  const badge = new URL('icons/badge-96.png', self.registration.scope).href;
  const options = {
    body: data.body || '',
    icon,
    badge,
    data: {
      url: data.url || '/',
      answerUrl: data.answerUrl || '',
      declineUrl: data.declineUrl || '',
      tile: data.tile || null,
      callId: data.callId || null,
      kind: data.kind || '',
      person: data.person || '',
      autoReplay: Boolean(data.autoReplay),
    },
    tag: data.tag || 'nchat',
  };
  if (data.renotify) options.renotify = true;
  if (data.requireInteraction) options.requireInteraction = true;
  if (Array.isArray(data.vibrate)) options.vibrate = data.vibrate;
  if (Array.isArray(data.actions) && data.actions.length) options.actions = data.actions;
  return options;
}

self.notificationOptions = notificationOptions;

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: 'Drawn to You', body: event.data ? event.data.text() : '' };
  }
  const title = data.title || 'Drawn to You';
  event.waitUntil((async () => {
    const options = notificationOptions(data);
    try {
      await self.registration.showNotification(title, options);
    } catch {
      delete options.actions;
      delete options.requireInteraction;
      delete options.vibrate;
      delete options.renotify;
      await self.registration.showNotification(title, options);
    }
  })());
});

function sameBoard(clientUrl, targetUrl) {
  let current;
  let target;
  try {
    current = new URL(clientUrl);
    target = new URL(targetUrl, self.location.origin);
  } catch {
    return false;
  }
  if (current.origin !== target.origin) return false;
  const board = current.pathname.match(/^\/p\/([^/]+)/);
  const next = target.pathname.match(/^\/p\/([^/]+)/);
  return Boolean(board && next && board[1] === next[1]);
}

async function openFromNotification(url) {
  const absolute = new URL(url, self.location.origin).href;
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const client of windows) {
    if (!sameBoard(client.url, absolute)) continue;
    if (typeof client.navigate === 'function') {
      try {
        const next = await client.navigate(absolute);
        const focused = next || client;
        if (focused && typeof focused.focus === 'function') {
          try { await focused.focus(); } catch { /* a background window may refuse focus */ }
        }
        return focused;
      } catch {
        /* fall through to postMessage */
      }
    }
    client.postMessage({ type: 'navigate', url: absolute });
    try { await client.focus(); } catch { /* a background window may refuse focus */ }
    return client;
  }
  if (self.clients.openWindow) return self.clients.openWindow(absolute);
  return null;
}

async function handleNotificationClick(event) {
  if (event.notification) event.notification.close();
  const data = (event.notification && event.notification.data) || {};
  if (event.action === 'decline' && data.declineUrl) {
    await fetch(data.declineUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ person: data.person }),
    });
    return;
  }
  const destination = event.action === 'answer' && data.answerUrl ? data.answerUrl : (data.url || '/');
  await self.openFromNotification(destination);
}

self.openFromNotification = openFromNotification;
self.handleNotificationClick = handleNotificationClick;

self.addEventListener('notificationclick', (event) => {
  event.waitUntil(handleNotificationClick(event));
});
