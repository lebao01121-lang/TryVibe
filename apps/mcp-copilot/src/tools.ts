import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  ADMIN_PORTAL_ROLES,
  asStr as asString,
  AdminAiProposalToolOutputSchema,
  AdminGetOperationalBottlenecksInputSchema,
  AdminGetOperationalBottlenecksOutputSchema,
  AdminGetRevenuePnlChartInputSchema,
  AdminGetRevenuePnlChartOutputSchema,
  AdminGetTopSellingProductsInputSchema,
  AdminGetTopSellingProductsOutputSchema,
  AdminProposeCatalogOrRagInputSchema,
  AdminProposePromotionOrClearanceInputSchema,
  AdminProposeRestockPoInputSchema,
  AdminProposeRmaOrRefundInputSchema,
  AdminProposeStockTransferInputSchema,
  AnalyzeRefundAndSizingIssuesInputSchema,
  AnalyzeRefundAndSizingIssuesOutputSchema,
  CalculateVerifiedSizeInputSchema,
  CalculateVerifiedSizeOutputSchema,
  CreatePurchaseOrderDraftInputSchema,
  CreatePurchaseOrderDraftOutputSchema,
  ErrorCode,
  EvaluateSizeExchangeRequestSchema,
  EvaluateSizeExchangeResponseSchema,
  FitPreference,
  foldVietnamese,
  formatVnd,
  GetOutfitCompatibilityAdviceInputSchema,
  GetOutfitCompatibilityAdviceOutputSchema,
  GetTryOnDemandSignalsInputSchema,
  GetTryOnDemandSignalsOutputSchema,
  HTTP_HEADERS,
  McpToolName,
  McpToolSchemas,
  OrderPaymentReconciliationSchema,
  Permission,
  Role,
  SearchCatalogAndSizeGuideInputSchema,
  SearchCatalogAndSizeGuideOutputSchema,
  SearchInStockOutfitsInputSchema,
  SearchInStockOutfitsOutputSchema,
  SizeCode,
  SizeExchangeResolutionStatus,
  TryOnDemandSignalItemSchema,
  TryOnDemandSignalsResponseSchema,
  ValidateAndProcessGarmentImageInputSchema,
  ValidateAndProcessGarmentImageOutputSchema,
  type BiGmroiBand,
  type CalculateVerifiedSizeInput,
  type CalculateVerifiedSizeOutput,
  type ClearanceOddSizeCandidate,
  type EvaluateSizeExchangeRequest,
  type EvaluateSizeExchangeResponse,
  type GetOutfitCompatibilityAdviceInput,
  type GroundedCitation,
  type NhapAiV2AppliedMoqTier,
  type NhapAiV2ItemRecommendation,
  type NhapAiV2PricingSource,
  type OrderPaymentReconciliation,
  type ProductFitStatsDto,
  type SearchCatalogAndSizeGuideInput,
  type SearchInStockOutfitsInput,
  type TryOnDemandSignalItem,
} from '@atelier/contracts';
import {
  DEFAULT_TIER0_CATALOG_SNAPSHOT,
  type AiSecurityHarness,
  type Tier0CatalogItemSnapshot,
  canRolesReadCostFields,
  detectPromptInjectionInUntrustedData,
  enforceHumanInTheLoop,
  executeTier0SearchInStockOutfits,
  executeTier0VerifiedSize,
  maskPii,
  redactRestrictedFields,
  redactStorefrontPayload,
  registerPhase3CustomerTools,
  wrapUntrustedCustomerNotes,
} from '@atelier/ai-harness';
import { AdminBiHitlService } from './admin-bi-hitl-service.js';
import { BffHttpError, type BffPassThroughClient } from './bff-client.js';
import type { McpCopilotConfig } from './config.js';
import {
  DEFAULT_MIN_MARGIN_GUARD_PCT,
  MISSING_SUPPLIER_COST_CONFIG_CODE,
  buildClearanceOddSizeCandidates,
  computeTryOnVelocityMultiplier,
  parseInventoryHealthResponse,
  parseNhapAiInputsResponse,
  resolveNhapAiV2Line,
  type InventoryHealthCandidateInputRow,
  type NhapAiV2SkuInputRow,
} from './nhap-ai-v2.js';
import type { CopilotRagService } from './rag-service.js';
import {
  CUSTOMER_ORDER_ITEMS_PREVIEW_LIMIT,
  CustomerOrderItemPreviewSchema,
  CustomerOrderShipmentEventPreviewSchema,
  CustomerOrderShipmentPreviewSchema,
  ORDER_STATUS_VI,
  PAYMENT_STATUS_VI,
  SHIPMENT_STATUS_VI,
  buildCatalogSkuLookupMaps,
  buildStockLookupMaps,
  extractArrayFromBffData,
  extractRetailPriceBySkuCode,
  formatCustomerOrderSummaryLine,
  hydrateStorefrontCustomerOrderRow,
  localizeOrderStatusVi,
  localizePaymentStatusVi,
  localizeShipmentStatusVi,
  warehouseLast,
  type CustomerOrderItemPreview,
  type CustomerOrderShipmentEventPreview,
  type CustomerOrderShipmentPreview,
} from './shared/bff-order-stock-hydrator.js';

export {
  CUSTOMER_ORDER_ITEMS_PREVIEW_LIMIT,
  CustomerOrderItemPreviewSchema,
  CustomerOrderShipmentEventPreviewSchema,
  CustomerOrderShipmentPreviewSchema,
  ORDER_STATUS_VI,
  PAYMENT_STATUS_VI,
  SHIPMENT_STATUS_VI,
  localizeOrderStatusVi,
  localizePaymentStatusVi,
  localizeShipmentStatusVi,
  type CustomerOrderItemPreview,
  type CustomerOrderShipmentEventPreview,
  type CustomerOrderShipmentPreview,
};

export const CUSTOMER_ORDERS_RMA_TOOL_NAME = 'get_customer_orders_and_rma_status' as const;
export const EVALUATE_CUSTOMER_SIZE_EXCHANGE_TOOL_NAME =
  McpToolName.EVALUATE_CUSTOMER_SIZE_EXCHANGE;
export const RECONCILE_ORDER_PAYMENT_TOOL_NAME = 'reconcile_order_payment_status' as const;
export const SUGGEST_NHAP_AI_TRYON_DEMAND_TOOL_NAME =
  'suggest_nhap_ai_from_tryon_demand' as const;

export const SuggestNhapAiFromTryOnDemandInputSchema = z.object({
  limit: z.number().int().min(1).max(50).default(10),
  minTryonCount: z.number().int().nonnegative().default(1),
  maxStockQty: z.number().int().nonnegative().optional(),
  skuCodes: z.array(z.string().trim().min(1)).max(25).optional(),
  supplierId: z.string().trim().min(1).optional(),
  warehouseCode: z.string().trim().min(1).default('wh-hanoi-central'),
  operatorNote: z.string().trim().max(400).optional(),
});
export type SuggestNhapAiFromTryOnDemandInput = z.infer<
  typeof SuggestNhapAiFromTryOnDemandInputSchema
>;

export const NhapAiReplenishmentLineSchema = z.object({
  draftCode: z.string().min(1),
  spuId: z.string().min(1),
  title: z.string().min(1),
  skuCode: z.string().min(1),
  colorName: z.string().min(1),
  size: z.string().min(1),
  tryonCount: z.number().int().nonnegative(),
  modelStylingDemandCount: z.number().int().nonnegative().optional(),
  tryonDemandCount: z.number().int().nonnegative().optional(),
  stockQty: z.number().int().nonnegative(),
  demandRatio: z.number().nonnegative(),
  recommendedQty: z.number().int().nonnegative(),
  priority: z.string().min(1),
  rationale: z.string().min(1),
});

export const SuggestNhapAiFromTryOnDemandOutputSchema = z.object({
  proposalId: z.string().min(1),
  draftPrefix: z.literal('NHAP_AI'),
  status: z.literal('NHAP_AI'),
  requiresHumanApproval: z.literal(true),
  createdByActorType: z.literal('AI_COPILOT'),
  supplierId: z.string().min(1),
  warehouseCode: z.string().min(1),
  generatedAt: z.string().min(1),
  sourceMode: z.enum(['live-ai-tryon', 'offline-fallback']),
  totalRecommendedUnits: z.number().int().nonnegative(),
  signals: z.array(TryOnDemandSignalItemSchema),
  proposals: z.array(NhapAiReplenishmentLineSchema),
  approveEndpoint: z.string().min(1),
  summary: z.string().min(1),
  citations: z.array(
    z.object({
      sourceId: z.string().min(1),
      title: z.string().min(1),
      snippet: z.string().min(1),
      score: z.number().min(0),
    }),
  ),
});
export type SuggestNhapAiFromTryOnDemandOutput = z.infer<
  typeof SuggestNhapAiFromTryOnDemandOutputSchema
>;

export const GetCustomerOrdersRmaInputSchema = z.object({
  orderCode: z.string().trim().min(1).max(64).optional(),
  limit: z.number().int().min(1).max(10).default(5),
});
export type GetCustomerOrdersRmaInput = z.infer<typeof GetCustomerOrdersRmaInputSchema>;

export const GetCustomerOrdersRmaOutputSchema = z.object({
  authenticated: z.boolean(),
  orders: z.array(
    z.object({
      orderCode: z.string(),
      status: z.string(),
      paymentStatus: z.string(),
      totalVnd: z.number().nonnegative(),
      itemCount: z.number().int().nonnegative(),
      createdAt: z.string(),
      rmaStatus: z.string().nullable().optional(),
      rmaCount: z.number().int().nonnegative().optional(),
      statusVi: z.string(),
      paymentStatusVi: z.string(),
      orderUrl: z.string(),
      items: z.array(CustomerOrderItemPreviewSchema).max(CUSTOMER_ORDER_ITEMS_PREVIEW_LIMIT),
      shipment: CustomerOrderShipmentPreviewSchema.nullable(),
    }),
  ),
  summary: z.string(),
});
export type GetCustomerOrdersRmaOutput = z.infer<typeof GetCustomerOrdersRmaOutputSchema>;

export const ReconcileOrderPaymentInputSchema = z.object({
  orderCode: z.string().trim().min(4).max(64),
});
export type ReconcileOrderPaymentInput = z.infer<typeof ReconcileOrderPaymentInputSchema>;

export const ReconcileOrderPaymentOutputSchema = z.object({
  ok: z.boolean(),
  blocked: z.boolean().optional(),
  code: z.string().optional(),
  message: z.string().optional(),
  reconciliation: OrderPaymentReconciliationSchema.nullable().optional(),
  summary: z.string(),
});
export type ReconcileOrderPaymentOutput = z.infer<typeof ReconcileOrderPaymentOutputSchema>;

export interface EnrichedOrderPaymentReconciliationResult extends ReconcileOrderPaymentOutput {
  sourceMode: 'live-bff' | 'scope-blocked' | 'unauthenticated' | 'offline-fallback';
}

export interface StorefrontRecommendedProduct {
  productId: string;
  slug: string;
  name: string;
  categorySlug: string;
  priceVnd: number;
  minPriceVnd: number;
  recommendedSize?: string;
  availableSizes: string[];
  inStockSizes: string[];
  fabric: string;
  fitType: 'SLIM' | 'REGULAR' | 'RELAXED' | 'OVERSIZE';
  isTryonEnabled: boolean;
  lookbookMainUrl: string | null;
  thumbnailUrl: string | null;
  colorName?: string | null;
  variantId?: string | null;
  tryonGarmentCategory?: string | null;
}

export interface EnrichedStorefrontCatalogSearchResult {
  items: Array<{
    productId: string;
    slug: string;
    name: string;
    fabric: string;
    priceVnd: number;
    availableSizes: string[];
    fitType: 'SLIM' | 'REGULAR' | 'RELAXED' | 'OVERSIZE';
    tryOnEnabled: boolean;
  }>;
  recommendedProducts: StorefrontRecommendedProduct[];
  recommendedSize?: string;
  sizeChartSummary?: string;
  fitAdvice: string;
  citations: GroundedCitation[];
  sourceMode: 'live-bff' | 'offline-fallback';
}

export interface EnrichedInStockOutfitsResult {
  items: Array<{
    productId: string;
    slug: string;
    name: string;
    categorySlug: string;
    minPriceVnd: number;
    inStockSizes: SizeCode[];
    isTryonEnabled: boolean;
    lookbookMainUrl: string | null;
  }>;
  recommendedProducts: StorefrontRecommendedProduct[];
  totalMatched: number;
  appliedFilters: Record<string, unknown>;
  citations: GroundedCitation[];
  sourceMode: 'live-bff' | 'offline-fallback';
}

export interface EnrichedOutfitCompatibilityResult {
  compatibilityScore: number;
  colorHarmonyNote: string;
  fabricPairingNote: string;
  comboDiscountPct: number;
  suggestedPairings: Array<{
    productId: string;
    name: string;
    slotCategory: 'TOP' | 'BOTTOM' | 'ONE_PIECE' | 'OUTERWEAR' | 'ACCESSORY';
    reason: string;
  }>;
  recommendedProducts: StorefrontRecommendedProduct[];
  citations: GroundedCitation[];
  sourceMode: 'live-bff' | 'offline-fallback';
}

export interface EnrichedCustomerOrdersRmaResult extends GetCustomerOrdersRmaOutput {
  sourceMode: 'live-bff' | 'unauthenticated' | 'offline-fallback';
}

export interface EnrichedEvaluateSizeExchangeResult {
  authenticated: boolean;
  ok: boolean;
  statusCode: number;
  evaluation: EvaluateSizeExchangeResponse | null;
  errorCode?: string;
  errorMessage?: string;
  sourceMode: 'live-bff' | 'unauthenticated' | 'offline-fallback';
}

export interface LiveTryOnSignalCounts {
  MO_PHONG_THU: number;
  THU_THANH_CONG: number;
  THEM_GIO_SAU_THU: number;
  MUA_SAU_THU: number;
}

export interface LiveDemandSignalEntry {
  productId: string;
  productName: string;
  colorName?: string;
  colorHex?: string;
  skuId: string;
  skuCode: string;
  size: string;
  tryOnSessions: number;
  tryonCount7d?: number;
  modelStylingDemandCount?: number;
  tryonDemandCount?: number;
  addToCartCount: number;
  purchaseCount: number;
  currentAvailableQty: number;
  safetyThreshold: number;
  tryOnToCartRate: number;
  tryOnToCartRatePct: number;
  tryonToOrderRatePct?: number;
  tryonVelocityMultiplier?: number;
  unmetDemandCount?: number;
  ropUnits?: number;
  doiDays?: number | null;
  strPct?: number;
  gmroi?: number;
  gmroiBand?: BiGmroiBand;
  capitalPriority?: boolean;
  leadTimeDays?: number;
  moq?: number;
  supplierSlaTier?: 'A' | 'B' | 'C' | 'D' | null;
  supplierOtifPct?: number | null;
  pricingSource?: NhapAiV2PricingSource;
  weightedAvgCostVnd?: number;
  stockoutRisk: 'LOW' | 'MEDIUM' | 'HIGH';
  cost_price?: number;
}

export interface LiveSupplierEntry {
  id: string;
  code: string;
  name: string;
  contactEmail?: string;
  leadTimeDays?: number;
  defectRatePct?: number;
  status?: string;
}

export interface EnrichedDemandAnalytics {
  periodDays: number;
  generatedAt: string;
  signalCounts: LiveTryOnSignalCounts;
  overallTryOnToCartRate: number;
  overallTryOnToCartRatePct: number;
  topTriedProducts: LiveDemandSignalEntry[];
  signals: LiveDemandSignalEntry[];
  highDemandLowStock: LiveDemandSignalEntry[];
  highDemandLowConversion: LiveDemandSignalEntry[];
  suppliers: LiveSupplierEntry[];
  summary: string;
  citations: GroundedCitation[];
  sourceMode: 'live-bff' | 'offline-fallback';
}

export interface EnrichedPurchaseOrderResult {
  poId: string;
  draftId: string;
  poNumber: string;
  modelVersion: 'NHAP_AI_V2';
  status: 'NHAP_AI';
  nguonTao: 'AI_COPILOT';
  createdSource: 'AI_COPILOT';
  createdByActorType: 'AI_COPILOT';
  requiresHumanApproval: true;
  supplierId: string;
  supplierName?: string;
  supplierSlaTier?: 'A' | 'B' | 'C' | 'D' | null;
  supplierOtifPct?: number | null;
  leadTimeDays?: number;
  pricingSource?: NhapAiV2PricingSource;
  appliedMoqTier?: NhapAiV2AppliedMoqTier | null;
  apBudgetChecked: boolean;
  apBalanceDueVnd?: number;
  costDataRedacted: boolean;
  warehouseCode: string;
  expectedDeliveryDate: string;
  totalQuantity: number;
  totalOrderedQty: number;
  estimatedCostVnd?: number;
  totalCostVnd?: number;
  items: Array<{
    skuId?: string;
    skuCode: string;
    productName?: string;
    quantity: number;
    orderedQty?: number;
    recommendedOrderQty?: number;
    cost_price?: number;
    unitCostVnd?: number;
    appliedUnitCostVnd?: number;
    weightedAvgCostVnd?: number;
    lastGrnUnitCostVnd?: number | null;
    lineCostVnd?: number;
    gmroi?: number;
    gmroiBand?: BiGmroiBand;
    capitalPriority?: boolean;
    ropUnits?: number;
    doiDays?: number | null;
    leadTimeDays?: number;
    strPct?: number;
    tryonCount7d?: number;
    modelStylingDemandCount?: number;
    tryonDemandCount?: number;
    tryonToCartRatePct?: number;
    tryonToOrderRatePct?: number;
    tryonVelocityMultiplier?: number;
    unmetDemandCount?: number;
    supplierSlaTier?: 'A' | 'B' | 'C' | 'D' | null;
    supplierOtifPct?: number | null;
    moq?: number;
    appliedMoqTier?: NhapAiV2AppliedMoqTier | null;
    pricingSource?: NhapAiV2PricingSource;
    apBudgetChecked?: boolean;
    apBalanceDueVnd?: number;
    rationaleVi?: string;
  }>;
  nhapAiV2Items: NhapAiV2ItemRecommendation[];
  rationale: string;
  approveEndpoint: string;
  actionEndpoint: string;
  createdAt: string;
  sourceMode: 'live-bff' | 'offline-fallback';
}

export interface EnrichedGarmentValidationResult {
  draftAssetId: string;
  productId: string;
  variantId: string | null;
  bucket: string;
  objectKey: string;
  isValid: boolean;
  qualityScore: number;
  detectedAspectRatio: string;
  hasTransparentBackground: boolean;
  suggestedGarmentCategory: 'UPPER_BODY' | 'LOWER_BODY' | 'DRESS' | 'OUTERWEAR';
  normalizedPreviewKey?: string;
  autoAttachAsTryOnGarment: false;
  attached: false;
  requiresHumanApproval: true;
  status: 'NHAP_AI';
  warnings: string[];
  citations: GroundedCitation[];
  sourceMode: 'live-bff' | 'offline-fallback';
}

export interface EnrichedRefundSizingAnalysis {
  periodDays: number;
  productId?: string;
  analyzedRmaCount: number;
  returnRatePct: number;
  dominantIssue: 'RUNS_SMALL' | 'RUNS_LARGE' | 'TRUE_TO_SIZE' | 'FABRIC_QUALITY' | 'MIXED';
  affectedSkus: Array<{
    productId: string;
    productName?: string;
    skuCode: string;
    exchangeCount: number;
    dominantReason: string;
  }>;
  bySupplierBatch: Array<{
    supplierBatchCode: string;
    productId?: string;
    totalRmas: number;
    defectCount: number;
  }>;
  fitDistribution: {
    totalVerifiedReviews: number;
    averageRating: number;
    runsSmallPct: number;
    trueToSizePct: number;
    runsLargePct: number;
  } | null;
  sanitizedUntrustedNotes: string[];
  promptInjectionDetected: boolean;
  matchedInjectionPatterns: string[];
  recommendations: string[];
  citations: GroundedCitation[];
  sourceMode: 'live-bff' | 'offline-fallback';
}

export interface EnrichedClearanceDraftResult {
  promotionId: string;
  code: string;
  name: string;
  type: 'CLEARANCE_ODD_SIZE';
  campaignType: 'CLEARANCE_ODD_SIZE';
  status: 'NHAP_AI';
  discountPercent: number;
  minMarginGuardPct: number;
  marginGuardRespected: boolean;
  totalCandidateSkus: number;
  totalClearanceUnits: number;
  candidates: ClearanceOddSizeCandidate[];
  summaryRationaleVi: string;
  costDataRedacted: boolean;
  targetSizes: string[];
  targetProductIds: string[];
  targetSkuCodes: string[];
  requiresHumanApproval: true;
  createdByActorType: 'AI_COPILOT';
  createdAt: string;
  sourceMode: 'live-bff' | 'offline-fallback';
}

export interface EnrichedInventoryHealthResult {
  periodDays: number;
  costDataRedacted: boolean;
  items: InventoryHealthCandidateInputRow[];
  belowRopCount: number;
  deadStockCandidateCount: number;
  rawSummary: Record<string, unknown> | null;
  generatedAt: string;
  sourceMode: 'live-bff' | 'offline-fallback';
}

const FLAGSHIP_PRODUCT_ID = 'abc8d089-785d-4562-89dc-e788ab683f30';
const FLAGSHIP_SIZE_M_SKU_CODE = 'AT-AOBLLI-C1-M';

const asArray = <T = Record<string, unknown>>(
  raw: unknown,
  nestedKeys: readonly string[] = ['items', 'data', 'rows'],
): T[] => extractArrayFromBffData(raw, nestedKeys) as unknown as T[];

function asNumber(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

const VALID_SIZE_SET = new Set<string>(Object.values(SizeCode));

export interface LiveStorefrontProductRecord extends Tier0CatalogItemSnapshot {
  thumbnailUrl: string | null;
  colorName: string | null;
  variantId: string | null;
  tryonGarmentCategory: string | null;
  description: string;
}

function normalizeFitType(
  raw: unknown,
): 'SLIM' | 'REGULAR' | 'RELAXED' | 'OVERSIZE' {
  const s = asString(raw, 'REGULAR').toUpperCase();
  if (s === 'SLIM' || s === 'RELAXED' || s === 'OVERSIZE') return s;
  return 'REGULAR';
}

function normalizeStretchLevel(
  raw: unknown,
): 'NONE' | 'LOW' | 'LIGHT' | 'MEDIUM' | 'HIGH' {
  const s = asString(raw, 'NONE').toUpperCase();
  if (s === 'LOW' || s === 'LIGHT' || s === 'MEDIUM' || s === 'HIGH') return s;
  return 'NONE';
}

export function parseLiveProductRow(
  raw: Record<string, unknown>,
): LiveStorefrontProductRecord | null {
  const clean = redactStorefrontPayload(raw);
  const productId = asString(clean.id ?? clean.productId);
  const slug = asString(clean.slug);
  const name = asString(clean.name);
  if (!productId || !slug || !name) {
    return null;
  }

  const variants = Array.isArray(clean.variants)
    ? (clean.variants as Array<Record<string, unknown>>)
    : [];
  const primaryVariant = variants[0];

  const inStockSizeSet = new Set<SizeCode>();
  let minSkuPrice = Number.POSITIVE_INFINITY;

  for (const v of variants) {
    const skus = Array.isArray(v.skus)
      ? (v.skus as Array<Record<string, unknown>>)
      : [];
    for (const s of skus) {
      const sizeRaw = asString(s.sizeCode ?? s.size).toUpperCase();
      const priceCandidate = asNumber(
        s.salePriceVnd ?? s.basePriceVnd ?? s.priceVnd,
        0,
      );
      if (priceCandidate > 0 && priceCandidate < minSkuPrice) {
        minSkuPrice = priceCandidate;
      }
      if (VALID_SIZE_SET.has(sizeRaw)) {
        const code = sizeRaw as SizeCode;
        const availableQty =
          s.availableQty !== undefined ? asNumber(s.availableQty, 0) : undefined;
        const isInStock =
          s.inStock !== undefined
            ? Boolean(s.inStock)
            : availableQty !== undefined
              ? availableQty > 0
              : true;
        if (isInStock) {
          inStockSizeSet.add(code);
        }
      }
    }
  }

  if (inStockSizeSet.size === 0 && Array.isArray(clean.inStockSizes)) {
    for (const sz of clean.inStockSizes) {
      const s = asString(sz).toUpperCase();
      if (VALID_SIZE_SET.has(s)) {
        inStockSizeSet.add(s as SizeCode);
      }
    }
  }
  // Never fabricate in-stock sizes from allSizeSet or hardcoded ['S', 'M', 'L'] when sold out.
  const finalSizes = Array.from(inStockSizeSet);

  const minPriceVnd =
    asNumber(clean.minPriceVnd ?? clean.priceVnd, 0) ||
    (Number.isFinite(minSkuPrice) ? minSkuPrice : 1_890_000);

  const lookbookMainUrl =
    asString(
      primaryVariant?.lookbookMainUrl ??
        clean.lookbookMainUrl ??
        primaryVariant?.tryonFlatPreviewUrl ??
        clean.tryonFlatAssetUrl,
    ) || null;
  const thumbnailUrl =
    lookbookMainUrl ??
    (asString(primaryVariant?.tryonFlatPreviewUrl ?? clean.tryonFlatAssetUrl) ||
      null);

  const occasionSlugs = Array.isArray(clean.occasionSlugs)
    ? clean.occasionSlugs.map((s) => String(s)).filter(Boolean)
    : [];
  const seasonSlugs = Array.isArray(clean.seasonSlugs)
    ? clean.seasonSlugs.map((s) => String(s)).filter(Boolean)
    : [];

  return {
    productId,
    slug,
    name,
    categorySlug: asString(clean.categorySlug, 'atelier-collection'),
    fabricComposition: asString(
      clean.fabricComposition ?? clean.fabric,
      'Lụa tơ tằm & Linen cao cấp TryVibe',
    ),
    stretchLevel: normalizeStretchLevel(clean.stretchLevel),
    fitType: normalizeFitType(clean.fitType),
    minPriceVnd,
    inStockSizes: finalSizes,
    isTryonEnabled:
      clean.isTryonEnabled !== undefined ? Boolean(clean.isTryonEnabled) : true,
    occasionSlugs,
    seasonSlugs,
    lookbookMainUrl,
    thumbnailUrl,
    colorName: asString(primaryVariant?.colorName) || null,
    variantId: asString(primaryVariant?.id) || null,
    tryonGarmentCategory: asString(clean.tryonGarmentCategory) || null,
    description: asString(clean.description, ''),
    fitStats:
      clean.fitStats && typeof clean.fitStats === 'object'
        ? (clean.fitStats as ProductFitStatsDto)
        : null,
  };
}

function inferSizeFromSkuCode(skuCode: string): string {
  const parts = skuCode.split('-');
  const last = parts[parts.length - 1]?.toUpperCase();
  if (last && ['XS', 'S', 'M', 'L', 'XL', 'XXL', 'FREESIZE'].includes(last)) {
    return last;
  }
  return 'M';
}

function recommendSizeFromBody(heightCm?: number, weightKg?: number): string {
  if (!heightCm && !weightKg) {
    return 'M';
  }
  const w = weightKg ?? 54;
  if (w < 46) return 'XS';
  if (w <= 51) return 'S';
  if (w <= 57) return 'M';
  if (w <= 64) return 'L';
  return 'XL';
}

function mapErrorCode(rawCode: string | undefined, status: number): ErrorCode {
  if (rawCode && (Object.values(ErrorCode) as string[]).includes(rawCode)) {
    return rawCode as ErrorCode;
  }
  if (status === 403) return ErrorCode.FORBIDDEN;
  if (status === 401) return ErrorCode.UNAUTHORIZED;
  if (status === 404) return ErrorCode.NOT_FOUND;
  if (status === 409) return ErrorCode.CONFLICT;
  return ErrorCode.INTERNAL_ERROR;
}

function throwIfAuthOrClientError(res: {
  ok: boolean;
  status: number;
  errorCode?: string;
  errorMessage?: string;
  errorDetails?: Record<string, unknown>;
  offlineFallback: boolean;
}): void {
  if (res.ok || res.offlineFallback) {
    return;
  }
  if (res.status === 401 || res.status === 403) {
    throw new BffHttpError(
      res.status,
      mapErrorCode(res.errorCode, res.status),
      res.errorMessage ?? `BFF denied request with HTTP ${res.status}`,
      res.errorDetails,
    );
  }
}

export interface EnrichedVerifiedSizeResult extends CalculateVerifiedSizeOutput {
  fitZones?: Array<{
    zone: string;
    labelVi: string;
    status: string;
    statusVi: string;
    easeCm: number;
  }>;
  recommendedProducts?: StorefrontRecommendedProduct[];
  sourceMode: 'live-bff' | 'offline-fallback';
}

export interface LiveToolExecutors {
  validateGarmentImage: (
    input: {
      productId: string;
      variantId?: string;
      bucket: 'atelier-public' | 'atelier-garments';
      objectKey: string;
      targetUsage?: 'TRYON_GARMENT' | 'RACK_3D' | 'OUTFIT_STUDIO';
      operatorNote?: string;
    },
  ) => Promise<EnrichedGarmentValidationResult>;
  getTryOnDemandAnalytics: (
    input: { periodDays?: number; categorySlug?: string; limit?: number },
    callerRoles: readonly Role[],
  ) => Promise<EnrichedDemandAnalytics>;
  getInventoryHealth: (
    input: {
      warehouseCode?: string;
      skuId?: string;
      belowRopOnly?: boolean;
      deadStockOnly?: boolean;
      periodDays?: number;
    },
    callerRoles: readonly Role[],
  ) => Promise<EnrichedInventoryHealthResult>;
  suggestNhapAiFromTryOnDemand: (
    input: Partial<SuggestNhapAiFromTryOnDemandInput>,
    callerRoles: readonly Role[],
  ) => Promise<SuggestNhapAiFromTryOnDemandOutput>;
  createPurchaseOrderDraft: (
    input: {
      supplierId?: string;
      warehouseCode?: string;
      expectedDeliveryDate?: string;
      rationale: string;
      targetCoverDays?: number;
      items: Array<{
        skuId?: string;
        skuCode: string;
        productName?: string;
        quantity?: number;
        useQuantitativeQty?: boolean;
        unitCostVnd?: number;
        requestedUnitCostVnd?: number;
      }>;
    },
    callerRoles: readonly Role[],
  ) => Promise<EnrichedPurchaseOrderResult>;
  findSkuByProductName: (message: string) => Promise<{
    item: { skuId: string; skuCode: string; productName: string } | null;
    matchedName: string;
    suggestions: string[];
  }>;
  analyzeRefundAndSizing: (
    input: {
      productId?: string;
      periodDays?: number;
      includeCustomerNotes?: boolean;
      customerNotes?: string[];
    },
    callerRoles: readonly Role[],
  ) => Promise<EnrichedRefundSizingAnalysis>;
  createClearanceCampaignDraft: (
    input: {
      code?: string;
      name?: string;
      discountPercent?: number;
      minMarginGuardPct?: number;
      targetProductIds?: string[];
      targetSkuCodes?: string[];
      rationale?: string;
    },
    callerRoles?: readonly Role[],
  ) => Promise<EnrichedClearanceDraftResult>;
  calculateVerifiedSize: (
    input: CalculateVerifiedSizeInput,
  ) => Promise<EnrichedVerifiedSizeResult>;
  listLiveStorefrontCatalog: () => Promise<{
    items: readonly Tier0CatalogItemSnapshot[];
    sourceMode: 'live-bff' | 'offline-fallback';
  }>;
  searchCatalogAndSizeGuide: (
    input: SearchCatalogAndSizeGuideInput,
  ) => Promise<EnrichedStorefrontCatalogSearchResult>;
  searchInStockOutfits: (
    input: SearchInStockOutfitsInput,
  ) => Promise<EnrichedInStockOutfitsResult>;
  getOutfitCompatibilityAdvice: (
    input: GetOutfitCompatibilityAdviceInput,
  ) => Promise<EnrichedOutfitCompatibilityResult>;
  getCustomerOrdersAndRmaStatus: (
    input: GetCustomerOrdersRmaInput,
    caller: { userId: string; bearerToken: string; roles: readonly Role[] },
  ) => Promise<EnrichedCustomerOrdersRmaResult>;
  evaluateCustomerSizeExchange: (
    input: EvaluateSizeExchangeRequest,
    caller: { userId: string; bearerToken: string; roles: readonly Role[] },
  ) => Promise<EnrichedEvaluateSizeExchangeResult>;
  reconcileOrderPaymentStatus: (
    input: ReconcileOrderPaymentInput,
    caller: {
      userId: string;
      bearerToken: string;
      roles: readonly Role[];
      guestSessionId?: string;
      guestOrderToken?: string;
      verifiedOrderCode?: string;
    },
  ) => Promise<EnrichedOrderPaymentReconciliationResult>;
  adminBiHitl?: AdminBiHitlService;
}

export function createLiveToolExecutors(
  bffClient: BffPassThroughClient,
  ragService: CopilotRagService,
  config: McpCopilotConfig,
): LiveToolExecutors {
  const adminBiHitl = new AdminBiHitlService(bffClient, ragService);
  const validateGarmentImage: LiveToolExecutors['validateGarmentImage'] = async (
    input,
  ) => {
    const bffRes = await bffClient.postJson<Record<string, unknown>>(
      '/api/v1/admin/media/validate-garment',
      {
        productId: input.productId,
        variantId: input.variantId,
        bucket: input.bucket,
        objectKey: input.objectKey,
        targetUsage: input.targetUsage ?? 'TRYON_GARMENT',
        operatorNote: input.operatorNote ? maskPii(input.operatorNote) : undefined,
      },
    );

    throwIfAuthOrClientError(bffRes);

    const citations = await ragService.resolveCitations(
      'SOP kiểm định ảnh 3:4 flat-lay thử đồ AI NHAP_AI',
      {
        sourceId: 'rag_doc_10_dual_media_sop',
        title: 'SOP kiểm định ảnh kép 2:3 Alpha & 3:4 Flat-lay (Thử đồ AI)',
        snippet:
          'Mọi ảnh qua AI xử lý đều giữ trạng thái NHAP_AI và autoAttachAsTryOnGarment = false chờ nhân sự phê duyệt.',
        score: 0.032,
      },
    );

    const hasWebp = input.objectKey.toLowerCase().endsWith('.webp');
    const isGarmentBucket = input.bucket === 'atelier-garments';
    const bffData = bffRes.ok && bffRes.data ? bffRes.data : null;

    const rawWarnings = Array.isArray(bffData?.warnings)
      ? bffData.warnings.map((w) => String(w))
      : [
          ...(!hasWebp
            ? ['Khuyến nghị chuyển đổi sang định dạng WebP nền trong suốt 768×1024 (3:4).']
            : []),
          ...(!isGarmentBucket
            ? ['Ảnh chưa nằm trong bucket atelier-garments chuyên dụng.']
            : []),
        ];

    const categoryCandidate = asString(bffData?.suggestedGarmentCategory, 'UPPER_BODY');
    const suggestedGarmentCategory: 'UPPER_BODY' | 'LOWER_BODY' | 'DRESS' | 'OUTERWEAR' =
      categoryCandidate === 'LOWER_BODY' ||
      categoryCandidate === 'DRESS' ||
      categoryCandidate === 'OUTERWEAR'
        ? categoryCandidate
        : 'UPPER_BODY';

    const enforced = enforceHumanInTheLoop({
      draftAssetId: asString(
        bffData?.draftAssetId,
        `draft_garment_${randomUUID().slice(0, 8)}`,
      ),
      productId: asString(bffData?.productId, input.productId),
      isValid: bffData?.isValid !== undefined ? Boolean(bffData.isValid) : true,
      qualityScore: asNumber(bffData?.qualityScore, hasWebp && isGarmentBucket ? 94 : 86),
      detectedAspectRatio: asString(bffData?.detectedAspectRatio, '3:4'),
      hasTransparentBackground:
        bffData?.hasTransparentBackground !== undefined
          ? Boolean(bffData.hasTransparentBackground)
          : hasWebp,
      suggestedGarmentCategory,
      normalizedPreviewKey: asString(
        bffData?.normalizedPreviewKey,
        `atelier-garments/normalized/${input.productId}/preview-768x1024.webp`,
      ),
      autoAttachAsTryOnGarment: false as const,
      requiresHumanApproval: true as const,
      status: 'NHAP_AI' as const,
      warnings: rawWarnings,
    });

    return {
      draftAssetId: enforced.draftAssetId,
      productId: enforced.productId,
      variantId: input.variantId ?? null,
      bucket: input.bucket,
      objectKey: input.objectKey,
      isValid: enforced.isValid,
      qualityScore: enforced.qualityScore,
      detectedAspectRatio: enforced.detectedAspectRatio,
      hasTransparentBackground: enforced.hasTransparentBackground,
      suggestedGarmentCategory: enforced.suggestedGarmentCategory,
      normalizedPreviewKey: enforced.normalizedPreviewKey,
      autoAttachAsTryOnGarment: false,
      attached: false,
      requiresHumanApproval: true,
      status: 'NHAP_AI',
      warnings: enforced.warnings,
      citations,
      sourceMode: bffRes.ok ? 'live-bff' : 'offline-fallback',
    };
  };

  const getTryOnDemandAnalytics: LiveToolExecutors['getTryOnDemandAnalytics'] = async (
    input,
    callerRoles,
  ) => {
    const periodDays = input.periodDays ?? 14;
    const limit = input.limit ?? 10;

    const [demandRes, stockRes, suppliersRes, productsRes, nhapInputsRes] = await Promise.all([
      bffClient.getJson<Record<string, unknown>>(
        `/api/v1/admin/tryon/demand-summary?periodDays=${encodeURIComponent(String(periodDays))}&limit=${encodeURIComponent(String(limit))}`,
        undefined,
        4_000,
      ),
      bffClient.getJson<unknown>('/api/v1/admin/inventory/stock-levels', undefined, 4_000),
      bffClient.getJson<unknown>('/api/v1/admin/procurement/suppliers', undefined, 4_000),
      bffClient
        .getJson<unknown>('/api/v1/admin/products?pageSize=100', undefined, 4_000)
        .catch(() => null),
      bffClient
        .getJson<unknown>('/api/v1/admin/bi/nhap-ai-inputs', undefined, 4_000)
        .catch(() => null),
    ]);

    throwIfAuthOrClientError(demandRes);

    const DEFAULT_RECEIVING_WAREHOUSE = 'CENTRAL_WH';
    const nhapRows: NhapAiV2SkuInputRow[] =
      nhapInputsRes?.ok && nhapInputsRes.data
        ? parseNhapAiInputsResponse(nhapInputsRes.data)
        : [];
    const nhapBySkuId = new Map<string, NhapAiV2SkuInputRow>();
    const nhapBySkuCode = new Map<string, NhapAiV2SkuInputRow>();
    for (const nr of warehouseLast(nhapRows, DEFAULT_RECEIVING_WAREHOUSE)) {
      if (nr.skuId) nhapBySkuId.set(nr.skuId, nr);
      if (nr.skuCode) nhapBySkuCode.set(nr.skuCode.toUpperCase(), nr);
    }

    const demandRows = asArray<Record<string, unknown>>(demandRes.data, [
      'items',
      'signals',
      'data',
    ]);
    const supplierRows = suppliersRes.ok
      ? asArray<Record<string, unknown>>(suppliersRes.data, ['items', 'suppliers', 'data'])
      : [];
    const productRows = productsRes?.ok
      ? asArray<Record<string, unknown>>(productsRes.data, ['items', 'products', 'data'])
      : [];

    const {
      bySkuCode: catalogBySkuCode,
      bySkuId: catalogBySkuId,
      byProductId: catalogByProductId,
    } = buildCatalogSkuLookupMaps(productRows);

    const suppliers: LiveSupplierEntry[] = supplierRows
      .filter((s) => Boolean(s.id))
      .map((s) => ({
        id: String(s.id),
        code: asString(s.code, 'SUP-A'),
        name: asString(s.name, 'Nhà cung cấp Atelier'),
        contactEmail: asString(s.contactEmail ?? s.contact_email) || undefined,
        leadTimeDays: asNumber(s.leadTimeDays ?? s.lead_time_days, 5),
        defectRatePct: asNumber(s.defectRatePct ?? s.defect_rate_pct, 1.2),
        status: asString(s.status, 'ACTIVE'),
      }));

    const { bySkuId: stockBySkuId, bySkuCode: stockBySkuCode } = stockRes.ok
      ? buildStockLookupMaps(stockRes.data, DEFAULT_RECEIVING_WAREHOUSE)
      : {
          bySkuId: new Map<string, Record<string, unknown>>(),
          bySkuCode: new Map<string, Record<string, unknown>>(),
        };

    const canSeeCost = canRolesReadCostFields(
      callerRoles,
      bffClient.getCurrentCallerPermissions?.(),
    );
    const mergedSignals: LiveDemandSignalEntry[] = [];
    const seenSkuCodes = new Set<string>();

    for (const d of demandRows) {
      const skuId = asString(d.skuId ?? d.sku_id);
      const rawSkuCode = asString(d.skuCode ?? d.sku_code);
      const matchedStock =
        (skuId ? stockBySkuId.get(skuId) : undefined) ??
        (rawSkuCode ? stockBySkuCode.get(rawSkuCode.toUpperCase()) : undefined);

      const skuCode =
        rawSkuCode || asString(matchedStock?.skuCode ?? matchedStock?.sku_code);
      if (!skuCode) continue;
      const productId =
        asString(d.productId ?? d.product_id) ||
        asString(matchedStock?.productId ?? matchedStock?.product_id) ||
        FLAGSHIP_PRODUCT_ID;
      const size =
        asString(d.size ?? d.sizeCode ?? d.size_code) ||
        asString(matchedStock?.sizeCode ?? matchedStock?.size) ||
        inferSizeFromSkuCode(skuCode);
      const catalogMatch =
        (skuId ? catalogBySkuId.get(skuId) : undefined) ??
        (skuCode ? catalogBySkuCode.get(skuCode.toUpperCase()) : undefined);
      const catalogProductFallback = productId
        ? catalogByProductId.get(productId)
        : undefined;
      const productName =
        asString(d.productName ?? d.product_name) ||
        catalogMatch?.productName ||
        catalogProductFallback?.productName ||
        asString(matchedStock?.productName ?? matchedStock?.product_name) ||
        (productId === FLAGSHIP_PRODUCT_ID
          ? 'Áo Blazer Linen Dáng Suông'
          : `Sản phẩm ${skuCode}`);
      const colorName =
        asString(d.colorName ?? d.color_name) ||
        catalogMatch?.colorName ||
        catalogProductFallback?.colorName ||
        undefined;
      const colorHex =
        asString(d.colorHex ?? d.color_hex) ||
        catalogMatch?.colorHex ||
        catalogProductFallback?.colorHex ||
        undefined;

      const tryOnSessions = asNumber(d.tryOnSessions ?? d.try_on_sessions, 0);
      const addToCartCount = asNumber(d.addToCartCount ?? d.add_to_cart_count, 0);
      const purchaseCount = asNumber(d.purchaseCount ?? d.purchase_count, 0);
      const tryOnToCartRatePct =
        d.tryOnToCartRatePct !== undefined
          ? asNumber(d.tryOnToCartRatePct, 0)
          : tryOnSessions > 0
            ? Number(((addToCartCount / tryOnSessions) * 100).toFixed(2))
            : 0;
      const tryOnToCartRate = Number((tryOnToCartRatePct / 100).toFixed(4));
      const nhapMatch =
        (skuId ? nhapBySkuId.get(skuId) : undefined) ??
        nhapBySkuCode.get(skuCode.toUpperCase());
      const currentAvailableQty =
        nhapMatch?.availableQty ??
        asNumber(matchedStock?.availableQty ?? matchedStock?.available_qty, 0);
      const safetyThreshold = matchedStock
        ? asNumber(matchedStock.safetyThreshold ?? matchedStock.safety_threshold, 10)
        : 10;

      const stockoutRisk: 'LOW' | 'MEDIUM' | 'HIGH' =
        currentAvailableQty <= safetyThreshold && tryOnToCartRatePct >= 15
          ? 'HIGH'
          : currentAvailableQty <= safetyThreshold || (currentAvailableQty <= 12 && tryOnSessions >= 10)
            ? 'MEDIUM'
            : 'LOW';

      const rawCost = matchedStock?.costPriceVnd ?? matchedStock?.unitCostVnd ?? matchedStock?.cost_price;
      const modelStylingDemandCount = asNumber(
        d.modelStylingDemandCount ??
          d.model_styling_demand_count ??
          nhapMatch?.modelStylingDemandCount,
        0,
      );
      const tryonCount7d = asNumber(
        d.tryonCount7d ?? d.tryon_count_7d ?? nhapMatch?.tryonCount7d,
        tryOnSessions,
      );
      const tryonDemandCount = Math.max(tryOnSessions, tryonCount7d) + modelStylingDemandCount;
      const stockoutRiskWithModelStyling: 'LOW' | 'MEDIUM' | 'HIGH' =
        stockoutRisk === 'HIGH' ||
        (currentAvailableQty <= safetyThreshold && modelStylingDemandCount >= 5)
          ? 'HIGH'
          : stockoutRisk === 'MEDIUM' ||
              (currentAvailableQty <= 12 && (tryonDemandCount >= 10 || modelStylingDemandCount >= 3))
            ? 'MEDIUM'
            : 'LOW';
      const tryonToOrderRatePct =
        d.tryonToOrderRatePct !== undefined
          ? asNumber(d.tryonToOrderRatePct, 0)
          : tryOnSessions > 0
            ? Number(((purchaseCount / tryOnSessions) * 100).toFixed(2))
            : 0;
      const unmetDemandCount = asNumber(
        d.unmetDemandCount ?? d.unmet_demand_count ?? nhapMatch?.unmetDemandCount,
        0,
      );
      const computedMult = computeTryOnVelocityMultiplier({
        tryonCount7d,
        modelStylingDemandCount,
        tryonToCartRatePct: tryOnToCartRatePct,
        tryonToOrderRatePct,
        unmetDemandCount,
      });
      const tryonVelocityMultiplier =
        d.tryonVelocityMultiplier !== undefined
          ? modelStylingDemandCount > 0
            ? Math.max(asNumber(d.tryonVelocityMultiplier, 1), computedMult)
            : asNumber(d.tryonVelocityMultiplier, 1)
          : computedMult;
      const preferredSup = nhapMatch?.suppliers[0];

      const entry: LiveDemandSignalEntry = {
        productId,
        productName,
        ...(colorName ? { colorName } : {}),
        ...(colorHex ? { colorHex } : {}),
        skuId: skuId || asString(matchedStock?.skuId ?? matchedStock?.sku_id),
        skuCode,
        size,
        tryOnSessions,
        tryonCount7d,
        modelStylingDemandCount,
        tryonDemandCount,
        addToCartCount,
        purchaseCount,
        currentAvailableQty,
        safetyThreshold,
        tryOnToCartRate,
        tryOnToCartRatePct,
        tryonToOrderRatePct,
        tryonVelocityMultiplier,
        unmetDemandCount,
        ...(nhapMatch?.ropUnits !== undefined ? { ropUnits: nhapMatch.ropUnits } : {}),
        ...(nhapMatch ? { doiDays: nhapMatch.doiDays, strPct: nhapMatch.strPct, gmroiBand: nhapMatch.gmroiBand, leadTimeDays: nhapMatch.leadTimeDays } : {}),
        ...(nhapMatch?.capitalPriority !== undefined ? { capitalPriority: nhapMatch.capitalPriority } : {}),
        ...(preferredSup ? { moq: preferredSup.moq, supplierSlaTier: preferredSup.slaTier ?? null, supplierOtifPct: preferredSup.onTimeInFullPct ?? null } : {}),
        ...(canSeeCost && nhapMatch?.gmroi !== undefined ? { gmroi: nhapMatch.gmroi } : {}),
        ...(canSeeCost && nhapMatch?.weightedAvgCostVnd !== undefined ? { weightedAvgCostVnd: nhapMatch.weightedAvgCostVnd } : {}),
        stockoutRisk: stockoutRiskWithModelStyling,
        ...(canSeeCost && rawCost !== undefined ? { cost_price: asNumber(rawCost) } : {}),
      };

      mergedSignals.push(entry);
      seenSkuCodes.add(skuCode.toUpperCase());
    }

    // Supplement with live low-stock SKUs from inventory if not already present in demand summary
    for (const row of stockBySkuCode.values()) {
      const skuCode = asString(row.skuCode ?? row.sku_code);
      if (!skuCode || seenSkuCodes.has(skuCode.toUpperCase())) {
        continue;
      }
      const avail =
        nhapBySkuCode.get(skuCode.toUpperCase())?.availableQty ??
        asNumber(row.availableQty ?? row.available_qty, 0);
      const threshold = asNumber(row.safetyThreshold ?? row.safety_threshold, 10);
      if (avail <= threshold) {
        const rawCost = row.costPriceVnd ?? row.unitCostVnd ?? row.cost_price;
        const catalogInfo = catalogBySkuCode.get(skuCode.toUpperCase());
        mergedSignals.push({
          productId:
            catalogInfo?.productId ||
            asString(row.productId ?? row.product_id, FLAGSHIP_PRODUCT_ID),
          productName:
            catalogInfo?.productName ||
            asString(row.productName ?? row.product_name, `SKU ${skuCode}`),
          ...(catalogInfo?.colorName ? { colorName: catalogInfo.colorName } : {}),
          ...(catalogInfo?.colorHex ? { colorHex: catalogInfo.colorHex } : {}),
          skuId: asString(row.skuId ?? row.sku_id),
          skuCode,
          size: asString(row.sizeCode ?? row.size, inferSizeFromSkuCode(skuCode)),
          tryOnSessions: 0,
          addToCartCount: 0,
          purchaseCount: 0,
          currentAvailableQty: avail,
          safetyThreshold: threshold,
          tryOnToCartRate: 0,
          tryOnToCartRatePct: 0,
          stockoutRisk: avail <= 5 ? 'HIGH' : 'MEDIUM',
          ...(canSeeCost && rawCost !== undefined ? { cost_price: asNumber(rawCost) } : {}),
        });
        seenSkuCodes.add(skuCode.toUpperCase());
      }
    }

    const finalSignals = mergedSignals.slice(0, Math.max(limit, 10));

    const rawCountsObj =
      demandRes.data?.signalCounts &&
      typeof demandRes.data.signalCounts === 'object' &&
      !Array.isArray(demandRes.data.signalCounts)
        ? (demandRes.data.signalCounts as Record<string, unknown>)
        : null;
    const sumTryOns = finalSignals.reduce((s, e) => s + e.tryOnSessions, 0);
    const sumAtc = finalSignals.reduce((s, e) => s + e.addToCartCount, 0);
    const sumPurchases = finalSignals.reduce((s, e) => s + e.purchaseCount, 0);
    const signalCounts: LiveTryOnSignalCounts = {
      MO_PHONG_THU: asNumber(rawCountsObj?.MO_PHONG_THU, sumTryOns),
      THU_THANH_CONG: asNumber(rawCountsObj?.THU_THANH_CONG, sumTryOns),
      THEM_GIO_SAU_THU: asNumber(rawCountsObj?.THEM_GIO_SAU_THU, sumAtc),
      MUA_SAU_THU: asNumber(rawCountsObj?.MUA_SAU_THU, sumPurchases),
    };
    const overallTryOnToCartRatePct =
      signalCounts.THU_THANH_CONG > 0
        ? Number(((signalCounts.THEM_GIO_SAU_THU / signalCounts.THU_THANH_CONG) * 100).toFixed(2))
        : 0;
    const overallTryOnToCartRate = Number((overallTryOnToCartRatePct / 100).toFixed(4));
    const topTriedProducts = [...finalSignals]
      .sort(
        (a, b) =>
          (b.tryonDemandCount ?? b.tryOnSessions) - (a.tryonDemandCount ?? a.tryOnSessions),
      )
      .slice(0, 5);

    const highDemandLowStock = finalSignals.filter(
      (s) =>
        (s.tryOnSessions > 0 || (s.modelStylingDemandCount ?? 0) >= 3) &&
        s.currentAvailableQty <= s.safetyThreshold &&
        (s.stockoutRisk === 'HIGH' ||
          s.tryOnToCartRatePct >= 15 ||
          (s.modelStylingDemandCount ?? 0) >= 3 ||
          s.currentAvailableQty <= 5),
    );
    const highDemandLowConversion = finalSignals.filter(
      (s) => s.tryOnSessions >= 10 && s.tryOnToCartRatePct < 15,
    );

    const citations = await ragService.resolveCitations(
      'quy trình thu mua nội bộ đơn nhập hàng NHAP_AI tín hiệu thử đồ AI',
      {
        sourceId: 'rag_doc_11_supplier_nhap_ai_sop',
        title: 'Quy trình Thu mua Nội bộ PO/GRN & Đề xuất Nhập hàng AI HITL 2FA',
        snippet:
          'Mọi đề xuất đơn nhập hàng do AI Copilot khởi tạo luôn bị khóa ở trạng thái NHAP_AI chờ Quản lý kho duyệt kèm 2FA.',
        score: 0.031,
      },
    );

    const result: EnrichedDemandAnalytics = {
      periodDays,
      generatedAt: new Date().toISOString(),
      signalCounts,
      overallTryOnToCartRate,
      overallTryOnToCartRatePct,
      topTriedProducts,
      signals: finalSignals,
      highDemandLowStock,
      highDemandLowConversion,
      suppliers:
        suppliers.length > 0
          ? suppliers
          : [
              {
                id: config.defaultSupplierId,
                code: 'SUP-A-SILK',
                name: 'Xưởng Lụa & Linen Bảo Lộc (Supplier A)',
                leadTimeDays: 5,
                defectRatePct: 1.2,
                status: 'ACTIVE',
              },
            ],
      summary: `Phân tích ${periodDays} ngày gần nhất (MO_PHONG_THU=${signalCounts.MO_PHONG_THU}, THU_THANH_CONG=${signalCounts.THU_THANH_CONG}, THEM_GIO_SAU_THU=${signalCounts.THEM_GIO_SAU_THU}, tryOnToCartRate=${overallTryOnToCartRatePct}%): phát hiện ${highDemandLowStock.length} SKU "Thử nhiều nhưng sắp cháy hàng" và ${highDemandLowConversion.length} SKU "Thử nhiều nhưng ít mua".`,
      citations,
      sourceMode: demandRes.ok ? 'live-bff' : 'offline-fallback',
    };

    return redactRestrictedFields(
      result,
      callerRoles,
      bffClient.getCurrentCallerPermissions?.(),
    );
  };

  type CatalogRow = Record<string, unknown>;

  const listCatalogProducts = async (): Promise<CatalogRow[]> => {
    const products: CatalogRow[] = [];
    for (let page = 1, full = true; full; page += 1) {
      const res = await bffClient.getJson<unknown>(
        `/api/v1/admin/products?pageSize=100&page=${page}`,
        undefined,
        4_000,
      );
      throwIfAuthOrClientError(res);
      if (!res.ok) {
        throw new BffHttpError(
          422,
          ErrorCode.VALIDATION_ERROR,
          'Danh mục sản phẩm chưa trả lời. Hãy thử lại sau ít phút.',
        );
      }
      const rows = asArray<CatalogRow>(res.data, ['items', 'products', 'data']);
      products.push(...rows);
      full = rows.length === 100;
    }
    return products;
  };

  const toCatalogSku = (product: CatalogRow, variant: CatalogRow, sku: CatalogRow) => ({
    skuId: asString(sku.id),
    skuCode: asString(sku.skuCode),
    productName: `${asString(product.name)} (${asString(variant.colorName)} · Size ${asString(sku.sizeCode)})`,
  });

  const findSkuByProductName: LiveToolExecutors['findSkuByProductName'] = async (message) => {
    const fold = (value: unknown) =>
      foldViSearch(asString(value)).split(/[\s-]+/).filter(Boolean).join(' ');
    const text = ` ${fold(message)} `;
    const has = (phrase: string) => phrase !== '' && text.includes(` ${phrase} `);
    const named = (rows: CatalogRow[], key: string) => {
      const found = rows.filter((row) => has(fold(row[key])));
      return found.filter(
        (row) =>
          !found.some(
            (other) =>
              fold(other[key]) !== fold(row[key]) &&
              ` ${fold(other[key])} `.includes(` ${fold(row[key])} `),
          ),
      );
    };
    const list = (rows: CatalogRow[], key: string) =>
      rows.map((row) => asString(row[key])).join(', ');
    const ask = (question: string) =>
      new BffHttpError(422, ErrorCode.VALIDATION_ERROR, question);

    const products = await listCatalogProducts();
    const hits = named(products, 'name');
    const product = hits[0];
    if (!product) {
      const closeness = (row: CatalogRow) => {
        const words = fold(row.name).split(' ');
        return words.filter((word, i) => i > 0 && has(`${words[i - 1]} ${word}`)).length;
      };
      const suggestions = products
        .filter((row) => closeness(row) > 0)
        .sort((a, b) => closeness(b) - closeness(a))
        .slice(0, 3)
        .map((row) => asString(row.name));
      return { item: null, matchedName: '', suggestions };
    }
    const name = asString(product.name);
    if (hits.length > 1) {
      throw ask(
        `Mỗi lần mình lập nháp cho một sản phẩm, câu này có: ${list(hits, 'name')}. Hãy gửi từng sản phẩm một.`,
      );
    }

    const variants = asArray<CatalogRow>(product.variants);
    const colors = variants.length === 1 ? variants : named(variants, 'colorName');
    const variant = colors[0];
    if (!variant || colors.length > 1) {
      throw ask(
        `${name} có các màu: ${list(variants, 'colorName')}. Hãy gửi lại cả câu và ghi rõ một màu.`,
      );
    }

    const skus = asArray<CatalogRow>(variant.skus);
    const codes = skus.map((row) => fold(row.sizeCode));
    const askedSizes = Array.from(
      text.matchAll(
        new RegExp(` (?:size|co)((?: (?:size|co|va|${codes.join('|')}))+)(?= )`, 'g'),
      ),
      (match) => match[1]!.split(' '),
    ).flat();
    const sizes =
      skus.length === 1 ? skus : skus.filter((_, i) => askedSizes.includes(codes[i]!));
    const sku = sizes[0];
    if (!sku || sizes.length > 1) {
      throw ask(
        `${name} có các size: ${list(skus, 'sizeCode')}. Hãy gửi lại cả câu và ghi rõ một size.`,
      );
    }
    return {
      item: toCatalogSku(product, variant, sku),
      matchedName: name,
      suggestions: [],
    };
  };

  const getInventoryHealth: LiveToolExecutors['getInventoryHealth'] = async (
    input,
    callerRoles,
  ) => {
    const canSeeCost = canRolesReadCostFields(
      callerRoles,
      bffClient.getCurrentCallerPermissions?.(),
    );
    const params = new URLSearchParams();
    if (input.warehouseCode) params.set('warehouseCode', input.warehouseCode);
    if (input.skuId) params.set('skuId', input.skuId);
    if (input.belowRopOnly) params.set('belowRopOnly', 'true');
    if (input.deadStockOnly) params.set('deadStockOnly', 'true');
    if (input.periodDays) params.set('periodDays', String(input.periodDays));
    const qs = params.toString();

    const healthRes = await bffClient.getJson<Record<string, unknown>>(
      `/api/v1/admin/bi/inventory-health${qs ? `?${qs}` : ''}`,
    );
    throwIfAuthOrClientError(healthRes);

    const items =
      healthRes.ok && healthRes.data ? parseInventoryHealthResponse(healthRes.data) : [];
    const summaryObj =
      healthRes.ok &&
      healthRes.data &&
      typeof healthRes.data === 'object' &&
      healthRes.data.summary &&
      typeof healthRes.data.summary === 'object'
        ? (healthRes.data.summary as Record<string, unknown>)
        : null;

    const belowRopCount = asNumber(
      summaryObj?.belowRopCount,
      items.filter((i) => i.doiDays !== null && i.doiDays <= 7).length,
    );
    const deadStockCandidateCount = asNumber(
      summaryObj?.deadStockCandidateCount,
      items.filter((i) => i.deadStockClearanceCandidate).length,
    );

    const result: EnrichedInventoryHealthResult = {
      periodDays: asNumber(healthRes.data?.periodDays, input.periodDays ?? 30),
      costDataRedacted: !canSeeCost,
      items,
      belowRopCount,
      deadStockCandidateCount,
      rawSummary: summaryObj,
      generatedAt: asString(healthRes.data?.generatedAt, new Date().toISOString()),
      sourceMode: healthRes.ok ? 'live-bff' : 'offline-fallback',
    };

    return redactRestrictedFields(
      result,
      callerRoles,
      bffClient.getCurrentCallerPermissions?.(),
    );
  };

  const createPurchaseOrderDraft: LiveToolExecutors['createPurchaseOrderDraft'] = async (
    input,
    callerRoles,
  ) => {
    const canSeeCost = canRolesReadCostFields(
      callerRoles,
      bffClient.getCurrentCallerPermissions?.(),
    );
    const warehouseCode = input.warehouseCode || 'CENTRAL_WH';

    const explicitSupplierId = input.supplierId?.trim() || '';
    const requestedSkuCodes = input.items
      .map((item) => item.skuCode.trim())
      .filter((code) => code.length > 0);
    const nhapInputsPath =
      requestedSkuCodes.length > 0
        ? `/api/v1/admin/bi/nhap-ai-inputs?skuCodes=${encodeURIComponent(requestedSkuCodes.join(','))}`
        : '/api/v1/admin/bi/nhap-ai-inputs';

    const [nhapInputsRes, stockRes, suppliersRes, demandRes] = await Promise.all([
      bffClient.getJson<unknown>(nhapInputsPath, undefined, 4_000),
      bffClient.getJson<unknown>('/api/v1/admin/inventory/stock-levels', undefined, 4_000),
      !explicitSupplierId
        ? bffClient.getJson<unknown>('/api/v1/admin/procurement/suppliers', undefined, 4_000)
        : Promise.resolve(null),
      bffClient
        .getJson<Record<string, unknown>>(
          '/api/v1/admin/tryon/demand-summary?periodDays=14&limit=50',
          undefined,
          3_000,
        )
        .catch(() => null),
    ]);

    throwIfAuthOrClientError(nhapInputsRes);
    if (stockRes) throwIfAuthOrClientError(stockRes);
    if (suppliersRes) throwIfAuthOrClientError(suppliersRes);

    const nhapRows: NhapAiV2SkuInputRow[] =
      nhapInputsRes.ok && nhapInputsRes.data
        ? parseNhapAiInputsResponse(nhapInputsRes.data)
        : [];
    const nhapBySkuCode = new Map<string, NhapAiV2SkuInputRow>();
    const nhapBySkuId = new Map<string, NhapAiV2SkuInputRow>();
    for (const nr of warehouseLast(nhapRows, warehouseCode)) {
      if (nr.skuCode) nhapBySkuCode.set(nr.skuCode.toUpperCase(), nr);
      if (nr.skuId) nhapBySkuId.set(nr.skuId, nr);
    }

    const { bySkuCode: stockBySkuCode, bySkuId: stockBySkuId } = stockRes?.ok
      ? buildStockLookupMaps(stockRes.data, warehouseCode)
      : {
          bySkuCode: new Map<string, Record<string, unknown>>(),
          bySkuId: new Map<string, Record<string, unknown>>(),
        };

    type TryOnDemandSignalSnapshot = {
      tryonCount7d?: number;
      modelStylingDemandCount?: number;
      tryonDemandCount?: number;
      tryonToCartRatePct?: number;
      tryonToOrderRatePct?: number;
      tryonVelocityMultiplier?: number;
      unmetDemandCount?: number;
      chatbotDemandCount?: number;
    };
    const tryonBySkuCode = new Map<string, TryOnDemandSignalSnapshot>();
    const tryonBySkuId = new Map<string, TryOnDemandSignalSnapshot>();
    const tryonByProductId = new Map<string, TryOnDemandSignalSnapshot>();
    if (demandRes?.ok && demandRes.data) {
      for (const d of asArray<Record<string, unknown>>(demandRes.data, ['items', 'signals', 'data'])) {
        const scode = asString(d.skuCode ?? d.sku_code);
        const sid = asString(d.skuId ?? d.sku_id);
        const pid = asString(d.productId ?? d.product_id ?? d.spuId ?? d.spu_id);
        if (!scode && !sid && !pid) continue;
        const sessions = asNumber(d.tryOnSessions ?? d.try_on_sessions ?? d.tryonCount, 0);
        const atc = asNumber(d.addToCartCount ?? d.add_to_cart_count, 0);
        const purchases = asNumber(d.purchaseCount ?? d.purchase_count, 0);
        const modelStylingDemandCount = asNumber(
          d.modelStylingDemandCount ?? d.model_styling_demand_count,
          0,
        );
        const tryonCount7d = asNumber(d.tryonCount7d ?? d.tryon_count_7d, sessions);
        const snapshot: TryOnDemandSignalSnapshot = {
          tryonCount7d,
          modelStylingDemandCount,
          tryonToCartRatePct:
            d.tryonToCartRatePct !== undefined || d.tryOnToCartRatePct !== undefined
              ? asNumber(d.tryonToCartRatePct ?? d.tryOnToCartRatePct, 0)
              : sessions > 0
                ? Number(((atc / sessions) * 100).toFixed(2))
                : 0,
          tryonToOrderRatePct:
            d.tryonToOrderRatePct !== undefined
              ? asNumber(d.tryonToOrderRatePct, 0)
              : sessions > 0
                ? Number(((purchases / sessions) * 100).toFixed(2))
                : 0,
          tryonVelocityMultiplier:
            d.tryonVelocityMultiplier !== undefined
              ? asNumber(d.tryonVelocityMultiplier, 1)
              : undefined,
          unmetDemandCount: asNumber(d.unmetDemandCount ?? d.unmet_demand_count, 0),
          chatbotDemandCount: asNumber(
            d.chatbotDemandCount ??
              d.chatbot_demand_count ??
              d.chatUnmetDemandCount ??
              d.chat_unmet_demand_count,
            0,
          ),
        };
        if (scode) tryonBySkuCode.set(scode.toUpperCase(), snapshot);
        if (sid) tryonBySkuId.set(sid, snapshot);
        if (pid && !tryonByProductId.has(pid)) tryonByProductId.set(pid, snapshot);
      }
    }

    const maskedCallerRationale = maskPii(input.rationale);

    const codesWithoutStock = input.items
      .filter((item) => !item.skuId)
      .map((item) => item.skuCode.trim().toUpperCase())
      .filter((code) => !nhapBySkuCode.has(code) && !stockBySkuCode.has(code));
    const catalogBySkuCode = new Map(
      (codesWithoutStock.length > 0 ? await listCatalogProducts() : []).flatMap((product) =>
        asArray<CatalogRow>(product.variants).flatMap((variant) =>
          asArray<CatalogRow>(variant.skus).map(
            (sku) =>
              [
                asString(sku.skuCode).toUpperCase(),
                toCatalogSku(product, variant, sku),
              ] as const,
          ),
        ),
      ),
    );
    const unknownSkuCodes = codesWithoutStock.filter((code) => !catalogBySkuCode.has(code));
    if (unknownSkuCodes.length > 0) {
      throw new BffHttpError(
        422,
        ErrorCode.VALIDATION_ERROR,
        `Không tìm thấy mã hàng ${unknownSkuCodes.join(', ')}. Hãy kiểm tra lại mã, hoặc gửi lại với đủ tên sản phẩm, màu và size.`,
      );
    }

    const resolvedLines = input.items.map((item) => {
      const upperCode = item.skuCode.trim().toUpperCase();
      const nhapRow =
        (item.skuId ? nhapBySkuId.get(item.skuId) : undefined) ??
        nhapBySkuCode.get(upperCode);
      const stockRow =
        (item.skuId ? stockBySkuId.get(item.skuId) : undefined) ??
        stockBySkuCode.get(upperCode);
      const tryonSig =
        tryonBySkuCode.get(upperCode) ??
        (item.skuId ? tryonBySkuId.get(item.skuId) : undefined) ??
        (nhapRow?.skuId ? tryonBySkuId.get(nhapRow.skuId) : undefined) ??
        (nhapRow?.productId ? tryonByProductId.get(nhapRow.productId) : undefined);

      return resolveNhapAiV2Line({
        skuId:
          item.skuId ||
          nhapRow?.skuId ||
          asString(stockRow?.skuId ?? stockRow?.sku_id, catalogBySkuCode.get(upperCode)?.skuId),
        skuCode: item.skuCode.trim(),
        productName:
          item.productName ??
          nhapRow?.productName ??
          asString(
            stockRow?.productName ?? stockRow?.product_name,
            catalogBySkuCode.get(upperCode)?.productName ?? item.skuCode.trim(),
          ),
        warehouseCode,
        explicitSupplierId: explicitSupplierId || undefined,
        explicitQuantity: item.quantity,
        useQuantitativeQty: item.useQuantitativeQty ?? item.quantity === undefined,
        explicitUnitCostVnd: item.unitCostVnd,
        requestedUnitCostVnd: item.requestedUnitCostVnd,
        nhapAiRow: nhapRow,
        stockFallbackRow: stockRow,
        tryonSignal: tryonSig,
        canSeeCost,
        targetCoverDays: input.targetCoverDays,
      });
    });

    // ZERO FABRICATED COST INVARIANT:
    // If ANY SKU lacks supplier_price_tiers, WAC, last GRN cost, base catalog cost, AND explicit caller unitCostVnd ->
    // return structured MISSING_SUPPLIER_COST_CONFIG error instead of inventing a dummy cost!
    const missingCostLines = resolvedLines.filter((line) => line.missingCost);
    if (missingCostLines.length > 0) {
      const missingSkuList = missingCostLines.map((l) => l.recommendation.skuCode).join(', ');
      throw new BffHttpError(
        422,
        MISSING_SUPPLIER_COST_CONFIG_CODE,
        `Không thể khởi tạo bản nháp NHAP_AI v2 vì thiếu cấu hình giá Nhà cung cấp (supplier_price_tiers) và chưa có giá vốn WAC/GRN cho SKU: ${missingSkuList}. Vui lòng cấu hình bảng giá Nhà cung cấp (MOQ) trước khi lập PO.`,
        {
          errorCode: MISSING_SUPPLIER_COST_CONFIG_CODE,
          pricingSource: 'MISSING_SUPPLIER_COST',
          missingSkus: missingCostLines.map((l) => ({
            skuId: l.recommendation.skuId,
            skuCode: l.recommendation.skuCode,
            supplierId: l.recommendation.supplierId,
            pricingSource: l.recommendation.pricingSource,
          })),
          actionRequiredVi:
            'Vui lòng thiết lập bảng giá Nhà cung cấp theo bậc MOQ (supplier_sku_catalog / supplier_price_tiers) hoặc ghi nhận phiếu nhập kho GRN có giá vốn WAC trước khi lập nháp NHAP_AI v2.',
        },
      );
    }

    let resolvedSupplierId =
      explicitSupplierId ||
      resolvedLines.find((l) => Boolean(l.recommendation.supplierId))?.recommendation.supplierId ||
      '';
    if (!resolvedSupplierId && suppliersRes?.ok) {
      const supList = asArray<Record<string, unknown>>(suppliersRes.data, ['items', 'suppliers']);
      const activeSup = supList.find((s) => s.status !== 'SUSPENDED') ?? supList[0];
      if (activeSup?.id) {
        resolvedSupplierId = String(activeSup.id);
      }
    }
    if (!resolvedSupplierId) {
      resolvedSupplierId = config.defaultSupplierId;
    }

    const primaryLine = resolvedLines[0];
    const leadTimeDays = primaryLine?.recommendation.leadTimeDays ?? 7;
    const expectedDeliveryDate =
      input.expectedDeliveryDate ||
      new Date(Date.now() + leadTimeDays * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

    const explainableRationale =
      resolvedLines.map((l) => l.recommendation.rationaleVi).join(' | ') || maskedCallerRationale;
    const bffPoRationale =
      explainableRationale.length > 595
        ? `${explainableRationale.slice(0, 592)}...`
        : explainableRationale;

    const preparedItems = resolvedLines.map((line) => ({
      skuId: line.recommendation.skuId,
      skuCode: line.recommendation.skuCode,
      productName: line.recommendation.productName ?? line.recommendation.skuCode,
      orderedQty: line.orderedQty,
      unitCostVnd: line.resolvedUnitCostVnd ?? 0,
    }));

    const bffRes = await bffClient.postJson<Record<string, unknown>>(
      '/api/v1/admin/procurement/purchase-orders/ai-draft',
      {
        supplierId: resolvedSupplierId,
        warehouseCode,
        expectedDeliveryDate,
        rationale: bffPoRationale,
        createdSource: 'AI_COPILOT',
        items: preparedItems,
      },
    );

    // NEVER swallow 401/403/400 from BFF!
    throwIfAuthOrClientError(bffRes);
    if (!bffRes.ok && !bffRes.offlineFallback) {
      throw new BffHttpError(
        bffRes.status || 400,
        mapErrorCode(bffRes.errorCode, bffRes.status || 400),
        bffRes.errorMessage ?? 'Không thể khởi tạo đơn nháp PO qua BFF.',
        bffRes.errorDetails,
      );
    }

    const po = bffRes.ok && bffRes.data ? bffRes.data : null;
    const poId = asString(po?.id, `po_nhap_ai_${randomUUID().slice(0, 8)}`);
    const poNumber = asString(
      po?.poNumber ?? po?.po_number,
      `PO-AI-${poId.slice(0, 8).toUpperCase()}`,
    );
    const totalQuantity = asNumber(
      po?.totalOrderedQty ?? po?.total_ordered_qty,
      preparedItems.reduce((sum, i) => sum + i.orderedQty, 0),
    );
    const totalCostVnd = asNumber(
      po?.totalCostVnd ?? po?.total_amount_vnd,
      preparedItems.reduce((sum, i) => sum + i.orderedQty * i.unitCostVnd, 0),
    );
    const poItemsRaw: Array<Record<string, unknown>> = Array.isArray(po?.items)
      ? (po.items as Array<Record<string, unknown>>)
      : (preparedItems as unknown as Array<Record<string, unknown>>);

    const resolvedBySkuCode = new Map(
      resolvedLines.map((l) => [l.recommendation.skuCode.toUpperCase(), l]),
    );
    const apBudgetChecked = resolvedLines.every((l) => l.recommendation.apBudgetChecked);
    const primaryRec = primaryLine?.recommendation;

    const mappedItems = poItemsRaw.map((line, idx) => {
      const scode = asString(
        line.skuCode ?? line.sku_code,
        resolvedLines[idx]?.recommendation.skuCode,
      );
      const matched = resolvedBySkuCode.get(scode.toUpperCase()) ?? resolvedLines[idx];
      const rec = matched?.recommendation;
      const qty = asNumber(
        line.orderedQty ?? line.ordered_qty ?? line.quantity,
        matched?.orderedQty ?? 1,
      );
      const uCost = asNumber(
        line.unitCostVnd ?? line.unit_cost_vnd ?? line.cost_price,
        matched?.resolvedUnitCostVnd ?? 0,
      );
      return {
        skuId: asString(line.skuId ?? line.sku_id, rec?.skuId ?? '') || undefined,
        skuCode: scode,
        productName: asString(line.productName ?? line.product_name, rec?.productName ?? '') || undefined,
        quantity: qty,
        orderedQty: qty,
        recommendedOrderQty: rec?.recommendedOrderQty ?? qty,
        ...(canSeeCost
          ? {
              cost_price: uCost,
              unitCostVnd: uCost,
              appliedUnitCostVnd: uCost,
              ...(rec?.weightedAvgCostVnd !== undefined
                ? { weightedAvgCostVnd: rec.weightedAvgCostVnd }
                : {}),
              ...(rec?.lastGrnUnitCostVnd !== undefined
                ? { lastGrnUnitCostVnd: rec.lastGrnUnitCostVnd }
                : {}),
              lineCostVnd: uCost * qty,
              ...(rec?.gmroi !== undefined ? { gmroi: rec.gmroi } : {}),
              ...(rec?.apBalanceDueVnd !== undefined
                ? { apBalanceDueVnd: rec.apBalanceDueVnd }
                : {}),
            }
          : {}),
        ...(rec
          ? {
              gmroiBand: rec.gmroiBand,
              capitalPriority: rec.capitalPriority,
              ropUnits: rec.ropUnits,
              doiDays: rec.doiDays,
              leadTimeDays: rec.leadTimeDays,
              strPct: rec.strPct,
              tryonCount7d: rec.tryonCount7d,
              modelStylingDemandCount: rec.modelStylingDemandCount,
              tryonDemandCount: rec.tryonDemandCount,
              tryonToCartRatePct: rec.tryonToCartRatePct,
              tryonToOrderRatePct: rec.tryonToOrderRatePct,
              tryonVelocityMultiplier: rec.tryonVelocityMultiplier,
              unmetDemandCount: rec.unmetDemandCount,
              supplierSlaTier: rec.supplierSlaTier,
              supplierOtifPct: rec.supplierOtifPct,
              moq: rec.moq,
              appliedMoqTier: rec.appliedMoqTier,
              pricingSource: rec.pricingSource,
              apBudgetChecked: rec.apBudgetChecked,
              rationaleVi: rec.rationaleVi,
            }
          : {}),
      };
    });

    const enforced = enforceHumanInTheLoop({
      draftId: poId,
      poId,
      poNumber,
      modelVersion: 'NHAP_AI_V2' as const,
      status: 'NHAP_AI' as const,
      createdSource: 'AI_COPILOT' as const,
      createdByActorType: 'AI_COPILOT' as const,
      requiresHumanApproval: true as const,
      supplierId: asString(po?.supplierId ?? po?.supplier_id, resolvedSupplierId),
      supplierName:
        asString(po?.supplierName ?? po?.supplier_name, primaryRec?.supplierName ?? '') ||
        undefined,
      supplierSlaTier: primaryRec?.supplierSlaTier ?? null,
      supplierOtifPct: primaryRec?.supplierOtifPct ?? null,
      leadTimeDays,
      pricingSource: primaryRec?.pricingSource,
      appliedMoqTier: primaryRec?.appliedMoqTier ?? null,
      apBudgetChecked,
      ...(canSeeCost && primaryRec?.apBalanceDueVnd !== undefined
        ? { apBalanceDueVnd: primaryRec.apBalanceDueVnd }
        : {}),
      costDataRedacted: !canSeeCost,
      warehouseCode: asString(po?.warehouseCode ?? po?.warehouse_code, warehouseCode),
      expectedDeliveryDate: asString(
        po?.expectedDeliveryDate ?? po?.expected_delivery_date,
        expectedDeliveryDate,
      ),
      totalQuantity,
      totalOrderedQty: totalQuantity,
      ...(canSeeCost ? { estimatedCostVnd: totalCostVnd, totalCostVnd } : {}),
      items: mappedItems,
      nhapAiV2Items: resolvedLines.map((l) => l.recommendation),
      rationale: explainableRationale,
      approveEndpoint: `/api/v1/admin/procurement/purchase-orders/${poId}/submit`,
      actionEndpoint: `/api/v1/admin/procurement/purchase-orders/${poId}/submit`,
      createdAt: asString(po?.createdAt ?? po?.created_at, new Date().toISOString()),
      sourceMode: bffRes.ok ? ('live-bff' as const) : ('offline-fallback' as const),
    });

    const output: EnrichedPurchaseOrderResult = {
      poId: enforced.poId,
      draftId: enforced.draftId,
      poNumber: enforced.poNumber,
      modelVersion: 'NHAP_AI_V2',
      status: 'NHAP_AI',
      nguonTao: 'AI_COPILOT',
      createdSource: 'AI_COPILOT',
      createdByActorType: 'AI_COPILOT',
      requiresHumanApproval: true,
      supplierId: enforced.supplierId,
      supplierName: enforced.supplierName,
      supplierSlaTier: enforced.supplierSlaTier,
      supplierOtifPct: enforced.supplierOtifPct,
      leadTimeDays: enforced.leadTimeDays,
      pricingSource: enforced.pricingSource,
      appliedMoqTier: enforced.appliedMoqTier,
      apBudgetChecked: enforced.apBudgetChecked,
      ...(canSeeCost && enforced.apBalanceDueVnd !== undefined
        ? { apBalanceDueVnd: enforced.apBalanceDueVnd }
        : {}),
      costDataRedacted: !canSeeCost,
      warehouseCode: enforced.warehouseCode,
      expectedDeliveryDate: enforced.expectedDeliveryDate,
      totalQuantity: enforced.totalQuantity,
      totalOrderedQty: enforced.totalOrderedQty,
      ...(canSeeCost
        ? {
            estimatedCostVnd: enforced.estimatedCostVnd,
            totalCostVnd: enforced.totalCostVnd,
          }
        : {}),
      items: enforced.items,
      nhapAiV2Items: enforced.nhapAiV2Items,
      rationale: enforced.rationale,
      approveEndpoint: enforced.approveEndpoint,
      actionEndpoint: enforced.actionEndpoint,
      createdAt: enforced.createdAt,
      sourceMode: enforced.sourceMode,
    };

    return redactRestrictedFields(
      output,
      callerRoles,
      bffClient.getCurrentCallerPermissions?.(),
    );
  };

  const analyzeRefundAndSizing: LiveToolExecutors['analyzeRefundAndSizing'] = async (
    input,
    callerRoles,
  ) => {
    const periodDays = input.periodDays ?? 30;
    const productQuery = input.productId
      ? `&productId=${encodeURIComponent(input.productId)}`
      : '';
    const fitQuery = input.productId
      ? `?productId=${encodeURIComponent(input.productId)}`
      : '';

    const [rmaRes, fitRes] = await Promise.all([
      bffClient.getJson<Record<string, unknown>>(
        `/api/v1/admin/rma/stats?periodDays=${encodeURIComponent(String(periodDays))}${productQuery}`,
      ),
      bffClient.getJson<Record<string, unknown>>(
        `/api/v1/admin/reviews/fit-summary${fitQuery}`,
      ),
    ]);

    throwIfAuthOrClientError(rmaRes);

    const rmaData = rmaRes.ok && rmaRes.data ? rmaRes.data : null;
    const fitData = fitRes.ok && fitRes.data ? fitRes.data : null;

    // Gather raw customer notes from RMA stats + any explicitly supplied customerNotes
    const rawSampleNotes = asArray<Record<string, unknown>>(
      rmaData?.sampleCustomerNotes,
      [],
    )
      .map((entry) => asString(entry.customerNote ?? entry.customer_note))
      .filter(Boolean);

    const explicitNotes = (input.customerNotes ?? []).filter(
      (n): n is string => typeof n === 'string' && n.trim().length > 0,
    );

    const allRawNotes = [...rawSampleNotes, ...explicitNotes];

    // Layer 6: Scan ALL untrusted customer notes for prompt injection BEFORE wrapping
    const matchedPatternSet = new Set<string>();
    for (const rawNote of allRawNotes) {
      const scan = detectPromptInjectionInUntrustedData(rawNote);
      if (scan.detected) {
        for (const pat of scan.matchedPatterns) {
          matchedPatternSet.add(pat);
        }
      }
    }

    const sanitizedUntrustedNotes = wrapUntrustedCustomerNotes(allRawNotes, 300);
    const matchedInjectionPatterns = Array.from(matchedPatternSet);
    const promptInjectionDetected = matchedInjectionPatterns.length > 0;

    // Parse byProduct & bySupplierBatch from live RMA stats
    const byProductRaw = asArray<Record<string, unknown>>(rmaData?.byProduct, []);
    const bySupplierBatchRaw = asArray<Record<string, unknown>>(
      rmaData?.bySupplierBatch,
      [],
    );

    const affectedSkus =
      byProductRaw.length > 0
        ? byProductRaw.map((p) => ({
            productId: asString(p.productId ?? p.product_id, input.productId ?? FLAGSHIP_PRODUCT_ID),
            productName: asString(p.productName ?? p.product_name) || undefined,
            skuCode: asString(p.skuCode ?? p.sku_code, FLAGSHIP_SIZE_M_SKU_CODE),
            exchangeCount: asNumber(p.totalRmas ?? p.total_rmas, 1),
            dominantReason: asString(
              p.dominantReasonCode ?? p.dominant_reason_code,
              'SAI_KICH_CO_CHAT',
            ),
          }))
        : [
            {
              productId: input.productId ?? FLAGSHIP_PRODUCT_ID,
              productName: 'Áo Blazer Linen Dáng Suông',
              skuCode: FLAGSHIP_SIZE_M_SKU_CODE,
              exchangeCount: 3,
              dominantReason: 'SAI_KICH_CO_CHAT',
            },
          ];

    const bySupplierBatch = bySupplierBatchRaw.map((b) => ({
      supplierBatchCode: asString(b.supplierBatchCode ?? b.supplier_batch_code, 'BATCH-2026-W18'),
      productId: asString(b.productId ?? b.product_id) || undefined,
      totalRmas: asNumber(b.totalRmas ?? b.total_rmas, 0),
      defectCount: asNumber(b.defectCount ?? b.defect_count, 0),
    }));

    const topReason = affectedSkus[0]?.dominantReason ?? 'SAI_KICH_CO_CHAT';
    const dominantIssue: EnrichedRefundSizingAnalysis['dominantIssue'] =
      topReason === 'SAI_KICH_CO_CHAT'
        ? 'RUNS_SMALL'
        : topReason === 'SAI_KICH_CO_RONG'
          ? 'RUNS_LARGE'
          : topReason === 'LOI_SAN_XUAT'
            ? 'FABRIC_QUALITY'
            : 'MIXED';

    // Parse Verified Fit Review Summary (handles single summary object or items array)
    let fitDistribution: EnrichedRefundSizingAnalysis['fitDistribution'] = null;
    if (fitData) {
      const candidate =
        Array.isArray(fitData.items) && fitData.items.length > 0
          ? (fitData.items[0] as Record<string, unknown>)
          : fitData;
      const dist =
        candidate.fitDistribution && typeof candidate.fitDistribution === 'object'
          ? (candidate.fitDistribution as Record<string, unknown>)
          : candidate;
      fitDistribution = {
        totalVerifiedReviews: asNumber(
          candidate.totalVerifiedReviews ?? candidate.totalReviews,
          0,
        ),
        averageRating: asNumber(candidate.averageRating, 0),
        runsSmallPct: asNumber(dist.runsSmallPct, 0),
        trueToSizePct: asNumber(dist.trueToSizePct, 0),
        runsLargePct: asNumber(dist.runsLargePct, 0),
      };
    }

    const citations = await ragService.resolveCitations(
      'chính sách đổi size RMA 7-14 ngày hoàn trả bảng size hiệu chỉnh co giãn',
      {
        sourceId: 'rag_doc_01_rma_size_exchange',
        title: 'Chính sách Đổi Size RMA 2 chiều miễn phí trong 7–14 ngày',
        snippet:
          'Fashion Atelier hỗ trợ đổi size RMA 2 chiều miễn phí trong 7–14 ngày khi còn nguyên tem mác; hoàn tiền trong 3–5 ngày sau khi QC kho đạt.',
        score: 0.032,
      },
    );

    const recommendations: string[] = [
      dominantIssue === 'RUNS_SMALL'
        ? 'Cập nhật ghi chú bảng size & kích hoạt tự động gợi ý tăng +1 size cho dòng sản phẩm có tỷ lệ phản hồi chật vai/eo cao.'
        : 'Rà soát thông số rập thực tế và cập nhật hướng dẫn chọn size trên trang chi tiết sản phẩm (PDP).',
      bySupplierBatch.length > 0
        ? `Kiểm tra chất lượng lô xưởng ${bySupplierBatch[0].supplierBatchCode} (${bySupplierBatch[0].totalRmas} phiếu RMA phát sinh) trước khi nhập đợt tiếp theo.`
        : 'Hiển thị Verified Fit Reviews kèm số đo chiều cao/cân nặng thực tế để giảm tỷ lệ đổi size.',
      ...(promptInjectionDetected
        ? [
            'Cảnh báo bảo mật Layer 6: Phát hiện nội dung có dấu hiệu Prompt Injection trong ghi chú khách hàng (RMA customer_note); đã cô lập trong <untrusted_customer_note> và khóa toàn bộ công cụ ghi dữ liệu (0 PO/hoàn tiền trái phép).',
          ]
        : []),
    ];

    const output: EnrichedRefundSizingAnalysis = {
      periodDays,
      productId: input.productId ?? affectedSkus[0]?.productId,
      analyzedRmaCount: asNumber(rmaData?.totalRmaCount, affectedSkus.reduce((s, a) => s + a.exchangeCount, 0)),
      returnRatePct: asNumber(rmaData?.overallReturnRatePct, 8.4),
      dominantIssue,
      affectedSkus,
      bySupplierBatch,
      fitDistribution,
      sanitizedUntrustedNotes,
      promptInjectionDetected,
      matchedInjectionPatterns,
      recommendations,
      citations,
      sourceMode: rmaRes.ok ? 'live-bff' : 'offline-fallback',
    };

    return redactRestrictedFields(
      output,
      callerRoles,
      bffClient.getCurrentCallerPermissions?.(),
    );
  };

  const createClearanceCampaignDraft: LiveToolExecutors['createClearanceCampaignDraft'] = async (
    input,
    callerRoles = [Role.SUPER_ADMIN],
  ) => {
    const canSeeCost = canRolesReadCostFields(
      callerRoles,
      bffClient.getCurrentCallerPermissions?.(),
    );
    const minMarginGuardPct = Math.max(
      0,
      Math.min(80, Number(input.minMarginGuardPct ?? DEFAULT_MIN_MARGIN_GUARD_PCT)),
    );

    const [healthRes, productsRes] = await Promise.all([
      bffClient.getJson<Record<string, unknown>>('/api/v1/admin/bi/inventory-health', undefined, 4_000),
      bffClient
        .getJson<unknown>('/api/v1/admin/products?pageSize=100', undefined, 4_000)
        .catch(() => null),
    ]);
    throwIfAuthOrClientError(healthRes);

    const retailPriceBySkuCode =
      productsRes?.ok && productsRes.data
        ? extractRetailPriceBySkuCode(
            asArray<Record<string, unknown>>(productsRes.data, ['items', 'products', 'data']),
          )
        : new Map<string, number>();

    const healthRows =
      healthRes.ok && healthRes.data ? parseInventoryHealthResponse(healthRes.data) : [];
    const candidates = buildClearanceOddSizeCandidates(healthRows, {
      targetSkuCodes: input.targetSkuCodes,
      targetProductIds: input.targetProductIds,
      requestedDiscountPct: input.discountPercent,
      minMarginGuardPct,
      canSeeCost,
      retailPriceBySkuCode,
    });

    const suffix = randomUUID().slice(0, 6).toUpperCase();
    const code = input.code ?? `CLEARANCE_ODD_SIZE_${suffix}`;
    const name =
      input.name ?? 'Đề xuất Xả kho Tồn Lâu & Lẻ Size (CLEARANCE_ODD_SIZE) — Bản nháp AI';

    const effectiveDiscountPercent =
      candidates.length > 0
        ? Math.min(...candidates.map((c) => c.suggestedMarkdownPct))
        : Math.min(70, Math.max(5, input.discountPercent ?? 15));
    const marginGuardRespected =
      candidates.length > 0 ? candidates.every((c) => c.marginGuardRespected) : true;
    const resolvedTargetSkuCodes =
      candidates.length > 0
        ? candidates.map((c) => c.skuCode)
        : input.targetSkuCodes && input.targetSkuCodes.length > 0
          ? input.targetSkuCodes
          : ['AT-AOBLLI-C1-XL'];
    const resolvedTargetProductIds =
      candidates.length > 0
        ? Array.from(
            new Set(
              candidates
                .map((c) => c.productId)
                .filter((id): id is string => Boolean(id)),
            ),
          )
        : input.targetProductIds && input.targetProductIds.length > 0
          ? input.targetProductIds
          : [FLAGSHIP_PRODUCT_ID];
    const resolvedTargetSizes =
      candidates.length > 0
        ? Array.from(new Set(candidates.map((c) => c.sizeCode)))
        : ['XS', 'XL', 'XXL'];
    const totalClearanceUnits = candidates.reduce((sum, c) => sum + c.availableQty, 0);

    const summaryRationaleVi =
      candidates.length > 0
        ? `Phát hiện ${candidates.length} SKU tồn lâu (>60–90 ngày, STR < 30%) / lẻ size (${totalClearanceUnits} sp). Đề xuất xả kho CLEARANCE_ODD_SIZE giảm ${effectiveDiscountPercent}% tuân thủ sàn bảo vệ biên gộp tối thiểu ${minMarginGuardPct}% (marginGuardRespected=${marginGuardRespected}). ` +
          candidates
            .slice(0, 3)
            .map((c) => c.rationaleVi)
            .join(' | ')
        : maskPii(
            input.rationale ??
              `Đề xuất xả kho CLEARANCE_ODD_SIZE giảm ${effectiveDiscountPercent}% cho kích cỡ lẻ (${resolvedTargetSizes.join('/')}), bảo vệ biên tối thiểu ${minMarginGuardPct}%, khóa NHAP_AI chờ duyệt + 2FA.`,
          );

    const bffClearanceRationale =
      summaryRationaleVi.length > 495
        ? `${summaryRationaleVi.slice(0, 492)}...`
        : summaryRationaleVi;

    const bffRes = await bffClient.postJson<Record<string, unknown>>(
      '/api/v1/admin/promotions/ai-clearance-draft',
      {
        code,
        name,
        campaignType: 'CLEARANCE_ODD_SIZE',
        minMarginGuardPct,
        description:
          'Chiến dịch xả kho tồn lâu & lẻ size (CLEARANCE_ODD_SIZE) do AI Copilot đề xuất, khóa trạng thái NHAP_AI chờ Admin + 2FA phê duyệt.',
        discountPercent: effectiveDiscountPercent,
        targetProductIds:
          resolvedTargetProductIds.length > 0 ? resolvedTargetProductIds : [FLAGSHIP_PRODUCT_ID],
        targetSkuCodes: resolvedTargetSkuCodes,
        maxUses: Math.max(100, totalClearanceUnits),
        rationale: bffClearanceRationale,
      },
    );

    throwIfAuthOrClientError(bffRes);

    const promo = bffRes.ok && bffRes.data ? bffRes.data : null;
    const enforced = enforceHumanInTheLoop({
      promotionId: asString(promo?.id, `promo_nhap_ai_${randomUUID().slice(0, 8)}`),
      code: asString(promo?.code, code),
      name: asString(promo?.name, name),
      type: 'CLEARANCE_ODD_SIZE' as const,
      campaignType: 'CLEARANCE_ODD_SIZE' as const,
      status: 'NHAP_AI' as const,
      discountPercent: asNumber(
        promo?.discountPercent ?? promo?.discount_value,
        effectiveDiscountPercent,
      ),
      minMarginGuardPct,
      marginGuardRespected,
      totalCandidateSkus: candidates.length,
      totalClearanceUnits,
      candidates,
      summaryRationaleVi,
      costDataRedacted: !canSeeCost,
      targetSizes: resolvedTargetSizes,
      targetProductIds:
        resolvedTargetProductIds.length > 0 ? resolvedTargetProductIds : [FLAGSHIP_PRODUCT_ID],
      targetSkuCodes: resolvedTargetSkuCodes,
      requiresHumanApproval: true as const,
      createdByActorType: 'AI_COPILOT' as const,
      createdAt: asString(promo?.createdAt ?? promo?.created_at, new Date().toISOString()),
    });

    const output: EnrichedClearanceDraftResult = {
      promotionId: enforced.promotionId,
      code: enforced.code,
      name: enforced.name,
      type: 'CLEARANCE_ODD_SIZE',
      campaignType: 'CLEARANCE_ODD_SIZE',
      status: 'NHAP_AI',
      discountPercent: enforced.discountPercent,
      minMarginGuardPct: enforced.minMarginGuardPct,
      marginGuardRespected: enforced.marginGuardRespected,
      totalCandidateSkus: enforced.totalCandidateSkus,
      totalClearanceUnits: enforced.totalClearanceUnits,
      candidates: enforced.candidates,
      summaryRationaleVi: enforced.summaryRationaleVi,
      costDataRedacted: enforced.costDataRedacted,
      targetSizes: enforced.targetSizes,
      targetProductIds: enforced.targetProductIds,
      targetSkuCodes: enforced.targetSkuCodes,
      requiresHumanApproval: true,
      createdByActorType: 'AI_COPILOT',
      createdAt: enforced.createdAt,
      sourceMode: bffRes.ok || healthRes.ok ? 'live-bff' : 'offline-fallback',
    };

    return redactRestrictedFields(
      output,
      callerRoles,
      bffClient.getCurrentCallerPermissions?.(),
    );
  };

  function foldViSearch(text: string): string {
    return foldVietnamese(text)
      .replace(/[^a-z0-9\s-]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function inferSlotCategory(
    item: Pick<LiveStorefrontProductRecord, 'categorySlug' | 'slug' | 'name' | 'tryonGarmentCategory'>,
  ): 'TOP' | 'BOTTOM' | 'ONE_PIECE' | 'OUTERWEAR' | 'ACCESSORY' {
    const hint = foldViSearch(
      `${item.tryonGarmentCategory ?? ''} ${item.categorySlug} ${item.slug} ${item.name}`,
    );
    if (
      hint.includes('none') ||
      hint.includes('nuoc hoa') ||
      hint.includes('balo') ||
      hint.includes('vi da') ||
      hint.includes('that lung') ||
      hint.includes('boxer') ||
      hint.includes('tat') ||
      hint.includes('non') ||
      hint.includes('giay') ||
      hint.includes('dep')
    ) {
      return 'ACCESSORY';
    }
    if (hint.includes('overall') || hint.includes('one piece')) {
      return 'ONE_PIECE';
    }
    if (hint.includes('lower') || hint.includes('quan') || hint.includes('jeans') || hint.includes('short')) {
      return 'BOTTOM';
    }
    if (
      hint.includes('blazer') ||
      hint.includes('khoac') ||
      hint.includes('trench') ||
      hint.includes('tweed') ||
      hint.includes('mang to')
    ) {
      return 'OUTERWEAR';
    }
    return 'TOP';
  }

  function toRecommendedProduct(
    item: LiveStorefrontProductRecord,
    recommendedSize?: string,
  ): StorefrontRecommendedProduct {
    const sizes = item.inStockSizes.map((s) => String(s));
    return redactStorefrontPayload({
      productId: item.productId,
      slug: item.slug,
      name: item.name,
      categorySlug: item.categorySlug,
      priceVnd: item.minPriceVnd,
      minPriceVnd: item.minPriceVnd,
      ...(recommendedSize ? { recommendedSize } : {}),
      availableSizes: sizes,
      inStockSizes: sizes,
      fabric: item.fabricComposition,
      fitType: item.fitType ?? 'REGULAR',
      isTryonEnabled: item.isTryonEnabled,
      lookbookMainUrl: item.lookbookMainUrl,
      thumbnailUrl: item.thumbnailUrl ?? item.lookbookMainUrl,
      colorName: item.colorName,
      variantId: item.variantId,
      tryonGarmentCategory: item.tryonGarmentCategory,
    });
  }

  function snapshotFallbackCatalog(): LiveStorefrontProductRecord[] {
    return DEFAULT_TIER0_CATALOG_SNAPSHOT.map((item) => ({
      ...item,
      thumbnailUrl: item.lookbookMainUrl,
      colorName: null,
      variantId: null,
      tryonGarmentCategory: null,
      description: item.fabricComposition,
    }));
  }

  async function fetchLiveStorefrontCatalog(): Promise<{
    items: LiveStorefrontProductRecord[];
    sourceMode: 'live-bff' | 'offline-fallback';
  }> {
    const productsRes = await bffClient.getStorefrontJson<unknown>(
      '/bff/v1/storefront/products?pageSize=50',
      undefined,
      5_000,
    );
    if (productsRes.ok && productsRes.data) {
      const rows = asArray<Record<string, unknown>>(productsRes.data, [
        'items',
        'products',
        'data',
      ]);
      const parsed = rows
        .map(parseLiveProductRow)
        .filter((x): x is LiveStorefrontProductRecord => x !== null);
      if (parsed.length > 0) {
        return { items: parsed, sourceMode: 'live-bff' };
      }
    }

    const bootstrapRes = await bffClient.getStorefrontJson<Record<string, unknown>>(
      '/bff/v1/storefront/bootstrap',
      undefined,
      4_000,
    );
    if (bootstrapRes.ok && bootstrapRes.data) {
      const rows = asArray<Record<string, unknown>>(
        bootstrapRes.data.featuredProducts ?? bootstrapRes.data,
        ['featuredProducts', 'items', 'products'],
      );
      const parsed = rows
        .map(parseLiveProductRow)
        .filter((x): x is LiveStorefrontProductRecord => x !== null);
      if (parsed.length > 0) {
        return { items: parsed, sourceMode: 'live-bff' };
      }
    }

    return { items: snapshotFallbackCatalog(), sourceMode: 'offline-fallback' };
  }

  const listLiveStorefrontCatalog: LiveToolExecutors['listLiveStorefrontCatalog'] =
    async () => {
      const res = await fetchLiveStorefrontCatalog();
      return { items: res.items, sourceMode: res.sourceMode };
    };

  const calculateVerifiedSize: LiveToolExecutors['calculateVerifiedSize'] = async (
    input,
  ) => {
    const productSlug = input.productSlug ?? 'ao-blazer-linen-dang-suong';
    const [bffRes, liveCatalog] = await Promise.all([
      bffClient.postStorefrontJson<Record<string, unknown>>(
        '/bff/v1/storefront/size-recommend',
        {
          ...(input.productId ? { productId: input.productId } : {}),
          ...(input.productSlug ? { productSlug: input.productSlug } : { productSlug }),
          heightCm: input.heightCm,
          weightKg: input.weightKg,
          ...(input.bustCm != null ? { bustCm: input.bustCm } : {}),
          ...(input.waistCm != null ? { waistCm: input.waistCm } : {}),
          ...(input.hipCm != null ? { hipCm: input.hipCm } : {}),
          ...(input.shoulderCm != null ? { shoulderCm: input.shoulderCm } : {}),
          fitPreference: input.fitPreference ?? FitPreference.REGULAR,
        },
        undefined,
        6_000,
      ),
      fetchLiveStorefrontCatalog(),
    ]);

    const matchedLiveProduct =
      liveCatalog.items.find(
        (p) =>
          (input.productSlug && p.slug === input.productSlug) ||
          (input.productId && p.productId === input.productId) ||
          p.slug === productSlug,
      ) ?? liveCatalog.items[0];

    if (bffRes.ok && bffRes.data) {
      const d = redactStorefrontPayload(bffRes.data);
      const rawSize = asString(d.recommendedSize, SizeCode.M).toUpperCase();
      const recommendedSize: SizeCode = VALID_SIZE_SET.has(rawSize)
        ? (rawSize as SizeCode)
        : SizeCode.M;

      const rawAlts = Array.isArray(d.alternatives)
        ? (d.alternatives as Array<Record<string, unknown>>)
        : [];
      const alternatives = rawAlts
        .map((a) => {
          const code = asString(a.sizeCode, '').toUpperCase();
          return VALID_SIZE_SET.has(code)
            ? {
                sizeCode: code as SizeCode,
                reason: asString(a.reason, `Lựa chọn thay thế Size ${code}.`),
              }
            : null;
        })
        .filter((x): x is { sizeCode: SizeCode; reason: string } => x !== null);

      const rawFitZones = Array.isArray(d.fitZones)
        ? (d.fitZones as Array<Record<string, unknown>>).map((z) => ({
            zone: asString(z.zone, 'CHEST'),
            labelVi: asString(z.labelVi ?? z.label, 'Ngực'),
            status: asString(z.status, 'PERFECT'),
            statusVi: asString(z.statusVi, 'Vừa vặn'),
            easeCm: asNumber(z.easeCm, 0),
          }))
        : undefined;

      const fitNotes = Array.isArray(d.fitNotes)
        ? d.fitNotes.map((n) => String(n)).filter(Boolean)
        : Array.isArray(d.rationaleLines)
          ? (d.rationaleLines as unknown[]).map((n) => String(n)).filter(Boolean)
          : [asString(d.rationale, `Khuyến nghị Size ${recommendedSize} theo bảng thông số thực tế.`)];

      const rawFitStats =
        d.fitStats && typeof d.fitStats === 'object' && !Array.isArray(d.fitStats)
          ? (d.fitStats as ProductFitStatsDto)
          : null;

      return redactStorefrontPayload({
        productId: asString(d.productId, matchedLiveProduct?.productId ?? input.productId ?? FLAGSHIP_PRODUCT_ID),
        productSlug: asString(d.productSlug, matchedLiveProduct?.slug ?? productSlug),
        recommendedSize,
        confidence: Math.min(1, Math.max(0, asNumber(d.confidence, 0.85))),
        crowdAdjusted: Boolean(d.crowdAdjusted),
        crowdAdjustmentReason:
          typeof d.crowdAdjustmentReason === 'string' && d.crowdAdjustmentReason.trim()
            ? d.crowdAdjustmentReason.trim()
            : null,
        fitNotes,
        fitStats: rawFitStats,
        alternatives,
        citations: [
          {
            sourceId: 'live_catalog_size_advisor',
            title: 'Live AI Size Advisor · Bảng thông số thực & Verified Fit Reviews',
            snippet: fitNotes[0] ?? `Size ${recommendedSize} tính theo ${input.heightCm}cm/${input.weightKg}kg.`,
            score: 1,
          },
        ],
        ...(rawFitZones && rawFitZones.length > 0 ? { fitZones: rawFitZones } : {}),
        recommendedProducts: matchedLiveProduct
          ? [toRecommendedProduct(matchedLiveProduct, recommendedSize)]
          : [],
        sourceMode: 'live-bff' as const,
      });
    }

    const fallback = executeTier0VerifiedSize(input, {
      productId: matchedLiveProduct?.productId ?? input.productId ?? FLAGSHIP_PRODUCT_ID,
      productSlug: matchedLiveProduct?.slug ?? productSlug,
      stretchLevel: matchedLiveProduct?.stretchLevel ?? 'NONE',
      fitType: matchedLiveProduct?.fitType ?? 'REGULAR',
      fitStats: matchedLiveProduct?.fitStats ?? null,
    });
    return redactStorefrontPayload({
      ...fallback,
      recommendedProducts: matchedLiveProduct
        ? [toRecommendedProduct(matchedLiveProduct, fallback.recommendedSize)]
        : [],
      sourceMode: 'offline-fallback' as const,
    });
  };

  const searchCatalogAndSizeGuide: LiveToolExecutors['searchCatalogAndSizeGuide'] =
    async (input) => {
      const [{ items: liveCatalog, sourceMode }, ragRes] = await Promise.all([
        fetchLiveStorefrontCatalog(),
        ragService.retrieveStorefront(`bảng size ${input.query} ${input.occasion ?? ''}`, 2),
      ]);

      const citations: GroundedCitation[] =
        ragRes.status === 'GROUNDED' && ragRes.citations.length > 0
          ? ragRes.citations
          : [
              {
                sourceId: 'rag_doc_03_size_chart_tops_blazers',
                title: 'Quy chuẩn bảng size Áo Sơ Mi, Áo Kiểu & Blazer Atelier (XS–XL)',
                snippet: 'Size XS (40–46kg), S (46–52kg), M (52–58kg), L (58–65kg), XL (65–74kg).',
                score: 0.03,
              },
            ];

      let recommendedSize = input.preferredSize?.toUpperCase();
      let sizeChartSummary: string | undefined;
      if (input.heightCm !== undefined && input.weightKg !== undefined) {
        const sizeRec = await calculateVerifiedSize({
          productSlug: liveCatalog[0]?.slug ?? 'ao-blazer-linen-dang-suong',
          heightCm: input.heightCm,
          weightKg: input.weightKg,
          fitPreference: FitPreference.REGULAR,
        });
        recommendedSize = sizeRec.recommendedSize;
        sizeChartSummary = sizeRec.fitNotes[0];
      } else if (!recommendedSize) {
        recommendedSize = recommendSizeFromBody(input.heightCm, input.weightKg);
      }

      const foldedQuery = foldViSearch(input.query);
      const queryTokens = foldedQuery
        .split(' ')
        .filter((t) => t.length >= 2 && !['size', 'cho', 'minh', 'toi', 'tim', 'voi', 'con', 'hang', 'tu', 'van'].includes(t));

      const scored = liveCatalog
        .filter((item) => {
          if (input.maxPriceVnd && item.minPriceVnd > input.maxPriceVnd) {
            return false;
          }
          if (
            input.preferredSize &&
            VALID_SIZE_SET.has(input.preferredSize.toUpperCase()) &&
            !item.inStockSizes.includes(input.preferredSize.toUpperCase() as SizeCode)
          ) {
            return false;
          }
          if (input.occasion && item.occasionSlugs.length > 0 && !item.occasionSlugs.includes(input.occasion)) {
            return false;
          }
          return true;
        })
        .map((item) => {
          const hay = foldViSearch(
            `${item.name} ${item.categorySlug} ${item.fabricComposition} ${item.occasionSlugs.join(' ')} ${item.description}`,
          );
          let score = item.isTryonEnabled ? 1 : 0;
          for (const tok of queryTokens) {
            if (hay.includes(tok)) score += 2;
          }
          if (
            recommendedSize &&
            VALID_SIZE_SET.has(recommendedSize) &&
            item.inStockSizes.includes(recommendedSize as SizeCode)
          ) {
            score += 1.5;
          }
          return { item, score };
        })
        .sort((a, b) => b.score - a.score);

      const selected = (scored.length > 0 ? scored.map((s) => s.item) : liveCatalog).slice(
        0,
        Math.max(1, Math.min(12, input.limit ?? 5)),
      );

      return redactStorefrontPayload({
        items: selected.map((item) => ({
          productId: item.productId,
          slug: item.slug,
          name: item.name,
          fabric: item.fabricComposition,
          priceVnd: item.minPriceVnd,
          availableSizes: item.inStockSizes.map((s) => String(s)),
          fitType: item.fitType ?? 'REGULAR',
          tryOnEnabled: item.isTryonEnabled,
        })),
        recommendedProducts: selected.map((item) =>
          toRecommendedProduct(item, recommendedSize),
        ),
        recommendedSize,
        sizeChartSummary,
        fitAdvice: sizeChartSummary
          ? `Kích cỡ gợi ý là Size ${recommendedSize}. ${sizeChartSummary}`
          : `Dựa trên thông tin quý khách cung cấp, kích cỡ phù hợp là Size ${recommendedSize}. Các thiết kế lụa tơ tằm và linen hữu cơ may sẵn tại TryVibe được chuẩn hóa phom dáng Việt.`,
        citations,
        sourceMode,
      });
    };

  const searchInStockOutfits: LiveToolExecutors['searchInStockOutfits'] = async (
    input,
  ) => {
    const { items: liveCatalog, sourceMode } = await fetchLiveStorefrontCatalog();
    let tier0Res = executeTier0SearchInStockOutfits(input, liveCatalog);

    // If strict all-token query match returned 0, relax query to occasion/size/budget + best keyword score
    if (tier0Res.items.length === 0) {
      const relaxed = executeTier0SearchInStockOutfits(
        { ...input, query: undefined },
        liveCatalog,
      );
      if (relaxed.items.length > 0) {
        tier0Res = relaxed;
      } else if (input.occasion) {
        tier0Res = executeTier0SearchInStockOutfits(
          { ...input, query: undefined, occasion: undefined },
          liveCatalog,
        );
      }
    }

    const byId = new Map(liveCatalog.map((c) => [c.productId, c]));
    const recommendedProducts = tier0Res.items
      .map((it) => {
        const full = byId.get(it.productId);
        if (full) {
          return toRecommendedProduct(full, input.size);
        }
        return {
          productId: it.productId,
          slug: it.slug,
          name: it.name,
          categorySlug: it.categorySlug,
          priceVnd: it.minPriceVnd,
          minPriceVnd: it.minPriceVnd,
          ...(input.size ? { recommendedSize: input.size } : {}),
          availableSizes: it.inStockSizes.map((s) => String(s)),
          inStockSizes: it.inStockSizes.map((s) => String(s)),
          fabric: 'Lụa tơ tằm & Linen TryVibe',
          fitType: 'REGULAR' as const,
          isTryonEnabled: it.isTryonEnabled,
          lookbookMainUrl: it.lookbookMainUrl,
          thumbnailUrl: it.lookbookMainUrl,
        };
      })
      .slice(0, input.limit ?? 6);

    const citations: GroundedCitation[] =
      sourceMode === 'live-bff'
        ? [
            {
              sourceId: 'storefront_live_catalog_inventory',
              title: 'Kho sản phẩm còn hàng trực tiếp tại TryVibe Fashion Store',
              snippet: `Tìm thấy ${tier0Res.totalMatched} thiết kế còn hàng khớp tiêu chí lọc hiện tại.`,
              score: 1,
            },
          ]
        : tier0Res.citations;

    return redactStorefrontPayload({
      items: tier0Res.items,
      recommendedProducts,
      totalMatched: tier0Res.totalMatched,
      appliedFilters: tier0Res.appliedFilters,
      citations,
      sourceMode,
    });
  };

  const getOutfitCompatibilityAdvice: LiveToolExecutors['getOutfitCompatibilityAdvice'] =
    async (input) => {
      const [{ items: liveCatalog, sourceMode }, ragRes] = await Promise.all([
        fetchLiveStorefrontCatalog(),
        ragService.retrieveStorefront(
          `phối đồ combo set ${input.occasion ?? 'công sở'} ${input.season ?? ''}`,
          2,
        ),
      ]);

      const selectedSet = new Set(input.selectedProductIds);
      const selectedItems = liveCatalog.filter(
        (p) => selectedSet.has(p.productId) || selectedSet.has(p.slug),
      );
      const selectedSlots = new Set(selectedItems.map((p) => inferSlotCategory(p)));

      const pairingCandidates = liveCatalog
        .filter((p) => !selectedSet.has(p.productId) && !selectedSet.has(p.slug))
        .map((p) => {
          const slot = inferSlotCategory(p);
          let score = 0;
          if (!selectedSlots.has(slot)) score += 3;
          if (input.occasion && p.occasionSlugs.includes(input.occasion)) score += 2.5;
          if (input.season && p.seasonSlugs.includes(input.season)) score += 1.5;
          if (p.isTryonEnabled) score += 1;
          return { item: p, slot, score };
        })
        .sort((a, b) => b.score - a.score)
        .slice(0, 3);

      const comboCount = Math.max(2, input.selectedProductIds.length + 1);
      const comboDiscountPct = comboCount >= 3 ? 10 : 5;

      const citations: GroundedCitation[] =
        ragRes.status === 'GROUNDED' && ragRes.citations.length > 0
          ? ragRes.citations
          : [
              {
                sourceId: 'rag_doc_12_combo_payment_delivery',
                title: 'Ưu đãi Phối đồ Combo Set, Thanh toán VietQR & Giao hàng Hỏa tốc',
                snippet: 'Combo từ 2 món giảm 5%, từ 3 món giảm 10% tại Mix & Match Outfit Studio.',
                score: 0.03,
              },
            ];

      const suggestedPairings =
        pairingCandidates.length > 0
          ? pairingCandidates.map(({ item, slot }) => ({
              productId: item.productId,
              name: item.name,
              slotCategory: slot,
              reason: `Chất liệu ${item.fabricComposition} phối hài hòa theo tinh thần Quiet Luxury${input.occasion ? ` cho dịp ${input.occasion}` : ''}.`,
            }))
          : [
              {
                productId: 'prod_quan_tay_04',
                name: 'Quần Tây Ống Suông Xếp Ly Đôi',
                slotCategory: 'BOTTOM' as const,
                reason: 'Cân bằng phom dáng thanh lịch khi kết hợp cùng áo lụa hoặc blazer linen.',
              },
            ];

      const recommendedProducts = [
        ...selectedItems,
        ...pairingCandidates.map((c) => c.item),
      ]
        .slice(0, 4)
        .map((item) => toRecommendedProduct(item));

      return redactStorefrontPayload({
        compatibilityScore: selectedItems.length > 0 ? 94 : 91,
        colorHarmonyNote:
          'Bảng màu Quiet Luxury (Trắng Ngà Ivory, Cát Ngà, Espresso & Ánh Đồng Gold) tạo độ tương phản trang nhã và dễ ứng dụng.',
        fabricPairingNote:
          'Kết hợp chất liệu đứng phom (Linen hữu cơ / Wool pha) cùng bề mặt rủ mịn (Lụa tơ tằm Bảo Lộc / Satin) giúp tôn dáng và giữ sự thoáng nhẹ.',
        comboDiscountPct,
        suggestedPairings,
        recommendedProducts,
        citations,
        sourceMode,
      });
    };

  const getCustomerOrdersAndRmaStatus: LiveToolExecutors['getCustomerOrdersAndRmaStatus'] =
    async (input, caller) => {
      if (!caller.bearerToken) {
        return {
          authenticated: false,
          orders: [],
          summary:
            'Quý khách vui lòng đăng nhập tài khoản thành viên TryVibe Fashion Store để tra cứu đơn hàng cá nhân và trạng thái yêu cầu đổi size RMA.',
          sourceMode: 'unauthenticated',
        };
      }

      const path = input.orderCode
        ? `/bff/v1/storefront/orders/${encodeURIComponent(input.orderCode)}`
        : `/bff/v1/storefront/orders/me?limit=${encodeURIComponent(String(input.limit ?? 5))}`;

      const bffRes = await bffClient.getStorefrontJson<unknown>(
        path,
        { 'x-portal-scope': 'STOREFRONT' },
        5_000,
      );
      if (!bffRes.ok) {
        if (bffRes.status === 401 || bffRes.status === 403) {
          return {
            authenticated: false,
            orders: [],
            summary:
              'Phiên đăng nhập chưa hợp lệ hoặc đã hết hạn. Quý khách vui lòng đăng nhập lại để xem đơn hàng của mình.',
            sourceMode: 'unauthenticated',
          };
        }
        return {
          authenticated: true,
          orders: [],
          summary:
            'Hiện hệ thống tra cứu đơn hàng đang tạm bận. Quý khách có thể kiểm tra trực tiếp tại mục Tài khoản → Đơn hàng của tôi.',
          sourceMode: 'offline-fallback',
        };
      }

      const rawList = input.orderCode
        ? bffRes.data && typeof bffRes.data === 'object' && !Array.isArray(bffRes.data)
          ? [bffRes.data as Record<string, unknown>]
          : []
        : asArray<Record<string, unknown>>(bffRes.data, ['items', 'orders', 'data']);

      const orders = rawList
        .slice(0, input.limit ?? 5)
        .map((raw) => hydrateStorefrontCustomerOrderRow(redactStorefrontPayload(raw)));

      const summary =
        orders.length > 0
          ? `Tìm thấy ${orders.length} đơn hàng của quý khách: ${orders
              .map((o) => formatCustomerOrderSummaryLine(o))
              .join('; ')}.`
          : input.orderCode
            ? `Không tìm thấy đơn hàng mang mã ${input.orderCode} thuộc tài khoản hiện tại.`
            : 'Tài khoản của quý khách hiện chưa có đơn hàng nào.';

      return redactStorefrontPayload({
        authenticated: true,
        orders,
        summary,
        sourceMode: 'live-bff' as const,
      });
    };

  const evaluateCustomerSizeExchange: LiveToolExecutors['evaluateCustomerSizeExchange'] =
    async (rawInput, caller) => {
      if (!caller.bearerToken) {
        return {
          authenticated: false,
          ok: false,
          statusCode: 401,
          evaluation: null,
          errorCode: ErrorCode.UNAUTHORIZED,
          errorMessage: 'Quý khách cần đăng nhập để tra cứu tự động đơn hàng và tồn kho đổi size.',
          sourceMode: 'unauthenticated',
        };
      }

      const parsedInput = EvaluateSizeExchangeRequestSchema.safeParse(rawInput);
      const sanitizedPayload: EvaluateSizeExchangeRequest = parsedInput.success
        ? parsedInput.data
        : {};

      const bffRes = await bffClient.postStorefrontJson<unknown>(
        '/bff/v1/storefront/chat/evaluate-size-exchange',
        sanitizedPayload,
        { 'x-portal-scope': 'STOREFRONT' },
        6_000,
      );

      if (!bffRes.ok) {
        if (bffRes.status === 401) {
          return {
            authenticated: false,
            ok: false,
            statusCode: 401,
            evaluation: null,
            errorCode: bffRes.errorCode ?? ErrorCode.UNAUTHORIZED,
            errorMessage:
              bffRes.errorMessage ??
              'Phiên đăng nhập chưa hợp lệ hoặc đã hết hạn. Quý khách vui lòng đăng nhập lại để kiểm tra đổi size.',
            sourceMode: 'unauthenticated',
          };
        }
        if (bffRes.status === 403 || bffRes.status === 404) {
          return {
            authenticated: true,
            ok: false,
            statusCode: bffRes.status,
            evaluation: null,
            errorCode: bffRes.errorCode ?? ErrorCode.NOT_FOUND,
            errorMessage: bffRes.errorMessage,
            sourceMode: 'live-bff',
          };
        }
        return {
          authenticated: true,
          ok: false,
          statusCode: bffRes.status || 503,
          evaluation: null,
          errorCode: bffRes.errorCode ?? ErrorCode.DEPENDENCY_UNAVAILABLE,
          errorMessage: bffRes.errorMessage,
          sourceMode: 'offline-fallback',
        };
      }

      const cleanData = redactStorefrontPayload(bffRes.data);
      const validated = EvaluateSizeExchangeResponseSchema.safeParse(cleanData);
      if (!validated.success) {
        return {
          authenticated: true,
          ok: false,
          statusCode: 502,
          evaluation: null,
          errorCode: ErrorCode.INTERNAL_ERROR,
          errorMessage: 'Dữ liệu đánh giá đổi size từ hệ thống không đúng định dạng chuẩn.',
          sourceMode: 'offline-fallback',
        };
      }

      return redactStorefrontPayload({
        authenticated: true,
        ok: true,
        statusCode: 200,
        evaluation: validated.data,
        sourceMode: 'live-bff' as const,
      });
    };

  const reconcileOrderPaymentStatus: LiveToolExecutors['reconcileOrderPaymentStatus'] =
    async (rawInput, caller) => {
      const parsed = ReconcileOrderPaymentInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          blocked: false,
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Mã đơn hàng không hợp lệ để đối soát thanh toán.',
          reconciliation: null,
          summary: 'Vui lòng cung cấp mã đơn hàng hợp lệ (ví dụ ORD-2026-000001) để đối soát.',
          sourceMode: 'offline-fallback',
        };
      }

      const normalizedOrderCode = parsed.data.orderCode.trim().toUpperCase();
      const isGuestCaller = !caller.bearerToken;

      // Defense-in-Depth Guest Scope Lock: NEVER invoke BFF on missing or mismatched verifiedOrderCode!
      if (isGuestCaller) {
        const guestToken = caller.guestOrderToken?.trim() ?? '';
        const verifiedCode = caller.verifiedOrderCode?.trim().toUpperCase() ?? '';
        if (!guestToken || !verifiedCode) {
          return {
            ok: false,
            blocked: true,
            code: 'GUEST_ORDER_VERIFICATION_REQUIRED',
            message:
              'Vui lòng xác thực mã OTP 6 số gửi tới email đơn hàng ngay trong khung chat để đối soát trạng thái thanh toán.',
            reconciliation: null,
            summary:
              'Quý khách không cần đăng ký tài khoản — chỉ cần xác thực mã OTP 6 số cho đơn hàng ngay trong khung chat để đối soát thanh toán.',
            sourceMode: 'unauthenticated',
          };
        }
        if (normalizedOrderCode !== verifiedCode) {
          return {
            ok: false,
            blocked: true,
            code: 'GUEST_ORDER_SCOPE_MISMATCH',
            message: 'Phiên khách vãng lai chỉ được đối soát đúng mã đơn đã xác thực OTP.',
            reconciliation: null,
            summary: 'Phiên khách vãng lai chỉ được đối soát đúng mã đơn đã xác thực OTP.',
            sourceMode: 'scope-blocked',
          };
        }
      }

      const extraHeaders: Record<string, string> = {
        'x-portal-scope': 'STOREFRONT',
      };
      if (isGuestCaller) {
        if (caller.guestOrderToken) {
          extraHeaders[HTTP_HEADERS.GUEST_ORDER_TOKEN] = caller.guestOrderToken.trim();
        }
        if (caller.guestSessionId) {
          extraHeaders[HTTP_HEADERS.GUEST_SESSION_ID] = caller.guestSessionId.trim();
        }
        if (caller.verifiedOrderCode) {
          extraHeaders[HTTP_HEADERS.VERIFIED_ORDER_CODE] =
            caller.verifiedOrderCode.trim().toUpperCase();
        }
      }

      const bffRes = await bffClient.getStorefrontJson<OrderPaymentReconciliation>(
        `/bff/v1/storefront/chat/orders/${encodeURIComponent(normalizedOrderCode)}/reconcile`,
        extraHeaders,
        5_000,
      );

      if (!bffRes.ok || !bffRes.data) {
        if (bffRes.errorCode === 'GUEST_ORDER_SCOPE_MISMATCH') {
          return {
            ok: false,
            blocked: true,
            code: 'GUEST_ORDER_SCOPE_MISMATCH',
            message: 'Phiên khách vãng lai chỉ được đối soát đúng mã đơn đã xác thực OTP.',
            reconciliation: null,
            summary: 'Phiên khách vãng lai chỉ được đối soát đúng mã đơn đã xác thực OTP.',
            sourceMode: 'scope-blocked',
          };
        }
        if (bffRes.status === 401 || bffRes.status === 403) {
          return {
            ok: false,
            blocked: true,
            code: bffRes.errorCode ?? ErrorCode.FORBIDDEN,
            message:
              bffRes.errorMessage ??
              'Phiên xác thực đơn hàng đã hết hạn hoặc không khớp chủ sở hữu.',
            reconciliation: null,
            summary:
              'Phiên xác thực đơn hàng đã hết hạn hoặc không hợp lệ. Quý khách vui lòng xác thực lại OTP hoặc đăng nhập để tiếp tục.',
            sourceMode: 'unauthenticated',
          };
        }
        return {
          ok: false,
          blocked: false,
          code: bffRes.errorCode ?? ErrorCode.DEPENDENCY_UNAVAILABLE,
          message:
            bffRes.errorMessage ??
            'Hệ thống đối soát thanh toán đang tạm bận.',
          reconciliation: null,
          summary: `Hiện chưa thể kết nối đối soát trực tuyến cho đơn ${normalizedOrderCode}. Quý khách có thể tải biên lai chuyển khoản lên khung chat để chuyên viên CSKH kiểm tra ngay.`,
          sourceMode: 'offline-fallback',
        };
      }

      const clean = redactStorefrontPayload(bffRes.data);
      const summaryParts = [
        `Kết quả đối soát đơn **${clean.orderCode}**: trạng thái đơn **${clean.orderStatus}**, thanh toán **${clean.paymentStatus}**${clean.paymentMethod ? ` (${clean.paymentMethod})` : ''}.`,
        `Số tiền cần thanh toán: ${formatVnd(clean.expectedAmountVnd)} · Đã ghi nhận: ${formatVnd(clean.paidAmountVnd)}${clean.discrepancyVnd !== 0 ? ` (chênh lệch ${formatVnd(clean.discrepancyVnd)})` : ''}.`,
      ];
      if (clean.isLatePaymentNeedsRefund) {
        summaryParts.push(
          'Hệ thống ghi nhận thanh toán trễ sau khi đơn đã hủy — cần CSKH & Kế toán hỗ trợ hoàn tiền.',
        );
      }
      if (clean.rmaSummary && clean.rmaSummary.count > 0) {
        summaryParts.push(
          `RMA hiện có ${clean.rmaSummary.count} yêu cầu (trạng thái mới nhất: ${clean.rmaSummary.latestStatus ?? 'N/A'}).`,
        );
      }
      if (clean.recommendedAction) {
        summaryParts.push(`Khuyến nghị: ${clean.recommendedAction}`);
      }

      return redactStorefrontPayload({
        ok: true,
        blocked: false,
        reconciliation: clean,
        summary: summaryParts.join(' '),
        sourceMode: 'live-bff' as const,
      });
    };

  const suggestNhapAiFromTryOnDemand: LiveToolExecutors['suggestNhapAiFromTryOnDemand'] =
    async (rawInput, _callerRoles) => {
      const parsedInput = SuggestNhapAiFromTryOnDemandInputSchema.parse(rawInput ?? {});
      const limit = parsedInput.limit;
      const supplierId = parsedInput.supplierId ?? config.defaultSupplierId;
      const warehouseCode = parsedInput.warehouseCode;
      const nowIso = new Date().toISOString();

      let sourceMode: 'live-ai-tryon' | 'offline-fallback' = 'offline-fallback';
      let generatedAt = nowIso;
      let signals: TryOnDemandSignalItem[] = [];
      const modelStylingCountBySku = new Map<string, number>();

      try {
        const targetUrl = `${config.aiTryonServiceUrl}/v1/tryon/demand-signals?limit=${encodeURIComponent(String(limit))}`;
        const response = await fetch(targetUrl, {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            ...(config.internalServiceSecret
              ? { 'x-internal-secret': config.internalServiceSecret }
              : {}),
          },
          signal: AbortSignal.timeout(4_000),
        });

        if (response.ok) {
          const json: unknown = await response.json();
          const candidate =
            json &&
            typeof json === 'object' &&
            !Array.isArray(json) &&
            (json as Record<string, unknown>).data &&
            typeof (json as Record<string, unknown>).data === 'object'
              ? (json as Record<string, unknown>).data
              : json;
          if (
            candidate &&
            typeof candidate === 'object' &&
            Array.isArray((candidate as Record<string, unknown>).signals)
          ) {
            for (const rawSig of (candidate as Record<string, unknown>).signals as Array<
              Record<string, unknown>
            >) {
              if (!rawSig || typeof rawSig !== 'object') continue;
              const sc = asString(rawSig.skuCode ?? rawSig.sku_code);
              const msc = asNumber(
                rawSig.modelStylingDemandCount ?? rawSig.model_styling_demand_count,
                0,
              );
              if (sc && msc > 0) {
                modelStylingCountBySku.set(sc.toUpperCase(), msc);
              }
            }
          }
          const validated = TryOnDemandSignalsResponseSchema.safeParse(candidate);
          if (validated.success) {
            sourceMode = 'live-ai-tryon';
            generatedAt = validated.data.generatedAt;
            signals = validated.data.signals;
          }
        }
      } catch {
        // Graceful offline fallback when services/ai-tryon:4009 is offline or unreachable
      }

      if (sourceMode === 'offline-fallback' && signals.length === 0) {
        signals = [
          {
            spuId: FLAGSHIP_PRODUCT_ID,
            title: 'Áo Blazer Linen Dáng Suông',
            skuCode: FLAGSHIP_SIZE_M_SKU_CODE,
            colorName: 'Kem Ngà',
            size: 'M',
            tryonCount: 42,
            stockQty: 3,
            demandRatio: 14,
            recommendedQty: 30,
            priority: 'CRITICAL',
            draftCode: 'NHAP_AI-AOBLLI-M',
          },
          {
            spuId: '50863e07-0006-47a0-8bc9-4f076498f5c3',
            title: 'Áo Polo Nam Dệt Kim Bông Ai Cập',
            skuCode: 'AT-AOPODE-C1-M',
            colorName: 'Xanh Navy',
            size: 'M',
            tryonCount: 29,
            stockQty: 4,
            demandRatio: 7.25,
            recommendedQty: 20,
            priority: 'HIGH',
            draftCode: 'NHAP_AI-AOPODE-M',
          },
        ];
      }

      const skuFilterSet = parsedInput.skuCodes
        ? new Set(parsedInput.skuCodes.map((s) => s.trim().toUpperCase()))
        : null;

      const filteredSignals = signals
        .filter((item) => item.tryonCount >= parsedInput.minTryonCount)
        .filter((item) =>
          parsedInput.maxStockQty === undefined
            ? true
            : item.stockQty <= parsedInput.maxStockQty,
        )
        .filter((item) =>
          skuFilterSet ? skuFilterSet.has(item.skuCode.trim().toUpperCase()) : true,
        )
        .slice(0, limit);

      const proposals = filteredSignals.map((sig) => {
        const normalizedDraftCode = sig.draftCode.startsWith('NHAP_AI')
          ? sig.draftCode
          : `NHAP_AI-${sig.skuCode}`;
        const modelStylingDemandCount =
          modelStylingCountBySku.get(sig.skuCode.trim().toUpperCase()) ?? 0;
        const tryonDemandCount = sig.tryonCount + modelStylingDemandCount;
        const modelStylingNote =
          modelStylingDemandCount > 0
            ? ` (Nhu cầu cao từ Phối đồ trên Người mẫu & Thử đồ AI: ${modelStylingDemandCount} lượt phối đồ mẫu)`
            : '';
        const noteSuffix = parsedInput.operatorNote
          ? ` · Ghi chú: ${maskPii(parsedInput.operatorNote)}`
          : '';
        return {
          draftCode: normalizedDraftCode,
          spuId: sig.spuId,
          title: sig.title,
          skuCode: sig.skuCode,
          colorName: sig.colorName,
          size: sig.size,
          tryonCount: sig.tryonCount,
          modelStylingDemandCount,
          tryonDemandCount,
          stockQty: sig.stockQty,
          demandRatio: sig.demandRatio,
          recommendedQty: sig.recommendedQty,
          priority: sig.priority,
          rationale: `${sig.title} (${sig.colorName} · Size ${sig.size}) ghi nhận ${sig.tryonCount} lượt thử đồ AI${modelStylingNote} nhưng tồn kho chỉ còn ${sig.stockQty} sản phẩm (tỷ lệ cầu/tồn ${sig.demandRatio}x). Đề xuất nhập bổ sung ${sig.recommendedQty} chiếc dưới trạng thái NHAP_AI chờ duyệt${noteSuffix}.`,
        };
      });

      const totalRecommendedUnits = proposals.reduce(
        (sum, line) => sum + line.recommendedQty,
        0,
      );

      const citations = await ragService.resolveCitations(
        'Quy trình đề xuất phiếu nhập hàng NHAP_AI HITL từ tín hiệu thử đồ ảo Try-On',
        {
          sourceId: 'rag_doc_nhap_ai_hitl_sop',
          title: 'SOP Đề xuất nhập hàng NHAP_AI từ Phễu Tín Hiệu Phòng Thử Đồ AI',
          snippet:
            'Mọi đề xuất nhập hàng tự động từ tín hiệu Try-On mang tiền tố NHAP_AI và bắt buộc Quản trị viên / Quản lý kho phê duyệt (HITL) trước khi phát hành PO chính thức.',
          score: 0.041,
        },
      );

      const summary =
        proposals.length > 0
          ? `Đã tổng hợp ${proposals.length} mã SKU thử đồ cao / tồn kho thấp (${totalRecommendedUnits} sản phẩm đề xuất nhập) từ ${sourceMode === 'live-ai-tryon' ? 'dịch vụ AI Try-On trực tiếp (:4009)' : 'bộ đệm an toàn khi AI Try-On ngoại tuyến'}. Toàn bộ phiếu giữ trạng thái NHAP_AI chờ Quản trị viên phê duyệt (HITL).`
          : `Hiện chưa có SKU nào khớp ngưỡng lọc thử đồ cao / tồn kho thấp (${sourceMode}). Không tạo dòng đề xuất NHAP_AI dư thừa.`;

      const enforced = enforceHumanInTheLoop({
        proposalId: `NHAP_AI-${randomUUID().slice(0, 8).toUpperCase()}`,
        draftPrefix: 'NHAP_AI' as const,
        status: 'NHAP_AI' as const,
        requiresHumanApproval: true as const,
        createdByActorType: 'AI_COPILOT' as const,
        supplierId,
        warehouseCode,
        generatedAt,
        sourceMode,
        totalRecommendedUnits,
        signals: filteredSignals,
        proposals,
        approveEndpoint: '/api/v1/admin/procurement/purchase-orders',
        summary,
        citations,
      });

      return enforced;
    };

  return {
    validateGarmentImage,
    getTryOnDemandAnalytics,
    getInventoryHealth,
    suggestNhapAiFromTryOnDemand,
    findSkuByProductName,
    createPurchaseOrderDraft,
    analyzeRefundAndSizing,
    createClearanceCampaignDraft,
    calculateVerifiedSize,
    listLiveStorefrontCatalog,
    searchCatalogAndSizeGuide,
    searchInStockOutfits,
    getOutfitCompatibilityAdvice,
    getCustomerOrdersAndRmaStatus,
    evaluateCustomerSizeExchange,
    reconcileOrderPaymentStatus,
    adminBiHitl,
  };
}

export function registerAtelierMcpTools(
  harness: AiSecurityHarness,
  bffClient: BffPassThroughClient,
  ragService: CopilotRagService,
  executors: LiveToolExecutors,
): McpServer {
  const { toolRegistry } = harness;

  // --------------------------------------------------------------------------
  // Admin Tool 1: validate_and_process_garment_image (MUTATING_DRAFT)
  // --------------------------------------------------------------------------
  const validateSchema = McpToolSchemas[McpToolName.VALIDATE_AND_PROCESS_GARMENT_IMAGE];
  toolRegistry.register(
    {
      name: validateSchema.name,
      description: validateSchema.description,
      classification: validateSchema.mode,
      scope: validateSchema.audience,
      allowedRoles: [Role.SUPER_ADMIN, Role.CATALOG_AI_OPERATOR],
      requiredPermissions: validateSchema.requiredPermissions,
      inputSchema: ValidateAndProcessGarmentImageInputSchema,
      outputSchema: ValidateAndProcessGarmentImageOutputSchema,
      handler: async (input) => {
        const res = await executors.validateGarmentImage(input);
        return {
          draftAssetId: res.draftAssetId,
          productId: res.productId,
          isValid: res.isValid,
          qualityScore: res.qualityScore,
          detectedAspectRatio: res.detectedAspectRatio,
          hasTransparentBackground: res.hasTransparentBackground,
          suggestedGarmentCategory: res.suggestedGarmentCategory,
          normalizedPreviewKey: res.normalizedPreviewKey,
          autoAttachAsTryOnGarment: res.autoAttachAsTryOnGarment,
          requiresHumanApproval: res.requiresHumanApproval,
          status: res.status,
          warnings: res.warnings,
        };
      },
    },
    { override: true },
  );

  // --------------------------------------------------------------------------
  // Admin Tool 2: get_tryon_demand_signals (READ_ONLY)
  // --------------------------------------------------------------------------
  const signalsSchema = McpToolSchemas[McpToolName.GET_TRYON_DEMAND_SIGNALS];
  toolRegistry.register(
    {
      name: signalsSchema.name,
      description: signalsSchema.description,
      classification: signalsSchema.mode,
      scope: signalsSchema.audience,
      allowedRoles: [
        Role.SUPER_ADMIN,
        Role.CATALOG_AI_OPERATOR,
        Role.WAREHOUSE_MANAGER,
      ],
      requiredPermissions: signalsSchema.requiredPermissions,
      inputSchema: GetTryOnDemandSignalsInputSchema,
      outputSchema: GetTryOnDemandSignalsOutputSchema,
      handler: async (input, ctx) => {
        const roles = ctx.roles as readonly Role[];
        const analytics = await executors.getTryOnDemandAnalytics(input, roles);
        return {
          periodDays: analytics.periodDays,
          generatedAt: analytics.generatedAt,
          signals: analytics.signals.slice(0, input.limit).map((s) => ({
            productId: s.productId,
            productName: s.productName,
            skuCode: s.skuCode,
            size: s.size,
            tryOnSessions: s.tryOnSessions,
            addToCartCount: s.addToCartCount,
            currentAvailableQty: s.currentAvailableQty,
            tryOnToCartRatePct: s.tryOnToCartRatePct,
            stockoutRisk: s.stockoutRisk,
            ...(s.cost_price !== undefined ? { cost_price: s.cost_price } : {}),
          })),
          summary: analytics.summary,
          citations: analytics.citations,
        };
      },
    },
    { override: true },
  );

  // --------------------------------------------------------------------------
  // Admin Stage 4 HITL Tool: suggest_nhap_ai_from_tryon_demand (MUTATING_DRAFT)
  // --------------------------------------------------------------------------
  toolRegistry.register(
    {
      name: SUGGEST_NHAP_AI_TRYON_DEMAND_TOOL_NAME,
      description:
        'Fetch high-tryon / low-stock demand signals from AI Try-On (/v1/tryon/demand-signals) and format an NHAP_AI replenishment proposal locked for Admin HITL approval.',
      classification: 'MUTATING_DRAFT',
      scope: 'ADMIN',
      allowedRoles: [
        Role.SUPER_ADMIN,
        Role.WAREHOUSE_MANAGER,
        Role.CATALOG_AI_OPERATOR,
      ],
      requiredPermissions: [
        Permission.TRYON_SIGNALS_READ,
        Permission.COPILOT_ACCESS,
      ],
      inputSchema: SuggestNhapAiFromTryOnDemandInputSchema,
      outputSchema: SuggestNhapAiFromTryOnDemandOutputSchema,
      handler: async (input, ctx) => {
        const roles = ctx.roles as readonly Role[];
        return executors.suggestNhapAiFromTryOnDemand(input, roles);
      },
    },
    { override: true },
  );

  // --------------------------------------------------------------------------
  // Admin Tool 3: create_purchase_order_draft (MUTATING_DRAFT, locked NHAP_AI)
  // --------------------------------------------------------------------------
  const poSchema = McpToolSchemas[McpToolName.CREATE_PURCHASE_ORDER_DRAFT];
  toolRegistry.register(
    {
      name: poSchema.name,
      description: poSchema.description,
      classification: poSchema.mode,
      scope: poSchema.audience,
      allowedRoles: [Role.SUPER_ADMIN, Role.WAREHOUSE_MANAGER],
      requiredPermissions: poSchema.requiredPermissions,
      inputSchema: CreatePurchaseOrderDraftInputSchema,
      outputSchema: CreatePurchaseOrderDraftOutputSchema,
      handler: async (input, ctx) => {
        const roles = ctx.roles as readonly Role[];
        const po = await executors.createPurchaseOrderDraft(
          {
            supplierId: input.supplierId,
            warehouseCode: input.warehouseId,
            expectedDeliveryDate: input.expectedDeliveryDate,
            rationale: input.rationale,
            items: input.items.map((item) => ({
              skuCode: item.skuCode,
              quantity: item.quantity,
              unitCostVnd: item.unitCostVnd,
            })),
          },
          roles,
        );
        return {
          draftId: po.draftId,
          status: po.status,
          requiresHumanApproval: po.requiresHumanApproval,
          createdByActorType: po.createdByActorType,
          supplierId: po.supplierId,
          warehouseId: po.warehouseCode,
          expectedDeliveryDate: po.expectedDeliveryDate,
          totalQuantity: po.totalQuantity,
          ...(po.estimatedCostVnd !== undefined
            ? { estimatedCostVnd: po.estimatedCostVnd }
            : {}),
          items: po.items.map((i) => ({
            skuCode: i.skuCode,
            quantity: i.quantity,
            ...(i.cost_price !== undefined ? { cost_price: i.cost_price } : {}),
          })),
          rationale: po.rationale,
          createdAt: po.createdAt,
        };
      },
    },
    { override: true },
  );

  // --------------------------------------------------------------------------
  // Admin Tool 4: analyze_refund_and_sizing_issues (READ_ONLY)
  // --------------------------------------------------------------------------
  const refundSchema = McpToolSchemas[McpToolName.ANALYZE_REFUND_AND_SIZING_ISSUES];
  toolRegistry.register(
    {
      name: refundSchema.name,
      description: refundSchema.description,
      classification: refundSchema.mode,
      scope: refundSchema.audience,
      allowedRoles: [Role.SUPER_ADMIN, Role.ORDER_STAFF],
      requiredPermissions: refundSchema.requiredPermissions,
      inputSchema: AnalyzeRefundAndSizingIssuesInputSchema,
      outputSchema: AnalyzeRefundAndSizingIssuesOutputSchema,
      handler: async (input, ctx) => {
        const roles = ctx.roles as readonly Role[];
        const analysis = await executors.analyzeRefundAndSizing(input, roles);
        return {
          periodDays: analysis.periodDays,
          analyzedRmaCount: analysis.analyzedRmaCount,
          returnRatePct: analysis.returnRatePct,
          dominantIssue: analysis.dominantIssue,
          affectedSkus: analysis.affectedSkus.map((item) => ({
            productId: item.productId,
            skuCode: item.skuCode,
            exchangeCount: item.exchangeCount,
            dominantReason: item.dominantReason,
          })),
          recommendations: analysis.recommendations,
          citations: analysis.citations,
        };
      },
    },
    { override: true },
  );

  // --------------------------------------------------------------------------
  // 8 New Admin Copilot BI Read-Only & 100% HITL Propose-Only Tools
  // --------------------------------------------------------------------------
  const adminBiHitl =
    executors.adminBiHitl ?? new AdminBiHitlService(bffClient, ragService);

  const topSellingSchema = McpToolSchemas[McpToolName.ADMIN_GET_TOP_SELLING_PRODUCTS];
  toolRegistry.register(
    {
      name: topSellingSchema.name,
      description: topSellingSchema.description,
      classification: topSellingSchema.mode,
      scope: topSellingSchema.audience,
      allowedRoles: [...ADMIN_PORTAL_ROLES],
      requiredPermissions: topSellingSchema.requiredPermissions,
      inputSchema: AdminGetTopSellingProductsInputSchema,
      outputSchema: AdminGetTopSellingProductsOutputSchema,
      handler: async (input, ctx) =>
        adminBiHitl.executeAdminGetTopSellingProducts(input, {
          bearerToken: ctx.jwtToken ?? '',
          userId: ctx.userId,
          roles: ctx.roles as readonly Role[],
          correlationId: ctx.correlationId,
        }),
    },
    { override: true },
  );

  const revPnlSchema = McpToolSchemas[McpToolName.ADMIN_GET_REVENUE_PNL_CHART];
  toolRegistry.register(
    {
      name: revPnlSchema.name,
      description: revPnlSchema.description,
      classification: revPnlSchema.mode,
      scope: revPnlSchema.audience,
      allowedRoles: [...ADMIN_PORTAL_ROLES],
      requiredPermissions: revPnlSchema.requiredPermissions,
      inputSchema: AdminGetRevenuePnlChartInputSchema,
      outputSchema: AdminGetRevenuePnlChartOutputSchema,
      handler: async (input, ctx) =>
        adminBiHitl.executeAdminGetRevenuePnlChart(input, {
          bearerToken: ctx.jwtToken ?? '',
          userId: ctx.userId,
          roles: ctx.roles as readonly Role[],
          correlationId: ctx.correlationId,
        }),
    },
    { override: true },
  );

  const bottlenecksSchema =
    McpToolSchemas[McpToolName.ADMIN_GET_OPERATIONAL_BOTTLENECKS_DIGEST];
  toolRegistry.register(
    {
      name: bottlenecksSchema.name,
      description: bottlenecksSchema.description,
      classification: bottlenecksSchema.mode,
      scope: bottlenecksSchema.audience,
      allowedRoles: [...ADMIN_PORTAL_ROLES],
      requiredPermissions: bottlenecksSchema.requiredPermissions,
      inputSchema: AdminGetOperationalBottlenecksInputSchema,
      outputSchema: AdminGetOperationalBottlenecksOutputSchema,
      handler: async (input, ctx) =>
        adminBiHitl.executeAdminGetOperationalBottlenecks(input, {
          bearerToken: ctx.jwtToken ?? '',
          userId: ctx.userId,
          roles: ctx.roles as readonly Role[],
          correlationId: ctx.correlationId,
        }),
    },
    { override: true },
  );

  const proposeRestockSchema = McpToolSchemas[McpToolName.ADMIN_PROPOSE_RESTOCK_PO];
  toolRegistry.register(
    {
      name: proposeRestockSchema.name,
      description: proposeRestockSchema.description,
      classification: proposeRestockSchema.mode,
      scope: proposeRestockSchema.audience,
      allowedRoles: [...ADMIN_PORTAL_ROLES],
      requiredPermissions: proposeRestockSchema.requiredPermissions,
      inputSchema: AdminProposeRestockPoInputSchema,
      outputSchema: AdminAiProposalToolOutputSchema,
      handler: async (input, ctx) =>
        (
          await adminBiHitl.executeAdminProposeRestockPo(input, {
            bearerToken: ctx.jwtToken ?? '',
            userId: ctx.userId,
            roles: ctx.roles as readonly Role[],
            correlationId: ctx.correlationId,
          })
        ).proposal,
    },
    { override: true },
  );

  const proposeTransferSchema =
    McpToolSchemas[McpToolName.ADMIN_PROPOSE_STOCK_TRANSFER];
  toolRegistry.register(
    {
      name: proposeTransferSchema.name,
      description: proposeTransferSchema.description,
      classification: proposeTransferSchema.mode,
      scope: proposeTransferSchema.audience,
      allowedRoles: [...ADMIN_PORTAL_ROLES],
      requiredPermissions: proposeTransferSchema.requiredPermissions,
      inputSchema: AdminProposeStockTransferInputSchema,
      outputSchema: AdminAiProposalToolOutputSchema,
      handler: async (input, ctx) =>
        (
          await adminBiHitl.executeAdminProposeStockTransfer(input, {
            bearerToken: ctx.jwtToken ?? '',
            userId: ctx.userId,
            roles: ctx.roles as readonly Role[],
            correlationId: ctx.correlationId,
          })
        ).proposal,
    },
    { override: true },
  );

  const proposePromoSchema =
    McpToolSchemas[McpToolName.ADMIN_PROPOSE_PROMOTION_OR_CLEARANCE];
  toolRegistry.register(
    {
      name: proposePromoSchema.name,
      description: proposePromoSchema.description,
      classification: proposePromoSchema.mode,
      scope: proposePromoSchema.audience,
      allowedRoles: [...ADMIN_PORTAL_ROLES],
      requiredPermissions: proposePromoSchema.requiredPermissions,
      inputSchema: AdminProposePromotionOrClearanceInputSchema,
      outputSchema: AdminAiProposalToolOutputSchema,
      handler: async (input, ctx) =>
        (
          await adminBiHitl.executeAdminProposePromotionOrClearance(input, {
            bearerToken: ctx.jwtToken ?? '',
            userId: ctx.userId,
            roles: ctx.roles as readonly Role[],
            correlationId: ctx.correlationId,
          })
        ).proposal,
    },
    { override: true },
  );

  const proposeRmaSchema =
    McpToolSchemas[McpToolName.ADMIN_PROPOSE_RMA_OR_REFUND_RESOLUTION];
  toolRegistry.register(
    {
      name: proposeRmaSchema.name,
      description: proposeRmaSchema.description,
      classification: proposeRmaSchema.mode,
      scope: proposeRmaSchema.audience,
      allowedRoles: [...ADMIN_PORTAL_ROLES],
      requiredPermissions: proposeRmaSchema.requiredPermissions,
      inputSchema: AdminProposeRmaOrRefundInputSchema,
      outputSchema: AdminAiProposalToolOutputSchema,
      handler: async (input, ctx) =>
        (
          await adminBiHitl.executeAdminProposeRmaOrRefundResolution(input, {
            bearerToken: ctx.jwtToken ?? '',
            userId: ctx.userId,
            roles: ctx.roles as readonly Role[],
            correlationId: ctx.correlationId,
          })
        ).proposal,
    },
    { override: true },
  );

  const proposeCatalogRagSchema =
    McpToolSchemas[McpToolName.ADMIN_PROPOSE_CATALOG_OR_RAG_GOVERNANCE];
  toolRegistry.register(
    {
      name: proposeCatalogRagSchema.name,
      description: proposeCatalogRagSchema.description,
      classification: proposeCatalogRagSchema.mode,
      scope: proposeCatalogRagSchema.audience,
      allowedRoles: [...ADMIN_PORTAL_ROLES],
      requiredPermissions: proposeCatalogRagSchema.requiredPermissions,
      inputSchema: AdminProposeCatalogOrRagInputSchema,
      outputSchema: AdminAiProposalToolOutputSchema,
      handler: async (input, ctx) =>
        (
          await adminBiHitl.executeAdminProposeCatalogOrRagGovernance(input, {
            bearerToken: ctx.jwtToken ?? '',
            userId: ctx.userId,
            roles: ctx.roles as readonly Role[],
            correlationId: ctx.correlationId,
          })
        ).proposal,
    },
    { override: true },
  );

  // --------------------------------------------------------------------------
  // Customer Read-Only Tools (Phase 0 + Phase 3 Tier-0 + Live BFF Storefront)
  // --------------------------------------------------------------------------
  const catalogSchema = McpToolSchemas[McpToolName.SEARCH_CATALOG_AND_SIZE_GUIDE];
  toolRegistry.register(
    {
      name: catalogSchema.name,
      description: catalogSchema.description,
      classification: catalogSchema.mode,
      scope: catalogSchema.audience,
      allowedRoles: [Role.CUSTOMER, ...ADMIN_PORTAL_ROLES],
      requiredPermissions: catalogSchema.requiredPermissions,
      inputSchema: SearchCatalogAndSizeGuideInputSchema,
      outputSchema: SearchCatalogAndSizeGuideOutputSchema,
      handler: async (input) => {
        const res = await executors.searchCatalogAndSizeGuide(input);
        return {
          items: res.items,
          recommendedSize: res.recommendedSize,
          fitAdvice: res.fitAdvice,
          citations: res.citations,
        };
      },
    },
    { override: true },
  );

  const outfitSchema = McpToolSchemas[McpToolName.GET_OUTFIT_COMPATIBILITY_ADVICE];
  toolRegistry.register(
    {
      name: outfitSchema.name,
      description: outfitSchema.description,
      classification: outfitSchema.mode,
      scope: outfitSchema.audience,
      allowedRoles: [Role.CUSTOMER, ...ADMIN_PORTAL_ROLES],
      requiredPermissions: outfitSchema.requiredPermissions,
      inputSchema: GetOutfitCompatibilityAdviceInputSchema,
      outputSchema: GetOutfitCompatibilityAdviceOutputSchema,
      handler: async (input) => {
        const res = await executors.getOutfitCompatibilityAdvice(input);
        return {
          compatibilityScore: res.compatibilityScore,
          colorHarmonyNote: res.colorHarmonyNote,
          fabricPairingNote: res.fabricPairingNote,
          comboDiscountPct: res.comboDiscountPct,
          suggestedPairings: res.suggestedPairings,
          citations: res.citations,
        };
      },
    },
    { override: true },
  );

  // Register Phase 3 Tier-0 Read-Only Customer tools with live BFF catalog DI (fallback to snapshot when offline)
  registerPhase3CustomerTools(toolRegistry, {
    resolveCatalog: async () => (await executors.listLiveStorefrontCatalog()).items,
  });

  const calcSizeSchema = McpToolSchemas[McpToolName.CALCULATE_VERIFIED_SIZE];
  toolRegistry.register(
    {
      name: calcSizeSchema.name,
      description: calcSizeSchema.description,
      classification: calcSizeSchema.mode,
      scope: calcSizeSchema.audience,
      allowedRoles: [Role.CUSTOMER, ...ADMIN_PORTAL_ROLES],
      requiredPermissions: calcSizeSchema.requiredPermissions,
      inputSchema: CalculateVerifiedSizeInputSchema,
      outputSchema: CalculateVerifiedSizeOutputSchema,
      handler: async (input) => {
        const res = await executors.calculateVerifiedSize(input);
        return {
          productId: res.productId,
          productSlug: res.productSlug,
          recommendedSize: res.recommendedSize,
          confidence: res.confidence,
          crowdAdjusted: res.crowdAdjusted,
          crowdAdjustmentReason: res.crowdAdjustmentReason,
          fitNotes: res.fitNotes,
          fitStats: res.fitStats ?? null,
          alternatives: res.alternatives,
          citations: res.citations,
        };
      },
    },
    { override: true },
  );

  const inStockSchema = McpToolSchemas[McpToolName.SEARCH_IN_STOCK_OUTFITS];
  toolRegistry.register(
    {
      name: inStockSchema.name,
      description: inStockSchema.description,
      classification: inStockSchema.mode,
      scope: inStockSchema.audience,
      allowedRoles: [Role.CUSTOMER, ...ADMIN_PORTAL_ROLES],
      requiredPermissions: inStockSchema.requiredPermissions,
      inputSchema: SearchInStockOutfitsInputSchema,
      outputSchema: SearchInStockOutfitsOutputSchema,
      handler: async (input) => {
        const res = await executors.searchInStockOutfits(input);
        return {
          items: res.items,
          totalMatched: res.totalMatched,
          appliedFilters: res.appliedFilters,
          citations: res.citations,
        };
      },
    },
    { override: true },
  );

  // Customer Read-Only Order & RMA lookup (strictly requires authenticated CUSTOMER Bearer JWT)
  toolRegistry.register(
    {
      name: CUSTOMER_ORDERS_RMA_TOOL_NAME,
      description:
        'Read-only lookup of the authenticated customer personal order history and RMA exchange status via /bff/v1/storefront/orders/me.',
      classification: 'READ_ONLY',
      scope: 'CUSTOMER',
      allowedRoles: [Role.CUSTOMER, ...ADMIN_PORTAL_ROLES],
      requiredPermissions: [],
      inputSchema: GetCustomerOrdersRmaInputSchema,
      outputSchema: GetCustomerOrdersRmaOutputSchema,
      handler: async (input, ctx) => {
        const res = await executors.getCustomerOrdersAndRmaStatus(input, {
          userId: ctx.userId,
          bearerToken: ctx.jwtToken ?? '',
          roles: ctx.roles as readonly Role[],
        });
        return {
          authenticated: res.authenticated,
          orders: res.orders,
          summary: res.summary,
        };
      },
    },
    { override: true },
  );

  // Customer Read-Only Post-Delivery Size Exchange Evaluation (strictly via BFF JWT Pass-Through)
  const evaluateSizeExchangeSchema =
    McpToolSchemas[McpToolName.EVALUATE_CUSTOMER_SIZE_EXCHANGE];
  toolRegistry.register(
    {
      name: evaluateSizeExchangeSchema.name,
      description: evaluateSizeExchangeSchema.description,
      classification: evaluateSizeExchangeSchema.mode,
      scope: evaluateSizeExchangeSchema.audience,
      allowedRoles: [Role.CUSTOMER, ...ADMIN_PORTAL_ROLES],
      requiredPermissions: evaluateSizeExchangeSchema.requiredPermissions,
      inputSchema: EvaluateSizeExchangeRequestSchema,
      outputSchema: EvaluateSizeExchangeResponseSchema,
      handler: async (input, ctx) => {
        const res = await executors.evaluateCustomerSizeExchange(input, {
          userId: ctx.userId,
          bearerToken: ctx.jwtToken ?? '',
          roles: ctx.roles as readonly Role[],
        });
        if (res.ok && res.evaluation) {
          return res.evaluation;
        }
        return {
          resolutionStatus: SizeExchangeResolutionStatus.NO_DELIVERED_ORDERS,
          card: {
            type: 'SIZE_EXCHANGE_CARD' as const,
            resolutionStatus: SizeExchangeResolutionStatus.NO_DELIVERED_ORDERS,
            availableQty: 0,
            sameColorInStock: false,
            isFreeSize: false,
            boundaryReached: false,
            boundaryDirection: null,
            remainingReturnDays: null,
            daysSinceDelivery: null,
            exchangeWindowDays: 7,
            remainingExchangeableQty: 0,
            priceDifferenceVnd: 0,
            fitDirection: input.fitDirection ?? null,
            selectableItems: [],
            alternativeSizesInStock: [],
            alternativeColorsInStock: [],
            policySummaryVi:
              res.errorMessage ??
              'Hiện chưa tìm thấy đơn hàng đã giao đủ điều kiện đổi size.',
          },
          reasonCode: res.errorCode ?? 'NO_DELIVERED_ORDERS',
          summaryVi:
            res.errorMessage ??
            'Hiện chưa tìm thấy đơn hàng đã giao đủ điều kiện đổi size.',
        };
      },
    },
    { override: true },
  );

  // Customer Read-Only Order & Payment Reconciliation (supports auth CUSTOMER + OTP-verified Guest)
  toolRegistry.register(
    {
      name: RECONCILE_ORDER_PAYMENT_TOOL_NAME,
      description:
        'Read-only reconciliation of order status, SePay/VietQR payment status, paid vs expected VND amount, and RMA summary for the authenticated customer or OTP-verified guest order code.',
      classification: 'READ_ONLY',
      scope: 'CUSTOMER',
      allowedRoles: [Role.CUSTOMER, ...ADMIN_PORTAL_ROLES],
      requiredPermissions: [],
      inputSchema: ReconcileOrderPaymentInputSchema,
      outputSchema: ReconcileOrderPaymentOutputSchema,
      handler: async (input, ctx) => {
        const res = await executors.reconcileOrderPaymentStatus(input, {
          userId: ctx.userId,
          bearerToken: ctx.jwtToken ?? '',
          roles: ctx.roles as readonly Role[],
        });
        return {
          ok: res.ok,
          blocked: res.blocked,
          code: res.code,
          message: res.message,
          reconciliation: res.reconciliation,
          summary: res.summary,
        };
      },
    },
    { override: true },
  );

  void bffClient;
  void ragService;

  // --------------------------------------------------------------------------
  // Register matching definitions on @modelcontextprotocol/sdk McpServer
  // --------------------------------------------------------------------------
  const mcpServer = new McpServer({
    name: 'atelier-mcp-copilot',
    version: '3.0.0',
  });

  const registerSdkTool = (
    name: string,
    description: string,
    shape: Record<string, unknown>,
    scope: 'ADMIN' | 'CUSTOMER',
  ): void => {
    mcpServer.tool(
      name,
      description,
      shape as Parameters<McpServer['tool']>[2],
      async (args: Record<string, unknown>) => {
        const ctx = harness.jwtContext.get();
        if (!ctx) {
          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify({ error: 'Missing JWT pass-through context' }),
              },
            ],
            isError: true,
          };
        }
        const res = await harness.invoke(
          {
            toolName: name,
            arguments: { ...args },
            scope,
          },
          ctx,
        );
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(res) }],
          isError: !res.ok,
        };
      },
    );
  };

  registerSdkTool(
    McpToolName.VALIDATE_AND_PROCESS_GARMENT_IMAGE,
    validateSchema.description,
    ValidateAndProcessGarmentImageInputSchema.shape,
    'ADMIN',
  );
  registerSdkTool(
    McpToolName.GET_TRYON_DEMAND_SIGNALS,
    signalsSchema.description,
    GetTryOnDemandSignalsInputSchema.shape,
    'ADMIN',
  );
  registerSdkTool(
    SUGGEST_NHAP_AI_TRYON_DEMAND_TOOL_NAME,
    'Fetch high-tryon / low-stock demand signals from AI Try-On (/v1/tryon/demand-signals) and format an NHAP_AI inventory replenishment proposal for Admin HITL approval.',
    SuggestNhapAiFromTryOnDemandInputSchema.shape,
    'ADMIN',
  );
  registerSdkTool(
    McpToolName.CREATE_PURCHASE_ORDER_DRAFT,
    poSchema.description,
    CreatePurchaseOrderDraftInputSchema.shape,
    'ADMIN',
  );
  registerSdkTool(
    McpToolName.ANALYZE_REFUND_AND_SIZING_ISSUES,
    refundSchema.description,
    AnalyzeRefundAndSizingIssuesInputSchema.shape,
    'ADMIN',
  );
  registerSdkTool(
    McpToolName.ADMIN_GET_TOP_SELLING_PRODUCTS,
    topSellingSchema.description,
    AdminGetTopSellingProductsInputSchema.shape,
    'ADMIN',
  );
  registerSdkTool(
    McpToolName.ADMIN_GET_REVENUE_PNL_CHART,
    revPnlSchema.description,
    AdminGetRevenuePnlChartInputSchema.shape,
    'ADMIN',
  );
  registerSdkTool(
    McpToolName.ADMIN_GET_OPERATIONAL_BOTTLENECKS_DIGEST,
    bottlenecksSchema.description,
    AdminGetOperationalBottlenecksInputSchema.shape,
    'ADMIN',
  );
  registerSdkTool(
    McpToolName.ADMIN_PROPOSE_RESTOCK_PO,
    proposeRestockSchema.description,
    AdminProposeRestockPoInputSchema.shape,
    'ADMIN',
  );
  registerSdkTool(
    McpToolName.ADMIN_PROPOSE_STOCK_TRANSFER,
    proposeTransferSchema.description,
    AdminProposeStockTransferInputSchema.shape,
    'ADMIN',
  );
  registerSdkTool(
    McpToolName.ADMIN_PROPOSE_PROMOTION_OR_CLEARANCE,
    proposePromoSchema.description,
    AdminProposePromotionOrClearanceInputSchema.shape,
    'ADMIN',
  );
  registerSdkTool(
    McpToolName.ADMIN_PROPOSE_RMA_OR_REFUND_RESOLUTION,
    proposeRmaSchema.description,
    AdminProposeRmaOrRefundInputSchema.shape,
    'ADMIN',
  );
  registerSdkTool(
    McpToolName.ADMIN_PROPOSE_CATALOG_OR_RAG_GOVERNANCE,
    proposeCatalogRagSchema.description,
    AdminProposeCatalogOrRagInputSchema.shape,
    'ADMIN',
  );
  registerSdkTool(
    McpToolName.SEARCH_CATALOG_AND_SIZE_GUIDE,
    catalogSchema.description,
    SearchCatalogAndSizeGuideInputSchema.shape,
    'CUSTOMER',
  );
  registerSdkTool(
    McpToolName.GET_OUTFIT_COMPATIBILITY_ADVICE,
    outfitSchema.description,
    GetOutfitCompatibilityAdviceInputSchema.shape,
    'CUSTOMER',
  );
  registerSdkTool(
    McpToolName.CALCULATE_VERIFIED_SIZE,
    McpToolSchemas[McpToolName.CALCULATE_VERIFIED_SIZE].description,
    CalculateVerifiedSizeInputSchema._def.schema.shape,
    'CUSTOMER',
  );
  registerSdkTool(
    McpToolName.SEARCH_IN_STOCK_OUTFITS,
    McpToolSchemas[McpToolName.SEARCH_IN_STOCK_OUTFITS].description,
    SearchInStockOutfitsInputSchema.shape,
    'CUSTOMER',
  );
  registerSdkTool(
    RECONCILE_ORDER_PAYMENT_TOOL_NAME,
    'Read-only reconciliation of order status, payment status, expected vs paid amount, and RMA summary.',
    ReconcileOrderPaymentInputSchema.shape,
    'CUSTOMER',
  );
  registerSdkTool(
    McpToolName.EVALUATE_CUSTOMER_SIZE_EXCHANGE,
    evaluateSizeExchangeSchema.description,
    EvaluateSizeExchangeRequestSchema.shape,
    'CUSTOMER',
  );

  return mcpServer;
}
