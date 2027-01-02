import { z } from 'zod';
import { OmnichannelPlatform } from './omnichannel-cskh';
import { OrderChannelSchema, PaymentMethodSchema } from './order-rma';

// ============================================================================
// TryVibe v10.0 (Phase 1 — UPG-01 .. UPG-04):
// 7-Channel O2O Interaction Contracts, Catalog Multi-Platform Listings &
// Shortlink Deep-Links, Showroom Geo-Fallback (Haversine), 0-VND In-Store
// Reservation (RESERVE_IN_STORE + Anti-Hoarding), 6-Frontline Order Card
// Dispatcher, and NLP Shadow Learning + RAG `channel_scope` Contracts.
//
// Backward-Compatibility Note:
// - `OmnichannelPlatform` / `ALL_OMNICHANNEL_PLATFORMS` (5 values) in
//   `./omnichannel-cskh.ts` and `PaymentMethod` / `OrderChannel` in
//   `./order-rma.ts` remain 100% unchanged so existing exhaustive downstream
//   maps (`apps/admin-portal/.../order-utils.ts`, `chatbot-utils.ts`,
//   `agency-config-sync.service.ts`) and all existing test suites never break.
// - All v10.0 schemas strictly omit Layer-5 WAC / COGS / cost-price fields.
// ============================================================================

// ----------------------------------------------------------------------------
// 0. Shared Safe URL & Outbox Event Constants
// ----------------------------------------------------------------------------

function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function isValidHttpOrRelativeUrl(raw: string): boolean {
  if (raw.startsWith('/') && !raw.startsWith('//')) {
    return !/[\r\n\0]/.test(raw);
  }
  return isValidHttpUrl(raw);
}

export const SafeHttpUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .refine(isValidHttpUrl, {
    message: 'URL must use http:// or https:// protocol',
  });

export const SafeHttpOrRelativeUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .refine(isValidHttpOrRelativeUrl, {
    message: 'URL must be a safe http(s):// URL or root-relative path',
  });

/**
 * Canonical Open-Redirect allowlist host suffixes shared by `catalog-lookbook`
 * and `bff` (`GET /go/:code`) for shortlink deep-link redirects.
 */
export const SHORTLINK_ALLOWED_REDIRECT_HOST_SUFFIXES = [
  'localhost',
  '127.0.0.1',
  'shopee.vn',
  'lazada.vn',
  'tiktok.com',
  'tryvibe.vn',
  'tryvibe.local',
] as const;

/**
 * Validates that a shortlink redirect target URL uses `http:`/`https:` and
 * targets an explicitly allowlisted TryVibe or marketplace domain (anti-Open-Redirect).
 */
export function isAllowedShortlinkTargetUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string') {
    return false;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }
  if (parsed.username || parsed.password) {
    return false;
  }
  const hostname = parsed.hostname.toLowerCase();
  return SHORTLINK_ALLOWED_REDIRECT_HOST_SUFFIXES.some(
    (allowed) => hostname === allowed || hostname.endsWith(`.${allowed}`),
  );
}

export const IN_STORE_RESERVATION_PAYMENT_METHOD = 'RESERVE_IN_STORE' as const;
export type InStoreReservationPaymentMethod =
  typeof IN_STORE_RESERVATION_PAYMENT_METHOD;

export const V10OrderPaymentMethodSchema = z.union([
  PaymentMethodSchema,
  z.literal(IN_STORE_RESERVATION_PAYMENT_METHOD),
]);
export type V10OrderPaymentMethod = z.infer<typeof V10OrderPaymentMethodSchema>;

export const V10OrderChannelSchema = z.union([
  OrderChannelSchema,
  z.literal('FACEBOOK_COMMENT'),
  z.literal('TIKTOK_BUSINESS_DM'),
]);
export type V10OrderChannel = z.infer<typeof V10OrderChannelSchema>;

export const O2O_RESERVATION_ORDER_PREFIX = 'ORD-RSV' as const;

export const V10_OUTBOX_EVENT_NAMES = {
  ORDER_RESERVED_IN_STORE: 'order.reserved_in_store',
  ORDER_CONFIRMED: 'order.confirmed',
  INVENTORY_STOCK_CHANGED: 'inventory.stock_changed',
} as const;
export type V10OutboxEventName =
  (typeof V10_OUTBOX_EVENT_NAMES)[keyof typeof V10_OUTBOX_EVENT_NAMES];

// ----------------------------------------------------------------------------
// 1. 7-Channel O2O Interaction Channel, Normalizer & Policy Metadata
// ----------------------------------------------------------------------------

export const O2OInteractionChannel = {
  WEB_STOREFRONT: 'WEB_STOREFRONT',
  ZALO_OA: 'ZALO_OA',
  FACEBOOK_MESSENGER: 'FACEBOOK_MESSENGER',
  FACEBOOK_COMMENT: 'FACEBOOK_COMMENT',
  TIKTOK_SHOP: 'TIKTOK_SHOP',
  TIKTOK_BUSINESS_DM: 'TIKTOK_BUSINESS_DM',
  SHOPEE_SHOP: 'SHOPEE_SHOP',
} as const;
export type O2OInteractionChannel =
  (typeof O2OInteractionChannel)[keyof typeof O2OInteractionChannel];

export const O2OInteractionChannelSchema = z.enum([
  O2OInteractionChannel.WEB_STOREFRONT,
  O2OInteractionChannel.ZALO_OA,
  O2OInteractionChannel.FACEBOOK_MESSENGER,
  O2OInteractionChannel.FACEBOOK_COMMENT,
  O2OInteractionChannel.TIKTOK_SHOP,
  O2OInteractionChannel.TIKTOK_BUSINESS_DM,
  O2OInteractionChannel.SHOPEE_SHOP,
]);

export const ALL_O2O_INTERACTION_CHANNELS: readonly O2OInteractionChannel[] = [
  O2OInteractionChannel.WEB_STOREFRONT,
  O2OInteractionChannel.ZALO_OA,
  O2OInteractionChannel.FACEBOOK_MESSENGER,
  O2OInteractionChannel.FACEBOOK_COMMENT,
  O2OInteractionChannel.TIKTOK_SHOP,
  O2OInteractionChannel.TIKTOK_BUSINESS_DM,
  O2OInteractionChannel.SHOPEE_SHOP,
] as const;

export const OrderCardFormatType = {
  ZALO_ZBS_TEMPLATE: 'ZALO_ZBS_TEMPLATE',
  META_UTILITY_ORDER_MANAGEMENT: 'META_UTILITY_ORDER_MANAGEMENT',
  FB_COMMENT_PRIVATE_REPLY: 'FB_COMMENT_PRIVATE_REPLY',
  TIKTOK_SHOP_ORDER_CARD: 'TIKTOK_SHOP_ORDER_CARD',
  TIKTOK_DM_PNG_PLUS_ZBS: 'TIKTOK_DM_PNG_PLUS_ZBS',
  WEB_RICH_CARD: 'WEB_RICH_CARD',
} as const;
export type OrderCardFormatType =
  (typeof OrderCardFormatType)[keyof typeof OrderCardFormatType];

export const OrderCardFormatTypeSchema = z.enum([
  OrderCardFormatType.ZALO_ZBS_TEMPLATE,
  OrderCardFormatType.META_UTILITY_ORDER_MANAGEMENT,
  OrderCardFormatType.FB_COMMENT_PRIVATE_REPLY,
  OrderCardFormatType.TIKTOK_SHOP_ORDER_CARD,
  OrderCardFormatType.TIKTOK_DM_PNG_PLUS_ZBS,
  OrderCardFormatType.WEB_RICH_CARD,
]);

export const ALL_ORDER_CARD_FORMAT_TYPES: readonly OrderCardFormatType[] = [
  OrderCardFormatType.ZALO_ZBS_TEMPLATE,
  OrderCardFormatType.META_UTILITY_ORDER_MANAGEMENT,
  OrderCardFormatType.FB_COMMENT_PRIVATE_REPLY,
  OrderCardFormatType.TIKTOK_SHOP_ORDER_CARD,
  OrderCardFormatType.TIKTOK_DM_PNG_PLUS_ZBS,
  OrderCardFormatType.WEB_RICH_CARD,
] as const;

const O2O_INTERACTION_CHANNEL_ALIAS_MAP: Readonly<
  Record<string, O2OInteractionChannel>
> = {
  WEB_STOREFRONT: O2OInteractionChannel.WEB_STOREFRONT,
  WEB: O2OInteractionChannel.WEB_STOREFRONT,
  WEBSITE: O2OInteractionChannel.WEB_STOREFRONT,
  STOREFRONT: O2OInteractionChannel.WEB_STOREFRONT,
  PWA: O2OInteractionChannel.WEB_STOREFRONT,

  ZALO_OA: O2OInteractionChannel.ZALO_OA,
  ZALO: O2OInteractionChannel.ZALO_OA,
  ZALOOA: O2OInteractionChannel.ZALO_OA,
  ZOA: O2OInteractionChannel.ZALO_OA,
  ZLO: O2OInteractionChannel.ZALO_OA,
  ZBS: O2OInteractionChannel.ZALO_OA,

  FACEBOOK_MESSENGER: O2OInteractionChannel.FACEBOOK_MESSENGER,
  FACEBOOK: O2OInteractionChannel.FACEBOOK_MESSENGER,
  MESSENGER: O2OInteractionChannel.FACEBOOK_MESSENGER,
  FB_MESSENGER: O2OInteractionChannel.FACEBOOK_MESSENGER,
  FB: O2OInteractionChannel.FACEBOOK_MESSENGER,
  FBM: O2OInteractionChannel.FACEBOOK_MESSENGER,
  META: O2OInteractionChannel.FACEBOOK_MESSENGER,

  FACEBOOK_COMMENT: O2OInteractionChannel.FACEBOOK_COMMENT,
  FACEBOOK_COMMENTS: O2OInteractionChannel.FACEBOOK_COMMENT,
  FB_COMMENT: O2OInteractionChannel.FACEBOOK_COMMENT,
  FB_COMMENTS: O2OInteractionChannel.FACEBOOK_COMMENT,
  FBC: O2OInteractionChannel.FACEBOOK_COMMENT,
  META_COMMENT: O2OInteractionChannel.FACEBOOK_COMMENT,
  POST_COMMENT: O2OInteractionChannel.FACEBOOK_COMMENT,
  LIVESTREAM_COMMENT: O2OInteractionChannel.FACEBOOK_COMMENT,

  TIKTOK_SHOP: O2OInteractionChannel.TIKTOK_SHOP,
  TIKTOK: O2OInteractionChannel.TIKTOK_SHOP,
  TIKTOKSHOP: O2OInteractionChannel.TIKTOK_SHOP,
  TTS: O2OInteractionChannel.TIKTOK_SHOP,

  TIKTOK_BUSINESS_DM: O2OInteractionChannel.TIKTOK_BUSINESS_DM,
  TIKTOK_DM: O2OInteractionChannel.TIKTOK_BUSINESS_DM,
  TIKTOK_BUSINESS: O2OInteractionChannel.TIKTOK_BUSINESS_DM,
  TIKTOK_DIRECT_MESSAGE: O2OInteractionChannel.TIKTOK_BUSINESS_DM,
  TT_DM: O2OInteractionChannel.TIKTOK_BUSINESS_DM,
  TTDM: O2OInteractionChannel.TIKTOK_BUSINESS_DM,
  TBDM: O2OInteractionChannel.TIKTOK_BUSINESS_DM,

  SHOPEE_SHOP: O2OInteractionChannel.SHOPEE_SHOP,
  SHOPEE: O2OInteractionChannel.SHOPEE_SHOP,
  SHOPEESHOP: O2OInteractionChannel.SHOPEE_SHOP,
  SHP: O2OInteractionChannel.SHOPEE_SHOP,
};

/**
 * Deterministically normalizes arbitrary channel/platform strings into one of
 * the 7 canonical `O2OInteractionChannel` values, returning `fallback` when unknown.
 */
export function normalizeO2OInteractionChannel(
  input: unknown,
  fallback: O2OInteractionChannel = O2OInteractionChannel.WEB_STOREFRONT,
): O2OInteractionChannel {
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
  return O2O_INTERACTION_CHANNEL_ALIAS_MAP[cleaned] ?? fallback;
}

/**
 * Bridges a 7-channel v10 `O2OInteractionChannel` to the legacy 5-platform
 * `OmnichannelPlatform` for backward-compatible storage or analytics callers.
 */
export function mapO2OChannelToOmnichannelPlatform(
  channel: O2OInteractionChannel,
): OmnichannelPlatform {
  switch (channel) {
    case O2OInteractionChannel.FACEBOOK_COMMENT:
      return OmnichannelPlatform.FACEBOOK_MESSENGER;
    case O2OInteractionChannel.TIKTOK_BUSINESS_DM:
      return OmnichannelPlatform.TIKTOK_SHOP;
    case O2OInteractionChannel.ZALO_OA:
      return OmnichannelPlatform.ZALO_OA;
    case O2OInteractionChannel.FACEBOOK_MESSENGER:
      return OmnichannelPlatform.FACEBOOK_MESSENGER;
    case O2OInteractionChannel.TIKTOK_SHOP:
      return OmnichannelPlatform.TIKTOK_SHOP;
    case O2OInteractionChannel.SHOPEE_SHOP:
      return OmnichannelPlatform.SHOPEE_SHOP;
    case O2OInteractionChannel.WEB_STOREFRONT:
    default:
      return OmnichannelPlatform.WEB_STOREFRONT;
  }
}

export const O2OChannelPolicyMetaSchema = z.object({
  channel: O2OInteractionChannelSchema,
  labelVi: z.string().min(1),
  shortBadgeVi: z.string().min(1),
  defaultReplyWindowHours: z.number().int().positive(),
  forbidExternalUrls: z.boolean(),
  forbidGoogleMapsUrls: z.boolean(),
  forbidPhoneLeakInReply: z.boolean(),
  forbidPublicCommentUrls: z.boolean(),
  supportsPrivateReply: z.boolean(),
  supportsUtilityTemplateOutsideWindow: z.boolean(),
  requiresDualZbsDispatch: z.boolean(),
  defaultOrderCardFormat: OrderCardFormatTypeSchema,
  orderPrefix: z.string().min(2).max(8),
});
export type O2OChannelPolicyMeta = z.infer<typeof O2OChannelPolicyMetaSchema>;

export const O2O_CHANNEL_POLICY_META: Readonly<
  Record<O2OInteractionChannel, O2OChannelPolicyMeta>
> = {
  [O2OInteractionChannel.WEB_STOREFRONT]: {
    channel: O2OInteractionChannel.WEB_STOREFRONT,
    labelVi: 'Website / PWA TryVibe',
    shortBadgeVi: 'Website',
    defaultReplyWindowHours: 72,
    forbidExternalUrls: false,
    forbidGoogleMapsUrls: false,
    forbidPhoneLeakInReply: false,
    forbidPublicCommentUrls: false,
    supportsPrivateReply: false,
    supportsUtilityTemplateOutsideWindow: false,
    requiresDualZbsDispatch: false,
    defaultOrderCardFormat: OrderCardFormatType.WEB_RICH_CARD,
    orderPrefix: 'ORD',
  },
  [O2OInteractionChannel.ZALO_OA]: {
    channel: O2OInteractionChannel.ZALO_OA,
    labelVi: 'Zalo Official Account / ZBS',
    shortBadgeVi: 'Zalo OA',
    defaultReplyWindowHours: 24,
    forbidExternalUrls: false,
    forbidGoogleMapsUrls: false,
    forbidPhoneLeakInReply: false,
    forbidPublicCommentUrls: false,
    supportsPrivateReply: false,
    supportsUtilityTemplateOutsideWindow: true,
    requiresDualZbsDispatch: false,
    defaultOrderCardFormat: OrderCardFormatType.ZALO_ZBS_TEMPLATE,
    orderPrefix: 'ZLO',
  },
  [O2OInteractionChannel.FACEBOOK_MESSENGER]: {
    channel: O2OInteractionChannel.FACEBOOK_MESSENGER,
    labelVi: 'Facebook Messenger',
    shortBadgeVi: 'Messenger',
    defaultReplyWindowHours: 24,
    forbidExternalUrls: false,
    forbidGoogleMapsUrls: false,
    forbidPhoneLeakInReply: false,
    forbidPublicCommentUrls: false,
    supportsPrivateReply: false,
    supportsUtilityTemplateOutsideWindow: true,
    requiresDualZbsDispatch: false,
    defaultOrderCardFormat: OrderCardFormatType.META_UTILITY_ORDER_MANAGEMENT,
    orderPrefix: 'FBM',
  },
  [O2OInteractionChannel.FACEBOOK_COMMENT]: {
    channel: O2OInteractionChannel.FACEBOOK_COMMENT,
    labelVi: 'Bình luận Facebook (Private Reply)',
    shortBadgeVi: 'FB Comment',
    defaultReplyWindowHours: 168,
    forbidExternalUrls: false,
    forbidGoogleMapsUrls: false,
    forbidPhoneLeakInReply: false,
    forbidPublicCommentUrls: true,
    supportsPrivateReply: true,
    supportsUtilityTemplateOutsideWindow: true,
    requiresDualZbsDispatch: false,
    defaultOrderCardFormat: OrderCardFormatType.FB_COMMENT_PRIVATE_REPLY,
    orderPrefix: 'FBC',
  },
  [O2OInteractionChannel.TIKTOK_SHOP]: {
    channel: O2OInteractionChannel.TIKTOK_SHOP,
    labelVi: 'TikTok Shop',
    shortBadgeVi: 'TikTok Shop',
    defaultReplyWindowHours: 24,
    forbidExternalUrls: true,
    forbidGoogleMapsUrls: true,
    forbidPhoneLeakInReply: true,
    forbidPublicCommentUrls: true,
    supportsPrivateReply: false,
    supportsUtilityTemplateOutsideWindow: false,
    requiresDualZbsDispatch: false,
    defaultOrderCardFormat: OrderCardFormatType.TIKTOK_SHOP_ORDER_CARD,
    orderPrefix: 'TTS',
  },
  [O2OInteractionChannel.TIKTOK_BUSINESS_DM]: {
    channel: O2OInteractionChannel.TIKTOK_BUSINESS_DM,
    labelVi: 'TikTok Business DM (48h)',
    shortBadgeVi: 'TikTok DM',
    defaultReplyWindowHours: 48,
    forbidExternalUrls: false,
    forbidGoogleMapsUrls: false,
    forbidPhoneLeakInReply: false,
    forbidPublicCommentUrls: false,
    supportsPrivateReply: false,
    supportsUtilityTemplateOutsideWindow: false,
    requiresDualZbsDispatch: true,
    defaultOrderCardFormat: OrderCardFormatType.TIKTOK_DM_PNG_PLUS_ZBS,
    orderPrefix: 'TTD',
  },
  [O2OInteractionChannel.SHOPEE_SHOP]: {
    channel: O2OInteractionChannel.SHOPEE_SHOP,
    labelVi: 'Shopee Shop',
    shortBadgeVi: 'Shopee',
    defaultReplyWindowHours: 24,
    forbidExternalUrls: true,
    forbidGoogleMapsUrls: true,
    forbidPhoneLeakInReply: true,
    forbidPublicCommentUrls: true,
    supportsPrivateReply: false,
    supportsUtilityTemplateOutsideWindow: false,
    requiresDualZbsDispatch: false,
    defaultOrderCardFormat: OrderCardFormatType.WEB_RICH_CARD,
    orderPrefix: 'SHP',
  },
};

/**
 * Returns a defensive shallow copy of deterministic channel policy metadata
 * for any of the 7 `O2OInteractionChannel` values.
 */
export function getO2OChannelPolicyMeta(
  channel: O2OInteractionChannel | string,
): O2OChannelPolicyMeta {
  const normalized = normalizeO2OInteractionChannel(
    channel,
    O2OInteractionChannel.WEB_STOREFRONT,
  );
  return { ...O2O_CHANNEL_POLICY_META[normalized] };
}

// ----------------------------------------------------------------------------
// 2. UPG-01: Catalog Multi-Channel Listings & Shortlink Deep-Links
//    Strictly omits ALL Layer-5 WAC / COGS / cost-price fields.
// ----------------------------------------------------------------------------

export const ChannelShortlinkTargetChannel = {
  STOREFRONT: 'STOREFRONT',
  SHOPEE: 'SHOPEE',
  LAZADA: 'LAZADA',
  TIKTOK_SHOP: 'TIKTOK_SHOP',
} as const;
export type ChannelShortlinkTargetChannel =
  (typeof ChannelShortlinkTargetChannel)[keyof typeof ChannelShortlinkTargetChannel];

export const ChannelShortlinkTargetChannelSchema = z.enum([
  ChannelShortlinkTargetChannel.STOREFRONT,
  ChannelShortlinkTargetChannel.SHOPEE,
  ChannelShortlinkTargetChannel.LAZADA,
  ChannelShortlinkTargetChannel.TIKTOK_SHOP,
]);

export const CatalogChannelListingSchema = z.object({
  id: z.string().trim().min(1).max(128),
  productId: z.string().trim().min(1).max(128),
  variantId: z.string().trim().min(1).max(128).nullable().optional().default(null),
  skuId: z.string().trim().min(1).max(128).nullable().optional().default(null),
  skuCode: z.string().trim().max(64).nullable().optional(),
  productName: z.string().trim().max(255).nullable().optional(),
  productSlug: z.string().trim().max(255).nullable().optional(),
  colorName: z.string().trim().max(64).nullable().optional(),
  sizeCode: z.string().trim().max(32).nullable().optional(),
  storefrontUrl: SafeHttpOrRelativeUrlSchema.nullable().optional().default(null),
  shopeeUrl: SafeHttpUrlSchema.nullable().optional().default(null),
  shopeeItemId: z.string().trim().min(1).max(128).nullable().optional().default(null),
  shopeeModelId: z.string().trim().min(1).max(128).nullable().optional().default(null),
  lazadaUrl: SafeHttpUrlSchema.nullable().optional().default(null),
  tiktokShopProductId: z.string().trim().min(1).max(128).nullable().optional().default(null),
  tiktokShopSkuId: z.string().trim().min(1).max(128).nullable().optional().default(null),
  isActive: z.boolean().default(true),
  availableQty: z.number().int().nonnegative().nullable().optional(),
  inStock: z.boolean().optional(),
  updatedBy: z.string().trim().max(120).nullable().optional().default(null),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type CatalogChannelListing = z.infer<typeof CatalogChannelListingSchema>;

export const UpsertChannelListingRequestSchema = z.object({
  productId: z.string().trim().min(1).max(128),
  variantId: z.string().trim().min(1).max(128).nullable().optional(),
  skuId: z.string().trim().min(1).max(128).nullable().optional(),
  storefrontUrl: SafeHttpOrRelativeUrlSchema.nullable().optional(),
  shopeeUrl: SafeHttpUrlSchema.nullable().optional(),
  shopeeItemId: z.string().trim().min(1).max(128).nullable().optional(),
  shopeeModelId: z.string().trim().min(1).max(128).nullable().optional(),
  lazadaUrl: SafeHttpUrlSchema.nullable().optional(),
  tiktokShopProductId: z.string().trim().min(1).max(128).nullable().optional(),
  tiktokShopSkuId: z.string().trim().min(1).max(128).nullable().optional(),
  isActive: z.boolean().optional().default(true),
  updatedBy: z.string().trim().max(120).nullable().optional(),
});
export type UpsertChannelListingRequest = z.infer<
  typeof UpsertChannelListingRequestSchema
>;

export const ChannelShortlinkSchema = z.object({
  code: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{4,24}$/, 'Shortlink code must be 4-24 URL-safe characters'),
  productId: z.string().trim().min(1).max(128),
  skuId: z.string().trim().min(1).max(128).nullable().optional().default(null),
  targetChannel: ChannelShortlinkTargetChannelSchema,
  targetUrl: SafeHttpUrlSchema,
  shortUrl: SafeHttpOrRelativeUrlSchema.optional(),
  sourceChannel: O2OInteractionChannelSchema.default(
    O2OInteractionChannel.WEB_STOREFRONT,
  ),
  sourceSessionId: z.string().trim().max(64).nullable().optional().default(null),
  clickCount: z.number().int().nonnegative().default(0),
  lastClickedAt: z.string().nullable().optional().default(null),
  createdAt: z.string().min(1),
});
export type ChannelShortlink = z.infer<typeof ChannelShortlinkSchema>;

export const ChannelShortlinkStatsSchema = z.object({
  totalShortlinks: z.number().int().nonnegative(),
  totalClicks: z.number().int().nonnegative(),
  clicksBySourceChannel: z
    .record(z.string(), z.number().int().nonnegative())
    .default({}),
  clicksByTargetChannel: z
    .record(z.string(), z.number().int().nonnegative())
    .default({}),
  topShortlinks: z.array(ChannelShortlinkSchema).default([]),
  generatedAt: z.string().min(1).optional(),
});
export type ChannelShortlinkStats = z.infer<typeof ChannelShortlinkStatsSchema>;

export const ChannelListingLookupItemSchema = z.object({
  productId: z.string().trim().min(1).max(128),
  variantId: z.string().trim().min(1).max(128).nullable().optional().default(null),
  skuId: z.string().trim().min(1).max(128).nullable().optional().default(null),
  skuCode: z.string().trim().max(64).nullable().optional(),
  productName: z.string().trim().max(255).nullable().optional(),
  colorName: z.string().trim().max(64).nullable().optional(),
  sizeCode: z.string().trim().max(32).nullable().optional(),
  availableQty: z.number().int().nonnegative(),
  inStock: z.boolean(),
  linksHiddenDueToOutOfStock: z.boolean().default(false),
  storefrontUrl: SafeHttpOrRelativeUrlSchema.nullable().optional().default(null),
  shopeeUrl: SafeHttpUrlSchema.nullable().optional().default(null),
  shopeeItemId: z.string().trim().max(128).nullable().optional().default(null),
  shopeeModelId: z.string().trim().max(128).nullable().optional().default(null),
  lazadaUrl: SafeHttpUrlSchema.nullable().optional().default(null),
  tiktokShopProductId: z.string().trim().max(128).nullable().optional().default(null),
  tiktokShopSkuId: z.string().trim().max(128).nullable().optional().default(null),
  shortlinks: z.array(ChannelShortlinkSchema).default([]),
});
export type ChannelListingLookupItem = z.infer<
  typeof ChannelListingLookupItemSchema
>;

export const ChannelListingLookupResponseSchema = z.object({
  sourceChannel: O2OInteractionChannelSchema.default(
    O2OInteractionChannel.WEB_STOREFRONT,
  ),
  items: z.array(ChannelListingLookupItemSchema),
  totalRequestedSkus: z.number().int().nonnegative(),
  inStockCount: z.number().int().nonnegative(),
  hiddenOutOfStockCount: z.number().int().nonnegative().default(0),
  externalUrlsStripped: z.boolean().default(false),
  checkedAt: z.string().min(1),
});
export type ChannelListingLookupResponse = z.infer<
  typeof ChannelListingLookupResponseSchema
>;

// ----------------------------------------------------------------------------
// 3. UPG-01: Showroom Geo Metadata & Haversine Availability / Geo-Fallback
//    Strictly omits ALL Layer-5 WAC / COGS / cost-price fields.
// ----------------------------------------------------------------------------

const EARTH_RADIUS_KM = 6371.0088;

/**
 * Pure mathematical Haversine great-circle distance (in kilometers, rounded to
 * 2 decimal places) between two WGS84 `(lat, lng)` coordinates.
 */
export function computeHaversineDistanceKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const sinHalfLat = Math.sin(dLat / 2);
  const sinHalfLng = Math.sin(dLng / 2);
  const a =
    sinHalfLat * sinHalfLat +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * sinHalfLng * sinHalfLng;
  const clampedA = Math.min(1, Math.max(0, a));
  const c = 2 * Math.atan2(Math.sqrt(clampedA), Math.sqrt(1 - clampedA));
  return Math.round(EARTH_RADIUS_KM * c * 100) / 100;
}

export const DEFAULT_SHOWROOM_OPENING_HOURS_VI = '09:00 – 21:30 hằng ngày' as const;
export const DEFAULT_SHOWROOM_STOCK_DISCLAIMER_VI =
  'Tồn kho hiển thị theo thời gian thực và có thể thay đổi tại thời điểm quý khách ghé Showroom. Quý khách có thể đặt giữ mẫu 0₫ trước để chi nhánh giữ riêng sản phẩm ạ.' as const;

export const ShowroomGeoSchema = z.object({
  warehouseId: z.string().trim().min(1).max(128),
  warehouseCode: z.string().trim().min(1).max(64),
  warehouseName: z.string().trim().min(1).max(160),
  isPublicShowroom: z.boolean(),
  isActive: z.boolean().default(true),
  provinceCity: z.string().trim().min(1).max(120),
  districtName: z.string().trim().max(120).default(''),
  streetAddress: z.string().trim().max(300).nullable().optional().default(null),
  googleMapsUrl: SafeHttpUrlSchema.nullable().optional().default(null),
  latitude: z.number().min(-90).max(90).nullable().optional().default(null),
  longitude: z.number().min(-180).max(180).nullable().optional().default(null),
  openingHoursVi: z
    .string()
    .trim()
    .max(160)
    .nullable()
    .optional()
    .default(DEFAULT_SHOWROOM_OPENING_HOURS_VI),
  hotline: z.string().trim().max(32).nullable().optional().default(null),
  updatedAt: z.string().optional(),
});
export type ShowroomGeo = z.infer<typeof ShowroomGeoSchema>;

export const UpsertShowroomGeoRequestSchema = z
  .object({
    isPublicShowroom: z.boolean().optional(),
    provinceCity: z.string().trim().min(1).max(120),
    districtName: z.string().trim().min(1).max(120),
    streetAddress: z.string().trim().max(300).nullable().optional(),
    googleMapsUrl: SafeHttpUrlSchema.nullable().optional(),
    latitude: z.coerce.number().min(-90).max(90).nullable().optional(),
    longitude: z.coerce.number().min(-180).max(180).nullable().optional(),
    openingHoursVi: z.string().trim().max(160).nullable().optional(),
    hotline: z.string().trim().max(32).nullable().optional(),
  })
  .refine(
    (v) =>
      (v.latitude == null && v.longitude == null) ||
      (v.latitude != null && v.longitude != null),
    {
      message: 'latitude and longitude must be provided together or both omitted',
    },
  );
export type UpsertShowroomGeoRequest = z.infer<
  typeof UpsertShowroomGeoRequestSchema
>;

export const ShowroomAvailabilityQuerySchema = z
  .object({
    productId: z.string().trim().min(1).max(128).optional(),
    variantId: z.string().trim().min(1).max(128).optional(),
    skuId: z.string().trim().min(1).max(128).optional(),
    skuCode: z.string().trim().min(1).max(64).optional(),
    colorName: z.string().trim().max(64).optional(),
    sizeCode: z.string().trim().max(32).optional(),
    districtQuery: z.string().trim().max(120).optional(),
    provinceQuery: z.string().trim().max(120).optional(),
    latitude: z.coerce.number().min(-90).max(90).optional(),
    longitude: z.coerce.number().min(-180).max(180).optional(),
    channel: O2OInteractionChannelSchema.optional().default(
      O2OInteractionChannel.WEB_STOREFRONT,
    ),
    maxFallbacks: z.coerce.number().int().min(1).max(5).optional().default(3),
  })
  .refine(
    (v) => Boolean(v.productId || v.variantId || v.skuId || v.skuCode),
    {
      message: 'At least one of productId, variantId, skuId, or skuCode is required',
    },
  )
  .refine(
    (v) =>
      (v.latitude === undefined && v.longitude === undefined) ||
      (v.latitude !== undefined && v.longitude !== undefined),
    {
      message: 'latitude and longitude must be supplied as a pair',
    },
  );
export type ShowroomAvailabilityQuery = z.infer<
  typeof ShowroomAvailabilityQuerySchema
>;

export const ShowroomAvailableSkuOptionSchema = z.object({
  skuId: z.string().trim().min(1).max(128),
  skuCode: z.string().trim().min(1).max(64).optional(),
  variantId: z.string().trim().min(1).max(128).nullable().optional(),
  colorName: z.string().trim().max(64).nullable().optional(),
  sizeCode: z.string().trim().max(32).nullable().optional(),
  availableQty: z.number().int().nonnegative(),
  eligibleForZeroVndHold: z.boolean().optional(),
});
export type ShowroomAvailableSkuOption = z.infer<
  typeof ShowroomAvailableSkuOptionSchema
>;

export const ShowroomStockBranchSchema = z.object({
  warehouseId: z.string().trim().min(1).max(128),
  warehouseCode: z.string().trim().min(1).max(64),
  warehouseName: z.string().trim().min(1).max(160),
  provinceCity: z.string().trim().min(1).max(120),
  districtName: z.string().trim().max(120).default(''),
  streetAddress: z.string().trim().max(300).nullable().optional().default(null),
  googleMapsUrl: SafeHttpUrlSchema.nullable().optional().default(null),
  latitude: z.number().min(-90).max(90).nullable().optional().default(null),
  longitude: z.number().min(-180).max(180).nullable().optional().default(null),
  openingHoursVi: z
    .string()
    .trim()
    .max(160)
    .nullable()
    .optional()
    .default(DEFAULT_SHOWROOM_OPENING_HOURS_VI),
  distanceKm: z.number().nonnegative().nullable().optional().default(null),
  availableQty: z.number().int().nonnegative(),
  isRequestedArea: z.boolean().default(false),
  eligibleForZeroVndHold: z.boolean().default(false),
  availableSkus: z.array(ShowroomAvailableSkuOptionSchema).default([]),
});
export type ShowroomStockBranch = z.infer<typeof ShowroomStockBranchSchema>;

export const ShowroomAvailabilityResultSchema = z.object({
  productId: z.string().trim().min(1).max(128).nullable().optional().default(null),
  variantId: z.string().trim().min(1).max(128).nullable().optional().default(null),
  skuId: z.string().trim().min(1).max(128).nullable().optional().default(null),
  productName: z.string().trim().max(255).nullable().optional().default(null),
  requestedProvince: z.string().trim().max(120).nullable().optional().default(null),
  requestedDistrict: z.string().trim().max(120).nullable().optional().default(null),
  requestedAreaHasStock: z.boolean(),
  requestedAreaMatch: ShowroomStockBranchSchema.nullable().default(null),
  requestedAreaBranches: z.array(ShowroomStockBranchSchema).default([]),
  nearestFallbacks: z.array(ShowroomStockBranchSchema).max(5).default([]),
  totalAvailableAcrossShowrooms: z.number().int().nonnegative(),
  channel: O2OInteractionChannelSchema.default(
    O2OInteractionChannel.WEB_STOREFRONT,
  ),
  googleMapsLinksStripped: z.boolean().default(false),
  disclaimerVi: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .default(DEFAULT_SHOWROOM_STOCK_DISCLAIMER_VI),
  checkedAt: z.string().min(1),
});
export type ShowroomAvailabilityResult = z.infer<
  typeof ShowroomAvailabilityResultSchema
>;

// ----------------------------------------------------------------------------
// 4. UPG-02: In-Store Reservation (`RESERVE_IN_STORE`, 0 VNĐ) + Anti-Hoarding
//    Strictly omits ALL client price fields and Layer-5 WAC / COGS fields.
// ----------------------------------------------------------------------------

export const InStoreReservationStatus = {
  HOLDING: 'HOLDING',
  CHECKED_IN: 'CHECKED_IN',
  EXPIRED_RELEASED: 'EXPIRED_RELEASED',
  CANCELLED_BY_CUSTOMER: 'CANCELLED_BY_CUSTOMER',
} as const;
export type InStoreReservationStatus =
  (typeof InStoreReservationStatus)[keyof typeof InStoreReservationStatus];

export const InStoreReservationStatusSchema = z.enum([
  InStoreReservationStatus.HOLDING,
  InStoreReservationStatus.CHECKED_IN,
  InStoreReservationStatus.EXPIRED_RELEASED,
  InStoreReservationStatus.CANCELLED_BY_CUSTOMER,
]);

export const ALL_IN_STORE_RESERVATION_STATUSES: readonly InStoreReservationStatus[] = [
  InStoreReservationStatus.HOLDING,
  InStoreReservationStatus.CHECKED_IN,
  InStoreReservationStatus.EXPIRED_RELEASED,
  InStoreReservationStatus.CANCELLED_BY_CUSTOMER,
] as const;

export const InStoreReservationAntiHoardViolationCode = {
  MAX_ACTIVE_HOLDS_EXCEEDED: 'MAX_ACTIVE_HOLDS_EXCEEDED',
  MAX_SKUS_PER_HOLD_EXCEEDED: 'MAX_SKUS_PER_HOLD_EXCEEDED',
  FLASH_SALE_BLOCKED: 'FLASH_SALE_BLOCKED',
  BRANCH_LOW_STOCK_BELOW_THRESHOLD: 'BRANCH_LOW_STOCK_BELOW_THRESHOLD',
  NO_SHOW_TEMP_BLOCKED: 'NO_SHOW_TEMP_BLOCKED',
  INVALID_SHOWROOM_WAREHOUSE: 'INVALID_SHOWROOM_WAREHOUSE',
} as const;
export type InStoreReservationAntiHoardViolationCode =
  (typeof InStoreReservationAntiHoardViolationCode)[keyof typeof InStoreReservationAntiHoardViolationCode];

export const InStoreReservationAntiHoardViolationCodeSchema = z.enum([
  InStoreReservationAntiHoardViolationCode.MAX_ACTIVE_HOLDS_EXCEEDED,
  InStoreReservationAntiHoardViolationCode.MAX_SKUS_PER_HOLD_EXCEEDED,
  InStoreReservationAntiHoardViolationCode.FLASH_SALE_BLOCKED,
  InStoreReservationAntiHoardViolationCode.BRANCH_LOW_STOCK_BELOW_THRESHOLD,
  InStoreReservationAntiHoardViolationCode.NO_SHOW_TEMP_BLOCKED,
  InStoreReservationAntiHoardViolationCode.INVALID_SHOWROOM_WAREHOUSE,
]);

export const InStoreReservationPolicySchema = z
  .object({
    maxActiveHoldsPerPhone: z.number().int().positive().max(10),
    maxSkusPerHold: z.number().int().positive().max(10),
    defaultHoldHours: z.number().int().positive().max(48),
    maxHoldHours: z.number().int().positive().max(72),
    minBranchAvailableQty: z.number().int().min(1).max(20),
    blockFlashSale: z.boolean(),
    noShowStrikeThreshold: z.number().int().positive().max(10),
    noShowStrikeWindowDays: z.number().int().positive().max(365),
    noShowBlockDays: z.number().int().positive().max(90),
  })
  .refine((p) => p.defaultHoldHours <= p.maxHoldHours, {
    message: 'defaultHoldHours must be less than or equal to maxHoldHours',
  });
export type InStoreReservationPolicy = z.infer<
  typeof InStoreReservationPolicySchema
>;

export const DEFAULT_IN_STORE_RESERVATION_POLICY: Readonly<InStoreReservationPolicy> =
  {
    maxActiveHoldsPerPhone: 2,
    maxSkusPerHold: 3,
    defaultHoldHours: 24,
    maxHoldHours: 48,
    minBranchAvailableQty: 2,
    blockFlashSale: true,
    noShowStrikeThreshold: 2,
    noShowStrikeWindowDays: 30,
    noShowBlockDays: 7,
  } as const;

export const CreateInStoreReservationItemInputSchema = z.object({
  skuId: z.string().trim().min(1).max(128),
  qty: z.coerce.number().int().positive().max(3).default(1),
});
export type CreateInStoreReservationItemInput = z.infer<
  typeof CreateInStoreReservationItemInputSchema
>;

function isPlausiblePhoneNumber(raw: string): boolean {
  const cleaned = raw.replace(/[\s.-]+/g, '');
  return /^\+?\d{8,15}$/.test(cleaned);
}

/**
 * Request payload for creating a 0-VND in-store reservation (`RESERVE_IN_STORE`).
 * Intentionally accepts ZERO price fields from client; authoritative prices are
 * resolved server-side by `order-rma` from `catalog-lookbook`.
 */
export const CreateInStoreReservationRequestSchema = z.object({
  pickupWarehouseId: z.string().trim().min(1).max(128),
  pickupWarehouseCode: z.string().trim().min(1).max(64).optional(),
  reservationChannel: O2OInteractionChannelSchema.default(
    O2OInteractionChannel.WEB_STOREFRONT,
  ),
  customerName: z.string().trim().min(1).max(120),
  customerPhone: z
    .string()
    .trim()
    .min(8)
    .max(20)
    .refine(isPlausiblePhoneNumber, {
      message: 'Invalid customer phone number format',
    }),
  customerEmail: z.string().trim().email().max(255).nullable().optional(),
  userId: z.string().trim().min(1).max(128).nullable().optional(),
  sourceSessionId: z.string().trim().min(1).max(128).nullable().optional(),
  externalThreadId: z.string().trim().min(1).max(160).nullable().optional(),
  externalSenderId: z.string().trim().min(1).max(160).nullable().optional(),
  holdHours: z.coerce
    .number()
    .int()
    .min(1)
    .max(DEFAULT_IN_STORE_RESERVATION_POLICY.maxHoldHours)
    .optional()
    .default(DEFAULT_IN_STORE_RESERVATION_POLICY.defaultHoldHours),
  customerNote: z.string().trim().max(300).nullable().optional(),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
  items: z
    .array(CreateInStoreReservationItemInputSchema)
    .min(1)
    .max(DEFAULT_IN_STORE_RESERVATION_POLICY.maxSkusPerHold),
});
export type CreateInStoreReservationRequest = z.infer<
  typeof CreateInStoreReservationRequestSchema
>;

export const InStoreReservationItemSummarySchema = z.object({
  skuId: z.string().trim().min(1).max(128),
  skuCode: z.string().trim().min(1).max(64),
  productId: z.string().trim().min(1).max(128),
  productName: z.string().trim().min(1).max(255),
  colorName: z.string().trim().min(1).max(64),
  sizeCode: z.string().trim().min(1).max(32),
  imageUrl: z.string().trim().max(2048).nullable().optional().default(null),
  qty: z.number().int().positive(),
  unitPriceVnd: z.number().int().nonnegative(),
});
export type InStoreReservationItemSummary = z.infer<
  typeof InStoreReservationItemSummarySchema
>;

export const InStoreReservationResponseSchema = z.object({
  orderId: z.string().trim().min(1).max(128),
  orderCode: z.string().trim().min(3).max(64),
  reservationId: z.string().trim().min(1).max(128),
  paymentMethod: z
    .literal(IN_STORE_RESERVATION_PAYMENT_METHOD)
    .default(IN_STORE_RESERVATION_PAYMENT_METHOD),
  depositRequiredVnd: z.literal(0).default(0),
  estimatedTotalVnd: z.number().int().nonnegative(),
  reservationStatus: InStoreReservationStatusSchema,
  reservationChannel: O2OInteractionChannelSchema,
  pickupWarehouseId: z.string().trim().min(1).max(128),
  pickupWarehouseCode: z.string().trim().min(1).max(64),
  pickupWarehouseName: z.string().trim().min(1).max(160),
  pickupAddressVi: z.string().trim().max(300).nullable().optional().default(null),
  googleMapsUrl: SafeHttpUrlSchema.nullable().optional().default(null),
  maskedCustomerPhone: z.string().trim().min(1).max(32),
  customerName: z.string().trim().min(1).max(120),
  items: z.array(InStoreReservationItemSummarySchema).min(1),
  holdHours: z.number().int().positive(),
  reservationExpiresAt: z.string().min(1),
  lookupUrl: SafeHttpOrRelativeUrlSchema.nullable().optional().default(null),
  qrPayload: z.string().trim().max(1024).nullable().optional().default(null),
  checkedInAt: z.string().nullable().optional().default(null),
  releasedAt: z.string().nullable().optional().default(null),
  createdAt: z.string().min(1),
});
export type InStoreReservationResponse = z.infer<
  typeof InStoreReservationResponseSchema
>;

// ----------------------------------------------------------------------------
// 5. UPG-03: 6-Frontline Omnichannel Order Confirmation Card Dispatcher
// ----------------------------------------------------------------------------

export const OrderCardLineItemSchema = z.object({
  skuId: z.string().trim().min(1).max(128).optional(),
  skuCode: z.string().trim().min(1).max(64),
  productName: z.string().trim().min(1).max(255),
  colorName: z.string().trim().min(1).max(64),
  sizeCode: z.string().trim().min(1).max(32),
  qty: z.number().int().positive(),
  unitPriceVnd: z.number().int().nonnegative(),
  imageUrl: z.string().trim().max(2048).nullable().optional().default(null),
  tiktokShopProductId: z.string().trim().max(128).nullable().optional().default(null),
});
export type OrderCardLineItem = z.infer<typeof OrderCardLineItemSchema>;

export const OmnichannelOrderCardPayloadSchema = z.object({
  orderId: z.string().trim().min(1).max(128),
  orderCode: z.string().trim().min(3).max(64),
  orderType: z
    .enum(['RESERVE_IN_STORE', 'STANDARD_ORDER'])
    .default('RESERVE_IN_STORE'),
  channel: O2OInteractionChannelSchema,
  formatType: OrderCardFormatTypeSchema,
  sessionId: z.string().trim().max(128).nullable().optional().default(null),
  externalThreadId: z.string().trim().max(160).nullable().optional().default(null),
  externalRecipientId: z
    .string()
    .trim()
    .max(160)
    .nullable()
    .optional()
    .default(null),
  externalOrderSn: z.string().trim().max(96).nullable().optional().default(null),
  customerName: z.string().trim().min(1).max(120),
  maskedCustomerPhone: z.string().trim().max(32).nullable().optional().default(null),
  zaloZbsPhoneHash: z
    .string()
    .trim()
    .min(16)
    .max(128)
    .nullable()
    .optional()
    .default(null),
  zbsFallbackRequested: z.boolean().default(false),
  statusLabelVi: z.string().trim().min(1).max(120),
  paymentMethodLabelVi: z.string().trim().min(1).max(120),
  depositRequiredVnd: z.number().int().nonnegative().default(0),
  totalAmountVnd: z.number().int().nonnegative(),
  pickupWarehouseCode: z.string().trim().max(64).nullable().optional().default(null),
  pickupWarehouseName: z.string().trim().max(160).nullable().optional().default(null),
  pickupAddressVi: z.string().trim().max(300).nullable().optional().default(null),
  googleMapsUrl: SafeHttpUrlSchema.nullable().optional().default(null),
  reservationExpiresAt: z.string().nullable().optional().default(null),
  receiptNumber: z.string().trim().max(64).nullable().optional().default(null),
  lookupUrl: SafeHttpOrRelativeUrlSchema.nullable().optional().default(null),
  qrPayload: z.string().trim().max(1024).nullable().optional().default(null),
  cardPngUrl: SafeHttpOrRelativeUrlSchema.nullable().optional().default(null),
  cardPngBase64DataUri: z
    .string()
    .max(4_000_000)
    .nullable()
    .optional()
    .default(null),
  items: z.array(OrderCardLineItemSchema).min(1).max(50),
  publicCommentReplyText: z
    .string()
    .trim()
    .max(500)
    .nullable()
    .optional()
    .default(null),
  channelNativePayload: z.record(z.unknown()).default({}),
  isSandboxDryRun: z.boolean().default(false),
  createdAt: z.string().min(1),
});
export type OmnichannelOrderCardPayload = z.infer<
  typeof OmnichannelOrderCardPayloadSchema
>;

export const OrderCardDispatchStatus = {
  DISPATCHED: 'DISPATCHED',
  SANDBOX_DRYRUN: 'SANDBOX_DRYRUN',
  PARTIAL_DISPATCHED: 'PARTIAL_DISPATCHED',
  BLOCKED_POLICY: 'BLOCKED_POLICY',
  FAILED: 'FAILED',
} as const;
export type OrderCardDispatchStatus =
  (typeof OrderCardDispatchStatus)[keyof typeof OrderCardDispatchStatus];

export const OrderCardDispatchStatusSchema = z.enum([
  OrderCardDispatchStatus.DISPATCHED,
  OrderCardDispatchStatus.SANDBOX_DRYRUN,
  OrderCardDispatchStatus.PARTIAL_DISPATCHED,
  OrderCardDispatchStatus.BLOCKED_POLICY,
  OrderCardDispatchStatus.FAILED,
]);

export const OrderCardDispatchResultSchema = z.object({
  dispatchId: z.string().trim().min(1).max(128),
  orderId: z.string().trim().min(1).max(128),
  orderCode: z.string().trim().min(3).max(64),
  channel: O2OInteractionChannelSchema,
  formatType: OrderCardFormatTypeSchema,
  status: OrderCardDispatchStatusSchema,
  isSandboxDryRun: z.boolean().default(false),
  providerMessageId: z.string().trim().max(160).nullable().optional().default(null),
  secondaryZbsDispatched: z.boolean().default(false),
  secondaryZbsMessageId: z
    .string()
    .trim()
    .max(160)
    .nullable()
    .optional()
    .default(null),
  cardPngUrl: SafeHttpOrRelativeUrlSchema.nullable().optional().default(null),
  externalUrlsStripped: z.boolean().default(false),
  payloadPreview: OmnichannelOrderCardPayloadSchema.nullable()
    .optional()
    .default(null),
  errorMessage: z.string().trim().max(500).nullable().optional().default(null),
  dispatchedAt: z.string().min(1),
});
export type OrderCardDispatchResult = z.infer<
  typeof OrderCardDispatchResultSchema
>;

// ----------------------------------------------------------------------------
// 6. UPG-04: Shadow Learning NLP Self-Learning & RAG `channel_scope`
// ----------------------------------------------------------------------------

export const RagChannelScope = {
  ALL_CHANNELS: 'ALL_CHANNELS',
  WEB_STOREFRONT: O2OInteractionChannel.WEB_STOREFRONT,
  ZALO_OA: O2OInteractionChannel.ZALO_OA,
  FACEBOOK_MESSENGER: O2OInteractionChannel.FACEBOOK_MESSENGER,
  FACEBOOK_COMMENT: O2OInteractionChannel.FACEBOOK_COMMENT,
  TIKTOK_SHOP: O2OInteractionChannel.TIKTOK_SHOP,
  TIKTOK_BUSINESS_DM: O2OInteractionChannel.TIKTOK_BUSINESS_DM,
  SHOPEE_SHOP: O2OInteractionChannel.SHOPEE_SHOP,
} as const;
export type RagChannelScope =
  (typeof RagChannelScope)[keyof typeof RagChannelScope];

export const RagChannelScopeSchema = z.enum([
  RagChannelScope.ALL_CHANNELS,
  RagChannelScope.WEB_STOREFRONT,
  RagChannelScope.ZALO_OA,
  RagChannelScope.FACEBOOK_MESSENGER,
  RagChannelScope.FACEBOOK_COMMENT,
  RagChannelScope.TIKTOK_SHOP,
  RagChannelScope.TIKTOK_BUSINESS_DM,
  RagChannelScope.SHOPEE_SHOP,
]);

export const ALL_RAG_CHANNEL_SCOPES: readonly RagChannelScope[] = [
  RagChannelScope.ALL_CHANNELS,
  ...ALL_O2O_INTERACTION_CHANNELS,
] as const;

/**
 * Normalizes arbitrary RAG scope strings into `ALL_CHANNELS` or one of the 7
 * canonical `O2OInteractionChannel` values.
 */
export function normalizeRagChannelScope(
  input: unknown,
  fallback: RagChannelScope = RagChannelScope.ALL_CHANNELS,
): RagChannelScope {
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
  if (cleaned === 'ALL' || cleaned === 'ALL_CHANNELS' || cleaned === 'GLOBAL') {
    return RagChannelScope.ALL_CHANNELS;
  }
  const mappedChannel = O2O_INTERACTION_CHANNEL_ALIAS_MAP[cleaned];
  return mappedChannel ?? fallback;
}

export const RagApprovalStatus = {
  ACTIVE: 'ACTIVE',
  DRAFT_PENDING_REVIEW: 'DRAFT_PENDING_REVIEW',
  REJECTED: 'REJECTED',
} as const;
export type RagApprovalStatus =
  (typeof RagApprovalStatus)[keyof typeof RagApprovalStatus];

export const RagApprovalStatusSchema = z.enum([
  RagApprovalStatus.ACTIVE,
  RagApprovalStatus.DRAFT_PENDING_REVIEW,
  RagApprovalStatus.REJECTED,
]);

export const ALL_RAG_APPROVAL_STATUSES: readonly RagApprovalStatus[] = [
  RagApprovalStatus.ACTIVE,
  RagApprovalStatus.DRAFT_PENDING_REVIEW,
  RagApprovalStatus.REJECTED,
] as const;

export const NluSynonymStatus = {
  CANDIDATE: 'CANDIDATE',
  ACTIVE: 'ACTIVE',
  ROLLED_BACK: 'ROLLED_BACK',
} as const;
export type NluSynonymStatus =
  (typeof NluSynonymStatus)[keyof typeof NluSynonymStatus];

export const NluSynonymStatusSchema = z.enum([
  NluSynonymStatus.CANDIDATE,
  NluSynonymStatus.ACTIVE,
  NluSynonymStatus.ROLLED_BACK,
]);

export const ALL_NLU_SYNONYM_STATUSES: readonly NluSynonymStatus[] = [
  NluSynonymStatus.CANDIDATE,
  NluSynonymStatus.ACTIVE,
  NluSynonymStatus.ROLLED_BACK,
] as const;

export const ShadowLearningQuorumPolicySchema = z.object({
  minDistinctCustomers: z.number().int().min(2).max(50),
  minDistinctStaff: z.number().int().min(2).max(20),
  ttlDays: z.number().int().min(7).max(365),
  dedupCosineThreshold: z.number().min(0.5).max(0.999),
});
export type ShadowLearningQuorumPolicy = z.infer<
  typeof ShadowLearningQuorumPolicySchema
>;

export const DEFAULT_SHADOW_LEARNING_QUORUM_POLICY: Readonly<ShadowLearningQuorumPolicy> =
  {
    minDistinctCustomers: 3,
    minDistinctStaff: 2,
    ttlDays: 90,
    dedupCosineThreshold: 0.9,
  } as const;

/**
 * Pure multi-source Quorum evaluator preventing dictionary poisoning in Flow A
 * (`nlu_synonym_mappings`): requires at least `minDistinctCustomers` independent
 * customer hashes AND `minDistinctStaff` independent CSKH staff IDs.
 */
export function isShadowLearningQuorumSatisfied(
  distinctCustomerCount: number,
  distinctStaffCount: number,
  policy: ShadowLearningQuorumPolicy = DEFAULT_SHADOW_LEARNING_QUORUM_POLICY,
): boolean {
  return (
    Number.isFinite(distinctCustomerCount) &&
    Number.isFinite(distinctStaffCount) &&
    distinctCustomerCount >= policy.minDistinctCustomers &&
    distinctStaffCount >= policy.minDistinctStaff
  );
}

export const NluSynonymMappingSchema = z.object({
  id: z.string().trim().min(1).max(128),
  slangPhrase: z.string().trim().min(2).max(160),
  normalizedSlangPhrase: z.string().trim().min(2).max(160).optional(),
  canonicalQuery: z.string().trim().min(2).max(240),
  targetSkuIds: z.array(z.string().trim().min(1).max(128)).max(20).default([]),
  distinctCustomerHashes: z
    .array(z.string().trim().min(16).max(128))
    .default([]),
  distinctStaffIds: z.array(z.string().trim().min(1).max(128)).default([]),
  distinctCustomerCount: z.number().int().nonnegative().optional(),
  distinctStaffCount: z.number().int().nonnegative().optional(),
  channelSources: z.array(O2OInteractionChannelSchema).default([]),
  status: NluSynonymStatusSchema.default(NluSynonymStatus.CANDIDATE),
  quorumMet: z.boolean().optional(),
  boostWeight: z.number().min(0).max(1).default(0.25),
  expiresAt: z.string().nullable().optional().default(null),
  activatedAt: z.string().nullable().optional().default(null),
  rolledBackAt: z.string().nullable().optional().default(null),
  rolledBackBy: z.string().trim().max(128).nullable().optional().default(null),
  rollbackReason: z.string().trim().max(300).nullable().optional().default(null),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type NluSynonymMapping = z.infer<typeof NluSynonymMappingSchema>;

export const RollbackNluSynonymRequestSchema = z.object({
  reason: z.string().trim().min(2).max(300).optional(),
});
export type RollbackNluSynonymRequest = z.infer<
  typeof RollbackNluSynonymRequestSchema
>;

export const ShadowLearningDraftRagSchema = z.object({
  id: z.string().trim().min(1).max(128),
  title: z.string().trim().min(3).max(240),
  questionSummaryVi: z.string().trim().min(3).max(1000),
  answerContentRedactedVi: z.string().trim().min(5).max(6000),
  channelScope: RagChannelScopeSchema.default(RagChannelScope.ALL_CHANNELS),
  approvalStatus: RagApprovalStatusSchema.default(
    RagApprovalStatus.DRAFT_PENDING_REVIEW,
  ),
  sourceChannel: O2OInteractionChannelSchema.default(
    O2OInteractionChannel.WEB_STOREFRONT,
  ),
  sourceSessionId: z.string().trim().max(64).nullable().optional().default(null),
  sourceBlindSpotIds: z
    .array(z.string().trim().min(1).max(128))
    .default([]),
  piiMaskingVerified: z.literal(true).default(true),
  duplicateCandidateDocId: z
    .string()
    .trim()
    .max(128)
    .nullable()
    .optional()
    .default(null),
  duplicateCosineSimilarity: z
    .number()
    .min(0)
    .max(1)
    .nullable()
    .optional()
    .default(null),
  suggestedMergeAction: z
    .enum(['CREATE_NEW', 'MERGE_EXISTING'])
    .default('CREATE_NEW'),
  reviewedByUserId: z.string().trim().max(128).nullable().optional().default(null),
  reviewedAt: z.string().nullable().optional().default(null),
  reviewNote: z.string().trim().max(500).nullable().optional().default(null),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type ShadowLearningDraftRag = z.infer<
  typeof ShadowLearningDraftRagSchema
>;

export const ReviewDraftRagActionType = {
  APPROVE: 'APPROVE',
  MERGE_INTO_EXISTING: 'MERGE_INTO_EXISTING',
  REJECT: 'REJECT',
} as const;
export type ReviewDraftRagActionType =
  (typeof ReviewDraftRagActionType)[keyof typeof ReviewDraftRagActionType];

export const ReviewDraftRagActionSchema = z
  .object({
    action: z.enum([
      ReviewDraftRagActionType.APPROVE,
      ReviewDraftRagActionType.MERGE_INTO_EXISTING,
      ReviewDraftRagActionType.REJECT,
    ]),
    channelScope: RagChannelScopeSchema.optional(),
    editedTitle: z.string().trim().min(3).max(240).optional(),
    editedAnswerContentVi: z.string().trim().min(5).max(6000).optional(),
    mergeTargetDocId: z.string().trim().min(1).max(128).optional(),
    reviewNote: z.string().trim().max(500).nullable().optional(),
  })
  .refine(
    (v) =>
      v.action !== ReviewDraftRagActionType.MERGE_INTO_EXISTING ||
      Boolean(v.mergeTargetDocId),
    {
      message: 'mergeTargetDocId is required when action is MERGE_INTO_EXISTING',
    },
  );
export type ReviewDraftRagAction = z.infer<typeof ReviewDraftRagActionSchema>;
