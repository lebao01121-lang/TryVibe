import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Optional,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import {
  createApiErrorResponse,
  ErrorCode,
  ResolveOutfitSlotsRequestDtoSchema,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import type { Request, Response } from 'express';
import {
  CacheInvalidationService,
  STOREFRONT_MODEL_STYLING_BOOTSTRAP_CACHE_PREFIX,
} from '../common/cache-invalidation.service';
import { HttpProxyService } from '../common/http-proxy.service';
import { BffRedisService } from '../common/redis.service';
import { buildCanonicalQueryString } from '../common/sanitize';
import { BFF_CONFIG_TOKEN, type BffConfig } from '../config/env';
import {
  ModelStylingInventoryService,
  sanitizePublicModelStylingPayload,
} from './model-styling-inventory.service';

const MODEL_STYLING_BOOTSTRAP_REDIS_TTL_SECONDS = 60;
const MODEL_STYLING_BOOTSTRAP_MEMORY_TTL_MS = 15_000;
const MAX_MODEL_STYLING_MEMORY_ENTRIES = 64;

const ALLOWED_BOOTSTRAP_QUERY_KEYS: ReadonlySet<string> = new Set([
  'occasion',
  'occasionTag',
  'gender',
  'modelGender',
  'limit',
]);

const ALLOWED_WARDROBE_CANDIDATE_QUERY_KEYS: ReadonlySet<string> = new Set([
  'slot',
  'subCategory',
  'brandId',
  'brandSlug',
  'brand',
  'genderAffinity',
  'productLineId',
  'colorFamily',
  'q',
  'minPriceVnd',
  'maxPriceVnd',
  'activeStudioModelId',
  'activeModelGender',
  'genderSwitchMode',
  'headwearProductId',
  'topProductId',
  'bottomProductId',
  'onePieceProductId',
  'outerwearProductId',
  'socksProductId',
  'footwearProductId',
  'accessoryProductId',
  'companionProductId',
  'page',
  'limit',
  // Contract aliases from WardrobeCandidatesQuerySchema
  'gender',
  'modelGender',
  'studioModelId',
  'occasion',
  'search',
  'inStockOnly',
]);

function pickAllowedQuery(
  rawQuery: Record<string, unknown> | undefined,
  allowlist: ReadonlySet<string>,
): Record<string, unknown> {
  const filtered: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawQuery ?? {})) {
    if (allowlist.has(key)) {
      filtered[key] = value;
    }
  }
  return filtered;
}

/**
 * Storefront Public Read/Explore endpoints for Model Styling & Virtual Lookbook Studio.
 * - Zero-Trust 90s Discovery Gate: NO authentication required (guests may freely browse
 *   studio models, lookbook presets, resolve slots, and explore wardrobe candidates).
 * - Strictly NEVER invokes `ai-tryon (:4009)` when `cacheHit === false`; instead returns
 *   `renderTier: 'TIER2_ONDEMAND_AI'`, `requiresOnDemandRender: true`, `targetStudioModelId`,
 *   `accessoryOverlay`, `hotspots`, and live inventory so guests stay on Tier-1/Tier-3 until login.
 * - Unconditionally redacts 100% of Layer-5 cost/WAC/COGS/margin/supplier fields via
 *   `redactRestrictedFields()` + `stripStorefrontSensitiveFields()`.
 * - Enriches live `availableQty` & `inStock` from `inventory (:4004)` via batch HTTP.
 */
@Controller('bff/v1/storefront/model-styling')
export class StorefrontModelStylingController {
  private readonly bootstrapMemoryCache = new Map<
    string,
    { json: string; expiresAt: number }
  >();

  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
    @Inject(ModelStylingInventoryService)
    private readonly modelStylingInventory: ModelStylingInventoryService,
    @Optional()
    @Inject(BffRedisService)
    private readonly redis?: BffRedisService,
    @Optional()
    @Inject(CacheInvalidationService)
    private readonly cacheInvalidation?: CacheInvalidationService,
  ) {
    this.cacheInvalidation?.registerLocalInvalidator?.(() => {
      this.bootstrapMemoryCache.clear();
    });
  }

  private setMemoryCachedBootstrap(cacheKey: string, json: string): void {
    if (
      this.bootstrapMemoryCache.size >= MAX_MODEL_STYLING_MEMORY_ENTRIES &&
      !this.bootstrapMemoryCache.has(cacheKey)
    ) {
      const oldestKey = this.bootstrapMemoryCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.bootstrapMemoryCache.delete(oldestKey);
      }
    }
    this.bootstrapMemoryCache.set(cacheKey, {
      json,
      expiresAt: Date.now() + MODEL_STYLING_BOOTSTRAP_MEMORY_TTL_MS,
    });
  }

  private buildInternalHeaders(correlationId: string): Record<string, string> {
    return {
      'x-internal-secret': this.config.internalServiceSecret,
      'x-correlation-id': correlationId,
      'x-portal-scope': 'STOREFRONT',
    };
  }

  @Get('bootstrap')
  async getBootstrap(
    @Req() req: Request,
    @Res() res: Response,
    @Query() query: Record<string, unknown> = {},
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const filteredQuery = pickAllowedQuery(query, ALLOWED_BOOTSTRAP_QUERY_KEYS);
    const qs = buildCanonicalQueryString(filteredQuery);
    const cacheKey = `${STOREFRONT_MODEL_STYLING_BOOTSTRAP_CACHE_PREFIX}${qs || 'default'}`;

    const memHit = this.bootstrapMemoryCache.get(cacheKey);
    if (memHit) {
      if (Date.now() < memHit.expiresAt) {
        res.setHeader('Cache-Control', 'public, max-age=15');
        res.setHeader('X-Cache', 'HIT');
        res.setHeader('X-Cache-Key', cacheKey);
        res.status(HttpStatus.OK).type('application/json').send(memHit.json);
        return;
      }
      this.bootstrapMemoryCache.delete(cacheKey);
    }

    if (this.redis) {
      const redisHit = await this.redis.getSafe(cacheKey);
      if (redisHit) {
        this.setMemoryCachedBootstrap(cacheKey, redisHit);
        res.setHeader('Cache-Control', 'public, max-age=15');
        res.setHeader('X-Cache', 'HIT');
        res.setHeader('X-Cache-Key', cacheKey);
        res.status(HttpStatus.OK).type('application/json').send(redisHit);
        return;
      }
    }

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/model-styling/bootstrap${qs ? `?${qs}` : ''}`,
      req,
      correlationId,
      timeoutMs: 6000,
      extraHeaders: this.buildInternalHeaders(correlationId),
    });

    if (!upstream.ok) {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Cache', 'MISS');
      res.setHeader('X-Cache-Key', cacheKey);
      this.proxy.sendProxyResponse(res, upstream, (payload) =>
        sanitizePublicModelStylingPayload(payload),
      );
      return;
    }

    const enriched = await this.modelStylingInventory.enrichBootstrapPayload(
      upstream.body,
      correlationId,
    );
    const sanitized = sanitizePublicModelStylingPayload(enriched);
    const serialized = JSON.stringify(sanitized);

    this.setMemoryCachedBootstrap(cacheKey, serialized);
    if (this.redis) {
      await this.redis.setSafe(
        cacheKey,
        serialized,
        MODEL_STYLING_BOOTSTRAP_REDIS_TTL_SECONDS,
      );
    }

    res.setHeader('Cache-Control', 'public, max-age=15');
    res.setHeader('X-Cache', 'MISS');
    res.setHeader('X-Cache-Key', cacheKey);
    res.status(HttpStatus.OK).json(sanitized);
  }

  @Post('resolve-slots')
  @HttpCode(HttpStatus.OK)
  async resolveSlots(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const parsed = ResolveOutfitSlotsRequestDtoSchema.safeParse(body);
    if (!parsed.success) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Dữ liệu phối đồ (resolve-slots) không hợp lệ.',
          parsed.error.flatten(),
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/model-styling/resolve-slots`,
      req,
      body: parsed.data,
      correlationId,
      timeoutMs: 6000,
      extraHeaders: this.buildInternalHeaders(correlationId),
    });

    res.setHeader('Cache-Control', 'no-store');
    if (!upstream.ok) {
      this.proxy.sendProxyResponse(res, upstream, (payload) =>
        sanitizePublicModelStylingPayload(payload),
      );
      return;
    }

    const enriched = await this.modelStylingInventory.enrichResolveSlotsPayload(
      upstream.body,
      correlationId,
    );
    res.status(HttpStatus.OK).json(enriched);
  }

  @Get('wardrobe-candidates')
  async listWardrobeCandidates(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const filteredQuery = pickAllowedQuery(
      query,
      ALLOWED_WARDROBE_CANDIDATE_QUERY_KEYS,
    );
    const qs = buildCanonicalQueryString(filteredQuery);

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/model-styling/wardrobe-candidates${qs ? `?${qs}` : ''}`,
      req,
      correlationId,
      timeoutMs: 6000,
      extraHeaders: this.buildInternalHeaders(correlationId),
    });

    res.setHeader('Cache-Control', 'no-store');
    if (!upstream.ok) {
      this.proxy.sendProxyResponse(res, upstream, (payload) =>
        sanitizePublicModelStylingPayload(payload),
      );
      return;
    }

    const enriched =
      await this.modelStylingInventory.enrichWardrobeCandidatesPayload(
        upstream.body,
        correlationId,
      );
    res.status(HttpStatus.OK).json(enriched);
  }
}
