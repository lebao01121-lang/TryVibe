import { randomUUID } from 'node:crypto';
import {
  HttpStatus,
  Inject,
  Injectable,
  Optional,
  type OnApplicationShutdown,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { z } from 'zod';
import {
  CampaignStatus,
  CampaignType,
  ErrorCode,
  EVENT_NAMES,
  FlashSaleStatus,
  PromoBannerPlacement,
} from '@atelier/contracts';
import { insertOutboxEvent, type AtelierDbExecutor } from '@atelier/db-client';
import { createLogger } from '@atelier/observability';
import { PaymentRedisService } from '../cache/payment-redis.service';
import { PaymentApiException } from '../common/payment-api.exception';
import {
  PAYMENT_CONFIG_TOKEN,
  SERVICE_NAME,
  type PaymentPromoConfig,
} from '../config/env';
import { PaymentDbService } from '../db/payment-db.service';
import {
  evaluateMarginGuard,
  fetchInternalSkuCostsMap,
  MARGIN_GUARD_BLOCKED_MESSAGE,
} from './margin-guard.util';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FLASH_SALE_ACTIVATED_EVENT = EVENT_NAMES.FLASH_SALE_ACTIVATED;

const CampaignTypeEnum = z.enum([
  CampaignType.SEASONAL_DROP,
  CampaignType.FLASH_SALE,
  CampaignType.CLEARANCE,
  CampaignType.KOL_COLLAB,
  CampaignType.VIP_PRIVATE,
]);
const CampaignStatusEnum = z.enum([
  CampaignStatus.DRAFT,
  CampaignStatus.SCHEDULED,
  CampaignStatus.ACTIVE,
  CampaignStatus.ENDED,
  CampaignStatus.PAUSED,
]);
const FlashSaleStatusEnum = z.enum([
  FlashSaleStatus.SCHEDULED,
  FlashSaleStatus.ACTIVE,
  FlashSaleStatus.ENDED,
  FlashSaleStatus.CANCELLED,
]);
const PromoBannerPlacementEnum = z.enum([
  PromoBannerPlacement.TOPBAR_ANNOUNCEMENT,
  PromoBannerPlacement.HERO_POPUP,
  PromoBannerPlacement.COLLECTION_RIBBON,
]);

const CreateCampaignBodySchema = z.object({
  code: z.string().trim().min(2).max(64).optional(),
  slug: z.string().trim().min(2).max(120).optional(),
  name: z.string().trim().min(2).max(255),
  subtitle: z.string().max(300).nullable().optional(),
  description: z.string().max(2000).nullable().optional(),
  type: CampaignTypeEnum.optional(),
  campaignType: CampaignTypeEnum.optional(),
  status: CampaignStatusEnum.default('SCHEDULED'),
  heroImageUrl: z.string().max(1000).nullable().optional(),
  heroBannerUrl: z.string().max(1000).nullable().optional(),
  bannerHeadline: z.string().max(255).nullable().optional(),
  ctaLabel: z.string().max(120).nullable().optional(),
  ctaUrl: z.string().max(500).nullable().optional(),
  targetCategorySlugs: z.array(z.string().trim().min(1)).default([]),
  targetProductIds: z.array(z.string().trim().min(1)).default([]),
  budgetVnd: z.coerce.number().int().nonnegative().nullable().optional(),
  spentVnd: z.coerce.number().int().nonnegative().default(0),
  expectedDemandUpliftPct: z.coerce.number().int().min(0).max(1000).nullable().optional(),
  demandNotes: z.string().max(1000).nullable().optional(),
  startsAt: z.string().nullable().optional(),
  endsAt: z.string().nullable().optional(),
});

const UpdateCampaignBodySchema = z.object({
  slug: z.string().trim().min(2).max(120).optional(),
  name: z.string().trim().min(2).max(255).optional(),
  subtitle: z.string().max(300).nullable().optional(),
  description: z.string().max(2000).nullable().optional(),
  type: CampaignTypeEnum.optional(),
  campaignType: CampaignTypeEnum.optional(),
  status: CampaignStatusEnum.optional(),
  heroImageUrl: z.string().max(1000).nullable().optional(),
  heroBannerUrl: z.string().max(1000).nullable().optional(),
  bannerHeadline: z.string().max(255).nullable().optional(),
  ctaLabel: z.string().max(120).nullable().optional(),
  ctaUrl: z.string().max(500).nullable().optional(),
  targetCategorySlugs: z.array(z.string().trim().min(1)).optional(),
  targetProductIds: z.array(z.string().trim().min(1)).optional(),
  budgetVnd: z.coerce.number().int().nonnegative().nullable().optional(),
  spentVnd: z.coerce.number().int().nonnegative().optional(),
  expectedDemandUpliftPct: z.coerce.number().int().min(0).max(1000).nullable().optional(),
  demandNotes: z.string().max(1000).nullable().optional(),
  startsAt: z.string().nullable().optional(),
  endsAt: z.string().nullable().optional(),
});

const FlashSaleItemInputSchema = z.object({
  productId: z.string().trim().min(1).max(128),
  skuId: z.string().trim().min(1).max(128),
  skuCode: z.string().trim().max(64).nullable().optional(),
  productName: z.string().trim().max(255).nullable().optional(),
  regularPriceVnd: z.coerce.number().int().nonnegative().optional(),
  originalPriceVnd: z.coerce.number().int().nonnegative().optional(),
  flashPriceVnd: z.coerce.number().int().nonnegative(),
  flashQuota: z.coerce.number().int().positive(),
  perUserLimit: z.coerce.number().int().positive().default(1),
  minMarginGuardPct: z.coerce.number().min(0).max(95).nullable().optional(),
  /** Strictly internal optional input for margin guard validation — never stored or returned */
  unitCostVnd: z.coerce.number().int().nonnegative().nullable().optional(),
});

const CreateFlashSaleBodySchema = z.object({
  campaignId: z.string().regex(UUID_REGEX).nullable().optional(),
  code: z.string().trim().min(2).max(64).optional(),
  name: z.string().trim().min(2).max(255),
  description: z.string().max(2000).nullable().optional(),
  status: FlashSaleStatusEnum.optional(),
  startsAt: z.string().min(1),
  endsAt: z.string().min(1),
  items: z.array(FlashSaleItemInputSchema).min(1),
});

const UpdateFlashSaleBodySchema = z.object({
  campaignId: z.string().regex(UUID_REGEX).nullable().optional(),
  name: z.string().trim().min(2).max(255).optional(),
  description: z.string().max(2000).nullable().optional(),
  status: FlashSaleStatusEnum.optional(),
  startsAt: z.string().min(1).optional(),
  endsAt: z.string().min(1).optional(),
  items: z.array(FlashSaleItemInputSchema).min(1).optional(),
});

const SingleReserveFlashSaleSchema = z.object({
  flashSaleId: z.string().regex(UUID_REGEX).optional(),
  skuId: z.string().trim().min(1).max(128),
  qty: z.coerce.number().int().positive().default(1),
  userId: z.string().trim().min(1).max(128),
  orderId: z.string().trim().min(1).max(128),
  nowIso: z.string().optional(),
});

const BatchReserveFlashSaleSchema = z.object({
  orderId: z.string().trim().min(1).max(128),
  userId: z.string().trim().min(1).max(128),
  nowIso: z.string().optional(),
  items: z
    .array(
      z.object({
        flashSaleId: z.string().regex(UUID_REGEX).optional(),
        skuId: z.string().trim().min(1).max(128),
        qty: z.coerce.number().int().positive().default(1),
      }),
    )
    .min(1),
});

const ReleaseFlashSaleSchema = z.object({
  orderId: z.string().trim().min(1).max(128),
  flashSaleId: z.string().regex(UUID_REGEX).optional(),
  skuId: z.string().trim().min(1).max(128).optional(),
  reason: z.string().max(300).optional(),
});

const CreatePromoBannerSchema = z.object({
  campaignId: z.string().regex(UUID_REGEX).nullable().optional(),
  placement: PromoBannerPlacementEnum.default('TOPBAR_ANNOUNCEMENT'),
  title: z.string().trim().min(1).max(255),
  message: z.string().max(1000).nullable().optional(),
  subtitle: z.string().max(1000).nullable().optional(),
  badgeText: z.string().max(64).nullable().optional(),
  ctaLabel: z.string().max(120).nullable().optional(),
  ctaUrl: z.string().max(500).nullable().optional(),
  imageUrl: z.string().max(1000).nullable().optional(),
  themeVariant: z.string().trim().max(32).default('ATELIER_GOLD'),
  priority: z.coerce.number().int().min(0).max(1000).default(10),
  isActive: z.boolean().default(true),
  startsAt: z.string().nullable().optional(),
  endsAt: z.string().nullable().optional(),
});

const UpdatePromoBannerSchema = z.object({
  campaignId: z.string().regex(UUID_REGEX).nullable().optional(),
  placement: PromoBannerPlacementEnum.optional(),
  title: z.string().trim().min(1).max(255).optional(),
  message: z.string().max(1000).nullable().optional(),
  subtitle: z.string().max(1000).nullable().optional(),
  badgeText: z.string().max(64).nullable().optional(),
  ctaLabel: z.string().max(120).nullable().optional(),
  ctaUrl: z.string().max(500).nullable().optional(),
  imageUrl: z.string().max(1000).nullable().optional(),
  themeVariant: z.string().trim().max(32).optional(),
  priority: z.coerce.number().int().min(0).max(1000).optional(),
  isActive: z.boolean().optional(),
  startsAt: z.string().nullable().optional(),
  endsAt: z.string().nullable().optional(),
});

interface MarketingCampaignRow {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  campaign_type: 'SEASONAL_DROP' | 'FLASH_SALE' | 'CLEARANCE' | 'KOL_COLLAB' | 'VIP_PRIVATE';
  status: 'DRAFT' | 'SCHEDULED' | 'ACTIVE' | 'ENDED' | 'PAUSED';
  hero_image_url: string | null;
  banner_headline: string | null;
  cta_label: string | null;
  cta_url: string | null;
  target_category_slugs_jsonb: string[] | string | null;
  target_product_ids_jsonb: string[] | string | null;
  budget_vnd: string | number | bigint;
  spent_vnd: string | number | bigint;
  expected_demand_uplift_pct: number | null;
  demand_notes: string | null;
  starts_at: Date | string;
  ends_at: Date | string;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface FlashSaleEventRow {
  id: string;
  campaign_id: string | null;
  code: string;
  name: string;
  description: string | null;
  status: 'SCHEDULED' | 'PENDING_HITL_APPROVAL' | 'ACTIVE' | 'ENDED' | 'CANCELLED';
  starts_at: Date | string;
  ends_at: Date | string;
  activated_outbox_emitted: boolean;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface FlashSaleItemRow {
  id: string;
  flash_sale_id: string;
  product_id: string;
  sku_id: string;
  sku_code: string | null;
  product_name: string | null;
  regular_price_vnd: string | number | bigint;
  flash_price_vnd: string | number | bigint;
  flash_quota: number;
  flash_sold: number;
  per_user_limit: number;
  min_margin_guard_pct: string | number | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface FlashSaleReservationRow {
  id: string;
  flash_sale_id: string;
  flash_sale_item_id: string;
  sku_id: string;
  order_id: string;
  user_id: string;
  qty: number;
  flash_price_vnd: string | number | bigint;
  status: 'RESERVED' | 'CONFIRMED' | 'RELEASED';
  created_at: Date | string;
}

interface PromoBannerRow {
  id: string;
  campaign_id: string | null;
  placement: 'TOPBAR_ANNOUNCEMENT' | 'HERO_POPUP' | 'COLLECTION_RIBBON';
  title: string;
  subtitle: string | null;
  badge_text: string | null;
  cta_label: string | null;
  cta_url: string | null;
  image_url: string | null;
  theme_variant: string;
  priority: number;
  is_active: boolean;
  starts_at: Date | string;
  ends_at: Date | string;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface MarketingCampaignAdminDto {
  id: string;
  code: string;
  slug: string;
  name: string;
  subtitle: string | null;
  description: string | null;
  type: MarketingCampaignRow['campaign_type'];
  campaignType: MarketingCampaignRow['campaign_type'];
  status: MarketingCampaignRow['status'];
  heroImageUrl: string | null;
  heroBannerUrl: string | null;
  bannerHeadline: string | null;
  ctaLabel: string | null;
  ctaUrl: string | null;
  targetCategorySlugs: string[];
  targetProductIds: string[];
  budgetVnd: number;
  spentVnd: number;
  expectedDemandUpliftPct: number | null;
  demandNotes: string | null;
  startsAt: string;
  endsAt: string;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PublicMarketingCampaignDto {
  id: string;
  code: string;
  slug: string;
  name: string;
  subtitle: string | null;
  description: string | null;
  type: MarketingCampaignRow['campaign_type'];
  campaignType: MarketingCampaignRow['campaign_type'];
  status: MarketingCampaignRow['status'];
  heroImageUrl: string | null;
  heroBannerUrl: string | null;
  bannerHeadline: string | null;
  ctaLabel: string | null;
  ctaUrl: string | null;
  targetCategorySlugs: string[];
  targetProductIds: string[];
  startsAt: string;
  endsAt: string;
}

/**
 * STRICT PARTNER PORTAL ISOLATION:
 * Contains ONLY schedule windows, target categories & demand signal.
 * ZERO marketing budget, ZERO spent, ZERO KOL commissions, ZERO margins!
 */
export interface PartnerSeasonalDemandSignalItem {
  id: string;
  code: string;
  slug: string;
  name: string;
  campaignType: MarketingCampaignRow['campaign_type'];
  status: MarketingCampaignRow['status'];
  startsAt: string;
  endsAt: string;
  targetCategorySlugs: string[];
  targetCategories: string[];
  demandLevel: 'HIGH' | 'MEDIUM' | 'PEAK';
  expectedDemandUpliftPct: number | null;
  leadTimeNote: string;
  recommendedPrepWindowDays: number;
}

export interface FlashSaleItemDto {
  id: string;
  flashSaleId: string;
  productId: string;
  skuId: string;
  skuCode: string | null;
  productName: string | null;
  regularPriceVnd: number;
  originalPriceVnd: number;
  flashPriceVnd: number;
  discountPct: number;
  flashQuota: number;
  flashSold: number;
  remainingQuota: number;
  soldPct: number;
  perUserLimit: number;
  minMarginGuardPct?: number | null;
}

export interface FlashSaleEventDto {
  id: string;
  campaignId: string | null;
  code: string;
  name: string;
  description: string | null;
  status: FlashSaleEventRow['status'];
  startsAt: string;
  endsAt: string;
  remainingSeconds: number;
  items: FlashSaleItemDto[];
  createdAt: string;
  updatedAt: string;
}

export interface FlashSaleReserveResult {
  reserved: true;
  appliedFlashPrice: true;
  idempotentReplay: boolean;
  reservationId: string;
  flashSaleId: string;
  flashSaleItemId: string;
  skuId: string;
  qty: number;
  flashPriceVnd: number;
  regularPriceVnd: number;
  flashSold: number;
  flashQuota: number;
  remainingQuota: number;
  userBought: number;
  perUserLimit: number;
  endsAt: string;
}

export interface FlashSaleReleaseResult {
  orderId: string;
  releasedCount: number;
  releasedItems: Array<{
    flashSaleId: string;
    flashSaleItemId: string;
    skuId: string;
    qty: number;
  }>;
}

export interface PromoBannerDto {
  id: string;
  campaignId: string | null;
  placement: PromoBannerRow['placement'];
  title: string;
  message: string;
  subtitle: string | null;
  badgeText: string | null;
  ctaLabel: string | null;
  ctaUrl: string | null;
  imageUrl: string | null;
  themeVariant: string;
  priority: number;
  isActive: boolean;
  dismissible: boolean;
  startsAt: string;
  endsAt: string;
  createdAt: string;
  updatedAt: string;
}

function toIso(value: Date | string | null | undefined): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString();
  }
  return new Date().toISOString();
}

function parseStringArray(raw: string[] | string | null | undefined): string[] {
  if (Array.isArray(raw)) {
    return raw.map((v) => String(v)).filter((s) => s.trim().length > 0);
  }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed)
        ? parsed.map((v) => String(v)).filter((s) => s.trim().length > 0)
        : [];
    } catch {
      return [];
    }
  }
  return [];
}

function slugifyVietnamese(raw: string): string {
  const normalized = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return normalized.slice(0, 100) || `campaign-${Date.now()}`;
}

@Injectable()
export class CampaignsFlashSaleService
  implements OnModuleInit, OnApplicationShutdown, OnModuleDestroy
{
  private readonly logger = createLogger(`${SERVICE_NAME}:campaigns-flash-sale`);
  private lifecycleTimer: ReturnType<typeof setInterval> | null = null;
  private lifecycleRunning = false;

  constructor(
    private readonly db: PaymentDbService,
    private readonly redis: PaymentRedisService,
    @Optional()
    @Inject(PAYMENT_CONFIG_TOKEN)
    private readonly config?: PaymentPromoConfig,
  ) {}

  onModuleInit(): void {
    if (this.config?.nodeEnv === 'test') {
      return;
    }
    this.lifecycleTimer = setInterval(() => {
      void this.runLifecycleTickSafe();
    }, 30_000);
    this.lifecycleTimer.unref?.();
  }

  onApplicationShutdown(): void {
    this.stopTimer();
  }

  onModuleDestroy(): void {
    this.stopTimer();
  }

  private stopTimer(): void {
    if (this.lifecycleTimer) {
      clearInterval(this.lifecycleTimer);
      this.lifecycleTimer = null;
    }
  }

  private async runLifecycleTickSafe(): Promise<void> {
    if (this.lifecycleRunning || !this.db.isReady()) {
      return;
    }
    this.lifecycleRunning = true;
    try {
      await this.syncScheduledTransitions();
    } catch (error: unknown) {
      this.logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'Non-fatal error in marketing campaign/flash-sale lifecycle tick',
      );
    } finally {
      this.lifecycleRunning = false;
    }
  }

  /**
   * Auto-transitions SCHEDULED -> ACTIVE -> ENDED/EXPIRED synchronously across:
   * - marketing_campaigns
   * - hero_stage_slots
   * - flash_sale_events
   * - promo_banners
   * - campaign promotions
   * - catalog-lookbook editorial articles (auto_expire_with_campaign)
   * and emits `flash_sale.activated` via transactional Outbox when a flash sale activates.
   */
  async syncScheduledTransitions(nowOverride?: Date | string): Promise<{
    campaignsActivated: number;
    campaignsEnded: number;
    heroSlotsActivated: number;
    heroSlotsExpired: number;
    flashSalesActivated: number;
    flashSalesEnded: number;
    bannersExpired: number;
    promotionsExpired: number;
    editorialExpireNotified: number;
    outboxEventsEmitted: number;
  }> {
    const effectiveNow =
      nowOverride instanceof Date
        ? nowOverride
        : typeof nowOverride === 'string' && nowOverride.trim().length > 0
          ? new Date(nowOverride)
          : new Date();
    const nowIso = Number.isNaN(effectiveNow.getTime())
      ? new Date().toISOString()
      : effectiveNow.toISOString();

    const endedCampaignIds: string[] = [];

    const txResult = await this.db.transaction(async (tx) => {
      const campAct = await tx.query<{ id: string }>(
        `
        UPDATE marketing_campaigns
        SET status = 'ACTIVE', updated_at = NOW()
        WHERE status = 'SCHEDULED'
          AND starts_at <= $1::timestamptz
          AND ends_at > $1::timestamptz
        RETURNING id
        `,
        [nowIso],
      );

      const campEnd = await tx.query<{ id: string }>(
        `
        UPDATE marketing_campaigns
        SET status = 'ENDED', updated_at = NOW()
        WHERE status IN ('SCHEDULED', 'ACTIVE')
          AND ends_at <= $1::timestamptz
        RETURNING id
        `,
        [nowIso],
      );
      for (const row of campEnd.rows) {
        endedCampaignIds.push(row.id);
      }

      const heroAct = await tx.query<{ id: string }>(
        `
        UPDATE hero_stage_slots
        SET status = 'ACTIVE', updated_at = NOW()
        WHERE slot_kind = 'CAMPAIGN_TAKEOVER'
          AND status = 'SCHEDULED'
          AND COALESCE(teaser_starts_at, starts_at) <= $1::timestamptz
          AND ends_at > $1::timestamptz
        RETURNING id
        `,
        [nowIso],
      );

      const heroExp = await tx.query<{ id: string }>(
        `
        UPDATE hero_stage_slots
        SET status = 'EXPIRED', updated_at = NOW()
        WHERE slot_kind = 'CAMPAIGN_TAKEOVER'
          AND status IN ('SCHEDULED', 'ACTIVE')
          AND (
            ends_at <= $1::timestamptz
            OR ($2::uuid[] IS NOT NULL AND campaign_id = ANY($2::uuid[]))
          )
        RETURNING id
        `,
        [nowIso, endedCampaignIds.length > 0 ? endedCampaignIds : null],
      );

      const flashAct = await tx.query<FlashSaleEventRow>(
        `
        UPDATE flash_sale_events
        SET status = 'ACTIVE', updated_at = NOW()
        WHERE status = 'SCHEDULED'
          AND starts_at <= $1::timestamptz
          AND ends_at > $1::timestamptz
        RETURNING *
        `,
        [nowIso],
      );

      const flashEnd = await tx.query<{ id: string }>(
        `
        UPDATE flash_sale_events
        SET status = 'ENDED', updated_at = NOW()
        WHERE status IN ('SCHEDULED', 'ACTIVE')
          AND (
            ends_at <= $1::timestamptz
            OR ($2::uuid[] IS NOT NULL AND campaign_id = ANY($2::uuid[]))
          )
        RETURNING id
        `,
        [nowIso, endedCampaignIds.length > 0 ? endedCampaignIds : null],
      );

      const bannersExp = await tx.query<{ id: string }>(
        `
        UPDATE promo_banners
        SET is_active = FALSE, updated_at = NOW()
        WHERE is_active = TRUE
          AND (
            ends_at <= $1::timestamptz
            OR ($2::uuid[] IS NOT NULL AND campaign_id = ANY($2::uuid[]))
          )
        RETURNING id
        `,
        [nowIso, endedCampaignIds.length > 0 ? endedCampaignIds : null],
      );

      const promosExp = await tx.query<{ id: string }>(
        `
        UPDATE promotions
        SET status = 'EXPIRED', updated_at = NOW()
        WHERE status = 'ACTIVE'
          AND (
            end_at <= $1::timestamptz
            OR ($2::uuid[] IS NOT NULL AND campaign_id = ANY($2::uuid[]))
          )
        RETURNING id
        `,
        [nowIso, endedCampaignIds.length > 0 ? endedCampaignIds : null],
      );

      // Emit flash_sale.activated for any ACTIVE flash sale whose Outbox event has not been emitted yet
      const needEmitRes = await tx.query<FlashSaleEventRow>(
        `
        SELECT *
        FROM flash_sale_events
        WHERE status = 'ACTIVE'
          AND activated_outbox_emitted = FALSE
          AND ends_at > $1::timestamptz
        `,
        [nowIso],
      );

      let outboxEventsEmitted = 0;
      for (const evt of needEmitRes.rows) {
        const itemsRes = await tx.query<FlashSaleItemRow>(
          `SELECT * FROM flash_sale_items WHERE flash_sale_id = $1::uuid ORDER BY created_at ASC`,
          [evt.id],
        );

        await tx.query(
          `UPDATE flash_sale_events SET activated_outbox_emitted = TRUE, updated_at = NOW() WHERE id = $1::uuid`,
          [evt.id],
        );

        await insertOutboxEvent(tx, {
          eventId: `flash_sale.activated:${evt.id}`,
          eventType: FLASH_SALE_ACTIVATED_EVENT,
          routingKey: FLASH_SALE_ACTIVATED_EVENT,
          aggregateType: 'flash_sale',
          aggregateId: evt.id,
          correlationId: `flash-sale-activate-${evt.id.slice(0, 8)}`,
          payload: {
            flashSaleId: evt.id,
            code: evt.code,
            name: evt.name,
            campaignId: evt.campaign_id,
            startsAt: toIso(evt.starts_at),
            endsAt: toIso(evt.ends_at),
            activatedAt: nowIso,
            items: itemsRes.rows.map((it) => ({
              flashSaleItemId: it.id,
              productId: it.product_id,
              skuId: it.sku_id,
              skuCode: it.sku_code,
              productName: it.product_name,
              regularPriceVnd: Number(it.regular_price_vnd),
              flashPriceVnd: Number(it.flash_price_vnd),
              flashQuota: Number(it.flash_quota),
              perUserLimit: Number(it.per_user_limit),
            })),
          },
        });
        outboxEventsEmitted += 1;
      }

      return {
        campaignsActivated: campAct.rows.length,
        campaignsEnded: campEnd.rows.length,
        heroSlotsActivated: heroAct.rows.length,
        heroSlotsExpired: heroExp.rows.length,
        flashSalesActivated: flashAct.rows.length,
        flashSalesEnded: flashEnd.rows.length,
        bannersExpired: bannersExp.rows.length,
        promotionsExpired: promosExp.rows.length,
        outboxEventsEmitted,
      };
    });

    // Notify catalog-lookbook to auto-expire editorial articles linked to ended campaigns
    let editorialExpireNotified = 0;
    for (const endedCampaignId of endedCampaignIds) {
      const ok = await this.notifyCatalogEditorialExpire(endedCampaignId);
      if (ok) {
        editorialExpireNotified += 1;
      }
    }

    return {
      ...txResult,
      editorialExpireNotified,
    };
  }

  private async notifyCatalogEditorialExpire(campaignId: string): Promise<boolean> {
    const catalogUrl = this.config?.upstreams?.catalogLookbookServiceUrl?.trim();
    if (!catalogUrl || this.config?.nodeEnv === 'test') {
      return false;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3_000);
    try {
      const resp = await fetch(
        `${catalogUrl.replace(/\/+$/, '')}/internal/catalog/editorial-articles/expire-by-campaign/${encodeURIComponent(campaignId)}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-internal-secret': this.config?.internalServiceSecret ?? '',
          },
          body: JSON.stringify({ campaignId, reason: 'CAMPAIGN_ENDED' }),
          signal: controller.signal,
        },
      );
      return resp.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  // ==========================================================================
  // 1. Marketing Campaigns CRUD + Public + Partner Seasonal Demand Signals
  // ==========================================================================

  private mapCampaignAdmin(row: MarketingCampaignRow): MarketingCampaignAdminDto {
    return {
      id: row.id,
      code: row.slug.toUpperCase(),
      slug: row.slug,
      name: row.name,
      subtitle: row.banner_headline ?? null,
      description: row.description ?? null,
      type: row.campaign_type,
      campaignType: row.campaign_type,
      status: row.status,
      heroImageUrl: row.hero_image_url ?? null,
      heroBannerUrl: row.hero_image_url ?? null,
      bannerHeadline: row.banner_headline ?? null,
      ctaLabel: row.cta_label ?? null,
      ctaUrl: row.cta_url ?? null,
      targetCategorySlugs: parseStringArray(row.target_category_slugs_jsonb),
      targetProductIds: parseStringArray(row.target_product_ids_jsonb),
      budgetVnd: Number(row.budget_vnd ?? 0),
      spentVnd: Number(row.spent_vnd ?? 0),
      expectedDemandUpliftPct:
        row.expected_demand_uplift_pct !== null && row.expected_demand_uplift_pct !== undefined
          ? Number(row.expected_demand_uplift_pct)
          : null,
      demandNotes: row.demand_notes ?? null,
      startsAt: toIso(row.starts_at),
      endsAt: toIso(row.ends_at),
      createdBy: row.created_by ?? null,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  private mapCampaignPublic(row: MarketingCampaignRow): PublicMarketingCampaignDto {
    return {
      id: row.id,
      code: row.slug.toUpperCase(),
      slug: row.slug,
      name: row.name,
      subtitle: row.banner_headline ?? null,
      description: row.description ?? null,
      type: row.campaign_type,
      campaignType: row.campaign_type,
      status: row.status,
      heroImageUrl: row.hero_image_url ?? null,
      heroBannerUrl: row.hero_image_url ?? null,
      bannerHeadline: row.banner_headline ?? null,
      ctaLabel: row.cta_label ?? null,
      ctaUrl: row.cta_url ?? null,
      targetCategorySlugs: parseStringArray(row.target_category_slugs_jsonb),
      targetProductIds: parseStringArray(row.target_product_ids_jsonb),
      startsAt: toIso(row.starts_at),
      endsAt: toIso(row.ends_at),
    };
  }

  async listCampaigns(rawQuery: Record<string, unknown> = {}): Promise<{
    items: MarketingCampaignAdminDto[];
    total: number;
  }> {
    await this.syncScheduledTransitions();
    const clauses: string[] = [];
    const params: unknown[] = [];

    const status = typeof rawQuery.status === 'string' ? rawQuery.status.trim().toUpperCase() : '';
    if (status && status !== 'ALL') {
      params.push(status);
      clauses.push(`status = $${params.length}`);
    }
    const campaignType =
      typeof rawQuery.campaignType === 'string' ? rawQuery.campaignType.trim().toUpperCase() : '';
    if (campaignType && campaignType !== 'ALL') {
      params.push(campaignType);
      clauses.push(`campaign_type = $${params.length}`);
    }
    const q = typeof rawQuery.q === 'string' ? rawQuery.q.trim() : '';
    if (q) {
      params.push(`%${q}%`);
      clauses.push(`(name ILIKE $${params.length} OR slug ILIKE $${params.length})`);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const res = await this.db.query<MarketingCampaignRow>(
      `
      SELECT * FROM marketing_campaigns
      ${whereSql}
      ORDER BY
        CASE status WHEN 'ACTIVE' THEN 0 WHEN 'SCHEDULED' THEN 1 WHEN 'DRAFT' THEN 2 ELSE 3 END ASC,
        starts_at ASC,
        created_at DESC
      `,
      params,
    );
    const items = res.rows.map((r) => this.mapCampaignAdmin(r));
    return { items, total: items.length };
  }

  async listPublicCampaigns(): Promise<PublicMarketingCampaignDto[]> {
    await this.syncScheduledTransitions();
    const res = await this.db.query<MarketingCampaignRow>(
      `
      SELECT * FROM marketing_campaigns
      WHERE status IN ('ACTIVE', 'SCHEDULED')
        AND campaign_type <> 'VIP_PRIVATE'
        AND ends_at > NOW()
      ORDER BY CASE status WHEN 'ACTIVE' THEN 0 ELSE 1 END ASC, starts_at ASC
      `,
    );
    return res.rows.map((r) => this.mapCampaignPublic(r));
  }

  async getPublicCampaignBySlug(slug: string): Promise<
    PublicMarketingCampaignDto & {
      flashSales: FlashSaleEventDto[];
      banners: PromoBannerDto[];
    }
  > {
    await this.syncScheduledTransitions();
    const trimmed = slug.trim().toLowerCase();
    const res = await this.db.query<MarketingCampaignRow>(
      `
      SELECT * FROM marketing_campaigns
      WHERE LOWER(slug) = $1
        AND status IN ('ACTIVE', 'SCHEDULED', 'ENDED')
        AND campaign_type <> 'VIP_PRIVATE'
      LIMIT 1
      `,
      [trimmed],
    );
    const row = res.rows[0];
    if (!row) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy chiến dịch "${slug}". / Campaign not found.`,
      );
    }

    const isEnded = row.status === 'ENDED' || new Date(row.ends_at).getTime() <= Date.now();
    if (isEnded) {
      return {
        ...this.mapCampaignPublic({ ...row, status: 'ENDED' }),
        heroImageUrl: null,
        heroBannerUrl: null,
        flashSales: [],
        banners: [],
      };
    }

    const [flashRes, bannerRes] = await Promise.all([
      this.db.query<FlashSaleEventRow>(
        `
        SELECT * FROM flash_sale_events
        WHERE campaign_id = $1::uuid AND status IN ('ACTIVE', 'SCHEDULED') AND ends_at > NOW()
        ORDER BY starts_at ASC
        `,
        [row.id],
      ),
      this.db.query<PromoBannerRow>(
        `
        SELECT * FROM promo_banners
        WHERE campaign_id = $1::uuid AND is_active = TRUE AND starts_at <= NOW() AND ends_at >= NOW()
        ORDER BY priority ASC, created_at DESC
        `,
        [row.id],
      ),
    ]);

    const flashSales = await this.hydrateFlashSales(flashRes.rows, false);
    return {
      ...this.mapCampaignPublic(row),
      flashSales,
      banners: bannerRes.rows.map((b) => this.mapBannerRow(b)),
    };
  }

  /**
   * Partner Portal Isolation:
   * Returns ONLY schedule timeframes, target categories & high-level demand signals.
   * ZERO budget, ZERO spent, ZERO KOL commissions, ZERO internal margins!
   */
  async listPartnerDemandSignals(): Promise<{
    items: PartnerSeasonalDemandSignalItem[];
    generatedAt: string;
  }> {
    await this.syncScheduledTransitions();
    const res = await this.db.query<MarketingCampaignRow>(
      `
      SELECT
        id, slug, name, campaign_type, status,
        target_category_slugs_jsonb, expected_demand_uplift_pct, demand_notes,
        starts_at, ends_at
      FROM marketing_campaigns
      WHERE status IN ('SCHEDULED', 'ACTIVE')
        AND ends_at > NOW()
      ORDER BY starts_at ASC
      LIMIT 25
      `,
    );

    const nowMs = Date.now();
    const items: PartnerSeasonalDemandSignalItem[] = res.rows.map((row) => {
      const categories = parseStringArray(row.target_category_slugs_jsonb);
      const uplift =
        row.expected_demand_uplift_pct !== null && row.expected_demand_uplift_pct !== undefined
          ? Number(row.expected_demand_uplift_pct)
          : null;
      const demandLevel: PartnerSeasonalDemandSignalItem['demandLevel'] =
        (uplift !== null && uplift >= 40) || row.campaign_type === 'FLASH_SALE'
          ? 'PEAK'
          : (uplift !== null && uplift >= 20) || row.campaign_type === 'SEASONAL_DROP'
            ? 'HIGH'
            : 'MEDIUM';
      const startsMs = new Date(row.starts_at).getTime();
      const daysUntilStart = Math.max(0, Math.ceil((startsMs - nowMs) / (24 * 60 * 60 * 1000)));
      const recommendedPrepWindowDays = Math.max(7, Math.min(45, daysUntilStart || 14));

      return {
        id: row.id,
        code: row.slug.toUpperCase(),
        slug: row.slug,
        name: row.name,
        campaignType: row.campaign_type,
        status: row.status,
        startsAt: toIso(row.starts_at),
        endsAt: toIso(row.ends_at),
        targetCategorySlugs: categories,
        targetCategories: categories,
        demandLevel,
        expectedDemandUpliftPct: uplift,
        leadTimeNote:
          row.demand_notes?.trim() ||
          `Chuẩn bị sẵn nguyên phụ liệu & năng lực may cho nhóm danh mục trọng điểm (${categories.join(', ') || 'Bộ sưu tập chủ lực'}).`,
        recommendedPrepWindowDays,
      };
    });

    return {
      items,
      generatedAt: new Date().toISOString(),
    };
  }

  async getCampaignById(idOrSlug: string): Promise<MarketingCampaignAdminDto> {
    await this.syncScheduledTransitions();
    const trimmed = idOrSlug.trim();
    const res = UUID_REGEX.test(trimmed)
      ? await this.db.query<MarketingCampaignRow>(
          `SELECT * FROM marketing_campaigns WHERE id = $1::uuid LIMIT 1`,
          [trimmed],
        )
      : await this.db.query<MarketingCampaignRow>(
          `SELECT * FROM marketing_campaigns WHERE LOWER(slug) = $1 LIMIT 1`,
          [trimmed.toLowerCase()],
        );
    if (!res.rows[0]) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy chiến dịch "${idOrSlug}". / Campaign not found.`,
      );
    }
    return this.mapCampaignAdmin(res.rows[0]);
  }

  async createCampaign(
    rawBody: unknown,
    actor?: string | null,
  ): Promise<MarketingCampaignAdminDto> {
    const parsed = CreateCampaignBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu tạo chiến dịch không hợp lệ. / Invalid campaign payload.',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    const nowMs = Date.now();
    const startsIso = input.startsAt ?? new Date(nowMs).toISOString();
    const endsIso = input.endsAt ?? new Date(nowMs + 30 * 24 * 60 * 60 * 1000).toISOString();
    const startsMs = new Date(startsIso).getTime();
    const endsMs = new Date(endsIso).getTime();
    if (!Number.isFinite(startsMs) || !Number.isFinite(endsMs) || endsMs <= startsMs) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Thời gian kết thúc chiến dịch phải sau thời gian bắt đầu. / endsAt must be after startsAt.',
      );
    }

    const slug = (
      input.slug
        ? slugifyVietnamese(input.slug)
        : input.code
          ? slugifyVietnamese(input.code)
          : slugifyVietnamese(input.name)
    ).toLowerCase();
    const id = randomUUID();
    let effectiveStatus = input.status;
    if (effectiveStatus === 'SCHEDULED' && startsMs <= nowMs && endsMs > nowMs) {
      effectiveStatus = 'ACTIVE';
    } else if ((effectiveStatus === 'SCHEDULED' || effectiveStatus === 'ACTIVE') && endsMs <= nowMs) {
      effectiveStatus = 'ENDED';
    }
    const campaignType = input.campaignType ?? input.type ?? CampaignType.SEASONAL_DROP;
    const heroImageUrl = input.heroImageUrl ?? input.heroBannerUrl ?? null;
    const bannerHeadline = input.bannerHeadline ?? input.subtitle ?? null;
    const budgetVnd = input.budgetVnd ?? 0;

    try {
      const res = await this.db.query<MarketingCampaignRow>(
        `
        INSERT INTO marketing_campaigns (
          id, slug, name, description, campaign_type, status,
          hero_image_url, banner_headline, cta_label, cta_url,
          target_category_slugs_jsonb, target_product_ids_jsonb,
          budget_vnd, spent_vnd, expected_demand_uplift_pct, demand_notes,
          starts_at, ends_at, created_by
        )
        VALUES (
          $1::uuid, $2, $3, $4, $5, $6,
          $7, $8, $9, $10,
          $11::jsonb, $12::jsonb,
          $13::bigint, $14::bigint, $15, $16,
          $17::timestamptz, $18::timestamptz, $19
        )
        RETURNING *
        `,
        [
          id,
          slug,
          input.name,
          input.description ?? null,
          campaignType,
          effectiveStatus,
          heroImageUrl,
          bannerHeadline,
          input.ctaLabel ?? null,
          input.ctaUrl ?? null,
          JSON.stringify(input.targetCategorySlugs),
          JSON.stringify(input.targetProductIds),
          budgetVnd,
          input.spentVnd,
          input.expectedDemandUpliftPct ?? null,
          input.demandNotes ?? null,
          new Date(startsMs).toISOString(),
          new Date(endsMs).toISOString(),
          actor ?? null,
        ],
      );
      return this.mapCampaignAdmin(res.rows[0]!);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes('unique') || msg.includes('duplicate')) {
        throw new PaymentApiException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Đường dẫn chiến dịch (slug) "${slug}" đã tồn tại. / Campaign slug already exists.`,
          { slug },
        );
      }
      throw error;
    }
  }

  async updateCampaign(
    idOrSlug: string,
    rawBody: unknown,
  ): Promise<MarketingCampaignAdminDto> {
    const parsed = UpdateCampaignBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu cập nhật chiến dịch không hợp lệ. / Invalid campaign update payload.',
        { issues: parsed.error.issues },
      );
    }

    const existing = await this.getCampaignById(idOrSlug);
    const input = parsed.data;
    const nextStartsAt = input.startsAt ?? existing.startsAt;
    const nextEndsAt = input.endsAt ?? existing.endsAt;
    if (new Date(nextEndsAt).getTime() <= new Date(nextStartsAt).getTime()) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Thời gian kết thúc phải sau thời gian bắt đầu. / endsAt must be after startsAt.',
      );
    }

    const res = await this.db.query<MarketingCampaignRow>(
      `
      UPDATE marketing_campaigns
      SET
        slug = $2,
        name = $3,
        description = $4,
        campaign_type = $5,
        status = $6,
        hero_image_url = $7,
        banner_headline = $8,
        cta_label = $9,
        cta_url = $10,
        target_category_slugs_jsonb = $11::jsonb,
        target_product_ids_jsonb = $12::jsonb,
        budget_vnd = $13::bigint,
        spent_vnd = $14::bigint,
        expected_demand_uplift_pct = $15,
        demand_notes = $16,
        starts_at = $17::timestamptz,
        ends_at = $18::timestamptz,
        updated_at = NOW()
      WHERE id = $1::uuid
      RETURNING *
      `,
      [
        existing.id,
        input.slug ? slugifyVietnamese(input.slug) : existing.slug,
        input.name ?? existing.name,
        input.description !== undefined ? input.description : existing.description,
        input.campaignType ?? input.type ?? existing.campaignType,
        input.status ?? existing.status,
        input.heroImageUrl !== undefined
          ? input.heroImageUrl
          : input.heroBannerUrl !== undefined
            ? input.heroBannerUrl
            : existing.heroImageUrl,
        input.bannerHeadline !== undefined
          ? input.bannerHeadline
          : input.subtitle !== undefined
            ? input.subtitle
            : existing.bannerHeadline,
        input.ctaLabel !== undefined ? input.ctaLabel : existing.ctaLabel,
        input.ctaUrl !== undefined ? input.ctaUrl : existing.ctaUrl,
        JSON.stringify(input.targetCategorySlugs ?? existing.targetCategorySlugs),
        JSON.stringify(input.targetProductIds ?? existing.targetProductIds),
        input.budgetVnd ?? existing.budgetVnd,
        input.spentVnd ?? existing.spentVnd,
        input.expectedDemandUpliftPct !== undefined
          ? input.expectedDemandUpliftPct
          : existing.expectedDemandUpliftPct,
        input.demandNotes !== undefined ? input.demandNotes : existing.demandNotes,
        nextStartsAt,
        nextEndsAt,
      ],
    );
    return this.mapCampaignAdmin(res.rows[0]!);
  }

  async deleteCampaign(idOrSlug: string): Promise<{ id: string; deleted: boolean; status: string }> {
    const existing = await this.getCampaignById(idOrSlug);
    if (existing.status === 'DRAFT') {
      await this.db.query(`DELETE FROM marketing_campaigns WHERE id = $1::uuid`, [existing.id]);
      return { id: existing.id, deleted: true, status: 'DELETED' };
    }
    await this.db.query(
      `UPDATE marketing_campaigns SET status = 'ENDED', updated_at = NOW() WHERE id = $1::uuid`,
      [existing.id],
    );
    return { id: existing.id, deleted: true, status: 'ENDED' };
  }

  /**
   * 1-Click Emergency Kill-Switch:
   * Immediately terminates the campaign AND cascades stop/expire across linked
   * Hero Stage Slots, Flash Sales, Promotions, Promo Banners, and Editorial Articles.
   */
  async killSwitchCampaign(
    idOrSlug: string,
    rawBody?: unknown,
    actor?: string | null,
  ): Promise<{
    campaignId: string;
    status: 'ENDED';
    killedAt: string;
    killedBy: string | null;
    reason: string | null;
    heroSlotsExpired: number;
    flashSalesEnded: number;
    promotionsPaused: number;
    bannersDeactivated: number;
    editorialExpireNotified: boolean;
    invalidateHomeStageCache: true;
  }> {
    const existing = await this.getCampaignById(idOrSlug);
    const bodyObj =
      rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};
    const reason = typeof bodyObj.reason === 'string' && bodyObj.reason.trim() ? bodyObj.reason.trim() : null;
    const killedAt = new Date().toISOString();

    const flashSaleIdsToClear: string[] = [];
    const promoCodesToClear: string[] = [];

    const counts = await this.db.transaction(async (tx) => {
      await tx.query(
        `
        UPDATE marketing_campaigns
        SET status = 'ENDED',
            ends_at = LEAST(ends_at, NOW()),
            updated_at = NOW()
        WHERE id = $1::uuid
        `,
        [existing.id],
      );

      const heroRes = await tx.query<{ id: string }>(
        `
        UPDATE hero_stage_slots
        SET status = 'EXPIRED',
            ends_at = LEAST(ends_at, NOW()),
            updated_by = COALESCE($2, updated_by),
            updated_at = NOW()
        WHERE campaign_id = $1::uuid
          AND slot_kind = 'CAMPAIGN_TAKEOVER'
          AND status <> 'EXPIRED'
        RETURNING id
        `,
        [existing.id, actor ?? null],
      );

      const fsRes = await tx.query<{ id: string }>(
        `
        UPDATE flash_sale_events
        SET status = 'ENDED',
            ends_at = LEAST(ends_at, NOW()),
            updated_at = NOW()
        WHERE campaign_id = $1::uuid
          AND status IN ('SCHEDULED', 'ACTIVE', 'PENDING_HITL_APPROVAL')
        RETURNING id
        `,
        [existing.id],
      );
      for (const r of fsRes.rows) flashSaleIdsToClear.push(r.id);

      const promoRes = await tx.query<{ id: string; code: string }>(
        `
        UPDATE promotions
        SET status = 'PAUSED', updated_at = NOW()
        WHERE campaign_id = $1::uuid
          AND status = 'ACTIVE'
        RETURNING id, code
        `,
        [existing.id],
      );
      for (const r of promoRes.rows) promoCodesToClear.push(r.code);

      const bannerRes = await tx.query<{ id: string }>(
        `
        UPDATE promo_banners
        SET is_active = FALSE, updated_at = NOW()
        WHERE campaign_id = $1::uuid
          AND is_active = TRUE
        RETURNING id
        `,
        [existing.id],
      );

      return {
        heroSlotsExpired: heroRes.rows.length,
        flashSalesEnded: fsRes.rows.length,
        promotionsPaused: promoRes.rows.length,
        bannersDeactivated: bannerRes.rows.length,
      };
    });

    for (const fsId of flashSaleIdsToClear) {
      await this.redis.clearFlashSaleCounters(fsId);
    }
    for (const code of promoCodesToClear) {
      await this.redis.clearPromotionCaches(code);
    }
    const editorialExpireNotified = await this.notifyCatalogEditorialExpire(existing.id);

    return {
      campaignId: existing.id,
      status: 'ENDED',
      killedAt,
      killedBy: actor ?? null,
      reason,
      ...counts,
      editorialExpireNotified,
      invalidateHomeStageCache: true,
    };
  }

  /**
   * Quick Extend Campaign (`ends_at`): extends campaign & cascades to linked hero slots,
   * flash sales, promotions, and banners.
   */
  async extendCampaign(
    idOrSlug: string,
    rawBody: unknown,
    actor?: string | null,
  ): Promise<{
    campaign: MarketingCampaignAdminDto;
    previousEndsAt: string;
    newEndsAt: string;
    heroSlotsUpdated: number;
    flashSalesUpdated: number;
    promotionsUpdated: number;
    bannersUpdated: number;
    invalidateHomeStageCache: true;
  }> {
    const existing = await this.getCampaignById(idOrSlug);
    const bodyObj =
      rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};

    const previousEndsMs = new Date(existing.endsAt).getTime();
    let newEndsMs: number;
    if (typeof bodyObj.newEndsAt === 'string' && bodyObj.newEndsAt.trim().length > 0) {
      newEndsMs = new Date(bodyObj.newEndsAt).getTime();
    } else {
      const extendHours = Number(bodyObj.extendHours ?? 0);
      const extendDays = Number(bodyObj.extendDays ?? 0);
      const deltaMs =
        (Number.isFinite(extendHours) && extendHours > 0 ? extendHours * 3600 * 1000 : 0) +
        (Number.isFinite(extendDays) && extendDays > 0 ? extendDays * 24 * 3600 * 1000 : 0);
      if (deltaMs <= 0) {
        throw new PaymentApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'Cần truyền newEndsAt, extendHours (>0) hoặc extendDays (>0) để gia hạn chiến dịch.',
        );
      }
      newEndsMs = Math.max(previousEndsMs, Date.now()) + deltaMs;
    }

    if (!Number.isFinite(newEndsMs) || newEndsMs <= new Date(existing.startsAt).getTime()) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Thời gian kết thúc mới (newEndsAt) không hợp lệ.',
      );
    }

    const newEndsIso = new Date(newEndsMs).toISOString();
    const cascade = bodyObj.cascade !== false;
    const reactivate = bodyObj.reactivate !== false && newEndsMs > Date.now();

    const updatedCounts = await this.db.transaction(async (tx) => {
      const nextCampStatus =
        reactivate && existing.status === 'ENDED'
          ? new Date(existing.startsAt).getTime() <= Date.now()
            ? 'ACTIVE'
            : 'SCHEDULED'
          : existing.status;

      await tx.query(
        `
        UPDATE marketing_campaigns
        SET ends_at = $2::timestamptz, status = $3, updated_at = NOW()
        WHERE id = $1::uuid
        `,
        [existing.id, newEndsIso, nextCampStatus],
      );

      if (!cascade) {
        return {
          heroSlotsUpdated: 0,
          flashSalesUpdated: 0,
          promotionsUpdated: 0,
          bannersUpdated: 0,
        };
      }

      const heroRes = await tx.query<{ id: string }>(
        `
        UPDATE hero_stage_slots
        SET ends_at = $2::timestamptz,
            status = CASE WHEN $3 AND status = 'EXPIRED' THEN 'ACTIVE' ELSE status END,
            updated_by = COALESCE($4, updated_by),
            updated_at = NOW()
        WHERE campaign_id = $1::uuid AND slot_kind = 'CAMPAIGN_TAKEOVER'
        RETURNING id
        `,
        [existing.id, newEndsIso, reactivate, actor ?? null],
      );

      const fsRes = await tx.query<{ id: string }>(
        `
        UPDATE flash_sale_events
        SET ends_at = $2::timestamptz,
            status = CASE WHEN $3 AND status = 'ENDED' THEN 'ACTIVE' ELSE status END,
            updated_at = NOW()
        WHERE campaign_id = $1::uuid AND status <> 'CANCELLED'
        RETURNING id
        `,
        [existing.id, newEndsIso, reactivate],
      );

      const promoRes = await tx.query<{ id: string }>(
        `
        UPDATE promotions
        SET end_at = $2::timestamptz,
            status = CASE WHEN $3 AND status = 'EXPIRED' THEN 'ACTIVE' ELSE status END,
            updated_at = NOW()
        WHERE campaign_id = $1::uuid AND status <> 'ARCHIVED'
        RETURNING id
        `,
        [existing.id, newEndsIso, reactivate],
      );

      const bannerRes = await tx.query<{ id: string }>(
        `
        UPDATE promo_banners
        SET ends_at = $2::timestamptz,
            is_active = CASE WHEN $3 THEN TRUE ELSE is_active END,
            updated_at = NOW()
        WHERE campaign_id = $1::uuid
        RETURNING id
        `,
        [existing.id, newEndsIso, reactivate],
      );

      return {
        heroSlotsUpdated: heroRes.rows.length,
        flashSalesUpdated: fsRes.rows.length,
        promotionsUpdated: promoRes.rows.length,
        bannersUpdated: bannerRes.rows.length,
      };
    });

    const refreshed = await this.getCampaignById(existing.id);
    return {
      campaign: refreshed,
      previousEndsAt: existing.endsAt,
      newEndsAt: newEndsIso,
      ...updatedCounts,
      invalidateHomeStageCache: true,
    };
  }

  /**
   * Synchronously publishes / pauses / ends / schedules a Master Campaign AND all linked
   * components (`hero_stage_slots`, `flash_sale_events`, `promotions`, `promo_banners`, editorial).
   */
  async syncCampaignStatus(
    idOrSlug: string,
    rawBody: unknown,
    actor?: string | null,
  ): Promise<{
    campaign: MarketingCampaignAdminDto;
    targetStatus: MarketingCampaignRow['status'];
    heroSlotsUpdated: number;
    flashSalesUpdated: number;
    promotionsUpdated: number;
    bannersUpdated: number;
    editorialExpireNotified: boolean;
    invalidateHomeStageCache: true;
  }> {
    const existing = await this.getCampaignById(idOrSlug);
    const bodyObj =
      rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};
    const statusParsed = CampaignStatusEnum.safeParse(bodyObj.status);
    if (!statusParsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Trạng thái sync chiến dịch không hợp lệ (DRAFT | SCHEDULED | ACTIVE | PAUSED | ENDED).',
      );
    }

    const targetStatus = statusParsed.data;
    const syncHeroSlots = bodyObj.syncHeroSlots !== false;
    const syncFlashSales = bodyObj.syncFlashSales !== false;
    const syncPromotions = bodyObj.syncPromotions !== false;
    const syncBanners = bodyObj.syncBanners !== false;
    const syncEditorial = bodyObj.syncEditorial !== false;

    const counts = await this.db.transaction(async (tx) => {
      await tx.query(
        `UPDATE marketing_campaigns SET status = $2, updated_at = NOW() WHERE id = $1::uuid`,
        [existing.id, targetStatus],
      );

      let heroSlotsUpdated = 0;
      if (syncHeroSlots) {
        const heroStatus =
          targetStatus === 'ENDED'
            ? 'EXPIRED'
            : targetStatus === 'PAUSED'
              ? 'PAUSED'
              : targetStatus === 'ACTIVE'
                ? 'ACTIVE'
                : targetStatus === 'SCHEDULED'
                  ? 'SCHEDULED'
                  : 'DRAFT';
        const res = await tx.query<{ id: string }>(
          `
          UPDATE hero_stage_slots
          SET status = $2, updated_by = COALESCE($3, updated_by), updated_at = NOW()
          WHERE campaign_id = $1::uuid AND slot_kind = 'CAMPAIGN_TAKEOVER'
          RETURNING id
          `,
          [existing.id, heroStatus, actor ?? null],
        );
        heroSlotsUpdated = res.rows.length;
      }

      let flashSalesUpdated = 0;
      if (syncFlashSales) {
        const fsStatus =
          targetStatus === 'ACTIVE'
            ? 'ACTIVE'
            : targetStatus === 'SCHEDULED'
              ? 'SCHEDULED'
              : targetStatus === 'ENDED'
                ? 'ENDED'
                : 'CANCELLED';
        const res = await tx.query<{ id: string }>(
          `
          UPDATE flash_sale_events
          SET status = $2, updated_at = NOW()
          WHERE campaign_id = $1::uuid AND status <> 'PENDING_HITL_APPROVAL'
          RETURNING id
          `,
          [existing.id, fsStatus],
        );
        flashSalesUpdated = res.rows.length;
      }

      let promotionsUpdated = 0;
      if (syncPromotions) {
        const promoStatus =
          targetStatus === 'ACTIVE'
            ? 'ACTIVE'
            : targetStatus === 'ENDED'
              ? 'EXPIRED'
              : targetStatus === 'PAUSED'
                ? 'PAUSED'
                : 'INACTIVE';
        const res = await tx.query<{ id: string }>(
          `
          UPDATE promotions
          SET status = $2, updated_at = NOW()
          WHERE campaign_id = $1::uuid
            AND status NOT IN ('PENDING_HITL_APPROVAL', 'NHAP_AI', 'ARCHIVED')
          RETURNING id
          `,
          [existing.id, promoStatus],
        );
        promotionsUpdated = res.rows.length;
      }

      let bannersUpdated = 0;
      if (syncBanners) {
        const activeFlag = targetStatus === 'ACTIVE' || targetStatus === 'SCHEDULED';
        const res = await tx.query<{ id: string }>(
          `
          UPDATE promo_banners
          SET is_active = $2, updated_at = NOW()
          WHERE campaign_id = $1::uuid
          RETURNING id
          `,
          [existing.id, activeFlag],
        );
        bannersUpdated = res.rows.length;
      }

      return { heroSlotsUpdated, flashSalesUpdated, promotionsUpdated, bannersUpdated };
    });

    let editorialExpireNotified = false;
    if (syncEditorial && targetStatus === 'ENDED') {
      editorialExpireNotified = await this.notifyCatalogEditorialExpire(existing.id);
    }

    const refreshed = await this.getCampaignById(existing.id);
    return {
      campaign: refreshed,
      targetStatus,
      ...counts,
      editorialExpireNotified,
      invalidateHomeStageCache: true,
    };
  }

  // ==========================================================================
  // 2. Atomic Flash Sale Engine (Redis Lua + PostgreSQL SELECT ... FOR UPDATE)
  // ==========================================================================

  private mapFlashSaleItem(row: FlashSaleItemRow, includeGuardConfig: boolean): FlashSaleItemDto {
    const regularPriceVnd = Number(row.regular_price_vnd ?? 0);
    const flashPriceVnd = Number(row.flash_price_vnd ?? 0);
    const flashQuota = Number(row.flash_quota ?? 0);
    const flashSold = Number(row.flash_sold ?? 0);
    const remainingQuota = Math.max(0, flashQuota - flashSold);
    const discountPct =
      regularPriceVnd > 0 && flashPriceVnd < regularPriceVnd
        ? Math.round(((regularPriceVnd - flashPriceVnd) / regularPriceVnd) * 100)
        : 0;
    const soldPct = flashQuota > 0 ? Math.min(100, Math.round((flashSold / flashQuota) * 100)) : 0;

    return {
      id: row.id,
      flashSaleId: row.flash_sale_id,
      productId: row.product_id,
      skuId: row.sku_id,
      skuCode: row.sku_code ?? null,
      productName: row.product_name ?? null,
      regularPriceVnd,
      originalPriceVnd: regularPriceVnd,
      flashPriceVnd,
      discountPct,
      flashQuota,
      flashSold,
      remainingQuota,
      soldPct,
      perUserLimit: Number(row.per_user_limit ?? 1),
      ...(includeGuardConfig
        ? {
            minMarginGuardPct:
              row.min_margin_guard_pct !== null && row.min_margin_guard_pct !== undefined
                ? Number(row.min_margin_guard_pct)
                : null,
          }
        : {}),
    };
  }

  private async hydrateFlashSales(
    events: FlashSaleEventRow[],
    includeGuardConfig: boolean,
    nowMs = Date.now(),
  ): Promise<FlashSaleEventDto[]> {
    if (events.length === 0) return [];
    const ids = events.map((e) => e.id);
    const itemsRes = await this.db.query<FlashSaleItemRow>(
      `
      SELECT * FROM flash_sale_items
      WHERE flash_sale_id = ANY($1::uuid[])
      ORDER BY created_at ASC
      `,
      [ids],
    );
    const byEvent = new Map<string, FlashSaleItemDto[]>();
    for (const item of itemsRes.rows) {
      const list = byEvent.get(item.flash_sale_id) ?? [];
      list.push(this.mapFlashSaleItem(item, includeGuardConfig));
      byEvent.set(item.flash_sale_id, list);
    }

    return events.map((evt) => {
      const endsMs = new Date(evt.ends_at).getTime();
      const remainingSeconds = Math.max(0, Math.floor((endsMs - nowMs) / 1000));
      return {
        id: evt.id,
        campaignId: evt.campaign_id ?? null,
        code: evt.code,
        name: evt.name,
        description: evt.description ?? null,
        status: evt.status,
        startsAt: toIso(evt.starts_at),
        endsAt: toIso(evt.ends_at),
        remainingSeconds,
        items: byEvent.get(evt.id) ?? [],
        createdAt: toIso(evt.created_at),
        updatedAt: toIso(evt.updated_at),
      };
    });
  }

  async listFlashSales(rawQuery: Record<string, unknown> = {}): Promise<{
    items: FlashSaleEventDto[];
    total: number;
  }> {
    await this.syncScheduledTransitions();
    const clauses: string[] = [];
    const params: unknown[] = [];

    const status = typeof rawQuery.status === 'string' ? rawQuery.status.trim().toUpperCase() : '';
    if (status && status !== 'ALL') {
      params.push(status);
      clauses.push(`status = $${params.length}`);
    }
    const campaignId =
      typeof rawQuery.campaignId === 'string' && UUID_REGEX.test(rawQuery.campaignId.trim())
        ? rawQuery.campaignId.trim()
        : '';
    if (campaignId) {
      params.push(campaignId);
      clauses.push(`campaign_id = $${params.length}::uuid`);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const res = await this.db.query<FlashSaleEventRow>(
      `
      SELECT * FROM flash_sale_events
      ${whereSql}
      ORDER BY
        CASE status WHEN 'ACTIVE' THEN 0 WHEN 'SCHEDULED' THEN 1 ELSE 2 END ASC,
        starts_at ASC,
        created_at DESC
      `,
      params,
    );
    const items = await this.hydrateFlashSales(res.rows, true);
    return { items, total: items.length };
  }

  async listActiveFlashSales(nowIso?: string): Promise<FlashSaleEventDto[]> {
    const effectiveNow = nowIso ? new Date(nowIso) : new Date();
    const safeIso = Number.isNaN(effectiveNow.getTime())
      ? new Date().toISOString()
      : effectiveNow.toISOString();

    await this.syncScheduledTransitions(safeIso);
    const res = await this.db.query<FlashSaleEventRow>(
      `
      SELECT * FROM flash_sale_events
      WHERE status = 'ACTIVE'
        AND starts_at <= $1::timestamptz
        AND ends_at > $1::timestamptz
      ORDER BY ends_at ASC
      `,
      [safeIso],
    );
    return this.hydrateFlashSales(res.rows, false, new Date(safeIso).getTime());
  }

  async getFlashSaleById(idOrCode: string): Promise<FlashSaleEventDto> {
    await this.syncScheduledTransitions();
    const trimmed = idOrCode.trim();
    const res = UUID_REGEX.test(trimmed)
      ? await this.db.query<FlashSaleEventRow>(
          `SELECT * FROM flash_sale_events WHERE id = $1::uuid LIMIT 1`,
          [trimmed],
        )
      : await this.db.query<FlashSaleEventRow>(
          `SELECT * FROM flash_sale_events WHERE UPPER(code) = $1 LIMIT 1`,
          [trimmed.toUpperCase()],
        );
    if (!res.rows[0]) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy sự kiện Flash Sale "${idOrCode}". / Flash sale not found.`,
      );
    }
    const [hydrated] = await this.hydrateFlashSales([res.rows[0]], true);
    return hydrated!;
  }

  async createFlashSale(
    rawBody: unknown,
    actor?: string | null,
  ): Promise<FlashSaleEventDto> {
    const parsed = CreateFlashSaleBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu tạo Flash Sale không hợp lệ. / Invalid flash sale payload.',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    const startsMs = new Date(input.startsAt).getTime();
    const endsMs = new Date(input.endsAt).getTime();
    if (!Number.isFinite(startsMs) || !Number.isFinite(endsMs) || endsMs <= startsMs) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Thời gian kết thúc Flash Sale phải sau thời gian bắt đầu. / endsAt must be after startsAt.',
      );
    }

    const rawCreateObj =
      rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};
    const hitlOnMarginBreach = rawCreateObj.hitlMode === true || rawCreateObj.hitlOnMarginBreach === true;
    let marginBreachedForHitl = false;

    // Layer-5 Safe Margin Guard check for any item specifying minMarginGuardPct
    const guardedItems = input.items.filter(
      (it) => it.minMarginGuardPct !== undefined && it.minMarginGuardPct !== null && it.minMarginGuardPct > 0,
    );
    if (guardedItems.length > 0) {
      const missingCostSkus = guardedItems
        .filter((it) => !it.unitCostVnd || it.unitCostVnd <= 0)
        .map((it) => it.skuId);
      const fetchedCosts =
        missingCostSkus.length > 0
          ? await fetchInternalSkuCostsMap({
              inventoryServiceUrl: this.config?.upstreams?.inventoryServiceUrl,
              internalServiceSecret: this.config?.internalServiceSecret,
              skuIds: missingCostSkus,
            })
          : new Map<string, number>();

      for (const item of guardedItems) {
        const unitCostVnd = item.unitCostVnd ?? fetchedCosts.get(item.skuId) ?? null;
        const guard = evaluateMarginGuard({
          minMarginGuardPct: item.minMarginGuardPct,
          items: [
            {
              skuId: item.skuId,
              qty: 1,
              unitPriceVnd: item.flashPriceVnd,
              unitCostVnd,
            },
          ],
          totalItemDiscountVnd: 0,
        });
        if (!guard.marginGuardPassed) {
          if (hitlOnMarginBreach) {
            marginBreachedForHitl = true;
            break;
          }
          throw new PaymentApiException(
            HttpStatus.UNPROCESSABLE_ENTITY,
            ErrorCode.VALIDATION_ERROR,
            MARGIN_GUARD_BLOCKED_MESSAGE,
            {
              marginGuardPassed: false,
              code: 'MARGIN_GUARD_BLOCKED',
              message: MARGIN_GUARD_BLOCKED_MESSAGE,
            },
          );
        }
      }
    }

    const nowMs = Date.now();
    let status: FlashSaleEventRow['status'] = input.status ?? 'SCHEDULED';
    if (marginBreachedForHitl) {
      status = 'PENDING_HITL_APPROVAL';
    } else if (!input.status) {
      if (startsMs <= nowMs && endsMs > nowMs) {
        status = 'ACTIVE';
      } else if (endsMs <= nowMs) {
        status = 'ENDED';
      } else {
        status = 'SCHEDULED';
      }
    }

    const id = randomUUID();
    const code = (input.code?.trim() || `FS-${id.slice(0, 8)}`).toUpperCase();

    try {
      await this.db.transaction(async (tx) => {
        const emitNow = status === 'ACTIVE' && endsMs > nowMs;
        await tx.query(
          `
          INSERT INTO flash_sale_events (
            id, campaign_id, code, name, description, status,
            starts_at, ends_at, activated_outbox_emitted, created_by
          )
          VALUES (
            $1::uuid, $2::uuid, $3, $4, $5, $6,
            $7::timestamptz, $8::timestamptz, $9, $10
          )
          `,
          [
            id,
            input.campaignId ?? null,
            code,
            input.name,
            input.description ?? null,
            status,
            new Date(startsMs).toISOString(),
            new Date(endsMs).toISOString(),
            emitNow,
            actor ?? null,
          ],
        );

        const insertedItems: Array<Record<string, unknown>> = [];
        for (const item of input.items) {
          const itemId = randomUUID();
          await tx.query(
            `
            INSERT INTO flash_sale_items (
              id, flash_sale_id, product_id, sku_id, sku_code, product_name,
              regular_price_vnd, flash_price_vnd, flash_quota, flash_sold,
              per_user_limit, min_margin_guard_pct
            )
            VALUES (
              $1::uuid, $2::uuid, $3, $4, $5, $6,
              $7::bigint, $8::bigint, $9::int, 0,
              $10::int, $11::numeric
            )
            `,
            [
              itemId,
              id,
              item.productId,
              item.skuId,
              item.skuCode ?? null,
              item.productName ?? null,
              item.regularPriceVnd ?? item.originalPriceVnd ?? 0,
              item.flashPriceVnd,
              item.flashQuota,
              item.perUserLimit,
              item.minMarginGuardPct ?? null,
            ],
          );
          insertedItems.push({
            flashSaleItemId: itemId,
            productId: item.productId,
            skuId: item.skuId,
            skuCode: item.skuCode ?? null,
            productName: item.productName ?? null,
            regularPriceVnd: item.regularPriceVnd ?? item.originalPriceVnd ?? 0,
            flashPriceVnd: item.flashPriceVnd,
            flashQuota: item.flashQuota,
            perUserLimit: item.perUserLimit,
          });
        }

        if (emitNow) {
          await insertOutboxEvent(tx, {
            eventId: `flash_sale.activated:${id}`,
            eventType: FLASH_SALE_ACTIVATED_EVENT,
            routingKey: FLASH_SALE_ACTIVATED_EVENT,
            aggregateType: 'flash_sale',
            aggregateId: id,
            correlationId: `flash-sale-create-${id.slice(0, 8)}`,
            payload: {
              flashSaleId: id,
              code,
              name: input.name,
              campaignId: input.campaignId ?? null,
              startsAt: new Date(startsMs).toISOString(),
              endsAt: new Date(endsMs).toISOString(),
              activatedAt: new Date(nowMs).toISOString(),
              items: insertedItems,
            },
          });
        }
      });
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes('unique') || msg.includes('duplicate')) {
        throw new PaymentApiException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Mã Flash Sale "${code}" hoặc SKU bị trùng lặp trong cùng sự kiện. / Duplicate flash sale code or SKU.`,
          { code },
        );
      }
      throw error;
    }

    return this.getFlashSaleById(id);
  }

  async updateFlashSale(
    idOrCode: string,
    rawBody: unknown,
  ): Promise<FlashSaleEventDto> {
    const parsed = UpdateFlashSaleBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu cập nhật Flash Sale không hợp lệ. / Invalid flash sale update payload.',
        { issues: parsed.error.issues },
      );
    }

    const existing = await this.getFlashSaleById(idOrCode);
    const input = parsed.data;
    const nextStartsAt = input.startsAt ?? existing.startsAt;
    const nextEndsAt = input.endsAt ?? existing.endsAt;
    if (new Date(nextEndsAt).getTime() <= new Date(nextStartsAt).getTime()) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Thời gian kết thúc phải sau thời gian bắt đầu. / endsAt must be after startsAt.',
      );
    }

    // Layer-5 Safe Margin Guard check when items are added or updated
    if (input.items && input.items.length > 0) {
      const existingBySku = new Map(existing.items.map((it) => [it.skuId, it]));
      const guardedItems = input.items
        .map((it) => {
          const prev = existingBySku.get(it.skuId);
          const effectiveGuardPct =
            it.minMarginGuardPct !== undefined ? it.minMarginGuardPct : (prev?.minMarginGuardPct ?? null);
          return { item: it, effectiveGuardPct };
        })
        .filter((entry) => entry.effectiveGuardPct !== null && entry.effectiveGuardPct > 0);

      if (guardedItems.length > 0) {
        const missingCostSkus = guardedItems
          .filter((entry) => !entry.item.unitCostVnd || entry.item.unitCostVnd <= 0)
          .map((entry) => entry.item.skuId);
        const fetchedCosts =
          missingCostSkus.length > 0
            ? await fetchInternalSkuCostsMap({
                inventoryServiceUrl: this.config?.upstreams?.inventoryServiceUrl,
                internalServiceSecret: this.config?.internalServiceSecret,
                skuIds: missingCostSkus,
              })
            : new Map<string, number>();

        for (const { item, effectiveGuardPct } of guardedItems) {
          const unitCostVnd = item.unitCostVnd ?? fetchedCosts.get(item.skuId) ?? null;
          const guard = evaluateMarginGuard({
            minMarginGuardPct: effectiveGuardPct,
            items: [
              {
                skuId: item.skuId,
                qty: 1,
                unitPriceVnd: item.flashPriceVnd,
                unitCostVnd,
              },
            ],
            totalItemDiscountVnd: 0,
          });
          if (!guard.marginGuardPassed) {
            throw new PaymentApiException(
              HttpStatus.UNPROCESSABLE_ENTITY,
              ErrorCode.VALIDATION_ERROR,
              MARGIN_GUARD_BLOCKED_MESSAGE,
              {
                marginGuardPassed: false,
                code: 'MARGIN_GUARD_BLOCKED',
                message: MARGIN_GUARD_BLOCKED_MESSAGE,
              },
            );
          }
        }
      }
    }

    await this.db.transaction(async (tx) => {
      await tx.query(
        `
        UPDATE flash_sale_events
        SET
          campaign_id = $2::uuid,
          name = $3,
          description = $4,
          status = $5,
          starts_at = $6::timestamptz,
          ends_at = $7::timestamptz,
          updated_at = NOW()
        WHERE id = $1::uuid
        `,
        [
          existing.id,
          input.campaignId !== undefined ? input.campaignId : existing.campaignId,
          input.name ?? existing.name,
          input.description !== undefined ? input.description : existing.description,
          input.status ?? existing.status,
          nextStartsAt,
          nextEndsAt,
        ],
      );

      if (input.items && input.items.length > 0) {
        const existingGuardBySku = new Map(
          existing.items.map((it) => [it.skuId, it.minMarginGuardPct ?? null]),
        );
        for (const item of input.items) {
          const effectiveGuardPct =
            item.minMarginGuardPct !== undefined
              ? item.minMarginGuardPct
              : (existingGuardBySku.get(item.skuId) ?? null);
          await tx.query(
            `
            INSERT INTO flash_sale_items (
              id, flash_sale_id, product_id, sku_id, sku_code, product_name,
              regular_price_vnd, flash_price_vnd, flash_quota, flash_sold,
              per_user_limit, min_margin_guard_pct
            )
            VALUES (
              $1::uuid, $2::uuid, $3, $4, $5, $6,
              $7::bigint, $8::bigint, $9::int, 0,
              $10::int, $11::numeric
            )
            ON CONFLICT (flash_sale_id, sku_id) DO UPDATE SET
              product_id = EXCLUDED.product_id,
              sku_code = COALESCE(EXCLUDED.sku_code, flash_sale_items.sku_code),
              product_name = COALESCE(EXCLUDED.product_name, flash_sale_items.product_name),
              regular_price_vnd = EXCLUDED.regular_price_vnd,
              flash_price_vnd = EXCLUDED.flash_price_vnd,
              flash_quota = GREATEST(flash_sale_items.flash_sold, EXCLUDED.flash_quota),
              per_user_limit = EXCLUDED.per_user_limit,
              min_margin_guard_pct = EXCLUDED.min_margin_guard_pct,
              updated_at = NOW()
            `,
            [
              randomUUID(),
              existing.id,
              item.productId,
              item.skuId,
              item.skuCode ?? null,
              item.productName ?? null,
              item.regularPriceVnd ?? item.originalPriceVnd ?? 0,
              item.flashPriceVnd,
              item.flashQuota,
              item.perUserLimit,
              effectiveGuardPct,
            ],
          );
        }
      }
    });

    await this.redis.clearFlashSaleCounters(existing.id);
    return this.getFlashSaleById(existing.id);
  }

  /**
   * Atomic Flash Sale Quota Reservation (DoD #1: 0% Oversell under 100 concurrent requests!)
   * Supports BOTH single item `{ flashSaleId?, skuId, qty, userId, orderId, nowIso? }`
   * AND batch `{ orderId, userId, items: [{ flashSaleId?, skuId, qty }], nowIso? }`.
   */
  async reserveFlashSale(
    rawBody: unknown,
  ): Promise<FlashSaleReserveResult | { reserved: true; items: FlashSaleReserveResult[] }> {
    const bodyObj =
      rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};

    if (Array.isArray(bodyObj.items)) {
      const batchParsed = BatchReserveFlashSaleSchema.safeParse(rawBody);
      if (!batchParsed.success) {
        throw new PaymentApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'Dữ liệu giữ suất Flash Sale theo lô không hợp lệ. / Invalid batch flash sale reserve payload.',
          { issues: batchParsed.error.issues },
        );
      }
      const results: FlashSaleReserveResult[] = [];
      try {
        for (const item of batchParsed.data.items) {
          const res = await this.reserveSingleFlashSaleItem({
            flashSaleId: item.flashSaleId,
            skuId: item.skuId,
            qty: item.qty,
            userId: batchParsed.data.userId,
            orderId: batchParsed.data.orderId,
            nowIso: batchParsed.data.nowIso,
          });
          results.push(res);
        }
        return { reserved: true, items: results };
      } catch (error) {
        // Roll back any already-reserved items in this batch for the same orderId
        if (results.length > 0) {
          await this.releaseFlashSale({ orderId: batchParsed.data.orderId }).catch(() => undefined);
        }
        throw error;
      }
    }

    const parsed = SingleReserveFlashSaleSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu giữ suất Flash Sale không hợp lệ. / Invalid flash sale reserve payload.',
        { issues: parsed.error.issues },
      );
    }

    return this.reserveSingleFlashSaleItem(parsed.data);
  }

  private async reserveSingleFlashSaleItem(
    input: z.infer<typeof SingleReserveFlashSaleSchema>,
  ): Promise<FlashSaleReserveResult> {
    const effectiveNow = input.nowIso ? new Date(input.nowIso) : new Date();
    const effectiveNowMs = Number.isNaN(effectiveNow.getTime())
      ? Date.now()
      : effectiveNow.getTime();
    const effectiveNowIso = new Date(effectiveNowMs).toISOString();

    // 1. Pre-lookup candidate item + event
    const lookupRes = input.flashSaleId
      ? await this.db.query<
          FlashSaleItemRow & {
            event_status: FlashSaleEventRow['status'];
            event_starts_at: Date | string;
            event_ends_at: Date | string;
            event_code: string;
            event_name: string;
          }
        >(
          `
          SELECT
            i.*,
            e.status AS event_status,
            e.starts_at AS event_starts_at,
            e.ends_at AS event_ends_at,
            e.code AS event_code,
            e.name AS event_name
          FROM flash_sale_items i
          JOIN flash_sale_events e ON e.id = i.flash_sale_id
          WHERE i.flash_sale_id = $1::uuid AND i.sku_id = $2
          LIMIT 1
          `,
          [input.flashSaleId, input.skuId],
        )
      : await this.db.query<
          FlashSaleItemRow & {
            event_status: FlashSaleEventRow['status'];
            event_starts_at: Date | string;
            event_ends_at: Date | string;
            event_code: string;
            event_name: string;
          }
        >(
          `
          SELECT
            i.*,
            e.status AS event_status,
            e.starts_at AS event_starts_at,
            e.ends_at AS event_ends_at,
            e.code AS event_code,
            e.name AS event_name
          FROM flash_sale_items i
          JOIN flash_sale_events e ON e.id = i.flash_sale_id
          WHERE i.sku_id = $1
            AND e.status IN ('ACTIVE', 'SCHEDULED')
          ORDER BY
            CASE e.status WHEN 'ACTIVE' THEN 0 ELSE 1 END ASC,
            e.ends_at ASC
          LIMIT 1
          `,
          [input.skuId],
        );

    const candidate = lookupRes.rows[0];
    if (!candidate) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy sản phẩm "${input.skuId}" trong chương trình Flash Sale đang hoạt động. / Flash sale item not found.`,
        { code: 'FLASH_SALE_ITEM_NOT_FOUND', appliedFlashPrice: false, skuId: input.skuId },
      );
    }

    const startsMs = new Date(candidate.event_starts_at).getTime();
    const endsMs = new Date(candidate.event_ends_at).getTime();
    const regularPriceVnd = Number(candidate.regular_price_vnd ?? 0);

    // Enforce strict time-window cutoff (returns regularPriceVnd when expired)
    if (
      candidate.event_status === 'ENDED' ||
      candidate.event_status === 'CANCELLED' ||
      effectiveNowMs > endsMs
    ) {
      if (candidate.event_status !== 'ENDED' && candidate.event_status !== 'CANCELLED') {
        await this.db.query(
          `UPDATE flash_sale_events SET status = 'ENDED', updated_at = NOW() WHERE id = $1::uuid`,
          [candidate.flash_sale_id],
        );
      }
      throw new PaymentApiException(
        HttpStatus.CONFLICT,
        ErrorCode.PROMOTION_EXHAUSTED,
        `Chương trình Flash Sale "${candidate.event_name}" đã kết thúc — tự động quay về giá bán thường. / Flash sale ended; regular price applies.`,
        {
          code: 'FLASH_SALE_ENDED',
          appliedFlashPrice: false,
          regularPriceVnd,
          flashSaleId: candidate.flash_sale_id,
          skuId: candidate.sku_id,
          endsAt: toIso(candidate.event_ends_at),
        },
      );
    }

    if (effectiveNowMs < startsMs) {
      throw new PaymentApiException(
        HttpStatus.CONFLICT,
        ErrorCode.PROMOTION_INVALID,
        `Chương trình Flash Sale "${candidate.event_name}" chưa bắt đầu — áp dụng giá bán thường. / Flash sale has not started yet.`,
        {
          code: 'FLASH_SALE_NOT_STARTED',
          appliedFlashPrice: false,
          regularPriceVnd,
          flashSaleId: candidate.flash_sale_id,
          skuId: candidate.sku_id,
          startsAt: toIso(candidate.event_starts_at),
        },
      );
    }

    // Fast-path idempotent replay check before touching Redis
    const existingPreRes = await this.db.query<FlashSaleReservationRow>(
      `
      SELECT * FROM flash_sale_reservations
      WHERE flash_sale_item_id = $1::uuid
        AND order_id = $2
        AND status IN ('RESERVED', 'CONFIRMED')
      LIMIT 1
      `,
      [candidate.id, input.orderId],
    );
    if (existingPreRes.rows[0]) {
      const existing = existingPreRes.rows[0];
      const userCountRes = await this.db.query<{ bought: string | number }>(
        `
        SELECT COALESCE(SUM(qty), 0)::int AS bought
        FROM flash_sale_reservations
        WHERE flash_sale_item_id = $1::uuid AND user_id = $2 AND status IN ('RESERVED', 'CONFIRMED')
        `,
        [candidate.id, input.userId],
      );
      return {
        reserved: true,
        appliedFlashPrice: true,
        idempotentReplay: true,
        reservationId: existing.id,
        flashSaleId: candidate.flash_sale_id,
        flashSaleItemId: candidate.id,
        skuId: candidate.sku_id,
        qty: Number(existing.qty),
        flashPriceVnd: Number(existing.flash_price_vnd),
        regularPriceVnd,
        flashSold: Number(candidate.flash_sold),
        flashQuota: Number(candidate.flash_quota),
        remainingQuota: Math.max(0, Number(candidate.flash_quota) - Number(candidate.flash_sold)),
        userBought: Number(userCountRes.rows[0]?.bought ?? existing.qty),
        perUserLimit: Number(candidate.per_user_limit),
        endsAt: toIso(candidate.event_ends_at),
      };
    }

    // Baseline user bought count for Redis Lua seed (only used if Redis key does not exist yet)
    const baseUserRes = await this.db.query<{ bought: string | number }>(
      `
      SELECT COALESCE(SUM(qty), 0)::int AS bought
      FROM flash_sale_reservations
      WHERE flash_sale_item_id = $1::uuid AND user_id = $2 AND status IN ('RESERVED', 'CONFIRMED')
      `,
      [candidate.id, input.userId],
    );
    const baselineUserBought = Number(baseUserRes.rows[0]?.bought ?? 0);
    const ttlSeconds = Math.max(120, Math.ceil((endsMs - effectiveNowMs) / 1000) + 300);

    // 2. Atomic Redis Lua pre-gate (when Redis is live)
    const redisLock = await this.redis.tryReserveFlashSaleItemLua({
      flashSaleId: candidate.flash_sale_id,
      skuId: candidate.sku_id,
      userId: input.userId,
      qty: input.qty,
      flashQuota: Number(candidate.flash_quota),
      perUserLimit: Number(candidate.per_user_limit),
      baselineSold: Number(candidate.flash_sold),
      baselineUserBought,
      ttlSeconds,
    });

    if (redisLock.available && !redisLock.allowed) {
      if (redisLock.reason === 'USER_LIMIT_EXCEEDED') {
        throw new PaymentApiException(
          HttpStatus.CONFLICT,
          ErrorCode.PROMOTION_EXHAUSTED,
          `Bạn đã đạt giới hạn mua Flash Sale cho sản phẩm này (${redisLock.userBoughtCount}/${candidate.per_user_limit} chiếc/khách). / Per-user flash sale limit reached.`,
          {
            code: 'FLASH_SALE_USER_LIMIT',
            appliedFlashPrice: false,
            regularPriceVnd,
            flashSaleId: candidate.flash_sale_id,
            skuId: candidate.sku_id,
            perUserLimit: Number(candidate.per_user_limit),
            userBought: redisLock.userBoughtCount,
          },
        );
      }
      throw new PaymentApiException(
        HttpStatus.CONFLICT,
        ErrorCode.PROMOTION_EXHAUSTED,
        `Suất ưu đãi Flash Sale cho sản phẩm này đã hết (${redisLock.soldCount}/${candidate.flash_quota}) — áp dụng giá bán thường. / Flash sale quota exhausted.`,
        {
          code: 'FLASH_SALE_EXHAUSTED',
          appliedFlashPrice: false,
          regularPriceVnd,
          flashSaleId: candidate.flash_sale_id,
          skuId: candidate.sku_id,
          flashQuota: Number(candidate.flash_quota),
          flashSold: redisLock.soldCount,
        },
      );
    }

    // 3. Authoritative PostgreSQL Transaction with `SELECT ... FOR UPDATE` + CHECK constraint
    let shouldReleaseRedis = false;
    try {
      const txResult = await this.db.transaction(async (tx) => {
        const lockedItemRes = await tx.query<FlashSaleItemRow>(
          `
          SELECT * FROM flash_sale_items
          WHERE id = $1::uuid
          FOR UPDATE
          `,
          [candidate.id],
        );
        const lockedItem = lockedItemRes.rows[0];
        if (!lockedItem) {
          throw new PaymentApiException(
            HttpStatus.NOT_FOUND,
            ErrorCode.NOT_FOUND,
            `Không tìm thấy sản phẩm Flash Sale "${input.skuId}".`,
          );
        }

        const lockedEvtRes = await tx.query<FlashSaleEventRow>(
          `
          SELECT * FROM flash_sale_events
          WHERE id = $1::uuid
          FOR UPDATE
          `,
          [lockedItem.flash_sale_id],
        );
        const lockedEvt = lockedEvtRes.rows[0]!;
        const lockedStartsMs = new Date(lockedEvt.starts_at).getTime();
        const lockedEndsMs = new Date(lockedEvt.ends_at).getTime();
        const itemRegularPrice = Number(lockedItem.regular_price_vnd ?? 0);

        if (
          lockedEvt.status === 'ENDED' ||
          lockedEvt.status === 'CANCELLED' ||
          effectiveNowMs > lockedEndsMs
        ) {
          throw new PaymentApiException(
            HttpStatus.CONFLICT,
            ErrorCode.PROMOTION_EXHAUSTED,
            `Chương trình Flash Sale "${lockedEvt.name}" đã kết thúc — tự động quay về giá bán thường. / Flash sale ended.`,
            {
              code: 'FLASH_SALE_ENDED',
              appliedFlashPrice: false,
              regularPriceVnd: itemRegularPrice,
              flashSaleId: lockedEvt.id,
              skuId: lockedItem.sku_id,
              endsAt: toIso(lockedEvt.ends_at),
            },
          );
        }

        if (effectiveNowMs < lockedStartsMs) {
          throw new PaymentApiException(
            HttpStatus.CONFLICT,
            ErrorCode.PROMOTION_INVALID,
            `Chương trình Flash Sale "${lockedEvt.name}" chưa bắt đầu.`,
            {
              code: 'FLASH_SALE_NOT_STARTED',
              appliedFlashPrice: false,
              regularPriceVnd: itemRegularPrice,
              flashSaleId: lockedEvt.id,
              skuId: lockedItem.sku_id,
            },
          );
        }

        // Lazy transition SCHEDULED -> ACTIVE inside transaction + outbox emission
        if (lockedEvt.status === 'SCHEDULED') {
          await tx.query(
            `UPDATE flash_sale_events SET status = 'ACTIVE', activated_outbox_emitted = TRUE, updated_at = NOW() WHERE id = $1::uuid`,
            [lockedEvt.id],
          );
          if (!lockedEvt.activated_outbox_emitted) {
            await insertOutboxEvent(tx, {
              eventId: `flash_sale.activated:${lockedEvt.id}`,
              eventType: FLASH_SALE_ACTIVATED_EVENT,
              routingKey: FLASH_SALE_ACTIVATED_EVENT,
              aggregateType: 'flash_sale',
              aggregateId: lockedEvt.id,
              correlationId: `flash-sale-lazy-${lockedEvt.id.slice(0, 8)}`,
              payload: {
                flashSaleId: lockedEvt.id,
                code: lockedEvt.code,
                name: lockedEvt.name,
                startsAt: toIso(lockedEvt.starts_at),
                endsAt: toIso(lockedEvt.ends_at),
                activatedAt: effectiveNowIso,
              },
            });
          }
        }

        // Re-check idempotency inside TX
        const existingTxRes = await tx.query<FlashSaleReservationRow>(
          `
          SELECT * FROM flash_sale_reservations
          WHERE flash_sale_item_id = $1::uuid AND order_id = $2
          LIMIT 1
          `,
          [lockedItem.id, input.orderId],
        );
        const existingTx = existingTxRes.rows[0];
        if (existingTx && existingTx.status !== 'RELEASED') {
          shouldReleaseRedis = true;
          const userBoughtRes = await tx.query<{ bought: string | number }>(
            `
            SELECT COALESCE(SUM(qty), 0)::int AS bought
            FROM flash_sale_reservations
            WHERE flash_sale_item_id = $1::uuid AND user_id = $2 AND status IN ('RESERVED', 'CONFIRMED')
            `,
            [lockedItem.id, input.userId],
          );
          return {
            reserved: true as const,
            appliedFlashPrice: true as const,
            idempotentReplay: true,
            reservationId: existingTx.id,
            flashSaleId: lockedItem.flash_sale_id,
            flashSaleItemId: lockedItem.id,
            skuId: lockedItem.sku_id,
            qty: Number(existingTx.qty),
            flashPriceVnd: Number(existingTx.flash_price_vnd),
            regularPriceVnd: itemRegularPrice,
            flashSold: Number(lockedItem.flash_sold),
            flashQuota: Number(lockedItem.flash_quota),
            remainingQuota: Math.max(
              0,
              Number(lockedItem.flash_quota) - Number(lockedItem.flash_sold),
            ),
            userBought: Number(userBoughtRes.rows[0]?.bought ?? existingTx.qty),
            perUserLimit: Number(lockedItem.per_user_limit),
            endsAt: toIso(lockedEvt.ends_at),
          };
        }

        // Strict per_user_limit check inside TX
        const userBoughtTxRes = await tx.query<{ bought: string | number }>(
          `
          SELECT COALESCE(SUM(qty), 0)::int AS bought
          FROM flash_sale_reservations
          WHERE flash_sale_item_id = $1::uuid
            AND user_id = $2
            AND status IN ('RESERVED', 'CONFIRMED')
          `,
          [lockedItem.id, input.userId],
        );
        const userBought = Number(userBoughtTxRes.rows[0]?.bought ?? 0);
        if (userBought + input.qty > Number(lockedItem.per_user_limit)) {
          throw new PaymentApiException(
            HttpStatus.CONFLICT,
            ErrorCode.PROMOTION_EXHAUSTED,
            `Bạn đã đạt giới hạn mua Flash Sale cho sản phẩm này (${userBought}/${lockedItem.per_user_limit} chiếc/khách). / Per-user flash sale limit reached.`,
            {
              code: 'FLASH_SALE_USER_LIMIT',
              appliedFlashPrice: false,
              regularPriceVnd: itemRegularPrice,
              flashSaleId: lockedItem.flash_sale_id,
              skuId: lockedItem.sku_id,
              perUserLimit: Number(lockedItem.per_user_limit),
              userBought,
            },
          );
        }

        // Atomic quota increment (guarded by WHERE + PostgreSQL CHECK flash_sold <= flash_quota)
        const updatedItemRes = await tx.query<{ flash_sold: number; flash_quota: number }>(
          `
          UPDATE flash_sale_items
          SET flash_sold = flash_sold + $2, updated_at = NOW()
          WHERE id = $1::uuid AND flash_sold + $2 <= flash_quota
          RETURNING flash_sold, flash_quota
          `,
          [lockedItem.id, input.qty],
        );
        if (updatedItemRes.rows.length === 0) {
          throw new PaymentApiException(
            HttpStatus.CONFLICT,
            ErrorCode.PROMOTION_EXHAUSTED,
            `Suất ưu đãi Flash Sale cho sản phẩm này đã hết (${lockedItem.flash_sold}/${lockedItem.flash_quota}) — áp dụng giá bán thường. / Flash sale quota exhausted.`,
            {
              code: 'FLASH_SALE_EXHAUSTED',
              appliedFlashPrice: false,
              regularPriceVnd: itemRegularPrice,
              flashSaleId: lockedItem.flash_sale_id,
              skuId: lockedItem.sku_id,
              flashQuota: Number(lockedItem.flash_quota),
              flashSold: Number(lockedItem.flash_sold),
            },
          );
        }

        const nextSold = Number(updatedItemRes.rows[0]!.flash_sold);
        const quota = Number(updatedItemRes.rows[0]!.flash_quota);
        const reservationId = existingTx?.id ?? randomUUID();

        if (existingTx) {
          await tx.query(
            `
            UPDATE flash_sale_reservations
            SET qty = $2, flash_price_vnd = $3::bigint, status = 'RESERVED', user_id = $4, updated_at = NOW()
            WHERE id = $1::uuid
            `,
            [reservationId, input.qty, Number(lockedItem.flash_price_vnd), input.userId],
          );
        } else {
          await tx.query(
            `
            INSERT INTO flash_sale_reservations (
              id, flash_sale_id, flash_sale_item_id, sku_id,
              order_id, user_id, qty, flash_price_vnd, status
            )
            VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7::int, $8::bigint, 'RESERVED')
            `,
            [
              reservationId,
              lockedItem.flash_sale_id,
              lockedItem.id,
              lockedItem.sku_id,
              input.orderId,
              input.userId,
              input.qty,
              Number(lockedItem.flash_price_vnd),
            ],
          );
        }

        return {
          reserved: true as const,
          appliedFlashPrice: true as const,
          idempotentReplay: false,
          reservationId,
          flashSaleId: lockedItem.flash_sale_id,
          flashSaleItemId: lockedItem.id,
          skuId: lockedItem.sku_id,
          qty: input.qty,
          flashPriceVnd: Number(lockedItem.flash_price_vnd),
          regularPriceVnd: itemRegularPrice,
          flashSold: nextSold,
          flashQuota: quota,
          remainingQuota: Math.max(0, quota - nextSold),
          userBought: userBought + input.qty,
          perUserLimit: Number(lockedItem.per_user_limit),
          endsAt: toIso(lockedEvt.ends_at),
        };
      });

      if (shouldReleaseRedis && redisLock.available) {
        await this.redis.releaseFlashSaleItemLua(
          candidate.flash_sale_id,
          candidate.sku_id,
          input.userId,
          input.qty,
        );
      }

      return txResult;
    } catch (error) {
      if (redisLock.available) {
        await this.redis.releaseFlashSaleItemLua(
          candidate.flash_sale_id,
          candidate.sku_id,
          input.userId,
          input.qty,
        );
      }
      throw error;
    }
  }

  async releaseFlashSale(rawBody: unknown): Promise<FlashSaleReleaseResult> {
    const parsed = ReleaseFlashSaleSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu hoàn suất Flash Sale không hợp lệ. / Invalid flash sale release payload.',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    const released: Array<{
      flashSaleId: string;
      flashSaleItemId: string;
      skuId: string;
      userId: string;
      qty: number;
    }> = [];

    await this.db.transaction(async (tx: AtelierDbExecutor) => {
      const clauses = [`order_id = $1`, `status IN ('RESERVED', 'CONFIRMED')`];
      const params: unknown[] = [input.orderId];
      if (input.flashSaleId) {
        params.push(input.flashSaleId);
        clauses.push(`flash_sale_id = $${params.length}::uuid`);
      }
      if (input.skuId) {
        params.push(input.skuId);
        clauses.push(`sku_id = $${params.length}`);
      }

      // Acquire flash_sale_items locks FIRST in deterministic id ASC order (matching reserveFlashSale)
      // BEFORE locking/updating flash_sale_reservations to eliminate AB/BA 40P01 deadlocks.
      const candidateItemRes = await tx.query<{ flash_sale_item_id: string }>(
        `
        SELECT DISTINCT flash_sale_item_id
        FROM flash_sale_reservations
        WHERE ${clauses.join(' AND ')}
        ORDER BY flash_sale_item_id ASC
        `,
        params,
      );
      const itemIds = candidateItemRes.rows.map((r) => r.flash_sale_item_id);
      if (itemIds.length === 0) {
        return;
      }

      await tx.query(
        `
        SELECT id FROM flash_sale_items
        WHERE id = ANY($1::uuid[])
        ORDER BY id ASC
        FOR UPDATE
        `,
        [itemIds],
      );

      const rowsRes = await tx.query<FlashSaleReservationRow>(
        `
        SELECT * FROM flash_sale_reservations
        WHERE ${clauses.join(' AND ')}
        ORDER BY flash_sale_item_id ASC, id ASC
        FOR UPDATE
        `,
        params,
      );

      for (const row of rowsRes.rows) {
        const upd = await tx.query<{ id: string }>(
          `
          UPDATE flash_sale_reservations
          SET status = 'RELEASED', updated_at = NOW()
          WHERE id = $1::uuid AND status IN ('RESERVED', 'CONFIRMED')
          RETURNING id
          `,
          [row.id],
        );
        if (upd.rows.length > 0) {
          await tx.query(
            `
            UPDATE flash_sale_items
            SET flash_sold = GREATEST(0, flash_sold - $2), updated_at = NOW()
            WHERE id = $1::uuid
            `,
            [row.flash_sale_item_id, Number(row.qty)],
          );
          released.push({
            flashSaleId: row.flash_sale_id,
            flashSaleItemId: row.flash_sale_item_id,
            skuId: row.sku_id,
            userId: row.user_id,
            qty: Number(row.qty),
          });
        }
      }
    });

    for (const item of released) {
      await this.redis.releaseFlashSaleItemLua(
        item.flashSaleId,
        item.skuId,
        item.userId,
        item.qty,
      );
    }

    return {
      orderId: input.orderId,
      releasedCount: released.length,
      releasedItems: released.map(({ flashSaleId, flashSaleItemId, skuId, qty }) => ({
        flashSaleId,
        flashSaleItemId,
        skuId,
        qty,
      })),
    };
  }

  // ==========================================================================
  // 3. Promo Banners CRUD + Public Active
  // ==========================================================================

  private mapBannerRow(row: PromoBannerRow): PromoBannerDto {
    return {
      id: row.id,
      campaignId: row.campaign_id ?? null,
      placement: row.placement,
      title: row.title,
      message: row.subtitle?.trim() || row.title,
      subtitle: row.subtitle ?? null,
      badgeText: row.badge_text ?? null,
      ctaLabel: row.cta_label ?? null,
      ctaUrl: row.cta_url ?? null,
      imageUrl: row.image_url ?? null,
      themeVariant: row.theme_variant || 'ATELIER_GOLD',
      priority: Number(row.priority ?? 10),
      isActive: Boolean(row.is_active),
      dismissible: true,
      startsAt: toIso(row.starts_at),
      endsAt: toIso(row.ends_at),
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  async listPromoBanners(rawQuery: Record<string, unknown> = {}): Promise<{
    items: PromoBannerDto[];
    total: number;
  }> {
    const clauses: string[] = [];
    const params: unknown[] = [];

    const placement =
      typeof rawQuery.placement === 'string' ? rawQuery.placement.trim().toUpperCase() : '';
    if (placement && placement !== 'ALL') {
      params.push(placement);
      clauses.push(`placement = $${params.length}`);
    }
    const campaignId =
      typeof rawQuery.campaignId === 'string' && UUID_REGEX.test(rawQuery.campaignId.trim())
        ? rawQuery.campaignId.trim()
        : '';
    if (campaignId) {
      params.push(campaignId);
      clauses.push(`campaign_id = $${params.length}::uuid`);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const res = await this.db.query<PromoBannerRow>(
      `
      SELECT * FROM promo_banners
      ${whereSql}
      ORDER BY priority ASC, created_at DESC
      `,
      params,
    );
    const items = res.rows.map((r) => this.mapBannerRow(r));
    return { items, total: items.length };
  }

  async listActivePromoBanners(placement?: string): Promise<PromoBannerDto[]> {
    const normalized = placement?.trim().toUpperCase();
    const res = normalized
      ? await this.db.query<PromoBannerRow>(
          `
          SELECT * FROM promo_banners
          WHERE is_active = TRUE
            AND placement = $1
            AND starts_at <= NOW()
            AND ends_at >= NOW()
          ORDER BY priority ASC, created_at DESC
          `,
          [normalized],
        )
      : await this.db.query<PromoBannerRow>(
          `
          SELECT * FROM promo_banners
          WHERE is_active = TRUE
            AND starts_at <= NOW()
            AND ends_at >= NOW()
          ORDER BY priority ASC, created_at DESC
          `,
        );
    return res.rows.map((r) => this.mapBannerRow(r));
  }

  async createPromoBanner(rawBody: unknown): Promise<PromoBannerDto> {
    const parsed = CreatePromoBannerSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu tạo banner khuyến mãi không hợp lệ. / Invalid promo banner payload.',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    const startsAt = input.startsAt ?? new Date().toISOString();
    const endsAt =
      input.endsAt ?? new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString();
    if (new Date(endsAt).getTime() <= new Date(startsAt).getTime()) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Thời gian kết thúc banner phải sau thời gian bắt đầu.',
      );
    }

    const id = randomUUID();
    const res = await this.db.query<PromoBannerRow>(
      `
      INSERT INTO promo_banners (
        id, campaign_id, placement, title, subtitle, badge_text,
        cta_label, cta_url, image_url, theme_variant, priority,
        is_active, starts_at, ends_at
      )
      VALUES (
        $1::uuid, $2::uuid, $3, $4, $5, $6,
        $7, $8, $9, $10, $11::int,
        $12, $13::timestamptz, $14::timestamptz
      )
      RETURNING *
      `,
      [
        id,
        input.campaignId ?? null,
        input.placement,
        input.title,
        input.subtitle ?? input.message ?? null,
        input.badgeText ?? null,
        input.ctaLabel ?? null,
        input.ctaUrl ?? null,
        input.imageUrl ?? null,
        input.themeVariant,
        input.priority,
        input.isActive,
        startsAt,
        endsAt,
      ],
    );
    return this.mapBannerRow(res.rows[0]!);
  }

  async updatePromoBanner(id: string, rawBody: unknown): Promise<PromoBannerDto> {
    if (!UUID_REGEX.test(id.trim())) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'bannerId không hợp lệ.',
      );
    }
    const parsed = UpdatePromoBannerSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu cập nhật banner không hợp lệ.',
        { issues: parsed.error.issues },
      );
    }
    const existingRes = await this.db.query<PromoBannerRow>(
      `SELECT * FROM promo_banners WHERE id = $1::uuid LIMIT 1`,
      [id.trim()],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy banner "${id}".`,
      );
    }
    const input = parsed.data;
    const res = await this.db.query<PromoBannerRow>(
      `
      UPDATE promo_banners
      SET
        campaign_id = $2::uuid,
        placement = $3,
        title = $4,
        subtitle = $5,
        badge_text = $6,
        cta_label = $7,
        cta_url = $8,
        image_url = $9,
        theme_variant = $10,
        priority = $11::int,
        is_active = $12,
        starts_at = $13::timestamptz,
        ends_at = $14::timestamptz,
        updated_at = NOW()
      WHERE id = $1::uuid
      RETURNING *
      `,
      [
        existing.id,
        input.campaignId !== undefined ? input.campaignId : existing.campaign_id,
        input.placement ?? existing.placement,
        input.title ?? existing.title,
        input.subtitle !== undefined
          ? input.subtitle
          : input.message !== undefined
            ? input.message
            : existing.subtitle,
        input.badgeText !== undefined ? input.badgeText : existing.badge_text,
        input.ctaLabel !== undefined ? input.ctaLabel : existing.cta_label,
        input.ctaUrl !== undefined ? input.ctaUrl : existing.cta_url,
        input.imageUrl !== undefined ? input.imageUrl : existing.image_url,
        input.themeVariant ?? existing.theme_variant,
        input.priority ?? existing.priority,
        input.isActive !== undefined ? input.isActive : existing.is_active,
        input.startsAt ?? toIso(existing.starts_at),
        input.endsAt ?? toIso(existing.ends_at),
      ],
    );
    return this.mapBannerRow(res.rows[0]!);
  }

  async deletePromoBanner(id: string): Promise<{ id: string; deleted: boolean }> {
    if (!UUID_REGEX.test(id.trim())) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'bannerId không hợp lệ.',
      );
    }
    const res = await this.db.query<{ id: string }>(
      `DELETE FROM promo_banners WHERE id = $1::uuid RETURNING id`,
      [id.trim()],
    );
    if (!res.rows[0]) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy banner "${id}".`,
      );
    }
    return { id: res.rows[0].id, deleted: true };
  }
}
