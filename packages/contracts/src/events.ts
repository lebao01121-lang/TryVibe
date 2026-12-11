import { z } from 'zod';

export const RABBITMQ_EXCHANGES = {
  EVENTS_TOPIC: 'atelier.events',
  DOMAIN_TOPIC: 'atelier.domain.topic',
  TRYON_DIRECT: 'atelier.tryon.direct',
  DLX_DIRECT: 'atelier.dlx.direct',
} as const;

export type RabbitMqExchange = (typeof RABBITMQ_EXCHANGES)[keyof typeof RABBITMQ_EXCHANGES];

export const RABBITMQ_DLQ_QUEUES = {
  ORDER_SAGA: 'order.saga.dlq',
  PAYMENT_WEBHOOK: 'payment.webhook.dlq',
  NOTIFY_ZNS: 'notify.zns.dlq',
  TRYON_JOBS: 'tryon.jobs.dlq',
} as const;
export type RabbitMqDlqQueue = (typeof RABBITMQ_DLQ_QUEUES)[keyof typeof RABBITMQ_DLQ_QUEUES];

export const TRYON_QUEUE_PREFETCH = 2 as const;
export const RETRY_BACKOFF_MS = [2000, 10000, 30000] as const;
export const DLQ_SUFFIX = '.dlq' as const;

export const EVENT_NAMES = {
  // Catalog / Order / Inventory / Payment / RMA Saga
  CATALOG_VARIANTS_CREATED: 'catalog.variants.created',
  ORDER_CREATED: 'order.created',
  ORDER_SHIPPED: 'order.shipped',
  ORDER_CANCELLED: 'order.cancelled',
  ORDER_CANCELLED_PAID: 'order.cancelled_paid',
  ORDER_ITEM_CANCELLED_PAID: 'order.item_cancelled_paid',
  ORDER_COD_COLLECTED: 'order.cod_collected',
  SHIPPING_STATUS_UPDATED: 'shipping.status_updated',
  INVENTORY_STOCK_RESERVED: 'inventory.stock.reserved',
  INVENTORY_STOCK_RESERVE_FAILED: 'inventory.stock.reserve_failed',
  INVENTORY_WAC_UPDATED: 'inventory.wac.updated',
  INVENTORY_STOCK_AVAILABILITY_CHANGED: 'inventory.stock.availability_changed',
  PAYMENT_SUCCEEDED: 'payment.succeeded',
  PAYMENT_LATE_SUCCEEDED: 'payment.late_succeeded',
  PAYMENT_EXPIRED: 'payment.expired',
  PAYMENT_LATE_DETECTED: 'payment.late.detected',
  RMA_REQUESTED: 'rma.requested',
  RMA_QC_PASSED: 'rma.qc_passed',
  RMA_QC_COMPLETED: 'rma.qc_completed',
  RMA_REFUND_APPROVED: 'rma.refund_approved',

  // B2B Procurement / Media / Reviews
  MEDIA_ASSET_PROCESSED: 'media.asset.processed',
  PROCUREMENT_PO_SUBMITTED: 'procurement.po.submitted',
  PROCUREMENT_PO_CONFIRMED: 'procurement.po.confirmed',
  INVENTORY_STOCK_REPLENISHED: 'inventory.stock.replenished',
  REVIEW_FIT_STATS_AGGREGATED: 'review.fit_stats.aggregated',

  // AI Virtual Try-On Pipeline
  TRYON_JOB_QUEUED: 'tryon.job.queued',
  TRYON_JOB_PROGRESS: 'tryon.job.progress',
  TRYON_JOB_COMPLETED: 'tryon.job.completed',
  TRYON_JOB_FAILED: 'tryon.job.failed',
  TRYON_MEDIA_PURGED: 'tryon.media.purged',

  // Stage 7: Purchase Receipts & Vietnam E-Invoice (NĐ 123 / TT 78)
  RECEIPT_ISSUED: 'receipt.issued',
  EINVOICE_ISSUED: 'einvoice.issued',
  EINVOICE_ADJUSTED: 'einvoice.adjusted',
  EINVOICE_CANCELLED: 'einvoice.cancelled',

  // Stage 8: Marketing Growth, Flash Sale, Loyalty & Affiliate
  CATALOG_PRICE_DROPPED: 'catalog.price.dropped',
  FLASH_SALE_ACTIVATED: 'flash_sale.activated',
  LOYALTY_POINTS_CHANGED: 'loyalty.points.changed',
  AFFILIATE_COMMISSION_RECORDED: 'affiliate.commission.recorded',
} as const;

export type EventName = (typeof EVENT_NAMES)[keyof typeof EVENT_NAMES];

export const STAGE5_EVENT_ROUTING_KEYS = [
  EVENT_NAMES.CATALOG_VARIANTS_CREATED,
  EVENT_NAMES.PAYMENT_SUCCEEDED,
  EVENT_NAMES.PAYMENT_LATE_SUCCEEDED,
  EVENT_NAMES.SHIPPING_STATUS_UPDATED,
  EVENT_NAMES.ORDER_SHIPPED,
  EVENT_NAMES.ORDER_CANCELLED,
  EVENT_NAMES.ORDER_CANCELLED_PAID,
  EVENT_NAMES.ORDER_COD_COLLECTED,
  EVENT_NAMES.RMA_QC_COMPLETED,
  EVENT_NAMES.RMA_REFUND_APPROVED,
  EVENT_NAMES.INVENTORY_WAC_UPDATED,
  EVENT_NAMES.INVENTORY_STOCK_AVAILABILITY_CHANGED,
] as const;
export type Stage5EventRoutingKey = (typeof STAGE5_EVENT_ROUTING_KEYS)[number];
export const Stage5EventRoutingKeySchema = z.enum(STAGE5_EVENT_ROUTING_KEYS);

export const STAGE7_EVENT_ROUTING_KEYS = [
  EVENT_NAMES.RECEIPT_ISSUED,
  EVENT_NAMES.EINVOICE_ISSUED,
  EVENT_NAMES.EINVOICE_ADJUSTED,
  EVENT_NAMES.EINVOICE_CANCELLED,
] as const;
export type Stage7EventRoutingKey = (typeof STAGE7_EVENT_ROUTING_KEYS)[number];
export const Stage7EventRoutingKeySchema = z.enum(STAGE7_EVENT_ROUTING_KEYS);

export const STAGE8_EVENT_ROUTING_KEYS = [
  EVENT_NAMES.INVENTORY_STOCK_REPLENISHED,
  EVENT_NAMES.CATALOG_PRICE_DROPPED,
  EVENT_NAMES.FLASH_SALE_ACTIVATED,
  EVENT_NAMES.LOYALTY_POINTS_CHANGED,
  EVENT_NAMES.AFFILIATE_COMMISSION_RECORDED,
] as const;
export type Stage8EventRoutingKey = (typeof STAGE8_EVENT_ROUTING_KEYS)[number];
export const Stage8EventRoutingKeySchema = z.enum(STAGE8_EVENT_ROUTING_KEYS);

export const EventNameSchema = z.enum([
  EVENT_NAMES.CATALOG_VARIANTS_CREATED,
  EVENT_NAMES.ORDER_CREATED,
  EVENT_NAMES.ORDER_SHIPPED,
  EVENT_NAMES.ORDER_CANCELLED,
  EVENT_NAMES.ORDER_CANCELLED_PAID,
  EVENT_NAMES.ORDER_ITEM_CANCELLED_PAID,
  EVENT_NAMES.ORDER_COD_COLLECTED,
  EVENT_NAMES.SHIPPING_STATUS_UPDATED,
  EVENT_NAMES.INVENTORY_STOCK_RESERVED,
  EVENT_NAMES.INVENTORY_STOCK_RESERVE_FAILED,
  EVENT_NAMES.INVENTORY_WAC_UPDATED,
  EVENT_NAMES.INVENTORY_STOCK_AVAILABILITY_CHANGED,
  EVENT_NAMES.PAYMENT_SUCCEEDED,
  EVENT_NAMES.PAYMENT_LATE_SUCCEEDED,
  EVENT_NAMES.PAYMENT_EXPIRED,
  EVENT_NAMES.PAYMENT_LATE_DETECTED,
  EVENT_NAMES.RMA_REQUESTED,
  EVENT_NAMES.RMA_QC_PASSED,
  EVENT_NAMES.RMA_QC_COMPLETED,
  EVENT_NAMES.RMA_REFUND_APPROVED,
  EVENT_NAMES.MEDIA_ASSET_PROCESSED,
  EVENT_NAMES.PROCUREMENT_PO_SUBMITTED,
  EVENT_NAMES.PROCUREMENT_PO_CONFIRMED,
  EVENT_NAMES.INVENTORY_STOCK_REPLENISHED,
  EVENT_NAMES.REVIEW_FIT_STATS_AGGREGATED,
  EVENT_NAMES.TRYON_JOB_QUEUED,
  EVENT_NAMES.TRYON_JOB_PROGRESS,
  EVENT_NAMES.TRYON_JOB_COMPLETED,
  EVENT_NAMES.TRYON_JOB_FAILED,
  EVENT_NAMES.TRYON_MEDIA_PURGED,
  EVENT_NAMES.RECEIPT_ISSUED,
  EVENT_NAMES.EINVOICE_ISSUED,
  EVENT_NAMES.EINVOICE_ADJUSTED,
  EVENT_NAMES.EINVOICE_CANCELLED,
  EVENT_NAMES.CATALOG_PRICE_DROPPED,
  EVENT_NAMES.FLASH_SALE_ACTIVATED,
  EVENT_NAMES.LOYALTY_POINTS_CHANGED,
  EVENT_NAMES.AFFILIATE_COMMISSION_RECORDED,
]);

export interface EventEnvelope<T> {
  eventId: string;
  eventName: EventName;
  eventVersion: string;
  occurredAt: string;
  correlationId: string;
  producer: string;
  idempotencyKey: string;
  payload: T;
}

export function createEventEnvelopeSchema<T extends z.ZodTypeAny>(payloadSchema: T) {
  return z.object({
    eventId: z.string().uuid(),
    eventName: EventNameSchema,
    eventVersion: z.string().min(1),
    occurredAt: z.string().datetime(),
    correlationId: z.string().min(1),
    producer: z.string().min(1),
    idempotencyKey: z.string().min(1),
    payload: payloadSchema,
  });
}

function generateUuid(): string {
  const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    return cryptoApi.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
    const r = Math.floor(Math.random() * 16);
    const v = ch === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export interface CreateEventEnvelopeOptions<T> {
  eventName: EventName;
  producer: string;
  correlationId: string;
  payload: T;
  eventVersion?: string;
  idempotencyKey?: string;
  eventId?: string;
  occurredAt?: string;
}

export function createEventEnvelope<T>(
  options: CreateEventEnvelopeOptions<T>,
): EventEnvelope<T> {
  const eventId = options.eventId ?? generateUuid();
  return {
    eventId,
    eventName: options.eventName,
    eventVersion: options.eventVersion ?? '1.0.0',
    occurredAt: options.occurredAt ?? new Date().toISOString(),
    correlationId: options.correlationId,
    producer: options.producer,
    idempotencyKey: options.idempotencyKey ?? eventId,
    payload: options.payload,
  };
}

// ============================================================================
// 1. Order / Inventory / Payment / RMA Event Payloads
// ============================================================================

export const OrderItemLineSchema = z.object({
  skuCode: z.string().min(1),
  productId: z.string().min(1),
  variantId: z.string().min(1),
  size: z.string().min(1),
  quantity: z.number().int().positive(),
  unitPriceVnd: z.number().int().nonnegative(),
  allocatedDiscountVnd: z.number().int().nonnegative().default(0),
});

export const OrderCreatedPayloadSchema = z.object({
  orderId: z.string().min(1),
  orderCode: z.string().min(1),
  customerId: z.string().min(1),
  paymentMethod: z.enum(['VNPAY', 'MOMO', 'VIETQR', 'COD', 'CASH', 'POS_CARD']),
  totalAmountVnd: z.number().int().nonnegative(),
  currency: z.literal('VND').default('VND'),
  items: z.array(OrderItemLineSchema).min(1),
  expiresAt: z.string().datetime(),
});
export type OrderCreatedPayload = z.infer<typeof OrderCreatedPayloadSchema>;

export const InventoryStockReservedPayloadSchema = z.object({
  reservationId: z.string().min(1),
  orderId: z.string().min(1),
  warehouseId: z.string().min(1),
  reservedItems: z.array(
    z.object({
      skuCode: z.string().min(1),
      quantity: z.number().int().positive(),
    }),
  ),
  expiresAt: z.string().datetime(),
});
export type InventoryStockReservedPayload = z.infer<typeof InventoryStockReservedPayloadSchema>;

export const InventoryStockReserveFailedPayloadSchema = z.object({
  orderId: z.string().min(1),
  reason: z.string().min(1),
  shortages: z.array(
    z.object({
      skuCode: z.string().min(1),
      requestedQty: z.number().int().positive(),
      availableQty: z.number().int().nonnegative(),
    }),
  ),
});
export type InventoryStockReserveFailedPayload = z.infer<
  typeof InventoryStockReserveFailedPayloadSchema
>;

export const PaymentSucceededPayloadSchema = z.object({
  paymentId: z.string().min(1),
  orderId: z.string().min(1),
  orderCode: z.string().min(1).optional(),
  provider: z.enum(['VNPAY', 'MOMO', 'VIETQR', 'COD', 'CASH', 'POS_CARD']),
  providerTransactionId: z.string().min(1),
  amountVnd: z.number().int().nonnegative(),
  gatewayFeeVnd: z.number().int().nonnegative().optional(),
  netSettledVnd: z.number().int().optional(),
  paidAt: z.string().datetime(),
});
export type PaymentSucceededPayload = z.infer<typeof PaymentSucceededPayloadSchema>;

export const PaymentLateSucceededPayloadSchema = z.object({
  paymentId: z.string().min(1),
  orderId: z.string().min(1),
  orderCode: z.string().min(1).optional(),
  provider: z.enum(['VNPAY', 'MOMO', 'VIETQR']),
  providerTransactionId: z.string().min(1),
  amountVnd: z.number().int().nonnegative(),
  gatewayFeeVnd: z.number().int().nonnegative().optional(),
  netSettledVnd: z.number().int().optional(),
  paidAt: z.string().datetime(),
  detectedAt: z.string().datetime().optional(),
  reason: z.string().max(500).optional(),
});
export type PaymentLateSucceededPayload = z.infer<typeof PaymentLateSucceededPayloadSchema>;

export const ShippingStatusUpdatedPayloadSchema = z.object({
  shipmentId: z.string().min(1).optional(),
  orderId: z.string().min(1),
  orderCode: z.string().min(1).optional(),
  provider: z.string().min(1),
  trackingCode: z.string().min(1),
  providerStatus: z.string().min(1),
  mappedStatus: z.enum([
    'READY_TO_PICK',
    'PICKED',
    'IN_TRANSIT',
    'DELIVERED',
    'DELIVERY_FAILED',
  ]),
  codCollectedVnd: z.number().int().nonnegative().optional(),
  occurredAt: z.string().datetime(),
  rawPayload: z.record(z.unknown()).optional(),
});
export type ShippingStatusUpdatedPayload = z.infer<typeof ShippingStatusUpdatedPayloadSchema>;

export const OrderShippedItemPayloadSchema = z.object({
  orderItemId: z.string().min(1).optional(),
  skuId: z.string().min(1),
  skuCode: z.string().min(1).optional(),
  qty: z.number().int().positive(),
  warehouseId: z.string().min(1).optional(),
  warehouseCode: z.string().min(1).optional(),
  unitCostSnapshotVnd: z.number().int().nonnegative().optional(),
  cogsTotalVnd: z.number().int().nonnegative().optional(),
  supplierBatchCode: z.string().min(1).max(64).optional(),
});
export type OrderShippedItemPayload = z.infer<typeof OrderShippedItemPayloadSchema>;

export const OrderShippedPayloadSchema = z.object({
  orderId: z.string().min(1),
  orderCode: z.string().min(1),
  shipmentId: z.string().min(1).optional(),
  warehouseId: z.string().min(1).optional(),
  warehouseCode: z.string().min(1).optional(),
  carrier: z.string().min(1).optional(),
  trackingCode: z.string().min(1).optional(),
  idempotencyKey: z.string().min(1).optional(),
  actorId: z.string().min(1).optional(),
  items: z.array(OrderShippedItemPayloadSchema).min(1),
  shippedAt: z.string().datetime(),
});
export type OrderShippedPayload = z.infer<typeof OrderShippedPayloadSchema>;

export const OrderCancelledPayloadSchema = z.object({
  orderId: z.string().min(1),
  orderCode: z.string().min(1),
  reservationId: z.string().min(1).optional(),
  previousStatus: z.string().min(1).optional(),
  reason: z.string().min(1),
  cancelledBy: z.string().min(1).optional(),
  wasPaid: z.boolean().default(false),
  paidAmountVnd: z.number().int().nonnegative().optional(),
  items: z
    .array(
      z.object({
        skuId: z.string().min(1),
        qty: z.number().int().positive(),
        warehouseCode: z.string().min(1).optional(),
      }),
    )
    .optional(),
  cancelledAt: z.string().datetime(),
});
export type OrderCancelledPayload = z.infer<typeof OrderCancelledPayloadSchema>;

export const OrderCancelledPaidPayloadSchema = z.object({
  orderId: z.string().min(1),
  orderCode: z.string().min(1),
  paymentId: z.string().min(1).optional(),
  customerId: z.string().min(1).nullable().optional(),
  provider: z.enum(['VNPAY', 'MOMO', 'VIETQR', 'COD', 'CASH', 'POS_CARD']).optional(),
  refundAmountVnd: z.number().int().positive(),
  reason: z.string().min(1),
  cancelledBy: z.string().min(1).optional(),
  cancelledAt: z.string().datetime(),
});
export type OrderCancelledPaidPayload = z.infer<typeof OrderCancelledPaidPayloadSchema>;

export const OrderItemCancelledPaidPayloadSchema = z.object({
  orderId: z.string().min(1),
  orderCode: z.string().min(1),
  orderItemId: z.string().min(1),
  skuId: z.string().min(1),
  cancelledQty: z.number().int().positive(),
  paymentId: z.string().min(1).optional(),
  customerId: z.string().min(1).nullable().optional(),
  provider: z.enum(['VNPAY', 'MOMO', 'VIETQR', 'COD', 'CASH', 'POS_CARD']).optional(),
  refundAmountVnd: z.number().int().positive(),
  reason: z.string().min(1),
  cancelledBy: z.string().min(1).optional(),
  cancelledAt: z.string().datetime(),
});
export type OrderItemCancelledPaidPayload = z.infer<typeof OrderItemCancelledPaidPayloadSchema>;

export const OrderCodCollectedPayloadSchema = z.object({
  orderId: z.string().min(1),
  orderCode: z.string().min(1),
  shipmentId: z.string().min(1).optional(),
  paymentId: z.string().min(1).optional(),
  carrier: z.string().min(1).optional(),
  amountVnd: z.number().int().nonnegative(),
  gatewayFeeVnd: z.number().int().nonnegative().optional(),
  netSettledVnd: z.number().int().optional(),
  collectedAt: z.string().datetime(),
});
export type OrderCodCollectedPayload = z.infer<typeof OrderCodCollectedPayloadSchema>;

export const RmaQcCompletedPayloadSchema = z.object({
  rmaId: z.string().min(1),
  orderId: z.string().min(1),
  orderCode: z.string().min(1).optional(),
  orderItemId: z.string().min(1).optional(),
  warehouseId: z.string().min(1).optional(),
  warehouseCode: z.string().min(1),
  inspectorId: z.string().min(1),
  skuId: z.string().min(1),
  skuCode: z.string().min(1).optional(),
  qty: z.number().int().positive(),
  restockable: z.boolean(),
  unitCostSnapshotVnd: z.number().int().nonnegative(),
  restockCogsReversalVnd: z.number().int().nonnegative().optional(),
  rmaShrinkageLossVnd: z.number().int().nonnegative().optional(),
  supplierBatchCode: z.string().max(64).nullable().optional(),
  refundAmountVnd: z.number().int().nonnegative().optional(),
  note: z.string().max(500).optional(),
  inspectedAt: z.string().datetime(),
});
export type RmaQcCompletedPayload = z.infer<typeof RmaQcCompletedPayloadSchema>;

export const RmaRefundLineItemPayloadSchema = z.object({
  orderItemId: z.string().min(1).optional(),
  skuId: z.string().min(1).optional(),
  skuCode: z.string().min(1).optional(),
  itemName: z.string().min(1),
  productName: z.string().min(1).optional(),
  qty: z.number().int().positive(),
  unitPriceVnd: z.number().int().nonnegative(),
  netRefundableUnitVnd: z.number().int().nonnegative().optional(),
  refundLineVnd: z.number().int().nonnegative(),
});
export type RmaRefundLineItemPayload = z.infer<typeof RmaRefundLineItemPayloadSchema>;

export const RmaRefundApprovedPayloadSchema = z.object({
  rmaId: z.string().min(1),
  rmaCode: z.string().min(1).optional(),
  orderId: z.string().min(1),
  orderCode: z.string().min(1).optional(),
  customerId: z.string().min(1).nullable().optional(),
  customerEmail: z.string().email().nullable().optional(),
  customerPhone: z.string().nullable().optional(),
  paymentId: z.string().min(1).optional(),
  refundAmountVnd: z.number().int().positive(),
  isPartialRefund: z.boolean().optional(),
  rmaItems: z.array(RmaRefundLineItemPayloadSchema).optional(),
  affiliateCode: z.string().nullable().optional(),
  referralCode: z.string().nullable().optional(),
  loyaltyPointsUsed: z.number().int().nonnegative().optional(),
  loyaltyDiscountVnd: z.number().int().nonnegative().optional(),
  approvedBy: z.string().min(1).optional(),
  reason: z.string().max(500).optional(),
  approvedAt: z.string().datetime(),
});
export type RmaRefundApprovedPayload = z.infer<typeof RmaRefundApprovedPayloadSchema>;

export const InventoryWacUpdatedPayloadSchema = z.object({
  skuId: z.string().min(1),
  skuCode: z.string().min(1).optional(),
  warehouseId: z.string().min(1).optional(),
  warehouseCode: z.string().min(1).optional(),
  previousWacVnd: z.number().int().nonnegative().optional(),
  weightedAvgCostVnd: z.number().int().nonnegative(),
  onHandQty: z.number().int().nonnegative(),
  totalInventoryValueVnd: z.number().int().nonnegative(),
  lastGrnUnitCostVnd: z.number().int().nonnegative().optional(),
  sourceGrnId: z.string().min(1).optional(),
  updatedAt: z.string().datetime(),
});
export type InventoryWacUpdatedPayload = z.infer<typeof InventoryWacUpdatedPayloadSchema>;

export const PaymentExpiredPayloadSchema = z.object({
  paymentId: z.string().min(1),
  orderId: z.string().min(1),
  provider: z.enum(['VNPAY', 'MOMO', 'VIETQR']),
  expiredAt: z.string().datetime(),
});
export type PaymentExpiredPayload = z.infer<typeof PaymentExpiredPayloadSchema>;

export const PaymentLateDetectedPayloadSchema = z.object({
  paymentId: z.string().min(1),
  orderId: z.string().min(1),
  provider: z.enum(['VNPAY', 'MOMO', 'VIETQR']),
  providerTransactionId: z.string().min(1),
  amountVnd: z.number().int().nonnegative(),
  detectedAt: z.string().datetime(),
  recommendedAction: z.enum(['MANUAL_RECONCILE', 'AUTO_REFUND_REVIEW']),
});
export type PaymentLateDetectedPayload = z.infer<typeof PaymentLateDetectedPayloadSchema>;

export const RmaRequestedPayloadSchema = z.object({
  rmaId: z.string().min(1),
  orderId: z.string().min(1),
  customerId: z.string().min(1),
  rmaType: z.enum(['SIZE_EXCHANGE', 'RETURN_REFUND', 'DEFECT_REPLACEMENT']),
  reasonCode: z.enum(['TOO_SMALL', 'TOO_LARGE', 'STYLE_MISMATCH', 'DEFECTIVE', 'OTHER']),
  originalSkuCode: z.string().min(1),
  requestedReplacementSkuCode: z.string().min(1).optional(),
  quantity: z.number().int().positive(),
});
export type RmaRequestedPayload = z.infer<typeof RmaRequestedPayloadSchema>;

export const RmaQcPassedPayloadSchema = z.object({
  rmaId: z.string().min(1),
  orderId: z.string().min(1),
  warehouseId: z.string().min(1),
  inspectorId: z.string().min(1),
  returnedSkuCode: z.string().min(1),
  restockable: z.boolean(),
  replacementSkuCode: z.string().min(1).optional(),
  refundAmountVnd: z.number().int().nonnegative().optional(),
  inspectedAt: z.string().datetime(),
});
export type RmaQcPassedPayload = z.infer<typeof RmaQcPassedPayloadSchema>;

// ============================================================================
// 1B. Stage 5 v9.0 Catalog -> Inventory Sync Payloads
// ============================================================================

export const CatalogVariantsCreatedPayloadSchema = z.object({
  productId: z.string().uuid(),
  productSlug: z.string().min(1),
  productName: z.string().min(1),
  status: z.string().default('DRAFT'),
  licenseId: z.string().nullable().optional(),
  licenseExpiresAt: z.string().nullable().optional(),
  variants: z.array(
    z.object({
      variantId: z.string().uuid(),
      colorName: z.string().min(1),
      colorHex: z.string().min(1),
      skus: z.array(
        z.object({
          skuId: z.string().uuid(),
          skuCode: z.string().min(1),
          sizeCode: z.string().min(1),
          basePriceVnd: z.number().int().nonnegative(),
          costPriceVnd: z.number().int().nonnegative().default(0),
        }),
      ),
    }),
  ),
  createdAt: z.string().datetime(),
});
export type CatalogVariantsCreatedPayload = z.infer<typeof CatalogVariantsCreatedPayloadSchema>;

export const InventoryStockAvailabilityChangedPayloadSchema = z.object({
  skuId: z.string().min(1),
  skuCode: z.string().min(1).optional(),
  warehouseId: z.string().min(1).optional(),
  availableQty: z.number().int().nonnegative(),
  inStock: z.boolean(),
  occurredAt: z.string().datetime(),
});
export type InventoryStockAvailabilityChangedPayload = z.infer<
  typeof InventoryStockAvailabilityChangedPayloadSchema
>;

// ============================================================================
// 2. B2B Procurement / Media / Reviews Event Payloads
// ============================================================================

export const MediaAssetProcessedPayloadSchema = z.object({
  assetId: z.string().min(1),
  productId: z.string().min(1),
  variantId: z.string().min(1).optional(),
  bucket: z.enum(['atelier-public', 'atelier-garments', 'atelier-private-tryon']),
  objectKey: z.string().min(1),
  assetType: z.enum(['RACK_FRONT', 'RACK_BACK', 'GARMENT_FLAT_TRYON', 'LOOKBOOK', 'STUDIO_LAYER']),
  widthPx: z.number().int().positive(),
  heightPx: z.number().int().positive(),
  hasAlphaChannel: z.boolean(),
  autoAttachAsTryOnGarment: z.literal(false).default(false),
  requiresHumanApproval: z.boolean().default(true),
});
export type MediaAssetProcessedPayload = z.infer<typeof MediaAssetProcessedPayloadSchema>;

export const ProcurementPoSubmittedPayloadSchema = z.object({
  poId: z.string().min(1),
  poNumber: z.string().min(1),
  supplierId: z.string().min(1),
  approvedByUserId: z.string().min(1),
  items: z.array(
    z.object({
      skuCode: z.string().min(1),
      orderedQty: z.number().int().positive(),
    }),
  ),
  expectedDeliveryDate: z.string(),
  submittedAt: z.string().datetime(),
});
export type ProcurementPoSubmittedPayload = z.infer<typeof ProcurementPoSubmittedPayloadSchema>;

export const ProcurementPoConfirmedPayloadSchema = z.object({
  poId: z.string().min(1),
  poNumber: z.string().min(1),
  supplierId: z.string().min(1),
  confirmedBySupplierUserId: z.string().min(1),
  confirmedDeliveryDate: z.string(),
  confirmedAt: z.string().datetime(),
});
export type ProcurementPoConfirmedPayload = z.infer<typeof ProcurementPoConfirmedPayloadSchema>;

export const InventoryStockReplenishedPayloadSchema = z.object({
  grnId: z.string().min(1).optional(),
  poId: z.string().min(1).optional(),
  warehouseId: z.string().min(1).optional(),
  warehouseCode: z.string().min(1).optional(),
  supplierId: z.string().min(1).optional(),
  skuId: z.string().min(1).optional(),
  productId: z.string().min(1).optional(),
  skuCode: z.string().min(1).optional(),
  sizeCode: z.string().min(1).optional(),
  availableQty: z.number().int().nonnegative().optional(),
  source: z.string().min(1).optional(),
  items: z
    .array(
      z.object({
        skuId: z.string().min(1).optional(),
        productId: z.string().min(1).optional(),
        skuCode: z.string().min(1),
        sizeCode: z.string().min(1).optional(),
        receivedQty: z.number().int().positive(),
        availableQty: z.number().int().nonnegative().optional(),
      }),
    )
    .optional(),
  replenishedAt: z.string().datetime().optional(),
});
export type InventoryStockReplenishedPayload = z.infer<
  typeof InventoryStockReplenishedPayloadSchema
>;

export const ReviewFitStatsAggregatedPayloadSchema = z.object({
  productId: z.string().min(1),
  totalVerifiedReviews: z.number().int().nonnegative(),
  averageRating: z.number().min(0).max(5),
  fitDistribution: z.object({
    runsSmallPct: z.number().min(0).max(100),
    trueToSizePct: z.number().min(0).max(100),
    runsLargePct: z.number().min(0).max(100),
  }),
  aggregatedAt: z.string().datetime(),
});
export type ReviewFitStatsAggregatedPayload = z.infer<typeof ReviewFitStatsAggregatedPayloadSchema>;

// ============================================================================
// 3. AI Virtual Try-On Event Payloads
// ============================================================================

export const TryOnJobQueuedPayloadSchema = z.object({
  jobId: z.string().min(1),
  sessionId: z.string().min(1),
  customerId: z.string().min(1).optional(),
  productId: z.string().min(1),
  skuCode: z.string().min(1),
  garmentCategory: z.enum(['UPPER_BODY', 'LOWER_BODY', 'DRESS', 'OUTERWEAR']),
  provider: z.enum(['mock', 'fal']),
  queuedAt: z.string().datetime(),
});
export type TryOnJobQueuedPayload = z.infer<typeof TryOnJobQueuedPayloadSchema>;

export const TryOnJobProgressPayloadSchema = z.object({
  jobId: z.string().min(1),
  sessionId: z.string().min(1),
  stage: z.enum(['VALIDATING', 'POSE_ESTIMATION', 'WARPING', 'RENDERING', 'UPLOADING']),
  progressPct: z.number().int().min(0).max(100),
  updatedAt: z.string().datetime(),
});
export type TryOnJobProgressPayload = z.infer<typeof TryOnJobProgressPayloadSchema>;

export const TryOnJobCompletedPayloadSchema = z.object({
  jobId: z.string().min(1),
  sessionId: z.string().min(1),
  productId: z.string().min(1),
  skuCode: z.string().min(1),
  resultObjectKey: z.string().min(1),
  bucket: z.literal('atelier-private-tryon'),
  expiresAt: z.string().datetime(),
  latencyMs: z.number().int().nonnegative(),
  estimatedCostUsd: z.number().nonnegative(),
  completedAt: z.string().datetime(),
});
export type TryOnJobCompletedPayload = z.infer<typeof TryOnJobCompletedPayloadSchema>;

export const TryOnJobFailedPayloadSchema = z.object({
  jobId: z.string().min(1),
  sessionId: z.string().min(1),
  errorCode: z.string().min(1),
  reason: z.string().min(1),
  retryable: z.boolean(),
  failedAt: z.string().datetime(),
});
export type TryOnJobFailedPayload = z.infer<typeof TryOnJobFailedPayloadSchema>;

export const TryOnMediaPurgedPayloadSchema = z.object({
  jobId: z.string().min(1),
  bucket: z.literal('atelier-private-tryon'),
  purgedObjectKeys: z.array(z.string().min(1)),
  purgeReason: z.enum(['TTL_EXPIRED', 'USER_DELETED', 'PRIVACY_SWEEP']),
  purgedAt: z.string().datetime(),
});
export type TryOnMediaPurgedPayload = z.infer<typeof TryOnMediaPurgedPayloadSchema>;

// ============================================================================
// 4. Stage 7: Purchase Receipts & Vietnam E-Invoice (NĐ 123 / TT 78) Payloads
// ============================================================================

export const ReceiptIssuedPayloadSchema = z.object({
  receiptId: z.string().min(1),
  receiptNumber: z.string().min(1),
  receiptType: z.enum(['PAYMENT', 'COD_COLLECTED', 'REFUND_VOUCHER']),
  orderId: z.string().min(1),
  orderCode: z.string().min(1),
  paymentTxId: z.string().nullable().optional(),
  rmaId: z.string().nullable().optional(),
  amountVnd: z.number().int(),
  paymentMethod: z.string().min(1),
  buyerEmail: z.string().email().nullable().optional(),
  customerEmail: z.string().email().nullable().optional(),
  buyerName: z.string().nullable().optional(),
  customerName: z.string().nullable().optional(),
  customerPhone: z.string().nullable().optional(),
  publicVerifyToken: z.string().min(1),
  publicVerifyUrl: z.string().min(1).optional(),
  verifyUrl: z.string().min(1).optional(),
  pdfObjectKey: z.string().nullable().optional(),
  pdfUrl: z.string().nullable().optional(),
  paidAt: z.string().datetime(),
  issuedAt: z.string().datetime(),
});
export type ReceiptIssuedPayload = z.infer<typeof ReceiptIssuedPayloadSchema>;

export const EInvoiceIssuedPayloadSchema = z.object({
  einvoiceId: z.string().min(1),
  orderId: z.string().min(1),
  orderCode: z.string().min(1),
  invoiceKind: z
    .enum(['ORIGINAL', 'ADJUSTMENT_DECREASE', 'ADJUSTMENT_INCREASE', 'REPLACEMENT'])
    .default('ORIGINAL'),
  formCode: z.string().min(1),
  symbol: z.string().min(1),
  invoiceNumber: z.string().min(1),
  cqtCode: z.string().min(1),
  lookupCode: z.string().min(1).optional(),
  buyerType: z.enum(['PERSONAL', 'CORPORATE']).optional(),
  buyerCompanyName: z.string().nullable().optional(),
  buyerFullName: z.string().nullable().optional(),
  buyerTaxCode: z.string().nullable().optional(),
  buyerEmail: z.string().email().nullable().optional(),
  customerEmail: z.string().email().nullable().optional(),
  customerPhone: z.string().nullable().optional(),
  subtotalBeforeVatVnd: z.number().int(),
  vatRatePct: z.number().min(0).max(20),
  vatAmountVnd: z.number().int(),
  grandTotalVnd: z.number().int(),
  xmlSha256: z.string().min(1).optional(),
  pdfObjectKey: z.string().nullable().optional(),
  xmlObjectKey: z.string().nullable().optional(),
  pdfUrl: z.string().nullable().optional(),
  xmlUrl: z.string().nullable().optional(),
  issuedAt: z.string().datetime(),
});
export type EInvoiceIssuedPayload = z.infer<typeof EInvoiceIssuedPayloadSchema>;

export const EInvoiceAdjustedPayloadSchema = z.object({
  einvoiceId: z.string().min(1),
  parentEinvoiceId: z.string().min(1),
  parentSymbol: z.string().min(1),
  parentInvoiceNumber: z.string().min(1),
  parentIssuedDate: z.string().min(1),
  orderId: z.string().min(1),
  orderCode: z.string().min(1),
  rmaId: z.string().nullable().optional(),
  invoiceKind: z.enum(['ADJUSTMENT_DECREASE', 'ADJUSTMENT_INCREASE', 'REPLACEMENT']),
  formCode: z.string().min(1),
  symbol: z.string().min(1),
  invoiceNumber: z.string().min(1),
  cqtCode: z.string().min(1),
  lookupCode: z.string().min(1).optional(),
  buyerCompanyName: z.string().nullable().optional(),
  buyerFullName: z.string().nullable().optional(),
  buyerTaxCode: z.string().nullable().optional(),
  buyerEmail: z.string().email().nullable().optional(),
  customerEmail: z.string().email().nullable().optional(),
  customerPhone: z.string().nullable().optional(),
  adjustmentAmountVnd: z.number().int(),
  subtotalBeforeVatVnd: z.number().int().optional(),
  vatAmountVnd: z.number().int().optional(),
  grandTotalVnd: z.number().int(),
  adjustmentReason: z.string().min(1),
  pdfUrl: z.string().nullable().optional(),
  xmlUrl: z.string().nullable().optional(),
  issuedAt: z.string().datetime(),
});
export type EInvoiceAdjustedPayload = z.infer<typeof EInvoiceAdjustedPayloadSchema>;

export const EInvoiceCancelledPayloadSchema = z.object({
  einvoiceId: z.string().min(1),
  orderId: z.string().min(1),
  orderCode: z.string().min(1),
  formCode: z.string().min(1),
  symbol: z.string().min(1),
  invoiceNumber: z.string().min(1),
  cqtCode: z.string().nullable().optional(),
  form04ssRef: z.string().min(1),
  buyerEmail: z.string().email().nullable().optional(),
  reason: z.string().min(1),
  cancelledBy: z.string().nullable().optional(),
  cancelledAt: z.string().datetime(),
});
export type EInvoiceCancelledPayload = z.infer<typeof EInvoiceCancelledPayloadSchema>;

// ============================================================================
// 5. Stage 8: Marketing Growth, Flash Sale, Loyalty & Affiliate Event Payloads
// ============================================================================

export const CatalogPriceDroppedPayloadSchema = z.object({
  productId: z.string().min(1),
  productSlug: z.string().min(1).optional(),
  productName: z.string().min(1).optional(),
  skuId: z.string().min(1).optional(),
  skuCode: z.string().min(1).optional(),
  previousPriceVnd: z.number().int().nonnegative(),
  newPriceVnd: z.number().int().nonnegative(),
  dropPct: z.number().min(0).max(100).optional(),
  imageUrl: z.string().nullable().optional(),
  droppedAt: z.string().datetime(),
});
export type CatalogPriceDroppedPayload = z.infer<typeof CatalogPriceDroppedPayloadSchema>;

export const FlashSaleActivatedItemPayloadSchema = z.object({
  productId: z.string().min(1),
  skuId: z.string().min(1),
  skuCode: z.string().min(1).optional(),
  originalPriceVnd: z.number().int().nonnegative(),
  flashPriceVnd: z.number().int().nonnegative(),
  flashQuota: z.number().int().positive(),
});
export type FlashSaleActivatedItemPayload = z.infer<typeof FlashSaleActivatedItemPayloadSchema>;

export const FlashSaleActivatedPayloadSchema = z.object({
  flashSaleId: z.string().min(1),
  campaignId: z.string().nullable().optional(),
  name: z.string().min(1),
  startsAt: z.string(),
  endsAt: z.string(),
  items: z.array(FlashSaleActivatedItemPayloadSchema).default([]),
  activatedAt: z.string().datetime(),
});
export type FlashSaleActivatedPayload = z.infer<typeof FlashSaleActivatedPayloadSchema>;

export const LoyaltyPointsChangedPayloadSchema = z.object({
  userId: z.string().min(1),
  txType: z.enum([
    'EARN_ORDER',
    'EARN_REVIEW',
    'EARN_REFERRAL',
    'REDEEM_CHECKOUT',
    'CLAWBACK_RMA',
    'EXPIRE',
    'ADMIN_ADJUST',
  ]),
  pointsDelta: z.number().int(),
  balanceAfter: z.number().int().nonnegative(),
  currentTier: z.enum(['BRONZE', 'SILVER', 'GOLD', 'DIAMOND']).optional(),
  previousTier: z.enum(['BRONZE', 'SILVER', 'GOLD', 'DIAMOND']).optional(),
  orderId: z.string().nullable().optional(),
  orderCode: z.string().nullable().optional(),
  reason: z.string().nullable().optional(),
  idempotencyKey: z.string().min(1).optional(),
  occurredAt: z.string().datetime(),
});
export type LoyaltyPointsChangedPayload = z.infer<typeof LoyaltyPointsChangedPayloadSchema>;

export const AffiliateCommissionRecordedPayloadSchema = z.object({
  commissionId: z.string().min(1),
  affiliateId: z.string().min(1),
  affiliateCode: z.string().min(1),
  orderId: z.string().min(1),
  orderCode: z.string().min(1),
  customerId: z.string().nullable().optional(),
  netOrderBasisVnd: z.number().int().nonnegative(),
  commissionRateBps: z.number().int().min(0).max(5000),
  commissionAmountVnd: z.number().int().nonnegative(),
  status: z.enum(['PENDING', 'APPROVED', 'PAID', 'CLAWBACK_RMA', 'CANCELLED']),
  unlockAfterAt: z.string().nullable().optional(),
  recordedAt: z.string().datetime(),
});
export type AffiliateCommissionRecordedPayload = z.infer<
  typeof AffiliateCommissionRecordedPayloadSchema
>;

export const STAGE5_DOMAIN_EVENT_SCHEMAS = {
  [EVENT_NAMES.CATALOG_VARIANTS_CREATED]: CatalogVariantsCreatedPayloadSchema,
  [EVENT_NAMES.PAYMENT_SUCCEEDED]: PaymentSucceededPayloadSchema,
  [EVENT_NAMES.PAYMENT_LATE_SUCCEEDED]: PaymentLateSucceededPayloadSchema,
  [EVENT_NAMES.SHIPPING_STATUS_UPDATED]: ShippingStatusUpdatedPayloadSchema,
  [EVENT_NAMES.ORDER_SHIPPED]: OrderShippedPayloadSchema,
  [EVENT_NAMES.ORDER_CANCELLED]: OrderCancelledPayloadSchema,
  [EVENT_NAMES.ORDER_CANCELLED_PAID]: OrderCancelledPaidPayloadSchema,
  [EVENT_NAMES.ORDER_COD_COLLECTED]: OrderCodCollectedPayloadSchema,
  [EVENT_NAMES.RMA_QC_COMPLETED]: RmaQcCompletedPayloadSchema,
  [EVENT_NAMES.RMA_REFUND_APPROVED]: RmaRefundApprovedPayloadSchema,
  [EVENT_NAMES.INVENTORY_WAC_UPDATED]: InventoryWacUpdatedPayloadSchema,
  [EVENT_NAMES.INVENTORY_STOCK_AVAILABILITY_CHANGED]: InventoryStockAvailabilityChangedPayloadSchema,
} as const;

export const STAGE7_DOMAIN_EVENT_SCHEMAS = {
  [EVENT_NAMES.RECEIPT_ISSUED]: ReceiptIssuedPayloadSchema,
  [EVENT_NAMES.EINVOICE_ISSUED]: EInvoiceIssuedPayloadSchema,
  [EVENT_NAMES.EINVOICE_ADJUSTED]: EInvoiceAdjustedPayloadSchema,
  [EVENT_NAMES.EINVOICE_CANCELLED]: EInvoiceCancelledPayloadSchema,
} as const;

export const STAGE8_DOMAIN_EVENT_SCHEMAS = {
  [EVENT_NAMES.INVENTORY_STOCK_REPLENISHED]: InventoryStockReplenishedPayloadSchema,
  [EVENT_NAMES.CATALOG_PRICE_DROPPED]: CatalogPriceDroppedPayloadSchema,
  [EVENT_NAMES.FLASH_SALE_ACTIVATED]: FlashSaleActivatedPayloadSchema,
  [EVENT_NAMES.LOYALTY_POINTS_CHANGED]: LoyaltyPointsChangedPayloadSchema,
  [EVENT_NAMES.AFFILIATE_COMMISSION_RECORDED]: AffiliateCommissionRecordedPayloadSchema,
} as const;

export const DomainEventSchemas = {
  [EVENT_NAMES.CATALOG_VARIANTS_CREATED]: CatalogVariantsCreatedPayloadSchema,
  [EVENT_NAMES.ORDER_CREATED]: OrderCreatedPayloadSchema,
  [EVENT_NAMES.ORDER_SHIPPED]: OrderShippedPayloadSchema,
  [EVENT_NAMES.ORDER_CANCELLED]: OrderCancelledPayloadSchema,
  [EVENT_NAMES.ORDER_CANCELLED_PAID]: OrderCancelledPaidPayloadSchema,
  [EVENT_NAMES.ORDER_ITEM_CANCELLED_PAID]: OrderItemCancelledPaidPayloadSchema,
  [EVENT_NAMES.ORDER_COD_COLLECTED]: OrderCodCollectedPayloadSchema,
  [EVENT_NAMES.SHIPPING_STATUS_UPDATED]: ShippingStatusUpdatedPayloadSchema,
  [EVENT_NAMES.INVENTORY_STOCK_RESERVED]: InventoryStockReservedPayloadSchema,
  [EVENT_NAMES.INVENTORY_STOCK_RESERVE_FAILED]: InventoryStockReserveFailedPayloadSchema,
  [EVENT_NAMES.INVENTORY_WAC_UPDATED]: InventoryWacUpdatedPayloadSchema,
  [EVENT_NAMES.INVENTORY_STOCK_AVAILABILITY_CHANGED]: InventoryStockAvailabilityChangedPayloadSchema,
  [EVENT_NAMES.PAYMENT_SUCCEEDED]: PaymentSucceededPayloadSchema,
  [EVENT_NAMES.PAYMENT_LATE_SUCCEEDED]: PaymentLateSucceededPayloadSchema,
  [EVENT_NAMES.PAYMENT_EXPIRED]: PaymentExpiredPayloadSchema,
  [EVENT_NAMES.PAYMENT_LATE_DETECTED]: PaymentLateDetectedPayloadSchema,
  [EVENT_NAMES.RMA_REQUESTED]: RmaRequestedPayloadSchema,
  [EVENT_NAMES.RMA_QC_PASSED]: RmaQcPassedPayloadSchema,
  [EVENT_NAMES.RMA_QC_COMPLETED]: RmaQcCompletedPayloadSchema,
  [EVENT_NAMES.RMA_REFUND_APPROVED]: RmaRefundApprovedPayloadSchema,
  [EVENT_NAMES.MEDIA_ASSET_PROCESSED]: MediaAssetProcessedPayloadSchema,
  [EVENT_NAMES.PROCUREMENT_PO_SUBMITTED]: ProcurementPoSubmittedPayloadSchema,
  [EVENT_NAMES.PROCUREMENT_PO_CONFIRMED]: ProcurementPoConfirmedPayloadSchema,
  [EVENT_NAMES.INVENTORY_STOCK_REPLENISHED]: InventoryStockReplenishedPayloadSchema,
  [EVENT_NAMES.REVIEW_FIT_STATS_AGGREGATED]: ReviewFitStatsAggregatedPayloadSchema,
  [EVENT_NAMES.TRYON_JOB_QUEUED]: TryOnJobQueuedPayloadSchema,
  [EVENT_NAMES.TRYON_JOB_PROGRESS]: TryOnJobProgressPayloadSchema,
  [EVENT_NAMES.TRYON_JOB_COMPLETED]: TryOnJobCompletedPayloadSchema,
  [EVENT_NAMES.TRYON_JOB_FAILED]: TryOnJobFailedPayloadSchema,
  [EVENT_NAMES.TRYON_MEDIA_PURGED]: TryOnMediaPurgedPayloadSchema,
  [EVENT_NAMES.RECEIPT_ISSUED]: ReceiptIssuedPayloadSchema,
  [EVENT_NAMES.EINVOICE_ISSUED]: EInvoiceIssuedPayloadSchema,
  [EVENT_NAMES.EINVOICE_ADJUSTED]: EInvoiceAdjustedPayloadSchema,
  [EVENT_NAMES.EINVOICE_CANCELLED]: EInvoiceCancelledPayloadSchema,
  [EVENT_NAMES.CATALOG_PRICE_DROPPED]: CatalogPriceDroppedPayloadSchema,
  [EVENT_NAMES.FLASH_SALE_ACTIVATED]: FlashSaleActivatedPayloadSchema,
  [EVENT_NAMES.LOYALTY_POINTS_CHANGED]: LoyaltyPointsChangedPayloadSchema,
  [EVENT_NAMES.AFFILIATE_COMMISSION_RECORDED]: AffiliateCommissionRecordedPayloadSchema,
} as const;
