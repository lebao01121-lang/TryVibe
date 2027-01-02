import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ChatMessageVisibility,
  ChatModelRoutingTier,
  ChatRagStatus,
  ChatSenderType,
  ConversationalIntentCategory,
  LoyaltyTier,
  Permission,
  Role,
  UserStatus,
  type UserSummaryDto,
} from '@atelier/contracts';
import { normalizeChatMessage as normalizeChatMessageFromUtils } from '../components/tabs/chatbot/chatbot-utils';
import { sanitizeSafeImageUrls } from '../components/tabs/CrmModerationTab';
import { normalizeChatMessage as normalizeChatMessageFromApi } from './admin-chatbot-api';
import {
  asFiniteNumber,
  asNullableStr,
  asRecord,
  asStr,
  asStringArray,
  formatDateTimeVi,
  formatVnd,
  hasControlChars,
  slugifyVi,
  toIsoOrNull,
  toLocalDtInput,
} from './admin-format';
import {
  adminFetch,
  adminFetchBlob,
  adminFetchText,
  clearAdminSession,
  consumeAdminSessionRevokedNoticeVi,
  escapeCsvCell,
  getAdminSession,
  hasAdminSessionHint,
  isJwtExpiringSoon,
  isSafeExternalHttpUrl,
  setAdminSession,
  subscribeAdminSession,
  type AdminSessionChangeReason,
  type AdminStoredSession,
} from './api-client';
import {
  getDefaultAdminTab,
  resolveAdminWorkspaceRoleTransition,
} from './admin-navigation';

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

  it('keeps accessToken and csrfToken strictly in RAM, never persists tokens to sessionStorage, and purges legacy keys', () => {
    const token = buildUnsignedTestJwt(600);
    const csrf = 'csrf-secret-ram-only';
    setAdminSession(makeSession({ accessToken: token, csrfToken: csrf }));

    assert.equal(getAdminSession()?.accessToken, token);
    assert.equal(hasAdminSessionHint(), true);
    for (let i = 0; i < storage.length; i += 1) {
      const k = storage.key(i)!;
      const v = storage.getItem(k) ?? '';
      assert.equal(v.includes(token), false, 'accessToken must never be stored in sessionStorage');
      assert.equal(v.includes(csrf), false, 'csrfToken must never be stored in sessionStorage');
      assert.equal(v.includes('admin@tryvibe.vn'), false, 'user PII must not be stored in sessionStorage');
    }

    // Pre-existing legacy entry with a valid JWT must be purged and never hydrated into memory
    clearAdminSession('logout');
    assert.equal(hasAdminSessionHint(), false);
    storage.setItem(
      'atelier_admin_session_v1',
      JSON.stringify(makeSession({ accessToken: token, csrfToken: csrf })),
    );
    assert.equal(getAdminSession(), null);
    assert.equal(storage.getItem('atelier_admin_session_v1'), null);
  });

  it('neutralizes CSV formula injection (DDE) across all admin exporters while preserving finite numbers', () => {
    const formulaPayloads = [
      "-2+3+cmd|' /C calc'!A0",
      '-HYPERLINK("https://evil.example","Click")',
      ' =1+1',
      '\t=1+1',
      '\r+SUM(A1:A2)',
      '=CMD|\' /C calc\'!A0',
      '@SUM(1+1)*cmd|\' /C calc\'!A0',
      '+2+3+cmd|\' /C calc\'!A0',
    ];
    for (const payload of formulaPayloads) {
      const escaped = escapeCsvCell(payload);
      const unwrapped =
        escaped.startsWith('"') && escaped.endsWith('"')
          ? escaped.slice(1, -1).replace(/""/g, '"')
          : escaped;
      assert.equal(
        unwrapped.startsWith("'"),
        true,
        `Expected CSV formula payload ${JSON.stringify(payload)} to be prefixed with "'" (got ${escaped})`,
      );
    }

    assert.equal(escapeCsvCell(-150000), '-150000');
    assert.equal(escapeCsvCell(0), '0');
    assert.equal(escapeCsvCell(42.5), '42.5');
    assert.equal(escapeCsvCell(Number.NaN), '');
    assert.equal(escapeCsvCell(null), '');
    assert.equal(escapeCsvCell('Áo Blazer, "Linen"'), '"Áo Blazer, ""Linen"""');

    const libDir = dirname(fileURLToPath(import.meta.url));
    const reportsSrc = readFileSync(
      resolve(libDir, '../components/tabs/ReportsReconciliationTab.tsx'),
      'utf8',
    );
    const copilotSrc = readFileSync(
      resolve(libDir, '../components/copilot/copilot-ui-helpers.ts'),
      'utf8',
    );
    assert.doesNotMatch(reportsSrc, /function\s+(?:escapeCsvCell|downloadUtf8BomCsv)\s*\(/);
    assert.doesNotMatch(copilotSrc, /function\s+escapeCsvCell\s*\(/);
  });

  it('blocks protocol-relative //, /\\, control-char, and script URLs in URL guards & enforces baseline document CSP', () => {
    const unsafeUrls = [
      '//evil.com/x.png',
      '/\\evil.com/x.png',
      '/%5Cevil.com/x.png',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'https://ok.example/path\r\nSet-Cookie: a=1',
      '\thttps://ok.example/a',
      '   ',
    ];
    for (const bad of unsafeUrls) {
      assert.equal(isSafeExternalHttpUrl(bad), false, `Expected reject: ${JSON.stringify(bad)}`);
    }
    assert.equal(isSafeExternalHttpUrl('https://tiktok.com/@tryvibe/video/1'), true);
    assert.equal(isSafeExternalHttpUrl('http://127.0.0.1:3000/storage/unc.png'), true);
    assert.equal(isSafeExternalHttpUrl('/storage/reviews/img-1.webp'), true);

    assert.deepEqual(
      sanitizeSafeImageUrls([
        'https://cdn.tryvibe.vn/a.jpg',
        '/storage/reviews/b.jpg',
        '//evil.com/c.jpg',
        '/\\evil.com/d.jpg',
        'javascript:alert(1)',
      ]),
      ['https://cdn.tryvibe.vn/a.jpg', '/storage/reviews/b.jpg'],
    );

    const libDir = dirname(fileURLToPath(import.meta.url));
    const nextConfigSrc = readFileSync(resolve(libDir, '../../next.config.ts'), 'utf8');
    assert.ok(
      nextConfigSrc.includes("object-src 'none'; base-uri 'self'; frame-ancestors 'none'"),
      'Admin next.config.ts must include baseline non-breaking CSP on /(.*)',
    );
    assert.ok(nextConfigSrc.includes("default-src 'none'; sandbox"));

    const affiliateSrc = readFileSync(
      resolve(libDir, '../components/tabs/AffiliateReferralTab.tsx'),
      'utf8',
    );
    const editorialSrc = readFileSync(
      resolve(libDir, '../components/tabs/editorial/EditorialArticlesAndSocialPanels.tsx'),
      'utf8',
    );
    assert.ok(affiliateSrc.includes('isSafeExternalHttpUrl(row.contentDeliverableUrl)'));
    assert.ok(affiliateSrc.includes('isSafeExternalHttpUrl(st.paymentAdviceUrl)'));
    assert.equal(editorialSrc.includes('SocialPostKitStationPanel'), false);
  });

  it('centralizes admin-format helpers and unifies normalizeChatMessage across chatbot-utils & admin-chatbot-api', () => {
    assert.equal(formatVnd(1250000), '1.250.000₫');
    assert.equal(formatVnd(-50000), '-50.000₫');
    assert.equal(formatVnd(null), '—');
    assert.equal(formatDateTimeVi(null), '—');
    assert.equal(formatDateTimeVi(null, { emptyFallback: 'Không giới hạn' }), 'Không giới hạn');
    assert.equal(formatDateTimeVi('not-a-date', { variant: 'dateOnly' }), 'not-a-date');
    assert.equal(slugifyVi('Áo Khoác Nam Đen — Bộ Sưu Tập 2026!'), 'ao-khoac-nam-den-bo-suu-tap-2026');
    assert.equal(toIsoOrNull('  '), null);
    assert.ok(toIsoOrNull('2026-05-01T10:30:00Z')?.startsWith('2026-05-01T10:30:00'));
    assert.equal(toLocalDtInput('invalid'), '');
    assert.match(toLocalDtInput('2026-05-01T10:30:00Z'), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    assert.deepEqual(asRecord({ a: 1 }), { a: 1 });
    assert.equal(asRecord([1]), null);
    assert.equal(asStr(42), '42');
    assert.equal(asNullableStr('  ok  '), 'ok');
    assert.equal(asNullableStr('   '), null);
    assert.equal(asFiniteNumber(' 12.5 '), 12.5);
    assert.equal(asFiniteNumber(true), null);
    assert.deepEqual(asStringArray([' a ', '', 123, 'b']), ['a', 'b']);
    assert.equal(hasControlChars('ok\n'), true);
    assert.equal(hasControlChars('ok'), false);

    assert.equal(normalizeChatMessageFromUtils, normalizeChatMessageFromApi);
    const unified = normalizeChatMessageFromApi({
      id: 'msg-unified-1',
      session_id: 'sess-1',
      seq_no: 7,
      sender_type: ChatSenderType.AI_ASSISTANT,
      content_redacted: 'Đơn #ORD-1 đủ điều kiện đổi size',
      rag_status: ChatRagStatus.HIT,
      routing_tier: ChatModelRoutingTier.TIER_2_REASONING,
      complexity_reasons: ['RAG_POLICY_SYNTHESIS'],
      conversational_intent: ConversationalIntentCategory.ORDER_OR_RMA_SUPPORT,
      visibility: ChatMessageVisibility.INTERNAL_WHISPER,
      whisper_metadata_jsonb: {
        internal_analysis_vi: 'Còn trong hạn 7 ngày.',
        suggested_customer_reply_vi: 'Chào anh/chị, shop hỗ trợ đổi size ạ.',
      },
      attachments: [
        { id: 'att-1', session_id: 'sess-1', mime_type: 'image/png', byte_size: 1024 },
      ],
      created_at: '2026-05-01T10:00:00Z',
    });
    assert.ok(unified);
    assert.equal(unified.visibility, ChatMessageVisibility.INTERNAL_WHISPER);
    assert.equal(unified.whisperMetadata?.internalAnalysisVi, 'Còn trong hạn 7 ngày.');
    assert.equal(unified.routingTier, ChatModelRoutingTier.TIER_2_REASONING);
    assert.equal(unified.attachments?.length, 1);
  });

  it('silently refreshes once and retries on 403 PERMISSION_REVOKED, ignores ordinary 403 FORBIDDEN, and enforces 2FA step-up on 403 MFA_REQUIRED', async () => {
    const oldToken = buildUnsignedTestJwt(600);
    const upgradedToken = buildUnsignedTestJwt(900);
    setAdminSession(
      makeSession({
        accessToken: oldToken,
        mfaRequired: false,
        mfaVerified: false,
        user: makeUser({
          roles: [Role.ORDER_STAFF],
          permissionVersion: 1,
          mfaEnabled: false,
          mfaVerified: false,
        }),
      }),
    );

    const calls: Array<{ url: string; auth: string | null }> = [];
    globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);
      calls.push({ url, auth: headers.get('Authorization') });

      if (url.endsWith('/api/v1/admin/catalog/products') && calls.length === 1) {
        return jsonResponse(
          {
            success: false,
            error: {
              code: 'PERMISSION_REVOKED',
              message: 'Phiên phân quyền đã thay đổi.',
            },
          },
          403,
        );
      }
      if (url.endsWith('/api/v1/auth/refresh')) {
        return jsonResponse({
          success: true,
          data: {
            accessToken: upgradedToken,
            csrfToken: 'csrf-upgraded-2',
            mfaRequired: false,
            user: makeUser({
              roles: [Role.CATALOG_AI_OPERATOR],
              permissionVersion: 2,
              mfaEnabled: false,
              mfaVerified: false,
            }),
          },
        });
      }
      if (url.endsWith('/api/v1/admin/catalog/products')) {
        return jsonResponse({ success: true, data: { items: ['spu-1'] } });
      }
      if (url.endsWith('/api/v1/admin/agency-settings')) {
        return jsonResponse(
          {
            success: false,
            error: {
              code: 'FORBIDDEN',
              message: 'Không đủ quyền truy cập.',
            },
          },
          403,
        );
      }
      if (url.endsWith('/api/v1/admin/procurement/purchase-orders')) {
        return jsonResponse(
          {
            success: false,
            error: {
              code: 'MFA_REQUIRED',
              message: 'Yêu cầu xác thực 2 lớp.',
            },
          },
          403,
        );
      }
      return jsonResponse({ success: true, data: {} });
    };

    const recovered = await adminFetch<{ items: string[] }>(
      '/api/v1/admin/catalog/products',
    );
    assert.equal(recovered.ok, true);
    assert.deepEqual(recovered.data?.items, ['spu-1']);
    assert.equal(calls.length, 3);
    assert.equal(calls[0]?.auth, `Bearer ${oldToken}`);
    assert.equal(calls[2]?.auth, `Bearer ${upgradedToken}`);
    assert.deepEqual(getAdminSession()?.user.roles, [Role.CATALOG_AI_OPERATOR]);

    // Ordinary 403 FORBIDDEN must NOT call /api/v1/auth/refresh
    const countBeforeForbidden = calls.length;
    const forbiddenRes = await adminFetch('/api/v1/admin/agency-settings');
    assert.equal(forbiddenRes.ok, false);
    assert.equal(forbiddenRes.status, 403);
    assert.equal(calls.length, countBeforeForbidden + 1);

    // 403 MFA_REQUIRED flips session.mfaRequired = true so TwoFactorGate mounts immediately
    assert.equal(getAdminSession()?.mfaRequired, false);
    const mfaRes = await adminFetch('/api/v1/admin/procurement/purchase-orders');
    assert.equal(mfaRes.status, 403);
    assert.equal(getAdminSession()?.mfaRequired, true);
  });

  it('revokes Admin session with Vietnamese notice when demoted to CUSTOMER on 403 PERMISSION_REVOKED, redirects disallowed tab on staff demotion, hides Role.SUPPLIER assignment in IamAuditTab, and triggers OTP 2FA gate on elevation to WAREHOUSE_MANAGER / SUPER_ADMIN', async () => {
    setAdminSession(
      makeSession({
        accessToken: buildUnsignedTestJwt(600),
        mfaRequired: false,
        mfaVerified: false,
        user: makeUser({
          roles: [Role.ORDER_STAFF],
          mfaVerified: false,
        }),
      }),
    );

    globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/v1/auth/refresh')) {
        return jsonResponse({
          success: true,
          data: {
            accessToken: buildUnsignedTestJwt(900),
            csrfToken: 'csrf-cust',
            mfaRequired: false,
            user: makeUser({
              roles: [Role.CUSTOMER],
              mfaVerified: false,
            }),
          },
        });
      }
      return jsonResponse(
        {
          success: false,
          error: { code: 'PERMISSION_REVOKED', message: 'Revoked' },
        },
        403,
      );
    };

    const res = await adminFetch('/api/v1/admin/orders');
    assert.equal(res.ok, false);
    assert.equal(res.status, 401);
    assert.equal(getAdminSession(), null);
    const notice = consumeAdminSessionRevokedNoticeVi();
    assert.ok(notice?.includes('Khách hàng'));

    // Staff demotion SUPER_ADMIN -> ORDER_STAFF while on 'agency-settings' redirects safely to getDefaultAdminTab
    const demotedStaff = resolveAdminWorkspaceRoleTransition({
      previousRoles: [Role.SUPER_ADMIN],
      nextRoles: [Role.ORDER_STAFF],
      currentTab: 'agency-settings',
      mfaRequired: false,
      mfaVerified: false,
    });
    assert.equal(demotedStaff.hasAdminPortalAccess, true);
    assert.equal(demotedStaff.rolesChanged, true);
    assert.equal(demotedStaff.tabRedirected, true);
    assert.equal(demotedStaff.nextTab, getDefaultAdminTab([Role.ORDER_STAFF]));
    assert.equal(demotedStaff.mustCompleteMfa, false);

    // Elevation ORDER_STAFF (mfaVerified=false) -> WAREHOUSE_MANAGER / SUPER_ADMIN immediately requires OTP 2FA
    const elevatedToWarehouse = resolveAdminWorkspaceRoleTransition({
      previousRoles: [Role.ORDER_STAFF],
      nextRoles: [Role.WAREHOUSE_MANAGER],
      currentTab: 'dashboard',
      mfaRequired: false,
      mfaVerified: false,
    });
    assert.equal(elevatedToWarehouse.mustCompleteMfa, true);

    const elevatedToSuperAdmin = resolveAdminWorkspaceRoleTransition({
      previousRoles: [Role.ORDER_STAFF],
      nextRoles: [Role.SUPER_ADMIN],
      currentTab: 'orders',
      mfaRequired: true,
      mfaVerified: false,
    });
    assert.equal(elevatedToSuperAdmin.mustCompleteMfa, true);

    // Demotion to CUSTOMER revokes portal access
    const demotedToCustomer = resolveAdminWorkspaceRoleTransition({
      previousRoles: [Role.ORDER_STAFF],
      nextRoles: [Role.CUSTOMER],
      currentTab: 'orders',
    });
    assert.equal(demotedToCustomer.hasAdminPortalAccess, false);

    // IamAuditTab & TwoFactorGate static source contracts
    const libDir = dirname(fileURLToPath(import.meta.url));
    const iamSrc = readFileSync(
      resolve(libDir, '../components/tabs/IamAuditTab.tsx'),
      'utf8',
    );
    assert.ok(iamSrc.includes('ASSIGNABLE_ROLES'));
    assert.equal(iamSrc.includes('ALL_ROLES'), false);
    assert.ok(iamSrc.includes('Đối tác Cung ứng (Ngừng dùng — bấm để gỡ)'));

    const twoFactorSrc = readFileSync(
      resolve(libDir, '../components/TwoFactorGate.tsx'),
      'utf8',
    );
    assert.equal(twoFactorSrc.includes('TwoFactorGate · Bắt buộc 2FA (MFA_REQUIRED)'), false);
    assert.ok(twoFactorSrc.includes('/api/v1/auth/2fa/email-otp/send'));
    assert.ok(twoFactorSrc.includes('/api/v1/auth/2fa/email-otp/verify'));
    assert.ok(twoFactorSrc.includes('/api/v1/auth/2fa/totp/verify'));
    assert.ok(twoFactorSrc.includes('mfa-signout-btn'));
  });
});
