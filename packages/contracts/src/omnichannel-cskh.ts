import { z } from 'zod';
import {
  OrderStatus,
  OrderStatusSchema,
  PaymentMethod,
  PaymentMethodSchema,
  ShippingMethod,
  ShippingMethodSchema,
} from './order-rma';
import {
  optionalHttpUrlSchema,
  requiredHttpUrlSchema,
} from './shared-web/common-utils';

// ============================================================================
// Stage U1 -> U5 (v9.1 -> v10.0): Unified Omnichannel Secure CSKH Hub Contracts,
// Cross-Channel Zero-PII Identity Linking, External Marketplace Order Mirror,
// Damage-Proof Forensics, Fraud-Ring LSH Cluster & Dispute Dossier Schemas,
// and Pure Mathematical 8-Band LSH pHash Helpers (CHK-01 .. CHK-04, BN-01 .. BN-06)
// ============================================================================

// ----------------------------------------------------------------------------
// 1. Omnichannel Platforms, Normalizer & Platform Policy Metadata (CHK-01)
// ----------------------------------------------------------------------------

export const OmnichannelPlatform = {
  WEB_STOREFRONT: 'WEB_STOREFRONT',
  TIKTOK_SHOP: 'TIKTOK_SHOP',
  SHOPEE_SHOP: 'SHOPEE_SHOP',
  ZALO_OA: 'ZALO_OA',
  FACEBOOK_MESSENGER: 'FACEBOOK_MESSENGER',
} as const;
export type OmnichannelPlatform =
  (typeof OmnichannelPlatform)[keyof typeof OmnichannelPlatform];
export const OmnichannelPlatformSchema = z.enum([
  OmnichannelPlatform.WEB_STOREFRONT,
  OmnichannelPlatform.TIKTOK_SHOP,
  OmnichannelPlatform.SHOPEE_SHOP,
  OmnichannelPlatform.ZALO_OA,
  OmnichannelPlatform.FACEBOOK_MESSENGER,
]);

export const ALL_OMNICHANNEL_PLATFORMS: readonly OmnichannelPlatform[] = [
  OmnichannelPlatform.WEB_STOREFRONT,
  OmnichannelPlatform.TIKTOK_SHOP,
  OmnichannelPlatform.SHOPEE_SHOP,
  OmnichannelPlatform.ZALO_OA,
  OmnichannelPlatform.FACEBOOK_MESSENGER,
] as const;

export const ExternalMarketplacePlatform = {
  TIKTOK_SHOP: 'TIKTOK_SHOP',
  SHOPEE_SHOP: 'SHOPEE_SHOP',
  ZALO_OA: 'ZALO_OA',
  FACEBOOK_MESSENGER: 'FACEBOOK_MESSENGER',
} as const;
export type ExternalMarketplacePlatform =
  (typeof ExternalMarketplacePlatform)[keyof typeof ExternalMarketplacePlatform];
export const ExternalMarketplacePlatformSchema = z.enum([
  ExternalMarketplacePlatform.TIKTOK_SHOP,
  ExternalMarketplacePlatform.SHOPEE_SHOP,
  ExternalMarketplacePlatform.ZALO_OA,
  ExternalMarketplacePlatform.FACEBOOK_MESSENGER,
]);

export const EXTERNAL_MARKETPLACE_PLATFORMS: readonly ExternalMarketplacePlatform[] = [
  ExternalMarketplacePlatform.TIKTOK_SHOP,
  ExternalMarketplacePlatform.SHOPEE_SHOP,
  ExternalMarketplacePlatform.ZALO_OA,
  ExternalMarketplacePlatform.FACEBOOK_MESSENGER,
] as const;

const OMNICHANNEL_PLATFORM_ALIAS_MAP: Readonly<Record<string, OmnichannelPlatform>> = {
  WEB_STOREFRONT: OmnichannelPlatform.WEB_STOREFRONT,
  WEB: OmnichannelPlatform.WEB_STOREFRONT,
  WEBSITE: OmnichannelPlatform.WEB_STOREFRONT,
  STOREFRONT: OmnichannelPlatform.WEB_STOREFRONT,
  PWA: OmnichannelPlatform.WEB_STOREFRONT,
  TIKTOK_SHOP: OmnichannelPlatform.TIKTOK_SHOP,
  TIKTOK: OmnichannelPlatform.TIKTOK_SHOP,
  TIKTOKSHOP: OmnichannelPlatform.TIKTOK_SHOP,
  TTS: OmnichannelPlatform.TIKTOK_SHOP,
  SHOPEE_SHOP: OmnichannelPlatform.SHOPEE_SHOP,
  SHOPEE: OmnichannelPlatform.SHOPEE_SHOP,
  SHOPEESHOP: OmnichannelPlatform.SHOPEE_SHOP,
  SHP: OmnichannelPlatform.SHOPEE_SHOP,
  ZALO_OA: OmnichannelPlatform.ZALO_OA,
  ZALO: OmnichannelPlatform.ZALO_OA,
  ZALOOA: OmnichannelPlatform.ZALO_OA,
  ZOA: OmnichannelPlatform.ZALO_OA,
  ZLO: OmnichannelPlatform.ZALO_OA,
  FACEBOOK_MESSENGER: OmnichannelPlatform.FACEBOOK_MESSENGER,
  FACEBOOK: OmnichannelPlatform.FACEBOOK_MESSENGER,
  MESSENGER: OmnichannelPlatform.FACEBOOK_MESSENGER,
  FB_MESSENGER: OmnichannelPlatform.FACEBOOK_MESSENGER,
  FB: OmnichannelPlatform.FACEBOOK_MESSENGER,
  FBM: OmnichannelPlatform.FACEBOOK_MESSENGER,
  META: OmnichannelPlatform.FACEBOOK_MESSENGER,
};

/**
 * Deterministically normalizes arbitrary channel/platform strings into one of
 * the 5 canonical `OmnichannelPlatform` values, returning `fallback` when unknown.
 */
export function normalizeOmnichannelPlatform(
  input: unknown,
  fallback: OmnichannelPlatform = OmnichannelPlatform.WEB_STOREFRONT,
): OmnichannelPlatform {
  if (typeof input !== 'string') {
    return fallback;
  }
  const cleaned = input
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '_');
  if (!cleaned) {
    return fallback;
  }
  return OMNICHANNEL_PLATFORM_ALIAS_MAP[cleaned] ?? fallback;
}

export const OmnichannelPlatformPolicyMetaSchema = z.object({
  labelVi: z.string().min(1),
  shortBadgeVi: z.string().min(1),
  defaultReplyWindowHours: z.number().int().positive(),
  forbidExternalUrls: z.boolean(),
  forbidPhoneLeakInReply: z.boolean(),
  orderPrefix: z.string().min(2).max(8),
});
export type OmnichannelPlatformPolicyMeta = z.infer<
  typeof OmnichannelPlatformPolicyMetaSchema
>;

const OMNICHANNEL_PLATFORM_POLICY_META: Readonly<
  Record<OmnichannelPlatform, OmnichannelPlatformPolicyMeta>
> = {
  [OmnichannelPlatform.WEB_STOREFRONT]: {
    labelVi: 'Website TryVibe',
    shortBadgeVi: 'Website',
    defaultReplyWindowHours: 72,
    forbidExternalUrls: false,
    forbidPhoneLeakInReply: false,
    orderPrefix: 'ORD',
  },
  [OmnichannelPlatform.TIKTOK_SHOP]: {
    labelVi: 'TikTok Shop',
    shortBadgeVi: 'TikTok',
    defaultReplyWindowHours: 24,
    forbidExternalUrls: true,
    forbidPhoneLeakInReply: true,
    orderPrefix: 'TTS',
  },
  [OmnichannelPlatform.SHOPEE_SHOP]: {
    labelVi: 'Shopee Shop',
    shortBadgeVi: 'Shopee',
    defaultReplyWindowHours: 24,
    forbidExternalUrls: true,
    forbidPhoneLeakInReply: true,
    orderPrefix: 'SHP',
  },
  [OmnichannelPlatform.ZALO_OA]: {
    labelVi: 'Zalo Official Account',
    shortBadgeVi: 'Zalo OA',
    defaultReplyWindowHours: 24,
    forbidExternalUrls: false,
    forbidPhoneLeakInReply: false,
    orderPrefix: 'ZLO',
  },
  [OmnichannelPlatform.FACEBOOK_MESSENGER]: {
    labelVi: 'Facebook Messenger',
    shortBadgeVi: 'Messenger',
    defaultReplyWindowHours: 24,
    forbidExternalUrls: false,
    forbidPhoneLeakInReply: false,
    orderPrefix: 'FBM',
  },
};

/**
 * Returns deterministic Vietnamese display labels, 24h SLA window metadata,
 * anti-ban marketplace outbound policy flags, and canonical order prefix for a platform.
 */
export function getOmnichannelPlatformPolicyMeta(
  platform: OmnichannelPlatform,
): OmnichannelPlatformPolicyMeta {
  const normalized = normalizeOmnichannelPlatform(
    platform,
    OmnichannelPlatform.WEB_STOREFRONT,
  );
  return { ...OMNICHANNEL_PLATFORM_POLICY_META[normalized] };
}

// ----------------------------------------------------------------------------
// 2. Inbound / Outbound Omnichannel Event & Delivery Contracts (BN-01, BN-02)
// ----------------------------------------------------------------------------

export const OmnichannelAttachmentHint = {
  AUTO: 'AUTO',
  BANK_RECEIPT: 'BANK_RECEIPT',
  DAMAGE_PROOF: 'DAMAGE_PROOF',
} as const;
export type OmnichannelAttachmentHint =
  (typeof OmnichannelAttachmentHint)[keyof typeof OmnichannelAttachmentHint];
export const OmnichannelAttachmentHintSchema = z.enum([
  OmnichannelAttachmentHint.AUTO,
  OmnichannelAttachmentHint.BANK_RECEIPT,
  OmnichannelAttachmentHint.DAMAGE_PROOF,
]);

export const OmnichannelMediaAttachmentInputSchema = z.object({
  mediaId: z.string().trim().min(1).max(160),
  mediaType: z.literal('IMAGE').default('IMAGE'),
  sourceUrl: z.string().trim().min(1).max(2048),
  mimeType: z.string().trim().min(1).max(120).default('image/jpeg'),
  attachmentHint: OmnichannelAttachmentHintSchema.default(OmnichannelAttachmentHint.AUTO),
  byteSize: z.number().int().nonnegative().nullable().optional(),
  fileName: z.string().trim().max(255).nullable().optional(),
});
export type OmnichannelMediaAttachmentInput = z.infer<
  typeof OmnichannelMediaAttachmentInputSchema
>;

export const NormalizedInboundChannelEventSchema = z.object({
  eventId: z.string().trim().min(1).max(160),
  platform: OmnichannelPlatformSchema,
  externalThreadId: z.string().trim().min(1).max(160),
  externalSenderId: z.string().trim().min(1).max(160),
  senderDisplayName: z.string().trim().max(160).nullable().optional().default(null),
  externalOrderSn: z.string().trim().max(96).nullable().optional().default(null),
  text: z.string().max(4000).default(''),
  mediaAttachments: z.array(OmnichannelMediaAttachmentInputSchema).max(10).default([]),
  receivedAt: z.string().min(1),
  replyWindowExpiresAt: z.string().min(1).nullable().optional().default(null),
  isSandboxSimulation: z.boolean().default(false),
  rawMetadata: z.record(z.unknown()).default({}),
});
export type NormalizedInboundChannelEvent = z.infer<
  typeof NormalizedInboundChannelEventSchema
>;

export const OutboundDeliveryStatus = {
  PENDING: 'PENDING',
  DELIVERED: 'DELIVERED',
  RETRYING: 'RETRYING',
  EXPIRED_24H_WINDOW: 'EXPIRED_24H_WINDOW',
  BLOCKED_POLICY: 'BLOCKED_POLICY',
  FAILED_PERMANENT: 'FAILED_PERMANENT',
} as const;
export type OutboundDeliveryStatus =
  (typeof OutboundDeliveryStatus)[keyof typeof OutboundDeliveryStatus];
export const OutboundDeliveryStatusSchema = z.enum([
  OutboundDeliveryStatus.PENDING,
  OutboundDeliveryStatus.DELIVERED,
  OutboundDeliveryStatus.RETRYING,
  OutboundDeliveryStatus.EXPIRED_24H_WINDOW,
  OutboundDeliveryStatus.BLOCKED_POLICY,
  OutboundDeliveryStatus.FAILED_PERMANENT,
]);
export const ALL_OUTBOUND_DELIVERY_STATUSES: readonly OutboundDeliveryStatus[] = [
  OutboundDeliveryStatus.PENDING,
  OutboundDeliveryStatus.DELIVERED,
  OutboundDeliveryStatus.RETRYING,
  OutboundDeliveryStatus.EXPIRED_24H_WINDOW,
  OutboundDeliveryStatus.BLOCKED_POLICY,
  OutboundDeliveryStatus.FAILED_PERMANENT,
] as const;

export const OutboundChannelDeliveryJobSchema = z.object({
  jobId: z.string().trim().min(1).max(160),
  sessionId: z.string().trim().min(1).max(128),
  messageId: z.string().trim().min(1).max(128).nullable().optional().default(null),
  platform: OmnichannelPlatformSchema,
  externalThreadId: z.string().trim().min(1).max(160),
  externalRecipientId: z.string().trim().max(160).nullable().optional().default(null),
  formattedText: z.string().trim().min(1).max(4000),
  status: OutboundDeliveryStatusSchema.default(OutboundDeliveryStatus.PENDING),
  attemptCount: z.number().int().nonnegative().default(0),
  maxAttempts: z.number().int().positive().max(10).default(3),
  nextRetryAt: z.string().nullable().optional().default(null),
  replyWindowExpiresAt: z.string().nullable().optional().default(null),
  policyViolationsStripped: z.array(z.string().max(160)).default([]),
  lastError: z.string().max(500).nullable().optional().default(null),
  isSandboxSimulation: z.boolean().default(false),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1).optional(),
  deliveredAt: z.string().nullable().optional().default(null),
});
export type OutboundChannelDeliveryJob = z.infer<typeof OutboundChannelDeliveryJobSchema>;

// ----------------------------------------------------------------------------
// 3. Cross-Channel Zero-PII Identity Linking Contracts (CHK-02)
// ----------------------------------------------------------------------------

export const ChannelCustomerIdentityLinkSchema = z.object({
  id: z.string().trim().min(1).max(128),
  sourcePlatform: OmnichannelPlatformSchema,
  externalSenderHash: z.string().trim().min(16).max(128),
  senderDisplayNameEnc: z.string().max(1024).nullable().default(null),
  identityBlindHashes: z.array(z.string().trim().min(16).max(128)).default([]),
  linkedUserId: z.string().trim().max(128).nullable().default(null),
  sessionCount: z.number().int().nonnegative().default(1),
  firstSeenAt: z.string().min(1),
  lastSeenAt: z.string().min(1),
});
export type ChannelCustomerIdentityLink = z.infer<
  typeof ChannelCustomerIdentityLinkSchema
>;
export type ChannelCustomerIdentityLinkDto = ChannelCustomerIdentityLink;

export const ResolveCrossChannelIdentityRequestSchema = z.object({
  sourcePlatform: OmnichannelPlatformSchema,
  externalSenderHash: z.string().trim().min(16).max(128),
  senderDisplayNameEnc: z.string().max(1024).nullable().optional().default(null),
  identityBlindHashes: z.array(z.string().trim().min(16).max(128)).max(50).default([]),
  linkedUserId: z.string().trim().max(128).nullable().optional().default(null),
  incrementSessionCount: z.boolean().optional().default(true),
});
export type ResolveCrossChannelIdentityRequest = z.infer<
  typeof ResolveCrossChannelIdentityRequestSchema
>;

export const ResolveCrossChannelIdentityResponseSchema = z.object({
  identity: ChannelCustomerIdentityLinkSchema.nullable().optional().default(null),
  relatedIdentities: z.array(ChannelCustomerIdentityLinkSchema).default([]),
  linkedPlatforms: z.array(OmnichannelPlatformSchema).default([]),
  linkedUserIds: z.array(z.string().trim().min(1).max(128)).default([]),
  matchedBlindHashCount: z.number().int().nonnegative().default(0),
  isReturningCrossChannelCustomer: z.boolean().default(false),
});
export type ResolveCrossChannelIdentityResponse = z.infer<
  typeof ResolveCrossChannelIdentityResponseSchema
>;

// ----------------------------------------------------------------------------
// 4. External Marketplace Order Mirror Contracts (CHK-03, BN-05)
//    Strictly omits ALL Layer-5 WAC / COGS / cost-price fields.
// ----------------------------------------------------------------------------

export const MirroredExternalOrderItemInputSchema = z.object({
  productId: z.string().trim().min(1).max(128).nullable().optional(),
  variantId: z.string().trim().min(1).max(128).nullable().optional(),
  skuId: z.string().trim().min(1).max(128).nullable().optional(),
  skuCode: z.string().trim().min(1).max(64),
  shopeeItemId: z.string().trim().min(1).max(128).nullable().optional(),
  shopeeModelId: z.string().trim().min(1).max(128).nullable().optional(),
  tiktokShopProductId: z.string().trim().min(1).max(128).nullable().optional(),
  tiktokShopSkuId: z.string().trim().min(1).max(128).nullable().optional(),
  productName: z.string().trim().min(1).max(255),
  colorName: z.string().trim().min(1).max(64),
  sizeCode: z.string().trim().min(1).max(32),
  imageUrl: z.string().trim().max(2048).nullable().optional(),
  unitPriceVnd: z.number().int().nonnegative(),
  allocatedDiscountVnd: z.number().int().nonnegative().default(0),
  netRefundableUnitVnd: z.number().int().nonnegative().optional(),
  qty: z.number().int().positive().max(999),
});
export type MirroredExternalOrderItemInput = z.infer<
  typeof MirroredExternalOrderItemInputSchema
>;

export const MirroredExternalShippingAddressSchema = z.object({
  recipientName: z.string().trim().min(1).max(120).optional(),
  phone: z.string().trim().min(1).max(32).optional(),
  provinceName: z.string().trim().min(1).max(120).optional(),
  districtName: z.string().trim().min(1).max(120).optional(),
  wardName: z.string().trim().min(1).max(120).optional(),
  streetLine: z.string().trim().min(1).max(255).optional(),
  provinceCode: z.string().trim().max(32).optional(),
  districtCode: z.string().trim().max(32).optional(),
  wardCode: z.string().trim().max(32).optional(),
});
export type MirroredExternalShippingAddress = z.infer<
  typeof MirroredExternalShippingAddressSchema
>;

export const MirrorExternalOrderRequestSchema = z.object({
  orderChannel: ExternalMarketplacePlatformSchema,
  externalOrderSn: z.string().trim().min(3).max(96),
  orderCode: z.string().trim().min(3).max(64).optional(),
  userId: z.string().trim().min(1).max(128).nullable().optional(),
  externalBuyerHash: z.string().trim().min(16).max(128).nullable().optional(),
  customerPhone: z.string().trim().min(3).max(32).nullable().optional(),
  customerEmail: z.string().trim().email().max(255).nullable().optional(),
  status: OrderStatusSchema.default(OrderStatus.DELIVERED),
  paymentMethod: PaymentMethodSchema.default(PaymentMethod.COD),
  shippingMethod: ShippingMethodSchema.default(ShippingMethod.GHN),
  subtotalVnd: z.number().int().nonnegative(),
  shippingFeeVnd: z.number().int().nonnegative().default(0),
  voucherDiscountVnd: z.number().int().nonnegative().default(0),
  platformFeeVnd: z.number().int().nonnegative().default(0),
  grandTotalVnd: z.number().int().nonnegative(),
  externalCreatorHandle: z.string().trim().max(120).nullable().optional(),
  affiliateCode: z.string().trim().max(40).nullable().optional(),
  paidAt: z.string().nullable().optional(),
  deliveredAt: z.string().nullable().optional(),
  shippingAddress: MirroredExternalShippingAddressSchema.nullable().optional(),
  items: z.array(MirroredExternalOrderItemInputSchema).min(1).max(100),
  externalMetadata: z.record(z.unknown()).optional(),
});
export type MirrorExternalOrderRequest = z.infer<
  typeof MirrorExternalOrderRequestSchema
>;

export const MirroredExternalOrderSummarySchema = z.object({
  orderId: z.string().trim().min(1).max(128),
  orderCode: z.string().trim().min(1).max(64),
  orderChannel: ExternalMarketplacePlatformSchema,
  externalOrderSn: z.string().trim().min(1).max(96),
  status: OrderStatusSchema,
  grandTotalVnd: z.number().int().nonnegative(),
  platformFeeVnd: z.number().int().nonnegative().optional(),
  externalCreatorHandle: z.string().trim().max(120).nullable().optional(),
  affiliateCode: z.string().trim().max(40).nullable().optional(),
  paidAt: z.string().nullable().default(null),
  deliveredAt: z.string().nullable().default(null),
  itemCount: z.number().int().nonnegative(),
  mirroredAt: z.string().min(1),
  wasCreated: z.boolean(),
});
export type MirroredExternalOrderSummary = z.infer<
  typeof MirroredExternalOrderSummarySchema
>;

// ----------------------------------------------------------------------------
// 5. Future-Stage Ready Contracts: Sentiment Trajectory (UPG-04),
//    Fraud Ring Cluster & Dispute Dossier (UPG-03), Damage Proof Forensics (UPG-02)
// ----------------------------------------------------------------------------

export const FrustrationLevel = {
  CALM: 'CALM',
  RISING: 'RISING',
  HIGH_ESCALATION_RISK: 'HIGH_ESCALATION_RISK',
} as const;
export type FrustrationLevel = (typeof FrustrationLevel)[keyof typeof FrustrationLevel];
export const FrustrationLevelSchema = z.enum([
  FrustrationLevel.CALM,
  FrustrationLevel.RISING,
  FrustrationLevel.HIGH_ESCALATION_RISK,
]);
export const ALL_FRUSTRATION_LEVELS: readonly FrustrationLevel[] = [
  FrustrationLevel.CALM,
  FrustrationLevel.RISING,
  FrustrationLevel.HIGH_ESCALATION_RISK,
] as const;

export const FrustrationTrajectoryPointSchema = z.object({
  seqNo: z.number().int().positive(),
  score: z.number().min(0).max(100),
  level: FrustrationLevelSchema,
  recordedAt: z.string().optional(),
});
export type FrustrationTrajectoryPoint = z.infer<
  typeof FrustrationTrajectoryPointSchema
>;

export const FrustrationTrajectorySchema = z.object({
  currentScore: z.number().min(0).max(100),
  previousScore: z.number().min(0).max(100).optional().default(0),
  velocityDelta: z.number(),
  level: FrustrationLevelSchema,
  matchedSignals: z.array(z.string().max(120)).default([]),
  shouldBoostQueuePriority: z.boolean().default(false),
  deescalationToneHintVi: z.string().max(1000).nullable().optional().default(null),
  apologyVoucherEligible: z.boolean().optional().default(false),
  recommendedApologyVoucherVnd: z
    .number()
    .int()
    .nonnegative()
    .nullable()
    .optional()
    .default(null),
  marginGuardPassed: z.boolean().optional().default(true),
  turnHistory: z.array(FrustrationTrajectoryPointSchema).max(50).optional().default([]),
  evaluatedAt: z.string().min(1),
});
export type FrustrationTrajectory = z.infer<typeof FrustrationTrajectorySchema>;

export const FraudClusterRiskLevel = {
  NONE: 'NONE',
  WATCH: 'WATCH',
  HIGH_CLUSTER_RISK: 'HIGH_CLUSTER_RISK',
} as const;
export type FraudClusterRiskLevel =
  (typeof FraudClusterRiskLevel)[keyof typeof FraudClusterRiskLevel];
export const FraudClusterRiskLevelSchema = z.enum([
  FraudClusterRiskLevel.NONE,
  FraudClusterRiskLevel.WATCH,
  FraudClusterRiskLevel.HIGH_CLUSTER_RISK,
]);
export const ALL_FRAUD_CLUSTER_RISK_LEVELS: readonly FraudClusterRiskLevel[] = [
  FraudClusterRiskLevel.NONE,
  FraudClusterRiskLevel.WATCH,
  FraudClusterRiskLevel.HIGH_CLUSTER_RISK,
] as const;

export const FraudLinkSignalType = {
  PHASH_IMAGE_REUSE: 'PHASH_IMAGE_REUSE',
  SHARED_BLIND_IDENTITY_HASH: 'SHARED_BLIND_IDENTITY_HASH',
  BOTH_IMAGE_AND_IDENTITY: 'BOTH_IMAGE_AND_IDENTITY',
} as const;
export type FraudLinkSignalType =
  (typeof FraudLinkSignalType)[keyof typeof FraudLinkSignalType];
export const FraudLinkSignalTypeSchema = z.enum([
  FraudLinkSignalType.PHASH_IMAGE_REUSE,
  FraudLinkSignalType.SHARED_BLIND_IDENTITY_HASH,
  FraudLinkSignalType.BOTH_IMAGE_AND_IDENTITY,
]);

export const FraudLinkedSessionNodeSchema = z.object({
  sessionId: z.string().trim().min(1).max(128),
  sessionCode: z.string().trim().max(64).nullable().optional().default(null),
  sourcePlatform: OmnichannelPlatformSchema,
  orderCode: z.string().trim().max(64).nullable().optional().default(null),
  externalOrderSn: z.string().trim().max(96).nullable().optional().default(null),
  linkSignalType: FraudLinkSignalTypeSchema,
  minPhashHammingDistance: z
    .number()
    .int()
    .min(0)
    .max(64)
    .nullable()
    .optional()
    .default(null),
  matchedLshBands: z.array(z.string().max(16)).default([]),
  sharedBlindHashCount: z.number().int().nonnegative().default(0),
  createdAt: z.string().min(1),
});
export type FraudLinkedSessionNode = z.infer<typeof FraudLinkedSessionNodeSchema>;

export const FraudRingClusterAlertSchema = z.object({
  sessionId: z.string().trim().min(1).max(128),
  riskLevel: FraudClusterRiskLevelSchema,
  distinctPlatformCount: z.number().int().nonnegative().default(1),
  platformsInvolved: z.array(OmnichannelPlatformSchema).default([]),
  linkedSessionCount: z.number().int().nonnegative().default(0),
  linkedSessions: z.array(FraudLinkedSessionNodeSchema).default([]),
  reusedAttachmentCount: z.number().int().nonnegative().default(0),
  sharedIdentityHashCount: z.number().int().nonnegative().default(0),
  summaryVi: z.string().trim().max(1000),
  hitlAdvisoryOnly: z.boolean().default(true),
  queryLatencyMs: z.number().nonnegative().optional(),
  detectedAt: z.string().min(1),
});
export type FraudRingClusterAlert = z.infer<typeof FraudRingClusterAlertSchema>;

export const DisputeDossierTranscriptEntrySchema = z.object({
  seqNo: z.number().int().positive(),
  senderType: z.string().trim().min(1).max(64),
  contentRedacted: z.string(),
  integrityHash: z.string().trim().max(128).nullable().optional().default(null),
  prevIntegrityHash: z.string().trim().max(128).nullable().optional().default(null),
  createdAt: z.string().min(1),
});
export type DisputeDossierTranscriptEntry = z.infer<
  typeof DisputeDossierTranscriptEntrySchema
>;

export const DisputeDossierAttachmentEvidenceSchema = z.object({
  attachmentId: z.string().trim().min(1).max(128),
  attachmentType: z.string().trim().min(1).max(64),
  phashHex: z.string().trim().min(1).max(32),
  forensicsVerdict: z.string().trim().min(1).max(64),
  exifSuspicious: z.boolean().default(false),
  amountDiscrepancyVnd: z.number().int().nullable().optional().default(null),
  cielabChromaDeltaE: z.number().nonnegative().nullable().optional().default(null),
  localizedElaRatio: z.number().nonnegative().nullable().optional().default(null),
  createdAt: z.string().min(1),
});
export type DisputeDossierAttachmentEvidence = z.infer<
  typeof DisputeDossierAttachmentEvidenceSchema
>;

export const SignedDisputeDossierSchema = z.object({
  dossierId: z.string().trim().min(1).max(128),
  dossierCode: z.string().trim().min(1).max(64),
  sessionId: z.string().trim().min(1).max(128),
  sessionCode: z.string().trim().min(1).max(64),
  sourcePlatform: OmnichannelPlatformSchema,
  orderCode: z.string().trim().max(64).nullable().default(null),
  externalOrderSn: z.string().trim().max(96).nullable().default(null),
  orderStatus: z.string().trim().max(64).nullable().default(null),
  shipmentStatus: z.string().trim().max(64).nullable().optional().default(null),
  trackingCode: z.string().trim().max(96).nullable().optional().default(null),
  transcriptEntries: z.array(DisputeDossierTranscriptEntrySchema).default([]),
  attachmentEvidences: z.array(DisputeDossierAttachmentEvidenceSchema).default([]),
  fraudClusterAlert: FraudRingClusterAlertSchema.nullable().optional().default(null),
  chainValid: z.boolean(),
  chainHeadHash: z.string().trim().max(128).nullable().default(null),
  payloadSha256: z.string().trim().regex(/^[0-9a-f]{64}$/i),
  hmacSignatureHex: z.string().trim().regex(/^[0-9a-f]{64}$/i),
  qrVerificationPayload: z.string().trim().min(1).max(1024),
  generatedByUserId: z.string().trim().min(1).max(128),
  generatedAt: z.string().min(1),
});
export type SignedDisputeDossier = z.infer<typeof SignedDisputeDossierSchema>;

export const DamageProofSkuMatchVerdict = {
  MATCHED_PURCHASED_SKU: 'MATCHED_PURCHASED_SKU',
  ILLUMINATION_SHIFT_TOLERATED: 'ILLUMINATION_SHIFT_TOLERATED',
  COLOR_OR_GARMENT_MISMATCH: 'COLOR_OR_GARMENT_MISMATCH',
  REFERENCE_IMAGE_UNAVAILABLE: 'REFERENCE_IMAGE_UNAVAILABLE',
} as const;
export type DamageProofSkuMatchVerdict =
  (typeof DamageProofSkuMatchVerdict)[keyof typeof DamageProofSkuMatchVerdict];
export const DamageProofSkuMatchVerdictSchema = z.enum([
  DamageProofSkuMatchVerdict.MATCHED_PURCHASED_SKU,
  DamageProofSkuMatchVerdict.ILLUMINATION_SHIFT_TOLERATED,
  DamageProofSkuMatchVerdict.COLOR_OR_GARMENT_MISMATCH,
  DamageProofSkuMatchVerdict.REFERENCE_IMAGE_UNAVAILABLE,
]);

export const DamageProofElaAdvisoryFlag = {
  CLEAN_CONSISTENT_COMPRESSION: 'CLEAN_CONSISTENT_COMPRESSION',
  SOCIAL_RECOMPRESSION_TOLERATED: 'SOCIAL_RECOMPRESSION_TOLERATED',
  LOCALIZED_SEAM_ANOMALY_HITL_REVIEW: 'LOCALIZED_SEAM_ANOMALY_HITL_REVIEW',
} as const;
export type DamageProofElaAdvisoryFlag =
  (typeof DamageProofElaAdvisoryFlag)[keyof typeof DamageProofElaAdvisoryFlag];
export const DamageProofElaAdvisoryFlagSchema = z.enum([
  DamageProofElaAdvisoryFlag.CLEAN_CONSISTENT_COMPRESSION,
  DamageProofElaAdvisoryFlag.SOCIAL_RECOMPRESSION_TOLERATED,
  DamageProofElaAdvisoryFlag.LOCALIZED_SEAM_ANOMALY_HITL_REVIEW,
]);

export const DamageProofResolutionOptionType = {
  KEEP_ITEM_VOUCHER: 'KEEP_ITEM_VOUCHER',
  EXCHANGE_1_TO_1_QUARANTINE: 'EXCHANGE_1_TO_1_QUARANTINE',
  MANUAL_INSPECTION_REQUIRED: 'MANUAL_INSPECTION_REQUIRED',
} as const;
export type DamageProofResolutionOptionType =
  (typeof DamageProofResolutionOptionType)[keyof typeof DamageProofResolutionOptionType];
export const DamageProofResolutionOptionTypeSchema = z.enum([
  DamageProofResolutionOptionType.KEEP_ITEM_VOUCHER,
  DamageProofResolutionOptionType.EXCHANGE_1_TO_1_QUARANTINE,
  DamageProofResolutionOptionType.MANUAL_INSPECTION_REQUIRED,
]);

/**
 * Margin-optimal HITL resolution option for `DAMAGE_PROOF` claims.
 * Strictly omits ALL Layer-5 WAC / COGS / cost-price fields.
 */
export const DamageProofResolutionOptionSchema = z.object({
  optionCode: DamageProofResolutionOptionTypeSchema,
  labelVi: z.string().trim().min(1).max(200),
  rationaleVi: z.string().trim().min(1).max(600),
  voucherAmountVnd: z.number().int().nonnegative().nullable().optional().default(null),
  estimatedTwoWayShippingVnd: z
    .number()
    .int()
    .nonnegative()
    .nullable()
    .optional()
    .default(null),
  quarantineDisposition: z.boolean().optional().default(false),
  isMarginOptimal: z.boolean().default(false),
  hitlApprovalRequired: z.literal(true).default(true),
});
export type DamageProofResolutionOption = z.infer<
  typeof DamageProofResolutionOptionSchema
>;

export const DamageProofForensicsReportSchema = z.object({
  whiteBalanceNormalized: z.boolean(),
  matchedSkuCode: z.string().trim().max(64).nullable().default(null),
  cielabChromaDeltaE: z.number().nonnegative().nullable().default(null),
  skuMatchVerdict: DamageProofSkuMatchVerdictSchema,
  localizedElaRatio: z.number().nonnegative(),
  elaAdvisoryFlag: DamageProofElaAdvisoryFlagSchema,
  recommendedResolutionOptions: z
    .array(DamageProofResolutionOptionSchema)
    .max(5)
    .default([]),
  hitlOnlyNoAutoReject: z.literal(true).optional().default(true),
  summaryVi: z.string().trim().max(1000).nullable().optional().default(null),
  processingLatencyMs: z.number().nonnegative().optional(),
  analyzedAt: z.string().optional(),
});
export type DamageProofForensicsReport = z.infer<
  typeof DamageProofForensicsReportSchema
>;

// ----------------------------------------------------------------------------
// 6. Pure Mathematical 8-Band LSH pHash Helpers (CHK-04 — BN-06)
// ----------------------------------------------------------------------------

export const PHASH_HEX64_LENGTH = 16 as const;
export const PHASH_LSH_BAND_COUNT = 8 as const;
export const PHASH_LSH_GUARANTEED_MAX_HAMMING = 7 as const;

const NIBBLE_POPCOUNT: readonly number[] = [
  0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4,
] as const;

function hexCharToNibble(charCode: number): number {
  if (charCode >= 48 && charCode <= 57) {
    return charCode - 48;
  }
  if (charCode >= 97 && charCode <= 102) {
    return charCode - 87;
  }
  return -1;
}

/**
 * Validates and normalizes a 16-character 64-bit perceptual hash hex string to lowercase.
 * Returns `null` for non-strings, malformed hex, or offline sentinel placeholders.
 */
export function normalizePhashHex64(phashHex: string): string | null {
  if (typeof phashHex !== 'string') {
    return null;
  }
  const normalized = phashHex.trim().toLowerCase();
  if (!/^[0-9a-f]{16}$/.test(normalized)) {
    return null;
  }
  return normalized;
}

/**
 * Splits a valid 16-char 64-bit `pHash` hex string into 8 disjoint position-prefixed
 * 8-bit LSH bands (`['b0:xx', 'b1:xx', ..., 'b7:xx']`) suitable for PostgreSQL `TEXT[]` GIN indexing.
 *
 * By the Pigeonhole Principle, ANY two 64-bit hashes with Hamming distance `<= 7`
 * are mathematically guaranteed (`100%` recall) to share **at least 1 exact band**.
 * Returns `[]` on invalid/sentinel values so DB inserts never fail.
 */
export function computePhashLshBands(phashHex: string): string[] {
  const normalized = normalizePhashHex64(phashHex);
  if (!normalized) {
    return [];
  }
  const bands: string[] = [];
  for (let bandIdx = 0; bandIdx < PHASH_LSH_BAND_COUNT; bandIdx += 1) {
    const offset = bandIdx * 2;
    bands.push(`b${bandIdx}:${normalized.slice(offset, offset + 2)}`);
  }
  return bands;
}

/**
 * Computes the exact 64-bit bitwise XOR Hamming distance (`0..64`) between two
 * 16-char hex `pHash` strings without 32-bit signed shift overflow or BigInt allocations.
 * Returns `64` if either input is invalid.
 */
export function computePhashHammingDistance(hexA: string, hexB: string): number {
  const normA = normalizePhashHex64(hexA);
  const normB = normalizePhashHex64(hexB);
  if (!normA || !normB) {
    return 64;
  }
  let distance = 0;
  for (let i = 0; i < PHASH_HEX64_LENGTH; i += 1) {
    const nibA = hexCharToNibble(normA.charCodeAt(i));
    const nibB = hexCharToNibble(normB.charCodeAt(i));
    distance += NIBBLE_POPCOUNT[nibA ^ nibB] ?? 0;
  }
  return distance;
}

// ----------------------------------------------------------------------------
// 7. Live Social & Marketplace HTTPS API Connector & .env Contracts
// ----------------------------------------------------------------------------

export const OmnichannelConnectorMode = {
  LIVE_API: 'LIVE_API',
  UNCONFIGURED: 'UNCONFIGURED',
} as const;
export type OmnichannelConnectorMode =
  (typeof OmnichannelConnectorMode)[keyof typeof OmnichannelConnectorMode];
export const OmnichannelConnectorModeSchema = z.enum([
  OmnichannelConnectorMode.LIVE_API,
  OmnichannelConnectorMode.UNCONFIGURED,
]);

export const OmnichannelConnectorRouteSlug = {
  FACEBOOK_MESSENGER: 'facebook-messenger',
  ZALO_OA: 'zalo-oa',
  SHOPEE_SHOP: 'shopee',
  TIKTOK_SHOP: 'tiktok-shop',
} as const;
export type OmnichannelConnectorRouteSlug =
  (typeof OmnichannelConnectorRouteSlug)[keyof typeof OmnichannelConnectorRouteSlug];
export const OmnichannelConnectorRouteSlugSchema = z.enum([
  OmnichannelConnectorRouteSlug.FACEBOOK_MESSENGER,
  OmnichannelConnectorRouteSlug.ZALO_OA,
  OmnichannelConnectorRouteSlug.SHOPEE_SHOP,
  OmnichannelConnectorRouteSlug.TIKTOK_SHOP,
]);

export const OmnichannelConnectorLastProbeSummarySchema = z.object({
  ok: z.boolean(),
  checkedAt: z.string().min(1),
  accountId: z.string().nullable(),
  accountName: z.string().nullable(),
  latencyMs: z.number().nonnegative(),
  error: z.string().nullable(),
});
export type OmnichannelConnectorLastProbeSummary = z.infer<
  typeof OmnichannelConnectorLastProbeSummarySchema
>;

export const OmnichannelPlatformVaultDisplaySummarySchema = z.object({
  enabled: z.boolean().default(false),
  connected: z.boolean().default(false),
  appId: z.string().nullable().optional(),
  accountId: z.string().nullable().optional(),
  connectedAccountName: z.string().nullable().optional(),
  oauthConnectedAt: z.string().nullable().optional(),
  tokenExpiresAt: z.string().nullable().optional(),
  configuredSecrets: z.record(z.boolean()).default({}),
  maskedHints: z.record(z.string().nullable()).default({}),
});
export type OmnichannelPlatformVaultDisplaySummary = z.infer<
  typeof OmnichannelPlatformVaultDisplaySummarySchema
>;

export const OMNICHANNEL_CONNECTOR_SECRET_FIELDS_BY_PLATFORM = {
  FACEBOOK_MESSENGER: [
    'appSecret',
    'pageAccessToken',
    'accessToken',
    'refreshToken',
    'webhookSecret',
    'verifyToken',
  ],
  ZALO_OA: ['appSecret', 'oaSecret', 'accessToken', 'refreshToken', 'webhookSecret', 'verifyToken'],
  SHOPEE_SHOP: ['partnerKey', 'appSecret', 'accessToken', 'refreshToken', 'webhookSecret', 'verifyToken'],
  TIKTOK_SHOP: ['appSecret', 'accessToken', 'refreshToken', 'webhookSecret', 'verifyToken'],
} as const;

export const OmnichannelPlatformConnectorStatusSchema = z.object({
  platform: ExternalMarketplacePlatformSchema,
  routeSlug: OmnichannelConnectorRouteSlugSchema,
  mode: OmnichannelConnectorModeSchema,
  enabled: z.boolean().optional(),
  inboundReady: z.boolean(),
  outboundReady: z.boolean(),
  webhookCallbackUrl: z.string().min(1),
  verifyTokenConfigured: z.boolean(),
  verifyTokenHint: z.string().nullable(),
  missingEnvKeys: z.array(z.string()),
  configuredFields: z.record(z.boolean()),
  maskedHints: z.record(z.string().nullable()),
  apiBaseUrl: z.string().min(1),
  connectedAccountId: z.string().nullable().optional(),
  connectedAccountName: z.string().nullable().optional(),
  oauthConnectedAt: z.string().nullable().optional(),
  tokenExpiresAt: z.string().nullable().optional(),
  oauthSupported: z.boolean().optional(),
  persistedInVault: z.boolean().optional(),
  lastLiveInboundAt: z.string().nullable(),
  lastLiveOutboundAt: z.string().nullable(),
  lastProbeResult: OmnichannelConnectorLastProbeSummarySchema.nullable(),
});
export type OmnichannelPlatformConnectorStatus = z.infer<
  typeof OmnichannelPlatformConnectorStatusSchema
>;

export const OmnichannelConnectorsStatusResponseSchema = z.object({
  publicWebhookBaseUrl: z.string(),
  platforms: z.array(OmnichannelPlatformConnectorStatusSchema),
  persistedToEnv: z.boolean().optional(),
  persistedInVault: z.boolean().optional(),
});
export type OmnichannelConnectorsStatusResponse = z.infer<
  typeof OmnichannelConnectorsStatusResponseSchema
>;

export const UpdateFacebookMessengerConnectorInputSchema = z.object({
  enabled: z.boolean().optional(),
  appId: z.string().trim().max(256).optional(),
  appSecret: z.string().trim().max(512).optional(),
  pageId: z.string().trim().max(256).optional(),
  pageAccessToken: z.string().trim().max(4096).optional(),
  accessToken: z.string().trim().max(4096).optional(),
  refreshToken: z.string().trim().max(4096).optional(),
  webhookSecret: z.string().trim().max(512).optional(),
  verifyToken: z.string().trim().max(512).optional(),
  graphApiVersion: z.string().trim().max(32).optional(),
  tokenExpiresAt: z.string().trim().max(64).nullable().optional(),
  connectedAccountName: z.string().trim().max(200).nullable().optional(),
  oauthConnectedAt: z.string().trim().max(64).nullable().optional(),
});
export type UpdateFacebookMessengerConnectorInput = z.infer<
  typeof UpdateFacebookMessengerConnectorInputSchema
>;

export const UpdateZaloOaConnectorInputSchema = z.object({
  enabled: z.boolean().optional(),
  oaId: z.string().trim().max(256).optional(),
  appId: z.string().trim().max(256).optional(),
  appSecret: z.string().trim().max(512).optional(),
  oaSecret: z.string().trim().max(512).optional(),
  webhookSecret: z.string().trim().max(512).optional(),
  verifyToken: z.string().trim().max(512).optional(),
  accessToken: z.string().trim().max(4096).optional(),
  refreshToken: z.string().trim().max(4096).optional(),
  tokenExpiresAt: z.string().trim().max(64).nullable().optional(),
  connectedAccountName: z.string().trim().max(200).nullable().optional(),
  oauthConnectedAt: z.string().trim().max(64).nullable().optional(),
});
export type UpdateZaloOaConnectorInput = z.infer<
  typeof UpdateZaloOaConnectorInputSchema
>;

export const UpdateShopeeShopConnectorInputSchema = z.object({
  enabled: z.boolean().optional(),
  partnerId: z.string().trim().max(256).optional(),
  partnerKey: z.string().trim().max(512).optional(),
  appId: z.string().trim().max(256).optional(),
  appSecret: z.string().trim().max(512).optional(),
  shopId: z.string().trim().max(256).optional(),
  webhookSecret: z.string().trim().max(512).optional(),
  verifyToken: z.string().trim().max(512).optional(),
  accessToken: z.string().trim().max(4096).optional(),
  refreshToken: z.string().trim().max(4096).optional(),
  apiBaseUrl: optionalHttpUrlSchema(2048).optional(),
  tokenExpiresAt: z.string().trim().max(64).nullable().optional(),
  connectedAccountName: z.string().trim().max(200).nullable().optional(),
  oauthConnectedAt: z.string().trim().max(64).nullable().optional(),
});
export type UpdateShopeeShopConnectorInput = z.infer<
  typeof UpdateShopeeShopConnectorInputSchema
>;

export const UpdateTiktokShopConnectorInputSchema = z.object({
  enabled: z.boolean().optional(),
  appKey: z.string().trim().max(256).optional(),
  appId: z.string().trim().max(256).optional(),
  appSecret: z.string().trim().max(512).optional(),
  shopId: z.string().trim().max(256).optional(),
  shopCipher: z.string().trim().max(512).optional(),
  webhookSecret: z.string().trim().max(512).optional(),
  verifyToken: z.string().trim().max(512).optional(),
  accessToken: z.string().trim().max(4096).optional(),
  refreshToken: z.string().trim().max(4096).optional(),
  apiBaseUrl: optionalHttpUrlSchema(2048).optional(),
  tokenExpiresAt: z.string().trim().max(64).nullable().optional(),
  connectedAccountName: z.string().trim().max(200).nullable().optional(),
  oauthConnectedAt: z.string().trim().max(64).nullable().optional(),
});
export type UpdateTiktokShopConnectorInput = z.infer<
  typeof UpdateTiktokShopConnectorInputSchema
>;

export const UpdateOmnichannelConnectorsRequestSchema = z.object({
  publicWebhookBaseUrl: optionalHttpUrlSchema(2048).optional(),
  persistToEnv: z.boolean().optional(),
  persistToVault: z.boolean().optional(),
  facebookMessenger: UpdateFacebookMessengerConnectorInputSchema.optional(),
  zaloOa: UpdateZaloOaConnectorInputSchema.optional(),
  shopeeShop: UpdateShopeeShopConnectorInputSchema.optional(),
  tiktokShop: UpdateTiktokShopConnectorInputSchema.optional(),
});
export type UpdateOmnichannelConnectorsRequest = z.infer<
  typeof UpdateOmnichannelConnectorsRequestSchema
>;

export const ProbeOmnichannelConnectorResponseSchema = z.object({
  platform: ExternalMarketplacePlatformSchema,
  ok: z.boolean(),
  statusCode: z.number().int(),
  accountId: z.string().nullable(),
  accountName: z.string().nullable(),
  latencyMs: z.number().nonnegative(),
  checkedAt: z.string().min(1),
  error: z.string().nullable(),
});
export type ProbeOmnichannelConnectorResponse = z.infer<
  typeof ProbeOmnichannelConnectorResponseSchema
>;

export const OmnichannelOAuthStartRequestSchema = z.object({
  platform: ExternalMarketplacePlatformSchema.optional(),
  portalOrigin: requiredHttpUrlSchema(512).optional(),
  redirectUri: requiredHttpUrlSchema(1024).optional(),
});
export type OmnichannelOAuthStartRequest = z.infer<typeof OmnichannelOAuthStartRequestSchema>;
export type OmnichannelOAuthStartRequestDto = OmnichannelOAuthStartRequest;

export const OmnichannelOAuthStartResponseSchema = z.object({
  platform: ExternalMarketplacePlatformSchema,
  routeSlug: OmnichannelConnectorRouteSlugSchema,
  authorizationUrl: z.string().url().max(4096),
  state: z.string().min(16).max(256),
  redirectUri: z.string().url().max(1024),
  expiresAt: z.string().min(1),
});
export type OmnichannelOAuthStartResponse = z.infer<typeof OmnichannelOAuthStartResponseSchema>;
export type OmnichannelOAuthStartResponseDto = OmnichannelOAuthStartResponse;

export const OmnichannelOAuthCallbackQuerySchema = z.object({
  code: z.string().trim().max(2048).optional(),
  state: z.string().trim().min(8).max(256),
  shop_id: z.string().trim().max(256).optional(),
  oa_id: z.string().trim().max(256).optional(),
  error: z.string().trim().max(256).optional(),
  error_description: z.string().trim().max(1024).optional(),
});
export type OmnichannelOAuthCallbackQuery = z.infer<typeof OmnichannelOAuthCallbackQuerySchema>;
export type OmnichannelOAuthCallbackQueryDto = OmnichannelOAuthCallbackQuery;

export const OmnichannelOAuthCallbackResultSchema = z.object({
  ok: z.boolean(),
  platform: ExternalMarketplacePlatformSchema,
  routeSlug: OmnichannelConnectorRouteSlugSchema,
  connectedAccountId: z.string().nullable().default(null),
  connectedAccountName: z.string().nullable().default(null),
  oauthConnectedAt: z.string().nullable().default(null),
  tokenExpiresAt: z.string().nullable().default(null),
  messageVi: z.string().min(1),
  error: z.string().nullable().default(null),
});
export type OmnichannelOAuthCallbackResult = z.infer<typeof OmnichannelOAuthCallbackResultSchema>;
export type OmnichannelOAuthCallbackResultDto = OmnichannelOAuthCallbackResult;

export const SyncMarketplaceOrdersRequestSchema = z.object({
  platforms: z
    .array(ExternalMarketplacePlatformSchema)
    .min(1)
    .max(4)
    .optional(),
  sinceHours: z.coerce.number().int().min(1).max(720).default(72),
  limitPerPlatform: z.coerce.number().int().min(1).max(200).default(50),
});
export type SyncMarketplaceOrdersRequest = z.infer<typeof SyncMarketplaceOrdersRequestSchema>;
export type SyncMarketplaceOrdersInput = SyncMarketplaceOrdersRequest;

export const SyncMarketplaceOrdersPlatformSummarySchema = z.object({
  platform: ExternalMarketplacePlatformSchema,
  attempted: z.boolean(),
  ok: z.boolean(),
  fetchedCount: z.number().int().nonnegative(),
  createdCount: z.number().int().nonnegative(),
  updatedCount: z.number().int().nonnegative(),
  skippedCount: z.number().int().nonnegative().default(0),
  error: z.string().nullable().default(null),
});
export type SyncMarketplaceOrdersPlatformSummary = z.infer<
  typeof SyncMarketplaceOrdersPlatformSummarySchema
>;

export const SyncMarketplaceOrdersResponseSchema = z.object({
  syncedCount: z.number().int().nonnegative(),
  createdCount: z.number().int().nonnegative(),
  updatedCount: z.number().int().nonnegative(),
  skippedCount: z.number().int().nonnegative().default(0),
  byPlatform: z.array(SyncMarketplaceOrdersPlatformSummarySchema),
  orders: z.array(MirroredExternalOrderSummarySchema).default([]),
  syncedAt: z.string().min(1),
});
export type SyncMarketplaceOrdersResponse = z.infer<typeof SyncMarketplaceOrdersResponseSchema>;
export type SyncMarketplaceOrdersResponseDto = SyncMarketplaceOrdersResponse;
