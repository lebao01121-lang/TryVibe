import 'reflect-metadata';
import { HttpException, HttpStatus, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CHAT_ADMIN_QUEUE_ROOM,
  CHAT_SOCKET_EVENTS,
  ChatChannel,
  ChatHandoverEventType,
  ChatQualityLabel,
  ChatSessionStatus,
  ErrorCode,
  getChatSessionRoom,
  hasPermission,
  Permission,
  Role,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { Response } from 'express';
import type { Server, Socket } from 'socket.io';
import { AdminStage9aChatbotController } from '../admin/admin-stage9a-chatbot.controller';
import type { CacheInvalidationService } from '../common/cache-invalidation.service';
import { HttpProxyService, type ProxyRequestOptions, type ProxyResponseResult } from '../common/http-proxy.service';
import type { BffRedisService } from '../common/redis.service';
import { DEFAULT_CSRF_ORIGINS, type BffConfig } from '../config/env';
import { InternalRealtimeController } from '../realtime/internal-realtime.controller';
import {
  CHAT_ADMIN_QUEUE_PRIVILEGED_ROOM,
  CHAT_ADMIN_QUEUE_REPLAY_KEY,
  CHAT_REPLAY_KEY_PREFIX,
  clearChatReplayMemoryForTests,
  RealtimeGateway,
  RootRealtimeGateway,
} from '../realtime/realtime.gateway';
import { StorefrontBffService } from '../storefront/storefront-bff.controller';
import { StorefrontStage9aChatController } from '../storefront/storefront-stage9a-chat.controller';
import type { AuditLoggerService } from './audit-logger.service';
import type { AuthenticatedRequest } from './auth-types';
import { AdminPortalGuard } from './guards';
import type { JwtVerifierService } from './jwt-verifier.service';

const FORBIDDEN_LAYER5_COST_KEYS =
  /wac|cogs|landed_?cost|landed_?unit_?cost|gateway_?fee|net_?settled|cost_?price|unit_?cost|gross_?profit|net_?profit|profit_?vnd|profit_?pct|profit_?margin|gross_?margin|contribution_?margin|margin_?pct|margin_?vnd|import_?duty|shrinkage_?loss|shipping_?subsidy|inventory_?value|gianhap|gia_nhap/i;

const FORBIDDEN_UNMASKED_PII_KEYS = /content_?unmasked|content_?encrypted_?ref/i;

function findKeyHits(value: unknown, pattern: RegExp, path = ''): string[] {
  if (value === null || value === undefined || typeof value !== 'object') {
    return [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, idx) => findKeyHits(item, pattern, `${path}[${idx}]`));
  }
  const hits: string[] = [];
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const nextPath = path ? `${path}.${key}` : key;
    if (pattern.test(key)) {
      hits.push(nextPath);
    }
    hits.push(...findKeyHits(entry, pattern, nextPath));
  }
  return hits;
}

function createMockBffConfig(): BffConfig {
  return {
    serviceName: '@atelier/bff',
    port: 4000,
    nodeEnv: 'production',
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
    internalServiceSecret: 'internal-secret-stage9a',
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

function makeUser(role: Role, overrides: Partial<JwtAccessPayload> = {}): JwtAccessPayload {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: `user-${role.toLowerCase()}`,
    email: `${role.toLowerCase()}@atelier.local`,
    roles: [role],
    permissions: [],
    supplierId: role === Role.SUPPLIER ? '11111111-1111-4111-8111-111111111101' : null,
    loyaltyTier: 'GOLD',
    mfaVerified: true,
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

function createMockReq(headers: Record<string, string> = {}): AuthenticatedRequest {
  return {
    headers: { ...headers },
    ip: '127.0.0.1',
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as AuthenticatedRequest;
}

function createGuardContext(
  user: JwtAccessPayload,
  handler: (...args: never[]) => unknown,
  controllerClass: new (...args: never[]) => unknown,
): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => ({ headers: {}, user }),
      getResponse: () => ({}),
      getNext: () => undefined,
    }),
    getHandler: () => handler,
    getClass: () => controllerClass,
  } as unknown as ExecutionContext;
}

function createMockRedis() {
  const replayLists = new Map<string, string[]>();
  const delByPatternSafe = vi.fn(async () => 3);

  const redis = {
    pushReplayEventSafe: vi.fn(async (key: string, value: string, maxItems: number) => {
      const list = replayLists.get(key) ?? [];
      list.push(value);
      if (list.length > maxItems) {
        list.splice(0, list.length - maxItems);
      }
      replayLists.set(key, list);
      return true;
    }),
    getReplayEventsSafe: vi.fn(async (key: string) => replayLists.get(key) ?? []),
    getSafe: vi.fn(async () => null),
    setSafe: vi.fn(async () => true),
    delSafe: vi.fn(async () => 1),
    delByPatternSafe,
    incrWithTtlSafe: vi.fn(async () => null),
    ping: vi.fn(async () => true),
    isConnected: vi.fn(() => true),
  } as unknown as BffRedisService;

  return { redis, replayLists, delByPatternSafe };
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

function createMockSocket(opts: {
  id: string;
  auth?: Record<string, unknown>;
  headers?: Record<string, string>;
}) {
  const joinedRooms: string[] = [];
  const clientEmits: Array<{ event: string; data: unknown }> = [];
  const roomEmits: Array<{ room: string; event: string; data: unknown }> = [];

  const socket = {
    id: opts.id,
    data: {},
    handshake: {
      auth: opts.auth ?? {},
      headers: opts.headers ?? {},
      address: '127.0.0.1',
    },
    join: vi.fn(async (room: string) => {
      joinedRooms.push(room);
    }),
    emit: vi.fn((event: string, data: unknown) => {
      clientEmits.push({ event, data });
    }),
    to: vi.fn((room: string) => ({
      emit: vi.fn((event: string, data: unknown) => {
        roomEmits.push({ room, event, data });
      }),
    })),
  } as unknown as Socket;

  return { socket, joinedRooms, clientEmits, roomEmits };
}

function createStubProxy(
  handler: (opts: ProxyRequestOptions) => Promise<ProxyResponseResult> | ProxyResponseResult,
): { proxy: HttpProxyService; calls: ProxyRequestOptions[] } {
  const calls: ProxyRequestOptions[] = [];
  const realProxy = new HttpProxyService(createMockBffConfig());
  const requestSpy = vi.spyOn(realProxy, 'request').mockImplementation(async (opts) => {
    calls.push(opts);
    return (await handler(opts)) as ProxyResponseResult<never>;
  });
  void requestSpy;
  return { proxy: realProxy, calls };
}

describe('Stage 9A (P1): Chatbot Socket.io Realtime, RBAC Scope, 2FA PII Unmask, HITL & Partner Copilot', () => {
  afterEach(() => {
    clearChatReplayMemoryForTests();
    vi.restoreAllMocks();
  });

  // ============================================================================
  // DoD #2 & #3: Socket.io Chat Rooms, 7 Events, Replay Buffer & Auth Guards
  // ============================================================================

  it('DoD #2/#3: POST /internal/realtime/chat-event dispatches handover & message events to chat:<id> and admin:chat-queue in < 1s with 60s Redis replay', async () => {
    const config = createMockBffConfig();
    const { redis, replayLists } = createMockRedis();
    const { proxy } = createStubProxy(async () => ({
      status: 200,
      ok: true,
      body: { success: true, data: {} },
      rawText: '{}',
      contentType: 'application/json',
      setCookies: [],
    }));
    const jwtVerifier = {
      verifyAccessToken: vi.fn(async () => makeUser(Role.ORDER_STAFF)),
      verifyRequestOptional: vi.fn(async () => null),
    } as unknown as JwtVerifierService;

    const realtimeGateway = new RealtimeGateway(config, jwtVerifier, proxy, redis);
    const rootGateway = new RootRealtimeGateway(config, jwtVerifier, proxy, redis);
    const ioRealtime = createMockIoServer();
    const ioRoot = createMockIoServer();
    realtimeGateway.server = ioRealtime.server;
    rootGateway.server = ioRoot.server;

    const internalCtrl = new InternalRealtimeController(
      config,
      redis,
      realtimeGateway,
      rootGateway,
    );

    // Reject missing/invalid x-internal-secret
    await expect(
      internalCtrl.broadcastChatEvent(
        {
          event: CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED,
          sessionId: 'sess-001',
        },
        createMockReq({ 'x-internal-secret': 'wrong-secret' }),
      ),
    ).rejects.toThrow(HttpException);

    const sessionId = 'sess-handover-001';
    const eventsToBroadcast = [
      {
        event: CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED,
        status: ChatSessionStatus.ESCALATED_TO_HUMAN,
        aiMuted: false,
        payload: { eventType: ChatHandoverEventType.USER_REQUESTED, reason: 'Cần gặp tư vấn viên' },
      },
      {
        event: CHAT_SOCKET_EVENTS.HANDOVER_TAKEN,
        status: ChatSessionStatus.AGENT_HANDLING,
        aiMuted: true,
        payload: { assignedAgentId: 'staff-1', assignedAgentName: 'Phạm Linh' },
      },
      {
        event: CHAT_SOCKET_EVENTS.MESSAGE,
        status: ChatSessionStatus.AGENT_HANDLING,
        aiMuted: true,
        payload: { message: { id: 'msg-human-1', senderType: 'HUMAN_AGENT', contentRedacted: 'Chào chị, em hỗ trợ ngay!' } },
      },
      {
        event: CHAT_SOCKET_EVENTS.HANDOVER_RELEASED,
        status: ChatSessionStatus.ACTIVE,
        aiMuted: false,
        payload: { releasedBy: 'staff-1' },
      },
    ];

    const startedAt = performance.now();
    for (const item of eventsToBroadcast) {
      const res = await internalCtrl.broadcastChatEvent(
        {
          ...item,
          sessionId,
          channel: ChatChannel.STOREFRONT,
        },
        createMockReq({ 'x-internal-secret': config.internalServiceSecret }),
      );
      expect(res.success).toBe(true);
      expect(res.data?.broadcasted).toBe(true);
      expect(res.data?.rooms).toEqual([getChatSessionRoom(sessionId), CHAT_ADMIN_QUEUE_ROOM]);
    }
    const elapsedMs = performance.now() - startedAt;
    expect(elapsedMs).toBeLessThan(1000);

    // Verify BOTH /realtime and / gateways received all 4 events on BOTH rooms
    for (const emitLog of [ioRealtime.emitted, ioRoot.emitted]) {
      expect(emitLog).toHaveLength(4);
      expect(emitLog.map((e) => e.event)).toEqual([
        CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED,
        CHAT_SOCKET_EVENTS.HANDOVER_TAKEN,
        CHAT_SOCKET_EVENTS.MESSAGE,
        CHAT_SOCKET_EVENTS.HANDOVER_RELEASED,
      ]);
      for (const entry of emitLog) {
        expect(entry.rooms).toEqual([getChatSessionRoom(sessionId), CHAT_ADMIN_QUEUE_ROOM]);
      }
    }

    // Verify 60s Redis replay buffer keys populated for both chat:<sessionId> and admin:chat-queue
    expect(replayLists.get(`${CHAT_REPLAY_KEY_PREFIX}${sessionId}`)).toHaveLength(4);
    expect(replayLists.get(CHAT_ADMIN_QUEUE_REPLAY_KEY)).toHaveLength(4);
  });

  it('DoD #2/#3: Socket.io chat:subscribe & chat:typing block non-owners, block CUSTOMER on admin:chat-queue, block ORDER_STAFF on ADMIN_MCP, and replay 60s buffer to owner/admin', async () => {
    const config = createMockBffConfig();
    const { redis } = createMockRedis();
    const { proxy } = createStubProxy(async (opts) => {
      if (opts.url.includes('/sessions/sess-guest-a/access-check')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              exists: true,
              authorized: true,
              sessionId: 'sess-guest-a',
              channel: ChatChannel.STOREFRONT,
              status: ChatSessionStatus.AGENT_HANDLING,
              ownerUserId: 'user-customer',
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.url.includes('/sessions/sess-admin-mcp/access-check')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              exists: true,
              authorized: true,
              sessionId: 'sess-admin-mcp',
              channel: ChatChannel.ADMIN_MCP,
              status: ChatSessionStatus.ACTIVE,
              ownerUserId: 'user-super_admin',
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      return {
        status: 404,
        ok: false,
        body: { success: false },
        rawText: '{}',
        contentType: 'application/json',
        setCookies: [],
      };
    });

    const tokenUsers: Record<string, JwtAccessPayload> = {
      'tok-customer': makeUser(Role.CUSTOMER),
      'tok-order-staff': makeUser(Role.ORDER_STAFF),
      'tok-super-admin': makeUser(Role.SUPER_ADMIN, { mfaVerified: true }),
    };

    const jwtVerifier = {
      verifyAccessToken: vi.fn(async (token: string) => {
        const u = tokenUsers[token];
        if (!u) throw new Error('Invalid token');
        return u;
      }),
    } as unknown as JwtVerifierService;

    const gateway = new RealtimeGateway(config, jwtVerifier, proxy, redis);
    const rootGateway = new RootRealtimeGateway(config, jwtVerifier, proxy, redis);
    gateway.server = createMockIoServer().server;
    rootGateway.server = createMockIoServer().server;

    // Pre-buffer 1 event into sess-guest-a so reconnect replay is verified
    const internalCtrl = new InternalRealtimeController(config, redis, gateway, rootGateway);
    await internalCtrl.broadcastChatEvent(
      {
        event: CHAT_SOCKET_EVENTS.HANDOVER_TAKEN,
        sessionId: 'sess-guest-a',
        channel: ChatChannel.STOREFRONT,
        status: ChatSessionStatus.AGENT_HANDLING,
        aiMuted: true,
        payload: { assignedAgentId: 'user-order_staff' },
      },
      createMockReq({ 'x-internal-secret': config.internalServiceSecret }),
    );

    // 1. Unauthenticated Guest CANNOT join any chat room (Zero-Trust Socket.io Policy)
    const guestB = createMockSocket({
      id: 'sock-guest-b',
      auth: { guestSessionId: 'guest-bob-999' },
    });
    const bobJoin = await gateway.handleChatSubscribe(guestB.socket, {
      sessionId: 'sess-guest-a',
    });
    expect(bobJoin.ok).toBe(false);
    expect(bobJoin.error).toContain('AUTH_REQUIRED_FOR_SERVICE');
    expect(guestB.joinedRooms).toHaveLength(0);

    // 2. Authenticated CUSTOMER owner CAN join own room, receives replayed handover event, and can emit chat:typing
    const ownerCustomerSock = createMockSocket({
      id: 'sock-customer-owner',
      auth: { token: 'tok-customer' },
    });
    const aliceJoin = await gateway.handleChatSubscribe(ownerCustomerSock.socket, {
      sessionId: 'sess-guest-a',
    });
    expect(aliceJoin.ok).toBe(true);
    expect(aliceJoin.room).toBe('chat:sess-guest-a');
    expect(aliceJoin.replayedCount).toBe(1);
    expect(ownerCustomerSock.clientEmits[0]?.event).toBe(CHAT_SOCKET_EVENTS.HANDOVER_TAKEN);

    const typingAck = await gateway.handleChatTyping(ownerCustomerSock.socket, {
      sessionId: 'sess-guest-a',
      isTyping: true,
    });
    expect(typingAck.ok).toBe(true);
    expect(ownerCustomerSock.roomEmits[0]).toMatchObject({
      room: 'chat:sess-guest-a',
      event: CHAT_SOCKET_EVENTS.TYPING,
    });

    // 3. CUSTOMER CANNOT join admin:chat-queue
    const customerSock = createMockSocket({
      id: 'sock-customer',
      auth: { token: 'tok-customer' },
    });
    const custQueue = await gateway.handleChatSubscribe(customerSock.socket, {
      room: CHAT_ADMIN_QUEUE_ROOM,
    });
    expect(custQueue.ok).toBe(false);
    expect(custQueue.error).toContain('FORBIDDEN');

    // 4. ORDER_STAFF CAN join admin:chat-queue & STOREFRONT room, but BLOCKED from ADMIN_MCP room!
    const staffSock = createMockSocket({
      id: 'sock-staff',
      auth: { token: 'tok-order-staff' },
    });
    const staffQueue = await gateway.handleChatSubscribe(staffSock.socket, {
      room: CHAT_ADMIN_QUEUE_ROOM,
    });
    expect(staffQueue.ok).toBe(true);
    expect(staffQueue.rooms).toContain(CHAT_ADMIN_QUEUE_ROOM);

    const staffAdminMcp = await gateway.handleChatSubscribe(staffSock.socket, {
      sessionId: 'sess-admin-mcp',
    });
    expect(staffAdminMcp.ok).toBe(false);
    expect(staffAdminMcp.error).toContain('FORBIDDEN');

    // 5. SUPER_ADMIN CAN join ADMIN_MCP room
    const adminSock = createMockSocket({
      id: 'sock-super-admin',
      auth: { token: 'tok-super-admin' },
    });
    const adminJoinMcp = await gateway.handleChatSubscribe(adminSock.socket, {
      sessionId: 'sess-admin-mcp',
    });
    expect(adminJoinMcp.ok).toBe(true);
    expect(adminJoinMcp.room).toBe('chat:sess-admin-mcp');
  });

  // ============================================================================
  // DoD #5: Strict Role Scope, Layer-5 Redaction & 2FA PII Unmask Audit
  // ============================================================================

  it('DoD #5: enforces ORDER_STAFF STOREFRONT-only scope, WAREHOUSE_MANAGER read-only, Layer-5 redaction (0 cost keys), and SUPER_ADMIN + 2FA + AuditLoggerService BEFORE unmask-pii', async () => {
    const config = createMockBffConfig();
    const { redis, delByPatternSafe } = createMockRedis();
    const callOrder: string[] = [];

    const auditRecord = vi.fn(async () => {
      callOrder.push('audit.record');
      return 'audit-uuid-pii-999';
    });
    const audit = { record: auditRecord } as unknown as AuditLoggerService;

    const { proxy, calls } = createStubProxy(async (opts) => {
      callOrder.push(`proxy:${opts.method}:${new URL(opts.url).pathname}`);
      if (opts.url.includes('/sessions/sess-admin-mcp')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              session: { id: 'sess-admin-mcp', channel: ChatChannel.ADMIN_MCP, status: 'ACTIVE' },
              messages: [],
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.url.includes('/unmask-pii')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              sessionId: 'sess-storefront-1',
              messages: [
                {
                  id: 'msg-1',
                  contentRedacted: 'CCCD [REDACTED_CCCD]',
                  contentUnmasked: 'CCCD 001098012345',
                },
              ],
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.url.includes('/promote-to-rag')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              promotedRagDocId: 'rag_doc_promoted_01',
              costPriceVnd: 999_000,
              wacVnd: 850_000,
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      return {
        status: 200,
        ok: true,
        body: {
          success: true,
          data: {
            session: {
              id: 'sess-storefront-1',
              channel: ChatChannel.STOREFRONT,
              status: ChatSessionStatus.ESCALATED_TO_HUMAN,
              costPriceVnd: 650_000,
              wacVnd: 620_000,
              grossMarginPct: 48.5,
            },
            messages: [
              {
                id: 'msg-1',
                contentRedacted: 'Số CCCD [REDACTED_CCCD], thẻ [REDACTED_BANK_CARD]',
                contentUnmasked: 'SHOULD_NEVER_LEAK_ON_GET',
                contentEncryptedRef: 'aes-gcm-cipher-secret',
                unitCostVnd: 500_000,
              },
            ],
          },
        },
        rawText: '{}',
        contentType: 'application/json',
        setCookies: [],
      };
    });

    const jwtVerifier = {
      verifyAccessToken: vi.fn(),
    } as unknown as JwtVerifierService;
    const realtimeGateway = new RealtimeGateway(config, jwtVerifier, proxy, redis);
    const rootGateway = new RootRealtimeGateway(config, jwtVerifier, proxy, redis);
    realtimeGateway.server = createMockIoServer().server;
    rootGateway.server = createMockIoServer().server;

    const controller = new AdminStage9aChatbotController(
      config,
      proxy,
      redis,
      audit,
      realtimeGateway,
      rootGateway,
    );

    const guard = new AdminPortalGuard(new Reflector(), config);
    const orderStaff = makeUser(Role.ORDER_STAFF);
    const warehouseMgr = makeUser(Role.WAREHOUSE_MANAGER);
    const catalogOp = makeUser(Role.CATALOG_AI_OPERATOR);
    const superAdminNo2fa = makeUser(Role.SUPER_ADMIN, { mfaVerified: false });
    const superAdminWith2fa = makeUser(Role.SUPER_ADMIN, { mfaVerified: true });

    // 1. ORDER_STAFF -> 403 on ADMIN_MCP session list filter & detail
    await expect(
      controller.listChatbotSessions(
        { channel: ChatChannel.ADMIN_MCP },
        createMockReq(),
        createCaptureRes().res,
        orderStaff,
      ),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });

    const staffDetailMcpRes = createCaptureRes();
    await controller.getChatbotSessionDetail(
      'sess-admin-mcp',
      createMockReq(),
      staffDetailMcpRes.res,
      orderStaff,
    );
    expect(staffDetailMcpRes.getStatus()).toBe(HttpStatus.FORBIDDEN);

    // 2. ORDER_STAFF -> 200 on STOREFRONT session with 0 Layer-5 cost keys & 0 unmasked PII keys
    const staffDetailSfRes = createCaptureRes();
    await controller.getChatbotSessionDetail(
      'sess-storefront-1',
      createMockReq(),
      staffDetailSfRes.res,
      orderStaff,
    );
    expect(staffDetailSfRes.getStatus()).toBe(HttpStatus.OK);
    expect(findKeyHits(staffDetailSfRes.getBody(), FORBIDDEN_LAYER5_COST_KEYS)).toEqual([]);
    expect(findKeyHits(staffDetailSfRes.getBody(), FORBIDDEN_UNMASKED_PII_KEYS)).toEqual([]);

    // 3. WAREHOUSE_MANAGER -> read-only: guard allows GET, blocks handover/annotate/moderate with 403
    expect(
      guard.canActivate(
        createGuardContext(
          warehouseMgr,
          AdminStage9aChatbotController.prototype.listChatbotSessions as (...args: never[]) => unknown,
          AdminStage9aChatbotController as unknown as new (...args: never[]) => unknown,
        ),
      ),
    ).toBe(true);
    expect(() =>
      guard.canActivate(
        createGuardContext(
          warehouseMgr,
          AdminStage9aChatbotController.prototype.takeoverSession as (...args: never[]) => unknown,
          AdminStage9aChatbotController as unknown as new (...args: never[]) => unknown,
        ),
      ),
    ).toThrow(HttpException);
    await expect(
      controller.takeoverSession(
        'sess-storefront-1',
        {},
        createMockReq(),
        createCaptureRes().res,
        warehouseMgr,
      ),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });

    // 4. CATALOG_AI_OPERATOR -> 200 on promote-to-rag (0 cost keys, cache flushed, audited), 403 on unmask-pii & flag-abuse
    const promoteRes = createCaptureRes();
    await controller.promoteMessageToRag(
      'msg-gap-1',
      {
        title: 'Chính sách giặt hấp Áo Dài Lụa',
        category: 'CARE_GUIDE',
        content: 'Áo dài lụa tơ tằm Bảo Lộc nên giặt khô hoặc giặt tay nước lạnh.',
        qualityLabel: ChatQualityLabel.THIEU_TRI_THUC_RAG,
      },
      createMockReq(),
      promoteRes.res,
      catalogOp,
    );
    expect(promoteRes.getStatus()).toBe(HttpStatus.OK);
    expect(findKeyHits(promoteRes.getBody(), FORBIDDEN_LAYER5_COST_KEYS)).toEqual([]);
    expect(delByPatternSafe).toHaveBeenCalledWith('copilot:cache:*');

    await expect(
      controller.unmaskSessionPii(
        'sess-storefront-1',
        { reason: 'Kiểm tra đơn hàng khiếu nại khách VIP' },
        createMockReq(),
        createCaptureRes().res,
        catalogOp,
      ),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });

    await expect(
      controller.unmaskSessionPii(
        'sess-storefront-1',
        { reason: 'Kiểm tra đơn hàng khiếu nại khách VIP' },
        createMockReq(),
        createCaptureRes().res,
        orderStaff,
      ),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });

    await expect(
      controller.flagAbuseSession(
        'sess-storefront-1',
        { reason: 'Spam prompt injection' },
        createMockReq(),
        createCaptureRes().res,
        catalogOp,
      ),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });

    // 5. SUPER_ADMIN WITHOUT 2FA -> 403 MFA_REQUIRED on unmask-pii (0 audit writes, 0 unmask proxy calls)
    auditRecord.mockClear();
    callOrder.length = 0;
    let no2faError: HttpException | null = null;
    try {
      await controller.unmaskSessionPii(
        'sess-storefront-1',
        { reason: 'Đối soát hoàn tiền giao dịch tranh chấp' },
        createMockReq(),
        createCaptureRes().res,
        superAdminNo2fa,
      );
    } catch (err) {
      no2faError = err as HttpException;
    }
    expect(no2faError).toBeInstanceOf(HttpException);
    expect(no2faError?.getStatus()).toBe(HttpStatus.FORBIDDEN);
    expect(
      (no2faError?.getResponse() as { error?: { code?: string } })?.error?.code,
    ).toBe(ErrorCode.MFA_REQUIRED);
    expect(auditRecord).not.toHaveBeenCalled();

    // 6. SUPER_ADMIN WITH 2FA -> 200 AND writes 1 CHATBOT_PII_UNMASKED audit row BEFORE calling mcp-copilot!
    const unmaskRes = createCaptureRes();
    await controller.unmaskSessionPii(
      'sess-storefront-1',
      { reason: 'Đối soát giao dịch hoàn tiền theo yêu cầu pháp lý' },
      createMockReq(),
      unmaskRes.res,
      superAdminWith2fa,
    );
    expect(unmaskRes.getStatus()).toBe(HttpStatus.OK);
    expect(auditRecord).toHaveBeenCalledTimes(1);
    expect(auditRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: superAdminWith2fa.sub,
        action: 'CHATBOT_PII_UNMASKED',
        resourceType: 'chat_session',
        resourceId: 'sess-storefront-1',
        throwOnError: true,
      }),
    );
    // Strict ordering guarantee: audit write happened BEFORE downstream unmask fetch
    expect(callOrder[0]).toBe('audit.record');
    expect(callOrder[1]).toContain('/unmask-pii');

    const unmaskBody = unmaskRes.getBody() as {
      data?: { auditLogId?: string; messages?: Array<{ contentUnmasked?: string }> };
    };
    expect(unmaskBody.data?.auditLogId).toBe('audit-uuid-pii-999');
    expect(unmaskBody.data?.messages?.[0]?.contentUnmasked).toBe('CCCD 001098012345');

    // Verify forwarded unmask request passed mfaVerified=true & auditLogId to mcp-copilot
    const unmaskProxyCall = calls.find((c) => c.url.includes('/unmask-pii'));
    expect(unmaskProxyCall?.body).toMatchObject({
      mfaVerified: true,
      auditLogId: 'audit-uuid-pii-999',
    });

    // 7. Fail-closed guarantee: if AuditLoggerService throws, unmask-pii returns 503 and NEVER calls mcp-copilot
    const prevCallCount = calls.length;
    auditRecord.mockRejectedValueOnce(new Error('auth_db unavailable'));
    const failClosedRes = createCaptureRes();
    await controller.unmaskSessionPii(
      'sess-storefront-1',
      { reason: 'Kiểm tra fail-closed khi auth_db bị lỗi' },
      createMockReq(),
      failClosedRes.res,
      superAdminWith2fa,
    );
    expect(failClosedRes.getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect(calls.length).toBe(prevCallCount);

    // 8. Canonical Stage 9A RBAC permission matrix verification
    expect(hasPermission(Role.SUPER_ADMIN, Permission.CHATBOT_SESSION_MODERATE)).toBe(true);
    expect(hasPermission(Role.CATALOG_AI_OPERATOR, Permission.CHATBOT_SESSION_ANNOTATE)).toBe(true);
    expect(hasPermission(Role.CATALOG_AI_OPERATOR, Permission.CHATBOT_SESSION_MODERATE)).toBe(false);
    expect(hasPermission(Role.WAREHOUSE_MANAGER, Permission.CHATBOT_SESSION_READ)).toBe(true);
    expect(hasPermission(Role.WAREHOUSE_MANAGER, Permission.CHATBOT_SESSION_HANDOVER)).toBe(false);
    expect(hasPermission(Role.ORDER_STAFF, Permission.CHATBOT_SESSION_HANDOVER)).toBe(true);
    expect(hasPermission(Role.ORDER_STAFF, Permission.CHATBOT_SESSION_ANNOTATE)).toBe(false);
  });

  // ============================================================================
  // DoD #6: Real GARMENT_IMAGE_PROCESSED HITL Approval Endpoint
  // ============================================================================

  it('DoD #6: POST /api/v1/admin/chatbot/hitl/garment-approve approves GARMENT_IMAGE_PROCESSED, updates mcp-copilot hitl_status=APPROVED, and writes auth_db audit log', async () => {
    const config = createMockBffConfig();
    const { redis } = createMockRedis();
    const auditRecord = vi.fn(async () => 'audit-garment-777');
    const audit = { record: auditRecord } as unknown as AuditLoggerService;

    const { proxy, calls } = createStubProxy(async () => ({
      status: 200,
      ok: true,
      body: {
        success: true,
        data: {
          sessionId: 'copilot-sess-01',
          messageId: 'copilot-msg-02',
          traceId: 'trace-garment-01',
          hitlStatus: 'APPROVED',
          costPriceVnd: 450_000,
        },
      },
      rawText: '{}',
      contentType: 'application/json',
      setCookies: [],
    }));

    const jwtVerifier = { verifyAccessToken: vi.fn() } as unknown as JwtVerifierService;
    const realtimeGateway = new RealtimeGateway(config, jwtVerifier, proxy, redis);
    const rootGateway = new RootRealtimeGateway(config, jwtVerifier, proxy, redis);

    const controller = new AdminStage9aChatbotController(
      config,
      proxy,
      redis,
      audit,
      realtimeGateway,
      rootGateway,
    );

    const catalogOp = makeUser(Role.CATALOG_AI_OPERATOR);
    const orderStaff = makeUser(Role.ORDER_STAFF);

    // ORDER_STAFF blocked with 403
    await expect(
      controller.approveGarmentImageHitl(
        { sessionId: 'copilot-sess-01', traceId: 'trace-garment-01', jobId: 'job-garment-9' },
        createMockReq(),
        createCaptureRes().res,
        orderStaff,
      ),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });

    // CATALOG_AI_OPERATOR succeeds, writes GARMENT_IMAGE_HITL_APPROVED audit, updates mcp-copilot
    const approveRes = createCaptureRes();
    await controller.approveGarmentImageHitl(
      {
        sessionId: 'copilot-sess-01',
        messageId: 'copilot-msg-02',
        traceId: 'trace-garment-01',
        cardId: 'card-garment-01',
        jobId: 'job-garment-9',
        note: 'Ảnh tách nền 3:4 đạt chuẩn chất lượng Atelier',
      },
      createMockReq({ authorization: 'Bearer op-jwt-token' }),
      approveRes.res,
      catalogOp,
    );

    expect(approveRes.getStatus()).toBe(HttpStatus.OK);
    expect(auditRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: catalogOp.sub,
        action: 'GARMENT_IMAGE_HITL_APPROVED',
        resourceType: 'garment_hitl_decision',
      }),
    );

    const mcpCall = calls.find((c) => c.url.includes('/internal/chatbot/admin/hitl/decision'));
    expect(mcpCall).toBeDefined();
    expect(mcpCall?.body).toMatchObject({
      sessionId: 'copilot-sess-01',
      traceId: 'trace-garment-01',
      decision: 'APPROVED',
      decidedBy: catalogOp.sub,
      auditLogId: 'audit-garment-777',
    });

    const respBody = approveRes.getBody() as {
      success?: boolean;
      data?: { approved?: boolean; hitlStatus?: string; auditLogId?: string };
    };
    expect(respBody.success).toBe(true);
    expect(respBody.data?.approved).toBe(true);
    expect(respBody.data?.hitlStatus).toBe('APPROVED');
    expect(respBody.data?.auditLogId).toBe('audit-garment-777');
    expect(findKeyHits(respBody, FORBIDDEN_LAYER5_COST_KEYS)).toEqual([]);
  });

  // ============================================================================
  // Fix B14: Legacy /bff/v1/storefront/rag/query & Storefront Chat Rate Limit
  // ============================================================================

  it('Fix B14 & Storefront Chat: reroutes /bff/v1/storefront/rag/query to mcp-copilot:4010 and enforces 20 req/min rate limit + header scrubbing on storefront chat sessions', async () => {
    const config = createMockBffConfig();
    const { redis } = createMockRedis();
    const { proxy, calls } = createStubProxy(async () => ({
      status: 200,
      ok: true,
      body: {
        success: true,
        data: {
          citations: [{ title: 'Chính sách đổi size 7–14 ngày & xóa ảnh thử đồ sau 15 phút' }],
          costPriceVnd: 320_000,
        },
      },
      rawText: '{}',
      contentType: 'application/json',
      setCookies: [],
    }));
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => null),
      verifyAccessToken: vi.fn(),
    } as unknown as JwtVerifierService;
    const cacheInvalidation = {
      invalidateAndRevalidate: vi.fn(),
    } as unknown as CacheInvalidationService;

    const storefrontSvc = new StorefrontBffService(
      config,
      redis,
      proxy,
      cacheInvalidation,
      jwtVerifier,
    );

    const ragRes = createCaptureRes();
    await storefrontSvc.handleRagQuery(
      { query: 'Chính sách đổi size trong bao nhiêu ngày?' },
      createMockReq({
        'x-user-id': 'spoofed-admin',
        'x-actor-roles': 'SUPER_ADMIN',
        'x-internal-secret': 'spoofed-secret',
      }),
      ragRes.res,
    );

    expect(ragRes.getStatus()).toBe(HttpStatus.OK);
    expect(calls[0]?.url).toBe(
      `${config.upstreams.mcpCopilotUrl}/internal/chatbot/storefront/rag-query`,
    );
    expect(calls[0]?.url).not.toContain('4002');
    expect(calls[0]?.extraHeaders?.['x-actor-roles']).toBe('GUEST_CUSTOMER');
    expect(findKeyHits(ragRes.getBody(), FORBIDDEN_LAYER5_COST_KEYS)).toEqual([]);

    // StorefrontStage9aChatController: 20 req/min rate limit bucket (21st request -> 429)
    const realtimeGateway = new RealtimeGateway(config, jwtVerifier, proxy, redis);
    const rootGateway = new RootRealtimeGateway(config, jwtVerifier, proxy, redis);
    const sfChatCtrl = new StorefrontStage9aChatController(
      config,
      proxy,
      redis,
      jwtVerifier,
      realtimeGateway,
      rootGateway,
    );

    for (let i = 1; i <= 20; i += 1) {
      const r = createCaptureRes();
      await sfChatCtrl.sendMessage(
        'sess-rl-1',
        { message: `Tin nhắn ${i}` },
        createMockReq({ 'x-guest-session-id': 'guest-rl-001' }),
        r.res,
      );
      expect(r.getStatus()).toBe(HttpStatus.OK);
    }

    const r21 = createCaptureRes();
    await sfChatCtrl.sendMessage(
      'sess-rl-1',
      { message: 'Tin nhắn vượt giới hạn 21' },
      createMockReq({ 'x-guest-session-id': 'guest-rl-001' }),
      r21.res,
    );
    expect(r21.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
  });

  it('Adversarial Audit: isolates ORDER_STAFF from live ADMIN_MCP/PARTNER broadcasts on admin:chat-queue, blocks WAREHOUSE_MANAGER chat:typing, and fails closed on ORDER_STAFF access-check errors', async () => {
    const config = createMockBffConfig();
    const { redis } = createMockRedis();
    const { proxy } = createStubProxy(async (opts) => {
      if (opts.url.includes('/sessions/sess-sf-ro/access-check')) {
        return {
          status: 200,
          ok: true,
          body: {
            success: true,
            data: {
              exists: true,
              authorized: true,
              sessionId: 'sess-sf-ro',
              channel: ChatChannel.STOREFRONT,
              status: ChatSessionStatus.AGENT_HANDLING,
            },
          },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      if (opts.url.includes('/sessions/sess-fail-closed/access-check')) {
        return {
          status: 503,
          ok: false,
          body: { success: false },
          rawText: '{}',
          contentType: 'application/json',
          setCookies: [],
        };
      }
      return {
        status: 200,
        ok: true,
        body: { success: true, data: {} },
        rawText: '{}',
        contentType: 'application/json',
        setCookies: [],
      };
    });

    const tokenUsers: Record<string, JwtAccessPayload> = {
      'tok-order-staff': makeUser(Role.ORDER_STAFF),
      'tok-super-admin': makeUser(Role.SUPER_ADMIN, { mfaVerified: true }),
      'tok-warehouse': makeUser(Role.WAREHOUSE_MANAGER),
    };
    const jwtVerifier = {
      verifyAccessToken: vi.fn(async (token: string) => {
        const u = tokenUsers[token];
        if (!u) throw new Error('Invalid token');
        return u;
      }),
    } as unknown as JwtVerifierService;

    const realtimeGateway = new RealtimeGateway(config, jwtVerifier, proxy, redis);
    const rootGateway = new RootRealtimeGateway(config, jwtVerifier, proxy, redis);
    const ioRealtime = createMockIoServer();
    const ioRoot = createMockIoServer();
    realtimeGateway.server = ioRealtime.server;
    rootGateway.server = ioRoot.server;
    const internalCtrl = new InternalRealtimeController(config, redis, realtimeGateway, rootGateway);

    // 1. ORDER_STAFF joins ONLY admin:chat-queue (NOT admin:chat-queue:privileged)
    const staffSock = createMockSocket({ id: 'sock-staff-iso', auth: { token: 'tok-order-staff' } });
    const staffSub = await realtimeGateway.handleChatSubscribe(staffSock.socket, {
      room: CHAT_ADMIN_QUEUE_ROOM,
    });
    expect(staffSub.ok).toBe(true);
    expect(staffSock.joinedRooms).toEqual([CHAT_ADMIN_QUEUE_ROOM]);
    expect(staffSock.joinedRooms).not.toContain(CHAT_ADMIN_QUEUE_PRIVILEGED_ROOM);

    // 2. SUPER_ADMIN joins BOTH admin:chat-queue and admin:chat-queue:privileged
    const adminSock = createMockSocket({ id: 'sock-admin-iso', auth: { token: 'tok-super-admin' } });
    const adminSub = await realtimeGateway.handleChatSubscribe(adminSock.socket, {
      room: CHAT_ADMIN_QUEUE_ROOM,
    });
    expect(adminSub.ok).toBe(true);
    expect(adminSock.joinedRooms).toContain(CHAT_ADMIN_QUEUE_ROOM);
    expect(adminSock.joinedRooms).toContain(CHAT_ADMIN_QUEUE_PRIVILEGED_ROOM);

    // 3. Broadcasting an ADMIN_MCP or PARTNER event NEVER targets CHAT_ADMIN_QUEUE_ROOM!
    for (const nonSfChannel of [ChatChannel.ADMIN_MCP, ChatChannel.PARTNER]) {
      ioRealtime.emitted.length = 0;
      const bcast = await internalCtrl.broadcastChatEvent(
        {
          event: CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED,
          sessionId: `sess-${nonSfChannel.toLowerCase()}`,
          channel: nonSfChannel,
          status: ChatSessionStatus.ESCALATED_TO_HUMAN,
        },
        createMockReq({ 'x-internal-secret': config.internalServiceSecret }),
      );
      expect(bcast.data?.rooms).toEqual([
        getChatSessionRoom(`sess-${nonSfChannel.toLowerCase()}`),
        CHAT_ADMIN_QUEUE_PRIVILEGED_ROOM,
      ]);
      expect(ioRealtime.emitted[0]?.rooms).not.toContain(CHAT_ADMIN_QUEUE_ROOM);
    }

    // 4. WAREHOUSE_MANAGER (read-only) CAN subscribe to read, CANNOT emit chat:typing
    const whSock = createMockSocket({ id: 'sock-wh-ro', auth: { token: 'tok-warehouse' } });
    const whSub = await realtimeGateway.handleChatSubscribe(whSock.socket, {
      sessionId: 'sess-sf-ro',
    });
    expect(whSub.ok).toBe(true);
    const whTyping = await realtimeGateway.handleChatTyping(whSock.socket, {
      sessionId: 'sess-sf-ro',
      isTyping: true,
    });
    expect(whTyping.ok).toBe(false);
    expect(whTyping.error).toContain('FORBIDDEN');
    expect(whSock.roomEmits).toHaveLength(0);

    // 5. ORDER_STAFF mutation fails closed (403) when access-check returns 503
    const audit = { record: vi.fn(async () => null) } as unknown as AuditLoggerService;
    const adminChatCtrl = new AdminStage9aChatbotController(
      config,
      proxy,
      redis,
      audit,
      realtimeGateway,
      rootGateway,
    );
    await expect(
      adminChatCtrl.takeoverSession(
        'sess-fail-closed',
        {},
        createMockReq(),
        createCaptureRes().res,
        makeUser(Role.ORDER_STAFF),
      ),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });
  });
});
