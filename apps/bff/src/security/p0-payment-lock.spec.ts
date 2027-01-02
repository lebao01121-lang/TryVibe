import 'reflect-metadata';
import { HttpException, HttpStatus } from '@nestjs/common';
import { Role, type JwtAccessPayload } from '@atelier/contracts';
import type { Request, Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CacheInvalidationService } from '../common/cache-invalidation.service';
import { HttpProxyService } from '../common/http-proxy.service';
import type { BffRedisService } from '../common/redis.service';
import {
  DEFAULT_CORS_ORIGINS,
  DEFAULT_CSRF_ORIGINS,
  isPaymentSimulationEnabled,
  loadBffConfig,
  resolveAllowPaymentSimulation,
  type BffConfig,
} from '../config/env';
import {
  STOREFRONT_BOOTSTRAP_CACHE_KEY,
  StorefrontBffService,
} from '../storefront/storefront-bff.controller';
import {
  PAYMENT_SIMULATION_DISABLED_CODE,
  StorefrontCheckoutController,
} from '../storefront/storefront-checkout.controller';
import type { AuthenticatedRequest } from './auth-types';
import type { JwtVerifierService } from './jwt-verifier.service';

const ORIGINAL_NODE_ENV = process.env.NODE_ENV;
const ORIGINAL_APP_ENV = process.env.APP_ENV;
const ORIGINAL_ALLOW_PAYMENT_SIMULATION = process.env.ALLOW_PAYMENT_SIMULATION;
const ORIGINAL_INTERNAL_SECRET = process.env.INTERNAL_SERVICE_SECRET;
const ORIGINAL_GUEST_ORDER_SECRET = process.env.GUEST_ORDER_TOKEN_SECRET;
const ORIGINAL_REVALIDATE_SECRET = process.env.REVALIDATE_SECRET;
const ORIGINAL_RABBITMQ_PASSWORD = process.env.RABBITMQ_PASSWORD;

function restoreEnv(): void {
  const restoreVar = (key: string, value: string | undefined) => {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  };
  restoreVar('NODE_ENV', ORIGINAL_NODE_ENV);
  restoreVar('APP_ENV', ORIGINAL_APP_ENV);
  restoreVar('ALLOW_PAYMENT_SIMULATION', ORIGINAL_ALLOW_PAYMENT_SIMULATION);
  restoreVar('INTERNAL_SERVICE_SECRET', ORIGINAL_INTERNAL_SECRET);
  restoreVar('GUEST_ORDER_TOKEN_SECRET', ORIGINAL_GUEST_ORDER_SECRET);
  restoreVar('REVALIDATE_SECRET', ORIGINAL_REVALIDATE_SECRET);
  restoreVar('RABBITMQ_PASSWORD', ORIGINAL_RABBITMQ_PASSWORD);
}

function createMockBffConfig(overrides: Partial<BffConfig> = {}): BffConfig {
  return {
    serviceName: '@atelier/bff',
    port: 4000,
    nodeEnv: 'development',
    appEnv: '',
    allowPaymentSimulation: true,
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
    rabbitmqPassword: 'strong-test-rabbit-pass',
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
    revalidateSecret: 'strong-revalidate-secret-2026',
    internalServiceSecret: 'strong-internal-secret-2026',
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

function makeCustomerUser(): JwtAccessPayload {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: '11111111-1111-4111-8111-111111111111',
    email: 'khach@tryvibe.vn',
    roles: [Role.CUSTOMER],
    permissions: [],
    supplierId: null,
    loyaltyTier: 'GOLD',
    mfaVerified: false,
    permissionVersion: 1,
    jti: 'jti-paylock-001',
    iat: now - 10,
    exp: now + 900,
  };
}

function createResMock() {
  const headers = new Map<string, string>();
  let statusCode = 200;
  let body: unknown = null;

  const res = {
    setHeader(name: string, value: string) {
      headers.set(name.toLowerCase(), String(value));
      return res;
    },
    status(code: number) {
      statusCode = code;
      return res;
    },
    type(_contentType: string) {
      return res;
    },
    json(payload: unknown) {
      body = payload;
      return res;
    },
    send(payload: unknown) {
      body = payload;
      return res;
    },
  } as unknown as Response;

  return {
    res,
    getStatus: () => statusCode,
    getBody: () => body,
    getHeader: (name: string) => headers.get(name.toLowerCase()),
  };
}

function assertPaymentSimulationForbidden(err: unknown): void {
  expect(err).toBeInstanceOf(HttpException);
  const httpErr = err as HttpException;
  expect(httpErr.getStatus()).toBe(HttpStatus.FORBIDDEN);
  const response = httpErr.getResponse() as {
    statusCode?: number;
    code?: string;
    message?: string;
    success?: boolean;
    error?: { code?: string; message?: string };
  };
  expect(response.statusCode).toBe(HttpStatus.FORBIDDEN);
  expect(response.code).toBe(PAYMENT_SIMULATION_DISABLED_CODE);
  expect(response.success).toBe(false);
  expect(response.error?.code).toBe(PAYMENT_SIMULATION_DISABLED_CODE);
  expect(response.message).toContain('production');
}

describe('P0.5 — Hard-Lock SePay Payment Simulation in Production (BFF)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    restoreEnv();
  });

  it('computes allowPaymentSimulation strictly fail-closed in env config', () => {
    // Production ALWAYS false — even if ALLOW_PAYMENT_SIMULATION=true
    expect(
      resolveAllowPaymentSimulation({
        nodeEnv: 'production',
        appEnv: '',
        allowPaymentSimulationRaw: 'true',
      }),
    ).toBe(false);
    expect(
      resolveAllowPaymentSimulation({
        nodeEnv: 'production',
        appEnv: '',
        allowPaymentSimulationRaw: undefined,
      }),
    ).toBe(false);
    expect(
      resolveAllowPaymentSimulation({
        nodeEnv: 'development',
        appEnv: 'production',
        allowPaymentSimulationRaw: 'true',
      }),
    ).toBe(false);
    expect(
      resolveAllowPaymentSimulation({
        nodeEnv: 'staging',
        appEnv: '',
        allowPaymentSimulationRaw: 'true',
      }),
    ).toBe(false);

    // Development / Test defaults true unless explicitly set to 'false'
    expect(
      resolveAllowPaymentSimulation({
        nodeEnv: 'development',
        appEnv: '',
        allowPaymentSimulationRaw: '',
      }),
    ).toBe(true);
    expect(
      resolveAllowPaymentSimulation({
        nodeEnv: 'test',
        appEnv: '',
        allowPaymentSimulationRaw: '',
      }),
    ).toBe(true);
    expect(
      resolveAllowPaymentSimulation({
        nodeEnv: 'development',
        appEnv: '',
        allowPaymentSimulationRaw: 'false',
      }),
    ).toBe(false);
    expect(
      resolveAllowPaymentSimulation({
        nodeEnv: 'test',
        appEnv: '',
        allowPaymentSimulationRaw: 'false',
      }),
    ).toBe(false);

    // loadBffConfig() honors fail-closed production lock
    process.env.NODE_ENV = 'production';
    process.env.APP_ENV = '';
    process.env.ALLOW_PAYMENT_SIMULATION = 'true';
    process.env.INTERNAL_SERVICE_SECRET = 'prod-strong-internal-secret-value-2026';
    process.env.GUEST_ORDER_TOKEN_SECRET = 'prod-strong-guest-token-secret-2026';
    process.env.REVALIDATE_SECRET = 'prod-strong-revalidate-secret-2026';
    process.env.RABBITMQ_PASSWORD = 'prod-strong-rabbit-pass-2026';
    process.env.REDIS_URL = 'redis://:prod-strong-redis-pass-2026@127.0.0.1:6379';

    const prodLoaded = loadBffConfig();
    expect(prodLoaded.allowPaymentSimulation).toBe(false);
    expect(isPaymentSimulationEnabled(prodLoaded)).toBe(false);
  });

  it('blocks POST /bff/v1/storefront/payments/sepay/simulate with 403 PAYMENT_SIMULATION_DISABLED in NODE_ENV=production with ZERO calls to payment-promo:4007', async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.APP_ENV;

    // Even if config was tampered to allowPaymentSimulation: true, runtime NODE_ENV=production blocks it!
    const config = createMockBffConfig({
      nodeEnv: 'production',
      allowPaymentSimulation: true,
    });
    const proxy = new HttpProxyService(config);
    const requestSpy = vi.spyOn(proxy, 'request');
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const jwtVerifier = {
      verifyRequestOptional: vi.fn().mockResolvedValue(makeCustomerUser()),
    } as unknown as JwtVerifierService;
    const ctrl = new StorefrontCheckoutController(config, proxy, jwtVerifier);

    const req = {
      headers: {},
      user: makeCustomerUser(),
      socket: { remoteAddress: '127.0.0.1' },
    } as unknown as AuthenticatedRequest;
    const { res } = createResMock();

    let thrown: unknown = null;
    try {
      await ctrl.simulateSePayPayment(
        { orderCode: 'ORD-PROD-1', amountVnd: 1_500_000 },
        req,
        res,
      );
    } catch (err) {
      thrown = err;
    }

    assertPaymentSimulationForbidden(thrown);
    expect(requestSpy).toHaveBeenCalledTimes(0);
    expect(fetchSpy).toHaveBeenCalledTimes(0);
  });

  it('blocks POST /bff/v1/storefront/payments/sepay/simulate with 403 PAYMENT_SIMULATION_DISABLED in APP_ENV=production with ZERO calls to payment-promo:4007', async () => {
    process.env.NODE_ENV = 'development';
    process.env.APP_ENV = 'production';

    const config = createMockBffConfig({
      nodeEnv: 'development',
      appEnv: 'production',
      allowPaymentSimulation: true,
    });
    const proxy = new HttpProxyService(config);
    const requestSpy = vi.spyOn(proxy, 'request');
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const jwtVerifier = {
      verifyRequestOptional: vi.fn().mockResolvedValue(makeCustomerUser()),
    } as unknown as JwtVerifierService;
    const ctrl = new StorefrontCheckoutController(config, proxy, jwtVerifier);

    const req = {
      headers: {},
      user: makeCustomerUser(),
      socket: { remoteAddress: '127.0.0.1' },
    } as unknown as AuthenticatedRequest;
    const { res } = createResMock();

    let thrown: unknown = null;
    try {
      await ctrl.simulateSePayPayment(
        { orderCode: 'ORD-APP-PROD-1', amountVnd: 2_000_000 },
        req,
        res,
      );
    } catch (err) {
      thrown = err;
    }

    assertPaymentSimulationForbidden(thrown);
    expect(requestSpy).toHaveBeenCalledTimes(0);
    expect(fetchSpy).toHaveBeenCalledTimes(0);
  });

  it('blocks non-production callers when allowPaymentSimulation is false (both sepay/simulate and dev-simulate-webhook) with 403 and ZERO upstream calls', async () => {
    process.env.NODE_ENV = 'development';
    delete process.env.APP_ENV;

    const config = createMockBffConfig({
      nodeEnv: 'development',
      appEnv: '',
      allowPaymentSimulation: false,
    });
    const proxy = new HttpProxyService(config);
    const requestSpy = vi.spyOn(proxy, 'request');
    const jwtVerifier = {
      verifyRequestOptional: vi.fn().mockResolvedValue(makeCustomerUser()),
    } as unknown as JwtVerifierService;
    const ctrl = new StorefrontCheckoutController(config, proxy, jwtVerifier);

    const req = {
      headers: {},
      user: makeCustomerUser(),
      socket: { remoteAddress: '127.0.0.1' },
    } as unknown as AuthenticatedRequest;

    let sepayErr: unknown = null;
    try {
      await ctrl.simulateSePayPayment({ orderCode: 'ORD-DEV-OFF' }, req, createResMock().res);
    } catch (err) {
      sepayErr = err;
    }
    assertPaymentSimulationForbidden(sepayErr);

    let webhookErr: unknown = null;
    try {
      await ctrl.simulatePaymentWebhook({ orderCode: 'ORD-DEV-OFF' }, req, createResMock().res);
    } catch (err) {
      webhookErr = err;
    }
    assertPaymentSimulationForbidden(webhookErr);

    expect(requestSpy).toHaveBeenCalledTimes(0);
  });

  it('allows POST /bff/v1/storefront/payments/sepay/simulate in development when allowPaymentSimulation is true', async () => {
    process.env.NODE_ENV = 'development';
    delete process.env.APP_ENV;

    const config = createMockBffConfig({
      nodeEnv: 'development',
      appEnv: '',
      allowPaymentSimulation: true,
    });
    const proxy = new HttpProxyService(config);
    const requestSpy = vi.spyOn(proxy, 'request').mockResolvedValue({
      ok: true,
      status: 200,
      contentType: 'application/json',
      rawText: '{"success":true,"data":{"paid":true}}',
      setCookies: [],
      body: { success: true, data: { paid: true } },
    });
    const jwtVerifier = {
      verifyRequestOptional: vi.fn().mockResolvedValue(makeCustomerUser()),
    } as unknown as JwtVerifierService;
    const ctrl = new StorefrontCheckoutController(config, proxy, jwtVerifier);

    const req = {
      headers: {},
      user: makeCustomerUser(),
      socket: { remoteAddress: '127.0.0.1' },
    } as unknown as AuthenticatedRequest;
    const resMock = createResMock();

    await ctrl.simulateSePayPayment(
      { orderCode: 'ORD-DEV-OK', amountVnd: 990_000 },
      req,
      resMock.res,
    );

    expect(requestSpy).toHaveBeenCalledTimes(1);
    expect(requestSpy.mock.calls[0]?.[0]?.url).toBe(
      'http://127.0.0.1:4007/v1/payments/sepay/simulate',
    );
    expect(resMock.getStatus()).toBe(200);
  });

  it('exposes allowPaymentSimulation: false in production and true in development via GET /bff/v1/storefront/bootstrap (and ignores stale cache mismatches)', async () => {
    const cacheInvalidation = {
      invalidateAndRevalidate: vi.fn(),
    } as unknown as CacheInvalidationService;
    const jwtVerifier = {
      verifyRequestOptional: vi.fn().mockResolvedValue(null),
    } as unknown as JwtVerifierService;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      return new globalThis.Response(
        JSON.stringify({
          success: true,
          data: {
            featuredProducts: [],
            categories: [],
            occasions: [],
            seasons: [],
            packagingOptions: [],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    // 1. Development with allowPaymentSimulation: true
    process.env.NODE_ENV = 'development';
    delete process.env.APP_ENV;
    const devConfig = createMockBffConfig({
      nodeEnv: 'development',
      appEnv: '',
      allowPaymentSimulation: true,
    });
    const devRedis = {
      getSafe: vi.fn().mockResolvedValue(null),
      setSafe: vi.fn().mockResolvedValue(undefined),
    } as unknown as BffRedisService;
    const devSvc = new StorefrontBffService(
      devConfig,
      devRedis,
      new HttpProxyService(devConfig),
      cacheInvalidation,
      jwtVerifier,
    );
    const devRes = createResMock();
    await devSvc.handleBootstrap({ headers: {} } as unknown as Request, devRes.res);
    const devParsed = JSON.parse(String(devRes.getBody())) as {
      data: { allowPaymentSimulation: boolean };
    };
    expect(devParsed.data.allowPaymentSimulation).toBe(true);

    // 2. Production with stale Redis cache containing allowPaymentSimulation: true -> MUST bypass stale cache and emit false!
    process.env.NODE_ENV = 'production';
    delete process.env.APP_ENV;
    const prodConfig = createMockBffConfig({
      nodeEnv: 'production',
      appEnv: '',
      allowPaymentSimulation: false,
    });
    const staleProdRedis = {
      getSafe: vi.fn(async (key: string) =>
        key === STOREFRONT_BOOTSTRAP_CACHE_KEY
          ? JSON.stringify({
              success: true,
              data: { brand: 'TryVibe', allowPaymentSimulation: true },
            })
          : null,
      ),
      setSafe: vi.fn().mockResolvedValue(undefined),
    } as unknown as BffRedisService;
    const prodSvc = new StorefrontBffService(
      prodConfig,
      staleProdRedis,
      new HttpProxyService(prodConfig),
      cacheInvalidation,
      jwtVerifier,
    );
    const prodRes = createResMock();
    await prodSvc.handleBootstrap({ headers: {} } as unknown as Request, prodRes.res);
    const prodParsed = JSON.parse(String(prodRes.getBody())) as {
      data: { allowPaymentSimulation: boolean };
    };
    expect(prodParsed.data.allowPaymentSimulation).toBe(false);
    expect(prodRes.getHeader('x-cache')).toBe('MISS');

    // 3. APP_ENV=production with NODE_ENV=development -> MUST expose false!
    process.env.NODE_ENV = 'development';
    process.env.APP_ENV = 'production';
    const appProdConfig = createMockBffConfig({
      nodeEnv: 'development',
      appEnv: 'production',
      allowPaymentSimulation: true,
    });
    const appProdSvc = new StorefrontBffService(
      appProdConfig,
      devRedis,
      new HttpProxyService(appProdConfig),
      cacheInvalidation,
      jwtVerifier,
    );
    const appProdRes = createResMock();
    await appProdSvc.handleBootstrap({ headers: {} } as unknown as Request, appProdRes.res);
    const appProdParsed = JSON.parse(String(appProdRes.getBody())) as {
      data: { allowPaymentSimulation: boolean };
    };
    expect(appProdParsed.data.allowPaymentSimulation).toBe(false);
  });
});
