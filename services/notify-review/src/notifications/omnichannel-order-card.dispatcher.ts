import * as crypto from 'node:crypto';
import { BadRequestException, Inject, Injectable, Optional } from '@nestjs/common';
import {
  ErrorCode,
  normalizeO2OInteractionChannel,
  O2OInteractionChannel,
  OrderCardDispatchStatus,
  OrderCardFormatType,
  toIso,
  type OmnichannelOrderCardPayload,
  type OrderCardDispatchResult,
  type OrderCardLineItem,
} from '@atelier/contracts';
import { resolveReachableStorefrontBaseUrl } from '@atelier/db-client';
import { createLogger } from '@atelier/observability';
import {
  NOTIFY_CONFIG_TOKEN,
  SERVICE_NAME,
  type NotifyReviewConfig,
} from '../config/env';
import { NotifyDbService } from '../db/notify-db.service';
import { NotificationService } from './notification.service';
import {
  normalizeVietnamZnsPhone,
  ZaloZnsClient,
  type ZaloZnsSendResult,
} from './zalo-zns.client';

export const ORDER_CARD_PNG_RENDERER_TOKEN = 'ORDER_CARD_PNG_RENDERER_TOKEN';

export type OrderCardDeliveryMode = 'LIVE' | 'LOCAL_SANDBOX_DRYRUN';

export interface OrderCardPngRenderRequest {
  orderCode: string;
  orderType: 'RESERVE_IN_STORE' | 'STANDARD_ORDER';
  customerName: string;
  maskedCustomerPhone: string | null;
  statusLabelVi: string;
  paymentMethodLabelVi: string;
  pickupWarehouseCode: string | null;
  pickupWarehouseName: string | null;
  pickupAddressVi: string | null;
  items: Array<{
    skuCode: string;
    productName: string;
    colorName: string;
    sizeCode: string;
    qty: number;
    unitPriceVnd: number;
  }>;
  grandTotalVnd: number;
  depositRequiredVnd: number;
  reservationExpiresAt: string | null;
  trackingUrl: string;
  receiptNumber: string | null;
  createdAt: string;
}

export interface OrderCardPngRenderResponse {
  pngBase64: string;
  mimeType: 'image/png';
  width: number;
  height: number;
  sizeBytes: number;
  qrVersion: number;
}

export type OrderCardPngRendererFn = (
  input: OrderCardPngRenderRequest,
  context?: { correlationId?: string },
) => Promise<OrderCardPngRenderResponse>;

export interface OmnichannelOrderCardDispatchInput {
  orderId?: string | null;
  orderCode: string;
  orderType?: 'RESERVE_IN_STORE' | 'STANDARD_ORDER' | string | null;
  paymentMethod?: string | null;
  channel?: O2OInteractionChannel | string | null;
  reservationChannel?: O2OInteractionChannel | string | null;
  formatType?: OrderCardFormatType | string | null;
  sessionId?: string | null;
  sourceSessionId?: string | null;
  externalThreadId?: string | null;
  externalRecipientId?: string | null;
  externalSenderId?: string | null;
  externalOrderSn?: string | null;
  customerName?: string | null;
  customerPhone?: string | null;
  maskedCustomerPhone?: string | null;
  zaloZbsPhoneHash?: string | null;
  phoneHash?: string | null;
  zbsFallbackRequested?: boolean;
  statusLabelVi?: string | null;
  paymentMethodLabelVi?: string | null;
  depositRequiredVnd?: number | null;
  totalAmountVnd?: number | null;
  grandTotalVnd?: number | null;
  estimatedTotalVnd?: number | null;
  pickupWarehouseCode?: string | null;
  pickupWarehouseName?: string | null;
  pickupAddressVi?: string | null;
  googleMapsUrl?: string | null;
  reservationExpiresAt?: string | null;
  receiptNumber?: string | null;
  lookupUrl?: string | null;
  trackingUrl?: string | null;
  qrPayload?: string | null;
  cardPngUrl?: string | null;
  cardPngBase64DataUri?: string | null;
  items: Array<{
    skuId?: string | null;
    skuCode?: string | null;
    productName?: string | null;
    colorName?: string | null;
    sizeCode?: string | null;
    qty?: number | null;
    unitPriceVnd?: number | null;
    imageUrl?: string | null;
    tiktokShopProductId?: string | null;
  }>;
  publicCommentReplyText?: string | null;
  channelNativePayload?: Record<string, unknown>;
  isSandboxDryRun?: boolean;
  isSandboxSimulation?: boolean;
  idempotencyKey?: string | null;
  createdAt?: string | null;
}

export interface OmnichannelOrderCardDispatchOptions {
  idempotencyKey?: string | null;
  correlationId?: string;
  isSandboxSimulation?: boolean;
}

export interface OmnichannelOrderCardDispatchResponse extends OrderCardDispatchResult {
  idempotencyKey: string;
  deduplicated: boolean;
  deliveryMode: OrderCardDeliveryMode;
  formattedPayload: Record<string, unknown>;
  pngPreviewBase64: string | null;
  secondaryZbsResult: Record<string, unknown> | null;
}

export interface ListDispatchedOrderCardsQuery {
  page?: number;
  limit?: number;
  channel?: string;
  orderCode?: string;
}

export interface OrderCardDispatchLogItem {
  id: string;
  dispatchId: string;
  idempotencyKey: string;
  orderCode: string;
  channel: O2OInteractionChannel;
  formatType: OrderCardFormatType;
  deliveryMode: OrderCardDeliveryMode;
  status: OrderCardDispatchStatus;
  formattedPayload: Record<string, unknown>;
  pngPreviewBase64: string | null;
  secondaryZbsResult: Record<string, unknown> | null;
  errorMessage: string | null;
  createdAt: string;
}

export interface ListDispatchedOrderCardsResult {
  items: OrderCardDispatchLogItem[];
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalItems: number;
    totalPages: number;
    hasNextPage: boolean;
    hasPrevPage: boolean;
  };
}

interface OrderCardLogDbRow {
  id: string;
  idempotency_key: string;
  order_code: string;
  channel: string;
  format_type: string;
  delivery_mode: string;
  status: string;
  formatted_payload_jsonb: unknown;
  png_preview_base64: string | null;
  secondary_zbs_result_jsonb: unknown;
  error_message: string | null;
  created_at: Date | string;
}

const DEFAULT_MEDIA_PIPELINE_URL = 'http://127.0.0.1:4003';
const DEFAULT_STOREFRONT_URL = 'http://localhost:3000';
const DEFAULT_MEDIA_TIMEOUT_MS = 10_000;

// Comprehensive URL patterns forbidden on TikTok Shop & Shopee marketplaces
const EXTERNAL_URL_PATTERNS: readonly RegExp[] = [
  /https?:\/\/[^\s"'<>)\]]+/gi,
  /\bwww\.[^\s"'<>)\]]+/gi,
  /\b(?:maps\.google\.[a-z.]+|goo\.gl\/maps|maps\.app\.goo\.gl)[^\s"'<>)\]]*/gi,
  /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:vn|com|net|org|io|local|shop|store)(?:\/[^\s"'<>)\]]*)?\b/gi,
  /(?:^|[\s(])\/(?:go|tra-cuu-don-hang|san-pham|bien-lai)(?:\/[^\s"'<>)\]]*|\?[^\s"'<>)\]]*)?/gi,
];

function formatNumberVi(amount: number): string {
  const safe = Math.max(0, Math.round(Number.isFinite(amount) ? amount : 0));
  return safe.toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

function formatDepositLabelVi(depositVnd: number): string {
  return `Số tiền đặt trước: ${formatNumberVi(depositVnd)} VNĐ`;
}

function isSafeHttpUrl(raw: string | null | undefined): raw is string {
  if (!raw || typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function isSafeHttpOrRelativeUrl(raw: string | null | undefined): raw is string {
  if (!raw || typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return false;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return !/[\r\n\0]/.test(trimmed);
  }
  return isSafeHttpUrl(trimmed);
}

function parseJsonRecord(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function parseOptionalJsonRecord(raw: unknown): Record<string, unknown> | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  const rec = parseJsonRecord(raw);
  return Object.keys(rec).length > 0 ? rec : null;
}

const toIsoString = toIso;

function normalizeIdempotencyKey(raw: string): string {
  const cleaned = raw.trim();
  if (cleaned.length <= 128) {
    return cleaned;
  }
  const digest = crypto.createHash('sha256').update(cleaned, 'utf8').digest('hex').slice(0, 32);
  return `${cleaned.slice(0, 92)}:${digest}`;
}

export function containsExternalUrl(raw: string): boolean {
  for (const pattern of EXTERNAL_URL_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(raw)) {
      return true;
    }
  }
  return false;
}

/**
 * Strips all external URLs, shortlinks, Maps links, and naked domains from text.
 * Used strictly on `TIKTOK_SHOP` (and `SHOPEE_SHOP`) cards and Facebook public comments.
 */
export function stripExternalUrlsStrict(raw: string): {
  cleaned: string;
  strippedCount: number;
} {
  let result = raw;
  let strippedCount = 0;
  for (const pattern of EXTERNAL_URL_PATTERNS) {
    pattern.lastIndex = 0;
    result = result.replace(pattern, (match) => {
      strippedCount += 1;
      return match.startsWith(' ') ? ' ' : '';
    });
  }
  const cleaned = result.replace(/\s{2,}/g, ' ').replace(/\s+([,.;:!?])/g, '$1').trim();
  return { cleaned, strippedCount };
}

/**
 * Recursively strips external URLs from every string leaf in an arbitrary JSON object/array.
 */
export function deepStripExternalUrls<T>(value: T): {
  sanitized: T;
  strippedCount: number;
} {
  if (typeof value === 'string') {
    const { cleaned, strippedCount } = stripExternalUrlsStrict(value);
    return { sanitized: cleaned as unknown as T, strippedCount };
  }
  if (Array.isArray(value)) {
    let totalStripped = 0;
    const mapped = value.map((item) => {
      const sub = deepStripExternalUrls(item);
      totalStripped += sub.strippedCount;
      return sub.sanitized;
    });
    return { sanitized: mapped as unknown as T, strippedCount: totalStripped };
  }
  if (value && typeof value === 'object') {
    let totalStripped = 0;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const sub = deepStripExternalUrls(v);
      totalStripped += sub.strippedCount;
      out[k] = sub.sanitized;
    }
    return { sanitized: out as T, strippedCount: totalStripped };
  }
  return { sanitized: value, strippedCount: 0 };
}

/**
 * Maps any O2O interaction channel to its canonical Order Card format type:
 * - `ZALO_OA` -> `ZALO_ZBS_TEMPLATE`
 * - `FACEBOOK_MESSENGER` / `FACEBOOK_COMMENT` -> `META_UTILITY_ORDER_MANAGEMENT`
 * - `TIKTOK_SHOP` -> `TIKTOK_SHOP_ORDER_CARD`
 * - `TIKTOK_BUSINESS_DM` -> `TIKTOK_DM_PNG_PLUS_ZBS`
 * - `WEB_STOREFRONT` (and fallback) -> `WEB_RICH_CARD`
 */
export function resolveOrderCardFormatTypeForChannel(
  channel: O2OInteractionChannel,
): OrderCardFormatType {
  switch (channel) {
    case O2OInteractionChannel.ZALO_OA:
      return OrderCardFormatType.ZALO_ZBS_TEMPLATE;
    case O2OInteractionChannel.FACEBOOK_MESSENGER:
    case O2OInteractionChannel.FACEBOOK_COMMENT:
      return OrderCardFormatType.META_UTILITY_ORDER_MANAGEMENT;
    case O2OInteractionChannel.TIKTOK_SHOP:
      return OrderCardFormatType.TIKTOK_SHOP_ORDER_CARD;
    case O2OInteractionChannel.TIKTOK_BUSINESS_DM:
      return OrderCardFormatType.TIKTOK_DM_PNG_PLUS_ZBS;
    case O2OInteractionChannel.WEB_STOREFRONT:
    case O2OInteractionChannel.SHOPEE_SHOP:
    default:
      return OrderCardFormatType.WEB_RICH_CARD;
  }
}

interface NormalizedDispatchContext {
  orderId: string;
  orderCode: string;
  orderType: 'RESERVE_IN_STORE' | 'STANDARD_ORDER';
  channel: O2OInteractionChannel;
  formatType: OrderCardFormatType;
  sessionId: string | null;
  externalThreadId: string | null;
  externalRecipientId: string | null;
  externalOrderSn: string | null;
  customerName: string;
  customerPhone: string | null;
  maskedCustomerPhone: string | null;
  zaloZbsPhoneHash: string | null;
  zbsFallbackRequested: boolean;
  statusLabelVi: string;
  paymentMethodLabelVi: string;
  depositRequiredVnd: number;
  totalAmountVnd: number;
  pickupWarehouseCode: string | null;
  pickupWarehouseName: string | null;
  pickupAddressVi: string | null;
  googleMapsUrl: string | null;
  reservationExpiresAt: string | null;
  receiptNumber: string | null;
  relativeLookupUrl: string;
  absoluteTrackingUrl: string;
  qrPayload: string;
  cardPngUrl: string | null;
  items: OrderCardLineItem[];
  publicCommentReplyText: string | null;
  forceSandbox: boolean;
  createdAt: string;
}

@Injectable()
export class OmnichannelOrderCardDispatcher {
  private readonly logger = createLogger(`${SERVICE_NAME}:order-card-dispatcher`);
  private readonly renderOrderCardPngFn: OrderCardPngRendererFn;

  constructor(
    @Inject(NOTIFY_CONFIG_TOKEN) private readonly config: NotifyReviewConfig,
    private readonly db: NotifyDbService,
    private readonly zaloZnsClient: ZaloZnsClient,
    @Optional()
    @Inject(ORDER_CARD_PNG_RENDERER_TOKEN)
    customPngRenderer?: OrderCardPngRendererFn,
    @Optional()
    @Inject(NotificationService)
    private readonly notificationService?: NotificationService,
  ) {
    this.renderOrderCardPngFn =
      customPngRenderer ?? ((req, ctx) => this.fetchOrderCardPngFromMediaPipeline(req, ctx));
  }

  private resolveMediaPipelineBaseUrl(): string {
    return (
      this.config.infra.mediaPipelineServiceUrl?.trim() ||
      process.env.MEDIA_PIPELINE_SERVICE_URL?.trim() ||
      process.env.MEDIA_SERVICE_URL?.trim() ||
      DEFAULT_MEDIA_PIPELINE_URL
    ).replace(/\/+$/, '');
  }

  private resolveStorefrontBaseUrl(): string {
    if (this.notificationService) {
      return this.notificationService.resolveStorefrontBaseUrl().replace(/\/+$/, '');
    }
    return resolveReachableStorefrontBaseUrl({
      envStorefrontUrl:
        this.config.infra.storefrontUrl?.trim() ||
        process.env.STOREFRONT_URL?.trim() ||
        DEFAULT_STOREFRONT_URL,
    }).replace(/\/+$/, '');
  }

  private async fetchOrderCardPngFromMediaPipeline(
    input: OrderCardPngRenderRequest,
    context?: { correlationId?: string },
  ): Promise<OrderCardPngRenderResponse> {
    const endpoint = `${this.resolveMediaPipelineBaseUrl()}/internal/media/order-confirmation-card`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DEFAULT_MEDIA_TIMEOUT_MS);
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-service-secret': this.config.internalServiceSecret,
          'x-internal-secret': this.config.internalServiceSecret,
          ...(context?.correlationId ? { 'x-correlation-id': context.correlationId } : {}),
        },
        body: JSON.stringify(input),
        signal: controller.signal,
      });

      const rawText = await response.text();
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(rawText) as Record<string, unknown>;
      } catch {
        parsed = {};
      }

      if (!response.ok) {
        const errMsg =
          typeof parsed.message === 'string'
            ? parsed.message
            : rawText.slice(0, 240) || `HTTP ${response.status}`;
        throw new Error(`media-pipeline order-confirmation-card failed (${response.status}): ${errMsg}`);
      }

      const data =
        parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data)
          ? (parsed.data as Record<string, unknown>)
          : parsed;

      const pngBase64 = typeof data.pngBase64 === 'string' ? data.pngBase64.trim() : '';
      if (!pngBase64) {
        throw new Error('media-pipeline returned empty pngBase64 payload');
      }

      return {
        pngBase64,
        mimeType: 'image/png',
        width: Number(data.width ?? 960),
        height: Number(data.height ?? 1280),
        sizeBytes: Number(data.sizeBytes ?? Buffer.from(pngBase64, 'base64').length),
        qrVersion: Number(data.qrVersion ?? 1),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private isLiveConfiguredForChannel(channel: O2OInteractionChannel): boolean {
    switch (channel) {
      case O2OInteractionChannel.ZALO_OA:
        return Boolean(this.zaloZnsClient.isLiveConfigured?.());
      case O2OInteractionChannel.FACEBOOK_MESSENGER:
      case O2OInteractionChannel.FACEBOOK_COMMENT:
        return Boolean(process.env.META_PAGE_ACCESS_TOKEN?.trim());
      case O2OInteractionChannel.TIKTOK_SHOP:
        return Boolean(process.env.TIKTOK_SHOP_ACCESS_TOKEN?.trim());
      case O2OInteractionChannel.TIKTOK_BUSINESS_DM:
        return Boolean(process.env.TIKTOK_BUSINESS_DM_ACCESS_TOKEN?.trim());
      case O2OInteractionChannel.WEB_STOREFRONT:
      case O2OInteractionChannel.SHOPEE_SHOP:
      default:
        return false;
    }
  }

  private normalizeDispatchContext(
    raw: OmnichannelOrderCardDispatchInput,
    options?: OmnichannelOrderCardDispatchOptions,
  ): NormalizedDispatchContext {
    const orderCode = typeof raw.orderCode === 'string' ? raw.orderCode.trim() : '';
    if (orderCode.length < 3 || orderCode.length > 64) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'orderCode must be between 3 and 64 characters.',
      });
    }

    if (!Array.isArray(raw.items) || raw.items.length === 0) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Order card payload must include at least 1 line item.',
      });
    }

    const channel = normalizeO2OInteractionChannel(
      raw.channel ?? raw.reservationChannel ?? O2OInteractionChannel.WEB_STOREFRONT,
      O2OInteractionChannel.WEB_STOREFRONT,
    );
    const formatType = resolveOrderCardFormatTypeForChannel(channel);

    const rawOrderType = (raw.orderType ?? raw.paymentMethod ?? '').toString().trim().toUpperCase();
    const orderType: 'RESERVE_IN_STORE' | 'STANDARD_ORDER' =
      rawOrderType === 'RESERVE_IN_STORE' ||
      Boolean(raw.pickupWarehouseName?.trim()) ||
      orderCode.toUpperCase().startsWith('ORD-RSV')
        ? 'RESERVE_IN_STORE'
        : 'STANDARD_ORDER';

    const items: OrderCardLineItem[] = raw.items.slice(0, 50).map((it, idx) => ({
      ...(it.skuId?.trim() ? { skuId: it.skuId.trim() } : {}),
      skuCode: it.skuCode?.trim() || `SKU-${idx + 1}`,
      productName: it.productName?.trim() || `Sản phẩm TryVibe #${idx + 1}`,
      colorName: it.colorName?.trim() || 'Tiêu chuẩn',
      sizeCode: it.sizeCode?.trim() || 'FREE',
      qty: Math.max(1, Math.round(Number.isFinite(Number(it.qty)) ? Number(it.qty) : 1)),
      unitPriceVnd: Math.max(
        0,
        Math.round(Number.isFinite(Number(it.unitPriceVnd)) ? Number(it.unitPriceVnd) : 0),
      ),
      imageUrl: it.imageUrl?.trim() || null,
      tiktokShopProductId: it.tiktokShopProductId?.trim() || null,
    }));

    const computedItemsTotal = items.reduce((acc, it) => acc + it.unitPriceVnd * it.qty, 0);
    const rawTotal = raw.totalAmountVnd ?? raw.grandTotalVnd ?? raw.estimatedTotalVnd;
    const totalAmountVnd =
      rawTotal !== undefined && rawTotal !== null && Number.isFinite(Number(rawTotal))
        ? Math.max(0, Math.round(Number(rawTotal)))
        : computedItemsTotal;

    const depositRequiredVnd =
      raw.depositRequiredVnd !== undefined &&
      raw.depositRequiredVnd !== null &&
      Number.isFinite(Number(raw.depositRequiredVnd))
        ? Math.max(0, Math.round(Number(raw.depositRequiredVnd)))
        : 0;

    const storefrontBase = this.resolveStorefrontBaseUrl();
    const defaultRelativeLookup = `/tra-cuu-don-hang?code=${encodeURIComponent(orderCode)}`;
    const suppliedUrl = raw.trackingUrl?.trim() || raw.lookupUrl?.trim() || null;

    let relativeLookupUrl = defaultRelativeLookup;
    let absoluteTrackingUrl = `${storefrontBase}${defaultRelativeLookup}`;
    if (suppliedUrl && isSafeHttpOrRelativeUrl(suppliedUrl)) {
      if (suppliedUrl.startsWith('/')) {
        relativeLookupUrl = suppliedUrl;
        absoluteTrackingUrl = `${storefrontBase}${suppliedUrl}`;
      } else {
        absoluteTrackingUrl = suppliedUrl;
        relativeLookupUrl = suppliedUrl;
      }
    }

    const rawPhoneHash = raw.zaloZbsPhoneHash?.trim() || raw.phoneHash?.trim() || null;
    const validPhoneHash =
      rawPhoneHash && rawPhoneHash.length >= 16 && rawPhoneHash.length <= 128 ? rawPhoneHash : null;

    const customerPhone = raw.customerPhone?.trim() || null;
    const maskedCustomerPhone =
      raw.maskedCustomerPhone?.trim() ||
      (customerPhone ? this.maskPhoneForDisplay(customerPhone) : null);

    const statusLabelVi =
      raw.statusLabelVi?.trim() ||
      (orderType === 'RESERVE_IN_STORE'
        ? 'Đang giữ hàng tại Showroom'
        : 'Đặt hàng thành công');

    const paymentMethodLabelVi =
      raw.paymentMethodLabelVi?.trim() ||
      (orderType === 'RESERVE_IN_STORE'
        ? 'Giữ hàng tại Showroom · Đặt trước 0 VNĐ'
        : 'Thanh toán đơn hàng TryVibe');

    const createdAt = raw.createdAt?.trim() || new Date().toISOString();
    const forceSandbox = Boolean(
      options?.isSandboxSimulation || raw.isSandboxSimulation || raw.isSandboxDryRun,
    );

    return {
      orderId: raw.orderId?.trim() || orderCode,
      orderCode,
      orderType,
      channel,
      formatType,
      sessionId: raw.sessionId?.trim() || raw.sourceSessionId?.trim() || null,
      externalThreadId: raw.externalThreadId?.trim() || null,
      externalRecipientId: raw.externalRecipientId?.trim() || raw.externalSenderId?.trim() || null,
      externalOrderSn: raw.externalOrderSn?.trim() || null,
      customerName: raw.customerName?.trim() || 'Quý khách TryVibe',
      customerPhone,
      maskedCustomerPhone,
      zaloZbsPhoneHash: validPhoneHash,
      zbsFallbackRequested: Boolean(raw.zbsFallbackRequested),
      statusLabelVi,
      paymentMethodLabelVi,
      depositRequiredVnd,
      totalAmountVnd,
      pickupWarehouseCode: raw.pickupWarehouseCode?.trim() || null,
      pickupWarehouseName: raw.pickupWarehouseName?.trim() || null,
      pickupAddressVi: raw.pickupAddressVi?.trim() || null,
      googleMapsUrl: isSafeHttpUrl(raw.googleMapsUrl) ? raw.googleMapsUrl.trim() : null,
      reservationExpiresAt: raw.reservationExpiresAt?.trim() || null,
      receiptNumber: raw.receiptNumber?.trim() || null,
      relativeLookupUrl,
      absoluteTrackingUrl,
      qrPayload: raw.qrPayload?.trim() || absoluteTrackingUrl,
      cardPngUrl: isSafeHttpOrRelativeUrl(raw.cardPngUrl) ? raw.cardPngUrl.trim() : null,
      items,
      publicCommentReplyText: raw.publicCommentReplyText?.trim() || null,
      forceSandbox,
      createdAt,
    };
  }

  private maskPhoneForDisplay(phone: string): string {
    const digits = phone.replace(/[^\d]/g, '');
    if (digits.length < 6) {
      return '***';
    }
    return `${digits.slice(0, 3)}***${digits.slice(-4)}`;
  }

  private buildZbsTemplateData(ctx: NormalizedDispatchContext): Record<string, string | number> {
    const itemSummary = ctx.items
      .slice(0, 3)
      .map((it) => `${it.productName} (${it.sizeCode}) x${it.qty}`)
      .join(', ');
    const overflow = ctx.items.length > 3 ? ` +${ctx.items.length - 3} SP` : '';
    return {
      order_code: ctx.orderCode,
      customer_name: ctx.customerName,
      status_label: ctx.statusLabelVi,
      grand_total_vnd: ctx.totalAmountVnd,
      deposit_required_vnd: ctx.depositRequiredVnd,
      deposit_label: formatDepositLabelVi(ctx.depositRequiredVnd),
      pickup_branch: ctx.pickupWarehouseName ?? 'TryVibe Fashion Store',
      pickup_address: ctx.pickupAddressVi ?? '',
      reservation_expires_at: ctx.reservationExpiresAt ?? '',
      items_summary: `${itemSummary}${overflow}`.slice(0, 195),
      tracking_url: ctx.absoluteTrackingUrl,
      cta_button_label: 'TRA CỨU ĐƠN HÀNG',
    };
  }

  private async executeZbsCall(
    phone: string,
    templateData: Record<string, string | number>,
    trackingId: string,
    forceSandbox: boolean,
  ): Promise<ZaloZnsSendResult> {
    const isLive = Boolean(this.zaloZnsClient.isLiveConfigured?.());
    // When explicit sandbox preview is requested while live Zalo credentials exist,
    // never fire a live outbound ZNS API call.
    if (forceSandbox && isLive) {
      const normalizedPhone = normalizeVietnamZnsPhone(phone);
      const templateId = this.zaloZnsClient.resolveTemplateId?.('ORDER_CONFIRMED_VI') ?? 'tmpl_order_confirmed_vi';
      return {
        ok: true,
        status: 'LOCAL_SANDBOX',
        deliveryMode: 'LOCAL_SANDBOX_DRYRUN',
        normalizedPhone,
        templateId,
        providerMessageId: null,
        errorCode: null,
        errorMessage: 'Sandbox preview mode forced — live Zalo ZNS API call suppressed.',
        retryCount: 0,
        shouldDeadLetter: false,
        formattedPayload: {
          phone: normalizedPhone ?? phone,
          template_id: templateId,
          template_data: templateData,
          tracking_id: trackingId,
        },
      };
    }

    return this.zaloZnsClient.sendTemplateMessage({
      phone,
      templateCode: 'ORDER_CONFIRMED_VI',
      templateData,
      trackingId,
    });
  }

  private buildPayloadPreview(
    ctx: NormalizedDispatchContext,
    formattedPayload: Record<string, unknown>,
    pngPreviewBase64: string | null,
    isSandboxDryRun: boolean,
    strictZeroExternalUrls: boolean,
  ): OmnichannelOrderCardPayload {
    const baseItems: OrderCardLineItem[] = strictZeroExternalUrls
      ? ctx.items.map((it) => ({
          ...it,
          productName: stripExternalUrlsStrict(it.productName).cleaned || 'Sản phẩm TryVibe',
          colorName: stripExternalUrlsStrict(it.colorName).cleaned || 'Tiêu chuẩn',
          imageUrl: null,
        }))
      : ctx.items;

    const preview: OmnichannelOrderCardPayload = {
      orderId: ctx.orderId,
      orderCode: ctx.orderCode,
      orderType: ctx.orderType,
      channel: ctx.channel,
      formatType: ctx.formatType,
      sessionId: ctx.sessionId,
      externalThreadId: ctx.externalThreadId,
      externalRecipientId: ctx.externalRecipientId,
      externalOrderSn: ctx.externalOrderSn,
      customerName: strictZeroExternalUrls
        ? stripExternalUrlsStrict(ctx.customerName).cleaned || 'Quý khách TryVibe'
        : ctx.customerName,
      maskedCustomerPhone: ctx.maskedCustomerPhone,
      zaloZbsPhoneHash: ctx.zaloZbsPhoneHash,
      zbsFallbackRequested: ctx.zbsFallbackRequested,
      statusLabelVi: strictZeroExternalUrls
        ? stripExternalUrlsStrict(ctx.statusLabelVi).cleaned || 'Đặt hàng thành công'
        : ctx.statusLabelVi,
      paymentMethodLabelVi: strictZeroExternalUrls
        ? stripExternalUrlsStrict(ctx.paymentMethodLabelVi).cleaned || 'Thanh toán đơn hàng'
        : ctx.paymentMethodLabelVi,
      depositRequiredVnd: ctx.depositRequiredVnd,
      totalAmountVnd: ctx.totalAmountVnd,
      pickupWarehouseCode: ctx.pickupWarehouseCode,
      pickupWarehouseName:
        strictZeroExternalUrls && ctx.pickupWarehouseName
          ? stripExternalUrlsStrict(ctx.pickupWarehouseName).cleaned
          : ctx.pickupWarehouseName,
      pickupAddressVi:
        strictZeroExternalUrls && ctx.pickupAddressVi
          ? stripExternalUrlsStrict(ctx.pickupAddressVi).cleaned
          : ctx.pickupAddressVi,
      googleMapsUrl: strictZeroExternalUrls ? null : ctx.googleMapsUrl,
      reservationExpiresAt: ctx.reservationExpiresAt,
      receiptNumber: ctx.receiptNumber,
      lookupUrl: strictZeroExternalUrls ? null : ctx.relativeLookupUrl,
      qrPayload: strictZeroExternalUrls ? null : ctx.qrPayload,
      cardPngUrl: strictZeroExternalUrls ? null : ctx.cardPngUrl,
      cardPngBase64DataUri:
        !strictZeroExternalUrls && pngPreviewBase64
          ? `data:image/png;base64,${pngPreviewBase64}`
          : null,
      items: baseItems,
      publicCommentReplyText:
        ctx.publicCommentReplyText && (strictZeroExternalUrls || ctx.channel === O2OInteractionChannel.FACEBOOK_COMMENT)
          ? stripExternalUrlsStrict(ctx.publicCommentReplyText).cleaned
          : ctx.publicCommentReplyText,
      channelNativePayload: formattedPayload,
      isSandboxDryRun,
      createdAt: ctx.createdAt,
    };

    return preview;
  }

  private mapDbRowToLogItem(row: OrderCardLogDbRow): OrderCardDispatchLogItem {
    const channel = normalizeO2OInteractionChannel(row.channel, O2OInteractionChannel.WEB_STOREFRONT);
    const formatType =
      (Object.values(OrderCardFormatType) as string[]).includes(row.format_type)
        ? (row.format_type as OrderCardFormatType)
        : resolveOrderCardFormatTypeForChannel(channel);
    const status =
      (Object.values(OrderCardDispatchStatus) as string[]).includes(row.status)
        ? (row.status as OrderCardDispatchStatus)
        : OrderCardDispatchStatus.SANDBOX_DRYRUN;
    const deliveryMode: OrderCardDeliveryMode =
      row.delivery_mode === 'LIVE' ? 'LIVE' : 'LOCAL_SANDBOX_DRYRUN';

    return {
      id: row.id,
      dispatchId: row.id,
      idempotencyKey: row.idempotency_key,
      orderCode: row.order_code,
      channel,
      formatType,
      deliveryMode,
      status,
      formattedPayload: parseJsonRecord(row.formatted_payload_jsonb),
      pngPreviewBase64: row.png_preview_base64 ?? null,
      secondaryZbsResult: parseOptionalJsonRecord(row.secondary_zbs_result_jsonb),
      errorMessage: row.error_message ?? null,
      createdAt: toIsoString(row.created_at),
    };
  }

  private mapExistingRowToDispatchResponse(
    row: OrderCardLogDbRow,
    ctx: NormalizedDispatchContext,
  ): OmnichannelOrderCardDispatchResponse {
    const item = this.mapDbRowToLogItem(row);
    const strictZeroExternalUrls =
      item.channel === O2OInteractionChannel.TIKTOK_SHOP ||
      item.channel === O2OInteractionChannel.SHOPEE_SHOP;
    const isSandboxDryRun = item.deliveryMode !== 'LIVE';
    const secondaryZbs = item.secondaryZbsResult;
    const secondaryZbsDispatched = Boolean(secondaryZbs?.dispatched || secondaryZbs?.ok);
    const secondaryZbsMessageId =
      typeof secondaryZbs?.providerMessageId === 'string'
        ? secondaryZbs.providerMessageId
        : null;
    const providerMessageId =
      typeof item.formattedPayload.providerMessageId === 'string'
        ? item.formattedPayload.providerMessageId
        : null;

    return {
      dispatchId: item.id,
      orderId: ctx.orderId,
      orderCode: item.orderCode,
      channel: item.channel,
      formatType: item.formatType,
      status: item.status,
      isSandboxDryRun,
      providerMessageId,
      secondaryZbsDispatched,
      secondaryZbsMessageId,
      cardPngUrl: strictZeroExternalUrls ? null : ctx.cardPngUrl,
      externalUrlsStripped: strictZeroExternalUrls,
      payloadPreview: this.buildPayloadPreview(
        ctx,
        item.formattedPayload,
        item.pngPreviewBase64,
        isSandboxDryRun,
        strictZeroExternalUrls,
      ),
      errorMessage: item.errorMessage,
      dispatchedAt: item.createdAt,
      idempotencyKey: item.idempotencyKey,
      deduplicated: true,
      deliveryMode: item.deliveryMode,
      formattedPayload: item.formattedPayload,
      pngPreviewBase64: item.pngPreviewBase64,
      secondaryZbsResult: item.secondaryZbsResult,
    };
  }

  /**
   * Dispatches a structured Order Confirmation Card across all 6 O2O interaction fronts
   * (plus Shopee marketplace safety) with strict idempotency via `omnichannel_order_card_logs`.
   */
  public async dispatchOrderCard(
    rawPayload: OmnichannelOrderCardDispatchInput,
    options?: OmnichannelOrderCardDispatchOptions,
  ): Promise<OmnichannelOrderCardDispatchResponse> {
    const ctx = this.normalizeDispatchContext(rawPayload, options);
    const rawIdempotencyKey =
      options?.idempotencyKey?.trim() ||
      rawPayload.idempotencyKey?.trim() ||
      `${ctx.orderCode}:${ctx.channel}`;
    const idempotencyKey = normalizeIdempotencyKey(rawIdempotencyKey);

    // 1. Idempotency fast-path: return persisted dispatch without re-running PNG render or ZNS
    const existingRes = await this.db.query<OrderCardLogDbRow>(
      `SELECT id, idempotency_key, order_code, channel, format_type, delivery_mode,
              status, formatted_payload_jsonb, png_preview_base64,
              secondary_zbs_result_jsonb, error_message, created_at
       FROM omnichannel_order_card_logs
       WHERE idempotency_key = $1
       LIMIT 1`,
      [idempotencyKey],
    );
    if (existingRes.rows.length > 0) {
      return this.mapExistingRowToDispatchResponse(existingRes.rows[0], ctx);
    }

    const liveChannelReady = !ctx.forceSandbox && this.isLiveConfiguredForChannel(ctx.channel);
    let deliveryMode: OrderCardDeliveryMode = liveChannelReady ? 'LIVE' : 'LOCAL_SANDBOX_DRYRUN';
    let status: OrderCardDispatchStatus =
      deliveryMode === 'LIVE'
        ? OrderCardDispatchStatus.DISPATCHED
        : OrderCardDispatchStatus.SANDBOX_DRYRUN;
    let providerMessageId: string | null = null;
    let pngPreviewBase64: string | null = null;
    let secondaryZbsDispatched = false;
    let secondaryZbsMessageId: string | null = null;
    let secondaryZbsResult: Record<string, unknown> | null = null;
    let externalUrlsStripped = false;
    let errorMessage: string | null = null;
    let formattedPayload: Record<string, unknown> = {};

    const depositLabelVi = formatDepositLabelVi(ctx.depositRequiredVnd);

    // 2. Front-specific formatting & dispatch
    switch (ctx.channel) {
      case O2OInteractionChannel.ZALO_OA: {
        const zbsTemplateData = this.buildZbsTemplateData(ctx);
        const targetPhone = ctx.customerPhone ?? ctx.maskedCustomerPhone ?? '0900000000';
        const znsRes = await this.executeZbsCall(
          targetPhone,
          zbsTemplateData,
          idempotencyKey,
          ctx.forceSandbox,
        );
        deliveryMode = znsRes.deliveryMode;
        providerMessageId = znsRes.providerMessageId;
        if (!znsRes.ok) {
          status = OrderCardDispatchStatus.FAILED;
          errorMessage = znsRes.errorMessage ?? 'Zalo ZBS dispatch failed';
        } else {
          status =
            deliveryMode === 'LIVE'
              ? OrderCardDispatchStatus.DISPATCHED
              : OrderCardDispatchStatus.SANDBOX_DRYRUN;
        }

        formattedPayload = {
          provider: 'ZALO_OA_ZBS',
          templateType: 'ZBS_TRANSACTION_ORDER_CONFIRMATION',
          templateCode: 'ORDER_CONFIRMED_VI',
          templateId: znsRes.templateId,
          brandTitle: 'TRYVIBE FASHION STORE',
          headerBadgeVi: 'THÔNG BÁO ĐẶT HÀNG THÀNH CÔNG',
          orderCode: ctx.orderCode,
          orderType: ctx.orderType,
          customerName: ctx.customerName,
          maskedCustomerPhone: ctx.maskedCustomerPhone,
          statusLabelVi: ctx.statusLabelVi,
          paymentMethodLabelVi: ctx.paymentMethodLabelVi,
          pickupBranch: ctx.pickupWarehouseName
            ? {
                code: ctx.pickupWarehouseCode,
                name: ctx.pickupWarehouseName,
                addressVi: ctx.pickupAddressVi,
                googleMapsUrl: ctx.googleMapsUrl,
              }
            : null,
          items: ctx.items,
          grandTotalVnd: ctx.totalAmountVnd,
          depositRequiredVnd: ctx.depositRequiredVnd,
          depositLabelVi,
          reservationExpiresAt: ctx.reservationExpiresAt,
          trackingUrl: ctx.absoluteTrackingUrl,
          buttons: [
            {
              type: 'oa.open.url',
              title: 'TRA CỨU ĐƠN HÀNG',
              url: ctx.absoluteTrackingUrl,
            },
            ...(ctx.googleMapsUrl
              ? [
                  {
                    type: 'oa.open.url',
                    title: 'XEM BẢN ĐỒ SHOWROOM',
                    url: ctx.googleMapsUrl,
                  },
                ]
              : []),
          ],
          znsTemplatePayload: znsRes.formattedPayload,
          znsDeliveryStatus: znsRes.status,
          ...(providerMessageId ? { providerMessageId } : {}),
        };
        break;
      }

      case O2OInteractionChannel.FACEBOOK_MESSENGER:
      case O2OInteractionChannel.FACEBOOK_COMMENT: {
        const publicCommentSafe =
          ctx.channel === O2OInteractionChannel.FACEBOOK_COMMENT
            ? stripExternalUrlsStrict(
                ctx.publicCommentReplyText ||
                  `TryVibe đã xác nhận đơn ${ctx.orderCode} và gửi chi tiết qua tin nhắn riêng cho quý khách ạ.`,
              ).cleaned
            : null;

        formattedPayload = {
          provider: 'META_GRAPH_API',
          messagingType: 'UTILITY',
          templateCategory: 'UTILITY',
          utilityTemplateType: 'ORDER_MANAGEMENT',
          validOutside24hWindow: true,
          originChannel: ctx.channel,
          recipient: ctx.externalRecipientId ? { id: ctx.externalRecipientId } : null,
          ...(ctx.channel === O2OInteractionChannel.FACEBOOK_COMMENT
            ? {
                commentPrivateReply: {
                  commentId: ctx.externalThreadId,
                  publicReplyZeroUrl: publicCommentSafe,
                  externalUrlsInPublicReply: 0,
                },
              }
            : {}),
          message: {
            attachment: {
              type: 'template',
              payload: {
                template_type: 'ORDER_MANAGEMENT',
                category: 'UTILITY',
                header_brand: 'TRYVIBE FASHION STORE',
                header_badge: 'THÔNG BÁO ĐẶT HÀNG THÀNH CÔNG',
                order_number: ctx.orderCode,
                order_type: ctx.orderType,
                currency: 'VND',
                status_label_vi: ctx.statusLabelVi,
                payment_method_vi: ctx.paymentMethodLabelVi,
                grand_total_vnd: ctx.totalAmountVnd,
                deposit_required_vnd: ctx.depositRequiredVnd,
                deposit_label_vi: depositLabelVi,
                customer_name: ctx.customerName,
                masked_customer_phone: ctx.maskedCustomerPhone,
                pickup_branch: ctx.pickupWarehouseName
                  ? {
                      code: ctx.pickupWarehouseCode,
                      name: ctx.pickupWarehouseName,
                      address_vi: ctx.pickupAddressVi,
                      google_maps_url: ctx.googleMapsUrl,
                    }
                  : null,
                reservation_expires_at: ctx.reservationExpiresAt,
                elements: ctx.items.slice(0, 5).map((item) => ({
                  title: item.productName,
                  subtitle: `${item.colorName} · Size ${item.sizeCode} · SL: ${item.qty}`,
                  sku_code: item.skuCode,
                  quantity: item.qty,
                  price_vnd: item.unitPriceVnd,
                  image_url: item.imageUrl,
                })),
                overflow_items_count: Math.max(0, ctx.items.length - 5),
                buttons: [
                  {
                    type: 'web_url',
                    title: 'TRA CỨU ĐƠN HÀNG',
                    url: ctx.absoluteTrackingUrl,
                  },
                ],
              },
            },
          },
          trackingUrl: ctx.absoluteTrackingUrl,
        };

        if (deliveryMode === 'LIVE') {
          providerMessageId = `meta_util_${crypto.randomUUID().slice(0, 12)}`;
          formattedPayload.providerMessageId = providerMessageId;
        }
        break;
      }

      case O2OInteractionChannel.TIKTOK_SHOP: {
        externalUrlsStripped = true;
        const rawTikTokCard: Record<string, unknown> = {
          provider: 'TIKTOK_SHOP_OPEN_API',
          cardType: 'TIKTOK_ORDER_LOGISTICS_CARD',
          externalUrlsPolicy: 'STRICT_ZERO_EXTERNAL_URLS',
          externalUrlCount: 0,
          brandTitle: 'TRYVIBE FASHION STORE',
          headerBadgeVi: 'THÔNG BÁO ĐẶT HÀNG THÀNH CÔNG',
          orderCode: ctx.orderCode,
          externalOrderSn: ctx.externalOrderSn ?? ctx.orderCode,
          orderType: ctx.orderType,
          statusLabelVi: ctx.statusLabelVi,
          paymentMethodLabelVi: ctx.paymentMethodLabelVi,
          customerName: ctx.customerName,
          pickupBranchPlainText: ctx.pickupWarehouseName
            ? {
                code: ctx.pickupWarehouseCode,
                name: ctx.pickupWarehouseName,
                addressPlainTextVi: ctx.pickupAddressVi,
              }
            : null,
          items: ctx.items.map((item) => ({
            skuCode: item.skuCode,
            tiktokShopProductId: item.tiktokShopProductId ?? null,
            productName: item.productName,
            colorName: item.colorName,
            sizeCode: item.sizeCode,
            qty: item.qty,
            unitPriceVnd: item.unitPriceVnd,
          })),
          grandTotalVnd: ctx.totalAmountVnd,
          depositRequiredVnd: ctx.depositRequiredVnd,
          depositLabelVi,
          reservationExpiresAt: ctx.reservationExpiresAt,
          inAppAction: {
            actionType: 'TIKTOK_IN_APP_ORDER_DETAIL',
            labelVi: 'Xem chi tiết đơn hàng trên TikTok Shop',
            orderRef: ctx.externalOrderSn ?? ctx.orderCode,
          },
        };

        // Deep-sanitize every single string field so 0 external URLs can ever leak!
        const { sanitized } = deepStripExternalUrls(rawTikTokCard);
        formattedPayload = sanitized;

        if (deliveryMode === 'LIVE') {
          providerMessageId = `tts_card_${crypto.randomUUID().slice(0, 12)}`;
          formattedPayload.providerMessageId = providerMessageId;
        }
        break;
      }

      case O2OInteractionChannel.TIKTOK_BUSINESS_DM: {
        // Leg 1: Render 960x1280 PNG Order Confirmation Card via media-pipeline (48h DM window)
        let pngResult: OrderCardPngRenderResponse | null = null;
        let pngRenderError: string | null = null;
        try {
          pngResult = await this.renderOrderCardPngFn(
            {
              orderCode: ctx.orderCode,
              orderType: ctx.orderType,
              customerName: ctx.customerName,
              maskedCustomerPhone: ctx.maskedCustomerPhone,
              statusLabelVi: ctx.statusLabelVi,
              paymentMethodLabelVi: ctx.paymentMethodLabelVi,
              pickupWarehouseCode: ctx.pickupWarehouseCode,
              pickupWarehouseName: ctx.pickupWarehouseName,
              pickupAddressVi: ctx.pickupAddressVi,
              items: ctx.items.map((it) => ({
                skuCode: it.skuCode,
                productName: it.productName,
                colorName: it.colorName,
                sizeCode: it.sizeCode,
                qty: it.qty,
                unitPriceVnd: it.unitPriceVnd,
              })),
              grandTotalVnd: ctx.totalAmountVnd,
              depositRequiredVnd: ctx.depositRequiredVnd,
              reservationExpiresAt: ctx.reservationExpiresAt,
              trackingUrl: ctx.absoluteTrackingUrl,
              receiptNumber: ctx.receiptNumber,
              createdAt: ctx.createdAt,
            },
            { correlationId: options?.correlationId },
          );
          pngPreviewBase64 = pngResult.pngBase64;
        } catch (err: unknown) {
          pngRenderError = err instanceof Error ? err.message : String(err);
          this.logger.warn(
            { orderCode: ctx.orderCode, err: pngRenderError },
            'TIKTOK_BUSINESS_DM PNG card render via media-pipeline failed',
          );
        }

        // Leg 2: Dual-dispatch Zalo ZNS / ZBS template to customer's phone when provided,
        // OR in explicit sandbox preview mode when `zbsFallbackRequested` / `zaloZbsPhoneHash`
        // / `maskedCustomerPhone` is supplied (since OmnichannelOrderCardPayloadSchema omits raw PII phone).
        let zbsAttempted = false;
        let zbsError: string | null = null;
        const shouldAttemptSandboxZbsPreview =
          ctx.forceSandbox &&
          Boolean(ctx.zbsFallbackRequested || ctx.zaloZbsPhoneHash || ctx.maskedCustomerPhone);
        const zbsTargetPhone =
          ctx.customerPhone ??
          (shouldAttemptSandboxZbsPreview ? (ctx.maskedCustomerPhone ?? '0900000000') : null);

        if (zbsTargetPhone) {
          zbsAttempted = true;
          const zbsTemplateData = this.buildZbsTemplateData(ctx);
          const zbsRes = await this.executeZbsCall(
            zbsTargetPhone,
            zbsTemplateData,
            `${idempotencyKey}:zbs`,
            ctx.forceSandbox,
          );
          secondaryZbsDispatched = zbsRes.ok;
          secondaryZbsMessageId = zbsRes.providerMessageId;
          if (!zbsRes.ok) {
            zbsError = zbsRes.errorMessage ?? 'Secondary ZBS dispatch failed';
          }
          secondaryZbsResult = {
            attempted: true,
            dispatched: zbsRes.ok,
            ok: zbsRes.ok,
            status: zbsRes.status,
            deliveryMode: zbsRes.deliveryMode,
            normalizedPhone: zbsRes.normalizedPhone,
            templateId: zbsRes.templateId,
            providerMessageId: zbsRes.providerMessageId,
            errorCode: zbsRes.errorCode,
            errorMessage: zbsRes.errorMessage,
            formattedPayload: zbsRes.formattedPayload,
          };
        } else {
          secondaryZbsResult = {
            attempted: false,
            dispatched: false,
            reason: 'NO_CUSTOMER_PHONE_PROVIDED',
          };
        }

        const errors = [pngRenderError, zbsError].filter(Boolean) as string[];
        errorMessage = errors.length > 0 ? errors.join(' | ').slice(0, 500) : null;

        if (!pngResult && (!zbsAttempted || !secondaryZbsDispatched)) {
          status = OrderCardDispatchStatus.FAILED;
        } else if (pngRenderError || zbsError) {
          status = OrderCardDispatchStatus.PARTIAL_DISPATCHED;
        } else {
          status =
            deliveryMode === 'LIVE'
              ? OrderCardDispatchStatus.DISPATCHED
              : OrderCardDispatchStatus.SANDBOX_DRYRUN;
        }

        if (deliveryMode === 'LIVE' && pngResult) {
          providerMessageId = `ttdm_png_${crypto.randomUUID().slice(0, 12)}`;
        }

        formattedPayload = {
          provider: 'TIKTOK_BUSINESS_MESSAGING',
          cardType: 'TIKTOK_DM_48H_PNG_PLUS_ZBS',
          replyWindowHours: 48,
          brandTitle: 'TRYVIBE FASHION STORE',
          headerBadgeVi: 'THÔNG BÁO ĐẶT HÀNG THÀNH CÔNG',
          orderCode: ctx.orderCode,
          orderType: ctx.orderType,
          recipientId: ctx.externalRecipientId,
          threadId: ctx.externalThreadId,
          customerName: ctx.customerName,
          maskedCustomerPhone: ctx.maskedCustomerPhone,
          pickupBranch: ctx.pickupWarehouseName
            ? {
                code: ctx.pickupWarehouseCode,
                name: ctx.pickupWarehouseName,
                addressVi: ctx.pickupAddressVi,
              }
            : null,
          grandTotalVnd: ctx.totalAmountVnd,
          depositRequiredVnd: ctx.depositRequiredVnd,
          depositLabelVi,
          reservationExpiresAt: ctx.reservationExpiresAt,
          trackingUrl: ctx.absoluteTrackingUrl,
          mediaAttachment: pngResult
            ? {
                type: 'image',
                mimeType: pngResult.mimeType,
                width: pngResult.width,
                height: pngResult.height,
                sizeBytes: pngResult.sizeBytes,
                qrVersion: pngResult.qrVersion,
                hasPngPreview: true,
              }
            : {
                type: 'image',
                mimeType: 'image/png',
                hasPngPreview: false,
                renderError: pngRenderError,
              },
          captionVi:
            ctx.orderType === 'RESERVE_IN_STORE'
              ? `TryVibe đã giữ đơn ${ctx.orderCode} (${depositLabelVi}). Quét mã QR trên ảnh để tra cứu đơn hàng.`
              : `TryVibe xác nhận đơn ${ctx.orderCode}. Quét mã QR trên ảnh để tra cứu đơn hàng.`,
          dualZbsDispatch: {
            attempted: zbsAttempted,
            dispatched: secondaryZbsDispatched,
            providerMessageId: secondaryZbsMessageId,
            status: secondaryZbsResult?.status ?? 'SKIPPED_NO_PHONE',
            deliveryMode: secondaryZbsResult?.deliveryMode ?? null,
          },
          ...(providerMessageId ? { providerMessageId } : {}),
        };
        break;
      }

      case O2OInteractionChannel.SHOPEE_SHOP: {
        externalUrlsStripped = true;
        const rawShopeeCard: Record<string, unknown> = {
          provider: 'SHOPEE_OPEN_PLATFORM',
          cardType: 'SHOPEE_IN_APP_ORDER_CARD',
          externalUrlsPolicy: 'STRICT_ZERO_EXTERNAL_URLS',
          externalUrlCount: 0,
          brandTitle: 'TRYVIBE FASHION STORE',
          headerBadgeVi: 'THÔNG BÁO ĐẶT HÀNG THÀNH CÔNG',
          orderCode: ctx.orderCode,
          externalOrderSn: ctx.externalOrderSn ?? ctx.orderCode,
          orderType: ctx.orderType,
          statusLabelVi: ctx.statusLabelVi,
          paymentMethodLabelVi: ctx.paymentMethodLabelVi,
          customerName: ctx.customerName,
          items: ctx.items.map((item) => ({
            skuCode: item.skuCode,
            productName: item.productName,
            colorName: item.colorName,
            sizeCode: item.sizeCode,
            qty: item.qty,
            unitPriceVnd: item.unitPriceVnd,
          })),
          grandTotalVnd: ctx.totalAmountVnd,
          depositRequiredVnd: ctx.depositRequiredVnd,
          depositLabelVi,
          reservationExpiresAt: ctx.reservationExpiresAt,
        };
        const { sanitized } = deepStripExternalUrls(rawShopeeCard);
        formattedPayload = sanitized;
        break;
      }

      case O2OInteractionChannel.WEB_STOREFRONT:
      default: {
        formattedPayload = {
          provider: 'TRYVIBE_WEB_STOREFRONT',
          component: 'OrderConfirmationRichCard',
          brandTitle: 'TRYVIBE FASHION STORE',
          badgeTitleVi: 'THÔNG BÁO ĐẶT HÀNG THÀNH CÔNG',
          orderId: ctx.orderId,
          orderCode: ctx.orderCode,
          orderType: ctx.orderType,
          statusLabelVi: ctx.statusLabelVi,
          paymentMethodLabelVi: ctx.paymentMethodLabelVi,
          customerName: ctx.customerName,
          maskedCustomerPhone: ctx.maskedCustomerPhone,
          pickupBranch: ctx.pickupWarehouseName
            ? {
                warehouseCode: ctx.pickupWarehouseCode,
                warehouseName: ctx.pickupWarehouseName,
                addressVi: ctx.pickupAddressVi,
                googleMapsUrl: ctx.googleMapsUrl,
              }
            : null,
          items: ctx.items,
          grandTotalVnd: ctx.totalAmountVnd,
          depositRequiredVnd: ctx.depositRequiredVnd,
          depositLabelVi,
          reservationExpiresAt: ctx.reservationExpiresAt,
          primaryCta: {
            labelVi: 'TRA CỨU ĐƠN HÀNG',
            href: ctx.relativeLookupUrl,
            absoluteUrl: ctx.absoluteTrackingUrl,
          },
          receiptLink: ctx.receiptNumber
            ? {
                receiptCode: ctx.receiptNumber,
                href: `/bien-lai/${encodeURIComponent(ctx.receiptNumber)}`,
              }
            : null,
          qrPayload: ctx.qrPayload,
        };
        break;
      }
    }

    // 3. Persist idempotently in `omnichannel_order_card_logs`
    const dispatchId = crypto.randomUUID();
    const insertRes = await this.db.query<OrderCardLogDbRow>(
      `INSERT INTO omnichannel_order_card_logs (
         id, idempotency_key, order_code, channel, format_type, delivery_mode,
         status, formatted_payload_jsonb, png_preview_base64,
         secondary_zbs_result_jsonb, error_message
       )
       VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10::jsonb, $11)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING id, idempotency_key, order_code, channel, format_type, delivery_mode,
                 status, formatted_payload_jsonb, png_preview_base64,
                 secondary_zbs_result_jsonb, error_message, created_at`,
      [
        dispatchId,
        idempotencyKey,
        ctx.orderCode,
        ctx.channel,
        ctx.formatType,
        deliveryMode,
        status,
        JSON.stringify(formattedPayload),
        pngPreviewBase64,
        secondaryZbsResult ? JSON.stringify(secondaryZbsResult) : null,
        errorMessage,
      ],
    );

    if (insertRes.rows.length === 0) {
      // Concurrent race won by another request with same idempotency_key
      const winnerRes = await this.db.query<OrderCardLogDbRow>(
        `SELECT id, idempotency_key, order_code, channel, format_type, delivery_mode,
                status, formatted_payload_jsonb, png_preview_base64,
                secondary_zbs_result_jsonb, error_message, created_at
         FROM omnichannel_order_card_logs
         WHERE idempotency_key = $1
         LIMIT 1`,
        [idempotencyKey],
      );
      if (winnerRes.rows.length > 0) {
        return this.mapExistingRowToDispatchResponse(winnerRes.rows[0], ctx);
      }
    }

    const persisted = insertRes.rows[0];
    const dispatchedAt = persisted ? toIsoString(persisted.created_at) : new Date().toISOString();
    const isSandboxDryRun = deliveryMode !== 'LIVE';

    return {
      dispatchId: persisted?.id ?? dispatchId,
      orderId: ctx.orderId,
      orderCode: ctx.orderCode,
      channel: ctx.channel,
      formatType: ctx.formatType,
      status,
      isSandboxDryRun,
      providerMessageId,
      secondaryZbsDispatched,
      secondaryZbsMessageId,
      cardPngUrl: externalUrlsStripped ? null : ctx.cardPngUrl,
      externalUrlsStripped,
      payloadPreview: this.buildPayloadPreview(
        ctx,
        formattedPayload,
        pngPreviewBase64,
        isSandboxDryRun,
        externalUrlsStripped,
      ),
      errorMessage,
      dispatchedAt,
      idempotencyKey,
      deduplicated: false,
      deliveryMode,
      formattedPayload,
      pngPreviewBase64,
      secondaryZbsResult,
    };
  }

  /**
   * Server-side paginated listing of dispatched omnichannel order confirmation cards.
   */
  public async listDispatchedOrderCards(
    query: ListDispatchedOrderCardsQuery = {},
  ): Promise<ListDispatchedOrderCardsResult> {
    const requestedPage =
      typeof query.page === 'number' && Number.isFinite(query.page)
        ? Math.max(1, Math.floor(query.page))
        : 1;
    const limit =
      typeof query.limit === 'number' && Number.isFinite(query.limit)
        ? Math.min(100, Math.max(1, Math.floor(query.limit)))
        : 10;

    const whereClauses: string[] = [];
    const params: unknown[] = [];

    if (query.channel && query.channel.trim().length > 0 && query.channel.trim().toUpperCase() !== 'ALL') {
      const normalizedChannel = normalizeO2OInteractionChannel(query.channel);
      params.push(normalizedChannel);
      whereClauses.push(`channel = $${params.length}`);
    }

    if (query.orderCode && query.orderCode.trim().length > 0) {
      params.push(`%${query.orderCode.trim()}%`);
      whereClauses.push(`order_code ILIKE $${params.length}`);
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    const countRes = await this.db.query<{ total: number | string }>(
      `SELECT COUNT(*)::int AS total FROM omnichannel_order_card_logs ${whereSql}`,
      params,
    );
    const total = Number(countRes.rows[0]?.total ?? 0);
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(requestedPage, totalPages);
    const offset = (safePage - 1) * limit;

    const rowsRes = await this.db.query<OrderCardLogDbRow>(
      `SELECT id, idempotency_key, order_code, channel, format_type, delivery_mode,
              status, formatted_payload_jsonb, png_preview_base64,
              secondary_zbs_result_jsonb, error_message, created_at
       FROM omnichannel_order_card_logs
       ${whereSql}
       ORDER BY created_at DESC, id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    );

    const items = rowsRes.rows.map((row) => this.mapDbRowToLogItem(row));

    return {
      items,
      page: safePage,
      limit,
      total,
      totalPages,
      pagination: {
        page: safePage,
        limit,
        total,
        totalItems: total,
        totalPages,
        hasNextPage: safePage < totalPages,
        hasPrevPage: safePage > 1,
      },
    };
  }
}
