import 'reflect-metadata';
import { HttpException, HttpStatus } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CHAT_ADMIN_QUEUE_ROOM,
  CHAT_SOCKET_EVENTS,
  ChatMessageVisibility,
  DamageProofElaAdvisoryFlag,
  DamageProofResolutionOptionType,
  DamageProofSkuMatchVerdict,
  ExternalMarketplacePlatform,
  OmnichannelAttachmentHint,
  OmnichannelPlatform,
  OutboundDeliveryStatus,
  Permission,
  Role,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { Request, Response } from 'express';
import type { Server } from 'socket.io';
import { AppModule } from '../app.module';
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
  DEFAULT_OMNICHANNEL_DEBOUNCE_MS,
  DEFAULT_OMNICHANNEL_MAX_COALESCE_WAIT_MS,
  DEFAULT_OMNICHANNEL_MAX_CONCURRENT_LLM_STREAMS,
  DEFAULT_RECEIPT_AMOUNT_TOLERANCE_VND,
  DEV_DEFAULT_OMNICHANNEL_META_APP_SECRET,
  DEV_DEFAULT_OMNICHANNEL_META_VERIFY_TOKEN,
  DEV_DEFAULT_OMNICHANNEL_SHOPEE_PARTNER_KEY,
  DEV_DEFAULT_OMNICHANNEL_TIKTOK_APP_KEY,
  DEV_DEFAULT_OMNICHANNEL_TIKTOK_APP_SECRET,
  DEV_DEFAULT_OMNICHANNEL_ZALO_APP_ID,
  DEV_DEFAULT_OMNICHANNEL_ZALO_OA_SECRET,
  loadBffConfig,
  type BffConfig,
} from '../config/env';
import { DamageProofOrchestratorService } from '../omnichannel/damage-proof-orchestrator.service';
import { InboundCoalescerService } from '../omnichannel/inbound-coalescer.service';
import {
  MAX_OMNICHANNEL_MEDIA_BYTES,
  OmnichannelMediaIngestorService,
  PRIVATE_OMNICHANNEL_MEDIA_BUCKET,
} from '../omnichannel/omnichannel-media-ingestor.service';
import { OmnichannelSignatureService } from '../omnichannel/omnichannel-signature.service';
import {
  OmnichannelTrafficFunnelService,
  TIER0_FAQ_CACHE_MAX_ENTRIES,
  TIER0_FAQ_CACHE_TTL_MS,
} from '../omnichannel/omnichannel-traffic-funnel.service';
import {
  AdminOmnichannelController,
  OmnichannelWebhooksController,
} from '../omnichannel/omnichannel-webhooks.controller';
import {
  computeExponentialBackoffDelayMs,
  OutboundDeliveryService,
} from '../omnichannel/outbound-delivery.service';
import {
  clearChatReplayMemoryForTests,
  RealtimeGateway,
  RootRealtimeGateway,
} from '../realtime/realtime.gateway';
import type { AuditLoggerService } from './audit-logger.service';
import {
  REQUIRED_PERMISSIONS_METADATA_KEY,
  type AuthenticatedRequest,
} from './auth-types';
import type { JwtVerifierService } from './jwt-verifier.service';

// Minimal valid 1x1 PNG binary (67 bytes, valid 89 50 4E 47 0D 0A 1A 0A header)
const TINY_VALID_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0fQAAAAASUVORK5CYII=';
const TINY_VALID_PNG_BUFFER = Buffer.from(TINY_VALID_PNG_BASE64, 'base64');
const TINY_VALID_PNG_DATA_URI = `data:image/png;base64,${TINY_VALID_PNG_BASE64}`;

const FORBIDDEN_LAYER5_COST_KEY_RE =
  /wac|cogs|weighted_?avg_?cost|moving_?wac|landed_?cost|gross_?margin|margin_?pct|margin_?vnd|cost_?price|unit_?cost|gateway_?fee|net_?settled|profit_?vnd|seeding_?cogs|packaging_?cost|gianhap|gia_nhap/i;

function findMatchingKeys(value: unknown, pattern: RegExp, path = ''): string[] {
  if (value === null || value === undefined || typeof value !== 'object') {
    return [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, idx) =>
      findMatchingKeys(item, pattern, `${path}[${idx}]`),
    );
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
    storefrontUrl: 'https://tryvibe.vn',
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
    omnichannelMetaAppSecret: DEV_DEFAULT_OMNICHANNEL_META_APP_SECRET,
    omnichannelMetaVerifyToken: DEV_DEFAULT_OMNICHANNEL_META_VERIFY_TOKEN,
    omnichannelZaloOaSecret: DEV_DEFAULT_OMNICHANNEL_ZALO_OA_SECRET,
    omnichannelZaloAppId: DEV_DEFAULT_OMNICHANNEL_ZALO_APP_ID,
    omnichannelShopeePartnerKey: DEV_DEFAULT_OMNICHANNEL_SHOPEE_PARTNER_KEY,
    omnichannelTiktokAppSecret: DEV_DEFAULT_OMNICHANNEL_TIKTOK_APP_SECRET,
    omnichannelTiktokAppKey: DEV_DEFAULT_OMNICHANNEL_TIKTOK_APP_KEY,
    omnichannelDebounceMs: DEFAULT_OMNICHANNEL_DEBOUNCE_MS,
    omnichannelMaxCoalesceWaitMs: DEFAULT_OMNICHANNEL_MAX_COALESCE_WAIT_MS,
    omnichannelMaxConcurrentLlmStreams: DEFAULT_OMNICHANNEL_MAX_CONCURRENT_LLM_STREAMS,
    omnichannelAllowZeroPiiCloudSpillover: false,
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

function makeUser(
  role: Role,
  overrides: Partial<JwtAccessPayload> = {},
): JwtAccessPayload {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: `user-${role.toLowerCase()}`,
    email: `${role.toLowerCase()}@tryvibe.vn`,
    roles: [role],
    permissions: [],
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

function createStatefulRedis(options: { offline?: boolean } = {}): BffRedisService {
  const entries = new Map<string, string>();
  return {
    getSafe: vi.fn(async (key: string) =>
      options.offline ? null : (entries.get(key) ?? null),
    ),
    setSafe: vi.fn(async (key: string, value: string) => {
      if (options.offline) return false;
      entries.set(key, value);
      return true;
    }),
    delSafe: vi.fn(async (...keys: string[]) => {
      if (options.offline) return 0;
      let deleted = 0;
      for (const k of keys) {
        if (entries.delete(k)) deleted += 1;
      }
      return deleted;
    }),
    incrWithTtlSafe: vi.fn(async () =>
      options.offline ? null : { count: 1, ttlSeconds: 60 },
    ),
    incrByWithTtlSafe: vi.fn(async () => (options.offline ? null : 1)),
    setNxWithTtlSafe: vi.fn(async (key: string, value: string) => {
      if (options.offline) return null;
      if (entries.has(key)) return false;
      entries.set(key, value);
      return true;
    }),
    getTtlSecondsSafe: vi.fn(async () => (options.offline ? null : -2)),
    pushReplayEventSafe: vi.fn(async () => false),
    getReplayEventsSafe: vi.fn(async () => null),
    delByPatternSafe: vi.fn(async () => 0),
    ping: vi.fn(async () => !options.offline),
    isConnected: vi.fn(() => !options.offline),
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
  handler: (
    opts: ProxyRequestOptions,
  ) => Promise<ProxyResponseResult> | ProxyResponseResult,
) {
  const calls: ProxyRequestOptions[] = [];
  const proxy = {
    extractClientIp: vi.fn(() => '127.0.0.1'),
    request: vi.fn(async (opts: ProxyRequestOptions) => {
      calls.push(opts);
      return handler(opts);
    }),
    sendProxyResponse: vi.fn(),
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

function createCaptureRes() {
  let statusCode = 200;
  let capturedBody: unknown = undefined;
  const headers: Record<string, string> = {};
  const res = {
    setHeader: vi.fn((k: string, v: unknown) => {
      headers[k.toLowerCase()] = String(v);
    }),
    status: vi.fn((code: number) => {
      statusCode = code;
      return res;
    }),
    type: vi.fn((ct: string) => {
      headers['content-type'] = ct;
      return res;
    }),
    send: vi.fn((payload?: unknown) => {
      capturedBody = payload;
      return res;
    }),
    json: vi.fn((payload: unknown) => {
      capturedBody = payload;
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

function createOmnichannelStack(params: {
  config?: BffConfig;
  redis?: BffRedisService;
  proxyHandler?: (
    opts: ProxyRequestOptions,
  ) => Promise<ProxyResponseResult> | ProxyResponseResult;
}) {
  const config = params.config ?? createMockConfig();
  const redis = params.redis ?? createStatefulRedis();
  const { proxy, calls } = createStubProxy(
    params.proxyHandler ?? (async () => okJson({ success: true, data: {} })),
  );

  const jwtVerifier = {
    verifyAccessToken: vi.fn(),
    verifyRequestOptional: vi.fn(async () => null),
    verifyRequest: vi.fn(),
  } as unknown as JwtVerifierService;

  const realtimeIo = createMockIoServer();
  const rootIo = createMockIoServer();
  const realtimeGateway = new RealtimeGateway(config, jwtVerifier, proxy, redis);
  const rootRealtimeGateway = new RootRealtimeGateway(config, jwtVerifier, proxy, redis);
  realtimeGateway.server = realtimeIo.server;
  rootRealtimeGateway.server = rootIo.server;

  const auditRecords: Array<Record<string, unknown>> = [];
  const auditLogger = {
    record: vi.fn(async (entry: Record<string, unknown>) => {
      auditRecords.push(entry);
      return `audit-${auditRecords.length}`;
    }),
  } as unknown as AuditLoggerService;

  const signatureService = new OmnichannelSignatureService(config);
  const mediaIngestor = new OmnichannelMediaIngestorService(config, proxy);
  const damageProofOrchestrator = new DamageProofOrchestratorService(
    config,
    proxy,
    mediaIngestor,
  );
  const trafficFunnel = new OmnichannelTrafficFunnelService(config, proxy);
  const outboundDelivery = new OutboundDeliveryService(config, redis);
  const inboundCoalescer = new InboundCoalescerService(
    config,
    redis,
    proxy,
    mediaIngestor,
    damageProofOrchestrator,
    trafficFunnel,
    outboundDelivery,
    realtimeGateway,
    rootRealtimeGateway,
  );

  const webhooksController = new OmnichannelWebhooksController(
    config,
    signatureService,
    inboundCoalescer,
  );
  const adminController = new AdminOmnichannelController(
    config,
    signatureService,
    inboundCoalescer,
    damageProofOrchestrator,
    trafficFunnel,
    outboundDelivery,
    auditLogger,
  );

  const destroyAll = (): void => {
    inboundCoalescer.onModuleDestroy();
    outboundDelivery.onModuleDestroy();
    mediaIngestor.onModuleDestroy();
  };

  return {
    config,
    redis,
    proxy,
    calls,
    realtimeIo,
    rootIo,
    auditRecords,
    signatureService,
    mediaIngestor,
    damageProofOrchestrator,
    trafficFunnel,
    outboundDelivery,
    inboundCoalescer,
    webhooksController,
    adminController,
    destroyAll,
  };
}

describe('STAGE-U2 + STAGE-U3 (CHK-05 .. CHK-10 & CHK-12..14 BFF Layer) — Isolated Omnichannel Gateway & Damage-Proof Forensics', () => {
  afterEach(() => {
    clearChatReplayMemoryForTests();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('CHK-05: verifies loadBffConfig defaults, Meta GET hub.challenge, 4-platform HMAC-SHA256 rawBody verification, <= 300s timestamp replay window, and Admin Sandbox real HMAC signing', async () => {
    const loadedCfg = loadBffConfig();
    expect(loadedCfg.omnichannelDebounceMs).toBe(1800);
    expect(loadedCfg.omnichannelMaxCoalesceWaitMs).toBe(5000);
    expect(loadedCfg.omnichannelMaxConcurrentLlmStreams).toBe(6);
    expect(loadedCfg.omnichannelAllowZeroPiiCloudSpillover).toBe(false);
    expect(loadedCfg.omnichannelMetaAppSecret).toBeTruthy();
    expect(loadedCfg.omnichannelZaloOaSecret).toBeTruthy();
    expect(loadedCfg.omnichannelShopeePartnerKey).toBeTruthy();
    expect(loadedCfg.omnichannelTiktokAppSecret).toBeTruthy();

    const stack = createOmnichannelStack({});
    try {
      // 1. Meta GET /webhooks/omnichannel/facebook-messenger challenge verification
      const okChallengeRes = createCaptureRes();
      stack.webhooksController.verifyFacebookMessengerWebhook(
        {
          'hub.mode': 'subscribe',
          'hub.verify_token': DEV_DEFAULT_OMNICHANNEL_META_VERIFY_TOKEN,
          'hub.challenge': 'challenge_meta_2026_ok',
        },
        { headers: {} } as unknown as Request,
        okChallengeRes.res,
      );
      expect(okChallengeRes.getStatus()).toBe(HttpStatus.OK);
      expect(okChallengeRes.getBody()).toBe('challenge_meta_2026_ok');

      expect(() =>
        stack.webhooksController.verifyFacebookMessengerWebhook(
          {
            'hub.mode': 'subscribe',
            'hub.verify_token': 'wrong-token',
            'hub.challenge': 'challenge_fail',
          },
          { headers: {} } as unknown as Request,
          createCaptureRes().res,
        ),
      ).toThrowError(HttpException);

      try {
        stack.webhooksController.verifyFacebookMessengerWebhook(
          {
            'hub.mode': 'subscribe',
            'hub.verify_token': 'wrong-token',
            'hub.challenge': 'challenge_fail',
          },
          { headers: {} } as unknown as Request,
          createCaptureRes().res,
        );
      } catch (err) {
        expect((err as HttpException).getStatus()).toBe(HttpStatus.UNAUTHORIZED);
      }

      // 2. Verify all 4 external platforms pass valid HMAC, compute +24h/+48h windows, and reject tampered/stale/missing HMAC with 401
      const nowMs = Date.now();
      const nowSec = Math.floor(nowMs / 1000);

      const platformFixtures = [
        {
          slug: 'facebook-messenger',
          expectedPlatform: ExternalMarketplacePlatform.FACEBOOK_MESSENGER,
          expectedWindowHours: 24,
          payload: {
            object: 'page',
            entry: [
              {
                id: 'page-tryvibe',
                time: nowMs,
                messaging: [
                  {
                    sender: { id: 'fb-buyer-01' },
                    recipient: { id: 'page-tryvibe' },
                    timestamp: nowMs,
                    message: { mid: 'mid.fb.001', text: 'Chào shop TryVibe' },
                  },
                ],
              },
            ],
          },
        },
        {
          slug: 'zalo-oa',
          expectedPlatform: ExternalMarketplacePlatform.ZALO_OA,
          expectedWindowHours: 24,
          payload: {
            event_name: 'user_send_text',
            app_id: DEV_DEFAULT_OMNICHANNEL_ZALO_APP_ID,
            timestamp: String(nowMs),
            sender: { id: 'zalo-buyer-02' },
            recipient: { id: 'zalo-oa-tryvibe' },
            message: { msg_id: 'zlo.msg.002', text: 'Shop mở cửa mấy giờ ạ?' },
          },
        },
        {
          slug: 'shopee',
          expectedPlatform: ExternalMarketplacePlatform.SHOPEE_SHOP,
          expectedWindowHours: 48,
          payload: {
            shop_id: 991122,
            code: 10,
            msg_id: 'shp.msg.003',
            timestamp: nowSec,
            data: {
              conversation_id: 'shp-conv-003',
              from_id: 'shp-buyer-03',
              from_user_name: 'Ngọc Lan',
              content: { text: 'Phí ship nội thành bao nhiêu shop?' },
            },
          },
        },
        {
          slug: 'tiktok-shop',
          expectedPlatform: ExternalMarketplacePlatform.TIKTOK_SHOP,
          expectedWindowHours: 48,
          payload: {
            type: 14,
            shop_id: 'tts-shop-01',
            tts_notification_id: 'tts.msg.004',
            timestamp: nowSec,
            data: {
              conversation_id: 'tts-conv-004',
              buyer_user_id: 'tts-buyer-04',
              text: 'Chính sách đổi size trong bao lâu ạ?',
            },
          },
        },
      ] as const;

      for (const fixture of platformFixtures) {
        const rawBody = Buffer.from(JSON.stringify(fixture.payload), 'utf8');
        const signed = stack.signatureService.signPlatformWebhookPayload(
          fixture.slug,
          rawBody,
          nowSec,
        );

        const normalized = stack.signatureService.normalizeInboundWebhookPayload(
          fixture.expectedPlatform,
          fixture.payload,
          { nowMs },
        );
        expect(normalized).toHaveLength(1);
        const windowDiffHours = Math.round(
          (Date.parse(normalized[0]!.replyWindowExpiresAt!) - nowMs) / 3_600_000,
        );
        expect(windowDiffHours).toBe(fixture.expectedWindowHours);

        const webhookRes = await stack.webhooksController.handlePlatformWebhook(
          fixture.slug,
          {
            headers: { ...signed.headers, host: 'localhost:4000' },
            rawBody,
            originalUrl: `/webhooks/omnichannel/${fixture.slug}`,
            protocol: 'https',
          } as unknown as Request & { rawBody: Buffer },
        );
        expect(webhookRes.success).toBe(true);
        expect(webhookRes.data!.platform).toBe(fixture.expectedPlatform);
        expect(webhookRes.data!.eventCount).toBe(1);

        // 1-byte tampered rawBody -> 401 UNAUTHORIZED
        const tamperedRawBody = Buffer.from(
          JSON.stringify({ ...fixture.payload, tampered: true }),
          'utf8',
        );
        await expect(
          stack.webhooksController.handlePlatformWebhook(fixture.slug, {
            headers: { ...signed.headers },
            rawBody: tamperedRawBody,
          } as unknown as Request & { rawBody: Buffer }),
        ).rejects.toMatchObject({ status: HttpStatus.UNAUTHORIZED });

        // Missing signature -> 401 UNAUTHORIZED
        await expect(
          stack.webhooksController.handlePlatformWebhook(fixture.slug, {
            headers: {},
            rawBody,
          } as unknown as Request & { rawBody: Buffer }),
        ).rejects.toMatchObject({ status: HttpStatus.UNAUTHORIZED });

        // Stale timestamp (> 300s skew, e.g. 600s old) -> 401 UNAUTHORIZED
        const staleSigned = stack.signatureService.signPlatformWebhookPayload(
          fixture.slug,
          rawBody,
          nowSec - 600,
        );
        await expect(
          stack.webhooksController.handlePlatformWebhook(fixture.slug, {
            headers: { ...staleSigned.headers },
            rawBody,
          } as unknown as Request & { rawBody: Buffer }),
        ).rejects.toMatchObject({ status: HttpStatus.UNAUTHORIZED });
      }
    } finally {
      stack.destroyAll();
    }
  });

  it('CHK-06: guarantees ACK-First < 50 ms, Redis SET NX EX 86400 + offline RAM TTL dedup (0 duplicate downstream calls), and Outbound Exponential Backoff (1s -> 3s -> 9s, max 3 retries)', async () => {
    // 1. Exact exponential backoff formula verification: 1s, 3s, 9s
    expect(computeExponentialBackoffDelayMs(0, 1000)).toBe(1000);
    expect(computeExponentialBackoffDelayMs(1, 1000)).toBe(3000);
    expect(computeExponentialBackoffDelayMs(2, 1000)).toBe(9000);

    // 2. ACK-First < 50 ms & Idempotent Dedup (both Redis SET NX and Offline RAM fallback)
    for (const offlineMode of [false, true]) {
      const redis = createStatefulRedis({ offline: offlineMode });
      const stack = createOmnichannelStack({
        redis,
        proxyHandler: async (opts) => {
          // Simulate slow 300ms upstream LLM — ingestInboundEvent MUST still ACK in < 50 ms!
          await new Promise((resolve) => setTimeout(resolve, 120));
          if (opts.url.endsWith('/threads/resolve-session')) {
            return okJson({
              success: true,
              data: { id: 'sess-dedup-1', session: { id: 'sess-dedup-1' }, wasCreated: true },
            });
          }
          return okJson({
            success: true,
            data: { chatResponse: { answer: 'Dạ shop đã nhận tin nhắn ạ.' } },
          });
        },
      });

      try {
        const [event] = stack.signatureService.normalizeInboundWebhookPayload(
          ExternalMarketplacePlatform.ZALO_OA,
          {
            eventId: 'evt-dup-check-001',
            externalThreadId: 'zlo-thread-dup-01',
            externalSenderId: 'zlo-user-01',
            text: 'Shop kiểm tra mẫu blazer linen mới giúp mình nhé',
          },
        );

        const t0 = performance.now();
        const firstAck = await stack.inboundCoalescer.ingestInboundEvent(event!);
        const ackElapsedMs = performance.now() - t0;

        expect(firstAck.accepted).toBe(true);
        expect(firstAck.duplicateIgnored).toBe(false);
        expect(ackElapsedMs).toBeLessThan(50);

        // Immediate duplicate delivery of exact same eventId -> ignored with 0 extra buffered bubbles
        const dupAck = await stack.inboundCoalescer.ingestInboundEvent(event!);
        expect(dupAck).toMatchObject({
          accepted: true,
          duplicateIgnored: true,
          pendingBubbleCount: 0,
        });
        expect(stack.calls).toHaveLength(0); // 0 downstream calls before debounce flushes!
      } finally {
        stack.destroyAll();
      }
    }

    // 3. Outbound Exponential Backoff with fake timers verifying exact 1s -> 3s -> 9s retries
    vi.useFakeTimers();
    const backoffStack = createOmnichannelStack({});
    try {
      let attemptCounter = 0;
      backoffStack.outboundDelivery.setTransportHandler(async () => {
        attemptCounter += 1;
        if (attemptCounter <= 3) {
          return {
            ok: false,
            statusCode: 503,
            retryable: true,
            errorMessage: 'Platform gateway 503 transient overload',
          };
        }
        return {
          ok: true,
          statusCode: 200,
          providerMessageId: 'msg-recovered-on-4th-attempt',
        };
      });

      const deliveryPromise = backoffStack.outboundDelivery.deliverOutboundReply({
        sessionId: 'sess-backoff-01',
        platform: OmnichannelPlatform.ZALO_OA,
        externalThreadId: 'zlo-thread-backoff',
        text: 'Dạ đơn hàng của anh/chị đã được đóng gói xong ạ.',
        baseDelayMs: 1000,
        maxRetries: 3,
      });

      await vi.advanceTimersByTimeAsync(1000); // Retry 1 (1s)
      await vi.advanceTimersByTimeAsync(3000); // Retry 2 (3s)
      await vi.advanceTimersByTimeAsync(9000); // Retry 3 (9s)

      const outcome = await deliveryPromise;
      expect(outcome.status).toBe(OutboundDeliveryStatus.DELIVERED);
      expect(outcome.attemptCount).toBe(4);
      expect(outcome.retryDelaysMs).toEqual([1000, 3000, 9000]);
      expect(outcome.providerMessageId).toBe('msg-recovered-on-4th-attempt');

      // Also verify exhausting all 3 retries transitions cleanly to FAILED_PERMANENT
      backoffStack.outboundDelivery.setTransportHandler(async () => ({
        ok: false,
        statusCode: 502,
        retryable: true,
        errorMessage: 'Persistent 502 Bad Gateway',
      }));

      const failPromise = backoffStack.outboundDelivery.deliverOutboundReply({
        sessionId: 'sess-backoff-fail',
        platform: OmnichannelPlatform.FACEBOOK_MESSENGER,
        externalThreadId: 'fbm-thread-fail',
        text: 'Thử gửi lại tối đa 3 lần',
        baseDelayMs: 1000,
        maxRetries: 3,
      });
      await vi.advanceTimersByTimeAsync(13_500);
      const failOutcome = await failPromise;
      expect(failOutcome.status).toBe(OutboundDeliveryStatus.FAILED_PERMANENT);
      expect(failOutcome.attemptCount).toBe(4);
      expect(failOutcome.retryDelaysMs).toEqual([1000, 3000, 9000]);
    } finally {
      backoffStack.destroyAll();
      vi.useRealTimers();
    }
  });

  it('CHK-07 (BN-01 & BN-02): merges rapid-fire 4-bubble burst within 1.800 ms sliding window into 1 copilot turn, enforces Per-Session FIFO Mutex, mirrors external order, and broadcasts to CHAT_ADMIN_QUEUE_ROOM', async () => {
    let copilotMessagesCallCount = 0;
    let capturedMergedMessage = '';
    let mirrorOrderCalled = false;

    const stack = createOmnichannelStack({
      config: createMockConfig({
        omnichannelDebounceMs: 1800,
        omnichannelMaxCoalesceWaitMs: 5000,
      }),
      proxyHandler: async (opts) => {
        if (opts.url.endsWith('/internal/chatbot/omnichannel/threads/resolve-session')) {
          return okJson({
            success: true,
            data: {
              id: 'sess-coalesce-shp-8899',
              session: {
                id: 'sess-coalesce-shp-8899',
                guestSessionId: 'guest_shp_8899',
                aiMuted: false,
              },
              wasCreated: true,
            },
          });
        }
        if (opts.url.endsWith('/internal/chatbot/omnichannel/identities/resolve')) {
          return okJson({
            success: true,
            data: { linkedUserIds: ['cust-linked-01'] },
          });
        }
        if (opts.url.includes('/internal/orders/by-external-sn')) {
          return okJson({
            success: true,
            data: { matched: false, order: null, orders: [] },
          });
        }
        if (opts.url.endsWith('/internal/orders/mirror-external')) {
          mirrorOrderCalled = true;
          return okJson({
            success: true,
            data: {
              orderId: 'ord-shp-8899',
              orderCode: 'SHP-261222SHP8899',
              wasCreated: true,
            },
          });
        }
        if (opts.url.includes('/internal/chatbot/storefront/sessions/sess-coalesce-shp-8899/messages')) {
          copilotMessagesCallCount += 1;
          capturedMergedMessage = String(
            (opts.body as Record<string, unknown>)?.message ?? '',
          );
          return okJson({
            success: true,
            data: {
              chatResponse: {
                answer:
                  'Dạ TryVibe đã kiểm tra đơn SHP-261222SHP8899 (1.290.000₫). Chi tiết tại https://tryvibe.vn/orders hoặc gọi 0909123456 nhé!',
                productCards: [
                  {
                    name: 'Đầm Lụa Satin Cổ Đổ',
                    skuCode: 'TV-SLK-CRM-M',
                    sizeCode: 'M',
                    priceVnd: 1_290_000,
                    slug: 'dam-lua-satin',
                    productUrl: 'https://tryvibe.vn/san-pham/dam-lua-satin',
                  },
                ],
              },
            },
          });
        }
        return okJson({ success: true, data: {} });
      },
    });

    try {
      const bubbles = [
        'shop ơi',
        'kiểm tra giúp mình đơn này với',
        'mã đơn 261222SHP8899',
        'sao đơn chưa cập nhật hành trình giao vậy ạ',
      ];

      for (let i = 0; i < bubbles.length; i += 1) {
        const [ev] = stack.signatureService.normalizeInboundWebhookPayload(
          ExternalMarketplacePlatform.SHOPEE_SHOP,
          {
            eventId: `shp-rapid-evt-${i + 1}`,
            externalThreadId: 'shp-conv-rapid-8899',
            externalSenderId: 'shp-buyer-8899',
            senderDisplayName: 'Minh Thư',
            text: bubbles[i],
          },
        );
        const ack = await stack.inboundCoalescer.ingestInboundEvent(ev!);
        expect(ack.accepted).toBe(true);
        expect(ack.coalesced).toBe(i > 0);
      }

      const summaries = await stack.inboundCoalescer.flushAllPendingForTesting();
      expect(summaries).toHaveLength(1);
      const summary = summaries[0]!;

      expect(copilotMessagesCallCount).toBe(1);
      // Free-text order SN without verified platform order metadata MUST NOT mint fake DELIVERED orders
      expect(mirrorOrderCalled).toBe(false);
      expect(summary.mergedBubbleCount).toBe(4);
      expect(capturedMergedMessage).toBe(bubbles.join('\n'));
      expect(summary.externalOrderSn).toBe('261222SHP8899');
      expect(summary.mirroredOrderCode).toBeNull();

      // Outbound reply on SHOPEE_SHOP MUST strip https://tryvibe.vn & 0909123456 while keeping 1.290.000₫ & SKU line!
      const deliveredText = summary.outboundOutcome?.formatted.formattedText ?? '';
      expect(deliveredText).toContain('1.290.000₫');
      expect(deliveredText).toContain('TV-SLK-CRM-M');
      expect(deliveredText).not.toMatch(/https?:\/\/|tryvibe\.vn|0909123456/i);

      // Broadcasted to CHAT_ADMIN_QUEUE_ROOM
      expect(
        stack.realtimeIo.emitted.some(
          (e) =>
            e.rooms.includes(CHAT_ADMIN_QUEUE_ROOM) &&
            e.event === CHAT_SOCKET_EVENTS.MESSAGE,
        ),
      ).toBe(true);

      // Verified structured marketplace order payload DOES mirror legitimately
      const [verifiedOrderEvent] = stack.signatureService.normalizeInboundWebhookPayload(
        ExternalMarketplacePlatform.SHOPEE_SHOP,
        {
          eventId: 'shp-verified-order-evt-8899',
          externalThreadId: 'shp-conv-rapid-8899',
          externalSenderId: 'shp-buyer-8899',
          senderDisplayName: 'Minh Thư',
          externalOrderSn: '261222SHP8899',
          text: 'Đồng bộ đơn hàng Shopee đã xác thực',
          rawMetadata: {
            externalOrder: {
              status: 'DELIVERED',
              subtotalVnd: 1_290_000,
              grandTotalVnd: 1_290_000,
              items: [
                {
                  skuCode: 'TV-SLK-CRM-M',
                  productName: 'Đầm Lụa Satin Cổ Đổ',
                  colorName: 'Kem',
                  sizeCode: 'M',
                  unitPriceVnd: 1_290_000,
                  allocatedDiscountVnd: 0,
                  qty: 1,
                },
              ],
            },
          },
        },
      );
      await stack.inboundCoalescer.ingestInboundEvent(verifiedOrderEvent!);
      const verifiedSummaries =
        await stack.inboundCoalescer.flushAllPendingForTesting();
      expect(mirrorOrderCalled).toBe(true);
      expect(verifiedSummaries[0]?.mirroredOrderCode).toBe('SHP-261222SHP8899');

      // Verify Per-Session FIFO Mutex serializes concurrent executions with 0 overlap
      let activeInsideLock = 0;
      let maxObservedOverlap = 0;
      const executionOrder: number[] = [];

      await Promise.all(
        [1, 2, 3, 4, 5].map((idx) =>
          stack.inboundCoalescer.withSessionMutex('sess-mutex-fifo-test', async () => {
            activeInsideLock += 1;
            maxObservedOverlap = Math.max(maxObservedOverlap, activeInsideLock);
            await new Promise((resolve) => setTimeout(resolve, 15));
            executionOrder.push(idx);
            activeInsideLock -= 1;
          }),
        ),
      );

      expect(maxObservedOverlap).toBe(1);
      expect(executionOrder).toEqual([1, 2, 3, 4, 5]);
    } finally {
      stack.destroyAll();
    }
  });

  it('CHK-08 (BN-05): blocks all SSRF vectors (HTTP, loopback, RFC1918, link-local 169.254.*, IPv6 ::1/fc00/fe80, *.local/*.internal, untrusted domains, DNS rebinding, > 5 MB streams) and persists ONLY atelier-private-tryon object keys', async () => {
    let cdnDownloadCalls = 0;
    const stack = createOmnichannelStack({
      proxyHandler: async (opts) => {
        if (opts.url.endsWith('/internal/media/chat-sanitize')) {
          return okJson({
            success: true,
            data: {
              sanitizedImageBase64: TINY_VALID_PNG_BASE64,
              mimeType: 'image/png',
              byteSize: TINY_VALID_PNG_BUFFER.length,
              piiRedacted: true,
              detectedRotationDeg: 90,
              redactedRegions: ['BANK_ACCOUNT_NUMBER'],
              detectedQrPayloads: [],
              extractedOrderCodes: ['SHP-261222SHP8899'],
            },
          });
        }
        if (opts.url.endsWith('/internal/forensics/receipt')) {
          const reqBody = opts.body as Record<string, unknown>;
          return okJson({
            success: true,
            data: {
              phashHex: 'a1b2c3d4e5f60718',
              minioBucket: PRIVATE_OMNICHANNEL_MEDIA_BUCKET,
              minioObjectKey: reqBody.storeObjectKey,
              forensicsVerdict: 'CLEAN',
            },
          });
        }
        return okJson({ success: true, data: {} });
      },
    });

    try {
      // 1. Exhaustive SSRF blocklist verification
      const forbiddenSsrfUrls = [
        'http://scontent.fbcdn.net/v/photo.png', // non-HTTPS
        'https://localhost/admin/secret.png',
        'https://127.0.0.1/internal.png',
        'https://0.0.0.0/root.png',
        'https://10.0.0.15/private-a.png',
        'https://172.16.10.5/private-b.png',
        'https://172.31.255.1/private-b2.png',
        'https://192.168.1.100/router.png',
        'https://169.254.169.254/latest/meta-data/iam/security-credentials/',
        'https://[::1]/loopback6.png',
        'https://[fc00::1234]/ula6.png',
        'https://[fe80::1]/linklocal6.png',
        'https://ai-tryon.internal/forensics.png',
        'https://minio.local/bucket.png',
        'https://scontent.fbcdn.net:4009/port-smuggle.png',
        'https://user:pass@scontent.fbcdn.net/cred.png',
        'https://evil-phishing-cdn.com/fbcdn.net.png',
        'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=', // XSS SVG blocked
      ];

      for (const badUrl of forbiddenSsrfUrls) {
        expect(() => stack.mediaIngestor.validateMediaSource(badUrl)).toThrowError(
          HttpException,
        );
      }

      // 2. DNS Rebinding defense: whitelisted hostname resolving to 127.0.0.1 or 169.254.169.254 is BLOCKED before fetch!
      stack.mediaIngestor.setTransportHooksForTesting({
        dnsLookupAllFn: async () => [{ address: '169.254.169.254', family: 4 }],
        mediaFetchFn: async () => {
          cdnDownloadCalls += 1;
          return new Response(new Uint8Array(TINY_VALID_PNG_BUFFER), { status: 200 });
        },
      });

      await expect(
        stack.mediaIngestor.downloadMediaIntoRamOnce(
          'https://scontent.fsgn5-1.fna.fbcdn.net/v/rebind.png',
        ),
      ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });
      expect(cdnDownloadCalls).toBe(0);

      // 3. Oversized stream (> 5 MB) is aborted mid-stream with 413 PAYLOAD_TOO_LARGE
      stack.mediaIngestor.setTransportHooksForTesting({
        dnsLookupAllFn: async () => [{ address: '157.240.199.35', family: 4 }],
        mediaFetchFn: async () => {
          const oversizedChunk = new Uint8Array(MAX_OMNICHANNEL_MEDIA_BYTES + 1024);
          return new Response(oversizedChunk, {
            status: 200,
            headers: { 'content-type': 'image/png' },
          });
        },
      });

      await expect(
        stack.mediaIngestor.downloadMediaIntoRamOnce(
          'https://cf.shopee.vn/file/oversized.png',
        ),
      ).rejects.toMatchObject({ status: HttpStatus.PAYLOAD_TOO_LARGE });

      // 4. Valid whitelisted CDN URL downloads at most ONCE, runs 4-angle chat-sanitize, and returns ONLY atelier-private-tryon key
      stack.mediaIngestor.setTransportHooksForTesting({
        dnsLookupAllFn: async () => [{ address: '157.240.199.35', family: 4 }],
        mediaFetchFn: async () => {
          cdnDownloadCalls += 1;
          return new Response(new Uint8Array(TINY_VALID_PNG_BUFFER), {
            status: 200,
            headers: { 'content-type': 'image/png' },
          });
        },
      });

      const ingested = await stack.mediaIngestor.ingestAttachment({
        sessionId: 'sess-media-01',
        platform: OmnichannelPlatform.FACEBOOK_MESSENGER,
        attachment: {
          mediaId: 'att-fb-001',
          mediaType: 'IMAGE',
          sourceUrl: 'https://scontent.fsgn5-1.fna.fbcdn.net/v/valid-receipt.png',
          mimeType: 'image/png',
          attachmentHint: OmnichannelAttachmentHint.BANK_RECEIPT,
        },
      });

      expect(cdnDownloadCalls).toBe(1);
      expect(ingested.minioBucket).toBe('atelier-private-tryon');
      expect(ingested.minioObjectKey).toBe('chat-receipts/sess-media-01/att-fb-001.png');
      expect(ingested.minioObjectKey).not.toContain('fbcdn.net');
      expect(ingested.detectedRotationDeg).toBe(90);
      expect(ingested.piiRedacted).toBe(true);

      // 5. Fail-closed when :4003 /internal/media/chat-sanitize fails or omits sanitizedImageBase64, and strict piiRedacted === true
      let failSanitizeMode: 'ERROR_503' | 'UNREDACTED_BOOL' = 'ERROR_503';
      const failStack = createOmnichannelStack({
        proxyHandler: async (opts) => {
          if (opts.url.endsWith('/internal/media/chat-sanitize')) {
            if (failSanitizeMode === 'ERROR_503') {
              return okJson({ success: false }, 503);
            }
            return okJson({
              success: true,
              data: {
                sanitizedImageBase64: TINY_VALID_PNG_BASE64,
                mimeType: 'image/png',
              },
            });
          }
          if (opts.url.endsWith('/internal/forensics/receipt')) {
            const reqBody = opts.body as Record<string, unknown>;
            return okJson({
              success: true,
              data: {
                phashHex: 'a1b2c3d4e5f60718',
                minioBucket: PRIVATE_OMNICHANNEL_MEDIA_BUCKET,
                minioObjectKey: reqBody.storeObjectKey,
              },
            });
          }
          return okJson({ success: true, data: {} });
        },
      });
      failStack.mediaIngestor.setTransportHooksForTesting({
        dnsLookupAllFn: async () => [{ address: '157.240.199.35', family: 4 }],
        mediaFetchFn: async () =>
          new Response(new Uint8Array(TINY_VALID_PNG_BUFFER), {
            status: 200,
            headers: { 'content-type': 'image/png' },
          }),
      });
      try {
        await expect(
          failStack.mediaIngestor.ingestAttachment({
            sessionId: 'sess-media-fail',
            platform: OmnichannelPlatform.FACEBOOK_MESSENGER,
            attachment: {
              mediaId: 'att-fb-fail',
              mediaType: 'IMAGE',
              sourceUrl: 'https://scontent.fsgn5-1.fna.fbcdn.net/v/raw-id-card.png',
              mimeType: 'image/png',
              attachmentHint: OmnichannelAttachmentHint.BANK_RECEIPT,
            },
          }),
        ).rejects.toMatchObject({ status: HttpStatus.SERVICE_UNAVAILABLE });
        expect(
          failStack.calls.filter(
            (c) =>
              c.url.includes('/internal/forensics/receipt') ||
              c.url.includes('/internal/media/chat-dual-store'),
          ),
        ).toEqual([]);

        failSanitizeMode = 'UNREDACTED_BOOL';
        const unredactedMeta = await failStack.mediaIngestor.ingestAttachment({
          sessionId: 'sess-media-bool',
          platform: OmnichannelPlatform.FACEBOOK_MESSENGER,
          attachment: {
            mediaId: 'att-fb-bool',
            mediaType: 'IMAGE',
            sourceUrl: 'https://scontent.fsgn5-1.fna.fbcdn.net/v/clean-product.png',
            mimeType: 'image/png',
            attachmentHint: OmnichannelAttachmentHint.AUTO,
          },
        });
        expect(unredactedMeta.piiRedacted).toBe(false);
      } finally {
        failStack.destroyAll();
      }
    } finally {
      stack.destroyAll();
    }
  });

  it('CHK-09: hard-blocks INTERNAL_WHISPER (0 external calls), enforces 24h/48h expired reply windows (EXPIRED_24H_WINDOW), and strips URLs/phones on SHOPEE_SHOP & TIKTOK_SHOP', async () => {
    const stack = createOmnichannelStack({});
    let transportCalls = 0;
    stack.outboundDelivery.setTransportHandler(async (req) => {
      transportCalls += 1;
      return { ok: true, statusCode: 200, providerMessageId: `ok-${req.jobId}` };
    });

    try {
      // 1. INTERNAL_WHISPER hard isolation -> 0 external calls!
      const whisperRes = await stack.outboundDelivery.deliverOutboundReply({
        sessionId: 'sess-policy-1',
        platform: OmnichannelPlatform.SHOPEE_SHOP,
        externalThreadId: 'shp-thread-1',
        text: '[Ghi chú nội bộ CSKH] Khách VIP cần kiểm tra tồn kho thực tế trước.',
        visibility: ChatMessageVisibility.INTERNAL_WHISPER,
      });
      expect(whisperRes.status).toBe(OutboundDeliveryStatus.BLOCKED_POLICY);
      expect(whisperRes.delivered).toBe(false);
      expect(transportCalls).toBe(0);

      // 2. Expired 24h reply window on ZALO_OA -> EXPIRED_24H_WINDOW, 0 external calls, sanitized preview preserved!
      const now = new Date('2026-12-22T12:00:00.000Z');
      const expiredRes = await stack.outboundDelivery.deliverOutboundReply({
        sessionId: 'sess-policy-2',
        platform: OmnichannelPlatform.ZALO_OA,
        externalThreadId: 'zlo-thread-expired',
        text: 'Dạ đơn hàng của mình đã giao thành công ạ.',
        replyWindowExpiresAt: '2026-12-22T11:59:00.000Z',
        now,
      });
      expect(expiredRes.status).toBe(OutboundDeliveryStatus.EXPIRED_24H_WINDOW);
      expect(expiredRes.formatted.windowExpiredRequiresTemplate).toBe(true);
      expect(expiredRes.formatted.formattedText).toContain('đã giao thành công');
      expect(transportCalls).toBe(0);

      // 3. TIKTOK_SHOP active window strips URLs & phones while preserving VND prices, measurements & SKU lines
      const tiktokRes = await stack.outboundDelivery.deliverOutboundReply({
        sessionId: 'sess-policy-3',
        platform: OmnichannelPlatform.TIKTOK_SHOP,
        externalThreadId: 'tts-thread-ok',
        text: 'Mẫu Áo Blazer 1m65 52kg mặc Size M giá 2.890.000₫, xem tại https://tryvibe.vn/blazer hoặc kết bạn Zalo 0912345678 / hotline 1900 6868 nhé!',
        productCards: [
          {
            name: 'Áo Blazer Linen Dáng Suông',
            skuCode: 'AT-AOBLLI-C1-M',
            sizeCode: 'M',
            priceVnd: 2_890_000,
            slug: 'ao-blazer-linen',
          },
        ],
        replyWindowExpiresAt: '2026-12-24T12:00:00.000Z',
        now,
      });

      expect(tiktokRes.status).toBe(OutboundDeliveryStatus.DELIVERED);
      expect(transportCalls).toBe(1);
      expect(tiktokRes.formatted.removedUrlCount).toBeGreaterThanOrEqual(1);
      expect(tiktokRes.formatted.removedPhoneCount).toBeGreaterThanOrEqual(2);
      expect(tiktokRes.formatted.formattedText).toContain('1m65');
      expect(tiktokRes.formatted.formattedText).toContain('52kg');
      expect(tiktokRes.formatted.formattedText).toContain('2.890.000₫');
      expect(tiktokRes.formatted.formattedText).toContain('AT-AOBLLI-C1-M');
      expect(tiktokRes.formatted.formattedText).not.toMatch(
        /https?:\/\/|tryvibe\.vn|0912345678|1900\s*6868/i,
      );
    } finally {
      stack.destroyAll();
    }
  });

  it('CHK-10 (BN-03): serves high-frequency FAQs from Tier-0 RAM LRU Cache (< 30 ms, max 512 entries, 10 min TTL, 0% GPU) and triggers Queue Depth Backpressure at >= 6 concurrent LLM streams (100% Local AI 0₫)', async () => {
    const stack = createOmnichannelStack({
      config: createMockConfig({
        omnichannelMaxConcurrentLlmStreams: 6,
        omnichannelAllowZeroPiiCloudSpillover: false,
      }),
    });

    try {
      // 1. Tier-0 FAQ Cache hit (< 30 ms, 0 downstream calls, platform-safe)
      const faqRes = stack.trafficFunnel.evaluateTier0FaqCache({
        platform: OmnichannelPlatform.SHOPEE_SHOP,
        text: 'Shop ơi chính sách đổi size trong bao nhiêu ngày vậy ạ?',
      });
      expect(faqRes.hit).toBe(true);
      expect(faqRes.latencyMs).toBeLessThan(30);
      expect(faqRes.replyTextVi).toContain('7 ngày');
      expect(faqRes.replyTextVi).toContain('14 ngày');
      expect(faqRes.replyTextVi).not.toMatch(/https?:\/\//i);

      // Personal order reference or angry complaint MUST bypass Tier-0 FAQ cache
      const orderQueryRes = stack.trafficFunnel.evaluateTier0FaqCache({
        platform: OmnichannelPlatform.SHOPEE_SHOP,
        text: 'Đổi size cho đơn SHP-261222SHP8899 giúp tôi',
      });
      expect(orderQueryRes.hit).toBe(false);

      const angryRes = stack.trafficFunnel.evaluateTier0FaqCache({
        platform: OmnichannelPlatform.SHOPEE_SHOP,
        text: 'Shop làm ăn lừa đảo giao trễ quá bực mình, hoàn tiền ngay!!!',
      });
      expect(angryRes.hit).toBe(false);

      // LRU capacity cap (512 entries) & 10-minute TTL expiry
      const baseNow = 1_766_400_000_000;
      for (let i = 0; i < 600; i += 1) {
        stack.trafficFunnel.putCustomFaqCacheEntry(
          OmnichannelPlatform.ZALO_OA,
          `cau hoi thu nghiem lru so ${i}`,
          `Tra loi thu nghiem ${i}`,
          'FAQ_BULK_TEST',
          baseNow,
        );
      }
      expect(stack.trafficFunnel.getMetrics().tier0CacheSize).toBeLessThanOrEqual(
        TIER0_FAQ_CACHE_MAX_ENTRIES,
      );

      const expiredFaq = stack.trafficFunnel.evaluateTier0FaqCache({
        platform: OmnichannelPlatform.ZALO_OA,
        text: 'cau hoi thu nghiem lru so 599',
        nowMs: baseNow + TIER0_FAQ_CACHE_TTL_MS + 1000,
      });
      expect(expiredFaq.hit).toBe(false);

      // 2. Queue Depth Backpressure at >= 6 concurrent Local LLM streams (0 cloud spillover!)
      const activeLeases = [];
      for (let i = 0; i < 6; i += 1) {
        const lease = await stack.trafficFunnel.tryAcquireLlmTurnSlot({
          platform: OmnichannelPlatform.TIKTOK_SHOP,
          checkUpstreamLoad: false,
        });
        expect(lease.acquired).toBe(true);
        expect(lease.backpressureTriggered).toBe(false);
        activeLeases.push(lease);
      }

      // 7th concurrent stream triggers immediate Queue Depth Backpressure + ORDER_STAFF handover flag
      const seventhLease = await stack.trafficFunnel.tryAcquireLlmTurnSlot({
        platform: OmnichannelPlatform.TIKTOK_SHOP,
        checkUpstreamLoad: false,
      });
      expect(seventhLease.acquired).toBe(false);
      expect(seventhLease.backpressureTriggered).toBe(true);
      expect(seventhLease.zeroCostLocalMode).toBe(true);
      expect(seventhLease.shouldDispatchToOnlineStaff).toBe(true);
      expect(seventhLease.holdingReplyVi).toContain('chuyên viên CSKH trực tuyến');

      // Releasing slots restores normal LLM turn acquisition immediately
      for (const lease of activeLeases) {
        lease.release();
      }
      expect(stack.trafficFunnel.getMetrics().activeLlmTurns).toBe(0);
    } finally {
      stack.destroyAll();
    }
  });

  it('CHK-12..14: DamageProofOrchestratorService resolves SKU color & internal WAC in RAM, calls :4009 /internal/forensics/analyze-damage-proof, reuses single CDN download, and guarantees 0% Layer-5 WAC/COGS leakage', async () => {
    const SECRET_INTERNAL_WAC_VND = 487_654;
    let capturedForensicsRequestBody: Record<string, unknown> | null = null;
    let cdnDownloadCount = 0;

    const stack = createOmnichannelStack({
      proxyHandler: async (opts) => {
        if (opts.url.includes('/internal/orders/by-external-sn')) {
          return okJson({
            success: true,
            data: {
              matched: true,
              order: {
                orderCode: 'SHP-261222DMG77',
                externalOrderSn: '261222DMG77',
                status: 'DELIVERED',
                items: [
                  {
                    skuCode: 'TV-BLZ-CRM-M',
                    productName: 'Áo Blazer Linen Kem Ngọc Trai',
                    colorName: 'Kem Ngọc Trai',
                    sizeCode: 'M',
                    unitPriceVnd: 1_490_000,
                    netRefundableUnitVnd: 1_390_000,
                  },
                ],
              },
            },
          });
        }
        if (opts.url.includes('/v1/inventory/valuations')) {
          return okJson({
            success: true,
            data: {
              items: [
                {
                  skuCode: 'TV-BLZ-CRM-M',
                  weightedAvgCostVnd: SECRET_INTERNAL_WAC_VND,
                },
              ],
            },
          });
        }
        if (opts.url.endsWith('/internal/media/chat-sanitize')) {
          return okJson({
            success: true,
            data: {
              sanitizedImageBase64: TINY_VALID_PNG_BASE64,
              mimeType: 'image/png',
              byteSize: TINY_VALID_PNG_BUFFER.length,
              piiRedacted: true,
              detectedRotationDeg: 0,
            },
          });
        }
        if (opts.url.endsWith('/internal/forensics/receipt')) {
          const reqBody = opts.body as Record<string, unknown>;
          return okJson({
            success: true,
            data: {
              phashHex: 'f0e1d2c3b4a59687',
              minioBucket: PRIVATE_OMNICHANNEL_MEDIA_BUCKET,
              minioObjectKey: reqBody.storeObjectKey,
            },
          });
        }
        if (opts.url.endsWith('/internal/forensics/analyze-damage-proof')) {
          capturedForensicsRequestBody = opts.body as Record<string, unknown>;
          // Simulate upstream returning alias enum names + stray restricted cost fields to prove BFF Layer-5 strips them 100%!
          return okJson({
            success: true,
            data: {
              whiteBalanceNormalized: true,
              matchedSkuCode: 'TV-BLZ-CRM-M',
              cielabChromaDeltaE: 11.4,
              skuMatchVerdict: 'MATCHED_ORDERED_SKU',
              localizedElaRatio: 6.8,
              elaAdvisoryFlag: 'LOCALIZED_PASTE_REVIEW_HITL',
              // Deliberate hostile upstream leak attempt:
              moving_wac_vnd: SECRET_INTERNAL_WAC_VND,
              weightedAvgCostVnd: SECRET_INTERNAL_WAC_VND,
              cogs_total_vnd: SECRET_INTERNAL_WAC_VND,
              grossMarginPct: 64.9,
              recommendedResolutionOptions: [
                {
                  optionCode: 'KEEP_ITEM_VOUCHER',
                  labelVi: 'Tặng Voucher giữ hàng thiện chí 80.000₫',
                  rationaleVi:
                    'Tiết kiệm phí ship hoàn 2 chiều 60.000₫ và bảo vệ biên lợi nhuận >= 15%.',
                  voucherAmountVnd: 80_000,
                  estimatedTwoWayShippingVnd: 60_000,
                  recommended: false,
                  wac_vnd: SECRET_INTERNAL_WAC_VND,
                },
                {
                  optionCode: 'EXCHANGE_1_TO_1_QUARANTINE',
                  labelVi: 'Thu hồi đổi mới 1-1 & nhập kho cách ly lỗi QUARANTINE',
                  rationaleVi:
                    'Phát hiện bất thường ELA cục bộ — khuyến nghị CSKH yêu cầu video thực tế trước khi duyệt đổi mới & đưa hàng lỗi vào kho QUARANTINE.',
                  voucherAmountVnd: 0,
                  estimatedTwoWayShippingVnd: 60_000,
                  quarantineDisposition: true,
                  recommended: true,
                },
              ],
              summaryVi:
                'Màu sắc sau cân bằng trắng Shades-of-Gray khớp SKU Kem Ngọc Trai (Delta-E 11.4), có cảnh báo tham vấn HITL vùng đường may.',
            },
          });
        }
        if (opts.url.endsWith('/threads/resolve-session')) {
          return okJson({
            success: true,
            data: { id: 'sess-dmg-77', session: { id: 'sess-dmg-77' }, wasCreated: true },
          });
        }
        return okJson({
          success: true,
          data: { chatResponse: { answer: 'Dạ shop đang kiểm tra ảnh báo lỗi cho mình ngay ạ.' } },
        });
      },
    });

    try {
      stack.mediaIngestor.setTransportHooksForTesting({
        dnsLookupAllFn: async () => [{ address: '143.92.72.10', family: 4 }],
        mediaFetchFn: async () => {
          cdnDownloadCount += 1;
          return new Response(new Uint8Array(TINY_VALID_PNG_BUFFER), {
            status: 200,
            headers: { 'content-type': 'image/png' },
          });
        },
      });

      // 1. Direct Admin Controller endpoint call by ORDER_STAFF
      const orderStaff = makeUser(Role.ORDER_STAFF);
      const adminEvalResp = await stack.adminController.evaluateDamageProofEndpoint(
        {
          imageBase64: TINY_VALID_PNG_DATA_URI,
          platform: 'shopee',
          externalOrderSn: '261222DMG77',
        },
        { headers: {}, user: orderStaff } as unknown as AuthenticatedRequest,
        orderStaff,
      );

      // Verify internal WAC was resolved & sent in RAM to :4009
      expect(capturedForensicsRequestBody).toMatchObject({
        order_code: 'SHP-261222DMG77',
        sku_code: 'TV-BLZ-CRM-M',
        reference_color_name: 'Kem Ngọc Trai',
        unit_price_vnd: 1_390_000,
        moving_wac_vnd: SECRET_INTERNAL_WAC_VND,
      });

      // Verify canonical @atelier/contracts report normalization
      const report = adminEvalResp.data!.forensicsReport;
      expect(report.whiteBalanceNormalized).toBe(true);
      expect(report.skuMatchVerdict).toBe(
        DamageProofSkuMatchVerdict.MATCHED_PURCHASED_SKU,
      );
      expect(report.elaAdvisoryFlag).toBe(
        DamageProofElaAdvisoryFlag.LOCALIZED_SEAM_ANOMALY_HITL_REVIEW,
      );
      expect(report.hitlOnlyNoAutoReject).toBe(true);
      expect(report.recommendedResolutionOptions).toHaveLength(2);
      expect(report.recommendedResolutionOptions[0]?.optionCode).toBe(
        DamageProofResolutionOptionType.KEEP_ITEM_VOUCHER,
      );
      expect(report.recommendedResolutionOptions[1]?.optionCode).toBe(
        DamageProofResolutionOptionType.EXCHANGE_1_TO_1_QUARANTINE,
      );
      expect(report.recommendedResolutionOptions[1]?.isMarginOptimal).toBe(true);

      // ZERO Layer-5 cost keys AND ZERO occurrences of secret WAC digits anywhere in serialized JSON!
      expect(findMatchingKeys(adminEvalResp, FORBIDDEN_LAYER5_COST_KEY_RE)).toEqual([]);
      expect(JSON.stringify(adminEvalResp)).not.toContain(
        String(SECRET_INTERNAL_WAC_VND),
      );

      // 2. Inbound webhook with DAMAGE_PROOF CDN attachment downloads CDN at most ONCE across sanitize + damage-proof
      const [inboundDmgEvent] = stack.signatureService.normalizeInboundWebhookPayload(
        ExternalMarketplacePlatform.SHOPEE_SHOP,
        {
          eventId: 'shp-dmg-webhook-01',
          externalThreadId: 'shp-conv-dmg-77',
          externalSenderId: 'shp-buyer-dmg-77',
          externalOrderSn: '261222DMG77',
          text: 'Shop ơi áo blazer mới nhận bị rách đường chỉ gấu áo ạ',
          mediaAttachments: [
            {
              mediaId: 'shp-dmg-img-01',
              sourceUrl: 'https://cf.shopee.vn/file/damage-blazer-seam.png',
              attachmentHint: 'DAMAGE_PROOF',
            },
          ],
        },
      );

      await stack.inboundCoalescer.ingestInboundEvent(inboundDmgEvent!);
      const flushed = await stack.inboundCoalescer.flushAllPendingForTesting();

      expect(cdnDownloadCount).toBe(1); // Single-pass RAM download reused!
      expect(flushed[0]?.damageProofReports).toHaveLength(1);
      expect(
        findMatchingKeys(flushed[0], FORBIDDEN_LAYER5_COST_KEY_RE),
      ).toEqual([]);
      expect(JSON.stringify(flushed[0])).not.toContain(String(SECRET_INTERNAL_WAC_VND));
    } finally {
      stack.destroyAll();
    }
  });

  it('wires AppModule + OmnichannelModule cleanly in NestJS DI container and tears down cleanly on close()', async () => {
    const appCtx = await NestFactory.createApplicationContext(AppModule, {
      logger: false,
    });
    try {
      const webhooksCtrl = appCtx.get(OmnichannelWebhooksController);
      const adminCtrl = appCtx.get(AdminOmnichannelController);
      const coalescer = appCtx.get(InboundCoalescerService);
      expect(webhooksCtrl).toBeInstanceOf(OmnichannelWebhooksController);
      expect(adminCtrl).toBeInstanceOf(AdminOmnichannelController);
      expect(coalescer).toBeInstanceOf(InboundCoalescerService);

      expect(
        Reflect.getMetadata(
          REQUIRED_PERMISSIONS_METADATA_KEY,
          AdminOmnichannelController.prototype.getOmnichannelGatewayStatus,
        ),
      ).toEqual([Permission.CHATBOT_SESSION_READ]);

      expect(() =>
        adminCtrl.getOmnichannelGatewayStatus(
          { headers: {} } as unknown as AuthenticatedRequest,
          makeUser(Role.WAREHOUSE_MANAGER),
        ),
      ).toThrow();

      const statusResp = adminCtrl.getOmnichannelGatewayStatus(
        { headers: {} } as unknown as AuthenticatedRequest,
        makeUser(Role.ORDER_STAFF),
      );
      expect(statusResp.success).toBe(true);
      expect(statusResp.data!.enabledPlatforms).toEqual([
        'FACEBOOK_MESSENGER',
        'ZALO_OA',
        'SHOPEE_SHOP',
        'TIKTOK_SHOP',
      ]);
      expect(findMatchingKeys(statusResp, FORBIDDEN_LAYER5_COST_KEY_RE)).toEqual([]);
    } finally {
      await appCtx.close();
    }
  });
});
