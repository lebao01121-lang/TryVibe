import {
  BadGatewayException,
  BadRequestException,
  HttpException,
  Inject,
  Injectable,
} from '@nestjs/common';
import {
  asRecord,
  canReadCostPrice,
  Permission,
  PlatformProductRevenueQuerySchema,
  Role,
  type JwtAccessPayload,
  type PlatformProductRevenueResponseDto,
  type PlatformProductRevenueRowDto,
} from '@atelier/contracts';
import { HttpProxyService } from '../common/http-proxy.service';
import { BFF_CONFIG_TOKEN, type BffConfig } from '../config/env';
import { AuditLoggerService } from '../security/audit-logger.service';

export type FinancialReportGranularity = 'day' | 'month' | 'year';

export interface TimelineBucketDef {
  bucketKey: string;
  label: string;
}

export interface ResolvedTimelineWindow {
  granularity: FinancialReportGranularity;
  year: number;
  days: number;
  dateFrom: string;
  dateTo: string;
  buckets: TimelineBucketDef[];
}

export type RevenueOrderChannelKey =
  | 'STOREFRONT'
  | 'SHOPEE_SHOP'
  | 'TIKTOK_SHOP'
  | 'FACEBOOK_MESSENGER'
  | 'ZALO_OA'
  | 'SHOWROOM_POS'
  | 'O2O';

export interface RevenueTimelineResponseDto {
  granularity: FinancialReportGranularity;
  year: number;
  days: number;
  dateFrom: string;
  dateTo: string;
  costRedacted: boolean;
  kpis: {
    grossMerchandiseVnd: number;
    discountTotalVnd: number;
    platformFeeTotalVnd?: number;
    rmaRefundVnd: number;
    netRevenueVnd: number;
    cashCollectedVnd: number;
    shippingCollectedVnd: number;
    realizedCogsVnd: number | null;
    realizedGrossProfitVnd: number | null;
    realizedGrossMarginPct: number | null;
    validOrderCount: number;
    totalOrderCount: number;
    cancelledOrderCount: number;
    deliveredOrderCount: number;
    pendingFulfillmentCount: number;
    rmaCount: number;
  };
  series: Array<{
    bucketKey: string;
    label: string;
    netRevenueVnd: number;
    cashCollectedVnd: number;
    grossProfitVnd: number | null;
    cogsVnd: number | null;
    validOrderCount: number;
    cancelledOrderCount: number;
  }>;
  channelBreakdown: Array<{
    channelKey: RevenueOrderChannelKey;
    label: string;
    netRevenueVnd: number;
    orderCount: number;
    cancelledCount: number;
    sharePct: number;
  }>;
  orders: Array<{
    id: string;
    orderCode: string;
    occurredAt: string;
    orderChannel?: RevenueOrderChannelKey;
    channelLabel: string;
    status: string;
    customerName: string;
    customerPhone: string | null;
    primarySkuCode: string;
    primaryProductName: string;
    primaryVariantLabel: string;
    primaryImageUrl: string | null;
    itemCount: number;
    subtotalVnd: number;
    discountVnd: number;
    platformFeeVnd?: number;
    netMerchandiseVnd: number;
    shippingFeeVnd: number;
    grandTotalVnd: number;
    cashCollectedVnd: number;
    cogsVnd: number | null;
    grossProfitVnd: number | null;
    receiptNumber: string | null;
    providerTxId: string | null;
  }>;
  topProducts: Array<{
    skuCode: string;
    productName: string;
    variantLabel: string;
    imageUrl: string | null;
    soldQty: number;
    netRevenueVnd: number;
    cogsVnd: number | null;
    grossProfitVnd: number | null;
  }>;
  platformProductRows: PlatformProductRevenueRowDto[];
}

export interface InboundTimelineResponseDto {
  granularity: FinancialReportGranularity;
  year: number;
  days: number;
  dateFrom: string;
  dateTo: string;
  kpis: {
    completedInboundVnd: number;
    completedInboundQty: number;
    completedGrnCount: number;
    pendingPoVnd: number;
    pendingPoQty: number;
    pendingPoCount: number;
    totalPoVnd: number;
    totalPoCount: number;
    payableBalanceDueVnd: number;
    payablePaidVnd: number;
    payableOpenCount: number;
    inventoryValuationVnd: number;
    inventoryOnHandQty: number;
  };
  series: Array<{
    bucketKey: string;
    label: string;
    completedInboundVnd: number;
    pendingPoVnd: number;
    completedQty: number;
    totalOrderedQty: number;
    poCount: number;
  }>;
  supplierBreakdown: Array<{
    supplierId: string;
    supplierCode: string;
    supplierName: string;
    bankName: string;
    completedInboundVnd: number;
    pendingPoVnd: number;
    totalPoVnd: number;
    poCount: number;
    grnCount: number;
    balanceDueVnd: number;
    sharePct: number;
  }>;
  purchaseOrders: Array<{
    id: string;
    poNumber: string;
    grnNumber: string | null;
    occurredAt: string;
    status: string;
    isCompleted: boolean;
    supplierId: string;
    supplierCode: string;
    supplierName: string;
    supplierBankName: string;
    primarySkuCode: string;
    primaryProductName: string;
    primaryVariantLabel: string;
    primaryImageUrl: string | null;
    totalQty: number;
    receivedQty: number;
    unitCostVnd: number;
    totalAmountVnd: number;
    payableBalanceDueVnd: number;
    payableDueDate: string | null;
  }>;
}

export type CashflowEntryKind = 'IN' | 'OUT' | 'PAYABLE';
export type CashflowEntrySource =
  | 'ORDER_PAYMENT'
  | 'ORDER_REFUND'
  | 'SUPPLIER_PAID'
  | 'SUPPLIER_PAYABLE'
  | 'MANUAL_VOUCHER';

export interface CashflowLedgerEntryDto {
  id: string;
  code: string;
  occurredAt: string;
  kind: CashflowEntryKind;
  source: CashflowEntrySource;
  category: string;
  title: string;
  paymentMethod: string;
  referenceCode: string | null;
  amountVnd: number;
  statusLabel: string;
  dueDate: string | null;
  canDelete: boolean;
}

export interface CashflowLedgerResponseDto {
  granularity: FinancialReportGranularity;
  year: number;
  days: number;
  dateFrom: string;
  dateTo: string;
  costRedacted: boolean;
  kpis: {
    totalCashInVnd: number;
    cashInCount: number;
    totalCashOutVnd: number;
    cashOutCount: number;
    netCashflowVnd: number;
    upcomingPayableVnd: number;
    upcomingPayableCount: number;
    nextDueDate: string | null;
    manualVoucherCount: number;
  };
  series: Array<{
    bucketKey: string;
    label: string;
    cashInVnd: number;
    cashOutVnd: number;
    netCashflowVnd: number;
  }>;
  breakdown: Array<{
    id: string;
    label: string;
    kind: CashflowEntryKind;
    amountVnd: number;
    entryCount: number;
    sharePct: number;
  }>;
  entries: CashflowLedgerEntryDto[];
}

interface CatalogSkuMeta {
  productId: string | null;
  categorySlug: string | null;
  categoryName: string | null;
  skuId: string;
  skuCode: string;
  productName: string;
  colorName: string;
  sizeCode: string;
  variantLabel: string;
  imageUrl: string | null;
}

const VN_OFFSET_MS = 7 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_VOUCHER_AMOUNT_VND = 50_000_000_000;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const DEMO_IMAGE_DOMAIN_RE =
  /(?:unsplash\.com|placehold\.co|picsum\.photos|via\.placeholder\.com|dummyimage\.com|loremflickr\.com|pravatar\.cc)/i;

const NON_REVENUE_ORDER_STATUSES: ReadonlySet<string> = new Set([
  'CANCELLED',
  'CANCELED',
  'PAYMENT_FAILED',
  'EXPIRED',
  'VOIDED',
]);

const DELIVERED_ORDER_STATUSES: ReadonlySet<string> = new Set([
  'DELIVERED',
  'COMPLETED',
]);

const PAID_FALLBACK_ORDER_STATUSES: ReadonlySet<string> = new Set([
  'PAID',
  'CONFIRMED',
  'PROCESSING',
  'PACKING',
  'PACKED',
  'READY_TO_SHIP',
  'SHIPPED',
  'IN_TRANSIT',
  'DELIVERED',
  'COMPLETED',
]);

const CANCELLED_PO_STATUSES: ReadonlySet<string> = new Set([
  'CANCELLED',
  'CANCELED',
  'REJECTED',
  'VOIDED',
]);

const COMPLETED_PO_STATUSES: ReadonlySet<string> = new Set([
  'COMPLETED',
  'RECEIVED',
  'CLOSED',
  'GRN_COMPLETED',
]);

const ALL_REVENUE_CHANNEL_KEYS: readonly RevenueOrderChannelKey[] = [
  'STOREFRONT',
  'SHOPEE_SHOP',
  'TIKTOK_SHOP',
  'FACEBOOK_MESSENGER',
  'ZALO_OA',
  'SHOWROOM_POS',
  'O2O',
] as const;

const CHANNEL_LABELS: Record<RevenueOrderChannelKey, string> = {
  STOREFRONT: 'Website TryVibe (:3000)',
  SHOPEE_SHOP: 'Shopee Shop',
  TIKTOK_SHOP: 'TikTok Shop',
  FACEBOOK_MESSENGER: 'Facebook Messenger',
  ZALO_OA: 'Zalo Official Account',
  SHOWROOM_POS: 'Bán tại quầy (POS)',
  O2O: 'Giữ đồ Cửa hàng (O2O)',
};

const NON_COMMERCIAL_ORDER_CHANNELS: ReadonlySet<string> = new Set([
  'KOL_SEEDING',
  'DRAFT',
]);

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function toFiniteNumber(value: unknown, fallback = 0): number {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function toNonNegInt(value: unknown, fallback = 0): number {
  return Math.max(0, Math.round(toFiniteNumber(value, fallback)));
}

function round2(value: number): number {
  return Number.isFinite(value) ? Number(value.toFixed(2)) : 0;
}

function toPct(numerator: number, denominator: number): number {
  if (!Number.isFinite(denominator) || denominator <= 0) return 0;
  return round2((numerator / denominator) * 100);
}

function firstNonEmpty(...candidates: unknown[]): string | null {
  for (const item of candidates) {
    if (typeof item === 'string' && item.trim().length > 0) {
      return item.trim();
    }
  }
  return null;
}

function parseYmdUtcMs(ymd: string): number | null {
  if (!YMD_RE.test(ymd)) return null;
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() + 1 !== m ||
    dt.getUTCDate() !== d
  ) {
    return null;
  }
  return dt.getTime();
}

function addYmdDays(ymd: string, deltaDays: number): string {
  const baseMs = parseYmdUtcMs(ymd);
  if (baseMs === null) return ymd;
  const shifted = new Date(baseMs + deltaDays * DAY_MS);
  return `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())}`;
}

/**
 * Converts a Date, ISO timestamp, or YYYY-MM-DD string to Vietnam (`Asia/Ho_Chi_Minh`, UTC+7) YYYY-MM-DD.
 */
export function toVnYmd(input: unknown): string | null {
  if (input === null || input === undefined) return null;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return null;
    if (YMD_RE.test(trimmed)) {
      return parseYmdUtcMs(trimmed) !== null ? trimmed : null;
    }
    const parsed = Date.parse(trimmed);
    if (!Number.isFinite(parsed)) return null;
    const vn = new Date(parsed + VN_OFFSET_MS);
    return `${vn.getUTCFullYear()}-${pad2(vn.getUTCMonth() + 1)}-${pad2(vn.getUTCDate())}`;
  }
  if (input instanceof Date) {
    const ms = input.getTime();
    if (!Number.isFinite(ms)) return null;
    const vn = new Date(ms + VN_OFFSET_MS);
    return `${vn.getUTCFullYear()}-${pad2(vn.getUTCMonth() + 1)}-${pad2(vn.getUTCDate())}`;
  }
  return null;
}

export function sanitizeSupplierText(raw: unknown, fallback = 'Xưởng đối tác TryVibe'): string {
  const base = typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : fallback;
  return base.replace(/\bYaMe\b/gi, 'TryVibe').replace(/\s{2,}/g, ' ').trim();
}

export function sanitizeCatalogText(raw: unknown, fallback = ''): string {
  const base = typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : fallback;
  if (!base) return '';
  return base
    .replace(/\s+YaMe\b/gi, '')
    .replace(/\bYaMe\b/gi, 'TryVibe')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export function normalizeProductImageUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || DEMO_IMAGE_DOMAIN_RE.test(trimmed)) return null;
  if (
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('/')
  ) {
    return trimmed;
  }
  return null;
}

export function computeOrderRevenueBreakdown(order: Record<string, unknown>): {
  subtotalVnd: number;
  shippingFeeVnd: number;
  grandTotalVnd: number;
  discountVnd: number;
  netMerchandiseVnd: number;
} {
  const subtotalVnd = toNonNegInt(order.subtotalVnd);
  const shippingFeeVnd = toNonNegInt(order.shippingFeeVnd);
  const grandTotalVnd = toNonNegInt(
    order.grandTotalVnd ??
      order.totalAmountVnd ??
      order.totalVnd ??
      subtotalVnd + shippingFeeVnd,
  );
  const explicitDiscount =
    toNonNegInt(order.comboDiscountVnd) +
    toNonNegInt(order.voucherDiscountVnd) +
    toNonNegInt(order.vipDiscountVnd) +
    toNonNegInt(order.loyaltyDiscountVnd);
  const implicitDiscount = Math.max(0, subtotalVnd + shippingFeeVnd - grandTotalVnd);
  const discountVnd = Math.min(subtotalVnd, Math.max(explicitDiscount, implicitDiscount));
  const netMerchandiseVnd = Math.max(0, subtotalVnd - discountVnd);
  return {
    subtotalVnd,
    shippingFeeVnd,
    grandTotalVnd,
    discountVnd,
    netMerchandiseVnd,
  };
}

export function resolveTimelineWindow(
  rawQuery: Record<string, unknown>,
  now: Date = new Date(),
): ResolvedTimelineWindow {
  const todayYmd = toVnYmd(now) ?? '2026-12-28';
  const currentVnYear = Number(todayYmd.slice(0, 4));

  const granRaw =
    typeof rawQuery.granularity === 'string'
      ? rawQuery.granularity.trim().toLowerCase()
      : '';
  if (granRaw && granRaw !== 'day' && granRaw !== 'month' && granRaw !== 'year') {
    throw new BadRequestException('Tham số granularity phải là day, month hoặc year.');
  }
  const granularity: FinancialReportGranularity =
    (granRaw as FinancialReportGranularity) || 'day';

  let year = currentVnYear;
  if (rawQuery.year !== undefined && rawQuery.year !== null && rawQuery.year !== '') {
    const parsedYear = Number(rawQuery.year);
    if (!Number.isInteger(parsedYear) || parsedYear < 2000 || parsedYear > 2100) {
      throw new BadRequestException('Tham số year không hợp lệ (2000–2100).');
    }
    year = parsedYear;
  }

  let days = 14;
  if (rawQuery.days !== undefined && rawQuery.days !== null && rawQuery.days !== '') {
    const parsedDays = Number(rawQuery.days);
    if (!Number.isInteger(parsedDays) || parsedDays < 1 || parsedDays > 366) {
      throw new BadRequestException('Tham số days không hợp lệ (1–366).');
    }
    days = parsedDays;
  }

  if (granularity === 'day') {
    const rawFrom = rawQuery.dateFrom ?? rawQuery.from;
    const rawTo = rawQuery.dateTo ?? rawQuery.to;
    const customFrom =
      typeof rawFrom === 'string' && rawFrom.trim()
        ? (toVnYmd(rawFrom.trim()) ?? rawFrom.trim())
        : null;
    const customTo =
      typeof rawTo === 'string' && rawTo.trim()
        ? (toVnYmd(rawTo.trim()) ?? rawTo.trim())
        : null;
    if (customFrom && parseYmdUtcMs(customFrom) === null) {
      throw new BadRequestException('Tham số dateFrom/from phải theo định dạng YYYY-MM-DD.');
    }
    if (customTo && parseYmdUtcMs(customTo) === null) {
      throw new BadRequestException('Tham số dateTo/to phải theo định dạng YYYY-MM-DD.');
    }

    const dateTo = customTo ?? todayYmd;
    const dateFrom = customFrom ?? addYmdDays(dateTo, -(days - 1));
    const fromMs = parseYmdUtcMs(dateFrom)!;
    const toMs = parseYmdUtcMs(dateTo)!;
    if (fromMs > toMs) {
      throw new BadRequestException('Tham số dateFrom không được lớn hơn dateTo.');
    }
    const spanDays = Math.round((toMs - fromMs) / DAY_MS) + 1;
    if (spanDays > 366) {
      throw new BadRequestException('Khoảng ngày truy vấn tối đa 366 ngày.');
    }

    const buckets: TimelineBucketDef[] = [];
    for (let i = 0; i < spanDays; i += 1) {
      const ymd = addYmdDays(dateFrom, i);
      buckets.push({
        bucketKey: ymd,
        label: `${ymd.slice(8, 10)}/${ymd.slice(5, 7)}`,
      });
    }
    return {
      granularity,
      year: Number(dateTo.slice(0, 4)),
      days: spanDays,
      dateFrom,
      dateTo,
      buckets,
    };
  }

  if (granularity === 'month') {
    const buckets: TimelineBucketDef[] = [];
    for (let m = 1; m <= 12; m += 1) {
      const mm = pad2(m);
      buckets.push({
        bucketKey: `${year}-${mm}`,
        label: `T${mm}`,
      });
    }
    return {
      granularity,
      year,
      days,
      dateFrom: `${year}-01-01`,
      dateTo: `${year}-12-31`,
      buckets,
    };
  }

  const startYear = year - 2;
  const buckets: TimelineBucketDef[] = [startYear, year - 1, year].map((y) => ({
    bucketKey: String(y),
    label: `Năm ${y}`,
  }));
  return {
    granularity,
    year,
    days,
    dateFrom: `${startYear}-01-01`,
    dateTo: `${year}-12-31`,
    buckets,
  };
}

function matchBucketKey(ymd: string | null, window: ResolvedTimelineWindow): string | null {
  if (!ymd || ymd < window.dateFrom || ymd > window.dateTo) return null;
  if (window.granularity === 'day') return ymd;
  if (window.granularity === 'month') return ymd.slice(0, 7);
  return ymd.slice(0, 4);
}

export function normalizeOrderChannel(raw: unknown): RevenueOrderChannelKey {
  const upper = typeof raw === 'string' ? raw.trim().toUpperCase().replace(/[\s-]+/g, '_') : '';
  if (upper === 'SHOPEE' || upper === 'SHOPEE_SHOP') return 'SHOPEE_SHOP';
  if (
    upper === 'TIKTOK' ||
    upper === 'TIKTOK_SHOP' ||
    upper === 'TIKTOK_BUSINESS_DM' ||
    upper === 'TTS'
  ) {
    return 'TIKTOK_SHOP';
  }
  if (
    upper === 'FACEBOOK_MESSENGER' ||
    upper === 'FACEBOOK' ||
    upper === 'FACEBOOK_COMMENT' ||
    upper === 'FB_MESSENGER' ||
    upper === 'FBM' ||
    upper === 'META'
  ) {
    return 'FACEBOOK_MESSENGER';
  }
  if (upper === 'ZALO_OA' || upper === 'ZALO' || upper === 'ZLO' || upper === 'ZOA') {
    return 'ZALO_OA';
  }
  if (
    upper === 'SHOWROOM_POS' ||
    upper === 'POS' ||
    upper === 'IN_STORE' ||
    upper === 'COUNTER' ||
    upper === 'ADMIN' ||
    upper === 'TELESALE'
  ) {
    return 'SHOWROOM_POS';
  }
  if (upper === 'O2O' || upper === 'O2O_RESERVE' || upper === 'SHOWROOM') return 'O2O';
  return 'STOREFRONT';
}

function isNonCommercialOrderChannel(raw: unknown): boolean {
  const upper = typeof raw === 'string' ? raw.trim().toUpperCase().replace(/[\s-]+/g, '_') : '';
  return NON_COMMERCIAL_ORDER_CHANNELS.has(upper);
}

function parseOptionalChannelFilter(raw: unknown): RevenueOrderChannelKey | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toUpperCase() === 'ALL') return null;
  return normalizeOrderChannel(trimmed);
}

function translatePaymentMethod(raw: unknown): string {
  const val = typeof raw === 'string' ? raw.trim() : '';
  if (!val) return 'Chuyển khoản VietQR';
  const upper = val.toUpperCase();
  if (upper === 'VIETQR' || upper === 'SEPAY' || upper === 'QR') {
    return 'Chuyển khoản VietQR';
  }
  if (upper === 'CASH' || upper === 'TIEN_MAT') return 'Tiền mặt tại quầy';
  if (upper === 'COD') return 'Thu hộ COD';
  if (upper === 'BANK_TRANSFER' || upper === 'UNC') return 'Ủy nhiệm chi ngân hàng';
  if (upper === 'CARD' || upper === 'POS_CARD' || upper === 'PAYOS') {
    return 'Thẻ / Cổng thanh toán';
  }
  return val;
}

function unwrapPayloadData(body: unknown): unknown {
  const rec = asRecord(body);
  if (!rec) return body;
  return rec.data !== undefined ? rec.data : rec;
}

function extractArrayItems(body: unknown): Array<Record<string, unknown>> {
  const unwrapped = unwrapPayloadData(body);
  if (Array.isArray(unwrapped)) {
    return unwrapped
      .map((item) => asRecord(item))
      .filter((item): item is Record<string, unknown> => item !== null);
  }
  const obj = asRecord(unwrapped);
  const arr = Array.isArray(obj?.items) ? obj.items : [];
  return arr
    .map((item) => asRecord(item))
    .filter((item): item is Record<string, unknown> => item !== null);
}

function extractTotalPages(body: unknown): number {
  const root = asRecord(body);
  const data = asRecord(unwrapPayloadData(body));
  const pagination = asRecord(data?.pagination ?? root?.pagination);
  const rawPages =
    data?.totalPages ?? pagination?.totalPages ?? root?.totalPages ?? 1;
  return Math.max(1, Math.min(20, toNonNegInt(rawPages, 1)));
}

@Injectable()
export class AdminFinancialReportsService {
  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
    @Inject(AuditLoggerService) private readonly auditLogger: AuditLoggerService,
  ) {}

  private buildInternalHeaders(user: JwtAccessPayload): Record<string, string> {
    return {
      'x-user-id': user.sub,
      'x-user-email': user.email,
      'x-actor-roles': user.roles.join(','),
      'x-internal-secret': this.config.internalServiceSecret,
    };
  }

  private canCallerReadCosts(user: JwtAccessPayload): boolean {
    return canReadCostPrice(user.roles, user.permissions);
  }

  // shortcut: paginated in-memory fetch capped at 20 pages x 500 rows (10k rows), upgrade to dedicated SQL rollups when tenant volume exceeds 10k rows/year
  private async fetchPaginatedCollection(
    baseUrl: string,
    path: string,
    user: JwtAccessPayload,
    correlationId: string,
    pageParam: 'limit' | 'pageSize' = 'limit',
    pageSize = 500,
    extraQuery = '',
  ): Promise<Array<Record<string, unknown>>> {
    const headers = this.buildInternalHeaders(user);
    const suffix = extraQuery ? `&${extraQuery}` : '';
    const first = await this.proxy.request({
      method: 'GET',
      url: `${baseUrl}${path}?page=1&${pageParam}=${pageSize}${suffix}`,
      correlationId,
      extraHeaders: headers,
      timeoutMs: 8000,
    });
    if (!first.ok) return [];
    const items = [...extractArrayItems(first.body)];
    const totalPages = extractTotalPages(first.body);
    if (totalPages <= 1) return items;

    const rest = await Promise.all(
      Array.from({ length: totalPages - 1 }, (_, idx) =>
        this.proxy.request({
          method: 'GET',
          url: `${baseUrl}${path}?page=${idx + 2}&${pageParam}=${pageSize}${suffix}`,
          correlationId,
          extraHeaders: headers,
          timeoutMs: 8000,
        }),
      ),
    );
    for (const pageRes of rest) {
      if (pageRes.ok) {
        items.push(...extractArrayItems(pageRes.body));
      }
    }
    return items;
  }

  private async fetchCatalogSkuLookup(
    user: JwtAccessPayload,
    correlationId: string,
  ): Promise<Map<string, CatalogSkuMeta>> {
    const products = await this.fetchPaginatedCollection(
      this.config.upstreams.catalogLookbookUrl,
      '/v1/catalog/admin/products',
      user,
      correlationId,
      'pageSize',
      100,
      'includeArchived=true',
    );
    const lookup = new Map<string, CatalogSkuMeta>();
    for (const prod of products) {
      const productId = firstNonEmpty(prod.id, prod.productId);
      const catRec = asRecord(prod.category);
      const categorySlug = firstNonEmpty(
        prod.categorySlug,
        catRec?.slug,
        prod.categoryId,
      );
      const categoryName = sanitizeCatalogText(
        firstNonEmpty(prod.categoryName, catRec?.name, categorySlug),
      ) || null;
      const productName = sanitizeCatalogText(prod.name, 'Sản phẩm TryVibe');
      const prodThumb = normalizeProductImageUrl(
        prod.thumbnailUrl ?? prod.heroImageUrl,
      );
      const variants = Array.isArray(prod.variants) ? prod.variants : [];
      for (const rawVariant of variants) {
        const variant = asRecord(rawVariant);
        if (!variant) continue;
        const colorName = sanitizeCatalogText(variant.colorName);
        const variantImage =
          normalizeProductImageUrl(
            variant.lookbookMainUrl ??
              variant.rackFrontUrl ??
              variant.studioLayerUrl,
          ) ?? prodThumb;
        const skus = Array.isArray(variant.skus) ? variant.skus : [];
        for (const rawSku of skus) {
          const sku = asRecord(rawSku);
          if (!sku) continue;
          const skuId = firstNonEmpty(sku.id) ?? '';
          const skuCode = firstNonEmpty(sku.skuCode) ?? '';
          const sizeCode = firstNonEmpty(sku.sizeCode) ?? '';
          const variantLabel =
            [colorName, sizeCode ? `Size ${sizeCode}` : '']
              .filter(Boolean)
              .join(' · ') || 'Tiêu chuẩn';
          const meta: CatalogSkuMeta = {
            productId,
            categorySlug,
            categoryName,
            skuId,
            skuCode,
            productName,
            colorName,
            sizeCode,
            variantLabel,
            imageUrl: variantImage,
          };
          if (skuId) lookup.set(skuId, meta);
          if (skuCode) lookup.set(skuCode.toUpperCase(), meta);
        }
      }
    }
    return lookup;
  }

  async getRevenueTimeline(
    rawQuery: Record<string, unknown>,
    user: JwtAccessPayload,
    correlationId: string,
    now: Date = new Date(),
  ): Promise<RevenueTimelineResponseDto> {
    const window = resolveTimelineWindow(rawQuery, now);
    const costRedacted = !this.canCallerReadCosts(user);

    const [ordersRaw, rmasRaw, txsRaw, receiptsRaw, catalogLookup] =
      await Promise.all([
        this.fetchPaginatedCollection(
          this.config.orderRmaServiceUrl,
          '/v1/admin/orders',
          user,
          correlationId,
        ),
        this.fetchPaginatedCollection(
          this.config.orderRmaServiceUrl,
          '/v1/admin/rma',
          user,
          correlationId,
        ),
        this.fetchPaginatedCollection(
          this.config.paymentPromoServiceUrl,
          '/v1/payments/transactions',
          user,
          correlationId,
        ),
        this.fetchPaginatedCollection(
          this.config.paymentPromoServiceUrl,
          '/v1/receipts',
          user,
          correlationId,
        ),
        this.fetchCatalogSkuLookup(user, correlationId),
      ]);

    const txByOrderKey = new Map<
      string,
      { collectedVnd: number; providerTxId: string | null }
    >();
    for (const tx of txsRaw) {
      const status = String(tx.status ?? '').toUpperCase();
      const txType = String(tx.txType ?? 'CHARGE').toUpperCase();
      if (status !== 'SUCCEEDED' || txType !== 'CHARGE') continue;
      const amountVnd = toNonNegInt(tx.amountVnd);
      const providerTxId = firstNonEmpty(tx.providerTxId);
      for (const key of [firstNonEmpty(tx.orderId), firstNonEmpty(tx.orderCode)]) {
        if (!key) continue;
        const prev = txByOrderKey.get(key);
        txByOrderKey.set(key, {
          collectedVnd: (prev?.collectedVnd ?? 0) + amountVnd,
          providerTxId: prev?.providerTxId ?? providerTxId,
        });
      }
    }

    const receiptByOrderKey = new Map<string, string>();
    for (const receipt of receiptsRaw) {
      const receiptType = String(receipt.receiptType ?? 'PAYMENT').toUpperCase();
      if (receiptType !== 'PAYMENT') continue;
      const receiptNo = firstNonEmpty(receipt.receiptNumber);
      if (!receiptNo) continue;
      for (const key of [
        firstNonEmpty(receipt.orderId),
        firstNonEmpty(receipt.orderCode),
      ]) {
        if (key && !receiptByOrderKey.has(key)) {
          receiptByOrderKey.set(key, receiptNo);
        }
      }
    }

    const filterChannel = parseOptionalChannelFilter(
      rawQuery.orderChannel ?? rawQuery.channel,
    );
    const filterProductId =
      firstNonEmpty(rawQuery.productId)?.toLowerCase() ?? null;
    const filterSkuCode =
      firstNonEmpty(rawQuery.skuCode)?.toUpperCase() ?? null;
    const filterCategorySlug =
      firstNonEmpty(rawQuery.categorySlug)?.toLowerCase() ?? null;
    const filterSearch =
      firstNonEmpty(rawQuery.q, rawQuery.search)?.toLowerCase() ?? null;
    const hasItemFilter = Boolean(
      filterProductId || filterSkuCode || filterCategorySlug || filterSearch,
    );

    const rmaReturnedByOrderItem = new Map<string, number>();
    const rmaReturnedByOrderSku = new Map<string, number>();
    for (const rma of rmasRaw) {
      const rmaStatus = String(rma.status ?? '').toUpperCase();
      if (rmaStatus === 'REJECTED' || rmaStatus === 'CANCELLED') continue;
      const orderKeys = [
        firstNonEmpty(rma.orderId),
        firstNonEmpty(rma.orderCode),
      ].filter((k): k is string => Boolean(k));
      const rmaItems = Array.isArray(rma.items) ? rma.items : [];
      for (const rawRmaItem of rmaItems) {
        const rit = asRecord(rawRmaItem);
        if (!rit) continue;
        const retQty = toNonNegInt(rit.returnedQty ?? rit.qty ?? rit.quantity, 0);
        if (retQty <= 0) continue;
        const orderItemId = firstNonEmpty(rit.orderItemId);
        const skuKeyCandidates = [
          firstNonEmpty(rit.skuId)?.toUpperCase(),
          firstNonEmpty(rit.skuCode)?.toUpperCase(),
        ].filter((k): k is string => Boolean(k));
        for (const ok of orderKeys) {
          if (orderItemId) {
            const itemKey = `${ok}::${orderItemId}`;
            rmaReturnedByOrderItem.set(
              itemKey,
              (rmaReturnedByOrderItem.get(itemKey) ?? 0) + retQty,
            );
          } else {
            for (const sk of skuKeyCandidates) {
              const skuMapKey = `${ok}::${sk}`;
              rmaReturnedByOrderSku.set(
                skuMapKey,
                (rmaReturnedByOrderSku.get(skuMapKey) ?? 0) + retQty,
              );
            }
          }
        }
      }
    }

    const bucketMap = new Map<
      string,
      {
        bucketKey: string;
        label: string;
        netMerchandiseVnd: number;
        rmaRefundVnd: number;
        cashCollectedVnd: number;
        rawCogsVnd: number;
        validOrderCount: number;
        cancelledOrderCount: number;
      }
    >();
    for (const b of window.buckets) {
      bucketMap.set(b.bucketKey, {
        bucketKey: b.bucketKey,
        label: b.label,
        netMerchandiseVnd: 0,
        rmaRefundVnd: 0,
        cashCollectedVnd: 0,
        rawCogsVnd: 0,
        validOrderCount: 0,
        cancelledOrderCount: 0,
      });
    }

    const channelAcc: Record<
      RevenueOrderChannelKey,
      { netRevenueVnd: number; orderCount: number; cancelledCount: number }
    > = {
      STOREFRONT: { netRevenueVnd: 0, orderCount: 0, cancelledCount: 0 },
      SHOPEE_SHOP: { netRevenueVnd: 0, orderCount: 0, cancelledCount: 0 },
      TIKTOK_SHOP: { netRevenueVnd: 0, orderCount: 0, cancelledCount: 0 },
      FACEBOOK_MESSENGER: { netRevenueVnd: 0, orderCount: 0, cancelledCount: 0 },
      ZALO_OA: { netRevenueVnd: 0, orderCount: 0, cancelledCount: 0 },
      SHOWROOM_POS: { netRevenueVnd: 0, orderCount: 0, cancelledCount: 0 },
      O2O: { netRevenueVnd: 0, orderCount: 0, cancelledCount: 0 },
    };

    const topProductMap = new Map<
      string,
      {
        skuCode: string;
        productName: string;
        variantLabel: string;
        imageUrl: string | null;
        soldQty: number;
        netRevenueVnd: number;
        rawCogsVnd: number;
      }
    >();

    const platformProductMap = new Map<
      string,
      {
        productId: string | null;
        productName: string;
        categorySlug: string | null;
        categoryName: string | null;
        skuId: string | null;
        skuCode: string;
        imageUrl: string | null;
        orderChannel: RevenueOrderChannelKey;
        soldQty: number;
        grossMerchandiseVnd: number;
        discountVnd: number;
        platformFeeVnd: number;
        rawCogsVnd: number;
      }
    >();

    let grossMerchandiseVnd = 0;
    let discountTotalVnd = 0;
    let platformFeeTotalVnd = 0;
    let rmaRefundVnd = 0;
    let cashCollectedTotalVnd = 0;
    let shippingCollectedVnd = 0;
    let rawRealizedCogsVnd = 0;
    let validOrderCount = 0;
    let totalOrderCount = 0;
    let cancelledOrderCount = 0;
    let deliveredOrderCount = 0;
    let pendingFulfillmentCount = 0;

    const orderRows: RevenueTimelineResponseDto['orders'] = [];
    const includedOrderIds = new Set<string>();

    for (const order of ordersRaw) {
      // Exclude non-commercial 0₫ KOL sample gifting & draft orders
      if (isNonCommercialOrderChannel(order.orderChannel)) continue;

      const occurredAt =
        firstNonEmpty(order.createdAt, order.paidAt, order.deliveredAt) ?? '';
      const bucketKey = matchBucketKey(toVnYmd(occurredAt), window);
      if (!bucketKey) continue;
      const bucket = bucketMap.get(bucketKey);
      if (!bucket) continue;

      const channelKey = normalizeOrderChannel(order.orderChannel);
      if (filterChannel && channelKey !== filterChannel) continue;

      const id = firstNonEmpty(order.id, order.orderCode) ?? '';
      const orderCode = firstNonEmpty(order.orderCode, id) ?? '';
      const status = String(order.status ?? 'PENDING').toUpperCase();
      const channelLabel = CHANNEL_LABELS[channelKey];
      const isCancelled = NON_REVENUE_ORDER_STATUSES.has(status);
      const isDelivered = !isCancelled && DELIVERED_ORDER_STATUSES.has(status);

      const breakdown = computeOrderRevenueBreakdown(order);
      const extMeta = asRecord(order.externalMetadata ?? order.external_metadata_jsonb);
      const orderPlatformFeeTotal =
        toNonNegInt(
          order.platformFeeVnd ?? order.platform_fee_vnd ?? extMeta?.platformFeeVnd,
        ) + toNonNegInt(order.gatewayFeeVnd ?? order.gateway_fee_vnd);

      const rawItems = Array.isArray(order.items) ? order.items : [];
      const items = rawItems
        .map((it) => asRecord(it))
        .filter((it): it is Record<string, unknown> => it !== null);

      interface PreparedOrderLine {
        productId: string | null;
        categorySlug: string | null;
        categoryName: string | null;
        skuId: string | null;
        skuCode: string;
        skuKey: string;
        productName: string;
        variantLabel: string;
        imageUrl: string | null;
        qty: number;
        activeQty: number;
        netSoldQty: number;
        unitPriceVnd: number;
        grossSoldVnd: number;
        explicitAllocatedDiscountVnd: number;
        rawCogsActiveVnd: number;
        rawCogsSoldVnd: number;
        matchesItemFilter: boolean;
      }

      const preparedLines: PreparedOrderLine[] = [];
      const consumedSkuReturnBudget = new Map<string, number>();

      for (const item of items) {
        const qty = toNonNegInt(item.qty ?? item.quantity, 1);
        const cancelledQty = toNonNegInt(item.cancelledQty ?? item.cancelled_qty, 0);
        const activeQty = isCancelled ? qty : Math.max(0, qty - cancelledQty);

        const itemId = firstNonEmpty(item.id, item.orderItemId);
        const skuId = firstNonEmpty(item.skuId, item.sku_id);
        const skuCodeRaw = firstNonEmpty(item.skuCode, item.sku_code, item.sku) ?? '';
        const catMeta =
          (skuId ? catalogLookup.get(skuId) : undefined) ??
          (skuCodeRaw ? catalogLookup.get(skuCodeRaw.toUpperCase()) : undefined);

        const resolvedProductId = firstNonEmpty(item.productId, item.product_id, catMeta?.productId);
        const resolvedCategorySlug = firstNonEmpty(
          catMeta?.categorySlug,
          item.categorySlug,
          item.categoryId,
          item.category_id,
        );
        const resolvedCategoryName =
          sanitizeCatalogText(
            firstNonEmpty(catMeta?.categoryName, resolvedCategorySlug),
          ) || null;
        const resolvedSkuCode = skuCodeRaw || catMeta?.skuCode || 'SKU-UNKNOWN';
        const resolvedProductName = sanitizeCatalogText(
          firstNonEmpty(item.productName, item.product_name, catMeta?.productName),
          'Sản phẩm TryVibe',
        );
        const itemColor = sanitizeCatalogText(
          firstNonEmpty(item.colorName, item.color_name, catMeta?.colorName),
        );
        const itemSize =
          firstNonEmpty(item.sizeCode, item.size_code, catMeta?.sizeCode) ?? '';
        const variantLabel =
          [itemColor, itemSize ? `Size ${itemSize}` : ''].filter(Boolean).join(' · ') ||
          catMeta?.variantLabel ||
          'Tiêu chuẩn';
        const imageUrl =
          normalizeProductImageUrl(item.imageUrl ?? item.image_url) ??
          catMeta?.imageUrl ??
          null;

        let rmaReturnedQty = 0;
        if (!isCancelled && activeQty > 0) {
          const byItemId =
            (id && itemId ? rmaReturnedByOrderItem.get(`${id}::${itemId}`) : undefined) ??
            (orderCode && itemId
              ? rmaReturnedByOrderItem.get(`${orderCode}::${itemId}`)
              : undefined) ??
            0;
          if (byItemId > 0) {
            rmaReturnedQty = Math.min(activeQty, byItemId);
          } else {
            for (const candidateKey of [
              id && skuId ? `${id}::${skuId.toUpperCase()}` : null,
              orderCode && skuId ? `${orderCode}::${skuId.toUpperCase()}` : null,
              id ? `${id}::${resolvedSkuCode.toUpperCase()}` : null,
              orderCode ? `${orderCode}::${resolvedSkuCode.toUpperCase()}` : null,
            ]) {
              if (!candidateKey) continue;
              const totalRet = rmaReturnedByOrderSku.get(candidateKey) ?? 0;
              if (totalRet > 0) {
                const used = consumedSkuReturnBudget.get(candidateKey) ?? 0;
                const avail = Math.max(0, totalRet - used);
                if (avail > 0) {
                  rmaReturnedQty = Math.min(activeQty, avail);
                  consumedSkuReturnBudget.set(candidateKey, used + rmaReturnedQty);
                  break;
                }
              }
            }
          }
        }

        const netSoldQty = isCancelled ? 0 : Math.max(0, activeQty - rmaReturnedQty);
        const unitPriceVnd = toNonNegInt(item.unitPriceVnd ?? item.unit_price_vnd);
        const grossSoldVnd = netSoldQty * unitPriceVnd;
        const rawAllocDisc = toNonNegInt(
          item.allocatedDiscountVnd ?? item.allocated_discount_vnd,
        );
        const explicitAllocatedDiscountVnd =
          qty > 0 ? Math.round((rawAllocDisc * netSoldQty) / qty) : 0;

        const fullLineCogs = toNonNegInt(
          item.cogsTotalVnd ??
            item.cogs_total_vnd ??
            (item.unitCostSnapshotVnd !== undefined && item.unitCostSnapshotVnd !== null
              ? toNonNegInt(item.unitCostSnapshotVnd) * activeQty
              : item.unit_cost_snapshot_vnd !== undefined &&
                  item.unit_cost_snapshot_vnd !== null
                ? toNonNegInt(item.unit_cost_snapshot_vnd) * activeQty
                : 0),
        );
        const rawCogsActiveVnd = isCancelled ? 0 : fullLineCogs;
        const rawCogsSoldVnd =
          !isCancelled && activeQty > 0
            ? Math.round((fullLineCogs * netSoldQty) / activeQty)
            : 0;

        let matchesItemFilter = true;
        if (
          filterProductId &&
          (resolvedProductId ?? '').toLowerCase() !== filterProductId
        ) {
          matchesItemFilter = false;
        }
        if (
          matchesItemFilter &&
          filterSkuCode &&
          resolvedSkuCode.toUpperCase() !== filterSkuCode
        ) {
          matchesItemFilter = false;
        }
        if (
          matchesItemFilter &&
          filterCategorySlug &&
          (resolvedCategorySlug ?? '').toLowerCase() !== filterCategorySlug
        ) {
          matchesItemFilter = false;
        }
        if (matchesItemFilter && filterSearch) {
          const haystack = [
            resolvedProductName,
            resolvedSkuCode,
            resolvedCategoryName ?? '',
            resolvedCategorySlug ?? '',
            orderCode,
          ]
            .join(' ')
            .toLowerCase();
          if (!haystack.includes(filterSearch)) {
            matchesItemFilter = false;
          }
        }

        preparedLines.push({
          productId: resolvedProductId,
          categorySlug: resolvedCategorySlug,
          categoryName: resolvedCategoryName,
          skuId: skuId ?? (catMeta?.skuId || null),
          skuCode: resolvedSkuCode,
          skuKey: (resolvedSkuCode || skuId || 'SKU-UNKNOWN').toUpperCase(),
          productName: resolvedProductName,
          variantLabel,
          imageUrl,
          qty,
          activeQty,
          netSoldQty,
          unitPriceVnd,
          grossSoldVnd,
          explicitAllocatedDiscountVnd,
          rawCogsActiveVnd,
          rawCogsSoldVnd,
          matchesItemFilter,
        });
      }

      if (hasItemFilter && !preparedLines.some((l) => l.matchesItemFilter)) {
        continue;
      }

      if (id) includedOrderIds.add(id);
      if (orderCode) includedOrderIds.add(orderCode);
      totalOrderCount += 1;

      const matchedTx =
        (id ? txByOrderKey.get(id) : undefined) ??
        (orderCode ? txByOrderKey.get(orderCode) : undefined);
      const receiptNumber =
        (id ? receiptByOrderKey.get(id) : undefined) ??
        (orderCode ? receiptByOrderKey.get(orderCode) : undefined) ??
        firstNonEmpty(order.receiptNumber);

      // Allocate order-level voucher/combo/VIP/loyalty discounts & platform/gateway fees across active lines
      const totalOrderGrossSold = preparedLines.reduce((s, l) => s + l.grossSoldVnd, 0);
      const sumExplicitLineDisc = preparedLines.reduce(
        (s, l) => s + l.explicitAllocatedDiscountVnd,
        0,
      );
      const unallocatedOrderDisc = Math.max(0, breakdown.discountVnd - sumExplicitLineDisc);

      let remUnallocDisc = unallocatedOrderDisc;
      let remPlatformFee = isCancelled ? 0 : orderPlatformFeeTotal;
      const activeSoldLines = preparedLines.filter((l) => !isCancelled && l.netSoldQty > 0);

      let filteredOrderGross = 0;
      let filteredOrderDiscount = 0;
      let filteredOrderPlatformFee = 0;
      let filteredOrderCogs = 0;
      let itemCount = 0;

      for (let idx = 0; idx < preparedLines.length; idx += 1) {
        const line = preparedLines[idx]!;
        if (!hasItemFilter || line.matchesItemFilter) {
          itemCount += line.activeQty;
        }
        if (isCancelled || line.netSoldQty <= 0) continue;

        const isLastSoldLine = line === activeSoldLines[activeSoldLines.length - 1];
        const shareExtraDisc =
          totalOrderGrossSold > 0
            ? isLastSoldLine
              ? remUnallocDisc
              : Math.min(
                  remUnallocDisc,
                  Math.round((unallocatedOrderDisc * line.grossSoldVnd) / totalOrderGrossSold),
                )
            : 0;
        remUnallocDisc = Math.max(0, remUnallocDisc - shareExtraDisc);

        const sharePlatformFee =
          totalOrderGrossSold > 0
            ? isLastSoldLine
              ? remPlatformFee
              : Math.min(
                  remPlatformFee,
                  Math.round((orderPlatformFeeTotal * line.grossSoldVnd) / totalOrderGrossSold),
                )
            : 0;
        remPlatformFee = Math.max(0, remPlatformFee - sharePlatformFee);

        const lineTotalDiscount = Math.min(
          line.grossSoldVnd,
          line.explicitAllocatedDiscountVnd + shareExtraDisc,
        );
        const lineNetMerchandise = Math.max(0, line.grossSoldVnd - lineTotalDiscount);

        if (hasItemFilter && !line.matchesItemFilter) {
          continue;
        }

        filteredOrderGross += line.grossSoldVnd;
        filteredOrderDiscount += lineTotalDiscount;
        filteredOrderPlatformFee += sharePlatformFee;
        filteredOrderCogs += line.rawCogsActiveVnd;

        const existingTop = topProductMap.get(line.skuKey);
        if (existingTop) {
          existingTop.soldQty += line.netSoldQty;
          existingTop.netRevenueVnd += lineNetMerchandise;
          existingTop.rawCogsVnd += line.rawCogsSoldVnd;
          if (!existingTop.imageUrl && line.imageUrl) {
            existingTop.imageUrl = line.imageUrl;
          }
        } else {
          topProductMap.set(line.skuKey, {
            skuCode: line.skuCode,
            productName: line.productName,
            variantLabel: line.variantLabel,
            imageUrl: line.imageUrl,
            soldQty: line.netSoldQty,
            netRevenueVnd: lineNetMerchandise,
            rawCogsVnd: line.rawCogsSoldVnd,
          });
        }

        const matrixKey = `${line.skuKey}::${channelKey}`;
        const existingMatrix = platformProductMap.get(matrixKey);
        if (existingMatrix) {
          existingMatrix.soldQty += line.netSoldQty;
          existingMatrix.grossMerchandiseVnd += line.grossSoldVnd;
          existingMatrix.discountVnd += lineTotalDiscount;
          existingMatrix.platformFeeVnd += sharePlatformFee;
          existingMatrix.rawCogsVnd += line.rawCogsSoldVnd;
          if (!existingMatrix.imageUrl && line.imageUrl) {
            existingMatrix.imageUrl = line.imageUrl;
          }
        } else {
          platformProductMap.set(matrixKey, {
            productId: line.productId,
            productName: line.productName,
            categorySlug: line.categorySlug,
            categoryName: line.categoryName,
            skuId: line.skuId,
            skuCode: line.skuCode,
            imageUrl: line.imageUrl,
            orderChannel: channelKey,
            soldQty: line.netSoldQty,
            grossMerchandiseVnd: line.grossSoldVnd,
            discountVnd: lineTotalDiscount,
            platformFeeVnd: sharePlatformFee,
            rawCogsVnd: line.rawCogsSoldVnd,
          });
        }
      }

      if (itemCount === 0) itemCount = items.length;
      const orderRawCogs = hasItemFilter
        ? filteredOrderCogs
        : preparedLines.reduce((s, l) => s + l.rawCogsActiveVnd, 0);

      const primaryLine =
        (hasItemFilter
          ? preparedLines.find((l) => l.matchesItemFilter)
          : preparedLines[0]) ?? preparedLines[0];
      const primarySkuCode = primaryLine?.skuCode || '—';
      const primaryProductName = primaryLine?.productName || 'Sản phẩm TryVibe';
      const primaryVariantLabel = primaryLine?.variantLabel || 'Tiêu chuẩn';
      const primaryImageUrl = primaryLine?.imageUrl ?? null;

      let orderCashCollected = 0;
      const orderSubtotal = hasItemFilter ? filteredOrderGross : breakdown.subtotalVnd;
      let orderDiscount = 0;
      let orderPlatformFee = 0;
      let orderNetMerchandise = 0;
      let orderGrossProfit = 0;

      if (isCancelled) {
        cancelledOrderCount += 1;
        bucket.cancelledOrderCount += 1;
        channelAcc[channelKey].cancelledCount += 1;
      } else {
        validOrderCount += 1;
        if (isDelivered) {
          deliveredOrderCount += 1;
        } else {
          pendingFulfillmentCount += 1;
        }
        orderDiscount = hasItemFilter ? filteredOrderDiscount : breakdown.discountVnd;
        orderPlatformFee = hasItemFilter ? filteredOrderPlatformFee : orderPlatformFeeTotal;
        orderNetMerchandise = hasItemFilter
          ? Math.max(0, filteredOrderGross - filteredOrderDiscount)
          : breakdown.netMerchandiseVnd;
        const fullCashCollected = matchedTx
          ? matchedTx.collectedVnd
          : order.paidAt || PAID_FALLBACK_ORDER_STATUSES.has(status)
            ? breakdown.grandTotalVnd
            : 0;
        orderCashCollected =
          hasItemFilter && breakdown.subtotalVnd > 0
            ? Math.round((fullCashCollected * orderSubtotal) / breakdown.subtotalVnd)
            : fullCashCollected;
        orderGrossProfit = orderNetMerchandise - orderPlatformFee - orderRawCogs;

        grossMerchandiseVnd += orderSubtotal;
        discountTotalVnd += orderDiscount;
        platformFeeTotalVnd += orderPlatformFee;
        cashCollectedTotalVnd += orderCashCollected;
        if (!hasItemFilter && orderCashCollected > 0) {
          shippingCollectedVnd += breakdown.shippingFeeVnd;
        }
        rawRealizedCogsVnd += orderRawCogs;

        bucket.validOrderCount += 1;
        bucket.netMerchandiseVnd += Math.max(0, orderNetMerchandise - orderPlatformFee);
        bucket.cashCollectedVnd += orderCashCollected;
        bucket.rawCogsVnd += orderRawCogs;

        channelAcc[channelKey].orderCount += 1;
        channelAcc[channelKey].netRevenueVnd += Math.max(
          0,
          orderNetMerchandise - orderPlatformFee,
        );
      }

      const shippingAddr = asRecord(order.shippingAddress);
      const customerName =
        firstNonEmpty(
          order.customerName,
          shippingAddr?.recipientName,
          shippingAddr?.fullName,
          order.customerEmail,
        ) ?? 'Khách lẻ TryVibe';
      const customerPhone = firstNonEmpty(
        order.customerPhone,
        shippingAddr?.phone,
      );

      orderRows.push({
        id,
        orderCode,
        occurredAt,
        orderChannel: channelKey,
        channelLabel,
        status,
        customerName,
        customerPhone,
        primarySkuCode,
        primaryProductName,
        primaryVariantLabel,
        primaryImageUrl,
        itemCount,
        subtotalVnd: orderSubtotal,
        discountVnd: orderDiscount,
        platformFeeVnd: orderPlatformFee,
        netMerchandiseVnd: orderNetMerchandise,
        shippingFeeVnd: hasItemFilter ? 0 : breakdown.shippingFeeVnd,
        grandTotalVnd: hasItemFilter ? orderNetMerchandise : breakdown.grandTotalVnd,
        cashCollectedVnd: orderCashCollected,
        cogsVnd: costRedacted ? null : isCancelled ? 0 : orderRawCogs,
        grossProfitVnd: costRedacted ? null : isCancelled ? 0 : orderGrossProfit,
        receiptNumber: receiptNumber ?? null,
        providerTxId: matchedTx?.providerTxId ?? null,
      });
    }

    let rmaCount = 0;
    for (const rma of rmasRaw) {
      const rmaStatus = String(rma.status ?? '').toUpperCase();
      if (rmaStatus === 'REJECTED' || rmaStatus === 'CANCELLED') continue;
      if (filterChannel || hasItemFilter) {
        const rmaOrderId = firstNonEmpty(rma.orderId);
        const rmaOrderCode = firstNonEmpty(rma.orderCode);
        const matchedFilteredOrder =
          (rmaOrderId && includedOrderIds.has(rmaOrderId)) ||
          (rmaOrderCode && includedOrderIds.has(rmaOrderCode));
        if (!matchedFilteredOrder) continue;
      }
      const occurredAt = firstNonEmpty(
        rma.refundedAt,
        rma.completedAt,
        rma.updatedAt,
        rma.createdAt,
      );
      const bucketKey = matchBucketKey(toVnYmd(occurredAt), window);
      if (!bucketKey) continue;
      rmaCount += 1;
      const refundAmt = toNonNegInt(
        rma.refundAmountVnd ?? rma.approvedRefundVnd,
      );
      if (
        refundAmt > 0 &&
        ['REFUNDED', 'COMPLETED', 'APPROVED_REFUND', 'CLOSED'].includes(
          rmaStatus,
        )
      ) {
        rmaRefundVnd += refundAmt;
        const bucket = bucketMap.get(bucketKey);
        if (bucket) bucket.rmaRefundVnd += refundAmt;
      }
    }

    const netRevenueVnd = Math.max(
      0,
      grossMerchandiseVnd - discountTotalVnd - platformFeeTotalVnd - rmaRefundVnd,
    );
    const realizedGrossProfitRaw = netRevenueVnd - rawRealizedCogsVnd;
    const realizedGrossMarginPctRaw =
      netRevenueVnd > 0 ? round2((realizedGrossProfitRaw / netRevenueVnd) * 100) : 0;

    const series: RevenueTimelineResponseDto['series'] = window.buckets.map(
      (b) => {
        const acc = bucketMap.get(b.bucketKey)!;
        const bucketNetRev = Math.max(
          0,
          acc.netMerchandiseVnd - acc.rmaRefundVnd,
        );
        const bucketProfit = bucketNetRev - acc.rawCogsVnd;
        return {
          bucketKey: b.bucketKey,
          label: b.label,
          netRevenueVnd: bucketNetRev,
          cashCollectedVnd: acc.cashCollectedVnd,
          grossProfitVnd: costRedacted ? null : bucketProfit,
          cogsVnd: costRedacted ? null : acc.rawCogsVnd,
          validOrderCount: acc.validOrderCount,
          cancelledOrderCount: acc.cancelledOrderCount,
        };
      },
    );

    const totalChannelRevenue = ALL_REVENUE_CHANNEL_KEYS.reduce(
      (sum, key) => sum + channelAcc[key].netRevenueVnd,
      0,
    );
    const channelBreakdown: RevenueTimelineResponseDto['channelBreakdown'] =
      ALL_REVENUE_CHANNEL_KEYS.map((channelKey) => ({
        channelKey,
        label: CHANNEL_LABELS[channelKey],
        netRevenueVnd: channelAcc[channelKey].netRevenueVnd,
        orderCount: channelAcc[channelKey].orderCount,
        cancelledCount: channelAcc[channelKey].cancelledCount,
        sharePct: toPct(
          channelAcc[channelKey].netRevenueVnd,
          totalChannelRevenue,
        ),
      }));

    orderRows.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));

    const topProducts: RevenueTimelineResponseDto['topProducts'] = Array.from(
      topProductMap.values(),
    )
      .sort(
        (a, b) => b.netRevenueVnd - a.netRevenueVnd || b.soldQty - a.soldQty,
      )
      .slice(0, 20)
      .map((p) => ({
        skuCode: p.skuCode,
        productName: p.productName,
        variantLabel: p.variantLabel,
        imageUrl: p.imageUrl,
        soldQty: p.soldQty,
        netRevenueVnd: p.netRevenueVnd,
        cogsVnd: costRedacted ? null : p.rawCogsVnd,
        grossProfitVnd: costRedacted ? null : p.netRevenueVnd - p.rawCogsVnd,
      }));

    const platformProductRows: PlatformProductRevenueRowDto[] = Array.from(
      platformProductMap.values(),
    )
      .map((row) => {
        const discountAndPlatformFeeVnd = row.discountVnd + row.platformFeeVnd;
        const netShopPayoutVnd = Math.max(
          0,
          row.grossMerchandiseVnd - discountAndPlatformFeeVnd,
        );
        return {
          productId: row.productId,
          productName: row.productName,
          categorySlug: row.categorySlug,
          categoryName: row.categoryName,
          skuId: row.skuId,
          skuCode: row.skuCode,
          imageUrl: row.imageUrl,
          orderChannel: row.orderChannel,
          soldQty: row.soldQty,
          grossMerchandiseVnd: row.grossMerchandiseVnd,
          discountAndPlatformFeeVnd,
          platformFeeVnd: row.platformFeeVnd,
          discountVnd: row.discountVnd,
          netShopPayoutVnd,
          cogsVnd: costRedacted ? null : row.rawCogsVnd,
          grossProfitVnd: costRedacted
            ? null
            : netShopPayoutVnd - row.rawCogsVnd,
          costRedacted,
        };
      })
      .sort(
        (a, b) =>
          b.netShopPayoutVnd - a.netShopPayoutVnd || b.soldQty - a.soldQty,
      );

    return {
      granularity: window.granularity,
      year: window.year,
      days: window.days,
      dateFrom: window.dateFrom,
      dateTo: window.dateTo,
      costRedacted,
      kpis: {
        grossMerchandiseVnd,
        discountTotalVnd,
        platformFeeTotalVnd,
        rmaRefundVnd,
        netRevenueVnd,
        cashCollectedVnd: cashCollectedTotalVnd,
        shippingCollectedVnd,
        realizedCogsVnd: costRedacted ? null : rawRealizedCogsVnd,
        realizedGrossProfitVnd: costRedacted ? null : realizedGrossProfitRaw,
        realizedGrossMarginPct: costRedacted ? null : realizedGrossMarginPctRaw,
        validOrderCount,
        totalOrderCount,
        cancelledOrderCount,
        deliveredOrderCount,
        pendingFulfillmentCount,
        rmaCount,
      },
      series,
      channelBreakdown,
      orders: orderRows,
      topProducts,
      platformProductRows,
    };
  }

  async getPlatformProductRevenue(
    rawQuery: Record<string, unknown>,
    user: JwtAccessPayload,
    correlationId: string,
    now: Date = new Date(),
  ): Promise<PlatformProductRevenueResponseDto> {
    const parsedPage = PlatformProductRevenueQuerySchema.safeParse({
      page: rawQuery.page,
      limit: rawQuery.limit ?? rawQuery.pageSize,
    });
    const page = parsedPage.success ? parsedPage.data.page : 1;
    const limit = parsedPage.success ? parsedPage.data.limit : 20;

    const timeline = await this.getRevenueTimeline(
      {
        ...rawQuery,
        ...(rawQuery.granularity === undefined &&
        (rawQuery.from !== undefined ||
          rawQuery.to !== undefined ||
          rawQuery.dateFrom !== undefined ||
          rawQuery.dateTo !== undefined)
          ? { granularity: 'day' }
          : { granularity: rawQuery.granularity ?? 'day', days: rawQuery.days ?? 30 }),
      },
      user,
      correlationId,
      now,
    );

    const allRows = timeline.platformProductRows;
    const total = allRows.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const clampedPage = Math.min(page, totalPages);
    const offset = (clampedPage - 1) * limit;

    return {
      items: allRows.slice(offset, offset + limit),
      total,
      page: clampedPage,
      limit,
      costRedacted: timeline.costRedacted,
      generatedAt: now.toISOString(),
    };
  }

  async getInboundTimeline(
    rawQuery: Record<string, unknown>,
    user: JwtAccessPayload,
    correlationId: string,
    now: Date = new Date(),
  ): Promise<InboundTimelineResponseDto> {
    const window = resolveTimelineWindow(rawQuery, now);
    const headers = this.buildInternalHeaders(user);

    const [
      posRaw,
      grnsRaw,
      payablesRaw,
      suppliersRes,
      valuationsRes,
      catalogLookup,
    ] = await Promise.all([
      this.fetchPaginatedCollection(
        this.config.inventoryServiceUrl,
        '/v1/procurement/purchase-orders',
        user,
        correlationId,
      ),
      this.fetchPaginatedCollection(
        this.config.inventoryServiceUrl,
        '/v1/procurement/goods-receipts',
        user,
        correlationId,
      ),
      this.fetchPaginatedCollection(
        this.config.inventoryServiceUrl,
        '/v1/procurement/payables',
        user,
        correlationId,
      ),
      this.proxy.request({
        method: 'GET',
        url: `${this.config.inventoryServiceUrl}/v1/procurement/suppliers`,
        correlationId,
        extraHeaders: headers,
        timeoutMs: 8000,
      }),
      this.proxy.request({
        method: 'GET',
        url: `${this.config.inventoryServiceUrl}/v1/internal/bi/inventory-health`,
        correlationId,
        extraHeaders: headers,
        timeoutMs: 8000,
      }),
      this.fetchCatalogSkuLookup(user, correlationId),
    ]);

    const suppliersList = suppliersRes.ok
      ? extractArrayItems(suppliersRes.body)
      : [];
    const supplierByKey = new Map<
      string,
      { id: string; code: string; name: string; bankName: string }
    >();
    for (const sup of suppliersList) {
      const id = firstNonEmpty(sup.id) ?? '';
      const code = firstNonEmpty(sup.code) ?? '';
      const meta = {
        id: id || code,
        code: code || id,
        name: sanitizeSupplierText(sup.name ?? sup.legalName),
        bankName: firstNonEmpty(sup.bankName) ?? 'Chưa cập nhật',
      };
      if (id) supplierByKey.set(id, meta);
      if (code) supplierByKey.set(code, meta);
    }

    const grnsByPoKey = new Map<string, Array<Record<string, unknown>>>();
    let completedGrnCount = 0;
    for (const grn of grnsRaw) {
      const grnYmd = toVnYmd(grn.createdAt ?? grn.receivedAt);
      if (matchBucketKey(grnYmd, window)) {
        completedGrnCount += 1;
      }
      for (const key of [firstNonEmpty(grn.poId), firstNonEmpty(grn.poNumber)]) {
        if (!key) continue;
        const list = grnsByPoKey.get(key) ?? [];
        if (!list.includes(grn)) list.push(grn);
        grnsByPoKey.set(key, list);
      }
    }

    const payableByPoKey = new Map<
      string,
      { balanceDueVnd: number; dueDate: string | null }
    >();
    const supplierOpenBalance = new Map<string, number>();
    let payableBalanceDueVnd = 0;
    let payablePaidVnd = 0;
    let payableOpenCount = 0;

    for (const pay of payablesRaw) {
      const dueVnd = toNonNegInt(pay.balanceDueVnd);
      const paidVnd = toNonNegInt(pay.paidAmountVnd);
      const dueDate = firstNonEmpty(pay.dueDate);
      const createdYmd = toVnYmd(pay.createdAt);
      const paidYmd = toVnYmd(pay.paidAt ?? pay.createdAt);

      if (paidVnd > 0 && matchBucketKey(paidYmd, window)) {
        payablePaidVnd += paidVnd;
      }
      if (dueVnd > 0 && (!createdYmd || createdYmd <= window.dateTo)) {
        payableBalanceDueVnd += dueVnd;
        payableOpenCount += 1;
        const supKey =
          firstNonEmpty(pay.supplierId, pay.supplierCode) ?? 'UNKNOWN';
        supplierOpenBalance.set(
          supKey,
          (supplierOpenBalance.get(supKey) ?? 0) + dueVnd,
        );
      }

      for (const key of [firstNonEmpty(pay.poId), firstNonEmpty(pay.poNumber)]) {
        if (!key) continue;
        const prev = payableByPoKey.get(key);
        const nextDue =
          prev?.dueDate && dueDate
            ? prev.dueDate <= dueDate
              ? prev.dueDate
              : dueDate
            : (prev?.dueDate ?? dueDate);
        payableByPoKey.set(key, {
          balanceDueVnd: (prev?.balanceDueVnd ?? 0) + dueVnd,
          dueDate: nextDue ?? null,
        });
      }
    }

    const bucketMap = new Map<
      string,
      {
        bucketKey: string;
        label: string;
        completedInboundVnd: number;
        pendingPoVnd: number;
        completedQty: number;
        totalOrderedQty: number;
        poCount: number;
      }
    >();
    for (const b of window.buckets) {
      bucketMap.set(b.bucketKey, {
        bucketKey: b.bucketKey,
        label: b.label,
        completedInboundVnd: 0,
        pendingPoVnd: 0,
        completedQty: 0,
        totalOrderedQty: 0,
        poCount: 0,
      });
    }

    const supplierAcc = new Map<
      string,
      {
        supplierId: string;
        supplierCode: string;
        supplierName: string;
        bankName: string;
        completedInboundVnd: number;
        pendingPoVnd: number;
        totalPoVnd: number;
        poCount: number;
        grnCount: number;
      }
    >();

    let completedInboundVnd = 0;
    let completedInboundQty = 0;
    let pendingPoVnd = 0;
    let pendingPoQty = 0;
    let pendingPoCount = 0;
    let totalPoVnd = 0;
    let totalPoCount = 0;

    const poRows: InboundTimelineResponseDto['purchaseOrders'] = [];

    for (const po of posRaw) {
      const occurredAt =
        firstNonEmpty(po.createdAt, po.approvedAt, po.updatedAt) ?? '';
      const bucketKey = matchBucketKey(toVnYmd(occurredAt), window);
      if (!bucketKey) continue;
      const bucket = bucketMap.get(bucketKey);
      if (!bucket) continue;

      const id = firstNonEmpty(po.id, po.poNumber) ?? '';
      const poNumber = firstNonEmpty(po.poNumber, id) ?? '';
      const statusRaw = String(po.status ?? 'DRAFT').toUpperCase();
      const canonicalRaw = String(
        po.canonicalStatus ?? statusRaw,
      ).toUpperCase();
      const isCancelled =
        CANCELLED_PO_STATUSES.has(statusRaw) ||
        CANCELLED_PO_STATUSES.has(canonicalRaw);

      const poGrns =
        (id ? grnsByPoKey.get(id) : undefined) ??
        (poNumber ? grnsByPoKey.get(poNumber) : undefined) ??
        [];
      const grnNumber = firstNonEmpty(poGrns[0]?.grnNumber);

      const rawItems = Array.isArray(po.items) ? po.items : [];
      const items = rawItems
        .map((it) => asRecord(it))
        .filter((it): it is Record<string, unknown> => it !== null);

      const totalQty =
        toNonNegInt(po.totalOrderedQty) ||
        items.reduce((s, it) => s + toNonNegInt(it.orderedQty), 0);
      const receivedQty =
        toNonNegInt(po.totalReceivedQty) ||
        poGrns.reduce((s, g) => s + toNonNegInt(g.totalAcceptedQty), 0);
      const totalAmountVnd =
        toNonNegInt(po.totalAmountVnd ?? po.totalCostVnd) ||
        items.reduce(
          (s, it) =>
            s +
            toNonNegInt(
              it.lineCostVnd ??
                toNonNegInt(it.unitCostVnd) * toNonNegInt(it.orderedQty),
            ),
          0,
        );

      const isCompleted =
        !isCancelled &&
        (COMPLETED_PO_STATUSES.has(statusRaw) ||
          COMPLETED_PO_STATUSES.has(canonicalRaw) ||
          (poGrns.length > 0 && totalQty > 0 && receivedQty >= totalQty));

      const supIdRaw = firstNonEmpty(po.supplierId) ?? '';
      const supCodeRaw = firstNonEmpty(po.supplierCode) ?? '';
      const supMeta =
        (supIdRaw ? supplierByKey.get(supIdRaw) : undefined) ??
        (supCodeRaw ? supplierByKey.get(supCodeRaw) : undefined);
      const supplierId = supIdRaw || supMeta?.id || supCodeRaw || 'UNKNOWN';
      const supplierCode = supCodeRaw || supMeta?.code || supplierId;
      const supplierName =
        supMeta?.name ?? sanitizeSupplierText(po.supplierName);
      const supplierBankName = supMeta?.bankName ?? 'Chưa cập nhật';

      const item0 = items[0];
      const sku0Id = firstNonEmpty(item0?.skuId) ?? '';
      const sku0Code = firstNonEmpty(item0?.skuCode, item0?.sku) ?? '';
      const cat0 =
        (sku0Id ? catalogLookup.get(sku0Id) : undefined) ??
        (sku0Code ? catalogLookup.get(sku0Code.toUpperCase()) : undefined);

      const primarySkuCode = sku0Code || cat0?.skuCode || '—';
      const primaryProductName = sanitizeCatalogText(
        firstNonEmpty(item0?.productName, cat0?.productName),
        'Sản phẩm nhập kho TryVibe',
      );
      const primaryVariantLabel =
        cat0?.variantLabel ||
        sanitizeCatalogText(
          firstNonEmpty(item0?.variantLabel, item0?.colorName),
          'Tiêu chuẩn',
        );
      const primaryImageUrl =
        normalizeProductImageUrl(item0?.imageUrl) ?? cat0?.imageUrl ?? null;
      const unitCostVnd =
        toNonNegInt(item0?.unitCostVnd) ||
        (totalQty > 0 ? Math.round(totalAmountVnd / totalQty) : 0);

      const poPayable =
        (id ? payableByPoKey.get(id) : undefined) ??
        (poNumber ? payableByPoKey.get(poNumber) : undefined);

      if (!isCancelled) {
        totalPoCount += 1;
        totalPoVnd += totalAmountVnd;
        bucket.poCount += 1;
        bucket.totalOrderedQty += totalQty;

        if (isCompleted) {
          completedInboundVnd += totalAmountVnd;
          completedInboundQty += receivedQty || totalQty;
          bucket.completedInboundVnd += totalAmountVnd;
          bucket.completedQty += receivedQty || totalQty;
        } else {
          pendingPoCount += 1;
          pendingPoVnd += totalAmountVnd;
          pendingPoQty += Math.max(0, totalQty - receivedQty);
          bucket.pendingPoVnd += totalAmountVnd;
        }

        const supGroupKey = supplierId || supplierCode;
        const acc = supplierAcc.get(supGroupKey) ?? {
          supplierId,
          supplierCode,
          supplierName,
          bankName: supplierBankName,
          completedInboundVnd: 0,
          pendingPoVnd: 0,
          totalPoVnd: 0,
          poCount: 0,
          grnCount: 0,
        };
        acc.poCount += 1;
        acc.grnCount += poGrns.length;
        acc.totalPoVnd += totalAmountVnd;
        if (isCompleted) {
          acc.completedInboundVnd += totalAmountVnd;
        } else {
          acc.pendingPoVnd += totalAmountVnd;
        }
        supplierAcc.set(supGroupKey, acc);
      }

      poRows.push({
        id,
        poNumber,
        grnNumber: grnNumber ?? null,
        occurredAt,
        status: statusRaw,
        isCompleted,
        supplierId,
        supplierCode,
        supplierName,
        supplierBankName,
        primarySkuCode,
        primaryProductName,
        primaryVariantLabel,
        primaryImageUrl,
        totalQty,
        receivedQty,
        unitCostVnd,
        totalAmountVnd,
        payableBalanceDueVnd: poPayable?.balanceDueVnd ?? 0,
        payableDueDate: poPayable?.dueDate ?? null,
      });
    }

    const effectiveValRes = valuationsRes.ok
      ? valuationsRes
      : await this.proxy.request({
          method: 'GET',
          url: `${this.config.inventoryServiceUrl}/v1/inventory/valuations`,
          correlationId,
          extraHeaders: headers,
          timeoutMs: 8000,
        });
    const valuationsData = effectiveValRes.ok
      ? asRecord(unwrapPayloadData(effectiveValRes.body))
      : null;
    const valuationsSummary = asRecord(valuationsData?.summary);
    const valuationItems = Array.isArray(valuationsData?.items)
      ? valuationsData.items
      : [];
    let itemsOnHandSum = 0;
    let itemsValuationSum = 0;
    for (const rawItem of valuationItems) {
      const it = asRecord(rawItem);
      if (!it) continue;
      itemsOnHandSum += toNonNegInt(it.endingOnHandQty ?? it.onHandQty);
      itemsValuationSum += toNonNegInt(
        it.endingInventoryValueVnd ?? it.inventoryValueVnd,
      );
    }
    const inventoryValuationVnd =
      toNonNegInt(valuationsSummary?.totalInventoryValueVnd) ||
      itemsValuationSum;
    const inventoryOnHandQty =
      toNonNegInt(valuationsSummary?.totalOnHandQty) ||
      itemsOnHandSum ||
      toNonNegInt(valuationsSummary?.totalAvailableQty);

    const series: InboundTimelineResponseDto['series'] = window.buckets.map(
      (b) => bucketMap.get(b.bucketKey)!,
    );

    const supplierBreakdown: InboundTimelineResponseDto['supplierBreakdown'] =
      Array.from(supplierAcc.values())
        .sort((a, b) => b.totalPoVnd - a.totalPoVnd)
        .map((sup) => ({
          ...sup,
          balanceDueVnd:
            supplierOpenBalance.get(sup.supplierId) ??
            supplierOpenBalance.get(sup.supplierCode) ??
            0,
          sharePct: toPct(sup.totalPoVnd, totalPoVnd),
        }));

    poRows.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));

    return {
      granularity: window.granularity,
      year: window.year,
      days: window.days,
      dateFrom: window.dateFrom,
      dateTo: window.dateTo,
      kpis: {
        completedInboundVnd,
        completedInboundQty,
        completedGrnCount,
        pendingPoVnd,
        pendingPoQty,
        pendingPoCount,
        totalPoVnd,
        totalPoCount,
        payableBalanceDueVnd,
        payablePaidVnd,
        payableOpenCount,
        inventoryValuationVnd,
        inventoryOnHandQty,
      },
      series,
      supplierBreakdown,
      purchaseOrders: poRows,
    };
  }

  private async fetchManualVouchers(
    window: ResolvedTimelineWindow,
    user: JwtAccessPayload,
    correlationId: string,
  ): Promise<Array<Record<string, unknown>>> {
    const res = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/payments/cashflow-vouchers?dateFrom=${encodeURIComponent(window.dateFrom)}&dateTo=${encodeURIComponent(window.dateTo)}&limit=500`,
      correlationId,
      extraHeaders: this.buildInternalHeaders(user),
      timeoutMs: 6000,
    });
    if (!res.ok) return [];
    return extractArrayItems(res.body);
  }

  async getCashflowLedger(
    rawQuery: Record<string, unknown>,
    user: JwtAccessPayload,
    correlationId: string,
    now: Date = new Date(),
  ): Promise<CashflowLedgerResponseDto> {
    const window = resolveTimelineWindow(rawQuery, now);
    const costRedacted = !this.canCallerReadCosts(user);
    const canMutateVouchers =
      user.roles.includes(Role.SUPER_ADMIN) ||
      (Array.isArray(user.permissions) &&
        user.permissions.includes(Permission.ORDER_REFUND_APPROVE));

    const [txsRaw, receiptsRaw, vouchersRaw, payablesRaw] = await Promise.all([
      this.fetchPaginatedCollection(
        this.config.paymentPromoServiceUrl,
        '/v1/payments/transactions',
        user,
        correlationId,
      ),
      this.fetchPaginatedCollection(
        this.config.paymentPromoServiceUrl,
        '/v1/receipts',
        user,
        correlationId,
      ),
      this.fetchManualVouchers(window, user, correlationId),
      costRedacted
        ? Promise.resolve([] as Array<Record<string, unknown>>)
        : this.fetchPaginatedCollection(
            this.config.inventoryServiceUrl,
            '/v1/procurement/payables',
            user,
            correlationId,
          ),
    ]);

    const receiptByTxId = new Map<string, string>();
    const receiptByOrderCode = new Map<string, string>();
    for (const r of receiptsRaw) {
      const rType = String(r.receiptType ?? 'PAYMENT').toUpperCase();
      const rNo = firstNonEmpty(r.receiptNumber);
      if (!rNo) continue;
      if (rType === 'PAYMENT') {
        const txId = firstNonEmpty(r.paymentTxId);
        const ordCode = firstNonEmpty(r.orderCode);
        if (txId) receiptByTxId.set(txId, rNo);
        if (ordCode && !receiptByOrderCode.has(ordCode)) {
          receiptByOrderCode.set(ordCode, rNo);
        }
      }
    }

    const bucketMap = new Map<
      string,
      {
        bucketKey: string;
        label: string;
        cashInVnd: number;
        cashOutVnd: number;
      }
    >();
    for (const b of window.buckets) {
      bucketMap.set(b.bucketKey, {
        bucketKey: b.bucketKey,
        label: b.label,
        cashInVnd: 0,
        cashOutVnd: 0,
      });
    }

    const entries: CashflowLedgerEntryDto[] = [];
    const seenRefundIds = new Set<string>();

    let totalCashInVnd = 0;
    let cashInCount = 0;
    let totalCashOutVnd = 0;
    let cashOutCount = 0;
    let upcomingPayableVnd = 0;
    let upcomingPayableCount = 0;
    let nextDueDate: string | null = null;
    let manualVoucherCount = 0;

    for (const tx of txsRaw) {
      const txId = firstNonEmpty(tx.id) ?? '';
      const status = String(tx.status ?? '').toUpperCase();
      const txType = String(tx.txType ?? 'CHARGE').toUpperCase();
      const orderCode = firstNonEmpty(tx.orderCode);
      const methodLabel = translatePaymentMethod(tx.method ?? tx.provider);

      if (status === 'SUCCEEDED' && txType === 'CHARGE') {
        const occurredAt = firstNonEmpty(tx.paidAt, tx.createdAt) ?? '';
        const bucketKey = matchBucketKey(toVnYmd(occurredAt), window);
        const amountVnd = toNonNegInt(tx.amountVnd);
        if (bucketKey && amountVnd > 0) {
          const bucket = bucketMap.get(bucketKey)!;
          bucket.cashInVnd += amountVnd;
          totalCashInVnd += amountVnd;
          cashInCount += 1;
          const code =
            (txId ? receiptByTxId.get(txId) : undefined) ??
            (orderCode ? receiptByOrderCode.get(orderCode) : undefined) ??
            firstNonEmpty(tx.providerTxId, orderCode, txId.slice(0, 12)) ??
            'PT-DON';
          entries.push({
            id: txId || code,
            code,
            occurredAt,
            kind: 'IN',
            source: 'ORDER_PAYMENT',
            category: 'Thu tiền bán hàng',
            title: orderCode
              ? `Thu thanh toán đơn hàng ${orderCode}`
              : 'Thu thanh toán đơn hàng khách lẻ',
            paymentMethod: methodLabel,
            referenceCode: orderCode ?? firstNonEmpty(tx.providerTxId),
            amountVnd,
            statusLabel: 'Đã thực thu vào quỹ',
            dueDate: null,
            canDelete: false,
          });
        }
      } else if (status === 'SUCCEEDED' && txType === 'REFUND') {
        const occurredAt = firstNonEmpty(tx.paidAt, tx.createdAt) ?? '';
        const bucketKey = matchBucketKey(toVnYmd(occurredAt), window);
        const amountVnd = toNonNegInt(tx.amountVnd);
        if (bucketKey && amountVnd > 0 && txId && !seenRefundIds.has(txId)) {
          seenRefundIds.add(txId);
          const bucket = bucketMap.get(bucketKey)!;
          bucket.cashOutVnd += amountVnd;
          totalCashOutVnd += amountVnd;
          cashOutCount += 1;
          entries.push({
            id: `refund-${txId}`,
            code: firstNonEmpty(tx.providerTxId, orderCode, txId.slice(0, 12)) ?? 'PC-HOAN',
            occurredAt,
            kind: 'OUT',
            source: 'ORDER_REFUND',
            category: 'Hoàn tiền đổi trả khách hàng',
            title: orderCode
              ? `Hoàn tiền đơn hàng ${orderCode}`
              : 'Hoàn tiền đổi trả khách hàng',
            paymentMethod: methodLabel,
            referenceCode: orderCode,
            amountVnd,
            statusLabel: 'Đã hoàn tiền khách',
            dueDate: null,
            canDelete: false,
          });
        }
      }

      const nestedRefunds = Array.isArray(tx.refunds) ? tx.refunds : [];
      for (const rawRefund of nestedRefunds) {
        const ref = asRecord(rawRefund);
        if (!ref) continue;
        const refId = firstNonEmpty(ref.id) ?? `${txId}-ref`;
        const refStatus = String(ref.status ?? 'SUCCEEDED').toUpperCase();
        if (
          !['SUCCEEDED', 'COMPLETED', 'PROCESSED'].includes(refStatus) ||
          seenRefundIds.has(refId)
        ) {
          continue;
        }
        const occurredAt =
          firstNonEmpty(ref.refundedAt, ref.createdAt, tx.paidAt) ?? '';
        const bucketKey = matchBucketKey(toVnYmd(occurredAt), window);
        const amountVnd = toNonNegInt(ref.amountVnd ?? ref.refundAmountVnd);
        if (!bucketKey || amountVnd <= 0) continue;
        seenRefundIds.add(refId);
        const bucket = bucketMap.get(bucketKey)!;
        bucket.cashOutVnd += amountVnd;
        totalCashOutVnd += amountVnd;
        cashOutCount += 1;
        entries.push({
          id: `refund-${refId}`,
          code: firstNonEmpty(ref.providerRefundId, orderCode, refId.slice(0, 12)) ?? 'PC-HOAN',
          occurredAt,
          kind: 'OUT',
          source: 'ORDER_REFUND',
          category: 'Hoàn tiền đổi trả khách hàng',
          title: orderCode
            ? `Hoàn tiền đổi trả đơn ${orderCode}`
            : 'Hoàn tiền đổi trả khách hàng',
          paymentMethod: methodLabel,
          referenceCode: orderCode,
          amountVnd,
          statusLabel: 'Đã hoàn tiền khách',
          dueDate: null,
          canDelete: false,
        });
      }
    }

    for (const v of vouchersRaw) {
      const id = firstNonEmpty(v.id) ?? '';
      const occurredAt = firstNonEmpty(v.occurredAt, v.createdAt) ?? '';
      const bucketKey = matchBucketKey(toVnYmd(occurredAt), window);
      const amountVnd = toNonNegInt(v.amountVnd);
      if (!id || !bucketKey || amountVnd <= 0) continue;

      const direction =
        String(v.direction ?? 'OUT').toUpperCase() === 'IN' ? 'IN' : 'OUT';
      const bucket = bucketMap.get(bucketKey)!;
      manualVoucherCount += 1;

      if (direction === 'IN') {
        bucket.cashInVnd += amountVnd;
        totalCashInVnd += amountVnd;
        cashInCount += 1;
      } else {
        bucket.cashOutVnd += amountVnd;
        totalCashOutVnd += amountVnd;
        cashOutCount += 1;
      }

      entries.push({
        id,
        code: firstNonEmpty(v.voucherCode, id.slice(0, 12)) ?? id,
        occurredAt,
        kind: direction,
        source: 'MANUAL_VOUCHER',
        category:
          firstNonEmpty(v.category) ??
          (direction === 'IN'
            ? 'Khoản thu vận hành khác'
            : 'Chi phí vận hành cửa hàng'),
        title: firstNonEmpty(v.title) ?? 'Phiếu thu chi nội bộ',
        paymentMethod: translatePaymentMethod(v.paymentMethod),
        referenceCode: firstNonEmpty(v.referenceCode),
        amountVnd,
        statusLabel:
          direction === 'IN' ? 'Phiếu thu đã ghi sổ' : 'Phiếu chi đã tất toán',
        dueDate: null,
        canDelete: canMutateVouchers,
      });
    }

    if (!costRedacted) {
      for (const pay of payablesRaw) {
        const payId = firstNonEmpty(pay.id) ?? '';
        const poNumber = firstNonEmpty(pay.poNumber);
        const grnNumber = firstNonEmpty(pay.grnNumber);
        const refLabel = firstNonEmpty(grnNumber, poNumber) ?? '';
        const supplierClean = sanitizeSupplierText(pay.supplierName);
        const dueDate = firstNonEmpty(pay.dueDate);

        const paidVnd = toNonNegInt(pay.paidAmountVnd);
        if (paidVnd > 0) {
          const paidAt =
            firstNonEmpty(pay.paidAt, pay.updatedAt, pay.createdAt) ?? '';
          const paidBucketKey = matchBucketKey(toVnYmd(paidAt), window);
          if (paidBucketKey) {
            const bucket = bucketMap.get(paidBucketKey)!;
            bucket.cashOutVnd += paidVnd;
            totalCashOutVnd += paidVnd;
            cashOutCount += 1;
            entries.push({
              id: `payable-paid-${payId}`,
              code:
                firstNonEmpty(
                  pay.paymentReference,
                  pay.bankReference,
                  grnNumber,
                  poNumber,
                  payId.slice(0, 12),
                ) ?? 'PC-NCC',
              occurredAt: paidAt,
              kind: 'OUT',
              source: 'SUPPLIER_PAID',
              category: 'Thanh toán công nợ xưởng may',
              title: `Tất toán lô nhập ${refLabel} · ${supplierClean}`.trim(),
              paymentMethod: 'Chuyển khoản VietQR',
              referenceCode: firstNonEmpty(poNumber, grnNumber),
              amountVnd: paidVnd,
              statusLabel: 'Đã tất toán công nợ',
              dueDate,
              canDelete: false,
            });
          }
        }

        const dueVnd = toNonNegInt(pay.balanceDueVnd);
        const createdAt = firstNonEmpty(pay.createdAt) ?? '';
        const createdYmd = toVnYmd(createdAt);
        if (dueVnd > 0 && (!createdYmd || createdYmd <= window.dateTo)) {
          upcomingPayableVnd += dueVnd;
          upcomingPayableCount += 1;
          if (dueDate && (!nextDueDate || dueDate < nextDueDate)) {
            nextDueDate = dueDate;
          }
          entries.push({
            id: `payable-due-${payId}`,
            code:
              firstNonEmpty(grnNumber, poNumber, payId.slice(0, 12)) ??
              'CN-NCC',
            occurredAt: createdAt,
            kind: 'PAYABLE',
            source: 'SUPPLIER_PAYABLE',
            category: 'Công nợ xưởng chờ tất toán',
            title: `Công nợ phiếu nhập ${refLabel} · ${supplierClean}`.trim(),
            paymentMethod: 'Chờ đối soát VietQR',
            referenceCode: firstNonEmpty(poNumber, grnNumber),
            amountVnd: dueVnd,
            statusLabel: 'Chờ đối soát thanh toán',
            dueDate,
            canDelete: false,
          });
        }
      }
    }

    const netCashflowVnd = totalCashInVnd - totalCashOutVnd;
    const series: CashflowLedgerResponseDto['series'] = window.buckets.map(
      (b) => {
        const acc = bucketMap.get(b.bucketKey)!;
        return {
          bucketKey: b.bucketKey,
          label: b.label,
          cashInVnd: acc.cashInVnd,
          cashOutVnd: acc.cashOutVnd,
          netCashflowVnd: acc.cashInVnd - acc.cashOutVnd,
        };
      },
    );

    const breakdownDenominator =
      totalCashInVnd +
      totalCashOutVnd +
      (costRedacted ? 0 : upcomingPayableVnd);
    const breakdown: CashflowLedgerResponseDto['breakdown'] = [
      {
        id: 'cash-in',
        label: 'Thực thu vào quỹ (+)',
        kind: 'IN',
        amountVnd: totalCashInVnd,
        entryCount: cashInCount,
        sharePct: toPct(totalCashInVnd, breakdownDenominator),
      },
      {
        id: 'cash-out',
        label: 'Thực chi đã tất toán (−)',
        kind: 'OUT',
        amountVnd: totalCashOutVnd,
        entryCount: cashOutCount,
        sharePct: toPct(totalCashOutVnd, breakdownDenominator),
      },
    ];
    if (!costRedacted) {
      breakdown.push({
        id: 'payable-due',
        label: 'Công nợ xưởng chờ chi',
        kind: 'PAYABLE',
        amountVnd: upcomingPayableVnd,
        entryCount: upcomingPayableCount,
        sharePct: toPct(upcomingPayableVnd, breakdownDenominator),
      });
    }

    entries.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));

    return {
      granularity: window.granularity,
      year: window.year,
      days: window.days,
      dateFrom: window.dateFrom,
      dateTo: window.dateTo,
      costRedacted,
      kpis: {
        totalCashInVnd,
        cashInCount,
        totalCashOutVnd,
        cashOutCount,
        netCashflowVnd,
        upcomingPayableVnd: costRedacted ? 0 : upcomingPayableVnd,
        upcomingPayableCount: costRedacted ? 0 : upcomingPayableCount,
        nextDueDate: costRedacted ? null : nextDueDate,
        manualVoucherCount,
      },
      series,
      breakdown,
      entries,
    };
  }

  async createCashflowVoucher(
    rawBody: unknown,
    user: JwtAccessPayload,
    correlationId: string,
    ipAddress?: string,
  ): Promise<Record<string, unknown>> {
    const body = asRecord(rawBody);
    if (!body) {
      throw new BadRequestException('Dữ liệu lập phiếu thu chi không hợp lệ.');
    }

    const direction = String(body.direction ?? '')
      .trim()
      .toUpperCase();
    if (direction !== 'IN' && direction !== 'OUT') {
      throw new BadRequestException(
        'Loại chứng từ (direction) phải là IN hoặc OUT.',
      );
    }

    const amountNum = Number(body.amountVnd);
    if (
      !Number.isInteger(amountNum) ||
      amountNum <= 0 ||
      amountNum > MAX_VOUCHER_AMOUNT_VND
    ) {
      throw new BadRequestException(
        'Số tiền phiếu thu/chi phải là số nguyên dương và không vượt quá 50.000.000.000 VND.',
      );
    }

    const category =
      typeof body.category === 'string' ? body.category.trim() : '';
    if (!category || category.length > 80) {
      throw new BadRequestException(
        'Nhóm hạng mục thu/chi không được để trống (tối đa 80 ký tự).',
      );
    }

    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (!title || title.length > 280) {
      throw new BadRequestException(
        'Nội dung diễn giải không được để trống (tối đa 280 ký tự).',
      );
    }

    const paymentMethod =
      typeof body.paymentMethod === 'string' && body.paymentMethod.trim()
        ? body.paymentMethod.trim().slice(0, 48)
        : 'VIETQR';
    const note =
      typeof body.note === 'string' && body.note.trim()
        ? body.note.trim().slice(0, 1000)
        : null;
    const referenceCode =
      typeof body.referenceCode === 'string' && body.referenceCode.trim()
        ? body.referenceCode.trim().slice(0, 80)
        : null;

    let occurredAt: string | undefined;
    if (typeof body.occurredAt === 'string' && body.occurredAt.trim()) {
      const rawOcc = body.occurredAt.trim();
      if (YMD_RE.test(rawOcc)) {
        if (parseYmdUtcMs(rawOcc) === null) {
          throw new BadRequestException('Ngày hạch toán không hợp lệ.');
        }
        occurredAt = `${rawOcc}T12:00:00+07:00`;
      } else {
        const parsed = Date.parse(rawOcc);
        if (!Number.isFinite(parsed)) {
          throw new BadRequestException('Ngày hạch toán không hợp lệ.');
        }
        occurredAt = new Date(parsed).toISOString();
      }
    }

    const payload = {
      direction,
      category,
      amountVnd: amountNum,
      paymentMethod,
      title,
      note,
      referenceCode,
      ...(occurredAt ? { occurredAt } : {}),
      createdBy: user.email || user.sub,
    };

    const res = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/v1/payments/cashflow-vouchers`,
      body: payload,
      correlationId,
      extraHeaders: this.buildInternalHeaders(user),
      timeoutMs: 8000,
    });

    if (!res.ok) {
      const upstreamObj = asRecord(res.body);
      const upstreamErr = asRecord(upstreamObj?.error);
      const msg =
        firstNonEmpty(upstreamErr?.message, upstreamObj?.message) ??
        'Không thể lưu phiếu thu/chi tại dịch vụ sổ quỹ.';
      throw new HttpException(
        msg,
        res.status >= 400 && res.status < 600
          ? res.status
          : new BadGatewayException().getStatus(),
      );
    }

    const created: Record<string, unknown> =
      asRecord(unwrapPayloadData(res.body)) ??
      asRecord(res.body) ?? { ...payload };
    const resourceId = firstNonEmpty(created.id);

    await this.auditLogger.record({
      actorId: user.sub,
      actorEmail: user.email,
      action: 'ADMIN_CASHFLOW_VOUCHER_CREATED',
      resourceType: 'CASHFLOW_VOUCHER',
      resourceId,
      afterJsonb: created,
      correlationId,
      ipAddress,
    });

    return created;
  }

  async deleteCashflowVoucher(
    rawId: string,
    user: JwtAccessPayload,
    correlationId: string,
    ipAddress?: string,
  ): Promise<Record<string, unknown>> {
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (!UUID_RE.test(id)) {
      throw new BadRequestException('Mã định danh phiếu thu/chi không hợp lệ.');
    }

    const res = await this.proxy.request({
      method: 'DELETE',
      url: `${this.config.paymentPromoServiceUrl}/v1/payments/cashflow-vouchers/${encodeURIComponent(id)}`,
      correlationId,
      extraHeaders: this.buildInternalHeaders(user),
      timeoutMs: 8000,
    });

    if (!res.ok) {
      const upstreamObj = asRecord(res.body);
      const upstreamErr = asRecord(upstreamObj?.error);
      const msg =
        firstNonEmpty(upstreamErr?.message, upstreamObj?.message) ??
        'Không thể xóa phiếu thu/chi.';
      throw new HttpException(
        msg,
        res.status >= 400 && res.status < 600
          ? res.status
          : new BadGatewayException().getStatus(),
      );
    }

    const deleted =
      asRecord(unwrapPayloadData(res.body)) ?? { deleted: true, id };

    await this.auditLogger.record({
      actorId: user.sub,
      actorEmail: user.email,
      action: 'ADMIN_CASHFLOW_VOUCHER_DELETED',
      resourceType: 'CASHFLOW_VOUCHER',
      resourceId: id,
      beforeJsonb: { id },
      correlationId,
      ipAddress,
    });

    return deleted;
  }
}
