import { randomBytes, randomUUID } from 'node:crypto';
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
  AffiliateChannelType,
  AffiliateChannelTypeSchema,
  AffiliateCommissionStatus,
  AffiliateStatus,
  AffiliateStatusSchema,
  ErrorCode,
  EVENT_NAMES,
  toIso,
  toIsoNullable,
  TrackAttributionSchema,
  type AffiliateAttributionSource,
  type AffiliateCommissionDTO,
  type AttributionAnalyticsDTO,
  type AttributionChannelMetric,
  type KolAffiliateDTO,
  type PagePagination,
} from '@atelier/contracts';
import { insertOutboxEvent } from '@atelier/db-client';
import { createLogger } from '@atelier/observability';
import { PaymentApiException } from '../common/payment-api.exception';
import {
  PAYMENT_CONFIG_TOKEN,
  SERVICE_NAME,
  type PaymentPromoConfig,
} from '../config/env';
import { PaymentDbService } from '../db/payment-db.service';
import { getOrCreateKolPortalAndViewsService } from './kol-portal-and-views.service';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;

export type KolTierLevel = 'NANO' | 'MICRO' | 'MACRO' | 'AMBASSADOR';

export interface KolCommissionTierRule {
  minRevenueVnd: number;
  maxRevenueVnd?: number | null;
  rateBps: number;
  ratePct?: number;
  kpiBonusVnd: number;
  label?: string;
}

const KolTierLevelEnum = z.enum(['NANO', 'MICRO', 'MACRO', 'AMBASSADOR']);

const KolCommissionTierRuleSchema = z.object({
  minRevenueVnd: z.coerce.number().int().nonnegative(),
  maxRevenueVnd: z.coerce.number().int().nonnegative().nullable().optional(),
  rateBps: z.coerce.number().int().min(0).max(5000),
  ratePct: z.coerce.number().min(0).max(50).optional(),
  kpiBonusVnd: z.coerce.number().int().nonnegative().default(0),
  label: z.string().trim().max(64).optional(),
});

const CreateAffiliateInputSchema = z.object({
  userId: z.string().trim().min(1).max(128).nullable().optional(),
  code: z.string().trim().min(2).max(40),
  displayName: z.string().trim().min(2).max(255),
  email: z.string().trim().email().nullable().optional().or(z.literal('')),
  phone: z.string().trim().max(32).nullable().optional(),
  channelType: AffiliateChannelTypeSchema.default(AffiliateChannelType.TIKTOK),
  socialHandle: z.string().trim().max(160).nullable().optional(),
  tierLevel: KolTierLevelEnum.default('MICRO'),
  fixedCastingFeeVnd: z.coerce.number().int().nonnegative().default(0),
  commissionRateBps: z.coerce.number().int().min(0).max(5000).default(800),
  commissionTiersJsonb: z.array(KolCommissionTierRuleSchema).default([]),
  commissionTiers: z.array(KolCommissionTierRuleSchema).optional(),
  status: AffiliateStatusSchema.default(AffiliateStatus.ACTIVE),
  bankBin: z.string().trim().max(16).nullable().optional(),
  bankName: z.string().trim().max(120).nullable().optional(),
  payoutBankName: z.string().trim().max(120).nullable().optional(),
  bankAccountNo: z.string().trim().max(80).nullable().optional(),
  payoutBankAccount: z.string().trim().max(80).nullable().optional(),
  bankAccountHolder: z.string().trim().max(180).nullable().optional(),
  payoutAccountHolder: z.string().trim().max(180).nullable().optional(),
  taxCodeOrCccd: z.string().trim().max(32).nullable().optional(),
  pitWithholdingEnabled: z.boolean().default(true),
  notes: z.string().max(1000).nullable().optional(),
});

const UpdateAffiliateInputSchema = CreateAffiliateInputSchema.partial();

const RecordOrderItemSchema = z.object({
  orderItemId: z.string().trim().min(1).max(80),
  productId: z.string().trim().max(128).nullable().optional(),
  skuId: z.string().trim().max(128).nullable().optional(),
  skuCode: z.string().trim().max(64).nullable().optional(),
  productName: z.string().trim().max(255).nullable().optional(),
  categorySlug: z.string().trim().max(120).nullable().optional(),
  qty: z.coerce.number().int().positive(),
  unitPriceVnd: z.coerce.number().int().nonnegative().optional(),
});

const RecordOrderCommissionSchema = z
  .object({
    orderId: z.string().regex(UUID_REGEX, 'orderId phải là UUID hợp lệ.'),
    orderCode: z.string().trim().min(1).max(48),
    orderChannel: z.string().trim().max(32).nullable().optional(),
    affiliateCode: z.string().trim().max(40).nullable().optional(),
    voucherCode: z.string().trim().max(64).nullable().optional(),
    externalCreatorHandle: z.string().trim().max(160).nullable().optional(),
    buyerFingerprint: z.string().trim().max(128).nullable().optional(),
    items: z.array(RecordOrderItemSchema).max(200).optional(),
    campaignId: z.string().regex(UUID_REGEX).nullable().optional(),
    attributionSource: z
      .enum([
        'REF_LINK',
        'VOUCHER',
        'VOUCHER_CODE',
        'SHORTLINK_UTM',
        'MARKETPLACE_CREATOR',
        'TIKTOK_CREATOR',
        'SHOPEE_AFFILIATE',
      ])
      .default('REF_LINK'),
    customerId: z.string().trim().max(128).nullable().optional(),
    customerEmail: z.string().trim().email().nullable().optional().or(z.literal('')),
    netOrderBasisVnd: z.coerce.number().int().nonnegative(),
    utmSource: z.string().trim().max(80).nullable().optional(),
    utmMedium: z.string().trim().max(80).nullable().optional(),
    utmCampaign: z.string().trim().max(120).nullable().optional(),
    utmContent: z.string().trim().max(120).nullable().optional(),
    orderCreatedAt: z.string().optional(),
  })
  .refine(
    (v) =>
      Boolean(
        v.affiliateCode?.trim() || v.voucherCode?.trim() || v.externalCreatorHandle?.trim(),
      ),
    {
      message:
        'Cần cung cấp ít nhất một trong các trường affiliateCode, voucherCode hoặc externalCreatorHandle.',
    },
  );

const OrderDeliveredCommissionSchema = z
  .object({
    orderId: z.string().regex(UUID_REGEX).optional(),
    orderCode: z.string().trim().min(1).max(32).optional(),
    deliveredAt: z.string().optional(),
  })
  .refine((v) => Boolean(v.orderId || v.orderCode), {
    message: 'Cần cung cấp orderId hoặc orderCode.',
  });

const ClawbackRmaItemSchema = z.object({
  orderItemId: z.string().trim().max(80).optional(),
  productId: z.string().trim().max(128).nullable().optional(),
  skuId: z.string().trim().max(128).nullable().optional(),
  skuCode: z.string().trim().max(64).nullable().optional(),
  returnedQty: z.coerce.number().int().positive(),
});

const ClawbackRmaSchema = z
  .object({
    orderId: z.string().regex(UUID_REGEX).optional(),
    orderCode: z.string().trim().min(1).max(48).optional(),
    rmaId: z.string().trim().min(1).max(128).nullable().optional(),
    refundAmountVnd: z.coerce.number().int().nonnegative(),
    isFullRefund: z.boolean().optional(),
    items: z.array(ClawbackRmaItemSchema).max(200).optional(),
    reason: z.string().trim().max(500).nullable().optional(),
    eventId: z.string().trim().max(160).optional(),
  })
  .refine((v) => Boolean(v.orderId || v.orderCode), {
    message: 'Cần cung cấp orderId hoặc orderCode.',
  });

const CancelOrderCommissionSchema = z
  .object({
    orderId: z.string().regex(UUID_REGEX).optional(),
    orderCode: z.string().trim().min(1).max(32).optional(),
    reason: z.string().trim().max(500).nullable().optional(),
  })
  .refine((v) => Boolean(v.orderId || v.orderCode), {
    message: 'Cần cung cấp orderId hoặc orderCode.',
  });

const PayoutRequestSchema = z
  .object({
    commissionIds: z.array(z.string().regex(UUID_REGEX)).min(1).max(500).optional(),
    affiliateId: z.string().regex(UUID_REGEX).optional(),
    payoutBatchRef: z.string().trim().min(2).max(120).optional(),
    note: z.string().max(500).optional(),
  })
  .refine((v) => Boolean((v.commissionIds && v.commissionIds.length > 0) || v.affiliateId), {
    message: 'Cần chọn ít nhất 1 dòng hoa hồng APPROVED hoặc affiliateId để thanh toán.',
  });

interface KolAffiliateRow {
  id: string;
  code: string;
  display_name: string;
  email: string | null;
  phone: string | null;
  user_id: string | null;
  channel_type: AffiliateChannelType;
  social_handle: string | null;
  tier_level?: KolTierLevel | null;
  fixed_casting_fee_vnd?: string | number | bigint | null;
  commission_rate_bps: number;
  commission_tiers_jsonb?: KolCommissionTierRule[] | string | null;
  status: AffiliateStatus;
  bank_bin?: string | null;
  payout_bank_name: string | null;
  payout_bank_account: string | null;
  payout_account_holder: string | null;
  tax_code_or_cccd?: string | null;
  pit_withholding_enabled?: boolean | null;
  vip_diamond_granted?: boolean | null;
  notes: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  total_clicks?: string | number | bigint;
  total_orders?: string | number | bigint;
  total_net_revenue_vnd?: string | number | bigint;
  total_commission_vnd?: string | number | bigint;
  pending_commission_vnd?: string | number | bigint;
  approved_commission_vnd?: string | number | bigint;
  paid_commission_vnd?: string | number | bigint;
  clawback_vnd?: string | number | bigint;
}

interface CommissionLedgerRow {
  id: string;
  affiliate_id: string;
  affiliate_code: string;
  affiliate_name?: string | null;
  order_id: string;
  order_code: string;
  campaign_id?: string | null;
  customer_id: string | null;
  attribution_source?: string | null;
  applied_tier_label?: string | null;
  kpi_bonus_vnd?: string | number | bigint | null;
  settlement_id?: string | null;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  utm_content: string | null;
  net_order_basis_vnd: string | number | bigint;
  rma_clawback_basis_vnd: string | number | bigint;
  commission_rate_bps: number;
  original_commission_vnd: string | number | bigint;
  commission_vnd: string | number | bigint;
  clawback_vnd: string | number | bigint;
  status: AffiliateCommissionStatus;
  delivered_at: Date | string | null;
  unlock_after_at: Date | string | null;
  approved_at: Date | string | null;
  paid_at: Date | string | null;
  payout_batch_ref: string | null;
  rma_id: string | null;
  clawback_reason: string | null;
  clawback_events_jsonb: string[] | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface RichAffiliateCommissionDto extends AffiliateCommissionDTO {
  campaignId: string | null;
  attributionSource: AffiliateAttributionSource;
  appliedTierLabel: string | null;
  kpiBonusVnd: number;
  settlementId: string | null;
  originalCommissionVnd: number;
  commissionVnd: number;
  clawbackVnd: number;
  rmaClawbackBasisVnd: number;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  utmContent: string | null;
  deliveredAt: string | null;
}

export interface RichKolAffiliateDto extends KolAffiliateDTO {
  tierLevel: KolTierLevel;
  fixedCastingFeeVnd: number;
  commissionTiersJsonb: KolCommissionTierRule[];
  bankBin: string | null;
  taxCodeOrCccd: string | null;
  pitWithholdingEnabled: boolean;
  diamondPerkGranted: boolean;
  pendingCommissionVnd: number;
  clawbackVnd: number;
  notes: string | null;
}

export interface AffiliatePnlSummaryResult {
  affiliateCommissionVnd: number;
  pendingCommissionVnd: number;
  approvedCommissionVnd: number;
  paidCommissionVnd: number;
  clawbackVnd: number;
  dailyCommissionMap: Map<string, number>;
}

function parseStringArray(raw: string[] | string | null | undefined): string[] {
  if (Array.isArray(raw)) return raw.map((v) => String(v));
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

function parseCommissionTiers(
  raw: KolCommissionTierRule[] | string | null | undefined,
): KolCommissionTierRule[] {
  let list: unknown = raw;
  if (typeof raw === 'string') {
    try {
      list = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  const parsed: KolCommissionTierRule[] = [];
  for (const item of list) {
    const res = KolCommissionTierRuleSchema.safeParse(item);
    if (res.success) {
      parsed.push(res.data);
    }
  }
  return parsed.sort((a, b) => a.minRevenueVnd - b.minRevenueVnd);
}

export function resolveProgressiveKolTier(params: {
  baseRateBps: number;
  tiers: readonly KolCommissionTierRule[];
  cumulativeRevenueVnd: number;
}): {
  rateBps: number;
  appliedTierLabel: string | null;
  kpiBonusVnd: number;
} {
  if (!params.tiers || params.tiers.length === 0) {
    return { rateBps: params.baseRateBps, appliedTierLabel: null, kpiBonusVnd: 0 };
  }
  const sorted = [...params.tiers].sort((a, b) => a.minRevenueVnd - b.minRevenueVnd);
  let matched: KolCommissionTierRule | null = null;
  let totalKpiBonus = 0;
  for (const tier of sorted) {
    if (params.cumulativeRevenueVnd >= tier.minRevenueVnd) {
      matched = tier;
      if (tier.kpiBonusVnd && tier.kpiBonusVnd > 0) {
        totalKpiBonus = Math.max(totalKpiBonus, tier.kpiBonusVnd);
      }
    }
  }
  if (!matched) {
    return { rateBps: params.baseRateBps, appliedTierLabel: null, kpiBonusVnd: 0 };
  }
  return {
    rateBps: matched.rateBps,
    appliedTierLabel: matched.label ?? `Tier >= ${matched.minRevenueVnd.toLocaleString('en-US')} VND`,
    kpiBonusVnd: totalKpiBonus,
  };
}

@Injectable()
export class AffiliateAttributionService
  implements OnModuleInit, OnApplicationShutdown, OnModuleDestroy
{
  private readonly logger = createLogger(`${SERVICE_NAME}:affiliate-attribution`);
  private unlockTimer: ReturnType<typeof setInterval> | null = null;
  private unlockRunning = false;

  constructor(
    private readonly db: PaymentDbService,
    @Optional()
    @Inject(PAYMENT_CONFIG_TOKEN)
    private readonly config?: PaymentPromoConfig,
  ) {}

  onModuleInit(): void {
    if (this.config?.nodeEnv === 'test') {
      return;
    }
    this.unlockTimer = setInterval(() => {
      void this.runPeriodicUnlockSafe();
    }, 60_000);
    this.unlockTimer.unref?.();
  }

  onApplicationShutdown(): void {
    this.stopTimer();
  }

  onModuleDestroy(): void {
    this.stopTimer();
  }

  private stopTimer(): void {
    if (this.unlockTimer) {
      clearInterval(this.unlockTimer);
      this.unlockTimer = null;
    }
  }

  private async runPeriodicUnlockSafe(): Promise<void> {
    if (this.unlockRunning || !this.db.isReady()) {
      return;
    }
    this.unlockRunning = true;
    try {
      await this.unlockMaturedCommissions();
    } catch (error: unknown) {
      this.logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'Non-fatal error in periodic affiliate commission unlock job',
      );
    } finally {
      this.unlockRunning = false;
    }
  }

  private mapAffiliateRow(row: KolAffiliateRow): RichKolAffiliateDto {
    const rateBps = Number(row.commission_rate_bps ?? 0);
    const tiers = parseCommissionTiers(row.commission_tiers_jsonb);
    return {
      id: row.id,
      userId: row.user_id ?? null,
      code: row.code,
      displayName: row.display_name,
      email: row.email ?? null,
      phone: row.phone ?? null,
      channelType: row.channel_type,
      socialHandle: row.social_handle ?? null,
      tierLevel: row.tier_level ?? 'MICRO',
      fixedCastingFeeVnd: Number(row.fixed_casting_fee_vnd ?? 0),
      commissionRateBps: rateBps,
      commissionRatePct: Math.round(rateBps) / 100,
      commissionTiersJsonb: tiers,
      status: row.status,
      bankBin: row.bank_bin ?? null,
      bankName: row.payout_bank_name ?? null,
      bankAccountNo: row.payout_bank_account ?? null,
      bankAccountHolder: row.payout_account_holder ?? null,
      taxCodeOrCccd: row.tax_code_or_cccd ?? null,
      pitWithholdingEnabled: row.pit_withholding_enabled !== false,
      diamondPerkGranted: Boolean(row.vip_diamond_granted),
      totalClicks: Number(row.total_clicks ?? 0),
      totalOrders: Number(row.total_orders ?? 0),
      totalNetRevenueVnd: Number(row.total_net_revenue_vnd ?? 0),
      totalCommissionVnd: Number(row.total_commission_vnd ?? 0),
      pendingCommissionVnd: Number(row.pending_commission_vnd ?? 0),
      approvedCommissionVnd: Number(row.approved_commission_vnd ?? 0),
      paidCommissionVnd: Number(row.paid_commission_vnd ?? 0),
      clawbackVnd: Number(row.clawback_vnd ?? 0),
      notes: row.notes ?? null,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  private mapCommissionRow(row: CommissionLedgerRow): RichAffiliateCommissionDto {
    const originalCommissionVnd = Number(row.original_commission_vnd ?? 0);
    const commissionVnd = Number(row.commission_vnd ?? 0);
    const clawbackVnd = Number(row.clawback_vnd ?? 0);

    return {
      id: row.id,
      affiliateId: row.affiliate_id,
      affiliateCode: row.affiliate_code,
      affiliateName: row.affiliate_name ?? undefined,
      orderId: row.order_id,
      orderCode: row.order_code,
      campaignId: row.campaign_id ?? null,
      attributionSource: (row.attribution_source ?? 'REF_LINK') as AffiliateAttributionSource,
      appliedTierLabel: row.applied_tier_label ?? null,
      kpiBonusVnd: Number(row.kpi_bonus_vnd ?? 0),
      settlementId: row.settlement_id ?? null,
      customerId: row.customer_id ?? null,
      netOrderBasisVnd: Number(row.net_order_basis_vnd ?? 0),
      rmaClawbackBasisVnd: Number(row.rma_clawback_basis_vnd ?? 0),
      commissionRateBps: Number(row.commission_rate_bps ?? 0),
      originalCommissionVnd,
      commissionAmountVnd: originalCommissionVnd,
      commissionVnd,
      clawbackAmountVnd: clawbackVnd,
      clawbackVnd,
      netPayableCommissionVnd: commissionVnd,
      status: row.status,
      utmSource: row.utm_source ?? null,
      utmMedium: row.utm_medium ?? null,
      utmCampaign: row.utm_campaign ?? null,
      utmContent: row.utm_content ?? null,
      deliveredAt: toIsoNullable(row.delivered_at),
      unlockAfterAt: toIsoNullable(row.unlock_after_at),
      approvedAt: toIsoNullable(row.approved_at),
      paidAt: toIsoNullable(row.paid_at),
      payoutBatchRef: row.payout_batch_ref ?? null,
      rmaId: row.rma_id ?? null,
      note: row.clawback_reason ?? null,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  // ==========================================================================
  // 1. KOL / Affiliate CRUD
  // ==========================================================================

  async listAffiliates(rawQuery: Record<string, unknown> = {}): Promise<{
    items: RichKolAffiliateDto[];
    total: number;
  }> {
    const clauses: string[] = [];
    const params: unknown[] = [];

    const status = typeof rawQuery.status === 'string' ? rawQuery.status.trim().toUpperCase() : '';
    if (status && status !== 'ALL') {
      params.push(status);
      clauses.push(`a.status = $${params.length}`);
    }
    const channelType =
      typeof rawQuery.channelType === 'string' ? rawQuery.channelType.trim().toUpperCase() : '';
    if (channelType && channelType !== 'ALL') {
      params.push(channelType);
      clauses.push(`a.channel_type = $${params.length}`);
    }
    const q = typeof rawQuery.q === 'string' ? rawQuery.q.trim() : '';
    if (q) {
      params.push(`%${q}%`);
      clauses.push(
        `(a.code ILIKE $${params.length} OR a.display_name ILIKE $${params.length} OR COALESCE(a.social_handle, '') ILIKE $${params.length})`,
      );
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const res = await this.db.query<KolAffiliateRow>(
      `
      SELECT
        a.*,
        COALESCE(c.click_count, 0)::bigint AS total_clicks,
        COALESCE(l.order_count, 0)::bigint AS total_orders,
        COALESCE(l.net_revenue_vnd, 0)::bigint AS total_net_revenue_vnd,
        COALESCE(l.total_commission_vnd, 0)::bigint AS total_commission_vnd,
        COALESCE(l.pending_commission_vnd, 0)::bigint AS pending_commission_vnd,
        COALESCE(l.approved_commission_vnd, 0)::bigint AS approved_commission_vnd,
        COALESCE(l.paid_commission_vnd, 0)::bigint AS paid_commission_vnd,
        COALESCE(l.clawback_vnd, 0)::bigint AS clawback_vnd
      FROM kol_affiliates a
      LEFT JOIN (
        SELECT affiliate_id, COUNT(*)::bigint AS click_count
        FROM referral_clicks
        WHERE affiliate_id IS NOT NULL
        GROUP BY affiliate_id
      ) c ON c.affiliate_id = a.id
      LEFT JOIN (
        SELECT
          affiliate_id,
          COUNT(*) FILTER (WHERE status <> 'CANCELLED')::bigint AS order_count,
          COALESCE(SUM(GREATEST(0, net_order_basis_vnd - rma_clawback_basis_vnd)) FILTER (WHERE status <> 'CANCELLED'), 0)::bigint AS net_revenue_vnd,
          COALESCE(SUM(commission_vnd) FILTER (WHERE status <> 'CANCELLED'), 0)::bigint AS total_commission_vnd,
          COALESCE(SUM(commission_vnd) FILTER (WHERE status = 'PENDING'), 0)::bigint AS pending_commission_vnd,
          COALESCE(SUM(commission_vnd) FILTER (WHERE status = 'APPROVED'), 0)::bigint AS approved_commission_vnd,
          COALESCE(SUM(commission_vnd) FILTER (WHERE status = 'PAID'), 0)::bigint AS paid_commission_vnd,
          COALESCE(SUM(clawback_vnd), 0)::bigint AS clawback_vnd
        FROM affiliate_commission_ledger
        GROUP BY affiliate_id
      ) l ON l.affiliate_id = a.id
      ${whereSql}
      ORDER BY a.created_at DESC
      `,
      params,
    );

    const items = res.rows.map((r) => this.mapAffiliateRow(r));
    return { items, total: items.length };
  }

  async getAffiliateById(idOrCode: string): Promise<RichKolAffiliateDto> {
    const trimmed = idOrCode.trim();
    const res = UUID_REGEX.test(trimmed)
      ? await this.db.query<KolAffiliateRow>(
          `SELECT * FROM kol_affiliates WHERE id = $1::uuid LIMIT 1`,
          [trimmed],
        )
      : await this.db.query<KolAffiliateRow>(
          `SELECT * FROM kol_affiliates WHERE UPPER(code) = $1 LIMIT 1`,
          [trimmed.toUpperCase()],
        );
    if (!res.rows[0]) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đối tác KOL/Affiliate "${idOrCode}".`,
      );
    }
    return this.mapAffiliateRow(res.rows[0]);
  }

  async createAffiliate(rawBody: unknown): Promise<RichKolAffiliateDto> {
    const parsed = CreateAffiliateInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu tạo đối tác KOL/Affiliate không hợp lệ. / Invalid affiliate payload.',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    const code = input.code.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    if (code.length < 2) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Mã giới thiệu (code) phải gồm ít nhất 2 ký tự chữ/số.',
      );
    }

    const id = randomUUID();
    const email = input.email && input.email.trim().length > 0 ? input.email.trim() : null;
    const tiers = input.commissionTiers ?? input.commissionTiersJsonb ?? [];
    try {
      const res = await this.db.query<KolAffiliateRow>(
        `
        INSERT INTO kol_affiliates (
          id, code, display_name, email, phone, user_id,
          channel_type, social_handle, tier_level, fixed_casting_fee_vnd,
          commission_rate_bps, commission_tiers_jsonb, status,
          bank_bin, payout_bank_name, payout_bank_account, payout_account_holder,
          tax_code_or_cccd, pit_withholding_enabled, notes
        )
        VALUES (
          $1::uuid, $2, $3, $4, $5, $6,
          $7, $8, $9, $10::bigint,
          $11::int, $12::jsonb, $13,
          $14, $15, $16, $17,
          $18, $19, $20
        )
        RETURNING *
        `,
        [
          id,
          code,
          input.displayName,
          email,
          input.phone ?? null,
          input.userId ?? null,
          input.channelType,
          input.socialHandle ?? null,
          input.tierLevel,
          input.fixedCastingFeeVnd,
          input.commissionRateBps,
          JSON.stringify(tiers),
          input.status,
          input.bankBin ?? null,
          input.bankName ?? input.payoutBankName ?? null,
          input.bankAccountNo ?? input.payoutBankAccount ?? null,
          input.bankAccountHolder ?? input.payoutAccountHolder ?? null,
          input.taxCodeOrCccd ?? null,
          input.pitWithholdingEnabled,
          input.notes ?? null,
        ],
      );
      return this.mapAffiliateRow(res.rows[0]!);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes('unique') || msg.includes('duplicate')) {
        throw new PaymentApiException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Mã Affiliate "${code}" đã tồn tại. / Affiliate code already exists.`,
          { code },
        );
      }
      throw error;
    }
  }

  async updateAffiliate(idOrCode: string, rawBody: unknown): Promise<RichKolAffiliateDto> {
    const parsed = UpdateAffiliateInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu cập nhật đối tác KOL/Affiliate không hợp lệ.',
        { issues: parsed.error.issues },
      );
    }

    const existing = await this.getAffiliateById(idOrCode);
    const input = parsed.data;
    const nextCode = input.code
      ? input.code.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '')
      : existing.code;
    const nextEmail =
      input.email !== undefined
        ? input.email && input.email.trim().length > 0
          ? input.email.trim()
          : null
        : existing.email;

    const nextTiers =
      input.commissionTiers !== undefined
        ? input.commissionTiers
        : input.commissionTiersJsonb !== undefined
          ? input.commissionTiersJsonb
          : existing.commissionTiersJsonb;

    const res = await this.db.query<KolAffiliateRow>(
      `
      UPDATE kol_affiliates
      SET
        code = $2,
        display_name = $3,
        email = $4,
        phone = $5,
        user_id = $6,
        channel_type = $7,
        social_handle = $8,
        tier_level = $9,
        fixed_casting_fee_vnd = $10::bigint,
        commission_rate_bps = $11::int,
        commission_tiers_jsonb = $12::jsonb,
        status = $13,
        bank_bin = $14,
        payout_bank_name = $15,
        payout_bank_account = $16,
        payout_account_holder = $17,
        tax_code_or_cccd = $18,
        pit_withholding_enabled = $19,
        notes = $20,
        updated_at = NOW()
      WHERE id = $1::uuid
      RETURNING *
      `,
      [
        existing.id,
        nextCode,
        input.displayName ?? existing.displayName,
        nextEmail,
        input.phone !== undefined ? input.phone : existing.phone,
        input.userId !== undefined ? input.userId : existing.userId,
        input.channelType ?? existing.channelType,
        input.socialHandle !== undefined ? input.socialHandle : existing.socialHandle,
        input.tierLevel ?? existing.tierLevel,
        input.fixedCastingFeeVnd !== undefined
          ? input.fixedCastingFeeVnd
          : existing.fixedCastingFeeVnd,
        input.commissionRateBps ?? existing.commissionRateBps,
        JSON.stringify(nextTiers),
        input.status ?? existing.status,
        input.bankBin !== undefined ? input.bankBin : existing.bankBin,
        input.bankName !== undefined
          ? input.bankName
          : input.payoutBankName !== undefined
            ? input.payoutBankName
            : existing.bankName,
        input.bankAccountNo !== undefined
          ? input.bankAccountNo
          : input.payoutBankAccount !== undefined
            ? input.payoutBankAccount
            : existing.bankAccountNo,
        input.bankAccountHolder !== undefined
          ? input.bankAccountHolder
          : input.payoutAccountHolder !== undefined
            ? input.payoutAccountHolder
            : existing.bankAccountHolder,
        input.taxCodeOrCccd !== undefined ? input.taxCodeOrCccd : existing.taxCodeOrCccd,
        input.pitWithholdingEnabled !== undefined
          ? input.pitWithholdingEnabled
          : existing.pitWithholdingEnabled,
        input.notes !== undefined ? input.notes : existing.notes,
      ],
    );
    return this.mapAffiliateRow(res.rows[0]!);
  }

  // ==========================================================================
  // 2. Attribution Click Tracking (`POST /v1/attribution/track`)
  // ==========================================================================

  async trackAttribution(
    rawBody: unknown,
    userAgent?: string | null,
    userId?: string | null,
  ): Promise<{
    tracked: true;
    clickId: string;
    affiliateId: string | null;
    affiliateCode: string | null;
    referralCode: string | null;
    utmSource: string | null;
    utmMedium: string | null;
    utmCampaign: string | null;
    utmContent: string | null;
    landingPath: string | null;
    clickedAt: string;
  }> {
    const parsed = TrackAttributionSchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu ghi nhận UTM/Affiliate attribution không hợp lệ.',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    const rawCode = (input.affiliateCode || input.referralCode || '').trim().toUpperCase() || null;
    let affiliateId: string | null = null;
    let resolvedAffiliateCode: string | null = input.affiliateCode?.trim().toUpperCase() || null;

    if (rawCode) {
      const affRes = await this.db.query<{ id: string; code: string }>(
        `SELECT id, code FROM kol_affiliates WHERE UPPER(code) = $1 LIMIT 1`,
        [rawCode],
      );
      if (affRes.rows[0]) {
        affiliateId = affRes.rows[0].id;
        resolvedAffiliateCode = affRes.rows[0].code;
      }
    }

    const clickId = randomUUID();
    const res = await this.db.query<{ clicked_at: Date | string }>(
      `
      INSERT INTO referral_clicks (
        id, affiliate_id, affiliate_code, referral_code,
        utm_source, utm_medium, utm_campaign, utm_content,
        landing_path, visitor_hash, user_id, user_agent
      )
      VALUES (
        $1::uuid, $2::uuid, $3, $4,
        $5, $6, $7, $8,
        $9, $10, $11, $12
      )
      RETURNING clicked_at
      `,
      [
        clickId,
        affiliateId,
        resolvedAffiliateCode,
        input.referralCode?.trim().toUpperCase() || null,
        input.utmSource?.trim() || null,
        input.utmMedium?.trim() || null,
        input.utmCampaign?.trim() || null,
        input.utmContent?.trim() || null,
        input.landingPath?.trim() || null,
        input.visitorHash?.trim() || null,
        userId?.trim() || null,
        userAgent?.slice(0, 500) || null,
      ],
    );

    return {
      tracked: true,
      clickId,
      affiliateId,
      affiliateCode: resolvedAffiliateCode,
      referralCode: input.referralCode?.trim().toUpperCase() || null,
      utmSource: input.utmSource?.trim() || null,
      utmMedium: input.utmMedium?.trim() || null,
      utmCampaign: input.utmCampaign?.trim() || null,
      utmContent: input.utmContent?.trim() || null,
      landingPath: input.landingPath?.trim() || null,
      clickedAt: toIso(res.rows[0]?.clicked_at),
    };
  }

  // ==========================================================================
  // 3. Commission Lifecycle (Record -> Delivered +14d -> Unlock -> Clawback/Cancel)
  // ==========================================================================

  async recordOrderCommission(rawBody: unknown): Promise<{
    recorded: boolean;
    blocked: boolean;
    idempotentReplay: boolean;
    reason?: string;
    message?: string;
    commission: RichAffiliateCommissionDto | null;
  }> {
    const parsed = RecordOrderCommissionSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu ghi nhận hoa hồng đơn hàng không hợp lệ.',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    if (input.orderChannel && input.orderChannel.trim().toUpperCase() === 'KOL_SEEDING') {
      return {
        recorded: false,
        blocked: true,
        idempotentReplay: false,
        reason: 'KOL_SEEDING_EXCLUDED_FROM_GMV',
        message:
          'Đơn tặng mẫu KOL_SEEDING (0₫) không tính vào doanh thu GMV hoặc hoa hồng bán hàng.',
        commission: null,
      };
    }

    const portalViews = getOrCreateKolPortalAndViewsService(this.db, this.config);
    let affiliate: KolAffiliateRow | undefined;
    let resolvedAttributionSource = input.attributionSource;

    if (input.affiliateCode?.trim()) {
      const normalizedCode = input.affiliateCode.trim().toUpperCase();
      const affRes = await this.db.query<KolAffiliateRow>(
        `SELECT * FROM kol_affiliates WHERE UPPER(code) = $1 LIMIT 1`,
        [normalizedCode],
      );
      affiliate = affRes.rows[0];
    }

    if (!affiliate && input.voucherCode?.trim()) {
      const voucherNorm = input.voucherCode.trim().toUpperCase();
      const voucherRes = await this.db.query<KolAffiliateRow>(
        `
        SELECT a.*
        FROM promotions p
        JOIN kol_affiliates a
          ON (a.id = p.linked_affiliate_id OR UPPER(a.code) = UPPER(COALESCE(p.affiliate_code, '')))
        WHERE UPPER(p.code) = $1
        LIMIT 1
        `,
        [voucherNorm],
      );
      if (voucherRes.rows[0]) {
        affiliate = voucherRes.rows[0];
        resolvedAttributionSource = 'VOUCHER_CODE';
      }
    }

    if (!affiliate && input.externalCreatorHandle?.trim()) {
      const cleanHandle = input.externalCreatorHandle.trim().replace(/^@+/, '').toLowerCase();
      if (cleanHandle) {
        const handleRes = await this.db.query<KolAffiliateRow>(
          `
          SELECT * FROM kol_affiliates
          WHERE LOWER(REPLACE(COALESCE(social_handle, ''), '@', '')) = $1
             OR LOWER(code) = $1
          LIMIT 1
          `,
          [cleanHandle],
        );
        if (handleRes.rows[0]) {
          affiliate = handleRes.rows[0];
          resolvedAttributionSource = 'MARKETPLACE_CREATOR';
        }
      }
    }

    if (!affiliate || affiliate.status !== AffiliateStatus.ACTIVE) {
      const attemptedRef =
        input.affiliateCode?.trim() ||
        input.voucherCode?.trim() ||
        input.externalCreatorHandle?.trim() ||
        '';
      return {
        recorded: false,
        blocked: false,
        idempotentReplay: false,
        reason: 'AFFILIATE_NOT_ACTIVE',
        message: `Mã KOL/Affiliate "${attemptedRef}" không tồn tại hoặc đang tạm ngưng.`,
        commission: null,
      };
    }

    // STRICT SELF-REFERRAL GUARD: block when affiliate.user_id === customerId (or email match)
    const affUserId = affiliate.user_id?.trim().toLowerCase() || '';
    const custId = input.customerId?.trim().toLowerCase() || '';
    const affEmail = affiliate.email?.trim().toLowerCase() || '';
    const custEmail = input.customerEmail?.trim().toLowerCase() || '';

    if ((affUserId && custId && affUserId === custId) || (affEmail && custEmail && affEmail === custEmail)) {
      return {
        recorded: false,
        blocked: true,
        idempotentReplay: false,
        reason: 'SELF_REFERRAL_BLOCKED',
        message:
          'Từ chối ghi nhận hoa hồng do phát hiện tự giới thiệu đơn hàng của chính mình (self-referral blocked).',
        commission: null,
      };
    }

    const netOrderBasisVnd = Math.max(0, Math.round(input.netOrderBasisVnd));
    const tiers = parseCommissionTiers(affiliate.commission_tiers_jsonb);
    let commissionRateBps = Number(affiliate.commission_rate_bps ?? 0);
    let appliedTierLabel: string | null = null;

    if (tiers.length > 0) {
      const cumRes = await this.db.query<{ cum_rev: string | number | bigint }>(
        `
        SELECT COALESCE(SUM(GREATEST(0, net_order_basis_vnd - rma_clawback_basis_vnd)), 0)::bigint AS cum_rev
        FROM affiliate_commission_ledger
        WHERE affiliate_id = $1::uuid
          AND status IN ('PENDING', 'APPROVED', 'PAID')
        `,
        [affiliate.id],
      );
      const cumulativeRevenueVnd = Number(cumRes.rows[0]?.cum_rev ?? 0) + netOrderBasisVnd;
      const tierEval = resolveProgressiveKolTier({
        baseRateBps: commissionRateBps,
        tiers,
        cumulativeRevenueVnd,
      });
      commissionRateBps = tierEval.rateBps;
      appliedTierLabel = tierEval.appliedTierLabel;
    }

    const commissionVnd = Math.round((netOrderBasisVnd * commissionRateBps) / 10_000);

    return this.db.transaction(async (tx) => {
      const existingRes = await tx.query<CommissionLedgerRow>(
        `
        SELECT l.*, a.display_name AS affiliate_name
        FROM affiliate_commission_ledger l
        JOIN kol_affiliates a ON a.id = l.affiliate_id
        WHERE l.affiliate_id = $1::uuid AND l.order_id = $2::uuid
        LIMIT 1
        `,
        [affiliate.id, input.orderId],
      );
      if (existingRes.rows[0]) {
        if (input.items && input.items.length > 0) {
          await portalViews.recordAttributedOrderItems(
            {
              affiliateId: affiliate.id,
              affiliateCode: affiliate.code,
              orderId: input.orderId,
              orderCode: input.orderCode,
              orderChannel: input.orderChannel,
              attributionSource: resolvedAttributionSource,
              buyerFingerprint: input.buyerFingerprint,
              items: input.items,
            },
            tx,
          );
        }
        return {
          recorded: true,
          blocked: false,
          idempotentReplay: true,
          commission: this.mapCommissionRow(existingRes.rows[0]),
        };
      }

      const ledgerId = randomUUID();
      const inserted = await tx.query<CommissionLedgerRow>(
        `
        INSERT INTO affiliate_commission_ledger (
          id, affiliate_id, affiliate_code, order_id, order_code, campaign_id, customer_id,
          attribution_source, applied_tier_label,
          utm_source, utm_medium, utm_campaign, utm_content,
          net_order_basis_vnd, rma_clawback_basis_vnd, commission_rate_bps,
          original_commission_vnd, commission_vnd, clawback_vnd, status
        )
        VALUES (
          $1::uuid, $2::uuid, $3, $4::uuid, $5, $6::uuid, $7,
          $8, $9,
          $10, $11, $12, $13,
          $14::bigint, 0, $15::int,
          $16::bigint, $16::bigint, 0, 'PENDING'
        )
        RETURNING *
        `,
        [
          ledgerId,
          affiliate.id,
          affiliate.code,
          input.orderId,
          input.orderCode.slice(0, 32),
          input.campaignId ?? null,
          input.customerId?.trim() || null,
          resolvedAttributionSource,
          appliedTierLabel,
          input.utmSource?.trim() || null,
          input.utmMedium?.trim() || null,
          input.utmCampaign?.trim() || null,
          input.utmContent?.trim() || null,
          netOrderBasisVnd,
          commissionRateBps,
          commissionVnd,
        ],
      );

      if (input.items && input.items.length > 0) {
        await portalViews.recordAttributedOrderItems(
          {
            affiliateId: affiliate.id,
            affiliateCode: affiliate.code,
            orderId: input.orderId,
            orderCode: input.orderCode,
            orderChannel: input.orderChannel,
            attributionSource: resolvedAttributionSource,
            buyerFingerprint: input.buyerFingerprint,
            items: input.items,
          },
          tx,
        );
      }

      await insertOutboxEvent(tx, {
        eventId: `affiliate.commission.recorded:${ledgerId}`,
        eventType: EVENT_NAMES.AFFILIATE_COMMISSION_RECORDED,
        routingKey: EVENT_NAMES.AFFILIATE_COMMISSION_RECORDED,
        aggregateType: 'affiliate_commission',
        aggregateId: ledgerId,
        correlationId: `affiliate-order-${input.orderCode}`,
        payload: {
          commissionId: ledgerId,
          affiliateId: affiliate.id,
          affiliateCode: affiliate.code,
          orderId: input.orderId,
          orderCode: input.orderCode,
          netOrderBasisVnd,
          commissionRateBps,
          commissionAmountVnd: commissionVnd,
          status: AffiliateCommissionStatus.PENDING,
          recordedAt: new Date().toISOString(),
        },
      });

      const row = { ...inserted.rows[0]!, affiliate_name: affiliate.display_name };
      return {
        recorded: true,
        blocked: false,
        idempotentReplay: false,
        commission: this.mapCommissionRow(row),
      };
    });
  }

  async markOrderDelivered(rawBody: unknown): Promise<{
    updatedCount: number;
    deliveredAt: string;
    unlockAfterAt: string;
    commissionIds: string[];
  }> {
    const parsed = OrderDeliveredCommissionSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu cập nhật thời điểm giao hàng cho hoa hồng không hợp lệ.',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    const deliveredDate = input.deliveredAt ? new Date(input.deliveredAt) : new Date();
    const deliveredMs = Number.isNaN(deliveredDate.getTime())
      ? Date.now()
      : deliveredDate.getTime();
    const deliveredIso = new Date(deliveredMs).toISOString();
    const unlockAfterIso = new Date(deliveredMs + FOURTEEN_DAYS_MS).toISOString();

    const res = input.orderId
      ? await this.db.query<{ id: string }>(
          `
          UPDATE affiliate_commission_ledger
          SET delivered_at = $2::timestamptz,
              unlock_after_at = $3::timestamptz,
              updated_at = NOW()
          WHERE order_id = $1::uuid
            AND status = 'PENDING'
          RETURNING id
          `,
          [input.orderId, deliveredIso, unlockAfterIso],
        )
      : await this.db.query<{ id: string }>(
          `
          UPDATE affiliate_commission_ledger
          SET delivered_at = $2::timestamptz,
              unlock_after_at = $3::timestamptz,
              updated_at = NOW()
          WHERE order_code = $1
            AND status = 'PENDING'
          RETURNING id
          `,
          [input.orderCode, deliveredIso, unlockAfterIso],
        );

    await getOrCreateKolPortalAndViewsService(this.db, this.config).onOrderDeliveredItems({
      orderId: input.orderId,
      orderCode: input.orderCode,
      deliveredAt: deliveredIso,
    });

    return {
      updatedCount: res.rows.length,
      deliveredAt: deliveredIso,
      unlockAfterAt: unlockAfterIso,
      commissionIds: res.rows.map((r) => r.id),
    };
  }

  async unlockMaturedCommissions(nowIsoOverride?: string): Promise<{
    unlockedCount: number;
    commissionIds: string[];
    evaluatedAt: string;
  }> {
    const effective = nowIsoOverride ? new Date(nowIsoOverride) : new Date();
    const effectiveIso = Number.isNaN(effective.getTime())
      ? new Date().toISOString()
      : effective.toISOString();

    const res = await this.db.query<{ id: string }>(
      `
      UPDATE affiliate_commission_ledger
      SET status = 'APPROVED',
          approved_at = $1::timestamptz,
          updated_at = NOW()
      WHERE status = 'PENDING'
        AND unlock_after_at IS NOT NULL
        AND unlock_after_at <= $1::timestamptz
        AND rma_clawback_basis_vnd = 0
      RETURNING id
      `,
      [effectiveIso],
    );

    await getOrCreateKolPortalAndViewsService(this.db, this.config).reconcileKolKpiContracts({
      nowIso: effectiveIso,
    });

    return {
      unlockedCount: res.rows.length,
      commissionIds: res.rows.map((r) => r.id),
      evaluatedAt: effectiveIso,
    };
  }

  /**
   * Adjusts/claws back matching affiliate commission row to exact VND on partial or full RMA refund.
   * Transitions status -> `CLAWBACK_RMA` idempotently (deduped by eventId / rmaId).
   */
  async clawbackForRmaRefund(rawBody: unknown): Promise<{
    updated: boolean;
    duplicate: boolean;
    commission: RichAffiliateCommissionDto | null;
  }> {
    const parsed = ClawbackRmaSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu khấu trừ hoa hồng RMA không hợp lệ.',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    const dedupeKey =
      input.eventId?.trim() ||
      (input.rmaId ? `rma:${input.rmaId.trim()}` : `refund:${input.refundAmountVnd}:${Date.now()}`);

    const txResult = await this.db.transaction(async (tx) => {
      const findRes = input.orderId
        ? await tx.query<CommissionLedgerRow>(
            `
            SELECT * FROM affiliate_commission_ledger
            WHERE order_id = $1::uuid
              AND status IN ('PENDING', 'APPROVED', 'PAID', 'CLAWBACK_RMA')
            LIMIT 1
            FOR UPDATE
            `,
            [input.orderId],
          )
        : await tx.query<CommissionLedgerRow>(
            `
            SELECT * FROM affiliate_commission_ledger
            WHERE order_code = $1
              AND status IN ('PENDING', 'APPROVED', 'PAID', 'CLAWBACK_RMA')
            LIMIT 1
            FOR UPDATE
            `,
            [input.orderCode],
          );

      const row = findRes.rows[0];
      if (!row) {
        return { updated: false, duplicate: false, commission: null };
      }

      const appliedEvents = parseStringArray(row.clawback_events_jsonb);
      if (appliedEvents.includes(dedupeKey)) {
        return {
          updated: false,
          duplicate: true,
          commission: this.mapCommissionRow(row),
        };
      }

      const netOrderBasisVnd = Number(row.net_order_basis_vnd ?? 0);
      const prevClawbackBasis = Number(row.rma_clawback_basis_vnd ?? 0);
      const nextClawbackBasis = input.isFullRefund
        ? netOrderBasisVnd
        : Math.min(netOrderBasisVnd, prevClawbackBasis + Math.max(0, input.refundAmountVnd));
      const remainingNetBasis = Math.max(0, netOrderBasisVnd - nextClawbackBasis);
      const originalComm = Number(row.original_commission_vnd ?? 0);
      const nextCommissionVnd = Math.round(
        (remainingNetBasis * Number(row.commission_rate_bps ?? 0)) / 10_000,
      );
      const nextClawbackVnd = Math.max(0, originalComm - nextCommissionVnd);
      const nextEvents = [...appliedEvents, dedupeKey];
      const validRmaId = input.rmaId && UUID_REGEX.test(input.rmaId) ? input.rmaId : null;

      const updatedRes = await tx.query<CommissionLedgerRow>(
        `
        UPDATE affiliate_commission_ledger
        SET
          status = 'CLAWBACK_RMA',
          rma_clawback_basis_vnd = $2::bigint,
          commission_vnd = $3::bigint,
          clawback_vnd = $4::bigint,
          rma_id = COALESCE($5::uuid, rma_id),
          clawback_reason = COALESCE($6, clawback_reason),
          clawback_events_jsonb = $7::jsonb,
          updated_at = NOW()
        WHERE id = $1::uuid
        RETURNING *
        `,
        [
          row.id,
          nextClawbackBasis,
          nextCommissionVnd,
          nextClawbackVnd,
          validRmaId,
          input.reason ?? 'Khấu trừ hoa hồng do hoàn trả đơn hàng (RMA)',
          JSON.stringify(nextEvents),
        ],
      );

      return {
        updated: true,
        duplicate: false,
        commission: this.mapCommissionRow(updatedRes.rows[0]!),
      };
    });

    if (!txResult.duplicate) {
      await getOrCreateKolPortalAndViewsService(this.db, this.config).onOrderRmaClawbackItems({
        orderId: input.orderId,
        orderCode: input.orderCode,
        isFullRefund: input.isFullRefund ?? true,
        items: input.items,
      });
    }

    return txResult;
  }

  async cancelOrderCommission(rawBody: unknown): Promise<{
    cancelledCount: number;
    commissionIds: string[];
  }> {
    const parsed = CancelOrderCommissionSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu hủy hoa hồng đơn hàng không hợp lệ.',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    const reason = input.reason?.trim() || 'Đơn hàng bị hủy trước khi hoàn tất';
    const res = input.orderId
      ? await this.db.query<{ id: string }>(
          `
          UPDATE affiliate_commission_ledger
          SET status = 'CANCELLED',
              commission_vnd = 0,
              clawback_vnd = original_commission_vnd,
              clawback_reason = $2,
              updated_at = NOW()
          WHERE order_id = $1::uuid
            AND status IN ('PENDING', 'APPROVED')
          RETURNING id
          `,
          [input.orderId, reason],
        )
      : await this.db.query<{ id: string }>(
          `
          UPDATE affiliate_commission_ledger
          SET status = 'CANCELLED',
              commission_vnd = 0,
              clawback_vnd = original_commission_vnd,
              clawback_reason = $2,
              updated_at = NOW()
          WHERE order_code = $1
            AND status IN ('PENDING', 'APPROVED')
          RETURNING id
          `,
          [input.orderCode, reason],
        );

    await getOrCreateKolPortalAndViewsService(this.db, this.config).onOrderCancelledItems({
      orderId: input.orderId,
      orderCode: input.orderCode,
    });

    return {
      cancelledCount: res.rows.length,
      commissionIds: res.rows.map((r) => r.id),
    };
  }

  // ==========================================================================
  // 4. Commission List, Payout Settlement & Attribution ROAS Analytics
  // ==========================================================================

  async listCommissions(rawQuery: Record<string, unknown> = {}): Promise<{
    items: RichAffiliateCommissionDto[];
    pagination: PagePagination;
    summary: {
      totalCount: number;
      pendingVnd: number;
      approvedVnd: number;
      paidVnd: number;
      clawbackVnd: number;
      netActiveVnd: number;
    };
  }> {
    const clauses: string[] = [];
    const params: unknown[] = [];

    const affiliateId =
      typeof rawQuery.affiliateId === 'string' && UUID_REGEX.test(rawQuery.affiliateId.trim())
        ? rawQuery.affiliateId.trim()
        : '';
    if (affiliateId) {
      params.push(affiliateId);
      clauses.push(`l.affiliate_id = $${params.length}::uuid`);
    }
    const affiliateCode =
      typeof rawQuery.affiliateCode === 'string' ? rawQuery.affiliateCode.trim().toUpperCase() : '';
    if (affiliateCode) {
      params.push(affiliateCode);
      clauses.push(`UPPER(l.affiliate_code) = $${params.length}`);
    }
    const status = typeof rawQuery.status === 'string' ? rawQuery.status.trim().toUpperCase() : '';
    if (status && status !== 'ALL') {
      params.push(status);
      clauses.push(`l.status = $${params.length}`);
    }
    const orderCode = typeof rawQuery.orderCode === 'string' ? rawQuery.orderCode.trim() : '';
    if (orderCode) {
      params.push(`%${orderCode}%`);
      clauses.push(`l.order_code ILIKE $${params.length}`);
    }
    const campaignId =
      typeof rawQuery.campaignId === 'string' && UUID_REGEX.test(rawQuery.campaignId.trim())
        ? rawQuery.campaignId.trim()
        : '';
    if (campaignId) {
      params.push(campaignId);
      clauses.push(`l.campaign_id = $${params.length}::uuid`);
    }

    const page = Math.max(1, Number(rawQuery.page ?? 1) || 1);
    const limit = Math.min(200, Math.max(1, Number(rawQuery.limit ?? 50) || 50));
    const offset = (page - 1) * limit;
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';

    const [countRes, rowsRes, summaryRes] = await Promise.all([
      this.db.query<{ total: string | number }>(
        `SELECT COUNT(*)::int AS total FROM affiliate_commission_ledger l ${whereSql}`,
        params,
      ),
      this.db.query<CommissionLedgerRow>(
        `
        SELECT l.*, a.display_name AS affiliate_name
        FROM affiliate_commission_ledger l
        JOIN kol_affiliates a ON a.id = l.affiliate_id
        ${whereSql}
        ORDER BY l.created_at DESC
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}
        `,
        [...params, limit, offset],
      ),
      this.db.query<{
        total_count: string | number;
        pending_vnd: string | number | bigint;
        approved_vnd: string | number | bigint;
        paid_vnd: string | number | bigint;
        clawback_vnd: string | number | bigint;
        net_active_vnd: string | number | bigint;
      }>(
        `
        SELECT
          COUNT(*)::int AS total_count,
          COALESCE(SUM(commission_vnd) FILTER (WHERE status = 'PENDING'), 0)::bigint AS pending_vnd,
          COALESCE(SUM(commission_vnd) FILTER (WHERE status = 'APPROVED'), 0)::bigint AS approved_vnd,
          COALESCE(SUM(commission_vnd) FILTER (WHERE status = 'PAID'), 0)::bigint AS paid_vnd,
          COALESCE(SUM(clawback_vnd), 0)::bigint AS clawback_vnd,
          COALESCE(SUM(commission_vnd) FILTER (WHERE status IN ('PENDING', 'APPROVED', 'PAID', 'CLAWBACK_RMA')), 0)::bigint AS net_active_vnd
        FROM affiliate_commission_ledger l
        ${whereSql}
        `,
        params,
      ),
    ]);

    const total = Number(countRes.rows[0]?.total ?? 0);
    const s = summaryRes.rows[0];
    return {
      items: rowsRes.rows.map((r) => this.mapCommissionRow(r)),
      pagination: {
        page,
        limit,
        total,
        totalPages: total === 0 ? 0 : Math.ceil(total / limit),
      },
      summary: {
        totalCount: Number(s?.total_count ?? 0),
        pendingVnd: Number(s?.pending_vnd ?? 0),
        approvedVnd: Number(s?.approved_vnd ?? 0),
        paidVnd: Number(s?.paid_vnd ?? 0),
        clawbackVnd: Number(s?.clawback_vnd ?? 0),
        netActiveVnd: Number(s?.net_active_vnd ?? 0),
      },
    };
  }

  async createPayout(rawBody: unknown): Promise<{
    payoutBatchRef: string;
    paidCount: number;
    totalPaidVnd: number;
    commissionIds: string[];
    paidAt: string;
  }> {
    const parsed = PayoutRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu thanh toán hoa hồng Affiliate không hợp lệ.',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    const payoutBatchRef =
      input.payoutBatchRef?.trim() ||
      `PAYOUT-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${randomBytes(3).toString('hex').toUpperCase()}`;

    return this.db.transaction(async (tx) => {
      let targetRows: CommissionLedgerRow[];
      if (input.commissionIds && input.commissionIds.length > 0) {
        const res = await tx.query<CommissionLedgerRow>(
          `
          SELECT * FROM affiliate_commission_ledger
          WHERE id = ANY($1::uuid[])
          FOR UPDATE
          `,
          [input.commissionIds],
        );
        targetRows = res.rows;
        const invalidRows = targetRows.filter((r) => r.status !== AffiliateCommissionStatus.APPROVED);
        if (invalidRows.length > 0) {
          throw new PaymentApiException(
            HttpStatus.CONFLICT,
            ErrorCode.CONFLICT,
            `Chỉ được chi trả các dòng hoa hồng đang ở trạng thái APPROVED (${invalidRows.length} dòng không hợp lệ).`,
          );
        }
      } else {
        const res = await tx.query<CommissionLedgerRow>(
          `
          SELECT * FROM affiliate_commission_ledger
          WHERE affiliate_id = $1::uuid AND status = 'APPROVED'
          FOR UPDATE
          `,
          [input.affiliateId],
        );
        targetRows = res.rows;
      }

      if (targetRows.length === 0) {
        throw new PaymentApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'Không tìm thấy dòng hoa hồng APPROVED nào để chi trả.',
        );
      }

      const ids = targetRows.map((r) => r.id);
      const paidAtIso = new Date().toISOString();
      await tx.query(
        `
        UPDATE affiliate_commission_ledger
        SET status = 'PAID',
            paid_at = $2::timestamptz,
            payout_batch_ref = $3,
            updated_at = NOW()
        WHERE id = ANY($1::uuid[]) AND status = 'APPROVED'
        `,
        [ids, paidAtIso, payoutBatchRef],
      );

      const totalPaidVnd = targetRows.reduce((sum, r) => sum + Number(r.commission_vnd ?? 0), 0);
      return {
        payoutBatchRef,
        paidCount: ids.length,
        totalPaidVnd,
        commissionIds: ids,
        paidAt: paidAtIso,
      };
    });
  }

  async getAttributionAnalytics(
    rawQuery: Record<string, unknown> = {},
  ): Promise<AttributionAnalyticsDTO> {
    const { dateFromIso, dateToIso } = this.resolveDateWindow(rawQuery);
    const clickClauses: string[] = [];
    const clickParams: unknown[] = [];
    const ledgerClauses: string[] = [`l.status <> 'CANCELLED'`];
    const ledgerParams: unknown[] = [];

    if (dateFromIso) {
      clickParams.push(dateFromIso);
      clickClauses.push(`clicked_at >= $${clickParams.length}::timestamptz`);
      ledgerParams.push(dateFromIso);
      ledgerClauses.push(`l.created_at >= $${ledgerParams.length}::timestamptz`);
    }
    if (dateToIso) {
      clickParams.push(dateToIso);
      clickClauses.push(`clicked_at <= $${clickParams.length}::timestamptz`);
      ledgerParams.push(dateToIso);
      ledgerClauses.push(`l.created_at <= $${ledgerParams.length}::timestamptz`);
    }

    const clickWhere = clickClauses.length > 0 ? `WHERE ${clickClauses.join(' AND ')}` : '';
    const ledgerWhere = `WHERE ${ledgerClauses.join(' AND ')}`;

    const [
      clicksBySourceRes,
      clicksByCampaignRes,
      clicksByKolRes,
      ledgerBySourceRes,
      ledgerByCampaignRes,
      ledgerByKolRes,
      campaignSpendRes,
    ] = await Promise.all([
      this.db.query<{ key: string; clicks: string | number }>(
        `
        SELECT COALESCE(NULLIF(BTRIM(utm_source), ''), 'direct') AS key, COUNT(*)::int AS clicks
        FROM referral_clicks
        ${clickWhere}
        GROUP BY 1
        `,
        clickParams,
      ),
      this.db.query<{ key: string; clicks: string | number }>(
        `
        SELECT COALESCE(NULLIF(BTRIM(utm_campaign), ''), 'untagged') AS key, COUNT(*)::int AS clicks
        FROM referral_clicks
        ${clickWhere}
        GROUP BY 1
        `,
        clickParams,
      ),
      this.db.query<{ key: string; clicks: string | number }>(
        `
        SELECT UPPER(COALESCE(NULLIF(BTRIM(affiliate_code), ''), NULLIF(BTRIM(referral_code), ''), 'UNKNOWN')) AS key, COUNT(*)::int AS clicks
        FROM referral_clicks
        ${clickWhere}
        GROUP BY 1
        `,
        clickParams,
      ),
      this.db.query<{
        key: string;
        orders: string | number;
        net_revenue_vnd: string | number | bigint;
        commission_vnd: string | number | bigint;
      }>(
        `
        SELECT
          COALESCE(NULLIF(BTRIM(l.utm_source), ''), 'direct') AS key,
          COUNT(*)::int AS orders,
          COALESCE(SUM(GREATEST(0, l.net_order_basis_vnd - l.rma_clawback_basis_vnd)), 0)::bigint AS net_revenue_vnd,
          COALESCE(SUM(l.commission_vnd), 0)::bigint AS commission_vnd
        FROM affiliate_commission_ledger l
        ${ledgerWhere}
        GROUP BY 1
        `,
        ledgerParams,
      ),
      this.db.query<{
        key: string;
        orders: string | number;
        net_revenue_vnd: string | number | bigint;
        commission_vnd: string | number | bigint;
      }>(
        `
        SELECT
          COALESCE(NULLIF(BTRIM(l.utm_campaign), ''), 'untagged') AS key,
          COUNT(*)::int AS orders,
          COALESCE(SUM(GREATEST(0, l.net_order_basis_vnd - l.rma_clawback_basis_vnd)), 0)::bigint AS net_revenue_vnd,
          COALESCE(SUM(l.commission_vnd), 0)::bigint AS commission_vnd
        FROM affiliate_commission_ledger l
        ${ledgerWhere}
        GROUP BY 1
        `,
        ledgerParams,
      ),
      this.db.query<{
        key: string;
        label: string;
        orders: string | number;
        net_revenue_vnd: string | number | bigint;
        commission_vnd: string | number | bigint;
      }>(
        `
        SELECT
          UPPER(l.affiliate_code) AS key,
          MAX(a.display_name) AS label,
          COUNT(*)::int AS orders,
          COALESCE(SUM(GREATEST(0, l.net_order_basis_vnd - l.rma_clawback_basis_vnd)), 0)::bigint AS net_revenue_vnd,
          COALESCE(SUM(l.commission_vnd), 0)::bigint AS commission_vnd
        FROM affiliate_commission_ledger l
        JOIN kol_affiliates a ON a.id = l.affiliate_id
        ${ledgerWhere}
        GROUP BY 1
        `,
        ledgerParams,
      ),
      this.db.query<{ total_spent: string | number | bigint }>(
        `SELECT COALESCE(SUM(spent_vnd), 0)::bigint AS total_spent FROM marketing_campaigns`,
      ),
    ]);

    const mergeMetrics = (
      clicksRows: Array<{ key: string; clicks: string | number }>,
      ledgerRows: Array<{
        key: string;
        label?: string;
        orders: string | number;
        net_revenue_vnd: string | number | bigint;
        commission_vnd: string | number | bigint;
      }>,
    ): AttributionChannelMetric[] => {
      const map = new Map<
        string,
        { key: string; label?: string; clicks: number; orders: number; netRevenueVnd: number; commissionVnd: number }
      >();
      for (const c of clicksRows) {
        map.set(c.key, {
          key: c.key,
          clicks: Number(c.clicks ?? 0),
          orders: 0,
          netRevenueVnd: 0,
          commissionVnd: 0,
        });
      }
      for (const l of ledgerRows) {
        const cur = map.get(l.key) ?? {
          key: l.key,
          clicks: 0,
          orders: 0,
          netRevenueVnd: 0,
          commissionVnd: 0,
        };
        cur.label = l.label ?? cur.label;
        cur.orders += Number(l.orders ?? 0);
        cur.netRevenueVnd += Number(l.net_revenue_vnd ?? 0);
        cur.commissionVnd += Number(l.commission_vnd ?? 0);
        map.set(l.key, cur);
      }

      return Array.from(map.values())
        .map((m) => ({
          key: m.key,
          ...(m.label ? { label: m.label } : {}),
          clicks: m.clicks,
          orders: m.orders,
          conversionRatePct:
            m.clicks > 0 ? Math.min(100, Math.round((m.orders / m.clicks) * 10000) / 100) : 0,
          netRevenueVnd: m.netRevenueVnd,
          commissionVnd: m.commissionVnd,
          spendVnd: m.commissionVnd,
          roas:
            m.commissionVnd > 0
              ? Math.round((m.netRevenueVnd / m.commissionVnd) * 100) / 100
              : null,
          cacVnd: m.orders > 0 ? Math.round(m.commissionVnd / m.orders) : null,
        }))
        .sort((a, b) => b.netRevenueVnd - a.netRevenueVnd || b.clicks - a.clicks);
    };

    const bySource = mergeMetrics(clicksBySourceRes.rows, ledgerBySourceRes.rows);
    const byCampaign = mergeMetrics(clicksByCampaignRes.rows, ledgerByCampaignRes.rows);
    const byKol = mergeMetrics(
      clicksByKolRes.rows.filter((r) => r.key !== 'UNKNOWN'),
      ledgerByKolRes.rows,
    );

    const totalClicks = clicksBySourceRes.rows.reduce((s, r) => s + Number(r.clicks ?? 0), 0);
    const totalAttributedOrders = ledgerBySourceRes.rows.reduce(
      (s, r) => s + Number(r.orders ?? 0),
      0,
    );
    const totalAttributedRevenueVnd = ledgerBySourceRes.rows.reduce(
      (s, r) => s + Number(r.net_revenue_vnd ?? 0),
      0,
    );
    const totalCommissionVnd = ledgerBySourceRes.rows.reduce(
      (s, r) => s + Number(r.commission_vnd ?? 0),
      0,
    );
    const campaignSpentVnd = Number(campaignSpendRes.rows[0]?.total_spent ?? 0);
    const totalMarketingSpendVnd = totalCommissionVnd + campaignSpentVnd;

    return {
      ...(dateFromIso ? { dateFrom: dateFromIso } : {}),
      ...(dateToIso ? { dateTo: dateToIso } : {}),
      totalClicks,
      totalAttributedOrders,
      totalAttributedRevenueVnd,
      totalCommissionVnd,
      totalMarketingSpendVnd,
      blendedRoas:
        totalMarketingSpendVnd > 0
          ? Math.round((totalAttributedRevenueVnd / totalMarketingSpendVnd) * 100) / 100
          : null,
      estimatedCacVnd:
        totalAttributedOrders > 0
          ? Math.round(totalMarketingSpendVnd / totalAttributedOrders)
          : null,
      bySource,
      byCampaign,
      byKol,
      generatedAt: new Date().toISOString(),
    };
  }

  /**
   * Pure SQL Affiliate Commission aggregate for Layer 4 Contribution Margin in P&L Waterfall.
   */
  async getAffiliatePnlSummary(rawQuery: Record<string, unknown> = {}): Promise<AffiliatePnlSummaryResult> {
    const { dateFromIso, dateToIso } = this.resolveDateWindow(rawQuery);
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (dateFromIso) {
      params.push(dateFromIso);
      clauses.push(`created_at >= $${params.length}::timestamptz`);
    }
    if (dateToIso) {
      params.push(dateToIso);
      clauses.push(`created_at <= $${params.length}::timestamptz`);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';

    const [sumRes, dailyRes] = await Promise.all([
      this.db.query<{
        affiliate_commission_vnd: string | number | bigint;
        pending_vnd: string | number | bigint;
        approved_vnd: string | number | bigint;
        paid_vnd: string | number | bigint;
        clawback_vnd: string | number | bigint;
      }>(
        `
        SELECT
          COALESCE(SUM(commission_vnd) FILTER (WHERE status IN ('PENDING', 'APPROVED', 'PAID', 'CLAWBACK_RMA')), 0)::bigint AS affiliate_commission_vnd,
          COALESCE(SUM(commission_vnd) FILTER (WHERE status = 'PENDING'), 0)::bigint AS pending_vnd,
          COALESCE(SUM(commission_vnd) FILTER (WHERE status = 'APPROVED'), 0)::bigint AS approved_vnd,
          COALESCE(SUM(commission_vnd) FILTER (WHERE status = 'PAID'), 0)::bigint AS paid_vnd,
          COALESCE(SUM(clawback_vnd), 0)::bigint AS clawback_vnd
        FROM affiliate_commission_ledger
        ${whereSql}
        `,
        params,
      ),
      this.db.query<{
        date: string;
        commission_vnd: string | number | bigint;
      }>(
        `
        SELECT
          TO_CHAR(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS date,
          COALESCE(SUM(commission_vnd) FILTER (WHERE status IN ('PENDING', 'APPROVED', 'PAID', 'CLAWBACK_RMA')), 0)::bigint AS commission_vnd
        FROM affiliate_commission_ledger
        ${whereSql}
        GROUP BY TO_CHAR(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')
        ORDER BY date ASC
        `,
        params,
      ),
    ]);

    const row = sumRes.rows[0];
    const dailyCommissionMap = new Map<string, number>();
    for (const d of dailyRes.rows) {
      dailyCommissionMap.set(d.date, Math.max(0, Number(d.commission_vnd ?? 0)));
    }

    return {
      affiliateCommissionVnd: Math.max(0, Number(row?.affiliate_commission_vnd ?? 0)),
      pendingCommissionVnd: Math.max(0, Number(row?.pending_vnd ?? 0)),
      approvedCommissionVnd: Math.max(0, Number(row?.approved_vnd ?? 0)),
      paidCommissionVnd: Math.max(0, Number(row?.paid_vnd ?? 0)),
      clawbackVnd: Math.max(0, Number(row?.clawback_vnd ?? 0)),
      dailyCommissionMap,
    };
  }

  private resolveDateWindow(rawQuery: Record<string, unknown>): {
    dateFromIso?: string;
    dateToIso?: string;
  } {
    let dateFromIso: string | undefined;
    let dateToIso: string | undefined;
    const rawFrom = typeof rawQuery.dateFrom === 'string' ? rawQuery.dateFrom.trim() : '';
    const rawTo = typeof rawQuery.dateTo === 'string' ? rawQuery.dateTo.trim() : '';
    const rawRange = typeof rawQuery.range === 'string' ? rawQuery.range.trim() : '';

    if (rawFrom) {
      const d = new Date(rawFrom);
      if (Number.isFinite(d.getTime())) dateFromIso = d.toISOString();
    }
    if (rawTo) {
      const d = /^\d{4}-\d{2}-\d{2}$/.test(rawTo)
        ? new Date(`${rawTo}T23:59:59.999Z`)
        : new Date(rawTo);
      if (Number.isFinite(d.getTime())) dateToIso = d.toISOString();
    }
    if (!dateFromIso && (rawRange === '7d' || rawRange === '30d' || rawRange === '90d')) {
      const days = rawRange === '7d' ? 7 : rawRange === '90d' ? 90 : 30;
      const now = new Date();
      dateFromIso = new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
      if (!dateToIso) dateToIso = now.toISOString();
    }
    return { dateFromIso, dateToIso };
  }
}
