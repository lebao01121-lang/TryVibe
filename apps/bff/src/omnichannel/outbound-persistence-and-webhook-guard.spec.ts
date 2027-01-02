import 'reflect-metadata';
import * as crypto from 'node:crypto';
import { HttpStatus } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ErrorCode,
  ExternalMarketplacePlatform,
  OmnichannelPlatform,
  OutboundChannelDeliveryJobSchema,
  OutboundDeliveryStatus,
  type OutboundChannelDeliveryJob,
} from '@atelier/contracts';
import type { Request } from 'express';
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
  type BffConfig,
} from '../config/env';
import { DamageProofOrchestratorService } from './damage-proof-orchestrator.service';
import { InboundCoalescerService } from './inbound-coalescer.service';
import { OmnichannelMediaIngestorService } from './omnichannel-media-ingestor.service';
import { OmnichannelSignatureService } from './omnichannel-signature.service';
import { OmnichannelTrafficFunnelService } from './omnichannel-traffic-funnel.service';
import { OmnichannelWebhooksController } from './omnichannel-webhooks.controller';
import {
  OUTBOUND_JOBS_HASH_KEY,
  OUTBOUND_RETRY_ZSET_KEY,
  OUTBOUND_STORE_TTL_SECONDS,
  OutboundDeliveryStoreService,
} from './outbound-delivery-store.service';
import { OutboundDeliveryService } from './outbound-delivery.service';
import {
  DEFAULT_LIVESTREAM_COMMENT_DEDUP_WINDOW_SECONDS,
  WebhookGuardService,
} from './webhook-guard.service';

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
    omnichannelMaxConcurrentLlmStreams:
      DEFAULT_OMNICHANNEL_MAX_CONCURRENT_LLM_STREAMS,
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

/**
 * Faithful in-memory Redis mock supporting native Hash, Sorted Set, TTL tracking,
 * SET NX EX, and Lua script execution (`ZRANGEBYSCORE+ZREM` & Token Bucket).
 */
function createFullMockRedis(options: { offline?: boolean } = {}) {
  let online = !options.offline;
  const kv = new Map<string, string>();
  const hashes = new Map<string, Map<string, string>>();
  const zsets = new Map<string, Map<string, number>>();
  const keyTtls = new Map<string, number>();

  const raw = {
    hset: vi.fn(async (key: string, field: string, value: string) => {
      if (!online) throw new Error('Redis offline');
      let map = hashes.get(key);
      if (!map) {
        map = new Map<string, string>();
        hashes.set(key, map);
      }
      const isNew = !map.has(field);
      map.set(field, value);
      return isNew ? 1 : 0;
    }),
    hget: vi.fn(async (key: string, field: string) => {
      if (!online) throw new Error('Redis offline');
      return hashes.get(key)?.get(field) ?? null;
    }),
    hgetall: vi.fn(async (key: string) => {
      if (!online) throw new Error('Redis offline');
      const map = hashes.get(key);
      if (!map) return {};
      return Object.fromEntries(map.entries());
    }),
    zadd: vi.fn(async (key: string, score: number | string, member: string) => {
      if (!online) throw new Error('Redis offline');
      let zset = zsets.get(key);
      if (!zset) {
        zset = new Map<string, number>();
        zsets.set(key, zset);
      }
      const isNew = !zset.has(member);
      zset.set(member, Number(score));
      return isNew ? 1 : 0;
    }),
    zrangebyscore: vi.fn(
      async (
        key: string,
        min: number | string,
        max: number | string,
        ...args: (string | number)[]
      ) => {
        if (!online) throw new Error('Redis offline');
        const zset = zsets.get(key);
        if (!zset) return [];
        const minNum = min === '-inf' ? Number.NEGATIVE_INFINITY : Number(min);
        const maxNum = max === '+inf' ? Number.POSITIVE_INFINITY : Number(max);
        let offset = 0;
        let count = Number.POSITIVE_INFINITY;
        if (args[0] === 'LIMIT') {
          offset = Number(args[1] ?? 0);
          count = Number(args[2] ?? Number.POSITIVE_INFINITY);
        }
        return Array.from(zset.entries())
          .filter(([, score]) => score >= minNum && score <= maxNum)
          .sort((a, b) => a[1] - b[1])
          .slice(offset, offset + count)
          .map(([member]) => member);
      },
    ),
    zrem: vi.fn(async (key: string, ...members: string[]) => {
      if (!online) throw new Error('Redis offline');
      const zset = zsets.get(key);
      if (!zset) return 0;
      let removed = 0;
      for (const m of members) {
        if (zset.delete(m)) removed += 1;
      }
      return removed;
    }),
    expire: vi.fn(async (key: string, seconds: number) => {
      if (!online) throw new Error('Redis offline');
      keyTtls.set(key, seconds);
      return 1;
    }),
    eval: vi.fn(
      async (script: string, _numKeys: number, ...args: (string | number)[]) => {
        if (!online) throw new Error('Redis offline');
        if (script.includes('ZRANGEBYSCORE')) {
          const key = String(args[0]);
          const maxScore = Number(args[1]);
          const limit = Number(args[2]);
          const due = await raw.zrangebyscore(
            key,
            '-inf',
            maxScore,
            'LIMIT',
            0,
            limit,
          );
          if (due.length > 0) {
            await raw.zrem(key, ...due);
          }
          return due;
        }
        if (script.includes('HMGET') && script.includes('refill_per_ms')) {
          const key = String(args[0]);
          const capacity = Number(args[1]);
          const refillPerMs = Number(args[2]);
          const nowMs = Number(args[3]);
          const requested = Number(args[4]);
          const ttlSec = Number(args[5]);

          let map = hashes.get(key);
          if (!map) {
            map = new Map<string, string>();
            hashes.set(key, map);
          }
          const prevTokensRaw = map.get('tokens');
          const prevLastMsRaw = map.get('last_ms');

          let tokens: number;
          if (prevTokensRaw === undefined || prevLastMsRaw === undefined) {
            tokens = capacity;
          } else {
            const elapsed = Math.max(0, nowMs - Number(prevLastMsRaw));
            tokens = Math.min(
              capacity,
              Number(prevTokensRaw) + elapsed * refillPerMs,
            );
          }

          let allowed = 0;
          let retryAfterMs = 0;
          if (tokens >= requested) {
            tokens -= requested;
            allowed = 1;
          } else {
            const deficit = requested - tokens;
            retryAfterMs =
              refillPerMs > 0 ? Math.ceil(deficit / refillPerMs) : 1000;
          }

          map.set('tokens', tokens.toFixed(6));
          map.set('last_ms', String(nowMs));
          keyTtls.set(key, ttlSec);
          return [allowed, tokens.toFixed(6), retryAfterMs];
        }
        throw new Error('Unsupported mock Lua script');
      },
    ),
  };

  const service = {
    client: {
      raw,
      connect: vi.fn(async () => online),
      isConnected: vi.fn(() => online),
    },
    getSafe: vi.fn(async (key: string) => (online ? (kv.get(key) ?? null) : null)),
    setSafe: vi.fn(async (key: string, value: string, ttlSeconds?: number) => {
      if (!online) return false;
      kv.set(key, value);
      if (ttlSeconds !== undefined) keyTtls.set(key, ttlSeconds);
      return true;
    }),
    delSafe: vi.fn(async (...keys: string[]) => {
      if (!online) return 0;
      let count = 0;
      for (const k of keys) {
        if (kv.delete(k)) count += 1;
      }
      return count;
    }),
    setNxWithTtlSafe: vi.fn(
      async (key: string, value: string, ttlSeconds: number) => {
        if (!online) return null;
        if (kv.has(key)) return false;
        kv.set(key, value);
        keyTtls.set(key, ttlSeconds);
        return true;
      },
    ),
    incrWithTtlSafe: vi.fn(async () => (online ? { count: 1, ttlSeconds: 60 } : null)),
    incrByWithTtlSafe: vi.fn(async () => (online ? 1 : null)),
    getTtlSecondsSafe: vi.fn(async (key: string) =>
      online ? (keyTtls.get(key) ?? -2) : null,
    ),
    pushReplayEventSafe: vi.fn(async () => false),
    getReplayEventsSafe: vi.fn(async () => null),
    delByPatternSafe: vi.fn(async () => 0),
    ping: vi.fn(async () => online),
    isConnected: vi.fn(() => online),
  } as unknown as BffRedisService;

  return {
    service,
    raw,
    kv,
    hashes,
    zsets,
    keyTtls,
    setOnline(next: boolean) {
      online = next;
    },
  };
}

function makeSampleJob(
  overrides: Partial<OutboundChannelDeliveryJob> = {},
): OutboundChannelDeliveryJob {
  const nowIso = new Date('2026-12-24T06:00:00.000Z').toISOString();
  return OutboundChannelDeliveryJobSchema.parse({
    jobId: 'outjob-restart-001',
    sessionId: 'sess-restart-001',
    messageId: 'msg-001',
    platform: OmnichannelPlatform.FACEBOOK_MESSENGER,
    externalThreadId: 'fbm:page-1:buyer-99',
    externalRecipientId: 'buyer-99',
    formattedText: 'Dạ TryVibe đã giữ size M cho anh/chị ạ.',
    status: OutboundDeliveryStatus.RETRYING,
    attemptCount: 1,
    maxAttempts: 4,
    nextRetryAt: new Date('2026-12-24T06:00:01.000Z').toISOString(),
    replyWindowExpiresAt: new Date('2026-12-25T06:00:00.000Z').toISOString(),
    policyViolationsStripped: [],
    lastError: 'HTTP 503 upstream overloaded',
    isSandboxSimulation: false,
    createdAt: nowIso,
    updatedAt: nowIso,
    deliveredAt: null,
    ...overrides,
  });
}

describe('Phase 0D — Outbound Delivery Persistence & Omnichannel Webhook Guard', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('OutboundDeliveryStoreService & Restart Recovery', () => {
    it('persists jobs in Redis Hash + Sorted Set with 7-day TTL and recovers pending retries across fresh BFF service instances', async () => {
      const mockRedis = createFullMockRedis();
      const config = createMockConfig();

      // Instance 1 (before simulated BFF crash/restart)
      const store1 = new OutboundDeliveryStoreService(mockRedis.service);
      const t0 = Date.parse('2026-12-24T06:00:00.000Z');
      const dueJob = makeSampleJob({
        jobId: 'outjob-recover-due-1',
        nextRetryAt: new Date(t0 + 1_000).toISOString(),
        createdAt: new Date(t0).toISOString(),
        updatedAt: new Date(t0).toISOString(),
      });
      const futureJob = makeSampleJob({
        jobId: 'outjob-recover-future-2',
        nextRetryAt: new Date(t0 + 60_000).toISOString(),
        createdAt: new Date(t0 + 100).toISOString(),
        updatedAt: new Date(t0 + 100).toISOString(),
      });

      await store1.saveJob(dueJob);
      await store1.scheduleRetry(dueJob.jobId, t0 + 1_000);
      await store1.saveJob(futureJob);
      await store1.scheduleRetry(futureJob.jobId, t0 + 60_000);

      // Verify exact Redis Hash & Sorted Set keys + 7-day bounded TTL
      expect(mockRedis.hashes.get(OUTBOUND_JOBS_HASH_KEY)?.size).toBe(2);
      expect(mockRedis.zsets.get(OUTBOUND_RETRY_ZSET_KEY)?.size).toBe(2);
      expect(mockRedis.keyTtls.get(OUTBOUND_JOBS_HASH_KEY)).toBe(
        OUTBOUND_STORE_TTL_SECONDS,
      );
      expect(mockRedis.keyTtls.get(OUTBOUND_RETRY_ZSET_KEY)).toBe(
        OUTBOUND_STORE_TTL_SECONDS,
      );
      expect(OUTBOUND_STORE_TTL_SECONDS).toBe(604_800);

      // Simulate BFF restart: brand new store2 + service2 with empty RAM sharing same Redis
      const store2 = new OutboundDeliveryStoreService(mockRedis.service);
      const service2 = new OutboundDeliveryService(
        config,
        mockRedis.service,
        undefined,
        store2,
      );

      const deliveredJobIds: string[] = [];
      service2.setTransportHandler(async (req) => {
        deliveredJobIds.push(req.jobId);
        return {
          ok: true,
          statusCode: 200,
          providerMessageId: `recovered-ack-${req.jobId}`,
        };
      });

      try {
        // Sweep at t0 + 5s -> ONLY dueJob (scheduled for t0 + 1s) is recovered & delivered!
        const sweep1 = await service2.sweepDueRetries({ nowMs: t0 + 5_000 });
        expect(sweep1.sweptCount).toBe(1);
        expect(sweep1.deliveredCount).toBe(1);
        expect(sweep1.processedJobIds).toEqual(['outjob-recover-due-1']);
        expect(deliveredJobIds).toEqual(['outjob-recover-due-1']);

        // Verify persisted job transitioned to DELIVERED and was removed from retry_zset
        const recovered = await store2.getJob('outjob-recover-due-1');
        expect(recovered?.status).toBe(OutboundDeliveryStatus.DELIVERED);
        expect(recovered?.attemptCount).toBe(2);
        expect(recovered?.nextRetryAt).toBeNull();
        expect(recovered?.deliveredAt).toBeTruthy();
        expect(
          mockRedis.zsets.get(OUTBOUND_RETRY_ZSET_KEY)?.has('outjob-recover-due-1'),
        ).toBe(false);
        expect(
          mockRedis.zsets.get(OUTBOUND_RETRY_ZSET_KEY)?.has('outjob-recover-future-2'),
        ).toBe(true);

        // listRecentJobs returns both jobs newest-first
        const recent = await service2.listRecentDeliveryJobs(10);
        expect(recent).toHaveLength(2);
        expect(recent[0]?.jobId).toBe('outjob-recover-due-1');

        // Advance past futureJob's retry time -> futureJob is now recovered too!
        const sweep2 = await service2.sweepDueRetries({ nowMs: t0 + 65_000 });
        expect(sweep2.deliveredCount).toBe(1);
        expect(sweep2.processedJobIds).toEqual(['outjob-recover-future-2']);
        expect(mockRedis.zsets.get(OUTBOUND_RETRY_ZSET_KEY)?.size).toBe(0);
      } finally {
        service2.onModuleDestroy();
      }
    });

    it('preserves mid-backoff RETRYING job across graceful shutdown (onModuleDestroy) and recovers it after restart', async () => {
      const mockRedis = createFullMockRedis();
      const config = createMockConfig();

      const store1 = new OutboundDeliveryStoreService(mockRedis.service);
      const service1 = new OutboundDeliveryService(
        config,
        mockRedis.service,
        undefined,
        store1,
      );

      let firstAttemptExecuted!: () => void;
      const attempt1Done = new Promise<void>((resolve) => {
        firstAttemptExecuted = resolve;
      });

      service1.setTransportHandler(async () => {
        firstAttemptExecuted();
        return {
          ok: false,
          statusCode: 503,
          retryable: true,
          errorMessage: 'Meta Graph temporary 503',
        };
      });

      // Start delivery with long backoff so we can simulate BFF shutdown mid-sleep
      const deliveryPromise = service1.deliverOutboundReply({
        sessionId: 'sess-shutdown-mid-retry',
        platform: OmnichannelPlatform.ZALO_OA,
        externalThreadId: 'zlo:oa-1:buyer-55',
        text: 'Đơn hàng của anh/chị đã sẵn sàng giao hôm nay ạ.',
        baseDelayMs: 10_000,
        maxRetries: 3,
      });

      await attempt1Done;
      // Allow recordDeliveryJob + sleepTracked registration on microtask queue
      await new Promise((resolve) => setTimeout(resolve, 15));

      // Simulate BFF process restart during retry backoff sleep!
      service1.onModuleDestroy();
      const interruptedOutcome = await deliveryPromise;

      expect(interruptedOutcome.status).toBe(OutboundDeliveryStatus.RETRYING);
      expect(interruptedOutcome.job?.jobId).toBeTruthy();
      const jobId = interruptedOutcome.job!.jobId;

      // Boot fresh instance 2 sharing the same Redis
      const store2 = new OutboundDeliveryStoreService(mockRedis.service);
      const service2 = new OutboundDeliveryService(
        config,
        mockRedis.service,
        undefined,
        store2,
      );
      const recoveredCalls: string[] = [];
      service2.setTransportHandler(async (req) => {
        recoveredCalls.push(req.jobId);
        return { ok: true, statusCode: 200, providerMessageId: 'zalo-ok-2' };
      });

      try {
        const sweep = await service2.sweepDueRetries({
          nowMs: Date.now() + 20_000,
        });
        expect(sweep.deliveredCount).toBe(1);
        expect(recoveredCalls).toEqual([jobId]);

        const finalJob = await store2.getJob(jobId);
        expect(finalJob?.status).toBe(OutboundDeliveryStatus.DELIVERED);
        expect(finalJob?.attemptCount).toBe(2);
      } finally {
        service2.onModuleDestroy();
      }
    });

    it('respects expired 24h window (0 transport calls), exhausts permanent failures, and degrades safely to in-memory fallback when Redis is offline', async () => {
      const offlineRedis = createFullMockRedis({ offline: true });
      const config = createMockConfig();
      const store = new OutboundDeliveryStoreService(offlineRedis.service);
      const service = new OutboundDeliveryService(
        config,
        offlineRedis.service,
        undefined,
        store,
      );

      let transportCalls = 0;
      service.setTransportHandler(async () => {
        transportCalls += 1;
        return {
          ok: false,
          statusCode: 502,
          retryable: true,
          errorMessage: 'Upstream 502',
        };
      });

      try {
        const t0 = Date.parse('2026-12-24T08:00:00.000Z');
        // 1. Expired window job -> 0 transport calls, marked EXPIRED_24H_WINDOW
        const expiredWindowJob = makeSampleJob({
          jobId: 'outjob-expired-window',
          replyWindowExpiresAt: new Date(t0 - 1_000).toISOString(),
          attemptCount: 1,
          maxAttempts: 4,
        });
        await store.saveJob(expiredWindowJob);
        await store.scheduleRetry(expiredWindowJob.jobId, t0 - 500);

        // 2. Final retry job (attempt 3 of 4) failing with 502 -> FAILED_PERMANENT
        const finalAttemptJob = makeSampleJob({
          jobId: 'outjob-final-attempt',
          replyWindowExpiresAt: new Date(t0 + 86_400_000).toISOString(),
          attemptCount: 3,
          maxAttempts: 4,
        });
        await store.saveJob(finalAttemptJob);
        await store.scheduleRetry(finalAttemptJob.jobId, t0 - 100);

        const sweep = await service.sweepDueRetries({ nowMs: t0 });
        expect(sweep.sweptCount).toBe(2);
        expect(sweep.expiredCount).toBe(1);
        expect(sweep.failedPermanentCount).toBe(1);
        expect(transportCalls).toBe(1); // Only finalAttemptJob hit transport!

        expect((await store.getJob('outjob-expired-window'))?.status).toBe(
          OutboundDeliveryStatus.EXPIRED_24H_WINDOW,
        );
        expect((await store.getJob('outjob-final-attempt'))?.status).toBe(
          OutboundDeliveryStatus.FAILED_PERMANENT,
        );
        expect(await store.popDueRetries(t0 + 10_000, 10)).toEqual([]);

        // Verify onModuleInit starts unreffed sweep timer & onModuleDestroy cleans up cleanly
        service.onModuleInit();
        expect(store.getStoreStats().redisConnected).toBe(false);
      } finally {
        service.onModuleDestroy();
      }
    });
  });

  describe('WebhookGuardService — Per-Channel Token-Bucket Rate Limiter & Livestream Comment Deduplicator', () => {
    it('allows normal per-channel bursts, throttles excess cleanly, refills over time, and isolates channels (Redis & in-memory fallback)', async () => {
      for (const offline of [false, true]) {
        const mockRedis = createFullMockRedis({ offline });
        const guard = new WebhookGuardService(mockRedis.service);
        guard.configurePlatformBucket(OmnichannelPlatform.FACEBOOK_MESSENGER, {
          capacity: 3,
          refillPerSecond: 2, // 1 token per 500ms
        });
        guard.configurePlatformBucket(OmnichannelPlatform.TIKTOK_SHOP, {
          capacity: 2,
          refillPerSecond: 1,
        });

        const baseTime = 1_766_500_000_000;
        const expectedBackend = offline ? 'memory' : 'redis';

        // 1. Meta allows burst of 3 immediately
        for (let i = 0; i < 3; i += 1) {
          const res = await guard.consumeChannelToken({
            platform: OmnichannelPlatform.FACEBOOK_MESSENGER,
            nowMs: baseTime,
          });
          expect(res.allowed).toBe(true);
          expect(res.backend).toBe(expectedBackend);
          expect(res.remainingTokens).toBeCloseTo(2 - i, 3);
        }

        // 2. 4th request at same millisecond is throttled cleanly with retryAfterMs = 500
        const throttled = await guard.consumeChannelToken({
          platform: OmnichannelPlatform.FACEBOOK_MESSENGER,
          nowMs: baseTime,
        });
        expect(throttled.allowed).toBe(false);
        expect(throttled.remainingTokens).toBe(0);
        expect(throttled.retryAfterMs).toBe(500);
        expect(throttled.retryAfterSeconds).toBe(1);

        // 3. Channel isolation: TikTok Shop still has its full independent bucket!
        const tiktokRes = await guard.consumeChannelToken({
          platform: OmnichannelPlatform.TIKTOK_SHOP,
          nowMs: baseTime,
        });
        expect(tiktokRes.allowed).toBe(true);
        expect(tiktokRes.remainingTokens).toBe(1);

        // 4. After 500ms elapses, 1 token refills for Meta and request succeeds!
        const afterRefill = await guard.consumeChannelToken({
          platform: OmnichannelPlatform.FACEBOOK_MESSENGER,
          nowMs: baseTime + 500,
        });
        expect(afterRefill.allowed).toBe(true);
        expect(afterRefill.remainingTokens).toBeCloseTo(0, 3);
      }
    });

    it('deduplicates repeated livestream comments keyed by (platform, postId, externalSenderId) within 60s while allowing distinct users/posts/platforms and post-window comments', async () => {
      for (const offline of [false, true]) {
        const mockRedis = createFullMockRedis({ offline });
        const guard = new WebhookGuardService(mockRedis.service);
        const t0 = 1_766_510_000_000;

        expect(guard.getMetrics().defaultCommentDedupWindowSeconds).toBe(
          DEFAULT_LIVESTREAM_COMMENT_DEDUP_WINDOW_SECONDS,
        );

        // 1. First comment from buyer-01 on post-live-100 -> allowed
        const first = await guard.checkAndRecordLivestreamComment({
          platform: OmnichannelPlatform.FACEBOOK_MESSENGER,
          postId: 'post-live-100',
          externalSenderId: 'buyer-01',
          commentId: 'cmt-1',
          nowMs: t0,
        });
        expect(first.allowed).toBe(true);
        expect(first.duplicateSuppressed).toBe(false);

        // 2. Rapid duplicate comment burst from same buyer on same post within 60s -> suppressed!
        const dupAt5s = await guard.checkAndRecordLivestreamComment({
          platform: OmnichannelPlatform.FACEBOOK_MESSENGER,
          postId: 'post-live-100',
          externalSenderId: 'buyer-01',
          commentId: 'cmt-2',
          nowMs: t0 + 5_000,
        });
        expect(dupAt5s.allowed).toBe(false);
        expect(dupAt5s.duplicateSuppressed).toBe(true);

        const dupAt59s = await guard.checkAndRecordLivestreamComment({
          platform: OmnichannelPlatform.FACEBOOK_MESSENGER,
          postId: 'post-live-100',
          externalSenderId: 'buyer-01',
          commentId: 'cmt-3',
          nowMs: t0 + 59_000,
        });
        expect(dupAt59s.allowed).toBe(false);
        expect(dupAt59s.duplicateSuppressed).toBe(true);

        // 3. Distinct user on same post -> allowed!
        const otherUser = await guard.checkAndRecordLivestreamComment({
          platform: OmnichannelPlatform.FACEBOOK_MESSENGER,
          postId: 'post-live-100',
          externalSenderId: 'buyer-02',
          commentId: 'cmt-4',
          nowMs: t0 + 10_000,
        });
        expect(otherUser.allowed).toBe(true);
        expect(otherUser.duplicateSuppressed).toBe(false);

        // 4. Same user on distinct post -> allowed!
        const otherPost = await guard.checkAndRecordLivestreamComment({
          platform: OmnichannelPlatform.FACEBOOK_MESSENGER,
          postId: 'post-live-200',
          externalSenderId: 'buyer-01',
          commentId: 'cmt-5',
          nowMs: t0 + 12_000,
        });
        expect(otherPost.allowed).toBe(true);

        // 5. Same user & postId on distinct platform (TikTok vs Meta) -> allowed!
        const otherPlatform = await guard.checkAndRecordLivestreamComment({
          platform: OmnichannelPlatform.TIKTOK_SHOP,
          postId: 'post-live-100',
          externalSenderId: 'buyer-01',
          commentId: 'cmt-6',
          nowMs: t0 + 15_000,
        });
        expect(otherPlatform.allowed).toBe(true);

        // 6. Original (platform, postId, externalSenderId) AFTER 60s window expires -> allowed again!
        const afterWindow = await guard.checkAndRecordLivestreamComment({
          platform: OmnichannelPlatform.FACEBOOK_MESSENGER,
          postId: 'post-live-100',
          externalSenderId: 'buyer-01',
          commentId: 'cmt-7',
          nowMs: t0 + 60_500,
        });
        expect(afterWindow.allowed).toBe(true);
        expect(afterWindow.duplicateSuppressed).toBe(false);
      }
    });
  });

  describe('OmnichannelWebhooksController — Fast HTTP 200 ACK (<500ms), Per-Channel Throttling & Livestream Comment Dedup', () => {
    it('returns fast HTTP 200 ACK (<500ms) without awaiting slow LLM/OCR, suppresses duplicate Meta Livestream comments, and throttles excess channel bursts with HTTP 429', async () => {
      const mockRedis = createFullMockRedis();
      const config = createMockConfig();

      // Deliberately slow 800ms downstream mock to prove webhook ACK never awaits LLM/OCR!
      const slowProxy = {
        extractClientIp: vi.fn(() => '127.0.0.1'),
        request: vi.fn(
          async (_opts: ProxyRequestOptions): Promise<ProxyResponseResult> => {
            await new Promise((resolve) => setTimeout(resolve, 800));
            return {
              status: 200,
              ok: true,
              body: { success: true, data: {} },
              rawText: '{"success":true,"data":{}}',
              contentType: 'application/json',
              setCookies: [],
            };
          },
        ),
        sendProxyResponse: vi.fn(),
      } as unknown as HttpProxyService;

      const signatureService = new OmnichannelSignatureService(config);
      const mediaIngestor = new OmnichannelMediaIngestorService(config, slowProxy);
      const damageProofOrchestrator = new DamageProofOrchestratorService(
        config,
        slowProxy,
        mediaIngestor,
      );
      const trafficFunnel = new OmnichannelTrafficFunnelService(config, slowProxy);
      const outboundStore = new OutboundDeliveryStoreService(mockRedis.service);
      const outboundDelivery = new OutboundDeliveryService(
        config,
        mockRedis.service,
        undefined,
        outboundStore,
      );
      const inboundCoalescer = new InboundCoalescerService(
        config,
        mockRedis.service,
        slowProxy,
        mediaIngestor,
        damageProofOrchestrator,
        trafficFunnel,
        outboundDelivery,
      );
      const webhookGuard = new WebhookGuardService(mockRedis.service);
      webhookGuard.configurePlatformBucket(OmnichannelPlatform.TIKTOK_SHOP, {
        capacity: 2,
        refillPerSecond: 0.1,
      });

      const controller = new OmnichannelWebhooksController(
        config,
        signatureService,
        inboundCoalescer,
        webhookGuard,
      );

      const ingestSpy = vi.spyOn(inboundCoalescer, 'ingestInboundEvent');

      try {
        const nowSec = Math.floor(Date.now() / 1000);

        // 1. Meta Livestream comment burst from same buyer on same post -> 1st accepted in <500ms, 2nd suppressed!
        const makeMetaCommentReq = (commentId: string, senderId: string) => {
          const payload = {
            object: 'page',
            entry: [
              {
                id: 'page-tryvibe-live',
                time: nowSec * 1000,
                changes: [
                  {
                    field: 'feed',
                    value: {
                      item: 'comment',
                      verb: 'add',
                      post_id: 'live-video-9001',
                      comment_id: commentId,
                      from: { id: senderId, name: 'Khách Livestream' },
                      message: 'Chốt áo blazer size M shop ơi!',
                      created_time: nowSec,
                    },
                  },
                ],
              },
            ],
          };
          const rawBody = Buffer.from(JSON.stringify(payload), 'utf8');
          const signed = signatureService.signPlatformWebhookPayload(
            ExternalMarketplacePlatform.FACEBOOK_MESSENGER,
            rawBody,
            nowSec,
          );
          return {
            headers: { ...signed.headers, host: 'localhost:4000' },
            rawBody,
            originalUrl: '/webhooks/omnichannel/facebook-messenger',
            protocol: 'https',
          } as unknown as Request & { rawBody: Buffer };
        };

        const t0 = performance.now();
        const firstCommentAck = await controller.handlePlatformWebhook(
          'facebook-messenger',
          makeMetaCommentReq('cmt-live-001', 'fb-viewer-01'),
        );
        const ackElapsedMs = performance.now() - t0;

        expect(ackElapsedMs).toBeLessThan(500);
        expect(firstCommentAck.success).toBe(true);
        expect(firstCommentAck.data?.accepted).toBe(true);
        expect(firstCommentAck.data?.duplicateIgnoredCount).toBe(0);
        expect(ingestSpy).toHaveBeenCalledTimes(1);

        // Same viewer spamming a second comment with a NEW commentId on the same post within 60s -> suppressed!
        const secondCommentAck = await controller.handlePlatformWebhook(
          'facebook-messenger',
          makeMetaCommentReq('cmt-live-002', 'fb-viewer-01'),
        );
        expect(secondCommentAck.success).toBe(true);
        expect(secondCommentAck.data?.duplicateIgnoredCount).toBe(1);
        expect(secondCommentAck.data?.results[0]?.duplicateIgnored).toBe(true);
        expect(ingestSpy).toHaveBeenCalledTimes(1); // Still 1! Zero duplicate replies queued!

        // Different viewer on the SAME livestream post -> allowed!
        const otherViewerAck = await controller.handlePlatformWebhook(
          'facebook-messenger',
          makeMetaCommentReq('cmt-live-003', 'fb-viewer-02'),
        );
        expect(otherViewerAck.data?.duplicateIgnoredCount).toBe(0);
        expect(ingestSpy).toHaveBeenCalledTimes(2);

        // 2. Per-channel token bucket throttling on TikTok Shop (capacity = 2)
        const makeSignedTikTokReq = (idx: number) => {
          const payload = {
            type: 14,
            shop_id: 'tts-shop-01',
            tts_notification_id: `tts-live-evt-${idx}`,
            timestamp: nowSec,
            data: {
              conversation_id: `tts-conv-${idx}`,
              buyer_user_id: `tts-buyer-${idx}`,
              text: `Tư vấn size mẫu ${idx}`,
            },
          };
          const rawBody = Buffer.from(JSON.stringify(payload), 'utf8');
          const signed = signatureService.signPlatformWebhookPayload(
            ExternalMarketplacePlatform.TIKTOK_SHOP,
            rawBody,
            nowSec,
          );
          return {
            headers: { ...signed.headers, host: 'localhost:4000' },
            rawBody,
            originalUrl: '/webhooks/omnichannel/tiktok-shop',
            protocol: 'https',
          } as unknown as Request & { rawBody: Buffer };
        };

        // Invalid HMAC MUST fail with 401 WITHOUT burning TikTok tokens!
        const badReq = makeSignedTikTokReq(0);
        badReq.headers['x-tts-signature'] = '0'.repeat(64);
        await expect(
          controller.handlePlatformWebhook('tiktok-shop', badReq),
        ).rejects.toMatchObject({ status: HttpStatus.UNAUTHORIZED });

        // First 2 valid signed requests succeed within capacity = 2
        const tt1 = await controller.handlePlatformWebhook(
          'tiktok-shop',
          makeSignedTikTokReq(1),
        );
        const tt2 = await controller.handlePlatformWebhook(
          'tiktok-shop',
          makeSignedTikTokReq(2),
        );
        expect(tt1.success).toBe(true);
        expect(tt2.success).toBe(true);

        // 3rd burst request exceeds TikTok bucket -> HTTP 429 RATE_LIMITED
        await expect(
          controller.handlePlatformWebhook('tiktok-shop', makeSignedTikTokReq(3)),
        ).rejects.toMatchObject({
          status: HttpStatus.TOO_MANY_REQUESTS,
          response: expect.objectContaining({
            success: false,
            error: expect.objectContaining({
              code: ErrorCode.RATE_LIMITED,
            }),
          }),
        });

        // Downstream slow proxy was NEVER awaited during any of the webhook ACKs!
        expect(slowProxy.request).not.toHaveBeenCalled();
      } finally {
        inboundCoalescer.onModuleDestroy();
        outboundDelivery.onModuleDestroy();
        mediaIngestor.onModuleDestroy();
      }
    });

    it('[SEC-BFF-03] validates 300s freshness window against embedded payload event timestamps when x-timestamp header is omitted and rejects stale replays with 401', () => {
      const config = createMockConfig();
      const signatureService = new OmnichannelSignatureService(config);
      const nowMs = Date.parse('2026-12-24T12:00:00.000Z');
      const staleMs = nowMs - 301 * 1000; // 301s old -> exceeds 300s replay window
      const freshMs = nowMs - 60 * 1000; // 60s old -> inside 300s replay window

      const hmacHex = (secret: string, body: Buffer) =>
        crypto.createHmac('sha256', secret).update(body).digest('hex');

      // 1. Meta Graph payload (`entry[].time` & `messaging[].timestamp`) WITHOUT x-timestamp header
      const staleMetaBody = Buffer.from(
        JSON.stringify({
          object: 'page',
          entry: [
            {
              id: 'page-sec-01',
              time: staleMs,
              messaging: [
                {
                  sender: { id: 'psid-replay-1' },
                  timestamp: staleMs,
                  message: { mid: 'mid-replay-1', text: 'Replayed message' },
                },
              ],
            },
          ],
        }),
        'utf8',
      );
      expect(() =>
        signatureService.verifyPlatformWebhookSignature({
          platformSlug: 'facebook-messenger',
          rawBody: staleMetaBody,
          headers: {
            'x-hub-signature-256': `sha256=${hmacHex(DEV_DEFAULT_OMNICHANNEL_META_APP_SECRET, staleMetaBody)}`,
          },
          nowMs,
        }),
      ).toThrowError(expect.objectContaining({ status: HttpStatus.UNAUTHORIZED }));

      // Fresh embedded Meta timestamps WITHOUT x-timestamp -> accepted
      const freshMetaBody = Buffer.from(
        JSON.stringify({
          object: 'page',
          entry: [
            {
              id: 'page-sec-01',
              time: freshMs,
              messaging: [
                {
                  sender: { id: 'psid-fresh-1' },
                  timestamp: freshMs,
                  message: { mid: 'mid-fresh-1', text: 'Fresh message' },
                },
              ],
            },
          ],
        }),
        'utf8',
      );
      expect(
        signatureService.verifyPlatformWebhookSignature({
          platformSlug: 'facebook-messenger',
          rawBody: freshMetaBody,
          headers: {
            'x-hub-signature-256': `sha256=${hmacHex(DEV_DEFAULT_OMNICHANNEL_META_APP_SECRET, freshMetaBody)}`,
          },
          nowMs,
        }),
      ).toBe(ExternalMarketplacePlatform.FACEBOOK_MESSENGER);

      // 2. Zalo OA stale root `timestamp` WITHOUT x-timestamp -> 401
      const staleZaloBody = Buffer.from(
        JSON.stringify({
          event_name: 'user_send_text',
          timestamp: String(staleMs),
          sender: { id: 'zalo-buyer-1' },
          message: { msg_id: 'zlo-stale-1', text: 'Replayed Zalo' },
        }),
        'utf8',
      );
      expect(() =>
        signatureService.verifyPlatformWebhookSignature({
          platformSlug: 'zalo-oa',
          rawBody: staleZaloBody,
          headers: {
            'x-zevent-signature': `mac=${hmacHex(DEV_DEFAULT_OMNICHANNEL_ZALO_OA_SECRET, staleZaloBody)}`,
          },
          nowMs,
        }),
      ).toThrowError(expect.objectContaining({ status: HttpStatus.UNAUTHORIZED }));

      // 3. Payload omitting BOTH x-timestamp header AND embedded event timestamp -> 401
      const noTimestampMetaBody = Buffer.from(
        JSON.stringify({
          object: 'page',
          entry: [{ id: 'page-no-ts', messaging: [{ sender: { id: 'psid-2' }, message: { text: 'No ts' } }] }],
        }),
        'utf8',
      );
      expect(() =>
        signatureService.verifyPlatformWebhookSignature({
          platformSlug: 'facebook-messenger',
          rawBody: noTimestampMetaBody,
          headers: {
            'x-hub-signature-256': `sha256=${hmacHex(DEV_DEFAULT_OMNICHANNEL_META_APP_SECRET, noTimestampMetaBody)}`,
          },
          nowMs,
        }),
      ).toThrowError(expect.objectContaining({ status: HttpStatus.UNAUTHORIZED }));
    });

    it('[SEC-BFF-05] rejects stale body-only signed webhooks even when attacker injects a fresh unsigned x-timestamp header across all 4 platforms, while allowing valid fresh & timestamp-bound webhooks', () => {
      const config = createMockConfig();
      const signatureService = new OmnichannelSignatureService(config);
      const nowMs = Date.parse('2026-12-24T12:00:00.000Z');
      const nowSec = Math.floor(nowMs / 1000);
      const staleSec = nowSec - 600;
      const freshSec = nowSec - 30;
      const webhookUrl = 'https://api.tryvibe.vn/webhooks/omnichannel/shopee';

      const hmacParts = (secret: string, parts: ReadonlyArray<Buffer | string>) => {
        const h = crypto.createHmac('sha256', Buffer.from(secret, 'utf8'));
        for (const p of parts) {
          if (Buffer.isBuffer(p)) h.update(p);
          else h.update(p, 'utf8');
        }
        return h.digest('hex');
      };

      const makeBodies = (tsSec: number) => ({
        meta: Buffer.from(
          JSON.stringify({
            object: 'page',
            entry: [
              {
                id: 'page-sec-05',
                time: tsSec * 1000,
                messaging: [{ sender: { id: 'psid-5' }, timestamp: tsSec * 1000, message: { text: 'hi' } }],
              },
            ],
          }),
          'utf8',
        ),
        zalo: Buffer.from(
          JSON.stringify({
            event_name: 'user_send_text',
            timestamp: String(tsSec * 1000),
            sender: { id: 'zalo-5' },
            message: { msg_id: 'zm-5', text: 'hi' },
          }),
          'utf8',
        ),
        shopee: Buffer.from(
          JSON.stringify({
            shop_id: 1001,
            code: 10,
            timestamp: tsSec,
            data: { conversation_id: 'shp-5', from_id: 'buyer-5', content: { text: 'hi' } },
          }),
          'utf8',
        ),
        tiktok: Buffer.from(
          JSON.stringify({
            type: 14,
            shop_id: 'tts-5',
            timestamp: tsSec,
            data: { conversation_id: 'tts-c-5', buyer_user_id: 'tts-b-5', text: 'hi' },
          }),
          'utf8',
        ),
      });

      const stale = makeBodies(staleSec);
      const fresh = makeBodies(freshSec);

      // Stale payload + body-only HMAC + attacker-injected fresh x-timestamp -> MUST reject 401 on ALL 4 platforms
      const replayAttacks: Array<{
        slug: string;
        rawBody: Buffer;
        headers: Record<string, string>;
        webhookUrl?: string;
      }> = [
        {
          slug: 'facebook-messenger',
          rawBody: stale.meta,
          headers: {
            'x-hub-signature-256': `sha256=${hmacParts(DEV_DEFAULT_OMNICHANNEL_META_APP_SECRET, [stale.meta])}`,
            'x-timestamp': String(nowSec),
          },
        },
        {
          slug: 'zalo-oa',
          rawBody: stale.zalo,
          headers: {
            'x-zevent-signature': `mac=${hmacParts(DEV_DEFAULT_OMNICHANNEL_ZALO_OA_SECRET, [stale.zalo])}`,
            'x-timestamp': String(nowSec),
          },
        },
        {
          slug: 'shopee',
          rawBody: stale.shopee,
          webhookUrl,
          headers: {
            'x-shopee-signature': hmacParts(DEV_DEFAULT_OMNICHANNEL_SHOPEE_PARTNER_KEY, [
              `${webhookUrl}|`,
              stale.shopee,
            ]),
            'x-timestamp': String(nowSec),
          },
        },
        {
          slug: 'tiktok-shop',
          rawBody: stale.tiktok,
          headers: {
            'x-tts-signature': hmacParts(DEV_DEFAULT_OMNICHANNEL_TIKTOK_APP_SECRET, [
              DEV_DEFAULT_OMNICHANNEL_TIKTOK_APP_KEY,
              stale.tiktok,
            ]),
            'x-timestamp': String(nowSec),
          },
        },
      ];

      for (const attack of replayAttacks) {
        expect(
          () =>
            signatureService.verifyPlatformWebhookSignature({
              platformSlug: attack.slug,
              rawBody: attack.rawBody,
              headers: attack.headers,
              webhookUrl: attack.webhookUrl,
              nowMs,
            }),
          `Expected replay attack on ${attack.slug} to throw 401`,
        ).toThrowError(expect.objectContaining({ status: HttpStatus.UNAUTHORIZED }));
      }

      // Valid fresh payloads pass across all 4 platforms
      expect(
        signatureService.verifyPlatformWebhookSignature({
          platformSlug: 'facebook-messenger',
          rawBody: fresh.meta,
          headers: {
            'x-hub-signature-256': `sha256=${hmacParts(DEV_DEFAULT_OMNICHANNEL_META_APP_SECRET, [fresh.meta])}`,
            'x-timestamp': String(nowSec),
          },
          nowMs,
        }),
      ).toBe(ExternalMarketplacePlatform.FACEBOOK_MESSENGER);

      expect(
        signatureService.verifyPlatformWebhookSignature({
          platformSlug: 'shopee',
          rawBody: fresh.shopee,
          webhookUrl,
          headers: {
            'x-shopee-signature': hmacParts(DEV_DEFAULT_OMNICHANNEL_SHOPEE_PARTNER_KEY, [
              `${webhookUrl}|`,
              fresh.shopee,
            ]),
            'x-timestamp': String(nowSec),
          },
          nowMs,
        }),
      ).toBe(ExternalMarketplacePlatform.SHOPEE_SHOP);

      expect(
        signatureService.verifyPlatformWebhookSignature({
          platformSlug: 'tiktok-shop',
          rawBody: fresh.tiktok,
          headers: {
            'x-tts-signature': hmacParts(DEV_DEFAULT_OMNICHANNEL_TIKTOK_APP_SECRET, [
              DEV_DEFAULT_OMNICHANNEL_TIKTOK_APP_KEY,
              fresh.tiktok,
            ]),
            'x-timestamp': String(nowSec),
          },
          nowMs,
        }),
      ).toBe(ExternalMarketplacePlatform.TIKTOK_SHOP);

      // Timestamp-bound HMAC signatures (Zalo, Shopee, TikTok) pass even when payload lacks embedded timestamp
      const noTsBody = Buffer.from(JSON.stringify({ ping: 'ok' }), 'utf8');
      expect(
        signatureService.verifyPlatformWebhookSignature({
          platformSlug: 'zalo-oa',
          rawBody: noTsBody,
          headers: {
            'x-zevent-signature': `mac=${hmacParts(DEV_DEFAULT_OMNICHANNEL_ZALO_OA_SECRET, [
              `${DEV_DEFAULT_OMNICHANNEL_ZALO_APP_ID}:${nowSec}:`,
              noTsBody,
            ])}`,
            'x-timestamp': String(nowSec),
          },
          nowMs,
        }),
      ).toBe(ExternalMarketplacePlatform.ZALO_OA);

      expect(
        signatureService.verifyPlatformWebhookSignature({
          platformSlug: 'shopee',
          rawBody: noTsBody,
          headers: {
            'x-shopee-signature': hmacParts(DEV_DEFAULT_OMNICHANNEL_SHOPEE_PARTNER_KEY, [
              `${nowSec}.`,
              noTsBody,
            ]),
            'x-timestamp': String(nowSec),
          },
          nowMs,
        }),
      ).toBe(ExternalMarketplacePlatform.SHOPEE_SHOP);

      expect(
        signatureService.verifyPlatformWebhookSignature({
          platformSlug: 'tiktok-shop',
          rawBody: noTsBody,
          headers: {
            'x-tts-signature': hmacParts(DEV_DEFAULT_OMNICHANNEL_TIKTOK_APP_SECRET, [
              `${nowSec}.`,
              noTsBody,
            ]),
            'x-timestamp': String(nowSec),
          },
          nowMs,
        }),
      ).toBe(ExternalMarketplacePlatform.TIKTOK_SHOP);
    });
  });
});
