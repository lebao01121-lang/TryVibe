import 'reflect-metadata';
import { GUARDS_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { type ExecutionContext, HttpException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';
import type { HttpProxyService, ProxyRequestOptions, ProxyResponseResult } from '../common/http-proxy.service';
import { PublicOriginLearnerService } from '../common/public-origin-learner.service';
import type { BffRedisService } from '../common/redis.service';
import { DEFAULT_CSRF_ORIGINS, type BffConfig } from '../config/env';
import { StorefrontCheckoutController } from '../storefront/storefront-checkout.controller';
import type { AuthenticatedRequest } from './auth-types';
import { CsrfOriginGuard } from './guards';
import type { JwtVerifierService } from './jwt-verifier.service';
import { TieredRateLimitMiddleware } from './rate-limit.middleware';

function createTestConfig(overrides: Partial<BffConfig> = {}): BffConfig {
  return {
    serviceName: '@atelier/bff',
    port: 4000,
    nodeEnv: 'development',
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
    revalidateSecret: 'rev-secret',
    internalServiceSecret: 'internal-test-secret',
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

function createCaptureResponse() {
  const headers: Record<string, string> = {};
  let statusCode = 200;
  let jsonBody: unknown = null;
  const res = {
    setHeader: (k: string, v: string) => {
      headers[k.toLowerCase()] = v;
      return res;
    },
    status: (code: number) => {
      statusCode = code;
      return res;
    },
    json: (payload: unknown) => {
      jsonBody = payload;
      return res;
    },
  } as unknown as Response;
  return {
    res,
    getHeaders: () => headers,
    getStatus: () => statusCode,
    getBody: () => jsonBody as Record<string, unknown>,
  };
}

function createCsrfContext(req: Partial<AuthenticatedRequest>): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => req,
    }),
  } as unknown as ExecutionContext;
}

describe('Signed Email Order View Proxy, Non-Prod Wi-Fi LAN CSRF & Tunnel Public Origin Auto-Learner', () => {
  it('(1) proxies GET /bff/v1/storefront/orders/email-access/:code?t=... without JwtAuthGuard, places route before :orderCode, sets no-store, and strips Layer-5 cost fields', async () => {
    const guards = Reflect.getMetadata(
      GUARDS_METADATA,
      StorefrontCheckoutController.prototype.getOrderByEmailAccessToken,
    );
    expect(guards).toBeUndefined();

    const routePath = Reflect.getMetadata(
      PATH_METADATA,
      StorefrontCheckoutController.prototype.getOrderByEmailAccessToken,
    );
    expect(routePath).toBe('orders/email-access/:code');

    // Verify method declaration order on prototype: email-access MUST precede :orderCode
    const methodNames = Object.getOwnPropertyNames(StorefrontCheckoutController.prototype);
    expect(methodNames.indexOf('getOrderByEmailAccessToken')).toBeGreaterThan(-1);
    expect(methodNames.indexOf('getOrderByEmailAccessToken')).toBeLessThan(
      methodNames.indexOf('getOrderByCode'),
    );

    const upstreamCalls: ProxyRequestOptions[] = [];
    const proxy = {
      extractClientIp: () => '192.168.1.40',
      request: vi.fn(async (opts: ProxyRequestOptions) => {
        upstreamCalls.push(opts);
        return {
          ok: true,
          status: 200,
          contentType: 'application/json',
          rawText: '',
          setCookies: [],
          body: {
            success: true,
            data: {
              orderCode: 'TX-20264190F3',
              status: 'DELIVERED',
              grandTotalVnd: 890_000,
              cogsVnd: 310_000,
              wacVnd: 310_000,
              supplierName: 'Nhà máy Dệt Nam Định',
              assignedWarehouseCode: 'WH-HCM-01',
              items: [
                {
                  productName: 'Áo Polo Dệt Kim',
                  qty: 1,
                  unitPriceVnd: 890_000,
                  unitCostVnd: 310_000,
                  cost_price_vnd: 310_000,
                },
              ],
            },
          },
        };
      }),
      sendProxyResponse: (
        res: Response,
        result: ProxyResponseResult,
        transform?: (body: unknown) => unknown,
      ) => {
        const out = transform ? transform(result.body) : result.body;
        res.status(result.status).json(out);
      },
    } as unknown as HttpProxyService;

    const controller = new StorefrontCheckoutController(
      createTestConfig(),
      proxy,
      {} as JwtVerifierService,
    );

    // Missing token -> 403 EMAIL_ORDER_TOKEN_INVALID without hitting upstream
    const missingTokenRes = createCaptureResponse();
    await controller.getOrderByEmailAccessToken(
      'TX-20264190F3',
      '',
      { headers: {} } as AuthenticatedRequest,
      missingTokenRes.res,
    );
    expect(missingTokenRes.getStatus()).toBe(403);
    expect(upstreamCalls).toHaveLength(0);

    // Valid token -> 200 OK without Authorization header, Cache-Control: no-store, Layer-5 stripped
    const okRes = createCaptureResponse();
    await controller.getOrderByEmailAccessToken(
      'TX-20264190F3',
      'm5z8k0.0123456789abcdef0123456789abcdef',
      { headers: {} } as AuthenticatedRequest,
      okRes.res,
    );

    expect(okRes.getStatus()).toBe(200);
    expect(okRes.getHeaders()['cache-control']).toBe('no-store');
    expect(upstreamCalls).toHaveLength(1);
    expect(upstreamCalls[0]?.url).toBe(
      'http://127.0.0.1:4006/v1/orders/email-access/TX-20264190F3?t=m5z8k0.0123456789abcdef0123456789abcdef',
    );

    const data = okRes.getBody().data as Record<string, unknown>;
    expect(data.orderCode).toBe('TX-20264190F3');
    expect(data.grandTotalVnd).toBe(890_000);
    expect(data).not.toHaveProperty('cogsVnd');
    expect(data).not.toHaveProperty('wacVnd');
    expect(data).not.toHaveProperty('supplierName');
    expect(data).not.toHaveProperty('assignedWarehouseCode');
    const firstItem = (data.items as Array<Record<string, unknown>>)[0];
    expect(firstItem?.unitPriceVnd).toBe(890_000);
    expect(firstItem).not.toHaveProperty('unitCostVnd');
    expect(firstItem).not.toHaveProperty('cost_price_vnd');
  });

  it('(2) permits private RFC1918 Wi-Fi LAN origins (http://192.168.1.25:3000) in CsrfOriginGuard during development and rejects them in production', () => {
    const devGuard = new CsrfOriginGuard(createTestConfig({ nodeEnv: 'development' }));
    const prodGuard = new CsrfOriginGuard(createTestConfig({ nodeEnv: 'production' }));

    const lanReq: Partial<AuthenticatedRequest> = {
      originalUrl: '/bff/v1/storefront/orders',
      headers: {
        origin: 'http://192.168.1.25:3000',
        'x-csrf-token': 'csrf-token-lan-123456',
        cookie: 'atelier_csrf_token=csrf-token-lan-123456',
      },
    };

    expect(devGuard.canActivate(createCsrfContext(lanReq))).toBe(true);
    expect(() => prodGuard.canActivate(createCsrfContext(lanReq))).toThrow(HttpException);
  });

  it('(3) auto-learns HTTPS Dev Tunnel origin and syncs to notify-review (:4008) once per distinct origin while ignoring localhost/LAN HTTP and untrusted external origins', async () => {
    const syncCalls: ProxyRequestOptions[] = [];
    const proxy = {
      request: vi.fn(async (opts: ProxyRequestOptions) => {
        syncCalls.push(opts);
        return { ok: true, status: 200, contentType: 'application/json', body: { ok: true } };
      }),
    } as unknown as HttpProxyService;

    const config = createTestConfig({ nodeEnv: 'development' });
    const learner = new PublicOriginLearnerService(config, proxy);
    const middleware = new TieredRateLimitMiddleware(
      config,
      { getSafe: vi.fn().mockResolvedValue(null) } as unknown as BffRedisService,
      learner,
    );
    const next: NextFunction = vi.fn();
    const dummyRes = { setHeader: vi.fn() } as unknown as Response;

    // 1. Plain HTTP LAN / localhost & untrusted external origin -> ignored (0 sync calls)
    await middleware.use(
      { method: 'GET', url: '/health', headers: { origin: 'http://192.168.1.25:3000' } } as Request,
      dummyRes,
      next,
    );
    await middleware.use(
      { method: 'GET', url: '/health', headers: { origin: 'https://evil-phishing.example.com' } } as Request,
      dummyRes,
      next,
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(syncCalls).toHaveLength(0);

    // 2. Admin Dev Tunnel (-3001) -> derives Storefront (-3000) and syncs ONCE across duplicate requests
    await middleware.use(
      {
        method: 'GET',
        url: '/bff/v1/admin/overview',
        headers: { origin: 'https://wvb8pqpr-3001.asse.devtunnels.ms' },
      } as Request,
      dummyRes,
      next,
    );
    await new Promise((r) => setTimeout(r, 15));
    await middleware.use(
      {
        method: 'GET',
        url: '/bff/v1/storefront/bootstrap',
        headers: { origin: 'https://wvb8pqpr-3000.asse.devtunnels.ms' },
      } as Request,
      dummyRes,
      next,
    );
    await new Promise((r) => setTimeout(r, 15));

    expect(syncCalls).toHaveLength(1);
    expect(syncCalls[0]?.url).toBe('http://127.0.0.1:4008/internal/runtime-config/public-origin');
    expect(syncCalls[0]?.body).toEqual({
      origin: 'https://wvb8pqpr-3000.asse.devtunnels.ms',
    });
    expect(learner.getLastSyncedOrigin()).toBe('https://wvb8pqpr-3000.asse.devtunnels.ms');

    // 3. New tunnel ID -> syncs exactly once more
    await middleware.use(
      {
        method: 'GET',
        url: '/bff/v1/storefront/bootstrap',
        headers: {
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'nextid99-3000.asse.devtunnels.ms',
        } as Record<string, string>,
      } as Request,
      dummyRes,
      next,
    );
    await new Promise((r) => setTimeout(r, 15));

    expect(syncCalls).toHaveLength(2);
    expect(syncCalls[1]?.body).toEqual({
      origin: 'https://nextid99-3000.asse.devtunnels.ms',
    });
  });
});
