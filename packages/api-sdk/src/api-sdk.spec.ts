import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ErrorCode,
  HTTP_HEADERS,
  LoyaltyTier,
  Role,
  UserStatus,
  createApiErrorResponse,
  createApiResponse,
  type LoginResponse,
  type RefreshResponse,
  type UserSummaryDto,
} from '@atelier/contracts';
import {
  AtelierApiClient,
  AsyncKeyValueTokenStorageAdapter,
  MemoryTokenStorageAdapter,
  OffOriginRequestError,
  WebBrowserTokenStorageAdapter,
  buildRequestUrl,
  createAtelierClient,
  generateCorrelationId,
  generateW3CTraceparent,
  type AsyncKeyValueStore,
} from './index';

const W3C_TRACEPARENT_RE = /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/;

function makeUser(overrides: Partial<UserSummaryDto> = {}): UserSummaryDto {
  return {
    id: 'user-sdk-1',
    email: 'atelier.vip@tryvibe.vn',
    fullName: 'Nguyễn Minh Khuê',
    status: UserStatus.ACTIVE,
    roles: [Role.CUSTOMER],
    permissions: [],
    permissionVersion: 1,
    mfaEnabled: false,
    supplierId: null,
    loyaltyTier: LoyaltyTier.GOLD,
    createdAt: '2026-12-17T00:00:00.000Z',
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('@atelier/api-sdk', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('generates valid W3C traceparent and correlation headers on every request', async () => {
    const captured: Array<{ url: string; headers: Headers }> = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      captured.push({
        url: String(input),
        headers: new Headers(init?.headers),
      });
      return jsonResponse(createApiResponse({ ok: true }));
    }) as unknown as typeof fetch;

    const client = createAtelierClient({
      baseUrl: 'https://api.tryvibe.vn/',
      platform: 'web',
      tokenStore: new MemoryTokenStorageAdapter(),
      fetchImpl: mockFetch,
      getGuestSessionId: () => 'guest-session-42',
    });

    await client.request('/bff/v1/storefront/bootstrap', { method: 'GET' });
    await client.request('/bff/v1/storefront/products', {
      method: 'GET',
      query: { q: 'áo polo nam', page: 2, limit: 12 },
    });

    expect(captured).toHaveLength(2);
    expect(captured[0]!.url).toBe('https://api.tryvibe.vn/bff/v1/storefront/bootstrap');
    expect(captured[1]!.url).toContain('/bff/v1/storefront/products?');
    expect(captured[1]!.url).toContain('page=2');
    expect(captured[1]!.url).toContain('limit=12');

    for (const call of captured) {
      const traceparent = call.headers.get('traceparent') ?? '';
      const correlationId = call.headers.get(HTTP_HEADERS.CORRELATION_ID) ?? '';
      expect(W3C_TRACEPARENT_RE.test(traceparent)).toBe(true);
      const [, traceId, spanId] = traceparent.split('-');
      expect(traceId).not.toBe('0'.repeat(32));
      expect(spanId).not.toBe('0'.repeat(16));
      expect(correlationId.length).toBeGreaterThan(8);
      expect(call.headers.get(HTTP_HEADERS.CLIENT_PLATFORM)).toBe('web');
      expect(call.headers.get(HTTP_HEADERS.GUEST_SESSION_ID)).toBe('guest-session-42');
    }

    expect(W3C_TRACEPARENT_RE.test(generateW3CTraceparent())).toBe(true);
    expect(generateCorrelationId().length).toBeGreaterThan(8);
  });

  it('enforces Web Cookie + CSRF flow with credentials:include and X-CSRF-Token on state-changing requests', async () => {
    const calls: Array<{ url: string; init?: RequestInit; headers: Headers }> = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({ url, init, headers });

      if (url.endsWith('/bff/v1/auth/login')) {
        const loginPayload: LoginResponse = {
          accessToken: 'web-access-1',
          csrfToken: 'web-csrf-1',
          mfaRequired: false,
          user: makeUser(),
        };
        return jsonResponse(createApiResponse(loginPayload));
      }

      if (url.endsWith('/bff/v1/storefront/outfits')) {
        if (headers.get('authorization') === 'Bearer web-access-1') {
          return jsonResponse(
            createApiErrorResponse(ErrorCode.UNAUTHORIZED, 'Access token expired'),
            401,
          );
        }
        return jsonResponse(
          createApiResponse({
            id: 'outfit-1',
            userId: 'user-sdk-1',
            shareCode: 'SHARE123',
            title: 'Look Mùa Thu',
            slots: [],
            packagingOptionId: null,
            giftNote: null,
            previewUrl: null,
            createdAt: '2026-12-17T00:00:00.000Z',
          }),
        );
      }

      if (url.endsWith('/bff/v1/auth/refresh')) {
        const refreshPayload: RefreshResponse = {
          accessToken: 'web-access-2',
          csrfToken: 'web-csrf-2',
          user: makeUser(),
        };
        return jsonResponse(createApiResponse(refreshPayload));
      }

      if (url.endsWith('/bff/v1/auth/logout')) {
        return jsonResponse(createApiResponse({ loggedOut: true }));
      }

      return jsonResponse(createApiResponse({}));
    }) as unknown as typeof fetch;

    const store = new MemoryTokenStorageAdapter();
    const client = createAtelierClient({
      baseUrl: 'http://localhost:4000',
      platform: 'web',
      tokenStore: store,
      fetchImpl: mockFetch,
    });

    const loginRes = await client.auth.login({
      email: 'atelier.vip@tryvibe.vn',
      password: 'Password123!',
    });
    expect(loginRes.ok).toBe(true);
    expect(store.getTokens()?.accessToken).toBe('web-access-1');
    expect(store.getTokens()?.refreshToken).toBeUndefined();

    // Save outfit triggers 401 -> Web refresh (with credentials:include & X-CSRF-Token) -> retry succeeds
    const saveRes = await client.request<{ shareCode: string }>('/bff/v1/storefront/outfits', {
      method: 'POST',
      body: {
        title: 'Look Mùa Thu',
        slots: [
          {
            slot: 'TOP',
            productId: 'p1',
            variantId: 'v1',
            skuId: 's1',
            qty: 1,
          },
        ],
      },
    });
    expect(saveRes.ok).toBe(true);
    expect(saveRes.data?.shareCode).toBe('SHARE123');

    const refreshCall = calls.find((c) => c.url.endsWith('/bff/v1/auth/refresh'));
    expect(refreshCall).toBeDefined();
    expect(refreshCall?.init?.credentials).toBe('include');
    expect(refreshCall?.headers.get(HTTP_HEADERS.CSRF_TOKEN)).toBe('web-csrf-1');
    expect(refreshCall?.headers.get(HTTP_HEADERS.CLIENT_PLATFORM)).toBe('web');
    expect(refreshCall?.init?.body).toBeUndefined();

    expect(store.getTokens()?.accessToken).toBe('web-access-2');
    expect(store.getTokens()?.csrfToken).toBe('web-csrf-2');

    // Logout sends credentials:include + X-CSRF-Token and clears tokenStore
    const logoutRes = await client.auth.logout();
    expect(logoutRes.ok).toBe(true);
    const logoutCall = calls.find((c) => c.url.endsWith('/bff/v1/auth/logout'));
    expect(logoutCall?.init?.credentials).toBe('include');
    expect(logoutCall?.headers.get(HTTP_HEADERS.CSRF_TOKEN)).toBe('web-csrf-2');
    expect(store.getTokens()).toBeNull();
  });

  it('deduplicates concurrent 401 refreshes (single-flight) and rotates Mobile refreshToken in AsyncKeyValueTokenStorageAdapter', async () => {
    const kvBacking = new Map<string, string>();
    const asyncKv: AsyncKeyValueStore = {
      async get(key: string) {
        return kvBacking.get(key) ?? null;
      },
      async set(key: string, value: string) {
        kvBacking.set(key, value);
      },
      async remove(key: string) {
        kvBacking.delete(key);
      },
    };
    const tokenStore = new AsyncKeyValueTokenStorageAdapter(asyncKv, 'mobile_tokens_test');

    let refreshCallCount = 0;
    const capturedRefreshBodies: unknown[] = [];
    const capturedLogoutBodies: unknown[] = [];

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      expect(headers.get(HTTP_HEADERS.CLIENT_PLATFORM)).toBe('mobile-capacitor');
      expect(init?.credentials).toBeUndefined();

      if (url.endsWith('/bff/v1/auth/login')) {
        return jsonResponse(
          createApiResponse<LoginResponse>({
            accessToken: 'mob-access-v1',
            csrfToken: 'mob-csrf-v1',
            refreshToken: 'mob_refresh_token_v1_0123456789abcdef',
            mfaRequired: false,
            user: makeUser(),
          }),
        );
      }

      if (url.endsWith('/bff/v1/auth/refresh')) {
        refreshCallCount += 1;
        capturedRefreshBodies.push(init?.body ? JSON.parse(String(init.body)) : null);
        // Simulate slight network latency so concurrent callers pile into the same single-flight promise
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
        return jsonResponse(
          createApiResponse<RefreshResponse>({
            accessToken: 'mob-access-v2',
            csrfToken: 'mob-csrf-v2',
            refreshToken: 'mob_refresh_token_v2_fedcba9876543210',
            user: makeUser(),
          }),
        );
      }

      if (url.endsWith('/bff/v1/auth/logout')) {
        capturedLogoutBodies.push(init?.body ? JSON.parse(String(init.body)) : null);
        return jsonResponse(createApiResponse({ loggedOut: true }));
      }

      if (headers.get('authorization') === 'Bearer mob-access-v1') {
        return jsonResponse(
          createApiErrorResponse(ErrorCode.UNAUTHORIZED, 'Expired mobile access token'),
          401,
        );
      }

      if (headers.get('authorization') === 'Bearer mob-access-v2') {
        if (url.endsWith('/bff/v1/auth/me')) {
          return jsonResponse(createApiResponse(makeUser()));
        }
        if (url.endsWith('/bff/v1/storefront/orders/me')) {
          return jsonResponse(createApiResponse([]));
        }
        if (url.endsWith('/bff/v1/storefront/outfits/me')) {
          return jsonResponse(createApiResponse([]));
        }
      }

      return jsonResponse(createApiErrorResponse(ErrorCode.UNAUTHORIZED, 'Unexpected token'), 401);
    }) as unknown as typeof fetch;

    const client = createAtelierClient({
      baseUrl: 'https://api.tryvibe.vn',
      platform: 'mobile-capacitor',
      tokenStore,
      fetchImpl: mockFetch,
    });

    const loginRes = await client.auth.login({
      email: 'atelier.vip@tryvibe.vn',
      password: 'Password123!',
    });
    expect(loginRes.ok).toBe(true);
    expect(await tokenStore.getTokens()).toMatchObject({
      accessToken: 'mob-access-v1',
      refreshToken: 'mob_refresh_token_v1_0123456789abcdef',
      csrfToken: 'mob-csrf-v1',
    });

    // Fire 3 concurrent authenticated calls while accessToken is expired -> MUST issue ONLY 1 refresh!
    const [meRes, ordersRes, outfitsRes] = await Promise.all([
      client.auth.me(),
      client.request('/bff/v1/storefront/orders/me'),
      client.request('/bff/v1/storefront/outfits/me'),
    ]);

    expect(refreshCallCount).toBe(1);
    expect(capturedRefreshBodies).toEqual([
      { refreshToken: 'mob_refresh_token_v1_0123456789abcdef' },
    ]);
    expect(meRes.ok).toBe(true);
    expect(ordersRes.ok).toBe(true);
    expect(outfitsRes.ok).toBe(true);

    // Rotated tokens persisted cleanly in AsyncKeyValueTokenStorageAdapter
    expect(await tokenStore.getTokens()).toMatchObject({
      accessToken: 'mob-access-v2',
      refreshToken: 'mob_refresh_token_v2_fedcba9876543210',
      csrfToken: 'mob-csrf-v2',
    });

    // Mobile logout sends rotated refreshToken in JSON body and removes key from KV store
    const logoutRes = await client.auth.logout();
    expect(logoutRes.ok).toBe(true);
    expect(capturedLogoutBodies).toEqual([
      { refreshToken: 'mob_refresh_token_v2_fedcba9876543210' },
    ]);
    expect(await tokenStore.getTokens()).toBeNull();
    expect(kvBacking.has('mobile_tokens_test')).toBe(false);
  });

  it('clears tokens and triggers onAuthCleared when refresh fails on 401', async () => {
    const onAuthCleared = vi.fn();
    const tokenStore = new MemoryTokenStorageAdapter({
      accessToken: 'expired-mob-access',
      refreshToken: 'revoked_mob_refresh_token_1234567890',
    });

    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/bff/v1/auth/refresh')) {
        return jsonResponse(
          createApiErrorResponse(
            ErrorCode.TOKEN_REUSE_DETECTED,
            'Refresh token reuse detected; session family revoked.',
          ),
          401,
        );
      }
      return jsonResponse(createApiErrorResponse(ErrorCode.UNAUTHORIZED, 'Token expired'), 401);
    }) as unknown as typeof fetch;

    const client = createAtelierClient({
      baseUrl: 'https://api.tryvibe.vn',
      platform: 'mobile-native',
      tokenStore,
      fetchImpl: mockFetch,
      onAuthCleared,
    });

    const res = await client.request('/bff/v1/storefront/orders/ORD-2026-001');
    expect(res.ok).toBe(false);
    expect(res.status).toBe(401);
    expect(tokenStore.getTokens()).toBeNull();
    expect(onAuthCleared).toHaveBeenCalledTimes(1);
  });

  it('handles corrupt JSON in AsyncKeyValueTokenStorageAdapter and SSR safety in WebBrowserTokenStorageAdapter', async () => {
    const kv = new Map<string, string>([['broken_key', '{not-valid-json']]);
    const adapter = new AsyncKeyValueTokenStorageAdapter(
      {
        async get(k) {
          return kv.get(k) ?? null;
        },
        async set(k, v) {
          kv.set(k, v);
        },
        async remove(k) {
          kv.delete(k);
        },
      },
      'broken_key',
    );
    expect(await adapter.getTokens()).toBeNull();

    // WebBrowserTokenStorageAdapter works safely in Node SSR (typeof window === 'undefined')
    const webStore = new WebBrowserTokenStorageAdapter();
    expect(webStore.getTokens()).toBeNull();
    webStore.setTokens({
      accessToken: 'ssr-token',
      csrfToken: 'ssr-csrf',
      refreshToken: 'must_not_persist_on_web_storage',
    });
    const loaded = webStore.getTokens();
    expect(loaded?.accessToken).toBe('ssr-token');
    expect(loaded?.csrfToken).toBe('ssr-csrf');
    expect(loaded?.refreshToken).toBeUndefined();
    webStore.clearTokens();
    expect(webStore.getTokens()).toBeNull();
  });

  it('exports AtelierApiClient alias and OffOriginRequestError on buildRequestUrl violations', () => {
    expect(AtelierApiClient).toBe(createAtelierClient);
    expect(() => buildRequestUrl('https://api.tryvibe.vn', '//evil.example/steal')).toThrow(
      OffOriginRequestError,
    );
  });

  it('rejects cross-origin URLs and protocol-relative //host paths without leaking Bearer JWT or CSRF headers', async () => {
    const mockFetch = vi.fn(async () => jsonResponse(createApiResponse({ ok: true }))) as unknown as typeof fetch;

    const clientWithBase = createAtelierClient({
      baseUrl: 'https://api.tryvibe.vn',
      platform: 'web',
      tokenStore: new MemoryTokenStorageAdapter({
        accessToken: 'secret-jwt-token',
        csrfToken: 'secret-csrf-token',
      }),
      fetchImpl: mockFetch,
    });

    const clientRelativeBase = createAtelierClient({
      baseUrl: '',
      platform: 'web',
      tokenStore: new MemoryTokenStorageAdapter({
        accessToken: 'secret-jwt-token',
        csrfToken: 'secret-csrf-token',
      }),
      fetchImpl: mockFetch,
    });

    const untrustedTargets = [
      'https://evil.example/steal',
      'http://api.tryvibe.vn/downgrade',
      '//evil.example/steal',
      '  //evil.example/steal',
      '/\\evil.example/steal',
      '/%5cevil.example/steal',
      'javascript:alert(1)',
      'https://user:pass@api.tryvibe.vn/bff/v1/auth/me',
    ];

    for (const target of untrustedTargets) {
      const resA = await clientWithBase.request(target, { method: 'POST', body: { ping: 1 } });
      expect(resA.ok).toBe(false);
      expect(resA.status).toBe(403);
      expect(resA.error?.code).toBe(ErrorCode.FORBIDDEN);

      const resB = await clientRelativeBase.request(target, { method: 'POST', body: { ping: 1 } });
      expect(resB.ok).toBe(false);
      expect(resB.status).toBe(403);
      expect(resB.error?.code).toBe(ErrorCode.FORBIDDEN);
    }

    // Zero network requests were ever dispatched to untrusted targets
    expect(mockFetch).not.toHaveBeenCalled();

    // Same-origin explicit URL matching baseUrl continues to work
    const okRes = await clientWithBase.request('https://api.tryvibe.vn/bff/v1/auth/me');
    expect(okRes.ok).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('refreshes once and updates user.roles on 403 PERMISSION_REVOKED, but never refreshes on ordinary 403 FORBIDDEN', async () => {
    let refreshCount = 0;
    const store = new MemoryTokenStorageAdapter({
      accessToken: 'stale-perm-token',
      csrfToken: 'csrf-v1',
      user: makeUser({ roles: [Role.CUSTOMER], permissionVersion: 1 }),
    });

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);

      if (url.endsWith('/bff/v1/auth/refresh')) {
        refreshCount += 1;
        return jsonResponse(
          createApiResponse<RefreshResponse>({
            accessToken: 'fresh-perm-token',
            csrfToken: 'csrf-v2',
            mfaRequired: false,
            user: makeUser({
              roles: [Role.CUSTOMER, Role.ORDER_STAFF],
              permissionVersion: 2,
            }),
          }),
        );
      }

      if (url.endsWith('/bff/v1/storefront/orders/me')) {
        if (headers.get('authorization') === 'Bearer stale-perm-token') {
          return jsonResponse(
            createApiErrorResponse(
              ErrorCode.PERMISSION_REVOKED,
              'Phiên phân quyền đã thay đổi, vui lòng làm mới.',
            ),
            403,
          );
        }
        return jsonResponse(createApiResponse([{ id: 'ORD-01' }]));
      }

      if (url.endsWith('/bff/v1/admin/restricted')) {
        return jsonResponse(
          createApiErrorResponse(ErrorCode.FORBIDDEN, 'Không đủ quyền truy cập.'),
          403,
        );
      }

      return jsonResponse(createApiResponse({}));
    }) as unknown as typeof fetch;

    const client = createAtelierClient({
      baseUrl: 'http://localhost:4000',
      platform: 'web',
      tokenStore: store,
      fetchImpl: mockFetch,
    });

    const ordersRes = await client.request<Array<{ id: string }>>('/bff/v1/storefront/orders/me');
    expect(ordersRes.ok).toBe(true);
    expect(ordersRes.data).toEqual([{ id: 'ORD-01' }]);
    expect(refreshCount).toBe(1);
    expect(store.getTokens()?.accessToken).toBe('fresh-perm-token');
    expect(store.getTokens()?.user?.roles).toEqual([Role.CUSTOMER, Role.ORDER_STAFF]);
    expect(store.getTokens()?.user?.permissionVersion).toBe(2);

    // Ordinary 403 FORBIDDEN must NOT trigger refresh or clear active tokens
    const forbiddenRes = await client.request('/bff/v1/admin/restricted');
    expect(forbiddenRes.ok).toBe(false);
    expect(forbiddenRes.status).toBe(403);
    expect(forbiddenRes.error?.code).toBe(ErrorCode.FORBIDDEN);
    expect(refreshCount).toBe(1);
    expect(store.getTokens()?.accessToken).toBe('fresh-perm-token');
  });

  it('clears tokens and calls onAuthCleared when 403 PERMISSION_REVOKED refresh fails due to LOCKED account', async () => {
    const onAuthCleared = vi.fn();
    let refreshCount = 0;
    const store = new MemoryTokenStorageAdapter({
      accessToken: 'stale-token-locked',
      csrfToken: 'csrf-locked',
      user: makeUser({ roles: [Role.ORDER_STAFF], permissionVersion: 1 }),
    });

    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/bff/v1/auth/refresh')) {
        refreshCount += 1;
        return jsonResponse(
          createApiErrorResponse(ErrorCode.FORBIDDEN, 'Tài khoản đã bị khóa.'),
          403,
        );
      }
      return jsonResponse(
        createApiErrorResponse(ErrorCode.PERMISSION_REVOKED, 'Quyền đã bị thu hồi.'),
        403,
      );
    }) as unknown as typeof fetch;

    const client = createAtelierClient({
      baseUrl: 'http://localhost:4000',
      platform: 'web',
      tokenStore: store,
      fetchImpl: mockFetch,
      onAuthCleared,
    });

    const res = await client.request('/bff/v1/storefront/orders/me');
    expect(res.ok).toBe(false);
    expect(res.status).toBe(403);
    expect(refreshCount).toBe(1);
    expect(store.getTokens()).toBeNull();
    expect(onAuthCleared).toHaveBeenCalledTimes(1);
  });
});
