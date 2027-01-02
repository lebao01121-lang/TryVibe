import 'reflect-metadata';
import { HttpStatus, type ExecutionContext } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CHAT_ADMIN_QUEUE_ROOM,
  CHAT_SOCKET_EVENTS,
  ChatChannel,
  ChatImageProofCategory,
  ChatSessionStatus,
  ErrorCode,
  getChatSessionRoom,
  OrderReturnEligibilityReason,
  ReceiptForensicsVerdict,
  Role,
  VerifiedOrderProofMatchedBy,
  type JwtAccessPayload,
  type VerifiedOrderProofContext,
} from '@atelier/contracts';
import type { Response } from 'express';
import type { Server } from 'socket.io';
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
import {
  clearChatReplayMemoryForTests,
  RealtimeGateway,
  RootRealtimeGateway,
} from '../realtime/realtime.gateway';
import { OrderProofVerificationService } from '../storefront/order-proof-verification.service';
import { ReceiptErpCrossCheckService } from '../storefront/receipt-erp-crosscheck.service';
import { StorefrontStage9aChatController } from '../storefront/storefront-stage9a-chat.controller';
import type { AuthenticatedRequest } from './auth-types';
import { CustomerAuthGuard } from './guards';
import { GuestOrderTokenService } from './guest-order-token.service';
import type { JwtVerifierService } from './jwt-verifier.service';
import { ProgressiveAbuseGuardService } from './progressive-abuse-guard.service';

const VALID_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

const BLURRED_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0xde, 0xad, 0xbe, 0xef,
]);

const FORBIDDEN_LAYER5_COST_KEYS =
  /cost_?price|weighted_?avg_?cost|unit_?cost|cogs|\bwac\b|landed_?cost|gross_?margin|margin_?pct|profit_?vnd|gianhap|gia_nhap/i;

function findForbiddenKeys(value: unknown, path = ''): string[] {
  if (value === null || value === undefined || typeof value !== 'object') {
    return [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, idx) => findForbiddenKeys(item, `${path}[${idx}]`));
  }
  const hits: string[] = [];
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const nextPath = path ? `${path}.${key}` : key;
    if (FORBIDDEN_LAYER5_COST_KEYS.test(key)) {
      hits.push(nextPath);
    }
    hits.push(...findForbiddenKeys(entry, nextPath));
  }
  return hits;
}

function createMockConfig(overrides: Partial<BffConfig> = {}): BffConfig {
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
    ...overrides,
  };
}

function makeCustomer(
  sub: string,
  loyaltyTier: 'BRONZE' | 'MEMBER' | 'SILVER' | 'GOLD' | 'DIAMOND' = 'MEMBER',
): JwtAccessPayload {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub,
    email: `${sub}@tryvibe.vn`,
    roles: [Role.CUSTOMER],
    permissions: [],
    supplierId: null,
    loyaltyTier: loyaltyTier === 'BRONZE' ? 'MEMBER' : loyaltyTier,
    mfaVerified: false,
    permissionVersion: 1,
    jti: `jti-${sub}`,
    iat: now - 10,
    exp: now + 900,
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

function createMockReq(
  headers: Record<string, string> = {},
  body?: unknown,
  ip = '127.0.0.1',
): AuthenticatedRequest {
  return {
    headers: { 'user-agent': 'TryVibe-SafeCSKH-Spec/1.0', ...headers },
    body,
    ip,
    url: '/bff/v1/storefront/chat/verify-order-proof',
    originalUrl: '/bff/v1/storefront/chat/verify-order-proof',
    socket: { remoteAddress: ip },
  } as unknown as AuthenticatedRequest;
}

function createMockRedis(): BffRedisService {
  const entries = new Map<string, string>();
  const counters = new Map<string, number>();

  return {
    getSafe: vi.fn(async (key: string) => entries.get(key) ?? null),
    setSafe: vi.fn(async (key: string, value: string) => {
      entries.set(key, value);
      return true;
    }),
    delSafe: vi.fn(async (...keys: string[]) => {
      let deleted = 0;
      for (const k of keys) {
        if (entries.delete(k)) deleted += 1;
        counters.delete(k);
      }
      return deleted;
    }),
    incrWithTtlSafe: vi.fn(async (key: string, ttlSeconds: number) => {
      const next = (counters.get(key) ?? 0) + 1;
      counters.set(key, next);
      return { count: next, ttlSeconds };
    }),
    incrByWithTtlSafe: vi.fn(async (key: string, delta: number) => {
      const next = (counters.get(key) ?? 0) + Math.trunc(delta);
      counters.set(key, next);
      return next;
    }),
    setNxWithTtlSafe: vi.fn(async (key: string, value: string) => {
      if (entries.has(key)) return false;
      entries.set(key, value);
      return true;
    }),
    getTtlSecondsSafe: vi.fn(async () => -2),
    pushReplayEventSafe: vi.fn(async () => true),
    getReplayEventsSafe: vi.fn(async () => []),
    delByPatternSafe: vi.fn(async () => 0),
    ping: vi.fn(async () => true),
    isConnected: vi.fn(() => true),
  } as unknown as BffRedisService;
}

function createStubProxy(
  handler: (opts: ProxyRequestOptions) => Promise<ProxyResponseResult> | ProxyResponseResult,
) {
  const calls: ProxyRequestOptions[] = [];
  const proxy = {
    extractClientIp: vi.fn(() => '127.0.0.1'),
    request: vi.fn(async (opts: ProxyRequestOptions) => {
      calls.push(opts);
      return handler(opts);
    }),
    sendProxyResponse: vi.fn(
      (res: Response, upstream: ProxyResponseResult, transform?: (p: unknown) => unknown) => {
        const finalBody = transform ? transform(upstream.body) : upstream.body;
        if (Buffer.isBuffer(finalBody)) {
          res.status(upstream.status).send(finalBody);
          return;
        }
        res.status(upstream.status).json(finalBody);
      },
    ),
  } as unknown as HttpProxyService;
  return { proxy, calls };
}

function createMockIoServer() {
  const emitted: Array<{ rooms: string[]; event: string; data: unknown }> = [];
  const makeBroadcaster = (rooms: string[]) => ({
    to(nextRoom: string) {
      return makeBroadcaster([...rooms, nextRoom]);
    },
    emit(event: string, data: unknown) {
      emitted.push({ rooms, event, data });
    },
  });
  const server = {
    to: vi.fn((room: string) => makeBroadcaster([room])),
  } as unknown as Server;
  return { server, emitted };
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

function daysAgoIso(days: number, nowMs: number): string {
  return new Date(nowMs - days * 86_400_000 - 3_600_000).toISOString();
}

function buildHarness(options: {
  user: JwtAccessPayload | null;
  proxyHandler: (opts: ProxyRequestOptions) => Promise<ProxyResponseResult> | ProxyResponseResult;
}) {
  const config = createMockConfig();
  const redis = createMockRedis();
  const tokenSvc = new GuestOrderTokenService(config);
  const jwtVerifier = {
    verifyRequestOptional: vi.fn(async () => options.user),
    verifyRequest: vi.fn(async () => {
      if (!options.user) {
        throw new Error('Missing JWT');
      }
      return options.user;
    }),
  } as unknown as JwtVerifierService;
  const { proxy, calls } = createStubProxy(options.proxyHandler);
  const crossCheck = new ReceiptErpCrossCheckService(config, proxy, redis, tokenSvc);
  const abuseGuard = new ProgressiveAbuseGuardService(config, redis);
  const proofService = new OrderProofVerificationService(config, proxy);

  const io = createMockIoServer();
  const gw = new RealtimeGateway(config, jwtVerifier, proxy, redis);
  const rootGw = new RootRealtimeGateway(config, jwtVerifier, proxy, redis);
  gw.server = io.server;
  rootGw.server = io.server;

  const ctrl = new StorefrontStage9aChatController(
    config,
    proxy,
    redis,
    jwtVerifier,
    gw,
    rootGw,
    tokenSvc,
    crossCheck,
    abuseGuard,
    proofService,
  );

  return { config, redis, jwtVerifier, proxy, calls, proofService, io, ctrl };
}

describe('SafeCSKH BFF — Order Proof Verification, Zero-IDOR, Layer-5 Redaction & PII Upload Pipeline', () => {
  afterEach(() => {
    clearChatReplayMemoryForTests();
    vi.restoreAllMocks();
  });

  // ==========================================================================
  // 1. Auth Gate: 401 AUTH_REQUIRED_FOR_SERVICE when unauthenticated
  // ==========================================================================

  it('locks POST /bff/v1/storefront/chat/verify-order-proof behind CustomerAuthGuard and rejects unauthenticated callers with 401 AUTH_REQUIRED_FOR_SERVICE', async () => {
    const guards =
      (Reflect.getMetadata(
        '__guards__',
        StorefrontStage9aChatController.prototype.verifyOrderProof,
      ) as unknown[]) ?? [];
    expect(guards).toContain(CustomerAuthGuard);

    const config = createMockConfig();
    const unauthJwtVerifier = {
      verifyRequest: vi.fn(async () => {
        throw new Error('No bearer token');
      }),
    } as unknown as JwtVerifierService;

    const guard = new CustomerAuthGuard(unauthJwtVerifier, config);
    const req = createMockReq({});
    const execCtx = {
      switchToHttp: () => ({
        getRequest: () => req,
      }),
    } as unknown as ExecutionContext;

    await expect(guard.canActivate(execCtx)).rejects.toMatchObject({
      status: HttpStatus.UNAUTHORIZED,
      response: expect.objectContaining({
        statusCode: HttpStatus.UNAUTHORIZED,
        code: ErrorCode.AUTH_REQUIRED_FOR_SERVICE,
      }),
    });

    // Defense-in-depth inside controller method if invoked without authenticated user
    const { ctrl } = buildHarness({
      user: null,
      proxyHandler: () => okJson({ success: true, data: [] }),
    });
    const cap = createCaptureRes();
    await expect(
      ctrl.verifyOrderProof(
        { orderCode: 'ORD-2026-001234' },
        createMockReq({}),
        cap.res,
        undefined as unknown as JwtAccessPayload,
      ),
    ).rejects.toMatchObject({
      status: HttpStatus.UNAUTHORIZED,
      response: expect.objectContaining({
        code: ErrorCode.AUTH_REQUIRED_FOR_SERVICE,
      }),
    });
  });

  // ==========================================================================
  // 2. Zero-IDOR: User A can NEVER read User B's orders via any proof format
  // ==========================================================================

  it('enforces strict Zero-IDOR: foreign orderCode, receipt, e-invoice, and QR token NEVER leak User B order data to User A', async () => {
    const userA = makeCustomer('11111111-1111-4111-8111-111111111111', 'GOLD');
    const userBId = '22222222-2222-4222-8222-222222222222';
    const nowMs = Date.now();

    const { ctrl, calls } = buildHarness({
      user: userA,
      proxyHandler: async (opts) => {
        if (opts.url.includes('/v1/orders/me')) {
          return okJson({ success: true, data: [] });
        }
        if (opts.url.includes('/v1/receipts/verify/tok_victim_b_99999')) {
          return okJson({
            success: true,
            data: { valid: true, orderCode: 'ORD-2026-999999', receiptNumber: 'BL-2026-009999' },
          });
        }
        if (opts.url.includes('/v1/receipts?q=')) {
          return okJson({
            success: true,
            data: {
              items: [{ receiptNumber: 'BL-2026-009999', orderCode: 'ORD-2026-999999' }],
            },
          });
        }
        if (opts.url.includes('/v1/einvoices')) {
          return okJson({
            success: true,
            data: {
              items: [
                { symbol: '1C26TTR', invoiceNumber: '0009999', orderCode: 'ORD-2026-999999' },
              ],
            },
          });
        }
        if (opts.url.includes('/v1/orders/ORD-2026-999999')) {
          // Even if a downstream bug accidentally returned HTTP 200 with User B's order,
          // BFF MUST reject because order.userId !== userA.sub!
          return okJson({
            success: true,
            data: {
              orderCode: 'ORD-2026-999999',
              userId: userBId,
              status: 'DELIVERED',
              grandTotalVnd: 8_900_000,
              deliveredAt: daysAgoIso(2, nowMs),
              items: [
                {
                  id: 'oi-victim-1',
                  productName: 'Áo khoác bí mật của Khách B',
                  qty: 1,
                  unitPriceVnd: 8_900_000,
                  isReturnable: true,
                },
              ],
            },
          });
        }
        if (opts.url.includes('/v1/orders/ORD-2026-888888')) {
          return okJson(
            { success: false, error: { code: 'FORBIDDEN', message: 'Not owner' } },
            403,
          );
        }
        return okJson({ success: false, data: null }, 404);
      },
    });

    for (const payload of [
      { orderCode: 'ORD-2026-888888' },
      { orderCode: 'ORD-2026-999999' },
      { receiptNumber: 'BL2026009999' },
      { einvoiceNumber: '1C26TTR0009999' },
      { receiptVerifyToken: 'tok_victim_b_99999' },
    ]) {
      const cap = createCaptureRes();
      await ctrl.verifyOrderProof(
        payload,
        createMockReq({ authorization: 'Bearer jwt-user-a' }),
        cap.res,
        userA,
      );
      expect(cap.getStatus()).toBe(HttpStatus.OK);
      const data = (cap.getBody() as { data: { verified: boolean; verifiedOrderContext: VerifiedOrderProofContext } }).data;
      expect(data.verified).toBe(false);
      expect(data.verifiedOrderContext.matched).toBe(false);
      expect(data.verifiedOrderContext.orderCode).toBeNull();
      expect(data.verifiedOrderContext.grandTotalVnd).toBeNull();
      expect(data.verifiedOrderContext.items).toEqual([]);
      expect(data.verifiedOrderContext.returnPolicy.reasonCode).toBe(
        OrderReturnEligibilityReason.ORDER_NOT_FOUND,
      );
    }

    // Verify BFF NEVER sent x-internal-secret to order-rma!
    const orderServiceCalls = calls.filter((c) => c.url.startsWith('http://127.0.0.1:4006'));
    expect(orderServiceCalls.length).toBeGreaterThan(0);
    for (const orderCall of orderServiceCalls) {
      expect(orderCall.extraHeaders?.['x-internal-secret']).toBeUndefined();
      expect(orderCall.extraHeaders?.['x-user-id']).toBe(userA.sub);
      expect(orderCall.extraHeaders?.['x-actor-roles']).toBe(Role.CUSTOMER);
    }
  });

  // ==========================================================================
  // 3. Multi-Format Purchase Reference Resolution (Compact, BL, E-Invoice, QR, SePay)
  // ==========================================================================

  it('matches customer orders via compact ORD2026001234, receipt BL2026008492, TT78 e-invoice 1C26TTR0000123, QR /bien-lai/<token>, and SePay compact fallback', async () => {
    const userA = makeCustomer('11111111-1111-4111-8111-111111111111', 'BRONZE');
    const nowMs = Date.now();

    const ownOrderPrimary = {
      id: 'ord-uuid-1234',
      orderCode: 'ORD-2026-001234',
      userId: userA.sub,
      status: 'DELIVERED',
      paymentStatus: 'PAID',
      grandTotalVnd: 1_850_000,
      paidAt: daysAgoIso(5, nowMs),
      deliveredAt: daysAgoIso(3, nowMs),
      items: [
        {
          id: 'oi-1234-1',
          productId: 'prod-silk-01',
          productName: 'Đầm lụa Midi TryVibe',
          skuCode: 'TV-SILK-M-IVR',
          colorName: 'Kem ngà',
          sizeCode: 'M',
          qty: 2,
          cancelledQty: 0,
          isReturnable: true,
          unitPriceVnd: 925_000,
        },
      ],
    };

    const ownOrderSePay = {
      id: 'ord-uuid-sepay',
      orderCode: 'ORD-2026-009876',
      userId: userA.sub,
      status: 'DELIVERED',
      paymentStatus: 'PAID',
      grandTotalVnd: 2_400_000,
      paidAt: daysAgoIso(4, nowMs),
      deliveredAt: daysAgoIso(2, nowMs),
      items: [
        {
          id: 'oi-sepay-1',
          productId: 'prod-blazer-01',
          productName: 'Áo Blazer Cashmere',
          skuCode: 'TV-BLZ-L-BLK',
          qty: 1,
          cancelledQty: 0,
          isReturnable: true,
          unitPriceVnd: 2_400_000,
        },
      ],
    };

    let includePrimaryInMyOrders = true;

    const { ctrl, calls } = buildHarness({
      user: userA,
      proxyHandler: async (opts) => {
        if (opts.url.includes('/v1/orders/me')) {
          return okJson({
            success: true,
            data: includePrimaryInMyOrders ? [ownOrderPrimary] : [],
          });
        }
        if (opts.url.includes('/v1/orders/ORD-2026-001234/rma')) {
          return okJson({ success: true, data: [] });
        }
        if (opts.url.includes('/v1/orders/ORD-2026-009876/rma')) {
          return okJson({ success: true, data: [] });
        }
        if (opts.url.endsWith('/v1/orders/ORD-2026-009876')) {
          return okJson({ success: true, data: ownOrderSePay });
        }
        if (opts.url.includes('/v1/receipts/verify/tok_valid_qr_2026')) {
          return okJson({
            success: true,
            data: {
              valid: true,
              orderCode: 'ORD-2026-001234',
              receiptNumber: 'BL-2026-008492',
            },
          });
        }
        if (opts.url.includes('/v1/receipts?q=BL-2026-008492')) {
          return okJson({
            success: true,
            data: {
              items: [{ receiptNumber: 'BL-2026-008492', orderCode: 'ORD-2026-001234' }],
            },
          });
        }
        if (opts.url.includes('/v1/einvoices?symbol=1C26TTR&q=0000123')) {
          return okJson({
            success: true,
            data: {
              items: [
                {
                  symbol: '1C26TTR',
                  invoiceNumber: '0000123',
                  orderCode: 'ORD-2026-001234',
                },
              ],
            },
          });
        }
        if (opts.url.includes('/v1/payments/sepay/status/ORD2026009876')) {
          return okJson({
            success: true,
            data: { paid: true, orderCode: 'ORD-2026-009876', status: 'PAID' },
          });
        }
        if (opts.url.includes('/verified-order-context')) {
          return okJson({ success: true, data: { saved: true } });
        }
        return okJson({ success: false, data: null }, 404);
      },
    });

    // (a) Compact transfer content ORD2026001234 (no hyphens) + sessionId forwarding to mcp-copilot
    const compactCap = createCaptureRes();
    await ctrl.verifyOrderProof(
      {
        sessionId: 'sess-proof-01',
        referenceText: 'CK thanh toan don hang ORD2026001234 tai TryVibe',
      },
      createMockReq({ authorization: 'Bearer jwt-user-a' }),
      compactCap.res,
      userA,
    );
    expect(compactCap.getStatus()).toBe(HttpStatus.OK);
    const compactData = (compactCap.getBody() as { data: { verified: boolean; verifiedOrderContext: VerifiedOrderProofContext } }).data;
    expect(compactData.verified).toBe(true);
    expect(compactData.verifiedOrderContext.orderCode).toBe('ORD-2026-001234');
    expect(compactData.verifiedOrderContext.matchedBy).toBe(VerifiedOrderProofMatchedBy.ORDER_CODE);
    expect(
      calls.some(
        (c) =>
          c.method === 'POST' &&
          c.url.includes('/internal/chatbot/sessions/sess-proof-01/verified-order-context'),
      ),
    ).toBe(true);

    // (b) Compact receipt number BL2026008492 -> normalized BL-2026-008492
    const blCap = createCaptureRes();
    await ctrl.verifyOrderProof(
      { referenceText: 'Biên lai số BL2026008492 đã thanh toán' },
      createMockReq({ authorization: 'Bearer jwt-user-a' }),
      blCap.res,
      userA,
    );
    const blData = (blCap.getBody() as { data: { verifiedOrderContext: VerifiedOrderProofContext } }).data;
    expect(blData.verifiedOrderContext.matched).toBe(true);
    expect(blData.verifiedOrderContext.matchedBy).toBe(VerifiedOrderProofMatchedBy.RECEIPT_NUMBER);
    expect(blData.verifiedOrderContext.orderCode).toBe('ORD-2026-001234');

    // (c) Vietnam TT78 E-Invoice 1C26TTR0000123
    const einvCap = createCaptureRes();
    await ctrl.verifyOrderProof(
      { einvoiceNumber: '1C26TTR0000123' },
      createMockReq({ authorization: 'Bearer jwt-user-a' }),
      einvCap.res,
      userA,
    );
    const einvData = (einvCap.getBody() as { data: { verifiedOrderContext: VerifiedOrderProofContext } }).data;
    expect(einvData.verifiedOrderContext.matched).toBe(true);
    expect(einvData.verifiedOrderContext.matchedBy).toBe(VerifiedOrderProofMatchedBy.EINVOICE_NUMBER);
    expect(einvData.verifiedOrderContext.orderCode).toBe('ORD-2026-001234');

    // (d) QR payload /bien-lai/<token>
    const qrCap = createCaptureRes();
    await ctrl.verifyOrderProof(
      { qrPayloads: ['https://tryvibe.vn/bien-lai/tok_valid_qr_2026'] },
      createMockReq({ authorization: 'Bearer jwt-user-a' }),
      qrCap.res,
      userA,
    );
    const qrData = (qrCap.getBody() as { data: { verifiedOrderContext: VerifiedOrderProofContext } }).data;
    expect(qrData.verifiedOrderContext.matched).toBe(true);
    expect(qrData.verifiedOrderContext.matchedBy).toBe(VerifiedOrderProofMatchedBy.RECEIPT_TOKEN);
    expect(qrData.verifiedOrderContext.orderCode).toBe('ORD-2026-001234');

    // (e) SePay compact fallback when order is not returned in /v1/orders/me and direct compact lookup 404s
    includePrimaryInMyOrders = false;
    const sepayCap = createCaptureRes();
    await ctrl.verifyOrderProof(
      { referenceText: 'SEPAY CHUYEN KHOAN ORD2026009876' },
      createMockReq({ authorization: 'Bearer jwt-user-a' }),
      sepayCap.res,
      userA,
    );
    const sepayData = (sepayCap.getBody() as { data: { verifiedOrderContext: VerifiedOrderProofContext } }).data;
    expect(sepayData.verifiedOrderContext.matched).toBe(true);
    expect(sepayData.verifiedOrderContext.orderCode).toBe('ORD-2026-009876');
    expect(sepayData.verifiedOrderContext.returnPolicy.eligible).toBe(true);
  });

  // ==========================================================================
  // 4. Return Policy Evaluation (7d vs 14d VIP, Cancelled, Undelivered, RMA qty)
  // ==========================================================================

  it('evaluates return policy accurately across 3d eligible, 10d expired (regular), 12d eligible (GOLD VIP), cancelled, undelivered, non-returnable, and RMA claimed quantities', async () => {
    const nowMs = Date.parse('2026-12-20T12:00:00.000Z');
    const userId = '33333333-3333-4333-8333-333333333333';

    const makeOrder = (overrides: Record<string, unknown>) => ({
      orderCode: 'ORD-2026-700001',
      userId,
      status: 'DELIVERED',
      paymentStatus: 'PAID',
      grandTotalVnd: 1_500_000,
      paidAt: daysAgoIso(15, nowMs),
      deliveredAt: daysAgoIso(3, nowMs),
      items: [
        {
          id: 'oi-policy-1',
          productId: 'prod-1',
          productName: 'Áo sơ mi lụa trắng',
          skuCode: 'TV-SHIRT-M',
          qty: 2,
          cancelledQty: 0,
          isReturnable: true,
          unitPriceVnd: 750_000,
        },
      ],
      ...overrides,
    });

    const runPolicyCase = async (params: {
      loyaltyTier: 'BRONZE' | 'SILVER' | 'GOLD' | 'DIAMOND';
      order: Record<string, unknown>;
      rmas?: unknown[];
    }) => {
      const config = createMockConfig();
      const { proxy } = createStubProxy(async (opts) => {
        if (opts.url.includes('/v1/orders/me')) {
          return okJson({ success: true, data: [params.order] });
        }
        if (opts.url.includes('/rma')) {
          return okJson({ success: true, data: params.rmas ?? [] });
        }
        return okJson({ success: false, data: null }, 404);
      });
      const svc = new OrderProofVerificationService(config, proxy);
      const res = await svc.verifyOrderProof({
        actor: { userId, loyaltyTier: params.loyaltyTier },
        orderCodeHint: String(params.order.orderCode),
        now: nowMs,
      });
      return res.verifiedOrderContext;
    };

    // Case 1: Delivered 3 days ago, regular customer -> ELIGIBLE (7-day window)
    const c1 = await runPolicyCase({
      loyaltyTier: 'BRONZE',
      order: makeOrder({ deliveredAt: daysAgoIso(3, nowMs) }),
    });
    expect(c1.returnPolicy.eligible).toBe(true);
    expect(c1.returnPolicy.windowDays).toBe(7);
    expect(c1.returnPolicy.daysSinceDelivery).toBe(3);
    expect(c1.returnPolicy.reasonCode).toBe(OrderReturnEligibilityReason.ELIGIBLE);
    expect(c1.returnPolicy.totalRemainingReturnableQty).toBe(2);
    expect(c1.returnPolicy.summaryVi).toContain('TryVibe Fashion Store');

    // Case 2: Delivered 10 days ago, regular customer (SILVER) -> WINDOW_EXPIRED (7-day window)
    const c2 = await runPolicyCase({
      loyaltyTier: 'SILVER',
      order: makeOrder({ deliveredAt: daysAgoIso(10, nowMs) }),
    });
    expect(c2.returnPolicy.eligible).toBe(false);
    expect(c2.returnPolicy.windowDays).toBe(7);
    expect(c2.returnPolicy.daysSinceDelivery).toBe(10);
    expect(c2.returnPolicy.reasonCode).toBe(OrderReturnEligibilityReason.WINDOW_EXPIRED);

    // Case 3: Delivered 12 days ago, VIP GOLD -> ELIGIBLE (14-day window)
    const c3 = await runPolicyCase({
      loyaltyTier: 'GOLD',
      order: makeOrder({ deliveredAt: daysAgoIso(12, nowMs) }),
    });
    expect(c3.returnPolicy.eligible).toBe(true);
    expect(c3.returnPolicy.windowDays).toBe(14);
    expect(c3.returnPolicy.daysSinceDelivery).toBe(12);
    expect(c3.returnPolicy.reasonCode).toBe(OrderReturnEligibilityReason.ELIGIBLE);

    // Case 4: Cancelled order -> ORDER_CANCELLED
    const c4 = await runPolicyCase({
      loyaltyTier: 'GOLD',
      order: makeOrder({ status: 'CANCELLED', deliveredAt: null }),
    });
    expect(c4.returnPolicy.eligible).toBe(false);
    expect(c4.returnPolicy.reasonCode).toBe(OrderReturnEligibilityReason.ORDER_CANCELLED);

    // Case 5: Not delivered yet (SHIPPING) -> NOT_DELIVERED_YET
    const c5 = await runPolicyCase({
      loyaltyTier: 'BRONZE',
      order: makeOrder({ status: 'SHIPPING', deliveredAt: null }),
    });
    expect(c5.returnPolicy.eligible).toBe(false);
    expect(c5.returnPolicy.reasonCode).toBe(OrderReturnEligibilityReason.NOT_DELIVERED_YET);

    // Case 6: Non-returnable items only -> NO_RETURNABLE_ITEMS
    const c6 = await runPolicyCase({
      loyaltyTier: 'BRONZE',
      order: makeOrder({
        deliveredAt: daysAgoIso(2, nowMs),
        items: [
          {
            id: 'oi-final-sale',
            productName: 'Khăn lụa Final Sale',
            qty: 1,
            cancelledQty: 0,
            isReturnable: false,
            unitPriceVnd: 450_000,
          },
        ],
      }),
    });
    expect(c6.returnPolicy.eligible).toBe(false);
    expect(c6.returnPolicy.reasonCode).toBe(OrderReturnEligibilityReason.NO_RETURNABLE_ITEMS);

    // Case 7: Existing RMAs — REJECTED / RMA_REJECTED ignored; active RMA reduces remaining qty
    const c7Partial = await runPolicyCase({
      loyaltyTier: 'BRONZE',
      order: makeOrder({ deliveredAt: daysAgoIso(2, nowMs) }),
      rmas: [
        {
          id: 'rma-1',
          status: 'RMA_APPROVED',
          items: [{ orderItemId: 'oi-policy-1', qty: 1 }],
        },
        {
          id: 'rma-2',
          status: 'RMA_REJECTED',
          items: [{ orderItemId: 'oi-policy-1', qty: 1 }],
        },
      ],
    });
    expect(c7Partial.returnPolicy.eligible).toBe(true);
    expect(c7Partial.items[0]?.existingRmaQty).toBe(1);
    expect(c7Partial.items[0]?.remainingReturnableQty).toBe(1);

    // Case 8: Fully claimed by active RMAs -> remainingReturnableQty === 0 -> FULLY_CLAIMED_BY_RMA
    const c8Full = await runPolicyCase({
      loyaltyTier: 'BRONZE',
      order: makeOrder({ deliveredAt: daysAgoIso(2, nowMs) }),
      rmas: [
        {
          id: 'rma-full',
          status: 'RMA_REQUESTED',
          items: [{ orderItemId: 'oi-policy-1', qty: 2 }],
        },
      ],
    });
    expect(c8Full.returnPolicy.eligible).toBe(false);
    expect(c8Full.returnPolicy.reasonCode).toBe(
      OrderReturnEligibilityReason.FULLY_CLAIMED_BY_RMA,
    );
    expect(c8Full.items[0]?.remainingReturnableQty).toBe(0);
    expect(c8Full.returnPolicy.totalRemainingReturnableQty).toBe(0);
  });

  // ==========================================================================
  // 5. Layer-5 Cost Redaction: 0 cost_price_vnd / WAC / unit_cost_snapshot_vnd / cogs
  // ==========================================================================

  it('guarantees Layer-5 Cost Redaction on verify-order-proof: 0 cost_price_vnd, weighted_avg_cost_vnd, unit_cost_snapshot_vnd, or cogs leaked', async () => {
    const userA = makeCustomer('44444444-4444-4444-8444-444444444444', 'DIAMOND');
    const nowMs = Date.now();

    const { ctrl } = buildHarness({
      user: userA,
      proxyHandler: async (opts) => {
        if (opts.url.includes('/v1/orders/me')) {
          return okJson({
            success: true,
            data: [
              {
                orderCode: 'ORD-2026-555555',
                userId: userA.sub,
                status: 'DELIVERED',
                grandTotalVnd: 3_200_000,
                deliveredAt: daysAgoIso(1, nowMs),
                cost_price_vnd: 900_000,
                weighted_avg_cost_vnd: 910_000,
                unit_cost_snapshot_vnd: 905_000,
                cogs: 905_000,
                seedingCogsVnd: 0,
                items: [
                  {
                    id: 'oi-l5-1',
                    productId: 'prod-l5',
                    productName: 'Váy Lụa Tơ Tằm',
                    skuCode: 'TV-L5-S',
                    qty: 1,
                    cancelledQty: 0,
                    isReturnable: true,
                    unitPriceVnd: 3_200_000,
                    cost_price_vnd: 900_000,
                    weighted_avg_cost_vnd: 910_000,
                    unit_cost_snapshot_vnd: 905_000,
                    unitCostSnapshotVnd: 905_000,
                    cogsTotalVnd: 905_000,
                    cogs: 905_000,
                  },
                ],
              },
            ],
          });
        }
        if (opts.url.includes('/rma')) {
          return okJson({ success: true, data: [] });
        }
        return okJson({ success: false, data: null }, 404);
      },
    });

    const cap = createCaptureRes();
    await ctrl.verifyOrderProof(
      { orderCode: 'ORD-2026-555555' },
      createMockReq({ authorization: 'Bearer jwt-user-diamond' }),
      cap.res,
      userA,
    );

    expect(cap.getStatus()).toBe(HttpStatus.OK);
    const body = cap.getBody();
    expect(findForbiddenKeys(body)).toEqual([]);
    const rawJson = JSON.stringify(body);
    expect(rawJson).not.toContain('cost_price_vnd');
    expect(rawJson).not.toContain('weighted_avg_cost_vnd');
    expect(rawJson).not.toContain('unit_cost_snapshot_vnd');
    expect(rawJson).not.toContain('cogs');
  });

  // ==========================================================================
  // 6. Attachment Upload Pipeline: SENSITIVE_ID_CARD (CCCD) + Smart Handover + Resume AI
  // ==========================================================================

  it('sanitizes SENSITIVE_ID_CARD (CCCD) via media-pipeline -> ai-tryon, preserves piiRedacted:true, keeps aiMuted:false, and NEVER notifies admin:chat-queue', async () => {
    const userA = makeCustomer('55555555-5555-4555-8555-555555555555', 'BRONZE');

    const { ctrl, calls, io } = buildHarness({
      user: userA,
      proxyHandler: async (opts) => {
        if (opts.url.includes('/access-check')) {
          return okJson({
            success: true,
            data: {
              exists: true,
              authorized: true,
              allowed: true,
              channel: ChatChannel.STOREFRONT,
              ownerUserId: userA.sub,
              attachmentCount: 0,
            },
          });
        }
        if (opts.url.includes('/internal/media/chat-sanitize')) {
          return okJson({
            success: true,
            data: {
              sanitizedImageBase64: BLURRED_PNG_BYTES.toString('base64'),
              mimeType: 'image/png',
              byteSize: BLURRED_PNG_BYTES.length,
              width: 800,
              height: 500,
              exifStripped: true,
              piiRedacted: true,
              imageCategory: ChatImageProofCategory.SENSITIVE_ID_CARD,
              detectedRotationDeg: 180,
              detectedQrPayloads: ['VIETNAM_CCCD_QR_REDACTED'],
              receiptVerifyTokens: [],
              redactedRegions: ['QR_ID', 'CARD_SURFACE'],
              qrBoxes: [{ x: 20, y: 20, width: 120, height: 120 }],
            },
          });
        }
        if (opts.url.includes('/internal/forensics/receipt')) {
          const reqBody = opts.body as Record<string, unknown>;
          // Verify BFF forwarded the blurred buffer from media-pipeline and default attachmentType='AUTO'
          expect(reqBody.fileBase64).toBe(BLURRED_PNG_BYTES.toString('base64'));
          expect(reqBody.attachmentType).toBe('AUTO');
          return okJson({
            success: true,
            data: {
              minioBucket: 'atelier-private-tryon',
              minioObjectKey: reqBody.storeObjectKey,
              mimeType: 'image/png',
              byteSize: BLURRED_PNG_BYTES.length,
              phashHex: 'abcd1234abcd1234',
              exifSuspicious: false,
              exifFlags: [],
              ocrMode: 'RAPIDOCR_ONNX_CPU',
              ocrExtracted: {
                detectedAmountVnd: null,
                detectedOrderCode: null,
                detectedBankName: null,
                detectedTxRef: null,
                maskedAccountHints: [],
              },
              redactedBoxCount: 4,
              forensicsVerdict: ReceiptForensicsVerdict.SENSITIVE_ID_REDACTED,
              imageCategory: ChatImageProofCategory.SENSITIVE_ID_CARD,
              piiRedacted: true,
              redactedRegions: ['QR_ID', 'ID_NUMBER', 'PORTRAIT_FACE'],
              detectedRotationDeg: 180,
              detectedQrPayloads: ['VIETNAM_CCCD_QR_REDACTED'],
            },
          });
        }
        if (opts.method === 'POST' && opts.url.includes('/internal/chat/sessions/sess-cccd-1/attachments')) {
          const body = opts.body as Record<string, unknown>;
          return okJson(
            {
              success: true,
              data: {
                attachment: {
                  id: body.attachmentId,
                  sessionId: 'sess-cccd-1',
                  imageUrl: 'raw-key',
                  forensicsVerdict: body.forensicsVerdict,
                  imageCategory: body.imageCategory,
                  piiRedacted: body.piiRedacted,
                  redactedRegions: body.redactedRegions,
                  detectedRotationDeg: body.detectedRotationDeg,
                },
                message: {
                  id: 'msg-cccd-1',
                  senderType: 'USER',
                  contentRedacted: 'Đã gửi ảnh đính kèm',
                  attachments: [{ id: body.attachmentId, imageUrl: 'raw-key' }],
                },
                session: {
                  id: 'sess-cccd-1',
                  status: ChatSessionStatus.ACTIVE,
                  aiMuted: false,
                },
                status: ChatSessionStatus.ACTIVE,
                autoEscalated: false,
                realtimeBroadcasted: false,
              },
            },
            201,
          );
        }
        return okJson({ success: true, data: {} });
      },
    });

    const cap = createCaptureRes();
    await ctrl.uploadSessionAttachment(
      'sess-cccd-1',
      createMockReq(
        { 'content-type': 'application/json', authorization: 'Bearer jwt-user-cccd' },
        {
          // Omit attachmentType to verify default is AUTO
          fileBase64: VALID_PNG_BYTES.toString('base64'),
        },
      ),
      cap.res,
    );

    expect(cap.getStatus()).toBe(HttpStatus.CREATED);

    // Verify media-pipeline was invoked BEFORE ai-tryon
    const mediaIdx = calls.findIndex((c) => c.url.includes('/internal/media/chat-sanitize'));
    const forensicsIdx = calls.findIndex((c) => c.url.includes('/internal/forensics/receipt'));
    expect(mediaIdx).toBeGreaterThan(-1);
    expect(forensicsIdx).toBeGreaterThan(mediaIdx);

    // Verify mcp-copilot received full redacted metadata & suppressAdminEscalation: true
    const mcpAttachCall = calls.find(
      (c) => c.method === 'POST' && c.url.includes('/attachments'),
    );
    expect(mcpAttachCall?.body).toMatchObject({
      attachmentType: 'AUTO',
      imageCategory: ChatImageProofCategory.SENSITIVE_ID_CARD,
      piiRedacted: true,
      forensicsVerdict: ReceiptForensicsVerdict.SENSITIVE_ID_REDACTED,
      detectedRotationDeg: 180,
      suppressAdminEscalation: true,
    });
    expect((mcpAttachCall?.body as Record<string, unknown>).redactedRegions).toEqual(
      expect.arrayContaining(['QR_ID', 'CARD_SURFACE', 'ID_NUMBER', 'PORTRAIT_FACE']),
    );

    // Verify Smart Handover: NO HANDOVER_REQUESTED, NO admin:chat-queue broadcast, aiMuted: false
    expect(io.emitted.some((e) => e.event === CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED)).toBe(false);
    expect(io.emitted.some((e) => e.rooms.includes(CHAT_ADMIN_QUEUE_ROOM))).toBe(false);
    const msgEmit = io.emitted.find((e) => e.event === CHAT_SOCKET_EVENTS.MESSAGE);
    expect(msgEmit).toBeDefined();
    expect((msgEmit?.data as Record<string, unknown>).aiMuted).toBe(false);
    expect((msgEmit?.data as Record<string, unknown>).status).toBe(ChatSessionStatus.ACTIVE);
  });

  it('preserves SENSITIVE_ID_CARD & piiRedacted:true from media-pipeline even when ai-tryon is offline, and auto-verifies PAYMENT_OR_RECEIPT_PROOF without pushing admin:chat-queue', async () => {
    const userA = makeCustomer('66666666-6666-4666-8666-666666666666', 'GOLD');
    const nowMs = Date.now();

    // Part A: ai-tryon offline after media-pipeline already redacted CCCD
    const offlineHarness = buildHarness({
      user: userA,
      proxyHandler: async (opts) => {
        if (opts.url.includes('/access-check')) {
          return okJson({
            success: true,
            data: { exists: true, authorized: true, allowed: true, channel: ChatChannel.STOREFRONT, attachmentCount: 0 },
          });
        }
        if (opts.url.includes('/internal/media/chat-sanitize')) {
          return okJson({
            success: true,
            data: {
              sanitizedImageBase64: BLURRED_PNG_BYTES.toString('base64'),
              mimeType: 'image/png',
              piiRedacted: true,
              imageCategory: ChatImageProofCategory.SENSITIVE_ID_CARD,
              detectedRotationDeg: 90,
              detectedQrPayloads: ['VIETNAM_CCCD_QR_REDACTED'],
              receiptVerifyTokens: [],
              redactedRegions: ['QR_ID', 'CARD_SURFACE'],
            },
          });
        }
        if (opts.url.includes('/internal/forensics/receipt')) {
          return okJson({ success: false, error: { code: 'DEPENDENCY_UNAVAILABLE' } }, 503);
        }
        if (opts.method === 'POST' && opts.url.includes('/attachments')) {
          const body = opts.body as Record<string, unknown>;
          return okJson(
            {
              success: true,
              data: {
                attachment: { id: body.attachmentId, imageUrl: 'raw' },
                message: { id: 'msg-offline-1', attachments: [{ id: body.attachmentId, imageUrl: 'raw' }] },
                session: { id: 'sess-offline-cccd', status: ChatSessionStatus.ACTIVE, aiMuted: false },
                autoEscalated: false,
                realtimeBroadcasted: false,
              },
            },
            201,
          );
        }
        return okJson({ success: true, data: {} });
      },
    });

    const offlineCap = createCaptureRes();
    await offlineHarness.ctrl.uploadSessionAttachment(
      'sess-offline-cccd',
      createMockReq(
        { 'content-type': 'application/json', authorization: 'Bearer jwt-user-offline' },
        { fileBase64: VALID_PNG_BYTES.toString('base64') },
      ),
      offlineCap.res,
    );
    expect(offlineCap.getStatus()).toBe(HttpStatus.CREATED);
    const offlineRespData = (offlineCap.getBody() as { data: Record<string, unknown> }).data;
    expect(offlineRespData.imageCategory).toBe(ChatImageProofCategory.SENSITIVE_ID_CARD);
    expect(offlineRespData.piiRedacted).toBe(true);
    expect(offlineHarness.io.emitted.some((e) => e.rooms.includes(CHAT_ADMIN_QUEUE_ROOM))).toBe(false);

    // Part B: PAYMENT_OR_RECEIPT_PROOF auto-runs OrderProofVerificationService, attaches verifiedOrderContext, and does NOT escalate on upload
    const proofHarness = buildHarness({
      user: userA,
      proxyHandler: async (opts) => {
        if (opts.url.includes('/access-check')) {
          return okJson({
            success: true,
            data: { exists: true, authorized: true, allowed: true, channel: ChatChannel.STOREFRONT, attachmentCount: 0 },
          });
        }
        if (opts.url.includes('/internal/media/chat-sanitize')) {
          return okJson({
            success: true,
            data: {
              sanitizedImageBase64: BLURRED_PNG_BYTES.toString('base64'),
              mimeType: 'image/png',
              piiRedacted: true,
              imageCategory: ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
            },
          });
        }
        if (opts.url.includes('/internal/forensics/receipt')) {
          return okJson({
            success: true,
            data: {
              minioObjectKey: (opts.body as Record<string, unknown>).storeObjectKey,
              phashHex: '0123456789abcdef',
              forensicsVerdict: ReceiptForensicsVerdict.CLEAN,
              imageCategory: ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
              piiRedacted: true,
              redactedRegions: ['PHONE', 'BANK_ACCOUNT_PREFIX'],
              detectedRotationDeg: 0,
              detectedQrPayloads: [],
              extractedReferences: {
                orderCodes: ['ORD2026001234', 'ORD-2026-001234'],
                compactOrderCodes: ['ORD2026001234'],
                receiptNumbers: [],
                compactReceiptNumbers: [],
                einvoiceNumbers: [],
                compactEinvoiceNumbers: [],
                receiptVerifyTokens: [],
                transferContentSnippet: 'TT ORD2026001234',
                extractedAmountVnd: 1_900_000,
              },
              ocrMode: 'RAPIDOCR_ONNX_CPU',
              ocrExtracted: {
                detectedAmountVnd: 1_900_000,
                detectedOrderCode: 'ORD2026001234',
                detectedBankName: 'Techcombank',
                detectedTxRef: 'FT99887766',
                maskedAccountHints: ['****8591'],
              },
            },
          });
        }
        if (opts.url.includes('/v1/orders/me')) {
          return okJson({
            success: true,
            data: [
              {
                orderCode: 'ORD-2026-001234',
                userId: userA.sub,
                status: 'DELIVERED',
                grandTotalVnd: 1_900_000,
                deliveredAt: daysAgoIso(4, nowMs),
                cost_price_vnd: 600_000,
                items: [
                  {
                    id: 'oi-auto-1',
                    productName: 'Áo khoác dạ ngắn',
                    qty: 1,
                    cancelledQty: 0,
                    isReturnable: true,
                    unitPriceVnd: 1_900_000,
                    unit_cost_snapshot_vnd: 600_000,
                  },
                ],
              },
            ],
          });
        }
        if (opts.url.includes('/v1/orders/ORD-2026-001234/rma')) {
          return okJson({ success: true, data: [] });
        }
        if (opts.method === 'POST' && opts.url.includes('/attachments')) {
          const body = opts.body as Record<string, unknown>;
          return okJson(
            {
              success: true,
              data: {
                attachment: { id: body.attachmentId, imageUrl: 'raw' },
                message: { id: 'msg-proof-1', attachments: [{ id: body.attachmentId, imageUrl: 'raw' }] },
                session: { id: 'sess-proof-auto', status: ChatSessionStatus.ACTIVE, aiMuted: false },
                autoEscalated: false,
                realtimeBroadcasted: false,
              },
            },
            201,
          );
        }
        return okJson({ success: true, data: {} });
      },
    });

    const proofCap = createCaptureRes();
    await proofHarness.ctrl.uploadSessionAttachment(
      'sess-proof-auto',
      createMockReq(
        { 'content-type': 'application/json', authorization: 'Bearer jwt-user-gold' },
        { fileBase64: VALID_PNG_BYTES.toString('base64') },
      ),
      proofCap.res,
    );
    expect(proofCap.getStatus()).toBe(HttpStatus.CREATED);
    const proofBody = proofCap.getBody() as { data: { verifiedOrderContext: VerifiedOrderProofContext } };
    expect(proofBody.data.verifiedOrderContext.matched).toBe(true);
    expect(proofBody.data.verifiedOrderContext.orderCode).toBe('ORD-2026-001234');
    expect(proofBody.data.verifiedOrderContext.returnPolicy.eligible).toBe(true);
    expect(findForbiddenKeys(proofBody)).toEqual([]);
    // Smart Handover: upload alone MUST NOT trigger HANDOVER_REQUESTED or admin:chat-queue
    expect(
      proofHarness.io.emitted.some((e) => e.event === CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED),
    ).toBe(false);
    expect(
      proofHarness.io.emitted.some((e) => e.rooms.includes(CHAT_ADMIN_QUEUE_ROOM)),
    ).toBe(false);

    // Part C: Fail-closed when media-pipeline (:4003 /internal/media/chat-sanitize) fails -> 503 & ZERO MinIO/Forensics/MCP writes
    const failClosedHarness = buildHarness({
      user: userA,
      proxyHandler: async (opts) => {
        if (opts.url.includes('/access-check')) {
          return okJson({
            success: true,
            data: { exists: true, authorized: true, allowed: true, channel: ChatChannel.STOREFRONT, attachmentCount: 0 },
          });
        }
        if (opts.url.includes('/internal/media/chat-sanitize')) {
          return okJson({ success: false, error: { code: 'DEPENDENCY_UNAVAILABLE' } }, 503);
        }
        return okJson({ success: true, data: {} });
      },
    });
    const failClosedCap = createCaptureRes();
    await failClosedHarness.ctrl.uploadSessionAttachment(
      'sess-sanitize-down',
      createMockReq(
        { 'content-type': 'application/json', authorization: 'Bearer jwt-user-gold' },
        { fileBase64: VALID_PNG_BYTES.toString('base64') },
      ),
      failClosedCap.res,
    );
    expect(failClosedCap.getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect(
      failClosedHarness.calls.filter(
        (c) =>
          c.url.includes('/internal/forensics/receipt') ||
          c.url.includes('/internal/media/chat-dual-store') ||
          c.url.includes('/internal/chat/sessions/'),
      ),
    ).toEqual([]);
  });

  // ==========================================================================
  // 7. POST /bff/v1/storefront/chat/sessions/:id/resume-ai + Text Compact Ref
  // ==========================================================================

  it('supports POST /sessions/:id/resume-ai (broadcasting HANDOVER_RELEASED to customer & admin:chat-queue, passing through 409 when already claimed)', async () => {
    const userA = makeCustomer('77777777-7777-4777-8777-777777777777', 'SILVER');
    let alreadyClaimed = false;

    const { ctrl, calls, io } = buildHarness({
      user: userA,
      proxyHandler: async (opts) => {
        if (opts.url.includes('/internal/chatbot/sessions/sess-resume-1/resume-ai')) {
          if (alreadyClaimed) {
            return okJson(
              {
                success: false,
                error: {
                  code: 'AGENT_ALREADY_HANDLING',
                  message: 'Chuyên viên CSKH đã tiếp nhận hỗ trợ trực tiếp phiên này.',
                },
              },
              409,
            );
          }
          return okJson({
            success: true,
            data: {
              session: {
                id: 'sess-resume-1',
                status: ChatSessionStatus.ACTIVE,
                aiMuted: false,
                customerCanResumeAi: false,
              },
              realtimeBroadcasted: false,
            },
          });
        }
        return okJson({ success: true, data: {} });
      },
    });

    // 1. Resume while waiting in ESCALATED_TO_HUMAN -> 200 + Socket.io broadcast to both session room & admin queue
    const okCap = createCaptureRes();
    await ctrl.resumeSessionAi(
      'sess-resume-1',
      {},
      createMockReq({ authorization: 'Bearer jwt-resume' }),
      okCap.res,
    );
    expect(okCap.getStatus()).toBe(HttpStatus.OK);
    expect(
      calls.some(
        (c) =>
          c.method === 'POST' &&
          c.url.includes('/internal/chatbot/sessions/sess-resume-1/resume-ai'),
      ),
    ).toBe(true);

    const releasedEmits = io.emitted.filter(
      (e) => e.event === CHAT_SOCKET_EVENTS.HANDOVER_RELEASED,
    );
    expect(releasedEmits.length).toBeGreaterThan(0);
    expect(releasedEmits.some((e) => e.rooms.includes(getChatSessionRoom('sess-resume-1')))).toBe(
      true,
    );
    expect(releasedEmits.some((e) => e.rooms.includes(CHAT_ADMIN_QUEUE_ROOM))).toBe(true);
    expect((releasedEmits[0]?.data as Record<string, unknown>).aiMuted).toBe(false);
    expect((releasedEmits[0]?.data as Record<string, unknown>).status).toBe(
      ChatSessionStatus.ACTIVE,
    );

    // 2. When human agent already claimed -> 409 Conflict, no new Socket.io event
    const prevEmitCount = io.emitted.length;
    alreadyClaimed = true;
    const conflictCap = createCaptureRes();
    await ctrl.resumeSessionAi(
      'sess-resume-1',
      {},
      createMockReq({ authorization: 'Bearer jwt-resume' }),
      conflictCap.res,
    );
    expect(conflictCap.getStatus()).toBe(HttpStatus.CONFLICT);
    expect(io.emitted.length).toBe(prevEmitCount);
  });

  it('recognizes compact order codes and receipt/einvoice references in text messages via extractPurchaseReferences()', async () => {
    const userA = makeCustomer('88888888-8888-4888-8888-888888888888', 'GOLD');
    const nowMs = Date.now();

    const { ctrl, calls } = buildHarness({
      user: userA,
      proxyHandler: async (opts) => {
        if (opts.url.includes('/v1/orders/me')) {
          return okJson({
            success: true,
            data: [
              {
                orderCode: 'ORD-2026-001234',
                userId: userA.sub,
                status: 'DELIVERED',
                grandTotalVnd: 1_450_000,
                deliveredAt: daysAgoIso(2, nowMs),
                items: [
                  {
                    id: 'oi-txt-1',
                    productName: 'Quần tây xếp ly',
                    qty: 1,
                    cancelledQty: 0,
                    isReturnable: true,
                    unitPriceVnd: 1_450_000,
                  },
                ],
              },
            ],
          });
        }
        if (opts.url.includes('/v1/orders/ORD-2026-001234/rma')) {
          return okJson({ success: true, data: [] });
        }
        if (opts.url.includes('/internal/chatbot/storefront/sessions/sess-txt-1/messages')) {
          return okJson({
            success: true,
            data: {
              session: { id: 'sess-txt-1', status: ChatSessionStatus.ACTIVE, aiMuted: false },
              assistantMessage: { id: 'msg-ai-1', contentRedacted: 'Đã kiểm tra đơn hàng.' },
            },
          });
        }
        return okJson({ success: false, data: null }, 404);
      },
    });

    const cap = createCaptureRes();
    await ctrl.sendMessage(
      'sess-txt-1',
      { message: 'Kiểm tra đổi size giúp tôi đơn ORD2026001234 với ạ' },
      createMockReq({ authorization: 'Bearer jwt-user-txt' }),
      cap.res,
    );

    expect(cap.getStatus()).toBe(HttpStatus.OK);
    const mcpMsgCall = calls.find(
      (c) =>
        c.method === 'POST' &&
        c.url.includes('/internal/chatbot/storefront/sessions/sess-txt-1/messages'),
    );
    expect(mcpMsgCall).toBeDefined();
    expect((mcpMsgCall?.body as Record<string, unknown>).orderCode).toBe('ORD-2026-001234');
    expect(
      ((mcpMsgCall?.body as Record<string, unknown>).verifiedOrderContext as VerifiedOrderProofContext)
        ?.matched,
    ).toBe(true);
  });

  // ==========================================================================
  // 8. Regression Tests — Cross-Layer Bug #1 & Bug #2
  // ==========================================================================

  it('omits attachmentId (never sends attachmentId: null) when forwarding verify-order-proof without attachmentId, and logs a warning on non-2xx upstream persistence responses', async () => {
    const userA = makeCustomer('99999999-9999-4999-8999-999999999991', 'GOLD');
    const nowMs = Date.now();
    let persistStatus = 200;

    const { ctrl, calls } = buildHarness({
      user: userA,
      proxyHandler: async (opts) => {
        if (opts.url.includes('/v1/orders/me')) {
          return okJson({
            success: true,
            data: [
              {
                orderCode: 'ORD-2026-001234',
                userId: userA.sub,
                status: 'DELIVERED',
                paymentStatus: 'PAID',
                grandTotalVnd: 1_850_000,
                deliveredAt: daysAgoIso(2, nowMs),
                items: [
                  {
                    id: 'oi-reg-1',
                    productName: 'Đầm lụa Midi TryVibe',
                    qty: 1,
                    cancelledQty: 0,
                    isReturnable: true,
                    unitPriceVnd: 1_850_000,
                  },
                ],
              },
            ],
          });
        }
        if (opts.url.includes('/v1/orders/ORD-2026-001234/rma')) {
          return okJson({ success: true, data: [] });
        }
        if (opts.url.includes('/verified-order-context')) {
          return okJson(
            persistStatus === 200
              ? { success: true, data: { saved: true } }
              : { success: false, error: { code: 'VALIDATION_ERROR', message: 'Bad payload' } },
            persistStatus,
          );
        }
        return okJson({ success: false, data: null }, 404);
      },
    });

    const loggerWarnSpy = vi.spyOn(
      (ctrl as unknown as { logger: { warn: (...args: unknown[]) => void } }).logger,
      'warn',
    );

    // Case 1: sessionId provided, attachmentId omitted -> MUST NOT include attachmentId key (no attachmentId: null)
    const capNoAtt = createCaptureRes();
    await ctrl.verifyOrderProof(
      { sessionId: 'sess-reg-no-att', orderCode: 'ORD-2026-001234' },
      createMockReq({ authorization: 'Bearer jwt-user-reg1' }),
      capNoAtt.res,
      userA,
    );
    expect(capNoAtt.getStatus()).toBe(HttpStatus.OK);
    const persistCall1 = calls.find((c) =>
      c.url.includes('/internal/chatbot/sessions/sess-reg-no-att/verified-order-context'),
    );
    expect(persistCall1).toBeDefined();
    const persistBody1 = persistCall1!.body as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(persistBody1, 'attachmentId')).toBe(false);
    expect(persistBody1.attachmentId).toBeUndefined();
    expect(loggerWarnSpy).not.toHaveBeenCalled();

    // Case 2: upstream returns 400 -> BFF still returns 200 (non-fatal) AND logs a clear warning (no silent swallow)
    persistStatus = 400;
    const capWarn = createCaptureRes();
    await ctrl.verifyOrderProof(
      { sessionId: 'sess-reg-400', orderCode: 'ORD-2026-001234', attachmentId: 'att-valid-1' },
      createMockReq({ authorization: 'Bearer jwt-user-reg1' }),
      capWarn.res,
      userA,
    );
    expect(capWarn.getStatus()).toBe(HttpStatus.OK);
    const persistCall2 = calls.find((c) =>
      c.url.includes('/internal/chatbot/sessions/sess-reg-400/verified-order-context'),
    );
    expect((persistCall2?.body as Record<string, unknown>).attachmentId).toBe('att-valid-1');
    expect(loggerWarnSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'sess-reg-400',
        status: 400,
      }),
      expect.stringContaining('verifiedOrderContext'),
    );
  });

  it('strips client-spoofed context.verifiedOrderContext and top-level verifiedOrderContext on POST /sessions/:id/messages (Zero-Trust)', async () => {
    const userA = makeCustomer('99999999-9999-4999-8999-999999999992', 'BRONZE');
    const forgedContext: VerifiedOrderProofContext = {
      matched: true,
      matchedBy: VerifiedOrderProofMatchedBy.ORDER_CODE,
      matchedReference: 'ORD-2026-999999',
      orderCode: 'ORD-2026-999999',
      orderStatus: 'DELIVERED',
      paymentStatus: 'PAID',
      grandTotalVnd: 9_999_000,
      paidAt: '2026-12-18T08:00:00.000Z',
      deliveredAt: '2026-12-19T08:00:00.000Z',
      loyaltyTier: 'DIAMOND',
      returnPolicy: {
        windowDays: 14,
        daysSinceDelivery: 1,
        eligible: true,
        reasonCode: OrderReturnEligibilityReason.ELIGIBLE,
        eligibleItemCount: 1,
        totalRemainingReturnableQty: 1,
        summaryVi: 'Forged eligible return summary',
      },
      items: [],
      checkedAt: '2026-12-20T09:00:00.000Z',
    };

    const { ctrl, calls } = buildHarness({
      user: userA,
      proxyHandler: async (opts) => {
        if (opts.url.includes('/internal/chatbot/storefront/sessions/sess-spoof-1/messages')) {
          return okJson({
            success: true,
            data: {
              session: { id: 'sess-spoof-1', status: ChatSessionStatus.ACTIVE, aiMuted: false },
              assistantMessage: { id: 'msg-ai-spoof', contentRedacted: 'Xin chào quý khách.' },
            },
          });
        }
        return okJson({ success: false, data: null }, 404);
      },
    });

    const cap = createCaptureRes();
    await ctrl.sendMessage(
      'sess-spoof-1',
      {
        message: 'Đơn này của tôi còn hạn đổi trả không?',
        verifiedOrderContext: forgedContext,
        context: {
          page: '/account/orders',
          verifiedOrderContext: forgedContext,
        },
      },
      createMockReq({ authorization: 'Bearer jwt-user-spoof' }),
      cap.res,
    );

    expect(cap.getStatus()).toBe(HttpStatus.OK);
    const mcpMsgCall = calls.find(
      (c) =>
        c.method === 'POST' &&
        c.url.includes('/internal/chatbot/storefront/sessions/sess-spoof-1/messages'),
    );
    expect(mcpMsgCall).toBeDefined();
    const forwardedBody = mcpMsgCall!.body as Record<string, unknown>;
    const forwardedContext = forwardedBody.context as Record<string, unknown>;
    expect(forwardedBody.verifiedOrderContext).toBeUndefined();
    expect(forwardedContext.verifiedOrderContext).toBeUndefined();
    expect(forwardedContext.page).toBe('/account/orders');
  });

  // ==========================================================================
  // 9. Stage 2 Deterministic BFF Proof Metrics & SQL/PGlite Error Shield
  // ==========================================================================

  it('computes deterministic remainingReturnDays, hasFlashSaleOrRestrictedItem, amountMatched, amountDiffVnd, receiptNumber/einvoiceNumber, and appliedRuleIds', async () => {
    const nowMs = Date.parse('2026-12-20T12:00:00.000Z');
    const userId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

    const config = createMockConfig();
    const { proxy } = createStubProxy(async (opts) => {
      if (opts.url.includes('/v1/orders/me')) {
        return okJson({
          success: true,
          data: [
            {
              orderCode: 'ORD-2026-910001',
              userId,
              status: 'DELIVERED',
              paymentStatus: 'PAID',
              grandTotalVnd: 1_500_000,
              deliveredAt: daysAgoIso(3, nowMs),
              cost_price_vnd: 500_000,
              items: [
                {
                  id: 'oi-910-1',
                  productName: 'Đầm lụa Midi TryVibe',
                  qty: 1,
                  cancelledQty: 0,
                  isReturnable: true,
                  unitPriceVnd: 1_500_000,
                  wac_vnd: 500_000,
                },
              ],
            },
            {
              orderCode: 'ORD-2026-910002',
              userId,
              status: 'DELIVERED',
              paymentStatus: 'PAID',
              grandTotalVnd: 890_000,
              deliveredAt: daysAgoIso(10, nowMs),
              items: [
                {
                  id: 'oi-910-2',
                  productName: 'Bông tai Ngọc Trai Flash Sale',
                  isFlashSale: true,
                  qty: 1,
                  cancelledQty: 0,
                  isReturnable: false,
                  unitPriceVnd: 890_000,
                },
              ],
            },
          ],
        });
      }
      if (opts.url.includes('/v1/receipts?q=')) {
        return okJson({
          success: true,
          data: {
            items: [{ receiptNumber: 'BL-2026-910001', orderCode: 'ORD-2026-910001' }],
          },
        });
      }
      if (opts.url.includes('/v1/einvoices')) {
        return okJson({
          success: true,
          data: {
            items: [
              { symbol: '1C26TTR', invoiceNumber: '0910002', orderCode: 'ORD-2026-910002' },
            ],
          },
        });
      }
      if (opts.url.includes('/rma')) {
        return okJson({ success: true, data: [] });
      }
      return okJson({ success: false, data: null }, 404);
    });

    const svc = new OrderProofVerificationService(config, proxy);

    // 1. Exact amount match + 3 days into 7-day window -> remainingReturnDays = 4, amountDiffVnd = 0, amountMatched = true
    const matchedExact = await svc.verifyOrderProof({
      actor: { userId, loyaltyTier: 'BRONZE' },
      receiptNumberHint: 'BL2026910001',
      extractedAmountVnd: 1_500_000,
      now: nowMs,
    });
    expect(matchedExact.verified).toBe(true);
    expect(matchedExact.verifiedOrderContext.receiptNumber).toBe('BL-2026-910001');
    expect(matchedExact.verifiedOrderContext.extractedAmountVnd).toBe(1_500_000);
    expect(matchedExact.verifiedOrderContext.amountDiffVnd).toBe(0);
    expect(matchedExact.verifiedOrderContext.amountMatched).toBe(true);
    expect(matchedExact.verifiedOrderContext.returnPolicy.remainingReturnDays).toBe(4);
    expect(matchedExact.verifiedOrderContext.returnPolicy.hasFlashSaleOrRestrictedItem).toBe(
      false,
    );
    expect(matchedExact.verifiedOrderContext.appliedRuleIds).toEqual([
      'RULE_PROOF_VALIDATION',
      'RULE_RETURN_EXCHANGE_POLICY',
    ]);
    expect(findForbiddenKeys(matchedExact)).toEqual([]);

    // 2. Expired by 3 days (10d vs 7d window) + Flash Sale/restricted item + amount mismatch (-90,000đ)
    const expiredMismatch = await svc.verifyOrderProof({
      actor: { userId, loyaltyTier: 'SILVER' },
      einvoiceNumberHint: '1C26TTR0910002',
      extractedAmountVnd: 800_000,
      now: nowMs,
    });
    expect(expiredMismatch.verified).toBe(true);
    expect(expiredMismatch.verifiedOrderContext.einvoiceNumber).toBe('1C26TTR0910002');
    expect(expiredMismatch.verifiedOrderContext.returnPolicy.remainingReturnDays).toBe(-3);
    expect(expiredMismatch.verifiedOrderContext.returnPolicy.hasFlashSaleOrRestrictedItem).toBe(
      true,
    );
    expect(expiredMismatch.verifiedOrderContext.amountDiffVnd).toBe(-90_000);
    expect(expiredMismatch.verifiedOrderContext.amountMatched).toBe(false);
    expect(expiredMismatch.verifiedOrderContext.appliedRuleIds).toEqual([
      'RULE_PROOF_VALIDATION',
      'RULE_RETURN_EXCHANGE_POLICY',
      'RULE_ORDER_MISMATCH_TROUBLESHOOTING',
    ]);

    // 3. Unmatched order -> appliedRuleIds includes RULE_ORDER_MISMATCH_TROUBLESHOOTING
    const unmatched = await svc.verifyOrderProof({
      actor: { userId, loyaltyTier: 'BRONZE' },
      orderCodeHint: 'ORD-2026-404404',
      extractedAmountVnd: 500_000,
      now: nowMs,
    });
    expect(unmatched.verified).toBe(false);
    expect(unmatched.verifiedOrderContext.returnPolicy.remainingReturnDays).toBeNull();
    expect(unmatched.verifiedOrderContext.amountMatched).toBeNull();
    expect(unmatched.verifiedOrderContext.amountDiffVnd).toBeNull();
    expect(unmatched.verifiedOrderContext.appliedRuleIds).toEqual([
      'RULE_PROOF_VALIDATION',
      'RULE_RETURN_EXCHANGE_POLICY',
      'RULE_ORDER_MISMATCH_TROUBLESHOOTING',
    ]);
  });

  it('shields Storefront callers from downstream mcp-copilot raw SQL/PGlite errors (could not open file "base/...", relfilenode, PGlite, pg_catalog) with a clean 503 Vietnamese response', async () => {
    const userA = makeCustomer('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'BRONZE');

    const rawDbErrors = [
      'error: could not open file "base/1/16811": No such file or directory',
      'PostgresError: pg_catalog.pg_class relfilenode lookup failed',
      'PGlite filesystem panic on .local-pgdata/rag_vector_db_copilot',
    ];

    for (const rawMsg of rawDbErrors) {
      const { ctrl } = buildHarness({
        user: userA,
        proxyHandler: async (opts) => {
          if (opts.url.includes('/internal/chatbot/storefront/sessions/sess-pglite-err/messages')) {
            return okJson(
              {
                success: false,
                error: {
                  code: 'INTERNAL_ERROR',
                  message: rawMsg,
                },
              },
              500,
            );
          }
          if (opts.url.includes('/v1/orders/me')) {
            return okJson({ success: true, data: [] });
          }
          return okJson({ success: true, data: {} });
        },
      });

      const cap = createCaptureRes();
      await ctrl.sendMessage(
        'sess-pglite-err',
        { message: 'Chào shop, có áo sơ mi lụa không?' },
        createMockReq({ authorization: 'Bearer jwt-pglite-shield' }),
        cap.res,
      );

      expect(cap.getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
      const bodyStr = JSON.stringify(cap.getBody());
      expect(bodyStr).not.toContain('base/1/');
      expect(bodyStr).not.toContain('relfilenode');
      expect(bodyStr).not.toContain('PGlite');
      expect(bodyStr).not.toContain('pg_catalog');
      expect(bodyStr).not.toContain('rag_vector_db_copilot');
      expect((cap.getBody() as { error: { code: string; message: string } }).error).toMatchObject({
        code: ErrorCode.DEPENDENCY_UNAVAILABLE,
        message: expect.stringContaining('TryVibe AI'),
      });
    }
  });
});
