import { z } from 'zod';
import { LoyaltyTier, LoyaltyTierSchema } from './auth';
import {
  BrandTypeSchema,
  CopyrightReadinessStatusSchema,
  ProductLineMerchandisingColorSwatchSchema,
} from './catalog';
import {
  optionalHttpUrlSchema,
  requiredHttpUrlSchema,
} from './shared-web/common-utils';
import { TryOnGarmentCategorySchema } from './tryon';

export { LoyaltyTier, LoyaltyTierSchema };

// ============================================================================
// Stage 8 (P1): Marketing Campaigns, Flash Sales, Promo Banners,
// Voucher Rule Engine v2, Margin Guard, Affiliate/KOL & UTM Attribution,
// 6-Flow Remarketing Automation, Loyalty/RFM/Wishlist, Lookbook Hotspots,
// Color Family Normalization & Server-Side Pixel CAPI Contracts
// ============================================================================

// ----------------------------------------------------------------------------
// 1. Marketing Campaigns, Flash Sales, Promo Banners & Safe CTA URL Guard
// ----------------------------------------------------------------------------

export const YAME_ALLOWED_CTA_HOSTS = [
  'yame.vn',
  'www.yame.vn',
  'tryvibe.vn',
  'www.tryvibe.vn',
  'localhost',
  '127.0.0.1',
] as const;

export function isSafeRelativeOrAllowlistedCtaUrl(
  rawUrl: string | null | undefined,
  allowedHosts: readonly string[] = YAME_ALLOWED_CTA_HOSTS,
): boolean {
  const u = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!u || Array.from(u).some((c) => { const n = c.charCodeAt(0); return n <= 31 || n === 127; })) return false;
  if (u.startsWith('/')) return !u.startsWith('//') && !u.startsWith('/\\');
  try {
    const p = new URL(u);
    return (p.protocol === 'https:' || p.protocol === 'http:') && allowedHosts.includes(p.hostname.toLowerCase());
  } catch { return false; }
}

export const SafeOptionalCtaUrlSchema = z
  .string()
  .trim()
  .max(1000)
  .refine((val) => !val || isSafeRelativeOrAllowlistedCtaUrl(val), {
    message: 'ctaUrl must be a safe internal relative path (/...) or an allowlisted HTTP(S) host',
  })
  .nullable()
  .optional();

export const HERO_AUTO_SLIDE_DEFAULT_MS = 5000 as const;
export const HERO_AUTO_SLIDE_MIN_MS = 2000 as const;
export const HERO_AUTO_SLIDE_MAX_MS = 30000 as const;

export const HeroAutoSlideIntervalMsSchema = z.coerce
  .number()
  .int()
  .min(HERO_AUTO_SLIDE_MIN_MS)
  .max(HERO_AUTO_SLIDE_MAX_MS)
  .default(HERO_AUTO_SLIDE_DEFAULT_MS);

export const HeroCategoryPillLabelSchema = z
  .string()
  .trim()
  .max(64)
  .nullable()
  .optional();

export const HeroDisplayMode = {
  CAROUSEL_SLIDE: 'CAROUSEL_SLIDE',
  EXCLUSIVE_TAKEOVER: 'EXCLUSIVE_TAKEOVER',
} as const;
export type HeroDisplayMode = (typeof HeroDisplayMode)[keyof typeof HeroDisplayMode];
export const HeroStageDisplayMode = HeroDisplayMode;
export type HeroStageDisplayMode = HeroDisplayMode;

export function normalizeHeroDisplayMode(raw: unknown): HeroDisplayMode {
  if (
    typeof raw === 'string' &&
    raw.trim().toUpperCase() === HeroDisplayMode.EXCLUSIVE_TAKEOVER
  ) {
    return HeroDisplayMode.EXCLUSIVE_TAKEOVER;
  }
  return HeroDisplayMode.CAROUSEL_SLIDE;
}

export const HeroStageDisplayModeSchema = z
  .string()
  .transform((val): HeroDisplayMode => normalizeHeroDisplayMode(val))
  .pipe(
    z.enum([
      HeroDisplayMode.CAROUSEL_SLIDE,
      HeroDisplayMode.EXCLUSIVE_TAKEOVER,
    ]),
  );
export const HeroDisplayModeSchema = HeroStageDisplayModeSchema;

export const CampaignType = {
  SEASONAL_DROP: 'SEASONAL_DROP',
  FLASH_SALE: 'FLASH_SALE',
  CLEARANCE: 'CLEARANCE',
  KOL_COLLAB: 'KOL_COLLAB',
  VIP_PRIVATE: 'VIP_PRIVATE',
} as const;
export type CampaignType = (typeof CampaignType)[keyof typeof CampaignType];
export const CampaignTypeSchema = z.enum([
  CampaignType.SEASONAL_DROP,
  CampaignType.FLASH_SALE,
  CampaignType.CLEARANCE,
  CampaignType.KOL_COLLAB,
  CampaignType.VIP_PRIVATE,
]);

export const CampaignStatus = {
  DRAFT: 'DRAFT',
  SCHEDULED: 'SCHEDULED',
  ACTIVE: 'ACTIVE',
  ENDED: 'ENDED',
  PAUSED: 'PAUSED',
} as const;
export type CampaignStatus = (typeof CampaignStatus)[keyof typeof CampaignStatus];
export const CampaignStatusSchema = z.enum([
  CampaignStatus.DRAFT,
  CampaignStatus.SCHEDULED,
  CampaignStatus.ACTIVE,
  CampaignStatus.ENDED,
  CampaignStatus.PAUSED,
]);

export const MarketingCampaignDtoSchema = z.object({
  id: z.string().min(1),
  code: z.string().min(1),
  slug: z.string().min(1),
  name: z.string().min(1),
  subtitle: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  type: CampaignTypeSchema,
  status: CampaignStatusSchema,
  displayMode: HeroStageDisplayModeSchema.default(HeroDisplayMode.CAROUSEL_SLIDE),
  autoSlideIntervalMs: HeroAutoSlideIntervalMsSchema,
  includeFallbackInCarousel: z.boolean().default(false),
  categoryPillLabel: HeroCategoryPillLabelSchema,
  ctaLabel: z.string().max(120).nullable().optional(),
  ctaUrl: SafeOptionalCtaUrlSchema,
  heroBannerUrl: z.string().nullable().optional(),
  mobileBannerUrl: z.string().nullable().optional(),
  themeColorHex: z.string().max(16).nullable().optional(),
  targetCategorySlugs: z.array(z.string()).default([]),
  targetProductIds: z.array(z.string()).default([]),
  targetProductSlugs: z.array(z.string()).optional(),
  linkedPromotionIds: z.array(z.string()).optional(),
  budgetVnd: z.number().int().nonnegative().nullable().optional(),
  startsAt: z.string().nullable().optional(),
  endsAt: z.string().nullable().optional(),
  seoTitle: z.string().nullable().optional(),
  seoDescription: z.string().nullable().optional(),
  ogImageUrl: z.string().nullable().optional(),
  createdBy: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type MarketingCampaignDTO = z.infer<typeof MarketingCampaignDtoSchema>;
export type MarketingCampaignDto = MarketingCampaignDTO;

export const CreateCampaignSchema = z.object({
  code: z.string().trim().min(2).max(64).optional(),
  slug: z.string().trim().min(2).max(140),
  name: z.string().trim().min(2).max(200),
  subtitle: z.string().trim().max(300).nullable().optional(),
  description: z.string().max(2000).nullable().optional(),
  type: CampaignTypeSchema.default(CampaignType.SEASONAL_DROP),
  status: CampaignStatusSchema.default(CampaignStatus.DRAFT),
  displayMode: HeroStageDisplayModeSchema.default(HeroDisplayMode.CAROUSEL_SLIDE),
  autoSlideIntervalMs: HeroAutoSlideIntervalMsSchema,
  includeFallbackInCarousel: z.boolean().default(false),
  categoryPillLabel: HeroCategoryPillLabelSchema,
  ctaLabel: z.string().trim().max(120).nullable().optional(),
  ctaUrl: SafeOptionalCtaUrlSchema,
  heroBannerUrl: z.string().max(1000).nullable().optional(),
  mobileBannerUrl: z.string().max(1000).nullable().optional(),
  themeColorHex: z.string().trim().max(16).nullable().optional(),
  targetCategorySlugs: z.array(z.string().min(1)).default([]),
  targetProductIds: z.array(z.string().min(1)).default([]),
  targetProductSlugs: z.array(z.string().min(1)).optional(),
  linkedPromotionIds: z.array(z.string().min(1)).optional(),
  budgetVnd: z.coerce.number().int().nonnegative().nullable().optional(),
  startsAt: z.string().nullable().optional(),
  endsAt: z.string().nullable().optional(),
  seoTitle: z.string().trim().max(200).nullable().optional(),
  seoDescription: z.string().trim().max(500).nullable().optional(),
  ogImageUrl: z.string().max(1000).nullable().optional(),
});
export type CreateCampaignInput = z.infer<typeof CreateCampaignSchema>;
export type CreateCampaignDto = CreateCampaignInput;
export type CreateCampaignDTO = CreateCampaignInput;

export const UpdateCampaignSchema = CreateCampaignSchema.partial().extend({
  displayMode: HeroStageDisplayModeSchema.optional(),
  autoSlideIntervalMs: z.coerce
    .number()
    .int()
    .min(HERO_AUTO_SLIDE_MIN_MS)
    .max(HERO_AUTO_SLIDE_MAX_MS)
    .optional(),
  includeFallbackInCarousel: z.boolean().optional(),
  categoryPillLabel: HeroCategoryPillLabelSchema,
});
export type UpdateCampaignInput = z.infer<typeof UpdateCampaignSchema>;
export type UpdateCampaignDto = UpdateCampaignInput;
export type UpdateCampaignDTO = UpdateCampaignInput;

/**
 * Partner Portal read-only seasonal demand signal.
 * Strictly contains schedule & target category signals only — ZERO budget, ZERO commission, ZERO margin.
 */
export const PartnerSeasonalDemandSignalDtoSchema = z
  .object({
    campaignId: z.string().min(1),
    slug: z.string().min(1),
    name: z.string().min(1),
    type: CampaignTypeSchema,
    status: CampaignStatusSchema,
    startsAt: z.string().nullable().optional(),
    endsAt: z.string().nullable().optional(),
    targetCategorySlugs: z.array(z.string()).default([]),
    demandNote: z.string().nullable().optional(),
  })
  .strict();
export type PartnerSeasonalDemandSignalDto = z.infer<typeof PartnerSeasonalDemandSignalDtoSchema>;

export const FlashSaleStatus = {
  SCHEDULED: 'SCHEDULED',
  ACTIVE: 'ACTIVE',
  ENDED: 'ENDED',
  CANCELLED: 'CANCELLED',
} as const;
export type FlashSaleStatus = (typeof FlashSaleStatus)[keyof typeof FlashSaleStatus];
export const FlashSaleStatusSchema = z.enum([
  FlashSaleStatus.SCHEDULED,
  FlashSaleStatus.ACTIVE,
  FlashSaleStatus.ENDED,
  FlashSaleStatus.CANCELLED,
]);

export const FlashSaleItemDtoSchema = z.object({
  id: z.string().min(1),
  flashSaleId: z.string().min(1),
  productId: z.string().min(1),
  skuId: z.string().min(1),
  skuCode: z.string().min(1).optional(),
  productName: z.string().optional(),
  productSlug: z.string().optional(),
  colorName: z.string().optional(),
  sizeCode: z.string().optional(),
  imageUrl: z.string().nullable().optional(),
  originalPriceVnd: z.number().int().nonnegative(),
  flashPriceVnd: z.number().int().nonnegative(),
  discountPct: z.number().min(0).max(100).optional(),
  flashQuota: z.number().int().positive(),
  flashSold: z.number().int().nonnegative(),
  remainingQuota: z.number().int().nonnegative().optional(),
  perUserLimit: z.number().int().positive().default(1),
  sortOrder: z.number().int().default(0),
});
export type FlashSaleItemDTO = z.infer<typeof FlashSaleItemDtoSchema>;
export type FlashSaleItemDto = FlashSaleItemDTO;

export const FlashSaleEventDtoSchema = z.object({
  id: z.string().min(1),
  campaignId: z.string().min(1).nullable().optional(),
  code: z.string().min(1).optional(),
  name: z.string().min(1),
  description: z.string().nullable().optional(),
  bannerUrl: z.string().nullable().optional(),
  status: FlashSaleStatusSchema,
  startsAt: z.string(),
  endsAt: z.string(),
  items: z.array(FlashSaleItemDtoSchema).default([]),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type FlashSaleEventDTO = z.infer<typeof FlashSaleEventDtoSchema>;
export type FlashSaleEventDto = FlashSaleEventDTO;

export const CreateFlashSaleItemInputSchema = z.object({
  productId: z.string().min(1),
  skuId: z.string().min(1),
  skuCode: z.string().trim().min(1).max(80).optional(),
  originalPriceVnd: z.coerce.number().int().nonnegative().optional(),
  flashPriceVnd: z.coerce.number().int().nonnegative(),
  flashQuota: z.coerce.number().int().positive().max(1_000_000),
  perUserLimit: z.coerce.number().int().positive().max(100).default(1),
  sortOrder: z.coerce.number().int().default(0),
});
export type CreateFlashSaleItemInput = z.infer<typeof CreateFlashSaleItemInputSchema>;

export const CreateFlashSaleSchema = z.object({
  campaignId: z.string().min(1).nullable().optional(),
  code: z.string().trim().min(2).max(64).optional(),
  name: z.string().trim().min(2).max(200),
  description: z.string().max(1000).nullable().optional(),
  bannerUrl: z.string().max(1000).nullable().optional(),
  status: FlashSaleStatusSchema.optional(),
  startsAt: z.string().min(1),
  endsAt: z.string().min(1),
  items: z.array(CreateFlashSaleItemInputSchema).min(1).max(500),
});
export type CreateFlashSaleInput = z.infer<typeof CreateFlashSaleSchema>;
export type CreateFlashSaleDto = CreateFlashSaleInput;
export type CreateFlashSaleDTO = CreateFlashSaleInput;

export const UpdateFlashSaleSchema = CreateFlashSaleSchema.partial();
export type UpdateFlashSaleInput = z.infer<typeof UpdateFlashSaleSchema>;
export type UpdateFlashSaleDto = UpdateFlashSaleInput;

export const ReserveFlashSaleItemSchema = z.object({
  flashSaleId: z.string().min(1).optional(),
  skuId: z.string().min(1),
  qty: z.coerce.number().int().positive().max(99).default(1),
  userId: z.string().min(1).nullable().optional(),
  orderId: z.string().min(1).optional(),
  idempotencyKey: z.string().trim().min(1).max(160).optional(),
});
export type ReserveFlashSaleItemInput = z.infer<typeof ReserveFlashSaleItemSchema>;

export const ReleaseFlashSaleItemSchema = z.object({
  flashSaleId: z.string().min(1).optional(),
  skuId: z.string().min(1).optional(),
  orderId: z.string().min(1),
  userId: z.string().min(1).nullable().optional(),
  qty: z.coerce.number().int().positive().max(99).optional(),
  reason: z.string().max(240).optional(),
});
export type ReleaseFlashSaleItemInput = z.infer<typeof ReleaseFlashSaleItemSchema>;

export const PromoBannerPlacement = {
  TOPBAR_ANNOUNCEMENT: 'TOPBAR_ANNOUNCEMENT',
  HERO_POPUP: 'HERO_POPUP',
  COLLECTION_RIBBON: 'COLLECTION_RIBBON',
} as const;
export type PromoBannerPlacement =
  (typeof PromoBannerPlacement)[keyof typeof PromoBannerPlacement];
export const PromoBannerPlacementSchema = z.enum([
  PromoBannerPlacement.TOPBAR_ANNOUNCEMENT,
  PromoBannerPlacement.HERO_POPUP,
  PromoBannerPlacement.COLLECTION_RIBBON,
]);

export const PromoBannerDtoSchema = z.object({
  id: z.string().min(1),
  campaignId: z.string().min(1).nullable().optional(),
  placement: PromoBannerPlacementSchema,
  title: z.string().min(1),
  message: z.string().min(1),
  ctaLabel: z.string().nullable().optional(),
  ctaUrl: z.string().nullable().optional(),
  badgeText: z.string().nullable().optional(),
  bgColorHex: z.string().max(16).nullable().optional(),
  textColorHex: z.string().max(16).nullable().optional(),
  imageUrl: z.string().nullable().optional(),
  priority: z.number().int().default(0),
  isActive: z.boolean(),
  dismissible: z.boolean().default(true),
  startsAt: z.string().nullable().optional(),
  endsAt: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type PromoBannerDTO = z.infer<typeof PromoBannerDtoSchema>;
export type PromoBannerDto = PromoBannerDTO;

export const CreatePromoBannerSchema = z.object({
  campaignId: z.string().min(1).nullable().optional(),
  placement: PromoBannerPlacementSchema.default(PromoBannerPlacement.TOPBAR_ANNOUNCEMENT),
  title: z.string().trim().min(1).max(160),
  message: z.string().trim().min(1).max(500),
  ctaLabel: z.string().trim().max(80).nullable().optional(),
  ctaUrl: SafeOptionalCtaUrlSchema,
  badgeText: z.string().trim().max(48).nullable().optional(),
  bgColorHex: z.string().trim().max(16).nullable().optional(),
  textColorHex: z.string().trim().max(16).nullable().optional(),
  imageUrl: z.string().max(1000).nullable().optional(),
  priority: z.coerce.number().int().default(0),
  isActive: z.boolean().default(true),
  dismissible: z.boolean().default(true),
  startsAt: z.string().nullable().optional(),
  endsAt: z.string().nullable().optional(),
});
export type CreatePromoBannerInput = z.infer<typeof CreatePromoBannerSchema>;
export type CreatePromoBannerDto = CreatePromoBannerInput;
export type CreatePromoBannerDTO = CreatePromoBannerInput;

export const UpdatePromoBannerSchema = CreatePromoBannerSchema.partial();
export type UpdatePromoBannerInput = z.infer<typeof UpdatePromoBannerSchema>;
export type UpdatePromoBannerDto = UpdatePromoBannerInput;

// ----------------------------------------------------------------------------
// 2. Voucher Rule Engine v2 & Layer-5 Safe Margin Guard
// ----------------------------------------------------------------------------

export const PromotionStackingGroup = {
  PRODUCT: 'PRODUCT',
  SHIPPING: 'SHIPPING',
  EXCLUSIVE: 'EXCLUSIVE',
} as const;
export type PromotionStackingGroup =
  (typeof PromotionStackingGroup)[keyof typeof PromotionStackingGroup];
export const PromotionStackingGroupSchema = z.enum([
  PromotionStackingGroup.PRODUCT,
  PromotionStackingGroup.SHIPPING,
  PromotionStackingGroup.EXCLUSIVE,
]);

export const PromotionBxgyRuleSchema = z.object({
  buyQty: z.coerce.number().int().positive(),
  getQty: z.coerce.number().int().positive(),
  getDiscountPct: z.coerce.number().min(1).max(100).default(100),
  targetScope: z.enum(['ALL', 'SAME_PRODUCT', 'CATEGORY', 'SKU_LIST']).optional(),
  targetCategorySlugs: z.array(z.string().min(1)).optional(),
  targetProductIds: z.array(z.string().min(1)).optional(),
});
export type PromotionBxgyRule = z.infer<typeof PromotionBxgyRuleSchema>;

export const PromotionSpendTierRuleSchema = z
  .object({
    minSubtotalVnd: z.coerce.number().int().positive(),
    discountVnd: z.coerce.number().int().nonnegative().optional(),
    discountPct: z.coerce.number().min(0).max(100).optional(),
    maxDiscountVnd: z.coerce.number().int().nonnegative().nullable().optional(),
  })
  .refine((tier) => tier.discountVnd !== undefined || tier.discountPct !== undefined, {
    message: 'Each spend tier must specify discountVnd or discountPct',
  });
export type PromotionSpendTierRule = z.infer<typeof PromotionSpendTierRuleSchema>;

export const PromotionDynamicComboRuleSchema = z.object({
  minDistinctItems: z.coerce.number().int().min(2).optional(),
  minDistinctSlots: z.coerce.number().int().min(2).optional(),
  requiredCategories: z.array(z.string().min(1)).optional(),
  discountPct: z.coerce.number().min(0).max(100).optional(),
  discountVnd: z.coerce.number().int().nonnegative().optional(),
});
export type PromotionDynamicComboRule = z.infer<typeof PromotionDynamicComboRuleSchema>;

export const PromotionRuleJsonbSchema = z.object({
  bxgy: PromotionBxgyRuleSchema.nullable().optional(),
  spendTiers: z.array(PromotionSpendTierRuleSchema).optional(),
  dynamicCombo: PromotionDynamicComboRuleSchema.nullable().optional(),
  firstOrderOnly: z.boolean().optional(),
  minLoyaltyTier: LoyaltyTierSchema.nullable().optional(),
  autoApply: z.boolean().optional(),
  targetCategorySlugs: z.array(z.string().min(1)).optional(),
  excludeFlashSaleItems: z.boolean().optional(),
});
export type PromotionRuleJsonb = z.infer<typeof PromotionRuleJsonbSchema>;

export const GenerateVoucherCodesSchema = z.object({
  count: z.coerce.number().int().positive().max(10_000),
  prefix: z.string().trim().min(1).max(24).optional(),
  length: z.coerce.number().int().min(6).max(32).default(10),
  expiresAt: z.string().nullable().optional(),
  assignedUserIds: z.array(z.string().min(1)).optional(),
});
export type GenerateVoucherCodesInput = z.infer<typeof GenerateVoucherCodesSchema>;
export type GenerateVoucherCodesDto = GenerateVoucherCodesInput;
export type GenerateVoucherCodesDTO = GenerateVoucherCodesInput;

export const VoucherCodePoolStatus = {
  AVAILABLE: 'AVAILABLE',
  LOCKED: 'LOCKED',
  REDEEMED: 'REDEEMED',
  EXPIRED: 'EXPIRED',
  REVOKED: 'REVOKED',
} as const;
export type VoucherCodePoolStatus =
  (typeof VoucherCodePoolStatus)[keyof typeof VoucherCodePoolStatus];
export const VoucherCodePoolStatusSchema = z.enum([
  VoucherCodePoolStatus.AVAILABLE,
  VoucherCodePoolStatus.LOCKED,
  VoucherCodePoolStatus.REDEEMED,
  VoucherCodePoolStatus.EXPIRED,
  VoucherCodePoolStatus.REVOKED,
]);

export const VoucherOfferKind = {
  PUBLIC: 'PUBLIC',
  BIRTHDAY: 'BIRTHDAY',
  CASHBACK: 'CASHBACK',
  CAMPAIGN: 'CAMPAIGN',
} as const;
export type VoucherOfferKind = (typeof VoucherOfferKind)[keyof typeof VoucherOfferKind];
export const VoucherOfferKindSchema = z.enum([
  VoucherOfferKind.PUBLIC,
  VoucherOfferKind.BIRTHDAY,
  VoucherOfferKind.CASHBACK,
  VoucherOfferKind.CAMPAIGN,
]);

export const VoucherCodePoolDtoSchema = z.object({
  id: z.string().min(1),
  promotionId: z.string().min(1),
  code: z.string().min(1),
  offerKind: VoucherOfferKindSchema.optional(),
  title: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  discountPercent: z.number().min(0).max(100).nullable().optional(),
  discountAmountVnd: z.number().int().nonnegative().nullable().optional(),
  minOrderVnd: z.number().int().nonnegative().optional(),
  status: VoucherCodePoolStatusSchema,
  assignedUserId: z.string().nullable().optional(),
  redeemedByUserId: z.string().nullable().optional(),
  redeemedOrderId: z.string().nullable().optional(),
  redeemedAt: z.string().nullable().optional(),
  expiresAt: z.string().nullable().optional(),
  createdAt: z.string(),
});
export type VoucherCodePoolDTO = z.infer<typeof VoucherCodePoolDtoSchema>;
export type VoucherCodePoolDto = VoucherCodePoolDTO;

/**
 * Layer-5 Safe Margin Guard check result.
 * Strictly `.strict()` so ZERO numeric cost / WAC / COGS / margin / profit fields can ever leak.
 */
export const MarginGuardResultSchema = z
  .object({
    marginGuardPassed: z.boolean(),
    code: z.enum(['MARGIN_GUARD_BLOCKED', 'MARGIN_GUARD_HITL_REQUIRED']).optional(),
    message: z.string().optional(),
  })
  .strict();
export type MarginGuardResult = z.infer<typeof MarginGuardResultSchema>;
export type MarginGuardResultDto = MarginGuardResult;

// ----------------------------------------------------------------------------
// 3. Affiliate / KOL & UTM Attribution
// ----------------------------------------------------------------------------

export const AffiliateChannelType = {
  TIKTOK: 'TIKTOK',
  INSTAGRAM: 'INSTAGRAM',
  YOUTUBE: 'YOUTUBE',
  FACEBOOK: 'FACEBOOK',
  CUSTOMER_REFERRAL: 'CUSTOMER_REFERRAL',
} as const;
export type AffiliateChannelType =
  (typeof AffiliateChannelType)[keyof typeof AffiliateChannelType];
export const AffiliateChannelTypeSchema = z.enum([
  AffiliateChannelType.TIKTOK,
  AffiliateChannelType.INSTAGRAM,
  AffiliateChannelType.YOUTUBE,
  AffiliateChannelType.FACEBOOK,
  AffiliateChannelType.CUSTOMER_REFERRAL,
]);

export const AffiliateStatus = {
  ACTIVE: 'ACTIVE',
  PAUSED: 'PAUSED',
  SUSPENDED: 'SUSPENDED',
} as const;
export type AffiliateStatus = (typeof AffiliateStatus)[keyof typeof AffiliateStatus];
export const AffiliateStatusSchema = z.enum([
  AffiliateStatus.ACTIVE,
  AffiliateStatus.PAUSED,
  AffiliateStatus.SUSPENDED,
]);

export const KolTierLevel = {
  NANO: 'NANO',
  MICRO: 'MICRO',
  MACRO: 'MACRO',
  AMBASSADOR: 'AMBASSADOR',
} as const;
export type KolTierLevel = (typeof KolTierLevel)[keyof typeof KolTierLevel];
export const KolTierLevelSchema = z.enum([
  KolTierLevel.NANO,
  KolTierLevel.MICRO,
  KolTierLevel.MACRO,
  KolTierLevel.AMBASSADOR,
]);

export const KolCommissionTierRuleSchema = z.object({
  minRevenueVnd: z.coerce.number().int().nonnegative(),
  maxRevenueVnd: z.coerce.number().int().positive().nullable().optional(),
  rateBps: z.coerce.number().int().min(0).max(5000),
  ratePct: z.coerce.number().min(0).max(50).optional(),
  kpiBonusVnd: z.coerce.number().int().nonnegative().default(0),
});
export type KolCommissionTierRule = z.infer<typeof KolCommissionTierRuleSchema>;

export const KolAffiliateDtoSchema = z.object({
  id: z.string().min(1),
  userId: z.string().nullable().optional(),
  code: z.string().min(1),
  displayName: z.string().min(1),
  email: z.string().email().nullable().optional(),
  phone: z.string().nullable().optional(),
  channelType: AffiliateChannelTypeSchema,
  socialHandle: z.string().nullable().optional(),
  tierLevel: KolTierLevelSchema.optional(),
  fixedCastingFeeVnd: z.number().int().nonnegative().optional(),
  commissionRateBps: z.number().int().min(0).max(5000),
  commissionRatePct: z.number().min(0).max(50).optional(),
  commissionTiersJsonb: z.array(KolCommissionTierRuleSchema).optional(),
  status: AffiliateStatusSchema,
  bankBin: z.string().nullable().optional(),
  bankName: z.string().nullable().optional(),
  bankAccountNo: z.string().nullable().optional(),
  bankAccountHolder: z.string().nullable().optional(),
  taxCodeOrCccd: z.string().nullable().optional(),
  pitWithholdingEnabled: z.boolean().optional(),
  linkedVoucherCode: z.string().nullable().optional(),
  diamondPerkGranted: z.boolean().optional(),
  totalClicks: z.number().int().nonnegative().optional(),
  totalOrders: z.number().int().nonnegative().optional(),
  totalNetRevenueVnd: z.number().int().nonnegative().optional(),
  totalCommissionVnd: z.number().int().nonnegative().optional(),
  approvedCommissionVnd: z.number().int().nonnegative().optional(),
  paidCommissionVnd: z.number().int().nonnegative().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export const KolAffiliateSchema = KolAffiliateDtoSchema;
export type KolAffiliateDTO = z.infer<typeof KolAffiliateDtoSchema>;
export type KolAffiliateDto = KolAffiliateDTO;
export type KolAffiliate = KolAffiliateDTO;

export const CreateAffiliateSchema = z.object({
  userId: z.string().min(1).nullable().optional(),
  code: z.string().trim().min(2).max(40),
  displayName: z.string().trim().min(2).max(160),
  email: z.string().trim().email().nullable().optional(),
  phone: z.string().trim().min(8).max(24).nullable().optional(),
  channelType: AffiliateChannelTypeSchema,
  socialHandle: z.string().trim().max(120).nullable().optional(),
  tierLevel: KolTierLevelSchema.default(KolTierLevel.MICRO),
  fixedCastingFeeVnd: z.coerce.number().int().nonnegative().default(0),
  commissionRateBps: z.coerce.number().int().min(0).max(5000).default(800),
  commissionTiersJsonb: z.array(KolCommissionTierRuleSchema).optional(),
  status: AffiliateStatusSchema.default(AffiliateStatus.ACTIVE),
  bankBin: z.string().trim().max(16).nullable().optional(),
  bankName: z.string().trim().max(120).nullable().optional(),
  bankAccountNo: z.string().trim().max(64).nullable().optional(),
  bankAccountHolder: z.string().trim().max(160).nullable().optional(),
  taxCodeOrCccd: z.string().trim().max(32).nullable().optional(),
  pitWithholdingEnabled: z.boolean().default(true),
  linkedVoucherCode: z.string().trim().max(64).nullable().optional(),
});
export type CreateAffiliateInput = z.infer<typeof CreateAffiliateSchema>;
export type CreateAffiliateDto = CreateAffiliateInput;
export type CreateAffiliateDTO = CreateAffiliateInput;

export const UpdateAffiliateSchema = CreateAffiliateSchema.partial();
export type UpdateAffiliateInput = z.infer<typeof UpdateAffiliateSchema>;
export type UpdateAffiliateDto = UpdateAffiliateInput;
export type UpdateAffiliateDTO = UpdateAffiliateInput;

export const TrackAttributionSchema = z.object({
  utmSource: z.string().trim().max(80).nullable().optional(),
  utmMedium: z.string().trim().max(80).nullable().optional(),
  utmCampaign: z.string().trim().max(120).nullable().optional(),
  utmContent: z.string().trim().max(120).nullable().optional(),
  affiliateCode: z.string().trim().max(40).nullable().optional(),
  referralCode: z.string().trim().max(40).nullable().optional(),
  landingPath: z.string().trim().max(1000).nullable().optional(),
  visitorHash: z.string().trim().max(128).nullable().optional(),
  referrerUrl: z.string().trim().max(1000).nullable().optional(),
});
export type TrackAttributionInput = z.infer<typeof TrackAttributionSchema>;
export type TrackAttributionDto = TrackAttributionInput;
export type TrackAttributionDTO = TrackAttributionInput;

export const AffiliateAttributionSource = {
  REF_LINK: 'REF_LINK',
  VOUCHER: 'VOUCHER',
  VOUCHER_CODE: 'VOUCHER_CODE',
  SHORTLINK_UTM: 'SHORTLINK_UTM',
  MARKETPLACE_CREATOR: 'MARKETPLACE_CREATOR',
  TIKTOK_CREATOR: 'TIKTOK_CREATOR',
  SHOPEE_AFFILIATE: 'SHOPEE_AFFILIATE',
} as const;
export type AffiliateAttributionSource =
  (typeof AffiliateAttributionSource)[keyof typeof AffiliateAttributionSource];
export const AffiliateAttributionSourceSchema = z.enum([
  AffiliateAttributionSource.REF_LINK,
  AffiliateAttributionSource.VOUCHER,
  AffiliateAttributionSource.VOUCHER_CODE,
  AffiliateAttributionSource.SHORTLINK_UTM,
  AffiliateAttributionSource.MARKETPLACE_CREATOR,
  AffiliateAttributionSource.TIKTOK_CREATOR,
  AffiliateAttributionSource.SHOPEE_AFFILIATE,
]);

export const AffiliateCommissionStatus = {
  PENDING: 'PENDING',
  APPROVED: 'APPROVED',
  PAID: 'PAID',
  CLAWBACK_RMA: 'CLAWBACK_RMA',
  CANCELLED: 'CANCELLED',
} as const;
export type AffiliateCommissionStatus =
  (typeof AffiliateCommissionStatus)[keyof typeof AffiliateCommissionStatus];
export const AffiliateCommissionStatusSchema = z.enum([
  AffiliateCommissionStatus.PENDING,
  AffiliateCommissionStatus.APPROVED,
  AffiliateCommissionStatus.PAID,
  AffiliateCommissionStatus.CLAWBACK_RMA,
  AffiliateCommissionStatus.CANCELLED,
]);

export const AffiliateCommissionDtoSchema = z.object({
  id: z.string().min(1),
  campaignId: z.string().min(1).nullable().optional(),
  affiliateId: z.string().min(1),
  affiliateCode: z.string().optional(),
  affiliateName: z.string().optional(),
  orderId: z.string().min(1),
  orderCode: z.string().min(1),
  customerId: z.string().nullable().optional(),
  attributionSource: AffiliateAttributionSourceSchema.optional(),
  appliedTierLabel: z.string().nullable().optional(),
  netOrderBasisVnd: z.number().int().nonnegative(),
  commissionRateBps: z.number().int().min(0).max(5000),
  commissionAmountVnd: z.number().int().nonnegative(),
  kpiBonusVnd: z.number().int().nonnegative().optional(),
  clawbackAmountVnd: z.number().int().nonnegative().default(0),
  netPayableCommissionVnd: z.number().int().nonnegative().optional(),
  status: AffiliateCommissionStatusSchema,
  unlockAfterAt: z.string().nullable().optional(),
  approvedAt: z.string().nullable().optional(),
  paidAt: z.string().nullable().optional(),
  payoutBatchRef: z.string().nullable().optional(),
  rmaId: z.string().nullable().optional(),
  note: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AffiliateCommissionDTO = z.infer<typeof AffiliateCommissionDtoSchema>;
export type AffiliateCommissionDto = AffiliateCommissionDTO;

export const CreateAffiliatePayoutSchema = z.object({
  commissionIds: z.array(z.string().min(1)).min(1).max(500),
  payoutBatchRef: z.string().trim().min(2).max(120).optional(),
  note: z.string().max(500).optional(),
});
export type CreateAffiliatePayoutInput = z.infer<typeof CreateAffiliatePayoutSchema>;
export type CreateAffiliatePayoutDto = CreateAffiliatePayoutInput;
export type CreateAffiliatePayoutDTO = CreateAffiliatePayoutInput;

export const AttributionChannelMetricSchema = z.object({
  key: z.string().min(1),
  label: z.string().optional(),
  clicks: z.number().int().nonnegative(),
  orders: z.number().int().nonnegative(),
  conversionRatePct: z.number().min(0).max(100).optional(),
  netRevenueVnd: z.number().int().nonnegative(),
  commissionVnd: z.number().int().nonnegative().default(0),
  spendVnd: z.number().int().nonnegative().optional(),
  roas: z.number().nonnegative().nullable().optional(),
  cacVnd: z.number().int().nonnegative().nullable().optional(),
});
export type AttributionChannelMetric = z.infer<typeof AttributionChannelMetricSchema>;

export const AttributionAnalyticsDtoSchema = z.object({
  dateFrom: z.string().optional(),
  dateTo: z.string().optional(),
  totalClicks: z.number().int().nonnegative(),
  totalAttributedOrders: z.number().int().nonnegative(),
  totalAttributedRevenueVnd: z.number().int().nonnegative(),
  totalCommissionVnd: z.number().int().nonnegative(),
  totalMarketingSpendVnd: z.number().int().nonnegative().optional(),
  blendedRoas: z.number().nonnegative().nullable().optional(),
  estimatedCacVnd: z.number().int().nonnegative().nullable().optional(),
  bySource: z.array(AttributionChannelMetricSchema).default([]),
  byCampaign: z.array(AttributionChannelMetricSchema).default([]),
  byKol: z.array(AttributionChannelMetricSchema).default([]),
  generatedAt: z.string(),
});
export type AttributionAnalyticsDTO = z.infer<typeof AttributionAnalyticsDtoSchema>;
export type AttributionAnalyticsDto = AttributionAnalyticsDTO;

// ----------------------------------------------------------------------------
// 4. Loyalty, Wishlist & RFM Segmentation
// ----------------------------------------------------------------------------

export const LoyaltyTxType = {
  EARN_ORDER: 'EARN_ORDER',
  EARN_REVIEW: 'EARN_REVIEW',
  EARN_REFERRAL: 'EARN_REFERRAL',
  REDEEM_CHECKOUT: 'REDEEM_CHECKOUT',
  CLAWBACK_RMA: 'CLAWBACK_RMA',
  EXPIRE: 'EXPIRE',
  ADMIN_ADJUST: 'ADMIN_ADJUST',
} as const;
export type LoyaltyTxType = (typeof LoyaltyTxType)[keyof typeof LoyaltyTxType];
export const LoyaltyTxTypeSchema = z.enum([
  LoyaltyTxType.EARN_ORDER,
  LoyaltyTxType.EARN_REVIEW,
  LoyaltyTxType.EARN_REFERRAL,
  LoyaltyTxType.REDEEM_CHECKOUT,
  LoyaltyTxType.CLAWBACK_RMA,
  LoyaltyTxType.EXPIRE,
  LoyaltyTxType.ADMIN_ADJUST,
]);

export const LoyaltyPointLedgerDtoSchema = z.object({
  id: z.string().min(1),
  userId: z.string().min(1),
  txType: LoyaltyTxTypeSchema,
  pointsDelta: z.number().int(),
  balanceAfter: z.number().int().nonnegative(),
  orderId: z.string().nullable().optional(),
  orderCode: z.string().nullable().optional(),
  referenceId: z.string().nullable().optional(),
  idempotencyKey: z.string().min(1),
  note: z.string().nullable().optional(),
  actorId: z.string().nullable().optional(),
  createdAt: z.string(),
});
export type LoyaltyPointLedgerDTO = z.infer<typeof LoyaltyPointLedgerDtoSchema>;
export type LoyaltyPointLedgerDto = LoyaltyPointLedgerDTO;

export const LoyaltyWalletDtoSchema = z.object({
  userId: z.string().min(1),
  availablePoints: z.number().int().nonnegative(),
  lifetimePointsEarned: z.number().int().nonnegative(),
  lifetimePointsRedeemed: z.number().int().nonnegative().optional(),
  lifetimeSpendVnd: z.number().int().nonnegative(),
  rolling12mSpendVnd: z.number().int().nonnegative().optional(),
  vipDiscountPct: z.number().int().min(5).max(15).optional(),
  nextVipDiscountPct: z.number().int().min(5).max(15).nullable().optional(),
  remainingToNextVipPctVnd: z.number().int().nonnegative().optional(),
  vipBarcode: z.string().nullable().optional(),
  vipBarcodeExpiresAt: z.string().nullable().optional(),
  currentTier: LoyaltyTierSchema,
  nextTier: LoyaltyTierSchema.nullable().optional(),
  nextTierThresholdVnd: z.number().int().nonnegative().nullable().optional(),
  remainingToNextTierVnd: z.number().int().nonnegative().optional(),
  pointValueVnd: z.number().int().positive().default(1000),
  availableValueVnd: z.number().int().nonnegative().optional(),
  maxRedeemPct: z.number().min(0).max(100).default(20),
  referralCode: z.string().nullable().optional(),
  birthdayVoucherYear: z.number().int().nullable().optional(),
  birthdayVoucherEligible: z.boolean().optional(),
  ledger: z.array(LoyaltyPointLedgerDtoSchema).optional(),
  updatedAt: z.string(),
});
export type LoyaltyWalletDTO = z.infer<typeof LoyaltyWalletDtoSchema>;
export type LoyaltyWalletDto = LoyaltyWalletDTO;

export const PosVipLookupResultDtoSchema = z.object({
  userId: z.string().min(1),
  fullName: z.string().min(1),
  maskedPhone: z.string().min(1),
  currentTier: LoyaltyTierSchema,
  vipDiscountPct: z.number().int().min(5).max(15),
  lifetimeSpendVnd: z.number().int().nonnegative(),
  rolling12mSpendVnd: z.number().int().nonnegative(),
  availableVouchers: z.array(VoucherCodePoolDtoSchema).default([]),
});
export type PosVipLookupResultDto = z.infer<typeof PosVipLookupResultDtoSchema>;

export const AdminAdjustLoyaltyPointsSchema = z.object({
  pointsDelta: z.coerce.number().int().refine((v) => v !== 0, {
    message: 'pointsDelta must be non-zero',
  }),
  reason: z.string().trim().min(3).max(500),
  idempotencyKey: z.string().trim().min(1).max(160).optional(),
});
export type AdminAdjustLoyaltyPointsInput = z.infer<typeof AdminAdjustLoyaltyPointsSchema>;
export type AdminAdjustLoyaltyPointsDto = AdminAdjustLoyaltyPointsInput;
export type AdminAdjustLoyaltyPointsDTO = AdminAdjustLoyaltyPointsInput;

export const RfmSegment = {
  CHAMPIONS: 'CHAMPIONS',
  LOYAL: 'LOYAL',
  POTENTIAL: 'POTENTIAL',
  AT_RISK: 'AT_RISK',
  HIBERNATING: 'HIBERNATING',
  NEW_VIP: 'NEW_VIP',
} as const;
export type RfmSegment = (typeof RfmSegment)[keyof typeof RfmSegment];
export const RfmSegmentSchema = z.enum([
  RfmSegment.CHAMPIONS,
  RfmSegment.LOYAL,
  RfmSegment.POTENTIAL,
  RfmSegment.AT_RISK,
  RfmSegment.HIBERNATING,
  RfmSegment.NEW_VIP,
]);

export const CustomerRfmSnapshotDtoSchema = z.object({
  userId: z.string().min(1),
  email: z.string().email().nullable().optional(),
  fullName: z.string().nullable().optional(),
  recencyDays: z.number().int().nonnegative(),
  frequencyCount: z.number().int().nonnegative(),
  monetaryVnd: z.number().int().nonnegative(),
  rScore: z.number().int().min(1).max(5),
  fScore: z.number().int().min(1).max(5),
  mScore: z.number().int().min(1).max(5),
  rfmScore: z.string().optional(),
  segment: RfmSegmentSchema,
  computedAt: z.string(),
});
export type CustomerRfmSnapshotDTO = z.infer<typeof CustomerRfmSnapshotDtoSchema>;
export type CustomerRfmSnapshotDto = CustomerRfmSnapshotDTO;

export const CustomerWishlistItemDtoSchema = z.object({
  id: z.string().min(1),
  userId: z.string().min(1),
  productId: z.string().min(1),
  preferredSkuId: z.string().nullable().optional(),
  priceAtSaveVnd: z.number().int().nonnegative(),
  currentPriceVnd: z.number().int().nonnegative().optional(),
  priceDropped: z.boolean().optional(),
  priceDropAlertEnabled: z.boolean().optional(),
  productSlug: z.string().optional(),
  productName: z.string().optional(),
  imageUrl: z.string().nullable().optional(),
  inStock: z.boolean().optional(),
  createdAt: z.string(),
});
export type CustomerWishlistItemDTO = z.infer<typeof CustomerWishlistItemDtoSchema>;
export type CustomerWishlistItemDto = CustomerWishlistItemDTO;

export const AddWishlistItemSchema = z.object({
  productId: z.string().min(1),
  preferredSkuId: z.string().min(1).nullable().optional(),
  priceAtSaveVnd: z.coerce.number().int().nonnegative().optional(),
});
export type AddWishlistItemInput = z.infer<typeof AddWishlistItemSchema>;
export type AddWishlistItemDto = AddWishlistItemInput;
export type AddWishlistItemDTO = AddWishlistItemInput;

// ----------------------------------------------------------------------------
// 5. 6-Flow Remarketing Automation, Alerts, Broadcasts & Preferences
// ----------------------------------------------------------------------------

export const AutomationFlowCode = {
  ABANDONED_CART: 'ABANDONED_CART',
  TRYON_SCARCITY_2H: 'TRYON_SCARCITY_2H',
  BACK_IN_STOCK: 'BACK_IN_STOCK',
  WISHLIST_PRICE_DROP: 'WISHLIST_PRICE_DROP',
  POST_DELIVERY_REVIEW: 'POST_DELIVERY_REVIEW',
  VIP_WINBACK: 'VIP_WINBACK',
} as const;
export type AutomationFlowCode = (typeof AutomationFlowCode)[keyof typeof AutomationFlowCode];
export const AutomationFlowCodeSchema = z.enum([
  AutomationFlowCode.ABANDONED_CART,
  AutomationFlowCode.TRYON_SCARCITY_2H,
  AutomationFlowCode.BACK_IN_STOCK,
  AutomationFlowCode.WISHLIST_PRICE_DROP,
  AutomationFlowCode.POST_DELIVERY_REVIEW,
  AutomationFlowCode.VIP_WINBACK,
]);

export const AutomationChannelPriority = {
  EMAIL_THEN_ZNS: 'EMAIL_THEN_ZNS',
  EMAIL_ONLY: 'EMAIL_ONLY',
  ZNS_ONLY: 'ZNS_ONLY',
} as const;
export type AutomationChannelPriority =
  (typeof AutomationChannelPriority)[keyof typeof AutomationChannelPriority];
export const AutomationChannelPrioritySchema = z.enum([
  AutomationChannelPriority.EMAIL_THEN_ZNS,
  AutomationChannelPriority.EMAIL_ONLY,
  AutomationChannelPriority.ZNS_ONLY,
]);

export const AutomationEnrollmentStatus = {
  SCHEDULED: 'SCHEDULED',
  SENT: 'SENT',
  CONVERTED: 'CONVERTED',
  SUPPRESSED: 'SUPPRESSED',
  FAILED: 'FAILED',
} as const;
export type AutomationEnrollmentStatus =
  (typeof AutomationEnrollmentStatus)[keyof typeof AutomationEnrollmentStatus];
export const AutomationEnrollmentStatusSchema = z.enum([
  AutomationEnrollmentStatus.SCHEDULED,
  AutomationEnrollmentStatus.SENT,
  AutomationEnrollmentStatus.CONVERTED,
  AutomationEnrollmentStatus.SUPPRESSED,
  AutomationEnrollmentStatus.FAILED,
]);

export const AutomationFlowFunnelStatsSchema = z.object({
  scheduled: z.number().int().nonnegative().default(0),
  sent: z.number().int().nonnegative().default(0),
  converted: z.number().int().nonnegative().default(0),
  suppressed: z.number().int().nonnegative().default(0),
  failed: z.number().int().nonnegative().default(0),
});
export type AutomationFlowFunnelStats = z.infer<typeof AutomationFlowFunnelStatsSchema>;

export const AutomationFlowDtoSchema = z.object({
  flowCode: AutomationFlowCodeSchema,
  name: z.string().min(1),
  description: z.string().nullable().optional(),
  isEnabled: z.boolean(),
  delayMinutes: z.number().int().nonnegative(),
  channelPriority: AutomationChannelPrioritySchema,
  templateCode: z.string().nullable().optional(),
  configJsonb: z.record(z.unknown()).optional(),
  stats: AutomationFlowFunnelStatsSchema.optional(),
  updatedAt: z.string(),
});
export type AutomationFlowDTO = z.infer<typeof AutomationFlowDtoSchema>;
export type AutomationFlowDto = AutomationFlowDTO;

export const UpdateAutomationFlowSchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  description: z.string().max(500).nullable().optional(),
  isEnabled: z.boolean().optional(),
  delayMinutes: z.coerce.number().int().nonnegative().max(525_600).optional(),
  channelPriority: AutomationChannelPrioritySchema.optional(),
  templateCode: z.string().trim().max(120).nullable().optional(),
  configJsonb: z.record(z.unknown()).optional(),
});
export type UpdateAutomationFlowInput = z.infer<typeof UpdateAutomationFlowSchema>;
export type UpdateAutomationFlowDto = UpdateAutomationFlowInput;
export type UpdateAutomationFlowDTO = UpdateAutomationFlowInput;

export const AutomationEnrollmentDtoSchema = z.object({
  id: z.string().min(1),
  campaignId: z.string().min(1).nullable().optional(),
  flowCode: AutomationFlowCodeSchema,
  dedupeKey: z.string().min(1),
  userId: z.string().nullable().optional(),
  email: z.string().email().nullable().optional(),
  phone: z.string().nullable().optional(),
  channel: z.enum(['EMAIL', 'ZALO_ZNS', 'SMS']).nullable().optional(),
  status: AutomationEnrollmentStatusSchema,
  suppressionReason: z.string().nullable().optional(),
  scheduledFor: z.string(),
  sentAt: z.string().nullable().optional(),
  convertedAt: z.string().nullable().optional(),
  payloadJsonb: z.record(z.unknown()).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AutomationEnrollmentDTO = z.infer<typeof AutomationEnrollmentDtoSchema>;
export type AutomationEnrollmentDto = AutomationEnrollmentDTO;

export const BackInStockSubscribeSchema = z.object({
  productId: z.string().min(1).optional(),
  skuId: z.string().min(1),
  skuCode: z.string().trim().min(1).max(80).optional(),
  sizeCode: z.string().trim().min(1).max(16).optional(),
  email: z.string().trim().email(),
  phone: z.string().trim().min(8).max(24).nullable().optional(),
  userId: z.string().min(1).nullable().optional(),
});
export type BackInStockSubscribeInput = z.infer<typeof BackInStockSubscribeSchema>;
export type BackInStockSubscribeDto = BackInStockSubscribeInput;
export type BackInStockSubscribeDTO = BackInStockSubscribeInput;

export const PriceDropSubscribeSchema = z.object({
  productId: z.string().min(1),
  skuId: z.string().min(1).nullable().optional(),
  targetPriceVnd: z.coerce.number().int().positive().nullable().optional(),
  email: z.string().trim().email().optional(),
  userId: z.string().min(1).optional(),
});
export type PriceDropSubscribeInput = z.infer<typeof PriceDropSubscribeSchema>;
export type PriceDropSubscribeDto = PriceDropSubscribeInput;
export type PriceDropSubscribeDTO = PriceDropSubscribeInput;

export const MarketingBroadcastStatus = {
  DRAFT: 'DRAFT',
  SCHEDULED: 'SCHEDULED',
  SENDING: 'SENDING',
  COMPLETED: 'COMPLETED',
  CANCELLED: 'CANCELLED',
} as const;
export type MarketingBroadcastStatus =
  (typeof MarketingBroadcastStatus)[keyof typeof MarketingBroadcastStatus];
export const MarketingBroadcastStatusSchema = z.enum([
  MarketingBroadcastStatus.DRAFT,
  MarketingBroadcastStatus.SCHEDULED,
  MarketingBroadcastStatus.SENDING,
  MarketingBroadcastStatus.COMPLETED,
  MarketingBroadcastStatus.CANCELLED,
]);

export const MarketingBroadcastDtoSchema = z.object({
  id: z.string().min(1),
  campaignId: z.string().min(1).nullable().optional(),
  title: z.string().min(1),
  subject: z.string().min(1),
  body: z.string().min(1),
  channel: z.enum(['EMAIL', 'ZALO_ZNS', 'EMAIL_AND_ZNS']),
  targetRfmSegments: z.array(RfmSegmentSchema).default([]),
  targetLoyaltyTiers: z.array(LoyaltyTierSchema).optional(),
  voucherCode: z.string().nullable().optional(),
  status: MarketingBroadcastStatusSchema,
  scheduledFor: z.string().nullable().optional(),
  sentAt: z.string().nullable().optional(),
  totalTargeted: z.number().int().nonnegative().default(0),
  totalSent: z.number().int().nonnegative().default(0),
  totalSuppressed: z.number().int().nonnegative().default(0),
  createdBy: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type MarketingBroadcastDTO = z.infer<typeof MarketingBroadcastDtoSchema>;
export type MarketingBroadcastDto = MarketingBroadcastDTO;

export const CreateMarketingBroadcastSchema = z.object({
  campaignId: z.string().min(1).nullable().optional(),
  title: z.string().trim().min(2).max(200),
  subject: z.string().trim().min(2).max(240),
  body: z.string().trim().min(2).max(10_000),
  channel: z.enum(['EMAIL', 'ZALO_ZNS', 'EMAIL_AND_ZNS']).default('EMAIL'),
  targetRfmSegments: z.array(RfmSegmentSchema).default([]),
  targetLoyaltyTiers: z.array(LoyaltyTierSchema).optional(),
  voucherCode: z.string().trim().max(64).nullable().optional(),
  scheduledFor: z.string().nullable().optional(),
  sendNow: z.boolean().optional(),
});
export type CreateMarketingBroadcastInput = z.infer<typeof CreateMarketingBroadcastSchema>;
export type CreateMarketingBroadcastDto = CreateMarketingBroadcastInput;
export type CreateMarketingBroadcastDTO = CreateMarketingBroadcastInput;

export const CustomerChannelPreferencesSchema = z.object({
  userId: z.string().min(1).optional(),
  marketingEmailOptIn: z.boolean().default(true),
  marketingZnsOptIn: z.boolean().default(false),
  maxMktPerWeek: z.coerce.number().int().min(0).max(14).default(2),
  quietHoursStart: z.coerce.number().int().min(0).max(23).default(22),
  quietHoursEnd: z.coerce.number().int().min(0).max(23).default(8),
  timezone: z.string().trim().min(1).max(64).default('Asia/Ho_Chi_Minh'),
  updatedAt: z.string().optional(),
});
export type CustomerChannelPreferences = z.infer<typeof CustomerChannelPreferencesSchema>;
export type CustomerChannelPreferencesDto = CustomerChannelPreferences;
export type CustomerChannelPreferencesDTO = CustomerChannelPreferences;

export const NewsletterSubscribeSchema = z.object({
  email: z.string().trim().email(),
  fullName: z.string().trim().max(120).nullable().optional(),
  source: z.string().trim().max(64).default('STOREFRONT_FOOTER'),
  utmSource: z.string().trim().max(80).nullable().optional(),
  utmCampaign: z.string().trim().max(120).nullable().optional(),
});
export type NewsletterSubscribeInput = z.infer<typeof NewsletterSubscribeSchema>;
export type NewsletterSubscribeDto = NewsletterSubscribeInput;
export type NewsletterSubscribeDTO = NewsletterSubscribeInput;

// ----------------------------------------------------------------------------
// 6. Lookbook Hotspots, Color Family Normalization & Server-Side Pixel CAPI
// ----------------------------------------------------------------------------

export const LookbookCollectionType = {
  OCCASION: 'OCCASION',
  SEASONAL: 'SEASONAL',
  EDITORIAL: 'EDITORIAL',
} as const;
export type LookbookCollectionType =
  (typeof LookbookCollectionType)[keyof typeof LookbookCollectionType];
export const LookbookCollectionTypeSchema = z.enum([
  LookbookCollectionType.OCCASION,
  LookbookCollectionType.SEASONAL,
  LookbookCollectionType.EDITORIAL,
]);

export const LookbookHotspotSizeOptionSchema = z.object({
  skuId: z.string().min(1),
  skuCode: z.string().optional(),
  sizeCode: z.string().min(1),
  colorName: z.string().optional(),
  salePriceVnd: z.number().int().nonnegative(),
  inStock: z.boolean(),
  availableQty: z.number().int().nonnegative().optional(),
});
export type LookbookHotspotSizeOption = z.infer<typeof LookbookHotspotSizeOptionSchema>;

export const LookbookHotspotDtoSchema = z.object({
  id: z.string().min(1),
  collectionType: LookbookCollectionTypeSchema,
  collectionId: z.string().min(1),
  productId: z.string().min(1),
  skuId: z.string().nullable().optional(),
  pinXPct: z.number().min(0).max(100),
  pinYPct: z.number().min(0).max(100),
  label: z.string().nullable().optional(),
  labelVi: z.string().nullable().optional(),
  slotLabel: z.string().nullable().optional(),
  sortOrder: z.number().int().default(0),
  productSlug: z.string().optional(),
  productName: z.string().optional(),
  minPriceVnd: z.number().int().nonnegative().optional(),
  salePriceVnd: z.number().int().nonnegative().optional(),
  originalPriceVnd: z.number().int().nonnegative().optional(),
  imageUrl: z.string().nullable().optional(),
  isTryonEnabled: z.boolean().optional(),
  availableSizes: z.array(LookbookHotspotSizeOptionSchema).optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
});
export type LookbookHotspotDTO = z.infer<typeof LookbookHotspotDtoSchema>;
export type LookbookHotspotDto = LookbookHotspotDTO;

export const LookbookHotspotSchema = z.object({
  id: z.string().min(1).optional(),
  collectionType: LookbookCollectionTypeSchema.optional(),
  collectionId: z.string().min(1).optional(),
  articleId: z.string().min(1).nullable().optional(),
  productId: z.string().min(1),
  skuId: z.string().min(1).nullable().optional(),
  pinXPct: z.coerce.number().min(0).max(100),
  pinYPct: z.coerce.number().min(0).max(100),
  label: z.string().trim().max(120).nullable().optional(),
  labelVi: z.string().trim().max(120).nullable().optional(),
  slotLabel: z.string().trim().max(64).nullable().optional(),
  sortOrder: z.coerce.number().int().default(0),
  productSlug: z.string().optional(),
  productName: z.string().optional(),
  minPriceVnd: z.number().int().nonnegative().optional(),
  salePriceVnd: z.number().int().nonnegative().optional(),
  originalPriceVnd: z.number().int().nonnegative().optional(),
  imageUrl: z.string().nullable().optional(),
  isTryonEnabled: z.boolean().optional(),
  availableSizes: z.array(LookbookHotspotSizeOptionSchema).optional(),
});
export type LookbookHotspot = z.infer<typeof LookbookHotspotSchema>;

export const UpsertLookbookHotspotItemSchema = z.object({
  productId: z.string().min(1),
  skuId: z.string().min(1).nullable().optional(),
  pinXPct: z.coerce.number().min(0).max(100),
  pinYPct: z.coerce.number().min(0).max(100),
  label: z.string().trim().max(120).nullable().optional(),
  labelVi: z.string().trim().max(120).nullable().optional(),
  slotLabel: z.string().trim().max(64).nullable().optional(),
  sortOrder: z.coerce.number().int().default(0),
});
export type UpsertLookbookHotspotItem = z.infer<typeof UpsertLookbookHotspotItemSchema>;

export const UpsertLookbookHotspotsSchema = z.object({
  collectionType: LookbookCollectionTypeSchema.optional(),
  hotspots: z.array(UpsertLookbookHotspotItemSchema).max(30),
});
export type UpsertLookbookHotspotsInput = z.infer<typeof UpsertLookbookHotspotsSchema>;
export type UpsertLookbookHotspotsDto = UpsertLookbookHotspotsInput;
export type UpsertLookbookHotspotsDTO = UpsertLookbookHotspotsInput;

export interface ColorFamilyEntry {
  readonly slug: string;
  readonly label: string;
  readonly hex: string;
}

export const COLOR_FAMILY_CATALOG: readonly ColorFamilyEntry[] = [
  { slug: 'kem', label: 'Kem', hex: '#F3E9D7' },
  { slug: 'den', label: 'Đen', hex: '#1C1410' },
  { slug: 'trang', label: 'Trắng', hex: '#FAF8F5' },
  { slug: 'nau', label: 'Nâu', hex: '#6F4E37' },
  { slug: 'be', label: 'Be', hex: '#D8C5A8' },
  { slug: 'reu', label: 'Rêu', hex: '#4F5D46' },
  { slug: 'xanh', label: 'Xanh', hex: '#2B4C7E' },
  { slug: 'do', label: 'Đỏ', hex: '#8B2635' },
  { slug: 'hong', label: 'Hồng', hex: '#D8A3A8' },
  { slug: 'vang', label: 'Vàng', hex: '#C9A24B' },
  { slug: 'xam', label: 'Xám', hex: '#7D7D7A' },
  { slug: 'tim', label: 'Tím', hex: '#6B4E71' },
  { slug: 'khac', label: 'Khác', hex: '#9A8F82' },
] as const;

const COLOR_FAMILY_BY_SLUG: Readonly<Record<string, ColorFamilyEntry>> = Object.fromEntries(
  COLOR_FAMILY_CATALOG.map((entry) => [entry.slug, entry]),
);

const FALLBACK_COLOR_FAMILY: ColorFamilyEntry = COLOR_FAMILY_BY_SLUG.khac!;

const COLOR_FAMILY_RULES: ReadonlyArray<{ slug: string; pattern: RegExp }> = [
  // Check Kem / Ivory before Trắng so "Kem Ngà", "Kem Sữa", "Trắng Kem" map to Kem
  {
    slug: 'kem',
    pattern:
      /\b(kem|nga|ivory|cream|ecru|vani|vanilla|sua|milk|champagne|pearl|ngoc trai|off white|off-white)\b/,
  },
  // Check Rêu / Olive / Sage before Xanh so "Xanh Rêu" maps to Rêu
  {
    slug: 'reu',
    pattern: /\b(reu|olive|o liu|sage|moss|khaki green|luc bao|forest)\b/,
  },
  {
    slug: 'den',
    pattern: /\b(den|black|noir|onyx|obsidian|jet|mun|muc)\b/,
  },
  {
    slug: 'trang',
    pattern: /\b(trang|white|tuyet|snow|su|alabaster|bach)\b/,
  },
  {
    slug: 'nau',
    pattern:
      /\b(nau|brown|mocha|espresso|cacao|chocolate|socola|caramel|camel|cognac|coffee|ca phe|cafe|hat de|go|dong)\b/,
  },
  {
    slug: 'be',
    pattern: /\b(be|beige|cat|sand|oat|yen mach|kaki|khaki|taupe|stone|da nhat|nude)\b/,
  },
  {
    slug: 'xanh',
    pattern:
      /\b(xanh|blue|navy|cobalt|coban|teal|cyan|indigo|denim|lam|da troi|ngoc|mint|bac ha|green|emerald|jade)\b/,
  },
  {
    slug: 'do',
    pattern: /\b(do|red|burgundy|bordeaux|ruou vang|wine|ruby|crimson|maroon|scarlet|son|gach)\b/,
  },
  {
    slug: 'hong',
    pattern: /\b(hong|pink|rose|blush|pastel pink|phan|coral|san ho|dao|peach|magenta|fuchsia)\b/,
  },
  {
    slug: 'vang',
    pattern: /\b(vang|yellow|gold|mustard|mu tat|amber|ho phach|mat ong|honey|butter|bo|cam|orange)\b/,
  },
  {
    slug: 'xam',
    pattern: /\b(xam|ghi|grey|gray|charcoal|than|bac|silver|chi|khoi|smoke|slate|ash|tro)\b/,
  },
  {
    slug: 'tim',
    pattern: /\b(tim|purple|violet|lavender|oai huong|plum|man|lilac|mauve|amethyst)\b/,
  },
  // Secondary earthy brown modifiers (after primary Hong / Do / Vang so "Hồng Phấn Đất" -> Hồng, "Đỏ Đất" -> Đỏ)
  {
    slug: 'nau',
    pattern: /\b(dat|terracotta|rust|tan)\b/,
  },
];

function stripVietnameseDiacritics(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * Normalizes arbitrary Vietnamese/English fashion color labels (e.g. "Kem Ngà", "Kem Sữa",
 * "Xanh Rêu", "Đen Tuyền") into a canonical `ColorFamilyEntry` (`{ slug, label, hex }`).
 */
export function normalizeColorFamily(raw: string | null | undefined): ColorFamilyEntry {
  if (!raw || typeof raw !== 'string') {
    return FALLBACK_COLOR_FAMILY;
  }

  const normalized = stripVietnameseDiacritics(raw);
  if (!normalized) {
    return FALLBACK_COLOR_FAMILY;
  }

  const directMatch = COLOR_FAMILY_BY_SLUG[normalized];
  if (directMatch) {
    return directMatch;
  }

  for (const rule of COLOR_FAMILY_RULES) {
    if (rule.pattern.test(normalized)) {
      return COLOR_FAMILY_BY_SLUG[rule.slug] ?? FALLBACK_COLOR_FAMILY;
    }
  }

  return FALLBACK_COLOR_FAMILY;
}

export const PixelEventName = {
  PAGE_VIEW: 'PageView',
  VIEW_CONTENT: 'ViewContent',
  ADD_TO_CART: 'AddToCart',
  INITIATE_CHECKOUT: 'InitiateCheckout',
  PURCHASE: 'Purchase',
  SEARCH: 'Search',
  ADD_TO_WISHLIST: 'AddToWishlist',
  COMPLETE_REGISTRATION: 'CompleteRegistration',
  TRYON_COMPLETED: 'TryOnCompleted',
} as const;
export type PixelEventName = (typeof PixelEventName)[keyof typeof PixelEventName];

export const PixelEventSchema = z.object({
  eventId: z.string().trim().min(1).max(128),
  eventName: z.string().trim().min(1).max(64),
  pageUrl: z.string().trim().max(2000).optional(),
  currency: z.string().trim().min(3).max(8).default('VND'),
  valueVnd: z.coerce.number().nonnegative().optional(),
  productIds: z.array(z.string().min(1)).optional(),
  orderCode: z.string().trim().max(80).nullable().optional(),
  utmSource: z.string().trim().max(80).nullable().optional(),
  utmMedium: z.string().trim().max(80).nullable().optional(),
  utmCampaign: z.string().trim().max(120).nullable().optional(),
  utmContent: z.string().trim().max(120).nullable().optional(),
  affiliateCode: z.string().trim().max(40).nullable().optional(),
  visitorHash: z.string().trim().max(128).nullable().optional(),
  eventTime: z.string().optional(),
});
export type PixelEventInput = z.infer<typeof PixelEventSchema>;
export type PixelEventDto = PixelEventInput;
export type PixelEventDTO = PixelEventInput;

// ============================================================================
// 7. Dynamic Hero Stage & Master Campaign Controls (Stage 8 Upgrade)
// ============================================================================

export const HeroSlotKind = {
  CAMPAIGN_TAKEOVER: 'CAMPAIGN_TAKEOVER',
  DEFAULT_FALLBACK: 'DEFAULT_FALLBACK',
} as const;
export type HeroSlotKind = (typeof HeroSlotKind)[keyof typeof HeroSlotKind];
export const HeroSlotKindSchema = z.enum([
  HeroSlotKind.CAMPAIGN_TAKEOVER,
  HeroSlotKind.DEFAULT_FALLBACK,
]);

export const OnVideoMissingPolicy = {
  AUTO_UNPUBLISH_HERO: 'AUTO_UNPUBLISH_HERO',
  FALLBACK_TO_POSTER: 'FALLBACK_TO_POSTER',
} as const;
export type OnVideoMissingPolicy =
  (typeof OnVideoMissingPolicy)[keyof typeof OnVideoMissingPolicy];
export const OnVideoMissingPolicySchema = z.enum([
  OnVideoMissingPolicy.AUTO_UNPUBLISH_HERO,
  OnVideoMissingPolicy.FALLBACK_TO_POSTER,
]);

export const HeroSlotStatus = {
  DRAFT: 'DRAFT',
  SCHEDULED: 'SCHEDULED',
  ACTIVE: 'ACTIVE',
  PAUSED: 'PAUSED',
  EXPIRED: 'EXPIRED',
} as const;
export type HeroSlotStatus = (typeof HeroSlotStatus)[keyof typeof HeroSlotStatus];
export const HeroSlotStatusSchema = z.enum([
  HeroSlotStatus.DRAFT,
  HeroSlotStatus.SCHEDULED,
  HeroSlotStatus.ACTIVE,
  HeroSlotStatus.PAUSED,
  HeroSlotStatus.EXPIRED,
]);

export const HeroTargetScope = {
  BRAND_PRODUCT_LINE: 'BRAND_PRODUCT_LINE',
  SEASONAL_COLLECTION: 'SEASONAL_COLLECTION',
  FLASH_SALE_CAMPAIGN: 'FLASH_SALE_CAMPAIGN',
  CUSTOM_URL: 'CUSTOM_URL',
} as const;
export type HeroTargetScope = (typeof HeroTargetScope)[keyof typeof HeroTargetScope];
export const HeroTargetScopeSchema = z.enum([
  HeroTargetScope.BRAND_PRODUCT_LINE,
  HeroTargetScope.SEASONAL_COLLECTION,
  HeroTargetScope.FLASH_SALE_CAMPAIGN,
  HeroTargetScope.CUSTOM_URL,
]);

export const HeroFeaturedLineItemSchema = z
  .object({
    productId: z.string().min(1),
    sortOrder: z.coerce.number().int().default(0),
    cueStartSec: z.coerce.number().min(0).nullable().optional(),
    cueEndSec: z.coerce.number().min(0).nullable().optional(),
    highlightNoteVi: z.string().trim().max(240).nullable().optional(),
  })
  .refine(
    (item) =>
      typeof item.cueStartSec !== 'number' ||
      typeof item.cueEndSec !== 'number' ||
      item.cueEndSec >= item.cueStartSec,
    {
      message: 'cueEndSec must be greater than or equal to cueStartSec',
      path: ['cueEndSec'],
    },
  );
export type HeroFeaturedLineItem = z.infer<typeof HeroFeaturedLineItemSchema>;

export const HeroStageMetricsSummarySchema = z.object({
  impressions: z.number().int().nonnegative().default(0),
  filmstripOpens: z.number().int().nonnegative().default(0),
  lineCtaClicks: z.number().int().nonnegative().default(0),
  tryonLaunches: z.number().int().nonnegative().default(0),
  ctrPct: z.number().min(0).default(0),
});
export type HeroStageMetricsSummary = z.infer<typeof HeroStageMetricsSummarySchema>;

export const HeroStageTrackEventType = {
  IMPRESSION: 'IMPRESSION',
  FILMSTRIP_OPEN: 'FILMSTRIP_OPEN',
  LINE_CTA_CLICK: 'LINE_CTA_CLICK',
  TRYON_LAUNCH: 'TRYON_LAUNCH',
} as const;
export type HeroStageTrackEventType =
  (typeof HeroStageTrackEventType)[keyof typeof HeroStageTrackEventType];
export const HeroStageTrackEventTypeSchema = z.enum([
  HeroStageTrackEventType.IMPRESSION,
  HeroStageTrackEventType.FILMSTRIP_OPEN,
  HeroStageTrackEventType.LINE_CTA_CLICK,
  HeroStageTrackEventType.TRYON_LAUNCH,
]);

export const HeroStageTrackEventSchema = z.object({
  slotId: z.string().min(1),
  eventType: HeroStageTrackEventTypeSchema,
  productLineId: z.string().min(1).nullable().optional(),
  lineSlug: z.string().trim().max(140).nullable().optional(),
  productId: z.string().min(1).nullable().optional(),
  visitorHash: z.string().trim().max(128).nullable().optional(),
});
export type HeroStageTrackEvent = z.infer<typeof HeroStageTrackEventSchema>;
export type HeroStageTrackEventInput = HeroStageTrackEvent;

/**
 * Layer-5 Safe Shoppable Filmstrip item projected on Storefront Hero Stage.
 * Strictly `.strict()` — ZERO cost / WAC / COGS / margin fields are permitted.
 */
export const PromotedBrandLineItemSchema = z
  .object({
    productId: z.string().min(1),
    slug: z.string().min(1),
    name: z.string().min(1),
    subtitle: z.string().nullable().optional(),
    minPriceVnd: z.number().int().nonnegative(),
    salePriceVnd: z.number().int().nonnegative().nullable().optional(),
    flashPriceVnd: z.number().int().nonnegative().nullable().optional(),
    isFlashSale: z.boolean().optional(),
    primaryImageUrl: z.string().nullable().default(null),
    tryonFlatAssetUrl: z.string().nullable().optional(),
    model3dUrl: z.string().nullable().optional(),
    colorSwatches: z.array(ProductLineMerchandisingColorSwatchSchema).default([]),
    availableQty: z.number().int().nonnegative().default(0),
    inStock: z.boolean().default(true),
    inStockSizes: z.array(z.string()).default([]),
    defaultSkuId: z.string().min(1).nullable().optional(),
    defaultVariantId: z.string().min(1).nullable().optional(),
    isTryonEnabled: z.boolean().default(false),
    tryonGarmentCategory: TryOnGarmentCategorySchema.nullable().optional(),
    sortOrder: z.number().int().default(0),
    cueStartSec: z.number().min(0).nullable().optional(),
    cueEndSec: z.number().min(0).nullable().optional(),
    highlightNoteVi: z.string().max(240).nullable().optional(),
  })
  .strict()
  .refine(
    (item) =>
      typeof item.cueStartSec !== 'number' ||
      typeof item.cueEndSec !== 'number' ||
      item.cueEndSec >= item.cueStartSec,
    {
      message: 'cueEndSec must be greater than or equal to cueStartSec',
      path: ['cueEndSec'],
    },
  );
export type PromotedBrandLineItem = z.infer<typeof PromotedBrandLineItemSchema>;

/**
 * Layer-5 Safe Promoted Brand & Product Line bundle returned in HomeStageResponse.
 * Strictly `.strict()` — ZERO cost / WAC / COGS / margin fields are permitted.
 */
export const PromotedBrandLineDtoSchema = z
  .object({
    brandId: z.string().min(1),
    brandSlug: z.string().min(1),
    brandName: z.string().min(1),
    brandLogoUrl: z.string().nullable().optional(),
    brandType: BrandTypeSchema.optional(),
    originCountry: z.string().optional(),
    productLineId: z.string().min(1),
    productLineCode: z.string().min(1).optional(),
    productLineSlug: z.string().min(1),
    productLineNameVi: z.string().min(1),
    taglineVi: z.string().nullable().optional(),
    storyVi: z.string().nullable().optional(),
    signatureMaterial: z.string().nullable().optional(),
    heroBannerUrl: z.string().nullable().optional(),
    heroVideoUrl: z.string().nullable().optional(),
    lookbookMoodPreset: z.string().min(1).optional(),
    enable3dRack: z.boolean().default(true),
    canonicalUrl: z.string().min(1),
    copyrightStatus: CopyrightReadinessStatusSchema.optional(),
    copyrightVerified: z.boolean().default(true),
    copyrightBadgeLabelVi: z.string().nullable().optional(),
    publishedCount: z.number().int().nonnegative().default(0),
    inStockCount: z.number().int().nonnegative().default(0),
    tryonEnabledCount: z.number().int().nonnegative().default(0),
    lineProductIds: z.array(z.string().min(1)).default([]),
    items: z.array(PromotedBrandLineItemSchema).default([]),
  })
  .strict();
export type PromotedBrandLineDto = z.infer<typeof PromotedBrandLineDtoSchema>;
export type PromotedBrandLineDTO = PromotedBrandLineDto;

export const HeroMoodOverlaySchema = z.object({
  scrimGradient: z.string().max(300).nullable().optional(),
  accentColorHex: z.string().max(16).nullable().optional(),
  textColorHex: z.string().max(16).nullable().optional(),
  badgeBgHex: z.string().max(16).nullable().optional(),
  ambientTheme: z
    .enum(['ATELIER_WARM', 'HALLOWEEN_NOIR', 'FESTIVE_GOLD', 'SUMMER_IVORY', 'CUSTOM'])
    .optional(),
  vignetteOpacity: z.number().min(0).max(1).optional(),
});
export type HeroMoodOverlay = z.infer<typeof HeroMoodOverlaySchema>;

export const HeroHotspotSchema = z.object({
  id: z.string().min(1).optional(),
  productId: z.string().min(1),
  skuId: z.string().min(1).nullable().optional(),
  pinXPct: z.coerce.number().min(0).max(100),
  pinYPct: z.coerce.number().min(0).max(100),
  labelVi: z.string().trim().max(140).nullable().optional(),
  productSlug: z.string().optional(),
  productName: z.string().optional(),
  priceVnd: z.number().int().nonnegative().optional(),
  imageUrl: z.string().nullable().optional(),
});
export type HeroHotspot = z.infer<typeof HeroHotspotSchema>;

export const HeroStageSlotSchema = z.object({
  id: z.string().min(1),
  slotKind: HeroSlotKindSchema,
  campaignId: z.string().min(1).nullable().optional(),
  campaignName: z.string().nullable().optional(),
  campaignSlug: z.string().nullable().optional(),
  targetScope: HeroTargetScopeSchema.default(HeroTargetScope.BRAND_PRODUCT_LINE),
  targetBrandId: z.string().min(1).nullable().optional(),
  targetBrandSlug: z.string().nullable().optional(),
  targetBrandName: z.string().nullable().optional(),
  targetProductLineId: z.string().min(1).nullable().optional(),
  targetProductLineSlug: z.string().nullable().optional(),
  targetProductLineName: z.string().nullable().optional(),
  targetCollectionSlug: z.string().nullable().optional(),
  enableHeroFilmstrip: z.boolean().default(true),
  enableTryonLineCta: z.boolean().default(true),
  featuredLineItems: z.array(HeroFeaturedLineItemSchema).default([]),
  metrics: HeroStageMetricsSummarySchema.nullable().optional(),
  displayMode: HeroStageDisplayModeSchema.default(HeroDisplayMode.CAROUSEL_SLIDE),
  autoSlideIntervalMs: HeroAutoSlideIntervalMsSchema,
  includeFallbackInCarousel: z.boolean().default(false),
  categoryPillLabel: HeroCategoryPillLabelSchema,
  priority: z.number().int().default(0),
  eyebrowText: z.string().max(160).nullable().optional(),
  headlineVi: z.string().min(1).max(300),
  subheadlineVi: z.string().max(600).nullable().optional(),
  primaryCtaLabel: z.string().max(120).nullable().optional(),
  primaryCtaUrl: z.string().max(1000).nullable().optional(),
  secondaryCtaLabel: z.string().max(120).nullable().optional(),
  secondaryCtaUrl: z.string().max(1000).nullable().optional(),
  videoDesktopAssetId: z.string().min(1).nullable().optional(),
  videoDesktopUrl: z.string().max(2000).nullable().optional(),
  videoMobileAssetId: z.string().min(1).nullable().optional(),
  videoMobileUrl: z.string().max(2000).nullable().optional(),
  posterImageAssetId: z.string().min(1).nullable().optional(),
  posterImageUrl: z.string().max(2000).nullable().optional(),
  moodOverlay: HeroMoodOverlaySchema.nullable().optional(),
  hotspots: z.array(HeroHotspotSchema).default([]),
  showCountdown: z.boolean().default(false),
  onVideoMissingPolicy: OnVideoMissingPolicySchema.default(
    OnVideoMissingPolicy.FALLBACK_TO_POSTER,
  ),
  teaserStartsAt: z.string().nullable().optional(),
  startsAt: z.string().nullable().optional(),
  endsAt: z.string().nullable().optional(),
  status: HeroSlotStatusSchema,
  updatedBy: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export const HeroStageSlotDtoSchema = HeroStageSlotSchema;
export type HeroStageSlot = z.infer<typeof HeroStageSlotSchema>;
export type HeroStageSlotDto = HeroStageSlot;
export type HeroStageSlotDTO = HeroStageSlot;

export const UpsertHeroStageSlotInputSchema = z.object({
  slotKind: HeroSlotKindSchema.default(HeroSlotKind.CAMPAIGN_TAKEOVER),
  campaignId: z.string().min(1).nullable().optional(),
  targetScope: HeroTargetScopeSchema.default(HeroTargetScope.BRAND_PRODUCT_LINE),
  targetBrandId: z.string().min(1).nullable().optional(),
  targetBrandSlug: z.string().trim().max(140).nullable().optional(),
  targetBrandName: z.string().trim().max(200).nullable().optional(),
  targetProductLineId: z.string().min(1).nullable().optional(),
  targetProductLineSlug: z.string().trim().max(140).nullable().optional(),
  targetProductLineName: z.string().trim().max(200).nullable().optional(),
  targetCollectionSlug: z.string().trim().max(140).nullable().optional(),
  enableHeroFilmstrip: z.boolean().default(true),
  enableTryonLineCta: z.boolean().default(true),
  featuredLineItems: z.array(HeroFeaturedLineItemSchema).max(20).default([]),
  displayMode: HeroStageDisplayModeSchema.default(HeroDisplayMode.CAROUSEL_SLIDE),
  autoSlideIntervalMs: HeroAutoSlideIntervalMsSchema,
  includeFallbackInCarousel: z.boolean().default(false),
  categoryPillLabel: HeroCategoryPillLabelSchema,
  priority: z.coerce.number().int().min(-1000).max(10_000).default(10),
  eyebrowText: z.string().trim().max(160).nullable().optional(),
  headlineVi: z.string().trim().min(1).max(300),
  subheadlineVi: z.string().trim().max(600).nullable().optional(),
  primaryCtaLabel: z.string().trim().max(120).nullable().optional(),
  primaryCtaUrl: SafeOptionalCtaUrlSchema,
  secondaryCtaLabel: z.string().trim().max(120).nullable().optional(),
  secondaryCtaUrl: SafeOptionalCtaUrlSchema,
  videoDesktopAssetId: z.string().min(1).nullable().optional(),
  videoDesktopUrl: z.string().trim().max(2000).nullable().optional(),
  videoMobileAssetId: z.string().min(1).nullable().optional(),
  videoMobileUrl: z.string().trim().max(2000).nullable().optional(),
  posterImageAssetId: z.string().min(1).nullable().optional(),
  posterImageUrl: z.string().trim().max(2000).nullable().optional(),
  moodOverlay: HeroMoodOverlaySchema.nullable().optional(),
  hotspots: z.array(HeroHotspotSchema).max(20).default([]),
  showCountdown: z.boolean().default(false),
  onVideoMissingPolicy: OnVideoMissingPolicySchema.default(
    OnVideoMissingPolicy.FALLBACK_TO_POSTER,
  ),
  teaserStartsAt: z.string().nullable().optional(),
  startsAt: z.string().nullable().optional(),
  endsAt: z.string().nullable().optional(),
  status: HeroSlotStatusSchema.default(HeroSlotStatus.DRAFT),
});
export type UpsertHeroStageSlotInput = z.infer<typeof UpsertHeroStageSlotInputSchema>;
export type UpsertHeroStageSlotDto = UpsertHeroStageSlotInput;

export const UpdateHeroStageSlotInputSchema = UpsertHeroStageSlotInputSchema.partial().extend({
  displayMode: HeroStageDisplayModeSchema.optional(),
  autoSlideIntervalMs: z.coerce
    .number()
    .int()
    .min(HERO_AUTO_SLIDE_MIN_MS)
    .max(HERO_AUTO_SLIDE_MAX_MS)
    .optional(),
  includeFallbackInCarousel: z.boolean().optional(),
  categoryPillLabel: HeroCategoryPillLabelSchema,
});
export type UpdateHeroStageSlotInput = z.infer<typeof UpdateHeroStageSlotInputSchema>;
export type UpdateHeroStageSlotDto = UpdateHeroStageSlotInput;

export const CampaignLiveHighlightsDtoSchema = z.object({
  discountLabel: z.string().trim().max(160),
  maxDiscountPct: z.number().min(0).max(100).default(0),
  inStockDesignCount: z.number().int().nonnegative().default(0),
  voucherCode: z.string().trim().max(64).nullable().default(null),
  remainingQuota: z.number().int().nonnegative().nullable().default(null),
  endsAt: z.string().nullable().default(null),
  statusLabel: z.string().trim().max(160),
});
export const CampaignLiveHighlightsSchema = CampaignLiveHighlightsDtoSchema;
export type CampaignLiveHighlightsDto = z.infer<typeof CampaignLiveHighlightsDtoSchema>;
export type CampaignLiveHighlightsDTO = CampaignLiveHighlightsDto;

export const ShowcasePromotedProductDtoSchema = z.object({
  productId: z.string().min(1),
  slug: z.string().min(1),
  name: z.string().min(1),
  imageUrl: z.string().min(1),
  secondaryImageUrl: z.string().nullable().optional(),
  basePriceVnd: z.number().int().nonnegative(),
  salePriceVnd: z.number().int().nonnegative(),
  discountPct: z.number().min(0).max(100).default(0),
  availableQty: z.number().int().nonnegative().default(0),
  tryonEnabled: z.boolean().default(false),
  defaultSkuId: z.string().min(1).nullable().optional(),
  defaultSize: z.string().min(1).nullable().optional(),
});
export const ShowcasePromotedProductSchema = ShowcasePromotedProductDtoSchema;
export type ShowcasePromotedProductDto = z.infer<typeof ShowcasePromotedProductDtoSchema>;
export type ShowcasePromotedProductDTO = ShowcasePromotedProductDto;

export const HeroCarouselSlideDtoSchema = z.object({
  slotId: z.string().min(1),
  campaignId: z.string().min(1).nullable().default(null),
  campaignSlug: z.string().nullable().optional(),
  campaignName: z.string().nullable().optional(),
  slotKind: HeroSlotKindSchema.optional(),
  targetScope: HeroTargetScopeSchema.optional(),
  displayMode: HeroStageDisplayModeSchema.default(HeroDisplayMode.CAROUSEL_SLIDE),
  priority: z.number().int().default(0),
  categoryPillLabel: z.string().trim().max(64).nullable().default(null),
  badgeLabel: z.string().trim().max(160).nullable().default(null),
  headlineVi: z.string().min(1).max(300),
  subheadlineVi: z.string().max(600).nullable().default(null),
  posterImageUrl: z.string().max(2000).nullable().default(null),
  videoWebmUrl: z.string().max(2000).nullable().default(null),
  videoMp4Url: z.string().max(2000).nullable().default(null),
  primaryCtaLabel: z.string().trim().max(120).nullable().default(null),
  primaryCtaUrl: SafeOptionalCtaUrlSchema,
  secondaryCtaLabel: z.string().trim().max(120).nullable().default(null),
  secondaryCtaUrl: SafeOptionalCtaUrlSchema,
  startsAt: z.string().nullable().default(null),
  endsAt: z.string().nullable().default(null),
  autoSlideIntervalMs: HeroAutoSlideIntervalMsSchema,
  includeFallbackInCarousel: z.boolean().optional(),
  showCountdown: z.boolean().optional(),
  brandSlug: z.string().nullable().default(null),
  brandName: z.string().nullable().optional(),
  lineSlug: z.string().nullable().default(null),
  lineName: z.string().nullable().optional(),
  liveHighlights: CampaignLiveHighlightsDtoSchema.nullable().default(null),
  promotedProducts: z.array(ShowcasePromotedProductDtoSchema).default([]),
});
export const HeroCarouselSlideSchema = HeroCarouselSlideDtoSchema;
export type HeroCarouselSlideDto = z.infer<typeof HeroCarouselSlideDtoSchema>;
export type HeroCarouselSlideDTO = HeroCarouselSlideDto;

export const TrendingShowcaseItemDtoSchema = z.object({
  rankNumber: z.number().int().positive(),
  productId: z.string().min(1),
  slug: z.string().min(1),
  name: z.string().min(1),
  brandName: z.string().nullable().optional(),
  imageUrl: z.string().min(1),
  secondaryImageUrl: z.string().nullable().optional(),
  basePriceVnd: z.number().int().nonnegative(),
  salePriceVnd: z.number().int().nonnegative(),
  discountPct: z.number().min(0).max(100).default(0),
  availableQty: z.number().int().nonnegative().default(0),
  campaignId: z.string().min(1).nullable().optional(),
  categoryPill: z.string().trim().min(1).max(64),
  isOnSale: z.boolean().default(false),
  tryonEnabled: z.boolean().default(false),
  defaultSkuId: z.string().min(1).nullable().optional(),
  defaultSize: z.string().min(1).nullable().optional(),
});
export const TrendingShowcaseItemSchema = TrendingShowcaseItemDtoSchema;
export type TrendingShowcaseItemDto = z.infer<typeof TrendingShowcaseItemDtoSchema>;
export type TrendingShowcaseItemDTO = TrendingShowcaseItemDto;

export const HeroPreviewTokenRequestSchema = z.object({
  campaignId: z.string().min(1).nullable().optional(),
  slotId: z.string().min(1).nullable().optional(),
  at: z.string().min(1),
  ttlSeconds: z.coerce.number().int().min(60).max(86_400).default(900),
});
export type HeroPreviewTokenRequest = z.infer<typeof HeroPreviewTokenRequestSchema>;

export const HeroPreviewTokenResponseSchema = z.object({
  token: z.string().min(1),
  previewUrl: z.string().min(1),
  at: z.string(),
  expiresAt: z.string(),
  campaignId: z.string().min(1).nullable().optional(),
  slotId: z.string().min(1).nullable().optional(),
});
export type HeroPreviewTokenResponse = z.infer<typeof HeroPreviewTokenResponseSchema>;

export const HomeStageResponseSchema = z.object({
  resolvedAt: z.string(),
  nearestTransitionAt: z.string().nullable().default(null),
  isPreview: z.boolean().default(false),
  previewAt: z.string().nullable().optional(),
  previewCampaignId: z.string().min(1).nullable().optional(),
  activeSlot: HeroStageSlotSchema,
  fallbackSlot: HeroStageSlotSchema,
  carouselSlots: z.array(HeroStageSlotSchema).default([]),
  activeSlides: z.array(HeroCarouselSlideDtoSchema).default([]),
  trendingShowcaseItems: z.array(TrendingShowcaseItemDtoSchema).default([]),
  autoSlideIntervalMs: HeroAutoSlideIntervalMsSchema,
  includeFallbackInCarousel: z.boolean().default(false),
  activeCampaign: MarketingCampaignDtoSchema.nullable().optional(),
  promotedBrandLine: PromotedBrandLineDtoSchema.nullable().optional(),
  effectiveMediaMode: z.enum(['VIDEO', 'POSTER']).optional(),
  recommendedTtlSeconds: z.number().int().positive().optional(),
});
export const HomeStageResponseDtoSchema = HomeStageResponseSchema;
export type HomeStageResponse = z.infer<typeof HomeStageResponseSchema>;
export type HomeStageResponseDto = HomeStageResponse;
export type HomeStageResponseDTO = HomeStageResponse;

export const CampaignKillSwitchInputSchema = z.object({
  reason: z.string().trim().max(500).optional(),
  targetStatus: z.enum([CampaignStatus.PAUSED, CampaignStatus.ENDED]).default(CampaignStatus.PAUSED),
});
export type CampaignKillSwitchInput = z.infer<typeof CampaignKillSwitchInputSchema>;

export const CampaignKillSwitchResultSchema = z.object({
  campaignId: z.string().min(1),
  status: CampaignStatusSchema,
  affectedHeroSlotIds: z.array(z.string().min(1)).default([]),
  affectedFlashSaleIds: z.array(z.string().min(1)).default([]),
  affectedPromotionIds: z.array(z.string().min(1)).default([]),
  affectedBannerIds: z.array(z.string().min(1)).default([]),
  expiredEditorialIds: z.array(z.string().min(1)).default([]),
  invalidateHomeStageCache: z.boolean(),
  executedAt: z.string(),
});
export type CampaignKillSwitchResult = z.infer<typeof CampaignKillSwitchResultSchema>;

export const CampaignExtendInputSchema = z.object({
  newEndsAt: z.string().min(1),
  cascadeChildResources: z.boolean().default(true),
  reason: z.string().trim().max(500).optional(),
});
export type CampaignExtendInput = z.infer<typeof CampaignExtendInputSchema>;

export const CampaignExtendResultSchema = z.object({
  campaignId: z.string().min(1),
  previousEndsAt: z.string().nullable(),
  newEndsAt: z.string(),
  extendedHeroSlotIds: z.array(z.string().min(1)).default([]),
  extendedFlashSaleIds: z.array(z.string().min(1)).default([]),
  extendedPromotionIds: z.array(z.string().min(1)).default([]),
  extendedBannerIds: z.array(z.string().min(1)).default([]),
  invalidateHomeStageCache: z.boolean(),
});
export type CampaignExtendResult = z.infer<typeof CampaignExtendResultSchema>;

export const CampaignSyncStatusInputSchema = z.object({
  status: CampaignStatusSchema,
  cascadeChildren: z.boolean().default(true),
});
export type CampaignSyncStatusInput = z.infer<typeof CampaignSyncStatusInputSchema>;

// ============================================================================
// 8. Shoppable Editorial CMS & Social Post Kit
// ============================================================================

export const EditorialArticleStatus = {
  DRAFT: 'DRAFT',
  SCHEDULED: 'SCHEDULED',
  PUBLISHED: 'PUBLISHED',
  EXPIRED: 'EXPIRED',
  ARCHIVED: 'ARCHIVED',
} as const;
export type EditorialArticleStatus =
  (typeof EditorialArticleStatus)[keyof typeof EditorialArticleStatus];
export const EditorialArticleStatusSchema = z.enum([
  EditorialArticleStatus.DRAFT,
  EditorialArticleStatus.SCHEDULED,
  EditorialArticleStatus.PUBLISHED,
  EditorialArticleStatus.EXPIRED,
  EditorialArticleStatus.ARCHIVED,
]);

export const EditorialBlockType = {
  HERO_TEXT: 'HERO_TEXT',
  RICH_TEXT: 'RICH_TEXT',
  QUOTE: 'QUOTE',
  IMAGE_FULL: 'IMAGE_FULL',
  VIDEO_EMBED: 'VIDEO_EMBED',
  LOOKBOOK_SHOPPABLE: 'LOOKBOOK_SHOPPABLE',
  PRODUCT_GRID: 'PRODUCT_GRID',
  CTA_BANNER: 'CTA_BANNER',
} as const;
export type EditorialBlockType = (typeof EditorialBlockType)[keyof typeof EditorialBlockType];
export const EditorialBlockTypeSchema = z.enum([
  EditorialBlockType.HERO_TEXT,
  EditorialBlockType.RICH_TEXT,
  EditorialBlockType.QUOTE,
  EditorialBlockType.IMAGE_FULL,
  EditorialBlockType.VIDEO_EMBED,
  EditorialBlockType.LOOKBOOK_SHOPPABLE,
  EditorialBlockType.PRODUCT_GRID,
  EditorialBlockType.CTA_BANNER,
]);

export const EditorialEmbeddedProductSummarySchema = z.object({
  productId: z.string().min(1),
  slug: z.string().min(1),
  name: z.string().min(1),
  minPriceVnd: z.number().int().nonnegative(),
  salePriceVnd: z.number().int().nonnegative().optional(),
  originalPriceVnd: z.number().int().nonnegative().optional(),
  imageUrl: z.string().nullable().optional(),
  model3dUrl: z.string().nullable().optional(),
  isTryonEnabled: z.boolean().default(false),
  sizes: z.array(LookbookHotspotSizeOptionSchema).default([]),
});
export type EditorialEmbeddedProductSummary = z.infer<
  typeof EditorialEmbeddedProductSummarySchema
>;

export const EditorialBlockSchema = z.object({
  id: z.string().min(1).optional(),
  type: EditorialBlockTypeSchema,
  headingVi: z.string().max(240).nullable().optional(),
  bodyVi: z.string().max(20_000).nullable().optional(),
  imageUrl: z.string().max(2000).nullable().optional(),
  videoUrl: z.string().max(2000).nullable().optional(),
  captionVi: z.string().max(500).nullable().optional(),
  productIds: z.array(z.string().min(1)).default([]),
  hotspots: z.array(LookbookHotspotSchema).default([]),
  ctaLabel: z.string().max(120).nullable().optional(),
  ctaUrl: SafeOptionalCtaUrlSchema,
  sortOrder: z.coerce.number().int().default(0),
});
export type EditorialBlock = z.infer<typeof EditorialBlockSchema>;

export const EditorialArticleSchema = z.object({
  id: z.string().min(1),
  slug: z.string().min(1),
  campaignId: z.string().min(1).nullable().optional(),
  title: z.string().min(1),
  summary: z.string().nullable().optional(),
  coverImageUrl: z.string().nullable().optional(),
  coverVideoUrl: z.string().nullable().optional(),
  blocks: z.array(EditorialBlockSchema).default([]),
  embeddedProductIds: z.array(z.string().min(1)).default([]),
  embeddedProducts: z.array(EditorialEmbeddedProductSummarySchema).optional(),
  hotspots: z.array(LookbookHotspotSchema).optional(),
  autoExpireWithCampaign: z.boolean().default(false),
  status: EditorialArticleStatusSchema,
  publishAt: z.string().nullable().optional(),
  unpublishAt: z.string().nullable().optional(),
  seoTitle: z.string().nullable().optional(),
  seoDescription: z.string().nullable().optional(),
  createdBy: z.string().nullable().optional(),
  publishedAt: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export const EditorialArticleDtoSchema = EditorialArticleSchema;
export type EditorialArticle = z.infer<typeof EditorialArticleSchema>;
export type EditorialArticleDto = EditorialArticle;
export type EditorialArticleDTO = EditorialArticle;

export const UpsertEditorialArticleInputSchema = z.object({
  slug: z.string().trim().min(2).max(160),
  campaignId: z.string().min(1).nullable().optional(),
  title: z.string().trim().min(2).max(240),
  summary: z.string().trim().max(1000).nullable().optional(),
  coverImageUrl: z.string().trim().max(2000).nullable().optional(),
  coverVideoUrl: z.string().trim().max(2000).nullable().optional(),
  blocks: z.array(EditorialBlockSchema).max(60).default([]),
  embeddedProductIds: z.array(z.string().min(1)).max(100).default([]),
  hotspots: z.array(LookbookHotspotSchema).max(40).optional(),
  autoExpireWithCampaign: z.boolean().default(false),
  status: EditorialArticleStatusSchema.default(EditorialArticleStatus.DRAFT),
  publishAt: z.string().nullable().optional(),
  unpublishAt: z.string().nullable().optional(),
  seoTitle: z.string().trim().max(200).nullable().optional(),
  seoDescription: z.string().trim().max(500).nullable().optional(),
});
export type UpsertEditorialArticleInput = z.infer<typeof UpsertEditorialArticleInputSchema>;
export type UpsertEditorialArticleDto = UpsertEditorialArticleInput;

export const SocialPlatform = {
  FACEBOOK_PAGE: 'FACEBOOK_PAGE',
  TIKTOK: 'TIKTOK',
  INSTAGRAM: 'INSTAGRAM',
  ZALO_OA: 'ZALO_OA',
  WEBHOOK_CUSTOM: 'WEBHOOK_CUSTOM',
} as const;
export type SocialPlatform = (typeof SocialPlatform)[keyof typeof SocialPlatform];
export const SocialPlatformSchema = z.enum([
  SocialPlatform.FACEBOOK_PAGE,
  SocialPlatform.TIKTOK,
  SocialPlatform.INSTAGRAM,
  SocialPlatform.ZALO_OA,
  SocialPlatform.WEBHOOK_CUSTOM,
]);

export const SocialPublishMode = {
  DOWNLOAD_KIT: 'DOWNLOAD_KIT',
  WEBHOOK_DISPATCH: 'WEBHOOK_DISPATCH',
  META_PAGE_DIRECT: 'META_PAGE_DIRECT',
} as const;
export type SocialPublishMode = (typeof SocialPublishMode)[keyof typeof SocialPublishMode];
export const SocialPublishModeSchema = z.enum([
  SocialPublishMode.DOWNLOAD_KIT,
  SocialPublishMode.WEBHOOK_DISPATCH,
  SocialPublishMode.META_PAGE_DIRECT,
]);

export const SocialPostStatus = {
  DRAFT: 'DRAFT',
  SCHEDULED: 'SCHEDULED',
  PUBLISHED: 'PUBLISHED',
  KIT_EXPORTED: 'KIT_EXPORTED',
  FAILED: 'FAILED',
} as const;
export type SocialPostStatus = (typeof SocialPostStatus)[keyof typeof SocialPostStatus];
export const SocialPostStatusSchema = z.enum([
  SocialPostStatus.DRAFT,
  SocialPostStatus.SCHEDULED,
  SocialPostStatus.PUBLISHED,
  SocialPostStatus.KIT_EXPORTED,
  SocialPostStatus.FAILED,
]);

export const SocialPostSchema = z.object({
  id: z.string().min(1),
  campaignId: z.string().min(1).nullable().optional(),
  platform: SocialPlatformSchema,
  publishMode: SocialPublishModeSchema,
  status: SocialPostStatusSchema,
  title: z.string().max(240).nullable().optional(),
  captionVi: z.string().min(1),
  hashtags: z.array(z.string()).default([]),
  mediaUrls: z.array(z.string()).default([]),
  posterAssetId: z.string().min(1).nullable().optional(),
  posterUrl: z.string().max(2000).nullable().optional(),
  targetUrl: z.string().max(2000).nullable().optional(),
  utmUrl: z.string().max(2000).nullable().optional(),
  voucherCode: z.string().max(64).nullable().optional(),
  productIds: z.array(z.string().min(1)).default([]),
  scheduledAt: z.string().nullable().optional(),
  publishedAt: z.string().nullable().optional(),
  webhookTargetUrl: z.string().max(2000).nullable().optional(),
  externalPostId: z.string().max(255).nullable().optional(),
  externalPostUrl: z.string().max(2000).nullable().optional(),
  isSandboxMode: z.boolean().optional(),
  lastError: z.string().nullable().optional(),
  createdBy: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export const SocialPostDtoSchema = SocialPostSchema;
export type SocialPost = z.infer<typeof SocialPostSchema>;
export type SocialPostDto = SocialPost;
export type SocialPostDTO = SocialPost;

export const CreateSocialPostInputSchema = z.object({
  campaignId: z.string().min(1).nullable().optional(),
  platform: SocialPlatformSchema,
  publishMode: SocialPublishModeSchema.default(SocialPublishMode.DOWNLOAD_KIT),
  status: SocialPostStatusSchema.default(SocialPostStatus.DRAFT),
  title: z.string().trim().max(240).nullable().optional(),
  captionVi: z.string().trim().min(1).max(10_000),
  hashtags: z.array(z.string().trim().min(1).max(80)).max(30).default([]),
  mediaUrls: z.array(z.string().trim().min(1).max(2000)).max(10).default([]),
  posterAssetId: z.string().min(1).nullable().optional(),
  posterUrl: z.string().trim().max(2000).nullable().optional(),
  targetUrl: z.string().trim().max(2000).nullable().optional(),
  utmUrl: z.string().trim().max(2000).nullable().optional(),
  voucherCode: z.string().trim().max(64).nullable().optional(),
  productIds: z.array(z.string().min(1)).max(50).default([]),
  scheduledAt: z.string().nullable().optional(),
  webhookTargetUrl: optionalHttpUrlSchema(2000).nullable().optional(),
  webhookSecret: z.string().trim().max(256).nullable().optional(),
});
export type CreateSocialPostInput = z.infer<typeof CreateSocialPostInputSchema>;
export type CreateSocialPostDto = CreateSocialPostInput;

export const UpdateSocialPostInputSchema = CreateSocialPostInputSchema.partial();
export type UpdateSocialPostInput = z.infer<typeof UpdateSocialPostInputSchema>;
export type UpdateSocialPostDto = UpdateSocialPostInput;

export const PublishSocialPostInputSchema = z.object({
  publishMode: SocialPublishModeSchema.optional(),
  webhookTargetUrl: optionalHttpUrlSchema(2000).nullable().optional(),
  webhookSecret: z.string().trim().max(256).nullable().optional(),
});
export type PublishSocialPostInput = z.infer<typeof PublishSocialPostInputSchema>;

export const TestSocialWebhookInputSchema = z.object({
  webhookTargetUrl: requiredHttpUrlSchema(2000),
  webhookSecret: z.string().trim().max(256).nullable().optional(),
  samplePayload: z.record(z.unknown()).optional(),
});
export type TestSocialWebhookInput = z.infer<typeof TestSocialWebhookInputSchema>;

export const TestSocialWebhookResultSchema = z.object({
  ok: z.boolean(),
  statusCode: z.number().int().nullable(),
  latencyMs: z.number().int().nonnegative(),
  signatureHeader: z.string(),
  message: z.string().optional(),
});
export type TestSocialWebhookResult = z.infer<typeof TestSocialWebhookResultSchema>;

export const GenerateAiCopyInputSchema = z.object({
  campaignId: z.string().min(1).nullable().optional(),
  campaignName: z.string().trim().max(200).optional(),
  campaignSlug: z.string().trim().max(140).optional(),
  productName: z.string().trim().max(200).optional(),
  productIds: z.array(z.string().min(1)).max(20).optional(),
  originalPriceVnd: z.coerce.number().int().nonnegative().optional(),
  salePriceVnd: z.coerce.number().int().nonnegative().optional(),
  voucherCode: z.string().trim().max(64).nullable().optional(),
  targetUrl: z.string().trim().max(2000).optional(),
  tone: z
    .enum(['LUXURY_EDITORIAL', 'URGENT_FLASH', 'STORYTELLING', 'KOL_CASUAL'])
    .default('LUXURY_EDITORIAL'),
  postId: z.string().min(1).optional(),
});
export type GenerateAiCopyInput = z.infer<typeof GenerateAiCopyInputSchema>;

export const GenerateAiCopyVariantSchema = z.object({
  platform: z.enum(['facebook', 'tiktok', 'zalo']),
  headlineVi: z.string().min(1),
  captionVi: z.string().min(1),
  hashtags: z.array(z.string()).default([]),
  utmUrl: z.string().min(1),
  hookSeconds: z.string().nullable().optional(),
});
export type GenerateAiCopyVariant = z.infer<typeof GenerateAiCopyVariantSchema>;

export const GenerateAiCopyResultSchema = z.object({
  generator: z.enum(['OLLAMA', 'TEMPLATE_FALLBACK']),
  generatedAt: z.string(),
  variants: z.object({
    facebook: GenerateAiCopyVariantSchema,
    tiktok: GenerateAiCopyVariantSchema,
    zalo: GenerateAiCopyVariantSchema,
  }),
});
export type GenerateAiCopyResult = z.infer<typeof GenerateAiCopyResultSchema>;

// ============================================================================
// 9. 4-Tier KOL Compensation: Seeding 0₫, Tiered KPI & PIT 10% Settlement
// ============================================================================

export const KolDeliverableStatus = {
  SENT_SAMPLE: 'SENT_SAMPLE',
  CONTENT_POSTED: 'CONTENT_POSTED',
  OVERDUE: 'OVERDUE',
} as const;
export type KolDeliverableStatus =
  (typeof KolDeliverableStatus)[keyof typeof KolDeliverableStatus];
export const KolDeliverableStatusSchema = z.enum([
  KolDeliverableStatus.SENT_SAMPLE,
  KolDeliverableStatus.CONTENT_POSTED,
  KolDeliverableStatus.OVERDUE,
]);

export const KolSeedingShipmentSchema = z.object({
  id: z.string().min(1),
  affiliateId: z.string().min(1),
  affiliateCode: z.string().optional(),
  affiliateName: z.string().optional(),
  campaignId: z.string().min(1).nullable().optional(),
  orderId: z.string().min(1),
  orderCode: z.string().min(1),
  orderChannel: z.literal('KOL_SEEDING').default('KOL_SEEDING'),
  itemsSummary: z
    .array(
      z.object({
        skuId: z.string().min(1),
        skuCode: z.string().optional(),
        productName: z.string().optional(),
        sizeCode: z.string().optional(),
        qty: z.number().int().positive(),
      }),
    )
    .optional(),
  /** Layer-5 Restricted: MUST be null/omitted with costRedacted=true for non-SUPER_ADMIN. */
  seedingCogsVnd: z.number().int().nonnegative().nullable().optional(),
  costRedacted: z.boolean().optional(),
  contentDeliverableUrl: z.string().max(2000).nullable().optional(),
  deliverableStatus: KolDeliverableStatusSchema.default(KolDeliverableStatus.SENT_SAMPLE),
  dueAt: z.string().nullable().optional(),
  postedAt: z.string().nullable().optional(),
  note: z.string().max(500).nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export const KolSeedingShipmentDtoSchema = KolSeedingShipmentSchema;
export type KolSeedingShipment = z.infer<typeof KolSeedingShipmentSchema>;
export type KolSeedingShipmentDto = KolSeedingShipment;

export const CreateKolSeedingShipmentInputSchema = z.object({
  affiliateId: z.string().min(1),
  campaignId: z.string().min(1).nullable().optional(),
  recipientName: z.string().trim().min(1).max(120),
  phone: z.string().trim().min(8).max(20),
  provinceName: z.string().trim().min(1).max(120),
  districtName: z.string().trim().min(1).max(120),
  wardName: z.string().trim().min(1).max(120),
  streetLine: z.string().trim().min(1).max(255),
  items: z
    .array(
      z.object({
        skuId: z.string().min(1),
        qty: z.coerce.number().int().positive().max(20).default(1),
      }),
    )
    .min(1)
    .max(20),
  dueAt: z.string().nullable().optional(),
  note: z.string().trim().max(500).nullable().optional(),
  grantDiamondPerk: z.boolean().default(false),
});
export type CreateKolSeedingShipmentInput = z.infer<typeof CreateKolSeedingShipmentInputSchema>;

export const UpdateKolSeedingDeliverableInputSchema = z.object({
  contentDeliverableUrl: requiredHttpUrlSchema(2000).nullable().optional(),
  deliverableStatus: KolDeliverableStatusSchema,
  note: z.string().trim().max(500).nullable().optional(),
});
export type UpdateKolSeedingDeliverableInput = z.infer<
  typeof UpdateKolSeedingDeliverableInputSchema
>;

export const KolSettlementStatus = {
  DRAFT: 'DRAFT',
  APPROVED: 'APPROVED',
  PAID: 'PAID',
} as const;
export type KolSettlementStatus =
  (typeof KolSettlementStatus)[keyof typeof KolSettlementStatus];
export const KolSettlementStatusSchema = z.enum([
  KolSettlementStatus.DRAFT,
  KolSettlementStatus.APPROVED,
  KolSettlementStatus.PAID,
]);

/** Vietnamese statutory 10% PIT withholding threshold for non-contractual payouts >= 2,000,000 VND. */
export const KOL_PIT_THRESHOLD_VND = 2_000_000 as const;
export const KOL_PIT_RATE = 0.1 as const;

export function calculateKolPitWithholdingVnd(
  grossPayoutVnd: number,
  pitWithholdingEnabled = true,
): { grossPayoutVnd: number; pitTaxWithheldVnd: number; netPayoutVnd: number } {
  const safeGross = Math.max(0, Math.round(grossPayoutVnd));
  const pitTaxWithheldVnd =
    pitWithholdingEnabled && safeGross >= KOL_PIT_THRESHOLD_VND
      ? Math.round(safeGross * KOL_PIT_RATE)
      : 0;
  return {
    grossPayoutVnd: safeGross,
    pitTaxWithheldVnd,
    netPayoutVnd: safeGross - pitTaxWithheldVnd,
  };
}

export const KolPayoutSettlementSchema = z.object({
  id: z.string().min(1),
  settlementCode: z.string().min(1),
  affiliateId: z.string().min(1),
  affiliateCode: z.string().optional(),
  affiliateName: z.string().optional(),
  campaignId: z.string().min(1).nullable().optional(),
  periodStart: z.string().nullable().optional(),
  periodEnd: z.string().nullable().optional(),
  commissionIds: z.array(z.string().min(1)).default([]),
  kpiContractIds: z.array(z.string().min(1)).default([]),
  videoSubmissionIds: z.array(z.string().min(1)).default([]),
  commissionApprovedVnd: z.number().int().nonnegative(),
  castingFeeVnd: z.number().int().nonnegative().default(0),
  kpiBonusVnd: z.number().int().nonnegative().default(0),
  viewBonusVnd: z.number().int().nonnegative().default(0),
  grossPayoutVnd: z.number().int().nonnegative(),
  pitTaxWithheldVnd: z.number().int().nonnegative().default(0),
  netPayoutVnd: z.number().int().nonnegative(),
  status: KolSettlementStatusSchema,
  bankBin: z.string().nullable().optional(),
  bankName: z.string().nullable().optional(),
  bankAccountNo: z.string().nullable().optional(),
  bankAccountHolder: z.string().nullable().optional(),
  vietQrPayload: z.string().nullable().optional(),
  vietQrImageUrl: z.string().nullable().optional(),
  bankRefCode: z.string().nullable().optional(),
  paymentAdviceAssetId: z.string().min(1).nullable().optional(),
  paymentAdviceUrl: z.string().nullable().optional(),
  approvedBy: z.string().nullable().optional(),
  approvedAt: z.string().nullable().optional(),
  paidBy: z.string().nullable().optional(),
  paidAt: z.string().nullable().optional(),
  note: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export const KolPayoutSettlementDtoSchema = KolPayoutSettlementSchema;
export type KolPayoutSettlement = z.infer<typeof KolPayoutSettlementSchema>;
export type KolPayoutSettlementDto = KolPayoutSettlement;

export const CreateKolPayoutSettlementInputSchema = z.object({
  affiliateId: z.string().min(1),
  campaignId: z.string().min(1).nullable().optional(),
  commissionIds: z.array(z.string().min(1)).optional(),
  kpiContractIds: z.array(z.string().min(1)).optional(),
  videoSubmissionIds: z.array(z.string().min(1)).optional(),
  castingFeeVnd: z.coerce.number().int().nonnegative().optional(),
  kpiBonusVnd: z.coerce.number().int().nonnegative().optional(),
  viewBonusVnd: z.coerce.number().int().nonnegative().optional(),
  periodStart: z.string().nullable().optional(),
  periodEnd: z.string().nullable().optional(),
  note: z.string().trim().max(500).nullable().optional(),
});
export type CreateKolPayoutSettlementInput = z.infer<
  typeof CreateKolPayoutSettlementInputSchema
>;

export const MarkKolSettlementPaidInputSchema = z.object({
  bankRefCode: z.string().trim().min(2).max(120),
  paymentAdviceUrl: z.string().trim().min(1).max(2000),
  paymentAdviceAssetId: z.string().min(1).nullable().optional(),
  note: z.string().trim().max(500).nullable().optional(),
});
export type MarkKolSettlementPaidInput = z.infer<typeof MarkKolSettlementPaidInputSchema>;

// ============================================================================
// 10. True Net Campaign ROAS (Layer-5 Cost Redaction Enforced)
// ============================================================================

export const CampaignTrueNetRoasByKolSchema = z.object({
  affiliateId: z.string().min(1),
  affiliateCode: z.string().min(1),
  displayName: z.string().min(1),
  tierLevel: KolTierLevelSchema.optional(),
  ordersCount: z.number().int().nonnegative(),
  netRevenueVnd: z.number().int().nonnegative(),
  discountVnd: z.number().int().nonnegative().default(0),
  commissionVnd: z.number().int().nonnegative().default(0),
  castingFeeVnd: z.number().int().nonnegative().default(0),
  kpiBonusVnd: z.number().int().nonnegative().default(0),
  costRedacted: z.boolean(),
  /** Layer-5 Restricted: null/omitted when costRedacted = true. */
  cogsWacVnd: z.number().int().nonnegative().nullable().optional(),
  seedingCogsVnd: z.number().int().nonnegative().nullable().optional(),
  trueNetProfitVnd: z.number().int().nullable().optional(),
  trueNetRoas: z.number().nullable().optional(),
});
export type CampaignTrueNetRoasByKol = z.infer<typeof CampaignTrueNetRoasByKolSchema>;

export const CampaignTrueNetRoasSchema = z.object({
  campaignId: z.string().min(1),
  campaignCode: z.string().optional(),
  campaignName: z.string().optional(),
  dateFrom: z.string().nullable().optional(),
  dateTo: z.string().nullable().optional(),
  ordersCount: z.number().int().nonnegative(),
  cancelledOrRmaOrdersCount: z.number().int().nonnegative().default(0),
  grossRevenueVnd: z.number().int().nonnegative(),
  rmaRefundVnd: z.number().int().nonnegative().default(0),
  netRevenueVnd: z.number().int().nonnegative(),
  flashSaleAndVoucherDiscountVnd: z.number().int().nonnegative().default(0),
  kolCommissionVnd: z.number().int().nonnegative().default(0),
  kolCastingAndKpiVnd: z.number().int().nonnegative().default(0),
  totalMarketingSpendVnd: z.number().int().nonnegative().default(0),
  grossRoas: z.number().nonnegative().nullable().optional(),
  costRedacted: z.boolean(),
  /** Layer-5 Restricted: MUST be null/omitted with costRedacted = true for CATALOG_AI_OPERATOR. */
  cogsWacVnd: z.number().int().nonnegative().nullable().optional(),
  seedingCogsVnd: z.number().int().nonnegative().nullable().optional(),
  trueNetProfitVnd: z.number().int().nullable().optional(),
  trueNetRoas: z.number().nullable().optional(),
  byKol: z.array(CampaignTrueNetRoasByKolSchema).default([]),
  generatedAt: z.string(),
});
export type CampaignTrueNetRoas = z.infer<typeof CampaignTrueNetRoasSchema>;
export type CampaignTrueNetRoasDto = CampaignTrueNetRoas;

/**
 * Layer-5 Redacted view for CATALOG_AI_OPERATOR — guarantees numeric WAC/COGS/Profit/TrueROAS
 * are strictly `null` or absent whenever `costRedacted: true`.
 */
export const RedactedCampaignTrueNetRoasSchema = CampaignTrueNetRoasSchema.extend({
  costRedacted: z.literal(true),
  cogsWacVnd: z.null().optional(),
  seedingCogsVnd: z.null().optional(),
  trueNetProfitVnd: z.null().optional(),
  trueNetRoas: z.null().optional(),
  byKol: z
    .array(
      CampaignTrueNetRoasByKolSchema.extend({
        costRedacted: z.literal(true),
        cogsWacVnd: z.null().optional(),
        seedingCogsVnd: z.null().optional(),
        trueNetProfitVnd: z.null().optional(),
        trueNetRoas: z.null().optional(),
      }),
    )
    .default([]),
});
export type RedactedCampaignTrueNetRoas = z.infer<typeof RedactedCampaignTrueNetRoasSchema>;
