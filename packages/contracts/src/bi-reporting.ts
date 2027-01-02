import { z } from 'zod';
import { BiAnalyticsRangeSchema } from './analytics';
import { SupplierPriceTierSchema, SupplierSlaTierSchema } from './b2b-procurement';
import { PartnerSeasonalDemandSignalDtoSchema } from './marketing-growth';
import {
  AdminOrdersRmaKpiCountsDtoSchema,
  OrderChannelSchema,
  type AdminOrdersRmaKpiCountsDTO,
  type AdminOrdersRmaKpiCountsDto,
} from './order-rma';

export {
  AdminOrdersRmaKpiCountsDtoSchema,
  type AdminOrdersRmaKpiCountsDTO,
  type AdminOrdersRmaKpiCountsDto,
};

// ============================================================================
// Stage 9B (P2): Canonical SQL BI Reporting, 6 Fashion Inventory KPIs,
// Supplier Profitability, Accounting Export, NHAP_AI v2 & CLEARANCE_ODD_SIZE,
// Strict Partner Forecast Calendar, and Storefront Multi-Signal Recommendations
// ============================================================================

// ----------------------------------------------------------------------------
// 1. Canonical 4-Layer SQL P&L Waterfall (Zero Truncation > 10,000 Orders)
// ----------------------------------------------------------------------------

export const BiGmroiBand = {
  EXCELLENT: 'EXCELLENT',
  HEALTHY: 'HEALTHY',
  WATCH: 'WATCH',
  LOW: 'LOW',
} as const;
export type BiGmroiBand = (typeof BiGmroiBand)[keyof typeof BiGmroiBand];
export const BiGmroiBandSchema = z.enum([
  BiGmroiBand.EXCELLENT,
  BiGmroiBand.HEALTHY,
  BiGmroiBand.WATCH,
  BiGmroiBand.LOW,
]);

/**
 * Maps numeric GMROI to an unrestricted qualitative band so non-cost roles
 * (e.g., CATALOG_AI_OPERATOR) can rank capital efficiency without seeing numeric GMROI/COGS/WAC.
 */
export function classifyGmroiBand(gmroi: number): BiGmroiBand {
  if (!Number.isFinite(gmroi) || gmroi < 1.0) {
    return BiGmroiBand.LOW;
  }
  if (gmroi >= 3.0) {
    return BiGmroiBand.EXCELLENT;
  }
  if (gmroi >= 2.0) {
    return BiGmroiBand.HEALTHY;
  }
  return BiGmroiBand.WATCH;
}

export const BiPnlWaterfallQuerySchema = z.object({
  dateFrom: z.string().trim().min(1).optional(),
  dateTo: z.string().trim().min(1).optional(),
  range: BiAnalyticsRangeSchema.optional(),
  skuId: z.string().trim().min(1).optional(),
  categoryId: z.string().trim().min(1).optional(),
  seasonalCollectionId: z.string().trim().min(1).optional(),
  supplierId: z.string().trim().min(1).optional(),
  orderChannel: OrderChannelSchema.optional(),
});
export type BiPnlWaterfallQuery = z.infer<typeof BiPnlWaterfallQuerySchema>;

export const BiPnlWaterfallLayerCode = {
  LAYER_1_GMV: 'LAYER_1_GMV',
  LAYER_2_NET_REVENUE: 'LAYER_2_NET_REVENUE',
  LAYER_3_GROSS_PROFIT: 'LAYER_3_GROSS_PROFIT',
  LAYER_4_CONTRIBUTION_MARGIN: 'LAYER_4_CONTRIBUTION_MARGIN',
} as const;
export type BiPnlWaterfallLayerCode =
  (typeof BiPnlWaterfallLayerCode)[keyof typeof BiPnlWaterfallLayerCode];
export const BiPnlWaterfallLayerCodeSchema = z.enum([
  BiPnlWaterfallLayerCode.LAYER_1_GMV,
  BiPnlWaterfallLayerCode.LAYER_2_NET_REVENUE,
  BiPnlWaterfallLayerCode.LAYER_3_GROSS_PROFIT,
  BiPnlWaterfallLayerCode.LAYER_4_CONTRIBUTION_MARGIN,
]);

export const BiPnlDeductionLineSchema = z.object({
  key: z.string().min(1),
  labelVi: z.string().min(1),
  amountVnd: z.number().int().nonnegative(),
});
export type BiPnlDeductionLine = z.infer<typeof BiPnlDeductionLineSchema>;

export const BiPnlWaterfallLayerDtoSchema = z.object({
  layer: z.number().int().min(1).max(4),
  code: BiPnlWaterfallLayerCodeSchema,
  labelVi: z.string().min(1),
  /** Layer 5 Redacted / omitted for Layers 3-4 when caller lacks cost-price permission. */
  amountVnd: z.number().int().optional(),
  pctOfGmv: z.number().optional(),
  pctOfNetRevenue: z.number().optional(),
  redacted: z.boolean().default(false),
  deductions: z.array(BiPnlDeductionLineSchema).default([]),
});
export type BiPnlWaterfallLayerDto = z.infer<typeof BiPnlWaterfallLayerDtoSchema>;
export type BiPnlWaterfallLayerDTO = BiPnlWaterfallLayerDto;

export const BiPnlDailyPointDtoSchema = z.object({
  date: z.string().min(1),
  validOrderCount: z.number().int().nonnegative(),
  excludedNonRevenueOrders: z.number().int().nonnegative().default(0),
  unitsSold: z.number().int().nonnegative().default(0),
  // Layer 1 & 2
  gmvVnd: z.number().int().nonnegative(),
  voucherDiscountVnd: z.number().int().nonnegative().default(0),
  comboDiscountVnd: z.number().int().nonnegative().default(0),
  loyaltyDiscountVnd: z.number().int().nonnegative().default(0),
  voucherComboDiscountVnd: z.number().int().nonnegative().optional(),
  rmaRefundVnd: z.number().int().nonnegative().default(0),
  netRevenueVnd: z.number().int(),
  // Layer 3 (Layer 5 Redacted when caller lacks cost-price permission)
  realizedCogsVnd: z.number().int().nonnegative().optional(),
  rmaRestockCogsReversalVnd: z.number().int().nonnegative().optional(),
  cogsTotalVnd: z.number().int().nonnegative().optional(),
  grossProfitVnd: z.number().int().optional(),
  grossMarginPct: z.number().optional(),
  // Layer 4 (Layer 5 Redacted when caller lacks cost-price permission)
  shippingSubsidyVnd: z.number().int().nonnegative().optional(),
  gatewayFeeVnd: z.number().int().nonnegative().optional(),
  packagingCostTotalVnd: z.number().int().nonnegative().optional(),
  packagingCostVnd: z.number().int().nonnegative().optional(),
  affiliateMarketingCostVnd: z.number().int().nonnegative().optional(),
  rmaShrinkageLossVnd: z.number().int().nonnegative().optional(),
  contributionMarginVnd: z.number().int().optional(),
  contributionMarginPct: z.number().optional(),
});
export type BiPnlDailyPointDto = z.infer<typeof BiPnlDailyPointDtoSchema>;
export type BiPnlDailyPointDTO = BiPnlDailyPointDto;

export const BiPnlDimensionBreakdownDtoSchema = z.object({
  dimensionType: z.enum(['CHANNEL', 'CATEGORY', 'SEASON', 'SUPPLIER', 'SKU']),
  dimensionId: z.string().min(1),
  dimensionName: z.string().min(1),
  validOrderCount: z.number().int().nonnegative(),
  unitsSold: z.number().int().nonnegative().default(0),
  gmvVnd: z.number().int().nonnegative(),
  netRevenueVnd: z.number().int(),
  /** Layer 5 Redacted when caller lacks cost-price permission. */
  realizedCogsVnd: z.number().int().nonnegative().optional(),
  grossProfitVnd: z.number().int().optional(),
  grossMarginPct: z.number().optional(),
  contributionMarginVnd: z.number().int().optional(),
  contributionMarginPct: z.number().optional(),
  gmroi: z.number().optional(),
  /** Safe qualitative GMROI ranking (UNRESTRICTED). */
  gmroiBand: BiGmroiBandSchema.optional(),
});
export type BiPnlDimensionBreakdownDto = z.infer<typeof BiPnlDimensionBreakdownDtoSchema>;
export type BiPnlDimensionBreakdownDTO = BiPnlDimensionBreakdownDto;

export const BiLedgerReconciliationDtoSchema = z.object({
  reconciled: z.boolean(),
  inventoryLedgerVarianceVnd: z.number().int(),
  paymentTransactionsVarianceVnd: z.number().int(),
  einvoicesVarianceVnd: z.number().int(),
  totalVarianceVnd: z.number().int(),
  inventoryLedgerReferenceCount: z.number().int().nonnegative().optional(),
  paymentTransactionsReferenceCount: z.number().int().nonnegative().optional(),
  einvoicesReferenceCount: z.number().int().nonnegative().optional(),
  einvoiceSignedTotalVnd: z.number().int().nonnegative().optional(),
  einvoiceAdjustmentTotalVnd: z.number().int().optional(),
  einvoiceNetTotalVnd: z.number().int().optional(),
  /** Layer 5 Redacted when caller lacks cost-price permission. */
  netSettledVnd: z.number().int().optional(),
  checkedAt: z.string(),
});
export type BiLedgerReconciliationDto = z.infer<typeof BiLedgerReconciliationDtoSchema>;
export type BiLedgerReconciliationDTO = BiLedgerReconciliationDto;

export const BiPnlWaterfallResponseDtoSchema = z.object({
  dateFrom: z.string().min(1),
  dateTo: z.string().min(1),
  costDataRedacted: z.boolean().default(false),
  source: z.enum(['SQL_FACT_TABLE', 'MATERIALIZED_VIEW']).default('SQL_FACT_TABLE'),
  /** Canonical SQL BI must NEVER cap or truncate rows (strictly `false`). */
  truncated: z.literal(false),
  totalValidOrders: z.number().int().nonnegative(),
  excludedNonRevenueOrders: z.number().int().nonnegative(),
  totalUnitsSold: z.number().int().nonnegative().default(0),
  // Layer 1 — GMV (valid confirmed/paid orders only)
  gmvVnd: z.number().int().nonnegative(),
  // Layer 2 — Net Revenue (GMV - Voucher - Combo - Loyalty - RMA Refund)
  voucherDiscountVnd: z.number().int().nonnegative(),
  comboDiscountVnd: z.number().int().nonnegative(),
  loyaltyDiscountVnd: z.number().int().nonnegative().default(0),
  rmaRefundVnd: z.number().int().nonnegative(),
  netRevenueVnd: z.number().int(),
  // Layer 3 — Realized COGS & Gross Profit (Layer 5 Redacted)
  realizedCogsVnd: z.number().int().nonnegative().optional(),
  rmaRestockCogsReversalVnd: z.number().int().nonnegative().optional(),
  cogsTotalVnd: z.number().int().nonnegative().optional(),
  grossProfitVnd: z.number().int().optional(),
  grossMarginPct: z.number().optional(),
  // Layer 4 — Operating Cost Deductions & Contribution Margin (Layer 5 Redacted)
  shippingSubsidyVnd: z.number().int().nonnegative().optional(),
  gatewayFeeVnd: z.number().int().nonnegative().optional(),
  packagingCostTotalVnd: z.number().int().nonnegative().optional(),
  affiliateMarketingCostVnd: z.number().int().nonnegative().optional(),
  rmaShrinkageLossVnd: z.number().int().nonnegative().optional(),
  contributionMarginVnd: z.number().int().optional(),
  contributionMarginPct: z.number().optional(),
  // Waterfall layers, daily series, dimensional rollups & 0-VND reconciliation proof
  layers: z.array(BiPnlWaterfallLayerDtoSchema),
  dailySeries: z.array(BiPnlDailyPointDtoSchema),
  byChannel: z.array(BiPnlDimensionBreakdownDtoSchema).optional(),
  byCategory: z.array(BiPnlDimensionBreakdownDtoSchema).optional(),
  bySeason: z.array(BiPnlDimensionBreakdownDtoSchema).optional(),
  bySupplier: z.array(BiPnlDimensionBreakdownDtoSchema).optional(),
  ledgerReconciliation: BiLedgerReconciliationDtoSchema,
  refreshedAt: z.string().optional(),
  generatedAt: z.string(),
});
export type BiPnlWaterfallResponseDto = z.infer<typeof BiPnlWaterfallResponseDtoSchema>;
export type BiPnlWaterfallResponseDTO = BiPnlWaterfallResponseDto;

// ----------------------------------------------------------------------------
// 2. 6 Fashion Inventory KPIs (`bi_sku_inventory_health_facts`) & 4x3 Heatmap
// ----------------------------------------------------------------------------

export const BiAgingBucketsSchema = z.object({
  days0To30: z.number().int().nonnegative(),
  days31To60: z.number().int().nonnegative(),
  days61To90: z.number().int().nonnegative(),
  days90Plus: z.number().int().nonnegative(),
  total: z.number().int().nonnegative().optional(),
});
export type BiAgingBuckets = z.infer<typeof BiAgingBucketsSchema>;

export const BiAgingColumnKey = {
  D0_30: '0_30',
  D31_60: '31_60',
  D61_90: '61_90',
  D90_PLUS: '90_PLUS',
} as const;
export type BiAgingColumnKey = (typeof BiAgingColumnKey)[keyof typeof BiAgingColumnKey];
export const BiAgingColumnKeySchema = z.enum([
  BiAgingColumnKey.D0_30,
  BiAgingColumnKey.D31_60,
  BiAgingColumnKey.D61_90,
  BiAgingColumnKey.D90_PLUS,
]);

export const BiStrBandKey = {
  LOW_LT_30: 'LOW_LT_30',
  MID_30_70: 'MID_30_70',
  HIGH_GT_70: 'HIGH_GT_70',
} as const;
export type BiStrBandKey = (typeof BiStrBandKey)[keyof typeof BiStrBandKey];
export const BiStrBandKeySchema = z.enum([
  BiStrBandKey.LOW_LT_30,
  BiStrBandKey.MID_30_70,
  BiStrBandKey.HIGH_GT_70,
]);

export const BiInventoryHealthQuerySchema = z.object({
  warehouseCode: z.string().trim().min(1).optional(),
  skuId: z.string().trim().min(1).optional(),
  categoryId: z.string().trim().min(1).optional(),
  seasonalCollectionId: z.string().trim().min(1).optional(),
  supplierId: z.string().trim().min(1).optional(),
  periodDays: z.coerce.number().int().min(7).max(365).optional(),
  belowRopOnly: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .transform((v) => v === true || v === 'true')
    .optional(),
  deadStockOnly: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .transform((v) => v === true || v === 'true')
    .optional(),
});
export type BiInventoryHealthQuery = z.infer<typeof BiInventoryHealthQuerySchema>;

export const BiSkuInventoryHealthItemDtoSchema = z.object({
  skuId: z.string().min(1),
  skuCode: z.string().min(1),
  productId: z.string().min(1).optional(),
  productName: z.string().optional(),
  categoryId: z.string().nullable().optional(),
  categoryName: z.string().nullable().optional(),
  seasonalCollectionId: z.string().nullable().optional(),
  supplierId: z.string().nullable().optional(),
  supplierName: z.string().nullable().optional(),
  sizeCode: z.string().optional(),
  warehouseCode: z.string().min(1).default('ALL'),
  // 6 Fashion Inventory KPIs
  strPct: z.number().min(0).max(100),
  inventoryTurnover: z.number().nonnegative(),
  doiDays: z.number().nonnegative().nullable(),
  agingQty: BiAgingBucketsSchema,
  /** Layer 5 Redacted when caller lacks cost-price permission. */
  agingValue: BiAgingBucketsSchema.optional(),
  agingValue0To30Vnd: z.number().int().nonnegative().optional(),
  agingValue31To60Vnd: z.number().int().nonnegative().optional(),
  agingValue61To90Vnd: z.number().int().nonnegative().optional(),
  agingValue90PlusVnd: z.number().int().nonnegative().optional(),
  /** Layer 5 Redacted when caller lacks cost-price permission. */
  gmroi: z.number().optional(),
  /** Safe qualitative GMROI ranking (UNRESTRICTED for CATALOG_AI_OPERATOR). */
  gmroiBand: BiGmroiBandSchema,
  /** True when numeric GMROI >= 2.5 (high capital return priority). */
  capitalPriority: z.boolean(),
  // ROP & Demand Volatility Inputs (Z = 1.65 for 95% service level)
  ropUnits: z.number().int().nonnegative(),
  sigmaDailyDemand: z.number().nonnegative(),
  avgDailySales: z.number().nonnegative(),
  leadTimeDays: z.number().int().positive(),
  zScore: z.number().positive().default(1.65),
  // Stock position & action flags
  availableQty: z.number().int().nonnegative(),
  onHandQty: z.number().int().nonnegative().optional(),
  inTransitQty: z.number().int().nonnegative(),
  openPoQty: z.number().int().nonnegative(),
  unitsSoldPeriod: z.number().int().nonnegative().optional(),
  belowRop: z.boolean(),
  deadStockClearanceCandidate: z.boolean(),
  retailPriceVnd: z.number().int().nonnegative().optional(),
  salePriceVnd: z.number().int().nonnegative().optional(),
  /** Layer 5 Redacted valuation context. */
  weightedAvgCostVnd: z.number().int().nonnegative().optional(),
  avgInventoryValueVnd: z.number().int().nonnegative().optional(),
  annualizedCogsVnd: z.number().int().nonnegative().optional(),
  grossProfitVnd: z.number().int().optional(),
  updatedAt: z.string().optional(),
});
export type BiSkuInventoryHealthItemDto = z.infer<typeof BiSkuInventoryHealthItemDtoSchema>;
export type BiSkuInventoryHealthItemDTO = BiSkuInventoryHealthItemDto;

export const BiStrAgingHeatmapCellSchema = z.object({
  agingColumn: BiAgingColumnKeySchema,
  strBand: BiStrBandKeySchema,
  skuCount: z.number().int().nonnegative(),
  totalUnits: z.number().int().nonnegative(),
  skuIds: z.array(z.string().min(1)).default([]),
  /** Layer 5 Redacted when caller lacks cost-price permission. */
  totalInventoryValueVnd: z.number().int().nonnegative().optional(),
  clearanceRecommended: z.boolean().default(false),
  restockUrgent: z.boolean().default(false),
});
export type BiStrAgingHeatmapCell = z.infer<typeof BiStrAgingHeatmapCellSchema>;
export type BiStrAgingHeatmapCellDto = BiStrAgingHeatmapCell;

export const BiInventoryHealthSummaryDtoSchema = z.object({
  totalSkus: z.number().int().nonnegative(),
  totalAvailableQty: z.number().int().nonnegative(),
  totalInTransitQty: z.number().int().nonnegative(),
  totalOpenPoQty: z.number().int().nonnegative(),
  avgStrPct: z.number().min(0).max(100),
  avgTurnover: z.number().nonnegative(),
  avgDoiDays: z.number().nonnegative().nullable(),
  belowRopCount: z.number().int().nonnegative(),
  deadStockCandidateCount: z.number().int().nonnegative(),
  capitalPriorityCount: z.number().int().nonnegative(),
  gmroiBand: BiGmroiBandSchema.optional(),
  /** Layer 5 Redacted when caller lacks cost-price permission. */
  totalInventoryValueVnd: z.number().int().nonnegative().optional(),
  gmroi: z.number().optional(),
});
export type BiInventoryHealthSummaryDto = z.infer<typeof BiInventoryHealthSummaryDtoSchema>;

export const BiInventoryHealthResponseDtoSchema = z.object({
  periodDays: z.number().int().positive().default(30),
  costDataRedacted: z.boolean().default(false),
  summary: BiInventoryHealthSummaryDtoSchema,
  agingTotalsQty: BiAgingBucketsSchema,
  /** Layer 5 Redacted when caller lacks cost-price permission. */
  agingValue: BiAgingBucketsSchema.optional(),
  /** 4 aging columns (0_30, 31_60, 61_90, 90_PLUS) x 3 STR bands (LOW_LT_30, MID_30_70, HIGH_GT_70). */
  heatmap: z.array(BiStrAgingHeatmapCellSchema),
  items: z.array(BiSkuInventoryHealthItemDtoSchema),
  refreshedAt: z.string().optional(),
  generatedAt: z.string(),
});
export type BiInventoryHealthResponseDto = z.infer<typeof BiInventoryHealthResponseDtoSchema>;
export type BiInventoryHealthResponseDTO = BiInventoryHealthResponseDto;

// ----------------------------------------------------------------------------
// 3. Supplier Profitability (`bi_supplier_profitability_facts`)
// ----------------------------------------------------------------------------

export const BiSupplierProfitabilityItemDtoSchema = z.object({
  supplierId: z.string().min(1),
  supplierCode: z.string().optional(),
  supplierName: z.string().min(1),
  slaTier: SupplierSlaTierSchema.optional(),
  totalPos: z.number().int().nonnegative(),
  totalGrnCount: z.number().int().nonnegative().default(0),
  totalRtvCount: z.number().int().nonnegative().default(0),
  onTimeInFullPct: z.number().min(0).max(100),
  qcDefectRatePct: z.number().min(0).max(100),
  avgLeadTimeDays: z.number().nonnegative(),
  unitsSold: z.number().int().nonnegative().default(0),
  netRevenueVnd: z.number().int(),
  /** Safe qualitative GMROI ranking (UNRESTRICTED). */
  gmroiBand: BiGmroiBandSchema,
  capitalPriority: z.boolean().default(false),
  // Layer 5 Redacted procurement/profitability fields
  totalPoValueVnd: z.number().int().nonnegative().optional(),
  totalGrnValueVnd: z.number().int().nonnegative().optional(),
  totalLandedCostVnd: z.number().int().nonnegative().optional(),
  totalRtvValueVnd: z.number().int().nonnegative().optional(),
  debitOffsetVnd: z.number().int().nonnegative().optional(),
  apBalanceDueVnd: z.number().int().nonnegative().optional(),
  avgInventoryValueVnd: z.number().int().nonnegative().optional(),
  realizedCogsVnd: z.number().int().nonnegative().optional(),
  grossProfitVnd: z.number().int().optional(),
  grossMarginPct: z.number().optional(),
  supplierGmroi: z.number().optional(),
  updatedAt: z.string().optional(),
});
export type BiSupplierProfitabilityItemDto = z.infer<typeof BiSupplierProfitabilityItemDtoSchema>;
export type BiSupplierProfitabilityItemDTO = BiSupplierProfitabilityItemDto;

export const BiSupplierProfitabilityResponseDtoSchema = z.object({
  costDataRedacted: z.boolean().default(false),
  totalSuppliers: z.number().int().nonnegative(),
  items: z.array(BiSupplierProfitabilityItemDtoSchema),
  refreshedAt: z.string().optional(),
  generatedAt: z.string(),
});
export type BiSupplierProfitabilityResponseDto = z.infer<
  typeof BiSupplierProfitabilityResponseDtoSchema
>;
export type BiSupplierProfitabilityResponseDTO = BiSupplierProfitabilityResponseDto;

// ----------------------------------------------------------------------------
// 4. Accounting BI Export (`csv` | `xlsx` | `pdf`)
// ----------------------------------------------------------------------------

export const BiExportFormat = {
  CSV: 'csv',
  XLSX: 'xlsx',
  PDF: 'pdf',
} as const;
export type BiExportFormat = (typeof BiExportFormat)[keyof typeof BiExportFormat];
export const BiExportFormatSchema = z.enum([
  BiExportFormat.CSV,
  BiExportFormat.XLSX,
  BiExportFormat.PDF,
]);

export const BiExportScope = {
  PNL: 'pnl',
  INVENTORY_HEALTH: 'inventory_health',
  AP_PAYABLES: 'ap_payables',
  EINVOICES: 'einvoices',
} as const;
export type BiExportScope = (typeof BiExportScope)[keyof typeof BiExportScope];
export const BiExportScopeSchema = z.enum([
  BiExportScope.PNL,
  BiExportScope.INVENTORY_HEALTH,
  BiExportScope.AP_PAYABLES,
  BiExportScope.EINVOICES,
]);

export const BiExportQuerySchema = z.object({
  scope: BiExportScopeSchema,
  format: BiExportFormatSchema.default(BiExportFormat.CSV),
  dateFrom: z.string().trim().min(1).optional(),
  dateTo: z.string().trim().min(1).optional(),
  skuId: z.string().trim().min(1).optional(),
  categoryId: z.string().trim().min(1).optional(),
  seasonalCollectionId: z.string().trim().min(1).optional(),
  supplierId: z.string().trim().min(1).optional(),
  orderChannel: OrderChannelSchema.optional(),
  warehouseCode: z.string().trim().min(1).optional(),
});
export type BiExportQuery = z.infer<typeof BiExportQuerySchema>;

// ----------------------------------------------------------------------------
// 5. NHAP_AI v2 Quantitative Replenishment & CLEARANCE_ODD_SIZE Proposals
// ----------------------------------------------------------------------------

export const NhapAiV2PricingSource = {
  SUPPLIER_MOQ_TIER: 'SUPPLIER_MOQ_TIER',
  SKU_WAC: 'SKU_WAC',
  LAST_GRN_COST: 'LAST_GRN_COST',
  REQUESTED_PRICE: 'REQUESTED_PRICE',
  MISSING_SUPPLIER_COST: 'MISSING_SUPPLIER_COST',
} as const;
export type NhapAiV2PricingSource =
  (typeof NhapAiV2PricingSource)[keyof typeof NhapAiV2PricingSource];
export const NhapAiV2PricingSourceSchema = z.enum([
  NhapAiV2PricingSource.SUPPLIER_MOQ_TIER,
  NhapAiV2PricingSource.SKU_WAC,
  NhapAiV2PricingSource.LAST_GRN_COST,
  NhapAiV2PricingSource.REQUESTED_PRICE,
  NhapAiV2PricingSource.MISSING_SUPPLIER_COST,
]);

export const NhapAiV2AppliedMoqTierSchema = z.object({
  minQty: z.number().int().positive(),
  maxQty: z.number().int().positive().nullable().optional(),
});
export type NhapAiV2AppliedMoqTier = z.infer<typeof NhapAiV2AppliedMoqTierSchema>;

export const NhapAiV2SupplierOptionSchema = z.object({
  supplierId: z.string().min(1),
  supplierCode: z.string().optional(),
  supplierName: z.string().min(1),
  slaTier: SupplierSlaTierSchema.optional(),
  onTimeInFullPct: z.number().min(0).max(100).optional(),
  leadTimeDays: z.number().int().positive(),
  moq: z.number().int().positive().default(1),
  isPreferred: z.boolean().default(false),
  /** Layer 5 Redacted when caller lacks cost-price permission. */
  baseUnitCostVnd: z.number().int().nonnegative().optional(),
  apBalanceDueVnd: z.number().int().nonnegative().optional(),
  apCreditLimitVnd: z.number().int().nonnegative().nullable().optional(),
  priceTiers: z.array(SupplierPriceTierSchema).optional(),
});
export type NhapAiV2SupplierOption = z.infer<typeof NhapAiV2SupplierOptionSchema>;

export const NhapAiV2ItemRecommendationSchema = z.object({
  skuId: z.string().min(1),
  skuCode: z.string().min(1),
  productId: z.string().min(1).optional(),
  productName: z.string().optional(),
  sizeCode: z.string().optional(),
  warehouseCode: z.string().min(1).default('WH_HN_CENTRAL'),
  supplierId: z.string().min(1).nullable(),
  supplierName: z.string().nullable().optional(),
  supplierSlaTier: SupplierSlaTierSchema.nullable().optional(),
  supplierOtifPct: z.number().min(0).max(100).nullable().optional(),
  leadTimeDays: z.number().int().positive(),
  moq: z.number().int().positive(),
  appliedMoqTier: NhapAiV2AppliedMoqTierSchema.nullable().optional(),
  pricingSource: NhapAiV2PricingSourceSchema,
  /** Layer 5 Redacted cost & numeric GMROI fields. */
  appliedUnitCostVnd: z.number().int().nonnegative().optional(),
  weightedAvgCostVnd: z.number().int().nonnegative().optional(),
  lastGrnUnitCostVnd: z.number().int().nonnegative().nullable().optional(),
  lineCostVnd: z.number().int().nonnegative().optional(),
  apBalanceDueVnd: z.number().int().nonnegative().optional(),
  gmroi: z.number().optional(),
  /** Safe qualitative GMROI ranking (UNRESTRICTED). */
  gmroiBand: BiGmroiBandSchema,
  capitalPriority: z.boolean().default(false),
  // Quantitative inventory & Try-On velocity signals
  availableQty: z.number().int().nonnegative(),
  inTransitQty: z.number().int().nonnegative(),
  openPoQty: z.number().int().nonnegative(),
  avgDailySales: z.number().nonnegative(),
  sigmaDailyDemand: z.number().nonnegative(),
  ropUnits: z.number().int().nonnegative(),
  doiDays: z.number().nonnegative().nullable(),
  strPct: z.number().min(0).max(100),
  tryonCount7d: z.number().int().nonnegative().default(0),
  tryonToCartRatePct: z.number().min(0).max(100).default(0),
  tryonToOrderRatePct: z.number().min(0).max(100).default(0),
  tryonVelocityMultiplier: z.number().min(1).max(2.5).default(1),
  unmetDemandCount: z.number().int().nonnegative().default(0),
  recommendedOrderQty: z.number().int().nonnegative(),
  apBudgetChecked: z.boolean().default(true),
  rationaleVi: z.string().min(1),
});
export type NhapAiV2ItemRecommendation = z.infer<typeof NhapAiV2ItemRecommendationSchema>;
export type NhapAiV2ItemRecommendationDto = NhapAiV2ItemRecommendation;

export const NhapAiV2ProposalDtoSchema = z.object({
  proposalId: z.string().min(1),
  modelVersion: z.literal('NHAP_AI_V2').default('NHAP_AI_V2'),
  status: z.literal('NHAP_AI'),
  requiresHumanApproval: z.literal(true),
  createdByActorType: z.literal('AI_COPILOT'),
  supplierId: z.string().min(1),
  supplierName: z.string().optional(),
  warehouseCode: z.string().min(1),
  expectedDeliveryDate: z.string().min(1),
  totalRecommendedQty: z.number().int().positive(),
  /** Layer 5 Redacted when caller lacks cost-price permission. */
  estimatedCostVnd: z.number().int().nonnegative().optional(),
  apBudgetChecked: z.boolean(),
  costDataRedacted: z.boolean().default(false),
  items: z.array(NhapAiV2ItemRecommendationSchema).min(1),
  summaryRationaleVi: z.string().min(1),
  createdAt: z.string(),
});
export type NhapAiV2ProposalDto = z.infer<typeof NhapAiV2ProposalDtoSchema>;
export type NhapAiV2ProposalDTO = NhapAiV2ProposalDto;

export const ClearanceOddSizeCandidateSchema = z.object({
  skuId: z.string().min(1),
  skuCode: z.string().min(1),
  productId: z.string().min(1).optional(),
  productName: z.string().min(1),
  sizeCode: z.string().min(1),
  isOddSize: z.boolean().default(false),
  availableQty: z.number().int().nonnegative(),
  agingDaysMax: z.number().int().nonnegative(),
  aging61PlusQty: z.number().int().nonnegative(),
  aging90PlusQty: z.number().int().nonnegative().default(0),
  strPct: z.number().min(0).max(100),
  doiDays: z.number().nonnegative().nullable().optional(),
  gmroiBand: BiGmroiBandSchema,
  retailPriceVnd: z.number().int().nonnegative(),
  suggestedMarkdownPct: z.number().min(1).max(80),
  suggestedClearancePriceVnd: z.number().int().nonnegative(),
  /** Margin-guard threshold (policy setting, UNRESTRICTED). */
  minMarginGuardPct: z.number().min(0).max(100).default(15),
  marginGuardRespected: z.boolean(),
  /** Layer 5 Redacted monetary/cost/post-discount margin fields. */
  weightedAvgCostVnd: z.number().int().nonnegative().optional(),
  agingValue61To90Vnd: z.number().int().nonnegative().optional(),
  agingValue90PlusVnd: z.number().int().nonnegative().optional(),
  grossMarginPct: z.number().optional(),
  rationaleVi: z.string().min(1),
});
export type ClearanceOddSizeCandidate = z.infer<typeof ClearanceOddSizeCandidateSchema>;
export type ClearanceOddSizeCandidateDto = ClearanceOddSizeCandidate;

export const ClearanceOddSizeProposalDtoSchema = z.object({
  proposalId: z.string().min(1),
  campaignType: z.literal('CLEARANCE_ODD_SIZE'),
  status: z.literal('NHAP_AI'),
  requiresHumanApproval: z.literal(true),
  createdByActorType: z.literal('AI_COPILOT'),
  title: z.string().min(1),
  minMarginGuardPct: z.number().min(0).max(100).default(15),
  costDataRedacted: z.boolean().default(false),
  totalCandidateSkus: z.number().int().nonnegative(),
  totalClearanceUnits: z.number().int().nonnegative(),
  candidates: z.array(ClearanceOddSizeCandidateSchema).min(1),
  summaryRationaleVi: z.string().min(1),
  createdAt: z.string(),
});
export type ClearanceOddSizeProposalDto = z.infer<typeof ClearanceOddSizeProposalDtoSchema>;
export type ClearanceOddSizeProposalDTO = ClearanceOddSizeProposalDto;

// ----------------------------------------------------------------------------
// 6. Partner Forecast Demand Calendar (STRICT ALLOWLIST — 0 Retail/WAC/Margin!)
// ----------------------------------------------------------------------------

/**
 * Strict Partner Portal forecast calendar SKU row.
 * `.strict()` guarantees ZERO retail price, ZERO WAC, ZERO margin, ZERO internal budget leakage.
 */
export const PartnerForecastCalendarItemSchema = z
  .object({
    skuId: z.string().min(1),
    skuCode: z.string().min(1),
    supplierSkuCode: z.string().nullable().optional(),
    productName: z.string().min(1),
    sizeCode: z.string().nullable().optional(),
    colorName: z.string().nullable().optional(),
    categorySlug: z.string().nullable().optional(),
    moq: z.number().int().positive(),
    leadTimeDays: z.number().int().positive(),
    projectedDemand30dUnits: z.number().int().nonnegative(),
    projectedDemand60dUnits: z.number().int().nonnegative(),
    projectedDemand90dUnits: z.number().int().nonnegative(),
    recommendedPrepUnits: z.number().int().nonnegative(),
    demandConfidence: z.enum(['HIGH', 'MEDIUM', 'LOW']).default('MEDIUM'),
    fabricMaterialHint: z.string().nullable().optional(),
    upcomingCampaignSlugs: z.array(z.string()).default([]),
    nextExpectedOrderWindow: z.string().nullable().optional(),
  })
  .strict();
export type PartnerForecastCalendarItem = z.infer<typeof PartnerForecastCalendarItemSchema>;
export type PartnerForecastCalendarItemDto = PartnerForecastCalendarItem;

/**
 * Strict Partner Portal 30/60/90-day Forecast Demand Calendar envelope.
 * `.strict()` rejects any leaked costPriceVnd / retailPriceVnd / weightedAvgCostVnd / marginPct / budgetVnd key.
 */
export const PartnerForecastCalendarResponseSchema = z
  .object({
    supplierId: z.string().min(1),
    supplierCode: z.string().nullable().optional(),
    supplierName: z.string().min(1),
    horizonDays: z.tuple([z.literal(30), z.literal(60), z.literal(90)]).default([30, 60, 90]),
    totalProjected30dUnits: z.number().int().nonnegative(),
    totalProjected60dUnits: z.number().int().nonnegative(),
    totalProjected90dUnits: z.number().int().nonnegative(),
    items: z.array(PartnerForecastCalendarItemSchema),
    seasonalCampaigns: z.array(PartnerSeasonalDemandSignalDtoSchema).default([]),
    materialPrepSummaryVi: z.string().nullable().optional(),
    generatedAt: z.string(),
  })
  .strict();
export type PartnerForecastCalendarResponse = z.infer<typeof PartnerForecastCalendarResponseSchema>;
export type PartnerForecastCalendarResponseDto = PartnerForecastCalendarResponse;
export type PartnerForecastCalendarResponseDTO = PartnerForecastCalendarResponse;

// ----------------------------------------------------------------------------
// 7. Storefront Multi-Signal Personalized Recommendations (Zero-PII)
// ----------------------------------------------------------------------------

export const PersonalizedSignalTag = {
  TRYON_SIGNAL: 'TRYON_SIGNAL',
  BODY_FIT_MATCH: 'BODY_FIT_MATCH',
  CHAT_INTENT: 'CHAT_INTENT',
  WISHLIST: 'WISHLIST',
  RFM_SEGMENT: 'RFM_SEGMENT',
  TRENDING_SEASON: 'TRENDING_SEASON',
} as const;
export type PersonalizedSignalTag =
  (typeof PersonalizedSignalTag)[keyof typeof PersonalizedSignalTag];
export const PersonalizedSignalTagSchema = z.enum([
  PersonalizedSignalTag.TRYON_SIGNAL,
  PersonalizedSignalTag.BODY_FIT_MATCH,
  PersonalizedSignalTag.CHAT_INTENT,
  PersonalizedSignalTag.WISHLIST,
  PersonalizedSignalTag.RFM_SEGMENT,
  PersonalizedSignalTag.TRENDING_SEASON,
]);

export const PERSONALIZED_SIGNAL_LABELS_VI: Readonly<Record<PersonalizedSignalTag, string>> = {
  [PersonalizedSignalTag.BODY_FIT_MATCH]: 'Phù hợp số đo của bạn',
  [PersonalizedSignalTag.TRYON_SIGNAL]: 'Từ Phòng Thử Đồ AI',
  [PersonalizedSignalTag.CHAT_INTENT]: 'Liên quan trò chuyện Stylist',
  [PersonalizedSignalTag.WISHLIST]: 'Trong danh sách yêu thích',
  [PersonalizedSignalTag.RFM_SEGMENT]: 'Đặc quyền khách hàng VIP',
  [PersonalizedSignalTag.TRENDING_SEASON]: 'Xu hướng mùa này',
} as const;

export const PersonalizedRecommendationSurfaceSchema = z.enum(['home', 'pdp', 'cart']);
export type PersonalizedRecommendationSurface = z.infer<
  typeof PersonalizedRecommendationSurfaceSchema
>;

export const PersonalizedRecommendationsQuerySchema = z.object({
  surface: PersonalizedRecommendationSurfaceSchema.default('home'),
  excludeProductId: z.string().trim().min(1).optional(),
  excludeProductIds: z.union([z.string().trim().min(1), z.array(z.string().trim().min(1))]).optional(),
  preferredSize: z.string().trim().min(1).max(16).optional(),
  limit: z.coerce.number().int().min(1).max(24).default(8),
});
export type PersonalizedRecommendationsQuery = z.infer<
  typeof PersonalizedRecommendationsQuerySchema
>;

export const PersonalizedRecommendationItemSchema = z.object({
  productId: z.string().min(1),
  slug: z.string().min(1),
  name: z.string().min(1),
  categorySlug: z.string().nullable().optional(),
  categoryName: z.string().nullable().optional(),
  primaryImageUrl: z.string().nullable().optional(),
  priceVnd: z.number().int().nonnegative(),
  originalPriceVnd: z.number().int().nonnegative().nullable().optional(),
  flashSalePriceVnd: z.number().int().nonnegative().nullable().optional(),
  flashSaleDiscountPct: z.number().min(0).max(100).nullable().optional(),
  isFlashSale: z.boolean().default(false),
  isTryonEnabled: z.boolean().default(false),
  inStockSizes: z.array(z.string()).default([]),
  matchedSizeCode: z.string().nullable().optional(),
  matchedSizeAvailableQty: z.number().int().nonnegative().nullable().optional(),
  defaultSkuId: z.string().nullable().optional(),
  score: z.number().min(0),
  signalTags: z.array(PersonalizedSignalTagSchema).min(1),
  primarySignalTag: PersonalizedSignalTagSchema,
  reasonVi: z.string().min(1),
  isWishlisted: z.boolean().default(false),
});
export type PersonalizedRecommendationItem = z.infer<typeof PersonalizedRecommendationItemSchema>;
export type PersonalizedRecommendationItemDto = PersonalizedRecommendationItem;

export const PersonalizedRecommendationsResponseSchema = z.object({
  surface: PersonalizedRecommendationSurfaceSchema,
  personalized: z.boolean(),
  fallbackUsed: z.boolean().default(false),
  preferredSize: z.string().nullable().optional(),
  rfmSegment: z.string().nullable().optional(),
  signalsUsed: z.array(PersonalizedSignalTagSchema).default([]),
  items: z.array(PersonalizedRecommendationItemSchema),
  generatedAt: z.string(),
});
export type PersonalizedRecommendationsResponse = z.infer<
  typeof PersonalizedRecommendationsResponseSchema
>;
export type PersonalizedRecommendationsResponseDto = PersonalizedRecommendationsResponse;
export type PersonalizedRecommendationsResponseDTO = PersonalizedRecommendationsResponse;

// ----------------------------------------------------------------------------
// 8. Stage 1.2 BI: Omnichannel Platform × Product Revenue & Net Payout Breakdown
// ----------------------------------------------------------------------------

export const PlatformProductRevenueRowDtoSchema = z.object({
  productId: z.string().min(1).nullable().optional(),
  productName: z.string().min(1),
  categorySlug: z.string().nullable().optional(),
  categoryName: z.string().nullable().optional(),
  skuId: z.string().min(1).nullable().optional(),
  skuCode: z.string().min(1),
  imageUrl: z.string().nullable().optional(),
  orderChannel: z.string().min(1),
  soldQty: z.number().int().nonnegative(),
  grossMerchandiseVnd: z.number().int().nonnegative(),
  discountAndPlatformFeeVnd: z.number().int().nonnegative(),
  platformFeeVnd: z.number().int().nonnegative().default(0),
  discountVnd: z.number().int().nonnegative().default(0),
  netShopPayoutVnd: z.number().int().nonnegative(),
  /** Layer-5 Restricted: MUST be null/omitted when costRedacted = true for non-SUPER_ADMIN. */
  cogsVnd: z.number().int().nonnegative().nullable().optional(),
  grossProfitVnd: z.number().int().nullable().optional(),
  costRedacted: z.boolean().optional(),
});
export const PlatformProductRevenueRowSchema = PlatformProductRevenueRowDtoSchema;
export type PlatformProductRevenueRowDto = z.infer<typeof PlatformProductRevenueRowDtoSchema>;
export type PlatformProductRevenueRowDTO = PlatformProductRevenueRowDto;

export const PlatformProductRevenueQuerySchema = z.object({
  from: z.string().trim().min(1).max(64).optional(),
  to: z.string().trim().min(1).max(64).optional(),
  orderChannel: z.string().trim().min(1).max(40).optional(),
  categorySlug: z.string().trim().min(1).max(120).optional(),
  productId: z.string().trim().min(1).max(128).optional(),
  skuCode: z.string().trim().min(1).max(64).optional(),
  q: z.string().trim().max(160).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(20),
});
export type PlatformProductRevenueQuery = z.infer<typeof PlatformProductRevenueQuerySchema>;

export const PlatformProductRevenueResponseDtoSchema = z.object({
  items: z.array(PlatformProductRevenueRowDtoSchema),
  total: z.number().int().nonnegative(),
  page: z.number().int().min(1).default(1),
  limit: z.number().int().min(1).default(20),
  costRedacted: z.boolean(),
  generatedAt: z.string(),
});
export type PlatformProductRevenueResponseDto = z.infer<
  typeof PlatformProductRevenueResponseDtoSchema
>;
