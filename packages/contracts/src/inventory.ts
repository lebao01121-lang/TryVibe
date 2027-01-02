import { z } from 'zod';

export const WarehouseType = {
  CENTRAL: 'CENTRAL',
  SHOWROOM: 'SHOWROOM',
} as const;
export type WarehouseType = (typeof WarehouseType)[keyof typeof WarehouseType];
export const WarehouseTypeSchema = z.enum([WarehouseType.CENTRAL, WarehouseType.SHOWROOM]);

export const ReservationType = {
  CHECKOUT: 'CHECKOUT',
  SIZE_EXCHANGE: 'SIZE_EXCHANGE',
} as const;
export type ReservationType = (typeof ReservationType)[keyof typeof ReservationType];
export const ReservationTypeSchema = z.enum([
  ReservationType.CHECKOUT,
  ReservationType.SIZE_EXCHANGE,
]);

export const ReservationStatus = {
  ACTIVE: 'ACTIVE',
  COMMITTED: 'COMMITTED',
  RELEASED: 'RELEASED',
  EXPIRED: 'EXPIRED',
} as const;
export type ReservationStatus = (typeof ReservationStatus)[keyof typeof ReservationStatus];
export const ReservationStatusSchema = z.enum([
  ReservationStatus.ACTIVE,
  ReservationStatus.COMMITTED,
  ReservationStatus.RELEASED,
  ReservationStatus.EXPIRED,
]);

export const InventoryLedgerReason = {
  INITIAL_SEED: 'INITIAL_SEED',
  RESERVE: 'RESERVE',
  COMMIT: 'COMMIT',
  OUTBOUND_SHIP: 'OUTBOUND_SHIP',
  RELEASE_EXPIRED: 'RELEASE_EXPIRED',
  CANCEL_RELEASE: 'CANCEL_RELEASE',
  GRN_INBOUND: 'GRN_INBOUND',
  RMA_RESTOCK: 'RMA_RESTOCK',
  OUTBOUND_RTV: 'OUTBOUND_RTV',
  SHRINKAGE_WRITE_OFF: 'SHRINKAGE_WRITE_OFF',
  ADJUSTMENT: 'ADJUSTMENT',
  TRANSFER_IN_TRANSIT: 'TRANSFER_IN_TRANSIT',
  TRANSFER_OUT: 'TRANSFER_OUT',
  TRANSFER_IN: 'TRANSFER_IN',
} as const;
export type InventoryLedgerReason =
  (typeof InventoryLedgerReason)[keyof typeof InventoryLedgerReason];

/**
 * 13 standardized ERP StockMovementLedger v2 reason codes (lotrinh.md v8.1 §2.4).
 * Legacy `TRANSFER_OUT` remains accepted on `InventoryLedgerReasonSchema` for backward compatibility.
 */
export const STANDARD_INVENTORY_LEDGER_REASONS = [
  InventoryLedgerReason.INITIAL_SEED,
  InventoryLedgerReason.RESERVE,
  InventoryLedgerReason.COMMIT,
  InventoryLedgerReason.OUTBOUND_SHIP,
  InventoryLedgerReason.RELEASE_EXPIRED,
  InventoryLedgerReason.CANCEL_RELEASE,
  InventoryLedgerReason.GRN_INBOUND,
  InventoryLedgerReason.RMA_RESTOCK,
  InventoryLedgerReason.OUTBOUND_RTV,
  InventoryLedgerReason.SHRINKAGE_WRITE_OFF,
  InventoryLedgerReason.ADJUSTMENT,
  InventoryLedgerReason.TRANSFER_IN_TRANSIT,
  InventoryLedgerReason.TRANSFER_IN,
] as const;

export const StandardInventoryLedgerReasonSchema = z.enum(STANDARD_INVENTORY_LEDGER_REASONS);

export const InventoryLedgerReasonSchema = z.enum([
  InventoryLedgerReason.INITIAL_SEED,
  InventoryLedgerReason.RESERVE,
  InventoryLedgerReason.COMMIT,
  InventoryLedgerReason.OUTBOUND_SHIP,
  InventoryLedgerReason.RELEASE_EXPIRED,
  InventoryLedgerReason.CANCEL_RELEASE,
  InventoryLedgerReason.GRN_INBOUND,
  InventoryLedgerReason.RMA_RESTOCK,
  InventoryLedgerReason.OUTBOUND_RTV,
  InventoryLedgerReason.SHRINKAGE_WRITE_OFF,
  InventoryLedgerReason.ADJUSTMENT,
  InventoryLedgerReason.TRANSFER_IN_TRANSIT,
  InventoryLedgerReason.TRANSFER_OUT,
  InventoryLedgerReason.TRANSFER_IN,
]);

export const BatchAvailabilityRequestSchema = z.object({
  skuIds: z.array(z.string().min(1)).min(1).max(200),
  warehouseCode: z.string().min(1).optional(),
});
export type BatchAvailabilityRequest = z.infer<typeof BatchAvailabilityRequestSchema>;

export const WarehouseStockBreakdownSchema = z.object({
  warehouseId: z.string().min(1),
  warehouseCode: z.string().min(1),
  warehouseName: z.string().min(1),
  warehouseType: WarehouseTypeSchema,
  availableQty: z.number().int().nonnegative(),
  reservedQty: z.number().int().nonnegative(),
  committedQty: z.number().int().nonnegative(),
});
export type WarehouseStockBreakdown = z.infer<typeof WarehouseStockBreakdownSchema>;

export const SkuAvailabilityDtoSchema = z.object({
  skuId: z.string().min(1),
  productId: z.string().min(1),
  availableQty: z.number().int().nonnegative(),
  reservedQty: z.number().int().nonnegative(),
  committedQty: z.number().int().nonnegative(),
  inStock: z.boolean(),
  lowStockWarning: z.boolean(),
  safetyThreshold: z.number().int().nonnegative(),
  warehouses: z.array(WarehouseStockBreakdownSchema),
});
export type SkuAvailabilityDto = z.infer<typeof SkuAvailabilityDtoSchema>;

export const BatchAvailabilityResponseSchema = z.object({
  items: z.record(SkuAvailabilityDtoSchema),
  list: z.array(SkuAvailabilityDtoSchema),
});
export type BatchAvailabilityResponse = z.infer<typeof BatchAvailabilityResponseSchema>;

export const ReserveStockItemSchema = z.object({
  skuId: z.string().min(1),
  qty: z.number().int().positive(),
});
export type ReserveStockItem = z.infer<typeof ReserveStockItemSchema>;

export const ReserveStockRequestSchema = z.object({
  referenceId: z.string().min(1),
  reservationType: ReservationTypeSchema.default(ReservationType.CHECKOUT),
  items: z.array(ReserveStockItemSchema).min(1).max(100),
  preferredWarehouseCode: z.string().min(1).optional(),
  ttlSeconds: z.number().int().positive().max(86400).default(900),
  idempotencyKey: z.string().min(1),
});
export type ReserveStockRequest = z.infer<typeof ReserveStockRequestSchema>;

export const ReservedStockLineSchema = z.object({
  skuId: z.string().min(1),
  qty: z.number().int().positive(),
  warehouseId: z.string().min(1),
  warehouseCode: z.string().min(1),
});
export type ReservedStockLine = z.infer<typeof ReservedStockLineSchema>;

export const ReserveStockResponseSchema = z.object({
  reservationId: z.string().min(1),
  referenceId: z.string().min(1),
  status: ReservationStatusSchema,
  expiresAt: z.string(),
  idempotentReplay: z.boolean(),
  items: z.array(ReservedStockLineSchema),
});
export type ReserveStockResponse = z.infer<typeof ReserveStockResponseSchema>;

export const InsufficientStockDetailSchema = z.object({
  skuId: z.string().min(1),
  requestedQty: z.number().int().positive(),
  availableQty: z.number().int().nonnegative(),
});
export type InsufficientStockDetail = z.infer<typeof InsufficientStockDetailSchema>;

export const CommitReservationRequestSchema = z
  .object({
    reservationId: z.string().min(1).optional(),
    referenceId: z.string().min(1).optional(),
    orderId: z.string().min(1).optional(),
    idempotencyKey: z.string().min(1).optional(),
  })
  .refine((v) => Boolean(v.reservationId || v.referenceId), {
    message: 'Either reservationId or referenceId is required',
  });
export type CommitReservationRequest = z.infer<typeof CommitReservationRequestSchema>;

export const ReleaseReservationRequestSchema = z
  .object({
    reservationId: z.string().min(1).optional(),
    referenceId: z.string().min(1).optional(),
    reason: z
      .enum([InventoryLedgerReason.RELEASE_EXPIRED, InventoryLedgerReason.CANCEL_RELEASE])
      .default(InventoryLedgerReason.CANCEL_RELEASE),
  })
  .refine((v) => Boolean(v.reservationId || v.referenceId), {
    message: 'Either reservationId or referenceId is required',
  });
export type ReleaseReservationRequest = z.infer<typeof ReleaseReservationRequestSchema>;

export const WarehouseDtoSchema = z.object({
  id: z.string().min(1),
  code: z.string().min(1),
  name: z.string().min(1),
  warehouseType: WarehouseTypeSchema,
  city: z.string().min(1),
  address: z.string().nullable().optional(),
  isActive: z.boolean(),
  priority: z.number().int(),
  createdAt: z.string().optional(),
});
export type WarehouseDto = z.infer<typeof WarehouseDtoSchema>;

export const StockLevelAdminDtoSchema = z.object({
  id: z.string().min(1),
  skuId: z.string().min(1),
  skuCode: z.string().optional(),
  productId: z.string().min(1),
  warehouseId: z.string().min(1),
  warehouseCode: z.string().min(1),
  warehouseName: z.string().min(1),
  availableQty: z.number().int().nonnegative(),
  reservedQty: z.number().int().nonnegative(),
  committedQty: z.number().int().nonnegative(),
  damagedQty: z.number().int().nonnegative().optional(),
  inTransitQty: z.number().int().nonnegative().optional(),
  safetyThreshold: z.number().int().nonnegative(),
  lowStockWarning: z.boolean(),
  updatedAt: z.string(),
});
export type StockLevelAdminDto = z.infer<typeof StockLevelAdminDtoSchema>;

export const StockReservationAdminDtoSchema = z.object({
  id: z.string().min(1),
  referenceId: z.string().min(1),
  reservationType: ReservationTypeSchema,
  status: ReservationStatusSchema,
  idempotencyKey: z.string().min(1),
  warehouseId: z.string().min(1).nullable().optional(),
  warehouseCode: z.string().nullable().optional(),
  items: z.array(ReservedStockLineSchema),
  expiresAt: z.string(),
  committedAt: z.string().nullable().optional(),
  releasedAt: z.string().nullable().optional(),
  createdAt: z.string(),
});
export type StockReservationAdminDto = z.infer<typeof StockReservationAdminDtoSchema>;

export const InventoryLedgerEntryDtoSchema = z.object({
  id: z.string().min(1),
  skuId: z.string().min(1),
  warehouseId: z.string().min(1),
  warehouseCode: z.string().optional(),
  deltaAvailable: z.number().int(),
  deltaReserved: z.number().int(),
  deltaCommitted: z.number().int(),
  deltaDamaged: z.number().int().optional(),
  deltaInTransit: z.number().int().optional(),
  balanceAvailable: z.number().int().nonnegative(),
  /** Layer 5 Redacted when caller lacks cost-price permission. */
  unitCostVnd: z.number().int().nonnegative().optional(),
  totalValueVnd: z.number().int().optional(),
  wacAfterVnd: z.number().int().nonnegative().optional(),
  batchCode: z.string().max(64).nullable().optional(),
  referenceType: z.string().max(48).nullable().optional(),
  reason: InventoryLedgerReasonSchema,
  referenceId: z.string().nullable(),
  actorId: z.string().nullable().optional(),
  note: z.string().nullable().optional(),
  createdAt: z.string(),
});
export type InventoryLedgerEntryDto = z.infer<typeof InventoryLedgerEntryDtoSchema>;

// ----------------------------------------------------------------------------
// Stage P2.1: Inventory Adjustments, Transfers, Warehouses & Safety Threshold
// ----------------------------------------------------------------------------

export const InventoryAdjustmentDtoSchema = z.object({
  sku: z.string().trim().min(1).optional(),
  skuId: z.string().trim().min(1).optional(),
  warehouseCode: z.string().trim().min(1),
  deltaAvailable: z.coerce.number().int().default(0),
  deltaDamaged: z.coerce.number().int().default(0),
  reasonCode: z.string().trim().min(1).max(80),
  note: z.string().max(500).optional(),
  actorId: z.string().trim().optional(),
  actorEmail: z.string().trim().optional(),
});
export type InventoryAdjustmentDto = z.infer<typeof InventoryAdjustmentDtoSchema>;

export const InventoryTransferDtoSchema = z.object({
  sku: z.string().trim().min(1).optional(),
  skuId: z.string().trim().min(1).optional(),
  fromWarehouseCode: z.string().trim().min(1),
  toWarehouseCode: z.string().trim().min(1),
  quantity: z.coerce.number().int().positive(),
  note: z.string().max(500).optional(),
  actorId: z.string().trim().optional(),
  actorEmail: z.string().trim().optional(),
});
export type InventoryTransferDto = z.infer<typeof InventoryTransferDtoSchema>;

export const CreateWarehouseDtoSchema = z.object({
  code: z.string().trim().min(2).max(40),
  name: z.string().trim().min(2).max(160),
  warehouseType: WarehouseTypeSchema.default(WarehouseType.SHOWROOM),
  city: z.string().trim().min(1).max(100),
  address: z.string().max(300).nullable().optional(),
  isActive: z.boolean().default(true),
  priority: z.coerce.number().int().default(10),
});
export type CreateWarehouseDto = z.infer<typeof CreateWarehouseDtoSchema>;

export const UpdateWarehouseDtoSchema = CreateWarehouseDtoSchema.omit({ code: true }).partial();
export type UpdateWarehouseDto = z.infer<typeof UpdateWarehouseDtoSchema>;

export const UpdateSafetyThresholdDtoSchema = z.object({
  safetyThreshold: z.coerce.number().int().nonnegative().max(100_000),
  warehouseCode: z.string().trim().min(1).optional(),
});
export type UpdateSafetyThresholdDto = z.infer<typeof UpdateSafetyThresholdDtoSchema>;

export const InventoryLedgerQuerySchema = z.object({
  page: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().positive().max(200).optional(),
  sku: z.string().trim().optional(),
  warehouseCode: z.string().trim().optional(),
  movementType: z.string().trim().optional(),
  reason: z.string().trim().optional(),
});
export type InventoryLedgerQuery = z.infer<typeof InventoryLedgerQuerySchema>;

// ----------------------------------------------------------------------------
// Stage 5: Moving WAC, FIFO Cost Lots, Aging Buckets, Stock Card, Landed Cost
// & Outbound Ship / RMA Restock Contracts
// ----------------------------------------------------------------------------

export const InventoryAgingBucketKey = {
  DAYS_0_30: '0-30',
  DAYS_31_60: '31-60',
  DAYS_61_90: '61-90',
  DAYS_90_PLUS: '90+',
} as const;
export type InventoryAgingBucketKey =
  (typeof InventoryAgingBucketKey)[keyof typeof InventoryAgingBucketKey];
export const InventoryAgingBucketKeySchema = z.enum([
  InventoryAgingBucketKey.DAYS_0_30,
  InventoryAgingBucketKey.DAYS_31_60,
  InventoryAgingBucketKey.DAYS_61_90,
  InventoryAgingBucketKey.DAYS_90_PLUS,
]);

export const InventoryAgingBucketSummarySchema = z.object({
  bucket: InventoryAgingBucketKeySchema,
  lotCount: z.number().int().nonnegative(),
  qty: z.number().int().nonnegative(),
  /** Layer 5 Redacted when caller lacks cost-price permission. */
  totalInventoryValueVnd: z.number().int().nonnegative().optional(),
  agingValueVnd: z.number().int().nonnegative().optional(),
  sharePct: z.number().min(0).max(100).optional(),
});
export type InventoryAgingBucketSummary = z.infer<typeof InventoryAgingBucketSummarySchema>;

export const InventoryCostLotDtoSchema = z.object({
  lotId: z.string().min(1),
  skuId: z.string().min(1),
  skuCode: z.string().min(1).optional(),
  warehouseId: z.string().min(1),
  warehouseCode: z.string().min(1).optional(),
  grnItemId: z.string().min(1).nullable().optional(),
  supplierId: z.string().min(1).nullable().optional(),
  batchCode: z.string().min(1).max(64),
  receivedAt: z.string(),
  ageDays: z.number().int().nonnegative().optional(),
  agingBucket: InventoryAgingBucketKeySchema.optional(),
  initialQty: z.number().int().nonnegative(),
  remainingQty: z.number().int().nonnegative(),
  /** Layer 5 Redacted when caller lacks cost-price permission. */
  landedUnitCostVnd: z.number().int().nonnegative().optional(),
  remainingValueVnd: z.number().int().nonnegative().optional(),
  totalValueVnd: z.number().int().nonnegative().optional(),
  createdAt: z.string().optional(),
});
export type InventoryCostLotDto = z.infer<typeof InventoryCostLotDtoSchema>;
export type InventoryCostLotDTO = InventoryCostLotDto;

export const SkuValuationDtoSchema = z.object({
  skuId: z.string().min(1),
  skuCode: z.string().min(1).optional(),
  productId: z.string().min(1).optional(),
  productName: z.string().optional(),
  warehouseId: z.string().min(1).nullable().optional(),
  warehouseCode: z.string().min(1).nullable().optional(),
  onHandQty: z.number().int().nonnegative(),
  availableQty: z.number().int().nonnegative().optional(),
  reservedQty: z.number().int().nonnegative().optional(),
  committedQty: z.number().int().nonnegative().optional(),
  inTransitQty: z.number().int().nonnegative().optional(),
  damagedQty: z.number().int().nonnegative().optional(),
  /** Layer 5 Redacted when caller lacks cost-price permission. */
  weightedAvgCostVnd: z.number().int().nonnegative().optional(),
  totalInventoryValueVnd: z.number().int().nonnegative().optional(),
  lastGrnUnitCostVnd: z.number().int().nonnegative().nullable().optional(),
  firstInboundAt: z.string().nullable().optional(),
  lastInboundAt: z.string().nullable().optional(),
  updatedAt: z.string(),
  agingBuckets: z.array(InventoryAgingBucketSummarySchema).optional(),
  lots: z.array(InventoryCostLotDtoSchema).optional(),
});
export type SkuValuationDto = z.infer<typeof SkuValuationDtoSchema>;
export type SkuValuationDTO = SkuValuationDto;

export const InventoryValuationsQuerySchema = z.object({
  warehouseId: z.string().trim().min(1).optional(),
  warehouseCode: z.string().trim().min(1).optional(),
  skuId: z.string().trim().min(1).optional(),
  search: z.string().trim().optional(),
  q: z.string().trim().optional(),
});
export type InventoryValuationsQuery = z.infer<typeof InventoryValuationsQuerySchema>;

export const InventoryValuationsSummarySchema = z.object({
  totalSkus: z.number().int().nonnegative(),
  totalOnHandQty: z.number().int().nonnegative(),
  totalAvailableQty: z.number().int().nonnegative(),
  totalReservedQty: z.number().int().nonnegative(),
  totalCommittedQty: z.number().int().nonnegative(),
  totalInTransitQty: z.number().int().nonnegative(),
  totalDamagedQty: z.number().int().nonnegative(),
  /** Layer 5 Redacted when caller lacks cost-price permission. */
  totalInventoryValueVnd: z.number().int().nonnegative().optional(),
});
export type InventoryValuationsSummary = z.infer<typeof InventoryValuationsSummarySchema>;

export const InventoryValuationsResponseDtoSchema = z.object({
  summary: InventoryValuationsSummarySchema,
  agingBuckets: z.array(InventoryAgingBucketSummarySchema),
  fifoLots: z.array(InventoryCostLotDtoSchema),
  items: z.array(SkuValuationDtoSchema),
  costDataRedacted: z.boolean().optional(),
  generatedAt: z.string().optional(),
});
export type InventoryValuationsResponseDto = z.infer<typeof InventoryValuationsResponseDtoSchema>;
export type InventoryValuationsResponseDTO = InventoryValuationsResponseDto;

export const StockCardMovementDtoSchema = z.object({
  id: z.string().min(1),
  skuId: z.string().min(1),
  warehouseId: z.string().min(1),
  warehouseCode: z.string().min(1).optional(),
  deltaAvailable: z.number().int(),
  deltaReserved: z.number().int(),
  deltaCommitted: z.number().int(),
  deltaDamaged: z.number().int().default(0),
  deltaInTransit: z.number().int().default(0),
  netQtyDelta: z.number().int().optional(),
  balanceAvailableAfter: z.number().int().nonnegative().optional(),
  runningQtyAfter: z.number().int().nonnegative().optional(),
  /** Layer 5 Redacted when caller lacks cost-price permission. */
  runningValueAfterVnd: z.number().int().nonnegative().optional(),
  unitCostVnd: z.number().int().nonnegative().optional(),
  totalValueVnd: z.number().int().optional(),
  wacAfterVnd: z.number().int().nonnegative().optional(),
  batchCode: z.string().max(64).nullable().optional(),
  referenceType: z.string().max(48).nullable().optional(),
  referenceId: z.string().max(128).nullable().optional(),
  reason: InventoryLedgerReasonSchema.optional(),
  reasonCode: InventoryLedgerReasonSchema,
  actorId: z.string().nullable().optional(),
  note: z.string().nullable().optional(),
  createdAt: z.string(),
});
export type StockCardMovementDto = z.infer<typeof StockCardMovementDtoSchema>;
export type StockCardMovementDTO = StockCardMovementDto;

export const StockCardCurrentStockSchema = z.object({
  availableQty: z.number().int().nonnegative(),
  reservedQty: z.number().int().nonnegative(),
  committedQty: z.number().int().nonnegative(),
  inTransitQty: z.number().int().nonnegative(),
  damagedQty: z.number().int().nonnegative(),
  onHandQty: z.number().int().nonnegative(),
});
export type StockCardCurrentStock = z.infer<typeof StockCardCurrentStockSchema>;

export const StockCardEquationDtoSchema = z.object({
  openingQty: z.number().int().nonnegative(),
  grnInboundQty: z.number().int().nonnegative(),
  rmaRestockQty: z.number().int().nonnegative(),
  transferInQty: z.number().int().nonnegative(),
  adjustmentPlusQty: z.number().int().nonnegative(),
  outboundShipQty: z.number().int().nonnegative(),
  outboundRtvQty: z.number().int().nonnegative(),
  shrinkageQty: z.number().int().nonnegative(),
  transferOutQty: z.number().int().nonnegative(),
  adjustmentMinusQty: z.number().int().nonnegative(),
  computedClosingQty: z.number().int(),
  actualClosingQty: z.number().int().nonnegative(),
  qtyVariance: z.number().int(),
  /** Layer 5 Redacted when caller lacks cost-price permission. */
  valueVarianceVnd: z.number().int().optional(),
});
export type StockCardEquationDto = z.infer<typeof StockCardEquationDtoSchema>;

export const StockCardQuerySchema = z.object({
  warehouseId: z.string().trim().min(1).optional(),
  warehouseCode: z.string().trim().min(1).optional(),
  dateFrom: z.string().trim().min(1).optional(),
  dateTo: z.string().trim().min(1).optional(),
});
export type StockCardQuery = z.infer<typeof StockCardQuerySchema>;

export const StockCardResponseDtoSchema = z.object({
  skuId: z.string().min(1),
  skuCode: z.string().min(1).optional(),
  warehouseId: z.string().min(1).nullable().optional(),
  warehouseCode: z.string().min(1).nullable().optional(),
  dateFrom: z.string().nullable().optional(),
  dateTo: z.string().nullable().optional(),
  openingQty: z.number().int().nonnegative(),
  /** Layer 5 Redacted when caller lacks cost-price permission. */
  openingValueVnd: z.number().int().nonnegative().optional(),
  closingQty: z.number().int().nonnegative(),
  /** Layer 5 Redacted when caller lacks cost-price permission. */
  closingValueVnd: z.number().int().nonnegative().optional(),
  weightedAvgCostVnd: z.number().int().nonnegative().optional(),
  totalInventoryValueVnd: z.number().int().nonnegative().optional(),
  balanced: z.boolean(),
  currentStock: StockCardCurrentStockSchema.optional(),
  equation: StockCardEquationDtoSchema.optional(),
  costDataRedacted: z.boolean().optional(),
  movements: z.array(StockCardMovementDtoSchema),
});
export type StockCardResponseDto = z.infer<typeof StockCardResponseDtoSchema>;
export type StockCardResponseDTO = StockCardResponseDto;

export const GrnLandedCostInputSchema = z.object({
  freightCostVnd: z.coerce.number().int().nonnegative().default(0),
  importDutyVnd: z.coerce.number().int().nonnegative().default(0),
  packagingCostVnd: z.coerce.number().int().nonnegative().default(0),
  otherLandedCostVnd: z.coerce.number().int().nonnegative().default(0),
});
export type GrnLandedCostInput = z.infer<typeof GrnLandedCostInputSchema>;

export const OutboundShipItemInputSchema = z.object({
  skuId: z.string().min(1),
  qty: z.number().int().positive(),
  orderItemId: z.string().min(1).optional(),
  warehouseId: z.string().min(1).optional(),
  warehouseCode: z.string().min(1).optional(),
});
export type OutboundShipItemInput = z.infer<typeof OutboundShipItemInputSchema>;

export const OutboundShipRequestSchema = z.object({
  orderId: z.string().min(1),
  orderCode: z.string().min(1).optional(),
  shipmentId: z.string().min(1).optional(),
  warehouseId: z.string().min(1).optional(),
  warehouseCode: z.string().min(1).optional(),
  idempotencyKey: z.string().min(1).optional(),
  actorId: z.string().min(1).optional(),
  items: z.array(OutboundShipItemInputSchema).min(1).max(200),
});
export type OutboundShipRequest = z.infer<typeof OutboundShipRequestSchema>;

export const OutboundShipConsumedLotSchema = z.object({
  lotId: z.string().min(1),
  batchCode: z.string().min(1).max(64),
  supplierId: z.string().min(1).nullable().optional(),
  qty: z.number().int().positive(),
  landedUnitCostVnd: z.number().int().nonnegative().optional(),
});
export type OutboundShipConsumedLot = z.infer<typeof OutboundShipConsumedLotSchema>;

export const OutboundShipItemResultSchema = z.object({
  skuId: z.string().min(1),
  orderItemId: z.string().min(1).optional(),
  warehouseId: z.string().min(1).optional(),
  warehouseCode: z.string().min(1).optional(),
  shippedQty: z.number().int().positive(),
  unitCostSnapshotVnd: z.number().int().nonnegative(),
  cogsTotalVnd: z.number().int().nonnegative(),
  supplierBatchCode: z.string().min(1).max(64),
  wacAfterVnd: z.number().int().nonnegative().optional(),
  consumedLots: z.array(OutboundShipConsumedLotSchema),
});
export type OutboundShipItemResult = z.infer<typeof OutboundShipItemResultSchema>;

export const OutboundShipResponseSchema = z.object({
  orderId: z.string().min(1),
  shipmentId: z.string().min(1).nullable().optional(),
  idempotentReplay: z.boolean().default(false),
  shippedAt: z.string().optional(),
  totalShippedQty: z.number().int().nonnegative(),
  totalCogsVnd: z.number().int().nonnegative(),
  items: z.array(OutboundShipItemResultSchema),
});
export type OutboundShipResponse = z.infer<typeof OutboundShipResponseSchema>;

export const RmaRestockRequestSchema = z.object({
  rmaId: z.string().min(1).optional(),
  orderId: z.string().min(1).optional(),
  skuId: z.string().min(1),
  qty: z.number().int().positive(),
  restockable: z.boolean(),
  warehouseId: z.string().min(1).optional(),
  warehouseCode: z.string().min(1).optional(),
  unitCostSnapshotVnd: z.number().int().nonnegative().optional(),
  supplierBatchCode: z.string().max(64).nullable().optional(),
  referenceId: z.string().min(1).optional(),
  actorId: z.string().min(1).optional(),
  note: z.string().max(500).optional(),
});
export type RmaRestockRequest = z.infer<typeof RmaRestockRequestSchema>;

export const RmaRestockResponseSchema = z.object({
  skuId: z.string().min(1),
  warehouseId: z.string().min(1),
  warehouseCode: z.string().min(1),
  qty: z.number().int().positive(),
  restockable: z.boolean(),
  availableQty: z.number().int().nonnegative(),
  damagedQty: z.number().int().nonnegative(),
  unitCostVnd: z.number().int().nonnegative().optional(),
  totalValueVnd: z.number().int().nonnegative().optional(),
  wacAfterVnd: z.number().int().nonnegative().optional(),
  batchCode: z.string().max(64).nullable().optional(),
  idempotentReplay: z.boolean().default(false),
});
export type RmaRestockResponse = z.infer<typeof RmaRestockResponseSchema>;

// ----------------------------------------------------------------------------
// Stage 6: 2-Step Warehouse Transfer Orders (`IN_TRANSIT` Control)
// ----------------------------------------------------------------------------

export const WarehouseTransferStatus = {
  DRAFT: 'DRAFT',
  APPROVED: 'APPROVED',
  IN_TRANSIT: 'IN_TRANSIT',
  RECEIVED_PARTIAL: 'RECEIVED_PARTIAL',
  COMPLETED: 'COMPLETED',
  CANCELLED: 'CANCELLED',
} as const;
export type WarehouseTransferStatus =
  (typeof WarehouseTransferStatus)[keyof typeof WarehouseTransferStatus];
export const WarehouseTransferStatusSchema = z.enum([
  WarehouseTransferStatus.DRAFT,
  WarehouseTransferStatus.APPROVED,
  WarehouseTransferStatus.IN_TRANSIT,
  WarehouseTransferStatus.RECEIVED_PARTIAL,
  WarehouseTransferStatus.COMPLETED,
  WarehouseTransferStatus.CANCELLED,
]);

export const WarehouseTransferItemInputSchema = z.object({
  skuId: z.string().min(1),
  skuCode: z.string().min(1).optional(),
  requestedQty: z.coerce.number().int().positive().max(100_000),
});
export type WarehouseTransferItemInput = z.infer<typeof WarehouseTransferItemInputSchema>;

export const CreateWarehouseTransferSchema = z
  .object({
    fromWarehouseCode: z.string().trim().min(1).max(64),
    toWarehouseCode: z.string().trim().min(1).max(64),
    expectedArrivalDate: z.string().max(32).nullable().optional(),
    note: z.string().max(500).nullable().optional(),
    items: z.array(WarehouseTransferItemInputSchema).min(1).max(200),
  })
  .refine((v) => v.fromWarehouseCode !== v.toWarehouseCode, {
    message: 'Source and destination warehouses must be different',
  });
export type CreateWarehouseTransferInput = z.infer<typeof CreateWarehouseTransferSchema>;
export type CreateWarehouseTransferDto = CreateWarehouseTransferInput;
export type CreateWarehouseTransferDTO = CreateWarehouseTransferInput;

export const ReceiveWarehouseTransferItemSchema = z.object({
  transferItemId: z.string().min(1).optional(),
  skuId: z.string().min(1),
  acceptedQty: z.coerce.number().int().nonnegative(),
  damagedQty: z.coerce.number().int().nonnegative().default(0),
  note: z.string().max(300).optional(),
});
export type ReceiveWarehouseTransferItem = z.infer<typeof ReceiveWarehouseTransferItemSchema>;

export const ReceiveWarehouseTransferSchema = z.object({
  note: z.string().max(500).nullable().optional(),
  items: z.array(ReceiveWarehouseTransferItemSchema).min(1).max(200),
});
export type ReceiveWarehouseTransferInput = z.infer<typeof ReceiveWarehouseTransferSchema>;
export type ReceiveWarehouseTransferDto = ReceiveWarehouseTransferInput;
export type ReceiveWarehouseTransferDTO = ReceiveWarehouseTransferInput;

export const WarehouseTransferItemDtoSchema = z.object({
  id: z.string().min(1),
  transferOrderId: z.string().min(1),
  skuId: z.string().min(1),
  skuCode: z.string().optional(),
  productName: z.string().nullable().optional(),
  requestedQty: z.number().int().positive(),
  dispatchedQty: z.number().int().nonnegative(),
  receivedQty: z.number().int().nonnegative(),
  damagedQty: z.number().int().nonnegative(),
  /** Layer 5 Redacted when caller lacks cost-price permission. */
  unitCostVnd: z.number().int().nonnegative().optional(),
  totalValueVnd: z.number().int().nonnegative().optional(),
});
export type WarehouseTransferItemDto = z.infer<typeof WarehouseTransferItemDtoSchema>;
export type WarehouseTransferItemDTO = WarehouseTransferItemDto;

export const WarehouseTransferOrderDtoSchema = z.object({
  id: z.string().min(1),
  transferCode: z.string().min(1),
  fromWarehouseId: z.string().min(1).optional(),
  fromWarehouseCode: z.string().min(1),
  toWarehouseId: z.string().min(1).optional(),
  toWarehouseCode: z.string().min(1),
  status: WarehouseTransferStatusSchema,
  note: z.string().nullable().optional(),
  expectedArrivalDate: z.string().nullable().optional(),
  createdBy: z.string().nullable().optional(),
  approvedBy: z.string().nullable().optional(),
  approvedAt: z.string().nullable().optional(),
  dispatchedBy: z.string().nullable().optional(),
  dispatchedAt: z.string().nullable().optional(),
  receivedBy: z.string().nullable().optional(),
  receivedAt: z.string().nullable().optional(),
  totalRequestedQty: z.number().int().nonnegative().optional(),
  totalDispatchedQty: z.number().int().nonnegative().optional(),
  totalReceivedQty: z.number().int().nonnegative().optional(),
  totalDamagedQty: z.number().int().nonnegative().optional(),
  /** Layer 5 Redacted when caller lacks cost-price permission. */
  totalValueVnd: z.number().int().nonnegative().optional(),
  items: z.array(WarehouseTransferItemDtoSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type WarehouseTransferOrderDto = z.infer<typeof WarehouseTransferOrderDtoSchema>;
export type WarehouseTransferOrderDTO = WarehouseTransferOrderDto;

// ----------------------------------------------------------------------------
// Phase C: Batch Warehouse Cycle-Count & Catalog SKU Directory Contracts
// ----------------------------------------------------------------------------

export const BatchCycleCountItemDtoSchema = z.object({
  skuId: z.string().trim().min(1),
  skuCode: z.string().trim().min(1).optional(),
  countedQty: z.coerce.number().int().nonnegative().max(1_000_000),
});
export type BatchCycleCountItemDto = z.infer<typeof BatchCycleCountItemDtoSchema>;
export type BatchCycleCountItemDTO = BatchCycleCountItemDto;

export const BatchCycleCountRequestDtoSchema = z.object({
  warehouseCode: z.string().trim().min(1).max(64),
  reason: z.string().trim().min(1).max(160).default('CYCLE_COUNT'),
  note: z.string().max(500).nullable().optional(),
  actorId: z.string().trim().max(140).optional(),
  actorEmail: z.string().trim().max(255).optional(),
  items: z.array(BatchCycleCountItemDtoSchema).min(1).max(500),
});
export type BatchCycleCountRequestDto = z.infer<typeof BatchCycleCountRequestDtoSchema>;
export type BatchCycleCountRequestDTO = BatchCycleCountRequestDto;

export const BatchCycleCountResultItemDtoSchema = z.object({
  skuId: z.string().min(1),
  skuCode: z.string().optional(),
  previousQty: z.number().int().nonnegative(),
  countedQty: z.number().int().nonnegative(),
  deltaQty: z.number().int(),
});
export type BatchCycleCountResultItemDto = z.infer<typeof BatchCycleCountResultItemDtoSchema>;
export type BatchCycleCountResultItemDTO = BatchCycleCountResultItemDto;

export const BatchCycleCountResponseDtoSchema = z.object({
  batchCode: z.string().min(1),
  warehouseCode: z.string().min(1),
  adjustedCount: z.number().int().nonnegative(),
  unchangedCount: z.number().int().nonnegative(),
  items: z.array(BatchCycleCountResultItemDtoSchema),
  countedAt: z.string().optional(),
});
export type BatchCycleCountResponseDto = z.infer<typeof BatchCycleCountResponseDtoSchema>;
export type BatchCycleCountResponseDTO = BatchCycleCountResponseDto;

export const CatalogSkuDirectoryItemDtoSchema = z.object({
  skuId: z.string().min(1),
  skuCode: z.string().min(1),
  productId: z.string().min(1),
  productSlug: z.string().optional(),
  productName: z.string().min(1),
  variantId: z.string().optional(),
  colorName: z.string().min(1),
  colorHex: z.string().nullable().optional(),
  sizeCode: z.string().min(1),
  thumbnailUrl: z.string().nullable(),
  retailPriceVnd: z.number().int().nonnegative(),
  status: z.string().optional(),
  inStock: z.boolean().optional(),
});
export type CatalogSkuDirectoryItemDto = z.infer<typeof CatalogSkuDirectoryItemDtoSchema>;
export type CatalogSkuDirectoryItemDTO = CatalogSkuDirectoryItemDto;
