import 'reflect-metadata';
import { HttpException, HttpStatus, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CHAT_ADMIN_QUEUE_ROOM,
  CHAT_SOCKET_EVENTS,
  ChatChannel,
  ChatMessageVisibility,
  ChatProofViewLevel,
  ChatSenderType,
  ChatSessionStatus,
  ErrorCode,
  getAdminUserRealtimeRoom,
  getChatSessionRoom,
  Role,
  ROLE_PERMISSIONS,
  WhisperIntentMode,
  WhisperPolicyCheckStatus,
  WhisperReturnEligibilityHint,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { Response } from 'express';
import type { Server, Socket } from 'socket.io';
import {
  AdminStage9aChatbotController,
  isInternalWhisperCommandText,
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
  CHAT_ADMIN_QUEUE_PRIVILEGED_ROOM,
  clearChatReplayMemoryForTests,
  getUserRealtimeRoom,
  isInternalWhisperChatPayload,
  RealtimeGateway,
  recordChatEventForReplay,
  RootRealtimeGateway,
} from '../realtime/realtime.gateway';
import {
  StorefrontStage9aChatController,
  stripInternalWhisperMessagesForStorefront,
} from '../storefront/storefront-stage9a-chat.controller';
import type { AuditLoggerService } from './audit-logger.service';
import type { AuthenticatedRequest } from './auth-types';
import { AdminPortalGuard, JwtAuthGuard } from './guards';
import type { JwtVerifierService } from './jwt-verifier.service';

const FORBIDDEN_LAYER5_COST_KEY_RE =
  /wac|cogs|weighted_?avg_?cost|landed_?cost|gross_?margin|margin_?pct|margin_?vnd|cost_?price|unit_?cost|gateway_?fee|net_?settled|profit_?vnd|gianhap|gia_nhap/i;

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
    headers: { 'user-agent': 'TryVibe-Whisper-Spec/1.0', ...headers },
    body,
    ip,
    socket: { remoteAddress: ip },
  } as unknown as AuthenticatedRequest;
}

function createStatefulRedis(): BffRedisService {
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

function createGuardContext(
  user: JwtAccessPayload | undefined,
  handler: object,
  controllerClass: new (...args: never[]) => unknown,
  headers: Record<string, string> = {},
): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => ({ headers, user, originalUrl: '/api/v1/admin/chat/sessions/sess-1/mentionable-orders' }),
      getResponse: () => ({}),
      getNext: () => undefined,
    }),
    getHandler: () => handler,
    getClass: () => controllerClass,
  } as unknown as ExecutionContext;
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

function createTestGateways(
  config: BffConfig,
  proxy: HttpProxyService,
  redis: BffRedisService,
  tokenMap: Record<string, JwtAccessPayload> = {},
) {
  const jwtVerifier = {
    verifyAccessToken: vi.fn(async (token: string) => {
      const found = tokenMap[token];
      if (!found) {
        throw new Error('Invalid token');
      }
      return found;
    }),
    verifyRequestOptional: vi.fn(async (req: AuthenticatedRequest) => {
      const authHeader = String(req.headers.authorization ?? '');
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      return tokenMap[token] ?? null;
    }),
    verifyRequest: vi.fn(async (req: AuthenticatedRequest) => {
      const authHeader = String(req.headers.authorization ?? '');
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const found = tokenMap[token];
      if (!found) {
        throw new HttpException('Unauthorized', HttpStatus.UNAUTHORIZED);
      }
      return found;
    }),
  } as unknown as JwtVerifierService;

  const realtimeIo = createMockIoServer();
  const rootIo = createMockIoServer();
  const realtimeGateway = new RealtimeGateway(config, jwtVerifier, proxy, redis);
  const rootRealtimeGateway = new RootRealtimeGateway(config, jwtVerifier, proxy, redis);
  realtimeGateway.server = realtimeIo.server;
  rootRealtimeGateway.server = rootIo.server;

  return {
    jwtVerifier,
    realtimeGateway,
    rootRealtimeGateway,
    realtimeIo,
    rootIo,
  };
}

describe('Stage 2 — In-Thread @TryVibe AI Whisper BFF API, RBAC 2-Tier, Anti-Misroute & Socket Zero-Leak', () => {
  afterEach(() => {
    clearChatReplayMemoryForTests();
    vi.restoreAllMocks();
  });

  // ============================================================================
  // 1. Mentionable Orders: RBAC, Active Order #1 Sorting, Return Hints, Receipt Enrichment & 20s LRU Cache
  // ============================================================================

  it('mentionable-orders: sorts active session order to #1, enriches BL receipt, computes return hints, strips Layer-5 cost, and caches for 20s', async () => {
    const config = createMockConfig();
    const redis = createStatefulRedis();
    const { audit } = createAuditSpy();
    const staff = makeUser(Role.ORDER_STAFF, { sub: 'staff-cskh-01' });
    const customerUuid = '11111111-2222-4333-8444-555555555555';

    const nowMs = Date.now();
    const daysAgoIso = (days: number) => new Date(nowMs - days * 86_400_000).toISOString();

    const { proxy, calls } = createStubProxy(async (opts) => {
      if (opts.url.includes('/internal/chatbot/admin/sessions/sess-sf-1')) {
        return okJson({
          success: true,
          data: {
            session: {
              id: 'sess-sf-1',
              channel: ChatChannel.STOREFRONT,
              status: ChatSessionStatus.AGENT_HANDLING,
              aiMuted: true,
              userId: customerUuid,
              loyaltyTier: 'SILVER',
              attributedOrderCode: 'ORD-2026-000201',
            },
            verifiedOrderContext: {
              matched: true,
              orderCode: 'ORD-2026-000201',
            },
          },
        });
      }
      if (opts.url.endsWith('/v1/orders/me')) {
        expect(opts.extraHeaders?.['x-user-id']).toBe(customerUuid);
        return okJson({
          success: true,
          data: [
            {
              orderCode: 'ORD-2026-000305',
              status: 'SHIPPED',
              createdAt: daysAgoIso(1),
              deliveredAt: null,
              grandTotalVnd: 890_000,
              cost_price_vnd: 420_000,
              weighted_avg_cost_vnd: 410_000,
              items: [{ productName: 'Áo sơ mi lụa Kem', qty: 1 }],
            },
            {
              orderCode: 'ORD-2026-000201',
              status: 'DELIVERED',
              createdAt: daysAgoIso(6),
              deliveredAt: daysAgoIso(3),
              grandTotalVnd: 1_250_000,
              cost_price_vnd: 580_000,
              weighted_avg_cost_vnd: 560_000,
              items: [
                { productName: 'Đầm Midi Lụa Vàng Đồng', qty: 1 },
                { productName: 'Khăn lụa TryVibe', qty: 1 },
              ],
            },
            {
              orderCode: 'ORD-2026-000112',
              status: 'DELIVERED',
              createdAt: daysAgoIso(25),
              deliveredAt: daysAgoIso(19),
              grandTotalVnd: 1_990_000,
              items: [{ productName: 'Áo Blazer Đen Cổ Điển', qty: 1 }],
            },
            {
              orderCode: 'ORD-2026-000088',
              status: 'CANCELLED',
              createdAt: daysAgoIso(30),
              deliveredAt: null,
              grandTotalVnd: 650_000,
              items: [{ productName: 'Quần tây xếp ly', qty: 1 }],
            },
          ],
        });
      }
      if (opts.url.includes('/v1/receipts/by-order/ORD-2026-000201')) {
        return okJson({
          success: true,
          data: [{ receiptNumber: 'BL-202604-000201', receiptType: 'PAYMENT' }],
        });
      }
      if (opts.url.includes('/v1/receipts/by-order/')) {
        return okJson({ success: true, data: [] });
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

    // 1. Primary route GET /api/v1/admin/chat/sessions/:sessionId/mentionable-orders
    const cap1 = createCaptureRes();
    await controller.getChatSessionMentionableOrders(
      'sess-sf-1',
      undefined,
      createMockReq(),
      cap1.res,
      staff,
    );

    expect(cap1.getStatus()).toBe(HttpStatus.OK);
    const body1 = cap1.getBody() as {
      data: {
        sessionId: string;
        activeOrderCode: string;
        orders: Array<Record<string, unknown>>;
        quickPrompts: Array<Record<string, unknown>>;
      };
    };

    expect(body1.data.sessionId).toBe('sess-sf-1');
    expect(body1.data.activeOrderCode).toBe('ORD-2026-000201');
    expect(body1.data.orders).toHaveLength(4);
    expect(body1.data.quickPrompts.length).toBeGreaterThanOrEqual(3);

    // Active/reconciled order sorted strictly to #1 even though ORD-2026-000305 is newer!
    expect(body1.data.orders[0]).toMatchObject({
      orderCode: 'ORD-2026-000201',
      isSessionActiveOrder: true,
      receiptNumber: 'BL-202604-000201',
      returnEligibleHint: WhisperReturnEligibilityHint.IN_WINDOW,
      itemCount: 2,
      totalVnd: 1_250_000,
    });
    expect(body1.data.orders[0].daysSinceDelivery).toBe(3);

    // Remaining orders sorted by recency with accurate return eligibility hints
    expect(body1.data.orders[1]).toMatchObject({
      orderCode: 'ORD-2026-000305',
      isSessionActiveOrder: false,
      returnEligibleHint: WhisperReturnEligibilityHint.NOT_DELIVERED,
      daysSinceDelivery: null,
    });
    expect(body1.data.orders[2]).toMatchObject({
      orderCode: 'ORD-2026-000112',
      returnEligibleHint: WhisperReturnEligibilityHint.EXPIRED,
    });
    expect(Number(body1.data.orders[2].daysSinceDelivery)).toBeGreaterThanOrEqual(18);
    expect(body1.data.orders[3]).toMatchObject({
      orderCode: 'ORD-2026-000088',
      returnEligibleHint: WhisperReturnEligibilityHint.CANCELLED,
    });

    // Zero Layer-5 cost fields
    expect(findMatchingKeys(body1, FORBIDDEN_LAYER5_COST_KEY_RE)).toEqual([]);

    // 2. Second call via alias route hits 20s in-memory LRU cache (zero extra upstream calls!)
    const callsAfterFirst = calls.length;
    const cap2 = createCaptureRes();
    await controller.getChatbotSessionMentionableOrdersAlias(
      'sess-sf-1',
      undefined,
      createMockReq(),
      cap2.res,
      staff,
    );
    expect(cap2.getStatus()).toBe(HttpStatus.OK);
    expect(calls.length).toBe(callsAfterFirst);

    // 3. Query ?q=ORD-2026-000112 filters cleanly with separate cache key
    const cap3 = createCaptureRes();
    await controller.getChatSessionMentionableOrders(
      'sess-sf-1',
      'ORD-2026-000112',
      createMockReq(),
      cap3.res,
      staff,
    );
    expect(cap3.getStatus()).toBe(HttpStatus.OK);
    const body3 = cap3.getBody() as { data: { orders: Array<{ orderCode: string }> } };
    expect(body3.data.orders.map((o) => o.orderCode)).toEqual(['ORD-2026-000112']);

    // 4. Clean shutdown clears cache cleanly
    controller.onModuleDestroy();
    const callsBeforeReload = calls.length;
    const cap4 = createCaptureRes();
    await controller.getChatSessionMentionableOrders(
      'sess-sf-1',
      undefined,
      createMockReq(),
      cap4.res,
      staff,
    );
    expect(cap4.getStatus()).toBe(HttpStatus.OK);
    expect(calls.length).toBeGreaterThan(callsBeforeReload);
  });

  it('mentionable-orders RBAC: rejects ORDER_STAFF on non-STOREFRONT session with 403, and rejects CUSTOMER / unauthenticated / non-CSKH roles', async () => {
    const config = createMockConfig();
    const redis = createStatefulRedis();
    const { audit } = createAuditSpy();
    const staff = makeUser(Role.ORDER_STAFF);
    const customer = makeUser(Role.CUSTOMER);
    const warehouse = makeUser(Role.WAREHOUSE_MANAGER);

    const { proxy } = createStubProxy(async (opts) => {
      if (opts.url.includes('/internal/chatbot/admin/sessions/sess-admin-mcp')) {
        return okJson({
          success: true,
          data: {
            session: {
              id: 'sess-admin-mcp',
              channel: ChatChannel.ADMIN_MCP,
              status: ChatSessionStatus.ACTIVE,
            },
          },
        });
      }
      return okJson({ success: true, data: {} });
    });

    const { jwtVerifier, realtimeGateway, rootRealtimeGateway } = createTestGateways(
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

    // ORDER_STAFF on ADMIN_MCP session -> 403 FORBIDDEN
    const capStaff = createCaptureRes();
    await controller.getChatSessionMentionableOrders(
      'sess-admin-mcp',
      undefined,
      createMockReq(),
      capStaff.res,
      staff,
    );
    expect(capStaff.getStatus()).toBe(HttpStatus.FORBIDDEN);

    // CUSTOMER blocked by AdminPortalGuard -> 403
    const adminGuard = new AdminPortalGuard(new Reflector(), config);
    const customerCtx = createGuardContext(
      customer,
      AdminStage9aChatbotController.prototype.getChatSessionMentionableOrders,
      AdminStage9aChatbotController,
    );
    expect(() => adminGuard.canActivate(customerCtx)).toThrowError(HttpException);

    // Unauthenticated caller blocked by JwtAuthGuard -> 401
    const jwtGuard = new JwtAuthGuard(jwtVerifier);
    const anonCtx = createGuardContext(
      undefined,
      AdminStage9aChatbotController.prototype.getChatSessionMentionableOrders,
      AdminStage9aChatbotController,
    );
    await expect(jwtGuard.canActivate(anonCtx)).rejects.toMatchObject({
      status: HttpStatus.UNAUTHORIZED,
    });

    // WAREHOUSE_MANAGER (not SUPER_ADMIN / ORDER_STAFF) -> 403
    await expect(
      controller.getChatSessionMentionableOrders(
        'sess-admin-mcp',
        undefined,
        createMockReq(),
        createCaptureRes().res,
        warehouse,
      ),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });
  });

  // ============================================================================
  // 2. Whisper AI Assist: Dual-Tier RBAC Projection (SUPER_ADMIN vs ORDER_STAFF vs CUSTOMER),
  //    Layer-5 Cost Redaction, Audit Logs, Caller JWT Pass-Through, ai_muted Preservation
  //    & Role-Isolated Socket.io Broadcast
  // ============================================================================

  it('whisper-ai: SUPER_ADMIN gets full unmasked PII + dual audit logs + admin:user room ONLY; ORDER_STAFF gets masked PII + 0 cost + 403 on non-STOREFRONT; customer room gets 0 events', async () => {
    const config = createMockConfig();
    const redis = createStatefulRedis();
    const { audit, records: auditRecords } = createAuditSpy();
    const superAdmin = makeUser(Role.SUPER_ADMIN, {
      sub: 'admin-super-01',
      email: 'boss@tryvibe.vn',
    });
    const orderStaff = makeUser(Role.ORDER_STAFF, {
      sub: 'staff-order-02',
      email: 'cskh@tryvibe.vn',
    });
    const customer = makeUser(Role.CUSTOMER, { sub: 'cust-01' });

    const upstreamWhisperPayload = {
      success: true,
      data: {
        sessionId: 'sess-handover-99',
        channel: ChatChannel.STOREFRONT,
        sessionStatus: ChatSessionStatus.AGENT_HANDLING,
        aiMuted: true,
        aiMutedPreserved: true,
        promptMessage: {
          id: 'msg-w-prompt-1',
          sessionId: 'sess-handover-99',
          seqNo: 11,
          senderType: ChatSenderType.HUMAN_AGENT,
          visibility: ChatMessageVisibility.INTERNAL_WHISPER,
          contentRedacted: '@TryVibe AI kiểm tra đổi size L đơn #ORD-2026-000501',
          createdAt: '2026-12-20T10:00:00.000Z',
        },
        whisperMessage: {
          id: 'msg-w-reply-2',
          sessionId: 'sess-handover-99',
          seqNo: 12,
          senderType: ChatSenderType.AI_ASSISTANT,
          visibility: ChatMessageVisibility.INTERNAL_WHISPER,
          contentRedacted: 'Đơn #ORD-2026-000501 đủ điều kiện đổi size L trong hạn 7 ngày.',
          whisperMetadata: {
            internalAnalysisVi: 'Đơn giao cách đây 2 ngày, còn hạn 7 ngày. Size L còn 4 chiếc.',
            orderSnapshotCard: {
              orderCode: 'ORD-2026-000501',
              orderStatus: 'DELIVERED',
              paymentStatus: 'PAID',
              totalVnd: 1_450_000,
              daysSinceDelivery: 2,
              receiptNumber: 'BL-202612-000501',
              customerName: 'Nguyễn Minh Anh',
              customerPhone: '0901234345',
              shippingAddress: '123 Lê Lợi, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
              cost_price_vnd: 640_000,
              weighted_avg_cost_vnd: 615_000,
            },
            policyCheckResult: {
              status: WhisperPolicyCheckStatus.ELIGIBLE,
              daysSinceDelivery: 2,
              returnWindowDays: 7,
              summaryVi: 'Đủ điều kiện đổi size theo RULE_RETURN_EXCHANGE_POLICY.',
              reasonsVi: ['Trong thời hạn 7 ngày kể từ ngày nhận hàng'],
              matchedRuleCodes: ['RULE_RETURN_EXCHANGE_POLICY'],
            },
            stockAvailabilityItems: [
              {
                skuCode: 'TV-DM-L',
                productName: 'Đầm Midi Lụa',
                colorName: 'Kem',
                sizeCode: 'L',
                availableQty: 4,
                inStock: true,
              },
            ],
            suggestedCustomerReplyVi:
              'Dạ TryVibe Fashion Store đã kiểm tra đơn #ORD-2026-000501 của mình và xác nhận còn size L để hỗ trợ đổi ngay ạ.',
            citations: [],
            aiMutedPreserved: true,
            mentionedOrderCodes: ['ORD-2026-000501'],
            visibilityLevel: ChatProofViewLevel.FULL_UNREDACTED,
          },
          createdAt: '2026-12-20T10:00:02.000Z',
        },
        metadata: {
          internalAnalysisVi: 'Đơn giao cách đây 2 ngày, còn hạn 7 ngày. Size L còn 4 chiếc.',
          orderSnapshotCard: {
            orderCode: 'ORD-2026-000501',
            orderStatus: 'DELIVERED',
            paymentStatus: 'PAID',
            totalVnd: 1_450_000,
            daysSinceDelivery: 2,
            receiptNumber: 'BL-202612-000501',
            customerName: 'Nguyễn Minh Anh',
            customerPhone: '0901234345',
            shippingAddress: '123 Lê Lợi, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
            cost_price_vnd: 640_000,
            weighted_avg_cost_vnd: 615_000,
          },
          policyCheckResult: {
            status: WhisperPolicyCheckStatus.ELIGIBLE,
            daysSinceDelivery: 2,
            returnWindowDays: 7,
            summaryVi: 'Đủ điều kiện đổi size theo RULE_RETURN_EXCHANGE_POLICY.',
            reasonsVi: ['Trong thời hạn 7 ngày kể từ ngày nhận hàng'],
            matchedRuleCodes: ['RULE_RETURN_EXCHANGE_POLICY'],
          },
          stockAvailabilityItems: [
            {
              skuCode: 'TV-DM-L',
              productName: 'Đầm Midi Lụa',
              colorName: 'Kem',
              sizeCode: 'L',
              availableQty: 4,
              inStock: true,
            },
          ],
          suggestedCustomerReplyVi:
            'Dạ TryVibe Fashion Store đã kiểm tra đơn #ORD-2026-000501 của mình và xác nhận còn size L để hỗ trợ đổi ngay ạ.',
          citations: [],
          aiMutedPreserved: true,
          mentionedOrderCodes: ['ORD-2026-000501'],
          visibilityLevel: ChatProofViewLevel.FULL_UNREDACTED,
        },
      },
    };

    const { proxy, calls } = createStubProxy(async (opts) => {
      if (opts.url.includes('/internal/chatbot/sessions/sess-handover-99/access-check')) {
        return okJson({ success: true, data: { exists: true, channel: ChatChannel.STOREFRONT } });
      }
      if (opts.url.includes('/internal/chatbot/sessions/sess-admin-only/access-check')) {
        return okJson({ success: true, data: { exists: true, channel: ChatChannel.ADMIN_MCP } });
      }
      if (opts.url.includes('/internal/chatbot/admin/sessions/sess-handover-99/whisper-ai')) {
        return okJson(structuredClone(upstreamWhisperPayload));
      }
      return okJson({ success: true, data: {} });
    });

    const { realtimeGateway, rootRealtimeGateway, realtimeIo, rootIo } = createTestGateways(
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

    // --- A. SUPER_ADMIN invocation on AGENT_HANDLING (ai_muted = true) ---
    const capSuper = createCaptureRes();
    await controller.invokeChatSessionWhisperAi(
      'sess-handover-99',
      { promptText: '@TryVibe AI kiểm tra đổi size L đơn #ORD-2026-000501' },
      createMockReq({ authorization: 'Bearer jwt-super-admin-token' }),
      capSuper.res,
      superAdmin,
    );

    expect(capSuper.getStatus()).toBe(HttpStatus.OK);
    // Caller JWT Pass-Through verified
    const copilotCall = calls.find((c) => c.url.includes('/whisper-ai'));
    expect(copilotCall).toBeDefined();
    expect(copilotCall?.extraHeaders?.Authorization).toBe('Bearer jwt-super-admin-token');
    expect(copilotCall?.extraHeaders?.['x-actor-id']).toBe('admin-super-01');
    expect(copilotCall?.extraHeaders?.['x-internal-secret']).toBe(config.internalServiceSecret);

    const superBody = capSuper.getBody() as {
      data: {
        aiMuted: boolean;
        aiMutedPreserved: boolean;
        metadata: {
          visibilityLevel: string;
          orderSnapshotCard: Record<string, unknown>;
        };
      };
    };
    expect(superBody.data.aiMuted).toBe(true);
    expect(superBody.data.aiMutedPreserved).toBe(true);
    expect(superBody.data.metadata.visibilityLevel).toBe(ChatProofViewLevel.FULL_UNREDACTED);
    // SUPER_ADMIN receives FULL unmasked PII
    expect(superBody.data.metadata.orderSnapshotCard.customerPhone).toBe('0901234345');
    expect(superBody.data.metadata.orderSnapshotCard.shippingAddress).toBe(
      '123 Lê Lợi, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
    );
    // Zero cost fields leaked
    expect(findMatchingKeys(superBody, FORBIDDEN_LAYER5_COST_KEY_RE)).toEqual([]);

    // Audit logs: BOTH CHATBOT_INTERNAL_WHISPER_AI AND ADMIN_VIEW_UNREDACTED_ORDER_PROOF recorded!
    expect(auditRecords.some((r) => r.action === 'CHATBOT_INTERNAL_WHISPER_AI')).toBe(true);
    expect(auditRecords.some((r) => r.action === 'ADMIN_VIEW_UNREDACTED_ORDER_PROOF')).toBe(true);

    // Socket.io Cross-Role & Customer Isolation check!
    const customerRoom = getChatSessionRoom('sess-handover-99');
    const superAdminRoom = getAdminUserRealtimeRoom('admin-super-01');
    for (const io of [realtimeIo, rootIo]) {
      // ZERO events to customer room `chat:sess-handover-99`!
      const customerLeaks = io.emitted.filter((e) => e.rooms.includes(customerRoom));
      expect(customerLeaks).toEqual([]);

      // Full unmasked payload goes ONLY to `admin:user:admin-super-01`
      const actorEvent = io.emitted.find(
        (e) =>
          e.event === CHAT_SOCKET_EVENTS.INTERNAL_WHISPER && e.rooms.includes(superAdminRoom),
      );
      expect(actorEvent).toBeDefined();
      expect(JSON.stringify(actorEvent?.data)).toContain('0901234345');
      expect(JSON.stringify(actorEvent?.data)).toContain('123 Lê Lợi');

      // `admin:chat-queue` gets ONLY staff-safe notification — ZERO unmasked SUPER_ADMIN PII!
      const queueEvent = io.emitted.find(
        (e) =>
          e.event === CHAT_SOCKET_EVENTS.INTERNAL_WHISPER &&
          e.rooms.includes(CHAT_ADMIN_QUEUE_ROOM),
      );
      expect(queueEvent).toBeDefined();
      const queueJson = JSON.stringify(queueEvent?.data);
      expect(queueJson).not.toContain('0901234345');
      expect(queueJson).not.toContain('123 Lê Lợi');
      expect(queueJson).not.toContain('cost_price_vnd');
      expect((queueEvent?.data as Record<string, unknown>).notificationOnly).toBe(true);
    }

    // --- B. Second SUPER_ADMIN whisper call debounces ADMIN_VIEW_UNREDACTED_ORDER_PROOF ---
    const proofAuditCountBefore = auditRecords.filter(
      (r) => r.action === 'ADMIN_VIEW_UNREDACTED_ORDER_PROOF',
    ).length;
    await controller.invokeChatbotSessionWhisperAiAlias(
      'sess-handover-99',
      { promptText: '@TryVibe AI kiểm tra lại hạn đổi trả #ORD-2026-000501' },
      createMockReq({ authorization: 'Bearer jwt-super-admin-token' }),
      createCaptureRes().res,
      superAdmin,
    );
    const proofAuditCountAfter = auditRecords.filter(
      (r) => r.action === 'ADMIN_VIEW_UNREDACTED_ORDER_PROOF',
    ).length;
    expect(proofAuditCountAfter).toBe(proofAuditCountBefore);

    // --- C. ORDER_STAFF invocation: masked PII + 0 Layer-5 cost fields ---
    realtimeIo.emitted.length = 0;
    const capStaff = createCaptureRes();
    await controller.invokeChatSessionWhisperAi(
      'sess-handover-99',
      { promptText: '@TryVibe AI kiểm tra đổi size L đơn #ORD-2026-000501' },
      createMockReq({ authorization: 'Bearer jwt-order-staff-token' }),
      capStaff.res,
      orderStaff,
    );

    expect(capStaff.getStatus()).toBe(HttpStatus.OK);
    const staffBody = capStaff.getBody() as {
      data: {
        metadata: {
          visibilityLevel: string;
          orderSnapshotCard: Record<string, unknown>;
        };
      };
    };
    expect(staffBody.data.metadata.visibilityLevel).toBe(
      ChatProofViewLevel.PARTIAL_STAFF_REDACTED,
    );
    expect(staffBody.data.metadata.orderSnapshotCard.customerPhone).toBe('090****345');
    expect(staffBody.data.metadata.orderSnapshotCard.shippingAddress).toBe(
      'Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
    );
    expect(JSON.stringify(staffBody)).not.toContain('0901234345');
    expect(JSON.stringify(staffBody)).not.toContain('123 Lê Lợi');
    expect(findMatchingKeys(staffBody, FORBIDDEN_LAYER5_COST_KEY_RE)).toEqual([]);

    // --- D. ORDER_STAFF blocked 403 on non-STOREFRONT session ---
    await expect(
      controller.invokeChatSessionWhisperAi(
        'sess-admin-only',
        { promptText: '@TryVibe AI kiểm tra phiên nội bộ' },
        createMockReq(),
        createCaptureRes().res,
        orderStaff,
      ),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });

    // --- E. CUSTOMER blocked 403 ---
    await expect(
      controller.invokeChatSessionWhisperAi(
        'sess-handover-99',
        { promptText: '@TryVibe AI kiểm tra đơn' },
        createMockReq(),
        createCaptureRes().res,
        customer,
      ),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });

    // --- F. Validation error 400 on blank promptText ---
    const capBad = createCaptureRes();
    await controller.invokeChatSessionWhisperAi(
      'sess-handover-99',
      { promptText: '   ' },
      createMockReq(),
      capBad.res,
      superAdmin,
    );
    expect(capBad.getStatus()).toBe(HttpStatus.BAD_REQUEST);
  });

  // ============================================================================
  // 3. Anti-Misroute Server Guard on POST /api/v1/admin/chatbot/sessions/:id/reply
  // ============================================================================

  it('anti-misroute guard: blocks internal @TryVibe AI / @AI / @troly commands with 400 VALIDATION_ERROR and zero upstream calls, while allowing normal replies', async () => {
    const config = createMockConfig();
    const redis = createStatefulRedis();
    const { audit } = createAuditSpy();
    const staff = makeUser(Role.ORDER_STAFF);

    const { proxy, calls } = createStubProxy(async (opts) => {
      if (opts.url.includes('/access-check')) {
        return okJson({ success: true, data: { exists: true, channel: ChatChannel.STOREFRONT } });
      }
      return okJson({
        success: true,
        data: {
          channel: ChatChannel.STOREFRONT,
          message: {
            id: 'msg-pub-1',
            sessionId: 'sess-sf-2',
            senderType: 'HUMAN_AGENT',
            contentRedacted: 'Dạ shop hỗ trợ đổi size cho mình ngay ạ.',
          },
        },
      });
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

    const blockedCommands = [
      '@TryVibe AI kiểm tra hạn đổi trả #ORD-2026-000100',
      '@tryvibe xem tồn kho size L',
      '@tryvbie ai đơn này quá hạn chưa',
      '@tryvib kiểm tra biên lai',
      '@ai kiểm tra đơn hàng',
      '@troly đối soát thanh toán',
      '  @TryVibeAI check #ORD-123  ',
    ];

    for (const cmd of blockedCommands) {
      expect(isInternalWhisperCommandText(cmd)).toBe(true);
      const cap = createCaptureRes();
      await controller.replyToSession(
        'sess-sf-2',
        { content: cmd },
        createMockReq(),
        cap.res,
        staff,
      );
      expect(cap.getStatus()).toBe(HttpStatus.BAD_REQUEST);
      const errBody = cap.getBody() as { error?: { code?: string; message?: string } };
      expect(errBody.error?.code).toBe(ErrorCode.VALIDATION_ERROR);
      expect(errBody.error?.message).toContain('không thể gửi trực tiếp sang khách hàng');
    }

    // Zero upstream calls were made for any blocked command!
    expect(calls).toHaveLength(0);

    // Normal public customer reply (even mentioning support@tryvibe.vn) succeeds cleanly
    const normalReply =
      'Chào bạn, đơn hàng của bạn đủ điều kiện đổi size. Bạn có thể gửi ảnh qua support@tryvibe.vn nhé.';
    expect(isInternalWhisperCommandText(normalReply)).toBe(false);
    const capOk = createCaptureRes();
    await controller.replyToSession(
      'sess-sf-2',
      { content: normalReply },
      createMockReq(),
      capOk.res,
      staff,
    );
    expect(capOk.getStatus()).toBe(HttpStatus.OK);
    expect(calls.some((c) => c.url.includes('/reply'))).toBe(true);
  });

  // ============================================================================
  // 4. Socket.io Zero-Leak Isolation & Authenticated Admin Room Auto-Join
  // ============================================================================

  it('realtime.gateway: joins admin sockets to admin:user:<userId>, excludes customer sockets, and hard-blocks INTERNAL_WHISPER from chat:<sessionId>', async () => {
    const config = createMockConfig();
    const redis = createStatefulRedis();
    const { proxy } = createStubProxy(async () => okJson({ success: true, data: {} }));

    const superAdmin = makeUser(Role.SUPER_ADMIN, { sub: 'admin-42' });
    const customer = makeUser(Role.CUSTOMER, { sub: 'cust-77' });

    const { realtimeGateway, realtimeIo } = createTestGateways(config, proxy, redis, {
      'tok-admin': superAdmin,
      'tok-cust': customer,
    });

    // 1. handleConnection joins admin to BOTH user:<id> AND admin:user:<id>, customer to ONLY user:<id>
    const adminJoined: string[] = [];
    const adminSocket = {
      id: 'sock-admin-42',
      data: {},
      handshake: { auth: { token: 'tok-admin' }, headers: {}, address: '127.0.0.1' },
      join: vi.fn(async (room: string) => {
        adminJoined.push(room);
      }),
    } as unknown as Socket;

    const customerJoined: string[] = [];
    const customerSocket = {
      id: 'sock-cust-77',
      data: {},
      handshake: { auth: { token: 'tok-cust' }, headers: {}, address: '127.0.0.1' },
      join: vi.fn(async (room: string) => {
        customerJoined.push(room);
      }),
    } as unknown as Socket;

    realtimeGateway.handleConnection(adminSocket);
    realtimeGateway.handleConnection(customerSocket);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(adminJoined).toContain(getUserRealtimeRoom(superAdmin.sub));
    expect(adminJoined).toContain(getAdminUserRealtimeRoom(superAdmin.sub));
    expect(customerJoined).toEqual([getUserRealtimeRoom(customer.sub)]);
    expect(customerJoined).not.toContain(getAdminUserRealtimeRoom(customer.sub));

    // 2. isInternalWhisperChatPayload explicitly detects chat:internal_whisper & INTERNAL_WHISPER visibility
    expect(isInternalWhisperChatPayload(CHAT_SOCKET_EVENTS.INTERNAL_WHISPER, {})).toBe(true);
    expect(isInternalWhisperChatPayload('chat:internal_whisper', {})).toBe(true);
    expect(
      isInternalWhisperChatPayload(CHAT_SOCKET_EVENTS.MESSAGE, {
        message: { visibility: ChatMessageVisibility.INTERNAL_WHISPER },
      }),
    ).toBe(true);
    expect(
      isInternalWhisperChatPayload(CHAT_SOCKET_EVENTS.MESSAGE, {
        message: { visibility: ChatMessageVisibility.PUBLIC },
      }),
    ).toBe(false);

    // 3. Even direct emitChatEvent / recordChatEventForReplay with INTERNAL_WHISPER NEVER touches chat:<sessionId>
    const sessionId = 'sess-zero-leak-1';
    const customerRoom = getChatSessionRoom(sessionId);

    await recordChatEventForReplay(
      sessionId,
      CHAT_SOCKET_EVENTS.MESSAGE,
      {
        channel: ChatChannel.STOREFRONT,
        message: {
          id: 'msg-w-leak',
          visibility: ChatMessageVisibility.INTERNAL_WHISPER,
          contentRedacted: 'Nội bộ bí mật',
        },
      },
      { broadcastToSessionRoom: true, notifyAdminQueue: false, redisOverride: redis },
    );

    realtimeGateway.emitChatEvent(
      sessionId,
      CHAT_SOCKET_EVENTS.INTERNAL_WHISPER as never,
      {
        channel: ChatChannel.STOREFRONT,
        visibility: ChatMessageVisibility.INTERNAL_WHISPER,
        customerPhone: '0901234345',
      },
      { broadcastToSessionRoom: true, notifyAdminQueue: true },
    );

    expect(realtimeIo.emitted.filter((e) => e.rooms.includes(customerRoom))).toEqual([]);

    // 4. emitAdminInternalWhisper on ADMIN_MCP routes queue notification ONLY to privileged admin room
    realtimeIo.emitted.length = 0;
    realtimeGateway.emitAdminInternalWhisper(
      'admin-42',
      'sess-mcp-private',
      {
        channel: ChatChannel.ADMIN_MCP,
        metadata: {
          orderSnapshotCard: {
            customerPhone: '0901234345',
            originalPrivateObjectKey: 'chat-proofs/original/s/a.webp',
          },
        },
      },
      {
        channel: ChatChannel.ADMIN_MCP,
        customerPhone: '0901234345',
        notificationOnly: true,
      },
    );

    expect(
      realtimeIo.emitted.filter((e) => e.rooms.includes(getChatSessionRoom('sess-mcp-private'))),
    ).toEqual([]);
    expect(
      realtimeIo.emitted.filter((e) => e.rooms.includes(CHAT_ADMIN_QUEUE_ROOM)),
    ).toEqual([]);
    const privilegedEmit = realtimeIo.emitted.find((e) =>
      e.rooms.includes(CHAT_ADMIN_QUEUE_PRIVILEGED_ROOM),
    );
    expect(privilegedEmit).toBeDefined();
    expect(JSON.stringify(privilegedEmit?.data)).not.toContain('0901234345');

    const actorEmit = realtimeIo.emitted.find((e) =>
      e.rooms.includes(getAdminUserRealtimeRoom('admin-42')),
    );
    expect(actorEmit).toBeDefined();
    expect(JSON.stringify(actorEmit?.data)).toContain('0901234345');
    expect(JSON.stringify(actorEmit?.data)).not.toContain('originalPrivateObjectKey');
  });

  // ============================================================================
  // 5. Storefront Controller Defense-in-Depth Strip (GET /sessions, GET /sessions/:id, POST /sessions/:id/messages)
  // ============================================================================

  it('storefront defense-in-depth: strips INTERNAL_WHISPER messages and whisperMetadata from GET /sessions, GET /sessions/:id, and POST /sessions/:id/messages', async () => {
    const config = createMockConfig();
    const redis = createStatefulRedis();
    const customer = makeUser(Role.CUSTOMER, { sub: 'cust-sf-88' });

    // Pure helper direct verification
    const strippedDirect = stripInternalWhisperMessagesForStorefront({
      session: {
        id: 'sess-1',
        messageCount: 3,
        lastMessageVisibility: 'INTERNAL_WHISPER',
        lastMessagePreview: '@TryVibe AI bí mật',
      },
      messages: [
        {
          id: 'm1',
          visibility: 'PUBLIC',
          contentRedacted: 'Xin chào shop',
          whisperMetadata: { internalAnalysisVi: 'Should be stripped' },
        },
        {
          id: 'm2',
          visibility: 'INTERNAL_WHISPER',
          contentRedacted: '@TryVibe AI kiểm tra đơn #ORD-1',
        },
        {
          id: 'm3',
          visibility: 'INTERNAL_WHISPER',
          contentRedacted: 'Phân tích nội bộ của AI',
          whisperMetadata: { internalAnalysisVi: 'Internal only' },
        },
      ],
    });
    expect(strippedDirect.messages).toHaveLength(1);
    expect(strippedDirect.messages[0]?.id).toBe('m1');
    expect(
      (strippedDirect.messages[0] as Record<string, unknown>).whisperMetadata,
    ).toBeUndefined();
    expect(strippedDirect.session.messageCount).toBe(1);
    expect(strippedDirect.session.lastMessagePreview).toBeNull();

    // Full controller verification across GET /sessions, GET /sessions/:id, POST /sessions/:id/messages
    const { proxy } = createStubProxy(async (opts) => {
      if (opts.url.includes('/internal/chatbot/storefront/sessions?')) {
        return okJson({
          success: true,
          data: {
            sessions: [
              {
                id: 'sess-sf-leak',
                lastMessageVisibility: 'INTERNAL_WHISPER',
                lastMessagePreview: '@TryVibe AI nội bộ không được lộ',
                whisperMetadata: { internalAnalysisVi: 'SECRET' },
              },
            ],
          },
        });
      }
      if (
        opts.method === 'GET' &&
        opts.url.includes('/internal/chatbot/storefront/sessions/sess-sf-leak')
      ) {
        return okJson({
          success: true,
          data: {
            session: { id: 'sess-sf-leak', messageCount: 3 },
            messages: [
              {
                id: 'pub-1',
                visibility: 'PUBLIC',
                contentRedacted: 'Tôi muốn hỏi về size áo',
              },
              {
                id: 'whisp-1',
                visibility: 'INTERNAL_WHISPER',
                contentRedacted: '@TryVibe AI kiểm tra đơn khách này',
                whisperMetadata: { internalAnalysisVi: 'SECRET_INTERNAL_ANALYSIS' },
              },
              {
                id: 'whisp-2',
                visibility: 'INTERNAL_WHISPER',
                contentRedacted: 'Thẻ tham mưu nội bộ',
                whisperMetadata: { internalAnalysisVi: 'SECRET_CARD' },
              },
            ],
          },
        });
      }
      if (
        opts.method === 'POST' &&
        opts.url.includes('/internal/chatbot/storefront/sessions/sess-sf-leak/messages')
      ) {
        return okJson({
          success: true,
          data: {
            session: { id: 'sess-sf-leak', messageCount: 2 },
            message: {
              id: 'pub-reply',
              visibility: 'PUBLIC',
              contentRedacted: 'Dạ TryVibe Fashion Store xin hỗ trợ bạn ạ!',
              whisperMetadata: { internalAnalysisVi: 'ROGUE_META' },
            },
            messages: [
              {
                id: 'pub-reply',
                visibility: 'PUBLIC',
                contentRedacted: 'Dạ TryVibe Fashion Store xin hỗ trợ bạn ạ!',
              },
              {
                id: 'whisp-rogue',
                visibility: 'INTERNAL_WHISPER',
                contentRedacted: 'KHÔNG ĐƯỢC LỘ',
              },
            ],
          },
        });
      }
      if (opts.url.includes('/v1/orders/me')) {
        return okJson({ success: true, data: [] });
      }
      return okJson({ success: true, data: {} });
    });

    const { jwtVerifier, realtimeGateway, rootRealtimeGateway } = createTestGateways(
      config,
      proxy,
      redis,
      { 'tok-sf-cust': customer },
    );

    const storefrontCtrl = new StorefrontStage9aChatController(
      config,
      proxy,
      redis,
      jwtVerifier,
      realtimeGateway,
      rootRealtimeGateway,
    );

    // 1. GET /bff/v1/storefront/chat/sessions
    const listCap = createCaptureRes();
    await storefrontCtrl.listSessions(
      {},
      createMockReq({ authorization: 'Bearer tok-sf-cust' }),
      listCap.res,
    );
    expect(listCap.getStatus()).toBe(HttpStatus.OK);
    const listJson = JSON.stringify(listCap.getBody());
    expect(listJson).not.toContain('INTERNAL_WHISPER');
    expect(listJson).not.toContain('whisperMetadata');
    expect(listJson).not.toContain('@TryVibe AI nội bộ');

    // 2. GET /bff/v1/storefront/chat/sessions/:id
    const detailCap = createCaptureRes();
    await storefrontCtrl.getSessionById(
      'sess-sf-leak',
      createMockReq({ authorization: 'Bearer tok-sf-cust' }),
      detailCap.res,
    );
    expect(detailCap.getStatus()).toBe(HttpStatus.OK);
    const detailBody = detailCap.getBody() as {
      data: { session: { messageCount: number }; messages: Array<{ id: string }> };
    };
    expect(detailBody.data.messages.map((m) => m.id)).toEqual(['pub-1']);
    expect(detailBody.data.session.messageCount).toBe(1);
    const detailJson = JSON.stringify(detailBody);
    expect(detailJson).not.toContain('INTERNAL_WHISPER');
    expect(detailJson).not.toContain('SECRET_INTERNAL_ANALYSIS');
    expect(detailJson).not.toContain('whisperMetadata');

    // 3. POST /bff/v1/storefront/chat/sessions/:id/messages
    const sendCap = createCaptureRes();
    await storefrontCtrl.sendMessage(
      'sess-sf-leak',
      { message: 'Áo sơ mi này có size M không?' },
      createMockReq({ authorization: 'Bearer tok-sf-cust' }),
      sendCap.res,
    );
    expect(sendCap.getStatus()).toBe(HttpStatus.OK);
    const sendBody = sendCap.getBody() as {
      data: { message: Record<string, unknown>; messages: Array<{ id: string }> };
    };
    expect(sendBody.data.messages.map((m) => m.id)).toEqual(['pub-reply']);
    expect(sendBody.data.message.whisperMetadata).toBeUndefined();
    const sendJson = JSON.stringify(sendBody);
    expect(sendJson).not.toContain('INTERNAL_WHISPER');
    expect(sendJson).not.toContain('KHÔNG ĐƯỢC LỘ');
    expect(sendJson).not.toContain('ROGUE_META');
  });

  // ============================================================================
  // 6. Free-Form Whisper AI Auto-Order Hydration (0 orders & 2 real orders, NO #ORD- typed),
  //    customerOrders Role Projection & Shared ORDER_STAFF <-> SUPER_ADMIN Session Detail
  // ============================================================================

  it('free-form whisper-ai: ALWAYS hydrates mentionableOrdersHint even without #ORD- code (0 orders, 2 real orders, upstream timeout-safe) and projects customerOrders by role', async () => {
    const config = createMockConfig();
    const redis = createStatefulRedis();
    const { audit } = createAuditSpy();
    const staff = makeUser(Role.ORDER_STAFF, { sub: 'staff-freeform-01' });
    const superAdmin = makeUser(Role.SUPER_ADMIN, { sub: 'admin-freeform-01' });
    const customerWith2Orders = '22222222-3333-4444-8555-666666666666';
    const customerWith0Orders = '33333333-4444-4555-8666-777777777777';

    const nowMs = Date.now();
    const daysAgoIso = (days: number) => new Date(nowMs - days * 86_400_000).toISOString();
    let failOrdersUpstream = false;

    const { proxy, calls } = createStubProxy(async (opts) => {
      if (opts.url.includes('/access-check')) {
        return okJson({ success: true, data: { exists: true, channel: ChatChannel.STOREFRONT } });
      }
      if (
        opts.method === 'GET' &&
        opts.url.includes('/internal/chatbot/admin/sessions/sess-ff-2orders')
      ) {
        return okJson({
          success: true,
          data: {
            session: {
              id: 'sess-ff-2orders',
              channel: ChatChannel.STOREFRONT,
              status: ChatSessionStatus.AGENT_HANDLING,
              aiMuted: true,
              userId: customerWith2Orders,
            },
          },
        });
      }
      if (
        opts.method === 'GET' &&
        opts.url.includes('/internal/chatbot/admin/sessions/sess-ff-0orders')
      ) {
        return okJson({
          success: true,
          data: {
            session: {
              id: 'sess-ff-0orders',
              channel: ChatChannel.STOREFRONT,
              status: ChatSessionStatus.AGENT_HANDLING,
              aiMuted: true,
              userId: customerWith0Orders,
            },
          },
        });
      }
      if (opts.url.endsWith('/v1/orders/me')) {
        if (failOrdersUpstream) {
          throw new Error('ECONNREFUSED order-rma');
        }
        if (opts.extraHeaders?.['x-user-id'] === customerWith2Orders) {
          return okJson({
            success: true,
            data: [
              {
                orderCode: 'ORD-2026-0901',
                status: 'DELIVERED',
                paymentStatus: 'PAID',
                createdAt: daysAgoIso(5),
                deliveredAt: daysAgoIso(2),
                grandTotalVnd: 1_590_000,
                cost_price_vnd: 720_000,
                weighted_avg_cost_vnd: 700_000,
                items: [{ productName: 'Đầm Lụa Satin Vàng Đồng', qty: 1 }],
              },
              {
                orderCode: 'ORD-2026-0850',
                status: 'SHIPPING',
                paymentStatus: 'PAID',
                createdAt: daysAgoIso(1),
                deliveredAt: null,
                grandTotalVnd: 890_000,
                cost_price_vnd: 390_000,
                items: [{ productName: 'Áo Sơ Mi Lụa Kem', qty: 2 }],
              },
            ],
          });
        }
        return okJson({ success: true, data: [] });
      }
      if (opts.url.includes('/v1/receipts/by-order/ORD-2026-0901')) {
        return okJson({
          success: true,
          data: [{ receiptNumber: 'BL-202612-0901', receiptType: 'PAYMENT' }],
        });
      }
      if (opts.url.includes('/v1/receipts/by-order/')) {
        return okJson({ success: true, data: [] });
      }
      if (opts.url.includes('/whisper-ai')) {
        const sentBody = (opts.body ?? {}) as {
          promptText?: string;
          mentionableOrdersHint?: Array<Record<string, unknown>>;
        };
        const hintOrders = sentBody.mentionableOrdersHint ?? [];
        const injectedOrders = hintOrders.map((o) => ({
          ...o,
          customerPhone: '0901234345',
          shippingAddress: '123 Lê Lợi, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
          cost_price_vnd: 720_000,
          weighted_avg_cost_vnd: 700_000,
        }));
        return okJson({
          success: true,
          data: {
            sessionId: opts.url.includes('sess-ff-2orders') ? 'sess-ff-2orders' : 'sess-ff-0orders',
            channel: ChatChannel.STOREFRONT,
            sessionStatus: ChatSessionStatus.AGENT_HANDLING,
            aiMuted: true,
            aiMutedPreserved: true,
            promptMessage: {
              id: 'msg-ff-p1',
              sessionId: 'sess-ff-2orders',
              seqNo: 5,
              senderType: ChatSenderType.HUMAN_AGENT,
              visibility: ChatMessageVisibility.INTERNAL_WHISPER,
              contentRedacted: sentBody.promptText ?? '',
              createdAt: '2026-12-20T12:00:00.000Z',
            },
            whisperMessage: {
              id: 'msg-ff-w1',
              sessionId: 'sess-ff-2orders',
              seqNo: 6,
              senderType: ChatSenderType.AI_ASSISTANT,
              visibility: ChatMessageVisibility.INTERNAL_WHISPER,
              contentRedacted:
                hintOrders.length > 0
                  ? `Khách có ${hintOrders.length} đơn hàng.`
                  : 'Khách hàng trong phiên này hiện chưa có đơn hàng nào được ghi nhận trên hệ thống.',
              whisperMetadata: {
                internalAnalysisVi:
                  hintOrders.length > 0
                    ? `Khách có ${hintOrders.length} đơn hàng.`
                    : 'Khách hàng trong phiên này hiện chưa có đơn hàng nào được ghi nhận trên hệ thống.',
                intentMode: WhisperIntentMode.ORDER_LOOKUP,
                orderSnapshotCard:
                  hintOrders.length > 0
                    ? {
                        orderCode: String(hintOrders[0].orderCode),
                        orderStatus: String(hintOrders[0].status),
                        paymentStatus: 'PAID',
                        totalVnd: Number(hintOrders[0].totalVnd ?? 0),
                        customerPhone: '0901234345',
                        shippingAddress: '123 Lê Lợi, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
                        cost_price_vnd: 720_000,
                      }
                    : null,
                customerOrders: injectedOrders,
                customerOrderTotalCount: hintOrders.length,
                policyCheckResult: {
                  status: WhisperPolicyCheckStatus.NEEDS_MANUAL_REVIEW,
                  daysSinceDelivery: null,
                  returnWindowDays: 7,
                  summaryVi: 'Tra cứu đơn hàng khách hàng.',
                  reasonsVi: [],
                  matchedRuleCodes: ['RULE_HUMAN_HANDOVER_SOP'],
                },
                stockAvailabilityItems: [],
                suggestedCustomerReplyVi: 'Dạ TryVibe Fashion Store đã kiểm tra thông tin ạ.',
                citations: [],
                aiMutedPreserved: true,
                mentionedOrderCodes: [],
                visibilityLevel: ChatProofViewLevel.FULL_UNREDACTED,
              },
              createdAt: '2026-12-20T12:00:01.000Z',
            },
            metadata: {
              internalAnalysisVi:
                hintOrders.length > 0
                  ? `Khách có ${hintOrders.length} đơn hàng.`
                  : 'Khách hàng trong phiên này hiện chưa có đơn hàng nào được ghi nhận trên hệ thống.',
              intentMode: WhisperIntentMode.ORDER_LOOKUP,
              orderSnapshotCard:
                hintOrders.length > 0
                  ? {
                      orderCode: String(hintOrders[0].orderCode),
                      orderStatus: String(hintOrders[0].status),
                      paymentStatus: 'PAID',
                      totalVnd: Number(hintOrders[0].totalVnd ?? 0),
                      customerPhone: '0901234345',
                      shippingAddress: '123 Lê Lợi, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
                      cost_price_vnd: 720_000,
                    }
                  : null,
              customerOrders: injectedOrders,
              customerOrderTotalCount: hintOrders.length,
              policyCheckResult: {
                status: WhisperPolicyCheckStatus.NEEDS_MANUAL_REVIEW,
                daysSinceDelivery: null,
                returnWindowDays: 7,
                summaryVi: 'Tra cứu đơn hàng khách hàng.',
                reasonsVi: [],
                matchedRuleCodes: ['RULE_HUMAN_HANDOVER_SOP'],
              },
              stockAvailabilityItems: [],
              suggestedCustomerReplyVi: 'Dạ TryVibe Fashion Store đã kiểm tra thông tin ạ.',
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

    const { realtimeGateway, rootRealtimeGateway } = createTestGateways(config, proxy, redis);
    const controller = new AdminStage9aChatbotController(
      config,
      proxy,
      redis,
      audit,
      realtimeGateway,
      rootRealtimeGateway,
    );

    // 1. Free-form prompt WITHOUT #ORD- code when customer has 2 real orders (ORDER_STAFF)
    const cap2Orders = createCaptureRes();
    await controller.invokeChatSessionWhisperAi(
      'sess-ff-2orders',
      { promptText: '@TryVibe AI kiểm tra xem có đơn hàng ko' },
      createMockReq({ authorization: 'Bearer jwt-staff-ff' }),
      cap2Orders.res,
      staff,
    );
    expect(cap2Orders.getStatus()).toBe(HttpStatus.OK);

    const copilotCall2 = calls.find(
      (c) => c.url.includes('/sess-ff-2orders/whisper-ai'),
    );
    expect(copilotCall2).toBeDefined();
    const sentToCopilot2 = copilotCall2?.body as {
      mentionedOrderCodes?: string[];
      mentionableOrdersHint?: Array<{ orderCode: string; receiptNumber?: string | null }>;
    };
    expect(sentToCopilot2.mentionedOrderCodes).toBeUndefined();
    expect(sentToCopilot2.mentionableOrdersHint).toHaveLength(2);
    expect(sentToCopilot2.mentionableOrdersHint?.map((o) => o.orderCode)).toEqual(
      expect.arrayContaining(['ORD-2026-0901', 'ORD-2026-0850']),
    );
    expect(
      sentToCopilot2.mentionableOrdersHint?.find((o) => o.orderCode === 'ORD-2026-0901')
        ?.receiptNumber,
    ).toBe('BL-202612-0901');

    // ORDER_STAFF gets masked PII & 0 Layer-5 cost on customerOrders AND orderSnapshotCard
    const staffRespBody = cap2Orders.getBody() as {
      data: {
        metadata: {
          intentMode: string;
          customerOrderTotalCount: number;
          customerOrders: Array<Record<string, unknown>>;
        };
      };
    };
    expect(staffRespBody.data.metadata.intentMode).toBe(WhisperIntentMode.ORDER_LOOKUP);
    expect(staffRespBody.data.metadata.customerOrderTotalCount).toBe(2);
    expect(staffRespBody.data.metadata.customerOrders).toHaveLength(2);
    expect(staffRespBody.data.metadata.customerOrders[0].customerPhone).toBe('090****345');
    expect(staffRespBody.data.metadata.customerOrders[0].shippingAddress).toBe(
      'Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
    );
    expect(JSON.stringify(staffRespBody)).not.toContain('0901234345');
    expect(JSON.stringify(staffRespBody)).not.toContain('123 Lê Lợi');
    expect(findMatchingKeys(staffRespBody, FORBIDDEN_LAYER5_COST_KEY_RE)).toEqual([]);

    // 2. Second call within 20s reuses LRU cache (0 extra /v1/orders/me calls!)
    const ordersMeCountBefore = calls.filter((c) => c.url.endsWith('/v1/orders/me')).length;
    const cap2Cached = createCaptureRes();
    await controller.invokeChatSessionWhisperAi(
      'sess-ff-2orders',
      { promptText: '@TryVibe AI khách này đặt đơn nào chưa' },
      createMockReq({ authorization: 'Bearer jwt-staff-ff' }),
      cap2Cached.res,
      staff,
    );
    expect(cap2Cached.getStatus()).toBe(HttpStatus.OK);
    expect(calls.filter((c) => c.url.endsWith('/v1/orders/me')).length).toBe(ordersMeCountBefore);

    // 3. Free-form prompt when customer has 0 real orders -> mentionableOrdersHint: []
    const cap0Orders = createCaptureRes();
    await controller.invokeChatSessionWhisperAi(
      'sess-ff-0orders',
      { promptText: '@TryVibe AI kiểm tra xem có đơn hàng ko' },
      createMockReq({ authorization: 'Bearer jwt-super-ff' }),
      cap0Orders.res,
      superAdmin,
    );
    expect(cap0Orders.getStatus()).toBe(HttpStatus.OK);
    const copilotCall0 = calls.find(
      (c) => c.url.includes('/sess-ff-0orders/whisper-ai'),
    );
    const sentToCopilot0 = copilotCall0?.body as {
      mentionableOrdersHint?: unknown[];
    };
    expect(sentToCopilot0.mentionableOrdersHint).toEqual([]);

    // 4. Upstream error during hydration MUST NOT fail whisper call!
    controller.onModuleDestroy();
    failOrdersUpstream = true;
    const capResilient = createCaptureRes();
    await controller.invokeChatSessionWhisperAi(
      'sess-ff-2orders',
      { promptText: '@TryVibe AI chính sách giao hàng / bảo quản lụa' },
      createMockReq({ authorization: 'Bearer jwt-staff-ff' }),
      capResilient.res,
      staff,
    );
    expect(capResilient.getStatus()).toBe(HttpStatus.OK);
  });

  it('shared INTERNAL_WHISPER thread: BOTH ORDER_STAFF and SUPER_ADMIN see the thread with strict role-based PII projection on GET session detail', async () => {
    const config = createMockConfig();
    const redis = createStatefulRedis();
    const { audit } = createAuditSpy();
    const staff = makeUser(Role.ORDER_STAFF, { sub: 'staff-viewer-1' });
    const superAdmin = makeUser(Role.SUPER_ADMIN, { sub: 'admin-viewer-1' });

    const sharedDetailFromCopilot = {
      success: true,
      data: {
        session: {
          id: 'sess-shared-whisper-1',
          channel: ChatChannel.STOREFRONT,
          status: ChatSessionStatus.AGENT_HANDLING,
          aiMuted: true,
          attributedOrderCode: 'ORD-2026-0901',
        },
        messages: [
          {
            id: 'msg-pub-1',
            sessionId: 'sess-shared-whisper-1',
            seqNo: 1,
            senderType: ChatSenderType.USER,
            visibility: ChatMessageVisibility.PUBLIC,
            contentRedacted: 'Shop ơi kiểm tra giúp em đơn hàng của em ạ',
            createdAt: '2026-12-20T11:00:00.000Z',
          },
          {
            id: 'msg-wh-super-1',
            sessionId: 'sess-shared-whisper-1',
            seqNo: 2,
            senderType: ChatSenderType.AI_ASSISTANT,
            visibility: ChatMessageVisibility.INTERNAL_WHISPER,
            contentRedacted: 'Khách có 1 đơn hàng #ORD-2026-0901.',
            whisperMetadata: {
              internalAnalysisVi: 'Khách có 1 đơn hàng #ORD-2026-0901.',
              intentMode: WhisperIntentMode.ORDER_LOOKUP,
              orderSnapshotCard: {
                orderCode: 'ORD-2026-0901',
                orderStatus: 'DELIVERED',
                paymentStatus: 'PAID',
                totalVnd: 1_590_000,
                customerPhone: '0901234345',
                shippingAddress: '123 Lê Lợi, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
                cost_price_vnd: 720_000,
              },
              customerOrders: [
                {
                  orderCode: 'ORD-2026-0901',
                  status: 'DELIVERED',
                  totalVnd: 1_590_000,
                  customerPhone: '0901234345',
                  weighted_avg_cost_vnd: 700_000,
                },
              ],
              customerOrderTotalCount: 1,
              suggestedCustomerReplyVi: 'Dạ TryVibe Fashion Store đã kiểm tra đơn hàng ạ.',
              visibilityLevel: ChatProofViewLevel.FULL_UNREDACTED,
            },
            createdAt: '2026-12-20T11:01:00.000Z',
          },
          {
            id: 'msg-wh-staff-2',
            sessionId: 'sess-shared-whisper-1',
            seqNo: 3,
            senderType: ChatSenderType.AI_ASSISTANT,
            visibility: ChatMessageVisibility.INTERNAL_WHISPER,
            contentRedacted: 'Kiểm tra lại đơn #ORD-2026-0901.',
            whisperMetadata: {
              internalAnalysisVi: 'Kiểm tra lại đơn #ORD-2026-0901.',
              intentMode: WhisperIntentMode.POLICY_RETURN_CHECK,
              orderSnapshotCard: {
                orderCode: 'ORD-2026-0901',
                orderStatus: 'DELIVERED',
                paymentStatus: 'PAID',
                totalVnd: 1_590_000,
                customerPhone: '090****345',
                shippingAddress: 'Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
              },
              suggestedCustomerReplyVi: 'Dạ TryVibe Fashion Store hỗ trợ ngay ạ.',
              visibilityLevel: ChatProofViewLevel.PARTIAL_STAFF_REDACTED,
            },
            createdAt: '2026-12-20T11:02:00.000Z',
          },
        ],
      },
    };

    const { proxy } = createStubProxy(async (opts) => {
      if (opts.url.includes('/internal/chatbot/admin/sessions/sess-shared-whisper-1')) {
        return okJson(structuredClone(sharedDetailFromCopilot));
      }
      if (opts.url.includes('/v1/orders/ORD-2026-0901')) {
        return okJson({
          success: true,
          data: {
            orderCode: 'ORD-2026-0901',
            status: 'DELIVERED',
            grandTotalVnd: 1_590_000,
            customerName: 'Nguyễn Minh Anh',
            customerPhone: '0901234345',
            shippingAddress: '123 Lê Lợi, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
          },
        });
      }
      return okJson({ success: true, data: [] });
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

    // 1. ORDER_STAFF opens shared session -> sees BOTH whispers, ALL PII masked, 0 WAC/COGS
    const staffCap = createCaptureRes();
    await controller.getChatbotSessionDetail(
      'sess-shared-whisper-1',
      createMockReq(),
      staffCap.res,
      staff,
    );
    expect(staffCap.getStatus()).toBe(HttpStatus.OK);
    const staffDetail = staffCap.getBody() as {
      data: {
        messages: Array<{
          id: string;
          visibility: string;
          whisperMetadata?: {
            visibilityLevel: string;
            orderSnapshotCard?: Record<string, unknown>;
            customerOrders?: Array<Record<string, unknown>>;
          };
        }>;
      };
    };
    const staffWhispers = staffDetail.data.messages.filter(
      (m) => m.visibility === ChatMessageVisibility.INTERNAL_WHISPER,
    );
    expect(staffWhispers).toHaveLength(2);
    expect(staffWhispers[0].whisperMetadata?.visibilityLevel).toBe(
      ChatProofViewLevel.PARTIAL_STAFF_REDACTED,
    );
    expect(staffWhispers[0].whisperMetadata?.orderSnapshotCard?.customerPhone).toBe('090****345');
    expect(staffWhispers[0].whisperMetadata?.orderSnapshotCard?.shippingAddress).toBe(
      'Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
    );
    expect(staffWhispers[0].whisperMetadata?.customerOrders?.[0]?.customerPhone).toBe('090****345');
    expect(JSON.stringify(staffDetail)).not.toContain('0901234345');
    expect(JSON.stringify(staffDetail)).not.toContain('123 Lê Lợi');
    expect(findMatchingKeys(staffDetail, FORBIDDEN_LAYER5_COST_KEY_RE)).toEqual([]);

    // 2. SUPER_ADMIN opens shared session -> sees BOTH whispers with FULL unmasked PII
    const adminCap = createCaptureRes();
    await controller.getChatbotSessionDetail(
      'sess-shared-whisper-1',
      createMockReq(),
      adminCap.res,
      superAdmin,
    );
    expect(adminCap.getStatus()).toBe(HttpStatus.OK);
    const adminDetail = adminCap.getBody() as {
      data: {
        messages: Array<{
          id: string;
          visibility: string;
          whisperMetadata?: {
            visibilityLevel: string;
            orderSnapshotCard?: Record<string, unknown>;
          };
        }>;
      };
    };
    const adminWhispers = adminDetail.data.messages.filter(
      (m) => m.visibility === ChatMessageVisibility.INTERNAL_WHISPER,
    );
    expect(adminWhispers).toHaveLength(2);
    expect(adminWhispers[0].whisperMetadata?.orderSnapshotCard?.customerPhone).toBe('0901234345');
    // Even the whisper originally triggered by ORDER_STAFF is upgraded to full PII for SUPER_ADMIN
    expect(adminWhispers[1].whisperMetadata?.visibilityLevel).toBe(
      ChatProofViewLevel.FULL_UNREDACTED,
    );
    expect(adminWhispers[1].whisperMetadata?.orderSnapshotCard?.customerPhone).toBe('0901234345');
    expect(adminWhispers[1].whisperMetadata?.orderSnapshotCard?.shippingAddress).toBe(
      '123 Lê Lợi, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
    );
  });
});
