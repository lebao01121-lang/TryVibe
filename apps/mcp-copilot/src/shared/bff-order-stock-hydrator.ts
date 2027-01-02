import { z } from 'zod';
import {
  asFiniteNumber as asNum,
  asNullableStr,
  asRecord as asObj,
  asStr as asString,
  CustomerOrderMentionItemSchema,
  foldVietnamese,
  formatVnd,
  WhisperIntentMode,
  WhisperReturnEligibilityHint,
  type ChatSessionDetailDTO,
  type CustomerOrderMentionItem,
  type WhisperOrderSnapshotCard,
  type WhisperStockAvailabilityItem,
} from '@atelier/contracts';
import type { BffRequestResult } from '../bff-client.js';

export interface OrderStockBffClientLike {
  getJson<T>(
    path: string,
    extraHeaders?: Record<string, string>,
    timeoutMs?: number,
  ): Promise<BffRequestResult<T>>;
}

export const STANDARD_RETURN_WINDOW_DAYS = 7;
export const VIP_RETURN_WINDOW_DAYS = 14;
export const CUSTOMER_ORDER_ITEMS_PREVIEW_LIMIT = 5;
const MS_PER_DAY = 86_400_000;
const DEFAULT_BFF_STOCK_TIMEOUT_MS = 3_500;

export const VIP_LOYALTY_TIERS: ReadonlySet<string> = new Set([
  'VIP',
  'PLATINUM',
  'DIAMOND',
  'GOLD',
  'SIGNATURE',
  'ATELIER_VIP',
]);

export const CANONICAL_SIZE_SORT_ORDER: readonly string[] = [
  'XXS', 'XS', 'S', 'M', 'L', 'XL', 'XXL', '2XL', '3XL', 'FREESIZE', 'FS',
];

const PAID_PAYMENT_STATUSES = new Set(['PAID', 'SETTLED', 'SUCCEEDED', 'COMPLETED']);
const CANCELLED_ORDER_STATUSES = new Set([
  'CANCELLED', 'CANCELED', 'FAILED_OUT_OF_STOCK', 'LATE_PAYMENT_NEEDS_REFUND',
]);
const DELIVERED_ORDER_STATUSES = new Set(['DELIVERED', 'COMPLETED']);
const PENDING_PAYMENT_ORDER_STATUSES = new Set(['AWAITING_PAYMENT', 'PENDING_RESERVATION']);
const NOT_DELIVERED_ORDER_STATUSES = new Set([
  'PENDING', 'PENDING_PAYMENT', 'PENDING_RESERVATION', 'AWAITING_PAYMENT',
  'PAYMENT_PENDING', 'CONFIRMED', 'PACKING', 'SHIPPING', 'SHIPPED',
]);

function pickStr(rec: Record<string, unknown> | null | undefined, ...keys: string[]): string | null {
  if (!rec) return null;
  for (const k of keys) {
    const val = asNullableStr(rec[k]);
    if (val !== null) return val;
  }
  return null;
}

function pickNum(rec: Record<string, unknown> | null | undefined, ...keys: string[]): number | null {
  if (!rec) return null;
  for (const k of keys) {
    const val = asNum(rec[k]);
    if (val !== null) return val;
  }
  return null;
}

export function isPaymentPaidStatus(paymentStatus: string | null | undefined): boolean {
  return Boolean(paymentStatus && PAID_PAYMENT_STATUSES.has(paymentStatus.trim().toUpperCase()));
}

export function isOrderCancelledStatus(orderStatus: string | null | undefined): boolean {
  return Boolean(orderStatus && CANCELLED_ORDER_STATUSES.has(orderStatus.trim().toUpperCase()));
}

export function isOrderDeliveredStatus(orderStatus: string | null | undefined): boolean {
  return Boolean(orderStatus && DELIVERED_ORDER_STATUSES.has(orderStatus.trim().toUpperCase()));
}

export function isOrderPendingPaymentStatus(orderStatus: string | null | undefined): boolean {
  return Boolean(orderStatus && PENDING_PAYMENT_ORDER_STATUSES.has(orderStatus.trim().toUpperCase()));
}

export function resolveOrderReturnWindowDays(
  loyaltyTier?: string | null,
  verifiedReturnWindowDays?: number | null,
): { isVip: boolean; returnWindowDays: number } {
  const isVip = Boolean(loyaltyTier && VIP_LOYALTY_TIERS.has(loyaltyTier.trim().toUpperCase()));
  const returnWindowDays =
    verifiedReturnWindowDays && verifiedReturnWindowDays > 0
      ? verifiedReturnWindowDays
      : isVip
        ? VIP_RETURN_WINDOW_DAYS
        : STANDARD_RETURN_WINDOW_DAYS;
  return { isVip, returnWindowDays };
}

export const CustomerOrderItemPreviewSchema = z.object({
  productName: z.string(),
  colorName: z.string().nullable(),
  sizeCode: z.string().nullable(),
  qty: z.number().int().nonnegative(),
});
export type CustomerOrderItemPreview = z.infer<typeof CustomerOrderItemPreviewSchema>;

export const CustomerOrderShipmentEventPreviewSchema = z.object({
  statusVi: z.string(),
  location: z.string().nullable(),
  occurredAt: z.string().nullable(),
});
export type CustomerOrderShipmentEventPreview = z.infer<typeof CustomerOrderShipmentEventPreviewSchema>;

export const CustomerOrderShipmentPreviewSchema = z.object({
  carrier: z.string().nullable(),
  trackingCode: z.string().nullable(),
  status: z.string().nullable(),
  statusVi: z.string().nullable(),
  latestEvent: CustomerOrderShipmentEventPreviewSchema.nullable(),
});
export type CustomerOrderShipmentPreview = z.infer<typeof CustomerOrderShipmentPreviewSchema>;

export const ORDER_STATUS_VI: Readonly<Record<string, string>> = Object.freeze({
  PENDING: 'Chờ xác nhận',
  PENDING_RESERVATION: 'Chờ giữ hàng',
  AWAITING_PAYMENT: 'Chờ thanh toán',
  CONFIRMED: 'Đã xác nhận',
  PACKING: 'Đang đóng gói',
  SHIPPING: 'Đang giao hàng',
  SHIPPED: 'Đang giao hàng',
  DELIVERED: 'Đã giao hàng',
  COMPLETED: 'Hoàn tất',
  CANCELLED: 'Đã hủy',
  RETURNED: 'Đã hoàn trả',
  FAILED_OUT_OF_STOCK: 'Hết hàng',
  LATE_PAYMENT_NEEDS_REFUND: 'Chờ hoàn tiền',
});

const HANDOVER_ORDER_STATUS_OVERRIDES_VI: Readonly<Record<string, string>> = Object.freeze({
  DELIVERED: 'Đã giao thành công',
  PROCESSING: 'Đang chuẩn bị hàng',
  IN_TRANSIT: 'Đang vận chuyển',
  PENDING_PAYMENT: 'Chờ thanh toán',
  PENDING_RESERVATION: 'Đang giữ chỗ chờ thanh toán',
  CANCELED: 'Đã hủy',
});

export const PAYMENT_STATUS_VI: Readonly<Record<string, string>> = Object.freeze({
  PAID: 'Đã thanh toán',
  UNPAID: 'Chưa thanh toán',
  REFUNDED: 'Đã hoàn tiền',
  FAILED: 'Thanh toán thất bại',
});

export const SHIPMENT_STATUS_VI: Readonly<Record<string, string>> = Object.freeze({
  READY_TO_PICK: 'Chờ lấy hàng',
  PICKED: 'Đã lấy hàng',
  IN_TRANSIT: 'Đang vận chuyển',
  DELIVERED: 'Đã giao thành công',
  DELIVERY_FAILED: 'Giao hàng thất bại',
});

export function localizeOrderStatusVi(status: string | null | undefined): string {
  const trimmed = typeof status === 'string' ? status.trim() : '';
  return trimmed ? (ORDER_STATUS_VI[trimmed.toUpperCase()] ?? trimmed) : '';
}

export function translateOrderStatusVi(status: string | null | undefined): string {
  const trimmed = typeof status === 'string' ? status.trim() : '';
  if (!trimmed) return 'Đang cập nhật';
  const upper = trimmed.toUpperCase();
  return HANDOVER_ORDER_STATUS_OVERRIDES_VI[upper] ?? ORDER_STATUS_VI[upper] ?? status!;
}

export function localizePaymentStatusVi(status: string | null | undefined): string {
  const trimmed = typeof status === 'string' ? status.trim() : '';
  return trimmed ? (PAYMENT_STATUS_VI[trimmed.toUpperCase()] ?? trimmed) : '';
}

export function localizeShipmentStatusVi(status: string | null | undefined): string {
  const trimmed = typeof status === 'string' ? status.trim() : '';
  return trimmed ? (SHIPMENT_STATUS_VI[trimmed.toUpperCase()] ?? trimmed) : '';
}

export function parseJsonValue<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }
  return raw as T;
}

export function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw === 'string') {
    try {
      return asObj(JSON.parse(raw));
    } catch {
      return null;
    }
  }
  return null;
}

export function parsePgTextArray(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map((item) => String(item).trim()).filter(Boolean);
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      const inner = trimmed.slice(1, -1).trim();
      return inner
        ? inner.split(',').map((p) => p.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean)
        : [];
    }
  }
  return [];
}

export function toIsoString(val: string | Date | null | undefined): string {
  if (!val) return new Date().toISOString();
  if (val instanceof Date) return val.toISOString();
  const parsed = new Date(String(val));
  return Number.isNaN(parsed.getTime()) ? String(val) : parsed.toISOString();
}

const DEFAULT_BFF_LIST_KEYS = [
  'items', 'topSkus', 'skus', 'data', 'rows', 'stockLevels', 'stock_levels', 'levels',
  'receipts', 'rmas', 'requests', 'variants', 'orders', 'signals', 'suppliers', 'products',
] as const;

export function extractArrayFromBffData(
  data: unknown,
  customKeys?: readonly string[],
): Record<string, unknown>[] {
  if (Array.isArray(data)) {
    return data.filter((item): item is Record<string, unknown> => Boolean(asObj(item)));
  }
  const obj = asObj(data);
  if (!obj) return [];
  for (const key of customKeys ?? DEFAULT_BFF_LIST_KEYS) {
    if (Array.isArray(obj[key])) {
      return (obj[key] as unknown[]).filter((item): item is Record<string, unknown> => Boolean(asObj(item)));
    }
  }
  return [];
}

const SHIPMENT_LOCATION_EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const SHIPMENT_LOCATION_PHONE_RE = /(?:\+84|84|0)[\s.-]*(?:\d[\s.-]*){8,11}\b|\b\d{8,15}\b/;
const SHIPMENT_LOCATION_STREET_PREFIX_RE = /^\s*(?:số\s*)?\d+[a-z]?(?:\/\d+)*\b/i;
const SHIPMENT_LOCATION_DETAIL_RE =
  /(?:^|[\s,])(?:số nhà|ngõ|ngách|hẻm|kiệt|đường|phố|tòa nhà|chung cư|căn hộ|tầng|lầu|phường|xã|thôn|ấp|tổ|khu phố|quận|huyện)(?:$|[\s,.])|(?:^|[\s,])(?:p|q|đ)\.\s*\S/i;

function isSafeProvinceOrHubLocation(seg: string): boolean {
  return Boolean(
    seg &&
      !SHIPMENT_LOCATION_EMAIL_RE.test(seg) &&
      !SHIPMENT_LOCATION_PHONE_RE.test(seg) &&
      !SHIPMENT_LOCATION_STREET_PREFIX_RE.test(seg) &&
      !SHIPMENT_LOCATION_DETAIL_RE.test(seg),
  );
}

/** Keeps only province/city or warehouse/hub level location and strips street/phone/email PII. */
export function sanitizeShipmentLocation(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/\s+/g, ' ');
  if (!trimmed) return null;
  if (isSafeProvinceOrHubLocation(trimmed) && !trimmed.includes(',')) return trimmed.slice(0, 60);
  const segments = trimmed.split(/[,;|]+/).map((p) => p.trim()).filter(Boolean);
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    if (isSafeProvinceOrHubLocation(segments[i])) return segments[i].slice(0, 60);
  }
  return null;
}

export function parseCustomerOrderItems(rawItems: unknown): CustomerOrderItemPreview[] {
  if (!Array.isArray(rawItems)) return [];
  const parsed: CustomerOrderItemPreview[] = [];
  for (const entry of rawItems.slice(0, CUSTOMER_ORDER_ITEMS_PREVIEW_LIMIT)) {
    const rec = asObj(entry);
    if (!rec) continue;
    parsed.push({
      productName: pickStr(rec, 'productName', 'name', 'title') ?? 'Sản phẩm TryVibe',
      colorName: pickStr(rec, 'colorName', 'color'),
      sizeCode: pickStr(rec, 'sizeCode', 'size'),
      qty: Math.max(0, Math.trunc(pickNum(rec, 'qty', 'quantity') ?? 1)),
    });
  }
  return parsed;
}

function pickLatestTrackingEvent(rawEvents: unknown): Record<string, unknown> | null {
  if (!Array.isArray(rawEvents)) return null;
  const valid = rawEvents.filter((ev): ev is Record<string, unknown> => Boolean(asObj(ev)));
  if (valid.length === 0) return null;
  let best = valid[valid.length - 1];
  let bestTs = Number.NEGATIVE_INFINITY;
  let hasTs = false;
  for (const ev of valid) {
    const parsedTs = Date.parse(pickStr(ev, 'occurredAt', 'timestamp', 'createdAt') ?? '');
    if (!Number.isNaN(parsedTs) && parsedTs >= bestTs) {
      bestTs = parsedTs;
      best = ev;
      hasTs = true;
    }
  }
  return hasTs ? best : valid[valid.length - 1];
}

export function parseCustomerOrderShipment(clean: Record<string, unknown>): CustomerOrderShipmentPreview | null {
  const rawShipment =
    asObj(clean.shipment) ??
    (Array.isArray(clean.shipments)
      ? (clean.shipments.find((s): s is Record<string, unknown> => Boolean(asObj(s))) ?? null)
      : asObj(clean.fulfillment));
  if (!rawShipment) return null;

  const carrier = pickStr(rawShipment, 'carrier', 'carrierName', 'carrierCode');
  const trackingCode = pickStr(rawShipment, 'trackingCode', 'trackingNumber', 'waybillCode');
  const status = pickStr(rawShipment, 'status');
  const statusVi = status ? localizeShipmentStatusVi(status) : null;
  const rawLatest =
    asObj(rawShipment.latestEvent) ??
    pickLatestTrackingEvent(rawShipment.trackingEvents ?? rawShipment.events);

  let latestEvent: CustomerOrderShipmentEventPreview | null = null;
  if (rawLatest) {
    const evStatusRaw = pickStr(rawLatest, 'status', 'providerStatus');
    latestEvent = {
      statusVi: evStatusRaw ? localizeShipmentStatusVi(evStatusRaw) : (pickStr(rawLatest, 'statusVi') ?? 'Đang cập nhật'),
      location: sanitizeShipmentLocation(rawLatest.location),
      occurredAt: pickStr(rawLatest, 'occurredAt', 'timestamp', 'createdAt'),
    };
  }
  return !carrier && !trackingCode && !status && !latestEvent
    ? null
    : { carrier, trackingCode, status, statusVi, latestEvent };
}

export function resolveCustomerOrderPaymentStatus(clean: Record<string, unknown>): string {
  const explicit = pickStr(clean, 'paymentStatus');
  if (explicit) return explicit;
  const st = (pickStr(asObj(clean.paymentIntent), 'status') ?? '').toUpperCase();
  if (st === 'PAID' || st === 'SUCCEEDED') return 'PAID';
  if (st === 'REFUNDED' || st === 'FAILED') return st;
  return pickStr(clean, 'paidAt') ? 'PAID' : 'UNPAID';
}

export function hydrateStorefrontCustomerOrderRow(clean: Record<string, unknown>) {
  const itemsArr = Array.isArray(clean.items) ? clean.items : [];
  const rmasArr = Array.isArray(clean.rmaRequests) ? (clean.rmaRequests as Record<string, unknown>[]) : [];
  const orderCode = pickStr(clean, 'orderCode', 'code') ?? 'ORD-ATELIER';
  const status = pickStr(clean, 'status') ?? 'PENDING';
  const paymentStatus = resolveCustomerOrderPaymentStatus(clean);
  return {
    orderCode,
    status,
    paymentStatus,
    totalVnd: pickNum(clean, 'totalVnd', 'totalAmountVnd', 'grandTotalVnd') ?? 0,
    itemCount: pickNum(clean, 'itemCount') ?? itemsArr.length,
    createdAt: pickStr(clean, 'createdAt') ?? new Date().toISOString(),
    rmaStatus: pickStr(rmasArr[0], 'status'),
    rmaCount: rmasArr.length,
    statusVi: localizeOrderStatusVi(status),
    paymentStatusVi: localizePaymentStatusVi(paymentStatus),
    orderUrl: `/don-hang/${encodeURIComponent(orderCode)}`,
    items: parseCustomerOrderItems(itemsArr),
    shipment: parseCustomerOrderShipment(clean),
  };
}

export function formatCustomerOrderSummaryLine(order: {
  orderCode: string;
  statusVi: string;
  paymentStatusVi: string;
  totalVnd: number;
  itemCount: number;
  rmaStatus?: string | null;
  orderUrl: string;
  items: readonly CustomerOrderItemPreview[];
  shipment: CustomerOrderShipmentPreview | null;
}): string {
  const parts: string[] = [order.statusVi, order.paymentStatusVi, formatVnd(order.totalVnd)];
  if (order.items.length > 0) {
    const itemsText = order.items
      .map((it) => `${[it.productName, it.colorName, it.sizeCode].filter(Boolean).join(' · ')} × ${it.qty}`)
      .join(', ');
    const extra = Math.max(0, order.itemCount - order.items.length);
    parts.push(`sản phẩm: ${itemsText}${extra > 0 ? ` (+${extra} sản phẩm khác)` : ''}`);
  }
  if (order.shipment) {
    const sp: string[] = [];
    if (order.shipment.carrier && order.shipment.trackingCode) sp.push(`${order.shipment.carrier} (${order.shipment.trackingCode})`);
    else if (order.shipment.carrier) sp.push(order.shipment.carrier);
    else if (order.shipment.trackingCode) sp.push(`mã vận đơn ${order.shipment.trackingCode}`);
    if (order.shipment.latestEvent) {
      const ev = order.shipment.latestEvent;
      sp.push(`${ev.statusVi}${ev.location ? ` tại ${ev.location}` : ''}${ev.occurredAt ? ` lúc ${ev.occurredAt}` : ''}`);
    } else if (order.shipment.statusVi) {
      sp.push(order.shipment.statusVi);
    }
    if (sp.length > 0) parts.push(`vận chuyển: ${sp.join(' - ')}`);
  }
  if (order.rmaStatus) parts.push(`RMA: ${order.rmaStatus}`);
  parts.push(`chi tiết: ${order.orderUrl}`);
  return `${order.orderCode} (${parts.join(' · ')})`;
}

export interface HydratedOrderItem {
  productId: string | null;
  productName: string;
  skuCode: string | null;
  colorName: string | null;
  sizeCode: string | null;
  qty: number;
  unitPriceVnd: number | null;
  isFlashSaleOrFinalSale: boolean;
}

export interface HydratedOrderDossier {
  snapshot: WhisperOrderSnapshotCard;
  items: HydratedOrderItem[];
  amountMatched: boolean | null;
  amountDiffVnd: number | null;
  extractedAmountVnd: number | null;
}

function asBool(val: unknown): boolean {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') {
    const l = val.trim().toLowerCase();
    return l === 'true' || l === '1' || l === 'yes';
  }
  return false;
}

export function formatDateVi(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? null
    : `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
}

export function computeDaysSinceIso(iso: string | null | undefined, nowMs: number): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.max(0, Math.floor((nowMs - ms) / MS_PER_DAY)) : null;
}

export function maskPhoneForStaff(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed || trimmed.includes('****')) return trimmed || null;
  const digits = trimmed.replace(/\D/g, '');
  return digits.length < 7 ? `***${digits.slice(-2)}` : `${digits.slice(0, 3)}****${digits.slice(-3)}`;
}

const ADMIN_DIV_PREFIX_RE = /^(?:Phường|Xã|Thị\s+trấn|Quận|Huyện|TP\.?|Thành\s+phố|Tỉnh)/iu;

export function maskAddressForStaff(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return null;
  const parts = trimmed.split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length >= 4) return parts.slice(-3).join(', ');
  if (parts.length === 3) return ADMIN_DIV_PREFIX_RE.test(parts[0] ?? '') ? parts.join(', ') : parts.slice(1).join(', ');
  if (parts.length === 2) return ADMIN_DIV_PREFIX_RE.test(parts[0] ?? '') ? parts.join(', ') : (parts[1] ?? '*** (Đã ẩn số nhà/đường)');
  return '*** (Đã ẩn số nhà/đường)';
}

export function computeReturnEligibleHintForOrder(params: {
  status: string | null | undefined;
  deliveredAt: string | null | undefined;
  loyaltyTier?: string | null;
  nowMs: number;
}): { daysSinceDelivery: number | null; returnEligibleHint: WhisperReturnEligibilityHint } {
  const norm = (params.status ?? '').trim().toUpperCase();
  if (isOrderCancelledStatus(norm) || norm === 'REFUNDED') {
    return { daysSinceDelivery: null, returnEligibleHint: WhisperReturnEligibilityHint.CANCELLED };
  }
  const days = computeDaysSinceIso(params.deliveredAt, params.nowMs);
  if (isOrderDeliveredStatus(norm) || days !== null) {
    if (days === null) return { daysSinceDelivery: null, returnEligibleHint: WhisperReturnEligibilityHint.UNKNOWN };
    const { returnWindowDays } = resolveOrderReturnWindowDays(params.loyaltyTier);
    return {
      daysSinceDelivery: days,
      returnEligibleHint: days <= returnWindowDays ? WhisperReturnEligibilityHint.IN_WINDOW : WhisperReturnEligibilityHint.EXPIRED,
    };
  }
  return {
    daysSinceDelivery: null,
    returnEligibleHint: NOT_DELIVERED_ORDER_STATUSES.has(norm)
      ? WhisperReturnEligibilityHint.NOT_DELIVERED
      : WhisperReturnEligibilityHint.UNKNOWN,
  };
}

export function collectCustomerOrdersForWhisper(params: {
  mentionableOrdersHint?: readonly CustomerOrderMentionItem[];
  sessionDetail: ChatSessionDetailDTO;
  orderDossierHint?: WhisperOrderSnapshotCard | null;
  bffOrderRows?: readonly Record<string, unknown>[];
  hydratedPrimaryDossier?: HydratedOrderDossier | null;
  nowMs: number;
}): { customerOrders: CustomerOrderMentionItem[]; customerOrderTotalCount: number } {
  const { mentionableOrdersHint, sessionDetail, orderDossierHint, bffOrderRows, hydratedPrimaryDossier, nowMs } = params;

  const activeCodes = new Set<string>();
  for (const rawCode of [
    sessionDetail.verifiedOrderContext?.orderCode,
    sessionDetail.session.verifiedOrderContext?.orderCode,
    sessionDetail.session.attributedOrderCode,
    sessionDetail.externalOrderSn ?? sessionDetail.session.externalOrderSn,
    sessionDetail.session.handoverSummary?.orderCode,
  ]) {
    const clean = rawCode?.trim().replace(/^#+/, '').toUpperCase();
    if (clean && clean.length >= 4) activeCodes.add(clean);
  }

  const loyaltyTier = sessionDetail.verifiedOrderContext?.loyaltyTier ?? sessionDetail.session.verifiedOrderContext?.loyaltyTier ?? null;
  const byCode = new Map<string, CustomerOrderMentionItem>();

  const upsert = (cand: Partial<CustomerOrderMentionItem> & { orderCode: string }) => {
    const code = cand.orderCode.trim().replace(/^#+/, '').toUpperCase();
    if (!code) return;
    const prev = byCode.get(code);
    const status = (cand.status ?? prev?.status ?? 'UNKNOWN').trim().toUpperCase() || 'UNKNOWN';
    const createdAt = cand.createdAt ?? prev?.createdAt ?? null;
    const deliveredAt = cand.deliveredAt ?? prev?.deliveredAt ?? null;
    const elig = computeReturnEligibleHintForOrder({ status, deliveredAt, loyaltyTier, nowMs });
    const returnEligibleHint =
      cand.returnEligibleHint && cand.returnEligibleHint !== WhisperReturnEligibilityHint.UNKNOWN
        ? cand.returnEligibleHint
        : prev?.returnEligibleHint && prev.returnEligibleHint !== WhisperReturnEligibilityHint.UNKNOWN
          ? prev.returnEligibleHint
          : elig.returnEligibleHint;

    byCode.set(
      code,
      CustomerOrderMentionItemSchema.parse({
        orderCode: code,
        status,
        createdAt,
        deliveredAt,
        daysSinceDelivery: cand.daysSinceDelivery ?? prev?.daysSinceDelivery ?? elig.daysSinceDelivery,
        totalVnd: typeof cand.totalVnd === 'number' && cand.totalVnd > 0 ? cand.totalVnd : (prev?.totalVnd ?? cand.totalVnd ?? 0),
        itemCount: typeof cand.itemCount === 'number' && cand.itemCount > 0 ? cand.itemCount : (prev?.itemCount ?? cand.itemCount ?? 0),
        primaryItemName: cand.primaryItemName ?? prev?.primaryItemName ?? null,
        receiptNumber: cand.receiptNumber ?? prev?.receiptNumber ?? null,
        returnEligibleHint,
        isSessionActiveOrder: Boolean(
          cand.isSessionActiveOrder ||
            prev?.isSessionActiveOrder ||
            activeCodes.has(code) ||
            (cand.externalOrderSn && activeCodes.has(cand.externalOrderSn.trim().toUpperCase())),
        ),
        paymentStatus: cand.paymentStatus ?? prev?.paymentStatus,
        customerName: cand.customerName ?? prev?.customerName,
        orderChannel: cand.orderChannel ?? prev?.orderChannel,
        externalOrderSn: cand.externalOrderSn ?? prev?.externalOrderSn,
      }),
    );
  };

  for (const po of sessionDetail.customerOrderProfile?.recentOrders ?? sessionDetail.session.customerOrderProfile?.recentOrders ?? []) {
    if (po.orderCode) {
      upsert({
        orderCode: po.orderCode, status: po.orderStatus, createdAt: po.paidAt ?? null, deliveredAt: po.deliveredAt ?? null,
        daysSinceDelivery: po.daysSinceDelivery ?? null, totalVnd: po.grandTotalVnd ?? 0, itemCount: po.itemCount ?? 0,
        primaryItemName: po.primaryItemName ?? null, paymentStatus: po.paymentStatus ?? undefined,
        orderChannel: po.orderChannel ?? undefined, externalOrderSn: po.externalOrderSn ?? undefined,
      });
    }
  }

  const vCtx = sessionDetail.verifiedOrderContext ?? sessionDetail.session.verifiedOrderContext;
  if (vCtx?.matched && vCtx.orderCode) {
    upsert({
      orderCode: vCtx.orderCode, status: vCtx.orderStatus ?? 'UNKNOWN', createdAt: vCtx.paidAt ?? null,
      deliveredAt: vCtx.deliveredAt ?? null, daysSinceDelivery: vCtx.returnPolicy?.daysSinceDelivery ?? null,
      totalVnd: vCtx.grandTotalVnd ?? 0, itemCount: vCtx.items?.reduce((acc, item) => acc + Math.max(1, item.qty), 0) ?? 0,
      primaryItemName: vCtx.items?.[0]?.productName ?? null, receiptNumber: vCtx.receiptNumber ?? null,
      isSessionActiveOrder: true, paymentStatus: vCtx.paymentStatus ?? undefined,
    });
  }

  for (const m of mentionableOrdersHint ?? []) upsert(m);

  if (orderDossierHint?.orderCode) {
    upsert({
      orderCode: orderDossierHint.orderCode, status: orderDossierHint.orderStatus, createdAt: orderDossierHint.createdAt ?? null,
      deliveredAt: orderDossierHint.deliveredAt ?? null, daysSinceDelivery: orderDossierHint.daysSinceDelivery ?? null,
      totalVnd: orderDossierHint.totalVnd ?? 0, itemCount: orderDossierHint.itemsSummary?.length ?? 0,
      primaryItemName: orderDossierHint.itemsSummary?.[0] ?? null, receiptNumber: orderDossierHint.receiptNumber ?? null,
      paymentStatus: orderDossierHint.paymentStatus ?? undefined, customerName: orderDossierHint.customerName ?? undefined,
      orderChannel: orderDossierHint.orderChannel ?? undefined, externalOrderSn: orderDossierHint.externalOrderSn ?? undefined,
    });
  }

  for (const raw of bffOrderRows ?? []) {
    const code = pickStr(raw, 'orderCode', 'order_code', 'code');
    if (!code) continue;
    let itemCount = 0;
    let primaryItemName: string | null = null;
    for (const ri of Array.isArray(raw.items) ? raw.items : []) {
      const rObj = asObj(ri);
      if (!rObj) continue;
      itemCount += Math.max(1, Math.round(pickNum(rObj, 'qty', 'quantity') ?? 1));
      primaryItemName ??= pickStr(rObj, 'productName', 'product_name', 'name');
    }
    upsert({
      orderCode: code,
      status: pickStr(raw, 'status', 'orderStatus', 'order_status') ?? 'UNKNOWN',
      createdAt: pickStr(raw, 'createdAt', 'created_at'),
      deliveredAt: pickStr(raw, 'deliveredAt', 'delivered_at'),
      totalVnd: pickNum(raw, 'grandTotalVnd', 'grand_total_vnd', 'totalAmountVnd', 'totalVnd') ?? 0,
      itemCount: itemCount || Math.round(pickNum(raw, 'itemCount', 'itemsCount') ?? 0),
      primaryItemName: primaryItemName ?? pickStr(raw, 'primaryItemName', 'primary_item_name'),
      receiptNumber: pickStr(raw, 'receiptNumber', 'receipt_number'),
      paymentStatus: pickStr(raw, 'paymentStatus', 'payment_status') ?? undefined,
      customerName: pickStr(raw, 'customerName', 'customer_name') ?? undefined,
      orderChannel: pickStr(raw, 'orderChannel', 'order_channel') ?? undefined,
      externalOrderSn: pickStr(raw, 'externalOrderSn', 'external_order_sn') ?? undefined,
    });
  }

  if (hydratedPrimaryDossier?.snapshot.orderCode) {
    const snap = hydratedPrimaryDossier.snapshot;
    upsert({
      orderCode: snap.orderCode, status: snap.orderStatus, createdAt: snap.createdAt ?? null,
      deliveredAt: snap.deliveredAt ?? null, daysSinceDelivery: snap.daysSinceDelivery ?? null,
      totalVnd: snap.totalVnd ?? 0,
      itemCount: hydratedPrimaryDossier.items.reduce((sum, i) => sum + Math.max(1, i.qty), 0) || snap.itemsSummary?.length || 0,
      primaryItemName: hydratedPrimaryDossier.items[0]?.productName ?? snap.itemsSummary?.[0] ?? null,
      receiptNumber: snap.receiptNumber ?? null, paymentStatus: snap.paymentStatus ?? undefined,
      customerName: snap.customerName ?? undefined, orderChannel: snap.orderChannel ?? undefined,
      externalOrderSn: snap.externalOrderSn ?? undefined,
    });
  }

  const allOrders = Array.from(byCode.values()).sort((a, b) => {
    if (a.isSessionActiveOrder !== b.isSessionActiveOrder) return a.isSessionActiveOrder ? -1 : 1;
    const diff = (Date.parse(b.createdAt ?? b.deliveredAt ?? '') || 0) - (Date.parse(a.createdAt ?? a.deliveredAt ?? '') || 0);
    return diff !== 0 ? diff : b.orderCode.localeCompare(a.orderCode);
  });

  const profileTotal = sessionDetail.customerOrderProfile?.totalOrders ?? sessionDetail.session.customerOrderProfile?.totalOrders ?? null;
  const customerOrderTotalCount =
    allOrders.length > 0
      ? Math.max(allOrders.length, typeof profileTotal === 'number' ? profileTotal : 0)
      : typeof profileTotal === 'number' && profileTotal > 0 && mentionableOrdersHint === undefined
        ? profileTotal
        : 0;

  return { customerOrders: allOrders.slice(0, 10), customerOrderTotalCount };
}

export function parseHydratedOrderItem(raw: Record<string, unknown>): HydratedOrderItem | null {
  const productName = pickStr(raw, 'productName', 'product_name', 'title', 'name');
  if (!productName) return null;

  const variantLabel = pickStr(raw, 'variantLabel', 'variant_label', 'variantName');
  let sizeCode = pickStr(raw, 'sizeCode', 'size_code', 'size');
  let colorName = pickStr(raw, 'colorName', 'color_name', 'color');
  if ((!sizeCode || !colorName) && variantLabel) {
    for (const part of variantLabel.split(/[/·|-]/).map((s) => s.trim()).filter(Boolean)) {
      if (!sizeCode && /^(?:XXS|XS|S|M|L|XL|XXL|2XL|3XL|FREESIZE|\d{2})$/i.test(part)) sizeCode = part.toUpperCase();
      else if (!colorName && part.length >= 2) colorName = part;
    }
  }

  const promoTag = foldVietnamese(pickStr(raw, 'promoTag', 'promo_tag', 'campaignType', 'campaign_type', 'discountType', 'discount_type') ?? '');
  return {
    productId: pickStr(raw, 'productId', 'product_id'),
    productName,
    skuCode: pickStr(raw, 'skuCode', 'sku_code', 'sku'),
    colorName,
    sizeCode: sizeCode ? sizeCode.toUpperCase() : null,
    qty: Math.max(1, Math.round(pickNum(raw, 'qty', 'quantity') ?? 1)),
    unitPriceVnd: pickNum(raw, 'unitPriceVnd', 'unit_price_vnd', 'priceVnd', 'price'),
    isFlashSaleOrFinalSale:
      asBool(raw.isFlashSale ?? raw.is_flash_sale ?? raw.isFinalSale ?? raw.is_final_sale) ||
      raw.isReturnable === false ||
      raw.is_returnable === false ||
      promoTag.includes('flash') ||
      promoTag.includes('final_sale') ||
      promoTag.includes('clearance'),
  };
}

function matchesCodeOrExternalSn(targetUpper: string, orderCode?: string | null, externalOrderSn?: string | null): boolean {
  return orderCode?.toUpperCase() === targetUpper || externalOrderSn?.toUpperCase() === targetUpper;
}

export function hydrateDossierFromBffAndSession(params: {
  orderCode: string | null;
  orderRes: BffRequestResult<unknown> | null;
  receiptsRes: BffRequestResult<unknown> | null;
  rmaRes: BffRequestResult<unknown> | null;
  sessionDetail: ChatSessionDetailDTO;
  orderDossierHint?: WhisperOrderSnapshotCard | null;
  mentionableOrdersHint?: readonly CustomerOrderMentionItem[];
  nowMs: number;
  isSuperAdmin: boolean;
}): HydratedOrderDossier | null {
  const { orderCode, orderRes, receiptsRes, rmaRes, sessionDetail, orderDossierHint, mentionableOrdersHint, nowMs, isSuperAdmin } = params;

  const rawOrderRoot = asObj(orderRes?.ok ? orderRes.data : null);
  const rawOrder = asObj(rawOrderRoot?.order) ?? rawOrderRoot;
  const receipts = receiptsRes?.ok ? extractArrayFromBffData(receiptsRes.data) : [];
  const rmaRows = rmaRes?.ok ? extractArrayFromBffData(rmaRes.data) : [];
  const codeUpper = orderCode?.toUpperCase() ?? null;

  const sessionVerified = sessionDetail.verifiedOrderContext ?? sessionDetail.session.verifiedOrderContext ?? null;
  const matchingVerified = sessionVerified?.matched && (!codeUpper || sessionVerified.orderCode?.toUpperCase() === codeUpper) ? sessionVerified : null;
  const matchingMention = codeUpper ? (mentionableOrdersHint ?? []).find((m) => matchesCodeOrExternalSn(codeUpper, m.orderCode, m.externalOrderSn)) : undefined;
  const profileOrders = sessionDetail.customerOrderProfile?.recentOrders ?? sessionDetail.session.customerOrderProfile?.recentOrders ?? [];
  const matchingProfileOrder = codeUpper ? profileOrders.find((o) => matchesCodeOrExternalSn(codeUpper, o.orderCode, o.externalOrderSn)) : undefined;
  const matchingHint = orderDossierHint && (!codeUpper || matchesCodeOrExternalSn(codeUpper, orderDossierHint.orderCode, orderDossierHint.externalOrderSn)) ? orderDossierHint : null;

  const resolvedOrderCode =
    pickStr(rawOrder, 'orderCode', 'order_code', 'code') ??
    matchingHint?.orderCode ??
    matchingVerified?.orderCode ??
    matchingMention?.orderCode ??
    matchingProfileOrder?.orderCode ??
    orderCode;
  if (!resolvedOrderCode || (!rawOrder && !matchingHint && !matchingVerified && !matchingMention && !matchingProfileOrder)) {
    return null;
  }

  const rawItemsCandidate = rawOrder?.items ?? rawOrder?.orderItems ?? rawOrder?.order_items;
  const items: HydratedOrderItem[] = [];
  for (const entry of Array.isArray(rawItemsCandidate) ? rawItemsCandidate : []) {
    const rec = asObj(entry);
    const parsed = rec ? parseHydratedOrderItem(rec) : null;
    if (parsed) items.push(parsed);
  }
  if (items.length === 0 && matchingVerified?.items?.length) {
    for (const vItem of matchingVerified.items) {
      items.push({
        productId: vItem.productId ?? null,
        productName: vItem.productName,
        skuCode: vItem.skuCode ?? null,
        colorName: vItem.color ?? null,
        sizeCode: vItem.size ? vItem.size.toUpperCase() : null,
        qty: Math.max(1, vItem.qty),
        unitPriceVnd: vItem.unitPriceVnd,
        isFlashSaleOrFinalSale: vItem.isReturnable === false,
      });
    }
  }

  const latestReceipt = receipts[0] ?? null;
  const matchingRmas = rmaRows.filter((r) => {
    const rCode = pickStr(r, 'orderCode', 'order_code');
    return !rCode || rCode.toUpperCase() === resolvedOrderCode.toUpperCase();
  });
  const nestedRmas = Array.isArray(rawOrder?.rmas) ? rawOrder.rmas.filter((it): it is Record<string, unknown> => Boolean(asObj(it))) : [];
  const allRmas = matchingRmas.length > 0 ? matchingRmas : nestedRmas;

  const deliveredAt =
    pickStr(rawOrder, 'deliveredAt', 'delivered_at', 'completedAt', 'completed_at') ??
    matchingHint?.deliveredAt ??
    matchingVerified?.deliveredAt ??
    matchingMention?.deliveredAt ??
    matchingProfileOrder?.deliveredAt ??
    null;

  const orderPromoType = foldVietnamese(pickStr(rawOrder, 'campaignType', 'campaign_type', 'promoType', 'promo_type', 'channelTag') ?? '');
  const rawCustomer = asObj(rawOrder?.customer);
  const rawShipping = asObj(rawOrder?.shippingAddress ?? rawOrder?.shipping_address);
  const shippingAddressRaw =
    pickStr(rawOrder, 'shippingAddress', 'shipping_address', 'recipientAddress') ??
    (rawShipping
      ? [
          pickStr(rawShipping, 'street', 'addressLine', 'detail'),
          pickStr(rawShipping, 'ward', 'wardName'),
          pickStr(rawShipping, 'district', 'districtName'),
          pickStr(rawShipping, 'province', 'city', 'provinceName'),
        ].filter(Boolean).join(', ') || null
      : null) ??
    matchingHint?.shippingAddress ??
    null;

  const customerPhoneRaw =
    pickStr(rawOrder, 'customerPhone', 'customer_phone', 'recipientPhone', 'recipient_phone') ??
    pickStr(rawCustomer, 'phone') ??
    matchingHint?.customerPhone ??
    null;

  const itemsSummary: string[] =
    items.length > 0
      ? items.map((it) => {
          const attrs = [it.colorName ? `Màu ${it.colorName}` : null, it.sizeCode ? `Size ${it.sizeCode}` : null, `SL ${it.qty}`].filter(Boolean).join(' · ');
          return attrs ? `${it.productName} (${attrs})` : it.productName;
        })
      : matchingHint?.itemsSummary?.length
        ? matchingHint.itemsSummary
        : matchingMention?.primaryItemName
          ? [matchingMention.primaryItemName]
          : matchingProfileOrder?.primaryItemName
            ? [matchingProfileOrder.primaryItemName]
            : [];

  const paymentStatusRaw =
    pickStr(rawOrder, 'paymentStatus', 'payment_status') ??
    pickStr(latestReceipt, 'paymentStatus', 'payment_status') ??
    matchingHint?.paymentStatus ??
    matchingVerified?.paymentStatus ??
    matchingMention?.paymentStatus ??
    matchingProfileOrder?.paymentStatus ??
    null;

  return {
    snapshot: {
      orderCode: resolvedOrderCode,
      orderStatus: (
        pickStr(rawOrder, 'status', 'orderStatus', 'order_status') ??
        matchingHint?.orderStatus ??
        matchingVerified?.orderStatus ??
        matchingMention?.status ??
        matchingProfileOrder?.orderStatus ??
        'UNKNOWN'
      ).toUpperCase(),
      paymentStatus: paymentStatusRaw?.toUpperCase() ?? null,
      paymentMethod:
        pickStr(rawOrder, 'paymentMethod', 'payment_method') ??
        pickStr(latestReceipt, 'paymentMethod', 'payment_method') ??
        matchingHint?.paymentMethod ??
        null,
      totalVnd:
        pickNum(rawOrder, 'grandTotalVnd', 'grand_total_vnd', 'totalVnd', 'total_vnd', 'totalAmountVnd') ??
        matchingHint?.totalVnd ??
        matchingVerified?.grandTotalVnd ??
        matchingMention?.totalVnd ??
        matchingProfileOrder?.grandTotalVnd ??
        null,
      createdAt: pickStr(rawOrder, 'createdAt', 'created_at') ?? matchingHint?.createdAt ?? matchingMention?.createdAt ?? null,
      paidAt:
        pickStr(rawOrder, 'paidAt', 'paid_at') ??
        pickStr(latestReceipt, 'paidAt', 'paid_at') ??
        matchingHint?.paidAt ??
        matchingVerified?.paidAt ??
        matchingProfileOrder?.paidAt ??
        null,
      deliveredAt,
      daysSinceDelivery:
        computeDaysSinceIso(deliveredAt, nowMs) ??
        matchingHint?.daysSinceDelivery ??
        matchingVerified?.returnPolicy?.daysSinceDelivery ??
        matchingMention?.daysSinceDelivery ??
        matchingProfileOrder?.daysSinceDelivery ??
        null,
      receiptNumber:
        pickStr(latestReceipt, 'receiptNumber', 'receipt_number') ??
        pickStr(rawOrder, 'receiptNumber', 'receipt_number') ??
        matchingHint?.receiptNumber ??
        matchingVerified?.receiptNumber ??
        matchingMention?.receiptNumber ??
        null,
      einvoiceNumber:
        pickStr(latestReceipt, 'einvoiceNumber', 'einvoice_number') ??
        pickStr(rawOrder, 'einvoiceNumber', 'einvoice_number') ??
        matchingHint?.einvoiceNumber ??
        matchingVerified?.einvoiceNumber ??
        null,
      isFlashSaleOrFinalSale:
        asBool(rawOrder?.isFlashSale ?? rawOrder?.is_flash_sale ?? rawOrder?.isFinalSale ?? rawOrder?.is_final_sale) ||
        orderPromoType.includes('flash') ||
        orderPromoType.includes('final_sale') ||
        Boolean(matchingHint?.isFlashSaleOrFinalSale) ||
        Boolean(matchingVerified?.returnPolicy?.hasFlashSaleOrRestrictedItem) ||
        (items.length > 0 && items.every((i) => i.isFlashSaleOrFinalSale)),
      existingRmaCount: Math.max(
        allRmas.length,
        matchingHint?.existingRmaCount ?? 0,
        (matchingVerified?.items ?? []).filter((i) => i.existingRmaQty > 0).length,
      ),
      existingRmaStatus: pickStr(allRmas[0], 'status', 'rmaStatus', 'rma_status') ?? matchingHint?.existingRmaStatus ?? null,
      loyaltyTier:
        pickStr(rawOrder, 'loyaltyTier', 'loyalty_tier') ??
        pickStr(rawCustomer, 'loyaltyTier', 'tier') ??
        matchingHint?.loyaltyTier ??
        matchingVerified?.loyaltyTier ??
        null,
      customerName:
        pickStr(rawOrder, 'customerName', 'customer_name', 'recipientName') ??
        pickStr(rawCustomer, 'fullName', 'name') ??
        matchingHint?.customerName ??
        matchingMention?.customerName ??
        null,
      customerPhone: isSuperAdmin ? customerPhoneRaw : maskPhoneForStaff(customerPhoneRaw),
      shippingAddress: isSuperAdmin ? shippingAddressRaw : maskAddressForStaff(shippingAddressRaw),
      orderChannel:
        pickStr(rawOrder, 'orderChannel', 'order_channel') ??
        matchingHint?.orderChannel ??
        matchingMention?.orderChannel ??
        matchingProfileOrder?.orderChannel ??
        undefined,
      externalOrderSn:
        pickStr(rawOrder, 'externalOrderSn', 'external_order_sn') ??
        matchingHint?.externalOrderSn ??
        matchingMention?.externalOrderSn ??
        matchingProfileOrder?.externalOrderSn ??
        (sessionDetail.externalOrderSn ?? sessionDetail.session.externalOrderSn ?? undefined),
      itemsSummary,
    },
    items,
    amountMatched: matchingVerified?.amountMatched ?? null,
    amountDiffVnd: matchingVerified?.amountDiffVnd ?? null,
    extractedAmountVnd: matchingVerified?.extractedAmountVnd ?? null,
  };
}

export async function fetchCustomerOrdersListViaBff(
  bffClient: OrderStockBffClientLike,
  userId: string,
  timeoutMs = DEFAULT_BFF_STOCK_TIMEOUT_MS,
): Promise<Record<string, unknown>[]> {
  return bffClient
    .getJson<unknown>(`/api/v1/admin/orders?userId=${encodeURIComponent(userId)}&limit=10`, undefined, timeoutMs)
    .then((r) => (r.ok ? extractArrayFromBffData(r.data) : []))
    .catch(() => []);
}

export async function fetchAndHydratePrimaryOrderDossierViaBff(params: {
  bffClient: OrderStockBffClientLike;
  primaryOrderCode: string | null;
  intentMode: WhisperIntentMode;
  fetchedBffOrders: readonly Record<string, unknown>[];
  candidateExternalSn: string | null;
  sessionDetail: ChatSessionDetailDTO;
  orderDossierHint?: WhisperOrderSnapshotCard | null;
  mentionableOrdersHint?: readonly CustomerOrderMentionItem[];
  nowMs: number;
  isSuperAdmin: boolean;
  timeoutMs?: number;
}): Promise<HydratedOrderDossier | null> {
  const timeoutMs = params.timeoutMs ?? DEFAULT_BFF_STOCK_TIMEOUT_MS;
  const effectiveCode =
    params.primaryOrderCode ??
    (params.intentMode !== WhisperIntentMode.GENERAL_QA
      ? (pickStr(params.fetchedBffOrders[0], 'orderCode', 'order_code')?.toUpperCase() ?? null)
      : null);
  if (!effectiveCode) return null;

  const encCode = encodeURIComponent(effectiveCode);
  const [directOrderRes, receiptsRes, rmaRes] = await Promise.all([
    params.bffClient.getJson<unknown>(`/api/v1/admin/orders/${encCode}`, undefined, timeoutMs).catch(() => null),
    params.bffClient.getJson<unknown>(`/api/v1/admin/orders/${encCode}/receipts`, undefined, timeoutMs).catch(() => null),
    params.bffClient.getJson<unknown>(`/api/v1/admin/rma?search=${encCode}&limit=10`, undefined, timeoutMs).catch(() => null),
  ]);

  let orderRes = directOrderRes;
  if ((!orderRes || !orderRes.ok) && params.candidateExternalSn) {
    const encExt = encodeURIComponent(params.candidateExternalSn);
    const extRes = await params.bffClient
      .getJson<unknown>(`/api/v1/admin/orders?externalOrderSn=${encExt}&search=${encExt}&limit=5`, undefined, timeoutMs)
      .catch(() => null);
    const firstMatch = extRes?.ok ? extractArrayFromBffData(extRes.data)[0] : undefined;
    if (extRes && firstMatch) orderRes = { ...extRes, data: firstMatch };
  }

  return hydrateDossierFromBffAndSession({
    orderCode: effectiveCode,
    orderRes,
    receiptsRes,
    rmaRes,
    sessionDetail: params.sessionDetail,
    orderDossierHint: params.orderDossierHint,
    mentionableOrdersHint: params.mentionableOrdersHint,
    nowMs: params.nowMs,
    isSuperAdmin: params.isSuperAdmin,
  });
}

export interface CatalogSkuLookupEntry {
  productId: string;
  productName: string;
  colorName?: string;
  colorHex?: string;
}

export function buildCatalogSkuLookupMaps(productRows: readonly Record<string, unknown>[]) {
  const bySkuCode = new Map<string, CatalogSkuLookupEntry>();
  const bySkuId = new Map<string, CatalogSkuLookupEntry>();
  const byProductId = new Map<string, Omit<CatalogSkuLookupEntry, 'productId'>>();
  for (const prod of productRows) {
    const pid = asString(prod.id);
    const pname = asString(prod.name);
    const variants = Array.isArray(prod.variants) ? (prod.variants as Record<string, unknown>[]) : [];
    if (pid && pname) {
      byProductId.set(pid, {
        productName: pname,
        colorName: asString(variants[0]?.colorName) || undefined,
        colorHex: asString(variants[0]?.colorHex) || undefined,
      });
    }
    for (const v of variants) {
      const colorName = asString(v.colorName) || undefined;
      const colorHex = asString(v.colorHex) || undefined;
      for (const s of Array.isArray(v.skus) ? (v.skus as Record<string, unknown>[]) : []) {
        const sid = asString(s.id);
        const scode = asString(s.skuCode);
        const info: CatalogSkuLookupEntry = { productId: pid, productName: pname, colorName, colorHex };
        if (sid) bySkuId.set(sid, info);
        if (scode) bySkuCode.set(scode.toUpperCase(), info);
      }
    }
  }
  return { bySkuCode, bySkuId, byProductId };
}

export function extractRetailPriceBySkuCode(productRows: readonly Record<string, unknown>[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const prod of productRows) {
    const prodPrice = pickNum(prod, 'salePriceVnd', 'basePriceVnd', 'priceVnd');
    const variants = Array.isArray(prod.variants) ? prod.variants : Array.isArray(prod.skus) ? prod.skus : [];
    for (const rawVar of variants) {
      const v = asObj(rawVar);
      if (!v) continue;
      const varPrice = pickNum(v, 'salePriceVnd', 'basePriceVnd', 'priceVnd') ?? prodPrice;
      const directSku = pickStr(v, 'skuCode', 'sku_code');
      if (directSku && varPrice !== null && varPrice > 0) map.set(directSku.toUpperCase(), Math.round(varPrice));
      for (const rawSku of Array.isArray(v.skus) ? v.skus : []) {
        const s = asObj(rawSku);
        const scode = pickStr(s, 'skuCode', 'sku_code');
        const skuPrice = pickNum(s, 'salePriceVnd', 'basePriceVnd', 'priceVnd') ?? varPrice;
        if (scode && skuPrice !== null && skuPrice > 0) map.set(scode.toUpperCase(), Math.round(skuPrice));
      }
    }
  }
  return map;
}

export interface NormalizedBffStockLevelRow {
  productId: string | null;
  skuId: string | null;
  skuCode: string;
  productName: string;
  colorName: string | null;
  sizeCode: string | null;
  availableQty: number;
  warehouseName: string | null;
}

export function normalizeStockLevelRow(
  raw: Record<string, unknown>,
  fallbackProductName?: string | null,
): NormalizedBffStockLevelRow | null {
  const skuCode = pickStr(raw, 'skuCode', 'sku_code', 'sku', 'variantSku');
  if (!skuCode) return null;

  const onHand = pickNum(raw, 'onHandQty', 'on_hand_qty', 'onHand', 'stockQty');
  const reserved = pickNum(raw, 'reservedQty', 'reserved_qty', 'reserved') ?? 0;
  const explicitAvailable = pickNum(raw, 'availableQty', 'available_qty', 'available', 'sellableQty', 'quantity');
  const availableQty = Math.max(0, Math.round(explicitAvailable ?? (onHand !== null ? Math.max(0, onHand - reserved) : 0)));

  let sizeCode = pickStr(raw, 'sizeCode', 'size_code', 'size');
  if (!sizeCode) {
    const skuTail = skuCode.split('-').pop() ?? '';
    if (/^(?:XXS|XS|S|M|L|XL|XXL|2XL|3XL|FREESIZE|FS|\d{2})$/i.test(skuTail)) sizeCode = skuTail.toUpperCase();
  } else {
    sizeCode = sizeCode.toUpperCase();
  }

  return {
    productId: pickStr(raw, 'productId', 'product_id'),
    skuId: pickStr(raw, 'skuId', 'sku_id'),
    skuCode,
    productName: pickStr(raw, 'productName', 'product_name', 'title', 'name') ?? fallbackProductName ?? skuCode,
    colorName: pickStr(raw, 'colorName', 'color_name', 'color'),
    sizeCode,
    availableQty,
    warehouseName: pickStr(raw, 'warehouseName', 'warehouse_name', 'warehouseCode', 'warehouse_code'),
  };
}

export function warehouseLast<T extends { warehouseCode?: unknown; warehouse_code?: unknown }>(
  rows: readonly T[],
  warehouseCode: string,
): T[] {
  return [...rows].sort(
    (a, b) =>
      Number((a.warehouseCode ?? a.warehouse_code) === warehouseCode) -
      Number((b.warehouseCode ?? b.warehouse_code) === warehouseCode),
  );
}

export function buildStockLookupMaps(
  rawStockData: unknown,
  preferredWarehouseCode = 'CENTRAL_WH',
) {
  const rows = extractArrayFromBffData(rawStockData);
  const bySkuId = new Map<string, Record<string, unknown>>();
  const bySkuCode = new Map<string, Record<string, unknown>>();
  for (const row of warehouseLast(rows, preferredWarehouseCode)) {
    const sid = pickStr(row, 'skuId', 'sku_id');
    const scode = pickStr(row, 'skuCode', 'sku_code');
    if (sid) bySkuId.set(sid, row);
    if (scode) bySkuCode.set(scode.toUpperCase(), row);
  }
  return { rows, bySkuId, bySkuCode };
}

export async function fetchLiveStockAvailabilityViaBff(params: {
  bffClient: OrderStockBffClientLike;
  orderItems: readonly HydratedOrderItem[];
  requestedSkuCodes: readonly string[];
  targetSize: string | null;
  targetColor: string | null;
  timeoutMs?: number;
}): Promise<WhisperStockAvailabilityItem[]> {
  const { bffClient, orderItems, requestedSkuCodes, targetSize, targetColor, timeoutMs = DEFAULT_BFF_STOCK_TIMEOUT_MS } = params;

  const primaryItem = orderItems[0] ?? null;
  const searchHint = primaryItem?.skuCode
    ? primaryItem.skuCode.split('-').slice(0, 2).join('-')
    : requestedSkuCodes[0]
      ? requestedSkuCodes[0].split('-').slice(0, 2).join('-')
      : (primaryItem?.productName ?? '');

  const stockPath = searchHint
    ? `/api/v1/admin/inventory/stock-levels?limit=200&search=${encodeURIComponent(searchHint)}`
    : '/api/v1/admin/inventory/stock-levels?limit=200';
  const stockRes = await bffClient.getJson<unknown>(stockPath, undefined, timeoutMs);
  let rawRows = stockRes.ok ? extractArrayFromBffData(stockRes.data) : [];
  if (rawRows.length === 0 && searchHint) {
    const broadRes = await bffClient.getJson<unknown>('/api/v1/admin/inventory/stock-levels?limit=200', undefined, timeoutMs);
    rawRows = broadRes.ok ? extractArrayFromBffData(broadRes.data) : [];
  }

  const variantMetaBySku = new Map<string, { productName: string; colorName: string | null; sizeCode: string | null }>();
  if (primaryItem?.productId) {
    const prodRes = await bffClient
      .getJson<unknown>(`/api/v1/admin/products/${encodeURIComponent(primaryItem.productId)}`, undefined, timeoutMs)
      .catch(() => null);
    const prodObj = asObj(prodRes?.ok ? prodRes.data : null);
    const prodNode = asObj(prodObj?.product) ?? prodObj;
    const prodName = pickStr(prodNode, 'name', 'title') ?? primaryItem.productName;
    for (const v of Array.isArray(prodNode?.variants) ? prodNode.variants : []) {
      const vRec = asObj(v);
      const sku = pickStr(vRec, 'skuCode', 'sku_code', 'sku');
      if (sku) {
        variantMetaBySku.set(sku.toUpperCase(), {
          productName: prodName,
          colorName: pickStr(vRec, 'colorName', 'color_name', 'color'),
          sizeCode: pickStr(vRec, 'sizeCode', 'size_code', 'size')?.toUpperCase() ?? null,
        });
      }
    }
  }

  const orderProductIds = new Set(orderItems.map((i) => i.productId).filter((v): v is string => Boolean(v)));
  const orderSkuPrefixes = [
    ...new Set(
      [...orderItems.map((i) => i.skuCode), ...requestedSkuCodes]
        .filter((v): v is string => Boolean(v))
        .map((sku) => {
          const parts = sku.toUpperCase().split('-');
          return parts.length >= 2 ? parts.slice(0, -1).join('-') : sku.toUpperCase();
        }),
    ),
  ];
  const orderProductNameTokens = orderItems.map((i) => foldVietnamese(i.productName)).filter((s) => s.length >= 3);

  const aggregatedBySku = new Map<
    string,
    { skuCode: string; productName: string; colorName: string | null; sizeCode: string | null; availableQty: number; warehouseNames: Set<string>; matchesOrder: boolean }
  >();

  for (const row of rawRows) {
    const norm = normalizeStockLevelRow(row, primaryItem?.productName ?? null);
    if (!norm) continue;
    const skuUpper = norm.skuCode.toUpperCase();
    const vMeta = variantMetaBySku.get(skuUpper);
    const productName = vMeta?.productName ?? norm.productName;
    const colorName = vMeta?.colorName ?? norm.colorName;
    const sizeCode = vMeta?.sizeCode ?? norm.sizeCode;
    const foldedName = foldVietnamese(productName);
    const matchesOrder =
      (orderItems.length === 0 && requestedSkuCodes.length === 0) ||
      Boolean(norm.productId && orderProductIds.has(norm.productId)) ||
      orderSkuPrefixes.some((p) => skuUpper === p || skuUpper.startsWith(`${p}-`) || skuUpper.startsWith(p)) ||
      orderProductNameTokens.some((tok) => foldedName.includes(tok) || tok.includes(foldedName));

    const existing = aggregatedBySku.get(skuUpper);
    if (existing) {
      existing.availableQty += norm.availableQty;
      if (norm.warehouseName) existing.warehouseNames.add(norm.warehouseName);
      existing.matchesOrder ||= matchesOrder;
    } else {
      aggregatedBySku.set(skuUpper, {
        skuCode: norm.skuCode,
        productName,
        colorName,
        sizeCode,
        availableQty: norm.availableQty,
        warehouseNames: new Set(norm.warehouseName ? [norm.warehouseName] : []),
        matchesOrder,
      });
    }
  }

  let candidates = Array.from(aggregatedBySku.values()).filter((c) => c.matchesOrder);
  if (candidates.length === 0 && aggregatedBySku.size > 0 && targetSize) {
    candidates = Array.from(aggregatedBySku.values()).filter((c) => c.sizeCode?.toUpperCase() === targetSize.toUpperCase());
  }

  const foldedTargetColor = targetColor ? foldVietnamese(targetColor) : null;
  return candidates
    .map((c) => {
      const sizeMatches = Boolean(targetSize && c.sizeCode?.toUpperCase() === targetSize.toUpperCase());
      const colorMatches = !foldedTargetColor || Boolean(c.colorName && foldVietnamese(c.colorName).includes(foldedTargetColor));
      return {
        skuCode: c.skuCode,
        productName: c.productName,
        colorName: c.colorName,
        sizeCode: c.sizeCode,
        availableQty: c.availableQty,
        inStock: c.availableQty > 0,
        warehouseName: c.warehouseNames.size > 0 ? Array.from(c.warehouseNames).join(', ') : null,
        isRequestedTarget: Boolean((targetSize && sizeMatches && colorMatches) || (!targetSize && foldedTargetColor && colorMatches)),
      };
    })
    .sort((a, b) => {
      if (Boolean(a.isRequestedTarget) !== Boolean(b.isRequestedTarget)) return a.isRequestedTarget ? -1 : 1;
      if (a.inStock !== b.inStock) return a.inStock ? -1 : 1;
      const idxA = CANONICAL_SIZE_SORT_ORDER.indexOf((a.sizeCode ?? '').toUpperCase());
      const idxB = CANONICAL_SIZE_SORT_ORDER.indexOf((b.sizeCode ?? '').toUpperCase());
      return idxA !== -1 && idxB !== -1 && idxA !== idxB ? idxA - idxB : a.skuCode.localeCompare(b.skuCode);
    })
    .slice(0, 12);
}
