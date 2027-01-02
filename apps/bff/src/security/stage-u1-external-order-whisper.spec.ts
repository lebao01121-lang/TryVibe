import 'reflect-metadata';
import { HttpException, HttpStatus, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ChatChannel,
  ChatMessageVisibility,
  ChatProofViewLevel,
  ChatSenderType,
  ChatSessionStatus,
  CustomerLegitimacyVerdict,
  ExternalMarketplacePlatform,
  getChatSessionRoom,
  OmnichannelPlatform,
  OrderStatus,
  PaymentMethod,
  Role,
  ROLE_PERMISSIONS,
  ShippingMethod,
  WhisperPolicyCheckStatus,
  WhisperReturnEligibilityHint,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { Response } from 'express';
import type { Server } from 'socket.io';
import {
  AdminStage9aChatbotController,
  extractWhisperExternalOrderReferences,
} from '../admin/admin-stage9a-chatbot.controller';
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
import type { AuditLoggerService } from './audit-logger.service';
import type { AuthenticatedRequest } from './auth-types';
import { AdminPortalGuard } from './guards';
import type { JwtVerifierService } from './jwt-verifier.service';

const FORBIDDEN_LAYER5_COST_KEY_RE =
  /wac|cogs|weighted_?avg_?cost|landed_?cost|gross_?margin|margin_?pct|margin_?vnd|cost_?price|unit_?cost|gateway_?fee|net_?settled|profit_?vnd|seeding_?cogs|packaging_?cost|gianhap|gia_nhap/i;

function findMatchingKeys(value: unknown, pattern: RegExp, path = ''): string[] {
  if (value === null || value === undefined || typeof value !== 'object') {
    return [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, idx) => findMatchingKeys(item, pattern, `${path}[${idx}]`));
  }
  const hits: string[] = [];
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const nextPath = path ? `${path}.${key}` : key;
    if (pattern.test(key)) {
      hits.push(nextPath);
    }
    hits.push(...findMatchingKeys(entry, pattern, nextPath));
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

function makeUser(role: Role, overrides: Partial<JwtAccessPayload> = {}): JwtAccessPayload {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: `user-${role.toLowerCase()}`,
    email: `${role.toLowerCase()}@tryvibe.vn`,
    roles: [role],
    permissions: [...(ROLE_PERMISSIONS[role] ?? [])],
    supplierId: null,
    loyaltyTier: 'GOLD',
    mfaVerified: role !== Role.CUSTOMER,
    permissionVersion: 1,
    jti: `jti-${role}`,
    iat: now - 10,
    exp: now + 900,
    ...overrides,
  };
}

function createCaptureRes() {
  let statusCode = 200;
  let capturedBody: unknown = undefined;
  const headers: Record<string, string> = {};

  const res = {
    setHeader: vi.fn((key: string, val: unknown) => {
      headers[key.toLowerCase()] = String(val);
    }),
    status: vi.fn((code: number) => {
      statusCode = code;
      return res;
    }),
    type: vi.fn((ct: string) => {
      headers['content-type'] = ct;
      return res;
    }),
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
    headers: { 'user-agent': 'TryVibe-StageU1-Whisper-Spec/1.0', ...headers },
    body,
    ip,
    socket: { remoteAddress: ip },
  } as unknown as AuthenticatedRequest;
}

function createStatefulRedis(): BffRedisService {
  const entries = new Map<string, string>();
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
      }
      return deleted;
    }),
    incrWithTtlSafe: vi.fn(async () => ({ count: 1, ttlSeconds: 60 })),
    incrByWithTtlSafe: vi.fn(async () => 1),
    setNxWithTtlSafe: vi.fn(async (key: string, value: string) => {
      if (entries.has(key)) return false;
      entries.set(key, value);
      return true;
    }),
    getTtlSecondsSafe: vi.fn(async () => -2),
    pushReplayEventSafe: vi.fn(async () => false),
    getReplayEventsSafe: vi.fn(async () => null),
    delByPatternSafe: vi.fn(async () => 0),
    ping: vi.fn(async () => true),
    isConnected: vi.fn(() => true),
  } as unknown as BffRedisService;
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
        if (upstream.contentType) {
          res.type(upstream.contentType);
        }
        const finalBody = transform ? transform(upstream.body) : upstream.body;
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

function createAuditSpy() {
  const records: Array<Record<string, unknown>> = [];
  const audit = {
    record: vi.fn(async (entry: Record<string, unknown>) => {
      records.push(entry);
      return `audit-${records.length}`;
    }),
  } as unknown as AuditLoggerService;
  return { audit, records };
}

function createTestGateways(config: BffConfig, proxy: HttpProxyService, redis: BffRedisService) {
  const jwtVerifier = {
    verifyAccessToken: vi.fn(async () => {
      throw new Error('Invalid token');
    }),
    verifyRequestOptional: vi.fn(async () => null),
    verifyRequest: vi.fn(async () => {
      throw new HttpException('Unauthorized', HttpStatus.UNAUTHORIZED);
    }),
  } as unknown as JwtVerifierService;

  const realtimeIo = createMockIoServer();
  const rootIo = createMockIoServer();
  const realtimeGateway = new RealtimeGateway(config, jwtVerifier, proxy, redis);
  const rootRealtimeGateway = new RootRealtimeGateway(config, jwtVerifier, proxy, redis);
  realtimeGateway.server = realtimeIo.server;
  rootRealtimeGateway.server = rootIo.server;

  return { realtimeGateway, rootRealtimeGateway, realtimeIo, rootIo };
}

function createGuardContext(
  user: JwtAccessPayload | undefined,
  handler: object,
  controllerClass: new (...args: never[]) => unknown,
): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => ({
        headers: { 'x-csrf-check': '1', origin: 'http://localhost:3001' },
        method: 'POST',
        user,
        originalUrl: '/api/v1/admin/orders/mirror-external',
      }),
      getResponse: () => ({}),
      getNext: () => undefined,
    }),
    getHandler: () => handler,
    getClass: () => controllerClass,
  } as unknown as ExecutionContext;
}

describe('STAGE-U1 (CHK-03 & BN-05) — BFF External Marketplace Order Mirror, Cross-Channel Mentionable Orders & @TryVibe AI Whisper', () => {
  afterEach(() => {
    clearChatReplayMemoryForTests();
    vi.restoreAllMocks();
  });

  it('POST /api/v1/admin/orders/mirror-external: allows SUPER_ADMIN & ORDER_STAFF, enforces RBAC 403 for non-order roles, audits, and strips Layer-5 cost fields', async () => {
    const config = createMockConfig();
    const redis = createStatefulRedis();
    const { audit, records: auditRecords } = createAuditSpy();
    const orderStaff = makeUser(Role.ORDER_STAFF, { sub: 'staff-cskh-u1' });
    const warehouseMgr = makeUser(Role.WAREHOUSE_MANAGER);
    const catalogOp = makeUser(Role.CATALOG_AI_OPERATOR);
    const customer = makeUser(Role.CUSTOMER);

    const { proxy, calls } = createStubProxy(async (opts) => {
      if (opts.url.endsWith('/internal/orders/mirror-external')) {
        return okJson({
          success: true,
          data: {
            orderId: 'ord-shp-0001',
            orderCode: 'SHP-261222SHP8899',
            orderChannel: ExternalMarketplacePlatform.SHOPEE_SHOP,
            externalOrderSn: '261222SHP8899',
            status: OrderStatus.DELIVERED,
            grandTotalVnd: 1_230_000,
            paidAt: '2026-12-21T08:00:00.000Z',
            deliveredAt: '2026-12-21T10:00:00.000Z',
            itemCount: 1,
            mirroredAt: '2026-12-22T10:00:00.000Z',
            wasCreated: true,
            // Simulated upstream Layer-5 cost fields that MUST be redacted for ORDER_STAFF!
            cost_price_vnd: 510_000,
            weighted_avg_cost_vnd: 495_000,
            cogs_total_vnd: 495_000,
          },
        });
      }
      return okJson({ success: true, data: {} });
    });

    const { realtimeGateway, rootRealtimeGateway } = createTestGateways(config, proxy, redis);
    const controller = new AdminStage9aChatbotController(
      config,
      proxy,
      redis,
      audit,
      realtimeGateway,
      rootRealtimeGateway,
    );

    const mirrorPayload = {
      orderChannel: 'shopee',
      externalOrderSn: '261222SHP8899',
      status: OrderStatus.DELIVERED,
      paymentMethod: PaymentMethod.COD,
      shippingMethod: ShippingMethod.GHN,
      subtotalVnd: 1_290_000,
      shippingFeeVnd: 30_000,
      voucherDiscountVnd: 90_000,
      grandTotalVnd: 1_230_000,
      deliveredAt: '2026-12-21T10:00:00.000Z',
      items: [
        {
          skuCode: 'TV-SLK-DRESS-CRM-M',
          productName: 'Đầm Lụa Satin Cổ Đổ Kem Ngọc Trai',
          colorName: 'Kem Ngọc Trai',
          sizeCode: 'M',
          unitPriceVnd: 1_290_000,
          allocatedDiscountVnd: 90_000,
          netRefundableUnitVnd: 1_200_000,
          qty: 1,
        },
      ],
    };

    const capStaff = createCaptureRes();
    await controller.mirrorExternalMarketplaceOrder(
      mirrorPayload,
      createMockReq(),
      capStaff.res,
      orderStaff,
    );

    expect(capStaff.getStatus()).toBe(HttpStatus.OK);
    expect(calls[0]?.url).toBe('http://127.0.0.1:4006/internal/orders/mirror-external');
    expect((calls[0]?.body as Record<string, unknown>)?.orderChannel).toBe('SHOPEE_SHOP');

    const staffResBody = capStaff.getBody() as { data: Record<string, unknown> };
    expect(staffResBody.data).toMatchObject({
      orderCode: 'SHP-261222SHP8899',
      orderChannel: 'SHOPEE_SHOP',
      externalOrderSn: '261222SHP8899',
      wasCreated: true,
    });
    expect(findMatchingKeys(staffResBody, FORBIDDEN_LAYER5_COST_KEY_RE)).toEqual([]);
    expect(auditRecords.some((r) => r.action === 'ADMIN_MIRROR_EXTERNAL_ORDER')).toBe(true);

    // Validation error on WEB_STOREFRONT channel
    const capInvalid = createCaptureRes();
    await controller.mirrorExternalMarketplaceOrder(
      { ...mirrorPayload, orderChannel: 'WEB_STOREFRONT' },
      createMockReq(),
      capInvalid.res,
      orderStaff,
    );
    expect(capInvalid.getStatus()).toBe(HttpStatus.BAD_REQUEST);

    // Non-order roles blocked with 403 FORBIDDEN (both Guard and Controller defense-in-depth)
    const adminGuard = new AdminPortalGuard(new Reflector(), config);
    for (const forbiddenUser of [warehouseMgr, catalogOp, customer]) {
      expect(() =>
        adminGuard.canActivate(
          createGuardContext(
            forbiddenUser,
            AdminStage9aChatbotController.prototype.mirrorExternalMarketplaceOrder,
            AdminStage9aChatbotController,
          ),
        ),
      ).toThrowError(HttpException);

      await expect(
        controller.mirrorExternalMarketplaceOrder(
          mirrorPayload,
          createMockReq(),
          createCaptureRes().res,
          forbiddenUser,
        ),
      ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });
    }
  });

  it('mentionable-orders & @TryVibe AI Whisper: resolves mirrored SHOPEE_SHOP & TIKTOK_SHOP orders via session.externalOrderSn and prompt externalOrderSn when session.userId is null, with 0% Layer-5 cost leak to ORDER_STAFF', async () => {
    const config = createMockConfig();
    const redis = createStatefulRedis();
    const { audit } = createAuditSpy();
    const orderStaff = makeUser(Role.ORDER_STAFF, {
      sub: 'staff-cskh-omni-01',
      email: 'cskh.omni@tryvibe.vn',
    });
    const superAdmin = makeUser(Role.SUPER_ADMIN, {
      sub: 'admin-super-omni-01',
      email: 'ceo@tryvibe.vn',
    });

    const nowMs = Date.now();
    const daysAgoIso = (days: number) => new Date(nowMs - days * 86_400_000).toISOString();

    const mirroredShopeeOrder = {
      id: 'ord-uuid-shp-8899',
      orderCode: 'SHP-261222SHP8899',
      orderChannel: 'SHOPEE_SHOP',
      externalOrderSn: '261222SHP8899',
      userId: null,
      status: 'DELIVERED',
      paymentMethod: 'COD',
      createdAt: daysAgoIso(4),
      paidAt: daysAgoIso(2),
      deliveredAt: daysAgoIso(2),
      grandTotalVnd: 1_230_000,
      customerPhone: '0909123456',
      shippingAddress: {
        recipientName: 'Nguyễn Minh Châu',
        phone: '0909123456',
        streetLine: '42 Đồng Khởi',
        wardName: 'Phường Bến Nghé',
        districtName: 'Quận 1',
        provinceName: 'TP. Hồ Chí Minh',
      },
      // Layer-5 restricted fields that MUST NEVER leak to ORDER_STAFF!
      cost_price_vnd: 520_000,
      weighted_avg_cost_vnd: 505_000,
      packaging_cost_vnd: 15_000,
      gateway_fee_vnd: 12_000,
      items: [
        {
          id: 'item-shp-1',
          skuCode: 'TV-SLK-DRESS-CRM-M',
          productName: 'Đầm Lụa Satin Cổ Đổ Kem Ngọc Trai',
          colorName: 'Kem Ngọc Trai',
          sizeCode: 'M',
          qty: 1,
          unitPriceVnd: 1_290_000,
          unitCostSnapshotVnd: 505_000,
          cogsTotalVnd: 505_000,
        },
      ],
    };

    const mirroredTikTokOrder = {
      id: 'ord-uuid-tts-9012',
      orderCode: 'TTS-577890123456789012',
      orderChannel: 'TIKTOK_SHOP',
      externalOrderSn: '577890123456789012',
      userId: null,
      status: 'DELIVERED',
      paymentMethod: 'VIETQR',
      createdAt: daysAgoIso(5),
      paidAt: daysAgoIso(5),
      deliveredAt: daysAgoIso(3),
      grandTotalVnd: 1_490_000,
      customerPhone: '0912345678',
      shippingAddress: {
        recipientName: 'Trần Bảo Ngọc',
        phone: '0912345678',
        streetLine: '88 Nguyễn Huệ',
        wardName: 'Phường Bến Nghé',
        districtName: 'Quận 1',
        provinceName: 'TP. Hồ Chí Minh',
      },
      cost_price_vnd: 640_000,
      weighted_avg_cost_vnd: 620_000,
      items: [
        {
          id: 'item-tts-1',
          skuCode: 'TV-BLZ-BLK-L',
          productName: 'Áo Blazer Tuyết Nhung Đen Cổ Điển',
          colorName: 'Đen Tuyền',
          sizeCode: 'L',
          qty: 1,
          unitPriceVnd: 1_590_000,
          unitCostSnapshotVnd: 620_000,
          cogsTotalVnd: 620_000,
        },
      ],
    };

    const { proxy, calls } = createStubProxy(async (opts) => {
      // Session 1: Shopee session with userId = null and externalOrderSn = '261222SHP8899'
      if (opts.url.includes('/internal/chatbot/sessions/sess-shopee-guest-1/access-check')) {
        return okJson({ success: true, data: { exists: true, channel: ChatChannel.STOREFRONT } });
      }
      if (opts.url.endsWith('/internal/chatbot/admin/sessions/sess-shopee-guest-1')) {
        return okJson({
          success: true,
          data: {
            session: {
              id: 'sess-shopee-guest-1',
              channel: ChatChannel.STOREFRONT,
              sourcePlatform: OmnichannelPlatform.SHOPEE_SHOP,
              externalThreadId: 'shp-conv-8899',
              externalOrderSn: '261222SHP8899',
              status: ChatSessionStatus.AGENT_HANDLING,
              aiMuted: true,
              userId: null,
            },
            messages: [],
          },
        });
      }

      // Session 2: Generic unlinked session (userId = null, externalOrderSn = null) where staff prompts @TryVibe AI with externalOrderSn
      if (opts.url.includes('/internal/chatbot/sessions/sess-tiktok-prompt-2/access-check')) {
        return okJson({ success: true, data: { exists: true, channel: ChatChannel.STOREFRONT } });
      }
      if (opts.url.endsWith('/internal/chatbot/admin/sessions/sess-tiktok-prompt-2')) {
        return okJson({
          success: true,
          data: {
            session: {
              id: 'sess-tiktok-prompt-2',
              channel: ChatChannel.STOREFRONT,
              sourcePlatform: OmnichannelPlatform.TIKTOK_SHOP,
              externalThreadId: 'tts-conv-9012',
              externalOrderSn: null,
              status: ChatSessionStatus.AGENT_HANDLING,
              aiMuted: true,
              userId: null,
            },
            messages: [],
          },
        });
      }

      // order-rma internal lookup by externalOrderSn
      if (opts.url.includes('/internal/orders/by-external-sn')) {
        if (opts.url.includes('261222SHP8899')) {
          return okJson({
            success: true,
            data: {
              matched: true,
              order: structuredClone(mirroredShopeeOrder),
              orders: [structuredClone(mirroredShopeeOrder)],
            },
          });
        }
        if (opts.url.includes('577890123456789012')) {
          return okJson({
            success: true,
            data: {
              matched: true,
              order: structuredClone(mirroredTikTokOrder),
              orders: [structuredClone(mirroredTikTokOrder)],
            },
          });
        }
        return okJson({ success: true, data: { matched: false, order: null, orders: [] } });
      }

      if (opts.url.includes('/v1/receipts/by-order/')) {
        return okJson({ success: true, data: [] });
      }

      // mcp-copilot whisper-ai upstream (simulating copilot returning orderSnapshotCard without channel fields or null)
      if (opts.url.includes('/internal/chatbot/admin/sessions/sess-shopee-guest-1/whisper-ai')) {
        const reqBody = opts.body as Record<string, unknown>;
        const dossierHint = reqBody.orderDossierHint as Record<string, unknown> | undefined;
        return okJson({
          success: true,
          data: {
            sessionId: 'sess-shopee-guest-1',
            channel: ChatChannel.STOREFRONT,
            sessionStatus: ChatSessionStatus.AGENT_HANDLING,
            aiMuted: true,
            aiMutedPreserved: true,
            promptMessage: {
              id: 'msg-w-p1',
              sessionId: 'sess-shopee-guest-1',
              seqNo: 3,
              senderType: ChatSenderType.HUMAN_AGENT,
              visibility: ChatMessageVisibility.INTERNAL_WHISPER,
              contentRedacted: String(reqBody.promptText ?? ''),
              createdAt: '2026-12-22T10:00:00.000Z',
            },
            whisperMessage: {
              id: 'msg-w-r1',
              sessionId: 'sess-shopee-guest-1',
              seqNo: 4,
              senderType: ChatSenderType.AI_ASSISTANT,
              visibility: ChatMessageVisibility.INTERNAL_WHISPER,
              contentRedacted: 'Đơn Shopee #SHP-261222SHP8899 còn hạn đổi size (đã giao 2 ngày).',
              whisperMetadata: {
                internalAnalysisVi: 'Đơn Shopee giao cách đây 2 ngày, đủ điều kiện đổi size.',
                orderSnapshotCard: {
                  orderCode: String(dossierHint?.orderCode ?? 'SHP-261222SHP8899'),
                  orderStatus: 'DELIVERED',
                  paymentStatus: 'PAID',
                  totalVnd: 1_230_000,
                  daysSinceDelivery: 2,
                  customerName: 'Nguyễn Minh Châu',
                  customerPhone: '0909123456',
                  shippingAddress: '42 Đồng Khởi, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
                  cost_price_vnd: 520_000,
                  weighted_avg_cost_vnd: 505_000,
                },
                policyCheckResult: {
                  status: WhisperPolicyCheckStatus.ELIGIBLE,
                  daysSinceDelivery: 2,
                  returnWindowDays: 7,
                  summaryVi: 'Đủ điều kiện đổi trả trong 7 ngày.',
                  reasonsVi: ['Đã giao 2 ngày'],
                  matchedRuleCodes: ['RULE_RETURN_EXCHANGE_POLICY'],
                },
                stockAvailabilityItems: [],
                suggestedCustomerReplyVi: 'Dạ TryVibe hỗ trợ đổi size cho đơn Shopee của mình ngay ạ.',
                citations: [],
                aiMutedPreserved: true,
                mentionedOrderCodes: ['SHP-261222SHP8899'],
                visibilityLevel: ChatProofViewLevel.FULL_UNREDACTED,
              },
              createdAt: '2026-12-22T10:00:01.000Z',
            },
            metadata: {
              internalAnalysisVi: 'Đơn Shopee giao cách đây 2 ngày, đủ điều kiện đổi size.',
              orderSnapshotCard: {
                orderCode: String(dossierHint?.orderCode ?? 'SHP-261222SHP8899'),
                orderStatus: 'DELIVERED',
                paymentStatus: 'PAID',
                totalVnd: 1_230_000,
                daysSinceDelivery: 2,
                customerName: 'Nguyễn Minh Châu',
                customerPhone: '0909123456',
                shippingAddress: '42 Đồng Khởi, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
                cost_price_vnd: 520_000,
                weighted_avg_cost_vnd: 505_000,
              },
              customerOrders: [],
              policyCheckResult: {
                status: WhisperPolicyCheckStatus.ELIGIBLE,
                daysSinceDelivery: 2,
                returnWindowDays: 7,
                summaryVi: 'Đủ điều kiện đổi trả trong 7 ngày.',
                reasonsVi: ['Đã giao 2 ngày'],
                matchedRuleCodes: ['RULE_RETURN_EXCHANGE_POLICY'],
              },
              stockAvailabilityItems: [],
              suggestedCustomerReplyVi: 'Dạ TryVibe hỗ trợ đổi size cho đơn Shopee của mình ngay ạ.',
              citations: [],
              aiMutedPreserved: true,
              mentionedOrderCodes: ['SHP-261222SHP8899'],
              visibilityLevel: ChatProofViewLevel.FULL_UNREDACTED,
            },
          },
        });
      }

      if (opts.url.includes('/internal/chatbot/admin/sessions/sess-tiktok-prompt-2/whisper-ai')) {
        const reqBody = opts.body as Record<string, unknown>;
        return okJson({
          success: true,
          data: {
            sessionId: 'sess-tiktok-prompt-2',
            channel: ChatChannel.STOREFRONT,
            sessionStatus: ChatSessionStatus.AGENT_HANDLING,
            aiMuted: true,
            aiMutedPreserved: true,
            promptMessage: {
              id: 'msg-w-p2',
              sessionId: 'sess-tiktok-prompt-2',
              seqNo: 5,
              senderType: ChatSenderType.HUMAN_AGENT,
              visibility: ChatMessageVisibility.INTERNAL_WHISPER,
              contentRedacted: String(reqBody.promptText ?? ''),
              createdAt: '2026-12-22T10:05:00.000Z',
            },
            whisperMessage: {
              id: 'msg-w-r2',
              sessionId: 'sess-tiktok-prompt-2',
              seqNo: 6,
              senderType: ChatSenderType.AI_ASSISTANT,
              visibility: ChatMessageVisibility.INTERNAL_WHISPER,
              contentRedacted: 'Đã tra cứu đơn TikTok Shop 577890123456789012.',
              whisperMetadata: {
                internalAnalysisVi: 'Đơn TikTok Shop giao 3 ngày trước.',
                orderSnapshotCard: null,
                customerOrders: [],
                policyCheckResult: null,
                stockAvailabilityItems: [],
                suggestedCustomerReplyVi: 'Dạ shop đã kiểm tra đơn TikTok của mình ạ.',
                citations: [],
                aiMutedPreserved: true,
                mentionedOrderCodes: [],
                visibilityLevel: ChatProofViewLevel.FULL_UNREDACTED,
              },
              createdAt: '2026-12-22T10:05:01.000Z',
            },
            metadata: {
              internalAnalysisVi: 'Đơn TikTok Shop giao 3 ngày trước.',
              orderSnapshotCard: null,
              customerOrders: [],
              policyCheckResult: null,
              stockAvailabilityItems: [],
              suggestedCustomerReplyVi: 'Dạ shop đã kiểm tra đơn TikTok của mình ạ.',
              citations: [],
              aiMutedPreserved: true,
              mentionedOrderCodes: [],
              visibilityLevel: ChatProofViewLevel.FULL_UNREDACTED,
            },
          },
        });
      }

      return okJson({ success: true, data: {} });
    });

    const { realtimeGateway, rootRealtimeGateway, realtimeIo } = createTestGateways(
      config,
      proxy,
      redis,
    );
    const controller = new AdminStage9aChatbotController(
      config,
      proxy,
      redis,
      audit,
      realtimeGateway,
      rootRealtimeGateway,
    );

    // ------------------------------------------------------------------------
    // 1. Mentionable Orders on Guest Shopee Session (`session.userId = null`, `session.externalOrderSn = '261222SHP8899'`)
    // ------------------------------------------------------------------------
    const capMentionShp = createCaptureRes();
    await controller.getChatbotSessionMentionableOrdersAlias(
      'sess-shopee-guest-1',
      undefined,
      createMockReq(),
      capMentionShp.res,
      orderStaff,
    );

    expect(capMentionShp.getStatus()).toBe(HttpStatus.OK);
    const mentionShpBody = capMentionShp.getBody() as {
      data: {
        sessionId: string;
        activeOrderCode: string;
        orders: Array<Record<string, unknown>>;
      };
    };
    expect(mentionShpBody.data.activeOrderCode).toBe('SHP-261222SHP8899');
    expect(mentionShpBody.data.orders).toHaveLength(1);
    expect(mentionShpBody.data.orders[0]).toMatchObject({
      orderCode: 'SHP-261222SHP8899',
      orderChannel: 'SHOPEE_SHOP',
      externalOrderSn: '261222SHP8899',
      isSessionActiveOrder: true,
      returnEligibleHint: WhisperReturnEligibilityHint.IN_WINDOW,
      totalVnd: 1_230_000,
      itemCount: 1,
    });
    expect(findMatchingKeys(mentionShpBody, FORBIDDEN_LAYER5_COST_KEY_RE)).toEqual([]);

    // Mentionable Orders query ?q=577890123456789012 on unlinked session resolves TikTok order!
    const capMentionTtsQuery = createCaptureRes();
    await controller.getChatbotSessionMentionableOrdersAlias(
      'sess-tiktok-prompt-2',
      '577890123456789012',
      createMockReq(),
      capMentionTtsQuery.res,
      orderStaff,
    );
    expect(capMentionTtsQuery.getStatus()).toBe(HttpStatus.OK);
    const mentionTtsBody = capMentionTtsQuery.getBody() as {
      data: { orders: Array<Record<string, unknown>> };
    };
    expect(mentionTtsBody.data.orders[0]).toMatchObject({
      orderCode: 'TTS-577890123456789012',
      orderChannel: 'TIKTOK_SHOP',
      externalOrderSn: '577890123456789012',
      totalVnd: 1_490_000,
    });
    expect(findMatchingKeys(mentionTtsBody, FORBIDDEN_LAYER5_COST_KEY_RE)).toEqual([]);

    // ------------------------------------------------------------------------
    // 2. @TryVibe AI Whisper via session.externalOrderSn (ORDER_STAFF -> masked PII + 0% cost leak)
    // ------------------------------------------------------------------------
    const capWhisperShpStaff = createCaptureRes();
    await controller.invokeChatSessionWhisperAi(
      'sess-shopee-guest-1',
      { promptText: '@TryVibe AI kiểm tra đơn này còn hạn đổi size không' },
      createMockReq({ authorization: 'Bearer jwt-staff-token' }),
      capWhisperShpStaff.res,
      orderStaff,
    );

    expect(capWhisperShpStaff.getStatus()).toBe(HttpStatus.OK);
    const whisperShpBody = capWhisperShpStaff.getBody() as {
      data: {
        metadata: {
          visibilityLevel: string;
          orderSnapshotCard: Record<string, unknown>;
          customerOrders: Array<Record<string, unknown>>;
        };
        whisperMessage: {
          whisperMetadata: {
            orderSnapshotCard: Record<string, unknown>;
          };
        };
      };
    };

    expect(whisperShpBody.data.metadata.visibilityLevel).toBe(
      ChatProofViewLevel.PARTIAL_STAFF_REDACTED,
    );
    expect(whisperShpBody.data.metadata.orderSnapshotCard).toMatchObject({
      orderCode: 'SHP-261222SHP8899',
      orderChannel: 'SHOPEE_SHOP',
      externalOrderSn: '261222SHP8899',
      customerPhone: '090****456',
      shippingAddress: 'Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
    });
    expect(whisperShpBody.data.whisperMessage.whisperMetadata.orderSnapshotCard).toMatchObject({
      orderCode: 'SHP-261222SHP8899',
      orderChannel: 'SHOPEE_SHOP',
      externalOrderSn: '261222SHP8899',
    });
    expect(whisperShpBody.data.metadata.customerOrders[0]).toMatchObject({
      orderCode: 'SHP-261222SHP8899',
      orderChannel: 'SHOPEE_SHOP',
      externalOrderSn: '261222SHP8899',
    });
    expect(JSON.stringify(whisperShpBody)).not.toContain('0909123456');
    expect(JSON.stringify(whisperShpBody)).not.toContain('42 Đồng Khởi');
    expect(findMatchingKeys(whisperShpBody, FORBIDDEN_LAYER5_COST_KEY_RE)).toEqual([]);

    // ------------------------------------------------------------------------
    // 3. @TryVibe AI Whisper via Prompt containing externalOrderSn (577890123456789012) on unlinked guest session
    // ------------------------------------------------------------------------
    const capWhisperTtsStaff = createCaptureRes();
    await controller.invokeChatbotSessionWhisperAiAlias(
      'sess-tiktok-prompt-2',
      { promptText: '@TryVibe AI kiểm tra mã đơn tiktok 577890123456789012 đổi sang size XL' },
      createMockReq({ authorization: 'Bearer jwt-staff-token' }),
      capWhisperTtsStaff.res,
      orderStaff,
    );

    expect(capWhisperTtsStaff.getStatus()).toBe(HttpStatus.OK);
    const copilotTtsCall = calls.find((c) =>
      c.url.includes('/internal/chatbot/admin/sessions/sess-tiktok-prompt-2/whisper-ai'),
    );
    expect(copilotTtsCall).toBeDefined();
    expect((copilotTtsCall?.body as Record<string, unknown>)?.mentionedOrderCodes).toEqual(
      expect.arrayContaining(['TTS-577890123456789012', '577890123456789012']),
    );

    const whisperTtsStaffBody = capWhisperTtsStaff.getBody() as {
      data: {
        metadata: {
          visibilityLevel: string;
          orderSnapshotCard: Record<string, unknown>;
        };
      };
    };
    expect(whisperTtsStaffBody.data.metadata.orderSnapshotCard).toMatchObject({
      orderCode: 'TTS-577890123456789012',
      orderChannel: 'TIKTOK_SHOP',
      externalOrderSn: '577890123456789012',
      totalVnd: 1_490_000,
      customerPhone: '091****678',
      shippingAddress: 'Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
    });
    expect(JSON.stringify(whisperTtsStaffBody)).not.toContain('0912345678');
    expect(JSON.stringify(whisperTtsStaffBody)).not.toContain('88 Nguyễn Huệ');
    expect(findMatchingKeys(whisperTtsStaffBody, FORBIDDEN_LAYER5_COST_KEY_RE)).toEqual([]);

    // SUPER_ADMIN gets unmasked PII on the same external order while still having 0 cost fields
    const capWhisperTtsSuper = createCaptureRes();
    await controller.invokeChatSessionWhisperAi(
      'sess-tiktok-prompt-2',
      { promptText: '@TryVibe AI tra cứu 577890123456789012' },
      createMockReq({ authorization: 'Bearer jwt-super-token' }),
      capWhisperTtsSuper.res,
      superAdmin,
    );
    const whisperTtsSuperBody = capWhisperTtsSuper.getBody() as {
      data: { metadata: { orderSnapshotCard: Record<string, unknown> } };
    };
    expect(whisperTtsSuperBody.data.metadata.orderSnapshotCard).toMatchObject({
      orderCode: 'TTS-577890123456789012',
      orderChannel: 'TIKTOK_SHOP',
      externalOrderSn: '577890123456789012',
      customerPhone: '0912345678',
      shippingAddress: '88 Nguyễn Huệ, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
    });
    expect(findMatchingKeys(whisperTtsSuperBody, FORBIDDEN_LAYER5_COST_KEY_RE)).toEqual([]);

    // Zero events emitted to customer socket rooms
    expect(
      realtimeIo.emitted.filter(
        (e) =>
          e.rooms.includes(getChatSessionRoom('sess-shopee-guest-1')) ||
          e.rooms.includes(getChatSessionRoom('sess-tiktok-prompt-2')),
      ),
    ).toEqual([]);
  });

  it('extractWhisperExternalOrderReferences & CustomerOrderLegitimacyService: zero false positives on PII and verifies linked mirrored order ownership without inflating totalOrders', async () => {
    // 1. Prompt reference extractor: extracts valid external SNs, ignores phone/CCCD/bank STK/cards
    expect(
      extractWhisperExternalOrderReferences(
        '@TryVibe AI kiểm tra #SHP-261222SHP8899, 261222AB89CD và 577890123456789012',
      ),
    ).toEqual(['SHP-261222SHP8899', '261222AB89CD', '577890123456789012']);

    expect(
      extractWhisperExternalOrderReferences(
        '@TryVibe AI kiểm tra sđt 0909123456 +84912345678 CCCD 079095001234 CMND 025123456 STK 19038291048591 thẻ 4111222233334444 đơn #ORD-2026-001234',
      ),
    ).toEqual([]);

    // 2. CustomerOrderLegitimacyService matches linked mirrored order by externalOrderSn without inflating totalOrders
    const config = createMockConfig();
    const redis = createStatefulRedis();
    const customer = makeUser(Role.CUSTOMER, {
      sub: '55000000-0000-4000-8000-000000000777',
      loyaltyTier: 'GOLD',
    });

    const { proxy } = createStubProxy(async (opts) => {
      if (opts.url.endsWith('/v1/orders/me')) {
        return okJson({
          success: true,
          data: [
            {
              orderCode: 'SHP-261222SHP8899',
              orderChannel: 'SHOPEE_SHOP',
              externalOrderSn: '261222SHP8899',
              userId: customer.sub,
              status: 'DELIVERED',
              paidAt: '2026-12-20T08:00:00.000Z',
              deliveredAt: '2026-12-20T10:00:00.000Z',
              grandTotalVnd: 1_230_000,
              cost_price_vnd: 500_000,
              items: [{ productName: 'Đầm Lụa Satin Kem', qty: 1, unitPriceVnd: 1_230_000 }],
            },
          ],
        });
      }
      return okJson({ success: true, data: {} });
    });

    const legitimacy = new CustomerOrderLegitimacyService(config, proxy, redis);
    const profile = await legitimacy.evaluate({
      user: customer,
      action: 'SEND_MESSAGE',
      message: 'Shop kiểm tra đổi size đơn shopee 261222SHP8899 giúp mình nhé',
      now: new Date('2026-12-22T10:00:00.000Z'),
    });

    expect(profile).not.toBeNull();
    expect(profile?.totalOrders).toBe(1);
    expect(profile?.legitimacyVerdict).toBe(CustomerLegitimacyVerdict.VERIFIED_ORDER_OWNER);
    expect(profile?.recentOrders[0]).toMatchObject({
      orderCode: 'SHP-261222SHP8899',
      orderChannel: 'SHOPEE_SHOP',
      externalOrderSn: '261222SHP8899',
      returnEligible: true,
    });
    expect(findMatchingKeys(profile, FORBIDDEN_LAYER5_COST_KEY_RE)).toEqual([]);
  });
});
