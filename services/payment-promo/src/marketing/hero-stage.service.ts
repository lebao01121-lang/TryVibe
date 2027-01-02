import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { HttpStatus, Inject, Injectable, Optional } from '@nestjs/common';
import { z } from 'zod';
import {
  ErrorCode,
  HERO_AUTO_SLIDE_DEFAULT_MS,
  HERO_AUTO_SLIDE_MAX_MS,
  HERO_AUTO_SLIDE_MIN_MS,
  HeroCategoryPillLabelSchema,
  HeroFeaturedLineItemSchema,
  HeroStageDisplayModeSchema,
  HeroStageTrackEventSchema,
  HeroTargetScopeSchema,
  normalizeHeroDisplayMode,
  SafeOptionalCtaUrlSchema,
  toIso,
  toIsoNullable,
  type CampaignLiveHighlightsDto,
  type HeroCarouselSlideDto,
  type HeroFeaturedLineItem,
  type HeroStageMetricsSummary,
  type HeroStageTrackEventType,
  type HeroTargetScope,
  type TrendingShowcaseItemDto,
} from '@atelier/contracts';
import { PaymentApiException } from '../common/payment-api.exception';
import {
  DEV_DEFAULT_SECRETS,
  isProductionRuntime,
  PAYMENT_CONFIG_TOKEN,
  type PaymentPromoConfig,
} from '../config/env';
import { PaymentDbService } from '../db/payment-db.service';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const DEFAULT_FALLBACK_HERO_SLOT_ID = '83000000-0000-4000-8000-000000000001';

export type {
  HeroFeaturedLineItem,
  HeroStageMetricsSummary,
  HeroStageTrackEventType,
  HeroTargetScope,
};
export type HeroSlotKind = 'CAMPAIGN_TAKEOVER' | 'DEFAULT_FALLBACK';
export type HeroDisplayMode = 'EXCLUSIVE_TAKEOVER' | 'CAROUSEL_SLIDE';
export type OnVideoMissingPolicy = 'AUTO_UNPUBLISH_HERO' | 'FALLBACK_TO_POSTER';
export type HeroSlotStatus = 'DRAFT' | 'SCHEDULED' | 'ACTIVE' | 'PAUSED' | 'EXPIRED';

const HeroSlotKindEnum = z.enum(['CAMPAIGN_TAKEOVER', 'DEFAULT_FALLBACK']);
const OnVideoMissingPolicyEnum = z.enum(['AUTO_UNPUBLISH_HERO', 'FALLBACK_TO_POSTER']);
const HeroSlotStatusEnum = z.enum(['DRAFT', 'SCHEDULED', 'ACTIVE', 'PAUSED', 'EXPIRED']);

const NullableUuidSchema = z.preprocess(
  (val) => (typeof val === 'string' && val.trim() === '' ? null : val),
  z.string().regex(UUID_REGEX).nullable().optional(),
);

const HeroMoodOverlaySchema = z
  .object({
    tintColor: z.string().max(32).optional(),
    tintOpacity: z.coerce.number().min(0).max(1).optional(),
    gradientDirection: z.string().max(32).optional(),
    textTone: z.enum(['LIGHT', 'DARK']).optional(),
    badgeColor: z.string().max(32).optional(),
    accentColor: z.string().max(32).optional(),
  })
  .passthrough();

const HeroHotspotSchema = z.object({
  id: z.string().trim().min(1).max(64).optional(),
  pinXPct: z.coerce.number().min(0).max(100),
  pinYPct: z.coerce.number().min(0).max(100),
  productId: z.string().trim().min(1).max(128),
  labelVi: z.string().trim().min(1).max(160),
  productSlug: z.string().trim().max(160).optional(),
  priceVnd: z.coerce.number().int().nonnegative().optional(),
});

const CreateHeroSlotSchema = z.object({
  slotKind: HeroSlotKindEnum.default('CAMPAIGN_TAKEOVER'),
  campaignId: NullableUuidSchema,
  targetScope: HeroTargetScopeSchema.default('BRAND_PRODUCT_LINE'),
  targetBrandId: NullableUuidSchema,
  targetBrandSlug: z.string().trim().max(120).nullable().optional(),
  targetBrandName: z.string().trim().max(160).nullable().optional(),
  targetProductLineId: NullableUuidSchema,
  targetProductLineSlug: z.string().trim().max(140).nullable().optional(),
  targetProductLineName: z.string().trim().max(180).nullable().optional(),
  targetCollectionSlug: z.string().trim().max(140).nullable().optional(),
  enableHeroFilmstrip: z.boolean().default(true),
  enableTryonLineCta: z.boolean().default(true),
  featuredLineItems: z.array(HeroFeaturedLineItemSchema).max(20).optional(),
  featuredLineItemsJsonb: z.array(HeroFeaturedLineItemSchema).max(20).optional(),
  displayMode: HeroStageDisplayModeSchema.default('CAROUSEL_SLIDE'),
  autoSlideIntervalMs: z.coerce
    .number()
    .int()
    .min(HERO_AUTO_SLIDE_MIN_MS)
    .max(HERO_AUTO_SLIDE_MAX_MS)
    .default(HERO_AUTO_SLIDE_DEFAULT_MS),
  includeFallbackInCarousel: z.boolean().default(false),
  categoryPillLabel: HeroCategoryPillLabelSchema,
  priority: z.coerce.number().int().min(-1000).max(10_000).default(10),
  eyebrowText: z.string().max(255).nullable().optional(),
  headlineVi: z.string().trim().min(1).max(300),
  subheadlineVi: z.string().max(1500).nullable().optional(),
  primaryCtaLabel: z.string().max(120).nullable().optional(),
  primaryCtaUrl: SafeOptionalCtaUrlSchema,
  secondaryCtaLabel: z.string().max(120).nullable().optional(),
  secondaryCtaUrl: SafeOptionalCtaUrlSchema,
  videoDesktopAssetId: z.string().trim().max(128).nullable().optional(),
  videoDesktopUrl: z.string().max(1500).nullable().optional(),
  videoMobileAssetId: z.string().trim().max(128).nullable().optional(),
  videoMobileUrl: z.string().max(1500).nullable().optional(),
  posterImageAssetId: z.string().trim().max(128).nullable().optional(),
  posterImageUrl: z.string().max(1500).nullable().optional(),
  moodOverlayJsonb: HeroMoodOverlaySchema.nullable().optional(),
  moodOverlay: HeroMoodOverlaySchema.nullable().optional(),
  hotspotsJsonb: z.array(HeroHotspotSchema).optional(),
  hotspots: z.array(HeroHotspotSchema).optional(),
  showCountdown: z.boolean().default(false),
  onVideoMissingPolicy: OnVideoMissingPolicyEnum.default('FALLBACK_TO_POSTER'),
  teaserStartsAt: z.string().nullable().optional(),
  startsAt: z.string().nullable().optional(),
  endsAt: z.string().nullable().optional(),
  status: HeroSlotStatusEnum.default('SCHEDULED'),
});

const UpdateHeroSlotSchema = CreateHeroSlotSchema.partial();

const SignPreviewTokenSchema = z.object({
  campaignId: z.string().regex(UUID_REGEX).nullable().optional(),
  slotId: z.string().regex(UUID_REGEX).nullable().optional(),
  at: z.string().min(1),
  ttlSeconds: z.coerce.number().int().min(60).max(86_400).default(1800),
});

const HERO_METRICS_LEFT_JOIN_SQL = `
  LEFT JOIN (
    SELECT
      slot_id,
      COALESCE(SUM(impressions), 0)::bigint AS impressions,
      COALESCE(SUM(filmstrip_opens), 0)::bigint AS filmstrip_opens,
      COALESCE(SUM(line_cta_clicks), 0)::bigint AS line_cta_clicks,
      COALESCE(SUM(tryon_launches), 0)::bigint AS tryon_launches
    FROM hero_stage_metrics
    GROUP BY slot_id
  ) m ON m.slot_id = h.id
`;

const HERO_SELECT_WITH_METRICS_SQL = `
  h.*,
  c.slug AS campaign_slug,
  c.name AS campaign_name,
  c.status AS campaign_status,
  c.campaign_type AS campaign_type,
  c.display_mode AS campaign_display_mode,
  c.auto_slide_interval_ms AS campaign_auto_slide_interval_ms,
  c.category_pill_label AS campaign_category_pill_label,
  COALESCE(m.impressions, 0)::bigint AS metric_impressions,
  COALESCE(m.filmstrip_opens, 0)::bigint AS metric_filmstrip_opens,
  COALESCE(m.line_cta_clicks, 0)::bigint AS metric_line_cta_clicks,
  COALESCE(m.tryon_launches, 0)::bigint AS metric_tryon_launches
`;

interface HeroStageSlotRow {
  id: string;
  slot_kind: HeroSlotKind;
  campaign_id: string | null;
  campaign_slug?: string | null;
  campaign_name?: string | null;
  campaign_status?: string | null;
  campaign_type?: string | null;
  campaign_display_mode?: string | null;
  campaign_auto_slide_interval_ms?: number | string | null;
  campaign_category_pill_label?: string | null;
  target_scope?: HeroTargetScope | null;
  target_brand_id?: string | null;
  target_brand_slug?: string | null;
  target_brand_name?: string | null;
  target_product_line_id?: string | null;
  target_product_line_slug?: string | null;
  target_product_line_name?: string | null;
  target_collection_slug?: string | null;
  enable_hero_filmstrip?: boolean | null;
  enable_tryon_line_cta?: boolean | null;
  featured_line_items_jsonb?: HeroFeaturedLineItem[] | Array<Record<string, unknown>> | string | null;
  metric_impressions?: string | number | bigint | null;
  metric_filmstrip_opens?: string | number | bigint | null;
  metric_line_cta_clicks?: string | number | bigint | null;
  metric_tryon_launches?: string | number | bigint | null;
  display_mode: HeroDisplayMode;
  auto_slide_interval_ms?: number | string | null;
  include_fallback_in_carousel?: boolean | null;
  category_pill_label?: string | null;
  priority: number;
  eyebrow_text: string | null;
  headline_vi: string;
  subheadline_vi: string | null;
  primary_cta_label: string | null;
  primary_cta_url: string | null;
  secondary_cta_label: string | null;
  secondary_cta_url: string | null;
  video_desktop_asset_id: string | null;
  video_desktop_url: string | null;
  video_mobile_asset_id: string | null;
  video_mobile_url: string | null;
  poster_image_asset_id: string | null;
  poster_image_url: string | null;
  mood_overlay_jsonb: Record<string, unknown> | string | null;
  hotspots_jsonb: Array<Record<string, unknown>> | string | null;
  show_countdown: boolean;
  on_video_missing_policy: OnVideoMissingPolicy;
  teaser_starts_at: Date | string | null;
  starts_at: Date | string;
  ends_at: Date | string;
  status: HeroSlotStatus;
  updated_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface HeroStageSlotDto {
  id: string;
  slotKind: HeroSlotKind;
  campaignId: string | null;
  campaignSlug: string | null;
  campaignName: string | null;
  targetScope: HeroTargetScope;
  targetBrandId: string | null;
  targetBrandSlug: string | null;
  targetBrandName: string | null;
  targetProductLineId: string | null;
  targetProductLineSlug: string | null;
  targetProductLineName: string | null;
  targetCollectionSlug: string | null;
  enableHeroFilmstrip: boolean;
  enableTryonLineCta: boolean;
  featuredLineItems: HeroFeaturedLineItem[];
  featuredLineItemsJsonb: HeroFeaturedLineItem[];
  metrics: HeroStageMetricsSummary;
  displayMode: HeroDisplayMode;
  autoSlideIntervalMs: number;
  includeFallbackInCarousel: boolean;
  categoryPillLabel: string | null;
  priority: number;
  eyebrowText: string | null;
  headlineVi: string;
  subheadlineVi: string | null;
  primaryCtaLabel: string | null;
  primaryCtaUrl: string | null;
  secondaryCtaLabel: string | null;
  secondaryCtaUrl: string | null;
  videoDesktopAssetId: string | null;
  videoDesktopUrl: string | null;
  videoMobileAssetId: string | null;
  videoMobileUrl: string | null;
  posterImageAssetId: string | null;
  posterImageUrl: string | null;
  moodOverlayJsonb: Record<string, unknown>;
  moodOverlay: Record<string, unknown>;
  hotspotsJsonb: Array<Record<string, unknown>>;
  hotspots: Array<Record<string, unknown>>;
  showCountdown: boolean;
  onVideoMissingPolicy: OnVideoMissingPolicy;
  teaserStartsAt: string | null;
  startsAt: string;
  endsAt: string;
  status: HeroSlotStatus;
  effectiveMediaMode: 'VIDEO' | 'POSTER';
  isTeaserPhase: boolean;
  remainingSeconds: number;
  updatedBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface HeroStageTrackResult {
  accepted: true;
  recorded: boolean;
}

export interface HomeStageResolvedDto {
  activeSlot: HeroStageSlotDto;
  fallbackSlot: HeroStageSlotDto;
  carouselSlots: HeroStageSlotDto[];
  activeSlides: HeroCarouselSlideDto[];
  trendingShowcaseItems: TrendingShowcaseItemDto[];
  autoSlideIntervalMs: number;
  includeFallbackInCarousel: boolean;
  activeCampaign: {
    id: string;
    slug: string | null;
    name: string | null;
    status: string | null;
  } | null;
  effectiveMediaMode: 'VIDEO' | 'POSTER';
  recommendedTtlSeconds: number;
  isPreview: boolean;
  previewCampaignId: string | null;
  resolvedAt: string;
  nearestTransitionAt: string | null;
}

export interface HeroAssetUsageItem {
  slotId: string;
  campaignId: string | null;
  campaignName: string | null;
  headlineVi: string;
  status: HeroSlotStatus;
  endsAt: string;
  mediaRole: 'VIDEO_DESKTOP' | 'VIDEO_MOBILE' | 'POSTER';
}

export interface HeroAssetUsageResult {
  assetId: string;
  inUse: boolean;
  activeOrScheduledCount: number;
  campaignId: string | null;
  campaignName: string | null;
  endsAt: string | null;
  slotIds: string[];
  slots: HeroAssetUsageItem[];
}

export interface HeroAssetDeletedResult {
  assetId: string;
  affectedSlotIds: string[];
  pausedSlotIds: string[];
  fallbackPosterSlotIds: string[];
  updatedSlots: Array<{
    slotId: string;
    campaignId: string | null;
    previousStatus: HeroSlotStatus;
    newStatus: HeroSlotStatus;
    policyApplied: OnVideoMissingPolicy;
  }>;
}

function parseJsonObject(raw: Record<string, unknown> | string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  return {};
}

function parseJsonArray(
  raw: Array<Record<string, unknown>> | string | null | undefined,
): Array<Record<string, unknown>> {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? (parsed as Array<Record<string, unknown>>) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function normalizeUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeNullableText(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseFeaturedLineItems(
  raw: HeroFeaturedLineItem[] | Array<Record<string, unknown>> | string | null | undefined,
): HeroFeaturedLineItem[] {
  const arr = parseJsonArray(raw as Array<Record<string, unknown>> | string | null | undefined);
  const items: HeroFeaturedLineItem[] = [];
  for (const entry of arr) {
    const parsed = HeroFeaturedLineItemSchema.safeParse(entry);
    if (parsed.success) {
      items.push(parsed.data);
    }
  }
  return items;
}

function parseUuidList(raw: string | string[] | null | undefined): string[] {
  if (!raw) return [];
  const rawParts = Array.isArray(raw) ? raw.flatMap((v) => v.split(',')) : raw.split(',');
  const unique = new Set<string>();
  for (const part of rawParts) {
    const trimmed = part.trim();
    if (trimmed && UUID_REGEX.test(trimmed)) {
      unique.add(trimmed.toLowerCase());
    }
  }
  return Array.from(unique);
}

function buildMetricsSummary(row?: HeroStageSlotRow): HeroStageMetricsSummary {
  const impressions = Math.max(0, Number(row?.metric_impressions ?? 0));
  const filmstripOpens = Math.max(0, Number(row?.metric_filmstrip_opens ?? 0));
  const lineCtaClicks = Math.max(0, Number(row?.metric_line_cta_clicks ?? 0));
  const tryonLaunches = Math.max(0, Number(row?.metric_tryon_launches ?? 0));
  const ctrPct =
    impressions > 0
      ? Number((((lineCtaClicks + tryonLaunches) * 100) / impressions).toFixed(2))
      : 0;
  return {
    impressions,
    filmstripOpens,
    lineCtaClicks,
    tryonLaunches,
    ctrPct,
  };
}

@Injectable()
export class HeroStageService {
  constructor(
    private readonly db: PaymentDbService,
    @Optional()
    @Inject(PAYMENT_CONFIG_TOKEN)
    private readonly config?: PaymentPromoConfig,
  ) {}

  private getPreviewHmacSecret(): string {
    const configured =
      this.config?.marketing?.previewHmacSecret?.trim() ||
      process.env.HERO_PREVIEW_HMAC_SECRET?.trim() ||
      process.env.RECEIPT_PREVIEW_HMAC_SECRET?.trim() ||
      '';
    if (isProductionRuntime(this.config?.nodeEnv)) {
      if (
        !configured ||
        configured === DEV_DEFAULT_SECRETS.HERO_PREVIEW_HMAC_SECRET ||
        (this.config?.internalServiceSecret && configured === this.config.internalServiceSecret)
      ) {
        throw new PaymentApiException(
          HttpStatus.INTERNAL_SERVER_ERROR,
          ErrorCode.INTERNAL_ERROR,
          'HERO_PREVIEW_HMAC_SECRET must be configured independently in production.',
        );
      }
      return configured;
    }
    return (
      configured ||
      this.config?.internalServiceSecret ||
      DEV_DEFAULT_SECRETS.HERO_PREVIEW_HMAC_SECRET
    );
  }

  private mapSlotRow(row: HeroStageSlotRow, nowMs = Date.now()): HeroStageSlotDto {
    const moodOverlay = parseJsonObject(row.mood_overlay_jsonb);
    const hotspots = parseJsonArray(row.hotspots_jsonb);
    const featuredLineItems = parseFeaturedLineItems(row.featured_line_items_jsonb);
    const metrics = buildMetricsSummary(row);
    const videoDesktopUrl = normalizeUrl(row.video_desktop_url);
    const videoMobileUrl = normalizeUrl(row.video_mobile_url);
    const posterImageUrl = normalizeUrl(row.poster_image_url);
    const startsMs = new Date(row.starts_at).getTime();
    const endsMs = new Date(row.ends_at).getTime();
    const teaserMs = row.teaser_starts_at ? new Date(row.teaser_starts_at).getTime() : null;
    const isTeaserPhase = Boolean(
      teaserMs !== null && Number.isFinite(teaserMs) && nowMs >= teaserMs && nowMs < startsMs,
    );
    const effectiveMediaMode: 'VIDEO' | 'POSTER' =
      videoDesktopUrl || videoMobileUrl ? 'VIDEO' : 'POSTER';
    const remainingSeconds =
      Number.isFinite(endsMs) && endsMs > nowMs ? Math.floor((endsMs - nowMs) / 1000) : 0;

    return {
      id: row.id,
      slotKind: row.slot_kind,
      campaignId: row.campaign_id ?? null,
      campaignSlug: row.campaign_slug ?? null,
      campaignName: row.campaign_name ?? null,
      targetScope: row.target_scope ?? 'BRAND_PRODUCT_LINE',
      targetBrandId: row.target_brand_id ?? null,
      targetBrandSlug: row.target_brand_slug ?? null,
      targetBrandName: row.target_brand_name ?? null,
      targetProductLineId: row.target_product_line_id ?? null,
      targetProductLineSlug: row.target_product_line_slug ?? null,
      targetProductLineName: row.target_product_line_name ?? null,
      targetCollectionSlug: row.target_collection_slug ?? null,
      enableHeroFilmstrip: row.enable_hero_filmstrip !== false,
      enableTryonLineCta: row.enable_tryon_line_cta !== false,
      featuredLineItems,
      featuredLineItemsJsonb: featuredLineItems,
      metrics,
      displayMode: normalizeHeroDisplayMode(row.display_mode ?? row.campaign_display_mode),
      autoSlideIntervalMs: Math.min(
        HERO_AUTO_SLIDE_MAX_MS,
        Math.max(
          HERO_AUTO_SLIDE_MIN_MS,
          Number(
            row.auto_slide_interval_ms ??
              row.campaign_auto_slide_interval_ms ??
              HERO_AUTO_SLIDE_DEFAULT_MS,
          ) || HERO_AUTO_SLIDE_DEFAULT_MS,
        ),
      ),
      includeFallbackInCarousel: Boolean(row.include_fallback_in_carousel),
      categoryPillLabel:
        normalizeNullableText(row.category_pill_label ?? row.campaign_category_pill_label) ??
        (row.campaign_type === 'FLASH_SALE' || row.target_scope === 'FLASH_SALE_CAMPAIGN'
          ? '⚡ Flash Sale'
          : row.campaign_type === 'VIP_PRIVATE'
            ? 'Ưu Đãi VIP'
            : row.target_scope === 'BRAND_PRODUCT_LINE'
              ? 'Dòng Sản Phẩm Thương Hiệu'
              : 'Bộ Sưu Tập Mới'),
      priority: Number(row.priority ?? 0),
      eyebrowText: row.eyebrow_text ?? null,
      headlineVi: row.headline_vi,
      subheadlineVi: row.subheadline_vi ?? null,
      primaryCtaLabel: row.primary_cta_label ?? null,
      primaryCtaUrl: row.primary_cta_url ?? null,
      secondaryCtaLabel: row.secondary_cta_label ?? null,
      secondaryCtaUrl: row.secondary_cta_url ?? null,
      videoDesktopAssetId: row.video_desktop_asset_id ?? null,
      videoDesktopUrl,
      videoMobileAssetId: row.video_mobile_asset_id ?? null,
      videoMobileUrl,
      posterImageAssetId: row.poster_image_asset_id ?? null,
      posterImageUrl,
      moodOverlayJsonb: moodOverlay,
      moodOverlay,
      hotspotsJsonb: hotspots,
      hotspots,
      showCountdown: Boolean(row.show_countdown),
      onVideoMissingPolicy: row.on_video_missing_policy,
      teaserStartsAt: toIsoNullable(row.teaser_starts_at),
      startsAt: toIso(row.starts_at),
      endsAt: toIso(row.ends_at),
      status: row.status,
      effectiveMediaMode,
      isTeaserPhase,
      remainingSeconds,
      updatedBy: row.updated_by ?? null,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  private buildHardcodedFallbackSlot(nowMs = Date.now()): HeroStageSlotDto {
    const nowIso = new Date(nowMs).toISOString();
    const moodOverlay = {
      tintColor: '#1C2024',
      tintOpacity: 0.35,
      gradientDirection: 'to-t',
      textTone: 'LIGHT',
      badgeColor: '#000000',
    };
    return {
      id: DEFAULT_FALLBACK_HERO_SLOT_ID,
      slotKind: 'DEFAULT_FALLBACK',
      campaignId: null,
      campaignSlug: null,
      campaignName: null,
      targetScope: 'BRAND_PRODUCT_LINE',
      targetBrandId: null,
      targetBrandSlug: null,
      targetBrandName: null,
      targetProductLineId: null,
      targetProductLineSlug: null,
      targetProductLineName: null,
      targetCollectionSlug: null,
      enableHeroFilmstrip: false,
      enableTryonLineCta: false,
      featuredLineItems: [],
      featuredLineItemsJsonb: [],
      metrics: buildMetricsSummary(),
      displayMode: 'CAROUSEL_SLIDE',
      autoSlideIntervalMs: HERO_AUTO_SLIDE_DEFAULT_MS,
      includeFallbackInCarousel: false,
      categoryPillLabel: 'Dòng Sản Phẩm Thương Hiệu',
      priority: 0,
      eyebrowText: 'TRYVIBE MEN · PHOM F1–F5 · FREESHIP ĐƠN TỪ 50K · BẢO HÀNH 365 NGÀY',
      headlineVi: 'Bền. Mềm. Không lỗi mốt.',
      subheadlineVi:
        'Thời trang & Phụ kiện Nam chuẩn phom Việt F1–F5 — Mới mở bán giảm 20%, chiết khấu VIP trọn đời 5–15%.',
      primaryCtaLabel: 'Khám phá Bộ Sưu Tập',
      primaryCtaUrl: '/bo-suu-tap',
      secondaryCtaLabel: 'Phòng Phối Đồ Nam',
      secondaryCtaUrl: '/phoi-do',
      videoDesktopAssetId: null,
      videoDesktopUrl: null,
      videoMobileAssetId: null,
      videoMobileUrl: null,
      posterImageAssetId: null,
      posterImageUrl: `${(process.env.MINIO_PUBLIC_URL?.trim() || 'http://127.0.0.1:9000').replace(/\/+$/, '')}/${process.env.MINIO_BUCKET_PUBLIC?.trim() || 'atelier-public'}/campaigns/hero-left-mo-ban.webp`,
      moodOverlayJsonb: moodOverlay,
      moodOverlay,
      hotspotsJsonb: [],
      hotspots: [],
      showCountdown: false,
      onVideoMissingPolicy: 'FALLBACK_TO_POSTER',
      teaserStartsAt: null,
      startsAt: '2025-01-01T00:00:00.000Z',
      endsAt: '2099-12-31T23:59:59.000Z',
      status: 'ACTIVE',
      effectiveMediaMode: 'POSTER',
      isTeaserPhase: false,
      remainingSeconds: 0,
      updatedBy: 'SYSTEM',
      createdAt: nowIso,
      updatedAt: nowIso,
    };
  }

  // ==========================================================================
  // 1. CRUD Hero Stage Slots
  // ==========================================================================

  async listHeroSlots(rawQuery: Record<string, unknown> = {}): Promise<{
    items: HeroStageSlotDto[];
    total: number;
  }> {
    const clauses: string[] = [];
    const params: unknown[] = [];

    const campaignId =
      typeof rawQuery.campaignId === 'string' && UUID_REGEX.test(rawQuery.campaignId.trim())
        ? rawQuery.campaignId.trim()
        : '';
    if (campaignId) {
      params.push(campaignId);
      clauses.push(`h.campaign_id = $${params.length}::uuid`);
    }

    const targetProductLineId =
      typeof rawQuery.targetProductLineId === 'string' &&
      UUID_REGEX.test(rawQuery.targetProductLineId.trim())
        ? rawQuery.targetProductLineId.trim()
        : '';
    if (targetProductLineId) {
      params.push(targetProductLineId);
      clauses.push(`h.target_product_line_id = $${params.length}::uuid`);
    }

    const targetBrandId =
      typeof rawQuery.targetBrandId === 'string' &&
      UUID_REGEX.test(rawQuery.targetBrandId.trim())
        ? rawQuery.targetBrandId.trim()
        : '';
    if (targetBrandId) {
      params.push(targetBrandId);
      clauses.push(`h.target_brand_id = $${params.length}::uuid`);
    }

    const targetScope =
      typeof rawQuery.targetScope === 'string' ? rawQuery.targetScope.trim().toUpperCase() : '';
    if (targetScope && targetScope !== 'ALL') {
      params.push(targetScope);
      clauses.push(`h.target_scope = $${params.length}`);
    }

    const status = typeof rawQuery.status === 'string' ? rawQuery.status.trim().toUpperCase() : '';
    if (status && status !== 'ALL') {
      params.push(status);
      clauses.push(`h.status = $${params.length}`);
    }

    const slotKind =
      typeof rawQuery.slotKind === 'string' ? rawQuery.slotKind.trim().toUpperCase() : '';
    if (slotKind && slotKind !== 'ALL') {
      params.push(slotKind);
      clauses.push(`h.slot_kind = $${params.length}`);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const res = await this.db.query<HeroStageSlotRow>(
      `
      SELECT ${HERO_SELECT_WITH_METRICS_SQL}
      FROM hero_stage_slots h
      LEFT JOIN marketing_campaigns c ON c.id = h.campaign_id
      ${HERO_METRICS_LEFT_JOIN_SQL}
      ${whereSql}
      ORDER BY
        CASE h.slot_kind WHEN 'DEFAULT_FALLBACK' THEN 1 ELSE 0 END ASC,
        h.priority DESC,
        h.starts_at ASC,
        h.created_at DESC
      `,
      params,
    );

    const items = res.rows.map((r) => this.mapSlotRow(r));
    return { items, total: items.length };
  }

  async getHeroSlotById(id: string): Promise<HeroStageSlotDto> {
    if (!UUID_REGEX.test(id.trim())) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'heroSlotId không hợp lệ.',
      );
    }
    const res = await this.db.query<HeroStageSlotRow>(
      `
      SELECT ${HERO_SELECT_WITH_METRICS_SQL}
      FROM hero_stage_slots h
      LEFT JOIN marketing_campaigns c ON c.id = h.campaign_id
      ${HERO_METRICS_LEFT_JOIN_SQL}
      WHERE h.id = $1::uuid
      LIMIT 1
      `,
      [id.trim()],
    );
    if (!res.rows[0]) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy Hero Stage Slot "${id}".`,
      );
    }
    return this.mapSlotRow(res.rows[0]);
  }

  async createHeroSlot(rawBody: unknown, actor?: string | null): Promise<HeroStageSlotDto> {
    const parsed = CreateHeroSlotSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu tạo Hero Stage Slot không hợp lệ.',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    let inheritedStartsAt: string | null = null;
    let inheritedEndsAt: string | null = null;
    if (input.campaignId) {
      const campRes = await this.db.query<{ starts_at: Date | string; ends_at: Date | string }>(
        `SELECT starts_at, ends_at FROM marketing_campaigns WHERE id = $1::uuid LIMIT 1`,
        [input.campaignId],
      );
      if (!campRes.rows[0]) {
        throw new PaymentApiException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy chiến dịch "${input.campaignId}" để gắn Hero Slot.`,
        );
      }
      inheritedStartsAt = toIso(campRes.rows[0].starts_at);
      inheritedEndsAt = toIso(campRes.rows[0].ends_at);
    }

    const nowMs = Date.now();
    const startsIso = input.startsAt ?? inheritedStartsAt ?? new Date(nowMs).toISOString();
    const endsIso =
      input.endsAt ??
      inheritedEndsAt ??
      new Date(nowMs + 30 * 24 * 60 * 60 * 1000).toISOString();
    const startsMs = new Date(startsIso).getTime();
    const endsMs = new Date(endsIso).getTime();
    if (!Number.isFinite(startsMs) || !Number.isFinite(endsMs) || endsMs <= startsMs) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Thời gian kết thúc Hero Slot (endsAt) phải sau thời gian bắt đầu (startsAt).',
      );
    }

    let teaserIso: string | null = null;
    if (input.teaserStartsAt) {
      const teaserMs = new Date(input.teaserStartsAt).getTime();
      if (!Number.isFinite(teaserMs) || teaserMs >= endsMs) {
        throw new PaymentApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'Thời gian Teaser (teaserStartsAt) phải trước thời gian kết thúc (endsAt).',
        );
      }
      teaserIso = new Date(teaserMs).toISOString();
    }

    let effectiveStatus: HeroSlotStatus = input.status;
    const effectiveStartMs = teaserIso ? Math.min(new Date(teaserIso).getTime(), startsMs) : startsMs;
    if (effectiveStatus === 'SCHEDULED' && effectiveStartMs <= nowMs && endsMs > nowMs) {
      effectiveStatus = 'ACTIVE';
    } else if (
      input.slotKind === 'CAMPAIGN_TAKEOVER' &&
      (effectiveStatus === 'SCHEDULED' || effectiveStatus === 'ACTIVE') &&
      endsMs <= nowMs
    ) {
      effectiveStatus = 'EXPIRED';
    }

    const moodOverlay = input.moodOverlayJsonb ?? input.moodOverlay ?? {};
    const hotspots = input.hotspotsJsonb ?? input.hotspots ?? [];
    const featuredLineItems = input.featuredLineItems ?? input.featuredLineItemsJsonb ?? [];
    const id = randomUUID();

    await this.db.query(
      `
      INSERT INTO hero_stage_slots (
        id, slot_kind, campaign_id, display_mode, auto_slide_interval_ms,
        include_fallback_in_carousel, category_pill_label, priority,
        target_scope, target_brand_id, target_brand_slug, target_brand_name,
        target_product_line_id, target_product_line_slug, target_product_line_name,
        target_collection_slug, enable_hero_filmstrip, enable_tryon_line_cta,
        featured_line_items_jsonb,
        eyebrow_text, headline_vi, subheadline_vi,
        primary_cta_label, primary_cta_url, secondary_cta_label, secondary_cta_url,
        video_desktop_asset_id, video_desktop_url, video_mobile_asset_id, video_mobile_url,
        poster_image_asset_id, poster_image_url,
        mood_overlay_jsonb, hotspots_jsonb,
        show_countdown, on_video_missing_policy,
        teaser_starts_at, starts_at, ends_at, status, updated_by
      )
      VALUES (
        $1::uuid, $2, $3::uuid, $4, $39::int,
        $40, $41, $5::int,
        $6, $7::uuid, $8, $9,
        $10::uuid, $11, $12,
        $13, $14, $15,
        $16::jsonb,
        $17, $18, $19,
        $20, $21, $22, $23,
        $24, $25, $26, $27,
        $28, $29,
        $30::jsonb, $31::jsonb,
        $32, $33,
        $34::timestamptz, $35::timestamptz, $36::timestamptz, $37, $38
      )
      `,
      [
        id,
        input.slotKind,
        input.campaignId ?? null,
        input.displayMode,
        input.priority,
        input.targetScope,
        input.targetBrandId ?? null,
        normalizeNullableText(input.targetBrandSlug),
        normalizeNullableText(input.targetBrandName),
        input.targetProductLineId ?? null,
        normalizeNullableText(input.targetProductLineSlug),
        normalizeNullableText(input.targetProductLineName),
        normalizeNullableText(input.targetCollectionSlug),
        input.enableHeroFilmstrip,
        input.enableTryonLineCta,
        JSON.stringify(featuredLineItems),
        input.eyebrowText ?? null,
        input.headlineVi,
        input.subheadlineVi ?? null,
        input.primaryCtaLabel ?? null,
        input.primaryCtaUrl ?? null,
        input.secondaryCtaLabel ?? null,
        input.secondaryCtaUrl ?? null,
        input.videoDesktopAssetId ?? null,
        normalizeUrl(input.videoDesktopUrl),
        input.videoMobileAssetId ?? null,
        normalizeUrl(input.videoMobileUrl),
        input.posterImageAssetId ?? null,
        normalizeUrl(input.posterImageUrl),
        JSON.stringify(moodOverlay),
        JSON.stringify(hotspots),
        input.showCountdown,
        input.onVideoMissingPolicy,
        teaserIso,
        new Date(startsMs).toISOString(),
        new Date(endsMs).toISOString(),
        effectiveStatus,
        actor ?? null,
        input.autoSlideIntervalMs ?? HERO_AUTO_SLIDE_DEFAULT_MS,
        input.includeFallbackInCarousel ?? false,
        normalizeNullableText(input.categoryPillLabel),
      ],
    );

    return this.getHeroSlotById(id);
  }

  async updateHeroSlot(
    id: string,
    rawBody: unknown,
    actor?: string | null,
  ): Promise<HeroStageSlotDto> {
    const parsed = UpdateHeroSlotSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu cập nhật Hero Stage Slot không hợp lệ.',
        { issues: parsed.error.issues },
      );
    }

    const existing = await this.getHeroSlotById(id);
    const input = parsed.data;

    // Prevent demoting the last DEFAULT_FALLBACK slot
    if (
      existing.slotKind === 'DEFAULT_FALLBACK' &&
      input.slotKind &&
      input.slotKind !== 'DEFAULT_FALLBACK'
    ) {
      const cntRes = await this.db.query<{ cnt: string | number }>(
        `SELECT COUNT(*)::int AS cnt FROM hero_stage_slots WHERE slot_kind = 'DEFAULT_FALLBACK'`,
      );
      if (Number(cntRes.rows[0]?.cnt ?? 0) <= 1) {
        throw new PaymentApiException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          'Không thể chuyển loại sân khấu mặc định (DEFAULT_FALLBACK) cuối cùng của hệ thống.',
          { code: 'CANNOT_DELETE_LAST_DEFAULT_HERO' },
        );
      }
    }

    const nextStartsAt = input.startsAt !== undefined && input.startsAt !== null ? input.startsAt : existing.startsAt;
    const nextEndsAt = input.endsAt !== undefined && input.endsAt !== null ? input.endsAt : existing.endsAt;
    if (new Date(nextEndsAt).getTime() <= new Date(nextStartsAt).getTime()) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Thời gian kết thúc Hero Slot phải sau thời gian bắt đầu.',
      );
    }

    const nextMoodOverlay =
      input.moodOverlayJsonb !== undefined
        ? (input.moodOverlayJsonb ?? {})
        : input.moodOverlay !== undefined
          ? (input.moodOverlay ?? {})
          : existing.moodOverlayJsonb;
    const nextHotspots =
      input.hotspotsJsonb !== undefined
        ? input.hotspotsJsonb
        : input.hotspots !== undefined
          ? input.hotspots
          : existing.hotspotsJsonb;
    const nextFeaturedLineItems =
      input.featuredLineItems !== undefined
        ? input.featuredLineItems
        : input.featuredLineItemsJsonb !== undefined
          ? input.featuredLineItemsJsonb
          : existing.featuredLineItems;

    await this.db.query(
      `
      UPDATE hero_stage_slots
      SET
        slot_kind = $2,
        campaign_id = $3::uuid,
        display_mode = $4,
        priority = $5::int,
        target_scope = $6,
        target_brand_id = $7::uuid,
        target_brand_slug = $8,
        target_brand_name = $9,
        target_product_line_id = $10::uuid,
        target_product_line_slug = $11,
        target_product_line_name = $12,
        target_collection_slug = $13,
        enable_hero_filmstrip = $14,
        enable_tryon_line_cta = $15,
        featured_line_items_jsonb = $16::jsonb,
        eyebrow_text = $17,
        headline_vi = $18,
        subheadline_vi = $19,
        primary_cta_label = $20,
        primary_cta_url = $21,
        secondary_cta_label = $22,
        secondary_cta_url = $23,
        video_desktop_asset_id = $24,
        video_desktop_url = $25,
        video_mobile_asset_id = $26,
        video_mobile_url = $27,
        poster_image_asset_id = $28,
        poster_image_url = $29,
        mood_overlay_jsonb = $30::jsonb,
        hotspots_jsonb = $31::jsonb,
        show_countdown = $32,
        on_video_missing_policy = $33,
        teaser_starts_at = $34::timestamptz,
        starts_at = $35::timestamptz,
        ends_at = $36::timestamptz,
        status = $37,
        updated_by = COALESCE($38, updated_by),
        auto_slide_interval_ms = $39::int,
        include_fallback_in_carousel = $40,
        category_pill_label = $41,
        updated_at = NOW()
      WHERE id = $1::uuid
      `,
      [
        existing.id,
        input.slotKind ?? existing.slotKind,
        input.campaignId !== undefined ? input.campaignId : existing.campaignId,
        input.displayMode ?? existing.displayMode,
        input.priority ?? existing.priority,
        input.targetScope ?? existing.targetScope,
        input.targetBrandId !== undefined ? input.targetBrandId : existing.targetBrandId,
        input.targetBrandSlug !== undefined
          ? normalizeNullableText(input.targetBrandSlug)
          : existing.targetBrandSlug,
        input.targetBrandName !== undefined
          ? normalizeNullableText(input.targetBrandName)
          : existing.targetBrandName,
        input.targetProductLineId !== undefined
          ? input.targetProductLineId
          : existing.targetProductLineId,
        input.targetProductLineSlug !== undefined
          ? normalizeNullableText(input.targetProductLineSlug)
          : existing.targetProductLineSlug,
        input.targetProductLineName !== undefined
          ? normalizeNullableText(input.targetProductLineName)
          : existing.targetProductLineName,
        input.targetCollectionSlug !== undefined
          ? normalizeNullableText(input.targetCollectionSlug)
          : existing.targetCollectionSlug,
        input.enableHeroFilmstrip !== undefined
          ? input.enableHeroFilmstrip
          : existing.enableHeroFilmstrip,
        input.enableTryonLineCta !== undefined
          ? input.enableTryonLineCta
          : existing.enableTryonLineCta,
        JSON.stringify(nextFeaturedLineItems),
        input.eyebrowText !== undefined ? input.eyebrowText : existing.eyebrowText,
        input.headlineVi ?? existing.headlineVi,
        input.subheadlineVi !== undefined ? input.subheadlineVi : existing.subheadlineVi,
        input.primaryCtaLabel !== undefined ? input.primaryCtaLabel : existing.primaryCtaLabel,
        input.primaryCtaUrl !== undefined ? input.primaryCtaUrl : existing.primaryCtaUrl,
        input.secondaryCtaLabel !== undefined ? input.secondaryCtaLabel : existing.secondaryCtaLabel,
        input.secondaryCtaUrl !== undefined ? input.secondaryCtaUrl : existing.secondaryCtaUrl,
        input.videoDesktopAssetId !== undefined
          ? input.videoDesktopAssetId
          : existing.videoDesktopAssetId,
        input.videoDesktopUrl !== undefined
          ? normalizeUrl(input.videoDesktopUrl)
          : existing.videoDesktopUrl,
        input.videoMobileAssetId !== undefined
          ? input.videoMobileAssetId
          : existing.videoMobileAssetId,
        input.videoMobileUrl !== undefined
          ? normalizeUrl(input.videoMobileUrl)
          : existing.videoMobileUrl,
        input.posterImageAssetId !== undefined
          ? input.posterImageAssetId
          : existing.posterImageAssetId,
        input.posterImageUrl !== undefined
          ? normalizeUrl(input.posterImageUrl)
          : existing.posterImageUrl,
        JSON.stringify(nextMoodOverlay),
        JSON.stringify(nextHotspots),
        input.showCountdown !== undefined ? input.showCountdown : existing.showCountdown,
        input.onVideoMissingPolicy ?? existing.onVideoMissingPolicy,
        input.teaserStartsAt !== undefined ? input.teaserStartsAt : existing.teaserStartsAt,
        nextStartsAt,
        nextEndsAt,
        input.status ?? existing.status,
        actor ?? null,
        input.autoSlideIntervalMs ?? existing.autoSlideIntervalMs,
        input.includeFallbackInCarousel ?? existing.includeFallbackInCarousel,
        input.categoryPillLabel !== undefined
          ? normalizeNullableText(input.categoryPillLabel)
          : existing.categoryPillLabel,
      ],
    );

    return this.getHeroSlotById(existing.id);
  }

  async deleteHeroSlot(id: string): Promise<{ id: string; deleted: true }> {
    const existing = await this.getHeroSlotById(id);
    if (existing.slotKind === 'DEFAULT_FALLBACK') {
      const cntRes = await this.db.query<{ cnt: string | number }>(
        `SELECT COUNT(*)::int AS cnt FROM hero_stage_slots WHERE slot_kind = 'DEFAULT_FALLBACK'`,
      );
      if (Number(cntRes.rows[0]?.cnt ?? 0) <= 1) {
        throw new PaymentApiException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          'Không thể xóa sân khấu mặc định (DEFAULT_FALLBACK) cuối cùng của TryVibe. / Cannot delete last default fallback hero slot.',
          { code: 'CANNOT_DELETE_LAST_DEFAULT_HERO', slotId: existing.id },
        );
      }
    }

    await this.db.query(`DELETE FROM hero_stage_slots WHERE id = $1::uuid`, [existing.id]);
    return { id: existing.id, deleted: true };
  }

  // ==========================================================================
  // 2. Time-Travel Preview HMAC Token Sign & Verify
  // ==========================================================================

  signPreviewToken(rawBody: unknown): {
    token: string;
    expiresAt: string;
    at: string;
    campaignId: string | null;
    slotId: string | null;
    previewPath: string;
  } {
    const parsed = SignPreviewTokenSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu tạo token xem trước sân khấu không hợp lệ.',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    const atDate = new Date(input.at);
    if (Number.isNaN(atDate.getTime())) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Mốc thời gian `at` không hợp lệ (cần ISO-8601).',
      );
    }

    const atIso = atDate.toISOString();
    const expMs = Date.now() + input.ttlSeconds * 1000;
    const payload = {
      campaignId: input.campaignId ?? null,
      slotId: input.slotId ?? null,
      at: atIso,
      exp: expMs,
    };
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = createHmac('sha256', this.getPreviewHmacSecret())
      .update(encoded, 'utf8')
      .digest('base64url');
    const token = `${encoded}.${sig}`;

    const qs = new URLSearchParams();
    if (payload.campaignId) qs.set('preview_campaign_id', payload.campaignId);
    qs.set('at', atIso);
    qs.set('token', token);

    return {
      token,
      expiresAt: new Date(expMs).toISOString(),
      at: atIso,
      campaignId: payload.campaignId,
      slotId: payload.slotId,
      previewPath: `/?${qs.toString()}`,
    };
  }

  verifyPreviewToken(token: string): {
    valid: true;
    campaignId: string | null;
    slotId: string | null;
    at: string;
    exp: number;
  } {
    const trimmed = token.trim();
    const parts = trimmed.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw new PaymentApiException(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.UNAUTHORIZED,
        'Token xem trước Time-Travel không hợp lệ. / Invalid preview token.',
        { code: 'INVALID_PREVIEW_TOKEN' },
      );
    }

    const [encoded, providedSig] = parts;
    const expectedSig = createHmac('sha256', this.getPreviewHmacSecret())
      .update(encoded, 'utf8')
      .digest('base64url');

    const providedBuf = Buffer.from(providedSig, 'utf8');
    const expectedBuf = Buffer.from(expectedSig, 'utf8');
    if (
      providedBuf.length !== expectedBuf.length ||
      !timingSafeEqual(providedBuf, expectedBuf)
    ) {
      throw new PaymentApiException(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.UNAUTHORIZED,
        'Chữ ký HMAC của token xem trước Time-Travel không hợp lệ.',
        { code: 'INVALID_PREVIEW_TOKEN' },
      );
    }

    let decoded: { campaignId?: string | null; slotId?: string | null; at?: string; exp?: number };
    try {
      decoded = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as {
        campaignId?: string | null;
        slotId?: string | null;
        at?: string;
        exp?: number;
      };
    } catch {
      throw new PaymentApiException(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.UNAUTHORIZED,
        'Nội dung token xem trước bị hỏng.',
        { code: 'INVALID_PREVIEW_TOKEN' },
      );
    }

    if (!decoded.exp || Date.now() > decoded.exp) {
      throw new PaymentApiException(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.UNAUTHORIZED,
        'Token xem trước Time-Travel đã hết hạn. / Preview token expired.',
        { code: 'PREVIEW_TOKEN_EXPIRED' },
      );
    }

    const atDate = decoded.at ? new Date(decoded.at) : null;
    if (!atDate || Number.isNaN(atDate.getTime())) {
      throw new PaymentApiException(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.UNAUTHORIZED,
        'Mốc thời gian trong token xem trước không hợp lệ.',
        { code: 'INVALID_PREVIEW_TOKEN' },
      );
    }

    return {
      valid: true,
      campaignId: decoded.campaignId ?? null,
      slotId: decoded.slotId ?? null,
      at: atDate.toISOString(),
      exp: decoded.exp,
    };
  }

  // ==========================================================================
  // 3. Real-Time Home Stage Resolution (0s Expiry + Dynamic TTL Transition)
  // ==========================================================================

  private isSlotRenderable(slot: HeroStageSlotDto): boolean {
    const hasVideo = Boolean(slot.videoDesktopUrl || slot.videoMobileUrl);
    if (hasVideo) {
      return true;
    }
    if (slot.onVideoMissingPolicy === 'AUTO_UNPUBLISH_HERO') {
      return false;
    }
    // FALLBACK_TO_POSTER: keep slot running on poster image
    return true;
  }

  async resolveHomeStage(params: {
    previewCampaignId?: string | null;
    previewSlotId?: string | null;
    at?: string | null;
    token?: string | null;
    nowIso?: string | null;
    excludeSlotIds?: string | string[] | null;
  } = {}): Promise<HomeStageResolvedDto> {
    let isPreview = false;
    let effectiveNowDate = params.nowIso ? new Date(params.nowIso) : new Date();
    if (Number.isNaN(effectiveNowDate.getTime())) {
      effectiveNowDate = new Date();
    }
    let effectivePreviewCampaignId: string | null = null;
    let effectivePreviewSlotId: string | null = null;

    if (params.token && params.token.trim().length > 0) {
      const verified = this.verifyPreviewToken(params.token);
      isPreview = true;
      effectivePreviewCampaignId = verified.campaignId ?? null;
      effectivePreviewSlotId = verified.slotId ?? null;
      effectiveNowDate = new Date(verified.at);
    }

    const effectiveNowIso = effectiveNowDate.toISOString();
    const effectiveNowMs = effectiveNowDate.getTime();
    const excludedIds = parseUuidList(params.excludeSlotIds);

    // Load DEFAULT_FALLBACK slot (never excluded by excludeSlotIds)
    const fallbackRes = await this.db.query<HeroStageSlotRow>(
      `
      SELECT ${HERO_SELECT_WITH_METRICS_SQL}
      FROM hero_stage_slots h
      LEFT JOIN marketing_campaigns c ON c.id = h.campaign_id
      ${HERO_METRICS_LEFT_JOIN_SQL}
      WHERE h.slot_kind = 'DEFAULT_FALLBACK'
      ORDER BY h.priority DESC, h.created_at ASC
      LIMIT 1
      `,
    );
    const fallbackSlot = fallbackRes.rows[0]
      ? this.mapSlotRow(fallbackRes.rows[0], effectiveNowMs)
      : this.buildHardcodedFallbackSlot(effectiveNowMs);

    // Load active candidate CAMPAIGN_TAKEOVER slots at effectiveNowIso
    let candidateRows: HeroStageSlotRow[] = [];
    if (isPreview) {
      const clauses: string[] = [
        `h.slot_kind = 'CAMPAIGN_TAKEOVER'`,
        `h.status IN ('DRAFT', 'SCHEDULED', 'ACTIVE')`,
        `COALESCE(h.teaser_starts_at, h.starts_at) <= $1::timestamptz`,
        `h.ends_at > $1::timestamptz`,
      ];
      const qParams: unknown[] = [effectiveNowIso];
      if (effectivePreviewSlotId && UUID_REGEX.test(effectivePreviewSlotId)) {
        qParams.push(effectivePreviewSlotId);
        clauses.push(`h.id = $${qParams.length}::uuid`);
      } else if (effectivePreviewCampaignId && UUID_REGEX.test(effectivePreviewCampaignId)) {
        qParams.push(effectivePreviewCampaignId);
        clauses.push(`h.campaign_id = $${qParams.length}::uuid`);
      }
      if (excludedIds.length > 0) {
        const placeholders = excludedIds.map((uuid) => {
          qParams.push(uuid);
          return `$${qParams.length}::uuid`;
        });
        clauses.push(`h.id NOT IN (${placeholders.join(', ')})`);
      }
      const res = await this.db.query<HeroStageSlotRow>(
        `
        SELECT ${HERO_SELECT_WITH_METRICS_SQL}
        FROM hero_stage_slots h
        LEFT JOIN marketing_campaigns c ON c.id = h.campaign_id
        ${HERO_METRICS_LEFT_JOIN_SQL}
        WHERE ${clauses.join(' AND ')}
        ORDER BY h.priority DESC, h.ends_at ASC, h.starts_at ASC, h.created_at DESC
        `,
        qParams,
      );
      candidateRows = res.rows;
    } else {
      const clauses: string[] = [
        `h.slot_kind = 'CAMPAIGN_TAKEOVER'`,
        `h.status IN ('ACTIVE', 'SCHEDULED')`,
        `COALESCE(h.teaser_starts_at, h.starts_at) <= $1::timestamptz`,
        `h.ends_at > $1::timestamptz`,
        `(c.id IS NULL OR c.status NOT IN ('ENDED', 'PAUSED'))`,
      ];
      const qParams: unknown[] = [effectiveNowIso];
      if (excludedIds.length > 0) {
        const placeholders = excludedIds.map((uuid) => {
          qParams.push(uuid);
          return `$${qParams.length}::uuid`;
        });
        clauses.push(`h.id NOT IN (${placeholders.join(', ')})`);
      }
      const res = await this.db.query<HeroStageSlotRow>(
        `
        SELECT ${HERO_SELECT_WITH_METRICS_SQL}
        FROM hero_stage_slots h
        LEFT JOIN marketing_campaigns c ON c.id = h.campaign_id
        ${HERO_METRICS_LEFT_JOIN_SQL}
        WHERE ${clauses.join(' AND ')}
        ORDER BY h.priority DESC, h.ends_at ASC, h.starts_at ASC, h.created_at DESC
        `,
        qParams,
      );
      candidateRows = res.rows;
    }

    const renderableCandidates = candidateRows
      .map((r) => this.mapSlotRow(r, effectiveNowMs))
      .filter((slot) => this.isSlotRenderable(slot));

    let carouselSlots: HeroStageSlotDto[];
    if (renderableCandidates.length === 0) {
      carouselSlots = [fallbackSlot];
    } else if (renderableCandidates[0]!.displayMode === 'EXCLUSIVE_TAKEOVER') {
      carouselSlots = [renderableCandidates[0]!];
    } else {
      const multi = renderableCandidates
        .filter((s) => s.displayMode === 'CAROUSEL_SLIDE')
        .slice(0, 6);
      const includeFallback =
        multi.some((s) => s.includeFallbackInCarousel) || fallbackSlot.includeFallbackInCarousel;
      if (includeFallback && multi.length < 6 && !multi.some((s) => s.id === fallbackSlot.id)) {
        multi.push(fallbackSlot);
      }
      carouselSlots = multi.length > 0 ? multi : [fallbackSlot];
    }
    const activeSlot = carouselSlots[0] ?? fallbackSlot;

    // Batch-fetch campaign public voucher codes & active Flash Sale remaining quota / max markdown
    const slideCampaignIds = Array.from(
      new Set(
        carouselSlots
          .map((s) => s.campaignId)
          .filter((cid): cid is string => Boolean(cid && UUID_REGEX.test(cid))),
      ),
    );
    const voucherByCampaign = new Map<
      string,
      { code: string; promoType: string; discountValue: number }
    >();
    const flashByCampaign = new Map<
      string,
      { remainingQuota: number; maxDiscountPct: number; endsAt: string | null }
    >();

    if (slideCampaignIds.length > 0) {
      const [promoRes, flashRes] = await Promise.all([
        this.db.query<{
          campaign_id: string;
          code: string;
          promo_type: string;
          discount_value: string | number;
        }>(
          `
          SELECT campaign_id, code, promo_type, discount_value
          FROM promotions
          WHERE campaign_id = ANY($1::uuid[])
            AND status = 'ACTIVE'
            AND COALESCE(is_private, FALSE) = FALSE
            AND start_at <= $2::timestamptz
            AND end_at > $2::timestamptz
          ORDER BY discount_value DESC, created_at DESC
          `,
          [slideCampaignIds, effectiveNowIso],
        ),
        this.db.query<{
          campaign_id: string;
          remaining_quota: string | number;
          max_pct: string | number;
          ends_at: Date | string;
        }>(
          `
          SELECT
            fe.campaign_id,
            COALESCE(SUM(GREATEST(0, fi.flash_quota - fi.flash_sold)), 0)::int AS remaining_quota,
            COALESCE(
              MAX(
                CASE
                  WHEN fi.regular_price_vnd > fi.flash_price_vnd AND fi.regular_price_vnd > 0
                  THEN ROUND(((fi.regular_price_vnd - fi.flash_price_vnd)::numeric * 100.0) / fi.regular_price_vnd)
                  ELSE 0
                END
              ),
              0
            )::int AS max_pct,
            MIN(fe.ends_at) AS ends_at
          FROM flash_sale_events fe
          LEFT JOIN flash_sale_items fi ON fi.flash_sale_id = fe.id
          WHERE fe.campaign_id = ANY($1::uuid[])
            AND fe.status = 'ACTIVE'
            AND fe.starts_at <= $2::timestamptz
            AND fe.ends_at > $2::timestamptz
          GROUP BY fe.campaign_id
          `,
          [slideCampaignIds, effectiveNowIso],
        ),
      ]);

      for (const p of promoRes.rows) {
        if (!voucherByCampaign.has(p.campaign_id)) {
          voucherByCampaign.set(p.campaign_id, {
            code: p.code,
            promoType: p.promo_type,
            discountValue: Number(p.discount_value ?? 0),
          });
        }
      }
      for (const f of flashRes.rows) {
        flashByCampaign.set(f.campaign_id, {
          remainingQuota: Math.max(0, Number(f.remaining_quota ?? 0)),
          maxDiscountPct: Math.max(0, Math.min(100, Number(f.max_pct ?? 0))),
          endsAt: f.ends_at ? toIso(f.ends_at) : null,
        });
      }
    }

    const activeSlides: HeroCarouselSlideDto[] = carouselSlots.map((slot) => {
      const voucher = slot.campaignId ? voucherByCampaign.get(slot.campaignId) : undefined;
      const flash = slot.campaignId ? flashByCampaign.get(slot.campaignId) : undefined;
      const promoPct =
        voucher?.promoType === 'PERCENT' ? Math.round(voucher.discountValue) : 0;
      const maxDiscountPct = Math.max(flash?.maxDiscountPct ?? 0, promoPct, slot.slotKind === 'DEFAULT_FALLBACK' ? 20 : 0);
      const discountLabel =
        maxDiscountPct > 0
          ? `Ưu đãi tới -${maxDiscountPct}%`
          : voucher && voucher.promoType === 'FIXED'
            ? `Giảm ${voucher.discountValue.toLocaleString('vi-VN')}₫`
            : 'Freeship 100% đơn từ 50K';
      const desktopVid = slot.videoDesktopUrl;
      const mobileVid = slot.videoMobileUrl;
      const videoWebmUrl =
        desktopVid?.toLowerCase().endsWith('.webm')
          ? desktopVid
          : mobileVid?.toLowerCase().endsWith('.webm')
            ? mobileVid
            : null;
      const videoMp4Url =
        desktopVid && !desktopVid.toLowerCase().endsWith('.webm')
          ? desktopVid
          : mobileVid && !mobileVid.toLowerCase().endsWith('.webm')
            ? mobileVid
            : null;
      const isDefault = slot.slotKind === 'DEFAULT_FALLBACK';
      const liveHighlights: CampaignLiveHighlightsDto = {
        discountLabel,
        maxDiscountPct,
        inStockDesignCount: slot.featuredLineItems.length,
        voucherCode: voucher?.code ?? null,
        remainingQuota: flash ? flash.remainingQuota : null,
        endsAt: isDefault ? null : (flash?.endsAt ?? slot.endsAt),
        statusLabel: slot.isTeaserPhase
          ? 'Sắp mở bán'
          : flash
            ? `⚡ Còn ${flash.remainingQuota} suất Flash Sale`
            : isDefault
              ? 'Đang mở bán · Bảo hành 365 ngày'
              : 'Đang diễn ra',
      };

      return {
        slotId: slot.id,
        campaignId: slot.campaignId,
        campaignSlug: slot.campaignSlug,
        campaignName: slot.campaignName,
        slotKind: slot.slotKind,
        targetScope: slot.targetScope,
        displayMode: slot.displayMode,
        priority: slot.priority,
        categoryPillLabel: slot.categoryPillLabel,
        badgeLabel:
          slot.eyebrowText ||
          (slot.targetBrandName && slot.targetProductLineName
            ? `✦ ${slot.targetBrandName.toUpperCase()} · ${slot.targetProductLineName.toUpperCase()}`
            : slot.campaignName || '✦ TRYVIBE MEN'),
        headlineVi: slot.headlineVi,
        subheadlineVi: slot.subheadlineVi ? slot.subheadlineVi.slice(0, 600) : null,
        posterImageUrl: slot.posterImageUrl,
        videoWebmUrl,
        videoMp4Url,
        primaryCtaLabel: slot.primaryCtaLabel,
        primaryCtaUrl: slot.primaryCtaUrl ?? undefined,
        secondaryCtaLabel: slot.secondaryCtaLabel,
        secondaryCtaUrl: slot.secondaryCtaUrl ?? undefined,
        startsAt: slot.startsAt,
        endsAt: isDefault ? null : slot.endsAt,
        autoSlideIntervalMs: slot.autoSlideIntervalMs,
        includeFallbackInCarousel: slot.includeFallbackInCarousel,
        showCountdown: slot.showCountdown || Boolean(flash),
        brandSlug: slot.targetBrandSlug,
        brandName: slot.targetBrandName,
        lineSlug: slot.targetProductLineSlug,
        lineName: slot.targetProductLineName,
        liveHighlights,
        promotedProducts: [],
      };
    });

    // Compute nearest upcoming transition timestamp across ALL active & upcoming slots, campaigns & flash sales
    const transParams: unknown[] = [effectiveNowIso];
    let transExcludeSql = '';
    if (excludedIds.length > 0) {
      const placeholders = excludedIds.map((uuid) => {
        transParams.push(uuid);
        return `$${transParams.length}::uuid`;
      });
      transExcludeSql = `AND id NOT IN (${placeholders.join(', ')})`;
    }

    const transRes = await this.db.query<{ nearest_at: Date | string | null }>(
      `
      SELECT MIN(transition_at) AS nearest_at
      FROM (
        SELECT teaser_starts_at AS transition_at
        FROM hero_stage_slots
        WHERE slot_kind = 'CAMPAIGN_TAKEOVER'
          AND status IN ('SCHEDULED', 'ACTIVE')
          AND teaser_starts_at IS NOT NULL
          AND teaser_starts_at > $1::timestamptz
          ${transExcludeSql}
        UNION ALL
        SELECT starts_at AS transition_at
        FROM hero_stage_slots
        WHERE slot_kind = 'CAMPAIGN_TAKEOVER'
          AND status IN ('SCHEDULED', 'ACTIVE')
          AND starts_at > $1::timestamptz
          ${transExcludeSql}
        UNION ALL
        SELECT ends_at AS transition_at
        FROM hero_stage_slots
        WHERE slot_kind = 'CAMPAIGN_TAKEOVER'
          AND status IN ('SCHEDULED', 'ACTIVE')
          AND ends_at > $1::timestamptz
          ${transExcludeSql}
        UNION ALL
        SELECT starts_at AS transition_at
        FROM marketing_campaigns
        WHERE status IN ('SCHEDULED', 'ACTIVE')
          AND starts_at > $1::timestamptz
        UNION ALL
        SELECT ends_at AS transition_at
        FROM marketing_campaigns
        WHERE status IN ('SCHEDULED', 'ACTIVE')
          AND ends_at > $1::timestamptz
        UNION ALL
        SELECT ends_at AS transition_at
        FROM flash_sale_events
        WHERE status IN ('SCHEDULED', 'ACTIVE')
          AND ends_at > $1::timestamptz
      ) transitions
      `,
      transParams,
    );

    const nearestTransitionAt = transRes.rows[0]?.nearest_at
      ? toIso(transRes.rows[0].nearest_at)
      : null;

    const recommendedTtlSeconds = nearestTransitionAt
      ? Math.max(
          1,
          Math.min(
            60,
            Math.floor((new Date(nearestTransitionAt).getTime() - effectiveNowMs) / 1000),
          ),
        )
      : 60;

    const activeCampaign = activeSlot.campaignId
      ? {
          id: activeSlot.campaignId,
          slug: activeSlot.campaignSlug,
          name: activeSlot.campaignName,
          status:
            candidateRows.find((r) => r.id === activeSlot.id)?.campaign_status ?? null,
        }
      : null;

    return {
      activeSlot,
      fallbackSlot,
      carouselSlots,
      activeSlides,
      trendingShowcaseItems: [],
      autoSlideIntervalMs: activeSlot.autoSlideIntervalMs ?? HERO_AUTO_SLIDE_DEFAULT_MS,
      includeFallbackInCarousel: Boolean(
        carouselSlots.some((s) => s.includeFallbackInCarousel) ||
          fallbackSlot.includeFallbackInCarousel,
      ),
      activeCampaign,
      effectiveMediaMode: activeSlot.effectiveMediaMode,
      recommendedTtlSeconds,
      isPreview,
      previewCampaignId: effectivePreviewCampaignId,
      resolvedAt: effectiveNowIso,
      nearestTransitionAt,
    };
  }

  // ==========================================================================
  // 3b. Atomic Hero Stage Engagement Metrics Tracking
  // ==========================================================================

  async trackHeroStageEvent(rawBody: unknown): Promise<HeroStageTrackResult> {
    const parsed = HeroStageTrackEventSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu ghi nhận sự kiện Hero Stage không hợp lệ.',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    const slotId = input.slotId.trim();
    if (!UUID_REGEX.test(slotId)) {
      return { accepted: true, recorded: false };
    }

    const rawProductLineId = input.productLineId?.trim() ?? '';
    const productLineId = UUID_REGEX.test(rawProductLineId) ? rawProductLineId : null;

    const impressionsDelta = input.eventType === 'IMPRESSION' ? 1 : 0;
    const filmstripOpensDelta = input.eventType === 'FILMSTRIP_OPEN' ? 1 : 0;
    const lineCtaClicksDelta = input.eventType === 'LINE_CTA_CLICK' ? 1 : 0;
    const tryonLaunchesDelta = input.eventType === 'TRYON_LAUNCH' ? 1 : 0;

    try {
      const res = await this.db.query<{ slot_id: string }>(
        `
        INSERT INTO hero_stage_metrics (
          slot_id,
          metric_date,
          product_line_id,
          impressions,
          filmstrip_opens,
          line_cta_clicks,
          tryon_launches,
          updated_at
        )
        SELECT
          h.id,
          CURRENT_DATE,
          COALESCE($2::uuid, h.target_product_line_id),
          $3::bigint,
          $4::bigint,
          $5::bigint,
          $6::bigint,
          NOW()
        FROM hero_stage_slots h
        WHERE h.id = $1::uuid
        ON CONFLICT (slot_id, metric_date)
        DO UPDATE SET
          product_line_id = COALESCE(EXCLUDED.product_line_id, hero_stage_metrics.product_line_id),
          impressions = hero_stage_metrics.impressions + EXCLUDED.impressions,
          filmstrip_opens = hero_stage_metrics.filmstrip_opens + EXCLUDED.filmstrip_opens,
          line_cta_clicks = hero_stage_metrics.line_cta_clicks + EXCLUDED.line_cta_clicks,
          tryon_launches = hero_stage_metrics.tryon_launches + EXCLUDED.tryon_launches,
          updated_at = NOW()
        RETURNING slot_id
        `,
        [
          slotId,
          productLineId,
          impressionsDelta,
          filmstripOpensDelta,
          lineCtaClicksDelta,
          tryonLaunchesDelta,
        ],
      );
      return { accepted: true, recorded: res.rows.length > 0 };
    } catch (error: unknown) {
      const pgCode =
        typeof error === 'object' && error !== null && 'code' in error
          ? String((error as { code?: unknown }).code ?? '')
          : '';
      if (pgCode === '23503' || pgCode === '22P02') {
        return { accepted: true, recorded: false };
      }
      throw error;
    }
  }

  // ==========================================================================
  // 4. Asset Reference Lock for media-pipeline
  // ==========================================================================

  async getAssetUsage(assetId: string): Promise<HeroAssetUsageResult> {
    const trimmed = assetId.trim();
    if (!trimmed) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'assetId không hợp lệ.',
      );
    }

    const res = await this.db.query<HeroStageSlotRow>(
      `
      SELECT h.*, c.slug AS campaign_slug, c.name AS campaign_name, c.status AS campaign_status
      FROM hero_stage_slots h
      LEFT JOIN marketing_campaigns c ON c.id = h.campaign_id
      WHERE (
        h.video_desktop_asset_id = $1
        OR h.video_mobile_asset_id = $1
        OR h.poster_image_asset_id = $1
      )
        AND h.status IN ('SCHEDULED', 'ACTIVE')
        AND h.ends_at > NOW()
      ORDER BY h.priority DESC, h.ends_at DESC
      `,
      [trimmed],
    );

    const slots: HeroAssetUsageItem[] = res.rows.map((row) => {
      const mediaRole: HeroAssetUsageItem['mediaRole'] =
        row.video_desktop_asset_id === trimmed
          ? 'VIDEO_DESKTOP'
          : row.video_mobile_asset_id === trimmed
            ? 'VIDEO_MOBILE'
            : 'POSTER';
      return {
        slotId: row.id,
        campaignId: row.campaign_id ?? null,
        campaignName: row.campaign_name ?? row.headline_vi,
        headlineVi: row.headline_vi,
        status: row.status,
        endsAt: toIso(row.ends_at),
        mediaRole,
      };
    });

    const primary = slots[0] ?? null;
    return {
      assetId: trimmed,
      inUse: slots.length > 0,
      activeOrScheduledCount: slots.length,
      campaignId: primary?.campaignId ?? null,
      campaignName: primary?.campaignName ?? null,
      endsAt: primary?.endsAt ?? null,
      slotIds: slots.map((s) => s.slotId),
      slots,
    };
  }

  async handleAssetDeleted(
    assetId: string,
    deletedBy?: string | null,
  ): Promise<HeroAssetDeletedResult> {
    const trimmed = assetId.trim();
    if (!trimmed) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'assetId không hợp lệ.',
      );
    }

    return this.db.transaction(async (tx) => {
      const found = await tx.query<HeroStageSlotRow>(
        `
        SELECT *
        FROM hero_stage_slots
        WHERE video_desktop_asset_id = $1
           OR video_mobile_asset_id = $1
           OR poster_image_asset_id = $1
        FOR UPDATE
        `,
        [trimmed],
      );

      const affectedSlotIds: string[] = [];
      const pausedSlotIds: string[] = [];
      const fallbackPosterSlotIds: string[] = [];
      const updatedSlots: HeroAssetDeletedResult['updatedSlots'] = [];

      for (const row of found.rows) {
        const nextDesktopAssetId =
          row.video_desktop_asset_id === trimmed ? null : row.video_desktop_asset_id;
        const nextDesktopUrl =
          row.video_desktop_asset_id === trimmed ? null : row.video_desktop_url;
        const nextMobileAssetId =
          row.video_mobile_asset_id === trimmed ? null : row.video_mobile_asset_id;
        const nextMobileUrl =
          row.video_mobile_asset_id === trimmed ? null : row.video_mobile_url;
        const nextPosterAssetId =
          row.poster_image_asset_id === trimmed ? null : row.poster_image_asset_id;
        const nextPosterUrl =
          row.poster_image_asset_id === trimmed ? null : row.poster_image_url;

        const videoMissingNow = !normalizeUrl(nextDesktopUrl) && !normalizeUrl(nextMobileUrl);
        let nextStatus: HeroSlotStatus = row.status;
        if (
          videoMissingNow &&
          row.slot_kind !== 'DEFAULT_FALLBACK' &&
          row.on_video_missing_policy === 'AUTO_UNPUBLISH_HERO' &&
          (row.status === 'ACTIVE' || row.status === 'SCHEDULED')
        ) {
          nextStatus = 'PAUSED';
          pausedSlotIds.push(row.id);
        } else {
          fallbackPosterSlotIds.push(row.id);
        }

        await tx.query(
          `
          UPDATE hero_stage_slots
          SET
            video_desktop_asset_id = $2,
            video_desktop_url = $3,
            video_mobile_asset_id = $4,
            video_mobile_url = $5,
            poster_image_asset_id = $6,
            poster_image_url = $7,
            status = $8,
            updated_by = COALESCE($9, updated_by),
            updated_at = NOW()
          WHERE id = $1::uuid
          `,
          [
            row.id,
            nextDesktopAssetId,
            nextDesktopUrl,
            nextMobileAssetId,
            nextMobileUrl,
            nextPosterAssetId,
            nextPosterUrl,
            nextStatus,
            deletedBy ?? null,
          ],
        );

        affectedSlotIds.push(row.id);
        updatedSlots.push({
          slotId: row.id,
          campaignId: row.campaign_id ?? null,
          previousStatus: row.status,
          newStatus: nextStatus,
          policyApplied: row.on_video_missing_policy,
        });
      }

      return {
        assetId: trimmed,
        affectedSlotIds,
        pausedSlotIds,
        fallbackPosterSlotIds,
        updatedSlots,
      };
    });
  }
}
