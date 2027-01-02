/* global self, caches, fetch, URL */

/**
 * TryVibe Admin Portal — Strict Static-Only Service Worker (v2)
 *
 * SECURITY INVARIANT:
 *   - NEVER intercept or cache /api/*, /bff/*, /socket.io/*, JSON payloads,
 *     or any authenticated HTML document / navigation request.
 *   - NEVER cache /_next/static/* on local dev hosts (localhost / 127.0.0.1 / ::1 / *.localhost)
 *     so Turbopack dev chunks always come fresh from network without freezing UI updates.
 *   - ONLY caches immutable static assets under /icons/* and production /_next/static/*
 *     so Admin Ledger, RBAC, 2FA, and customer PII NEVER persist in CacheStorage.
 */

const CACHE_PREFIX = 'tryvibe-admin-static-';
const CACHE_NAME = `${CACHE_PREFIX}v2`;
const STATIC_PRECACHE = [
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/apple-touch-icon.png',
];

function isLocalDevHost(hostname) {
  const normalized = String(hostname || '').toLowerCase();
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '[::1]' ||
    normalized.endsWith('.localhost')
  );
}

function isCacheableStaticRequest(request) {
  if (request.method !== 'GET') {
    return false;
  }
  if (request.mode === 'navigate' || request.destination === 'document') {
    return false;
  }
  if (request.headers.has('authorization')) {
    return false;
  }

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return false;
  }

  if (url.origin !== self.location.origin) {
    return false;
  }

  const pathname = url.pathname;
  if (
    pathname === '/api' ||
    pathname.startsWith('/api/') ||
    pathname === '/bff' ||
    pathname.startsWith('/bff/') ||
    pathname.startsWith('/socket.io')
  ) {
    return false;
  }

  if (pathname.startsWith('/_next/static/')) {
    if (isLocalDevHost(self.location.hostname)) {
      return false;
    }
    return true;
  }

  return pathname.startsWith('/icons/');
}

function isSafeStaticResponse(response) {
  if (!response || !response.ok || response.type !== 'basic') {
    return false;
  }
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (
    contentType.includes('application/json') ||
    contentType.includes('text/html') ||
    contentType.includes('application/xhtml+xml')
  ) {
    return false;
  }
  return true;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(STATIC_PRECACHE))
      .catch(() => undefined)
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_NAME && key.startsWith(CACHE_PREFIX))
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (!isCacheableStaticRequest(request)) {
    return;
  }

  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      const cached = await cache.match(request);
      if (cached) {
        return cached;
      }

      const networkResponse = await fetch(request);
      if (isSafeStaticResponse(networkResponse)) {
        await cache.put(request, networkResponse.clone());
      }
      return networkResponse;
    }),
  );
});
