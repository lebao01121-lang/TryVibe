import 'reflect-metadata';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { HttpException, HttpStatus, type ExecutionContext } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { describe, expect, it, vi } from 'vitest';
import {
  ADMIN_ONLY_CHAT_SOCKET_EVENTS,
  CHAT_ADMIN_QUEUE_ROOM,
  CHAT_SOCKET_EVENTS,
  ChatAgentPresenceStatus,
  ChatAutoDispatchReason,
  ChatChannel,
  ChatSessionStatus,
  ErrorCode,
  getAdminUserRealtimeRoom,
  getChatSessionRoom,
  HTTP_HEADERS,
  RmaReasonCode,
  RmaType,
  Role,
  ROLE_PERMISSIONS,
  SizeExchangeFitDirection,
  SizeExchangeResolutionStatus,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { Request, Response } from 'express';
import type { Server, Socket } from 'socket.io';
import { AdminStage9aChatbotController } from '../admin/admin-stage9a-chatbot.controller';
import type {
  HttpProxyService,
  ProxyRequestOptions,
  ProxyResponseResult,
} from '../common/http-proxy.service';
import type { BffRedisService } from '../common/redis.service';
import {
  DEFAULT_CHAT_ABUSE_COOLDOWN_SEC,
  DEFAULT_CHAT_ABUSE_FRAUD_LOCK_SEC,
  DEFAULT_CHAT_ABUSE_LOCK_SEC,
  DEFAULT_CHAT_ABUSE_STRIKE_WINDOW_SEC,
  DEFAULT_CSRF_ORIGINS,
  DEFAULT_MERCHANT_RECEIVER_NAME_KEYWORDS,
  DEFAULT_RECEIPT_AMOUNT_TOLERANCE_VND,
  type BffConfig,
} from '../config/env';
import { InternalRealtimeController } from '../realtime/internal-realtime.controller';
import {
  CHAT_REPLAY_KEY_PREFIX,
  clearChatReplayMemoryForTests,
  isAdminOnlyChatSocketEvent,
  RealtimeGateway,
  recordChatEventForReplay,
  RootRealtimeGateway,
} from '../realtime/realtime.gateway';
import { SizeExchangeBffService } from '../storefront/size-exchange-bff.service';
import { StorefrontStage9aChatController } from '../storefront/storefront-stage9a-chat.controller';
import type { AuditLoggerService } from './audit-logger.service';
import type { AuthenticatedRequest } from './auth-types';
import { CustomerAuthGuard } from './guards';
import type { JwtVerifierService } from './jwt-verifier.service';

const CUSTOMER_A_ID = '11111111-1111-4111-8111-111111111111';
const CUSTOMER_B_ID = '22222222-2222-4222-8222-222222222222';
const ORDER_A_ID = '33333333-3333-4333-8333-333333333333';
const ITEM_SHIRT_ID = '44444444-4444-4444-8444-444444444441';
const ITEM_PANTS_ID = '44444444-4444-4444-8444-444444444442';
const PROD_SHIRT_ID = '55555555-5555-4555-8555-555555555551';
const PROD_PANTS_ID = '55555555-5555-4555-8555-555555555552';
const VAR_WHITE_ID = '66666666-6666-4666-8666-666666666661';
const VAR_NAVY_ID = '66666666-6666-4666-8666-666666666662';
const SKU_WHITE_S = '77777777-7777-4777-8777-777777777701';
const SKU_WHITE_M = '77777777-7777-4777-8777-777777777702';
const SKU_WHITE_L = '77777777-7777-4777-8777-777777777703';
const SKU_WHITE_XL = '77777777-7777-4777-8777-777777777704';
const SKU_NAVY_L = '77777777-7777-4777-8777-777777777713';
const SKU_PANTS_M = '77777777-7777-4777-8777-777777777722';
const SKU_FREESIZE = '77777777-7777-4777-8777-777777777799';

const FORBIDDEN_LAYER5_KEY_RE =
  /cost_?price|weighted_?avg_?cost|unit_?cost|cogs|\bwac\b|landed_?cost|gross_?margin|margin_?pct|profit_?vnd|supplier_?(?:id|code|name|batch)|gianhap|gia_nhap/i;

function findForbiddenKeys(value: unknown, trail = ''): string[] {
  if (value === null || value === undefined || typeof value !== 'object') {
    return [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((entry, idx) => findForbiddenKeys(entry, `${trail}[${idx}]`));
  }
  const hits: string[] = [];
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const nextTrail = trail ? `${trail}.${key}` : key;
    if (FORBIDDEN_LAYER5_KEY_RE.test(key)) {
      hits.push(nextTrail);
    }
    hits.push(...findForbiddenKeys(entry, nextTrail));
  }
  return hits;
}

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
    rabbitmqPassword: 'secret-password-strong',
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
    revalidateSecret: 'test-revalidate-secret-strong-2026',
    internalServiceSecret: 'test-internal-secret-strong-2026',
    guestOrderTokenSecret: 'test-guest-order-hmac-secret-2026',
    merchantReceiverAccountLast4Allowlist: [],
    merchantReceiverNameKeywords: [...DEFAULT_MERCHANT_RECEIVER_NAME_KEYWORDS],
    merchantReceiverNameStrictCheck: false,
    receiptAmountToleranceVnd: DEFAULT_RECEIPT_AMOUNT_TOLERANCE_VND,
    chatAbuseStrikeWindowSec: DEFAULT_CHAT_ABUSE_STRIKE_WINDOW_SEC,
    chatAbuseCooldownSec: DEFAULT_CHAT_ABUSE_COOLDOWN_SEC,
    chatAbuseLockSec: DEFAULT_CHAT_ABUSE_LOCK_SEC,
    chatAbuseFraudLockSec: DEFAULT_CHAT_ABUSE_FRAUD_LOCK_SEC,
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

function makeCustomer(
  sub: string,
  loyaltyTier: 'BRONZE' | 'MEMBER' | 'SILVER' | 'GOLD' | 'DIAMOND' = 'SILVER',
): JwtAccessPayload {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub,
    email: `${sub.slice(0, 8)}@tryvibe.vn`,
    roles: [Role.CUSTOMER],
    permissions: [],
    supplierId: null,
    loyaltyTier: loyaltyTier === 'BRONZE' ? 'MEMBER' : loyaltyTier,
    mfaVerified: false,
    permissionVersion: 1,
    jti: `jti-${sub.slice(0, 8)}`,
    iat: now - 30,
    exp: now + 900,
  };
}

function makeProxyResult<T>(status: number, body: T): ProxyResponseResult<T> {
  return {
    status,
    ok: status >= 200 && status < 300,
    body,
    rawText: JSON.stringify(body),
    contentType: 'application/json',
    setCookies: [],
  };
}

function createCaptureRes() {
  let statusCode = 200;
  let capturedBody: unknown = undefined;
  const headers: Record<string, unknown> = {};

  const res = {
    setHeader: vi.fn((key: string, val: unknown) => {
      headers[key.toLowerCase()] = val;
    }),
    status: vi.fn((code: number) => {
      statusCode = code;
      return res;
    }),
    type: vi.fn(() => res),
    send: vi.fn((body?: unknown) => {
      capturedBody = body;
      return res;
    }),
    json: vi.fn((body: unknown) => {
      capturedBody = body;
      return res;
    }),
  } as unknown as Response;

  return {
    res,
    getStatus: () => statusCode,
    getBody: () => capturedBody,
    getHeaders: () => headers,
  };
}

function createMockRedis(): BffRedisService {
  return {
    getSafe: vi.fn(async () => null),
    setSafe: vi.fn(async () => false),
    delSafe: vi.fn(async () => false),
    incrWithTtlSafe: vi.fn(async () => null),
    isConnected: vi.fn(() => false),
  } as unknown as BffRedisService;
}

function daysAgoIso(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString();
}

function makeDeliveredOrder(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: ORDER_A_ID,
    orderCode: 'ORD-2026-009901',
    userId: CUSTOMER_A_ID,
    status: 'DELIVERED',
    deliveredAt: daysAgoIso(2),
    completedAt: null,
    createdAt: daysAgoIso(4),
    updatedAt: daysAgoIso(2),
    // Poisoned Layer-5 cost fields from internal order record
    seedingCogsVnd: 120_000,
    items: [
      {
        id: ITEM_SHIRT_ID,
        orderId: ORDER_A_ID,
        productId: PROD_SHIRT_ID,
        variantId: VAR_WHITE_ID,
        skuId: SKU_WHITE_M,
        skuCode: 'TV-SHIRT-WHT-M',
        productName: 'Áo Sơ Mi Oxford The CEO',
        colorName: 'Trắng Ngà',
        sizeCode: 'M',
        imageUrl: 'http://127.0.0.1:9000/atelier-public/shirt-white.webp',
        unitPriceVnd: 1_450_000,
        qty: 1,
        cancelledQty: 0,
        isReturnable: true,
        // Poisoned Layer-5 cost fields
        unitCostSnapshotVnd: 480_000,
        unit_cost_snapshot_vnd: 480_000,
        cogsTotalVnd: 480_000,
        supplierBatchCode: 'BATCH-SECRET-01',
      },
    ],
    ...overrides,
  };
}

function makeCatalogShirtProduct(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: PROD_SHIRT_ID,
    slug: 'ao-so-mi-oxford-the-ceo',
    name: 'Áo Sơ Mi Oxford The CEO',
    sizeChart: {
      id: 'sc-shirt-01',
      code: 'SC-TOPS-W',
      name: 'Bảng size Áo Sơ Mi',
      gender: 'FEMALE',
      garmentCategory: 'TOP',
      rows: [
        {
          sizeCode: 'S',
          heightMinCm: 152,
          heightMaxCm: 160,
          weightMinKg: 44,
          weightMaxKg: 51,
          bustCm: 84,
          waistCm: 66,
        },
        {
          sizeCode: 'M',
          heightMinCm: 158,
          heightMaxCm: 165,
          weightMinKg: 51,
          weightMaxKg: 58,
          bustCm: 88,
          waistCm: 70,
        },
        {
          sizeCode: 'L',
          heightMinCm: 163,
          heightMaxCm: 170,
          weightMinKg: 58,
          weightMaxKg: 66,
          bustCm: 92,
          waistCm: 75,
        },
        {
          sizeCode: 'XL',
          heightMinCm: 168,
          heightMaxCm: 176,
          weightMinKg: 66,
          weightMaxKg: 75,
          bustCm: 98,
          waistCm: 82,
        },
      ],
    },
    variants: [
      {
        id: VAR_WHITE_ID,
        productId: PROD_SHIRT_ID,
        colorName: 'Trắng Ngà',
        colorHex: '#F7F4EE',
        lookbookMainUrl: 'http://127.0.0.1:9000/atelier-public/shirt-white.webp',
        skus: [
          {
            id: SKU_WHITE_S,
            variantId: VAR_WHITE_ID,
            skuCode: 'TV-SHIRT-WHT-S',
            sizeCode: 'S',
            basePriceVnd: 1_450_000,
            salePriceVnd: 1_450_000,
            costPriceVnd: 450_000,
            cost_price_vnd: 450_000,
            weighted_avg_cost_vnd: 455_000,
            supplierId: 'sup-secret-1',
            inStock: true,
            isReturnable: true,
          },
          {
            id: SKU_WHITE_M,
            variantId: VAR_WHITE_ID,
            skuCode: 'TV-SHIRT-WHT-M',
            sizeCode: 'M',
            basePriceVnd: 1_450_000,
            salePriceVnd: 1_450_000,
            costPriceVnd: 460_000,
            weighted_avg_cost_vnd: 465_000,
            supplierId: 'sup-secret-1',
            inStock: true,
            isReturnable: true,
          },
          {
            id: SKU_WHITE_L,
            variantId: VAR_WHITE_ID,
            skuCode: 'TV-SHIRT-WHT-L',
            sizeCode: 'L',
            basePriceVnd: 1_450_000,
            salePriceVnd: 1_450_000,
            costPriceVnd: 470_000,
            weighted_avg_cost_vnd: 475_000,
            grossMarginPct: 67.5,
            supplierId: 'sup-secret-1',
            inStock: true,
            isReturnable: true,
          },
          {
            id: SKU_WHITE_XL,
            variantId: VAR_WHITE_ID,
            skuCode: 'TV-SHIRT-WHT-XL',
            sizeCode: 'XL',
            basePriceVnd: 1_490_000,
            salePriceVnd: 1_490_000,
            costPriceVnd: 485_000,
            supplierId: 'sup-secret-1',
            inStock: true,
            isReturnable: true,
          },
        ],
      },
      {
        id: VAR_NAVY_ID,
        productId: PROD_SHIRT_ID,
        colorName: 'Xanh Navy',
        colorHex: '#1D2944',
        lookbookMainUrl: 'http://127.0.0.1:9000/atelier-public/shirt-navy.webp',
        skus: [
          {
            id: SKU_NAVY_L,
            variantId: VAR_NAVY_ID,
            skuCode: 'TV-SHIRT-NVY-L',
            sizeCode: 'L',
            basePriceVnd: 1_450_000,
            salePriceVnd: 1_450_000,
            costPriceVnd: 470_000,
            supplierId: 'sup-secret-1',
            inStock: true,
            isReturnable: true,
          },
        ],
      },
    ],
    ...overrides,
  };
}

function createHarness(
  requestHandler: (opts: ProxyRequestOptions) => Promise<ProxyResponseResult> | ProxyResponseResult,
  verifiedUser: JwtAccessPayload | null = makeCustomer(CUSTOMER_A_ID),
) {
  const config = createMockConfig();
  const proxyRequests: ProxyRequestOptions[] = [];
  const proxy = {
    request: vi.fn(async (opts: ProxyRequestOptions) => {
      proxyRequests.push(opts);
      return await requestHandler(opts);
    }),
    extractClientIp: vi.fn(() => '127.0.0.1'),
    sendProxyResponse: vi.fn(
      (res: Response, upstream: ProxyResponseResult, transform?: (p: unknown) => unknown) => {
        const finalBody = transform ? transform(upstream.body) : upstream.body;
        res.status(upstream.status).json(finalBody);
      },
    ),
  } as unknown as HttpProxyService;

  const redis = createMockRedis();
  const jwtVerifier = {
    verifyRequestOptional: vi.fn(async () => verifiedUser),
    verifyRequest: vi.fn(async () => {
      if (!verifiedUser) {
        throw new HttpException(
          { statusCode: 401, code: ErrorCode.UNAUTHORIZED, message: 'Missing JWT' },
          HttpStatus.UNAUTHORIZED,
        );
      }
      return verifiedUser;
    }),
  } as unknown as JwtVerifierService;

  const realtime = {
    emitChatSessionEvent: vi.fn(),
  } as unknown as RealtimeGateway;
  const rootRealtime = {
    emitChatSessionEvent: vi.fn(),
  } as unknown as RootRealtimeGateway;

  const service = new SizeExchangeBffService(config, proxy);
  const controller = new StorefrontStage9aChatController(
    config,
    proxy,
    redis,
    jwtVerifier,
    realtime,
    rootRealtime,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    service,
  );

  return { config, proxy, proxyRequests, service, controller, jwtVerifier };
}

describe('Stage 2 BFF — Chatbot Size Exchange (DoD 2, 3, 4, 5)', () => {
  // ==========================================================================
  // DoD 2: Auto JWT order lookup, READY_TO_EXCHANGE, Submit RMA + 409 Conflict
  // ==========================================================================

  it('DoD 2.1: auto-resolves customer delivered order via JWT (no orderCode), computes Size M -> L with live stock READY_TO_EXCHANGE, and strips ALL cost fields', async () => {
    const userA = makeCustomer(CUSTOMER_A_ID, 'SILVER');
    const { controller, proxyRequests } = createHarness((opts) => {
      if (opts.url.endsWith('/v1/orders/me')) {
        expect(opts.extraHeaders?.['x-user-id']).toBe(CUSTOMER_A_ID);
        expect(opts.extraHeaders?.['x-internal-secret']).toBeUndefined();
        return makeProxyResult(200, { success: true, data: [makeDeliveredOrder()] });
      }
      if (opts.url.endsWith('/v1/orders/ORD-2026-009901/rma')) {
        return makeProxyResult(200, { success: true, data: [] });
      }
      if (opts.url.includes(`/v1/catalog/admin/products/${PROD_SHIRT_ID}`)) {
        return makeProxyResult(200, { success: true, data: makeCatalogShirtProduct() });
      }
      if (opts.url.endsWith('/v1/inventory/availability/batch')) {
        return makeProxyResult(200, {
          success: true,
          data: {
            items: {
              [SKU_WHITE_S]: { skuId: SKU_WHITE_S, availableQty: 3 },
              [SKU_WHITE_M]: { skuId: SKU_WHITE_M, availableQty: 4 },
              [SKU_WHITE_L]: { skuId: SKU_WHITE_L, availableQty: 5 },
              [SKU_WHITE_XL]: { skuId: SKU_WHITE_XL, availableQty: 2 },
              [SKU_NAVY_L]: { skuId: SKU_NAVY_L, availableQty: 6 },
            },
          },
        });
      }
      return makeProxyResult(404, { success: false });
    }, userA);

    const capture = createCaptureRes();
    const req = {
      headers: { authorization: 'Bearer valid-customer-jwt' },
      user: userA,
    } as unknown as AuthenticatedRequest;

    await controller.evaluateSizeExchange(
      { fitDirection: SizeExchangeFitDirection.LARGER },
      req,
      capture.res,
      userA,
    );

    expect(capture.getStatus()).toBe(200);
    const body = capture.getBody() as { success: boolean; data: Record<string, unknown> };
    expect(body.success).toBe(true);
    expect(body.data.resolutionStatus).toBe(SizeExchangeResolutionStatus.READY_TO_EXCHANGE);

    const card = body.data.card as Record<string, unknown>;
    expect(card.type).toBe('SIZE_EXCHANGE_CARD');
    expect(card.orderCode).toBe('ORD-2026-009901');
    expect(card.currentSize).toBe('M');
    expect(card.targetSize).toBe('L');
    expect(card.targetSkuId).toBe(SKU_WHITE_L);
    expect(card.availableQty).toBe(5);
    expect(card.sameColorInStock).toBe(true);
    expect(card.exchangeWindowDays).toBe(14);
    expect(card.remainingReturnDays).toBeGreaterThanOrEqual(4);
    expect(card.remainingExchangeableQty).toBe(1);
    expect(card.priceDifferenceVnd).toBe(0);

    const altSizes = card.alternativeSizesInStock as Array<Record<string, unknown>>;
    expect(altSizes.some((s) => s.sizeCode === 'XL' && s.availableQty === 2)).toBe(true);

    // DoD 5: 0 WAC / COGS / cost_price / supplier leaks
    expect(findForbiddenKeys(body)).toEqual([]);
    // Zero x-internal-secret sent on customer order calls
    const orderCalls = proxyRequests.filter((r) => r.url.includes(':4006'));
    expect(orderCalls.length).toBeGreaterThanOrEqual(2);
    for (const call of orderCalls) {
      expect(call.extraHeaders?.['x-internal-secret']).toBeUndefined();
    }
  });

  it('DoD 2.2: uses SizeLadderResolver.recommendSizeByMeasurements when body measurements & sizeChart are provided', async () => {
    const userA = makeCustomer(CUSTOMER_A_ID, 'GOLD');
    const { service } = createHarness((opts) => {
      if (opts.url.endsWith('/v1/orders/me')) {
        return makeProxyResult(200, { success: true, data: [makeDeliveredOrder()] });
      }
      if (opts.url.endsWith('/v1/orders/ORD-2026-009901/rma')) {
        return makeProxyResult(200, { success: true, data: [] });
      }
      if (opts.url.includes(`/v1/catalog/admin/products/${PROD_SHIRT_ID}`)) {
        return makeProxyResult(200, { success: true, data: makeCatalogShirtProduct() });
      }
      if (opts.url.endsWith('/v1/inventory/availability/batch')) {
        return makeProxyResult(200, {
          success: true,
          data: {
            items: {
              [SKU_WHITE_L]: { skuId: SKU_WHITE_L, availableQty: 3 },
              [SKU_WHITE_XL]: { skuId: SKU_WHITE_XL, availableQty: 4 },
            },
          },
        });
      }
      return makeProxyResult(404, { success: false });
    }, userA);

    const result = await service.evaluateCustomerSizeExchange(
      userA,
      {
        fitDirection: SizeExchangeFitDirection.LARGER,
        measurements: { heightCm: 172, weightKg: 70, bustCm: 97, waistCm: 81 },
      },
      undefined,
      'corr-measure-1',
    );

    expect(result.resolutionStatus).toBe(SizeExchangeResolutionStatus.READY_TO_EXCHANGE);
    expect(result.card.targetSize).toBe('XL');
    expect(result.card.targetSkuId).toBe(SKU_WHITE_XL);
    expect(result.card.availableQty).toBe(4);
    expect(result.card.exchangeWindowDays).toBe(14);
  });

  it('DoD 2.3: submits quick SIZE_EXCHANGE RMA to order-rma (:4006), links session context to :4010, and blocks duplicate RMA with 409 Conflict', async () => {
    const userA = makeCustomer(CUSTOMER_A_ID, 'SILVER');
    let createdRmas: Array<Record<string, unknown>> = [];
    let syncedSessionPayload: unknown = null;
    let submittedOrderRmaBody: Record<string, unknown> | null = null;

    const { controller } = createHarness((opts) => {
      if (opts.method === 'GET' && opts.url.endsWith('/v1/orders/ORD-2026-009901')) {
        return makeProxyResult(200, { success: true, data: makeDeliveredOrder() });
      }
      if (opts.method === 'GET' && opts.url.endsWith('/v1/orders/ORD-2026-009901/rma')) {
        return makeProxyResult(200, { success: true, data: createdRmas });
      }
      if (opts.method === 'POST' && opts.url.endsWith('/v1/inventory/availability/batch')) {
        return makeProxyResult(200, {
          success: true,
          data: {
            items: {
              [SKU_WHITE_L]: { skuId: SKU_WHITE_L, availableQty: 5 },
            },
          },
        });
      }
      if (opts.method === 'POST' && opts.url.endsWith('/v1/orders/ORD-2026-009901/rma')) {
        submittedOrderRmaBody = opts.body as Record<string, unknown>;
        const newRma = {
          id: '99999999-9999-4999-8999-999999999901',
          rmaCode: 'RMA-2026-880011',
          status: 'RMA_REQUESTED',
          rmaType: RmaType.SIZE_EXCHANGE,
          createdAt: '2026-12-20T14:00:00.000Z',
          // Poisoned cost field
          costPriceVnd: 460_000,
          items: [
            {
              orderItemId: ITEM_SHIRT_ID,
              skuId: SKU_WHITE_M,
              qty: 1,
            },
          ],
        };
        createdRmas = [newRma];
        return makeProxyResult(201, { success: true, data: newRma });
      }
      if (
        opts.method === 'POST' &&
        opts.url.endsWith('/internal/chatbot/sessions/sess-chat-01/size-exchange-context')
      ) {
        syncedSessionPayload = opts.body;
        expect(opts.extraHeaders?.['x-internal-secret']).toBe('test-internal-secret-strong-2026');
        return makeProxyResult(200, { success: true, data: { updated: true } });
      }
      return makeProxyResult(404, { success: false });
    }, userA);

    const req = {
      headers: { authorization: 'Bearer valid-customer-jwt' },
      user: userA,
    } as unknown as AuthenticatedRequest;

    // 1st submit -> 201 Created
    const firstCapture = createCaptureRes();
    await controller.submitSizeExchange(
      {
        orderCode: 'ORD-2026-009901',
        orderItemId: ITEM_SHIRT_ID,
        targetSkuId: SKU_WHITE_L,
        targetSize: 'L',
        qty: 1,
        fitDirection: SizeExchangeFitDirection.LARGER,
        reasonNote: 'Áo hơi chật vai',
        sessionId: 'sess-chat-01',
      },
      req,
      firstCapture.res,
      userA,
    );

    expect(firstCapture.getStatus()).toBe(201);
    const firstBody = firstCapture.getBody() as { success: boolean; data: Record<string, unknown> };
    expect(firstBody.success).toBe(true);
    expect(firstBody.data.rmaCode).toBe('RMA-2026-880011');
    expect(firstBody.data.rmaType).toBe('SIZE_EXCHANGE');
    expect(firstBody.data.fromSize).toBe('M');
    expect(firstBody.data.targetSize).toBe('L');
    expect(firstBody.data.detailHref).toBe('/don-hang/ORD-2026-009901');
    expect(findForbiddenKeys(firstBody)).toEqual([]);

    // Exact order-rma payload verification
    expect(submittedOrderRmaBody).toMatchObject({
      orderItemId: ITEM_SHIRT_ID,
      type: RmaType.SIZE_EXCHANGE,
      rmaType: RmaType.SIZE_EXCHANGE,
      reasonCode: RmaReasonCode.SAI_KICH_CO_CHAT,
      targetSkuId: SKU_WHITE_L,
      replacementSkuId: SKU_WHITE_L,
      qty: 1,
    });

    // Verify :4010 session context sync
    expect(syncedSessionPayload).toBeTruthy();
    const syncObj = syncedSessionPayload as { sizeExchangeContext: Record<string, unknown> };
    expect(syncObj.sizeExchangeContext.orderCode).toBe('ORD-2026-009901');
    expect(syncObj.sizeExchangeContext.rmaCode).toBe('RMA-2026-880011');
    expect(syncObj.sizeExchangeContext.currentSize).toBe('M');
    expect(syncObj.sizeExchangeContext.targetSize).toBe('L');
    expect(findForbiddenKeys(syncedSessionPayload)).toEqual([]);

    // 2nd duplicate submit -> 409 Conflict
    const secondCapture = createCaptureRes();
    await expect(
      controller.submitSizeExchange(
        {
          orderCode: 'ORD-2026-009901',
          orderItemId: ITEM_SHIRT_ID,
          targetSkuId: SKU_WHITE_L,
          targetSize: 'L',
          qty: 1,
        },
        req,
        secondCapture.res,
        userA,
      ),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof HttpException &&
        err.getStatus() === HttpStatus.CONFLICT &&
        JSON.stringify(err.getResponse()).includes('RMA-2026-880011')
      );
    });
  });

  it('DoD 2.4: preserves upstream 409 Conflict when order-rma rejects a racing duplicate RMA and rejects out-of-stock target SKU on submit', async () => {
    const userA = makeCustomer(CUSTOMER_A_ID);
    const { service } = createHarness((opts) => {
      if (opts.method === 'GET' && opts.url.endsWith('/v1/orders/ORD-2026-009901')) {
        return makeProxyResult(200, { success: true, data: makeDeliveredOrder() });
      }
      if (opts.method === 'GET' && opts.url.endsWith('/v1/orders/ORD-2026-009901/rma')) {
        return makeProxyResult(200, { success: true, data: [] });
      }
      if (opts.method === 'POST' && opts.url.endsWith('/v1/inventory/availability/batch')) {
        const body = opts.body as { skuIds: string[] };
        const qty = body.skuIds.includes(SKU_WHITE_XL) ? 0 : 2;
        return makeProxyResult(200, {
          success: true,
          data: { items: { [body.skuIds[0]!]: { skuId: body.skuIds[0]!, availableQty: qty } } },
        });
      }
      if (opts.method === 'POST' && opts.url.endsWith('/v1/orders/ORD-2026-009901/rma')) {
        return makeProxyResult(409, {
          success: false,
          error: {
            code: ErrorCode.CONFLICT,
            message: 'Sản phẩm đã có yêu cầu đổi/trả cho 1/1 sản phẩm.',
          },
        });
      }
      return makeProxyResult(404, { success: false });
    }, userA);

    // Out-of-stock target SKU -> 409 INSUFFICIENT_STOCK
    await expect(
      service.submitQuickSizeExchange(
        userA,
        {
          orderCode: 'ORD-2026-009901',
          orderItemId: ITEM_SHIRT_ID,
          targetSkuId: SKU_WHITE_XL,
          targetSize: 'XL',
          qty: 1,
        },
        undefined,
        'corr-oos-submit',
      ),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof HttpException && err.getStatus() === HttpStatus.CONFLICT,
    );

    // Racing duplicate RMA -> upstream 409 preserved
    await expect(
      service.submitQuickSizeExchange(
        userA,
        {
          orderCode: 'ORD-2026-009901',
          orderItemId: ITEM_SHIRT_ID,
          targetSkuId: SKU_WHITE_L,
          targetSize: 'L',
          qty: 1,
        },
        undefined,
        'corr-dup-race',
      ),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof HttpException && err.getStatus() === HttpStatus.CONFLICT,
    );
  });

  it('DoD 2.5: sendMessage cleanly forwards verified caller Authorization Bearer header to mcp-copilot (:4010)', async () => {
    const userA = makeCustomer(CUSTOMER_A_ID);
    const { controller, proxyRequests } = createHarness((opts) => {
      if (opts.url.endsWith('/v1/orders/me')) {
        return makeProxyResult(200, { success: true, data: [makeDeliveredOrder()] });
      }
      if (opts.url.includes('/internal/chatbot/storefront/sessions/sess-jwt-1/messages')) {
        return makeProxyResult(200, {
          success: true,
          data: { reply: 'Đã kiểm tra đơn hàng cho Quý khách.' },
        });
      }
      return makeProxyResult(200, { success: true, data: {} });
    }, userA);

    const capture = createCaptureRes();
    const req = {
      headers: {
        authorization: 'Bearer eyJhbGciOiJSUzI1NiJ9.customer-payload.sig',
      },
      user: userA,
    } as unknown as AuthenticatedRequest;

    await controller.sendMessage(
      'sess-jwt-1',
      { message: 'Áo mình mới nhận mặc hơi chật vai, đổi sang size lớn hơn được không?' },
      req,
      capture.res,
    );

    expect(capture.getStatus()).toBe(200);
    const mcpCall = proxyRequests.find((r) =>
      r.url.includes('/internal/chatbot/storefront/sessions/sess-jwt-1/messages'),
    );
    expect(mcpCall).toBeDefined();
    expect(mcpCall?.extraHeaders?.[HTTP_HEADERS.AUTHORIZATION]).toBe(
      'Bearer eyJhbGciOiJSUzI1NiJ9.customer-payload.sig',
    );
    expect(mcpCall?.req).toBe(req);
  });

  // ==========================================================================
  // DoD 3: Multi-item NEEDS_ITEM_SELECTION, TARGET_SIZE_OUT_OF_STOCK + alt color
  // ==========================================================================

  it('DoD 3.1: returns NEEDS_ITEM_SELECTION when customer has multiple delivered items, then resolves unambiguously via Vietnamese productKeyword', async () => {
    const userA = makeCustomer(CUSTOMER_A_ID);
    const multiItemOrder = makeDeliveredOrder({
      items: [
        ...makeDeliveredOrder().items,
        {
          id: ITEM_PANTS_ID,
          orderId: ORDER_A_ID,
          productId: PROD_PANTS_ID,
          variantId: '66666666-6666-4666-8666-666666666669',
          skuId: SKU_PANTS_M,
          skuCode: 'TV-PANTS-BLK-30',
          productName: 'Quần Tây Ống Đứng Đen',
          colorName: 'Đen',
          sizeCode: '30',
          imageUrl: 'http://127.0.0.1:9000/atelier-public/pants-black.webp',
          unitPriceVnd: 1_250_000,
          qty: 1,
          cancelledQty: 0,
          isReturnable: true,
        },
      ],
    });

    const { service } = createHarness((opts) => {
      if (opts.url.endsWith('/v1/orders/me')) {
        return makeProxyResult(200, { success: true, data: [multiItemOrder] });
      }
      if (opts.url.endsWith('/v1/orders/ORD-2026-009901/rma')) {
        return makeProxyResult(200, { success: true, data: [] });
      }
      if (opts.url.includes(`/v1/catalog/admin/products/${PROD_SHIRT_ID}`)) {
        return makeProxyResult(200, { success: true, data: makeCatalogShirtProduct() });
      }
      if (opts.url.endsWith('/v1/inventory/availability/batch')) {
        return makeProxyResult(200, {
          success: true,
          data: { items: { [SKU_WHITE_L]: { skuId: SKU_WHITE_L, availableQty: 3 } } },
        });
      }
      return makeProxyResult(404, { success: false });
    }, userA);

    // Step 1: Ambiguous (no keyword / no orderItemId) -> NEEDS_ITEM_SELECTION
    const ambiguous = await service.evaluateCustomerSizeExchange(
      userA,
      { fitDirection: SizeExchangeFitDirection.LARGER },
      undefined,
      'corr-multi-1',
    );
    expect(ambiguous.resolutionStatus).toBe(SizeExchangeResolutionStatus.NEEDS_ITEM_SELECTION);
    expect(ambiguous.card.selectableItems).toHaveLength(2);
    expect(ambiguous.card.selectableItems.map((i) => i.orderItemId)).toEqual([
      ITEM_SHIRT_ID,
      ITEM_PANTS_ID,
    ]);

    // Step 2: Narrow with Vietnamese keyword "sơ mi" -> READY_TO_EXCHANGE
    const narrowed = await service.evaluateCustomerSizeExchange(
      userA,
      { productKeyword: 'sơ mi', fitDirection: SizeExchangeFitDirection.LARGER },
      undefined,
      'corr-multi-2',
    );
    expect(narrowed.resolutionStatus).toBe(SizeExchangeResolutionStatus.READY_TO_EXCHANGE);
    expect(narrowed.card.orderItemId).toBe(ITEM_SHIRT_ID);
    expect(narrowed.card.targetSize).toBe('L');
  });

  it('DoD 3.1b: disambiguates 2 shirts (Áo Sơ Mi Lụa vs Áo Blazer Len) without looping even with follow-up prompt metadata ("đã mua Size M", "trong đơn")', async () => {
    const userA = makeCustomer(CUSTOMER_A_ID);
    const twoShirtsOrder = makeDeliveredOrder({
      items: [
        ...makeDeliveredOrder().items,
        {
          id: ITEM_PANTS_ID,
          orderId: ORDER_A_ID,
          productId: PROD_PANTS_ID,
          variantId: '66666666-6666-4666-8666-666666666669',
          skuId: SKU_PANTS_M,
          skuCode: 'TV-BLAZER-BLK-M',
          productName: 'Áo Blazer Len Cashmere',
          colorName: 'Đen',
          sizeCode: 'M',
          imageUrl: 'http://127.0.0.1:9000/atelier-public/blazer-black.webp',
          unitPriceVnd: 2_450_000,
          qty: 1,
          cancelledQty: 0,
          isReturnable: true,
        },
      ],
    });

    const { service } = createHarness((opts) => {
      if (opts.url.endsWith('/v1/orders/me') || opts.url.endsWith('/v1/orders/ORD-2026-009901')) {
        return makeProxyResult(200, {
          success: true,
          data: opts.url.endsWith('/me') ? [twoShirtsOrder] : twoShirtsOrder,
        });
      }
      if (opts.url.endsWith('/v1/orders/ORD-2026-009901/rma')) {
        return makeProxyResult(200, { success: true, data: [] });
      }
      if (opts.url.includes(`/v1/catalog/admin/products/${PROD_SHIRT_ID}`)) {
        return makeProxyResult(200, { success: true, data: makeCatalogShirtProduct() });
      }
      if (opts.url.endsWith('/v1/inventory/availability/batch')) {
        return makeProxyResult(200, {
          success: true,
          data: { items: { [SKU_WHITE_L]: { skuId: SKU_WHITE_L, availableQty: 5 } } },
        });
      }
      return makeProxyResult(404, { success: false });
    }, userA);

    // Follow-up picker string containing "(đã mua Size M) trong" must resolve ONLY Áo Sơ Mi Oxford The CEO (no loop!)
    const resolved = await service.evaluateCustomerSizeExchange(
      userA,
      {
        orderCode: 'ORD-2026-009901',
        productKeyword: 'Áo Sơ Mi Oxford The CEO màu Trắng Ngà (đã mua Size M) trong',
        fitDirection: SizeExchangeFitDirection.LARGER,
      },
      undefined,
      'corr-two-shirts-1',
    );
    expect(resolved.resolutionStatus).toBe(SizeExchangeResolutionStatus.READY_TO_EXCHANGE);
    expect(resolved.card.orderItemId).toBe(ITEM_SHIRT_ID);
    expect(resolved.card.productName).toBe('Áo Sơ Mi Oxford The CEO');
    expect(resolved.card.targetSize).toBe('L');

    // Also verifies cardigan garment hint disambiguation
    const cardiganOrder = makeDeliveredOrder({
      items: [
        {
          ...makeDeliveredOrder().items[0],
          productName: 'Áo Cardigan Dệt Kim',
          colorName: 'Kem',
        },
        {
          id: ITEM_PANTS_ID,
          orderId: ORDER_A_ID,
          productId: PROD_PANTS_ID,
          variantId: '66666666-6666-4666-8666-666666666669',
          skuId: SKU_PANTS_M,
          skuCode: 'TV-PANTS-BLK-30',
          productName: 'Quần Tây Ống Đứng Đen',
          colorName: 'Đen',
          sizeCode: '30',
          imageUrl: null,
          unitPriceVnd: 1_250_000,
          qty: 1,
          cancelledQty: 0,
          isReturnable: true,
        },
      ],
    });
    const cardiganHarness = createHarness((opts) => {
      if (opts.url.endsWith('/v1/orders/me')) {
        return makeProxyResult(200, { success: true, data: [cardiganOrder] });
      }
      if (opts.url.endsWith('/v1/orders/ORD-2026-009901/rma')) {
        return makeProxyResult(200, { success: true, data: [] });
      }
      if (opts.url.includes(`/v1/catalog/admin/products/${PROD_SHIRT_ID}`)) {
        return makeProxyResult(200, {
          success: true,
          data: makeCatalogShirtProduct({ name: 'Áo Cardigan Dệt Kim' }),
        });
      }
      if (opts.url.endsWith('/v1/inventory/availability/batch')) {
        return makeProxyResult(200, {
          success: true,
          data: { items: { [SKU_WHITE_L]: { skuId: SKU_WHITE_L, availableQty: 3 } } },
        });
      }
      return makeProxyResult(404, { success: false });
    }, userA);

    const cardiganRes = await cardiganHarness.service.evaluateCustomerSizeExchange(
      userA,
      { productKeyword: 'áo cardigan', fitDirection: SizeExchangeFitDirection.LARGER },
      undefined,
      'corr-cardigan',
    );
    expect(cardiganRes.resolutionStatus).toBe(SizeExchangeResolutionStatus.READY_TO_EXCHANGE);
    expect(cardiganRes.card.orderItemId).toBe(ITEM_SHIRT_ID);
  });

  it('DoD 3.2: returns TARGET_SIZE_OUT_OF_STOCK with alternativeColorsInStock when same color targetSize has 0 live stock', async () => {
    const userA = makeCustomer(CUSTOMER_A_ID);
    const { service } = createHarness((opts) => {
      if (opts.url.endsWith('/v1/orders/me')) {
        return makeProxyResult(200, { success: true, data: [makeDeliveredOrder()] });
      }
      if (opts.url.endsWith('/v1/orders/ORD-2026-009901/rma')) {
        return makeProxyResult(200, { success: true, data: [] });
      }
      if (opts.url.includes(`/v1/catalog/admin/products/${PROD_SHIRT_ID}`)) {
        return makeProxyResult(200, { success: true, data: makeCatalogShirtProduct() });
      }
      if (opts.url.endsWith('/v1/inventory/availability/batch')) {
        return makeProxyResult(200, {
          success: true,
          data: {
            items: {
              [SKU_WHITE_L]: { skuId: SKU_WHITE_L, availableQty: 0 },
              [SKU_WHITE_XL]: { skuId: SKU_WHITE_XL, availableQty: 2 },
              [SKU_NAVY_L]: { skuId: SKU_NAVY_L, availableQty: 4 },
            },
          },
        });
      }
      return makeProxyResult(404, { success: false });
    }, userA);

    const res = await service.evaluateCustomerSizeExchange(
      userA,
      { fitDirection: SizeExchangeFitDirection.LARGER },
      undefined,
      'corr-oos-alt',
    );

    expect(res.resolutionStatus).toBe(SizeExchangeResolutionStatus.TARGET_SIZE_OUT_OF_STOCK);
    expect(res.card.sameColorInStock).toBe(false);
    expect(res.card.availableQty).toBe(0);
    expect(res.card.targetSize).toBe('L');
    expect(res.card.alternativeColorsInStock).toHaveLength(1);
    expect(res.card.alternativeColorsInStock[0]).toMatchObject({
      colorName: 'Xanh Navy',
      skuId: SKU_NAVY_L,
      sizeCode: 'L',
      availableQty: 4,
    });
    expect(res.card.alternativeSizesInStock.some((s) => s.sizeCode === 'XL')).toBe(true);
    expect(findForbiddenKeys(res)).toEqual([]);
  });

  it('DoD 3.3: handles FREESIZE_OR_BOUNDARY, ALREADY_HAS_ACTIVE_RMA, ORDER_NOT_DELIVERED, and NO_DELIVERED_ORDERS cleanly', async () => {
    const userA = makeCustomer(CUSTOMER_A_ID);

    // (a) FREESIZE
    const freeSizeHarness = createHarness((opts) => {
      if (opts.url.endsWith('/v1/orders/me')) {
        return makeProxyResult(200, {
          success: true,
          data: [
            makeDeliveredOrder({
              items: [
                {
                  ...makeDeliveredOrder().items[0],
                  skuId: SKU_FREESIZE,
                  sizeCode: 'FREESIZE',
                  productName: 'Khăn Lụa Choàng Cổ Freesize',
                },
              ],
            }),
          ],
        });
      }
      if (opts.url.endsWith('/v1/orders/ORD-2026-009901/rma')) {
        return makeProxyResult(200, { success: true, data: [] });
      }
      if (opts.url.includes('/v1/catalog/')) {
        return makeProxyResult(200, {
          success: true,
          data: makeCatalogShirtProduct({
            variants: [
              {
                id: VAR_WHITE_ID,
                productId: PROD_SHIRT_ID,
                colorName: 'Trắng Ngà',
                skus: [
                  {
                    id: SKU_FREESIZE,
                    variantId: VAR_WHITE_ID,
                    skuCode: 'TV-SCARF-FS',
                    sizeCode: 'FREESIZE',
                    basePriceVnd: 650_000,
                    salePriceVnd: 650_000,
                    inStock: true,
                    isReturnable: true,
                  },
                ],
              },
            ],
          }),
        });
      }
      if (opts.url.endsWith('/v1/inventory/availability/batch')) {
        return makeProxyResult(200, {
          success: true,
          data: { items: { [SKU_FREESIZE]: { skuId: SKU_FREESIZE, availableQty: 10 } } },
        });
      }
      return makeProxyResult(404, { success: false });
    }, userA);

    const freeRes = await freeSizeHarness.service.evaluateCustomerSizeExchange(
      userA,
      { fitDirection: SizeExchangeFitDirection.LARGER },
      undefined,
      'corr-fs',
    );
    expect(freeRes.resolutionStatus).toBe(SizeExchangeResolutionStatus.FREESIZE_OR_BOUNDARY);
    expect(freeRes.card.isFreeSize).toBe(true);

    // (b) ALREADY_HAS_ACTIVE_RMA
    const activeRmaHarness = createHarness((opts) => {
      if (opts.url.endsWith('/v1/orders/me')) {
        return makeProxyResult(200, { success: true, data: [makeDeliveredOrder()] });
      }
      if (opts.url.endsWith('/v1/orders/ORD-2026-009901/rma')) {
        return makeProxyResult(200, {
          success: true,
          data: [
            {
              id: 'rma-active-1',
              rmaCode: 'RMA-2026-001122',
              status: 'RMA_APPROVED',
              items: [{ orderItemId: ITEM_SHIRT_ID, skuId: SKU_WHITE_M, qty: 1 }],
            },
          ],
        });
      }
      if (opts.url.includes('/v1/catalog/')) {
        return makeProxyResult(200, { success: true, data: makeCatalogShirtProduct() });
      }
      if (opts.url.endsWith('/v1/inventory/availability/batch')) {
        return makeProxyResult(200, {
          success: true,
          data: { items: { [SKU_WHITE_L]: { skuId: SKU_WHITE_L, availableQty: 5 } } },
        });
      }
      return makeProxyResult(404, { success: false });
    }, userA);

    const activeRmaRes = await activeRmaHarness.service.evaluateCustomerSizeExchange(
      userA,
      { fitDirection: SizeExchangeFitDirection.LARGER },
      undefined,
      'corr-active-rma',
    );
    expect(activeRmaRes.resolutionStatus).toBe(
      SizeExchangeResolutionStatus.ALREADY_HAS_ACTIVE_RMA,
    );
    expect(activeRmaRes.card.existingRmaCode).toBe('RMA-2026-001122');
    expect(activeRmaRes.card.existingRmaStatus).toBe('RMA_APPROVED');

    // (c) ORDER_NOT_DELIVERED (explicit own order in SHIPPING status)
    const shippingHarness = createHarness((opts) => {
      if (opts.url.endsWith('/v1/orders/ORD-2026-009902')) {
        return makeProxyResult(200, {
          success: true,
          data: makeDeliveredOrder({
            orderCode: 'ORD-2026-009902',
            status: 'SHIPPING',
            deliveredAt: null,
          }),
        });
      }
      return makeProxyResult(404, { success: false });
    }, userA);

    const shippingRes = await shippingHarness.service.evaluateCustomerSizeExchange(
      userA,
      { orderCode: 'ORD-2026-009902', fitDirection: SizeExchangeFitDirection.LARGER },
      undefined,
      'corr-shipping',
    );
    expect(shippingRes.resolutionStatus).toBe(SizeExchangeResolutionStatus.ORDER_NOT_DELIVERED);

    // (d) NO_DELIVERED_ORDERS
    const emptyHarness = createHarness((opts) => {
      if (opts.url.endsWith('/v1/orders/me')) {
        return makeProxyResult(200, {
          success: true,
          data: [
            makeDeliveredOrder({
              orderCode: 'ORD-2026-009903',
              status: 'CONFIRMED',
              deliveredAt: null,
            }),
          ],
        });
      }
      return makeProxyResult(404, { success: false });
    }, userA);

    const emptyRes = await emptyHarness.service.evaluateCustomerSizeExchange(
      userA,
      { fitDirection: SizeExchangeFitDirection.LARGER },
      undefined,
      'corr-empty',
    );
    expect(emptyRes.resolutionStatus).toBe(SizeExchangeResolutionStatus.NO_DELIVERED_ORDERS);
  });

  // ==========================================================================
  // DoD 4: OUT_OF_EXCHANGE_WINDOW & Zero-IDOR (Customer B -> Customer A 403/404)
  // ==========================================================================

  it('DoD 4.1: applies YaMe universal 14-day exchange window across all tiers (10 days -> READY_TO_EXCHANGE, 16 days -> OUT_OF_EXCHANGE_WINDOW)', async () => {
    const setupOrderAt = (daysAgo: number) => {
      const deliveredOrder = makeDeliveredOrder({
        deliveredAt: daysAgoIso(daysAgo),
      });
      return (user: JwtAccessPayload) =>
        createHarness((opts) => {
          if (opts.url.endsWith('/v1/orders/me')) {
            return makeProxyResult(200, { success: true, data: [deliveredOrder] });
          }
          if (opts.url.endsWith('/v1/orders/ORD-2026-009901')) {
            return makeProxyResult(200, { success: true, data: deliveredOrder });
          }
          if (opts.url.endsWith('/v1/orders/ORD-2026-009901/rma')) {
            return makeProxyResult(200, { success: true, data: [] });
          }
          if (opts.url.includes(`/v1/catalog/admin/products/${PROD_SHIRT_ID}`)) {
            return makeProxyResult(200, { success: true, data: makeCatalogShirtProduct() });
          }
          if (opts.url.endsWith('/v1/inventory/availability/batch')) {
            return makeProxyResult(200, {
              success: true,
              data: { items: { [SKU_WHITE_L]: { skuId: SKU_WHITE_L, availableQty: 5 } } },
            });
          }
          return makeProxyResult(404, { success: false });
        }, user);
    };

    // Standard MEMBER/BRONZE customer at 10 days <= 14-day universal YaMe window -> READY_TO_EXCHANGE
    const memberUser = makeCustomer(CUSTOMER_A_ID, 'MEMBER');
    const withinWindowHarness = setupOrderAt(10)(memberUser);
    const withinEval = await withinWindowHarness.service.evaluateCustomerSizeExchange(
      memberUser,
      { fitDirection: SizeExchangeFitDirection.LARGER },
      undefined,
      'corr-within-14d',
    );
    expect(withinEval.resolutionStatus).toBe(SizeExchangeResolutionStatus.READY_TO_EXCHANGE);
    expect(withinEval.card.exchangeWindowDays).toBe(14);
    expect(withinEval.card.remainingReturnDays).toBeGreaterThanOrEqual(3);

    // Expired (> 14 days, e.g. 16 days) -> OUT_OF_EXCHANGE_WINDOW & submit 400 RMA_WINDOW_EXPIRED
    const expiredHarness = setupOrderAt(16)(memberUser);
    const expiredEval = await expiredHarness.service.evaluateCustomerSizeExchange(
      memberUser,
      { fitDirection: SizeExchangeFitDirection.LARGER },
      undefined,
      'corr-exp-16d',
    );
    expect(expiredEval.resolutionStatus).toBe(
      SizeExchangeResolutionStatus.OUT_OF_EXCHANGE_WINDOW,
    );
    expect(expiredEval.card.exchangeWindowDays).toBe(14);
    expect(expiredEval.card.daysSinceDelivery).toBeGreaterThanOrEqual(15);
    expect(expiredEval.card.remainingReturnDays).toBe(0);

    await expect(
      expiredHarness.service.submitQuickSizeExchange(
        memberUser,
        {
          orderCode: 'ORD-2026-009901',
          orderItemId: ITEM_SHIRT_ID,
          targetSkuId: SKU_WHITE_L,
          targetSize: 'L',
          qty: 1,
        },
        undefined,
        'corr-exp-submit',
      ),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof HttpException &&
        err.getStatus() === HttpStatus.BAD_REQUEST &&
        JSON.stringify(err.getResponse()).includes(ErrorCode.RMA_WINDOW_EXPIRED)
      );
    });
  });

  it('DoD 4.2: strictly blocks IDOR when Customer B attempts Customer A orderCode on BOTH evaluate and submit (403/404 with ZERO leakage)', async () => {
    const customerB = makeCustomer(CUSTOMER_B_ID, 'GOLD');
    const rmaCreateSpy = vi.fn();

    // Case A: order-rma returns 403 FORBIDDEN for Customer B
    const upstream403 = createHarness((opts) => {
      if (opts.url.endsWith('/v1/orders/ORD-2026-009901')) {
        expect(opts.extraHeaders?.['x-user-id']).toBe(CUSTOMER_B_ID);
        expect(opts.extraHeaders?.['x-internal-secret']).toBeUndefined();
        return makeProxyResult(403, {
          success: false,
          error: { code: ErrorCode.FORBIDDEN, message: 'Forbidden foreign order' },
        });
      }
      if (opts.method === 'POST' && opts.url.includes('/rma')) {
        rmaCreateSpy();
      }
      return makeProxyResult(404, { success: false });
    }, customerB);

    await expect(
      upstream403.service.evaluateCustomerSizeExchange(
        customerB,
        { orderCode: 'ORD-2026-009901', fitDirection: SizeExchangeFitDirection.LARGER },
        undefined,
        'corr-idor-1',
      ),
    ).rejects.toSatisfy((err: unknown) => {
      if (!(err instanceof HttpException)) return false;
      const serialized = JSON.stringify(err.getResponse());
      return (
        (err.getStatus() === HttpStatus.FORBIDDEN ||
          err.getStatus() === HttpStatus.NOT_FOUND) &&
        !serialized.includes('Áo Sơ Mi Lụa') &&
        !serialized.includes(CUSTOMER_A_ID)
      );
    });

    // Case B: Defense-in-depth — even if an upstream misconfiguration returns Customer A's order record,
    // BFF explicitly enforces order.userId === user.sub and blocks with 403 + ZERO leakage!
    const defenseInDepth = createHarness((opts) => {
      if (opts.url.endsWith('/v1/orders/ORD-2026-009901')) {
        return makeProxyResult(200, {
          success: true,
          data: makeDeliveredOrder({ userId: CUSTOMER_A_ID }),
        });
      }
      if (opts.method === 'POST' && opts.url.includes('/rma')) {
        rmaCreateSpy();
      }
      return makeProxyResult(404, { success: false });
    }, customerB);

    await expect(
      defenseInDepth.service.evaluateCustomerSizeExchange(
        customerB,
        { orderCode: 'ORD-2026-009901', fitDirection: SizeExchangeFitDirection.LARGER },
        undefined,
        'corr-idor-2',
      ),
    ).rejects.toSatisfy((err: unknown) => {
      if (!(err instanceof HttpException)) return false;
      const serialized = JSON.stringify(err.getResponse());
      return (
        err.getStatus() === HttpStatus.FORBIDDEN &&
        !serialized.includes('Áo Sơ Mi Lụa') &&
        !serialized.includes(CUSTOMER_A_ID)
      );
    });

    await expect(
      defenseInDepth.service.submitQuickSizeExchange(
        customerB,
        {
          orderCode: 'ORD-2026-009901',
          orderItemId: ITEM_SHIRT_ID,
          targetSkuId: SKU_WHITE_L,
          targetSize: 'L',
          qty: 1,
        },
        undefined,
        'corr-idor-submit',
      ),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof HttpException && err.getStatus() === HttpStatus.FORBIDDEN,
    );
    expect(rmaCreateSpy).not.toHaveBeenCalled();
  });

  it('DoD 4.3: both endpoints are protected by CustomerAuthGuard returning 401 AUTH_REQUIRED_FOR_SERVICE when unauthenticated', async () => {
    const evalGuards = Reflect.getMetadata(
      GUARDS_METADATA,
      StorefrontStage9aChatController.prototype.evaluateSizeExchange,
    ) as unknown[];
    const submitGuards = Reflect.getMetadata(
      GUARDS_METADATA,
      StorefrontStage9aChatController.prototype.submitSizeExchange,
    ) as unknown[];

    expect(evalGuards).toContain(CustomerAuthGuard);
    expect(submitGuards).toContain(CustomerAuthGuard);

    const { jwtVerifier, config } = createHarness(() => makeProxyResult(200, {}), null);
    const guard = new CustomerAuthGuard(jwtVerifier, config);
    const mockCtx = {
      switchToHttp: () => ({
        getRequest: () => ({
          headers: {},
          url: '/bff/v1/storefront/chat/evaluate-size-exchange',
          originalUrl: '/bff/v1/storefront/chat/evaluate-size-exchange',
        }),
      }),
    } as unknown as ExecutionContext;

    await expect(guard.canActivate(mockCtx)).rejects.toSatisfy((err: unknown) => {
      if (!(err instanceof HttpException)) return false;
      return (
        err.getStatus() === HttpStatus.UNAUTHORIZED &&
        JSON.stringify(err.getResponse()).includes(ErrorCode.AUTH_REQUIRED_FOR_SERVICE)
      );
    });
  });

  // ==========================================================================
  // DoD 5: Zero Direct DB (`0 pg imports`) architecture guard
  // ==========================================================================

  it('DoD 5: enforces ZERO direct pg/SQL DB imports across ALL non-spec files in apps/bff/src (BFF_PG_IMPORTS === 0)', () => {
    const bffSrcDir = path.resolve(__dirname, '..');
    const walkNonSpecTsFiles = (dir: string): string[] => {
      const results: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          results.push(...walkNonSpecTsFiles(full));
        } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')) {
          results.push(full);
        }
      }
      return results;
    };

    const allBffFiles = walkNonSpecTsFiles(bffSrcDir);
    expect(allBffFiles.length).toBeGreaterThan(20);

    const forbiddenPgImportRe =
      /from\s+['"](?:pg|pg-pool|postgres|@electric-sql\/pglite|drizzle-orm|prisma|typeorm|knex)['"]|require\(\s*['"](?:pg|pg-pool|postgres|@electric-sql\/pglite)['"]\s*\)|\bcreateDbPool\b/i;

    let bffPgImports = 0;
    for (const filePath of allBffFiles) {
      const content = fs.readFileSync(filePath, 'utf8');
      if (forbiddenPgImportRe.test(content)) {
        bffPgImports += 1;
      }
    }
    expect(bffPgImports).toBe(0);

    // Owned chat/size-exchange/realtime BFF files must not even import @atelier/db-client
    for (const rel of [
      '../storefront/size-exchange-bff.service.ts',
      '../storefront/storefront-stage9a-chat.controller.ts',
      '../admin/admin-stage9a-chatbot.controller.ts',
      '../realtime/realtime.gateway.ts',
    ]) {
      const content = fs.readFileSync(path.resolve(__dirname, rel), 'utf8');
      expect(content).not.toMatch(/@atelier\/db-client/);
    }
  });

  // ==========================================================================
  // Stage 2 & Stage 3: Zero-Click Auto-Dispatch on Size Exchange, Admin-Only
  // SESSION_AUTO_ASSIGNED Socket Isolation & Live Staff Socket Presence
  // ==========================================================================

  it('Stage 3.1: submitQuickSizeExchange triggers immediate Zero-Click auto-dispatch (AGENT_HANDLING when staff online, ESCALATED_TO_HUMAN when queued) without leaking assignedAgentId or cost fields, and degrades gracefully if Copilot is offline', async () => {
    const userA = makeCustomer(CUSTOMER_A_ID, 'SILVER');
    let autoDispatchMode: 'ASSIGNED' | 'QUEUED' | 'OFFLINE_THROW' = 'ASSIGNED';
    const capturedAutoDispatchPayloads: Array<Record<string, unknown>> = [];

    const { controller } = createHarness(async (opts) => {
      if (opts.method === 'GET' && opts.url.endsWith('/v1/orders/ORD-2026-009901')) {
        return makeProxyResult(200, { success: true, data: makeDeliveredOrder() });
      }
      if (opts.method === 'GET' && opts.url.endsWith('/v1/orders/ORD-2026-009901/rma')) {
        return makeProxyResult(200, { success: true, data: [] });
      }
      if (opts.method === 'POST' && opts.url.endsWith('/v1/inventory/availability/batch')) {
        return makeProxyResult(200, {
          success: true,
          data: { items: { [SKU_WHITE_L]: { skuId: SKU_WHITE_L, availableQty: 5 } } },
        });
      }
      if (opts.method === 'POST' && opts.url.endsWith('/v1/orders/ORD-2026-009901/rma')) {
        return makeProxyResult(201, {
          success: true,
          data: {
            id: '99999999-9999-4999-8999-999999999955',
            rmaCode: 'RMA-2026-990055',
            status: 'RMA_REQUESTED',
            rmaType: RmaType.SIZE_EXCHANGE,
            createdAt: '2026-12-21T02:00:00.000Z',
            costPriceVnd: 460_000,
            weightedAvgCostVnd: 455_000,
          },
        });
      }
      if (
        opts.method === 'POST' &&
        opts.url.includes('/size-exchange-context')
      ) {
        return makeProxyResult(200, { success: true, data: { updated: true } });
      }
      if (
        opts.method === 'POST' &&
        opts.url.includes('/internal/chatbot/sessions/') &&
        opts.url.endsWith('/auto-dispatch')
      ) {
        expect(opts.extraHeaders?.['x-internal-secret']).toBe('test-internal-secret-strong-2026');
        expect(opts.extraHeaders?.['x-user-id']).toBe(CUSTOMER_A_ID);
        capturedAutoDispatchPayloads.push(opts.body as Record<string, unknown>);

        if (autoDispatchMode === 'OFFLINE_THROW') {
          throw new Error('connect ECONNREFUSED 127.0.0.1:4010');
        }
        if (autoDispatchMode === 'QUEUED') {
          return makeProxyResult(200, {
            success: true,
            data: {
              autoAssigned: false,
              queuedForHuman: true,
              assignedAgentId: null,
              assignedAgentName: null,
              dispatchMode: null,
              whisperMessageId: null,
              session: {
                id: 'sess-zero-click-queued',
                status: ChatSessionStatus.ESCALATED_TO_HUMAN,
                aiMuted: false,
              },
            },
          });
        }
        return makeProxyResult(200, {
          success: true,
          data: {
            autoAssigned: true,
            queuedForHuman: false,
            assignedAgentId: 'staff-internal-uuid-999',
            assignedAgentName: 'Phạm Linh CSKH',
            dispatchMode: 'AUTO_ASSIGNED',
            whisperMessageId: 'msg-whisper-01',
            wacVnd: 450_000,
            cogsVnd: 450_000,
            session: {
              id: 'sess-zero-click-assigned',
              status: ChatSessionStatus.AGENT_HANDLING,
              aiMuted: true,
              assignedAgentId: 'staff-internal-uuid-999',
              assignedAgentName: 'Phạm Linh CSKH',
            },
          },
        });
      }
      return makeProxyResult(404, { success: false });
    }, userA);

    const req = {
      headers: { authorization: 'Bearer valid-customer-jwt' },
      user: userA,
    } as unknown as AuthenticatedRequest;

    // Case A: Online ORDER_STAFF available -> Direct Push AGENT_HANDLING
    autoDispatchMode = 'ASSIGNED';
    const assignedCap = createCaptureRes();
    await controller.submitSizeExchange(
      {
        orderCode: 'ORD-2026-009901',
        orderItemId: ITEM_SHIRT_ID,
        targetSkuId: SKU_WHITE_L,
        targetSize: 'L',
        qty: 1,
        fitDirection: SizeExchangeFitDirection.LARGER,
        sessionId: 'sess-zero-click-assigned',
      },
      req,
      assignedCap.res,
      userA,
    );

    expect(assignedCap.getStatus()).toBe(201);
    const assignedBody = assignedCap.getBody() as {
      success: boolean;
      data: Record<string, unknown>;
    };
    expect(assignedBody.success).toBe(true);
    expect(assignedBody.data.rmaCode).toBe('RMA-2026-990055');
    expect(assignedBody.data.autoDispatched).toBe(true);
    expect(assignedBody.data.sessionStatus).toBe(ChatSessionStatus.AGENT_HANDLING);
    expect(assignedBody.data.assignedAgentName).toBe('Phạm Linh CSKH');
    // Zero internal staff userId & zero Layer-5 cost leaks to Storefront!
    expect(assignedBody.data.assignedAgentId).toBeUndefined();
    expect(JSON.stringify(assignedBody)).not.toContain('staff-internal-uuid-999');
    expect(findForbiddenKeys(assignedBody)).toEqual([]);

    expect(capturedAutoDispatchPayloads).toHaveLength(1);
    expect(capturedAutoDispatchPayloads[0]).toMatchObject({
      reason: ChatAutoDispatchReason.SIZE_EXCHANGE_RMA_CREATED,
      orderCode: 'ORD-2026-009901',
      rmaCode: 'RMA-2026-990055',
      productName: 'Áo Sơ Mi Oxford The CEO',
      fromSize: 'M',
      targetSize: 'L',
    });
    expect(String(capturedAutoDispatchPayloads[0]?.summaryVi ?? '')).toContain('RMA-2026-990055');
    expect(String(capturedAutoDispatchPayloads[0]?.customerFacingNoticeVi ?? '')).toContain(
      'RMA-2026-990055',
    );

    // Case B: 0 online staff / full 5/5 WIP -> Queued in ESCALATED_TO_HUMAN
    autoDispatchMode = 'QUEUED';
    const queuedCap = createCaptureRes();
    await controller.submitSizeExchange(
      {
        orderCode: 'ORD-2026-009901',
        orderItemId: ITEM_SHIRT_ID,
        targetSkuId: SKU_WHITE_L,
        targetSize: 'L',
        qty: 1,
        sessionId: 'sess-zero-click-queued',
      },
      req,
      queuedCap.res,
      userA,
    );

    expect(queuedCap.getStatus()).toBe(201);
    const queuedBody = queuedCap.getBody() as {
      success: boolean;
      data: Record<string, unknown>;
    };
    expect(queuedBody.data.autoDispatched).toBe(true);
    expect(queuedBody.data.sessionStatus).toBe(ChatSessionStatus.ESCALATED_TO_HUMAN);
    expect(queuedBody.data.assignedAgentName).toBeNull();

    // Case C: Copilot auto-dispatch temporarily unreachable -> non-fatal HTTP 201 RMA success
    autoDispatchMode = 'OFFLINE_THROW';
    const offlineCap = createCaptureRes();
    await controller.submitSizeExchange(
      {
        orderCode: 'ORD-2026-009901',
        orderItemId: ITEM_SHIRT_ID,
        targetSkuId: SKU_WHITE_L,
        targetSize: 'L',
        qty: 1,
        sessionId: 'sess-zero-click-offline',
      },
      req,
      offlineCap.res,
      userA,
    );

    expect(offlineCap.getStatus()).toBe(201);
    const offlineBody = offlineCap.getBody() as {
      success: boolean;
      data: Record<string, unknown>;
    };
    expect(offlineBody.success).toBe(true);
    expect(offlineBody.data.rmaCode).toBe('RMA-2026-990055');
    expect(offlineBody.data.autoDispatched).toBe(false);
    expect(offlineBody.data.sessionStatus).toBeNull();
  });

  it('Stage 3.2: CHAT_SOCKET_EVENTS.SESSION_AUTO_ASSIGNED is strictly ADMIN-ONLY (targets admin:chat-queue + admin:user:<assignedAgentId>, NEVER emits or replays to customer chat:<sessionId>, and strips PII/cost fields)', async () => {
    clearChatReplayMemoryForTests();
    expect(ADMIN_ONLY_CHAT_SOCKET_EVENTS).toContain(CHAT_SOCKET_EVENTS.SESSION_AUTO_ASSIGNED);
    expect(isAdminOnlyChatSocketEvent(CHAT_SOCKET_EVENTS.SESSION_AUTO_ASSIGNED)).toBe(true);

    const config = createMockConfig();
    const replayLists = new Map<string, string[]>();
    const redis = {
      pushReplayEventSafe: vi.fn(async (key: string, entry: string) => {
        const list = replayLists.get(key) ?? [];
        list.push(entry);
        replayLists.set(key, list);
        return true;
      }),
      getReplayEventsSafe: vi.fn(async (key: string) => replayLists.get(key) ?? []),
      getSafe: vi.fn(async () => null),
      setSafe: vi.fn(async () => true),
      delSafe: vi.fn(async () => true),
      incrWithTtlSafe: vi.fn(async () => null),
      isConnected: vi.fn(() => true),
    } as unknown as BffRedisService;

    const customerUser = makeCustomer(CUSTOMER_A_ID);
    const proxy = {
      request: vi.fn(async (opts: ProxyRequestOptions) => {
        if (opts.url.includes('/access-check')) {
          return makeProxyResult(200, {
            success: true,
            data: {
              exists: true,
              authorized: true,
              sessionId: 'sess-auto-iso-01',
              channel: ChatChannel.STOREFRONT,
              ownerUserId: CUSTOMER_A_ID,
            },
          });
        }
        return makeProxyResult(200, { success: true, data: {} });
      }),
    } as unknown as HttpProxyService;

    const jwtVerifier = {
      verifyAccessToken: vi.fn(async () => customerUser),
    } as unknown as JwtVerifierService;

    const emitted: Array<{ rooms: string[]; event: string; data: unknown }> = [];
    const makeBroadcaster = (rooms: string[]) => ({
      to(nextRoom: string) {
        return makeBroadcaster([...rooms, nextRoom]);
      },
      emit(event: string, data: unknown) {
        emitted.push({ rooms, event, data });
      },
    });
    const mockServer = {
      to: vi.fn((room: string) => makeBroadcaster([room])),
    } as unknown as Server;

    const realtimeGw = new RealtimeGateway(config, jwtVerifier, proxy, redis);
    const rootGw = new RootRealtimeGateway(config, jwtVerifier, proxy, redis);
    realtimeGw.server = mockServer;
    rootGw.server = { to: vi.fn(() => makeBroadcaster([])) } as unknown as Server;

    const internalCtrl = new InternalRealtimeController(config, redis, realtimeGw, rootGw);

    const sessionId = 'sess-auto-iso-01';
    const customerRoom = getChatSessionRoom(sessionId);
    const targetStaffRoom = getAdminUserRealtimeRoom('staff-b-least-active');

    // Broadcast via InternalRealtimeController even with malicious broadcastToSessionRoom: true
    const broadcastRes = await internalCtrl.broadcastChatEvent(
      {
        event: CHAT_SOCKET_EVENTS.SESSION_AUTO_ASSIGNED,
        sessionId,
        channel: ChatChannel.STOREFRONT,
        status: ChatSessionStatus.AGENT_HANDLING,
        broadcastToSessionRoom: true,
        payload: {
          assignedAgentId: 'staff-b-least-active',
          assignedAgentName: 'Nguyễn Minh CSKH',
          dispatchMode: 'AUTO_ASSIGNED',
          rmaCode: 'RMA-2026-990055',
          orderCode: 'TX-2026AD4E8F',
          unreadStaffCount: 1,
          // Poisoned cost & unmasked PII fields
          costPriceVnd: 520_000,
          wacVnd: 510_000,
          contentUnmasked: '0909888777',
          sessionKeySalt: 'deadbeef',
        },
      },
      {
        headers: { 'x-internal-secret': config.internalServiceSecret },
      } as unknown as Request,
    );

    expect(broadcastRes.data?.broadcastToSessionRoom).toBe(false);
    expect(broadcastRes.data?.notifyAdminQueue).toBe(true);

    // Emitted ONLY to admin:chat-queue + admin:user:staff-b-least-active — ZERO customer room!
    expect(emitted.filter((e) => e.rooms.includes(customerRoom))).toEqual([]);
    const adminAutoEmit = emitted.find(
      (e) => e.event === CHAT_SOCKET_EVENTS.SESSION_AUTO_ASSIGNED,
    );
    expect(adminAutoEmit).toBeDefined();
    expect(adminAutoEmit?.rooms).toEqual([CHAT_ADMIN_QUEUE_ROOM, targetStaffRoom]);
    expect(findForbiddenKeys(adminAutoEmit?.data)).toEqual([]);
    expect(JSON.stringify(adminAutoEmit?.data)).not.toContain('contentUnmasked');
    expect(JSON.stringify(adminAutoEmit?.data)).not.toContain('sessionKeySalt');

    // Customer replay buffer MUST be untouched, and customer subscribing receives 0 SESSION_AUTO_ASSIGNED
    expect(replayLists.get(`${CHAT_REPLAY_KEY_PREFIX}${sessionId}`)).toBeUndefined();

    await recordChatEventForReplay(
      sessionId,
      CHAT_SOCKET_EVENTS.SESSION_AUTO_ASSIGNED,
      {
        channel: ChatChannel.STOREFRONT,
        assignedAgentId: 'staff-b-least-active',
      },
      { broadcastToSessionRoom: true, redisOverride: redis },
    );
    expect(replayLists.get(`${CHAT_REPLAY_KEY_PREFIX}${sessionId}`)).toBeUndefined();

    const customerEmits: Array<{ event: string; data: unknown }> = [];
    const customerSocket = {
      id: 'sock-cust-auto-check',
      data: {},
      handshake: { auth: { token: 'tok-cust' }, headers: {}, address: '127.0.0.1' },
      join: vi.fn(async () => undefined),
      emit: vi.fn((event: string, data: unknown) => {
        customerEmits.push({ event, data });
      }),
    } as unknown as Socket;

    const subAck = await realtimeGw.handleChatSubscribe(customerSocket, { sessionId });
    expect(subAck.ok).toBe(true);
    expect(
      customerEmits.filter((e) => e.event === CHAT_SOCKET_EVENTS.SESSION_AUTO_ASSIGNED),
    ).toEqual([]);
    clearChatReplayMemoryForTests();
  });

  it('Stage 2.3: tracks live ORDER_STAFF / SUPER_ADMIN socket connect (+1) & disconnect (-1) non-fatally and forwards Admin presence updates with Layer-5 redaction', async () => {
    const config = createMockConfig();
    const redis = createMockRedis();
    const presenceCalls: ProxyRequestOptions[] = [];
    let failSocketPresenceUpstream = false;

    const proxy = {
      extractClientIp: vi.fn(() => '127.0.0.1'),
      request: vi.fn(async (opts: ProxyRequestOptions) => {
        presenceCalls.push(opts);
        if (
          failSocketPresenceUpstream &&
          opts.url.endsWith('/internal/chatbot/admin/agents/socket-presence')
        ) {
          throw new Error('Copilot offline during socket lifecycle');
        }
        return makeProxyResult(200, {
          success: true,
          data: {
            agentId: 'staff-order-01',
            agentName: 'Linh CSKH',
            status: ChatAgentPresenceStatus.ONLINE,
            wipCap: 5,
            activeWipCount: 1,
            availableSlots: 4,
            wacVnd: 320_000,
            contentUnmasked: 'secret-raw-phone',
          },
        });
      }),
      sendProxyResponse: vi.fn(
        (res: Response, upstream: ProxyResponseResult, transform?: (p: unknown) => unknown) => {
          const finalBody = transform ? transform(upstream.body) : upstream.body;
          res.status(upstream.status).json(finalBody);
        },
      ),
    } as unknown as HttpProxyService;

    const now = Math.floor(Date.now() / 1000);
    const staffUser: JwtAccessPayload = {
      sub: 'staff-order-01',
      email: 'linh.cskh@tryvibe.vn',
      roles: [Role.ORDER_STAFF],
      permissions: [...ROLE_PERMISSIONS[Role.ORDER_STAFF]],
      supplierId: null,
      loyaltyTier: 'SILVER',
      mfaVerified: true,
      permissionVersion: 1,
      jti: 'jti-staff-01',
      iat: now - 10,
      exp: now + 900,
    };
    const customerUser = makeCustomer(CUSTOMER_A_ID);

    const jwtVerifier = {
      verifyAccessToken: vi.fn(async (token: string) => {
        if (token === 'tok-staff') return staffUser;
        if (token === 'tok-cust') return customerUser;
        throw new Error('Invalid token');
      }),
    } as unknown as JwtVerifierService;

    const gateway = new RealtimeGateway(config, jwtVerifier, proxy, redis);
    const rootGateway = new RootRealtimeGateway(config, jwtVerifier, proxy, redis);

    const staffSocket = {
      id: 'sock-order-staff-01',
      data: {},
      disconnected: false,
      handshake: { auth: { token: 'tok-staff' }, headers: {}, address: '127.0.0.1' },
      join: vi.fn(async () => undefined),
    } as unknown as Socket;

    const custSocket = {
      id: 'sock-customer-01',
      data: {},
      disconnected: false,
      handshake: { auth: { token: 'tok-cust' }, headers: {}, address: '127.0.0.1' },
      join: vi.fn(async () => undefined),
    } as unknown as Socket;

    // 1. Connect staff + customer -> ONLY staff triggers +1 socket-presence
    gateway.handleConnection(staffSocket);
    gateway.handleConnection(custSocket);
    await new Promise((resolve) => setTimeout(resolve, 25));

    const connectCalls = presenceCalls.filter((c) =>
      c.url.endsWith('/internal/chatbot/admin/agents/socket-presence'),
    );
    expect(connectCalls).toHaveLength(1);
    expect(connectCalls[0]?.extraHeaders?.['x-internal-secret']).toBe(
      config.internalServiceSecret,
    );
    expect(connectCalls[0]?.body).toEqual({
      staffUserId: 'staff-order-01',
      staffDisplayName: 'linh.cskh@tryvibe.vn',
      staffRole: Role.ORDER_STAFF,
      delta: 1,
    });

    // 2. Disconnect staff (even when Copilot throws) -> sends -1 non-fatally without crashing
    failSocketPresenceUpstream = true;
    expect(() => gateway.handleDisconnect(staffSocket)).not.toThrow();
    expect(() => gateway.handleDisconnect(custSocket)).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 25));

    const allSocketPresenceCalls = presenceCalls.filter((c) =>
      c.url.endsWith('/internal/chatbot/admin/agents/socket-presence'),
    );
    expect(allSocketPresenceCalls).toHaveLength(2);
    expect(allSocketPresenceCalls[1]?.body).toEqual({
      staffUserId: 'staff-order-01',
      staffDisplayName: 'linh.cskh@tryvibe.vn',
      staffRole: Role.ORDER_STAFF,
      delta: -1,
    });

    // 3. Admin controller `/api/v1/admin/chat/agents/presence` alias forwards ONLINE/wipCap/autoDrainQueue & redacts Layer-5 + PII
    failSocketPresenceUpstream = false;
    const audit = { record: vi.fn(async () => 'audit-pres-1') } as unknown as AuditLoggerService;
    const adminCtrl = new AdminStage9aChatbotController(
      config,
      proxy,
      redis,
      audit,
      gateway,
      rootGateway,
    );

    const presCap = createCaptureRes();
    await adminCtrl.updateChatAgentPresenceAlias(
      {
        status: 'online',
        wipCap: 5,
        autoDrainQueue: true,
      },
      { headers: {}, socket: { remoteAddress: '127.0.0.1' } } as unknown as Request,
      presCap.res,
      staffUser,
    );

    expect(presCap.getStatus()).toBe(200);
    const adminPresenceCall = presenceCalls.find((c) =>
      c.url.endsWith('/internal/chatbot/admin/agents/presence'),
    );
    expect(adminPresenceCall?.body).toMatchObject({
      status: ChatAgentPresenceStatus.ONLINE,
      wipCap: 5,
      autoDrainQueue: true,
      agentId: 'staff-order-01',
      role: Role.ORDER_STAFF,
    });
    expect(findForbiddenKeys(presCap.getBody())).toEqual([]);
    expect(JSON.stringify(presCap.getBody())).not.toContain('contentUnmasked');
  });
});
