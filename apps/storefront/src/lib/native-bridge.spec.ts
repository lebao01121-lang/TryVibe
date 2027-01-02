import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { HTTP_HEADERS } from '@atelier/contracts';
import manifest from '../app/manifest';
import {
  apiFetch,
  clearStoredSession,
  generateW3CTraceparent,
  getClientPlatform,
  getStoredSession,
  setStoredSession,
} from './api-client';
import { isAuthGateWhitelistedPath } from './auth-gate';
import {
  ALLOWED_STOREFRONT_ROUTE_ROOTS,
  captureAtelierPhotoNative,
  getRuntimePlatform,
  isNativeCapacitorApp,
  parseTryVibeDeepLink,
  registerNativeDeepLinkListener,
  shareAtelierLink,
  triggerAtelierHaptic,
  type CapacitorRuntimeGlobal,
} from './native-bridge';

type MockWindow = {
  Capacitor?: CapacitorRuntimeGlobal;
  location?: { origin?: string };
  navigator?: Partial<Navigator>;
  localStorage?: Storage;
  sessionStorage?: Storage;
};

const globalHost = globalThis as { window?: unknown };
const originalWindow = globalHost.window;
const originalFetch = globalThis.fetch;

function setMockWindow(win: MockWindow | undefined): void {
  if (win === undefined) {
    delete globalHost.window;
    return;
  }
  globalHost.window = win;
}

afterEach(() => {
  clearStoredSession();
  globalThis.fetch = originalFetch;
  if (originalWindow === undefined) {
    delete globalHost.window;
  } else {
    globalHost.window = originalWindow;
  }
});

describe('parseTryVibeDeepLink — Routing & Security Invariants', () => {
  it('parses valid tryvibe:// custom scheme links into safe relative storefront routes', () => {
    assert.equal(
      parseTryVibeDeepLink('tryvibe://phoi-do?share=ABC'),
      '/phoi-do?share=ABC',
    );
    assert.equal(
      parseTryVibeDeepLink('tryvibe://san-pham/ao-blazer-linen-dang-suong'),
      '/san-pham/ao-blazer-linen-dang-suong',
    );
    assert.equal(
      parseTryVibeDeepLink('tryvibe://don-hang/ORD-1'),
      '/don-hang/ORD-1',
    );
    assert.equal(
      parseTryVibeDeepLink('tryvibe://don-hang'),
      '/tai-khoan?tab=orders',
    );
    assert.equal(parseTryVibeDeepLink('tryvibe://thu-do-ai'), '/thu-do-ai');
    assert.equal(
      parseTryVibeDeepLink('tryvibe://dang-nhap?oauthTicket=tok_12345'),
      '/dang-nhap?oauthTicket=tok_12345',
    );
    assert.equal(
      parseTryVibeDeepLink('tryvibe://dat-lai-mat-khau?email=khach@tryvibe.vn'),
      '/dat-lai-mat-khau?email=khach@tryvibe.vn',
    );
    assert.equal(
      parseTryVibeDeepLink('tryvibe://tai-khoan?tab=orders'),
      '/tai-khoan?tab=orders',
    );
    assert.equal(
      parseTryVibeDeepLink('tryvibe://PHOI-DO/?share=XYZ#look'),
      '/phoi-do?share=XYZ#look',
    );
  });

  it('parses trusted localhost and Capacitor origins into safe relative routes', () => {
    assert.equal(
      parseTryVibeDeepLink('https://localhost/phoi-do?share=ABC'),
      '/phoi-do?share=ABC',
    );
    assert.equal(
      parseTryVibeDeepLink('http://localhost:3000/san-pham/dam-lua-satin'),
      '/san-pham/dam-lua-satin',
    );
    assert.equal(
      parseTryVibeDeepLink('capacitor://localhost/don-hang/ORD-99'),
      '/don-hang/ORD-99',
    );
    assert.equal(
      parseTryVibeDeepLink('https://tryvibe.vn/don-hang'),
      '/tai-khoan?tab=orders',
    );
    assert.equal(
      parseTryVibeDeepLink('https://tryvibe.vn/don-hang/'),
      '/tai-khoan?tab=orders',
    );
    assert.equal(
      parseTryVibeDeepLink('https://tryvibe.vn/tai-khoan?tab=orders'),
      '/tai-khoan?tab=orders',
    );
    assert.equal(parseTryVibeDeepLink('https://localhost/'), '/');
    assert.equal(
      parseTryVibeDeepLink('https://tryvibe.vn/thu-do-ai'),
      '/thu-do-ai',
    );
  });

  it('strictly rejects dead routes (/auth/callback, /oauth), unsafe schemes, protocol-relative URLs, external origins, and traversal payloads', () => {
    const blockedUrls = [
      '',
      '   ',
      'javascript:alert(1)',
      'JAVASCRIPT:alert(document.cookie)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      '//evil.com/phoi-do',
      '///evil.com',
      'https://evil.com/phoi-do?share=ABC',
      'http://attacker.example/don-hang/ORD-1',
      'https://localhost.evil.com/phoi-do',
      'tryvibe://evil.com/steal',
      'tryvibe://user:pass@phoi-do',
      'tryvibe://phoi-do:8080/inject',
      'tryvibe://phoi-do/../../etc/passwd',
      'https://localhost/phoi-do/%2e%2e/secret',
      'https://localhost/phoi-do\\..\\secret',
      'tryvibe://auth/callback?ticket=tok_12345',
      'https://tryvibe.vn/auth/callback?ticket=tok_12345',
      'tryvibe://auth/not-callback',
      'tryvibe://oauth/google',
      'https://tryvibe.vn/oauth/callback',
      'tryvibe://phoi-do\r\nSet-Cookie:x=1',
      '/phoi-do',
    ];

    for (const raw of blockedUrls) {
      assert.equal(
        parseTryVibeDeepLink(raw),
        null,
        `Expected unsafe or dead deep link to be rejected: ${JSON.stringify(raw)}`,
      );
    }
    assert.equal(ALLOWED_STOREFRONT_ROUTE_ROOTS.has('auth'), false);
  });

  it('validates all PWA manifest shortcuts, auth-gate route whitelist, and Android Digital Asset Links (.well-known/assetlinks.json)', () => {
    const pwaManifest = manifest();
    const shortcuts = pwaManifest.shortcuts ?? [];
    assert.ok(shortcuts.length >= 3, 'Expected at least 3 PWA manifest shortcuts');

    const ordersShortcut = shortcuts.find((s) => s.name === 'Đơn Hàng Của Tôi');
    assert.ok(ordersShortcut, 'Expected "Đơn Hàng Của Tôi" shortcut in manifest');
    assert.equal(ordersShortcut.url, '/tai-khoan?tab=orders');
    assert.equal(
      shortcuts.some((s) => s.url === '/don-hang'),
      false,
      'Manifest shortcuts must never link to legacy /don-hang 404 route',
    );

    for (const shortcut of shortcuts) {
      assert.equal(
        parseTryVibeDeepLink(`https://tryvibe.vn${shortcut.url}`),
        shortcut.url,
        `HTTPS App Link for manifest shortcut ${shortcut.url} must resolve cleanly`,
      );
      assert.equal(
        parseTryVibeDeepLink(`tryvibe://${shortcut.url.replace(/^\/+/, '')}`),
        shortcut.url,
        `Custom scheme deep link for manifest shortcut ${shortcut.url} must resolve cleanly`,
      );
    }

    // Auth-gate whitelist audit: real routes + /.well-known/* + /api/auth/* allowed; dead /auth/callback & /oauth removed
    assert.equal(isAuthGateWhitelistedPath('/dang-nhap'), true);
    assert.equal(isAuthGateWhitelistedPath('/quen-mat-khau'), true);
    assert.equal(isAuthGateWhitelistedPath('/dat-lai-mat-khau'), true);
    assert.equal(isAuthGateWhitelistedPath('/api/auth/session'), true);
    assert.equal(isAuthGateWhitelistedPath('/.well-known/assetlinks.json'), true);
    assert.equal(isAuthGateWhitelistedPath('/manifest.webmanifest'), true);
    assert.equal(isAuthGateWhitelistedPath('/offline'), true);
    assert.equal(isAuthGateWhitelistedPath('/auth/callback'), false);
    assert.equal(isAuthGateWhitelistedPath('/oauth'), false);
    assert.equal(isAuthGateWhitelistedPath('/oauth/google'), false);

    // Android App Links assetlinks.json validation
    const assetLinksPath = path.resolve(
      __dirname,
      '../../public/.well-known/assetlinks.json',
    );
    assert.equal(fs.existsSync(assetLinksPath), true);
    const parsedAssetLinks = JSON.parse(
      fs.readFileSync(assetLinksPath, 'utf8'),
    ) as Array<{
      relation?: string[];
      target?: {
        namespace?: string;
        package_name?: string;
        sha256_cert_fingerprints?: string[];
      };
    }>;
    assert.ok(Array.isArray(parsedAssetLinks) && parsedAssetLinks.length > 0);
    assert.ok(
      parsedAssetLinks[0]?.relation?.includes(
        'delegate_permission/common.handle_all_urls',
      ),
    );
    assert.equal(parsedAssetLinks[0]?.target?.namespace, 'android_app');
    assert.equal(
      parsedAssetLinks[0]?.target?.package_name,
      'vn.tryvibe.atelier',
    );
    assert.ok(
      Array.isArray(parsedAssetLinks[0]?.target?.sha256_cert_fingerprints) &&
        parsedAssetLinks[0]!.target!.sha256_cert_fingerprints!.length > 0,
    );
  });
});

describe('Platform Detection (Web vs Capacitor iOS / Android)', () => {
  it('returns web safely in SSR and standard browser environments', () => {
    setMockWindow(undefined);
    assert.equal(isNativeCapacitorApp(), false);
    assert.equal(getRuntimePlatform(), 'web');

    setMockWindow({});
    assert.equal(isNativeCapacitorApp(), false);
    assert.equal(getRuntimePlatform(), 'web');

    setMockWindow({
      Capacitor: {
        isNativePlatform: () => false,
        getPlatform: () => 'web',
      },
    });
    assert.equal(isNativeCapacitorApp(), false);
    assert.equal(getRuntimePlatform(), 'web');
  });

  it('detects native iOS and Android Capacitor runtimes cleanly', () => {
    setMockWindow({
      Capacitor: {
        isNativePlatform: () => true,
        getPlatform: () => 'ios',
      },
    });
    assert.equal(isNativeCapacitorApp(), true);
    assert.equal(getRuntimePlatform(), 'ios');

    setMockWindow({
      Capacitor: {
        isNativePlatform: () => true,
        getPlatform: () => 'android',
      },
    });
    assert.equal(isNativeCapacitorApp(), true);
    assert.equal(getRuntimePlatform(), 'android');
  });
});

describe('Haptics, Share, Camera & Deep Link Listener Fallbacks', () => {
  it('uses Capacitor Haptics on native and falls back to navigator.vibrate on web', async () => {
    const nativeCalls: string[] = [];
    setMockWindow({
      Capacitor: {
        isNativePlatform: () => true,
        getPlatform: () => 'ios',
        Plugins: {
          Haptics: {
            impact: async ({ style }) => {
              nativeCalls.push(`impact:${style}`);
            },
            selectionChanged: async () => {
              nativeCalls.push('selection');
            },
          },
        },
      },
    });

    await triggerAtelierHaptic('light');
    await triggerAtelierHaptic('medium');
    await triggerAtelierHaptic('selection');
    assert.deepEqual(nativeCalls, ['impact:LIGHT', 'impact:MEDIUM', 'selection']);

    const vibrations: number[] = [];
    setMockWindow({
      navigator: {
        vibrate: ((pattern: VibratePattern) => {
          if (typeof pattern === 'number') {
            vibrations.push(pattern);
          }
          return true;
        }) as Navigator['vibrate'],
      },
    });

    await triggerAtelierHaptic('light');
    await triggerAtelierHaptic('medium');
    await triggerAtelierHaptic('selection');
    assert.deepEqual(vibrations, [10, 18, 6]);
  });

  it('routes shareAtelierLink through native -> web-share -> clipboard -> unsupported gracefully', async () => {
    const payload = {
      title: 'Bản phối TryVibe',
      text: 'Xem bản phối Quiet Luxury trên TryVibe Studio',
      url: 'https://tryvibe.vn/phoi-do?share=TV01',
    };

    // 1. Native Capacitor Share
    let nativeSharedUrl = '';
    setMockWindow({
      Capacitor: {
        isNativePlatform: () => true,
        getPlatform: () => 'android',
        Plugins: {
          Share: {
            share: async (opts) => {
              nativeSharedUrl = opts.url ?? '';
            },
          },
        },
      },
    });
    assert.equal(await shareAtelierLink(payload), 'native');
    assert.equal(nativeSharedUrl, payload.url);

    // 2. Web Share API
    let webSharedTitle = '';
    setMockWindow({
      navigator: {
        share: async (data) => {
          webSharedTitle = data?.title ?? '';
        },
      },
    });
    assert.equal(await shareAtelierLink(payload), 'web-share');
    assert.equal(webSharedTitle, payload.title);

    // 3. Clipboard fallback
    let copied = '';
    setMockWindow({
      navigator: {
        clipboard: {
          writeText: async (text: string) => {
            copied = text;
          },
        } as Clipboard,
      },
    });
    assert.equal(await shareAtelierLink(payload), 'clipboard');
    assert.equal(copied, payload.url);

    // 4. Unsupported environment
    setMockWindow({ navigator: {} });
    assert.equal(await shareAtelierLink(payload), 'unsupported');
  });

  it('returns null from captureAtelierPhotoNative on web and returns photo payload on native', async () => {
    setMockWindow({});
    assert.equal(await captureAtelierPhotoNative(), null);

    setMockWindow({
      Capacitor: {
        isNativePlatform: () => true,
        getPlatform: () => 'ios',
        Plugins: {
          Camera: {
            getPhoto: async () => ({
              dataUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
              format: 'jpeg',
            }),
          },
        },
      },
    });

    const photo = await captureAtelierPhotoNative();
    assert.deepEqual(photo, {
      dataUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
      format: 'jpeg',
    });
  });

  it('dispatches only validated deep links in registerNativeDeepLinkListener and removes listener on cleanup', async () => {
    const listenerBox: {
      emit?: (event: { url?: string }) => void;
    } = {};
    let removed = false;

    setMockWindow({
      Capacitor: {
        isNativePlatform: () => true,
        getPlatform: () => 'android',
        Plugins: {
          App: {
            getLaunchUrl: async () => ({ url: 'tryvibe://don-hang/ORD-77' }),
            addListener: async (_name, cb) => {
              listenerBox.emit = cb;
              return {
                remove: () => {
                  removed = true;
                },
              };
            },
          },
        },
      },
    });

    const received: string[] = [];
    const unsubscribe = registerNativeDeepLinkListener((path) => {
      received.push(path);
    });

    // Wait one microtask tick for launch URL + async addListener promise
    await Promise.resolve();
    await Promise.resolve();

    listenerBox.emit?.({ url: 'tryvibe://phoi-do?share=LOOK9' });
    listenerBox.emit?.({ url: 'javascript:alert(1)' });
    listenerBox.emit?.({ url: 'https://evil.com/phoi-do' });

    assert.deepEqual(received, ['/don-hang/ORD-77', '/phoi-do?share=LOOK9']);

    unsubscribe();
    assert.equal(removed, true);

    // Subsequent events after dispose are ignored
    listenerBox.emit?.({ url: 'tryvibe://thu-do-ai' });
    assert.deepEqual(received, ['/don-hang/ORD-77', '/phoi-do?share=LOOK9']);
  });
});

describe('Storefront api-client <-> @atelier/api-sdk Multi-Platform Integration', () => {
  it('sends x-client-platform: web on browser and mobile-capacitor on Capacitor with W3C traceparent', async () => {
    const traceparent = generateW3CTraceparent();
    assert.match(traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);

    const captured: Array<{
      url: string;
      platform: string | null;
      traceparent: string | null;
      contentType: string | null;
      credentials: RequestCredentials | undefined;
    }> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      captured.push({
        url: String(input),
        platform: headers.get(HTTP_HEADERS.CLIENT_PLATFORM),
        traceparent: headers.get('traceparent'),
        contentType: headers.get('content-type'),
        credentials: init?.credentials,
      });
      return new Response(JSON.stringify({ success: true, data: { ok: true } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    // 1. Standard Web browser
    setMockWindow({});
    assert.equal(getClientPlatform(), 'web');
    const webRes = await apiFetch<{ ok: boolean }>('/bff/v1/storefront/bootstrap', {
      method: 'POST',
      body: JSON.stringify({ ping: true }),
    });
    assert.equal(webRes.ok, true);
    assert.equal(captured[0]?.platform, 'web');
    assert.equal(captured[0]?.credentials, 'include');
    assert.equal(captured[0]?.contentType, 'application/json');
    assert.match(
      captured[0]?.traceparent ?? '',
      /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/,
    );

    // 2. Native Capacitor runtime
    setMockWindow({
      Capacitor: {
        isNativePlatform: () => true,
        getPlatform: () => 'android',
      },
    });
    assert.equal(getClientPlatform(), 'mobile-capacitor');
    const nativeRes = await apiFetch<{ ok: boolean }>('/bff/v1/storefront/cart');
    assert.equal(nativeRes.ok, true);
    assert.equal(captured[1]?.platform, 'mobile-capacitor');
    assert.equal(captured[1]?.credentials, undefined);
  });

  it('retains mobile refreshToken from login and rotates via @atelier/api-sdk on 401 in Capacitor', async () => {
    setMockWindow({
      Capacitor: {
        isNativePlatform: () => true,
        getPlatform: () => 'ios',
      },
    });

    let refreshCallBody: Record<string, unknown> | null = null;
    let meAttempts = 0;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/bff/v1/auth/login')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              accessToken: 'expired-mobile-access',
              csrfToken: 'csrf-mobile-1',
              refreshToken: 'mobile-refresh-secret-token-001',
              user: null,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.endsWith('/bff/v1/auth/refresh')) {
        refreshCallBody = JSON.parse(String(init?.body ?? '{}')) as Record<
          string,
          unknown
        >;
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              accessToken: 'rotated-mobile-access-002',
              csrfToken: 'csrf-mobile-2',
              refreshToken: 'mobile-refresh-secret-token-002',
              user: null,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.endsWith('/bff/v1/auth/me')) {
        meAttempts += 1;
        const authHeader = new Headers(init?.headers).get(
          HTTP_HEADERS.AUTHORIZATION,
        );
        if (authHeader === 'Bearer rotated-mobile-access-002') {
          return new Response(
            JSON.stringify({ success: true, data: { id: 'cust-1' } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            success: false,
            error: { code: 'UNAUTHORIZED', message: 'Expired' },
          }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        );
      }

      return new Response(JSON.stringify({ success: false }), { status: 404 });
    }) as typeof fetch;

    const loginRes = await apiFetch<{
      accessToken: string;
      csrfToken: string;
      refreshToken?: string;
      user: null;
    }>('/bff/v1/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'demo@tryvibe.vn', password: 'secret' }),
    });
    assert.equal(loginRes.ok, true);

    // Existing Storefront pages pass { accessToken, csrfToken, user } without refreshToken
    setStoredSession({
      accessToken: loginRes.data!.accessToken,
      csrfToken: loginRes.data!.csrfToken,
      user: null,
    });
    assert.equal(
      getStoredSession()?.refreshToken,
      'mobile-refresh-secret-token-001',
    );

    const meRes = await apiFetch<{ id: string }>('/bff/v1/auth/me');
    assert.equal(meRes.ok, true);
    assert.equal(meRes.data?.id, 'cust-1');
    assert.equal(meAttempts, 2);
    assert.deepEqual(refreshCallBody, {
      refreshToken: 'mobile-refresh-secret-token-001',
    });
    assert.equal(getStoredSession()?.accessToken, 'rotated-mobile-access-002');
    assert.equal(
      getStoredSession()?.refreshToken,
      'mobile-refresh-secret-token-002',
    );
  });

  it('rewrites nested :9000 and :4003 media URLs in apiFetch responses to /storage/... while preserving auth tokens intact', async () => {
    setMockWindow({
      location: { origin: 'https://tunnel-demo.devtunnels.ms' },
    });

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          success: true,
          data: {
            accessToken: 'jwt.access.token.untouched',
            refreshToken: 'opaque-refresh-token-untouched',
            csrfToken: 'csrf-token-untouched',
            cart: {
              id: 'cart-tunnel-01',
              items: [
                {
                  id: 'ci-1',
                  imageUrl:
                    'http://127.0.0.1:9000/atelier-public/products/ao-khoac-gio-1.webp',
                },
                {
                  id: 'ci-2',
                  imageUrl:
                    'http://localhost:9000/atelier-garments/flat/quan-kaki-flat.webp',
                },
                {
                  id: 'ci-3',
                  imageUrl:
                    'http://atelier-minio:9000/atelier-assets/studio-alpha/giay-da.webp',
                },
                {
                  id: 'ci-4',
                  imageUrl:
                    'http://127.0.0.1:4003/v1/media/public/atelier-public/products/balo-da-1.webp',
                },
              ],
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as typeof fetch;

    const res = await apiFetch<{
      accessToken: string;
      refreshToken: string;
      csrfToken: string;
      cart: { items: Array<{ id: string; imageUrl: string }> };
    }>('/bff/v1/storefront/cart');

    assert.equal(res.ok, true);
    assert.equal(res.status, 200);
    assert.equal(res.data?.accessToken, 'jwt.access.token.untouched');
    assert.equal(res.data?.refreshToken, 'opaque-refresh-token-untouched');
    assert.equal(res.data?.csrfToken, 'csrf-token-untouched');
    assert.deepEqual(
      res.data?.cart.items.map((item) => item.imageUrl),
      [
        '/storage/atelier-public/products/ao-khoac-gio-1.webp',
        '/storage/atelier-garments/flat/quan-kaki-flat.webp',
        '/storage/atelier-assets/studio-alpha/giay-da.webp',
        '/storage/atelier-public/products/balo-da-1.webp',
      ],
    );
  });
});
