import 'reflect-metadata';
import { HttpException, HttpStatus, type ExecutionContext } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AUTH_REQUIRED_FOR_SERVICE_MESSAGE,
  ErrorCode,
  Role,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { Request, Response } from 'express';
import type { Socket } from 'socket.io';
import { AdminOpsController } from '../admin/admin-ops.controller';
import { AdminPhase5Controller } from '../admin/admin-phase5.controller';
import type { CacheInvalidationService } from '../common/cache-invalidation.service';
import type { HttpProxyService, ProxyRequestOptions, ProxyResponseResult } from '../common/http-proxy.service';
import type { BffRedisService } from '../common/redis.service';
import { DEFAULT_CSRF_ORIGINS, type BffConfig } from '../config/env';
import { RealtimeGateway, RootRealtimeGateway } from '../realtime/realtime.gateway';
import {
  StorefrontBffController,
  StorefrontBffService,
} from '../storefront/storefront-bff.controller';
import { StorefrontCheckoutController } from '../storefront/storefront-checkout.controller';
import { StorefrontCommerceTryOnController } from '../storefront/storefront-commerce-tryon.controller';
import { StorefrontStage7TaxController } from '../storefront/storefront-stage7-tax.controller';
import { StorefrontStage8GrowthController } from '../storefront/storefront-stage8-growth.controller';
import { StorefrontStage9aChatController } from '../storefront/storefront-stage9a-chat.controller';
import type { AuditLoggerService } from './audit-logger.service';
import type { AuthenticatedRequest } from './auth-types';
import { CustomerAuthGuard, JwtAuthGuard } from './guards';
import type { JwtVerifierService } from './jwt-verifier.service';

function createMockConfig(): BffConfig {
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

function makeCustomerUser(): JwtAccessPayload {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    email: 'khachhang@tryvibe.vn',
    roles: [Role.CUSTOMER],
    permissions: [],
    supplierId: null,
    loyaltyTier: 'SILVER',
    mfaVerified: false,
    permissionVersion: 1,
    jti: 'jti-cust-001',
    iat: now - 10,
    exp: now + 900,
  };
}

function createHttpContext(headers: Record<string, string> = {}): ExecutionContext {
  const req = {
    headers: { ...headers },
  } as unknown as AuthenticatedRequest;
  return {
    switchToHttp: () => ({
      getRequest: () => req,
      getResponse: () => ({}),
      getNext: () => undefined,
    }),
  } as unknown as ExecutionContext;
}

describe('Zero-Trust Customer Auth Gate (DoD #3 & #5 — BFF Guards & Socket.io)', () => {
  it('rejects unauthenticated/revoked/guest callers with HTTP 401 AUTH_REQUIRED_FOR_SERVICE and permits valid CUSTOMER JWT', async () => {
    const config = createMockConfig();
    const customer = makeCustomerUser();

    const verifier = {
      verifyRequest: vi.fn(async (req: AuthenticatedRequest) => {
        const auth = String(req.headers.authorization || '');
        if (auth === 'Bearer valid-customer-jwt') {
          req.user = customer;
          return customer;
        }
        throw new HttpException('Unauthorized', HttpStatus.UNAUTHORIZED);
      }),
    } as unknown as JwtVerifierService;

    const guard = new CustomerAuthGuard(verifier, config);

    // 1. Missing Authorization header (even with spoofed X-Guest-Session-Id) -> 401 AUTH_REQUIRED_FOR_SERVICE
    let thrown: unknown = null;
    try {
      await guard.canActivate(
        createHttpContext({ 'x-guest-session-id': 'guest-spoof-123' }),
      );
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(HttpException);
    const httpErr = thrown as HttpException;
    expect(httpErr.getStatus()).toBe(HttpStatus.UNAUTHORIZED);
    const payload = httpErr.getResponse() as Record<string, unknown>;
    expect(payload.statusCode).toBe(401);
    expect(payload.code).toBe(ErrorCode.AUTH_REQUIRED_FOR_SERVICE);
    expect(payload.message).toBe(AUTH_REQUIRED_FOR_SERVICE_MESSAGE);
    expect((payload.error as Record<string, unknown>)?.code).toBe(
      ErrorCode.AUTH_REQUIRED_FOR_SERVICE,
    );

    // 2. Valid CUSTOMER Bearer JWT -> allowed
    const allowed = await guard.canActivate(
      createHttpContext({ authorization: 'Bearer valid-customer-jwt' }),
    );
    expect(allowed).toBe(true);
  });

  it('attaches CustomerAuthGuard to 100% of Cart, Outfits, Try-On, Chat & Order Mutation routes while keeping Catalog, Receipt Verify & Social Feeds public', () => {
    const getGuards = (target: object): unknown[] =>
      (Reflect.getMetadata('__guards__', target) as unknown[] | undefined) ?? [];

    // Cart routes (100% locked)
    for (const method of [
      'getCart',
      'addCartItem',
      'addOutfitBundle',
      'updateCartItem',
      'deleteCartItem',
      'updateCartPackaging',
      'mergeCart',
    ] as const) {
      expect(
        getGuards(StorefrontCommerceTryOnController.prototype[method]),
        `StorefrontCommerceTryOnController.${method} must require CustomerAuthGuard`,
      ).toContain(CustomerAuthGuard);
    }

    // Personal outfit routes (100% locked)
    for (const method of [
      'previewOutfitStudio',
      'previewOutfitAlias',
      'createSavedOutfit',
      'listMyOutfits',
    ] as const) {
      expect(
        getGuards(StorefrontCommerceTryOnController.prototype[method]),
        `StorefrontCommerceTryOnController.${method} must require CustomerAuthGuard`,
      ).toContain(CustomerAuthGuard);
    }

    // AI Try-On routes (100% locked)
    for (const method of [
      'getTryOnCapabilities',
      'synthesizeTryOn',
      'createTryOnJob',
      'getTryOnJob',
      'cancelTryOnJob',
      'uploadTryOnImage',
      'createTryOnSession',
      'getTryOnSession',
      'getTryOnQuota',
      'listTryOnBookmarks',
      'createTryOnBookmark',
      'deleteTryOnBookmark',
      'createTryOnSignal',
      'listTryOnSignals',
      'parseMultilayerGarment',
      'scanGarment',
      'extractFittedGarmentLayer',
      'mintTryOnStreamToken',
      'negotiateTryOnStreamOffer',
      'generateTryOnMotionClip',
    ] as const) {
      expect(
        getGuards(StorefrontCommerceTryOnController.prototype[method]),
        `StorefrontCommerceTryOnController.${method} must require CustomerAuthGuard`,
      ).toContain(CustomerAuthGuard);
    }

    // SafeCSKH Stage 9A Chat controller unlocks Guest CSKH sessions while keeping claim-guest JWT-locked;
    // legacy /chat endpoint & /rag/query endpoint remain CustomerAuthGuard-locked.
    expect(getGuards(StorefrontStage9aChatController)).not.toContain(CustomerAuthGuard);
    expect(getGuards(StorefrontStage9aChatController.prototype.claimGuestSessions)).toContain(
      JwtAuthGuard,
    );
    expect(getGuards(StorefrontBffController.prototype.chatStorefront)).toContain(
      CustomerAuthGuard,
    );
    expect(getGuards(StorefrontBffController.prototype.queryRag)).toContain(
      CustomerAuthGuard,
    );

    // Checkout / Order Mutations (100% locked)
    for (const method of [
      'createOrder',
      'listMyOrders',
      'getOrderByCode',
      'cancelOrder',
      'uploadRmaEvidence',
      'createOrderRma',
      'listOrderRmas',
      'getSePayOrderStatus',
      'simulateSePayPayment',
    ] as const) {
      expect(
        getGuards(StorefrontCheckoutController.prototype[method]),
        `StorefrontCheckoutController.${method} must require CustomerAuthGuard`,
      ).toContain(CustomerAuthGuard);
    }

    // Public discovery, order lookup, receipt verify & Social Commerce feeds MUST remain public
    expect(getGuards(StorefrontBffController.prototype.getBootstrap)).not.toContain(
      CustomerAuthGuard,
    );
    expect(getGuards(StorefrontBffController.prototype.listProducts)).not.toContain(
      CustomerAuthGuard,
    );
    expect(getGuards(StorefrontBffController.prototype.getProductBySlug)).not.toContain(
      CustomerAuthGuard,
    );
    expect(getGuards(StorefrontCheckoutController.prototype.lookupPublicOrder)).not.toContain(
      CustomerAuthGuard,
    );
    expect(getGuards(StorefrontStage7TaxController.prototype.verifyPublicReceipt)).not.toContain(
      CustomerAuthGuard,
    );
    expect(
      getGuards(StorefrontStage8GrowthController.prototype.getGoogleShoppingXmlFeed),
    ).not.toContain(CustomerAuthGuard);
    expect(
      getGuards(StorefrontStage8GrowthController.prototype.getMetaCatalogCsvFeed),
    ).not.toContain(CustomerAuthGuard);
    expect(
      getGuards(StorefrontStage8GrowthController.prototype.getTikTokCatalogJsonFeed),
    ).not.toContain(CustomerAuthGuard);
  });

  it('blocks anonymous / guest-only Socket.io connections from subscribing to tryon:*, order:*, or chat:* rooms', async () => {
    const config = createMockConfig();
    const proxy = { request: vi.fn() } as unknown as HttpProxyService;
    const redis = {
      getReplayEventsSafe: vi.fn().mockResolvedValue([]),
      pushReplayEventSafe: vi.fn().mockResolvedValue(false),
    } as unknown as BffRedisService;
    const verifier = {
      verifyAccessToken: vi.fn().mockRejectedValue(new Error('no jwt')),
    } as unknown as JwtVerifierService;

    const gateway = new RealtimeGateway(config, verifier, proxy, redis);
    const guestSocket = {
      id: 'sock-guest-only',
      data: {},
      handshake: {
        auth: { guestSessionId: 'guest-only-999' },
        headers: { 'x-guest-session-id': 'guest-only-999' },
        address: '127.0.0.1',
      },
      join: vi.fn(),
      emit: vi.fn(),
      to: vi.fn(() => ({ emit: vi.fn() })),
    } as unknown as Socket;

    const tryOnRes = await gateway.handleTryOnSubscribe(guestSocket, {
      sessionId: 'sess-123',
    });
    expect(tryOnRes.ok).toBe(false);

    const orderRes = await gateway.handleOrderSubscribe(guestSocket, {
      orderCode: 'TX-2026TEST',
    });
    expect(orderRes.ok).toBe(false);

    const chatRes = await gateway.handleChatSubscribe(guestSocket, {
      sessionId: 'chat-sess-123',
      guestSessionId: 'guest-only-999',
    });
    expect(chatRes.ok).toBe(false);
    expect(guestSocket.join).not.toHaveBeenCalled();
  });
});

function makeSuperAdminUser(): JwtAccessPayload {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: '11111111-1111-4111-8111-111111111111',
    email: 'admin@tryvibe.vn',
    roles: [Role.SUPER_ADMIN, Role.ORDER_STAFF],
    permissions: [],
    supplierId: null,
    loyaltyTier: 'DIAMOND',
    mfaVerified: true,
    permissionVersion: 1,
    jti: 'jti-admin-001',
    iat: now - 10,
    exp: now + 900,
  };
}

function createCaptureRes(): {
  res: Response;
  getStatus: () => number;
  getBody: () => unknown;
} {
  let statusCode = 200;
  let body: unknown = null;
  const res = {
    setHeader: vi.fn(),
    status: vi.fn((code: number) => {
      statusCode = code;
      return res;
    }),
    json: vi.fn((payload: unknown) => {
      body = payload;
      return res;
    }),
    send: vi.fn((payload: unknown) => {
      body = payload;
      return res;
    }),
  } as unknown as Response;
  return {
    res,
    getStatus: () => statusCode,
    getBody: () => body,
  };
}

function createMockRequest(
  headers: Record<string, string> = {},
): AuthenticatedRequest {
  return {
    headers: { ...headers },
    socket: { remoteAddress: '127.0.0.1' },
    ip: '127.0.0.1',
  } as unknown as AuthenticatedRequest;
}

function createCaptureProxy(): {
  proxy: HttpProxyService;
  calls: ProxyRequestOptions[];
} {
  const calls: ProxyRequestOptions[] = [];
  const proxy = {
    extractClientIp: vi.fn(() => '127.0.0.1'),
    request: vi.fn(async (options: ProxyRequestOptions): Promise<ProxyResponseResult> => {
      calls.push(options);
      return {
        status: 200,
        ok: true,
        body: { success: true, data: { ok: true } },
        rawText: '{"success":true,"data":{"ok":true}}',
        contentType: 'application/json',
        setCookies: [],
      };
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

describe('Zero-Trust BFF Hardening (Storefront CUSTOMER Surface-Clamping & mcp-copilot x-internal-secret)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('strictly clamps SUPER_ADMIN / ORDER_STAFF callers to Role.CUSTOMER on Storefront order & RMA routes', async () => {
    const config = createMockConfig();
    const superAdmin = makeSuperAdminUser();
    const { proxy, calls } = createCaptureProxy();
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => superAdmin),
    } as unknown as JwtVerifierService;

    const checkoutCtrl = new StorefrontCheckoutController(config, proxy, jwtVerifier);

    // 1. GET /bff/v1/storefront/orders/:orderCode (resolveCallerHeaders)
    const getOrderRes = createCaptureRes();
    await checkoutCtrl.getOrderByCode(
      'TV-2026-OTHER-USER',
      createMockRequest({
        authorization: 'Bearer admin-jwt',
        'x-actor-roles': 'SUPER_ADMIN,ORDER_STAFF',
        'x-user-roles': 'SUPER_ADMIN',
        'x-portal-scope': 'ADMIN_PORTAL',
      }),
      getOrderRes.res,
    );

    expect(getOrderRes.getStatus()).toBe(200);
    expect(calls[0]?.url).toContain('/v1/orders/TV-2026-OTHER-USER');
    expect(calls[0]?.extraHeaders?.['x-user-id']).toBe(superAdmin.sub);
    expect(calls[0]?.extraHeaders?.['x-actor-roles']).toBe(Role.CUSTOMER);
    expect(calls[0]?.extraHeaders?.['x-user-roles']).toBe(Role.CUSTOMER);
    expect(calls[0]?.extraHeaders?.['x-portal-scope']).toBe('STOREFRONT');
    expect(calls[0]?.extraHeaders?.['x-actor-roles']).not.toContain('SUPER_ADMIN');
    expect(calls[0]?.extraHeaders?.['x-actor-roles']).not.toContain('ORDER_STAFF');

    // 2. GET /bff/v1/storefront/orders/me (buildVerifiedHeaders)
    const listMyRes = createCaptureRes();
    await checkoutCtrl.listMyOrders(
      {},
      createMockRequest({
        authorization: 'Bearer admin-jwt',
        'x-actor-roles': 'SUPER_ADMIN',
      }),
      listMyRes.res,
      superAdmin,
    );

    expect(calls[1]?.extraHeaders?.['x-actor-roles']).toBe(Role.CUSTOMER);
    expect(calls[1]?.extraHeaders?.['x-user-roles']).toBe(Role.CUSTOMER);
    expect(calls[1]?.extraHeaders?.['x-portal-scope']).toBe('STOREFRONT');

    // 3. POST /bff/v1/storefront/orders/:orderCode/cancel & RMA routes
    await checkoutCtrl.cancelOrder(
      'TV-2026-OTHER-USER',
      { reason: 'change mind' },
      createMockRequest({ authorization: 'Bearer admin-jwt' }),
      createCaptureRes().res,
    );
    await checkoutCtrl.createOrderRma(
      'TV-2026-OTHER-USER',
      { reason: 'size' },
      createMockRequest({ authorization: 'Bearer admin-jwt' }),
      createCaptureRes().res,
      superAdmin,
    );
    await checkoutCtrl.listOrderRmas(
      'TV-2026-OTHER-USER',
      createMockRequest({ authorization: 'Bearer admin-jwt' }),
      createCaptureRes().res,
    );

    for (const call of calls.slice(2)) {
      expect(call.extraHeaders?.['x-actor-roles']).toBe(Role.CUSTOMER);
      expect(call.extraHeaders?.['x-user-roles']).toBe(Role.CUSTOMER);
      expect(call.extraHeaders?.['x-portal-scope']).toBe('STOREFRONT');
    }
  });

  it('attaches x-internal-secret on EVERY BFF -> mcp-copilot:4010 call (/v1/copilot/chat, /v1/copilot/feedback, /internal/*, /v1/copilot/ops/metrics) and clamps Storefront chat/RAG to CUSTOMER', async () => {
    const config = createMockConfig();
    const superAdmin = makeSuperAdminUser();
    const { proxy, calls } = createCaptureProxy();
    const redis = {
      incrWithTtlSafe: vi.fn(async () => ({ count: 1, ttlSeconds: 60 })),
      getSafe: vi.fn(async () => null),
      getReplayEventsSafe: vi.fn(async () => []),
      pushReplayEventSafe: vi.fn(async () => false),
    } as unknown as BffRedisService;
    const cacheInvalidation = {
      invalidateAndRevalidate: vi.fn(),
    } as unknown as CacheInvalidationService;
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => superAdmin),
    } as unknown as JwtVerifierService;
    const audit = {
      record: vi.fn(async () => undefined),
    } as unknown as AuditLoggerService;

    // 1. Storefront legacy /chat (authenticated SUPER_ADMIN -> clamped to STOREFRONT/CUSTOMER + x-internal-secret)
    const storefrontSvc = new StorefrontBffService(
      config,
      redis,
      proxy,
      cacheInvalidation,
      jwtVerifier,
    );
    await storefrontSvc.handleStorefrontChat(
      { message: 'Tư vấn đầm lụa đi tiệc', portal: 'ADMIN_PORTAL' },
      createMockRequest({ authorization: 'Bearer admin-jwt' }),
      createCaptureRes().res,
    );
    const sfChatCall = calls.find((c) => c.url === `${config.upstreams.mcpCopilotUrl}/v1/copilot/chat`);
    expect(sfChatCall).toBeDefined();
    expect(sfChatCall?.extraHeaders?.['x-internal-secret']).toBe(config.internalServiceSecret);
    expect(sfChatCall?.extraHeaders?.['x-actor-roles']).toBe(Role.CUSTOMER);
    expect(sfChatCall?.extraHeaders?.['x-user-roles']).toBe(Role.CUSTOMER);
    expect((sfChatCall?.body as Record<string, unknown>)?.portal).toBe('STOREFRONT');

    // 2. Storefront /rag/query -> /internal/chatbot/storefront/rag-query
    await storefrontSvc.handleRagQuery(
      { query: 'Chính sách đổi trả trong bao lâu?' },
      createMockRequest({ authorization: 'Bearer admin-jwt' }),
      createCaptureRes().res,
    );
    const sfRagCall = calls.find(
      (c) => c.url === `${config.upstreams.mcpCopilotUrl}/internal/chatbot/storefront/rag-query`,
    );
    expect(sfRagCall).toBeDefined();
    expect(sfRagCall?.extraHeaders?.['x-internal-secret']).toBe(config.internalServiceSecret);
    expect(sfRagCall?.extraHeaders?.['x-actor-roles']).toBe(Role.CUSTOMER);
    expect(sfRagCall?.extraHeaders?.['x-user-roles']).toBe(Role.CUSTOMER);
    expect((sfRagCall?.body as Record<string, unknown>)?.portal).toBe('STOREFRONT');

    // 3. Storefront Stage 9A Chat (/internal/chatbot/storefront/sessions & /messages)
    const realtimeGateway = new RealtimeGateway(config, jwtVerifier, proxy, redis);
    const rootGateway = new RootRealtimeGateway(config, jwtVerifier, proxy, redis);
    const sf9aCtrl = new StorefrontStage9aChatController(
      config,
      proxy,
      redis,
      jwtVerifier,
      realtimeGateway,
      rootGateway,
    );
    await sf9aCtrl.createSession(
      { title: 'Tư vấn size' },
      createMockRequest({ authorization: 'Bearer admin-jwt' }),
      createCaptureRes().res,
    );
    await sf9aCtrl.sendMessage(
      'sess-sf-01',
      { message: 'Báo cáo doanh thu hôm nay' },
      createMockRequest({ authorization: 'Bearer admin-jwt' }),
      createCaptureRes().res,
    );
    const sfCreateCall = calls.find(
      (c) => c.url === `${config.upstreams.mcpCopilotUrl}/internal/chatbot/storefront/sessions`,
    );
    const sfMsgCall = calls.find(
      (c) =>
        c.url ===
        `${config.upstreams.mcpCopilotUrl}/internal/chatbot/storefront/sessions/sess-sf-01/messages`,
    );
    for (const c of [sfCreateCall, sfMsgCall]) {
      expect(c).toBeDefined();
      expect(c?.extraHeaders?.['x-internal-secret']).toBe(config.internalServiceSecret);
      expect(c?.extraHeaders?.['x-actor-roles']).toBe(Role.CUSTOMER);
      expect(c?.extraHeaders?.['x-user-roles']).toBe(Role.CUSTOMER);
      expect((c?.body as Record<string, unknown>)?.portal).toBe('STOREFRONT');
    }

    // 4. Admin Phase 5 Copilot (/v1/copilot/chat & /v1/copilot/feedback)
    const adminPhase5Ctrl = new AdminPhase5Controller(
      config,
      proxy,
      cacheInvalidation,
      redis,
      audit,
    );
    await adminPhase5Ctrl.chatWithCopilot(
      { message: 'Tổng hợp đơn hàng chờ duyệt' },
      createMockRequest({ authorization: 'Bearer admin-jwt' }) as unknown as Request,
      createCaptureRes().res,
      superAdmin,
    );
    await adminPhase5Ctrl.submitCopilotFeedback(
      { rating: 'UP', traceId: 'trace-1' },
      createMockRequest({ authorization: 'Bearer admin-jwt' }) as unknown as Request,
      createCaptureRes().res,
      superAdmin,
    );
    const adminChatCalls = calls.filter(
      (c) => c.url === `${config.mcpCopilotUrl}/v1/copilot/chat`,
    );
    const adminChatCall = adminChatCalls[adminChatCalls.length - 1];
    expect(adminChatCall?.extraHeaders?.['x-internal-secret']).toBe(
      config.internalServiceSecret,
    );
    const adminFeedbackCall = calls.find(
      (c) => c.url === `${config.mcpCopilotUrl}/v1/copilot/feedback`,
    );
    expect(adminFeedbackCall?.extraHeaders?.['x-internal-secret']).toBe(
      config.internalServiceSecret,
    );

    // 5. Admin Ops Telemetry (/v1/copilot/ops/metrics) via fetch
    const capturedMetricsHeaders: Record<string, string> = {};
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === `${config.upstreams.mcpCopilotUrl}/v1/copilot/ops/metrics`) {
        const hdrs = new Headers(init?.headers);
        hdrs.forEach((v, k) => {
          capturedMetricsHeaders[k.toLowerCase()] = v;
        });
      }
      return new Response(JSON.stringify({ success: true, data: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const adminOpsCtrl = new AdminOpsController(config, redis, audit, realtimeGateway);
    await adminOpsCtrl.getAiHealth(createMockRequest() as unknown as Request);
    expect(capturedMetricsHeaders['x-internal-secret']).toBe(config.internalServiceSecret);
  });
});
