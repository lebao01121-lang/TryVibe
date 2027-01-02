import * as crypto from 'node:crypto';
import { HttpException, HttpStatus, type ExecutionContext } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ErrorCode, Role, type JwtAccessPayload } from '@atelier/contracts';
import type { BffRedisService } from '../common/redis.service';
import { DEFAULT_CSRF_ORIGINS, type BffConfig } from '../config/env';
import type { AuthenticatedRequest } from './auth-types';
import {
  CsrfOriginGuard,
  CustomerAuthGuard,
  isMobileBearerAuthRequest,
  JwtAuthGuard,
} from './guards';
import {
  isSensitiveCustomerPath,
  JwtVerifierService,
  SENSITIVE_CUSTOMER_PATH_PATTERNS,
} from './jwt-verifier.service';

interface TestKeyMaterial {
  kid: string;
  privateKey: crypto.KeyObject;
  publicJwk: Record<string, unknown>;
}

function generateTestRsaKey(kid: string): TestKeyMaterial {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const publicJwk = {
    ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>),
    kid,
    use: 'sig',
    alg: 'RS256',
  };
  return { kid, privateKey, publicJwk };
}

function signToken(key: TestKeyMaterial, payload: JwtAccessPayload): string {
  const headerB64 = Buffer.from(
    JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: key.kid }),
  ).toString('base64url');
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sigB64 = crypto
    .sign('RSA-SHA256', Buffer.from(`${headerB64}.${payloadB64}`, 'utf8'), key.privateKey)
    .toString('base64url');
  return `${headerB64}.${payloadB64}.${sigB64}`;
}

function createBffConfig(nodeEnv: 'production' | 'test' | 'development'): BffConfig {
  return {
    serviceName: '@atelier/bff',
    port: 4000,
    nodeEnv,
    corsAllowedOrigins: [...DEFAULT_CSRF_ORIGINS],
    csrfAllowedOrigins: [...DEFAULT_CSRF_ORIGINS],
    vtonProvider: 'mock',
    redisUrl: 'redis://127.0.0.1:6379',
    redisConfigured: true,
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
  };
}

function makeCustomerClaims(overrides: Partial<JwtAccessPayload> = {}): JwtAccessPayload {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    email: 'customer@tryvibe.vn',
    roles: [Role.CUSTOMER],
    permissions: [],
    supplierId: null,
    loyaltyTier: 'GOLD',
    mfaVerified: false,
    permissionVersion: 1,
    jti: 'jti-p11-customer-001',
    iat: now - 10,
    exp: now + 900,
    ...overrides,
  };
}

function createExecContext(req: Partial<AuthenticatedRequest>): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => req,
      getResponse: () => ({}),
      getNext: () => undefined,
    }),
    getHandler: () => () => undefined,
    getClass: () => class DummyController {},
  } as unknown as ExecutionContext;
}

describe('P1.1 BFF Customer JWT Fail-Closed on Sensitive Routes & Dual-kid JWKS Refresh', () => {
  const origStrictEnv = process.env.CUSTOMER_JWT_STRICT_REVOCATION;

  afterEach(() => {
    vi.restoreAllMocks();
    if (origStrictEnv === undefined) {
      delete process.env.CUSTOMER_JWT_STRICT_REVOCATION;
    } else {
      process.env.CUSTOMER_JWT_STRICT_REVOCATION = origStrictEnv;
    }
  });

  it('matches all required SENSITIVE_CUSTOMER_PATH_PATTERNS and excludes benign reads', () => {
    for (const pattern of [
      '/payments',
      '/orders',
      '/checkout',
      '/rma',
      '/password',
      '/auth/change-password',
      '/auth/2fa',
      '/auth/me',
      '/recovery-codes',
      '/customers',
      '/account',
      '/chat/sessions',
      '/attachments',
      '/einvoice',
      '/wallet',
      '/refund',
    ]) {
      expect(SENSITIVE_CUSTOMER_PATH_PATTERNS).toContain(pattern);
      expect(isSensitiveCustomerPath(`/bff/v1/storefront${pattern}?foo=bar`)).toBe(true);
    }

    expect(isSensitiveCustomerPath('/bff/v1/storefront/wishlist')).toBe(false);
    expect(isSensitiveCustomerPath('/bff/v1/storefront/wishlist?next=/orders')).toBe(false);
    expect(isSensitiveCustomerPath('/bff/v1/storefront/catalog/products')).toBe(false);
  });

  it('fails closed with 503 DEPENDENCY_UNAVAILABLE in production when Redis is offline on sensitive Customer routes (via verifier, CustomerAuthGuard, and JwtAuthGuard)', async () => {
    delete process.env.CUSTOMER_JWT_STRICT_REVOCATION;

    const key = generateTestRsaKey('p11-prod-kid-1');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ keys: [key.publicJwk] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const offlineRedis = {
      getSafe: vi.fn().mockResolvedValue(null),
      getStrict: vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:6379')),
      isConnected: vi.fn().mockReturnValue(false),
    } as unknown as BffRedisService;

    const prodConfig = createBffConfig('production');
    const verifier = new JwtVerifierService(prodConfig, offlineRedis);
    const customerGuard = new CustomerAuthGuard(verifier, prodConfig);
    const jwtGuard = new JwtAuthGuard(verifier);
    const token = signToken(key, makeCustomerClaims());

    const sensitivePaths = [
      '/bff/v1/storefront/orders',
      '/bff/v1/storefront/orders/ORD-2026-0001',
      '/bff/v1/storefront/payments/sepay/status/ORD-2026-0001',
      '/bff/v1/storefront/checkout',
      '/bff/v1/storefront/rma',
      '/bff/v1/auth/change-password',
      '/bff/v1/auth/2fa/totp/setup',
      '/bff/v1/auth/me/profile',
      '/bff/v1/auth/me/recovery-codes/regenerate',
      '/bff/v1/customers/me/addresses',
      '/bff/v1/account/security',
      '/bff/v1/storefront/chat/sessions/sess-1/attachments',
      '/bff/v1/storefront/einvoice/inv-1',
      '/bff/v1/storefront/wallet',
      '/bff/v1/storefront/refund',
    ];

    for (const reqPath of sensitivePaths) {
      // 1. Direct verifyAccessToken with requestPath -> 503 DEPENDENCY_UNAVAILABLE
      try {
        await verifier.verifyAccessToken(token, 'corr-p11-1', { requestPath: reqPath });
        throw new Error(`Expected 503 for ${reqPath}`);
      } catch (err) {
        expect(err).toBeInstanceOf(HttpException);
        const httpErr = err as HttpException;
        expect(httpErr.getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
        expect((httpErr.getResponse() as { error: { code: string } }).error.code).toBe(
          ErrorCode.DEPENDENCY_UNAVAILABLE,
        );
      }

      // 2. Through CustomerAuthGuard (MUST propagate 503, not swallow into 401!)
      try {
        await customerGuard.canActivate(
          createExecContext({
            originalUrl: reqPath,
            url: reqPath,
            headers: { authorization: `Bearer ${token}` },
          }),
        );
        throw new Error(`Expected CustomerAuthGuard 503 for ${reqPath}`);
      } catch (err) {
        expect(err).toBeInstanceOf(HttpException);
        const httpErr = err as HttpException;
        expect(httpErr.getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
        expect((httpErr.getResponse() as { error: { code: string } }).error.code).toBe(
          ErrorCode.DEPENDENCY_UNAVAILABLE,
        );
      }

      // 3. Through JwtAuthGuard -> 503 DEPENDENCY_UNAVAILABLE
      try {
        await jwtGuard.canActivate(
          createExecContext({
            originalUrl: reqPath,
            url: reqPath,
            headers: { authorization: `Bearer ${token}` },
          }),
        );
        throw new Error(`Expected JwtAuthGuard 503 for ${reqPath}`);
      } catch (err) {
        expect(err).toBeInstanceOf(HttpException);
        const httpErr = err as HttpException;
        expect(httpErr.getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
        expect((httpErr.getResponse() as { error: { code: string } }).error.code).toBe(
          ErrorCode.DEPENDENCY_UNAVAILABLE,
        );
      }
    }

    // Explicit requireStrictRevocation: true on any path -> 503 DEPENDENCY_UNAVAILABLE
    await expect(
      verifier.verifyAccessToken(token, 'corr-strict-flag', {
        requireStrictRevocation: true,
        requestPath: '/bff/v1/storefront/wishlist',
      }),
    ).rejects.toMatchObject({ status: HttpStatus.SERVICE_UNAVAILABLE });
  });

  it('gracefully degrades non-sensitive Customer read (/bff/v1/storefront/wishlist) when Redis is offline unless CUSTOMER_JWT_STRICT_REVOCATION=true', async () => {
    delete process.env.CUSTOMER_JWT_STRICT_REVOCATION;

    const key = generateTestRsaKey('p11-prod-kid-2');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ keys: [key.publicJwk] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const offlineRedis = {
      getSafe: vi.fn().mockResolvedValue(null),
      getStrict: vi.fn().mockRejectedValue(new Error('Redis offline')),
      isConnected: vi.fn().mockReturnValue(false),
    } as unknown as BffRedisService;

    const prodConfig = createBffConfig('production');
    const verifier = new JwtVerifierService(prodConfig, offlineRedis);
    const customerGuard = new CustomerAuthGuard(verifier, prodConfig);
    const token = signToken(key, makeCustomerClaims());

    // Default (CUSTOMER_JWT_STRICT_REVOCATION unset): non-sensitive wishlist degrades gracefully
    const wishlistReq: Partial<AuthenticatedRequest> = {
      originalUrl: '/bff/v1/storefront/wishlist',
      url: '/bff/v1/storefront/wishlist',
      headers: { authorization: `Bearer ${token}` },
    };
    expect(await customerGuard.canActivate(createExecContext(wishlistReq))).toBe(true);
    expect(wishlistReq.user?.sub).toBe('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');

    // When CUSTOMER_JWT_STRICT_REVOCATION=true: even non-sensitive wishlist fails closed with 503!
    process.env.CUSTOMER_JWT_STRICT_REVOCATION = 'true';
    try {
      await customerGuard.canActivate(
        createExecContext({
          originalUrl: '/bff/v1/storefront/wishlist',
          url: '/bff/v1/storefront/wishlist',
          headers: { authorization: `Bearer ${token}` },
        }),
      );
      throw new Error('Expected 503 when CUSTOMER_JWT_STRICT_REVOCATION=true');
    } catch (err) {
      expect(err).toBeInstanceOf(HttpException);
      const httpErr = err as HttpException;
      expect(httpErr.getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
      expect((httpErr.getResponse() as { error: { code: string } }).error.code).toBe(
        ErrorCode.DEPENDENCY_UNAVAILABLE,
      );
    }
  });

  it('handles zero-downtime dual-kid JWKS rotation via single-flight refresh on unknown kid while continuing to verify previous kid', async () => {
    const keyV1 = generateTestRsaKey('atelier-rs256-v1-old');
    const keyV2 = generateTestRsaKey('atelier-rs256-v2-new');

    let activeKeys: Record<string, unknown>[] = [keyV1.publicJwk];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      return new Response(JSON.stringify({ keys: activeKeys }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const onlineRedis = {
      getSafe: vi.fn().mockResolvedValue(null),
      getStrict: vi.fn().mockResolvedValue(null),
      isConnected: vi.fn().mockReturnValue(true),
    } as unknown as BffRedisService;

    const verifier = new JwtVerifierService(createBffConfig('production'), onlineRedis);
    const tokenV1 = signToken(keyV1, makeCustomerClaims({ jti: 'jti-v1-token' }));
    const tokenV2 = signToken(keyV2, makeCustomerClaims({ jti: 'jti-v2-token' }));

    // Step 1: Warm JWKS cache with [v1]
    const verifiedV1Before = await verifier.verifyAccessToken(tokenV1, 'corr-rot-1', {
      requestPath: '/bff/v1/storefront/orders',
    });
    expect(verifiedV1Before.jti).toBe('jti-v1-token');
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Step 2: auth-customer rotates to dual-kid [v2, v1]
    activeKeys = [keyV2.publicJwk, keyV1.publicJwk];

    // Step 3: Concurrent requests arrive with brand-new kid v2 -> single-flight JWKS refresh (1 fetch, 0 401s!)
    const [verifiedV2A, verifiedV2B] = await Promise.all([
      verifier.verifyAccessToken(tokenV2, 'corr-rot-2a', {
        requestPath: '/bff/v1/storefront/orders',
      }),
      verifier.verifyAccessToken(tokenV2, 'corr-rot-2b', {
        requestPath: '/bff/v1/storefront/payments/sepay',
      }),
    ]);
    expect(verifiedV2A.jti).toBe('jti-v2-token');
    expect(verifiedV2B.jti).toBe('jti-v2-token');
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // Step 4: Older token signed by previous kid v1 STILL verifies cleanly from cache (0 extra fetches!)
    const verifiedV1DuringGrace = await verifier.verifyAccessToken(tokenV1, 'corr-rot-3', {
      requestPath: '/bff/v1/storefront/orders',
    });
    expect(verifiedV1DuringGrace.jti).toBe('jti-v1-token');
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // Step 5: After grace window expires (JWKS serves only [v2]), unknown/retired kid is rejected
    activeKeys = [keyV2.publicJwk];
    const keyV3Unknown = generateTestRsaKey('atelier-rs256-unknown');
    const tokenUnknown = signToken(keyV3Unknown, makeCustomerClaims({ jti: 'jti-unknown' }));
    await expect(verifier.verifyAccessToken(tokenUnknown)).rejects.toMatchObject({
      status: HttpStatus.UNAUTHORIZED,
    });
  });

  it('fails closed with 503 DEPENDENCY_UNAVAILABLE when APP_ENV=production even if NODE_ENV=development', async () => {
    const key = generateTestRsaKey('p11-app-env-prod-kid');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ keys: [key.publicJwk] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const offlineRedis = {
      getSafe: vi.fn().mockResolvedValue(null),
      getStrict: vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:6379')),
      isConnected: vi.fn().mockReturnValue(false),
    } as unknown as BffRedisService;

    const appEnvProdConfig: BffConfig = {
      ...createBffConfig('development'),
      appEnv: 'production',
    };
    const verifier = new JwtVerifierService(appEnvProdConfig, offlineRedis);

    const customerToken = signToken(key, makeCustomerClaims({ jti: 'jti-app-env-cust' }));
    await expect(
      verifier.verifyAccessToken(customerToken, 'corr-app-env-1', {
        requestPath: '/bff/v1/storefront/orders',
      }),
    ).rejects.toMatchObject({ status: HttpStatus.SERVICE_UNAVAILABLE });

    const adminToken = signToken(
      key,
      makeCustomerClaims({
        roles: [Role.SUPER_ADMIN],
        mfaVerified: true,
        jti: 'jti-app-env-admin',
      }),
    );
    await expect(
      verifier.verifyAccessToken(adminToken, 'corr-app-env-2'),
    ).rejects.toMatchObject({ status: HttpStatus.SERVICE_UNAVAILABLE });
  });

  it('SEC-XSVC-02: prevents %xx / double-slash bypass of isSensitiveCustomerPath & CsrfOriginGuard, and re-throws 403/503 in verifyRequestOptional', async () => {
    expect(isSensitiveCustomerPath('/bff/v1/storefront/%6frders')).toBe(true);
    expect(isSensitiveCustomerPath('/bff/v1//storefront///%4Frders/ORD-1')).toBe(true);
    expect(isSensitiveCustomerPath('/bff/v1/wishlist/%2e%2e/%6frders')).toBe(true);
    expect(isSensitiveCustomerPath('/bff/v1/storefront/%E0%A4%A')).toBe(true);

    const key = generateTestRsaKey('p11-sec-xsvc-02-kid');
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(JSON.stringify({ keys: [key.publicJwk] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );

    // 1. Redis offline in prod + %6frders -> verifyRequestOptional MUST fail closed (503), not return null
    const offlineRedis = {
      getSafe: vi.fn().mockResolvedValue(null),
      getStrict: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
      isConnected: vi.fn().mockReturnValue(false),
    } as unknown as BffRedisService;
    const offlineVerifier = new JwtVerifierService(createBffConfig('production'), offlineRedis);
    const token = signToken(key, makeCustomerClaims({ jti: 'jti-sec-xsvc-02-a' }));

    await expect(
      offlineVerifier.verifyRequestOptional({
        originalUrl: '/bff/v1/storefront/%6frders',
        url: '/bff/v1/storefront/%6frders',
        headers: { authorization: `Bearer ${token}` },
      } as AuthenticatedRequest),
    ).rejects.toMatchObject({ status: HttpStatus.SERVICE_UNAVAILABLE });

    // 2. Locked user (user:locked:<sub> = '1') -> verifyRequestOptional MUST re-throw 403 PERMISSION_REVOKED
    const lockedRedis = {
      getSafe: vi.fn(async (k: string) => (k.startsWith('user:locked:') ? '1' : null)),
      getStrict: vi.fn(async (k: string) => (k.startsWith('user:locked:') ? '1' : null)),
      isConnected: vi.fn().mockReturnValue(true),
    } as unknown as BffRedisService;
    const lockedVerifier = new JwtVerifierService(createBffConfig('production'), lockedRedis);

    await expect(
      lockedVerifier.verifyRequestOptional({
        originalUrl: '/bff/v1/storefront/wishlist',
        url: '/bff/v1/storefront/wishlist',
        headers: { authorization: `Bearer ${token}` },
      } as AuthenticatedRequest),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });

    // 3. Expired/invalid token on verifyRequestOptional still degrades gracefully to null
    const expiredToken = signToken(
      key,
      makeCustomerClaims({ exp: Math.floor(Date.now() / 1000) - 60 }),
    );
    await expect(
      lockedVerifier.verifyRequestOptional({
        originalUrl: '/bff/v1/storefront/wishlist',
        url: '/bff/v1/storefront/wishlist',
        headers: { authorization: `Bearer ${expiredToken}` },
      } as AuthenticatedRequest),
    ).resolves.toBeNull();

    // 4. CsrfOriginGuard path checks decode %xx and block %2e%2e webhook traversal
    const csrfGuard = new CsrfOriginGuard(createBffConfig('production'));
    expect(() =>
      csrfGuard.canActivate(
        createExecContext({
          originalUrl: '/webhooks/omnichannel/%2e%2e/%2e%2e/api/v1/admin/users',
          headers: {},
        }),
      ),
    ).toThrow(HttpException);
    expect(
      isMobileBearerAuthRequest(
        {
          originalUrl: '/bff/v1/auth/%72efresh',
          headers: { 'x-client-platform': 'mobile-capacitor' },
          body: { refreshToken: 'valid-mobile-refresh-token-2026' },
        } as never,
        DEFAULT_CSRF_ORIGINS,
        'production',
      ),
    ).toBe(true);
  });
});
