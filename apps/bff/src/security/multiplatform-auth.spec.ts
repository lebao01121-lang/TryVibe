import { HttpException, HttpStatus, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ErrorCode, HTTP_HEADERS } from '@atelier/contracts';
import { HttpProxyService } from '../common/http-proxy.service';
import {
  DEFAULT_CORS_ORIGINS,
  DEFAULT_CSRF_ORIGINS,
  DEFAULT_MOBILE_ORIGINS,
  resolveCorsAllowedOrigins,
  type BffConfig,
} from '../config/env';
import type { AuthenticatedRequest } from './auth-types';
import { CsrfOriginGuard, isMobileBearerAuthRequest } from './guards';

function createMockBffConfig(overrides: Partial<BffConfig> = {}): BffConfig {
  return {
    serviceName: '@atelier/bff',
    port: 4000,
    nodeEnv: 'test',
    corsAllowedOrigins: [...DEFAULT_CORS_ORIGINS],
    csrfAllowedOrigins: [...DEFAULT_CSRF_ORIGINS],
    vtonProvider: 'mock',
    redisUrl: 'redis://127.0.0.1:6379',
    redisConfigured: false,
    socketIoRedisEnabled: false,
    rabbitmqConfigured: false,
    meilisearchHost: 'http://127.0.0.1:7700',
    minioPublicUrl: 'http://127.0.0.1:9000',
    mailpitUiUrl: 'http://127.0.0.1:8025',
    rabbitmqMgmtUrl: 'http://127.0.0.1:15672',
    rabbitmqUser: 'atelier_mq',
    rabbitmqPassword: 'secret',
    ollamaBaseUrl: 'http://127.0.0.1:11434',
    ollamaMainModel: 'qwen2.5:3b',
    ollamaFastModel: 'qwen2.5:3b',
    ollamaEmbedModel: 'nomic-embed-text',
    ollamaEmbedDim: 768,
    inventoryServiceUrl: 'http://127.0.0.1:4004',
    cartOutfitServiceUrl: 'http://127.0.0.1:4005',
    orderRmaServiceUrl: 'http://127.0.0.1:4006',
    paymentPromoServiceUrl: 'http://127.0.0.1:4007',
    notifyReviewServiceUrl: 'http://127.0.0.1:4008',
    aiTryonServiceUrl: 'http://127.0.0.1:4009',
    mcpCopilotUrl: 'http://127.0.0.1:4010',
    storefrontUrl: 'http://127.0.0.1:3000',
    revalidateSecret: 'reval-secret',
    internalServiceSecret: 'internal-secret',
    upstreams: {
      authCustomerUrl: 'http://127.0.0.1:4001',
      catalogLookbookUrl: 'http://127.0.0.1:4002',
      mediaPipelineUrl: 'http://127.0.0.1:4003',
      inventoryUrl: 'http://127.0.0.1:4004',
      cartOutfitUrl: 'http://127.0.0.1:4005',
      orderRmaUrl: 'http://127.0.0.1:4006',
      paymentPromoUrl: 'http://127.0.0.1:4007',
      notifyReviewUrl: 'http://127.0.0.1:4008',
      aiTryOnUrl: 'http://127.0.0.1:4009',
      mcpCopilotUrl: 'http://127.0.0.1:4010',
    },
    ...overrides,
  };
}

function createExecContext(req: Partial<AuthenticatedRequest>): ExecutionContext {
  const handler = () => undefined;
  class DummyController {}
  return {
    switchToHttp: () => ({
      getRequest: () => req,
      getResponse: () => ({}),
      getNext: () => undefined,
    }),
    getHandler: () => handler,
    getClass: () => DummyController,
  } as unknown as ExecutionContext;
}

function expectCsrfInvalid(guard: CsrfOriginGuard, req: Partial<AuthenticatedRequest>): void {
  try {
    guard.canActivate(createExecContext(req));
    throw new Error('Expected CsrfOriginGuard to throw 403 CSRF_INVALID');
  } catch (err) {
    expect(err).toBeInstanceOf(HttpException);
    const httpErr = err as HttpException;
    expect(httpErr.getStatus()).toBe(HttpStatus.FORBIDDEN);
    expect((httpErr.getResponse() as { error: { code: string } }).error.code).toBe(
      ErrorCode.CSRF_INVALID,
    );
  }
}

describe('Zero-Trust Dual-Mode Multi-Platform Auth (BFF)', () => {
  const config = createMockBffConfig();
  const guard = new CsrfOriginGuard(config);
  const validRefreshToken = 'opaque_mobile_refresh_token_32bytes_abcdef123456';

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('includes mobile origins in non-production CORS/CSRF defaults while keeping production strict', () => {
    for (const mobileOrigin of DEFAULT_MOBILE_ORIGINS) {
      expect(DEFAULT_CORS_ORIGINS).toContain(mobileOrigin);
      expect(DEFAULT_CSRF_ORIGINS).toContain(mobileOrigin);
    }
    expect(DEFAULT_CORS_ORIGINS).toContain('https://localhost');

    // Production fail-closed strictness preserved: never auto-includes defaults
    expect(resolveCorsAllowedOrigins(undefined, 'production')).toEqual([]);
    expect(
      resolveCorsAllowedOrigins('https://tryvibe.vn, capacitor://localhost, *', 'production'),
    ).toEqual(['https://tryvibe.vn', 'capacitor://localhost']);
  });

  it('keeps 100% existing Web CSRF + Origin protection on POST /bff/v1/auth/refresh and /api/v1/auth/refresh', () => {
    // Web refresh without CSRF token -> 403 CSRF_INVALID
    expectCsrfInvalid(guard, {
      originalUrl: '/bff/v1/auth/refresh',
      url: '/bff/v1/auth/refresh',
      headers: {
        origin: 'http://localhost:3000',
        cookie: 'atelier_csrf_token=tok-web-1; atelier_refresh_token=ref-web-1',
      },
      body: {},
    });

    // Web refresh with evil Origin -> 403 CSRF_INVALID
    expectCsrfInvalid(guard, {
      originalUrl: '/bff/v1/auth/refresh',
      url: '/bff/v1/auth/refresh',
      headers: {
        origin: 'https://evil.com',
        'x-csrf-token': 'tok-web-1',
        cookie: 'atelier_csrf_token=tok-web-1',
      },
      body: {},
    });

    // Web platform explicitly marked with body refreshToken STILL enforces Web CSRF!
    expectCsrfInvalid(guard, {
      originalUrl: '/bff/v1/auth/refresh',
      url: '/bff/v1/auth/refresh',
      headers: {
        origin: 'http://localhost:3000',
        [HTTP_HEADERS.CLIENT_PLATFORM]: 'web',
      },
      body: { refreshToken: validRefreshToken },
    });

    // Legitimate Web double-submit CSRF still passes
    expect(
      guard.canActivate(
        createExecContext({
          originalUrl: '/bff/v1/auth/refresh',
          url: '/bff/v1/auth/refresh',
          headers: {
            origin: 'http://localhost:3000',
            'x-csrf-token': 'web-csrf-secret-2026',
            cookie: 'atelier_csrf_token=web-csrf-secret-2026',
          },
          body: {},
        }),
      ),
    ).toBe(true);
  });

  it('hard-rejects hostile browser Origin spoofing x-client-platform: mobile-native with 403 CSRF_INVALID', () => {
    expectCsrfInvalid(guard, {
      originalUrl: '/bff/v1/auth/refresh',
      url: '/bff/v1/auth/refresh',
      headers: {
        origin: 'https://evil.com',
        [HTTP_HEADERS.CLIENT_PLATFORM]: 'mobile-native',
      },
      body: { refreshToken: validRefreshToken },
    });

    expectCsrfInvalid(guard, {
      originalUrl: '/api/v1/auth/refresh',
      url: '/api/v1/auth/refresh',
      headers: {
        referer: 'https://evil.com/phishing',
        [HTTP_HEADERS.CLIENT_PLATFORM]: 'mobile-capacitor',
      },
      body: { refreshToken: validRefreshToken },
    });

    expectCsrfInvalid(guard, {
      originalUrl: '/bff/v1/auth/logout',
      url: '/bff/v1/auth/logout',
      headers: {
        origin: 'https://evil.com',
        [HTTP_HEADERS.CLIENT_PLATFORM]: 'mobile-native',
        authorization: 'Bearer fake.jwt.token',
      },
      body: { refreshToken: validRefreshToken },
    });

    // Malformed Referer on mobile header is also rejected
    expectCsrfInvalid(guard, {
      originalUrl: '/bff/v1/auth/refresh',
      url: '/bff/v1/auth/refresh',
      headers: {
        referer: 'not-a-valid-url',
        [HTTP_HEADERS.CLIENT_PLATFORM]: 'mobile-capacitor',
      },
      body: { refreshToken: validRefreshToken },
    });
  });

  it('blocks mobile header bypass on non-auth endpoints and refresh without valid body refreshToken', () => {
    // Non-auth endpoint MUST NEVER be exempted by mobile header
    expectCsrfInvalid(guard, {
      originalUrl: '/api/v1/admin/orders',
      url: '/api/v1/admin/orders',
      headers: {
        [HTTP_HEADERS.CLIENT_PLATFORM]: 'mobile-native',
      },
      body: { refreshToken: validRefreshToken },
    });

    // Mobile refresh WITHOUT body refreshToken (or too short) -> 403 CSRF_INVALID
    expectCsrfInvalid(guard, {
      originalUrl: '/bff/v1/auth/refresh',
      url: '/bff/v1/auth/refresh',
      headers: {
        [HTTP_HEADERS.CLIENT_PLATFORM]: 'mobile-capacitor',
        origin: 'capacitor://localhost',
      },
      body: {},
    });

    expectCsrfInvalid(guard, {
      originalUrl: '/bff/v1/auth/refresh',
      url: '/bff/v1/auth/refresh',
      headers: {
        [HTTP_HEADERS.CLIENT_PLATFORM]: 'mobile-native',
      },
      body: { refreshToken: 'short-tok' },
    });
  });

  it('allows legitimate mobile-capacitor and mobile-native refresh & logout requests', () => {
    // Capacitor WebView with capacitor://localhost Origin + body refreshToken
    expect(
      guard.canActivate(
        createExecContext({
          originalUrl: '/bff/v1/auth/refresh',
          url: '/bff/v1/auth/refresh',
          headers: {
            origin: 'capacitor://localhost',
            [HTTP_HEADERS.CLIENT_PLATFORM]: 'mobile-capacitor',
          },
          body: { refreshToken: validRefreshToken },
        }),
      ),
    ).toBe(true);

    // Capacitor WebView with ionic://localhost or http://localhost or https://localhost
    for (const allowedMobileOrigin of ['ionic://localhost', 'http://localhost', 'https://localhost']) {
      expect(
        guard.canActivate(
          createExecContext({
            originalUrl: '/api/v1/auth/refresh',
            url: '/api/v1/auth/refresh',
            headers: {
              origin: allowedMobileOrigin,
              [HTTP_HEADERS.CLIENT_PLATFORM]: 'mobile-capacitor',
            },
            body: { refreshToken: validRefreshToken },
          }),
        ),
      ).toBe(true);
    }

    // Pure native client (no Origin header) with mobile-native + body refreshToken
    expect(
      guard.canActivate(
        createExecContext({
          originalUrl: '/bff/v1/auth/refresh',
          url: '/bff/v1/auth/refresh',
          headers: {
            [HTTP_HEADERS.CLIENT_PLATFORM]: 'mobile-native',
          },
          body: { refreshToken: validRefreshToken },
        }),
      ),
    ).toBe(true);

    // Mobile logout with Bearer token (even without body refreshToken)
    expect(
      guard.canActivate(
        createExecContext({
          originalUrl: '/bff/v1/auth/logout',
          url: '/bff/v1/auth/logout',
          headers: {
            [HTTP_HEADERS.CLIENT_PLATFORM]: 'mobile-native',
            authorization: 'Bearer eyJhbGciOiJSUzI1NiJ9.payload.sig',
          },
          body: {},
        }),
      ),
    ).toBe(true);

    // Direct helper check for duplicate header smuggling rejection
    expect(
      isMobileBearerAuthRequest(
        {
          originalUrl: '/bff/v1/auth/refresh',
          headers: {
            [HTTP_HEADERS.CLIENT_PLATFORM]: ['web', 'mobile-native'],
          },
          body: { refreshToken: validRefreshToken },
        } as unknown as Request,
        config.csrfAllowedOrigins,
      ),
    ).toBe(false);
  });

  it('forwards x-client-platform header through HttpProxyService to downstream auth-customer', async () => {
    const proxy = new HttpProxyService(config);
    let capturedHeaders: Headers | undefined;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      capturedHeaders = init?.headers as Headers;
      return new Response(JSON.stringify({ success: true, data: { ok: true } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const fakeReq = {
      headers: {
        [HTTP_HEADERS.CLIENT_PLATFORM]: 'mobile-capacitor',
        origin: 'capacitor://localhost',
        'x-user-id': 'spoofed-id',
      },
      ip: '127.0.0.1',
    } as unknown as Request;

    await proxy.request({
      method: 'POST',
      url: 'http://127.0.0.1:4001/v1/auth/login',
      req: fakeReq,
      body: { email: 'test@tryvibe.vn', password: 'Password123!' },
    });

    expect(capturedHeaders?.get(HTTP_HEADERS.CLIENT_PLATFORM)).toBe('mobile-capacitor');
    expect(capturedHeaders?.get('origin')).toBe('capacitor://localhost');
    expect(capturedHeaders?.get('x-user-id')).toBeNull();
  });
});
