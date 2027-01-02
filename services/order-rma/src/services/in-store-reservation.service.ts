import * as crypto from 'node:crypto';
import { HttpStatus, Inject, Injectable, Optional } from '@nestjs/common';
import {
  CompleteO2OReservationPosDtoSchema,
  DEFAULT_IN_STORE_RESERVATION_POLICY,
  ErrorCode,
  IN_STORE_RESERVATION_PAYMENT_METHOD,
  InStoreReservationAntiHoardViolationCode,
  toIsoNullable,
  InStoreReservationStatus,
  InStoreReservationStatusSchema,
  normalizeO2OInteractionChannel,
  O2O_RESERVATION_ORDER_PREFIX,
  O2OInteractionChannel,
  OrderChannel,
  OrderStatus,
  PaymentMethod,
  ReleaseO2OReservationDtoSchema,
  ShipmentStatus,
  ShippingMethod,
  V10_OUTBOX_EVENT_NAMES,
  type InStoreReservationItemSummary,
  type InStoreReservationPolicy,
  type InStoreReservationResponse,
  type O2OPosPaymentMethod,
  type OutboundShipItemResult,
} from '@atelier/contracts';
import { insertOutboxEvent } from '@atelier/db-client';
import {
  createChildTraceparent,
  createLogger,
  TRACEPARENT_HEADER,
} from '@atelier/observability';
import { z } from 'zod';
import {
  UpstreamServicesClient,
  type CatalogSkuSnapshot,
  type TraceContext,
} from '../clients/upstream-services.client';
import { ApiDomainException, parseWithZod } from '../common/api-exception';
import { ORDER_CONFIG_TOKEN, SERVICE_NAME, type OrderRmaConfig } from '../config/env';
import { OrderDbService } from '../db/order-db.service';
import { OrderRabbitMqService } from '../infra/rabbitmq.service';
import { maskPhoneNumber, normalizePhoneForCompare } from './pii-mask.helper';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const IN_STORE_RESERVATION_OPTIONS_TOKEN = 'IN_STORE_RESERVATION_OPTIONS_TOKEN';

export const InStoreReservationErrorCode = {
  MAX_SKUS_PER_HOLD_EXCEEDED: 'MAX_SKUS_PER_HOLD_EXCEEDED',
  FLASH_SALE_BLOCKED: 'FLASH_SALE_BLOCKED',
  NO_SHOW_TEMP_BLOCKED: 'NO_SHOW_TEMP_BLOCKED',
  MAX_ACTIVE_HOLDS_EXCEEDED: 'MAX_ACTIVE_HOLDS_EXCEEDED',
  LOW_STOCK_HOLD_BLOCKED: 'LOW_STOCK_HOLD_BLOCKED',
} as const;
export type InStoreReservationErrorCode =
  (typeof InStoreReservationErrorCode)[keyof typeof InStoreReservationErrorCode];

export class InStoreReservationAntiHoardException extends ApiDomainException {
  readonly violationCode: InStoreReservationErrorCode;

  constructor(
    status: HttpStatus,
    violationCode: InStoreReservationErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(status, violationCode as unknown as ErrorCode, message, {
      violationCode,
      ...details,
    });
    this.violationCode = violationCode;
  }
}

export interface ShowroomHoldStockItem {
  skuId: string;
  quantity: number;
}

export interface ShowroomHoldStockRequest {
  warehouseId: string;
  items: ShowroomHoldStockItem[];
  minBranchAvailableQty: number;
  reservationRef: string;
  correlationId?: string;
  traceparent?: string;
}

export interface ShowroomHoldStockResult {
  held: boolean;
  reservationRef: string;
  warehouseId: string;
  warehouseCode?: string;
  warehouseName?: string;
  streetAddress?: string | null;
  googleMapsUrl?: string | null;
  items?: Array<{
    skuId: string;
    quantity: number;
    remainingAvailableQty: number;
  }>;
  violationCode?: string;
  message?: string;
  details?: Record<string, unknown>;
}

export interface ShowroomReleaseStockRequest {
  warehouseId: string;
  items: ShowroomHoldStockItem[];
  reservationRef: string;
  reason: string;
  correlationId?: string;
  traceparent?: string;
}

export interface ShowroomReleaseStockResult {
  released: boolean;
  idempotentReplay?: boolean;
  reservationRef: string;
}

export interface ShowroomCommitAndShipRequest {
  warehouseId: string;
  orderId: string;
  orderCode: string;
  reservationRef: string;
  items: Array<{ skuId: string; quantity: number; orderItemId?: string }>;
  actorId?: string;
  note?: string;
  idempotencyKey?: string;
  correlationId?: string;
  traceparent?: string;
}

export interface ShowroomCommitAndShipResult {
  completed: boolean;
  idempotentReplay?: boolean;
  warehouseId: string;
  warehouseCode?: string;
  reservationRef: string;
  totalCogsVnd: number;
  items: OutboundShipItemResult[];
}

export interface CompletePosReservationResult {
  orderId: string;
  orderCode: string;
  status: typeof OrderStatus.COMPLETED;
  orderChannel: typeof OrderChannel.SHOWROOM_POS;
  paymentMethod: O2OPosPaymentMethod;
  grandTotalVnd: number;
  paidAt: string;
  completedAt: string;
  completedBy: string;
  pickupWarehouseId: string;
  pickupWarehouseCode: string;
  hasSoftReceipt: boolean;
  receiptNumber: string | null;
  totalCogsVnd: number;
  idempotentReplay: boolean;
  items: Array<
    InStoreReservationItemSummary & {
      orderItemId: string;
      supplierBatchCode: string | null;
      unitCostSnapshotVnd: number | null;
      cogsTotalVnd: number | null;
    }
  >;
}

export interface ShowroomStockClient {
  holdShowroomStock(req: ShowroomHoldStockRequest): Promise<ShowroomHoldStockResult>;
  releaseShowroomStock(req: ShowroomReleaseStockRequest): Promise<ShowroomReleaseStockResult>;
  commitAndShipShowroomStock?(
    req: ShowroomCommitAndShipRequest,
  ): Promise<ShowroomCommitAndShipResult>;
}

export interface ReservationCatalogSkuInfo {
  skuId: string;
  skuCode: string;
  productId: string;
  variantId: string;
  productName: string;
  colorName: string;
  sizeCode: string;
  imageUrl: string | null;
  unitPriceVnd: number;
}

export interface ShowroomMetadataSnapshot {
  warehouseId: string;
  warehouseCode: string;
  warehouseName: string;
  streetAddress: string | null;
  googleMapsUrl: string | null;
}

export type CatalogSkuResolverFn = (
  skuIds: string[],
  trace: TraceContext,
) => Promise<Map<string, ReservationCatalogSkuInfo>>;

export type FlashSaleSkuResolverFn = (
  skuIds: string[],
  trace: TraceContext,
) => Promise<Set<string>>;

export type ShowroomInfoResolverFn = (
  warehouseId: string,
  trace: TraceContext,
) => Promise<ShowroomMetadataSnapshot | null>;

export interface InStoreReservationServiceOptions {
  policy?: Partial<InStoreReservationPolicy>;
  showroomStockClient?: ShowroomStockClient;
  catalogSkuResolver?: CatalogSkuResolverFn;
  flashSaleSkuResolver?: FlashSaleSkuResolverFn;
  showroomInfoResolver?: ShowroomInfoResolverFn;
  phoneHashSecret?: string;
  nowFn?: () => Date;
}

export interface CreateInStoreReservationInput {
  pickupWarehouseId: string;
  pickupWarehouseCode?: string;
  pickupWarehouseName?: string;
  pickupAddressVi?: string | null;
  googleMapsUrl?: string | null;
  reservationChannel?: O2OInteractionChannel | string;
  customerName: string;
  customerPhone: string;
  customerEmail?: string | null;
  userId?: string | null;
  sourceSessionId?: string | null;
  externalThreadId?: string | null;
  externalSenderId?: string | null;
  holdHours?: number;
  customerNote?: string | null;
  idempotencyKey?: string;
  items: Array<{
    skuId: string;
    qty?: number;
    quantity?: number;
    isFlashSale?: boolean;
  }>;
}

export interface ListInStoreReservationsQuery {
  page?: number;
  limit?: number;
  status?: InStoreReservationStatus | string;
  pickupWarehouseId?: string;
  reservationChannel?: O2OInteractionChannel | string;
  search?: string;
}

export interface ListInStoreReservationsResult {
  items: InStoreReservationResponse[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface CheckInReservationActor {
  staffId?: string | null;
  staffEmail?: string | null;
  note?: string | null;
}

export interface CancelReservationActor {
  actorId?: string | null;
  actorLabel?: string | null;
  phone?: string | null;
  portalScope?: string | null;
  actorRoles?: readonly string[];
}

export interface ReservationLookupActor {
  actorId?: string | null;
  phone?: string | null;
  portalScope?: string | null;
  actorRoles?: readonly string[];
}

export interface ReleaseExpiredReservationsResult {
  sweptAt: string;
  expiredCount: number;
  expiredOrderCodes: string[];
  newlyBlockedPhoneHashes: string[];
  failedOrderCodes: string[];
}

interface ReservationMetaStored {
  holdHours: number;
  pickupWarehouseCode: string;
  pickupWarehouseName: string;
  pickupAddressVi: string | null;
  googleMapsUrl: string | null;
  sourceSessionId: string | null;
  externalThreadId: string | null;
  externalSenderId: string | null;
  lookupUrl: string | null;
  qrPayload: string | null;
  checkedInAt: string | null;
  checkedInBy: string | null;
  checkInNote?: string | null;
  releasedAt: string | null;
  releaseReason?: string | null;
}

interface ReservationOrderRow {
  id: string;
  order_code: string;
  idempotency_key: string;
  user_id: string | null;
  guest_session_id: string | null;
  customer_email: string | null;
  customer_phone: string | null;
  status: string;
  order_channel: string;
  subtotal_vnd: string | number;
  deposit_required_vnd: string | number;
  grand_total_vnd: string | number;
  payment_method: string;
  shipping_method: string;
  shipping_address_jsonb: Record<string, unknown> | string;
  reservation_id: string | null;
  reservation_expires_at: string | Date | null;
  pickup_warehouse_id: string | null;
  reservation_channel: string | null;
  reservation_status: string | null;
  reservation_phone_hash: string | null;
  external_metadata_jsonb: Record<string, unknown> | string | null;
  paid_at?: string | Date | null;
  delivered_at?: string | Date | null;
  completed_at?: string | Date | null;
  completed_by?: string | null;
  cancelled_at: string | Date | null;
  cancel_reason: string | null;
  created_at: string | Date;
  updated_at: string | Date;
}

interface ReservationOrderItemRow {
  id: string;
  order_id: string;
  product_id: string;
  variant_id: string;
  sku_id: string;
  sku_code: string;
  product_name: string;
  color_name: string;
  size_code: string;
  image_url: string | null;
  unit_price_vnd: string | number;
  qty: number;
  supplier_batch_code?: string | null;
  assigned_warehouse_code?: string | null;
  unit_cost_snapshot_vnd?: string | number | null;
  cogs_total_vnd?: string | number | null;
}

interface StrikeRow {
  phone_hash: string;
  user_id: string | null;
  no_show_timestamps_jsonb: unknown;
  no_show_count_30d: number | string;
  blocked_until: string | Date | null;
}

function isPlausiblePhoneNumber(raw: string): boolean {
  const cleaned = raw.replace(/[\s.-]+/g, '');
  return /^\+?\d{8,15}$/.test(cleaned);
}

const ReservationItemInputSchema = z.object({
  skuId: z.string().trim().min(1).max(128),
  qty: z.coerce.number().int().positive().max(99).optional(),
  quantity: z.coerce.number().int().positive().max(99).optional(),
  isFlashSale: z.boolean().optional(),
});

const CreateReservationInputSchema = z.object({
  pickupWarehouseId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .refine((v) => UUID_REGEX.test(v), {
      message: 'pickupWarehouseId phải là UUID hợp lệ.',
    }),
  pickupWarehouseCode: z.string().trim().min(1).max(64).optional(),
  pickupWarehouseName: z.string().trim().min(1).max(160).optional(),
  pickupAddressVi: z.string().trim().max(300).nullable().optional(),
  googleMapsUrl: z.string().trim().max(2048).nullable().optional(),
  reservationChannel: z.string().trim().max(64).optional(),
  customerName: z.string().trim().min(1).max(120),
  customerPhone: z
    .string()
    .trim()
    .min(8)
    .max(20)
    .refine(isPlausiblePhoneNumber, {
      message: 'Số điện thoại khách hàng không hợp lệ.',
    }),
  customerEmail: z.string().trim().email().max(255).nullable().optional(),
  userId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .nullable()
    .optional()
    .transform((v) => (v && UUID_REGEX.test(v) ? v.toLowerCase() : null)),
  sourceSessionId: z.string().trim().min(1).max(128).nullable().optional(),
  externalThreadId: z.string().trim().min(1).max(160).nullable().optional(),
  externalSenderId: z.string().trim().min(1).max(160).nullable().optional(),
  holdHours: z.coerce.number().finite().optional(),
  customerNote: z.string().trim().max(300).nullable().optional(),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
  items: z.array(ReservationItemInputSchema).min(1).max(50),
});

export function computeReservationPhoneHash(phone: string, secret: string): string {
  const normalized = normalizePhoneForCompare(phone);
  const canonical = normalized || phone.trim();
  return crypto
    .createHmac('sha256', secret)
    .update(`tryvibe:in-store-reservation:phone:${canonical}`, 'utf8')
    .digest('hex');
}

function toDeterministicUuid(raw: string, namespace: string): string {
  const trimmed = raw.trim();
  if (UUID_REGEX.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  const hex = crypto
    .createHash('sha256')
    .update(`${namespace}:${trimmed}`, 'utf8')
    .digest('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `8${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-');
}

function generateReservationOrderCode(now: Date): string {
  const yyyy = String(now.getUTCFullYear());
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(now.getUTCDate()).padStart(2, '0');
  // 7 bytes = 14 hex chars (56 bits entropy/day); total length 31 chars <= VARCHAR(32)
  const suffix = crypto.randomBytes(7).toString('hex').toUpperCase();
  return `${O2O_RESERVATION_ORDER_PREFIX}-${yyyy}${mm}${dd}-${suffix}`;
}

function isUndefinedFunctionPgError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  if (code === '42883') return true;
  const msg = err instanceof Error ? err.message : '';
  return /pg_advisory_xact_lock.*does not exist/i.test(msg);
}

function timingSafeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a.trim().toLowerCase(), 'utf8');
  const bufB = Buffer.from(b.trim().toLowerCase(), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

const RESERVATION_STAFF_ROLES: ReadonlySet<string> = new Set([
  'SUPER_ADMIN',
  'ORDER_STAFF',
  'WAREHOUSE_MANAGER',
]);

const FLASH_SALE_CACHE_TTL_MS = 60_000;

function mapReservationChannelToOrderChannel(channel: O2OInteractionChannel): string {
  switch (channel) {
    case O2OInteractionChannel.WEB_STOREFRONT:
      return OrderChannel.STOREFRONT;
    case O2OInteractionChannel.ZALO_OA:
      return OrderChannel.ZALO_OA;
    case O2OInteractionChannel.FACEBOOK_MESSENGER:
      return OrderChannel.FACEBOOK_MESSENGER;
    case O2OInteractionChannel.FACEBOOK_COMMENT:
      return 'FACEBOOK_COMMENT';
    case O2OInteractionChannel.TIKTOK_SHOP:
      return OrderChannel.TIKTOK_SHOP;
    case O2OInteractionChannel.TIKTOK_BUSINESS_DM:
      return 'TIKTOK_BUSINESS_DM';
    case O2OInteractionChannel.SHOPEE_SHOP:
      return OrderChannel.SHOPEE_SHOP;
  }
}

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function parseTimestampArray(raw: unknown): string[] {
  let arr: unknown[] = [];
  if (Array.isArray(raw)) {
    arr = raw;
  } else if (typeof raw === 'string' && raw.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        arr = parsed;
      }
    } catch {
      arr = [];
    }
  }
  return arr.filter(
    (entry): entry is string =>
      typeof entry === 'string' && Number.isFinite(Date.parse(entry)),
  );
}

const toIsoString = toIsoNullable;

function sanitizeSafeHttpUrl(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return trimmed;
    }
  } catch {
    return null;
  }
  return null;
}

function isLowStockErrorCode(raw: unknown): boolean {
  if (typeof raw !== 'string') {
    return false;
  }
  const upper = raw.trim().toUpperCase();
  return (
    upper === InStoreReservationErrorCode.LOW_STOCK_HOLD_BLOCKED ||
    upper === InStoreReservationAntiHoardViolationCode.BRANCH_LOW_STOCK_BELOW_THRESHOLD ||
    upper === ErrorCode.INSUFFICIENT_STOCK
  );
}

export function createHttpShowroomStockClient(
  config: OrderRmaConfig,
): ShowroomStockClient {
  const fetchWithTimeout = async (
    url: string,
    init: RequestInit,
    timeoutMs: number = 5000,
  ): Promise<{ ok: boolean; status: number; json: Record<string, unknown> | null }> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, {
        ...init,
        signal: controller.signal,
      });
      const rawText = await response.text();
      let json: Record<string, unknown> | null = null;
      if (rawText.trim().length > 0) {
        try {
          const parsed: unknown = JSON.parse(rawText);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            json = parsed as Record<string, unknown>;
          }
        } catch {
          json = null;
        }
      }
      return { ok: response.ok, status: response.status, json };
    } finally {
      clearTimeout(timer);
    }
  };

  const buildHeaders = (
    correlationId?: string,
    traceparent?: string,
  ): Record<string, string> => ({
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'x-internal-service-secret': config.internalServiceSecret,
    'x-internal-secret': config.internalServiceSecret,
    'X-Correlation-Id': correlationId || crypto.randomUUID(),
    [TRACEPARENT_HEADER]: createChildTraceparent(traceparent),
  });

  return {
    async holdShowroomStock(req: ShowroomHoldStockRequest): Promise<ShowroomHoldStockResult> {
      try {
        const res = await fetchWithTimeout(
          `${config.upstreams.inventoryServiceUrl}/internal/showrooms/hold`,
          {
            method: 'POST',
            headers: buildHeaders(req.correlationId, req.traceparent),
            body: JSON.stringify({
              warehouseId: req.warehouseId,
              items: req.items.map((item) => ({
                skuId: item.skuId,
                quantity: item.quantity,
              })),
              minBranchAvailableQty: req.minBranchAvailableQty,
              reservationRef: req.reservationRef,
            }),
          },
          5000,
        );

        const errObj =
          res.json?.error && typeof res.json.error === 'object' && !Array.isArray(res.json.error)
            ? (res.json.error as Record<string, unknown>)
            : null;
        const errDetails =
          errObj?.details && typeof errObj.details === 'object' && !Array.isArray(errObj.details)
            ? (errObj.details as Record<string, unknown>)
            : undefined;
        const rawCode =
          (typeof errDetails?.violationCode === 'string' && errDetails.violationCode) ||
          (typeof errObj?.code === 'string' && errObj.code) ||
          (typeof res.json?.code === 'string' && res.json.code) ||
          undefined;
        const errMessage =
          (typeof errObj?.message === 'string' && errObj.message) ||
          (typeof res.json?.message === 'string' && res.json.message) ||
          undefined;

        if (!res.ok) {
          if (res.status === 409 || isLowStockErrorCode(rawCode)) {
            return {
              held: false,
              reservationRef: req.reservationRef,
              warehouseId: req.warehouseId,
              violationCode: InStoreReservationErrorCode.LOW_STOCK_HOLD_BLOCKED,
              message:
                errMessage ||
                'Tồn kho tại showroom hiện thấp hơn ngưỡng giữ mẫu tối thiểu.',
              details: errDetails,
            };
          }
          if (res.status === 400) {
            throw new ApiDomainException(
              HttpStatus.BAD_REQUEST,
              ErrorCode.VALIDATION_ERROR,
              errMessage || 'Yêu cầu giữ mẫu tại showroom không hợp lệ.',
              errDetails ??
                (rawCode && rawCode !== ErrorCode.VALIDATION_ERROR
                  ? { violationCode: rawCode }
                  : undefined),
            );
          }
          if (res.status === 404) {
            throw new ApiDomainException(
              HttpStatus.NOT_FOUND,
              ErrorCode.NOT_FOUND,
              errMessage || 'Không tìm thấy showroom hoặc SKU yêu cầu giữ hàng.',
              {
                violationCode:
                  InStoreReservationAntiHoardViolationCode.INVALID_SHOWROOM_WAREHOUSE,
                ...(errDetails ?? {}),
              },
            );
          }
          throw new ApiDomainException(
            HttpStatus.BAD_GATEWAY,
            ErrorCode.DEPENDENCY_UNAVAILABLE,
            errMessage || 'Không thể giữ tồn kho tại dịch vụ inventory.',
            errDetails,
          );
        }

        const data =
          res.json?.data && typeof res.json.data === 'object' && !Array.isArray(res.json.data)
            ? (res.json.data as Record<string, unknown>)
            : (res.json ?? {});

        return {
          held: data.held !== false,
          reservationRef:
            typeof data.reservationRef === 'string' && data.reservationRef.trim()
              ? data.reservationRef.trim()
              : req.reservationRef,
          warehouseId:
            typeof data.warehouseId === 'string' && data.warehouseId.trim()
              ? data.warehouseId.trim()
              : req.warehouseId,
          warehouseCode:
            typeof data.warehouseCode === 'string' ? data.warehouseCode.trim() : undefined,
          warehouseName:
            typeof data.warehouseName === 'string' ? data.warehouseName.trim() : undefined,
          streetAddress:
            typeof data.streetAddress === 'string' ? data.streetAddress.trim() : null,
          googleMapsUrl: sanitizeSafeHttpUrl(
            typeof data.googleMapsUrl === 'string' ? data.googleMapsUrl : null,
          ),
          items: Array.isArray(data.items)
            ? (data.items as ShowroomHoldStockResult['items'])
            : undefined,
          violationCode:
            typeof data.violationCode === 'string' ? data.violationCode : undefined,
          message: typeof data.message === 'string' ? data.message : undefined,
        };
      } catch (error: unknown) {
        if (error instanceof ApiDomainException) {
          throw error;
        }
        throw new ApiDomainException(
          HttpStatus.SERVICE_UNAVAILABLE,
          ErrorCode.DEPENDENCY_UNAVAILABLE,
          'Dịch vụ kho vận (inventory) tạm thời không khả dụng khi giữ mẫu tại showroom.',
        );
      }
    },

    async releaseShowroomStock(
      req: ShowroomReleaseStockRequest,
    ): Promise<ShowroomReleaseStockResult> {
      try {
        const res = await fetchWithTimeout(
          `${config.upstreams.inventoryServiceUrl}/internal/showrooms/release`,
          {
            method: 'POST',
            headers: buildHeaders(req.correlationId, req.traceparent),
            body: JSON.stringify({
              warehouseId: req.warehouseId,
              items: req.items.map((item) => ({
                skuId: item.skuId,
                quantity: item.quantity,
              })),
              reservationRef: req.reservationRef,
              reason: req.reason,
            }),
          },
          5000,
        );

        if (!res.ok) {
          const errObj =
            res.json?.error && typeof res.json.error === 'object' && !Array.isArray(res.json.error)
              ? (res.json.error as Record<string, unknown>)
              : null;
          const errDetails =
            errObj?.details &&
            typeof errObj.details === 'object' &&
            !Array.isArray(errObj.details)
              ? (errObj.details as Record<string, unknown>)
              : undefined;
          const errMessage =
            (typeof errObj?.message === 'string' && errObj.message) ||
            (typeof res.json?.message === 'string' && res.json.message) ||
            undefined;
          if (res.status === 400) {
            throw new ApiDomainException(
              HttpStatus.BAD_REQUEST,
              ErrorCode.VALIDATION_ERROR,
              errMessage || 'Yêu cầu giải phóng tồn giữ mẫu tại showroom không hợp lệ.',
              errDetails,
            );
          }
          if (res.status === 404) {
            throw new ApiDomainException(
              HttpStatus.NOT_FOUND,
              ErrorCode.NOT_FOUND,
              errMessage || 'Không tìm thấy showroom hoặc phiếu giữ mẫu cần giải phóng.',
              errDetails,
            );
          }
          throw new ApiDomainException(
            HttpStatus.BAD_GATEWAY,
            ErrorCode.DEPENDENCY_UNAVAILABLE,
            errMessage || 'Không thể hoàn trả tồn giữ mẫu tại dịch vụ inventory.',
            errDetails,
          );
        }

        const data =
          res.json?.data && typeof res.json.data === 'object' && !Array.isArray(res.json.data)
            ? (res.json.data as Record<string, unknown>)
            : (res.json ?? {});

        return {
          released: data.released !== false,
          idempotentReplay: Boolean(data.idempotentReplay),
          reservationRef:
            typeof data.reservationRef === 'string' && data.reservationRef.trim()
              ? data.reservationRef.trim()
              : req.reservationRef,
        };
      } catch (error: unknown) {
        if (error instanceof ApiDomainException) {
          throw error;
        }
        throw new ApiDomainException(
          HttpStatus.SERVICE_UNAVAILABLE,
          ErrorCode.DEPENDENCY_UNAVAILABLE,
          'Dịch vụ kho vận (inventory) tạm thời không khả dụng khi giải phóng giữ mẫu.',
        );
      }
    },

    async commitAndShipShowroomStock(
      req: ShowroomCommitAndShipRequest,
    ): Promise<ShowroomCommitAndShipResult> {
      try {
        const res = await fetchWithTimeout(
          `${config.upstreams.inventoryServiceUrl}/internal/showrooms/commit-and-ship`,
          {
            method: 'POST',
            headers: buildHeaders(req.correlationId, req.traceparent),
            body: JSON.stringify({
              warehouseId: req.warehouseId,
              orderId: req.orderId,
              orderCode: req.orderCode,
              reservationRef: req.reservationRef,
              items: req.items,
              actorId: req.actorId,
              note: req.note,
              idempotencyKey: req.idempotencyKey,
            }),
          },
          5000,
        );
        if (!res.ok) {
          const errObj =
            res.json?.error && typeof res.json.error === 'object' && !Array.isArray(res.json.error)
              ? (res.json.error as Record<string, unknown>)
              : null;
          const errMessage =
            (typeof errObj?.message === 'string' && errObj.message) ||
            (typeof res.json?.message === 'string' && res.json.message) ||
            'Không thể chốt xuất bán POS cho phiếu giữ mẫu tại dịch vụ inventory.';
          if (res.status === 400 || res.status === 404 || res.status === 409) {
            throw new ApiDomainException(
              res.status === 409
                ? HttpStatus.CONFLICT
                : res.status === 404
                  ? HttpStatus.NOT_FOUND
                  : HttpStatus.BAD_REQUEST,
              res.status === 409
                ? ErrorCode.CONFLICT
                : res.status === 404
                  ? ErrorCode.NOT_FOUND
                  : ErrorCode.VALIDATION_ERROR,
              errMessage,
            );
          }
          throw new ApiDomainException(
            HttpStatus.BAD_GATEWAY,
            ErrorCode.DEPENDENCY_UNAVAILABLE,
            errMessage,
          );
        }
        const data =
          res.json?.data && typeof res.json.data === 'object' && !Array.isArray(res.json.data)
            ? (res.json.data as Record<string, unknown>)
            : (res.json ?? {});
        return {
          completed: data.completed !== false,
          idempotentReplay: Boolean(data.idempotentReplay),
          warehouseId:
            typeof data.warehouseId === 'string' && data.warehouseId
              ? data.warehouseId
              : req.warehouseId,
          warehouseCode:
            typeof data.warehouseCode === 'string' ? data.warehouseCode : undefined,
          reservationRef:
            typeof data.reservationRef === 'string' && data.reservationRef
              ? data.reservationRef
              : req.reservationRef,
          totalCogsVnd: Math.max(0, Math.round(Number(data.totalCogsVnd ?? 0))),
          items: Array.isArray(data.items) ? (data.items as OutboundShipItemResult[]) : [],
        };
      } catch (error: unknown) {
        if (error instanceof ApiDomainException) {
          throw error;
        }
        throw new ApiDomainException(
          HttpStatus.SERVICE_UNAVAILABLE,
          ErrorCode.DEPENDENCY_UNAVAILABLE,
          'Dịch vụ kho vận (inventory) tạm thời không khả dụng khi chốt bán POS.',
        );
      }
    },
  };
}

@Injectable()
export class InStoreReservationService {
  private readonly logger = createLogger(`${SERVICE_NAME}:in-store-reservation`);
  private readonly policy: Readonly<InStoreReservationPolicy>;
  private readonly showroomStockClient: ShowroomStockClient;
  private readonly catalogSkuResolver?: CatalogSkuResolverFn;
  private readonly flashSaleSkuResolver?: FlashSaleSkuResolverFn;
  private readonly showroomInfoResolver?: ShowroomInfoResolverFn;
  private readonly phoneHashSecret: string;
  private readonly nowFn: () => Date;
  private readonly phoneLockChains = new Map<string, Promise<void>>();
  private lastKnownFlashSaleSkuIds: Set<string> | null = null;
  private lastFlashSaleSyncMs = 0;

  constructor(
    @Inject(ORDER_CONFIG_TOKEN) private readonly config: OrderRmaConfig,
    private readonly db: OrderDbService,
    @Optional() private readonly upstream?: UpstreamServicesClient,
    @Optional() private readonly rabbitmq?: OrderRabbitMqService,
    @Optional()
    @Inject(IN_STORE_RESERVATION_OPTIONS_TOKEN)
    options?: InStoreReservationServiceOptions,
  ) {
    this.policy = {
      ...DEFAULT_IN_STORE_RESERVATION_POLICY,
      ...(options?.policy ?? {}),
    };
    this.showroomStockClient =
      options?.showroomStockClient ?? createHttpShowroomStockClient(config);
    this.catalogSkuResolver = options?.catalogSkuResolver;
    this.flashSaleSkuResolver = options?.flashSaleSkuResolver;
    this.showroomInfoResolver = options?.showroomInfoResolver;
    this.phoneHashSecret = options?.phoneHashSecret ?? config.internalServiceSecret;
    this.nowFn = options?.nowFn ?? (() => new Date());
  }

  getPolicy(): Readonly<InStoreReservationPolicy> {
    return { ...this.policy };
  }

  computePhoneHash(phone: string): string {
    return computeReservationPhoneHash(phone, this.phoneHashSecret);
  }

  private async withPhoneHashMutex<T>(phoneHash: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.phoneLockChains.get(phoneHash) ?? Promise.resolve();
    let releaseCurrent!: () => void;
    const current = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });
    const chained = previous.catch(() => undefined).then(() => current);
    this.phoneLockChains.set(phoneHash, chained);

    await previous.catch(() => undefined);
    try {
      return await fn();
    } finally {
      releaseCurrent();
      if (this.phoneLockChains.get(phoneHash) === chained) {
        this.phoneLockChains.delete(phoneHash);
      }
    }
  }

  getPhoneLockChainCount(): number {
    return this.phoneLockChains.size;
  }

  private assertReservationOwnership(
    row: ReservationOrderRow,
    actor?: ReservationLookupActor | CancelReservationActor | null,
  ): void {
    const portalScope = actor?.portalScope?.trim().toUpperCase();
    const roles = (actor?.actorRoles ?? []).map((r) => r.trim().toUpperCase());
    const isAdminOrStaff =
      portalScope === 'ADMIN_PORTAL' ||
      roles.some((role) => RESERVATION_STAFF_ROLES.has(role));
    if (isAdminOrStaff) {
      return;
    }

    const actorId = actor?.actorId?.trim() || null;
    const phone = actor?.phone?.trim() || null;

    if (actorId && row.user_id && timingSafeHexEqual(actorId, row.user_id)) {
      return;
    }

    if (phone && row.reservation_phone_hash) {
      const providedHash = this.computePhoneHash(phone);
      if (timingSafeHexEqual(providedHash, row.reservation_phone_hash)) {
        return;
      }
    }

    if (!actorId && !phone) {
      throw new ApiDomainException(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.UNAUTHORIZED,
        'Yêu cầu đăng nhập hoặc cung cấp đúng số điện thoại đặt giữ mẫu để xem hoặc hủy phiếu.',
      );
    }

    throw new ApiDomainException(
      HttpStatus.FORBIDDEN,
      ErrorCode.FORBIDDEN,
      'Thông tin xác thực hoặc số điện thoại không khớp với chủ sở hữu phiếu giữ mẫu.',
    );
  }

  async createInStoreReservation(
    rawInput: unknown,
    trace?: TraceContext,
  ): Promise<InStoreReservationResponse> {
    const parsed = parseWithZod(CreateReservationInputSchema, rawInput);
    const effectiveTrace: TraceContext = trace ?? {
      correlationId: crypto.randomUUID(),
    };
    const normalizedPhoneForLock =
      normalizePhoneForCompare(parsed.customerPhone) || parsed.customerPhone.trim();
    const phoneHashForLock = this.computePhoneHash(normalizedPhoneForLock);

    if (this.db.mode === 'postgres') {
      return this.createInStoreReservationSerialized(
        parsed,
        effectiveTrace,
        normalizedPhoneForLock,
        phoneHashForLock,
      );
    }

    // shortcut: PGlite single-process dev fallback, PostgreSQL uses pg_advisory_xact_lock
    return this.withPhoneHashMutex(phoneHashForLock, () =>
      this.createInStoreReservationSerialized(
        parsed,
        effectiveTrace,
        normalizedPhoneForLock,
        phoneHashForLock,
      ),
    );
  }

  private async createInStoreReservationSerialized(
    parsed: z.infer<typeof CreateReservationInputSchema>,
    effectiveTrace: TraceContext,
    normalizedPhone: string,
    phoneHash: string,
  ): Promise<InStoreReservationResponse> {
    const now = this.nowFn();

    // Idempotent replay check before anti-hoard / stock hold
    if (parsed.idempotencyKey) {
      const existing = await this.findReservationByIdempotencyKey(parsed.idempotencyKey);
      if (existing) {
        return existing;
      }
    }

    // Aggregate quantities per SKU while preserving isFlashSale flag
    const aggregatedMap = new Map<
      string,
      { skuId: string; qty: number; isFlashSale: boolean }
    >();
    let rawLineCount = 0;
    let totalQty = 0;

    for (const rawItem of parsed.items) {
      rawLineCount += 1;
      const qty = rawItem.qty ?? rawItem.quantity ?? 1;
      totalQty += qty;
      const key = rawItem.skuId.trim();
      const prev = aggregatedMap.get(key);
      if (prev) {
        prev.qty += qty;
        prev.isFlashSale = prev.isFlashSale || rawItem.isFlashSale === true;
      } else {
        aggregatedMap.set(key, {
          skuId: key,
          qty,
          isFlashSale: rawItem.isFlashSale === true,
        });
      }
    }

    const aggregatedItems = Array.from(aggregatedMap.values());

    // ------------------------------------------------------------------------
    // Anti-Hoarding Rule 1: maxSkusPerHold (<= 3 total SKU lines/qty)
    // ------------------------------------------------------------------------
    if (
      rawLineCount > this.policy.maxSkusPerHold ||
      aggregatedItems.length > this.policy.maxSkusPerHold ||
      totalQty > this.policy.maxSkusPerHold
    ) {
      throw new InStoreReservationAntiHoardException(
        HttpStatus.BAD_REQUEST,
        InStoreReservationErrorCode.MAX_SKUS_PER_HOLD_EXCEEDED,
        `Mỗi phiếu giữ mẫu tại showroom chỉ cho phép tối đa ${this.policy.maxSkusPerHold} sản phẩm/SKU.`,
        {
          requestedLineCount: rawLineCount,
          requestedTotalQty: totalQty,
          maxSkusPerHold: this.policy.maxSkusPerHold,
        },
      );
    }

    // ------------------------------------------------------------------------
    // Anti-Hoarding Rule 2: blockFlashSale (rejects any Flash Sale item)
    // ------------------------------------------------------------------------
    if (this.policy.blockFlashSale) {
      const explicitFlashSkuIds = aggregatedItems
        .filter((item) => item.isFlashSale)
        .map((item) => item.skuId);

      let activeFlashSkuIds = new Set<string>(explicitFlashSkuIds);
      if (activeFlashSkuIds.size === 0) {
        const externalFlashSkuIds = await this.resolveActiveFlashSaleSkuIds(
          aggregatedItems.map((item) => item.skuId),
          effectiveTrace,
        );
        activeFlashSkuIds = new Set(
          aggregatedItems
            .map((item) => item.skuId)
            .filter((skuId) => externalFlashSkuIds.has(skuId)),
        );
      }

      if (activeFlashSkuIds.size > 0) {
        throw new InStoreReservationAntiHoardException(
          HttpStatus.CONFLICT,
          InStoreReservationErrorCode.FLASH_SALE_BLOCKED,
          'Sản phẩm đang chạy Flash Sale không hỗ trợ đặt giữ mẫu 0₫ tại showroom.',
          {
            blockedSkuIds: Array.from(activeFlashSkuIds),
          },
        );
      }
    }

    const userId = parsed.userId ?? null;

    // ------------------------------------------------------------------------
    // Anti-Hoarding Rule 3: noShowBlockDays (rejects active temporary block)
    // ------------------------------------------------------------------------
    const strikeRes = await this.db.query<StrikeRow>(
      `SELECT phone_hash, user_id, no_show_timestamps_jsonb, no_show_count_30d, blocked_until
       FROM in_store_reservation_strikes
       WHERE phone_hash = $1
          OR ($2::uuid IS NOT NULL AND user_id = $2::uuid)
       ORDER BY blocked_until DESC NULLS LAST
       LIMIT 1`,
      [phoneHash, userId],
    );

    const strike = strikeRes.rows[0];
    if (strike?.blocked_until) {
      const blockedUntilIso = toIsoString(strike.blocked_until);
      const blockedUntilMs = blockedUntilIso ? Date.parse(blockedUntilIso) : NaN;
      if (Number.isFinite(blockedUntilMs) && blockedUntilMs > now.getTime()) {
        throw new InStoreReservationAntiHoardException(
          HttpStatus.FORBIDDEN,
          InStoreReservationErrorCode.NO_SHOW_TEMP_BLOCKED,
          `Tài khoản/SĐT tạm thời bị khóa đặt giữ mẫu 0₫ trong ${this.policy.noShowBlockDays} ngày do không đến nhận hàng quá số lần quy định.`,
          {
            blockedUntil: blockedUntilIso,
            noShowCount30d: Number(strike.no_show_count_30d) || 0,
            noShowBlockDays: this.policy.noShowBlockDays,
          },
        );
      }
    }

    // ------------------------------------------------------------------------
    // Anti-Hoarding Rule 4: maxActiveHoldsPerPhone (< 2 open HOLDING holds)
    // ------------------------------------------------------------------------
    const activeHoldsRes = await this.db.query<{ active_count: number | string }>(
      `SELECT COUNT(*)::int AS active_count
       FROM orders
       WHERE payment_method = $1
         AND reservation_status = $2
         AND (
           reservation_phone_hash = $3
           OR ($4::uuid IS NOT NULL AND user_id = $4::uuid)
         )`,
      [
        IN_STORE_RESERVATION_PAYMENT_METHOD,
        InStoreReservationStatus.HOLDING,
        phoneHash,
        userId,
      ],
    );

    const activeHoldCount = Number(activeHoldsRes.rows[0]?.active_count ?? 0) || 0;
    if (activeHoldCount >= this.policy.maxActiveHoldsPerPhone) {
      throw new InStoreReservationAntiHoardException(
        HttpStatus.CONFLICT,
        InStoreReservationErrorCode.MAX_ACTIVE_HOLDS_EXCEEDED,
        `Mỗi số điện thoại chỉ được giữ tối đa ${this.policy.maxActiveHoldsPerPhone} phiếu giữ mẫu đang mở cùng lúc.`,
        {
          activeHoldCount,
          maxActiveHoldsPerPhone: this.policy.maxActiveHoldsPerPhone,
        },
      );
    }

    // ------------------------------------------------------------------------
    // Resolve authoritative server-side SKU prices (ZERO client prices trusted)
    // ------------------------------------------------------------------------
    const skuCatalogMap = await this.resolveCatalogSkus(
      aggregatedItems.map((item) => item.skuId),
      effectiveTrace,
    );

    const resolvedItems = aggregatedItems.map((item) => {
      const snap = skuCatalogMap.get(item.skuId);
      const skuUuid = toDeterministicUuid(snap?.skuId ?? item.skuId, 'sku');
      const productUuid = toDeterministicUuid(
        snap?.productId ?? `product:${item.skuId}`,
        'product',
      );
      const variantUuid = toDeterministicUuid(
        snap?.variantId ?? `variant:${item.skuId}`,
        'variant',
      );
      const unitPriceVnd = Math.max(0, Math.round(snap?.unitPriceVnd ?? 0));
      return {
        rawSkuId: item.skuId,
        skuId: skuUuid,
        productId: productUuid,
        variantId: variantUuid,
        skuCode: snap?.skuCode ?? item.skuId.slice(0, 64),
        productName: snap?.productName ?? 'Thiết kế TryVibe Showroom',
        colorName: snap?.colorName ?? 'Mặc định',
        sizeCode: snap?.sizeCode ?? 'M',
        imageUrl: snap?.imageUrl ?? null,
        unitPriceVnd,
        qty: item.qty,
      };
    });

    const estimatedTotalVnd = resolvedItems.reduce(
      (sum, item) => sum + item.unitPriceVnd * item.qty,
      0,
    );

    // Compute clamped hold duration (1..maxHoldHours, default 1..48)
    const rawHoldHours =
      parsed.holdHours !== undefined && Number.isFinite(parsed.holdHours)
        ? Math.trunc(parsed.holdHours)
        : this.policy.defaultHoldHours;
    const holdHours = Math.min(this.policy.maxHoldHours, Math.max(1, rawHoldHours));
    const reservationExpiresAt = new Date(now.getTime() + holdHours * 3_600_000);

    const reservationChannel = normalizeO2OInteractionChannel(
      parsed.reservationChannel,
      O2OInteractionChannel.WEB_STOREFRONT,
    );
    const orderChannel = mapReservationChannelToOrderChannel(reservationChannel);
    const orderId = crypto.randomUUID();
    const orderCode = generateReservationOrderCode(now);
    const reservationRef = orderCode;
    const effectiveIdempotencyKey =
      parsed.idempotencyKey?.trim() || `in-store-rsv:${orderId}`;
    const stockItems: ShowroomHoldStockItem[] = resolvedItems.map((item) => ({
      skuId: item.rawSkuId,
      quantity: item.qty,
    }));

    // ------------------------------------------------------------------------
    // Anti-Hoarding Rule 5: Branch stock available_qty >= minBranchAvailableQty
    // enforced atomically via showroomStockClient.holdShowroomStock()
    // ------------------------------------------------------------------------
    let holdResult: ShowroomHoldStockResult;
    try {
      holdResult = await this.showroomStockClient.holdShowroomStock({
        warehouseId: parsed.pickupWarehouseId,
        items: stockItems,
        minBranchAvailableQty: this.policy.minBranchAvailableQty,
        reservationRef,
        correlationId: effectiveTrace.correlationId,
        traceparent: effectiveTrace.traceparent,
      });
    } catch (error: unknown) {
      if (error instanceof InStoreReservationAntiHoardException) {
        throw error;
      }
      if (this.isLowStockException(error)) {
        const message =
          error instanceof Error && error.message
            ? error.message
            : `Chi nhánh hiện còn ít hơn ${this.policy.minBranchAvailableQty} sản phẩm khả dụng, không thể giữ mẫu 0₫.`;
        throw new InStoreReservationAntiHoardException(
          HttpStatus.CONFLICT,
          InStoreReservationErrorCode.LOW_STOCK_HOLD_BLOCKED,
          message,
          {
            minBranchAvailableQty: this.policy.minBranchAvailableQty,
            contractViolationCode:
              InStoreReservationAntiHoardViolationCode.BRANCH_LOW_STOCK_BELOW_THRESHOLD,
            pickupWarehouseId: parsed.pickupWarehouseId,
          },
        );
      }
      throw error;
    }

    if (!holdResult.held) {
      throw new InStoreReservationAntiHoardException(
        HttpStatus.CONFLICT,
        InStoreReservationErrorCode.LOW_STOCK_HOLD_BLOCKED,
        holdResult.message ||
          `Chi nhánh hiện còn ít hơn ${this.policy.minBranchAvailableQty} sản phẩm khả dụng, không thể giữ mẫu 0₫.`,
        {
          minBranchAvailableQty: this.policy.minBranchAvailableQty,
          contractViolationCode:
            InStoreReservationAntiHoardViolationCode.BRANCH_LOW_STOCK_BELOW_THRESHOLD,
          pickupWarehouseId: parsed.pickupWarehouseId,
          ...(holdResult.details ?? {}),
        },
      );
    }

    // Resolve showroom display metadata cleanly
    const showroomMeta = await this.resolveShowroomInfo(
      parsed.pickupWarehouseId,
      effectiveTrace,
    );
    const pickupWarehouseCode =
      holdResult.warehouseCode ||
      parsed.pickupWarehouseCode ||
      showroomMeta?.warehouseCode ||
      `SR-${parsed.pickupWarehouseId.slice(0, 8).toUpperCase()}`;
    const pickupWarehouseName =
      holdResult.warehouseName ||
      parsed.pickupWarehouseName ||
      showroomMeta?.warehouseName ||
      `Showroom TryVibe (${pickupWarehouseCode})`;
    const pickupAddressVi =
      holdResult.streetAddress ??
      parsed.pickupAddressVi ??
      showroomMeta?.streetAddress ??
      null;
    const googleMapsUrl =
      sanitizeSafeHttpUrl(holdResult.googleMapsUrl) ??
      sanitizeSafeHttpUrl(parsed.googleMapsUrl) ??
      sanitizeSafeHttpUrl(showroomMeta?.googleMapsUrl) ??
      null;

    const maskedCustomerPhone = maskPhoneNumber(normalizedPhone) ?? '***';
    const lookupUrl = `/tra-cuu-don-hang?code=${encodeURIComponent(orderCode)}`;
    const qrPayload = `TRYVIBE:RSV:${orderCode}:${pickupWarehouseCode}`;
    const createdAtIso = now.toISOString();

    const reservationMeta: ReservationMetaStored = {
      holdHours,
      pickupWarehouseCode,
      pickupWarehouseName,
      pickupAddressVi,
      googleMapsUrl,
      sourceSessionId: parsed.sourceSessionId ?? null,
      externalThreadId: parsed.externalThreadId ?? null,
      externalSenderId: parsed.externalSenderId ?? null,
      lookupUrl,
      qrPayload,
      checkedInAt: null,
      checkedInBy: null,
      releasedAt: null,
      releaseReason: null,
    };

    const shippingAddressSnapshot = {
      recipientName: parsed.customerName,
      phone: normalizedPhone,
      provinceName: 'Showroom TryVibe',
      districtName: pickupWarehouseName.slice(0, 120),
      wardName: pickupWarehouseCode.slice(0, 120),
      streetLine: (pickupAddressVi || pickupWarehouseName).slice(0, 255),
    };

    const itemSummaries: InStoreReservationItemSummary[] = resolvedItems.map((item) => ({
      skuId: item.skuId,
      skuCode: item.skuCode,
      productId: item.productId,
      productName: item.productName,
      colorName: item.colorName,
      sizeCode: item.sizeCode,
      imageUrl: item.imageUrl,
      qty: item.qty,
      unitPriceVnd: item.unitPriceVnd,
    }));

    const outboxPayload: Record<string, unknown> = {
      orderId,
      orderCode,
      reservationId: reservationRef,
      paymentMethod: IN_STORE_RESERVATION_PAYMENT_METHOD,
      depositRequiredVnd: 0,
      estimatedTotalVnd,
      reservationStatus: InStoreReservationStatus.HOLDING,
      reservationChannel,
      pickupWarehouseId: parsed.pickupWarehouseId,
      pickupWarehouseCode,
      pickupWarehouseName,
      pickupAddressVi,
      googleMapsUrl,
      customerName: parsed.customerName,
      maskedCustomerPhone,
      phoneHash,
      sourceSessionId: parsed.sourceSessionId ?? null,
      externalThreadId: parsed.externalThreadId ?? null,
      externalSenderId: parsed.externalSenderId ?? null,
      holdHours,
      reservationExpiresAt: reservationExpiresAt.toISOString(),
      lookupUrl,
      qrPayload,
      items: itemSummaries,
      createdAt: createdAtIso,
    };

    // ------------------------------------------------------------------------
    // Transactional DB insert (orders + order_items + outbox_events)
    // Serialized via PG advisory lock + in-TX anti-hoard re-count (SEC-COM-10).
    // Compensates by releasing held showroom stock if DB write or cap check fails!
    // ------------------------------------------------------------------------
    try {
      await this.db.transaction(async (tx) => {
        const advisoryLockInput = `rsv-lock:${phoneHash}`;
        if (this.db.mode === 'postgres') {
          await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [advisoryLockInput]);
        } else {
          // shortcut: PGlite single-process dev fallback, PostgreSQL uses pg_advisory_xact_lock
          try {
            await tx.query('SAVEPOINT sp_rsv_advisory_lock');
            await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [advisoryLockInput]);
            await tx.query('RELEASE SAVEPOINT sp_rsv_advisory_lock');
          } catch (lockErr: unknown) {
            await tx.query('ROLLBACK TO SAVEPOINT sp_rsv_advisory_lock').catch(() => undefined);
            if (!isUndefinedFunctionPgError(lockErr)) {
              throw lockErr;
            }
          }
        }

        const txActiveHoldsRes = await tx.query<{ active_count: number | string }>(
          `SELECT COUNT(*)::int AS active_count
           FROM orders
           WHERE payment_method = $1
             AND reservation_status = $2
             AND (
               reservation_phone_hash = $3
               OR ($4::uuid IS NOT NULL AND user_id = $4::uuid)
             )`,
          [
            IN_STORE_RESERVATION_PAYMENT_METHOD,
            InStoreReservationStatus.HOLDING,
            phoneHash,
            userId,
          ],
        );
        const txActiveCount = Number(txActiveHoldsRes.rows[0]?.active_count ?? 0) || 0;
        if (txActiveCount >= this.policy.maxActiveHoldsPerPhone) {
          throw new InStoreReservationAntiHoardException(
            HttpStatus.CONFLICT,
            InStoreReservationErrorCode.MAX_ACTIVE_HOLDS_EXCEEDED,
            `Mỗi số điện thoại chỉ được giữ tối đa ${this.policy.maxActiveHoldsPerPhone} phiếu giữ mẫu đang mở cùng lúc.`,
            {
              activeHoldCount: txActiveCount,
              maxActiveHoldsPerPhone: this.policy.maxActiveHoldsPerPhone,
            },
          );
        }

        await tx.query(
          `INSERT INTO orders (
             id, order_code, idempotency_key, user_id, guest_session_id,
             customer_email, customer_phone, status, order_channel,
             subtotal_vnd, combo_discount_vnd, voucher_discount_vnd,
             packaging_fee_vnd, shipping_fee_vnd, deposit_required_vnd, grand_total_vnd,
             payment_method, shipping_method, shipping_address_jsonb,
             reservation_id, reservation_expires_at,
             pickup_warehouse_id, reservation_channel, reservation_status, reservation_phone_hash,
             internal_note, external_metadata_jsonb, created_at, updated_at
           )
           VALUES (
             $1::uuid, $2, $3, $4::uuid, $5,
             $6, $7, $8, $9,
             $10, 0, 0,
             0, 0, 0, $11,
             $12, $13, $14::jsonb,
             $15, $16::timestamptz,
             $17::uuid, $18, $19, $20,
             $21, $22::jsonb, $23::timestamptz, $23::timestamptz
           )`,
          [
            orderId,
            orderCode,
            effectiveIdempotencyKey,
            userId,
            parsed.sourceSessionId ?? null,
            parsed.customerEmail ?? null,
            normalizedPhone,
            OrderStatus.CONFIRMED,
            orderChannel,
            estimatedTotalVnd,
            estimatedTotalVnd,
            IN_STORE_RESERVATION_PAYMENT_METHOD,
            ShippingMethod.PICKUP,
            JSON.stringify(shippingAddressSnapshot),
            reservationRef,
            reservationExpiresAt.toISOString(),
            parsed.pickupWarehouseId,
            reservationChannel,
            InStoreReservationStatus.HOLDING,
            phoneHash,
            parsed.customerNote ?? null,
            JSON.stringify({ reservationMeta }),
            createdAtIso,
          ],
        );

        for (const item of resolvedItems) {
          await tx.query(
            `INSERT INTO order_items (
               id, order_id, product_id, variant_id, sku_id,
               sku_code, product_name, color_name, size_code, image_url,
               unit_price_vnd, allocated_discount_vnd, net_refundable_unit_vnd,
               qty, assigned_warehouse_code
             )
             VALUES (
               $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid,
               $6, $7, $8, $9, $10,
               $11, 0, $11,
               $12, $13
             )`,
            [
              crypto.randomUUID(),
              orderId,
              item.productId,
              item.variantId,
              item.skuId,
              item.skuCode,
              item.productName,
              item.colorName,
              item.sizeCode,
              item.imageUrl,
              item.unitPriceVnd,
              item.qty,
              pickupWarehouseCode,
            ],
          );
        }

        await insertOutboxEvent(tx, {
          aggregateType: 'order',
          aggregateId: orderId,
          eventType: V10_OUTBOX_EVENT_NAMES.ORDER_RESERVED_IN_STORE,
          routingKey: V10_OUTBOX_EVENT_NAMES.ORDER_RESERVED_IN_STORE,
          correlationId: effectiveTrace.correlationId,
          traceparent: effectiveTrace.traceparent ?? null,
          payload: outboxPayload,
        });
      });
    } catch (dbError: unknown) {
      this.logger.error(
        {
          err: dbError instanceof Error ? dbError.message : String(dbError),
          orderId,
          orderCode,
          pickupWarehouseId: parsed.pickupWarehouseId,
          correlationId: effectiveTrace.correlationId,
        },
        'In-store reservation DB transaction failed after stock hold; compensating stock release',
      );
      try {
        await this.showroomStockClient.releaseShowroomStock({
          warehouseId: parsed.pickupWarehouseId,
          items: stockItems,
          reservationRef,
          reason: 'COMPENSATION_DB_INSERT_FAILED',
          correlationId: effectiveTrace.correlationId,
          traceparent: effectiveTrace.traceparent,
        });
      } catch (compensationError: unknown) {
        this.logger.error(
          {
            err:
              compensationError instanceof Error
                ? compensationError.message
                : String(compensationError),
            orderId,
            orderCode,
            reservationRef,
          },
          'CRITICAL: Compensation releaseShowroomStock failed after DB error',
        );
      }
      throw dbError;
    }

    this.rabbitmq?.notifyOutboxNewEvent();

    return {
      orderId,
      orderCode,
      reservationId: reservationRef,
      paymentMethod: IN_STORE_RESERVATION_PAYMENT_METHOD,
      depositRequiredVnd: 0,
      estimatedTotalVnd,
      reservationStatus: InStoreReservationStatus.HOLDING,
      reservationChannel,
      pickupWarehouseId: parsed.pickupWarehouseId,
      pickupWarehouseCode,
      pickupWarehouseName,
      pickupAddressVi,
      googleMapsUrl,
      maskedCustomerPhone,
      customerName: parsed.customerName,
      items: itemSummaries,
      holdHours,
      reservationExpiresAt: reservationExpiresAt.toISOString(),
      lookupUrl,
      qrPayload,
      checkedInAt: null,
      releasedAt: null,
      createdAt: createdAtIso,
    };
  }

  async getReservationByOrderCode(
    orderCode: string,
    actor?: ReservationLookupActor,
  ): Promise<InStoreReservationResponse> {
    const cleanCode = orderCode.trim().toUpperCase();
    if (!cleanCode) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Mã phiếu giữ mẫu không hợp lệ.',
      );
    }

    const compact = cleanCode.replace(/[^A-Z0-9]/g, '');
    const orderRes = await this.db.query<ReservationOrderRow>(
      `SELECT *
       FROM orders
       WHERE payment_method = $1
         AND (
           UPPER(order_code) = $2
           OR UPPER(REPLACE(order_code, '-', '')) = $3
         )
       LIMIT 1`,
      [IN_STORE_RESERVATION_PAYMENT_METHOD, cleanCode, compact],
    );

    const row = orderRes.rows[0];
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.RESERVATION_NOT_FOUND,
        `Không tìm thấy phiếu giữ mẫu với mã ${cleanCode}.`,
      );
    }

    this.assertReservationOwnership(row, actor);

    const itemsRes = await this.db.query<ReservationOrderItemRow>(
      `SELECT * FROM order_items WHERE order_id = $1::uuid ORDER BY id ASC`,
      [row.id],
    );

    return this.mapRowToResponse(row, itemsRes.rows);
  }

  async listReservations(
    query: ListInStoreReservationsQuery = {},
  ): Promise<ListInStoreReservationsResult> {
    const page = Math.max(1, Math.trunc(Number(query.page ?? 1) || 1));
    const limit = Math.min(100, Math.max(1, Math.trunc(Number(query.limit ?? 20) || 20)));
    const offset = (page - 1) * limit;

    const whereClauses: string[] = [
      `payment_method = $1`,
      `reservation_status IS NOT NULL`,
    ];
    const params: unknown[] = [IN_STORE_RESERVATION_PAYMENT_METHOD];

    if (query.status && query.status.trim().length > 0) {
      const normalizedStatus = query.status.trim().toUpperCase();
      const parsedStatus = InStoreReservationStatusSchema.safeParse(normalizedStatus);
      if (!parsedStatus.success) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          `Trạng thái giữ mẫu không hợp lệ: ${query.status}.`,
        );
      }
      params.push(parsedStatus.data);
      whereClauses.push(`reservation_status = $${params.length}`);
    }

    if (query.pickupWarehouseId && query.pickupWarehouseId.trim().length > 0) {
      const whId = query.pickupWarehouseId.trim();
      if (!UUID_REGEX.test(whId)) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'pickupWarehouseId phải là UUID hợp lệ.',
        );
      }
      params.push(whId.toLowerCase());
      whereClauses.push(`pickup_warehouse_id = $${params.length}::uuid`);
    }

    if (query.reservationChannel && query.reservationChannel.trim().length > 0) {
      const normalizedChannel = normalizeO2OInteractionChannel(
        query.reservationChannel,
        O2OInteractionChannel.WEB_STOREFRONT,
      );
      params.push(normalizedChannel);
      whereClauses.push(`reservation_channel = $${params.length}`);
    }

    if (query.search && query.search.trim().length > 0) {
      const pattern = `%${query.search.trim()}%`;
      params.push(pattern);
      const idx = params.length;
      whereClauses.push(
        `(order_code ILIKE $${idx} OR COALESCE(customer_phone, '') ILIKE $${idx} OR COALESCE(shipping_address_jsonb->>'recipientName', '') ILIKE $${idx} OR COALESCE(external_metadata_jsonb->'reservationMeta'->>'pickupWarehouseCode', '') ILIKE $${idx})`,
      );
    }

    const whereSql = whereClauses.join(' AND ');

    const countRes = await this.db.query<{ total: number | string }>(
      `SELECT COUNT(*)::int AS total FROM orders WHERE ${whereSql}`,
      params,
    );
    const total = Number(countRes.rows[0]?.total ?? 0) || 0;

    const dataParams = [...params, limit, offset];
    const rowsRes = await this.db.query<ReservationOrderRow>(
      `SELECT *
       FROM orders
       WHERE ${whereSql}
       ORDER BY created_at DESC
       LIMIT $${dataParams.length - 1}
       OFFSET $${dataParams.length}`,
      dataParams,
    );

    const orderIds = rowsRes.rows.map((r) => r.id);
    const itemsByOrderId = new Map<string, ReservationOrderItemRow[]>();
    if (orderIds.length > 0) {
      const itemsRes = await this.db.query<ReservationOrderItemRow>(
        `SELECT * FROM order_items WHERE order_id = ANY($1::uuid[]) ORDER BY id ASC`,
        [orderIds],
      );
      for (const item of itemsRes.rows) {
        const list = itemsByOrderId.get(item.order_id);
        if (list) {
          list.push(item);
        } else {
          itemsByOrderId.set(item.order_id, [item]);
        }
      }
    }

    const items = rowsRes.rows.map((row) =>
      this.mapRowToResponse(row, itemsByOrderId.get(row.id) ?? []),
    );

    return {
      items,
      total,
      page,
      limit,
      totalPages: total === 0 ? 0 : Math.ceil(total / limit),
    };
  }

  async checkInReservation(
    orderCode: string,
    staffActor: CheckInReservationActor = {},
  ): Promise<InStoreReservationResponse> {
    const cleanCode = orderCode.trim().toUpperCase();
    const nowIso = this.nowFn().toISOString();
    const checkedInBy =
      staffActor.staffEmail?.trim() || staffActor.staffId?.trim() || 'SHOWROOM_STAFF';

    const updated = await this.db.transaction(async (tx) => {
      const existingRes = await tx.query<ReservationOrderRow>(
        `SELECT *
         FROM orders
         WHERE payment_method = $1
           AND UPPER(order_code) = $2
         FOR UPDATE`,
        [IN_STORE_RESERVATION_PAYMENT_METHOD, cleanCode],
      );

      const row = existingRes.rows[0];
      if (!row) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.RESERVATION_NOT_FOUND,
          `Không tìm thấy phiếu giữ mẫu ${cleanCode}.`,
        );
      }

      if (row.reservation_status !== InStoreReservationStatus.HOLDING) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Phiếu giữ mẫu ${row.order_code} không ở trạng thái HOLDING (hiện tại: ${row.reservation_status}).`,
        );
      }

      const existingMeta = parseJsonObject(row.external_metadata_jsonb);
      const currentRsvMeta = parseJsonObject(existingMeta.reservationMeta);
      const nextMetadata = {
        ...existingMeta,
        reservationMeta: {
          ...currentRsvMeta,
          checkedInAt: nowIso,
          checkedInBy,
          ...(staffActor.note ? { checkInNote: staffActor.note.trim().slice(0, 300) } : {}),
        },
      };

      const updRes = await tx.query<ReservationOrderRow>(
        `UPDATE orders
         SET reservation_status = $2,
             external_metadata_jsonb = $3::jsonb,
             updated_at = $4::timestamptz
         WHERE id = $1::uuid
           AND reservation_status = $5
         RETURNING *`,
        [
          row.id,
          InStoreReservationStatus.CHECKED_IN,
          JSON.stringify(nextMetadata),
          nowIso,
          InStoreReservationStatus.HOLDING,
        ],
      );

      const updatedRow = updRes.rows[0];
      if (!updatedRow) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Phiếu giữ mẫu ${row.order_code} đã thay đổi trạng thái đồng thời.`,
        );
      }

      const itemsRes = await tx.query<ReservationOrderItemRow>(
        `SELECT * FROM order_items WHERE order_id = $1::uuid ORDER BY id ASC`,
        [updatedRow.id],
      );
      return this.mapRowToResponse(updatedRow, itemsRes.rows);
    });

    return updated;
  }

  async cancelReservation(
    orderCode: string,
    actor: CancelReservationActor = {},
    reason?: string | null,
    trace?: TraceContext,
  ): Promise<InStoreReservationResponse> {
    const cleanCode = orderCode.trim().toUpperCase();
    const effectiveTrace: TraceContext = trace ?? {
      correlationId: crypto.randomUUID(),
    };
    const nowIso = this.nowFn().toISOString();
    const cleanReason =
      (reason && reason.trim().slice(0, 300)) || 'CANCELLED_BY_CUSTOMER';
    const cancelledBy =
      actor.actorLabel?.trim() || actor.actorId?.trim() || 'CUSTOMER';

    const existingRes = await this.db.query<ReservationOrderRow>(
      `SELECT *
       FROM orders
       WHERE payment_method = $1
         AND UPPER(order_code) = $2
       LIMIT 1`,
      [IN_STORE_RESERVATION_PAYMENT_METHOD, cleanCode],
    );

    const row = existingRes.rows[0];
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.RESERVATION_NOT_FOUND,
        `Không tìm thấy phiếu giữ mẫu ${cleanCode}.`,
      );
    }

    if (
      row.reservation_status !== InStoreReservationStatus.HOLDING &&
      row.reservation_status !== InStoreReservationStatus.CHECKED_IN
    ) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Phiếu giữ mẫu ${row.order_code} không thể hủy vì đang ở trạng thái ${row.reservation_status}.`,
      );
    }

    // SEC-COM-04 / SEC-BFF-01: Fail-closed ownership proof (never skip when phone is omitted)
    this.assertReservationOwnership(row, actor);

    const itemsRes = await this.db.query<ReservationOrderItemRow>(
      `SELECT * FROM order_items WHERE order_id = $1::uuid ORDER BY id ASC`,
      [row.id],
    );

    if (row.pickup_warehouse_id && itemsRes.rows.length > 0) {
      await this.showroomStockClient.releaseShowroomStock({
        warehouseId: row.pickup_warehouse_id,
        items: itemsRes.rows.map((item) => ({
          skuId: item.sku_id,
          quantity: item.qty,
        })),
        reservationRef: row.reservation_id || row.order_code,
        reason: 'CANCELLED_BY_CUSTOMER',
        correlationId: effectiveTrace.correlationId,
        traceparent: effectiveTrace.traceparent,
      });
    }

    const existingMeta = parseJsonObject(row.external_metadata_jsonb);
    const currentRsvMeta = parseJsonObject(existingMeta.reservationMeta);
    const nextMetadata = {
      ...existingMeta,
      reservationMeta: {
        ...currentRsvMeta,
        releasedAt: nowIso,
        releaseReason: cleanReason,
      },
    };

    const updatedRow = await this.db.transaction(async (tx) => {
      const updRes = await tx.query<ReservationOrderRow>(
        `UPDATE orders
         SET reservation_status = $2,
             status = $3,
             cancelled_at = $4::timestamptz,
             cancel_reason = $5,
             cancelled_by = $6,
             external_metadata_jsonb = $7::jsonb,
             updated_at = $4::timestamptz
         WHERE id = $1::uuid
           AND reservation_status IN ($8, $9)
         RETURNING *`,
        [
          row.id,
          InStoreReservationStatus.CANCELLED_BY_CUSTOMER,
          OrderStatus.CANCELLED,
          nowIso,
          cleanReason,
          cancelledBy,
          JSON.stringify(nextMetadata),
          InStoreReservationStatus.HOLDING,
          InStoreReservationStatus.CHECKED_IN,
        ],
      );

      const saved = updRes.rows[0];
      if (!saved) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Phiếu giữ mẫu ${row.order_code} đã thay đổi trạng thái trước khi hủy.`,
        );
      }
      return saved;
    });

    return this.mapRowToResponse(updatedRow, itemsRes.rows);
  }

  async releaseReservation(
    orderCode: string,
    rawBody: unknown,
    actor: CancelReservationActor = {},
    trace?: TraceContext,
  ): Promise<InStoreReservationResponse> {
    const parsed = parseWithZod(ReleaseO2OReservationDtoSchema, rawBody ?? undefined);
    const reason =
      parsed?.reason?.trim() ||
      parsed?.note?.trim() ||
      'RELEASED_AT_SHOWROOM_COUNTER';
    return this.cancelReservation(
      orderCode,
      {
        ...actor,
        actorId: parsed?.actorId?.trim() || actor.actorId || null,
        actorLabel: parsed?.actorId?.trim() || actor.actorLabel || 'SHOWROOM_STAFF',
        portalScope: actor.portalScope ?? 'ADMIN_PORTAL',
      },
      reason,
      trace,
    );
  }

  async completePosReservation(
    orderCode: string,
    rawBody: unknown,
    actor: { actorId?: string | null; actorEmail?: string | null } = {},
    trace?: TraceContext,
  ): Promise<CompletePosReservationResult> {
    const parsed = parseWithZod(CompleteO2OReservationPosDtoSchema, rawBody);
    const cleanCode = orderCode.trim().toUpperCase();
    if (!cleanCode) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Mã phiếu giữ mẫu không hợp lệ.',
      );
    }
    const effectiveTrace: TraceContext = trace ?? {
      correlationId: crypto.randomUUID(),
    };
    const nowIso = this.nowFn().toISOString();
    const actorLabel =
      parsed.actorId?.trim() ||
      actor.actorEmail?.trim() ||
      actor.actorId?.trim() ||
      'SHOWROOM_POS_STAFF';

    const compact = cleanCode.replace(/[^A-Z0-9]/g, '');
    const existingRes = await this.db.query<ReservationOrderRow>(
      `SELECT *
       FROM orders
       WHERE UPPER(order_code) = $1
          OR UPPER(REPLACE(order_code, '-', '')) = $2
       LIMIT 1`,
      [cleanCode, compact],
    );

    const row = existingRes.rows[0];
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.RESERVATION_NOT_FOUND,
        `Không tìm thấy phiếu giữ mẫu ${cleanCode}.`,
      );
    }

    const existingMeta = parseJsonObject(row.external_metadata_jsonb);
    const currentRsvMeta = parseJsonObject(existingMeta.reservationMeta);
    if (
      row.status === OrderStatus.COMPLETED &&
      typeof currentRsvMeta.completedPosAt === 'string' &&
      row.payment_method === parsed.paymentMethod
    ) {
      const replayItemsRes = await this.db.query<ReservationOrderItemRow>(
        `SELECT * FROM order_items WHERE order_id = $1::uuid ORDER BY id ASC`,
        [row.id],
      );
      return this.buildCompletePosResult(row, replayItemsRes.rows, true);
    }

    if (
      row.payment_method !== IN_STORE_RESERVATION_PAYMENT_METHOD ||
      (row.reservation_status !== InStoreReservationStatus.HOLDING &&
        row.reservation_status !== InStoreReservationStatus.CHECKED_IN)
    ) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Phiếu giữ mẫu ${row.order_code} không ở trạng thái HOLDING hoặc CHECKED_IN để chốt bán POS (hiện tại: ${row.reservation_status ?? row.status}).`,
      );
    }

    const itemsRes = await this.db.query<ReservationOrderItemRow>(
      `SELECT * FROM order_items WHERE order_id = $1::uuid ORDER BY id ASC`,
      [row.id],
    );
    if (itemsRes.rows.length === 0) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Phiếu giữ mẫu ${row.order_code} không có sản phẩm nào để chốt bán POS.`,
      );
    }

    const pickupWarehouseCode =
      (typeof currentRsvMeta.pickupWarehouseCode === 'string' &&
        currentRsvMeta.pickupWarehouseCode.trim()) ||
      `SR-${(row.pickup_warehouse_id ?? '').slice(0, 8).toUpperCase()}`;

    let shipOutcome: ShowroomCommitAndShipResult | null = null;
    if (
      row.pickup_warehouse_id &&
      typeof this.showroomStockClient.commitAndShipShowroomStock === 'function'
    ) {
      shipOutcome = await this.showroomStockClient.commitAndShipShowroomStock({
        warehouseId: row.pickup_warehouse_id,
        orderId: row.id,
        orderCode: row.order_code,
        reservationRef: row.reservation_id || row.order_code,
        items: itemsRes.rows.map((it) => ({
          skuId: it.sku_id,
          quantity: Number(it.qty),
          orderItemId: it.id,
        })),
        actorId: actorLabel,
        note: parsed.note,
        idempotencyKey: `o2o-pos-ship:${row.id}`,
        correlationId: effectiveTrace.correlationId,
        traceparent: effectiveTrace.traceparent,
      });
    }

    const resolvedWhCode = shipOutcome?.warehouseCode || pickupWarehouseCode;
    const shipByItemId = new Map<string, OutboundShipItemResult>();
    const shipBySkuId = new Map<string, OutboundShipItemResult>();
    for (const sItem of shipOutcome?.items ?? []) {
      if (sItem.orderItemId) shipByItemId.set(sItem.orderItemId, sItem);
      if (sItem.skuId) shipBySkuId.set(sItem.skuId, sItem);
    }

    const grandTotalVnd = Math.max(0, Math.round(Number(row.grand_total_vnd) || 0));
    let paymentTxId = `o2o-pos-tx:${row.id}`;
    if (
      this.upstream &&
      (parsed.paymentMethod === PaymentMethod.CASH ||
        parsed.paymentMethod === PaymentMethod.POS_CARD)
    ) {
      try {
        const intent = await this.upstream.createPaymentIntent(
          {
            orderId: row.id,
            orderCode: row.order_code,
            provider: parsed.paymentMethod,
            amountVnd: grandTotalVnd,
            expiresAt: nowIso,
            customerEmail: row.customer_email,
            userId: row.user_id,
            idempotencyKey: `o2o-pos-pay:${row.id}`,
          },
          effectiveTrace,
        );
        if (intent.transactionId) {
          paymentTxId = intent.transactionId;
        }
      } catch (err: unknown) {
        this.logger.warn(
          { err: err instanceof Error ? err.message : String(err), orderCode: row.order_code },
          'Non-fatal createPaymentIntent fallback during O2O POS completion',
        );
      }
    }

    let receiptNumber: string | null = null;
    if (this.upstream && typeof this.upstream.issueSoftReceiptNonFatal === 'function') {
      const receiptRes = await this.upstream.issueSoftReceiptNonFatal(
        {
          orderId: row.id,
          orderCode: row.order_code,
          paymentTxId,
          amountVnd: grandTotalVnd,
          paymentMethod: parsed.paymentMethod,
          paidAt: nowIso,
          buyerEmail: row.customer_email,
        },
        effectiveTrace,
      );
      receiptNumber = receiptRes?.receiptNumber ?? null;
    }

    const nextMetadata = {
      ...existingMeta,
      hasSoftReceipt: true,
      ...(receiptNumber ? { receiptNumber } : {}),
      reservationMeta: {
        ...currentRsvMeta,
        pickupWarehouseCode: resolvedWhCode,
        completedPosAt: nowIso,
        completedPosBy: actorLabel,
        posPaymentMethod: parsed.paymentMethod,
        ...(parsed.note ? { posNote: parsed.note.trim() } : {}),
      },
    };

    const { savedOrder, savedItems } = await this.db.transaction(async (tx) => {
      const updRes = await tx.query<ReservationOrderRow>(
        `UPDATE orders
         SET status = $2,
             payment_method = $3,
             order_channel = $4,
             shipping_method = $5,
             reservation_status = NULL,
             paid_at = COALESCE(paid_at, $6::timestamptz),
             delivered_at = COALESCE(delivered_at, $6::timestamptz),
             completed_at = COALESCE(completed_at, $6::timestamptz),
             completed_by = $7,
             internal_note = COALESCE($8, internal_note),
             external_metadata_jsonb = $9::jsonb,
             updated_at = $6::timestamptz
         WHERE id = $1::uuid
           AND reservation_status IN ($10, $11)
         RETURNING *`,
        [
          row.id,
          OrderStatus.COMPLETED,
          parsed.paymentMethod,
          OrderChannel.SHOWROOM_POS,
          ShippingMethod.PICKUP,
          nowIso,
          actorLabel,
          parsed.note?.trim() || null,
          JSON.stringify(nextMetadata),
          InStoreReservationStatus.HOLDING,
          InStoreReservationStatus.CHECKED_IN,
        ],
      );

      const saved = updRes.rows[0];
      if (!saved) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Phiếu giữ mẫu ${row.order_code} đã thay đổi trạng thái đồng thời trước khi chốt POS.`,
        );
      }

      for (const item of itemsRes.rows) {
        const snap = shipByItemId.get(item.id) ?? shipBySkuId.get(item.sku_id);
        const unitCost = snap ? Math.max(0, Math.round(snap.unitCostSnapshotVnd)) : null;
        const cogsTotal = snap
          ? Math.max(0, Math.round(snap.cogsTotalVnd ?? (unitCost ?? 0) * Number(item.qty)))
          : null;
        const batchCode = snap?.supplierBatchCode ?? item.supplier_batch_code ?? null;
        await tx.query(
          `UPDATE order_items
           SET assigned_warehouse_code = COALESCE($2, assigned_warehouse_code),
               supplier_batch_code = COALESCE($3, supplier_batch_code),
               unit_cost_snapshot_vnd = COALESCE($4::bigint, unit_cost_snapshot_vnd),
               cogs_total_vnd = COALESCE($5::bigint, cogs_total_vnd)
           WHERE id = $1::uuid`,
          [item.id, resolvedWhCode, batchCode, unitCost, cogsTotal],
        );
      }

      const existingShip = await tx.query<{ id: string }>(
        `SELECT id FROM shipments WHERE order_id = $1::uuid AND cancelled_at IS NULL LIMIT 1`,
        [row.id],
      );
      if (existingShip.rows.length === 0) {
        const trackingCode = `POS-${row.order_code.replace(/[^A-Z0-9]/gi, '').slice(-18)}`;
        await tx.query(
          `INSERT INTO shipments (
             id, order_id, warehouse_code, carrier, tracking_code,
             status, cod_collect_vnd, created_at, updated_at
           ) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, 0, $7::timestamptz, $7::timestamptz)`,
          [
            crypto.randomUUID(),
            row.id,
            resolvedWhCode,
            ShippingMethod.PICKUP,
            trackingCode,
            ShipmentStatus.DELIVERED,
            nowIso,
          ],
        );
      }

      await insertOutboxEvent(tx, {
        eventId: `order.completed:${row.id}`,
        aggregateType: 'order',
        aggregateId: row.id,
        eventType: 'order.completed',
        routingKey: 'order.completed',
        correlationId: effectiveTrace.correlationId,
        traceparent: effectiveTrace.traceparent ?? null,
        payload: {
          orderId: row.id,
          orderCode: row.order_code,
          channel: OrderChannel.SHOWROOM_POS,
          paymentMethod: parsed.paymentMethod,
          grandTotalVnd,
          completedBy: actorLabel,
          completedAt: nowIso,
          fromInStoreReservation: true,
        },
      });

      const freshItems = await tx.query<ReservationOrderItemRow>(
        `SELECT * FROM order_items WHERE order_id = $1::uuid ORDER BY id ASC`,
        [row.id],
      );
      return { savedOrder: saved, savedItems: freshItems.rows };
    });

    this.rabbitmq?.notifyOutboxNewEvent();
    return this.buildCompletePosResult(savedOrder, savedItems, false);
  }

  private buildCompletePosResult(
    row: ReservationOrderRow,
    itemRows: ReservationOrderItemRow[],
    idempotentReplay: boolean,
  ): CompletePosReservationResult {
    const extMeta = parseJsonObject(row.external_metadata_jsonb);
    const rsvMeta = parseJsonObject(extMeta.reservationMeta);
    const pickupWarehouseId = row.pickup_warehouse_id ?? '';
    const pickupWarehouseCode =
      (typeof rsvMeta.pickupWarehouseCode === 'string' &&
        rsvMeta.pickupWarehouseCode.trim()) ||
      `SR-${pickupWarehouseId.slice(0, 8).toUpperCase()}`;
    const paidAt = toIsoString(row.paid_at) ?? new Date().toISOString();
    const completedAt = toIsoString(row.completed_at) ?? paidAt;
    const completedBy =
      row.completed_by ??
      (typeof rsvMeta.completedPosBy === 'string' ? rsvMeta.completedPosBy : 'SHOWROOM_POS_STAFF');
    const receiptNumber =
      typeof extMeta.receiptNumber === 'string' && extMeta.receiptNumber.trim()
        ? extMeta.receiptNumber.trim()
        : null;

    let totalCogsVnd = 0;
    const items = itemRows.map((item) => {
      const unitCostSnapshotVnd =
        item.unit_cost_snapshot_vnd !== null && item.unit_cost_snapshot_vnd !== undefined
          ? Number(item.unit_cost_snapshot_vnd)
          : null;
      const cogsTotalVnd =
        item.cogs_total_vnd !== null && item.cogs_total_vnd !== undefined
          ? Number(item.cogs_total_vnd)
          : null;
      if (cogsTotalVnd !== null) {
        totalCogsVnd += cogsTotalVnd;
      }
      return {
        orderItemId: item.id,
        skuId: item.sku_id,
        skuCode: item.sku_code,
        productId: item.product_id,
        productName: item.product_name,
        colorName: item.color_name,
        sizeCode: item.size_code,
        imageUrl: item.image_url ?? null,
        qty: Number(item.qty),
        unitPriceVnd: Math.max(0, Math.round(Number(item.unit_price_vnd) || 0)),
        supplierBatchCode: item.supplier_batch_code ?? null,
        unitCostSnapshotVnd,
        cogsTotalVnd,
      };
    });

    return {
      orderId: row.id,
      orderCode: row.order_code,
      status: OrderStatus.COMPLETED,
      orderChannel: OrderChannel.SHOWROOM_POS,
      paymentMethod: row.payment_method as O2OPosPaymentMethod,
      grandTotalVnd: Math.max(0, Math.round(Number(row.grand_total_vnd) || 0)),
      paidAt,
      completedAt,
      completedBy,
      pickupWarehouseId,
      pickupWarehouseCode,
      hasSoftReceipt: Boolean(extMeta.hasSoftReceipt ?? true),
      receiptNumber,
      totalCogsVnd,
      idempotentReplay,
      items,
    };
  }

  async releaseExpiredReservations(
    now?: Date,
    trace?: TraceContext,
  ): Promise<ReleaseExpiredReservationsResult> {
    const effectiveNow = now ?? this.nowFn();
    const nowIso = effectiveNow.toISOString();
    const effectiveTrace: TraceContext = trace ?? {
      correlationId: `rsv-expiry:${effectiveNow.getTime()}`,
    };

    const expiredOrdersRes = await this.db.query<ReservationOrderRow>(
      `SELECT *
       FROM orders
       WHERE payment_method = $1
         AND reservation_status = $2
         AND reservation_expires_at IS NOT NULL
         AND reservation_expires_at <= $3::timestamptz
       ORDER BY reservation_expires_at ASC
       LIMIT 100`,
      [
        IN_STORE_RESERVATION_PAYMENT_METHOD,
        InStoreReservationStatus.HOLDING,
        nowIso,
      ],
    );

    const expiredOrderCodes: string[] = [];
    const newlyBlockedPhoneHashes: string[] = [];
    const failedOrderCodes: string[] = [];

    for (const order of expiredOrdersRes.rows) {
      try {
        const itemsRes = await this.db.query<ReservationOrderItemRow>(
          `SELECT * FROM order_items WHERE order_id = $1::uuid ORDER BY id ASC`,
          [order.id],
        );

        if (order.pickup_warehouse_id && itemsRes.rows.length > 0) {
          await this.showroomStockClient.releaseShowroomStock({
            warehouseId: order.pickup_warehouse_id,
            items: itemsRes.rows.map((item) => ({
              skuId: item.sku_id,
              quantity: item.qty,
            })),
            reservationRef: order.reservation_id || order.order_code,
            reason: 'EXPIRED_RELEASED',
            correlationId: effectiveTrace.correlationId,
            traceparent: effectiveTrace.traceparent,
          });
        }

        const existingMeta = parseJsonObject(order.external_metadata_jsonb);
        const currentRsvMeta = parseJsonObject(existingMeta.reservationMeta);
        const nextMetadata = {
          ...existingMeta,
          reservationMeta: {
            ...currentRsvMeta,
            releasedAt: nowIso,
            releaseReason: 'EXPIRED_RELEASED',
          },
        };

        const sweepOutcome = await this.db.transaction(async (tx) => {
          const updRes = await tx.query<{ id: string; order_code: string }>(
            `UPDATE orders
             SET reservation_status = $2,
                 status = $3,
                 cancelled_at = $4::timestamptz,
                 cancel_reason = 'IN_STORE_RESERVATION_EXPIRED',
                 cancelled_by = 'SYSTEM:RESERVATION_EXPIRY_WORKER',
                 external_metadata_jsonb = $5::jsonb,
                 updated_at = $4::timestamptz
             WHERE id = $1::uuid
               AND reservation_status = $6
             RETURNING id, order_code`,
            [
              order.id,
              InStoreReservationStatus.EXPIRED_RELEASED,
              OrderStatus.CANCELLED,
              nowIso,
              JSON.stringify(nextMetadata),
              InStoreReservationStatus.HOLDING,
            ],
          );

          if (updRes.rows.length === 0) {
            return { transitioned: false, newlyBlockedHash: null as string | null };
          }

          const phoneHash =
            order.reservation_phone_hash ||
            (order.customer_phone ? this.computePhoneHash(order.customer_phone) : null);

          if (!phoneHash) {
            return { transitioned: true, newlyBlockedHash: null as string | null };
          }

          const strikeRes = await tx.query<StrikeRow>(
            `SELECT phone_hash, user_id, no_show_timestamps_jsonb, no_show_count_30d, blocked_until
             FROM in_store_reservation_strikes
             WHERE phone_hash = $1
             FOR UPDATE`,
            [phoneHash],
          );

          const existingStrike = strikeRes.rows[0];
          const existingTimestamps = parseTimestampArray(
            existingStrike?.no_show_timestamps_jsonb,
          );
          const windowCutoffMs =
            effectiveNow.getTime() - this.policy.noShowStrikeWindowDays * 86_400_000;

          const slidingTimestamps = existingTimestamps.filter(
            (ts) => Date.parse(ts) >= windowCutoffMs,
          );
          slidingTimestamps.push(nowIso);

          const noShowCount30d = slidingTimestamps.length;
          const existingBlockedIso = toIsoString(existingStrike?.blocked_until);
          const existingBlockedMs = existingBlockedIso
            ? Date.parse(existingBlockedIso)
            : NaN;

          let blockedUntilIso: string | null =
            Number.isFinite(existingBlockedMs) && existingBlockedMs > effectiveNow.getTime()
              ? existingBlockedIso
              : null;
          let newlyBlockedHash: string | null = null;

          if (noShowCount30d >= this.policy.noShowStrikeThreshold) {
            const candidateBlockedMs =
              effectiveNow.getTime() + this.policy.noShowBlockDays * 86_400_000;
            const finalBlockedMs = Number.isFinite(existingBlockedMs)
              ? Math.max(existingBlockedMs, candidateBlockedMs)
              : candidateBlockedMs;
            blockedUntilIso = new Date(finalBlockedMs).toISOString();
            newlyBlockedHash = phoneHash;
          }

          await tx.query(
            `INSERT INTO in_store_reservation_strikes (
               phone_hash, user_id, no_show_timestamps_jsonb, no_show_count_30d,
               blocked_until, created_at, updated_at
             )
             VALUES ($1, $2::uuid, $3::jsonb, $4, $5::timestamptz, $6::timestamptz, $6::timestamptz)
             ON CONFLICT (phone_hash) DO UPDATE
             SET user_id = COALESCE(EXCLUDED.user_id, in_store_reservation_strikes.user_id),
                 no_show_timestamps_jsonb = EXCLUDED.no_show_timestamps_jsonb,
                 no_show_count_30d = EXCLUDED.no_show_count_30d,
                 blocked_until = EXCLUDED.blocked_until,
                 updated_at = EXCLUDED.updated_at`,
            [
              phoneHash,
              order.user_id ?? null,
              JSON.stringify(slidingTimestamps),
              noShowCount30d,
              blockedUntilIso,
              nowIso,
            ],
          );

          return { transitioned: true, newlyBlockedHash };
        });

        if (sweepOutcome.transitioned) {
          expiredOrderCodes.push(order.order_code);
          if (sweepOutcome.newlyBlockedHash) {
            newlyBlockedPhoneHashes.push(sweepOutcome.newlyBlockedHash);
          }
        }
      } catch (error: unknown) {
        failedOrderCodes.push(order.order_code);
        this.logger.warn(
          {
            err: error instanceof Error ? error.message : String(error),
            orderCode: order.order_code,
            orderId: order.id,
          },
          'Failed to release expired in-store reservation during sweep; will retry next tick',
        );
      }
    }

    return {
      sweptAt: nowIso,
      expiredCount: expiredOrderCodes.length,
      expiredOrderCodes,
      newlyBlockedPhoneHashes,
      failedOrderCodes,
    };
  }

  private async findReservationByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<InStoreReservationResponse | null> {
    const res = await this.db.query<ReservationOrderRow>(
      `SELECT *
       FROM orders
       WHERE idempotency_key = $1
         AND payment_method = $2
       LIMIT 1`,
      [idempotencyKey, IN_STORE_RESERVATION_PAYMENT_METHOD],
    );
    const row = res.rows[0];
    if (!row) {
      return null;
    }
    const itemsRes = await this.db.query<ReservationOrderItemRow>(
      `SELECT * FROM order_items WHERE order_id = $1::uuid ORDER BY id ASC`,
      [row.id],
    );
    return this.mapRowToResponse(row, itemsRes.rows);
  }

  private async resolveCatalogSkus(
    skuIds: string[],
    trace: TraceContext,
  ): Promise<Map<string, ReservationCatalogSkuInfo>> {
    if (this.catalogSkuResolver) {
      return this.catalogSkuResolver(skuIds, trace);
    }
    const result = new Map<string, ReservationCatalogSkuInfo>();
    if (!this.upstream || skuIds.length === 0) {
      return result;
    }
    try {
      const snaps: Map<string, CatalogSkuSnapshot> = await this.upstream.fetchSkusSnapshot(
        { skuIds },
        trace,
      );
      for (const skuId of skuIds) {
        const snap = snaps.get(skuId);
        if (snap) {
          result.set(skuId, {
            skuId: snap.skuId,
            skuCode: snap.skuCode,
            productId: snap.productId,
            variantId: snap.variantId,
            productName: snap.productName,
            colorName: snap.colorName,
            sizeCode: snap.sizeCode,
            imageUrl: snap.imageUrl,
            unitPriceVnd: snap.effectivePriceVnd,
          });
        }
      }
    } catch (error: unknown) {
      this.logger.warn(
        {
          err: error instanceof Error ? error.message : String(error),
          correlationId: trace.correlationId,
        },
        'Catalog SKU snapshot unavailable during in-store reservation; falling back to minimal SKU info',
      );
    }
    return result;
  }

  private async resolveActiveFlashSaleSkuIds(
    skuIds: string[],
    trace: TraceContext,
  ): Promise<Set<string>> {
    if (this.flashSaleSkuResolver) {
      return this.flashSaleSkuResolver(skuIds, trace);
    }
    if (!this.upstream || skuIds.length === 0) {
      return new Set<string>();
    }
    const nowMs = this.nowFn().getTime();
    try {
      const activeItems =
        typeof this.upstream.fetchActiveFlashSalesStrict === 'function'
          ? await this.upstream.fetchActiveFlashSalesStrict(trace)
          : await this.upstream.fetchActiveFlashSalesNonFatal(trace);
      const skuSet = new Set(activeItems.map((item) => item.skuId));
      this.lastKnownFlashSaleSkuIds = skuSet;
      this.lastFlashSaleSyncMs = nowMs;
      return skuSet;
    } catch (error: unknown) {
      if (
        this.lastKnownFlashSaleSkuIds &&
        nowMs - this.lastFlashSaleSyncMs <= FLASH_SALE_CACHE_TTL_MS
      ) {
        this.logger.warn(
          {
            err: error instanceof Error ? error.message : String(error),
            correlationId: trace.correlationId,
          },
          'Flash-sale upstream check failed; using fresh cached flash-sale SKU set',
        );
        return this.lastKnownFlashSaleSkuIds;
      }
      this.logger.error(
        {
          err: error instanceof Error ? error.message : String(error),
          correlationId: trace.correlationId,
        },
        'Flash-sale upstream check failed with no fresh cache; failing closed on in-store hold',
      );
      throw new ApiDomainException(
        HttpStatus.SERVICE_UNAVAILABLE,
        ErrorCode.DEPENDENCY_UNAVAILABLE,
        'Không thể xác minh trạng thái Flash Sale tại thời điểm này. Vui lòng thử lại sau ít phút.',
      );
    }
  }

  private async resolveShowroomInfo(
    warehouseId: string,
    trace: TraceContext,
  ): Promise<ShowroomMetadataSnapshot | null> {
    if (this.showroomInfoResolver) {
      return this.showroomInfoResolver(warehouseId, trace);
    }
    if (!this.upstream) {
      return null;
    }
    try {
      const warehouses = await this.upstream.fetchWarehouses(trace);
      const match = warehouses.find(
        (w) => w.id.toLowerCase() === warehouseId.toLowerCase(),
      );
      if (!match) {
        return null;
      }
      return {
        warehouseId: match.id,
        warehouseCode: match.code,
        warehouseName: match.name,
        streetAddress: match.address ?? null,
        googleMapsUrl: null,
      };
    } catch {
      return null;
    }
  }

  private isLowStockException(error: unknown): boolean {
    if (!error || typeof error !== 'object') {
      return false;
    }
    const rec = error as {
      code?: unknown;
      violationCode?: unknown;
      details?: Record<string, unknown>;
      getStatus?: () => number;
    };
    if (isLowStockErrorCode(rec.violationCode) || isLowStockErrorCode(rec.code)) {
      return true;
    }
    if (rec.details && isLowStockErrorCode(rec.details.violationCode)) {
      return true;
    }
    return false;
  }

  private mapRowToResponse(
    row: ReservationOrderRow,
    itemRows: ReservationOrderItemRow[],
  ): InStoreReservationResponse {
    const extMeta = parseJsonObject(row.external_metadata_jsonb);
    const rsvMeta = parseJsonObject(extMeta.reservationMeta);
    const shipAddr = parseJsonObject(row.shipping_address_jsonb);

    const pickupWarehouseId = row.pickup_warehouse_id ?? '';
    const pickupWarehouseCode =
      (typeof rsvMeta.pickupWarehouseCode === 'string' &&
        rsvMeta.pickupWarehouseCode.trim()) ||
      (typeof shipAddr.wardName === 'string' && shipAddr.wardName.trim()) ||
      `SR-${pickupWarehouseId.slice(0, 8).toUpperCase()}`;
    const pickupWarehouseName =
      (typeof rsvMeta.pickupWarehouseName === 'string' &&
        rsvMeta.pickupWarehouseName.trim()) ||
      (typeof shipAddr.districtName === 'string' && shipAddr.districtName.trim()) ||
      `Showroom TryVibe (${pickupWarehouseCode})`;
    const pickupAddressVi =
      typeof rsvMeta.pickupAddressVi === 'string' && rsvMeta.pickupAddressVi.trim()
        ? rsvMeta.pickupAddressVi.trim()
        : null;
    const googleMapsUrl = sanitizeSafeHttpUrl(
      typeof rsvMeta.googleMapsUrl === 'string' ? rsvMeta.googleMapsUrl : null,
    );

    const customerName =
      (typeof shipAddr.recipientName === 'string' && shipAddr.recipientName.trim()) ||
      'Khách hàng TryVibe';
    const maskedCustomerPhone =
      maskPhoneNumber(
        row.customer_phone ??
          (typeof shipAddr.phone === 'string' ? shipAddr.phone : null),
      ) ?? '***';

    const statusParsed = InStoreReservationStatusSchema.safeParse(row.reservation_status);
    const reservationStatus = statusParsed.success
      ? statusParsed.data
      : InStoreReservationStatus.HOLDING;

    const reservationChannel = normalizeO2OInteractionChannel(
      row.reservation_channel ?? row.order_channel,
      O2OInteractionChannel.WEB_STOREFRONT,
    );

    const createdAtIso = toIsoString(row.created_at) ?? new Date().toISOString();
    const expiresAtIso =
      toIsoString(row.reservation_expires_at) ??
      new Date(
        Date.parse(createdAtIso) + this.policy.defaultHoldHours * 3_600_000,
      ).toISOString();

    const storedHoldHours = Number(rsvMeta.holdHours);
    const holdHours =
      Number.isFinite(storedHoldHours) && storedHoldHours >= 1
        ? Math.trunc(storedHoldHours)
        : Math.max(
            1,
            Math.round((Date.parse(expiresAtIso) - Date.parse(createdAtIso)) / 3_600_000),
          );

    const items: InStoreReservationItemSummary[] = itemRows.map((item) => ({
      skuId: item.sku_id,
      skuCode: item.sku_code,
      productId: item.product_id,
      productName: item.product_name,
      colorName: item.color_name,
      sizeCode: item.size_code,
      imageUrl: item.image_url ?? null,
      qty: item.qty,
      unitPriceVnd: Math.max(0, Math.round(Number(item.unit_price_vnd) || 0)),
    }));

    return {
      orderId: row.id,
      orderCode: row.order_code,
      reservationId: row.reservation_id ?? row.order_code,
      paymentMethod: IN_STORE_RESERVATION_PAYMENT_METHOD,
      depositRequiredVnd: 0,
      estimatedTotalVnd: Math.max(0, Math.round(Number(row.grand_total_vnd) || 0)),
      reservationStatus,
      reservationChannel,
      pickupWarehouseId,
      pickupWarehouseCode,
      pickupWarehouseName,
      pickupAddressVi,
      googleMapsUrl,
      maskedCustomerPhone,
      customerName,
      items,
      holdHours,
      reservationExpiresAt: expiresAtIso,
      lookupUrl:
        typeof rsvMeta.lookupUrl === 'string' && rsvMeta.lookupUrl.trim()
          ? rsvMeta.lookupUrl.trim()
          : `/tra-cuu-don-hang?code=${encodeURIComponent(row.order_code)}`,
      qrPayload:
        typeof rsvMeta.qrPayload === 'string' && rsvMeta.qrPayload.trim()
          ? rsvMeta.qrPayload.trim()
          : `TRYVIBE:RSV:${row.order_code}:${pickupWarehouseCode}`,
      checkedInAt:
        typeof rsvMeta.checkedInAt === 'string' ? rsvMeta.checkedInAt : null,
      releasedAt:
        typeof rsvMeta.releasedAt === 'string'
          ? rsvMeta.releasedAt
          : toIsoString(row.cancelled_at),
      createdAt: createdAtIso,
    };
  }
}
