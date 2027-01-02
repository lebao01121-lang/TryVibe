import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import React from 'react';
import {
  LoyaltyTier,
  PENDING_INTENT_STORAGE_KEY,
  RmaExchangeMode,
  RmaReasonCode,
  RmaType,
  Role,
  UserStatus,
} from '@atelier/contracts';

(globalThis as { React?: typeof React }).React = React;
import createStorefrontNextConfig from '../../next.config';
import {
  GET as storefrontStorageGet,
  HEAD as storefrontStorageHead,
} from '../app/storage/[bucket]/[...key]/route';
import {
  StorefrontChatMarkdown,
  isSafeHref as isSafeStorefrontChatHref,
} from '../components/chat/StorefrontChatMarkdown';
import {
  claimGuestStorefrontChatSessions,
  isSafeStorefrontAttachmentPath,
  resolveStorefrontAttachmentImageUrl,
  sanitizeServerAttachmentImageUrl,
} from '../components/chat/storefront-chat-api';
import { pipMirrorStore } from '../features/virtual-tryon/vton/pipMirrorStore';
import { sessionPersonStore } from '../features/virtual-tryon/vton/sessionPersonStore';
import {
  buildOrganizationJsonLd,
  buildWebSiteJsonLd,
  serializeSafeJsonLd,
} from '../lib/seo-jsonld';
import type { SessionPersonFrame } from '../features/virtual-tryon/vton/types';
import {
  STOREFRONT_LOGOUT_BROADCAST_KEY,
  apiDownloadFile,
  apiFetch,
  clearStoredSession,
  getStoredSession,
  handleCrossTabLogoutStorageEvent,
  handleStorefrontPermissionsUpdatedEvent,
  hasStorefrontSessionHint,
  logoutCustomer,
  setStoredSession,
  subscribeSession,
} from '../lib/api-client';
import {
  mergeLiveShowroomsWithFallback,
  sanitizeSafeExternalMapsUrl,
} from '../app/cua-hang/YaMeStoresClient';
import {
  isPrivateOrReservedIpAddress,
  loadSafeOgImageDataUri,
  validateTrustedOgImageUrl,
} from '../lib/og-image-loader';
import {
  getCurrentReturnPath,
  isSafeRelativeStorefrontPath,
  readPendingServiceIntent,
  sanitizeCallbackPath,
  sanitizeSafeCtaUrl,
  savePendingServiceIntent,
} from '../lib/auth-gate';
import { sanitizeSafeMediaUrl } from '../lib/media-url';
import {
  createStorefrontSocket,
  resolveStorefrontRealtimeUrl,
} from '../lib/realtime';
import { buildCreateRmaPayload } from '../features/orders/rma-payload';
import {
  getExistingGuestSessionId,
  getOrCreateGuestSessionId,
  resetGuestSessionId,
} from '../lib/guest-session';

class MemoryStorage implements Storage {
  private readonly store = new Map<string, string>();

  get length(): number {
    return this.store.size;
  }

  clear(): void {
    this.store.clear();
  }

  getItem(key: string): string | null {
    return this.store.has(key) ? this.store.get(key)! : null;
  }

  key(index: number): string | null {
    return Array.from(this.store.keys())[index] ?? null;
  }

  removeItem(key: string): void {
    this.store.delete(key);
  }

  setItem(key: string, value: string): void {
    this.store.set(key, String(value));
  }
}

interface MockWindow {
  location: {
    origin: string;
    protocol: string;
    hostname: string;
    pathname: string;
    search: string;
    hash: string;
    href: string;
  };
  localStorage: MemoryStorage;
  sessionStorage: MemoryStorage;
  dispatchEvent: (event: Event) => boolean;
}

const globalHost = globalThis as {
  window?: unknown;
  localStorage?: Storage;
  sessionStorage?: Storage;
};
const originalWindow = globalHost.window;
const originalLocalStorage = globalHost.localStorage;
const originalSessionStorage = globalHost.sessionStorage;
const originalFetch = globalThis.fetch;

function installMockBrowser(pathname = '/', search = ''): MockWindow {
  const localStorage = new MemoryStorage();
  const sessionStorage = new MemoryStorage();
  const mockWin: MockWindow = {
    location: {
      origin: 'https://tryvibe.vn',
      protocol: 'https:',
      hostname: 'tryvibe.vn',
      pathname,
      search,
      hash: '',
      href: `https://tryvibe.vn${pathname}${search}`,
    },
    localStorage,
    sessionStorage,
    dispatchEvent: () => true,
  };
  globalHost.window = mockWin;
  globalHost.localStorage = localStorage;
  globalHost.sessionStorage = sessionStorage;
  return mockWin;
}

function makeSamplePersonFrame(
  overrides?: Partial<SessionPersonFrame>,
): SessionPersonFrame {
  const now = Date.now();
  return {
    frameId: 'frame-sec-19',
    frameHash: 'hash-sec-19-portrait',
    dataUrl: `data:image/jpeg;base64,${'P'.repeat(48)}`,
    width: 768,
    height: 1024,
    source: 'camera',
    label: 'Chân dung khách hàng A',
    poseLandmarks: [],
    ambientRgb: [130, 125, 120],
    isFullBodyCaptured: true,
    capturedAt: now,
    expiresAt: now + 15 * 60 * 1000,
    ...overrides,
  };
}

function collectAnchorHrefs(node: unknown): string[] {
  const found: string[] = [];
  const visit = (item: unknown): void => {
    if (!item || typeof item !== 'object') return;
    if (Array.isArray(item)) {
      item.forEach(visit);
      return;
    }
    const element = item as {
      type?: unknown;
      props?: { href?: unknown; children?: unknown };
    };
    if (element.type === 'a' && typeof element.props?.href === 'string') {
      found.push(element.props.href);
    }
    if (element.props && 'children' in element.props) {
      visit(element.props.children);
    }
  };
  visit(node);
  return found;
}

beforeEach(() => {
  installMockBrowser('/san-pham/ao-blazer-linen', '?size=M');
});

afterEach(() => {
  clearStoredSession();
  resetGuestSessionId();
  globalThis.fetch = originalFetch;
  if (originalWindow === undefined) {
    delete globalHost.window;
  } else {
    globalHost.window = originalWindow;
  }
  if (originalLocalStorage === undefined) {
    delete globalHost.localStorage;
  } else {
    globalHost.localStorage = originalLocalStorage;
  }
  if (originalSessionStorage === undefined) {
    delete globalHost.sessionStorage;
  } else {
    globalHost.sessionStorage = originalSessionStorage;
  }
});

describe('SEC-18 — Backslash Authority & Off-Origin Callback / Markdown Link Prevention', () => {
  it('rejects /\\evil.com, /%5Cevil.com, //evil.com, control chars, and off-origin URLs in sanitizeCallbackPath', () => {
    const maliciousInputs: Array<unknown> = [
      null,
      undefined,
      '',
      '   ',
      123,
      {},
      '/\\evil.com',
      '/\\evil.com/dang-nhap',
      '/%5Cevil.com',
      '/%5cevil.com/phish',
      '//evil.com',
      '///evil.com',
      '/\\/evil.com',
      '/\t/evil.com',
      '/tai-khoan\r\nSet-Cookie:x=1',
      '/tai-khoan\u0000evil',
      'https://evil.com/tai-khoan',
      'http://evil.com/tai-khoan',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
    ];

    for (const payload of maliciousInputs) {
      assert.equal(
        sanitizeCallbackPath(payload as string | null | undefined, '/tai-khoan'),
        '/tai-khoan',
        `Expected sanitizeCallbackPath to reject ${JSON.stringify(payload)}`,
      );
      assert.equal(
        isSafeRelativeStorefrontPath(payload),
        false,
        `Expected isSafeRelativeStorefrontPath to reject ${JSON.stringify(payload)}`,
      );
    }
  });

  it('preserves valid same-origin relative storefront callback paths with query and hash', () => {
    assert.equal(
      sanitizeCallbackPath('/tai-khoan?tab=orders', '/'),
      '/tai-khoan?tab=orders',
    );
    assert.equal(
      sanitizeCallbackPath('  /phoi-do?preset=linen&slot=TOP#preview  ', '/'),
      '/phoi-do?preset=linen&slot=TOP#preview',
    );
    assert.equal(
      sanitizeCallbackPath('/san-pham/ao-lua-to-tam', '/tai-khoan'),
      '/san-pham/ao-lua-to-tam',
    );
    assert.equal(isSafeRelativeStorefrontPath('/tai-khoan?tab=orders'), true);

    installMockBrowser('/\\evil.com', '?steal=1');
    assert.equal(getCurrentReturnPath(), '/');

    installMockBrowser('/tai-khoan', '?tab=orders');
    assert.equal(getCurrentReturnPath(), '/tai-khoan?tab=orders');
  });

  it('blocks /\\evil.com and /%5Cevil.com in StorefrontChatMarkdown isSafeHref and rendered output', () => {
    const unsafeHrefs = [
      '/\\evil.com',
      '/\\evil.com/orders',
      '/%5Cevil.com',
      '/%5cevil.com/orders',
      '//evil.com',
      '///evil.com',
      '/\t/evil.com',
      '/orders\r\nx=1',
      'javascript:alert(1)',
      'data:text/html,hi',
      'vbscript:msgbox(1)',
    ];
    for (const href of unsafeHrefs) {
      assert.equal(
        isSafeStorefrontChatHref(href),
        false,
        `Expected StorefrontChatMarkdown isSafeHref to reject ${JSON.stringify(href)}`,
      );
    }

    assert.equal(isSafeStorefrontChatHref('/tai-khoan?tab=orders'), true);
    assert.equal(isSafeStorefrontChatHref('https://tryvibe.vn/bo-suu-tap'), true);

    const markdownSample =
      'Xem [Đơn giả mạo 1](/\\evil.com), [Đơn giả mạo 2](/%5Cevil.com), [Đơn giả mạo 3](//evil.com) và [Đơn thật](/tai-khoan?tab=orders).';

    const storefrontTree = StorefrontChatMarkdown({ content: markdownSample });
    assert.deepEqual(collectAnchorHrefs(storefrontTree), [
      '/tai-khoan?tab=orders',
    ]);
  });
});

describe('SEC-19 — Complete SPA Logout Teardown vs Pre-Login PendingIntent Preservation', () => {
  it('wipes VTON RAM portrait stores, rotates atelier_guest_session_id, and clears tv_pending_intent_v1 when an authenticated customer logs out', async () => {
    const mockWin = installMockBrowser('/tai-khoan', '');
    resetGuestSessionId();
    const customerAGuestId = getOrCreateGuestSessionId();
    assert.equal(getExistingGuestSessionId(), customerAGuestId);
    assert.equal(
      mockWin.localStorage.getItem('atelier_guest_session_id'),
      customerAGuestId,
    );
    mockWin.localStorage.setItem('atelier_cached_cart_v1', '{"items":[1]}');

    // Customer A is authenticated
    setStoredSession({
      accessToken: 'jwt-customer-a-token',
      csrfToken: 'csrf-customer-a',
      user: {
        id: 'user-a-001',
        email: 'khach-a@tryvibe.vn',
        fullName: 'Nguyễn Khách A',
        status: UserStatus.ACTIVE,
        roles: [Role.CUSTOMER],
        permissions: [],
        permissionVersion: 1,
        mfaEnabled: false,
        supplierId: null,
        loyaltyTier: LoyaltyTier.BRONZE,
        createdAt: '2026-12-22T00:00:00.000Z',
      },
    });
    assert.ok(getStoredSession()?.accessToken);

    // Customer A captures private full-body portrait & outfit renders in RAM stores
    const frame = makeSamplePersonFrame();
    sessionPersonStore.setFrame(frame);
    sessionPersonStore.setCachedResult('cache-key-a', {
      cacheKey: 'cache-key-a',
      cacheHit: false,
      resultDataUrl: 'data:image/webp;base64,SYNTH_A',
      provider: 'local_catvton',
      providerBadge: 'CatVTON',
      latencyMs: 420,
      cleanCollarApplied: true,
    });
    pipMirrorStore.minimizeFromModal({
      activeGarment: {
        productId: 'prod-1',
        name: 'Áo Blazer Linen',
        imageUrl: '/blazer.webp',
      },
      personFrame: frame,
      privacyConsent: true,
      resultDataUrl: 'data:image/webp;base64,PIP_RENDER_A',
      providerBadge: 'CatVTON',
      lightingPreset: 'atelier',
      capabilities: null,
    });
    pipMirrorStore.pushSavedLook({
      id: 'look-a-1',
      title: 'Look riêng tư của A',
      subtitle: 'Size M',
      priceVnd: 1_890_000,
      resultDataUrl: 'data:image/webp;base64,LOOK_A',
      createdAt: Date.now(),
      garmentSummary: 'Blazer Linen',
    });

    // Stale intent / model styling draft present during Customer A's session
    savePendingServiceIntent({
      type: 'OPEN_CART_DRAWER',
      returnPath: '/gio-hang',
      createdAt: Date.now(),
    });
    mockWin.sessionStorage.setItem('tv_model_styling_draft_v1', '{"draft":true}');

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ success: true, data: { loggedOut: true } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;

    await logoutCustomer();

    // 1. Auth session cleared
    assert.equal(getStoredSession(), null);

    // 2. Both VTON RAM portrait singletons completely wiped
    assert.equal(sessionPersonStore.getFrame(), null);
    assert.equal(sessionPersonStore.getCacheSize(), 0);
    const pipSnap = pipMirrorStore.getSnapshot();
    assert.equal(pipSnap.isOpen, false);
    assert.equal(pipSnap.personFrame, null);
    assert.equal(pipSnap.resultDataUrl, null);
    assert.equal(pipSnap.activeGarment, null);
    assert.equal(pipSnap.privacyConsent, false);
    assert.equal(pipSnap.savedLooks.length, 0);

    // 3. Shared-browser guest session ID (both in-memory & localStorage) & pending intents cleared/rotated on authenticated logout
    assert.equal(getExistingGuestSessionId(), null);
    assert.equal(mockWin.localStorage.getItem('atelier_guest_session_id'), null);
    const nextVisitorGuestId = getOrCreateGuestSessionId();
    assert.notEqual(nextVisitorGuestId, customerAGuestId);
    assert.equal(mockWin.localStorage.getItem('atelier_cached_cart_v1'), null);
    assert.equal(
      mockWin.sessionStorage.getItem(PENDING_INTENT_STORAGE_KEY),
      null,
    );
    assert.equal(
      mockWin.sessionStorage.getItem('tv_model_styling_draft_v1'),
      null,
    );
  });

  it('preserves pre-login guest tv_pending_intent_v1 and atelier_guest_session_id when clearStoredSession runs without an authenticated session (401 anti-regression)', () => {
    const mockWin = installMockBrowser('/san-pham/ao-blazer-linen', '');
    resetGuestSessionId();
    const preLoginGuestId = getOrCreateGuestSessionId();

    // Unauthenticated guest clicks "Thêm vào giỏ" -> Auth Gate stores PendingServiceIntent
    assert.equal(getStoredSession(), null);
    savePendingServiceIntent({
      type: 'ADD_TO_CART',
      productId: 'prod-blazer-01',
      skuId: 'sku-blazer-m',
      quantity: 1,
      openCartDrawer: true,
      productTitle: 'Áo Blazer Linen Dáng Suông',
      sizeCode: 'M',
      returnPath: '/san-pham/ao-blazer-linen',
      createdAt: Date.now(),
    });
    assert.ok(readPendingServiceIntent() !== null);

    // Unauthenticated 401 before login invokes tokenStore.clearTokens() -> clearStoredSession()
    clearStoredSession();

    // PendingIntent & pre-login guest session ID (both in-memory & localStorage) MUST survive for post-login replay!
    const preserved = readPendingServiceIntent();
    assert.ok(
      preserved !== null,
      'Pre-login tv_pending_intent_v1 must survive unauthenticated clearStoredSession()',
    );
    assert.equal(preserved?.type, 'ADD_TO_CART');
    assert.equal(getExistingGuestSessionId(), preLoginGuestId);
    assert.equal(
      mockWin.localStorage.getItem('atelier_guest_session_id'),
      preLoginGuestId,
    );
    assert.equal(
      mockWin.localStorage.getItem(STOREFRONT_LOGOUT_BROADCAST_KEY),
      null,
      'Unauthenticated clearStoredSession must not emit cross-tab logout broadcast',
    );
  });
});

describe('SEC-COM-02, P1-01 & NV-COM-02 — Storefront next.config.ts Storage Sandbox, /go/:path* & Security Headers', () => {
  const originalBffInternal = process.env.BFF_INTERNAL_URL;
  const originalMinioInternal = process.env.MINIO_INTERNAL_URL;

  afterEach(() => {
    if (originalBffInternal === undefined) {
      delete process.env.BFF_INTERNAL_URL;
    } else {
      process.env.BFF_INTERNAL_URL = originalBffInternal;
    }
    if (originalMinioInternal === undefined) {
      delete process.env.MINIO_INTERNAL_URL;
    } else {
      process.env.MINIO_INTERNAL_URL = originalMinioInternal;
    }
  });

  it('removes raw external /storage/* rewrites (delegating to App Router proxy), adds /go/:path*, and sets sandbox + baseline security headers', async () => {
    delete process.env.BFF_INTERNAL_URL;
    delete process.env.MINIO_INTERNAL_URL;

    const config = createStorefrontNextConfig('phase-production-build');
    assert.equal(typeof config.rewrites, 'function');
    const rewrites = await config.rewrites!();
    assert.ok(Array.isArray(rewrites));

    // P1-01: O2O shortlinks /go/:path* route to BFF :4000
    assert.ok(
      rewrites.some(
        (r) =>
          r.source === '/go/:path*' &&
          r.destination === 'http://127.0.0.1:4000/go/:path*',
      ),
      'Expected /go/:path* rewrite to BFF origin',
    );

    // SEC-COM-02: NO raw external /storage/* rewrites (Next.js 15 external afterFiles rewrites drop headers() and bypass App Router route handlers)
    assert.equal(
      rewrites.some((r) => r.source.startsWith('/storage/')),
      false,
      'Raw external /storage/* rewrites must be delegated to app/storage/[bucket]/[...key]/route.ts',
    );

    // Never expose internal MinIO routes or private documents bucket
    assert.equal(
      rewrites.some(
        (r) =>
          r.source.includes('minio') || r.source.includes('atelier-documents'),
      ),
      false,
    );

    // Headers: /storage/:path* sandbox CSP + nosniff, /(.*) baseline security headers, /fonts/:path* immutable preserved
    assert.equal(typeof config.headers, 'function');
    const headerRules = await config.headers!();

    const storageRule = headerRules.find(
      (rule) => rule.source === '/storage/:path*',
    );
    assert.ok(storageRule, 'Expected security headers for /storage/:path*');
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

    const htmlRule = headerRules.find((rule) => rule.source === '/(.*)');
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
        (h) => h.key === 'X-Frame-Options' && h.value === 'SAMEORIGIN',
      ),
    );

    const fontsRule = headerRules.find((rule) => rule.source === '/fonts/:path*');
    assert.ok(fontsRule, 'Expected immutable Cache-Control on /fonts/:path*');
    assert.ok(
      fontsRule.headers.some(
        (h) =>
          h.key === 'Cache-Control' &&
          h.value === 'public, max-age=31536000, immutable',
      ),
    );
  });

  it('enforces bucket allowlist, traversal block, active HTML/SVG 403, SigV4 query passthrough, and sandbox CSP + nosniff in Storefront /storage/[bucket]/[...key]/route.ts', async () => {
    const originalFetch = globalThis.fetch;
    const capturedCalls: Array<{ url: string; method: string; headers: Headers }> = [];
    process.env.MINIO_INTERNAL_URL = 'http://127.0.0.1:9000';

    try {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const targetUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const headers = new Headers(init?.headers);
        capturedCalls.push({ url: targetUrl, method: init?.method || 'GET', headers });

        if (targetUrl.includes('evil.html')) {
          return new Response('<html><script>alert(1)</script></html>', {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          });
        }
        if (targetUrl.includes('evil.svg')) {
          return new Response('<svg onload="alert(1)"/>', {
            status: 200,
            headers: { 'Content-Type': 'image/svg+xml' },
          });
        }
        return new Response(new Uint8Array([0x52, 0x49, 0x46, 0x46]), {
          status: 200,
          headers: {
            'Content-Type': 'image/webp',
            'Content-Length': '4',
            ETag: '"abc123"',
            'Accept-Ranges': 'bytes',
          },
        });
      }) as typeof fetch;

      // 1. Public garment asset returns 200 with sandbox CSP + nosniff + public cache
      const garmentReq = new NextRequest(
        'http://127.0.0.1:3000/storage/atelier-garments/seed/shirt.webp',
        {
          method: 'GET',
          headers: { Range: 'bytes=0-3', 'If-None-Match': '"old"' },
        },
      );
      const garmentRes = await storefrontStorageGet(garmentReq, {
        params: Promise.resolve({
          bucket: 'atelier-garments',
          key: ['seed', 'shirt.webp'],
        }),
      });
      assert.equal(garmentRes.status, 200);
      assert.equal(
        garmentRes.headers.get('content-security-policy'),
        "default-src 'none'; sandbox",
      );
      assert.equal(garmentRes.headers.get('x-content-type-options'), 'nosniff');
      assert.match(garmentRes.headers.get('cache-control') || '', /^public,/);
      assert.equal(capturedCalls[0]?.headers.get('range'), 'bytes=0-3');
      assert.equal(capturedCalls[0]?.headers.get('if-none-match'), '"old"');

      // 2. HEAD is proxied with the same sandbox headers
      const headRes = await storefrontStorageHead(
        new NextRequest('http://127.0.0.1:3000/storage/atelier-garments/seed/shirt.webp', {
          method: 'HEAD',
        }),
        {
          params: Promise.resolve({
            bucket: 'atelier-garments',
            key: ['seed', 'shirt.webp'],
          }),
        },
      );
      assert.equal(headRes.status, 200);
      assert.equal(
        headRes.headers.get('content-security-policy'),
        "default-src 'none'; sandbox",
      );
      assert.equal(capturedCalls[1]?.method, 'HEAD');

      // 3. Disallowed buckets (minio, documents, private try-on photos even when signed) and
      // path traversal return 404 without upstream fetch
      const callsBeforeReject = capturedCalls.length;
      for (const [bucket, key, rawPath] of [
        ['minio', ['health', 'live'], '/storage/minio/health/live'],
        [
          'atelier-private-tryon',
          ['results', 'job-1.webp'],
          '/storage/atelier-private-tryon/results/job-1.webp?X-Amz-Signature=deadbeef',
        ],
        ['atelier-documents', ['secret.pdf'], '/storage/atelier-documents/secret.pdf'],
        ['atelier-public', ['..', 'secret.png'], '/storage/atelier-public/%2e%2e/secret.png'],
        ['atelier-public', ['a\\b.png'], '/storage/atelier-public/a%5cb.png'],
      ] as const) {
        const res = await storefrontStorageGet(
          new NextRequest(`http://127.0.0.1:3000${rawPath}`),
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

      // 4. Active HTML and SVG payloads are hard-blocked with 403 + sandbox headers
      for (const file of ['evil.html', 'evil.svg']) {
        const res = await storefrontStorageGet(
          new NextRequest(`http://127.0.0.1:3000/storage/atelier-public/${file}`),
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
    }
  });
});

describe('SEC-COM-12 — Complete Storefront Logout Teardown & Cross-Tab Broadcast', () => {
  it('purges pending payment, verified guest-order scopes, active chat session, body/size profiles, active outfit, recently viewed, and broadcasts cross-tab logout', async () => {
    const mockWin = installMockBrowser('/tai-khoan', '');
    setStoredSession({
      accessToken: 'jwt-customer-sec12',
      csrfToken: 'csrf-sec12',
      user: {
        id: 'user-sec12',
        email: 'sec12@tryvibe.vn',
        fullName: 'Khách SEC-12',
        status: UserStatus.ACTIVE,
        roles: [Role.CUSTOMER],
        permissions: [],
        permissionVersion: 1,
        mfaEnabled: false,
        supplierId: null,
        loyaltyTier: LoyaltyTier.SILVER,
        createdAt: '2026-12-24T00:00:00.000Z',
      },
    });

    // Populate all sensitive browser-storage keys left behind before SEC-COM-12
    mockWin.sessionStorage.setItem(
      'atelier_pending_payment_v1',
      JSON.stringify({ orderCode: 'ORD-2026-SEC12', amountVnd: 2_500_000 }),
    );
    mockWin.sessionStorage.setItem('atelier_last_recommended_size', 'M');
    mockWin.sessionStorage.setItem(
      'atelier_storefront_chat_verified_order_v1:sess-a',
      JSON.stringify({ guestOrderToken: 'tok-a', orderCode: 'ORD-A' }),
    );
    mockWin.sessionStorage.setItem(
      'atelier_storefront_chat_verified_order_v1:sess-b',
      JSON.stringify({ guestOrderToken: 'tok-b', orderCode: 'ORD-B' }),
    );
    mockWin.localStorage.setItem(
      'atelier_storefront_chat_active_session_id',
      'sess-a',
    );
    mockWin.localStorage.setItem(
      'atelier_body_profile_v1',
      JSON.stringify({ heightCm: 165, weightKg: 54 }),
    );
    mockWin.localStorage.setItem(
      'atelier_studio_size_profile_v1',
      JSON.stringify({ size: 'M' }),
    );
    mockWin.localStorage.setItem(
      'atelier_active_studio_outfit_v1',
      JSON.stringify({ top: 'prod-1' }),
    );
    mockWin.localStorage.setItem(
      'tv_recently_viewed_v1',
      JSON.stringify(['prod-1', 'prod-2']),
    );

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ success: true, data: { loggedOut: true } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;

    await logoutCustomer();

    assert.equal(mockWin.sessionStorage.getItem('atelier_pending_payment_v1'), null);
    assert.equal(mockWin.sessionStorage.getItem('atelier_last_recommended_size'), null);
    assert.equal(
      mockWin.sessionStorage.getItem('atelier_storefront_chat_verified_order_v1:sess-a'),
      null,
    );
    assert.equal(
      mockWin.sessionStorage.getItem('atelier_storefront_chat_verified_order_v1:sess-b'),
      null,
    );
    assert.equal(
      mockWin.localStorage.getItem('atelier_storefront_chat_active_session_id'),
      null,
    );
    assert.equal(mockWin.localStorage.getItem('atelier_body_profile_v1'), null);
    assert.equal(
      mockWin.localStorage.getItem('atelier_studio_size_profile_v1'),
      null,
    );
    assert.equal(
      mockWin.localStorage.getItem('atelier_active_studio_outfit_v1'),
      null,
    );
    assert.equal(mockWin.localStorage.getItem('tv_recently_viewed_v1'), null);

    const broadcastMarker = mockWin.localStorage.getItem(
      STOREFRONT_LOGOUT_BROADCAST_KEY,
    );
    assert.ok(
      typeof broadcastMarker === 'string' && broadcastMarker.length > 0,
      'Expected cross-tab logout broadcast marker in localStorage',
    );

    // Simulate sibling tab receiving storage event -> purges its own sessionStorage & RAM session without re-broadcasting
    const siblingWin = installMockBrowser('/thanh-toan/ket-qua', '');
    setStoredSession({
      accessToken: 'jwt-sibling-tab',
      csrfToken: 'csrf-sibling',
      user: null,
    });
    siblingWin.sessionStorage.setItem(
      'atelier_pending_payment_v1',
      '{"orderCode":"ORD-SIBLING"}',
    );
    siblingWin.sessionStorage.setItem(
      'atelier_storefront_chat_verified_order_v1:sess-sib',
      '{"guestOrderToken":"tok-sib"}',
    );

    handleCrossTabLogoutStorageEvent({
      key: STOREFRONT_LOGOUT_BROADCAST_KEY,
      newValue: broadcastMarker,
    } as StorageEvent);

    assert.equal(getStoredSession(), null);
    assert.equal(
      siblingWin.sessionStorage.getItem('atelier_pending_payment_v1'),
      null,
    );
    assert.equal(
      siblingWin.sessionStorage.getItem(
        'atelier_storefront_chat_verified_order_v1:sess-sib',
      ),
      null,
    );
    assert.equal(
      siblingWin.localStorage.getItem(STOREFRONT_LOGOUT_BROADCAST_KEY),
      null,
      'Sibling tab must not re-broadcast logout event to avoid ping-pong loops',
    );
  });
});

describe('SEC-COM-16 — OpenGraph Image Loader SSRF Guard', () => {
  it('blocks cloud metadata, loopback, RFC1918, IPv6 private/link-local, non-HTTPS, and untrusted hosts without invoking fetch', async () => {
    let fetchCalls = 0;
    const neverFetch = async () => {
      fetchCalls += 1;
      throw new Error('fetch MUST NOT be called for untrusted/SSRF OG URLs');
    };

    const blockedUrls = [
      'http://169.254.169.254/latest/meta-data/iam/security-credentials/',
      'https://169.254.169.254/latest/meta-data/',
      'http://127.0.0.1:4001/v1/auth/health',
      'http://127.0.0.1:9000/atelier-public/hero.png',
      'https://127.0.0.1/hero.png',
      'http://localhost:3000/hero.png',
      'https://localhost/hero.png',
      'http://10.0.0.12/internal.png',
      'https://172.16.0.5/internal.png',
      'https://192.168.1.50/internal.png',
      'https://[::1]/secret.png',
      'https://[fe80::1]/secret.png',
      'https://[fc00::1]/secret.png',
      'https://[fd12:3456::1]/secret.png',
      'https://[::ffff:127.0.0.1]/secret.png',
      'https://evil.example/photo.png',
      'https://eviltryvibe.vn/photo.png',
      'https://tryvibe.vn:8443/photo.png',
      'https://user:pass@tryvibe.vn/photo.png',
      'http://images.unsplash.com/photo-1.jpg',
      'http://atelier-minio:9000/atelier-public/a.png',
      'file:///etc/passwd',
    ];

    for (const candidate of blockedUrls) {
      assert.equal(
        validateTrustedOgImageUrl(candidate),
        null,
        `Expected validateTrustedOgImageUrl to reject ${candidate}`,
      );
      const out = await loadSafeOgImageDataUri(candidate, {
        fetchFn: neverFetch,
      });
      assert.equal(out, null, `Expected loadSafeOgImageDataUri to reject ${candidate}`);
    }
    assert.equal(fetchCalls, 0);

    // Private IP detector covers IPv4, IPv6, and IPv4-mapped IPv6
    for (const privIp of [
      '127.0.0.1',
      '10.20.30.40',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.0.1',
      '169.254.169.254',
      '100.64.0.1',
      '::1',
      '::',
      'fe80::1',
      'fc00::1',
      'fd00::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
    ]) {
      assert.equal(
        isPrivateOrReservedIpAddress(privIp),
        true,
        `Expected ${privIp} to be classified as private/reserved`,
      );
    }
    assert.equal(isPrivateOrReservedIpAddress('151.101.1.69'), false);
  });

  it('rejects allowlisted hostname resolving to private/loopback IP (DNS rebinding guard) and enforces redirect: "error" on valid public images', async () => {
    let fetchCalls = 0;
    const blockedRebind = await loadSafeOgImageDataUri(
      'https://cdn.tryvibe.vn/lookbook/hero.png',
      {
        dnsLookup: async () => [{ address: '169.254.169.254', family: 4 }],
        fetchFn: async () => {
          fetchCalls += 1;
          return new Response();
        },
      },
    );
    assert.equal(blockedRebind, null);
    assert.equal(fetchCalls, 0);

    // Valid trusted CDN image resolving to public IP passes redirect: 'error' and returns PNG data URI
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    let observedInit: RequestInit | undefined;
    const dataUri = await loadSafeOgImageDataUri(
      'https://images.unsplash.com/photo-12345.png',
      {
        dnsLookup: async () => [{ address: '151.101.1.69', family: 4 }],
        fetchFn: async (_url, init) => {
          observedInit = init;
          return new Response(pngBytes, {
            status: 200,
            headers: { 'Content-Type': 'image/png' },
          });
        },
      },
    );
    assert.equal(observedInit?.redirect, 'error');
    assert.ok(dataUri?.startsWith('data:image/png;base64,'));
  });
});

describe('NV-COM-01 — Storefront Chat Attachment & Download Cross-Origin JWT Guard', () => {
  it('accepts ONLY relative /bff/v1/storefront/ paths and blocks external http(s)://, //, \\\\, %5c, and path traversal', () => {
    const validPath =
      '/bff/v1/storefront/chat/sessions/sess-1/attachments/att-1/image?tier=redacted';
    assert.equal(isSafeStorefrontAttachmentPath(validPath), true);
    assert.equal(sanitizeServerAttachmentImageUrl(validPath), validPath);
    assert.equal(
      resolveStorefrontAttachmentImageUrl({ redactedUrl: validPath }),
      validPath,
    );

    const rejected = [
      'https://evil.example/steal-jwt.png',
      'http://evil.example/steal-jwt.png',
      'https://cdn.tryvibe.vn/redacted/1.webp',
      'http://127.0.0.1:4000/bff/v1/storefront/chat/sessions/s/attachments/a/image',
      '//evil.example/steal.png',
      '/\\evil.example/steal.png',
      '/%5cevil.example/steal.png',
      '/bff/v1/storefront/chat\\..\\evil',
      '/bff/v1/storefront/../../api/v1/auth/me',
      '/storage/atelier-public/hero.png',
      'blob:http://localhost:3000/123',
      'data:image/png;base64,AAAA',
      'javascript:alert(1)',
    ];

    for (const candidate of rejected) {
      assert.equal(
        isSafeStorefrontAttachmentPath(candidate),
        false,
        `Expected isSafeStorefrontAttachmentPath to reject ${candidate}`,
      );
      assert.equal(
        sanitizeServerAttachmentImageUrl(candidate),
        '',
        `Expected sanitizeServerAttachmentImageUrl to reject ${candidate}`,
      );
      assert.equal(
        sanitizeServerAttachmentImageUrl(candidate, validPath),
        validPath,
      );
    }

    // Verify PrivateChatAttachmentImage enforces isSafeStorefrontAttachmentPath + same-origin check before attaching JWT
    const privateImgSrc = fs.readFileSync(
      path.resolve(
        process.cwd(),
        'src/components/chat/PrivateChatAttachmentImage.tsx',
      ),
      'utf8',
    );
    assert.ok(privateImgSrc.includes('isSafeStorefrontAttachmentPath'));
    assert.ok(privateImgSrc.includes('resolved.origin !== window.location.origin'));
  });

  it('blocks cross-origin URLs in apiDownloadFile so customer JWT/CSRF are never leaked off-origin', async () => {
    installMockBrowser('/tai-khoan', '');
    setStoredSession({
      accessToken: 'jwt-customer-secret',
      csrfToken: 'csrf-customer-secret',
      user: null,
    });

    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response('ok', { status: 200 });
    }) as typeof fetch;

    for (const badTarget of [
      'https://evil.example/steal.pdf',
      'http://evil.example/steal.pdf',
      '//evil.example/steal.pdf',
      '/\\evil.example/steal.pdf',
      '/%5cevil.example/steal.pdf',
    ]) {
      const res = await apiDownloadFile(badTarget, 'receipt.pdf');
      assert.equal(res.ok, false);
      assert.equal(res.status, 403);
      assert.equal(res.error?.code, 'FORBIDDEN');
    }
    assert.equal(fetchCalls, 0);
  });

  it('serializeSafeJsonLd wraps arrays into canonical @graph with top-level string @context (prevents Safari r["@context"].toLowerCase TypeError)', () => {
    const raw = serializeSafeJsonLd([
      buildOrganizationJsonLd('https://tryvibe.vn'),
      buildWebSiteJsonLd('https://tryvibe.vn'),
    ]);
    assert.ok(!raw.includes('<'));
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    assert.equal(typeof parsed['@context'], 'string');
    assert.equal((parsed['@context'] as string).toLowerCase(), 'https://schema.org');
    assert.ok(Array.isArray(parsed['@graph']));
    assert.equal((parsed['@graph'] as unknown[]).length, 2);

    const single = JSON.parse(
      serializeSafeJsonLd({ '@type': 'Thing', name: '<script>' }),
    ) as Record<string, unknown>;
    assert.equal(single['@context'], 'https://schema.org');
  });
});

describe('Phase 1A Fix #1 — Storefront /_next/image Production SSRF Guard', () => {
  it('omits internal/loopback http:// remotePatterns in production while preserving them in development', () => {
    const prodPhases = ['phase-production-build', 'phase-production-server'];
    const internalHosts = new Set([
      'localhost',
      '127.0.0.1',
      'atelier-minio',
      'bff',
    ]);
    const expectedPublicHosts = [
      'tryvibe.vn',
      '**.tryvibe.vn',
      'images.unsplash.com',
      'images.pexels.com',
      'upload.wikimedia.org',
    ];

    for (const phase of prodPhases) {
      const prodConfig = createStorefrontNextConfig(phase);
      const patterns = prodConfig.images?.remotePatterns ?? [];
      const httpPatterns = patterns.filter(
        (p) => 'protocol' in p && p.protocol === 'http',
      );
      assert.equal(
        httpPatterns.length,
        0,
        `Production phase ${phase} must not allowlist any http:// remotePatterns`,
      );
      for (const p of patterns) {
        if ('hostname' in p) {
          assert.equal(
            internalHosts.has(p.hostname),
            false,
            `Production phase ${phase} must not allowlist internal host ${p.hostname}`,
          );
        }
      }
      for (const host of expectedPublicHosts) {
        assert.ok(
          patterns.some(
            (p) =>
              'protocol' in p &&
              p.protocol === 'https' &&
              p.hostname === host,
          ),
          `Production phase ${phase} must retain public https host ${host}`,
        );
      }
    }

    const devConfig = createStorefrontNextConfig('phase-development-server');
    const devPatterns = devConfig.images?.remotePatterns ?? [];
    const devHttpPatterns = devPatterns.filter(
      (p) => 'protocol' in p && p.protocol === 'http',
    );
    assert.equal(devHttpPatterns.length, 8);
    assert.ok(
      devHttpPatterns.some(
        (p) => p.hostname === 'atelier-minio' && p.port === '9000',
      ),
    );
    assert.ok(
      devHttpPatterns.some((p) => p.hostname === 'bff' && p.port === '4000'),
    );
    assert.ok(
      devHttpPatterns.some(
        (p) => p.hostname === '127.0.0.1' && p.port === '3000',
      ),
    );
  });
});

describe('Phase 2B Fix #12 — Unified Storefront Socket.IO Client with Dynamic auth(cb)', () => {
  const originalRealtimeUrl = process.env.NEXT_PUBLIC_REALTIME_URL;

  afterEach(() => {
    if (originalRealtimeUrl === undefined) {
      delete process.env.NEXT_PUBLIC_REALTIME_URL;
    } else {
      process.env.NEXT_PUBLIC_REALTIME_URL = originalRealtimeUrl;
    }
  });

  it('resolves realtime URL consistently for explicit env, localhost:3000, and same-origin production', () => {
    process.env.NEXT_PUBLIC_REALTIME_URL = 'https://rt.tryvibe.vn///';
    assert.equal(resolveStorefrontRealtimeUrl(), 'https://rt.tryvibe.vn/realtime');
    assert.equal(
      resolveStorefrontRealtimeUrl('/custom'),
      'https://rt.tryvibe.vn/custom',
    );

    delete process.env.NEXT_PUBLIC_REALTIME_URL;
    const localWin = installMockBrowser('/', '');
    (localWin.location as { protocol: string; hostname: string; port?: string }).protocol = 'http:';
    (localWin.location as { hostname: string }).hostname = 'localhost';
    (localWin.location as { port?: string }).port = '3000';
    assert.equal(resolveStorefrontRealtimeUrl(), 'http://localhost:4000/realtime');

    const prodWin = installMockBrowser('/', '');
    (prodWin.location as { port?: string }).port = '';
    assert.equal(resolveStorefrontRealtimeUrl(), '/realtime');
  });

  it('invokes auth(cb) dynamically with latest refreshed accessToken on reconnect and drops token after logout', () => {
    process.env.NEXT_PUBLIC_REALTIME_URL = 'https://rt.tryvibe.vn';
    setStoredSession({
      accessToken: 'jwt-initial-v1',
      csrfToken: 'csrf-1',
      user: null,
    });

    const socket = createStorefrontSocket({
      autoConnect: false,
      reconnectionAttempts: 3,
      timeout: 5000,
      auth: (cb) => cb({ extraChannel: 'checkout' }),
    });

    try {
      assert.equal(typeof socket.auth, 'function');
      const authFn = socket.auth as (
        cb: (data: Record<string, unknown>) => void,
      ) => void;

      let firstPayload: Record<string, unknown> | null = null;
      authFn((data) => {
        firstPayload = data;
      });
      assert.equal(firstPayload?.['token'], 'jwt-initial-v1');
      assert.equal(firstPayload?.['extraChannel'], 'checkout');
      assert.equal(typeof firstPayload?.['guestSessionId'], 'string');
      assert.ok((firstPayload?.['guestSessionId'] as string).length > 0);

      // Simulate JWT refresh prior to Socket.IO automatic reconnect
      setStoredSession({
        accessToken: 'jwt-refreshed-v2',
        csrfToken: 'csrf-2',
        user: null,
      });

      let reconnectPayload: Record<string, unknown> | null = null;
      authFn((data) => {
        reconnectPayload = data;
      });
      assert.equal(reconnectPayload?.['token'], 'jwt-refreshed-v2');
      assert.equal(reconnectPayload?.['extraChannel'], 'checkout');

      // Simulate logout prior to reconnect -> stale JWT must not be sent
      clearStoredSession();
      let postLogoutPayload: Record<string, unknown> | null = null;
      authFn((data) => {
        postLogoutPayload = data;
      });
      assert.equal('token' in (postLogoutPayload ?? {}), false);
    } finally {
      socket.close();
    }
  });

  it('replaces all 7 direct io(...) call sites with createStorefrontSocket', () => {
    const unifiedFiles = [
      'src/features/checkout/CheckoutPageClient.tsx',
      'src/features/orders/OrderDetailClient.tsx',
      'src/features/virtual-tryon/LiveVideoMirrorSlot.tsx',
      'src/features/virtual-tryon/VirtualTryOnModal.tsx',
      'src/features/virtual-tryon/vton/tryOnSynthesisClient.ts',
      'src/components/chat/StorefrontChatDrawer.tsx',
      'src/hooks/useUnifiedModelStyling.ts',
    ];
    for (const relPath of unifiedFiles) {
      const src = fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
      assert.equal(
        /\bimport\s*\{[^}]*\bio\b[^}]*\}\s*from\s*['"]socket\.io-client['"]/.test(
          src,
        ),
        false,
        `${relPath} must not import runtime io() directly from socket.io-client`,
      );
      assert.ok(
        src.includes('createStorefrontSocket('),
        `${relPath} must call createStorefrontSocket(...)`,
      );
    }
  });
});

describe('Phase 2B Fix #15-storefront — RMA Evidence Media URL, CTA URL & SocialOAuth Allowlists', () => {
  it('enforces media URL allowlist on RMA evidencePhotoUrls and OrderDetailClient render sink', () => {
    const maliciousMediaUrls = [
      'data:text/html,<script>alert(1)</script>',
      'data:image/png;base64,AAAA',
      '//evil.com/x.png',
      '/\\evil.com/x.png',
      '/%5Cevil.com/x.png',
      'javascript:alert(1)',
      'http://evil.com/x.png',
      '/storage/../secret.png',
      '/storage/%2e%2e/secret.png',
      '/storage/atelier-public/a.webp\r\n',
      'https://user:pass@cdn.example.com/a.webp',
      '/untrusted/a.webp',
    ];

    for (const badUrl of maliciousMediaUrls) {
      assert.equal(
        sanitizeSafeMediaUrl(badUrl),
        null,
        `Expected sanitizeSafeMediaUrl to reject ${JSON.stringify(badUrl)}`,
      );
    }

    assert.equal(
      sanitizeSafeMediaUrl('/storage/atelier-public/a.webp'),
      '/storage/atelier-public/a.webp',
    );
    assert.equal(
      sanitizeSafeMediaUrl('/media/rma/defect.png'),
      '/media/rma/defect.png',
    );
    assert.equal(
      sanitizeSafeMediaUrl('https://cdn.example.com/a.webp'),
      'https://cdn.example.com/a.webp',
    );

    const rmaPayload = buildCreateRmaPayload({
      orderItemId: 'oi-sec-15',
      qty: 1,
      type: RmaType.RETURN_REFUND,
      exchangeMode: RmaExchangeMode.STANDARD_QC,
      reasonCode: RmaReasonCode.LOI_SAN_XUAT,
      customerNote: 'Kiểm tra allowlist ảnh minh chứng',
      evidencePhotoUrls: [
        'data:text/html,<script>alert(1)</script>',
        '//evil.com/x.png',
        '/\\evil.com/x.png',
        'javascript:alert(1)',
        'http://evil.com/x.png',
        '/storage/atelier-public/a.webp',
        'https://cdn.example.com/a.webp',
      ],
    });
    assert.equal(rmaPayload.ok, true);
    if (rmaPayload.ok) {
      assert.deepEqual(rmaPayload.payload.evidencePhotoUrls, [
        '/storage/atelier-public/a.webp',
        'https://cdn.example.com/a.webp',
      ]);
    }

    const orderDetailSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/features/orders/OrderDetailClient.tsx'),
      'utf8',
    );
    assert.ok(
      orderDetailSrc.includes('sanitizeSafeMediaUrl'),
      'OrderDetailClient must sanitize RMA evidencePhotoUrls before rendering',
    );
  });

  it('rejects //evil.com, /\\evil.com, javascript:, data:, and http:// in sanitizeSafeCtaUrl, EditorialDetailClient, and SocialOAuthButtons', () => {
    const maliciousTargets = [
      '//evil.com',
      '/\\evil.com',
      '/%5Cevil.com',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'http://evil.com/phish',
      '/khuyen-mai\r\nX-Injected:1',
      'https://user:pass@evil.com/promo',
    ];

    for (const badTarget of maliciousTargets) {
      assert.equal(
        sanitizeSafeCtaUrl(badTarget, '/khuyen-mai'),
        '/khuyen-mai',
        `Expected sanitizeSafeCtaUrl to reject ${JSON.stringify(badTarget)}`,
      );
      assert.equal(
        sanitizeCallbackPath(badTarget, '/bo-suu-tap'),
        '/bo-suu-tap',
        `Expected sanitizeCallbackPath to reject ${JSON.stringify(badTarget)}`,
      );
    }

    assert.equal(
      sanitizeSafeCtaUrl('/khuyen-mai/thu-dong', '/khuyen-mai'),
      '/khuyen-mai/thu-dong',
    );
    assert.equal(
      sanitizeSafeCtaUrl('https://tryvibe.vn/campaign', '/khuyen-mai'),
      'https://tryvibe.vn/campaign',
    );

    const authGateSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/lib/auth-gate.ts'),
      'utf8',
    );
    assert.ok(authGateSrc.includes('export function sanitizeSafeCtaUrl('));

    const editorialSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/EditorialDetailClient.tsx'),
      'utf8',
    );
    assert.ok(editorialSrc.includes('sanitizeCallbackPath(block.ctaUrl'));

    const oauthSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/SocialOAuthButtons.tsx'),
      'utf8',
    );
    assert.ok(oauthSrc.includes('sanitizeCallbackPath'));
    assert.equal(
      oauthSrc.includes('function sanitizeReturnTo'),
      false,
      'SocialOAuthButtons must not define duplicate weak sanitizeReturnTo',
    );
  });

  it('sends an empty JSON body on claimGuestStorefrontChatSessions so the HttpOnly signed atelier_guest_session cookie is authoritative', async () => {
    installMockBrowser('/tai-khoan', '');
    setStoredSession({
      accessToken: 'jwt-customer-claim',
      csrfToken: 'csrf-customer-claim',
      user: null,
    });

    let capturedUrl = '';
    let capturedBody = '';
    let capturedCredentials: RequestCredentials | undefined;
    globalThis.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      capturedUrl =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      capturedBody = typeof init?.body === 'string' ? init.body : '';
      capturedCredentials = init?.credentials;
      return new Response(
        JSON.stringify({ success: true, data: { claimedCount: 1 } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const res = await claimGuestStorefrontChatSessions();
    assert.equal(res.ok, true);
    assert.ok(capturedUrl.endsWith('/bff/v1/storefront/chat/sessions/claim-guest'));
    assert.equal(capturedCredentials, 'include');
    assert.deepEqual(JSON.parse(capturedBody), {});

    const drawerSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/chat/StorefrontChatDrawer.tsx'),
      'utf8',
    );
    assert.ok(drawerSrc.includes('await claimGuestStorefrontChatSessions()'));
  });

  it('canonicalizes & sorts SSR storefrontMemoryCache product query keys and enforces MAX_STOREFRONT_CACHE_ENTRIES LRU cap', async () => {
    const {
      MAX_STOREFRONT_CACHE_ENTRIES,
      buildCanonicalProductQueryString,
      fetchStorefrontProducts,
      getStorefrontMemoryCacheSize,
      invalidateStorefrontMemoryCache,
    } = await import('../lib/bootstrap');

    assert.equal(
      buildCanonicalProductQueryString({
        pageSize: 12,
        category: '  ao-thun  ',
        page: 1,
        q: '  áo   polo  ',
        ...({ utm_source: 'fb', fbclid: 'junk-id' } as Record<string, string>),
      }),
      'category=ao-thun&page=1&pageSize=12&q=%C3%A1o+polo',
    );
    assert.equal(
      buildCanonicalProductQueryString({ page: 1, category: 'ao-thun', pageSize: 12 }),
      buildCanonicalProductQueryString({ pageSize: 12, page: 1, category: 'ao-thun' }),
    );

    invalidateStorefrontMemoryCache();
    const prevWin = (globalThis as { window?: unknown }).window;
    delete (globalThis as { window?: unknown }).window;
    let fetchCalls = 0;

    try {
      globalThis.fetch = (async () => {
        fetchCalls += 1;
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              items: [{ id: 'spu-1', slug: 'ao-1', name: 'Áo 1', variants: [] }],
              total: 1,
              page: 1,
              pageSize: 12,
              totalPages: 1,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch;

      await fetchStorefrontProducts({ pageSize: 12, category: 'ao-thun', page: 1 });
      await fetchStorefrontProducts({
        page: 1,
        category: '  ao-thun ',
        pageSize: 12,
        ...({ utm_campaign: 'flash' } as Record<string, string>),
      });
      assert.equal(fetchCalls, 1, 'Reordered/UTM-polluted query must hit canonical SSR cache');

      for (let i = 0; i < MAX_STOREFRONT_CACHE_ENTRIES + 35; i += 1) {
        await fetchStorefrontProducts({ q: `perm-${i}`, page: 1, pageSize: 12 });
      }
      assert.ok(
        getStorefrontMemoryCacheSize() <= MAX_STOREFRONT_CACHE_ENTRIES,
        `SSR cache size must never exceed ${MAX_STOREFRONT_CACHE_ENTRIES}`,
      );
    } finally {
      invalidateStorefrontMemoryCache();
      if (prevWin !== undefined) {
        (globalThis as { window?: unknown }).window = prevWin;
      }
    }
  });

  it('preserves X-Guest-Session-Id via RAM fallback when localStorage throws in Safari Private Mode and removes raw localStorage guest-key access in VirtualTryOnModal + sequential loop in /thu-do-ai', () => {
    const mockWin = installMockBrowser('/thu-do-ai', '');
    const throwingStorage = {
      get length() {
        return 0;
      },
      clear() {
        throw new Error('QuotaExceededError');
      },
      getItem() {
        throw new Error('SecurityError');
      },
      key() {
        return null;
      },
      removeItem() {
        throw new Error('SecurityError');
      },
      setItem() {
        throw new Error('QuotaExceededError');
      },
    } as Storage;
    Object.defineProperty(mockWin, 'localStorage', {
      value: throwingStorage,
      configurable: true,
    });

    resetGuestSessionId();
    const firstId = getOrCreateGuestSessionId();
    const secondId = getOrCreateGuestSessionId();
    assert.ok(firstId.startsWith('guest-'));
    assert.equal(firstId, secondId);

    const modalSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/features/virtual-tryon/VirtualTryOnModal.tsx'),
      'utf8',
    );
    assert.ok(modalSrc.includes("import { getOrCreateGuestSessionId } from '@/lib/guest-session'"));
    assert.equal(modalSrc.includes('GUEST_STORAGE_KEY'), false);

    const tryOnPageSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/app/thu-do-ai/page.tsx'),
      'utf8',
    );
    assert.equal(/for\s*\(\s*const\s+overview\s+of\s+brands\s*\)/.test(tryOnPageSrc), false);
    assert.ok(tryOnPageSrc.includes('candidatePairs.map'));
  });
});

describe('Storefront 403 PERMISSION_REVOKED Auto-Refresh & Realtime Role Sync', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    clearStoredSession();
  });

  function makeTestUser(roles: Role[], permissionVersion: number) {
    return {
      id: 'user-role-sync-01',
      email: 'customer.promoted@tryvibe.vn',
      fullName: 'Khách Nâng Quyền',
      phone: null,
      avatarUrl: null,
      status: UserStatus.ACTIVE,
      roles,
      permissions: [],
      loyaltyTier: LoyaltyTier.MEMBER,
      loyaltyPoints: 120,
      mfaEnabled: false,
      permissionVersion,
      supplierId: null,
      createdAt: '2026-12-29T00:00:00.000Z',
    };
  }

  it('auto-refreshes once on HTTP 403 PERMISSION_REVOKED in apiFetch, syncs memorySession + sessionStorage user.roles, notifies listeners, and retries 200 OK', async () => {
    installMockBrowser('/tai-khoan', 'atelier_csrf_token=csrf-init-1');
    setStoredSession({
      accessToken: 'jwt-stale-v1',
      csrfToken: 'csrf-init-1',
      user: makeTestUser([Role.CUSTOMER], 1),
    });

    let refreshCount = 0;
    let protectedCount = 0;
    const observedRolesOnNotify: Role[][] = [];
    const unsub = subscribeSession(() => {
      const s = getStoredSession();
      if (s?.user?.roles) {
        observedRolesOnNotify.push([...s.user.roles]);
      }
    });

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/bff/v1/auth/refresh')) {
        refreshCount += 1;
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              accessToken: 'jwt-fresh-v2',
              csrfToken: 'csrf-fresh-2',
              expiresInSec: 900,
              mfaRequired: false,
              user: makeTestUser([Role.CUSTOMER, Role.ORDER_STAFF], 2),
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      protectedCount += 1;
      const authHeader = new Headers(init?.headers).get('Authorization');
      if (authHeader === 'Bearer jwt-stale-v1') {
        return new Response(
          JSON.stringify({
            success: false,
            error: {
              code: 'PERMISSION_REVOKED',
              message: 'Phiên quyền hạn đã thay đổi, vui lòng làm mới.',
            },
          }),
          { status: 403, headers: { 'Content-Type': 'application/json' } },
        );
      }

      assert.equal(authHeader, 'Bearer jwt-fresh-v2');
      return new Response(
        JSON.stringify({
          success: true,
          data: { orderCount: 3 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    try {
      const res = await apiFetch<{ orderCount: number }>('/bff/v1/orders/mine');
      assert.equal(res.ok, true);
      assert.equal(res.status, 200);
      assert.equal(res.data?.orderCount, 3);
      assert.equal(refreshCount, 1);
      assert.equal(protectedCount, 2);

      const updated = getStoredSession();
      assert.equal(updated?.accessToken, 'jwt-fresh-v2');
      assert.deepEqual(updated?.user?.roles, [Role.CUSTOMER, Role.ORDER_STAFF]);
      assert.equal(updated?.user?.permissionVersion, 2);
      assert.ok(
        observedRolesOnNotify.some((r) => r.includes(Role.ORDER_STAFF)),
        'subscribeSession listeners must be notified immediately with updated roles',
      );
    } finally {
      unsub();
    }
  });

  it('clears Storefront session safely when refresh returns 403 ACCOUNT_LOCKED after 403 PERMISSION_REVOKED, and does not refresh on ordinary 403 FORBIDDEN', async () => {
    installMockBrowser('/tai-khoan', 'atelier_csrf_token=csrf-lock-1');
    setStoredSession({
      accessToken: 'jwt-active-1',
      csrfToken: 'csrf-lock-1',
      user: makeTestUser([Role.CUSTOMER], 1),
    });

    let refreshCount = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/bff/v1/auth/refresh')) {
        refreshCount += 1;
        return new Response(
          JSON.stringify({
            success: false,
            error: {
              code: 'ACCOUNT_LOCKED',
              message: 'Tài khoản đã bị khóa.',
            },
          }),
          { status: 403, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          success: false,
          error: {
            code: 'FORBIDDEN',
            message: 'Không có quyền thực hiện thao tác này.',
          },
        }),
        { status: 403, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    // 1. Ordinary 403 FORBIDDEN must NOT call /auth/refresh or wipe session
    const forbiddenRes = await apiFetch('/bff/v1/admin-only');
    assert.equal(forbiddenRes.ok, false);
    assert.equal(forbiddenRes.status, 403);
    assert.equal(refreshCount, 0);
    assert.equal(getStoredSession()?.accessToken, 'jwt-active-1');

    // 2. 403 PERMISSION_REVOKED -> refresh 403 ACCOUNT_LOCKED -> session cleared cleanly
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/bff/v1/auth/refresh')) {
        refreshCount += 1;
        return new Response(
          JSON.stringify({
            success: false,
            error: {
              code: 'ACCOUNT_LOCKED',
              message: 'Tài khoản đã bị khóa.',
            },
          }),
          { status: 403, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          success: false,
          error: {
            code: 'PERMISSION_REVOKED',
            message: 'Quyền hạn đã thay đổi.',
          },
        }),
        { status: 403, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const lockedRes = await apiFetch('/bff/v1/orders/mine');
    assert.equal(lockedRes.ok, false);
    assert.equal(refreshCount, 1);
    assert.equal(getStoredSession(), null);
  });

  it('recovers apiDownloadFile on 403 PERMISSION_REVOKED and syncs roles silently on auth:permissions_updated without dropping session on transient 503', async () => {
    installMockBrowser('/tai-khoan', 'atelier_csrf_token=csrf-dl-1');
    setStoredSession({
      accessToken: 'jwt-dl-v1',
      csrfToken: 'csrf-dl-1',
      user: makeTestUser([Role.CUSTOMER], 1),
    });

    let refreshCount = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/bff/v1/auth/refresh')) {
        refreshCount += 1;
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              accessToken: 'jwt-dl-v2',
              csrfToken: 'csrf-dl-2',
              expiresInSec: 900,
              user: makeTestUser([Role.CUSTOMER, Role.WAREHOUSE_MANAGER], 3),
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      const auth = new Headers(init?.headers).get('Authorization');
      if (auth === 'Bearer jwt-dl-v1') {
        return new Response(
          JSON.stringify({
            success: false,
            error: { code: 'PERMISSION_REVOKED', message: 'Stale permissionVersion' },
          }),
          { status: 403, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('PDF-BINARY', {
        status: 200,
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Disposition': 'attachment; filename="hoa-don.pdf"',
        },
      });
    }) as typeof fetch;

    const dlRes = await apiDownloadFile('/bff/v1/orders/ord-1/invoice', 'fallback.pdf');
    assert.equal(dlRes.ok, true);
    assert.equal(dlRes.filename, 'hoa-don.pdf');
    assert.equal(refreshCount, 1);
    assert.deepEqual(getStoredSession()?.user?.roles, [
      Role.CUSTOMER,
      Role.WAREHOUSE_MANAGER,
    ]);

    // Ignore auth:permissions_updated targeting another userId
    await handleStorefrontPermissionsUpdatedEvent({
      userId: 'other-user-999',
      reason: 'ROLES_UPDATED',
      updatedAt: new Date().toISOString(),
    });
    assert.equal(refreshCount, 1);

    // Transient 503 during silent realtime sync must preserve active session
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          success: false,
          error: { code: 'DEPENDENCY_UNAVAILABLE', message: 'Upstream restarting' },
        }),
        { status: 503, headers: { 'Content-Type': 'application/json' } },
      )) as typeof fetch;

    const preserved = await handleStorefrontPermissionsUpdatedEvent({
      userId: 'user-role-sync-01',
      reason: 'ROLES_UPDATED',
      updatedAt: new Date().toISOString(),
    });
    assert.equal(preserved?.accessToken, 'jwt-dl-v2');
    assert.deepEqual(getStoredSession()?.user?.roles, [
      Role.CUSTOMER,
      Role.WAREHOUSE_MANAGER,
    ]);
  });

  it('[R2-L01 / V-27c] keeps web accessToken & csrfToken strictly in RAM (never written to sessionStorage/localStorage) while preserving non-sensitive F5 session hint', () => {
    const mockWin = installMockBrowser('/tai-khoan', '');
    clearStoredSession();
    assert.equal(hasStorefrontSessionHint(), false);

    setStoredSession({
      accessToken: 'jwt-ram-only-secret-v27c',
      csrfToken: 'csrf-ram-only-secret-v27c',
      user: makeTestUser([Role.CUSTOMER], 1),
    });

    assert.equal(getStoredSession()?.accessToken, 'jwt-ram-only-secret-v27c');
    assert.equal(getStoredSession()?.csrfToken, 'csrf-ram-only-secret-v27c');
    assert.equal(hasStorefrontSessionHint(), true);

    const rawSession = mockWin.sessionStorage.getItem('atelier_storefront_session_v1') ?? '';
    const rawLocal = mockWin.localStorage.getItem('atelier_storefront_session_v1') ?? '';
    assert.ok(!rawSession.includes('jwt-ram-only-secret-v27c'));
    assert.ok(!rawSession.includes('csrf-ram-only-secret-v27c'));
    assert.ok(!rawLocal.includes('jwt-ram-only-secret-v27c'));
    assert.ok(!rawLocal.includes('csrf-ram-only-secret-v27c'));
    assert.equal((JSON.parse(rawSession) as { hasActiveSession?: boolean }).hasActiveSession, true);

    clearStoredSession();
    assert.equal(hasStorefrontSessionHint(), false);
    assert.equal(mockWin.sessionStorage.getItem('atelier_storefront_session_v1'), null);
    assert.equal(mockWin.localStorage.getItem('atelier_storefront_session_v1'), null);
  });

  it('[R2-L06b / V-30b] sanitizes showroom googleMapsUrl against javascript:, data:, and credentialed URLs', () => {
    const fallback = 'https://maps.google.com/?q=10.7758,106.6679';
    assert.equal(sanitizeSafeExternalMapsUrl('javascript:alert(1)', fallback), fallback);
    assert.equal(sanitizeSafeExternalMapsUrl('data:text/html,<script>alert(1)</script>', fallback), fallback);
    assert.equal(sanitizeSafeExternalMapsUrl('https://user:pass@maps.google.com/?q=1', fallback), fallback);
    assert.equal(
      sanitizeSafeExternalMapsUrl('https://maps.google.com/?q=10.8,106.7', fallback),
      'https://maps.google.com/?q=10.8,106.7',
    );

    const merged = mergeLiveShowroomsWithFallback(
      [
        {
          warehouseCode: 'SR-XSS-01',
          name: 'Showroom Kiểm Định',
          latitude: 10.77,
          longitude: 106.69,
          googleMapsUrl: 'javascript:fetch("https://evil.example/"+document.cookie)',
        },
      ],
      [],
    );
    assert.equal(merged.length, 1);
    assert.equal(merged[0]?.googleMapsUrl, 'https://maps.google.com/?q=10.77,106.69');
  });
});
