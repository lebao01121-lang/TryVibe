import type { JwtAccessPayload } from '@atelier/contracts';
import type { HttpProxyService } from '../common/http-proxy.service';
import type { BffRedisService } from '../common/redis.service';
import {
  recordOrderEventForReplay,
  type OrderRealtimeEventName,
  type RealtimeGateway,
  type RootRealtimeGateway,
} from './realtime.gateway';

export const CUSTOMER_LOYALTY_TIER_KEY_PREFIX = 'bff:user:loyalty-tier:';
export const CUSTOMER_LOYALTY_TIER_TTL_SEC = 1800;
export const CUSTOMER_RFM_RECOMPUTED_AT_KEY = 'bff:loyalty:rfm-recomputed-at';

const VALID_CUSTOMER_LOYALTY_TIERS: ReadonlySet<JwtAccessPayload['loyaltyTier']> = new Set([
  'SLEEPING',
  'MEMBER',
  'SILVER',
  'GOLD',
  'PLATINUM',
  'DIAMOND',
]);

function coerceValidLoyaltyTier(
  raw: string | null | undefined,
  fallback: JwtAccessPayload['loyaltyTier'],
): JwtAccessPayload['loyaltyTier'] {
  if (typeof raw !== 'string') return fallback;
  const upper = raw.trim().toUpperCase() as JwtAccessPayload['loyaltyTier'];
  return VALID_CUSTOMER_LOYALTY_TIERS.has(upper) ? upper : fallback;
}

export async function emitBffOrderUpdatedRealtimeNonFatal(params: {
  orderCode?: string | null;
  orderId?: string | null;
  event?: OrderRealtimeEventName;
  payload?: Record<string, unknown>;
  redis?: BffRedisService | null;
  realtimeGateway?: RealtimeGateway | null;
  rootRealtimeGateway?: RootRealtimeGateway | null;
}): Promise<void> {
  const cleanCode = typeof params.orderCode === 'string' ? params.orderCode.trim() : '';
  const cleanId = typeof params.orderId === 'string' ? params.orderId.trim() : '';
  const keys = Array.from(new Set([cleanCode, cleanId].filter((k) => k.length > 0)));
  if (keys.length === 0) return;

  const typedEvent: OrderRealtimeEventName = params.event ?? 'order:updated';
  const mergedPayload: Record<string, unknown> = {
    ...(params.payload ?? {}),
    ...(cleanId ? { orderId: cleanId } : {}),
    ...(cleanCode ? { orderCode: cleanCode } : {}),
    timestamp: new Date().toISOString(),
  };

  try {
    const eventData = params.redis
      ? await recordOrderEventForReplay(keys, typedEvent, mergedPayload, params.redis)
      : { ...mergedPayload, event: typedEvent };
    params.realtimeGateway?.emitOrderEvent(keys, typedEvent, eventData);
    params.rootRealtimeGateway?.emitOrderEvent(keys, typedEvent, eventData);
  } catch {
    // Non-fatal: realtime broadcast errors must never fail committed admin/tax mutations
  }
}

export async function flushCustomerLoyaltyCaches(
  redis: BffRedisService | undefined | null,
  options?: {
    userId?: string | null;
    newTier?: string | null;
    markBatchRfmRecompute?: boolean;
  },
): Promise<void> {
  if (!redis) return;
  const cleanUserId =
    typeof options?.userId === 'string' && options.userId.trim()
      ? options.userId.trim()
      : null;
  const cleanTier =
    typeof options?.newTier === 'string' && options.newTier.trim()
      ? options.newTier.trim().toUpperCase()
      : null;

  await Promise.all([
    redis.delByPatternSafe('user:profile:*'),
    redis.delByPatternSafe('auth:user:*'),
    redis.delByPatternSafe('loyalty:*'),
    redis.delByPatternSafe('rfm:*'),
    ...(cleanUserId
      ? [redis.delSafe(`${CUSTOMER_LOYALTY_TIER_KEY_PREFIX}${cleanUserId}`)]
      : [redis.delByPatternSafe(`${CUSTOMER_LOYALTY_TIER_KEY_PREFIX}*`)]),
  ]).catch(() => undefined);

  if (cleanUserId && cleanTier) {
    await redis
      .setSafe(
        `${CUSTOMER_LOYALTY_TIER_KEY_PREFIX}${cleanUserId}`,
        cleanTier,
        CUSTOMER_LOYALTY_TIER_TTL_SEC,
      )
      .catch(() => undefined);
  }

  if (options?.markBatchRfmRecompute) {
    await redis
      .setSafe(
        CUSTOMER_RFM_RECOMPUTED_AT_KEY,
        String(Date.now()),
        CUSTOMER_LOYALTY_TIER_TTL_SEC,
      )
      .catch(() => undefined);
  }
}

export async function resolveLiveCustomerLoyaltyTier(params: {
  user: JwtAccessPayload | null | undefined;
  redis?: BffRedisService | null;
  proxy?: HttpProxyService | null;
  authCustomerUrl?: string;
  internalServiceSecret?: string;
}): Promise<JwtAccessPayload['loyaltyTier']> {
  const { user, redis, proxy, authCustomerUrl, internalServiceSecret } = params;
  if (!user?.sub) return 'MEMBER';
  const fallbackTier: JwtAccessPayload['loyaltyTier'] = user.loyaltyTier || 'MEMBER';
  if (!redis) return fallbackTier;

  const overrideKey = `${CUSTOMER_LOYALTY_TIER_KEY_PREFIX}${user.sub}`;
  const directOverride = await Promise.resolve(redis.getSafe(overrideKey)).catch(() => null);
  if (typeof directOverride === 'string' && directOverride.trim()) {
    return coerceValidLoyaltyTier(directOverride, fallbackTier);
  }

  const rfmEpochRaw = await Promise.resolve(
    redis.getSafe(CUSTOMER_RFM_RECOMPUTED_AT_KEY),
  ).catch(() => null);
  const rfmEpochMs = rfmEpochRaw ? Number(rfmEpochRaw) : 0;
  const tokenIssuedMs = typeof user.iat === 'number' ? user.iat * 1000 : 0;

  if (
    proxy &&
    authCustomerUrl &&
    Number.isFinite(rfmEpochMs) &&
    rfmEpochMs > 0 &&
    rfmEpochMs >= tokenIssuedMs
  ) {
    const res = await Promise.resolve(
      proxy.request({
        method: 'GET',
        url: `${authCustomerUrl}/v1/customers/${encodeURIComponent(user.sub)}/loyalty`,
        timeoutMs: 1_500,
        extraHeaders: {
          'x-user-id': user.sub,
          ...(internalServiceSecret ? { 'x-internal-secret': internalServiceSecret } : {}),
        },
      }),
    ).catch(() => null);
    if (res?.ok && res.body && typeof res.body === 'object') {
      const root = res.body as Record<string, unknown>;
      const data =
        root.data && typeof root.data === 'object'
          ? (root.data as Record<string, unknown>)
          : root;
      const freshTier = [data.loyaltyTier, data.tier, data.vipTier, data.currentTier].find(
        (v): v is string => typeof v === 'string' && v.trim().length > 0,
      );
      if (freshTier) {
        const coerced = coerceValidLoyaltyTier(freshTier, fallbackTier);
        await Promise.resolve(
          redis.setSafe(overrideKey, coerced, CUSTOMER_LOYALTY_TIER_TTL_SEC),
        ).catch(() => undefined);
        return coerced;
      }
    }
  }

  return fallbackTier;
}
