import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  OutboundChannelDeliveryJobSchema,
  type OutboundChannelDeliveryJob,
} from '@atelier/contracts';
import { createLogger, type Logger } from '@atelier/observability';
import { BffRedisService } from '../common/redis.service';
import { BFF_SERVICE_NAME } from '../config/env';

// ============================================================================
// Phase 0D (TryVibe v10.0): Persistent Redis Outbound Delivery Store
// - Hash:       `atelier:omnichannel:outbound:jobs` (field = jobId, value = JSON)
// - Sorted Set: `atelier:omnichannel:outbound:retry_zset` (score = nextAttemptAtMs)
// - Bounded TTL: 7 days (604,800s) so outbound jobs survive BFF restarts
// - Safe graceful degradation to KV-only test mocks & bounded in-memory fallback
// ============================================================================

export const OUTBOUND_JOBS_HASH_KEY = 'atelier:omnichannel:outbound:jobs';
export const OUTBOUND_RETRY_ZSET_KEY = 'atelier:omnichannel:outbound:retry_zset';
export const OUTBOUND_STORE_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
export const MAX_IN_MEMORY_FALLBACK_JOBS = 1_000;

const POP_DUE_RETRIES_LUA = `
local due = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, tonumber(ARGV[2]))
if #due > 0 then
  redis.call('ZREM', KEYS[1], unpack(due))
end
return due
`;

export interface RawOutboundRedisClient {
  hset(key: string, field: string, value: string): Promise<number>;
  hget(key: string, field: string): Promise<string | null>;
  hgetall(key: string): Promise<Record<string, string>>;
  hdel?(key: string, ...fields: string[]): Promise<number>;
  zadd(key: string, score: number | string, member: string): Promise<number | string>;
  zrangebyscore(
    key: string,
    min: number | string,
    max: number | string,
    ...args: (string | number)[]
  ): Promise<string[]>;
  zrem(key: string, ...members: string[]): Promise<number>;
  zcard?(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<number>;
  eval?(
    script: string,
    numKeys: number,
    ...args: (string | number)[]
  ): Promise<unknown>;
}

interface RedisClientHolder {
  client?: {
    raw?: RawOutboundRedisClient;
    connect?: () => Promise<boolean>;
    isConnected?: () => boolean;
  };
  raw?: RawOutboundRedisClient;
}

interface StoredMemoryJobEntry {
  job: OutboundChannelDeliveryJob;
  expiresAtMs: number;
}

export interface OutboundDeliveryStoreStats {
  jobsHashKey: string;
  retryZsetKey: string;
  ttlSeconds: number;
  fallbackJobCount: number;
  fallbackRetryCount: number;
  redisConnected: boolean;
}

function isRawHashZsetClient(candidate: unknown): candidate is RawOutboundRedisClient {
  if (!candidate || typeof candidate !== 'object') {
    return false;
  }
  const rec = candidate as Record<string, unknown>;
  return (
    typeof rec.hset === 'function' &&
    typeof rec.hget === 'function' &&
    typeof rec.hgetall === 'function' &&
    typeof rec.zadd === 'function' &&
    typeof rec.zrangebyscore === 'function' &&
    typeof rec.zrem === 'function' &&
    typeof rec.expire === 'function'
  );
}

function parseJobRecord(raw: string): OutboundChannelDeliveryJob | null {
  try {
    const parsedJson = JSON.parse(raw) as unknown;
    const validated = OutboundChannelDeliveryJobSchema.safeParse(parsedJson);
    return validated.success ? validated.data : null;
  } catch {
    return null;
  }
}

function sortJobsNewestFirst(
  jobs: OutboundChannelDeliveryJob[],
): OutboundChannelDeliveryJob[] {
  return [...jobs].sort((a, b) => {
    const aUpdated = Date.parse(a.updatedAt ?? a.createdAt) || 0;
    const bUpdated = Date.parse(b.updatedAt ?? b.createdAt) || 0;
    if (bUpdated !== aUpdated) {
      return bUpdated - aUpdated;
    }
    const aCreated = Date.parse(a.createdAt) || 0;
    const bCreated = Date.parse(b.createdAt) || 0;
    return bCreated - aCreated;
  });
}

@Injectable()
export class OutboundDeliveryStoreService {
  private readonly logger: Logger = createLogger(BFF_SERVICE_NAME);
  private readonly memoryJobs = new Map<string, StoredMemoryJobEntry>();
  private readonly memoryRetrySchedule = new Map<string, number>();

  private jobsHashKey = OUTBOUND_JOBS_HASH_KEY;
  private retryZsetKey = OUTBOUND_RETRY_ZSET_KEY;
  private readonly ttlSeconds = OUTBOUND_STORE_TTL_SECONDS;

  constructor(
    @Optional()
    @Inject(BffRedisService)
    private readonly redis?: BffRedisService,
  ) {}

  /**
   * Persists or updates an outbound delivery job in Redis Hash
   * (`atelier:omnichannel:outbound:jobs`) with a 7-day TTL, degrading safely to
   * bounded in-memory storage when Redis is unavailable.
   */
  async saveJob(job: OutboundChannelDeliveryJob): Promise<void> {
    const validated = OutboundChannelDeliveryJobSchema.parse(job);
    const serialized = JSON.stringify(validated);

    this.writeMemoryJob(validated);

    const raw = await this.getConnectedRawRedis();
    if (raw) {
      try {
        await raw.hset(this.jobsHashKey, validated.jobId, serialized);
        await raw.expire(this.jobsHashKey, this.ttlSeconds);
        return;
      } catch (err) {
        this.logger.warn(
          {
            jobId: validated.jobId,
            err: err instanceof Error ? err.message : String(err),
          },
          'Redis HSET failed saving outbound delivery job; retained in memory fallback',
        );
        return;
      }
    }

    if (this.canUseKvFallback()) {
      await this.saveJobToKvFallback(validated).catch(() => undefined);
    }
  }

  /**
   * Schedules (or updates) a retry attempt for `jobId` in Redis Sorted Set
   * (`atelier:omnichannel:outbound:retry_zset`, score = `nextAttemptAtMs`) with 7-day TTL.
   */
  async scheduleRetry(jobId: string, nextAttemptAtMs: number): Promise<void> {
    const cleanJobId = jobId.trim();
    if (!cleanJobId) {
      return;
    }
    const safeScore = Number.isFinite(nextAttemptAtMs)
      ? Math.max(0, Math.floor(nextAttemptAtMs))
      : Date.now();

    this.memoryRetrySchedule.set(cleanJobId, safeScore);
    this.pruneMemoryFallback();

    const raw = await this.getConnectedRawRedis();
    if (raw) {
      try {
        await raw.zadd(this.retryZsetKey, safeScore, cleanJobId);
        await raw.expire(this.retryZsetKey, this.ttlSeconds);
        return;
      } catch (err) {
        this.logger.warn(
          {
            jobId: cleanJobId,
            err: err instanceof Error ? err.message : String(err),
          },
          'Redis ZADD failed scheduling outbound retry; retained in memory fallback',
        );
        return;
      }
    }

    if (this.canUseKvFallback()) {
      await this.scheduleRetryInKvFallback(cleanJobId, safeScore).catch(
        () => undefined,
      );
    }
  }

  /**
   * Atomically pops up to `limit` due retry job IDs whose scheduled score is
   * `<= nowMs` from `atelier:omnichannel:outbound:retry_zset`.
   */
  async popDueRetries(nowMs: number = Date.now(), limit = 25): Promise<string[]> {
    const safeNow = Number.isFinite(nowMs) ? Math.floor(nowMs) : Date.now();
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));

    const raw = await this.getConnectedRawRedis();
    if (raw) {
      try {
        let dueIds: string[] | null = null;

        if (typeof raw.eval === 'function') {
          try {
            const evalRes = await raw.eval(
              POP_DUE_RETRIES_LUA,
              1,
              this.retryZsetKey,
              safeNow,
              safeLimit,
            );
            if (Array.isArray(evalRes)) {
              dueIds = evalRes.map((item) => String(item));
            }
          } catch {
            dueIds = null;
          }
        }

        if (dueIds === null) {
          if (this.redis && typeof this.redis.isConnected === 'function' && !this.redis.isConnected()) {
            return this.popDueRetriesFromMemory(safeNow, safeLimit);
          }
          const candidates = await raw.zrangebyscore(
            this.retryZsetKey,
            '-inf',
            safeNow,
            'LIMIT',
            0,
            safeLimit,
          );
          if (candidates.length > 0) {
            await raw.zrem(this.retryZsetKey, ...candidates);
          }
          dueIds = candidates;
        }

        for (const id of dueIds) {
          this.memoryRetrySchedule.delete(id);
        }
        return dueIds;
      } catch (err) {
        this.logger.warn(
          {
            err: err instanceof Error ? err.message : String(err),
          },
          'Redis ZRANGEBYSCORE/ZREM failed popping due outbound retries; checking memory fallback',
        );
      }
    } else if (this.canUseKvFallback()) {
      const kvPopped = await this.popDueRetriesFromKvFallback(
        safeNow,
        safeLimit,
      ).catch(() => null);
      if (kvPopped !== null) {
        for (const id of kvPopped) {
          this.memoryRetrySchedule.delete(id);
        }
        return kvPopped;
      }
    }

    return this.popDueRetriesFromMemory(safeNow, safeLimit);
  }

  /**
   * Loads a persisted outbound delivery job by `jobId`.
   */
  async getJob(jobId: string): Promise<OutboundChannelDeliveryJob | null> {
    const cleanJobId = jobId.trim();
    if (!cleanJobId) {
      return null;
    }

    const raw = await this.getConnectedRawRedis();
    if (raw) {
      try {
        const serialized = await raw.hget(this.jobsHashKey, cleanJobId);
        if (serialized) {
          const parsed = parseJobRecord(serialized);
          if (parsed) {
            this.writeMemoryJob(parsed);
            return parsed;
          }
        }
        return null;
      } catch (err) {
        this.logger.warn(
          {
            jobId: cleanJobId,
            err: err instanceof Error ? err.message : String(err),
          },
          'Redis HGET failed reading outbound job; checking memory fallback',
        );
      }
    } else if (this.canUseKvFallback()) {
      const kvJob = await this.getJobFromKvFallback(cleanJobId).catch(() => undefined);
      if (kvJob !== undefined) {
        if (kvJob) {
          this.writeMemoryJob(kvJob);
        }
        return kvJob;
      }
    }

    return this.readMemoryJob(cleanJobId);
  }

  /**
   * Lists the most recent persisted outbound delivery jobs (newest first).
   */
  async listRecentJobs(limit = 50): Promise<OutboundChannelDeliveryJob[]> {
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));

    const raw = await this.getConnectedRawRedis();
    if (raw) {
      try {
        const allEntries = await raw.hgetall(this.jobsHashKey);
        const jobs: OutboundChannelDeliveryJob[] = [];
        for (const serialized of Object.values(allEntries ?? {})) {
          const parsed = parseJobRecord(serialized);
          if (parsed) {
            jobs.push(parsed);
          }
        }
        return sortJobsNewestFirst(jobs).slice(0, safeLimit);
      } catch (err) {
        this.logger.warn(
          {
            err: err instanceof Error ? err.message : String(err),
          },
          'Redis HGETALL failed listing outbound jobs; falling back to memory',
        );
      }
    } else if (this.canUseKvFallback()) {
      const kvJobs = await this.listRecentJobsFromKvFallback(safeLimit).catch(
        () => null,
      );
      if (kvJobs !== null) {
        return kvJobs;
      }
    }

    this.pruneMemoryFallback();
    const memoryList = Array.from(this.memoryJobs.values()).map((entry) => entry.job);
    return sortJobsNewestFirst(memoryList).slice(0, safeLimit);
  }

  /**
   * Removes `jobId` from the scheduled retry Sorted Set (e.g. after successful
   * delivery or permanent failure).
   */
  async removeRetry(jobId: string): Promise<void> {
    const cleanJobId = jobId.trim();
    if (!cleanJobId) {
      return;
    }

    this.memoryRetrySchedule.delete(cleanJobId);

    const raw = await this.getConnectedRawRedis();
    if (raw) {
      try {
        await raw.zrem(this.retryZsetKey, cleanJobId);
        return;
      } catch (err) {
        this.logger.warn(
          {
            jobId: cleanJobId,
            err: err instanceof Error ? err.message : String(err),
          },
          'Redis ZREM failed removing outbound retry entry',
        );
        return;
      }
    }

    if (this.canUseKvFallback()) {
      await this.removeRetryFromKvFallback(cleanJobId).catch(() => undefined);
    }
  }

  getStoreStats(): OutboundDeliveryStoreStats {
    return {
      jobsHashKey: this.jobsHashKey,
      retryZsetKey: this.retryZsetKey,
      ttlSeconds: this.ttlSeconds,
      fallbackJobCount: this.memoryJobs.size,
      fallbackRetryCount: this.memoryRetrySchedule.size,
      redisConnected: this.redis?.isConnected() ?? false,
    };
  }

  /** Allows unit/integration tests to isolate Redis keys cleanly. */
  setKeyNamesForTesting(jobsHashKey: string, retryZsetKey: string): void {
    this.jobsHashKey = jobsHashKey;
    this.retryZsetKey = retryZsetKey;
  }

  /** Clears local in-memory fallback maps (used by tests simulating restart). */
  clearMemoryFallbackForTesting(): void {
    this.memoryJobs.clear();
    this.memoryRetrySchedule.clear();
  }

  private hasRawClientShape(): boolean {
    if (!this.redis) {
      return false;
    }
    const holder = this.redis as unknown as RedisClientHolder;
    return (
      isRawHashZsetClient(holder.client?.raw) || isRawHashZsetClient(holder.raw)
    );
  }

  private async getConnectedRawRedis(): Promise<RawOutboundRedisClient | null> {
    if (!this.redis) {
      return null;
    }
    const holder = this.redis as unknown as RedisClientHolder;

    if (holder.client && isRawHashZsetClient(holder.client.raw)) {
      try {
        if (typeof holder.client.connect === 'function') {
          const connected = await holder.client.connect();
          if (!connected) {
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

    if (isRawHashZsetClient(holder.raw)) {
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

  /**
   * True only when `BffRedisService` is a connected KV-only mock (without a raw
   * ioredis Hash/ZSET client), so real Redis keys are never mixed between types.
   */
  private canUseKvFallback(): boolean {
    if (!this.redis || this.hasRawClientShape()) {
      return false;
    }
    return (
      typeof this.redis.getSafe === 'function' &&
      typeof this.redis.setSafe === 'function' &&
      (typeof this.redis.isConnected !== 'function' || this.redis.isConnected())
    );
  }

  private async readKvMap<T>(key: string): Promise<Record<string, T> | null> {
    if (!this.redis) return null;
    const raw = await this.redis.getSafe(key);
    if (!raw) {
      return {};
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, T>;
      }
      return {};
    } catch {
      return {};
    }
  }

  private async saveJobToKvFallback(job: OutboundChannelDeliveryJob): Promise<void> {
    if (!this.redis) return;
    const existing = (await this.readKvMap<OutboundChannelDeliveryJob>(this.jobsHashKey)) ?? {};
    existing[job.jobId] = job;
    const ok = await this.redis.setSafe(
      this.jobsHashKey,
      JSON.stringify(existing),
      this.ttlSeconds,
    );
    if (!ok) {
      return;
    }
  }

  private async getJobFromKvFallback(
    jobId: string,
  ): Promise<OutboundChannelDeliveryJob | null | undefined> {
    if (!this.redis) return undefined;
    const existing = await this.readKvMap<OutboundChannelDeliveryJob>(this.jobsHashKey);
    if (!existing) return undefined;
    const rawJob = existing[jobId];
    if (!rawJob) return null;
    const validated = OutboundChannelDeliveryJobSchema.safeParse(rawJob);
    return validated.success ? validated.data : null;
  }

  private async listRecentJobsFromKvFallback(
    limit: number,
  ): Promise<OutboundChannelDeliveryJob[] | null> {
    if (!this.redis) return null;
    const existing = await this.readKvMap<OutboundChannelDeliveryJob>(this.jobsHashKey);
    if (!existing) return null;
    const jobs: OutboundChannelDeliveryJob[] = [];
    for (const rawJob of Object.values(existing)) {
      const validated = OutboundChannelDeliveryJobSchema.safeParse(rawJob);
      if (validated.success) {
        jobs.push(validated.data);
      }
    }
    return sortJobsNewestFirst(jobs).slice(0, limit);
  }

  private async scheduleRetryInKvFallback(
    jobId: string,
    nextAttemptAtMs: number,
  ): Promise<void> {
    if (!this.redis) return;
    const existing = (await this.readKvMap<number>(this.retryZsetKey)) ?? {};
    existing[jobId] = nextAttemptAtMs;
    await this.redis.setSafe(
      this.retryZsetKey,
      JSON.stringify(existing),
      this.ttlSeconds,
    );
  }

  private async popDueRetriesFromKvFallback(
    nowMs: number,
    limit: number,
  ): Promise<string[] | null> {
    if (!this.redis) return null;
    const existing = await this.readKvMap<number>(this.retryZsetKey);
    if (!existing) return null;
    const dueEntries = Object.entries(existing)
      .filter(([, score]) => typeof score === 'number' && score <= nowMs)
      .sort((a, b) => a[1] - b[1])
      .slice(0, limit);
    if (dueEntries.length === 0) {
      return [];
    }
    const poppedIds = dueEntries.map(([id]) => id);
    for (const id of poppedIds) {
      delete existing[id];
    }
    await this.redis.setSafe(
      this.retryZsetKey,
      JSON.stringify(existing),
      this.ttlSeconds,
    );
    return poppedIds;
  }

  private async removeRetryFromKvFallback(jobId: string): Promise<void> {
    if (!this.redis) return;
    const existing = await this.readKvMap<number>(this.retryZsetKey);
    if (!existing || !(jobId in existing)) return;
    delete existing[jobId];
    await this.redis.setSafe(
      this.retryZsetKey,
      JSON.stringify(existing),
      this.ttlSeconds,
    );
  }

  private writeMemoryJob(job: OutboundChannelDeliveryJob): void {
    const expiresAtMs = Date.now() + this.ttlSeconds * 1000;
    if (this.memoryJobs.has(job.jobId)) {
      this.memoryJobs.delete(job.jobId);
    }
    this.memoryJobs.set(job.jobId, { job, expiresAtMs });
    this.pruneMemoryFallback();
  }

  private readMemoryJob(jobId: string): OutboundChannelDeliveryJob | null {
    const entry = this.memoryJobs.get(jobId);
    if (!entry) {
      return null;
    }
    if (entry.expiresAtMs <= Date.now()) {
      this.memoryJobs.delete(jobId);
      return null;
    }
    return entry.job;
  }

  private popDueRetriesFromMemory(nowMs: number, limit: number): string[] {
    const dueEntries = Array.from(this.memoryRetrySchedule.entries())
      .filter(([, score]) => score <= nowMs)
      .sort((a, b) => a[1] - b[1])
      .slice(0, limit);

    const poppedIds: string[] = [];
    for (const [id] of dueEntries) {
      this.memoryRetrySchedule.delete(id);
      poppedIds.push(id);
    }
    return poppedIds;
  }

  private pruneMemoryFallback(): void {
    const nowMs = Date.now();
    for (const [jobId, entry] of this.memoryJobs.entries()) {
      if (entry.expiresAtMs <= nowMs) {
        this.memoryJobs.delete(jobId);
        this.memoryRetrySchedule.delete(jobId);
      }
    }
    while (this.memoryJobs.size > MAX_IN_MEMORY_FALLBACK_JOBS) {
      const oldestKey = this.memoryJobs.keys().next().value;
      if (!oldestKey) {
        break;
      }
      this.memoryJobs.delete(oldestKey);
    }
    while (this.memoryRetrySchedule.size > MAX_IN_MEMORY_FALLBACK_JOBS) {
      const oldestKey = this.memoryRetrySchedule.keys().next().value;
      if (!oldestKey) {
        break;
      }
      this.memoryRetrySchedule.delete(oldestKey);
    }
  }
}
