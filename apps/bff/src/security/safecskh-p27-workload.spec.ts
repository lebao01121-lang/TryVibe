import 'reflect-metadata';
import { HttpException, HttpStatus, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CHAT_ADMIN_QUEUE_ROOM,
  CHAT_SOCKET_EVENTS,
  ChatAgentChannelScope,
  ChatAgentPresenceStatus,
  ChatChannel,
  ChatPriorityTier,
  ChatSessionStatus,
  ClaimNextPrioritySessionReason,
  ErrorCode,
  getChatSessionRoom,
  HTTP_HEADERS,
  Role,
  ROLE_PERMISSIONS,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { Request, Response } from 'express';
import type { Server, Socket } from 'socket.io';
import { AdminStage9aChatbotController } from '../admin/admin-stage9a-chatbot.controller';
import {
  HttpProxyService,
  type ProxyRequestOptions,
  type ProxyResponseResult,
} from '../common/http-proxy.service';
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
    revalidateSecret: 'test-revalidate-secret-p27',
    internalServiceSecret: 'test-internal-secret-p27',
    guestOrderTokenSecret: 'test-guest-order-hmac-secret-p27',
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

function createMockReq(
  headers: Record<string, string> = {},
  body?: unknown,
): AuthenticatedRequest {
  return {
    headers: { ...headers },
    body,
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
    delByPatternSafe: vi.fn(async () => 0),
    incrWithTtlSafe: vi.fn(async () => null),
    ping: vi.fn(async () => true),
    isConnected: vi.fn(() => true),
  } as unknown as BffRedisService;

  return { redis, replayLists };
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
    to: vi.fn(() => ({
      emit: vi.fn(),
    })),
  } as unknown as Socket;

  return { socket, joinedRooms, clientEmits };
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
  config: BffConfig,
  handler: (opts: ProxyRequestOptions) => Promise<ProxyResponseResult> | ProxyResponseResult,
): { proxy: HttpProxyService; calls: ProxyRequestOptions[] } {
  const calls: ProxyRequestOptions[] = [];
  const realProxy = new HttpProxyService(config);
  vi.spyOn(realProxy, 'request').mockImplementation(async (opts) => {
    calls.push(opts);
    return (await handler(opts)) as ProxyResponseResult<never>;
  });
  return { proxy: realProxy, calls };
}

describe('SafeCSKH P2.7 — Agent Workload, Presence, Atomic Claim-Next & Admin-Only SLA Warning Routing', () => {
  afterEach(() => {
    clearChatReplayMemoryForTests();
    vi.restoreAllMocks();
  });

  // ============================================================================
  // 1. GET /api/v1/admin/chatbot/agents/workload
  // ============================================================================

  it('GET /api/v1/admin/chatbot/agents/workload enforces RBAC, auto-forces channel=STOREFRONT for ORDER_STAFF, allows SUPER_ADMIN full visibility, and transmits internal + tracing headers', async () => {
    const config = createMockConfig();
    const { redis } = createMockRedis();
    const jwtVerifier = {} as unknown as JwtVerifierService;
    const audit = { record: vi.fn(async () => 'audit-1') } as unknown as AuditLoggerService;

    const sampleRoster = {
      defaultWipCap: 5,
      totalOnlineAgents: 2,
      totalAwayAgents: 0,
      totalActiveWip: 3,
      totalWipCapacity: 10,
      totalAvailableSlots: 7,
      agents: [
        {
          agentId: 'user-order_staff',
          agentName: 'Nhân viên CSKH A',
          agentEmail: 'order_staff@tryvibe.vn',
          role: Role.ORDER_STAFF,
          status: ChatAgentPresenceStatus.ONLINE,
          activeWipCount: 2,
          wipCap: 5,
          availableSlots: 3,
          channelScope: ChatAgentChannelScope.STOREFRONT_ONLY,
          costPriceVnd: 120_000,
          contentUnmasked: '0901234567',
        },
      ],
    };

    const { proxy, calls } = createStubProxy(config, async () =>
      okJson({ success: true, data: sampleRoster }),
    );
    const ctrl = new AdminStage9aChatbotController(
      config,
      proxy,
      redis,
      audit,
      new RealtimeGateway(config, jwtVerifier, proxy, redis),
      new RootRealtimeGateway(config, jwtVerifier, proxy, redis),
    );
    const guard = new AdminPortalGuard(new Reflector(), config);

    const customer = makeUser(Role.CUSTOMER);
    const orderStaff = makeUser(Role.ORDER_STAFF);
    const warehouseMgr = makeUser(Role.WAREHOUSE_MANAGER);
    const superAdmin = makeUser(Role.SUPER_ADMIN);

    // RBAC Guard + controller enforcement: CUSTOMER blocked with 403; ORDER_STAFF / WAREHOUSE_MANAGER / SUPER_ADMIN allowed
    expect(() =>
      guard.canActivate(
        createGuardContext(
          customer,
          AdminStage9aChatbotController.prototype.getChatbotAgentWorkload as (
            ...args: never[]
          ) => unknown,
          AdminStage9aChatbotController as unknown as new (...args: never[]) => unknown,
        ),
      ),
    ).toThrow(HttpException);

    await expect(
      ctrl.getChatbotAgentWorkload(
        {},
        createMockReq() as unknown as Request,
        createCaptureRes().res,
        customer,
      ),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });

    expect(
      guard.canActivate(
        createGuardContext(
          warehouseMgr,
          AdminStage9aChatbotController.prototype.getChatbotAgentWorkload as (
            ...args: never[]
          ) => unknown,
          AdminStage9aChatbotController as unknown as new (...args: never[]) => unknown,
        ),
      ),
    ).toBe(true);

    // ORDER_STAFF omitting channel -> auto-forces channel=STOREFRONT + redacts Layer-5 cost & unmasked PII
    const staffRes = createCaptureRes();
    await ctrl.getChatbotAgentWorkload(
      {},
      createMockReq({
        [HTTP_HEADERS.CORRELATION_ID]: 'corr-p27-staff-workload',
        traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      }) as unknown as Request,
      staffRes.res,
      orderStaff,
    );
    expect(staffRes.getStatus()).toBe(HttpStatus.OK);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('GET');
    expect(calls[0]?.url).toBe(
      `${config.upstreams.mcpCopilotUrl}/internal/chatbot/admin/agents/workload?channel=STOREFRONT`,
    );
    expect(calls[0]?.extraHeaders?.['x-internal-secret']).toBe(config.internalServiceSecret);
    expect(calls[0]?.correlationId).toBe('corr-p27-staff-workload');
    expect(findKeyHits(staffRes.getBody(), FORBIDDEN_LAYER5_COST_KEYS)).toEqual([]);
    expect(findKeyHits(staffRes.getBody(), FORBIDDEN_UNMASKED_PII_KEYS)).toEqual([]);

    // ORDER_STAFF probing ADMIN_MCP channel -> blocked 403 FORBIDDEN (0 additional upstream calls)
    await expect(
      ctrl.getChatbotAgentWorkload(
        { channel: ChatChannel.ADMIN_MCP },
        createMockReq() as unknown as Request,
        createCaptureRes().res,
        orderStaff,
      ),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });
    expect(calls).toHaveLength(1);

    // SUPER_ADMIN omitting channel -> full visibility across ALL channels (no forced channel query param)
    const adminAllRes = createCaptureRes();
    await ctrl.getChatbotAgentWorkload(
      {},
      createMockReq() as unknown as Request,
      adminAllRes.res,
      superAdmin,
    );
    expect(adminAllRes.getStatus()).toBe(HttpStatus.OK);
    expect(calls[1]?.url).toBe(
      `${config.upstreams.mcpCopilotUrl}/internal/chatbot/admin/agents/workload`,
    );

    // SUPER_ADMIN explicitly filtering ADMIN_MCP -> forwarded cleanly
    const adminOpsRes = createCaptureRes();
    await ctrl.getChatbotAgentWorkload(
      { channel: ChatChannel.ADMIN_MCP },
      createMockReq() as unknown as Request,
      adminOpsRes.res,
      superAdmin,
    );
    expect(adminOpsRes.getStatus()).toBe(HttpStatus.OK);
    expect(calls[2]?.url).toBe(
      `${config.upstreams.mcpCopilotUrl}/internal/chatbot/admin/agents/workload?channel=ADMIN_MCP`,
    );

    // Invalid channel value -> 400 VALIDATION_ERROR
    const badChannelRes = createCaptureRes();
    await ctrl.getChatbotAgentWorkload(
      { channel: 'INVALID_CHANNEL' },
      createMockReq() as unknown as Request,
      badChannelRes.res,
      superAdmin,
    );
    expect(badChannelRes.getStatus()).toBe(HttpStatus.BAD_REQUEST);
    expect((badChannelRes.getBody() as { error: { code: string } }).error.code).toBe(
      ErrorCode.VALIDATION_ERROR,
    );

    // Real HttpProxyService wire-level header check (x-internal-secret + x-correlation-id + traceparent)
    const capturedHeaders: Record<string, string> = {};
    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const hdrs = new Headers(init?.headers);
      hdrs.forEach((v, k) => {
        capturedHeaders[k.toLowerCase()] = v;
      });
      return new globalThis.Response(JSON.stringify({ success: true, data: sampleRoster }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const wireProxy = new HttpProxyService(config);
    const wireCtrl = new AdminStage9aChatbotController(
      config,
      wireProxy,
      redis,
      audit,
      new RealtimeGateway(config, jwtVerifier, wireProxy, redis),
      new RootRealtimeGateway(config, jwtVerifier, wireProxy, redis),
    );
    const wireRes = createCaptureRes();
    await wireCtrl.getChatbotAgentWorkload(
      {},
      createMockReq({
        [HTTP_HEADERS.CORRELATION_ID]: 'corr-wire-check-01',
        traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      }) as unknown as Request,
      wireRes.res,
      orderStaff,
    );
    expect(wireRes.getStatus()).toBe(HttpStatus.OK);
    expect(capturedHeaders['x-internal-secret']).toBe(config.internalServiceSecret);
    expect(capturedHeaders['x-correlation-id']).toBe('corr-wire-check-01');
    expect(capturedHeaders.traceparent).toMatch(/^00-4bf92f3577b34da6a3ce929d0e0e4736-[0-9a-f]{16}-01$/);
  });

  // ============================================================================
  // 2. POST /api/v1/admin/chatbot/agents/presence
  // ============================================================================

  it('POST /api/v1/admin/chatbot/agents/presence enforces RBAC, validates wipCap (1..20) bounds, derives identity/channelScope strictly from JWT, and ignores forged body fields', async () => {
    const config = createMockConfig();
    const { redis } = createMockRedis();
    const jwtVerifier = {} as unknown as JwtVerifierService;
    const audit = { record: vi.fn(async () => 'audit-2') } as unknown as AuditLoggerService;

    const { proxy, calls } = createStubProxy(config, async (opts) => {
      const reqBody = opts.body as Record<string, unknown>;
      return okJson({
        success: true,
        data: {
          agentId: reqBody.agentId,
          agentName: reqBody.agentName,
          agentEmail: reqBody.agentEmail,
          role: reqBody.role,
          status: reqBody.status,
          activeWipCount: 1,
          wipCap: reqBody.wipCap ?? 5,
          availableSlots: Number(reqBody.wipCap ?? 5) - 1,
          channelScope: reqBody.channelScope,
          wacVnd: 250_000,
        },
      });
    });

    const ctrl = new AdminStage9aChatbotController(
      config,
      proxy,
      redis,
      audit,
      new RealtimeGateway(config, jwtVerifier, proxy, redis),
      new RootRealtimeGateway(config, jwtVerifier, proxy, redis),
    );
    const guard = new AdminPortalGuard(new Reflector(), config);

    const warehouseMgr = makeUser(Role.WAREHOUSE_MANAGER);
    const orderStaff = makeUser(Role.ORDER_STAFF, {
      sub: 'staff-auth-001',
      email: 'linh.cskh@tryvibe.vn',
    });
    const superAdmin = makeUser(Role.SUPER_ADMIN, {
      sub: 'super-auth-999',
      email: 'admin@tryvibe.vn',
    });

    // WAREHOUSE_MANAGER (read-only, missing CHATBOT_SESSION_HANDOVER) blocked 403 by guard & controller
    expect(() =>
      guard.canActivate(
        createGuardContext(
          warehouseMgr,
          AdminStage9aChatbotController.prototype.updateChatbotAgentPresence as (
            ...args: never[]
          ) => unknown,
          AdminStage9aChatbotController as unknown as new (...args: never[]) => unknown,
        ),
      ),
    ).toThrow(HttpException);

    await expect(
      ctrl.updateChatbotAgentPresence(
        { status: ChatAgentPresenceStatus.ONLINE, wipCap: 5 },
        createMockReq() as unknown as Request,
        createCaptureRes().res,
        warehouseMgr,
      ),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });

    // Validation bounds: wipCap = 0, wipCap = 21, non-integer wipCap = 4.5, invalid status -> 400 (0 upstream calls)
    for (const invalidPayload of [
      { status: ChatAgentPresenceStatus.ONLINE, wipCap: 0 },
      { status: ChatAgentPresenceStatus.ONLINE, wipCap: 21 },
      { status: ChatAgentPresenceStatus.ONLINE, wipCap: 4.5 },
      { status: 'BUSY', wipCap: 5 },
      { status: ChatAgentPresenceStatus.ONLINE, agentName: 'x'.repeat(121) },
    ]) {
      const badRes = createCaptureRes();
      await ctrl.updateChatbotAgentPresence(
        invalidPayload,
        createMockReq() as unknown as Request,
        badRes.res,
        orderStaff,
      );
      expect(badRes.getStatus()).toBe(HttpStatus.BAD_REQUEST);
      expect((badRes.getBody() as { error: { code: string } }).error.code).toBe(
        ErrorCode.VALIDATION_ERROR,
      );
    }
    expect(calls).toHaveLength(0);

    // ORDER_STAFF attempting to spoof agentId, agentEmail, role, channelScope in body -> strictly overridden from JWT!
    const staffPresenceRes = createCaptureRes();
    await ctrl.updateChatbotAgentPresence(
      {
        status: ChatAgentPresenceStatus.ONLINE,
        wipCap: 1,
        agentName: 'Phạm Linh CSKH',
        agentId: 'spoofed-super-admin-id',
        agentEmail: 'spoofed@evil.com',
        role: Role.SUPER_ADMIN,
        channelScope: ChatAgentChannelScope.ALL_CHANNELS,
      },
      createMockReq() as unknown as Request,
      staffPresenceRes.res,
      orderStaff,
    );
    expect(staffPresenceRes.getStatus()).toBe(HttpStatus.OK);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(
      `${config.upstreams.mcpCopilotUrl}/internal/chatbot/admin/agents/presence`,
    );
    expect(calls[0]?.body).toMatchObject({
      status: ChatAgentPresenceStatus.ONLINE,
      wipCap: 1,
      agentId: 'staff-auth-001',
      agentName: 'Phạm Linh CSKH',
      agentEmail: 'linh.cskh@tryvibe.vn',
      role: Role.ORDER_STAFF,
      channelScope: ChatAgentChannelScope.STOREFRONT_ONLY,
    });
    expect(findKeyHits(staffPresenceRes.getBody(), FORBIDDEN_LAYER5_COST_KEYS)).toEqual([]);

    // SUPER_ADMIN with upper boundary wipCap=20 & forged channelScope -> gets ALL_CHANNELS + authenticated identity
    const superPresenceRes = createCaptureRes();
    await ctrl.updateChatbotAgentPresence(
      {
        status: ChatAgentPresenceStatus.AWAY,
        wipCap: 20,
        agentId: 'forged-other-agent',
        channelScope: ChatAgentChannelScope.STOREFRONT_ONLY,
      },
      createMockReq() as unknown as Request,
      superPresenceRes.res,
      superAdmin,
    );
    expect(superPresenceRes.getStatus()).toBe(HttpStatus.OK);
    expect(calls[1]?.body).toMatchObject({
      status: ChatAgentPresenceStatus.AWAY,
      wipCap: 20,
      agentId: 'super-auth-999',
      agentName: 'admin@tryvibe.vn',
      agentEmail: 'admin@tryvibe.vn',
      role: Role.SUPER_ADMIN,
      channelScope: ChatAgentChannelScope.ALL_CHANNELS,
    });
  });

  // ============================================================================
  // 3. POST /api/v1/admin/chatbot/sessions/claim-next
  // ============================================================================

  it('POST /api/v1/admin/chatbot/sessions/claim-next enforces ORDER_STAFF 403 on ADMIN_MCP, strips bypassWipCap for non-SUPER_ADMIN, propagates 409 WIP_CAP_REACHED, broadcasts HANDOVER_TAKEN + Layer-5 redacts on 200 claimed, and handles QUEUE_EMPTY cleanly', async () => {
    const config = createMockConfig();
    const { redis, replayLists } = createMockRedis();
    const jwtVerifier = {} as unknown as JwtVerifierService;
    const auditRecord = vi.fn(async () => 'audit-claim-1');
    const audit = { record: auditRecord } as unknown as AuditLoggerService;

    let upstreamMode: 'WIP_CAP_REACHED' | 'CLAIMED_STOREFRONT' | 'CLAIMED_ADMIN_MCP' | 'QUEUE_EMPTY' =
      'WIP_CAP_REACHED';

    const { proxy, calls } = createStubProxy(config, async () => {
      if (upstreamMode === 'WIP_CAP_REACHED') {
        return okJson(
          {
            success: false,
            data: null,
            error: {
              code: 'WIP_CAP_REACHED',
              message: 'Bạn đã đạt trần tải WIP (5/5 phiên).',
              details: {
                claimed: false,
                session: null,
                reason: ClaimNextPrioritySessionReason.WIP_CAP_REACHED,
                agentWorkload: {
                  agentId: 'staff-claim-1',
                  agentName: 'order_staff@tryvibe.vn',
                  status: ChatAgentPresenceStatus.ONLINE,
                  activeWipCount: 5,
                  wipCap: 5,
                  availableSlots: 0,
                  channelScope: ChatAgentChannelScope.STOREFRONT_ONLY,
                  costPriceVnd: 99_000,
                },
              },
            },
          },
          HttpStatus.CONFLICT,
        );
      }
      if (upstreamMode === 'CLAIMED_STOREFRONT') {
        return okJson({
          success: true,
          data: {
            claimed: true,
            reason: ClaimNextPrioritySessionReason.CLAIMED,
            session: {
              id: 'sess-priority-sf-1',
              sessionCode: 'CSKH-9001',
              channel: ChatChannel.STOREFRONT,
              status: ChatSessionStatus.AGENT_HANDLING,
              aiMuted: true,
              assignedAgentId: 'staff-claim-1',
              costPrice: 350_000,
              wacVnd: 320_000,
              grossMarginPct: 48.5,
              contentUnmasked: 'CCCD 079201001234',
              contentEncryptedRef: 'enc:v2:secret',
            },
            agentWorkload: {
              agentId: 'staff-claim-1',
              agentName: 'order_staff@tryvibe.vn',
              status: ChatAgentPresenceStatus.ONLINE,
              activeWipCount: 2,
              wipCap: 5,
              availableSlots: 3,
              channelScope: ChatAgentChannelScope.STOREFRONT_ONLY,
            },
          },
        });
      }
      if (upstreamMode === 'CLAIMED_ADMIN_MCP') {
        return okJson({
          success: true,
          data: {
            claimed: true,
            reason: ClaimNextPrioritySessionReason.CLAIMED,
            session: {
              id: 'sess-priority-adm-1',
              sessionCode: 'OPS-7001',
              channel: ChatChannel.ADMIN_MCP,
              status: ChatSessionStatus.AGENT_HANDLING,
              aiMuted: true,
              assignedAgentId: 'super-claim-1',
              contentUnmasked: 'Secret PII',
            },
            agentWorkload: {
              agentId: 'super-claim-1',
              agentName: 'super_admin@tryvibe.vn',
              status: ChatAgentPresenceStatus.ONLINE,
              activeWipCount: 6,
              wipCap: 5,
              availableSlots: 0,
              channelScope: ChatAgentChannelScope.ALL_CHANNELS,
            },
          },
        });
      }
      return okJson({
        success: true,
        data: {
          claimed: false,
          session: null,
          reason: ClaimNextPrioritySessionReason.QUEUE_EMPTY,
          message: 'Hiện không còn phiên chờ nào phù hợp trong hàng đợi.',
          agentWorkload: {
            agentId: 'staff-claim-1',
            agentName: 'order_staff@tryvibe.vn',
            status: ChatAgentPresenceStatus.ONLINE,
            activeWipCount: 2,
            wipCap: 5,
            availableSlots: 3,
            channelScope: ChatAgentChannelScope.STOREFRONT_ONLY,
          },
        },
      });
    });

    const realtimeGw = new RealtimeGateway(config, jwtVerifier, proxy, redis);
    const rootGw = new RootRealtimeGateway(config, jwtVerifier, proxy, redis);
    const ioRealtime = createMockIoServer();
    const ioRoot = createMockIoServer();
    realtimeGw.server = ioRealtime.server;
    rootGw.server = ioRoot.server;

    const ctrl = new AdminStage9aChatbotController(
      config,
      proxy,
      redis,
      audit,
      realtimeGw,
      rootGw,
    );

    const warehouseMgr = makeUser(Role.WAREHOUSE_MANAGER);
    const orderStaff = makeUser(Role.ORDER_STAFF, { sub: 'staff-claim-1' });
    const catalogOp = makeUser(Role.CATALOG_AI_OPERATOR, { sub: 'catalog-claim-1' });
    const superAdmin = makeUser(Role.SUPER_ADMIN, { sub: 'super-claim-1' });

    // 1. WAREHOUSE_MANAGER blocked 403 (missing CHATBOT_SESSION_HANDOVER)
    await expect(
      ctrl.claimNextPriorityChatbotSession(
        {},
        createMockReq() as unknown as Request,
        createCaptureRes().res,
        warehouseMgr,
      ),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });

    // 2. ORDER_STAFF blocked 403 on ADMIN_MCP and PARTNER channels (0 upstream calls)
    await expect(
      ctrl.claimNextPriorityChatbotSession(
        { channel: ChatChannel.ADMIN_MCP },
        createMockReq() as unknown as Request,
        createCaptureRes().res,
        orderStaff,
      ),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });

    await expect(
      ctrl.claimNextPriorityChatbotSession(
        { channel: ChatChannel.PARTNER },
        createMockReq() as unknown as Request,
        createCaptureRes().res,
        orderStaff,
      ),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });
    expect(calls).toHaveLength(0);

    // 3. ORDER_STAFF with bypassWipCap=true -> stripped to false, forced channel=STOREFRONT, 409 WIP_CAP_REACHED propagated with agentWorkload & Layer-5 redaction
    upstreamMode = 'WIP_CAP_REACHED';
    const wipCapRes = createCaptureRes();
    await ctrl.claimNextPriorityChatbotSession(
      { bypassWipCap: true },
      createMockReq() as unknown as Request,
      wipCapRes.res,
      orderStaff,
    );
    expect(wipCapRes.getStatus()).toBe(HttpStatus.CONFLICT);
    expect(calls[0]?.url).toBe(
      `${config.upstreams.mcpCopilotUrl}/internal/chatbot/admin/sessions/claim-next`,
    );
    expect(calls[0]?.body).toMatchObject({
      agentId: 'staff-claim-1',
      agentName: 'order_staff@tryvibe.vn',
      agentRole: Role.ORDER_STAFF,
      channel: ChatChannel.STOREFRONT,
      bypassWipCap: false,
    });
    const wipBody = wipCapRes.getBody() as {
      code: string;
      error: { code: string; details: { agentWorkload: { activeWipCount: number; wipCap: number } } };
    };
    expect(wipBody.code).toBe('WIP_CAP_REACHED');
    expect(wipBody.error.code).toBe('WIP_CAP_REACHED');
    expect(wipBody.error.details.agentWorkload).toMatchObject({
      agentId: 'staff-claim-1',
      activeWipCount: 5,
      wipCap: 5,
      availableSlots: 0,
    });
    expect(findKeyHits(wipBody, FORBIDDEN_LAYER5_COST_KEYS)).toEqual([]);
    expect(ioRealtime.emitted).toHaveLength(0);
    expect(auditRecord).not.toHaveBeenCalled();

    // 4. CATALOG_AI_OPERATOR (non-SUPER_ADMIN) with bypassWipCap=true -> STILL stripped to false!
    upstreamMode = 'QUEUE_EMPTY';
    const catQueueRes = createCaptureRes();
    await ctrl.claimNextPriorityChatbotSession(
      { bypassWipCap: true, priorityTier: ChatPriorityTier.HIGH },
      createMockReq() as unknown as Request,
      catQueueRes.res,
      catalogOp,
    );
    expect(catQueueRes.getStatus()).toBe(HttpStatus.OK);
    expect(calls[1]?.body).toMatchObject({
      agentId: 'catalog-claim-1',
      agentRole: Role.CATALOG_AI_OPERATOR,
      priorityTier: ChatPriorityTier.HIGH,
      bypassWipCap: false,
    });

    // 5. ORDER_STAFF with empty body -> 200 claimed STOREFRONT session triggers HANDOVER_TAKEN broadcast to chat:<id> + admin:chat-queue & Layer-5 redacts response
    upstreamMode = 'CLAIMED_STOREFRONT';
    const claimedRes = createCaptureRes();
    await ctrl.claimNextPriorityChatbotSession(
      undefined,
      createMockReq() as unknown as Request,
      claimedRes.res,
      orderStaff,
    );
    expect(claimedRes.getStatus()).toBe(HttpStatus.OK);
    expect(calls[2]?.body).toMatchObject({
      agentId: 'staff-claim-1',
      channel: ChatChannel.STOREFRONT,
      bypassWipCap: false,
    });
    expect(findKeyHits(claimedRes.getBody(), FORBIDDEN_LAYER5_COST_KEYS)).toEqual([]);
    expect(findKeyHits(claimedRes.getBody(), FORBIDDEN_UNMASKED_PII_KEYS)).toEqual([]);
    expect(auditRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'CHATBOT_SESSION_CLAIM_NEXT',
        resourceId: 'sess-priority-sf-1',
        actorId: 'staff-claim-1',
      }),
    );

    for (const emitLog of [ioRealtime.emitted, ioRoot.emitted]) {
      expect(emitLog).toHaveLength(1);
      expect(emitLog[0]?.event).toBe(CHAT_SOCKET_EVENTS.HANDOVER_TAKEN);
      expect(emitLog[0]?.rooms).toEqual([
        getChatSessionRoom('sess-priority-sf-1'),
        CHAT_ADMIN_QUEUE_ROOM,
      ]);
    }
    expect(replayLists.get(`${CHAT_REPLAY_KEY_PREFIX}sess-priority-sf-1`)).toHaveLength(1);
    expect(replayLists.get(CHAT_ADMIN_QUEUE_REPLAY_KEY)).toHaveLength(1);

    // 6. SUPER_ADMIN with bypassWipCap=true on ADMIN_MCP -> bypassWipCap preserved, broadcasts to chat:<id> + admin:chat-queue:privileged, strips unmasked PII
    upstreamMode = 'CLAIMED_ADMIN_MCP';
    const superClaimRes = createCaptureRes();
    await ctrl.claimNextPriorityChatbotSession(
      {
        channel: ChatChannel.ADMIN_MCP,
        priorityTier: ChatPriorityTier.URGENT,
        bypassWipCap: true,
      },
      createMockReq() as unknown as Request,
      superClaimRes.res,
      superAdmin,
    );
    expect(superClaimRes.getStatus()).toBe(HttpStatus.OK);
    expect(calls[3]?.body).toMatchObject({
      agentId: 'super-claim-1',
      agentRole: Role.SUPER_ADMIN,
      channel: ChatChannel.ADMIN_MCP,
      priorityTier: ChatPriorityTier.URGENT,
      bypassWipCap: true,
    });
    expect(findKeyHits(superClaimRes.getBody(), FORBIDDEN_UNMASKED_PII_KEYS)).toEqual([]);
    expect(ioRealtime.emitted[1]?.event).toBe(CHAT_SOCKET_EVENTS.HANDOVER_TAKEN);
    expect(ioRealtime.emitted[1]?.rooms).toEqual([
      getChatSessionRoom('sess-priority-adm-1'),
      CHAT_ADMIN_QUEUE_PRIVILEGED_ROOM,
    ]);

    // 7. 200 QUEUE_EMPTY -> no extra broadcast, no extra audit
    const emitCountBefore = ioRealtime.emitted.length;
    const auditCountBefore = auditRecord.mock.calls.length;
    upstreamMode = 'QUEUE_EMPTY';
    const emptyRes = createCaptureRes();
    await ctrl.claimNextPriorityChatbotSession(
      {},
      createMockReq() as unknown as Request,
      emptyRes.res,
      orderStaff,
    );
    expect(emptyRes.getStatus()).toBe(HttpStatus.OK);
    expect((emptyRes.getBody() as { data: { claimed: boolean; reason: string } }).data).toMatchObject({
      claimed: false,
      reason: ClaimNextPrioritySessionReason.QUEUE_EMPTY,
    });
    expect(ioRealtime.emitted).toHaveLength(emitCountBefore);
    expect(auditRecord).toHaveBeenCalledTimes(auditCountBefore);
  });

  // ============================================================================
  // 4. POST /internal/realtime/chat-event with chat:sla:warning (Admin-Only Zero-Trust)
  // ============================================================================

  it('POST /internal/realtime/chat-event routes chat:sla:warning ONLY to admin queue rooms (STOREFRONT -> admin:chat-queue, ADMIN_MCP -> admin:chat-queue:privileged), NEVER emits to or replays into chat:<sessionId>', async () => {
    const config = createMockConfig();
    const { redis, replayLists } = createMockRedis();
    const { proxy } = createStubProxy(config, async (opts) => {
      if (opts.url.includes('/sessions/sess-sla-sf-1/access-check')) {
        return okJson({
          success: true,
          data: {
            exists: true,
            authorized: true,
            sessionId: 'sess-sla-sf-1',
            channel: ChatChannel.STOREFRONT,
            status: ChatSessionStatus.ESCALATED_TO_HUMAN,
            ownerUserId: 'user-customer',
          },
        });
      }
      return okJson({ success: false }, 404);
    });

    const tokenUsers: Record<string, JwtAccessPayload> = {
      'tok-customer': makeUser(Role.CUSTOMER),
      'tok-staff': makeUser(Role.ORDER_STAFF),
      'tok-super': makeUser(Role.SUPER_ADMIN),
    };
    const jwtVerifier = {
      verifyAccessToken: vi.fn(async (token: string) => {
        const found = tokenUsers[token];
        if (!found) throw new Error('Invalid token');
        return found;
      }),
    } as unknown as JwtVerifierService;

    const realtimeGw = new RealtimeGateway(config, jwtVerifier, proxy, redis);
    const rootGw = new RootRealtimeGateway(config, jwtVerifier, proxy, redis);
    const ioRealtime = createMockIoServer();
    const ioRoot = createMockIoServer();
    realtimeGw.server = ioRealtime.server;
    rootGw.server = ioRoot.server;

    const internalCtrl = new InternalRealtimeController(config, redis, realtimeGw, rootGw);

    // 0. Reject missing/invalid x-internal-secret on chat:sla:warning
    await expect(
      internalCtrl.broadcastChatEvent(
        {
          event: CHAT_SOCKET_EVENTS.SLA_WARNING,
          sessionId: 'sess-sla-sf-1',
          channel: ChatChannel.STOREFRONT,
        },
        createMockReq({ 'x-internal-secret': 'invalid-secret' }) as unknown as Request,
      ),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });

    // 1. STOREFRONT chat:sla:warning (even with forged broadcastToSessionRoom: true, notifyAdminQueue: false!)
    const sfRes = await internalCtrl.broadcastChatEvent(
      {
        event: CHAT_SOCKET_EVENTS.SLA_WARNING,
        sessionId: 'sess-sla-sf-1',
        channel: ChatChannel.STOREFRONT,
        status: ChatSessionStatus.ESCALATED_TO_HUMAN,
        broadcastToSessionRoom: true,
        notifyAdminQueue: false,
        payload: {
          sessionCode: 'CSKH-SLA-01',
          priorityTier: ChatPriorityTier.URGENT,
          remainingSeconds: 85,
          reason: 'SLA sắp quá hạn (< 2 phút)',
        },
      },
      createMockReq({ 'x-internal-secret': config.internalServiceSecret }) as unknown as Request,
    );

    expect(sfRes.success).toBe(true);
    expect(sfRes.data?.event).toBe(CHAT_SOCKET_EVENTS.SLA_WARNING);
    expect(sfRes.data?.broadcastToSessionRoom).toBe(false);
    expect(sfRes.data?.notifyAdminQueue).toBe(true);
    expect(sfRes.data?.room).toBe(CHAT_ADMIN_QUEUE_ROOM);
    expect(sfRes.data?.rooms).toEqual([CHAT_ADMIN_QUEUE_ROOM]);
    expect(sfRes.data?.rooms).not.toContain(getChatSessionRoom('sess-sla-sf-1'));

    for (const emitLog of [ioRealtime.emitted, ioRoot.emitted]) {
      expect(emitLog).toHaveLength(1);
      expect(emitLog[0]?.event).toBe(CHAT_SOCKET_EVENTS.SLA_WARNING);
      expect(emitLog[0]?.rooms).toEqual([CHAT_ADMIN_QUEUE_ROOM]);
      expect(emitLog[0]?.rooms).not.toContain(getChatSessionRoom('sess-sla-sf-1'));
    }

    // Customer session replay buffer MUST remain completely empty (0 SLA warnings recorded for customer!)
    expect(replayLists.get(`${CHAT_REPLAY_KEY_PREFIX}sess-sla-sf-1`)).toBeUndefined();
    expect(replayLists.get(CHAT_ADMIN_QUEUE_REPLAY_KEY)).toHaveLength(1);

    // 2. ADMIN_MCP chat:sla:warning -> ONLY admin:chat-queue:privileged (NEVER chat:<sessionId> and NEVER admin:chat-queue!)
    const adminOpsRes = await internalCtrl.broadcastChatEvent(
      {
        event: CHAT_SOCKET_EVENTS.SLA_WARNING,
        sessionId: 'sess-sla-adm-1',
        channel: ChatChannel.ADMIN_MCP,
        status: ChatSessionStatus.ESCALATED_TO_HUMAN,
        payload: {
          sessionCode: 'OPS-SLA-02',
          priorityTier: ChatPriorityTier.HIGH,
          remainingSeconds: 60,
        },
      },
      createMockReq({ 'x-internal-secret': config.internalServiceSecret }) as unknown as Request,
    );

    expect(adminOpsRes.success).toBe(true);
    expect(adminOpsRes.data?.room).toBe(CHAT_ADMIN_QUEUE_PRIVILEGED_ROOM);
    expect(adminOpsRes.data?.rooms).toEqual([CHAT_ADMIN_QUEUE_PRIVILEGED_ROOM]);
    expect(adminOpsRes.data?.rooms).not.toContain(getChatSessionRoom('sess-sla-adm-1'));
    expect(adminOpsRes.data?.rooms).not.toContain(CHAT_ADMIN_QUEUE_ROOM);

    for (const emitLog of [ioRealtime.emitted, ioRoot.emitted]) {
      expect(emitLog).toHaveLength(2);
      expect(emitLog[1]?.event).toBe(CHAT_SOCKET_EVENTS.SLA_WARNING);
      expect(emitLog[1]?.rooms).toEqual([CHAT_ADMIN_QUEUE_PRIVILEGED_ROOM]);
      expect(emitLog[1]?.rooms).not.toContain(getChatSessionRoom('sess-sla-adm-1'));
    }
    expect(replayLists.get(`${CHAT_REPLAY_KEY_PREFIX}sess-sla-adm-1`)).toBeUndefined();

    // 3. Explicit broadcastToSessionRoom: false on non-SLA event also skips chat:<sessionId>
    const adminOnlyHandoverRes = await internalCtrl.broadcastChatEvent(
      {
        event: CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED,
        sessionId: 'sess-sla-sf-1',
        channel: ChatChannel.STOREFRONT,
        broadcastToSessionRoom: false,
        broadcastToAdminQueue: true,
        payload: { reason: 'Internal queue sync only' },
      },
      createMockReq({ 'x-internal-secret': config.internalServiceSecret }) as unknown as Request,
    );
    expect(adminOnlyHandoverRes.data?.rooms).toEqual([CHAT_ADMIN_QUEUE_ROOM]);
    expect(ioRealtime.emitted[2]?.rooms).toEqual([CHAT_ADMIN_QUEUE_ROOM]);
    expect(replayLists.get(`${CHAT_REPLAY_KEY_PREFIX}sess-sla-sf-1`)).toBeUndefined();

    // 4. Replay verification:
    //    - Customer joining chat:sess-sla-sf-1 gets ZERO SLA warnings!
    const customerSock = createMockSocket({
      id: 'sock-cust-1',
      auth: { token: 'tok-customer' },
    });
    const custSub = await realtimeGw.handleChatSubscribe(customerSock.socket, {
      sessionId: 'sess-sla-sf-1',
    });
    expect(custSub.ok).toBe(true);
    expect(
      customerSock.clientEmits.filter((e) => e.event === CHAT_SOCKET_EVENTS.SLA_WARNING),
    ).toHaveLength(0);

    //    - ORDER_STAFF joining admin:chat-queue gets ONLY STOREFRONT SLA warning (NEVER ADMIN_MCP!)
    const staffSock = createMockSocket({
      id: 'sock-staff-1',
      auth: { token: 'tok-staff' },
    });
    const staffSub = await realtimeGw.handleChatSubscribe(staffSock.socket, {
      adminQueue: true,
    });
    expect(staffSub.ok).toBe(true);
    expect(staffSock.joinedRooms).toEqual([CHAT_ADMIN_QUEUE_ROOM]);
    const staffSlaReplays = staffSock.clientEmits.filter(
      (e) => e.event === CHAT_SOCKET_EVENTS.SLA_WARNING,
    );
    expect(staffSlaReplays).toHaveLength(1);
    expect((staffSlaReplays[0]?.data as { sessionId: string }).sessionId).toBe('sess-sla-sf-1');

    //    - SUPER_ADMIN joining admin:chat-queue joins privileged room too & receives BOTH SLA warnings
    const superSock = createMockSocket({
      id: 'sock-super-1',
      auth: { token: 'tok-super' },
    });
    const superSub = await realtimeGw.handleChatSubscribe(superSock.socket, {
      adminQueue: true,
    });
    expect(superSub.ok).toBe(true);
    expect(superSock.joinedRooms).toEqual([
      CHAT_ADMIN_QUEUE_ROOM,
      CHAT_ADMIN_QUEUE_PRIVILEGED_ROOM,
    ]);
    const superSlaReplays = superSock.clientEmits.filter(
      (e) => e.event === CHAT_SOCKET_EVENTS.SLA_WARNING,
    );
    expect(superSlaReplays).toHaveLength(2);
    expect(superSlaReplays.map((e) => (e.data as { sessionId: string }).sessionId)).toEqual([
      'sess-sla-sf-1',
      'sess-sla-adm-1',
    ]);
  });
});
