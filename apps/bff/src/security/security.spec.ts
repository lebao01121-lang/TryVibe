import * as crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { HttpException, HttpStatus, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ACTIVE_LOGIN_ROLES,
  ErrorCode,
  Permission,
  Portal,
  ROLE_DISPLAY_LABELS_VI,
  Role,
  SanitizedMinioPresignedUrlSchema,
  TRYON_ZERO_TRUST_SHIELDS,
  TryOnCapabilitiesSchema,
  TryOnGarmentCategory,
  TryOnProviderTier,
  canAccessPortal,
  canReadCostPrice,
  hasAnyPermission,
  hasPermission,
  isLoginAllowedForRoles,
  isSanitizedTryOnResultUrl,
  requiresFullBodyFraming,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { Request, Response } from 'express';
import type { Socket } from 'socket.io';
import {
  HttpProxyService,
  collectRawRequestBody,
} from '../common/http-proxy.service';
import type { BffRedisService } from '../common/redis.service';
import {
  buildCanonicalQueryString,
  stripStorefrontSensitiveFields,
} from '../common/sanitize';
import {
  DEFAULT_CSRF_ORIGINS,
  DEV_DEFAULT_INTERNAL_SERVICE_SECRET,
  DEV_DEFAULT_OMNICHANNEL_META_APP_SECRET,
  DEV_DEFAULT_OMNICHANNEL_META_VERIFY_TOKEN,
  DEV_DEFAULT_OMNICHANNEL_SHOPEE_PARTNER_KEY,
  DEV_DEFAULT_OMNICHANNEL_TIKTOK_APP_SECRET,
  DEV_DEFAULT_OMNICHANNEL_ZALO_OA_SECRET,
  DEV_DEFAULT_RABBITMQ_PASSWORD,
  DEV_DEFAULT_REVALIDATE_SECRET,
  assertProductionBffSecrets,
  resolveCorsAllowedOrigins,
  type BffConfig,
} from '../config/env';
import {
  REQUIRED_ANY_PERMISSIONS_METADATA_KEY,
  REQUIRED_PERMISSIONS_METADATA_KEY,
  RequireAnyPermission,
  RequirePermissions,
  type AuthenticatedRequest,
} from './auth-types';
import { extractTrustedClientIp, isLoadTestBypassAllowed } from './client-ip';
import {
  AdminPortalGuard,
  CsrfOriginGuard,
  CustomerAuthGuard,
  JwtAuthGuard,
  PrivacyConsentAndRoomAuthGuard,
  type BufferedTryOnRequest,
} from './guards';
import { JwtVerifierService } from './jwt-verifier.service';
import { TieredRateLimitMiddleware } from './rate-limit.middleware';
import { createSecurityHeadersMiddleware } from './security-headers.middleware';
import {
  RealtimeGateway,
  createRealtimeCorsOriginValidator,
  isAuthorizedForTryOnResource,
} from '../realtime/realtime.gateway';
import { StorefrontBffController, StorefrontBffService } from '../storefront/storefront-bff.controller';
import { StorefrontCheckoutController } from '../storefront/storefront-checkout.controller';
import { StorefrontCommerceTryOnController } from '../storefront/storefront-commerce-tryon.controller';
import { StorefrontStage8GrowthController } from '../storefront/storefront-stage8-growth.controller';
import type { CacheInvalidationService } from '../common/cache-invalidation.service';
import { redactDlqPayload } from '../admin/admin-ops.controller';
import { AdminBffController } from '../admin/admin-bff.controller';
import { AdminP2Controller } from '../admin/admin-p2.controller';
import {
  extractWebhookForwardHeaders,
  PublicWebhooksController,
} from '../webhooks/public-webhooks.controller';
import {
  AuthProxyService,
  StorefrontAuthBffController,
} from '../auth/auth-bff.controller';

function createMockBffConfig(): BffConfig {
  return {
    serviceName: '@atelier/bff',
    port: 4000,
    nodeEnv: 'test',
    corsAllowedOrigins: [...DEFAULT_CSRF_ORIGINS],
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

function makeJwtUser(overrides: Partial<JwtAccessPayload> = {}): JwtAccessPayload {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: '11111111-1111-4111-8111-111111111111',
    email: 'admin@atelier.vn',
    roles: [Role.SUPER_ADMIN],
    permissions: [],
    supplierId: null,
    loyaltyTier: 'MEMBER',
    mfaVerified: true,
    permissionVersion: 1,
    jti: 'jti-001',
    iat: now - 10,
    exp: now + 900,
    ...overrides,
  };
}

describe('2-Portal RBAC Permission Matrix (5 Active Login Roles + SUPPLIER Hard-Blocked)', () => {
  it('enforces exact 2-portal access matrix and hard-blocks SUPPLIER while preserving display labels', () => {
    expect(canAccessPortal(Role.SUPER_ADMIN, Portal.ADMIN_PORTAL)).toBe(true);
    expect(canAccessPortal(Role.CATALOG_AI_OPERATOR, Portal.ADMIN_PORTAL)).toBe(true);
    expect(canAccessPortal(Role.WAREHOUSE_MANAGER, Portal.ADMIN_PORTAL)).toBe(true);
    expect(canAccessPortal(Role.ORDER_STAFF, Portal.ADMIN_PORTAL)).toBe(true);
    expect(canAccessPortal(Role.SUPPLIER, Portal.ADMIN_PORTAL)).toBe(false);
    expect(canAccessPortal(Role.CUSTOMER, Portal.ADMIN_PORTAL)).toBe(false);

    // Architecture v9.0: Partner Portal (:3002) removed & SUPPLIER blocked from all portals
    expect(canAccessPortal(Role.SUPPLIER, Portal.PARTNER_PORTAL)).toBe(false);
    expect(canAccessPortal(Role.SUPPLIER, Portal.STOREFRONT)).toBe(false);
    expect(canAccessPortal(Role.SUPER_ADMIN, Portal.PARTNER_PORTAL)).toBe(false);
    expect(canAccessPortal(Role.CUSTOMER, Portal.PARTNER_PORTAL)).toBe(false);
    expect(canAccessPortal(Role.WAREHOUSE_MANAGER, Portal.PARTNER_PORTAL)).toBe(false);

    expect(ACTIVE_LOGIN_ROLES).toHaveLength(5);
    expect(ACTIVE_LOGIN_ROLES).not.toContain(Role.SUPPLIER);
    expect(isLoginAllowedForRoles(Role.SUPPLIER)).toBe(false);
    expect(isLoginAllowedForRoles([Role.SUPPLIER])).toBe(false);
    expect(ROLE_DISPLAY_LABELS_VI[Role.SUPPLIER]).toBe('Đối tác Cung ứng');

    for (const role of ACTIVE_LOGIN_ROLES) {
      expect(isLoginAllowedForRoles(role)).toBe(true);
      expect(canAccessPortal(role, Portal.STOREFRONT)).toBe(true);
    }
  });

  it('restricts canReadCostPrice strictly to SUPER_ADMIN and WAREHOUSE_MANAGER', () => {
    expect(canReadCostPrice(Role.SUPER_ADMIN)).toBe(true);
    expect(canReadCostPrice(Role.WAREHOUSE_MANAGER)).toBe(true);
    expect(canReadCostPrice(Role.CATALOG_AI_OPERATOR)).toBe(false);
    expect(canReadCostPrice(Role.ORDER_STAFF)).toBe(false);
    expect(canReadCostPrice(Role.SUPPLIER)).toBe(false);
    expect(canReadCostPrice(Role.CUSTOMER)).toBe(false);
  });

  it('enforces granular permissions per role', () => {
    expect(hasPermission(Role.CATALOG_AI_OPERATOR, Permission.CATALOG_AI_APPROVE)).toBe(true);
    expect(hasPermission(Role.CATALOG_AI_OPERATOR, Permission.INVENTORY_PO_APPROVE)).toBe(false);
    expect(hasPermission(Role.WAREHOUSE_MANAGER, Permission.INVENTORY_GRN_APPROVE)).toBe(true);
    expect(hasPermission(Role.WAREHOUSE_MANAGER, Permission.ORDER_REFUND_APPROVE)).toBe(false);
    expect(hasPermission(Role.ORDER_STAFF, Permission.ORDER_RMA_MANAGE)).toBe(true);
    expect(hasPermission(Role.ORDER_STAFF, Permission.ADMIN_RBAC_MANAGE)).toBe(false);
    expect(hasPermission(Role.SUPPLIER, Permission.SUPPLIER_PO_CONFIRM)).toBe(true);
    expect(hasPermission(Role.CUSTOMER, Permission.CUSTOMER_COPILOT_ACCESS)).toBe(true);
    expect(
      hasAnyPermission([Role.ORDER_STAFF], [Permission.ADMIN_RBAC_MANAGE, Permission.ORDER_MANAGE]),
    ).toBe(true);
  });
});

describe('CsrfOriginGuard', () => {
  const guard = new CsrfOriginGuard(createMockBffConfig());

  it('allows external provider webhooks without Origin or CSRF headers', () => {
    const webhookPaths = [
      '/bff/v1/payments/vnpay/ipn?vnp_TxnRef=TX-1',
      '/bff/v1/payments/momo/ipn',
      '/bff/v1/payments/payos/webhook',
      '/bff/v1/payments/sepay/webhook',
      '/bff/v1/payments/sepay/webhook?source=sepay',
      '/api/v1/payments/sepay/webhook',
      '/api/v1/payments/sepay/webhook?source=sepay',
      '/bff/v1/payments/webhooks/vietqr',
      '/bff/v1/payments/webhooks/sepay',
      '/bff/v1/storefront/payments/webhooks/momo',
      '/bff/v1/storefront/payments/webhooks/sepay',
      '/bff/v1/webhooks/shipping/ghn?token=abc',
    ];

    for (const url of webhookPaths) {
      const ctx = createExecContext({ originalUrl: url, url, headers: {} });
      expect(guard.canActivate(ctx)).toBe(true);
    }
  });

  it('rejects missing Origin, untrusted Origin, invalid Referer, missing CSRF header/cookie, and mismatched tokens', () => {
    const assertCsrfRejected = (req: Partial<AuthenticatedRequest>) => {
      try {
        guard.canActivate(createExecContext(req));
        throw new Error('Expected CSRF rejection');
      } catch (err) {
        expect(err).toBeInstanceOf(HttpException);
        const httpErr = err as HttpException;
        expect(httpErr.getStatus()).toBe(HttpStatus.FORBIDDEN);
        expect((httpErr.getResponse() as { error: { code: string } }).error.code).toBe(
          ErrorCode.CSRF_INVALID,
        );
      }
    };

    // Missing Origin/Referer
    assertCsrfRejected({ url: '/api/v1/admin/orders', headers: {} });

    // Untrusted Origin
    assertCsrfRejected({
      url: '/api/v1/admin/orders',
      headers: { origin: 'https://evil.example.com', 'x-csrf-token': 'tok1', cookie: 'atelier_csrf_token=tok1' },
    });

    // Malformed Referer
    assertCsrfRejected({
      url: '/api/v1/admin/orders',
      headers: { referer: 'not-a-url', 'x-csrf-token': 'tok1', cookie: 'atelier_csrf_token=tok1' },
    });

    // Missing X-CSRF-Token header
    assertCsrfRejected({
      url: '/api/v1/admin/orders',
      headers: { origin: 'http://localhost:3001', cookie: 'atelier_csrf_token=tok1' },
    });

    // Missing cookie
    assertCsrfRejected({
      url: '/api/v1/admin/orders',
      headers: { origin: 'http://localhost:3001', 'x-csrf-token': 'tok1' },
    });

    // Mismatched double-submit token (same length and different length)
    assertCsrfRejected({
      url: '/api/v1/admin/orders',
      headers: {
        origin: 'http://localhost:3001',
        'x-csrf-token': 'token-aaa-111',
        cookie: 'atelier_csrf_token=token-bbb-222',
      },
    });
    assertCsrfRejected({
      url: '/api/v1/admin/orders',
      headers: {
        origin: 'http://localhost:3001',
        'x-csrf-token': 'short',
        cookie: 'atelier_csrf_token=much-longer-token',
      },
    });
  });

  it('allows valid Origin/Referer with matching Double-Submit cookie & header', () => {
    const ctxCookieHeader = createExecContext({
      originalUrl: '/api/v1/admin/orders/cancel',
      headers: {
        origin: 'http://localhost:3001/',
        'x-csrf-token': 'csrf-secret-value-2026',
        cookie: 'other=1; atelier_csrf_token=csrf-secret-value-2026',
      },
    });
    expect(guard.canActivate(ctxCookieHeader)).toBe(true);

    const ctxParsedCookies = createExecContext({
      originalUrl: '/api/v1/storefront/orders',
      headers: {
        referer: 'http://localhost:3000/thanh-toan',
        'x-csrf-token': ['csrf-referer-match'],
      },
      cookies: { atelier_csrf_token: 'csrf-referer-match' },
    } as Partial<AuthenticatedRequest>);
    expect(guard.canActivate(ctxParsedCookies)).toBe(true);
  });
});

describe('AdminPortalGuard & Decorators', () => {
  const config = createMockBffConfig();

  it('registers RequirePermissions and RequireAnyPermission metadata keys', () => {
    class SampleHandler {
      @RequirePermissions(Permission.INVENTORY_PO_APPROVE)
      @RequireAnyPermission(Permission.ORDER_READ, Permission.ORDER_MANAGE)
      handle(): void {
        // noop
      }
    }
    const reflector = new Reflector();
    expect(
      reflector.get<Permission[]>(REQUIRED_PERMISSIONS_METADATA_KEY, SampleHandler.prototype.handle),
    ).toEqual([Permission.INVENTORY_PO_APPROVE]);
    expect(
      reflector.get<Permission[]>(
        REQUIRED_ANY_PERMISSIONS_METADATA_KEY,
        SampleHandler.prototype.handle,
      ),
    ).toEqual([Permission.ORDER_READ, Permission.ORDER_MANAGE]);
  });

  it('enforces authentication, Admin role allowlist, 2FA for SUPER_ADMIN/WAREHOUSE_MANAGER, and per-route permissions', () => {
    const reflector = new Reflector();
    const getAllSpy = vi.spyOn(reflector, 'getAllAndOverride').mockReturnValue(undefined);
    const guard = new AdminPortalGuard(reflector, config);

    // Unauthenticated -> 401
    expect(() => guard.canActivate(createExecContext({ headers: {} }))).toThrow(HttpException);

    // CUSTOMER blocked -> 403
    expect(() =>
      guard.canActivate(createExecContext({ headers: {}, user: makeJwtUser({ roles: [Role.CUSTOMER] }) })),
    ).toThrow(HttpException);

    // SUPPLIER blocked -> 403
    expect(() =>
      guard.canActivate(createExecContext({ headers: {}, user: makeJwtUser({ roles: [Role.SUPPLIER] }) })),
    ).toThrow(HttpException);

    // WAREHOUSE_MANAGER without 2FA -> 403 MFA_REQUIRED
    try {
      guard.canActivate(
        createExecContext({
          headers: {},
          user: makeJwtUser({ roles: [Role.WAREHOUSE_MANAGER], mfaVerified: false }),
        }),
      );
      throw new Error('Expected MFA_REQUIRED');
    } catch (err) {
      expect((err as HttpException).getResponse()).toMatchObject({
        error: { code: ErrorCode.MFA_REQUIRED },
      });
    }

    // ORDER_STAFF allowed without 2FA when permissions match
    expect(
      guard.canActivate(
        createExecContext({
          headers: {},
          user: makeJwtUser({ roles: [Role.ORDER_STAFF], mfaVerified: false }),
        }),
      ),
    ).toBe(true);

    // Missing required ALL permission -> 403
    getAllSpy.mockImplementation((key) =>
      key === REQUIRED_PERMISSIONS_METADATA_KEY ? [Permission.INVENTORY_PO_APPROVE] : undefined,
    );
    expect(() =>
      guard.canActivate(
        createExecContext({
          headers: {},
          user: makeJwtUser({ roles: [Role.ORDER_STAFF], mfaVerified: false }),
        }),
      ),
    ).toThrow(HttpException);

    // SUPER_ADMIN with 2FA passes required permissions
    expect(
      guard.canActivate(
        createExecContext({
          headers: {},
          user: makeJwtUser({ roles: [Role.SUPER_ADMIN], mfaVerified: true }),
        }),
      ),
    ).toBe(true);

    // Missing required ANY permission -> 403
    getAllSpy.mockImplementation((key) =>
      key === REQUIRED_ANY_PERMISSIONS_METADATA_KEY
        ? [Permission.ADMIN_RBAC_MANAGE, Permission.FINANCE_COST_PRICE_READ]
        : undefined,
    );
    expect(() =>
      guard.canActivate(
        createExecContext({
          headers: {},
          user: makeJwtUser({ roles: [Role.CATALOG_AI_OPERATOR], mfaVerified: false }),
        }),
      ),
    ).toThrow(HttpException);
  });
});

describe('JwtVerifierService & JwtAuthGuard', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const publicJwk = { ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid: 'kid-1', use: 'sig', alg: 'RS256' };

  function signRs256Jwt(
    payload: Record<string, unknown>,
    headerOverrides: Record<string, unknown> = {},
  ): string {
    const header = Buffer.from(
      JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'kid-1', ...headerOverrides }),
    ).toString('base64url');
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = crypto
      .sign('RSA-SHA256', Buffer.from(`${header}.${body}`, 'utf8'), privateKey)
      .toString('base64url');
    return `${header}.${body}.${sig}`;
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('verifies RS256 access tokens via JWKS, enforces Redis revocation/lock/permVer checks, and guards routes', async () => {
    const redisStore = new Map<string, string>();
    const mockRedis = {
      getSafe: vi.fn(async (key: string) => redisStore.get(key) ?? null),
    } as unknown as BffRedisService;

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ keys: [publicJwk] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const verifier = new JwtVerifierService(createMockBffConfig(), mockRedis);
    const jwtGuard = new JwtAuthGuard(verifier);

    const userClaims = makeJwtUser();
    const validToken = signRs256Jwt(userClaims as unknown as Record<string, unknown>);

    const req: Partial<AuthenticatedRequest> = {
      headers: { authorization: `Bearer ${validToken}` },
    };
    expect(await jwtGuard.canActivate(createExecContext(req))).toBe(true);
    expect(req.user?.sub).toBe(userClaims.sub);

    // Optional auth returns null when header missing or invalid
    expect(await verifier.verifyRequestOptional({ headers: {} } as AuthenticatedRequest)).toBeNull();
    expect(
      await verifier.verifyRequestOptional({
        headers: { authorization: 'Bearer invalid.token.sig' },
      } as AuthenticatedRequest),
    ).toBeNull();
    expect(
      await verifier.verifyRequestOptional({
        headers: { authorization: `Bearer ${validToken}` },
      } as AuthenticatedRequest),
    ).not.toBeNull();

    // Missing / malformed Authorization header
    await expect(
      verifier.verifyRequest({ headers: {} } as AuthenticatedRequest),
    ).rejects.toBeInstanceOf(HttpException);
    await expect(
      verifier.verifyRequest({ headers: { authorization: 'Bearer   ' } } as AuthenticatedRequest),
    ).rejects.toBeInstanceOf(HttpException);

    // Reject non-RS256 alg
    const hsToken = signRs256Jwt(userClaims as unknown as Record<string, unknown>, { alg: 'HS256' });
    await expect(verifier.verifyAccessToken(hsToken)).rejects.toBeInstanceOf(HttpException);

    // Reject tampered signature
    await expect(verifier.verifyAccessToken(`${validToken.slice(0, -4)}AAAA`)).rejects.toBeInstanceOf(
      HttpException,
    );

    // Reject expired token
    const expiredToken = signRs256Jwt({
      ...userClaims,
      exp: Math.floor(Date.now() / 1000) - 60,
    });
    await expect(verifier.verifyAccessToken(expiredToken)).rejects.toBeInstanceOf(HttpException);

    // Reject locked account in Redis
    redisStore.set(`user:locked:${userClaims.sub}`, '1');
    await expect(verifier.verifyAccessToken(validToken)).rejects.toBeInstanceOf(HttpException);
    redisStore.clear();

    // Reject revoked permissionVersion in Redis
    redisStore.set(`user:perm_ver:${userClaims.sub}`, '2');
    await expect(verifier.verifyAccessToken(validToken)).rejects.toBeInstanceOf(HttpException);
    redisStore.clear();

    // Reject revoked JTI in Redis
    redisStore.set(`revoked_jti:${userClaims.jti}`, '1');
    await expect(verifier.verifyAccessToken(validToken)).rejects.toBeInstanceOf(HttpException);
  });
});

describe('HttpProxyService & Storefront Sanitization', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('scrubs client-injected IDOR headers, forwards correlation/trace headers, and handles timeouts gracefully', async () => {
    const proxy = new HttpProxyService(createMockBffConfig());
    let capturedHeaders: Headers | undefined;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      capturedHeaders = init?.headers as Headers;
      return new Response(JSON.stringify({ ok: true, items: [] }), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'set-cookie': 'atelier_sid=abc; HttpOnly',
        },
      });
    });

    const fakeReq = {
      headers: {
        authorization: 'Bearer abc',
        'x-user-id': 'spoofed-admin-id',
        'x-actor-roles': 'SUPER_ADMIN',
        'x-supplier-id': 'spoofed-sup',
        'x-internal-secret': 'spoofed-secret',
        'x-forwarded-for': '203.0.113.10, 10.0.0.1',
      },
      ip: '127.0.0.1',
    } as unknown as Request;

    const result = await proxy.request<{ ok: boolean }>({
      method: 'POST',
      url: 'http://127.0.0.1:4004/v1/inventory/reserve',
      req: fakeReq,
      body: { skuId: 'sku-1' },
      extraHeaders: { 'x-user-id': 'verified-user-1' },
    });

    expect(result.ok).toBe(true);
    expect(result.status).toBe(200);
    expect(result.body.ok).toBe(true);
    expect(capturedHeaders?.get('x-user-id')).toBe('verified-user-1');
    expect(capturedHeaders?.get('x-actor-roles')).toBeNull();
    expect(capturedHeaders?.get('x-supplier-id')).toBeNull();
    // Client-supplied spoofed secret is scrubbed and replaced with configured secret ONLY for trusted internal upstreams
    expect(capturedHeaders?.get('x-internal-secret')).not.toBe('spoofed-secret');
    expect(capturedHeaders?.get('x-internal-secret')).toBe('internal-secret');
    // Without TRUST_PROXY_CIDRS configured, spoofed X-Forwarded-For is ignored in favor of peer IP
    expect(capturedHeaders?.get('x-forwarded-for')).toBe('127.0.0.1');
    expect(capturedHeaders?.get('traceparent')).toBeTruthy();

    // Untrusted / non-internal URLs must never receive x-internal-secret (client-spoofed value stays scrubbed)
    await proxy.request<{ ok: boolean }>({
      method: 'POST',
      url: 'https://untrusted.example.com/v1/webhook',
      req: fakeReq,
      body: { ping: true },
    });
    expect(capturedHeaders?.get('x-internal-secret')).toBeNull();

    // sendProxyResponse handles JSON, string, and null
    const resMock = {
      setHeader: vi.fn(),
      status: vi.fn().mockReturnThis(),
      type: vi.fn().mockReturnThis(),
      send: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    } as unknown as Response;

    proxy.sendProxyResponse(resMock, result);
    expect(resMock.setHeader).toHaveBeenCalled();
    expect(resMock.json).toHaveBeenCalledWith({ ok: true, items: [] });

    proxy.sendProxyResponse(resMock, { ...result, setCookies: [], body: 'plain' });
    expect(resMock.send).toHaveBeenCalledWith('plain');

    proxy.sendProxyResponse(resMock, { ...result, setCookies: [], body: null });
    expect(resMock.send).toHaveBeenCalled();

    // Downstream timeout returns 504 UPSTREAM_TIMEOUT (distinct from 503 connection failure)
    const abortErr = new Error('The operation was aborted');
    abortErr.name = 'AbortError';
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(abortErr);

    const timeoutRes = await proxy.request({
      method: 'GET',
      url: 'http://127.0.0.1:4004/v1/inventory/health',
    });
    expect(timeoutRes.status).toBe(504);
    expect(timeoutRes.ok).toBe(false);
    expect((timeoutRes.body as { error: { code: string } }).error.code).toBe(
      'UPSTREAM_TIMEOUT',
    );

    // Genuine downstream connection failure returns 503 DEPENDENCY_UNAVAILABLE
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:4004'));

    const errRes = await proxy.request({
      method: 'GET',
      url: 'http://127.0.0.1:4004/v1/inventory/health',
      disableRetry: true,
    });
    expect(errRes.status).toBe(503);
    expect(errRes.ok).toBe(false);
    expect((errRes.body as { error: { code: string } }).error.code).toBe(
      ErrorCode.DEPENDENCY_UNAVAILABLE,
    );
  });

  it('collects raw request body chunks, enforces maxBytes limit, handles stream aborts, and detaches listeners', async () => {
    const okStream = new EventEmitter() as unknown as Request;
    const promise = collectRawRequestBody(okStream, 64);
    okStream.emit('data', Buffer.from('hello '));
    okStream.emit('data', 'atelier');
    okStream.emit('end');
    expect((await promise).toString('utf8')).toBe('hello atelier');
    expect(okStream.listenerCount('data')).toBe(0);
    expect(okStream.listenerCount('end')).toBe(0);
    expect(okStream.listenerCount('error')).toBe(0);
    expect(okStream.listenerCount('aborted')).toBe(0);
    expect(okStream.listenerCount('close')).toBe(0);

    const tooBigStream = Object.assign(new EventEmitter(), { pause: vi.fn() }) as unknown as Request;
    const failPromise = collectRawRequestBody(tooBigStream, 4);
    tooBigStream.emit('data', Buffer.from('123456'));
    await expect(failPromise).rejects.toMatchObject({
      code: 'PAYLOAD_TOO_LARGE',
      message: expect.stringMatching(/exceeds maximum limit/),
    });
    expect(tooBigStream.listenerCount('data')).toBe(0);
    expect(tooBigStream.listenerCount('aborted')).toBe(0);
    expect(tooBigStream.listenerCount('close')).toBe(0);

    const abortedStream = new EventEmitter() as unknown as Request;
    const abortPromise = collectRawRequestBody(abortedStream, 64);
    abortedStream.emit('aborted');
    await expect(abortPromise).rejects.toMatchObject({ code: 'UPLOAD_STREAM_ABORTED' });
    expect(abortedStream.listenerCount('data')).toBe(0);
    expect(abortedStream.listenerCount('close')).toBe(0);

    const closedStream = new EventEmitter() as unknown as Request;
    const closePromise = collectRawRequestBody(closedStream, 64);
    closedStream.emit('close');
    await expect(closePromise).rejects.toMatchObject({ code: 'UPLOAD_STREAM_ABORTED' });
    expect(closedStream.listenerCount('data')).toBe(0);
    expect(closedStream.listenerCount('aborted')).toBe(0);
  });

  it('strips sensitive storefront cost/supplier fields and builds canonical query strings', () => {
    const payload = {
      id: 'spu-1',
      salePriceVnd: 1_990_000,
      costPriceVnd: 750_000,
      giaNhap: 750_000,
      cogs: 750_000,
      supplierId: 'sup-a',
      createdAt: new Date('2026-11-25T00:00:00.000Z'),
      skus: [{ skuCode: 'SKU-1', wholesaleCostVnd: 680_000, price: 1_990_000 }],
    };

    const stripped = stripStorefrontSensitiveFields(payload);
    expect('costPriceVnd' in stripped).toBe(false);
    expect('giaNhap' in stripped).toBe(false);
    expect('cogs' in stripped).toBe(false);
    expect('supplierId' in stripped).toBe(false);
    expect('wholesaleCostVnd' in (stripped.skus[0] as Record<string, unknown>)).toBe(false);
    expect(stripped.salePriceVnd).toBe(1_990_000);
    expect(stripped.createdAt).toBeInstanceOf(Date);

    expect(
      buildCanonicalQueryString({ z: '2', a: ['M', 'S'], empty: '  ', skip: null }),
    ).toBe('a=M&a=S&z=2');
  });

  it('preserves SePay MB Bank (0000000000 / TRYVIBE ATELIER) payment intent and status fields in storefront sanitization', () => {
    const sepayPayload = {
      success: true,
      data: {
        orderCode: 'TX-2026SEPAY01',
        sepayQrImageUrl: 'https://qr.sepay.vn/img?acc=0000000000&bank=MB&amount=1850000&des=TRYVIBE+TX2026SEPAY01&template=compact',
        transferContent: 'TRYVIBE TX2026SEPAY01',
        vietqrProvider: 'SEPAY',
        providerMode: 'LIVE',
        sepaySyncedNow: true,
        bankCode: 'MB',
        bankName: 'MB Bank (Ngân hàng TMCP Quân đội)',
        bankBin: '970422',
        accountNo: '0000000000',
        accountName: 'TRYVIBE ATELIER',
        costPriceVnd: 650_000,
        bankInfo: {
          bankBin: '970422',
          bankCode: 'MB',
          bankName: 'MB Bank (Ngân hàng TMCP Quân đội)',
          accountNo: '0000000000',
          accountName: 'TRYVIBE ATELIER',
        },
      },
    };

    const sanitized = stripStorefrontSensitiveFields(sepayPayload);
    expect('costPriceVnd' in sanitized.data).toBe(false);
    expect(sanitized.data.sepayQrImageUrl).toBe(sepayPayload.data.sepayQrImageUrl);
    expect(sanitized.data.transferContent).toBe('TRYVIBE TX2026SEPAY01');
    expect(sanitized.data.vietqrProvider).toBe('SEPAY');
    expect(sanitized.data.providerMode).toBe('LIVE');
    expect(sanitized.data.sepaySyncedNow).toBe(true);
    expect(sanitized.data.bankCode).toBe('MB');
    expect(sanitized.data.bankBin).toBe('970422');
    expect(sanitized.data.accountNo).toBe('0000000000');
    expect(sanitized.data.accountName).toBe('TRYVIBE ATELIER');
    expect(sanitized.data.bankInfo).toEqual(sepayPayload.data.bankInfo);
  });

  it('forwards SePay Authorization: Apikey and API key headers across /bff/v1 and /api/v1 webhook routes', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const forwardedCalls: Array<{ url: string; headers: Headers; body: string }> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const bodyBytes = init?.body instanceof Uint8Array ? Buffer.from(init.body).toString('utf8') : String(init?.body ?? '');
      forwardedCalls.push({
        url: String(input),
        headers: init?.headers as Headers,
        body: bodyBytes,
      });
      return new Response(JSON.stringify({ success: true, ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const rawJson = JSON.stringify({
      id: 987654,
      gateway: 'MBBank',
      transferType: 'in',
      transferAmount: 1850000,
      content: 'TRYVIBE TX2026SEPAY01',
    });

    const fakeReq = {
      originalUrl: '/bff/v1/payments/sepay/webhook',
      url: '/bff/v1/payments/sepay/webhook',
      ip: '203.0.113.55',
      headers: {
        'content-type': 'application/json',
        authorization: 'Apikey sepay_live_webhook_secret_2026',
        'x-sepay-apikey': 'sepay_alt_key',
        'x-api-key': 'sepay_x_api_key',
        'x-sepay-signature': 'sig-abc',
      },
      rawBody: Buffer.from(rawJson, 'utf8'),
    } as unknown as Request & { rawBody?: Buffer };

    const extracted = extractWebhookForwardHeaders(fakeReq, 'corr-sepay-1', '203.0.113.55');
    expect(extracted.authorization).toBe('Apikey sepay_live_webhook_secret_2026');
    expect(extracted['x-sepay-apikey']).toBe('sepay_alt_key');
    expect(extracted['x-api-key']).toBe('sepay_x_api_key');
    expect(extracted['x-sepay-signature']).toBe('sig-abc');

    const resMock = {
      setHeader: vi.fn(),
      status: vi.fn().mockReturnThis(),
      type: vi.fn().mockReturnThis(),
      send: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    } as unknown as Response;

    const bffWebhookCtrl = new PublicWebhooksController(config, proxy);
    expect(Reflect.getMetadata('path', PublicWebhooksController.prototype.sepayWebhookPost)).toEqual([
      'bff/v1/payments/sepay/webhook',
      'api/v1/payments/sepay/webhook',
    ]);
    await bffWebhookCtrl.sepayWebhookPost(fakeReq, resMock);
    await bffWebhookCtrl.sepayWebhookPost(
      { ...fakeReq, originalUrl: '/api/v1/payments/sepay/webhook', url: '/api/v1/payments/sepay/webhook' } as unknown as Request & { rawBody?: Buffer },
      resMock,
    );

    expect(forwardedCalls).toHaveLength(2);
    for (const call of forwardedCalls) {
      expect(call.url).toBe('http://127.0.0.1:4007/v1/payments/sepay/webhook');
      expect(call.headers.get('authorization')).toBe('Apikey sepay_live_webhook_secret_2026');
      expect(call.headers.get('x-sepay-apikey')).toBe('sepay_alt_key');
      expect(call.headers.get('x-api-key')).toBe('sepay_x_api_key');
      expect(call.headers.get('x-sepay-signature')).toBe('sig-abc');
      expect(call.body).toBe(rawJson);
    }
  });

  it('forwards OAuth2 start & callback with query strings and manual 302 Location without following redirects', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const authProxy = new AuthProxyService(config, proxy);
    const authCtrl = new StorefrontAuthBffController(authProxy);
    expect(Reflect.getMetadata('path', StorefrontAuthBffController)).toEqual([
      'bff/v1/auth',
      'api/v1/auth',
    ]);
    expect(Reflect.getMetadata('path', StorefrontBffController.prototype.getRackCollection)).toEqual([
      'storefront/rack-collection',
      'rack-collection',
    ]);
    expect(Reflect.getMetadata('path', StorefrontBffController.prototype.getProductBySlug)).toEqual([
      'storefront/products/:slug',
      'products/:slug',
    ]);

    const calls: Array<{ url: string; redirect?: string }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      calls.push({ url, redirect: init?.redirect });
      return new globalThis.Response(null, {
        status: 302,
        headers: {
          Location: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=test&state=abc123',
        },
      });
    });

    const resMock = {
      setHeader: vi.fn(),
      status: vi.fn().mockReturnThis(),
      type: vi.fn().mockReturnThis(),
      send: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    } as unknown as Response;

    const startReq = {
      originalUrl: '/bff/v1/auth/oauth/google/start?portal=storefront&returnTo=%2Ftai-khoan',
      url: '/bff/v1/auth/oauth/google/start?portal=storefront&returnTo=%2Ftai-khoan',
      ip: '127.0.0.1',
      headers: {},
    } as unknown as Request;

    await authCtrl.oauthStart('google', startReq, resMock);

    const callbackReq = {
      originalUrl: '/api/v1/auth/oauth/google/callback?code=4%2Fabc&state=xyz999',
      url: '/api/v1/auth/oauth/google/callback?code=4%2Fabc&state=xyz999',
      ip: '127.0.0.1',
      headers: {},
    } as unknown as Request;

    await authCtrl.oauthCallback('google', callbackReq, resMock);

    expect(calls).toHaveLength(2);
    expect(calls[0]?.url).toBe(
      'http://127.0.0.1:4001/v1/auth/oauth/google/start?portal=storefront&returnTo=%2Ftai-khoan',
    );
    expect(calls[0]?.redirect).toBe('manual');
    expect(calls[1]?.url).toBe(
      'http://127.0.0.1:4001/v1/auth/oauth/google/callback?code=4%2Fabc&state=xyz999',
    );
    expect(calls[1]?.redirect).toBe('manual');

    expect(resMock.setHeader).toHaveBeenCalledWith(
      'Location',
      'https://accounts.google.com/o/oauth2/v2/auth?client_id=test&state=abc123',
    );
    expect(resMock.status).toHaveBeenCalledWith(302);
  });
});

describe('Tri-Engine Zero-Trust VTON Contracts, Capabilities Proxy & Shield 4 (PrivacyConsentAndRoomAuthGuard)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function createResMock() {
    let statusCode = 200;
    let jsonPayload: unknown = null;
    const headers: Record<string, unknown> = {};
    const res = {
      setHeader: vi.fn((k: string, v: unknown) => {
        headers[k.toLowerCase()] = v;
      }),
      status: vi.fn((code: number) => {
        statusCode = code;
        return res;
      }),
      type: vi.fn().mockReturnThis(),
      send: vi.fn((payload: unknown) => {
        jsonPayload = payload;
        return res;
      }),
      json: vi.fn((payload: unknown) => {
        jsonPayload = payload;
        return res;
      }),
    } as unknown as Response;
    return {
      res,
      getStatus: () => statusCode,
      getBody: () => jsonPayload,
      getHeader: (k: string) => headers[k.toLowerCase()],
    };
  }

  it('validates Tri-Engine VTON contract helpers (requiresFullBodyFraming & sanitized MinIO URL guard)', () => {
    expect(requiresFullBodyFraming(TryOnGarmentCategory.OVERALL)).toBe(true);
    expect(requiresFullBodyFraming(TryOnGarmentCategory.LOWER)).toBe(true);
    expect(requiresFullBodyFraming(TryOnGarmentCategory.UPPER)).toBe(false);
    expect(requiresFullBodyFraming(TryOnGarmentCategory.NONE)).toBe(false);

    expect(
      isSanitizedTryOnResultUrl('http://127.0.0.1:9000/atelier-private-tryon/result-1.webp?X-Amz-Expires=900'),
    ).toBe(true);
    expect(isSanitizedTryOnResultUrl('https://v3.fal.media/files/leak.png')).toBe(false);
    expect(isSanitizedTryOnResultUrl('https://yisol-idm-vton.hf.space/file=tmp.png')).toBe(false);
    expect(isSanitizedTryOnResultUrl('https://cdn.fashn.ai/output.jpg')).toBe(false);

    const accepts = (url: string) => SanitizedMinioPresignedUrlSchema.safeParse(url).success;
    expect(accepts('/bff/v1/tryon/jobs/job-1/image')).toBe(true);
    expect(accepts('https://v3.fal.media/files/leak.png')).toBe(false);
    expect(accepts('//v3.fal.media/files/leak.png')).toBe(false);
  });

  it('proxies GET /bff/v1/storefront/tryon/capabilities and falls back to UNCONFIGURED (never OFFLINE_LOCAL_3D) when offline', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const jwtVerifier = {
      verifyRequestOptional: vi.fn().mockResolvedValue(null),
    } as unknown as JwtVerifierService;
    const ctrl = new StorefrontCommerceTryOnController(config, proxy, jwtVerifier);

    // 1. Live upstream capabilities response
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new globalThis.Response(
        JSON.stringify({
          success: true,
          data: {
            activeTier: TryOnProviderTier.TIER1_ZEROGPU_FREE,
            realtimeVideoAvailable: false,
            hdImageVtonAvailable: true,
            activeProviders: ['fashn-ai/fashn-vton-1-5'],
            maxStreamSeconds: 40,
            retentionSeconds: 900,
            requiresPrivacyConsent: true,
            securityShieldsActive: [...TRYON_ZERO_TRUST_SHIELDS],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    const liveRes = createResMock();
    await ctrl.getTryOnCapabilities(
      { headers: {}, ip: '127.0.0.1' } as unknown as AuthenticatedRequest,
      liveRes.res,
    );
    expect(liveRes.getStatus()).toBe(200);
    const liveBody = liveRes.getBody() as Record<string, unknown>;
    expect(TryOnCapabilitiesSchema.parse(liveBody).activeTier).toBe(
      TryOnProviderTier.TIER1_ZEROGPU_FREE,
    );
    expect(TryOnCapabilitiesSchema.parse(liveBody.data).securityShieldsActive).toHaveLength(5);

    // 2. Offline ai-tryon fallback MUST return UNCONFIGURED, never OFFLINE_LOCAL_3D
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNREFUSED'));
    const offlineRes = createResMock();
    await ctrl.getTryOnCapabilities(
      { headers: {}, ip: '127.0.0.1' } as unknown as AuthenticatedRequest,
      offlineRes.res,
    );
    expect(offlineRes.getStatus()).toBe(200);
    const offlineBody = offlineRes.getBody() as Record<string, unknown>;
    const parsedOffline = TryOnCapabilitiesSchema.parse(offlineBody);
    expect(parsedOffline.activeTier).toBe(TryOnProviderTier.UNCONFIGURED);
    expect(parsedOffline.activeTier).not.toBe('OFFLINE_LOCAL_3D');
    expect(parsedOffline.requiresPrivacyConsent).toBe(true);
    expect(parsedOffline.maxStreamSeconds).toBe(40);
    expect(parsedOffline.retentionSeconds).toBe(900);
    expect(parsedOffline.securityShieldsActive).toHaveLength(5);
  });

  it('enforces Shield 4 PrivacyConsentAndRoomAuthGuard for both JSON and multipart/form-data requests', async () => {
    const config = createMockBffConfig();
    const guard = new PrivacyConsentAndRoomAuthGuard(config);

    const assertRejected400 = async (req: Partial<BufferedTryOnRequest>) => {
      try {
        await guard.canActivate(createExecContext(req));
        throw new Error('Expected PRIVACY_CONSENT_REQUIRED 400');
      } catch (err) {
        expect(err).toBeInstanceOf(HttpException);
        const httpErr = err as HttpException;
        expect(httpErr.getStatus()).toBe(HttpStatus.BAD_REQUEST);
        const body = httpErr.getResponse() as {
          code: string;
          error: { code: string };
        };
        expect(body.error.code).toBe(ErrorCode.PRIVACY_CONSENT_REQUIRED);
        expect(body.code).toBe(ErrorCode.PRIVACY_CONSENT_REQUIRED);
      }
    };

    // JSON rejections
    await assertRejected400({
      headers: { 'content-type': 'application/json' },
      body: { privacyConsent: false, garments: [] },
    });
    await assertRejected400({
      headers: { 'content-type': 'application/json' },
      body: { garments: [] },
    });
    await assertRejected400({
      headers: { 'content-type': 'application/json' },
      body: { privacyConsent: 'true' },
    });

    // JSON acceptance
    expect(
      await guard.canActivate(
        createExecContext({
          headers: { 'content-type': 'application/json' },
          body: { privacyConsent: true, garments: [] },
        }),
      ),
    ).toBe(true);

    // Multipart/form-data streamed payload with privacyConsent='true' -> ALLOWED & cached
    const boundary = '----TryVibeBoundary999';
    const buildMultipart = (consentVal?: string) => {
      const parts: string[] = [];
      if (consentVal !== undefined) {
        parts.push(
          `--${boundary}\r\nContent-Disposition: form-data; name="privacyConsent"\r\n\r\n${consentVal}\r\n`,
        );
      }
      parts.push(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="user.jpg"\r\nContent-Type: image/jpeg\r\n\r\n\xff\xd8\xffFAKEJPG\r\n--${boundary}--\r\n`,
      );
      return Buffer.from(parts.join(''), 'latin1');
    };

    const validStream = Object.assign(new EventEmitter(), {
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      readableEnded: false,
    }) as unknown as BufferedTryOnRequest;
    const validGuardPromise = guard.canActivate(createExecContext(validStream));
    validStream.emit('data', buildMultipart('true'));
    validStream.emit('end');
    expect(await validGuardPromise).toBe(true);
    expect(validStream._collectedRawBody).toBeInstanceOf(Buffer);

    // Multipart/form-data with privacyConsent='false' -> REJECTED 400
    const falseStream = Object.assign(new EventEmitter(), {
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      readableEnded: false,
    }) as unknown as BufferedTryOnRequest;
    const falseGuardPromise = assertRejected400(falseStream);
    falseStream.emit('data', buildMultipart('false'));
    falseStream.emit('end');
    await falseGuardPromise;

    // Multipart/form-data without privacyConsent field -> REJECTED 400
    const missingStream = Object.assign(new EventEmitter(), {
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      readableEnded: false,
    }) as unknown as BufferedTryOnRequest;
    const missingGuardPromise = assertRejected400(missingStream);
    missingStream.emit('data', buildMultipart(undefined));
    missingStream.emit('end');
    await missingGuardPromise;

    // Controller defense-in-depth: synthesize & jobs reject privacyConsent=false without calling upstream
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const proxy = new HttpProxyService(config);
    const jwtVerifier = {
      verifyRequestOptional: vi.fn().mockResolvedValue(null),
    } as unknown as JwtVerifierService;
    const ctrl = new StorefrontCommerceTryOnController(config, proxy, jwtVerifier);

    const synthRes = createResMock();
    await ctrl.synthesizeTryOn(
      { privacyConsent: false, garments: [] },
      {
        headers: { 'content-type': 'application/json' },
        body: { privacyConsent: false, garments: [] },
        ip: '127.0.0.1',
      } as unknown as BufferedTryOnRequest,
      synthRes.res,
    );
    expect(synthRes.getStatus()).toBe(400);
    expect((synthRes.getBody() as { error: { code: string } }).error.code).toBe(
      ErrorCode.PRIVACY_CONSENT_REQUIRED,
    );
    expect(fetchSpy).not.toHaveBeenCalled();

    // Controller scrubs raw external AI URLs while keeping TryVibe MinIO presigned URLs
    fetchSpy.mockResolvedValueOnce(
      new globalThis.Response(
        JSON.stringify({
          success: true,
          data: {
            jobId: 'job-123',
            resultUrl: 'https://v3.fal.media/files/raw-external.png',
            sanitizedMinioPresignedUrl:
              'http://127.0.0.1:9000/atelier-private-tryon/job-123.webp?X-Amz-Expires=900',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const jobRes = createResMock();
    await ctrl.getTryOnJob(
      'job-123',
      { headers: {}, ip: '127.0.0.1' } as unknown as AuthenticatedRequest,
      jobRes.res,
    );
    expect(jobRes.getStatus()).toBe(200);
    const jobData = (jobRes.getBody() as { data: Record<string, unknown> }).data;
    expect(jobData.resultUrl).toBeNull();
    expect(jobData.sanitizedMinioPresignedUrl).toBe(
      'http://127.0.0.1:9000/atelier-private-tryon/job-123.webp?X-Amz-Expires=900',
    );
  });

  it('strictly guards Socket.io tryon:* room joins and blocks Guest A from eavesdropping on Guest B', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const mockRedis = {
      getReplayEventsSafe: vi.fn().mockResolvedValue([]),
      pushReplayEventSafe: vi.fn().mockResolvedValue(false),
    } as unknown as BffRedisService;

    const userA = makeJwtUser({
      sub: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      roles: [Role.CUSTOMER],
      mfaVerified: false,
    });
    const userB = makeJwtUser({
      sub: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      roles: [Role.CUSTOMER],
      mfaVerified: false,
    });

    const jwtVerifier = {
      verifyAccessToken: vi.fn(async (token: string) => {
        if (token === 'token-user-a') return userA;
        if (token === 'token-user-b') return userB;
        throw new Error('Invalid JWT');
      }),
    } as unknown as JwtVerifierService;

    const gateway = new RealtimeGateway(config, jwtVerifier, proxy, mockRedis);

    function createMockSocket(opts: {
      id: string;
      auth?: Record<string, unknown>;
      headers?: Record<string, string>;
    }) {
      const join = vi.fn().mockResolvedValue(undefined);
      const emit = vi.fn();
      const socket = {
        id: opts.id,
        data: {},
        handshake: {
          auth: opts.auth ?? {},
          headers: opts.headers ?? {},
          address: '127.0.0.1',
        },
        join,
        emit,
      } as unknown as Socket;
      return { socket, join, emit };
    }

    // Direct owner helper verification
    expect(
      isAuthorizedForTryOnResource(
        { sessionId: 'sess-guest-b', guestSessionId: 'guest-session-BBB' },
        {
          isAuthenticated: true,
          user: null,
          guestSessionId: 'guest-session-AAA',
          isAdmin: false,
          clientIp: '127.0.0.1',
        },
        'sess-guest-b',
      ),
    ).toBe(false);

    // 1. Unauthenticated client attempting to join tryon:sess-guest-b -> BLOCKED
    const anon = createMockSocket({ id: 'sock-anon' });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const anonResult = await gateway.handleTryOnSubscribe(anon.socket, {
      sessionId: 'sess-guest-b',
    });
    expect(anonResult.ok).toBe(false);
    expect(anonResult.error).toContain('FORBIDDEN');
    expect(anon.join).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();

    // 2. Guest A attempting to eavesdrop on Guest B's room -> BLOCKED immediately without upstream call
    const guestA = createMockSocket({
      id: 'sock-guest-a',
      auth: { guestSessionId: 'guest-session-AAA' },
    });
    const eavesdropRes1 = await gateway.handleTryOnSubscribe(guestA.socket, {
      sessionId: 'sess-guest-b',
    });
    expect(eavesdropRes1.ok).toBe(false);
    expect(eavesdropRes1.error).toContain('FORBIDDEN');
    expect(guestA.join).not.toHaveBeenCalled();

    // 3. Defense-in-depth: Guest with X-Guest-Session-Id header -> BLOCKED immediately
    const guestAHeader = createMockSocket({
      id: 'sock-guest-a-hdr',
      headers: { 'X-Guest-Session-Id': 'guest-session-AAA' },
    });
    const eavesdropRes2 = await gateway.handleTryOnSubscribe(guestAHeader.socket, {
      sessionId: 'sess-guest-b',
    });
    expect(eavesdropRes2.ok).toBe(false);
    expect(eavesdropRes2.error).toContain('FORBIDDEN');
    expect(guestAHeader.join).not.toHaveBeenCalled();

    // 4. Zero-Trust Socket.io Policy: Anonymous/guest-only connection (even with matching guestSessionId) -> BLOCKED!
    const guestB = createMockSocket({
      id: 'sock-guest-b',
      auth: { guestSessionId: 'guest-session-BBB' },
    });
    const guestBRes = await gateway.handleTryOnSubscribe(guestB.socket, {
      sessionId: 'sess-guest-b',
    });
    expect(guestBRes.ok).toBe(false);
    expect(guestB.join).not.toHaveBeenCalled();

    // 5. Authenticated User A attempting to join Authenticated User B's room -> BLOCKED
    fetchSpy.mockResolvedValueOnce(
      new globalThis.Response(
        JSON.stringify({
          success: true,
          data: {
            sessionId: 'sess-user-b',
            userId: userB.sub,
            status: 'COMPLETED',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const sockUserA = createMockSocket({
      id: 'sock-user-a',
      auth: { token: 'token-user-a' },
    });
    const crossUserRes = await gateway.handleTryOnSubscribe(sockUserA.socket, {
      sessionId: 'sess-user-b',
    });
    expect(crossUserRes.ok).toBe(false);
    expect(sockUserA.join).not.toHaveBeenCalled();

    // 6. Legitimate Authenticated User B joining own room -> ALLOWED
    fetchSpy.mockResolvedValueOnce(
      new globalThis.Response(
        JSON.stringify({
          success: true,
          data: {
            sessionId: 'sess-user-b',
            userId: userB.sub,
            status: 'COMPLETED',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const sockUserB = createMockSocket({
      id: 'sock-user-b',
      headers: { Authorization: 'Bearer token-user-b' },
    });
    const ownUserRes = await gateway.handleTryOnSubscribe(sockUserB.socket, {
      sessionId: 'sess-user-b',
    });
    expect(ownUserRes.ok).toBe(true);
    expect(ownUserRes.room).toBe('tryon:sess-user-b');
    expect(sockUserB.join).toHaveBeenCalledWith('tryon:sess-user-b');

    // 7. Path-traversal / malformed sessionId rejected immediately
    const badIdRes = await gateway.handleTryOnSubscribe(guestB.socket, {
      sessionId: '../admin:secret',
    });
    expect(badIdRes.ok).toBe(false);
  });
});

describe('P1-P2 BFF Security Hardening Regression Suite', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function createResMock() {
    let statusCode = 200;
    let payloadBody: unknown = null;
    const headers = new Map<string, string>();
    const res = {
      setHeader: vi.fn((k: string, v: unknown) => {
        headers.set(k.toLowerCase(), String(v));
      }),
      status: vi.fn((code: number) => {
        statusCode = code;
        return res;
      }),
      type: vi.fn().mockReturnThis(),
      send: vi.fn((payload: unknown) => {
        payloadBody = payload;
        return res;
      }),
      json: vi.fn((payload: unknown) => {
        payloadBody = payload;
        return res;
      }),
    } as unknown as Response;
    return {
      res,
      getStatus: () => statusCode,
      getBody: () => payloadBody,
      getHeader: (k: string) => headers.get(k.toLowerCase()),
    };
  }

  it('ignores spoofed X-Forwarded-For unless peer is in TRUST_PROXY_CIDRS, picks right-most untrusted hop, enforces new rate-limit tiers, and restricts x-load-test-bypass', async () => {
    // 1. Default (TRUST_PROXY_CIDRS empty): spoofed X-Forwarded-For is completely ignored
    const spoofedReq = {
      headers: { 'x-forwarded-for': '198.51.100.99, 10.0.0.1' },
      socket: { remoteAddress: '::ffff:203.0.113.42' },
    } as unknown as Request;
    expect(extractTrustedClientIp(spoofedReq, [])).toBe('203.0.113.42');

    // 2. Trusted proxy CIDR configured: picks right-most untrusted hop (never spoofed left-most)
    const proxiedReq = {
      headers: { 'x-forwarded-for': '1.2.3.4, 198.51.100.77, 10.9.9.9' },
      socket: { remoteAddress: '10.1.2.3' },
    } as unknown as Request;
    expect(extractTrustedClientIp(proxiedReq, ['10.0.0.0/8', '127.0.0.1/32'])).toBe(
      '198.51.100.77',
    );

    // 3. Untrusted peer cannot spoof even when TRUST_PROXY_CIDRS is configured
    expect(extractTrustedClientIp(spoofedReq, ['10.0.0.0/8'])).toBe('203.0.113.42');

    // 4. TieredRateLimitMiddleware ignores rotating spoofed XFF AND honors new tiers (register, reset-password, oauth/exchange, ai-restyle)
    const mockRedis = {
      incrWithTtlSafe: vi.fn().mockResolvedValue(null),
      getSafe: vi.fn().mockResolvedValue(null),
    } as unknown as BffRedisService;
    const devConfig: BffConfig = {
      ...createMockBffConfig(),
      nodeEnv: 'development',
      trustProxyCidrs: [],
      allowLoadTestBypass: false,
    };
    const middleware = new TieredRateLimitMiddleware(devConfig, mockRedis);

    // x-load-test-bypass: 1 MUST be ignored in development without ALLOW_LOAD_TEST_BYPASS=true
    expect(isLoadTestBypassAllowed(devConfig)).toBe(false);
    expect(isLoadTestBypassAllowed({ nodeEnv: 'production', allowLoadTestBypass: true })).toBe(
      false,
    );
    expect(
      isLoadTestBypassAllowed({
        nodeEnv: 'development',
        appEnv: 'production',
        allowLoadTestBypass: true,
      }),
    ).toBe(false);
    expect(isLoadTestBypassAllowed({ nodeEnv: 'test', appEnv: 'production' })).toBe(false);
    expect(isLoadTestBypassAllowed({ nodeEnv: 'test' })).toBe(true);
    expect(isLoadTestBypassAllowed({ nodeEnv: 'development', allowLoadTestBypass: true })).toBe(
      true,
    );

    // 10 allowed on auth/register even when attacker rotates X-Forwarded-For & sends x-load-test-bypass: 1
    for (let i = 0; i < 10; i += 1) {
      const r = createResMock();
      const next = vi.fn();
      await middleware.use(
        {
          method: 'POST',
          originalUrl: '/bff/v1/auth/register',
          url: '/bff/v1/auth/register',
          headers: {
            'x-forwarded-for': `198.51.100.${i + 1}`,
            'x-load-test-bypass': '1',
          },
          socket: { remoteAddress: '203.0.113.50' },
        } as unknown as Request,
        r.res,
        next,
      );
      expect(next).toHaveBeenCalledTimes(1);
    }
    const blockedRegister = createResMock();
    const blockedNext = vi.fn();
    await middleware.use(
      {
        method: 'POST',
        originalUrl: '/bff/v1/auth/register',
        url: '/bff/v1/auth/register',
        headers: {
          'x-forwarded-for': '198.51.100.250',
          'x-load-test-bypass': '1',
        },
        socket: { remoteAddress: '203.0.113.50' },
      } as unknown as Request,
      blockedRegister.res,
      blockedNext,
    );
    expect(blockedNext).not.toHaveBeenCalled();
    expect(blockedRegister.getStatus()).toBe(429);

    // Verify auth/reset-password (10), auth/oauth/exchange (20), and seasons/:slug/ai-restyle (15) buckets
    for (const [pathname, limit] of [
      ['/api/v1/auth/reset-password', 10],
      ['/bff/v1/auth/oauth/exchange', 20],
      ['/bff/v1/storefront/seasons/xuan-tam-xuan/ai-restyle', 15],
    ] as const) {
      for (let i = 0; i < limit; i += 1) {
        const r = createResMock();
        const next = vi.fn();
        await middleware.use(
          {
            method: 'POST',
            originalUrl: pathname,
            url: pathname,
            headers: {},
            socket: { remoteAddress: '203.0.113.60' },
          } as unknown as Request,
          r.res,
          next,
        );
        expect(next).toHaveBeenCalledTimes(1);
      }
      const blocked = createResMock();
      const nextBlocked = vi.fn();
      await middleware.use(
        {
          method: 'POST',
          originalUrl: pathname,
          url: pathname,
          headers: {},
          socket: { remoteAddress: '203.0.113.60' },
        } as unknown as Request,
        blocked.res,
        nextBlocked,
      );
      expect(nextBlocked).not.toHaveBeenCalled();
      expect(blocked.getStatus()).toBe(429);
    }
  });

  it('scrubs internal upstream URLs from HTTP 503 error messages and forwards x-internal-secret to payment-promo, media-pipeline, and ai-tryon', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);

    // 1. 503 error message must NEVER expose internal ports or /internal/* paths
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    const errRes = await proxy.request({
      method: 'GET',
      url: 'http://127.0.0.1:4007/internal/marketing/home-stage',
      disableRetry: true,
    });
    expect(errRes.status).toBe(503);
    const errMsg = (errRes.body as { error: { message: string } }).error.message;
    expect(errMsg).not.toContain('127.0.0.1');
    expect(errMsg).not.toContain('4007');
    expect(errMsg).not.toContain('/internal/');

    // 2. Consistent x-internal-secret injection for payment-promo, media-pipeline, ai-tryon
    const capturedSecrets: Array<{ url: string; secret: string | null }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      capturedSecrets.push({
        url: String(input),
        secret: (init?.headers as Headers).get('x-internal-secret'),
      });
      return new globalThis.Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    for (const url of [
      'http://127.0.0.1:4007/internal/marketing/kill-switch',
      'http://127.0.0.1:4007/v1/payments/sepay/status/ORD-1',
      'http://127.0.0.1:4003/v1/media/asset-1',
      'http://127.0.0.1:4009/v1/tryon/sessions/sess-1',
    ]) {
      await proxy.request({
        method: 'GET',
        url,
        req: { headers: { 'x-internal-secret': 'attacker-spoof' } } as unknown as Request,
      });
    }

    expect(capturedSecrets).toHaveLength(4);
    for (const item of capturedSecrets) {
      expect(item.secret).toBe(config.internalServiceSecret);
    }
  });

  it('guards POST payments/dev-simulate-webhook with CustomerAuthGuard and forwards authenticated x-user-id + x-internal-secret on GET payments/sepay/status/:orderCode', async () => {
    const devSimGuards = Reflect.getMetadata(
      '__guards__',
      StorefrontCheckoutController.prototype.simulatePaymentWebhook,
    );
    expect(devSimGuards).toContain(CustomerAuthGuard);

    const sepayStatusGuards = Reflect.getMetadata(
      '__guards__',
      StorefrontCheckoutController.prototype.getSePayOrderStatus,
    );
    expect(sepayStatusGuards).toContain(CustomerAuthGuard);

    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const requestSpy = vi.spyOn(proxy, 'request').mockResolvedValue({
      ok: true,
      status: 200,
      contentType: 'application/json',
      rawText: '{}',
      setCookies: [],
      body: { success: true, data: { orderCode: 'ORD-SEPAY-1', paid: false } },
    });
    const customer = makeJwtUser({
      sub: '44444444-4444-4444-8444-444444444444',
      roles: [Role.CUSTOMER],
      mfaVerified: false,
    });
    const jwtVerifier = {
      verifyRequestOptional: vi.fn().mockResolvedValue(customer),
    } as unknown as JwtVerifierService;
    const checkoutCtrl = new StorefrontCheckoutController(config, proxy, jwtVerifier);

    const statusRes = createResMock();
    await checkoutCtrl.getSePayOrderStatus(
      'ORD-SEPAY-1',
      {
        headers: { 'x-user-id': 'spoofed-other-user' },
        user: customer,
        socket: { remoteAddress: '127.0.0.1' },
      } as unknown as AuthenticatedRequest,
      statusRes.res,
    );

    expect(requestSpy).toHaveBeenCalledTimes(1);
    const callArgs = requestSpy.mock.calls[0]?.[0];
    expect(callArgs?.url).toBe('http://127.0.0.1:4007/v1/payments/sepay/status/ORD-SEPAY-1');
    expect(callArgs?.extraHeaders?.['x-user-id']).toBe(customer.sub);
    expect(callArgs?.extraHeaders?.['x-internal-secret']).toBe(config.internalServiceSecret);

    // Also verify GET /bff/v1/payments/sepay/status/:orderCode alias on PublicWebhooksController
    // enforces CustomerAuthGuard, scrubs spoofed x-user-id, and preserves MB Bank 0000000000 / TRYVIBE ATELIER fields
    const aliasGuards = Reflect.getMetadata(
      '__guards__',
      PublicWebhooksController.prototype.getSePayOrderStatus,
    );
    expect(aliasGuards).toContain(CustomerAuthGuard);

    requestSpy.mockResolvedValueOnce({
      ok: true,
      status: 200,
      contentType: 'application/json',
      rawText: '{}',
      setCookies: [],
      body: {
        success: true,
        data: {
          orderCode: 'ORD-SEPAY-1',
          paid: false,
          vietqrProvider: 'SEPAY',
          bankCode: 'MB',
          bankName: 'MB Bank (Ngân hàng TMCP Quân đội)',
          bankBin: '970422',
          accountNo: '0000000000',
          accountName: 'TRYVIBE ATELIER',
          sepayQrImageUrl:
            'https://qr.sepay.vn/img?acc=0000000000&bank=MB&amount=1200000&des=TRYVIBE+ORDSEPAY1&template=compact',
        },
      },
    });
    const publicWebhookCtrl = new PublicWebhooksController(config, proxy);
    const aliasStatusRes = createResMock();
    await publicWebhookCtrl.getSePayOrderStatus(
      'ORD-SEPAY-1',
      {
        headers: { 'x-user-id': 'attacker-spoof-id' },
        user: customer,
        socket: { remoteAddress: '127.0.0.1' },
      } as unknown as AuthenticatedRequest,
      aliasStatusRes.res,
      customer,
    );
    const aliasCallArgs = requestSpy.mock.calls[1]?.[0];
    expect(aliasCallArgs?.url).toBe('http://127.0.0.1:4007/v1/payments/sepay/status/ORD-SEPAY-1');
    expect(aliasCallArgs?.extraHeaders?.['x-user-id']).toBe(customer.sub);
    expect(aliasCallArgs?.extraHeaders?.['x-portal-scope']).toBe('STOREFRONT');
    expect(aliasCallArgs?.extraHeaders?.['x-internal-secret']).toBe(config.internalServiceSecret);
    expect(aliasStatusRes.getBody()).toMatchObject({
      success: true,
      data: {
        vietqrProvider: 'SEPAY',
        bankCode: 'MB',
        bankBin: '970422',
        accountNo: '0000000000',
        accountName: 'TRYVIBE ATELIER',
      },
    });

    // Verify POST /bff/v1/storefront/orders accepts paymentMethod: 'SEPAY' and normalizes it to canonical 'VIETQR'
    requestSpy.mockResolvedValueOnce({
      ok: true,
      status: 201,
      contentType: 'application/json',
      rawText: '{}',
      setCookies: [],
      body: { success: true, data: { orderCode: 'ORD-SEPAY-2' } },
    });
    const orderRes = createResMock();
    await checkoutCtrl.createOrder(
      {
        paymentMethod: 'SEPAY',
        shippingMethod: 'GHN',
        items: [{ skuId: 'sku-1', qty: 1 }],
      },
      {
        headers: {},
        user: customer,
        socket: { remoteAddress: '127.0.0.1' },
      } as unknown as AuthenticatedRequest,
      orderRes.res,
    );
    const orderCallArgs = requestSpy.mock.calls[2]?.[0];
    expect(orderCallArgs?.url).toBe('http://127.0.0.1:4006/v1/orders');
    expect((orderCallArgs?.body as Record<string, unknown>)?.paymentMethod).toBe('VIETQR');

    // Verify Admin SePay config & sync endpoints preserve exact MB Bank metadata and readiness flags
    requestSpy.mockResolvedValueOnce({
      ok: true,
      status: 200,
      contentType: 'application/json',
      rawText: '{}',
      setCookies: [],
      body: {
        success: true,
        data: {
          enabled: true,
          activeVietQrProvider: 'SEPAY',
          mode: 'LIVE',
          bankCode: 'MB',
          bankBin: '970422',
          bankName: 'MB Bank (Ngân hàng TMCP Quân đội)',
          accountNo: '0000000000',
          accountNoMasked: '0000****0000',
          accountName: 'TRYVIBE ATELIER',
          webhookUrl: 'http://localhost:4000/bff/v1/payments/sepay/webhook',
          webhookConfigured: true,
          webhookApiKeyConfigured: true,
          apiTokenConfigured: false,
          autoPollEnabled: true,
        },
      },
    });
    requestSpy.mockResolvedValueOnce({
      ok: true,
      status: 200,
      contentType: 'application/json',
      rawText: '{}',
      setCookies: [],
      body: {
        success: true,
        data: {
          ok: true,
          mode: 'LIVE',
          checkedPendingCount: 1,
          fetchedTransactionsCount: 2,
          settledOrderCodes: ['ORD-SEPAY-1'],
          skippedReason: null,
          syncedAt: '2026-12-06T08:00:00.000Z',
        },
      },
    });

    const adminUser = makeJwtUser({
      sub: '99999999-9999-4999-8999-999999999999',
      roles: [Role.SUPER_ADMIN],
      mfaVerified: true,
    });
    const adminP2Ctrl = new AdminP2Controller(
      config,
      proxy,
      {} as CacheInvalidationService,
      {} as BffRedisService,
      { record: vi.fn() } as never,
    );
    const adminCfgRes = createResMock();
    await adminP2Ctrl.getSePayConfig(
      { headers: {}, socket: { remoteAddress: '127.0.0.1' } } as unknown as Request,
      adminCfgRes.res,
      adminUser,
    );
    expect(adminCfgRes.getBody()).toMatchObject({
      success: true,
      data: {
        bankCode: 'MB',
        bankBin: '970422',
        accountNo: '0000000000',
        accountName: 'TRYVIBE ATELIER',
        webhookConfigured: true,
        apiTokenConfigured: false,
        autoPollEnabled: true,
      },
    });
    const adminSyncRes = createResMock();
    await adminP2Ctrl.syncSePayTransactions(
      {},
      { headers: {}, socket: { remoteAddress: '127.0.0.1' } } as unknown as Request,
      adminSyncRes.res,
      adminUser,
    );
    expect(adminSyncRes.getBody()).toMatchObject({
      success: true,
      data: { ok: true, settledOrderCodes: ['ORD-SEPAY-1'] },
    });
  });

  it('fails closed on upstream 5xx/timeout for Try-On stream ownership in both REST controller and Socket.io gateway, and enforces WS CORS + JWT expiry/roles', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const customer = makeJwtUser({
      sub: '55555555-5555-4555-8555-555555555555',
      roles: [Role.CUSTOMER],
      mfaVerified: false,
    });
    const jwtVerifier = {
      verifyRequestOptional: vi.fn().mockResolvedValue(customer),
      verifyAccessToken: vi.fn(async (token: string) => {
        if (token === 'valid-customer') return customer;
        if (token === 'expired-customer') {
          return makeJwtUser({
            sub: customer.sub,
            roles: [Role.CUSTOMER],
            exp: Math.floor(Date.now() / 1000) - 30,
          });
        }
        if (token === 'supplier-token') {
          return makeJwtUser({
            sub: '66666666-6666-4666-8666-666666666666',
            roles: [Role.SUPPLIER],
          });
        }
        throw new Error('invalid');
      }),
    } as unknown as JwtVerifierService;

    // 1. REST stream/offer fails closed on upstream 500 (never calls /stream/offer)
    const ctrl = new StorefrontCommerceTryOnController(config, proxy, jwtVerifier);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new globalThis.Response(JSON.stringify({ error: 'db down' }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const offerRes = createResMock();
    await ctrl.negotiateTryOnStreamOffer(
      { sessionId: 'sess-500-failclosed', sdp: 'v=0\r\noffer', privacyConsent: true },
      {
        headers: { 'content-type': 'application/json', authorization: 'Bearer valid-customer' },
        body: { sessionId: 'sess-500-failclosed', sdp: 'v=0\r\noffer', privacyConsent: true },
        socket: { remoteAddress: '127.0.0.1' },
      } as unknown as BufferedTryOnRequest,
      offerRes.res,
    );
    expect(offerRes.getStatus()).toBe(503);
    expect(fetchSpy).toHaveBeenCalledTimes(1); // Only the ownership check; /stream/offer was NEVER called

    // 2. Socket.io tryon:stream:start fails closed on upstream 503 timeout
    const mockRedis = {
      getReplayEventsSafe: vi.fn().mockResolvedValue([]),
      pushReplayEventSafe: vi.fn().mockResolvedValue(false),
    } as unknown as BffRedisService;
    const gateway = new RealtimeGateway(config, jwtVerifier, proxy, mockRedis);
    fetchSpy.mockRejectedValue(new Error('ECONNREFUSED'));
    const validSock = {
      id: 'sock-fc-1',
      data: {},
      handshake: { auth: { token: 'valid-customer' }, headers: {}, address: '127.0.0.1' },
      join: vi.fn(),
      emit: vi.fn(),
    } as unknown as Socket;
    const startAck = await gateway.handleTryOnStreamStart(validSock, {
      sessionId: 'sess-timeout-failclosed',
      privacyConsent: true,
    });
    expect(startAck.ok).toBe(false);
    expect(startAck.code).toBe('FORBIDDEN');
    expect(validSock.join).not.toHaveBeenCalled();

    // 3. Socket.io rejects expired JWT and disallowed SUPPLIER role
    const expiredSock = {
      id: 'sock-expired',
      data: {},
      handshake: { auth: { token: 'expired-customer' }, headers: {}, address: '127.0.0.1' },
      join: vi.fn(),
      emit: vi.fn(),
    } as unknown as Socket;
    const expiredSub = await gateway.handleTryOnSubscribe(expiredSock, { sessionId: 'sess-1' });
    expect(expiredSub.ok).toBe(false);

    const supplierSock = {
      id: 'sock-supplier',
      data: {},
      handshake: { auth: { token: 'supplier-token' }, headers: {}, address: '127.0.0.1' },
      join: vi.fn(),
      emit: vi.fn(),
    } as unknown as Socket;
    const supplierSub = await gateway.handleTryOnSubscribe(supplierSock, { sessionId: 'sess-1' });
    expect(supplierSub.ok).toBe(false);

    // 4. Socket.io CORS validator enforces CORS_ALLOWED_ORIGINS and rejects localhost in production
    const prodValidator = createRealtimeCorsOriginValidator(() =>
      resolveCorsAllowedOrigins('https://tryvibe.vn', 'production'),
    );
    const checkOrigin = (origin: string) =>
      new Promise<boolean>((resolve) => {
        prodValidator(origin, (_err, allow) => resolve(Boolean(allow)));
      });
    expect(await checkOrigin('https://tryvibe.vn')).toBe(true);
    expect(await checkOrigin('http://localhost:3000')).toBe(false);
    expect(await checkOrigin('https://evil.example.com')).toBe(false);
  });

  it('forwards ?activeOnly=true on occasions/seasons, strips internal topology from public bootstrap, and detects preview_slot_id on home-stage', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const mockRedis = {
      getSafe: vi.fn().mockResolvedValue(null),
      setSafe: vi.fn().mockResolvedValue(true),
    } as unknown as BffRedisService;
    const cacheInvalidation = {
      invalidateAndRevalidate: vi.fn(),
    } as unknown as CacheInvalidationService;
    const jwtVerifier = {
      verifyRequestOptional: vi.fn().mockResolvedValue(null),
    } as unknown as JwtVerifierService;
    const storefrontSvc = new StorefrontBffService(
      config,
      mockRedis,
      proxy,
      cacheInvalidation,
      jwtVerifier,
    );

    const seenUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      seenUrls.push(url);
      return new globalThis.Response(
        JSON.stringify({ success: true, data: { items: [], featuredProducts: [] } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const occRes = createResMock();
    await storefrontSvc.handleOccasions({ headers: {} } as unknown as Request, occRes.res);
    const seaRes = createResMock();
    await storefrontSvc.handleSeasons({ headers: {} } as unknown as Request, seaRes.res);

    expect(seenUrls).toContain('http://127.0.0.1:4002/v1/catalog/occasions?activeOnly=true');
    expect(seenUrls).toContain('http://127.0.0.1:4002/v1/catalog/seasons?activeOnly=true');

    // Public bootstrap strips servicesStatus & aiTryOnMode and returns honest empty arrays on clean DB (ZERO demo fallbacks)
    const bootRes = createResMock();
    await storefrontSvc.handleBootstrap({ headers: {} } as unknown as Request, bootRes.res);
    const bootParsed = JSON.parse(String(bootRes.getBody())) as {
      data: Record<string, unknown>;
    };
    expect(bootParsed.data.servicesStatus).toBeUndefined();
    expect(
      (bootParsed.data.serviceStatus as Record<string, unknown>).aiTryOnMode,
    ).toBeUndefined();
    expect((bootParsed.data.serviceStatus as Record<string, unknown>).bff).toBe('ok');
    expect((bootParsed.data.serviceStatus as Record<string, unknown>).status).toBe('ok');
    expect(bootParsed.data.degraded).toBe(false);
    expect(bootParsed.data.isEmpty).toBe(true);
    expect(bootParsed.data.brand).toBe('TryVibe · Fashion Store');
    expect(bootParsed.data.rackPreviewCount).toBe(0);
    expect(bootParsed.data.occasions).toEqual([]);
    expect(bootParsed.data.seasonalCollections).toEqual([]);
    expect(bootParsed.data.seasons).toEqual([]);
    expect(bootParsed.data.featuredProducts).toEqual([]);
    expect(bootParsed.data.packagingOptions).toEqual([]);
    const hc = bootParsed.data.homepageCampaign as Record<string, unknown>;
    expect(hc.atelierSteps).toEqual([]);
    expect((hc.finale as Record<string, unknown>).featuredVoices).toEqual([]);
    expect((hc.hero as Record<string, unknown>).posterUrl).toBeNull();
    expect((hc.hero as Record<string, unknown>).videoWebmUrl).toBeNull();
    expect((hc.hero as Record<string, unknown>).videoMp4Url).toBeNull();
    expect(String(bootRes.getBody())).not.toContain('atelier-public/seed');
    expect(String(bootRes.getBody())).not.toContain('Minh Anh');

    // When upstream catalog-lookbook is unreachable, bootstrap reports honest degraded/unavailable + empty arrays
    vi.spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const degradedBootRes = createResMock();
    await storefrontSvc.handleBootstrap(
      { headers: {} } as unknown as Request,
      degradedBootRes.res,
    );
    const degradedParsed = JSON.parse(String(degradedBootRes.getBody())) as {
      data: Record<string, unknown>;
    };
    expect(degradedParsed.data.degraded).toBe(true);
    expect(
      (degradedParsed.data.serviceStatus as Record<string, unknown>).bff,
    ).toBe('degraded');
    expect(
      (degradedParsed.data.serviceStatus as Record<string, unknown>).status,
    ).toBe('unavailable');
    expect(degradedParsed.data.occasions).toEqual([]);
    expect(degradedParsed.data.seasonalCollections).toEqual([]);
    expect(degradedParsed.data.featuredProducts).toEqual([]);
    expect(degradedBootRes.getHeader('cache-control')).toBe('no-store');

    // Home-stage preview mode requires non-empty preview token or ADMIN_PORTAL_ROLES JWT (SEC-13)
    const growthCtrl = new StorefrontStage8GrowthController(config, proxy, mockRedis, jwtVerifier);
    const anonPreviewRes = createResMock();
    await growthCtrl.getStorefrontHomeStage(
      { preview_slot_id: 'slot-draft-1' },
      { headers: {} } as unknown as AuthenticatedRequest,
      anonPreviewRes.res,
    );
    expect(anonPreviewRes.getHeader('x-cache')).toBe('MISS');
    expect(anonPreviewRes.getHeader('x-cache-key')).toBe('storefront:home-stage:live');

    const tokenPreviewRes = createResMock();
    await growthCtrl.getStorefrontHomeStage(
      {
        preview_slot_id: 'slot-draft-1',
        token: 'eyJjYW1wYWlnbklkIjoiMSJ9.aG1hYy12YWxpZC1zaWduYXR1cmUtdG9rZW4',
      },
      { headers: {} } as unknown as AuthenticatedRequest,
      tokenPreviewRes.res,
    );
    expect(tokenPreviewRes.getHeader('x-cache')).toBe('BYPASS');
    expect(tokenPreviewRes.getHeader('cache-control')).toBe('no-store');

    (jwtVerifier.verifyRequestOptional as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      makeJwtUser({ roles: [Role.CATALOG_AI_OPERATOR], mfaVerified: false }),
    );
    const adminPreviewRes = createResMock();
    await growthCtrl.getStorefrontHomeStage(
      { previewSlotId: 'slot-draft-2' },
      { headers: { authorization: 'Bearer admin-op-jwt' } } as unknown as AuthenticatedRequest,
      adminPreviewRes.res,
    );
    expect(adminPreviewRes.getHeader('x-cache')).toBe('BYPASS');
    expect(adminPreviewRes.getHeader('cache-control')).toBe('no-store');
  });

  it('enforces security headers, production secret/CORS fail-closed checks, Redis outage fail-closed for Admin JWT, DLQ redaction, and removes duplicate DELETE media route', async () => {
    // 1. Security headers middleware
    const secMw = createSecurityHeadersMiddleware('production');
    const hdrRes = createResMock();
    const next = vi.fn();
    secMw({} as Request, hdrRes.res, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(hdrRes.getHeader('x-content-type-options')).toBe('nosniff');
    expect(hdrRes.getHeader('x-frame-options')).toBe('DENY');
    expect(hdrRes.getHeader('referrer-policy')).toBe('strict-origin-when-cross-origin');
    expect(hdrRes.getHeader('strict-transport-security')).toContain('max-age=31536000');

    // 2. Production fail-closed default secrets & CORS (both NODE_ENV=production and APP_ENV=production)
    expect(() =>
      assertProductionBffSecrets({
        nodeEnv: 'production',
        internalServiceSecret: DEV_DEFAULT_INTERNAL_SERVICE_SECRET,
        revalidateSecret: DEV_DEFAULT_REVALIDATE_SECRET,
        rabbitmqPassword: DEV_DEFAULT_RABBITMQ_PASSWORD,
      }),
    ).toThrow(/INTERNAL_SERVICE_SECRET.*REVALIDATE_SECRET.*RABBITMQ_PASSWORD/);
    expect(() =>
      assertProductionBffSecrets({
        nodeEnv: 'development',
        appEnv: 'production',
        internalServiceSecret: DEV_DEFAULT_INTERNAL_SERVICE_SECRET,
        revalidateSecret: DEV_DEFAULT_REVALIDATE_SECRET,
        rabbitmqPassword: DEV_DEFAULT_RABBITMQ_PASSWORD,
      }),
    ).toThrow(/INTERNAL_SERVICE_SECRET.*REVALIDATE_SECRET.*RABBITMQ_PASSWORD/);
    expect(() =>
      assertProductionBffSecrets({
        nodeEnv: 'production',
        internalServiceSecret: 'prod-strong-internal-secret-value-2026',
        revalidateSecret: 'prod-strong-revalidate-secret-2026',
        rabbitmqPassword: 'prod-strong-rabbit-pass-2026',
        omnichannelMetaAppSecret: DEV_DEFAULT_OMNICHANNEL_META_APP_SECRET,
        omnichannelMetaVerifyToken: DEV_DEFAULT_OMNICHANNEL_META_VERIFY_TOKEN,
        omnichannelZaloOaSecret: DEV_DEFAULT_OMNICHANNEL_ZALO_OA_SECRET,
        omnichannelShopeePartnerKey: DEV_DEFAULT_OMNICHANNEL_SHOPEE_PARTNER_KEY,
        omnichannelTiktokAppSecret: DEV_DEFAULT_OMNICHANNEL_TIKTOK_APP_SECRET,
      }),
    ).toThrow(
      /OMNICHANNEL_META_APP_SECRET.*OMNICHANNEL_META_VERIFY_TOKEN.*OMNICHANNEL_ZALO_OA_SECRET.*OMNICHANNEL_SHOPEE_PARTNER_KEY.*OMNICHANNEL_TIKTOK_APP_SECRET/,
    );
    expect(resolveCorsAllowedOrigins(undefined, 'production')).toEqual([]);
    expect(
      resolveCorsAllowedOrigins(undefined, 'development', undefined, 'production'),
    ).toEqual([]);
    expect(resolveCorsAllowedOrigins('https://tryvibe.vn, *', 'production')).toEqual([
      'https://tryvibe.vn',
    ]);

    // 3. Admin JWT revocation check fails closed (503) in production when Redis is down
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const publicJwk = {
      ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>),
      kid: 'prod-kid-1',
      use: 'sig',
      alg: 'RS256',
    };
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new globalThis.Response(JSON.stringify({ keys: [publicJwk] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const downRedis = {
      getSafe: vi.fn().mockResolvedValue(null),
      getStrict: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
      isConnected: vi.fn().mockReturnValue(false),
    } as unknown as BffRedisService;
    const prodVerifier = new JwtVerifierService(
      { ...createMockBffConfig(), nodeEnv: 'production' },
      downRedis,
    );
    const adminClaims = makeJwtUser({ roles: [Role.SUPER_ADMIN], mfaVerified: true });
    const hdrB64 = Buffer.from(
      JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'prod-kid-1' }),
    ).toString('base64url');
    const bodyB64 = Buffer.from(JSON.stringify(adminClaims)).toString('base64url');
    const sigB64 = crypto
      .sign('RSA-SHA256', Buffer.from(`${hdrB64}.${bodyB64}`, 'utf8'), privateKey)
      .toString('base64url');
    const adminToken = `${hdrB64}.${bodyB64}.${sigB64}`;

    await expect(prodVerifier.verifyAccessToken(adminToken)).rejects.toMatchObject({
      status: 503,
    });

    // 4. DLQ redaction strips secrets & Layer-5 cost fields
    const redactedDlq = redactDlqPayload({
      orderCode: 'ORD-123',
      costPriceVnd: 550_000,
      weightedAvgCostVnd: 520_000,
      cogs: 500_000,
      workerSecret: 'TOP_SECRET_WORKER',
      authorization: 'Bearer eyJhbGciOiJSUzI1NiJ9.secret',
      nested: {
        internalServiceSecret: 'Atelier_Secret',
        note: 'Failed with Bearer supersecrettoken123',
      },
    }) as Record<string, unknown>;
    expect(redactedDlq.orderCode).toBe('ORD-123');
    expect(redactedDlq.costPriceVnd).toBeUndefined();
    expect(redactedDlq.weightedAvgCostVnd).toBeUndefined();
    expect(redactedDlq.cogs).toBeUndefined();
    expect(redactedDlq.workerSecret).toBeUndefined();
    expect(redactedDlq.authorization).toBeUndefined();
    expect((redactedDlq.nested as Record<string, unknown>).internalServiceSecret).toBeUndefined();
    expect((redactedDlq.nested as Record<string, unknown>).note).toContain('Bearer [REDACTED]');

    // 5. Shadowed duplicate DELETE media/:assetId removed from AdminP2Controller; kept on AdminBffController
    expect('deleteMediaAsset' in AdminP2Controller.prototype).toBe(false);
    expect(typeof AdminBffController.prototype.deleteMediaAsset).toBe('function');
  });
});
