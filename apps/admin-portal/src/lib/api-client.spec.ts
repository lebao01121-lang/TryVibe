import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  LoyaltyTier,
  Permission,
  Role,
  UserStatus,
  type UserSummaryDto,
} from '@atelier/contracts';
import {
  adminFetch,
  adminFetchBlob,
  adminFetchText,
  clearAdminSession,
  getAdminSession,
  isJwtExpiringSoon,
  setAdminSession,
  subscribeAdminSession,
  type AdminSessionChangeReason,
  type AdminStoredSession,
} from './api-client';

function buildUnsignedTestJwt(expOffsetSeconds: number): string {
  const header = Buffer.from(
    JSON.stringify({ alg: 'RS256', typ: 'JWT' }),
    'utf8',
  ).toString('base64url');
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(
    JSON.stringify({
      sub: 'user-admin-1',
      exp: nowSec + expOffsetSeconds,
      iat: nowSec - 60,
    }),
    'utf8',
  ).toString('base64url');
  return `${header}.${payload}.test_signature`;
}

function makeUser(overrides: Partial<UserSummaryDto> = {}): UserSummaryDto {
  return {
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
    ...overrides,
  };
}

function makeSession(
  overrides: Partial<AdminStoredSession> = {},
): AdminStoredSession {
  return {
    accessToken: buildUnsignedTestJwt(600),
    csrfToken: 'csrf-admin-token-1',
    mfaRequired: false,
    mfaVerified: true,
    user: makeUser(),
    ...overrides,
  };
}

function jsonResponse(
  body: unknown,
  status = 200,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

class MemoryStorage implements Storage {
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
    this.map.set(key, value);
  }
}

describe('admin-portal api-client Bearer auth & silent refresh hardening', () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  let storage: MemoryStorage;

  beforeEach(() => {
    storage = new MemoryStorage();
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        location: { hostname: 'localhost' },
        sessionStorage: storage,
      },
    });
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: {
        cookie: 'atelier_csrf_token=csrf-cookie-1',
      },
    });
    clearAdminSession('logout');
  });

  afterEach(() => {
    clearAdminSession('logout');
    globalThis.fetch = originalFetch;
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: originalWindow,
    });
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: originalDocument,
    });
  });

  it('attaches Authorization Bearer token on CRM endpoints when session is valid', async () => {
    const validToken = buildUnsignedTestJwt(600);
    setAdminSession(makeSession({ accessToken: validToken }));

    const observedAuthHeaders: Array<string | null> = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      observedAuthHeaders.push(headers.get('Authorization'));
      return jsonResponse({
        success: true,
        data: { items: [], pagination: { page: 1, limit: 15, total: 0, totalPages: 1 } },
        error: null,
      });
    }) as typeof fetch;

    const res = await adminFetch('/api/v1/admin/customers?page=1&limit=15');
    assert.equal(res.ok, true);
    assert.equal(res.status, 200);
    assert.deepEqual(observedAuthHeaders, [`Bearer ${validToken}`]);
  });

  it('rejects empty/whitespace accessToken in sessionStorage and cleans up corrupt entry', () => {
    storage.setItem(
      'atelier_admin_session_v1',
      JSON.stringify({
        accessToken: '   ',
        csrfToken: 'csrf-1',
        mfaRequired: false,
        mfaVerified: true,
        user: makeUser(),
      }),
    );

    assert.equal(getAdminSession(), null);
    assert.equal(storage.getItem('atelier_admin_session_v1'), null);
  });

  it('reconstructs Admin session via pre-flight silent refresh even when memorySession was cleared (prevents Missing Bearer token)', async () => {
    const refreshedToken = buildUnsignedTestJwt(900);
    const events: Array<{ hasSession: boolean; reason: AdminSessionChangeReason }> = [];
    const unsubscribe = subscribeAdminSession((sess, reason) => {
      events.push({ hasSession: sess !== null, reason });
    });

    const calls: Array<{ url: string; auth: string | null }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({ url, auth: headers.get('Authorization') });

      if (url.endsWith('/api/v1/auth/refresh')) {
        return jsonResponse({
          success: true,
          data: {
            accessToken: refreshedToken,
            csrfToken: 'csrf-rotated-2',
            user: makeUser(),
          },
          error: null,
        });
      }

      if (headers.get('Authorization') !== `Bearer ${refreshedToken}`) {
        return jsonResponse(
          {
            success: false,
            data: null,
            error: {
              code: 'UNAUTHORIZED',
              message: 'Missing or malformed Authorization Bearer token.',
            },
          },
          401,
        );
      }

      return jsonResponse({
        success: true,
        data: { items: [{ id: 'cust-1' }], total: 1 },
        error: null,
      });
    }) as typeof fetch;

    try {
      assert.equal(getAdminSession(), null);
      const res = await adminFetch('/api/v1/admin/customers?page=1&limit=15');
      assert.equal(res.ok, true);
      assert.equal(calls.length, 2);
      assert.ok(calls[0]!.url.endsWith('/api/v1/auth/refresh'));
      assert.ok(calls[1]!.url.includes('/api/v1/admin/customers'));
      assert.equal(calls[1]!.auth, `Bearer ${refreshedToken}`);
      assert.equal(getAdminSession()?.accessToken, refreshedToken);
      assert.deepEqual(events, [{ hasSession: true, reason: 'refreshed' }]);
    } finally {
      unsubscribe();
    }
  });

  it('never fires a headerless request to BFF when both session and refresh fail, and notifies workspace of session expiry', async () => {
    const events: Array<{ hasSession: boolean; reason: AdminSessionChangeReason }> = [];
    const unsubscribe = subscribeAdminSession((sess, reason) => {
      events.push({ hasSession: sess !== null, reason });
    });

    const requestedUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      return jsonResponse(
        {
          success: false,
          data: null,
          error: { code: 'CSRF_INVALID', message: 'Missing required atelier_csrf_token cookie.' },
        },
        403,
      );
    }) as typeof fetch;

    try {
      const res = await adminFetch('/api/v1/admin/customers?page=1&limit=15');
      assert.equal(res.ok, false);
      assert.equal(res.status, 401);
      assert.equal(res.error?.code, 'UNAUTHORIZED');
      assert.ok(
        !String(res.error?.message).includes('Missing or malformed Authorization Bearer token'),
        'Should return a clear localized session-expired message instead of raw missing-header error',
      );
      // Only attempted /api/v1/auth/refresh — never sent headerless /api/v1/admin/customers!
      assert.equal(requestedUrls.length, 1);
      assert.ok(requestedUrls[0]!.endsWith('/api/v1/auth/refresh'));
      assert.ok(events.some((ev) => !ev.hasSession && ev.reason === 'expired'));
    } finally {
      unsubscribe();
    }
  });

  it('proactively refreshes an expired JWT before calling CRM endpoint', async () => {
    const expiredToken = buildUnsignedTestJwt(-30);
    const freshToken = buildUnsignedTestJwt(900);
    assert.equal(isJwtExpiringSoon(expiredToken), true);
    assert.equal(isJwtExpiringSoon(freshToken), false);

    setAdminSession(makeSession({ accessToken: expiredToken }));

    const calls: Array<{ url: string; auth: string | null }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({ url, auth: headers.get('Authorization') });

      if (url.endsWith('/api/v1/auth/refresh')) {
        return jsonResponse({
          success: true,
          data: {
            accessToken: freshToken,
            csrfToken: 'csrf-rotated-3',
            user: makeUser(),
          },
          error: null,
        });
      }

      return jsonResponse({ success: true, data: { items: [] }, error: null });
    }) as typeof fetch;

    const res = await adminFetch('/api/v1/admin/crm/rfm-segments');
    assert.equal(res.ok, true);
    assert.equal(calls.length, 2);
    assert.ok(calls[0]!.url.endsWith('/api/v1/auth/refresh'));
    assert.equal(calls[1]!.auth, `Bearer ${freshToken}`);
  });

  it('deduplicates concurrent 401 refresh across parallel CRM requests (loadCustomers + loadRfmSegments) without double-rotating', async () => {
    const staleToken = buildUnsignedTestJwt(300); // looks unexpired locally, but revoked/rejected server-side
    const rotatedToken = buildUnsignedTestJwt(900);
    setAdminSession(makeSession({ accessToken: staleToken }));

    let refreshCount = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);

      if (url.endsWith('/api/v1/auth/refresh')) {
        refreshCount += 1;
        await new Promise((r) => setTimeout(r, 15));
        return jsonResponse({
          success: true,
          data: {
            accessToken: rotatedToken,
            csrfToken: 'csrf-rotated-4',
            user: makeUser(),
          },
          error: null,
        });
      }

      // Simulate staggered arrival of the second parallel 401
      if (url.includes('/crm/rfm-segments') && headers.get('Authorization') === `Bearer ${staleToken}`) {
        await new Promise((r) => setTimeout(r, 40));
      }

      if (headers.get('Authorization') !== `Bearer ${rotatedToken}`) {
        return jsonResponse(
          {
            success: false,
            data: null,
            error: { code: 'UNAUTHORIZED', message: 'Access token has expired.' },
          },
          401,
        );
      }

      return jsonResponse({ success: true, data: { ok: true }, error: null });
    }) as typeof fetch;

    const [customersRes, rfmRes] = await Promise.all([
      adminFetch('/api/v1/admin/customers?page=1&limit=15'),
      adminFetch('/api/v1/admin/crm/rfm-segments'),
    ]);

    assert.equal(customersRes.ok, true);
    assert.equal(rfmRes.ok, true);
    assert.equal(refreshCount, 1, 'Parallel 401s must trigger at most 1 refresh rotation');
  });

  it('rejects cross-portal Customer refresh payload (shared localhost cookie collision) and expires admin session cleanly', async () => {
    const expiredAdminToken = buildUnsignedTestJwt(-60);
    setAdminSession(makeSession({ accessToken: expiredAdminToken }));

    const events: Array<{ hasSession: boolean; reason: AdminSessionChangeReason }> = [];
    const unsubscribe = subscribeAdminSession((sess, reason) => {
      events.push({ hasSession: sess !== null, reason });
    });

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/v1/auth/refresh')) {
        return jsonResponse({
          success: true,
          data: {
            accessToken: buildUnsignedTestJwt(900),
            csrfToken: 'csrf-customer',
            user: makeUser({
              email: 'buyer@example.com',
              roles: [Role.CUSTOMER],
              permissions: [],
              mfaVerified: false,
            }),
          },
          error: null,
        });
      }
      throw new Error(`Unexpected protected fetch to ${url}`);
    }) as typeof fetch;

    try {
      const res = await adminFetch('/api/v1/admin/customers');
      assert.equal(res.ok, false);
      assert.equal(res.status, 401);
      assert.equal(getAdminSession(), null);
      assert.ok(events.some((ev) => !ev.hasSession && ev.reason === 'expired'));
    } finally {
      unsubscribe();
    }
  });

  it('preserves existing admin session when /api/v1/auth/refresh fails transiently with HTTP 503', async () => {
    const validToken = buildUnsignedTestJwt(300);
    setAdminSession(makeSession({ accessToken: validToken }));

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/v1/auth/refresh')) {
        return jsonResponse(
          {
            success: false,
            data: null,
            error: { code: 'DEPENDENCY_UNAVAILABLE', message: 'Upstream restarting' },
          },
          503,
        );
      }
      return jsonResponse(
        {
          success: false,
          data: null,
          error: { code: 'UNAUTHORIZED', message: 'Temporary auth error' },
        },
        401,
      );
    }) as typeof fetch;

    const res = await adminFetch('/api/v1/admin/customers');
    assert.equal(res.ok, false);
    assert.equal(res.status, 401);
    assert.equal(getAdminSession()?.accessToken, validToken);
  });

  it('does not trigger refresh or double-submit when 2FA OTP verification returns 401 for invalid code', async () => {
    const validPreMfaToken = buildUnsignedTestJwt(600);
    setAdminSession(
      makeSession({
        accessToken: validPreMfaToken,
        mfaRequired: true,
        mfaVerified: false,
      }),
    );

    const calledUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      calledUrls.push(String(input));
      return jsonResponse(
        {
          success: false,
          data: null,
          error: {
            code: 'UNAUTHORIZED',
            message: 'Mã OTP Email không đúng hoặc đã hết hạn.',
          },
        },
        401,
      );
    }) as typeof fetch;

    const res = await adminFetch('/api/v1/auth/2fa/email-otp/verify', {
      method: 'POST',
      body: JSON.stringify({ method: 'EMAIL_OTP', code: '111111' }),
    });

    assert.equal(res.ok, false);
    assert.equal(res.status, 401);
    assert.equal(res.error?.message, 'Mã OTP Email không đúng hoặc đã hết hạn.');
    assert.equal(calledUrls.length, 1);
    assert.equal(getAdminSession()?.accessToken, validPreMfaToken);
  });

  it('recovers missing Bearer session via pre-flight refresh in adminFetchText and adminFetchBlob', async () => {
    const freshToken = buildUnsignedTestJwt(900);

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url.endsWith('/api/v1/auth/refresh')) {
        return jsonResponse({
          success: true,
          data: {
            accessToken: freshToken,
            csrfToken: 'csrf-media-1',
            user: makeUser(),
          },
          error: null,
        });
      }
      assert.equal(headers.get('Authorization'), `Bearer ${freshToken}`);
      if (url.includes('/qr.svg')) {
        return new Response('<svg />', {
          status: 200,
          headers: { 'Content-Type': 'image/svg+xml' },
        });
      }
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'Content-Type': 'application/pdf' },
      });
    }) as typeof fetch;

    const textRes = await adminFetchText('/api/v1/admin/orders/ORD-1/qr.svg');
    assert.equal(textRes.ok, true);
    assert.equal(textRes.data, '<svg />');

    clearAdminSession('logout');
    const blobRes = await adminFetchBlob('/api/v1/admin/orders/ORD-1/invoice.pdf');
    assert.equal(blobRes.ok, true);
    assert.equal(blobRes.data?.size, 3);
  });
});
