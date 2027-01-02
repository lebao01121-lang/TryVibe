import { Inject, Injectable } from '@nestjs/common';
import { createLogger, type Logger } from '@atelier/observability';
import { BFF_CONFIG_TOKEN, BFF_SERVICE_NAME, type BffConfig } from '../config/env';
import { HttpProxyService } from './http-proxy.service';
import { BffRedisService } from './redis.service';

export const STOREFRONT_BOOTSTRAP_CACHE_KEY = 'storefront:bootstrap:v1';
export const STOREFRONT_BOOTSTRAP_COMPACT_CACHE_KEY =
  'storefront:bootstrap:compact:v1';
export const STOREFRONT_BOOTSTRAP_CACHE_PATTERN = 'storefront:bootstrap*';
export const STOREFRONT_MODEL_STYLING_BOOTSTRAP_CACHE_PREFIX =
  'atelier:bff:storefront:model-styling:bootstrap:';
export const STOREFRONT_MODEL_STYLING_BOOTSTRAP_CACHE_PATTERN =
  'atelier:bff:storefront:model-styling:bootstrap:*';
export const STOREFRONT_HOME_STAGE_CACHE_KEY = 'storefront:home-stage:live';
export const STOREFRONT_HOME_STAGE_CACHE_PATTERN = 'storefront:home-stage*';
export const STOREFRONT_BRAND_CACHE_PATTERN = 'storefront:brand*';
export const HOME_STAGE_DEFAULT_TTL_SECONDS = 60;
export const STOREFRONT_RACK_CACHE_KEY = 'storefront:rack:v1';
export const STOREFRONT_OCCASIONS_CACHE_KEY = 'storefront:occasions:v1';
export const STOREFRONT_SEASONS_CACHE_KEY = 'storefront:seasons:v1';
export const STOREFRONT_CATEGORIES_CACHE_KEY = 'bff:storefront:categories';
export const STOREFRONT_PROMOTIONS_CACHE_KEY = 'bff:storefront:promotions';

/**
 * Dynamic Redis TTL calculator for `storefront:home-stage:live` (0s transition lag).
 * Caps TTL between 1s and 60s, expiring right on `nearestTransitionAt` so scheduled
 * campaign takeovers / expirations flip on the exact second without manual flush.
 */
export function calculateHomeStageDynamicTtlSeconds(
  nearestTransitionAt: string | Date | null | undefined,
  nowMs: number = Date.now(),
): number {
  if (!nearestTransitionAt) {
    return HOME_STAGE_DEFAULT_TTL_SECONDS;
  }
  const targetMs =
    nearestTransitionAt instanceof Date
      ? nearestTransitionAt.getTime()
      : new Date(nearestTransitionAt).getTime();
  if (!Number.isFinite(targetMs)) {
    return HOME_STAGE_DEFAULT_TTL_SECONDS;
  }
  return Math.max(
    1,
    Math.min(HOME_STAGE_DEFAULT_TTL_SECONDS, Math.floor((targetMs - nowMs) / 1000)),
  );
}

export interface RevalidationResult {
  deletedKeys: number;
  revalidated: boolean;
  status?: number;
  tags: string[];
  paths: string[];
}

export type LocalCacheInvalidationListener = (
  tags: readonly string[],
  patterns: readonly string[],
) => void;

@Injectable()
export class CacheInvalidationService {
  private readonly logger: Logger = createLogger(BFF_SERVICE_NAME);
  private readonly localInvalidators = new Set<LocalCacheInvalidationListener>();

  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(BffRedisService) private readonly redis: BffRedisService,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
  ) {}

  registerLocalInvalidator(listener: LocalCacheInvalidationListener): () => void {
    this.localInvalidators.add(listener);
    return () => {
      this.localInvalidators.delete(listener);
    };
  }

  async invalidateAndRevalidate(
    tags: string[],
    paths: string[] = [],
    correlationId?: string,
    extraPatterns: string[] = [],
  ): Promise<RevalidationResult> {
    const uniquePatterns = Array.from(
      new Set([
        'bff:storefront:*',
        STOREFRONT_BOOTSTRAP_CACHE_PATTERN,
        STOREFRONT_MODEL_STYLING_BOOTSTRAP_CACHE_PATTERN,
        STOREFRONT_HOME_STAGE_CACHE_PATTERN,
        STOREFRONT_BRAND_CACHE_PATTERN,
        ...extraPatterns.map((p) => p.trim()).filter((p) => p.length > 0),
      ]),
    );
    const uniqueTags = Array.from(new Set(tags.filter((t) => t.trim().length > 0)));
    const uniquePaths = Array.from(new Set(paths.filter((p) => p.trim().length > 0)));

    for (const listener of this.localInvalidators) {
      try {
        listener(uniqueTags, uniquePatterns);
      } catch {
        // Non-fatal: local cache listener errors must never block Redis invalidation
      }
    }

    const patternDeletes = uniquePatterns.map((pattern) =>
      this.redis.delByPatternSafe(pattern),
    );

    const [fixedDeleted, ...patternCounts] = await Promise.all([
      this.redis.delSafe(
        STOREFRONT_BOOTSTRAP_CACHE_KEY,
        STOREFRONT_HOME_STAGE_CACHE_KEY,
        STOREFRONT_RACK_CACHE_KEY,
        STOREFRONT_OCCASIONS_CACHE_KEY,
        STOREFRONT_SEASONS_CACHE_KEY,
        STOREFRONT_CATEGORIES_CACHE_KEY,
        STOREFRONT_PROMOTIONS_CACHE_KEY,
      ),
      ...patternDeletes,
    ]);

    const deletedKeys = fixedDeleted + patternCounts.reduce((acc, n) => acc + n, 0);

    let revalidated = false;
    let status: number | undefined;

    try {
      const revalidateUrl = `${this.config.storefrontUrl}/api/revalidate`;
      const res = await this.proxy.request({
        method: 'POST',
        url: revalidateUrl,
        body: {
          tags: uniqueTags,
          paths: uniquePaths,
        },
        extraHeaders: {
          'x-revalidate-secret': this.config.revalidateSecret,
        },
        correlationId,
        timeoutMs: 2500,
      });

      status = res.status;
      revalidated = res.ok;

      if (res.ok) {
        this.logger.info(
          { deletedKeys, tags: uniqueTags, paths: uniquePaths, status, correlationId },
          'Storefront Redis cache invalidated and Next.js On-Demand ISR revalidated',
        );
      } else {
        this.logger.warn(
          { deletedKeys, tags: uniqueTags, paths: uniquePaths, status, correlationId },
          'Storefront Redis cache invalidated; Next.js On-Demand ISR returned non-2xx',
        );
      }
    } catch (error) {
      this.logger.warn(
        {
          deletedKeys,
          tags: uniqueTags,
          paths: uniquePaths,
          correlationId,
          err: error instanceof Error ? error.message : String(error),
        },
        'Storefront Redis cache invalidated; Next.js On-Demand ISR webhook unreachable (non-fatal)',
      );
    }

    return {
      deletedKeys,
      revalidated,
      ...(status !== undefined ? { status } : {}),
      tags: uniqueTags,
      paths: uniquePaths,
    };
  }

  async invalidatePromotionsAndRevalidate(
    correlationId?: string,
  ): Promise<RevalidationResult> {
    return this.invalidateAndRevalidate(
      ['storefront', 'promotions', 'bootstrap', 'products', 'home-stage'],
      ['/', '/san-pham', '/bo-suu-tap', '/khuyen-mai'],
      correlationId,
      [
        STOREFRONT_HOME_STAGE_CACHE_PATTERN,
        'promotions:*',
        'promo:active*',
        'atelier:promotions:*',
        'payment:promo*',
        'storefront:promotions*',
        'bff:storefront:promotions*',
      ],
    );
  }

  async invalidateHomeStageAndRevalidate(
    extraPaths: string[] = [],
    correlationId?: string,
  ): Promise<RevalidationResult> {
    return this.invalidateAndRevalidate(
      ['storefront', 'home-stage', 'campaigns', 'bootstrap', 'editorial', 'brands'],
      ['/', '/khuyen-mai', ...extraPaths],
      correlationId,
      [
        STOREFRONT_HOME_STAGE_CACHE_PATTERN,
        STOREFRONT_BRAND_CACHE_PATTERN,
        'storefront:editorial*',
      ],
    );
  }
}
