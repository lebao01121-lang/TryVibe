import { randomBytes, randomUUID } from 'node:crypto';
import { HttpStatus, Inject, Injectable, Optional } from '@nestjs/common';
import { z } from 'zod';
import {
  AdminPromotionsQuerySchema,
  ApprovePromotionDraftDtoSchema,
  toIso,
  CreatePromotionDtoSchema,
  ErrorCode,
  GenerateVoucherCodesSchema,
  LockPromotionDtoSchema,
  LoyaltyTierSchema,
  PromoStatus,
  PromoType,
  PromotionStackingGroup,
  PromotionStackingGroupSchema,
  ReleasePromotionDtoSchema,
  Role,
  UpdatePromotionDtoSchema,
  VoucherCodePoolStatus,
  VoucherOfferKind,
  VoucherOfferKindSchema,
  type AllocatedItemDiscount,
  type EvaluatePromotionResultDTO,
  type LoyaltyTier,
  type MarginGuardResult,
  type PagePagination,
  type PromotionDTO,
  type VoucherCodePoolDTO,
  type VoucherOfferKind as VoucherOfferKindValue,
} from '@atelier/contracts';
import { PaymentRedisService } from '../cache/payment-redis.service';
import { PaymentApiException } from '../common/payment-api.exception';
import {
  FREE_SHIP_THRESHOLD_VND,
  PAYMENT_CONFIG_TOKEN,
  type PaymentPromoConfig,
} from '../config/env';
import { PaymentDbService } from '../db/payment-db.service';
import {
  evaluateHitlMarginGuard,
  evaluateMarginGuard,
  fetchInternalSkuCostsMap,
  MARGIN_GUARD_BLOCKED_MESSAGE,
  MARGIN_GUARD_HITL_REQUIRED_MESSAGE,
} from '../marketing/margin-guard.util';
import {
  computeBxgyDiscount,
  computeSpendTierDiscount,
  isYaMeDeepPromoLine,
  meetsMinLoyaltyTier,
  normalizeLoyaltyTier,
  parsePromotionRuleJsonb,
  type PromotionRuleJsonb,
} from './promo-rules.util';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeInputPromoType(raw: string | undefined): PromoType {
  const upper = (raw ?? 'PERCENT').trim().toUpperCase();
  switch (upper) {
    case 'PERCENTAGE':
    case 'PERCENT':
      return PromoType.PERCENT;
    case 'FIXED_AMOUNT':
    case 'FIXED':
      return PromoType.FIXED;
    case 'FREESHIP':
      return PromoType.FREESHIP;
    case 'OUTFIT_COMBO':
      return PromoType.OUTFIT_COMBO;
    case 'FLASH_SALE':
      return PromoType.FLASH_SALE;
    case 'CLEARANCE_ODD_SIZE':
      return PromoType.CLEARANCE_ODD_SIZE;
    default:
      return PromoType.PERCENT;
  }
}

function toUiDiscountType(promoType: PromoType): string {
  if (promoType === PromoType.PERCENT) return 'PERCENTAGE';
  if (promoType === PromoType.FIXED) return 'FIXED_AMOUNT';
  return promoType;
}

interface EvaluateLineItemInput {
  skuId: string;
  skuCode?: string;
  productId?: string;
  categorySlug?: string | null;
  categorySlugs?: string[];
  basePriceVnd?: number;
  unitPriceVnd: number;
  isDeepPromoItem?: boolean;
  /** Strictly internal optional input for Layer-5 safe Margin Guard — NEVER echoed */
  unitCostVnd?: number | null;
  qty: number;
  slot?: string | null;
  sizeCode?: string;
  bundleGroupId?: string | null;
}

const ExtendedEvaluateLineItemSchema = z.object({
  skuId: z.string().min(1),
  skuCode: z.string().trim().min(1).max(64).optional(),
  productId: z.string().min(1).optional(),
  categorySlug: z.string().trim().min(1).max(120).nullable().optional(),
  categorySlugs: z.array(z.string().trim().min(1).max(120)).optional(),
  basePriceVnd: z.number().int().nonnegative().optional(),
  unitPriceVnd: z.number().int().nonnegative(),
  isDeepPromoItem: z.boolean().optional(),
  unitCostVnd: z.coerce.number().int().nonnegative().nullable().optional(),
  qty: z.number().int().positive(),
  slot: z.string().nullable().optional(),
  sizeCode: z.string().trim().max(16).optional(),
  bundleGroupId: z.string().nullable().optional(),
});

const ExtendedEvaluatePromotionSchema = z.object({
  voucherCode: z.string().trim().max(64).nullable().optional(),
  shippingPromoCode: z.string().trim().max(64).nullable().optional(),
  voucherCodes: z.array(z.string().trim().min(1).max(64)).max(5).optional(),
  items: z.array(ExtendedEvaluateLineItemSchema).min(1),
  subtotalVnd: z.number().int().nonnegative().optional(),
  shippingFeeVnd: z.number().int().nonnegative().optional(),
  shippingMethod: z.enum(['GHN', 'GHTK', 'AHAMOVE_2H', 'VIETTEL_POST', 'PICKUP']).optional(),
  userId: z.string().min(1).nullable().optional(),
  isNewCustomer: z.boolean().optional(),
  isFirstOrder: z.boolean().optional(),
  loyaltyTier: LoyaltyTierSchema.nullable().optional(),
  vipDiscountPct: z.coerce.number().int().min(0).max(15).optional(),
  loyaltyPointsUsed: z.coerce.number().int().nonnegative().optional(),
  loyaltyDiscountVnd: z.coerce.number().int().nonnegative().optional(),
  comboDistinctSlots: z.number().int().nonnegative().optional(),
  allowAutoApply: z.boolean().optional(),
});

const ExtendedLockPromotionSchema = LockPromotionDtoSchema.extend({
  shippingPromoCode: z.string().trim().max(64).nullable().optional(),
  shippingDiscountVnd: z.number().int().nonnegative().optional(),
  items: z.array(ExtendedEvaluateLineItemSchema).optional(),
  subtotalVnd: z.number().int().nonnegative().optional(),
  isNewCustomer: z.boolean().optional(),
  isFirstOrder: z.boolean().optional(),
  loyaltyTier: LoyaltyTierSchema.nullable().optional(),
});

const MarginGuardCheckInputSchema = z.object({
  minMarginGuardPct: z.coerce.number().min(0).max(100),
  totalItemDiscountVnd: z.coerce.number().int().nonnegative().default(0),
  items: z
    .array(
      z.object({
        skuId: z.string().optional(),
        skuCode: z.string().optional(),
        qty: z.coerce.number().int().positive().default(1),
        unitPriceVnd: z.coerce.number().int().nonnegative(),
        unitCostVnd: z.coerce.number().int().nonnegative().nullable().optional(),
      }),
    )
    .min(1),
});

const ExtendedGenerateCodesSchema = GenerateVoucherCodesSchema.extend({
  codeLength: z.coerce.number().int().min(6).max(32).optional(),
  batchRef: z.string().trim().max(64).optional(),
});

const VOUCHER_POOL_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateRandomPoolToken(length: number): string {
  const bytes = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += VOUCHER_POOL_ALPHABET[bytes[i]! % VOUCHER_POOL_ALPHABET.length];
  }
  return out;
}

const ExtendedClearanceDraftSchema = z.object({
  code: z.string().trim().min(3).max(64),
  name: z.string().trim().min(2).max(180),
  description: z.string().max(500).optional(),
  discountPercent: z.number().min(1).max(70),
  targetProductIds: z.array(z.string().min(1)).default([]),
  targetSkuCodes: z.array(z.string().min(1)).default([]),
  targetSizes: z.array(z.string().trim().min(1)).optional(),
  maxUses: z.number().int().positive().max(100_000).default(100),
  minOrderVnd: z.number().int().nonnegative().optional(),
  maxDiscountVnd: z.number().int().nonnegative().optional(),
  startsAt: z.string().nullable().optional(),
  endsAt: z.string().nullable().optional(),
  rationale: z.string().max(500).optional(),
});

interface PromotionRow {
  id: string;
  code: string;
  name: string;
  description: string | null;
  promo_type: PromoType;
  discount_value: number;
  max_discount_vnd: string | number | bigint;
  min_order_vnd: string | number | bigint;
  target_sizes_jsonb: string[] | string | null;
  target_product_ids_jsonb: string[] | string | null;
  target_sku_codes_jsonb: string[] | string | null;
  target_category_slugs_jsonb?: string[] | string | null;
  rule_jsonb?: Record<string, unknown> | string | null;
  min_loyalty_tier?: string | null;
  first_order_only?: boolean | null;
  auto_apply?: boolean | null;
  stacking_group?: PromotionStackingGroup | null;
  budget_cap_vnd?: string | number | bigint | null;
  budget_spent_vnd?: string | number | bigint | null;
  min_margin_guard_pct?: string | number | null;
  is_private?: boolean | null;
  bonus_tryon_credits: number;
  usage_limit: number;
  used_count: number;
  per_user_limit: number;
  new_customer_only?: boolean | null;
  status: PromoStatus;
  created_by_actor_type: 'USER' | 'AI_COPILOT' | 'SYSTEM';
  approved_by?: string | null;
  approved_at?: Date | string | null;
  campaign_id?: string | null;
  linked_affiliate_id?: string | null;
  affiliate_code?: string | null;
  approval_audit_log_id?: string | null;
  start_at: Date | string;
  end_at: Date | string;
  created_at: Date | string;
  updated_at: Date | string;
}

interface VoucherCodePoolRow {
  id: string;
  promotion_id: string;
  code: string;
  batch_ref: string | null;
  assigned_user_id: string | null;
  offer_kind?: VoucherOfferKindValue | string | null;
  cycle_year?: number | null;
  expires_at?: Date | string | null;
  source_order_id?: string | null;
  status: VoucherCodePoolStatus;
  redeemed_order_id: string | null;
  redeemed_by_user_id: string | null;
  redeemed_at: Date | string | null;
  created_at: Date | string;
  promo_name?: string | null;
  promo_description?: string | null;
  promo_type?: string | null;
  promo_discount_value?: number | string | null;
  promo_min_order_vnd?: number | string | null;
}

interface RedemptionRow {
  id: string;
  promotion_id: string;
  user_id: string | null;
  order_id: string;
  status: string;
  expires_at: Date | string;
  discount_vnd?: string | number | bigint | null;
  pool_code?: string | null;
}

export interface RichPromotionDto extends PromotionDTO {
  title: string;
  promoType: PromoType;
  discountType: string;
  discountValue: number;
  usageLimit: number;
  applicableSkus: string[];
  applicableSpuIds: string[];
  targetSizes: string[];
  targetCategorySlugs: string[];
  ruleJsonb: PromotionRuleJsonb;
  minLoyaltyTier: LoyaltyTier | null;
  firstOrderOnly: boolean;
  newCustomerOnly?: boolean;
  autoApply: boolean;
  stackingGroup: PromotionStackingGroup;
  budgetCapVnd: number;
  budgetSpentVnd: number;
  minMarginGuardPct: number | null;
  isPrivate: boolean;
  bonusTryonCredits: number;
  campaignId: string | null;
  linkedAffiliateId: string | null;
  affiliateCode: string | null;
  approvalAuditLogId: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
  marginGuardPassed?: boolean;
  code_guard?: 'MARGIN_GUARD_HITL_REQUIRED' | 'MARGIN_GUARD_BLOCKED';
  marginGuard?: MarginGuardResult;
}

export interface AppliedPromotionSummary {
  promotionId: string;
  code: string;
  poolCode?: string | null;
  promoType: PromoType;
  stackingGroup: PromotionStackingGroup;
  discountVnd: number;
  shippingDiscountVnd: number;
  autoApplied?: boolean;
}

export interface GenerateVoucherCodesResult {
  promotionId: string;
  promotionCode: string;
  batchRef: string;
  generatedCount: number;
  codes: VoucherCodePoolDTO[];
}

export interface ListVoucherCodesResult {
  promotionId: string;
  promotionCode: string;
  items: VoucherCodePoolDTO[];
  pagination: PagePagination;
  summary: {
    total: number;
    available: number;
    locked: number;
    redeemed: number;
    expired: number;
    revoked: number;
  };
}

export interface AdminPromotionsListResult {
  items: RichPromotionDto[];
  pagination: PagePagination;
  summary: {
    total: number;
    active: number;
    nhapAi: number;
    pendingHitl: number;
    inactive: number;
    archived: number;
  };
}

export interface PromotionMutationResult extends RichPromotionDto {
  before: RichPromotionDto;
  after: RichPromotionDto;
  deleted?: boolean;
  archived?: boolean;
  activated?: boolean;
  alreadyActive?: boolean;
}

export interface RichEvaluatePromotionResult extends EvaluatePromotionResultDTO {
  subtotalVnd: number;
  comboDiscountPct: number;
  comboDiscountVnd: number;
  voucherDiscountVnd: number;
  shippingFeeVnd: number;
  shippingVoucherCode?: string | null;
  shippingPromoCode?: string | null;
  shippingPromotionId?: string | null;
  loyaltyDiscountVnd?: number;
  stackingGroup?: PromotionStackingGroup | null;
  autoAppliedCode?: string | null;
  appliedPromotions: AppliedPromotionSummary[];
  marginGuardPassed: boolean;
  marginGuard: MarginGuardResult;
  campaignId?: string | null;
  linkedAffiliateId?: string | null;
  affiliateCode?: string | null;
  linkedAffiliateUserId?: string | null;
  bonusTryonCredits: number;
  allocatedDiscounts: AllocatedItemDiscount[];
}

export interface ResolveAffiliateByVoucherResult {
  found: boolean;
  voucherCode: string;
  promotionId: string | null;
  promotionCode: string | null;
  campaignId: string | null;
  linkedAffiliateId: string | null;
  affiliateCode: string | null;
  affiliateUserId: string | null;
  affiliateEmail: string | null;
  affiliateStatus: string | null;
}

export interface LockPromotionResult {
  redemptionId: string;
  promotionId: string;
  voucherCode: string;
  poolCode?: string | null;
  shippingRedemptionId?: string | null;
  shippingPromotionId?: string | null;
  shippingVoucherCode?: string | null;
  orderId: string;
  status: 'LOCKED' | 'REDEEMED';
  expiresAt: string;
  idempotentReplay: boolean;
}

export interface ReleasePromotionResult {
  orderId: string;
  releasedCount: number;
  releasedCodes: string[];
}

function parseStringArray(raw: string[] | string | null | undefined): string[] {
  if (Array.isArray(raw)) {
    return raw.map((v) => String(v));
  }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? parsed.map((v) => String(v)) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function computeComboDiscountPct(distinctSlotCount: number): number {
  if (distinctSlotCount >= 3) {
    return 10;
  }
  if (distinctSlotCount === 2) {
    return 5;
  }
  return 0;
}

@Injectable()
export class PromotionsService {
  constructor(
    private readonly db: PaymentDbService,
    private readonly redis: PaymentRedisService,
    @Optional()
    @Inject(PAYMENT_CONFIG_TOKEN)
    private readonly config?: PaymentPromoConfig,
  ) {}

  private resolveStackingGroup(row: PromotionRow): PromotionStackingGroup {
    const raw = row.stacking_group?.trim().toUpperCase();
    if (
      raw === PromotionStackingGroup.PRODUCT ||
      raw === PromotionStackingGroup.SHIPPING ||
      raw === PromotionStackingGroup.EXCLUSIVE
    ) {
      return raw;
    }
    return row.promo_type === PromoType.FREESHIP
      ? PromotionStackingGroup.SHIPPING
      : PromotionStackingGroup.PRODUCT;
  }

  private mapPromotionRow(row: PromotionRow): RichPromotionDto {
    const discountValue = Number(row.discount_value ?? 0);
    const isPercentType =
      row.promo_type === PromoType.PERCENT ||
      row.promo_type === PromoType.CLEARANCE_ODD_SIZE ||
      row.promo_type === PromoType.OUTFIT_COMBO ||
      (row.promo_type === PromoType.FLASH_SALE && discountValue <= 100);

    const maxDiscountNum = Number(row.max_discount_vnd ?? 0);
    const usageLimit = Number(row.usage_limit ?? 0);
    const targetProductIds = parseStringArray(row.target_product_ids_jsonb);
    const targetSkuCodes = parseStringArray(row.target_sku_codes_jsonb);
    const targetCategorySlugs = parseStringArray(row.target_category_slugs_jsonb);
    const ruleJsonb = parsePromotionRuleJsonb(row.rule_jsonb);
    const firstOrderOnly = Boolean(
      row.first_order_only || row.new_customer_only || ruleJsonb.firstOrderOnly,
    );
    const minLoyaltyTier = normalizeLoyaltyTier(
      row.min_loyalty_tier ?? ruleJsonb.minLoyaltyTier ?? null,
    );
    const stackingGroup = this.resolveStackingGroup(row);
    const budgetCapVnd = Number(row.budget_cap_vnd ?? 0);
    const budgetSpentVnd = Number(row.budget_spent_vnd ?? 0);
    const minMarginGuardPct =
      row.min_margin_guard_pct !== null && row.min_margin_guard_pct !== undefined
        ? Number(row.min_margin_guard_pct)
        : null;

    return {
      id: row.id,
      code: row.code,
      name: row.name,
      title: row.name,
      description: row.description ?? null,
      type: row.promo_type,
      promoType: row.promo_type,
      discountType: toUiDiscountType(row.promo_type),
      status: row.status,
      discountValue,
      discountPercent: isPercentType ? discountValue : null,
      discountAmountVnd: isPercentType ? null : discountValue,
      maxDiscountVnd: maxDiscountNum > 0 ? maxDiscountNum : null,
      minOrderVnd: Number(row.min_order_vnd ?? 0),
      usageLimit,
      maxUses: usageLimit > 0 ? usageLimit : null,
      usedCount: Number(row.used_count ?? 0),
      perUserLimit: Number(row.per_user_limit ?? 0) > 0 ? Number(row.per_user_limit) : null,
      firstOrderOnly,
      newCustomerOnly: firstOrderOnly,
      autoApply: Boolean(row.auto_apply),
      stackingGroup,
      budgetCapVnd,
      budgetSpentVnd,
      minMarginGuardPct,
      isPrivate: Boolean(row.is_private),
      ruleJsonb,
      targetCategorySlugs,
      minLoyaltyTier,
      targetSizes: parseStringArray(row.target_sizes_jsonb),
      targetProductIds,
      applicableSpuIds: targetProductIds,
      targetSkuCodes,
      applicableSkus: targetSkuCodes,
      bonusTryonCredits: Number(row.bonus_tryon_credits ?? 0),
      campaignId: row.campaign_id ?? null,
      linkedAffiliateId: row.linked_affiliate_id ?? null,
      affiliateCode: row.affiliate_code ?? null,
      approvalAuditLogId: row.approval_audit_log_id ?? null,
      startsAt: toIso(row.start_at),
      endsAt: toIso(row.end_at),
      createdByActorType: row.created_by_actor_type ?? 'SYSTEM',
      approvedBy: row.approved_by ?? null,
      approvedAt: row.approved_at ? toIso(row.approved_at) : null,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  private mapCodePoolRow(row: VoucherCodePoolRow): VoucherCodePoolDTO {
    const pType = (row.promo_type ?? '').toUpperCase();
    const rawVal = row.promo_discount_value !== undefined && row.promo_discount_value !== null ? Number(row.promo_discount_value) : null;
    const offerKindParsed = VoucherOfferKindSchema.safeParse(row.offer_kind);
    return {
      id: row.id,
      promotionId: row.promotion_id,
      code: row.code,
      offerKind: offerKindParsed.success ? offerKindParsed.data : VoucherOfferKind.PUBLIC,
      ...(row.promo_name !== undefined ? { title: row.promo_name } : {}),
      ...(row.promo_description !== undefined ? { description: row.promo_description } : {}),
      ...(rawVal !== null
        ? {
            discountPercent: pType === 'PERCENT' || pType === 'CLEARANCE_ODD_SIZE' ? rawVal : null,
            discountAmountVnd: pType === 'FIXED' || pType === 'FLASH_SALE' || pType === 'FREESHIP' ? rawVal : null,
          }
        : {}),
      ...(row.promo_min_order_vnd !== undefined && row.promo_min_order_vnd !== null
        ? { minOrderVnd: Number(row.promo_min_order_vnd) }
        : {}),
      status: row.status,
      assignedUserId: row.assigned_user_id ?? null,
      redeemedByUserId: row.redeemed_by_user_id ?? null,
      redeemedOrderId: row.redeemed_order_id ?? null,
      redeemedAt: row.redeemed_at ? toIso(row.redeemed_at) : null,
      expiresAt: row.expires_at ? toIso(row.expires_at) : null,
      createdAt: toIso(row.created_at),
    };
  }

  private async loadPromotionRowByIdOrCode(idOrCode: string): Promise<PromotionRow | null> {
    const trimmed = idOrCode.trim();
    if (!trimmed) {
      return null;
    }
    if (UUID_REGEX.test(trimmed)) {
      const res = await this.db.query<PromotionRow>(
        'SELECT * FROM promotions WHERE id = $1::uuid LIMIT 1',
        [trimmed],
      );
      return res.rows[0] ?? null;
    }
    const res = await this.db.query<PromotionRow>(
      'SELECT * FROM promotions WHERE UPPER(code) = $1 LIMIT 1',
      [trimmed.toUpperCase()],
    );
    return res.rows[0] ?? null;
  }

  async listPromotions(statusFilter?: string): Promise<RichPromotionDto[]> {
    const normalized = statusFilter?.trim().toUpperCase();
    const res =
      normalized && normalized !== 'ALL'
        ? await this.db.query<PromotionRow>(
            `
            SELECT *
            FROM promotions
            WHERE status = $1
            ORDER BY created_at DESC
            `,
            [normalized],
          )
        : await this.db.query<PromotionRow>(
            `
            SELECT *
            FROM promotions
            ORDER BY created_at DESC
            `,
          );

    return res.rows.map((row: PromotionRow) => this.mapPromotionRow(row));
  }

  async listActivePromotions(includePrivate = false): Promise<RichPromotionDto[]> {
    const res = await this.db.query<PromotionRow>(
      `
      SELECT *
      FROM promotions
      WHERE status = 'ACTIVE'
        AND start_at <= NOW()
        AND end_at >= NOW()
        AND (usage_limit <= 0 OR used_count < usage_limit)
        AND (budget_cap_vnd <= 0 OR budget_spent_vnd < budget_cap_vnd)
        ${includePrivate ? '' : 'AND COALESCE(is_private, FALSE) = FALSE'}
      ORDER BY created_at DESC
      `,
    );
    return res.rows.map((row: PromotionRow) => this.mapPromotionRow(row));
  }

  async listAdminPromotions(rawQuery: Record<string, unknown>): Promise<AdminPromotionsListResult> {
    const parsed = AdminPromotionsQuerySchema.safeParse(rawQuery);
    const query = parsed.success ? parsed.data : {};

    const clauses: string[] = [];
    const params: unknown[] = [];

    if (query.status && query.status.trim().length > 0 && query.status.trim().toUpperCase() !== 'ALL') {
      params.push(query.status.trim().toUpperCase());
      clauses.push(`status = $${params.length}`);
    }

    if (query.type && query.type.trim().length > 0 && query.type.trim().toUpperCase() !== 'ALL') {
      const normalizedType = normalizeInputPromoType(query.type);
      params.push(normalizedType);
      clauses.push(`promo_type = $${params.length}`);
    }

    if (query.q && query.q.trim().length > 0) {
      params.push(`%${query.q.trim()}%`);
      clauses.push(
        `(code ILIKE $${params.length} OR name ILIKE $${params.length} OR COALESCE(description, '') ILIKE $${params.length})`,
      );
    }

    const campaignIdFilter =
      typeof rawQuery.campaignId === 'string' && UUID_REGEX.test(rawQuery.campaignId.trim())
        ? rawQuery.campaignId.trim()
        : '';
    if (campaignIdFilter) {
      params.push(campaignIdFilter);
      clauses.push(`campaign_id = $${params.length}::uuid`);
    }

    const linkedAffiliateFilter =
      typeof rawQuery.linkedAffiliateId === 'string' &&
      UUID_REGEX.test(rawQuery.linkedAffiliateId.trim())
        ? rawQuery.linkedAffiliateId.trim()
        : '';
    if (linkedAffiliateFilter) {
      params.push(linkedAffiliateFilter);
      clauses.push(`linked_affiliate_id = $${params.length}::uuid`);
    }

    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(200, Math.max(1, query.limit ?? 50));
    const offset = (page - 1) * limit;
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';

    const [countRes, itemsRes, summaryRes] = await Promise.all([
      this.db.query<{ total: string | number }>(
        `SELECT COUNT(*)::int AS total FROM promotions ${whereSql}`,
        params,
      ),
      this.db.query<PromotionRow>(
        `
        SELECT *
        FROM promotions
        ${whereSql}
        ORDER BY
          CASE WHEN status = 'PENDING_HITL_APPROVAL' THEN 0 WHEN status = 'NHAP_AI' THEN 1 WHEN status = 'ACTIVE' THEN 2 ELSE 3 END ASC,
          created_at DESC
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}
        `,
        [...params, limit, offset],
      ),
      this.db.query<{
        total: string | number;
        active: string | number;
        nhap_ai: string | number;
        pending_hitl: string | number;
        inactive: string | number;
        archived: string | number;
      }>(
        `
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE status = 'ACTIVE')::int AS active,
          COUNT(*) FILTER (WHERE status = 'NHAP_AI')::int AS nhap_ai,
          COUNT(*) FILTER (WHERE status = 'PENDING_HITL_APPROVAL')::int AS pending_hitl,
          COUNT(*) FILTER (WHERE status IN ('INACTIVE', 'PAUSED'))::int AS inactive,
          COUNT(*) FILTER (WHERE status IN ('ARCHIVED', 'EXPIRED'))::int AS archived
        FROM promotions
        `,
      ),
    ]);

    const total = Number(countRes.rows[0]?.total ?? 0);
    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);
    const summaryRow = summaryRes.rows[0];

    return {
      items: itemsRes.rows.map((row: PromotionRow) => this.mapPromotionRow(row)),
      pagination: {
        page,
        limit,
        total,
        totalPages,
      },
      summary: {
        total: Number(summaryRow?.total ?? 0),
        active: Number(summaryRow?.active ?? 0),
        nhapAi: Number(summaryRow?.nhap_ai ?? 0),
        pendingHitl: Number(summaryRow?.pending_hitl ?? 0),
        inactive: Number(summaryRow?.inactive ?? 0),
        archived: Number(summaryRow?.archived ?? 0),
      },
    };
  }

  async getPromotionById(idOrCode: string): Promise<RichPromotionDto> {
    const row = await this.loadPromotionRowByIdOrCode(idOrCode);
    if (!row) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy chương trình khuyến mãi "${idOrCode}". / Promotion not found.`,
      );
    }
    return this.mapPromotionRow(row);
  }

  async createPromotion(rawBody: unknown): Promise<RichPromotionDto> {
    const parsed = CreatePromotionDtoSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu tạo mã khuyến mãi không hợp lệ. / Invalid create promotion payload.',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    const normalizedCode = input.code.trim().toUpperCase();
    const name = (input.name ?? input.title ?? '').trim();
    const promoType = normalizeInputPromoType(input.discountType ?? input.type ?? input.promoType);

    let discountValue = 0;
    if (input.discountValue !== undefined) {
      discountValue = Math.round(input.discountValue);
    } else if (promoType === PromoType.FREESHIP) {
      discountValue = 35_000;
    } else if (
      promoType === PromoType.PERCENT ||
      promoType === PromoType.CLEARANCE_ODD_SIZE ||
      promoType === PromoType.OUTFIT_COMBO
    ) {
      discountValue = Math.round(input.discountPercent ?? 0);
    } else {
      discountValue = Math.round(input.discountAmountVnd ?? 0);
    }

    if (
      (promoType === PromoType.PERCENT || promoType === PromoType.CLEARANCE_ODD_SIZE) &&
      (discountValue <= 0 || discountValue > 100)
    ) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Phần trăm giảm giá phải nằm trong khoảng 1% - 100%. / Discount percentage must be between 1 and 100.',
      );
    }

    const rawObj =
      rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};
    const usageLimit = input.usageLimit ?? input.maxUses ?? 1000;
    const perUserLimit = input.perUserLimit ?? 5;
    const minOrderVnd = input.minOrderVnd ?? 0;
    const maxDiscountVnd = input.maxDiscountVnd ?? 0;
    const targetSkuCodes = input.applicableSkus ?? input.targetSkuCodes ?? [];
    const targetProductIds = input.applicableSpuIds ?? input.targetProductIds ?? [];
    const targetSizes = input.targetSizes ?? [];
    const targetCategorySlugs = input.targetCategorySlugs ?? [];
    const ruleJsonb = parsePromotionRuleJsonb(
      (input.ruleJsonb as Record<string, unknown> | null | undefined) ?? null,
    );
    const firstOrderOnly = Boolean(
      input.firstOrderOnly ??
        (typeof rawObj.newCustomerOnly === 'boolean' ? rawObj.newCustomerOnly : undefined) ??
        ruleJsonb.firstOrderOnly ??
        false,
    );
    const minLoyaltyTier = normalizeLoyaltyTier(
      input.minLoyaltyTier ?? ruleJsonb.minLoyaltyTier ?? null,
    );
    const autoApply = Boolean(input.autoApply ?? ruleJsonb.autoApply ?? false);
    const stackingGroupParsed = PromotionStackingGroupSchema.safeParse(input.stackingGroup);
    const stackingGroup: PromotionStackingGroup = stackingGroupParsed.success
      ? stackingGroupParsed.data
      : promoType === PromoType.FREESHIP
        ? PromotionStackingGroup.SHIPPING
        : PromotionStackingGroup.PRODUCT;
    const budgetCapVnd = Math.max(0, Math.round(Number(input.budgetCapVnd ?? 0)));
    const minMarginGuardPct =
      input.minMarginGuardPct !== undefined && input.minMarginGuardPct !== null
        ? Number(input.minMarginGuardPct)
        : null;
    const assignedUserId =
      typeof rawObj.assignedUserId === 'string' && rawObj.assignedUserId.trim().length > 0
        ? rawObj.assignedUserId.trim()
        : typeof rawObj.userId === 'string' && rawObj.userId.trim().length > 0
          ? rawObj.userId.trim()
          : typeof rawObj.targetUserId === 'string' && rawObj.targetUserId.trim().length > 0
            ? rawObj.targetUserId.trim()
            : null;
    const walletSourceOrderId =
      typeof rawObj.sourceOrderId === 'string' && UUID_REGEX.test(rawObj.sourceOrderId.trim())
        ? rawObj.sourceOrderId.trim()
        : null;
    const walletOfferKindParsed = VoucherOfferKindSchema.safeParse(rawObj.offerKind);
    const walletOfferKind: VoucherOfferKindValue = walletOfferKindParsed.success
      ? walletOfferKindParsed.data
      : VoucherOfferKind.CAMPAIGN;
    const isPrivate = Boolean(input.isPrivate ?? (assignedUserId !== null));
    const bonusTryonCredits = input.bonusTryonCredits ?? 0;
    const campaignId =
      typeof input.campaignId === 'string' && UUID_REGEX.test(input.campaignId.trim())
        ? input.campaignId.trim()
        : typeof rawObj.campaignId === 'string' && UUID_REGEX.test(rawObj.campaignId.trim())
          ? rawObj.campaignId.trim()
          : null;
    const linkedAffiliateId =
      typeof input.linkedAffiliateId === 'string' && UUID_REGEX.test(input.linkedAffiliateId.trim())
        ? input.linkedAffiliateId.trim()
        : typeof rawObj.linkedAffiliateId === 'string' &&
            UUID_REGEX.test(rawObj.linkedAffiliateId.trim())
          ? rawObj.linkedAffiliateId.trim()
          : null;
    let affiliateCode =
      typeof input.affiliateCode === 'string' && input.affiliateCode.trim().length > 0
        ? input.affiliateCode.trim().toUpperCase()
        : typeof rawObj.affiliateCode === 'string' && rawObj.affiliateCode.trim().length > 0
          ? rawObj.affiliateCode.trim().toUpperCase()
          : null;
    if (linkedAffiliateId && !affiliateCode) {
      const affLookup = await this.db.query<{ code: string }>(
        `SELECT code FROM kol_affiliates WHERE id = $1::uuid LIMIT 1`,
        [linkedAffiliateId],
      );
      affiliateCode = affLookup.rows[0]?.code ?? null;
    }

    let status: PromoStatus = input.status ?? PromoStatus.ACTIVE;
    const createdByActorType =
      input.createdByActorType ?? (status === PromoStatus.NHAP_AI ? 'AI_COPILOT' : 'USER');
    const startAt = input.startsAt ?? new Date().toISOString();
    const endAt =
      input.endsAt ?? new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();

    if (new Date(endAt).getTime() <= new Date(startAt).getTime()) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Thời gian kết thúc phải sau thời gian bắt đầu. / endsAt must be after startsAt.',
      );
    }

    // Layer-5 Safe HITL Margin Guard check (including worst-case stacking with active Flash Sale in same campaign)
    let hitlMarginGuard: MarginGuardResult = { marginGuardPassed: true };
    if (minMarginGuardPct !== null && minMarginGuardPct > 0) {
      hitlMarginGuard = await this.runCampaignPromotionHitlGuard({
        campaignId,
        promoType,
        discountValue,
        maxDiscountVnd,
        minMarginGuardPct,
        rawObj,
        targetSkuCodes,
      });
      if (!hitlMarginGuard.marginGuardPassed) {
        if (rawObj.strictBlockOnMarginBreach === true) {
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
        status = PromoStatus.PENDING_HITL_APPROVAL;
      }
    }

    const id = randomUUID();
    try {
      const inserted = await this.db.query<PromotionRow>(
        `
        INSERT INTO promotions (
          id, code, name, description, promo_type, discount_value,
          max_discount_vnd, min_order_vnd, target_sizes_jsonb,
          target_product_ids_jsonb, target_sku_codes_jsonb,
          bonus_tryon_credits, usage_limit, used_count, per_user_limit,
          status, created_by_actor_type, start_at, end_at, new_customer_only,
          target_category_slugs_jsonb, rule_jsonb, min_loyalty_tier,
          first_order_only, auto_apply, stacking_group,
          budget_cap_vnd, budget_spent_vnd, min_margin_guard_pct, is_private,
          campaign_id, linked_affiliate_id, affiliate_code
        )
        VALUES (
          $1, $2, $3, $4, $5, $6,
          $7, $8, $9::jsonb,
          $10::jsonb, $11::jsonb,
          $12, $13, 0, $14,
          $15, $16, $17::timestamptz, $18::timestamptz, $19,
          $20::jsonb, $21::jsonb, $22,
          $23, $24, $25,
          $26::bigint, 0, $27::numeric, $28,
          $29::uuid, $30::uuid, $31
        )
        RETURNING *
        `,
        [
          id,
          normalizedCode,
          name,
          input.description ?? null,
          promoType,
          discountValue,
          maxDiscountVnd,
          minOrderVnd,
          JSON.stringify(targetSizes),
          JSON.stringify(targetProductIds),
          JSON.stringify(targetSkuCodes),
          bonusTryonCredits,
          usageLimit,
          perUserLimit,
          status,
          createdByActorType,
          startAt,
          endAt,
          firstOrderOnly,
          JSON.stringify(targetCategorySlugs),
          JSON.stringify(ruleJsonb),
          minLoyaltyTier,
          firstOrderOnly,
          autoApply,
          stackingGroup,
          budgetCapVnd,
          minMarginGuardPct,
          isPrivate,
          campaignId,
          linkedAffiliateId,
          affiliateCode,
        ],
      );

      if (assignedUserId && status === PromoStatus.ACTIVE) {
        await this.db.query(
          `INSERT INTO voucher_code_pools (
             id, promotion_id, code, batch_ref, assigned_user_id, offer_kind, cycle_year,
             expires_at, source_order_id, status
           ) VALUES (
             $1::uuid, $2::uuid, $3, $4, $5, $6, NULL,
             $7::timestamptz, $8::uuid, 'AVAILABLE'
           )
           ON CONFLICT (code) DO UPDATE
             SET assigned_user_id = EXCLUDED.assigned_user_id,
                 offer_kind = EXCLUDED.offer_kind,
                 expires_at = EXCLUDED.expires_at,
                 source_order_id = COALESCE(EXCLUDED.source_order_id, voucher_code_pools.source_order_id)`,
          [
            randomUUID(),
            id,
            normalizedCode,
            `WALLET-${walletOfferKind}`,
            assignedUserId,
            walletOfferKind,
            endAt,
            walletSourceOrderId,
          ],
        );
      }

      await this.redis.clearPromotionCaches(normalizedCode);
      const mapped = this.mapPromotionRow(inserted.rows[0]);
      return {
        ...mapped,
        marginGuardPassed: hitlMarginGuard.marginGuardPassed,
        marginGuard: hitlMarginGuard,
        ...(!hitlMarginGuard.marginGuardPassed
          ? { code_guard: 'MARGIN_GUARD_HITL_REQUIRED' as const }
          : {}),
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes('unique') || msg.includes('duplicate')) {
        throw new PaymentApiException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Mã khuyến mãi "${normalizedCode}" đã tồn tại. / Promotion code already exists.`,
          { code: normalizedCode },
        );
      }
      throw error;
    }
  }

  async updatePromotion(idOrCode: string, rawBody: unknown): Promise<PromotionMutationResult> {
    const parsed = UpdatePromotionDtoSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu cập nhật mã khuyến mãi không hợp lệ. / Invalid update promotion payload.',
        { issues: parsed.error.issues },
      );
    }

    const existing = await this.loadPromotionRowByIdOrCode(idOrCode);
    if (!existing) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy chương trình khuyến mãi "${idOrCode}". / Promotion not found.`,
      );
    }

    const before = this.mapPromotionRow(existing);
    const input = parsed.data;

    const nextCode = input.code ? input.code.trim().toUpperCase() : existing.code;
    const nextName = (input.name ?? input.title)?.trim() || existing.name;
    const nextDescription =
      input.description !== undefined ? input.description : existing.description;
    const nextPromoType =
      input.discountType || input.type || input.promoType
        ? normalizeInputPromoType(input.discountType ?? input.type ?? input.promoType)
        : existing.promo_type;

    let nextDiscountValue = Number(existing.discount_value);
    if (input.discountValue !== undefined) {
      nextDiscountValue = Math.round(input.discountValue);
    } else if (input.discountPercent !== undefined && input.discountPercent !== null) {
      nextDiscountValue = Math.round(input.discountPercent);
    } else if (input.discountAmountVnd !== undefined && input.discountAmountVnd !== null) {
      nextDiscountValue = Math.round(input.discountAmountVnd);
    }

    const nextMaxDiscountVnd =
      input.maxDiscountVnd !== undefined
        ? (input.maxDiscountVnd ?? 0)
        : Number(existing.max_discount_vnd ?? 0);
    const nextMinOrderVnd =
      input.minOrderVnd !== undefined ? input.minOrderVnd : Number(existing.min_order_vnd ?? 0);
    const nextUsageLimit =
      input.usageLimit ?? input.maxUses ?? Number(existing.usage_limit ?? 1000);
    const nextPerUserLimit = input.perUserLimit ?? Number(existing.per_user_limit ?? 1);
    const nextTargetSizes =
      input.targetSizes !== undefined
        ? input.targetSizes
        : parseStringArray(existing.target_sizes_jsonb);
    const nextTargetProductIds =
      input.applicableSpuIds !== undefined
        ? input.applicableSpuIds
        : input.targetProductIds !== undefined
          ? input.targetProductIds
          : parseStringArray(existing.target_product_ids_jsonb);
    const nextTargetSkuCodes =
      input.applicableSkus !== undefined
        ? input.applicableSkus
        : input.targetSkuCodes !== undefined
          ? input.targetSkuCodes
          : parseStringArray(existing.target_sku_codes_jsonb);
    const nextBonusTryonCredits =
      input.bonusTryonCredits ?? Number(existing.bonus_tryon_credits ?? 0);
    const rawNewCustomerOnly = (rawBody as Record<string, unknown> | null)?.newCustomerOnly;
    const nextFirstOrderOnly =
      input.firstOrderOnly !== undefined
        ? Boolean(input.firstOrderOnly)
        : typeof rawNewCustomerOnly === 'boolean'
          ? rawNewCustomerOnly
          : Boolean(existing.first_order_only || existing.new_customer_only);
    const nextTargetCategorySlugs =
      input.targetCategorySlugs !== undefined
        ? input.targetCategorySlugs
        : parseStringArray(existing.target_category_slugs_jsonb);
    const nextRuleJsonb =
      input.ruleJsonb !== undefined
        ? parsePromotionRuleJsonb(input.ruleJsonb as Record<string, unknown> | null)
        : parsePromotionRuleJsonb(existing.rule_jsonb);
    const nextMinLoyaltyTier =
      input.minLoyaltyTier !== undefined
        ? normalizeLoyaltyTier(input.minLoyaltyTier)
        : normalizeLoyaltyTier(existing.min_loyalty_tier ?? null);
    const nextAutoApply =
      input.autoApply !== undefined ? Boolean(input.autoApply) : Boolean(existing.auto_apply);
    const nextStackingGroup: PromotionStackingGroup =
      input.stackingGroup !== undefined
        ? input.stackingGroup
        : this.resolveStackingGroup(existing);
    const nextBudgetCapVnd =
      input.budgetCapVnd !== undefined
        ? Math.max(0, Math.round(Number(input.budgetCapVnd ?? 0)))
        : Number(existing.budget_cap_vnd ?? 0);
    const nextMinMarginGuardPct =
      input.minMarginGuardPct !== undefined
        ? input.minMarginGuardPct
        : existing.min_margin_guard_pct !== null && existing.min_margin_guard_pct !== undefined
          ? Number(existing.min_margin_guard_pct)
          : null;
    const nextIsPrivate =
      input.isPrivate !== undefined ? Boolean(input.isPrivate) : Boolean(existing.is_private);
    const nextStartAt =
      input.startsAt !== undefined && input.startsAt !== null
        ? input.startsAt
        : toIso(existing.start_at);
    const nextEndAt =
      input.endsAt !== undefined && input.endsAt !== null
        ? input.endsAt
        : toIso(existing.end_at);

    let nextStatus: PromoStatus = existing.status;
    if (input.status !== undefined) {
      nextStatus = input.status;
    } else if (input.isActive !== undefined) {
      nextStatus = input.isActive ? PromoStatus.ACTIVE : PromoStatus.INACTIVE;
    }

    const rawObj =
      rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};
    const nextCampaignId =
      input.campaignId !== undefined
        ? input.campaignId
        : rawObj.campaignId !== undefined
          ? typeof rawObj.campaignId === 'string' && UUID_REGEX.test(rawObj.campaignId.trim())
            ? rawObj.campaignId.trim()
            : null
          : existing.campaign_id ?? null;
    const nextLinkedAffiliateId =
      input.linkedAffiliateId !== undefined
        ? input.linkedAffiliateId
        : existing.linked_affiliate_id ?? null;
    const nextAffiliateCode =
      input.affiliateCode !== undefined
        ? input.affiliateCode?.trim().toUpperCase() || null
        : existing.affiliate_code ?? null;

    // Layer-5 Safe HITL Margin Guard check on update
    let hitlMarginGuard: MarginGuardResult = { marginGuardPassed: true };
    if (nextMinMarginGuardPct !== null && nextMinMarginGuardPct > 0) {
      hitlMarginGuard = await this.runCampaignPromotionHitlGuard({
        campaignId: nextCampaignId,
        promoType: nextPromoType,
        discountValue: nextDiscountValue,
        maxDiscountVnd: nextMaxDiscountVnd,
        minMarginGuardPct: nextMinMarginGuardPct,
        rawObj,
        targetSkuCodes: nextTargetSkuCodes,
      });
      if (!hitlMarginGuard.marginGuardPassed) {
        if (rawObj.strictBlockOnMarginBreach === true) {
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
        nextStatus = PromoStatus.PENDING_HITL_APPROVAL;
      }
    }

    try {
      const updated = await this.db.query<PromotionRow>(
        `
        UPDATE promotions
        SET
          code = $2,
          name = $3,
          description = $4,
          promo_type = $5,
          discount_value = $6,
          max_discount_vnd = $7,
          min_order_vnd = $8,
          target_sizes_jsonb = $9::jsonb,
          target_product_ids_jsonb = $10::jsonb,
          target_sku_codes_jsonb = $11::jsonb,
          bonus_tryon_credits = $12,
          usage_limit = $13,
          per_user_limit = $14,
          status = $15,
          start_at = $16::timestamptz,
          end_at = $17::timestamptz,
          new_customer_only = $18,
          target_category_slugs_jsonb = $19::jsonb,
          rule_jsonb = $20::jsonb,
          min_loyalty_tier = $21,
          first_order_only = $22,
          auto_apply = $23,
          stacking_group = $24,
          budget_cap_vnd = $25::bigint,
          min_margin_guard_pct = $26::numeric,
          is_private = $27,
          campaign_id = $28::uuid,
          linked_affiliate_id = $29::uuid,
          affiliate_code = $30,
          updated_at = NOW()
        WHERE id = $1
        RETURNING *
        `,
        [
          existing.id,
          nextCode,
          nextName,
          nextDescription,
          nextPromoType,
          nextDiscountValue,
          nextMaxDiscountVnd,
          nextMinOrderVnd,
          JSON.stringify(nextTargetSizes),
          JSON.stringify(nextTargetProductIds),
          JSON.stringify(nextTargetSkuCodes),
          nextBonusTryonCredits,
          nextUsageLimit,
          nextPerUserLimit,
          nextStatus,
          nextStartAt,
          nextEndAt,
          nextFirstOrderOnly,
          JSON.stringify(nextTargetCategorySlugs),
          JSON.stringify(nextRuleJsonb),
          nextMinLoyaltyTier,
          nextFirstOrderOnly,
          nextAutoApply,
          nextStackingGroup,
          nextBudgetCapVnd,
          nextMinMarginGuardPct,
          nextIsPrivate,
          nextCampaignId,
          nextLinkedAffiliateId,
          nextAffiliateCode,
        ],
      );

      await this.redis.clearPromotionCaches(existing.code);
      if (nextCode !== existing.code) {
        await this.redis.clearPromotionCaches(nextCode);
      }
      const after = {
        ...this.mapPromotionRow(updated.rows[0]),
        marginGuardPassed: hitlMarginGuard.marginGuardPassed,
        marginGuard: hitlMarginGuard,
      };
      return {
        ...after,
        before,
        after,
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes('unique') || msg.includes('duplicate')) {
        throw new PaymentApiException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Mã khuyến mãi "${nextCode}" đã tồn tại. / Promotion code already exists.`,
          { code: nextCode },
        );
      }
      throw error;
    }
  }

  async archivePromotion(idOrCode: string): Promise<PromotionMutationResult> {
    const existing = await this.loadPromotionRowByIdOrCode(idOrCode);
    if (!existing) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy chương trình khuyến mãi "${idOrCode}". / Promotion not found.`,
      );
    }

    const before = this.mapPromotionRow(existing);
    const updated = await this.db.query<PromotionRow>(
      `
      UPDATE promotions
      SET status = $2, updated_at = NOW()
      WHERE id = $1
      RETURNING *
      `,
      [existing.id, PromoStatus.ARCHIVED],
    );

    await this.redis.clearPromotionCaches(existing.code);
    const after = this.mapPromotionRow(updated.rows[0]);
    return {
      ...after,
      deleted: true,
      archived: true,
      before,
      after,
    };
  }

  async approveDraftPromotion(
    idOrCode: string,
    rawBody: unknown,
    fallbackActor?:
      | string
      | {
          sub?: string;
          id?: string;
          actorId?: string;
          email?: string;
          role?: string | null;
          roles?: readonly string[] | null;
        }
      | null,
    actorRole?: string | readonly string[] | null,
  ): Promise<PromotionMutationResult> {
    const parsed = ApprovePromotionDraftDtoSchema.safeParse(rawBody ?? undefined);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu phê duyệt chiến dịch không hợp lệ. / Invalid approve-draft payload.',
        { issues: parsed.error.issues },
      );
    }

    const existing = await this.loadPromotionRowByIdOrCode(idOrCode);
    if (!existing) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy chiến dịch khuyến mãi "${idOrCode}". / Promotion draft not found.`,
      );
    }

    const bodyObj =
      rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};
    const knownRoleSet: ReadonlySet<string> = new Set(Object.values(Role));
    const explicitRoles: string[] = [];
    let hasExplicitRoleContext = false;

    const collectRoles = (input: unknown, requireKnownOnly = false): void => {
      if (Array.isArray(input)) {
        hasExplicitRoleContext = true;
        for (const item of input) {
          if (typeof item === 'string' && item.trim()) {
            explicitRoles.push(item.trim().toUpperCase());
          }
        }
        return;
      }
      if (typeof input === 'string' && input.trim()) {
        const tokens = input
          .split(',')
          .map((t) => t.trim().toUpperCase())
          .filter(Boolean);
        if (tokens.length === 0) return;
        if (requireKnownOnly && !tokens.every((t) => knownRoleSet.has(t))) {
          return;
        }
        hasExplicitRoleContext = true;
        explicitRoles.push(...tokens);
      }
    };

    collectRoles(actorRole);
    if (fallbackActor && typeof fallbackActor === 'object') {
      if (fallbackActor.roles !== undefined && fallbackActor.roles !== null) {
        collectRoles(fallbackActor.roles);
      }
      if (fallbackActor.role !== undefined && fallbackActor.role !== null) {
        collectRoles(fallbackActor.role);
      }
    } else if (typeof fallbackActor === 'string') {
      collectRoles(fallbackActor, true);
    }
    collectRoles(bodyObj.actorRoles);
    collectRoles(bodyObj.roles);
    collectRoles(bodyObj.actorRole);
    collectRoles(bodyObj.role);
    collectRoles(bodyObj.approvedByRole);

    if (
      (existing.status === PromoStatus.NHAP_AI ||
        existing.status === PromoStatus.PENDING_HITL_APPROVAL) &&
      hasExplicitRoleContext &&
      !explicitRoles.includes(Role.SUPER_ADMIN)
    ) {
      throw new PaymentApiException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Chỉ SUPER_ADMIN mới có quyền phê duyệt kích hoạt khuyến mãi nháp AI / HITL. / SUPER_ADMIN role required to approve NHAP_AI or PENDING_HITL_APPROVAL promotion.',
        {
          requiredRole: Role.SUPER_ADMIN,
          actorRoles: explicitRoles,
          status: existing.status,
        },
      );
    }

    const before = this.mapPromotionRow(existing);
    if (existing.status === PromoStatus.ACTIVE) {
      await this.redis.clearPromotionCaches(existing.code);
      return {
        ...before,
        before,
        after: before,
        activated: true,
        alreadyActive: true,
      };
    }

    if (
      existing.status !== PromoStatus.NHAP_AI &&
      existing.status !== PromoStatus.PENDING_HITL_APPROVAL &&
      existing.status !== PromoStatus.INACTIVE &&
      existing.status !== PromoStatus.PAUSED
    ) {
      throw new PaymentApiException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Không thể phê duyệt kích hoạt chiến dịch đang ở trạng thái ${existing.status}. / Cannot approve promotion in status ${existing.status}.`,
        { currentStatus: existing.status },
      );
    }

    const resolvedFallbackActorId =
      typeof fallbackActor === 'string'
        ? fallbackActor.trim()
        : (fallbackActor?.email?.trim() ||
            fallbackActor?.sub?.trim() ||
            fallbackActor?.actorId?.trim() ||
            fallbackActor?.id?.trim() ||
            '');
    const approver =
      parsed.data?.approvedBy?.trim() || resolvedFallbackActorId || 'admin-hitl';

    // Ensure the approved draft has a valid active time window so Storefront sees it immediately
    const nowMs = Date.now();
    const existingStartMs = new Date(existing.start_at).getTime();
    const existingEndMs = new Date(existing.end_at).getTime();
    const nextStartAt =
      !Number.isFinite(existingStartMs) || existingStartMs > nowMs
        ? new Date(nowMs - 60_000).toISOString()
        : toIso(existing.start_at);
    const nextEndAt =
      !Number.isFinite(existingEndMs) || existingEndMs <= nowMs
        ? new Date(nowMs + 30 * 24 * 60 * 60 * 1000).toISOString()
        : toIso(existing.end_at);

    const updated = await this.db.query<PromotionRow>(
      `
      UPDATE promotions
      SET
        status = $2,
        approved_by = $3,
        approved_at = NOW(),
        start_at = $4::timestamptz,
        end_at = $5::timestamptz,
        updated_at = NOW()
      WHERE id = $1
      RETURNING *
      `,
      [existing.id, PromoStatus.ACTIVE, approver, nextStartAt, nextEndAt],
    );

    await this.redis.clearPromotionCaches(existing.code);
    const after = this.mapPromotionRow(updated.rows[0]);
    return {
      ...after,
      before,
      after,
      activated: true,
      alreadyActive: false,
    };
  }

  /**
   * Computes worst-case gross margin for a promotion (including stacking with active Flash Sale
   * items under the same `campaignId`), fetching Moving WAC from inventory-warehouse when needed.
   * Strictly returns ONLY `{ marginGuardPassed, code?, message? }` — ZERO WAC/COGS leakage!
   */
  private async runCampaignPromotionHitlGuard(params: {
    campaignId: string | null;
    promoType: PromoType;
    discountValue: number;
    maxDiscountVnd: number;
    minMarginGuardPct: number;
    rawObj: Record<string, unknown>;
    targetSkuCodes: string[];
  }): Promise<MarginGuardResult> {
    const computePromoDiscount = (basePrice: number): number => {
      let disc = 0;
      if (
        params.promoType === PromoType.PERCENT ||
        params.promoType === PromoType.CLEARANCE_ODD_SIZE ||
        params.promoType === PromoType.OUTFIT_COMBO
      ) {
        disc = Math.round((basePrice * params.discountValue) / 100);
      } else if (
        params.promoType === PromoType.FIXED ||
        params.promoType === PromoType.FLASH_SALE
      ) {
        disc = params.discountValue;
      }
      if (params.maxDiscountVnd > 0) {
        disc = Math.min(disc, params.maxDiscountVnd);
      }
      return Math.min(basePrice, Math.max(0, disc));
    };

    // 1. Direct sample price/cost check (optionally fetching Moving WAC for sampleSkuId or targetSkuCodes)
    const samplePrice = Number(params.rawObj.sampleUnitPriceVnd ?? 0);
    let sampleCost = Number(params.rawObj.sampleUnitCostVnd ?? 0);
    const sampleSkuId =
      typeof params.rawObj.sampleSkuId === 'string' && params.rawObj.sampleSkuId.trim().length > 0
        ? params.rawObj.sampleSkuId.trim()
        : '';

    const candidateSkuKeys = Array.from(
      new Set(
        [sampleSkuId, ...(params.targetSkuCodes ?? [])]
          .map((s) => (typeof s === 'string' ? s.trim() : ''))
          .filter(Boolean),
      ),
    );

    if (samplePrice > 0 && sampleCost <= 0 && candidateSkuKeys.length > 0) {
      const fetched = await fetchInternalSkuCostsMap({
        inventoryServiceUrl: this.config?.upstreams?.inventoryServiceUrl,
        internalServiceSecret: this.config?.internalServiceSecret,
        skuIds: candidateSkuKeys,
      });
      for (const key of candidateSkuKeys) {
        const resolvedWac = fetched.get(key) ?? fetched.get(key.toUpperCase()) ?? 0;
        if (resolvedWac > sampleCost) {
          sampleCost = resolvedWac;
        }
      }
    }

    // Check worst-case Flash Sale discount in same campaign (if stacked)
    let flashDiscountOnSample = 0;
    if (params.campaignId) {
      const fsItemsRes = await this.db.query<{
        sku_id: string;
        regular_price_vnd: string | number | bigint;
        flash_price_vnd: string | number | bigint;
      }>(
        `
        SELECT fsi.sku_id, fsi.regular_price_vnd, fsi.flash_price_vnd
        FROM flash_sale_items fsi
        JOIN flash_sale_events fse ON fse.id = fsi.flash_sale_id
        WHERE fse.campaign_id = $1::uuid
          AND fse.status IN ('SCHEDULED', 'ACTIVE', 'PENDING_HITL_APPROVAL')
          AND fse.ends_at > NOW()
        LIMIT 50
        `,
        [params.campaignId],
      );

      if (fsItemsRes.rows.length > 0) {
        const skuIds = fsItemsRes.rows.map((r) => r.sku_id);
        const wacMap = await fetchInternalSkuCostsMap({
          inventoryServiceUrl: this.config?.upstreams?.inventoryServiceUrl,
          internalServiceSecret: this.config?.internalServiceSecret,
          skuIds,
        });

        for (const fsItem of fsItemsRes.rows) {
          const regular = Number(fsItem.regular_price_vnd ?? 0);
          const flashPrice = Number(fsItem.flash_price_vnd ?? 0);
          const itemFlashDisc = Math.max(0, regular - flashPrice);
          if (itemFlashDisc > flashDiscountOnSample) {
            flashDiscountOnSample = itemFlashDisc;
          }
          const wac = wacMap.get(fsItem.sku_id) ?? (sampleSkuId === fsItem.sku_id ? sampleCost : 0);
          if (flashPrice > 0 && wac > 0) {
            const voucherDisc = computePromoDiscount(flashPrice);
            const guard = evaluateHitlMarginGuard({
              minMarginGuardPct: params.minMarginGuardPct,
              items: [{ skuId: fsItem.sku_id, qty: 1, unitPriceVnd: flashPrice, unitCostVnd: wac }],
              totalItemDiscountVnd: voucherDisc,
            });
            if (!guard.marginGuardPassed) {
              return {
                marginGuardPassed: false,
                code: 'MARGIN_GUARD_HITL_REQUIRED',
                message: MARGIN_GUARD_HITL_REQUIRED_MESSAGE,
              };
            }
          }
        }
      }
    }

    if (samplePrice > 0 && sampleCost > 0) {
      const effectiveBasePrice = Math.max(0, samplePrice - flashDiscountOnSample);
      const promoDisc = computePromoDiscount(effectiveBasePrice);
      const guard = evaluateHitlMarginGuard({
        minMarginGuardPct: params.minMarginGuardPct,
        items: [{ qty: 1, unitPriceVnd: samplePrice, unitCostVnd: sampleCost }],
        totalItemDiscountVnd: flashDiscountOnSample + promoDisc,
      });
      if (!guard.marginGuardPassed) {
        return {
          marginGuardPassed: false,
          code: 'MARGIN_GUARD_HITL_REQUIRED',
          message: MARGIN_GUARD_HITL_REQUIRED_MESSAGE,
        };
      }
    }

    return { marginGuardPassed: true };
  }

  /**
   * SUPER_ADMIN-only HITL approval for low-margin promotions (`PENDING_HITL_APPROVAL` -> `ACTIVE`).
   * Stores `approval_audit_log_id`, `approved_by`, `approved_at`.
   */
  async approveHitlPromotion(
    idOrCode: string,
    rawBody: unknown,
    actor?: string | null,
    actorRole?: string | null,
  ): Promise<
    PromotionMutationResult & {
      approved: true;
      approvalAuditLogId: string;
    }
  > {
    const bodyObj =
      rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};
    const effectiveRole = (
      actorRole ||
      (typeof bodyObj.actorRole === 'string' ? bodyObj.actorRole : '')
    )
      .trim()
      .toUpperCase();

    if (effectiveRole !== 'SUPER_ADMIN') {
      throw new PaymentApiException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Chỉ SUPER_ADMIN mới có quyền phê duyệt HITL cho khuyến mãi biên lãi thấp. / SUPER_ADMIN role required for HITL approval.',
        { requiredRole: 'SUPER_ADMIN' },
      );
    }

    const existing = await this.loadPromotionRowByIdOrCode(idOrCode);
    if (!existing) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy chương trình khuyến mãi "${idOrCode}".`,
      );
    }

    if (
      existing.status !== PromoStatus.PENDING_HITL_APPROVAL &&
      existing.status !== PromoStatus.NHAP_AI &&
      existing.status !== PromoStatus.INACTIVE &&
      existing.status !== PromoStatus.PAUSED
    ) {
      throw new PaymentApiException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Không thể duyệt HITL cho khuyến mãi đang ở trạng thái ${existing.status}.`,
        { currentStatus: existing.status },
      );
    }

    const before = this.mapPromotionRow(existing);
    const approver =
      (typeof bodyObj.approvedBy === 'string' && bodyObj.approvedBy.trim()) ||
      actor?.trim() ||
      'super-admin-hitl';
    const approvalAuditLogId =
      (typeof bodyObj.approvalAuditLogId === 'string' && bodyObj.approvalAuditLogId.trim()) ||
      (typeof bodyObj.auditLogId === 'string' && bodyObj.auditLogId.trim()) ||
      `hitl-audit-${randomUUID()}`;

    const updated = await this.db.query<PromotionRow>(
      `
      UPDATE promotions
      SET
        status = 'ACTIVE',
        approved_by = $2,
        approved_at = NOW(),
        approval_audit_log_id = $3,
        updated_at = NOW()
      WHERE id = $1::uuid
      RETURNING *
      `,
      [existing.id, approver, approvalAuditLogId],
    );

    await this.redis.clearPromotionCaches(existing.code);
    const after = this.mapPromotionRow(updated.rows[0]!);
    return {
      ...after,
      before,
      after,
      activated: true,
      approved: true,
      approvalAuditLogId,
    };
  }

  /**
   * Resolves KOL/Affiliate attribution from a voucher code (direct `promotions.code` or
   * single-use `voucher_code_pools.code`) so `order-rma` can credit KOLs even without `?ref=` cookie.
   */
  async resolveAffiliateByVoucherCode(rawCode: string): Promise<ResolveAffiliateByVoucherResult> {
    const normalized = rawCode.trim().toUpperCase();
    if (!normalized) {
      return {
        found: false,
        voucherCode: '',
        promotionId: null,
        promotionCode: null,
        campaignId: null,
        linkedAffiliateId: null,
        affiliateCode: null,
        affiliateUserId: null,
        affiliateEmail: null,
        affiliateStatus: null,
      };
    }

    const res = await this.db.query<{
      promotion_id: string;
      promotion_code: string;
      campaign_id: string | null;
      linked_affiliate_id: string | null;
      promo_affiliate_code: string | null;
      aff_id: string | null;
      aff_code: string | null;
      aff_user_id: string | null;
      aff_email: string | null;
      aff_status: string | null;
    }>(
      `
      SELECT
        p.id AS promotion_id,
        p.code AS promotion_code,
        p.campaign_id,
        p.linked_affiliate_id,
        p.affiliate_code AS promo_affiliate_code,
        a.id AS aff_id,
        a.code AS aff_code,
        a.user_id AS aff_user_id,
        a.email AS aff_email,
        a.status AS aff_status
      FROM promotions p
      LEFT JOIN voucher_code_pools vcp ON vcp.promotion_id = p.id AND UPPER(vcp.code) = $1
      LEFT JOIN kol_affiliates a
        ON a.id = p.linked_affiliate_id
        OR (p.linked_affiliate_id IS NULL AND p.affiliate_code IS NOT NULL AND UPPER(a.code) = UPPER(p.affiliate_code))
      WHERE UPPER(p.code) = $1 OR UPPER(vcp.code) = $1
      LIMIT 1
      `,
      [normalized],
    );

    const row = res.rows[0];
    if (!row || (!row.aff_id && !row.promo_affiliate_code)) {
      return {
        found: false,
        voucherCode: normalized,
        promotionId: row?.promotion_id ?? null,
        promotionCode: row?.promotion_code ?? null,
        campaignId: row?.campaign_id ?? null,
        linkedAffiliateId: null,
        affiliateCode: null,
        affiliateUserId: null,
        affiliateEmail: null,
        affiliateStatus: null,
      };
    }

    return {
      found: true,
      voucherCode: normalized,
      promotionId: row.promotion_id,
      promotionCode: row.promotion_code,
      campaignId: row.campaign_id ?? null,
      linkedAffiliateId: row.aff_id ?? row.linked_affiliate_id ?? null,
      affiliateCode: row.aff_code ?? row.promo_affiliate_code ?? null,
      affiliateUserId: row.aff_user_id ?? null,
      affiliateEmail: row.aff_email ?? null,
      affiliateStatus: row.aff_status ?? null,
    };
  }

  private async countUserRedemptions(
    queryable: { query: <R>(sql: string, params?: unknown[]) => Promise<{ rows: R[] }> },
    promotionId: string,
    userId: string,
    excludeOrderId?: string,
  ): Promise<number> {
    const activeStatusClause = `(status = 'REDEEMED' OR (status = 'LOCKED' AND (expires_at IS NULL OR expires_at > NOW())))`;
    if (excludeOrderId) {
      const res = await queryable.query<{ cnt: string | number }>(
        `
        SELECT COUNT(*)::int AS cnt
        FROM voucher_redemptions
        WHERE promotion_id = $1
          AND user_id = $2
          AND ${activeStatusClause}
          AND order_id <> $3
        `,
        [promotionId, userId, excludeOrderId],
      );
      return Number(res.rows[0]?.cnt ?? 0);
    }
    const res = await queryable.query<{ cnt: string | number }>(
      `
      SELECT COUNT(*)::int AS cnt
      FROM voucher_redemptions
      WHERE promotion_id = $1
        AND user_id = $2
        AND ${activeStatusClause}
      `,
      [promotionId, userId],
    );
    return Number(res.rows[0]?.cnt ?? 0);
  }

  async reapExpiredLockedRedemptions(nowIso?: string): Promise<number> {
    const effectiveNowIso = nowIso ?? new Date().toISOString();
    const releasedCodes: string[] = [];
    const reapedCount = await this.db.transaction(async (tx) => {
      const expired = await tx.query<{
        id: string;
        promotion_id: string;
        discount_vnd: string | number | null;
        pool_code: string | null;
      }>(
        `SELECT id, promotion_id, discount_vnd, pool_code
         FROM voucher_redemptions
         WHERE status = 'LOCKED' AND expires_at < $1::timestamptz
         ORDER BY promotion_id ASC, id ASC
         FOR UPDATE SKIP LOCKED`,
        [effectiveNowIso],
      );
      if (expired.rows.length === 0) return 0;

      for (const row of expired.rows) {
        const rel = await tx.query<{ id: string }>(
          `UPDATE voucher_redemptions SET status = 'RELEASED' WHERE id = $1::uuid AND status = 'LOCKED' RETURNING id`,
          [row.id],
        );
        if (rel.rows.length === 0) continue;
        const refundBudget = Math.max(0, Number(row.discount_vnd ?? 0));
        const promoUpd = await tx.query<{ code: string }>(
          `UPDATE promotions
           SET used_count = GREATEST(0, used_count - 1),
               budget_spent_vnd = GREATEST(0, budget_spent_vnd - $2::bigint),
               updated_at = NOW()
           WHERE id = $1::uuid
           RETURNING code`,
          [row.promotion_id, refundBudget],
        );
        if (promoUpd.rows[0]?.code) {
          releasedCodes.push(promoUpd.rows[0].code);
        }
        if (row.pool_code) {
          await tx.query(
            `UPDATE voucher_code_pools
             SET status = 'AVAILABLE', redeemed_order_id = NULL, redeemed_by_user_id = NULL, redeemed_at = NULL
             WHERE UPPER(code) = UPPER($1) AND status = 'LOCKED'`,
            [row.pool_code],
          );
        }
      }
      return releasedCodes.length;
    });

    if (this.redis && releasedCodes.length > 0) {
      for (const code of releasedCodes) {
        await this.redis.releaseFlashCounter(code);
      }
    }
    return reapedCount;
  }

  private async verifyNewCustomerEligibility(
    promo: PromotionRow,
    userId: string | null | undefined,
    isNewCustomerFlag: boolean | undefined,
  ): Promise<{ eligible: boolean; reason: string | null }> {
    const rule = parsePromotionRuleJsonb(promo.rule_jsonb);
    if (!promo.new_customer_only && !promo.first_order_only && !rule.firstOrderOnly) {
      return { eligible: true, reason: null };
    }
    if (isNewCustomerFlag === false) {
      return {
        eligible: false,
        reason: `Mã khuyến mãi "${promo.code}" chỉ dành cho khách hàng mới (0 đơn hàng đã thanh toán/hoàn thành). / Promotion "${promo.code}" is restricted to new customers only.`,
      };
    }
    if (isNewCustomerFlag === true) {
      return { eligible: true, reason: null };
    }
    const trimmedUserId = userId?.trim() ?? '';
    if (!trimmedUserId) {
      return {
        eligible: false,
        reason: `Mã khuyến mãi "${promo.code}" chỉ dành cho khách hàng mới — vui lòng đăng nhập để xác thực. / Sign in required for new-customer promotion.`,
      };
    }

    // Authoritative check against order-rma internal endpoint when configured
    const orderRmaUrl = this.config?.upstreams?.orderRmaServiceUrl?.trim();
    if (orderRmaUrl) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 2_500);
        try {
          const resp = await fetch(
            `${orderRmaUrl.replace(/\/+$/, '')}/internal/orders/customer-order-count?userId=${encodeURIComponent(trimmedUserId)}`,
            {
              method: 'GET',
              headers: {
                Accept: 'application/json',
                'x-internal-secret': this.config?.internalServiceSecret ?? '',
              },
              signal: controller.signal,
            },
          );
          if (resp.ok) {
            const body = (await resp.json().catch(() => null)) as {
              paidOrCompletedCount?: number;
              isNewCustomer?: boolean;
              data?: { paidOrCompletedCount?: number; isNewCustomer?: boolean };
            } | null;
            const payload = body?.data ?? body;
            const count = Number(payload?.paidOrCompletedCount ?? 0);
            if (payload?.isNewCustomer === false || count > 0) {
              return {
                eligible: false,
                reason: `Mã khuyến mãi "${promo.code}" chỉ dành cho khách hàng mới (bạn đã có ${count} đơn hàng trước đó). / Promotion "${promo.code}" is for new customers only.`,
              };
            }
            return { eligible: true, reason: null };
          }
        } finally {
          clearTimeout(timer);
        }
      } catch {
        // Fall through to local redemption history check if order-rma is unreachable
      }
    }

    // Local fallback: check prior redeemed vouchers for this user
    const priorRes = await this.db.query<{ cnt: string | number }>(
      `
      SELECT COUNT(*)::int AS cnt
      FROM voucher_redemptions
      WHERE user_id = $1 AND status = 'REDEEMED'
      `,
      [trimmedUserId],
    );
    if (Number(priorRes.rows[0]?.cnt ?? 0) > 0) {
      return {
        eligible: false,
        reason: `Mã khuyến mãi "${promo.code}" chỉ dành cho khách hàng mới. / Promotion "${promo.code}" is restricted to new customers only.`,
      };
    }
    return { eligible: true, reason: null };
  }

  private evaluateItemTargets(
    promo: PromotionRow,
    lineItems: EvaluateLineItemInput[],
  ): {
    eligible: boolean;
    reason: string | null;
    eligibleIndices: number[];
    eligibleSubtotalVnd: number;
    hasTargetFilter: boolean;
  } {
    const rule = parsePromotionRuleJsonb(promo.rule_jsonb);
    const targetProductIds = parseStringArray(promo.target_product_ids_jsonb)
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s.length > 0);
    const targetSkuCodes = parseStringArray(promo.target_sku_codes_jsonb)
      .map((s) => s.trim().toUpperCase())
      .filter((s) => s.length > 0);
    const targetSizes = parseStringArray(promo.target_sizes_jsonb)
      .map((s) => s.trim().toUpperCase())
      .filter((s) => s.length > 0);
    const targetCategorySlugs = Array.from(
      new Set([
        ...parseStringArray(promo.target_category_slugs_jsonb),
        ...(Array.isArray(rule.targetCategorySlugs) ? rule.targetCategorySlugs : []),
      ]),
    )
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s.length > 0);

    const hasTargetFilter =
      targetProductIds.length > 0 ||
      targetSkuCodes.length > 0 ||
      targetSizes.length > 0 ||
      targetCategorySlugs.length > 0;

    if (!hasTargetFilter) {
      return {
        eligible: true,
        reason: null,
        eligibleIndices: lineItems.map((_item, idx) => idx),
        eligibleSubtotalVnd: lineItems.reduce(
          (sum, item) => sum + item.unitPriceVnd * item.qty,
          0,
        ),
        hasTargetFilter: false,
      };
    }

    const eligibleIndices: number[] = [];
    let eligibleSubtotalVnd = 0;

    for (let idx = 0; idx < lineItems.length; idx += 1) {
      const item = lineItems[idx];

      if (targetProductIds.length > 0) {
        const pid = item.productId?.trim().toLowerCase() ?? '';
        if (!pid || !targetProductIds.includes(pid)) {
          continue;
        }
      }

      if (targetSkuCodes.length > 0) {
        const candidates = [
          item.skuCode?.trim().toUpperCase() ?? '',
          item.skuId.trim().toUpperCase(),
        ].filter((c) => c.length > 0);
        if (!candidates.some((c) => targetSkuCodes.includes(c))) {
          continue;
        }
      }

      if (targetSizes.length > 0) {
        const sz = item.sizeCode?.trim().toUpperCase() ?? '';
        if (!sz || !targetSizes.includes(sz)) {
          continue;
        }
      }

      if (targetCategorySlugs.length > 0) {
        const itemCats = [
          item.categorySlug?.trim().toLowerCase() ?? '',
          ...(item.categorySlugs ?? []).map((c) => c.trim().toLowerCase()),
        ].filter((c) => c.length > 0);
        if (!itemCats.some((c) => targetCategorySlugs.includes(c))) {
          continue;
        }
      }

      eligibleIndices.push(idx);
      eligibleSubtotalVnd += item.unitPriceVnd * item.qty;
    }

    if (eligibleIndices.length === 0 || eligibleSubtotalVnd <= 0) {
      const reasons: string[] = [];
      if (targetProductIds.length > 0) {
        reasons.push(`sản phẩm áp dụng (${targetProductIds.join(', ')})`);
      }
      if (targetSkuCodes.length > 0) {
        reasons.push(`SKU áp dụng (${targetSkuCodes.join(', ')})`);
      }
      if (targetSizes.length > 0) {
        reasons.push(`kích cỡ áp dụng (${targetSizes.join(', ')})`);
      }
      if (targetCategorySlugs.length > 0) {
        reasons.push(`danh mục áp dụng (${targetCategorySlugs.join(', ')})`);
      }
      return {
        eligible: false,
        reason: `Mã "${promo.code}" không áp dụng cho sản phẩm trong giỏ hàng — yêu cầu ${reasons.join(' & ')}. / Promotion targets not matched.`,
        eligibleIndices: [],
        eligibleSubtotalVnd: 0,
        hasTargetFilter: true,
      };
    }

    return {
      eligible: true,
      reason: null,
      eligibleIndices,
      eligibleSubtotalVnd,
      hasTargetFilter: true,
    };
  }

  private async resolvePromotionAndPoolByCode(
    rawCode: string,
    promotionIdHint?: string,
  ): Promise<{ promo: PromotionRow | null; poolRow: VoucherCodePoolRow | null }> {
    const normalized = rawCode.trim().toUpperCase();
    if (promotionIdHint && UUID_REGEX.test(promotionIdHint)) {
      const byId = await this.db.query<PromotionRow>(
        'SELECT * FROM promotions WHERE id = $1::uuid LIMIT 1',
        [promotionIdHint],
      );
      if (byId.rows[0]) {
        // Check if rawCode is a pool code under this promotion
        const poolCheck = normalized
          ? await this.db.query<VoucherCodePoolRow>(
              'SELECT * FROM voucher_code_pools WHERE UPPER(code) = $1 LIMIT 1',
              [normalized],
            )
          : { rows: [] as VoucherCodePoolRow[] };
        return { promo: byId.rows[0], poolRow: poolCheck.rows[0] ?? null };
      }
    }

    if (!normalized) {
      return { promo: null, poolRow: null };
    }

    const promoRes = await this.db.query<PromotionRow>(
      'SELECT * FROM promotions WHERE UPPER(code) = $1 LIMIT 1',
      [normalized],
    );
    if (promoRes.rows[0]) {
      if (promoRes.rows[0].is_private) {
        const poolCheck = await this.db.query<VoucherCodePoolRow>(
          'SELECT * FROM voucher_code_pools WHERE UPPER(code) = $1 LIMIT 1',
          [normalized],
        );
        return { promo: promoRes.rows[0], poolRow: poolCheck.rows[0] ?? null };
      }
      return { promo: promoRes.rows[0], poolRow: null };
    }

    // Fallback: look up single-use voucher_code_pools
    const poolRes = await this.db.query<VoucherCodePoolRow>(
      'SELECT * FROM voucher_code_pools WHERE UPPER(code) = $1 LIMIT 1',
      [normalized],
    );
    const poolRow = poolRes.rows[0];
    if (!poolRow) {
      return { promo: null, poolRow: null };
    }

    const parentRes = await this.db.query<PromotionRow>(
      'SELECT * FROM promotions WHERE id = $1::uuid LIMIT 1',
      [poolRow.promotion_id],
    );
    return { promo: parentRes.rows[0] ?? null, poolRow };
  }

  private async evaluateSingleCandidatePromotion(params: {
    rawCode: string;
    promo: PromotionRow;
    poolRow: VoucherCodePoolRow | null;
    lineItems: EvaluateLineItemInput[];
    subtotalVnd: number;
    comboDiscountPct: number;
    comboAllocByIdx: number[];
    netAfterComboVnd: number;
    baseShippingFeeVnd: number;
    distinctSlots: number;
    userId: string;
    isFirstOrderFlag: boolean | undefined;
    loyaltyTier: LoyaltyTier | null;
  }): Promise<{
    valid: boolean;
    reason: string | null;
    stackingGroup: PromotionStackingGroup;
    voucherDiscountVnd: number;
    shippingDiscountVnd: number;
    eligibleIndices: number[];
    explicitPerLineVoucherDiscount: Map<number, number> | null;
  }> {
    const { promo, poolRow, lineItems, subtotalVnd, comboDiscountPct, netAfterComboVnd } = params;
    const stackingGroup = this.resolveStackingGroup(promo);
    const nowMs = Date.now();

    if (poolRow) {
      if (poolRow.status !== VoucherCodePoolStatus.AVAILABLE) {
        return {
          valid: false,
          reason: `Mã dùng một lần "${poolRow.code}" đã được sử dụng hoặc không còn hiệu lực (${poolRow.status}). / Single-use voucher code unavailable.`,
          stackingGroup,
          voucherDiscountVnd: 0,
          shippingDiscountVnd: 0,
          eligibleIndices: [],
          explicitPerLineVoucherDiscount: null,
        };
      }
      if (poolRow.expires_at && nowMs > new Date(poolRow.expires_at).getTime()) {
        return {
          valid: false,
          reason: `Mã ưu đãi "${poolRow.code}" trong Ví ưu đãi đã hết hạn. / Offer Wallet voucher expired.`,
          stackingGroup,
          voucherDiscountVnd: 0,
          shippingDiscountVnd: 0,
          eligibleIndices: [],
          explicitPerLineVoucherDiscount: null,
        };
      }
      if (
        poolRow.assigned_user_id &&
        (!params.userId || poolRow.assigned_user_id.trim() !== params.userId.trim())
      ) {
        return {
          valid: false,
          reason: `Mã ưu đãi "${poolRow.code}" được cấp riêng cho tài khoản khác. / Voucher code assigned to another customer.`,
          stackingGroup,
          voucherDiscountVnd: 0,
          shippingDiscountVnd: 0,
          eligibleIndices: [],
          explicitPerLineVoucherDiscount: null,
        };
      }
    }

    if (promo.status !== PromoStatus.ACTIVE) {
      return {
        valid: false,
        reason: `Mã khuyến mãi "${promo.code}" chưa được kích hoạt (${promo.status}). / Promotion is not active.`,
        stackingGroup,
        voucherDiscountVnd: 0,
        shippingDiscountVnd: 0,
        eligibleIndices: [],
        explicitPerLineVoucherDiscount: null,
      };
    }

    if (nowMs < new Date(promo.start_at).getTime() || nowMs > new Date(promo.end_at).getTime()) {
      return {
        valid: false,
        reason: `Mã khuyến mãi "${promo.code}" đã hết hạn hoặc chưa đến thời gian áp dụng. / Promotion expired.`,
        stackingGroup,
        voucherDiscountVnd: 0,
        shippingDiscountVnd: 0,
        eligibleIndices: [],
        explicitPerLineVoucherDiscount: null,
      };
    }

    if (Number(promo.usage_limit) > 0 && Number(promo.used_count) >= Number(promo.usage_limit)) {
      return {
        valid: false,
        reason: `Mã khuyến mãi "${promo.code}" đã hết lượt sử dụng. / Promotion usage limit exhausted.`,
        stackingGroup,
        voucherDiscountVnd: 0,
        shippingDiscountVnd: 0,
        eligibleIndices: [],
        explicitPerLineVoucherDiscount: null,
      };
    }

    if (subtotalVnd < Number(promo.min_order_vnd)) {
      return {
        valid: false,
        reason: `Đơn hàng cần tối thiểu ${Number(promo.min_order_vnd).toLocaleString('vi-VN')}₫ để áp dụng mã "${promo.code}". / Minimum order threshold not met.`,
        stackingGroup,
        voucherDiscountVnd: 0,
        shippingDiscountVnd: 0,
        eligibleIndices: [],
        explicitPerLineVoucherDiscount: null,
      };
    }

    // Per-user limit guard
    const perUserLimit = Number(promo.per_user_limit ?? 0);
    if (perUserLimit > 0 && params.userId.length > 0) {
      const userUsedCount = await this.countUserRedemptions(this.db, promo.id, params.userId);
      if (userUsedCount >= perUserLimit) {
        return {
          valid: false,
          reason: `Bạn đã sử dụng mã "${promo.code}" đạt giới hạn (${userUsedCount}/${perUserLimit} lượt/tài khoản). / Per-user promotion limit reached.`,
          stackingGroup,
          voucherDiscountVnd: 0,
          shippingDiscountVnd: 0,
          eligibleIndices: [],
          explicitPerLineVoucherDiscount: null,
        };
      }
    }

    // First-order / new-customer guard
    const rule = parsePromotionRuleJsonb(promo.rule_jsonb);
    if (promo.first_order_only || promo.new_customer_only || rule.firstOrderOnly) {
      const newCust = await this.verifyNewCustomerEligibility(
        promo,
        params.userId || null,
        params.isFirstOrderFlag,
      );
      if (!newCust.eligible) {
        return {
          valid: false,
          reason: newCust.reason,
          stackingGroup,
          voucherDiscountVnd: 0,
          shippingDiscountVnd: 0,
          eligibleIndices: [],
          explicitPerLineVoucherDiscount: null,
        };
      }
    }

    // Min loyalty tier guard
    const requiredTier = normalizeLoyaltyTier(promo.min_loyalty_tier ?? rule.minLoyaltyTier ?? null);
    if (requiredTier && !meetsMinLoyaltyTier(requiredTier, params.loyaltyTier)) {
      return {
        valid: false,
        reason: `Mã khuyến mãi "${promo.code}" yêu cầu hạng thành viên từ ${requiredTier} trở lên. / Minimum loyalty tier ${requiredTier} required.`,
        stackingGroup,
        voucherDiscountVnd: 0,
        shippingDiscountVnd: 0,
        eligibleIndices: [],
        explicitPerLineVoucherDiscount: null,
      };
    }

    // Target product / SKU / size / category guard
    const targetEval = this.evaluateItemTargets(promo, lineItems);
    if (!targetEval.eligible) {
      return {
        valid: false,
        reason: targetEval.reason,
        stackingGroup,
        voucherDiscountVnd: 0,
        shippingDiscountVnd: 0,
        eligibleIndices: [],
        explicitPerLineVoucherDiscount: null,
      };
    }

    let eligibleBaseVnd = netAfterComboVnd;
    if (targetEval.hasTargetFilter) {
      const postComboEligibleVnd = Math.round(
        (targetEval.eligibleSubtotalVnd * (100 - comboDiscountPct)) / 100,
      );
      eligibleBaseVnd = Math.min(netAfterComboVnd, postComboEligibleVnd);
    }

    const discountVal = Number(promo.discount_value ?? 0);
    const maxCap = Number(promo.max_discount_vnd ?? 0);
    let voucherDiscountVnd = 0;
    let shippingDiscountVnd = 0;
    let explicitPerLineVoucherDiscount: Map<number, number> | null = null;

    if (promo.promo_type === PromoType.FREESHIP || stackingGroup === PromotionStackingGroup.SHIPPING) {
      shippingDiscountVnd =
        maxCap > 0 ? Math.min(params.baseShippingFeeVnd, maxCap) : params.baseShippingFeeVnd;
      voucherDiscountVnd = 0;
    } else if (rule.bxgy) {
      const bxgyPct = rule.bxgy.getDiscountPct ?? 100;
      const bxgyLines = targetEval.eligibleIndices.map((idx) => {
        const item = lineItems[idx]!;
        const lineGross = item.unitPriceVnd * item.qty;
        const lineNetAfterCombo = Math.max(0, lineGross - (params.comboAllocByIdx[idx] ?? 0));
        return {
          index: idx,
          qty: item.qty,
          netUnitPriceVnd: Math.round(lineNetAfterCombo / Math.max(1, item.qty)),
        };
      });
      const bxgyRes = computeBxgyDiscount({
        buyQty: rule.bxgy.buyQty,
        getQty: rule.bxgy.getQty,
        discountPct: bxgyPct,
        eligibleLines: bxgyLines,
        maxDiscountVnd: maxCap,
      });
      if (!bxgyRes.eligible) {
        return {
          valid: false,
          reason: `Mã "${promo.code}" yêu cầu tối thiểu ${rule.bxgy.buyQty + rule.bxgy.getQty} sản phẩm hợp lệ (Mua ${rule.bxgy.buyQty} tặng ${rule.bxgy.getQty}). / BXGY quantity requirement not met.`,
          stackingGroup,
          voucherDiscountVnd: 0,
          shippingDiscountVnd: 0,
          eligibleIndices: [],
          explicitPerLineVoucherDiscount: null,
        };
      }
      voucherDiscountVnd = Math.min(eligibleBaseVnd, bxgyRes.totalDiscountVnd);
      explicitPerLineVoucherDiscount = bxgyRes.perLineDiscountMap;
    } else if (Array.isArray(rule.spendTiers) && rule.spendTiers.length > 0) {
      const tierRes = computeSpendTierDiscount({
        tiers: rule.spendTiers,
        eligibleBaseVnd,
        promoMaxDiscountVnd: maxCap,
      });
      if (!tierRes.matched) {
        return {
          valid: false,
          reason: `Đơn hàng cần tối thiểu ${(tierRes.lowestTierThresholdVnd ?? 0).toLocaleString('vi-VN')}₫ để đạt bậc ưu đãi đầu tiên của mã "${promo.code}". / Spend tier threshold not met.`,
          stackingGroup,
          voucherDiscountVnd: 0,
          shippingDiscountVnd: 0,
          eligibleIndices: [],
          explicitPerLineVoucherDiscount: null,
        };
      }
      voucherDiscountVnd = tierRes.discountVnd;
    } else if (rule.dynamicCombo) {
      const minSlots = rule.dynamicCombo.minDistinctSlots ?? 0;
      const minItems = rule.dynamicCombo.minDistinctItems ?? 0;
      const totalEligibleQty = targetEval.eligibleIndices.reduce(
        (sum, idx) => sum + lineItems[idx]!.qty,
        0,
      );
      if (
        (minSlots > 0 && params.distinctSlots < minSlots) ||
        (minItems > 0 && totalEligibleQty < minItems)
      ) {
        return {
          valid: false,
          reason: `Giỏ hàng chưa đủ điều kiện phối đồ của mã "${promo.code}". / Dynamic combo threshold not met.`,
          stackingGroup,
          voucherDiscountVnd: 0,
          shippingDiscountVnd: 0,
          eligibleIndices: [],
          explicitPerLineVoucherDiscount: null,
        };
      }
      let computed =
        rule.dynamicCombo.discountVnd && rule.dynamicCombo.discountVnd > 0
          ? rule.dynamicCombo.discountVnd
          : Math.round((eligibleBaseVnd * (rule.dynamicCombo.discountPct ?? discountVal)) / 100);
      if (maxCap > 0) {
        computed = Math.min(computed, maxCap);
      }
      voucherDiscountVnd = Math.min(eligibleBaseVnd, Math.max(0, computed));
    } else if (
      promo.promo_type === PromoType.PERCENT ||
      promo.promo_type === PromoType.CLEARANCE_ODD_SIZE ||
      promo.promo_type === PromoType.OUTFIT_COMBO ||
      (promo.promo_type === PromoType.FLASH_SALE && discountVal <= 100)
    ) {
      let computed = Math.round((eligibleBaseVnd * discountVal) / 100);
      if (maxCap > 0) {
        computed = Math.min(computed, maxCap);
      }
      voucherDiscountVnd = Math.min(eligibleBaseVnd, Math.max(0, computed));
    } else {
      let computed = discountVal;
      if (maxCap > 0) {
        computed = Math.min(computed, maxCap);
      }
      voucherDiscountVnd = Math.min(eligibleBaseVnd, Math.max(0, computed));
    }

    // Budget cap check (`budget_spent_vnd + discount <= budget_cap_vnd`)
    const totalPromoSubsidy = voucherDiscountVnd + shippingDiscountVnd;
    const budgetCapVnd = Number(promo.budget_cap_vnd ?? 0);
    const budgetSpentVnd = Number(promo.budget_spent_vnd ?? 0);
    if (budgetCapVnd > 0 && budgetSpentVnd + totalPromoSubsidy > budgetCapVnd) {
      return {
        valid: false,
        reason: `Ngân sách chiến dịch khuyến mãi "${promo.code}" đã đạt giới hạn. / Promotion budget cap exceeded.`,
        stackingGroup,
        voucherDiscountVnd: 0,
        shippingDiscountVnd: 0,
        eligibleIndices: [],
        explicitPerLineVoucherDiscount: null,
      };
    }

    return {
      valid: true,
      reason: null,
      stackingGroup,
      voucherDiscountVnd,
      shippingDiscountVnd,
      eligibleIndices: targetEval.eligibleIndices,
      explicitPerLineVoucherDiscount,
    };
  }

  async evaluateStack(rawBody: unknown): Promise<RichEvaluatePromotionResult> {
    return this.evaluatePromotion(rawBody);
  }

  async evaluatePromotion(rawBody: unknown): Promise<RichEvaluatePromotionResult> {
    const parsed = ExtendedEvaluatePromotionSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu tính toán khuyến mãi không hợp lệ. / Invalid promotion evaluation payload.',
        { issues: parsed.error.issues },
      );
    }

    await this.reapExpiredLockedRedemptions().catch(() => 0);

    const input = parsed.data;
    const lineItems: EvaluateLineItemInput[] = input.items;
    const subtotalVnd = lineItems.reduce(
      (sum: number, item: EvaluateLineItemInput) => sum + item.unitPriceVnd * item.qty,
      0,
    );

    // 1. Combo Set Discount (2 distinct slots -> 5%, >= 3 distinct slots -> 10%)
    const slotSet = new Set<string>();
    for (const item of input.items) {
      if (item.slot && item.slot.trim().length > 0) {
        slotSet.add(item.slot.trim().toUpperCase());
      }
    }
    const distinctSlots =
      input.comboDistinctSlots !== undefined ? input.comboDistinctSlots : slotSet.size;
    const comboDiscountPct = computeComboDiscountPct(distinctSlots);
    const comboDiscountVnd = Math.round((subtotalVnd * comboDiscountPct) / 100);

    // Pre-allocate combo discount per item + YaMe Dual-Axis VIP 5–15% on non-deep-promo items ONLY
    const comboAllocByIdx = new Array<number>(lineItems.length).fill(0);
    const vipAllocByIdx = new Array<number>(lineItems.length).fill(0);
    const vipDiscountPct = Math.max(0, Math.min(15, Math.trunc(input.vipDiscountPct ?? 0)));
    let comboRunning = 0;
    let vipDiscountVnd = 0;
    for (let idx = 0; idx < lineItems.length; idx += 1) {
      const item = lineItems[idx]!;
      const lineTotal = item.unitPriceVnd * item.qty;
      const isLast = idx === lineItems.length - 1;
      const alloc = isLast
        ? Math.max(0, comboDiscountVnd - comboRunning)
        : subtotalVnd > 0
          ? Math.floor((comboDiscountVnd * lineTotal) / subtotalVnd)
          : 0;
      comboAllocByIdx[idx] = alloc;
      comboRunning += alloc;

      if (vipDiscountPct >= 5 && !isYaMeDeepPromoLine(item)) {
        const lineAfterCombo = Math.max(0, lineTotal - alloc);
        const lineVip = Math.round((lineAfterCombo * vipDiscountPct) / 100);
        vipAllocByIdx[idx] = lineVip;
        vipDiscountVnd += lineVip;
      }
    }

    const netAfterComboVnd = Math.max(0, subtotalVnd - comboDiscountVnd - vipDiscountVnd);

    // 2. Base Shipping Fee
    let baseShippingFeeVnd: number;
    if (input.shippingMethod === 'PICKUP') {
      baseShippingFeeVnd = 0;
    } else if (input.shippingFeeVnd !== undefined && input.shippingFeeVnd > 0) {
      baseShippingFeeVnd = input.shippingFeeVnd;
    } else if (netAfterComboVnd >= FREE_SHIP_THRESHOLD_VND) {
      baseShippingFeeVnd = 0;
    } else if (input.shippingMethod === 'AHAMOVE_2H') {
      baseShippingFeeVnd = 55_000;
    } else {
      baseShippingFeeVnd = 35_000;
    }

    // 3. Collect requested codes (supports single voucherCode, stacked shippingPromoCode, or voucherCodes[])
    const candidateCodes: string[] = [];
    const seenCodes = new Set<string>();
    const pushCode = (raw: string | null | undefined): void => {
      const norm = raw?.trim().toUpperCase() || '';
      if (norm && !seenCodes.has(norm)) {
        seenCodes.add(norm);
        candidateCodes.push(norm);
      }
    };
    pushCode(input.voucherCode);
    pushCode(input.shippingPromoCode);
    for (const c of input.voucherCodes ?? []) {
      pushCode(c);
    }

    const normalizedUserId = input.userId?.trim() || '';
    const isFirstOrderFlag = input.isFirstOrder ?? input.isNewCustomer;
    const loyaltyTier = normalizeLoyaltyTier(input.loyaltyTier ?? null);
    const loyaltyDiscountVnd = Math.max(
      0,
      Math.round(input.loyaltyDiscountVnd ?? (input.loyaltyPointsUsed ?? 0) * 1000),
    );

    let valid = true;
    let reason: string | null = null;
    let primaryPromo: PromotionRow | null = null;
    let shippingPromo: PromotionRow | null = null;
    let autoAppliedCode: string | null = null;
    let voucherDiscountVnd = 0;
    let shippingDiscountVnd = 0;
    let finalShippingFeeVnd = baseShippingFeeVnd;
    let voucherEligibleIndices: number[] = lineItems.map((_item, idx) => idx);
    let explicitPerLineVoucherDiscount: Map<number, number> | null = null;
    const appliedPromotions: AppliedPromotionSummary[] = [];
    let marginGuard: MarginGuardResult = { marginGuardPassed: true };

    if (candidateCodes.length > 0) {
      const resolvedEntries: Array<{
        rawCode: string;
        promo: PromotionRow;
        poolRow: VoucherCodePoolRow | null;
        stackingGroup: PromotionStackingGroup;
      }> = [];

      for (const code of candidateCodes) {
        const { promo, poolRow } = await this.resolvePromotionAndPoolByCode(code);
        if (!promo) {
          valid = false;
          reason = `Mã khuyến mãi "${code}" không tồn tại. / Voucher code not found.`;
          break;
        }
        resolvedEntries.push({
          rawCode: code,
          promo,
          poolRow,
          stackingGroup: this.resolveStackingGroup(promo),
        });
      }

      // Controlled Stacking Validation: max 1 PRODUCT + 1 SHIPPING; EXCLUSIVE cannot stack
      if (valid && resolvedEntries.length > 1) {
        const hasExclusive = resolvedEntries.some(
          (e) => e.stackingGroup === PromotionStackingGroup.EXCLUSIVE,
        );
        if (hasExclusive) {
          const exclusiveEntry = resolvedEntries.find(
            (e) => e.stackingGroup === PromotionStackingGroup.EXCLUSIVE,
          )!;
          valid = false;
          reason = `Mã "${exclusiveEntry.promo.code}" thuộc nhóm độc quyền (EXCLUSIVE), không thể cộng dồn với mã khuyến mãi khác. / Exclusive voucher cannot be stacked.`;
        } else {
          const productEntries = resolvedEntries.filter(
            (e) => e.stackingGroup === PromotionStackingGroup.PRODUCT,
          );
          const shippingEntries = resolvedEntries.filter(
            (e) => e.stackingGroup === PromotionStackingGroup.SHIPPING,
          );
          if (productEntries.length > 1 || shippingEntries.length > 1) {
            valid = false;
            reason =
              'Chỉ được cộng dồn tối đa 1 mã giảm giá sản phẩm (PRODUCT) và 1 mã miễn phí vận chuyển (SHIPPING). / Max 1 PRODUCT + 1 SHIPPING voucher stacking allowed.';
          }
        }
      }

      if (valid) {
        for (const entry of resolvedEntries) {
          const evalRes = await this.evaluateSingleCandidatePromotion({
            rawCode: entry.rawCode,
            promo: entry.promo,
            poolRow: entry.poolRow,
            lineItems,
            subtotalVnd,
            comboDiscountPct,
            comboAllocByIdx,
            netAfterComboVnd,
            baseShippingFeeVnd,
            distinctSlots,
            userId: normalizedUserId,
            isFirstOrderFlag,
            loyaltyTier,
          });
          if (!evalRes.valid) {
            valid = false;
            reason = evalRes.reason;
            break;
          }

          if (evalRes.stackingGroup === PromotionStackingGroup.SHIPPING) {
            shippingPromo = entry.promo;
            shippingDiscountVnd = evalRes.shippingDiscountVnd;
            finalShippingFeeVnd = Math.max(0, baseShippingFeeVnd - shippingDiscountVnd);
            if (!primaryPromo && resolvedEntries.length === 1) {
              primaryPromo = entry.promo;
            }
          } else {
            primaryPromo = entry.promo;
            voucherDiscountVnd = evalRes.voucherDiscountVnd;
            voucherEligibleIndices = evalRes.eligibleIndices;
            explicitPerLineVoucherDiscount = evalRes.explicitPerLineVoucherDiscount;
          }

          appliedPromotions.push({
            promotionId: entry.promo.id,
            code: entry.promo.code,
            poolCode: entry.poolRow?.code ?? null,
            promoType: entry.promo.promo_type,
            stackingGroup: evalRes.stackingGroup,
            discountVnd: evalRes.voucherDiscountVnd,
            shippingDiscountVnd: evalRes.shippingDiscountVnd,
          });
        }
      }
    } else if (input.allowAutoApply !== false) {
      // Auto-apply: find best active auto_apply = TRUE promotion if none was entered
      const autoRes = await this.db.query<PromotionRow>(
        `
        SELECT * FROM promotions
        WHERE status = 'ACTIVE'
          AND COALESCE(auto_apply, FALSE) = TRUE
          AND start_at <= NOW()
          AND end_at >= NOW()
          AND (usage_limit <= 0 OR used_count < usage_limit)
        ORDER BY discount_value DESC
        LIMIT 10
        `,
      );
      let bestAutoDiscount = 0;
      for (const candidate of autoRes.rows) {
        const evalRes = await this.evaluateSingleCandidatePromotion({
          rawCode: candidate.code,
          promo: candidate,
          poolRow: null,
          lineItems,
          subtotalVnd,
          comboDiscountPct,
          comboAllocByIdx,
          netAfterComboVnd,
          baseShippingFeeVnd,
          distinctSlots,
          userId: normalizedUserId,
          isFirstOrderFlag,
          loyaltyTier,
        });
        const totalBenefit = evalRes.voucherDiscountVnd + evalRes.shippingDiscountVnd;
        if (evalRes.valid && totalBenefit > bestAutoDiscount) {
          bestAutoDiscount = totalBenefit;
          primaryPromo = candidate;
          autoAppliedCode = candidate.code;
          voucherDiscountVnd = evalRes.voucherDiscountVnd;
          shippingDiscountVnd = evalRes.shippingDiscountVnd;
          finalShippingFeeVnd = Math.max(0, baseShippingFeeVnd - shippingDiscountVnd);
          voucherEligibleIndices = evalRes.eligibleIndices;
          explicitPerLineVoucherDiscount = evalRes.explicitPerLineVoucherDiscount;
          appliedPromotions.length = 0;
          appliedPromotions.push({
            promotionId: candidate.id,
            code: candidate.code,
            promoType: candidate.promo_type,
            stackingGroup: evalRes.stackingGroup,
            discountVnd: evalRes.voucherDiscountVnd,
            shippingDiscountVnd: evalRes.shippingDiscountVnd,
            autoApplied: true,
          });
        }
      }
    }

    // 4. Layer-5 Safe Margin Guard check (NEVER leaks numeric cost/WAC/profit!)
    const guardedPromo =
      primaryPromo && Number(primaryPromo.min_margin_guard_pct ?? 0) > 0 ? primaryPromo : null;
    if (valid && guardedPromo) {
      const minMarginPct = Number(guardedPromo.min_margin_guard_pct);
      const missingCostSkus = lineItems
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

      const guardCheck = evaluateMarginGuard({
        minMarginGuardPct: minMarginPct,
        items: lineItems.map((it) => ({
          skuId: it.skuId,
          qty: it.qty,
          unitPriceVnd: it.unitPriceVnd,
          unitCostVnd: it.unitCostVnd ?? fetchedCosts.get(it.skuId) ?? null,
        })),
        totalItemDiscountVnd:
          comboDiscountVnd + vipDiscountVnd + voucherDiscountVnd + loyaltyDiscountVnd,
      });

      if (!guardCheck.marginGuardPassed) {
        valid = false;
        voucherDiscountVnd = 0;
        explicitPerLineVoucherDiscount = null;
        appliedPromotions.length = 0;
        marginGuard = {
          marginGuardPassed: false,
          code: 'MARGIN_GUARD_BLOCKED',
          message: MARGIN_GUARD_BLOCKED_MESSAGE,
        };
        reason = MARGIN_GUARD_BLOCKED_MESSAGE;
      }
    }

    // If invalid after stacking/guard failure, reset voucher discounts cleanly
    if (!valid) {
      voucherDiscountVnd = 0;
      shippingDiscountVnd = 0;
      finalShippingFeeVnd = baseShippingFeeVnd;
      explicitPerLineVoucherDiscount = null;
    }

    // 5. Exact per-item discount allocation so SUM(allocatedDiscountVnd) === comboDiscountVnd + vipDiscountVnd + voucherDiscountVnd
    const totalItemDiscountVnd = Math.min(
      subtotalVnd,
      comboDiscountVnd + vipDiscountVnd + voucherDiscountVnd,
    );
    const voucherAllocByIdx = new Array<number>(lineItems.length).fill(0);
    if (voucherDiscountVnd > 0 && explicitPerLineVoucherDiscount) {
      for (const [idx, val] of explicitPerLineVoucherDiscount.entries()) {
        const lineNet = Math.max(
          0,
          lineItems[idx]!.unitPriceVnd * lineItems[idx]!.qty -
            comboAllocByIdx[idx]! -
            vipAllocByIdx[idx]!,
        );
        voucherAllocByIdx[idx] = Math.min(lineNet, Math.max(0, Math.round(val)));
      }
    } else if (voucherDiscountVnd > 0 && voucherEligibleIndices.length > 0) {
      const eligibleNetTotal = voucherEligibleIndices.reduce((sum, idx) => {
        const lineTotal = lineItems[idx]!.unitPriceVnd * lineItems[idx]!.qty;
        return sum + Math.max(0, lineTotal - comboAllocByIdx[idx]! - vipAllocByIdx[idx]!);
      }, 0);
      let voucherRunning = 0;
      for (let pos = 0; pos < voucherEligibleIndices.length; pos += 1) {
        const idx = voucherEligibleIndices[pos]!;
        const lineNet = Math.max(
          0,
          lineItems[idx]!.unitPriceVnd * lineItems[idx]!.qty -
            comboAllocByIdx[idx]! -
            vipAllocByIdx[idx]!,
        );
        const isLast = pos === voucherEligibleIndices.length - 1;
        const alloc = isLast
          ? Math.max(0, voucherDiscountVnd - voucherRunning)
          : eligibleNetTotal > 0
            ? Math.floor((voucherDiscountVnd * lineNet) / eligibleNetTotal)
            : 0;
        voucherAllocByIdx[idx] = Math.min(lineNet, alloc);
        voucherRunning += voucherAllocByIdx[idx]!;
      }
    }

    const allocatedItems: AllocatedItemDiscount[] = [];
    for (let idx = 0; idx < lineItems.length; idx += 1) {
      const item = lineItems[idx]!;
      const lineTotal = item.unitPriceVnd * item.qty;
      const allocatedDiscountVnd = Math.min(
        lineTotal,
        comboAllocByIdx[idx]! + vipAllocByIdx[idx]! + voucherAllocByIdx[idx]!,
      );
      const netLineTotal = Math.max(0, lineTotal - allocatedDiscountVnd);
      const netRefundableUnitVnd = Math.max(0, Math.round(netLineTotal / item.qty));

      allocatedItems.push({
        skuId: item.skuId,
        qty: item.qty,
        unitPriceVnd: item.unitPriceVnd,
        allocatedDiscountVnd,
        netRefundableUnitVnd,
      });
    }

    const normalizedPrimaryCode = input.voucherCode?.trim().toUpperCase() || '';
    const resolvedVoucherCode = primaryPromo
      ? primaryPromo.code
      : normalizedPrimaryCode || autoAppliedCode || null;
    const bonusTryonCredits =
      (valid && primaryPromo ? Number(primaryPromo.bonus_tryon_credits ?? 0) : 0) +
      (valid && shippingPromo && shippingPromo.id !== primaryPromo?.id
        ? Number(shippingPromo.bonus_tryon_credits ?? 0)
        : 0);

    // Resolve optional KOL dual-attribution metadata from primary promotion
    let linkedAffiliateId: string | null = null;
    let affiliateCode: string | null = null;
    let linkedAffiliateUserId: string | null = null;
    const resolvedCampaignId: string | null =
      valid && primaryPromo ? (primaryPromo.campaign_id ?? null) : null;

    if (valid && primaryPromo && (primaryPromo.linked_affiliate_id || primaryPromo.affiliate_code)) {
      linkedAffiliateId = primaryPromo.linked_affiliate_id ?? null;
      affiliateCode = primaryPromo.affiliate_code ?? null;
      const affRes = linkedAffiliateId
        ? await this.db.query<{ id: string; code: string; user_id: string | null }>(
            `SELECT id, code, user_id FROM kol_affiliates WHERE id = $1::uuid LIMIT 1`,
            [linkedAffiliateId],
          )
        : await this.db.query<{ id: string; code: string; user_id: string | null }>(
            `SELECT id, code, user_id FROM kol_affiliates WHERE UPPER(code) = $1 LIMIT 1`,
            [(affiliateCode ?? '').toUpperCase()],
          );
      if (affRes.rows[0]) {
        linkedAffiliateId = affRes.rows[0].id;
        affiliateCode = affRes.rows[0].code;
        linkedAffiliateUserId = affRes.rows[0].user_id ?? null;
      }
    }

    return {
      valid,
      voucherCode: resolvedVoucherCode,
      promotionId: valid && primaryPromo ? primaryPromo.id : null,
      promoType: valid && primaryPromo ? primaryPromo.promo_type : null,
      campaignId: resolvedCampaignId,
      linkedAffiliateId,
      affiliateCode,
      linkedAffiliateUserId,
      stackingGroup: valid && primaryPromo ? this.resolveStackingGroup(primaryPromo) : null,
      shippingVoucherCode: valid && shippingPromo ? shippingPromo.code : null,
      shippingPromoCode: valid && shippingPromo ? shippingPromo.code : null,
      shippingPromotionId: valid && shippingPromo ? shippingPromo.id : null,
      autoAppliedCode: valid ? autoAppliedCode : null,
      loyaltyDiscountVnd,
      appliedPromotions: valid ? appliedPromotions : [],
      marginGuardPassed: marginGuard.marginGuardPassed,
      marginGuard,
      subtotalVnd,
      comboDiscountPct,
      comboDiscountVnd,
      vipDiscountPct,
      vipDiscountVnd,
      voucherDiscountVnd,
      discountVnd: totalItemDiscountVnd,
      shippingFeeVnd: finalShippingFeeVnd,
      shippingDiscountVnd,
      totalDiscountVnd: totalItemDiscountVnd + shippingDiscountVnd,
      bonusTryonCredits,
      allocatedItems,
      allocatedDiscounts: allocatedItems,
      reason,
    };
  }

  async checkMarginGuard(rawBody: unknown): Promise<MarginGuardResult> {
    const parsed = MarginGuardCheckInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu kiểm tra biên lợi nhuận không hợp lệ.',
        { issues: parsed.error.issues },
      );
    }
    const input = parsed.data;
    const missingSkus = input.items
      .filter((it) => (!it.unitCostVnd || it.unitCostVnd <= 0) && it.skuId)
      .map((it) => it.skuId!);
    const fetchedCosts =
      missingSkus.length > 0
        ? await fetchInternalSkuCostsMap({
            inventoryServiceUrl: this.config?.upstreams?.inventoryServiceUrl,
            internalServiceSecret: this.config?.internalServiceSecret,
            skuIds: missingSkus,
          })
        : new Map<string, number>();

    return evaluateMarginGuard({
      minMarginGuardPct: input.minMarginGuardPct,
      totalItemDiscountVnd: input.totalItemDiscountVnd,
      items: input.items.map((it) => ({
        skuId: it.skuId,
        qty: it.qty,
        unitPriceVnd: it.unitPriceVnd,
        unitCostVnd: it.unitCostVnd ?? (it.skuId ? fetchedCosts.get(it.skuId) ?? null : null),
      })),
    });
  }

  async generateVoucherCodes(
    idOrCode: string,
    rawBody: unknown,
  ): Promise<GenerateVoucherCodesResult> {
    const parsed = ExtendedGenerateCodesSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu sinh lô mã khuyến mãi dùng một lần không hợp lệ. / Invalid voucher code generation payload.',
        { issues: parsed.error.issues },
      );
    }

    const promo = await this.loadPromotionRowByIdOrCode(idOrCode);
    if (!promo) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy chương trình khuyến mãi "${idOrCode}".`,
      );
    }

    const input = parsed.data;
    const prefix = (input.prefix?.trim() || promo.code.slice(0, 10)).toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    const tokenLen = Math.max(6, Math.min(20, input.codeLength ?? input.length ?? 8));
    const batchRef =
      input.batchRef?.trim() || `BATCH-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${randomBytes(3).toString('hex').toUpperCase()}`;

    const createdRows: VoucherCodePoolRow[] = [];
    await this.db.transaction(async (tx) => {
      let attempts = 0;
      const maxAttempts = input.count * 5 + 20;
      while (createdRows.length < input.count && attempts < maxAttempts) {
        attempts += 1;
        const code = `${prefix}-${generateRandomPoolToken(tokenLen)}`;
        const assignedUser =
          input.assignedUserIds && input.assignedUserIds.length > 0
            ? input.assignedUserIds[createdRows.length] ?? null
            : null;
        const res = await tx.query<VoucherCodePoolRow>(
          `
          INSERT INTO voucher_code_pools (id, promotion_id, code, batch_ref, assigned_user_id, status)
          VALUES ($1::uuid, $2::uuid, $3, $4, $5, 'AVAILABLE')
          ON CONFLICT (code) DO NOTHING
          RETURNING *
          `,
          [randomUUID(), promo.id, code, batchRef, assignedUser],
        );
        if (res.rows[0]) {
          createdRows.push(res.rows[0]);
        }
      }
    });

    return {
      promotionId: promo.id,
      promotionCode: promo.code,
      batchRef,
      generatedCount: createdRows.length,
      codes: createdRows.map((r) => this.mapCodePoolRow(r)),
    };
  }

  async listVoucherCodes(
    idOrCode: string,
    rawQuery: Record<string, unknown> = {},
  ): Promise<ListVoucherCodesResult> {
    const promo = await this.loadPromotionRowByIdOrCode(idOrCode);
    if (!promo) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy chương trình khuyến mãi "${idOrCode}".`,
      );
    }

    const clauses: string[] = ['promotion_id = $1::uuid'];
    const params: unknown[] = [promo.id];
    const status = typeof rawQuery.status === 'string' ? rawQuery.status.trim().toUpperCase() : '';
    if (status && status !== 'ALL') {
      params.push(status);
      clauses.push(`status = $${params.length}`);
    }
    const batchRef = typeof rawQuery.batchRef === 'string' ? rawQuery.batchRef.trim() : '';
    if (batchRef) {
      params.push(batchRef);
      clauses.push(`batch_ref = $${params.length}`);
    }

    const page = Math.max(1, Number(rawQuery.page ?? 1) || 1);
    const limit = Math.min(500, Math.max(1, Number(rawQuery.limit ?? 100) || 100));
    const offset = (page - 1) * limit;
    const whereSql = `WHERE ${clauses.join(' AND ')}`;

    const [countRes, rowsRes, summaryRes] = await Promise.all([
      this.db.query<{ total: string | number }>(
        `SELECT COUNT(*)::int AS total FROM voucher_code_pools ${whereSql}`,
        params,
      ),
      this.db.query<VoucherCodePoolRow>(
        `
        SELECT * FROM voucher_code_pools
        ${whereSql}
        ORDER BY created_at DESC
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}
        `,
        [...params, limit, offset],
      ),
      this.db.query<{
        total: string | number;
        available: string | number;
        locked: string | number;
        redeemed: string | number;
        expired: string | number;
        revoked: string | number;
      }>(
        `
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE status = 'AVAILABLE')::int AS available,
          COUNT(*) FILTER (WHERE status = 'LOCKED')::int AS locked,
          COUNT(*) FILTER (WHERE status = 'REDEEMED')::int AS redeemed,
          COUNT(*) FILTER (WHERE status = 'EXPIRED')::int AS expired,
          COUNT(*) FILTER (WHERE status = 'REVOKED')::int AS revoked
        FROM voucher_code_pools
        WHERE promotion_id = $1::uuid
        `,
        [promo.id],
      ),
    ]);

    const total = Number(countRes.rows[0]?.total ?? 0);
    const s = summaryRes.rows[0];
    return {
      promotionId: promo.id,
      promotionCode: promo.code,
      items: rowsRes.rows.map((r) => this.mapCodePoolRow(r)),
      pagination: {
        page,
        limit,
        total,
        totalPages: total === 0 ? 0 : Math.ceil(total / limit),
      },
      summary: {
        total: Number(s?.total ?? 0),
        available: Number(s?.available ?? 0),
        locked: Number(s?.locked ?? 0),
        redeemed: Number(s?.redeemed ?? 0),
        expired: Number(s?.expired ?? 0),
        revoked: Number(s?.revoked ?? 0),
      },
    };
  }

  async listUserOfferWallet(userId: string): Promise<VoucherCodePoolDTO[]> {
    const cleanUserId = userId.trim();
    if (!cleanUserId) return [];
    await this.reapExpiredLockedRedemptions().catch(() => 0);
    const res = await this.db.query<VoucherCodePoolRow>(
      `SELECT vcp.*,
              p.name AS promo_name,
              p.description AS promo_description,
              p.promo_type AS promo_type,
              p.discount_value AS promo_discount_value,
              p.min_order_vnd AS promo_min_order_vnd
       FROM voucher_code_pools vcp
       INNER JOIN promotions p ON p.id = vcp.promotion_id
       WHERE vcp.assigned_user_id = $1
       ORDER BY CASE WHEN vcp.status = 'AVAILABLE' THEN 0 ELSE 1 END ASC, vcp.created_at DESC
       LIMIT 100`,
      [cleanUserId],
    );
    return res.rows.map((r) => this.mapCodePoolRow(r));
  }

  async mintOfferWalletVoucher(rawBody: unknown): Promise<{
    idempotentReplay: boolean;
    voucher: VoucherCodePoolDTO;
  }> {
    const MintSchema = z.object({
      userId: z.string().trim().min(1).max(128),
      offerKind: z.preprocess(
        (val) => {
          if (typeof val !== 'string' || !val.trim()) return VoucherOfferKind.CAMPAIGN;
          const upper = val.trim().toUpperCase();
          return VoucherOfferKindSchema.safeParse(upper).success
            ? upper
            : VoucherOfferKind.CAMPAIGN;
        },
        VoucherOfferKindSchema.default(VoucherOfferKind.CAMPAIGN),
      ),
      cycleYear: z.coerce.number().int().min(2020).max(2100).nullable().optional(),
      promotionCode: z.string().trim().max(64).nullable().optional(),
      preferredCode: z.string().trim().max(64).nullable().optional(),
      sourceOrderId: z.string().regex(UUID_REGEX).nullable().optional(),
      name: z.string().trim().min(2).max(255).nullable().optional(),
      description: z.string().max(1000).nullable().optional(),
      discountPercent: z.coerce.number().min(1).max(100).optional(),
      discountAmountVnd: z.coerce.number().int().positive().max(20_000_000).optional(),
      maxDiscountVnd: z.coerce.number().int().nonnegative().nullable().optional(),
      minOrderVnd: z.coerce.number().int().nonnegative().optional(),
      expiresInDays: z.coerce.number().int().positive().max(365).default(30),
    });
    const parsed = MintSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu phát hành phiếu Ví ưu đãi không hợp lệ.',
        { issues: parsed.error.issues },
      );
    }
    const input = parsed.data;
    const defaultPromoCode =
      input.promotionCode?.trim().toUpperCase() ||
      (input.offerKind === VoucherOfferKind.BIRTHDAY
        ? 'YAME_BDAY_15'
        : input.offerKind === VoucherOfferKind.CASHBACK
          ? 'YAME_CASHBACK_50K'
          : 'YAME_VIP_CAMPAIGN');

    return this.db.transaction(async (tx) => {
      if (input.cycleYear !== null && input.cycleYear !== undefined) {
        const existingCycle = await tx.query<VoucherCodePoolRow>(
          `SELECT vcp.*, p.name AS promo_name, p.description AS promo_description,
                  p.promo_type AS promo_type, p.discount_value AS promo_discount_value,
                  p.min_order_vnd AS promo_min_order_vnd
           FROM voucher_code_pools vcp
           INNER JOIN promotions p ON p.id = vcp.promotion_id
           WHERE vcp.assigned_user_id = $1 AND vcp.offer_kind = $2 AND vcp.cycle_year = $3
           LIMIT 1`,
          [input.userId, input.offerKind, input.cycleYear],
        );
        if (existingCycle.rows[0]) {
          return { idempotentReplay: true, voucher: this.mapCodePoolRow(existingCycle.rows[0]) };
        }
      }

      let promoRes = await tx.query<PromotionRow>(
        `SELECT * FROM promotions WHERE UPPER(code) = $1 LIMIT 1`,
        [defaultPromoCode],
      );
      if (!promoRes.rows[0]) {
        const isPercent = Boolean(input.discountPercent || input.offerKind === VoucherOfferKind.BIRTHDAY);
        const discVal = isPercent
          ? Math.round(input.discountPercent ?? 15)
          : Math.round(input.discountAmountVnd ?? 50_000);
        const maxDisc =
          input.maxDiscountVnd !== undefined && input.maxDiscountVnd !== null
            ? Math.round(input.maxDiscountVnd)
            : isPercent
              ? 300_000
              : discVal;
        const minOrd = input.minOrderVnd ?? (isPercent ? 197_000 : 297_000);
        const promoTitle =
          input.name?.trim() ||
          (input.offerKind === VoucherOfferKind.BIRTHDAY
            ? 'Ví Ưu Đãi Sinh Nhật VIP YaMe (-15%)'
            : input.offerKind === VoucherOfferKind.CASHBACK
              ? `Ví Ưu Đãi Hoàn Tiền ${discVal.toLocaleString('vi-VN')}₫`
              : 'Ví Ưu Đãi Chiến Dịch VIP YaMe');
        const promoDesc =
          input.description?.trim() ||
          'Phiếu ưu đãi cá nhân hóa trong Ví ưu đãi thành viên YaMe.';
        promoRes = await tx.query<PromotionRow>(
          `INSERT INTO promotions (
             id, code, name, description, promo_type, discount_value, max_discount_vnd,
             min_order_vnd, usage_limit, used_count, per_user_limit, status, is_private,
             created_by_actor_type, start_at, end_at
           ) VALUES (
             $1::uuid, $2, $3, $4, $5, $6, $7,
             $8, 1000000, 0, 20, 'ACTIVE', TRUE,
             'SYSTEM', NOW() - INTERVAL '1 hour', NOW() + INTERVAL '5 years'
           )
           ON CONFLICT (code) DO UPDATE SET status = 'ACTIVE', is_private = TRUE, updated_at = NOW()
           RETURNING *`,
          [
            randomUUID(),
            defaultPromoCode,
            promoTitle,
            promoDesc,
            isPercent ? 'PERCENT' : 'FIXED',
            discVal,
            maxDisc,
            minOrd,
          ],
        );
      } else if (!promoRes.rows[0].is_private && input.preferredCode?.trim().toUpperCase() === promoRes.rows[0].code.toUpperCase()) {
        const privRes = await tx.query<PromotionRow>(
          `UPDATE promotions SET is_private = TRUE, updated_at = NOW() WHERE id = $1::uuid RETURNING *`,
          [promoRes.rows[0].id],
        );
        if (privRes.rows[0]) {
          promoRes = privRes;
        }
      }
      const promo = promoRes.rows[0]!;
      const prefix =
        input.offerKind === VoucherOfferKind.BIRTHDAY
          ? `BDAY-${input.cycleYear ?? new Date().getUTCFullYear()}`
          : input.offerKind === VoucherOfferKind.CASHBACK
            ? 'CBK'
            : 'YMV';
      const expiresAt = new Date(Date.now() + input.expiresInDays * 86_400_000).toISOString();
      const candidateCode =
        input.preferredCode?.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '') ||
        `${prefix}-${generateRandomPoolToken(8)}`;

      const ins = await tx.query<VoucherCodePoolRow>(
        `INSERT INTO voucher_code_pools (
           id, promotion_id, code, batch_ref, assigned_user_id, offer_kind, cycle_year,
           expires_at, source_order_id, status
         ) VALUES (
           $1::uuid, $2::uuid, $3, $4, $5, $6, $7,
           $8::timestamptz, $9::uuid, 'AVAILABLE'
         )
         ON CONFLICT DO NOTHING
         RETURNING *`,
        [
          randomUUID(),
          promo.id,
          candidateCode,
          `WALLET-${input.offerKind}`,
          input.userId,
          input.offerKind,
          input.cycleYear ?? null,
          expiresAt,
          input.sourceOrderId ?? null,
        ],
      );

      if (ins.rows[0]) {
        return {
          idempotentReplay: false,
          voucher: this.mapCodePoolRow({
            ...ins.rows[0],
            promo_name: promo.name,
            promo_description: promo.description,
            promo_type: promo.promo_type,
            promo_discount_value: promo.discount_value,
            promo_min_order_vnd: Number(promo.min_order_vnd ?? 0),
          }),
        };
      }

      const reloaded = await tx.query<VoucherCodePoolRow>(
        `SELECT vcp.*, p.name AS promo_name, p.description AS promo_description,
                p.promo_type AS promo_type, p.discount_value AS promo_discount_value,
                p.min_order_vnd AS promo_min_order_vnd
         FROM voucher_code_pools vcp
         INNER JOIN promotions p ON p.id = vcp.promotion_id
         WHERE (vcp.assigned_user_id = $1 AND vcp.offer_kind = $2 AND vcp.cycle_year IS NOT DISTINCT FROM $3)
            OR UPPER(vcp.code) = $4
         ORDER BY vcp.created_at DESC
         LIMIT 1`,
        [input.userId, input.offerKind, input.cycleYear ?? null, candidateCode],
      );
      return {
        idempotentReplay: true,
        voucher: this.mapCodePoolRow(reloaded.rows[0]!),
      };
    });
  }

  async revokeOrderCashbackVouchers(orderId: string): Promise<{ revokedCount: number }> {
    if (!UUID_REGEX.test(orderId.trim())) return { revokedCount: 0 };
    const res = await this.db.query<{ id: string }>(
      `UPDATE voucher_code_pools
       SET status = 'REVOKED'
       WHERE source_order_id = $1::uuid
         AND offer_kind = 'CASHBACK'
         AND status IN ('AVAILABLE', 'LOCKED')
       RETURNING id`,
      [orderId.trim()],
    );
    return { revokedCount: res.rows.length };
  }

  async lockPromotion(rawBody: unknown): Promise<LockPromotionResult> {
    const parsed = ExtendedLockPromotionSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu khóa mã khuyến mãi không hợp lệ. / Invalid promotion lock payload.',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    if (!UUID_REGEX.test(input.orderId)) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'orderId phải là UUID hợp lệ. / orderId must be a valid UUID.',
      );
    }

    const shippingCode = input.shippingPromoCode?.trim().toUpperCase() || '';
    const wantsStacking =
      Boolean(shippingCode) && shippingCode !== input.voucherCode.trim().toUpperCase();
    const resolvedShippingDiscountVnd = Math.max(0, input.shippingDiscountVnd ?? 0);
    const resolvedPrimaryDiscountVnd = Math.max(0, input.discountVnd ?? 0);

    const primaryResult = await this.lockSinglePromotion({
      voucherCode: input.voucherCode,
      promotionId: input.promotionId,
      orderId: input.orderId,
      userId: input.userId ?? null,
      discountVnd: resolvedPrimaryDiscountVnd,
      items: input.items,
      subtotalVnd: input.subtotalVnd,
      isFirstOrder: input.isFirstOrder ?? input.isNewCustomer,
      loyaltyTier: normalizeLoyaltyTier(input.loyaltyTier ?? null),
      disallowExclusive: wantsStacking,
    });

    if (shippingCode && shippingCode !== primaryResult.voucherCode.toUpperCase()) {
      try {
        const shipResult = await this.lockSinglePromotion({
          voucherCode: shippingCode,
          orderId: input.orderId,
          userId: input.userId ?? null,
          discountVnd: resolvedShippingDiscountVnd,
          items: input.items,
          subtotalVnd: input.subtotalVnd,
          isFirstOrder: input.isFirstOrder ?? input.isNewCustomer,
          loyaltyTier: normalizeLoyaltyTier(input.loyaltyTier ?? null),
          requiredStackingGroup: PromotionStackingGroup.SHIPPING,
        });
        return {
          ...primaryResult,
          shippingRedemptionId: shipResult.redemptionId,
          shippingPromotionId: shipResult.promotionId,
          shippingVoucherCode: shipResult.voucherCode,
        };
      } catch (err) {
        if (!primaryResult.idempotentReplay) {
          await this.releasePromotion({
            orderId: input.orderId,
            promotionId: primaryResult.promotionId,
          }).catch(() => undefined);
        }
        throw err;
      }
    }

    return primaryResult;
  }

  private async lockSinglePromotion(input: {
    voucherCode: string;
    promotionId?: string;
    orderId: string;
    userId: string | null;
    discountVnd: number;
    items?: EvaluateLineItemInput[];
    subtotalVnd?: number;
    isFirstOrder?: boolean;
    loyaltyTier: LoyaltyTier | null;
    requiredStackingGroup?: PromotionStackingGroup;
    disallowExclusive?: boolean;
  }): Promise<LockPromotionResult> {
    await this.reapExpiredLockedRedemptions().catch(() => 0);
    const normalizedCode = input.voucherCode.trim().toUpperCase();
    const { promo, poolRow } = await this.resolvePromotionAndPoolByCode(
      normalizedCode,
      input.promotionId,
    );

    if (!promo || promo.status !== PromoStatus.ACTIVE) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.PROMOTION_INVALID,
        `Mã khuyến mãi "${normalizedCode}" không hợp lệ hoặc chưa kích hoạt. / Invalid or inactive promotion.`,
      );
    }

    const promoStackingGroup = this.resolveStackingGroup(promo);
    if (
      input.disallowExclusive &&
      promoStackingGroup === PromotionStackingGroup.EXCLUSIVE
    ) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.PROMOTION_INVALID,
        `Mã "${promo.code}" là ưu đãi độc quyền (EXCLUSIVE) và không được cộng dồn với mã miễn phí vận chuyển. / Exclusive promotion cannot be stacked.`,
      );
    }

    if (
      input.requiredStackingGroup &&
      promoStackingGroup !== input.requiredStackingGroup
    ) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.PROMOTION_INVALID,
        `Mã "${promo.code}" không thuộc nhóm cộng dồn ${input.requiredStackingGroup}. / Invalid stacking group.`,
      );
    }

    // Idempotency check: if already locked/redeemed for this order, replay cleanly
    const existingRes = await this.db.query<RedemptionRow>(
      `
      SELECT id, promotion_id, user_id, order_id, status, expires_at, pool_code
      FROM voucher_redemptions
      WHERE promotion_id = $1 AND order_id = $2 AND status IN ('LOCKED', 'REDEEMED')
      LIMIT 1
      `,
      [promo.id, input.orderId],
    );
    const existing = existingRes.rows[0];
    if (existing) {
      return {
        redemptionId: existing.id,
        promotionId: existing.promotion_id,
        voucherCode: promo.code,
        poolCode: existing.pool_code ?? poolRow?.code ?? null,
        orderId: existing.order_id,
        status: existing.status as 'LOCKED' | 'REDEEMED',
        expiresAt: toIso(existing.expires_at),
        idempotentReplay: true,
      };
    }

    const normalizedUserId = input.userId?.trim() || null;

    if (poolRow && poolRow.status !== VoucherCodePoolStatus.AVAILABLE) {
      throw new PaymentApiException(
        HttpStatus.CONFLICT,
        ErrorCode.PROMOTION_EXHAUSTED,
        `Mã dùng một lần "${poolRow.code}" đã được sử dụng. / Single-use code already used.`,
      );
    }

    if (
      poolRow?.assigned_user_id &&
      (!normalizedUserId || poolRow.assigned_user_id.trim() !== normalizedUserId)
    ) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.PROMOTION_INVALID,
        `Mã ưu đãi "${poolRow.code}" được cấp riêng cho tài khoản khác. / Voucher code assigned to another customer.`,
      );
    }

    // B6 Time-window validation
    const nowMs = Date.now();
    if (nowMs < new Date(promo.start_at).getTime() || nowMs > new Date(promo.end_at).getTime()) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.PROMOTION_INVALID,
        `Mã khuyến mãi "${promo.code}" đã hết hạn hoặc chưa đến thời gian áp dụng. / Promotion expired.`,
      );
    }

    // B6 Minimum order validation when subtotal or items are provided
    const computedSubtotal =
      input.subtotalVnd ??
      (input.items && input.items.length > 0
        ? input.items.reduce((sum, item) => sum + item.unitPriceVnd * item.qty, 0)
        : undefined);
    if (computedSubtotal !== undefined && computedSubtotal < Number(promo.min_order_vnd ?? 0)) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.PROMOTION_INVALID,
        `Đơn hàng cần tối thiểu ${Number(promo.min_order_vnd).toLocaleString('vi-VN')}₫ để áp dụng mã "${promo.code}". / Minimum order threshold not met.`,
      );
    }

    // Min loyalty tier guard
    const rule = parsePromotionRuleJsonb(promo.rule_jsonb);
    const requiredTier = normalizeLoyaltyTier(promo.min_loyalty_tier ?? rule.minLoyaltyTier ?? null);
    if (requiredTier && !meetsMinLoyaltyTier(requiredTier, input.loyaltyTier)) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.PROMOTION_INVALID,
        `Mã "${promo.code}" yêu cầu hạng thành viên từ ${requiredTier} trở lên.`,
      );
    }

    // B6 Target product / SKU / size / category strict guard
    const targetProductIds = parseStringArray(promo.target_product_ids_jsonb).filter(Boolean);
    const targetSkuCodes = parseStringArray(promo.target_sku_codes_jsonb).filter(Boolean);
    const targetSizes = parseStringArray(promo.target_sizes_jsonb).filter(Boolean);
    const targetCategorySlugs = Array.from(
      new Set([
        ...parseStringArray(promo.target_category_slugs_jsonb).filter(Boolean),
        ...(rule.targetCategorySlugs ?? []).filter(Boolean),
      ]),
    );
    const hasTargetFilter =
      targetProductIds.length > 0 ||
      targetSkuCodes.length > 0 ||
      targetSizes.length > 0 ||
      targetCategorySlugs.length > 0;
    if (hasTargetFilter) {
      if (!input.items || input.items.length === 0) {
        throw new PaymentApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.PROMOTION_INVALID,
          `Mã "${promo.code}" có giới hạn sản phẩm/SKU/size/danh mục — yêu cầu truyền danh sách items khi khóa mã. / Targeted promotion requires items in lock payload.`,
        );
      }
      const targetEval = this.evaluateItemTargets(promo, input.items);
      if (!targetEval.eligible) {
        throw new PaymentApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.PROMOTION_INVALID,
          targetEval.reason ??
            `Mã "${promo.code}" không áp dụng cho sản phẩm trong đơn hàng. / Promotion targets not matched.`,
        );
      }
    }

    // B6 First-order / new-customer-only guard
    if (promo.first_order_only || promo.new_customer_only || rule.firstOrderOnly) {
      const newCust = await this.verifyNewCustomerEligibility(
        promo,
        normalizedUserId,
        input.isFirstOrder,
      );
      if (!newCust.eligible) {
        throw new PaymentApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.PROMOTION_INVALID,
          newCust.reason ??
            `Mã "${promo.code}" chỉ dành cho khách hàng mới. / New customer promotion only.`,
        );
      }
    }

    // B6 per_user_limit pre-check before touching Redis flash counter
    const perUserLimit = Number(promo.per_user_limit ?? 0);
    if (perUserLimit > 0 && normalizedUserId) {
      const usedByUser = await this.countUserRedemptions(
        this.db,
        promo.id,
        normalizedUserId,
        input.orderId,
      );
      if (usedByUser >= perUserLimit) {
        throw new PaymentApiException(
          HttpStatus.CONFLICT,
          ErrorCode.PROMOTION_EXHAUSTED,
          `Bạn đã sử dụng mã "${promo.code}" đạt giới hạn (${usedByUser}/${perUserLimit} lượt/tài khoản). / Per-user promotion limit reached.`,
          { voucherCode: promo.code, perUserLimit, usedByUser },
        );
      }
    }

    // Atomic Redis Flash-Sale counter check
    const redisLock = await this.redis.tryAcquireFlashCounter(
      promo.code,
      Number(promo.usage_limit),
      Number(promo.used_count),
    );
    if (!redisLock.allowed) {
      throw new PaymentApiException(
        HttpStatus.CONFLICT,
        ErrorCode.PROMOTION_EXHAUSTED,
        `Mã khuyến mãi "${promo.code}" đã hết suất sử dụng. / Promotion usage limit exhausted.`,
        { voucherCode: promo.code, usageLimit: Number(promo.usage_limit) },
      );
    }

    const redemptionId = randomUUID();
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    const lockDiscountVnd = Math.max(0, Math.round(input.discountVnd ?? 0));

    let shouldReleaseRedis = false;
    try {
      const txResult = await this.db.transaction(async (tx) => {
        // Lock the promotion row FIRST so idempotency, per_user_limit, usage_limit,
        // and budget_cap checks serialize strictly under READ COMMITTED.
        const lockedPromoRes = await tx.query<PromotionRow>(
          `
          SELECT * FROM promotions
          WHERE id = $1
          FOR UPDATE
          `,
          [promo.id],
        );
        const lockedPromo = lockedPromoRes.rows[0];
        if (!lockedPromo || lockedPromo.status !== PromoStatus.ACTIVE) {
          throw new PaymentApiException(
            HttpStatus.BAD_REQUEST,
            ErrorCode.PROMOTION_INVALID,
            `Mã khuyến mãi "${promo.code}" không còn hiệu lực. / Promotion is no longer active.`,
          );
        }

        // Authoritative idempotency check INSIDE transaction after acquiring promotion lock
        const existingTxRes = await tx.query<RedemptionRow>(
          `
          SELECT id, promotion_id, user_id, order_id, status, expires_at, pool_code
          FROM voucher_redemptions
          WHERE promotion_id = $1 AND order_id = $2 AND status IN ('LOCKED', 'REDEEMED')
          LIMIT 1
          `,
          [lockedPromo.id, input.orderId],
        );
        const existingTx = existingTxRes.rows[0];
        if (existingTx) {
          shouldReleaseRedis = true;
          return {
            redemptionId: existingTx.id,
            promotionId: existingTx.promotion_id,
            voucherCode: lockedPromo.code,
            poolCode: existingTx.pool_code ?? poolRow?.code ?? null,
            orderId: existingTx.order_id,
            status: existingTx.status as 'LOCKED' | 'REDEEMED',
            expiresAt: toIso(existingTx.expires_at),
            idempotentReplay: true,
          };
        }

        // Re-verify per_user_limit inside transaction AFTER locking promotion row
        const lockedPerUserLimit = Number(lockedPromo.per_user_limit ?? perUserLimit);
        if (lockedPerUserLimit > 0 && normalizedUserId) {
          const usedByUserTx = await this.countUserRedemptions(
            tx,
            lockedPromo.id,
            normalizedUserId,
            input.orderId,
          );
          if (usedByUserTx >= lockedPerUserLimit) {
            throw new PaymentApiException(
              HttpStatus.CONFLICT,
              ErrorCode.PROMOTION_EXHAUSTED,
              `Bạn đã sử dụng mã "${lockedPromo.code}" đạt giới hạn (${usedByUserTx}/${lockedPerUserLimit} lượt/tài khoản). / Per-user promotion limit reached.`,
              { voucherCode: lockedPromo.code, perUserLimit: lockedPerUserLimit, usedByUser: usedByUserTx },
            );
          }
        }

        // Atomically lock single-use voucher_code_pools row if applicable
        if (poolRow) {
          const poolUpd = await tx.query<{ id: string }>(
            `
            UPDATE voucher_code_pools
            SET status = 'LOCKED',
                redeemed_order_id = $2::uuid,
                redeemed_by_user_id = $3,
                redeemed_at = NOW()
            WHERE id = $1::uuid AND status = 'AVAILABLE'
            RETURNING id
            `,
            [poolRow.id, input.orderId, normalizedUserId],
          );
          if (poolUpd.rows.length === 0) {
            throw new PaymentApiException(
              HttpStatus.CONFLICT,
              ErrorCode.PROMOTION_EXHAUSTED,
              `Mã dùng một lần "${poolRow.code}" đã được sử dụng. / Single-use code already redeemed.`,
            );
          }
        }

        const updated = await tx.query<{ used_count: number }>(
          `
          UPDATE promotions
          SET
            used_count = used_count + 1,
            budget_spent_vnd = budget_spent_vnd + $2::bigint,
            updated_at = NOW()
          WHERE id = $1
            AND (usage_limit <= 0 OR used_count < usage_limit)
            AND (budget_cap_vnd <= 0 OR budget_spent_vnd + $2::bigint <= budget_cap_vnd)
          RETURNING used_count
          `,
          [lockedPromo.id, lockDiscountVnd],
        );
        if (updated.rows.length === 0) {
          throw new PaymentApiException(
            HttpStatus.CONFLICT,
            ErrorCode.PROMOTION_EXHAUSTED,
            `Mã khuyến mãi "${lockedPromo.code}" đã hết suất sử dụng hoặc hết ngân sách. / Promotion limit or budget exhausted.`,
            { voucherCode: lockedPromo.code, usageLimit: Number(lockedPromo.usage_limit) },
          );
        }

        await tx.query(
          `
          INSERT INTO voucher_redemptions (
            id, promotion_id, user_id, order_id, status, expires_at, discount_vnd, pool_code
          )
          VALUES ($1, $2, $3, $4, 'LOCKED', $5, $6::bigint, $7)
          `,
          [
            redemptionId,
            lockedPromo.id,
            normalizedUserId,
            input.orderId,
            expiresAt,
            lockDiscountVnd,
            poolRow?.code ?? null,
          ],
        );

        return {
          redemptionId,
          promotionId: lockedPromo.id,
          voucherCode: lockedPromo.code,
          poolCode: poolRow?.code ?? null,
          orderId: input.orderId,
          status: 'LOCKED' as const,
          expiresAt,
          idempotentReplay: false,
        };
      });

      if (shouldReleaseRedis && redisLock.available) {
        await this.redis.releaseFlashCounter(promo.code);
      }
      return txResult;
    } catch (error: unknown) {
      if (redisLock.available) {
        await this.redis.releaseFlashCounter(promo.code);
      }
      const pgCode =
        error && typeof error === 'object' && 'code' in error
          ? String((error as { code?: unknown }).code ?? '')
          : '';
      if (pgCode === '23505') {
        const dupRes = await this.db.query<RedemptionRow>(
          `
          SELECT id, promotion_id, user_id, order_id, status, expires_at, pool_code
          FROM voucher_redemptions
          WHERE promotion_id = $1 AND order_id = $2 AND status IN ('LOCKED', 'REDEEMED')
          LIMIT 1
          `,
          [promo.id, input.orderId],
        );
        const dup = dupRes.rows[0];
        if (dup) {
          return {
            redemptionId: dup.id,
            promotionId: dup.promotion_id,
            voucherCode: promo.code,
            poolCode: dup.pool_code ?? poolRow?.code ?? null,
            orderId: dup.order_id,
            status: dup.status as 'LOCKED' | 'REDEEMED',
            expiresAt: toIso(dup.expires_at),
            idempotentReplay: true,
          };
        }
      }
      throw error;
    }
  }

  async releasePromotion(rawBody: unknown): Promise<ReleasePromotionResult> {
    const parsed = ReleasePromotionDtoSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu hoàn trả mã khuyến mãi không hợp lệ. / Invalid promotion release payload.',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    if (!UUID_REGEX.test(input.orderId)) {
      return { orderId: input.orderId, releasedCount: 0, releasedCodes: [] };
    }

    const releasedCodes: string[] = [];

    await this.db.transaction(async (tx) => {
      const lockedRes = await tx.query<{
        id: string;
        promotion_id: string;
        code: string;
      }>(
        `
        SELECT r.id, r.promotion_id, p.code
        FROM voucher_redemptions r
        JOIN promotions p ON p.id = r.promotion_id
        WHERE r.order_id = $1 AND r.status IN ('LOCKED', 'REDEEMED')
        ORDER BY r.promotion_id ASC, r.id ASC
        `,
        [input.orderId],
      );

      const candidates = lockedRes.rows.filter((row) => {
        if (input.promotionId && row.promotion_id !== input.promotionId) {
          return false;
        }
        if (
          input.voucherCode &&
          row.code.toUpperCase() !== input.voucherCode.trim().toUpperCase()
        ) {
          return false;
        }
        return true;
      });

      const orderedPromoIds = Array.from(new Set(candidates.map((row) => row.promotion_id))).sort(
        (a, b) => (a < b ? -1 : a > b ? 1 : 0),
      );
      if (orderedPromoIds.length > 0) {
        // Lock promotions FIRST in deterministic promotion_id ASC order (matching lockPromotion)
        await tx.query(
          `
          SELECT id FROM promotions
          WHERE id = ANY($1::uuid[])
          ORDER BY id ASC
          FOR UPDATE
          `,
          [orderedPromoIds],
        );
      }

      for (const row of candidates) {
        const upd = await tx.query<{
          id: string;
          discount_vnd?: string | number | bigint | null;
          pool_code?: string | null;
        }>(
          `
          UPDATE voucher_redemptions
          SET status = 'RELEASED'
          WHERE id = $1 AND status IN ('LOCKED', 'REDEEMED')
          RETURNING id, discount_vnd, pool_code
          `,
          [row.id],
        );

        const releasedRow = upd.rows[0];
        if (releasedRow) {
          const refundBudget = Math.max(0, Number(releasedRow.discount_vnd ?? 0));
          await tx.query(
            `
            UPDATE promotions
            SET used_count = GREATEST(0, used_count - 1),
                budget_spent_vnd = GREATEST(0, budget_spent_vnd - $2::bigint),
                updated_at = NOW()
            WHERE id = $1
            `,
            [row.promotion_id, refundBudget],
          );
          if (releasedRow.pool_code) {
            await tx.query(
              `
              UPDATE voucher_code_pools
              SET status = 'AVAILABLE', redeemed_order_id = NULL, redeemed_by_user_id = NULL, redeemed_at = NULL
              WHERE UPPER(code) = $1 AND status IN ('LOCKED', 'REDEEMED')
              `,
              [releasedRow.pool_code.toUpperCase()],
            );
          }
          releasedCodes.push(row.code);
        }
      }
    });

    for (const code of releasedCodes) {
      await this.redis.releaseFlashCounter(code);
    }

    return {
      orderId: input.orderId,
      releasedCount: releasedCodes.length,
      releasedCodes,
    };
  }

  /**
   * Strictly creates a CLEARANCE_ODD_SIZE promotion locked to `status = 'NHAP_AI'`.
   * Never activates a campaign directly from AI Copilot without human approval.
   */
  async createAiClearanceDraft(rawBody: unknown): Promise<RichPromotionDto> {
    const parsed = ExtendedClearanceDraftSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu tạo nháp chiến dịch xả hàng lẻ size không hợp lệ. / Invalid clearance draft payload.',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    const normalizedCode = input.code.trim().toUpperCase();
    const id = randomUUID();
    const targetSizes =
      input.targetSizes && input.targetSizes.length > 0 ? input.targetSizes : ['XS', 'XL', 'XXL'];
    const startAt = input.startsAt ?? new Date().toISOString();
    const endAt =
      input.endsAt ?? new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

    const description = [input.description, input.rationale].filter(Boolean).join(' — ') || null;

    try {
      const inserted = await this.db.query<PromotionRow>(
        `
        INSERT INTO promotions (
          id, code, name, description, promo_type, discount_value,
          max_discount_vnd, min_order_vnd, target_sizes_jsonb,
          target_product_ids_jsonb, target_sku_codes_jsonb,
          bonus_tryon_credits, usage_limit, used_count, per_user_limit,
          status, created_by_actor_type, start_at, end_at
        )
        VALUES (
          $1, $2, $3, $4, 'CLEARANCE_ODD_SIZE', $5,
          $6, $7, $8::jsonb,
          $9::jsonb, $10::jsonb,
          0, $11, 0, 5,
          'NHAP_AI', 'AI_COPILOT', $12, $13
        )
        RETURNING *
        `,
        [
          id,
          normalizedCode,
          input.name,
          description,
          Math.round(input.discountPercent),
          input.maxDiscountVnd ?? 1_000_000,
          input.minOrderVnd ?? 0,
          JSON.stringify(targetSizes),
          JSON.stringify(input.targetProductIds),
          JSON.stringify(input.targetSkuCodes),
          input.maxUses,
          startAt,
          endAt,
        ],
      );

      const row = inserted.rows[0];
      if (!row) {
        throw new PaymentApiException(
          HttpStatus.INTERNAL_SERVER_ERROR,
          ErrorCode.INTERNAL_ERROR,
          'Failed to create AI clearance campaign draft.',
        );
      }

      await this.redis.clearPromotionCaches(normalizedCode);
      return this.mapPromotionRow(row);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes('unique') || msg.includes('duplicate')) {
        throw new PaymentApiException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Mã chiến dịch "${normalizedCode}" đã tồn tại. / Campaign code already exists.`,
          { code: normalizedCode },
        );
      }
      throw error;
    }
  }
}
