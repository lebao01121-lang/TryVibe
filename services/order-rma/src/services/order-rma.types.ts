import * as crypto from 'node:crypto';
import { HttpStatus } from '@nestjs/common';
import {
  AdminConfirmCodOrderDtoSchema,
  AdminCreateOrderSchema,
  AdminShipOrderRequestSchema,
  CheckoutSubmitDtoSchema,
  CodReconciliationStatus,
  CompleteRmaQcDtoSchema,
  ErrorCode,
  ExchangePolicySchema,
  OrderChannel,
  OrderStatus,
  PaymentMethod,
  RmaExchangeMode,
  RmaExchangeModeSchema,
  RmaItemInputSchema,
  RmaReasonCodeSchema,
  RmaStatus,
  RmaTypeSchema,
  ShipmentStatus,
  ShippingMethod,
  ShippingMethodSchema,
  toIsoNullable,
  WarrantyPolicySchema,
  YAME_FREESHIP_THRESHOLD_VND,
  type BuyerVatInfo,
  type CompleteRmaQcDTO,
  type OrderDTO,
  type OrderItemDTO,
  type OrderShipmentDTO,
  type PaymentIntentResponseDTO,
  type RmaRequestDTO,
  type ShipmentItemDTO,
  type ShipmentTrackingEventDTO,
  type ShippingAddressSnapshot,
} from '@atelier/contracts';
import type { AtelierDbExecutor } from '@atelier/db-client';
import { z } from 'zod';
import type {
  FlashSaleReservationResult,
  TraceContext,
  UpstreamServicesClient,
  WarehouseDirectoryItem,
} from '../clients/upstream-services.client';
import { ApiDomainException } from '../common/api-exception';
import type { OrderRmaConfig } from '../config/env';
import type { OrderDbService } from '../db/order-db.service';
import type { OrderRabbitMqService } from '../infra/rabbitmq.service';
import type {
  MappedWebhookOrderStatus,
  ShippingProviderSlug,
  ShippingQuoteResult,
  ShippingTrackingEventRecord,
} from '../shipping/shipping-provider.interface';

export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const FREE_SHIP_THRESHOLD_VND = YAME_FREESHIP_THRESHOLD_VND;
export const COD_DEPOSIT_THRESHOLD_VND = 3_000_000;
export const COD_TRUST_SCORE_MIN = 60;
export const COD_DEPOSIT_RATE = 0.2;
export const VIP_TRYON_ORDER_BONUS = 5;
export const LOYALTY_POINT_VALUE_VND = 1_000;
export const LOYALTY_MAX_REDEEM_PCT = 0.2;
export const KOL_SEEDING_CHANNEL = 'KOL_SEEDING' as const;
export const EXCLUDE_KOL_SEEDING_SQL =
  "UPPER(COALESCE(NULLIF(BTRIM(order_channel), ''), 'STOREFRONT')) <> 'KOL_SEEDING'";
export const EXCLUDE_KOL_SEEDING_O_SQL =
  "UPPER(COALESCE(NULLIF(BTRIM(o.order_channel), ''), 'STOREFRONT')) <> 'KOL_SEEDING'";

export const NestedAttributionSchema = z
  .object({
    utmSource: z.string().trim().max(80).nullable().optional(),
    utmMedium: z.string().trim().max(80).nullable().optional(),
    utmCampaign: z.string().trim().max(120).nullable().optional(),
    utmContent: z.string().trim().max(120).nullable().optional(),
    affiliateCode: z.string().trim().max(40).nullable().optional(),
    referralCode: z.string().trim().max(40).nullable().optional(),
    landingPath: z.string().trim().max(1000).nullable().optional(),
  })
  .optional();

export const CheckoutRequestBodySchema = CheckoutSubmitDtoSchema.extend({
  confirmCodDeposit: z.boolean().optional(),
  customerPhone: z.string().trim().max(32).optional(),
  vatInvoiceRequested: z.boolean().optional(),
  buyerVatInfo: z.unknown().optional(),
  campaignId: z.string().trim().uuid().nullable().optional(),
  attribution: NestedAttributionSchema,
});

export const AdminCreateOrderRequestBodySchema = AdminCreateOrderSchema.extend({
  vatInvoiceRequested: z.boolean().optional(),
  buyerVatInfo: z.unknown().optional(),
  campaignId: z.string().trim().uuid().nullable().optional(),
  seedingAffiliateId: z.string().trim().uuid().nullable().optional(),
  attribution: NestedAttributionSchema,
});

export const CreateKolSeedingOrderSchema = z.object({
  orderChannel: z.literal('KOL_SEEDING').optional().default('KOL_SEEDING'),
  campaignId: z.string().trim().uuid().nullable().optional(),
  seedingAffiliateId: z.string().trim().uuid().nullable().optional(),
  affiliateId: z.string().trim().uuid().nullable().optional(),
  affiliateCode: z.string().trim().max(40).nullable().optional(),
  customerId: z.string().trim().uuid().nullable().optional(),
  userId: z.string().trim().uuid().nullable().optional(),
  customerName: z.string().trim().max(160).nullable().optional(),
  recipientName: z.string().trim().max(160).nullable().optional(),
  customerEmail: z.string().trim().email().nullable().optional(),
  customerPhone: z.string().trim().max(32).nullable().optional(),
  phone: z.string().trim().max(32).nullable().optional(),
  shippingMethod: ShippingMethodSchema.optional().default(ShippingMethod.GHN),
  preferredWarehouseCode: z.string().trim().max(64).nullable().optional(),
  staffNote: z.string().trim().max(500).nullable().optional(),
  markShippedImmediately: z.boolean().optional().default(true),
  shippingAddress: z
    .object({
      recipientName: z.string().trim().min(1).max(160),
      phone: z.string().trim().min(6).max(32),
      provinceCode: z.string().trim().max(32).optional(),
      provinceName: z.string().trim().min(1).max(120),
      districtCode: z.string().trim().max(32).optional(),
      districtName: z.string().trim().min(1).max(120),
      wardCode: z.string().trim().max(32).optional(),
      wardName: z.string().trim().min(1).max(120),
      streetLine: z.string().trim().min(1).max(255),
    })
    .optional(),
  items: z
    .array(
      z.object({
        skuId: z.string().trim().min(1),
        qty: z.coerce.number().int().positive().max(99),
        warehouseCode: z.string().trim().max(64).nullable().optional(),
      }),
    )
    .min(1)
    .max(50),
});

export const RequestOrderEInvoiceWrapperSchema = z.object({
  buyerVatInfo: z.unknown(),
  note: z.string().trim().max(500).nullable().optional(),
  adminOverride: z.boolean().optional(),
});

export const PackOrderBodySchema = z.object({
  packPhotoUrl: z.string().trim().min(1).max(2048).optional(),
  pack_photo_url: z.string().trim().min(1).max(2048).optional(),
  scannedSkuCodes: z.array(z.string().trim().min(1)).optional(),
  shipmentId: z.string().trim().min(1).optional(),
});

export const CancelOrderBodySchema = z
  .object({
    reason: z.string().trim().max(300).optional(),
  })
  .optional();

export function isSafeRmaEvidencePhotoUrl(rawUrl: string): boolean {
  const url = rawUrl.trim();
  if (!url || url.length > 2048 || url.includes('\\') || url.startsWith('//') || /\s/.test(url)) {
    return false;
  }
  for (let i = 0; i < url.length; i += 1) {
    const code = url.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  if (url.startsWith('/storage/') || url.startsWith('/media/')) {
    return url.length > 7 && !url.includes('..');
  }
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'https:' &&
      !parsed.username &&
      !parsed.password &&
      parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

export function validateRmaEvidencePhotoUrls(urls: readonly string[]): string[] {
  const cleaned: string[] = [];
  for (const raw of urls) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!isSafeRmaEvidencePhotoUrl(trimmed)) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'evidencePhotoUrls chỉ chấp nhận đường dẫn /storage/, /media/ hoặc URL https:// hợp lệ.',
      );
    }
    cleaned.push(trimmed);
  }
  return cleaned;
}

export const SafeEvidencePhotoUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .refine(
    isSafeRmaEvidencePhotoUrl,
    'evidencePhotoUrls chỉ chấp nhận đường dẫn /storage/, /media/ hoặc URL https:// hợp lệ.',
  );

export const CreateRmaBodySchema = z.object({
  orderItemId: z.string().trim().min(1).optional(),
  skuId: z.string().trim().min(1).optional(),
  qty: z.coerce.number().int().positive().max(99).default(1),
  type: RmaTypeSchema.optional(),
  rmaType: RmaTypeSchema.optional(),
  exchangeMode: RmaExchangeModeSchema.default(RmaExchangeMode.STANDARD_QC),
  reasonCode: RmaReasonCodeSchema,
  targetSkuId: z.string().trim().min(1).nullable().optional(),
  replacementSkuId: z.string().trim().min(1).nullable().optional(),
  targetSkuCode: z.string().trim().min(1).nullable().optional(),
  customerNote: z.string().optional().default(''),
  evidencePhotoUrls: z.array(SafeEvidencePhotoUrlSchema).max(6).optional(),
  evidencePhotos: z.array(SafeEvidencePhotoUrlSchema).max(6).optional(),
  returnTrackingNumber: z.string().trim().max(80).nullable().optional(),
  returnCarrierCode: z.string().trim().max(40).nullable().optional(),
  items: z.array(RmaItemInputSchema).min(1).max(20).optional(),
});

export const ApproveRmaBodySchema = z
  .object({
    note: z.string().trim().max(500).optional(),
    approvedBy: z.string().trim().max(140).optional(),
    warehouseCode: z.string().trim().min(1).max(64).optional(),
    replacementSkuId: z.string().trim().min(1).optional(),
    targetSkuId: z.string().trim().min(1).optional(),
    exchangeMode: RmaExchangeModeSchema.optional(),
    returnTrackingCode: z.string().trim().min(1).max(80).optional(),
    returnTrackingNumber: z.string().trim().max(80).nullable().optional(),
    returnCarrierCode: z.string().trim().max(40).nullable().optional(),
    exchangeTrackingCode: z.string().trim().min(1).max(80).optional(),
  })
  .optional();

export const ShippingQuoteBodySchema = z.object({
  provinceCode: z.string().trim().max(32).optional(),
  districtCode: z.string().trim().max(32).optional(),
  wardCode: z.string().trim().max(32).optional(),
  provinceName: z.string().trim().max(120).optional(),
  districtName: z.string().trim().max(120).optional(),
  wardName: z.string().trim().max(120).optional(),
  streetLine: z.string().trim().max(255).optional(),
  shippingMethod: ShippingMethodSchema.optional(),
  weightGrams: z.coerce.number().int().positive().max(50_000).optional().default(500),
  orderValueVnd: z.coerce.number().int().nonnegative().optional(),
  subtotalVnd: z.coerce.number().int().nonnegative().optional(),
  codAmountVnd: z.coerce.number().int().nonnegative().optional().default(0),
});

export const ShipOrderBodySchema = AdminShipOrderRequestSchema.extend({
  carrier: z.string().trim().min(1).max(32).optional(),
  trackingCode: z.string().trim().min(1).max(80).nullable().optional(),
  trackingCodeOverride: z.string().trim().min(1).max(80).nullable().optional(),
}).optional();

export const ExtendedCompleteRmaQcDtoSchema = CompleteRmaQcDtoSchema.extend({
  warehouseCode: z.string().trim().min(1).max(64).optional(),
  warehouseId: z.string().trim().min(1).max(64).optional(),
  inspectorId: z.string().trim().min(1).max(180).optional(),
});

export const ORDER_CONSUMER_GROUP = 'order-rma';
export const ORDER_TRYON_BONUS_CONSUMER_GROUP = 'order-rma.tryon-bonus';

export const SHIPPING_MONOTONIC_STATUS_RANK: Record<string, number> = {
  [OrderStatus.CONFIRMED]: 1,
  [OrderStatus.PACKING]: 2,
  [OrderStatus.SHIPPED]: 3,
  [OrderStatus.DELIVERED]: 4,
  DELIVERY_FAILED: 4,
};

export function isForwardOrderShippingTransition(
  currentStatus: string,
  targetStatus: string | null,
): boolean {
  if (!targetStatus) {
    return false;
  }
  const currentRank = SHIPPING_MONOTONIC_STATUS_RANK[currentStatus];
  const targetRank = SHIPPING_MONOTONIC_STATUS_RANK[targetStatus];
  if (currentRank === undefined || targetRank === undefined) {
    return false;
  }
  return targetRank > currentRank;
}

export const VALID_PNL_ORDER_STATUSES = [
  OrderStatus.CONFIRMED,
  OrderStatus.PACKING,
  OrderStatus.SHIPPED,
  OrderStatus.DELIVERED,
  OrderStatus.COMPLETED,
] as const;

export const PaymentSucceededEventSchema = z.object({
  eventId: z.string().trim().min(1).optional(),
  providerEventId: z.string().trim().min(1).optional(),
  paymentId: z.string().trim().min(1).optional(),
  orderId: z.string().trim().min(1).optional(),
  orderCode: z.string().trim().min(1).optional(),
  provider: z.string().trim().min(1).optional(),
  providerTransactionId: z.string().trim().min(1).optional(),
  amountVnd: z.coerce.number().int().nonnegative().optional(),
  paidAt: z.string().optional(),
  simulateLate: z.boolean().optional(),
});

export const TestExpireOrderSchema = z
  .object({
    orderCode: z.string().trim().min(1).optional(),
    orderId: z.string().trim().min(1).optional(),
  })
  .refine((v) => Boolean(v.orderCode || v.orderId), {
    message: 'Cần cung cấp orderCode hoặc orderId để đánh dấu hết hạn.',
  });

export interface OrderActorContext {
  userId: string | null;
  actorEmail?: string | null;
  guestSessionId: string | null;
  loyaltyTier: string | null;
  actorRoles: string[];
  isInternal: boolean;
  correlationId: string;
  traceparent?: string;
}

export interface ExtendedOrderItemDTO extends OrderItemDTO {
  sku: string;
  quantity: number;
}

export interface OrderOpsMetricsProductItem {
  productId: string;
  productName: string;
  totalOrdered: number;
  rmaCount: number;
  sizeExchangeRatePct: number;
}

export interface OrderOpsMetricsDto {
  totalOrders: number;
  confirmedPaidOrders: number;
  deliveredOrders: number;
  latePaymentAlertsCount: number;
  totalRevenueVnd: number;
  totalRmaCount: number;
  sizeExchangeRatePct: number;
  rmaByProduct: OrderOpsMetricsProductItem[];
}

export interface ExtendedShipmentDTO extends OrderShipmentDTO {
  actualFeeVnd?: number | null;
  providerMode?: string | null;
  expectedDeliveryTime?: string | null;
  cancelledAt?: string | null;
  cancelReason?: string | null;
}

export interface ExtendedOrderDTO extends OrderDTO {
  customerPhone: string | null;
  externalOrderSn?: string | null;
  campaignId?: string | null;
  seedingAffiliateId?: string | null;
  seedingCogsVnd?: number;
  packagingFeeVnd: number;
  depositRequiredVnd: number;
  grandTotalVnd: number;
  totalVnd: number;
  latePaymentRefunded: boolean;
  completedAt: string | null;
  completedBy: string | null;
  cancelledBy: string | null;
  internalNote?: string | null;
  shippingActualFeeVnd?: number | null;
  shippingProviderMode?: string | null;
  shippingTrackingEvents?: ShippingTrackingEventRecord[];
  vatInvoiceRequested: boolean;
  buyerVatInfo: BuyerVatInfo | null;
  vatRequestDeadlineAt: string | null;
  shipment: ExtendedShipmentDTO | null;
  shipments: ExtendedShipmentDTO[];
  items: ExtendedOrderItemDTO[];
}

export interface KolSeedingOrderResult extends ExtendedOrderDTO {
  order: ExtendedOrderDTO;
  orderId: string;
  campaignId: string | null;
  seedingAffiliateId: string | null;
  seedingCogsVnd: number;
  paymentIntent: null;
  idempotentReplay: boolean;
}

export interface KolSeedingSummaryDto {
  dateFrom: string | null;
  dateTo: string | null;
  generatedAt: string;
  totals: {
    seedingOrderCount: number;
    totalUnitsShipped: number;
    totalSeedingCogsVnd: number;
  };
  byCampaign: Array<{
    campaignId: string;
    seedingOrderCount: number;
    totalUnitsShipped: number;
    seedingCogsVnd: number;
  }>;
  byAffiliate: Array<{
    seedingAffiliateId: string | null;
    affiliateCode: string | null;
    seedingOrderCount: number;
    totalUnitsShipped: number;
    seedingCogsVnd: number;
  }>;
}

export interface OrderEInvoicePayloadItemDto {
  orderItemId: string;
  productId: string;
  variantId: string;
  skuId: string;
  skuCode: string;
  itemName: string;
  productName: string;
  colorName: string;
  sizeCode: string;
  unit: string;
  qty: number;
  cancelledQty: number;
  activeQty: number;
  unitPriceVnd: number;
  grossLineTotalVnd: number;
  allocatedDiscountVnd: number;
  netLineTotalVnd: number;
  netRefundableUnitVnd: number;
}

export interface OrderEInvoicePayloadDto {
  orderId: string;
  orderCode: string;
  status: OrderStatus;
  orderChannel: OrderChannel;
  paymentMethod: PaymentMethod;
  shippingMethod: ShippingMethod;
  customerId: string | null;
  customerEmail: string | null;
  customerPhone: string | null;
  customerName: string;
  shippingAddress: ShippingAddressSnapshot;
  subtotalVnd: number;
  comboDiscountVnd: number;
  voucherDiscountVnd: number;
  loyaltyPointsUsed: number;
  loyaltyDiscountVnd: number;
  shippingDiscountVnd: number;
  totalDiscountVnd: number;
  packagingFeeVnd: number;
  shippingFeeVnd: number;
  grandTotalVnd: number;
  paidAt: string | null;
  deliveredAt: string | null;
  createdAt: string;
  vatInvoiceRequested: boolean;
  vatRequestDeadlineAt: string | null;
  buyerVatInfo: BuyerVatInfo | null;
  items: OrderEInvoicePayloadItemDto[];
}

export interface ReorderCartItemDto {
  skuId: string;
  skuCode: string;
  productId: string;
  variantId: string;
  productName: string;
  productSlug: string;
  colorName: string;
  sizeCode: string;
  imageUrl: string | null;
  qty: number;
  originalUnitPriceVnd: number;
  currentUnitPriceVnd: number;
  priceChanged: boolean;
  inStock: boolean;
}

export interface ReorderOrderResultDto {
  sourceOrderId: string;
  sourceOrderCode: string;
  items: ReorderCartItemDto[];
  unavailableItems: Array<{
    skuId: string;
    skuCode: string;
    productName: string;
    sizeCode: string;
    requestedQty: number;
    reason: 'NOT_FOUND' | 'OUT_OF_STOCK';
  }>;
  totalItemsCount: number;
  estimatedSubtotalVnd: number;
}

export interface InternalRfmMetricItemDto {
  userId: string;
  orderCount: number;
  totalSpendVnd: number;
  rolling12mSpendVnd: number;
  lastOrderAt: string | null;
  recencyDays: number;
}

export interface InternalRfmMetricsResponseDto {
  generatedAt: string;
  totalCustomers: number;
  items: InternalRfmMetricItemDto[];
}

export interface InternalAttributionBucketDto {
  key: string;
  utmSource?: string | null;
  utmMedium?: string | null;
  utmCampaign?: string | null;
  affiliateCode?: string | null;
  orderCount: number;
  grossRevenueVnd: number;
  netRevenueVnd: number;
  totalDiscountVnd: number;
  loyaltyDiscountVnd: number;
  rmaRefundVnd: number;
}

export interface InternalAttributionSummaryDto {
  dateFrom: string | null;
  dateTo: string | null;
  generatedAt: string;
  totals: {
    attributedOrders: number;
    grossRevenueVnd: number;
    netRevenueVnd: number;
    totalDiscountVnd: number;
    loyaltyDiscountVnd: number;
    rmaRefundVnd: number;
  };
  byUtm: InternalAttributionBucketDto[];
  byAffiliate: InternalAttributionBucketDto[];
}

export interface ExtendedRmaRequestDTO extends RmaRequestDTO {
  returnTrackingCode?: string | null;
  exchangeTrackingCode?: string | null;
  shippingTrackingEvents?: ShippingTrackingEventRecord[];
}

export interface CreateReplacementOrderResult {
  rma: ExtendedRmaRequestDTO;
  replacementOrder: ExtendedOrderDTO;
  priceDifferenceVnd: number;
  idempotentReplay: boolean;
}

export interface ShipmentQrSvgResult {
  shipmentId: string;
  orderCode: string;
  trackingCode: string;
  qrPayload: string;
  standard: 'ISO_IEC_18004';
  version: number;
  moduleCount: number;
  svg: string;
  svgDataUrl: string;
}

export interface ShipmentLabelPdfResult {
  shipmentId: string;
  orderCode: string;
  trackingCode: string;
  fileName: string;
  buffer: Buffer;
}

export interface ShippingQuoteResponseDto extends ShippingQuoteResult {
  freeShippingThresholdVnd: number;
  freeShippingEligible: boolean;
  effectiveFeeVnd: number;
  quotes: ShippingQuoteResult[];
}

export interface ShippingWebhookProcessResult {
  deduplicated: boolean;
  processed: boolean;
  eventId: string;
  provider: ShippingProviderSlug;
  trackingCode: string | null;
  orderCode: string | null;
  providerStatus: string;
  mappedOrderStatus: MappedWebhookOrderStatus;
  mappedShipmentStatus: ShipmentStatus | null;
  mappedRmaStatus: RmaStatus | null;
  orderUpdated: boolean;
  rmaUpdated: boolean;
  matchedOrderCode: string | null;
  matchedRmaCode: string | null;
  occurredAt: string;
}

export interface OrderMutationResult extends ExtendedOrderDTO {
  before: ExtendedOrderDTO;
  after: ExtendedOrderDTO;
}

export interface RmaMutationResult extends RmaRequestDTO {
  before: RmaRequestDTO;
  after: RmaRequestDTO;
  customerNotified?: boolean;
}

export interface CheckoutOrderResult extends ExtendedOrderDTO {
  order: ExtendedOrderDTO;
  paymentIntent: PaymentIntentResponseDTO | null;
  idempotentReplay: boolean;
}

export interface OrderRow {
  id: string;
  order_code: string;
  idempotency_key: string;
  user_id: string | null;
  guest_session_id: string | null;
  customer_email: string | null;
  customer_phone: string | null;
  status: string;
  subtotal_vnd: string | number;
  combo_discount_vnd: string | number;
  voucher_discount_vnd: string | number;
  voucher_code: string | null;
  packaging_fee_vnd: string | number;
  shipping_fee_vnd: string | number;
  deposit_required_vnd: string | number;
  grand_total_vnd: string | number;
  payment_method: string;
  shipping_method: string;
  delivery_date: string | null;
  delivery_slot: string | null;
  shipping_address_jsonb: ShippingAddressSnapshot | string;
  packaging_option_jsonb: Record<string, unknown> | string | null;
  gift_note: string | null;
  reservation_id: string | null;
  reservation_expires_at: string | Date | null;
  late_payment_refunded: boolean;
  paid_at: string | Date | null;
  delivered_at: string | Date | null;
  completed_at?: string | Date | null;
  completed_by?: string | null;
  cancelled_at: string | Date | null;
  cancel_reason: string | null;
  cancelled_by?: string | null;
  payment_intent_jsonb: PaymentIntentResponseDTO | string | null;
  shipping_actual_fee_vnd?: string | number | null;
  shipping_provider_mode?: string | null;
  shipping_tracking_events_jsonb?: ShippingTrackingEventRecord[] | string | null;
  order_channel?: string | null;
  packaging_cost_vnd?: string | number | null;
  created_by_staff_id?: string | null;
  parent_order_id?: string | null;
  source_rma_id?: string | null;
  edit_version?: string | number | null;
  internal_note?: string | null;
  vat_invoice_requested?: boolean | null;
  buyer_vat_info_jsonb?: BuyerVatInfo | string | null;
  vat_request_deadline_at?: string | Date | null;
  utm_source?: string | null;
  utm_medium?: string | null;
  utm_campaign?: string | null;
  utm_content?: string | null;
  affiliate_code?: string | null;
  referral_code?: string | null;
  landing_path?: string | null;
  shipping_voucher_code?: string | null;
  loyalty_points_used?: string | number | null;
  loyalty_discount_vnd?: string | number | null;
  shipping_discount_vnd?: string | number | null;
  flash_sale_reservation_jsonb?: FlashSaleReservationResult[] | string | null;
  campaign_id?: string | null;
  seeding_affiliate_id?: string | null;
  seeding_cogs_vnd?: string | number | null;
  external_order_sn?: string | null;
  external_buyer_hash?: string | null;
  external_metadata_jsonb?: Record<string, unknown> | string | null;
  vip_discount_pct?: string | number | null;
  vip_discount_vnd?: string | number | null;
  created_at: string | Date;
  updated_at: string | Date;
}

export interface OrderItemRow {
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
  allocated_discount_vnd: string | number;
  net_refundable_unit_vnd: string | number;
  qty: string | number;
  cancelled_qty?: string | number | null;
  bundle_group_id: string | null;
  is_returnable: boolean;
  warranty_days?: string | number | null;
  warranty_policy?: string | null;
  exchange_policy?: string | null;
  applied_markdown_pct?: string | number | null;
  supplier_batch_code: string | null;
  assigned_warehouse_code?: string | null;
  unit_cost_snapshot_vnd?: string | number | null;
  cogs_total_vnd?: string | number | null;
  category_id?: string | null;
}

export interface ShipmentRow {
  id: string;
  order_id: string;
  warehouse_code: string;
  carrier: string;
  tracking_code: string;
  status: string;
  pack_photo_url: string | null;
  cod_collect_vnd: string | number;
  actual_fee_vnd?: string | number | null;
  provider_mode?: string | null;
  expected_delivery_time?: string | Date | null;
  provider_response_jsonb?: Record<string, unknown> | string | null;
  label_pdf_url?: string | null;
  cod_reconciliation_status?: string | null;
  cod_remitted_vnd?: string | number | null;
  weight_grams?: string | number | null;
  tracking_events_jsonb?: ShipmentTrackingEventDTO[] | string | null;
  cancelled_at?: string | Date | null;
  cancel_reason?: string | null;
  created_at?: string | Date | null;
  updated_at: string | Date;
}

export interface ShipmentItemRow {
  id: string;
  shipment_id: string;
  order_item_id: string;
  sku_id: string;
  sku_code?: string | null;
  product_name?: string | null;
  size_code?: string | null;
  qty: string | number;
  created_at?: string | Date | null;
}

export interface OrderEditHistoryRow {
  id: string;
  order_id: string;
  version_no: string | number;
  edited_by: string;
  edited_by_staff_id?: string | null;
  reason: string;
  before_jsonb: Record<string, unknown> | string;
  after_jsonb: Record<string, unknown> | string;
  created_at: string | Date;
}

export interface CodSettlementBatchRow {
  id: string;
  batch_code: string;
  carrier: string;
  source_format: string;
  file_name: string | null;
  imported_by: string;
  status: string;
  total_lines: string | number;
  matched_lines: string | number;
  mismatch_lines: string | number;
  not_found_lines: string | number;
  already_settled_lines: string | number;
  total_expected_cod_vnd: string | number;
  total_actual_cod_vnd: string | number;
  total_cod_variance_vnd: string | number;
  total_expected_fee_vnd: string | number;
  total_actual_fee_vnd: string | number;
  total_carrier_fee_variance_vnd: string | number;
  note: string | null;
  created_at: string | Date;
}

export interface CodSettlementLineRow {
  id: string;
  batch_id: string;
  shipment_id: string | null;
  order_id: string | null;
  order_code: string | null;
  tracking_code: string;
  carrier: string;
  match_status: string;
  expected_cod_vnd: string | number;
  actual_cod_vnd: string | number;
  cod_variance_vnd: string | number;
  expected_fee_vnd: string | number;
  actual_fee_vnd: string | number;
  carrier_fee_variance_vnd: string | number;
  remitted_at: string | Date | null;
  raw_line_jsonb: Record<string, unknown> | string | null;
  created_at: string | Date;
}

export interface RmaRow {
  id: string;
  rma_code: string;
  order_id: string;
  order_code?: string;
  user_id: string | null;
  rma_type: string;
  exchange_mode: string;
  status: string;
  reason_code: string;
  customer_note: string;
  evidence_photos_jsonb: string[] | string;
  qc_checklist_jsonb: CompleteRmaQcDTO | string | null;
  replacement_sku_id: string | null;
  replacement_order_id?: string | null;
  price_difference_vnd?: string | number | null;
  exchange_reservation_id: string | null;
  refund_amount_vnd: string | number;
  refund_transaction_id: string | null;
  rejection_reason?: string | null;
  rejected_by?: string | null;
  rejected_at?: string | Date | null;
  return_tracking_code?: string | null;
  exchange_tracking_code?: string | null;
  shipping_tracking_events_jsonb?: ShippingTrackingEventRecord[] | string | null;
  restock_cogs_reversal_vnd?: string | number | null;
  rma_shrinkage_loss_vnd?: string | number | null;
  qc_warehouse_code?: string | null;
  qc_inspector_id?: string | null;
  created_at: string | Date;
  updated_at: string | Date;
}

export interface RmaItemRow {
  id: string;
  rma_id: string;
  order_item_id: string;
  sku_id: string;
  product_id: string;
  size_purchased: string;
  qty: string | number;
  supplier_batch_code: string | null;
  reason?: string | null;
  evidence_photo_urls_jsonb?: string[] | string | null;
  replacement_sku_id?: string | null;
}

export interface OrderItemBatchInsertRow {
  id: string;
  productId: string;
  variantId: string;
  skuId: string;
  skuCode: string;
  productName: string;
  colorName: string;
  sizeCode: string;
  imageUrl: string | null;
  unitPriceVnd: number;
  allocatedDiscountVnd: number;
  netRefundableUnitVnd: number;
  qty: number;
  bundleGroupId: string | null;
  isReturnable: boolean;
  assignedWarehouseCode?: string | null;
  warrantyDays?: number;
  warrantyPolicy?: string;
  exchangePolicy?: string;
  appliedMarkdownPct?: number;
}

export interface WriteOutboxParams {
  eventId?: string;
  eventName: string;
  routingKey?: string;
  aggregateType: 'ORDER' | 'RMA';
  aggregateId: string;
  correlationId: string;
  traceparent?: string | null;
  payload: Record<string, unknown>;
}

export interface OrderRmaEngineContext {
  readonly config: OrderRmaConfig;
  readonly db: OrderDbService;
  readonly rabbitmq: OrderRabbitMqService;
  readonly upstream: UpstreamServicesClient;
  writeOutbox(executor: AtelierDbExecutor, params: WriteOutboxParams): Promise<string>;
  publishDomainEventNonFatal(
    routingKey: string,
    payload: Record<string, unknown>,
    correlationId: string,
    idempotencyKey?: string,
  ): Promise<void>;
  hydrateOrders(orderRows: OrderRow[]): Promise<ExtendedOrderDTO[]>;
  loadOrderRowByCodeOrId(codeOrId: string): Promise<OrderRow | null>;
  loadAndHydrateOrderById(orderId: string): Promise<ExtendedOrderDTO>;
  hydrateRmas(rmaRows: RmaRow[]): Promise<ExtendedRmaRequestDTO[]>;
  assertOrderOwnership(row: OrderRow, actor: OrderActorContext): void;
  ensureShipmentsForOrder(
    executor: AtelierDbExecutor,
    order: {
      id: string;
      order_code: string;
      shipping_method: string;
      payment_method: string;
      grand_total_vnd: string | number;
      deposit_required_vnd: string | number;
      shipping_address_jsonb: ShippingAddressSnapshot | string;
    },
    preferredWarehouseCode?: string,
  ): Promise<ExtendedShipmentDTO[]>;
  fetchWarehousesSafe(trace: string | TraceContext): Promise<WarehouseDirectoryItem[]>;
}

export const toIsoString = toIsoNullable;
export { AdminConfirmCodOrderDtoSchema };

export async function batchInsertOrderItems(
  executor: AtelierDbExecutor,
  orderId: string,
  rows: readonly OrderItemBatchInsertRow[],
): Promise<void> {
  if (rows.length === 0) return;
  await executor.query(
    `INSERT INTO order_items (
       id, order_id, product_id, variant_id, sku_id, sku_code,
       product_name, color_name, size_code, image_url,
       unit_price_vnd, allocated_discount_vnd, net_refundable_unit_vnd,
       qty, bundle_group_id, is_returnable, assigned_warehouse_code,
       warranty_days, warranty_policy, exchange_policy, applied_markdown_pct
     )
     SELECT
       u.id, $2::uuid, u.product_id, u.variant_id, u.sku_id, u.sku_code,
       u.product_name, u.color_name, u.size_code, u.image_url,
       u.unit_price_vnd, u.allocated_discount_vnd, u.net_refundable_unit_vnd,
       u.qty, u.bundle_group_id, u.is_returnable, u.assigned_warehouse_code,
       u.warranty_days, u.warranty_policy, u.exchange_policy, u.applied_markdown_pct
     FROM unnest(
       $1::uuid[], $3::uuid[], $4::uuid[], $5::uuid[], $6::text[],
       $7::text[], $8::text[], $9::text[], $10::text[],
       $11::bigint[], $12::bigint[], $13::bigint[],
       $14::int[], $15::text[], $16::boolean[], $17::text[],
       $18::int[], $19::text[], $20::text[], $21::numeric[]
     ) AS u(
       id, product_id, variant_id, sku_id, sku_code,
       product_name, color_name, size_code, image_url,
       unit_price_vnd, allocated_discount_vnd, net_refundable_unit_vnd,
       qty, bundle_group_id, is_returnable, assigned_warehouse_code,
       warranty_days, warranty_policy, exchange_policy, applied_markdown_pct
     )`,
    [
      rows.map((r) => r.id),
      orderId,
      rows.map((r) => r.productId),
      rows.map((r) => r.variantId),
      rows.map((r) => r.skuId),
      rows.map((r) => r.skuCode),
      rows.map((r) => r.productName),
      rows.map((r) => r.colorName),
      rows.map((r) => r.sizeCode),
      rows.map((r) => r.imageUrl),
      rows.map((r) => r.unitPriceVnd),
      rows.map((r) => r.allocatedDiscountVnd),
      rows.map((r) => r.netRefundableUnitVnd),
      rows.map((r) => r.qty),
      rows.map((r) => r.bundleGroupId),
      rows.map((r) => r.isReturnable),
      rows.map((r) => r.assignedWarehouseCode ?? null),
      rows.map((r) => r.warrantyDays ?? 365),
      rows.map((r) => r.warrantyPolicy ?? 'WARRANTY_365D'),
      rows.map((r) => r.exchangePolicy ?? 'EXCHANGE_14D_FULL'),
      rows.map((r) => r.appliedMarkdownPct ?? 0),
    ],
  );
}

export async function batchFreezeOrderItemCogs(
  executor: AtelierDbExecutor,
  updates: ReadonlyArray<{
    id: string;
    unitCost: number | null;
    cogsTotal: number | null;
    batchCode: string | null;
    warehouseCode: string | null;
  }>,
): Promise<void> {
  if (updates.length === 0) return;
  await executor.query(
    `UPDATE order_items oi
     SET unit_cost_snapshot_vnd = COALESCE(v.unit_cost, oi.unit_cost_snapshot_vnd),
         cogs_total_vnd = COALESCE(v.cogs_total, oi.cogs_total_vnd),
         supplier_batch_code = COALESCE(v.batch_code, oi.supplier_batch_code),
         assigned_warehouse_code = COALESCE(v.wh_code, oi.assigned_warehouse_code)
     FROM unnest($1::uuid[], $2::bigint[], $3::bigint[], $4::text[], $5::text[])
       AS v(id, unit_cost, cogs_total, batch_code, wh_code)
     WHERE oi.id = v.id`,
    [
      updates.map((u) => u.id),
      updates.map((u) => u.unitCost),
      updates.map((u) => u.cogsTotal),
      updates.map((u) => u.batchCode),
      updates.map((u) => u.warehouseCode),
    ],
  );
}

export async function batchAssignOrderItemWarehouses(
  executor: AtelierDbExecutor,
  updates: ReadonlyArray<{ id: string; warehouseCode: string }>,
): Promise<void> {
  if (updates.length === 0) return;
  await executor.query(
    `UPDATE order_items oi
     SET assigned_warehouse_code = COALESCE(oi.assigned_warehouse_code, v.wh_code)
     FROM unnest($1::uuid[], $2::text[]) AS v(id, wh_code)
     WHERE oi.id = v.id`,
    [updates.map((u) => u.id), updates.map((u) => u.warehouseCode)],
  );
}

export function parseJsonValue<T>(raw: T | string | null | undefined, fallback: T): T {
  if (raw === null || raw === undefined) {
    return fallback;
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }
  return raw;
}

export function inferSlotFromSlugOrName(slug: string, name: string): string {
  const s = `${slug} ${name}`.toLowerCase();
  if (
    s.includes('giay-') ||
    s.includes('giày') ||
    s.includes('dep-') ||
    s.includes('dép') ||
    s.includes('loafer') ||
    s.includes('sneaker')
  ) {
    return 'FOOTWEAR';
  }
  if (
    s.includes('blazer') ||
    s.includes('khoac') ||
    s.includes('trench') ||
    s.includes('cardigan')
  ) {
    return 'OUTERWEAR';
  }
  if (
    s.includes('quan-') ||
    s.includes('quần') ||
    s.includes('jeans') ||
    s.includes('chinos') ||
    s.includes('short')
  ) {
    return 'BOTTOM';
  }
  if (
    s.includes('nuoc-hoa') ||
    s.includes('nước hoa') ||
    s.includes('balo') ||
    s.includes('tui-') ||
    s.includes('túi') ||
    s.includes('vi-') ||
    s.includes('ví') ||
    s.includes('that-lung') ||
    s.includes('thắt lưng') ||
    s.includes('non-') ||
    s.includes('nón') ||
    s.includes('tat-') ||
    s.includes('tất') ||
    s.includes('boxer') ||
    s.includes('phu-kien')
  ) {
    return 'ACCESSORY';
  }
  return 'TOP';
}

export function baseShippingFeeForMethod(method: ShippingMethod): number {
  switch (method) {
    case ShippingMethod.PICKUP:
      return 0;
    case ShippingMethod.AHAMOVE_2H:
      return 55_000;
    case ShippingMethod.VIETTEL_POST:
      return 32_000;
    case ShippingMethod.GHN:
    case ShippingMethod.GHTK:
    default:
      return 35_000;
  }
}

export function isHcmProvince(provinceName: string): boolean {
  const normalized = provinceName.toLowerCase();
  return (
    normalized.includes('hồ chí minh') ||
    normalized.includes('ho chi minh') ||
    normalized.includes('tp.hcm') ||
    normalized.includes('hcm') ||
    normalized.includes('sài gòn') ||
    normalized.includes('sai gon')
  );
}

/** Year in Vietnam: a server on UTC is still in the old year on New Year's morning */
export function currentVnYear(): number {
  return new Date(Date.now() + 7 * 3_600_000).getUTCFullYear();
}

export function generateOrderCode(prefix: 'TX' | 'POS' | 'SEED' = 'TX'): string {
  const suffix = crypto.randomBytes(4).toString('hex').toUpperCase().slice(0, 6);
  return `${prefix}-${currentVnYear()}${suffix}`;
}

export function generateReplacementOrderCode(): string {
  const suffix = crypto.randomBytes(4).toString('hex').toUpperCase().slice(0, 6);
  return `ORD-EX-${suffix}`;
}

export function generateRmaCode(): string {
  const suffix = crypto.randomBytes(4).toString('hex').toUpperCase().slice(0, 6);
  return `RMA-${currentVnYear()}${suffix}`;
}

export function generateCodBatchCode(): string {
  const dateTag = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const rand = crypto.randomBytes(2).toString('hex').toUpperCase();
  return `COD-${dateTag}-${rand}`;
}

export function generateTrackingCode(carrier: string, orderCode: string): string {
  const upper = carrier.trim().toUpperCase();
  const prefix =
    upper === 'AHAMOVE_2H' || upper === 'AHAMOVE'
      ? 'AHM2H'
      : upper === 'GHN'
        ? 'GHN'
        : upper === 'GHTK'
          ? 'GHTK'
          : upper === 'VIETTEL_POST' || upper === 'VIETTELPOST' || upper === 'VTP'
            ? 'VTP'
            : 'PKP';
  const cleanOrder = orderCode.replace(/^TX-/, '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
  const rand = crypto.randomBytes(2).toString('hex').toUpperCase();
  return `${prefix}-${cleanOrder}-${rand}`;
}

export function computeProportionalAllocations(
  lines: Array<{ skuId: string; unitPriceVnd: number; qty: number }>,
  totalDiscountVnd: number,
): Array<{ allocatedDiscountVnd: number; netRefundableUnitVnd: number }> {
  const safeTotalDiscount = Math.max(0, Math.round(totalDiscountVnd));
  const lineTotals = lines.map((l) => l.unitPriceVnd * l.qty);
  const subtotal = lineTotals.reduce((acc, v) => acc + v, 0);

  if (safeTotalDiscount === 0 || subtotal <= 0) {
    return lines.map((l) => ({
      allocatedDiscountVnd: 0,
      netRefundableUnitVnd: l.unitPriceVnd,
    }));
  }

  const cappedTotal = Math.min(subtotal, safeTotalDiscount);
  const allocated = new Array<number>(lines.length).fill(0);
  let assigned = 0;
  let largestIdx = 0;

  for (let i = 0; i < lines.length; i += 1) {
    if (lineTotals[i] > lineTotals[largestIdx]) {
      largestIdx = i;
    }
    const share = Math.floor((lineTotals[i] * cappedTotal) / subtotal);
    allocated[i] = Math.min(lineTotals[i], share);
    assigned += allocated[i];
  }

  let remainder = cappedTotal - assigned;
  if (remainder > 0) {
    const indices = [
      largestIdx,
      ...lines.map((_, idx) => idx).filter((idx) => idx !== largestIdx),
    ];
    for (const idx of indices) {
      if (remainder <= 0) {
        break;
      }
      const headroom = lineTotals[idx] - allocated[idx];
      if (headroom > 0) {
        const add = Math.min(headroom, remainder);
        allocated[idx] += add;
        remainder -= add;
      }
    }
  }

  return lines.map((l, idx) => {
    const alloc = allocated[idx];
    const netUnit = Math.max(0, Math.round((l.unitPriceVnd * l.qty - alloc) / l.qty));
    return {
      allocatedDiscountVnd: alloc,
      netRefundableUnitVnd: netUnit,
    };
  });
}

/** What the courier still has to collect: the current order total minus the deposit paid up front. */
export function codDueVnd(
  order: Pick<OrderRow, 'payment_method' | 'grand_total_vnd' | 'deposit_required_vnd'>,
): number {
  return order.payment_method === PaymentMethod.COD
    ? Math.max(0, Number(order.grand_total_vnd) - Number(order.deposit_required_vnd))
    : 0;
}

/** Shares a COD amount between parcels by the value of their goods; the last parcel takes the rest. */
export function splitCodByParcelValue(codVnd: number, parcelValuesVnd: number[]): number[] {
  const totalValueVnd = parcelValuesVnd.reduce((sum, value) => sum + value, 0);
  let leftVnd = codVnd;
  return parcelValuesVnd.map((value, idx) => {
    const shareVnd =
      totalValueVnd > 0
        ? Math.round((codVnd * value) / totalValueVnd)
        : Math.floor(codVnd / parcelValuesVnd.length);
    const parcelCodVnd =
      idx === parcelValuesVnd.length - 1 ? leftVnd : Math.min(leftVnd, shareVnd);
    leftVnd -= parcelCodVnd;
    return parcelCodVnd;
  });
}

export function mapOrderItemRow(row: OrderItemRow): ExtendedOrderItemDTO {
  const qty = Number(row.qty);
  const unitCostSnapshotVnd =
    row.unit_cost_snapshot_vnd !== null && row.unit_cost_snapshot_vnd !== undefined
      ? Number(row.unit_cost_snapshot_vnd)
      : null;
  const cogsTotalVnd =
    row.cogs_total_vnd !== null && row.cogs_total_vnd !== undefined
      ? Number(row.cogs_total_vnd)
      : null;
  return {
    id: row.id,
    orderId: row.order_id,
    productId: row.product_id,
    variantId: row.variant_id,
    skuId: row.sku_id,
    skuCode: row.sku_code,
    sku: row.sku_code,
    productName: row.product_name,
    colorName: row.color_name,
    sizeCode: row.size_code,
    imageUrl: row.image_url,
    unitPriceVnd: Number(row.unit_price_vnd),
    allocatedDiscountVnd: Number(row.allocated_discount_vnd),
    netRefundableUnitVnd: Number(row.net_refundable_unit_vnd),
    qty,
    quantity: qty,
    cancelledQty: Number(row.cancelled_qty ?? 0),
    bundleGroupId: row.bundle_group_id,
    isReturnable: Boolean(row.is_returnable),
    ...(row.warranty_days !== undefined && row.warranty_days !== null
      ? { warrantyDays: Number(row.warranty_days) }
      : {}),
    ...(WarrantyPolicySchema.safeParse(row.warranty_policy).success
      ? { warrantyPolicy: WarrantyPolicySchema.parse(row.warranty_policy) }
      : {}),
    ...(ExchangePolicySchema.safeParse(row.exchange_policy).success
      ? { exchangePolicy: ExchangePolicySchema.parse(row.exchange_policy) }
      : {}),
    ...(row.applied_markdown_pct !== undefined && row.applied_markdown_pct !== null
      ? { appliedMarkdownPct: Number(row.applied_markdown_pct) }
      : {}),
    supplierBatchCode: row.supplier_batch_code,
    assignedWarehouseCode: row.assigned_warehouse_code ?? null,
    unitCostSnapshotVnd,
    cogsTotalVnd,
  };
}

export function mapShipmentRow(
  row: ShipmentRow,
  items: ShipmentItemDTO[] = [],
): ExtendedShipmentDTO {
  const trackingEvents = parseJsonValue<ShipmentTrackingEventDTO[]>(
    row.tracking_events_jsonb,
    [],
  );
  const labelPdfUrl = row.label_pdf_url ?? `/v1/orders/admin/shipments/${row.id}/label-pdf`;
  const qrSvgUrl = `/v1/orders/admin/shipments/${row.id}/qr-svg`;
  const codReconStatus = (row.cod_reconciliation_status ??
    (Number(row.cod_collect_vnd ?? 0) > 0
      ? CodReconciliationStatus.UNRECONCILED
      : CodReconciliationStatus.NOT_APPLICABLE)) as CodReconciliationStatus;

  return {
    id: row.id,
    orderId: row.order_id,
    warehouseCode: row.warehouse_code,
    carrier: row.carrier,
    trackingCode: row.tracking_code,
    status: row.status as ShipmentStatus,
    packPhotoUrl: row.pack_photo_url,
    codCollectVnd: Number(row.cod_collect_vnd),
    labelPdfUrl,
    qrSvgUrl,
    codReconciliationStatus: codReconStatus,
    codRemittedVnd: Number(row.cod_remitted_vnd ?? 0),
    weightGrams:
      row.weight_grams !== null && row.weight_grams !== undefined
        ? Number(row.weight_grams)
        : 500,
    items,
    trackingEvents: Array.isArray(trackingEvents) ? trackingEvents : [],
    actualFeeVnd:
      row.actual_fee_vnd !== null && row.actual_fee_vnd !== undefined
        ? Number(row.actual_fee_vnd)
        : null,
    providerMode: row.provider_mode ?? null,
    expectedDeliveryTime: toIsoString(row.expected_delivery_time),
    cancelledAt: toIsoString(row.cancelled_at),
    cancelReason: row.cancel_reason ?? null,
    createdAt:
      toIsoString(row.created_at) ?? toIsoString(row.updated_at) ?? new Date().toISOString(),
    updatedAt: toIsoString(row.updated_at) ?? new Date().toISOString(),
  };
}

export function mapOrderRow(
  row: OrderRow,
  items: ExtendedOrderItemDTO[],
  shipments: ExtendedShipmentDTO[],
  links?: {
    parentOrderCode?: string | null;
    replacementOrderId?: string | null;
    replacementOrderCode?: string | null;
  },
): ExtendedOrderDTO {
  const shippingAddress = parseJsonValue<ShippingAddressSnapshot>(row.shipping_address_jsonb, {
    recipientName: '',
    phone: row.customer_phone ?? '',
    provinceName: '',
    districtName: '',
    wardName: '',
    streetLine: '',
  });
  const packagingObj = parseJsonValue<Record<string, unknown> | null>(
    row.packaging_option_jsonb,
    null,
  );
  const paymentIntent = parseJsonValue<PaymentIntentResponseDTO | null>(
    row.payment_intent_jsonb,
    null,
  );
  const shippingTrackingEvents = parseJsonValue<ShippingTrackingEventRecord[]>(
    row.shipping_tracking_events_jsonb,
    [],
  );
  const buyerVatInfo = parseJsonValue<BuyerVatInfo | null>(row.buyer_vat_info_jsonb, null);
  const extMeta = parseJsonValue<Record<string, unknown>>(row.external_metadata_jsonb, {});
  const codConfirmedAt =
    typeof extMeta.codConfirmedAt === 'string' && extMeta.codConfirmedAt.trim()
      ? extMeta.codConfirmedAt.trim()
      : null;
  const codConfirmedBy =
    typeof extMeta.codConfirmedBy === 'string' && extMeta.codConfirmedBy.trim()
      ? extMeta.codConfirmedBy.trim()
      : null;
  const receiptNumber =
    typeof extMeta.receiptNumber === 'string' && extMeta.receiptNumber.trim()
      ? extMeta.receiptNumber.trim()
      : null;
  const hasSoftReceipt =
    typeof extMeta.hasSoftReceipt === 'boolean'
      ? extMeta.hasSoftReceipt
      : Boolean(receiptNumber || row.paid_at);
  const einvoiceStatus =
    typeof extMeta.einvoiceStatus === 'string' && extMeta.einvoiceStatus.trim()
      ? extMeta.einvoiceStatus.trim()
      : null;
  const einvoiceNumber =
    typeof extMeta.einvoiceNumber === 'string' && extMeta.einvoiceNumber.trim()
      ? extMeta.einvoiceNumber.trim()
      : null;
  const packagingFeeVnd = Number(row.packaging_fee_vnd);
  const grandTotalVnd = Number(row.grand_total_vnd);
  const depositRequiredVnd = Number(row.deposit_required_vnd);
  const primaryShipment = shipments.find((s) => !s.cancelledAt) ?? shipments[0] ?? null;

  return {
    id: row.id,
    orderCode: row.order_code,
    userId: row.user_id,
    guestSessionId: row.guest_session_id,
    customerEmail: row.customer_email,
    customerPhone: row.customer_phone,
    orderChannel: (row.order_channel ?? OrderChannel.STOREFRONT) as OrderChannel,
    externalOrderSn: row.external_order_sn ?? null,
    campaignId: row.campaign_id ?? null,
    seedingAffiliateId: row.seeding_affiliate_id ?? null,
    seedingCogsVnd: Math.max(0, Math.round(Number(row.seeding_cogs_vnd ?? 0))),
    createdByStaffId: row.created_by_staff_id ?? null,
    parentOrderId: row.parent_order_id ?? null,
    parentOrderCode: links?.parentOrderCode ?? null,
    sourceRmaId: row.source_rma_id ?? null,
    editVersion: Math.max(1, Number(row.edit_version ?? 1)),
    replacementOrderId: links?.replacementOrderId ?? null,
    replacementOrderCode: links?.replacementOrderCode ?? null,
    internalNote: row.internal_note ?? null,
    status: row.status as OrderStatus,
    paymentMethod: row.payment_method as PaymentMethod,
    shippingMethod: row.shipping_method as ShippingMethod,
    shippingAddress,
    deliveryDate: row.delivery_date,
    deliverySlot: row.delivery_slot,
    packagingOptionId:
      packagingObj && typeof packagingObj.id === 'string' ? packagingObj.id : null,
    packagingPriceVnd: packagingFeeVnd,
    packagingFeeVnd,
    giftNote: row.gift_note,
    voucherCode: row.voucher_code,
    shippingPromoCode: row.shipping_voucher_code ?? null,
    subtotalVnd: Number(row.subtotal_vnd),
    comboDiscountVnd: Number(row.combo_discount_vnd),
    voucherDiscountVnd: Number(row.voucher_discount_vnd),
    vipDiscountPct: Math.max(0, Math.trunc(Number(row.vip_discount_pct ?? 0))),
    vipDiscountVnd: Math.max(0, Math.round(Number(row.vip_discount_vnd ?? 0))),
    loyaltyPointsUsed: Math.max(0, Math.trunc(Number(row.loyalty_points_used ?? 0))),
    loyaltyDiscountVnd: Math.max(0, Math.round(Number(row.loyalty_discount_vnd ?? 0))),
    shippingDiscountVnd: Math.max(0, Math.round(Number(row.shipping_discount_vnd ?? 0))),
    shippingFeeVnd: Number(row.shipping_fee_vnd),
    utmSource: row.utm_source ?? null,
    utmMedium: row.utm_medium ?? null,
    utmCampaign: row.utm_campaign ?? null,
    utmContent: row.utm_content ?? null,
    affiliateCode: row.affiliate_code ?? null,
    referralCode: row.referral_code ?? null,
    landingPath: row.landing_path ?? null,
    shippingActualFeeVnd:
      row.shipping_actual_fee_vnd !== null && row.shipping_actual_fee_vnd !== undefined
        ? Number(row.shipping_actual_fee_vnd)
        : null,
    shippingProviderMode: row.shipping_provider_mode ?? null,
    shippingTrackingEvents: Array.isArray(shippingTrackingEvents) ? shippingTrackingEvents : [],
    totalAmountVnd: grandTotalVnd,
    grandTotalVnd,
    totalVnd: grandTotalVnd,
    codDepositRequiredVnd: depositRequiredVnd,
    codConfirmedAt,
    codConfirmedBy,
    depositRequiredVnd,
    latePaymentRefunded: Boolean(row.late_payment_refunded),
    reservationId: row.reservation_id,
    reservationExpiresAt: toIsoString(row.reservation_expires_at),
    paidAt: toIsoString(row.paid_at),
    deliveredAt: toIsoString(row.delivered_at),
    completedAt: toIsoString(row.completed_at),
    completedBy: row.completed_by ?? null,
    cancelledAt: toIsoString(row.cancelled_at),
    cancelReason: row.cancel_reason,
    cancelledBy: row.cancelled_by ?? null,
    items,
    shipment: primaryShipment,
    shipments,
    paymentIntent,
    hasSoftReceipt,
    receiptNumber,
    einvoiceStatus,
    einvoiceNumber,
    vatInvoiceRequested: Boolean(row.vat_invoice_requested),
    buyerVatInfo,
    vatRequestDeadlineAt: toIsoString(row.vat_request_deadline_at),
    createdAt: toIsoString(row.created_at) ?? new Date().toISOString(),
    updatedAt: toIsoString(row.updated_at) ?? new Date().toISOString(),
  };
}

export function extractAttributionFields(input: {
  utmSource?: string | null;
  utmMedium?: string | null;
  utmCampaign?: string | null;
  utmContent?: string | null;
  affiliateCode?: string | null;
  referralCode?: string | null;
  landingPath?: string | null;
  attribution?: {
    utmSource?: string | null;
    utmMedium?: string | null;
    utmCampaign?: string | null;
    utmContent?: string | null;
    affiliateCode?: string | null;
    referralCode?: string | null;
    landingPath?: string | null;
  };
}): {
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  utmContent: string | null;
  affiliateCode: string | null;
  referralCode: string | null;
  landingPath: string | null;
} {
  const clean = (val: string | null | undefined, max: number, upper = false): string | null => {
    if (!val || val.trim().length === 0) return null;
    const trimmed = val.trim().slice(0, max);
    return upper ? trimmed.toUpperCase() : trimmed;
  };
  const nested = input.attribution;
  return {
    utmSource: clean(input.utmSource ?? nested?.utmSource, 80),
    utmMedium: clean(input.utmMedium ?? nested?.utmMedium, 80),
    utmCampaign: clean(input.utmCampaign ?? nested?.utmCampaign, 120),
    utmContent: clean(input.utmContent ?? nested?.utmContent, 120),
    affiliateCode: clean(input.affiliateCode ?? nested?.affiliateCode, 40, true),
    referralCode: clean(input.referralCode ?? nested?.referralCode, 40, true),
    landingPath: clean(input.landingPath ?? nested?.landingPath, 1000),
  };
}
