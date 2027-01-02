import 'reflect-metadata';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { HttpException, HttpStatus, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ADMIN_ONLY_CHAT_SOCKET_EVENTS,
  AdminChatbotInboxTab,
  CHAT_ADMIN_QUEUE_ROOM,
  CHAT_SOCKET_EVENTS,
  ChatChannel,
  ChatResolvedByRole,
  ChatSessionStatus,
  getChatSessionRoom,
  Role,
  ROLE_PERMISSIONS,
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
  CHAT_ADMIN_QUEUE_PRIVILEGED_ROOM,
  CHAT_ADMIN_QUEUE_REPLAY_KEY,
  CHAT_REPLAY_KEY_PREFIX,
  clearChatReplayMemoryForTests,
  isAdminOnlyChatSocketEvent,
  RealtimeGateway,
  recordChatEventForReplay,
  RootRealtimeGateway,
} from '../realtime/realtime.gateway';
import { StorefrontStage9aChatController } from '../storefront/storefront-stage9a-chat.controller';
import type { AuditLoggerService } from './audit-logger.service';
import type { AuthenticatedRequest } from './auth-types';
import { AdminPortalGuard, JwtAuthGuard } from './guards';
import type { JwtVerifierService } from './jwt-verifier.service';

const FORBIDDEN_LAYER5_COST_KEY_RE =
  /wac|cogs|weighted_?avg_?cost|landed_?cost|gross_?margin|margin_?pct|margin_?vnd|cost_?price|unit_?cost|gateway_?fee|net_?settled|profit_?vnd|gianhap|gia_nhap/i;

const FORBIDDEN_CUSTOMER_INBOX_KEY_RE =
  /^(unread_?staff_?count|awaiting_?staff_?reply|last_?staff_?read_?at|tab_?counts|resolved_?by_?user_?id|resolved_?by_?role|has_?pending_?manual_?reconciliation|resolved_?archived_?flags)$/i;

function findMatchingKeys(value: unknown, pattern: RegExp, pathPrefix = ''): string[] {
  if (value === null || value === undefined || typeof value !== 'object') {
    return [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, idx) => findMatchingKeys(item, pattern, `${pathPrefix}[${idx}]`));
  }
  const hits: string[] = [];
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const nextPath = pathPrefix ? `${pathPrefix}.${key}` : key;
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
    internalServiceSecret: 'test-internal-secret-inbox-2026',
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
    headers: { 'user-agent': 'TryVibe-Inbox-Spec/1.0', ...headers },
    body,
    ip,
    socket: { remoteAddress: ip },
  } as unknown as AuthenticatedRequest;
}

function createMockRedis() {
  const entries = new Map<string, string>();
  const counters = new Map<string, number>();
  const replayLists = new Map<string, string[]>();

  const redis = {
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
    delByPatternSafe: vi.fn(async () => 0),
    ping: vi.fn(async () => true),
    isConnected: vi.fn(() => true),
  } as unknown as BffRedisService;

  return { redis, replayLists };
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
      if (!joinedRooms.includes(room)) {
        joinedRooms.push(room);
      }
    }),
    emit: vi.fn((event: string, data: unknown) => {
      clientEmits.push({ event, data });
    }),
    to: vi.fn(() => ({ emit: vi.fn() })),
  } as unknown as Socket;

  return { socket, joinedRooms, clientEmits };
}

function createGuardContext(
  user: JwtAccessPayload | undefined,
  headers: Record<string, string>,
  handler: (...args: never[]) => unknown,
  controllerClass: new (...args: never[]) => unknown,
): ExecutionContext {
  const reqObj: Record<string, unknown> = { headers, user };
  return {
    switchToHttp: () => ({
      getRequest: () => reqObj,
      getResponse: () => ({}),
      getNext: () => undefined,
    }),
    getHandler: () => handler,
    getClass: () => controllerClass,
  } as unknown as ExecutionContext;
}

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')) {
      out.push(full);
    }
  }
  return out;
}

afterEach(() => {
  clearChatReplayMemoryForTests();
  vi.restoreAllMocks();
});

describe('Stage 3 BFF: CSKH Completed Tab, Instant Resolve, Unread Badges & Zero-Leak Realtime', () => {
  it('1. GET /chat/sessions?tab=... & /chatbot/sessions?tab=... forward tab + actorId, return { sessions, items, total, escalatedCount, tabCounts }, enforce ORDER_STAFF scope & Layer-5 cost redaction', async () => {
    const config = createMockConfig();
    const { redis } = createMockRedis();
    const audit = { record: vi.fn(async () => 'audit-1') } as unknown as AuditLoggerService;
    const jwtVerifier = {} as unknown as JwtVerifierService;

    const sampleTabCounts = {
      needsActionCount: 3,
      mineCount: 1,
      waitingImageCount: 2,
      completedCount: 7,
      totalUnreadMessages: 5,
    };

    const { proxy, calls } = createStubProxy(async () =>
      okJson({
        success: true,
        data: {
          sessions: [
            {
              id: 'sess-sf-unread-1',
              sessionCode: 'CHAT-2026-001',
              channel: ChatChannel.STOREFRONT,
              status: ChatSessionStatus.AGENT_HANDLING,
              unreadStaffCount: 3,
              awaitingStaffReply: true,
              lastCustomerMessageAt: '2026-12-20T14:55:00.000Z',
              lastMessagePreview: 'Em ơi kiểm tra giúp chị đơn này với',
              hasPendingManualReconciliation: true,
              // Injected Layer-5 cost fields to verify redaction for ORDER_STAFF
              wacVnd: 450_000,
              cogsVnd: 420_000,
              costPriceVnd: 410_000,
              grossMarginPct: 55.2,
            },
          ],
          total: 1,
          escalatedCount: 3,
          tabCounts: sampleTabCounts,
        },
      }),
    );

    const realtimeGateway = new RealtimeGateway(config, jwtVerifier, proxy, redis);
    const rootRealtimeGateway = new RootRealtimeGateway(config, jwtVerifier, proxy, redis);
    const ctrl = new AdminStage9aChatbotController(
      config,
      proxy,
      redis,
      audit,
      realtimeGateway,
      rootRealtimeGateway,
    );

    const orderStaff = makeUser(Role.ORDER_STAFF, { sub: 'staff-cskh-07' });
    const superAdmin = makeUser(Role.SUPER_ADMIN, { sub: 'admin-boss-01' });

    // A. Alias `GET /api/v1/admin/chat/sessions?tab=needs_action` as ORDER_STAFF
    const staffCap = createCaptureRes();
    await ctrl.listChatSessions(
      { tab: 'needs_action', page: '1', pageSize: '20' },
      createMockReq() as unknown as Request,
      staffCap.res,
      orderStaff,
    );
    expect(staffCap.getStatus()).toBe(HttpStatus.OK);
    const staffCallUrl = new URL(calls[0]!.url);
    expect(staffCallUrl.pathname).toBe('/internal/chatbot/admin/sessions');
    expect(staffCallUrl.searchParams.get('tab')).toBe(AdminChatbotInboxTab.NEEDS_ACTION);
    expect(staffCallUrl.searchParams.get('actorId')).toBe('staff-cskh-07');
    expect(staffCallUrl.searchParams.get('channel')).toBe(ChatChannel.STOREFRONT);
    expect(staffCallUrl.searchParams.get('allowedChannels')).toBe(ChatChannel.STOREFRONT);

    const staffBody = staffCap.getBody() as { data: Record<string, unknown> };
    expect(staffBody.data.total).toBe(1);
    expect(staffBody.data.escalatedCount).toBe(3);
    expect(staffBody.data.tabCounts).toEqual(sampleTabCounts);
    expect(Array.isArray(staffBody.data.sessions)).toBe(true);
    expect(Array.isArray(staffBody.data.items)).toBe(true);
    expect((staffBody.data.items as unknown[]).length).toBe(1);
    // Layer-5 Cost Redaction: ZERO WAC/COGS/costPrice/margin for ORDER_STAFF!
    expect(findMatchingKeys(staffBody, FORBIDDEN_LAYER5_COST_KEY_RE)).toEqual([]);

    // B. Existing `GET /api/v1/admin/chatbot/sessions?tab=COMPLETED` as SUPER_ADMIN
    const adminCap = createCaptureRes();
    await ctrl.listChatbotSessions(
      { tab: AdminChatbotInboxTab.COMPLETED },
      createMockReq() as unknown as Request,
      adminCap.res,
      superAdmin,
    );
    expect(adminCap.getStatus()).toBe(HttpStatus.OK);
    const adminCallUrl = new URL(calls[1]!.url);
    expect(adminCallUrl.searchParams.get('tab')).toBe(AdminChatbotInboxTab.COMPLETED);
    expect(adminCallUrl.searchParams.get('actorId')).toBe('admin-boss-01');
    expect(adminCallUrl.searchParams.get('channel')).toBeNull();
    const adminBody = adminCap.getBody() as { data: Record<string, unknown> };
    expect(adminBody.data.tabCounts).toEqual(sampleTabCounts);

    // C. ORDER_STAFF requesting channel=ADMIN_MCP is blocked with 403 FORBIDDEN
    await expect(
      ctrl.listChatSessions(
        { tab: AdminChatbotInboxTab.ALL, channel: ChatChannel.ADMIN_MCP },
        createMockReq() as unknown as Request,
        createCaptureRes().res,
        orderStaff,
      ),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });

    // D. Invalid tab value returns 400 VALIDATION_ERROR
    const invalidCap = createCaptureRes();
    await ctrl.listChatSessions(
      { tab: 'INVALID_TAB_VALUE' },
      createMockReq() as unknown as Request,
      invalidCap.res,
      superAdmin,
    );
    expect(invalidCap.getStatus()).toBe(HttpStatus.BAD_REQUEST);
  });

  it('2. POST /chat/sessions/:id/mark-read & /chatbot/sessions/:id/mark-read enforce RBAC, proxy to :4010, strip Layer-5 cost fields, and emit chat:session_unread_updated ONLY to admin:chat-queue (NEVER chat:<sessionId>)', async () => {
    const config = createMockConfig();
    const { redis, replayLists } = createMockRedis();
    const audit = { record: vi.fn(async () => 'audit-mr') } as unknown as AuditLoggerService;
    const jwtVerifier = {} as unknown as JwtVerifierService;

    const updatedTabCounts = {
      needsActionCount: 2,
      mineCount: 1,
      waitingImageCount: 0,
      completedCount: 5,
      totalUnreadMessages: 1,
    };

    const { proxy, calls } = createStubProxy(async (opts) => {
      if (opts.url.includes('/sessions/sess-sf-read/access-check')) {
        return okJson({
          success: true,
          data: { exists: true, sessionId: 'sess-sf-read', channel: ChatChannel.STOREFRONT },
        });
      }
      if (opts.url.includes('/sessions/sess-admin-only/access-check')) {
        return okJson({
          success: true,
          data: { exists: true, sessionId: 'sess-admin-only', channel: ChatChannel.ADMIN_MCP },
        });
      }
      if (opts.url.includes('/internal/chatbot/admin/sessions/sess-sf-read/mark-read')) {
        return okJson({
          success: true,
          data: {
            session: {
              id: 'sess-sf-read',
              sessionCode: 'CHAT-SF-901',
              channel: ChatChannel.STOREFRONT,
              status: ChatSessionStatus.AGENT_HANDLING,
              unreadStaffCount: 0,
              awaitingStaffReply: true,
              lastStaffReadAt: '2026-12-20T15:00:00.000Z',
              wacVnd: 320_000,
              cogsVnd: 310_000,
            },
            tabCounts: updatedTabCounts,
            realtimeBroadcasted: false,
          },
        });
      }
      if (opts.url.includes('/internal/chatbot/admin/sessions/sess-admin-only/mark-read')) {
        return okJson({
          success: true,
          data: {
            session: {
              id: 'sess-admin-only',
              channel: ChatChannel.ADMIN_MCP,
              status: ChatSessionStatus.AGENT_HANDLING,
              unreadStaffCount: 0,
              awaitingStaffReply: false,
            },
            tabCounts: updatedTabCounts,
            realtimeBroadcasted: false,
          },
        });
      }
      return okJson({ success: true, data: {} });
    });

    const realtimeGateway = new RealtimeGateway(config, jwtVerifier, proxy, redis);
    const rootRealtimeGateway = new RootRealtimeGateway(config, jwtVerifier, proxy, redis);
    const ioRealtime = createMockIoServer();
    const ioRoot = createMockIoServer();
    realtimeGateway.server = ioRealtime.server;
    rootRealtimeGateway.server = ioRoot.server;

    const ctrl = new AdminStage9aChatbotController(
      config,
      proxy,
      redis,
      audit,
      realtimeGateway,
      rootRealtimeGateway,
    );

    const orderStaff = makeUser(Role.ORDER_STAFF, { sub: 'staff-read-1' });
    const superAdmin = makeUser(Role.SUPER_ADMIN, { sub: 'admin-read-1' });
    const warehouseReadOnly = makeUser(Role.WAREHOUSE_MANAGER, { sub: 'wh-ro-1' });

    // A. ORDER_STAFF marks STOREFRONT session read via `/chat/sessions/:id/mark-read`
    const sfCap = createCaptureRes();
    await ctrl.markChatSessionRead(
      'sess-sf-read',
      createMockReq() as unknown as Request,
      sfCap.res,
      orderStaff,
    );
    expect(sfCap.getStatus()).toBe(HttpStatus.OK);
    const markReadCall = calls.find((c) => c.url.endsWith('/sess-sf-read/mark-read'));
    expect(markReadCall).toBeDefined();
    expect(markReadCall?.body).toMatchObject({
      actorId: 'staff-read-1',
      actorRole: ChatResolvedByRole.ORDER_STAFF,
      allowedChannels: [ChatChannel.STOREFRONT],
    });

    // Layer-5 Cost Redaction for ORDER_STAFF
    const sfBody = sfCap.getBody() as { data: Record<string, unknown> };
    expect(findMatchingKeys(sfBody, FORBIDDEN_LAYER5_COST_KEY_RE)).toEqual([]);
    expect(sfBody.data.tabCounts).toEqual(updatedTabCounts);

    // Socket.io zero-leak: emitted ONLY to `admin:chat-queue`, NEVER to `chat:sess-sf-read`!
    for (const emitLog of [ioRealtime.emitted, ioRoot.emitted]) {
      expect(emitLog).toHaveLength(1);
      expect(emitLog[0]?.event).toBe(CHAT_SOCKET_EVENTS.SESSION_UNREAD_UPDATED);
      expect(emitLog[0]?.rooms).toEqual([CHAT_ADMIN_QUEUE_ROOM]);
      expect(emitLog[0]?.rooms).not.toContain(getChatSessionRoom('sess-sf-read'));
      expect(emitLog[0]?.data).toMatchObject({
        sessionId: 'sess-sf-read',
        unreadStaffCount: 0,
        awaitingStaffReply: true,
        tabCounts: updatedTabCounts,
      });
    }
    expect(replayLists.get(`${CHAT_REPLAY_KEY_PREFIX}sess-sf-read`)).toBeUndefined();
    expect(replayLists.get(CHAT_ADMIN_QUEUE_REPLAY_KEY)?.length).toBe(1);

    // B. Alias `/chatbot/sessions/:id/mark-read` by SUPER_ADMIN on ADMIN_MCP -> targets privileged queue ONLY
    ioRealtime.emitted.length = 0;
    ioRoot.emitted.length = 0;
    const adminCap = createCaptureRes();
    await ctrl.markChatbotSessionRead(
      'sess-admin-only',
      createMockReq() as unknown as Request,
      adminCap.res,
      superAdmin,
    );
    expect(adminCap.getStatus()).toBe(HttpStatus.OK);
    expect(ioRealtime.emitted[0]?.rooms).toEqual([CHAT_ADMIN_QUEUE_PRIVILEGED_ROOM]);
    expect(ioRealtime.emitted[0]?.rooms).not.toContain(CHAT_ADMIN_QUEUE_ROOM);
    expect(ioRealtime.emitted[0]?.rooms).not.toContain(getChatSessionRoom('sess-admin-only'));

    // C. ORDER_STAFF attempting mark-read on ADMIN_MCP session -> 403 FORBIDDEN!
    await expect(
      ctrl.markChatSessionRead(
        'sess-admin-only',
        createMockReq() as unknown as Request,
        createCaptureRes().res,
        orderStaff,
      ),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });

    // D. WAREHOUSE_MANAGER (read-only, missing chatbot.session.handover) -> 403 FORBIDDEN!
    await expect(
      ctrl.markChatSessionRead(
        'sess-sf-read',
        createMockReq() as unknown as Request,
        createCaptureRes().res,
        warehouseReadOnly,
      ),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });
  });

  it('3. POST /chat/sessions/:id/resolve, /chatbot/sessions/:id/resolve & /chatbot/sessions/:id/close derive resolvedByRole from JWT, record audit_logs, emit SESSION_RESOLVED ONLY to admin:chat-queue AND polite SESSION_CLOSED to customer :3000', async () => {
    const config = createMockConfig();
    const { redis, replayLists } = createMockRedis();
    const auditRecord = vi.fn(async () => 'audit-res-1');
    const audit = { record: auditRecord } as unknown as AuditLoggerService;
    const jwtVerifier = {} as unknown as JwtVerifierService;

    const postResolveTabCounts = {
      needsActionCount: 1,
      mineCount: 0,
      waitingImageCount: 0,
      completedCount: 8,
      totalUnreadMessages: 1,
    };

    const { proxy, calls } = createStubProxy(async (opts) => {
      if (opts.url.includes('/sessions/sess-res-sf/access-check')) {
        return okJson({
          success: true,
          data: { exists: true, sessionId: 'sess-res-sf', channel: ChatChannel.STOREFRONT },
        });
      }
      if (opts.url.includes('/sessions/sess-res-mcp/access-check')) {
        return okJson({
          success: true,
          data: { exists: true, sessionId: 'sess-res-mcp', channel: ChatChannel.ADMIN_MCP },
        });
      }
      if (opts.url.includes('/internal/chatbot/admin/sessions/sess-res-sf/resolve')) {
        const body = (opts.body ?? {}) as Record<string, unknown>;
        return okJson({
          success: true,
          data: {
            session: {
              id: 'sess-res-sf',
              sessionCode: 'CHAT-2026-505',
              channel: ChatChannel.STOREFRONT,
              status: ChatSessionStatus.RESOLVED,
              unreadStaffCount: 0,
              awaitingStaffReply: false,
              resolvedAt: '2026-12-20T15:10:00.000Z',
              resolvedByUserId: body.actorId,
              resolvedByRole: body.resolvedByRole,
              hasPendingManualReconciliation: false,
              wacVnd: 777_000,
              cogsVnd: 760_000,
            },
            resolvedAt: '2026-12-20T15:10:00.000Z',
            resolvedByUserId: body.actorId,
            resolvedByRole: body.resolvedByRole,
            tabCounts: postResolveTabCounts,
            realtimeBroadcasted: false,
          },
        });
      }
      return okJson({ success: true, data: {} });
    });

    const realtimeGateway = new RealtimeGateway(config, jwtVerifier, proxy, redis);
    const rootRealtimeGateway = new RootRealtimeGateway(config, jwtVerifier, proxy, redis);
    const ioRealtime = createMockIoServer();
    const ioRoot = createMockIoServer();
    realtimeGateway.server = ioRealtime.server;
    rootRealtimeGateway.server = ioRoot.server;

    const ctrl = new AdminStage9aChatbotController(
      config,
      proxy,
      redis,
      audit,
      realtimeGateway,
      rootRealtimeGateway,
    );

    const superAdmin = makeUser(Role.SUPER_ADMIN, { sub: 'admin-super-99' });
    const orderStaff = makeUser(Role.ORDER_STAFF, { sub: 'staff-cskh-42' });

    // A. SUPER_ADMIN calls `/chat/sessions/:id/resolve` (with forged resolvedByRole in body -> MUST be ignored!)
    const adminCap = createCaptureRes();
    await ctrl.resolveChatSession(
      'sess-res-sf',
      { reason: 'Đã đổi size và gửi mã vận đơn mới', resolvedByRole: 'SYSTEM_AI' },
      createMockReq() as unknown as Request,
      adminCap.res,
      superAdmin,
    );
    expect(adminCap.getStatus()).toBe(HttpStatus.OK);
    const adminResolveCall = calls.find((c) => c.url.endsWith('/sess-res-sf/resolve'));
    expect(adminResolveCall?.body).toMatchObject({
      actorId: 'admin-super-99',
      resolvedByRole: ChatResolvedByRole.SUPER_ADMIN,
      actorRole: ChatResolvedByRole.SUPER_ADMIN,
      reason: 'Đã đổi size và gửi mã vận đơn mới',
    });

    // Audit recorded
    expect(auditRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: 'admin-super-99',
        action: 'CHATBOT_SESSION_RESOLVED',
        resourceType: 'chat_session',
        resourceId: 'sess-res-sf',
        afterJsonb: expect.objectContaining({
          status: ChatSessionStatus.RESOLVED,
          resolvedByUserId: 'admin-super-99',
          resolvedByRole: ChatResolvedByRole.SUPER_ADMIN,
          unreadStaffCount: 0,
          awaitingStaffReply: false,
        }),
      }),
    );

    // Socket.io assertions on BOTH /realtime and /:
    const customerRoom = getChatSessionRoom('sess-res-sf');
    for (const emitLog of [ioRealtime.emitted, ioRoot.emitted]) {
      const resolvedEvents = emitLog.filter(
        (e) => e.event === CHAT_SOCKET_EVENTS.SESSION_RESOLVED,
      );
      expect(resolvedEvents).toHaveLength(1);
      expect(resolvedEvents[0]?.rooms).toEqual([CHAT_ADMIN_QUEUE_ROOM]);
      expect(resolvedEvents[0]?.rooms).not.toContain(customerRoom);
      expect(resolvedEvents[0]?.data).toMatchObject({
        sessionId: 'sess-res-sf',
        status: ChatSessionStatus.RESOLVED,
        resolvedAt: '2026-12-20T15:10:00.000Z',
        resolvedByUserId: 'admin-super-99',
        resolvedByRole: ChatResolvedByRole.SUPER_ADMIN,
        unreadStaffCount: 0,
        awaitingStaffReply: false,
        tabCounts: postResolveTabCounts,
      });

      // Polite `chat:session:closed` still delivered to customer room WITHOUT admin-only inbox fields!
      const closedForCustomer = emitLog.find(
        (e) =>
          e.event === CHAT_SOCKET_EVENTS.SESSION_CLOSED && e.rooms.includes(customerRoom),
      );
      expect(closedForCustomer).toBeDefined();
      expect(findMatchingKeys(closedForCustomer?.data, FORBIDDEN_CUSTOMER_INBOX_KEY_RE)).toEqual(
        [],
      );
    }

    // Customer replay buffer MUST NOT contain `chat:session_resolved`
    const customerReplay = replayLists.get(`${CHAT_REPLAY_KEY_PREFIX}sess-res-sf`) ?? [];
    expect(
      customerReplay.some((raw) => raw.includes(CHAT_SOCKET_EVENTS.SESSION_RESOLVED)),
    ).toBe(false);

    // B. ORDER_STAFF calls legacy alias `POST /chatbot/sessions/:id/close` -> derives ORDER_STAFF + Layer-5 Cost Redaction
    calls.length = 0;
    ioRealtime.emitted.length = 0;
    const staffCap = createCaptureRes();
    await ctrl.closeSession(
      'sess-res-sf',
      { reason: 'Khách đã nhận hàng và hài lòng' },
      createMockReq() as unknown as Request,
      staffCap.res,
      orderStaff,
    );
    expect(staffCap.getStatus()).toBe(HttpStatus.OK);
    const staffResolveCall = calls.find((c) => c.url.endsWith('/sess-res-sf/resolve'));
    expect(staffResolveCall?.body).toMatchObject({
      actorId: 'staff-cskh-42',
      resolvedByRole: ChatResolvedByRole.ORDER_STAFF,
      actorRole: ChatResolvedByRole.ORDER_STAFF,
    });
    const staffBody = staffCap.getBody() as Record<string, unknown>;
    expect(findMatchingKeys(staffBody, FORBIDDEN_LAYER5_COST_KEY_RE)).toEqual([]);

    // C. ORDER_STAFF calling resolve on ADMIN_MCP -> 403 FORBIDDEN (0 upstream /resolve calls!)
    calls.length = 0;
    await expect(
      ctrl.resolveChatbotSession(
        'sess-res-mcp',
        { reason: 'Attempt non-storefront resolve' },
        createMockReq() as unknown as Request,
        createCaptureRes().res,
        orderStaff,
      ),
    ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });
    expect(calls.some((c) => c.url.includes('/resolve'))).toBe(false);
  });

  it('4. Guard RBAC: CUSTOMER receives 403 and unauthenticated caller receives 401 on chat/sessions, mark-read & resolve', async () => {
    const config = createMockConfig();
    const reflector = new Reflector();
    const adminPortalGuard = new AdminPortalGuard(reflector, config);
    const jwtVerifier = {
      verifyRequest: vi.fn(async () => {
        throw new HttpException('Unauthorized', HttpStatus.UNAUTHORIZED);
      }),
    } as unknown as JwtVerifierService;
    const jwtGuard = new JwtAuthGuard(jwtVerifier);

    const customer = makeUser(Role.CUSTOMER);
    const handlers = [
      AdminStage9aChatbotController.prototype.listChatSessions,
      AdminStage9aChatbotController.prototype.markChatSessionRead,
      AdminStage9aChatbotController.prototype.resolveChatSession,
      AdminStage9aChatbotController.prototype.closeSession,
    ] as Array<(...args: never[]) => unknown>;

    for (const handler of handlers) {
      // Unauthenticated -> 401
      const unauthCtx = createGuardContext(
        undefined,
        {},
        handler,
        AdminStage9aChatbotController as unknown as new (...args: never[]) => unknown,
      );
      await expect(jwtGuard.canActivate(unauthCtx)).rejects.toMatchObject({
        status: HttpStatus.UNAUTHORIZED,
      });

      // CUSTOMER -> 403
      const custCtx = createGuardContext(
        customer,
        {},
        handler,
        AdminStage9aChatbotController as unknown as new (...args: never[]) => unknown,
      );
      expect(() => adminPortalGuard.canActivate(custCtx)).toThrow(HttpException);
      try {
        adminPortalGuard.canActivate(custCtx);
      } catch (err) {
        expect((err as HttpException).getStatus()).toBe(HttpStatus.FORBIDDEN);
      }
    }
  });

  it('5. Socket.io Zero-Leak: chat:session_unread_updated & chat:session_resolved are HARD-BLOCKED from chat:<sessionId> even when broadcastToSessionRoom=true, and customer chat:message strips admin inbox metadata', async () => {
    expect(ADMIN_ONLY_CHAT_SOCKET_EVENTS).toContain(CHAT_SOCKET_EVENTS.SESSION_UNREAD_UPDATED);
    expect(ADMIN_ONLY_CHAT_SOCKET_EVENTS).toContain(CHAT_SOCKET_EVENTS.SESSION_RESOLVED);
    expect(isAdminOnlyChatSocketEvent(CHAT_SOCKET_EVENTS.SESSION_UNREAD_UPDATED)).toBe(true);
    expect(isAdminOnlyChatSocketEvent(CHAT_SOCKET_EVENTS.SESSION_RESOLVED)).toBe(true);
    expect(isAdminOnlyChatSocketEvent(CHAT_SOCKET_EVENTS.INTERNAL_WHISPER)).toBe(true);
    expect(isAdminOnlyChatSocketEvent(CHAT_SOCKET_EVENTS.SLA_WARNING)).toBe(true);
    expect(isAdminOnlyChatSocketEvent(CHAT_SOCKET_EVENTS.MESSAGE)).toBe(false);

    const config = createMockConfig();
    const { redis, replayLists } = createMockRedis();
    const customer = makeUser(Role.CUSTOMER, { sub: 'cust-zero-leak-1' });
    const jwtVerifier = {
      verifyAccessToken: vi.fn(async () => customer),
    } as unknown as JwtVerifierService;
    const { proxy } = createStubProxy(async (opts) => {
      if (opts.url.includes('/access-check')) {
        return okJson({
          success: true,
          data: {
            exists: true,
            authorized: true,
            sessionId: 'sess-zero-leak-99',
            channel: ChatChannel.STOREFRONT,
            ownerUserId: customer.sub,
          },
        });
      }
      return okJson({ success: true, data: {} });
    });

    const realtimeGateway = new RealtimeGateway(config, jwtVerifier, proxy, redis);
    const rootRealtimeGateway = new RootRealtimeGateway(config, jwtVerifier, proxy, redis);
    const ioRealtime = createMockIoServer();
    const ioRoot = createMockIoServer();
    realtimeGateway.server = ioRealtime.server;
    rootRealtimeGateway.server = ioRoot.server;

    const internalCtrl = new InternalRealtimeController(
      config,
      redis,
      realtimeGateway,
      rootRealtimeGateway,
    );

    const sessionId = 'sess-zero-leak-99';
    const customerRoom = getChatSessionRoom(sessionId);

    // A. Direct emitChatEvent + recordChatEventForReplay with malicious broadcastToSessionRoom=true
    for (const adminEvt of [
      CHAT_SOCKET_EVENTS.SESSION_UNREAD_UPDATED,
      CHAT_SOCKET_EVENTS.SESSION_RESOLVED,
    ] as const) {
      await recordChatEventForReplay(
        sessionId,
        adminEvt,
        {
          channel: ChatChannel.STOREFRONT,
          unreadStaffCount: 4,
          awaitingStaffReply: true,
          tabCounts: {
            needsActionCount: 4,
            mineCount: 1,
            waitingImageCount: 0,
            completedCount: 2,
            totalUnreadMessages: 7,
          },
        },
        { broadcastToSessionRoom: true, notifyAdminQueue: false, redisOverride: redis },
      );
      realtimeGateway.emitChatEvent(
        sessionId,
        adminEvt,
        {
          channel: ChatChannel.STOREFRONT,
          unreadStaffCount: 4,
          awaitingStaffReply: true,
        },
        { broadcastToSessionRoom: true, notifyAdminQueue: false },
      );
    }

    expect(ioRealtime.emitted.filter((e) => e.rooms.includes(customerRoom))).toEqual([]);
    expect(
      ioRealtime.emitted.filter((e) => e.rooms.includes(CHAT_ADMIN_QUEUE_ROOM)),
    ).toHaveLength(2);
    expect(replayLists.get(`${CHAT_REPLAY_KEY_PREFIX}${sessionId}`)).toBeUndefined();

    // B. InternalRealtimeController broadcast of SESSION_UNREAD_UPDATED & SESSION_RESOLVED
    ioRealtime.emitted.length = 0;
    ioRoot.emitted.length = 0;
    const internalReq = createMockReq({
      'x-internal-secret': config.internalServiceSecret,
    }) as unknown as Request;

    const unreadRes = await internalCtrl.broadcastChatEvent(
      {
        event: CHAT_SOCKET_EVENTS.SESSION_UNREAD_UPDATED,
        sessionId,
        channel: ChatChannel.STOREFRONT,
        broadcastToSessionRoom: true,
        payload: {
          unreadStaffCount: 2,
          awaitingStaffReply: true,
          lastMessagePreview: 'Cho em hỏi mã vận đơn ạ',
          lastCustomerMessageAt: '2026-12-20T15:02:00.000Z',
          tabCounts: {
            needsActionCount: 2,
            mineCount: 1,
            waitingImageCount: 0,
            completedCount: 4,
            totalUnreadMessages: 3,
          },
        },
      },
      internalReq,
    );
    expect(unreadRes.data?.broadcastToSessionRoom).toBe(false);
    expect(unreadRes.data?.notifyAdminQueue).toBe(true);
    expect(unreadRes.data?.rooms).toEqual([CHAT_ADMIN_QUEUE_ROOM]);

    const resolvedRes = await internalCtrl.broadcastChatEvent(
      {
        event: CHAT_SOCKET_EVENTS.SESSION_RESOLVED,
        sessionId,
        channel: ChatChannel.STOREFRONT,
        broadcastToSessionRoom: true,
        payload: {
          resolvedAt: '2026-12-20T15:05:00.000Z',
          resolvedByUserId: 'staff-1',
          resolvedByRole: ChatResolvedByRole.ORDER_STAFF,
          unreadStaffCount: 0,
          awaitingStaffReply: false,
        },
      },
      internalReq,
    );
    expect(resolvedRes.data?.broadcastToSessionRoom).toBe(false);
    expect(resolvedRes.data?.rooms).toEqual([CHAT_ADMIN_QUEUE_ROOM]);
    expect(ioRealtime.emitted.filter((e) => e.rooms.includes(customerRoom))).toEqual([]);

    // C. Customer `chat:message` carrying unread metadata -> forwards unread/tabCounts to admin:chat-queue,
    //    AND strips admin inbox fields from `chat:<sessionId>`!
    ioRealtime.emitted.length = 0;
    const msgRes = await internalCtrl.broadcastChatEvent(
      {
        event: CHAT_SOCKET_EVENTS.MESSAGE,
        sessionId,
        channel: ChatChannel.STOREFRONT,
        status: ChatSessionStatus.AGENT_HANDLING,
        payload: {
          message: {
            id: 'msg-cust-1',
            senderType: 'USER',
            contentRedacted: 'Shop ơi kiểm tra giúp mình đơn ORD-2026-777 nhé!',
          },
          unreadStaffCount: 3,
          awaitingStaffReply: true,
          lastMessagePreview: 'Shop ơi kiểm tra giúp mình đơn ORD-2026-777 nhé!',
          lastCustomerMessageAt: '2026-12-20T15:06:00.000Z',
          tabCounts: {
            needsActionCount: 3,
            mineCount: 1,
            waitingImageCount: 0,
            completedCount: 4,
            totalUnreadMessages: 5,
          },
        },
      },
      internalReq,
    );
    expect(msgRes.data?.notifyAdminQueue).toBe(true);
    const adminMsgEmit = ioRealtime.emitted.find(
      (e) =>
        e.event === CHAT_SOCKET_EVENTS.MESSAGE && e.rooms.includes(CHAT_ADMIN_QUEUE_ROOM),
    );
    const customerMsgEmit = ioRealtime.emitted.find(
      (e) => e.event === CHAT_SOCKET_EVENTS.MESSAGE && e.rooms.includes(customerRoom),
    );
    expect(adminMsgEmit?.data).toMatchObject({
      unreadStaffCount: 3,
      awaitingStaffReply: true,
      lastMessagePreview: 'Shop ơi kiểm tra giúp mình đơn ORD-2026-777 nhé!',
      lastCustomerMessageAt: '2026-12-20T15:06:00.000Z',
      tabCounts: expect.objectContaining({ totalUnreadMessages: 5 }),
    });
    expect(customerMsgEmit).toBeDefined();
    expect(findMatchingKeys(customerMsgEmit?.data, FORBIDDEN_CUSTOMER_INBOX_KEY_RE)).toEqual(
      [],
    );

    // D. Customer reconnecting via `chat:subscribe` replays ZERO admin-only events & ZERO admin inbox metadata!
    const customerSock = createMockSocket({
      id: 'sock-cust-1',
      auth: { token: 'valid-customer-token' },
    });
    const subResult = await realtimeGateway.handleChatSubscribe(customerSock.socket, {
      sessionId,
    });
    expect(subResult.ok).toBe(true);
    expect(
      customerSock.clientEmits.filter(
        (e) =>
          e.event === CHAT_SOCKET_EVENTS.SESSION_UNREAD_UPDATED ||
          e.event === CHAT_SOCKET_EVENTS.SESSION_RESOLVED,
      ),
    ).toEqual([]);
    for (const replayed of customerSock.clientEmits) {
      expect(findMatchingKeys(replayed.data, FORBIDDEN_CUSTOMER_INBOX_KEY_RE)).toEqual([]);
    }
  });

  it('6. Storefront :3000 sendMessage forwards unread/tabCounts to admin:chat-queue AND strips admin-only unread/tabCounts fields from customer HTTP response', async () => {
    const config = createMockConfig();
    const { redis } = createMockRedis();
    const customer = makeUser(Role.CUSTOMER, { sub: 'cust-sf-unread-1' });
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => customer),
    } as unknown as JwtVerifierService;

    const liveTabCounts = {
      needsActionCount: 4,
      mineCount: 2,
      waitingImageCount: 1,
      completedCount: 9,
      totalUnreadMessages: 6,
    };

    const { proxy } = createStubProxy(async (opts) => {
      if (opts.url.includes('/internal/chatbot/storefront/sessions/sess-sf-live/messages')) {
        return okJson({
          success: true,
          data: {
            session: {
              id: 'sess-sf-live',
              sessionCode: 'CHAT-LIVE-01',
              channel: ChatChannel.STOREFRONT,
              status: ChatSessionStatus.AGENT_HANDLING,
              unreadStaffCount: 2,
              awaitingStaffReply: true,
              lastMessagePreview: 'Mình cần hỗ trợ gấp ạ',
              lastCustomerMessageAt: '2026-12-20T15:12:00.000Z',
              lastStaffReadAt: '2026-12-20T15:00:00.000Z',
              resolvedByRole: null,
              hasPendingManualReconciliation: true,
            },
            message: {
              id: 'msg-sf-live-2',
              senderType: 'USER',
              contentRedacted: 'Mình cần hỗ trợ gấp ạ',
            },
            unreadStaffCount: 2,
            awaitingStaffReply: true,
            lastMessagePreview: 'Mình cần hỗ trợ gấp ạ',
            lastCustomerMessageAt: '2026-12-20T15:12:00.000Z',
            tabCounts: liveTabCounts,
            realtimeBroadcasted: false,
          },
        });
      }
      return okJson({ success: true, data: { items: [], total: 0 } });
    });

    const realtimeGateway = new RealtimeGateway(config, jwtVerifier, proxy, redis);
    const rootRealtimeGateway = new RootRealtimeGateway(config, jwtVerifier, proxy, redis);
    const ioRealtime = createMockIoServer();
    const ioRoot = createMockIoServer();
    realtimeGateway.server = ioRealtime.server;
    rootRealtimeGateway.server = ioRoot.server;

    const storefrontCtrl = new StorefrontStage9aChatController(
      config,
      proxy,
      redis,
      jwtVerifier,
      realtimeGateway,
      rootRealtimeGateway,
    );

    const cap = createCaptureRes();
    await storefrontCtrl.sendMessage(
      'sess-sf-live',
      { message: 'Mình cần hỗ trợ gấp ạ' },
      createMockReq({ authorization: 'Bearer cust-jwt-live' }),
      cap.res,
    );

    expect(cap.getStatus()).toBe(HttpStatus.OK);
    // Customer HTTP response MUST strip all admin-only unread/tabCounts fields!
    const customerRespBody = cap.getBody();
    expect(findMatchingKeys(customerRespBody, FORBIDDEN_CUSTOMER_INBOX_KEY_RE)).toEqual([]);

    // Admin queue Socket.io receives real-time unread badge bump WITHOUT leaking to customer room!
    const customerRoom = getChatSessionRoom('sess-sf-live');
    for (const emitLog of [ioRealtime.emitted, ioRoot.emitted]) {
      expect(emitLog.filter((e) => e.rooms.includes(customerRoom))).toEqual([]);
      const unreadEvt = emitLog.find(
        (e) =>
          e.event === CHAT_SOCKET_EVENTS.SESSION_UNREAD_UPDATED &&
          e.rooms.includes(CHAT_ADMIN_QUEUE_ROOM),
      );
      expect(unreadEvt).toBeDefined();
      expect(unreadEvt?.data).toMatchObject({
        sessionId: 'sess-sf-live',
        unreadStaffCount: 2,
        awaitingStaffReply: true,
        lastMessagePreview: 'Mình cần hỗ trợ gấp ạ',
        lastCustomerMessageAt: '2026-12-20T15:12:00.000Z',
        tabCounts: liveTabCounts,
      });
    }
  });

  it('7. Architecture Invariant: ZERO direct pg / pglite imports across apps/bff/src', () => {
    const bffSrcDir = path.resolve(__dirname, '..');
    const files = walkTsFiles(bffSrcDir);
    expect(files.length).toBeGreaterThan(10);

    const forbiddenImportRe = /(?:from\s+['"](?:pg|pg-pool|@electric-sql\/pglite)['"]|require\(\s*['"](?:pg|pg-pool|@electric-sql\/pglite)['"]\s*\))/;
    const violations: string[] = [];
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      if (forbiddenImportRe.test(content)) {
        violations.push(path.relative(bffSrcDir, file));
      }
    }
    expect(violations).toEqual([]);
  });
});
