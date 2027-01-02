import 'reflect-metadata';
import { HttpStatus } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AbuseRestrictionLevel,
  CHAT_ADMIN_QUEUE_ROOM,
  ChatChannel,
  ChatImageProofCategory,
  ChatSessionStatus,
  CustomerLegitimacyVerdict,
  CustomerOrderProfileIdentityState,
  CustomerOrderProfileRecommendedAction,
  HTTP_HEADERS,
  OrderReturnEligibilityReason,
  ReceiptForensicsVerdict,
  ReceiptOcrMode,
  Role,
  type AbuseStrikeSnapshot,
  type CustomerOrderProfile,
  type JwtAccessPayload,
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
import { CustomerOrderLegitimacyService } from '../storefront/customer-order-legitimacy.service';
import { OrderProofVerificationService } from '../storefront/order-proof-verification.service';
import { ReceiptErpCrossCheckService } from '../storefront/receipt-erp-crosscheck.service';
import {
  signGuestSessionId,
  StorefrontStage9aChatController,
} from '../storefront/storefront-stage9a-chat.controller';
import type { AuditLoggerService } from './audit-logger.service';
import type { AuthenticatedRequest } from './auth-types';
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

function findForbiddenCostKeys(value: unknown, path = ''): string[] {
  if (value === null || value === undefined || typeof value !== 'object') {
    return [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, idx) => findForbiddenCostKeys(item, `${path}[${idx}]`));
  }
  const hits: string[] = [];
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const nextPath = path ? `${path}.${key}` : key;
    if (FORBIDDEN_LAYER5_COST_KEYS.test(key)) {
      hits.push(nextPath);
    }
    hits.push(...findForbiddenCostKeys(entry, nextPath));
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
  loyaltyTier: 'BRONZE' | 'MEMBER' | 'SILVER' | 'GOLD' | 'DIAMOND' = 'GOLD',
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
    headers: { 'user-agent': 'TryVibe-Legitimacy-Spec/1.0', ...headers },
    body,
    ip,
    socket: { remoteAddress: ip },
  } as unknown as AuthenticatedRequest;
}

function createTtlMockRedis() {
  const entries = new Map<string, { value: string; expiresAtMs: number | null }>();

  const readLive = (key: string): { value: string; expiresAtMs: number | null } | null => {
    const item = entries.get(key);
    if (!item) return null;
    if (item.expiresAtMs !== null && item.expiresAtMs <= Date.now()) {
      entries.delete(key);
      return null;
    }
    return item;
  };

  const redis = {
    getSafe: vi.fn(async (key: string) => readLive(key)?.value ?? null),
    setSafe: vi.fn(async (key: string, value: string, ttlSeconds?: number) => {
      entries.set(key, {
        value,
        expiresAtMs:
          typeof ttlSeconds === 'number' && ttlSeconds > 0 ? Date.now() + ttlSeconds * 1000 : null,
      });
      return true;
    }),
    delSafe: vi.fn(async (...keys: string[]) => {
      let deleted = 0;
      for (const k of keys) {
        if (entries.delete(k)) deleted += 1;
      }
      return deleted;
    }),
    incrWithTtlSafe: vi.fn(async (key: string, ttlSeconds: number) => {
      const live = readLive(key);
      const current = live ? Number.parseInt(live.value, 10) || 0 : 0;
      const next = current + 1;
      const expiresAtMs = live?.expiresAtMs ?? Date.now() + ttlSeconds * 1000;
      entries.set(key, { value: String(next), expiresAtMs });
      return {
        count: next,
        ttlSeconds: Math.max(1, Math.ceil((expiresAtMs - Date.now()) / 1000)),
      };
    }),
    incrByWithTtlSafe: vi.fn(async (key: string, delta: number, ttlSeconds: number) => {
      const live = readLive(key);
      const current = live ? Number.parseInt(live.value, 10) || 0 : 0;
      const next = current + Math.trunc(delta);
      const expiresAtMs = live?.expiresAtMs ?? Date.now() + ttlSeconds * 1000;
      entries.set(key, { value: String(next), expiresAtMs });
      return next;
    }),
    setNxWithTtlSafe: vi.fn(async (key: string, value: string, ttlSeconds: number) => {
      if (readLive(key) !== null) return false;
      entries.set(key, { value, expiresAtMs: Date.now() + ttlSeconds * 1000 });
      return true;
    }),
    getTtlSecondsSafe: vi.fn(async (key: string) => {
      const live = readLive(key);
      if (!live) return -2;
      if (live.expiresAtMs === null) return -1;
      return Math.max(0, Math.ceil((live.expiresAtMs - Date.now()) / 1000));
    }),
    pushReplayEventSafe: vi.fn(async () => true),
    getReplayEventsSafe: vi.fn(async () => []),
    delByPatternSafe: vi.fn(async () => 0),
    ping: vi.fn(async () => true),
    isConnected: vi.fn(() => true),
  } as unknown as BffRedisService;

  return { redis, entries };
}

function createStubProxy(
  handler: (opts: ProxyRequestOptions) => Promise<ProxyResponseResult> | ProxyResponseResult,
  clientIp = '127.0.0.1',
) {
  const calls: ProxyRequestOptions[] = [];
  const proxy = {
    extractClientIp: vi.fn(() => clientIp),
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

function daysAgoIso(days: number): string {
  return new Date(Date.now() - days * 86_400_000 - 3_600_000).toISOString();
}

function buildHarness(options: {
  user: JwtAccessPayload | null;
  clientIp?: string;
  proxyHandler: (opts: ProxyRequestOptions) => Promise<ProxyResponseResult> | ProxyResponseResult;
}) {
  const config = createMockConfig();
  const { redis, entries } = createTtlMockRedis();
  const tokenSvc = new GuestOrderTokenService(config);
  const jwtVerifier = {
    verifyRequestOptional: vi.fn(async () => options.user),
  } as unknown as JwtVerifierService;
  const { proxy, calls } = createStubProxy(options.proxyHandler, options.clientIp ?? '127.0.0.1');
  const auditRecord = vi.fn(async () => 'audit-legitimacy-001');
  const auditLogger = { record: auditRecord } as unknown as AuditLoggerService;

  const crossCheck = new ReceiptErpCrossCheckService(config, proxy, redis, tokenSvc);
  const abuseGuard = new ProgressiveAbuseGuardService(config, redis, auditLogger);
  const proofService = new OrderProofVerificationService(config, proxy);
  const legitimacyService = new CustomerOrderLegitimacyService(config, proxy, redis);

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
    legitimacyService,
  );

  return {
    config,
    redis,
    entries,
    tokenSvc,
    proxy,
    calls,
    auditRecord,
    abuseGuard,
    legitimacyService,
    io,
    ctrl,
  };
}

function accessCheckOk(ownerUserId: string | null) {
  return okJson({
    success: true,
    data: {
      exists: true,
      authorized: true,
      allowed: true,
      channel: ChatChannel.STOREFRONT,
      ownerUserId,
      attachmentCount: 0,
    },
  });
}

describe('SafeCSKH DB-First Customer Order Legitimacy Engine (BFF Layer — T1 to T8 & Graceful Fallback)', () => {
  afterEach(() => {
    clearChatReplayMemoryForTests();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // ==========================================================================
  // T1: VERIFIED_ORDER_OWNER + 30s Redis Cache + Zero-IDOR + Layer-5 Redaction
  // ==========================================================================

  it('T1: classifies owned order as VERIFIED_ORDER_OWNER with 0 strike, 30s Redis cache, Zero-IDOR headers, and 0 Layer-5 cost fields', async () => {
    const customer = makeCustomer('11111111-1111-4111-8111-111111111111', 'GOLD');
    let myOrdersFetchCount = 0;

    const { ctrl, calls, auditRecord } = buildHarness({
      user: customer,
      proxyHandler: async (opts) => {
        if (opts.url.includes('/v1/orders/me')) {
          myOrdersFetchCount += 1;
          // Zero-IDOR: x-internal-secret MUST NEVER be sent on customer order queries
          expect(opts.extraHeaders?.['x-internal-secret']).toBeUndefined();
          expect(opts.extraHeaders?.['x-user-id']).toBe(customer.sub);
          expect(opts.extraHeaders?.['x-actor-roles']).toBe(Role.CUSTOMER);
          return okJson({
            success: true,
            data: [
              {
                orderCode: 'ORD-2026-001111',
                userId: customer.sub,
                status: 'DELIVERED',
                paymentStatus: 'PAID',
                grandTotalVnd: 2_450_000,
                paidAt: daysAgoIso(3),
                deliveredAt: daysAgoIso(2),
                cost_price_vnd: 900_000,
                weighted_avg_cost_vnd: 880_000,
                cogs: 900_000,
                items: [
                  {
                    id: 'oi-t1-1',
                    productName: 'Áo Blazer Len Merino',
                    qty: 1,
                    cancelledQty: 0,
                    isReturnable: true,
                    unitPriceVnd: 2_450_000,
                    unit_cost_snapshot_vnd: 880_000,
                  },
                ],
              },
            ],
          });
        }
        if (opts.url.includes('/v1/orders/ORD-2026-001111')) {
          return okJson({
            success: true,
            data: {
              orderCode: 'ORD-2026-001111',
              userId: customer.sub,
              status: 'DELIVERED',
              paymentStatus: 'PAID',
              grandTotalVnd: 2_450_000,
            },
          });
        }
        if (opts.url.includes('/v1/payments/')) {
          return okJson({ success: true, data: { paid: true, status: 'PAID' } });
        }
        if (opts.url.includes('/internal/chatbot/storefront/sessions/sess-t1/messages')) {
          return okJson({
            success: true,
            data: {
              session: { id: 'sess-t1', status: ChatSessionStatus.ACTIVE, aiMuted: false },
              assistantMessage: { id: 'msg-t1', contentRedacted: 'Đã xác nhận đơn hàng.' },
            },
          });
        }
        return okJson({ success: false, data: null }, 404);
      },
    });

    // Turn 1: fetches /v1/orders/me and populates 30s Redis cache
    const cap1 = createCaptureRes();
    await ctrl.sendMessage(
      'sess-t1',
      { message: 'Kiểm tra giúp tôi đơn ORD-2026-001111 có còn hạn đổi trả không?' },
      createMockReq({ authorization: 'Bearer jwt-t1' }),
      cap1.res,
    );
    expect(cap1.getStatus()).toBe(HttpStatus.OK);
    expect(myOrdersFetchCount).toBe(1);

    const mcpCall1 = calls.find(
      (c) => c.method === 'POST' && c.url.includes('/sessions/sess-t1/messages'),
    );
    const body1 = mcpCall1!.body as Record<string, unknown>;
    const profile1 = body1.customerOrderProfile as CustomerOrderProfile;
    expect(body1.legitimacyVerdict).toBe(CustomerLegitimacyVerdict.VERIFIED_ORDER_OWNER);
    expect(profile1).toMatchObject({
      identityState: CustomerOrderProfileIdentityState.AUTHENTICATED_CUSTOMER,
      totalOrders: 1,
      paidOrdersCount: 1,
      deliveredOrdersCount: 1,
      returnEligibleOrdersCount: 1,
      legitimacyVerdict: CustomerLegitimacyVerdict.VERIFIED_ORDER_OWNER,
      recommendedAction: CustomerOrderProfileRecommendedAction.PROCEED_NORMAL,
    });
    expect(profile1.recentOrders[0]).toMatchObject({
      orderCode: 'ORD-2026-001111',
      returnEligible: true,
      returnReasonCode: OrderReturnEligibilityReason.ELIGIBLE,
      windowDays: 14, // GOLD VIP
      primaryItemName: 'Áo Blazer Len Merino',
    });
    expect(findForbiddenCostKeys(profile1)).toEqual([]);
    expect(findForbiddenCostKeys(cap1.getBody())).toEqual([]);
    expect(body1.suppressAdminEscalation).toBeUndefined();
    expect(auditRecord).not.toHaveBeenCalled();

    // Turn 2 within 30s: MUST hit Redis cache (0 extra HTTP calls to /v1/orders/me!)
    const cap2 = createCaptureRes();
    await ctrl.sendMessage(
      'sess-t1',
      { message: 'Tôi muốn đổi size M sang size L cho đơn ORD-2026-001111' },
      createMockReq({ authorization: 'Bearer jwt-t1' }),
      cap2.res,
    );
    expect(cap2.getStatus()).toBe(HttpStatus.OK);
    expect(myOrdersFetchCount).toBe(1);
  });

  // ==========================================================================
  // T2: LEGITIMATE_HAS_ORDERS + Graceful Fallback when ai-tryon times out (NO 504!)
  // ==========================================================================

  it('T2: gracefully falls back (NO HTTP 504!) when ai-tryon:4009 times out on an authenticated customer with real orders, forwarding customerOrderProfile for 1-tap selection', async () => {
    const customer = makeCustomer('22222222-2222-4222-8222-222222222222', 'BRONZE');
    let tryonTimeoutMode: 'HTTP_504' | 'THROW_ABORT' = 'HTTP_504';

    const { ctrl, calls, io, abuseGuard, auditRecord } = buildHarness({
      user: customer,
      proxyHandler: async (opts) => {
        if (opts.url.includes('/access-check')) return accessCheckOk(customer.sub);
        if (opts.url.includes('/v1/orders/me')) {
          return okJson({
            success: true,
            data: [
              {
                orderCode: 'ORD-2026-002201',
                userId: customer.sub,
                status: 'DELIVERED',
                paymentStatus: 'PAID',
                grandTotalVnd: 1_890_000,
                paidAt: daysAgoIso(3),
                deliveredAt: daysAgoIso(2),
                cost_price_vnd: 650_000,
                items: [
                  {
                    id: 'oi-t2-1',
                    productName: 'Đầm Lụa Satin Kem',
                    qty: 1,
                    cancelledQty: 0,
                    isReturnable: true,
                    unitPriceVnd: 1_890_000,
                  },
                ],
              },
              {
                orderCode: 'ORD-2026-002202',
                userId: customer.sub,
                status: 'AWAITING_PAYMENT',
                paymentStatus: 'UNPAID',
                grandTotalVnd: 950_000,
                items: [
                  {
                    id: 'oi-t2-2',
                    productName: 'Áo Sơ Mi Lụa Cổ Đức',
                    qty: 1,
                    cancelledQty: 0,
                    isReturnable: true,
                    unitPriceVnd: 950_000,
                  },
                ],
              },
            ],
          });
        }
        if (opts.url.includes('/internal/media/chat-sanitize')) {
          return okJson({
            success: true,
            data: {
              sanitizedImageBase64: VALID_PNG_BYTES.toString('base64'),
              mimeType: 'image/png',
              piiRedacted: false,
              imageCategory: ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
              detectedRotationDeg: 0,
              detectedQrPayloads: [],
            },
          });
        }
        if (opts.url.includes('/internal/forensics/receipt')) {
          if (tryonTimeoutMode === 'THROW_ABORT') {
            const abortErr = new Error('The operation was aborted due to timeout');
            abortErr.name = 'AbortError';
            throw abortErr;
          }
          return okJson(
            {
              success: false,
              code: 'UPSTREAM_TIMEOUT',
              error: {
                code: 'UPSTREAM_TIMEOUT',
                message: 'Downstream service timed out. Please retry shortly.',
              },
            },
            504,
          );
        }
        if (opts.method === 'POST' && opts.url.includes('/attachments')) {
          const reqBody = opts.body as Record<string, unknown>;
          return okJson(
            {
              success: true,
              data: {
                attachment: {
                  id: reqBody.attachmentId,
                  imageUrl: 'raw',
                  ocrMode: reqBody.ocrMode,
                  forensicsVerdict: reqBody.forensicsVerdict,
                  imageCategory: reqBody.imageCategory,
                },
                message: {
                  id: 'msg-t2-fallback',
                  senderType: 'USER',
                  contentRedacted: 'Ảnh đính kèm của khách hàng',
                  attachments: [{ id: reqBody.attachmentId, imageUrl: 'raw' }],
                },
                session: {
                  id: 'sess-t2',
                  status: ChatSessionStatus.ACTIVE,
                  aiMuted: false,
                },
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

    // Both HTTP 504 timeout response AND thrown AbortError MUST degrade gracefully (NO 504!)
    for (const mode of ['HTTP_504', 'THROW_ABORT'] as const) {
      tryonTimeoutMode = mode;
      const cap = createCaptureRes();
      await ctrl.uploadSessionAttachment(
        'sess-t2',
        createMockReq(
          { 'content-type': 'application/json', authorization: 'Bearer jwt-t2' },
          {
            fileBase64: VALID_PNG_BYTES.toString('base64'),
            attachmentType: 'BANK_RECEIPT',
            caption: 'Đây là ảnh hóa đơn đơn hàng của mình',
          },
        ),
        cap.res,
      );

      // MUST NOT return 504!
      expect(cap.getStatus()).toBe(HttpStatus.CREATED);
      const rawJson = JSON.stringify(cap.getBody());
      expect(rawJson).not.toContain('Downstream service timed out');
      expect(findForbiddenCostKeys(cap.getBody())).toEqual([]);
    }

    // Verify upgraded safe timeout thresholds on media-pipeline (8s) and ai-tryon (25s)
    const mediaCall = calls.find((c) => c.url.includes('/internal/media/chat-sanitize'));
    const forensicsCall = calls.find((c) => c.url.includes('/internal/forensics/receipt'));
    expect(mediaCall?.timeoutMs).toBe(8_000);
    expect(forensicsCall?.timeoutMs).toBe(25_000);

    // Verify exact fallback payload forwarded to mcp-copilot
    const mcpAttachCall = calls.find(
      (c) => c.method === 'POST' && c.url.includes('/internal/chat/sessions/sess-t2/attachments'),
    );
    expect(mcpAttachCall?.body).toMatchObject({
      ocrMode: ReceiptOcrMode.FALLBACK_OFFLINE,
      forensicsVerdict: ReceiptForensicsVerdict.UNVERIFIED_OFFLINE,
      imageCategory: ChatImageProofCategory.INVALID_OR_UNREADABLE,
      legitimacyVerdict: CustomerLegitimacyVerdict.LEGITIMATE_HAS_ORDERS,
      suppressAdminEscalation: true,
      customerOrderProfile: expect.objectContaining({
        totalOrders: 2,
        returnEligibleOrdersCount: 1,
        pendingPaymentOrdersCount: 1,
        recommendedAction: CustomerOrderProfileRecommendedAction.SUGGEST_PICK_EXISTING_ORDER,
      }),
    });

    // Zero strikes & zero admin queue spam on graceful fallback for legitimate customer
    const snap = await abuseGuard.getSnapshot(`customer:${customer.sub}`, 'sess-t2');
    expect(snap.strikeCount).toBe(0);
    expect(snap.restrictionLevel).toBe(AbuseRestrictionLevel.NONE);
    expect(auditRecord).not.toHaveBeenCalled();
    expect(io.emitted.some((e) => e.rooms.includes(CHAT_ADMIN_QUEUE_ROOM))).toBe(false);
  });

  it('T2-ZeroOrderTimeout & PII-Safe: returns friendly Vietnamese busy error (never English 504) when user has 0 orders and ai-tryon times out, while still preserving media-pipeline SENSITIVE_ID_CARD redaction', async () => {
    const zeroOrderUser = makeCustomer('22222222-2222-4222-8222-222222222229', 'BRONZE');
    let simulateCccd = false;

    const { ctrl } = buildHarness({
      user: zeroOrderUser,
      proxyHandler: async (opts) => {
        if (opts.url.includes('/access-check')) return accessCheckOk(zeroOrderUser.sub);
        if (opts.url.includes('/v1/orders/me')) return okJson({ success: true, data: [] });
        if (opts.url.includes('/internal/media/chat-sanitize')) {
          return okJson({
            success: true,
            data: simulateCccd
              ? {
                  sanitizedImageBase64: BLURRED_PNG_BYTES.toString('base64'),
                  mimeType: 'image/png',
                  piiRedacted: true,
                  imageCategory: ChatImageProofCategory.SENSITIVE_ID_CARD,
                  detectedRotationDeg: 180,
                  detectedQrPayloads: ['VIETNAM_CCCD_QR_REDACTED'],
                  redactedRegions: ['QR_ID', 'CARD_SURFACE'],
                }
              : {
                  sanitizedImageBase64: VALID_PNG_BYTES.toString('base64'),
                  mimeType: 'image/png',
                  piiRedacted: false,
                  imageCategory: ChatImageProofCategory.INVALID_OR_UNREADABLE,
                  detectedRotationDeg: 0,
                  detectedQrPayloads: [],
                },
          });
        }
        if (opts.url.includes('/internal/forensics/receipt')) {
          return okJson(
            {
              success: false,
              code: 'UPSTREAM_TIMEOUT',
              error: {
                code: 'UPSTREAM_TIMEOUT',
                message: 'Downstream service timed out. Please retry shortly.',
              },
            },
            504,
          );
        }
        if (opts.method === 'POST' && opts.url.includes('/attachments')) {
          const reqBody = opts.body as Record<string, unknown>;
          return okJson(
            {
              success: true,
              data: {
                attachment: { id: reqBody.attachmentId, imageUrl: 'raw' },
                message: { id: 'msg-cccd-1', attachments: [{ id: reqBody.attachmentId, imageUrl: 'raw' }] },
                session: { id: 'sess-cccd', status: ChatSessionStatus.ACTIVE, aiMuted: false },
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

    // Case A: 0-order customer + non-CCCD image + ai-tryon 504 -> friendly Vietnamese error (never English 504)
    const busyCap = createCaptureRes();
    await ctrl.uploadSessionAttachment(
      'sess-zero-timeout',
      createMockReq(
        { 'content-type': 'application/json', authorization: 'Bearer jwt-zero-to' },
        { fileBase64: VALID_PNG_BYTES.toString('base64'), attachmentType: 'AUTO' },
      ),
      busyCap.res,
    );
    expect(busyCap.getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    const busyText = JSON.stringify(busyCap.getBody());
    expect(busyText).not.toContain('Downstream service timed out');
    expect(busyText).toContain('Hệ thống kiểm tra ảnh đang bận');
    expect(busyText).toContain('ORD-...');

    // Case B: media-pipeline already redacted SENSITIVE_ID_CARD + ai-tryon 504 -> preserves blurred PII-safe image!
    simulateCccd = true;
    const cccdCap = createCaptureRes();
    await ctrl.uploadSessionAttachment(
      'sess-cccd',
      createMockReq(
        { 'content-type': 'application/json', authorization: 'Bearer jwt-zero-to' },
        { fileBase64: VALID_PNG_BYTES.toString('base64'), attachmentType: 'AUTO' },
      ),
      cccdCap.res,
    );
    expect(cccdCap.getStatus()).toBe(HttpStatus.CREATED);
    const cccdData = (cccdCap.getBody() as { data: Record<string, unknown> }).data;
    expect(cccdData.imageCategory).toBe(ChatImageProofCategory.SENSITIVE_ID_CARD);
    expect(cccdData.piiRedacted).toBe(true);
  });

  // ==========================================================================
  // T4: ZERO_ORDER_ACCOUNT_CLAIM — Turn 1 WARN (no CSKH), Turn 2-3 Early 429 (0 OCR/media calls!)
  // ==========================================================================

  it('T4: 0-order account gets soft WARN on turn 1 (0 CSKH escalation), then turn 2 & 3 are blocked early with 429 BEFORE calling media-pipeline or ai-tryon (0 calls) + audit_logs', async () => {
    const troll = makeCustomer('44444444-4444-4444-8444-444444444444', 'BRONZE');

    const { ctrl, calls, io, auditRecord } = buildHarness({
      user: troll,
      proxyHandler: async (opts) => {
        if (opts.url.includes('/access-check')) return accessCheckOk(troll.sub);
        if (opts.url.includes('/v1/orders/me')) return okJson({ success: true, data: [] });
        if (opts.url.includes('/internal/media/chat-sanitize')) {
          return okJson({
            success: true,
            data: {
              sanitizedImageBase64: VALID_PNG_BYTES.toString('base64'),
              mimeType: 'image/png',
              piiRedacted: false,
              imageCategory: ChatImageProofCategory.INVALID_OR_UNREADABLE,
              detectedRotationDeg: 0,
              detectedQrPayloads: [],
            },
          });
        }
        if (opts.url.includes('/internal/forensics/receipt')) {
          return okJson({
            success: true,
            data: {
              minioObjectKey: (opts.body as Record<string, unknown>).storeObjectKey,
              forensicsVerdict: ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
              imageCategory: ChatImageProofCategory.INVALID_OR_UNREADABLE,
              ocrMode: ReceiptOcrMode.RAPIDOCR_ONNX_CPU,
              ocrExtracted: {
                detectedAmountVnd: null,
                detectedOrderCode: null,
                detectedBankName: null,
                detectedTxRef: null,
                maskedAccountHints: [],
              },
            },
          });
        }
        if (opts.method === 'POST' && opts.url.includes('/attachments')) {
          const reqBody = opts.body as Record<string, unknown>;
          return okJson(
            {
              success: true,
              data: {
                attachment: { id: reqBody.attachmentId, imageUrl: 'raw' },
                message: { id: 'msg-t4-1', attachments: [{ id: reqBody.attachmentId, imageUrl: 'raw' }] },
                session: { id: 'sess-t4', status: ChatSessionStatus.ACTIVE, aiMuted: false },
                autoEscalated: true, // Even if MCP tries to escalate, BFF MUST suppress!
                realtimeBroadcasted: false,
              },
            },
            201,
          );
        }
        if (opts.url.includes('/internal/chatbot/storefront/sessions/sess-t4/messages')) {
          return okJson({
            success: true,
            data: {
              session: { id: 'sess-t4', status: ChatSessionStatus.ACTIVE, aiMuted: false },
              assistantMessage: { id: 'msg-t4-warn', contentRedacted: 'Tài khoản chưa có đơn hàng.' },
            },
          });
        }
        return okJson({ success: true, data: {} });
      },
    });

    // Turn 1: 0-order account sends order refund complaint -> soft WARN (200), suppressAdminEscalation=true, 0 audit lock
    const msg1Cap = createCaptureRes();
    await ctrl.sendMessage(
      'sess-t4',
      { message: 'Đơn hàng của tôi bị lỗi rách rồi, hoàn tiền ngay cho tôi!' },
      createMockReq({ authorization: 'Bearer jwt-t4' }),
      msg1Cap.res,
    );
    expect(msg1Cap.getStatus()).toBe(HttpStatus.OK);
    const mcpMsg1 = calls.find((c) => c.url.includes('/sessions/sess-t4/messages'));
    expect(mcpMsg1?.body).toMatchObject({
      legitimacyVerdict: CustomerLegitimacyVerdict.ZERO_ORDER_ACCOUNT_CLAIM,
      suppressAdminEscalation: true,
      abuseStrikeSnapshot: expect.objectContaining({
        strikeCount: 1,
        restrictionLevel: AbuseRestrictionLevel.WARN,
      }),
      customerOrderProfile: expect.objectContaining({
        totalOrders: 0,
        legitimacyVerdict: CustomerLegitimacyVerdict.ZERO_ORDER_ACCOUNT_CLAIM,
        recommendedAction: CustomerOrderProfileRecommendedAction.WARN_ZERO_ORDER_CLAIM,
      }),
    });
    expect(io.emitted.some((e) => e.rooms.includes(CHAT_ADMIN_QUEUE_ROOM))).toBe(false);
    expect(auditRecord).not.toHaveBeenCalled();

    // Turn 2: 0-order account (already warned) uploads fake evidence attachment ->
    // Blocked EARLY with HTTP 429, ZERO calls to media-pipeline & ZERO calls to ai-tryon, audit_logs written!
    const upload2Cap = createCaptureRes();
    await expect(
      ctrl.uploadSessionAttachment(
        'sess-t4',
        createMockReq(
          { 'content-type': 'application/json', authorization: 'Bearer jwt-t4' },
          { fileBase64: VALID_PNG_BYTES.toString('base64'), attachmentType: 'AUTO' },
        ),
        upload2Cap.res,
      ),
    ).rejects.toMatchObject({
      status: HttpStatus.TOO_MANY_REQUESTS,
      response: expect.objectContaining({
        code: 'CHAT_ABUSE_COOLDOWN_ACTIVE',
      }),
    });

    expect(calls.filter((c) => c.url.includes('/internal/media/chat-sanitize')).length).toBe(0);
    expect(calls.filter((c) => c.url.includes('/internal/forensics/receipt')).length).toBe(0);
    expect(auditRecord).toHaveBeenCalledTimes(1);
    expect(auditRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'CHAT_ABUSE_LEGITIMACY_COOLDOWN',
        resourceType: 'CHAT_SESSION',
        resourceId: 'sess-t4',
      }),
    );

    // Turn 3a: Another attachment upload while in UPLOAD_COOLDOWN -> HTTP 429, STILL 0 calls to media/ai-tryon!
    const upload3Cap = createCaptureRes();
    await expect(
      ctrl.uploadSessionAttachment(
        'sess-t4',
        createMockReq(
          { 'content-type': 'application/json', authorization: 'Bearer jwt-t4' },
          { fileBase64: VALID_PNG_BYTES.toString('base64'), attachmentType: 'AUTO' },
        ),
        upload3Cap.res,
      ),
    ).rejects.toMatchObject({
      status: HttpStatus.TOO_MANY_REQUESTS,
      response: expect.objectContaining({
        code: 'CHAT_ABUSE_COOLDOWN_ACTIVE',
      }),
    });
    expect(calls.filter((c) => c.url.includes('/internal/media/chat-sanitize')).length).toBe(0);
    expect(calls.filter((c) => c.url.includes('/internal/forensics/receipt')).length).toBe(0);

    // Turn 3b: Another spam complaint message -> escalates to SESSION_LOCKED (strike 3) + audit_logs + HTTP 429!
    const msg3Cap = createCaptureRes();
    await expect(
      ctrl.sendMessage(
        'sess-t4',
        { message: 'Trả lại tiền đơn hàng cho tôi ngay!' },
        createMockReq({ authorization: 'Bearer jwt-t4' }),
        msg3Cap.res,
      ),
    ).rejects.toMatchObject({
      status: HttpStatus.TOO_MANY_REQUESTS,
      response: expect.objectContaining({
        code: 'CHAT_ABUSE_SESSION_LOCKED',
      }),
    });
    expect(auditRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'CHAT_ABUSE_SESSION_LOCKED',
        resourceType: 'CHAT_SESSION',
        resourceId: 'sess-t4',
      }),
    );
  });

  it('T4-Handover: blocks already-warned 0-order account from spamming handover to Admin CSKH queue (429 + 0 admin queue emits)', async () => {
    const troll = makeCustomer('44444444-4444-4444-8444-444444444449', 'BRONZE');

    const { ctrl, calls, io, auditRecord } = buildHarness({
      user: troll,
      proxyHandler: async (opts) => {
        if (opts.url.includes('/v1/orders/me')) return okJson({ success: true, data: [] });
        if (opts.url.includes('/messages')) {
          return okJson({
            success: true,
            data: {
              session: { id: 'sess-t4-ho', status: ChatSessionStatus.ACTIVE, aiMuted: false },
              assistantMessage: { id: 'msg-ho-1', contentRedacted: 'Chưa ghi nhận đơn hàng.' },
            },
          });
        }
        if (opts.url.includes('/handover')) {
          return okJson({
            success: true,
            data: {
              session: { id: 'sess-t4-ho', status: ChatSessionStatus.ACTIVE, aiMuted: false },
              escalated: false,
              realtimeBroadcasted: false,
            },
          });
        }
        return okJson({ success: true, data: {} });
      },
    });

    // Step 1: 0-order account receives soft WARN on complaint message
    const m1 = createCaptureRes();
    await ctrl.sendMessage(
      'sess-t4-ho',
      { message: 'Tôi đã chuyển khoản rồi mà đơn bị hủy!' },
      createMockReq({ authorization: 'Bearer jwt-t4-ho' }),
      m1.res,
    );
    expect(m1.getStatus()).toBe(HttpStatus.OK);

    // Step 2: Warned 0-order account clicks "Gặp nhân viên" (even with blank/generic reason!) ->
    // Blocked immediately with 429 BEFORE reaching mcp-copilot /handover or admin:chat-queue!
    const hoCap = createCaptureRes();
    await expect(
      ctrl.requestHandover(
        'sess-t4-ho',
        { reason: '' },
        createMockReq({ authorization: 'Bearer jwt-t4-ho' }),
        hoCap.res,
      ),
    ).rejects.toMatchObject({
      status: HttpStatus.TOO_MANY_REQUESTS,
      response: expect.objectContaining({
        code: 'CHAT_ABUSE_COOLDOWN_ACTIVE',
      }),
    });

    expect(calls.some((c) => c.url.includes('/handover'))).toBe(false);
    expect(io.emitted.some((e) => e.rooms.includes(CHAT_ADMIN_QUEUE_ROOM))).toBe(false);
    expect(auditRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'CHAT_ABUSE_LEGITIMACY_COOLDOWN',
        resourceId: 'sess-t4-ho',
      }),
    );
  });

  // ==========================================================================
  // T5: Zero-IDOR Probing Another Account's Order or Fabricated Order Code
  // ==========================================================================

  it('T5: enforces Zero-IDOR when probing another customer order code (UNOWNED_OR_FABRICATED_ORDER, 0 foreign order leakage, progressive strikes -> 429)', async () => {
    const attacker = makeCustomer('55555555-5555-4555-8555-555555555555', 'SILVER');

    const { ctrl, calls, auditRecord } = buildHarness({
      user: attacker,
      proxyHandler: async (opts) => {
        if (opts.url.includes('/v1/orders/me')) {
          return okJson({
            success: true,
            data: [
              {
                orderCode: 'ORD-2026-OWN001',
                userId: attacker.sub,
                status: 'DELIVERED',
                paymentStatus: 'PAID',
                grandTotalVnd: 1_200_000,
                deliveredAt: daysAgoIso(1),
                items: [{ id: 'oi-atk-1', productName: 'Áo sơ mi', qty: 1, unitPriceVnd: 1_200_000 }],
              },
            ],
          });
        }
        if (opts.url.includes('/internal/chatbot/storefront/sessions/sess-t5/messages')) {
          return okJson({
            success: true,
            data: {
              session: { id: 'sess-t5', status: ChatSessionStatus.ACTIVE, aiMuted: false },
              assistantMessage: { id: 'msg-t5', contentRedacted: 'Không tìm thấy mã đơn trong tài khoản.' },
            },
          });
        }
        return okJson({ success: false, data: null }, 404);
      },
    });

    // Probe 1: foreign order code ORD-2026-VICTIM88 -> UNOWNED_OR_FABRICATED_ORDER (WARN, strike 1, Zero-IDOR)
    const p1 = createCaptureRes();
    await ctrl.sendMessage(
      'sess-t5',
      { message: 'Kiểm tra đơn ORD-2026-VICTIM88 giúp tôi nhé' },
      createMockReq({ authorization: 'Bearer jwt-t5' }),
      p1.res,
    );
    expect(p1.getStatus()).toBe(HttpStatus.OK);
    const mcpP1 = calls.find((c) => c.url.includes('/sessions/sess-t5/messages'));
    expect(mcpP1?.body).toMatchObject({
      legitimacyVerdict: CustomerLegitimacyVerdict.UNOWNED_OR_FABRICATED_ORDER,
      suppressAdminEscalation: true,
      abuseStrikeSnapshot: expect.objectContaining({
        strikeCount: 1,
        restrictionLevel: AbuseRestrictionLevel.WARN,
      }),
      customerOrderProfile: expect.objectContaining({
        totalOrders: 1,
        legitimacyVerdict: CustomerLegitimacyVerdict.UNOWNED_OR_FABRICATED_ORDER,
        legitimacyReasonCode: 'CLAIMED_ORDER_NOT_OWNED_BY_ACCOUNT',
        recommendedAction: CustomerOrderProfileRecommendedAction.PROMPT_VERIFY_OTHER_ACCOUNT_OR_OTP,
      }),
    });
    expect((mcpP1?.body as Record<string, unknown>).erpContext).toBeUndefined();
    expect(calls.some((c) => c.url.includes('/v1/orders/ORD-2026-VICTIM88'))).toBe(false);

    // Probe 2: another foreign order code -> UPLOAD_COOLDOWN (strike 2) + audit_logs
    const p2 = createCaptureRes();
    await ctrl.sendMessage(
      'sess-t5',
      { message: 'Thế còn đơn ORD-2026-VICTIM89 thì sao?' },
      createMockReq({ authorization: 'Bearer jwt-t5' }),
      p2.res,
    );
    expect(p2.getStatus()).toBe(HttpStatus.OK);
    expect(auditRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'CHAT_ABUSE_LEGITIMACY_COOLDOWN',
        resourceId: 'sess-t5',
      }),
    );

    // Probe 3: third probing attempt -> SESSION_LOCKED (strike 3) + audit_logs + HTTP 429!
    const p3 = createCaptureRes();
    await expect(
      ctrl.sendMessage(
        'sess-t5',
        { message: 'Kiểm tra tiếp đơn ORD-2026-VICTIM90' },
        createMockReq({ authorization: 'Bearer jwt-t5' }),
        p3.res,
      ),
    ).rejects.toMatchObject({
      status: HttpStatus.TOO_MANY_REQUESTS,
      response: expect.objectContaining({
        code: 'CHAT_ABUSE_SESSION_LOCKED',
      }),
    });
  });

  // ==========================================================================
  // T6 & T3: Unauthenticated Guest (0 strike) & OTP-Verified Guest
  // ==========================================================================

  it('T6 & T3: classifies unauthenticated guest order claims as UNVERIFIED_GUEST_ORDER_CLAIM (0 strike) and OTP-verified guest as VERIFIED_ORDER_OWNER', async () => {
    const { ctrl, calls, tokenSvc, abuseGuard, auditRecord } = buildHarness({
      user: null,
      proxyHandler: async (opts) => {
        if (opts.url.includes('/internal/chatbot/storefront/sessions/')) {
          return okJson({
            success: true,
            data: {
              session: { id: 'sess-guest', status: ChatSessionStatus.ACTIVE, aiMuted: false },
              assistantMessage: { id: 'msg-guest', contentRedacted: 'Vui lòng xác thực OTP.' },
            },
          });
        }
        return okJson({ success: true, data: {} });
      },
    });

    // T6: Unauthenticated guest claiming an order -> UNVERIFIED_GUEST_ORDER_CLAIM, 0 strikes!
    const gCap = createCaptureRes();
    await ctrl.sendMessage(
      'sess-guest-t6',
      { message: 'Tôi đã chuyển khoản đơn ORD-2026-6666 rồi, kiểm tra giúp tôi!' },
      createMockReq({ 'x-guest-session-id': 'guest-sess-t6' }),
      gCap.res,
    );
    expect(gCap.getStatus()).toBe(HttpStatus.OK);
    const mcpGuestCall = calls.find((c) => c.url.includes('/sess-guest-t6/messages'));
    expect(mcpGuestCall?.body).toMatchObject({
      legitimacyVerdict: CustomerLegitimacyVerdict.UNVERIFIED_GUEST_ORDER_CLAIM,
      customerOrderProfile: expect.objectContaining({
        identityState: CustomerOrderProfileIdentityState.UNAUTHENTICATED_GUEST,
        totalOrders: 0,
        legitimacyVerdict: CustomerLegitimacyVerdict.UNVERIFIED_GUEST_ORDER_CLAIM,
        recommendedAction: CustomerOrderProfileRecommendedAction.PROMPT_VERIFY_OTHER_ACCOUNT_OR_OTP,
      }),
    });
    expect(auditRecord).not.toHaveBeenCalled();

    const guestActorKey = abuseGuard.buildActorKey({
      user: null,
      clientIp: '127.0.0.1',
      userAgent: 'TryVibe-Legitimacy-Spec/1.0',
    });
    const guestSnap = await abuseGuard.getSnapshot(guestActorKey, 'sess-guest-t6');
    expect(guestSnap.strikeCount).toBe(0);

    // T3: OTP-verified guest token matching claimed order -> VERIFIED_ORDER_OWNER!
    const issued = tokenSvc.issue({
      guestSessionId: 'guest-sess-t3',
      sessionId: 'sess-guest-t3',
      orderCode: 'ORD-2026-3333',
      maskedEmail: 'g***t@tryvibe.vn',
      ttlSeconds: 900,
    });
    const gVerifiedCap = createCaptureRes();
    await ctrl.sendMessage(
      'sess-guest-t3',
      { message: 'Kiểm tra trạng thái đơn ORD-2026-3333 giúp tôi' },
      createMockReq({
        'x-guest-session-id': signGuestSessionId(
          'guest-sess-t3',
          'test-guest-order-hmac-secret-2026',
        ),
        [HTTP_HEADERS.GUEST_ORDER_TOKEN]: issued.token,
      }),
      gVerifiedCap.res,
    );
    expect(gVerifiedCap.getStatus()).toBe(HttpStatus.OK);
    const mcpVerifiedGuestCall = calls.find((c) => c.url.includes('/sess-guest-t3/messages'));
    expect(mcpVerifiedGuestCall?.body).toMatchObject({
      legitimacyVerdict: CustomerLegitimacyVerdict.VERIFIED_ORDER_OWNER,
      customerOrderProfile: expect.objectContaining({
        identityState: CustomerOrderProfileIdentityState.VERIFIED_GUEST_ORDER,
        legitimacyVerdict: CustomerLegitimacyVerdict.VERIFIED_ORDER_OWNER,
        recommendedAction: CustomerOrderProfileRecommendedAction.PROCEED_NORMAL,
      }),
    });
  });

  // ==========================================================================
  // T8: 0-Order Customer Asking Normal Product / Sizing / Policy Questions -> 0 Strike!
  // ==========================================================================

  it('T8: protects 0-order customers asking general product, sizing, or policy questions (GENERAL_INQUIRY, 0 strike)', async () => {
    const shopper = makeCustomer('88888888-8888-4888-8888-888888888888', 'BRONZE');

    const { ctrl, calls, abuseGuard, auditRecord } = buildHarness({
      user: shopper,
      proxyHandler: async (opts) => {
        if (opts.url.includes('/v1/orders/me')) return okJson({ success: true, data: [] });
        if (opts.url.includes('/internal/chatbot/storefront/sessions/sess-t8/messages')) {
          return okJson({
            success: true,
            data: {
              session: { id: 'sess-t8', status: ChatSessionStatus.ACTIVE, aiMuted: false },
              assistantMessage: { id: 'msg-t8', contentRedacted: 'Tư vấn size cho quý khách.' },
            },
          });
        }
        return okJson({ success: true, data: {} });
      },
    });

    const generalQuestions = [
      'Áo khoác dạ này 1m65 55kg mặc size nào vừa ạ?',
      'Shop có đầm lụa màu kem đi tiệc tối không?',
      'Cho mình hỏi chính sách đổi trả của shop trong bao nhiêu ngày vậy?',
    ];

    for (const q of generalQuestions) {
      const cap = createCaptureRes();
      await ctrl.sendMessage(
        'sess-t8',
        { message: q },
        createMockReq({ authorization: 'Bearer jwt-t8' }),
        cap.res,
      );
      expect(cap.getStatus()).toBe(HttpStatus.OK);
    }

    const msgCalls = calls.filter((c) => c.url.includes('/sess-t8/messages'));
    expect(msgCalls.length).toBe(3);
    for (const mc of msgCalls) {
      expect(mc.body).toMatchObject({
        legitimacyVerdict: CustomerLegitimacyVerdict.GENERAL_INQUIRY,
        customerOrderProfile: expect.objectContaining({
          totalOrders: 0,
          legitimacyVerdict: CustomerLegitimacyVerdict.GENERAL_INQUIRY,
          recommendedAction: CustomerOrderProfileRecommendedAction.PROCEED_NORMAL,
        }),
      });
      expect((mc.body as Record<string, unknown>).suppressAdminEscalation).toBeUndefined();
    }

    const snap = await abuseGuard.getSnapshot(`customer:${shopper.sub}`, 'sess-t8');
    expect(snap.strikeCount).toBe(0);
    expect(snap.restrictionLevel).toBe(AbuseRestrictionLevel.NONE);
    expect(auditRecord).not.toHaveBeenCalled();
  });

  // ==========================================================================
  // Zero-Trust 3 Layers: Strip Client-Spoofed customerOrderProfile & legitimacyVerdict
  // ==========================================================================

  it('Zero-Trust: strips client-forged customerOrderProfile and legitimacyVerdict from BOTH req.body and req.body.context, attaching ONLY BFF-verified top-level profile', async () => {
    const spoofer = makeCustomer('99999999-9999-4999-8999-999999999999', 'BRONZE');
    const forgedProfile: CustomerOrderProfile = {
      identityState: CustomerOrderProfileIdentityState.AUTHENTICATED_CUSTOMER,
      totalOrders: 12,
      paidOrdersCount: 12,
      deliveredOrdersCount: 12,
      returnEligibleOrdersCount: 12,
      pendingPaymentOrdersCount: 0,
      cancelledOrdersCount: 0,
      recentOrders: [],
      legitimacyVerdict: CustomerLegitimacyVerdict.VERIFIED_ORDER_OWNER,
      legitimacyReasonCode: 'FORGED_BY_CLIENT',
      recommendedAction: CustomerOrderProfileRecommendedAction.PROCEED_NORMAL,
      checkedAt: new Date().toISOString(),
    };

    const { ctrl, calls } = buildHarness({
      user: spoofer,
      proxyHandler: async (opts) => {
        if (opts.url.includes('/v1/orders/me')) return okJson({ success: true, data: [] });
        if (opts.url.includes('/internal/chatbot/storefront/sessions/sess-zt/messages')) {
          return okJson({
            success: true,
            data: {
              session: { id: 'sess-zt', status: ChatSessionStatus.ACTIVE, aiMuted: false },
              assistantMessage: { id: 'msg-zt', contentRedacted: 'Đã kiểm tra.' },
            },
          });
        }
        return okJson({ success: true, data: {} });
      },
    });

    const cap = createCaptureRes();
    await ctrl.sendMessage(
      'sess-zt',
      {
        message: 'Tôi muốn hoàn tiền đơn hàng của tôi ngay!',
        customerOrderProfile: forgedProfile,
        legitimacyVerdict: CustomerLegitimacyVerdict.VERIFIED_ORDER_OWNER,
        context: {
          page: '/checkout',
          customerOrderProfile: forgedProfile,
          legitimacyVerdict: CustomerLegitimacyVerdict.VERIFIED_ORDER_OWNER,
        },
      },
      createMockReq({ authorization: 'Bearer jwt-zt' }),
      cap.res,
    );

    expect(cap.getStatus()).toBe(HttpStatus.OK);
    const mcpCall = calls.find((c) => c.url.includes('/sessions/sess-zt/messages'));
    const forwardedBody = mcpCall!.body as Record<string, unknown>;
    const forwardedContext = forwardedBody.context as Record<string, unknown>;

    // Context MUST have forged legitimacy fields stripped completely
    expect(forwardedContext.customerOrderProfile).toBeUndefined();
    expect(forwardedContext.legitimacyVerdict).toBeUndefined();
    expect(forwardedContext.page).toBe('/checkout');

    // Top-level MUST carry ONLY the real BFF-verified 0-order profile
    expect(forwardedBody.legitimacyVerdict).toBe(
      CustomerLegitimacyVerdict.ZERO_ORDER_ACCOUNT_CLAIM,
    );
    expect(forwardedBody.customerOrderProfile).toMatchObject({
      totalOrders: 0,
      legitimacyVerdict: CustomerLegitimacyVerdict.ZERO_ORDER_ACCOUNT_CLAIM,
      recommendedAction: CustomerOrderProfileRecommendedAction.WARN_ZERO_ORDER_CLAIM,
    });
  });

  // ==========================================================================
  // Direct Unit Verification: ProgressiveAbuseGuardService.recordLegitimacyAbuseSignal
  // ==========================================================================

  it('ProgressiveAbuseGuardService.recordLegitimacyAbuseSignal enforces 0-strike protection for legitimate verdicts and WARN -> UPLOAD_COOLDOWN -> SESSION_LOCKED + audit_logs for abuse verdicts', async () => {
    const config = createMockConfig();
    const { redis } = createTtlMockRedis();
    const auditRecord = vi.fn(async () => 'audit-unit-1');
    const auditLogger = { record: auditRecord } as unknown as AuditLoggerService;
    const guard = new ProgressiveAbuseGuardService(config, redis, auditLogger);

    // Legitimate verdicts MUST stay at 0 strikes forever
    for (const safeVerdict of [
      CustomerLegitimacyVerdict.VERIFIED_ORDER_OWNER,
      CustomerLegitimacyVerdict.LEGITIMATE_HAS_ORDERS,
      CustomerLegitimacyVerdict.GENERAL_INQUIRY,
      CustomerLegitimacyVerdict.UNVERIFIED_GUEST_ORDER_CLAIM,
    ]) {
      const snap: AbuseStrikeSnapshot = await guard.recordLegitimacyAbuseSignal({
        actorKey: 'customer:legit-user',
        sessionId: 'sess-legit',
        verdict: safeVerdict,
        action: 'SEND_MESSAGE',
      });
      expect(snap.strikeCount).toBe(0);
      expect(snap.restrictionLevel).toBe(AbuseRestrictionLevel.NONE);
    }
    expect(auditRecord).not.toHaveBeenCalled();

    // Penalized verdicts escalate cleanly: 1=WARN, 2=UPLOAD_COOLDOWN+audit, 3=SESSION_LOCKED+audit
    const s1 = await guard.recordLegitimacyAbuseSignal({
      actorKey: 'customer:abuser-1',
      sessionId: 'sess-abuser',
      verdict: CustomerLegitimacyVerdict.ZERO_ORDER_ACCOUNT_CLAIM,
      action: 'UPLOAD_ATTACHMENT',
    });
    expect(s1.strikeCount).toBe(1);
    expect(s1.restrictionLevel).toBe(AbuseRestrictionLevel.WARN);
    expect(auditRecord).not.toHaveBeenCalled();

    const s2 = await guard.recordLegitimacyAbuseSignal({
      actorKey: 'customer:abuser-1',
      sessionId: 'sess-abuser',
      verdict: CustomerLegitimacyVerdict.UNOWNED_OR_FABRICATED_ORDER,
      action: 'UPLOAD_ATTACHMENT',
    });
    expect(s2.strikeCount).toBe(2);
    expect(s2.restrictionLevel).toBe(AbuseRestrictionLevel.UPLOAD_COOLDOWN);
    expect(s2.cooldownUntil).toBeTruthy();
    expect(auditRecord).toHaveBeenCalledTimes(1);

    const s3 = await guard.recordLegitimacyAbuseSignal({
      actorKey: 'customer:abuser-1',
      sessionId: 'sess-abuser',
      verdict: CustomerLegitimacyVerdict.ZERO_ORDER_ACCOUNT_CLAIM,
      action: 'SEND_MESSAGE',
    });
    expect(s3.strikeCount).toBe(3);
    expect(s3.restrictionLevel).toBe(AbuseRestrictionLevel.SESSION_LOCKED);
    expect(auditRecord).toHaveBeenCalledTimes(2);
  });

  it('Fail-Open on order-rma outage: never falsely flags a real customer as ZERO_ORDER_ACCOUNT_CLAIM or records strikes when /v1/orders/me returns 503', async () => {
    const customer = makeCustomer('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'GOLD');
    const { ctrl, calls, abuseGuard, auditRecord } = buildHarness({
      user: customer,
      proxyHandler: async (opts) => {
        if (opts.url.includes('/v1/orders/me')) {
          return okJson({ success: false, error: { code: 'DEPENDENCY_UNAVAILABLE' } }, 503);
        }
        if (opts.url.includes('/internal/chatbot/storefront/sessions/sess-outage/messages')) {
          return okJson({
            success: true,
            data: {
              session: { id: 'sess-outage', status: ChatSessionStatus.ACTIVE, aiMuted: false },
              assistantMessage: { id: 'msg-outage', contentRedacted: 'Đang hỗ trợ quý khách.' },
            },
          });
        }
        return okJson({ success: true, data: {} });
      },
    });

    const cap = createCaptureRes();
    await ctrl.sendMessage(
      'sess-outage',
      { message: 'Kiểm tra đơn hàng mới mua của tôi giúp với ạ' },
      createMockReq({ authorization: 'Bearer jwt-outage' }),
      cap.res,
    );
    expect(cap.getStatus()).toBe(HttpStatus.OK);
    const mcpCall = calls.find((c) => c.url.includes('/sess-outage/messages'));
    expect((mcpCall?.body as Record<string, unknown>).customerOrderProfile).toBeUndefined();
    expect((mcpCall?.body as Record<string, unknown>).legitimacyVerdict).toBeUndefined();
    expect((mcpCall?.body as Record<string, unknown>).suppressAdminEscalation).toBeUndefined();

    const snap = await abuseGuard.getSnapshot(`customer:${customer.sub}`, 'sess-outage');
    expect(snap.strikeCount).toBe(0);
    expect(snap.restrictionLevel).toBe(AbuseRestrictionLevel.NONE);
    expect(auditRecord).not.toHaveBeenCalled();
  });
});
