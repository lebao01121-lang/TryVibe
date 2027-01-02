import { z } from 'zod';
import { ExchangePolicySchema, WarrantyPolicySchema } from './catalog';
import { PaymentIntentResponseDtoSchema } from './payment-promo';
import { BuyerVatInfoSchema } from './vietnam-tax';

export const ShippingMethod = {
  GHN: 'GHN',
  GHTK: 'GHTK',
  AHAMOVE_2H: 'AHAMOVE_2H',
  VIETTEL_POST: 'VIETTEL_POST',
  PICKUP: 'PICKUP',
} as const;
export type ShippingMethod = (typeof ShippingMethod)[keyof typeof ShippingMethod];
export const ShippingMethodSchema = z.enum([
  ShippingMethod.GHN,
  ShippingMethod.GHTK,
  ShippingMethod.AHAMOVE_2H,
  ShippingMethod.VIETTEL_POST,
  ShippingMethod.PICKUP,
]);

export const PaymentMethod = {
  VIETQR: 'VIETQR',
  VNPAY: 'VNPAY',
  MOMO: 'MOMO',
  COD: 'COD',
  CASH: 'CASH',
  POS_CARD: 'POS_CARD',
} as const;
export type PaymentMethod = (typeof PaymentMethod)[keyof typeof PaymentMethod];
export const PaymentMethodSchema = z.enum([
  PaymentMethod.VIETQR,
  PaymentMethod.VNPAY,
  PaymentMethod.MOMO,
  PaymentMethod.COD,
  PaymentMethod.CASH,
  PaymentMethod.POS_CARD,
]);

export const OrderChannel = {
  STOREFRONT: 'STOREFRONT',
  SHOWROOM_POS: 'SHOWROOM_POS',
  TELESALE: 'TELESALE',
  ZALO_OA: 'ZALO_OA',
  TIKTOK_SHOP: 'TIKTOK_SHOP',
  SHOPEE_SHOP: 'SHOPEE_SHOP',
  FACEBOOK_MESSENGER: 'FACEBOOK_MESSENGER',
  KOL_SEEDING: 'KOL_SEEDING',
  DRAFT: 'DRAFT',
} as const;
export type OrderChannel = (typeof OrderChannel)[keyof typeof OrderChannel];
export const OrderChannelSchema = z.enum([
  OrderChannel.STOREFRONT,
  OrderChannel.SHOWROOM_POS,
  OrderChannel.TELESALE,
  OrderChannel.ZALO_OA,
  OrderChannel.TIKTOK_SHOP,
  OrderChannel.SHOPEE_SHOP,
  OrderChannel.FACEBOOK_MESSENGER,
  OrderChannel.KOL_SEEDING,
  OrderChannel.DRAFT,
]);

export const OrderStatus = {
  PENDING_RESERVATION: 'PENDING_RESERVATION',
  FAILED_OUT_OF_STOCK: 'FAILED_OUT_OF_STOCK',
  AWAITING_PAYMENT: 'AWAITING_PAYMENT',
  CONFIRMED: 'CONFIRMED',
  PACKING: 'PACKING',
  SHIPPED: 'SHIPPED',
  DELIVERED: 'DELIVERED',
  COMPLETED: 'COMPLETED',
  CANCELLED: 'CANCELLED',
  LATE_PAYMENT_NEEDS_REFUND: 'LATE_PAYMENT_NEEDS_REFUND',
} as const;
export type OrderStatus = (typeof OrderStatus)[keyof typeof OrderStatus];
export const OrderStatusSchema = z.enum([
  OrderStatus.PENDING_RESERVATION,
  OrderStatus.FAILED_OUT_OF_STOCK,
  OrderStatus.AWAITING_PAYMENT,
  OrderStatus.CONFIRMED,
  OrderStatus.PACKING,
  OrderStatus.SHIPPED,
  OrderStatus.DELIVERED,
  OrderStatus.COMPLETED,
  OrderStatus.CANCELLED,
  OrderStatus.LATE_PAYMENT_NEEDS_REFUND,
]);

export const ShipmentStatus = {
  READY_TO_PICK: 'READY_TO_PICK',
  PICKED: 'PICKED',
  IN_TRANSIT: 'IN_TRANSIT',
  DELIVERED: 'DELIVERED',
  DELIVERY_FAILED: 'DELIVERY_FAILED',
} as const;
export type ShipmentStatus = (typeof ShipmentStatus)[keyof typeof ShipmentStatus];
export const ShipmentStatusSchema = z.enum([
  ShipmentStatus.READY_TO_PICK,
  ShipmentStatus.PICKED,
  ShipmentStatus.IN_TRANSIT,
  ShipmentStatus.DELIVERED,
  ShipmentStatus.DELIVERY_FAILED,
]);

export const ShippingAddressSnapshotSchema = z.object({
  recipientName: z.string().trim().min(1).max(120),
  phone: z.string().trim().min(8).max(20),
  provinceName: z.string().trim().min(1).max(120),
  districtName: z.string().trim().min(1).max(120),
  wardName: z.string().trim().min(1).max(120),
  streetLine: z.string().trim().min(1).max(255),
  provinceCode: z.string().trim().max(32).optional(),
  districtCode: z.string().trim().max(32).optional(),
  wardCode: z.string().trim().max(32).optional(),
});
export type ShippingAddressSnapshot = z.infer<typeof ShippingAddressSnapshotSchema>;

export const CheckoutItemInputSchema = z.object({
  skuId: z.string().min(1),
  qty: z.number().int().positive().max(99),
  bundleGroupId: z.string().min(1).nullable().optional(),
  fromAiTryon: z.boolean().optional(),
});
export type CheckoutItemInput = z.infer<typeof CheckoutItemInputSchema>;

/**
 * Checkout payload intentionally accepts ZERO price fields from client;
 * order-rma always resolves authoritative prices from catalog-lookbook.
 */
export const CheckoutSubmitDtoSchema = z.object({
  shippingAddress: ShippingAddressSnapshotSchema,
  shippingMethod: ShippingMethodSchema,
  deliveryDate: z.string().max(32).nullable().optional(),
  deliverySlot: z.string().max(64).nullable().optional(),
  paymentMethod: PaymentMethodSchema,
  voucherCode: z.string().trim().max(64).nullable().optional(),
  promoCode: z.string().trim().max(64).nullable().optional(),
  shippingPromoCode: z.string().trim().max(64).nullable().optional(),
  loyaltyPointsUsed: z.coerce.number().int().nonnegative().optional(),
  utmSource: z.string().trim().max(80).nullable().optional(),
  utmMedium: z.string().trim().max(80).nullable().optional(),
  utmCampaign: z.string().trim().max(120).nullable().optional(),
  utmContent: z.string().trim().max(120).nullable().optional(),
  affiliateCode: z.string().trim().max(40).nullable().optional(),
  referralCode: z.string().trim().max(40).nullable().optional(),
  landingPath: z.string().trim().max(1000).nullable().optional(),
  packagingOptionId: z.string().min(1).nullable().optional(),
  giftNote: z.string().max(140).nullable().optional(),
  customerEmail: z.string().trim().email().nullable().optional(),
  vatInvoiceRequested: z.boolean().optional(),
  buyerVatInfo: BuyerVatInfoSchema.nullable().optional(),
  items: z.array(CheckoutItemInputSchema).min(1).max(50).optional(),
});
export type CheckoutSubmitDTO = z.infer<typeof CheckoutSubmitDtoSchema>;
export type CheckoutSubmitDto = CheckoutSubmitDTO;

export const OrderItemDtoSchema = z.object({
  id: z.string().min(1),
  orderId: z.string().min(1),
  productId: z.string().min(1),
  variantId: z.string().min(1),
  skuId: z.string().min(1),
  skuCode: z.string().min(1),
  productName: z.string().min(1),
  colorName: z.string().min(1),
  sizeCode: z.string().min(1),
  imageUrl: z.string().nullable(),
  unitPriceVnd: z.number().int().nonnegative(),
  allocatedDiscountVnd: z.number().int().nonnegative(),
  netRefundableUnitVnd: z.number().int().nonnegative(),
  qty: z.number().int().positive(),
  cancelledQty: z.number().int().nonnegative().optional(),
  bundleGroupId: z.string().nullable(),
  isReturnable: z.boolean(),
  warrantyDays: z.number().int().nonnegative().optional(),
  warrantyPolicy: WarrantyPolicySchema.optional(),
  exchangePolicy: ExchangePolicySchema.optional(),
  appliedMarkdownPct: z.number().min(0).max(100).optional(),
  supplierBatchCode: z.string().nullable().optional(),
  assignedWarehouseCode: z.string().nullable().optional(),
  /** Layer 5 Redacted when caller lacks cost-price permission. */
  unitCostSnapshotVnd: z.number().int().nonnegative().nullable().optional(),
  cogsTotalVnd: z.number().int().nonnegative().nullable().optional(),
});
export type OrderItemDTO = z.infer<typeof OrderItemDtoSchema>;
export type OrderItemDto = OrderItemDTO;

export const CodReconciliationStatus = {
  NOT_APPLICABLE: 'NOT_APPLICABLE',
  UNRECONCILED: 'UNRECONCILED',
  MATCHED: 'MATCHED',
  VARIANCE: 'VARIANCE',
  AMOUNT_MISMATCH: 'AMOUNT_MISMATCH',
  COD_REMITTED: 'COD_REMITTED',
} as const;
export type CodReconciliationStatus =
  (typeof CodReconciliationStatus)[keyof typeof CodReconciliationStatus];
export const CodReconciliationStatusSchema = z.enum([
  CodReconciliationStatus.NOT_APPLICABLE,
  CodReconciliationStatus.UNRECONCILED,
  CodReconciliationStatus.MATCHED,
  CodReconciliationStatus.VARIANCE,
  CodReconciliationStatus.AMOUNT_MISMATCH,
  CodReconciliationStatus.COD_REMITTED,
]);

export const ShipmentItemDtoSchema = z.object({
  id: z.string().min(1),
  shipmentId: z.string().min(1),
  orderItemId: z.string().min(1),
  skuId: z.string().min(1),
  skuCode: z.string().min(1).optional(),
  productName: z.string().optional(),
  colorName: z.string().optional(),
  sizeCode: z.string().optional(),
  qty: z.number().int().positive(),
  supplierBatchCode: z.string().nullable().optional(),
});
export type ShipmentItemDTO = z.infer<typeof ShipmentItemDtoSchema>;
export type ShipmentItemDto = ShipmentItemDTO;

export const ShipmentTrackingEventDtoSchema = z.object({
  id: z.string().min(1).optional(),
  shipmentId: z.string().min(1).optional(),
  status: z.union([ShipmentStatusSchema, z.string().min(1)]),
  providerStatus: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  location: z.string().nullable().optional(),
  occurredAt: z.string(),
});
export type ShipmentTrackingEventDTO = z.infer<typeof ShipmentTrackingEventDtoSchema>;
export type ShipmentTrackingEventDto = ShipmentTrackingEventDTO;

export const OrderShipmentDtoSchema = z.object({
  id: z.string().min(1),
  orderId: z.string().min(1),
  warehouseCode: z.string().min(1),
  carrier: z.string().min(1),
  trackingCode: z.string().min(1),
  status: ShipmentStatusSchema,
  packPhotoUrl: z.string().nullable(),
  codCollectVnd: z.number().int().nonnegative(),
  labelPdfUrl: z.string().nullable().optional(),
  qrSvgUrl: z.string().nullable().optional(),
  codReconciliationStatus: CodReconciliationStatusSchema.optional(),
  codRemittedVnd: z.number().int().nonnegative().optional(),
  weightGrams: z.number().int().positive().nullable().optional(),
  items: z.array(ShipmentItemDtoSchema).optional(),
  trackingEvents: z.array(ShipmentTrackingEventDtoSchema).optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string(),
});
export type OrderShipmentDTO = z.infer<typeof OrderShipmentDtoSchema>;
export type OrderShipmentDto = OrderShipmentDTO;

export const ShipmentDtoSchema = OrderShipmentDtoSchema;
export type ShipmentDTO = OrderShipmentDTO;
export type ShipmentDto = OrderShipmentDTO;

export const OrderDtoSchema = z.object({
  id: z.string().min(1),
  orderCode: z.string().min(1),
  userId: z.string().nullable(),
  guestSessionId: z.string().nullable(),
  customerEmail: z.string().nullable(),
  orderChannel: OrderChannelSchema.optional(),
  externalOrderSn: z.string().nullable().optional(),
  campaignId: z.string().min(1).nullable().optional(),
  seedingAffiliateId: z.string().min(1).nullable().optional(),
  createdByStaffId: z.string().nullable().optional(),
  parentOrderId: z.string().nullable().optional(),
  parentOrderCode: z.string().nullable().optional(),
  sourceRmaId: z.string().nullable().optional(),
  editVersion: z.number().int().positive().optional(),
  replacementOrderId: z.string().nullable().optional(),
  replacementOrderCode: z.string().nullable().optional(),
  status: OrderStatusSchema,
  paymentMethod: PaymentMethodSchema,
  shippingMethod: ShippingMethodSchema,
  shippingAddress: ShippingAddressSnapshotSchema,
  deliveryDate: z.string().nullable(),
  deliverySlot: z.string().nullable(),
  packagingOptionId: z.string().nullable(),
  packagingPriceVnd: z.number().int().nonnegative(),
  giftNote: z.string().max(140).nullable(),
  voucherCode: z.string().nullable(),
  shippingPromoCode: z.string().nullable().optional(),
  subtotalVnd: z.number().int().nonnegative(),
  comboDiscountVnd: z.number().int().nonnegative(),
  voucherDiscountVnd: z.number().int().nonnegative(),
  vipDiscountPct: z.number().int().min(0).max(15).optional(),
  vipDiscountVnd: z.number().int().nonnegative().optional(),
  loyaltyPointsUsed: z.number().int().nonnegative().optional(),
  loyaltyDiscountVnd: z.number().int().nonnegative().optional(),
  shippingDiscountVnd: z.number().int().nonnegative().optional(),
  shippingFeeVnd: z.number().int().nonnegative(),
  totalAmountVnd: z.number().int().nonnegative(),
  utmSource: z.string().nullable().optional(),
  utmMedium: z.string().nullable().optional(),
  utmCampaign: z.string().nullable().optional(),
  utmContent: z.string().nullable().optional(),
  affiliateCode: z.string().nullable().optional(),
  referralCode: z.string().nullable().optional(),
  landingPath: z.string().nullable().optional(),
  codDepositRequiredVnd: z.number().int().nonnegative().optional(),
  codConfirmedAt: z.string().nullable().optional(),
  codConfirmedBy: z.string().nullable().optional(),
  reservationId: z.string().nullable(),
  reservationExpiresAt: z.string().nullable(),
  paidAt: z.string().nullable(),
  deliveredAt: z.string().nullable(),
  completedAt: z.string().nullable().optional(),
  completedBy: z.string().nullable().optional(),
  cancelledAt: z.string().nullable(),
  cancelReason: z.string().nullable(),
  cancelledBy: z.string().nullable().optional(),
  totalVnd: z.number().int().nonnegative().optional(),
  items: z.array(OrderItemDtoSchema),
  shipment: ShipmentDtoSchema.nullable(),
  shipments: z.array(OrderShipmentDtoSchema).optional(),
  paymentIntent: PaymentIntentResponseDtoSchema.nullable().optional(),
  hasSoftReceipt: z.boolean().optional(),
  receiptNumber: z.string().nullable().optional(),
  einvoiceStatus: z.string().nullable().optional(),
  einvoiceNumber: z.string().nullable().optional(),
  vatInvoiceRequested: z.boolean().optional(),
  buyerVatInfo: BuyerVatInfoSchema.nullable().optional(),
  vatRequestDeadlineAt: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type OrderDTO = z.infer<typeof OrderDtoSchema>;
export type OrderDto = OrderDTO;

// ============================================================================
// Stage 6: Admin OMS/POS, Pre-Pack Edit, Split Shipments, Picking List,
// COD Carrier Settlement & Public Order Lookup Contracts
// ============================================================================

export const AdminCreateOrderItemInputSchema = z.object({
  skuId: z.string().min(1),
  qty: z.coerce.number().int().positive().max(99),
  warehouseCode: z.string().trim().min(1).max(64).optional(),
  bundleGroupId: z.string().min(1).nullable().optional(),
});
export type AdminCreateOrderItemInput = z.infer<typeof AdminCreateOrderItemInputSchema>;

export const AdminCreateOrderSchema = z.object({
  orderChannel: OrderChannelSchema.default(OrderChannel.SHOWROOM_POS),
  campaignId: z.string().min(1).nullable().optional(),
  seedingAffiliateId: z.string().min(1).nullable().optional(),
  customerId: z.string().min(1).nullable().optional(),
  userId: z.string().min(1).nullable().optional(),
  customerName: z.string().trim().min(1).max(120).optional(),
  customerPhone: z.string().trim().min(8).max(20).optional(),
  customerEmail: z.string().trim().email().nullable().optional(),
  shippingAddress: ShippingAddressSnapshotSchema.optional(),
  shippingMethod: ShippingMethodSchema.default(ShippingMethod.PICKUP),
  paymentMethod: PaymentMethodSchema,
  immediateCounterHandover: z.boolean().default(false),
  markPaidImmediately: z.boolean().optional(),
  preferredWarehouseCode: z.string().trim().min(1).max(64).optional(),
  deliveryDate: z.string().max(32).nullable().optional(),
  deliverySlot: z.string().max(64).nullable().optional(),
  voucherCode: z.string().trim().max(64).nullable().optional(),
  promoCode: z.string().trim().max(64).nullable().optional(),
  shippingPromoCode: z.string().trim().max(64).nullable().optional(),
  loyaltyPointsUsed: z.coerce.number().int().nonnegative().optional(),
  utmSource: z.string().trim().max(80).nullable().optional(),
  utmMedium: z.string().trim().max(80).nullable().optional(),
  utmCampaign: z.string().trim().max(120).nullable().optional(),
  utmContent: z.string().trim().max(120).nullable().optional(),
  affiliateCode: z.string().trim().max(40).nullable().optional(),
  referralCode: z.string().trim().max(40).nullable().optional(),
  landingPath: z.string().trim().max(1000).nullable().optional(),
  packagingOptionId: z.string().min(1).nullable().optional(),
  giftNote: z.string().max(140).nullable().optional(),
  staffNote: z.string().max(500).nullable().optional(),
  createdByStaffId: z.string().min(1).nullable().optional(),
  vatInvoiceRequested: z.boolean().optional(),
  buyerVatInfo: BuyerVatInfoSchema.nullable().optional(),
  items: z.array(AdminCreateOrderItemInputSchema).min(1).max(50),
});
export type AdminCreateOrderInput = z.infer<typeof AdminCreateOrderSchema>;
export type AdminCreateOrderDto = AdminCreateOrderInput;
export type AdminCreateOrderDTO = AdminCreateOrderInput;

// strict: size, SKU and quantity decide stock and money, so an edit that tries to change them is refused.
export const AdminEditOrderItemPatchSchema = z
  .object({
    orderItemId: z.string().min(1),
    assignedWarehouseCode: z.string().trim().min(1).max(64),
  })
  .strict();
export type AdminEditOrderItemPatch = z.infer<typeof AdminEditOrderItemPatchSchema>;

export const AdminEditOrderSchema = z.object({
  shippingAddress: ShippingAddressSnapshotSchema.partial().optional(),
  customerPhone: z.string().trim().min(8).max(20).optional(),
  customerEmail: z.string().trim().email().nullable().optional(),
  shippingMethod: ShippingMethodSchema.optional(),
  giftNote: z.string().max(140).nullable().optional(),
  deliveryDate: z.string().max(32).nullable().optional(),
  deliverySlot: z.string().max(64).nullable().optional(),
  assignedWarehouseCode: z.string().trim().min(1).max(64).optional(),
  items: z.array(AdminEditOrderItemPatchSchema).max(50).optional(),
  reason: z.string().trim().min(2).max(500),
  editedBy: z.string().trim().max(140).optional(),
});
export type AdminEditOrderInput = z.infer<typeof AdminEditOrderSchema>;
export type AdminEditOrderDto = AdminEditOrderInput;
export type AdminEditOrderDTO = AdminEditOrderInput;

export const OrderEditHistoryDtoSchema = z.object({
  id: z.string().min(1),
  orderId: z.string().min(1),
  orderCode: z.string().min(1).optional(),
  versionNo: z.number().int().positive(),
  editedBy: z.string().nullable(),
  editedByEmail: z.string().nullable().optional(),
  reason: z.string(),
  beforeSnapshot: z.record(z.unknown()),
  afterSnapshot: z.record(z.unknown()),
  createdAt: z.string(),
});
export type OrderEditHistoryDTO = z.infer<typeof OrderEditHistoryDtoSchema>;
export type OrderEditHistoryDto = OrderEditHistoryDTO;

export const CancelOrderItemSchema = z.object({
  qty: z.coerce.number().int().positive().max(99).optional(),
  reason: z.string().trim().min(2).max(500),
  cancelledBy: z.string().trim().max(140).optional(),
});
export type CancelOrderItemInput = z.infer<typeof CancelOrderItemSchema>;
export type CancelOrderItemDto = CancelOrderItemInput;
export type CancelOrderItemDTO = CancelOrderItemInput;

export const SplitShipmentGroupInputSchema = z.object({
  warehouseCode: z.string().trim().min(1).max(64),
  carrier: ShippingMethodSchema.optional(),
  weightGrams: z.coerce.number().int().positive().max(100_000).optional(),
  items: z
    .array(
      z.object({
        orderItemId: z.string().min(1),
        skuId: z.string().min(1).optional(),
        qty: z.coerce.number().int().positive().max(99),
      }),
    )
    .min(1),
});
export type SplitShipmentGroupInput = z.infer<typeof SplitShipmentGroupInputSchema>;

export const SplitShipmentRequestSchema = z.object({
  autoSplitByWarehouse: z.boolean().default(true),
  carrier: ShippingMethodSchema.optional(),
  groups: z.array(SplitShipmentGroupInputSchema).min(1).max(20).optional(),
  note: z.string().max(500).optional(),
});
export type SplitShipmentRequest = z.infer<typeof SplitShipmentRequestSchema>;
export type SplitShipmentRequestDto = SplitShipmentRequest;

export const AdminShipOrderRequestSchema = z.object({
  carrier: ShippingMethodSchema.optional(),
  shippingMethod: ShippingMethodSchema.optional(),
  weightGrams: z.coerce.number().int().positive().max(100_000).optional(),
  warehouseCode: z.string().trim().min(1).max(64).optional(),
  trackingCodeOverride: z.string().trim().min(3).max(80).nullable().optional(),
  trackingCode: z.string().trim().min(3).max(80).nullable().optional(),
  shipmentId: z.string().min(1).optional(),
  packPhotoUrl: z.string().nullable().optional(),
  note: z.string().max(500).optional(),
});
export type AdminShipOrderRequest = z.infer<typeof AdminShipOrderRequestSchema>;
export type AdminShipOrderRequestDto = AdminShipOrderRequest;

export const PickingListItemDtoSchema = z.object({
  orderItemId: z.string().min(1),
  skuId: z.string().min(1),
  skuCode: z.string().min(1),
  productName: z.string().min(1),
  colorName: z.string().min(1),
  sizeCode: z.string().min(1),
  qty: z.number().int().positive(),
  binLocation: z.string().nullable().optional(),
  supplierBatchCode: z.string().nullable().optional(),
});
export type PickingListItemDto = z.infer<typeof PickingListItemDtoSchema>;

export const PickingListWarehouseGroupDtoSchema = z.object({
  warehouseCode: z.string().min(1),
  warehouseName: z.string().optional(),
  warehouseAddress: z.string().nullable().optional(),
  shipmentId: z.string().nullable().optional(),
  trackingCode: z.string().nullable().optional(),
  totalQty: z.number().int().nonnegative(),
  items: z.array(PickingListItemDtoSchema),
});
export type PickingListWarehouseGroupDto = z.infer<typeof PickingListWarehouseGroupDtoSchema>;

export const PickingListDtoSchema = z.object({
  orderId: z.string().min(1),
  orderCode: z.string().min(1),
  orderStatus: OrderStatusSchema,
  orderChannel: OrderChannelSchema.optional(),
  recipientName: z.string(),
  shippingAddressSummary: z.string(),
  totalItemsQty: z.number().int().nonnegative(),
  warehouses: z.array(PickingListWarehouseGroupDtoSchema),
  generatedAt: z.string(),
});
export type PickingListDTO = z.infer<typeof PickingListDtoSchema>;
export type PickingListDto = PickingListDTO;

export const CodSettlementMatchStatus = {
  MATCHED: 'MATCHED',
  AMOUNT_MISMATCH: 'AMOUNT_MISMATCH',
  NOT_FOUND: 'NOT_FOUND',
  ALREADY_SETTLED: 'ALREADY_SETTLED',
} as const;
export type CodSettlementMatchStatus =
  (typeof CodSettlementMatchStatus)[keyof typeof CodSettlementMatchStatus];
export const CodSettlementMatchStatusSchema = z.enum([
  CodSettlementMatchStatus.MATCHED,
  CodSettlementMatchStatus.AMOUNT_MISMATCH,
  CodSettlementMatchStatus.NOT_FOUND,
  CodSettlementMatchStatus.ALREADY_SETTLED,
]);

export const CodSettlementBatchStatus = {
  DRAFT: 'DRAFT',
  IMPORTED: 'IMPORTED',
  RECONCILED: 'RECONCILED',
  PARTIAL_MISMATCH: 'PARTIAL_MISMATCH',
} as const;
export type CodSettlementBatchStatus =
  (typeof CodSettlementBatchStatus)[keyof typeof CodSettlementBatchStatus];
export const CodSettlementBatchStatusSchema = z.enum([
  CodSettlementBatchStatus.DRAFT,
  CodSettlementBatchStatus.IMPORTED,
  CodSettlementBatchStatus.RECONCILED,
  CodSettlementBatchStatus.PARTIAL_MISMATCH,
]);

export const CodSettlementLineInputSchema = z.object({
  trackingCode: z.string().trim().min(1).max(120),
  orderCode: z.string().trim().max(80).optional(),
  actualCodVnd: z.coerce.number().int().nonnegative(),
  actualFeeVnd: z.coerce.number().int().nonnegative().default(0),
  remittedAt: z.string().optional(),
  note: z.string().max(500).optional(),
});
export type CodSettlementLineInput = z.infer<typeof CodSettlementLineInputSchema>;

export const CodSettlementImportSchema = z
  .object({
    carrier: z.union([ShippingMethodSchema, z.string().trim().min(1).max(40)]),
    statementRef: z.string().trim().min(1).max(120).optional(),
    fileName: z.string().trim().max(200).optional(),
    csvContent: z.string().min(1).optional(),
    lines: z.array(CodSettlementLineInputSchema).min(1).max(2000).optional(),
    autoConfirmMatched: z.boolean().default(true),
    note: z.string().max(500).optional(),
  })
  .refine((v) => Boolean(v.csvContent || (v.lines && v.lines.length > 0)), {
    message: 'Either csvContent or lines is required',
  });
export type CodSettlementImportInput = z.infer<typeof CodSettlementImportSchema>;
export type CodSettlementImportDto = CodSettlementImportInput;

export const CodSettlementLineDtoSchema = z.object({
  id: z.string().min(1),
  batchId: z.string().min(1),
  shipmentId: z.string().nullable(),
  orderId: z.string().nullable().optional(),
  orderCode: z.string().nullable().optional(),
  trackingCode: z.string().min(1),
  expectedCodVnd: z.number().int().nonnegative(),
  actualCodVnd: z.number().int().nonnegative(),
  codVarianceVnd: z.number().int(),
  /** Layer 5 Redacted when caller lacks cost-price permission. */
  expectedFeeVnd: z.number().int().nonnegative().optional(),
  actualFeeVnd: z.number().int().nonnegative().optional(),
  carrierFeeVarianceVnd: z.number().int().optional(),
  matchStatus: CodSettlementMatchStatusSchema,
  settledAt: z.string().nullable().optional(),
  note: z.string().nullable().optional(),
});
export type CodSettlementLineDTO = z.infer<typeof CodSettlementLineDtoSchema>;
export type CodSettlementLineDto = CodSettlementLineDTO;

export const CodSettlementBatchDtoSchema = z.object({
  id: z.string().min(1),
  batchCode: z.string().min(1),
  carrier: z.string().min(1),
  statementRef: z.string().nullable().optional(),
  fileName: z.string().nullable().optional(),
  status: CodSettlementBatchStatusSchema,
  totalLines: z.number().int().nonnegative(),
  matchedCount: z.number().int().nonnegative(),
  mismatchCount: z.number().int().nonnegative(),
  notFoundCount: z.number().int().nonnegative(),
  alreadySettledCount: z.number().int().nonnegative().optional(),
  totalExpectedCodVnd: z.number().int().nonnegative(),
  totalActualCodVnd: z.number().int().nonnegative(),
  /** Layer 5 Redacted when caller lacks cost-price permission. */
  totalExpectedFeeVnd: z.number().int().nonnegative().optional(),
  totalActualFeeVnd: z.number().int().nonnegative().optional(),
  carrierFeeVarianceVnd: z.number().int().optional(),
  importedBy: z.string().nullable().optional(),
  note: z.string().nullable().optional(),
  lines: z.array(CodSettlementLineDtoSchema).optional(),
  createdAt: z.string(),
  updatedAt: z.string().optional(),
});
export type CodSettlementBatchDTO = z.infer<typeof CodSettlementBatchDtoSchema>;
export type CodSettlementBatchDto = CodSettlementBatchDTO;

export const PublicOrderLookupQuerySchema = z
  .object({
    orderCode: z.string().trim().min(3).max(64),
    contact: z.string().trim().min(3).max(120).optional(),
    phone: z.string().trim().min(3).max(32).optional(),
    email: z.string().trim().email().optional(),
  })
  .refine((v) => Boolean(v.contact || v.phone || v.email), {
    message: 'Phone, email, or contact is required for public order lookup',
  });
export type PublicOrderLookupQuery = z.infer<typeof PublicOrderLookupQuerySchema>;

export const PublicOrderLookupItemDtoSchema = z.object({
  productName: z.string().min(1),
  colorName: z.string().min(1),
  sizeCode: z.string().min(1),
  skuCode: z.string().min(1).optional(),
  imageUrl: z.string().nullable().optional(),
  qty: z.number().int().positive(),
  cancelledQty: z.number().int().nonnegative().optional(),
  unitPriceVnd: z.number().int().nonnegative(),
});
export type PublicOrderLookupItemDto = z.infer<typeof PublicOrderLookupItemDtoSchema>;

export const PublicOrderLookupShipmentDtoSchema = z.object({
  id: z.string().min(1),
  carrier: z.string().min(1),
  trackingCode: z.string().min(1),
  status: ShipmentStatusSchema,
  warehouseLabel: z.string().optional(),
  items: z
    .array(
      z.object({
        productName: z.string().min(1),
        sizeCode: z.string().optional(),
        qty: z.number().int().positive(),
      }),
    )
    .optional(),
  trackingEvents: z.array(ShipmentTrackingEventDtoSchema).default([]),
  updatedAt: z.string(),
});
export type PublicOrderLookupShipmentDto = z.infer<typeof PublicOrderLookupShipmentDtoSchema>;

/**
 * Public unauthenticated order lookup response — all customer PII MUST be masked
 * (e.g. `090***678`, `cu***@atelier.local`, partial street) and ZERO cost/margin fields.
 */
export const PublicOrderLookupResponseSchema = z.object({
  orderCode: z.string().min(1),
  status: OrderStatusSchema,
  orderChannel: OrderChannelSchema.optional(),
  paymentMethod: PaymentMethodSchema,
  shippingMethod: ShippingMethodSchema,
  maskedRecipientName: z.string().min(1),
  maskedPhone: z.string().min(1),
  maskedEmail: z.string().nullable().optional(),
  maskedAddress: z.string().min(1),
  subtotalVnd: z.number().int().nonnegative(),
  shippingFeeVnd: z.number().int().nonnegative(),
  discountVnd: z.number().int().nonnegative().optional(),
  totalAmountVnd: z.number().int().nonnegative(),
  paidAt: z.string().nullable().optional(),
  deliveredAt: z.string().nullable().optional(),
  parentOrderCode: z.string().nullable().optional(),
  replacementOrderCode: z.string().nullable().optional(),
  vatInvoiceRequested: z.boolean().optional(),
  items: z.array(PublicOrderLookupItemDtoSchema),
  shipments: z.array(PublicOrderLookupShipmentDtoSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type PublicOrderLookupResponse = z.infer<typeof PublicOrderLookupResponseSchema>;
export type PublicOrderLookupResponseDto = PublicOrderLookupResponse;
export type PublicOrderLookupResponseDTO = PublicOrderLookupResponse;

export const AdminCancelOrderDtoSchema = z.object({
  reason: z.string().trim().min(1).max(500).optional(),
  cancelledBy: z.string().trim().max(140).optional(),
});
export type AdminCancelOrderDTO = z.infer<typeof AdminCancelOrderDtoSchema>;
export type AdminCancelOrderDto = AdminCancelOrderDTO;

export const CompleteOrderDtoSchema = z
  .object({
    completedBy: z.string().trim().max(140).optional(),
    note: z.string().max(500).optional(),
  })
  .optional();
export type CompleteOrderDTO = z.infer<typeof CompleteOrderDtoSchema>;
export type CompleteOrderDto = CompleteOrderDTO;

export const AdminConfirmCodOrderDtoSchema = z
  .object({
    confirmedBy: z.string().trim().max(140).optional(),
    note: z.string().trim().max(500).optional(),
  })
  .optional();
export type AdminConfirmCodOrderDTO = z.infer<typeof AdminConfirmCodOrderDtoSchema>;
export type AdminConfirmCodOrderDto = AdminConfirmCodOrderDTO;

export const O2OPosPaymentMethodSchema = z.enum([
  PaymentMethod.CASH,
  PaymentMethod.POS_CARD,
  PaymentMethod.VIETQR,
]);
export type O2OPosPaymentMethod = z.infer<typeof O2OPosPaymentMethodSchema>;

export const CompleteO2OReservationPosDtoSchema = z.object({
  paymentMethod: O2OPosPaymentMethodSchema,
  actorId: z.string().trim().max(140).optional(),
  note: z.string().trim().max(500).optional(),
});
export type CompleteO2OReservationPosDTO = z.infer<typeof CompleteO2OReservationPosDtoSchema>;
export type CompleteO2OReservationPosDto = CompleteO2OReservationPosDTO;

export const ReleaseO2OReservationDtoSchema = z
  .object({
    reason: z.string().trim().max(500).optional(),
    actorId: z.string().trim().max(140).optional(),
    note: z.string().trim().max(500).optional(),
  })
  .optional();
export type ReleaseO2OReservationDTO = z.infer<typeof ReleaseO2OReservationDtoSchema>;
export type ReleaseO2OReservationDto = ReleaseO2OReservationDTO;

// ============================================================================
// RMA & Size Exchange Contracts
// ============================================================================

export const RmaType = {
  SIZE_EXCHANGE: 'SIZE_EXCHANGE',
  COLOR_EXCHANGE: 'COLOR_EXCHANGE',
  RETURN_REFUND: 'RETURN_REFUND',
  WARRANTY_REPAIR: 'WARRANTY_REPAIR',
} as const;
export type RmaType = (typeof RmaType)[keyof typeof RmaType];
export const RmaTypeSchema = z.enum([
  RmaType.SIZE_EXCHANGE,
  RmaType.COLOR_EXCHANGE,
  RmaType.RETURN_REFUND,
  RmaType.WARRANTY_REPAIR,
]);

export const RmaExchangeMode = {
  INSTANT_2WAY: 'INSTANT_2WAY',
  STANDARD_QC: 'STANDARD_QC',
} as const;
export type RmaExchangeMode = (typeof RmaExchangeMode)[keyof typeof RmaExchangeMode];
export const RmaExchangeModeSchema = z.enum([
  RmaExchangeMode.INSTANT_2WAY,
  RmaExchangeMode.STANDARD_QC,
]);

export const RmaReasonCode = {
  SAI_KICH_CO_CHAT: 'SAI_KICH_CO_CHAT',
  SAI_KICH_CO_RONG: 'SAI_KICH_CO_RONG',
  SAI_MAU_MO_TA: 'SAI_MAU_MO_TA',
  LOI_SAN_XUAT: 'LOI_SAN_XUAT',
  KHAC: 'KHAC',
} as const;
export type RmaReasonCode = (typeof RmaReasonCode)[keyof typeof RmaReasonCode];
export const RmaReasonCodeSchema = z.enum([
  RmaReasonCode.SAI_KICH_CO_CHAT,
  RmaReasonCode.SAI_KICH_CO_RONG,
  RmaReasonCode.SAI_MAU_MO_TA,
  RmaReasonCode.LOI_SAN_XUAT,
  RmaReasonCode.KHAC,
]);

export const RmaStatus = {
  RMA_REQUESTED: 'RMA_REQUESTED',
  RMA_APPROVED: 'RMA_APPROVED',
  RMA_REJECTED: 'RMA_REJECTED',
  EXCHANGE_RESERVED: 'EXCHANGE_RESERVED',
  INSTANT_2WAY_DISPATCHED: 'INSTANT_2WAY_DISPATCHED',
  RETURN_IN_TRANSIT: 'RETURN_IN_TRANSIT',
  QC_INSPECTING: 'QC_INSPECTING',
  QC_PASSED: 'QC_PASSED',
  QC_FAILED: 'QC_FAILED',
  EXCHANGE_SHIPPED: 'EXCHANGE_SHIPPED',
  REFUND_PROCESSING: 'REFUND_PROCESSING',
  RMA_COMPLETED: 'RMA_COMPLETED',
} as const;
export type RmaStatus = (typeof RmaStatus)[keyof typeof RmaStatus];
export const RmaStatusSchema = z.enum([
  RmaStatus.RMA_REQUESTED,
  RmaStatus.RMA_APPROVED,
  RmaStatus.RMA_REJECTED,
  RmaStatus.EXCHANGE_RESERVED,
  RmaStatus.INSTANT_2WAY_DISPATCHED,
  RmaStatus.RETURN_IN_TRANSIT,
  RmaStatus.QC_INSPECTING,
  RmaStatus.QC_PASSED,
  RmaStatus.QC_FAILED,
  RmaStatus.EXCHANGE_SHIPPED,
  RmaStatus.REFUND_PROCESSING,
  RmaStatus.RMA_COMPLETED,
]);

export const RMA_CUSTOMER_NOTE_MAX_LEN = 300 as const;

export function truncateRmaCustomerNote(
  note: string | null | undefined,
  maxLength: number = RMA_CUSTOMER_NOTE_MAX_LEN,
): string {
  if (!note) {
    return '';
  }
  // eslint-disable-next-line no-control-regex
  const cleaned = note.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
  if (cleaned.length <= maxLength) {
    return cleaned;
  }
  return cleaned.slice(0, maxLength);
}

export const RmaItemInputSchema = z.object({
  orderItemId: z.string().min(1),
  skuId: z.string().min(1).optional(),
  targetSkuId: z.string().min(1).nullable().optional(),
  qty: z.coerce.number().int().positive().default(1),
  reason: z.string().trim().max(500).optional(),
  reasonCode: RmaReasonCodeSchema.optional(),
  evidencePhotoUrls: z.array(z.string().min(1)).max(6).default([]),
});
export type RmaItemInput = z.infer<typeof RmaItemInputSchema>;

export const RmaItemDtoSchema = z.object({
  id: z.string().min(1),
  rmaId: z.string().min(1),
  orderItemId: z.string().min(1),
  skuId: z.string().min(1),
  skuCode: z.string().optional(),
  productName: z.string().optional(),
  targetSkuId: z.string().nullable().optional(),
  qty: z.number().int().positive(),
  reason: z.string().nullable().optional(),
  evidencePhotoUrls: z.array(z.string()).default([]),
  supplierBatchCode: z.string().nullable().optional(),
});
export type RmaItemDTO = z.infer<typeof RmaItemDtoSchema>;
export type RmaItemDto = RmaItemDTO;

export const CreateRmaRequestDtoSchema = z
  .object({
    orderItemId: z.string().min(1).optional(),
    qty: z.number().int().positive().default(1),
    type: RmaTypeSchema,
    exchangeMode: RmaExchangeModeSchema.default(RmaExchangeMode.STANDARD_QC),
    reasonCode: RmaReasonCodeSchema,
    targetSkuId: z.string().min(1).nullable().optional(),
    customerNote: z.string().trim().max(RMA_CUSTOMER_NOTE_MAX_LEN).default(''),
    evidencePhotoUrls: z.array(z.string().min(1)).max(6).default([]),
    returnTrackingNumber: z.string().trim().max(80).nullable().optional(),
    returnCarrierCode: z.string().trim().max(40).nullable().optional(),
    items: z.array(RmaItemInputSchema).min(1).max(20).optional(),
  })
  .refine((v) => Boolean(v.orderItemId || (v.items && v.items.length > 0)), {
    message: 'Either orderItemId or items[] is required',
  });
export type CreateRmaRequestDTO = z.infer<typeof CreateRmaRequestDtoSchema>;
export type CreateRmaRequestDto = CreateRmaRequestDTO;

export const ApproveRmaDtoSchema = z
  .object({
    note: z.string().trim().max(500).optional(),
    approvedBy: z.string().trim().max(140).optional(),
    warehouseCode: z.string().trim().min(1).max(64).optional(),
    returnTrackingNumber: z.string().trim().max(80).nullable().optional(),
    returnCarrierCode: z.string().trim().max(40).nullable().optional(),
  })
  .optional();
export type ApproveRmaDTO = z.infer<typeof ApproveRmaDtoSchema>;
export type ApproveRmaDto = ApproveRmaDTO;

export const CreateReplacementOrderSchema = z.object({
  targetSkuId: z.string().min(1).optional(),
  items: z
    .array(
      z.object({
        skuId: z.string().min(1),
        qty: z.coerce.number().int().positive().max(99).default(1),
        warehouseCode: z.string().trim().min(1).max(64).optional(),
      }),
    )
    .min(1)
    .max(20)
    .optional(),
  warehouseCode: z.string().trim().min(1).max(64).optional(),
  carrier: ShippingMethodSchema.optional(),
  shippingAddress: ShippingAddressSnapshotSchema.partial().optional(),
  note: z.string().max(500).optional(),
});
export type CreateReplacementOrderInput = z.infer<typeof CreateReplacementOrderSchema>;
export type CreateReplacementOrderDto = CreateReplacementOrderInput;
export type CreateReplacementOrderDTO = CreateReplacementOrderInput;

export const CompleteRmaQcDtoSchema = z.object({
  tagsIntact: z.boolean(),
  unwashed: z.boolean(),
  noStainsOrOdor: z.boolean(),
  passed: z.boolean(),
  inspectorNote: z.string().max(500).optional(),
  evidencePhotoUrls: z.array(z.string().min(1)).max(6).optional(),
  warehouseCode: z.string().trim().min(1).max(64).optional(),
  warehouseId: z.string().min(1).optional(),
  inspectorId: z.string().min(1).optional(),
  returnTrackingNumber: z.string().trim().max(80).nullable().optional(),
  returnCarrierCode: z.string().trim().max(40).nullable().optional(),
});
export type CompleteRmaQcDTO = z.infer<typeof CompleteRmaQcDtoSchema>;
export type CompleteRmaQcDto = CompleteRmaQcDTO;

export const RmaRequestDtoSchema = z.object({
  id: z.string().min(1),
  rmaCode: z.string().min(1),
  orderId: z.string().min(1),
  orderCode: z.string().optional(),
  orderItemId: z.string().min(1),
  userId: z.string().nullable(),
  productId: z.string().min(1),
  skuId: z.string().min(1),
  targetSkuId: z.string().nullable(),
  qty: z.number().int().positive(),
  type: RmaTypeSchema,
  exchangeMode: RmaExchangeModeSchema,
  reasonCode: RmaReasonCodeSchema,
  status: RmaStatusSchema,
  customerNote: z.string().max(RMA_CUSTOMER_NOTE_MAX_LEN),
  evidencePhotoUrls: z.array(z.string()),
  returnTrackingNumber: z.string().nullable().optional(),
  returnCarrierCode: z.string().nullable().optional(),
  exchangeReservationId: z.string().nullable(),
  refundAmountVnd: z.number().int().nonnegative().nullable(),
  refundTransactionId: z.string().nullable(),
  replacementOrderId: z.string().nullable().optional(),
  replacementOrderCode: z.string().nullable().optional(),
  priceDifferenceVnd: z.number().int().optional(),
  items: z.array(RmaItemDtoSchema).optional(),
  qcResult: CompleteRmaQcDtoSchema.nullable().optional(),
  rejectionReason: z.string().nullable().optional(),
  rejectedBy: z.string().nullable().optional(),
  rejectedAt: z.string().nullable().optional(),
  supplierBatchCode: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type RmaRequestDTO = z.infer<typeof RmaRequestDtoSchema>;
export type RmaRequestDto = RmaRequestDTO;

export const RejectRmaDtoSchema = z.object({
  reason: z.string().trim().min(2).max(500),
  rejectedBy: z.string().trim().max(140).optional(),
});
export type RejectRmaDTO = z.infer<typeof RejectRmaDtoSchema>;
export type RejectRmaDto = RejectRmaDTO;

export const RmaSampleCustomerNoteSchema = z.object({
  rmaCode: z.string().min(1),
  productId: z.string().min(1),
  sizePurchased: z.string().min(1),
  reasonCode: RmaReasonCodeSchema,
  customerNote: z.string().max(RMA_CUSTOMER_NOTE_MAX_LEN),
});
export type RmaSampleCustomerNote = z.infer<typeof RmaSampleCustomerNoteSchema>;

export const RmaStatsSummaryDtoSchema = z.object({
  periodDays: z.number().int().positive(),
  totalRmaCount: z.number().int().nonnegative(),
  totalDeliveredOrders: z.number().int().nonnegative().optional(),
  overallReturnRatePct: z.number().min(0).max(100),
  byProduct: z.array(
    z.object({
      productId: z.string().min(1),
      productName: z.string().optional(),
      skuCode: z.string().optional(),
      totalRmas: z.number().int().nonnegative(),
      returnRatePct: z.number().min(0).max(100).optional(),
      dominantReasonCode: RmaReasonCodeSchema,
      byReason: z.record(z.number().int().nonnegative()),
    }),
  ),
  bySupplierBatch: z.array(
    z.object({
      supplierBatchCode: z.string().min(1),
      productId: z.string().optional(),
      totalRmas: z.number().int().nonnegative(),
      defectCount: z.number().int().nonnegative(),
    }),
  ),
  byReason: z.record(z.number().int().nonnegative()),
  sampleCustomerNotes: z.array(RmaSampleCustomerNoteSchema).max(5),
});
export type RmaStatsSummaryDTO = z.infer<typeof RmaStatsSummaryDtoSchema>;
export type RmaStatsSummaryDto = RmaStatsSummaryDTO;

// ============================================================================
// Internal Transfer-Content / Compact Reference Resolution Contracts
// Shared between order-rma (:4006), payment-promo (:4007), media-pipeline (:4003) & BFF (:4000)
// ============================================================================

export const OrderTransferReferenceMatchedBy = {
  ORDER_CODE: 'ORDER_CODE',
  COMPACT_ORDER_CODE: 'COMPACT_ORDER_CODE',
  RECEIPT_NUMBER: 'RECEIPT_NUMBER',
  COMPACT_RECEIPT_NUMBER: 'COMPACT_RECEIPT_NUMBER',
  TRANSFER_CONTENT: 'TRANSFER_CONTENT',
} as const;
export type OrderTransferReferenceMatchedBy =
  (typeof OrderTransferReferenceMatchedBy)[keyof typeof OrderTransferReferenceMatchedBy];
export const OrderTransferReferenceMatchedBySchema = z.enum([
  OrderTransferReferenceMatchedBy.ORDER_CODE,
  OrderTransferReferenceMatchedBy.COMPACT_ORDER_CODE,
  OrderTransferReferenceMatchedBy.RECEIPT_NUMBER,
  OrderTransferReferenceMatchedBy.COMPACT_RECEIPT_NUMBER,
  OrderTransferReferenceMatchedBy.TRANSFER_CONTENT,
]);

export const OrderTransferReferenceResolveQuerySchema = z.object({
  q: z.string().trim().max(2000).optional(),
  reference: z.string().trim().max(2000).optional(),
  orderCode: z.string().trim().max(64).optional(),
  receiptNumber: z.string().trim().max(64).optional(),
  transferContent: z.string().trim().max(2000).optional(),
  customerId: z.string().trim().max(128).optional(),
});
export type OrderTransferReferenceResolveQuery = z.infer<
  typeof OrderTransferReferenceResolveQuerySchema
>;

export const OrderTransferReferenceResolveResponseSchema = z.object({
  matched: z.boolean(),
  matchedBy: OrderTransferReferenceMatchedBySchema.nullable(),
  normalizedQuery: z.string(),
  orderCode: z.string().nullable(),
  orderId: z.string().nullable().optional(),
  customerId: z.string().nullable().optional(),
  orderStatus: z.string().nullable().optional(),
  paymentStatus: z.string().nullable().optional(),
  grandTotalVnd: z.number().nonnegative().nullable().optional(),
  paidAt: z.string().nullable().optional(),
  deliveredAt: z.string().nullable().optional(),
  receiptNumber: z.string().nullable().optional(),
  receiptType: z.string().nullable().optional(),
  receiptAmountVnd: z.number().nonnegative().nullable().optional(),
});
export type OrderTransferReferenceResolveResponse = z.infer<
  typeof OrderTransferReferenceResolveResponseSchema
>;
export type OrderTransferReferenceResolveResponseDto = OrderTransferReferenceResolveResponse;
export type OrderTransferReferenceResolveResponseDTO = OrderTransferReferenceResolveResponse;
export const OrderTransferReferenceLookupResponseSchema =
  OrderTransferReferenceResolveResponseSchema;
export type OrderTransferReferenceLookupResponse = OrderTransferReferenceResolveResponse;

// ============================================================================
// Wave 2: Exact SQL COUNT(*) KPI Counts for Admin Orders, RMA & BFF Overview
// Eliminates `?limit=200` array-length truncation when > 200 orders/RMAs exist.
// ============================================================================

export const AdminOrdersRmaKpiCountsDtoSchema = z.object({
  totalOrders: z.number().int().nonnegative(),
  pendingOrders: z.number().int().nonnegative(),
  shippingOrders: z.number().int().nonnegative(),
  completedOrders: z.number().int().nonnegative(),
  cancelledOrders: z.number().int().nonnegative(),
  totalRmas: z.number().int().nonnegative(),
  pendingRmas: z.number().int().nonnegative(),
  approvedRmas: z.number().int().nonnegative(),
  latePaymentAlerts: z.number().int().nonnegative().optional(),
  completedRmas: z.number().int().nonnegative().optional(),
  rejectedRmas: z.number().int().nonnegative().optional(),
  totalRevenueVnd: z.number().int().nonnegative().optional(),
  generatedAt: z.string().optional(),
});
export type AdminOrdersRmaKpiCountsDto = z.infer<typeof AdminOrdersRmaKpiCountsDtoSchema>;
export type AdminOrdersRmaKpiCountsDTO = AdminOrdersRmaKpiCountsDto;
