import { z } from 'zod';
import { AffiliateChannelTypeSchema, KolTierLevelSchema } from './marketing-growth';

// ============================================================================
// Stage 2 & Stage 3 KOL Product Volume KPIs, 7–14d Anti-Fake-Order Escrow,
// Video View / Hashtag Rewards, Anti-View-Bot Review & SHA-256 Public KOL Portal
// (Strictly Zero-PII & Zero Layer-5 Cost/WAC Exposure on Public Portal Views)
// ============================================================================

const SafePublicHttpsVideoUrlSchema = z
  .string()
  .trim()
  .url('URL video không hợp lệ')
  .max(2048)
  .refine((raw) => /^https:\/\//i.test(raw), 'URL video bắt buộc sử dụng giao thức HTTPS');

// ----------------------------------------------------------------------------
// 1. Stage 2: KOL Product / SKU Sold-Unit Volume KPI Contracts & Item Escrow
// ----------------------------------------------------------------------------

export const KolKpiScopeType = {
  PRODUCT: 'PRODUCT',
  CATEGORY: 'CATEGORY',
  ALL_CATALOG: 'ALL_CATALOG',
} as const;
export type KolKpiScopeType = (typeof KolKpiScopeType)[keyof typeof KolKpiScopeType];
export const KolKpiScopeTypeSchema = z.enum([
  KolKpiScopeType.PRODUCT,
  KolKpiScopeType.CATEGORY,
  KolKpiScopeType.ALL_CATALOG,
]);

export const KolKpiContractStatus = {
  ACTIVE: 'ACTIVE',
  PAUSED: 'PAUSED',
  COMPLETED: 'COMPLETED',
  EXPIRED: 'EXPIRED',
  CANCELLED: 'CANCELLED',
} as const;
export type KolKpiContractStatus =
  (typeof KolKpiContractStatus)[keyof typeof KolKpiContractStatus];
export const KolKpiContractStatusSchema = z.enum([
  KolKpiContractStatus.ACTIVE,
  KolKpiContractStatus.PAUSED,
  KolKpiContractStatus.COMPLETED,
  KolKpiContractStatus.EXPIRED,
  KolKpiContractStatus.CANCELLED,
]);

export const KolItemAttributionSource = {
  MARKETPLACE_CREATOR: 'MARKETPLACE_CREATOR',
  VOUCHER_CODE: 'VOUCHER_CODE',
  SHORTLINK_UTM: 'SHORTLINK_UTM',
} as const;
export type KolItemAttributionSource =
  (typeof KolItemAttributionSource)[keyof typeof KolItemAttributionSource];
export const KolItemAttributionSourceSchema = z.enum([
  KolItemAttributionSource.MARKETPLACE_CREATOR,
  KolItemAttributionSource.VOUCHER_CODE,
  KolItemAttributionSource.SHORTLINK_UTM,
]);

export const KolOrderItemEscrowStatus = {
  PENDING_DELIVERY: 'PENDING_DELIVERY',
  ESCROW_HOLD: 'ESCROW_HOLD',
  QUALIFIED: 'QUALIFIED',
  VOIDED_CANCEL_RMA: 'VOIDED_CANCEL_RMA',
  FLAGGED_SUSPICIOUS: 'FLAGGED_SUSPICIOUS',
} as const;
export type KolOrderItemEscrowStatus =
  (typeof KolOrderItemEscrowStatus)[keyof typeof KolOrderItemEscrowStatus];
export const KolOrderItemEscrowStatusSchema = z.enum([
  KolOrderItemEscrowStatus.PENDING_DELIVERY,
  KolOrderItemEscrowStatus.ESCROW_HOLD,
  KolOrderItemEscrowStatus.QUALIFIED,
  KolOrderItemEscrowStatus.VOIDED_CANCEL_RMA,
  KolOrderItemEscrowStatus.FLAGGED_SUSPICIOUS,
]);

export const KolKpiMilestoneTierDtoSchema = z.object({
  tierOrder: z.coerce.number().int().min(1).max(20),
  targetSoldQty: z.coerce.number().int().min(1).max(1_000_000),
  bonusVnd: z.coerce.number().int().nonnegative().max(10_000_000_000),
  labelVi: z.string().trim().min(1).max(160),
});
export const KolKpiMilestoneTierSchema = KolKpiMilestoneTierDtoSchema;
export type KolKpiMilestoneTierDto = z.infer<typeof KolKpiMilestoneTierDtoSchema>;
export type KolKpiMilestoneTierDTO = KolKpiMilestoneTierDto;

export const KolProductKpiContractDtoSchema = z.object({
  id: z.string().min(1),
  contractCode: z.string().min(1).max(48),
  affiliateId: z.string().min(1),
  affiliateCode: z.string().optional(),
  affiliateName: z.string().optional(),
  campaignId: z.string().nullable().optional(),
  campaignName: z.string().nullable().optional(),
  titleVi: z.string().min(1).max(200),
  scopeType: KolKpiScopeTypeSchema,
  targetProductIds: z.array(z.string().min(1)).default([]),
  targetProductNames: z.array(z.string().min(1)).default([]),
  targetCategorySlug: z.string().max(120).nullable().optional(),
  milestones: z.array(KolKpiMilestoneTierDtoSchema).default([]),
  returnEscrowDays: z.number().int().min(0).max(60).default(14),
  startsAt: z.string(),
  endsAt: z.string().nullable().optional(),
  pendingEscrowQty: z.number().int().nonnegative().default(0),
  cancelledOrRmaQty: z.number().int().nonnegative().default(0),
  qualifiedNetQty: z.number().int().nonnegative().default(0),
  unlockedBonusVnd: z.number().int().nonnegative().default(0),
  settledBonusVnd: z.number().int().nonnegative().default(0),
  unlockedTiers: z.array(z.number().int().min(1)).default([]),
  fraudHold: z.boolean().default(false),
  fraudHoldReasonVi: z.string().nullable().optional(),
  status: KolKpiContractStatusSchema,
  notes: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export const KolProductKpiContractSchema = KolProductKpiContractDtoSchema;
export type KolProductKpiContractDto = z.infer<typeof KolProductKpiContractDtoSchema>;
export type KolProductKpiContractDTO = KolProductKpiContractDto;

export const CreateKolProductKpiContractInputSchema = z.object({
  contractCode: z.string().trim().min(2).max(48).optional(),
  affiliateId: z.string().trim().min(1),
  campaignId: z.string().trim().min(1).nullable().optional(),
  titleVi: z.string().trim().min(2).max(200),
  scopeType: KolKpiScopeTypeSchema.default(KolKpiScopeType.PRODUCT),
  targetProductIds: z.array(z.string().trim().min(1)).max(100).default([]),
  targetProductNames: z.array(z.string().trim().min(1).max(255)).max(100).default([]),
  targetCategorySlug: z.string().trim().max(120).nullable().optional(),
  milestones: z.array(KolKpiMilestoneTierDtoSchema).min(1).max(12),
  returnEscrowDays: z.coerce.number().int().min(0).max(60).default(14),
  startsAt: z.string().trim().min(1).optional(),
  endsAt: z.string().trim().min(1).nullable().optional(),
  status: KolKpiContractStatusSchema.default(KolKpiContractStatus.ACTIVE),
  notes: z.string().trim().max(1000).nullable().optional(),
});
export type CreateKolProductKpiContractInput = z.infer<
  typeof CreateKolProductKpiContractInputSchema
>;

export const UpdateKolProductKpiContractInputSchema =
  CreateKolProductKpiContractInputSchema.partial().extend({
    fraudHold: z.boolean().optional(),
    fraudHoldReasonVi: z.string().trim().max(500).nullable().optional(),
  });
export type UpdateKolProductKpiContractInput = z.infer<
  typeof UpdateKolProductKpiContractInputSchema
>;

export const KolOrderItemAttributionDtoSchema = z.object({
  id: z.string().min(1),
  affiliateId: z.string().min(1),
  affiliateCode: z.string().min(1).max(40),
  orderId: z.string().min(1),
  orderCode: z.string().min(1).max(48),
  orderItemId: z.string().min(1).max(80),
  orderChannel: z.string().min(1).max(32),
  attributionSource: KolItemAttributionSourceSchema,
  productId: z.string().nullable().optional(),
  skuId: z.string().nullable().optional(),
  skuCode: z.string().max(64).nullable().optional(),
  productName: z.string().max(255).nullable().optional(),
  orderedQty: z.number().int().positive(),
  cancelledQty: z.number().int().nonnegative().default(0),
  rmaReturnedQty: z.number().int().nonnegative().default(0),
  netEligibleQty: z.number().int().nonnegative().optional(),
  unitPriceVnd: z.number().int().nonnegative().default(0),
  buyerFingerprint: z.string().max(128).nullable().optional(),
  escrowStatus: KolOrderItemEscrowStatusSchema,
  deliveredAt: z.string().nullable().optional(),
  qualifiesAfterAt: z.string().nullable().optional(),
  qualifiedAt: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export const KolOrderItemAttributionSchema = KolOrderItemAttributionDtoSchema;
export type KolOrderItemAttributionDto = z.infer<typeof KolOrderItemAttributionDtoSchema>;
export type KolOrderItemAttributionDTO = KolOrderItemAttributionDto;

// ----------------------------------------------------------------------------
// 2. Stage 3: Video View / Hashtag Rewards, Anti-View-Bot & KOL Magic Portal
// ----------------------------------------------------------------------------

export const KolVideoPlatform = {
  TIKTOK: 'TIKTOK',
  FACEBOOK_REELS: 'FACEBOOK_REELS',
  INSTAGRAM_REELS: 'INSTAGRAM_REELS',
  YOUTUBE_SHORTS: 'YOUTUBE_SHORTS',
} as const;
export type KolVideoPlatform = (typeof KolVideoPlatform)[keyof typeof KolVideoPlatform];
export const KolVideoPlatformSchema = z.enum([
  KolVideoPlatform.TIKTOK,
  KolVideoPlatform.FACEBOOK_REELS,
  KolVideoPlatform.INSTAGRAM_REELS,
  KolVideoPlatform.YOUTUBE_SHORTS,
]);

export const KolVideoVerificationMethod = {
  CREATOR_OAUTH: 'CREATOR_OAUTH',
  PORTAL_SUBMIT: 'PORTAL_SUBMIT',
  ADMIN_MANUAL: 'ADMIN_MANUAL',
} as const;
export type KolVideoVerificationMethod =
  (typeof KolVideoVerificationMethod)[keyof typeof KolVideoVerificationMethod];
export const KolVideoVerificationMethodSchema = z.enum([
  KolVideoVerificationMethod.CREATOR_OAUTH,
  KolVideoVerificationMethod.PORTAL_SUBMIT,
  KolVideoVerificationMethod.ADMIN_MANUAL,
]);

export const KolVideoPayoutStatus = {
  PENDING_HOLD: 'PENDING_HOLD',
  ANOMALY_REVIEW: 'ANOMALY_REVIEW',
  APPROVED_FOR_PAYOUT: 'APPROVED_FOR_PAYOUT',
  SETTLED: 'SETTLED',
  REJECTED: 'REJECTED',
} as const;
export type KolVideoPayoutStatus =
  (typeof KolVideoPayoutStatus)[keyof typeof KolVideoPayoutStatus];
export const KolVideoPayoutStatusSchema = z.enum([
  KolVideoPayoutStatus.PENDING_HOLD,
  KolVideoPayoutStatus.ANOMALY_REVIEW,
  KolVideoPayoutStatus.APPROVED_FOR_PAYOUT,
  KolVideoPayoutStatus.SETTLED,
  KolVideoPayoutStatus.REJECTED,
]);

export const KolCreatorOAuthStatus = {
  CONNECTED: 'CONNECTED',
  EXPIRED: 'EXPIRED',
  REVOKED: 'REVOKED',
} as const;
export type KolCreatorOAuthStatus =
  (typeof KolCreatorOAuthStatus)[keyof typeof KolCreatorOAuthStatus];
export const KolCreatorOAuthStatusSchema = z.enum([
  KolCreatorOAuthStatus.CONNECTED,
  KolCreatorOAuthStatus.EXPIRED,
  KolCreatorOAuthStatus.REVOKED,
]);

export const KolViewRewardTierDtoSchema = z.object({
  minViews: z.coerce.number().int().min(1).max(1_000_000_000),
  rewardVnd: z.coerce.number().int().nonnegative().max(10_000_000_000),
  labelVi: z.string().trim().min(1).max(160),
});
export const KolViewRewardTierSchema = KolViewRewardTierDtoSchema;
export type KolViewRewardTierDto = z.infer<typeof KolViewRewardTierDtoSchema>;
export type KolViewRewardTierDTO = KolViewRewardTierDto;

export const KolViewRewardRuleDtoSchema = z.object({
  id: z.string().min(1),
  ruleCode: z.string().min(1).max(48),
  campaignId: z.string().nullable().optional(),
  campaignName: z.string().nullable().optional(),
  titleVi: z.string().min(1).max(200),
  requiredHashtags: z.array(z.string().min(1)).default(['#tryvibe']),
  minPublicDays: z.number().int().min(0).max(90).default(7),
  minEngagementRateBps: z.number().int().min(0).max(10000).default(100),
  minShortlinkClicks: z.number().int().nonnegative().default(5),
  minAttributedOrders: z.number().int().nonnegative().default(0),
  maxRewardCapPerVideoVnd: z.number().int().nonnegative().default(5_000_000),
  viewTiers: z.array(KolViewRewardTierDtoSchema).default([]),
  isActive: z.boolean().default(true),
  startsAt: z.string(),
  endsAt: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export const KolViewRewardRuleSchema = KolViewRewardRuleDtoSchema;
export type KolViewRewardRuleDto = z.infer<typeof KolViewRewardRuleDtoSchema>;
export type KolViewRewardRuleDTO = KolViewRewardRuleDto;

export const CreateKolViewRewardRuleInputSchema = z.object({
  ruleCode: z.string().trim().min(2).max(48).optional(),
  campaignId: z.string().trim().min(1).nullable().optional(),
  titleVi: z.string().trim().min(2).max(200),
  requiredHashtags: z.array(z.string().trim().min(2).max(80)).min(1).max(20).default(['#tryvibe']),
  minPublicDays: z.coerce.number().int().min(0).max(90).default(7),
  minEngagementRateBps: z.coerce.number().int().min(0).max(10000).default(100),
  minShortlinkClicks: z.coerce.number().int().nonnegative().default(5),
  minAttributedOrders: z.coerce.number().int().nonnegative().default(0),
  maxRewardCapPerVideoVnd: z.coerce.number().int().nonnegative().max(1_000_000_000).default(5_000_000),
  viewTiers: z.array(KolViewRewardTierDtoSchema).min(1).max(12),
  isActive: z.boolean().default(true),
  startsAt: z.string().trim().min(1).optional(),
  endsAt: z.string().trim().min(1).nullable().optional(),
});
export type CreateKolViewRewardRuleInput = z.infer<typeof CreateKolViewRewardRuleInputSchema>;

export const UpdateKolViewRewardRuleInputSchema = CreateKolViewRewardRuleInputSchema.partial();
export type UpdateKolViewRewardRuleInput = z.infer<typeof UpdateKolViewRewardRuleInputSchema>;

export const KolVideoSubmissionDtoSchema = z.object({
  id: z.string().min(1),
  affiliateId: z.string().min(1),
  affiliateCode: z.string().optional(),
  affiliateName: z.string().optional(),
  ruleId: z.string().nullable().optional(),
  ruleCode: z.string().nullable().optional(),
  ruleTitleVi: z.string().nullable().optional(),
  campaignId: z.string().nullable().optional(),
  productId: z.string().nullable().optional(),
  productName: z.string().nullable().optional(),
  platform: KolVideoPlatformSchema,
  videoUrl: z.string().min(1),
  externalVideoId: z.string().min(1).max(160),
  verificationMethod: KolVideoVerificationMethodSchema,
  captionText: z.string().default(''),
  detectedHashtags: z.array(z.string()).default([]),
  hashtagMatched: z.boolean().default(false),
  isPublic: z.boolean().default(true),
  publishedAt: z.string(),
  publicDaysCount: z.number().int().nonnegative().default(0),
  viewsCount: z.number().int().nonnegative().default(0),
  likesCount: z.number().int().nonnegative().default(0),
  commentsCount: z.number().int().nonnegative().default(0),
  sharesCount: z.number().int().nonnegative().default(0),
  engagementRateBps: z.number().int().nonnegative().default(0),
  attributedClicksCount: z.number().int().nonnegative().default(0),
  attributedOrdersCount: z.number().int().nonnegative().default(0),
  calculatedViewRewardVnd: z.number().int().nonnegative().default(0),
  cappedViewRewardVnd: z.number().int().nonnegative().default(0),
  anomalyFlag: z.boolean().default(false),
  anomalyReasonVi: z.string().nullable().optional(),
  payoutStatus: KolVideoPayoutStatusSchema,
  reviewedByEmail: z.string().nullable().optional(),
  reviewNoteVi: z.string().nullable().optional(),
  reviewedAt: z.string().nullable().optional(),
  settlementId: z.string().nullable().optional(),
  lastSyncedAt: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export const KolVideoSubmissionSchema = KolVideoSubmissionDtoSchema;
export type KolVideoSubmissionDto = z.infer<typeof KolVideoSubmissionDtoSchema>;
export type KolVideoSubmissionDTO = KolVideoSubmissionDto;

export const SubmitKolPortalVideoInputSchema = z.object({
  platform: KolVideoPlatformSchema,
  videoUrl: SafePublicHttpsVideoUrlSchema,
  externalVideoId: z.string().trim().min(1).max(160).optional(),
  ruleId: z.string().trim().min(1).nullable().optional(),
  campaignId: z.string().trim().min(1).nullable().optional(),
  productId: z.string().trim().min(1).nullable().optional(),
  captionText: z.string().trim().max(4000).optional().default(''),
  publishedAt: z.string().trim().min(1).optional(),
  viewsCount: z.coerce.number().int().nonnegative().optional(),
  likesCount: z.coerce.number().int().nonnegative().optional(),
  commentsCount: z.coerce.number().int().nonnegative().optional(),
  sharesCount: z.coerce.number().int().nonnegative().optional(),
});
export type SubmitKolPortalVideoInput = z.infer<typeof SubmitKolPortalVideoInputSchema>;

export const ReviewKolVideoSubmissionInputSchema = z.object({
  payoutStatus: z.enum([
    KolVideoPayoutStatus.APPROVED_FOR_PAYOUT,
    KolVideoPayoutStatus.ANOMALY_REVIEW,
    KolVideoPayoutStatus.REJECTED,
  ]),
  reviewNoteVi: z.string().trim().max(1000).nullable().optional(),
  viewsCount: z.coerce.number().int().nonnegative().optional(),
  likesCount: z.coerce.number().int().nonnegative().optional(),
  commentsCount: z.coerce.number().int().nonnegative().optional(),
  sharesCount: z.coerce.number().int().nonnegative().optional(),
  isPublic: z.boolean().optional(),
  anomalyFlag: z.boolean().optional(),
  anomalyReasonVi: z.string().trim().max(500).nullable().optional(),
});
export type ReviewKolVideoSubmissionInput = z.infer<typeof ReviewKolVideoSubmissionInputSchema>;

/** Safe connection metadata — strictly omits encrypted_tokens_payload / iv / auth_tag. */
export const KolCreatorOAuthConnectionDtoSchema = z.object({
  id: z.string().min(1),
  affiliateId: z.string().min(1),
  platform: KolVideoPlatformSchema,
  creatorOpenId: z.string().nullable().optional(),
  creatorHandle: z.string().nullable().optional(),
  creatorDisplayName: z.string().nullable().optional(),
  tokenExpiresAt: z.string().nullable().optional(),
  scopesText: z.string().nullable().optional(),
  status: KolCreatorOAuthStatusSchema,
  connectedAt: z.string(),
  updatedAt: z.string(),
});
export type KolCreatorOAuthConnectionDto = z.infer<typeof KolCreatorOAuthConnectionDtoSchema>;

/** Safe token metadata — strictly omits SHA-256 token_hash and raw token. */
export const KolPortalTokenSummaryDtoSchema = z.object({
  id: z.string().min(1),
  affiliateId: z.string().min(1),
  tokenPrefix: z.string().min(4).max(24),
  labelVi: z.string().max(160).nullable().optional(),
  expiresAt: z.string(),
  revokedAt: z.string().nullable().optional(),
  lastUsedAt: z.string().nullable().optional(),
  issuedByEmail: z.string().nullable().optional(),
  createdAt: z.string(),
});
export type KolPortalTokenSummaryDto = z.infer<typeof KolPortalTokenSummaryDtoSchema>;

export const IssueKolPortalTokenInputSchema = z.object({
  labelVi: z.string().trim().max(160).nullable().optional(),
  expiresInDays: z.coerce.number().int().min(1).max(365).default(30),
});
export type IssueKolPortalTokenInput = z.infer<typeof IssueKolPortalTokenInputSchema>;

export const IssueKolPortalTokenResponseDtoSchema = z.object({
  tokenId: z.string().min(1),
  affiliateId: z.string().min(1),
  affiliateCode: z.string().min(1),
  rawToken: z.string().regex(/^[a-f0-9]{32,128}$/i),
  tokenPrefix: z.string().min(4).max(24),
  portalPath: z.string().min(1),
  portalUrl: z.string().url().optional(),
  labelVi: z.string().nullable().optional(),
  expiresAt: z.string(),
  createdAt: z.string(),
});
export type IssueKolPortalTokenResponseDto = z.infer<typeof IssueKolPortalTokenResponseDtoSchema>;
export type IssueKolPortalTokenResponseDTO = IssueKolPortalTokenResponseDto;

/**
 * Public `/kol-portal/[token]` profile & snapshot — strictly omits bankAccountNo,
 * taxCodeOrCccd, email, phone, token_hash, and ALL Layer-5 COGS/WAC/profit fields!
 */
export const PublicKolPortalProfileDtoSchema = z.object({
  affiliateId: z.string().min(1),
  code: z.string().min(1),
  displayName: z.string().min(1),
  channelType: AffiliateChannelTypeSchema,
  socialHandle: z.string().nullable().optional(),
  tierLevel: KolTierLevelSchema.optional(),
  commissionRateBps: z.number().int().min(0).max(5000),
  linkedVoucherCode: z.string().nullable().optional(),
  trackingShortUrl: z.string().nullable().optional(),
});
export type PublicKolPortalProfileDto = z.infer<typeof PublicKolPortalProfileDtoSchema>;

export const PublicKolPortalSummaryDtoSchema = z.object({
  totalClicks: z.number().int().nonnegative().default(0),
  pendingEscrowUnits: z.number().int().nonnegative().default(0),
  qualifiedSoldUnits: z.number().int().nonnegative().default(0),
  pendingCommissionVnd: z.number().int().nonnegative().default(0),
  approvedCommissionVnd: z.number().int().nonnegative().default(0),
  unlockedKpiBonusVnd: z.number().int().nonnegative().default(0),
  approvedViewBonusVnd: z.number().int().nonnegative().default(0),
  paidTotalVnd: z.number().int().nonnegative().default(0),
});
export type PublicKolPortalSummaryDto = z.infer<typeof PublicKolPortalSummaryDtoSchema>;

export const PublicKolPortalItemAttributionViewSchema = KolOrderItemAttributionDtoSchema.omit({
  buyerFingerprint: true,
});
export type PublicKolPortalItemAttributionView = z.infer<
  typeof PublicKolPortalItemAttributionViewSchema
>;

export const PublicKolPortalSnapshotDtoSchema = z.object({
  profile: PublicKolPortalProfileDtoSchema,
  summary: PublicKolPortalSummaryDtoSchema,
  kpiContracts: z.array(KolProductKpiContractDtoSchema).default([]),
  recentItemAttributions: z.array(PublicKolPortalItemAttributionViewSchema).default([]),
  activeViewRules: z.array(KolViewRewardRuleDtoSchema).default([]),
  videoSubmissions: z.array(KolVideoSubmissionDtoSchema).default([]),
  oauthConnections: z.array(KolCreatorOAuthConnectionDtoSchema).default([]),
  tokenExpiresAt: z.string(),
  generatedAt: z.string(),
});
export type PublicKolPortalSnapshotDto = z.infer<typeof PublicKolPortalSnapshotDtoSchema>;
export type PublicKolPortalSnapshotDTO = PublicKolPortalSnapshotDto;
