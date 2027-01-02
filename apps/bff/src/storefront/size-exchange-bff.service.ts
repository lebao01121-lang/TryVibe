import { HttpException, HttpStatus, Inject, Injectable } from '@nestjs/common';
import { redactRestrictedFields } from '@atelier/ai-harness';
import {
  asRecord,
  ChatAutoDispatchReason,
  ChatSessionStatus,
  ChatSessionStatusSchema,
  createApiErrorResponse,
  ErrorCode,
  EvaluateSizeExchangeRequestSchema,
  EvaluateSizeExchangeResponseSchema,
  ExchangePolicy,
  foldVietnameseAscii,
  InternalAutoDispatchSessionRequestSchema,
  QuickSizeExchangeSubmitResponseSchema,
  QuickSizeExchangeSubmitSchema,
  resolveYaMeItemPolicy,
  RmaExchangeMode,
  RmaReasonCode,
  RmaType,
  Role,
  SizeExchangeCandidateCardSchema,
  SizeExchangeFitDirection,
  SizeExchangeResolutionStatus,
  SizeExchangeSessionContextSchema,
  SizeLadderResolver,
  YAME_EXCHANGE_WINDOW_DAYS,
  type EvaluateSizeExchangeRequest,
  type EvaluateSizeExchangeResponse,
  type JwtAccessPayload,
  type QuickSizeExchangeSubmit,
  type QuickSizeExchangeSubmitResponse,
  type SizeChartRowLike,
  type SizeExchangeAlternativeColor,
  type SizeExchangeAlternativeSize,
  type SizeExchangeCandidateCard,
  type SizeExchangeMeasurements,
  type SizeExchangeSelectableItem,
  type SizeExchangeSessionContext,
} from '@atelier/contracts';
import { createLogger, verifyInternalSecretToken } from '@atelier/observability';
import { HttpProxyService, type ProxyResponseResult } from '../common/http-proxy.service';
import { stripStorefrontSensitiveFields } from '../common/sanitize';
import { BFF_CONFIG_TOKEN, type BffConfig } from '../config/env';
import type { AuthenticatedRequest } from '../security/auth-types';

const MS_PER_DAY = 86_400_000;
const STANDARD_EXCHANGE_WINDOW_DAYS = YAME_EXCHANGE_WINDOW_DAYS;
const VIP_EXCHANGE_WINDOW_DAYS = YAME_EXCHANGE_WINDOW_DAYS;
const VIP_LOYALTY_TIERS: ReadonlySet<string> = new Set(['GOLD', 'DIAMOND']);
const DELIVERED_ORDER_STATUSES: ReadonlySet<string> = new Set(['DELIVERED', 'COMPLETED']);
const EXCLUDED_RMA_STATUSES: ReadonlySet<string> = new Set([
  'RMA_REJECTED',
  'REJECTED',
  'QC_FAILED',
  'CANCELLED',
]);
const UPSTREAM_TIMEOUT_MS = 6_000;
const SESSION_SYNC_TIMEOUT_MS = 4_000;

const KEYWORD_STOP_WORDS: ReadonlySet<string> = new Set([
  'cai',
  'chiec',
  'mau',
  'san',
  'pham',
  'mon',
  'cua',
  'toi',
  'minh',
  'em',
  'anh',
  'chi',
  'nay',
  'do',
  'kia',
  'size',
  'co',
  'doi',
  'muon',
  'bi',
  'hoi',
  'qua',
  'mac',
  'da',
  'mua',
  'trong',
  'don',
  'hang',
  'cho',
]);

const GARMENT_NOUN_HINTS: readonly string[] = [
  'ao thun',
  'ao polo',
  'so mi',
  'ao khoac',
  'quan jeans',
  'quan tay',
  'quan dai',
  'quan short',
  'ao',
  'quan',
  'blazer',
  'khoac',
  'polo',
  'jeans',
  'chinos',
  'kaki',
  'cargo',
  'trench',
  'vest',
  'linen',
  'cardigan',
  'gile',
  'thun',
  'phong',
  'giay',
  'dep',
  'loafer',
  'sneaker',
];

interface NormalizedOrderItem {
  id: string;
  orderId: string;
  productId: string;
  variantId: string | null;
  skuId: string;
  skuCode: string;
  productName: string;
  productSlug: string | null;
  colorName: string | null;
  sizeCode: string;
  imageUrl: string | null;
  unitPriceVnd: number;
  qty: number;
  cancelledQty: number;
  isReturnable: boolean;
}

interface NormalizedOrder {
  id: string;
  orderCode: string;
  userId: string | null;
  status: string;
  deliveredAt: string | null;
  completedAt: string | null;
  updatedAt: string | null;
  createdAt: string | null;
  items: NormalizedOrderItem[];
}

interface NormalizedRmaLine {
  orderItemId: string | null;
  skuId: string | null;
  qty: number;
}

interface NormalizedRma {
  id: string;
  rmaCode: string;
  status: string;
  rmaType: string;
  orderItemId: string | null;
  skuId: string | null;
  qty: number;
  items: NormalizedRmaLine[];
}

interface NormalizedCatalogSku {
  id: string;
  variantId: string;
  skuCode: string;
  sizeCode: string;
  basePriceVnd: number;
  salePriceVnd: number;
  inStock: boolean;
  isReturnable: boolean;
}

interface NormalizedCatalogVariant {
  id: string;
  productId: string;
  colorName: string;
  colorHex: string | null;
  imageUrl: string | null;
  skus: NormalizedCatalogSku[];
}

interface NormalizedCatalogProduct {
  id: string;
  slug: string | null;
  name: string;
  variants: NormalizedCatalogVariant[];
  sizeChartRows: SizeChartRowLike[];
}

interface CandidateOrderItemEntry {
  order: NormalizedOrder;
  item: NormalizedOrderItem;
  deliveredAtIso: string | null;
  daysSinceDelivery: number;
  remainingReturnDays: number;
  isWithinExchangeWindow: boolean;
}


function unwrapData(body: unknown): unknown {
  const root = asRecord(body);
  if (!root) {
    return body;
  }
  return root.data !== undefined ? root.data : root;
}

function extractRecordList(
  body: unknown,
  arrayKeys: readonly string[] = ['items', 'orders', 'rmas', 'list'],
): Record<string, unknown>[] {
  const toRecords = (arr: unknown[]): Record<string, unknown>[] =>
    arr.filter((entry): entry is Record<string, unknown> => Boolean(asRecord(entry)));

  if (Array.isArray(body)) {
    return toRecords(body);
  }
  const root = asRecord(body);
  if (!root) {
    return [];
  }
  if (Array.isArray(root.data)) {
    return toRecords(root.data);
  }
  const dataObj = asRecord(root.data) ?? root;
  for (const key of arrayKeys) {
    const candidate = dataObj[key];
    if (Array.isArray(candidate)) {
      return toRecords(candidate);
    }
  }
  return [];
}

function toOptionalString(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function toOptionalUpper(raw: unknown): string | null {
  const value = toOptionalString(raw);
  return value ? value.toUpperCase() : null;
}

function toNonNegInt(raw: unknown, fallback = 0): number {
  const num = Number(raw);
  return Number.isFinite(num) && num >= 0 ? Math.round(num) : fallback;
}

function toOptionalIso(raw: unknown): string | null {
  if (raw instanceof Date && Number.isFinite(raw.getTime())) {
    return raw.toISOString();
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return null;
}

const timingSafeStringEqual = verifyInternalSecretToken;
const stripDiacriticsLower = foldVietnameseAscii;

function isOrderOwnedByUser(
  orderUserId: string | null,
  actorUserId: string,
  requireExplicitOwner: boolean,
): boolean {
  if (!orderUserId) {
    return !requireExplicitOwner;
  }
  return timingSafeStringEqual(orderUserId.toLowerCase(), actorUserId.toLowerCase());
}

function resolveExchangeWindowDays(loyaltyTier: string | null | undefined): number {
  const normalized = loyaltyTier?.trim().toUpperCase() ?? '';
  return VIP_LOYALTY_TIERS.has(normalized)
    ? VIP_EXCHANGE_WINDOW_DAYS
    : STANDARD_EXCHANGE_WINDOW_DAYS;
}

function buildPolicySummaryVi(exchangeWindowDays: number): string {
  return `TryVibe Fashion Store hỗ trợ đổi size trong ${exchangeWindowDays} ngày kể từ khi nhận hàng (sản phẩm còn nguyên tem mác, chưa qua giặt ủi hoặc chỉnh sửa).`;
}

function translateOrderStatusVi(status: string): string {
  switch (status.toUpperCase()) {
    case 'AWAITING_PAYMENT':
    case 'PENDING_PAYMENT':
    case 'PENDING':
      return 'chờ thanh toán';
    case 'CONFIRMED':
      return 'đã xác nhận';
    case 'PACKING':
      return 'đang đóng gói';
    case 'SHIPPING':
    case 'SHIPPED':
      return 'đang giao hàng';
    case 'CANCELLED':
      return 'đã hủy';
    case 'REFUNDED':
      return 'đã hoàn tiền';
    case 'DELIVERED':
      return 'đã giao hàng';
    case 'COMPLETED':
      return 'đã hoàn tất';
    default:
      return status;
  }
}

function hasAnyMeasurementValue(
  measurements: SizeExchangeMeasurements | null | undefined,
): boolean {
  if (!measurements) {
    return false;
  }
  return [
    measurements.heightCm,
    measurements.weightKg,
    measurements.bustCm,
    measurements.waistCm,
    measurements.hipCm,
  ].some((v) => typeof v === 'number' && Number.isFinite(v) && v > 0);
}

function normalizeOrderRecord(raw: Record<string, unknown>): NormalizedOrder | null {
  const id = toOptionalString(raw.id);
  const orderCode = toOptionalUpper(raw.orderCode ?? raw.order_code);
  if (!id && !orderCode) {
    return null;
  }

  const rawItems = Array.isArray(raw.items) ? raw.items : [];
  const items: NormalizedOrderItem[] = [];

  for (const entry of rawItems) {
    const rec = asRecord(entry);
    if (!rec) continue;
    const itemId = toOptionalString(rec.id ?? rec.orderItemId ?? rec.order_item_id);
    const productId = toOptionalString(rec.productId ?? rec.product_id);
    const skuId = toOptionalString(rec.skuId ?? rec.sku_id);
    if (!itemId || !productId || !skuId) continue;

    const productName =
      toOptionalString(rec.productName ?? rec.product_name ?? rec.name) ?? 'Sản phẩm TryVibe';
    const productSlug = toOptionalString(rec.productSlug ?? rec.product_slug ?? rec.slug);
    const explicitExchangePolicy = toOptionalUpper(rec.exchangePolicy ?? rec.exchange_policy);
    const inferredPolicy = resolveYaMeItemPolicy(`${productSlug ?? ''} ${productName}`, 0).exchangePolicy;
    const isHygieneBlocked =
      explicitExchangePolicy === ExchangePolicy.NON_EXCHANGEABLE_HYGIENE ||
      (!explicitExchangePolicy && inferredPolicy === ExchangePolicy.NON_EXCHANGEABLE_HYGIENE);

    items.push({
      id: itemId,
      orderId: toOptionalString(rec.orderId ?? rec.order_id) ?? id ?? '',
      productId,
      variantId: toOptionalString(rec.variantId ?? rec.variant_id),
      skuId,
      skuCode: toOptionalString(rec.skuCode ?? rec.sku_code ?? rec.sku) ?? skuId,
      productName,
      productSlug,
      colorName: toOptionalString(rec.colorName ?? rec.color_name ?? rec.color),
      sizeCode:
        toOptionalString(rec.sizeCode ?? rec.size_code ?? rec.size) ?? 'FREESIZE',
      imageUrl: toOptionalString(
        rec.imageUrl ?? rec.image_url ?? rec.productImageUrl ?? rec.product_image_url,
      ),
      unitPriceVnd: toNonNegInt(rec.unitPriceVnd ?? rec.unit_price_vnd, 0),
      qty: Math.max(1, toNonNegInt(rec.qty ?? rec.quantity, 1)),
      cancelledQty: toNonNegInt(rec.cancelledQty ?? rec.cancelled_qty, 0),
      isReturnable:
        isHygieneBlocked || rec.isReturnable === false || rec.is_returnable === false
          ? false
          : true,
    });
  }

  return {
    id: id ?? orderCode!,
    orderCode: orderCode ?? id!,
    userId: toOptionalString(
      raw.userId ?? raw.user_id ?? raw.customerId ?? raw.customer_id,
    ),
    status: toOptionalUpper(raw.status) ?? 'UNKNOWN',
    deliveredAt: toOptionalIso(raw.deliveredAt ?? raw.delivered_at),
    completedAt: toOptionalIso(raw.completedAt ?? raw.completed_at),
    updatedAt: toOptionalIso(raw.updatedAt ?? raw.updated_at),
    createdAt: toOptionalIso(raw.createdAt ?? raw.created_at),
    items,
  };
}

function normalizeRmaRecord(raw: Record<string, unknown>): NormalizedRma | null {
  const id = toOptionalString(raw.id);
  const rmaCode = toOptionalString(raw.rmaCode ?? raw.rma_code);
  if (!id && !rmaCode) {
    return null;
  }

  const rawItems = Array.isArray(raw.items) ? raw.items : [];
  const items: NormalizedRmaLine[] = rawItems
    .map((entry) => {
      const rec = asRecord(entry);
      if (!rec) return null;
      return {
        orderItemId: toOptionalString(rec.orderItemId ?? rec.order_item_id),
        skuId: toOptionalString(rec.skuId ?? rec.sku_id),
        qty: Math.max(1, toNonNegInt(rec.qty ?? rec.quantity, 1)),
      };
    })
    .filter((entry): entry is NormalizedRmaLine => Boolean(entry));

  return {
    id: id ?? rmaCode!,
    rmaCode: rmaCode ?? id!,
    status: toOptionalUpper(raw.status) ?? 'RMA_REQUESTED',
    rmaType: toOptionalUpper(raw.rmaType ?? raw.rma_type ?? raw.type) ?? 'SIZE_EXCHANGE',
    orderItemId: toOptionalString(raw.orderItemId ?? raw.order_item_id),
    skuId: toOptionalString(raw.skuId ?? raw.sku_id),
    qty: Math.max(1, toNonNegInt(raw.qty ?? raw.quantity, 1)),
    items,
  };
}

function normalizeCatalogProduct(rawBody: unknown): NormalizedCatalogProduct | null {
  // Immediately redact any cost/supplier fields from catalog admin product response
  const safeBody = stripStorefrontSensitiveFields(
    redactRestrictedFields(rawBody, [Role.CUSTOMER]),
  );
  const data = asRecord(unwrapData(safeBody));
  if (!data) {
    return null;
  }

  const id = toOptionalString(data.id);
  if (!id) {
    return null;
  }

  const rawVariants = Array.isArray(data.variants) ? data.variants : [];
  const variants: NormalizedCatalogVariant[] = [];

  for (const rawVariant of rawVariants) {
    const vRec = asRecord(rawVariant);
    if (!vRec) continue;
    const variantId = toOptionalString(vRec.id);
    if (!variantId) continue;

    const rawSkus = Array.isArray(vRec.skus) ? vRec.skus : [];
    const skus: NormalizedCatalogSku[] = [];

    for (const rawSku of rawSkus) {
      const sRec = asRecord(rawSku);
      if (!sRec) continue;
      const skuId = toOptionalString(sRec.id);
      const sizeCode = toOptionalString(sRec.sizeCode ?? sRec.size_code ?? sRec.size);
      if (!skuId || !sizeCode) continue;

      const basePriceVnd = toNonNegInt(
        sRec.basePriceVnd ?? sRec.base_price_vnd ?? sRec.priceVnd ?? sRec.price_vnd,
        0,
      );
      const salePriceVnd = toNonNegInt(
        sRec.salePriceVnd ?? sRec.sale_price_vnd,
        basePriceVnd,
      );

      skus.push({
        id: skuId,
        variantId,
        skuCode: toOptionalString(sRec.skuCode ?? sRec.sku_code ?? sRec.sku) ?? skuId,
        sizeCode,
        basePriceVnd,
        salePriceVnd,
        inStock: sRec.inStock === false || sRec.in_stock === false ? false : true,
        isReturnable:
          sRec.isReturnable === false || sRec.is_returnable === false ? false : true,
      });
    }

    variants.push({
      id: variantId,
      productId: toOptionalString(vRec.productId ?? vRec.product_id) ?? id,
      colorName: toOptionalString(vRec.colorName ?? vRec.color_name) ?? 'Mặc định',
      colorHex: toOptionalString(vRec.colorHex ?? vRec.color_hex),
      imageUrl: toOptionalString(
        vRec.lookbookMainUrl ??
          vRec.lookbook_main_url ??
          vRec.tryonFlatPreviewUrl ??
          vRec.tryon_flat_preview_url ??
          vRec.rackFrontUrl ??
          vRec.rack_front_url,
      ),
      skus,
    });
  }

  const sizeChartObj = asRecord(data.sizeChart ?? data.size_chart);
  const rawChartRows = Array.isArray(sizeChartObj?.rows) ? sizeChartObj.rows : [];
  const sizeChartRows: SizeChartRowLike[] = [];

  for (const rowEntry of rawChartRows) {
    const rRec = asRecord(rowEntry);
    if (!rRec) continue;
    const sizeCode = toOptionalString(rRec.sizeCode ?? rRec.size_code);
    if (!sizeCode) continue;

    const toOptNum = (v: unknown): number | null => {
      if (v === null || v === undefined || v === '') return null;
      const num = Number(v);
      return Number.isFinite(num) && num > 0 ? num : null;
    };

    sizeChartRows.push({
      sizeCode,
      heightMinCm: toOptNum(rRec.heightMinCm ?? rRec.height_min_cm),
      heightMaxCm: toOptNum(rRec.heightMaxCm ?? rRec.height_max_cm),
      weightMinKg: toOptNum(rRec.weightMinKg ?? rRec.weight_min_kg),
      weightMaxKg: toOptNum(rRec.weightMaxKg ?? rRec.weight_max_kg),
      bustCm: toOptNum(rRec.bustCm ?? rRec.bust_cm),
      chestMinCm: toOptNum(rRec.chestMinCm ?? rRec.chest_min_cm ?? rRec.chestMin),
      chestMaxCm: toOptNum(rRec.chestMaxCm ?? rRec.chest_max_cm ?? rRec.chestMax),
      waistCm: toOptNum(rRec.waistCm ?? rRec.waist_cm),
      waistMinCm: toOptNum(rRec.waistMinCm ?? rRec.waist_min_cm ?? rRec.waistMin),
      waistMaxCm: toOptNum(rRec.waistMaxCm ?? rRec.waist_max_cm ?? rRec.waistMax),
      hipCm: toOptNum(rRec.hipCm ?? rRec.hip_cm),
      hipMinCm: toOptNum(rRec.hipMinCm ?? rRec.hip_min_cm ?? rRec.hipMin),
      hipMaxCm: toOptNum(rRec.hipMaxCm ?? rRec.hip_max_cm ?? rRec.hipMax),
      chestCm: toOptNum(rRec.chestCm ?? rRec.chest_cm),
      footLengthCm: toOptNum(rRec.footLengthCm ?? rRec.foot_length_cm),
    });
  }

  return {
    id,
    slug: toOptionalString(data.slug),
    name: toOptionalString(data.name) ?? 'Sản phẩm TryVibe',
    variants,
    sizeChartRows,
  };
}

function parseInventoryAvailabilityMap(rawBody: unknown): Map<string, number> {
  const result = new Map<string, number>();
  const data = unwrapData(rawBody);
  const dataObj = asRecord(data);

  const itemsMap = asRecord(dataObj?.items);
  if (itemsMap) {
    for (const [skuKey, entry] of Object.entries(itemsMap)) {
      const rec = asRecord(entry);
      if (!rec) continue;
      const skuId = toOptionalString(rec.skuId ?? rec.sku_id) ?? skuKey;
      const availableQty = toNonNegInt(
        rec.availableQty ?? rec.available_qty,
        0,
      );
      result.set(skuId, availableQty);
    }
  }

  const listCandidates = Array.isArray(data)
    ? data
    : Array.isArray(dataObj?.list)
      ? dataObj.list
      : Array.isArray(dataObj?.items)
        ? dataObj.items
        : [];
  for (const entry of listCandidates) {
    const rec = asRecord(entry);
    if (!rec) continue;
    const skuId = toOptionalString(rec.skuId ?? rec.sku_id);
    if (!skuId) continue;
    const availableQty = toNonNegInt(
      rec.availableQty ?? rec.available_qty,
      0,
    );
    result.set(skuId, availableQty);
  }

  return result;
}

function computeRmaUsageForItem(
  rmas: readonly NormalizedRma[],
  item: NormalizedOrderItem,
): {
  activeOrCompletedRmaQty: number;
  existingRmaCode: string | null;
  existingRmaStatus: string | null;
} {
  let activeOrCompletedRmaQty = 0;
  let existingRmaCode: string | null = null;
  let existingRmaStatus: string | null = null;

  for (const rma of rmas) {
    if (EXCLUDED_RMA_STATUSES.has(rma.status.toUpperCase())) {
      continue;
    }

    let matchedQty = 0;
    if (rma.items.length > 0) {
      for (const line of rma.items) {
        const matchesItemId =
          line.orderItemId !== null && line.orderItemId === item.id;
        const matchesSkuFallback =
          line.orderItemId === null &&
          line.skuId !== null &&
          line.skuId === item.skuId;
        if (matchesItemId || matchesSkuFallback) {
          matchedQty += line.qty;
        }
      }
    } else if (
      (rma.orderItemId !== null && rma.orderItemId === item.id) ||
      (rma.orderItemId === null && rma.skuId !== null && rma.skuId === item.skuId)
    ) {
      matchedQty += rma.qty;
    }

    if (matchedQty > 0) {
      activeOrCompletedRmaQty += matchedQty;
      if (!existingRmaCode) {
        existingRmaCode = rma.rmaCode;
        existingRmaStatus = rma.status;
      }
    }
  }

  return { activeOrCompletedRmaQty, existingRmaCode, existingRmaStatus };
}

function cleanProductKeywordInput(rawKeyword: string): string {
  const withoutMetadata = rawKeyword
    // Strip parenthetical purchase notes like "(đã mua Size M)" or "(Đơn #ORD-...)"
    .replace(
      /\(\s*(?:đã\s+mua|da\s+mua|size|cỡ|co|sz|đơn|don|#|ord-)[^)]*\)/gi,
      ' ',
    )
    // Strip trailing order references like "trong đơn #ORD-2026-001"
    .replace(/\b(?:trong\s+)?(?:đơn|don)\s*(?:hàng|hang)?\s*#?ord-[a-z0-9-]+/gi, ' ')
    // Strip explicit size tokens like "Size XL" or "cỡ 30"
    .replace(/\b(?:size|cỡ|co|sz)\s*(?:xxs|xs|s|m|l|xl|xxl|2xl|3xl|4xl|freesize|fs|\d{2})\b/gi, ' ');
  return stripDiacriticsLower(withoutMetadata);
}

function matchesProductKeyword(
  item: NormalizedOrderItem,
  rawKeyword: string,
): { exactAll: boolean; partialNoun: boolean } {
  const normKeyword = cleanProductKeywordInput(rawKeyword);
  if (!normKeyword) {
    return { exactAll: false, partialNoun: false };
  }

  const haystack = stripDiacriticsLower(
    [item.productName, item.colorName ?? '', item.skuCode].join(' '),
  );
  if (!haystack) {
    return { exactAll: false, partialNoun: false };
  }

  if (haystack.includes(normKeyword)) {
    return { exactAll: true, partialNoun: true };
  }

  const rawTokens = normKeyword.split(' ').filter((t) => t.length >= 2);
  const meaningfulTokens = rawTokens.filter((t) => !KEYWORD_STOP_WORDS.has(t));
  const tokensToMatch = meaningfulTokens.length > 0 ? meaningfulTokens : rawTokens;

  if (
    tokensToMatch.length > 0 &&
    tokensToMatch.every((token) => haystack.includes(token))
  ) {
    return { exactAll: true, partialNoun: true };
  }

  const matchedNoun = GARMENT_NOUN_HINTS.some(
    (noun) => normKeyword.includes(noun) && haystack.includes(noun),
  );
  return { exactAll: false, partialNoun: matchedNoun };
}

function filterCandidatesByKeyword(
  candidates: readonly CandidateOrderItemEntry[],
  keyword: string,
): CandidateOrderItemEntry[] {
  const exactMatches: CandidateOrderItemEntry[] = [];
  const partialMatches: CandidateOrderItemEntry[] = [];

  for (const entry of candidates) {
    const match = matchesProductKeyword(entry.item, keyword);
    if (match.exactAll) {
      exactMatches.push(entry);
    } else if (match.partialNoun) {
      partialMatches.push(entry);
    }
  }

  if (exactMatches.length > 0) {
    return exactMatches;
  }
  return partialMatches;
}

function computeOrderWindowMetrics(
  order: NormalizedOrder,
  exchangeWindowDays: number,
  nowMs: number,
): {
  deliveredAtIso: string | null;
  daysSinceDelivery: number;
  remainingReturnDays: number;
  isWithinExchangeWindow: boolean;
} {
  const deliveredAtIso =
    order.deliveredAt ?? order.completedAt ?? order.updatedAt ?? order.createdAt;
  const deliveredAtMs = deliveredAtIso ? Date.parse(deliveredAtIso) : nowMs;
  const effectiveDeliveredMs = Number.isFinite(deliveredAtMs) ? deliveredAtMs : nowMs;
  const elapsedMs = Math.max(0, nowMs - effectiveDeliveredMs);
  const windowMs = exchangeWindowDays * MS_PER_DAY;
  const daysSinceDelivery = Math.floor(elapsedMs / MS_PER_DAY);
  const isWithinExchangeWindow = elapsedMs <= windowMs;
  const remainingReturnDays = isWithinExchangeWindow
    ? Math.max(0, Math.ceil((windowMs - elapsedMs) / MS_PER_DAY))
    : 0;

  return {
    deliveredAtIso,
    daysSinceDelivery,
    remainingReturnDays,
    isWithinExchangeWindow,
  };
}

function findSameColorVariant(
  product: NormalizedCatalogProduct,
  item: NormalizedOrderItem,
): NormalizedCatalogVariant | null {
  if (item.variantId) {
    const byId = product.variants.find((v) => v.id === item.variantId);
    if (byId) return byId;
  }

  const bySku = product.variants.find((v) =>
    v.skus.some((s) => s.id === item.skuId || s.skuCode === item.skuCode),
  );
  if (bySku) return bySku;

  if (item.colorName) {
    const normColor = stripDiacriticsLower(item.colorName);
    const byColor = product.variants.find(
      (v) => stripDiacriticsLower(v.colorName) === normColor,
    );
    if (byColor) return byColor;
  }

  return product.variants.length === 1 ? product.variants[0]! : null;
}

function extractUpstreamErrorMessage(body: unknown, fallback: string): string {
  const root = asRecord(body);
  if (!root) return fallback;
  const errObj = asRecord(root.error);
  const msg =
    toOptionalString(errObj?.message) ?? toOptionalString(root.message) ?? fallback;
  return msg;
}

function extractUpstreamErrorCode(body: unknown, fallback: ErrorCode): ErrorCode {
  const root = asRecord(body);
  const errObj = asRecord(root?.error);
  const rawCode = toOptionalUpper(errObj?.code ?? root?.code);
  if (rawCode && (Object.values(ErrorCode) as string[]).includes(rawCode)) {
    return rawCode as ErrorCode;
  }
  return fallback;
}

/**
 * Stage 2 BFF Orchestration Service for End-to-End Chatbot Size Exchange (`SIZE_EXCHANGE`).
 *
 * Security & Architectural Invariants:
 * - Zero-Direct-DB: 0 `pg`/ORM imports — 100% HTTP via `HttpProxyService`.
 * - Zero-IDOR: strictly scoped to verified JWT `user.sub`; customer order & RMA requests
 *   NEVER attach `x-internal-secret` or admin roles; explicitly validates `order.userId === user.sub`.
 * - Layer-5 Cost Redaction: runs `redactRestrictedFields` + `stripStorefrontSensitiveFields`
 *   on every catalog/evaluation/submit payload (0 WAC, COGS, cost_price, margin, supplier leaks).
 */
@Injectable()
export class SizeExchangeBffService {
  private readonly logger = createLogger('bff:size-exchange');

  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
  ) {}

  async evaluateCustomerSizeExchange(
    user: JwtAccessPayload,
    rawInput: EvaluateSizeExchangeRequest,
    req: AuthenticatedRequest | undefined,
    correlationId: string,
    nowMs: number = Date.now(),
  ): Promise<EvaluateSizeExchangeResponse> {
    const input = EvaluateSizeExchangeRequestSchema.parse(rawInput ?? {});
    const clientIp = req ? this.proxy.extractClientIp(req) : '127.0.0.1';
    const exchangeWindowDays = resolveExchangeWindowDays(user.loyaltyTier);
    const policySummaryVi = buildPolicySummaryVi(exchangeWindowDays);

    let scopedOrders: NormalizedOrder[] = [];

    if (input.orderCode) {
      const normalizedOrderCode = input.orderCode.trim().toUpperCase();
      const singleOrder = await this.fetchCustomerOrderByCodeOrThrow({
        user,
        orderCode: normalizedOrderCode,
        req,
        clientIp,
        correlationId,
      });

      if (!DELIVERED_ORDER_STATUSES.has(singleOrder.status)) {
        const statusLabel = translateOrderStatusVi(singleOrder.status);
        const card = SizeExchangeCandidateCardSchema.parse({
          type: 'SIZE_EXCHANGE_CARD',
          resolutionStatus: SizeExchangeResolutionStatus.ORDER_NOT_DELIVERED,
          orderId: singleOrder.id,
          orderCode: singleOrder.orderCode,
          availableQty: 0,
          sameColorInStock: false,
          isFreeSize: false,
          boundaryReached: false,
          boundaryDirection: null,
          remainingReturnDays: null,
          daysSinceDelivery: null,
          exchangeWindowDays,
          remainingExchangeableQty: 0,
          priceDifferenceVnd: 0,
          fitDirection: input.fitDirection ?? null,
          selectableItems: [],
          alternativeSizesInStock: [],
          alternativeColorsInStock: [],
          policySummaryVi,
        });

        const response = this.finalizeEvaluateResponse({
          resolutionStatus: SizeExchangeResolutionStatus.ORDER_NOT_DELIVERED,
          card,
          reasonCode: 'ORDER_NOT_DELIVERED',
          summaryVi: `Đơn hàng ${singleOrder.orderCode} hiện đang ở trạng thái ${statusLabel}, chưa hoàn tất giao hàng nên chưa thể tạo yêu cầu đổi size. ${policySummaryVi}`,
        });

        if (input.sessionId) {
          await this.syncSessionContextNonFatal({
            sessionId: input.sessionId,
            user,
            clientIp,
            correlationId,
            card: response.card,
          });
        }
        return response;
      }

      scopedOrders = [singleOrder];
    } else {
      const myOrders = await this.fetchCustomerOwnOrders({
        user,
        req,
        clientIp,
        correlationId,
      });

      const deliveredOrders = myOrders
        .filter((order) => DELIVERED_ORDER_STATUSES.has(order.status))
        .sort((a, b) => {
          const tsA = Date.parse(a.deliveredAt ?? a.completedAt ?? a.createdAt ?? '') || 0;
          const tsB = Date.parse(b.deliveredAt ?? b.completedAt ?? b.createdAt ?? '') || 0;
          return tsB - tsA;
        });

      if (deliveredOrders.length === 0) {
        const card = SizeExchangeCandidateCardSchema.parse({
          type: 'SIZE_EXCHANGE_CARD',
          resolutionStatus: SizeExchangeResolutionStatus.NO_DELIVERED_ORDERS,
          availableQty: 0,
          sameColorInStock: false,
          isFreeSize: false,
          boundaryReached: false,
          boundaryDirection: null,
          remainingReturnDays: null,
          daysSinceDelivery: null,
          exchangeWindowDays,
          remainingExchangeableQty: 0,
          priceDifferenceVnd: 0,
          fitDirection: input.fitDirection ?? null,
          selectableItems: [],
          alternativeSizesInStock: [],
          alternativeColorsInStock: [],
          policySummaryVi,
        });

        return this.finalizeEvaluateResponse({
          resolutionStatus: SizeExchangeResolutionStatus.NO_DELIVERED_ORDERS,
          card,
          reasonCode: 'NO_DELIVERED_ORDERS',
          summaryVi: `Tài khoản của Quý khách hiện chưa có đơn hàng đã giao thành công nào tại TryVibe Fashion Store để hỗ trợ đổi size. Nếu Quý khách đặt hàng bằng tài khoản khác, vui lòng cung cấp mã đơn hàng (VD: ORD-...) nhé.`,
        });
      }

      scopedOrders = deliveredOrders;
    }

    // Flatten eligible items from delivered orders
    const allCandidates: CandidateOrderItemEntry[] = [];
    for (const order of scopedOrders) {
      const metrics = computeOrderWindowMetrics(order, exchangeWindowDays, nowMs);
      for (const item of order.items) {
        if (item.qty - item.cancelledQty <= 0) {
          continue;
        }
        allCandidates.push({
          order,
          item,
          ...metrics,
        });
      }
    }

    if (allCandidates.length === 0) {
      const card = SizeExchangeCandidateCardSchema.parse({
        type: 'SIZE_EXCHANGE_CARD',
        resolutionStatus: SizeExchangeResolutionStatus.NO_DELIVERED_ORDERS,
        orderId: scopedOrders[0]?.id ?? null,
        orderCode: scopedOrders[0]?.orderCode ?? null,
        availableQty: 0,
        sameColorInStock: false,
        isFreeSize: false,
        boundaryReached: false,
        boundaryDirection: null,
        remainingReturnDays: null,
        daysSinceDelivery: null,
        exchangeWindowDays,
        remainingExchangeableQty: 0,
        priceDifferenceVnd: 0,
        fitDirection: input.fitDirection ?? null,
        selectableItems: [],
        alternativeSizesInStock: [],
        alternativeColorsInStock: [],
        policySummaryVi,
      });

      return this.finalizeEvaluateResponse({
        resolutionStatus: SizeExchangeResolutionStatus.NO_DELIVERED_ORDERS,
        card,
        reasonCode: 'NO_ELIGIBLE_ORDER_ITEMS',
        summaryVi:
          'Không tìm thấy sản phẩm khả dụng trong đơn hàng đã giao của Quý khách để thực hiện đổi size.',
      });
    }

    // Narrow down candidate items by orderItemId -> productKeyword -> within-window preference
    let resolvedCandidates = allCandidates;

    if (input.orderItemId) {
      const exactItemMatches = allCandidates.filter(
        (c) => c.item.id === input.orderItemId,
      );
      if (exactItemMatches.length > 0) {
        resolvedCandidates = exactItemMatches;
      }
    } else if (input.productKeyword) {
      const withinWindow = allCandidates.filter((c) => c.isWithinExchangeWindow);
      const matchedWithinWindow = filterCandidatesByKeyword(
        withinWindow,
        input.productKeyword,
      );
      if (matchedWithinWindow.length > 0) {
        resolvedCandidates = matchedWithinWindow;
      } else {
        const matchedAll = filterCandidatesByKeyword(
          allCandidates,
          input.productKeyword,
        );
        if (matchedAll.length > 0) {
          resolvedCandidates = matchedAll;
        } else if (withinWindow.length > 0) {
          resolvedCandidates = withinWindow;
        }
      }
    } else if (!input.orderCode) {
      const withinWindow = allCandidates.filter((c) => c.isWithinExchangeWindow);
      if (withinWindow.length > 0) {
        resolvedCandidates = withinWindow;
      }
    }

    // Multi-item disambiguation -> NEEDS_ITEM_SELECTION
    if (resolvedCandidates.length > 1) {
      const selectableItems: SizeExchangeSelectableItem[] = resolvedCandidates
        .slice(0, 12)
        .map((entry) => ({
          orderId: entry.order.id,
          orderCode: entry.order.orderCode,
          orderItemId: entry.item.id,
          productId: entry.item.productId,
          productName: entry.item.productName,
          productSlug: entry.item.productSlug,
          productImageUrl: entry.item.imageUrl,
          colorName: entry.item.colorName,
          currentSkuId: entry.item.skuId,
          currentSkuCode: entry.item.skuCode,
          currentSize: SizeLadderResolver.normalizeSizeCode(entry.item.sizeCode) || entry.item.sizeCode,
          qty: entry.item.qty,
          remainingExchangeableQty: Math.max(0, entry.item.qty - entry.item.cancelledQty),
          deliveredAt: entry.deliveredAtIso,
          daysSinceDelivery: entry.daysSinceDelivery,
          remainingReturnDays: entry.remainingReturnDays,
        }));

      const firstOrder = resolvedCandidates[0]!.order;
      const allSameOrder = resolvedCandidates.every(
        (entry) => entry.order.orderCode === firstOrder.orderCode,
      );

      const card = SizeExchangeCandidateCardSchema.parse({
        type: 'SIZE_EXCHANGE_CARD',
        resolutionStatus: SizeExchangeResolutionStatus.NEEDS_ITEM_SELECTION,
        orderId: allSameOrder ? firstOrder.id : null,
        orderCode: allSameOrder ? firstOrder.orderCode : null,
        availableQty: 0,
        sameColorInStock: false,
        isFreeSize: false,
        boundaryReached: false,
        boundaryDirection: null,
        remainingReturnDays: allSameOrder ? resolvedCandidates[0]!.remainingReturnDays : null,
        daysSinceDelivery: allSameOrder ? resolvedCandidates[0]!.daysSinceDelivery : null,
        exchangeWindowDays,
        remainingExchangeableQty: 0,
        priceDifferenceVnd: 0,
        fitDirection: input.fitDirection ?? null,
        selectableItems,
        alternativeSizesInStock: [],
        alternativeColorsInStock: [],
        policySummaryVi,
      });

      const response = this.finalizeEvaluateResponse({
        resolutionStatus: SizeExchangeResolutionStatus.NEEDS_ITEM_SELECTION,
        card,
        reasonCode: 'MULTIPLE_ELIGIBLE_ITEMS',
        summaryVi: `Quý khách có ${selectableItems.length} sản phẩm trong các đơn hàng gần đây. Vui lòng chọn đúng sản phẩm muốn đổi size để TryVibe AI kiểm tra tồn kho thực tế nhé.`,
      });

      if (input.sessionId) {
        await this.syncSessionContextNonFatal({
          sessionId: input.sessionId,
          user,
          clientIp,
          correlationId,
          card: response.card,
        });
      }
      return response;
    }

    // Exactly 1 resolved item -> Full ERP/Catalog/Inventory/SizeLadder evaluation
    const target = resolvedCandidates[0]!;
    const { order, item } = target;
    const normalizedCurrentSize =
      SizeLadderResolver.normalizeSizeCode(item.sizeCode) || item.sizeCode;

    // Fetch existing RMAs on this order & catalog product details in parallel
    const [orderRmas, catalogProduct] = await Promise.all([
      this.fetchCustomerOrderRmas({
        user,
        orderCode: order.orderCode,
        req,
        clientIp,
        correlationId,
      }),
      this.fetchCatalogProduct({
        productId: item.productId,
        productSlug: item.productSlug,
        correlationId,
      }),
    ]);

    const { activeOrCompletedRmaQty, existingRmaCode, existingRmaStatus } =
      computeRmaUsageForItem(orderRmas, item);
    const remainingExchangeableQty = Math.max(
      0,
      item.qty - item.cancelledQty - activeOrCompletedRmaQty,
    );

    const sameColorVariant = catalogProduct
      ? findSameColorVariant(catalogProduct, item)
      : null;
    const sameColorSizes = sameColorVariant
      ? sameColorVariant.skus.map((s) => s.sizeCode)
      : catalogProduct
        ? catalogProduct.variants.flatMap((v) => v.skus.map((s) => s.sizeCode))
        : [];

    // Fetch live inventory across ALL SKUs of this product (same color + alternative colors)
    const allProductSkuIds = catalogProduct
      ? Array.from(
          new Set(
            catalogProduct.variants.flatMap((v) => v.skus.map((s) => s.id)),
          ),
        )
      : [];
    const stockBySkuId =
      allProductSkuIds.length > 0
        ? await this.fetchLiveInventoryMap(allProductSkuIds, correlationId)
        : new Map<string, number>();

    // Determine target size using SizeLadderResolver (measurements + sizeChart when provided!)
    const effectiveDirection =
      input.fitDirection ??
      (input.explicitTargetSize
        ? SizeExchangeFitDirection.EXACT
        : SizeExchangeFitDirection.LARGER);

    let targetSize: string | null = null;
    let isFreeSize = SizeLadderResolver.isFreeSizeCode(normalizedCurrentSize);
    let boundaryReached = false;
    let boundaryDirection: 'MIN' | 'MAX' | null = null;
    let resolvedFitDirection: SizeExchangeFitDirection | null =
      input.fitDirection ?? null;
    let ladderExplanationVi = '';

    if (input.explicitTargetSize) {
      const stepRes = SizeLadderResolver.resolveSizeStep({
        currentSize: normalizedCurrentSize,
        direction: effectiveDirection,
        stepCount: input.stepCount,
        explicitTargetSize: input.explicitTargetSize,
        availableSizes: sameColorSizes,
      });
      targetSize = stepRes.targetSize;
      isFreeSize = stepRes.isFreeSize;
      boundaryReached = stepRes.boundaryReached !== null;
      boundaryDirection = stepRes.boundaryReached;
      ladderExplanationVi = stepRes.explanationVi;
      if (!resolvedFitDirection) {
        resolvedFitDirection =
          stepRes.stepDelta > 0
            ? SizeExchangeFitDirection.LARGER
            : stepRes.stepDelta < 0
              ? SizeExchangeFitDirection.SMALLER
              : SizeExchangeFitDirection.EXACT;
      }
    } else if (
      hasAnyMeasurementValue(input.measurements) &&
      catalogProduct &&
      catalogProduct.sizeChartRows.length > 0
    ) {
      const fitComplaint =
        input.fitDirection === SizeExchangeFitDirection.LARGER ||
        input.fitDirection === SizeExchangeFitDirection.SMALLER
          ? input.fitDirection
          : null;
      const recRes = SizeLadderResolver.recommendSizeByMeasurements(
        { rows: catalogProduct.sizeChartRows },
        input.measurements,
        normalizedCurrentSize,
        fitComplaint,
      );

      if (recRes.status === 'FREESIZE_NO_STEPS') {
        isFreeSize = true;
        targetSize = null;
        ladderExplanationVi = recRes.explanationVi;
      } else if (
        recRes.status === 'BOUNDARY_MAX_REACHED' ||
        recRes.status === 'BOUNDARY_MIN_REACHED'
      ) {
        boundaryReached = true;
        boundaryDirection = recRes.boundaryReached;
        targetSize = null;
        ladderExplanationVi = recRes.explanationVi;
      } else if (recRes.matched && recRes.targetSize) {
        const verifiedOnProduct = SizeLadderResolver.resolveSizeStep({
          currentSize: normalizedCurrentSize,
          direction: effectiveDirection,
          explicitTargetSize: recRes.targetSize,
          availableSizes: sameColorSizes,
        });
        targetSize = verifiedOnProduct.targetSize ?? recRes.targetSize;
        isFreeSize = verifiedOnProduct.isFreeSize;
        boundaryReached = verifiedOnProduct.boundaryReached !== null;
        boundaryDirection = verifiedOnProduct.boundaryReached;
        ladderExplanationVi = recRes.explanationVi;
        if (!resolvedFitDirection) {
          resolvedFitDirection =
            verifiedOnProduct.stepDelta > 0
              ? SizeExchangeFitDirection.LARGER
              : verifiedOnProduct.stepDelta < 0
                ? SizeExchangeFitDirection.SMALLER
                : SizeExchangeFitDirection.EXACT;
        }
      } else {
        const fallbackStep = SizeLadderResolver.resolveSizeStep({
          currentSize: normalizedCurrentSize,
          direction: effectiveDirection,
          stepCount: input.stepCount,
          availableSizes: sameColorSizes,
        });
        targetSize = fallbackStep.targetSize;
        isFreeSize = fallbackStep.isFreeSize;
        boundaryReached = fallbackStep.boundaryReached !== null;
        boundaryDirection = fallbackStep.boundaryReached;
        ladderExplanationVi = fallbackStep.explanationVi;
        if (!resolvedFitDirection) {
          resolvedFitDirection = effectiveDirection;
        }
      }
    } else {
      const stepRes = SizeLadderResolver.resolveSizeStep({
        currentSize: normalizedCurrentSize,
        direction: effectiveDirection,
        stepCount: input.stepCount,
        availableSizes: sameColorSizes,
      });
      targetSize = stepRes.targetSize;
      isFreeSize = stepRes.isFreeSize;
      boundaryReached = stepRes.boundaryReached !== null;
      boundaryDirection = stepRes.boundaryReached;
      ladderExplanationVi = stepRes.explanationVi;
      if (!resolvedFitDirection) {
        resolvedFitDirection = effectiveDirection;
      }
    }

    const normTargetSize = targetSize
      ? SizeLadderResolver.normalizeSizeCode(targetSize)
      : null;

    const currentSku = sameColorVariant
      ? sameColorVariant.skus.find(
          (s) =>
            s.id === item.skuId ||
            SizeLadderResolver.normalizeSizeCode(s.sizeCode) === normalizedCurrentSize,
        ) ?? null
      : null;

    const targetSku =
      sameColorVariant && normTargetSize
        ? sameColorVariant.skus.find(
            (s) => SizeLadderResolver.normalizeSizeCode(s.sizeCode) === normTargetSize,
          ) ?? null
        : null;

    const currentPriceVnd =
      currentSku?.salePriceVnd ?? currentSku?.basePriceVnd ?? item.unitPriceVnd;
    const targetPriceVnd =
      targetSku?.salePriceVnd ?? targetSku?.basePriceVnd ?? currentPriceVnd;
    const priceDifferenceVnd = targetSku
      ? Math.round(targetPriceVnd - currentPriceVnd)
      : 0;

    const targetAvailableQty = targetSku
      ? (stockBySkuId.get(targetSku.id) ?? 0)
      : 0;
    const sameColorInStock = Boolean(targetSku && targetAvailableQty > 0);

    // Alternative sizes in stock (same color, excluding current size & primary target size)
    const alternativeSizesInStock: SizeExchangeAlternativeSize[] = [];
    if (sameColorVariant) {
      const sortedOtherSizeCodes = SizeLadderResolver.sortSizesByLadder(
        sameColorVariant.skus.map((s) => s.sizeCode),
        { excludeFreeSize: true },
      );
      for (const sizeCode of sortedOtherSizeCodes) {
        if (sizeCode === normalizedCurrentSize || sizeCode === normTargetSize) {
          continue;
        }
        const sku = sameColorVariant.skus.find(
          (s) => SizeLadderResolver.normalizeSizeCode(s.sizeCode) === sizeCode,
        );
        if (!sku) continue;
        const qty = stockBySkuId.get(sku.id) ?? 0;
        if (qty <= 0) continue;
        alternativeSizesInStock.push({
          skuId: sku.id,
          skuCode: sku.skuCode,
          sizeCode: sku.sizeCode,
          availableQty: qty,
          priceDifferenceVnd: Math.round(
            (sku.salePriceVnd ?? sku.basePriceVnd) - currentPriceVnd,
          ),
        });
      }
    }

    // Alternative colors of the SAME product that carry targetSize with live available_qty > 0
    const alternativeColorsInStock: SizeExchangeAlternativeColor[] = [];
    if (catalogProduct && normTargetSize) {
      for (const variant of catalogProduct.variants) {
        if (sameColorVariant && variant.id === sameColorVariant.id) {
          continue;
        }
        const matchingSku = variant.skus.find(
          (s) => SizeLadderResolver.normalizeSizeCode(s.sizeCode) === normTargetSize,
        );
        if (!matchingSku) continue;
        const qty = stockBySkuId.get(matchingSku.id) ?? 0;
        if (qty <= 0) continue;
        alternativeColorsInStock.push({
          variantId: variant.id,
          colorName: variant.colorName,
          colorHex: variant.colorHex,
          imageUrl: variant.imageUrl,
          skuId: matchingSku.id,
          skuCode: matchingSku.skuCode,
          sizeCode: matchingSku.sizeCode,
          availableQty: qty,
          priceDifferenceVnd: Math.round(
            (matchingSku.salePriceVnd ?? matchingSku.basePriceVnd) - currentPriceVnd,
          ),
        });
      }
    }

    // Determine exact resolutionStatus
    let resolutionStatus: SizeExchangeResolutionStatus;
    let reasonCode: string;
    let summaryVi: string;

    const productDisplayName = catalogProduct?.name ?? item.productName;
    const colorDisplayName = sameColorVariant?.colorName ?? item.colorName ?? null;
    const colorSuffix = colorDisplayName ? ` (màu ${colorDisplayName})` : '';

    if (remainingExchangeableQty <= 0 && existingRmaCode) {
      resolutionStatus = SizeExchangeResolutionStatus.ALREADY_HAS_ACTIVE_RMA;
      reasonCode = 'ALREADY_HAS_ACTIVE_RMA';
      summaryVi = `Sản phẩm "${productDisplayName}" thuộc đơn ${order.orderCode} đã có yêu cầu đổi/trả ${existingRmaCode}. Quý khách có thể theo dõi tiến độ xử lý trực tiếp tại trang Chi tiết đơn hàng.`;
    } else if (!target.isWithinExchangeWindow) {
      resolutionStatus = SizeExchangeResolutionStatus.OUT_OF_EXCHANGE_WINDOW;
      reasonCode = 'OUT_OF_EXCHANGE_WINDOW';
      const within365dWarranty =
        typeof target.daysSinceDelivery !== 'number' || target.daysSinceDelivery <= 365;
      summaryVi = within365dWarranty
        ? `Đơn hàng ${order.orderCode} đã giao được ${target.daysSinceDelivery} ngày, vượt quá thời hạn đổi size ${exchangeWindowDays} ngày. Tuy nhiên nếu sản phẩm phát sinh lỗi đường may, khóa kéo, cúc hoặc phụ kiện, Quý khách vẫn được Bảo hành sửa chữa miễn phí 365 ngày (WARRANTY_REPAIR) tại trang Chi tiết đơn hàng (/don-hang/${order.orderCode}).`
        : `Đơn hàng ${order.orderCode} đã giao được ${target.daysSinceDelivery} ngày, vượt quá thời hạn đổi size ${exchangeWindowDays} ngày theo chính sách của TryVibe Fashion Store.`;
    } else if (!item.isReturnable || currentSku?.isReturnable === false) {
      resolutionStatus = SizeExchangeResolutionStatus.OUT_OF_EXCHANGE_WINDOW;
      reasonCode = 'ITEM_NOT_RETURNABLE';
      summaryVi = `Sản phẩm "${productDisplayName}" thuộc đơn ${order.orderCode} nằm trong danh mục không hỗ trợ đổi trả theo chính sách của TryVibe Fashion Store.`;
    } else if (isFreeSize || boundaryReached || !normTargetSize) {
      resolutionStatus = SizeExchangeResolutionStatus.FREESIZE_OR_BOUNDARY;
      reasonCode = isFreeSize
        ? 'FREESIZE_NO_STEPS'
        : boundaryDirection === 'MAX'
          ? 'BOUNDARY_MAX_REACHED'
          : boundaryDirection === 'MIN'
            ? 'BOUNDARY_MIN_REACHED'
            : 'UNRECOGNIZED_SIZE';
      summaryVi =
        ladderExplanationVi ||
        `Sản phẩm "${productDisplayName}" hiện ở Size ${normalizedCurrentSize} nên không có bậc size phù hợp để đổi trực tiếp.`;
    } else if (sameColorInStock && targetSku) {
      resolutionStatus = SizeExchangeResolutionStatus.READY_TO_EXCHANGE;
      reasonCode = 'READY_TO_EXCHANGE';
      summaryVi = `Đơn ${order.orderCode} – "${productDisplayName}"${colorSuffix} đủ điều kiện đổi từ Size ${normalizedCurrentSize} sang Size ${normTargetSize} (hiện còn ${targetAvailableQty} sản phẩm tại kho, còn ${target.remainingReturnDays} ngày trong hạn đổi ${exchangeWindowDays} ngày).`;
    } else {
      resolutionStatus = SizeExchangeResolutionStatus.TARGET_SIZE_OUT_OF_STOCK;
      reasonCode = 'TARGET_SIZE_OUT_OF_STOCK';
      summaryVi =
        alternativeColorsInStock.length > 0
          ? `"${productDisplayName}"${colorSuffix} hiện tạm hết Size ${normTargetSize}, nhưng vẫn còn Size ${normTargetSize} ở ${alternativeColorsInStock.length} màu khác (${alternativeColorsInStock.map((c) => c.colorName).join(', ')}). Quý khách có thể chọn đổi sang màu còn hàng hoặc đăng ký nhận thông báo khi về hàng.`
          : `"${productDisplayName}"${colorSuffix} hiện tạm hết Size ${normTargetSize} tại kho. Quý khách có thể đăng ký nhận thông báo khi về hàng hoặc nhờ chuyên viên CSKH hỗ trợ thêm.`;
    }

    const card = SizeExchangeCandidateCardSchema.parse({
      type: 'SIZE_EXCHANGE_CARD',
      resolutionStatus,
      orderId: order.id,
      orderCode: order.orderCode,
      orderItemId: item.id,
      productId: item.productId,
      productName: productDisplayName,
      productSlug: catalogProduct?.slug ?? item.productSlug,
      productImageUrl: item.imageUrl ?? sameColorVariant?.imageUrl ?? null,
      colorName: colorDisplayName,
      currentSkuId: item.skuId,
      currentSkuCode: item.skuCode,
      currentSize: normalizedCurrentSize,
      targetSize: normTargetSize,
      targetSkuId: targetSku?.id ?? null,
      targetSkuCode: targetSku?.skuCode ?? null,
      availableQty: targetAvailableQty,
      sameColorInStock,
      isFreeSize,
      boundaryReached,
      boundaryDirection,
      remainingReturnDays: target.remainingReturnDays,
      daysSinceDelivery: target.daysSinceDelivery,
      exchangeWindowDays,
      remainingExchangeableQty:
        !item.isReturnable || currentSku?.isReturnable === false
          ? 0
          : remainingExchangeableQty,
      priceDifferenceVnd,
      fitDirection: resolvedFitDirection,
      existingRmaCode,
      existingRmaStatus,
      selectableItems: [],
      alternativeSizesInStock,
      alternativeColorsInStock,
      policySummaryVi,
      submittedRmaCode: null,
      submittedRmaStatus: null,
    });

    const response = this.finalizeEvaluateResponse({
      resolutionStatus,
      card,
      reasonCode,
      summaryVi,
    });

    if (input.sessionId) {
      await this.syncSessionContextNonFatal({
        sessionId: input.sessionId,
        user,
        clientIp,
        correlationId,
        card: response.card,
      });
    }

    return response;
  }

  async submitQuickSizeExchange(
    user: JwtAccessPayload,
    rawInput: QuickSizeExchangeSubmit,
    req: AuthenticatedRequest | undefined,
    correlationId: string,
    nowMs: number = Date.now(),
  ): Promise<QuickSizeExchangeSubmitResponse> {
    const input = QuickSizeExchangeSubmitSchema.parse(rawInput);
    const clientIp = req ? this.proxy.extractClientIp(req) : '127.0.0.1';
    const normalizedOrderCode = input.orderCode.trim().toUpperCase();

    // 1. Re-verify strict ownership `order.userId === user.sub`
    const order = await this.fetchCustomerOrderByCodeOrThrow({
      user,
      orderCode: normalizedOrderCode,
      req,
      clientIp,
      correlationId,
    });

    // 2. Re-verify order delivered status
    if (!DELIVERED_ORDER_STATUSES.has(order.status)) {
      throw this.buildHttpError(
        HttpStatus.BAD_REQUEST,
        ErrorCode.ORDER_NOT_DELIVERED,
        `Đơn hàng ${order.orderCode} hiện ở trạng thái ${translateOrderStatusVi(order.status)}, chỉ hỗ trợ đổi size sau khi đã giao hàng thành công.`,
        correlationId,
      );
    }

    // 3. Re-verify exchange window (7d standard / 14d VIP)
    const exchangeWindowDays = resolveExchangeWindowDays(user.loyaltyTier);
    const windowMetrics = computeOrderWindowMetrics(order, exchangeWindowDays, nowMs);
    if (!windowMetrics.isWithinExchangeWindow) {
      const within365dWarranty =
        typeof windowMetrics.daysSinceDelivery !== 'number' ||
        windowMetrics.daysSinceDelivery <= 365;
      throw this.buildHttpError(
        HttpStatus.BAD_REQUEST,
        ErrorCode.RMA_WINDOW_EXPIRED,
        within365dWarranty
          ? `Đơn hàng ${order.orderCode} đã giao được ${windowMetrics.daysSinceDelivery} ngày, vượt quá thời hạn đổi size ${exchangeWindowDays} ngày. Nếu sản phẩm gặp lỗi đường may, khóa kéo, cúc hoặc phụ kiện, Quý khách vui lòng gửi yêu cầu Bảo hành sửa chữa miễn phí 365 ngày (WARRANTY_REPAIR) tại /don-hang/${order.orderCode}.`
          : `Đơn hàng ${order.orderCode} đã giao được ${windowMetrics.daysSinceDelivery} ngày, vượt quá thời hạn đổi size ${exchangeWindowDays} ngày.`,
        correlationId,
        {
          daysSinceDelivery: windowMetrics.daysSinceDelivery,
          exchangeWindowDays,
          warrantyEligible365d: within365dWarranty,
        },
      );
    }

    // 4. Locate order item & re-verify returnable + remainingExchangeableQty >= qty
    const item = order.items.find((entry) => entry.id === input.orderItemId);
    if (!item) {
      throw this.buildHttpError(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy sản phẩm yêu cầu trong đơn hàng ${order.orderCode}.`,
        correlationId,
      );
    }

    if (!item.isReturnable) {
      throw this.buildHttpError(
        HttpStatus.BAD_REQUEST,
        ErrorCode.RMA_NOT_RETURNABLE,
        'Sản phẩm này không thuộc diện hỗ trợ đổi size theo chính sách của TryVibe Fashion Store.',
        correlationId,
      );
    }

    const existingRmas = await this.fetchCustomerOrderRmas({
      user,
      orderCode: order.orderCode,
      req,
      clientIp,
      correlationId,
    });
    const { activeOrCompletedRmaQty, existingRmaCode } = computeRmaUsageForItem(
      existingRmas,
      item,
    );
    const remainingExchangeableQty = Math.max(
      0,
      item.qty - item.cancelledQty - activeOrCompletedRmaQty,
    );

    if (remainingExchangeableQty < input.qty) {
      throw this.buildHttpError(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        existingRmaCode
          ? `Sản phẩm "${item.productName}" trong đơn ${order.orderCode} đã có yêu cầu đổi/trả ${existingRmaCode} (còn lại ${remainingExchangeableQty} sản phẩm có thể đổi).`
          : `Số lượng đổi size (${input.qty}) vượt quá số lượng còn lại đủ điều kiện đổi (${remainingExchangeableQty}).`,
        correlationId,
        {
          orderCode: order.orderCode,
          orderItemId: item.id,
          remainingExchangeableQty,
          ...(existingRmaCode ? { existingRmaCode } : {}),
        },
      );
    }

    // 5. Re-verify live inventory `available_qty >= qty` (> 0) for targetSkuId
    const stockBySkuId = await this.fetchLiveInventoryMap(
      [input.targetSkuId],
      correlationId,
    );
    const liveAvailableQty = stockBySkuId.get(input.targetSkuId) ?? 0;
    if (liveAvailableQty < input.qty || liveAvailableQty <= 0) {
      throw this.buildHttpError(
        HttpStatus.CONFLICT,
        ErrorCode.INSUFFICIENT_STOCK,
        `Size ${input.targetSize} Quý khách chọn hiện vừa hết hàng tại kho (tồn khả dụng: ${liveAvailableQty}). Vui lòng chọn màu khác còn hàng hoặc đăng ký nhận thông báo khi về hàng nhé.`,
        correlationId,
        {
          targetSkuId: input.targetSkuId,
          targetSize: input.targetSize,
          availableQty: liveAvailableQty,
        },
      );
    }

    // 6. Map fit reason code & call services/order-rma (:4006) POST /v1/orders/:orderCode/rma
    const fromSize =
      SizeLadderResolver.normalizeSizeCode(item.sizeCode) || item.sizeCode;
    const normalizedTargetSize =
      SizeLadderResolver.normalizeSizeCode(input.targetSize) || input.targetSize;

    const reasonCode = this.resolveRmaReasonCode(
      fromSize,
      normalizedTargetSize,
      input.fitDirection,
    );

    const customerNoteParts = [
      `Đổi size qua TryVibe AI: Size ${fromSize} → Size ${normalizedTargetSize}.`,
    ];
    if (input.reasonNote && input.reasonNote.trim().length > 0) {
      customerNoteParts.push(input.reasonNote.trim());
    }
    const customerNote = customerNoteParts.join(' ').slice(0, 500);

    const rmaPayload = {
      orderItemId: item.id,
      skuId: item.skuId,
      qty: input.qty,
      type: RmaType.SIZE_EXCHANGE,
      rmaType: RmaType.SIZE_EXCHANGE,
      exchangeMode: RmaExchangeMode.STANDARD_QC,
      reasonCode,
      targetSkuId: input.targetSkuId,
      replacementSkuId: input.targetSkuId,
      customerNote,
    };

    const rmaRes = await this.proxy.request({
      method: 'POST',
      url: `${this.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(order.orderCode)}/rma`,
      req,
      body: rmaPayload,
      correlationId,
      timeoutMs: UPSTREAM_TIMEOUT_MS,
      disableRetry: true,
      extraHeaders: this.buildCustomerOrderHeaders(user, clientIp, correlationId),
    });

    if (!rmaRes.ok) {
      const upstreamStatus =
        rmaRes.status >= 400 && rmaRes.status < 600
          ? rmaRes.status
          : HttpStatus.BAD_GATEWAY;
      const upstreamCode = extractUpstreamErrorCode(
        rmaRes.body,
        upstreamStatus === HttpStatus.CONFLICT
          ? ErrorCode.CONFLICT
          : ErrorCode.INTERNAL_ERROR,
      );
      const upstreamMessage = extractUpstreamErrorMessage(
        rmaRes.body,
        upstreamStatus === HttpStatus.CONFLICT
          ? `Sản phẩm trong đơn ${order.orderCode} đã có yêu cầu đổi/trả đang xử lý.`
          : 'Không thể tạo yêu cầu đổi size vào lúc này. Vui lòng thử lại sau.',
      );
      throw this.buildHttpError(
        upstreamStatus,
        upstreamCode,
        upstreamMessage,
        correlationId,
      );
    }

    const rmaData = asRecord(
      stripStorefrontSensitiveFields(
        redactRestrictedFields(unwrapData(rmaRes.body), [Role.CUSTOMER]),
      ),
    );
    const rmaId = toOptionalString(rmaData?.id) ?? `rma-${Date.now()}`;
    const rmaCode =
      toOptionalString(rmaData?.rmaCode ?? rmaData?.rma_code) ?? rmaId;
    const rmaStatus =
      toOptionalUpper(rmaData?.status) ?? 'RMA_REQUESTED';
    const createdAt =
      toOptionalIso(rmaData?.createdAt ?? rmaData?.created_at) ??
      new Date(nowMs).toISOString();

    // 7. Non-fatally link RMA code & sizeExchangeContext onto chat session in mcp-copilot (:4010)
    //    AND immediately trigger Zero-Click Auto-Dispatch to an online ORDER_STAFF specialist
    let autoDispatched = false;
    let assignedAgentName: string | null = null;
    let sessionStatus: ChatSessionStatus | null = null;

    if (input.sessionId && input.sessionId.trim().length > 0) {
      const sessionContext = SizeExchangeSessionContextSchema.parse({
        orderCode: order.orderCode,
        productName: item.productName,
        colorName: item.colorName,
        currentSize: fromSize,
        targetSize: normalizedTargetSize,
        targetAvailableQty: liveAvailableQty,
        resolutionStatus: SizeExchangeResolutionStatus.ALREADY_HAS_ACTIVE_RMA,
        rmaCode,
        rmaStatus,
        remainingReturnDays: windowMetrics.remainingReturnDays,
        daysSinceDelivery: windowMetrics.daysSinceDelivery,
        exchangeWindowDays,
        fitDirection: input.fitDirection ?? null,
        updatedAt: new Date(nowMs).toISOString(),
      });
      await this.postSessionContextNonFatal({
        sessionId: input.sessionId,
        user,
        clientIp,
        correlationId,
        sizeExchangeContext: sessionContext,
      });

      const autoDispatchOutcome = await this.postAutoDispatchSessionNonFatal({
        sessionId: input.sessionId,
        user,
        clientIp,
        correlationId,
        orderCode: order.orderCode,
        rmaCode,
        productName: item.productName,
        fromSize,
        targetSize: normalizedTargetSize,
      });
      autoDispatched = autoDispatchOutcome.autoDispatched;
      assignedAgentName = autoDispatchOutcome.assignedAgentName;
      sessionStatus = autoDispatchOutcome.sessionStatus;
    }

    const summaryVi =
      autoDispatched && sessionStatus === ChatSessionStatus.AGENT_HANDLING
        ? `Đã tạo yêu cầu đổi từ Size ${fromSize} sang Size ${normalizedTargetSize} cho đơn ${order.orderCode} (Mã yêu cầu: ${rmaCode}) và tự động phân công chuyên viên CSKH${assignedAgentName ? ` (${assignedAgentName})` : ''} hỗ trợ Quý khách. Quý khách vui lòng giữ nguyên tem mác, chưa qua giặt ủi để TryVibe Fashion Store xử lý nhanh nhất nhé.`
        : autoDispatched
          ? `Đã tạo yêu cầu đổi từ Size ${fromSize} sang Size ${normalizedTargetSize} cho đơn ${order.orderCode} (Mã yêu cầu: ${rmaCode}) và tự động kết nối tới đội ngũ CSKH TryVibe Fashion Store. Quý khách vui lòng giữ nguyên tem mác, chưa qua giặt ủi để được hỗ trợ nhanh nhất nhé.`
          : `Đã tạo yêu cầu đổi từ Size ${fromSize} sang Size ${normalizedTargetSize} cho đơn ${order.orderCode} (Mã yêu cầu: ${rmaCode}). Quý khách vui lòng giữ nguyên tem mác, chưa qua giặt ủi để TryVibe Fashion Store hỗ trợ xử lý nhanh nhất nhé.`;

    const response = QuickSizeExchangeSubmitResponseSchema.parse({
      rmaId,
      rmaCode,
      rmaType: 'SIZE_EXCHANGE',
      status: rmaStatus,
      orderCode: order.orderCode,
      fromSize,
      targetSize: normalizedTargetSize,
      targetSkuId: input.targetSkuId,
      createdAt,
      detailHref: `/don-hang/${encodeURIComponent(order.orderCode)}`,
      summaryVi,
      autoDispatched,
      assignedAgentName,
      sessionStatus,
    });

    return stripStorefrontSensitiveFields(
      redactRestrictedFields(response, [Role.CUSTOMER]),
    );
  }

  private resolveRmaReasonCode(
    fromSize: string,
    targetSize: string,
    fitDirection: SizeExchangeFitDirection | undefined,
  ): RmaReasonCode {
    if (fitDirection === SizeExchangeFitDirection.LARGER) {
      return RmaReasonCode.SAI_KICH_CO_CHAT;
    }
    if (fitDirection === SizeExchangeFitDirection.SMALLER) {
      return RmaReasonCode.SAI_KICH_CO_RONG;
    }
    const inferred = SizeLadderResolver.resolveSizeStep({
      currentSize: fromSize,
      direction: SizeExchangeFitDirection.EXACT,
      explicitTargetSize: targetSize,
    });
    if (inferred.stepDelta > 0) {
      return RmaReasonCode.SAI_KICH_CO_CHAT;
    }
    if (inferred.stepDelta < 0) {
      return RmaReasonCode.SAI_KICH_CO_RONG;
    }
    return RmaReasonCode.KHAC;
  }

  private finalizeEvaluateResponse(
    raw: EvaluateSizeExchangeResponse,
  ): EvaluateSizeExchangeResponse {
    const redacted = stripStorefrontSensitiveFields(
      redactRestrictedFields(raw, [Role.CUSTOMER]),
    );
    return EvaluateSizeExchangeResponseSchema.parse(redacted);
  }

  private buildCustomerOrderHeaders(
    user: JwtAccessPayload,
    clientIp: string,
    correlationId: string,
  ): Record<string, string> {
    return {
      'x-user-id': user.sub,
      'x-user-email': user.email,
      'x-user-roles': Role.CUSTOMER,
      'x-actor-roles': Role.CUSTOMER,
      'x-loyalty-tier': user.loyaltyTier,
      'x-client-ip': clientIp,
      'X-Forwarded-For': clientIp,
      'x-correlation-id': correlationId,
    };
  }

  private async fetchCustomerOwnOrders(params: {
    user: JwtAccessPayload;
    req?: AuthenticatedRequest;
    clientIp: string;
    correlationId: string;
  }): Promise<NormalizedOrder[]> {
    let res: ProxyResponseResult;
    try {
      res = await this.proxy.request({
        method: 'GET',
        url: `${this.config.orderRmaServiceUrl}/v1/orders/me`,
        req: params.req,
        correlationId: params.correlationId,
        timeoutMs: UPSTREAM_TIMEOUT_MS,
        extraHeaders: this.buildCustomerOrderHeaders(
          params.user,
          params.clientIp,
          params.correlationId,
        ),
      });
    } catch (err) {
      this.logger.warn(
        {
          correlationId: params.correlationId,
          err: err instanceof Error ? err.message : String(err),
        },
        'Failed to fetch customer orders from order-rma for size exchange',
      );
      throw this.buildHttpError(
        HttpStatus.SERVICE_UNAVAILABLE,
        ErrorCode.DEPENDENCY_UNAVAILABLE,
        'Hệ thống đơn hàng đang tạm bận, Quý khách vui lòng thử lại sau ít phút.',
        params.correlationId,
      );
    }

    if (!res.ok) {
      if (res.status === HttpStatus.UNAUTHORIZED) {
        throw this.buildHttpError(
          HttpStatus.UNAUTHORIZED,
          ErrorCode.AUTH_REQUIRED_FOR_SERVICE,
          'Vui lòng đăng nhập để kiểm tra đơn hàng và đổi size.',
          params.correlationId,
        );
      }
      throw this.buildHttpError(
        HttpStatus.SERVICE_UNAVAILABLE,
        ErrorCode.DEPENDENCY_UNAVAILABLE,
        'Không thể tra cứu lịch sử đơn hàng lúc này. Vui lòng thử lại sau ít phút.',
        params.correlationId,
      );
    }

    const rawOrders = extractRecordList(res.body, ['orders', 'items']);
    const ownedOrders: NormalizedOrder[] = [];
    for (const raw of rawOrders) {
      const normalized = normalizeOrderRecord(raw);
      if (!normalized) continue;
      // Defense-in-depth strict ownership check
      if (!isOrderOwnedByUser(normalized.userId, params.user.sub, false)) {
        continue;
      }
      ownedOrders.push(normalized);
    }
    return ownedOrders;
  }

  private async fetchCustomerOrderByCodeOrThrow(params: {
    user: JwtAccessPayload;
    orderCode: string;
    req?: AuthenticatedRequest;
    clientIp: string;
    correlationId: string;
  }): Promise<NormalizedOrder> {
    let res: ProxyResponseResult;
    try {
      res = await this.proxy.request({
        method: 'GET',
        url: `${this.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(params.orderCode)}`,
        req: params.req,
        correlationId: params.correlationId,
        timeoutMs: UPSTREAM_TIMEOUT_MS,
        extraHeaders: this.buildCustomerOrderHeaders(
          params.user,
          params.clientIp,
          params.correlationId,
        ),
      });
    } catch (err) {
      this.logger.warn(
        {
          correlationId: params.correlationId,
          orderCode: params.orderCode,
          err: err instanceof Error ? err.message : String(err),
        },
        'Failed to fetch order by code from order-rma for size exchange',
      );
      throw this.buildHttpError(
        HttpStatus.SERVICE_UNAVAILABLE,
        ErrorCode.DEPENDENCY_UNAVAILABLE,
        'Hệ thống đơn hàng đang tạm bận, Quý khách vui lòng thử lại sau ít phút.',
        params.correlationId,
      );
    }

    if (res.status === HttpStatus.FORBIDDEN) {
      // Zero-IDOR: generic message revealing ZERO details about foreign order
      throw this.buildHttpError(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Bạn không có quyền truy cập hoặc tạo yêu cầu đổi size cho đơn hàng này.',
        params.correlationId,
      );
    }

    if (res.status === HttpStatus.NOT_FOUND) {
      throw this.buildHttpError(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        'Không tìm thấy đơn hàng thuộc tài khoản của bạn.',
        params.correlationId,
      );
    }

    if (!res.ok) {
      throw this.buildHttpError(
        HttpStatus.SERVICE_UNAVAILABLE,
        ErrorCode.DEPENDENCY_UNAVAILABLE,
        'Không thể tra cứu thông tin đơn hàng lúc này. Vui lòng thử lại sau ít phút.',
        params.correlationId,
      );
    }

    const dataObj = asRecord(unwrapData(res.body));
    const normalized = dataObj ? normalizeOrderRecord(dataObj) : null;
    if (!normalized) {
      throw this.buildHttpError(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        'Không tìm thấy đơn hàng thuộc tài khoản của bạn.',
        params.correlationId,
      );
    }

    // Strict Zero-IDOR defense-in-depth: ALWAYS verify order.userId === user.sub!
    if (!isOrderOwnedByUser(normalized.userId, params.user.sub, true)) {
      throw this.buildHttpError(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Bạn không có quyền truy cập hoặc tạo yêu cầu đổi size cho đơn hàng này.',
        params.correlationId,
      );
    }

    return normalized;
  }

  private async fetchCustomerOrderRmas(params: {
    user: JwtAccessPayload;
    orderCode: string;
    req?: AuthenticatedRequest;
    clientIp: string;
    correlationId: string;
  }): Promise<NormalizedRma[]> {
    try {
      const res = await this.proxy.request({
        method: 'GET',
        url: `${this.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(params.orderCode)}/rma`,
        req: params.req,
        correlationId: params.correlationId,
        timeoutMs: UPSTREAM_TIMEOUT_MS,
        extraHeaders: this.buildCustomerOrderHeaders(
          params.user,
          params.clientIp,
          params.correlationId,
        ),
      });
      if (!res.ok) {
        return [];
      }
      return extractRecordList(res.body, ['rmas', 'items'])
        .map((rec) => normalizeRmaRecord(rec))
        .filter((entry): entry is NormalizedRma => Boolean(entry));
    } catch (err) {
      this.logger.warn(
        {
          correlationId: params.correlationId,
          orderCode: params.orderCode,
          err: err instanceof Error ? err.message : String(err),
        },
        'Non-fatal error fetching order RMAs during size exchange check',
      );
      return [];
    }
  }

  private async fetchCatalogProduct(params: {
    productId: string;
    productSlug: string | null;
    correlationId: string;
  }): Promise<NormalizedCatalogProduct | null> {
    const baseUrl = this.config.upstreams.catalogLookbookUrl;
    const candidateUrls: string[] = [
      `${baseUrl}/v1/catalog/admin/products/${encodeURIComponent(params.productId)}`,
    ];
    if (params.productSlug) {
      candidateUrls.push(
        `${baseUrl}/v1/catalog/products/${encodeURIComponent(params.productSlug)}`,
      );
    }

    for (const url of candidateUrls) {
      try {
        const res = await this.proxy.request({
          method: 'GET',
          url,
          correlationId: params.correlationId,
          timeoutMs: UPSTREAM_TIMEOUT_MS,
          extraHeaders: {
            'x-correlation-id': params.correlationId,
          },
        });
        if (!res.ok) {
          continue;
        }
        const normalized = normalizeCatalogProduct(res.body);
        if (normalized) {
          return normalized;
        }
      } catch (err) {
        this.logger.warn(
          {
            correlationId: params.correlationId,
            productId: params.productId,
            url,
            err: err instanceof Error ? err.message : String(err),
          },
          'Non-fatal error fetching catalog product variants for size exchange',
        );
      }
    }

    return null;
  }

  private async fetchLiveInventoryMap(
    skuIds: readonly string[],
    correlationId: string,
  ): Promise<Map<string, number>> {
    const uniqueSkuIds = Array.from(
      new Set(skuIds.map((id) => id.trim()).filter((id) => id.length > 0)),
    );
    if (uniqueSkuIds.length === 0) {
      return new Map();
    }

    try {
      const res = await this.proxy.request({
        method: 'POST',
        url: `${this.config.inventoryServiceUrl}/v1/inventory/availability/batch`,
        body: { skuIds: uniqueSkuIds },
        correlationId,
        timeoutMs: UPSTREAM_TIMEOUT_MS,
        extraHeaders: {
          'x-correlation-id': correlationId,
        },
      });
      if (!res.ok) {
        return new Map();
      }
      return parseInventoryAvailabilityMap(res.body);
    } catch (err) {
      this.logger.warn(
        {
          correlationId,
          skuCount: uniqueSkuIds.length,
          err: err instanceof Error ? err.message : String(err),
        },
        'Non-fatal error fetching live inventory availability for size exchange (fail-closed to 0 stock)',
      );
      return new Map();
    }
  }

  private async syncSessionContextNonFatal(params: {
    sessionId: string;
    user: JwtAccessPayload;
    clientIp: string;
    correlationId: string;
    card: SizeExchangeCandidateCard;
  }): Promise<void> {
    const context = SizeExchangeSessionContextSchema.parse({
      orderCode: params.card.orderCode ?? null,
      productName: params.card.productName ?? null,
      colorName: params.card.colorName ?? null,
      currentSize: params.card.currentSize ?? null,
      targetSize: params.card.targetSize ?? null,
      targetAvailableQty: params.card.availableQty,
      resolutionStatus: params.card.resolutionStatus,
      rmaCode: params.card.submittedRmaCode ?? params.card.existingRmaCode ?? null,
      rmaStatus: params.card.submittedRmaStatus ?? params.card.existingRmaStatus ?? null,
      remainingReturnDays: params.card.remainingReturnDays,
      daysSinceDelivery: params.card.daysSinceDelivery,
      exchangeWindowDays: params.card.exchangeWindowDays,
      fitDirection: params.card.fitDirection,
      updatedAt: new Date().toISOString(),
    });

    await this.postSessionContextNonFatal({
      sessionId: params.sessionId,
      user: params.user,
      clientIp: params.clientIp,
      correlationId: params.correlationId,
      sizeExchangeContext: context,
    });
  }

  private async postSessionContextNonFatal(params: {
    sessionId: string;
    user: JwtAccessPayload;
    clientIp: string;
    correlationId: string;
    sizeExchangeContext: SizeExchangeSessionContext;
  }): Promise<void> {
    const trimmedSessionId = params.sessionId.trim();
    if (!trimmedSessionId) {
      return;
    }

    const safeContext = stripStorefrontSensitiveFields(
      redactRestrictedFields(params.sizeExchangeContext, [Role.CUSTOMER]),
    );

    try {
      const res = await this.proxy.request({
        method: 'POST',
        url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/sessions/${encodeURIComponent(trimmedSessionId)}/size-exchange-context`,
        body: {
          sizeExchangeContext: safeContext,
          userId: params.user.sub,
        },
        correlationId: params.correlationId,
        timeoutMs: SESSION_SYNC_TIMEOUT_MS,
        disableRetry: true,
        extraHeaders: {
          'x-internal-secret': this.config.internalServiceSecret,
          'x-user-id': params.user.sub,
          'x-user-email': params.user.email,
          'x-user-roles': Role.CUSTOMER,
          'x-actor-roles': Role.CUSTOMER,
          'x-loyalty-tier': params.user.loyaltyTier,
          'x-client-ip': params.clientIp,
          'X-Forwarded-For': params.clientIp,
          'x-correlation-id': params.correlationId,
        },
      });
      if (!res.ok) {
        this.logger.warn(
          {
            sessionId: trimmedSessionId,
            correlationId: params.correlationId,
            status: res.status,
          },
          'Non-fatal HTTP error syncing sizeExchangeContext to mcp-copilot',
        );
      }
    } catch (err) {
      this.logger.warn(
        {
          sessionId: trimmedSessionId,
          correlationId: params.correlationId,
          err: err instanceof Error ? err.message : String(err),
        },
        'Non-fatal failure syncing sizeExchangeContext to mcp-copilot',
      );
    }
  }

  private sanitizeCustomerFacingAgentDisplayName(raw: unknown): string | null {
    const candidate = toOptionalString(raw);
    if (!candidate) {
      return null;
    }
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(candidate)) {
      return 'Chuyên viên CSKH TryVibe';
    }
    return candidate.slice(0, 120);
  }

  private async postAutoDispatchSessionNonFatal(params: {
    sessionId: string;
    user: JwtAccessPayload;
    clientIp: string;
    correlationId: string;
    orderCode: string;
    rmaCode: string;
    productName: string;
    fromSize: string;
    targetSize: string;
  }): Promise<{
    autoDispatched: boolean;
    assignedAgentName: string | null;
    sessionStatus: ChatSessionStatus | null;
  }> {
    const trimmedSessionId = params.sessionId.trim();
    if (!trimmedSessionId) {
      return {
        autoDispatched: false,
        assignedAgentName: null,
        sessionStatus: null,
      };
    }

    const dispatchBody = InternalAutoDispatchSessionRequestSchema.parse({
      reason: ChatAutoDispatchReason.SIZE_EXCHANGE_RMA_CREATED,
      orderCode: params.orderCode,
      rmaCode: params.rmaCode,
      productName: params.productName,
      fromSize: params.fromSize,
      targetSize: params.targetSize,
      issueType: 'SIZE_EXCHANGE',
      summaryVi: `Đơn #${params.orderCode} · ${params.productName} · Đổi Size ${params.fromSize} → Size ${params.targetSize} · Mã phiếu ${params.rmaCode}`,
      customerFacingNoticeVi: `Đã tạo phiếu đổi size ${params.rmaCode} cho đơn #${params.orderCode} (${params.productName} · Size ${params.fromSize} → Size ${params.targetSize}). Quý khách vui lòng giữ nguyên tem mác, chưa qua giặt ủi hoặc chỉnh sửa; hệ thống đã tự động kết nối chuyên viên CSKH TryVibe Fashion Store vào phiên chat này để kiểm duyệt và hẹn lịch thu hồi – giao đổi cho Quý khách ngay.`,
      actorId: params.user.sub,
      actorRole: Role.CUSTOMER,
    });

    try {
      const res = await this.proxy.request({
        method: 'POST',
        url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/sessions/${encodeURIComponent(trimmedSessionId)}/auto-dispatch`,
        body: dispatchBody,
        correlationId: params.correlationId,
        timeoutMs: SESSION_SYNC_TIMEOUT_MS,
        disableRetry: true,
        extraHeaders: {
          'x-internal-secret': this.config.internalServiceSecret,
          'x-user-id': params.user.sub,
          'x-user-email': params.user.email,
          'x-user-roles': Role.CUSTOMER,
          'x-actor-roles': Role.CUSTOMER,
          'x-loyalty-tier': params.user.loyaltyTier,
          'x-client-ip': params.clientIp,
          'X-Forwarded-For': params.clientIp,
          'x-correlation-id': params.correlationId,
        },
      });

      if (!res.ok) {
        this.logger.warn(
          {
            sessionId: trimmedSessionId,
            correlationId: params.correlationId,
            status: res.status,
            rmaCode: params.rmaCode,
          },
          'Non-fatal HTTP error invoking zero-click auto-dispatch on mcp-copilot after size exchange RMA creation',
        );
        return {
          autoDispatched: false,
          assignedAgentName: null,
          sessionStatus: null,
        };
      }

      const safeData = asRecord(
        stripStorefrontSensitiveFields(
          redactRestrictedFields(unwrapData(res.body), [Role.CUSTOMER]),
        ),
      );
      const nestedSession = asRecord(safeData?.session);
      const rawSessionStatus = toOptionalUpper(
        safeData?.sessionStatus ?? nestedSession?.status ?? safeData?.status,
      );
      const parsedStatus = rawSessionStatus
        ? ChatSessionStatusSchema.safeParse(rawSessionStatus)
        : null;

      const resolvedStatus: ChatSessionStatus | null = parsedStatus?.success
        ? parsedStatus.data
        : safeData?.autoAssigned === true
          ? ChatSessionStatus.AGENT_HANDLING
          : safeData?.queuedForHuman === true
            ? ChatSessionStatus.ESCALATED_TO_HUMAN
            : null;

      const resolvedAutoDispatched =
        safeData !== null
          ? Boolean(
              safeData.autoAssigned === true ||
                safeData.queuedForHuman === true ||
                safeData.autoDispatched === true ||
                resolvedStatus === ChatSessionStatus.AGENT_HANDLING ||
                resolvedStatus === ChatSessionStatus.ESCALATED_TO_HUMAN,
            )
          : true;

      const resolvedAssignedAgentName =
        resolvedStatus === ChatSessionStatus.AGENT_HANDLING || safeData?.autoAssigned === true
          ? this.sanitizeCustomerFacingAgentDisplayName(
              safeData?.assignedAgentName ?? nestedSession?.assignedAgentName,
            )
          : null;

      return {
        autoDispatched: resolvedAutoDispatched,
        assignedAgentName: resolvedAssignedAgentName,
        sessionStatus: resolvedStatus,
      };
    } catch (err) {
      this.logger.warn(
        {
          sessionId: trimmedSessionId,
          correlationId: params.correlationId,
          rmaCode: params.rmaCode,
          err: err instanceof Error ? err.message : String(err),
        },
        'Non-fatal failure invoking zero-click auto-dispatch on mcp-copilot after size exchange RMA creation',
      );
      return {
        autoDispatched: false,
        assignedAgentName: null,
        sessionStatus: null,
      };
    }
  }

  private buildHttpError(
    status: HttpStatus | number,
    code: ErrorCode,
    message: string,
    correlationId: string,
    details?: Record<string, unknown>,
  ): HttpException {
    const envelope = createApiErrorResponse(code, message, details, {
      correlationId,
      service: this.config.serviceName,
    });
    return new HttpException(
      {
        statusCode: status,
        code,
        message,
        ...envelope,
      },
      status,
    );
  }
}
