import 'reflect-metadata';
import { HttpException } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CHAT_ADMIN_QUEUE_ROOM,
  CHAT_SOCKET_EVENTS,
  ChatChannel,
  ChatSenderType,
  ChatSessionStatus,
  getChatSessionRoom,
} from '@atelier/contracts';
import type { Server } from 'socket.io';
import type { HttpProxyService } from '../common/http-proxy.service';
import type { BffRedisService } from '../common/redis.service';
import { DEFAULT_CSRF_ORIGINS, type BffConfig } from '../config/env';
import type { JwtVerifierService } from '../security/jwt-verifier.service';
import { InternalRealtimeController } from './internal-realtime.controller';
import {
  CHAT_ADMIN_QUEUE_REPLAY_KEY,
  CHAT_REPLAY_KEY_PREFIX,
  clearChatReplayMemoryForTests,
  isTransientChatRealtimeEvent,
  RealtimeGateway,
  recordChatEventForReplay,
  RootRealtimeGateway,
} from './realtime.gateway';

const INTERNAL_SECRET = 'internal-secret-chat-stream';

function createConfig(): BffConfig {
  return {
    serviceName: '@atelier/bff',
    port: 4000,
    nodeEnv: 'test',
    corsAllowedOrigins: [...DEFAULT_CSRF_ORIGINS],
    csrfAllowedOrigins: [...DEFAULT_CSRF_ORIGINS],
    redisUrl: 'redis://127.0.0.1:6379',
    redisConfigured: false,
    socketIoRedisEnabled: false,
    internalServiceSecret: INTERNAL_SECRET,
    aiTryonServiceUrl: 'http://127.0.0.1:4009',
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
  } as unknown as BffConfig;
}

function createMockRedis() {
  const replayLists = new Map<string, string[]>();
  const redis = {
    pushReplayEventSafe: vi.fn(async (key: string, value: string) => {
      const list = replayLists.get(key) ?? [];
      list.push(value);
      replayLists.set(key, list);
      return true;
    }),
    getReplayEventsSafe: vi.fn(async (key: string) => replayLists.get(key) ?? []),
    getSafe: vi.fn(async () => null),
    setSafe: vi.fn(async () => true),
    delSafe: vi.fn(async () => 1),
    ping: vi.fn(async () => true),
    isConnected: vi.fn(() => true),
  } as unknown as BffRedisService;
  return { redis, replayLists };
}

function createMockIoServer() {
  const emitted: Array<{ rooms: string[]; event: string; data: Record<string, unknown> }> = [];
  const makeBroadcaster = (rooms: string[]) => ({
    to(nextRoom: string) {
      return makeBroadcaster([...rooms, nextRoom]);
    },
    emit(event: string, data: Record<string, unknown>) {
      emitted.push({ rooms, event, data });
    },
  });
  const server = {
    to: vi.fn((room: string) => makeBroadcaster([room])),
  } as unknown as Server;
  return { server, emitted };
}

function createMockReq(secret = INTERNAL_SECRET) {
  return {
    headers: { 'x-internal-secret': secret },
    ip: '127.0.0.1',
    socket: { remoteAddress: '127.0.0.1' },
  } as never;
}

function setup() {
  const config = createConfig();
  const { redis, replayLists } = createMockRedis();
  const proxy = { request: vi.fn() } as unknown as HttpProxyService;
  const jwtVerifier = {
    verifyAccessToken: vi.fn(async () => null),
    verifyRequestOptional: vi.fn(async () => null),
  } as unknown as JwtVerifierService;
  const realtimeGateway = new RealtimeGateway(config, jwtVerifier, proxy, redis);
  const rootGateway = new RootRealtimeGateway(config, jwtVerifier, proxy, redis);
  const ioRealtime = createMockIoServer();
  const ioRoot = createMockIoServer();
  realtimeGateway.server = ioRealtime.server;
  rootGateway.server = ioRoot.server;
  const ctrl = new InternalRealtimeController(config, redis, realtimeGateway, rootGateway);
  return { ctrl, replayLists, ioRealtime, ioRoot };
}

describe('Giai đoạn 3: chat:stream token streaming relay (BFF)', () => {
  afterEach(() => {
    clearChatReplayMemoryForTests();
    vi.restoreAllMocks();
  });

  it('marks only chat:stream as a transient (non-replayed) chat event', () => {
    expect(isTransientChatRealtimeEvent(CHAT_SOCKET_EVENTS.STREAM)).toBe(true);
    expect(isTransientChatRealtimeEvent(CHAT_SOCKET_EVENTS.MESSAGE)).toBe(false);
    expect(isTransientChatRealtimeEvent(CHAT_SOCKET_EVENTS.TYPING)).toBe(false);
  });

  it('forwards chat:stream chunks ONLY to chat:<sessionId> on both namespaces, never admin queue, never replay buffer', async () => {
    const { ctrl, replayLists, ioRealtime, ioRoot } = setup();
    const sessionId = 'sess-stream-001';

    const chunks = [
      { delta: 'Chào ', accumulatedText: 'Chào ', done: false },
      { delta: 'quý khách', accumulatedText: 'Chào quý khách', done: false },
      { delta: '!', accumulatedText: 'Chào quý khách!', done: true },
    ];
    for (const chunk of chunks) {
      const res = await ctrl.broadcastChatEvent(
        {
          event: CHAT_SOCKET_EVENTS.STREAM,
          sessionId,
          channel: ChatChannel.STOREFRONT,
          status: ChatSessionStatus.ACTIVE,
          aiMuted: false,
          // mcp-copilot defaults notifyAdminQueue=true — BFF must still keep chunks off admin queues
          notifyAdminQueue: true,
          broadcastToAdminQueue: true,
          payload: { streamId: 'stream-a', stageLabel: 'Đang soạn câu trả lời…', ...chunk },
        },
        createMockReq(),
      );
      expect(res.success).toBe(true);
      expect(res.data?.rooms).toEqual([getChatSessionRoom(sessionId)]);
      expect(res.data?.notifyAdminQueue).toBe(false);
    }

    for (const log of [ioRealtime.emitted, ioRoot.emitted]) {
      expect(log).toHaveLength(3);
      for (const entry of log) {
        expect(entry.event).toBe(CHAT_SOCKET_EVENTS.STREAM);
        expect(entry.rooms).toEqual([getChatSessionRoom(sessionId)]);
        expect(entry.rooms).not.toContain(CHAT_ADMIN_QUEUE_ROOM);
      }
      expect(log[2]?.data).toMatchObject({
        sessionId,
        streamId: 'stream-a',
        delta: '!',
        accumulatedText: 'Chào quý khách!',
        done: true,
        stageLabel: 'Đang soạn câu trả lời…',
      });
    }

    expect(replayLists.get(`${CHAT_REPLAY_KEY_PREFIX}${sessionId}`)).toBeUndefined();
    expect(replayLists.get(CHAT_ADMIN_QUEUE_REPLAY_KEY)).toBeUndefined();
  });

  it('still replay-buffers the complete chat:message and chat:typing stageLabel after a stream', async () => {
    const { ctrl, replayLists, ioRealtime } = setup();
    const sessionId = 'sess-stream-002';

    await ctrl.broadcastChatEvent(
      {
        event: CHAT_SOCKET_EVENTS.TYPING,
        sessionId,
        notifyAdminQueue: false,
        payload: {
          isTyping: true,
          senderType: ChatSenderType.AI_ASSISTANT,
          stageLabel: 'Đang tra cứu đơn hàng…',
        },
      },
      createMockReq(),
    );
    await ctrl.broadcastChatEvent(
      {
        event: CHAT_SOCKET_EVENTS.STREAM,
        sessionId,
        payload: { streamId: 's-2', delta: 'Xin', accumulatedText: 'Xin', done: false },
      },
      createMockReq(),
    );
    await ctrl.broadcastChatEvent(
      {
        event: CHAT_SOCKET_EVENTS.MESSAGE,
        sessionId,
        notifyAdminQueue: false,
        payload: {
          message: { id: 'msg-ai-1', senderType: 'AI_ASSISTANT', contentRedacted: 'Xin chào' },
        },
      },
      createMockReq(),
    );

    const typingEmit = ioRealtime.emitted.find((e) => e.event === CHAT_SOCKET_EVENTS.TYPING);
    expect(typingEmit?.data.stageLabel).toBe('Đang tra cứu đơn hàng…');

    const replay = (replayLists.get(`${CHAT_REPLAY_KEY_PREFIX}${sessionId}`) ?? []).map(
      (raw) => (JSON.parse(raw) as { event: string }).event,
    );
    expect(replay).toEqual([CHAT_SOCKET_EVENTS.TYPING, CHAT_SOCKET_EVENTS.MESSAGE]);
    expect(replay).not.toContain(CHAT_SOCKET_EVENTS.STREAM);
  });

  it('rejects malformed chat:stream payloads (missing streamId / done) and bad internal secret', async () => {
    const { ctrl, ioRealtime } = setup();
    await expect(
      ctrl.broadcastChatEvent(
        {
          event: CHAT_SOCKET_EVENTS.STREAM,
          sessionId: 'sess-bad',
          payload: { delta: 'x', accumulatedText: 'x' },
        },
        createMockReq(),
      ),
    ).rejects.toThrow(HttpException);
    await expect(
      ctrl.broadcastChatEvent(
        {
          event: CHAT_SOCKET_EVENTS.STREAM,
          sessionId: 'sess-bad',
          payload: { streamId: 's', delta: 'x', accumulatedText: 'x', done: false },
        },
        createMockReq('wrong-secret'),
      ),
    ).rejects.toThrow(HttpException);
    expect(ioRealtime.emitted).toHaveLength(0);
  });

  it('recordChatEventForReplay never persists chat:stream even when called directly', async () => {
    const { redis, replayLists } = createMockRedis();
    const data = await recordChatEventForReplay(
      'sess-direct',
      CHAT_SOCKET_EVENTS.STREAM,
      { streamId: 's', delta: 'a', accumulatedText: 'a', done: false },
      { notifyAdminQueue: true, redisOverride: redis },
    );
    expect(data.event).toBe(CHAT_SOCKET_EVENTS.STREAM);
    expect(replayLists.size).toBe(0);
  });
});
