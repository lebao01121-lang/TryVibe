/**
 * TryVibe Fashion Atelier — Zero-Trust Security-Safe Storefront Service Worker
 * Service Worker globals (`self`, `caches`, `fetch`, `URL`, `Response`, `clients`)
 * are provided by ESLint `globals.serviceworker`.
 */

const CACHE_PREFIX = 'tryvibe-sf-';
const STATIC_CACHE = 'tryvibe-sf-static-v2';

const PRECACHE_ASSETS = [
  '/offline',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/studio-looks/atelier-loft-bg.webp',
];

const BYPASS_ROUTE_PREFIXES = [
  '/bff',
  '/api',
  '/socket.io',
  '/dang-nhap',
  '/dang-ky',
  '/tai-khoan',
  '/thanh-toan',
  '/thu-do-ai',
];

const STATIC_CACHE_PREFIXES = [
  '/studio-looks/',
  '/icons/',
  '/_next/static/',
];

const OFFLINE_FALLBACK_HTML = `<!doctype html>
<html lang="vi">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
    <title>TryVibe · Đang ngoại tuyến</title>
    <style>
      body {
        margin: 0;
        min-height: 100svh;
        display: grid;
        place-items: center;
        background: #FBF7EF;
        color: #1C1410;
        font-family: system-ui, -apple-system, sans-serif;
        padding: 24px;
      }
      main {
        max-width: 440px;
        text-align: center;
        background: #F4EBDA;
        border: 1px solid rgba(176, 138, 74, 0.35);
        border-radius: 24px;
        padding: 32px 28px;
      }
      h1 {
        font-family: Georgia, serif;
        font-weight: 400;
        margin: 12px 0;
      }
      p {
        color: #7A6A5B;
        font-size: 14px;
        line-height: 1.6;
      }
      button {
        margin-top: 16px;
        border: 0;
        border-radius: 999px;
        background: #1C1410;
        color: #EBCF8F;
        padding: 12px 24px;
        letter-spacing: 0.16em;
        text-transform: uppercase;
        font-size: 12px;
        cursor: pointer;
      }
    </style>
  </head>
  <body>
    <main>
      <p style="letter-spacing:0.24em;text-transform:uppercase;color:#8A672C;font-size:11px;">TryVibe Fashion Store</p>
      <h1>Đang tạm mất kết nối</h1>
      <p>Các bản phối đã lưu trong Sảnh Phối Đồ TryVibe Fashion Store vẫn được bảo toàn trên thiết bị của bạn.</p>
      <button type="button" onclick="window.location.reload()">Thử kết nối lại</button>
    </main>
  </body>
</html>`;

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

function isBypassPath(pathname) {
  return BYPASS_ROUTE_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

function isStaticAssetPath(pathname) {
  if (pathname.startsWith('/_next/static/') && isLocalDevHost(self.location.hostname)) {
    return false;
  }
  return STATIC_CACHE_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

function isCacheableResponse(response) {
  if (!response || !response.ok || response.type !== 'basic') {
    return false;
  }
  const cacheControl = (response.headers.get('cache-control') || '').toLowerCase();
  if (cacheControl.includes('no-store') || cacheControl.includes('private')) {
    return false;
  }
  return true;
}

function hasControlChar(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function resolveSafeSameOriginPath(rawUrl) {
  if (typeof rawUrl !== 'string') {
    return '/';
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.includes('\\') || hasControlChar(trimmed)) {
    return '/';
  }

  // Strictly accept only relative same-origin paths starting with a single '/'
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//')) {
      return '/';
    }
    try {
      const parsed = new URL(trimmed, self.location.origin);
      if (parsed.origin !== self.location.origin) {
        return '/';
      }
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    } catch (_error) {
      return '/';
    }
  }

  return '/';
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(STATIC_CACHE)
      .then((cache) =>
        Promise.allSettled(PRECACHE_ASSETS.map((assetUrl) => cache.add(assetUrl))),
      )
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
            .filter((key) => key.startsWith(CACHE_PREFIX) && key !== STATIC_CACHE)
            .map((staleKey) => caches.delete(staleKey)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;

  // Zero-Trust Security Invariant: never intercept non-GET methods
  if (request.method !== 'GET') {
    return;
  }

  // Zero-Trust Security Invariant: never intercept authorized requests
  if (
    request.headers.has('Authorization') ||
    request.headers.has('authorization')
  ) {
    return;
  }

  let url;
  try {
    url = new URL(request.url);
  } catch (_error) {
    return;
  }

  // Same-origin requests only
  if (url.origin !== self.location.origin) {
    return;
  }

  // Zero-Trust Security Invariant: never intercept API, BFF, WebSocket, Auth, Account, Checkout, or AI Try-On
  if (isBypassPath(url.pathname)) {
    return;
  }

  // Static media & immutable Next.js static chunks: Cache-First with network fallback
  if (isStaticAssetPath(url.pathname)) {
    event.respondWith(
      caches.open(STATIC_CACHE).then(async (cache) => {
        const cached = await cache.match(request);
        if (cached) {
          // Background refresh for non-hashed media assets without blocking render
          if (!url.pathname.startsWith('/_next/static/')) {
            fetch(request)
              .then((fresh) => {
                if (isCacheableResponse(fresh)) {
                  return cache.put(request, fresh.clone());
                }
                return undefined;
              })
              .catch(() => undefined);
          }
          return cached;
        }

        const networkResponse = await fetch(request);
        if (isCacheableResponse(networkResponse)) {
          cache.put(request, networkResponse.clone()).catch(() => undefined);
        }
        return networkResponse;
      }),
    );
    return;
  }

  // HTML navigation: Network-First with cached /offline fallback (never cache arbitrary HTML)
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request).catch(async () => {
        const cachedOffline = await caches.match('/offline');
        if (cachedOffline) {
          return cachedOffline;
        }
        return new Response(OFFLINE_FALLBACK_HTML, {
          status: 503,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
          },
        });
      }),
    );
  }
});

self.addEventListener('push', (event) => {
  let payload = {
    title: 'TryVibe Fashion Store',
    body: 'Bạn có cập nhật mới từ TryVibe Fashion Store.',
    url: '/',
    tag: 'tryvibe-atelier-notice',
  };

  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === 'object') {
        payload = {
          title:
            typeof parsed.title === 'string' && parsed.title.trim()
              ? parsed.title.trim()
              : payload.title,
          body:
            typeof parsed.body === 'string' && parsed.body.trim()
              ? parsed.body.trim()
              : payload.body,
          url: resolveSafeSameOriginPath(parsed.url),
          tag:
            typeof parsed.tag === 'string' && parsed.tag.trim()
              ? parsed.tag.trim()
              : payload.tag,
        };
      }
    } catch (_error) {
      try {
        const text = event.data.text();
        if (text && text.trim()) {
          payload.body = text.trim();
        }
      } catch (_textError) {
        payload.url = '/';
      }
    }
  }

  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      tag: payload.tag,
      data: {
        url: resolveSafeSameOriginPath(payload.url),
      },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const safePath = resolveSafeSameOriginPath(
    event.notification && event.notification.data
      ? event.notification.data.url
      : '/',
  );
  const targetUrl = new URL(safePath, self.location.origin).href;

  event.waitUntil(
    clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((windowClients) => {
        for (const client of windowClients) {
          if (
            client.url &&
            client.url.startsWith(self.location.origin) &&
            'focus' in client
          ) {
            if ('navigate' in client && typeof client.navigate === 'function') {
              return client
                .navigate(targetUrl)
                .then((navigated) => (navigated ? navigated.focus() : client.focus()))
                .catch(() => client.focus());
            }
            return client.focus();
          }
        }
        return clients.openWindow(targetUrl);
      }),
  );
});
