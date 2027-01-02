import {
  BRAND_IDENTITY,
  ChatComplaintCategory,
  DEFAULT_SHOWROOM_OPENING_HOURS_VI,
  DEFAULT_SHOWROOM_STOCK_DISCLAIMER_VI,
  ErrorCode,
  O2OInteractionChannel,
  ShowroomAvailabilityResultSchema,
  SizeExchangeFitDirection,
  asRecord,
  foldVietnamese,
  type ChatAmbientViewingProduct,
  type InStoreReservationResponse,
  type ProductSpuDto,
  type QuickSizeExchangeSubmitResponse,
  type ShowroomAvailabilityResult,
  type ShowroomAvailableSkuOption,
  type ShowroomStockBranch,
} from '@atelier/contracts';
import type { ApiFetchResult } from '@/lib/api-client';

export interface OrderConfirmationCardItem {
  skuId?: string | null;
  skuCode: string;
  productName: string;
  colorName: string;
  sizeCode: string;
  qty: number;
  unitPriceVnd: number;
  imageUrl?: string | null;
}

export interface OrderConfirmationCardData {
  orderId?: string | null;
  orderCode: string;
  orderType: 'RESERVE_IN_STORE' | 'STANDARD_ORDER';
  statusLabelVi: string;
  paymentMethodLabelVi: string;
  customerName?: string | null;
  maskedCustomerPhone?: string | null;
  pickupWarehouseCode?: string | null;
  pickupWarehouseName?: string | null;
  pickupAddressVi?: string | null;
  googleMapsUrl?: string | null;
  items: OrderConfirmationCardItem[];
  totalAmountVnd: number;
  depositRequiredVnd: number;
  holdHours?: number | null;
  reservationExpiresAt?: string | null;
  lookupUrl?: string | null;
  receiptCode?: string | null;
  createdAt?: string | null;
}

export const FRIENDLY_ATTACHMENT_TIMEOUT_MESSAGE_VI =
  'Hệ thống kiểm tra ảnh đang bận, Quý khách vui lòng thử lại sau vài giây hoặc nhắn trực tiếp mã đơn hàng (VD: ORD-...) để TryVibe AI hỗ trợ ngay nhé.';

const TIMEOUT_ERROR_MESSAGE_RE =
  /downstream service timed out|aborterror|the operation was aborted|signal timed out|request timed out|gateway time[- ]?out|timed out|timeout exceeded|etimedout|econnaborted/i;
const TIMEOUT_ERROR_CODE_RE =
  /timeout|timed_out|abort_err|aborted|econnaborted|etimedout|gateway_timeout/i;

function isStorefrontChatTimeoutError(input: {
  message?: string | null;
  status?: number | null;
  code?: string | null;
}): boolean {
  if (input.status === 504 || input.status === 408) {
    return true;
  }
  if (
    typeof input.code === 'string' &&
    TIMEOUT_ERROR_CODE_RE.test(input.code.trim())
  ) {
    return true;
  }
  if (
    typeof input.message === 'string' &&
    TIMEOUT_ERROR_MESSAGE_RE.test(input.message)
  ) {
    return true;
  }
  return false;
}

export function normalizeStorefrontChatErrorMessage(
  rawMessage: string | null | undefined,
  options?: {
    status?: number | null;
    code?: string | null;
    fallback?: string;
  },
): string {
  if (
    isStorefrontChatTimeoutError({
      message: rawMessage,
      status: options?.status,
      code: options?.code,
    })
  ) {
    return FRIENDLY_ATTACHMENT_TIMEOUT_MESSAGE_VI;
  }

  const trimmed = typeof rawMessage === 'string' ? rawMessage.trim() : '';
  if (trimmed.length > 0) {
    return trimmed;
  }

  return (
    options?.fallback ??
    'Không thể xử lý yêu cầu lúc này. Quý khách vui lòng thử lại sau giây lát.'
  );
}

export function pickStr(
  rec: Record<string, unknown>,
  ...keys: string[]
): string | null {
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return null;
}

export function pickNum(
  rec: Record<string, unknown>,
  ...keys: string[]
): number | null {
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === 'number' && Number.isFinite(val)) {
      return val;
    }
    if (typeof val === 'string' && val.trim().length > 0) {
      const parsed = Number(val);
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
  }
  return null;
}

const SIZE_FIT_TRYON_QUERY_RE =
  /(?:^|[^a-z0-9])(?:size|kich\s*co|bang\s*size|so\s*do|thong\s*so|chieu\s*cao|can\s*nang|vong\s*(?:nguc|eo|mong|lung)|dai\s*chan|vua\s*(?:khong|ko|k|voi)|mac\s*(?:vua|co|size|rong|chat|om)|om\s*vua|phom|form|f[1-5]|chat\s*khong|rong\s*khong|bi\s*(?:chat|rong|ngan|dai)|dai\s*(?:ao|quan)|thu\s*do|try[\s-]*on|vton|doi\s*size)(?:$|[^a-z0-9])|(?:^|[^a-z0-9])(?:1m\d{1,2}|\d{3}\s*cm|\d{2,3}\s*kg)(?:$|[^a-z0-9])/;

const AMBIENT_VIEWING_PRODUCT_REFERENCE_RE =
  /(?:^|[^a-z0-9])(?:(?:mau|san\s*pham|thiet\s*ke|trang\s*phuc|ao|polo|henley|quan|jean|kaki|short|giay|dep|nuoc\s*hoa|balo|tui|vi|that\s*lung|non|boxer|tat|blazer|khoac|so\s*mi|bo|set|chai|doi|chiec|mon|item)\s+dang\s+xem|(?:mau|san\s*pham|thiet\s*ke|trang\s*phuc|ao|polo|henley|quan|jean|kaki|short|giay|dep|nuoc\s*hoa|balo|tui|vi|that\s*lung|non|boxer|tat|blazer|khoac|so\s*mi|bo|set|chai|doi|chiec|mon|item)\s+nay|dang\s+xem\s+tren\s+trang)(?:$|[^a-z0-9])/;

/**
 * Returns true ONLY when the customer's message explicitly asks about size,
 * fit, body measurements, or virtual try-on. Greetings like "chào bạn" return false.
 */
export function isSizeFitOrTryOnQuery(messageText: string): boolean {
  const folded = foldVietnamese(messageText);
  if (!folded) return false;
  return SIZE_FIT_TRYON_QUERY_RE.test(folded);
}

/**
 * Returns true ONLY when the customer explicitly references the currently viewed
 * PDP product (e.g. "mẫu này", "mẫu đang xem", "áo này", "quần này", "đôi này", "chai này", "sản phẩm đang xem").
 * Ordinary greetings, store policy FAQs, general searches, and order/RMA messages return false.
 */
export function doesMessageReferenceAmbientProduct(
  messageText: string | null | undefined,
): boolean {
  if (typeof messageText !== 'string') return false;
  const folded = foldVietnamese(messageText);
  if (!folded) return false;
  return AMBIENT_VIEWING_PRODUCT_REFERENCE_RE.test(folded);
}

/**
 * Gate deciding whether passive `ambientViewingProduct` from `window.location.pathname`
 * may be sent on a Storefront chat message turn.
 */
export function shouldSendAmbientViewingProduct(
  messageText: string | null | undefined,
  explicitProductAction?: boolean,
): boolean {
  if (explicitProductAction === true) {
    return true;
  }
  return doesMessageReferenceAmbientProduct(messageText);
}

/**
 * Extracts passive page product context from Storefront PDP path (`/san-pham/<slug>`)
 * without ever mutating or polluting the customer's message text.
 */
export function resolveAmbientViewingProductFromPathname(
  pathname: string | null | undefined,
  catalogBySlug: ReadonlyMap<string, ProductSpuDto>,
): ChatAmbientViewingProduct | null {
  if (typeof pathname !== 'string') return null;
  const match = pathname.trim().match(/^\/san-pham\/([^/?#]+)(?:\/|$)/i);
  if (!match?.[1]) return null;

  let slug = match[1].trim();
  try {
    slug = decodeURIComponent(slug).trim();
  } catch {
    // Keep raw segment if malformed URI escape
  }
  if (!slug) return null;

  const matched = catalogBySlug.get(slug);
  if (matched) {
    return {
      productId: matched.id,
      slug: matched.slug,
      name: matched.name,
      category:
        matched.categoryName ||
        matched.categorySlug ||
        matched.tryonGarmentCategory ||
        null,
    };
  }

  return {
    slug,
  };
}

export interface BuildStorefrontChatMessagePayloadInput {
  message: string;
  savedBodyProfile?: Record<string, unknown> | null;
  ambientViewingProduct?: ChatAmbientViewingProduct | null;
  explicitProductAction?: boolean;
  guestOrderToken?: string | null;
  complaintCategory?: ChatComplaintCategory;
  orderCode?: string;
}

export interface StorefrontChatMessageRequestPayload {
  message: string;
  bodyProfile?: Record<string, unknown>;
  savedBodyProfile?: Record<string, unknown> | null;
  ambientViewingProduct?: ChatAmbientViewingProduct | null;
  guestOrderToken?: string | null;
  complaintCategory?: ChatComplaintCategory;
  orderCode?: string;
}

/**
 * Just-in-Time payload builder:
 * - Always keeps `message` untouched (never injects profile/product text into greetings).
 * - Sends saved profile via dedicated `savedBodyProfile`.
 * - Populates legacy `bodyProfile` ONLY when the message explicitly asks about size/fit/try-on.
 * - Sends `ambientViewingProduct` ONLY when the user explicitly references the current
 *   product ("mẫu này", "mẫu đang xem", "áo này", "quần này", "đôi này", "sản phẩm đang xem")
 *   or opened chat via an explicit PDP product action button (`explicitProductAction: true`).
 */
export function buildStorefrontChatMessagePayload(
  input: BuildStorefrontChatMessagePayloadInput,
): StorefrontChatMessageRequestPayload {
  const cleanMessage = input.message.trim();
  const hasSavedProfile = Boolean(
    input.savedBodyProfile && Object.keys(input.savedBodyProfile).length > 0,
  );
  const shouldPopulateLegacyBodyProfile =
    hasSavedProfile && isSizeFitOrTryOnQuery(cleanMessage);
  const allowAmbientProduct = shouldSendAmbientViewingProduct(
    cleanMessage,
    input.explicitProductAction,
  );

  const normalizedAmbientProduct: ChatAmbientViewingProduct | null =
    allowAmbientProduct &&
    input.ambientViewingProduct &&
    (input.ambientViewingProduct.slug?.trim() ||
      input.ambientViewingProduct.productId?.trim() ||
      input.ambientViewingProduct.name?.trim())
      ? {
          ...(input.ambientViewingProduct.productId?.trim()
            ? { productId: input.ambientViewingProduct.productId.trim() }
            : {}),
          ...(input.ambientViewingProduct.slug?.trim()
            ? { slug: input.ambientViewingProduct.slug.trim() }
            : {}),
          ...(input.ambientViewingProduct.name?.trim()
            ? { name: input.ambientViewingProduct.name.trim() }
            : {}),
          ...(input.ambientViewingProduct.category?.trim()
            ? { category: input.ambientViewingProduct.category.trim() }
            : {}),
        }
      : null;

  return {
    message: cleanMessage,
    ...(input.guestOrderToken?.trim()
      ? { guestOrderToken: input.guestOrderToken.trim() }
      : {}),
    ...(input.complaintCategory
      ? { complaintCategory: input.complaintCategory }
      : {}),
    ...(input.orderCode?.trim()
      ? { orderCode: input.orderCode.trim().toUpperCase() }
      : {}),
    ...(hasSavedProfile ? { savedBodyProfile: input.savedBodyProfile } : {}),
    ...(shouldPopulateLegacyBodyProfile && input.savedBodyProfile
      ? { bodyProfile: input.savedBodyProfile }
      : {}),
    ...(normalizedAmbientProduct
      ? { ambientViewingProduct: normalizedAmbientProduct }
      : {}),
  };
}

const CUSTOMER_BANNED_TECH_JARGON_RE =
  /\b(?:qwen\S*|ollama|mcp|rag|hnsw|rma_request(?:ed)?|no_grounded_evidence|postgresql|pglite|sqlstate)\b/gi;

export function sanitizeCustomerFacingCopy(
  raw: string | null | undefined,
  fallbackVi: string,
): string {
  if (typeof raw !== 'string') return fallbackVi;
  const trimmed = raw.trim();
  if (!trimmed) return fallbackVi;
  if (CUSTOMER_BANNED_TECH_JARGON_RE.test(trimmed)) {
    CUSTOMER_BANNED_TECH_JARGON_RE.lastIndex = 0;
    return fallbackVi;
  }
  return trimmed;
}

export interface SubmitQuickSizeExchangeInput {
  orderCode: string;
  orderItemId: string;
  targetSkuId: string;
  targetSize: string;
  qty?: number;
  fitDirection?: SizeExchangeFitDirection;
  reasonNote?: string;
  sessionId?: string;
}

export interface SubmitQuickSizeExchangeResult
  extends ApiFetchResult<QuickSizeExchangeSubmitResponse> {
  authRequired: boolean;
  conflict: boolean;
  friendlyErrorVi: string | null;
}

export function interpretQuickSizeExchangeResponse(
  res: ApiFetchResult<QuickSizeExchangeSubmitResponse>,
): SubmitQuickSizeExchangeResult {
  if (res.ok && res.data) {
    return {
      ...res,
      authRequired: false,
      conflict: false,
      friendlyErrorVi: null,
    };
  }

  const rawCode = (res.error?.code ?? '').trim().toUpperCase();
  const isAuthRequired =
    res.status === 401 ||
    rawCode === 'AUTH_REQUIRED_FOR_SERVICE' ||
    rawCode === ErrorCode.UNAUTHORIZED;

  if (isAuthRequired) {
    const friendlyErrorVi = `Quý khách vui lòng đăng nhập tài khoản ${BRAND_IDENTITY.fullName} để xác nhận gửi yêu cầu đổi size ngay tại khung chat nhé.`;
    return {
      ...res,
      authRequired: true,
      conflict: false,
      friendlyErrorVi,
      error: {
        code: res.error?.code ?? ErrorCode.UNAUTHORIZED,
        message: friendlyErrorVi,
        ...(res.error?.details ? { details: res.error.details } : {}),
      },
    };
  }

  const isConflict = res.status === 409 || rawCode === ErrorCode.CONFLICT;
  if (isConflict) {
    const conflictFallback =
      'Sản phẩm này hiện đã có yêu cầu đổi/trả đang xử lý hoặc size vừa hết hàng. Quý khách vui lòng kiểm tra Chi tiết đơn hàng hoặc chọn màu/size khác nhé.';
    const friendlyErrorVi = sanitizeCustomerFacingCopy(
      res.error?.message,
      conflictFallback,
    );
    return {
      ...res,
      authRequired: false,
      conflict: true,
      friendlyErrorVi,
      error: {
        code: ErrorCode.CONFLICT,
        message: friendlyErrorVi,
        ...(res.error?.details ? { details: res.error.details } : {}),
      },
    };
  }

  const genericFallback =
    'Chưa thể tạo yêu cầu đổi size lúc này. Quý khách vui lòng thử lại sau giây lát hoặc nhờ chuyên viên CSKH hỗ trợ trực tiếp.';
  const normalized = normalizeStorefrontChatErrorMessage(res.error?.message, {
    status: res.status,
    code: res.error?.code,
    fallback: genericFallback,
  });
  const friendlyErrorVi = sanitizeCustomerFacingCopy(
    normalized,
    genericFallback,
  );
  return {
    ...res,
    authRequired: false,
    conflict: false,
    friendlyErrorVi,
    error: {
      code: res.error?.code ?? ErrorCode.INTERNAL_ERROR,
      message: friendlyErrorVi,
      ...(res.error?.details ? { details: res.error.details } : {}),
    },
  };
}

export function sanitizeSafeExternalHttpUrl(
  raw: string | null | undefined,
): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /[\r\n\0]/.test(trimmed)) {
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
    return parsed.toString();
  } catch {
    return null;
  }
}

export function sanitizeSafeRelativeOrderHref(
  raw: string | null | undefined,
): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\') ||
    /[\r\n\0]/.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

function normalizeShowroomAvailableSkuOption(
  raw: unknown,
): ShowroomAvailableSkuOption | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const skuId = pickStr(rec, 'skuId', 'sku_id', 'id');
  if (!skuId) return null;
  const availableQtyRaw = pickNum(rec, 'availableQty', 'available_qty', 'qty');
  const availableQty =
    availableQtyRaw !== null ? Math.max(0, Math.round(availableQtyRaw)) : 0;
  const skuCode = pickStr(rec, 'skuCode', 'sku_code');
  const variantId = pickStr(rec, 'variantId', 'variant_id');
  const colorName = pickStr(rec, 'colorName', 'color_name');
  const sizeCode = pickStr(rec, 'sizeCode', 'size_code', 'size');
  const eligible =
    typeof rec.eligibleForZeroVndHold === 'boolean'
      ? rec.eligibleForZeroVndHold
      : typeof rec.eligible_for_zero_vnd_hold === 'boolean'
        ? rec.eligible_for_zero_vnd_hold
        : availableQty >= 2;
  return {
    skuId,
    ...(skuCode ? { skuCode } : {}),
    ...(variantId !== null ? { variantId } : {}),
    ...(colorName !== null ? { colorName } : {}),
    ...(sizeCode !== null ? { sizeCode } : {}),
    availableQty,
    eligibleForZeroVndHold: eligible,
  };
}

function normalizeShowroomStockBranch(raw: unknown): ShowroomStockBranch | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const warehouseId = pickStr(rec, 'warehouseId', 'warehouse_id', 'id');
  const warehouseName = pickStr(
    rec,
    'warehouseName',
    'warehouse_name',
    'branchName',
    'name',
  );
  if (!warehouseId || !warehouseName) return null;
  const warehouseCode =
    pickStr(rec, 'warehouseCode', 'warehouse_code', 'code') ??
    warehouseId.slice(0, 12).toUpperCase();
  const provinceCity =
    pickStr(rec, 'provinceCity', 'province_city', 'province') ??
    'TP. Hồ Chí Minh';
  const districtName =
    pickStr(rec, 'districtName', 'district_name', 'district') ?? '';
  const streetAddress = pickStr(
    rec,
    'streetAddress',
    'street_address',
    'address',
    'pickupAddressVi',
  );
  const googleMapsUrl = sanitizeSafeExternalHttpUrl(
    pickStr(rec, 'googleMapsUrl', 'google_maps_url'),
  );
  const latitude = pickNum(rec, 'latitude', 'lat');
  const longitude = pickNum(rec, 'longitude', 'lng', 'lon');
  const openingHoursVi =
    pickStr(rec, 'openingHoursVi', 'opening_hours_vi') ??
    DEFAULT_SHOWROOM_OPENING_HOURS_VI;
  const distanceRaw = pickNum(rec, 'distanceKm', 'distance_km');
  const distanceKm =
    distanceRaw !== null && distanceRaw >= 0
      ? Math.round(distanceRaw * 100) / 100
      : null;
  const availableQtyRaw = pickNum(rec, 'availableQty', 'available_qty', 'qty');
  const availableQty =
    availableQtyRaw !== null ? Math.max(0, Math.round(availableQtyRaw)) : 0;
  const isRequestedArea =
    rec.isRequestedArea === true || rec.is_requested_area === true;
  const eligibleForZeroVndHold =
    typeof rec.eligibleForZeroVndHold === 'boolean'
      ? rec.eligibleForZeroVndHold
      : typeof rec.eligible_for_zero_vnd_hold === 'boolean'
        ? rec.eligible_for_zero_vnd_hold
        : availableQty >= 2;
  const rawSkus = rec.availableSkus ?? rec.available_skus;
  const availableSkus = Array.isArray(rawSkus)
    ? rawSkus
        .map((item) => normalizeShowroomAvailableSkuOption(item))
        .filter((item): item is ShowroomAvailableSkuOption => Boolean(item))
    : [];

  return {
    warehouseId,
    warehouseCode,
    warehouseName,
    provinceCity,
    districtName,
    streetAddress,
    googleMapsUrl,
    latitude:
      latitude !== null && latitude >= -90 && latitude <= 90 ? latitude : null,
    longitude:
      longitude !== null && longitude >= -180 && longitude <= 180
        ? longitude
        : null,
    openingHoursVi,
    distanceKm,
    availableQty,
    isRequestedArea,
    eligibleForZeroVndHold,
    availableSkus,
  };
}

export function normalizeShowroomAvailabilityResult(
  raw: unknown,
): ShowroomAvailabilityResult | null {
  const rec = asRecord(raw);
  if (!rec) return null;

  // Unwrap actionCard envelope if needed
  const cardType = pickStr(rec, 'type')?.toUpperCase();
  const payloadRec =
    (cardType === 'SHOWROOM_AVAILABILITY' ||
      cardType === 'SHOWROOM_AVAILABILITY_CARD') &&
    asRecord(rec.payload)
      ? asRecord(rec.payload)!
      : rec;

  const directParsed = ShowroomAvailabilityResultSchema.safeParse(payloadRec);
  if (directParsed.success) {
    return directParsed.data;
  }

  const requestedAreaMatch = normalizeShowroomStockBranch(
    payloadRec.requestedAreaMatch ?? payloadRec.requested_area_match,
  );
  const rawRequestedBranches =
    payloadRec.requestedAreaBranches ?? payloadRec.requested_area_branches;
  const requestedAreaBranches = Array.isArray(rawRequestedBranches)
    ? rawRequestedBranches
        .map((b) => normalizeShowroomStockBranch(b))
        .filter((b): b is ShowroomStockBranch => Boolean(b))
    : [];
  const rawFallbacks =
    payloadRec.nearestFallbacks ?? payloadRec.nearest_fallbacks;
  const nearestFallbacks = Array.isArray(rawFallbacks)
    ? rawFallbacks
        .map((b) => normalizeShowroomStockBranch(b))
        .filter((b): b is ShowroomStockBranch => Boolean(b))
        .slice(0, 5)
    : [];

  const hasExplicitAreaFlag =
    typeof payloadRec.requestedAreaHasStock === 'boolean' ||
    typeof payloadRec.requested_area_has_stock === 'boolean';
  if (
    !hasExplicitAreaFlag &&
    !requestedAreaMatch &&
    requestedAreaBranches.length === 0 &&
    nearestFallbacks.length === 0
  ) {
    return null;
  }

  const requestedAreaHasStock =
    typeof payloadRec.requestedAreaHasStock === 'boolean'
      ? payloadRec.requestedAreaHasStock
      : typeof payloadRec.requested_area_has_stock === 'boolean'
        ? payloadRec.requested_area_has_stock
        : Boolean(requestedAreaMatch || requestedAreaBranches.length > 0);

  const computedTotal = [
    ...(requestedAreaMatch ? [requestedAreaMatch] : []),
    ...requestedAreaBranches,
    ...nearestFallbacks,
  ].reduce((acc, b) => acc + b.availableQty, 0);
  const totalRaw = pickNum(
    payloadRec,
    'totalAvailableAcrossShowrooms',
    'total_available_across_showrooms',
  );

  const candidate = {
    productId: pickStr(payloadRec, 'productId', 'product_id'),
    variantId: pickStr(payloadRec, 'variantId', 'variant_id'),
    skuId: pickStr(payloadRec, 'skuId', 'sku_id'),
    productName: pickStr(payloadRec, 'productName', 'product_name'),
    requestedProvince: pickStr(
      payloadRec,
      'requestedProvince',
      'requested_province',
    ),
    requestedDistrict: pickStr(
      payloadRec,
      'requestedDistrict',
      'requested_district',
    ),
    requestedAreaHasStock,
    requestedAreaMatch,
    requestedAreaBranches,
    nearestFallbacks,
    totalAvailableAcrossShowrooms:
      totalRaw !== null ? Math.max(0, Math.round(totalRaw)) : computedTotal,
    channel:
      pickStr(payloadRec, 'channel') ?? O2OInteractionChannel.WEB_STOREFRONT,
    googleMapsLinksStripped:
      payloadRec.googleMapsLinksStripped === true ||
      payloadRec.google_maps_links_stripped === true,
    disclaimerVi:
      pickStr(payloadRec, 'disclaimerVi', 'disclaimer_vi') ??
      DEFAULT_SHOWROOM_STOCK_DISCLAIMER_VI,
    checkedAt:
      pickStr(payloadRec, 'checkedAt', 'checked_at') ??
      new Date().toISOString(),
  };

  const parsed = ShowroomAvailabilityResultSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export function normalizeOrderConfirmationCard(
  raw: unknown,
): OrderConfirmationCardData | null {
  const rec = asRecord(raw);
  if (!rec) return null;

  const cardType = pickStr(rec, 'type')?.toUpperCase();
  const payloadRec =
    (cardType === 'ORDER_CONFIRMATION' ||
      cardType === 'ORDER_CONFIRMATION_CARD') &&
    asRecord(rec.payload)
      ? asRecord(rec.payload)!
      : rec;

  const orderCode = pickStr(payloadRec, 'orderCode', 'order_code');
  if (!orderCode) return null;

  const rawItems = payloadRec.items;
  const items: OrderConfirmationCardItem[] = Array.isArray(rawItems)
    ? rawItems
        .map((itemRaw): OrderConfirmationCardItem | null => {
          const itemRec = asRecord(itemRaw);
          if (!itemRec) return null;
          const productName = pickStr(
            itemRec,
            'productName',
            'product_name',
            'name',
          );
          if (!productName) return null;
          const skuCode =
            pickStr(itemRec, 'skuCode', 'sku_code', 'skuId', 'sku_id') ??
            'SKU';
          const qtyRaw = pickNum(itemRec, 'qty', 'quantity');
          const unitPriceRaw = pickNum(
            itemRec,
            'unitPriceVnd',
            'unit_price_vnd',
            'priceVnd',
          );
          return {
            skuId: pickStr(itemRec, 'skuId', 'sku_id'),
            skuCode,
            productName,
            colorName:
              pickStr(itemRec, 'colorName', 'color_name') ?? 'Mặc định',
            sizeCode: pickStr(itemRec, 'sizeCode', 'size_code', 'size') ?? 'M',
            qty: qtyRaw !== null && qtyRaw >= 1 ? Math.round(qtyRaw) : 1,
            unitPriceVnd:
              unitPriceRaw !== null && unitPriceRaw >= 0
                ? Math.round(unitPriceRaw)
                : 0,
            imageUrl: pickStr(itemRec, 'imageUrl', 'image_url'),
          };
        })
        .filter((item): item is OrderConfirmationCardItem => Boolean(item))
    : [];

  const rawOrderType = pickStr(
    payloadRec,
    'orderType',
    'order_type',
    'paymentMethod',
    'payment_method',
  )?.toUpperCase();
  const orderType: 'RESERVE_IN_STORE' | 'STANDARD_ORDER' =
    rawOrderType === 'RESERVE_IN_STORE' ||
    orderCode.toUpperCase().startsWith('ORD-RSV')
      ? 'RESERVE_IN_STORE'
      : 'STANDARD_ORDER';

  const computedItemsTotal = items.reduce(
    (sum, item) => sum + item.unitPriceVnd * item.qty,
    0,
  );
  const totalRaw = pickNum(
    payloadRec,
    'totalAmountVnd',
    'total_amount_vnd',
    'estimatedTotalVnd',
    'estimated_total_vnd',
    'grandTotalVnd',
    'grand_total_vnd',
  );
  const depositRaw = pickNum(
    payloadRec,
    'depositRequiredVnd',
    'deposit_required_vnd',
  );

  const receiptCode = pickStr(
    payloadRec,
    'receiptCode',
    'receipt_code',
    'receiptToken',
    'receipt_token',
    'receiptNumber',
    'receipt_number',
  );

  const lookupUrl =
    sanitizeSafeRelativeOrderHref(
      pickStr(payloadRec, 'lookupUrl', 'lookup_url', 'trackingUrl'),
    ) ?? `/tra-cuu-don-hang?code=${encodeURIComponent(orderCode)}`;

  return {
    orderId: pickStr(payloadRec, 'orderId', 'order_id'),
    orderCode,
    orderType,
    statusLabelVi:
      pickStr(payloadRec, 'statusLabelVi', 'status_label_vi') ??
      (orderType === 'RESERVE_IN_STORE'
        ? 'Đã xác nhận giữ hàng tại Showroom'
        : 'Đã xác nhận đơn hàng'),
    paymentMethodLabelVi:
      pickStr(payloadRec, 'paymentMethodLabelVi', 'payment_method_label_vi') ??
      (orderType === 'RESERVE_IN_STORE'
        ? 'Giữ mẫu tại Showroom · Đặt trước 0 VNĐ'
        : 'Thanh toán đơn hàng'),
    customerName: pickStr(payloadRec, 'customerName', 'customer_name'),
    maskedCustomerPhone: pickStr(
      payloadRec,
      'maskedCustomerPhone',
      'masked_customer_phone',
    ),
    pickupWarehouseCode: pickStr(
      payloadRec,
      'pickupWarehouseCode',
      'pickup_warehouse_code',
    ),
    pickupWarehouseName: pickStr(
      payloadRec,
      'pickupWarehouseName',
      'pickup_warehouse_name',
      'branchName',
    ),
    pickupAddressVi: pickStr(
      payloadRec,
      'pickupAddressVi',
      'pickup_address_vi',
      'branchAddress',
      'streetAddress',
    ),
    googleMapsUrl: sanitizeSafeExternalHttpUrl(
      pickStr(payloadRec, 'googleMapsUrl', 'google_maps_url'),
    ),
    items,
    totalAmountVnd:
      totalRaw !== null && totalRaw >= 0
        ? Math.round(totalRaw)
        : computedItemsTotal,
    depositRequiredVnd:
      depositRaw !== null && depositRaw >= 0 ? Math.round(depositRaw) : 0,
    holdHours: pickNum(payloadRec, 'holdHours', 'hold_hours'),
    reservationExpiresAt: pickStr(
      payloadRec,
      'reservationExpiresAt',
      'reservation_expires_at',
    ),
    lookupUrl,
    receiptCode,
    createdAt: pickStr(payloadRec, 'createdAt', 'created_at'),
  };
}

export function buildOrderConfirmationCardFromReservation(
  res: InStoreReservationResponse,
  options?: { receiptCode?: string | null },
): OrderConfirmationCardData {
  return {
    orderId: res.orderId,
    orderCode: res.orderCode,
    orderType: 'RESERVE_IN_STORE',
    statusLabelVi: 'Đã xác nhận giữ hàng tại Showroom',
    paymentMethodLabelVi: 'Giữ mẫu tại Showroom · Đặt trước 0 VNĐ',
    customerName: res.customerName,
    maskedCustomerPhone: res.maskedCustomerPhone,
    pickupWarehouseCode: res.pickupWarehouseCode,
    pickupWarehouseName: res.pickupWarehouseName,
    pickupAddressVi: res.pickupAddressVi ?? null,
    googleMapsUrl: sanitizeSafeExternalHttpUrl(res.googleMapsUrl),
    items: res.items.map((item) => ({
      skuId: item.skuId,
      skuCode: item.skuCode,
      productName: item.productName,
      colorName: item.colorName,
      sizeCode: item.sizeCode,
      qty: item.qty,
      unitPriceVnd: item.unitPriceVnd,
      imageUrl: item.imageUrl ?? null,
    })),
    totalAmountVnd: res.estimatedTotalVnd,
    depositRequiredVnd: res.depositRequiredVnd ?? 0,
    holdHours: res.holdHours,
    reservationExpiresAt: res.reservationExpiresAt,
    lookupUrl:
      sanitizeSafeRelativeOrderHref(res.lookupUrl) ??
      `/tra-cuu-don-hang?code=${encodeURIComponent(res.orderCode)}`,
    receiptCode: options?.receiptCode?.trim() || null,
    createdAt: res.createdAt,
  };
}

export function extractShowroomAvailabilityFromRecord(
  rec: Record<string, unknown>,
  metadataRec: Record<string, unknown> | null,
  actionCards: readonly Record<string, unknown>[],
): ShowroomAvailabilityResult | undefined {
  const candidates: unknown[] = [
    metadataRec?.showroomAvailability,
    metadataRec?.showroom_availability,
    rec.showroomAvailability,
    rec.showroom_availability,
  ];
  for (const card of actionCards) {
    const typeUpper = pickStr(card, 'type')?.toUpperCase();
    if (
      typeUpper === 'SHOWROOM_AVAILABILITY' ||
      typeUpper === 'SHOWROOM_AVAILABILITY_CARD'
    ) {
      candidates.push(card);
    }
  }
  for (const cand of candidates) {
    if (!cand) continue;
    const normalized = normalizeShowroomAvailabilityResult(cand);
    if (normalized) return normalized;
  }
  return undefined;
}

export function extractOrderConfirmationCardFromRecord(
  rec: Record<string, unknown>,
  metadataRec: Record<string, unknown> | null,
  actionCards: readonly Record<string, unknown>[],
): OrderConfirmationCardData | undefined {
  const candidates: unknown[] = [
    metadataRec?.orderConfirmationCard,
    metadataRec?.order_confirmation_card,
    rec.orderConfirmationCard,
    rec.order_confirmation_card,
  ];
  for (const card of actionCards) {
    const typeUpper = pickStr(card, 'type')?.toUpperCase();
    if (
      typeUpper === 'ORDER_CONFIRMATION' ||
      typeUpper === 'ORDER_CONFIRMATION_CARD'
    ) {
      candidates.push(card);
    }
  }
  for (const cand of candidates) {
    if (!cand) continue;
    const normalized = normalizeOrderConfirmationCard(cand);
    if (normalized) return normalized;
  }
  return undefined;
}
