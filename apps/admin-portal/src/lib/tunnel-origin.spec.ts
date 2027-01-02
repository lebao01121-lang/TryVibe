import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import {
  LoyaltyTier,
  Permission,
  Role,
  UserStatus,
} from '@atelier/contracts';
import createNextConfig from '../../next.config';
import {
  GET as adminStorageGet,
  HEAD as adminStorageHead,
} from '../app/storage/[bucket]/[...key]/route';
import {
  resolveAdminAttachmentStreamTarget,
  sanitizeAdminPrivateAttachmentPath,
} from '../components/tabs/chatbot/AdminPrivateAttachmentImage';
import { encodeSafeVietQrSvgDataUri } from '../components/tabs/procurement/InboundApVietQrPanel';
import {
  adminFetch,
  adminFetchBlob,
  adminFetchText,
  clearAdminSession,
  getBffBaseUrl,
  latchSameOriginBffProxyForBrowser,
  normalizeAdminMediaUrl,
  resetSameOriginBffProxyLatch,
  resolveAdminOAuthStartBaseUrl,
  resolveTrustedAdminBffUrl,
  setAdminSession,
} from './api-client';
import {
  AdminChatRealtimeClient,
  resolveAdminRealtimeSocketUrl,
} from './chat-realtime-client';

const originalWindow = globalThis.window;
const originalBffEnv = process.env.NEXT_PUBLIC_BFF_URL;
const originalRealtimeEnv = process.env.NEXT_PUBLIC_REALTIME_URL;
const originalBffInternalEnv = process.env.BFF_INTERNAL_URL;
const originalMinioInternalEnv = process.env.MINIO_INTERNAL_URL;

function mockBrowserLocation(urlString: string): void {
  const parsed = new URL(urlString);
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      location: {
        protocol: parsed.protocol,
        host: parsed.host,
        hostname: parsed.hostname,
        origin: parsed.origin,
        href: parsed.href,
      },
    },
  });
}

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

afterEach(() => {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: originalWindow,
  });
  restoreEnv('NEXT_PUBLIC_BFF_URL', originalBffEnv);
  restoreEnv('NEXT_PUBLIC_REALTIME_URL', originalRealtimeEnv);
  restoreEnv('BFF_INTERNAL_URL', originalBffInternalEnv);
  restoreEnv('MINIO_INTERNAL_URL', originalMinioInternalEnv);
  resetSameOriginBffProxyLatch();
});

describe('Admin Portal Dev Tunnel & Same-Origin Resolution', () => {
  it('returns empty string (same-origin) from getBffBaseUrl() on Dev Tunnels HTTPS origin when env is unset', () => {
    delete process.env.NEXT_PUBLIC_BFF_URL;
    mockBrowserLocation('https://wvb8pqpr-3001.asse.devtunnels.ms/admin');

    const base = getBffBaseUrl();
    assert.equal(base, '');
    assert.equal(base.includes('localhost'), false);
    assert.equal(base.includes('127.0.0.1'), false);
  });

  it('ignores localhost/127.0.0.1 NEXT_PUBLIC_BFF_URL on Dev Tunnels & LAN origins to prevent hitting visitor localhost:4000', () => {
    process.env.NEXT_PUBLIC_BFF_URL = 'http://localhost:4000/';
    mockBrowserLocation('https://wvb8pqpr-3001.asse.devtunnels.ms/');
    assert.equal(getBffBaseUrl(), '');

    process.env.NEXT_PUBLIC_BFF_URL = 'http://127.0.0.1:4000';
    mockBrowserLocation('http://192.168.1.50:3001/');
    assert.equal(getBffBaseUrl(), '');
  });

  it('respects explicit non-localhost public NEXT_PUBLIC_BFF_URL on remote origins', () => {
    process.env.NEXT_PUBLIC_BFF_URL = 'https://api.tryvibe.vn/';
    mockBrowserLocation('https://wvb8pqpr-3001.asse.devtunnels.ms/');
    assert.equal(getBffBaseUrl(), 'https://api.tryvibe.vn');
  });

  it('preserves localhost / 127.0.0.1 :4000 resolution on local development browsers', () => {
    delete process.env.NEXT_PUBLIC_BFF_URL;
    mockBrowserLocation('http://localhost:3001/');
    assert.equal(getBffBaseUrl(), 'http://localhost:4000');

    process.env.NEXT_PUBLIC_BFF_URL = 'http://localhost:4000/';
    mockBrowserLocation('http://127.0.0.1:3001/');
    assert.equal(getBffBaseUrl(), 'http://127.0.0.1:4000');
  });

  it('routes Admin OAuth start through same-origin proxy unless non-localhost API domain is set, and falls back to same-origin when localhost:4000 is unforwarded', async () => {
    process.env.NEXT_PUBLIC_BFF_URL = 'http://localhost:4000';
    mockBrowserLocation('http://localhost:3001/');
    assert.equal(resolveAdminOAuthStartBaseUrl(), '');

    process.env.NEXT_PUBLIC_BFF_URL = 'https://api.tryvibe.vn/';
    assert.equal(resolveAdminOAuthStartBaseUrl(), 'https://api.tryvibe.vn');

    process.env.NEXT_PUBLIC_BFF_URL = 'http://localhost:4000';
    const originalFetch = globalThis.fetch;
    const calledUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const target = String(input);
      calledUrls.push(target);
      if (target.startsWith('http://localhost:4000/')) {
        throw new TypeError('fetch failed: ECONNREFUSED');
      }
      return new Response(JSON.stringify({ success: true, data: { ok: true } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      const res = await adminFetch<{ ok: boolean }>('/api/v1/auth/first-run-status', {
        method: 'GET',
        skipAuthRefresh: true,
      });
      assert.equal(res.ok, true);
      assert.deepEqual(calledUrls, [
        'http://localhost:4000/api/v1/auth/first-run-status',
        '/api/v1/auth/first-run-status',
      ]);
      assert.equal(getBffBaseUrl(), '');
    } finally {
      globalThis.fetch = originalFetch;
      resetSameOriginBffProxyLatch();
    }
  });

  it('resolves wss://<tunnel-host>/socket.io/?EIO=4&transport=websocket on HTTPS Dev Tunnel via AdminChatRealtimeClient', () => {
    delete process.env.NEXT_PUBLIC_BFF_URL;
    delete process.env.NEXT_PUBLIC_REALTIME_URL;
    mockBrowserLocation('https://wvb8pqpr-3001.asse.devtunnels.ms/');

    const client = new AdminChatRealtimeClient();
    const expected =
      'wss://wvb8pqpr-3001.asse.devtunnels.ms/socket.io/?EIO=4&transport=websocket';
    assert.equal(client.resolveSocketUrl(), expected);
    assert.equal(resolveAdminRealtimeSocketUrl(), expected);

    // Must still ignore localhost NEXT_PUBLIC_REALTIME_URL on remote tunnel origins
    process.env.NEXT_PUBLIC_REALTIME_URL = 'http://localhost:4000';
    assert.equal(client.resolveSocketUrl(), expected);
  });

  it('resolves ws:// on HTTP LAN origins and localhost:4000 on local dev browsers', () => {
    delete process.env.NEXT_PUBLIC_BFF_URL;
    delete process.env.NEXT_PUBLIC_REALTIME_URL;

    mockBrowserLocation('http://192.168.1.50:3001/');
    assert.equal(
      new AdminChatRealtimeClient().resolveSocketUrl(),
      'ws://192.168.1.50:3001/socket.io/?EIO=4&transport=websocket',
    );

    mockBrowserLocation('http://localhost:3001/');
    assert.equal(
      new AdminChatRealtimeClient().resolveSocketUrl(),
      'ws://localhost:4000/socket.io/?EIO=4&transport=websocket',
    );

    process.env.NEXT_PUBLIC_REALTIME_URL = 'https://ws.tryvibe.vn/';
    mockBrowserLocation('https://wvb8pqpr-3001.asse.devtunnels.ms/');
    assert.equal(
      new AdminChatRealtimeClient().resolveSocketUrl(),
      'wss://ws.tryvibe.vn/socket.io/?EIO=4&transport=websocket',
    );
  });

  it('switches resolveAdminRealtimeSocketUrl() from ws://localhost:4000 to same-origin ws://localhost:3001 via latchSameOriginBffProxyForBrowser() when :4000 is unforwarded on Windows', async () => {
    delete process.env.NEXT_PUBLIC_BFF_URL;
    delete process.env.NEXT_PUBLIC_REALTIME_URL;
    mockBrowserLocation('http://localhost:3001/');

    assert.equal(
      resolveAdminRealtimeSocketUrl(),
      'ws://localhost:4000/socket.io/?EIO=4&transport=websocket',
    );

    assert.equal(latchSameOriginBffProxyForBrowser(), true);
    assert.equal(getBffBaseUrl(), '');
    assert.equal(
      resolveAdminRealtimeSocketUrl(),
      'ws://localhost:3001/socket.io/?EIO=4&transport=websocket',
    );

    // Even if NEXT_PUBLIC_REALTIME_URL pointed to localhost:4000, latched proxy overrides it
    process.env.NEXT_PUBLIC_REALTIME_URL = 'http://localhost:4000';
    assert.equal(
      resolveAdminRealtimeSocketUrl(),
      'ws://localhost:3001/socket.io/?EIO=4&transport=websocket',
    );

    // Verify AdminChatRealtimeClient auto-latches when initial ws://localhost:4000 fails before connecting
    resetSameOriginBffProxyLatch();
    delete process.env.NEXT_PUBLIC_REALTIME_URL;
    const originalWebSocket = globalThis.WebSocket;
    const mockSockets: Array<{
      url: string;
      onerror?: () => void;
      onclose?: () => void;
    }> = [];
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = class MockWebSocket {
      static readonly OPEN = 1;
      readyState = 0;
      onerror?: () => void;
      onclose?: () => void;
      onmessage?: (ev: { data: string }) => void;
      url: string;
      constructor(url: string) {
        this.url = url;
        mockSockets.push(this);
      }
      close() {
        this.readyState = 3;
      }
    };
    (globalThis.window as unknown as { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout }).setTimeout = setTimeout;
    (globalThis.window as unknown as { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout }).clearTimeout = clearTimeout;

    const client = new AdminChatRealtimeClient();
    try {
      client.connect();
      assert.equal(
        mockSockets[0]?.url,
        'ws://localhost:4000/socket.io/?EIO=4&transport=websocket',
      );
      mockSockets[0]?.onerror?.();
      mockSockets[0]?.onclose?.();
      assert.equal(
        client.resolveSocketUrl(),
        'ws://localhost:3001/socket.io/?EIO=4&transport=websocket',
      );
      // If same-origin local :3001 also fails to upgrade WebSockets (e.g. local Next.js after transient :4000 restart), unlatch back to :4000
      await new Promise((r) => setTimeout(r, 400));
      assert.equal(
        mockSockets[1]?.url,
        'ws://localhost:3001/socket.io/?EIO=4&transport=websocket',
      );
      mockSockets[1]?.onerror?.();
      mockSockets[1]?.onclose?.();
      assert.equal(
        client.resolveSocketUrl(),
        'ws://localhost:4000/socket.io/?EIO=4&transport=websocket',
      );
    } finally {
      client.disconnect();
      (globalThis as unknown as { WebSocket: unknown }).WebSocket = originalWebSocket;
    }
  });

  it('rewrites internal MinIO & BFF media URLs to same-origin /storage & /api paths on Dev Tunnels', () => {
    mockBrowserLocation('https://wvb8pqpr-3001.asse.devtunnels.ms/');
    assert.equal(
      normalizeAdminMediaUrl('http://127.0.0.1:9000/atelier-public/look-1.webp'),
      '/storage/atelier-public/look-1.webp',
    );
    assert.equal(
      normalizeAdminMediaUrl('http://localhost:9000/atelier-garments/coat.png?v=2'),
      '/storage/atelier-garments/coat.png?v=2',
    );
    assert.equal(
      normalizeAdminMediaUrl('http://atelier-minio:9000/atelier-public/hero.jpg'),
      '/storage/atelier-public/hero.jpg',
    );
    assert.equal(
      normalizeAdminMediaUrl('http://localhost:4000/api/v1/media/asset-42'),
      '/api/v1/media/asset-42',
    );
    assert.equal(
      normalizeAdminMediaUrl('/atelier-assets/models/studio.png'),
      '/storage/atelier-assets/models/studio.png',
    );
    assert.equal(
      normalizeAdminMediaUrl('https://cdn.tryvibe.vn/look.webp'),
      'https://cdn.tryvibe.vn/look.webp',
    );

    // Localhost preserves direct local MinIO URLs untouched
    mockBrowserLocation('http://localhost:3001/');
    assert.equal(
      normalizeAdminMediaUrl('http://127.0.0.1:9000/atelier-public/look-1.webp'),
      'http://127.0.0.1:9000/atelier-public/look-1.webp',
    );
  });
});

describe('Admin Portal next.config.ts Same-Origin Rewrites, Compression & Cache Headers', () => {
  it('exports compress, poweredByHeader=false, proxyTimeout, devtunnels allowedDevOrigins, rewrites, and icon Cache-Control headers', async () => {
    delete process.env.BFF_INTERNAL_URL;
    delete process.env.MINIO_INTERNAL_URL;

    const config = createNextConfig('phase-production-build');
    assert.equal(config.compress, true);
    assert.equal(config.poweredByHeader, false);
    assert.equal(config.experimental?.proxyTimeout, 135_000);
    assert.ok(Array.isArray(config.allowedDevOrigins));
    for (const origin of [
      '127.0.0.1',
      'localhost',
      '127.0.0.1:3001',
      'localhost:3001',
      '*.devtunnels.ms',
      '*.nip.io',
      '*.sslip.io',
    ]) {
      assert.ok(
        config.allowedDevOrigins?.includes(origin),
        `allowedDevOrigins missing "${origin}"`,
      );
    }

    assert.equal(typeof config.rewrites, 'function');
    const rewrites = await config.rewrites!();
    assert.ok(Array.isArray(rewrites));
    assert.deepEqual(rewrites, [
      { source: '/api/:path*', destination: 'http://127.0.0.1:4000/api/:path*' },
      { source: '/bff/:path*', destination: 'http://127.0.0.1:4000/bff/:path*' },
      {
        source: '/socket.io/:path*',
        destination: 'http://127.0.0.1:4000/socket.io/:path*',
      },
    ]);

    process.env.BFF_INTERNAL_URL = 'http://bff:4000/';
    process.env.MINIO_INTERNAL_URL = 'http://atelier-minio:9000/';
    const customRewrites = await config.rewrites!();
    assert.deepEqual(customRewrites, [
      { source: '/api/:path*', destination: 'http://bff:4000/api/:path*' },
      { source: '/bff/:path*', destination: 'http://bff:4000/bff/:path*' },
      {
        source: '/socket.io/:path*',
        destination: 'http://bff:4000/socket.io/:path*',
      },
    ]);

    assert.equal(typeof config.headers, 'function');
    const headers = await config.headers!();
    const iconsRule = headers.find((rule) => rule.source === '/icons/:path*');
    assert.ok(iconsRule, 'Expected Cache-Control header rule for /icons/:path*');
    assert.ok(
      iconsRule.headers.some(
        (h) =>
          h.key.toLowerCase() === 'cache-control' &&
          h.value === 'public, max-age=31536000, immutable',
      ),
    );

    const fontsRule = headers.find((rule) => rule.source === '/fonts/:path*');
    assert.ok(fontsRule, 'Expected Cache-Control header rule for /fonts/:path*');
    assert.ok(
      fontsRule.headers.some(
        (h) =>
          h.key.toLowerCase() === 'cache-control' &&
          h.value === 'public, max-age=31536000, immutable',
      ),
    );

    // SEC-COM-02 & NV-COM-02: /storage/:path* sandbox CSP + nosniff & /(.*) baseline security headers
    const storageRule = headers.find((rule) => rule.source === '/storage/:path*');
    assert.ok(storageRule, 'Expected sandbox headers on /storage/:path*');
    assert.ok(
      storageRule.headers.some(
        (h) =>
          h.key === 'Content-Security-Policy' &&
          h.value === "default-src 'none'; sandbox",
      ),
    );
    assert.ok(
      storageRule.headers.some(
        (h) => h.key === 'X-Content-Type-Options' && h.value === 'nosniff',
      ),
    );

    const htmlRule = headers.find((rule) => rule.source === '/(.*)');
    assert.ok(htmlRule, 'Expected baseline security headers on /(.*)');
    assert.ok(
      htmlRule.headers.some(
        (h) => h.key === 'X-Content-Type-Options' && h.value === 'nosniff',
      ),
    );
    assert.ok(
      htmlRule.headers.some(
        (h) =>
          h.key === 'Referrer-Policy' &&
          h.value === 'strict-origin-when-cross-origin',
      ),
    );
    assert.ok(
      htmlRule.headers.some(
        (h) => h.key === 'X-Frame-Options' && h.value === 'DENY',
      ),
    );
  });

  it('proxies allowlisted public buckets with sandbox CSP + nosniff and hard-blocks atelier-private-tryon, atelier-documents, minio, traversal, HTML & SVG in Admin /storage/[bucket]/[...key]/route.ts', async () => {
    const originalFetch = globalThis.fetch;
    const originalMinio = process.env.MINIO_INTERNAL_URL;
    const capturedCalls: Array<{ url: string; method: string }> = [];
    process.env.MINIO_INTERNAL_URL = 'http://atelier-minio:9000';

    try {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const targetUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        capturedCalls.push({ url: targetUrl, method: init?.method || 'GET' });

        if (targetUrl.includes('payload.html')) {
          return new Response('<h1>xss</h1>', {
            status: 200,
            headers: { 'Content-Type': 'text/html' },
          });
        }
        if (targetUrl.includes('vector.svg')) {
          return new Response('<svg/>', {
            status: 200,
            headers: { 'Content-Type': 'image/svg+xml' },
          });
        }
        return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
          status: 200,
          headers: {
            'Content-Type': 'image/png',
            'Content-Length': '4',
            ETag: '"png1"',
          },
        });
      }) as typeof fetch;

      // 1. Allowlisted garment asset succeeds with sandbox CSP + nosniff
      const okRes = await adminStorageGet(
        new NextRequest(
          'http://127.0.0.1:3001/storage/atelier-garments/seed/coat.png?v=2',
        ),
        {
          params: Promise.resolve({
            bucket: 'atelier-garments',
            key: ['seed', 'coat.png'],
          }),
        },
      );
      assert.equal(okRes.status, 200);
      assert.equal(
        okRes.headers.get('content-security-policy'),
        "default-src 'none'; sandbox",
      );
      assert.equal(okRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(
        capturedCalls[0]?.url,
        'http://atelier-minio:9000/atelier-garments/seed/coat.png',
      );

      // 2. HEAD works and returns no body
      const headRes = await adminStorageHead(
        new NextRequest(
          'http://127.0.0.1:3001/storage/atelier-public/look-1.png',
          { method: 'HEAD' },
        ),
        {
          params: Promise.resolve({
            bucket: 'atelier-public',
            key: ['look-1.png'],
          }),
        },
      );
      assert.equal(headRes.status, 200);
      assert.equal(
        headRes.headers.get('content-security-policy'),
        "default-src 'none'; sandbox",
      );
      assert.equal(headRes.headers.get('x-content-type-options'), 'nosniff');

      // 3. Rejects atelier-private-tryon, atelier-documents, minio, and traversal with 404 (0 upstream calls)
      const callsBeforeReject = capturedCalls.length;
      for (const [bucket, key, rawPath] of [
        ['atelier-private-tryon', ['results', 'u1.webp'], '/storage/atelier-private-tryon/results/u1.webp'],
        ['atelier-documents', ['tax.pdf'], '/storage/atelier-documents/tax.pdf'],
        ['minio', ['health', 'live'], '/storage/minio/health/live'],
        ['atelier-assets', ['..', 'etc', 'passwd'], '/storage/atelier-assets/%2e%2e/etc/passwd'],
      ] as const) {
        const res = await adminStorageGet(
          new NextRequest(`http://127.0.0.1:3001${rawPath}`),
          { params: Promise.resolve({ bucket, key: [...key] }) },
        );
        assert.equal(res.status, 404);
        assert.equal(
          res.headers.get('content-security-policy'),
          "default-src 'none'; sandbox",
        );
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      }
      assert.equal(capturedCalls.length, callsBeforeReject);

      // 4. Blocks text/html and image/svg+xml with 403 + sandbox headers
      for (const file of ['payload.html', 'vector.svg']) {
        const res = await adminStorageGet(
          new NextRequest(`http://127.0.0.1:3001/storage/atelier-public/${file}`),
          { params: Promise.resolve({ bucket: 'atelier-public', key: [file] }) },
        );
        assert.equal(res.status, 403);
        assert.equal(
          res.headers.get('content-security-policy'),
          "default-src 'none'; sandbox",
        );
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      }
    } finally {
      globalThis.fetch = originalFetch;
      if (originalMinio === undefined) {
        delete process.env.MINIO_INTERNAL_URL;
      } else {
        process.env.MINIO_INTERNAL_URL = originalMinio;
      }
    }
  });

  it('includes LOW performance tier and prefers-reduced-motion GPU fast-path rules in globals.css', () => {
    const css = fs.readFileSync(
      path.resolve(process.cwd(), 'src/app/globals.css'),
      'utf8',
    );
    assert.ok(css.includes("html[data-perf-tier='LOW']"));
    assert.ok(css.includes('@media (prefers-reduced-motion: reduce)'));
    assert.ok(css.includes('backdrop-filter: none !important'));
    assert.ok(css.includes('.telemetry-beacon-ring'));
    assert.ok(css.includes('.animate-pulse'));
  });
});

describe('NV-COM-01 — Admin Cross-Origin JWT/CSRF Attachment Guard, Media URL Allowlist & Safe VietQR Rendering', () => {
  const originalFetch = globalThis.fetch;
  const originalDocument = globalThis.document;

  class LocalMemoryStorage implements Storage {
    private readonly map = new Map<string, string>();
    get length(): number {
      return this.map.size;
    }
    clear(): void {
      this.map.clear();
    }
    getItem(key: string): string | null {
      return this.map.get(key) ?? null;
    }
    key(index: number): string | null {
      return Array.from(this.map.keys())[index] ?? null;
    }
    removeItem(key: string): void {
      this.map.delete(key);
    }
    setItem(key: string, value: string): void {
      this.map.set(key, String(value));
    }
  }

  beforeEach(() => {
    delete process.env.NEXT_PUBLIC_BFF_URL;
    const storage = new LocalMemoryStorage();
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        location: {
          protocol: 'http:',
          host: 'localhost:3001',
          hostname: 'localhost',
          origin: 'http://localhost:3001',
          href: 'http://localhost:3001/admin',
        },
        sessionStorage: storage,
      },
    });
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: {
        cookie: 'atelier_csrf_token=csrf-admin-secret',
      },
    });
    setAdminSession({
      accessToken: 'super-admin-secret-jwt',
      csrfToken: 'super-admin-csrf',
      mfaRequired: false,
      mfaVerified: true,
      user: {
        id: '00000000-0000-4000-8000-000000000001',
        email: 'admin@tryvibe.vn',
        fullName: 'Super Admin',
        phone: null,
        status: UserStatus.ACTIVE,
        roles: [Role.SUPER_ADMIN],
        permissions: [Permission.ORDER_READ, Permission.ADMIN_AUDIT_READ],
        permissionVersion: 1,
        mfaEnabled: true,
        mfaVerified: true,
        supplierId: null,
        loyaltyTier: LoyaltyTier.DIAMOND,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    });
  });

  afterEach(() => {
    clearAdminSession('logout');
    globalThis.fetch = originalFetch;
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: originalDocument,
    });
  });

  it('accepts ONLY relative /api/v1/admin/ paths in AdminPrivateAttachmentImage and rejects external http(s)://, //, \\\\, %5c', () => {
    const validPath =
      '/api/v1/admin/chatbot/sessions/sess-1/attachments/att-1/image';
    assert.equal(sanitizeAdminPrivateAttachmentPath(validPath), validPath);

    for (const candidate of [
      'https://evil.example/steal-admin-jwt.png',
      'http://evil.example/steal-admin-jwt.png',
      'http://localhost:4000/api/v1/admin/chatbot/sessions/s/attachments/a/image',
      '//evil.example/steal.png',
      '/\\evil.example/steal.png',
      '/%5cevil.example/steal.png',
      '/%5Cevil.example/steal.png',
      '/api/v1/admin/../../auth/me',
      '/api/v1/admin/chatbot\\..\\evil',
      '/storage/atelier-public/foo.png',
      'javascript:alert(1)',
      'data:image/png;base64,AAAA',
    ]) {
      assert.equal(
        sanitizeAdminPrivateAttachmentPath(candidate),
        null,
        `Expected sanitizeAdminPrivateAttachmentPath to reject ${candidate}`,
      );
    }

    const resolved = resolveAdminAttachmentStreamTarget({
      sessionId: 'sess-sec',
      attachmentId: 'att-sec',
      imageUrl: 'https://evil.example/steal.png',
      redactedUrl: 'https://evil.example/redacted-steal.png',
      originalImageUrl: 'https://evil.example/original-steal.png',
      hasOriginalProof: true,
      viewLevel: 'FULL_UNREDACTED',
      isSuperAdmin: true,
      isSensitiveIdCard: false,
    });
    assert.equal(
      resolved.primaryPath,
      '/api/v1/admin/chatbot/sessions/sess-sec/attachments/att-sec/original-image',
    );
    assert.equal(
      resolved.fallbackRedactedPath,
      '/api/v1/admin/chatbot/sessions/sess-sec/attachments/att-sec/image',
    );
  });

  it('blocks cross-origin URLs in adminFetchBlob, adminFetchText, and adminFetch so Authorization & X-CSRF-Token never leak', async () => {
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response('ok', { status: 200 });
    }) as typeof fetch;

    assert.equal(
      resolveTrustedAdminBffUrl('/api/v1/admin/orders'),
      'http://localhost:4000/api/v1/admin/orders',
    );
    assert.equal(
      resolveTrustedAdminBffUrl('http://localhost:4000/api/v1/admin/orders'),
      'http://localhost:4000/api/v1/admin/orders',
    );

    for (const target of [
      'https://evil.example/exfiltrate',
      'http://evil.example/exfiltrate',
      'http://169.254.169.254/latest/meta-data/',
      '//evil.example/exfiltrate',
      '/\\evil.example/exfiltrate',
      '/%5cevil.example/exfiltrate',
      'javascript:alert(1)',
    ]) {
      assert.equal(
        resolveTrustedAdminBffUrl(target),
        null,
        `Expected resolveTrustedAdminBffUrl to reject ${target}`,
      );

      const blobRes = await adminFetchBlob(target);
      assert.equal(blobRes.ok, false);
      assert.equal(blobRes.status, 403);
      assert.equal(blobRes.error?.code, 'FORBIDDEN');

      const textRes = await adminFetchText(target);
      assert.equal(textRes.ok, false);
      assert.equal(textRes.status, 403);
      assert.equal(textRes.error?.code, 'FORBIDDEN');

      const jsonRes = await adminFetch(target);
      assert.equal(jsonRes.ok, false);
      assert.equal(jsonRes.status, 403);
      assert.equal(jsonRes.error?.code, 'FORBIDDEN');
    }
    assert.equal(fetchCalls, 0, 'Cross-origin requests must never invoke fetch');
  });

  it('tightens normalizeAdminMediaUrl to allowlist https?:// and relative /storage/ while rejecting data:, javascript:, blob:, and backslash bypasses', () => {
    mockBrowserLocation('http://127.0.0.1:3001/');
    assert.equal(
      normalizeAdminMediaUrl('/storage/atelier-public/unc-01.png'),
      '/storage/atelier-public/unc-01.png',
    );
    assert.equal(
      normalizeAdminMediaUrl('/campaigns/hero-left-mo-ban.webp'),
      'http://127.0.0.1:3000/campaigns/hero-left-mo-ban.webp',
    );
    assert.equal(
      normalizeAdminMediaUrl('/products/ao-thun-nam-coolmax-co-tron-1.webp'),
      'http://127.0.0.1:3000/products/ao-thun-nam-coolmax-co-tron-1.webp',
    );
    assert.equal(
      normalizeAdminMediaUrl('/studio-looks/preset-cong-so-ceo.webp'),
      'http://127.0.0.1:3000/studio-looks/preset-cong-so-ceo.webp',
    );
    mockBrowserLocation('http://localhost:3001/');
    assert.equal(
      normalizeAdminMediaUrl('/studio-looks/preset-dao-pho-weekend.webp'),
      'http://localhost:3000/studio-looks/preset-dao-pho-weekend.webp',
    );
    assert.equal(
      normalizeAdminMediaUrl('https://cdn.tryvibe.vn/media/proof.webp'),
      'https://cdn.tryvibe.vn/media/proof.webp',
    );

    for (const unsafe of [
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'vbscript:msgbox(1)',
      'data:text/html,<script>alert(1)</script>',
      'data:image/svg+xml,<svg onload=alert(1)>',
      'data:image/png;base64,iVBORw0KGgo=',
      'blob:http://localhost:3001/abc-123',
      '//evil.example/phish.png',
      '/\\evil.example/phish.png',
      '/%5cevil.example/phish.png',
      '/storage/../../etc/passwd',
      '/studio-looks/../../etc/passwd',
      '/products/../../etc/passwd',
      '/campaigns/../../etc/passwd',
    ]) {
      assert.equal(
        normalizeAdminMediaUrl(unsafe),
        '',
        `Expected normalizeAdminMediaUrl to reject ${unsafe}`,
      );
    }
  });

  it('eliminates dangerouslySetInnerHTML from InboundApVietQrPanel and renders VietQR SVG via safe data:image/svg+xml <img>', () => {
    const panelSrc = fs.readFileSync(
      path.resolve(
        process.cwd(),
        'src/components/tabs/procurement/InboundApVietQrPanel.tsx',
      ),
      'utf8',
    );
    assert.equal(
      panelSrc.includes('dangerouslySetInnerHTML'),
      false,
      'InboundApVietQrPanel.tsx must not use dangerouslySetInnerHTML',
    );
    assert.ok(panelSrc.includes('data-testid="vietqr-svg-container"'));
    assert.ok(panelSrc.includes('encodeSafeVietQrSvgDataUri'));

    const validSvg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" fill="#fff"/></svg>';
    const encoded = encodeSafeVietQrSvgDataUri(validSvg);
    assert.ok(encoded?.startsWith('data:image/svg+xml;charset=utf-8,'));
    assert.equal(encodeSafeVietQrSvgDataUri('<script>alert(1)</script>'), null);
    assert.equal(encodeSafeVietQrSvgDataUri('javascript:alert(1)'), null);
    assert.equal(encodeSafeVietQrSvgDataUri(''), null);
  });
});
