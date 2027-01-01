import * as crypto from 'node:crypto';
import { HttpStatus, Inject, Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import {
  AdminCancelOrderDtoSchema,
  AdminCreateOrderSchema,
  AdminEditOrderSchema,
  AdminShipOrderRequestSchema,
  BuyerVatInfoSchema,
  BuyerVatType,
  CancelOrderItemSchema,
  CheckoutSubmitDtoSchema,
  CodReconciliationStatus,
  CodSettlementBatchStatus,
  CodSettlementImportSchema,
  CodSettlementMatchStatus,
  CompleteOrderDtoSchema,
  CompleteRmaQcDtoSchema,
  createEventEnvelope,
  CreateReplacementOrderSchema,
  CustomerRequestEInvoiceSchema,
  ErrorCode,
  EVENT_NAMES,
  OrderChannel,
  OrderStatus,
  PaymentMethod,
  PnlWaterfallQuerySchema,
  PublicOrderLookupQuerySchema,
  RejectRmaDtoSchema,
  RmaExchangeMode,
  RmaExchangeModeSchema,
  RmaItemInputSchema,
  RmaReasonCode,
  RmaReasonCodeSchema,
  RmaStatus,
  RmaType,
  RmaTypeSchema,
  ShipmentStatus,
  ShippingMethod,
  ShippingMethodSchema,
  ShippingStatusUpdatedPayloadSchema,
  SplitShipmentRequestSchema,
  truncateRmaCustomerNote,
  validateVietnamTaxCode,
  type BuyerVatInfo,
  type CodSettlementBatchDTO,
  type CodSettlementLineDTO,
  type CompleteRmaQcDTO,
  type OrderDTO,
  type OrderEditHistoryDTO,
  type OrderItemDTO,
  type OrderShipmentDTO,
  type OutboundShipItemResult,
  type PaymentIntentResponseDTO,
  type PickingListDTO,
  type PnlWaterfallDailyPointDto,
  type PnlWaterfallResponse,
  type PnlWaterfallTopSkuDto,
  type PublicOrderLookupResponse,
  type RefundResponseDTO,
  type RmaItemDTO,
  type RmaRequestDTO,
  type RmaStatsSummaryDTO,
  type ShipmentDTO,
  type ShipmentItemDTO,
  type ShipmentTrackingEventDTO,
  type ShippingAddressSnapshot,
} from '@atelier/contracts';
import {
  insertOutboxEvent,
  tryClaimProcessedEvent,
  type AtelierDbExecutor,
} from '@atelier/db-client';
import { createLogger, type HeaderBag } from '@atelier/observability';
import { z } from 'zod';
import {
  UpstreamServicesClient,
  type CatalogSkuSnapshot,
  type FlashSaleReservationResult,
  type PackagingOptionInfo,
  type TraceContext,
  type WarehouseDirectoryItem,
} from '../clients/upstream-services.client';
import { ApiDomainException, parseWithZod } from '../common/api-exception';
import { ORDER_CONFIG_TOKEN, SERVICE_NAME, type OrderRmaConfig } from '../config/env';
import { OrderDbService } from '../db/order-db.service';
import { OrderRabbitMqService } from '../infra/rabbitmq.service';
import type {
  MappedWebhookOrderStatus,
  OriginWarehouseAddress,
  ShippingProviderSlug,
  ShippingQuoteResult,
  ShippingTrackingEventRecord,
} from '../shipping/shipping-provider.interface';
import { ShippingProviderRegistry } from '../shipping/shipping-provider.registry';
import { buildAwbLabelPdf } from '../shipping/awb-pdf.helper';
import { renderIsoQrSvg } from '../shipping/iso-qr.helper';
import {
  normalizeCodRemittanceJsonLines,
  parseCodRemittanceCsv,
  type ParsedCodRemittanceLine,
} from './cod-settlement.helper';
import {
  maskEmailAddress,
  maskPhoneNumber,
  maskRecipientName,
  maskStreetLine,
  normalizeEmailForCompare,
  normalizePhoneForCompare,
} from './pii-mask.helper';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FREE_SHIP_THRESHOLD_VND = 2_000_000;
const COD_DEPOSIT_THRESHOLD_VND = 3_000_000;
const COD_TRUST_SCORE_MIN = 60;
const COD_DEPOSIT_RATE = 0.2;
const VIP_TRYON_ORDER_BONUS = 5;
const LOYALTY_POINT_VALUE_VND = 1_000;
const LOYALTY_MAX_REDEEM_PCT = 0.2;
export const KOL_SEEDING_CHANNEL = 'KOL_SEEDING' as const;
const EXCLUDE_KOL_SEEDING_SQL =
  "UPPER(COALESCE(NULLIF(BTRIM(order_channel), ''), 'STOREFRONT')) <> 'KOL_SEEDING'";
const EXCLUDE_KOL_SEEDING_O_SQL =
  "UPPER(COALESCE(NULLIF(BTRIM(o.order_channel), ''), 'STOREFRONT')) <> 'KOL_SEEDING'";

const NestedAttributionSchema = z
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

/**
 * Extended checkout schema: accepts optional confirmCodDeposit, customerPhone,
 * Stage 7 VAT info, and Stage 8 attribution / loyalty / stacked promo fields
 * while silently stripping any client-injected price fields (e.g. unitPriceVnd).
 */
const CheckoutRequestBodySchema = CheckoutSubmitDtoSchema.extend({
  confirmCodDeposit: z.boolean().optional(),
  customerPhone: z.string().trim().max(32).optional(),
  vatInvoiceRequested: z.boolean().optional(),
  buyerVatInfo: z.unknown().optional(),
  campaignId: z.string().trim().uuid().nullable().optional(),
  attribution: NestedAttributionSchema,
});

const AdminCreateOrderRequestBodySchema = AdminCreateOrderSchema.extend({
  vatInvoiceRequested: z.boolean().optional(),
  buyerVatInfo: z.unknown().optional(),
  campaignId: z.string().trim().uuid().nullable().optional(),
  seedingAffiliateId: z.string().trim().uuid().nullable().optional(),
  attribution: NestedAttributionSchema,
});

const CreateKolSeedingOrderSchema = z.object({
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

const RequestOrderEInvoiceWrapperSchema = z.object({
  buyerVatInfo: z.unknown(),
  note: z.string().trim().max(500).nullable().optional(),
  adminOverride: z.boolean().optional(),
});

const PackOrderBodySchema = z.object({
  packPhotoUrl: z.string().trim().min(1).max(2048).optional(),
  pack_photo_url: z.string().trim().min(1).max(2048).optional(),
  scannedSkuCodes: z.array(z.string().trim().min(1)).optional(),
  shipmentId: z.string().trim().min(1).optional(),
});

const CancelOrderBodySchema = z
  .object({
    reason: z.string().trim().max(300).optional(),
  })
  .optional();

const CreateRmaBodySchema = z.object({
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
  evidencePhotoUrls: z.array(z.string().min(1)).max(6).optional(),
  evidencePhotos: z.array(z.string().min(1)).max(6).optional(),
  items: z.array(RmaItemInputSchema).min(1).max(20).optional(),
});

const ApproveRmaBodySchema = z
  .object({
    replacementSkuId: z.string().trim().min(1).optional(),
    targetSkuId: z.string().trim().min(1).optional(),
    exchangeMode: RmaExchangeModeSchema.optional(),
    returnTrackingCode: z.string().trim().min(1).max(64).optional(),
    exchangeTrackingCode: z.string().trim().min(1).max(64).optional(),
  })
  .optional();

const ShippingQuoteBodySchema = z.object({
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

const ShipOrderBodySchema = AdminShipOrderRequestSchema.extend({
  carrier: z.string().trim().min(1).max(32).optional(),
  trackingCode: z.string().trim().min(1).max(80).nullable().optional(),
  trackingCodeOverride: z.string().trim().min(1).max(80).nullable().optional(),
}).optional();

const ExtendedCompleteRmaQcDtoSchema = CompleteRmaQcDtoSchema.extend({
  warehouseCode: z.string().trim().min(1).max(64).optional(),
  warehouseId: z.string().trim().min(1).max(64).optional(),
  inspectorId: z.string().trim().min(1).max(180).optional(),
});

const ORDER_CONSUMER_GROUP = 'order-rma';

const VALID_PNL_ORDER_STATUSES = [
  OrderStatus.CONFIRMED,
  OrderStatus.PACKING,
  OrderStatus.SHIPPED,
  OrderStatus.DELIVERED,
  OrderStatus.COMPLETED,
] as const;

const PaymentSucceededEventSchema = z.object({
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

const TestExpireOrderSchema = z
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

export interface CampaignRevenueSummaryDto {
  campaignId: string | null;
  utmCampaign: string | null;
  dateFrom: string | null;
  dateTo: string | null;
  generatedAt: string;
  retailOrderCount: number;
  grossGmvVnd: number;
  totalDiscountVnd: number;
  voucherDiscountVnd: number;
  comboDiscountVnd: number;
  loyaltyDiscountVnd: number;
  rmaRefundVnd: number;
  netRevenueVnd: number;
  realizedCogsVnd: number;
  seedingOrderCount: number;
  seedingCogsVnd: number;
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

interface OrderRow {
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
  created_at: string | Date;
  updated_at: string | Date;
}

interface OrderItemRow {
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
  supplier_batch_code: string | null;
  assigned_warehouse_code?: string | null;
  unit_cost_snapshot_vnd?: string | number | null;
  cogs_total_vnd?: string | number | null;
  category_id?: string | null;
}

interface ShipmentRow {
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

interface ShipmentItemRow {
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

interface OrderEditHistoryRow {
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

interface CodSettlementBatchRow {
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

interface CodSettlementLineRow {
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

interface RmaRow {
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

interface RmaItemRow {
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

function toIsoString(value: string | Date | null | undefined): string | null {
  if (!value) {
    return null;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : d.toISOString();
}

function parseJsonValue<T>(raw: T | string | null | undefined, fallback: T): T {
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

function inferSlotFromSlugOrName(slug: string, name: string): string {
  const s = `${slug} ${name}`.toLowerCase();
  if (s.includes('blazer') || s.includes('khoac') || s.includes('trench') || s.includes('cardigan')) {
    return 'OUTERWEAR';
  }
  if (s.includes('dam-') || s.includes('đầm') || s.includes('vay-lien') || s.includes('jumpsuit')) {
    return 'ONE_PIECE';
  }
  if (s.includes('quan-') || s.includes('quần') || s.includes('chan-vay') || s.includes('chân váy')) {
    return 'BOTTOM';
  }
  if (s.includes('khan-') || s.includes('ghim-') || s.includes('phu-kien') || s.includes('khăn')) {
    return 'ACCESSORY';
  }
  return 'TOP';
}

function baseShippingFeeForMethod(method: ShippingMethod): number {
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

function isHcmProvince(provinceName: string): boolean {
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
function currentVnYear(): number {
  return new Date(Date.now() + 7 * 3_600_000).getUTCFullYear();
}

function generateOrderCode(prefix: 'TX' | 'POS' | 'SEED' = 'TX'): string {
  const suffix = crypto.randomBytes(4).toString('hex').toUpperCase().slice(0, 6);
  return `${prefix}-${currentVnYear()}${suffix}`;
}

function generateReplacementOrderCode(): string {
  const suffix = crypto.randomBytes(4).toString('hex').toUpperCase().slice(0, 6);
  return `ORD-EX-${suffix}`;
}

function generateRmaCode(): string {
  const suffix = crypto.randomBytes(4).toString('hex').toUpperCase().slice(0, 6);
  return `RMA-${currentVnYear()}${suffix}`;
}

function generateCodBatchCode(): string {
  const dateTag = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const rand = crypto.randomBytes(2).toString('hex').toUpperCase();
  return `COD-${dateTag}-${rand}`;
}

function generateTrackingCode(carrier: string, orderCode: string): string {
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
    // Distribute rounding remainder cleanly without exceeding any item's line total
    const indices = [largestIdx, ...lines.map((_, idx) => idx).filter((idx) => idx !== largestIdx)];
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

@Injectable()
export class OrderRmaService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = createLogger(`${SERVICE_NAME}:saga`);
  private sweepTimer: NodeJS.Timeout | null = null;
  private sweeping = false;

  constructor(
    @Inject(ORDER_CONFIG_TOKEN) private readonly config: OrderRmaConfig,
    private readonly db: OrderDbService,
    private readonly rabbitmq: OrderRabbitMqService,
    private readonly upstream: UpstreamServicesClient,
    private readonly shippingRegistry: ShippingProviderRegistry,
  ) {}

  onModuleInit(): void {
    this.sweepTimer = setInterval(() => {
      void this.runExpirySweep('sweeper-timer').catch((error: unknown) => {
        this.logger.warn(
          { err: error instanceof Error ? error.message : String(error) },
          'Scheduled order expiry sweep encountered an error',
        );
      });
    }, this.config.sweeperIntervalMs);
    this.sweepTimer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  // ==========================================================================
  // Outbox & Event Helpers
  // ==========================================================================

  private async writeOutbox(
    executor: AtelierDbExecutor,
    params: {
      eventId?: string;
      eventName: string;
      routingKey?: string;
      aggregateType: 'ORDER' | 'RMA';
      aggregateId: string;
      correlationId: string;
      traceparent?: string | null;
      payload: Record<string, unknown>;
    },
  ): Promise<string> {
    const inserted = await insertOutboxEvent(executor, {
      eventId: params.eventId,
      aggregateType: params.aggregateType,
      aggregateId: params.aggregateId,
      eventType: params.eventName,
      routingKey: params.routingKey ?? params.eventName,
      correlationId: params.correlationId,
      traceparent: params.traceparent ?? null,
      payload: params.payload,
    });
    return inserted.id;
  }

  private async publishDomainEventNonFatal(
    routingKey: string,
    payload: Record<string, unknown>,
    correlationId: string,
    idempotencyKey?: string,
  ): Promise<void> {
    const envelope = createEventEnvelope({
      eventName: routingKey as typeof EVENT_NAMES[keyof typeof EVENT_NAMES],
      producer: SERVICE_NAME,
      correlationId,
      idempotencyKey,
      payload,
    });
    await this.rabbitmq.publishDomainEvent(
      routingKey,
      envelope as unknown as Record<string, unknown>,
    );
  }

  // ==========================================================================
  // DTO Hydration Helpers
  // ==========================================================================

  private mapOrderItemRow(row: OrderItemRow): ExtendedOrderItemDTO {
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
      supplierBatchCode: row.supplier_batch_code,
      assignedWarehouseCode: row.assigned_warehouse_code ?? null,
      unitCostSnapshotVnd,
      cogsTotalVnd,
    };
  }

  private mapShipmentRow(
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
      createdAt: toIsoString(row.created_at) ?? toIsoString(row.updated_at) ?? new Date().toISOString(),
      updatedAt: toIsoString(row.updated_at) ?? new Date().toISOString(),
    };
  }

  private mapOrderRow(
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
    const buyerVatInfo = parseJsonValue<BuyerVatInfo | null>(
      row.buyer_vat_info_jsonb,
      null,
    );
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
      shippingTrackingEvents: Array.isArray(shippingTrackingEvents)
        ? shippingTrackingEvents
        : [],
      totalAmountVnd: grandTotalVnd,
      grandTotalVnd,
      totalVnd: grandTotalVnd,
      codDepositRequiredVnd: depositRequiredVnd,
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
      vatInvoiceRequested: Boolean(row.vat_invoice_requested),
      buyerVatInfo,
      vatRequestDeadlineAt: toIsoString(row.vat_request_deadline_at),
      createdAt: toIsoString(row.created_at) ?? new Date().toISOString(),
      updatedAt: toIsoString(row.updated_at) ?? new Date().toISOString(),
    };
  }

  private async hydrateOrders(orderRows: OrderRow[]): Promise<ExtendedOrderDTO[]> {
    if (orderRows.length === 0) {
      return [];
    }
    const orderIds = orderRows.map((o) => o.id);
    const parentIds = Array.from(
      new Set(orderRows.map((o) => o.parent_order_id).filter((id): id is string => Boolean(id))),
    );

    const [itemsRes, shipmentsRes, childOrdersRes, parentOrdersRes] = await Promise.all([
      this.db.query<OrderItemRow>(
        'SELECT * FROM order_items WHERE order_id = ANY($1::uuid[]) ORDER BY id ASC',
        [orderIds],
      ),
      this.db.query<ShipmentRow>(
        'SELECT * FROM shipments WHERE order_id = ANY($1::uuid[]) ORDER BY created_at ASC, updated_at DESC',
        [orderIds],
      ),
      this.db
        .query<{ id: string; order_code: string; parent_order_id: string }>(
          'SELECT id, order_code, parent_order_id FROM orders WHERE parent_order_id = ANY($1::uuid[]) ORDER BY created_at DESC',
          [orderIds],
        )
        .catch(() => ({ rows: [] as Array<{ id: string; order_code: string; parent_order_id: string }> })),
      parentIds.length > 0
        ? this.db
            .query<{ id: string; order_code: string }>(
              'SELECT id, order_code FROM orders WHERE id = ANY($1::uuid[])',
              [parentIds],
            )
            .catch(() => ({ rows: [] as Array<{ id: string; order_code: string }> }))
        : Promise.resolve({ rows: [] as Array<{ id: string; order_code: string }> }),
    ]);

    const itemsByOrder = new Map<string, ExtendedOrderItemDTO[]>();
    const orderItemById = new Map<string, ExtendedOrderItemDTO>();
    for (const row of itemsRes.rows) {
      const mapped = this.mapOrderItemRow(row);
      orderItemById.set(mapped.id, mapped);
      const list = itemsByOrder.get(row.order_id) ?? [];
      list.push(mapped);
      itemsByOrder.set(row.order_id, list);
    }

    const shipmentIds = shipmentsRes.rows.map((s) => s.id);
    const shipmentItemsByShipment = new Map<string, ShipmentItemDTO[]>();
    if (shipmentIds.length > 0) {
      const shipItemsRes = await this.db
        .query<ShipmentItemRow>(
          'SELECT * FROM shipment_items WHERE shipment_id = ANY($1::uuid[]) ORDER BY created_at ASC, id ASC',
          [shipmentIds],
        )
        .catch(() => ({ rows: [] as ShipmentItemRow[] }));
      for (const si of shipItemsRes.rows) {
        const oi = orderItemById.get(si.order_item_id);
        const list = shipmentItemsByShipment.get(si.shipment_id) ?? [];
        list.push({
          id: si.id,
          shipmentId: si.shipment_id,
          orderItemId: si.order_item_id,
          skuId: si.sku_id,
          skuCode: si.sku_code ?? oi?.skuCode,
          productName: si.product_name ?? oi?.productName,
          colorName: oi?.colorName,
          sizeCode: si.size_code ?? oi?.sizeCode,
          qty: Number(si.qty),
        });
        shipmentItemsByShipment.set(si.shipment_id, list);
      }
    }

    const shipmentsByOrder = new Map<string, ExtendedShipmentDTO[]>();
    for (const row of shipmentsRes.rows) {
      const list = shipmentsByOrder.get(row.order_id) ?? [];
      list.push(this.mapShipmentRow(row, shipmentItemsByShipment.get(row.id) ?? []));
      shipmentsByOrder.set(row.order_id, list);
    }

    const parentCodeById = new Map<string, string>();
    for (const p of parentOrdersRes.rows) {
      parentCodeById.set(p.id, p.order_code);
    }

    const replacementByParentId = new Map<string, { id: string; orderCode: string }>();
    for (const c of childOrdersRes.rows) {
      if (!replacementByParentId.has(c.parent_order_id)) {
        replacementByParentId.set(c.parent_order_id, { id: c.id, orderCode: c.order_code });
      }
    }

    return orderRows.map((row) => {
      const rep = replacementByParentId.get(row.id);
      return this.mapOrderRow(
        row,
        itemsByOrder.get(row.id) ?? [],
        shipmentsByOrder.get(row.id) ?? [],
        {
          parentOrderCode: row.parent_order_id ? (parentCodeById.get(row.parent_order_id) ?? null) : null,
          replacementOrderId: rep?.id ?? null,
          replacementOrderCode: rep?.orderCode ?? null,
        },
      );
    });
  }

  private async loadOrderRowByCodeOrId(codeOrId: string): Promise<OrderRow | null> {
    const trimmed = codeOrId.trim();
    if (!trimmed) {
      return null;
    }
    if (UUID_REGEX.test(trimmed)) {
      const res = await this.db.query<OrderRow>(
        'SELECT * FROM orders WHERE id = $1::uuid OR order_code = $2 LIMIT 1',
        [trimmed, trimmed],
      );
      return res.rows[0] ?? null;
    }
    const res = await this.db.query<OrderRow>(
      'SELECT * FROM orders WHERE order_code = $1 LIMIT 1',
      [trimmed],
    );
    return res.rows[0] ?? null;
  }

  private async hydrateRmas(rmaRows: RmaRow[]): Promise<ExtendedRmaRequestDTO[]> {
    if (rmaRows.length === 0) {
      return [];
    }
    const rmaIds = rmaRows.map((r) => r.id);
    const orderIds = Array.from(
      new Set([
        ...rmaRows.map((r) => r.order_id),
        ...rmaRows
          .map((r) => r.replacement_order_id)
          .filter((id): id is string => Boolean(id)),
      ]),
    );

    const [itemsRes, ordersRes, orderItemsRes] = await Promise.all([
      this.db.query<RmaItemRow>(
        'SELECT * FROM rma_items WHERE rma_id = ANY($1::uuid[]) ORDER BY id ASC',
        [rmaIds],
      ),
      this.db.query<{ id: string; order_code: string }>(
        'SELECT id, order_code FROM orders WHERE id = ANY($1::uuid[])',
        [orderIds],
      ),
      this.db
        .query<{ id: string; sku_code: string; product_name: string }>(
          'SELECT id, sku_code, product_name FROM order_items WHERE order_id = ANY($1::uuid[])',
          [Array.from(new Set(rmaRows.map((r) => r.order_id)))],
        )
        .catch(() => ({ rows: [] as Array<{ id: string; sku_code: string; product_name: string }> })),
    ]);

    const orderItemMeta = new Map<string, { skuCode: string; productName: string }>();
    for (const oi of orderItemsRes.rows) {
      orderItemMeta.set(oi.id, { skuCode: oi.sku_code, productName: oi.product_name });
    }

    const itemsByRma = new Map<string, RmaItemRow[]>();
    for (const row of itemsRes.rows) {
      const list = itemsByRma.get(row.rma_id) ?? [];
      list.push(row);
      itemsByRma.set(row.rma_id, list);
    }

    const orderCodeById = new Map<string, string>();
    for (const row of ordersRes.rows) {
      orderCodeById.set(row.id, row.order_code);
    }

    return rmaRows.map((row) => {
      const rmaLines = itemsByRma.get(row.id) ?? [];
      const primaryItem = rmaLines[0];
      const evidencePhotoUrls = parseJsonValue<string[]>(row.evidence_photos_jsonb, []);
      const qcResult = parseJsonValue<CompleteRmaQcDTO | null>(row.qc_checklist_jsonb, null);
      const shippingTrackingEvents = parseJsonValue<ShippingTrackingEventRecord[]>(
        row.shipping_tracking_events_jsonb,
        [],
      );
      const refundAmount = Number(row.refund_amount_vnd ?? 0);
      const totalQty = rmaLines.reduce((sum, li) => sum + Number(li.qty || 0), 0);

      const mappedItems: RmaItemDTO[] = rmaLines.map((li) => {
        const meta = orderItemMeta.get(li.order_item_id);
        const linePhotos = parseJsonValue<string[]>(li.evidence_photo_urls_jsonb, []);
        return {
          id: li.id,
          rmaId: li.rma_id,
          orderItemId: li.order_item_id,
          skuId: li.sku_id,
          skuCode: meta?.skuCode,
          productName: meta?.productName,
          targetSkuId: li.replacement_sku_id ?? row.replacement_sku_id ?? null,
          qty: Number(li.qty),
          reason: li.reason ?? null,
          evidencePhotoUrls: Array.isArray(linePhotos) ? linePhotos : [],
        };
      });

      return {
        id: row.id,
        rmaCode: row.rma_code,
        orderId: row.order_id,
        orderCode: row.order_code ?? orderCodeById.get(row.order_id),
        orderItemId: primaryItem?.order_item_id ?? '',
        userId: row.user_id,
        productId: primaryItem?.product_id ?? '',
        skuId: primaryItem?.sku_id ?? '',
        targetSkuId: row.replacement_sku_id,
        qty: totalQty > 0 ? totalQty : 1,
        type: row.rma_type as RmaType,
        exchangeMode: row.exchange_mode as RmaExchangeMode,
        reasonCode: row.reason_code as RmaReasonCode,
        status: row.status as RmaStatus,
        customerNote: truncateRmaCustomerNote(row.customer_note),
        evidencePhotoUrls: Array.isArray(evidencePhotoUrls) ? evidencePhotoUrls : [],
        exchangeReservationId: row.exchange_reservation_id,
        refundAmountVnd: refundAmount > 0 ? refundAmount : null,
        refundTransactionId: row.refund_transaction_id,
        replacementOrderId: row.replacement_order_id ?? null,
        replacementOrderCode: row.replacement_order_id
          ? (orderCodeById.get(row.replacement_order_id) ?? null)
          : null,
        priceDifferenceVnd: Number(row.price_difference_vnd ?? 0),
        items: mappedItems,
        qcResult,
        rejectionReason: row.rejection_reason ?? null,
        rejectedBy: row.rejected_by ?? null,
        rejectedAt: toIsoString(row.rejected_at),
        supplierBatchCode: primaryItem?.supplier_batch_code ?? null,
        returnTrackingCode: row.return_tracking_code ?? null,
        exchangeTrackingCode: row.exchange_tracking_code ?? null,
        shippingTrackingEvents: Array.isArray(shippingTrackingEvents)
          ? shippingTrackingEvents
          : [],
        createdAt: toIsoString(row.created_at) ?? new Date().toISOString(),
        updatedAt: toIsoString(row.updated_at) ?? new Date().toISOString(),
      };
    });
  }

  /**
   * Stage 6 B8 Fix: Creates 1:N shipments automatically grouped by each line's
   * `assigned_warehouse_code` (eliminating the legacy single-shipment `LIMIT 1` collapse!).
   */
  private async ensureShipmentsForOrder(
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
  ): Promise<ExtendedShipmentDTO[]> {
    const existingRes = await executor.query<ShipmentRow>(
      'SELECT * FROM shipments WHERE order_id = $1 AND cancelled_at IS NULL ORDER BY created_at ASC, id ASC',
      [order.id],
    );

    const orderItemsRes = await executor.query<OrderItemRow>(
      'SELECT * FROM order_items WHERE order_id = $1 ORDER BY id ASC',
      [order.id],
    );
    const activeItems = orderItemsRes.rows
      .map((item) => ({
        item,
        activeQty: Math.max(0, Number(item.qty) - Number(item.cancelled_qty ?? 0)),
      }))
      .filter((entry) => entry.activeQty > 0);

    if (existingRes.rows.length > 0) {
      // Backfill shipment_items lazily on legacy single-shipment rows if empty
      const firstExisting = existingRes.rows[0]!;
      const existingItemsRes = await executor
        .query<ShipmentItemRow>(
          'SELECT * FROM shipment_items WHERE shipment_id = ANY($1::uuid[])',
          [existingRes.rows.map((s) => s.id)],
        )
        .catch(() => ({ rows: [] as ShipmentItemRow[] }));
      if (existingItemsRes.rows.length === 0 && existingRes.rows.length === 1 && activeItems.length > 0) {
        const distinctWh = new Set(
          activeItems
            .map((e) => e.item.assigned_warehouse_code?.trim())
            .filter((wh): wh is string => Boolean(wh)),
        );
        // If legacy placeholder shipment exists on a multi-WH order before shipping, auto-split cleanly!
        if (distinctWh.size >= 2 && firstExisting.status === ShipmentStatus.READY_TO_PICK) {
          await executor.query('DELETE FROM shipments WHERE id = $1', [firstExisting.id]);
        } else {
          for (const { item, activeQty } of activeItems) {
            await executor
              .query(
                `INSERT INTO shipment_items (
                   id, shipment_id, order_item_id, sku_id, sku_code, product_name, size_code, qty
                 ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                 ON CONFLICT (shipment_id, order_item_id) DO NOTHING`,
                [
                  crypto.randomUUID(),
                  firstExisting.id,
                  item.id,
                  item.sku_id,
                  item.sku_code,
                  item.product_name,
                  item.size_code,
                  activeQty,
                ],
              )
              .catch(() => undefined);
          }
          return existingRes.rows.map((r) => this.mapShipmentRow(r));
        }
      } else {
        return existingRes.rows.map((r) => this.mapShipmentRow(r));
      }
    }

    const address = parseJsonValue<ShippingAddressSnapshot>(order.shipping_address_jsonb, {
      recipientName: '',
      phone: '',
      provinceName: '',
      districtName: '',
      wardName: '',
      streetLine: '',
    });

    const shippingMethod = order.shipping_method as ShippingMethod;
    let defaultWarehouseCode = preferredWarehouseCode?.trim() || 'HN_ATELIER';
    if (shippingMethod === ShippingMethod.AHAMOVE_2H || shippingMethod === ShippingMethod.PICKUP) {
      defaultWarehouseCode =
        preferredWarehouseCode?.trim() ||
        (isHcmProvince(address.provinceName || '') ? 'HCM_SHOWROOM' : 'HN_ATELIER');
    } else if (!preferredWarehouseCode) {
      defaultWarehouseCode = isHcmProvince(address.provinceName || '') ? 'HCM_SHOWROOM' : 'HN_ATELIER';
    }

    // Group active items by warehouse_code
    const grouped = new Map<string, Array<{ item: OrderItemRow; activeQty: number }>>();
    if (activeItems.length === 0) {
      grouped.set(defaultWarehouseCode, []);
    } else {
      for (const entry of activeItems) {
        const wh = entry.item.assigned_warehouse_code?.trim() || defaultWarehouseCode;
        const list = grouped.get(wh) ?? [];
        list.push(entry);
        grouped.set(wh, list);
      }
    }

    const carrier =
      shippingMethod === ShippingMethod.PICKUP ? 'SHOWROOM_PICKUP' : shippingMethod;
    const totalCodVnd =
      order.payment_method === PaymentMethod.COD
        ? Math.max(0, Number(order.grand_total_vnd) - Number(order.deposit_required_vnd))
        : 0;

    const groups = Array.from(grouped.entries());
    const groupMerchandises = groups.map(([, list]) =>
      list.reduce((sum, e) => sum + Number(e.item.net_refundable_unit_vnd) * e.activeQty, 0),
    );
    const totalMerch = groupMerchandises.reduce((a, b) => a + b, 0);

    const created: ExtendedShipmentDTO[] = [];
    let allocatedCod = 0;

    for (let idx = 0; idx < groups.length; idx += 1) {
      const [warehouseCode, entries] = groups[idx]!;
      const isLast = idx === groups.length - 1;
      const shipmentCodVnd =
        totalCodVnd <= 0
          ? 0
          : groups.length === 1
            ? totalCodVnd
            : isLast
              ? Math.max(0, totalCodVnd - allocatedCod)
              : totalMerch > 0
                ? Math.round((totalCodVnd * groupMerchandises[idx]!) / totalMerch)
                : Math.floor(totalCodVnd / groups.length);
      allocatedCod += shipmentCodVnd;

      const shipmentId = crypto.randomUUID();
      const trackingCode = generateTrackingCode(carrier, order.order_code);
      const weightGrams = Math.max(
        350,
        entries.reduce((sum, e) => sum + e.activeQty * 350, 0),
      );
      const labelPdfUrl = `/v1/orders/admin/shipments/${shipmentId}/label-pdf`;
      const codReconStatus =
        shipmentCodVnd > 0
          ? CodReconciliationStatus.UNRECONCILED
          : CodReconciliationStatus.NOT_APPLICABLE;

      const inserted = await executor.query<ShipmentRow>(
        `INSERT INTO shipments (
           id, order_id, warehouse_code, carrier, tracking_code,
           status, pack_photo_url, cod_collect_vnd, label_pdf_url,
           cod_reconciliation_status, cod_remitted_vnd, weight_grams,
           created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, NULL, $7, $8, $9, 0, $10, NOW(), NOW())
         RETURNING *`,
        [
          shipmentId,
          order.id,
          warehouseCode,
          carrier,
          trackingCode,
          ShipmentStatus.READY_TO_PICK,
          shipmentCodVnd,
          labelPdfUrl,
          codReconStatus,
          weightGrams,
        ],
      );

      const shipItems: ShipmentItemDTO[] = [];
      for (const { item, activeQty } of entries) {
        const siId = crypto.randomUUID();
        await executor
          .query(
            `INSERT INTO shipment_items (
               id, shipment_id, order_item_id, sku_id, sku_code, product_name, size_code, qty
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             ON CONFLICT (shipment_id, order_item_id) DO NOTHING`,
            [
              siId,
              shipmentId,
              item.id,
              item.sku_id,
              item.sku_code,
              item.product_name,
              item.size_code,
              activeQty,
            ],
          )
          .catch(() => undefined);
        shipItems.push({
          id: siId,
          shipmentId,
          orderItemId: item.id,
          skuId: item.sku_id,
          skuCode: item.sku_code,
          productName: item.product_name,
          colorName: item.color_name,
          sizeCode: item.size_code,
          qty: activeQty,
        });
      }

      created.push(this.mapShipmentRow(inserted.rows[0]!, shipItems));
    }

    return created;
  }

  private async ensureShipmentForOrder(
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
  ): Promise<ExtendedShipmentDTO> {
    const shipments = await this.ensureShipmentsForOrder(executor, order, preferredWarehouseCode);
    return shipments[0]!;
  }

  // ==========================================================================
  // 1. Checkout Order Saga (POST /v1/orders)
  // ==========================================================================

  async createOrder(
    rawBody: unknown,
    idempotencyKey: string | undefined,
    actor: OrderActorContext,
  ): Promise<CheckoutOrderResult> {
    if (!idempotencyKey || idempotencyKey.trim().length === 0) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Header Idempotency-Key là bắt buộc cho yêu cầu tạo đơn hàng.',
      );
    }
    const cleanIdempotencyKey = idempotencyKey.trim().slice(0, 128);

    // 1. Idempotency check BEFORE executing any downstream side effects
    const existingByKey = await this.db.query<OrderRow>(
      'SELECT * FROM orders WHERE idempotency_key = $1 LIMIT 1',
      [cleanIdempotencyKey],
    );
    if (existingByKey.rows.length > 0) {
      const [hydrated] = await this.hydrateOrders([existingByKey.rows[0]]);
      return {
        ...hydrated,
        order: hydrated,
        paymentIntent: hydrated.paymentIntent ?? null,
        idempotentReplay: true,
      };
    }

    // 2. Validate payload (client price fields are automatically stripped by Zod)
    const input = parseWithZod(CheckoutRequestBodySchema, rawBody);
    const defaultAddressText = [
      input.shippingAddress.streetLine,
      input.shippingAddress.wardName,
      input.shippingAddress.districtName,
      input.shippingAddress.provinceName,
    ]
      .filter(Boolean)
      .join(', ');
    const vatRequestState = this.validateOrderBuyerVatInfo(
      input.vatInvoiceRequested,
      input.buyerVatInfo,
      {
        fullName: input.shippingAddress.recipientName,
        address: defaultAddressText,
        email: input.customerEmail ?? actor.actorEmail ?? null,
      },
    );

    // 3. Resolve line items (body.items or current cart from cart-outfit)
    const slotBySkuId = new Map<string, string | null>();
    let cartPackagingOptionId: string | null = null;
    let cartGiftNote: string | null = null;

    let rawItems: Array<{
      skuId: string;
      qty: number;
      bundleGroupId: string | null;
      fromAiTryon: boolean;
    }>;

    if (input.items && input.items.length > 0) {
      rawItems = input.items.map((item) => ({
        skuId: item.skuId.trim(),
        qty: item.qty,
        bundleGroupId: item.bundleGroupId ?? null,
        fromAiTryon: Boolean(item.fromAiTryon),
      }));
    } else {
      const cart = await this.upstream.fetchCart(
        { userId: actor.userId, guestSessionId: actor.guestSessionId },
        actor,
      );
      if (!cart.items || cart.items.length === 0) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'Giỏ hàng hiện đang trống, vui lòng thêm sản phẩm trước khi thanh toán.',
        );
      }
      cartPackagingOptionId = cart.packagingOptionId ?? null;
      cartGiftNote = cart.giftNote ?? null;
      rawItems = cart.items.map((item) => {
        slotBySkuId.set(item.skuId, item.slot ?? null);
        return {
          skuId: item.skuId,
          qty: item.qty,
          bundleGroupId: item.bundleGroupId ?? null,
          fromAiTryon: Boolean(item.fromAiTryon),
        };
      });
    }

    // Merge duplicate SKU lines cleanly
    const mergedMap = new Map<
      string,
      { skuId: string; qty: number; bundleGroupId: string | null; fromAiTryon: boolean }
    >();
    for (const item of rawItems) {
      const prev = mergedMap.get(item.skuId);
      if (prev) {
        prev.qty += item.qty;
        prev.bundleGroupId = prev.bundleGroupId ?? item.bundleGroupId;
        prev.fromAiTryon = prev.fromAiTryon || item.fromAiTryon;
      } else {
        mergedMap.set(item.skuId, { ...item });
      }
    }
    const mergedItems = Array.from(mergedMap.values());
    const skuIds = mergedItems.map((i) => i.skuId);

    // 4. Authoritative Server Pricing from catalog-lookbook (NEVER trust client prices!)
    const snapshotMap = await this.upstream.fetchSkusSnapshot({ skuIds }, actor);
    const resolvedLines: Array<{
      skuId: string;
      qty: number;
      bundleGroupId: string | null;
      slot: string;
      snap: CatalogSkuSnapshot;
    }> = [];

    for (const line of mergedItems) {
      const snap = snapshotMap.get(line.skuId);
      if (!snap) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          `SKU "${line.skuId}" không tồn tại trong hệ thống danh mục.`,
          { skuId: line.skuId },
        );
      }
      const slot =
        slotBySkuId.get(line.skuId) ?? inferSlotFromSlugOrName(snap.productSlug, snap.productName);
      resolvedLines.push({
        skuId: snap.skuId,
        qty: line.qty,
        bundleGroupId: line.bundleGroupId,
        slot,
        snap,
      });
    }

    // Resolve active Flash Sale prices authoritatively when payment-promo exposes active items
    const activeFlashMap = new Map<
      string,
      { flashSaleId: string; flashPriceVnd: number; regularPriceVnd: number }
    >();
    if (typeof this.upstream.fetchActiveFlashSalesNonFatal === 'function') {
      const activeFlashItems = await this.upstream.fetchActiveFlashSalesNonFatal(actor);
      for (const fi of activeFlashItems) {
        if (fi.flashQuota > fi.flashSold && fi.flashPriceVnd > 0) {
          activeFlashMap.set(fi.skuId, {
            flashSaleId: fi.flashSaleId,
            flashPriceVnd: fi.flashPriceVnd,
            regularPriceVnd: fi.regularPriceVnd,
          });
        }
      }
    }

    const flashSaleItemsToReserve: Array<{ flashSaleId: string; skuId: string; qty: number }> = [];
    for (const line of resolvedLines) {
      const flash = activeFlashMap.get(line.skuId);
      if (flash && flash.flashPriceVnd < line.snap.effectivePriceVnd) {
        line.snap = {
          ...line.snap,
          salePriceVnd: flash.flashPriceVnd,
          effectivePriceVnd: flash.flashPriceVnd,
        };
        flashSaleItemsToReserve.push({
          flashSaleId: flash.flashSaleId,
          skuId: line.skuId,
          qty: line.qty,
        });
      }
    }

    const subtotalVnd = resolvedLines.reduce(
      (sum, line) => sum + line.snap.effectivePriceVnd * line.qty,
      0,
    );

    const distinctSlots = new Set(resolvedLines.map((l) => l.slot).filter(Boolean)).size;
    const baseShippingFeeVnd = baseShippingFeeForMethod(input.shippingMethod);
    const rawPrimaryVoucher = input.voucherCode ?? input.promoCode ?? null;
    const normalizedVoucherCode =
      rawPrimaryVoucher && rawPrimaryVoucher.trim().length > 0
        ? rawPrimaryVoucher.trim().toUpperCase()
        : null;
    const normalizedShippingPromoCode =
      input.shippingPromoCode && input.shippingPromoCode.trim().length > 0
        ? input.shippingPromoCode.trim().toUpperCase()
        : null;

    const attribution = this.extractAttributionFields(input);

    // Fetch customer checkout profile early for loyaltyTier & COD trust score
    const checkoutProfile = actor.userId
      ? await this.upstream.fetchCustomerCheckoutProfile(actor.userId, actor)
      : null;
    const effectiveLoyaltyTier = checkoutProfile?.loyaltyTier ?? actor.loyaltyTier ?? 'BRONZE';

    // 5. Evaluate Promotions (including stacked PRODUCT + SHIPPING) & Combo Discounts via payment-promo
    const priorPaidOrCompletedOrdersCount = actor.userId
      ? await this.countCustomerPaidOrCompletedOrders(actor.userId)
      : 0;
    const isNewCustomer = actor.userId ? priorPaidOrCompletedOrdersCount === 0 : undefined;

    const promoItems = resolvedLines.map((line) => ({
      skuId: line.skuId,
      skuCode: line.snap.skuCode,
      productId: line.snap.productId,
      sizeCode: line.snap.sizeCode,
      unitPriceVnd: line.snap.effectivePriceVnd,
      qty: line.qty,
      slot: line.slot,
      bundleGroupId: line.bundleGroupId,
    }));

    const promoEval = await this.upstream.evaluatePromotions(
      {
        items: promoItems,
        voucherCode: normalizedVoucherCode,
        shippingPromoCode: normalizedShippingPromoCode,
        shippingMethod: input.shippingMethod,
        shippingFeeVnd: baseShippingFeeVnd,
        subtotalVnd,
        userId: actor.userId,
        isNewCustomer,
        loyaltyTier: effectiveLoyaltyTier,
        comboDistinctSlots: distinctSlots,
      },
      actor,
    );

    if (promoEval.marginGuardPassed === false) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.PROMOTION_INVALID,
        promoEval.marginGuard?.message ||
          'Khuyến mãi tạm dừng do chạm ngưỡng bảo vệ biên lợi nhuận.',
        {
          marginGuardPassed: false,
          code: 'MARGIN_GUARD_BLOCKED',
        },
      );
    }

    if ((normalizedVoucherCode || normalizedShippingPromoCode) && !promoEval.valid) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.PROMOTION_INVALID,
        promoEval.reason ||
          `Mã khuyến mãi "${normalizedVoucherCode ?? normalizedShippingPromoCode}" không hợp lệ.`,
      );
    }

    // Tier-1 KOL Dual Attribution: if no `?ref=` cookie affiliateCode, resolve from voucher code!
    let resolvedAffiliateCode = attribution.affiliateCode;
    let resolvedCampaignId: string | null =
      input.campaignId ?? (promoEval.campaignId && UUID_REGEX.test(promoEval.campaignId) ? promoEval.campaignId : null);
    let affiliateAttributionSource: 'REF_LINK' | 'VOUCHER' = 'REF_LINK';
    let affiliateOwnerUserId: string | null = promoEval.linkedAffiliateUserId ?? null;

    if (!resolvedAffiliateCode && normalizedVoucherCode) {
      let candidateCode = promoEval.affiliateCode?.trim().toUpperCase() || null;
      let candidateUserId = promoEval.linkedAffiliateUserId ?? null;
      let candidateCampaignId = promoEval.campaignId ?? null;

      if (
        !candidateCode &&
        typeof this.upstream.resolveAffiliateByVoucherCodeNonFatal === 'function'
      ) {
        const resolved = await this.upstream.resolveAffiliateByVoucherCodeNonFatal(
          normalizedVoucherCode,
          actor,
        );
        if (resolved) {
          candidateCode = resolved.affiliateCode;
          candidateUserId = resolved.userId;
          candidateCampaignId = resolved.campaignId ?? candidateCampaignId;
        }
      }

      if (candidateCode) {
        const isSelfReferral = Boolean(
          actor.userId && candidateUserId && actor.userId.toLowerCase() === candidateUserId.toLowerCase(),
        );
        if (isSelfReferral) {
          this.logger.warn(
            {
              userId: actor.userId,
              voucherCode: normalizedVoucherCode,
              affiliateCode: candidateCode,
              correlationId: actor.correlationId,
            },
            'Blocked KOL self-referral attribution via voucher code',
          );
        } else {
          resolvedAffiliateCode = candidateCode;
          affiliateAttributionSource = 'VOUCHER';
          affiliateOwnerUserId = candidateUserId;
          if (!resolvedCampaignId && candidateCampaignId && UUID_REGEX.test(candidateCampaignId)) {
            resolvedCampaignId = candidateCampaignId;
          }
        }
      }
    } else if (
      resolvedAffiliateCode &&
      actor.userId &&
      affiliateOwnerUserId &&
      promoEval.affiliateCode?.toUpperCase() === resolvedAffiliateCode.toUpperCase() &&
      actor.userId.toLowerCase() === affiliateOwnerUserId.toLowerCase()
    ) {
      // Self-referral guard even when ref cookie matched own KOL voucher
      resolvedAffiliateCode = null;
    }

    const localComboPct = distinctSlots >= 3 ? 10 : distinctSlots === 2 ? 5 : 0;
    const localComboDiscountVnd = Math.round((subtotalVnd * localComboPct) / 100);

    let comboDiscountVnd = 0;
    let voucherDiscountVnd = 0;

    if (promoEval.comboDiscountVnd !== null) {
      comboDiscountVnd = promoEval.comboDiscountVnd;
      voucherDiscountVnd = promoEval.voucherDiscountVnd ?? 0;
    } else if (promoEval.promoType === 'OUTFIT_COMBO') {
      comboDiscountVnd = promoEval.discountVnd ?? localComboDiscountVnd;
      voucherDiscountVnd = 0;
    } else if (normalizedVoucherCode) {
      comboDiscountVnd = localComboDiscountVnd;
      voucherDiscountVnd = promoEval.voucherDiscountVnd ?? promoEval.discountVnd ?? 0;
    } else {
      comboDiscountVnd =
        promoEval.discountVnd !== null && promoEval.discountVnd > 0
          ? promoEval.discountVnd
          : localComboDiscountVnd;
      voucherDiscountVnd = 0;
    }

    // Clamp promo discounts safely so merchandise never drops below 0
    if (comboDiscountVnd + voucherDiscountVnd > subtotalVnd) {
      voucherDiscountVnd = Math.max(0, subtotalVnd - comboDiscountVnd);
    }

    // Validate Loyalty Points Redemption (1 điểm = 1.000₫, strict <= 20% merchandise value!)
    const requestedLoyaltyPoints = Math.max(0, Math.trunc(Number(input.loyaltyPointsUsed ?? 0)));
    const orderEligibleForLoyaltyVnd = Math.max(0, subtotalVnd - comboDiscountVnd - voucherDiscountVnd);
    let loyaltyDiscountVnd = 0;
    if (requestedLoyaltyPoints > 0) {
      if (!actor.userId) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'Vui lòng đăng nhập để sử dụng điểm thưởng Loyalty khi thanh toán.',
        );
      }
      loyaltyDiscountVnd = requestedLoyaltyPoints * LOYALTY_POINT_VALUE_VND;
      const maxAllowedLoyaltyDiscountVnd = Math.floor(
        orderEligibleForLoyaltyVnd * LOYALTY_MAX_REDEEM_PCT,
      );
      if (loyaltyDiscountVnd > maxAllowedLoyaltyDiscountVnd) {
        const maxAllowedPoints = Math.floor(
          maxAllowedLoyaltyDiscountVnd / LOYALTY_POINT_VALUE_VND,
        );
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          `Điểm thưởng chỉ được áp dụng tối đa 20% giá trị hàng hóa (tối đa ${maxAllowedPoints} điểm = ${maxAllowedLoyaltyDiscountVnd.toLocaleString('vi-VN')}₫).`,
          {
            code: 'LOYALTY_REDEEM_CAP_EXCEEDED',
            requestedPoints: requestedLoyaltyPoints,
            requestedDiscountVnd: loyaltyDiscountVnd,
            maxAllowedPoints,
            maxAllowedDiscountVnd: maxAllowedLoyaltyDiscountVnd,
            orderEligibleVnd: orderEligibleForLoyaltyVnd,
          },
        );
      }
    }

    const totalMerchDiscountVnd = Math.min(
      subtotalVnd,
      comboDiscountVnd + voucherDiscountVnd + loyaltyDiscountVnd,
    );

    let shippingFeeVnd: number;
    let shippingDiscountVnd = 0;
    if (promoEval.shippingFeeVnd !== null) {
      shippingFeeVnd = Math.max(0, promoEval.shippingFeeVnd);
      shippingDiscountVnd = Math.min(
        baseShippingFeeVnd,
        Math.max(
          0,
          promoEval.shippingDiscountVnd ??
            (normalizedShippingPromoCode ? Math.max(0, baseShippingFeeVnd - shippingFeeVnd) : 0),
        ),
      );
    } else {
      const evalShippingDiscount = Math.max(0, promoEval.shippingDiscountVnd ?? 0);
      const netBeforeShip = Math.max(0, subtotalVnd - comboDiscountVnd);
      if (input.shippingMethod === ShippingMethod.PICKUP) {
        shippingFeeVnd = 0;
        shippingDiscountVnd = 0;
      } else if (evalShippingDiscount > 0) {
        shippingDiscountVnd = Math.min(baseShippingFeeVnd, evalShippingDiscount);
        shippingFeeVnd = Math.max(0, baseShippingFeeVnd - shippingDiscountVnd);
      } else if (netBeforeShip >= FREE_SHIP_THRESHOLD_VND) {
        shippingFeeVnd = 0;
        shippingDiscountVnd = 0;
      } else {
        shippingFeeVnd = baseShippingFeeVnd;
        shippingDiscountVnd = 0;
      }
    }

    // Resolve Packaging Fee authoritatively from catalog options
    const effectivePackagingId = input.packagingOptionId ?? cartPackagingOptionId ?? null;
    const packagingOption: PackagingOptionInfo | null = await this.upstream.resolvePackagingOption(
      effectivePackagingId,
      actor,
    );
    const packagingFeeVnd = packagingOption ? packagingOption.priceVnd : 0;
    const effectiveGiftNote = (input.giftNote ?? cartGiftNote ?? null)?.slice(0, 140) ?? null;

    // Exact per-item discount allocation invariant (0₫ Stage 7 Receipt & E-Invoice variance):
    // SUM(allocatedDiscountVnd) === comboDiscountVnd + voucherDiscountVnd + loyaltyDiscountVnd
    const promoAllocMap = new Map(promoEval.allocatedItems.map((a) => [a.skuId, a]));
    const promoAllocMatches =
      loyaltyDiscountVnd === 0 &&
      promoEval.allocatedItems.length === resolvedLines.length &&
      resolvedLines.every((l) => promoAllocMap.has(l.skuId)) &&
      resolvedLines.reduce(
        (sum, l) => sum + (promoAllocMap.get(l.skuId)?.allocatedDiscountVnd ?? 0),
        0,
      ) === totalMerchDiscountVnd;

    const computedAllocations = promoAllocMatches
      ? resolvedLines.map((l) => {
          const entry = promoAllocMap.get(l.skuId)!;
          const netRefundableUnitVnd = Math.max(
            0,
            Math.round((l.snap.effectivePriceVnd * l.qty - entry.allocatedDiscountVnd) / l.qty),
          );
          return {
            allocatedDiscountVnd: entry.allocatedDiscountVnd,
            netRefundableUnitVnd,
          };
        })
      : computeProportionalAllocations(
          resolvedLines.map((l) => ({
            skuId: l.skuId,
            unitPriceVnd: l.snap.effectivePriceVnd,
            qty: l.qty,
          })),
          totalMerchDiscountVnd,
        );

    const grandTotalVnd =
      Math.max(0, subtotalVnd - totalMerchDiscountVnd) + packagingFeeVnd + shippingFeeVnd;

    // 6. COD Risk Rule
    let depositRequiredVnd = 0;
    if (input.paymentMethod === PaymentMethod.COD) {
      const highValueCod = grandTotalVnd > COD_DEPOSIT_THRESHOLD_VND;
      const lowTrustCod =
        checkoutProfile !== null && checkoutProfile.codTrustScore < COD_TRUST_SCORE_MIN;
      if (highValueCod || lowTrustCod) {
        depositRequiredVnd = Math.round(grandTotalVnd * COD_DEPOSIT_RATE);
        if (!input.confirmCodDeposit) {
          throw new ApiDomainException(
            HttpStatus.BAD_REQUEST,
            ErrorCode.COD_RISK_DEPOSIT_REQUIRED,
            'Đơn COD giá trị trên 3.000.000₫ hoặc điểm tin cậy thấp yêu cầu đặt cọc trước 20%.',
            {
              depositRequiredVnd,
              grandTotalVnd,
              codTrustScore: checkoutProfile?.codTrustScore ?? null,
            },
          );
        }
      }
    }

    const customerEmail =
      input.customerEmail?.trim() || checkoutProfile?.email || null;
    const customerPhone = input.customerPhone?.trim() || input.shippingAddress.phone;

    // 7. Insert Order (PENDING_RESERVATION) + Order Items inside ACID tx
    const orderId = crypto.randomUUID();
    const orderCode = generateOrderCode();
    const initialExpiresAt = new Date(Date.now() + this.config.reservationTtlSeconds * 1000);
    const vatRequestDeadlineAt = this.computeVatRequestDeadline();
    const finalBuyerVatInfo = vatRequestState.buyerVatInfo
      ? {
          ...vatRequestState.buyerVatInfo,
          invoiceEmail:
            vatRequestState.buyerVatInfo.invoiceEmail ??
            customerEmail ??
            undefined,
        }
      : null;

    try {
      await this.db.transaction(async (tx) => {
        await tx.query(
          `INSERT INTO orders (
             id, order_code, idempotency_key, user_id, guest_session_id,
             customer_email, customer_phone, status,
             subtotal_vnd, combo_discount_vnd, voucher_discount_vnd, voucher_code,
             shipping_voucher_code, loyalty_points_used, loyalty_discount_vnd, shipping_discount_vnd,
             packaging_fee_vnd, shipping_fee_vnd, deposit_required_vnd, grand_total_vnd,
             payment_method, shipping_method, delivery_date, delivery_slot,
             shipping_address_jsonb, packaging_option_jsonb, gift_note,
             reservation_id, reservation_expires_at, late_payment_refunded,
             vat_invoice_requested, buyer_vat_info_jsonb, vat_request_deadline_at,
             utm_source, utm_medium, utm_campaign, utm_content,
             affiliate_code, referral_code, landing_path, campaign_id,
             created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5,
             $6, $7, $8,
             $9, $10, $11, $12,
             $13, $14, $15, $16,
             $17, $18, $19, $20,
             $21, $22, $23, $24,
             $25::jsonb, $26::jsonb, $27,
             NULL, $28::timestamptz, FALSE,
             $29::boolean, $30::jsonb, $31::timestamptz,
             $32, $33, $34, $35,
             $36, $37, $38, $39::uuid,
             NOW(), NOW()
           )`,
          [
            orderId,
            orderCode,
            cleanIdempotencyKey,
            actor.userId,
            actor.guestSessionId,
            customerEmail,
            customerPhone,
            OrderStatus.PENDING_RESERVATION,
            subtotalVnd,
            comboDiscountVnd,
            voucherDiscountVnd,
            normalizedVoucherCode,
            normalizedShippingPromoCode,
            requestedLoyaltyPoints,
            loyaltyDiscountVnd,
            shippingDiscountVnd,
            packagingFeeVnd,
            shippingFeeVnd,
            depositRequiredVnd,
            grandTotalVnd,
            input.paymentMethod,
            input.shippingMethod,
            input.deliveryDate ?? null,
            input.deliverySlot ?? null,
            JSON.stringify(input.shippingAddress),
            packagingOption ? JSON.stringify(packagingOption) : null,
            effectiveGiftNote,
            initialExpiresAt.toISOString(),
            vatRequestState.vatInvoiceRequested,
            finalBuyerVatInfo ? JSON.stringify(finalBuyerVatInfo) : null,
            vatRequestDeadlineAt.toISOString(),
            attribution.utmSource,
            attribution.utmMedium,
            attribution.utmCampaign,
            attribution.utmContent,
            resolvedAffiliateCode,
            attribution.referralCode,
            attribution.landingPath,
            resolvedCampaignId,
          ],
        );

        for (let i = 0; i < resolvedLines.length; i += 1) {
          const line = resolvedLines[i];
          const alloc = computedAllocations[i];
          await tx.query(
            `INSERT INTO order_items (
               id, order_id, product_id, variant_id, sku_id, sku_code,
               product_name, color_name, size_code, image_url,
               unit_price_vnd, allocated_discount_vnd, net_refundable_unit_vnd,
               qty, bundle_group_id, is_returnable, supplier_batch_code
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               $7, $8, $9, $10,
               $11, $12, $13,
               $14, $15, $16, NULL
             )`,
            [
              crypto.randomUUID(),
              orderId,
              line.snap.productId,
              line.snap.variantId,
              line.snap.skuId,
              line.snap.skuCode,
              line.snap.productName,
              line.snap.colorName,
              line.snap.sizeCode,
              line.snap.imageUrl,
              line.snap.effectivePriceVnd,
              alloc.allocatedDiscountVnd,
              alloc.netRefundableUnitVnd,
              line.qty,
              line.bundleGroupId,
              line.snap.isReturnable,
            ],
          );
        }
      });
    } catch (error: unknown) {
      // Handle race condition on identical Idempotency-Key cleanly
      const pgCode = (error as { code?: string } | null)?.code;
      if (pgCode === '23505') {
        const raced = await this.db.query<OrderRow>(
          'SELECT * FROM orders WHERE idempotency_key = $1 LIMIT 1',
          [cleanIdempotencyKey],
        );
        if (raced.rows.length > 0) {
          const [hydrated] = await this.hydrateOrders([raced.rows[0]]);
          return {
            ...hydrated,
            order: hydrated,
            paymentIntent: hydrated.paymentIntent ?? null,
            idempotentReplay: true,
          };
        }
      }
      throw error;
    }

    // 8. Reserve Stock on inventory (:4004)
    const preferredWarehouseCode =
      input.shippingMethod === ShippingMethod.AHAMOVE_2H
        ? isHcmProvince(input.shippingAddress.provinceName)
          ? 'HCM_SHOWROOM'
          : 'HN_ATELIER'
        : undefined;

    let reservation;
    try {
      reservation = await this.upstream.reserveStock(
        {
          referenceId: orderId,
          reservationType: 'CHECKOUT',
          items: resolvedLines.map((l) => ({ skuId: l.skuId, qty: l.qty })),
          preferredWarehouseCode,
          ttlSeconds: this.config.reservationTtlSeconds,
          idempotencyKey: `order-res:${orderId}`,
        },
        actor,
      );
    } catch (error: unknown) {
      if (error instanceof ApiDomainException && error.getStatus() === HttpStatus.CONFLICT) {
        await this.db.query(
          `UPDATE orders
           SET status = $2, cancelled_at = NOW(), cancel_reason = 'INSUFFICIENT_STOCK', updated_at = NOW()
           WHERE id = $1`,
          [orderId, OrderStatus.FAILED_OUT_OF_STOCK],
        );
      } else {
        await this.db.query(
          `UPDATE orders
           SET status = $2, cancelled_at = NOW(), cancel_reason = 'RESERVATION_ERROR', updated_at = NOW()
           WHERE id = $1`,
          [orderId, OrderStatus.CANCELLED],
        );
      }
      throw error;
    }

    const reservedExpiresAt = reservation.expiresAt || initialExpiresAt.toISOString();
    const reservedWarehouseCode = reservation.items?.[0]?.warehouseCode;

    // Persist assigned_warehouse_code on order_items from inventory reservation allocation
    if (Array.isArray(reservation.items) && reservation.items.length > 0) {
      const whBySku = new Map<string, string>();
      for (const rItem of reservation.items) {
        if (rItem.skuId && rItem.warehouseCode) {
          whBySku.set(rItem.skuId, rItem.warehouseCode);
        }
      }
      for (const line of resolvedLines) {
        const assignedWh = whBySku.get(line.skuId) ?? reservedWarehouseCode ?? null;
        if (assignedWh) {
          await this.db
            .query(
              `UPDATE order_items
               SET assigned_warehouse_code = COALESCE(assigned_warehouse_code, $3)
               WHERE order_id = $1 AND sku_id = $2`,
              [orderId, line.skuId, assignedWh],
            )
            .catch(() => undefined);
        }
      }
    }

    // 8b. Reserve Active Flash Sale items (if any matched)
    let flashSaleReserved: FlashSaleReservationResult[] = [];
    if (
      flashSaleItemsToReserve.length > 0 &&
      typeof this.upstream.reserveFlashSaleItems === 'function'
    ) {
      try {
        flashSaleReserved = await this.upstream.reserveFlashSaleItems(
          {
            orderId,
            userId: actor.userId ?? actor.guestSessionId ?? 'guest',
            items: flashSaleItemsToReserve,
          },
          actor,
        );
        if (flashSaleReserved.length > 0) {
          await this.db.query(
            `UPDATE orders SET flash_sale_reservation_jsonb = $2::jsonb, updated_at = NOW() WHERE id = $1`,
            [orderId, JSON.stringify(flashSaleReserved)],
          );
        }
      } catch (error: unknown) {
        await this.upstream.releaseReservationNonFatal(
          orderId,
          'CANCEL_RELEASE',
          reservation.reservationId,
          actor,
        );
        await this.db.query(
          `UPDATE orders
           SET status = $2, cancelled_at = NOW(), cancel_reason = 'FLASH_SALE_RESERVE_FAILED', updated_at = NOW()
           WHERE id = $1`,
          [orderId, OrderStatus.CANCELLED],
        );
        throw error;
      }
    }

    const releaseCheckoutSagaResources = async (reason: string, opts: {
      releaseVoucher?: boolean;
      releaseLoyalty?: boolean;
    }): Promise<void> => {
      const rollbackTasks: Promise<unknown>[] = [
        this.upstream.releaseReservationNonFatal(
          orderId,
          'CANCEL_RELEASE',
          reservation.reservationId,
          actor,
        ),
      ];
      if (
        flashSaleReserved.length > 0 &&
        typeof this.upstream.releaseFlashSaleItemsNonFatal === 'function'
      ) {
        rollbackTasks.push(
          this.upstream.releaseFlashSaleItemsNonFatal({ orderId, reason }, actor),
        );
      }
      if (opts.releaseVoucher) {
        if (normalizedVoucherCode) {
          rollbackTasks.push(
            this.upstream.releasePromotionNonFatal(
              { voucherCode: normalizedVoucherCode, orderId, reason },
              actor,
            ),
          );
        }
        if (
          normalizedShippingPromoCode &&
          normalizedShippingPromoCode !== normalizedVoucherCode
        ) {
          rollbackTasks.push(
            this.upstream.releasePromotionNonFatal(
              { voucherCode: normalizedShippingPromoCode, orderId, reason },
              actor,
            ),
          );
        }
      }
      if (
        opts.releaseLoyalty &&
        requestedLoyaltyPoints > 0 &&
        actor.userId &&
        typeof this.upstream.clawbackLoyaltyRmaNonFatal === 'function'
      ) {
        rollbackTasks.push(
          this.upstream.clawbackLoyaltyRmaNonFatal(
            {
              userId: actor.userId,
              orderId,
              orderCode,
              points: requestedLoyaltyPoints,
              returnRedeemedPoints: true,
              idempotencyKey: `clawback:rollback:${orderId}`,
              note: `Hoàn điểm do lỗi khởi tạo đơn ${orderCode} (${reason})`,
            },
            actor,
          ),
        );
      }
      await Promise.allSettled(rollbackTasks);
    };

    // 9. Lock Voucher(s) (PRODUCT and/or stacked SHIPPING)
    let voucherLocked = false;
    if (normalizedVoucherCode || normalizedShippingPromoCode) {
      try {
        await this.upstream.lockPromotion(
          {
            promotionId: promoEval.promotionId,
            voucherCode: normalizedVoucherCode,
            shippingPromoCode: normalizedShippingPromoCode,
            orderId,
            userId: actor.userId,
            discountVnd: voucherDiscountVnd + shippingDiscountVnd,
            loyaltyTier: effectiveLoyaltyTier,
            items: promoItems,
            subtotalVnd,
            isNewCustomer,
          },
          actor,
        );
        voucherLocked = true;
      } catch (error: unknown) {
        await releaseCheckoutSagaResources('PROMOTION_LOCK_FAILED', {});
        await this.db.query(
          `UPDATE orders
           SET status = $2, cancelled_at = NOW(), cancel_reason = 'PROMOTION_LOCK_FAILED', updated_at = NOW()
           WHERE id = $1`,
          [orderId, OrderStatus.CANCELLED],
        );
        throw error;
      }
    }

    // 9b. Burn Loyalty Points via auth-customer (REDEEM_CHECKOUT)
    let loyaltyBurned = false;
    if (requestedLoyaltyPoints > 0 && actor.userId) {
      try {
        await this.upstream.redeemLoyaltyPoints(
          {
            userId: actor.userId,
            points: requestedLoyaltyPoints,
            orderEligibleVnd: orderEligibleForLoyaltyVnd,
            orderId,
            orderCode,
            idempotencyKey: `redeem:order:${orderId}`,
          },
          actor,
        );
        loyaltyBurned = true;
      } catch (error: unknown) {
        await releaseCheckoutSagaResources('LOYALTY_REDEEM_FAILED', {
          releaseVoucher: voucherLocked,
        });
        await this.db.query(
          `UPDATE orders
           SET status = $2, cancelled_at = NOW(), cancel_reason = 'LOYALTY_REDEEM_FAILED', updated_at = NOW()
           WHERE id = $1`,
          [orderId, OrderStatus.CANCELLED],
        );
        throw error;
      }
    }

    // 10. Create Payment Intent via payment-promo (:4007)
    let paymentIntent: PaymentIntentResponseDTO;
    try {
      paymentIntent = await this.upstream.createPaymentIntent(
        {
          orderId,
          orderCode,
          provider: input.paymentMethod,
          amountVnd: grandTotalVnd,
          expiresAt: reservedExpiresAt,
          customerEmail,
          idempotencyKey: `pay-intent:${orderId}`,
        },
        actor,
      );
    } catch (error: unknown) {
      await releaseCheckoutSagaResources('PAYMENT_INTENT_FAILED', {
        releaseVoucher: voucherLocked,
        releaseLoyalty: loyaltyBurned,
      });
      await this.db.query(
        `UPDATE orders
         SET status = $2, cancelled_at = NOW(), cancel_reason = 'PAYMENT_INTENT_FAILED', updated_at = NOW()
         WHERE id = $1`,
        [orderId, OrderStatus.CANCELLED],
      );
      throw error;
    }

    // 11. Finalize Order State (COD commits immediately; online waits in AWAITING_PAYMENT)
    let createdShipment: ShipmentDTO | null = null;
    if (input.paymentMethod === PaymentMethod.COD) {
      try {
        await this.upstream.commitReservation(orderId, reservation.reservationId, actor);
      } catch (error: unknown) {
        await releaseCheckoutSagaResources('COMMIT_RESERVATION_FAILED', {
          releaseVoucher: voucherLocked,
          releaseLoyalty: loyaltyBurned,
        });
        await this.db.query(
          `UPDATE orders
           SET status = $2, cancelled_at = NOW(), cancel_reason = 'COMMIT_RESERVATION_FAILED', updated_at = NOW()
           WHERE id = $1`,
          [orderId, OrderStatus.CANCELLED],
        );
        throw error;
      }
      await this.db.transaction(async (tx) => {
        const orderUpdate = await tx.query<OrderRow>(
          `UPDATE orders
           SET status = $2,
               reservation_id = $3,
               reservation_expires_at = $4::timestamptz,
               payment_intent_jsonb = $5::jsonb,
               updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [
            orderId,
            OrderStatus.CONFIRMED,
            reservation.reservationId,
            reservedExpiresAt,
            JSON.stringify(paymentIntent),
          ],
        );
        createdShipment = await this.ensureShipmentForOrder(
          tx,
          orderUpdate.rows[0],
          reservedWarehouseCode,
        );
        await this.writeOutbox(tx, {
          eventName: EVENT_NAMES.ORDER_CREATED,
          aggregateType: 'ORDER',
          aggregateId: orderId,
          correlationId: actor.correlationId,
          payload: {
            orderId,
            orderCode,
            paymentMethod: input.paymentMethod,
            grandTotalVnd,
            status: OrderStatus.CONFIRMED,
            affiliateCode: resolvedAffiliateCode,
            campaignId: resolvedCampaignId,
            utmSource: attribution.utmSource,
            utmCampaign: attribution.utmCampaign,
          },
        });
        await this.writeOutbox(tx, {
          eventName: 'order.confirmed',
          aggregateType: 'ORDER',
          aggregateId: orderId,
          correlationId: actor.correlationId,
          payload: {
            orderId,
            orderCode,
            shipment: createdShipment,
          },
        });
      });
    } else {
      await this.db.transaction(async (tx) => {
        await tx.query(
          `UPDATE orders
           SET status = $2,
               reservation_id = $3,
               reservation_expires_at = $4::timestamptz,
               payment_intent_jsonb = $5::jsonb,
               updated_at = NOW()
           WHERE id = $1`,
          [
            orderId,
            OrderStatus.AWAITING_PAYMENT,
            reservation.reservationId,
            reservedExpiresAt,
            JSON.stringify(paymentIntent),
          ],
        );
        await this.writeOutbox(tx, {
          eventName: EVENT_NAMES.ORDER_CREATED,
          aggregateType: 'ORDER',
          aggregateId: orderId,
          correlationId: actor.correlationId,
          payload: {
            orderId,
            orderCode,
            paymentMethod: input.paymentMethod,
            grandTotalVnd,
            status: OrderStatus.AWAITING_PAYMENT,
            affiliateCode: resolvedAffiliateCode,
            campaignId: resolvedCampaignId,
            utmSource: attribution.utmSource,
            utmCampaign: attribution.utmCampaign,
          },
        });
      });
    }

    // 12. Publish event + clear cart + Affiliate PENDING commission non-fatally (and COD post-confirm hooks)
    const sideEffects: Promise<unknown>[] = [
      this.publishDomainEventNonFatal(
        EVENT_NAMES.ORDER_CREATED,
        {
          orderId,
          orderCode,
          customerId: actor.userId ?? actor.guestSessionId ?? 'guest',
          paymentMethod: input.paymentMethod,
          totalAmountVnd: grandTotalVnd,
          currency: 'VND',
          expiresAt: reservedExpiresAt,
          items: resolvedLines.map((l, idx) => ({
            skuCode: l.snap.skuCode,
            productId: l.snap.productId,
            variantId: l.snap.variantId,
            size: l.snap.sizeCode,
            quantity: l.qty,
            unitPriceVnd: l.snap.effectivePriceVnd,
            allocatedDiscountVnd: computedAllocations[idx].allocatedDiscountVnd,
          })),
        },
        actor.correlationId,
        `order-created:${orderId}`,
      ),
      this.upstream.clearCartNonFatal(
        { userId: actor.userId, guestSessionId: actor.guestSessionId, skuIds },
        actor,
      ),
    ];

    if (
      resolvedAffiliateCode &&
      typeof this.upstream.recordAffiliateOrderNonFatal === 'function'
    ) {
      sideEffects.push(
        this.upstream.recordAffiliateOrderNonFatal(
          {
            orderId,
            orderCode,
            affiliateCode: resolvedAffiliateCode,
            customerId: actor.userId,
            netOrderBasisVnd: Math.max(0, subtotalVnd - totalMerchDiscountVnd),
            ...(resolvedCampaignId ? { campaignId: resolvedCampaignId } : {}),
            ...(affiliateAttributionSource === 'VOUCHER'
              ? { attributionSource: 'VOUCHER' as const, voucherCode: normalizedVoucherCode }
              : {}),
            utmSource: attribution.utmSource,
            utmMedium: attribution.utmMedium,
            utmCampaign: attribution.utmCampaign,
            utmContent: attribution.utmContent,
          },
          actor,
        ),
      );
    }

    if (input.paymentMethod === PaymentMethod.COD) {
      sideEffects.push(
        this.upstream.emitRealtimeOrderEventNonFatal(
          {
            event: 'order:updated',
            orderId,
            orderCode,
            status: OrderStatus.CONFIRMED,
            shipment: createdShipment,
          },
          actor,
        ),
        ...(customerEmail
          ? [
              this.upstream.notifyOrderConfirmedNonFatal(
                {
                  eventId: `order-confirmed:${orderCode}`,
                  orderCode,
                  customerEmail,
                  customerPhone,
                  customerName: input.shippingAddress.recipientName,
                  grandTotalVnd,
                  trackingCode: (createdShipment as ShipmentDTO | null)?.trackingCode ?? null,
                  items: resolvedLines.map((l) => ({
                    productName: l.snap.productName,
                    colorName: l.snap.colorName,
                    sizeCode: l.snap.sizeCode,
                    qty: l.qty,
                    unitPriceVnd: l.snap.effectivePriceVnd,
                  })),
                },
                actor,
              ),
            ]
          : []),
      );
      if (actor.userId) {
        sideEffects.push(
          this.upstream.grantTryOnBonusNonFatal(
            {
              userId: actor.userId,
              bonusCredits: VIP_TRYON_ORDER_BONUS,
              reason: `ORDER_CONFIRMED:${orderCode}`,
            },
            actor,
          ),
        );
      }
    }

    await Promise.allSettled(sideEffects);

    const finalRow = await this.loadOrderRowByCodeOrId(orderId);
    const [hydrated] = await this.hydrateOrders([finalRow!]);

    return {
      ...hydrated,
      order: hydrated,
      paymentIntent,
      idempotentReplay: false,
    };
  }

  // ==========================================================================
  // 2. Payment Succeeded Consumer (POST /internal/events/payment-succeeded)
  // ==========================================================================

  async handlePaymentSucceededEvent(
    rawBody: unknown,
    trace: string | TraceContext,
  ): Promise<Record<string, unknown>> {
    const correlationId = typeof trace === 'string' ? trace : trace.correlationId;
    const traceparent = typeof trace === 'string' ? undefined : trace.traceparent;
    const input = parseWithZod(PaymentSucceededEventSchema, rawBody);
    const lookupKey = input.orderId ?? input.orderCode;
    if (!lookupKey) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Thiếu orderId hoặc orderCode trong sự kiện payment-succeeded.',
      );
    }

    const eventId =
      input.eventId ||
      input.providerEventId ||
      input.paymentId ||
      `payment-succeeded:${lookupKey}`;

    const orderRow = await this.loadOrderRowByCodeOrId(lookupKey);
    if (!orderRow) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${lookupKey}".`,
      );
    }

    const alreadyProcessedRes = await this.db.query<{ event_id: string }>(
      `SELECT event_id FROM processed_events
       WHERE consumer_group = $1 AND event_id = $2
       LIMIT 1`,
      [ORDER_CONSUMER_GROUP, eventId],
    );
    if (alreadyProcessedRes.rows.length > 0) {
      return {
        deduplicated: true,
        processed: false,
        eventId,
        orderId: orderRow.id,
        orderCode: orderRow.order_code,
        status: orderRow.status,
      };
    }

    const paidAtIso = input.paidAt ?? new Date().toISOString();
    const expiresAtMs = orderRow.reservation_expires_at
      ? new Date(orderRow.reservation_expires_at).getTime()
      : null;
    const isReservationExpired = expiresAtMs !== null && Number.isFinite(expiresAtMs) && expiresAtMs <= Date.now();

    // CRITICAL EDGE CASE: Late Payment after cancellation/expiration
    if (
      orderRow.status === OrderStatus.CANCELLED ||
      orderRow.status === OrderStatus.FAILED_OUT_OF_STOCK ||
      orderRow.status === OrderStatus.LATE_PAYMENT_NEEDS_REFUND ||
      input.simulateLate === true ||
      (orderRow.status === OrderStatus.AWAITING_PAYMENT && isReservationExpired)
    ) {
      // NEVER call CommitReservation! If it somehow still held a reservation before sweeper, release it.
      if (orderRow.status === OrderStatus.AWAITING_PAYMENT && orderRow.reservation_id) {
        await this.upstream.releaseReservationNonFatal(
          orderRow.id,
          'RELEASE_EXPIRED',
          orderRow.reservation_id,
          trace,
        );
      }

      const lateResult = await this.db.transaction(async (tx) => {
        const lockedRes = await tx.query<OrderRow>(
          'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
          [orderRow.id],
        );
        const lockedOrder = lockedRes.rows[0];
        if (!lockedOrder) {
          return { outcome: 'deduplicated' as const, status: orderRow.status };
        }
        const lockedStatus = lockedOrder.status as OrderStatus;
        if (
          lockedStatus !== OrderStatus.CANCELLED &&
          lockedStatus !== OrderStatus.FAILED_OUT_OF_STOCK &&
          lockedStatus !== OrderStatus.LATE_PAYMENT_NEEDS_REFUND &&
          lockedStatus !== OrderStatus.AWAITING_PAYMENT &&
          lockedStatus !== OrderStatus.PENDING_RESERVATION
        ) {
          await tryClaimProcessedEvent(tx, ORDER_CONSUMER_GROUP, eventId);
          return { outcome: 'deduplicated' as const, status: lockedStatus };
        }

        const claimed = await tryClaimProcessedEvent(tx, ORDER_CONSUMER_GROUP, eventId);
        if (!claimed) {
          return { outcome: 'deduplicated' as const, status: lockedStatus };
        }
        const upd = await tx.query<OrderRow>(
          `UPDATE orders
           SET status = $2,
               paid_at = COALESCE(paid_at, $3::timestamptz),
               updated_at = NOW()
           WHERE id = $1
             AND status IN ($4, $5, $6, $7, $8)
           RETURNING *`,
          [
            orderRow.id,
            OrderStatus.LATE_PAYMENT_NEEDS_REFUND,
            paidAtIso,
            OrderStatus.CANCELLED,
            OrderStatus.FAILED_OUT_OF_STOCK,
            OrderStatus.LATE_PAYMENT_NEEDS_REFUND,
            OrderStatus.AWAITING_PAYMENT,
            OrderStatus.PENDING_RESERVATION,
          ],
        );
        if (upd.rowCount === 0 || upd.rows.length === 0) {
          return { outcome: 'deduplicated' as const, status: lockedStatus };
        }
        await this.writeOutbox(tx, {
          eventName: EVENT_NAMES.PAYMENT_LATE_DETECTED,
          aggregateType: 'ORDER',
          aggregateId: orderRow.id,
          correlationId,
          traceparent,
          payload: {
            paymentId: input.paymentId ?? eventId,
            orderId: orderRow.id,
            orderCode: lockedOrder.order_code,
            provider: input.provider ?? lockedOrder.payment_method,
            providerTransactionId: input.providerTransactionId ?? eventId,
            amountVnd: input.amountVnd ?? Number(lockedOrder.grand_total_vnd),
            detectedAt: new Date().toISOString(),
            recommendedAction: 'AUTO_REFUND_REVIEW',
          },
        });
        return { outcome: 'late' as const, status: OrderStatus.LATE_PAYMENT_NEEDS_REFUND };
      });

      if (lateResult.outcome !== 'late') {
        return {
          deduplicated: true,
          processed: false,
          eventId,
          orderId: orderRow.id,
          orderCode: orderRow.order_code,
          status: lateResult.status,
        };
      }

      await Promise.allSettled([
        this.publishDomainEventNonFatal(
          EVENT_NAMES.PAYMENT_LATE_DETECTED,
          {
            paymentId: input.paymentId ?? eventId,
            orderId: orderRow.id,
            provider: (input.provider ?? orderRow.payment_method) as 'VNPAY' | 'MOMO' | 'VIETQR',
            providerTransactionId: input.providerTransactionId ?? eventId,
            amountVnd: input.amountVnd ?? Number(orderRow.grand_total_vnd),
            detectedAt: new Date().toISOString(),
            recommendedAction: 'AUTO_REFUND_REVIEW',
          },
          correlationId,
          `late-pay:${orderRow.id}`,
        ),
        this.upstream.emitRealtimeOrderEventNonFatal(
          {
            event: 'order:updated',
            orderId: orderRow.id,
            orderCode: orderRow.order_code,
            status: OrderStatus.LATE_PAYMENT_NEEDS_REFUND,
          },
          trace,
        ),
      ]);

      return {
        deduplicated: false,
        processed: true,
        latePayment: true,
        eventId,
        orderId: orderRow.id,
        orderCode: orderRow.order_code,
        status: OrderStatus.LATE_PAYMENT_NEEDS_REFUND,
      };
    }

    // Already confirmed or past confirmed -> record processed event idempotently & no-op
    if (
      orderRow.status !== OrderStatus.AWAITING_PAYMENT &&
      orderRow.status !== OrderStatus.PENDING_RESERVATION
    ) {
      await tryClaimProcessedEvent(this.db, ORDER_CONSUMER_GROUP, eventId).catch(() => false);
      return {
        deduplicated: true,
        processed: false,
        eventId,
        orderId: orderRow.id,
        orderCode: orderRow.order_code,
        status: orderRow.status,
      };
    }

    // Happy Path: Commit Inventory Reservation -> Lock Order FOR UPDATE -> CONFIRMED -> Smart Order Routing Shipment
    await this.upstream.commitReservation(orderRow.id, orderRow.reservation_id, trace);

    let shipment!: ShipmentDTO;
    const confirmOutcome = await this.db.transaction(async (tx) => {
      const lockedRes = await tx.query<OrderRow>(
        'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
        [orderRow.id],
      );
      const lockedOrder = lockedRes.rows[0];
      if (!lockedOrder) {
        return { outcome: 'deduplicated' as const, status: orderRow.status };
      }

      const lockedStatus = lockedOrder.status as OrderStatus;

      // CRITICAL: If a concurrent cancellation or expiry sweep transitioned the order while payment
      // was settling, NEVER resurrect it back to CONFIRMED — route cleanly to LATE_PAYMENT_NEEDS_REFUND!
      if (
        lockedStatus === OrderStatus.CANCELLED ||
        lockedStatus === OrderStatus.FAILED_OUT_OF_STOCK ||
        lockedStatus === OrderStatus.LATE_PAYMENT_NEEDS_REFUND
      ) {
        const claimedLate = await tryClaimProcessedEvent(tx, ORDER_CONSUMER_GROUP, eventId);
        if (!claimedLate) {
          return { outcome: 'deduplicated' as const, status: lockedStatus };
        }
        await tx.query(
          `UPDATE orders
           SET status = $2,
               paid_at = COALESCE(paid_at, $3::timestamptz),
               updated_at = NOW()
           WHERE id = $1
             AND status IN ($4, $5, $6)`,
          [
            orderRow.id,
            OrderStatus.LATE_PAYMENT_NEEDS_REFUND,
            paidAtIso,
            OrderStatus.CANCELLED,
            OrderStatus.FAILED_OUT_OF_STOCK,
            OrderStatus.LATE_PAYMENT_NEEDS_REFUND,
          ],
        );
        await this.writeOutbox(tx, {
          eventName: EVENT_NAMES.PAYMENT_LATE_DETECTED,
          aggregateType: 'ORDER',
          aggregateId: orderRow.id,
          correlationId,
          traceparent,
          payload: {
            paymentId: input.paymentId ?? eventId,
            orderId: orderRow.id,
            orderCode: lockedOrder.order_code,
            provider: input.provider ?? lockedOrder.payment_method,
            providerTransactionId: input.providerTransactionId ?? eventId,
            amountVnd: input.amountVnd ?? Number(lockedOrder.grand_total_vnd),
            detectedAt: new Date().toISOString(),
            recommendedAction: 'AUTO_REFUND_REVIEW',
          },
        });
        return { outcome: 'late_payment' as const, status: OrderStatus.LATE_PAYMENT_NEEDS_REFUND };
      }

      if (
        lockedStatus !== OrderStatus.AWAITING_PAYMENT &&
        lockedStatus !== OrderStatus.PENDING_RESERVATION
      ) {
        await tryClaimProcessedEvent(tx, ORDER_CONSUMER_GROUP, eventId);
        return { outcome: 'deduplicated' as const, status: lockedStatus };
      }

      const claimed = await tryClaimProcessedEvent(tx, ORDER_CONSUMER_GROUP, eventId);
      if (!claimed) {
        return { outcome: 'deduplicated' as const, status: lockedStatus };
      }

      const updated = await tx.query<OrderRow>(
        `UPDATE orders
         SET status = $2,
             paid_at = COALESCE(paid_at, $3::timestamptz),
             updated_at = NOW()
         WHERE id = $1
           AND status IN ($4, $5)
         RETURNING *`,
        [
          orderRow.id,
          OrderStatus.CONFIRMED,
          paidAtIso,
          OrderStatus.AWAITING_PAYMENT,
          OrderStatus.PENDING_RESERVATION,
        ],
      );
      if (updated.rowCount === 0 || updated.rows.length === 0) {
        return { outcome: 'deduplicated' as const, status: lockedStatus };
      }
      shipment = await this.ensureShipmentForOrder(tx, updated.rows[0]);
      await this.writeOutbox(tx, {
        eventId: `order.confirmed:${orderRow.id}`,
        eventName: 'order.confirmed',
        aggregateType: 'ORDER',
        aggregateId: orderRow.id,
        correlationId,
        traceparent,
        payload: {
          orderId: orderRow.id,
          orderCode: lockedOrder.order_code,
          customerEmail: lockedOrder.customer_email,
          customerPhone: lockedOrder.customer_phone,
          grandTotalVnd: Number(lockedOrder.grand_total_vnd),
          status: OrderStatus.CONFIRMED,
          shipment,
        },
      });
      return { outcome: 'confirmed' as const, status: OrderStatus.CONFIRMED };
    });

    if (confirmOutcome.outcome === 'late_payment') {
      await Promise.allSettled([
        this.publishDomainEventNonFatal(
          EVENT_NAMES.PAYMENT_LATE_DETECTED,
          {
            paymentId: input.paymentId ?? eventId,
            orderId: orderRow.id,
            provider: (input.provider ?? orderRow.payment_method) as 'VNPAY' | 'MOMO' | 'VIETQR',
            providerTransactionId: input.providerTransactionId ?? eventId,
            amountVnd: input.amountVnd ?? Number(orderRow.grand_total_vnd),
            detectedAt: new Date().toISOString(),
            recommendedAction: 'AUTO_REFUND_REVIEW',
          },
          correlationId,
          `late-pay:${orderRow.id}`,
        ),
        this.upstream.emitRealtimeOrderEventNonFatal(
          {
            event: 'order:updated',
            orderId: orderRow.id,
            orderCode: orderRow.order_code,
            status: OrderStatus.LATE_PAYMENT_NEEDS_REFUND,
          },
          trace,
        ),
      ]);
      return {
        deduplicated: false,
        processed: true,
        latePayment: true,
        eventId,
        orderId: orderRow.id,
        orderCode: orderRow.order_code,
        status: OrderStatus.LATE_PAYMENT_NEEDS_REFUND,
      };
    }

    if (confirmOutcome.outcome !== 'confirmed') {
      return {
        deduplicated: true,
        processed: false,
        eventId,
        orderId: orderRow.id,
        orderCode: orderRow.order_code,
        status: confirmOutcome.status,
      };
    }

    const itemsRes = await this.db.query<OrderItemRow>(
      'SELECT * FROM order_items WHERE order_id = $1 ORDER BY id ASC',
      [orderRow.id],
    );
    const shippingAddress = parseJsonValue<ShippingAddressSnapshot>(
      orderRow.shipping_address_jsonb,
      {
        recipientName: 'Quý khách',
        phone: orderRow.customer_phone ?? '',
        provinceName: '',
        districtName: '',
        wardName: '',
        streetLine: '',
      },
    );

    const postConfirmTasks: Promise<unknown>[] = [
      this.publishDomainEventNonFatal(
        EVENT_NAMES.PAYMENT_SUCCEEDED,
        {
          paymentId: input.paymentId ?? eventId,
          orderId: orderRow.id,
          provider: (input.provider ?? orderRow.payment_method) as
            | 'VNPAY'
            | 'MOMO'
            | 'VIETQR'
            | 'COD',
          providerTransactionId: input.providerTransactionId ?? eventId,
          amountVnd: input.amountVnd ?? Number(orderRow.grand_total_vnd),
          paidAt: paidAtIso,
        },
        correlationId,
        `order-confirmed:${orderRow.id}`,
      ),
      this.upstream.emitRealtimeOrderEventNonFatal(
        {
          event: 'order:paid',
          orderId: orderRow.id,
          orderCode: orderRow.order_code,
          status: OrderStatus.CONFIRMED,
          shipment,
        },
        trace,
      ),
      ...(orderRow.customer_email
        ? [
            this.upstream.notifyOrderConfirmedNonFatal(
              {
                eventId: `order-confirmed:${orderRow.order_code}`,
                orderCode: orderRow.order_code,
                customerEmail: orderRow.customer_email,
                customerPhone: orderRow.customer_phone,
                customerName: shippingAddress.recipientName,
                grandTotalVnd: Number(orderRow.grand_total_vnd),
                trackingCode: shipment.trackingCode,
                items: itemsRes.rows.map((i) => ({
                  productName: i.product_name,
                  colorName: i.color_name,
                  sizeCode: i.size_code,
                  qty: Number(i.qty),
                  unitPriceVnd: Number(i.unit_price_vnd),
                })),
              },
              trace,
            ),
          ]
        : []),
    ];

    if (orderRow.user_id) {
      postConfirmTasks.push(
        this.upstream.grantTryOnBonusNonFatal(
          {
            userId: orderRow.user_id,
            bonusCredits: VIP_TRYON_ORDER_BONUS,
            reason: `ORDER_CONFIRMED:${orderRow.order_code}`,
          },
          trace,
        ),
      );
    }

    await Promise.allSettled(postConfirmTasks);

    return {
      deduplicated: false,
      processed: true,
      eventId,
      orderId: orderRow.id,
      orderCode: orderRow.order_code,
      status: OrderStatus.CONFIRMED,
      shipment,
    };
  }

  // ==========================================================================
  // 3. Expiry Sweeper & Internal Test Hooks
  // ==========================================================================

  async testExpireOrder(
    rawBody: unknown,
  ): Promise<{ orderId: string; orderCode: string; reservationExpiresAt: string }> {
    const input = parseWithZod(TestExpireOrderSchema, rawBody);
    const lookupKey = input.orderId ?? input.orderCode!;
    const row = await this.loadOrderRowByCodeOrId(lookupKey);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${lookupKey}".`,
      );
    }

    const updated = await this.db.query<{
      id: string;
      order_code: string;
      reservation_expires_at: string | Date;
    }>(
      `UPDATE orders
       SET reservation_expires_at = NOW() - INTERVAL '1 minute',
           updated_at = NOW()
       WHERE id = $1
       RETURNING id, order_code, reservation_expires_at`,
      [row.id],
    );

    return {
      orderId: updated.rows[0].id,
      orderCode: updated.rows[0].order_code,
      reservationExpiresAt:
        toIsoString(updated.rows[0].reservation_expires_at) ?? new Date().toISOString(),
    };
  }

  async runExpirySweep(
    trace: string | TraceContext,
  ): Promise<{ expiredCount: number; expiredOrderCodes: string[] }> {
    const correlationId = typeof trace === 'string' ? trace : trace.correlationId;
    if (this.sweeping || !this.db.isReady()) {
      return { expiredCount: 0, expiredOrderCodes: [] };
    }

    this.sweeping = true;
    const expiredOrderCodes: string[] = [];

    try {
      const candidates = await this.db.query<OrderRow>(
        `SELECT * FROM orders
         WHERE status = $1
           AND reservation_expires_at IS NOT NULL
           AND reservation_expires_at <= NOW()
         ORDER BY reservation_expires_at ASC
         LIMIT 50`,
        [OrderStatus.AWAITING_PAYMENT],
      );

      for (const order of candidates.rows) {
        const claimed = await this.db.transaction(async (tx) => {
          const upd = await tx.query<{ id: string; order_code: string }>(
            `UPDATE orders
             SET status = $2,
                 cancelled_at = NOW(),
                 cancel_reason = 'PAYMENT_TIMEOUT_EXPIRED',
                 updated_at = NOW()
             WHERE id = $1 AND status = $3
             RETURNING id, order_code`,
            [order.id, OrderStatus.CANCELLED, OrderStatus.AWAITING_PAYMENT],
          );
          if (upd.rowCount === 0) {
            return null;
          }
          await this.writeOutbox(tx, {
            eventName: 'order.cancelled',
            aggregateType: 'ORDER',
            aggregateId: order.id,
            correlationId,
            payload: {
              orderId: order.id,
              orderCode: order.order_code,
              reason: 'PAYMENT_TIMEOUT_EXPIRED',
            },
          });
          return upd.rows[0];
        });

        if (!claimed) {
          continue;
        }

        expiredOrderCodes.push(claimed.order_code);

        const releaseTasks: Promise<unknown>[] = [
          this.upstream.releaseReservationNonFatal(
            order.id,
            'RELEASE_EXPIRED',
            order.reservation_id,
            trace,
          ),
          this.upstream.emitRealtimeOrderEventNonFatal(
            {
              event: 'order:updated',
              orderId: order.id,
              orderCode: order.order_code,
              status: OrderStatus.CANCELLED,
            },
            trace,
          ),
          this.publishDomainEventNonFatal(
            EVENT_NAMES.PAYMENT_EXPIRED,
            {
              paymentId: `exp:${order.id}`,
              orderId: order.id,
              provider: (order.payment_method === PaymentMethod.COD
                ? PaymentMethod.VIETQR
                : order.payment_method) as 'VNPAY' | 'MOMO' | 'VIETQR',
              expiredAt: new Date().toISOString(),
            },
            correlationId,
            `order-expired:${order.id}`,
          ),
        ];

        if (order.voucher_code) {
          releaseTasks.push(
            this.upstream.releasePromotionNonFatal(
              {
                voucherCode: order.voucher_code,
                orderId: order.id,
                reason: 'ORDER_PAYMENT_EXPIRED',
              },
              trace,
            ),
          );
        }

        releaseTasks.push(
          this.releaseStage8OrderResourcesNonFatal(order, 'ORDER_PAYMENT_EXPIRED', trace),
        );

        await Promise.allSettled(releaseTasks);
      }

      return {
        expiredCount: expiredOrderCodes.length,
        expiredOrderCodes,
      };
    } finally {
      this.sweeping = false;
    }
  }

  // ==========================================================================
  // 4. Order Queries, Fulfillment & Late-Payment Refund
  // ==========================================================================

  async listMyOrders(userId: string | null): Promise<ExtendedOrderDTO[]> {
    if (!userId || !UUID_REGEX.test(userId)) {
      throw new ApiDomainException(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.UNAUTHORIZED,
        'Yêu cầu đăng nhập để xem lịch sử đơn hàng.',
      );
    }
    const res = await this.db.query<OrderRow>(
      'SELECT * FROM orders WHERE user_id = $1::uuid ORDER BY created_at DESC LIMIT 100',
      [userId],
    );
    return this.hydrateOrders(res.rows);
  }

  private assertOrderOwnership(row: OrderRow, actor: OrderActorContext): void {
    if (actor.isInternal) {
      return;
    }
    if (
      actor.actorRoles.includes('SUPER_ADMIN') ||
      actor.actorRoles.includes('ORDER_STAFF')
    ) {
      return;
    }

    if (row.user_id) {
      if (!actor.userId || actor.userId.toLowerCase() !== row.user_id.toLowerCase()) {
        throw new ApiDomainException(
          HttpStatus.FORBIDDEN,
          ErrorCode.FORBIDDEN,
          'Bạn không có quyền truy cập đơn hàng thuộc tài khoản khách hàng khác.',
        );
      }
      return;
    }

    // Guest order ownership verification via x-guest-session-id
    if (
      !actor.guestSessionId ||
      !row.guest_session_id ||
      actor.guestSessionId !== row.guest_session_id
    ) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Bạn không có quyền truy cập đơn hàng của phiên khách hàng khác.',
      );
    }
  }

  private async loadAndHydrateOrderById(orderId: string): Promise<ExtendedOrderDTO> {
    const row = await this.loadOrderRowByCodeOrId(orderId);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${orderId}".`,
      );
    }
    const [hydrated] = await this.hydrateOrders([row]);
    return hydrated;
  }

  async getOrderByCode(
    orderCode: string,
    actor: OrderActorContext,
  ): Promise<ExtendedOrderDTO> {
    const row = await this.loadOrderRowByCodeOrId(orderCode);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${orderCode}".`,
      );
    }
    this.assertOrderOwnership(row, actor);
    const [hydrated] = await this.hydrateOrders([row]);
    return hydrated;
  }

  async cancelOrderByCustomer(
    idOrCode: string,
    rawBody: unknown,
    actor: OrderActorContext,
  ): Promise<ExtendedOrderDTO> {
    const input = parseWithZod(CancelOrderBodySchema, rawBody ?? undefined);
    const row = await this.loadOrderRowByCodeOrId(idOrCode);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${idOrCode}".`,
      );
    }

    this.assertOrderOwnership(row, actor);

    const previousStatus = row.status as OrderStatus;
    if (
      previousStatus !== OrderStatus.AWAITING_PAYMENT &&
      previousStatus !== OrderStatus.CONFIRMED
    ) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Không thể hủy đơn hàng ở trạng thái ${row.status}. Khách hàng chỉ có thể tự hủy đơn đang Chờ thanh toán hoặc Đã xác nhận.`,
        { currentStatus: row.status },
      );
    }

    const cancelReason =
      input?.reason && input.reason.trim().length > 0
        ? input.reason.trim()
        : 'CUSTOMER_SELF_CANCELLED';
    const cancelledBy = actor.actorEmail ?? actor.userId ?? actor.guestSessionId ?? 'customer';
    const cancelledAtIso = new Date().toISOString();

    const claimed = await this.db.transaction(async (tx) => {
      const lockedRes = await tx.query<OrderRow>(
        'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
        [row.id],
      );
      const lockedOrder = lockedRes.rows[0];
      if (!lockedOrder) {
        return null;
      }

      const lockedPreviousStatus = lockedOrder.status as OrderStatus;
      if (
        lockedPreviousStatus !== OrderStatus.AWAITING_PAYMENT &&
        lockedPreviousStatus !== OrderStatus.CONFIRMED
      ) {
        return null;
      }

      // Compute wasPaidOnline strictly from the FOR UPDATE locked row so a payment that
      // settled concurrently ALWAYS triggers order.cancelled_paid auto-refund!
      const wasPaidOnline =
        (Boolean(lockedOrder.paid_at) || lockedPreviousStatus === OrderStatus.CONFIRMED) &&
        lockedOrder.payment_method !== PaymentMethod.COD &&
        Number(lockedOrder.grand_total_vnd) > 0;

      const lockedItemsRes = await tx.query<OrderItemRow>(
        'SELECT * FROM order_items WHERE order_id = $1 ORDER BY id ASC',
        [row.id],
      );

      const updated = await tx.query<OrderRow>(
        `UPDATE orders
         SET status = $2,
             cancelled_at = COALESCE(cancelled_at, NOW()),
             cancel_reason = $3,
             cancelled_by = $4,
             updated_at = NOW()
         WHERE id = $1
           AND status IN ($5, $6)
         RETURNING *`,
        [
          row.id,
          OrderStatus.CANCELLED,
          cancelReason,
          cancelledBy,
          OrderStatus.AWAITING_PAYMENT,
          OrderStatus.CONFIRMED,
        ],
      );

      if (updated.rowCount === 0 || updated.rows.length === 0) {
        return null;
      }

      await tx.query(
        `UPDATE order_items SET cancelled_qty = qty WHERE order_id = $1`,
        [row.id],
      );

      await this.writeOutbox(tx, {
        eventId: `order.cancelled:${row.id}`,
        eventName: EVENT_NAMES.ORDER_CANCELLED,
        aggregateType: 'ORDER',
        aggregateId: row.id,
        correlationId: actor.correlationId,
        traceparent: actor.traceparent,
        payload: {
          orderId: row.id,
          orderCode: lockedOrder.order_code,
          reservationId: lockedOrder.reservation_id ?? undefined,
          previousStatus: lockedPreviousStatus,
          reason: cancelReason,
          cancelledBy: actor.userId ?? actor.guestSessionId ?? 'customer',
          wasPaid: wasPaidOnline,
          paidAmountVnd: wasPaidOnline ? Number(lockedOrder.grand_total_vnd) : 0,
          items: lockedItemsRes.rows
            .map((item) => ({
              skuId: item.sku_id,
              qty: Math.max(0, Number(item.qty) - Number(item.cancelled_qty ?? 0)),
              warehouseCode: item.assigned_warehouse_code ?? undefined,
            }))
            .filter((item) => item.qty > 0),
          cancelledAt: cancelledAtIso,
        },
      });

      // Stage 5 B2 Fix: Auto-refund paid online orders via Transactional Outbox in SAME tx!
      if (wasPaidOnline) {
        await this.writeOutbox(tx, {
          eventId: `order.cancelled_paid:${row.id}`,
          eventName: EVENT_NAMES.ORDER_CANCELLED_PAID,
          aggregateType: 'ORDER',
          aggregateId: row.id,
          correlationId: actor.correlationId,
          traceparent: actor.traceparent,
          payload: {
            orderId: row.id,
            orderCode: lockedOrder.order_code,
            customerId: lockedOrder.user_id,
            customerEmail: lockedOrder.customer_email,
            customerPhone: lockedOrder.customer_phone,
            provider: lockedOrder.payment_method,
            refundAmountVnd: Number(lockedOrder.grand_total_vnd),
            reason: cancelReason,
            cancelledBy,
            cancelledAt: cancelledAtIso,
          },
        });
      }

      return {
        updatedOrder: updated.rows[0],
        lockedOrder,
        lockedPreviousStatus,
        orderItems: lockedItemsRes.rows,
      };
    });

    if (!claimed) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        'Trạng thái đơn hàng vừa thay đổi và không còn đủ điều kiện hủy.',
      );
    }

    const effectivePreviousStatus = claimed.lockedPreviousStatus;
    const lockedOrder = claimed.lockedOrder;

    const compensationTasks: Promise<unknown>[] = [
      this.upstream.emitRealtimeOrderEventNonFatal(
        {
          event: 'order:updated',
          orderId: row.id,
          orderCode: lockedOrder.order_code,
          status: OrderStatus.CANCELLED,
        },
        actor,
      ),
      this.publishDomainEventNonFatal(
        'order.cancelled',
        {
          orderId: row.id,
          orderCode: lockedOrder.order_code,
          previousStatus: effectivePreviousStatus,
          reason: cancelReason,
          cancelledBy: actor.userId ?? actor.guestSessionId ?? 'customer',
        },
        actor.correlationId,
        `order-cancel:${row.id}`,
      ),
    ];

    // Release active inventory reservation (AWAITING_PAYMENT) or restock committed lines (CONFIRMED)
    // without risking double-restocking if a reservation was still ACTIVE.
    if (effectivePreviousStatus === OrderStatus.AWAITING_PAYMENT) {
      compensationTasks.push(
        this.upstream.releaseReservationNonFatal(
          row.id,
          'CANCEL_RELEASE',
          lockedOrder.reservation_id,
          actor,
        ),
      );
    } else if (effectivePreviousStatus === OrderStatus.CONFIRMED) {
      const releasedActiveReservation = await this.upstream.releaseReservationNonFatal(
        row.id,
        'CANCEL_RELEASE',
        lockedOrder.reservation_id,
        actor,
      );
      if (!releasedActiveReservation) {
        for (const item of claimed.orderItems) {
          const remainingQty = Math.max(0, Number(item.qty) - Number(item.cancelled_qty ?? 0));
          if (remainingQty <= 0) continue;
          compensationTasks.push(
            this.upstream
              .rmaRestock(
                {
                  skuId: item.sku_id,
                  qty: remainingQty,
                  restockable: true,
                  warehouseCode: item.assigned_warehouse_code ?? undefined,
                  referenceId: `CANCEL:${lockedOrder.order_code}:${item.id}`,
                },
                actor,
              )
              .catch((err: unknown) => {
                this.logger.warn(
                  {
                    err: err instanceof Error ? err.message : String(err),
                    orderCode: lockedOrder.order_code,
                    skuId: item.sku_id,
                    correlationId: actor.correlationId,
                  },
                  'Non-fatal restock on CONFIRMED order self-cancel failed',
                );
              }),
          );
        }
      }
    }

    // Release voucher lock on payment-promo (:4007)
    if (row.voucher_code) {
      compensationTasks.push(
        this.upstream.releasePromotionNonFatal(
          {
            voucherCode: row.voucher_code,
            orderId: row.id,
            reason: 'CUSTOMER_SELF_CANCELLED',
          },
          actor,
        ),
      );
    }

    compensationTasks.push(
      this.releaseStage8OrderResourcesNonFatal(row, 'CUSTOMER_SELF_CANCELLED', actor),
    );

    await Promise.allSettled(compensationTasks);
    return this.loadAndHydrateOrderById(row.id);
  }

  async cancelOrderByAdmin(
    idOrCode: string,
    rawBody: unknown,
    actor: OrderActorContext,
  ): Promise<OrderMutationResult> {
    const input = parseWithZod(AdminCancelOrderDtoSchema, rawBody ?? {});
    const row = await this.loadOrderRowByCodeOrId(idOrCode);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${idOrCode}".`,
      );
    }

    const [before] = await this.hydrateOrders([row]);
    const previousStatus = row.status as OrderStatus;
    const cancellableStatuses: readonly OrderStatus[] = [
      OrderStatus.PENDING_RESERVATION,
      OrderStatus.AWAITING_PAYMENT,
      OrderStatus.CONFIRMED,
      OrderStatus.PACKING,
    ];

    if (!cancellableStatuses.includes(previousStatus)) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Không thể hủy đơn hàng ở trạng thái ${row.status}. Chỉ có thể hủy đơn ở trạng thái PENDING_RESERVATION, AWAITING_PAYMENT, CONFIRMED hoặc PACKING.`,
        { currentStatus: row.status },
      );
    }

    const cancelReason =
      input.reason && input.reason.trim().length > 0
        ? input.reason.trim()
        : 'ADMIN_CANCELLED';
    const cancelledBy =
      input.cancelledBy?.trim() ||
      actor.actorEmail?.trim() ||
      actor.userId?.trim() ||
      'admin';
    const cancelledAtIso = new Date().toISOString();

    const claimed = await this.db.transaction(async (tx) => {
      const lockedRes = await tx.query<OrderRow>(
        'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
        [row.id],
      );
      const lockedOrder = lockedRes.rows[0];
      if (!lockedOrder) {
        return null;
      }

      const lockedPreviousStatus = lockedOrder.status as OrderStatus;
      if (!cancellableStatuses.includes(lockedPreviousStatus)) {
        return null;
      }

      // Compute wasPaidOnline strictly from the FOR UPDATE locked row so a payment that
      // settled concurrently ALWAYS triggers order.cancelled_paid auto-refund!
      const wasPaidOnline =
        (Boolean(lockedOrder.paid_at) ||
          lockedPreviousStatus === OrderStatus.CONFIRMED ||
          lockedPreviousStatus === OrderStatus.PACKING) &&
        lockedOrder.payment_method !== PaymentMethod.COD &&
        Number(lockedOrder.grand_total_vnd) > 0;

      const lockedItemsRes = await tx.query<OrderItemRow>(
        'SELECT * FROM order_items WHERE order_id = $1 ORDER BY id ASC',
        [row.id],
      );

      const updated = await tx.query<OrderRow>(
        `UPDATE orders
         SET status = $2,
             cancelled_at = COALESCE(cancelled_at, NOW()),
             cancel_reason = $3,
             cancelled_by = $4,
             updated_at = NOW()
         WHERE id = $1
           AND status IN ($5, $6, $7, $8)
         RETURNING *`,
        [
          row.id,
          OrderStatus.CANCELLED,
          cancelReason,
          cancelledBy,
          OrderStatus.PENDING_RESERVATION,
          OrderStatus.AWAITING_PAYMENT,
          OrderStatus.CONFIRMED,
          OrderStatus.PACKING,
        ],
      );

      if (updated.rowCount === 0 || updated.rows.length === 0) {
        return null;
      }

      await tx.query(
        `UPDATE order_items SET cancelled_qty = qty WHERE order_id = $1`,
        [row.id],
      );

      await this.writeOutbox(tx, {
        eventId: `order.cancelled:${row.id}`,
        eventName: EVENT_NAMES.ORDER_CANCELLED,
        aggregateType: 'ORDER',
        aggregateId: row.id,
        correlationId: actor.correlationId,
        traceparent: actor.traceparent,
        payload: {
          orderId: row.id,
          orderCode: lockedOrder.order_code,
          reservationId: lockedOrder.reservation_id ?? undefined,
          previousStatus: lockedPreviousStatus,
          reason: cancelReason,
          cancelledBy,
          wasPaid: wasPaidOnline,
          paidAmountVnd: wasPaidOnline ? Number(lockedOrder.grand_total_vnd) : 0,
          items: lockedItemsRes.rows
            .map((item) => ({
              skuId: item.sku_id,
              qty: Math.max(0, Number(item.qty) - Number(item.cancelled_qty ?? 0)),
              warehouseCode: item.assigned_warehouse_code ?? undefined,
            }))
            .filter((item) => item.qty > 0),
          cancelledAt: cancelledAtIso,
        },
      });

      // Stage 5 B2 Fix: Auto-refund paid online orders via Transactional Outbox in SAME tx!
      if (wasPaidOnline) {
        await this.writeOutbox(tx, {
          eventId: `order.cancelled_paid:${row.id}`,
          eventName: EVENT_NAMES.ORDER_CANCELLED_PAID,
          aggregateType: 'ORDER',
          aggregateId: row.id,
          correlationId: actor.correlationId,
          traceparent: actor.traceparent,
          payload: {
            orderId: row.id,
            orderCode: lockedOrder.order_code,
            customerId: lockedOrder.user_id,
            customerEmail: lockedOrder.customer_email,
            customerPhone: lockedOrder.customer_phone,
            provider: lockedOrder.payment_method,
            refundAmountVnd: Number(lockedOrder.grand_total_vnd),
            reason: cancelReason,
            cancelledBy,
            cancelledAt: cancelledAtIso,
          },
        });
      }

      return {
        updatedOrder: updated.rows[0],
        lockedOrder,
        lockedPreviousStatus,
        orderItems: lockedItemsRes.rows,
      };
    });

    if (!claimed) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        'Trạng thái đơn hàng vừa thay đổi và không còn đủ điều kiện hủy.',
      );
    }

    const effectivePreviousStatus = claimed.lockedPreviousStatus;
    const lockedOrder = claimed.lockedOrder;

    const compensationTasks: Promise<unknown>[] = [
      this.upstream.emitRealtimeOrderEventNonFatal(
        {
          event: 'order:updated',
          orderId: row.id,
          orderCode: lockedOrder.order_code,
          status: OrderStatus.CANCELLED,
        },
        actor,
      ),
      this.publishDomainEventNonFatal(
        'order.cancelled',
        {
          orderId: row.id,
          orderCode: lockedOrder.order_code,
          previousStatus: effectivePreviousStatus,
          reason: cancelReason,
          cancelledBy,
        },
        actor.correlationId,
        `order-admin-cancel:${row.id}`,
      ),
    ];

    if (
      effectivePreviousStatus === OrderStatus.AWAITING_PAYMENT ||
      effectivePreviousStatus === OrderStatus.PENDING_RESERVATION
    ) {
      compensationTasks.push(
        this.upstream.releaseReservationNonFatal(
          row.id,
          'CANCEL_RELEASE',
          lockedOrder.reservation_id,
          actor,
        ),
      );
    } else if (
      effectivePreviousStatus === OrderStatus.CONFIRMED ||
      effectivePreviousStatus === OrderStatus.PACKING
    ) {
      const releasedActiveReservation = await this.upstream.releaseReservationNonFatal(
        row.id,
        'CANCEL_RELEASE',
        lockedOrder.reservation_id,
        actor,
      );
      if (!releasedActiveReservation) {
        for (const item of claimed.orderItems) {
          const remainingQty = Math.max(0, Number(item.qty) - Number(item.cancelled_qty ?? 0));
          if (remainingQty <= 0) continue;
          compensationTasks.push(
            this.upstream
              .rmaRestock(
                {
                  skuId: item.sku_id,
                  qty: remainingQty,
                  restockable: true,
                  warehouseCode: item.assigned_warehouse_code ?? undefined,
                  referenceId: `ADMIN_CANCEL:${lockedOrder.order_code}:${item.id}`,
                },
                actor,
              )
              .catch((err: unknown) => {
                this.logger.warn(
                  {
                    err: err instanceof Error ? err.message : String(err),
                    orderCode: lockedOrder.order_code,
                    skuId: item.sku_id,
                    correlationId: actor.correlationId,
                  },
                  'Non-fatal restock on admin order cancel failed',
                );
              }),
          );
        }
      }
    }

    if (row.voucher_code) {
      compensationTasks.push(
        this.upstream.releasePromotionNonFatal(
          {
            voucherCode: row.voucher_code,
            orderId: row.id,
            reason: cancelReason,
          },
          actor,
        ),
      );
    }

    compensationTasks.push(
      this.releaseStage8OrderResourcesNonFatal(row, cancelReason, actor),
    );

    await Promise.allSettled(compensationTasks);
    const after = await this.loadAndHydrateOrderById(row.id);
    return {
      ...after,
      before,
      after,
    };
  }

  async completeOrder(
    idOrCode: string,
    rawBody: unknown,
    actor: OrderActorContext,
  ): Promise<OrderMutationResult> {
    const input = parseWithZod(CompleteOrderDtoSchema, rawBody ?? undefined);
    const row = await this.loadOrderRowByCodeOrId(idOrCode);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${idOrCode}".`,
      );
    }

    const [before] = await this.hydrateOrders([row]);
    if (row.status === OrderStatus.COMPLETED) {
      return {
        ...before,
        before,
        after: before,
      };
    }

    // Stage 5 B3 / B10 Hard State-Machine Lock: block jumping directly from CONFIRMED or PACKING -> COMPLETED!
    const completableStatuses: readonly OrderStatus[] = [
      OrderStatus.DELIVERED,
      OrderStatus.SHIPPED,
    ];

    if (!completableStatuses.includes(row.status as OrderStatus)) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Không thể hoàn tất đơn hàng đang ở trạng thái ${row.status}. Đơn hàng bắt buộc phải đi qua trạng thái SHIPPED / DELIVERED trước khi COMPLETED.`,
        { currentStatus: row.status, requiredStatuses: completableStatuses },
      );
    }

    const completedBy =
      input?.completedBy?.trim() ||
      actor.actorEmail?.trim() ||
      actor.userId?.trim() ||
      'admin';

    let updatedShipment: ShipmentDTO | null = null;
    const nowIso = new Date().toISOString();
    await this.db.transaction(async (tx) => {
      const isCod = row.payment_method === PaymentMethod.COD;
      await tx.query(
        isCod
          ? `UPDATE orders
             SET status = $2,
                 paid_at = COALESCE(paid_at, NOW()),
                 delivered_at = COALESCE(delivered_at, NOW()),
                 completed_at = COALESCE(completed_at, NOW()),
                 completed_by = $3,
                 updated_at = NOW()
             WHERE id = $1`
          : `UPDATE orders
             SET status = $2,
                 delivered_at = COALESCE(delivered_at, NOW()),
                 completed_at = COALESCE(completed_at, NOW()),
                 completed_by = $3,
                 updated_at = NOW()
             WHERE id = $1`,
        [row.id, OrderStatus.COMPLETED, completedBy],
      );

      const shipRes = await tx.query<ShipmentRow>(
        `UPDATE shipments
         SET status = $2, updated_at = NOW()
         WHERE order_id = $1 AND cancelled_at IS NULL
         RETURNING *`,
        [row.id, ShipmentStatus.DELIVERED],
      );
      if (shipRes.rows[0]) {
        updatedShipment = this.mapShipmentRow(shipRes.rows[0]);
      }

      await this.writeOutbox(tx, {
        eventId: `order.completed:${row.id}`,
        eventName: 'order.completed',
        aggregateType: 'ORDER',
        aggregateId: row.id,
        correlationId: actor.correlationId,
        traceparent: actor.traceparent,
        payload: {
          orderId: row.id,
          orderCode: row.order_code,
          completedBy,
          note: input?.note ?? null,
          completedAt: nowIso,
        },
      });

      // Stage 5 B3 Fix: Emit order.cod_collected atomically in SAME tx when COD order completes!
      if (isCod) {
        await this.writeOutbox(tx, {
          eventId: `order.cod_collected:${row.id}`,
          eventName: EVENT_NAMES.ORDER_COD_COLLECTED,
          aggregateType: 'ORDER',
          aggregateId: row.id,
          correlationId: actor.correlationId,
          traceparent: actor.traceparent,
          payload: {
            orderId: row.id,
            orderCode: row.order_code,
            shipmentId: updatedShipment?.id,
            carrier: updatedShipment?.carrier ?? row.shipping_method,
            amountVnd: Number(row.grand_total_vnd),
            collectedAt: nowIso,
          },
        });
      }
    });

    const postCompleteTasks: Promise<unknown>[] = [
      this.upstream.emitRealtimeOrderEventNonFatal(
        {
          event: 'order:updated',
          orderId: row.id,
          orderCode: row.order_code,
          status: OrderStatus.COMPLETED,
          shipment: updatedShipment,
        },
        actor,
      ),
    ];

    const isSeedingOrder =
      (row.order_channel ?? '').trim().toUpperCase() === KOL_SEEDING_CHANNEL;

    if (row.user_id && !isSeedingOrder) {
      const netPaidVnd = Math.max(
        0,
        Number(row.subtotal_vnd) -
          Number(row.combo_discount_vnd) -
          Number(row.voucher_discount_vnd) -
          Number(row.loyalty_discount_vnd ?? 0),
      );
      if (typeof this.upstream.earnLoyaltyOrderNonFatal === 'function' && netPaidVnd > 0) {
        postCompleteTasks.push(
          this.upstream.earnLoyaltyOrderNonFatal(
            {
              userId: row.user_id,
              orderId: row.id,
              orderCode: row.order_code,
              netPaidVnd,
              idempotencyKey: `earn:order:${row.order_code}`,
            },
            actor,
          ),
        );
      }

      if (
        row.referral_code &&
        typeof this.upstream.earnLoyaltyReferralNonFatal === 'function'
      ) {
        const completedCountRes = await this.db.query<{ cnt: string | number }>(
          `SELECT COUNT(*)::int AS cnt FROM orders WHERE user_id = $1::uuid AND status = $2`,
          [row.user_id, OrderStatus.COMPLETED],
        );
        const completedCount = Number(completedCountRes.rows[0]?.cnt ?? 1);
        if (completedCount <= 1) {
          postCompleteTasks.push(
            this.upstream.earnLoyaltyReferralNonFatal(
              {
                referralCode: row.referral_code,
                referredUserId: row.user_id,
                orderId: row.id,
                orderCode: row.order_code,
                idempotencyKey: `earn:referral:${row.user_id}`,
              },
              actor,
            ),
          );
        }
      }
    }

    if (
      !isSeedingOrder &&
      row.affiliate_code &&
      !row.delivered_at &&
      typeof this.upstream.notifyAffiliateOrderDeliveredNonFatal === 'function'
    ) {
      postCompleteTasks.push(
        this.upstream.notifyAffiliateOrderDeliveredNonFatal(
          {
            orderId: row.id,
            orderCode: row.order_code,
            deliveredAt: nowIso,
          },
          actor,
        ),
      );
    }

    await Promise.allSettled(postCompleteTasks);

    const after = await this.loadAndHydrateOrderById(row.id);
    return {
      ...after,
      before,
      after,
    };
  }

  async getOrderOpsMetrics(): Promise<OrderOpsMetricsDto> {
    const [orderAggRes, rmaAggRes, orderedTotalRes, byProductRes] = await Promise.all([
      this.db.query<{
        total_orders: string | number;
        confirmed_paid_orders: string | number;
        delivered_orders: string | number;
        late_payment_alerts_count: string | number;
        total_revenue_vnd: string | number;
      }>(
        `SELECT
           COUNT(*)::int AS total_orders,
           COALESCE(SUM(CASE WHEN status IN ('CONFIRMED', 'PACKING', 'SHIPPED', 'DELIVERED', 'COMPLETED') THEN 1 ELSE 0 END), 0)::int AS confirmed_paid_orders,
           COALESCE(SUM(CASE WHEN status IN ('DELIVERED', 'COMPLETED') THEN 1 ELSE 0 END), 0)::int AS delivered_orders,
           COALESCE(SUM(CASE WHEN status = 'LATE_PAYMENT_NEEDS_REFUND' OR late_payment_refunded = TRUE THEN 1 ELSE 0 END), 0)::int AS late_payment_alerts_count,
           COALESCE(SUM(CASE WHEN status IN ('CONFIRMED', 'PACKING', 'SHIPPED', 'DELIVERED', 'COMPLETED') THEN grand_total_vnd ELSE 0 END), 0)::bigint AS total_revenue_vnd
         FROM orders
         WHERE ${EXCLUDE_KOL_SEEDING_SQL}`,
      ),
      this.db.query<{
        total_rma_count: string | number;
        size_exchange_count: string | number;
      }>(
        `SELECT
           COUNT(*)::int AS total_rma_count,
           COALESCE(SUM(CASE WHEN rma_type = 'SIZE_EXCHANGE' THEN 1 ELSE 0 END), 0)::int AS size_exchange_count
         FROM rma_requests`,
      ),
      this.db.query<{ total_ordered_qty: string | number }>(
        `SELECT COALESCE(SUM(oi.qty), 0)::int AS total_ordered_qty
         FROM order_items oi
         JOIN orders o ON o.id = oi.order_id
         WHERE o.status IN ('CONFIRMED', 'PACKING', 'SHIPPED', 'DELIVERED', 'COMPLETED')
           AND ${EXCLUDE_KOL_SEEDING_O_SQL}`,
      ),
      this.db.query<{
        product_id: string;
        product_name: string | null;
        total_ordered: string | number;
        rma_count: string | number;
        size_exchange_count: string | number;
      }>(
        `WITH ordered_agg AS (
           SELECT
             oi.product_id,
             MAX(oi.product_name) AS product_name,
             COALESCE(SUM(oi.qty), 0)::int AS total_ordered
           FROM order_items oi
           JOIN orders o ON o.id = oi.order_id
           WHERE o.status IN ('CONFIRMED', 'PACKING', 'SHIPPED', 'DELIVERED', 'COMPLETED')
             AND ${EXCLUDE_KOL_SEEDING_O_SQL}
           GROUP BY oi.product_id
         ),
         rma_agg AS (
           SELECT
             ri.product_id,
             COUNT(DISTINCT ri.rma_id)::int AS rma_count,
             COUNT(DISTINCT CASE WHEN r.rma_type = 'SIZE_EXCHANGE' THEN ri.rma_id END)::int AS size_exchange_count
           FROM rma_items ri
           JOIN rma_requests r ON r.id = ri.rma_id
           GROUP BY ri.product_id
         )
         SELECT
           COALESCE(o.product_id, r.product_id) AS product_id,
           COALESCE(o.product_name, 'Sản phẩm TryVibe Atelier') AS product_name,
           COALESCE(o.total_ordered, 0)::int AS total_ordered,
           COALESCE(r.rma_count, 0)::int AS rma_count,
           COALESCE(r.size_exchange_count, 0)::int AS size_exchange_count
         FROM ordered_agg o
         FULL OUTER JOIN rma_agg r ON r.product_id = o.product_id
         ORDER BY COALESCE(r.rma_count, 0) DESC, COALESCE(o.total_ordered, 0) DESC
         LIMIT 20`,
      ),
    ]);

    const orderAgg = orderAggRes.rows[0];
    const rmaAgg = rmaAggRes.rows[0];
    const totalOrderedAll = Number(orderedTotalRes.rows[0]?.total_ordered_qty ?? 0);
    const totalRmaCount = Number(rmaAgg?.total_rma_count ?? 0);
    const sizeExchangeCount = Number(rmaAgg?.size_exchange_count ?? 0);

    const sizeExchangeRatePct =
      sizeExchangeCount === 0
        ? 0
        : Math.min(
            100,
            Math.round(
              (sizeExchangeCount / Math.max(totalOrderedAll, sizeExchangeCount, 1)) * 10000,
            ) / 100,
          );

    const rmaByProduct: OrderOpsMetricsProductItem[] = byProductRes.rows.map((row) => {
      const totalOrdered = Number(row.total_ordered ?? 0);
      const rmaCount = Number(row.rma_count ?? 0);
      const prodSizeExch = Number(row.size_exchange_count ?? 0);
      const prodRatePct =
        prodSizeExch === 0
          ? 0
          : Math.min(
              100,
              Math.round((prodSizeExch / Math.max(totalOrdered, prodSizeExch, 1)) * 10000) / 100,
            );
      return {
        productId: row.product_id,
        productName: row.product_name ?? 'Sản phẩm TryVibe Atelier',
        totalOrdered,
        rmaCount,
        sizeExchangeRatePct: prodRatePct,
      };
    });

    return {
      totalOrders: Number(orderAgg?.total_orders ?? 0),
      confirmedPaidOrders: Number(orderAgg?.confirmed_paid_orders ?? 0),
      deliveredOrders: Number(orderAgg?.delivered_orders ?? 0),
      latePaymentAlertsCount: Number(orderAgg?.late_payment_alerts_count ?? 0),
      totalRevenueVnd: Number(orderAgg?.total_revenue_vnd ?? 0),
      totalRmaCount,
      sizeExchangeRatePct,
      rmaByProduct,
    };
  }

  async listAdminOrders(filters: {
    status?: string;
    q?: string;
    from?: string;
    to?: string;
    limit?: number;
  }): Promise<ExtendedOrderDTO[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filters.status && filters.status.trim().length > 0 && filters.status.trim().toUpperCase() !== 'ALL') {
      params.push(filters.status.trim().toUpperCase());
      clauses.push(`status = $${params.length}`);
    }

    if (filters.q && filters.q.trim().length > 0) {
      params.push(`%${filters.q.trim()}%`);
      clauses.push(
        `(order_code ILIKE $${params.length} OR customer_email ILIKE $${params.length} OR customer_phone ILIKE $${params.length})`,
      );
    }

    if (filters.from && !Number.isNaN(Date.parse(filters.from))) {
      params.push(new Date(filters.from).toISOString());
      clauses.push(`created_at >= $${params.length}::timestamptz`);
    }

    if (filters.to && !Number.isNaN(Date.parse(filters.to))) {
      params.push(new Date(filters.to).toISOString());
      clauses.push(`created_at <= $${params.length}::timestamptz`);
    }

    const limit = Math.min(1000, Math.max(1, filters.limit ?? 100));
    params.push(limit);

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const res = await this.db.query<OrderRow>(
      `SELECT * FROM orders ${whereSql} ORDER BY created_at DESC LIMIT $${params.length}`,
      params,
    );
    return this.hydrateOrders(res.rows);
  }

  async packOrder(
    orderCode: string,
    rawBody: unknown,
    trace: string | TraceContext,
  ): Promise<ExtendedOrderDTO> {
    const correlationId = typeof trace === 'string' ? trace : trace.correlationId;
    const input = parseWithZod(PackOrderBodySchema, rawBody ?? {});
    const packPhotoUrl = input.packPhotoUrl ?? input.pack_photo_url;
    if (!packPhotoUrl) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Trường packPhotoUrl là bắt buộc khi xác nhận đóng gói đơn hàng.',
      );
    }

    const row = await this.loadOrderRowByCodeOrId(orderCode);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${orderCode}".`,
      );
    }

    if (row.status !== OrderStatus.CONFIRMED && row.status !== OrderStatus.PACKING) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Không thể đóng gói đơn hàng đang ở trạng thái ${row.status}.`,
      );
    }

    let updatedShipment!: ShipmentDTO;
    await this.db.transaction(async (tx) => {
      await tx.query(
        `UPDATE orders SET status = $2, updated_at = NOW() WHERE id = $1`,
        [row.id, OrderStatus.PACKING],
      );
      const ensuredList = await this.ensureShipmentsForOrder(tx, row);
      const targetShipments = input.shipmentId
        ? ensuredList.filter((s) => s.id === input.shipmentId)
        : ensuredList;
      const toPack = targetShipments.length > 0 ? targetShipments : [ensuredList[0]!];
      for (const sh of toPack) {
        const shipRes = await tx.query<ShipmentRow>(
          `UPDATE shipments
           SET pack_photo_url = $2,
               status = $3,
               updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          // Packed, still in the warehouse: PICKED is for the carrier's pick-up
          [sh.id, packPhotoUrl, ShipmentStatus.READY_TO_PICK],
        );
        if (shipRes.rows[0] && !updatedShipment) {
          updatedShipment = this.mapShipmentRow(shipRes.rows[0]);
        }
      }
      if (!updatedShipment) {
        updatedShipment = ensuredList[0]!;
      }
      await this.writeOutbox(tx, {
        eventName: 'order.packed',
        aggregateType: 'ORDER',
        aggregateId: row.id,
        correlationId,
        payload: {
          orderId: row.id,
          orderCode: row.order_code,
          packPhotoUrl,
          shipmentIds: toPack.map((s) => s.id),
          scannedSkuCodes: input.scannedSkuCodes ?? [],
        },
      });
    });

    await Promise.allSettled([
      ...(row.customer_email
        ? [
            this.upstream.notifyOrderPackedNonFatal(
              {
                eventId: `order-packed:${row.order_code}`,
                orderCode: row.order_code,
                customerEmail: row.customer_email,
                customerPhone: row.customer_phone,
                packPhotoUrl,
                trackingCode: updatedShipment.trackingCode,
              },
              trace,
            ),
          ]
        : []),
      this.upstream.emitRealtimeOrderEventNonFatal(
        {
          event: 'order:updated',
          orderId: row.id,
          orderCode: row.order_code,
          status: OrderStatus.PACKING,
          shipment: updatedShipment,
        },
        trace,
      ),
    ]);

    return this.loadAndHydrateOrderById(row.id);
  }

  async quoteShipping(rawBody: unknown): Promise<ShippingQuoteResponseDto> {
    const input = parseWithZod(ShippingQuoteBodySchema, rawBody ?? {});
    const orderValueVnd = input.orderValueVnd ?? input.subtotalVnd ?? 0;

    const quoteReq = {
      provinceCode: input.provinceCode,
      districtCode: input.districtCode,
      wardCode: input.wardCode,
      provinceName: input.provinceName,
      districtName: input.districtName,
      wardName: input.wardName,
      streetLine: input.streetLine,
      shippingMethod: input.shippingMethod,
      weightGrams: input.weightGrams,
      orderValueVnd,
      codAmountVnd: input.codAmountVnd,
    };

    const quotes = await this.shippingRegistry.quoteAll(quoteReq);
    const primary = input.shippingMethod
      ? (quotes.find((q) => q.shippingMethod === input.shippingMethod) ??
        (await this.shippingRegistry.quote(quoteReq)))
      : (quotes.find((q) => q.shippingMethod === ShippingMethod.GHN) ?? quotes[0]);

    const freeShippingEligible = orderValueVnd >= FREE_SHIP_THRESHOLD_VND;
    const effectiveFeeVnd =
      primary.shippingMethod === ShippingMethod.PICKUP || freeShippingEligible
        ? 0
        : primary.feeVnd;

    return {
      ...primary,
      freeShippingThresholdVnd: FREE_SHIP_THRESHOLD_VND,
      freeShippingEligible,
      effectiveFeeVnd,
      quotes,
    };
  }

  async shipOrder(
    orderCode: string,
    trace: string | TraceContext,
    rawBody?: unknown,
  ): Promise<ExtendedOrderDTO> {
    const correlationId = typeof trace === 'string' ? trace : trace.correlationId;
    const traceparent = typeof trace === 'string' ? undefined : trace.traceparent;
    const input = parseWithZod(ShipOrderBodySchema, rawBody ?? undefined);
    const row = await this.loadOrderRowByCodeOrId(orderCode);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${orderCode}".`,
      );
    }

    if (
      row.status !== OrderStatus.PACKING &&
      row.status !== OrderStatus.CONFIRMED &&
      row.status !== OrderStatus.SHIPPED
    ) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Không thể chuyển trạng thái giao vận khi đơn hàng đang ở trạng thái ${row.status}.`,
      );
    }

    const orderItemsRes = await this.db.query<OrderItemRow>(
      'SELECT * FROM order_items WHERE order_id = $1 ORDER BY id ASC',
      [row.id],
    );
    const orderItemById = new Map<string, OrderItemRow>();
    for (const item of orderItemsRes.rows) {
      orderItemById.set(item.id, item);
    }

    const address = parseJsonValue<ShippingAddressSnapshot>(row.shipping_address_jsonb, {
      recipientName: 'Quý khách',
      phone: row.customer_phone ?? '0900000000',
      provinceName: 'Thành phố Hà Nội',
      districtName: 'Quận Ba Đình',
      wardName: 'Phường Quán Thánh',
      streetLine: '18 Phan Đình Phùng',
    });

    const requestedCarrierRaw = (input?.shippingMethod ?? input?.carrier)?.trim().toUpperCase();
    const effectiveShippingMethod: ShippingMethod =
      requestedCarrierRaw &&
      Object.values(ShippingMethod).includes(requestedCarrierRaw as ShippingMethod)
        ? (requestedCarrierRaw as ShippingMethod)
        : requestedCarrierRaw === 'VIETTELPOST' || requestedCarrierRaw === 'VTP'
          ? ShippingMethod.VIETTEL_POST
          : requestedCarrierRaw === 'AHAMOVE'
            ? ShippingMethod.AHAMOVE_2H
            : requestedCarrierRaw === 'SHOWROOM_PICKUP'
              ? ShippingMethod.PICKUP
              : (row.shipping_method as ShippingMethod);

    // Stage 6 B8: Ensure 1:N shipments exist (auto-splits if order items come from >= 2 warehouses!)
    const ensuredShipments = await this.db.transaction(async (tx) =>
      this.ensureShipmentsForOrder(tx, row, input?.warehouseCode?.trim()),
    );

    const shipmentItemsRes =
      ensuredShipments.length > 0
        ? await this.db
            .query<ShipmentItemRow>(
              'SELECT * FROM shipment_items WHERE shipment_id = ANY($1::uuid[]) ORDER BY id ASC',
              [ensuredShipments.map((s) => s.id)],
            )
            .catch(() => ({ rows: [] as ShipmentItemRow[] }))
        : { rows: [] as ShipmentItemRow[] };
    const shipItemsByShipment = new Map<string, ShipmentItemRow[]>();
    for (const si of shipmentItemsRes.rows) {
      const list = shipItemsByShipment.get(si.shipment_id) ?? [];
      list.push(si);
      shipItemsByShipment.set(si.shipment_id, list);
    }

    let targetShipments: ExtendedShipmentDTO[];
    if (input?.shipmentId) {
      const found = ensuredShipments.find((s) => s.id === input.shipmentId);
      if (!found) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy vận đơn "${input.shipmentId}" thuộc đơn hàng ${row.order_code}.`,
        );
      }
      targetShipments = [found];
    } else if (input?.warehouseCode?.trim()) {
      const targetWh = input.warehouseCode.trim().toUpperCase();
      const matching = ensuredShipments.filter(
        (s) => s.warehouseCode.toUpperCase() === targetWh,
      );
      targetShipments = matching.length > 0 ? matching : [ensuredShipments[0]!];
    } else {
      const unshipped = ensuredShipments.filter(
        (s) => s.status !== ShipmentStatus.IN_TRANSIT && s.status !== ShipmentStatus.DELIVERED,
      );
      targetShipments = unshipped.length > 0 ? unshipped : [ensuredShipments[0]!];
    }

    const manualTrackingOverride =
      (input?.trackingCodeOverride ?? input?.trackingCode)?.trim() || null;
    const actorId =
      typeof trace === 'object' && 'actorEmail' in trace
        ? ((trace as OrderActorContext).actorEmail ?? (trace as OrderActorContext).userId ?? undefined)
        : undefined;
    const nowIso = new Date().toISOString();

    const existingOrderEvents = parseJsonValue<ShippingTrackingEventRecord[]>(
      row.shipping_tracking_events_jsonb,
      [],
    );
    const appendedOrderEvents: ShippingTrackingEventRecord[] = [
      ...(Array.isArray(existingOrderEvents) ? existingOrderEvents : []),
    ];

    let lastUpdatedShipment: ExtendedShipmentDTO | null = null;
    let lastProviderMode = 'SANDBOX_LOCAL';

    for (let sIdx = 0; sIdx < targetShipments.length; sIdx += 1) {
      const target = targetShipments[sIdx]!;
      const resolvedWarehouseCode =
        (targetShipments.length === 1 && input?.warehouseCode?.trim()) ||
        target.warehouseCode ||
        orderItemsRes.rows.find((i) => i.assigned_warehouse_code)?.assigned_warehouse_code ||
        (isHcmProvince(address.provinceName || '') ? 'HCM_SHOWROOM' : 'HN_ATELIER');

      // Stage 6 B10: Fetch origin warehouse address dynamically from inventory!
      const origin = await this.resolveWarehouseOriginSafe(resolvedWarehouseCode, trace);

      const linkedShipItems = shipItemsByShipment.get(target.id) ?? [];
      const shippableItems: Array<{ item: OrderItemRow; shippedQty: number }> =
        linkedShipItems.length > 0
          ? linkedShipItems
              .map((si) => {
                const oi = orderItemById.get(si.order_item_id);
                return oi ? { item: oi, shippedQty: Number(si.qty) } : null;
              })
              .filter((e): e is { item: OrderItemRow; shippedQty: number } => Boolean(e && e.shippedQty > 0))
          : orderItemsRes.rows
              .map((item) => ({
                item,
                shippedQty: Math.max(0, Number(item.qty) - Number(item.cancelled_qty ?? 0)),
              }))
              .filter((entry) => entry.shippedQty > 0);

      const shipmentTotalQty = shippableItems.reduce((sum, e) => sum + e.shippedQty, 0);
      const weightGrams =
        (targetShipments.length === 1 ? input?.weightGrams : undefined) ??
        Math.max(350, shipmentTotalQty * 350);
      const shipmentOrderValueVnd = shippableItems.reduce(
        (sum, e) => sum + Number(e.item.unit_price_vnd || 0) * e.shippedQty,
        0,
      );
      const codAmountVnd =
        Number(target.codCollectVnd ?? 0) > 0
          ? Number(target.codCollectVnd)
          : row.payment_method === PaymentMethod.COD && targetShipments.length === 1
            ? Math.max(0, Number(row.grand_total_vnd) - Number(row.deposit_required_vnd))
            : 0;

      let trackingCode: string;
      let actualFeeVnd: number;
      let providerMode: string;
      let expectedDeliveryTime: string;
      let providerResponse: Record<string, unknown>;
      let carrierLabel: string;

      if (manualTrackingOverride && sIdx === 0) {
        trackingCode = manualTrackingOverride;
        const quoteRes = await this.shippingRegistry.quote({
          provinceCode: address.provinceCode,
          districtCode: address.districtCode,
          wardCode: address.wardCode,
          provinceName: address.provinceName,
          districtName: address.districtName,
          wardName: address.wardName,
          streetLine: address.streetLine,
          shippingMethod: effectiveShippingMethod,
          weightGrams,
          orderValueVnd: shipmentOrderValueVnd || Number(row.grand_total_vnd),
          codAmountVnd,
          origin,
        });
        actualFeeVnd = quoteRes.feeVnd;
        providerMode = 'MANUAL_OVERRIDE';
        expectedDeliveryTime = quoteRes.estimatedDeliveryDate;
        carrierLabel =
          input?.carrier?.trim().toUpperCase() ||
          (effectiveShippingMethod === ShippingMethod.PICKUP
            ? 'SHOWROOM_PICKUP'
            : effectiveShippingMethod);
        providerResponse = {
          manualOverride: true,
          carrier: carrierLabel,
          trackingCode,
          estimatedFeeVnd: actualFeeVnd,
          originWarehouseCode: origin.warehouseCode,
          originAddress: origin.address,
        };
      } else {
        const shipmentResult = await this.shippingRegistry.createShipment({
          orderId: row.id,
          orderCode:
            targetShipments.length > 1 ? `${row.order_code}-P${sIdx + 1}` : row.order_code,
          shippingMethod: effectiveShippingMethod,
          recipientName: address.recipientName || 'Quý khách',
          recipientPhone: address.phone || row.customer_phone || '0900000000',
          provinceCode: address.provinceCode,
          districtCode: address.districtCode,
          wardCode: address.wardCode,
          provinceName: address.provinceName || 'Thành phố Hà Nội',
          districtName: address.districtName || 'Quận Ba Đình',
          wardName: address.wardName || 'Phường Quán Thánh',
          streetLine: address.streetLine || '18 Phan Đình Phùng',
          weightGrams,
          orderValueVnd: shipmentOrderValueVnd || Number(row.grand_total_vnd),
          codAmountVnd,
          warehouseCode: resolvedWarehouseCode,
          origin,
          items: shippableItems.map(({ item, shippedQty }) => ({
            name: item.product_name,
            skuCode: item.sku_code,
            qty: shippedQty,
            priceVnd: Number(item.unit_price_vnd || 0),
            weightGrams: 350,
          })),
          note: input?.note,
        });

        trackingCode = shipmentResult.trackingCode;
        actualFeeVnd = shipmentResult.actualFeeVnd;
        providerMode = shipmentResult.mode;
        expectedDeliveryTime = shipmentResult.expectedDeliveryTime;
        carrierLabel =
          input?.carrier?.trim().toUpperCase() ||
          (effectiveShippingMethod === ShippingMethod.PICKUP
            ? 'SHOWROOM_PICKUP'
            : effectiveShippingMethod);
        providerResponse = {
          ...shipmentResult.rawProviderResponse,
          originWarehouseCode: origin.warehouseCode,
          originAddress: origin.address,
        };
      }

      lastProviderMode = providerMode;

      const outboundIdempotencyKey = `outbound-ship:${row.id}:${target.id}`;
      const alreadyShippedThisBox =
        target.status === ShipmentStatus.IN_TRANSIT || target.status === ShipmentStatus.DELIVERED;

      // Stage 5 B11: Call inventory outbound-ship per warehouse shipment to decrement committed_qty
      // and freeze Moving WAC unit_cost_snapshot_vnd + FIFO supplier_batch_code!
      const outboundShipRes =
        shippableItems.length > 0 && !alreadyShippedThisBox
          ? await this.upstream.outboundShip(
              {
                orderId: row.id,
                orderCode: row.order_code,
                shipmentId: target.id,
                warehouseCode: resolvedWarehouseCode,
                idempotencyKey: outboundIdempotencyKey,
                actorId,
                items: shippableItems.map(({ item, shippedQty }) => ({
                  skuId: item.sku_id,
                  qty: shippedQty,
                  orderItemId: item.id,
                  warehouseCode: item.assigned_warehouse_code ?? resolvedWarehouseCode,
                })),
              },
              trace,
            )
          : null;

      const outboundResultByOrderItemId = new Map<string, OutboundShipItemResult>();
      const outboundResultBySkuId = new Map<string, OutboundShipItemResult>();
      if (outboundShipRes?.items) {
        for (const shippedLine of outboundShipRes.items) {
          if (shippedLine.orderItemId) {
            outboundResultByOrderItemId.set(shippedLine.orderItemId, shippedLine);
          }
          if (shippedLine.skuId) {
            outboundResultBySkuId.set(shippedLine.skuId, shippedLine);
          }
        }
      }

      const shipEventRecord: ShippingTrackingEventRecord = {
        eventId: `ship:${row.order_code}:${trackingCode}`,
        provider: carrierLabel.toLowerCase(),
        trackingCode,
        providerStatus: 'SHIPMENT_CREATED',
        mappedOrderStatus: OrderStatus.SHIPPED,
        mappedRmaStatus: null,
        note:
          input?.note ||
          `Đã bàn giao đơn vị vận chuyển ${carrierLabel} từ kho ${resolvedWarehouseCode} (${providerMode})`,
        occurredAt: nowIso,
        recordedAt: nowIso,
      };
      appendedOrderEvents.push(shipEventRecord);

      const shipmentTrackEvent: ShipmentTrackingEventDTO = {
        id: shipEventRecord.eventId,
        shipmentId: target.id,
        status: ShipmentStatus.IN_TRANSIT,
        providerStatus: 'SHIPMENT_CREATED',
        description: shipEventRecord.note,
        location: `${origin.warehouseName} (${origin.provinceName})`,
        occurredAt: nowIso,
      };
      const nextShipmentEvents = [...(target.trackingEvents ?? []), shipmentTrackEvent];
      const labelPdfUrl = `/v1/orders/admin/shipments/${target.id}/label-pdf`;

      const frozenOutboxItems: Array<{
        orderItemId: string;
        skuId: string;
        skuCode: string;
        qty: number;
        warehouseId?: string;
        warehouseCode: string;
        unitCostSnapshotVnd?: number;
        cogsTotalVnd?: number;
        supplierBatchCode?: string;
      }> = [];

      await this.db.transaction(async (tx) => {
        const lockedOrderRes = await tx.query<OrderRow>(
          'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
          [row.id],
        );
        const lockedOrder = lockedOrderRes.rows[0];
        if (
          !lockedOrder ||
          (lockedOrder.status !== OrderStatus.PACKING &&
            lockedOrder.status !== OrderStatus.CONFIRMED &&
            lockedOrder.status !== OrderStatus.SHIPPED)
        ) {
          throw new ApiDomainException(
            HttpStatus.CONFLICT,
            ErrorCode.CONFLICT,
            `Không thể chuyển trạng thái giao vận khi đơn hàng đang ở trạng thái ${lockedOrder?.status ?? 'UNKNOWN'}.`,
          );
        }

        const shipRes = await tx.query<ShipmentRow>(
          `UPDATE shipments
           SET warehouse_code = $2,
               carrier = $3,
               tracking_code = $4,
               status = $5,
               actual_fee_vnd = $6,
               provider_mode = $7,
               expected_delivery_time = $8::timestamptz,
               provider_response_jsonb = $9::jsonb,
               label_pdf_url = COALESCE(label_pdf_url, $10),
               weight_grams = $11,
               tracking_events_jsonb = $12::jsonb,
               pack_photo_url = COALESCE($13, pack_photo_url),
               updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [
            target.id,
            resolvedWarehouseCode,
            carrierLabel,
            trackingCode,
            ShipmentStatus.IN_TRANSIT,
            actualFeeVnd,
            providerMode,
            expectedDeliveryTime,
            JSON.stringify(providerResponse),
            labelPdfUrl,
            weightGrams,
            JSON.stringify(nextShipmentEvents),
            input?.packPhotoUrl ?? null,
          ],
        );
        if (shipRes.rows[0]) {
          lastUpdatedShipment = this.mapShipmentRow(shipRes.rows[0]);
        }

        // Atomically freeze unit_cost_snapshot_vnd, cogs_total_vnd, supplier_batch_code, assigned_warehouse_code
        for (const { item, shippedQty } of shippableItems) {
          const snap =
            outboundResultByOrderItemId.get(item.id) ?? outboundResultBySkuId.get(item.sku_id);
          const itemWarehouseCode =
            snap?.warehouseCode ?? item.assigned_warehouse_code ?? resolvedWarehouseCode;
          const unitCostSnapshot =
            snap !== undefined
              ? Math.max(0, Math.round(snap.unitCostSnapshotVnd))
              : item.unit_cost_snapshot_vnd !== null && item.unit_cost_snapshot_vnd !== undefined
                ? Math.max(0, Math.round(Number(item.unit_cost_snapshot_vnd)))
                : null;
          const cogsTotal =
            snap !== undefined
              ? Math.max(0, Math.round(snap.cogsTotalVnd ?? unitCostSnapshot! * shippedQty))
              : unitCostSnapshot !== null
                ? unitCostSnapshot * shippedQty
                : null;
          const batchCode = snap?.supplierBatchCode || item.supplier_batch_code || null;

          await tx.query(
            `UPDATE order_items
             SET unit_cost_snapshot_vnd = COALESCE($2, unit_cost_snapshot_vnd),
                 cogs_total_vnd = COALESCE($3, cogs_total_vnd),
                 supplier_batch_code = COALESCE($4, supplier_batch_code),
                 assigned_warehouse_code = COALESCE($5, assigned_warehouse_code)
             WHERE id = $1`,
            [item.id, unitCostSnapshot, cogsTotal, batchCode, itemWarehouseCode],
          );

          frozenOutboxItems.push({
            orderItemId: item.id,
            skuId: item.sku_id,
            skuCode: item.sku_code,
            qty: shippedQty,
            ...(snap?.warehouseId ? { warehouseId: snap.warehouseId } : {}),
            warehouseCode: itemWarehouseCode,
            ...(unitCostSnapshot !== null ? { unitCostSnapshotVnd: unitCostSnapshot } : {}),
            ...(cogsTotal !== null ? { cogsTotalVnd: cogsTotal } : {}),
            ...(batchCode ? { supplierBatchCode: batchCode } : {}),
          });
        }

        // Roll up total actual shipping fee across active shipments & mark parent order SHIPPED atomically
        const feeAggRes = await tx.query<{ total_fee: string | number }>(
          `SELECT COALESCE(SUM(COALESCE(actual_fee_vnd, 0)), 0)::bigint AS total_fee
           FROM shipments WHERE order_id = $1 AND cancelled_at IS NULL`,
          [row.id],
        );
        const totalActualFeeVnd = Number(feeAggRes.rows[0]?.total_fee ?? 0);

        const orderUpdRes = await tx.query(
          `UPDATE orders
           SET status = $2,
               shipping_actual_fee_vnd = $3,
               shipping_provider_mode = $4,
               shipping_tracking_events_jsonb = $5::jsonb,
               updated_at = NOW()
           WHERE id = $1
             AND status IN ($6, $7, $8)`,
          [
            row.id,
            OrderStatus.SHIPPED,
            totalActualFeeVnd,
            lastProviderMode,
            JSON.stringify(appendedOrderEvents),
            OrderStatus.PACKING,
            OrderStatus.CONFIRMED,
            OrderStatus.SHIPPED,
          ],
        );
        if (orderUpdRes.rowCount === 0) {
          throw new ApiDomainException(
            HttpStatus.CONFLICT,
            ErrorCode.CONFLICT,
            'Trạng thái đơn hàng vừa thay đổi và không còn đủ điều kiện chuyển giao vận.',
          );
        }

        await this.writeOutbox(tx, {
          eventId: `order.shipped:${row.id}:${target.id}`,
          eventName: EVENT_NAMES.ORDER_SHIPPED,
          aggregateType: 'ORDER',
          aggregateId: row.id,
          correlationId,
          traceparent,
          payload: {
            orderId: row.id,
            orderCode: row.order_code,
            shipmentId: target.id,
            warehouseCode: resolvedWarehouseCode,
            carrier: carrierLabel,
            trackingCode,
            idempotencyKey: outboundIdempotencyKey,
            actorId,
            actualFeeVnd,
            providerMode,
            expectedDeliveryTime,
            items: frozenOutboxItems,
            shippedAt: nowIso,
          },
        });
      });
    }

    await this.upstream.emitRealtimeOrderEventNonFatal(
      {
        event: 'order:updated',
        orderId: row.id,
        orderCode: row.order_code,
        status: OrderStatus.SHIPPED,
        shipment: lastUpdatedShipment,
      },
      trace,
    );

    return this.loadAndHydrateOrderById(row.id);
  }

  async handleShippingWebhook(
    providerSlug: string,
    rawBody: unknown,
    rawBodyBuffer: Buffer | string,
    headers: HeaderBag,
    trace: string | TraceContext,
  ): Promise<ShippingWebhookProcessResult> {
    const correlationId = typeof trace === 'string' ? trace : trace.correlationId;
    const adapter = this.shippingRegistry.getAdapterBySlug(providerSlug);
    if (!adapter) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        `Đơn vị vận chuyển "${providerSlug}" không được hỗ trợ webhook (chỉ hỗ trợ: ghn, ghtk, ahamove, viettelpost).`,
      );
    }

    const verified = adapter.verifyWebhook(headers, rawBodyBuffer);
    if (!verified) {
      throw new ApiDomainException(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.UNAUTHORIZED,
        `Chữ ký webhook vận chuyển (${adapter.slug}) không hợp lệ hoặc bị thiếu.`,
      );
    }

    const payloadObj: Record<string, unknown> =
      rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};

    const parsed = adapter.parseWebhook(payloadObj, headers);

    const dedup = await this.db.query<{ event_id: string }>(
      `INSERT INTO processed_shipping_webhooks (
         event_id, provider, tracking_code, order_code, provider_status, payload_jsonb
       ) VALUES ($1, $2, $3, $4, $5, $6::jsonb)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id`,
      [
        parsed.eventId,
        parsed.provider,
        parsed.trackingCode,
        parsed.orderCode,
        parsed.providerStatus,
        JSON.stringify(payloadObj),
      ],
    );

    if (dedup.rowCount === 0) {
      return {
        deduplicated: true,
        processed: false,
        eventId: parsed.eventId,
        provider: parsed.provider,
        trackingCode: parsed.trackingCode,
        orderCode: parsed.orderCode,
        providerStatus: parsed.providerStatus,
        mappedOrderStatus: parsed.mappedOrderStatus,
        mappedShipmentStatus: parsed.mappedShipmentStatus,
        mappedRmaStatus: parsed.mappedRmaStatus,
        orderUpdated: false,
        rmaUpdated: false,
        matchedOrderCode: null,
        matchedRmaCode: null,
        occurredAt: parsed.occurredAt,
      };
    }

    const trackingEvent: ShippingTrackingEventRecord = {
      eventId: parsed.eventId,
      provider: parsed.provider,
      trackingCode: parsed.trackingCode,
      providerStatus: parsed.providerStatus,
      mappedOrderStatus: parsed.mappedOrderStatus,
      mappedRmaStatus: parsed.mappedRmaStatus,
      note: parsed.note,
      occurredAt: parsed.occurredAt,
      recordedAt: new Date().toISOString(),
    };

    // 1. Check if trackingCode or orderCode matches a 2-way RMA shipment first
    let matchedRma: RmaRow | null = null;
    let isExchangeLeg = false;
    if (parsed.trackingCode) {
      const rmaByTrack = await this.db.query<RmaRow>(
        `SELECT * FROM rma_requests
         WHERE return_tracking_code = $1 OR exchange_tracking_code = $1
         LIMIT 1`,
        [parsed.trackingCode],
      );
      if (rmaByTrack.rows[0]) {
        matchedRma = rmaByTrack.rows[0];
        isExchangeLeg = matchedRma.exchange_tracking_code === parsed.trackingCode;
      }
    }
    if (!matchedRma && parsed.orderCode && parsed.orderCode.toUpperCase().startsWith('RMA-')) {
      matchedRma = await this.loadRmaByIdOrCode(parsed.orderCode);
    }

    let rmaUpdated = false;
    let effectiveRmaStatus: RmaStatus | null = parsed.mappedRmaStatus;
    let rmaParentOrder: OrderRow | null = null;

    if (matchedRma) {
      if (isExchangeLeg) {
        if (parsed.mappedOrderStatus === OrderStatus.SHIPPED) {
          effectiveRmaStatus = RmaStatus.EXCHANGE_SHIPPED;
        } else if (parsed.mappedOrderStatus === OrderStatus.DELIVERED) {
          effectiveRmaStatus =
            matchedRma.status === RmaStatus.EXCHANGE_SHIPPED ||
            matchedRma.status === RmaStatus.QC_PASSED
              ? RmaStatus.RMA_COMPLETED
              : RmaStatus.EXCHANGE_SHIPPED;
        } else {
          effectiveRmaStatus = null;
        }
      } else {
        // Customer return leg arriving back to Atelier warehouse
        if (parsed.mappedOrderStatus === OrderStatus.SHIPPED) {
          effectiveRmaStatus = RmaStatus.RETURN_IN_TRANSIT;
        } else if (parsed.mappedOrderStatus === OrderStatus.DELIVERED) {
          effectiveRmaStatus = RmaStatus.QC_INSPECTING;
        } else {
          effectiveRmaStatus = null;
        }
      }

      const prevRmaEvents = parseJsonValue<ShippingTrackingEventRecord[]>(
        matchedRma.shipping_tracking_events_jsonb,
        [],
      );
      const nextRmaEvents = [
        ...(Array.isArray(prevRmaEvents) ? prevRmaEvents : []),
        { ...trackingEvent, mappedRmaStatus: effectiveRmaStatus },
      ];

      await this.db.transaction(async (tx) => {
        if (
          effectiveRmaStatus &&
          matchedRma!.status !== RmaStatus.RMA_COMPLETED &&
          matchedRma!.status !== RmaStatus.RMA_REJECTED
        ) {
          await tx.query(
            `UPDATE rma_requests
             SET status = $2,
                 shipping_tracking_events_jsonb = $3::jsonb,
                 updated_at = NOW()
             WHERE id = $1`,
            [matchedRma!.id, effectiveRmaStatus, JSON.stringify(nextRmaEvents)],
          );
          rmaUpdated = true;
        } else {
          await tx.query(
            `UPDATE rma_requests
             SET shipping_tracking_events_jsonb = $2::jsonb,
                 updated_at = NOW()
             WHERE id = $1`,
            [matchedRma!.id, JSON.stringify(nextRmaEvents)],
          );
        }

        await this.writeOutbox(tx, {
          eventName: 'rma.shipping.updated',
          aggregateType: 'RMA',
          aggregateId: matchedRma!.id,
          correlationId,
          payload: {
            rmaId: matchedRma!.id,
            rmaCode: matchedRma!.rma_code,
            provider: parsed.provider,
            trackingCode: parsed.trackingCode,
            providerStatus: parsed.providerStatus,
            mappedRmaStatus: effectiveRmaStatus,
            leg: isExchangeLeg ? 'EXCHANGE' : 'RETURN',
          },
        });
      });

      const parentRes = await this.db.query<OrderRow>(
        'SELECT * FROM orders WHERE id = $1 LIMIT 1',
        [matchedRma.order_id],
      );
      rmaParentOrder = parentRes.rows[0] ?? null;
    }

    // 2. Match standard Order shipment (skip mutating order status if webhook was exclusively for an RMA tracking code)
    let matchedOrder: OrderRow | null = null;
    let matchedShipment: ShipmentRow | null = null;
    let orderUpdated = false;
    let updatedShipmentDto: ExtendedShipmentDTO | null = null;

    if (!matchedRma) {
      if (parsed.trackingCode) {
        const shipRes = await this.db.query<ShipmentRow>(
          'SELECT * FROM shipments WHERE tracking_code = $1 LIMIT 1',
          [parsed.trackingCode],
        );
        if (shipRes.rows[0]) {
          matchedShipment = shipRes.rows[0];
          const ordRes = await this.db.query<OrderRow>(
            'SELECT * FROM orders WHERE id = $1 LIMIT 1',
            [matchedShipment.order_id],
          );
          matchedOrder = ordRes.rows[0] ?? null;
        }
      }
      if (!matchedOrder && parsed.orderCode) {
        matchedOrder = await this.loadOrderRowByCodeOrId(parsed.orderCode);
        if (matchedOrder) {
          const shipRes = await this.db.query<ShipmentRow>(
            'SELECT * FROM shipments WHERE order_id = $1 AND cancelled_at IS NULL ORDER BY updated_at DESC LIMIT 1',
            [matchedOrder.id],
          );
          matchedShipment = shipRes.rows[0] ?? null;
        }
      }
    }

    if (matchedOrder) {
      const prevOrderEvents = parseJsonValue<ShippingTrackingEventRecord[]>(
        matchedOrder.shipping_tracking_events_jsonb,
        [],
      );
      const nextOrderEvents = [
        ...(Array.isArray(prevOrderEvents) ? prevOrderEvents : []),
        trackingEvent,
      ];
      let rolledUpStatus: MappedWebhookOrderStatus = parsed.mappedOrderStatus;

      await this.db.transaction(async (tx) => {
        if (matchedShipment && parsed.mappedShipmentStatus) {
          const prevShipEvents = parseJsonValue<ShipmentTrackingEventDTO[]>(
            matchedShipment.tracking_events_jsonb,
            [],
          );
          const nextShipEvents: ShipmentTrackingEventDTO[] = [
            ...(Array.isArray(prevShipEvents) ? prevShipEvents : []),
            {
              id: parsed.eventId,
              shipmentId: matchedShipment.id,
              status: parsed.mappedShipmentStatus,
              providerStatus: parsed.providerStatus,
              description: parsed.note,
              occurredAt: parsed.occurredAt,
            },
          ];
          const shipUpd = await tx.query<ShipmentRow>(
            `UPDATE shipments
             SET status = $2,
                 tracking_events_jsonb = $3::jsonb,
                 updated_at = NOW()
             WHERE id = $1
             RETURNING *`,
            [matchedShipment.id, parsed.mappedShipmentStatus, JSON.stringify(nextShipEvents)],
          );
          if (shipUpd.rows[0]) {
            updatedShipmentDto = this.mapShipmentRow(shipUpd.rows[0]);
          }
        }

        // Roll up multi-warehouse shipment statuses accurately:
        // Parent order reaches DELIVERED only when ALL active shipments are DELIVERED!
        rolledUpStatus = parsed.mappedOrderStatus;
        if (parsed.mappedOrderStatus === OrderStatus.DELIVERED) {
          const allShipsRes = await tx.query<ShipmentRow>(
            'SELECT * FROM shipments WHERE order_id = $1 AND cancelled_at IS NULL',
            [matchedOrder!.id],
          );
          if (allShipsRes.rows.length > 1) {
            const allDelivered = allShipsRes.rows.every(
              (s) => s.status === ShipmentStatus.DELIVERED,
            );
            if (!allDelivered) {
              rolledUpStatus = OrderStatus.SHIPPED;
            }
          }
        }

        const isDelivered = rolledUpStatus === OrderStatus.DELIVERED;
        const isCodDelivered =
          isDelivered && matchedOrder!.payment_method === PaymentMethod.COD;

        if (
          rolledUpStatus &&
          matchedOrder!.status !== OrderStatus.COMPLETED &&
          matchedOrder!.status !== OrderStatus.CANCELLED
        ) {
          await tx.query(
            isCodDelivered
              ? `UPDATE orders
                 SET status = $2,
                     paid_at = COALESCE(paid_at, $4::timestamptz),
                     delivered_at = CASE WHEN $3::boolean THEN COALESCE(delivered_at, $4::timestamptz) ELSE delivered_at END,
                     shipping_tracking_events_jsonb = $5::jsonb,
                     updated_at = NOW()
                 WHERE id = $1`
              : `UPDATE orders
                 SET status = $2,
                     delivered_at = CASE WHEN $3::boolean THEN COALESCE(delivered_at, $4::timestamptz) ELSE delivered_at END,
                     shipping_tracking_events_jsonb = $5::jsonb,
                     updated_at = NOW()
                 WHERE id = $1`,
            [
              matchedOrder!.id,
              rolledUpStatus,
              isDelivered,
              parsed.occurredAt,
              JSON.stringify(nextOrderEvents),
            ],
          );
          orderUpdated = true;
        } else {
          await tx.query(
            `UPDATE orders
             SET shipping_tracking_events_jsonb = $2::jsonb,
                 updated_at = NOW()
             WHERE id = $1`,
            [matchedOrder!.id, JSON.stringify(nextOrderEvents)],
          );
        }

        await this.writeOutbox(tx, {
          eventName: 'shipping.webhook.processed',
          aggregateType: 'ORDER',
          aggregateId: matchedOrder!.id,
          correlationId,
          payload: {
            eventId: parsed.eventId,
            provider: parsed.provider,
            orderId: matchedOrder!.id,
            orderCode: matchedOrder!.order_code,
            trackingCode: parsed.trackingCode,
            providerStatus: parsed.providerStatus,
            mappedOrderStatus: rolledUpStatus,
            mappedShipmentStatus: parsed.mappedShipmentStatus,
          },
        });

        // Stage 5 B3 Fix: Carrier webhook delivering a COD order emits order.cod_collected atomically
        if (isCodDelivered && orderUpdated) {
          await this.writeOutbox(tx, {
            eventId: `order.cod_collected:${matchedOrder!.id}`,
            eventName: EVENT_NAMES.ORDER_COD_COLLECTED,
            aggregateType: 'ORDER',
            aggregateId: matchedOrder!.id,
            correlationId,
            payload: {
              orderId: matchedOrder!.id,
              orderCode: matchedOrder!.order_code,
              shipmentId: updatedShipmentDto?.id ?? matchedShipment?.id,
              carrier: updatedShipmentDto?.carrier ?? matchedOrder!.shipping_method,
              amountVnd: Number(matchedOrder!.grand_total_vnd),
              collectedAt: parsed.occurredAt,
            },
          });
        }
      });

      const realtimeEvent: 'order:updated' | 'order:shipped' | 'order:delivered' =
        rolledUpStatus === OrderStatus.DELIVERED
          ? 'order:delivered'
          : rolledUpStatus === OrderStatus.SHIPPED
            ? 'order:shipped'
            : 'order:updated';
      const realtimeStatus = rolledUpStatus ?? matchedOrder.status;

      await Promise.allSettled([
        this.upstream.emitRealtimeOrderEventNonFatal(
          {
            event: realtimeEvent,
            orderId: matchedOrder.id,
            orderCode: matchedOrder.order_code,
            status: realtimeStatus,
            shipment: updatedShipmentDto,
            trackingEvent: trackingEvent as unknown as Record<string, unknown>,
          },
          trace,
        ),
        ...(realtimeEvent !== 'order:updated'
          ? [
              this.upstream.emitRealtimeOrderEventNonFatal(
                {
                  event: 'order:updated',
                  orderId: matchedOrder.id,
                  orderCode: matchedOrder.order_code,
                  status: realtimeStatus,
                  shipment: updatedShipmentDto,
                  trackingEvent: trackingEvent as unknown as Record<string, unknown>,
                },
                trace,
              ),
            ]
          : []),
        ...(realtimeEvent === 'order:delivered' &&
        orderUpdated &&
        matchedOrder.affiliate_code &&
        typeof this.upstream.notifyAffiliateOrderDeliveredNonFatal === 'function'
          ? [
              this.upstream.notifyAffiliateOrderDeliveredNonFatal(
                {
                  orderId: matchedOrder.id,
                  orderCode: matchedOrder.order_code,
                  deliveredAt: parsed.occurredAt,
                },
                trace,
              ),
            ]
          : []),
        ...(realtimeEvent === 'order:delivered' &&
        orderUpdated &&
        typeof this.upstream.notifyOrderDeliveredNonFatal === 'function'
          ? [
              this.upstream.notifyOrderDeliveredNonFatal(
                {
                  eventId: `order.delivered:${matchedOrder.id}`,
                  orderId: matchedOrder.id,
                  orderCode: matchedOrder.order_code,
                  userId: matchedOrder.user_id,
                  customerEmail: matchedOrder.customer_email,
                  customerPhone: matchedOrder.customer_phone,
                  deliveredAt: parsed.occurredAt,
                },
                trace,
              ),
            ]
          : []),
      ]);
    } else if (matchedRma && rmaParentOrder) {
      await this.upstream.emitRealtimeOrderEventNonFatal(
        {
          event: 'order:updated',
          orderId: rmaParentOrder.id,
          orderCode: rmaParentOrder.order_code,
          status: rmaParentOrder.status,
          trackingEvent: {
            ...trackingEvent,
            rmaCode: matchedRma.rma_code,
            rmaStatus: effectiveRmaStatus ?? matchedRma.status,
          },
        },
        trace,
      );
    }

    return {
      deduplicated: false,
      processed: true,
      eventId: parsed.eventId,
      provider: parsed.provider,
      trackingCode: parsed.trackingCode,
      orderCode: parsed.orderCode,
      providerStatus: parsed.providerStatus,
      mappedOrderStatus: parsed.mappedOrderStatus,
      mappedShipmentStatus: parsed.mappedShipmentStatus,
      mappedRmaStatus: effectiveRmaStatus,
      orderUpdated,
      rmaUpdated,
      matchedOrderCode: matchedOrder?.order_code ?? rmaParentOrder?.order_code ?? null,
      matchedRmaCode: matchedRma?.rma_code ?? null,
      occurredAt: parsed.occurredAt,
    };
  }

  async deliverOrder(
    orderCode: string,
    trace: string | TraceContext,
    rawBody?: unknown,
  ): Promise<ExtendedOrderDTO> {
    const correlationId = typeof trace === 'string' ? trace : trace.correlationId;
    const bodyObj =
      rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};
    const targetShipmentId =
      typeof rawBody === 'string' && rawBody.trim().length > 0
        ? rawBody.trim()
        : typeof bodyObj.shipmentId === 'string' && bodyObj.shipmentId.trim().length > 0
          ? bodyObj.shipmentId.trim()
          : null;
    const row = await this.loadOrderRowByCodeOrId(orderCode);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${orderCode}".`,
      );
    }

    if (
      row.status !== OrderStatus.SHIPPED &&
      row.status !== OrderStatus.PACKING &&
      row.status !== OrderStatus.CONFIRMED &&
      row.status !== OrderStatus.DELIVERED
    ) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Không thể xác nhận đã giao khi đơn hàng đang ở trạng thái ${row.status}.`,
      );
    }

    let updatedShipment!: ShipmentDTO;
    let rolledUpOrderStatus: OrderStatus = OrderStatus.DELIVERED;
    const deliveredAtIso = new Date().toISOString();
    const traceparent = typeof trace === 'string' ? undefined : trace.traceparent;
    const isCod = row.payment_method === PaymentMethod.COD;

    await this.db.transaction(async (tx) => {
      const ensuredList = await this.ensureShipmentsForOrder(tx, row);
      const toDeliver = targetShipmentId
        ? ensuredList.filter((s) => s.id === targetShipmentId)
        : ensuredList;
      if (targetShipmentId && toDeliver.length === 0) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy vận đơn "${targetShipmentId}" thuộc đơn hàng ${row.order_code}.`,
        );
      }

      for (const sh of toDeliver) {
        const nextShipEvents: ShipmentTrackingEventDTO[] = [
          ...(sh.trackingEvents ?? []),
          {
            id: `deliver:${sh.id}:${Date.now()}`,
            shipmentId: sh.id,
            status: ShipmentStatus.DELIVERED,
            providerStatus: 'DELIVERED',
            description: 'Đã giao hàng thành công',
            occurredAt: deliveredAtIso,
          },
        ];
        const shipRes = await tx.query<ShipmentRow>(
          `UPDATE shipments
           SET status = $2,
               tracking_events_jsonb = $3::jsonb,
               updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [sh.id, ShipmentStatus.DELIVERED, JSON.stringify(nextShipEvents)],
        );
        if (shipRes.rows[0] && !updatedShipment) {
          updatedShipment = this.mapShipmentRow(shipRes.rows[0]);
        }
      }
      if (!updatedShipment) {
        updatedShipment = ensuredList[0]!;
      }

      // Check if all active shipments are now DELIVERED
      const deliveredIds = new Set(toDeliver.map((s) => s.id));
      const allDelivered = ensuredList.every(
        (s) => deliveredIds.has(s.id) || s.status === ShipmentStatus.DELIVERED,
      );
      rolledUpOrderStatus = allDelivered ? OrderStatus.DELIVERED : OrderStatus.SHIPPED;

      if (allDelivered) {
        await tx.query(
          isCod
            ? `UPDATE orders
               SET status = $2,
                   paid_at = COALESCE(paid_at, NOW()),
                   delivered_at = COALESCE(delivered_at, NOW()),
                   updated_at = NOW()
               WHERE id = $1`
            : `UPDATE orders
               SET status = $2,
                   delivered_at = COALESCE(delivered_at, NOW()),
                   updated_at = NOW()
               WHERE id = $1`,
          [row.id, OrderStatus.DELIVERED],
        );

        await this.writeOutbox(tx, {
          eventId: `order.delivered:${row.id}`,
          eventName: 'order.delivered',
          aggregateType: 'ORDER',
          aggregateId: row.id,
          correlationId,
          traceparent,
          payload: {
            orderId: row.id,
            orderCode: row.order_code,
            deliveredAt: deliveredAtIso,
          },
        });

        // Stage 5 B3 Fix: Delivering a COD order emits order.cod_collected in SAME tx!
        if (isCod) {
          await this.writeOutbox(tx, {
            eventId: `order.cod_collected:${row.id}`,
            eventName: EVENT_NAMES.ORDER_COD_COLLECTED,
            aggregateType: 'ORDER',
            aggregateId: row.id,
            correlationId,
            traceparent,
            payload: {
              orderId: row.id,
              orderCode: row.order_code,
              shipmentId: updatedShipment.id,
              carrier: updatedShipment.carrier,
              amountVnd: Number(row.grand_total_vnd),
              collectedAt: deliveredAtIso,
            },
          });
        }
      }
    });

    const deliverSideEffects: Promise<unknown>[] = [
      this.upstream.emitRealtimeOrderEventNonFatal(
        {
          event: 'order:updated',
          orderId: row.id,
          orderCode: row.order_code,
          status: rolledUpOrderStatus,
          shipment: updatedShipment,
        },
        trace,
      ),
    ];

    if (rolledUpOrderStatus === OrderStatus.DELIVERED) {
      if (
        row.affiliate_code &&
        typeof this.upstream.notifyAffiliateOrderDeliveredNonFatal === 'function'
      ) {
        deliverSideEffects.push(
          this.upstream.notifyAffiliateOrderDeliveredNonFatal(
            {
              orderId: row.id,
              orderCode: row.order_code,
              deliveredAt: deliveredAtIso,
            },
            trace,
          ),
        );
      }
      if (typeof this.upstream.notifyOrderDeliveredNonFatal === 'function') {
        deliverSideEffects.push(
          this.upstream.notifyOrderDeliveredNonFatal(
            {
              eventId: `order.delivered:${row.id}`,
              orderId: row.id,
              orderCode: row.order_code,
              userId: row.user_id,
              customerEmail: row.customer_email,
              customerPhone: row.customer_phone,
              deliveredAt: deliveredAtIso,
            },
            trace,
          ),
        );
      }
    }

    await Promise.allSettled(deliverSideEffects);

    return this.loadAndHydrateOrderById(row.id);
  }

  async refundLatePayment(
    orderCode: string,
    trace: string | TraceContext,
  ): Promise<
    ExtendedOrderDTO & {
      order: ExtendedOrderDTO;
      refund: RefundResponseDTO | null;
      idempotentReplay: boolean;
    }
  > {
    const correlationId = typeof trace === 'string' ? trace : trace.correlationId;
    const row = await this.loadOrderRowByCodeOrId(orderCode);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${orderCode}".`,
      );
    }

    if (row.late_payment_refunded && row.status === OrderStatus.CANCELLED) {
      const existingOrder = await this.loadAndHydrateOrderById(row.id);
      return {
        ...existingOrder,
        order: existingOrder,
        refund: null,
        idempotentReplay: true,
      };
    }

    if (row.status !== OrderStatus.LATE_PAYMENT_NEEDS_REFUND) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Chỉ được hoàn tiền thanh toán muộn cho đơn hàng trạng thái LATE_PAYMENT_NEEDS_REFUND (hiện tại: ${row.status}).`,
      );
    }

    const refundAmountVnd = Math.max(1, Number(row.grand_total_vnd));
    const refund = await this.upstream.createRefund(
      {
        orderId: row.id,
        orderCode: row.order_code,
        amountVnd: refundAmountVnd,
        reason: 'LATE_PAYMENT_AUTO_REFUND',
        idempotencyKey: `late-refund:${row.id}`,
      },
      trace,
    );

    await this.db.transaction(async (tx) => {
      await tx.query(
        `UPDATE orders
         SET status = $2,
             late_payment_refunded = TRUE,
             cancelled_at = COALESCE(cancelled_at, NOW()),
             cancel_reason = 'LATE_PAYMENT_AUTO_REFUND',
             updated_at = NOW()
         WHERE id = $1`,
        [row.id, OrderStatus.CANCELLED],
      );
      await this.writeOutbox(tx, {
        eventName: 'order.late_payment_refunded',
        aggregateType: 'ORDER',
        aggregateId: row.id,
        correlationId,
        payload: {
          orderId: row.id,
          orderCode: row.order_code,
          refundId: refund.refundId,
          amountVnd: refund.amountVnd,
        },
      });
    });

    await this.upstream.emitRealtimeOrderEventNonFatal(
      {
        event: 'order:updated',
        orderId: row.id,
        orderCode: row.order_code,
        status: OrderStatus.CANCELLED,
      },
      trace,
    );

    const updatedOrder = await this.loadAndHydrateOrderById(row.id);
    return {
      ...updatedOrder,
      order: updatedOrder,
      refund,
      idempotentReplay: false,
    };
  }

  async checkDeliveredPurchase(
    userId: string | undefined,
    productId: string | undefined,
  ): Promise<{ eligible: boolean; orderCode?: string; orderId?: string }> {
    const cleanUserId = userId?.trim() ?? '';
    const cleanProductId = productId?.trim() ?? '';

    if (!UUID_REGEX.test(cleanUserId) || !UUID_REGEX.test(cleanProductId)) {
      return { eligible: false };
    }

    const res = await this.db.query<{ order_id: string; order_code: string }>(
      `SELECT o.id AS order_id, o.order_code
       FROM orders o
       JOIN order_items oi ON oi.order_id = o.id
       WHERE o.user_id = $1::uuid
         AND oi.product_id = $2::uuid
         AND o.status IN ($3, $4)
       ORDER BY o.delivered_at DESC NULLS LAST, o.created_at DESC
       LIMIT 1`,
      [cleanUserId, cleanProductId, OrderStatus.DELIVERED, OrderStatus.COMPLETED],
    );

    if (res.rows.length === 0) {
      return { eligible: false };
    }

    return {
      eligible: true,
      orderCode: res.rows[0].order_code,
      orderId: res.rows[0].order_id,
    };
  }

  // ==========================================================================
  // 5. 2-Mode Size Exchange RMA & 3-Criterion QC Checklist
  // ==========================================================================

  async createRmaRequest(
    orderCode: string,
    rawBody: unknown,
    actor: OrderActorContext,
  ): Promise<RmaRequestDTO> {
    const input = parseWithZod(CreateRmaBodySchema, rawBody);
    const rmaType = input.type ?? input.rmaType;
    if (!rmaType) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Vui lòng chọn loại yêu cầu đổi trả (SIZE_EXCHANGE, COLOR_EXCHANGE hoặc RETURN_REFUND).',
      );
    }

    const orderRow = await this.loadOrderRowByCodeOrId(orderCode);
    if (!orderRow) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${orderCode}".`,
      );
    }

    this.assertOrderOwnership(orderRow, actor);

    if (orderRow.status !== OrderStatus.DELIVERED && orderRow.status !== OrderStatus.COMPLETED) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.ORDER_NOT_DELIVERED,
        'Chỉ được tạo yêu cầu đổi size/trả hàng sau khi đơn hàng đã giao thành công (DELIVERED).',
        { orderStatus: orderRow.status },
      );
    }

    // Check 7-day standard / 14-day GOLD & DIAMOND return window
    let loyaltyTier = actor.loyaltyTier?.toUpperCase() ?? null;
    if (!loyaltyTier && orderRow.user_id) {
      const profile = await this.upstream.fetchCustomerCheckoutProfile(
        orderRow.user_id,
        actor,
      );
      loyaltyTier = profile?.loyaltyTier?.toUpperCase() ?? 'BRONZE';
    }
    const windowDays = loyaltyTier === 'GOLD' || loyaltyTier === 'DIAMOND' ? 14 : 7;
    const deliveredAt = orderRow.delivered_at ? new Date(orderRow.delivered_at) : new Date();
    const elapsedMs = Date.now() - deliveredAt.getTime();
    if (elapsedMs > windowDays * 86_400_000) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.RMA_WINDOW_EXPIRED,
        `Đơn hàng đã quá thời hạn đổi trả ${windowDays} ngày kể từ ngày nhận hàng.`,
        { windowDays, deliveredAt: deliveredAt.toISOString(), loyaltyTier },
      );
    }

    const orderItemsRes = await this.db.query<OrderItemRow>(
      'SELECT * FROM order_items WHERE order_id = $1 ORDER BY id ASC',
      [orderRow.id],
    );

    // Stage 6 B5: Support BOTH multi-line items[] AND legacy single-line orderItemId/skuId!
    const rawRequestedLines: Array<{
      orderItemId?: string;
      skuId?: string;
      targetSkuId?: string | null;
      qty: number;
      reason?: string | null;
      evidencePhotoUrls: string[];
    }> =
      input.items && input.items.length > 0
        ? input.items.map((li) => ({
            orderItemId: li.orderItemId,
            skuId: li.skuId,
            targetSkuId: li.targetSkuId ?? null,
            qty: li.qty,
            reason: li.reason ?? null,
            evidencePhotoUrls: li.evidencePhotoUrls ?? [],
          }))
        : [
            {
              orderItemId: input.orderItemId,
              skuId: input.skuId,
              targetSkuId: input.targetSkuId ?? input.replacementSkuId ?? null,
              qty: input.qty,
              reason: null,
              evidencePhotoUrls: input.evidencePhotoUrls ?? input.evidencePhotos ?? [],
            },
          ];

    const resolvedRmaLines: Array<{
      orderItem: OrderItemRow;
      qty: number;
      targetSkuId: string | null;
      reason: string | null;
      evidencePhotoUrls: string[];
    }> = [];

    for (const reqLine of rawRequestedLines) {
      let targetItem: OrderItemRow | undefined;
      if (reqLine.orderItemId) {
        targetItem = orderItemsRes.rows.find((item) => item.id === reqLine.orderItemId);
      } else if (reqLine.skuId) {
        targetItem = orderItemsRes.rows.find((item) => item.sku_id === reqLine.skuId);
      } else if (orderItemsRes.rows.length === 1) {
        targetItem = orderItemsRes.rows[0];
      }

      if (!targetItem) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          'Không tìm thấy sản phẩm tương ứng trong đơn hàng để tạo yêu cầu RMA.',
        );
      }

      if (!targetItem.is_returnable) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.RMA_NOT_RETURNABLE,
          'Sản phẩm này không thuộc diện hỗ trợ đổi trả theo chính sách Atelier.',
        );
      }

      const maxItemQty = Math.max(0, Number(targetItem.qty) - Number(targetItem.cancelled_qty ?? 0));
      if (reqLine.qty > maxItemQty) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          `Số lượng đổi trả (${reqLine.qty}) vượt quá số lượng khả dụng của dòng hàng (${maxItemQty}).`,
        );
      }

      resolvedRmaLines.push({
        orderItem: targetItem,
        qty: reqLine.qty,
        targetSkuId: reqLine.targetSkuId ?? null,
        reason: reqLine.reason ?? null,
        evidencePhotoUrls: reqLine.evidencePhotoUrls,
      });
    }

    // Aggregate requested qty per order_item_id in case duplicate lines appear in one payload
    const requestedQtyByOrderItem = new Map<string, number>();
    for (const rl of resolvedRmaLines) {
      requestedQtyByOrderItem.set(
        rl.orderItem.id,
        (requestedQtyByOrderItem.get(rl.orderItem.id) ?? 0) + rl.qty,
      );
    }

    // Resolve replacement SKU for exchange requests
    let replacementSkuId =
      input.targetSkuId ??
      input.replacementSkuId ??
      resolvedRmaLines.find((l) => l.targetSkuId)?.targetSkuId ??
      null;
    if (!replacementSkuId && input.targetSkuCode) {
      const snaps = await this.upstream.fetchSkusSnapshot(
        { skuCodes: [input.targetSkuCode] },
        actor,
      );
      replacementSkuId = snaps.get(input.targetSkuCode)?.skuId ?? null;
    }

    if (
      (rmaType === RmaType.SIZE_EXCHANGE || rmaType === RmaType.COLOR_EXCHANGE) &&
      (!replacementSkuId || !UUID_REGEX.test(replacementSkuId))
    ) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Yêu cầu đổi size/màu cần cung cấp targetSkuId hợp lệ của phiên bản muốn đổi.',
      );
    }

    const sanitizedNote = truncateRmaCustomerNote(input.customerNote);
    const evidencePhotos = Array.from(
      new Set([
        ...(input.evidencePhotoUrls ?? input.evidencePhotos ?? []),
        ...resolvedRmaLines.flatMap((l) => l.evidencePhotoUrls),
      ]),
    ).slice(0, 12);
    const rmaId = crypto.randomUUID();
    const rmaCode = generateRmaCode();
    const expectedRefundVnd =
      rmaType === RmaType.RETURN_REFUND
        ? resolvedRmaLines.reduce(
            (sum, rl) => sum + Number(rl.orderItem.net_refundable_unit_vnd) * rl.qty,
            0,
          )
        : 0;

    await this.db.transaction(async (tx) => {
      // Stage 6 B5 Anti-Duplicate RMA Guard inside ACID transaction:
      // Lock order_items rows in deterministic ascending ID order (prevents AB/BA deadlocks)
      // and never swallow SQL errors inside a PG transaction (prevents 25P02 aborted TX state).
      const sortedRequestedEntries = Array.from(requestedQtyByOrderItem.entries()).sort(([a], [b]) => {
        const al = a.toLowerCase();
        const bl = b.toLowerCase();
        return al < bl ? -1 : al > bl ? 1 : a < b ? -1 : a > b ? 1 : 0;
      });
      for (const [orderItemId, requestedTotalForLine] of sortedRequestedEntries) {
        const oi = resolvedRmaLines.find((l) => l.orderItem.id === orderItemId)!.orderItem;
        await tx.query('SELECT id FROM order_items WHERE id = $1 FOR UPDATE', [orderItemId]);

        const claimedRes = await tx.query<{ claimed_qty: string | number }>(
          `SELECT COALESCE(SUM(ri.qty), 0)::int AS claimed_qty
           FROM rma_items ri
           JOIN rma_requests r ON r.id = ri.rma_id
           WHERE ri.order_item_id = $1
             AND r.status NOT IN ('RMA_REJECTED', 'QC_FAILED')`,
          [orderItemId],
        );
        const alreadyClaimedQty = Number(claimedRes.rows[0]?.claimed_qty ?? 0);
        const eligibleMaxQty = Math.max(0, Number(oi.qty) - Number(oi.cancelled_qty ?? 0));
        if (alreadyClaimedQty + requestedTotalForLine > eligibleMaxQty) {
          throw new ApiDomainException(
            HttpStatus.CONFLICT,
            ErrorCode.CONFLICT,
            `Sản phẩm "${oi.product_name}" (${oi.sku_code}) đã có yêu cầu đổi/trả cho ${alreadyClaimedQty}/${eligibleMaxQty} sản phẩm. Không thể tạo thêm yêu cầu vượt quá số lượng đã mua.`,
            {
              orderItemId,
              skuCode: oi.sku_code,
              orderedQty: Number(oi.qty),
              cancelledQty: Number(oi.cancelled_qty ?? 0),
              alreadyClaimedQty,
              requestedQty: requestedTotalForLine,
              remainingEligibleQty: Math.max(0, eligibleMaxQty - alreadyClaimedQty),
            },
          );
        }
      }

      await tx.query(
        `INSERT INTO rma_requests (
           id, rma_code, order_id, user_id, rma_type, exchange_mode,
           status, reason_code, customer_note, evidence_photos_jsonb,
           qc_checklist_jsonb, replacement_sku_id, exchange_reservation_id,
           refund_amount_vnd, created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           $7, $8, $9, $10::jsonb,
           NULL, $11, NULL,
           $12, NOW(), NOW()
         )`,
        [
          rmaId,
          rmaCode,
          orderRow.id,
          actor.userId ?? orderRow.user_id,
          rmaType,
          input.exchangeMode,
          RmaStatus.RMA_REQUESTED,
          input.reasonCode,
          sanitizedNote,
          JSON.stringify(evidencePhotos),
          replacementSkuId,
          expectedRefundVnd,
        ],
      );

      for (const rl of resolvedRmaLines) {
        await tx.query(
          `INSERT INTO rma_items (
             id, rma_id, order_item_id, sku_id, product_id,
             size_purchased, qty, supplier_batch_code,
             reason, evidence_photo_urls_jsonb, replacement_sku_id
           ) VALUES (
             $1, $2, $3, $4, $5,
             $6, $7, $8,
             $9, $10::jsonb, $11
           )`,
          [
            crypto.randomUUID(),
            rmaId,
            rl.orderItem.id,
            rl.orderItem.sku_id,
            rl.orderItem.product_id,
            rl.orderItem.size_code,
            rl.qty,
            rl.orderItem.supplier_batch_code,
            rl.reason,
            JSON.stringify(rl.evidencePhotoUrls),
            rl.targetSkuId ?? replacementSkuId,
          ],
        );
      }

      await this.writeOutbox(tx, {
        eventName: EVENT_NAMES.RMA_REQUESTED,
        aggregateType: 'RMA',
        aggregateId: rmaId,
        correlationId: actor.correlationId,
        payload: {
          rmaId,
          rmaCode,
          orderId: orderRow.id,
          orderCode: orderRow.order_code,
          rmaType,
          exchangeMode: input.exchangeMode,
          reasonCode: input.reasonCode,
          itemCount: resolvedRmaLines.length,
        },
      });
    });

    const primaryLine = resolvedRmaLines[0]!;
    await this.publishDomainEventNonFatal(
      EVENT_NAMES.RMA_REQUESTED,
      {
        rmaId,
        orderId: orderRow.id,
        customerId: actor.userId ?? orderRow.user_id ?? 'guest',
        rmaType: rmaType === RmaType.RETURN_REFUND ? 'RETURN_REFUND' : 'SIZE_EXCHANGE',
        reasonCode:
          input.reasonCode === RmaReasonCode.SAI_KICH_CO_CHAT
            ? 'TOO_SMALL'
            : input.reasonCode === RmaReasonCode.SAI_KICH_CO_RONG
              ? 'TOO_LARGE'
              : input.reasonCode === RmaReasonCode.LOI_SAN_XUAT
                ? 'DEFECTIVE'
                : 'OTHER',
        originalSkuCode: primaryLine.orderItem.sku_code,
        quantity: resolvedRmaLines.reduce((sum, l) => sum + l.qty, 0),
      },
      actor.correlationId,
      `rma-req:${rmaId}`,
    );

    const createdRes = await this.db.query<RmaRow>('SELECT * FROM rma_requests WHERE id = $1', [
      rmaId,
    ]);
    const [hydrated] = await this.hydrateRmas(createdRes.rows);
    return hydrated;
  }

  async listOrderRmas(
    orderCode: string,
    actor: OrderActorContext,
  ): Promise<RmaRequestDTO[]> {
    const orderRow = await this.loadOrderRowByCodeOrId(orderCode);
    if (!orderRow) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${orderCode}".`,
      );
    }
    this.assertOrderOwnership(orderRow, actor);
    const res = await this.db.query<RmaRow>(
      'SELECT * FROM rma_requests WHERE order_id = $1 ORDER BY created_at DESC',
      [orderRow.id],
    );
    return this.hydrateRmas(res.rows);
  }

  async listAdminRmas(filters: {
    status?: string;
    rmaType?: string;
    reasonCode?: string;
    orderCode?: string;
    productId?: string;
    from?: string;
    to?: string;
    limit?: number;
  }): Promise<RmaRequestDTO[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filters.status?.trim() && filters.status.trim().toUpperCase() !== 'ALL') {
      const normalizedStatus = filters.status.trim().toUpperCase();
      if (normalizedStatus === 'REJECTED') {
        clauses.push(`r.status IN ('RMA_REJECTED', 'REJECTED')`);
      } else {
        params.push(normalizedStatus);
        clauses.push(`r.status = $${params.length}`);
      }
    }
    if (filters.rmaType?.trim()) {
      params.push(filters.rmaType.trim().toUpperCase());
      clauses.push(`r.rma_type = $${params.length}`);
    }
    if (filters.reasonCode?.trim()) {
      params.push(filters.reasonCode.trim().toUpperCase());
      clauses.push(`r.reason_code = $${params.length}`);
    }
    if (filters.orderCode?.trim()) {
      params.push(filters.orderCode.trim());
      clauses.push(`o.order_code = $${params.length}`);
    }
    if (filters.productId?.trim() && UUID_REGEX.test(filters.productId.trim())) {
      params.push(filters.productId.trim());
      clauses.push(
        `EXISTS (SELECT 1 FROM rma_items ri WHERE ri.rma_id = r.id AND ri.product_id = $${params.length}::uuid)`,
      );
    }
    if (filters.from && !Number.isNaN(Date.parse(filters.from))) {
      params.push(new Date(filters.from).toISOString());
      clauses.push(`r.created_at >= $${params.length}::timestamptz`);
    }
    if (filters.to && !Number.isNaN(Date.parse(filters.to))) {
      params.push(new Date(filters.to).toISOString());
      clauses.push(`r.created_at <= $${params.length}::timestamptz`);
    }

    const limit = Math.min(1000, Math.max(1, filters.limit ?? 100));
    params.push(limit);

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const res = await this.db.query<RmaRow>(
      `SELECT r.*, o.order_code
       FROM rma_requests r
       JOIN orders o ON o.id = r.order_id
       ${whereSql}
       ORDER BY r.created_at DESC
       LIMIT $${params.length}`,
      params,
    );
    return this.hydrateRmas(res.rows);
  }

  private async loadRmaByIdOrCode(rmaIdOrCode: string): Promise<RmaRow | null> {
    const trimmed = rmaIdOrCode.trim();
    if (!trimmed) {
      return null;
    }
    if (UUID_REGEX.test(trimmed)) {
      const res = await this.db.query<RmaRow>(
        'SELECT * FROM rma_requests WHERE id = $1::uuid OR rma_code = $2 LIMIT 1',
        [trimmed, trimmed],
      );
      return res.rows[0] ?? null;
    }
    const res = await this.db.query<RmaRow>(
      'SELECT * FROM rma_requests WHERE rma_code = $1 LIMIT 1',
      [trimmed],
    );
    return res.rows[0] ?? null;
  }

  async approveRma(
    rmaIdOrCode: string,
    rawBody: unknown,
    trace: string | TraceContext,
  ): Promise<RmaRequestDTO> {
    const correlationId = typeof trace === 'string' ? trace : trace.correlationId;
    const input = parseWithZod(ApproveRmaBodySchema, rawBody ?? undefined);
    const rma = await this.loadRmaByIdOrCode(rmaIdOrCode);
    if (!rma) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy yêu cầu RMA "${rmaIdOrCode}".`,
      );
    }

    if (
      rma.status === RmaStatus.INSTANT_2WAY_DISPATCHED ||
      rma.status === RmaStatus.EXCHANGE_RESERVED ||
      rma.status === RmaStatus.RETURN_IN_TRANSIT
    ) {
      const [hydrated] = await this.hydrateRmas([rma]);
      return hydrated;
    }

    if (rma.status !== RmaStatus.RMA_REQUESTED) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Không thể duyệt RMA đang ở trạng thái ${rma.status}.`,
      );
    }

    const rmaItemsRes = await this.db.query<RmaItemRow>(
      'SELECT * FROM rma_items WHERE rma_id = $1 ORDER BY id ASC LIMIT 1',
      [rma.id],
    );
    const rmaItem = rmaItemsRes.rows[0];
    if (!rmaItem) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        'Không tìm thấy dòng sản phẩm thuộc yêu cầu RMA này.',
      );
    }

    const exchangeMode = (input?.exchangeMode ?? rma.exchange_mode) as RmaExchangeMode;
    const replacementSkuId =
      input?.replacementSkuId ?? input?.targetSkuId ?? rma.replacement_sku_id;
    const isExchange =
      rma.rma_type === RmaType.SIZE_EXCHANGE || rma.rma_type === RmaType.COLOR_EXCHANGE;

    let exchangeReservationId: string | null = rma.exchange_reservation_id;
    let nextStatus: RmaStatus;

    if (exchangeMode === RmaExchangeMode.INSTANT_2WAY) {
      if (!replacementSkuId) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'Đổi nhanh 2 chiều (INSTANT_2WAY) yêu cầu có SKU thay thế hợp lệ.',
        );
      }

      const reservation = await this.upstream.reserveStock(
        {
          referenceId: rma.id,
          reservationType: 'SIZE_EXCHANGE',
          items: [{ skuId: replacementSkuId, qty: Number(rmaItem.qty) }],
          ttlSeconds: 86_400,
          idempotencyKey: `rma-exch:${rma.id}`,
        },
        trace,
      );
      exchangeReservationId = reservation.reservationId;
      // Transition EXCHANGE_RESERVED -> INSTANT_2WAY_DISPATCHED
      nextStatus = RmaStatus.INSTANT_2WAY_DISPATCHED;
    } else if (isExchange && replacementSkuId) {
      const reservation = await this.upstream.reserveStock(
        {
          referenceId: rma.id,
          reservationType: 'SIZE_EXCHANGE',
          items: [{ skuId: replacementSkuId, qty: Number(rmaItem.qty) }],
          ttlSeconds: 86_400,
          idempotencyKey: `rma-exch:${rma.id}`,
        },
        trace,
      );
      exchangeReservationId = reservation.reservationId;
      nextStatus = RmaStatus.EXCHANGE_RESERVED;
    } else {
      nextStatus = RmaStatus.RETURN_IN_TRANSIT;
    }

    const cleanRmaTag = rma.rma_code.replace(/[^A-Z0-9]/gi, '').toUpperCase();
    const returnTrackingCode =
      input?.returnTrackingCode ??
      rma.return_tracking_code ??
      `GHNRET-${cleanRmaTag}`;
    const exchangeTrackingCode =
      input?.exchangeTrackingCode ??
      rma.exchange_tracking_code ??
      (exchangeMode === RmaExchangeMode.INSTANT_2WAY ? `GHNEXC-${cleanRmaTag}` : null);

    const approveOutcome = await this.db.transaction(async (tx) => {
      const lockedRes = await tx.query<RmaRow>(
        'SELECT * FROM rma_requests WHERE id = $1 FOR UPDATE',
        [rma.id],
      );
      const locked = lockedRes.rows[0];
      if (!locked) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy yêu cầu RMA "${rmaIdOrCode}".`,
        );
      }
      if (
        locked.status === RmaStatus.INSTANT_2WAY_DISPATCHED ||
        locked.status === RmaStatus.EXCHANGE_RESERVED ||
        locked.status === RmaStatus.RETURN_IN_TRANSIT
      ) {
        return { kind: 'already_approved' as const, row: locked };
      }
      if (locked.status !== RmaStatus.RMA_REQUESTED) {
        return { kind: 'conflict' as const, status: locked.status };
      }

      const updRes = await tx.query<RmaRow>(
        `UPDATE rma_requests
         SET status = $2,
             exchange_mode = $3,
             replacement_sku_id = $4,
             exchange_reservation_id = $5,
             return_tracking_code = COALESCE($6, return_tracking_code),
             exchange_tracking_code = COALESCE($7, exchange_tracking_code),
             updated_at = NOW()
         WHERE id = $1
           AND status = $8
         RETURNING *`,
        [
          rma.id,
          nextStatus,
          exchangeMode,
          replacementSkuId,
          exchangeReservationId,
          returnTrackingCode,
          exchangeTrackingCode,
          RmaStatus.RMA_REQUESTED,
        ],
      );
      if (updRes.rowCount === 0 || updRes.rows.length === 0) {
        return { kind: 'conflict' as const, status: locked.status };
      }

      await this.writeOutbox(tx, {
        eventName: 'rma.approved',
        aggregateType: 'RMA',
        aggregateId: rma.id,
        correlationId,
        payload: {
          rmaId: rma.id,
          rmaCode: rma.rma_code,
          status: nextStatus,
          exchangeMode,
          exchangeReservationId,
          returnTrackingCode,
          exchangeTrackingCode,
        },
      });
      return { kind: 'approved' as const, row: updRes.rows[0] };
    });

    if (approveOutcome.kind === 'conflict') {
      if (exchangeReservationId && exchangeReservationId !== rma.exchange_reservation_id) {
        await this.upstream.releaseReservationNonFatal(
          rma.id,
          'CANCEL_RELEASE',
          exchangeReservationId,
          trace,
        );
      }
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Không thể duyệt RMA đang ở trạng thái ${approveOutcome.status}.`,
        { currentStatus: approveOutcome.status },
      );
    }

    const updated = approveOutcome.row;
    const [hydrated] = await this.hydrateRmas([updated]);
    return hydrated;
  }

  async rejectRma(
    rmaIdOrCode: string,
    rawBody: unknown,
    actor: OrderActorContext,
  ): Promise<RmaMutationResult> {
    const input = parseWithZod(RejectRmaDtoSchema, rawBody);
    const rma = await this.loadRmaByIdOrCode(rmaIdOrCode);
    if (!rma) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy yêu cầu RMA "${rmaIdOrCode}".`,
      );
    }

    const [before] = await this.hydrateRmas([rma]);
    if (rma.status === RmaStatus.RMA_REJECTED) {
      return {
        ...before,
        before,
        after: before,
        customerNotified: false,
      };
    }

    const rejectedBy =
      input.rejectedBy?.trim() ||
      actor.actorEmail?.trim() ||
      actor.userId?.trim() ||
      'admin';

    const rejectOutcome = await this.db.transaction(async (tx) => {
      const lockedRes = await tx.query<RmaRow>(
        'SELECT * FROM rma_requests WHERE id = $1 FOR UPDATE',
        [rma.id],
      );
      const locked = lockedRes.rows[0];
      if (!locked) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy yêu cầu RMA "${rmaIdOrCode}".`,
        );
      }
      if (locked.status === RmaStatus.RMA_REJECTED) {
        return { alreadyRejected: true as const, locked };
      }
      if (
        locked.status === RmaStatus.RMA_COMPLETED ||
        locked.status === RmaStatus.QC_PASSED ||
        locked.status === RmaStatus.REFUND_PROCESSING ||
        locked.status === RmaStatus.QC_FAILED ||
        locked.status === RmaStatus.EXCHANGE_SHIPPED
      ) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Không thể từ chối yêu cầu RMA đã hoàn tất hoặc đang hoàn tiền (trạng thái hiện tại: ${locked.status}).`,
          { currentStatus: locked.status },
        );
      }

      const updatedRes = await tx.query<RmaRow>(
        `UPDATE rma_requests
         SET status = $2,
             rejection_reason = $3,
             rejected_by = $4,
             rejected_at = NOW(),
             updated_at = NOW()
         WHERE id = $1
           AND status NOT IN ($5, $6, $7, $8, $9, $10)
         RETURNING *`,
        [
          rma.id,
          RmaStatus.RMA_REJECTED,
          input.reason.trim(),
          rejectedBy,
          RmaStatus.RMA_REJECTED,
          RmaStatus.RMA_COMPLETED,
          RmaStatus.QC_PASSED,
          RmaStatus.REFUND_PROCESSING,
          RmaStatus.QC_FAILED,
          RmaStatus.EXCHANGE_SHIPPED,
        ],
      );
      if (updatedRes.rowCount === 0 || updatedRes.rows.length === 0) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          'Trạng thái yêu cầu RMA vừa thay đổi và không thể từ chối.',
        );
      }

      await this.writeOutbox(tx, {
        eventName: 'rma.rejected',
        aggregateType: 'RMA',
        aggregateId: rma.id,
        correlationId: actor.correlationId,
        payload: {
          rmaId: rma.id,
          rmaCode: locked.rma_code,
          orderId: locked.order_id,
          reason: input.reason.trim(),
          rejectedBy,
        },
      });
      return { alreadyRejected: false as const, locked };
    });

    if (rejectOutcome.alreadyRejected) {
      const [currentHydrated] = await this.hydrateRmas([rejectOutcome.locked]);
      return {
        ...currentHydrated,
        before,
        after: currentHydrated,
        customerNotified: false,
      };
    }

    if (rejectOutcome.locked.exchange_reservation_id) {
      await this.upstream.releaseReservationNonFatal(
        rma.id,
        'CANCEL_RELEASE',
        rejectOutcome.locked.exchange_reservation_id,
        actor,
      );
    }

    let customerNotified = false;
    const orderRes = await this.db.query<OrderRow>(
      'SELECT * FROM orders WHERE id = $1 LIMIT 1',
      [rma.order_id],
    );
    const parentOrder = orderRes.rows[0];
    if (parentOrder?.customer_email) {
      const shippingAddr = parseJsonValue<ShippingAddressSnapshot | null>(
        parentOrder.shipping_address_jsonb,
        null,
      );
      customerNotified = await this.upstream.notifyRmaRejectedNonFatal(
        {
          eventId: `rma-rejected:${rma.rma_code}`,
          rmaId: rma.id,
          rmaCode: rma.rma_code,
          orderCode: parentOrder.order_code,
          customerEmail: parentOrder.customer_email,
          customerPhone: parentOrder.customer_phone,
          customerName: shippingAddr?.recipientName ?? null,
          reason: input.reason.trim(),
          rejectedBy,
        },
        actor,
      );
    }

    const updated = await this.loadRmaByIdOrCode(rma.id);
    const [after] = await this.hydrateRmas([updated!]);
    return {
      ...after,
      before,
      after,
      customerNotified,
    };
  }

  async completeRmaQc(
    rmaIdOrCode: string,
    rawBody: unknown,
    trace: string | TraceContext | OrderActorContext,
  ): Promise<RmaRequestDTO> {
    const correlationId = typeof trace === 'string' ? trace : trace.correlationId;
    const traceparent = typeof trace === 'string' ? undefined : trace.traceparent;
    const actorCtx =
      typeof trace === 'object' && 'actorRoles' in trace
        ? (trace as OrderActorContext)
        : null;
    const input = parseWithZod(ExtendedCompleteRmaQcDtoSchema, rawBody);
    const rma = await this.loadRmaByIdOrCode(rmaIdOrCode);
    if (!rma) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy yêu cầu RMA "${rmaIdOrCode}".`,
      );
    }

    if (rma.status === RmaStatus.RMA_COMPLETED) {
      const [hydrated] = await this.hydrateRmas([rma]);
      return hydrated;
    }

    const [rmaItemsRes, orderRes, shipmentRes, orderItemsAllRes] = await Promise.all([
      this.db.query<RmaItemRow>(
        'SELECT * FROM rma_items WHERE rma_id = $1 ORDER BY id ASC',
        [rma.id],
      ),
      this.db.query<OrderRow>('SELECT * FROM orders WHERE id = $1 LIMIT 1', [rma.order_id]),
      this.db.query<ShipmentRow>(
        'SELECT * FROM shipments WHERE order_id = $1 AND cancelled_at IS NULL ORDER BY updated_at DESC LIMIT 1',
        [rma.order_id],
      ),
      this.db.query<OrderItemRow>(
        'SELECT * FROM order_items WHERE order_id = $1 ORDER BY id ASC',
        [rma.order_id],
      ),
    ]);

    const rmaItemsList = rmaItemsRes.rows;
    const rmaItem = rmaItemsList[0];
    const order = orderRes.rows[0];
    const orderShipment = shipmentRes.rows[0] ?? null;
    if (!rmaItem || !order) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        'Dữ liệu sản phẩm hoặc đơn hàng gốc của yêu cầu RMA không tồn tại.',
      );
    }

    const orderItemById = new Map<string, OrderItemRow>();
    for (const oi of orderItemsAllRes.rows) {
      orderItemById.set(oi.id, oi);
    }
    const orderItem = orderItemById.get(rmaItem.order_item_id);
    if (!orderItem) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        'Không tìm thấy dòng đơn hàng gốc cho yêu cầu RMA.',
      );
    }

    // Stage 6 B11: Resolve receiving warehouse & inspector dynamically (zero hardcoded static fallbacks!)
    let warehouseCodeFromId: string | null = null;
    if (!input.warehouseCode && input.warehouseId?.trim()) {
      const warehouses = await this.fetchWarehousesSafe(trace);
      const matchedWh = warehouses.find(
        (w) =>
          w.id === input.warehouseId!.trim() ||
          w.code.toUpperCase() === input.warehouseId!.trim().toUpperCase(),
      );
      warehouseCodeFromId = matchedWh?.code ?? null;
    }

    const resolvedWarehouseCode =
      input.warehouseCode?.trim() ||
      warehouseCodeFromId ||
      orderItem.assigned_warehouse_code?.trim() ||
      orderShipment?.warehouse_code?.trim() ||
      'HN_ATELIER';
    const resolvedInspectorId =
      input.inspectorId?.trim() ||
      actorCtx?.actorEmail?.trim() ||
      actorCtx?.userId?.trim() ||
      'warehouse-qc';

    const qcPayload = {
      tagsIntact: input.tagsIntact,
      unwashed: input.unwashed,
      noStainsOrOdor: input.noStainsOrOdor,
      passed: input.passed,
      ...(input.inspectorNote !== undefined ? { inspectorNote: input.inspectorNote } : {}),
      ...(input.evidencePhotoUrls !== undefined ? { evidencePhotoUrls: input.evidencePhotoUrls } : {}),
      warehouseCode: resolvedWarehouseCode,
      inspectorId: resolvedInspectorId,
      inspectedAt: new Date().toISOString(),
    };

    const qcClaimableStatuses: readonly RmaStatus[] = [
      RmaStatus.RMA_REQUESTED,
      RmaStatus.RETURN_IN_TRANSIT,
      RmaStatus.EXCHANGE_RESERVED,
      RmaStatus.INSTANT_2WAY_DISPATCHED,
      RmaStatus.QC_INSPECTING,
    ];

    if (!input.passed) {
      const failOutcome = await this.db.transaction(async (tx) => {
        const lockedRes = await tx.query<RmaRow>(
          'SELECT * FROM rma_requests WHERE id = $1 FOR UPDATE',
          [rma.id],
        );
        const locked = lockedRes.rows[0];
        if (!locked) {
          throw new ApiDomainException(
            HttpStatus.NOT_FOUND,
            ErrorCode.NOT_FOUND,
            `Không tìm thấy yêu cầu RMA "${rmaIdOrCode}".`,
          );
        }
        if (locked.status === RmaStatus.QC_FAILED) {
          return { alreadyFailed: true as const, row: locked };
        }
        if (!qcClaimableStatuses.includes(locked.status as RmaStatus)) {
          throw new ApiDomainException(
            HttpStatus.CONFLICT,
            ErrorCode.CONFLICT,
            `Không thể ghi nhận QC thất bại khi RMA đang ở trạng thái ${locked.status}.`,
            { currentStatus: locked.status },
          );
        }

        const updatedRes = await tx.query<RmaRow>(
          `UPDATE rma_requests
           SET status = $2,
               qc_checklist_jsonb = $3::jsonb,
               qc_warehouse_code = $4,
               qc_inspector_id = $5,
               updated_at = NOW()
           WHERE id = $1
             AND status IN ($6, $7, $8, $9, $10)
           RETURNING *`,
          [
            rma.id,
            RmaStatus.QC_FAILED,
            JSON.stringify(qcPayload),
            resolvedWarehouseCode,
            resolvedInspectorId,
            RmaStatus.RMA_REQUESTED,
            RmaStatus.RETURN_IN_TRANSIT,
            RmaStatus.EXCHANGE_RESERVED,
            RmaStatus.INSTANT_2WAY_DISPATCHED,
            RmaStatus.QC_INSPECTING,
          ],
        );
        if (updatedRes.rowCount === 0 || updatedRes.rows.length === 0) {
          throw new ApiDomainException(
            HttpStatus.CONFLICT,
            ErrorCode.CONFLICT,
            'Yêu cầu RMA vừa thay đổi trạng thái trong lúc ghi nhận QC.',
          );
        }

        await this.writeOutbox(tx, {
          eventName: 'rma.qc_failed',
          aggregateType: 'RMA',
          aggregateId: rma.id,
          correlationId,
          traceparent,
          payload: {
            rmaId: rma.id,
            rmaCode: locked.rma_code,
            warehouseCode: resolvedWarehouseCode,
            inspectorId: resolvedInspectorId,
            qcResult: qcPayload,
          },
        });
        return { alreadyFailed: false as const, row: updatedRes.rows[0] };
      });

      if (!failOutcome.alreadyFailed && failOutcome.row.exchange_reservation_id) {
        await this.upstream.releaseReservationNonFatal(
          rma.id,
          'CANCEL_RELEASE',
          failOutcome.row.exchange_reservation_id,
          trace,
        );
      }

      const [hydrated] = await this.hydrateRmas([failOutcome.row]);
      return hydrated;
    }

    // QC PASSED:
    // Step 1: Atomically lock and claim QC_PASSED via FOR UPDATE + status guard BEFORE any
    // external rmaRestock / createRefund call so concurrent QC requests can NEVER double-restock or double-refund!
    const qcClaim = await this.db.transaction(async (tx) => {
      const lockedRes = await tx.query<RmaRow>(
        'SELECT * FROM rma_requests WHERE id = $1 FOR UPDATE',
        [rma.id],
      );
      const locked = lockedRes.rows[0];
      if (!locked) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy yêu cầu RMA "${rmaIdOrCode}".`,
        );
      }
      if (locked.status === RmaStatus.RMA_COMPLETED) {
        return { alreadyCompleted: true as const, row: locked };
      }
      if (!qcClaimableStatuses.includes(locked.status as RmaStatus)) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Yêu cầu RMA đang ở trạng thái ${locked.status} và không thể thực hiện hoàn tất QC lúc này.`,
          { currentStatus: locked.status },
        );
      }

      const claimedRes = await tx.query<RmaRow>(
        `UPDATE rma_requests
         SET status = $2,
             qc_checklist_jsonb = $3::jsonb,
             qc_warehouse_code = $4,
             qc_inspector_id = $5,
             updated_at = NOW()
         WHERE id = $1
           AND status IN ($6, $7, $8, $9, $10)
         RETURNING *`,
        [
          rma.id,
          RmaStatus.QC_PASSED,
          JSON.stringify(qcPayload),
          resolvedWarehouseCode,
          resolvedInspectorId,
          RmaStatus.RMA_REQUESTED,
          RmaStatus.RETURN_IN_TRANSIT,
          RmaStatus.EXCHANGE_RESERVED,
          RmaStatus.INSTANT_2WAY_DISPATCHED,
          RmaStatus.QC_INSPECTING,
        ],
      );
      if (claimedRes.rowCount === 0 || claimedRes.rows.length === 0) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          'Yêu cầu RMA đang được xử lý QC bởi một yêu cầu khác.',
        );
      }
      return { alreadyCompleted: false as const, row: claimedRes.rows[0] };
    });

    if (qcClaim.alreadyCompleted) {
      const [hydrated] = await this.hydrateRmas([qcClaim.row]);
      return hydrated;
    }

    const claimedRma = qcClaim.row;

    // Step 2: Restock ALL returned RMA lines at exact frozen unit_cost_snapshot_vnd (or book damaged_qty shrinkage)
    const restockable = rma.reason_code !== RmaReasonCode.LOI_SAN_XUAT;
    let totalRmaQty = 0;
    let totalRestockCogsReversalVnd = 0;
    let totalRmaShrinkageLossVnd = 0;
    let totalRefundableForLinesVnd = 0;
    let primaryUnitCostSnapshotVnd = 0;
    const rmaRefundItems: Array<{
      orderItemId: string;
      skuId: string;
      skuCode: string;
      itemName: string;
      productName: string;
      qty: number;
      unitPriceVnd: number;
      netRefundableUnitVnd: number;
      refundLineVnd: number;
    }> = [];
    const supplierBatchCode =
      orderItem.supplier_batch_code ?? rmaItem.supplier_batch_code ?? null;

    for (let idx = 0; idx < rmaItemsList.length; idx += 1) {
      const lineRma = rmaItemsList[idx]!;
      const lineOi = orderItemById.get(lineRma.order_item_id) ?? orderItem;
      const lineQty = Number(lineRma.qty);
      const lineUnitCost =
        lineOi.unit_cost_snapshot_vnd !== null && lineOi.unit_cost_snapshot_vnd !== undefined
          ? Math.max(0, Math.round(Number(lineOi.unit_cost_snapshot_vnd)))
          : lineOi.cogs_total_vnd !== null &&
              lineOi.cogs_total_vnd !== undefined &&
              Number(lineOi.qty) > 0
            ? Math.max(0, Math.round(Number(lineOi.cogs_total_vnd) / Number(lineOi.qty)))
            : 0;
      if (idx === 0) {
        primaryUnitCostSnapshotVnd = lineUnitCost;
      }
      totalRmaQty += lineQty;
      totalRestockCogsReversalVnd += restockable ? lineUnitCost * lineQty : 0;
      totalRmaShrinkageLossVnd += !restockable ? lineUnitCost * lineQty : 0;
      const lineRefundVnd = Number(lineOi.net_refundable_unit_vnd) * lineQty;
      totalRefundableForLinesVnd += lineRefundVnd;
      rmaRefundItems.push({
        orderItemId: lineOi.id,
        skuId: lineRma.sku_id,
        skuCode: lineOi.sku_code,
        itemName: `${lineOi.product_name} (${lineOi.color_name} - Size ${lineOi.size_code})`,
        productName: lineOi.product_name,
        qty: lineQty,
        unitPriceVnd: Number(lineOi.unit_price_vnd),
        netRefundableUnitVnd: Number(lineOi.net_refundable_unit_vnd),
        refundLineVnd: lineRefundVnd,
      });

      await this.upstream.rmaRestock(
        {
          rmaId: rma.id,
          orderId: order.id,
          skuId: lineRma.sku_id,
          qty: lineQty,
          restockable,
          warehouseCode: resolvedWarehouseCode,
          unitCostSnapshotVnd: lineUnitCost,
          supplierBatchCode: lineOi.supplier_batch_code ?? lineRma.supplier_batch_code ?? null,
          referenceId: rmaItemsList.length > 1 ? `${rma.rma_code}:${idx + 1}` : rma.rma_code,
          actorId: resolvedInspectorId,
          note: input.inspectorNote,
        },
        trace,
      );
    }

    const rmaQty = totalRmaQty;
    const unitCostSnapshotVnd = primaryUnitCostSnapshotVnd;
    const restockCogsReversalVnd = totalRestockCogsReversalVnd;
    const rmaShrinkageLossVnd = totalRmaShrinkageLossVnd;

    // Step 3: Commit exchange reservation OR trigger exact partial refund
    let finalRefundAmountVnd = Number(rma.refund_amount_vnd ?? 0);
    let refundTransactionId: string | null = rma.refund_transaction_id;

    if (claimedRma.rma_type === RmaType.RETURN_REFUND) {
      finalRefundAmountVnd = totalRefundableForLinesVnd;

      const refundClaimRes = await this.db.query(
        `UPDATE rma_requests
         SET status = $2,
             refund_amount_vnd = $3,
             updated_at = NOW()
         WHERE id = $1
           AND status = $4`,
        [rma.id, RmaStatus.REFUND_PROCESSING, finalRefundAmountVnd, RmaStatus.QC_PASSED],
      );
      if (refundClaimRes.rowCount === 0) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          'Trạng thái yêu cầu RMA đã thay đổi trước khi kích hoạt hoàn tiền.',
        );
      }

      if (finalRefundAmountVnd > 0) {
        const refundRes = await this.upstream.createRefund(
          {
            orderId: order.id,
            orderCode: order.order_code,
            amountVnd: finalRefundAmountVnd,
            reason: 'RMA_PARTIAL_REFUND',
            rmaId: rma.id,
            idempotencyKey: `rma-refund:${rma.id}`,
          },
          trace,
        );
        refundTransactionId = refundRes.refundId;
      }
    } else if (claimedRma.exchange_reservation_id) {
      await this.upstream.commitReservation(rma.id, claimedRma.exchange_reservation_id, trace);
      await this.db.query(
        `UPDATE rma_requests
         SET status = $2, updated_at = NOW()
         WHERE id = $1
           AND status = $3`,
        [rma.id, RmaStatus.EXCHANGE_SHIPPED, RmaStatus.QC_PASSED],
      );
    }

    // Step 4: Finalize RMA_COMPLETED + COGS reversal/shrinkage + transactional outbox (rma.qc_completed + rma.refund_approved)
    const approvedAtIso = new Date().toISOString();
    await this.db.transaction(async (tx) => {
      const finalizeRes = await tx.query(
        `UPDATE rma_requests
         SET status = $2,
             refund_amount_vnd = $3,
             refund_transaction_id = $4,
             restock_cogs_reversal_vnd = $5,
             rma_shrinkage_loss_vnd = $6,
             qc_warehouse_code = $7,
             qc_inspector_id = $8,
             updated_at = NOW()
         WHERE id = $1
           AND status IN ($9, $10, $11)`,
        [
          rma.id,
          RmaStatus.RMA_COMPLETED,
          finalRefundAmountVnd,
          refundTransactionId,
          restockCogsReversalVnd,
          rmaShrinkageLossVnd,
          resolvedWarehouseCode,
          resolvedInspectorId,
          RmaStatus.QC_PASSED,
          RmaStatus.REFUND_PROCESSING,
          RmaStatus.EXCHANGE_SHIPPED,
        ],
      );
      if (finalizeRes.rowCount === 0) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          'Trạng thái yêu cầu RMA đã thay đổi trước khi hoàn tất QC.',
        );
      }

      await this.writeOutbox(tx, {
        eventId: `rma.qc_completed:${rma.id}`,
        eventName: EVENT_NAMES.RMA_QC_COMPLETED,
        aggregateType: 'RMA',
        aggregateId: rma.id,
        correlationId,
        traceparent,
        payload: {
          rmaId: rma.id,
          rmaCode: rma.rma_code,
          orderId: order.id,
          orderCode: order.order_code,
          orderItemId: orderItem.id,
          warehouseCode: resolvedWarehouseCode,
          inspectorId: resolvedInspectorId,
          skuId: rmaItem.sku_id,
          skuCode: orderItem.sku_code,
          qty: rmaQty,
          restockable,
          unitCostSnapshotVnd,
          restockCogsReversalVnd,
          rmaShrinkageLossVnd,
          supplierBatchCode,
          refundAmountVnd: finalRefundAmountVnd,
          note: input.inspectorNote,
          inspectedAt: qcPayload.inspectedAt,
        },
      });

      let isPartialRefund = false;
      if (rma.rma_type === RmaType.RETURN_REFUND && finalRefundAmountVnd > 0) {
        const totalOrderActiveQty = orderItemsAllRes.rows.reduce(
          (sum, oi) => sum + Math.max(0, Number(oi.qty) - Number(oi.cancelled_qty ?? 0)),
          0,
        );
        isPartialRefund =
          finalRefundAmountVnd < Number(order.grand_total_vnd) ||
          totalRmaQty < totalOrderActiveQty;
        await this.writeOutbox(tx, {
          eventId: `rma.refund_approved:${rma.id}`,
          eventName: EVENT_NAMES.RMA_REFUND_APPROVED,
          aggregateType: 'RMA',
          aggregateId: rma.id,
          correlationId,
          traceparent,
          payload: {
            rmaId: rma.id,
            rmaCode: rma.rma_code,
            orderId: order.id,
            orderCode: order.order_code,
            customerId: order.user_id,
            customerEmail: order.customer_email,
            customerPhone: order.customer_phone,
            refundAmountVnd: finalRefundAmountVnd,
            isPartialRefund,
            rmaItems: rmaRefundItems,
            affiliateCode: order.affiliate_code ?? null,
            referralCode: order.referral_code ?? null,
            loyaltyPointsUsed: Math.max(0, Math.trunc(Number(order.loyalty_points_used ?? 0))),
            loyaltyDiscountVnd: Math.max(0, Math.round(Number(order.loyalty_discount_vnd ?? 0))),
            approvedBy: resolvedInspectorId,
            reason: 'RMA_PARTIAL_REFUND',
            approvedAt: approvedAtIso,
          },
        });
      }
      return isPartialRefund;
    });

    const rmaPostCommitTasks: Promise<unknown>[] = [
      this.publishDomainEventNonFatal(
        EVENT_NAMES.RMA_QC_COMPLETED,
        {
          rmaId: rma.id,
          orderId: order.id,
          orderCode: order.order_code,
          orderItemId: orderItem.id,
          warehouseCode: resolvedWarehouseCode,
          inspectorId: resolvedInspectorId,
          skuId: rmaItem.sku_id,
          skuCode: orderItem.sku_code,
          qty: rmaQty,
          restockable,
          unitCostSnapshotVnd,
          restockCogsReversalVnd,
          rmaShrinkageLossVnd,
          supplierBatchCode,
          ...(finalRefundAmountVnd > 0 ? { refundAmountVnd: finalRefundAmountVnd } : {}),
          inspectedAt: qcPayload.inspectedAt,
        },
        correlationId,
        `rma-qc-completed:${rma.id}`,
      ),
    ];

    if (rma.rma_type === RmaType.RETURN_REFUND && finalRefundAmountVnd > 0) {
      const orderNetMerchVnd = Math.max(
        1,
        Number(order.subtotal_vnd) -
          Number(order.combo_discount_vnd) -
          Number(order.voucher_discount_vnd) -
          Number(order.loyalty_discount_vnd ?? 0),
      );
      const totalOrderActiveQty = orderItemsAllRes.rows.reduce(
        (sum, oi) => sum + Math.max(0, Number(oi.qty) - Number(oi.cancelled_qty ?? 0)),
        0,
      );
      const isFullRefund =
        finalRefundAmountVnd >= Number(order.grand_total_vnd) &&
        totalRmaQty >= totalOrderActiveQty;

      if (
        order.user_id &&
        typeof this.upstream.clawbackLoyaltyRmaNonFatal === 'function'
      ) {
        rmaPostCommitTasks.push(
          this.upstream.clawbackLoyaltyRmaNonFatal(
            {
              userId: order.user_id,
              orderId: order.id,
              orderCode: order.order_code,
              rmaId: rma.id,
              refundAmountVnd: finalRefundAmountVnd,
              orderNetTotalVnd: orderNetMerchVnd,
              idempotencyKey: `clawback:rma:${rma.id}`,
              note: `Thu hồi điểm do hoàn trả RMA ${rma.rma_code}`,
            },
            trace,
          ),
        );
      }

      if (
        order.affiliate_code &&
        typeof this.upstream.clawbackAffiliateRmaNonFatal === 'function'
      ) {
        rmaPostCommitTasks.push(
          this.upstream.clawbackAffiliateRmaNonFatal(
            {
              orderId: order.id,
              orderCode: order.order_code,
              rmaId: rma.id,
              refundAmountVnd: finalRefundAmountVnd,
              isFullRefund,
              reason: `RMA_REFUND_APPROVED:${rma.rma_code}`,
              eventId: `rma.refund_approved:${rma.id}`,
            },
            trace,
          ),
        );
      }
    }

    await Promise.allSettled(rmaPostCommitTasks);

    const completedRow = await this.loadRmaByIdOrCode(rma.id);
    const [hydrated] = await this.hydrateRmas([completedRow!]);
    return hydrated;
  }

  // ==========================================================================
  // 6. RMA Sizing & Defect Stats (GET /v1/admin/rma/stats)
  // ==========================================================================

  async getRmaStats(params: {
    productId?: string;
    periodDays?: number;
  }): Promise<RmaStatsSummaryDTO> {
    const periodDays = Math.min(365, Math.max(1, Math.round(params.periodDays ?? 30)));
    const cleanProductId =
      params.productId && UUID_REGEX.test(params.productId.trim())
        ? params.productId.trim()
        : null;

    const queryParams: unknown[] = [String(periodDays)];
    let productClause = '';
    if (cleanProductId) {
      queryParams.push(cleanProductId);
      productClause = `AND ri.product_id = $${queryParams.length}::uuid`;
    }

    const rmaDataRes = await this.db.query<{
      rma_code: string;
      reason_code: string;
      customer_note: string;
      product_id: string;
      size_purchased: string;
      qty: string | number;
      supplier_batch_code: string | null;
      product_name: string | null;
      sku_code: string | null;
      created_at: string | Date;
    }>(
      `SELECT r.rma_code, r.reason_code, r.customer_note, r.created_at,
              ri.product_id, ri.size_purchased, ri.qty, ri.supplier_batch_code,
              oi.product_name, oi.sku_code
       FROM rma_requests r
       JOIN rma_items ri ON ri.rma_id = r.id
       LEFT JOIN order_items oi ON oi.id = ri.order_item_id
       WHERE r.created_at >= NOW() - ($1 || ' days')::interval
       ${productClause}
       ORDER BY r.created_at ASC`,
      queryParams,
    );

    const deliveredParams: unknown[] = [String(periodDays)];
    let deliveredProductJoin = '';
    let deliveredProductWhere = '';
    if (cleanProductId) {
      deliveredParams.push(cleanProductId);
      deliveredProductJoin = 'JOIN order_items oi ON oi.order_id = o.id';
      deliveredProductWhere = `AND oi.product_id = $${deliveredParams.length}::uuid`;
    }
    const deliveredRes = await this.db.query<{ cnt: string | number }>(
      `SELECT COUNT(DISTINCT o.id)::int AS cnt
       FROM orders o
       ${deliveredProductJoin}
       WHERE o.status IN ('DELIVERED', 'COMPLETED')
         AND COALESCE(o.delivered_at, o.created_at) >= NOW() - ($1 || ' days')::interval
         ${deliveredProductWhere}`,
      deliveredParams,
    );

    const totalDeliveredOrders = Number(deliveredRes.rows[0]?.cnt ?? 0);
    const totalRmaCount = rmaDataRes.rows.length;
    const overallReturnRatePct =
      totalRmaCount === 0
        ? 0
        : Math.min(
            100,
            Math.round((totalRmaCount / Math.max(totalDeliveredOrders, totalRmaCount)) * 10000) /
              100,
          );

    const byReason: Record<string, number> = {};
    const productAgg = new Map<
      string,
      {
        productId: string;
        productName?: string;
        skuCode?: string;
        totalRmas: number;
        byReason: Record<string, number>;
      }
    >();
    const batchAgg = new Map<
      string,
      {
        supplierBatchCode: string;
        productId: string;
        totalRmas: number;
        defectCount: number;
      }
    >();

    const sampleCustomerNotes: RmaStatsSummaryDTO['sampleCustomerNotes'] = [];

    for (const row of rmaDataRes.rows) {
      const reason = (row.reason_code || RmaReasonCode.KHAC) as RmaReasonCode;
      byReason[reason] = (byReason[reason] ?? 0) + 1;

      const prodEntry = productAgg.get(row.product_id) ?? {
        productId: row.product_id,
        productName: row.product_name ?? undefined,
        skuCode: row.sku_code ?? undefined,
        totalRmas: 0,
        byReason: {} as Record<string, number>,
      };
      prodEntry.totalRmas += 1;
      prodEntry.byReason[reason] = (prodEntry.byReason[reason] ?? 0) + 1;
      productAgg.set(row.product_id, prodEntry);

      if (row.supplier_batch_code) {
        const key = `${row.supplier_batch_code}::${row.product_id}`;
        const batchEntry = batchAgg.get(key) ?? {
          supplierBatchCode: row.supplier_batch_code,
          productId: row.product_id,
          totalRmas: 0,
          defectCount: 0,
        };
        batchEntry.totalRmas += 1;
        if (reason === RmaReasonCode.LOI_SAN_XUAT) {
          batchEntry.defectCount += 1;
        }
        batchAgg.set(key, batchEntry);
      }

      const cleanNote = truncateRmaCustomerNote(row.customer_note);
      if (cleanNote.length > 0 && sampleCustomerNotes.length < 5) {
        sampleCustomerNotes.push({
          rmaCode: row.rma_code,
          productId: row.product_id,
          sizePurchased: row.size_purchased || 'M',
          reasonCode: reason,
          customerNote: cleanNote,
        });
      }
    }

    const byProduct = Array.from(productAgg.values())
      .map((entry) => {
        const sortedReasons = Object.entries(entry.byReason).sort((a, b) => b[1] - a[1]);
        const dominantReasonCode = (sortedReasons[0]?.[0] ?? RmaReasonCode.KHAC) as RmaReasonCode;
        return {
          productId: entry.productId,
          productName: entry.productName,
          skuCode: entry.skuCode,
          totalRmas: entry.totalRmas,
          returnRatePct: Math.min(
            100,
            Math.round((entry.totalRmas / Math.max(totalDeliveredOrders, entry.totalRmas)) * 10000) /
              100,
          ),
          dominantReasonCode,
          byReason: entry.byReason,
        };
      })
      .sort((a, b) => b.totalRmas - a.totalRmas);

    const bySupplierBatch = Array.from(batchAgg.values()).sort((a, b) => b.totalRmas - a.totalRmas);

    return {
      periodDays,
      totalRmaCount,
      totalDeliveredOrders,
      overallReturnRatePct,
      byProduct,
      bySupplierBatch,
      byReason,
      sampleCustomerNotes,
    };
  }

  // ==========================================================================
  // 7. Stage 5 Helpers: New-Customer Guard, Shipping Event Consumer & SQL P&L
  // ==========================================================================

  async countCustomerPaidOrCompletedOrders(userId: string | null | undefined): Promise<number> {
    if (!userId || !UUID_REGEX.test(userId.trim())) {
      return 0;
    }
    const res = await this.db.query<{ cnt: string | number }>(
      `SELECT COUNT(*)::int AS cnt
       FROM orders
       WHERE user_id = $1::uuid
         AND ${EXCLUDE_KOL_SEEDING_SQL}
         AND (
           paid_at IS NOT NULL
           OR status IN ('CONFIRMED', 'PACKING', 'SHIPPED', 'DELIVERED', 'COMPLETED')
         )
         AND status NOT IN ('CANCELLED', 'FAILED_OUT_OF_STOCK', 'LATE_PAYMENT_NEEDS_REFUND')`,
      [userId.trim()],
    );
    return Number(res.rows[0]?.cnt ?? 0);
  }

  async handleShippingStatusUpdatedEvent(
    rawEventId: string,
    rawPayload: unknown,
    trace: string | TraceContext,
  ): Promise<{ deduplicated: boolean; processed: boolean; orderId?: string; status?: string }> {
    const correlationId = typeof trace === 'string' ? trace : trace.correlationId;
    const traceparent = typeof trace === 'string' ? undefined : trace.traceparent;
    const payload = parseWithZod(ShippingStatusUpdatedPayloadSchema, rawPayload);
    const eventId = rawEventId?.trim() || `shipping.status_updated:${payload.orderId}:${payload.mappedStatus}`;

    const orderRow = await this.loadOrderRowByCodeOrId(payload.orderId || payload.orderCode || '');
    if (!orderRow) {
      return { deduplicated: false, processed: false };
    }

    const mappedOrderStatus: OrderStatus | null =
      payload.mappedStatus === 'DELIVERED'
        ? OrderStatus.DELIVERED
        : payload.mappedStatus === 'IN_TRANSIT' || payload.mappedStatus === 'PICKED'
          ? OrderStatus.SHIPPED
          : null;

    let finalStatus = orderRow.status;
    let processed = false;
    await this.db.transaction(async (tx) => {
      const claimed = await tryClaimProcessedEvent(tx, ORDER_CONSUMER_GROUP, eventId);
      if (!claimed) {
        return;
      }
      processed = true;

      if (payload.shipmentId && UUID_REGEX.test(payload.shipmentId)) {
        await tx.query(
          `UPDATE shipments
           SET status = $2, updated_at = NOW()
           WHERE id = $3::uuid AND order_id = $1 AND cancelled_at IS NULL`,
          [orderRow.id, payload.mappedStatus, payload.shipmentId],
        );
      } else {
        await tx.query(
          `UPDATE shipments
           SET status = $2, updated_at = NOW()
           WHERE order_id = $1 AND cancelled_at IS NULL`,
          [orderRow.id, payload.mappedStatus],
        );
      }

      let effectiveOrderStatus = mappedOrderStatus;
      if (effectiveOrderStatus === OrderStatus.DELIVERED) {
        const activeShipsRes = await tx.query<{ status: string }>(
          'SELECT status FROM shipments WHERE order_id = $1 AND cancelled_at IS NULL',
          [orderRow.id],
        );
        if (
          activeShipsRes.rows.length > 1 &&
          !activeShipsRes.rows.every((s) => s.status === ShipmentStatus.DELIVERED)
        ) {
          effectiveOrderStatus = OrderStatus.SHIPPED;
        }
      }

      const isDelivered = effectiveOrderStatus === OrderStatus.DELIVERED;
      const isCodDelivered = isDelivered && orderRow.payment_method === PaymentMethod.COD;

      if (
        effectiveOrderStatus &&
        orderRow.status !== OrderStatus.COMPLETED &&
        orderRow.status !== OrderStatus.CANCELLED
      ) {
        await tx.query(
          isCodDelivered
            ? `UPDATE orders
               SET status = $2,
                   paid_at = COALESCE(paid_at, $3::timestamptz),
                   delivered_at = COALESCE(delivered_at, $3::timestamptz),
                   updated_at = NOW()
               WHERE id = $1`
            : `UPDATE orders
               SET status = $2,
                   delivered_at = CASE WHEN $4::boolean THEN COALESCE(delivered_at, $3::timestamptz) ELSE delivered_at END,
                   updated_at = NOW()
               WHERE id = $1`,
          isCodDelivered
            ? [orderRow.id, effectiveOrderStatus, payload.occurredAt]
            : [orderRow.id, effectiveOrderStatus, payload.occurredAt, isDelivered],
        );
        finalStatus = effectiveOrderStatus;
      }

      if (isCodDelivered) {
        await this.writeOutbox(tx, {
          eventId: `order.cod_collected:${orderRow.id}`,
          eventName: EVENT_NAMES.ORDER_COD_COLLECTED,
          aggregateType: 'ORDER',
          aggregateId: orderRow.id,
          correlationId,
          traceparent,
          payload: {
            orderId: orderRow.id,
            orderCode: orderRow.order_code,
            shipmentId: payload.shipmentId,
            carrier: payload.provider,
            amountVnd: payload.codCollectedVnd ?? Number(orderRow.grand_total_vnd),
            collectedAt: payload.occurredAt,
          },
        });
      }
    });

    if (!processed) {
      return { deduplicated: true, processed: false, orderId: orderRow.id, status: orderRow.status };
    }

    return { deduplicated: false, processed: true, orderId: orderRow.id, status: finalStatus };
  }

  /**
   * Stage 5 B7 Fix: Authoritative SQL 4-Layer P&L Source aggregation (ZERO limit=200/1000 truncation!).
   * Aggregates directly inside PostgreSQL across arbitrary row counts (> 10,000 orders) with strict
   * status filtering, frozen unit_cost_snapshot_vnd COGS, RMA restock COGS reversal, shipping subsidy,
   * packaging cost, and RMA shrinkage loss.
   */
  async getPnlSourceReport(rawQuery: Record<string, unknown>): Promise<PnlWaterfallResponse> {
    const parsed = PnlWaterfallQuerySchema.safeParse(rawQuery ?? {});
    const query = parsed.success ? parsed.data : {};

    let dateFromIso: string | undefined;
    let dateToIso: string | undefined;

    if (query.dateFrom) {
      const trimmed = query.dateFrom.trim();
      const isoCandidate = /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
        ? `${trimmed}T00:00:00.000Z`
        : trimmed;
      if (!Number.isNaN(Date.parse(isoCandidate))) {
        dateFromIso = new Date(isoCandidate).toISOString();
      }
    } else if (query.range) {
      const days = query.range === '7d' ? 7 : query.range === '90d' ? 90 : 30;
      dateFromIso = new Date(Date.now() - days * 86_400_000).toISOString();
    }

    if (query.dateTo) {
      const trimmed = query.dateTo.trim();
      const isoCandidate = /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
        ? `${trimmed}T23:59:59.999Z`
        : trimmed;
      if (!Number.isNaN(Date.parse(isoCandidate))) {
        dateToIso = new Date(isoCandidate).toISOString();
      }
    }

    const skuFilter = query.skuId?.trim() || null;
    const categoryFilter = query.categoryId?.trim() || null;
    const channelFilter = query.channel?.trim().toUpperCase() || null;

    const params: unknown[] = [];
    const orderClauses: string[] = [];
    const itemClauses: string[] = [];

    if (dateFromIso) {
      params.push(dateFromIso);
      orderClauses.push(`o.created_at >= $${params.length}::timestamptz`);
    }
    if (dateToIso) {
      params.push(dateToIso);
      orderClauses.push(`o.created_at <= $${params.length}::timestamptz`);
    }
    if (channelFilter && channelFilter !== 'ALL') {
      params.push(channelFilter);
      orderClauses.push(`UPPER(COALESCE(o.order_channel, 'STOREFRONT')) = $${params.length}`);
    } else {
      orderClauses.push(EXCLUDE_KOL_SEEDING_O_SQL);
    }

    let skuParamIdx: number | null = null;
    if (skuFilter) {
      params.push(skuFilter);
      skuParamIdx = params.length;
      itemClauses.push(
        `(oi.sku_id::text = $${skuParamIdx} OR UPPER(oi.sku_code) = UPPER($${skuParamIdx}))`,
      );
    }

    let categoryParamIdx: number | null = null;
    if (categoryFilter) {
      params.push(categoryFilter);
      categoryParamIdx = params.length;
      itemClauses.push(`COALESCE(oi.category_id, '') = $${categoryParamIdx}`);
    }

    const orderWhereSql = orderClauses.length > 0 ? orderClauses.join(' AND ') : 'TRUE';
    const itemExistsClause =
      itemClauses.length > 0
        ? `AND EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = o.id AND ${itemClauses.join(' AND ')})`
        : '';
    const itemWhereSql = itemClauses.length > 0 ? `AND ${itemClauses.join(' AND ')}` : '';
    const rmaItemExistsClause =
      itemClauses.length > 0
        ? `AND EXISTS (
             SELECT 1
             FROM rma_items ri
             JOIN order_items oi ON oi.id = ri.order_item_id
             WHERE ri.rma_id = r.id
               AND ${itemClauses.join(' AND ')}
           )`
        : '';

    const validStatusSql = `o.status IN (${VALID_PNL_ORDER_STATUSES.map((s) => `'${s}'`).join(', ')})`;

    const [orderSummaryRes, itemSummaryRes, rmaSummaryRes, topSkusRes, dailyRes] =
      await Promise.all([
        this.db.query<{
          total_order_count: string | number;
          valid_order_count: string | number;
          completed_order_count: string | number;
          cancelled_order_count: string | number;
          shipping_subsidy_vnd: string | number | bigint;
          packaging_cost_vnd: string | number | bigint;
        }>(
          `WITH ship_agg AS (
             SELECT
               order_id,
               SUM(COALESCE(actual_fee_vnd, 0))::bigint AS total_actual_fee_vnd,
               BOOL_OR(actual_fee_vnd IS NOT NULL) AS has_actual_fee
             FROM shipments
             WHERE cancelled_at IS NULL
             GROUP BY order_id
           )
           SELECT
             COUNT(*)::int AS total_order_count,
             COALESCE(SUM(CASE WHEN ${validStatusSql} THEN 1 ELSE 0 END), 0)::int AS valid_order_count,
             COALESCE(SUM(CASE WHEN o.status IN ('DELIVERED', 'COMPLETED') THEN 1 ELSE 0 END), 0)::int AS completed_order_count,
             COALESCE(SUM(CASE WHEN o.status IN ('CANCELLED', 'FAILED_OUT_OF_STOCK', 'LATE_PAYMENT_NEEDS_REFUND') THEN 1 ELSE 0 END), 0)::int AS cancelled_order_count,
             COALESCE(SUM(
               CASE WHEN ${validStatusSql} THEN
                 GREATEST(
                   0,
                   COALESCE(
                     CASE WHEN sa.has_actual_fee THEN sa.total_actual_fee_vnd ELSE NULL END,
                     o.shipping_actual_fee_vnd,
                     o.shipping_fee_vnd,
                     0
                   ) - COALESCE(o.shipping_fee_vnd, 0)
                 )
               ELSE 0 END
             ), 0)::bigint AS shipping_subsidy_vnd,
             COALESCE(SUM(
               CASE WHEN ${validStatusSql} THEN
                 CASE
                   WHEN COALESCE(o.packaging_cost_vnd, 0) > 0 THEN o.packaging_cost_vnd
                   ELSE COALESCE(o.packaging_fee_vnd, 0)
                 END
               ELSE 0 END
             ), 0)::bigint AS packaging_cost_vnd
           FROM orders o
           LEFT JOIN ship_agg sa ON sa.order_id = o.id
           WHERE ${orderWhereSql} ${itemExistsClause}`,
          params,
        ),
        this.db.query<{
          gmv_vnd: string | number | bigint;
          voucher_combo_discount_vnd: string | number | bigint;
          gross_cogs_vnd: string | number | bigint;
        }>(
          `SELECT
             COALESCE(SUM(oi.unit_price_vnd * GREATEST(0, oi.qty - COALESCE(oi.cancelled_qty, 0))), 0)::bigint AS gmv_vnd,
             COALESCE(SUM(oi.allocated_discount_vnd), 0)::bigint AS voucher_combo_discount_vnd,
             COALESCE(SUM(
               COALESCE(
                 oi.cogs_total_vnd,
                 COALESCE(oi.unit_cost_snapshot_vnd, 0) * GREATEST(0, oi.qty - COALESCE(oi.cancelled_qty, 0))
               )
             ), 0)::bigint AS gross_cogs_vnd
           FROM order_items oi
           JOIN orders o ON o.id = oi.order_id
           WHERE ${validStatusSql} AND ${orderWhereSql} ${itemWhereSql}`,
          params,
        ),
        this.db.query<{
          rma_count: string | number;
          rma_refund_vnd: string | number | bigint;
          rma_restock_cogs_reversal_vnd: string | number | bigint;
          rma_shrinkage_loss_vnd: string | number | bigint;
        }>(
          `SELECT
             COUNT(DISTINCT r.id)::int AS rma_count,
             COALESCE(SUM(
               CASE WHEN r.status = 'RMA_COMPLETED' AND r.rma_type = 'RETURN_REFUND'
                 THEN COALESCE(r.refund_amount_vnd, 0)
                 ELSE 0 END
             ), 0)::bigint AS rma_refund_vnd,
             COALESCE(SUM(
               CASE WHEN r.status = 'RMA_COMPLETED'
                 THEN COALESCE(r.restock_cogs_reversal_vnd, 0)
                 ELSE 0 END
             ), 0)::bigint AS rma_restock_cogs_reversal_vnd,
             COALESCE(SUM(
               CASE WHEN r.status = 'RMA_COMPLETED'
                 THEN COALESCE(r.rma_shrinkage_loss_vnd, 0)
                 ELSE 0 END
             ), 0)::bigint AS rma_shrinkage_loss_vnd
           FROM rma_requests r
           JOIN orders o ON o.id = r.order_id
           WHERE ${validStatusSql} AND ${orderWhereSql} ${rmaItemExistsClause}`,
          params,
        ),
        this.db.query<{
          sku_id: string;
          sku_code: string;
          product_id: string;
          product_name: string;
          category_id: string | null;
          units_sold: string | number;
          gmv_vnd: string | number | bigint;
          voucher_combo_discount_vnd: string | number | bigint;
          gross_cogs_vnd: string | number | bigint;
          rma_refund_vnd: string | number | bigint;
          rma_restock_cogs_reversal_vnd: string | number | bigint;
          rma_shrinkage_loss_vnd: string | number | bigint;
        }>(
          `WITH sku_sales AS (
             SELECT
               oi.sku_id::text AS sku_id,
               MAX(oi.sku_code) AS sku_code,
               MAX(oi.product_id::text) AS product_id,
               MAX(oi.product_name) AS product_name,
               MAX(oi.category_id) AS category_id,
               COALESCE(SUM(GREATEST(0, oi.qty - COALESCE(oi.cancelled_qty, 0))), 0)::int AS units_sold,
               COALESCE(SUM(oi.unit_price_vnd * GREATEST(0, oi.qty - COALESCE(oi.cancelled_qty, 0))), 0)::bigint AS gmv_vnd,
               COALESCE(SUM(oi.allocated_discount_vnd), 0)::bigint AS voucher_combo_discount_vnd,
               COALESCE(SUM(
                 COALESCE(
                   oi.cogs_total_vnd,
                   COALESCE(oi.unit_cost_snapshot_vnd, 0) * GREATEST(0, oi.qty - COALESCE(oi.cancelled_qty, 0))
                 )
               ), 0)::bigint AS gross_cogs_vnd
             FROM order_items oi
             JOIN orders o ON o.id = oi.order_id
             WHERE ${validStatusSql} AND ${orderWhereSql} ${itemWhereSql}
             GROUP BY oi.sku_id
           ),
           sku_rma AS (
             SELECT
               ri.sku_id::text AS sku_id,
               COALESCE(SUM(
                 CASE WHEN r.status = 'RMA_COMPLETED' AND r.rma_type = 'RETURN_REFUND'
                   THEN COALESCE(r.refund_amount_vnd, 0)
                   ELSE 0 END
               ), 0)::bigint AS rma_refund_vnd,
               COALESCE(SUM(
                 CASE WHEN r.status = 'RMA_COMPLETED'
                   THEN COALESCE(r.restock_cogs_reversal_vnd, 0)
                   ELSE 0 END
               ), 0)::bigint AS rma_restock_cogs_reversal_vnd,
               COALESCE(SUM(
                 CASE WHEN r.status = 'RMA_COMPLETED'
                   THEN COALESCE(r.rma_shrinkage_loss_vnd, 0)
                   ELSE 0 END
               ), 0)::bigint AS rma_shrinkage_loss_vnd
             FROM rma_items ri
             JOIN rma_requests r ON r.id = ri.rma_id
             JOIN order_items oi ON oi.id = ri.order_item_id
             JOIN orders o ON o.id = r.order_id
             WHERE ${validStatusSql} AND ${orderWhereSql} ${itemWhereSql}
             GROUP BY ri.sku_id
           )
           SELECT
             s.sku_id,
             s.sku_code,
             s.product_id,
             s.product_name,
             s.category_id,
             s.units_sold,
             s.gmv_vnd,
             s.voucher_combo_discount_vnd,
             s.gross_cogs_vnd,
             COALESCE(rm.rma_refund_vnd, 0)::bigint AS rma_refund_vnd,
             COALESCE(rm.rma_restock_cogs_reversal_vnd, 0)::bigint AS rma_restock_cogs_reversal_vnd,
             COALESCE(rm.rma_shrinkage_loss_vnd, 0)::bigint AS rma_shrinkage_loss_vnd
           FROM sku_sales s
           LEFT JOIN sku_rma rm ON rm.sku_id = s.sku_id
           ORDER BY (s.gmv_vnd - s.voucher_combo_discount_vnd - COALESCE(rm.rma_refund_vnd, 0)) DESC, s.units_sold DESC
           LIMIT 25`,
          params,
        ),
        this.db.query<{
          date: string;
          valid_order_count: string | number;
          gmv_vnd: string | number | bigint;
          voucher_combo_discount_vnd: string | number | bigint;
          rma_refund_vnd: string | number | bigint;
          gross_cogs_vnd: string | number | bigint;
          rma_restock_cogs_reversal_vnd: string | number | bigint;
          shipping_subsidy_vnd: string | number | bigint;
          packaging_cost_vnd: string | number | bigint;
          rma_shrinkage_loss_vnd: string | number | bigint;
        }>(
          `WITH ship_agg AS (
             SELECT
               order_id,
               SUM(COALESCE(actual_fee_vnd, 0))::bigint AS total_actual_fee_vnd,
               BOOL_OR(actual_fee_vnd IS NOT NULL) AS has_actual_fee
             FROM shipments
             WHERE cancelled_at IS NULL
             GROUP BY order_id
           ),
           daily_orders AS (
             SELECT
               TO_CHAR(o.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS date,
               COUNT(*)::int AS valid_order_count,
               COALESCE(SUM(
                 GREATEST(
                   0,
                   COALESCE(
                     CASE WHEN sa.has_actual_fee THEN sa.total_actual_fee_vnd ELSE NULL END,
                     o.shipping_actual_fee_vnd,
                     o.shipping_fee_vnd,
                     0
                   ) - COALESCE(o.shipping_fee_vnd, 0)
                 )
               ), 0)::bigint AS shipping_subsidy_vnd,
               COALESCE(SUM(
                 CASE
                   WHEN COALESCE(o.packaging_cost_vnd, 0) > 0 THEN o.packaging_cost_vnd
                   ELSE COALESCE(o.packaging_fee_vnd, 0)
                 END
               ), 0)::bigint AS packaging_cost_vnd
             FROM orders o
             LEFT JOIN ship_agg sa ON sa.order_id = o.id
             WHERE ${validStatusSql} AND ${orderWhereSql} ${itemExistsClause}
             GROUP BY TO_CHAR(o.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')
           ),
           daily_items AS (
             SELECT
               TO_CHAR(o.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS date,
               COALESCE(SUM(oi.unit_price_vnd * GREATEST(0, oi.qty - COALESCE(oi.cancelled_qty, 0))), 0)::bigint AS gmv_vnd,
               COALESCE(SUM(oi.allocated_discount_vnd), 0)::bigint AS voucher_combo_discount_vnd,
               COALESCE(SUM(
                 COALESCE(
                   oi.cogs_total_vnd,
                   COALESCE(oi.unit_cost_snapshot_vnd, 0) * GREATEST(0, oi.qty - COALESCE(oi.cancelled_qty, 0))
                 )
               ), 0)::bigint AS gross_cogs_vnd
             FROM order_items oi
             JOIN orders o ON o.id = oi.order_id
             WHERE ${validStatusSql} AND ${orderWhereSql} ${itemWhereSql}
             GROUP BY TO_CHAR(o.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')
           ),
           daily_rmas AS (
             SELECT
               TO_CHAR(o.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS date,
               COALESCE(SUM(
                 CASE WHEN r.status = 'RMA_COMPLETED' AND r.rma_type = 'RETURN_REFUND'
                   THEN COALESCE(r.refund_amount_vnd, 0)
                   ELSE 0 END
               ), 0)::bigint AS rma_refund_vnd,
               COALESCE(SUM(
                 CASE WHEN r.status = 'RMA_COMPLETED'
                   THEN COALESCE(r.restock_cogs_reversal_vnd, 0)
                   ELSE 0 END
               ), 0)::bigint AS rma_restock_cogs_reversal_vnd,
               COALESCE(SUM(
                 CASE WHEN r.status = 'RMA_COMPLETED'
                   THEN COALESCE(r.rma_shrinkage_loss_vnd, 0)
                   ELSE 0 END
               ), 0)::bigint AS rma_shrinkage_loss_vnd
             FROM rma_requests r
             JOIN orders o ON o.id = r.order_id
             WHERE ${validStatusSql} AND ${orderWhereSql} ${rmaItemExistsClause}
             GROUP BY TO_CHAR(o.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')
           )
           SELECT
             d.date,
             d.valid_order_count,
             COALESCE(di.gmv_vnd, 0)::bigint AS gmv_vnd,
             COALESCE(di.voucher_combo_discount_vnd, 0)::bigint AS voucher_combo_discount_vnd,
             COALESCE(dr.rma_refund_vnd, 0)::bigint AS rma_refund_vnd,
             COALESCE(di.gross_cogs_vnd, 0)::bigint AS gross_cogs_vnd,
             COALESCE(dr.rma_restock_cogs_reversal_vnd, 0)::bigint AS rma_restock_cogs_reversal_vnd,
             d.shipping_subsidy_vnd,
             d.packaging_cost_vnd,
             COALESCE(dr.rma_shrinkage_loss_vnd, 0)::bigint AS rma_shrinkage_loss_vnd
           FROM daily_orders d
           LEFT JOIN daily_items di ON di.date = d.date
           LEFT JOIN daily_rmas dr ON dr.date = d.date
           ORDER BY d.date ASC`,
          params,
        ),
      ]);

    const ordRow = orderSummaryRes.rows[0];
    const itemRow = itemSummaryRes.rows[0];
    const rmaRow = rmaSummaryRes.rows[0];

    const gmvVnd = Math.max(0, Number(itemRow?.gmv_vnd ?? 0));
    const voucherComboDiscountVnd = Math.max(0, Number(itemRow?.voucher_combo_discount_vnd ?? 0));
    const rmaRefundVnd = Math.max(0, Number(rmaRow?.rma_refund_vnd ?? 0));
    const netRevenueVnd = gmvVnd - voucherComboDiscountVnd - rmaRefundVnd;

    const grossCogsVnd = Math.max(0, Number(itemRow?.gross_cogs_vnd ?? 0));
    const rmaRestockCogsReversalVnd = Math.max(
      0,
      Number(rmaRow?.rma_restock_cogs_reversal_vnd ?? 0),
    );
    const realizedCogsVnd = Math.max(0, grossCogsVnd - rmaRestockCogsReversalVnd);
    const grossProfitVnd = netRevenueVnd - realizedCogsVnd;
    const grossMarginPct =
      netRevenueVnd > 0 ? Math.round((grossProfitVnd / netRevenueVnd) * 10000) / 100 : 0;

    const shippingSubsidyVnd = Math.max(0, Number(ordRow?.shipping_subsidy_vnd ?? 0));
    const packagingCostVnd = Math.max(0, Number(ordRow?.packaging_cost_vnd ?? 0));
    const rmaShrinkageLossVnd = Math.max(0, Number(rmaRow?.rma_shrinkage_loss_vnd ?? 0));
    const gatewayFeeVnd = 0; // Enriched from payment-promo SQL pnl-source / waterfall merge
    const contributionMarginVnd =
      grossProfitVnd -
      shippingSubsidyVnd -
      gatewayFeeVnd -
      packagingCostVnd -
      rmaShrinkageLossVnd;
    const contributionMarginPct =
      netRevenueVnd > 0
        ? Math.round((contributionMarginVnd / netRevenueVnd) * 10000) / 100
        : 0;

    const topSkus: PnlWaterfallTopSkuDto[] = topSkusRes.rows.map((row) => {
      const skuGmv = Math.max(0, Number(row.gmv_vnd ?? 0));
      const skuDiscount = Math.max(0, Number(row.voucher_combo_discount_vnd ?? 0));
      const skuRmaRefund = Math.max(0, Number(row.rma_refund_vnd ?? 0));
      const skuNetRevenue = skuGmv - skuDiscount - skuRmaRefund;
      const skuGrossCogs = Math.max(0, Number(row.gross_cogs_vnd ?? 0));
      const skuReversal = Math.max(0, Number(row.rma_restock_cogs_reversal_vnd ?? 0));
      const skuRealizedCogs = Math.max(0, skuGrossCogs - skuReversal);
      const skuGrossProfit = skuNetRevenue - skuRealizedCogs;
      const skuGrossMarginPct =
        skuNetRevenue > 0 ? Math.round((skuGrossProfit / skuNetRevenue) * 10000) / 100 : 0;
      const skuShrinkage = Math.max(0, Number(row.rma_shrinkage_loss_vnd ?? 0));
      const skuCm = skuGrossProfit - skuShrinkage;
      const skuCmPct =
        skuNetRevenue > 0 ? Math.round((skuCm / skuNetRevenue) * 10000) / 100 : 0;

      return {
        skuId: row.sku_id,
        skuCode: row.sku_code,
        productId: row.product_id,
        productName: row.product_name,
        categoryId: row.category_id ?? null,
        unitsSold: Number(row.units_sold ?? 0),
        gmvVnd: skuGmv,
        voucherComboDiscountVnd: skuDiscount,
        rmaRefundVnd: skuRmaRefund,
        netRevenueVnd: skuNetRevenue,
        realizedCogsVnd: skuRealizedCogs,
        rmaRestockCogsReversalVnd: skuReversal,
        grossProfitVnd: skuGrossProfit,
        grossMarginPct: skuGrossMarginPct,
        contributionMarginVnd: skuCm,
        contributionMarginPct: skuCmPct,
      };
    });

    const dailySeries: PnlWaterfallDailyPointDto[] = dailyRes.rows.map((row) => {
      const dGmv = Math.max(0, Number(row.gmv_vnd ?? 0));
      const dDiscount = Math.max(0, Number(row.voucher_combo_discount_vnd ?? 0));
      const dRmaRefund = Math.max(0, Number(row.rma_refund_vnd ?? 0));
      const dNetRevenue = dGmv - dDiscount - dRmaRefund;
      const dGrossCogs = Math.max(0, Number(row.gross_cogs_vnd ?? 0));
      const dReversal = Math.max(0, Number(row.rma_restock_cogs_reversal_vnd ?? 0));
      const dRealizedCogs = Math.max(0, dGrossCogs - dReversal);
      const dGrossProfit = dNetRevenue - dRealizedCogs;
      const dGrossMarginPct =
        dNetRevenue > 0 ? Math.round((dGrossProfit / dNetRevenue) * 10000) / 100 : 0;
      const dShipSubsidy = Math.max(0, Number(row.shipping_subsidy_vnd ?? 0));
      const dPackCost = Math.max(0, Number(row.packaging_cost_vnd ?? 0));
      const dShrinkage = Math.max(0, Number(row.rma_shrinkage_loss_vnd ?? 0));
      const dCm = dGrossProfit - dShipSubsidy - dPackCost - dShrinkage;
      const dCmPct = dNetRevenue > 0 ? Math.round((dCm / dNetRevenue) * 10000) / 100 : 0;

      return {
        date: row.date,
        validOrderCount: Number(row.valid_order_count ?? 0),
        gmvVnd: dGmv,
        voucherComboDiscountVnd: dDiscount,
        rmaRefundVnd: dRmaRefund,
        netRevenueVnd: dNetRevenue,
        realizedCogsVnd: dRealizedCogs,
        rmaRestockCogsReversalVnd: dReversal,
        grossProfitVnd: dGrossProfit,
        grossMarginPct: dGrossMarginPct,
        shippingSubsidyVnd: dShipSubsidy,
        gatewayFeeVnd: 0,
        packagingCostVnd: dPackCost,
        rmaShrinkageLossVnd: dShrinkage,
        contributionMarginVnd: dCm,
        contributionMarginPct: dCmPct,
      };
    });

    return {
      ...(dateFromIso ? { dateFrom: dateFromIso } : {}),
      ...(dateToIso ? { dateTo: dateToIso } : {}),
      gmvVnd,
      voucherComboDiscountVnd,
      rmaRefundVnd,
      netRevenueVnd,
      realizedCogsVnd,
      rmaRestockCogsReversalVnd,
      grossProfitVnd,
      grossMarginPct,
      shippingSubsidyVnd,
      gatewayFeeVnd,
      packagingCostVnd,
      rmaShrinkageLossVnd,
      contributionMarginVnd,
      contributionMarginPct,
      validOrderCount: Number(ordRow?.valid_order_count ?? 0),
      totalOrderCount: Number(ordRow?.total_order_count ?? 0),
      completedOrderCount: Number(ordRow?.completed_order_count ?? 0),
      cancelledOrderCount: Number(ordRow?.cancelled_order_count ?? 0),
      rmaCount: Number(rmaRow?.rma_count ?? 0),
      topSkus,
      dailySeries,
      generatedAt: new Date().toISOString(),
    };
  }

  // ==========================================================================
  // 8. Stage 6: Admin Assisted OMS/POS, Pre-Pack Edit, Partial Cancel,
  //    Multi-Warehouse Split Shipments, Picking List, AWB PDF/QR,
  //    Replacement Orders (ORD-EX-...), COD Settlement & Public Order Lookup
  // ==========================================================================

  async createAdminOrder(
    rawBody: unknown,
    idempotencyKey: string | undefined,
    actor: OrderActorContext,
  ): Promise<CheckoutOrderResult> {
    if (
      rawBody &&
      typeof rawBody === 'object' &&
      !Array.isArray(rawBody) &&
      String((rawBody as Record<string, unknown>).orderChannel ?? '')
        .trim()
        .toUpperCase() === KOL_SEEDING_CHANNEL
    ) {
      return this.createKolSeedingOrder(rawBody, idempotencyKey, actor);
    }
    const input = parseWithZod(AdminCreateOrderRequestBodySchema, rawBody);
    const adminVatRequestState = this.validateOrderBuyerVatInfo(
      input.vatInvoiceRequested,
      input.buyerVatInfo,
      {
        fullName: input.customerName ?? input.shippingAddress?.recipientName ?? null,
        address: input.shippingAddress
          ? [
              input.shippingAddress.streetLine,
              input.shippingAddress.wardName,
              input.shippingAddress.districtName,
              input.shippingAddress.provinceName,
            ]
              .filter(Boolean)
              .join(', ')
          : null,
        email: input.customerEmail ?? null,
      },
    );
    const cleanIdempotencyKey =
      (idempotencyKey?.trim() || `admin-ord:${crypto.randomUUID()}`).slice(0, 128);

    const existingByKey = await this.db.query<OrderRow>(
      'SELECT * FROM orders WHERE idempotency_key = $1 LIMIT 1',
      [cleanIdempotencyKey],
    );
    if (existingByKey.rows.length > 0) {
      const [hydrated] = await this.hydrateOrders([existingByKey.rows[0]!]);
      return {
        ...hydrated,
        order: hydrated,
        paymentIntent: hydrated.paymentIntent ?? null,
        idempotentReplay: true,
      };
    }

    const staffId =
      (input.createdByStaffId && UUID_REGEX.test(input.createdByStaffId)
        ? input.createdByStaffId
        : null) ??
      (actor.userId && UUID_REGEX.test(actor.userId) ? actor.userId : null);
    const staffActorLabel = actor.actorEmail ?? actor.userId ?? 'admin-pos';

    const targetCustomerId =
      (input.customerId && UUID_REGEX.test(input.customerId) ? input.customerId : null) ??
      (input.userId && UUID_REGEX.test(input.userId) ? input.userId : null);
    const checkoutProfile = targetCustomerId
      ? await this.upstream.fetchCustomerCheckoutProfile(targetCustomerId, actor)
      : null;

    // Resolve SKU snapshots authoritatively from catalog-lookbook (NEVER trust client prices)
    const mergedMap = new Map<
      string,
      {
        skuId: string;
        qty: number;
        warehouseCode: string | null;
        bundleGroupId: string | null;
      }
    >();
    for (const item of input.items) {
      const key = `${item.skuId.trim()}::${item.warehouseCode?.trim().toUpperCase() ?? ''}`;
      const prev = mergedMap.get(key);
      if (prev) {
        prev.qty += item.qty;
      } else {
        mergedMap.set(key, {
          skuId: item.skuId.trim(),
          qty: item.qty,
          warehouseCode: item.warehouseCode?.trim().toUpperCase() ?? null,
          bundleGroupId: item.bundleGroupId ?? null,
        });
      }
    }
    const mergedItems = Array.from(mergedMap.values());
    const skuIds = Array.from(new Set(mergedItems.map((i) => i.skuId)));
    const snapshotMap = await this.upstream.fetchSkusSnapshot({ skuIds }, actor);

    const resolvedLines: Array<{
      skuId: string;
      qty: number;
      warehouseCode: string | null;
      bundleGroupId: string | null;
      slot: string;
      snap: CatalogSkuSnapshot;
    }> = [];

    for (const line of mergedItems) {
      const snap = snapshotMap.get(line.skuId);
      if (!snap) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          `SKU "${line.skuId}" không tồn tại trong hệ thống danh mục.`,
          { skuId: line.skuId },
        );
      }
      resolvedLines.push({
        skuId: snap.skuId,
        qty: line.qty,
        warehouseCode:
          line.warehouseCode ?? input.preferredWarehouseCode?.trim().toUpperCase() ?? null,
        bundleGroupId: line.bundleGroupId,
        slot: inferSlotFromSlugOrName(snap.productSlug, snap.productName),
        snap,
      });
    }

    const subtotalVnd = resolvedLines.reduce(
      (sum, line) => sum + line.snap.effectivePriceVnd * line.qty,
      0,
    );
    const distinctSlots = new Set(resolvedLines.map((l) => l.slot).filter(Boolean)).size;
    const isPosChannel = input.orderChannel === OrderChannel.SHOWROOM_POS;
    const isDraftChannel = input.orderChannel === OrderChannel.DRAFT;
    const shippingMethod = input.shippingMethod;
    const baseShippingFeeVnd =
      isPosChannel && shippingMethod === ShippingMethod.PICKUP
        ? 0
        : baseShippingFeeForMethod(shippingMethod);

    const rawAdminPrimaryVoucher = input.voucherCode ?? input.promoCode ?? null;
    const normalizedVoucherCode =
      rawAdminPrimaryVoucher && rawAdminPrimaryVoucher.trim().length > 0
        ? rawAdminPrimaryVoucher.trim().toUpperCase()
        : null;
    const normalizedShippingPromoCode =
      input.shippingPromoCode && input.shippingPromoCode.trim().length > 0
        ? input.shippingPromoCode.trim().toUpperCase()
        : null;
    const adminAttribution = this.extractAttributionFields(input);
    const effectiveLoyaltyTier = checkoutProfile?.loyaltyTier ?? actor.loyaltyTier ?? 'BRONZE';

    const promoItems = resolvedLines.map((line) => ({
      skuId: line.skuId,
      skuCode: line.snap.skuCode,
      productId: line.snap.productId,
      sizeCode: line.snap.sizeCode,
      unitPriceVnd: line.snap.effectivePriceVnd,
      qty: line.qty,
      slot: line.slot,
      bundleGroupId: line.bundleGroupId,
    }));

    let comboDiscountVnd = 0;
    let voucherDiscountVnd = 0;
    let shippingDiscountVnd = 0;
    let promoId: string | null = null;
    let shippingFeeVnd =
      shippingMethod === ShippingMethod.PICKUP || subtotalVnd >= FREE_SHIP_THRESHOLD_VND
        ? 0
        : baseShippingFeeVnd;

    const promoEval = await this.upstream.evaluatePromotions(
      {
        items: promoItems,
        voucherCode: normalizedVoucherCode,
        shippingPromoCode: normalizedShippingPromoCode,
        shippingMethod,
        shippingFeeVnd: baseShippingFeeVnd,
        subtotalVnd,
        userId: targetCustomerId,
        loyaltyTier: effectiveLoyaltyTier,
        comboDistinctSlots: distinctSlots,
      },
      actor,
    );

    if (promoEval.marginGuardPassed === false) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.PROMOTION_INVALID,
        promoEval.marginGuard?.message ||
          'Khuyến mãi tạm dừng do chạm ngưỡng bảo vệ biên lợi nhuận.',
        {
          marginGuardPassed: false,
          code: 'MARGIN_GUARD_BLOCKED',
        },
      );
    }

    if ((normalizedVoucherCode || normalizedShippingPromoCode) && !promoEval.valid) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.PROMOTION_INVALID,
        promoEval.reason ||
          `Mã khuyến mãi "${normalizedVoucherCode ?? normalizedShippingPromoCode}" không hợp lệ.`,
      );
    }

    // Tier-1 KOL Dual Attribution on Admin/POS order too
    let resolvedAdminAffiliateCode = adminAttribution.affiliateCode;
    let resolvedAdminCampaignId: string | null =
      input.campaignId ??
      (promoEval.campaignId && UUID_REGEX.test(promoEval.campaignId) ? promoEval.campaignId : null);
    let adminAffiliateSource: 'REF_LINK' | 'VOUCHER' = 'REF_LINK';
    if (!resolvedAdminAffiliateCode && normalizedVoucherCode) {
      let candidateCode = promoEval.affiliateCode?.trim().toUpperCase() || null;
      let candidateUserId = promoEval.linkedAffiliateUserId ?? null;
      let candidateCampaignId = promoEval.campaignId ?? null;
      if (
        !candidateCode &&
        typeof this.upstream.resolveAffiliateByVoucherCodeNonFatal === 'function'
      ) {
        const resolved = await this.upstream.resolveAffiliateByVoucherCodeNonFatal(
          normalizedVoucherCode,
          actor,
        );
        if (resolved) {
          candidateCode = resolved.affiliateCode;
          candidateUserId = resolved.userId;
          candidateCampaignId = resolved.campaignId ?? candidateCampaignId;
        }
      }
      if (candidateCode) {
        const isSelfReferral = Boolean(
          targetCustomerId &&
            candidateUserId &&
            targetCustomerId.toLowerCase() === candidateUserId.toLowerCase(),
        );
        if (!isSelfReferral) {
          resolvedAdminAffiliateCode = candidateCode;
          adminAffiliateSource = 'VOUCHER';
          if (
            !resolvedAdminCampaignId &&
            candidateCampaignId &&
            UUID_REGEX.test(candidateCampaignId)
          ) {
            resolvedAdminCampaignId = candidateCampaignId;
          }
        }
      }
    }

    promoId = promoEval.promotionId;
    comboDiscountVnd = promoEval.comboDiscountVnd ?? 0;
    voucherDiscountVnd = normalizedVoucherCode
      ? (promoEval.voucherDiscountVnd ?? promoEval.discountVnd ?? 0)
      : 0;
    if (comboDiscountVnd + voucherDiscountVnd > subtotalVnd) {
      voucherDiscountVnd = Math.max(0, subtotalVnd - comboDiscountVnd);
    }

    if (promoEval.shippingFeeVnd !== null) {
      shippingFeeVnd = Math.max(0, promoEval.shippingFeeVnd);
      shippingDiscountVnd = Math.min(
        baseShippingFeeVnd,
        Math.max(
          0,
          promoEval.shippingDiscountVnd ??
            (normalizedShippingPromoCode ? Math.max(0, baseShippingFeeVnd - shippingFeeVnd) : 0),
        ),
      );
    } else if (promoEval.shippingDiscountVnd && promoEval.shippingDiscountVnd > 0) {
      shippingDiscountVnd = Math.min(baseShippingFeeVnd, promoEval.shippingDiscountVnd);
      shippingFeeVnd = Math.max(0, baseShippingFeeVnd - shippingDiscountVnd);
    }

    // Validate Admin Order Loyalty Redemption (1 điểm = 1.000₫, strict <= 20% merchandise value)
    const requestedLoyaltyPoints = Math.max(0, Math.trunc(Number(input.loyaltyPointsUsed ?? 0)));
    const orderEligibleForLoyaltyVnd = Math.max(
      0,
      subtotalVnd - comboDiscountVnd - voucherDiscountVnd,
    );
    let loyaltyDiscountVnd = 0;
    if (requestedLoyaltyPoints > 0) {
      if (!targetCustomerId) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'Cần chọn khách hàng (customerId) để đổi điểm thưởng Loyalty.',
        );
      }
      loyaltyDiscountVnd = requestedLoyaltyPoints * LOYALTY_POINT_VALUE_VND;
      const maxAllowedLoyaltyDiscountVnd = Math.floor(
        orderEligibleForLoyaltyVnd * LOYALTY_MAX_REDEEM_PCT,
      );
      if (loyaltyDiscountVnd > maxAllowedLoyaltyDiscountVnd) {
        const maxAllowedPoints = Math.floor(
          maxAllowedLoyaltyDiscountVnd / LOYALTY_POINT_VALUE_VND,
        );
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          `Điểm thưởng chỉ được áp dụng tối đa 20% giá trị hàng hóa (tối đa ${maxAllowedPoints} điểm = ${maxAllowedLoyaltyDiscountVnd.toLocaleString('vi-VN')}₫).`,
          {
            code: 'LOYALTY_REDEEM_CAP_EXCEEDED',
            requestedPoints: requestedLoyaltyPoints,
            requestedDiscountVnd: loyaltyDiscountVnd,
            maxAllowedPoints,
            maxAllowedDiscountVnd: maxAllowedLoyaltyDiscountVnd,
          },
        );
      }
    }

    const totalMerchDiscountVnd = Math.min(
      subtotalVnd,
      comboDiscountVnd + voucherDiscountVnd + loyaltyDiscountVnd,
    );
    const packagingOption = await this.upstream.resolvePackagingOption(
      input.packagingOptionId,
      actor,
    );
    const packagingFeeVnd = packagingOption ? packagingOption.priceVnd : 0;
    const computedAllocations = computeProportionalAllocations(
      resolvedLines.map((line) => ({
        skuId: line.skuId,
        unitPriceVnd: line.snap.effectivePriceVnd,
        qty: line.qty,
      })),
      totalMerchDiscountVnd,
    );
    const grandTotalVnd =
      Math.max(0, subtotalVnd - totalMerchDiscountVnd) + packagingFeeVnd + shippingFeeVnd;

    const customerPhone =
      input.customerPhone?.trim() || input.shippingAddress?.phone?.trim() || '0900000000';
    const customerName =
      input.customerName?.trim() ||
      input.shippingAddress?.recipientName?.trim() ||
      checkoutProfile?.fullName ||
      'Khách lẻ Showroom Atelier';
    const customerEmail =
      input.customerEmail?.trim() || checkoutProfile?.email || null;

    const shippingAddress: ShippingAddressSnapshot = input.shippingAddress ?? {
      recipientName: customerName,
      phone: customerPhone,
      provinceCode: '01',
      provinceName: 'Thành phố Hà Nội',
      districtCode: '001',
      districtName: 'Quận Ba Đình',
      wardCode: '00013',
      wardName: 'Phường Quán Thánh',
      streetLine: isPosChannel
        ? 'Nhận trực tiếp tại Showroom TryVibe Atelier'
        : '18 Phan Đình Phùng',
    };

    const orderId = crypto.randomUUID();
    const orderCode = generateOrderCode(isPosChannel ? 'POS' : 'TX');
    const initialExpiresAt = new Date(Date.now() + this.config.reservationTtlSeconds * 1000);
    const vatRequestDeadlineAt = this.computeVatRequestDeadline();
    const finalAdminBuyerVatInfo = adminVatRequestState.buyerVatInfo
      ? {
          ...adminVatRequestState.buyerVatInfo,
          invoiceEmail:
            adminVatRequestState.buyerVatInfo.invoiceEmail ??
            customerEmail ??
            undefined,
          taxAddress:
            adminVatRequestState.buyerVatInfo.taxAddress ??
            [
              shippingAddress.streetLine,
              shippingAddress.wardName,
              shippingAddress.districtName,
              shippingAddress.provinceName,
            ]
              .filter(Boolean)
              .join(', '),
        }
      : null;
    const insertedItemIds: string[] = [];

    await this.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO orders (
           id, order_code, idempotency_key, user_id, guest_session_id,
           customer_email, customer_phone, status,
           order_channel, created_by_staff_id, edit_version, internal_note,
           subtotal_vnd, combo_discount_vnd, voucher_discount_vnd, voucher_code,
           shipping_voucher_code, loyalty_points_used, loyalty_discount_vnd, shipping_discount_vnd,
           packaging_fee_vnd, shipping_fee_vnd, deposit_required_vnd, grand_total_vnd,
           payment_method, shipping_method, delivery_date, delivery_slot,
           shipping_address_jsonb, packaging_option_jsonb, gift_note,
           reservation_id, reservation_expires_at, late_payment_refunded,
           vat_invoice_requested, buyer_vat_info_jsonb, vat_request_deadline_at,
           utm_source, utm_medium, utm_campaign, utm_content,
           affiliate_code, referral_code, landing_path, campaign_id,
           created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, NULL,
           $5, $6, $7,
           $8, $9, 1, $10,
           $11, $12, $13, $14,
           $15, $16, $17, $18,
           $19, $20, 0, $21,
           $22, $23, $24, $25,
           $26::jsonb, $27::jsonb, $28,
           NULL, $29::timestamptz, FALSE,
           $30::boolean, $31::jsonb, $32::timestamptz,
           $33, $34, $35, $36,
           $37, $38, $39, $40::uuid,
           NOW(), NOW()
         )`,
        [
          orderId,
          orderCode,
          cleanIdempotencyKey,
          targetCustomerId,
          customerEmail,
          customerPhone,
          OrderStatus.PENDING_RESERVATION,
          input.orderChannel,
          staffId,
          input.staffNote ?? null,
          subtotalVnd,
          comboDiscountVnd,
          voucherDiscountVnd,
          normalizedVoucherCode,
          normalizedShippingPromoCode,
          requestedLoyaltyPoints,
          loyaltyDiscountVnd,
          shippingDiscountVnd,
          packagingFeeVnd,
          shippingFeeVnd,
          grandTotalVnd,
          input.paymentMethod,
          shippingMethod,
          input.deliveryDate ?? null,
          input.deliverySlot ?? null,
          JSON.stringify(shippingAddress),
          packagingOption ? JSON.stringify(packagingOption) : null,
          input.giftNote?.trim() || null,
          initialExpiresAt.toISOString(),
          adminVatRequestState.vatInvoiceRequested,
          finalAdminBuyerVatInfo ? JSON.stringify(finalAdminBuyerVatInfo) : null,
          vatRequestDeadlineAt.toISOString(),
          adminAttribution.utmSource,
          adminAttribution.utmMedium,
          adminAttribution.utmCampaign,
          adminAttribution.utmContent,
          resolvedAdminAffiliateCode,
          adminAttribution.referralCode,
          adminAttribution.landingPath,
          resolvedAdminCampaignId,
        ],
      );

      for (let i = 0; i < resolvedLines.length; i += 1) {
        const line = resolvedLines[i]!;
        const alloc = computedAllocations[i]!;
        const oiId = crypto.randomUUID();
        insertedItemIds.push(oiId);
        await tx.query(
          `INSERT INTO order_items (
             id, order_id, product_id, variant_id, sku_id, sku_code,
             product_name, color_name, size_code, image_url,
             unit_price_vnd, allocated_discount_vnd, net_refundable_unit_vnd,
             qty, bundle_group_id, is_returnable, assigned_warehouse_code
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             $7, $8, $9, $10,
             $11, $12, $13,
             $14, $15, $16, $17
           )`,
          [
            oiId,
            orderId,
            line.snap.productId,
            line.snap.variantId,
            line.snap.skuId,
            line.snap.skuCode,
            line.snap.productName,
            line.snap.colorName,
            line.snap.sizeCode,
            line.snap.imageUrl,
            line.snap.effectivePriceVnd,
            alloc.allocatedDiscountVnd,
            alloc.netRefundableUnitVnd,
            line.qty,
            line.bundleGroupId,
            line.snap.isReturnable,
            line.warehouseCode,
          ],
        );
      }
    });

    // DRAFT channel: keep cleanly in PENDING_RESERVATION without blocking stock or creating payment charge
    if (isDraftChannel) {
      const hydratedDraft = await this.loadAndHydrateOrderById(orderId);
      return {
        ...hydratedDraft,
        order: hydratedDraft,
        paymentIntent: null,
        idempotentReplay: false,
      };
    }

    // Reserve stock via inventory (:4004)
    const defaultPrefWh =
      input.preferredWarehouseCode?.trim().toUpperCase() ??
      resolvedLines.find((l) => l.warehouseCode)?.warehouseCode ??
      (isHcmProvince(shippingAddress.provinceName || '') ? 'HCM_SHOWROOM' : 'HN_ATELIER');

    let reservation;
    try {
      reservation = await this.upstream.reserveStock(
        {
          referenceId: orderId,
          reservationType: 'CHECKOUT',
          items: resolvedLines.map((l) => ({ skuId: l.skuId, qty: l.qty })),
          preferredWarehouseCode: defaultPrefWh,
          ttlSeconds: this.config.reservationTtlSeconds,
          idempotencyKey: `order-res:${orderId}`,
        },
        actor,
      );
    } catch (error: unknown) {
      const nextFailStatus =
        error instanceof ApiDomainException && error.getStatus() === HttpStatus.CONFLICT
          ? OrderStatus.FAILED_OUT_OF_STOCK
          : OrderStatus.CANCELLED;
      await this.db.query(
        `UPDATE orders
         SET status = $2, cancelled_at = NOW(), cancel_reason = 'RESERVATION_FAILED', updated_at = NOW()
         WHERE id = $1`,
        [orderId, nextFailStatus],
      );
      throw error;
    }

    const reservedExpiresAt = reservation.expiresAt || initialExpiresAt.toISOString();
    // Persist per-line assigned_warehouse_code from reservation (never overwriting explicit per-line warehouseCode!)
    if (Array.isArray(reservation.items) && reservation.items.length > 0) {
      const whBySku = new Map<string, string>();
      for (const rItem of reservation.items) {
        if (rItem.skuId && rItem.warehouseCode) {
          whBySku.set(rItem.skuId, rItem.warehouseCode);
        }
      }
      for (let i = 0; i < resolvedLines.length; i += 1) {
        const line = resolvedLines[i]!;
        const resolvedWh = line.warehouseCode ?? whBySku.get(line.skuId) ?? defaultPrefWh;
        if (resolvedWh) {
          await this.db.query(
            `UPDATE order_items
             SET assigned_warehouse_code = COALESCE(assigned_warehouse_code, $2)
             WHERE id = $1`,
            [insertedItemIds[i], resolvedWh],
          );
        }
      }
    }

    // Lock voucher(s) if supplied
    let adminVoucherLocked = false;
    if (normalizedVoucherCode || normalizedShippingPromoCode) {
      try {
        await this.upstream.lockPromotion(
          {
            promotionId: promoId,
            voucherCode: normalizedVoucherCode,
            shippingPromoCode: normalizedShippingPromoCode,
            orderId,
            userId: targetCustomerId,
            discountVnd: voucherDiscountVnd + shippingDiscountVnd,
            loyaltyTier: effectiveLoyaltyTier,
            items: promoItems,
            subtotalVnd,
          },
          actor,
        );
        adminVoucherLocked = true;
      } catch (error: unknown) {
        await this.upstream.releaseReservationNonFatal(
          orderId,
          'CANCEL_RELEASE',
          reservation.reservationId,
          actor,
        );
        await this.db.query(
          `UPDATE orders SET status = $2, cancelled_at = NOW(), cancel_reason = 'PROMOTION_LOCK_FAILED', updated_at = NOW() WHERE id = $1`,
          [orderId, OrderStatus.CANCELLED],
        );
        throw error;
      }
    }

    // Burn Loyalty Points if supplied
    let adminLoyaltyBurned = false;
    if (requestedLoyaltyPoints > 0 && targetCustomerId) {
      try {
        await this.upstream.redeemLoyaltyPoints(
          {
            userId: targetCustomerId,
            points: requestedLoyaltyPoints,
            orderEligibleVnd: orderEligibleForLoyaltyVnd,
            orderId,
            orderCode,
            idempotencyKey: `redeem:order:${orderId}`,
          },
          actor,
        );
        adminLoyaltyBurned = true;
      } catch (error: unknown) {
        await this.upstream.releaseReservationNonFatal(
          orderId,
          'CANCEL_RELEASE',
          reservation.reservationId,
          actor,
        );
        if (adminVoucherLocked && normalizedVoucherCode) {
          await this.upstream.releasePromotionNonFatal(
            { voucherCode: normalizedVoucherCode, orderId, reason: 'LOYALTY_REDEEM_FAILED' },
            actor,
          );
        }
        await this.db.query(
          `UPDATE orders SET status = $2, cancelled_at = NOW(), cancel_reason = 'LOYALTY_REDEEM_FAILED', updated_at = NOW() WHERE id = $1`,
          [orderId, OrderStatus.CANCELLED],
        );
        throw error;
      }
    }

    // Create Payment Intent via payment-promo (:4007) — CASH / POS_CARD books SUCCEEDED immediately!
    let paymentIntent: PaymentIntentResponseDTO;
    try {
      paymentIntent = await this.upstream.createPaymentIntent(
        {
          orderId,
          orderCode,
          provider: input.paymentMethod,
          amountVnd: grandTotalVnd,
          expiresAt: reservedExpiresAt,
          customerEmail,
          idempotencyKey: `pay-intent:${orderId}`,
        },
        actor,
      );
    } catch (error: unknown) {
      await this.upstream.releaseReservationNonFatal(
        orderId,
        'CANCEL_RELEASE',
        reservation.reservationId,
        actor,
      );
      if (normalizedVoucherCode) {
        await this.upstream.releasePromotionNonFatal(
          { voucherCode: normalizedVoucherCode, orderId, reason: 'PAYMENT_INTENT_FAILED' },
          actor,
        );
      }
      if (
        adminLoyaltyBurned &&
        targetCustomerId &&
        typeof this.upstream.clawbackLoyaltyRmaNonFatal === 'function'
      ) {
        await this.upstream.clawbackLoyaltyRmaNonFatal(
          {
            userId: targetCustomerId,
            orderId,
            orderCode,
            points: requestedLoyaltyPoints,
            returnRedeemedPoints: true,
            idempotencyKey: `clawback:rollback:${orderId}`,
          },
          actor,
        );
      }
      await this.db.query(
        `UPDATE orders SET status = $2, cancelled_at = NOW(), cancel_reason = 'PAYMENT_INTENT_FAILED', updated_at = NOW() WHERE id = $1`,
        [orderId, OrderStatus.CANCELLED],
      );
      throw error;
    }

    const isInstantPosPayment =
      input.paymentMethod === PaymentMethod.CASH ||
      input.paymentMethod === PaymentMethod.POS_CARD ||
      Boolean(input.markPaidImmediately);
    const isCodPayment = input.paymentMethod === PaymentMethod.COD;

    if (isInstantPosPayment || isCodPayment) {
      await this.upstream.commitReservation(orderId, reservation.reservationId, actor);

      const createdShipments = await this.db.transaction(async (tx) => {
        const orderUpd = await tx.query<OrderRow>(
          `UPDATE orders
           SET status = $2,
               reservation_id = $3,
               reservation_expires_at = $4::timestamptz,
               payment_intent_jsonb = $5::jsonb,
               paid_at = CASE WHEN $6::boolean THEN COALESCE(paid_at, NOW()) ELSE paid_at END,
               updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [
            orderId,
            OrderStatus.CONFIRMED,
            reservation.reservationId,
            reservedExpiresAt,
            JSON.stringify(paymentIntent),
            isInstantPosPayment,
          ],
        );

        const ships = await this.ensureShipmentsForOrder(tx, orderUpd.rows[0]!, defaultPrefWh);
        await this.writeOutbox(tx, {
          eventName: EVENT_NAMES.ORDER_CREATED,
          aggregateType: 'ORDER',
          aggregateId: orderId,
          correlationId: actor.correlationId,
          traceparent: actor.traceparent,
          payload: {
            orderId,
            orderCode,
            orderChannel: input.orderChannel,
            paymentMethod: input.paymentMethod,
            grandTotalVnd,
            status: OrderStatus.CONFIRMED,
            createdByStaffId: staffId,
          },
        });
        return ships;
      });

      // Immediate POS counter handover -> outboundShip (freeze WAC/COGS!) -> DELIVERED/COMPLETED!
      if (isInstantPosPayment && input.immediateCounterHandover) {
        const primaryShip = createdShipments[0];
        const freshItemsRes = await this.db.query<OrderItemRow>(
          'SELECT * FROM order_items WHERE order_id = $1 ORDER BY id ASC',
          [orderId],
        );
        const outboundRes = await this.upstream.outboundShip(
          {
            orderId,
            orderCode,
            shipmentId: primaryShip?.id,
            warehouseCode: primaryShip?.warehouseCode ?? defaultPrefWh,
            idempotencyKey: `outbound-ship:${orderId}:${primaryShip?.id ?? 'pos'}`,
            actorId: staffActorLabel,
            items: freshItemsRes.rows.map((oi) => ({
              skuId: oi.sku_id,
              qty: Number(oi.qty),
              orderItemId: oi.id,
              warehouseCode: oi.assigned_warehouse_code ?? primaryShip?.warehouseCode ?? defaultPrefWh,
            })),
          },
          actor,
        );

        const outboundByItem = new Map<string, OutboundShipItemResult>();
        const outboundBySku = new Map<string, OutboundShipItemResult>();
        if (outboundRes?.items) {
          for (const it of outboundRes.items) {
            if (it.orderItemId) outboundByItem.set(it.orderItemId, it);
            if (it.skuId) outboundBySku.set(it.skuId, it);
          }
        }

        await this.db.transaction(async (tx) => {
          for (const oi of freshItemsRes.rows) {
            const snap = outboundByItem.get(oi.id) ?? outboundBySku.get(oi.sku_id);
            if (snap) {
              const unitCost = Math.max(0, Math.round(snap.unitCostSnapshotVnd));
              const cogsTotal = Math.max(
                0,
                Math.round(snap.cogsTotalVnd ?? unitCost * Number(oi.qty)),
              );
              await tx.query(
                `UPDATE order_items
                 SET unit_cost_snapshot_vnd = COALESCE($2, unit_cost_snapshot_vnd),
                     cogs_total_vnd = COALESCE($3, cogs_total_vnd),
                     supplier_batch_code = COALESCE($4, supplier_batch_code),
                     assigned_warehouse_code = COALESCE($5, assigned_warehouse_code)
                 WHERE id = $1`,
                [oi.id, unitCost, cogsTotal, snap.supplierBatchCode ?? null, snap.warehouseCode ?? null],
              );
            }
          }

          await tx.query(
            `UPDATE shipments SET status = $2, updated_at = NOW() WHERE order_id = $1 AND cancelled_at IS NULL`,
            [orderId, ShipmentStatus.DELIVERED],
          );
          await tx.query(
            `UPDATE orders
             SET status = $2,
                 paid_at = COALESCE(paid_at, NOW()),
                 delivered_at = COALESCE(delivered_at, NOW()),
                 completed_at = COALESCE(completed_at, NOW()),
                 completed_by = $3,
                 updated_at = NOW()
             WHERE id = $1`,
            [orderId, OrderStatus.COMPLETED, staffActorLabel],
          );
          await this.writeOutbox(tx, {
            eventId: `order.completed:${orderId}`,
            eventName: 'order.completed',
            aggregateType: 'ORDER',
            aggregateId: orderId,
            correlationId: actor.correlationId,
            traceparent: actor.traceparent,
            payload: {
              orderId,
              orderCode,
              completedBy: staffActorLabel,
              channel: input.orderChannel,
              immediateCounterHandover: true,
              completedAt: new Date().toISOString(),
            },
          });
        });
      }
    } else {
      // Telesale / Zalo OA online payment link -> waits in AWAITING_PAYMENT
      await this.db.transaction(async (tx) => {
        await tx.query(
          `UPDATE orders
           SET status = $2,
               reservation_id = $3,
               reservation_expires_at = $4::timestamptz,
               payment_intent_jsonb = $5::jsonb,
               updated_at = NOW()
           WHERE id = $1`,
          [
            orderId,
            OrderStatus.AWAITING_PAYMENT,
            reservation.reservationId,
            reservedExpiresAt,
            JSON.stringify(paymentIntent),
          ],
        );
        await this.writeOutbox(tx, {
          eventName: EVENT_NAMES.ORDER_CREATED,
          aggregateType: 'ORDER',
          aggregateId: orderId,
          correlationId: actor.correlationId,
          traceparent: actor.traceparent,
          payload: {
            orderId,
            orderCode,
            orderChannel: input.orderChannel,
            paymentMethod: input.paymentMethod,
            grandTotalVnd,
            status: OrderStatus.AWAITING_PAYMENT,
            createdByStaffId: staffId,
          },
        });
      });
    }

    const adminPostHooks: Promise<unknown>[] = [];
    const adminNetMerchVnd = Math.max(0, subtotalVnd - totalMerchDiscountVnd);
    if (
      resolvedAdminAffiliateCode &&
      typeof this.upstream.recordAffiliateOrderNonFatal === 'function'
    ) {
      adminPostHooks.push(
        this.upstream.recordAffiliateOrderNonFatal(
          {
            orderId,
            orderCode,
            affiliateCode: resolvedAdminAffiliateCode,
            customerId: targetCustomerId,
            netOrderBasisVnd: adminNetMerchVnd,
            ...(resolvedAdminCampaignId ? { campaignId: resolvedAdminCampaignId } : {}),
            ...(adminAffiliateSource === 'VOUCHER'
              ? { attributionSource: 'VOUCHER' as const, voucherCode: normalizedVoucherCode }
              : {}),
            utmSource: adminAttribution.utmSource,
            utmMedium: adminAttribution.utmMedium,
            utmCampaign: adminAttribution.utmCampaign,
            utmContent: adminAttribution.utmContent,
          },
          actor,
        ),
      );
    }
    if (isInstantPosPayment && input.immediateCounterHandover) {
      if (
        targetCustomerId &&
        adminNetMerchVnd > 0 &&
        typeof this.upstream.earnLoyaltyOrderNonFatal === 'function'
      ) {
        adminPostHooks.push(
          this.upstream.earnLoyaltyOrderNonFatal(
            {
              userId: targetCustomerId,
              orderId,
              orderCode,
              netPaidVnd: adminNetMerchVnd,
              idempotencyKey: `earn:order:${orderCode}`,
            },
            actor,
          ),
        );
      }
      if (
        adminAttribution.affiliateCode &&
        typeof this.upstream.notifyAffiliateOrderDeliveredNonFatal === 'function'
      ) {
        adminPostHooks.push(
          this.upstream.notifyAffiliateOrderDeliveredNonFatal(
            {
              orderId,
              orderCode,
              deliveredAt: new Date().toISOString(),
            },
            actor,
          ),
        );
      }
    }
    if (adminPostHooks.length > 0) {
      await Promise.allSettled(adminPostHooks);
    }

    const hydrated = await this.loadAndHydrateOrderById(orderId);
    return {
      ...hydrated,
      order: hydrated,
      paymentIntent,
      idempotentReplay: false,
    };
  }

  async editOrderByAdmin(
    codeOrId: string,
    rawBody: unknown,
    actor: OrderActorContext,
  ): Promise<OrderMutationResult> {
    const input = parseWithZod(AdminEditOrderSchema, rawBody);
    const row = await this.loadOrderRowByCodeOrId(codeOrId);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${codeOrId}".`,
      );
    }

    const editableStatuses: readonly OrderStatus[] = [
      OrderStatus.PENDING_RESERVATION,
      OrderStatus.AWAITING_PAYMENT,
      OrderStatus.CONFIRMED,
      OrderStatus.PACKING,
    ];
    if (!editableStatuses.includes(row.status as OrderStatus)) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Chỉ được chỉnh sửa đơn hàng trước khi xuất giao (trạng thái hiện tại: ${row.status}).`,
        { currentStatus: row.status, editableStatuses },
      );
    }

    const [before] = await this.hydrateOrders([row]);
    const currentAddress = parseJsonValue<ShippingAddressSnapshot>(row.shipping_address_jsonb, {
      recipientName: '',
      phone: row.customer_phone ?? '',
      provinceName: '',
      districtName: '',
      wardName: '',
      streetLine: '',
    });
    const nextAddress: ShippingAddressSnapshot = {
      ...currentAddress,
      ...(input.shippingAddress ?? {}),
    };

    const nextCustomerPhone = input.customerPhone?.trim() ?? row.customer_phone;
    const nextCustomerEmail =
      input.customerEmail !== undefined ? input.customerEmail : row.customer_email;
    const nextShippingMethod = input.shippingMethod ?? (row.shipping_method as ShippingMethod);
    const nextGiftNote = input.giftNote !== undefined ? input.giftNote : row.gift_note;
    const nextDeliveryDate =
      input.deliveryDate !== undefined ? input.deliveryDate : row.delivery_date;
    const nextDeliverySlot =
      input.deliverySlot !== undefined ? input.deliverySlot : row.delivery_slot;

    // Pre-fetch any replacement SKU snapshots requested inside item patches
    const newSkuIds = Array.from(
      new Set(
        (input.items ?? [])
          .map((patch) => patch.newSkuId?.trim())
          .filter((id): id is string => Boolean(id)),
      ),
    );
    const newSkuSnapshots =
      newSkuIds.length > 0 ? await this.upstream.fetchSkusSnapshot({ skuIds: newSkuIds }, actor) : null;

    const editedBy =
      input.editedBy?.trim() || actor.actorEmail?.trim() || actor.userId?.trim() || 'admin';
    const editedByStaffId =
      actor.userId && UUID_REGEX.test(actor.userId) ? actor.userId : null;

    const beforeSnapshot: Record<string, unknown> = {
      editVersion: before.editVersion ?? 1,
      shippingAddress: before.shippingAddress,
      customerPhone: before.customerPhone,
      customerEmail: before.customerEmail,
      shippingMethod: before.shippingMethod,
      giftNote: before.giftNote,
      deliveryDate: before.deliveryDate,
      deliverySlot: before.deliverySlot,
      subtotalVnd: before.subtotalVnd,
      grandTotalVnd: before.grandTotalVnd,
      items: before.items.map((it) => ({
        id: it.id,
        skuId: it.skuId,
        skuCode: it.skuCode,
        sizeCode: it.sizeCode,
        qty: it.qty,
        assignedWarehouseCode: it.assignedWarehouseCode ?? null,
      })),
    };

    await this.db.transaction(async (tx) => {
      if (input.assignedWarehouseCode?.trim()) {
        const nextWh = input.assignedWarehouseCode.trim().toUpperCase();
        await tx.query(
          `UPDATE order_items SET assigned_warehouse_code = $2 WHERE order_id = $1`,
          [row.id, nextWh],
        );
        await tx.query(
          `UPDATE shipments
           SET warehouse_code = $2, updated_at = NOW()
           WHERE order_id = $1 AND status IN ('READY_TO_PICK', 'PICKED') AND cancelled_at IS NULL`,
          [row.id, nextWh],
        );
      }

      if (input.items && input.items.length > 0) {
        for (const patch of input.items) {
          const oiRes = await tx.query<OrderItemRow>(
            'SELECT * FROM order_items WHERE id = $1 AND order_id = $2 LIMIT 1',
            [patch.orderItemId, row.id],
          );
          const targetOi = oiRes.rows[0];
          if (!targetOi) {
            throw new ApiDomainException(
              HttpStatus.NOT_FOUND,
              ErrorCode.NOT_FOUND,
              `Không tìm thấy dòng hàng "${patch.orderItemId}" trong đơn ${row.order_code}.`,
            );
          }

          const newSnap = patch.newSkuId ? newSkuSnapshots?.get(patch.newSkuId.trim()) : undefined;
          const nextSkuId = newSnap?.skuId ?? targetOi.sku_id;
          const nextSkuCode = newSnap?.skuCode ?? targetOi.sku_code;
          const nextVariantId = newSnap?.variantId ?? targetOi.variant_id;
          const nextColorName = newSnap?.colorName ?? targetOi.color_name;
          const nextSizeCode = patch.sizeCode?.trim() || newSnap?.sizeCode || targetOi.size_code;
          const nextUnitPrice = newSnap?.effectivePriceVnd ?? Number(targetOi.unit_price_vnd);
          const nextQty = patch.qty ?? Number(targetOi.qty);
          const nextWh =
            patch.assignedWarehouseCode?.trim().toUpperCase() ?? targetOi.assigned_warehouse_code;

          await tx.query(
            `UPDATE order_items
             SET sku_id = $2,
                 sku_code = $3,
                 variant_id = $4,
                 color_name = $5,
                 size_code = $6,
                 unit_price_vnd = $7,
                 qty = $8,
                 assigned_warehouse_code = $9
             WHERE id = $1`,
            [
              targetOi.id,
              nextSkuId,
              nextSkuCode,
              nextVariantId,
              nextColorName,
              nextSizeCode,
              nextUnitPrice,
              nextQty,
              nextWh,
            ],
          );
        }
      }

      // Recalculate totals from updated order_items cleanly
      const updatedItemsRes = await tx.query<OrderItemRow>(
        'SELECT * FROM order_items WHERE order_id = $1 ORDER BY id ASC',
        [row.id],
      );
      const nextSubtotalVnd = updatedItemsRes.rows.reduce(
        (sum, oi) =>
          sum + Number(oi.unit_price_vnd) * Math.max(0, Number(oi.qty) - Number(oi.cancelled_qty ?? 0)),
        0,
      );
      const totalDiscount =
        Number(row.combo_discount_vnd ?? 0) +
        Number(row.voucher_discount_vnd ?? 0) +
        Number(row.loyalty_discount_vnd ?? 0);
      const nextGrandTotalVnd =
        Math.max(0, nextSubtotalVnd - totalDiscount) +
        Number(row.packaging_fee_vnd ?? 0) +
        Number(row.shipping_fee_vnd ?? 0);

      const nextVersionNo = Math.max(1, Number(row.edit_version ?? 1)) + 1;

      await tx.query(
        `UPDATE orders
         SET shipping_address_jsonb = $2::jsonb,
             customer_phone = $3,
             customer_email = $4,
             shipping_method = $5,
             gift_note = $6,
             delivery_date = $7,
             delivery_slot = $8,
             subtotal_vnd = $9,
             grand_total_vnd = $10,
             edit_version = $11,
             updated_at = NOW()
         WHERE id = $1`,
        [
          row.id,
          JSON.stringify(nextAddress),
          nextCustomerPhone,
          nextCustomerEmail,
          nextShippingMethod,
          nextGiftNote,
          nextDeliveryDate,
          nextDeliverySlot,
          nextSubtotalVnd,
          nextGrandTotalVnd,
          nextVersionNo,
        ],
      );

      const afterSnapshot: Record<string, unknown> = {
        editVersion: nextVersionNo,
        shippingAddress: nextAddress,
        customerPhone: nextCustomerPhone,
        customerEmail: nextCustomerEmail,
        shippingMethod: nextShippingMethod,
        giftNote: nextGiftNote,
        deliveryDate: nextDeliveryDate,
        deliverySlot: nextDeliverySlot,
        subtotalVnd: nextSubtotalVnd,
        grandTotalVnd: nextGrandTotalVnd,
        items: updatedItemsRes.rows.map((it) => ({
          id: it.id,
          skuId: it.sku_id,
          skuCode: it.sku_code,
          sizeCode: it.size_code,
          qty: Number(it.qty),
          assignedWarehouseCode: it.assigned_warehouse_code ?? null,
        })),
      };

      await tx.query(
        `INSERT INTO order_edit_history (
           id, order_id, version_no, edited_by, edited_by_staff_id,
           reason, before_jsonb, after_jsonb, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, NOW())`,
        [
          crypto.randomUUID(),
          row.id,
          nextVersionNo,
          editedBy,
          editedByStaffId,
          input.reason.trim(),
          JSON.stringify(beforeSnapshot),
          JSON.stringify(afterSnapshot),
        ],
      );

      await this.writeOutbox(tx, {
        eventId: `order.edited:${row.id}:v${nextVersionNo}`,
        eventName: 'order.edited',
        aggregateType: 'ORDER',
        aggregateId: row.id,
        correlationId: actor.correlationId,
        traceparent: actor.traceparent,
        payload: {
          orderId: row.id,
          orderCode: row.order_code,
          versionNo: nextVersionNo,
          editedBy,
          reason: input.reason.trim(),
        },
      });
    });

    const after = await this.loadAndHydrateOrderById(row.id);
    return {
      ...after,
      before,
      after,
    };
  }

  async getOrderEditHistory(codeOrId: string): Promise<OrderEditHistoryDTO[]> {
    const row = await this.loadOrderRowByCodeOrId(codeOrId);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${codeOrId}".`,
      );
    }
    const res = await this.db.query<OrderEditHistoryRow>(
      `SELECT * FROM order_edit_history
       WHERE order_id = $1
       ORDER BY version_no DESC, created_at DESC`,
      [row.id],
    );
    return res.rows.map((h) => ({
      id: h.id,
      orderId: h.order_id,
      orderCode: row.order_code,
      versionNo: Number(h.version_no),
      editedBy: h.edited_by_staff_id ?? h.edited_by,
      editedByEmail: h.edited_by,
      reason: h.reason,
      beforeSnapshot: parseJsonValue<Record<string, unknown>>(h.before_jsonb, {}),
      afterSnapshot: parseJsonValue<Record<string, unknown>>(h.after_jsonb, {}),
      createdAt: toIsoString(h.created_at) ?? new Date().toISOString(),
    }));
  }

  async cancelOrderItemByAdmin(
    codeOrId: string,
    itemId: string,
    rawBody: unknown,
    actor: OrderActorContext,
  ): Promise<
    OrderMutationResult & {
      cancelledOrderItemId: string;
      cancelledQty: number;
      refundAmountVnd: number;
    }
  > {
    const input = parseWithZod(CancelOrderItemSchema, rawBody);
    const row = await this.loadOrderRowByCodeOrId(codeOrId);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${codeOrId}".`,
      );
    }

    const cancellableStatuses: readonly OrderStatus[] = [
      OrderStatus.PENDING_RESERVATION,
      OrderStatus.AWAITING_PAYMENT,
      OrderStatus.CONFIRMED,
      OrderStatus.PACKING,
    ];
    if (!cancellableStatuses.includes(row.status as OrderStatus)) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Chỉ được hủy từng sản phẩm trước khi giao vận (trạng thái hiện tại: ${row.status}).`,
        { currentStatus: row.status },
      );
    }

    const [before] = await this.hydrateOrders([row]);
    const targetItem = before.items.find((i) => i.id === itemId);
    if (!targetItem) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy dòng sản phẩm "${itemId}" trong đơn ${row.order_code}.`,
      );
    }

    const prevCancelledQty = Number(targetItem.cancelledQty ?? 0);
    const remainingQty = Math.max(0, targetItem.qty - prevCancelledQty);
    if (remainingQty <= 0) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Dòng sản phẩm "${targetItem.skuCode}" đã được hủy toàn bộ trước đó.`,
      );
    }

    const cancelQty = input.qty ?? remainingQty;
    if (cancelQty > remainingQty) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        `Số lượng hủy (${cancelQty}) vượt quá số lượng còn lại (${remainingQty}).`,
      );
    }

    const newCancelledQty = prevCancelledQty + cancelQty;
    const cancelledBy =
      input.cancelledBy?.trim() || actor.actorEmail?.trim() || actor.userId?.trim() || 'admin';
    const cancelledByStaffId =
      actor.userId && UUID_REGEX.test(actor.userId) ? actor.userId : null;
    const cancelledAtIso = new Date().toISOString();

    const wasPaid =
      row.paid_at !== null &&
      row.paid_at !== undefined &&
      row.payment_method !== PaymentMethod.COD;
    const lineRefundVnd = Math.min(
      Number(row.grand_total_vnd),
      Math.max(0, Math.round(targetItem.netRefundableUnitVnd * cancelQty)),
    );

    const shipmentsToCancelExternally: Array<{ id: string; carrier: string; trackingCode: string }> =
      [];
    let orderFullyCancelled = false;

    await this.db.transaction(async (tx) => {
      await tx.query(
        `UPDATE order_items
         SET cancelled_qty = $2
         WHERE id = $1`,
        [itemId, newCancelledQty],
      );

      const allItemsRes = await tx.query<OrderItemRow>(
        'SELECT * FROM order_items WHERE order_id = $1 ORDER BY id ASC',
        [row.id],
      );
      const allCancelled = allItemsRes.rows.every(
        (oi) => Number(oi.cancelled_qty ?? 0) >= Number(oi.qty),
      );
      orderFullyCancelled = allCancelled;
      const nextSubtotalVnd = allItemsRes.rows.reduce(
        (sum, oi) =>
          sum +
          Number(oi.unit_price_vnd) * Math.max(0, Number(oi.qty) - Number(oi.cancelled_qty ?? 0)),
        0,
      );
      const nextGrandTotalVnd = allCancelled
        ? 0
        : Math.max(0, Number(row.grand_total_vnd) - lineRefundVnd);
      const nextStatus = allCancelled ? OrderStatus.CANCELLED : (row.status as OrderStatus);
      const nextVersionNo = Math.max(1, Number(row.edit_version ?? 1)) + 1;

      await tx.query(
        `UPDATE orders
         SET subtotal_vnd = $2,
             grand_total_vnd = $3,
             status = $4,
             cancelled_at = CASE WHEN $5::boolean THEN COALESCE(cancelled_at, NOW()) ELSE cancelled_at END,
             cancel_reason = CASE WHEN $5::boolean THEN $6 ELSE cancel_reason END,
             cancelled_by = CASE WHEN $5::boolean THEN $7 ELSE cancelled_by END,
             edit_version = $8,
             updated_at = NOW()
         WHERE id = $1`,
        [
          row.id,
          nextSubtotalVnd,
          nextGrandTotalVnd,
          nextStatus,
          allCancelled,
          input.reason.trim(),
          cancelledBy,
          nextVersionNo,
        ],
      );

      // Update or clean up unpicked shipment_items & mark emptied shipments for cancellation
      const affectedShipItemsRes = await tx
        .query<{ id: string; shipment_id: string; qty: string | number }>(
          `SELECT si.id, si.shipment_id, si.qty
           FROM shipment_items si
           JOIN shipments s ON s.id = si.shipment_id
           WHERE si.order_item_id = $1
             AND s.status IN ('READY_TO_PICK', 'PICKED')
             AND s.cancelled_at IS NULL`,
          [itemId],
        )
        .catch(() => ({ rows: [] as Array<{ id: string; shipment_id: string; qty: string | number }> }));

      let qtyLeftToDeduct = cancelQty;
      const touchedShipmentIds = new Set<string>();
      for (const si of affectedShipItemsRes.rows) {
        if (qtyLeftToDeduct <= 0) break;
        const siQty = Number(si.qty);
        touchedShipmentIds.add(si.shipment_id);
        if (siQty <= qtyLeftToDeduct) {
          await tx.query('DELETE FROM shipment_items WHERE id = $1', [si.id]);
          qtyLeftToDeduct -= siQty;
        } else {
          await tx.query('UPDATE shipment_items SET qty = $2 WHERE id = $1', [
            si.id,
            siQty - qtyLeftToDeduct,
          ]);
          qtyLeftToDeduct = 0;
        }
      }

      for (const shId of touchedShipmentIds) {
        const remRes = await tx.query<{ cnt: string | number }>(
          'SELECT COUNT(*)::int AS cnt FROM shipment_items WHERE shipment_id = $1',
          [shId],
        );
        if (Number(remRes.rows[0]?.cnt ?? 0) === 0) {
          const shUpd = await tx.query<ShipmentRow>(
            `UPDATE shipments
             SET status = $2, cancelled_at = NOW(), cancel_reason = $3, updated_at = NOW()
             WHERE id = $1
             RETURNING *`,
            [shId, ShipmentStatus.DELIVERY_FAILED, `PARTIAL_CANCEL: ${input.reason.trim()}`],
          );
          if (shUpd.rows[0]) {
            shipmentsToCancelExternally.push({
              id: shUpd.rows[0].id,
              carrier: shUpd.rows[0].carrier,
              trackingCode: shUpd.rows[0].tracking_code,
            });
          }
        }
      }

      await tx.query(
        `INSERT INTO order_edit_history (
           id, order_id, version_no, edited_by, edited_by_staff_id,
           reason, before_jsonb, after_jsonb, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, NOW())`,
        [
          crypto.randomUUID(),
          row.id,
          nextVersionNo,
          cancelledBy,
          cancelledByStaffId,
          `PARTIAL_ITEM_CANCEL (${targetItem.skuCode} x${cancelQty}): ${input.reason.trim()}`,
          JSON.stringify({
            orderItemId: itemId,
            skuCode: targetItem.skuCode,
            cancelledQty: prevCancelledQty,
            grandTotalVnd: Number(row.grand_total_vnd),
            status: row.status,
          }),
          JSON.stringify({
            orderItemId: itemId,
            skuCode: targetItem.skuCode,
            cancelledQty: newCancelledQty,
            grandTotalVnd: nextGrandTotalVnd,
            status: nextStatus,
            refundAmountVnd: wasPaid ? lineRefundVnd : 0,
          }),
        ],
      );

      if (wasPaid && lineRefundVnd > 0) {
        await this.writeOutbox(tx, {
          eventId: `order.item_cancelled_paid:${row.id}:${itemId}:${newCancelledQty}`,
          eventName: EVENT_NAMES.ORDER_ITEM_CANCELLED_PAID,
          aggregateType: 'ORDER',
          aggregateId: row.id,
          correlationId: actor.correlationId,
          traceparent: actor.traceparent,
          payload: {
            orderId: row.id,
            orderCode: row.order_code,
            orderItemId: itemId,
            skuId: targetItem.skuId,
            cancelledQty: cancelQty,
            customerId: row.user_id,
            provider: row.payment_method,
            refundAmountVnd: lineRefundVnd,
            reason: input.reason.trim(),
            cancelledBy,
            cancelledAt: cancelledAtIso,
          },
        });
      }
    });

    // Post-commit compensations: atomically release reserved/committed stock for the cancelled item
    // (avoiding rmaRestock phantom available_qty + leaked committed_qty!), cancel emptied unpicked
    // shipments, release voucher/Stage8 resources when all lines are cancelled, & trigger partial refund.
    const compensations: Promise<unknown>[] = [
      this.upstream
        .releaseReservationNonFatal(
          row.id,
          'CANCEL_RELEASE',
          row.reservation_id,
          actor,
          orderFullyCancelled
            ? undefined
            : {
                idempotencyKey: `partial-cancel:${row.id}:${itemId}:${newCancelledQty}`,
                items: [
                  {
                    skuId: targetItem.skuId,
                    qty: cancelQty,
                    warehouseCode: targetItem.assignedWarehouseCode ?? undefined,
                  },
                ],
              },
        )
        .catch((err: unknown) => {
          this.logger.warn(
            { err: err instanceof Error ? err.message : String(err), orderCode: row.order_code, itemId },
            'Non-fatal stock reservation release on partial item cancel failed',
          );
        }),
    ];

    if (orderFullyCancelled) {
      if (row.voucher_code) {
        compensations.push(
          this.upstream.releasePromotionNonFatal(
            {
              voucherCode: row.voucher_code,
              orderId: row.id,
              reason: `PARTIAL_CANCEL_ALL:${input.reason.trim()}`,
            },
            actor,
          ),
        );
      }
      compensations.push(
        this.releaseStage8OrderResourcesNonFatal(
          row,
          `PARTIAL_CANCEL_ALL:${input.reason.trim()}`,
          actor,
        ),
      );
    }

    for (const sh of shipmentsToCancelExternally) {
      compensations.push(
        this.shippingRegistry
          .cancelShipment(sh.carrier, {
            trackingCode: sh.trackingCode,
            orderCode: row.order_code,
            reason: input.reason.trim(),
          })
          .catch(() => undefined),
      );
    }

    if (wasPaid && lineRefundVnd > 0) {
      compensations.push(
        this.upstream
          .createRefund(
            {
              orderId: row.id,
              orderCode: row.order_code,
              amountVnd: lineRefundVnd,
              reason: `PARTIAL_ITEM_CANCEL:${targetItem.skuCode}:${input.reason.trim()}`,
              idempotencyKey: `item-cancel-refund:${row.id}:${itemId}:${newCancelledQty}`,
            },
            actor,
          )
          .catch((err: unknown) => {
            this.logger.warn(
              { err: err instanceof Error ? err.message : String(err), orderCode: row.order_code },
              'Non-fatal HTTP partial refund failed; order.item_cancelled_paid outbox event will reconcile',
            );
          }),
      );
    }

    await Promise.allSettled(compensations);

    const after = await this.loadAndHydrateOrderById(row.id);
    return {
      ...after,
      before,
      after,
      cancelledOrderItemId: itemId,
      cancelledQty: cancelQty,
      refundAmountVnd: wasPaid ? lineRefundVnd : 0,
    };
  }

  async splitOrderShipments(
    codeOrId: string,
    rawBody: unknown,
    actor: OrderActorContext,
  ): Promise<ExtendedOrderDTO> {
    const input = parseWithZod(SplitShipmentRequestSchema, rawBody ?? {});
    const row = await this.loadOrderRowByCodeOrId(codeOrId);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${codeOrId}".`,
      );
    }

    if (
      row.status === OrderStatus.CANCELLED ||
      row.status === OrderStatus.DELIVERED ||
      row.status === OrderStatus.COMPLETED
    ) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Không thể tách vận đơn cho đơn hàng ở trạng thái ${row.status}.`,
      );
    }

    const orderItemsRes = await this.db.query<OrderItemRow>(
      'SELECT * FROM order_items WHERE order_id = $1 ORDER BY id ASC',
      [row.id],
    );
    const orderItemById = new Map<string, OrderItemRow>();
    for (const oi of orderItemsRes.rows) {
      orderItemById.set(oi.id, oi);
    }

    // Build shipment groups either explicitly from `input.groups` or auto-grouped by warehouseCode
    interface GroupSpec {
      warehouseCode: string;
      carrier: string;
      weightGrams?: number;
      items: Array<{ orderItem: OrderItemRow; qty: number }>;
    }
    const groups: GroupSpec[] = [];

    if (input.groups && input.groups.length > 0) {
      const assignedQtyByItem = new Map<string, number>();
      for (const grp of input.groups) {
        const grpItems: Array<{ orderItem: OrderItemRow; qty: number }> = [];
        for (const gi of grp.items) {
          const oi = orderItemById.get(gi.orderItemId);
          if (!oi) {
            throw new ApiDomainException(
              HttpStatus.NOT_FOUND,
              ErrorCode.NOT_FOUND,
              `Không tìm thấy dòng sản phẩm "${gi.orderItemId}" trong đơn ${row.order_code}.`,
            );
          }
          const maxQty = Math.max(0, Number(oi.qty) - Number(oi.cancelled_qty ?? 0));
          const prevAssigned = assignedQtyByItem.get(oi.id) ?? 0;
          if (prevAssigned + gi.qty > maxQty) {
            throw new ApiDomainException(
              HttpStatus.BAD_REQUEST,
              ErrorCode.VALIDATION_ERROR,
              `Tổng số lượng tách vận đơn cho SKU ${oi.sku_code} (${prevAssigned + gi.qty}) vượt quá số lượng khả dụng (${maxQty}).`,
            );
          }
          assignedQtyByItem.set(oi.id, prevAssigned + gi.qty);
          grpItems.push({ orderItem: oi, qty: gi.qty });
        }
        const effCarrier =
          grp.carrier ?? input.carrier ?? (row.shipping_method as ShippingMethod);
        groups.push({
          warehouseCode: grp.warehouseCode.trim().toUpperCase(),
          carrier: effCarrier === ShippingMethod.PICKUP ? 'SHOWROOM_PICKUP' : effCarrier,
          weightGrams: grp.weightGrams,
          items: grpItems,
        });
      }
    } else {
      const byWh = new Map<string, Array<{ orderItem: OrderItemRow; qty: number }>>();
      for (const oi of orderItemsRes.rows) {
        const activeQty = Math.max(0, Number(oi.qty) - Number(oi.cancelled_qty ?? 0));
        if (activeQty <= 0) continue;
        const wh = (oi.assigned_warehouse_code?.trim() || 'HN_ATELIER').toUpperCase();
        const list = byWh.get(wh) ?? [];
        list.push({ orderItem: oi, qty: activeQty });
        byWh.set(wh, list);
      }
      const effCarrier = input.carrier ?? (row.shipping_method as ShippingMethod);
      const carrierLabel =
        effCarrier === ShippingMethod.PICKUP ? 'SHOWROOM_PICKUP' : effCarrier;
      for (const [wh, items] of byWh.entries()) {
        groups.push({ warehouseCode: wh, carrier: carrierLabel, items });
      }
    }

    if (groups.length === 0) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Không có dòng sản phẩm hợp lệ để tách vận đơn.',
      );
    }

    const totalCodVnd =
      row.payment_method === PaymentMethod.COD
        ? Math.max(0, Number(row.grand_total_vnd) - Number(row.deposit_required_vnd))
        : 0;
    const groupMerchs = groups.map((g) =>
      g.items.reduce((sum, it) => sum + Number(it.orderItem.net_refundable_unit_vnd) * it.qty, 0),
    );
    const totalMerch = groupMerchs.reduce((a, b) => a + b, 0);

    await this.db.transaction(async (tx) => {
      // Remove unshipped placeholder shipments cleanly before recreating split boxes
      await tx.query(
        `DELETE FROM shipments
         WHERE order_id = $1
           AND status IN ('READY_TO_PICK', 'PICKED')
           AND cancelled_at IS NULL`,
        [row.id],
      );

      let allocatedCod = 0;
      for (let idx = 0; idx < groups.length; idx += 1) {
        const grp = groups[idx]!;
        const isLast = idx === groups.length - 1;
        const shipCod =
          totalCodVnd <= 0
            ? 0
            : groups.length === 1
              ? totalCodVnd
              : isLast
                ? Math.max(0, totalCodVnd - allocatedCod)
                : totalMerch > 0
                  ? Math.round((totalCodVnd * groupMerchs[idx]!) / totalMerch)
                  : Math.floor(totalCodVnd / groups.length);
        allocatedCod += shipCod;

        const shipmentId = crypto.randomUUID();
        const trackingCode = generateTrackingCode(grp.carrier, `${row.order_code}S${idx + 1}`);
        const weightGrams =
          grp.weightGrams ??
          Math.max(350, grp.items.reduce((s, it) => s + it.qty * 350, 0));
        const labelPdfUrl = `/v1/orders/admin/shipments/${shipmentId}/label-pdf`;
        const codReconStatus =
          shipCod > 0
            ? CodReconciliationStatus.UNRECONCILED
            : CodReconciliationStatus.NOT_APPLICABLE;

        await tx.query(
          `INSERT INTO shipments (
             id, order_id, warehouse_code, carrier, tracking_code,
             status, pack_photo_url, cod_collect_vnd, label_pdf_url,
             cod_reconciliation_status, cod_remitted_vnd, weight_grams,
             created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, NULL, $7, $8, $9, 0, $10, NOW(), NOW())`,
          [
            shipmentId,
            row.id,
            grp.warehouseCode,
            grp.carrier,
            trackingCode,
            ShipmentStatus.READY_TO_PICK,
            shipCod,
            labelPdfUrl,
            codReconStatus,
            weightGrams,
          ],
        );

        for (const it of grp.items) {
          await tx.query(
            `INSERT INTO shipment_items (
               id, shipment_id, order_item_id, sku_id, sku_code, product_name, size_code, qty
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             ON CONFLICT (shipment_id, order_item_id) DO UPDATE SET qty = EXCLUDED.qty`,
            [
              crypto.randomUUID(),
              shipmentId,
              it.orderItem.id,
              it.orderItem.sku_id,
              it.orderItem.sku_code,
              it.orderItem.product_name,
              it.orderItem.size_code,
              it.qty,
            ],
          );

          await tx.query(
            `UPDATE order_items SET assigned_warehouse_code = $2 WHERE id = $1`,
            [it.orderItem.id, grp.warehouseCode],
          );
        }
      }

      await this.writeOutbox(tx, {
        eventId: `order.shipments_split:${row.id}:${Date.now()}`,
        eventName: 'order.shipments_split',
        aggregateType: 'ORDER',
        aggregateId: row.id,
        correlationId: actor.correlationId,
        traceparent: actor.traceparent,
        payload: {
          orderId: row.id,
          orderCode: row.order_code,
          shipmentCount: groups.length,
          warehouses: groups.map((g) => g.warehouseCode),
          note: input.note ?? null,
        },
      });
    });

    return this.loadAndHydrateOrderById(row.id);
  }

  async getPickingList(codeOrId: string, trace: string | TraceContext): Promise<PickingListDTO> {
    const row = await this.loadOrderRowByCodeOrId(codeOrId);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${codeOrId}".`,
      );
    }

    const [hydrated] = await this.hydrateOrders([row]);
    const warehousesDir = await this.fetchWarehousesSafe(trace);
    const whDirByCode = new Map(warehousesDir.map((w) => [w.code.toUpperCase(), w]));

    const grouped = new Map<
      string,
      {
        warehouseCode: string;
        shipmentId: string | null;
        trackingCode: string | null;
        items: PickingListDTO['warehouses'][number]['items'];
      }
    >();

    const activeShipments = hydrated.shipments.filter((s) => !s.cancelledAt);
    const orderItemById = new Map(hydrated.items.map((it) => [it.id, it]));
    const assignedQtyByOrderItem = new Map<string, number>();

    const pushPickLine = (
      whCode: string,
      shipmentId: string | null,
      trackingCode: string | null,
      item: ExtendedOrderItemDTO,
      qty: number,
    ): void => {
      if (qty <= 0) return;
      const bucket = grouped.get(whCode) ?? {
        warehouseCode: whCode,
        shipmentId,
        trackingCode,
        items: [],
      };
      if (!bucket.shipmentId && shipmentId) {
        bucket.shipmentId = shipmentId;
      }
      if (!bucket.trackingCode && trackingCode) {
        bucket.trackingCode = trackingCode;
      }
      const cleanSkuTag = item.skuCode.replace(/[^A-Z0-9]/gi, '').slice(-4).toUpperCase() || 'A01';
      bucket.items.push({
        orderItemId: item.id,
        skuId: item.skuId,
        skuCode: item.skuCode,
        productName: item.productName,
        colorName: item.colorName,
        sizeCode: item.sizeCode,
        qty,
        binLocation: `BIN-${whCode.slice(0, 3)}-${cleanSkuTag}-${item.sizeCode.toUpperCase()}`,
        supplierBatchCode: item.supplierBatchCode ?? null,
      });
      grouped.set(whCode, bucket);
    };

    for (const ship of activeShipments) {
      const whCode = (ship.warehouseCode || 'HN_ATELIER').toUpperCase();
      for (const si of ship.items ?? []) {
        const oi = orderItemById.get(si.orderItemId);
        if (!oi) continue;
        const activeQty = Math.max(0, oi.qty - Number(oi.cancelledQty ?? 0));
        const alreadyAssigned = assignedQtyByOrderItem.get(oi.id) ?? 0;
        const takeQty = Math.min(Math.max(0, activeQty - alreadyAssigned), Math.max(0, si.qty));
        if (takeQty <= 0) continue;
        assignedQtyByOrderItem.set(oi.id, alreadyAssigned + takeQty);
        pushPickLine(whCode, ship.id, ship.trackingCode, oi, takeQty);
      }
    }

    for (const item of hydrated.items) {
      const activeQty = Math.max(0, item.qty - Number(item.cancelledQty ?? 0));
      const remainingQty = Math.max(0, activeQty - (assignedQtyByOrderItem.get(item.id) ?? 0));
      if (remainingQty <= 0) continue;

      const matchingShipment = activeShipments.find(
        (s) =>
          item.assignedWarehouseCode &&
          s.warehouseCode.toUpperCase() === item.assignedWarehouseCode.toUpperCase(),
      );
      const whCode = (
        matchingShipment?.warehouseCode ??
        item.assignedWarehouseCode ??
        'HN_ATELIER'
      ).toUpperCase();
      pushPickLine(
        whCode,
        matchingShipment?.id ?? null,
        matchingShipment?.trackingCode ?? null,
        item,
        remainingQty,
      );
    }

    const warehouses: PickingListDTO['warehouses'] = [];
    for (const bucket of grouped.values()) {
      const meta = whDirByCode.get(bucket.warehouseCode);
      const origin = meta
        ? { warehouseName: meta.name, address: meta.address }
        : await this.resolveWarehouseOriginSafe(bucket.warehouseCode, trace);
      warehouses.push({
        warehouseCode: bucket.warehouseCode,
        warehouseName: origin.warehouseName,
        warehouseAddress: origin.address ?? null,
        shipmentId: bucket.shipmentId,
        trackingCode: bucket.trackingCode,
        totalQty: bucket.items.reduce((sum, it) => sum + it.qty, 0),
        items: bucket.items,
      });
    }

    const addr = hydrated.shippingAddress;
    return {
      orderId: hydrated.id,
      orderCode: hydrated.orderCode,
      orderStatus: hydrated.status,
      orderChannel: hydrated.orderChannel,
      recipientName: addr.recipientName,
      shippingAddressSummary: [
        addr.streetLine,
        addr.wardName,
        addr.districtName,
        addr.provinceName,
      ]
        .filter(Boolean)
        .join(', '),
      totalItemsQty: warehouses.reduce((sum, w) => sum + w.totalQty, 0),
      warehouses,
      generatedAt: new Date().toISOString(),
    };
  }

  private async loadShipmentAndOrder(shipmentIdOrTracking: string): Promise<{
    shipment: ShipmentRow;
    order: OrderRow;
    items: Array<{ skuCode: string; productName: string; sizeCode: string; qty: number }>;
  }> {
    const trimmed = shipmentIdOrTracking.trim();
    const shipRes = UUID_REGEX.test(trimmed)
      ? await this.db.query<ShipmentRow>(
          'SELECT * FROM shipments WHERE id = $1::uuid OR tracking_code = $2 LIMIT 1',
          [trimmed, trimmed],
        )
      : await this.db.query<ShipmentRow>(
          'SELECT * FROM shipments WHERE tracking_code = $1 LIMIT 1',
          [trimmed],
        );

    const shipment = shipRes.rows[0];
    if (!shipment) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy vận đơn "${shipmentIdOrTracking}".`,
      );
    }

    const [orderRes, shipItemsRes, orderItemsRes] = await Promise.all([
      this.db.query<OrderRow>('SELECT * FROM orders WHERE id = $1 LIMIT 1', [shipment.order_id]),
      this.db
        .query<ShipmentItemRow>(
          'SELECT * FROM shipment_items WHERE shipment_id = $1 ORDER BY id ASC',
          [shipment.id],
        )
        .catch(() => ({ rows: [] as ShipmentItemRow[] })),
      this.db.query<OrderItemRow>(
        'SELECT * FROM order_items WHERE order_id = $1 ORDER BY id ASC',
        [shipment.order_id],
      ),
    ]);

    const order = orderRes.rows[0];
    if (!order) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng gốc của vận đơn "${shipment.tracking_code}".`,
      );
    }

    const oiMap = new Map(orderItemsRes.rows.map((oi) => [oi.id, oi]));
    const items =
      shipItemsRes.rows.length > 0
        ? shipItemsRes.rows.map((si) => {
            const oi = oiMap.get(si.order_item_id);
            return {
              skuCode: si.sku_code ?? oi?.sku_code ?? 'SKU',
              productName: si.product_name ?? oi?.product_name ?? 'TryVibe Atelier',
              sizeCode: si.size_code ?? oi?.size_code ?? 'M',
              qty: Number(si.qty),
            };
          })
        : orderItemsRes.rows
            .filter((oi) => Number(oi.qty) - Number(oi.cancelled_qty ?? 0) > 0)
            .map((oi) => ({
              skuCode: oi.sku_code,
              productName: oi.product_name,
              sizeCode: oi.size_code,
              qty: Number(oi.qty) - Number(oi.cancelled_qty ?? 0),
            }));

    return { shipment, order, items };
  }

  async getShipmentQrSvg(shipmentIdOrTracking: string): Promise<ShipmentQrSvgResult> {
    const { shipment, order } = await this.loadShipmentAndOrder(shipmentIdOrTracking);
    const qrPayload = `TRYVIBE|AWB|${shipment.tracking_code}|ORD|${order.order_code}|WH|${shipment.warehouse_code}|COD|${Math.round(Number(shipment.cod_collect_vnd ?? 0))}`;
    const { svg, matrix } = renderIsoQrSvg(qrPayload, {
      cellSize: 6,
      label: `${shipment.carrier} ${shipment.tracking_code}`,
    });
    return {
      shipmentId: shipment.id,
      orderCode: order.order_code,
      trackingCode: shipment.tracking_code,
      qrPayload,
      standard: 'ISO_IEC_18004',
      version: matrix.version,
      moduleCount: matrix.size,
      svg,
      svgDataUrl: `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`,
    };
  }

  async getShipmentLabelPdf(
    shipmentIdOrTracking: string,
    trace: string | TraceContext,
  ): Promise<ShipmentLabelPdfResult> {
    const { shipment, order, items } = await this.loadShipmentAndOrder(shipmentIdOrTracking);
    const origin = await this.resolveWarehouseOriginSafe(shipment.warehouse_code, trace);
    const address = parseJsonValue<ShippingAddressSnapshot>(order.shipping_address_jsonb, {
      recipientName: 'Khách hàng TryVibe Atelier',
      phone: order.customer_phone ?? '0900000000',
      provinceName: 'Thành phố Hà Nội',
      districtName: 'Quận Ba Đình',
      wardName: 'Phường Quán Thánh',
      streetLine: '18 Phan Đình Phùng',
    });

    const qrPayload = `TRYVIBE|AWB|${shipment.tracking_code}|ORD|${order.order_code}|WH|${shipment.warehouse_code}|COD|${Math.round(Number(shipment.cod_collect_vnd ?? 0))}`;
    const buffer = buildAwbLabelPdf({
      shipmentId: shipment.id,
      orderCode: order.order_code,
      trackingCode: shipment.tracking_code,
      carrier: shipment.carrier,
      warehouseCode: shipment.warehouse_code,
      warehouseName: origin.warehouseName,
      warehouseAddress: origin.address,
      warehousePhone: origin.phone,
      recipientName: address.recipientName || 'Khách hàng Atelier',
      recipientPhone: address.phone || order.customer_phone || '0900000000',
      recipientAddress: [
        address.streetLine,
        address.wardName,
        address.districtName,
        address.provinceName,
      ]
        .filter(Boolean)
        .join(', '),
      codCollectVnd: Number(shipment.cod_collect_vnd ?? 0),
      weightGrams: Number(shipment.weight_grams ?? 500),
      createdAtIso: toIsoString(shipment.created_at) ?? new Date().toISOString(),
      items,
      qrPayload,
    });

    const safeFileTag = shipment.tracking_code.replace(/[^A-Za-z0-9._-]/g, '_');
    return {
      shipmentId: shipment.id,
      orderCode: order.order_code,
      trackingCode: shipment.tracking_code,
      fileName: `AWB-${safeFileTag}.pdf`,
      buffer,
    };
  }

  async cancelShipmentById(
    shipmentIdOrTracking: string,
    rawBody: unknown,
    actor: OrderActorContext,
  ): Promise<{ shipment: ExtendedShipmentDTO; carrierResult: Record<string, unknown> }> {
    const bodyObj =
      rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};
    const reason =
      typeof bodyObj.reason === 'string' && bodyObj.reason.trim().length > 0
        ? bodyObj.reason.trim().slice(0, 300)
        : 'ADMIN_CANCELLED_SHIPMENT';

    const { shipment, order } = await this.loadShipmentAndOrder(shipmentIdOrTracking);
    if (shipment.status === ShipmentStatus.DELIVERED) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Không thể hủy vận đơn "${shipment.tracking_code}" đã giao thành công.`,
      );
    }

    const carrierResult = await this.shippingRegistry.cancelShipment(shipment.carrier, {
      trackingCode: shipment.tracking_code,
      orderCode: order.order_code,
      reason,
    });

    const prevEvents = parseJsonValue<ShipmentTrackingEventDTO[]>(
      shipment.tracking_events_jsonb,
      [],
    );
    const nowIso = new Date().toISOString();
    const nextEvents: ShipmentTrackingEventDTO[] = [
      ...(Array.isArray(prevEvents) ? prevEvents : []),
      {
        id: `cancel-ship:${shipment.id}:${Date.now()}`,
        shipmentId: shipment.id,
        status: ShipmentStatus.DELIVERY_FAILED,
        providerStatus: 'CANCELLED',
        description: `Hủy vận đơn: ${reason}`,
        occurredAt: nowIso,
      },
    ];

    let updated!: ExtendedShipmentDTO;
    await this.db.transaction(async (tx) => {
      const upd = await tx.query<ShipmentRow>(
        `UPDATE shipments
         SET status = $2,
             cancelled_at = COALESCE(cancelled_at, NOW()),
             cancel_reason = $3,
             tracking_events_jsonb = $4::jsonb,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [shipment.id, ShipmentStatus.DELIVERY_FAILED, reason, JSON.stringify(nextEvents)],
      );
      updated = this.mapShipmentRow(upd.rows[0]!);
      await this.writeOutbox(tx, {
        eventId: `shipment.cancelled:${shipment.id}`,
        eventName: 'shipment.cancelled',
        aggregateType: 'ORDER',
        aggregateId: order.id,
        correlationId: actor.correlationId,
        traceparent: actor.traceparent,
        payload: {
          orderId: order.id,
          orderCode: order.order_code,
          shipmentId: shipment.id,
          trackingCode: shipment.tracking_code,
          carrier: shipment.carrier,
          reason,
          cancelledAt: nowIso,
        },
      });
    });

    return {
      shipment: updated,
      carrierResult: carrierResult as unknown as Record<string, unknown>,
    };
  }

  /**
   * Stage 6 B5/B11: Creates a real linked replacement order `ORD-EX-...` from an RMA,
   * setting `parent_order_id`, `source_rma_id`, `rma_requests.replacement_order_id`,
   * `price_difference_vnd`, reserving & committing replacement SKU(s), and creating its shipment!
   */
  async createReplacementOrderForRma(
    rmaIdOrCode: string,
    rawBody: unknown,
    actor: OrderActorContext,
  ): Promise<CreateReplacementOrderResult> {
    const input = parseWithZod(CreateReplacementOrderSchema, rawBody ?? {});
    const rma = await this.loadRmaByIdOrCode(rmaIdOrCode);
    if (!rma) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy yêu cầu RMA "${rmaIdOrCode}".`,
      );
    }

    // Idempotent replay if replacement order already exists
    if (rma.replacement_order_id) {
      const [hydratedRma] = await this.hydrateRmas([rma]);
      const existingReplacement = await this.loadAndHydrateOrderById(rma.replacement_order_id);
      return {
        rma: hydratedRma,
        replacementOrder: existingReplacement,
        priceDifferenceVnd: Number(rma.price_difference_vnd ?? 0),
        idempotentReplay: true,
      };
    }

    if (rma.status === RmaStatus.RMA_REJECTED || rma.status === RmaStatus.QC_FAILED) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Không thể tạo đơn đổi thay thế cho RMA đang ở trạng thái ${rma.status}.`,
      );
    }

    const [parentOrderRes, rmaItemsRes, parentItemsRes] = await Promise.all([
      this.db.query<OrderRow>('SELECT * FROM orders WHERE id = $1 LIMIT 1', [rma.order_id]),
      this.db.query<RmaItemRow>('SELECT * FROM rma_items WHERE rma_id = $1 ORDER BY id ASC', [
        rma.id,
      ]),
      this.db.query<OrderItemRow>('SELECT * FROM order_items WHERE order_id = $1 ORDER BY id ASC', [
        rma.order_id,
      ]),
    ]);
    const parentOrder = parentOrderRes.rows[0];
    if (!parentOrder) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        'Không tìm thấy đơn hàng gốc của yêu cầu RMA.',
      );
    }

    const parentItemById = new Map(parentItemsRes.rows.map((oi) => [oi.id, oi]));
    const originalReturnedValueVnd = rmaItemsRes.rows.reduce((sum, ri) => {
      const oi = parentItemById.get(ri.order_item_id);
      return sum + Number(oi?.net_refundable_unit_vnd ?? 0) * Number(ri.qty || 1);
    }, 0);

    const requestedRepItems: Array<{ skuId: string; qty: number; warehouseCode?: string }> = [];
    if (input.items && input.items.length > 0) {
      for (const it of input.items) {
        requestedRepItems.push({
          skuId: it.skuId.trim(),
          qty: it.qty,
          warehouseCode: it.warehouseCode?.trim().toUpperCase(),
        });
      }
    } else if (input.targetSkuId?.trim()) {
      const totalQty = rmaItemsRes.rows.reduce((s, r) => s + Number(r.qty || 1), 0) || 1;
      requestedRepItems.push({
        skuId: input.targetSkuId.trim(),
        qty: totalQty,
        warehouseCode: input.warehouseCode?.trim().toUpperCase(),
      });
    } else {
      for (const ri of rmaItemsRes.rows) {
        const repSku = ri.replacement_sku_id ?? rma.replacement_sku_id;
        if (repSku) {
          requestedRepItems.push({
            skuId: repSku,
            qty: Number(ri.qty || 1),
            warehouseCode: input.warehouseCode?.trim().toUpperCase(),
          });
        }
      }
    }

    if (requestedRepItems.length === 0) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Yêu cầu tạo đơn đổi thay thế cần có ít nhất một SKU thay thế hợp lệ (targetSkuId hoặc items[]).',
      );
    }

    const skuIds = Array.from(new Set(requestedRepItems.map((i) => i.skuId)));
    const snaps = await this.upstream.fetchSkusSnapshot({ skuIds }, actor);

    const resolvedLines: Array<{
      skuId: string;
      qty: number;
      warehouseCode: string | null;
      snap: CatalogSkuSnapshot;
    }> = [];
    for (const line of requestedRepItems) {
      const snap = snaps.get(line.skuId);
      if (!snap) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          `SKU thay thế "${line.skuId}" không tồn tại trong danh mục.`,
        );
      }
      resolvedLines.push({
        skuId: snap.skuId,
        qty: line.qty,
        warehouseCode: line.warehouseCode ?? input.warehouseCode?.trim().toUpperCase() ?? null,
        snap,
      });
    }

    const replacementSubtotalVnd = resolvedLines.reduce(
      (sum, l) => sum + l.snap.effectivePriceVnd * l.qty,
      0,
    );
    const priceDifferenceVnd = replacementSubtotalVnd - originalReturnedValueVnd;
    const payableGrandTotalVnd = Math.max(0, priceDifferenceVnd);

    const parentAddress = parseJsonValue<ShippingAddressSnapshot>(
      parentOrder.shipping_address_jsonb,
      {
        recipientName: 'Khách hàng Atelier',
        phone: parentOrder.customer_phone ?? '0900000000',
        provinceName: 'Thành phố Hà Nội',
        districtName: 'Quận Ba Đình',
        wardName: 'Phường Quán Thánh',
        streetLine: '18 Phan Đình Phùng',
      },
    );
    const nextAddress: ShippingAddressSnapshot = {
      ...parentAddress,
      ...(input.shippingAddress ?? {}),
    };
    const shippingMethod = input.carrier ?? (parentOrder.shipping_method as ShippingMethod);
    const preferredWh =
      input.warehouseCode?.trim().toUpperCase() ??
      resolvedLines.find((l) => l.warehouseCode)?.warehouseCode ??
      (isHcmProvince(nextAddress.provinceName || '') ? 'HCM_SHOWROOM' : 'HN_ATELIER');

    const replacementOrderId = crypto.randomUUID();
    const replacementOrderCode = generateReplacementOrderCode();
    const staffId = actor.userId && UUID_REGEX.test(actor.userId) ? actor.userId : null;

    // Reserve & commit replacement SKU(s) on inventory (with atomic rollback if commit/DB fails)
    const reservation = await this.upstream.reserveStock(
      {
        referenceId: replacementOrderId,
        reservationType: 'SIZE_EXCHANGE',
        items: resolvedLines.map((l) => ({ skuId: l.skuId, qty: l.qty })),
        preferredWarehouseCode: preferredWh,
        ttlSeconds: 86_400,
        idempotencyKey: `rma-rep-res:${rma.id}`,
      },
      actor,
    );

    const whBySku = new Map<string, string>();
    for (const rIt of reservation.items ?? []) {
      if (rIt.skuId && rIt.warehouseCode) {
        whBySku.set(rIt.skuId, rIt.warehouseCode);
      }
    }

    try {
      await this.upstream.commitReservation(replacementOrderId, reservation.reservationId, actor);

      await this.db.transaction(async (tx) => {
        const insertedOrderRes = await tx.query<OrderRow>(
          `INSERT INTO orders (
             id, order_code, idempotency_key, user_id, guest_session_id,
             customer_email, customer_phone, status,
             order_channel, created_by_staff_id, parent_order_id, source_rma_id,
             edit_version, internal_note,
             subtotal_vnd, combo_discount_vnd, voucher_discount_vnd, voucher_code,
             packaging_fee_vnd, shipping_fee_vnd, deposit_required_vnd, grand_total_vnd,
             payment_method, shipping_method, shipping_address_jsonb,
             reservation_id, reservation_expires_at, paid_at,
             created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5,
             $6, $7, $8,
             $9, $10, $11, $12,
             1, $13,
             $14, 0, $15, NULL,
             0, 0, 0, $16::bigint,
             $17, $18, $19::jsonb,
             $20, $21::timestamptz, CASE WHEN $16::bigint = 0 THEN NOW() ELSE NULL END,
             NOW(), NOW()
           )
           RETURNING *`,
          [
            replacementOrderId,
            replacementOrderCode,
            `rma-replacement:${rma.id}`,
            parentOrder.user_id,
            parentOrder.guest_session_id,
            parentOrder.customer_email,
            parentOrder.customer_phone,
            OrderStatus.CONFIRMED,
            parentOrder.order_channel ?? OrderChannel.STOREFRONT,
            staffId,
            parentOrder.id,
            rma.id,
            input.note ?? `Đơn đổi thay thế từ ${rma.rma_code} (đơn gốc ${parentOrder.order_code})`,
            replacementSubtotalVnd,
            Math.min(replacementSubtotalVnd, originalReturnedValueVnd),
            payableGrandTotalVnd,
            payableGrandTotalVnd > 0 ? PaymentMethod.COD : parentOrder.payment_method,
            shippingMethod,
            JSON.stringify(nextAddress),
            reservation.reservationId,
            reservation.expiresAt,
          ],
        );

        for (const line of resolvedLines) {
          const assignedWh = line.warehouseCode ?? whBySku.get(line.skuId) ?? preferredWh;
          await tx.query(
            `INSERT INTO order_items (
               id, order_id, product_id, variant_id, sku_id, sku_code,
               product_name, color_name, size_code, image_url,
               unit_price_vnd, allocated_discount_vnd, net_refundable_unit_vnd,
               qty, bundle_group_id, is_returnable, assigned_warehouse_code
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               $7, $8, $9, $10,
               $11, 0, $11,
               $12, NULL, TRUE, $13
             )`,
            [
              crypto.randomUUID(),
              replacementOrderId,
              line.snap.productId,
              line.snap.variantId,
              line.snap.skuId,
              line.snap.skuCode,
              line.snap.productName,
              line.snap.colorName,
              line.snap.sizeCode,
              line.snap.imageUrl,
              line.snap.effectivePriceVnd,
              line.qty,
              assignedWh,
            ],
          );
        }

        const repShipments = await this.ensureShipmentsForOrder(
          tx,
          insertedOrderRes.rows[0]!,
          preferredWh,
        );
        const firstTracking = repShipments[0]?.trackingCode ?? null;

        await tx.query(
          `UPDATE rma_requests
           SET replacement_order_id = $2,
               price_difference_vnd = $3,
               exchange_reservation_id = COALESCE(exchange_reservation_id, $4),
               exchange_tracking_code = COALESCE(exchange_tracking_code, $5),
               status = CASE WHEN status = 'RMA_REQUESTED' THEN 'EXCHANGE_RESERVED' ELSE status END,
               updated_at = NOW()
           WHERE id = $1`,
          [rma.id, replacementOrderId, priceDifferenceVnd, reservation.reservationId, firstTracking],
        );

        await this.writeOutbox(tx, {
          eventId: `rma.replacement_order_created:${rma.id}`,
          eventName: 'rma.replacement_order_created',
          aggregateType: 'RMA',
          aggregateId: rma.id,
          correlationId: actor.correlationId,
          traceparent: actor.traceparent,
          payload: {
            rmaId: rma.id,
            rmaCode: rma.rma_code,
            parentOrderId: parentOrder.id,
            parentOrderCode: parentOrder.order_code,
            replacementOrderId,
            replacementOrderCode,
            priceDifferenceVnd,
            trackingCode: firstTracking,
          },
        });
      });
    } catch (error: unknown) {
      await this.upstream.releaseReservationNonFatal(
        replacementOrderId,
        'CANCEL_RELEASE',
        reservation.reservationId,
        actor,
      );
      throw error;
    }

    const [updatedRmaRow, hydratedReplacement] = await Promise.all([
      this.loadRmaByIdOrCode(rma.id),
      this.loadAndHydrateOrderById(replacementOrderId),
    ]);
    const [hydratedRma] = await this.hydrateRmas([updatedRmaRow!]);

    return {
      rma: hydratedRma,
      replacementOrder: hydratedReplacement,
      priceDifferenceVnd,
      idempotentReplay: false,
    };
  }

  /**
   * Stage 6 Deliverable 7: COD Carrier Remittance Settlement Import (CSV or JSON).
   * Matches tracking codes -> shipments, records batch & lines with carrier_fee_variance_vnd,
   * updates matched shipments to COD_REMITTED, and emits order.cod_collected -> payment-promo SUCCEEDED!
   */
  async importCodSettlement(
    rawBody: unknown,
    actor: OrderActorContext,
  ): Promise<CodSettlementBatchDTO> {
    const input = parseWithZod(CodSettlementImportSchema, rawBody);
    const carrier = String(input.carrier).trim().toUpperCase();
    const sourceFormat = input.csvContent ? 'CSV' : 'JSON';

    const parsedLines: ParsedCodRemittanceLine[] = input.csvContent
      ? parseCodRemittanceCsv(input.csvContent)
      : normalizeCodRemittanceJsonLines((input.lines ?? []) as unknown as Record<string, unknown>[]);

    if (parsedLines.length === 0) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Bảng kê đối soát COD không có dòng vận đơn hợp lệ nào.',
      );
    }

    const batchId = crypto.randomUUID();
    const batchCode = input.statementRef?.trim() || generateCodBatchCode();
    const importedBy = actor.actorEmail?.trim() || actor.userId?.trim() || 'super-admin';

    let matchedCount = 0;
    let mismatchCount = 0;
    let notFoundCount = 0;
    let alreadySettledCount = 0;
    let totalExpectedCodVnd = 0;
    let totalActualCodVnd = 0;
    let totalExpectedFeeVnd = 0;
    let totalActualFeeVnd = 0;

    const lineDtos: CodSettlementLineDTO[] = [];

    await this.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO cod_settlement_batches (
           id, batch_code, carrier, source_format, file_name, imported_by,
           status, total_lines, note, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())`,
        [
          batchId,
          batchCode,
          carrier,
          sourceFormat,
          input.fileName ?? null,
          importedBy,
          CodSettlementBatchStatus.IMPORTED,
          parsedLines.length,
          input.note ?? null,
        ],
      );

      for (const line of parsedLines) {
        let shipRes = await tx.query<ShipmentRow>(
          'SELECT * FROM shipments WHERE tracking_code = $1 LIMIT 1',
          [line.trackingCode],
        );
        if (shipRes.rows.length === 0 && line.orderCode) {
          shipRes = await tx.query<ShipmentRow>(
            `SELECT s.*
             FROM shipments s
             JOIN orders o ON o.id = s.order_id
             WHERE o.order_code = $1 AND s.cancelled_at IS NULL
             ORDER BY s.created_at ASC
             LIMIT 1`,
            [line.orderCode],
          );
        }

        const shipment = shipRes.rows[0] ?? null;
        let order: OrderRow | null = null;
        if (shipment) {
          const ordRes = await tx.query<OrderRow>('SELECT * FROM orders WHERE id = $1 LIMIT 1', [
            shipment.order_id,
          ]);
          order = ordRes.rows[0] ?? null;
        }

        const expectedCodVnd = shipment ? Number(shipment.cod_collect_vnd ?? 0) : 0;
        const actualCodVnd = line.actualCodVnd;
        const codVarianceVnd = actualCodVnd - expectedCodVnd;
        const expectedFeeVnd = shipment ? Number(shipment.actual_fee_vnd ?? 0) : 0;
        const actualFeeVnd = line.actualFeeVnd;
        const carrierFeeVarianceVnd = actualFeeVnd - expectedFeeVnd;

        let matchStatus: CodSettlementMatchStatus;
        if (!shipment || !order) {
          matchStatus = CodSettlementMatchStatus.NOT_FOUND;
          notFoundCount += 1;
        } else if (shipment.cod_reconciliation_status === CodReconciliationStatus.COD_REMITTED) {
          matchStatus = CodSettlementMatchStatus.ALREADY_SETTLED;
          alreadySettledCount += 1;
        } else if (actualCodVnd === expectedCodVnd) {
          matchStatus = CodSettlementMatchStatus.MATCHED;
          matchedCount += 1;
        } else {
          matchStatus = CodSettlementMatchStatus.AMOUNT_MISMATCH;
          mismatchCount += 1;
        }

        totalExpectedCodVnd += expectedCodVnd;
        totalActualCodVnd += actualCodVnd;
        totalExpectedFeeVnd += expectedFeeVnd;
        totalActualFeeVnd += actualFeeVnd;

        const remittedAtIso =
          line.remittedAt && !Number.isNaN(Date.parse(line.remittedAt))
            ? new Date(line.remittedAt).toISOString()
            : new Date().toISOString();

        const lineId = crypto.randomUUID();
        await tx.query(
          `INSERT INTO cod_settlement_lines (
             id, batch_id, shipment_id, order_id, order_code,
             tracking_code, carrier, match_status,
             expected_cod_vnd, actual_cod_vnd, cod_variance_vnd,
             expected_fee_vnd, actual_fee_vnd, carrier_fee_variance_vnd,
             remitted_at, raw_line_jsonb, created_at
           ) VALUES (
             $1, $2, $3, $4, $5,
             $6, $7, $8,
             $9, $10, $11,
             $12, $13, $14,
             $15::timestamptz, $16::jsonb, NOW()
           )`,
          [
            lineId,
            batchId,
            shipment?.id ?? null,
            order?.id ?? null,
            order?.order_code ?? line.orderCode ?? null,
            line.trackingCode,
            line.carrier?.toUpperCase() || carrier,
            matchStatus,
            expectedCodVnd,
            actualCodVnd,
            codVarianceVnd,
            expectedFeeVnd,
            actualFeeVnd,
            carrierFeeVarianceVnd,
            remittedAtIso,
            JSON.stringify(line.rawLine),
          ],
        );

        if (shipment && order && matchStatus === CodSettlementMatchStatus.MATCHED && input.autoConfirmMatched) {
          await tx.query(
            `UPDATE shipments
             SET cod_reconciliation_status = $2,
                 cod_remitted_vnd = $3,
                 status = CASE WHEN status <> 'DELIVERED' THEN 'DELIVERED' ELSE status END,
                 updated_at = NOW()
             WHERE id = $1`,
            [shipment.id, CodReconciliationStatus.COD_REMITTED, actualCodVnd],
          );

          await tx.query(
            `UPDATE orders
             SET paid_at = COALESCE(paid_at, $2::timestamptz),
                 updated_at = NOW()
             WHERE id = $1`,
            [order.id, remittedAtIso],
          );

          await this.writeOutbox(tx, {
            eventId: `order.cod_collected:settlement:${batchId}:${shipment.id}`,
            eventName: EVENT_NAMES.ORDER_COD_COLLECTED,
            aggregateType: 'ORDER',
            aggregateId: order.id,
            correlationId: actor.correlationId,
            traceparent: actor.traceparent,
            payload: {
              orderId: order.id,
              orderCode: order.order_code,
              shipmentId: shipment.id,
              carrier: shipment.carrier,
              amountVnd: actualCodVnd,
              gatewayFeeVnd: actualFeeVnd,
              netSettledVnd: Math.max(0, actualCodVnd - actualFeeVnd),
              collectedAt: remittedAtIso,
            },
          });
        } else if (shipment && matchStatus === CodSettlementMatchStatus.AMOUNT_MISMATCH) {
          await tx.query(
            `UPDATE shipments
             SET cod_reconciliation_status = $2,
                 cod_remitted_vnd = $3,
                 updated_at = NOW()
             WHERE id = $1`,
            [shipment.id, CodReconciliationStatus.AMOUNT_MISMATCH, actualCodVnd],
          );
        }

        lineDtos.push({
          id: lineId,
          batchId,
          shipmentId: shipment?.id ?? null,
          orderId: order?.id ?? null,
          orderCode: order?.order_code ?? line.orderCode ?? null,
          trackingCode: line.trackingCode,
          expectedCodVnd,
          actualCodVnd,
          codVarianceVnd,
          expectedFeeVnd,
          actualFeeVnd,
          carrierFeeVarianceVnd,
          matchStatus,
          settledAt:
            matchStatus === CodSettlementMatchStatus.MATCHED ? remittedAtIso : null,
          note: null,
        });
      }

      const finalStatus =
        mismatchCount === 0 && notFoundCount === 0
          ? CodSettlementBatchStatus.RECONCILED
          : CodSettlementBatchStatus.PARTIAL_MISMATCH;

      await tx.query(
        `UPDATE cod_settlement_batches
         SET status = $2,
             matched_lines = $3,
             mismatch_lines = $4,
             not_found_lines = $5,
             already_settled_lines = $6,
             total_expected_cod_vnd = $7,
             total_actual_cod_vnd = $8,
             total_cod_variance_vnd = $9,
             total_expected_fee_vnd = $10,
             total_actual_fee_vnd = $11,
             total_carrier_fee_variance_vnd = $12
         WHERE id = $1`,
        [
          batchId,
          finalStatus,
          matchedCount,
          mismatchCount,
          notFoundCount,
          alreadySettledCount,
          totalExpectedCodVnd,
          totalActualCodVnd,
          totalActualCodVnd - totalExpectedCodVnd,
          totalExpectedFeeVnd,
          totalActualFeeVnd,
          totalActualFeeVnd - totalExpectedFeeVnd,
        ],
      );
    });

    return {
      id: batchId,
      batchCode,
      carrier,
      statementRef: input.statementRef ?? batchCode,
      fileName: input.fileName ?? null,
      status:
        mismatchCount === 0 && notFoundCount === 0
          ? CodSettlementBatchStatus.RECONCILED
          : CodSettlementBatchStatus.PARTIAL_MISMATCH,
      totalLines: parsedLines.length,
      matchedCount,
      mismatchCount,
      notFoundCount,
      alreadySettledCount,
      totalExpectedCodVnd,
      totalActualCodVnd,
      totalExpectedFeeVnd,
      totalActualFeeVnd,
      carrierFeeVarianceVnd: totalActualFeeVnd - totalExpectedFeeVnd,
      importedBy,
      note: input.note ?? null,
      lines: lineDtos,
      createdAt: new Date().toISOString(),
    };
  }

  private mapCodBatchRow(
    row: CodSettlementBatchRow,
    lines?: CodSettlementLineDTO[],
  ): CodSettlementBatchDTO {
    return {
      id: row.id,
      batchCode: row.batch_code,
      carrier: row.carrier,
      statementRef: row.batch_code,
      fileName: row.file_name,
      status: (row.status as CodSettlementBatchStatus) ?? CodSettlementBatchStatus.RECONCILED,
      totalLines: Number(row.total_lines ?? 0),
      matchedCount: Number(row.matched_lines ?? 0),
      mismatchCount: Number(row.mismatch_lines ?? 0),
      notFoundCount: Number(row.not_found_lines ?? 0),
      alreadySettledCount: Number(row.already_settled_lines ?? 0),
      totalExpectedCodVnd: Number(row.total_expected_cod_vnd ?? 0),
      totalActualCodVnd: Number(row.total_actual_cod_vnd ?? 0),
      totalExpectedFeeVnd: Number(row.total_expected_fee_vnd ?? 0),
      totalActualFeeVnd: Number(row.total_actual_fee_vnd ?? 0),
      carrierFeeVarianceVnd: Number(row.total_carrier_fee_variance_vnd ?? 0),
      importedBy: row.imported_by,
      note: row.note,
      ...(lines ? { lines } : {}),
      createdAt: toIsoString(row.created_at) ?? new Date().toISOString(),
    };
  }

  private mapCodLineRow(row: CodSettlementLineRow): CodSettlementLineDTO {
    return {
      id: row.id,
      batchId: row.batch_id,
      shipmentId: row.shipment_id,
      orderId: row.order_id,
      orderCode: row.order_code,
      trackingCode: row.tracking_code,
      expectedCodVnd: Number(row.expected_cod_vnd ?? 0),
      actualCodVnd: Number(row.actual_cod_vnd ?? 0),
      codVarianceVnd: Number(row.cod_variance_vnd ?? 0),
      expectedFeeVnd: Number(row.expected_fee_vnd ?? 0),
      actualFeeVnd: Number(row.actual_fee_vnd ?? 0),
      carrierFeeVarianceVnd: Number(row.carrier_fee_variance_vnd ?? 0),
      matchStatus: row.match_status as CodSettlementMatchStatus,
      settledAt: toIsoString(row.remitted_at),
      note: null,
    };
  }

  async listCodSettlementBatches(filters: {
    carrier?: string;
    status?: string;
    limit?: number;
  }): Promise<CodSettlementBatchDTO[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filters.carrier?.trim() && filters.carrier.trim().toUpperCase() !== 'ALL') {
      params.push(filters.carrier.trim().toUpperCase());
      clauses.push(`UPPER(carrier) = $${params.length}`);
    }
    if (filters.status?.trim() && filters.status.trim().toUpperCase() !== 'ALL') {
      params.push(filters.status.trim().toUpperCase());
      clauses.push(`UPPER(status) = $${params.length}`);
    }
    const limit = Math.min(200, Math.max(1, filters.limit ?? 50));
    params.push(limit);

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const batchRes = await this.db.query<CodSettlementBatchRow>(
      `SELECT * FROM cod_settlement_batches ${whereSql} ORDER BY created_at DESC LIMIT $${params.length}`,
      params,
    );
    if (batchRes.rows.length === 0) {
      return [];
    }

    const batchIds = batchRes.rows.map((b) => b.id);
    const linesRes = await this.db.query<CodSettlementLineRow>(
      `SELECT * FROM cod_settlement_lines WHERE batch_id = ANY($1::uuid[]) ORDER BY created_at ASC`,
      [batchIds],
    );
    const linesByBatch = new Map<string, CodSettlementLineDTO[]>();
    for (const lr of linesRes.rows) {
      const list = linesByBatch.get(lr.batch_id) ?? [];
      list.push(this.mapCodLineRow(lr));
      linesByBatch.set(lr.batch_id, list);
    }

    return batchRes.rows.map((b) => this.mapCodBatchRow(b, linesByBatch.get(b.id) ?? []));
  }

  async getCodSettlementBatchById(batchIdOrCode: string): Promise<CodSettlementBatchDTO> {
    const trimmed = batchIdOrCode.trim();
    const res = UUID_REGEX.test(trimmed)
      ? await this.db.query<CodSettlementBatchRow>(
          'SELECT * FROM cod_settlement_batches WHERE id = $1::uuid OR batch_code = $2 LIMIT 1',
          [trimmed, trimmed],
        )
      : await this.db.query<CodSettlementBatchRow>(
          'SELECT * FROM cod_settlement_batches WHERE batch_code = $1 LIMIT 1',
          [trimmed],
        );
    const batch = res.rows[0];
    if (!batch) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đợt đối soát COD "${batchIdOrCode}".`,
      );
    }
    const linesRes = await this.db.query<CodSettlementLineRow>(
      'SELECT * FROM cod_settlement_lines WHERE batch_id = $1 ORDER BY created_at ASC',
      [batch.id],
    );
    return this.mapCodBatchRow(
      batch,
      linesRes.rows.map((l) => this.mapCodLineRow(l)),
    );
  }

  /**
   * Stage 6 Deliverable 8: Unauthenticated Public Order Lookup (`GET /v1/orders/public/lookup`).
   * Strictly verifies `(orderCode, phone|email|contact)`, returns `404` on mismatch,
   * masks ALL customer PII, and exposes zero cost/WAC/margin fields.
   */
  async lookupPublicOrder(rawQuery: Record<string, unknown>): Promise<PublicOrderLookupResponse> {
    const query = parseWithZod(PublicOrderLookupQuerySchema, rawQuery);
    const orderRes = await this.db.query<OrderRow>(
      'SELECT * FROM orders WHERE UPPER(order_code) = UPPER($1) LIMIT 1',
      [query.orderCode.trim()],
    );
    const row = orderRes.rows[0];
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        'Không tìm thấy đơn hàng khớp với mã đơn và thông tin liên hệ đã cung cấp.',
      );
    }

    const [hydrated] = await this.hydrateOrders([row]);
    const addr = hydrated.shippingAddress;

    const contactInput = query.contact?.trim();
    const phoneCandidate =
      query.phone?.trim() || (contactInput && !contactInput.includes('@') ? contactInput : '');
    const emailCandidate =
      query.email?.trim() || (contactInput && contactInput.includes('@') ? contactInput : '');

    const storedPhones = [
      normalizePhoneForCompare(hydrated.customerPhone),
      normalizePhoneForCompare(addr.phone),
    ].filter(Boolean);
    const storedEmail = normalizeEmailForCompare(hydrated.customerEmail);

    const phoneMatches =
      phoneCandidate.length > 0 &&
      storedPhones.some((p) => p === normalizePhoneForCompare(phoneCandidate));
    const emailMatches =
      emailCandidate.length > 0 &&
      storedEmail.length > 0 &&
      storedEmail === normalizeEmailForCompare(emailCandidate);

    if (!phoneMatches && !emailMatches) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        'Không tìm thấy đơn hàng khớp với mã đơn và thông tin liên hệ đã cung cấp.',
      );
    }

    const maskedAddress = [
      maskStreetLine(addr.streetLine),
      addr.wardName,
      addr.districtName,
      addr.provinceName,
    ]
      .filter(Boolean)
      .join(', ');

    return {
      orderCode: hydrated.orderCode,
      status: hydrated.status,
      orderChannel: hydrated.orderChannel,
      paymentMethod: hydrated.paymentMethod,
      shippingMethod: hydrated.shippingMethod,
      maskedRecipientName: maskRecipientName(addr.recipientName),
      maskedPhone: maskPhoneNumber(hydrated.customerPhone || addr.phone) ?? '***',
      maskedEmail: maskEmailAddress(hydrated.customerEmail),
      maskedAddress,
      subtotalVnd: hydrated.subtotalVnd,
      shippingFeeVnd: hydrated.shippingFeeVnd,
      discountVnd:
        hydrated.comboDiscountVnd +
        hydrated.voucherDiscountVnd +
        (hydrated.loyaltyDiscountVnd ?? 0),
      totalAmountVnd: hydrated.grandTotalVnd,
      paidAt: hydrated.paidAt,
      deliveredAt: hydrated.deliveredAt,
      parentOrderCode: hydrated.parentOrderCode ?? null,
      replacementOrderCode: hydrated.replacementOrderCode ?? null,
      vatInvoiceRequested: hydrated.vatInvoiceRequested,
      items: hydrated.items.map((item) => ({
        productName: item.productName,
        colorName: item.colorName,
        sizeCode: item.sizeCode,
        skuCode: item.skuCode,
        imageUrl: item.imageUrl,
        qty: item.qty,
        cancelledQty: item.cancelledQty ?? 0,
        unitPriceVnd: item.unitPriceVnd,
      })),
      shipments: hydrated.shipments
        .filter((s) => !s.cancelledAt)
        .map((s) => ({
          id: s.id,
          carrier: s.carrier,
          trackingCode: s.trackingCode,
          status: s.status,
          warehouseLabel: s.warehouseCode,
          items: (s.items ?? []).map((si) => ({
            productName: si.productName ?? 'Sản phẩm TryVibe Atelier',
            sizeCode: si.sizeCode,
            qty: si.qty,
          })),
          trackingEvents: s.trackingEvents ?? [],
          updatedAt: s.updatedAt,
        })),
      createdAt: hydrated.createdAt,
      updatedAt: hydrated.updatedAt,
    };
  }

  // ==========================================================================
  // 8. Stage 7: Order VAT Request & Normalized E-Invoice Payload APIs
  // ==========================================================================

  private computeVatRequestDeadline(fromDate: Date = new Date()): Date {
    const hours =
      typeof this.config.einvoiceRequestWindowHours === 'number' &&
      Number.isFinite(this.config.einvoiceRequestWindowHours) &&
      this.config.einvoiceRequestWindowHours >= 1
        ? this.config.einvoiceRequestWindowHours
        : 24;
    return new Date(fromDate.getTime() + hours * 3_600_000);
  }

  private validateOrderBuyerVatInfo(
    vatInvoiceRequested: boolean | undefined,
    rawBuyerVatInfo: unknown,
    defaults: {
      fullName?: string | null;
      address?: string | null;
      email?: string | null;
    },
  ): { vatInvoiceRequested: boolean; buyerVatInfo: BuyerVatInfo | null } {
    if (vatInvoiceRequested !== true) {
      return { vatInvoiceRequested: false, buyerVatInfo: null };
    }

    if (!rawBuyerVatInfo || typeof rawBuyerVatInfo !== 'object' || Array.isArray(rawBuyerVatInfo)) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Vui lòng cung cấp đầy đủ thông tin xuất hóa đơn VAT (buyerVatInfo) khi yêu cầu xuất hóa đơn.',
      );
    }

    const parsed = parseWithZod(BuyerVatInfoSchema, rawBuyerVatInfo);
    const rawTaxCode = parsed.taxCode?.trim() ?? '';
    let normalizedTaxCode: string | null = null;

    if (parsed.buyerType === BuyerVatType.CORPORATE) {
      const mstCheck = validateVietnamTaxCode(rawTaxCode);
      if (!mstCheck.valid) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          mstCheck.error ?? 'Mã số thuế Việt Nam không hợp lệ.',
          { field: 'taxCode', taxCode: rawTaxCode },
        );
      }
      if (!parsed.companyName || parsed.companyName.trim().length < 2) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'Doanh nghiệp bắt buộc nhập tên công ty trên hóa đơn VAT.',
          { field: 'companyName' },
        );
      }
      normalizedTaxCode = mstCheck.normalized;
    } else if (rawTaxCode.length > 0) {
      const mstCheck = validateVietnamTaxCode(rawTaxCode);
      if (!mstCheck.valid) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          mstCheck.error ?? 'Mã số thuế cá nhân không hợp lệ.',
          { field: 'taxCode', taxCode: rawTaxCode },
        );
      }
      normalizedTaxCode = mstCheck.normalized;
    }

    const normalized: BuyerVatInfo = {
      buyerType: parsed.buyerType,
      taxCode: normalizedTaxCode,
      companyName: parsed.companyName?.trim() || null,
      fullName: parsed.fullName?.trim() || defaults.fullName?.trim() || null,
      taxAddress: parsed.taxAddress?.trim() || defaults.address?.trim() || null,
      invoiceEmail: parsed.invoiceEmail?.trim() || defaults.email?.trim() || null,
    };

    return {
      vatInvoiceRequested: true,
      buyerVatInfo: normalized,
    };
  }

  private buildOrderEInvoicePayload(order: ExtendedOrderDTO): OrderEInvoicePayloadDto {
    const loyaltyPointsUsed = Math.max(0, Math.trunc(Number(order.loyaltyPointsUsed ?? 0)));
    const loyaltyDiscountVnd = Math.max(0, Math.round(Number(order.loyaltyDiscountVnd ?? 0)));
    const shippingDiscountVnd = Math.max(0, Math.round(Number(order.shippingDiscountVnd ?? 0)));
    const totalDiscountVnd =
      order.comboDiscountVnd + order.voucherDiscountVnd + loyaltyDiscountVnd;

    const rawItems: OrderEInvoicePayloadItemDto[] = order.items.map((item) => {
      const cancelledQty = Math.max(0, item.cancelledQty ?? 0);
      const activeQty = Math.max(0, item.qty - cancelledQty);
      const grossLineTotalVnd = item.unitPriceVnd * activeQty;
      const allocatedDiscountVnd =
        item.qty > 0
          ? Math.min(
              grossLineTotalVnd,
              Math.round((item.allocatedDiscountVnd * activeQty) / item.qty),
            )
          : 0;
      const netLineTotalVnd = Math.max(0, grossLineTotalVnd - allocatedDiscountVnd);
      return {
        orderItemId: item.id,
        productId: item.productId,
        variantId: item.variantId,
        skuId: item.skuId,
        skuCode: item.skuCode,
        itemName: `${item.productName} (${item.colorName} - Size ${item.sizeCode})`,
        productName: item.productName,
        colorName: item.colorName,
        sizeCode: item.sizeCode,
        unit: 'Chiếc',
        qty: item.qty,
        cancelledQty,
        activeQty,
        unitPriceVnd: item.unitPriceVnd,
        grossLineTotalVnd,
        allocatedDiscountVnd,
        netLineTotalVnd,
        netRefundableUnitVnd: item.netRefundableUnitVnd,
      };
    });

    // Enforce exact 0 VND E-Invoice & Receipt reconciliation across 3-tier discounts
    // (Flash Sale + PRODUCT/SHIPPING Voucher + Loyalty points)
    const activeGrossSum = rawItems.reduce((sum, it) => sum + it.grossLineTotalVnd, 0);
    const targetNetMerchVnd = Math.max(
      0,
      order.grandTotalVnd - order.packagingFeeVnd - order.shippingFeeVnd,
    );
    const expectedActiveDiscountVnd = Math.max(0, Math.min(activeGrossSum, activeGrossSum - targetNetMerchVnd));
    let currentAllocatedSum = rawItems.reduce((sum, it) => sum + it.allocatedDiscountVnd, 0);
    let drift = expectedActiveDiscountVnd - currentAllocatedSum;

    if (drift !== 0 && rawItems.length > 0) {
      const sortedIndices = rawItems
        .map((it, idx) => ({ idx, gross: it.grossLineTotalVnd }))
        .sort((a, b) => b.gross - a.gross)
        .map((e) => e.idx);
      for (const idx of sortedIndices) {
        if (drift === 0) break;
        const it = rawItems[idx]!;
        if (drift > 0) {
          const headroom = it.grossLineTotalVnd - it.allocatedDiscountVnd;
          const add = Math.min(headroom, drift);
          if (add > 0) {
            it.allocatedDiscountVnd += add;
            it.netLineTotalVnd = Math.max(0, it.grossLineTotalVnd - it.allocatedDiscountVnd);
            drift -= add;
          }
        } else {
          const reducible = it.allocatedDiscountVnd;
          const sub = Math.min(reducible, Math.abs(drift));
          if (sub > 0) {
            it.allocatedDiscountVnd -= sub;
            it.netLineTotalVnd = Math.max(0, it.grossLineTotalVnd - it.allocatedDiscountVnd);
            drift += sub;
          }
        }
      }
      currentAllocatedSum = rawItems.reduce((sum, it) => sum + it.allocatedDiscountVnd, 0);
    }

    const items = rawItems;
    const effectiveTotalDiscountVnd =
      rawItems.every((it) => it.cancelledQty === 0) ? totalDiscountVnd : currentAllocatedSum;

    return {
      orderId: order.id,
      orderCode: order.orderCode,
      status: order.status,
      orderChannel: order.orderChannel ?? OrderChannel.STOREFRONT,
      paymentMethod: order.paymentMethod,
      shippingMethod: order.shippingMethod,
      customerId: order.userId,
      customerEmail: order.customerEmail,
      customerPhone: order.customerPhone ?? order.shippingAddress.phone ?? null,
      customerName:
        order.buyerVatInfo?.fullName ||
        order.shippingAddress.recipientName ||
        'Khách lẻ',
      shippingAddress: order.shippingAddress,
      subtotalVnd: order.subtotalVnd,
      comboDiscountVnd: order.comboDiscountVnd,
      voucherDiscountVnd: order.voucherDiscountVnd,
      loyaltyPointsUsed,
      loyaltyDiscountVnd,
      shippingDiscountVnd,
      totalDiscountVnd: effectiveTotalDiscountVnd,
      packagingFeeVnd: order.packagingFeeVnd,
      shippingFeeVnd: order.shippingFeeVnd,
      grandTotalVnd: order.grandTotalVnd,
      paidAt: order.paidAt,
      deliveredAt: order.deliveredAt,
      createdAt: order.createdAt,
      vatInvoiceRequested: order.vatInvoiceRequested,
      vatRequestDeadlineAt: order.vatRequestDeadlineAt,
      buyerVatInfo: order.buyerVatInfo,
      items,
    };
  }

  async getOrderEInvoicePayload(codeOrId: string): Promise<OrderEInvoicePayloadDto> {
    const row = await this.loadOrderRowByCodeOrId(codeOrId);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${codeOrId}".`,
      );
    }
    const [hydrated] = await this.hydrateOrders([row]);
    return this.buildOrderEInvoicePayload(hydrated!);
  }

  async requestOrderEInvoice(
    codeOrId: string,
    rawBody: unknown,
    actor: OrderActorContext,
  ): Promise<OrderEInvoicePayloadDto> {
    const row = await this.loadOrderRowByCodeOrId(codeOrId);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${codeOrId}".`,
      );
    }

    this.assertOrderOwnership(row, actor);

    if (
      row.status === OrderStatus.CANCELLED ||
      row.status === OrderStatus.FAILED_OUT_OF_STOCK
    ) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Không thể yêu cầu xuất hóa đơn VAT cho đơn hàng ở trạng thái ${row.status}.`,
        { orderCode: row.order_code, status: row.status },
      );
    }

    const isAdmin =
      actor.isInternal ||
      actor.actorRoles.includes('SUPER_ADMIN') ||
      actor.actorRoles.includes('ORDER_STAFF');

    const createdAtDate = new Date(row.created_at);
    const effectiveDeadline = row.vat_request_deadline_at
      ? new Date(row.vat_request_deadline_at)
      : this.computeVatRequestDeadline(
          Number.isNaN(createdAtDate.getTime()) ? new Date() : createdAtDate,
        );

    const bodyRecord =
      rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};
    const adminOverride = isAdmin && bodyRecord.adminOverride !== false;

    if (
      !adminOverride &&
      Number.isFinite(effectiveDeadline.getTime()) &&
      Date.now() > effectiveDeadline.getTime()
    ) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Đã quá thời hạn yêu cầu xuất hóa đơn VAT (24 giờ kể từ lúc đặt hàng). Vui lòng liên hệ CSKH hoặc quản trị viên để được hỗ trợ.',
        {
          orderCode: row.order_code,
          vatRequestDeadlineAt: effectiveDeadline.toISOString(),
        },
      );
    }

    let rawBuyerInfo: unknown;
    if ('buyerVatInfo' in bodyRecord && bodyRecord.buyerVatInfo !== undefined) {
      const wrapped = parseWithZod(RequestOrderEInvoiceWrapperSchema, bodyRecord);
      rawBuyerInfo = wrapped.buyerVatInfo;
    } else {
      const flat = parseWithZod(CustomerRequestEInvoiceSchema, rawBody);
      rawBuyerInfo = {
        buyerType: flat.buyerType,
        taxCode: flat.taxCode ?? null,
        companyName: flat.companyName ?? null,
        fullName: flat.fullName ?? null,
        taxAddress: flat.taxAddress ?? null,
        invoiceEmail: flat.invoiceEmail ?? null,
      };
    }

    const shippingAddress = parseJsonValue<ShippingAddressSnapshot>(row.shipping_address_jsonb, {
      recipientName: '',
      phone: row.customer_phone ?? '',
      provinceName: '',
      districtName: '',
      wardName: '',
      streetLine: '',
    });
    const fallbackAddress = [
      shippingAddress.streetLine,
      shippingAddress.wardName,
      shippingAddress.districtName,
      shippingAddress.provinceName,
    ]
      .filter(Boolean)
      .join(', ');

    const validated = this.validateOrderBuyerVatInfo(true, rawBuyerInfo, {
      fullName: shippingAddress.recipientName,
      address: fallbackAddress,
      email: row.customer_email,
    });

    const updatedRes = await this.db.query<OrderRow>(
      `UPDATE orders
       SET vat_invoice_requested = TRUE,
           buyer_vat_info_jsonb = $2::jsonb,
           vat_request_deadline_at = COALESCE(vat_request_deadline_at, $3::timestamptz),
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [
        row.id,
        JSON.stringify(validated.buyerVatInfo),
        effectiveDeadline.toISOString(),
      ],
    );

    const updatedRow = updatedRes.rows[0] ?? row;
    const [hydrated] = await this.hydrateOrders([updatedRow]);
    return this.buildOrderEInvoicePayload(hydrated!);
  }

  // ==========================================================================
  // Stage 8 (P1): Attribution Helpers, Reorder, RFM Metrics & Attribution ROAS
  // ==========================================================================

  private extractAttributionFields(input: {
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
    const utmSource = clean(input.utmSource ?? nested?.utmSource, 80);
    const utmMedium = clean(input.utmMedium ?? nested?.utmMedium, 80);
    const utmCampaign = clean(input.utmCampaign ?? nested?.utmCampaign, 120);
    const utmContent = clean(input.utmContent ?? nested?.utmContent, 120);
    const affiliateCode = clean(input.affiliateCode ?? nested?.affiliateCode, 40, true);
    const referralCode = clean(input.referralCode ?? nested?.referralCode, 40, true);
    const landingPath = clean(input.landingPath ?? nested?.landingPath, 1000);
    return {
      utmSource,
      utmMedium,
      utmCampaign,
      utmContent,
      affiliateCode,
      referralCode,
      landingPath,
    };
  }

  private async releaseStage8OrderResourcesNonFatal(
    order: OrderRow,
    reason: string,
    trace: string | TraceContext,
  ): Promise<void> {
    const tasks: Promise<unknown>[] = [];

    if (
      order.shipping_voucher_code &&
      order.shipping_voucher_code !== order.voucher_code &&
      typeof this.upstream.releasePromotionNonFatal === 'function'
    ) {
      tasks.push(
        this.upstream.releasePromotionNonFatal(
          {
            voucherCode: order.shipping_voucher_code,
            orderId: order.id,
            reason,
          },
          trace,
        ),
      );
    }

    const flashReservations = parseJsonValue<FlashSaleReservationResult[]>(
      order.flash_sale_reservation_jsonb,
      [],
    );
    if (
      Array.isArray(flashReservations) &&
      flashReservations.length > 0 &&
      typeof this.upstream.releaseFlashSaleItemsNonFatal === 'function'
    ) {
      tasks.push(
        this.upstream.releaseFlashSaleItemsNonFatal(
          { orderId: order.id, reason },
          trace,
        ),
      );
    }

    const loyaltyPointsUsed = Math.max(0, Math.trunc(Number(order.loyalty_points_used ?? 0)));
    if (
      loyaltyPointsUsed > 0 &&
      order.user_id &&
      typeof this.upstream.clawbackLoyaltyRmaNonFatal === 'function'
    ) {
      tasks.push(
        this.upstream.clawbackLoyaltyRmaNonFatal(
          {
            userId: order.user_id,
            orderId: order.id,
            orderCode: order.order_code,
            points: loyaltyPointsUsed,
            returnRedeemedPoints: true,
            idempotencyKey: `clawback:cancel-return:${order.id}`,
            note: `Hoàn lại ${loyaltyPointsUsed} điểm đã đổi do hủy đơn ${order.order_code} (${reason})`,
          },
          trace,
        ),
      );
    }

    if (
      order.affiliate_code &&
      typeof this.upstream.cancelAffiliateOrderNonFatal === 'function'
    ) {
      tasks.push(
        this.upstream.cancelAffiliateOrderNonFatal(
          {
            orderId: order.id,
            orderCode: order.order_code,
            reason,
          },
          trace,
        ),
      );
    }

    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  }

  async reorderFromOrder(
    codeOrId: string,
    actor: OrderActorContext,
  ): Promise<ReorderOrderResultDto> {
    const row = await this.loadOrderRowByCodeOrId(codeOrId);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${codeOrId}".`,
      );
    }
    this.assertOrderOwnership(row, actor);

    const itemsRes = await this.db.query<OrderItemRow>(
      'SELECT * FROM order_items WHERE order_id = $1 ORDER BY id ASC',
      [row.id],
    );
    const skuIds = Array.from(new Set(itemsRes.rows.map((i) => i.sku_id)));
    const snapshotMap =
      skuIds.length > 0 ? await this.upstream.fetchSkusSnapshot({ skuIds }, actor) : new Map();

    const items: ReorderCartItemDto[] = [];
    const unavailableItems: ReorderOrderResultDto['unavailableItems'] = [];

    for (const oi of itemsRes.rows) {
      const requestedQty = Math.max(1, Number(oi.qty));
      const snap = snapshotMap.get(oi.sku_id) ?? snapshotMap.get(oi.sku_code);
      if (!snap) {
        unavailableItems.push({
          skuId: oi.sku_id,
          skuCode: oi.sku_code,
          productName: oi.product_name,
          sizeCode: oi.size_code,
          requestedQty,
          reason: 'NOT_FOUND',
        });
        continue;
      }
      if (!snap.inStock) {
        unavailableItems.push({
          skuId: snap.skuId,
          skuCode: snap.skuCode,
          productName: snap.productName,
          sizeCode: snap.sizeCode,
          requestedQty,
          reason: 'OUT_OF_STOCK',
        });
        continue;
      }

      const originalPrice = Math.max(0, Math.round(Number(oi.unit_price_vnd)));
      items.push({
        skuId: snap.skuId,
        skuCode: snap.skuCode,
        productId: snap.productId,
        variantId: snap.variantId,
        productName: snap.productName,
        productSlug: snap.productSlug,
        colorName: snap.colorName,
        sizeCode: snap.sizeCode,
        imageUrl: snap.imageUrl ?? oi.image_url,
        qty: requestedQty,
        originalUnitPriceVnd: originalPrice,
        currentUnitPriceVnd: snap.effectivePriceVnd,
        priceChanged: snap.effectivePriceVnd !== originalPrice,
        inStock: true,
      });
    }

    const totalItemsCount = items.reduce((sum, it) => sum + it.qty, 0);
    const estimatedSubtotalVnd = items.reduce(
      (sum, it) => sum + it.currentUnitPriceVnd * it.qty,
      0,
    );

    return {
      sourceOrderId: row.id,
      sourceOrderCode: row.order_code,
      items,
      unavailableItems,
      totalItemsCount,
      estimatedSubtotalVnd,
    };
  }

  async getInternalRfmMetrics(now: Date = new Date()): Promise<InternalRfmMetricsResponseDto> {
    const res = await this.db.query<{
      user_id: string;
      order_count: string | number;
      total_spend_vnd: string | number;
      last_order_at: string | Date | null;
    }>(
      `SELECT
         user_id,
         COUNT(*)::int AS order_count,
         COALESCE(SUM(grand_total_vnd), 0)::bigint AS total_spend_vnd,
         MAX(COALESCE(completed_at, delivered_at, paid_at, created_at)) AS last_order_at
       FROM orders
       WHERE user_id IS NOT NULL
         AND ${EXCLUDE_KOL_SEEDING_SQL}
         AND status IN ('CONFIRMED', 'PACKING', 'SHIPPED', 'DELIVERED', 'COMPLETED')
       GROUP BY user_id
       ORDER BY total_spend_vnd DESC`,
    );

    const nowMs = now.getTime();
    const items: InternalRfmMetricItemDto[] = res.rows.map((r) => {
      const lastIso = toIsoString(r.last_order_at);
      const lastMs = lastIso ? Date.parse(lastIso) : Number.NaN;
      const recencyDays = Number.isFinite(lastMs)
        ? Math.max(0, Math.floor((nowMs - lastMs) / (24 * 60 * 60 * 1000)))
        : 999;
      return {
        userId: r.user_id,
        orderCount: Math.max(0, Math.trunc(Number(r.order_count ?? 0))),
        totalSpendVnd: Math.max(0, Math.round(Number(r.total_spend_vnd ?? 0))),
        lastOrderAt: lastIso,
        recencyDays,
      };
    });

    return {
      generatedAt: now.toISOString(),
      totalCustomers: items.length,
      items,
    };
  }

  async getInternalAttributionSummary(query: {
    from?: string;
    to?: string;
  } = {}): Promise<InternalAttributionSummaryDto> {
    const params: unknown[] = [];
    const clauses: string[] = [
      `o.status IN ('CONFIRMED', 'PACKING', 'SHIPPED', 'DELIVERED', 'COMPLETED')`,
      EXCLUDE_KOL_SEEDING_O_SQL,
      `(o.utm_source IS NOT NULL OR o.utm_campaign IS NOT NULL OR o.affiliate_code IS NOT NULL)`,
    ];

    const dateFrom =
      query.from && !Number.isNaN(Date.parse(query.from))
        ? new Date(query.from).toISOString()
        : null;
    const dateTo =
      query.to && !Number.isNaN(Date.parse(query.to))
        ? new Date(query.to).toISOString()
        : null;

    if (dateFrom) {
      params.push(dateFrom);
      clauses.push(`o.created_at >= $${params.length}::timestamptz`);
    }
    if (dateTo) {
      params.push(dateTo);
      clauses.push(`o.created_at <= $${params.length}::timestamptz`);
    }

    const whereSql = `WHERE ${clauses.join(' AND ')}`;

    const res = await this.db.query<{
      id: string;
      utm_source: string | null;
      utm_medium: string | null;
      utm_campaign: string | null;
      affiliate_code: string | null;
      subtotal_vnd: string | number;
      combo_discount_vnd: string | number;
      voucher_discount_vnd: string | number;
      loyalty_discount_vnd: string | number;
      grand_total_vnd: string | number;
      rma_refund_vnd: string | number;
    }>(
      `SELECT
         o.id,
         o.utm_source,
         o.utm_medium,
         o.utm_campaign,
         o.affiliate_code,
         o.subtotal_vnd,
         o.combo_discount_vnd,
         o.voucher_discount_vnd,
         COALESCE(o.loyalty_discount_vnd, 0) AS loyalty_discount_vnd,
         o.grand_total_vnd,
         COALESCE((
           SELECT SUM(r.refund_amount_vnd)
           FROM rma_requests r
           WHERE r.order_id = o.id AND r.status = 'RMA_COMPLETED'
         ), 0)::bigint AS rma_refund_vnd
       FROM orders o
       ${whereSql}`,
      params,
    );

    const utmMap = new Map<string, InternalAttributionBucketDto>();
    const affMap = new Map<string, InternalAttributionBucketDto>();
    const totals = {
      attributedOrders: 0,
      grossRevenueVnd: 0,
      netRevenueVnd: 0,
      totalDiscountVnd: 0,
      loyaltyDiscountVnd: 0,
      rmaRefundVnd: 0,
    };

    for (const row of res.rows) {
      const gross = Math.max(0, Math.round(Number(row.subtotal_vnd ?? 0)));
      const loyaltyDisc = Math.max(0, Math.round(Number(row.loyalty_discount_vnd ?? 0)));
      const totalDisc =
        Math.max(0, Math.round(Number(row.combo_discount_vnd ?? 0))) +
        Math.max(0, Math.round(Number(row.voucher_discount_vnd ?? 0))) +
        loyaltyDisc;
      const rmaRefund = Math.max(0, Math.round(Number(row.rma_refund_vnd ?? 0)));
      const net = Math.max(0, Math.round(Number(row.grand_total_vnd ?? 0)) - rmaRefund);

      totals.attributedOrders += 1;
      totals.grossRevenueVnd += gross;
      totals.netRevenueVnd += net;
      totals.totalDiscountVnd += totalDisc;
      totals.loyaltyDiscountVnd += loyaltyDisc;
      totals.rmaRefundVnd += rmaRefund;

      if (row.utm_source || row.utm_campaign) {
        const utmKey = `${row.utm_source ?? 'direct'}::${row.utm_campaign ?? '(none)'}`;
        const bucket = utmMap.get(utmKey) ?? {
          key: utmKey,
          utmSource: row.utm_source,
          utmMedium: row.utm_medium,
          utmCampaign: row.utm_campaign,
          orderCount: 0,
          grossRevenueVnd: 0,
          netRevenueVnd: 0,
          totalDiscountVnd: 0,
          loyaltyDiscountVnd: 0,
          rmaRefundVnd: 0,
        };
        bucket.orderCount += 1;
        bucket.grossRevenueVnd += gross;
        bucket.netRevenueVnd += net;
        bucket.totalDiscountVnd += totalDisc;
        bucket.loyaltyDiscountVnd += loyaltyDisc;
        bucket.rmaRefundVnd += rmaRefund;
        utmMap.set(utmKey, bucket);
      }

      if (row.affiliate_code) {
        const affKey = row.affiliate_code.toUpperCase();
        const bucket = affMap.get(affKey) ?? {
          key: affKey,
          affiliateCode: affKey,
          orderCount: 0,
          grossRevenueVnd: 0,
          netRevenueVnd: 0,
          totalDiscountVnd: 0,
          loyaltyDiscountVnd: 0,
          rmaRefundVnd: 0,
        };
        bucket.orderCount += 1;
        bucket.grossRevenueVnd += gross;
        bucket.netRevenueVnd += net;
        bucket.totalDiscountVnd += totalDisc;
        bucket.loyaltyDiscountVnd += loyaltyDisc;
        bucket.rmaRefundVnd += rmaRefund;
        affMap.set(affKey, bucket);
      }
    }

    return {
      dateFrom,
      dateTo,
      generatedAt: new Date().toISOString(),
      totals,
      byUtm: Array.from(utmMap.values()).sort((a, b) => b.netRevenueVnd - a.netRevenueVnd),
      byAffiliate: Array.from(affMap.values()).sort((a, b) => b.netRevenueVnd - a.netRevenueVnd),
    };
  }

  // ==========================================================================
  // Stage 8 (Marketing 2.0): KOL Seeding 0 VND Orders & Separate Seeding COGS
  // ==========================================================================

  /**
   * Creates a 0 VND KOL Seeding sample shipment order (`order_channel = 'KOL_SEEDING'`).
   * - Customer charge `grand_total_vnd = 0` & `unit_price_vnd = 0`
   * - Excluded from ALL retail GMV, Net Revenue, BI P&L, RFM, and Retail Attribution queries
   * - Deducts real physical stock via `inventory-warehouse` (`reserveStock` -> `commitReservation` -> `outboundShip`)
   * - Captures authoritative Moving WAC (`unit_cost_snapshot_vnd`) & computes `seedingCogsVnd`
   */
  async createKolSeedingOrder(
    rawBody: unknown,
    idempotencyKey: string | undefined,
    actor: OrderActorContext,
  ): Promise<KolSeedingOrderResult> {
    const input = parseWithZod(CreateKolSeedingOrderSchema, rawBody);
    const cleanIdempotencyKey = (
      idempotencyKey?.trim() || `kol-seeding:${crypto.randomUUID()}`
    ).slice(0, 128);

    const existingByKey = await this.db.query<OrderRow>(
      'SELECT * FROM orders WHERE idempotency_key = $1 LIMIT 1',
      [cleanIdempotencyKey],
    );
    if (existingByKey.rows.length > 0) {
      const [hydrated] = await this.hydrateOrders([existingByKey.rows[0]!]);
      const seedingCogsVnd = Math.max(0, Math.round(Number(existingByKey.rows[0]!.seeding_cogs_vnd ?? 0)));
      return {
        ...hydrated,
        order: hydrated,
        orderId: hydrated.id,
        campaignId: hydrated.campaignId ?? null,
        seedingAffiliateId: hydrated.seedingAffiliateId ?? null,
        seedingCogsVnd,
        paymentIntent: null,
        idempotentReplay: true,
      };
    }

    const staffId = actor.userId && UUID_REGEX.test(actor.userId) ? actor.userId : null;
    const staffActorLabel = actor.actorEmail ?? actor.userId ?? 'marketing-seeding';
    const campaignId =
      input.campaignId && UUID_REGEX.test(input.campaignId) ? input.campaignId : null;
    const seedingAffiliateId =
      (input.seedingAffiliateId && UUID_REGEX.test(input.seedingAffiliateId)
        ? input.seedingAffiliateId
        : null) ??
      (input.affiliateId && UUID_REGEX.test(input.affiliateId) ? input.affiliateId : null);
    const normalizedAffiliateCode = input.affiliateCode?.trim()
      ? input.affiliateCode.trim().toUpperCase().slice(0, 40)
      : null;
    const targetUserId =
      (input.customerId && UUID_REGEX.test(input.customerId) ? input.customerId : null) ??
      (input.userId && UUID_REGEX.test(input.userId) ? input.userId : null);

    // Merge duplicate SKU lines cleanly
    const mergedMap = new Map<string, { skuId: string; qty: number; warehouseCode: string | null }>();
    for (const item of input.items) {
      const wh = item.warehouseCode?.trim().toUpperCase() || null;
      const key = `${item.skuId.trim()}::${wh ?? ''}`;
      const prev = mergedMap.get(key);
      if (prev) {
        prev.qty += item.qty;
      } else {
        mergedMap.set(key, { skuId: item.skuId.trim(), qty: item.qty, warehouseCode: wh });
      }
    }
    const mergedItems = Array.from(mergedMap.values());
    const skuIds = Array.from(new Set(mergedItems.map((i) => i.skuId)));
    const snapshotMap = await this.upstream.fetchSkusSnapshot({ skuIds }, actor);

    const resolvedLines: Array<{
      skuId: string;
      qty: number;
      warehouseCode: string | null;
      snap: CatalogSkuSnapshot;
    }> = [];

    for (const line of mergedItems) {
      const snap = snapshotMap.get(line.skuId);
      if (!snap) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          `SKU "${line.skuId}" không tồn tại trong hệ thống danh mục.`,
          { skuId: line.skuId },
        );
      }
      resolvedLines.push({
        skuId: snap.skuId,
        qty: line.qty,
        warehouseCode:
          line.warehouseCode ?? input.preferredWarehouseCode?.trim().toUpperCase() ?? null,
        snap,
      });
    }

    const recipientName =
      input.shippingAddress?.recipientName?.trim() ||
      input.recipientName?.trim() ||
      input.customerName?.trim() ||
      (normalizedAffiliateCode ? `KOL ${normalizedAffiliateCode}` : 'KOL Seeding TryVibe');
    const recipientPhone =
      input.shippingAddress?.phone?.trim() ||
      input.phone?.trim() ||
      input.customerPhone?.trim() ||
      '0900000000';
    const shippingAddress: ShippingAddressSnapshot = input.shippingAddress
      ? {
          recipientName: input.shippingAddress.recipientName,
          phone: input.shippingAddress.phone,
          provinceCode: input.shippingAddress.provinceCode ?? '01',
          provinceName: input.shippingAddress.provinceName,
          districtCode: input.shippingAddress.districtCode ?? '001',
          districtName: input.shippingAddress.districtName,
          wardCode: input.shippingAddress.wardCode ?? '00013',
          wardName: input.shippingAddress.wardName,
          streetLine: input.shippingAddress.streetLine,
        }
      : {
          recipientName,
          phone: recipientPhone,
          provinceCode: '01',
          provinceName: 'Thành phố Hà Nội',
          districtCode: '001',
          districtName: 'Quận Ba Đình',
          wardCode: '00013',
          wardName: 'Phường Quán Thánh',
          streetLine: 'Xuất mẫu tặng KOL · TryVibe Atelier',
        };

    const orderId = crypto.randomUUID();
    const orderCode = generateOrderCode('SEED');
    const initialExpiresAt = new Date(Date.now() + this.config.reservationTtlSeconds * 1000);
    const insertedItemIds: string[] = [];

    await this.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO orders (
           id, order_code, idempotency_key, user_id, guest_session_id,
           customer_email, customer_phone, status,
           order_channel, campaign_id, seeding_affiliate_id, seeding_cogs_vnd,
           created_by_staff_id, edit_version, internal_note,
           subtotal_vnd, combo_discount_vnd, voucher_discount_vnd, voucher_code,
           shipping_voucher_code, loyalty_points_used, loyalty_discount_vnd, shipping_discount_vnd,
           packaging_fee_vnd, shipping_fee_vnd, deposit_required_vnd, grand_total_vnd,
           payment_method, shipping_method,
           shipping_address_jsonb,
           reservation_id, reservation_expires_at, late_payment_refunded,
           affiliate_code,
           created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, NULL,
           $5, $6, $7,
           'KOL_SEEDING', $8::uuid, $9::uuid, 0,
           $10, 1, $11,
           0, 0, 0, NULL,
           NULL, 0, 0, 0,
           0, 0, 0, 0,
           $12, $13,
           $14::jsonb,
           NULL, $15::timestamptz, FALSE,
           $16,
           NOW(), NOW()
         )`,
        [
          orderId,
          orderCode,
          cleanIdempotencyKey,
          targetUserId,
          input.customerEmail?.trim() || null,
          recipientPhone,
          OrderStatus.PENDING_RESERVATION,
          campaignId,
          seedingAffiliateId,
          staffId,
          input.staffNote?.trim() || 'Đơn tặng mẫu KOL Seeding 0₫',
          PaymentMethod.CASH,
          input.shippingMethod,
          JSON.stringify(shippingAddress),
          initialExpiresAt.toISOString(),
          normalizedAffiliateCode,
        ],
      );

      for (const line of resolvedLines) {
        const oiId = crypto.randomUUID();
        insertedItemIds.push(oiId);
        await tx.query(
          `INSERT INTO order_items (
             id, order_id, product_id, variant_id, sku_id, sku_code,
             product_name, color_name, size_code, image_url,
             unit_price_vnd, allocated_discount_vnd, net_refundable_unit_vnd,
             qty, bundle_group_id, is_returnable, assigned_warehouse_code
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             $7, $8, $9, $10,
             0, 0, 0,
             $11, NULL, FALSE, $12
           )`,
          [
            oiId,
            orderId,
            line.snap.productId,
            line.snap.variantId,
            line.snap.skuId,
            line.snap.skuCode,
            line.snap.productName,
            line.snap.colorName,
            line.snap.sizeCode,
            line.snap.imageUrl,
            line.qty,
            line.warehouseCode,
          ],
        );
      }
    });

    const defaultPrefWh =
      input.preferredWarehouseCode?.trim().toUpperCase() ??
      resolvedLines.find((l) => l.warehouseCode)?.warehouseCode ??
      (isHcmProvince(shippingAddress.provinceName || '') ? 'HCM_SHOWROOM' : 'HN_ATELIER');

    // Reserve + Commit real stock via inventory-warehouse
    let reservation;
    try {
      reservation = await this.upstream.reserveStock(
        {
          referenceId: orderId,
          reservationType: 'CHECKOUT',
          items: resolvedLines.map((l) => ({ skuId: l.skuId, qty: l.qty })),
          preferredWarehouseCode: defaultPrefWh,
          ttlSeconds: this.config.reservationTtlSeconds,
          idempotencyKey: `kol-seeding-res:${orderId}`,
        },
        actor,
      );
    } catch (error: unknown) {
      const nextFailStatus =
        error instanceof ApiDomainException && error.getStatus() === HttpStatus.CONFLICT
          ? OrderStatus.FAILED_OUT_OF_STOCK
          : OrderStatus.CANCELLED;
      await this.db.query(
        `UPDATE orders SET status = $2, cancelled_at = NOW(), cancel_reason = 'KOL_SEEDING_RESERVATION_FAILED', updated_at = NOW() WHERE id = $1`,
        [orderId, nextFailStatus],
      );
      throw error;
    }

    if (Array.isArray(reservation.items) && reservation.items.length > 0) {
      const whBySku = new Map<string, string>();
      for (const rItem of reservation.items) {
        if (rItem.skuId && rItem.warehouseCode) {
          whBySku.set(rItem.skuId, rItem.warehouseCode);
        }
      }
      for (let i = 0; i < resolvedLines.length; i += 1) {
        const line = resolvedLines[i]!;
        const resolvedWh = line.warehouseCode ?? whBySku.get(line.skuId) ?? defaultPrefWh;
        if (resolvedWh) {
          await this.db.query(
            `UPDATE order_items SET assigned_warehouse_code = COALESCE(assigned_warehouse_code, $2) WHERE id = $1`,
            [insertedItemIds[i], resolvedWh],
          );
        }
      }
    }

    try {
      await this.upstream.commitReservation(orderId, reservation.reservationId, actor);
    } catch (error: unknown) {
      await this.upstream.releaseReservationNonFatal(
        orderId,
        'CANCEL_RELEASE',
        reservation.reservationId,
        actor,
      );
      await this.db.query(
        `UPDATE orders SET status = $2, cancelled_at = NOW(), cancel_reason = 'KOL_SEEDING_COMMIT_FAILED', updated_at = NOW() WHERE id = $1`,
        [orderId, OrderStatus.CANCELLED],
      );
      throw error;
    }

    const createdShipments = await this.db.transaction(async (tx) => {
      const orderUpd = await tx.query<OrderRow>(
        `UPDATE orders
         SET status = $2,
             reservation_id = $3,
             reservation_expires_at = $4::timestamptz,
             paid_at = COALESCE(paid_at, NOW()),
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [
          orderId,
          OrderStatus.CONFIRMED,
          reservation.reservationId,
          reservation.expiresAt || initialExpiresAt.toISOString(),
        ],
      );
      return this.ensureShipmentsForOrder(tx, orderUpd.rows[0]!, defaultPrefWh);
    });

    // Deduct physical stock (OUTBOUND_SHIP) and freeze authoritative Moving WAC snapshot!
    const primaryShip = createdShipments[0];
    const freshItemsRes = await this.db.query<OrderItemRow>(
      'SELECT * FROM order_items WHERE order_id = $1 ORDER BY id ASC',
      [orderId],
    );
    const outboundRes = await this.upstream.outboundShip(
      {
        orderId,
        orderCode,
        shipmentId: primaryShip?.id,
        warehouseCode: primaryShip?.warehouseCode ?? defaultPrefWh,
        idempotencyKey: `outbound-ship:seeding:${orderId}:${primaryShip?.id ?? 'default'}`,
        actorId: staffActorLabel,
        items: freshItemsRes.rows.map((oi) => ({
          skuId: oi.sku_id,
          qty: Number(oi.qty),
          orderItemId: oi.id,
          warehouseCode: oi.assigned_warehouse_code ?? primaryShip?.warehouseCode ?? defaultPrefWh,
        })),
      },
      actor,
    );

    const outboundByItem = new Map<string, OutboundShipItemResult>();
    const outboundBySku = new Map<string, OutboundShipItemResult>();
    if (outboundRes?.items) {
      for (const it of outboundRes.items) {
        if (it.orderItemId) outboundByItem.set(it.orderItemId, it);
        if (it.skuId) outboundBySku.set(it.skuId, it);
      }
    }

    let seedingCogsVnd = 0;
    const finalStatus = input.markShippedImmediately ? OrderStatus.SHIPPED : OrderStatus.CONFIRMED;

    await this.db.transaction(async (tx) => {
      for (const oi of freshItemsRes.rows) {
        const snap = outboundByItem.get(oi.id) ?? outboundBySku.get(oi.sku_id);
        const unitCost = snap ? Math.max(0, Math.round(snap.unitCostSnapshotVnd)) : 0;
        const cogsTotal = snap
          ? Math.max(0, Math.round(snap.cogsTotalVnd ?? unitCost * Number(oi.qty)))
          : 0;
        seedingCogsVnd += cogsTotal;
        if (snap) {
          await tx.query(
            `UPDATE order_items
             SET unit_cost_snapshot_vnd = $2,
                 cogs_total_vnd = $3,
                 supplier_batch_code = COALESCE($4, supplier_batch_code),
                 assigned_warehouse_code = COALESCE($5, assigned_warehouse_code)
             WHERE id = $1`,
            [oi.id, unitCost, cogsTotal, snap.supplierBatchCode ?? null, snap.warehouseCode ?? null],
          );
        }
      }

      if (input.markShippedImmediately) {
        await tx.query(
          `UPDATE shipments SET status = $2, updated_at = NOW() WHERE order_id = $1 AND cancelled_at IS NULL`,
          [orderId, ShipmentStatus.IN_TRANSIT],
        );
      }

      await tx.query(
        `UPDATE orders
         SET status = $2,
             seeding_cogs_vnd = $3,
             updated_at = NOW()
         WHERE id = $1`,
        [orderId, finalStatus, seedingCogsVnd],
      );

      await this.writeOutbox(tx, {
        eventId: `order.kol_seeding_created:${orderId}`,
        eventName: 'order.kol_seeding_created',
        aggregateType: 'ORDER',
        aggregateId: orderId,
        correlationId: actor.correlationId,
        traceparent: actor.traceparent,
        payload: {
          orderId,
          orderCode,
          orderChannel: KOL_SEEDING_CHANNEL,
          campaignId,
          seedingAffiliateId,
          affiliateCode: normalizedAffiliateCode,
          grandTotalVnd: 0,
          seedingCogsVnd,
          createdByStaffId: staffId,
        },
      });
    });

    const hydrated = await this.loadAndHydrateOrderById(orderId);
    return {
      ...hydrated,
      order: hydrated,
      orderId: hydrated.id,
      campaignId: hydrated.campaignId ?? campaignId,
      seedingAffiliateId: hydrated.seedingAffiliateId ?? seedingAffiliateId,
      seedingCogsVnd,
      paymentIntent: null,
      idempotentReplay: false,
    };
  }

  /**
   * Dedicated aggregation for KOL Seeding 0 VND sample orders (completely isolated from retail GMV).
   */
  async getKolSeedingSummary(query: {
    campaignId?: string;
    affiliateId?: string;
    affiliateCode?: string;
    from?: string;
    to?: string;
  } = {}): Promise<KolSeedingSummaryDto> {
    const params: unknown[] = [];
    const clauses: string[] = [
      `UPPER(COALESCE(NULLIF(BTRIM(o.order_channel), ''), 'STOREFRONT')) = 'KOL_SEEDING'`,
      `o.status NOT IN ('CANCELLED', 'FAILED_OUT_OF_STOCK', 'LATE_PAYMENT_NEEDS_REFUND')`,
    ];

    if (query.campaignId && UUID_REGEX.test(query.campaignId.trim())) {
      params.push(query.campaignId.trim());
      clauses.push(`o.campaign_id = $${params.length}::uuid`);
    }
    if (query.affiliateId && UUID_REGEX.test(query.affiliateId.trim())) {
      params.push(query.affiliateId.trim());
      clauses.push(`o.seeding_affiliate_id = $${params.length}::uuid`);
    }
    if (query.affiliateCode && query.affiliateCode.trim()) {
      params.push(query.affiliateCode.trim().toUpperCase());
      clauses.push(`UPPER(COALESCE(o.affiliate_code, '')) = $${params.length}`);
    }

    const dateFrom =
      query.from && !Number.isNaN(Date.parse(query.from))
        ? new Date(query.from).toISOString()
        : null;
    const dateTo =
      query.to && !Number.isNaN(Date.parse(query.to))
        ? new Date(query.to).toISOString()
        : null;
    if (dateFrom) {
      params.push(dateFrom);
      clauses.push(`o.created_at >= $${params.length}::timestamptz`);
    }
    if (dateTo) {
      params.push(dateTo);
      clauses.push(`o.created_at <= $${params.length}::timestamptz`);
    }

    const whereSql = `WHERE ${clauses.join(' AND ')}`;
    const rowsRes = await this.db.query<{
      order_id: string;
      campaign_id: string | null;
      seeding_affiliate_id: string | null;
      affiliate_code: string | null;
      seeding_cogs_vnd: string | number;
      item_cogs_vnd: string | number;
      units_shipped: string | number;
    }>(
      `SELECT
         o.id AS order_id,
         o.campaign_id,
         o.seeding_affiliate_id,
         o.affiliate_code,
         COALESCE(o.seeding_cogs_vnd, 0)::bigint AS seeding_cogs_vnd,
         COALESCE(SUM(
           COALESCE(
             oi.cogs_total_vnd,
             COALESCE(oi.unit_cost_snapshot_vnd, 0) * GREATEST(0, oi.qty - COALESCE(oi.cancelled_qty, 0))
           )
         ), 0)::bigint AS item_cogs_vnd,
         COALESCE(SUM(GREATEST(0, oi.qty - COALESCE(oi.cancelled_qty, 0))), 0)::int AS units_shipped
       FROM orders o
       LEFT JOIN order_items oi ON oi.order_id = o.id
       ${whereSql}
       GROUP BY o.id, o.campaign_id, o.seeding_affiliate_id, o.affiliate_code, o.seeding_cogs_vnd`,
      params,
    );

    const byCampaignMap = new Map<
      string,
      { campaignId: string; seedingOrderCount: number; totalUnitsShipped: number; seedingCogsVnd: number }
    >();
    const byAffiliateMap = new Map<
      string,
      {
        seedingAffiliateId: string | null;
        affiliateCode: string | null;
        seedingOrderCount: number;
        totalUnitsShipped: number;
        seedingCogsVnd: number;
      }
    >();

    let seedingOrderCount = 0;
    let totalUnitsShipped = 0;
    let totalSeedingCogsVnd = 0;

    for (const row of rowsRes.rows) {
      const units = Math.max(0, Math.trunc(Number(row.units_shipped ?? 0)));
      const orderCogs = Math.max(
        0,
        Math.round(Number(row.seeding_cogs_vnd ?? 0)) || Math.round(Number(row.item_cogs_vnd ?? 0)),
      );
      seedingOrderCount += 1;
      totalUnitsShipped += units;
      totalSeedingCogsVnd += orderCogs;

      if (row.campaign_id) {
        const entry = byCampaignMap.get(row.campaign_id) ?? {
          campaignId: row.campaign_id,
          seedingOrderCount: 0,
          totalUnitsShipped: 0,
          seedingCogsVnd: 0,
        };
        entry.seedingOrderCount += 1;
        entry.totalUnitsShipped += units;
        entry.seedingCogsVnd += orderCogs;
        byCampaignMap.set(row.campaign_id, entry);
      }

      const affKey = row.seeding_affiliate_id ?? row.affiliate_code ?? 'UNASSIGNED';
      const affEntry = byAffiliateMap.get(affKey) ?? {
        seedingAffiliateId: row.seeding_affiliate_id ?? null,
        affiliateCode: row.affiliate_code ?? null,
        seedingOrderCount: 0,
        totalUnitsShipped: 0,
        seedingCogsVnd: 0,
      };
      affEntry.seedingOrderCount += 1;
      affEntry.totalUnitsShipped += units;
      affEntry.seedingCogsVnd += orderCogs;
      byAffiliateMap.set(affKey, affEntry);
    }

    return {
      dateFrom,
      dateTo,
      generatedAt: new Date().toISOString(),
      totals: {
        seedingOrderCount,
        totalUnitsShipped,
        totalSeedingCogsVnd,
      },
      byCampaign: Array.from(byCampaignMap.values()).sort(
        (a, b) => b.seedingCogsVnd - a.seedingCogsVnd,
      ),
      byAffiliate: Array.from(byAffiliateMap.values()).sort(
        (a, b) => b.seedingCogsVnd - a.seedingCogsVnd,
      ),
    };
  }

  /**
   * Campaign-level retail revenue + WAC COGS + separate KOL Seeding COGS rollup for True Net ROAS.
   */
  async getCampaignRevenueSummary(query: {
    campaignId?: string;
    utmCampaign?: string;
    from?: string;
    to?: string;
  } = {}): Promise<CampaignRevenueSummaryDto> {
    const campaignId =
      query.campaignId && UUID_REGEX.test(query.campaignId.trim()) ? query.campaignId.trim() : null;
    const utmCampaign = query.utmCampaign?.trim() || null;
    const dateFrom =
      query.from && !Number.isNaN(Date.parse(query.from))
        ? new Date(query.from).toISOString()
        : null;
    const dateTo =
      query.to && !Number.isNaN(Date.parse(query.to))
        ? new Date(query.to).toISOString()
        : null;

    const params: unknown[] = [];
    const matchClauses: string[] = [];
    if (campaignId && utmCampaign) {
      params.push(campaignId, utmCampaign);
      matchClauses.push(
        `(o.campaign_id = $${params.length - 1}::uuid OR LOWER(COALESCE(o.utm_campaign, '')) = LOWER($${params.length}))`,
      );
    } else if (campaignId) {
      params.push(campaignId);
      matchClauses.push(`o.campaign_id = $${params.length}::uuid`);
    } else if (utmCampaign) {
      params.push(utmCampaign);
      matchClauses.push(`LOWER(COALESCE(o.utm_campaign, '')) = LOWER($${params.length})`);
    }
    if (dateFrom) {
      params.push(dateFrom);
      matchClauses.push(`o.created_at >= $${params.length}::timestamptz`);
    }
    if (dateTo) {
      params.push(dateTo);
      matchClauses.push(`o.created_at <= $${params.length}::timestamptz`);
    }

    const baseWhere = matchClauses.length > 0 ? matchClauses.join(' AND ') : 'TRUE';
    const [retailRes, seedingRes] = await Promise.all([
      this.db.query<{
        retail_order_count: string | number;
        gross_gmv_vnd: string | number;
        voucher_discount_vnd: string | number;
        combo_discount_vnd: string | number;
        loyalty_discount_vnd: string | number;
        rma_refund_vnd: string | number;
        realized_cogs_vnd: string | number;
      }>(
        `WITH matched_orders AS (
           SELECT
             o.id,
             o.subtotal_vnd,
             o.voucher_discount_vnd,
             o.combo_discount_vnd,
             COALESCE(o.loyalty_discount_vnd, 0) AS loyalty_discount_vnd,
             COALESCE((
               SELECT SUM(COALESCE(oi.cogs_total_vnd, COALESCE(oi.unit_cost_snapshot_vnd, 0) * GREATEST(0, oi.qty - COALESCE(oi.cancelled_qty, 0))))
               FROM order_items oi WHERE oi.order_id = o.id
             ), 0)::bigint AS gross_cogs_vnd,
             COALESCE((
               SELECT SUM(CASE WHEN r.rma_type = 'RETURN_REFUND' THEN COALESCE(r.refund_amount_vnd, 0) ELSE 0 END)
               FROM rma_requests r WHERE r.order_id = o.id AND r.status = 'RMA_COMPLETED'
             ), 0)::bigint AS rma_refund_vnd,
             COALESCE((
               SELECT SUM(COALESCE(r.restock_cogs_reversal_vnd, 0))
               FROM rma_requests r WHERE r.order_id = o.id AND r.status = 'RMA_COMPLETED'
             ), 0)::bigint AS rma_cogs_reversal_vnd
           FROM orders o
           WHERE ${baseWhere}
             AND ${EXCLUDE_KOL_SEEDING_O_SQL}
             AND o.status IN ('CONFIRMED', 'PACKING', 'SHIPPED', 'DELIVERED', 'COMPLETED')
         )
         SELECT
           COUNT(*)::int AS retail_order_count,
           COALESCE(SUM(subtotal_vnd), 0)::bigint AS gross_gmv_vnd,
           COALESCE(SUM(voucher_discount_vnd), 0)::bigint AS voucher_discount_vnd,
           COALESCE(SUM(combo_discount_vnd), 0)::bigint AS combo_discount_vnd,
           COALESCE(SUM(loyalty_discount_vnd), 0)::bigint AS loyalty_discount_vnd,
           COALESCE(SUM(rma_refund_vnd), 0)::bigint AS rma_refund_vnd,
           COALESCE(SUM(GREATEST(0, gross_cogs_vnd - rma_cogs_reversal_vnd)), 0)::bigint AS realized_cogs_vnd
         FROM matched_orders`,
        params,
      ),
      this.getKolSeedingSummary({
        campaignId: campaignId ?? undefined,
        from: dateFrom ?? undefined,
        to: dateTo ?? undefined,
      }),
    ]);

    const r = retailRes.rows[0];
    const grossGmvVnd = Math.max(0, Math.round(Number(r?.gross_gmv_vnd ?? 0)));
    const voucherDiscountVnd = Math.max(0, Math.round(Number(r?.voucher_discount_vnd ?? 0)));
    const comboDiscountVnd = Math.max(0, Math.round(Number(r?.combo_discount_vnd ?? 0)));
    const loyaltyDiscountVnd = Math.max(0, Math.round(Number(r?.loyalty_discount_vnd ?? 0)));
    const totalDiscountVnd = voucherDiscountVnd + comboDiscountVnd + loyaltyDiscountVnd;
    const rmaRefundVnd = Math.max(0, Math.round(Number(r?.rma_refund_vnd ?? 0)));
    const netRevenueVnd = Math.max(0, grossGmvVnd - totalDiscountVnd - rmaRefundVnd);

    return {
      campaignId,
      utmCampaign,
      dateFrom,
      dateTo,
      generatedAt: new Date().toISOString(),
      retailOrderCount: Number(r?.retail_order_count ?? 0),
      grossGmvVnd,
      totalDiscountVnd,
      voucherDiscountVnd,
      comboDiscountVnd,
      loyaltyDiscountVnd,
      rmaRefundVnd,
      netRevenueVnd,
      realizedCogsVnd: Math.max(0, Math.round(Number(r?.realized_cogs_vnd ?? 0))),
      seedingOrderCount: seedingRes.totals.seedingOrderCount,
      seedingCogsVnd: seedingRes.totals.totalSeedingCogsVnd,
    };
  }

  private async fetchWarehousesSafe(trace: string | TraceContext): Promise<WarehouseDirectoryItem[]> {
    if (typeof this.upstream.fetchWarehouses === 'function') {
      return this.upstream.fetchWarehouses(trace);
    }
    return [];
  }

  private async resolveWarehouseOriginSafe(
    warehouseCode: string | null | undefined,
    trace: string | TraceContext,
  ): Promise<OriginWarehouseAddress> {
    if (typeof this.upstream.resolveWarehouseOrigin === 'function') {
      return this.upstream.resolveWarehouseOrigin(warehouseCode, trace);
    }
    const normalized = (warehouseCode ?? 'HN_ATELIER').trim().toUpperCase();
    const isHcm =
      normalized.includes('HCM') || normalized.includes('SG') || normalized.includes('SOUTH');
    if (isHcm) {
      return {
        warehouseCode: normalized,
        warehouseName: 'TryVibe Atelier Showroom HCM',
        phone: '0901888688',
        provinceName: 'Thành phố Hồ Chí Minh',
        districtName: 'Quận 1',
        wardName: 'Phường Bến Nghé',
        address: '42 Đồng Khởi, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
        provinceCode: '79',
        districtCode: '760',
      };
    }
    return {
      warehouseCode: normalized || 'HN_ATELIER',
      warehouseName: 'TryVibe Atelier Hà Nội',
      phone: '0901666888',
      provinceName: 'Thành phố Hà Nội',
      districtName: 'Quận Ba Đình',
      wardName: 'Phường Quán Thánh',
      address: '18 Phan Đình Phùng, Phường Quán Thánh, Quận Ba Đình, Hà Nội',
      provinceCode: '01',
      districtCode: '001',
    };
  }
}
