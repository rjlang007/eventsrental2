// Service worker for the customer-facing landing page (public/index.html).
//
// Scope is deliberately narrow and conservative: this app takes real money
// and real bookings, so correctness beats offline-cleverness. The rule is
// simple —
//   - Cache-first for the static app shell (HTML/CSS/JS/icons): makes the
//     site installable, and reopening it is instant even on a bad signal.
//   - Network-only, NEVER cached, for every API route and the Socket.IO
//     transport: availability, prices, and booking status must always come
//     from the server, never from a stale cache.
//   - A small offline fallback page for full navigations when there's truly
//     no connection at all, so a customer with no signal sees a clear
//     message instead of a browser error screen.
//
// Bump CACHE_VERSION any time an app-shell file changes so returning
// visitors pick up the new version instead of a stale cached copy.
const CACHE_VERSION = 'v4';
const CACHE_NAME = `backyard-rentals-shell-${CACHE_VERSION}`;

const APP_SHELL = [
  '/',
  '/index.html',
  '/style.css',
  '/customer-shell.css',
  '/app.js',
  '/customer-shell.js',
  '/manifest.json',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/offline.html',
];

// Any request whose path starts with one of these is live data — a
// booking, a price, an inventory count, a chat message — and must always
// go to the network. This list mirrors the API mount points in server.js
// exactly; if a new route prefix is added there, add it here too.
const NEVER_CACHE_PREFIXES = [
  '/auth',
  '/owners',
  '/inventory',
  '/customers',
  '/bookings',
  '/staff',
  '/chat',
  '/payments',
  '/loyalty',
  '/settings',
  '/damage-reports',
  '/reports',
  '/socket.io',
  '/admin',
  '/owner.html',
  '/delivery.html',
  '/staff-login.html',
];

function isNeverCache(pathname) {
  return NEVER_CACHE_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`) || pathname.startsWith(`${prefix}.`));
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return; // never intercept POST/PATCH/DELETE (bookings, payments, etc.)

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return; // don't touch cross-origin requests (e.g. Nominatim, CDN scripts)

  if (isNeverCache(url.pathname)) {
    // Explicitly bypass the cache for anything API/admin/real-time — let it
    // hit the network exactly as if no service worker were installed.
    return;
  }

  // Full-page navigations: try the network first (so a customer always
  // sees the live site when they have signal), fall back to the cached
  // shell, and finally to the offline page if neither is available.
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          return response;
        })
        .catch(() =>
          caches.match(request).then((cached) => cached || caches.match('/offline.html'))
        )
    );
    return;
  }

  // Static shell assets (CSS/JS/icons): cache-first for instant loads,
  // refreshing the cache in the background whenever the network succeeds.
  event.respondWith(
    caches.match(request).then((cached) => {
      const networkFetch = fetch(request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(() => cached);
      return cached || networkFetch;
    })
  );
});
