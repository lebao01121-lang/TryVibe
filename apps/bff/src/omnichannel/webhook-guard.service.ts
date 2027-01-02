import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  OmnichannelPlatform,
  normalizeOmnichannelPlatform,
  type NormalizedInboundChannelEvent,
} from '@atelier/contracts';
import { createLogger, type Logger } from '@atelier/observability';
import { BffRedisService } from '../common/redis.service';
import { BFF_SERVICE_NAME } from '../config/env';

// ============================================================================
// Phase 0D (TryVibe v10.0): Omnichannel Webhook Guard
// 1. Per-Channel Token-Bucket Rate Limiter (Redis-backed atomic Lua + safe
//    in-memory fallback, configurable bursts per platform to prevent Meta/TikTok
//    Livestream spam throttling)
// 2. Livestream Comment Deduplicator keyed by `(platform, postId, externalSenderId)`
//    within a configurable window (default 60s) to suppress duplicate public
//    replies & Private Replies during comment bursts
// ============================================================================

export const WEBHOOK_TOKEN_BUCKET_KEY_PREFIX = 'atelier:omnichannel:webhook:tb';
export const LIVESTREAM_COMMENT_DEDUP_KEY_PREFIX =
  'atelier:omnichannel:webhook:comment_dedup';
export const DEFAULT_LIVESTREAM_COMMENT_DEDUP_WINDOW_SECONDS = 60;

const MAX_MEMORY_BUCKETS = 2_000;
const MAX_MEMORY_COMMENT_DEDUP_ENTRIES = 20_000;

const TOKEN_BUCKET_CONSUME_LUA = `
local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local refill_per_ms = tonumber(ARGV[2])
local now_ms = tonumber(ARGV[3])
local requested = tonumber(ARGV[4])
local ttl_sec = tonumber(ARGV[5])

local data = redis.call('HMGET', key, 'tokens', 'last_ms')
local tokens = tonumber(data[1])
local last_ms = tonumber(data[2])

if tokens == nil or last_ms == nil then
  tokens = capacity
  last_ms = now_ms
else
  local elapsed = math.max(0, now_ms - last_ms)
  tokens = math.min(capacity, tokens + elapsed * refill_per_ms)
  last_ms = now_ms
end

local allowed = 0
local retry_after_ms = 0
if tokens >= requested then
  tokens = tokens - requested
  allowed = 1
else
  local deficit = requested - tokens
  if refill_per_ms > 0 then
    retry_after_ms = math.ceil(deficit / refill_per_ms)
  else
    retry_after_ms = 1000
  end
end

redis.call('HSET', key, 'tokens', string.format('%.6f', tokens), 'last_ms', tostring(last_ms))
redis.call('EXPIRE', key, ttl_sec)

return { allowed, string.format('%.6f', tokens), retry_after_ms }
`;

export interface PlatformTokenBucketConfig {
  /** Maximum burst tokens available in the channel bucket. */
  capacity: number;
  /** Sustained refill rate in tokens per second. */
  refillPerSecond: number;
}

export const DEFAULT_PLATFORM_TOKEN_BUCKETS: Readonly<
  Record<OmnichannelPlatform, PlatformTokenBucketConfig>
> = {
  [OmnichannelPlatform.FACEBOOK_MESSENGER]: {
    capacity: 120,
    refillPerSecond: 20,
  },
  [OmnichannelPlatform.TIKTOK_SHOP]: {
    capacity: 100,
    refillPerSecond: 15,
  },
  [OmnichannelPlatform.SHOPEE_SHOP]: {
    capacity: 150,
    refillPerSecond: 25,
  },
  [OmnichannelPlatform.ZALO_OA]: {
    capacity: 80,
    refillPerSecond: 12,
  },
  [OmnichannelPlatform.WEB_STOREFRONT]: {
    capacity: 200,
    refillPerSecond: 40,
  },
};

export interface ConsumeChannelTokenInput {
  platform: OmnichannelPlatform | string;
  /** Optional channel/page/shop sub-scope for finer bucketing. */
  channelKey?: string | null;
  /** Token cost to consume (default 1). */
  tokens?: number;
  /** Override current epoch milliseconds (primarily for deterministic tests). */
  nowMs?: number;
  /** Optional per-call bucket override. */
  bucketOverride?: Partial<PlatformTokenBucketConfig>;
}

export interface TokenBucketCheckResult {
  allowed: boolean;
  platform: OmnichannelPlatform;
  bucketKey: string;
  remainingTokens: number;
  capacity: number;
  refillPerSecond: number;
  retryAfterMs: number;
  retryAfterSeconds: number;
  backend: 'redis' | 'memory';
}

export interface LivestreamCommentDedupInput {
  platform: OmnichannelPlatform | string;
  postId: string;
  externalSenderId: string;
  commentId?: string | null;
  windowSeconds?: number;
  nowMs?: number;
}

export interface LivestreamCommentDedupResult {
  allowed: boolean;
  duplicateSuppressed: boolean;
  dedupKey: string;
  platform: OmnichannelPlatform;
  postId: string;
  externalSenderId: string;
  windowSeconds: number;
  expiresAtMs: number;
  backend: 'redis' | 'memory';
}

export interface ExtractedLivestreamCommentContext {
  postId: string;
  commentId: string | null;
}

export interface WebhookGuardMetrics {
  totalChannelRequestsAllowed: number;
  totalChannelRequestsThrottled: number;
  totalLivestreamCommentsChecked: number;
  totalLivestreamCommentsSuppressed: number;
  defaultCommentDedupWindowSeconds: number;
  configuredBuckets: Record<OmnichannelPlatform, PlatformTokenBucketConfig>;
}

interface RawLuaRedisClient {
  eval(
    script: string,
    numKeys: number,
    ...args: (string | number)[]
  ): Promise<unknown>;
}

interface RedisClientHolder {
  client?: {
    raw?: RawLuaRedisClient;
    connect?: () => Promise<boolean>;
    isConnected?: () => boolean;
  };
  raw?: RawLuaRedisClient;
}

interface TokenBucketState {
  tokens: number;
  lastMs: number;
}

function isRawLuaClient(candidate: unknown): candidate is RawLuaRedisClient {
  return (
    Boolean(candidate) &&
    typeof candidate === 'object' &&
    typeof (candidate as Record<string, unknown>).eval === 'function'
  );
}

function parsePositiveNumber(raw: string | undefined): number | null {
  if (!raw || !raw.trim()) return null;
  const num = Number(raw.trim());
  return Number.isFinite(num) && num > 0 ? num : null;
}

function asNonEmptyId(raw: unknown): string | null {
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return raw.trim().slice(0, 200);
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return String(raw);
  }
  return null;
}

function sanitizeBucketConfig(
  base: PlatformTokenBucketConfig,
  override?: Partial<PlatformTokenBucketConfig>,
): PlatformTokenBucketConfig {
  const rawCapacity = override?.capacity ?? base.capacity;
  const rawRefill = override?.refillPerSecond ?? base.refillPerSecond;
  return {
    capacity: Math.max(1, Math.min(100_000, Math.floor(rawCapacity))),
    refillPerSecond: Math.max(0.01, Math.min(50_000, Number(rawRefill))),
  };
}

function computeBucketTtlSeconds(config: PlatformTokenBucketConfig): number {
  const fullRefillSeconds = Math.ceil(config.capacity / config.refillPerSecond);
  return Math.max(60, Math.min(3_600, fullRefillSeconds * 2));
}

@Injectable()
export class WebhookGuardService {
  private readonly logger: Logger = createLogger(BFF_SERVICE_NAME);
  private readonly platformBuckets = new Map<
    OmnichannelPlatform,
    PlatformTokenBucketConfig
  >();
  private readonly memoryBuckets = new Map<string, TokenBucketState>();
  private readonly memoryCommentDedup = new Map<string, number>();

  private defaultCommentDedupWindowSeconds: number;
  private totalChannelRequestsAllowed = 0;
  private totalChannelRequestsThrottled = 0;
  private totalLivestreamCommentsChecked = 0;
  private totalLivestreamCommentsSuppressed = 0;

  constructor(
    @Optional()
    @Inject(BffRedisService)
    private readonly redis?: BffRedisService,
  ) {
    const envWindowSec = parsePositiveNumber(
      process.env.OMNICHANNEL_COMMENT_DEDUP_WINDOW_SEC,
    );
    this.defaultCommentDedupWindowSeconds = Math.max(
      1,
      Math.floor(envWindowSec ?? DEFAULT_LIVESTREAM_COMMENT_DEDUP_WINDOW_SECONDS),
    );

    for (const [platformKey, defaults] of Object.entries(
      DEFAULT_PLATFORM_TOKEN_BUCKETS,
    ) as [OmnichannelPlatform, PlatformTokenBucketConfig][]) {
      const envCapacity = parsePositiveNumber(
        process.env[`OMNICHANNEL_WEBHOOK_BURST_${platformKey}`],
      );
      const envRefill = parsePositiveNumber(
        process.env[`OMNICHANNEL_WEBHOOK_RATE_${platformKey}`],
      );
      this.platformBuckets.set(
        platformKey,
        sanitizeBucketConfig(defaults, {
          ...(envCapacity !== null ? { capacity: envCapacity } : {}),
          ...(envRefill !== null ? { refillPerSecond: envRefill } : {}),
        }),
      );
    }
  }

  getPlatformBucketConfig(
    platformInput: OmnichannelPlatform | string,
  ): PlatformTokenBucketConfig {
    const platform = normalizeOmnichannelPlatform(
      platformInput,
      OmnichannelPlatform.WEB_STOREFRONT,
    );
    return (
      this.platformBuckets.get(platform) ??
      DEFAULT_PLATFORM_TOKEN_BUCKETS[platform] ??
      DEFAULT_PLATFORM_TOKEN_BUCKETS[OmnichannelPlatform.WEB_STOREFRONT]
    );
  }

  configurePlatformBucket(
    platformInput: OmnichannelPlatform | string,
    override: Partial<PlatformTokenBucketConfig>,
  ): PlatformTokenBucketConfig {
    const platform = normalizeOmnichannelPlatform(
      platformInput,
      OmnichannelPlatform.WEB_STOREFRONT,
    );
    const updated = sanitizeBucketConfig(
      this.getPlatformBucketConfig(platform),
      override,
    );
    this.platformBuckets.set(platform, updated);
    return updated;
  }

  setDefaultCommentDedupWindowSeconds(seconds: number): void {
    this.defaultCommentDedupWindowSeconds = Math.max(1, Math.floor(seconds));
  }

  /**
   * Consumes token(s) from the per-channel Token Bucket.
   * Uses an atomic Redis Lua script when connected, degrading gracefully to
   * KV-mock Redis or local in-memory Token Bucket when Redis is offline.
   */
  async consumeChannelToken(
    input: ConsumeChannelTokenInput,
  ): Promise<TokenBucketCheckResult> {
    const platform = normalizeOmnichannelPlatform(
      input.platform,
      OmnichannelPlatform.WEB_STOREFRONT,
    );
    const bucketCfg = sanitizeBucketConfig(
      this.getPlatformBucketConfig(platform),
      input.bucketOverride,
    );
    const requested = Math.max(1, Math.floor(input.tokens ?? 1));
    const nowMs = Number.isFinite(input.nowMs)
      ? Math.floor(input.nowMs!)
      : Date.now();
    const scopeSuffix =
      typeof input.channelKey === 'string' && input.channelKey.trim().length > 0
        ? `:${encodeURIComponent(input.channelKey.trim().slice(0, 128))}`
        : '';
    const bucketKey = `${WEBHOOK_TOKEN_BUCKET_KEY_PREFIX}:${platform}${scopeSuffix}`;
    const refillPerMs = bucketCfg.refillPerSecond / 1000;
    const ttlSeconds = computeBucketTtlSeconds(bucketCfg);

    const rawLua = await this.getConnectedRawLuaRedis();
    if (rawLua) {
      try {
        const res = await rawLua.eval(
          TOKEN_BUCKET_CONSUME_LUA,
          1,
          bucketKey,
          bucketCfg.capacity,
          refillPerMs,
          nowMs,
          requested,
          ttlSeconds,
        );
        if (Array.isArray(res) && res.length >= 3) {
          const allowed = Number(res[0]) === 1;
          const remainingTokens = Math.max(0, Number.parseFloat(String(res[1])) || 0);
          const retryAfterMs = Math.max(0, Math.ceil(Number(res[2]) || 0));
          return this.finalizeBucketResult({
            allowed,
            platform,
            bucketKey,
            remainingTokens,
            bucketCfg,
            retryAfterMs,
            backend: 'redis',
          });
        }
      } catch (err) {
        this.logger.warn(
          {
            platform,
            bucketKey,
            err: err instanceof Error ? err.message : String(err),
          },
          'Redis Lua token-bucket failed; falling back to in-memory limiter',
        );
      }
    } else if (this.canUseKvFallback()) {
      const kvOutcome = await this.consumeTokenInKvFallback(
        bucketKey,
        platform,
        bucketCfg,
        requested,
        nowMs,
        ttlSeconds,
      ).catch(() => null);
      if (kvOutcome) {
        return kvOutcome;
      }
    }

    return this.consumeTokenInMemory(
      bucketKey,
      platform,
      bucketCfg,
      requested,
      nowMs,
    );
  }

  /**
   * Detects whether a normalized inbound event represents a Livestream / Post
   * comment that should be deduplicated by `(platform, postId, externalSenderId)`.
   */
  extractLivestreamCommentContext(
    event: NormalizedInboundChannelEvent,
  ): ExtractedLivestreamCommentContext | null {
    const meta = event.rawMetadata ?? {};
    const postId =
      asNonEmptyId(meta.postId) ??
      asNonEmptyId(meta.post_id) ??
      asNonEmptyId(meta.liveVideoId) ??
      asNonEmptyId(meta.live_video_id) ??
      asNonEmptyId(meta.livestreamId) ??
      asNonEmptyId(meta.livestream_id) ??
      asNonEmptyId(meta.videoId) ??
      asNonEmptyId(meta.video_id) ??
      asNonEmptyId(meta.roomId) ??
      asNonEmptyId(meta.room_id);

    if (postId) {
      const commentId =
        asNonEmptyId(meta.commentId) ??
        asNonEmptyId(meta.comment_id) ??
        asNonEmptyId(meta.parentCommentId) ??
        null;
      return { postId, commentId };
    }

    const threadMatch = /^(?:live|post|comment):([^:\s]{1,200})/i.exec(
      event.externalThreadId.trim(),
    );
    if (threadMatch?.[1]) {
      return {
        postId: threadMatch[1],
        commentId: asNonEmptyId(meta.commentId) ?? asNonEmptyId(meta.comment_id),
      };
    }

    return null;
  }

  /**
   * Deduplicates repeated Livestream / Post comments keyed by
   * `(platform, postId, externalSenderId)` within `windowSeconds` (default 60s)
   * so rapid comment bursts do not trigger duplicate public replies or Private Replies.
   */
  async checkAndRecordLivestreamComment(
    input: LivestreamCommentDedupInput,
  ): Promise<LivestreamCommentDedupResult> {
    this.totalLivestreamCommentsChecked += 1;

    const platform = normalizeOmnichannelPlatform(
      input.platform,
      OmnichannelPlatform.WEB_STOREFRONT,
    );
    const postId = input.postId.trim();
    const externalSenderId = input.externalSenderId.trim();
    const windowSeconds = Math.max(
      1,
      Math.floor(input.windowSeconds ?? this.defaultCommentDedupWindowSeconds),
    );
    const nowMs = Number.isFinite(input.nowMs)
      ? Math.floor(input.nowMs!)
      : Date.now();
    const expiresAtMs = nowMs + windowSeconds * 1000;
    const dedupKey = `${LIVESTREAM_COMMENT_DEDUP_KEY_PREFIX}:${platform}:${encodeURIComponent(postId)}:${encodeURIComponent(externalSenderId)}`;

    const payload = JSON.stringify({
      platform,
      postId,
      externalSenderId,
      commentId: input.commentId ?? null,
      recordedAtMs: nowMs,
      expiresAtMs,
    });

    if (this.redis && typeof this.redis.setNxWithTtlSafe === 'function') {
      const claimed = await this.redis
        .setNxWithTtlSafe(dedupKey, payload, windowSeconds)
        .catch(() => null);

      if (claimed === true) {
        return {
          allowed: true,
          duplicateSuppressed: false,
          dedupKey,
          platform,
          postId,
          externalSenderId,
          windowSeconds,
          expiresAtMs,
          backend: 'redis',
        };
      }

      if (claimed === false) {
        // Guard against synthetic clock advances in tests using TTL-less Redis mocks
        const existingRaw = await this.redis.getSafe(dedupKey).catch(() => null);
        if (existingRaw) {
          try {
            const parsed = JSON.parse(existingRaw) as { expiresAtMs?: unknown };
            if (
              typeof parsed.expiresAtMs === 'number' &&
              parsed.expiresAtMs <= nowMs
            ) {
              await this.redis
                .setSafe(dedupKey, payload, windowSeconds)
                .catch(() => false);
              return {
                allowed: true,
                duplicateSuppressed: false,
                dedupKey,
                platform,
                postId,
                externalSenderId,
                windowSeconds,
                expiresAtMs,
                backend: 'redis',
              };
            }
          } catch {
            // Treat unparseable active key as duplicate within window
          }
        }

        this.totalLivestreamCommentsSuppressed += 1;
        return {
          allowed: false,
          duplicateSuppressed: true,
          dedupKey,
          platform,
          postId,
          externalSenderId,
          windowSeconds,
          expiresAtMs,
          backend: 'redis',
        };
      }
    }

    // In-memory fallback when Redis is offline/unavailable
    const existingExpiry = this.memoryCommentDedup.get(dedupKey);
    if (existingExpiry !== undefined && existingExpiry > nowMs) {
      this.totalLivestreamCommentsSuppressed += 1;
      return {
        allowed: false,
        duplicateSuppressed: true,
        dedupKey,
        platform,
        postId,
        externalSenderId,
        windowSeconds,
        expiresAtMs: existingExpiry,
        backend: 'memory',
      };
    }

    this.memoryCommentDedup.set(dedupKey, expiresAtMs);
    this.pruneMemoryCommentDedup(nowMs);

    return {
      allowed: true,
      duplicateSuppressed: false,
      dedupKey,
      platform,
      postId,
      externalSenderId,
      windowSeconds,
      expiresAtMs,
      backend: 'memory',
    };
  }

  getMetrics(): WebhookGuardMetrics {
    const configuredBuckets = {} as Record<
      OmnichannelPlatform,
      PlatformTokenBucketConfig
    >;
    for (const [platform, cfg] of this.platformBuckets.entries()) {
      configuredBuckets[platform] = { ...cfg };
    }
    return {
      totalChannelRequestsAllowed: this.totalChannelRequestsAllowed,
      totalChannelRequestsThrottled: this.totalChannelRequestsThrottled,
      totalLivestreamCommentsChecked: this.totalLivestreamCommentsChecked,
      totalLivestreamCommentsSuppressed: this.totalLivestreamCommentsSuppressed,
      defaultCommentDedupWindowSeconds: this.defaultCommentDedupWindowSeconds,
      configuredBuckets,
    };
  }

  /** Resets in-memory limiter buckets, comment dedup cache & counters for tests. */
  resetForTesting(): void {
    this.memoryBuckets.clear();
    this.memoryCommentDedup.clear();
    this.totalChannelRequestsAllowed = 0;
    this.totalChannelRequestsThrottled = 0;
    this.totalLivestreamCommentsChecked = 0;
    this.totalLivestreamCommentsSuppressed = 0;
  }

  private finalizeBucketResult(params: {
    allowed: boolean;
    platform: OmnichannelPlatform;
    bucketKey: string;
    remainingTokens: number;
    bucketCfg: PlatformTokenBucketConfig;
    retryAfterMs: number;
    backend: 'redis' | 'memory';
  }): TokenBucketCheckResult {
    if (params.allowed) {
      this.totalChannelRequestsAllowed += 1;
    } else {
      this.totalChannelRequestsThrottled += 1;
    }
    return {
      allowed: params.allowed,
      platform: params.platform,
      bucketKey: params.bucketKey,
      remainingTokens: Number(params.remainingTokens.toFixed(4)),
      capacity: params.bucketCfg.capacity,
      refillPerSecond: params.bucketCfg.refillPerSecond,
      retryAfterMs: params.retryAfterMs,
      retryAfterSeconds: params.allowed
        ? 0
        : Math.max(1, Math.ceil(params.retryAfterMs / 1000)),
      backend: params.backend,
    };
  }

  private computeTokenTransition(
    current: TokenBucketState | null,
    bucketCfg: PlatformTokenBucketConfig,
    requested: number,
    nowMs: number,
  ): {
    nextState: TokenBucketState;
    allowed: boolean;
    retryAfterMs: number;
  } {
    const refillPerMs = bucketCfg.refillPerSecond / 1000;
    let tokens: number;
    if (!current) {
      tokens = bucketCfg.capacity;
    } else {
      const elapsedMs = Math.max(0, nowMs - current.lastMs);
      tokens = Math.min(bucketCfg.capacity, current.tokens + elapsedMs * refillPerMs);
    }

    let allowed = false;
    let retryAfterMs = 0;
    if (tokens >= requested) {
      tokens -= requested;
      allowed = true;
    } else {
      const deficit = requested - tokens;
      retryAfterMs =
        refillPerMs > 0 ? Math.ceil(deficit / refillPerMs) : 1_000;
    }

    return {
      nextState: { tokens, lastMs: nowMs },
      allowed,
      retryAfterMs,
    };
  }

  private consumeTokenInMemory(
    bucketKey: string,
    platform: OmnichannelPlatform,
    bucketCfg: PlatformTokenBucketConfig,
    requested: number,
    nowMs: number,
  ): TokenBucketCheckResult {
    const existing = this.memoryBuckets.get(bucketKey) ?? null;
    const { nextState, allowed, retryAfterMs } = this.computeTokenTransition(
      existing,
      bucketCfg,
      requested,
      nowMs,
    );
    this.memoryBuckets.set(bucketKey, nextState);

    if (this.memoryBuckets.size > MAX_MEMORY_BUCKETS) {
      const oldestKey = this.memoryBuckets.keys().next().value;
      if (oldestKey) {
        this.memoryBuckets.delete(oldestKey);
      }
    }

    return this.finalizeBucketResult({
      allowed,
      platform,
      bucketKey,
      remainingTokens: nextState.tokens,
      bucketCfg,
      retryAfterMs,
      backend: 'memory',
    });
  }

  private async consumeTokenInKvFallback(
    bucketKey: string,
    platform: OmnichannelPlatform,
    bucketCfg: PlatformTokenBucketConfig,
    requested: number,
    nowMs: number,
    ttlSeconds: number,
  ): Promise<TokenBucketCheckResult | null> {
    if (!this.redis) return null;
    const rawState = await this.redis.getSafe(bucketKey);
    let existing: TokenBucketState | null = null;
    if (rawState) {
      try {
        const parsed = JSON.parse(rawState) as Partial<TokenBucketState>;
        if (
          typeof parsed.tokens === 'number' &&
          Number.isFinite(parsed.tokens) &&
          typeof parsed.lastMs === 'number' &&
          Number.isFinite(parsed.lastMs)
        ) {
          existing = { tokens: parsed.tokens, lastMs: parsed.lastMs };
        }
      } catch {
        existing = null;
      }
    }

    const { nextState, allowed, retryAfterMs } = this.computeTokenTransition(
      existing,
      bucketCfg,
      requested,
      nowMs,
    );
    const saved = await this.redis.setSafe(
      bucketKey,
      JSON.stringify(nextState),
      ttlSeconds,
    );
    if (!saved) {
      return null;
    }

    return this.finalizeBucketResult({
      allowed,
      platform,
      bucketKey,
      remainingTokens: nextState.tokens,
      bucketCfg,
      retryAfterMs,
      backend: 'redis',
    });
  }

  private hasRawLuaShape(): boolean {
    if (!this.redis) {
      return false;
    }
    const holder = this.redis as unknown as RedisClientHolder;
    return isRawLuaClient(holder.client?.raw) || isRawLuaClient(holder.raw);
  }

  private async getConnectedRawLuaRedis(): Promise<RawLuaRedisClient | null> {
    if (!this.redis) {
      return null;
    }
    const holder = this.redis as unknown as RedisClientHolder;

    if (holder.client && isRawLuaClient(holder.client.raw)) {
      try {
        if (typeof holder.client.connect === 'function') {
          const ok = await holder.client.connect();
          if (!ok) {
            return null;
          }
        }
        if (
          typeof holder.client.isConnected === 'function' &&
          !holder.client.isConnected()
        ) {
          return null;
        }
        return holder.client.raw;
      } catch {
        return null;
      }
    }

    if (isRawLuaClient(holder.raw)) {
      if (
        typeof this.redis.isConnected === 'function' &&
        !this.redis.isConnected()
      ) {
        return null;
      }
      return holder.raw;
    }

    return null;
  }

  private canUseKvFallback(): boolean {
    if (!this.redis || this.hasRawLuaShape()) {
      return false;
    }
    return (
      typeof this.redis.getSafe === 'function' &&
      typeof this.redis.setSafe === 'function' &&
      (typeof this.redis.isConnected !== 'function' || this.redis.isConnected())
    );
  }

  private pruneMemoryCommentDedup(nowMs: number): void {
    if (this.memoryCommentDedup.size <= MAX_MEMORY_COMMENT_DEDUP_ENTRIES) {
      return;
    }
    for (const [k, exp] of this.memoryCommentDedup.entries()) {
      if (exp <= nowMs) {
        this.memoryCommentDedup.delete(k);
      }
    }
    while (this.memoryCommentDedup.size > MAX_MEMORY_COMMENT_DEDUP_ENTRIES) {
      const oldestKey = this.memoryCommentDedup.keys().next().value;
      if (!oldestKey) {
        break;
      }
      this.memoryCommentDedup.delete(oldestKey);
    }
  }
}
