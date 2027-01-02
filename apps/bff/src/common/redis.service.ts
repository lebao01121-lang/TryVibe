import { Inject, Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { createRedisClient, type AtelierRedisClient } from '@atelier/db-client';
import { createLogger, type Logger } from '@atelier/observability';
import { BFF_CONFIG_TOKEN, BFF_SERVICE_NAME, type BffConfig } from '../config/env';

@Injectable()
export class BffRedisService implements OnModuleInit, OnModuleDestroy {
  private readonly logger: Logger = createLogger(BFF_SERVICE_NAME);
  private readonly client: AtelierRedisClient;

  constructor(@Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig) {
    this.client = createRedisClient({
      url: this.config.redisUrl,
      connectTimeoutMs: 1500,
      maxRetriesPerRequest: 1,
    });
  }

  async onModuleInit(): Promise<void> {
    const ok = await this.client.connect();
    if (ok) {
      this.logger.info({ redisUrl: this.sanitizeUrl(this.config.redisUrl) }, 'BFF Redis connected');
    } else {
      this.logger.warn(
        { redisUrl: this.sanitizeUrl(this.config.redisUrl) },
        'BFF Redis unavailable on boot — cache-aside will degrade gracefully until reachable',
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.client.quit();
  }

  async ping(): Promise<boolean> {
    try {
      return await this.client.ping();
    } catch {
      return false;
    }
  }

  isConnected(): boolean {
    return this.client.isConnected();
  }

  async pushReplayEventSafe(
    key: string,
    serializedEvent: string,
    maxItems: number,
    ttlMs: number,
  ): Promise<boolean> {
    try {
      const ok = await this.client.connect();
      if (!ok) {
        return false;
      }
      const results = await this.client.raw
        .pipeline()
        .rpush(key, serializedEvent)
        .ltrim(key, -Math.max(1, maxItems), -1)
        .pexpire(key, Math.max(1000, ttlMs))
        .exec();
      if (!results) {
        return false;
      }
      const failed = results.find(([err]) => err !== null);
      if (failed) {
        this.logger.warn(
          { key, err: failed[0] },
          'Redis replay pipeline returned error; degrading to memory fallback',
        );
        return false;
      }
      return true;
    } catch (error) {
      this.logger.warn(
        { key, err: error instanceof Error ? error.message : String(error) },
        'Redis replay write failed; degrading to memory fallback',
      );
      return false;
    }
  }

  async getReplayEventsSafe(key: string): Promise<string[] | null> {
    try {
      const ok = await this.client.connect();
      if (!ok) {
        return null;
      }
      return await this.client.raw.lrange(key, 0, -1);
    } catch (error) {
      this.logger.warn(
        { key, err: error instanceof Error ? error.message : String(error) },
        'Redis replay read failed; degrading to memory fallback',
      );
      return null;
    }
  }

  async getSafe(key: string): Promise<string | null> {
    try {
      return await this.client.get(key);
    } catch (error) {
      this.logger.warn({ key, err: error }, 'Redis GET failed; degrading gracefully');
      return null;
    }
  }

  async getStrict(key: string): Promise<string | null> {
    const ok = await this.client.connect();
    if (!ok || !this.client.isConnected()) {
      throw new Error('Redis connection unavailable');
    }
    return this.client.get(key);
  }

  async setSafe(key: string, value: string, ttlSeconds?: number): Promise<boolean> {
    try {
      await this.client.set(key, value, ttlSeconds);
      return true;
    } catch (error) {
      this.logger.warn({ key, err: error }, 'Redis SET failed; degrading gracefully');
      return false;
    }
  }

  async delSafe(...keys: string[]): Promise<number> {
    if (keys.length === 0) {
      return 0;
    }
    try {
      return await this.client.del(...keys);
    } catch (error) {
      this.logger.warn({ keys, err: error }, 'Redis DEL failed');
      return 0;
    }
  }

  async delByPatternSafe(pattern: string): Promise<number> {
    try {
      const deleted = await this.client.delByPattern(pattern);
      this.logger.info({ pattern, deleted }, 'Invalidated Redis cache keys by pattern');
      return deleted;
    } catch (error) {
      this.logger.warn({ pattern, err: error }, 'Redis pattern invalidation failed');
      return 0;
    }
  }

  async incrWithTtlSafe(
    key: string,
    ttlSeconds: number,
  ): Promise<{ count: number; ttlSeconds: number } | null> {
    try {
      const count = await this.client.incr(key, ttlSeconds);
      const ttl = await this.client.ttl(key);
      return {
        count,
        ttlSeconds: ttl > 0 ? ttl : ttlSeconds,
      };
    } catch {
      return null;
    }
  }

  /**
   * Atomically increments `key` by `delta` and ensures an expiration TTL is set
   * on creation or whenever the existing key lacks a TTL (`TTL < 0`).
   * Returns `null` when Redis is offline so callers can fall back to in-memory state.
   */
  async incrByWithTtlSafe(
    key: string,
    delta: number,
    ttlSeconds: number,
  ): Promise<number | null> {
    const safeDelta = Number.isFinite(delta) ? Math.trunc(delta) : 0;
    const safeTtl = Math.max(1, Math.ceil(ttlSeconds));
    const script = `
      local current = redis.call('INCRBY', KEYS[1], tonumber(ARGV[1]))
      local ttl = redis.call('TTL', KEYS[1])
      if ttl < 0 then
        redis.call('EXPIRE', KEYS[1], tonumber(ARGV[2]))
      end
      return current
    `;
    try {
      const ok = await this.client.connect();
      if (!ok || !this.client.isConnected()) {
        return null;
      }
      const rawResult = await this.client.raw.eval(script, 1, key, safeDelta, safeTtl);
      const parsed =
        typeof rawResult === 'number'
          ? rawResult
          : typeof rawResult === 'string'
            ? Number.parseInt(rawResult, 10)
            : Number.NaN;
      return Number.isFinite(parsed) ? parsed : null;
    } catch (error) {
      this.logger.warn(
        { key, err: error instanceof Error ? error.message : String(error) },
        'Redis atomic INCRBY+TTL failed; degrading to memory fallback',
      );
      return null;
    }
  }

  /**
   * Atomically sets `key` only if it does not already exist (`SET key value EX ttl NX`).
   * Returns `true` if set, `false` if already present, or `null` when Redis is offline.
   */
  async setNxWithTtlSafe(
    key: string,
    value: string,
    ttlSeconds: number,
  ): Promise<boolean | null> {
    const safeTtl = Math.max(1, Math.ceil(ttlSeconds));
    try {
      const ok = await this.client.connect();
      if (!ok || !this.client.isConnected()) {
        return null;
      }
      const reply = await this.client.raw.set(key, value, 'EX', safeTtl, 'NX');
      return reply === 'OK';
    } catch (error) {
      this.logger.warn(
        { key, err: error instanceof Error ? error.message : String(error) },
        'Redis SET NX EX failed; degrading to memory fallback',
      );
      return null;
    }
  }

  /**
   * Returns remaining TTL in seconds for `key`, or `null` when Redis is offline.
   */
  async getTtlSecondsSafe(key: string): Promise<number | null> {
    try {
      const ok = await this.client.connect();
      if (!ok || !this.client.isConnected()) {
        return null;
      }
      const ttl = await this.client.raw.ttl(key);
      return typeof ttl === 'number' && Number.isFinite(ttl) ? ttl : null;
    } catch (error) {
      this.logger.warn(
        { key, err: error instanceof Error ? error.message : String(error) },
        'Redis TTL read failed; degrading to memory fallback',
      );
      return null;
    }
  }

  private sanitizeUrl(raw: string): string {
    try {
      const parsed = new URL(raw);
      return `${parsed.protocol}//${parsed.hostname}:${parsed.port || '6379'}`;
    } catch {
      return 'redis://127.0.0.1:6379';
    }
  }
}
