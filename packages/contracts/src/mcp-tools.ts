import { z } from 'zod';
import { FitPreference, FitPreferenceSchema } from './auth';
import { OutfitSlotSchema } from './cart';
import { FitTypeSchema } from './catalog';
import { SizeCodeSchema } from './catalog';
import { Permission } from './rbac';
import { ProductFitStatsDtoSchema } from './reviews';
import {
  EvaluateSizeExchangeRequestSchema,
  EvaluateSizeExchangeResponseSchema,
} from './size-exchange';

export const McpToolName = {
  // 4 Existing Admin Copilot Tools
  VALIDATE_AND_PROCESS_GARMENT_IMAGE: 'validate_and_process_garment_image',
  GET_TRYON_DEMAND_SIGNALS: 'get_tryon_demand_signals',
  CREATE_PURCHASE_ORDER_DRAFT: 'create_purchase_order_draft',
  ANALYZE_REFUND_AND_SIZING_ISSUES: 'analyze_refund_and_sizing_issues',

  // 3 Read-Only Admin BI & Operational Digest Tools
  ADMIN_GET_TOP_SELLING_PRODUCTS: 'admin_get_top_selling_products',
  ADMIN_GET_REVENUE_PNL_CHART: 'admin_get_revenue_pnl_chart',
  ADMIN_GET_OPERATIONAL_BOTTLENECKS_DIGEST: 'admin_get_operational_bottlenecks_digest',

  // 5 Propose-Only Admin HITL Decision Tools (Zero Autonomous Mutation)
  ADMIN_PROPOSE_RESTOCK_PO: 'admin_propose_restock_po',
  ADMIN_PROPOSE_STOCK_TRANSFER: 'admin_propose_stock_transfer',
  ADMIN_PROPOSE_PROMOTION_OR_CLEARANCE: 'admin_propose_promotion_or_clearance',
  ADMIN_PROPOSE_RMA_OR_REFUND_RESOLUTION: 'admin_propose_rma_or_refund_resolution',
  ADMIN_PROPOSE_CATALOG_OR_RAG_GOVERNANCE: 'admin_propose_catalog_or_rag_governance',

  // 5 Read-Only Customer Stylist, Size Exchange & Tier-0 Tools
  SEARCH_CATALOG_AND_SIZE_GUIDE: 'search_catalog_and_size_guide',
  GET_OUTFIT_COMPATIBILITY_ADVICE: 'get_outfit_compatibility_advice',
  CALCULATE_VERIFIED_SIZE: 'calculate_verified_size',
  SEARCH_IN_STOCK_OUTFITS: 'search_in_stock_outfits',
  EVALUATE_CUSTOMER_SIZE_EXCHANGE: 'evaluate_customer_size_exchange',
} as const;

export type McpToolName = (typeof McpToolName)[keyof typeof McpToolName];

export type McpToolMode = 'READ_ONLY' | 'MUTATING_DRAFT';
export type McpToolAudience = 'ADMIN' | 'CUSTOMER';

export const GroundedCitationSchema = z.object({
  sourceId: z.string().min(1),
  title: z.string().min(1),
  snippet: z.string().min(1),
  score: z.number().min(0),
});
export type GroundedCitation = z.infer<typeof GroundedCitationSchema>;

export const PurchaseOrderDraftStatusSchema = z.literal('NHAP_AI');
export type PurchaseOrderDraftStatus = z.infer<typeof PurchaseOrderDraftStatusSchema>;

// ----------------------------------------------------------------------------
// Admin Tool 1: validate_and_process_garment_image (MUTATING_DRAFT)
// ----------------------------------------------------------------------------
export const ValidateAndProcessGarmentImageInputSchema = z.object({
  productId: z.string().min(1),
  variantId: z.string().min(1).optional(),
  bucket: z.enum(['atelier-public', 'atelier-garments']),
  objectKey: z.string().min(1),
  targetUsage: z.enum(['TRYON_GARMENT', 'RACK_3D', 'OUTFIT_STUDIO']).default('TRYON_GARMENT'),
  operatorNote: z.string().max(300).optional(),
});
export type ValidateAndProcessGarmentImageInput = z.infer<
  typeof ValidateAndProcessGarmentImageInputSchema
>;

export const ValidateAndProcessGarmentImageOutputSchema = z.object({
  draftAssetId: z.string().min(1),
  productId: z.string().min(1),
  isValid: z.boolean(),
  qualityScore: z.number().min(0).max(100),
  detectedAspectRatio: z.string(),
  hasTransparentBackground: z.boolean(),
  suggestedGarmentCategory: z.enum(['UPPER_BODY', 'LOWER_BODY', 'DRESS', 'OUTERWEAR']),
  normalizedPreviewKey: z.string().min(1).optional(),
  autoAttachAsTryOnGarment: z.literal(false),
  requiresHumanApproval: z.literal(true),
  status: z.literal('NHAP_AI'),
  warnings: z.array(z.string()),
});
export type ValidateAndProcessGarmentImageOutput = z.infer<
  typeof ValidateAndProcessGarmentImageOutputSchema
>;

// ----------------------------------------------------------------------------
// Admin Tool 2: get_tryon_demand_signals (READ_ONLY)
// ----------------------------------------------------------------------------
export const GetTryOnDemandSignalsInputSchema = z.object({
  periodDays: z.number().int().min(1).max(90).default(14),
  categorySlug: z.string().optional(),
  limit: z.number().int().min(1).max(50).default(10),
});
export type GetTryOnDemandSignalsInput = z.infer<typeof GetTryOnDemandSignalsInputSchema>;

export const TryOnDemandSignalItemSchema = z.object({
  productId: z.string().min(1),
  productName: z.string().min(1),
  skuCode: z.string().min(1),
  size: z.string().min(1),
  tryOnSessions: z.number().int().nonnegative(),
  addToCartCount: z.number().int().nonnegative(),
  currentAvailableQty: z.number().int().nonnegative(),
  tryOnToCartRatePct: z.number().min(0).max(100),
  stockoutRisk: z.enum(['LOW', 'MEDIUM', 'HIGH']),
  cost_price: z.number().nonnegative().optional(),
});

export const GetTryOnDemandSignalsOutputSchema = z.object({
  periodDays: z.number().int().positive(),
  generatedAt: z.string().datetime(),
  signals: z.array(TryOnDemandSignalItemSchema),
  summary: z.string(),
  citations: z.array(GroundedCitationSchema),
});
export type GetTryOnDemandSignalsOutput = z.infer<typeof GetTryOnDemandSignalsOutputSchema>;

// ----------------------------------------------------------------------------
// Admin Tool 3: create_purchase_order_draft (MUTATING_DRAFT, locked NHAP_AI)
// ----------------------------------------------------------------------------
export const PurchaseOrderDraftLineInputSchema = z.object({
  skuCode: z.string().min(1),
  quantity: z.number().int().positive().max(10000),
  unitCostVnd: z.number().int().nonnegative().optional(),
});

export const CreatePurchaseOrderDraftInputSchema = z.object({
  supplierId: z.string().min(1),
  warehouseId: z.string().min(1).default('wh-hanoi-central'),
  expectedDeliveryDate: z.string().min(1),
  rationale: z.string().min(5).max(500),
  items: z.array(PurchaseOrderDraftLineInputSchema).min(1).max(50),
});
export type CreatePurchaseOrderDraftInput = z.infer<typeof CreatePurchaseOrderDraftInputSchema>;

export const CreatePurchaseOrderDraftOutputSchema = z.object({
  draftId: z.string().min(1),
  status: PurchaseOrderDraftStatusSchema,
  requiresHumanApproval: z.literal(true),
  createdByActorType: z.literal('AI_COPILOT'),
  supplierId: z.string().min(1),
  warehouseId: z.string().min(1),
  expectedDeliveryDate: z.string().min(1),
  totalQuantity: z.number().int().positive(),
  estimatedCostVnd: z.number().int().nonnegative().optional(),
  items: z.array(
    z.object({
      skuCode: z.string().min(1),
      quantity: z.number().int().positive(),
      cost_price: z.number().int().nonnegative().optional(),
    }),
  ),
  rationale: z.string(),
  createdAt: z.string().datetime(),
});
export type CreatePurchaseOrderDraftOutput = z.infer<typeof CreatePurchaseOrderDraftOutputSchema>;

// ----------------------------------------------------------------------------
// Admin Tool 4: analyze_refund_and_sizing_issues (READ_ONLY)
// ----------------------------------------------------------------------------
export const AnalyzeRefundAndSizingIssuesInputSchema = z.object({
  productId: z.string().min(1).optional(),
  periodDays: z.number().int().min(7).max(180).default(30),
  includeCustomerNotes: z.boolean().default(false),
  customerNotes: z.array(z.string()).max(20).optional(),
});
export type AnalyzeRefundAndSizingIssuesInput = z.infer<
  typeof AnalyzeRefundAndSizingIssuesInputSchema
>;

export const AnalyzeRefundAndSizingIssuesOutputSchema = z.object({
  periodDays: z.number().int().positive(),
  analyzedRmaCount: z.number().int().nonnegative(),
  returnRatePct: z.number().min(0).max(100),
  dominantIssue: z.enum(['RUNS_SMALL', 'RUNS_LARGE', 'TRUE_TO_SIZE', 'FABRIC_QUALITY', 'MIXED']),
  affectedSkus: z.array(
    z.object({
      productId: z.string().min(1),
      skuCode: z.string().min(1),
      exchangeCount: z.number().int().nonnegative(),
      dominantReason: z.string(),
    }),
  ),
  recommendations: z.array(z.string()),
  citations: z.array(GroundedCitationSchema),
});
export type AnalyzeRefundAndSizingIssuesOutput = z.infer<
  typeof AnalyzeRefundAndSizingIssuesOutputSchema
>;

// ----------------------------------------------------------------------------
// Customer Tool 1 (Read-Only): search_catalog_and_size_guide
// ----------------------------------------------------------------------------
export const SearchCatalogAndSizeGuideInputSchema = z.object({
  query: z.string().min(1).max(300),
  occasion: z.string().max(64).optional(),
  preferredSize: z.string().max(16).optional(),
  heightCm: z.number().min(130).max(220).optional(),
  weightKg: z.number().min(30).max(160).optional(),
  maxPriceVnd: z.number().int().positive().optional(),
  limit: z.number().int().min(1).max(12).default(5),
});
export type SearchCatalogAndSizeGuideInput = z.infer<typeof SearchCatalogAndSizeGuideInputSchema>;

export const CatalogSearchResultItemSchema = z.object({
  productId: z.string().min(1),
  slug: z.string().min(1),
  name: z.string().min(1),
  fabric: z.string(),
  priceVnd: z.number().int().nonnegative(),
  availableSizes: z.array(z.string()),
  fitType: FitTypeSchema,
  tryOnEnabled: z.boolean(),
});

export const SearchCatalogAndSizeGuideOutputSchema = z.object({
  items: z.array(CatalogSearchResultItemSchema),
  recommendedSize: z.string().optional(),
  fitAdvice: z.string(),
  citations: z.array(GroundedCitationSchema),
});
export type SearchCatalogAndSizeGuideOutput = z.infer<typeof SearchCatalogAndSizeGuideOutputSchema>;

// ----------------------------------------------------------------------------
// Customer Tool 2 (Read-Only): get_outfit_compatibility_advice
// ----------------------------------------------------------------------------
export const GetOutfitCompatibilityAdviceInputSchema = z.object({
  selectedProductIds: z.array(z.string().min(1)).min(1).max(6),
  occasion: z.string().max(64).optional(),
  season: z.string().max(64).optional(),
  customerNote: z.string().max(300).optional(),
});
export type GetOutfitCompatibilityAdviceInput = z.infer<
  typeof GetOutfitCompatibilityAdviceInputSchema
>;

export const GetOutfitCompatibilityAdviceOutputSchema = z.object({
  compatibilityScore: z.number().min(0).max(100),
  colorHarmonyNote: z.string(),
  fabricPairingNote: z.string(),
  comboDiscountPct: z.number().min(0).max(50),
  suggestedPairings: z.array(
    z.object({
      productId: z.string().min(1),
      name: z.string().min(1),
      slotCategory: OutfitSlotSchema,
      reason: z.string(),
    }),
  ),
  citations: z.array(GroundedCitationSchema),
});
export type GetOutfitCompatibilityAdviceOutput = z.infer<
  typeof GetOutfitCompatibilityAdviceOutputSchema
>;

// ----------------------------------------------------------------------------
// Customer Tool 3 (Tier-0 Read-Only): calculate_verified_size
// ----------------------------------------------------------------------------
export const CalculateVerifiedSizeInputSchema = z
  .object({
    productId: z.string().min(1).optional(),
    productSlug: z.string().min(1).optional(),
    heightCm: z.number().min(120).max(230),
    weightKg: z.number().min(25).max(200),
    bustCm: z.number().min(50).max(180).nullable().optional(),
    waistCm: z.number().min(40).max(170).nullable().optional(),
    hipCm: z.number().min(50).max(190).nullable().optional(),
    shoulderCm: z.number().min(28).max(70).nullable().optional(),
    fitPreference: FitPreferenceSchema.default(FitPreference.REGULAR),
  })
  .refine((v) => Boolean(v.productId || v.productSlug), {
    message: 'Either productId or productSlug is required',
  });
export type CalculateVerifiedSizeInput = z.infer<typeof CalculateVerifiedSizeInputSchema>;

export const CalculateVerifiedSizeOutputSchema = z.object({
  productId: z.string().min(1),
  productSlug: z.string().min(1),
  recommendedSize: SizeCodeSchema,
  confidence: z.number().min(0).max(1),
  crowdAdjusted: z.boolean(),
  crowdAdjustmentReason: z.string().nullable(),
  fitNotes: z.array(z.string()),
  fitStats: ProductFitStatsDtoSchema.nullable().optional(),
  alternatives: z.array(
    z.object({
      sizeCode: SizeCodeSchema,
      reason: z.string(),
    }),
  ),
  citations: z.array(GroundedCitationSchema),
});
export type CalculateVerifiedSizeOutput = z.infer<typeof CalculateVerifiedSizeOutputSchema>;

// ----------------------------------------------------------------------------
// Customer Tool 4 (Tier-0 Read-Only): search_in_stock_outfits
// ----------------------------------------------------------------------------
export const SearchInStockOutfitsInputSchema = z.object({
  query: z.string().max(300).optional(),
  occasion: z.string().max(64).optional(),
  season: z.string().max(64).optional(),
  size: SizeCodeSchema.optional(),
  maxBudgetVnd: z.number().int().positive().optional(),
  tryOnOnly: z.boolean().default(false),
  limit: z.number().int().min(1).max(24).default(6),
});
export type SearchInStockOutfitsInput = z.infer<typeof SearchInStockOutfitsInputSchema>;

export const SearchInStockOutfitsOutputSchema = z.object({
  items: z.array(
    z.object({
      productId: z.string().min(1),
      slug: z.string().min(1),
      name: z.string().min(1),
      categorySlug: z.string().min(1),
      minPriceVnd: z.number().int().nonnegative(),
      inStockSizes: z.array(SizeCodeSchema),
      isTryonEnabled: z.boolean(),
      lookbookMainUrl: z.string().nullable(),
    }),
  ),
  totalMatched: z.number().int().nonnegative(),
  appliedFilters: z.record(z.unknown()),
  citations: z.array(GroundedCitationSchema),
});
export type SearchInStockOutfitsOutput = z.infer<typeof SearchInStockOutfitsOutputSchema>;

// ============================================================================
// Admin Copilot BI Inline Charts & 100% HITL Governance Proposal Contracts
// ============================================================================

export const CopilotGroundingStatus = {
  RAG_GROUNDED: 'RAG_GROUNDED',
  TOOL_GROUNDED: 'TOOL_GROUNDED',
  UNGROUNDED: 'UNGROUNDED',
} as const;
export type CopilotGroundingStatus =
  (typeof CopilotGroundingStatus)[keyof typeof CopilotGroundingStatus];
export const CopilotGroundingStatusSchema = z.enum([
  CopilotGroundingStatus.RAG_GROUNDED,
  CopilotGroundingStatus.TOOL_GROUNDED,
  CopilotGroundingStatus.UNGROUNDED,
]);

export const CopilotChartType = {
  HORIZONTAL_BAR: 'HORIZONTAL_BAR',
  COMBO_BAR_LINE: 'COMBO_BAR_LINE',
  WATERFALL_PNL: 'WATERFALL_PNL',
} as const;
export type CopilotChartType = (typeof CopilotChartType)[keyof typeof CopilotChartType];
export const CopilotChartTypeSchema = z.enum([
  CopilotChartType.HORIZONTAL_BAR,
  CopilotChartType.COMBO_BAR_LINE,
  CopilotChartType.WATERFALL_PNL,
]);

export const CopilotChartValueUnit = {
  VND: 'VND',
  QUANTITY: 'QUANTITY',
  PERCENT: 'PERCENT',
} as const;
export type CopilotChartValueUnit =
  (typeof CopilotChartValueUnit)[keyof typeof CopilotChartValueUnit];
export const CopilotChartValueUnitSchema = z.enum([
  CopilotChartValueUnit.VND,
  CopilotChartValueUnit.QUANTITY,
  CopilotChartValueUnit.PERCENT,
]);

export const CopilotChartToneSchema = z.enum([
  'neutral',
  'positive',
  'negative',
  'warning',
]);
export type CopilotChartTone = z.infer<typeof CopilotChartToneSchema>;

export const CopilotChartSeriesPointSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  primaryValue: z.number(),
  secondaryValue: z.number().nullable().optional(),
  tertiaryValue: z.number().nullable().optional(),
  unitCount: z.number().nullable().optional(),
  availableQty: z.number().nullable().optional(),
  badgeVi: z.string().nullable().optional(),
  alertFlag: z.boolean().optional(),
});
export type CopilotChartSeriesPoint = z.infer<typeof CopilotChartSeriesPointSchema>;

export const CopilotChartSummaryKpiSchema = z.object({
  labelVi: z.string().min(1),
  valueFormatted: z.string().min(1),
  deltaPct: z.number().nullable().optional(),
  tone: CopilotChartToneSchema.optional(),
});
export type CopilotChartSummaryKpi = z.infer<typeof CopilotChartSummaryKpiSchema>;

export const CopilotChartPayloadSchema = z.object({
  chartId: z.string().min(1),
  chartType: CopilotChartTypeSchema,
  titleVi: z.string().min(1),
  subtitleVi: z.string().nullable().optional(),
  periodLabelVi: z.string().min(1),
  fromIso: z.string(),
  toIso: z.string(),
  primaryMetricLabelVi: z.string(),
  secondaryMetricLabelVi: z.string().nullable().optional(),
  tertiaryMetricLabelVi: z.string().nullable().optional(),
  valueUnit: CopilotChartValueUnitSchema,
  costDataRedacted: z.boolean().default(false),
  points: z.array(CopilotChartSeriesPointSchema).default([]),
  summaryKpis: z.array(CopilotChartSummaryKpiSchema).default([]),
  csvFilename: z.string().default('tryvibe-admin-bi.csv'),
});
export type CopilotChartPayload = z.infer<typeof CopilotChartPayloadSchema>;

export const AdminAiProposalType = {
  RESTOCK_PO: 'RESTOCK_PO',
  STOCK_TRANSFER: 'STOCK_TRANSFER',
  PROMOTION_CLEARANCE: 'PROMOTION_CLEARANCE',
  RMA_REFUND_RESOLUTION: 'RMA_REFUND_RESOLUTION',
  CATALOG_OR_RAG_GOVERNANCE: 'CATALOG_OR_RAG_GOVERNANCE',
} as const;
export type AdminAiProposalType =
  (typeof AdminAiProposalType)[keyof typeof AdminAiProposalType];
export const AdminAiProposalTypeSchema = z.enum([
  AdminAiProposalType.RESTOCK_PO,
  AdminAiProposalType.STOCK_TRANSFER,
  AdminAiProposalType.PROMOTION_CLEARANCE,
  AdminAiProposalType.RMA_REFUND_RESOLUTION,
  AdminAiProposalType.CATALOG_OR_RAG_GOVERNANCE,
]);

export const AdminAiProposalStatus = {
  PENDING_ADMIN_APPROVAL: 'PENDING_ADMIN_APPROVAL',
  APPROVED_EXECUTED: 'APPROVED_EXECUTED',
  REJECTED_BY_ADMIN: 'REJECTED_BY_ADMIN',
  EXPIRED: 'EXPIRED',
} as const;
export type AdminAiProposalStatus =
  (typeof AdminAiProposalStatus)[keyof typeof AdminAiProposalStatus];
export const AdminAiProposalStatusSchema = z.enum([
  AdminAiProposalStatus.PENDING_ADMIN_APPROVAL,
  AdminAiProposalStatus.APPROVED_EXECUTED,
  AdminAiProposalStatus.REJECTED_BY_ADMIN,
  AdminAiProposalStatus.EXPIRED,
]);

export const AdminAiProposalImpactMetricSchema = z.object({
  labelVi: z.string().min(1),
  beforeText: z.string(),
  afterText: z.string(),
  deltaText: z.string().nullable().optional(),
  tone: CopilotChartToneSchema.optional(),
});
export type AdminAiProposalImpactMetric = z.infer<
  typeof AdminAiProposalImpactMetricSchema
>;

export const AdminAiProposalEditableFieldInputTypeSchema = z.enum([
  'INTEGER',
  'NUMBER',
  'PERCENT',
  'TEXT',
]);
export type AdminAiProposalEditableFieldInputType = z.infer<
  typeof AdminAiProposalEditableFieldInputTypeSchema
>;

export const AdminAiProposalEditableFieldSchema = z.object({
  key: z.string().min(1),
  labelVi: z.string().min(1),
  inputType: AdminAiProposalEditableFieldInputTypeSchema,
  value: z.union([z.number(), z.string()]),
  min: z.number().nullable().optional(),
  max: z.number().nullable().optional(),
  unitVi: z.string().nullable().optional(),
});
export type AdminAiProposalEditableField = z.infer<
  typeof AdminAiProposalEditableFieldSchema
>;

export const AdminAiProposalImpactSimulationSchema = z
  .object({
    summaryVi: z.string().nullable().optional(),
    metrics: z.array(AdminAiProposalImpactMetricSchema).default([]),
    warningsVi: z.array(z.string()).default([]),
    costDataRedacted: z.boolean().optional(),
  })
  .passthrough();
export type AdminAiProposalImpactSimulation = z.infer<
  typeof AdminAiProposalImpactSimulationSchema
>;

export const AdminAiProposalDtoSchema = z.object({
  id: z.string().min(1).optional(),
  proposalId: z.string().min(1),
  proposalCode: z.string().min(1),
  sessionId: z.string().nullable().optional(),
  messageId: z.string().nullable().optional(),
  proposalType: AdminAiProposalTypeSchema,
  proposedByTool: z.string().min(1),
  status: AdminAiProposalStatusSchema,
  requires2fa: z.boolean().default(true),
  requiresHumanApproval: z.literal(true).default(true),
  title: z.string().min(1),
  summary: z.string().min(1),
  impactSimulation: AdminAiProposalImpactSimulationSchema.default({
    metrics: [],
    warningsVi: [],
  }),
  editableParams: z.array(AdminAiProposalEditableFieldSchema).default([]),
  executionPayload: z.record(z.unknown()).optional(),
  approveEndpoint: z.string().min(1),
  rejectEndpoint: z.string().min(1),
  createdByUserId: z.string().nullable().optional(),
  approvedByUserId: z.string().nullable().optional(),
  approvedByRole: z.string().nullable().optional(),
  approvedAt: z.string().nullable().optional(),
  rejectedByUserId: z.string().nullable().optional(),
  rejectedAt: z.string().nullable().optional(),
  rejectionReason: z.string().nullable().optional(),
  executedEntityType: z.string().nullable().optional(),
  executedEntityId: z.string().nullable().optional(),
  executedEntityCode: z.string().nullable().optional(),
  auditLogId: z.string().nullable().optional(),
  costDataRedacted: z.boolean().optional(),
  expiresAt: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string().optional(),
});
export type AdminAiProposalDto = z.infer<typeof AdminAiProposalDtoSchema>;
export type AdminAiProposalDTO = AdminAiProposalDto;

export const ApproveAdminAiProposalRequestSchema = z.object({
  editedParams: z.record(z.unknown()).optional(),
  otpCode: z.string().trim().min(6).max(16).optional(),
  otpMethod: z.enum(['TOTP', 'EMAIL_OTP']).optional(),
  note: z.string().max(500).optional(),
});
export type ApproveAdminAiProposalRequest = z.infer<
  typeof ApproveAdminAiProposalRequestSchema
>;
export type ApproveAdminAiProposalRequestDto = ApproveAdminAiProposalRequest;
export type ApproveAdminAiProposalRequestDTO = ApproveAdminAiProposalRequest;

export const RejectAdminAiProposalRequestSchema = z.object({
  reason: z.string().trim().max(500).optional(),
});
export type RejectAdminAiProposalRequest = z.infer<
  typeof RejectAdminAiProposalRequestSchema
>;
export type RejectAdminAiProposalRequestDto = RejectAdminAiProposalRequest;
export type RejectAdminAiProposalRequestDTO = RejectAdminAiProposalRequest;

// ----------------------------------------------------------------------------
// Read-Only Admin BI Tool 1: admin_get_top_selling_products
// ----------------------------------------------------------------------------
export const AdminTopSellingMetricSchema = z.enum([
  'QUANTITY',
  'REVENUE',
  'GROSS_PROFIT',
]);
export type AdminTopSellingMetric = z.infer<typeof AdminTopSellingMetricSchema>;

export const AdminGetTopSellingProductsInputSchema = z.object({
  fromIso: z.string().optional(),
  toIso: z.string().optional(),
  dateFrom: z.string().optional(),
  dateTo: z.string().optional(),
  periodLabelVi: z.string().optional(),
  limit: z.number().int().min(1).max(20).default(5),
  metric: AdminTopSellingMetricSchema.default('QUANTITY'),
  categoryFilter: z.string().max(120).optional(),
});
export type AdminGetTopSellingProductsInput = z.infer<
  typeof AdminGetTopSellingProductsInputSchema
>;

export const AdminTopSellingProductItemSchema = z
  .object({
    rank: z.number().int().positive(),
    skuId: z.string().nullable().optional(),
    skuCode: z.string().min(1),
    productId: z.string().nullable().optional(),
    productName: z.string().min(1),
    categoryName: z.string().nullable().optional(),
    colorName: z.string().nullable().optional(),
    sizeCode: z.string().nullable().optional(),
    unitsSold: z.number().int().nonnegative(),
    orderCount: z.number().int().nonnegative().optional(),
    gmvVnd: z.number().nonnegative().optional(),
    netRevenueVnd: z.number().nonnegative(),
    realizedCogsVnd: z.number().nonnegative().optional(),
    grossProfitVnd: z.number().optional(),
    grossMarginPct: z.number().optional(),
    availableQty: z.number().int().nonnegative().nullable().optional(),
    ropUnits: z.number().int().nonnegative().nullable().optional(),
    needsRestockAlert: z.boolean().default(false),
  })
  .passthrough();
export type AdminTopSellingProductItem = z.infer<
  typeof AdminTopSellingProductItemSchema
>;

export const AdminGetTopSellingProductsOutputSchema = z
  .object({
    fromIso: z.string(),
    toIso: z.string(),
    periodLabelVi: z.string(),
    metric: AdminTopSellingMetricSchema.default('QUANTITY'),
    costDataRedacted: z.boolean().default(false),
    totalValidOrders: z.number().int().nonnegative().default(0),
    totalUnitsSold: z.number().int().nonnegative().default(0),
    totalNetRevenueVnd: z.number().nonnegative().default(0),
    items: z.array(AdminTopSellingProductItemSchema).default([]),
    chartPayload: CopilotChartPayloadSchema.nullable().optional(),
    summaryVi: z.string(),
    citations: z.array(GroundedCitationSchema).default([]),
  })
  .passthrough();
export type AdminGetTopSellingProductsOutput = z.infer<
  typeof AdminGetTopSellingProductsOutputSchema
>;

// ----------------------------------------------------------------------------
// Read-Only Admin BI Tool 2: admin_get_revenue_pnl_chart
// ----------------------------------------------------------------------------
export const AdminBiGranularitySchema = z.enum(['DAY', 'WEEK', 'MONTH']);
export type AdminBiGranularity = z.infer<typeof AdminBiGranularitySchema>;

export const AdminGetRevenuePnlChartInputSchema = z.object({
  fromIso: z.string().optional(),
  toIso: z.string().optional(),
  dateFrom: z.string().optional(),
  dateTo: z.string().optional(),
  periodLabelVi: z.string().optional(),
  granularity: AdminBiGranularitySchema.default('DAY'),
  chartType: CopilotChartTypeSchema.optional(),
  comparePreviousPeriod: z.boolean().default(true),
});
export type AdminGetRevenuePnlChartInput = z.infer<
  typeof AdminGetRevenuePnlChartInputSchema
>;

export const AdminGetRevenuePnlChartOutputSchema = z
  .object({
    fromIso: z.string(),
    toIso: z.string(),
    periodLabelVi: z.string(),
    granularity: AdminBiGranularitySchema.default('DAY'),
    costDataRedacted: z.boolean().default(false),
    totalValidOrders: z.number().int().nonnegative().default(0),
    gmvVnd: z.number().nonnegative().default(0),
    discountVnd: z.number().nonnegative().optional(),
    refundRmaVnd: z.number().nonnegative().optional(),
    netRevenueVnd: z.number().nonnegative().default(0),
    realizedCogsVnd: z.number().nonnegative().optional(),
    grossProfitVnd: z.number().optional(),
    grossMarginPct: z.number().optional(),
    previousNetRevenueVnd: z.number().nonnegative().nullable().optional(),
    netRevenueDeltaPct: z.number().nullable().optional(),
    grossProfitDeltaPct: z.number().nullable().optional(),
    series: z.array(z.record(z.unknown())).default([]),
    chartPayload: CopilotChartPayloadSchema.nullable().optional(),
    summaryVi: z.string(),
    citations: z.array(GroundedCitationSchema).default([]),
  })
  .passthrough();
export type AdminGetRevenuePnlChartOutput = z.infer<
  typeof AdminGetRevenuePnlChartOutputSchema
>;

// ----------------------------------------------------------------------------
// Read-Only Admin BI Tool 3: admin_get_operational_bottlenecks_digest
// ----------------------------------------------------------------------------
export const AdminGetOperationalBottlenecksInputSchema = z.object({
  slaThresholdHours: z.number().int().min(1).max(168).default(24),
  limit: z.number().int().min(1).max(50).default(10),
});
export type AdminGetOperationalBottlenecksInput = z.infer<
  typeof AdminGetOperationalBottlenecksInputSchema
>;

export const AdminGetOperationalBottlenecksOutputSchema = z
  .object({
    generatedAt: z.string(),
    costDataRedacted: z.boolean().default(false),
    delayedOrdersCount: z.number().int().nonnegative().default(0),
    pendingRmaCount: z.number().int().nonnegative().default(0),
    lowStockFastMoversCount: z.number().int().nonnegative().default(0),
    deadStockCount: z.number().int().nonnegative().default(0),
    pendingHitlProposalsCount: z.number().int().nonnegative().default(0),
    delayedOrders: z.array(z.record(z.unknown())).default([]),
    pendingRmas: z.array(z.record(z.unknown())).default([]),
    lowStockSkus: z.array(z.record(z.unknown())).default([]),
    deadStockSkus: z.array(z.record(z.unknown())).default([]),
    pendingProposals: z.array(z.record(z.unknown())).default([]),
    chartPayload: CopilotChartPayloadSchema.nullable().optional(),
    summaryVi: z.string(),
    citations: z.array(GroundedCitationSchema).default([]),
  })
  .passthrough();
export type AdminGetOperationalBottlenecksOutput = z.infer<
  typeof AdminGetOperationalBottlenecksOutputSchema
>;

// ----------------------------------------------------------------------------
// Propose-Only Admin HITL Tools 4..8 (Zero Autonomous Transactional Mutation)
// ----------------------------------------------------------------------------
export const AdminAiProposalToolOutputSchema = AdminAiProposalDtoSchema.extend({
  summaryVi: z.string().optional(),
  citations: z.array(GroundedCitationSchema).default([]),
}).passthrough();
export type AdminAiProposalToolOutput = z.infer<
  typeof AdminAiProposalToolOutputSchema
>;

export const AdminProposeRestockPoInputSchema = z.object({
  skuCodes: z.array(z.string().min(1)).max(50).optional(),
  supplierId: z.string().min(1).optional(),
  warehouseCode: z.string().min(1).default('WH_HN_CENTRAL'),
  limit: z.number().int().min(1).max(25).default(5),
  rationale: z.string().max(500).optional(),
});
export type AdminProposeRestockPoInput = z.infer<
  typeof AdminProposeRestockPoInputSchema
>;

export const AdminProposeStockTransferInputSchema = z.object({
  skuCodes: z.array(z.string().min(1)).max(50).optional(),
  fromWarehouseCode: z.string().min(1).default('WH_HN_CENTRAL'),
  toWarehouseCode: z.string().min(1).default('WH_HCM_FLAGSHIP'),
  quantity: z.number().int().positive().max(10000).optional(),
  rationale: z.string().max(500).optional(),
});
export type AdminProposeStockTransferInput = z.infer<
  typeof AdminProposeStockTransferInputSchema
>;

export const AdminProposePromotionOrClearanceInputSchema = z.object({
  skuCodes: z.array(z.string().min(1)).max(50).optional(),
  discountPercent: z.number().min(1).max(70).optional(),
  minMarginGuardPct: z.number().min(5).max(60).default(15),
  promoCodeHint: z.string().max(48).optional(),
  minAgingDays: z.number().int().min(15).max(365).default(60),
  rationale: z.string().max(500).optional(),
});
export type AdminProposePromotionOrClearanceInput = z.infer<
  typeof AdminProposePromotionOrClearanceInputSchema
>;

export const AdminProposeRmaOrRefundInputSchema = z.object({
  orderCode: z.string().max(64).optional(),
  rmaCode: z.string().max(64).optional(),
  resolutionMode: z
    .enum(['SIZE_EXCHANGE', 'REFUND_WITH_EINVOICE_ADJ', 'AUTO'])
    .default('AUTO'),
  refundAmountVnd: z.number().int().nonnegative().optional(),
  targetSizeCode: z.string().max(32).optional(),
  rationale: z.string().max(500).optional(),
});
export type AdminProposeRmaOrRefundInput = z.infer<
  typeof AdminProposeRmaOrRefundInputSchema
>;

export const AdminProposeCatalogOrRagInputSchema = z.object({
  governanceTarget: z
    .enum(['SKU_QC_VISIBILITY', 'RAG_POLICY_RULE'])
    .default('SKU_QC_VISIBILITY'),
  skuCode: z.string().max(64).optional(),
  productId: z.string().max(128).optional(),
  targetVisibilityStatus: z
    .enum(['HIDDEN_QC_HOLD', 'ACTIVE', 'ARCHIVED'])
    .optional(),
  ragRuleTitle: z.string().max(200).optional(),
  ragRuleContent: z.string().max(8000).optional(),
  ragCategory: z.string().max(64).optional(),
  rationale: z.string().max(500).optional(),
});
export type AdminProposeCatalogOrRagInput = z.infer<
  typeof AdminProposeCatalogOrRagInputSchema
>;

export interface McpToolSchemaDefinition<
  TInput extends z.ZodTypeAny = z.ZodTypeAny,
  TOutput extends z.ZodTypeAny = z.ZodTypeAny,
> {
  readonly name: McpToolName;
  readonly audience: McpToolAudience;
  readonly mode: McpToolMode;
  readonly description: string;
  readonly requiredPermissions: readonly Permission[];
  readonly input: TInput;
  readonly output: TOutput;
}

export const McpToolSchemas = {
  [McpToolName.VALIDATE_AND_PROCESS_GARMENT_IMAGE]: {
    name: McpToolName.VALIDATE_AND_PROCESS_GARMENT_IMAGE,
    audience: 'ADMIN' as const,
    mode: 'MUTATING_DRAFT' as const,
    description:
      'Validate flat garment image dimensions/alpha and generate a normalized preview draft requiring human approval (never auto-attaches).',
    requiredPermissions: [Permission.CATALOG_MEDIA_PROCESS, Permission.COPILOT_ACCESS] as const,
    input: ValidateAndProcessGarmentImageInputSchema,
    output: ValidateAndProcessGarmentImageOutputSchema,
  },
  [McpToolName.GET_TRYON_DEMAND_SIGNALS]: {
    name: McpToolName.GET_TRYON_DEMAND_SIGNALS,
    audience: 'ADMIN' as const,
    mode: 'READ_ONLY' as const,
    description:
      'Read-only analytics of AI Virtual Try-On demand vs inventory availability to detect restock opportunities.',
    requiredPermissions: [Permission.TRYON_SIGNALS_READ, Permission.COPILOT_ACCESS] as const,
    input: GetTryOnDemandSignalsInputSchema,
    output: GetTryOnDemandSignalsOutputSchema,
  },
  [McpToolName.CREATE_PURCHASE_ORDER_DRAFT]: {
    name: McpToolName.CREATE_PURCHASE_ORDER_DRAFT,
    audience: 'ADMIN' as const,
    mode: 'MUTATING_DRAFT' as const,
    description:
      'Create a supplier Purchase Order draft strictly locked to status NHAP_AI awaiting Warehouse Manager human approval.',
    requiredPermissions: [Permission.INVENTORY_PO_CREATE, Permission.COPILOT_ACCESS] as const,
    input: CreatePurchaseOrderDraftInputSchema,
    output: CreatePurchaseOrderDraftOutputSchema,
  },
  [McpToolName.ANALYZE_REFUND_AND_SIZING_ISSUES]: {
    name: McpToolName.ANALYZE_REFUND_AND_SIZING_ISSUES,
    audience: 'ADMIN' as const,
    mode: 'READ_ONLY' as const,
    description:
      'Read-only root-cause analysis of RMA returns, size exchanges, and sanitized customer fit feedback.',
    requiredPermissions: [Permission.ORDER_READ, Permission.COPILOT_ACCESS] as const,
    input: AnalyzeRefundAndSizingIssuesInputSchema,
    output: AnalyzeRefundAndSizingIssuesOutputSchema,
  },
  [McpToolName.ADMIN_GET_TOP_SELLING_PRODUCTS]: {
    name: McpToolName.ADMIN_GET_TOP_SELLING_PRODUCTS,
    audience: 'ADMIN' as const,
    mode: 'READ_ONLY' as const,
    description:
      'Read-only BI ranking of top-selling products and SKUs in Asia/Ho_Chi_Minh time range with live stock, restock alert flags, Layer-5 cost redaction, and inline HORIZONTAL_BAR chart payload.',
    requiredPermissions: [
      Permission.COPILOT_ACCESS,
      Permission.CATALOG_PRODUCT_READ,
    ] as const,
    input: AdminGetTopSellingProductsInputSchema,
    output: AdminGetTopSellingProductsOutputSchema,
  },
  [McpToolName.ADMIN_GET_REVENUE_PNL_CHART]: {
    name: McpToolName.ADMIN_GET_REVENUE_PNL_CHART,
    audience: 'ADMIN' as const,
    mode: 'READ_ONLY' as const,
    description:
      'Read-only canonical SQL revenue, Moving WAC COGS, and gross profit time-series/waterfall analytics with previous-period delta comparison and inline COMBO_BAR_LINE / WATERFALL_PNL chart payload.',
    requiredPermissions: [
      Permission.COPILOT_ACCESS,
      Permission.TRYON_SIGNALS_READ,
    ] as const,
    input: AdminGetRevenuePnlChartInputSchema,
    output: AdminGetRevenuePnlChartOutputSchema,
  },
  [McpToolName.ADMIN_GET_OPERATIONAL_BOTTLENECKS_DIGEST]: {
    name: McpToolName.ADMIN_GET_OPERATIONAL_BOTTLENECKS_DIGEST,
    audience: 'ADMIN' as const,
    mode: 'READ_ONLY' as const,
    description:
      'Read-only shift-start operational bottlenecks digest covering SLA-delayed orders, pending RMA/refund approvals, low-stock fast movers, >60d aging dead-stock, and pending HITL AI proposals.',
    requiredPermissions: [
      Permission.COPILOT_ACCESS,
      Permission.INVENTORY_STOCK_READ,
    ] as const,
    input: AdminGetOperationalBottlenecksInputSchema,
    output: AdminGetOperationalBottlenecksOutputSchema,
  },
  [McpToolName.ADMIN_PROPOSE_RESTOCK_PO]: {
    name: McpToolName.ADMIN_PROPOSE_RESTOCK_PO,
    audience: 'ADMIN' as const,
    mode: 'MUTATING_DRAFT' as const,
    description:
      'Propose-only HITL supplier Purchase Order replenishment simulation (PENDING_ADMIN_APPROVAL in rag_vector_db, zero transactional DB write before Admin 2FA approval).',
    requiredPermissions: [Permission.INVENTORY_PO_CREATE] as const,
    input: AdminProposeRestockPoInputSchema,
    output: AdminAiProposalToolOutputSchema,
  },
  [McpToolName.ADMIN_PROPOSE_STOCK_TRANSFER]: {
    name: McpToolName.ADMIN_PROPOSE_STOCK_TRANSFER,
    audience: 'ADMIN' as const,
    mode: 'MUTATING_DRAFT' as const,
    description:
      'Propose-only HITL inter-warehouse stock transfer balancing simulation (PENDING_ADMIN_APPROVAL in rag_vector_db, zero transactional DB write before Admin approval).',
    requiredPermissions: [Permission.INVENTORY_STOCK_WRITE] as const,
    input: AdminProposeStockTransferInputSchema,
    output: AdminAiProposalToolOutputSchema,
  },
  [McpToolName.ADMIN_PROPOSE_PROMOTION_OR_CLEARANCE]: {
    name: McpToolName.ADMIN_PROPOSE_PROMOTION_OR_CLEARANCE,
    audience: 'ADMIN' as const,
    mode: 'MUTATING_DRAFT' as const,
    description:
      'Propose-only HITL promotion voucher or dead-stock clearance simulation enforcing Margin Guard >= 15% (PENDING_ADMIN_APPROVAL in rag_vector_db, zero transactional DB write before Admin 2FA approval).',
    requiredPermissions: [Permission.MARKETING_CAMPAIGN_MANAGE] as const,
    input: AdminProposePromotionOrClearanceInputSchema,
    output: AdminAiProposalToolOutputSchema,
  },
  [McpToolName.ADMIN_PROPOSE_RMA_OR_REFUND_RESOLUTION]: {
    name: McpToolName.ADMIN_PROPOSE_RMA_OR_REFUND_RESOLUTION,
    audience: 'ADMIN' as const,
    mode: 'MUTATING_DRAFT' as const,
    description:
      'Propose-only HITL RMA size-exchange or exception refund + e-invoice 1C26TTR adjustment simulation (PENDING_ADMIN_APPROVAL in rag_vector_db, zero transactional DB write before Admin 2FA approval).',
    requiredPermissions: [Permission.ORDER_RMA_MANAGE] as const,
    input: AdminProposeRmaOrRefundInputSchema,
    output: AdminAiProposalToolOutputSchema,
  },
  [McpToolName.ADMIN_PROPOSE_CATALOG_OR_RAG_GOVERNANCE]: {
    name: McpToolName.ADMIN_PROPOSE_CATALOG_OR_RAG_GOVERNANCE,
    audience: 'ADMIN' as const,
    mode: 'MUTATING_DRAFT' as const,
    description:
      'Propose-only HITL SKU QC visibility hold or RAG policy rule governance preview (PENDING_ADMIN_APPROVAL in rag_vector_db, zero catalog/RAG mutation before Admin approval).',
    requiredPermissions: [Permission.CATALOG_PRODUCT_WRITE] as const,
    input: AdminProposeCatalogOrRagInputSchema,
    output: AdminAiProposalToolOutputSchema,
  },
  [McpToolName.SEARCH_CATALOG_AND_SIZE_GUIDE]: {
    name: McpToolName.SEARCH_CATALOG_AND_SIZE_GUIDE,
    audience: 'CUSTOMER' as const,
    mode: 'READ_ONLY' as const,
    description:
      'Read-only storefront catalog lookup and personalized size guide recommendation based on customer body profile.',
    requiredPermissions: [Permission.CATALOG_PRODUCT_READ] as const,
    input: SearchCatalogAndSizeGuideInputSchema,
    output: SearchCatalogAndSizeGuideOutputSchema,
  },
  [McpToolName.GET_OUTFIT_COMPATIBILITY_ADVICE]: {
    name: McpToolName.GET_OUTFIT_COMPATIBILITY_ADVICE,
    audience: 'CUSTOMER' as const,
    mode: 'READ_ONLY' as const,
    description:
      'Read-only stylist compatibility scoring and Mix & Match pairing recommendations for selected garments.',
    requiredPermissions: [Permission.CATALOG_PRODUCT_READ] as const,
    input: GetOutfitCompatibilityAdviceInputSchema,
    output: GetOutfitCompatibilityAdviceOutputSchema,
  },
  [McpToolName.CALCULATE_VERIFIED_SIZE]: {
    name: McpToolName.CALCULATE_VERIFIED_SIZE,
    audience: 'CUSTOMER' as const,
    mode: 'READ_ONLY' as const,
    description:
      'Tier-0 deterministic size recommendation calibrated against size chart, stretch level, and verified buyer fit statistics.',
    requiredPermissions: [Permission.CATALOG_PRODUCT_READ] as const,
    input: CalculateVerifiedSizeInputSchema,
    output: CalculateVerifiedSizeOutputSchema,
  },
  [McpToolName.SEARCH_IN_STOCK_OUTFITS]: {
    name: McpToolName.SEARCH_IN_STOCK_OUTFITS,
    audience: 'CUSTOMER' as const,
    mode: 'READ_ONLY' as const,
    description:
      'Tier-0 deterministic lookup of currently in-stock garments filtered by occasion, season, size, budget, and Try-On readiness.',
    requiredPermissions: [Permission.CATALOG_PRODUCT_READ] as const,
    input: SearchInStockOutfitsInputSchema,
    output: SearchInStockOutfitsOutputSchema,
  },
  [McpToolName.EVALUATE_CUSTOMER_SIZE_EXCHANGE]: {
    name: McpToolName.EVALUATE_CUSTOMER_SIZE_EXCHANGE,
    audience: 'CUSTOMER' as const,
    mode: 'READ_ONLY' as const,
    description:
      'Read-only evaluation of customer post-delivery size exchange eligibility, target-size live stock, and alternative colors/sizes via BFF using Caller JWT Pass-Through.',
    requiredPermissions: [Permission.CATALOG_PRODUCT_READ] as const,
    input: EvaluateSizeExchangeRequestSchema,
    output: EvaluateSizeExchangeResponseSchema,
  },
} as const satisfies Record<McpToolName, McpToolSchemaDefinition>;

// ============================================================================
// Phase 5: Admin MCP Copilot Chat, Action Cards & Execution Trace Contracts
// ============================================================================

export const CopilotActionCardType = {
  PO_DRAFT_CREATED: 'PO_DRAFT_CREATED',
  GARMENT_IMAGE_PROCESSED: 'GARMENT_IMAGE_PROCESSED',
  SIZING_ADJUSTMENT_PROPOSAL: 'SIZING_ADJUSTMENT_PROPOSAL',
  CLEARANCE_CAMPAIGN_DRAFT: 'CLEARANCE_CAMPAIGN_DRAFT',
  SIZE_EXCHANGE_CARD: 'SIZE_EXCHANGE_CARD',
  ADMIN_HITL_PROPOSAL: 'ADMIN_HITL_PROPOSAL',
  ADMIN_RESTOCK_PO_PROPOSAL: 'ADMIN_RESTOCK_PO_PROPOSAL',
  ADMIN_STOCK_TRANSFER_PROPOSAL: 'ADMIN_STOCK_TRANSFER_PROPOSAL',
  ADMIN_PROMOTION_PROPOSAL: 'ADMIN_PROMOTION_PROPOSAL',
  ADMIN_RMA_REFUND_PROPOSAL: 'ADMIN_RMA_REFUND_PROPOSAL',
  ADMIN_CATALOG_RAG_PROPOSAL: 'ADMIN_CATALOG_RAG_PROPOSAL',
} as const;
export type CopilotActionCardType =
  (typeof CopilotActionCardType)[keyof typeof CopilotActionCardType];
export const CopilotActionCardTypeSchema = z.enum([
  CopilotActionCardType.PO_DRAFT_CREATED,
  CopilotActionCardType.GARMENT_IMAGE_PROCESSED,
  CopilotActionCardType.SIZING_ADJUSTMENT_PROPOSAL,
  CopilotActionCardType.CLEARANCE_CAMPAIGN_DRAFT,
  CopilotActionCardType.SIZE_EXCHANGE_CARD,
  CopilotActionCardType.ADMIN_HITL_PROPOSAL,
  CopilotActionCardType.ADMIN_RESTOCK_PO_PROPOSAL,
  CopilotActionCardType.ADMIN_STOCK_TRANSFER_PROPOSAL,
  CopilotActionCardType.ADMIN_PROMOTION_PROPOSAL,
  CopilotActionCardType.ADMIN_RMA_REFUND_PROPOSAL,
  CopilotActionCardType.ADMIN_CATALOG_RAG_PROPOSAL,
]);

export const CopilotActionCardStatus = {
  NHAP_AI: 'NHAP_AI',
  PENDING_ADMIN_APPROVAL: 'PENDING_ADMIN_APPROVAL',
  APPROVED_EXECUTED: 'APPROVED_EXECUTED',
  REJECTED_BY_ADMIN: 'REJECTED_BY_ADMIN',
  EXPIRED: 'EXPIRED',
} as const;
export type CopilotActionCardStatus =
  (typeof CopilotActionCardStatus)[keyof typeof CopilotActionCardStatus];
export const CopilotActionCardStatusSchema = z.enum([
  CopilotActionCardStatus.NHAP_AI,
  CopilotActionCardStatus.PENDING_ADMIN_APPROVAL,
  CopilotActionCardStatus.APPROVED_EXECUTED,
  CopilotActionCardStatus.REJECTED_BY_ADMIN,
  CopilotActionCardStatus.EXPIRED,
]);

export const CopilotActionCardSchema = z.object({
  id: z.string().min(1),
  type: CopilotActionCardTypeSchema,
  title: z.string().min(1),
  summary: z.string().min(1),
  status: CopilotActionCardStatusSchema,
  requiresHumanApproval: z.literal(true),
  entityId: z.string().nullable(),
  entityType: z.string().nullable(),
  payload: z.record(z.unknown()),
  approveEndpoint: z.string().nullable().optional(),
  rejectEndpoint: z.string().nullable().optional(),
  requires2fa: z.boolean().optional(),
  proposalId: z.string().nullable().optional(),
  proposalType: AdminAiProposalTypeSchema.nullable().optional(),
  createdAt: z.string(),
});
export type CopilotActionCard = z.infer<typeof CopilotActionCardSchema>;

export const ToolExecutionTraceSchema = z.object({
  toolName: z.string().min(1),
  mode: z.enum(['READ_ONLY', 'MUTATING_DRAFT']),
  tier: z.number().int().min(0).max(2),
  authorized: z.boolean(),
  cacheHit: z.boolean(),
  latencyMs: z.number().nonnegative(),
  promptTokens: z.number().int().nonnegative().optional(),
  completionTokens: z.number().int().nonnegative().optional(),
  estimatedCostUsd: z.number().nonnegative().optional(),
  errorCode: z.string().nullable().optional(),
  executedAt: z.string(),
});
export type ToolExecutionTrace = z.infer<typeof ToolExecutionTraceSchema>;

export const CopilotChatRequestDtoSchema = z.object({
  message: z.string().trim().min(1).max(2000),
  sessionId: z.string().min(1).optional(),
  portal: z.enum(['ADMIN_PORTAL', 'STOREFRONT']).default('ADMIN_PORTAL'),
  context: z.record(z.unknown()).optional(),
  bypassCache: z.boolean().optional(),
});
export type CopilotChatRequestDTO = z.infer<typeof CopilotChatRequestDtoSchema>;
export type CopilotChatRequestDto = CopilotChatRequestDTO;

export const OllamaAiProviderSchema = z.enum(['ollama', 'rule_fallback']);
export type OllamaAiProvider = z.infer<typeof OllamaAiProviderSchema>;

export const OllamaTelemetrySchema = z.object({
  aiProvider: OllamaAiProviderSchema.optional(),
  modelUsed: z.string().optional(),
  embedModel: z.string().optional(),
  promptEvalCount: z.number().int().nonnegative().optional(),
  evalCount: z.number().int().nonnegative().optional(),
  tokensPerSec: z.number().nonnegative().optional(),
  totalDurationMs: z.number().nonnegative().optional(),
  costUsd: z.number().nonnegative().optional(),
});
export type OllamaTelemetry = z.infer<typeof OllamaTelemetrySchema>;

export const CopilotChatResponseDtoSchema = z.object({
  reply: z.string(),
  sessionId: z.string().min(1),
  tierUsed: z.number().int().min(0).max(2),
  modelUsed: z.string(),
  fallbackUsed: z.boolean(),
  cacheHit: z.boolean(),
  guardrailBlocked: z.boolean(),
  guardrailReason: z.string().nullable(),
  actionCards: z.array(CopilotActionCardSchema),
  toolTraces: z.array(ToolExecutionTraceSchema),
  citations: z.array(GroundedCitationSchema),
  chartPayload: CopilotChartPayloadSchema.nullable().optional(),
  groundingStatus: CopilotGroundingStatusSchema.optional(),
  correlationId: z.string().min(1),
  createdAt: z.string(),
  ollamaTelemetry: OllamaTelemetrySchema.optional(),
  aiProvider: OllamaAiProviderSchema.optional(),
  embedModel: z.string().optional(),
  promptEvalCount: z.number().int().nonnegative().optional(),
  evalCount: z.number().int().nonnegative().optional(),
  tokensPerSec: z.number().nonnegative().optional(),
  totalDurationMs: z.number().nonnegative().optional(),
  costUsd: z.number().nonnegative().optional(),
});
export type CopilotChatResponseDTO = z.infer<typeof CopilotChatResponseDtoSchema>;
export type CopilotChatResponseDto = CopilotChatResponseDTO;
