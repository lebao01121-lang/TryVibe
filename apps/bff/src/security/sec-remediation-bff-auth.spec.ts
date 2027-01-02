import 'reflect-metadata';
import { EventEmitter } from 'node:events';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { HttpException, HttpStatus, type ExecutionContext } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BuyerVatType,
  ErrorCode,
  Role,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { Request, Response } from 'express';
import type { Socket } from 'socket.io';
import {
  AuthProxyService,
  CustomerProfileApiController,
  StorefrontAuthBffController,
} from '../auth/auth-bff.controller';
import { STOREFRONT_HOME_STAGE_CACHE_KEY } from '../common/cache-invalidation.service';
import type {
  HttpProxyService,
  ProxyRequestOptions,
  ProxyResponseResult,
} from '../common/http-proxy.service';
import type { BffRedisService } from '../common/redis.service';
import { DEFAULT_CSRF_ORIGINS, type BffConfig } from '../config/env';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { StorefrontCommerceTryOnController } from '../storefront/storefront-commerce-tryon.controller';
import {
  CustomerStage7TaxController,
  StorefrontStage7TaxController,
} from '../storefront/storefront-stage7-tax.controller';
import { StorefrontStage8GrowthController } from '../storefront/storefront-stage8-growth.controller';
import type { AuthenticatedRequest } from './auth-types';
import {
  CsrfOriginGuard,
  CustomerAuthGuard,
  type BufferedTryOnRequest,
} from './guards';
import type { JwtVerifierService } from './jwt-verifier.service';
import {
  normalizeRateLimitPathname,
  TieredRateLimitMiddleware,
} from './rate-limit.middleware';

function createMockBffConfig(overrides: Partial<BffConfig> = {}): BffConfig {
  return {
    serviceName: '@atelier/bff',
    port: 4000,
    nodeEnv: 'production',
    trustProxyCidrs: [],
    allowLoadTestBypass: false,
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
    ollamaMainModel: 'qwen3.5:4b',
    ollamaFastModel: 'qwen3.5:4b',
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

function makeJwtUser(
  role: Role,
  overrides: Partial<JwtAccessPayload> & Record<string, unknown> = {},
): JwtAccessPayload {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: `user-${role.toLowerCase()}-001`,
    email: `${role.toLowerCase()}@tryvibe.vn`,
    roles: [role],
    permissions: [],
    supplierId: null,
    loyaltyTier: 'GOLD',
    mfaVerified: role === Role.SUPER_ADMIN,
    permissionVersion: 1,
    jti: `jti-${role.toLowerCase()}-001`,
    iat: now - 10,
    exp: now + 900,
    ...overrides,
  } as JwtAccessPayload;
}

function createCaptureRes() {
  let statusCode = 200;
  let capturedBody: unknown = null;
  const headers = new Map<string, string>();
  const res = {
    setHeader: vi.fn((k: string, v: unknown) => {
      headers.set(k.toLowerCase(), String(v));
      return res;
    }),
    status: vi.fn((code: number) => {
      statusCode = code;
      return res;
    }),
    type: vi.fn(() => res),
    send: vi.fn((payload: unknown) => {
      capturedBody = payload;
      return res;
    }),
    json: vi.fn((payload: unknown) => {
      capturedBody = payload;
      return res;
    }),
  } as unknown as Response;

  return {
    res,
    getStatus: () => statusCode,
    getBody: () => capturedBody,
    getHeader: (k: string) => headers.get(k.toLowerCase()),
  };
}

function createMockReq(headers: Record<string, string> = {}): AuthenticatedRequest {
  return {
    headers: { ...headers },
    ip: '203.0.113.25',
    socket: { remoteAddress: '203.0.113.25' },
  } as unknown as AuthenticatedRequest;
}

function createStubProxy(
  handler: (opts: ProxyRequestOptions) => Promise<ProxyResponseResult> | ProxyResponseResult,
) {
  const calls: ProxyRequestOptions[] = [];
  const proxy = {
    extractClientIp: vi.fn(() => '203.0.113.25'),
    request: vi.fn(async (opts: ProxyRequestOptions) => {
      calls.push(opts);
      return handler(opts);
    }),
    sendProxyResponse: vi.fn(
      (res: Response, upstream: ProxyResponseResult, transform?: (p: unknown) => unknown) => {
        const finalBody = transform ? transform(upstream.body) : upstream.body;
        res.status(upstream.status).json(finalBody);
      },
    ),
  } as unknown as HttpProxyService;
  return { proxy, calls };
}

function okJson(body: unknown, status = 200): ProxyResponseResult {
  return {
    status,
    ok: status >= 200 && status < 300,
    body,
    rawText: JSON.stringify(body),
    contentType: 'application/json',
    setCookies: [],
  };
}

describe('Wave 1 Security Remediation — SEC-01, SEC-04, SEC-08 & SEC-13', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // ==========================================================================
  // SEC-01: Rate-Limit Path Normalization & /bff/v1/* Alias Parity
  // ==========================================================================
  describe('SEC-01 — TieredRateLimitMiddleware path normalization & /bff/v1/* alias parity', () => {
    it('normalizes duplicate slashes, trailing slashes, and mixed case while keeping trustProxyCidrs: [] anti-spoofing intact', async () => {
      expect(normalizeRateLimitPathname('/api/v1/auth/LOGIN')).toBe('/api/v1/auth/login');
      expect(normalizeRateLimitPathname('/api/v1/auth/login/')).toBe('/api/v1/auth/login');
      expect(normalizeRateLimitPathname('//api///v1//auth/2FA/totp/verify/?x=1')).toBe(
        '/api/v1/auth/2fa/totp/verify',
      );
      expect(normalizeRateLimitPathname('/')).toBe('/');

      const mockRedis = {
        incrWithTtlSafe: vi.fn().mockResolvedValue(null),
        getSafe: vi.fn().mockResolvedValue(null),
      } as unknown as BffRedisService;
      const config = createMockBffConfig({ trustProxyCidrs: [] });
      const middleware = new TieredRateLimitMiddleware(config, mockRedis);

      // 1. Mixed-case & trailing-slash variants share the exact same auth_register (10/60s) bucket
      //    and ignore spoofed rotating X-Forwarded-For headers when trustProxyCidrs is [].
      const registerVariants = [
        '/api/v1/auth/REGISTER',
        '/api/v1/auth/register/',
        '//bff//v1/AUTH/Register///',
        '/bff/v1/storefront/AUTH/register/',
      ];
      for (let i = 0; i < 10; i += 1) {
        const cap = createCaptureRes();
        const next = vi.fn();
        const variant = registerVariants[i % registerVariants.length]!;
        await middleware.use(
          {
            method: 'POST',
            originalUrl: variant,
            url: variant,
            headers: { 'x-forwarded-for': `198.51.100.${i + 1}` },
            socket: { remoteAddress: '203.0.113.88' },
          } as unknown as Request,
          cap.res,
          next,
        );
        expect(next).toHaveBeenCalledTimes(1);
        expect(cap.getHeader('x-ratelimit-limit')).toBe('10');
      }

      const blockedReg = createCaptureRes();
      const blockedRegNext = vi.fn();
      await middleware.use(
        {
          method: 'POST',
          originalUrl: '/api/v1/auth/REGISTER/',
          url: '/api/v1/auth/REGISTER/',
          headers: { 'x-forwarded-for': '198.51.100.250' },
          socket: { remoteAddress: '203.0.113.88' },
        } as unknown as Request,
        blockedReg.res,
        blockedRegNext,
      );
      expect(blockedRegNext).not.toHaveBeenCalled();
      expect(blockedReg.getStatus()).toBe(429);

      // 2. Verify /api/v1/auth/LOGIN, /api/v1/auth/2FA/totp/verify, /bff/v1/orders/lookup,
      //    /bff/v1/seasons/:slug/ai-restyle, and /bff/v1/tryon/sessions all hit their exact buckets.
      const expectedBuckets: ReadonlyArray<{
        method: 'GET' | 'POST';
        url: string;
        limit: string;
      }> = [
        { method: 'POST', url: '/api/v1/auth/LOGIN', limit: '30' },
        { method: 'POST', url: '/api/v1/auth/login/', limit: '30' },
        { method: 'POST', url: '/bff/v1/AUTH/login/', limit: '30' },
        { method: 'POST', url: '/api/v1/auth/2FA/totp/verify/', limit: '20' },
        { method: 'POST', url: '//bff/v1/auth/2FA/email-otp/verify', limit: '20' },
        { method: 'GET', url: '/bff/v1/ORDERS/lookup/?orderCode=TX-1', limit: '30' },
        { method: 'GET', url: '/bff/v1/orders/lookup/receipt-pdf?orderCode=TX-1', limit: '30' },
        { method: 'POST', url: '/bff/v1/SEASONS/xuan-2026/AI-Restyle/', limit: '15' },
        { method: 'POST', url: '/bff/v1/TRYON/sessions/', limit: '30' },
        { method: 'GET', url: '/bff/v1/RECEIPTS/verify/tok.sig/', limit: '60' },
      ];

      for (const [idx, tc] of expectedBuckets.entries()) {
        const cap = createCaptureRes();
        const next = vi.fn();
        await middleware.use(
          {
            method: tc.method,
            originalUrl: tc.url,
            url: tc.url,
            headers: {},
            socket: { remoteAddress: `203.0.113.${100 + idx}` },
          } as unknown as Request,
          cap.res,
          next,
        );
        expect(next).toHaveBeenCalledTimes(1);
        expect(cap.getHeader('x-ratelimit-limit'), `Expected bucket match for ${tc.url}`).toBe(
          tc.limit,
        );
      }
    });
  });

  // ==========================================================================
  // SEC-04: Storefront Surface-Clamping & Pre-2FA SUPER_ADMIN Step-Up Guard
  // ==========================================================================
  describe('SEC-04 — Storefront tax surface-clamping, profile 2FA step-up & Try-On stream ownership', () => {
    it('clamps staff & pre-2FA SUPER_ADMIN to Role.CUSTOMER and blocks cross-owner tax access on Storefront & Customer controllers', async () => {
      const config = createMockBffConfig();
      const victimOwner = makeJwtUser(Role.CUSTOMER, { sub: 'victim-cust-001', mfaVerified: false });
      const orderStaff = makeJwtUser(Role.ORDER_STAFF, { sub: 'staff-order-001', mfaVerified: false });
      const catalogOp = makeJwtUser(Role.CATALOG_AI_OPERATOR, { sub: 'staff-cat-001', mfaVerified: false });
      const warehouseMgr = makeJwtUser(Role.WAREHOUSE_MANAGER, { sub: 'staff-wh-001', mfaVerified: true });
      const preMfaSuperAdmin = makeJwtUser(Role.SUPER_ADMIN, {
        sub: 'super-admin-no2fa',
        mfaVerified: false,
      });
      const verifiedSuperAdmin = makeJwtUser(Role.SUPER_ADMIN, {
        sub: 'super-admin-2fa',
        mfaVerified: true,
      });

      const { proxy, calls } = createStubProxy(async (opts) => {
        if (opts.url.includes('/v1/orders/ORD-VICTIM-01')) {
          return okJson({
            success: true,
            data: {
              id: 'ord-v1',
              orderCode: 'ORD-VICTIM-01',
              userId: victimOwner.sub,
            },
          });
        }
        if (opts.url.includes('/v1/receipts/by-order/ORD-VICTIM-01')) {
          return okJson({
            success: true,
            data: [{ id: 'rcpt-1', receiptNumber: 'BL-2026-000001', orderCode: 'ORD-VICTIM-01' }],
          });
        }
        if (opts.url.includes('/v1/einvoices/by-order/ORD-VICTIM-01')) {
          return okJson({ success: true, data: [] });
        }
        return okJson({ success: false }, 404);
      });

      // 1. CustomerStage7TaxController: ORDER_STAFF, CATALOG_AI_OPERATOR, WAREHOUSE_MANAGER, and pre-2FA SUPER_ADMIN blocked 403
      const customerTaxCtrl = new CustomerStage7TaxController(config, proxy);
      for (const nonBypassCaller of [orderStaff, catalogOp, warehouseMgr, preMfaSuperAdmin]) {
        calls.length = 0;
        const cap = createCaptureRes();
        await customerTaxCtrl.listMyOrderReceipts(
          'ORD-VICTIM-01',
          createMockReq({ 'x-actor-roles': 'SUPER_ADMIN' }),
          cap.res,
          nonBypassCaller,
        );
        expect(cap.getStatus()).toBe(HttpStatus.FORBIDDEN);
        expect(calls).toHaveLength(1);
        expect(calls[0]?.extraHeaders?.['x-actor-roles']).toBe(Role.CUSTOMER);
        expect(calls[0]?.extraHeaders?.['x-user-roles']).toBe(Role.CUSTOMER);

        // E-invoice request mutation also blocked 403 before touching POST /einvoice-request
        calls.length = 0;
        const vatCap = createCaptureRes();
        await customerTaxCtrl.requestMyOrderEInvoice(
          'ORD-VICTIM-01',
          {
            buyerType: BuyerVatType.CORPORATE,
            taxCode: '0109998888',
            companyName: 'Công ty TNHH Thời Trang TryVibe',
            invoiceEmail: 'tax@tryvibe.vn',
          },
          createMockReq(),
          vatCap.res,
          nonBypassCaller,
        );
        expect(vatCap.getStatus()).toBe(HttpStatus.FORBIDDEN);
        expect(calls.some((c) => c.method === 'POST')).toBe(false);
      }

      // 2. StorefrontStage7TaxController: staff & pre-2FA SUPER_ADMIN clamped to CUSTOMER and blocked 403
      let activeUser: JwtAccessPayload | null = null;
      const jwtVerifier = {
        verifyRequestOptional: vi.fn(async () => activeUser),
      } as unknown as JwtVerifierService;
      const storefrontTaxCtrl = new StorefrontStage7TaxController(config, proxy, jwtVerifier);

      for (const nonBypassCaller of [orderStaff, catalogOp, warehouseMgr, preMfaSuperAdmin]) {
        activeUser = nonBypassCaller;
        calls.length = 0;
        const cap = createCaptureRes();
        await storefrontTaxCtrl.listStorefrontOrderReceipts(
          'ORD-VICTIM-01',
          createMockReq({ authorization: 'Bearer staff-or-pre2fa-jwt' }),
          cap.res,
        );
        expect(cap.getStatus()).toBe(HttpStatus.FORBIDDEN);
        expect(calls[0]?.extraHeaders?.['x-actor-roles']).toBe(Role.CUSTOMER);
        expect(calls[0]?.extraHeaders?.['x-user-roles']).toBe(Role.CUSTOMER);
      }

      // 3. Owner CUSTOMER succeeds (clamped to CUSTOMER) AND 2FA-verified SUPER_ADMIN retains bypass
      activeUser = victimOwner;
      calls.length = 0;
      const ownerCap = createCaptureRes();
      await storefrontTaxCtrl.listStorefrontOrderReceipts(
        'ORD-VICTIM-01',
        createMockReq({ authorization: 'Bearer owner-jwt' }),
        ownerCap.res,
      );
      expect(ownerCap.getStatus()).toBe(HttpStatus.OK);
      expect(calls[0]?.extraHeaders?.['x-actor-roles']).toBe(Role.CUSTOMER);

      activeUser = verifiedSuperAdmin;
      calls.length = 0;
      const saCap = createCaptureRes();
      await customerTaxCtrl.listMyOrderReceipts(
        'ORD-VICTIM-01',
        createMockReq(),
        saCap.res,
        verifiedSuperAdmin,
      );
      expect(saCap.getStatus()).toBe(HttpStatus.OK);
      expect(calls[0]?.extraHeaders?.['x-actor-roles']).toBe(Role.SUPER_ADMIN);
    });

    it('enforces self OR (SUPER_ADMIN && mfaVerified === true) on BFF CustomerProfileApiController & auth-customer CustomerController', async () => {
      const config = createMockBffConfig();
      const { proxy, calls } = createStubProxy(async () =>
        okJson({ success: true, data: { user: { id: 'target-user-1' } } }),
      );
      const authProxy = new AuthProxyService(config, proxy);
      const bffProfileCtrl = new CustomerProfileApiController(authProxy, config);

      const ownerUser = makeJwtUser(Role.CUSTOMER, { sub: 'target-user-1', mfaVerified: false });
      const otherCustomer = makeJwtUser(Role.CUSTOMER, { sub: 'other-cust-2', mfaVerified: false });
      const orderStaff = makeJwtUser(Role.ORDER_STAFF, { sub: 'order-staff-1', mfaVerified: false });
      const preMfaAdmin = makeJwtUser(Role.SUPER_ADMIN, { sub: 'admin-pre2fa', mfaVerified: false });
      const verifiedAdmin = makeJwtUser(Role.SUPER_ADMIN, { sub: 'admin-2fa', mfaVerified: true });

      // BFF: Pre-2FA SUPER_ADMIN reading another customer's profile -> 403 MFA_REQUIRED
      const bffPreMfaRes = createCaptureRes();
      await bffProfileCtrl.getCustomerProfile(
        'target-user-1',
        createMockReq() as unknown as Request,
        bffPreMfaRes.res,
        preMfaAdmin,
      );
      expect(bffPreMfaRes.getStatus()).toBe(HttpStatus.FORBIDDEN);
      expect((bffPreMfaRes.getBody() as { error: { code: string } }).error.code).toBe(
        ErrorCode.MFA_REQUIRED,
      );
      expect(calls).toHaveLength(0);

      // BFF: Non-owner ORDER_STAFF & CUSTOMER -> 403 FORBIDDEN
      for (const denied of [otherCustomer, orderStaff]) {
        const deniedRes = createCaptureRes();
        await bffProfileCtrl.getCustomerProfile(
          'target-user-1',
          createMockReq() as unknown as Request,
          deniedRes.res,
          denied,
        );
        expect(deniedRes.getStatus()).toBe(HttpStatus.FORBIDDEN);
        expect((deniedRes.getBody() as { error: { code: string } }).error.code).toBe(
          ErrorCode.FORBIDDEN,
        );
      }
      expect(calls).toHaveLength(0);

      // BFF: Self & 2FA-verified SUPER_ADMIN -> 200 OK
      const selfRes = createCaptureRes();
      await bffProfileCtrl.getCustomerProfile(
        'target-user-1',
        createMockReq() as unknown as Request,
        selfRes.res,
        ownerUser,
      );
      expect(selfRes.getStatus()).toBe(HttpStatus.OK);

      const adminRes = createCaptureRes();
      await bffProfileCtrl.getCustomerProfile(
        'target-user-1',
        createMockReq() as unknown as Request,
        adminRes.res,
        verifiedAdmin,
      );
      expect(adminRes.getStatus()).toBe(HttpStatus.OK);

      // Downstream auth-customer CustomerController: enforces identical 2FA step-up & self check
      let currentDownstreamAuth: JwtAccessPayload = preMfaAdmin;
      const authServiceStub = {
        authenticateRequest: vi.fn(async () => currentDownstreamAuth),
        loadUserSummaryById: vi.fn(async (id: string) => ({
          id,
          email: 'target@tryvibe.vn',
          fullName: 'Target Customer',
          status: 'ACTIVE',
          roles: [Role.CUSTOMER],
          permissions: [],
          permissionVersion: 1,
          mfaEnabled: false,
          supplierId: null,
          loyaltyTier: 'GOLD',
          createdAt: new Date().toISOString(),
        })),
      };
      const customerServiceStub = {
        getBodyProfile: vi.fn(async () => null),
        listAddresses: vi.fn(async () => []),
        getTryOnQuota: vi.fn(async () => ({
          dailyLimit: 10,
          usedToday: 0,
          remainingToday: 10,
          resetAt: new Date().toISOString(),
          loyaltyTier: 'GOLD',
        })),
      };

      const downstreamControllerModuleUrl = pathToFileURL(
        path.resolve(
          __dirname,
          '../../../../services/auth-customer/src/controllers/customer.controller.ts',
        ),
      ).href;
      const downstreamMod = (await import(downstreamControllerModuleUrl)) as {
        CustomerController: new (
          authSvc: unknown,
          custSvc: unknown,
        ) => {
          getCustomerProfileById: (
            userId: string,
            req: Request,
          ) => Promise<{ success: boolean }>;
        };
      };

      const downstreamCtrl = new downstreamMod.CustomerController(
        authServiceStub,
        customerServiceStub,
      );
      await expect(
        downstreamCtrl.getCustomerProfileById('target-user-1', { headers: {} } as Request),
      ).rejects.toMatchObject({
        status: HttpStatus.FORBIDDEN,
        code: ErrorCode.MFA_REQUIRED,
      });

      currentDownstreamAuth = orderStaff;
      await expect(
        downstreamCtrl.getCustomerProfileById('target-user-1', { headers: {} } as Request),
      ).rejects.toMatchObject({
        status: HttpStatus.FORBIDDEN,
        code: ErrorCode.FORBIDDEN,
      });

      currentDownstreamAuth = ownerUser;
      const downstreamSelf = await downstreamCtrl.getCustomerProfileById('target-user-1', {
        headers: {},
      } as Request);
      expect(downstreamSelf.success).toBe(true);

      currentDownstreamAuth = verifiedAdmin;
      const downstreamVerifiedAdmin = await downstreamCtrl.getCustomerProfileById(
        'target-user-1',
        { headers: {} } as Request,
      );
      expect(downstreamVerifiedAdmin.success).toBe(true);
    });

    it('removes CATALOG_AI_OPERATOR and pre-2FA SUPER_ADMIN from Try-On WebRTC stream ownership bypass', async () => {
      const config = createMockBffConfig();
      const ownerUser = makeJwtUser(Role.CUSTOMER, { sub: 'cust-stream-owner', mfaVerified: false });
      const catalogOp = makeJwtUser(Role.CATALOG_AI_OPERATOR, {
        sub: 'cat-op-stream',
        mfaVerified: false,
      });
      const preMfaAdmin = makeJwtUser(Role.SUPER_ADMIN, {
        sub: 'admin-stream-no2fa',
        mfaVerified: false,
      });
      const verifiedAdmin = makeJwtUser(Role.SUPER_ADMIN, {
        sub: 'admin-stream-2fa',
        mfaVerified: true,
      });

      const { proxy } = createStubProxy(async (opts) => {
        if (opts.url.includes('/v1/tryon/sessions/stream-sess-victim')) {
          return okJson({
            success: true,
            data: {
              sessionId: 'stream-sess-victim',
              userId: ownerUser.sub,
            },
          });
        }
        if (opts.url.includes('/v1/tryon/stream/offer')) {
          return okJson(
            {
              ok: false,
              code: 'REMOTE_STREAM_GPU_REQUIRED',
              fallbackMode: 'SELF_HOSTED_OFFLINE_HD',
              streamMaxSeconds: 40,
            },
            503,
          );
        }
        return okJson({ success: false }, 404);
      });

      let currentUser: JwtAccessPayload | null = null;
      const jwtVerifier = {
        verifyRequestOptional: vi.fn(async () => currentUser),
      } as unknown as JwtVerifierService;
      const tryOnCtrl = new StorefrontCommerceTryOnController(config, proxy, jwtVerifier);

      for (const unauthorizedBypassCaller of [catalogOp, preMfaAdmin]) {
        currentUser = unauthorizedBypassCaller;
        const cap = createCaptureRes();
        await tryOnCtrl.negotiateTryOnStreamOffer(
          { sessionId: 'stream-sess-victim', sdp: 'v=0\r\noffer', privacyConsent: true },
          {
            headers: { 'content-type': 'application/json', authorization: 'Bearer token' },
            body: { sessionId: 'stream-sess-victim', sdp: 'v=0\r\noffer', privacyConsent: true },
            ip: '127.0.0.1',
          } as unknown as BufferedTryOnRequest,
          cap.res,
        );
        expect(cap.getStatus()).toBe(HttpStatus.FORBIDDEN);
      }

      // 2FA-verified SUPER_ADMIN passes ownership verification (reaches stream/offer -> 503 GPU fallback)
      currentUser = verifiedAdmin;
      const adminCap = createCaptureRes();
      await tryOnCtrl.negotiateTryOnStreamOffer(
        { sessionId: 'stream-sess-victim', sdp: 'v=0\r\noffer', privacyConsent: true },
        {
          headers: { 'content-type': 'application/json', authorization: 'Bearer admin-2fa' },
          body: { sessionId: 'stream-sess-victim', sdp: 'v=0\r\noffer', privacyConsent: true },
          ip: '127.0.0.1',
        } as unknown as BufferedTryOnRequest,
        adminCap.res,
      );
      expect(adminCap.getStatus()).toBe(503);
    });
  });

  // ==========================================================================
  // SEC-08: Socket.io Live Revocation / Lock / PermVer Re-Check & Expiry Timer
  // ==========================================================================
  describe('SEC-08 — BaseRealtimeGateway live Redis revocation re-check & JWT expiry disconnect timer', () => {
    function createMockSocket(id: string, token: string) {
      const emitter = new EventEmitter();
      const disconnect = vi.fn();
      const join = vi.fn().mockResolvedValue(undefined);
      const emit = vi.fn();
      const socket = Object.assign(emitter, {
        id,
        data: {} as Record<string, unknown>,
        disconnected: false,
        handshake: {
          auth: { token },
          headers: {},
          address: '127.0.0.1',
        },
        disconnect,
        join,
        emit,
      }) as unknown as Socket;
      return { socket, disconnect, join, emit };
    }

    it('re-checks revoked_jti, revoked_family, user:locked, and user:perm_ver on resolveSocketAuth, clears _authPromise, and disconnects socket', async () => {
      const config = createMockBffConfig();
      const redisStore = new Map<string, string>();
      const redis = {
        getSafe: vi.fn(async (key: string) => redisStore.get(key) ?? null),
        getReplayEventsSafe: vi.fn().mockResolvedValue([]),
        pushReplayEventSafe: vi.fn().mockResolvedValue(false),
      } as unknown as BffRedisService;

      const { proxy } = createStubProxy(async (opts) => {
        if (opts.url.includes('/v1/tryon/sessions/')) {
          return okJson({
            success: true,
            data: { sessionId: 'sess-live-1', userId: 'cust-ws-1' },
          });
        }
        return okJson({ success: false }, 404);
      });

      const baseUser = makeJwtUser(Role.CUSTOMER, {
        sub: 'cust-ws-1',
        jti: 'jti-live-1',
        permissionVersion: 3,
        tokenFamilyId: 'fam-live-1',
        mfaVerified: false,
      });

      const jwtVerifier = {
        verifyAccessToken: vi.fn(async () => ({ ...baseUser })),
      } as unknown as JwtVerifierService;

      const gateway = new RealtimeGateway(config, jwtVerifier, proxy, redis);

      const cases: ReadonlyArray<{
        label: string;
        mutateRedis: () => void;
      }> = [
        { label: 'revoked_jti', mutateRedis: () => redisStore.set('revoked_jti:jti-live-1', '1') },
        {
          label: 'revoked_family',
          mutateRedis: () => redisStore.set('revoked_family:fam-live-1', '1'),
        },
        { label: 'user:locked', mutateRedis: () => redisStore.set('user:locked:cust-ws-1', '1') },
        {
          label: 'user:perm_ver mismatch',
          mutateRedis: () => redisStore.set('user:perm_ver:cust-ws-1', '4'),
        },
      ];

      for (const tc of cases) {
        redisStore.clear();
        redisStore.set('user:perm_ver:cust-ws-1', '3');
        const { socket, disconnect } = createMockSocket(`sock-${tc.label}`, 'valid-jwt');

        // 1. Initial subscription succeeds while token is valid
        const initialSub = await gateway.handleTryOnSubscribe(socket, {
          sessionId: 'sess-live-1',
        });
        expect(initialSub.ok, `initial subscribe for ${tc.label}`).toBe(true);
        expect((socket.data as Record<string, unknown>)._authPromise).toBeDefined();

        // 2. Mid-connection revocation/lock/permVer bump in Redis
        tc.mutateRedis();

        // 3. Subsequent message triggers live Redis re-check -> clears _authPromise, disconnects socket, blocks action
        const afterRevoke = await gateway.handleTryOnSubscribe(socket, {
          sessionId: 'sess-live-1',
        });
        expect(afterRevoke.ok, `blocked subscribe after ${tc.label}`).toBe(false);
        expect(disconnect, `disconnect called for ${tc.label}`).toHaveBeenCalledWith(true);
        expect((socket.data as Record<string, unknown>)._authPromise).toBeUndefined();
      }

      await gateway.onModuleDestroy();
    });

    it('schedules per-socket exp disconnect timer on connection and clears it on disconnect', async () => {
      vi.useFakeTimers();
      const nowMs = Date.now();
      const nowSec = Math.floor(nowMs / 1000);

      const config = createMockBffConfig();
      // Minimal Redis mock WITHOUT getSafe to also verify fail-safe behavior when mock methods are absent
      const minimalRedis = {
        getReplayEventsSafe: vi.fn().mockResolvedValue([]),
      } as unknown as BffRedisService;
      const { proxy } = createStubProxy(async () => okJson({ success: true }));

      const shortLivedUser = makeJwtUser(Role.CUSTOMER, {
        sub: 'cust-exp-timer',
        exp: nowSec + 5,
        mfaVerified: false,
      });
      const jwtVerifier = {
        verifyAccessToken: vi.fn(async () => shortLivedUser),
      } as unknown as JwtVerifierService;

      const gateway = new RealtimeGateway(config, jwtVerifier, proxy, minimalRedis);

      // 1. Socket 1 stays connected -> automatically disconnected when exp elapses at t=5s
      const sock1 = createMockSocket('sock-exp-1', 'short-jwt');
      gateway.handleConnection(sock1.socket);
      await vi.advanceTimersByTimeAsync(10);
      expect(sock1.disconnect).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(4_995);
      expect(sock1.disconnect).toHaveBeenCalledWith(true);

      // 2. Socket 2 disconnects early at t=2s -> timer cleared cleanly, disconnect() not fired later
      const freshNowSec = Math.floor(Date.now() / 1000);
      const user2 = makeJwtUser(Role.CUSTOMER, {
        sub: 'cust-exp-early',
        exp: freshNowSec + 10,
        mfaVerified: false,
      });
      (jwtVerifier.verifyAccessToken as ReturnType<typeof vi.fn>).mockResolvedValueOnce(user2);

      const sock2 = createMockSocket('sock-exp-2', 'short-jwt-2');
      gateway.handleConnection(sock2.socket);
      await vi.advanceTimersByTimeAsync(10);
      gateway.handleDisconnect(sock2.socket);

      await vi.advanceTimersByTimeAsync(15_000);
      expect(sock2.disconnect).not.toHaveBeenCalled();

      await gateway.onModuleDestroy();
    });
  });

  // ==========================================================================
  // SEC-13: Vision/Scan CustomerAuthGuard & /home-stage Preview Cache-Bypass Guard
  // ==========================================================================
  describe('SEC-13 — CustomerAuthGuard on Try-On Vision/Scan & /home-stage preview cache-bypass guard', () => {
    it('attaches CustomerAuthGuard to POST tryon/vision-inspect and POST tryon/scan-garment-set', () => {
      const getGuards = (target: object): unknown[] =>
        (Reflect.getMetadata('__guards__', target) as unknown[] | undefined) ?? [];

      expect(
        getGuards(StorefrontCommerceTryOnController.prototype.inspectTryOnVision),
      ).toContain(CustomerAuthGuard);
      expect(
        getGuards(StorefrontCommerceTryOnController.prototype.scanMultiLayerGarmentSet),
      ).toContain(CustomerAuthGuard);
    });

    it('serves cached live /home-stage when anonymous callers send preview query params without preview token or Admin JWT, while allowing token or Admin JWT preview', async () => {
      const config = createMockBffConfig();
      const cacheMap = new Map<string, string>();
      cacheMap.set(
        STOREFRONT_HOME_STAGE_CACHE_KEY,
        JSON.stringify({
          success: true,
          data: { isPreview: false, activeSlot: { id: 'slot-live-cached' } },
        }),
      );
      const redis = {
        getSafe: vi.fn(async (key: string) => cacheMap.get(key) ?? null),
        setSafe: vi.fn(async (key: string, val: string) => {
          cacheMap.set(key, val);
          return true;
        }),
      } as unknown as BffRedisService;

      const { proxy, calls } = createStubProxy(async () =>
        okJson({
          success: true,
          data: { isPreview: true, activeSlot: { id: 'slot-preview-draft' } },
        }),
      );

      let optionalUser: JwtAccessPayload | null = null;
      const jwtVerifier = {
        verifyRequestOptional: vi.fn(async () => optionalUser),
      } as unknown as JwtVerifierService;

      const ctrl = new StorefrontStage8GrowthController(config, proxy, redis, jwtVerifier);

      // 1. Anonymous caller sending preview_slot_id & at WITHOUT token -> served from live Redis cache!
      const anonRes = createCaptureRes();
      await ctrl.getStorefrontHomeStage(
        { preview_slot_id: 'slot-draft-attack', at: '2099-01-01T00:00:00.000Z' },
        createMockReq(),
        anonRes.res,
      );
      expect(anonRes.getStatus()).toBe(200);
      expect(anonRes.getHeader('x-cache')).toBe('HIT');
      expect(anonRes.getHeader('x-cache-key')).toBe(STOREFRONT_HOME_STAGE_CACHE_KEY);
      expect(calls).toHaveLength(0);

      // 2. Authenticated CUSTOMER (non-admin) sending preview_slot_id WITHOUT token -> also served from live cache!
      optionalUser = makeJwtUser(Role.CUSTOMER, { mfaVerified: false });
      const custRes = createCaptureRes();
      await ctrl.getStorefrontHomeStage(
        { preview_slot_id: 'slot-draft-attack' },
        createMockReq({ authorization: 'Bearer customer-jwt' }),
        custRes.res,
      );
      expect(custRes.getHeader('x-cache')).toBe('HIT');
      expect(calls).toHaveLength(0);

      // 3. Valid non-empty preview token -> bypasses cache and forwards preview query
      optionalUser = null;
      const tokenPreviewRes = createCaptureRes();
      await ctrl.getStorefrontHomeStage(
        {
          preview_slot_id: 'slot-preview-draft',
          preview_token: 'eyJjYW1wYWlnbklkIjoiMSJ9.aG1hYy12YWxpZC1zaWduYXR1cmUtdG9rZW4',
        },
        createMockReq(),
        tokenPreviewRes.res,
      );
      expect(tokenPreviewRes.getHeader('x-cache')).toBe('BYPASS');
      expect(tokenPreviewRes.getHeader('cache-control')).toBe('no-store');
      expect(calls).toHaveLength(1);

      // 4. Authenticated ADMIN_PORTAL_ROLES user (e.g. CATALOG_AI_OPERATOR) -> bypasses cache for preview
      optionalUser = makeJwtUser(Role.CATALOG_AI_OPERATOR, { mfaVerified: false });
      const adminPreviewRes = createCaptureRes();
      await ctrl.getStorefrontHomeStage(
        { preview_slot_id: 'slot-preview-draft' },
        createMockReq({ authorization: 'Bearer admin-op-jwt' }),
        adminPreviewRes.res,
      );
      expect(adminPreviewRes.getHeader('x-cache')).toBe('BYPASS');
      expect(adminPreviewRes.getHeader('cache-control')).toBe('no-store');
      expect(calls).toHaveLength(2);
    });
  });

  // ==========================================================================
  // SEC-AUTH-01 (BFF Edge) & P1-02 (Dev-Tunnel CSRF & Reservation Rate-Limits)
  // ==========================================================================
  describe('SEC-AUTH-01 (BFF Edge) & P1-02 — Dev-Tunnel CsrfOriginGuard + Reservation Rate-Limit Buckets', () => {
    it('[SEC-AUTH-01] rejects pre-MFA SUPER_ADMIN on PATCH /api/v1/auth/me/profile at BFF edge with 403 MFA_REQUIRED', async () => {
      const config = createMockBffConfig();
      const { proxy, calls } = createStubProxy(async () =>
        okJson({ success: true, data: {} }),
      );
      const authProxy = new AuthProxyService(config, proxy);
      const apiAuthCtrl = new StorefrontAuthBffController(authProxy);

      const preMfaAdmin = makeJwtUser(Role.SUPER_ADMIN, { mfaVerified: false });
      const resCap = createCaptureRes();
      await apiAuthCtrl.updateMyProfile(
        createMockReq() as unknown as Request,
        resCap.res,
        { email: 'attacker@evil.test', currentPassword: 'ValidPassword123!' },
        preMfaAdmin,
      );
      expect(resCap.getStatus()).toBe(HttpStatus.FORBIDDEN);
      expect((resCap.getBody() as { error: { code: string } }).error.code).toBe(
        ErrorCode.MFA_REQUIRED,
      );
      expect(calls).toHaveLength(0);

      // Verified 2FA SUPER_ADMIN passes edge check and proxies cleanly
      const verifiedAdmin = makeJwtUser(Role.SUPER_ADMIN, { mfaVerified: true });
      const okCap = createCaptureRes();
      await apiAuthCtrl.updateMyProfile(
        createMockReq() as unknown as Request,
        okCap.res,
        { fullName: 'Updated Owner' },
        verifiedAdmin,
      );
      expect(okCap.getStatus()).toBe(HttpStatus.OK);
      expect(calls).toHaveLength(1);
    });

    it('[P1-02] accepts *.devtunnels.ms (:3000/:3001) in CsrfOriginGuard when non-prod, and fails closed in production', () => {
      const makeCtx = (req: Partial<AuthenticatedRequest>): ExecutionContext =>
        ({
          switchToHttp: () => ({
            getRequest: () => req,
            getResponse: () => ({}),
            getNext: () => undefined,
          }),
          getHandler: () => () => undefined,
          getClass: () => class Dummy {},
        }) as unknown as ExecutionContext;

      const devGuard = new CsrfOriginGuard(
        createMockBffConfig({ nodeEnv: 'development', appEnv: '' }),
      );
      const prodGuard = new CsrfOriginGuard(
        createMockBffConfig({ nodeEnv: 'production', appEnv: '' }),
      );
      const appEnvProdGuard = new CsrfOriginGuard(
        createMockBffConfig({ nodeEnv: 'development', appEnv: 'production' }),
      );

      const tunnelPaths = [
        '/api/v1/auth/refresh',
        '/api/v1/auth/logout',
        '/bff/v1/storefront/reservations/in-store',
        '/api/v1/storefront/reservations/in-store/ORD-RSV-123/cancel',
      ];
      for (const pathUrl of tunnelPaths) {
        for (const tunnelOrigin of [
          'https://wvb8pqpr-3000.asse.devtunnels.ms',
          'https://wvb8pqpr-3001.asse.devtunnels.ms',
        ]) {
          const req = {
            originalUrl: pathUrl,
            url: pathUrl,
            headers: {
              origin: tunnelOrigin,
              'x-csrf-token': 'tunnel-csrf-tok',
              cookie: 'atelier_csrf_token=tunnel-csrf-tok',
            },
          };
          expect(devGuard.canActivate(makeCtx(req))).toBe(true);
          expect(() => prodGuard.canActivate(makeCtx(req))).toThrow(HttpException);
          expect(() => appEnvProdGuard.canActivate(makeCtx(req))).toThrow(HttpException);
        }
      }

      // Disallowed devtunnels port (:4000) or evil lookalike suffix MUST still fail in dev
      for (const badOrigin of [
        'https://wvb8pqpr-4000.asse.devtunnels.ms',
        'https://wvb8pqpr-3000.asse.devtunnels.ms.evil.com',
        'http://wvb8pqpr-3000.asse.devtunnels.ms',
      ]) {
        expect(() =>
          devGuard.canActivate(
            makeCtx({
              originalUrl: '/api/v1/auth/refresh',
              url: '/api/v1/auth/refresh',
              headers: {
                origin: badOrigin,
                'x-csrf-token': 'tok',
                cookie: 'atelier_csrf_token=tok',
              },
            }),
          ),
        ).toThrow(HttpException);
      }
    });

    it('[P1-02] enforces strict TieredRateLimitMiddleware buckets on /reservations/in-store create, lookup, and cancel', async () => {
      const mockRedis = {
        incrWithTtlSafe: vi.fn().mockResolvedValue(null),
        getSafe: vi.fn().mockResolvedValue(null),
      } as unknown as BffRedisService;
      const middleware = new TieredRateLimitMiddleware(
        createMockBffConfig({ trustProxyCidrs: [] }),
        mockRedis,
      );

      // 1. Lookup route (limit = 20 / 60s)
      for (let i = 0; i < 20; i += 1) {
        const cap = createCaptureRes();
        const next = vi.fn();
        await middleware.use(
          {
            method: 'GET',
            originalUrl: '/bff/v1/storefront/reservations/in-store/ORD-RSV-20261224-ABCDEF',
            url: '/bff/v1/storefront/reservations/in-store/ORD-RSV-20261224-ABCDEF',
            headers: {},
            socket: { remoteAddress: '203.0.113.150' },
          } as unknown as Request,
          cap.res,
          next,
        );
        expect(next).toHaveBeenCalledTimes(1);
        expect(cap.getHeader('x-ratelimit-limit')).toBe('20');
      }
      const blockedLookup = createCaptureRes();
      const blockedLookupNext = vi.fn();
      await middleware.use(
        {
          method: 'GET',
          originalUrl: '/api/v1/storefront/reservations/in-store/ORD-RSV-20261224-ABCDEF/',
          url: '/api/v1/storefront/reservations/in-store/ORD-RSV-20261224-ABCDEF/',
          headers: {},
          socket: { remoteAddress: '203.0.113.150' },
        } as unknown as Request,
        blockedLookup.res,
        blockedLookupNext,
      );
      expect(blockedLookupNext).not.toHaveBeenCalled();
      expect(blockedLookup.getStatus()).toBe(429);

      // 2. Cancel route (limit = 10 / 60s)
      for (let i = 0; i < 10; i += 1) {
        const cap = createCaptureRes();
        const next = vi.fn();
        await middleware.use(
          {
            method: 'POST',
            originalUrl: '/api/v1/storefront/reservations/in-store/ORD-RSV-20261224-ABCDEF/cancel',
            url: '/api/v1/storefront/reservations/in-store/ORD-RSV-20261224-ABCDEF/cancel',
            headers: {},
            socket: { remoteAddress: '203.0.113.151' },
          } as unknown as Request,
          cap.res,
          next,
        );
        expect(next).toHaveBeenCalledTimes(1);
        expect(cap.getHeader('x-ratelimit-limit')).toBe('10');
      }
      const blockedCancel = createCaptureRes();
      const blockedCancelNext = vi.fn();
      await middleware.use(
        {
          method: 'POST',
          originalUrl: '/bff/v1/storefront/reservations/in-store/ORD-RSV-20261224-ABCDEF/CANCEL/',
          url: '/bff/v1/storefront/reservations/in-store/ORD-RSV-20261224-ABCDEF/CANCEL/',
          headers: {},
          socket: { remoteAddress: '203.0.113.151' },
        } as unknown as Request,
        blockedCancel.res,
        blockedCancelNext,
      );
      expect(blockedCancelNext).not.toHaveBeenCalled();
      expect(blockedCancel.getStatus()).toBe(429);
    });
  });
});
