import {
  ChatMessageVisibility,
  DEFAULT_SHOWROOM_OPENING_HOURS_VI,
  O2OInteractionChannel,
  OmnichannelPlatform,
  OutboundDeliveryStatus,
  getO2OChannelPolicyMeta,
  getOmnichannelPlatformPolicyMeta,
  normalizeO2OInteractionChannel,
  normalizeOmnichannelPlatform,
  type ChannelListingLookupItem,
  type ChannelShortlink,
  type ChannelShortlinkTargetChannel,
  type O2OChannelPolicyMeta,
  type OmnichannelPlatformPolicyMeta,
  type ShowroomAvailabilityResult,
  type ShowroomStockBranch,
} from '@atelier/contracts';
import { detectExplicitProductQuery } from './explicit-product-query-gate';

// ============================================================================
// Stage U2 (CHK-09 / UPG-01) + Phase 4A (v10.0 UPG-03):
// Deterministic 7-Channel O2O ChannelResponseFormatter, PlatformPolicyGuard,
// Marketplace Anti-Ban URL/Maps/Shortlink/Phone Sanitizer, Messenger Generic
// Template Carousel, Facebook Comment 0-URL Public Reply + 7-Day Private Reply,
// TikTok Shop Native Product Cards, TikTok Business DM 48h QA_BUTTON_CARD,
// Zalo OA / Web Storefront Google Maps + Shortlink Deep-Links, and
// ExplicitProductQueryGate Enforcer (`0 MB VRAM`, `< 1 ms` CPU)
// ============================================================================

export const MAX_PLATFORM_PRODUCT_CARDS_SUMMARY = 3 as const;
export const MAX_MESSENGER_CAROUSEL_ELEMENTS = 10 as const;
export const MAX_FACEBOOK_PUBLIC_COMMENT_LENGTH = 280 as const;
export const FACEBOOK_COMMENT_PRIVATE_REPLY_WINDOW_HOURS = 168 as const;
export const TIKTOK_BUSINESS_DM_WINDOW_HOURS = 48 as const;

export type OutboundPolicyBlockReason =
  | 'INTERNAL_WHISPER_ISOLATED'
  | 'REPLY_WINDOW_EXPIRED';

export interface OutboundProductCardInput {
  name: string;
  skuCode?: string | null;
  slug?: string | null;
  priceVnd?: number | null;
  colorName?: string | null;
  sizeCode?: string | null;
  stockStatusVi?: string | null;
  productUrl?: string | null;
}

export interface FormatOutboundReplyInput {
  platform: OmnichannelPlatform;
  text: string;
  visibility?: ChatMessageVisibility | 'PUBLIC' | 'INTERNAL_WHISPER';
  productCards?: ReadonlyArray<OutboundProductCardInput>;
  replyWindowExpiresAt?: string | Date | null;
  now?: Date;
  storefrontBaseUrl?: string;
}

export interface ChannelFormattedOutboundReply {
  allowedToDeliver: boolean;
  deliveryStatus: OutboundDeliveryStatus;
  blockReason: OutboundPolicyBlockReason | null;
  formattedText: string;
  formattedProductCardsSummary: string;
  policySanitized: boolean;
  removedUrlCount: number;
  removedPhoneCount: number;
  policyViolationsStripped: string[];
  windowExpiredRequiresTemplate: boolean;
  remainingWindowSeconds: number | null;
}

export interface MarketplaceSanitizeOptions {
  stripUrls?: boolean;
  stripPhones?: boolean;
  stripRelativeShortlinks?: boolean;
}

export interface MarketplaceSanitizeResult {
  sanitizedText: string;
  removedUrlCount: number;
  removedPhoneCount: number;
  wasModified: boolean;
}

export interface StripExternalUrlsForMarketplaceResult
  extends MarketplaceSanitizeResult {
  strippedExternalLinksCount: number;
}

// ----------------------------------------------------------------------------
// v10.0 Phase 4A (UPG-03): 7-Channel O2O Formatter Types
// ----------------------------------------------------------------------------

export interface O2OFormattedProductInput {
  productId?: string | null;
  variantId?: string | null;
  skuId?: string | null;
  skuCode?: string | null;
  productName?: string | null;
  /** Alias for `productName` (compatible with `OutboundProductCardInput`) */
  name?: string | null;
  slug?: string | null;
  colorName?: string | null;
  sizeCode?: string | null;
  priceVnd?: number | null;
  imageUrl?: string | null;
  availableQty?: number | null;
  inStock?: boolean;
  linksHiddenDueToOutOfStock?: boolean;
  stockStatusVi?: string | null;
  storefrontUrl?: string | null;
  productUrl?: string | null;
  shopeeUrl?: string | null;
  lazadaUrl?: string | null;
  tiktokShopProductId?: string | null;
  shortlinks?: ReadonlyArray<Partial<ChannelShortlink>> | null;
}

export type O2OShowroomBranchInput = Partial<ShowroomStockBranch> & {
  warehouseId: string;
  warehouseName: string;
};

export interface FormatO2OResponseInput {
  channel: O2OInteractionChannel | string;
  text: string;
  visibility?: ChatMessageVisibility | 'PUBLIC' | 'INTERNAL_WHISPER';
  /**
   * Enforces `ExplicitProductQueryGate`:
   * - `false` strictly keeps `productCards = []`, `messengerCarousel = []`, and
   *   `tiktokProductCards = []` for clean social greeting/policy replies.
   * - When omitted, evaluates `userMessage` via `detectExplicitProductQuery` if provided,
   *   otherwise defaults to `true`.
   */
  isExplicitProductQuery?: boolean;
  /** Optional customer utterance used to evaluate `ExplicitProductQueryGate` when `isExplicitProductQuery` is omitted */
  userMessage?: string;
  products?: ReadonlyArray<O2OFormattedProductInput>;
  channelListings?: ReadonlyArray<ChannelListingLookupItem>;
  showrooms?: ReadonlyArray<O2OShowroomBranchInput>;
  showroomAvailability?: Partial<ShowroomAvailabilityResult> | null;
  /** Optional overrides / metadata for social & private reply handoffs */
  publicCommentText?: string | null;
  commentId?: string | null;
  postId?: string | null;
  recipientId?: string | null;
  externalThreadId?: string | null;
  sessionId?: string | null;
  replyWindowExpiresAt?: string | Date | null;
  now?: Date;
  storefrontBaseUrl?: string;
  maxCards?: number;
}

export interface O2OFormattedShowroomCard {
  warehouseId: string;
  warehouseCode: string;
  warehouseName: string;
  provinceCity: string;
  districtName: string;
  streetAddress: string | null;
  openingHoursVi: string;
  distanceKm: number | null;
  availableQty: number;
  isRequestedArea: boolean;
  eligibleForZeroVndHold: boolean;
  googleMapsUrl: string | null;
  linksStripped: boolean;
  availableSkus: ShowroomStockBranch['availableSkus'];
}

export interface O2OFormattedProductCardLink {
  targetChannel: ChannelShortlinkTargetChannel;
  code: string | null;
  shortUrl: string;
  targetUrl: string | null;
}

export interface O2OFormattedProductCard {
  productId: string | null;
  variantId: string | null;
  skuId: string | null;
  skuCode: string | null;
  productName: string;
  slug: string | null;
  colorName: string | null;
  sizeCode: string | null;
  priceVnd: number | null;
  imageUrl: string | null;
  availableQty: number | null;
  inStock: boolean;
  linksHiddenDueToOutOfStock: boolean;
  primaryLinkUrl: string | null;
  shortlinkUrl: string | null;
  storefrontUrl: string | null;
  shopeeUrl: string | null;
  lazadaUrl: string | null;
  tiktokShopProductId: string | null;
  shortlinks: O2OFormattedProductCardLink[];
}

export interface TikTokShopProductCard {
  cardType: 'TIKTOK_SHOP_PRODUCT_CARD';
  tiktokShopProductId: string;
  productId: string | null;
  skuId: string | null;
  skuCode: string | null;
  productName: string;
  colorName: string | null;
  sizeCode: string | null;
  priceVnd: number | null;
  availableQty: number | null;
  inStock: boolean;
}

export type MessengerTemplateButton =
  | {
      type: 'web_url';
      title: string;
      url: string;
    }
  | {
      type: 'postback';
      title: string;
      payload: string;
    };

export interface MessengerGenericTemplateElement {
  title: string;
  subtitle: string;
  imageUrl: string | null;
  defaultActionUrl: string | null;
  buttons: MessengerTemplateButton[];
}

export interface FacebookCommentPrivateReplyProductContext {
  productId: string | null;
  variantId: string | null;
  skuId: string | null;
  skuCode: string | null;
  productName: string | null;
  colorName: string | null;
  sizeCode: string | null;
  priceVnd: number | null;
  shortlinkUrl: string | null;
}

export interface FacebookCommentPrivateReplyPayload {
  channel: typeof O2OInteractionChannel.FACEBOOK_MESSENGER;
  sourceChannel: typeof O2OInteractionChannel.FACEBOOK_COMMENT;
  commentId: string | null;
  postId: string | null;
  recipientId: string | null;
  windowHours: typeof FACEBOOK_COMMENT_PRIVATE_REPLY_WINDOW_HOURS;
  windowExpiresAt: string;
  withinWindow: boolean;
  messageText: string;
  productId: string | null;
  skuId: string | null;
  skuCode: string | null;
  productName: string | null;
  productContext: FacebookCommentPrivateReplyProductContext | null;
  messengerCarousel: MessengerGenericTemplateElement[];
  showroomCards: O2OFormattedShowroomCard[];
}

export type TikTokQaButtonActionType =
  | 'RESERVE_IN_STORE'
  | 'VIEW_SHOWROOM_MAP'
  | 'BUY_SHORTLINK'
  | 'CHECK_OTHER_SIZE';

export interface TikTokQaButtonOption {
  id: string;
  label: string;
  actionType: TikTokQaButtonActionType;
  payload: string;
  url: string | null;
}

export interface TikTokBusinessQaButtonCard {
  cardType: 'QA_BUTTON_CARD';
  windowHours: typeof TIKTOK_BUSINESS_DM_WINDOW_HOURS;
  withinWindow: boolean;
  title: string;
  subtitle: string;
  buttons: TikTokQaButtonOption[];
}

export interface O2OChannelFormattedResponse {
  channel: O2OInteractionChannel;
  policy: O2OChannelPolicyMeta;
  allowedToDeliver: boolean;
  deliveryStatus: OutboundDeliveryStatus;
  blockReason: OutboundPolicyBlockReason | null;
  formattedText: string;
  publicCommentReply: string | null;
  formattedShowroomsSummary: string;
  formattedProductCardsSummary: string;
  showroomCards: O2OFormattedShowroomCard[];
  productCards: O2OFormattedProductCard[];
  tiktokProductCards: TikTokShopProductCard[];
  messengerCarousel: MessengerGenericTemplateElement[];
  privateReplyPayload: FacebookCommentPrivateReplyPayload | null;
  tiktokQaButtonCard: TikTokBusinessQaButtonCard | null;
  isExplicitProductQuery: boolean;
  policySanitized: boolean;
  strippedExternalLinksCount: number;
  removedUrlCount: number;
  removedPhoneCount: number;
  policyViolationsStripped: string[];
  withinReplyWindow: boolean;
  windowExpiredRequiresTemplate: boolean;
  remainingWindowSeconds: number | null;
}

// ----------------------------------------------------------------------------
// Anti-Ban URL / Maps / Shortlink / Phone Regex Engine
// ----------------------------------------------------------------------------

const URL_SENTINEL = '<<__ATELIER_STRIPPED_URL__>>';
const PHONE_SENTINEL = '<<__ATELIER_STRIPPED_PHONE__>>';

// Currency suffix guard prevents unformatted VND prices (e.g. 19000000₫) from ever matching hotlines
const CURRENCY_SUFFIX_RE =
  /^\s*(?:₫|vnđ|vnd|đồng|dong|usd|\$|đ(?![\p{L}\p{N}])|d(?![\p{L}\p{N}]))/iu;

// Markdown link: [label](https://... | www.... | /go/... | maps/social/naked domains)
const MARKDOWN_LINK_RE =
  /\[([^\][\n]{1,200})\]\(\s*(?:https?:\/\/|www\.|\/go\/|(?:maps\.google\.com|maps\.app\.goo\.gl|goo\.gl|g\.page|g\.co|google\.com\/maps|tryvibe\.vn|tryvibe\.local|zalo\.me|m\.me|fb\.com|fb\.me|facebook\.com|instagram\.com|instagr\.am|bit\.ly|tinyurl\.com|linktr\.ee|shopee\.vn|s\.shopee\.vn|shp\.ee|lazada\.vn|s\.lazada\.vn|tiktok\.com|vt\.tiktok\.com|vm\.tiktok\.com|t\.me|wa\.me|localhost:\d{2,5}|127\.0\.0\.1:\d{2,5})\b|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com\.vn|net\.vn|org\.vn|edu\.vn|gov\.vn|vn|com|net|org|shop|store|io|app|link|xyz|site|online|info|biz|page)\b)[^\s)]*\s*\)/giu;

const PURE_LINK_CTA_LABEL_RE =
  /^(?:tại\s+đây|tai\s+day|ở\s+đây|o\s+day|vào\s+đây|vao\s+day|xem\s+tại\s+đây|xem\s+ngay|xem\s+bản\s+đồ|xem\s+ban\s+do|bản\s+đồ|ban\s+do|google\s+maps?|chỉ\s+đường|chi\s+duong|link(?:\s+này|\s+chi\s+tiết|\s+sản\s+phẩm|\s+mua(?:\s+hàng)?)?|bấm\s+vào\s+đây|click(?:\s+here)?|here)$/iu;

// Explicit http/https or www. URLs (excludes trailing sentence punctuation)
const EXPLICIT_URL_RE =
  /(?<![\p{L}\p{N}_@])(?:https?:\/\/|www\.)[^\s<>()[\]"']*[^\s<>()[\]"'.,;:!?]/giu;

// Known off-platform solicitation / map / shortener domains & naked domain links
// (never matches TP.HCM, Q.1, prices 2.890.000₫, or body measurements 1m90)
const BARE_EXTERNAL_DOMAIN_RE =
  /(?<![\p{L}\p{N}_@./-])(?:(?:maps\.google\.com|maps\.app\.goo\.gl|goo\.gl|g\.page|g\.co|google\.com\/maps|tryvibe\.vn|tryvibe\.local|zalo\.me|m\.me|fb\.com|fb\.me|facebook\.com|instagram\.com|instagr\.am|tiktok\.com|vt\.tiktok\.com|vm\.tiktok\.com|shopee\.vn|s\.shopee\.vn|shp\.ee|lazada\.vn|s\.lazada\.vn|tiki\.vn|bit\.ly|tinyurl\.com|linktr\.ee|t\.me|wa\.me|youtu\.be|youtube\.com|t\.co|rb\.gy|is\.gd|localhost:\d{2,5}|127\.0\.0\.1:\d{2,5})(?:\/(?:[^\s<>()[\]"']*[^\s<>()[\]"'.,;:!?])?|\?[^\s<>()[\]"']*[^\s<>()[\]"'.,;:!?])?|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com\.vn|net\.vn|org\.vn|edu\.vn|gov\.vn|vn|com|net|org|shop|store|io|app|link|xyz|site|online|info|biz|page)(?:\/(?:[^\s<>()[\]"']*[^\s<>()[\]"'.,;:!?])?|\?[^\s<>()[\]"']*[^\s<>()[\]"'.,;:!?])?)(?![\p{L}\p{N}_-])/giu;

// Root-relative TryVibe shortlink deep-links (`/go/<code>`)
const RELATIVE_SHORTLINK_RE =
  /(?<![\p{L}\p{N}_./-])\/go\/[A-Za-z0-9_-][A-Za-z0-9_/-]{1,120}(?:\?[^\s<>()[\]"']*[^\s<>()[\]"'.,;:!?])?(?![\p{L}\p{N}_-])/giu;

// Vietnamese mobile (+84 / 03 / 05 / 07 / 08 / 09), landline (02x), and hotline (1900 / 1800) patterns.
// Strict lookarounds protect order codes (ORD-..., SHP-..., TTS-...), prices (2.890.000₫), and body metrics (1m90, 52kg).
const VN_MOBILE_AND_LANDLINE_PHONE_RE =
  /(?<![\p{L}\p{N}_/-])(?<!\d[.,])(?:\(\+84\)\s*[235789]\d(?:[\s.-]?\d){7,8}|\+84[\s.-]?[235789]\d(?:[\s.-]?\d){7,8}|0[35789]\d(?:[\s.-]?\d){7}|02\d(?:[\s.-]?\d){8})(?![\p{L}\p{N}_/-])(?![.,]\d)/gu;

const VN_HOTLINE_PHONE_RE =
  /(?<![\p{L}\p{N}_/-])(?<!\d[.,])(?:1900|1800)(?:[\s.-]?\d{4}(?:[\s.-]?\d{2})?|[\s.-]\d{3}[\s.-]\d{3})(?![\p{L}\p{N}_/-])(?![.,]\d)/gu;

const MESSENGER_MAP_BUTTON_TITLE = '📍 Xem bản đồ' as const;
const MESSENGER_RESERVE_BUY_BUTTON_TITLE = '🛍️ Giữ hàng 0₫ / Mua trên sàn' as const;

function looksLikeUrlOrDomain(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  EXPLICIT_URL_RE.lastIndex = 0;
  BARE_EXTERNAL_DOMAIN_RE.lastIndex = 0;
  RELATIVE_SHORTLINK_RE.lastIndex = 0;
  const matched =
    EXPLICIT_URL_RE.test(trimmed) ||
    BARE_EXTERNAL_DOMAIN_RE.test(trimmed) ||
    RELATIVE_SHORTLINK_RE.test(trimmed);
  EXPLICIT_URL_RE.lastIndex = 0;
  BARE_EXTERNAL_DOMAIN_RE.lastIndex = 0;
  RELATIVE_SHORTLINK_RE.lastIndex = 0;
  return matched;
}

function formatVndDeterministic(amountVnd: number): string {
  const rounded = Math.round(amountVnd);
  const sign = rounded < 0 ? '-' : '';
  const digits = Math.abs(rounded)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${sign}${digits}₫`;
}

function truncateClean(text: string, maxLength: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxLength) {
    return trimmed;
  }
  const sliced = trimmed.slice(0, Math.max(1, maxLength - 1));
  const lastSpace = sliced.lastIndexOf(' ');
  const cut =
    lastSpace >= Math.floor(maxLength * 0.6) ? sliced.slice(0, lastSpace) : sliced;
  return `${cut.replace(/[,:;\s-]+$/u, '')}…`;
}

function sanitizeSafeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /[\r\n\0\s]/.test(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    return trimmed;
  } catch {
    return null;
  }
}

function sanitizeSafeHttpOrRelativeUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /[\r\n\0\s]/.test(trimmed)) {
    return null;
  }
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return trimmed;
  }
  return sanitizeSafeHttpUrl(trimmed);
}

function resolveAbsoluteUrlWithBase(
  rawUrl: string | null | undefined,
  storefrontBaseUrl?: string,
): string | null {
  const safe = sanitizeSafeHttpOrRelativeUrl(rawUrl);
  if (!safe) return null;
  if (/^https?:\/\//i.test(safe)) {
    return safe;
  }
  const safeBase = sanitizeSafeHttpUrl(storefrontBaseUrl);
  if (!safeBase) {
    return null;
  }
  const normalizedBase = safeBase.replace(/\/+$/, '');
  return `${normalizedBase}${safe}`;
}

function cleanupSentinelsAndDanglingConnectors(input: string): string {
  let out = input;

  // 1. Remove parenthesized wrappers that now hold only stripped sentinels / labels
  out = out.replace(
    /\(\s*(?:(?:xem\s+bản\s+đồ|xem\s+ban\s+do|bản\s+đồ|ban\s+do|google\s+maps?|maps?|chỉ\s+đường|chi\s+duong|shortlink|deep[\s-]?link|link|web|website|sđt|sdt|hotline|zalo|liên\s+hệ|lien\s+he|gọi|goi|hoặc|hoac|[,;/|-])\s*:?\s*)*(?:<<__ATELIER_STRIPPED_(?:URL|PHONE)__>>[\s,;/|-]*)+(?:(?:bản\s+đồ|ban\s+do|maps?|sđt|sdt|hotline|zalo|link)\s*:?\s*<<__ATELIER_STRIPPED_(?:URL|PHONE)__>>[\s,;/|-]*)*\)/giu,
    '',
  );

  // 2. Clean dangling URL/Map/Shortlink connectors immediately preceding a stripped URL sentinel
  out = out.replace(
    /(?:(?:\s*[,;/|]\s*|\s+)(?:hoặc\s+|hoac\s+|và\s+|va\s+)?(?:(?:xem|tham\s+khảo|truy\s+cập|đặt(?:\s+hàng|\s+mua|\s+nhanh)?|mua(?:\s+ngay)?|mở)\s+(?:thêm\s+|chi\s+tiết\s+|mẫu\s+|bản\s+đồ\s+|ban\s+do\s+)?)?(?:tại\s+đường\s+link|tại\s+link|qua\s+đường\s+link|qua\s+link|theo\s+link|ở\s+link|vào\s+link|đường\s+link|link\s+website|link\s+sản\s+phẩm|link\s+mua(?:\s+hàng)?|link\s+sàn|link\s+chi\s+nhánh|link\s+web|shortlink|deep[\s-]?link|google\s+maps?|bản\s+đồ|ban\s+do|chỉ\s+đường|chi\s+duong|maps?|website|trang\s+web|tại|qua)\s*:?\s*|(?<![\p{L}\p{N}])(?:xem\s+bản\s+đồ(?:\s+tại|\s+ở)?|xem\s+ban\s+do(?:\s+tai|\s+o)?|bản\s+đồ|ban\s+do|google\s+maps?|chỉ\s+đường(?:\s+tại)?|chi\s+duong(?:\s+tai)?|shortlink|deep[\s-]?link|tại\s+link|qua\s+link|theo\s+link|đường\s+link|link\s+mua(?:\s+hàng)?|link\s+sàn|link\s+web|link|website|maps?)\s*:?\s*|(?<![\p{L}\p{N}])(?:tại|qua)\s*:\s*)<<__ATELIER_STRIPPED_URL__>>/giu,
    '',
  );

  // 3. Clean dangling Phone/Zalo/Hotline connectors immediately preceding a stripped PHONE sentinel
  out = out.replace(
    /(?:(?:\s*[,;/|]\s*|\s+)(?:hoặc\s+|hoac\s+|và\s+|va\s+)?(?:(?:liên\s+hệ|lien\s+he|gọi(?:\s+ngay)?|nhắn(?:\s+tin)?|add|kết\s+bạn|ib|inbox)\s+)?(?:qua\s+|vào\s+|cho\s+)?(?:số\s+điện\s+thoại|so\s+dien\s+thoai|số\s+hotline|tổng\s+đài|tong\s+dai|hotline|sđt|sdt|zalo|số\s+máy)\s*:?\s*|(?<![\p{L}\p{N}])(?:số\s+điện\s+thoại|so\s+dien\s+thoai|tổng\s+đài|tong\s+dai|hotline|sđt|sdt|zalo)\s*:?\s*)<<__ATELIER_STRIPPED_PHONE__>>/giu,
    '',
  );

  // 4. Strip any remaining sentinels (including chained "hoặc <<SENTINEL>>")
  out = out.replace(
    /(?:\s*(?:,|\/|\||hoặc|hoac|hay)\s*)?<<__ATELIER_STRIPPED_(?:URL|PHONE)__>>/giu,
    '',
  );

  // 5. Clean up any residual trailing dangling connectors left at clause boundaries
  out = out.replace(
    /(?:\s+(?:qua\s+link|tại\s+link|theo\s+link|vào\s+link|qua\s+shortlink)|\s+(?:tại|qua|bản\s+đồ|google\s+maps?|chỉ\s+đường)\s*:)(?=\s*(?:[,.!?;:\n]|$))/giu,
    '',
  );

  // 6. Normalize spacing & punctuation artifacts per line while preserving meaningful line breaks
  const rawInputLines = input.split('\n');
  const cleanedLines = out.split('\n');
  const finalLines: string[] = [];

  for (let i = 0; i < cleanedLines.length; i += 1) {
    const rawLine = rawInputLines[i] ?? '';
    const hadSentinel =
      rawLine.includes(URL_SENTINEL) || rawLine.includes(PHONE_SENTINEL);
    const cleaned = cleanedLines[i]!
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/\s+([,.;!?])/g, '$1')
      .replace(/([,:;])\s*([,.!?])/g, '$2')
      .replace(/,{2,}/g, ',')
      .replace(/^[,;:/|]\s*/, '')
      .replace(/\s*[,;:/|]$/, '')
      .replace(/^[•*-]\s*$/, '')
      .replace(/[ \t]{2,}/g, ' ')
      .trim();

    if (!cleaned && hadSentinel) {
      continue;
    }
    finalLines.push(cleaned);
  }

  return finalLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Strictly strips 100% of external URLs (`https://...`, `http://...`, `www....`,
 * `maps.google.com`, `goo.gl/maps`, `maps.app.goo.gl`, `/go/...`, naked domains)
 * and off-platform solicitation phone numbers (`+84`, `03/05/07/08/09`, `02x`,
 * `1900`, `1800`) for marketplace anti-ban compliance (`TIKTOK_SHOP`, `SHOPEE_SHOP`)
 * and 0-URL public comment hygiene (`FACEBOOK_COMMENT`), without corrupting VND prices
 * (`2.890.000₫`, `19000000₫`), order/SKU codes (`ORD-...`, `SHP-...`, `TTS-...`, `AT-...`),
 * city abbreviations (`TP.HCM`, `Q.1`), or body metrics (`1m90`, `52kg`).
 */
export function stripExternalUrlsForMarketplace(
  text: string,
  options: MarketplaceSanitizeOptions = {},
): StripExternalUrlsForMarketplaceResult {
  const source = typeof text === 'string' ? text : String(text ?? '');
  if (!source) {
    return {
      sanitizedText: '',
      strippedExternalLinksCount: 0,
      removedUrlCount: 0,
      removedPhoneCount: 0,
      wasModified: false,
    };
  }

  const shouldStripUrls = options.stripUrls ?? true;
  const shouldStripRelativeShortlinks =
    options.stripRelativeShortlinks ?? shouldStripUrls;
  const shouldStripPhones = options.stripPhones ?? true;

  let working = source;
  let removedUrlCount = 0;
  let removedPhoneCount = 0;

  if (shouldStripUrls) {
    // Pass 1: Markdown links [label](url) -> count once, keep non-URL descriptive label
    working = working.replace(
      MARKDOWN_LINK_RE,
      (_fullMatch, label: string) => {
        removedUrlCount += 1;
        const cleanLabel = label.trim();
        if (
          !cleanLabel ||
          looksLikeUrlOrDomain(cleanLabel) ||
          PURE_LINK_CTA_LABEL_RE.test(cleanLabel)
        ) {
          return URL_SENTINEL;
        }
        return cleanLabel;
      },
    );

    // Pass 2: Explicit http://, https://, www. URLs
    working = working.replace(EXPLICIT_URL_RE, () => {
      removedUrlCount += 1;
      return URL_SENTINEL;
    });

    // Pass 3: Naked external domains, Google Maps hosts & social/shortener links
    working = working.replace(BARE_EXTERNAL_DOMAIN_RE, () => {
      removedUrlCount += 1;
      return URL_SENTINEL;
    });
  }

  if (shouldStripRelativeShortlinks) {
    // Pass 4: Root-relative TryVibe shortlink deep-links (`/go/<code>`)
    working = working.replace(RELATIVE_SHORTLINK_RE, () => {
      removedUrlCount += 1;
      return URL_SENTINEL;
    });
  }

  if (shouldStripPhones) {
    // Pass 5: Mobile & landline Vietnamese phone numbers
    working = working.replace(
      VN_MOBILE_AND_LANDLINE_PHONE_RE,
      (fullMatch, offset: number, fullStr: string) => {
        const afterText = fullStr.slice(offset + fullMatch.length);
        if (CURRENCY_SUFFIX_RE.test(afterText)) {
          return fullMatch;
        }
        removedPhoneCount += 1;
        return PHONE_SENTINEL;
      },
    );

    // Pass 6: 1900 / 1800 switchboard hotlines
    working = working.replace(
      VN_HOTLINE_PHONE_RE,
      (fullMatch, offset: number, fullStr: string) => {
        const afterText = fullStr.slice(offset + fullMatch.length);
        if (CURRENCY_SUFFIX_RE.test(afterText)) {
          return fullMatch;
        }
        removedPhoneCount += 1;
        return PHONE_SENTINEL;
      },
    );
  }

  if (removedUrlCount === 0 && removedPhoneCount === 0) {
    const trimmed = source.trim();
    return {
      sanitizedText: trimmed,
      strippedExternalLinksCount: 0,
      removedUrlCount: 0,
      removedPhoneCount: 0,
      wasModified: false,
    };
  }

  const sanitizedText = cleanupSentinelsAndDanglingConnectors(working);
  return {
    sanitizedText,
    strippedExternalLinksCount: removedUrlCount,
    removedUrlCount,
    removedPhoneCount,
    wasModified: sanitizedText !== source.trim(),
  };
}

/**
 * Backward-compatible alias for Stage U2 callers (`stripForbiddenMarketplaceLinksAndPhones`).
 */
export function stripForbiddenMarketplaceLinksAndPhones(
  text: string,
  options: MarketplaceSanitizeOptions = {},
): MarketplaceSanitizeResult {
  const result = stripExternalUrlsForMarketplace(text, options);
  return {
    sanitizedText: result.sanitizedText,
    removedUrlCount: result.removedUrlCount,
    removedPhoneCount: result.removedPhoneCount,
    wasModified: result.wasModified,
  };
}

function buildSafeSocialProductLink(
  card: OutboundProductCardInput,
  storefrontBaseUrl?: string,
): string | null {
  const base =
    typeof storefrontBaseUrl === 'string' ? storefrontBaseUrl.trim() : '';
  const slug = typeof card.slug === 'string' ? card.slug.trim() : '';
  if (base && slug) {
    const normalizedBase = base.replace(/\/+$/, '');
    const normalizedSlug = slug
      .replace(/^\/+/, '')
      .replace(/^san-pham\/+/i, '');
    if (normalizedSlug) {
      return `${normalizedBase}/san-pham/${normalizedSlug}`;
    }
  }
  const directUrl =
    typeof card.productUrl === 'string' ? card.productUrl.trim() : '';
  if (directUrl && /^https?:\/\//i.test(directUrl)) {
    return directUrl;
  }
  return null;
}

/**
 * Formats up to 3 `ProductCard` items into platform-compliant plain-text lines:
 * - `WEB_STOREFRONT`: returns `''` (React UI renders native interactive cards directly).
 * - `SHOPEE_SHOP` & `TIKTOK_SHOP`: strict `0`-URL SKU plain-text lines
 *   (e.g. `• Áo Blazer Linen Dáng Suông | Mã: AT-AOBLLI-C1-M | Size M | 2.890.000₫`).
 * - `ZALO_OA` & `FACEBOOK_MESSENGER`: clean bullet summary + optional `${storefrontBaseUrl}/san-pham/${slug}`.
 */
export function formatProductCardsForPlatform(
  platform: OmnichannelPlatform,
  productCards: ReadonlyArray<OutboundProductCardInput> | undefined,
  policy: OmnichannelPlatformPolicyMeta,
  storefrontBaseUrl?: string,
): string {
  if (
    platform === OmnichannelPlatform.WEB_STOREFRONT ||
    !Array.isArray(productCards) ||
    productCards.length === 0
  ) {
    return '';
  }

  const validCards = productCards
    .filter(
      (card): card is OutboundProductCardInput =>
        Boolean(
          card && typeof card.name === 'string' && card.name.trim().length > 0,
        ),
    )
    .slice(0, MAX_PLATFORM_PRODUCT_CARDS_SUMMARY);

  if (validCards.length === 0) {
    return '';
  }

  const lines: string[] = [];
  for (const card of validCards) {
    const rawName = card.name.trim();
    const safeName =
      policy.forbidExternalUrls || policy.forbidPhoneLeakInReply
        ? stripForbiddenMarketplaceLinksAndPhones(rawName, {
            stripUrls: policy.forbidExternalUrls,
            stripPhones: policy.forbidPhoneLeakInReply,
          }).sanitizedText
        : rawName;

    if (!safeName) {
      continue;
    }

    const parts: string[] = [safeName];

    const skuCode = typeof card.skuCode === 'string' ? card.skuCode.trim() : '';
    if (skuCode) {
      parts.push(`Mã: ${skuCode}`);
    }

    const colorName =
      typeof card.colorName === 'string' ? card.colorName.trim() : '';
    if (colorName) {
      parts.push(/^màu\b/iu.test(colorName) ? colorName : `Màu ${colorName}`);
    }

    const sizeCode =
      typeof card.sizeCode === 'string' ? card.sizeCode.trim() : '';
    if (sizeCode) {
      const normalizedSize = sizeCode.replace(/^size\s+/iu, '').trim();
      if (normalizedSize) {
        parts.push(`Size ${normalizedSize}`);
      }
    }

    if (
      typeof card.priceVnd === 'number' &&
      Number.isFinite(card.priceVnd) &&
      card.priceVnd >= 0
    ) {
      parts.push(formatVndDeterministic(card.priceVnd));
    }

    const stockStatusVi =
      typeof card.stockStatusVi === 'string' ? card.stockStatusVi.trim() : '';
    if (stockStatusVi) {
      parts.push(stockStatusVi);
    }

    if (!policy.forbidExternalUrls) {
      const socialLink = buildSafeSocialProductLink(card, storefrontBaseUrl);
      if (socialLink) {
        parts.push(socialLink);
      }
    }

    lines.push(`• ${parts.join(' | ')}`);
  }

  return lines.join('\n');
}

function computeRemainingReplyWindowSecondsGeneric(
  isWebStorefront: boolean,
  replyWindowExpiresAt: string | Date | null | undefined,
  now?: Date,
): number | null {
  if (isWebStorefront) {
    return null;
  }
  if (replyWindowExpiresAt === null || replyWindowExpiresAt === undefined) {
    return null;
  }
  if (
    typeof replyWindowExpiresAt === 'string' &&
    replyWindowExpiresAt.trim().length === 0
  ) {
    return null;
  }

  const expiresDate =
    replyWindowExpiresAt instanceof Date
      ? replyWindowExpiresAt
      : new Date(replyWindowExpiresAt);
  const expiresMs = expiresDate.getTime();
  if (!Number.isFinite(expiresMs)) {
    return null;
  }

  const effectiveNow =
    now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date();
  return Math.floor((expiresMs - effectiveNow.getTime()) / 1000);
}

/**
 * Pure deterministic outbound policy guard & formatter (`PlatformPolicyGuard` — `CHK-09`):
 * 1. Hard-isolates `INTERNAL_WHISPER` messages (`BLOCKED_POLICY` / `INTERNAL_WHISPER_ISOLATED`).
 * 2. Enforces 24h/48h marketplace & social OA reply windows (`EXPIRED_24H_WINDOW`), still
 *    returning the sanitized preview text for staff ZNS/template follow-up.
 * 3. Strips external URLs & off-platform phone numbers on `SHOPEE_SHOP` & `TIKTOK_SHOP`
 *    while preserving VND prices, order/SKU codes, and body measurements.
 * 4. Formats up to 3 `productCards` into 0-URL SKU lines on Shopee/TikTok, bullet + optional
 *    storefront product URL on Zalo/Messenger, and untouched passthrough on `WEB_STOREFRONT`.
 */
export function formatOutboundReplyForPlatform(
  input: FormatOutboundReplyInput,
): ChannelFormattedOutboundReply {
  const normalizedVisibility =
    typeof input.visibility === 'string'
      ? input.visibility.trim().toUpperCase()
      : ChatMessageVisibility.PUBLIC;

  // 1. INTERNAL_WHISPER Hard Isolation (0% risk of internal whisper leaking to any external channel)
  if (normalizedVisibility === ChatMessageVisibility.INTERNAL_WHISPER) {
    return {
      allowedToDeliver: false,
      deliveryStatus: OutboundDeliveryStatus.BLOCKED_POLICY,
      blockReason: 'INTERNAL_WHISPER_ISOLATED',
      formattedText: '',
      formattedProductCardsSummary: '',
      policySanitized: true,
      removedUrlCount: 0,
      removedPhoneCount: 0,
      policyViolationsStripped: ['INTERNAL_WHISPER_ISOLATED'],
      windowExpiredRequiresTemplate: false,
      remainingWindowSeconds: null,
    };
  }

  const platform = normalizeOmnichannelPlatform(
    input.platform,
    OmnichannelPlatform.WEB_STOREFRONT,
  );
  const rawText =
    typeof input.text === 'string' ? input.text : String(input.text ?? '');

  // 2. WEB_STOREFRONT Passthrough (React UI renders native productCards directly)
  if (platform === OmnichannelPlatform.WEB_STOREFRONT) {
    return {
      allowedToDeliver: true,
      deliveryStatus: OutboundDeliveryStatus.DELIVERED,
      blockReason: null,
      formattedText: rawText,
      formattedProductCardsSummary: '',
      policySanitized: false,
      removedUrlCount: 0,
      removedPhoneCount: 0,
      policyViolationsStripped: [],
      windowExpiredRequiresTemplate: false,
      remainingWindowSeconds: null,
    };
  }

  const policy = getOmnichannelPlatformPolicyMeta(platform);
  const policyViolationsStripped: string[] = [];

  // 3. Marketplace Anti-Ban Sanitizer (SHOPEE_SHOP & TIKTOK_SHOP)
  let baseText = rawText.trim();
  let removedUrlCount = 0;
  let removedPhoneCount = 0;
  let wasModified = false;

  if (policy.forbidExternalUrls || policy.forbidPhoneLeakInReply) {
    const sanitized = stripForbiddenMarketplaceLinksAndPhones(rawText, {
      stripUrls: policy.forbidExternalUrls,
      stripPhones: policy.forbidPhoneLeakInReply,
    });
    baseText = sanitized.sanitizedText;
    removedUrlCount = sanitized.removedUrlCount;
    removedPhoneCount = sanitized.removedPhoneCount;
    wasModified = sanitized.wasModified;

    if (removedUrlCount > 0) {
      policyViolationsStripped.push(`EXTERNAL_URL_STRIPPED:${removedUrlCount}`);
    }
    if (removedPhoneCount > 0) {
      policyViolationsStripped.push(
        `PHONE_NUMBER_STRIPPED:${removedPhoneCount}`,
      );
    }
  }

  const formattedProductCardsSummary = formatProductCardsForPlatform(
    platform,
    input.productCards,
    policy,
    input.storefrontBaseUrl,
  );

  const hadSuppressedCardUrls =
    policy.forbidExternalUrls &&
    Array.isArray(input.productCards) &&
    input.productCards.some((card) =>
      Boolean(
        card &&
          ((typeof card.productUrl === 'string' &&
            card.productUrl.trim().length > 0) ||
            (typeof card.slug === 'string' &&
              card.slug.trim().length > 0 &&
              typeof input.storefrontBaseUrl === 'string' &&
              input.storefrontBaseUrl.trim().length > 0)),
      ),
    );

  if (hadSuppressedCardUrls) {
    policyViolationsStripped.push('PRODUCT_CARD_EXTERNAL_LINK_OMITTED');
  }

  const formattedText =
    baseText && formattedProductCardsSummary
      ? `${baseText}\n${formattedProductCardsSummary}`
      : baseText || formattedProductCardsSummary;

  const policySanitized =
    removedUrlCount > 0 ||
    removedPhoneCount > 0 ||
    wasModified ||
    hadSuppressedCardUrls;

  // 4. Reply Window SLA Enforcer (24h Meta/Zalo, 24h/48h Shopee/TikTok)
  const remainingWindowSeconds = computeRemainingReplyWindowSecondsGeneric(
    false,
    input.replyWindowExpiresAt,
    input.now,
  );

  if (remainingWindowSeconds !== null && remainingWindowSeconds <= 0) {
    return {
      allowedToDeliver: false,
      deliveryStatus: OutboundDeliveryStatus.EXPIRED_24H_WINDOW,
      blockReason: 'REPLY_WINDOW_EXPIRED',
      formattedText,
      formattedProductCardsSummary,
      policySanitized,
      removedUrlCount,
      removedPhoneCount,
      policyViolationsStripped,
      windowExpiredRequiresTemplate: true,
      remainingWindowSeconds,
    };
  }

  return {
    allowedToDeliver: true,
    deliveryStatus: OutboundDeliveryStatus.DELIVERED,
    blockReason: null,
    formattedText,
    formattedProductCardsSummary,
    policySanitized,
    removedUrlCount,
    removedPhoneCount,
    policyViolationsStripped,
    windowExpiredRequiresTemplate: false,
    remainingWindowSeconds,
  };
}

// ============================================================================
// Phase 4A (v10.0 UPG-03): 7-Channel O2O `formatO2OResponseForChannel`
// Covers all 6 O2O Interaction Fronts + `SHOPEE_SHOP`
// ============================================================================

function collectInputShowrooms(
  input: FormatO2OResponseInput,
): O2OShowroomBranchInput[] {
  const seen = new Set<string>();
  const collected: O2OShowroomBranchInput[] = [];

  const pushUnique = (branch: O2OShowroomBranchInput | null | undefined) => {
    if (!branch || !branch.warehouseId || !branch.warehouseName) {
      return;
    }
    const key = branch.warehouseId.trim();
    if (!key || seen.has(key)) {
      return;
    }
    seen.add(key);
    collected.push(branch);
  };

  if (Array.isArray(input.showrooms) && input.showrooms.length > 0) {
    for (const branch of input.showrooms) {
      pushUnique(branch);
    }
    return collected;
  }

  const avail = input.showroomAvailability;
  if (avail) {
    if (Array.isArray(avail.requestedAreaBranches)) {
      for (const branch of avail.requestedAreaBranches) {
        pushUnique(branch);
      }
    }
    if (avail.requestedAreaMatch) {
      pushUnique(avail.requestedAreaMatch);
    }
    if (Array.isArray(avail.nearestFallbacks)) {
      for (const branch of avail.nearestFallbacks) {
        pushUnique(branch);
      }
    }
  }

  return collected;
}

function mergeProductsAndChannelListings(
  products: ReadonlyArray<O2OFormattedProductInput> | undefined,
  channelListings: ReadonlyArray<ChannelListingLookupItem> | undefined,
): O2OFormattedProductInput[] {
  const baseList: O2OFormattedProductInput[] = Array.isArray(products)
    ? products.filter((p): p is O2OFormattedProductInput => Boolean(p))
    : [];

  if (!Array.isArray(channelListings) || channelListings.length === 0) {
    return baseList;
  }

  if (baseList.length === 0) {
    return channelListings.map((listing) => ({
      productId: listing.productId,
      variantId: listing.variantId ?? null,
      skuId: listing.skuId ?? null,
      skuCode: listing.skuCode ?? null,
      productName: listing.productName ?? listing.skuCode ?? listing.productId,
      colorName: listing.colorName ?? null,
      sizeCode: listing.sizeCode ?? null,
      availableQty: listing.availableQty,
      inStock: listing.inStock,
      linksHiddenDueToOutOfStock: listing.linksHiddenDueToOutOfStock,
      storefrontUrl: listing.storefrontUrl ?? null,
      shopeeUrl: listing.shopeeUrl ?? null,
      lazadaUrl: listing.lazadaUrl ?? null,
      tiktokShopProductId: listing.tiktokShopProductId ?? null,
      shortlinks: listing.shortlinks,
    }));
  }

  const consumedListingIndices = new Set<number>();

  const merged = baseList.map((prod) => {
    let matchedIdx = -1;
    for (let i = 0; i < channelListings.length; i += 1) {
      if (consumedListingIndices.has(i)) continue;
      const listing = channelListings[i]!;
      if (prod.skuId && listing.skuId && prod.skuId === listing.skuId) {
        matchedIdx = i;
        break;
      }
      if (
        prod.variantId &&
        listing.variantId &&
        prod.variantId === listing.variantId
      ) {
        matchedIdx = i;
        break;
      }
      if (prod.productId && listing.productId === prod.productId) {
        matchedIdx = i;
        break;
      }
    }

    if (matchedIdx < 0) {
      return prod;
    }

    consumedListingIndices.add(matchedIdx);
    const listing = channelListings[matchedIdx]!;
    const combinedShortlinks = [
      ...(Array.isArray(prod.shortlinks) ? prod.shortlinks : []),
      ...(Array.isArray(listing.shortlinks) ? listing.shortlinks : []),
    ];

    const effectiveInStock =
      prod.inStock === false || listing.inStock === false
        ? false
        : (prod.inStock ?? listing.inStock);
    const effectiveAvailableQty =
      typeof prod.availableQty === 'number'
        ? prod.availableQty
        : listing.availableQty;

    return {
      ...prod,
      productId: prod.productId ?? listing.productId,
      variantId: prod.variantId ?? listing.variantId ?? null,
      skuId: prod.skuId ?? listing.skuId ?? null,
      skuCode: prod.skuCode ?? listing.skuCode ?? null,
      productName: prod.productName ?? prod.name ?? listing.productName ?? null,
      colorName: prod.colorName ?? listing.colorName ?? null,
      sizeCode: prod.sizeCode ?? listing.sizeCode ?? null,
      availableQty: effectiveAvailableQty,
      inStock: effectiveInStock,
      linksHiddenDueToOutOfStock:
        Boolean(prod.linksHiddenDueToOutOfStock) ||
        Boolean(listing.linksHiddenDueToOutOfStock) ||
        effectiveInStock === false ||
        effectiveAvailableQty === 0,
      storefrontUrl: prod.storefrontUrl ?? listing.storefrontUrl ?? null,
      shopeeUrl: prod.shopeeUrl ?? listing.shopeeUrl ?? null,
      lazadaUrl: prod.lazadaUrl ?? listing.lazadaUrl ?? null,
      tiktokShopProductId:
        prod.tiktokShopProductId ?? listing.tiktokShopProductId ?? null,
      shortlinks: combinedShortlinks,
    };
  });

  for (let i = 0; i < channelListings.length; i += 1) {
    if (consumedListingIndices.has(i)) continue;
    const listing = channelListings[i]!;
    merged.push({
      productId: listing.productId,
      variantId: listing.variantId ?? null,
      skuId: listing.skuId ?? null,
      skuCode: listing.skuCode ?? null,
      productName: listing.productName ?? listing.skuCode ?? listing.productId,
      colorName: listing.colorName ?? null,
      sizeCode: listing.sizeCode ?? null,
      availableQty: listing.availableQty,
      inStock: listing.inStock,
      linksHiddenDueToOutOfStock: listing.linksHiddenDueToOutOfStock,
      storefrontUrl: listing.storefrontUrl ?? null,
      shopeeUrl: listing.shopeeUrl ?? null,
      lazadaUrl: listing.lazadaUrl ?? null,
      tiktokShopProductId: listing.tiktokShopProductId ?? null,
      shortlinks: listing.shortlinks,
    });
  }

  return merged;
}

function resolveExplicitProductQueryGate(input: FormatO2OResponseInput): boolean {
  if (typeof input.isExplicitProductQuery === 'boolean') {
    return input.isExplicitProductQuery;
  }
  if (
    typeof input.userMessage === 'string' &&
    input.userMessage.trim().length > 0
  ) {
    return detectExplicitProductQuery(input.userMessage)
      .shouldQueryCatalogProducts;
  }
  return true;
}

function normalizeShortlinkDeepLinkUrl(
  shortlink: Partial<ChannelShortlink>,
  channel: O2OInteractionChannel,
  storefrontBaseUrl?: string,
): O2OFormattedProductCardLink | null {
  const rawCode =
    typeof shortlink.code === 'string' && shortlink.code.trim().length > 0
      ? shortlink.code.trim()
      : null;

  const rawShortUrl =
    typeof shortlink.shortUrl === 'string' && shortlink.shortUrl.trim().length > 0
      ? shortlink.shortUrl.trim()
      : rawCode
        ? `/go/${rawCode}`
        : null;

  const safeShort = sanitizeSafeHttpOrRelativeUrl(rawShortUrl);
  if (!safeShort) {
    return null;
  }

  const preferAbsolute =
    channel !== O2OInteractionChannel.WEB_STOREFRONT &&
    Boolean(sanitizeSafeHttpUrl(storefrontBaseUrl));

  const finalShortUrl = preferAbsolute
    ? (resolveAbsoluteUrlWithBase(safeShort, storefrontBaseUrl) ?? safeShort)
    : safeShort;

  const targetChannel: ChannelShortlinkTargetChannel =
    shortlink.targetChannel === 'SHOPEE' ||
    shortlink.targetChannel === 'LAZADA' ||
    shortlink.targetChannel === 'TIKTOK_SHOP' ||
    shortlink.targetChannel === 'STOREFRONT'
      ? shortlink.targetChannel
      : 'STOREFRONT';

  return {
    targetChannel,
    code: rawCode,
    shortUrl: finalShortUrl,
    targetUrl: sanitizeSafeHttpUrl(shortlink.targetUrl),
  };
}

function buildShowroomCardsAndSummary(
  branches: ReadonlyArray<O2OShowroomBranchInput>,
  policy: O2OChannelPolicyMeta,
  forbidAllLinks: boolean,
): {
  cards: O2OFormattedShowroomCard[];
  summary: string;
  strippedMapsCount: number;
  strippedPhoneCount: number;
} {
  if (branches.length === 0) {
    return {
      cards: [],
      summary: '',
      strippedMapsCount: 0,
      strippedPhoneCount: 0,
    };
  }

  const cards: O2OFormattedShowroomCard[] = [];
  const lines: string[] = [];
  let strippedMapsCount = 0;
  let strippedPhoneCount = 0;

  for (const branch of branches) {
    const sanitizeField = (raw: string | null | undefined): string => {
      if (typeof raw !== 'string' || !raw.trim()) return '';
      if (!forbidAllLinks && !policy.forbidPhoneLeakInReply) {
        return raw.trim();
      }
      const res = stripExternalUrlsForMarketplace(raw, {
        stripUrls: forbidAllLinks,
        stripRelativeShortlinks: forbidAllLinks,
        stripPhones: policy.forbidPhoneLeakInReply,
      });
      strippedMapsCount += res.strippedExternalLinksCount;
      strippedPhoneCount += res.removedPhoneCount;
      return res.sanitizedText;
    };

    const warehouseName = sanitizeField(branch.warehouseName);
    if (!warehouseName) continue;

    const provinceCity = sanitizeField(branch.provinceCity ?? '');
    const districtName = sanitizeField(branch.districtName ?? '');
    const rawStreet = sanitizeField(branch.streetAddress ?? null) || null;
    const openingHoursVi =
      sanitizeField(
        branch.openingHoursVi ?? DEFAULT_SHOWROOM_OPENING_HOURS_VI,
      ) || DEFAULT_SHOWROOM_OPENING_HOURS_VI;

    const rawMapsUrl = sanitizeSafeHttpUrl(branch.googleMapsUrl);
    let googleMapsUrl: string | null = rawMapsUrl;

    if (forbidAllLinks || policy.forbidGoogleMapsUrls) {
      if (
        rawMapsUrl ||
        (typeof branch.googleMapsUrl === 'string' &&
          branch.googleMapsUrl.trim().length > 0)
      ) {
        strippedMapsCount += 1;
      }
      googleMapsUrl = null;
    }

    const availableQty =
      typeof branch.availableQty === 'number' &&
      Number.isFinite(branch.availableQty) &&
      branch.availableQty >= 0
        ? Math.floor(branch.availableQty)
        : 0;

    const distanceKm =
      typeof branch.distanceKm === 'number' &&
      Number.isFinite(branch.distanceKm) &&
      branch.distanceKm >= 0
        ? Math.round(branch.distanceKm * 100) / 100
        : null;

    const card: O2OFormattedShowroomCard = {
      warehouseId: branch.warehouseId.trim(),
      warehouseCode: (branch.warehouseCode ?? branch.warehouseId).trim(),
      warehouseName,
      provinceCity,
      districtName,
      streetAddress: rawStreet,
      openingHoursVi,
      distanceKm,
      availableQty,
      isRequestedArea: Boolean(branch.isRequestedArea),
      eligibleForZeroVndHold: Boolean(branch.eligibleForZeroVndHold),
      googleMapsUrl,
      linksStripped: forbidAllLinks || policy.forbidGoogleMapsUrls,
      availableSkus: Array.isArray(branch.availableSkus)
        ? branch.availableSkus
        : [],
    };
    cards.push(card);

    const addressSegments = [rawStreet, districtName, provinceCity].filter(
      (seg): seg is string => Boolean(seg && seg.trim().length > 0),
    );
    const dedupedAddress = addressSegments.reduce<string[]>((acc, seg) => {
      const lowerSeg = seg.toLowerCase();
      if (!acc.some((existing) => existing.toLowerCase().includes(lowerSeg))) {
        acc.push(seg);
      }
      return acc;
    }, []);
    const fullAddress = dedupedAddress.join(', ');

    const lineParts: string[] = [warehouseName];
    if (fullAddress) {
      lineParts.push(fullAddress);
    }
    if (distanceKm !== null) {
      lineParts.push(`Cách ${distanceKm} km`);
    }
    lineParts.push(openingHoursVi);
    if (availableQty > 0) {
      lineParts.push(`Còn ${availableQty} sp`);
    }
    if (googleMapsUrl) {
      lineParts.push(`Bản đồ: ${googleMapsUrl}`);
    }

    lines.push(`• ${lineParts.join(' | ')}`);
  }

  return {
    cards,
    summary: lines.join('\n'),
    strippedMapsCount,
    strippedPhoneCount,
  };
}

function buildProductCardsAndArtifacts(
  rawProducts: ReadonlyArray<O2OFormattedProductInput>,
  channel: O2OInteractionChannel,
  policy: O2OChannelPolicyMeta,
  forbidAllExternalLinks: boolean,
  isExplicitProductQuery: boolean,
  storefrontBaseUrl: string | undefined,
  maxCards: number,
): {
  productCards: O2OFormattedProductCard[];
  tiktokProductCards: TikTokShopProductCard[];
  summary: string;
  strippedProductLinkCount: number;
  strippedPhoneCount: number;
} {
  if (!isExplicitProductQuery || rawProducts.length === 0) {
    return {
      productCards: [],
      tiktokProductCards: [],
      summary: '',
      strippedProductLinkCount: 0,
      strippedPhoneCount: 0,
    };
  }

  const cappedLimit = Math.max(
    1,
    Math.min(
      Math.floor(maxCards),
      channel === O2OInteractionChannel.FACEBOOK_MESSENGER
        ? MAX_MESSENGER_CAROUSEL_ELEMENTS
        : MAX_PLATFORM_PRODUCT_CARDS_SUMMARY,
    ),
  );

  const selected = rawProducts.slice(0, cappedLimit);
  const productCards: O2OFormattedProductCard[] = [];
  const tiktokProductCards: TikTokShopProductCard[] = [];
  const summaryLines: string[] = [];
  let strippedProductLinkCount = 0;
  let strippedPhoneCount = 0;

  for (const item of selected) {
    const rawName = (item.productName ?? item.name ?? '').trim();
    if (!rawName) continue;

    let safeName = rawName;
    if (forbidAllExternalLinks || policy.forbidPhoneLeakInReply) {
      const sanitizedName = stripExternalUrlsForMarketplace(rawName, {
        stripUrls: forbidAllExternalLinks,
        stripRelativeShortlinks: forbidAllExternalLinks,
        stripPhones: policy.forbidPhoneLeakInReply,
      });
      safeName = sanitizedName.sanitizedText;
      strippedProductLinkCount += sanitizedName.strippedExternalLinksCount;
      strippedPhoneCount += sanitizedName.removedPhoneCount;
    }
    if (!safeName) continue;

    const availableQty =
      typeof item.availableQty === 'number' && Number.isFinite(item.availableQty)
        ? Math.max(0, Math.floor(item.availableQty))
        : null;
    const inStock =
      item.inStock === false || availableQty === 0 ? false : true;
    const linksHiddenDueToOutOfStock =
      Boolean(item.linksHiddenDueToOutOfStock) || !inStock;

    const rawStorefront =
      sanitizeSafeHttpOrRelativeUrl(item.storefrontUrl) ??
      sanitizeSafeHttpOrRelativeUrl(item.productUrl) ??
      (item.slug
        ? sanitizeSafeHttpOrRelativeUrl(
            buildSafeSocialProductLink(
              { name: safeName, slug: item.slug, productUrl: item.productUrl },
              storefrontBaseUrl,
            ) ?? `/san-pham/${item.slug.replace(/^\/+/, '')}`,
          )
        : null);
    const rawShopee = sanitizeSafeHttpUrl(item.shopeeUrl);
    const rawLazada = sanitizeSafeHttpUrl(item.lazadaUrl);
    const rawShortlinks = Array.isArray(item.shortlinks) ? item.shortlinks : [];
    const tiktokShopProductId =
      typeof item.tiktokShopProductId === 'string' &&
      item.tiktokShopProductId.trim().length > 0
        ? item.tiktokShopProductId.trim()
        : null;

    let storefrontUrl: string | null = null;
    let shopeeUrl: string | null = null;
    let lazadaUrl: string | null = null;
    let shortlinks: O2OFormattedProductCardLink[] = [];
    let shortlinkUrl: string | null = null;
    let primaryLinkUrl: string | null = null;
    let imageUrl: string | null = null;

    if (forbidAllExternalLinks) {
      // Marketplace anti-ban: count & zero out every external link, shortlink & image URL
      if (rawStorefront) strippedProductLinkCount += 1;
      if (rawShopee) strippedProductLinkCount += 1;
      if (rawLazada) strippedProductLinkCount += 1;
      strippedProductLinkCount += rawShortlinks.filter(
        (sl) =>
          Boolean(sl && (sl.shortUrl || sl.code || sl.targetUrl)),
      ).length;
    } else {
      imageUrl = sanitizeSafeHttpOrRelativeUrl(item.imageUrl);
      if (!linksHiddenDueToOutOfStock) {
        const dedupedShortlinks: O2OFormattedProductCardLink[] = [];
        const seenShortUrls = new Set<string>();
        for (const sl of rawShortlinks) {
          const normalized = normalizeShortlinkDeepLinkUrl(
            sl,
            channel,
            storefrontBaseUrl,
          );
          if (normalized && !seenShortUrls.has(normalized.shortUrl)) {
            seenShortUrls.add(normalized.shortUrl);
            dedupedShortlinks.push(normalized);
          }
        }
        shortlinks = dedupedShortlinks;
        shortlinkUrl = shortlinks[0]?.shortUrl ?? null;

        storefrontUrl =
          channel === O2OInteractionChannel.WEB_STOREFRONT
            ? rawStorefront
            : (resolveAbsoluteUrlWithBase(rawStorefront, storefrontBaseUrl) ??
              rawStorefront);
        shopeeUrl = rawShopee;
        lazadaUrl = rawLazada;
        primaryLinkUrl =
          shortlinkUrl ?? storefrontUrl ?? shopeeUrl ?? lazadaUrl ?? null;
      }
    }

    const priceVnd =
      typeof item.priceVnd === 'number' &&
      Number.isFinite(item.priceVnd) &&
      item.priceVnd >= 0
        ? Math.round(item.priceVnd)
        : null;

    const card: O2OFormattedProductCard = {
      productId: item.productId?.trim() || null,
      variantId: item.variantId?.trim() || null,
      skuId: item.skuId?.trim() || null,
      skuCode: item.skuCode?.trim() || null,
      productName: safeName,
      slug: item.slug?.trim() || null,
      colorName: item.colorName?.trim() || null,
      sizeCode: item.sizeCode?.trim() || null,
      priceVnd,
      imageUrl,
      availableQty,
      inStock,
      linksHiddenDueToOutOfStock,
      primaryLinkUrl,
      shortlinkUrl,
      storefrontUrl,
      shopeeUrl,
      lazadaUrl,
      tiktokShopProductId,
      shortlinks,
    };
    productCards.push(card);

    if (
      channel === O2OInteractionChannel.TIKTOK_SHOP &&
      tiktokShopProductId &&
      inStock &&
      !linksHiddenDueToOutOfStock
    ) {
      tiktokProductCards.push({
        cardType: 'TIKTOK_SHOP_PRODUCT_CARD',
        tiktokShopProductId,
        productId: card.productId,
        skuId: card.skuId,
        skuCode: card.skuCode,
        productName: card.productName,
        colorName: card.colorName,
        sizeCode: card.sizeCode,
        priceVnd: card.priceVnd,
        availableQty: card.availableQty,
        inStock: card.inStock,
      });
    }

    const lineParts: string[] = [safeName];
    if (card.skuCode) {
      lineParts.push(`Mã: ${card.skuCode}`);
    }
    if (card.colorName) {
      lineParts.push(
        /^màu\b/iu.test(card.colorName)
          ? card.colorName
          : `Màu ${card.colorName}`,
      );
    }
    if (card.sizeCode) {
      const normalizedSize = card.sizeCode.replace(/^size\s+/iu, '').trim();
      if (normalizedSize) {
        lineParts.push(`Size ${normalizedSize}`);
      }
    }
    if (priceVnd !== null) {
      lineParts.push(formatVndDeterministic(priceVnd));
    }
    if (linksHiddenDueToOutOfStock) {
      lineParts.push('Tạm hết size');
    } else if (item.stockStatusVi?.trim()) {
      lineParts.push(item.stockStatusVi.trim());
    }
    if (!forbidAllExternalLinks && primaryLinkUrl) {
      lineParts.push(primaryLinkUrl);
    }

    summaryLines.push(`• ${lineParts.join(' | ')}`);
  }

  return {
    productCards,
    tiktokProductCards,
    summary: summaryLines.join('\n'),
    strippedProductLinkCount,
    strippedPhoneCount,
  };
}

function buildMessengerCarouselElements(
  productCards: ReadonlyArray<O2OFormattedProductCard>,
  showroomCards: ReadonlyArray<O2OFormattedShowroomCard>,
  storefrontBaseUrl: string | undefined,
  maxElements: number,
): MessengerGenericTemplateElement[] {
  const primaryShowroom = showroomCards[0] ?? null;

  const makeMapButton = (
    showroom: O2OFormattedShowroomCard | null,
  ): MessengerTemplateButton => {
    if (showroom?.googleMapsUrl) {
      return {
        type: 'web_url',
        title: MESSENGER_MAP_BUTTON_TITLE,
        url: showroom.googleMapsUrl,
      };
    }
    return {
      type: 'postback',
      title: MESSENGER_MAP_BUTTON_TITLE,
      payload: `SHOWROOM_MAP:${showroom?.warehouseId ?? 'NEAREST'}`,
    };
  };

  const limit = Math.max(
    1,
    Math.min(Math.floor(maxElements), MAX_MESSENGER_CAROUSEL_ELEMENTS),
  );

  if (productCards.length > 0) {
    return productCards.slice(0, limit).map((card) => {
      const subtitleParts: string[] = [];
      if (card.priceVnd !== null) {
        subtitleParts.push(formatVndDeterministic(card.priceVnd));
      }
      if (card.colorName) {
        subtitleParts.push(card.colorName);
      }
      if (card.sizeCode) {
        subtitleParts.push(
          `Size ${card.sizeCode.replace(/^size\s+/iu, '').trim()}`,
        );
      }
      if (primaryShowroom) {
        const distPart =
          primaryShowroom.distanceKm !== null
            ? ` (${primaryShowroom.distanceKm} km)`
            : '';
        subtitleParts.push(`${primaryShowroom.warehouseName}${distPart}`);
      }
      if (card.linksHiddenDueToOutOfStock) {
        subtitleParts.push('Tạm hết size');
      }

      const resolvedBuyUrl = !card.linksHiddenDueToOutOfStock
        ? resolveAbsoluteUrlWithBase(card.primaryLinkUrl, storefrontBaseUrl)
        : null;

      const reserveOrBuyButton: MessengerTemplateButton = resolvedBuyUrl
        ? {
            type: 'web_url',
            title: MESSENGER_RESERVE_BUY_BUTTON_TITLE,
            url: resolvedBuyUrl,
          }
        : {
            type: 'postback',
            title: MESSENGER_RESERVE_BUY_BUTTON_TITLE,
            payload: `RESERVE_IN_STORE:${card.skuId ?? card.productId ?? 'item'}:${primaryShowroom?.warehouseId ?? 'NEAREST'}`,
          };

      const buttons: MessengerTemplateButton[] = [
        makeMapButton(primaryShowroom),
        reserveOrBuyButton,
      ];

      return {
        title: truncateClean(card.productName, 80),
        subtitle: truncateClean(
          subtitleParts.join(' • ') || 'Sẵn hàng tại TryVibe Showroom',
          160,
        ),
        imageUrl: card.imageUrl,
        defaultActionUrl: resolvedBuyUrl,
        buttons,
      };
    });
  }

  if (showroomCards.length > 0) {
    return showroomCards.slice(0, limit).map((branch) => {
      const subtitleParts = [
        branch.streetAddress ?? branch.districtName,
        branch.distanceKm !== null ? `Cách ${branch.distanceKm} km` : null,
        branch.openingHoursVi,
        branch.availableQty > 0 ? `Còn ${branch.availableQty} sp` : null,
      ].filter((part): part is string => Boolean(part));

      return {
        title: truncateClean(branch.warehouseName, 80),
        subtitle: truncateClean(subtitleParts.join(' • '), 160),
        imageUrl: null,
        defaultActionUrl: branch.googleMapsUrl,
        buttons: [
          makeMapButton(branch),
          {
            type: 'postback',
            title: MESSENGER_RESERVE_BUY_BUTTON_TITLE,
            payload: `RESERVE_IN_STORE:SHOWROOM:${branch.warehouseId}`,
          },
        ],
      };
    });
  }

  return [];
}

function buildTikTokQaButtonCard(
  productCards: ReadonlyArray<O2OFormattedProductCard>,
  showroomCards: ReadonlyArray<O2OFormattedShowroomCard>,
  isExplicitProductQuery: boolean,
  storefrontBaseUrl: string | undefined,
): TikTokBusinessQaButtonCard {
  const primaryShowroom = showroomCards[0] ?? null;
  const primaryProduct = isExplicitProductQuery
    ? (productCards.find((p) => p.inStock && !p.linksHiddenDueToOutOfStock) ??
      productCards[0] ??
      null)
    : null;

  const buttons: TikTokQaButtonOption[] = [];

  if (primaryShowroom) {
    buttons.push({
      id: 'reserve_in_store',
      label: '🛍️ Giữ mẫu 0₫ tại Showroom',
      actionType: 'RESERVE_IN_STORE',
      payload: `RESERVE_IN_STORE:${primaryShowroom.warehouseId}:${primaryProduct?.skuId ?? primaryProduct?.productId ?? 'SHOWROOM'}`,
      url: null,
    });

    if (primaryShowroom.googleMapsUrl) {
      buttons.push({
        id: 'view_showroom_map',
        label: '📍 Xem bản đồ Showroom',
        actionType: 'VIEW_SHOWROOM_MAP',
        payload: `SHOWROOM_MAP:${primaryShowroom.warehouseId}`,
        url: primaryShowroom.googleMapsUrl,
      });
    }
  }

  if (
    isExplicitProductQuery &&
    primaryProduct &&
    !primaryProduct.linksHiddenDueToOutOfStock &&
    primaryProduct.primaryLinkUrl
  ) {
    const actionUrl =
      resolveAbsoluteUrlWithBase(
        primaryProduct.primaryLinkUrl,
        storefrontBaseUrl,
      ) ?? primaryProduct.primaryLinkUrl;
    buttons.push({
      id: 'buy_shortlink',
      label: '🛒 Đặt mua nhanh qua link chính hãng',
      actionType: 'BUY_SHORTLINK',
      payload: `BUY_PRODUCT:${primaryProduct.skuId ?? primaryProduct.productId ?? 'PRODUCT'}`,
      url: actionUrl,
    });
  }

  if (buttons.length === 0) {
    buttons.push({
      id: 'check_other_size',
      label: '📍 Tìm Showroom & kiểm tra tồn kho',
      actionType: 'CHECK_OTHER_SIZE',
      payload: 'CHECK_SHOWROOM_AVAILABILITY',
      url: null,
    });
  }

  const title = primaryShowroom
    ? `Showroom ${primaryShowroom.warehouseName}`
    : primaryProduct
      ? truncateClean(primaryProduct.productName, 60)
      : 'Hỗ trợ tư vấn TryVibe (DM 48h)';

  const subtitleParts: string[] = [];
  if (primaryShowroom?.streetAddress) {
    subtitleParts.push(primaryShowroom.streetAddress);
  }
  if (primaryShowroom && primaryShowroom.availableQty > 0) {
    subtitleParts.push(`Còn ${primaryShowroom.availableQty} sp`);
  }
  if (primaryProduct?.priceVnd != null) {
    subtitleParts.push(formatVndDeterministic(primaryProduct.priceVnd));
  }

  return {
    cardType: 'QA_BUTTON_CARD',
    windowHours: TIKTOK_BUSINESS_DM_WINDOW_HOURS,
    withinWindow: true,
    title,
    subtitle: truncateClean(
      subtitleParts.join(' • ') ||
        'Chọn thao tác nhanh bên dưới để giữ hàng 0₫ hoặc xem chi nhánh gần nhất.',
      140,
    ),
    buttons: buttons.slice(0, 3),
  };
}

function buildConciseFacebookPublicComment(
  rawPublicText: string,
  hasPrivateReplyContext: boolean,
): {
  publicCommentReply: string;
  strippedExternalLinksCount: number;
  wasModified: boolean;
} {
  const sanitized = stripExternalUrlsForMarketplace(rawPublicText, {
    stripUrls: true,
    stripRelativeShortlinks: true,
    stripPhones: false,
  });

  const singleLine = sanitized.sanitizedText
    .replace(/\s*\n+\s*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();

  const alreadyMentionsInbox =
    /(?:inbox|messenger|hộp\s+thư|hop\s+thu|nhắn\s+riêng|nhan\s+rieng|tin\s+nhắn\s+chờ|tin\s+nhan\s+cho)/iu.test(
      singleLine,
    );

  const inboxNudge =
    'TryVibe đã gửi chi tiết mẫu và tồn kho Showroom vào hộp thư Messenger cho mình rồi ạ!';

  let reply = singleLine;
  if (!reply) {
    reply = hasPrivateReplyContext
      ? `Dạ chào mình ạ! ${inboxNudge}`
      : 'Dạ TryVibe cảm ơn mình đã quan tâm ạ!';
  } else if (hasPrivateReplyContext && !alreadyMentionsInbox) {
    const separator = /[.!?]$/.test(reply) ? ' ' : '. ';
    const combined = `${reply}${separator}${inboxNudge}`;
    reply =
      combined.length <= MAX_FACEBOOK_PUBLIC_COMMENT_LENGTH
        ? combined
        : `${truncateClean(reply, MAX_FACEBOOK_PUBLIC_COMMENT_LENGTH - inboxNudge.length - 2)} ${inboxNudge}`;
  } else if (reply.length > MAX_FACEBOOK_PUBLIC_COMMENT_LENGTH) {
    reply = truncateClean(reply, MAX_FACEBOOK_PUBLIC_COMMENT_LENGTH);
  }

  return {
    publicCommentReply: reply,
    strippedExternalLinksCount: sanitized.strippedExternalLinksCount,
    wasModified: sanitized.wasModified || reply !== rawPublicText.trim(),
  };
}

function joinNonEmptySections(sections: ReadonlyArray<string>): string {
  return sections
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .join('\n');
}

/**
 * Phase 4A (v10.0 UPG-03) — Unified 7-Channel O2O `ChannelResponseFormatter`:
 * Deterministic, `0 MB VRAM`, `< 1 ms` CPU channel adapter covering all 6 O2O
 * interaction fronts (`WEB_STOREFRONT`, `ZALO_OA`, `FACEBOOK_MESSENGER`,
 * `FACEBOOK_COMMENT`, `TIKTOK_SHOP`, `TIKTOK_BUSINESS_DM`) plus `SHOPEE_SHOP`.
 */
export function formatO2OResponseForChannel(
  input: FormatO2OResponseInput,
): O2OChannelFormattedResponse {
  const channel = normalizeO2OInteractionChannel(
    input.channel,
    O2OInteractionChannel.WEB_STOREFRONT,
  );
  const policy = getO2OChannelPolicyMeta(channel);
  const isExplicitProductQuery = resolveExplicitProductQueryGate(input);

  const normalizedVisibility =
    typeof input.visibility === 'string'
      ? input.visibility.trim().toUpperCase()
      : ChatMessageVisibility.PUBLIC;

  // 1. INTERNAL_WHISPER Hard Isolation (0% risk of internal whisper leaking)
  if (normalizedVisibility === ChatMessageVisibility.INTERNAL_WHISPER) {
    return {
      channel,
      policy,
      allowedToDeliver: false,
      deliveryStatus: OutboundDeliveryStatus.BLOCKED_POLICY,
      blockReason: 'INTERNAL_WHISPER_ISOLATED',
      formattedText: '',
      publicCommentReply: null,
      formattedShowroomsSummary: '',
      formattedProductCardsSummary: '',
      showroomCards: [],
      productCards: [],
      tiktokProductCards: [],
      messengerCarousel: [],
      privateReplyPayload: null,
      tiktokQaButtonCard: null,
      isExplicitProductQuery,
      policySanitized: true,
      strippedExternalLinksCount: 0,
      removedUrlCount: 0,
      removedPhoneCount: 0,
      policyViolationsStripped: ['INTERNAL_WHISPER_ISOLATED'],
      withinReplyWindow: false,
      windowExpiredRequiresTemplate: false,
      remainingWindowSeconds: null,
    };
  }

  const rawText =
    typeof input.text === 'string' ? input.text : String(input.text ?? '');
  const effectiveNow =
    input.now instanceof Date && Number.isFinite(input.now.getTime())
      ? input.now
      : new Date();

  const remainingWindowSeconds = computeRemainingReplyWindowSecondsGeneric(
    channel === O2OInteractionChannel.WEB_STOREFRONT,
    input.replyWindowExpiresAt,
    effectiveNow,
  );
  const withinReplyWindow =
    remainingWindowSeconds === null || remainingWindowSeconds > 0;

  const isStrictMarketplace =
    policy.forbidExternalUrls ||
    channel === O2OInteractionChannel.TIKTOK_SHOP ||
    channel === O2OInteractionChannel.SHOPEE_SHOP;

  const maxCards =
    typeof input.maxCards === 'number' &&
    Number.isFinite(input.maxCards) &&
    input.maxCards > 0
      ? Math.floor(input.maxCards)
      : MAX_PLATFORM_PRODUCT_CARDS_SUMMARY;

  const inputShowrooms = collectInputShowrooms(input);
  const mergedProducts = mergeProductsAndChannelListings(
    input.products,
    input.channelListings,
  );

  const policyViolationsStripped: string[] = [];

  // 2. Build showrooms & products with channel-compliant URL policy
  const showroomsBuilt = buildShowroomCardsAndSummary(
    inputShowrooms,
    policy,
    isStrictMarketplace,
  );
  const productsBuilt = buildProductCardsAndArtifacts(
    mergedProducts,
    channel,
    policy,
    isStrictMarketplace,
    isExplicitProductQuery,
    input.storefrontBaseUrl,
    maxCards,
  );

  // 3. Channel-specific transformation across all 7 O2OInteractionChannel values
  if (isStrictMarketplace) {
    const sanitizedText = stripExternalUrlsForMarketplace(rawText, {
      stripUrls: true,
      stripRelativeShortlinks: true,
      stripPhones: true,
    });

    const totalStrippedExternalLinks =
      sanitizedText.strippedExternalLinksCount +
      showroomsBuilt.strippedMapsCount +
      productsBuilt.strippedProductLinkCount;
    const totalRemovedPhones =
      sanitizedText.removedPhoneCount +
      showroomsBuilt.strippedPhoneCount +
      productsBuilt.strippedPhoneCount;

    if (totalStrippedExternalLinks > 0) {
      policyViolationsStripped.push(
        `EXTERNAL_URL_STRIPPED:${totalStrippedExternalLinks}`,
      );
    }
    if (showroomsBuilt.strippedMapsCount > 0) {
      policyViolationsStripped.push(
        `GOOGLE_MAPS_URL_STRIPPED:${showroomsBuilt.strippedMapsCount}`,
      );
    }
    if (totalRemovedPhones > 0) {
      policyViolationsStripped.push(
        `PHONE_NUMBER_STRIPPED:${totalRemovedPhones}`,
      );
    }

    const formattedText = joinNonEmptySections([
      sanitizedText.sanitizedText,
      showroomsBuilt.summary,
      productsBuilt.summary,
    ]);

    const policySanitized =
      totalStrippedExternalLinks > 0 ||
      totalRemovedPhones > 0 ||
      sanitizedText.wasModified;

    return {
      channel,
      policy,
      allowedToDeliver: withinReplyWindow,
      deliveryStatus: withinReplyWindow
        ? OutboundDeliveryStatus.DELIVERED
        : OutboundDeliveryStatus.EXPIRED_24H_WINDOW,
      blockReason: withinReplyWindow ? null : 'REPLY_WINDOW_EXPIRED',
      formattedText,
      publicCommentReply: null,
      formattedShowroomsSummary: showroomsBuilt.summary,
      formattedProductCardsSummary: productsBuilt.summary,
      showroomCards: showroomsBuilt.cards,
      productCards: productsBuilt.productCards,
      tiktokProductCards: productsBuilt.tiktokProductCards,
      messengerCarousel: [],
      privateReplyPayload: null,
      tiktokQaButtonCard: null,
      isExplicitProductQuery,
      policySanitized,
      strippedExternalLinksCount: totalStrippedExternalLinks,
      removedUrlCount: sanitizedText.removedUrlCount,
      removedPhoneCount: totalRemovedPhones,
      policyViolationsStripped,
      withinReplyWindow,
      windowExpiredRequiresTemplate: !withinReplyWindow,
      remainingWindowSeconds,
    };
  }

  if (channel === O2OInteractionChannel.FACEBOOK_COMMENT) {
    const primaryProduct = isExplicitProductQuery
      ? (productsBuilt.productCards[0] ?? null)
      : null;

    const privateReplyCarousel =
      isExplicitProductQuery && withinReplyWindow
        ? buildMessengerCarouselElements(
            productsBuilt.productCards,
            showroomsBuilt.cards,
            input.storefrontBaseUrl,
            maxCards,
          )
        : [];

    const hasPrivateReplyContext =
      withinReplyWindow &&
      (Boolean(primaryProduct) ||
        showroomsBuilt.cards.length > 0 ||
        Boolean(input.commentId));

    const publicSource =
      typeof input.publicCommentText === 'string' &&
      input.publicCommentText.trim().length > 0
        ? input.publicCommentText
        : rawText;

    const publicBuilt = buildConciseFacebookPublicComment(
      publicSource,
      hasPrivateReplyContext,
    );

    if (publicBuilt.strippedExternalLinksCount > 0) {
      policyViolationsStripped.push(
        `PUBLIC_COMMENT_URL_STRIPPED:${publicBuilt.strippedExternalLinksCount}`,
      );
    }

    const privateReplyExpiresIso =
      input.replyWindowExpiresAt instanceof Date
        ? input.replyWindowExpiresAt.toISOString()
        : typeof input.replyWindowExpiresAt === 'string' &&
            input.replyWindowExpiresAt.trim().length > 0 &&
            Number.isFinite(new Date(input.replyWindowExpiresAt).getTime())
          ? new Date(input.replyWindowExpiresAt).toISOString()
          : new Date(
              effectiveNow.getTime() +
                FACEBOOK_COMMENT_PRIVATE_REPLY_WINDOW_HOURS * 3600 * 1000,
            ).toISOString();

    const privateReplyMessageText = joinNonEmptySections([
      rawText.trim(),
      showroomsBuilt.summary,
      productsBuilt.summary,
    ]);

    const privateReplyPayload: FacebookCommentPrivateReplyPayload | null =
      withinReplyWindow
        ? {
            channel: O2OInteractionChannel.FACEBOOK_MESSENGER,
            sourceChannel: O2OInteractionChannel.FACEBOOK_COMMENT,
            commentId: input.commentId?.trim() || null,
            postId: input.postId?.trim() || null,
            recipientId: input.recipientId?.trim() || null,
            windowHours: FACEBOOK_COMMENT_PRIVATE_REPLY_WINDOW_HOURS,
            windowExpiresAt: privateReplyExpiresIso,
            withinWindow: true,
            messageText: privateReplyMessageText,
            productId: primaryProduct?.productId ?? null,
            skuId: primaryProduct?.skuId ?? null,
            skuCode: primaryProduct?.skuCode ?? null,
            productName: primaryProduct?.productName ?? null,
            productContext: primaryProduct
              ? {
                  productId: primaryProduct.productId,
                  variantId: primaryProduct.variantId,
                  skuId: primaryProduct.skuId,
                  skuCode: primaryProduct.skuCode,
                  productName: primaryProduct.productName,
                  colorName: primaryProduct.colorName,
                  sizeCode: primaryProduct.sizeCode,
                  priceVnd: primaryProduct.priceVnd,
                  shortlinkUrl: primaryProduct.shortlinkUrl,
                }
              : null,
            messengerCarousel: privateReplyCarousel,
            showroomCards: showroomsBuilt.cards,
          }
        : null;

    return {
      channel,
      policy,
      allowedToDeliver: withinReplyWindow,
      deliveryStatus: withinReplyWindow
        ? OutboundDeliveryStatus.DELIVERED
        : OutboundDeliveryStatus.EXPIRED_24H_WINDOW,
      blockReason: withinReplyWindow ? null : 'REPLY_WINDOW_EXPIRED',
      formattedText: publicBuilt.publicCommentReply,
      publicCommentReply: publicBuilt.publicCommentReply,
      formattedShowroomsSummary: showroomsBuilt.summary,
      formattedProductCardsSummary: productsBuilt.summary,
      showroomCards: showroomsBuilt.cards,
      productCards: productsBuilt.productCards,
      tiktokProductCards: [],
      messengerCarousel: [],
      privateReplyPayload,
      tiktokQaButtonCard: null,
      isExplicitProductQuery,
      policySanitized: publicBuilt.strippedExternalLinksCount > 0,
      strippedExternalLinksCount: publicBuilt.strippedExternalLinksCount,
      removedUrlCount: publicBuilt.strippedExternalLinksCount,
      removedPhoneCount: 0,
      policyViolationsStripped,
      withinReplyWindow,
      windowExpiredRequiresTemplate: !withinReplyWindow,
      remainingWindowSeconds,
    };
  }

  if (channel === O2OInteractionChannel.FACEBOOK_MESSENGER) {
    const messengerCarousel =
      withinReplyWindow && isExplicitProductQuery
        ? buildMessengerCarouselElements(
            productsBuilt.productCards,
            showroomsBuilt.cards,
            input.storefrontBaseUrl,
            maxCards,
          )
        : [];

    const formattedText = joinNonEmptySections([
      rawText.trim(),
      showroomsBuilt.summary,
      productsBuilt.summary,
    ]);

    return {
      channel,
      policy,
      allowedToDeliver: withinReplyWindow,
      deliveryStatus: withinReplyWindow
        ? OutboundDeliveryStatus.DELIVERED
        : OutboundDeliveryStatus.EXPIRED_24H_WINDOW,
      blockReason: withinReplyWindow ? null : 'REPLY_WINDOW_EXPIRED',
      formattedText,
      publicCommentReply: null,
      formattedShowroomsSummary: showroomsBuilt.summary,
      formattedProductCardsSummary: productsBuilt.summary,
      showroomCards: showroomsBuilt.cards,
      productCards: productsBuilt.productCards,
      tiktokProductCards: [],
      messengerCarousel,
      privateReplyPayload: null,
      tiktokQaButtonCard: null,
      isExplicitProductQuery,
      policySanitized: false,
      strippedExternalLinksCount: 0,
      removedUrlCount: 0,
      removedPhoneCount: 0,
      policyViolationsStripped,
      withinReplyWindow,
      windowExpiredRequiresTemplate: !withinReplyWindow,
      remainingWindowSeconds,
    };
  }

  if (channel === O2OInteractionChannel.TIKTOK_BUSINESS_DM) {
    const tiktokQaButtonCard = withinReplyWindow
      ? buildTikTokQaButtonCard(
          productsBuilt.productCards,
          showroomsBuilt.cards,
          isExplicitProductQuery,
          input.storefrontBaseUrl,
        )
      : null;

    const formattedText = joinNonEmptySections([
      rawText.trim(),
      showroomsBuilt.summary,
      productsBuilt.summary,
    ]);

    return {
      channel,
      policy,
      allowedToDeliver: withinReplyWindow,
      deliveryStatus: withinReplyWindow
        ? OutboundDeliveryStatus.DELIVERED
        : OutboundDeliveryStatus.EXPIRED_24H_WINDOW,
      blockReason: withinReplyWindow ? null : 'REPLY_WINDOW_EXPIRED',
      formattedText,
      publicCommentReply: null,
      formattedShowroomsSummary: showroomsBuilt.summary,
      formattedProductCardsSummary: productsBuilt.summary,
      showroomCards: showroomsBuilt.cards,
      productCards: productsBuilt.productCards,
      tiktokProductCards: [],
      messengerCarousel: [],
      privateReplyPayload: null,
      tiktokQaButtonCard,
      isExplicitProductQuery,
      policySanitized: false,
      strippedExternalLinksCount: 0,
      removedUrlCount: 0,
      removedPhoneCount: 0,
      policyViolationsStripped,
      withinReplyWindow,
      windowExpiredRequiresTemplate: !withinReplyWindow,
      remainingWindowSeconds,
    };
  }

  if (channel === O2OInteractionChannel.ZALO_OA) {
    const formattedText = joinNonEmptySections([
      rawText.trim(),
      showroomsBuilt.summary,
      productsBuilt.summary,
    ]);

    return {
      channel,
      policy,
      allowedToDeliver: withinReplyWindow,
      deliveryStatus: withinReplyWindow
        ? OutboundDeliveryStatus.DELIVERED
        : OutboundDeliveryStatus.EXPIRED_24H_WINDOW,
      blockReason: withinReplyWindow ? null : 'REPLY_WINDOW_EXPIRED',
      formattedText,
      publicCommentReply: null,
      formattedShowroomsSummary: showroomsBuilt.summary,
      formattedProductCardsSummary: productsBuilt.summary,
      showroomCards: showroomsBuilt.cards,
      productCards: productsBuilt.productCards,
      tiktokProductCards: [],
      messengerCarousel: [],
      privateReplyPayload: null,
      tiktokQaButtonCard: null,
      isExplicitProductQuery,
      policySanitized: false,
      strippedExternalLinksCount: 0,
      removedUrlCount: 0,
      removedPhoneCount: 0,
      policyViolationsStripped,
      withinReplyWindow,
      windowExpiredRequiresTemplate: !withinReplyWindow,
      remainingWindowSeconds,
    };
  }

  // WEB_STOREFRONT: rich native `showroomCards` (Google Maps) + `productCards` (Shortlink `/go/<code>`),
  // clean conversational text without duplicating walls of raw URLs inside the React chat bubble.
  const webFormattedText =
    rawText.trim() ||
    joinNonEmptySections([showroomsBuilt.summary, productsBuilt.summary]);

  return {
    channel: O2OInteractionChannel.WEB_STOREFRONT,
    policy,
    allowedToDeliver: true,
    deliveryStatus: OutboundDeliveryStatus.DELIVERED,
    blockReason: null,
    formattedText: webFormattedText,
    publicCommentReply: null,
    formattedShowroomsSummary: showroomsBuilt.summary,
    formattedProductCardsSummary: productsBuilt.summary,
    showroomCards: showroomsBuilt.cards,
    productCards: productsBuilt.productCards,
    tiktokProductCards: [],
    messengerCarousel: [],
    privateReplyPayload: null,
    tiktokQaButtonCard: null,
    isExplicitProductQuery,
    policySanitized: false,
    strippedExternalLinksCount: 0,
    removedUrlCount: 0,
    removedPhoneCount: 0,
    policyViolationsStripped,
    withinReplyWindow: true,
    windowExpiredRequiresTemplate: false,
    remainingWindowSeconds: null,
  };
}
