import { Inject, Injectable, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { createRedisClient, type AtelierRedisClient } from '@atelier/db-client';
import { createLogger } from '@atelier/observability';
import {
  PAYMENT_CONFIG_TOKEN,
  SERVICE_NAME,
  type PaymentPromoConfig,
} from '../config/env';

export const PAYMENT_REDIS_CLIENT_OVERRIDE = 'PAYMENT_REDIS_CLIENT_OVERRIDE';

export const FLASH_SALE_RESERVE_LUA = `
local soldKey = KEYS[1]
local userKey = KEYS[2]
local qty = tonumber(ARGV[1])
local quota = tonumber(ARGV[2])
local userLimit = tonumber(ARGV[3])
local baseSold = tonumber(ARGV[4])
local baseUser = tonumber(ARGV[5])
local ttl = tonumber(ARGV[6])

if redis.call('EXISTS', soldKey) == 0 then
  redis.call('SET', soldKey, baseSold, 'EX', ttl)
end
if redis.call('EXISTS', userKey) == 0 then
  redis.call('SET', userKey, baseUser, 'EX', ttl)
end

local curSold = tonumber(redis.call('GET', soldKey) or '0')
local curUser = tonumber(redis.call('GET', userKey) or '0')

if curSold + qty > quota then
  return {0, 'QUOTA_EXHAUSTED', curSold, curUser}
end
if curUser + qty > userLimit then
  return {0, 'USER_LIMIT_EXCEEDED', curSold, curUser}
end

local nextSold = redis.call('INCRBY', soldKey, qty)
local nextUser = redis.call('INCRBY', userKey, qty)
redis.call('EXPIRE', soldKey, ttl)
redis.call('EXPIRE', userKey, ttl)
return {1, 'OK', nextSold, nextUser}
`;

export const FLASH_SALE_RELEASE_LUA = `
local soldKey = KEYS[1]
local userKey = KEYS[2]
local qty = tonumber(ARGV[1])

local curSold = tonumber(redis.call('GET', soldKey) or '0')
local curUser = tonumber(redis.call('GET', userKey) or '0')

local nextSold = math.max(0, curSold - qty)
local nextUser = math.max(0, curUser - qty)

if redis.call('EXISTS', soldKey) == 1 then
  redis.call('SET', soldKey, nextSold, 'KEEPTTL')
end
if redis.call('EXISTS', userKey) == 1 then
  redis.call('SET', userKey, nextUser, 'KEEPTTL')
end

return {1, nextSold, nextUser}
`;

export interface FlashSaleLuaReserveParams {
  flashSaleId: string;
  skuId: string;
  userId: string;
  qty: number;
  flashQuota: number;
  perUserLimit: number;
  baselineSold: number;
  baselineUserBought: number;
  ttlSeconds?: number;
}

export interface FlashSaleLuaReserveResult {
  available: boolean;
  allowed: boolean;
  reason: 'OK' | 'QUOTA_EXHAUSTED' | 'USER_LIMIT_EXCEEDED' | 'REDIS_UNAVAILABLE';
  soldCount: number;
  userBoughtCount: number;
}

@Injectable()
export class PaymentRedisService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = createLogger(SERVICE_NAME);
  private readonly client: AtelierRedisClient;

  constructor(
    @Inject(PAYMENT_CONFIG_TOKEN) private readonly config: PaymentPromoConfig,
    @Optional()
    @Inject(PAYMENT_REDIS_CLIENT_OVERRIDE)
    clientOverride?: AtelierRedisClient,
  ) {
    this.client = clientOverride ?? createRedisClient({ url: this.config.infra.redisUrl });
  }

  async onModuleInit(): Promise<void> {
    const ok = await this.client.ping();
    if (ok) {
      this.logger.info('Connected to Redis for Flash Sale atomic voucher counters');
    } else {
      this.logger.warn(
        'Redis offline at boot — payment-promo will enforce promotion limits via payment_db fallback',
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.client.quit();
  }

  async checkHealth(): Promise<{ ok: boolean; latencyMs: number; detail: string }> {
    const start = Date.now();
    const ok = await this.client.ping();
    return {
      ok,
      latencyMs: Date.now() - start,
      detail: ok
        ? 'Redis flash-sale voucher lock ready'
        : 'Redis unreachable — DB-backed voucher lock fallback active',
    };
  }

  /**
   * Atomically increments `promo:flash:{code}` counter on Redis.
   * Seeds from DB `baselineUsedCount` via SET NX if key is missing.
   * On overflow (`next > usageLimit`), immediately decrements and returns `{ allowed: false }`.
   */
  async tryAcquireFlashCounter(
    code: string,
    usageLimit: number,
    baselineUsedCount: number,
  ): Promise<{ available: boolean; allowed: boolean; count: number }> {
    if (usageLimit <= 0) {
      return { available: false, allowed: true, count: Math.max(0, baselineUsedCount) + 1 };
    }
    const key = `promo:flash:${code.toUpperCase()}`;
    try {
      const ok = await this.client.connect();
      if (!ok) {
        return { available: false, allowed: true, count: baselineUsedCount };
      }

      // Initialize counter from DB baseline only if key does not exist yet
      await this.client.raw.set(key, String(Math.max(0, baselineUsedCount)), 'NX');
      const next = await this.client.raw.incr(key);

      if (next > usageLimit) {
        await this.client.raw.decr(key);
        return { available: true, allowed: false, count: usageLimit };
      }
      return { available: true, allowed: true, count: next };
    } catch (error: unknown) {
      this.logger.warn(
        { key, err: error instanceof Error ? error.message : String(error) },
        'Non-fatal Redis flash counter failure — falling back to DB guard',
      );
      return { available: false, allowed: true, count: baselineUsedCount };
    }
  }

  async releaseFlashCounter(code: string): Promise<void> {
    const key = `promo:flash:${code.toUpperCase()}`;
    try {
      const ok = await this.client.connect();
      if (!ok) {
        return;
      }
      const next = await this.client.raw.decr(key);
      if (next < 0) {
        await this.client.raw.set(key, '0');
      }
    } catch (error: unknown) {
      this.logger.warn(
        { key, err: error instanceof Error ? error.message : String(error) },
        'Non-fatal Redis flash counter release failure',
      );
    }
  }

  /**
   * Stage 8 Atomic Flash Sale Lua reserve enforcing BOTH `flash_sold + qty <= flash_quota`
   * AND `user_bought + qty <= per_user_limit` in a single Redis round-trip.
   */
  async tryReserveFlashSaleItemLua(
    params: FlashSaleLuaReserveParams,
  ): Promise<FlashSaleLuaReserveResult> {
    const soldKey = `flashsale:${params.flashSaleId}:sku:${params.skuId}:sold`;
    const userKey = `flashsale:${params.flashSaleId}:sku:${params.skuId}:user:${params.userId}`;
    const ttl = Math.max(60, Math.min(7 * 24 * 3600, Math.round(params.ttlSeconds ?? 3600)));

    try {
      const ok = await this.client.connect();
      if (!ok) {
        return {
          available: false,
          allowed: true,
          reason: 'REDIS_UNAVAILABLE',
          soldCount: params.baselineSold,
          userBoughtCount: params.baselineUserBought,
        };
      }

      const raw = await this.client.eval(
        FLASH_SALE_RESERVE_LUA,
        2,
        soldKey,
        userKey,
        params.qty,
        params.flashQuota,
        params.perUserLimit,
        Math.max(0, params.baselineSold),
        Math.max(0, params.baselineUserBought),
        ttl,
      );

      if (!Array.isArray(raw) || raw.length < 4) {
        return {
          available: false,
          allowed: true,
          reason: 'REDIS_UNAVAILABLE',
          soldCount: params.baselineSold,
          userBoughtCount: params.baselineUserBought,
        };
      }

      const allowed = Number(raw[0]) === 1;
      const reasonRaw = String(raw[1] ?? 'OK');
      const reason: FlashSaleLuaReserveResult['reason'] =
        reasonRaw === 'QUOTA_EXHAUSTED'
          ? 'QUOTA_EXHAUSTED'
          : reasonRaw === 'USER_LIMIT_EXCEEDED'
            ? 'USER_LIMIT_EXCEEDED'
            : 'OK';

      return {
        available: true,
        allowed,
        reason,
        soldCount: Number(raw[2] ?? params.baselineSold),
        userBoughtCount: Number(raw[3] ?? params.baselineUserBought),
      };
    } catch (error: unknown) {
      this.logger.warn(
        { soldKey, err: error instanceof Error ? error.message : String(error) },
        'Non-fatal Redis Flash Sale Lua reserve failure — falling back to PostgreSQL FOR UPDATE guard',
      );
      return {
        available: false,
        allowed: true,
        reason: 'REDIS_UNAVAILABLE',
        soldCount: params.baselineSold,
        userBoughtCount: params.baselineUserBought,
      };
    }
  }

  async releaseFlashSaleItemLua(
    flashSaleId: string,
    skuId: string,
    userId: string,
    qty: number,
  ): Promise<void> {
    const soldKey = `flashsale:${flashSaleId}:sku:${skuId}:sold`;
    const userKey = `flashsale:${flashSaleId}:sku:${skuId}:user:${userId}`;
    try {
      const ok = await this.client.connect();
      if (!ok) {
        return;
      }
      await this.client.eval(
        FLASH_SALE_RELEASE_LUA,
        2,
        soldKey,
        userKey,
        Math.max(1, Math.round(qty)),
      );
    } catch (error: unknown) {
      this.logger.warn(
        { soldKey, err: error instanceof Error ? error.message : String(error) },
        'Non-fatal Redis Flash Sale Lua release failure',
      );
    }
  }

  async clearFlashSaleCounters(flashSaleId: string): Promise<number> {
    try {
      const ok = await this.client.connect();
      if (!ok) {
        return 0;
      }
      return this.client.delByPattern(`flashsale:${flashSaleId}:*`);
    } catch {
      return 0;
    }
  }

  /**
   * Clears cached promotion listings and optional flash-sale counter key on promo mutations
   * (create, update, archive, approve-draft) so Storefront sees live changes immediately.
   */
  async clearPromotionCaches(promoCode?: string): Promise<number> {
    let deletedCount = 0;
    try {
      const ok = await this.client.connect();
      if (!ok) {
        return 0;
      }

      const patterns = [
        'promo:active*',
        'promotions:*',
        'atelier:promotions:*',
        'bff:storefront:promotions*',
        'storefront:promotions*',
      ];

      const keysToDelete = new Set<string>();
      if (promoCode && promoCode.trim().length > 0) {
        keysToDelete.add(`promo:flash:${promoCode.trim().toUpperCase()}`);
      }

      for (const pattern of patterns) {
        let cursor = '0';
        let iterations = 0;
        do {
          const [nextCursor, batch] = await this.client.raw.scan(
            cursor,
            'MATCH',
            pattern,
            'COUNT',
            100,
          );
          cursor = nextCursor;
          for (const key of batch) {
            keysToDelete.add(key);
          }
          iterations += 1;
        } while (cursor !== '0' && iterations < 20);
      }

      if (keysToDelete.size > 0) {
        deletedCount = await this.client.raw.del(...Array.from(keysToDelete));
      }
    } catch (error: unknown) {
      this.logger.warn(
        { promoCode, err: error instanceof Error ? error.message : String(error) },
        'Non-fatal Redis promotion cache invalidation failure',
      );
    }
    return deletedCount;
  }
}
