import { randomBytes, randomUUID } from 'node:crypto';
import { HttpStatus, Inject, Injectable, Optional } from '@nestjs/common';
import { z } from 'zod';
import {
  ErrorCode,
  PromoStatus,
  PromoType,
  PromotionStackingGroup,
  toIso,
  toIsoNullable,
} from '@atelier/contracts';
import { PaymentApiException } from '../common/payment-api.exception';
import { PAYMENT_CONFIG_TOKEN, type PaymentPromoConfig } from '../config/env';
import { PaymentDbService } from '../db/payment-db.service';
import { resolveSePayBankMeta } from '../payments/adapters/sepay-banks';
import { buildVietQrPayload } from '../payments/payment-helpers';
import { PromotionsService, type RichPromotionDto } from '../promotions/promotions.service';
import {
  AffiliateAttributionService,
  resolveProgressiveKolTier,
  type RichKolAffiliateDto,
} from './affiliate-attribution.service';
import {
  CampaignsFlashSaleService,
  type FlashSaleEventDto,
  type MarketingCampaignAdminDto,
  type PromoBannerDto,
} from './campaigns-flash-sale.service';
import { HeroStageService, type HeroStageSlotDto } from './hero-stage.service';
import {
  getOrCreateKolPortalAndViewsService,
  type KolPortalAndViewsService,
} from './kol-portal-and-views.service';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const KOL_PIT_THRESHOLD_VND = 2_000_000;
export const KOL_PIT_TAX_RATE = 0.1;

export type KolDeliverableStatus = 'SENT_SAMPLE' | 'CONTENT_POSTED' | 'OVERDUE';
export type KolSettlementStatus = 'DRAFT' | 'APPROVED' | 'PAID';

const AssignKolToCampaignSchema = z.object({
  campaignId: z.string().regex(UUID_REGEX, 'campaignId phải là UUID hợp lệ.'),
  voucherCode: z.string().trim().min(3).max(40).optional(),
  createVoucher: z.boolean().default(true),
  discountType: z.enum(['PERCENT', 'FIXED']).default('PERCENT'),
  discountValue: z.coerce.number().int().positive().default(10),
  maxDiscountVnd: z.coerce.number().int().nonnegative().default(500_000),
  minOrderVnd: z.coerce.number().int().nonnegative().default(500_000),
  usageLimit: z.coerce.number().int().positive().default(500),
  perUserLimit: z.coerce.number().int().positive().default(1),
  castingFeeVnd: z.coerce.number().int().nonnegative().optional(),
  notes: z.string().max(500).nullable().optional(),
});

const SeedingItemInputSchema = z.object({
  skuId: z.string().trim().min(1).max(128),
  productId: z.string().trim().max(128).optional(),
  skuCode: z.string().trim().max(64).optional(),
  productName: z.string().trim().max(255).optional(),
  qty: z.coerce.number().int().positive().default(1),
  unitCostVnd: z.coerce.number().int().nonnegative().optional(),
});

const StructuredSeedingShippingAddressSchema = z.object({
  recipientName: z.string().trim().min(1).max(160).optional(),
  phone: z.string().trim().min(6).max(32).optional(),
  provinceCode: z.string().trim().max(32).optional(),
  provinceName: z.string().trim().min(1).max(120),
  districtCode: z.string().trim().max(32).optional(),
  districtName: z.string().trim().min(1).max(120),
  wardCode: z.string().trim().max(32).optional(),
  wardName: z.string().trim().min(1).max(120),
  streetLine: z.string().trim().min(1).max(255),
});

const CreateSeedingShipmentSchema = z.object({
  affiliateId: z.string().regex(UUID_REGEX, 'affiliateId phải là UUID hợp lệ.'),
  campaignId: z.string().regex(UUID_REGEX).nullable().optional(),
  items: z.array(SeedingItemInputSchema).min(1),
  recipientName: z.string().trim().min(1).max(255).optional(),
  recipientPhone: z.string().trim().min(6).max(32).optional(),
  shippingAddress: z.union([
    z.string().trim().min(3).max(500),
    StructuredSeedingShippingAddressSchema,
  ]),
  dueDate: z.string().nullable().optional(),
  notes: z.string().max(1000).nullable().optional(),
  /** Optional direct overrides when order-rma already created the order or in offline tests */
  orderId: z.string().regex(UUID_REGEX).nullable().optional(),
  orderCode: z.string().trim().max(64).nullable().optional(),
  seedingCogsVnd: z.coerce.number().int().nonnegative().optional(),
  skipOrderRmaCall: z.boolean().optional(),
});

function buildStructuredSeedingAddress(
  rawAddress: string | z.infer<typeof StructuredSeedingShippingAddressSchema>,
  recipientName: string,
  recipientPhone: string,
): {
  snapshot: {
    recipientName: string;
    phone: string;
    provinceCode?: string;
    provinceName: string;
    districtCode?: string;
    districtName: string;
    wardCode?: string;
    wardName: string;
    streetLine: string;
  };
  displayLine: string;
} {
  if (typeof rawAddress !== 'string') {
    const snapshot = {
      recipientName: rawAddress.recipientName?.trim() || recipientName,
      phone: rawAddress.phone?.trim() || recipientPhone,
      ...(rawAddress.provinceCode ? { provinceCode: rawAddress.provinceCode } : {}),
      provinceName: rawAddress.provinceName.trim(),
      ...(rawAddress.districtCode ? { districtCode: rawAddress.districtCode } : {}),
      districtName: rawAddress.districtName.trim(),
      ...(rawAddress.wardCode ? { wardCode: rawAddress.wardCode } : {}),
      wardName: rawAddress.wardName.trim(),
      streetLine: rawAddress.streetLine.trim(),
    };
    return {
      snapshot,
      displayLine: `${snapshot.streetLine}, ${snapshot.wardName}, ${snapshot.districtName}, ${snapshot.provinceName}`,
    };
  }
  const trimmed = rawAddress.trim();
  const parts = trimmed
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  const isHcm = /h[oồ]\s*ch[ií]\s*minh|\bhcm\b|s[aà]i\s*g[oò]n|\btp\.?\s*hcm\b/i.test(trimmed);
  const provinceName =
    parts.length >= 2
      ? parts[parts.length - 1]!
      : isHcm
        ? 'Thành phố Hồ Chí Minh'
        : 'Thành phố Hà Nội';
  const districtName =
    parts.length >= 3 ? parts[parts.length - 2]! : isHcm ? 'Quận 1' : 'Quận Ba Đình';
  const wardName =
    parts.length >= 4 ? parts[parts.length - 3]! : isHcm ? 'Phường Bến Nghé' : 'Phường Quán Thánh';
  const streetLine =
    parts.length >= 4
      ? parts.slice(0, parts.length - 3).join(', ')
      : parts[0] || trimmed;
  return {
    snapshot: {
      recipientName,
      phone: recipientPhone,
      provinceCode: isHcm ? '79' : '01',
      provinceName: provinceName.slice(0, 120),
      districtName: districtName.slice(0, 120),
      wardName: wardName.slice(0, 120),
      streetLine: streetLine.slice(0, 255),
    },
    displayLine: trimmed,
  };
}

export function isSafeKolAssetUrl(raw: string): boolean {
  const url = raw.trim();
  if (!url || url.length > 1500 || url.includes('\\') || url.startsWith('//') || /\s/.test(url)) {
    return false;
  }
  for (let i = 0; i < url.length; i += 1) {
    const code = url.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  if (url.startsWith('/storage/')) {
    return url.length > '/storage/'.length && !url.includes('..');
  }
  try {
    const parsed = new URL(url);
    return (
      (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
      !parsed.username &&
      !parsed.password &&
      parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

const UpdateSeedingDeliverableSchema = z.object({
  contentDeliverableUrl: z
    .string()
    .trim()
    .max(1500)
    .refine(
      (v) => v === '' || isSafeKolAssetUrl(v),
      'contentDeliverableUrl phải là URL http(s):// hoặc /storage/ hợp lệ.',
    )
    .nullable()
    .optional(),
  deliverableStatus: z.enum(['SENT_SAMPLE', 'CONTENT_POSTED', 'OVERDUE']).optional(),
  dueDate: z.string().nullable().optional(),
  notes: z.string().max(1000).nullable().optional(),
});

const CreateSettlementSchema = z.object({
  affiliateId: z.string().regex(UUID_REGEX, 'affiliateId phải là UUID hợp lệ.'),
  campaignId: z.string().regex(UUID_REGEX).nullable().optional(),
  commissionIds: z.array(z.string().regex(UUID_REGEX)).optional(),
  periodFrom: z.string().nullable().optional(),
  periodTo: z.string().nullable().optional(),
  castingFeeVnd: z.coerce.number().int().nonnegative().optional(),
  kpiBonusVnd: z.coerce.number().int().nonnegative().optional(),
  viewBonusVnd: z.coerce.number().int().nonnegative().optional(),
  autoCalculateKpiBonus: z.boolean().default(true),
  autoIncludeViewBonus: z.boolean().default(true),
  pitWithholdingEnabled: z.boolean().optional(),
  note: z.string().max(1000).nullable().optional(),
});

const MarkSettlementPaidSchema = z.object({
  bankRefCode: z.string().trim().min(2).max(128),
  paymentAdviceUrl: z
    .string()
    .trim()
    .min(1)
    .max(1500)
    .refine(isSafeKolAssetUrl, 'paymentAdviceUrl phải là URL http(s):// hoặc /storage/ hợp lệ.'),
  note: z.string().max(1000).nullable().optional(),
});

interface KolCampaignAssignmentRow {
  id: string;
  campaign_id: string;
  affiliate_id: string;
  affiliate_code: string;
  affiliate_name?: string | null;
  tier_level?: string | null;
  tracking_url: string;
  promotion_id: string | null;
  voucher_code: string | null;
  casting_fee_vnd: string | number | bigint;
  notes: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface KolSeedingRow {
  id: string;
  affiliate_id: string;
  affiliate_code?: string | null;
  affiliate_name?: string | null;
  campaign_id: string | null;
  campaign_name?: string | null;
  order_id: string | null;
  order_code: string | null;
  order_channel: string;
  items_jsonb: Array<Record<string, unknown>> | string | null;
  seeding_cogs_vnd: string | number | bigint;
  shipping_address: string | null;
  recipient_name: string | null;
  recipient_phone: string | null;
  content_deliverable_url: string | null;
  deliverable_status: KolDeliverableStatus;
  due_date: Date | string | null;
  posted_at: Date | string | null;
  notes: string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface KolSettlementRow {
  id: string;
  settlement_code: string;
  affiliate_id: string;
  affiliate_code?: string | null;
  affiliate_name?: string | null;
  campaign_id: string | null;
  period_from: Date | string | null;
  period_to: Date | string | null;
  commission_ids_jsonb: string[] | string | null;
  kpi_contract_ids_jsonb?: string[] | string | null;
  video_submission_ids_jsonb?: string[] | string | null;
  commission_approved_vnd: string | number | bigint;
  casting_fee_vnd: string | number | bigint;
  kpi_bonus_vnd: string | number | bigint;
  view_bonus_vnd?: string | number | bigint | null;
  gross_payout_vnd: string | number | bigint;
  pit_withholding_applied: boolean;
  pit_tax_withheld_vnd: string | number | bigint;
  net_payout_vnd: string | number | bigint;
  status: KolSettlementStatus;
  bank_bin: string | null;
  bank_name: string | null;
  bank_account_no: string | null;
  bank_account_holder: string | null;
  vietqr_payload: string | null;
  vietqr_image_url: string | null;
  bank_ref_code: string | null;
  payment_advice_url: string | null;
  approved_by: string | null;
  approved_at: Date | string | null;
  paid_by: string | null;
  paid_at: Date | string | null;
  note: string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface KolCampaignAssignmentDto {
  id: string;
  campaignId: string;
  affiliateId: string;
  affiliateCode: string;
  affiliateName: string | null;
  tierLevel: string | null;
  trackingUrl: string;
  promotionId: string | null;
  voucherCode: string | null;
  castingFeeVnd: number;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface KolSeedingShipmentDto {
  id: string;
  affiliateId: string;
  affiliateCode: string | null;
  affiliateName: string | null;
  campaignId: string | null;
  campaignName: string | null;
  orderId: string | null;
  orderCode: string | null;
  orderChannel: 'KOL_SEEDING';
  items: Array<Record<string, unknown>>;
  seedingCogsVnd: number | null;
  costRedacted: boolean;
  shippingAddress: string | null;
  recipientName: string | null;
  recipientPhone: string | null;
  contentDeliverableUrl: string | null;
  deliverableStatus: KolDeliverableStatus;
  dueDate: string | null;
  postedAt: string | null;
  notes: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface KolPayoutSettlementDto {
  id: string;
  settlementCode: string;
  affiliateId: string;
  affiliateCode: string | null;
  affiliateName: string | null;
  campaignId: string | null;
  periodFrom: string | null;
  periodTo: string | null;
  commissionIds: string[];
  kpiContractIds: string[];
  videoSubmissionIds: string[];
  commissionApprovedVnd: number;
  castingFeeVnd: number;
  kpiBonusVnd: number;
  viewBonusVnd: number;
  grossPayoutVnd: number;
  pitWithholdingApplied: boolean;
  pitTaxWithheldVnd: number;
  netPayoutVnd: number;
  status: KolSettlementStatus;
  bankBin: string | null;
  bankName: string | null;
  bankAccountNo: string | null;
  bankAccountHolder: string | null;
  vietQrPayload: string | null;
  vietQrImageUrl: string | null;
  bankRefCode: string | null;
  paymentAdviceUrl: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
  paidBy: string | null;
  paidAt: string | null;
  note: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CampaignTrueNetRoasByKolDto {
  affiliateId: string;
  affiliateCode: string;
  affiliateName: string;
  tierLevel: string;
  ordersCount: number;
  netCollectedRevenueVnd: number;
  commissionVnd: number;
  castingFeeVnd: number;
  kpiBonusVnd: number;
  seedingCogsVnd: number | null;
  trueNetProfitVnd: number | null;
  trueNetRoas: number | null;
  grossRoas: number | null;
}

export interface CampaignTrueNetRoasDto {
  campaignId: string;
  campaignSlug: string;
  campaignName: string;
  costRedacted: boolean;
  netCollectedRevenueVnd: number;
  flashSaleDiscountVnd: number;
  voucherDiscountVnd: number;
  kolCommissionVnd: number;
  kolCastingFeeVnd: number;
  kolKpiBonusVnd: number;
  totalMarketingSpendVnd: number;
  grossRoas: number | null;
  cogsWacVnd: number | null;
  seedingCogsVnd: number | null;
  trueNetProfitVnd: number | null;
  trueNetRoas: number | null;
  byKol: CampaignTrueNetRoasByKolDto[];
  generatedAt: string;
}

export interface CampaignWorkspaceDto {
  campaign: MarketingCampaignAdminDto;
  heroSlots: HeroStageSlotDto[];
  flashSales: FlashSaleEventDto[];
  promotions: RichPromotionDto[];
  banners: PromoBannerDto[];
  kolAssignments: KolCampaignAssignmentDto[];
  kolSeedings: KolSeedingShipmentDto[];
  kolSettlements: KolPayoutSettlementDto[];
  socialPosts: Array<Record<string, unknown>>;
  roas: CampaignTrueNetRoasDto;
}

function parseJsonArray<T = Record<string, unknown>>(raw: T[] | string | null | undefined): T[] {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * Pure Vietnam PIT withholding calculation for KOL/Freelancer payouts:
 * 10% withholding applies when `pitWithholdingEnabled === true` AND `grossPayoutVnd >= 2,000,000 VND`.
 */
export function computeKolPitWithholding(params: {
  grossPayoutVnd: number;
  pitWithholdingEnabled: boolean;
}): {
  pitWithholdingApplied: boolean;
  pitTaxWithheldVnd: number;
  netPayoutVnd: number;
} {
  const gross = Math.max(0, Math.round(params.grossPayoutVnd));
  if (params.pitWithholdingEnabled && gross >= KOL_PIT_THRESHOLD_VND) {
    const tax = Math.round(gross * KOL_PIT_TAX_RATE);
    return {
      pitWithholdingApplied: true,
      pitTaxWithheldVnd: tax,
      netPayoutVnd: Math.max(0, gross - tax),
    };
  }
  return {
    pitWithholdingApplied: false,
    pitTaxWithheldVnd: 0,
    netPayoutVnd: gross,
  };
}

/**
 * Builds standard VietQR image URL + EMVCo NAPAS 247 CRC16 payload for KOL payout transfers.
 */
export function buildKolPayoutVietQr(params: {
  bankBin?: string | null;
  bankName?: string | null;
  bankAccountNo?: string | null;
  bankAccountHolder?: string | null;
  amountVnd: number;
  settlementCode: string;
}): {
  bankBin: string;
  bankName: string;
  vietQrPayload: string | null;
  vietQrImageUrl: string | null;
} {
  const bankMeta = resolveSePayBankMeta(params.bankName, params.bankBin);
  const accountNo = (params.bankAccountNo ?? '').trim().replace(/\s+/g, '');
  if (!accountNo) {
    return {
      bankBin: bankMeta.bankBin,
      bankName: params.bankName?.trim() || bankMeta.bankName,
      vietQrPayload: null,
      vietQrImageUrl: null,
    };
  }
  const accountHolder = (params.bankAccountHolder ?? 'TRYVIBE KOL').trim();
  const addInfo = `TT KOL ${params.settlementCode}`;
  const amount = Math.max(0, Math.round(params.amountVnd));

  const vietQrPayload = buildVietQrPayload(params.settlementCode, amount, {
    bankBin: bankMeta.bankBin,
    accountNo,
    accountName: accountHolder,
    description: addInfo,
  });

  const qs = new URLSearchParams({
    amount: String(amount),
    addInfo,
    accountName: accountHolder,
  });
  const vietQrImageUrl = `https://img.vietqr.io/image/${encodeURIComponent(bankMeta.bankBin)}-${encodeURIComponent(accountNo)}-compact2.png?${qs.toString()}`;

  return {
    bankBin: bankMeta.bankBin,
    bankName: params.bankName?.trim() || bankMeta.bankName,
    vietQrPayload,
    vietQrImageUrl,
  };
}

@Injectable()
export class KolEcosystemService {
  constructor(
    private readonly db: PaymentDbService,
    private readonly affiliatesService: AffiliateAttributionService,
    private readonly promotionsService: PromotionsService,
    private readonly campaignsService: CampaignsFlashSaleService,
    private readonly heroStageService: HeroStageService,
    @Optional()
    @Inject(PAYMENT_CONFIG_TOKEN)
    private readonly config?: PaymentPromoConfig,
  ) {}

  public get portalViews(): KolPortalAndViewsService {
    return getOrCreateKolPortalAndViewsService(this.db, this.config);
  }

  private canViewCosts(actorRole?: string | null, includeCostDetails?: boolean): boolean {
    return Boolean(
      includeCostDetails === true &&
        typeof actorRole === 'string' &&
        actorRole.trim().toUpperCase() === 'SUPER_ADMIN',
    );
  }

  private mapAssignmentRow(row: KolCampaignAssignmentRow): KolCampaignAssignmentDto {
    return {
      id: row.id,
      campaignId: row.campaign_id,
      affiliateId: row.affiliate_id,
      affiliateCode: row.affiliate_code,
      affiliateName: row.affiliate_name ?? null,
      tierLevel: row.tier_level ?? null,
      trackingUrl: row.tracking_url,
      promotionId: row.promotion_id ?? null,
      voucherCode: row.voucher_code ?? null,
      castingFeeVnd: Number(row.casting_fee_vnd ?? 0),
      notes: row.notes ?? null,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  private mapSeedingRow(row: KolSeedingRow, allowCosts: boolean): KolSeedingShipmentDto {
    const rawItems = parseJsonArray<Record<string, unknown>>(row.items_jsonb);
    const items = allowCosts
      ? rawItems
      : rawItems.map((it) => {
          const copy = { ...it };
          delete copy.unitCostVnd;
          delete copy.unit_cost_snapshot_vnd;
          delete copy.wacVnd;
          delete copy.cogsVnd;
          return copy;
        });

    return {
      id: row.id,
      affiliateId: row.affiliate_id,
      affiliateCode: row.affiliate_code ?? null,
      affiliateName: row.affiliate_name ?? null,
      campaignId: row.campaign_id ?? null,
      campaignName: row.campaign_name ?? null,
      orderId: row.order_id ?? null,
      orderCode: row.order_code ?? null,
      orderChannel: 'KOL_SEEDING',
      items,
      seedingCogsVnd: allowCosts ? Number(row.seeding_cogs_vnd ?? 0) : null,
      costRedacted: !allowCosts,
      shippingAddress: row.shipping_address ?? null,
      recipientName: row.recipient_name ?? null,
      recipientPhone: row.recipient_phone ?? null,
      contentDeliverableUrl: row.content_deliverable_url ?? null,
      deliverableStatus: row.deliverable_status,
      dueDate: toIsoNullable(row.due_date),
      postedAt: toIsoNullable(row.posted_at),
      notes: row.notes ?? null,
      createdBy: row.created_by ?? null,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  private mapSettlementRow(row: KolSettlementRow): KolPayoutSettlementDto {
    return {
      id: row.id,
      settlementCode: row.settlement_code,
      affiliateId: row.affiliate_id,
      affiliateCode: row.affiliate_code ?? null,
      affiliateName: row.affiliate_name ?? null,
      campaignId: row.campaign_id ?? null,
      periodFrom: toIsoNullable(row.period_from),
      periodTo: toIsoNullable(row.period_to),
      commissionIds: parseJsonArray<string>(row.commission_ids_jsonb),
      kpiContractIds: parseJsonArray<string>(row.kpi_contract_ids_jsonb),
      videoSubmissionIds: parseJsonArray<string>(row.video_submission_ids_jsonb),
      commissionApprovedVnd: Number(row.commission_approved_vnd ?? 0),
      castingFeeVnd: Number(row.casting_fee_vnd ?? 0),
      kpiBonusVnd: Number(row.kpi_bonus_vnd ?? 0),
      viewBonusVnd: Number(row.view_bonus_vnd ?? 0),
      grossPayoutVnd: Number(row.gross_payout_vnd ?? 0),
      pitWithholdingApplied: Boolean(row.pit_withholding_applied),
      pitTaxWithheldVnd: Number(row.pit_tax_withheld_vnd ?? 0),
      netPayoutVnd: Number(row.net_payout_vnd ?? 0),
      status: row.status,
      bankBin: row.bank_bin ?? null,
      bankName: row.bank_name ?? null,
      bankAccountNo: row.bank_account_no ?? null,
      bankAccountHolder: row.bank_account_holder ?? null,
      vietQrPayload: row.vietqr_payload ?? null,
      vietQrImageUrl: row.vietqr_image_url ?? null,
      bankRefCode: row.bank_ref_code ?? null,
      paymentAdviceUrl: row.payment_advice_url ?? null,
      approvedBy: row.approved_by ?? null,
      approvedAt: toIsoNullable(row.approved_at),
      paidBy: row.paid_by ?? null,
      paidAt: toIsoNullable(row.paid_at),
      note: row.note ?? null,
      createdBy: row.created_by ?? null,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  // ==========================================================================
  // Tier 1: Assign KOL to Campaign -> Generate ?ref= Tracking Link + Personal Voucher
  // ==========================================================================

  async assignKolToCampaign(
    affiliateIdOrCode: string,
    rawBody: unknown,
  ): Promise<{
    assignment: KolCampaignAssignmentDto;
    affiliate: RichKolAffiliateDto;
    voucher: RichPromotionDto | null;
  }> {
    const parsed = AssignKolToCampaignSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu gán KOL vào chiến dịch không hợp lệ.',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    const affiliate = await this.affiliatesService.getAffiliateById(affiliateIdOrCode);
    const campaign = await this.campaignsService.getCampaignById(input.campaignId);

    const storefrontBase = this.config?.storefrontPublicUrl || 'http://localhost:3000';
    const utmSource = affiliate.channelType.toLowerCase();
    const trackingUrl = `${storefrontBase}/khuyen-mai/${encodeURIComponent(campaign.slug)}?ref=${encodeURIComponent(affiliate.code)}&utm_source=${encodeURIComponent(utmSource)}&utm_medium=kol&utm_campaign=${encodeURIComponent(campaign.slug)}`;

    let voucher: RichPromotionDto | null = null;
    if (input.createVoucher) {
      const requestedCode = (
        input.voucherCode?.trim() || `${affiliate.code}${campaign.slug.slice(0, 6).replace(/[^a-zA-Z0-9]/g, '')}`
      )
        .toUpperCase()
        .replace(/[^A-Z0-9_-]/g, '');

      // Reuse existing voucher if already created for this KOL+code, otherwise create new
      const existingPromoRes = await this.db.query<{ id: string }>(
        `SELECT id FROM promotions WHERE UPPER(code) = $1 LIMIT 1`,
        [requestedCode],
      );
      if (existingPromoRes.rows[0]) {
        voucher = await this.promotionsService.getPromotionById(existingPromoRes.rows[0].id);
      } else {
        voucher = await this.promotionsService.createPromotion({
          code: requestedCode,
          name: `Ưu đãi riêng KOL ${affiliate.displayName} — ${campaign.name}`,
          description: `Mã ưu đãi ghi nhận kép cho KOL ${affiliate.code} trong chiến dịch ${campaign.name}.`,
          promoType: input.discountType === 'FIXED' ? PromoType.FIXED : PromoType.PERCENT,
          discountValue: input.discountValue,
          maxDiscountVnd: input.maxDiscountVnd,
          minOrderVnd: input.minOrderVnd,
          usageLimit: input.usageLimit,
          perUserLimit: input.perUserLimit,
          stackingGroup: PromotionStackingGroup.PRODUCT,
          campaignId: campaign.id,
          linkedAffiliateId: affiliate.id,
          affiliateCode: affiliate.code,
          startsAt: campaign.startsAt,
          endsAt: campaign.endsAt,
          status: PromoStatus.ACTIVE,
        });
      }
    }

    const castingFeeVnd = input.castingFeeVnd ?? affiliate.fixedCastingFeeVnd ?? 0;
    const assignId = randomUUID();
    const upsertRes = await this.db.query<KolCampaignAssignmentRow>(
      `
      INSERT INTO kol_campaign_assignments (
        id, campaign_id, affiliate_id, affiliate_code,
        tracking_url, promotion_id, voucher_code, casting_fee_vnd, notes
      )
      VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6::uuid, $7, $8::bigint, $9)
      ON CONFLICT (campaign_id, affiliate_id)
      DO UPDATE SET
        tracking_url = EXCLUDED.tracking_url,
        promotion_id = COALESCE(EXCLUDED.promotion_id, kol_campaign_assignments.promotion_id),
        voucher_code = COALESCE(EXCLUDED.voucher_code, kol_campaign_assignments.voucher_code),
        casting_fee_vnd = EXCLUDED.casting_fee_vnd,
        notes = COALESCE(EXCLUDED.notes, kol_campaign_assignments.notes),
        updated_at = NOW()
      RETURNING *
      `,
      [
        assignId,
        campaign.id,
        affiliate.id,
        affiliate.code,
        trackingUrl,
        voucher?.id ?? null,
        voucher?.code ?? null,
        castingFeeVnd,
        input.notes ?? null,
      ],
    );

    const assignment = this.mapAssignmentRow({
      ...upsertRes.rows[0]!,
      affiliate_name: affiliate.displayName,
      tier_level: affiliate.tierLevel,
    });

    return { assignment, affiliate, voucher };
  }

  // ==========================================================================
  // Tier 2: Seeding 0₫ Orders, Deliverable Tracking & VIP DIAMOND Perk
  // ==========================================================================

  async createSeedingShipment(
    rawBody: unknown,
    actor?: string | null,
    actorRole?: string | null,
    includeCostDetails = false,
  ): Promise<KolSeedingShipmentDto> {
    const parsed = CreateSeedingShipmentSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu tạo đơn tặng mẫu Seeding 0₫ không hợp lệ.',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    const affiliate = await this.affiliatesService.getAffiliateById(input.affiliateId);
    const recipientName = input.recipientName?.trim() || affiliate.displayName;
    const recipientPhone = input.recipientPhone?.trim() || affiliate.phone || '0900000000';
    const structuredAddress = buildStructuredSeedingAddress(
      input.shippingAddress,
      recipientName,
      recipientPhone,
    );

    let orderId = input.orderId ?? null;
    let orderCode = input.orderCode ?? null;
    let seedingCogsVnd =
      input.seedingCogsVnd !== undefined
        ? input.seedingCogsVnd
        : input.items.reduce((sum, it) => sum + Math.max(0, (it.unitCostVnd ?? 0) * it.qty), 0);

    // Call order-rma internal KOL Seeding 0₫ endpoint when available
    const orderRmaUrl = this.config?.upstreams?.orderRmaServiceUrl?.trim();
    if (!orderId && !input.skipOrderRmaCall && orderRmaUrl) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6_000);
      try {
        const resp = await fetch(`${orderRmaUrl}/internal/orders/kol-seeding`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-internal-secret': this.config?.internalServiceSecret ?? '',
          },
          body: JSON.stringify({
            campaignId: input.campaignId ?? null,
            seedingAffiliateId: affiliate.id,
            affiliateCode: affiliate.code,
            recipientName,
            recipientPhone,
            shippingAddress: structuredAddress.snapshot,
            items: input.items.map((it) => ({
              skuId: it.skuId,
              productId: it.productId,
              skuCode: it.skuCode,
              productName: it.productName,
              qty: it.qty,
            })),
            notes: input.notes ?? `Đơn Seeding 0₫ gửi KOL ${affiliate.code}`,
          }),
          signal: controller.signal,
        });
        if (!resp.ok) {
          const errText = await resp.text().catch(() => '');
          throw new PaymentApiException(
            resp.status >= 400 && resp.status < 500 ? resp.status : HttpStatus.BAD_GATEWAY,
            ErrorCode.DEPENDENCY_UNAVAILABLE,
            `Không thể tạo đơn tặng mẫu KOL Seeding 0₫ trên order-rma (HTTP ${resp.status}): ${errText.slice(0, 200)}`,
          );
        }
        const body = (await resp.json().catch(() => null)) as {
          data?: {
            orderId?: string;
            orderCode?: string;
            seedingCogsVnd?: number;
          };
          orderId?: string;
          orderCode?: string;
          seedingCogsVnd?: number;
        } | null;
        const payload = body?.data ?? body;
        if (payload?.orderId) orderId = payload.orderId;
        if (payload?.orderCode) orderCode = payload.orderCode;
        if (payload?.seedingCogsVnd !== undefined) {
          seedingCogsVnd = Math.max(0, Math.round(Number(payload.seedingCogsVnd)));
        }
      } catch (err: unknown) {
        if (err instanceof PaymentApiException) {
          throw err;
        }
        if (this.config?.nodeEnv !== 'test') {
          throw new PaymentApiException(
            HttpStatus.BAD_GATEWAY,
            ErrorCode.DEPENDENCY_UNAVAILABLE,
            `Không thể kết nối dịch vụ order-rma để giữ kho đơn KOL Seeding: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } finally {
        clearTimeout(timer);
      }
    }

    if (!orderCode) {
      orderCode = `SEED-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${randomBytes(3).toString('hex').toUpperCase()}`;
    }

    const id = randomUUID();
    const dueDateIso = input.dueDate ? new Date(input.dueDate).toISOString() : null;

    const inserted = await this.db.query<KolSeedingRow>(
      `
      INSERT INTO kol_seeding_shipments (
        id, affiliate_id, campaign_id, order_id, order_code, order_channel,
        items_jsonb, seeding_cogs_vnd, shipping_address, recipient_name, recipient_phone,
        deliverable_status, due_date, notes, created_by
      )
      VALUES (
        $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, 'KOL_SEEDING',
        $6::jsonb, $7::bigint, $8, $9, $10,
        'SENT_SAMPLE', $11::timestamptz, $12, $13
      )
      RETURNING *
      `,
      [
        id,
        affiliate.id,
        input.campaignId ?? null,
        orderId,
        orderCode,
        JSON.stringify(input.items),
        seedingCogsVnd,
        structuredAddress.displayLine,
        recipientName,
        recipientPhone,
        dueDateIso,
        input.notes ?? null,
        actor ?? null,
      ],
    );

    const allowCosts = this.canViewCosts(actorRole, includeCostDetails);
    return this.mapSeedingRow(
      {
        ...inserted.rows[0]!,
        affiliate_code: affiliate.code,
        affiliate_name: affiliate.displayName,
      },
      allowCosts,
    );
  }

  async listSeedingShipments(
    rawQuery: Record<string, unknown> = {},
    actorRole?: string | null,
    includeCostDetails = false,
  ): Promise<{ items: KolSeedingShipmentDto[]; total: number }> {
    const clauses: string[] = [];
    const params: unknown[] = [];

    const campaignId =
      typeof rawQuery.campaignId === 'string' && UUID_REGEX.test(rawQuery.campaignId.trim())
        ? rawQuery.campaignId.trim()
        : '';
    if (campaignId) {
      params.push(campaignId);
      clauses.push(`s.campaign_id = $${params.length}::uuid`);
    }

    const affiliateId =
      typeof rawQuery.affiliateId === 'string' && UUID_REGEX.test(rawQuery.affiliateId.trim())
        ? rawQuery.affiliateId.trim()
        : '';
    if (affiliateId) {
      params.push(affiliateId);
      clauses.push(`s.affiliate_id = $${params.length}::uuid`);
    }

    const deliverableStatus =
      typeof rawQuery.deliverableStatus === 'string'
        ? rawQuery.deliverableStatus.trim().toUpperCase()
        : '';
    if (deliverableStatus && deliverableStatus !== 'ALL') {
      params.push(deliverableStatus);
      clauses.push(`s.deliverable_status = $${params.length}`);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const res = await this.db.query<KolSeedingRow>(
      `
      SELECT s.*, a.code AS affiliate_code, a.display_name AS affiliate_name, c.name AS campaign_name
      FROM kol_seeding_shipments s
      JOIN kol_affiliates a ON a.id = s.affiliate_id
      LEFT JOIN marketing_campaigns c ON c.id = s.campaign_id
      ${whereSql}
      ORDER BY s.created_at DESC
      `,
      params,
    );

    const allowCosts = this.canViewCosts(actorRole, includeCostDetails);
    const items = res.rows.map((r) => this.mapSeedingRow(r, allowCosts));
    return { items, total: items.length };
  }

  async updateSeedingDeliverable(
    id: string,
    rawBody: unknown,
    actorRole?: string | null,
    includeCostDetails = false,
  ): Promise<KolSeedingShipmentDto> {
    if (!UUID_REGEX.test(id.trim())) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'seedingId không hợp lệ.',
      );
    }
    const parsed = UpdateSeedingDeliverableSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu cập nhật link trả bài KOL không hợp lệ.',
        { issues: parsed.error.issues },
      );
    }

    const existingRes = await this.db.query<KolSeedingRow>(
      `
      SELECT s.*, a.code AS affiliate_code, a.display_name AS affiliate_name, c.name AS campaign_name
      FROM kol_seeding_shipments s
      JOIN kol_affiliates a ON a.id = s.affiliate_id
      LEFT JOIN marketing_campaigns c ON c.id = s.campaign_id
      WHERE s.id = $1::uuid
      LIMIT 1
      `,
      [id.trim()],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiếu Seeding "${id}".`,
      );
    }

    const input = parsed.data;
    const nextUrl =
      input.contentDeliverableUrl !== undefined
        ? input.contentDeliverableUrl
        : existing.content_deliverable_url;
    const nextStatus: KolDeliverableStatus =
      input.deliverableStatus ??
      (nextUrl && nextUrl.trim().length > 0 ? 'CONTENT_POSTED' : existing.deliverable_status);
    const postedAt =
      nextStatus === 'CONTENT_POSTED' && !existing.posted_at
        ? new Date().toISOString()
        : existing.posted_at
          ? toIso(existing.posted_at)
          : null;

    const updated = await this.db.query<KolSeedingRow>(
      `
      UPDATE kol_seeding_shipments
      SET
        content_deliverable_url = $2,
        deliverable_status = $3,
        due_date = $4::timestamptz,
        posted_at = $5::timestamptz,
        notes = $6,
        updated_at = NOW()
      WHERE id = $1::uuid
      RETURNING *
      `,
      [
        existing.id,
        nextUrl,
        nextStatus,
        input.dueDate !== undefined ? input.dueDate : existing.due_date,
        postedAt,
        input.notes !== undefined ? input.notes : existing.notes,
      ],
    );

    const allowCosts = this.canViewCosts(actorRole, includeCostDetails);
    return this.mapSeedingRow(
      {
        ...updated.rows[0]!,
        affiliate_code: existing.affiliate_code,
        affiliate_name: existing.affiliate_name,
        campaign_name: existing.campaign_name,
      },
      allowCosts,
    );
  }

  async grantKolVipDiamondPerk(
    affiliateIdOrCode: string,
    actor?: string | null,
  ): Promise<{
    affiliateId: string;
    affiliateCode: string;
    userId: string;
    loyaltyTier: 'DIAMOND';
    diamondPerkGranted: true;
    upstreamSynced: boolean;
  }> {
    const affiliate = await this.affiliatesService.getAffiliateById(affiliateIdOrCode);
    if (!affiliate.userId) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        `KOL "${affiliate.code}" chưa liên kết userId tài khoản khách hàng nên chưa thể cấp đặc quyền DIAMOND.`,
      );
    }

    let upstreamSynced = false;
    const authUrl = this.config?.upstreams?.authCustomerServiceUrl?.trim();
    if (authUrl && this.config?.nodeEnv !== 'test') {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5_000);
      try {
        const resp = await fetch(
          `${authUrl}/internal/customers/${encodeURIComponent(affiliate.userId)}/kol-vip-perk`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-internal-secret': this.config?.internalServiceSecret ?? '',
              'x-actor-roles': 'SUPER_ADMIN',
              'x-mfa-verified': 'true',
            },
            body: JSON.stringify({
              affiliateId: affiliate.id,
              affiliateCode: affiliate.code,
              dailyTryonLimit: 50,
              reason: `Nâng hạng đặc quyền DIAMOND cho KOL ${affiliate.code}`,
              actorEmail: actor ?? 'SYSTEM',
            }),
            signal: controller.signal,
          },
        );
        upstreamSynced = resp.ok;
      } catch {
        upstreamSynced = false;
      } finally {
        clearTimeout(timer);
      }
    }

    await this.db.query(
      `UPDATE kol_affiliates SET vip_diamond_granted = TRUE, updated_at = NOW() WHERE id = $1::uuid`,
      [affiliate.id],
    );

    return {
      affiliateId: affiliate.id,
      affiliateCode: affiliate.code,
      userId: affiliate.userId,
      loyaltyTier: 'DIAMOND',
      diamondPerkGranted: true,
      upstreamSynced,
    };
  }

  // ==========================================================================
  // Tier 3 & 4: Settlement, 10% PIT Tax Withholding, VietQR & UNC Paid
  // ==========================================================================

  async createSettlement(
    rawBody: unknown,
    actor?: string | null,
  ): Promise<KolPayoutSettlementDto> {
    const parsed = CreateSettlementSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu tạo phiếu quyết toán KOL không hợp lệ.',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    const affiliate = await this.affiliatesService.getAffiliateById(input.affiliateId);
    await this.portalViews.reconcileKolKpiContracts({ affiliateId: affiliate.id });

    const created = await this.db.transaction(async (tx) => {
      // Lock affiliate row first to serialize concurrent settlement creation for the same KOL
      await tx.query(`SELECT id FROM kol_affiliates WHERE id = $1::uuid FOR UPDATE`, [
        affiliate.id,
      ]);

      // Gather & lock eligible APPROVED (unsettled) commissions FOR UPDATE inside the transaction
      const commClauses: string[] = [
        `affiliate_id = $1::uuid`,
        `status = 'APPROVED'`,
        `settlement_id IS NULL`,
      ];
      const commParams: unknown[] = [affiliate.id];

      if (input.commissionIds && input.commissionIds.length > 0) {
        commParams.push(input.commissionIds);
        commClauses.push(`id = ANY($${commParams.length}::uuid[])`);
      }
      if (input.campaignId) {
        commParams.push(input.campaignId);
        commClauses.push(`campaign_id = $${commParams.length}::uuid`);
      }
      if (input.periodFrom) {
        commParams.push(new Date(input.periodFrom).toISOString());
        commClauses.push(`created_at >= $${commParams.length}::timestamptz`);
      }
      if (input.periodTo) {
        commParams.push(new Date(input.periodTo).toISOString());
        commClauses.push(`created_at <= $${commParams.length}::timestamptz`);
      }

      const commRes = await tx.query<{
        id: string;
        commission_vnd: string | number | bigint;
        net_order_basis_vnd: string | number | bigint;
        rma_clawback_basis_vnd: string | number | bigint;
      }>(
        `
        SELECT id, commission_vnd, net_order_basis_vnd, rma_clawback_basis_vnd
        FROM affiliate_commission_ledger
        WHERE ${commClauses.join(' AND ')}
        ORDER BY id ASC
        FOR UPDATE
        `,
        commParams,
      );

      if (
        input.commissionIds &&
        input.commissionIds.length > 0 &&
        commRes.rows.length !== new Set(input.commissionIds).size
      ) {
        throw new PaymentApiException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          'Một hoặc nhiều khoản hoa hồng đã được gán vào phiếu quyết toán khác.',
        );
      }

      const commissionIds = commRes.rows.map((r) => r.id);
      const commissionApprovedVnd = commRes.rows.reduce(
        (sum, r) => sum + Number(r.commission_vnd ?? 0),
        0,
      );
      const settledNetRevenueVnd = commRes.rows.reduce(
        (sum, r) =>
          sum + Math.max(0, Number(r.net_order_basis_vnd ?? 0) - Number(r.rma_clawback_basis_vnd ?? 0)),
        0,
      );

      let castingFeeVnd = input.castingFeeVnd ?? affiliate.fixedCastingFeeVnd ?? 0;
      if (input.castingFeeVnd === undefined && input.campaignId) {
        const assignRes = await tx.query<{ casting_fee_vnd: string | number | bigint }>(
          `SELECT casting_fee_vnd
           FROM kol_campaign_assignments
           WHERE campaign_id = $1::uuid AND affiliate_id = $2::uuid
           LIMIT 1
           FOR UPDATE`,
          [input.campaignId, affiliate.id],
        );
        if (assignRes.rows[0]) {
          castingFeeVnd = Number(assignRes.rows[0].casting_fee_vnd ?? 0);
        }
        if (castingFeeVnd > 0) {
          const priorCastingRes = await tx.query<{ id: string }>(
            `SELECT id
             FROM kol_payout_settlements
             WHERE affiliate_id = $1::uuid
               AND campaign_id = $2::uuid
               AND casting_fee_vnd > 0
               AND status <> 'CANCELLED'
             LIMIT 1`,
            [affiliate.id, input.campaignId],
          );
          if (priorCastingRes.rows[0]) {
            castingFeeVnd = 0;
          }
        }
      }

      let kpiBonusVnd = input.kpiBonusVnd ?? 0;
      let kpiContractIds: string[] = [];
      if (input.autoCalculateKpiBonus) {
        const kpiClauses = [
          `affiliate_id = $1::uuid`,
          `status IN ('ACTIVE', 'COMPLETED')`,
          `fraud_hold = FALSE`,
          `unlocked_bonus_vnd > settled_bonus_vnd`,
        ];
        const kpiParams: unknown[] = [affiliate.id];
        if (input.campaignId) {
          kpiParams.push(input.campaignId);
          kpiClauses.push(`(campaign_id IS NULL OR campaign_id = $${kpiParams.length}::uuid)`);
        }
        const kpiContractsRes = await tx.query<{
          id: string;
          unlocked_bonus_vnd: string | number | bigint;
          settled_bonus_vnd: string | number | bigint;
        }>(
          `
          SELECT id, unlocked_bonus_vnd, settled_bonus_vnd
          FROM kol_product_kpi_contracts
          WHERE ${kpiClauses.join(' AND ')}
          ORDER BY id ASC
          FOR UPDATE
          `,
          kpiParams,
        );
        const unsettledContractBonus = kpiContractsRes.rows.reduce(
          (s, r) =>
            s + Math.max(0, Number(r.unlocked_bonus_vnd ?? 0) - Number(r.settled_bonus_vnd ?? 0)),
          0,
        );
        kpiContractIds = kpiContractsRes.rows.map((r) => r.id);
        if (input.kpiBonusVnd === undefined) {
          if (unsettledContractBonus > 0) {
            kpiBonusVnd = unsettledContractBonus;
          } else if (affiliate.commissionTiersJsonb.length > 0) {
            const tierSummary = resolveProgressiveKolTier({
              baseRateBps: affiliate.commissionRateBps,
              tiers: affiliate.commissionTiersJsonb,
              cumulativeRevenueVnd: settledNetRevenueVnd,
            });
            kpiBonusVnd = tierSummary.kpiBonusVnd;
          }
        }
      }

      let viewBonusVnd = input.viewBonusVnd ?? 0;
      let videoSubmissionIds: string[] = [];
      if (input.autoIncludeViewBonus) {
        const vidClauses = [
          `affiliate_id = $1::uuid`,
          `payout_status = 'APPROVED_FOR_PAYOUT'`,
          `settlement_id IS NULL`,
          `anomaly_flag = FALSE`,
          `capped_view_reward_vnd > 0`,
        ];
        const vidParams: unknown[] = [affiliate.id];
        if (input.campaignId) {
          vidParams.push(input.campaignId);
          vidClauses.push(`(campaign_id IS NULL OR campaign_id = $${vidParams.length}::uuid)`);
        }
        const vidsRes = await tx.query<{
          id: string;
          capped_view_reward_vnd: string | number | bigint;
        }>(
          `
          SELECT id, capped_view_reward_vnd
          FROM kol_video_submissions
          WHERE ${vidClauses.join(' AND ')}
          ORDER BY id ASC
          FOR UPDATE
          `,
          vidParams,
        );
        videoSubmissionIds = vidsRes.rows.map((r) => r.id);
        if (input.viewBonusVnd === undefined) {
          viewBonusVnd = vidsRes.rows.reduce(
            (s, r) => s + Number(r.capped_view_reward_vnd ?? 0),
            0,
          );
        }
      }

      const grossPayoutVnd =
        commissionApprovedVnd + castingFeeVnd + kpiBonusVnd + viewBonusVnd;
      if (grossPayoutVnd <= 0) {
        throw new PaymentApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'Tổng tiền quyết toán (hoa hồng APPROVED + cát-xê + thưởng KPI sản lượng + thưởng lượt xem video) phải lớn hơn 0₫.',
        );
      }

      const pitEnabled = input.pitWithholdingEnabled ?? affiliate.pitWithholdingEnabled;
      const pit = computeKolPitWithholding({
        grossPayoutVnd,
        pitWithholdingEnabled: pitEnabled,
      });

      const settlementId = randomUUID();
      const settlementCode = `QT-KOL-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${randomBytes(3).toString('hex').toUpperCase()}`;

      const qr = buildKolPayoutVietQr({
        bankBin: affiliate.bankBin,
        bankName: affiliate.bankName,
        bankAccountNo: affiliate.bankAccountNo,
        bankAccountHolder: affiliate.bankAccountHolder ?? affiliate.displayName,
        amountVnd: pit.netPayoutVnd,
        settlementCode,
      });

      const insRes = await tx.query<KolSettlementRow>(
        `
        INSERT INTO kol_payout_settlements (
          id, settlement_code, affiliate_id, campaign_id, period_from, period_to,
          commission_ids_jsonb, kpi_contract_ids_jsonb, video_submission_ids_jsonb,
          commission_approved_vnd, casting_fee_vnd, kpi_bonus_vnd, view_bonus_vnd,
          gross_payout_vnd, pit_withholding_applied, pit_tax_withheld_vnd, net_payout_vnd,
          status, bank_bin, bank_name, bank_account_no, bank_account_holder,
          vietqr_payload, vietqr_image_url, note, created_by
        )
        VALUES (
          $1::uuid, $2, $3::uuid, $4::uuid, $5::timestamptz, $6::timestamptz,
          $7::jsonb, $8::jsonb, $9::jsonb,
          $10::bigint, $11::bigint, $12::bigint, $13::bigint,
          $14::bigint, $15, $16::bigint, $17::bigint,
          'DRAFT', $18, $19, $20, $21,
          $22, $23, $24, $25
        )
        RETURNING *
        `,
        [
          settlementId,
          settlementCode,
          affiliate.id,
          input.campaignId ?? null,
          input.periodFrom ? new Date(input.periodFrom).toISOString() : null,
          input.periodTo ? new Date(input.periodTo).toISOString() : null,
          JSON.stringify(commissionIds),
          JSON.stringify(kpiContractIds),
          JSON.stringify(videoSubmissionIds),
          commissionApprovedVnd,
          castingFeeVnd,
          kpiBonusVnd,
          viewBonusVnd,
          grossPayoutVnd,
          pit.pitWithholdingApplied,
          pit.pitTaxWithheldVnd,
          pit.netPayoutVnd,
          qr.bankBin,
          qr.bankName,
          affiliate.bankAccountNo ?? null,
          affiliate.bankAccountHolder ?? affiliate.displayName,
          qr.vietQrPayload,
          qr.vietQrImageUrl,
          input.note ?? null,
          actor ?? null,
        ],
      );

      if (commissionIds.length > 0) {
        const updCommRes = await tx.query<{ id: string }>(
          `
          UPDATE affiliate_commission_ledger
          SET settlement_id = $2::uuid, updated_at = NOW()
          WHERE id = ANY($1::uuid[]) AND settlement_id IS NULL
          RETURNING id
          `,
          [commissionIds, settlementId],
        );
        if (updCommRes.rows.length !== commissionIds.length) {
          throw new PaymentApiException(
            HttpStatus.CONFLICT,
            ErrorCode.CONFLICT,
            'Xung đột quyết toán đồng thời: danh sách hoa hồng đã thay đổi trong lúc khóa.',
          );
        }
      }

      if (kpiContractIds.length > 0) {
        await tx.query(
          `
          UPDATE kol_product_kpi_contracts
          SET settled_bonus_vnd = unlocked_bonus_vnd,
              updated_at = NOW()
          WHERE id = ANY($1::uuid[])
          `,
          [kpiContractIds],
        );
      }

      if (videoSubmissionIds.length > 0) {
        await tx.query(
          `
          UPDATE kol_video_submissions
          SET settlement_id = $2::uuid,
              payout_status = 'SETTLED',
              updated_at = NOW()
          WHERE id = ANY($1::uuid[])
            AND settlement_id IS NULL
          `,
          [videoSubmissionIds, settlementId],
        );
      }

      return insRes.rows[0]!;
    });

    return this.mapSettlementRow({
      ...created,
      affiliate_code: affiliate.code,
      affiliate_name: affiliate.displayName,
    });
  }

  async listSettlements(rawQuery: Record<string, unknown> = {}): Promise<{
    items: KolPayoutSettlementDto[];
    total: number;
  }> {
    const clauses: string[] = [];
    const params: unknown[] = [];

    const affiliateId =
      typeof rawQuery.affiliateId === 'string' && UUID_REGEX.test(rawQuery.affiliateId.trim())
        ? rawQuery.affiliateId.trim()
        : '';
    if (affiliateId) {
      params.push(affiliateId);
      clauses.push(`s.affiliate_id = $${params.length}::uuid`);
    }

    const campaignId =
      typeof rawQuery.campaignId === 'string' && UUID_REGEX.test(rawQuery.campaignId.trim())
        ? rawQuery.campaignId.trim()
        : '';
    if (campaignId) {
      params.push(campaignId);
      clauses.push(`s.campaign_id = $${params.length}::uuid`);
    }

    const status = typeof rawQuery.status === 'string' ? rawQuery.status.trim().toUpperCase() : '';
    if (status && status !== 'ALL') {
      params.push(status);
      clauses.push(`s.status = $${params.length}`);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const res = await this.db.query<KolSettlementRow>(
      `
      SELECT s.*, a.code AS affiliate_code, a.display_name AS affiliate_name
      FROM kol_payout_settlements s
      JOIN kol_affiliates a ON a.id = s.affiliate_id
      ${whereSql}
      ORDER BY s.created_at DESC
      `,
      params,
    );

    const items = res.rows.map((r) => this.mapSettlementRow(r));
    return { items, total: items.length };
  }

  async approveSettlement(id: string, actor?: string | null): Promise<KolPayoutSettlementDto> {
    if (!UUID_REGEX.test(id.trim())) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'settlementId không hợp lệ.',
      );
    }
    const existingRes = await this.db.query<KolSettlementRow>(
      `
      SELECT s.*, a.code AS affiliate_code, a.display_name AS affiliate_name
      FROM kol_payout_settlements s
      JOIN kol_affiliates a ON a.id = s.affiliate_id
      WHERE s.id = $1::uuid
      LIMIT 1
      `,
      [id.trim()],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new PaymentApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiếu quyết toán "${id}".`,
      );
    }
    if (existing.status === 'PAID') {
      throw new PaymentApiException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        'Phiếu quyết toán đã được tất toán (PAID).',
      );
    }

    const updated = await this.db.query<KolSettlementRow>(
      `
      UPDATE kol_payout_settlements
      SET status = 'APPROVED', approved_by = $2, approved_at = NOW(), updated_at = NOW()
      WHERE id = $1::uuid
      RETURNING *
      `,
      [existing.id, actor ?? 'admin'],
    );

    return this.mapSettlementRow({
      ...updated.rows[0]!,
      affiliate_code: existing.affiliate_code,
      affiliate_name: existing.affiliate_name,
    });
  }

  async markSettlementPaid(
    id: string,
    rawBody: unknown,
    actor?: string | null,
  ): Promise<KolPayoutSettlementDto> {
    if (!UUID_REGEX.test(id.trim())) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'settlementId không hợp lệ.',
      );
    }
    const parsed = MarkSettlementPaidSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new PaymentApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu tất toán phiếu quyết toán KOL không hợp lệ (cần bankRefCode và paymentAdviceUrl ảnh UNC).',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    return this.db.transaction(async (tx) => {
      const existingRes = await tx.query<KolSettlementRow>(
        `
        SELECT s.*, a.code AS affiliate_code, a.display_name AS affiliate_name
        FROM kol_payout_settlements s
        JOIN kol_affiliates a ON a.id = s.affiliate_id
        WHERE s.id = $1::uuid
        LIMIT 1
        FOR UPDATE
        `,
        [id.trim()],
      );
      const existing = existingRes.rows[0];
      if (!existing) {
        throw new PaymentApiException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy phiếu quyết toán "${id}".`,
        );
      }

      const updated = await tx.query<KolSettlementRow>(
        `
        UPDATE kol_payout_settlements
        SET
          status = 'PAID',
          bank_ref_code = $2,
          payment_advice_url = $3,
          paid_by = $4,
          paid_at = NOW(),
          note = COALESCE($5, note),
          updated_at = NOW()
        WHERE id = $1::uuid
        RETURNING *
        `,
        [existing.id, input.bankRefCode, input.paymentAdviceUrl, actor ?? 'admin', input.note ?? null],
      );

      const commIds = parseJsonArray<string>(existing.commission_ids_jsonb);
      if (commIds.length > 0) {
        await tx.query(
          `
          UPDATE affiliate_commission_ledger
          SET status = 'PAID',
              paid_at = NOW(),
              payout_batch_ref = $2,
              updated_at = NOW()
          WHERE id = ANY($1::uuid[])
            AND status IN ('APPROVED', 'PAID')
          `,
          [commIds, existing.settlement_code],
        );
      }

      return this.mapSettlementRow({
        ...updated.rows[0]!,
        affiliate_code: existing.affiliate_code,
        affiliate_name: existing.affiliate_name,
      });
    });
  }

  // ==========================================================================
  // True Net Campaign ROAS (Layer-5 Cost Redaction Enforced!)
  // ==========================================================================

  async getCampaignTrueNetRoas(
    campaignIdOrSlug: string,
    opts: {
      actorRole?: string | null;
      includeCostDetails?: boolean;
      /** Optional internal test/caller override for product WAC COGS when order-rma is offline */
      overrideCogsWacVnd?: number;
      overrideOrderNetRevenueVnd?: number;
    } = {},
  ): Promise<CampaignTrueNetRoasDto> {
    const campaign = await this.campaignsService.getCampaignById(campaignIdOrSlug);
    const allowCosts = this.canViewCosts(opts.actorRole, opts.includeCostDetails);

    const [flashRes, voucherRes, kolLedgerRes, kolAssignRes, seedingRes, settlementRes] =
      await Promise.all([
        this.db.query<{
          flash_discount_vnd: string | number | bigint;
          flash_revenue_vnd: string | number | bigint;
        }>(
          `
          SELECT
            COALESCE(SUM(GREATEST(0, fsi.regular_price_vnd - fsi.flash_price_vnd) * fsi.flash_sold), 0)::bigint AS flash_discount_vnd,
            COALESCE(SUM(fsi.flash_price_vnd * fsi.flash_sold), 0)::bigint AS flash_revenue_vnd
          FROM flash_sale_items fsi
          JOIN flash_sale_events fse ON fse.id = fsi.flash_sale_id
          WHERE fse.campaign_id = $1::uuid
          `,
          [campaign.id],
        ),
        this.db.query<{ voucher_discount_vnd: string | number | bigint }>(
          `
          SELECT COALESCE(SUM(vr.discount_vnd), 0)::bigint AS voucher_discount_vnd
          FROM voucher_redemptions vr
          JOIN promotions p ON p.id = vr.promotion_id
          WHERE p.campaign_id = $1::uuid
            AND vr.status IN ('LOCKED', 'REDEEMED')
          `,
          [campaign.id],
        ),
        this.db.query<{
          affiliate_id: string;
          affiliate_code: string;
          affiliate_name: string;
          tier_level: string;
          orders_count: string | number;
          net_revenue_vnd: string | number | bigint;
          commission_vnd: string | number | bigint;
        }>(
          `
          SELECT
            l.affiliate_id,
            MAX(l.affiliate_code) AS affiliate_code,
            MAX(a.display_name) AS affiliate_name,
            MAX(COALESCE(a.tier_level, 'MICRO')) AS tier_level,
            COUNT(*) FILTER (WHERE l.status <> 'CANCELLED')::int AS orders_count,
            COALESCE(SUM(GREATEST(0, l.net_order_basis_vnd - l.rma_clawback_basis_vnd)) FILTER (WHERE l.status <> 'CANCELLED'), 0)::bigint AS net_revenue_vnd,
            COALESCE(SUM(l.commission_vnd) FILTER (WHERE l.status <> 'CANCELLED'), 0)::bigint AS commission_vnd
          FROM affiliate_commission_ledger l
          JOIN kol_affiliates a ON a.id = l.affiliate_id
          WHERE l.campaign_id = $1::uuid OR LOWER(COALESCE(l.utm_campaign, '')) = LOWER($2)
          GROUP BY l.affiliate_id
          `,
          [campaign.id, campaign.slug],
        ),
        this.db.query<{
          affiliate_id: string;
          affiliate_code: string;
          affiliate_name: string;
          tier_level: string;
          casting_fee_vnd: string | number | bigint;
        }>(
          `
          SELECT
            ca.affiliate_id,
            ca.affiliate_code,
            a.display_name AS affiliate_name,
            COALESCE(a.tier_level, 'MICRO') AS tier_level,
            ca.casting_fee_vnd
          FROM kol_campaign_assignments ca
          JOIN kol_affiliates a ON a.id = ca.affiliate_id
          WHERE ca.campaign_id = $1::uuid
          `,
          [campaign.id],
        ),
        this.db.query<{
          affiliate_id: string;
          seeding_cogs_vnd: string | number | bigint;
        }>(
          `
          SELECT affiliate_id, COALESCE(SUM(seeding_cogs_vnd), 0)::bigint AS seeding_cogs_vnd
          FROM kol_seeding_shipments
          WHERE campaign_id = $1::uuid
          GROUP BY affiliate_id
          `,
          [campaign.id],
        ),
        this.db.query<{
          affiliate_id: string;
          casting_fee_vnd: string | number | bigint;
          kpi_bonus_vnd: string | number | bigint;
        }>(
          `
          SELECT
            affiliate_id,
            COALESCE(SUM(casting_fee_vnd), 0)::bigint AS casting_fee_vnd,
            COALESCE(SUM(kpi_bonus_vnd), 0)::bigint AS kpi_bonus_vnd
          FROM kol_payout_settlements
          WHERE campaign_id = $1::uuid
          GROUP BY affiliate_id
          `,
          [campaign.id],
        ),
      ]);

    const flashSaleDiscountVnd = Number(flashRes.rows[0]?.flash_discount_vnd ?? 0);
    const flashRevenueVnd = Number(flashRes.rows[0]?.flash_revenue_vnd ?? 0);
    const voucherDiscountVnd = Number(voucherRes.rows[0]?.voucher_discount_vnd ?? 0);

    const seedingMap = new Map<string, number>();
    let totalSeedingCogsVnd = 0;
    for (const r of seedingRes.rows) {
      const val = Number(r.seeding_cogs_vnd ?? 0);
      seedingMap.set(r.affiliate_id, val);
      totalSeedingCogsVnd += val;
    }

    const settlementMap = new Map<string, { casting: number; kpi: number }>();
    for (const r of settlementRes.rows) {
      settlementMap.set(r.affiliate_id, {
        casting: Number(r.casting_fee_vnd ?? 0),
        kpi: Number(r.kpi_bonus_vnd ?? 0),
      });
    }

    const kolMap = new Map<
      string,
      {
        affiliateId: string;
        affiliateCode: string;
        affiliateName: string;
        tierLevel: string;
        ordersCount: number;
        netCollectedRevenueVnd: number;
        commissionVnd: number;
        castingFeeVnd: number;
        kpiBonusVnd: number;
        seedingCogsVnd: number;
      }
    >();

    for (const a of kolAssignRes.rows) {
      const settled = settlementMap.get(a.affiliate_id);
      kolMap.set(a.affiliate_id, {
        affiliateId: a.affiliate_id,
        affiliateCode: a.affiliate_code,
        affiliateName: a.affiliate_name,
        tierLevel: a.tier_level,
        ordersCount: 0,
        netCollectedRevenueVnd: 0,
        commissionVnd: 0,
        castingFeeVnd: Math.max(Number(a.casting_fee_vnd ?? 0), settled?.casting ?? 0),
        kpiBonusVnd: settled?.kpi ?? 0,
        seedingCogsVnd: seedingMap.get(a.affiliate_id) ?? 0,
      });
    }

    for (const l of kolLedgerRes.rows) {
      const settled = settlementMap.get(l.affiliate_id);
      const cur = kolMap.get(l.affiliate_id) ?? {
        affiliateId: l.affiliate_id,
        affiliateCode: l.affiliate_code,
        affiliateName: l.affiliate_name,
        tierLevel: l.tier_level,
        ordersCount: 0,
        netCollectedRevenueVnd: 0,
        commissionVnd: 0,
        castingFeeVnd: settled?.casting ?? 0,
        kpiBonusVnd: settled?.kpi ?? 0,
        seedingCogsVnd: seedingMap.get(l.affiliate_id) ?? 0,
      };
      cur.ordersCount += Number(l.orders_count ?? 0);
      cur.netCollectedRevenueVnd += Number(l.net_revenue_vnd ?? 0);
      cur.commissionVnd += Number(l.commission_vnd ?? 0);
      kolMap.set(l.affiliate_id, cur);
    }

    let kolAttributedRevenueVnd = 0;
    let kolCommissionVnd = 0;
    let kolCastingFeeVnd = 0;
    let kolKpiBonusVnd = 0;

    for (const entry of kolMap.values()) {
      kolAttributedRevenueVnd += entry.netCollectedRevenueVnd;
      kolCommissionVnd += entry.commissionVnd;
      kolCastingFeeVnd += entry.castingFeeVnd;
      kolKpiBonusVnd += entry.kpiBonusVnd;
    }

    const netCollectedRevenueVnd =
      opts.overrideOrderNetRevenueVnd !== undefined
        ? Math.max(0, Math.round(opts.overrideOrderNetRevenueVnd))
        : Math.max(kolAttributedRevenueVnd, flashRevenueVnd);

    // Best-effort product WAC COGS (only computed internally; redacted for non-SUPER_ADMIN)
    const internalCogsWacVnd =
      opts.overrideCogsWacVnd !== undefined
        ? Math.max(0, Math.round(opts.overrideCogsWacVnd))
        : 0;

    const totalMarketingSpendVnd =
      flashSaleDiscountVnd +
      voucherDiscountVnd +
      kolCommissionVnd +
      kolCastingFeeVnd +
      kolKpiBonusVnd;
    const grossRoas =
      totalMarketingSpendVnd > 0
        ? Math.round((netCollectedRevenueVnd / totalMarketingSpendVnd) * 100) / 100
        : null;

    const totalInvestedWithSeeding = totalMarketingSpendVnd + totalSeedingCogsVnd;
    const trueNetProfitVnd =
      netCollectedRevenueVnd -
      internalCogsWacVnd -
      flashSaleDiscountVnd -
      voucherDiscountVnd -
      kolCommissionVnd -
      kolCastingFeeVnd -
      kolKpiBonusVnd -
      totalSeedingCogsVnd;
    const trueNetRoas =
      totalInvestedWithSeeding > 0
        ? Math.round((trueNetProfitVnd / totalInvestedWithSeeding) * 100) / 100
        : null;

    const byKol: CampaignTrueNetRoasByKolDto[] = Array.from(kolMap.values()).map((k) => {
      const kolDirectSpend = k.commissionVnd + k.castingFeeVnd + k.kpiBonusVnd;
      const kolSpendWithSeeding = kolDirectSpend + k.seedingCogsVnd;
      const kolGrossRoas =
        kolDirectSpend > 0
          ? Math.round((k.netCollectedRevenueVnd / kolDirectSpend) * 100) / 100
          : null;
      const kolTrueNetProfit =
        k.netCollectedRevenueVnd - kolSpendWithSeeding;
      const kolTrueNetRoas =
        kolSpendWithSeeding > 0
          ? Math.round((kolTrueNetProfit / kolSpendWithSeeding) * 100) / 100
          : null;

      return {
        affiliateId: k.affiliateId,
        affiliateCode: k.affiliateCode,
        affiliateName: k.affiliateName,
        tierLevel: k.tierLevel,
        ordersCount: k.ordersCount,
        netCollectedRevenueVnd: k.netCollectedRevenueVnd,
        commissionVnd: k.commissionVnd,
        castingFeeVnd: k.castingFeeVnd,
        kpiBonusVnd: k.kpiBonusVnd,
        seedingCogsVnd: allowCosts ? k.seedingCogsVnd : null,
        trueNetProfitVnd: allowCosts ? kolTrueNetProfit : null,
        trueNetRoas: allowCosts ? kolTrueNetRoas : null,
        grossRoas: kolGrossRoas,
      };
    });

    return {
      campaignId: campaign.id,
      campaignSlug: campaign.slug,
      campaignName: campaign.name,
      costRedacted: !allowCosts,
      netCollectedRevenueVnd,
      flashSaleDiscountVnd,
      voucherDiscountVnd,
      kolCommissionVnd,
      kolCastingFeeVnd,
      kolKpiBonusVnd,
      totalMarketingSpendVnd,
      grossRoas,
      cogsWacVnd: allowCosts ? internalCogsWacVnd : null,
      seedingCogsVnd: allowCosts ? totalSeedingCogsVnd : null,
      trueNetProfitVnd: allowCosts ? trueNetProfitVnd : null,
      trueNetRoas: allowCosts ? trueNetRoas : null,
      byKol,
      generatedAt: new Date().toISOString(),
    };
  }

  // ==========================================================================
  // Master Campaign Workspace Aggregator
  // ==========================================================================

  async getCampaignWorkspace(
    campaignIdOrSlug: string,
    opts: { actorRole?: string | null; includeCostDetails?: boolean } = {},
  ): Promise<CampaignWorkspaceDto> {
    const campaign = await this.campaignsService.getCampaignById(campaignIdOrSlug);

    const [
      heroSlotsRes,
      flashSalesRes,
      promotionsRes,
      bannersRes,
      kolAssignRes,
      kolSeedingsRes,
      kolSettlementsRes,
      roas,
    ] = await Promise.all([
      this.heroStageService.listHeroSlots({ campaignId: campaign.id }),
      this.campaignsService.listFlashSales({ campaignId: campaign.id }),
      this.promotionsService.listAdminPromotions({ campaignId: campaign.id, limit: 100 }),
      this.campaignsService.listPromoBanners({ campaignId: campaign.id }),
      this.db.query<KolCampaignAssignmentRow>(
        `
        SELECT ca.*, a.display_name AS affiliate_name, a.tier_level
        FROM kol_campaign_assignments ca
        JOIN kol_affiliates a ON a.id = ca.affiliate_id
        WHERE ca.campaign_id = $1::uuid
        ORDER BY ca.created_at DESC
        `,
        [campaign.id],
      ),
      this.listSeedingShipments(
        { campaignId: campaign.id },
        opts.actorRole,
        opts.includeCostDetails,
      ),
      this.listSettlements({ campaignId: campaign.id }),
      this.getCampaignTrueNetRoas(campaign.id, opts),
    ]);

    return {
      campaign,
      heroSlots: heroSlotsRes.items,
      flashSales: flashSalesRes.items,
      promotions: promotionsRes.items,
      banners: bannersRes.items,
      kolAssignments: kolAssignRes.rows.map((r) => this.mapAssignmentRow(r)),
      kolSeedings: kolSeedingsRes.items,
      kolSettlements: kolSettlementsRes.items,
      socialPosts: [],
      roas,
    };
  }
}
