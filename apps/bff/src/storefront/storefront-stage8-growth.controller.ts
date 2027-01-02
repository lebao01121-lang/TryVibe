import { createHash } from 'node:crypto';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Optional,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { redactRestrictedFields } from '@atelier/ai-harness';
import {
  AddWishlistItemSchema,
  ADMIN_PORTAL_ROLES,
  asRecord,
  BackInStockSubscribeSchema,
  createApiErrorResponse,
  createApiResponse,
  CustomerChannelPreferencesSchema,
  ErrorCode,
  escapeXml,
  HeroStageTrackEventSchema,
  isMfaRequiredForRoles,
  NewsletterSubscribeSchema,
  PixelEventSchema,
  PriceDropSubscribeSchema,
  resolveCanonicalYaMeLineSlug,
  Role,
  TrackAttributionSchema,
  type JwtAccessPayload,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import type { Response } from 'express';
import {
  calculateHomeStageDynamicTtlSeconds,
  STOREFRONT_HOME_STAGE_CACHE_KEY,
} from '../common/cache-invalidation.service';
import { HttpProxyService } from '../common/http-proxy.service';
import { BffRedisService } from '../common/redis.service';
import {
  buildCanonicalQueryString,
  redactBffLayer5Fields,
  stripStorefrontSensitiveFields,
} from '../common/sanitize';
import { BFF_CONFIG_TOKEN, type BffConfig } from '../config/env';
import { CurrentUser, type AuthenticatedRequest } from '../security/auth-types';
import { JwtAuthGuard } from '../security/guards';
import { JwtVerifierService } from '../security/jwt-verifier.service';
import { BrandLineVitrineService } from './brand-line-vitrine.service';

const PIXEL_DEDUPE_TTL_SECONDS = 3600;
const PIXEL_DEDUPE_MEMORY_CAP = 5000;
const STOREFRONT_BRAND_CACHE_TTL_SECONDS = 60;

const ALLOWED_ACTIVE_FEED_STATUSES: ReadonlySet<string> = new Set([
  'ACTIVE',
  'PUBLISHED',
  'AVAILABLE',
  'LIVE',
]);

const GA4_EVENT_NAME_MAP: Readonly<Record<string, string>> = {
  PageView: 'page_view',
  ViewContent: 'view_item',
  AddToCart: 'add_to_cart',
  InitiateCheckout: 'begin_checkout',
  Purchase: 'purchase',
  Search: 'search',
  AddToWishlist: 'add_to_wishlist',
  CompleteRegistration: 'sign_up',
  TryOnCompleted: 'tryon_completed',
};

interface NormalizedFeedItem {
  id: string;
  itemGroupId: string;
  skuId: string;
  skuCode: string;
  mpn: string;
  title: string;
  description: string;
  link: string;
  imageLink: string | null;
  availability: 'in_stock' | 'out_of_stock';
  availableQty: number;
  condition: 'new';
  priceVnd: number;
  salePriceVnd: number | null;
  priceFormatted: string;
  salePriceFormatted: string | null;
  currency: 'VND';
  brand: string;
  category: string;
  color: string | null;
  colorFamily: string | null;
  sizeCode: string | null;
  flashSaleActive: boolean;
  flashSaleEndsAt: string | null;
}

interface FlashSaleOverlay {
  flashPriceVnd: number;
  endsAt: string | null;
  remainingQuota: number;
}

function extractList(body: unknown): Record<string, unknown>[] {
  if (Array.isArray(body)) {
    return body.filter((item): item is Record<string, unknown> => Boolean(asRecord(item)));
  }
  const rec = asRecord(body);
  if (!rec) return [];
  const root = rec.data !== undefined ? rec.data : rec;
  if (Array.isArray(root)) {
    return root.filter((item): item is Record<string, unknown> => Boolean(asRecord(item)));
  }
  const rootObj = asRecord(root);
  if (rootObj) {
    const candidate =
      rootObj.items ?? rootObj.products ?? rootObj.events ?? rootObj.flashSales;
    if (Array.isArray(candidate)) {
      return candidate.filter((item): item is Record<string, unknown> =>
        Boolean(asRecord(item)),
      );
    }
  }
  return [];
}

function toSafeNonNegInt(value: unknown, fallback = 0): number {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.round(num) : fallback;
}

function toOptionalPositiveInt(value: unknown): number | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.round(num) : null;
}

function isRecordActiveForFeed(rec: Record<string, unknown>): boolean {
  if (rec.isActive === false || rec.is_active === false) {
    return false;
  }
  if (rec.deletedAt || rec.deleted_at || rec.archivedAt || rec.archived_at) {
    return false;
  }
  const statusCandidates = [
    rec.status,
    rec.productStatus,
    rec.product_status,
    rec.variantStatus,
    rec.variant_status,
    rec.publishStatus,
  ];
  for (const raw of statusCandidates) {
    if (typeof raw === 'string' && raw.trim().length > 0) {
      if (!ALLOWED_ACTIVE_FEED_STATUSES.has(raw.trim().toUpperCase())) {
        return false;
      }
    }
  }
  return true;
}

const CSV_FORMULA_INJECTION_REGEX = /^(?:[\t\r]|[\s\t\r]*[=+\-@|])/;

export function escapeCsvField(raw: string): string {
  const str = String(raw ?? '');
  const neutralized = CSV_FORMULA_INJECTION_REGEX.test(str) ? `'${str}` : str;
  const safe = neutralized.replace(/\r\n|\n/g, ' ');
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

function resolveOptionalAbsoluteUrl(
  rawUrl: unknown,
  baseUrl: string,
): string | null {
  if (typeof rawUrl === 'string' && rawUrl.trim().length > 0) {
    const trimmed = rawUrl.trim();
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
      return trimmed;
    }
    const cleanBase = baseUrl.replace(/\/+$/, '');
    const cleanPath = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
    return `${cleanBase}${cleanPath}`;
  }
  return null;
}

function extractPrimaryImageUrl(
  rec: Record<string, unknown>,
  parent: Record<string, unknown> | null,
): unknown {
  const direct =
    rec.imageLink ??
    rec.image_link ??
    rec.imageUrl ??
    rec.image_url ??
    rec.primaryImageUrl ??
    rec.heroImageUrl ??
    rec.thumbnailUrl;
  if (typeof direct === 'string' && direct.trim()) {
    return direct.trim();
  }
  const mediaArr = Array.isArray(rec.media)
    ? rec.media
    : Array.isArray(rec.images)
      ? rec.images
      : null;
  if (mediaArr && mediaArr.length > 0) {
    const first = mediaArr[0];
    if (typeof first === 'string' && first.trim()) return first.trim();
    const firstRec = asRecord(first);
    const candidate = firstRec?.url ?? firstRec?.publicUrl ?? firstRec?.imageUrl;
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  if (parent) {
    return extractPrimaryImageUrl(parent, null);
  }
  return null;
}

const ENDED_CAMPAIGN_STATUSES: ReadonlySet<string> = new Set([
  'ENDED',
  'EXPIRED',
  'COMPLETED',
  'ARCHIVED',
  'CANCELLED',
]);

function isPreviewHomeStageQuery(query: Record<string, unknown>): boolean {
  const keys = [
    'preview_campaign_id',
    'previewCampaignId',
    'preview_slot_id',
    'previewSlotId',
    'at',
    'token',
    'preview_token',
    'previewToken',
    'slot_id',
    'slotId',
  ];
  return keys.some((key) => {
    const val = query[key];
    return typeof val === 'string' ? val.trim().length > 0 : val !== undefined && val !== null;
  });
}

const HMAC_PREVIEW_TOKEN_RE = /^[A-Za-z0-9_-]{8,512}\.[A-Za-z0-9_-]{16,256}$/;

function hasValidHmacPreviewTokenFormat(query: Record<string, unknown>): boolean {
  const candidates = [query.token, query.preview_token, query.previewToken];
  return candidates.some(
    (val) => typeof val === 'string' && HMAC_PREVIEW_TOKEN_RE.test(val.trim()),
  );
}

function sanitizeEndedCampaignPayload(
  rawPayload: unknown,
  slug: string,
  correlationId: string,
  serviceName: string,
): unknown {
  const sanitized = stripStorefrontSensitiveFields(rawPayload);
  const root = asRecord(sanitized);
  const dataObj = asRecord(root?.data) ?? root;
  if (!dataObj) {
    return sanitized;
  }

  const rawStatus = String(dataObj.status ?? '').trim().toUpperCase();
  const endsAtRaw =
    typeof dataObj.endsAt === 'string'
      ? dataObj.endsAt
      : typeof dataObj.ends_at === 'string'
        ? dataObj.ends_at
        : null;
  const endsAtMs = endsAtRaw ? Date.parse(endsAtRaw) : Number.NaN;
  const isExpiredByTime = Number.isFinite(endsAtMs) && endsAtMs <= Date.now();

  if (!ENDED_CAMPAIGN_STATUSES.has(rawStatus) && !isExpiredByTime) {
    return sanitized;
  }

  const endedCampaign: Record<string, unknown> = {
    id: dataObj.id ?? null,
    code: dataObj.code ?? null,
    slug: typeof dataObj.slug === 'string' && dataObj.slug.trim() ? dataObj.slug : slug,
    name: dataObj.name ?? dataObj.title ?? slug,
    title: dataObj.title ?? dataObj.name ?? slug,
    description: dataObj.description ?? null,
    type: dataObj.type ?? null,
    status: 'ENDED',
    isEnded: true,
    startsAt: dataObj.startsAt ?? dataObj.starts_at ?? null,
    endsAt: endsAtRaw,
    heroImageUrl: dataObj.heroImageUrl ?? dataObj.posterImageUrl ?? null,
    heroVideoUrl: null,
    videoDesktopUrl: null,
    videoMobileUrl: null,
    flashSales: [],
    activeFlashSales: [],
    banners: [],
    promotions: [],
    vouchers: [],
    products: [],
    endedMessage: 'Chiến dịch đã khép lại — Khám phá Bộ sưu tập mới nhất',
    exploreCollectionUrl: '/bo-suu-tap',
  };

  if (root && root.data !== undefined) {
    return {
      ...root,
      success: true,
      data: endedCampaign,
    };
  }
  return createApiResponse(endedCampaign, { correlationId, service: serviceName });
}

// ============================================================================
// 1. Storefront Stage 8 Public Growth, Feeds & Pixel CAPI Controller
// ============================================================================

@Controller('bff/v1/storefront')
export class StorefrontStage8GrowthController {
  private readonly pixelDedupeMemory = new Map<string, number>();
  private readonly vitrine: BrandLineVitrineService;

  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
    @Inject(BffRedisService) private readonly redis: BffRedisService,
    @Inject(JwtVerifierService) private readonly jwtVerifier: JwtVerifierService,
    @Optional()
    @Inject(BrandLineVitrineService)
    vitrine?: BrandLineVitrineService,
  ) {
    this.vitrine = vitrine ?? new BrandLineVitrineService(config, proxy);
  }

  private async resolveOptionalCallerHeaders(
    req: AuthenticatedRequest,
    correlationId: string,
  ): Promise<{
    user: JwtAccessPayload | null;
    headers: Record<string, string | undefined>;
  }> {
    delete req.headers['x-user-id'];
    delete req.headers['x-actor-roles'];
    delete req.headers['x-supplier-id'];
    delete req.headers['x-internal-secret'];

    const user = await this.jwtVerifier.verifyRequestOptional(req);
    const rawGuest = req.headers['x-guest-session-id'];
    const guestSessionId =
      (Array.isArray(rawGuest) ? rawGuest[0] : rawGuest)?.trim() || undefined;
    const clientIp = this.proxy.extractClientIp(req);

    return {
      user,
      headers: {
        'x-user-id': user?.sub,
        'x-user-email': user?.email,
        'x-actor-roles': user ? user.roles.join(',') : undefined,
        'x-loyalty-tier': user?.loyaltyTier,
        'x-guest-session-id': guestSessionId,
        'x-client-ip': clientIp,
        'x-correlation-id': correlationId,
      },
    };
  }

  // ---- Authenticated YaMe Dual-Axis VIP Wallet & Offer Wallet (Zero Phone Lookup!) ----

  @Get('vip/wallet')
  @UseGuards(JwtAuthGuard)
  async getStorefrontVipWallet(
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const internalHeaders = {
      'x-user-id': user.sub,
      'x-user-email': user.email,
      'x-actor-roles': user.roles.join(','),
      'x-loyalty-tier': user.loyaltyTier,
      'x-internal-secret': this.config.internalServiceSecret,
      'x-correlation-id': correlationId,
    };

    const [loyaltyRes, offerRes] = await Promise.all([
      this.proxy.request({
        method: 'GET',
        url: `${this.config.upstreams.authCustomerUrl}/v1/customers/${encodeURIComponent(user.sub)}/loyalty`,
        req,
        correlationId,
        extraHeaders: internalHeaders,
      }),
      this.proxy
        .request({
          method: 'GET',
          url: `${this.config.paymentPromoServiceUrl}/v1/promotions/internal/offer-wallet/${encodeURIComponent(user.sub)}`,
          req,
          correlationId,
          timeoutMs: 3000,
          extraHeaders: internalHeaders,
        })
        .catch(() => null),
    ]);

    res.setHeader('Cache-Control', 'no-store');
    if (!loyaltyRes.ok) {
      this.proxy.sendProxyResponse(res, loyaltyRes, (p) => stripStorefrontSensitiveFields(p));
      return;
    }

    const loyaltyData = asRecord(asRecord(loyaltyRes.body)?.data ?? loyaltyRes.body) ?? {};
    const vouchers = offerRes?.ok ? extractList(offerRes.body) : [];
    const merged = stripStorefrontSensitiveFields({
      ...loyaltyData,
      offerWallet: vouchers,
      vouchers,
      availableVouchers: vouchers.filter(
        (v) => String(v.status ?? '').toUpperCase() === 'AVAILABLE',
      ),
    });
    res.status(HttpStatus.OK).json(
      createApiResponse(merged, { correlationId, service: this.config.serviceName }),
    );
  }

  @Post('vip/birthday-claim')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard)
  async claimStorefrontBirthdayOffer(
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.authCustomerUrl}/v1/internal/loyalty/birthday-voucher/claim`,
      req,
      body: { userId: user.sub },
      correlationId,
      extraHeaders: {
        'x-user-id': user.sub,
        'x-internal-secret': this.config.internalServiceSecret,
        'x-correlation-id': correlationId,
      },
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (p) => stripStorefrontSensitiveFields(p));
  }

  // ---- Dynamic Hero Stage (0s Lag Dynamic Redis TTL + Admin Time-Travel Preview) ----

  @Get('home-stage')
  async getStorefrontHomeStage(
    @Query() query: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    let previewMode = false;
    if (isPreviewHomeStageQuery(query)) {
      if (hasValidHmacPreviewTokenFormat(query)) {
        previewMode = true;
      } else {
        const optionalUser =
          (await this.jwtVerifier.verifyRequestOptional(req)) ?? req.user ?? null;
        if (
          optionalUser &&
          Array.isArray(optionalUser.roles) &&
          ((!isMfaRequiredForRoles(optionalUser.roles) &&
            optionalUser.mfaRequired !== true) ||
            optionalUser.mfaVerified === true) &&
          optionalUser.roles.some((role) => ADMIN_PORTAL_ROLES.includes(role))
        ) {
          previewMode = true;
        }
      }
    }
    const internalHeaders = {
      'x-internal-secret': this.config.internalServiceSecret,
      'x-correlation-id': correlationId,
    };

    if (previewMode) {
      const qs = buildCanonicalQueryString(query);
      const upstream = await this.proxy.request({
        method: 'GET',
        url: `${this.config.paymentPromoServiceUrl}/internal/marketing/home-stage${qs ? `?${qs}` : ''}`,
        req,
        correlationId,
        timeoutMs: 5000,
        extraHeaders: internalHeaders,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Cache', 'BYPASS');
      res.setHeader('X-Cache-Key', 'storefront:home-stage:preview');
      if (upstream.ok) {
        const enriched = await this.vitrine.enrichHomeStageEnvelope(upstream.body, {
          correlationId,
          req,
          isPreview: true,
          previewQuery: query,
        });
        res.status(upstream.status).json(stripStorefrontSensitiveFields(enriched));
        return;
      }
      this.proxy.sendProxyResponse(res, upstream, (payload) =>
        stripStorefrontSensitiveFields(payload),
      );
      return;
    }

    const cachedRaw = await this.redis.getSafe(STOREFRONT_HOME_STAGE_CACHE_KEY);
    if (cachedRaw) {
      res.setHeader('X-Cache', 'HIT');
      res.setHeader('X-Cache-Key', STOREFRONT_HOME_STAGE_CACHE_KEY);
      res.setHeader('Cache-Control', 'public, max-age=1');
      res.status(HttpStatus.OK).type('application/json').send(cachedRaw);
      return;
    }

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/internal/marketing/home-stage`,
      req,
      correlationId,
      timeoutMs: 5000,
      extraHeaders: internalHeaders,
    });

    if (upstream.ok) {
      const enriched = await this.vitrine.enrichHomeStageEnvelope(upstream.body, {
        correlationId,
        req,
        isPreview: false,
      });
      const sanitized = stripStorefrontSensitiveFields(enriched);
      const root = asRecord(sanitized);
      const dataObj = asRecord(root?.data) ?? root;
      const nearestTransitionAt =
        typeof dataObj?.nearestTransitionAt === 'string'
          ? dataObj.nearestTransitionAt
          : typeof dataObj?.nearest_transition_at === 'string'
            ? dataObj.nearest_transition_at
            : null;
      const ttlSeconds = calculateHomeStageDynamicTtlSeconds(nearestTransitionAt);
      const serialized = JSON.stringify(sanitized);

      await this.redis.setSafe(STOREFRONT_HOME_STAGE_CACHE_KEY, serialized, ttlSeconds);

      res.setHeader('X-Cache', 'MISS');
      res.setHeader('X-Cache-Key', STOREFRONT_HOME_STAGE_CACHE_KEY);
      res.setHeader('X-Cache-TTL', String(ttlSeconds));
      res.setHeader('Cache-Control', `public, max-age=${ttlSeconds}`);
      res.status(upstream.status).type('application/json').send(serialized);
      return;
    }

    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Cache', 'MISS');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Post('home-stage/track')
  @HttpCode(HttpStatus.OK)
  async trackStorefrontHomeStage(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const parsed = HeroStageTrackEventSchema.safeParse(body);
    if (!parsed.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          parsed.error.issues[0]?.message ||
            'Dữ liệu ghi nhận tương tác Hero Stage không hợp lệ.',
          { issues: parsed.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy
      .request({
        method: 'POST',
        url: `${this.config.paymentPromoServiceUrl}/internal/marketing/home-stage/track`,
        body: parsed.data,
        correlationId,
        timeoutMs: 2500,
        disableRetry: true,
        extraHeaders: {
          'x-internal-secret': this.config.internalServiceSecret,
          'x-correlation-id': correlationId,
        },
      })
      .catch(() => null);

    const upstreamData = upstream?.ok
      ? asRecord(asRecord(upstream.body)?.data ?? upstream.body)
      : null;
    const recorded = upstreamData?.recorded === true;

    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).json({
      ...createApiResponse(
        {
          accepted: true as const,
          recorded,
        },
        { correlationId, service: this.config.serviceName },
      ),
      accepted: true,
    });
  }

  // ---- Public Storefront Brands & Brand Product Line Vitrine (No Auth Required) ----

  @Get('brands')
  async listStorefrontBrands(
    @Query() query: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const qs = buildCanonicalQueryString(query);
    const cacheKey = `storefront:brands:list:${qs || 'default'}`;

    const cachedRaw = await this.redis.getSafe(cacheKey);
    if (cachedRaw) {
      res.setHeader('X-Cache', 'HIT');
      res.setHeader('X-Cache-Key', cacheKey);
      res.setHeader('Cache-Control', `public, max-age=${STOREFRONT_BRAND_CACHE_TTL_SECONDS}`);
      res.status(HttpStatus.OK).type('application/json').send(cachedRaw);
      return;
    }

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/brands${qs ? `?${qs}` : ''}`,
      req,
      correlationId,
      extraHeaders: {
        'x-internal-secret': this.config.internalServiceSecret,
      },
    });

    if (upstream.ok) {
      const sanitized = stripStorefrontSensitiveFields(upstream.body);
      const serialized = JSON.stringify(sanitized);
      await this.redis.setSafe(
        cacheKey,
        serialized,
        STOREFRONT_BRAND_CACHE_TTL_SECONDS,
      );
      res.setHeader('X-Cache', 'MISS');
      res.setHeader('X-Cache-Key', cacheKey);
      res.setHeader('X-Cache-TTL', String(STOREFRONT_BRAND_CACHE_TTL_SECONDS));
      res.setHeader('Cache-Control', `public, max-age=${STOREFRONT_BRAND_CACHE_TTL_SECONDS}`);
      res.status(upstream.status).type('application/json').send(serialized);
      return;
    }

    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Cache', 'MISS');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Get('brands/:brandSlug/lines/:lineSlug')
  async getStorefrontBrandLineDetail(
    @Param('brandSlug') brandSlug: string,
    @Param('lineSlug') lineSlug: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    let upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/brands/${encodeURIComponent(brandSlug)}/lines/${encodeURIComponent(lineSlug)}`,
      req,
      correlationId,
      timeoutMs: 6000,
      extraHeaders: {
        'x-internal-secret': this.config.internalServiceSecret,
      },
    });

    if (!upstream.ok && upstream.status === HttpStatus.NOT_FOUND) {
      const canonicalLine = resolveCanonicalYaMeLineSlug(lineSlug);
      if (canonicalLine && canonicalLine !== lineSlug.trim().toLowerCase()) {
        upstream = await this.proxy.request({
          method: 'GET',
          url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/brands/${encodeURIComponent(brandSlug)}/lines/${encodeURIComponent(canonicalLine)}`,
          req,
          correlationId,
          timeoutMs: 6000,
          extraHeaders: {
            'x-internal-secret': this.config.internalServiceSecret,
          },
        });
      }
    }

    if (!upstream.ok) {
      res.setHeader('Cache-Control', 'no-store');
      this.proxy.sendProxyResponse(res, upstream, (payload) =>
        stripStorefrontSensitiveFields(payload),
      );
      return;
    }

    const enriched = await this.vitrine.enrichStorefrontBrandLineDetailEnvelope(
      upstream.body,
      correlationId,
    );
    res.setHeader('Cache-Control', 'public, max-age=10');
    res.status(upstream.status).json(stripStorefrontSensitiveFields(enriched));
  }

  @Get('brands/:brandSlug')
  async getStorefrontBrandBySlug(
    @Param('brandSlug') brandSlug: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const cacheKey = `storefront:brand:detail:${brandSlug.trim().toLowerCase()}`;

    const cachedRaw = await this.redis.getSafe(cacheKey);
    if (cachedRaw) {
      res.setHeader('X-Cache', 'HIT');
      res.setHeader('X-Cache-Key', cacheKey);
      res.setHeader('Cache-Control', `public, max-age=${STOREFRONT_BRAND_CACHE_TTL_SECONDS}`);
      res.status(HttpStatus.OK).type('application/json').send(cachedRaw);
      return;
    }

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/brands/${encodeURIComponent(brandSlug)}`,
      req,
      correlationId,
      extraHeaders: {
        'x-internal-secret': this.config.internalServiceSecret,
      },
    });

    if (upstream.ok) {
      const sanitized = stripStorefrontSensitiveFields(upstream.body);
      const serialized = JSON.stringify(sanitized);
      await this.redis.setSafe(
        cacheKey,
        serialized,
        STOREFRONT_BRAND_CACHE_TTL_SECONDS,
      );
      res.setHeader('X-Cache', 'MISS');
      res.setHeader('X-Cache-Key', cacheKey);
      res.setHeader('X-Cache-TTL', String(STOREFRONT_BRAND_CACHE_TTL_SECONDS));
      res.setHeader('Cache-Control', `public, max-age=${STOREFRONT_BRAND_CACHE_TTL_SECONDS}`);
      res.status(upstream.status).type('application/json').send(serialized);
      return;
    }

    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Cache', 'MISS');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  // ---- Shoppable Editorial CMS (Public Storefront) ----

  @Get('editorial')
  async listPublicEditorialArticles(
    @Query() query: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    await this.proxyPublicEditorialList(query, req, res);
  }

  @Get('editorial-articles')
  async listPublicEditorialArticlesAlias(
    @Query() query: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    await this.proxyPublicEditorialList(query, req, res);
  }

  @Get('editorial/:slug')
  async getPublicEditorialArticleBySlug(
    @Param('slug') slug: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    await this.proxyPublicEditorialBySlug(slug, req, res);
  }

  @Get('editorial-articles/:slug')
  async getPublicEditorialArticleBySlugAlias(
    @Param('slug') slug: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    await this.proxyPublicEditorialBySlug(slug, req, res);
  }

  private async proxyPublicEditorialList(
    query: Record<string, unknown>,
    req: AuthenticatedRequest,
    res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const qs = buildCanonicalQueryString({
      ...query,
      publicOnly: 'true',
    });
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.catalogLookbookUrl}/internal/catalog/editorial-articles${qs ? `?${qs}` : ''}`,
      req,
      correlationId,
      extraHeaders: {
        'x-internal-secret': this.config.internalServiceSecret,
      },
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  private async proxyPublicEditorialBySlug(
    slug: string,
    req: AuthenticatedRequest,
    res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.catalogLookbookUrl}/internal/catalog/editorial-articles/${encodeURIComponent(slug)}?publicOnly=true`,
      req,
      correlationId,
      extraHeaders: {
        'x-internal-secret': this.config.internalServiceSecret,
      },
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  // ---- Campaigns, Flash Sales, Promo Banners, Hotspots & Similar Products ----

  @Get('campaigns')
  async listPublicCampaigns(
    @Query() query: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/campaigns/public${qs ? `?${qs}` : ''}`,
      req,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Get('campaigns/:slug')
  async getPublicCampaignBySlug(
    @Param('slug') slug: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/campaigns/public/${encodeURIComponent(slug)}`,
      req,
      correlationId,
    });

    // If upstream returned 404 with ended/expired error metadata, convert to clean 200 ENDED payload
    if (!upstream.ok && upstream.status === HttpStatus.NOT_FOUND) {
      const root = asRecord(upstream.body);
      const errObj = asRecord(root?.error);
      const errCode = String(errObj?.code ?? root?.code ?? '').toUpperCase();
      const details = asRecord(errObj?.details);
      const detailStatus = String(details?.status ?? '').toUpperCase();
      if (
        errCode.includes('ENDED') ||
        errCode.includes('EXPIRED') ||
        ENDED_CAMPAIGN_STATUSES.has(detailStatus)
      ) {
        const endedEnvelope = sanitizeEndedCampaignPayload(
          { ...(details ?? {}), slug, status: 'ENDED' },
          slug,
          correlationId,
          this.config.serviceName,
        );
        res.setHeader('Cache-Control', 'no-store');
        res.status(HttpStatus.OK).json(endedEnvelope);
        return;
      }
    }

    if (upstream.ok) {
      const normalized = sanitizeEndedCampaignPayload(
        upstream.body,
        slug,
        correlationId,
        this.config.serviceName,
      );
      res.status(upstream.status).json(normalized);
      return;
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Get('flash-sales/active')
  async listActiveFlashSales(
    @Query() query: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/flash-sales/active${qs ? `?${qs}` : ''}`,
      req,
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Get('promo-banners/active')
  async listActivePromoBanners(
    @Query() query: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/promo-banners/active${qs ? `?${qs}` : ''}`,
      req,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Get('products/:slug/similar')
  async getSimilarProducts(
    @Param('slug') slug: string,
    @Query() query: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/products/${encodeURIComponent(slug)}/similar${qs ? `?${qs}` : ''}`,
      req,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  // ---- Back-in-Stock, Price-Drop, Attribution, Newsletter & Pixel CAPI ----

  @Post('alerts/back-in-stock')
  @HttpCode(HttpStatus.OK)
  async subscribeBackInStock(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const { user, headers } = await this.resolveOptionalCallerHeaders(
      req,
      correlationId,
    );

    const rawBody = asRecord(body) ?? {};
    const bodyEmail =
      typeof rawBody.email === 'string' && rawBody.email.trim().length > 0
        ? rawBody.email.trim()
        : undefined;
    const resolvedEmail = bodyEmail ?? user?.email;

    let sourceChannel: string | undefined;
    if (rawBody.sourceChannel !== undefined && rawBody.sourceChannel !== null) {
      if (
        typeof rawBody.sourceChannel !== 'string' ||
        rawBody.sourceChannel.trim().length === 0 ||
        rawBody.sourceChannel.trim().length > 64
      ) {
        res.setHeader('Cache-Control', 'no-store');
        res.status(HttpStatus.BAD_REQUEST).json(
          createApiErrorResponse(
            ErrorCode.VALIDATION_ERROR,
            'sourceChannel không hợp lệ (cần chuỗi từ 1 đến 64 ký tự).',
            undefined,
            { correlationId, service: this.config.serviceName },
          ),
        );
        return;
      }
      sourceChannel = rawBody.sourceChannel.trim();
    }

    const candidateBody: Record<string, unknown> = {
      ...rawBody,
      ...(resolvedEmail !== undefined ? { email: resolvedEmail } : {}),
    };

    const parsed = BackInStockSubscribeSchema.safeParse(candidateBody);
    if (!parsed.success) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          parsed.error.issues[0]?.message ||
            'Thông tin đăng ký nhận thông báo có hàng lại chưa hợp lệ.',
          { issues: parsed.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.notifyReviewServiceUrl}/v1/alerts/back-in-stock`,
      req,
      body: {
        ...parsed.data,
        ...(sourceChannel ? { sourceChannel } : {}),
        userId: user ? user.sub : null,
      },
      correlationId,
      extraHeaders: headers,
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) => {
      const harnessRedacted = redactRestrictedFields(payload, [Role.CUSTOMER]);
      const layer5Redacted = redactBffLayer5Fields(harnessRedacted, [Role.CUSTOMER]);
      return stripStorefrontSensitiveFields(layer5Redacted);
    });
  }

  @Post('alerts/price-drop')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard)
  async subscribePriceDrop(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const parsed = PriceDropSubscribeSchema.safeParse(body);
    if (!parsed.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          parsed.error.issues[0]?.message ||
            'Thông tin đăng ký nhận thông báo giảm giá chưa hợp lệ.',
          { issues: parsed.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    delete req.headers['x-user-id'];
    delete req.headers['x-actor-roles'];
    delete req.headers['x-supplier-id'];
    delete req.headers['x-internal-secret'];

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.notifyReviewServiceUrl}/v1/alerts/price-drop`,
      req,
      body: {
        ...parsed.data,
        userId: user.sub,
        email: parsed.data.email ?? user.email,
      },
      correlationId,
      extraHeaders: {
        'x-user-id': user.sub,
        'x-user-email': user.email,
        'x-actor-roles': user.roles.join(','),
        'x-correlation-id': correlationId,
      },
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Post('attribution/track')
  @HttpCode(HttpStatus.OK)
  async trackAttribution(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const parsed = TrackAttributionSchema.safeParse(body);
    if (!parsed.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          parsed.error.issues[0]?.message || 'Dữ liệu ghi nhận UTM / Affiliate không hợp lệ.',
          { issues: parsed.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const { user, headers } = await this.resolveOptionalCallerHeaders(
      req,
      correlationId,
    );
    const clientIp = this.proxy.extractClientIp(req);
    const userAgent =
      typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : '';
    const visitorHash =
      parsed.data.visitorHash ||
      sha256Hex(`${clientIp}|${userAgent}|${headers['x-guest-session-id'] ?? ''}`).slice(
        0,
        32,
      );

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/v1/attribution/track`,
      req,
      body: {
        ...parsed.data,
        visitorHash,
        ...(user ? { userId: user.sub } : {}),
      },
      correlationId,
      extraHeaders: headers,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Post('newsletter')
  @HttpCode(HttpStatus.OK)
  async subscribeNewsletter(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const parsed = NewsletterSubscribeSchema.safeParse(body);
    if (!parsed.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          parsed.error.issues[0]?.message || 'Địa chỉ email đăng ký nhận bản tin chưa hợp lệ.',
          { issues: parsed.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.notifyReviewServiceUrl}/v1/newsletter/subscribe`,
      req,
      body: parsed.data,
      correlationId,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Post('events/pixel')
  @HttpCode(HttpStatus.OK)
  async ingestPixelEvent(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const parsed = PixelEventSchema.safeParse(body);
    if (!parsed.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          parsed.error.issues[0]?.message || 'Sự kiện Pixel CAPI không hợp lệ.',
          { issues: parsed.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const event = parsed.data;
    const dedupeKey = `bff:pixel:dedupe:${event.eventId}`;
    const alreadySeen = await this.checkAndMarkPixelEventSeen(dedupeKey);

    if (alreadySeen) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.OK).json(
        createApiResponse(
          {
            accepted: true,
            deduplicated: true,
            eventId: event.eventId,
            eventName: event.eventName,
            channels: {
              ga4: { normalized: false, deduplicated: true },
              metaCapi: { normalized: false, deduplicated: true },
              tiktokEvents: { normalized: false, deduplicated: true },
            },
          },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const { user } = await this.resolveOptionalCallerHeaders(req, correlationId);
    const clientIp = this.proxy.extractClientIp(req);
    const userAgent =
      typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : '';
    const hashedEmail = user?.email
      ? sha256Hex(user.email.trim().toLowerCase())
      : undefined;
    const hashedVisitor =
      event.visitorHash || sha256Hex(`${clientIp}|${userAgent}`).slice(0, 32);
    const eventTimeMs = event.eventTime ? Date.parse(event.eventTime) : Date.now();
    const resolvedTimeMs = Number.isFinite(eventTimeMs) ? eventTimeMs : Date.now();
    const eventTimeSec = Math.floor(resolvedTimeMs / 1000);
    const isoTimestamp = new Date(resolvedTimeMs).toISOString();
    const productIds = event.productIds ?? [];
    const valueVnd = event.valueVnd ?? 0;

    const ga4EventName =
      GA4_EVENT_NAME_MAP[event.eventName] ??
      event.eventName
        .replace(/([a-z])([A-Z])/g, '$1_$2')
        .toLowerCase()
        .replace(/[^a-z0-9_]/g, '_');

    const normalizedChannels = {
      ga4: {
        normalized: true,
        eventName: ga4EventName,
        clientId: hashedVisitor,
        params: {
          event_id: event.eventId,
          currency: event.currency,
          value: valueVnd,
          ...(event.orderCode ? { transaction_id: event.orderCode } : {}),
          ...(event.pageUrl ? { page_location: event.pageUrl } : {}),
          ...(event.utmSource ? { utm_source: event.utmSource } : {}),
          ...(event.utmCampaign ? { utm_campaign: event.utmCampaign } : {}),
          items: productIds.map((itemId) => ({ item_id: itemId })),
        },
      },
      metaCapi: {
        normalized: true,
        event_name: event.eventName,
        event_id: event.eventId,
        event_time: eventTimeSec,
        action_source: 'website',
        ...(event.pageUrl ? { event_source_url: event.pageUrl } : {}),
        user_data: {
          external_id: hashedVisitor,
          ...(hashedEmail ? { em: [hashedEmail] } : {}),
          client_user_agent: userAgent || undefined,
        },
        custom_data: {
          currency: event.currency,
          value: valueVnd,
          content_ids: productIds,
          content_type: 'product',
          ...(event.orderCode ? { order_id: event.orderCode } : {}),
        },
      },
      tiktokEvents: {
        normalized: true,
        event: event.eventName,
        event_id: event.eventId,
        timestamp: isoTimestamp,
        context: {
          page: { url: event.pageUrl ?? this.config.storefrontUrl },
          user: {
            external_id: hashedVisitor,
            ...(hashedEmail ? { email: hashedEmail } : {}),
          },
          user_agent: userAgent || undefined,
        },
        properties: {
          currency: event.currency,
          value: valueVnd,
          ...(event.orderCode ? { order_id: event.orderCode } : {}),
          contents: productIds.map((contentId) => ({
            content_id: contentId,
            content_type: 'product',
          })),
        },
      },
    };

    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).json(
      createApiResponse(
        {
          accepted: true,
          deduplicated: false,
          eventId: event.eventId,
          eventName: event.eventName,
          receivedAt: isoTimestamp,
          channels: normalizedChannels,
        },
        { correlationId, service: this.config.serviceName },
      ),
    );
  }

  // ---- 3 Social Product Feeds (Google Shopping XML / Meta CSV / TikTok JSON) ----

  @Get('feeds/google-shopping.xml')
  async getGoogleShoppingXmlFeed(
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const items = await this.loadNormalizedActiveFeedItems(req, correlationId);
    const baseUrl = this.config.storefrontUrl.replace(/\/+$/, '');

    const itemNodes = items
      .map((item) => {
        const lines: string[] = [
          '    <item>',
          `      <g:id>${escapeXml(item.id)}</g:id>`,
          `      <g:item_group_id>${escapeXml(item.itemGroupId)}</g:item_group_id>`,
          `      <g:title>${escapeXml(item.title)}</g:title>`,
          `      <g:description>${escapeXml(item.description)}</g:description>`,
          `      <g:link>${escapeXml(item.link)}</g:link>`,
          ...(item.imageLink
            ? [`      <g:image_link>${escapeXml(item.imageLink)}</g:image_link>`]
            : []),
          `      <g:availability>${escapeXml(item.availability)}</g:availability>`,
          `      <g:price>${escapeXml(item.priceFormatted)}</g:price>`,
        ];
        if (item.salePriceFormatted) {
          lines.push(
            `      <g:sale_price>${escapeXml(item.salePriceFormatted)}</g:sale_price>`,
          );
        }
        lines.push(
          `      <g:brand>${escapeXml(item.brand)}</g:brand>`,
          `      <g:mpn>${escapeXml(item.mpn)}</g:mpn>`,
          `      <g:condition>${escapeXml(item.condition)}</g:condition>`,
        );
        if (item.color) {
          lines.push(`      <g:color>${escapeXml(item.color)}</g:color>`);
        }
        if (item.sizeCode) {
          lines.push(`      <g:size>${escapeXml(item.sizeCode)}</g:size>`);
        }
        lines.push('    </item>');
        return lines.join('\n');
      })
      .join('\n');

    const xml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">',
      '  <channel>',
      '    <title>TryVibe Fashion Store — Google Shopping Feed</title>',
      `    <link>${escapeXml(baseUrl)}</link>`,
      '    <description>Tuyển chọn thiết kế lụa tơ tằm và linen hữu cơ may sẵn cao cấp từ TryVibe Fashion Store.</description>',
      ...(itemNodes ? [itemNodes] : []),
      '  </channel>',
      '</rss>',
    ].join('\n');

    res.setHeader('Cache-Control', 'public, max-age=60');
    res.status(HttpStatus.OK).type('application/xml; charset=utf-8').send(xml);
  }

  @Get('feeds/meta-catalog.csv')
  async getMetaCatalogCsvFeed(
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const items = await this.loadNormalizedActiveFeedItems(req, correlationId);

    const header =
      'id,title,description,availability,condition,price,link,image_link,brand,sale_price,item_group_id';
    const rows = items.map((item) =>
      [
        item.id,
        item.title,
        item.description,
        item.availability,
        item.condition,
        item.priceFormatted,
        item.link,
        item.imageLink ?? '',
        item.brand,
        item.salePriceFormatted ?? '',
        item.itemGroupId,
      ]
        .map(escapeCsvField)
        .join(','),
    );

    const csv = [header, ...rows].join('\r\n');
    res.setHeader('Cache-Control', 'public, max-age=60');
    res.setHeader('Content-Disposition', 'inline; filename="tryvibe-meta-catalog.csv"');
    res.status(HttpStatus.OK).type('text/csv; charset=utf-8').send(csv);
  }

  @Get('feeds/tiktok-catalog.json')
  async getTikTokCatalogJsonFeed(
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const items = await this.loadNormalizedActiveFeedItems(req, correlationId);

    const payload = stripStorefrontSensitiveFields({
      generatedAt: new Date().toISOString(),
      totalActiveProducts: items.length,
      currency: 'VND' as const,
      items,
    });

    res.setHeader('Cache-Control', 'public, max-age=60');
    res.status(HttpStatus.OK).type('application/json; charset=utf-8').json(payload);
  }

  private async checkAndMarkPixelEventSeen(dedupeKey: string): Promise<boolean> {
    const nowMs = Date.now();

    // 1. Check in-memory map first (fast path + works when Redis is unavailable)
    const memExpiry = this.pixelDedupeMemory.get(dedupeKey);
    if (memExpiry !== undefined && memExpiry > nowMs) {
      return true;
    }

    // 2. Check Redis (cross-instance deduplication)
    const redisVal = await this.redis.getSafe(dedupeKey);
    if (redisVal !== null) {
      this.pixelDedupeMemory.set(dedupeKey, nowMs + PIXEL_DEDUPE_TTL_SECONDS * 1000);
      return true;
    }

    // 3. Record in Redis + bounded memory map
    await this.redis.setSafe(dedupeKey, '1', PIXEL_DEDUPE_TTL_SECONDS);
    this.pixelDedupeMemory.set(dedupeKey, nowMs + PIXEL_DEDUPE_TTL_SECONDS * 1000);

    if (this.pixelDedupeMemory.size > PIXEL_DEDUPE_MEMORY_CAP) {
      for (const [key, exp] of this.pixelDedupeMemory.entries()) {
        if (exp <= nowMs) {
          this.pixelDedupeMemory.delete(key);
        }
      }
      if (this.pixelDedupeMemory.size > PIXEL_DEDUPE_MEMORY_CAP) {
        const oldestKey = this.pixelDedupeMemory.keys().next().value;
        if (oldestKey) {
          this.pixelDedupeMemory.delete(oldestKey);
        }
      }
    }

    return false;
  }

  private async loadNormalizedActiveFeedItems(
    req: AuthenticatedRequest,
    correlationId: string,
  ): Promise<NormalizedFeedItem[]> {
    const internalHeaders = {
      'x-internal-secret': this.config.internalServiceSecret,
      'x-correlation-id': correlationId,
    };

    const [catalogFeedRes, flashSalesRes] = await Promise.all([
      this.proxy.request({
        method: 'GET',
        url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/feeds/products`,
        req,
        correlationId,
        timeoutMs: 6000,
        extraHeaders: internalHeaders,
      }),
      this.proxy
        .request({
          method: 'GET',
          url: `${this.config.paymentPromoServiceUrl}/v1/flash-sales/active`,
          correlationId,
          timeoutMs: 3500,
          extraHeaders: internalHeaders,
        })
        .catch(() => null),
    ]);

    let rawCatalogEntries: Record<string, unknown>[] = [];
    if (catalogFeedRes.ok) {
      rawCatalogEntries = extractList(catalogFeedRes.body);
    } else {
      const fallbackRes = await this.proxy
        .request({
          method: 'GET',
          url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/products?pageSize=200`,
          req,
          correlationId,
          timeoutMs: 6000,
        })
        .catch(() => null);
      if (fallbackRes?.ok) {
        rawCatalogEntries = extractList(fallbackRes.body);
      }
    }

    // Build active Flash Sale overlay maps (by skuId, skuCode, and productId)
    const flashBySkuId = new Map<string, FlashSaleOverlay>();
    const flashBySkuCode = new Map<string, FlashSaleOverlay>();
    const flashByProductId = new Map<string, FlashSaleOverlay>();
    const nowMs = Date.now();

    if (flashSalesRes?.ok) {
      const events = extractList(flashSalesRes.body);
      for (const ev of events) {
        const evStatus = String(ev.status ?? 'ACTIVE').trim().toUpperCase();
        if (evStatus !== 'ACTIVE') continue;
        const startsMs = typeof ev.startsAt === 'string' ? Date.parse(ev.startsAt) : Number.NaN;
        const endsMs = typeof ev.endsAt === 'string' ? Date.parse(ev.endsAt) : Number.NaN;
        if (Number.isFinite(startsMs) && startsMs > nowMs) continue;
        if (Number.isFinite(endsMs) && endsMs <= nowMs) continue;

        const endsAt = typeof ev.endsAt === 'string' ? ev.endsAt : null;
        const evItems = Array.isArray(ev.items) ? ev.items : [];
        for (const rawItem of evItems) {
          const item = asRecord(rawItem);
          if (!item) continue;
          const flashPriceVnd = toOptionalPositiveInt(
            item.flashPriceVnd ?? item.flash_price_vnd,
          );
          if (!flashPriceVnd) continue;
          const quota = toSafeNonNegInt(item.flashQuota ?? item.flash_quota, 0);
          const sold = toSafeNonNegInt(item.flashSold ?? item.flash_sold, 0);
          const remaining =
            item.remainingQuota !== undefined
              ? toSafeNonNegInt(item.remainingQuota, 0)
              : Math.max(0, quota - sold);
          if (quota > 0 && remaining <= 0) continue;

          const overlay: FlashSaleOverlay = {
            flashPriceVnd,
            endsAt,
            remainingQuota: remaining,
          };

          const skuId = typeof item.skuId === 'string' ? item.skuId.trim() : '';
          const skuCode =
            typeof item.skuCode === 'string' ? item.skuCode.trim().toUpperCase() : '';
          const productId =
            typeof item.productId === 'string' ? item.productId.trim() : '';

          if (skuId) {
            const prev = flashBySkuId.get(skuId);
            if (!prev || overlay.flashPriceVnd < prev.flashPriceVnd) {
              flashBySkuId.set(skuId, overlay);
            }
          }
          if (skuCode) {
            const prev = flashBySkuCode.get(skuCode);
            if (!prev || overlay.flashPriceVnd < prev.flashPriceVnd) {
              flashBySkuCode.set(skuCode, overlay);
            }
          }
          if (productId) {
            const prev = flashByProductId.get(productId);
            if (!prev || overlay.flashPriceVnd < prev.flashPriceVnd) {
              flashByProductId.set(productId, overlay);
            }
          }
        }
      }
    }

    // Flatten active catalog products/variants (strictly skipping any draft/archived/inactive records)
    interface CandidateRow {
      skuId: string;
      skuCode: string;
      productId: string;
      slug: string;
      title: string;
      description: string;
      imageRaw: unknown;
      priceVnd: number;
      catalogSalePriceVnd: number | null;
      catalogQty: number | null;
      brand: string;
      category: string;
      color: string | null;
      colorFamily: string | null;
      sizeCode: string | null;
    }

    const candidates: CandidateRow[] = [];

    for (const rawEntry of rawCatalogEntries) {
      const sanitizedEntry = stripStorefrontSensitiveFields(rawEntry);
      if (!isRecordActiveForFeed(sanitizedEntry)) {
        continue;
      }

      const productId = String(
        sanitizedEntry.productId ?? sanitizedEntry.itemGroupId ?? sanitizedEntry.id ?? '',
      ).trim();
      const slug = String(
        sanitizedEntry.productSlug ?? sanitizedEntry.slug ?? productId,
      ).trim();
      const baseTitle = String(
        sanitizedEntry.title ?? sanitizedEntry.name ?? sanitizedEntry.productName ?? 'TryVibe Fashion Store',
      ).trim();
      const baseDescription = String(
        sanitizedEntry.seoDescription ??
          sanitizedEntry.description ??
          sanitizedEntry.subtitle ??
          baseTitle,
      ).trim();
      const brand = String(sanitizedEntry.brand ?? 'TryVibe Fashion Store').trim() || 'TryVibe Fashion Store';
      const category = String(
        sanitizedEntry.categoryName ??
          sanitizedEntry.category ??
          sanitizedEntry.categorySlug ??
          'TryVibe Fashion Store',
      ).trim();

      const nestedVariants = Array.isArray(sanitizedEntry.variants)
        ? sanitizedEntry.variants
        : Array.isArray(sanitizedEntry.skus)
          ? sanitizedEntry.skus
          : null;

      if (nestedVariants && nestedVariants.length > 0) {
        for (const rawVariant of nestedVariants) {
          const variant = asRecord(rawVariant);
          if (!variant || !isRecordActiveForFeed(variant)) {
            continue;
          }
          const skuId = String(variant.skuId ?? variant.id ?? '').trim();
          const skuCode = String(
            variant.skuCode ?? variant.mpn ?? skuId ?? productId,
          ).trim();
          if (!skuId && !skuCode) continue;

          const color =
            typeof variant.colorName === 'string' && variant.colorName.trim()
              ? variant.colorName.trim()
              : typeof variant.color === 'string' && variant.color.trim()
                ? variant.color.trim()
                : null;
          const sizeCode =
            typeof variant.sizeCode === 'string' && variant.sizeCode.trim()
              ? variant.sizeCode.trim()
              : typeof variant.size === 'string' && variant.size.trim()
                ? variant.size.trim()
                : null;
          const colorFamily =
            typeof variant.colorFamily === 'string' && variant.colorFamily.trim()
              ? variant.colorFamily.trim()
              : typeof sanitizedEntry.colorFamily === 'string' &&
                  sanitizedEntry.colorFamily.trim()
                ? sanitizedEntry.colorFamily.trim()
                : null;

          const variantSuffix = [color, sizeCode].filter(Boolean).join(' / ');
          const title = variantSuffix ? `${baseTitle} (${variantSuffix})` : baseTitle;
          const regularPriceVnd = toSafeNonNegInt(
            variant.priceVnd ??
              variant.originalPriceVnd ??
              variant.basePriceVnd ??
              sanitizedEntry.priceVnd ??
              sanitizedEntry.basePriceVnd ??
              sanitizedEntry.minPriceVnd,
            0,
          );
          const catalogSaleVnd = toOptionalPositiveInt(
            variant.salePriceVnd ?? sanitizedEntry.salePriceVnd,
          );
          const rawQty =
            variant.availableQty ?? variant.stockQty ?? variant.quantityAvailable;

          candidates.push({
            skuId: skuId || skuCode,
            skuCode: skuCode || skuId,
            productId: productId || skuId,
            slug: slug || skuId,
            title,
            description: baseDescription,
            imageRaw: extractPrimaryImageUrl(variant, sanitizedEntry),
            priceVnd: regularPriceVnd,
            catalogSalePriceVnd:
              catalogSaleVnd !== null && catalogSaleVnd < regularPriceVnd
                ? catalogSaleVnd
                : null,
            catalogQty:
              rawQty !== undefined && rawQty !== null
                ? toSafeNonNegInt(rawQty, 0)
                : null,
            brand,
            category,
            color,
            colorFamily,
            sizeCode,
          });
        }
        continue;
      }

      // Flat feed item (already per-SKU or per-product from /v1/catalog/feeds/products)
      const skuId = String(
        sanitizedEntry.skuId ?? sanitizedEntry.id ?? productId,
      ).trim();
      const skuCode = String(
        sanitizedEntry.skuCode ?? sanitizedEntry.mpn ?? skuId,
      ).trim();
      if (!skuId) continue;

      const regularPriceVnd = toSafeNonNegInt(
        sanitizedEntry.priceVnd ??
          sanitizedEntry.originalPriceVnd ??
          sanitizedEntry.basePriceVnd ??
          sanitizedEntry.minPriceVnd,
        0,
      );
      const catalogSaleVnd = toOptionalPositiveInt(
        sanitizedEntry.salePriceVnd ?? sanitizedEntry.sale_price_vnd,
      );
      const rawQty =
        sanitizedEntry.availableQty ??
        sanitizedEntry.stockQty ??
        sanitizedEntry.quantityAvailable;
      const availabilityHint = String(sanitizedEntry.availability ?? '')
        .trim()
        .toLowerCase();
      const inferredQty =
        rawQty !== undefined && rawQty !== null
          ? toSafeNonNegInt(rawQty, 0)
          : availabilityHint === 'in_stock' || availabilityHint === 'in stock'
            ? 1
            : availabilityHint === 'out_of_stock' || availabilityHint === 'out of stock'
              ? 0
              : null;

      candidates.push({
        skuId,
        skuCode,
        productId: productId || skuId,
        slug: slug || skuId,
        title: baseTitle,
        description: baseDescription,
        imageRaw: extractPrimaryImageUrl(sanitizedEntry, null),
        priceVnd: regularPriceVnd,
        catalogSalePriceVnd:
          catalogSaleVnd !== null && catalogSaleVnd < regularPriceVnd
            ? catalogSaleVnd
            : null,
        catalogQty: inferredQty,
        brand,
        category,
        color:
          typeof sanitizedEntry.color === 'string'
            ? sanitizedEntry.color
            : typeof sanitizedEntry.colorName === 'string'
              ? sanitizedEntry.colorName
              : null,
        colorFamily:
          typeof sanitizedEntry.colorFamily === 'string'
            ? sanitizedEntry.colorFamily
            : null,
        sizeCode:
          typeof sanitizedEntry.sizeCode === 'string'
            ? sanitizedEntry.sizeCode
            : typeof sanitizedEntry.size === 'string'
              ? sanitizedEntry.size
              : null,
      });
    }

    // Batch-fetch live stock from inventory service (graceful fallback on unavailable)
    const liveStockBySkuId = new Map<string, number>();
    const uniqueSkuIds = Array.from(
      new Set(candidates.map((c) => c.skuId).filter(Boolean)),
    );
    if (uniqueSkuIds.length > 0) {
      const invRes = await this.proxy
        .request({
          method: 'POST',
          url: `${this.config.inventoryServiceUrl}/v1/inventory/availability/batch`,
          body: { skuIds: uniqueSkuIds },
          correlationId,
          timeoutMs: 3500,
          extraHeaders: internalHeaders,
        })
        .catch(() => null);

      if (invRes?.ok) {
        const invList = extractList(invRes.body);
        for (const row of invList) {
          const sid = String(row.skuId ?? row.sku_id ?? row.id ?? '').trim();
          if (!sid) continue;
          const qty = toSafeNonNegInt(
            row.availableQty ?? row.available_qty ?? row.available ?? row.totalAvailable,
            0,
          );
          liveStockBySkuId.set(sid, qty);
        }
        const invData = asRecord(asRecord(invRes.body)?.data ?? invRes.body);
        if (invData && !Array.isArray(invData) && invList.length === 0) {
          for (const [sid, val] of Object.entries(invData)) {
            if (typeof val === 'number') {
              liveStockBySkuId.set(sid, Math.max(0, Math.round(val)));
            } else {
              const vRec = asRecord(val);
              if (vRec) {
                liveStockBySkuId.set(
                  sid,
                  toSafeNonNegInt(
                    vRec.availableQty ?? vRec.available_qty ?? vRec.available,
                    0,
                  ),
                );
              }
            }
          }
        }
      }
    }

    const storefrontBase = this.config.storefrontUrl.replace(/\/+$/, '');
    const minioBase = this.config.minioPublicUrl.replace(/\/+$/, '');

    return candidates.map((row) => {
      const flashOverlay =
        flashBySkuId.get(row.skuId) ??
        flashBySkuCode.get(row.skuCode.toUpperCase()) ??
        flashByProductId.get(row.productId) ??
        null;

      let effectiveSalePriceVnd = row.catalogSalePriceVnd;
      let flashSaleActive = false;
      let flashSaleEndsAt: string | null = null;

      if (flashOverlay && flashOverlay.flashPriceVnd < row.priceVnd) {
        if (
          effectiveSalePriceVnd === null ||
          flashOverlay.flashPriceVnd < effectiveSalePriceVnd
        ) {
          effectiveSalePriceVnd = flashOverlay.flashPriceVnd;
          flashSaleActive = true;
          flashSaleEndsAt = flashOverlay.endsAt;
        }
      }

      const availableQty = liveStockBySkuId.has(row.skuId)
        ? (liveStockBySkuId.get(row.skuId) ?? 0)
        : (row.catalogQty ?? 1);
      const availability: 'in_stock' | 'out_of_stock' =
        availableQty > 0 ? 'in_stock' : 'out_of_stock';

      const imageLink = resolveOptionalAbsoluteUrl(row.imageRaw, minioBase);
      const link = `${storefrontBase}/san-pham/${encodeURIComponent(row.slug)}`;

      return {
        id: row.skuCode || row.skuId,
        itemGroupId: row.productId,
        skuId: row.skuId,
        skuCode: row.skuCode,
        mpn: row.skuCode,
        title: row.title,
        description: row.description,
        link,
        imageLink,
        availability,
        availableQty,
        condition: 'new',
        priceVnd: row.priceVnd,
        salePriceVnd: effectiveSalePriceVnd,
        priceFormatted: `${row.priceVnd} VND`,
        salePriceFormatted:
          effectiveSalePriceVnd !== null ? `${effectiveSalePriceVnd} VND` : null,
        currency: 'VND',
        brand: row.brand,
        category: row.category,
        color: row.color,
        colorFamily: row.colorFamily,
        sizeCode: row.sizeCode,
        flashSaleActive,
        flashSaleEndsAt,
      };
    });
  }
}

// ============================================================================
// 2. Customer Stage 8 Authenticated Growth Controller
//    Wishlist, Loyalty Wallet, Referral, Channel Preferences & 1-Click Reorder
// ============================================================================

@Controller('bff/v1/customers/me')
@UseGuards(JwtAuthGuard)
export class CustomerStage8GrowthController {
  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
  ) {}

  private buildVerifiedCustomerHeaders(
    req: AuthenticatedRequest,
    user: JwtAccessPayload,
    correlationId: string,
  ): Record<string, string> {
    delete req.headers['x-user-id'];
    delete req.headers['x-actor-roles'];
    delete req.headers['x-supplier-id'];
    delete req.headers['x-internal-secret'];
    return {
      'x-user-id': user.sub,
      'x-user-email': user.email,
      'x-actor-roles': user.roles.join(','),
      'x-loyalty-tier': user.loyaltyTier,
      'x-internal-secret': this.config.internalServiceSecret,
      'x-correlation-id': correlationId,
    };
  }

  @Get('wishlist')
  async listMyWishlist(
    @Query() query: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.authCustomerUrl}/v1/customers/${encodeURIComponent(user.sub)}/wishlist${qs ? `?${qs}` : ''}`,
      req,
      correlationId,
      extraHeaders: this.buildVerifiedCustomerHeaders(req, user, correlationId),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Post('wishlist')
  async addMyWishlistItem(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const parsed = AddWishlistItemSchema.safeParse(body);
    if (!parsed.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          parsed.error.issues[0]?.message || 'Dữ liệu thêm sản phẩm yêu thích không hợp lệ.',
          { issues: parsed.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.authCustomerUrl}/v1/customers/${encodeURIComponent(user.sub)}/wishlist`,
      req,
      body: {
        ...parsed.data,
        userId: user.sub,
      },
      correlationId,
      extraHeaders: this.buildVerifiedCustomerHeaders(req, user, correlationId),
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Delete('wishlist/:productId')
  async removeMyWishlistItem(
    @Param('productId') productId: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'DELETE',
      url: `${this.config.upstreams.authCustomerUrl}/v1/customers/${encodeURIComponent(user.sub)}/wishlist/${encodeURIComponent(productId)}`,
      req,
      correlationId,
      extraHeaders: this.buildVerifiedCustomerHeaders(req, user, correlationId),
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Get('loyalty')
  async getMyLoyaltyWallet(
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const headers = this.buildVerifiedCustomerHeaders(req, user, correlationId);
    const [upstream, offerRes] = await Promise.all([
      this.proxy.request({
        method: 'GET',
        url: `${this.config.upstreams.authCustomerUrl}/v1/customers/${encodeURIComponent(user.sub)}/loyalty`,
        req,
        correlationId,
        extraHeaders: headers,
      }),
      this.proxy
        .request({
          method: 'GET',
          url: `${this.config.paymentPromoServiceUrl}/v1/promotions/internal/offer-wallet/${encodeURIComponent(user.sub)}`,
          req,
          correlationId,
          timeoutMs: 3000,
          extraHeaders: headers,
        })
        .catch(() => null),
    ]);
    res.setHeader('Cache-Control', 'no-store');
    if (!upstream.ok) {
      this.proxy.sendProxyResponse(res, upstream, (payload) =>
        stripStorefrontSensitiveFields(payload),
      );
      return;
    }
    const vouchers = offerRes?.ok ? extractList(offerRes.body) : [];
    this.proxy.sendProxyResponse(res, upstream, (payload) => {
      const cleaned = stripStorefrontSensitiveFields(payload);
      const root = asRecord(cleaned);
      const dataObj = asRecord(root?.data);
      if (root && dataObj) {
        return {
          ...root,
          data: {
            ...dataObj,
            offerWallet: vouchers,
            vouchers,
            availableVouchers: vouchers.filter(
              (v) => String(v.status ?? '').toUpperCase() === 'AVAILABLE',
            ),
          },
        };
      }
      return cleaned;
    });
  }

  @Get('referral')
  async getMyReferralInfo(
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.authCustomerUrl}/v1/customers/${encodeURIComponent(user.sub)}/referral`,
      req,
      correlationId,
      extraHeaders: this.buildVerifiedCustomerHeaders(req, user, correlationId),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Get('preferences')
  async getMyChannelPreferences(
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.notifyReviewServiceUrl}/v1/customers/${encodeURIComponent(user.sub)}/preferences`,
      req,
      correlationId,
      extraHeaders: this.buildVerifiedCustomerHeaders(req, user, correlationId),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Put('preferences')
  async updateMyChannelPreferences(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const parsed = CustomerChannelPreferencesSchema.safeParse(body);
    if (!parsed.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          parsed.error.issues[0]?.message ||
            'Cấu hình tùy chọn nhận tin & giờ yên tĩnh chưa hợp lệ.',
          { issues: parsed.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'PUT',
      url: `${this.config.notifyReviewServiceUrl}/v1/customers/${encodeURIComponent(user.sub)}/preferences`,
      req,
      body: {
        ...parsed.data,
        userId: user.sub,
      },
      correlationId,
      extraHeaders: this.buildVerifiedCustomerHeaders(req, user, correlationId),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Post('orders/:code/reorder')
  @HttpCode(HttpStatus.OK)
  async reorderMyOrder(
    @Param('code') code: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(code)}/reorder`,
      req,
      body: {
        ...bodyObj,
        userId: user.sub,
      },
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildVerifiedCustomerHeaders(req, user, correlationId),
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }
}

// ============================================================================
// 3. Public Social Product Feeds Alias Controller (`/bff/v1/feeds/*`)
// ============================================================================

@Controller('bff/v1/feeds')
export class StorefrontStage8FeedsAliasController {
  private readonly delegate: StorefrontStage8GrowthController;

  constructor(
    @Inject(BFF_CONFIG_TOKEN) config: BffConfig,
    @Inject(HttpProxyService) proxy: HttpProxyService,
    @Inject(BffRedisService) redis: BffRedisService,
    @Inject(JwtVerifierService) jwtVerifier: JwtVerifierService,
  ) {
    this.delegate = new StorefrontStage8GrowthController(
      config,
      proxy,
      redis,
      jwtVerifier,
    );
  }

  @Get('google-shopping.xml')
  async getGoogleShoppingXmlFeedAlias(
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    await this.delegate.getGoogleShoppingXmlFeed(req, res);
  }

  @Get('meta-catalog.csv')
  async getMetaCatalogCsvFeedAlias(
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    await this.delegate.getMetaCatalogCsvFeed(req, res);
  }

  @Get('tiktok-catalog.json')
  async getTikTokCatalogJsonFeedAlias(
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    await this.delegate.getTikTokCatalogJsonFeed(req, res);
  }
}
