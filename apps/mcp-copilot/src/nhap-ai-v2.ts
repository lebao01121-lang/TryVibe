import {
  BiGmroiBand,
  ErrorCode,
  NhapAiV2PricingSource,
  asStr,
  classifyGmroiBand,
  type ClearanceOddSizeCandidate,
  type NhapAiV2AppliedMoqTier,
  type NhapAiV2ItemRecommendation,
} from '@atelier/contracts';

export const MISSING_SUPPLIER_COST_CONFIG_CODE = ErrorCode.MISSING_SUPPLIER_COST_CONFIG;
export const DEFAULT_MIN_MARGIN_GUARD_PCT = 15;
export const DEFAULT_TARGET_COVER_DAYS = 21;
export const DEFAULT_ROP_Z_SCORE = 1.65;
export const DEFAULT_AP_CREDIT_LIMIT_VND = 500_000_000;
export const ODD_SIZE_SET: ReadonlySet<string> = new Set(['XS', 'XL', 'XXL', '2XL', '3XL']);

const SLA_TIER_RANK: Readonly<Record<string, number>> = {
  A: 4,
  B: 3,
  C: 2,
  D: 1,
};

export interface NhapAiV2PriceTierInput {
  minQty: number;
  maxQty: number | null;
  unitCostVnd: number;
}

export interface NhapAiV2SupplierOptionInput {
  supplierId: string;
  supplierCode?: string;
  supplierName: string;
  slaTier?: 'A' | 'B' | 'C' | 'D';
  onTimeInFullPct?: number;
  leadTimeDays: number;
  moq: number;
  isPreferred: boolean;
  baseUnitCostVnd?: number;
  apBalanceDueVnd?: number;
  apCreditLimitVnd?: number;
  priceTiers: NhapAiV2PriceTierInput[];
}

export interface NhapAiV2SkuInputRow {
  skuId: string;
  skuCode: string;
  productId?: string;
  productName?: string;
  sizeCode?: string;
  warehouseCode: string;
  availableQty: number;
  inTransitQty: number;
  openPoQty: number;
  avgDailySales: number;
  sigmaDailyDemand: number;
  ropUnits?: number;
  doiDays: number | null;
  strPct: number;
  leadTimeDays: number;
  zScore: number;
  gmroi?: number;
  gmroiBand: BiGmroiBand;
  capitalPriority?: boolean;
  weightedAvgCostVnd?: number;
  lastGrnUnitCostVnd?: number | null;
  retailPriceVnd?: number;
  tryonCount7d?: number;
  modelStylingDemandCount?: number;
  tryonToCartRatePct?: number;
  tryonToOrderRatePct?: number;
  tryonVelocityMultiplier?: number;
  unmetDemandCount?: number;
  chatbotDemandCount?: number;
  aging61PlusQty?: number;
  aging90PlusQty?: number;
  apBalanceDueVnd?: number;
  apCreditLimitVnd?: number;
  suppliers: NhapAiV2SupplierOptionInput[];
}

export interface InventoryHealthCandidateInputRow {
  skuId: string;
  skuCode: string;
  productId?: string;
  productName: string;
  sizeCode: string;
  warehouseCode: string;
  availableQty: number;
  strPct: number;
  doiDays: number | null;
  agingDaysMax: number;
  aging0To30Qty: number;
  aging31To60Qty: number;
  aging61To90Qty: number;
  aging90PlusQty: number;
  agingValue61To90Vnd?: number;
  agingValue90PlusVnd?: number;
  gmroi?: number;
  gmroiBand: BiGmroiBand;
  deadStockClearanceCandidate: boolean;
  weightedAvgCostVnd?: number;
  retailPriceVnd?: number;
}

function asNum(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function normalizeSlaTier(raw: unknown): 'A' | 'B' | 'C' | 'D' | undefined {
  const s = asStr(raw).toUpperCase();
  if (s === 'A' || s === 'B' || s === 'C' || s === 'D') return s;
  return undefined;
}

function normalizeGmroiBand(raw: unknown, gmroi?: number): BiGmroiBand {
  const s = asStr(raw).toUpperCase();
  if (
    s === BiGmroiBand.EXCELLENT ||
    s === BiGmroiBand.HEALTHY ||
    s === BiGmroiBand.WATCH ||
    s === BiGmroiBand.LOW
  ) {
    return s;
  }
  if (gmroi !== undefined && Number.isFinite(gmroi)) {
    return classifyGmroiBand(gmroi);
  }
  return BiGmroiBand.WATCH;
}

export function inferSizeCodeFromSku(skuCode: string): string {
  const parts = skuCode.trim().toUpperCase().split('-');
  const last = parts[parts.length - 1];
  if (last && ['XS', 'S', 'M', 'L', 'XL', 'XXL', '2XL', '3XL', 'FREESIZE'].includes(last)) {
    return last;
  }
  return 'M';
}

export function computeTryOnVelocityMultiplier(params: {
  tryonCount7d: number;
  modelStylingDemandCount?: number;
  tryonToCartRatePct?: number;
  tryonToOrderRatePct?: number;
  liveVideoSnapshots?: number;
  unmetDemandCount?: number;
}): number {
  const safeTryon7d = Math.max(0, Math.floor(params.tryonCount7d || 0));
  const safeModelStyling = Math.max(0, Math.floor(params.modelStylingDemandCount ?? 0));
  const safeAtcPct = Math.max(0, Math.min(100, Number(params.tryonToCartRatePct ?? 0) || 0));
  const safeOrderPct = Math.max(0, Math.min(100, Number(params.tryonToOrderRatePct ?? 0) || 0));
  const safeSnapshots = Math.max(0, Math.floor(params.liveVideoSnapshots ?? 0));
  const safeUnmet = Math.max(0, Math.floor(params.unmetDemandCount ?? 0));

  const effectiveTryonVolume = safeTryon7d + safeSnapshots + safeModelStyling;
  const rawVolumeBoost = Math.min(0.35, 0.085 * Math.log1p(effectiveTryonVolume));
  const volumeBoost =
    safeAtcPct >= 10 || safeOrderPct > 0 || safeSnapshots >= 2 || safeModelStyling >= 2
      ? rawVolumeBoost
      : effectiveTryonVolume > 0
        ? rawVolumeBoost * 0.35
        : 0;

  const conversionBoost =
    effectiveTryonVolume > 0
      ? Math.min(0.3, (safeAtcPct / 100) * 0.22 + (safeOrderPct / 100) * 0.35)
      : 0;

  const modelStylingIntentBoost =
    safeModelStyling > 0 ? Math.min(0.15, 0.045 * Math.log1p(safeModelStyling)) : 0;

  const unmetBoost = Math.min(0.25, 0.065 * Math.log1p(safeUnmet));
  const bounded = Math.max(
    1.0,
    Math.min(1.8, 1.0 + volumeBoost + conversionBoost + modelStylingIntentBoost + unmetBoost),
  );
  return Number(bounded.toFixed(3));
}

function parsePriceTiers(raw: unknown): NhapAiV2PriceTierInput[] {
  if (!Array.isArray(raw)) return [];
  const tiers: NhapAiV2PriceTierInput[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const minQty = asNum(rec.minQty ?? rec.min_qty);
    const maxQty = asNum(rec.maxQty ?? rec.max_qty);
    const unitCostVnd = asNum(rec.unitCostVnd ?? rec.unit_cost_vnd);
    if (minQty !== undefined && minQty > 0 && unitCostVnd !== undefined && unitCostVnd > 0) {
      tiers.push({
        minQty: Math.floor(minQty),
        maxQty: maxQty !== undefined && maxQty > 0 ? Math.floor(maxQty) : null,
        unitCostVnd: Math.round(unitCostVnd),
      });
    }
  }
  return tiers.sort((a, b) => a.minQty - b.minQty);
}

function parseSupplierOption(rec: Record<string, unknown>): NhapAiV2SupplierOptionInput | null {
  const supplierId = asStr(rec.supplierId ?? rec.supplier_id ?? rec.id);
  if (!supplierId) return null;
  const priceTiers = parsePriceTiers(rec.priceTiers ?? rec.price_tiers ?? rec.supplierPriceTiers ?? rec.supplier_price_tiers);
  const moq = Math.max(1, Math.floor(asNum(rec.moq) ?? 1));
  const leadTimeDays = Math.max(1, Math.floor(asNum(rec.leadTimeDays ?? rec.lead_time_days) ?? 7));
  return {
    supplierId,
    supplierCode: asStr(rec.supplierCode ?? rec.supplier_code ?? rec.code) || undefined,
    supplierName: asStr(rec.supplierName ?? rec.supplier_name ?? rec.name, 'Nhà cung cấp Atelier'),
    slaTier: normalizeSlaTier(rec.slaTier ?? rec.sla_tier ?? rec.computedTier ?? rec.computed_tier),
    onTimeInFullPct: asNum(rec.onTimeInFullPct ?? rec.on_time_in_full_pct ?? rec.otifPct ?? rec.otif_pct),
    leadTimeDays,
    moq,
    isPreferred: Boolean(rec.isPreferred ?? rec.is_preferred),
    baseUnitCostVnd: asNum(rec.baseUnitCostVnd ?? rec.base_unit_cost_vnd),
    apBalanceDueVnd: asNum(rec.apBalanceDueVnd ?? rec.ap_balance_due_vnd ?? rec.balanceDueVnd ?? rec.balance_due_vnd),
    apCreditLimitVnd: asNum(rec.apCreditLimitVnd ?? rec.ap_credit_limit_vnd ?? rec.creditLimitVnd ?? rec.credit_limit_vnd),
    priceTiers,
  };
}

export function parseNhapAiInputsResponse(raw: unknown): NhapAiV2SkuInputRow[] {
  const rows: Array<Record<string, unknown>> = Array.isArray(raw)
    ? (raw as Array<Record<string, unknown>>)
    : raw && typeof raw === 'object'
      ? (['items', 'skus', 'inputs', 'data']
          .map((k) => (raw as Record<string, unknown>)[k])
          .find((v) => Array.isArray(v)) as Array<Record<string, unknown>> | undefined) ?? []
      : [];

  const parsed: NhapAiV2SkuInputRow[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const skuCode = asStr(row.skuCode ?? row.sku_code);
    const skuId = asStr(row.skuId ?? row.sku_id);
    if (!skuCode && !skuId) continue;

    const rawSuppliers = Array.isArray(row.suppliers ?? row.supplierOptions ?? row.supplier_options)
      ? ((row.suppliers ?? row.supplierOptions ?? row.supplier_options) as Array<Record<string, unknown>>)
      : [];
    const suppliers: NhapAiV2SupplierOptionInput[] = [];
    for (const s of rawSuppliers) {
      if (s && typeof s === 'object') {
        const opt = parseSupplierOption(s);
        if (opt) suppliers.push(opt);
      }
    }

    // Support flat preferred supplier fields when BFF/inventory returns single supplier columns directly on the SKU row
    if (suppliers.length === 0) {
      const flatSupId = asStr(
        row.preferredSupplierId ?? row.preferred_supplier_id ?? row.supplierId ?? row.supplier_id,
      );
      if (flatSupId) {
        suppliers.push({
          supplierId: flatSupId,
          supplierCode:
            asStr(
              row.preferredSupplierCode ??
                row.preferred_supplier_code ??
                row.supplierCode ??
                row.supplier_code,
            ) || undefined,
          supplierName: asStr(
            row.preferredSupplierName ??
              row.preferred_supplier_name ??
              row.supplierName ??
              row.supplier_name,
            'Nhà cung cấp Atelier',
          ),
          slaTier: normalizeSlaTier(
            row.preferredSupplierSlaTier ??
              row.preferred_supplier_sla_tier ??
              row.supplierSlaTier ??
              row.supplier_sla_tier ??
              row.slaTier ??
              row.sla_tier,
          ),
          onTimeInFullPct: asNum(
            row.preferredSupplierOtifPct ??
              row.preferred_supplier_otif_pct ??
              row.supplierOtifPct ??
              row.supplier_otif_pct ??
              row.onTimeInFullPct ??
              row.on_time_in_full_pct,
          ),
          leadTimeDays: Math.max(
            1,
            Math.floor(
              asNum(
                row.preferredSupplierLeadTimeDays ??
                  row.preferred_supplier_lead_time_days ??
                  row.leadTimeDays ??
                  row.lead_time_days,
              ) ?? 7,
            ),
          ),
          moq: Math.max(
            1,
            Math.floor(
              asNum(row.preferredSupplierMoq ?? row.preferred_supplier_moq ?? row.moq) ?? 1,
            ),
          ),
          isPreferred: true,
          baseUnitCostVnd: asNum(
            row.preferredSupplierBaseUnitCostVnd ??
              row.preferred_supplier_base_unit_cost_vnd ??
              row.baseUnitCostVnd ??
              row.base_unit_cost_vnd,
          ),
          apBalanceDueVnd: asNum(row.apBalanceDueVnd ?? row.ap_balance_due_vnd),
          apCreditLimitVnd: asNum(row.apCreditLimitVnd ?? row.ap_credit_limit_vnd),
          priceTiers: parsePriceTiers(
            row.priceTiers ?? row.price_tiers ?? row.supplierPriceTiers ?? row.supplier_price_tiers,
          ),
        });
      }
    }

    const gmroi = asNum(row.gmroi);
    const gmroiBand = normalizeGmroiBand(row.gmroiBand ?? row.gmroi_band, gmroi);
    const avgDailySales = Math.max(0, asNum(row.avgDailySales ?? row.avg_daily_sales) ?? 0);
    const availableQty = Math.max(0, Math.floor(asNum(row.availableQty ?? row.available_qty) ?? 0));
    const doiRaw = asNum(row.doiDays ?? row.doi_days);
    const agingQtyObj =
      row.agingQty && typeof row.agingQty === 'object'
        ? (row.agingQty as Record<string, unknown>)
        : row.aging_qty && typeof row.aging_qty === 'object'
          ? (row.aging_qty as Record<string, unknown>)
          : null;
    const parsedAging61To90 = asNum(
      agingQtyObj?.days61To90 ?? row.aging61To90Qty ?? row.aging_61_90_qty,
    );
    const parsedAging90Plus = asNum(
      agingQtyObj?.days90Plus ?? row.aging90PlusQty ?? row.aging_90_plus_qty,
    );
    const parsedAging61Plus =
      asNum(row.aging61PlusQty ?? row.aging_61_plus_qty) ??
      (parsedAging61To90 !== undefined || parsedAging90Plus !== undefined
        ? Math.max(0, Math.floor(parsedAging61To90 ?? 0)) +
          Math.max(0, Math.floor(parsedAging90Plus ?? 0))
        : undefined);

    parsed.push({
      skuId: skuId || skuCode,
      skuCode: skuCode || skuId,
      productId: asStr(row.productId ?? row.product_id) || undefined,
      productName: asStr(row.productName ?? row.product_name) || undefined,
      sizeCode: asStr(row.sizeCode ?? row.size_code ?? row.size) || inferSizeCodeFromSku(skuCode || skuId),
      warehouseCode: asStr(row.warehouseCode ?? row.warehouse_code, 'WH_HN_CENTRAL'),
      availableQty,
      inTransitQty: Math.max(0, Math.floor(asNum(row.inTransitQty ?? row.in_transit_qty) ?? 0)),
      openPoQty: Math.max(0, Math.floor(asNum(row.openPoQty ?? row.open_po_qty) ?? 0)),
      avgDailySales,
      sigmaDailyDemand: Math.max(0, asNum(row.sigmaDailyDemand ?? row.sigma_daily_demand) ?? 0),
      ropUnits: asNum(row.ropUnits ?? row.rop_units),
      doiDays:
        doiRaw !== undefined
          ? Math.max(0, Number(doiRaw.toFixed(1)))
          : avgDailySales > 0
            ? Number((availableQty / avgDailySales).toFixed(1))
            : null,
      strPct: Math.max(0, Math.min(100, asNum(row.strPct ?? row.str_pct) ?? 0)),
      leadTimeDays: Math.max(
        1,
        Math.floor(asNum(row.leadTimeDays ?? row.lead_time_days) ?? suppliers[0]?.leadTimeDays ?? 7),
      ),
      zScore: asNum(row.zScore ?? row.z_score) ?? DEFAULT_ROP_Z_SCORE,
      gmroi,
      gmroiBand,
      capitalPriority:
        row.capitalPriority !== undefined
          ? Boolean(row.capitalPriority)
          : row.capital_priority !== undefined
            ? Boolean(row.capital_priority)
            : undefined,
      weightedAvgCostVnd: asNum(
        row.weightedAvgCostVnd ?? row.weighted_avg_cost_vnd ?? row.wacVnd ?? row.wac_vnd,
      ),
      lastGrnUnitCostVnd:
        asNum(row.lastGrnUnitCostVnd ?? row.last_grn_unit_cost_vnd) ?? null,
      retailPriceVnd: asNum(row.retailPriceVnd ?? row.retail_price_vnd ?? row.salePriceVnd ?? row.basePriceVnd),
      tryonCount7d: asNum(row.tryonCount7d ?? row.tryon_count_7d),
      modelStylingDemandCount: asNum(
        row.modelStylingDemandCount ?? row.model_styling_demand_count,
      ),
      tryonToCartRatePct: asNum(row.tryonToCartRatePct ?? row.tryon_to_cart_rate_pct),
      tryonToOrderRatePct: asNum(row.tryonToOrderRatePct ?? row.tryon_to_order_rate_pct),
      tryonVelocityMultiplier: asNum(row.tryonVelocityMultiplier ?? row.tryon_velocity_multiplier),
      unmetDemandCount: asNum(row.unmetDemandCount ?? row.unmet_demand_count),
      chatbotDemandCount: asNum(
        row.chatbotDemandCount ??
          row.chatbot_demand_count ??
          row.chatUnmetDemandCount ??
          row.chat_unmet_demand_count,
      ),
      aging61PlusQty:
        parsedAging61Plus !== undefined ? Math.max(0, Math.floor(parsedAging61Plus)) : undefined,
      aging90PlusQty:
        parsedAging90Plus !== undefined ? Math.max(0, Math.floor(parsedAging90Plus)) : undefined,
      apBalanceDueVnd: asNum(row.apBalanceDueVnd ?? row.ap_balance_due_vnd),
      apCreditLimitVnd: asNum(row.apCreditLimitVnd ?? row.ap_credit_limit_vnd),
      suppliers,
    });
  }
  return parsed;
}

export function rankSuppliersBySlaAndOtif(
  suppliers: readonly NhapAiV2SupplierOptionInput[],
  explicitSupplierId?: string,
): NhapAiV2SupplierOptionInput[] {
  return [...suppliers].sort((a, b) => {
    if (explicitSupplierId) {
      const aExact = a.supplierId === explicitSupplierId ? 1 : 0;
      const bExact = b.supplierId === explicitSupplierId ? 1 : 0;
      if (bExact !== aExact) return bExact - aExact;
    }
    const aTier = SLA_TIER_RANK[(a.slaTier ?? '').toUpperCase()] ?? 0;
    const bTier = SLA_TIER_RANK[(b.slaTier ?? '').toUpperCase()] ?? 0;
    if (bTier !== aTier) return bTier - aTier;

    const aOtif = a.onTimeInFullPct ?? 0;
    const bOtif = b.onTimeInFullPct ?? 0;
    if (bOtif !== aOtif) return bOtif - aOtif;

    const aPref = a.isPreferred ? 1 : 0;
    const bPref = b.isPreferred ? 1 : 0;
    if (bPref !== aPref) return bPref - aPref;

    return a.leadTimeDays - b.leadTimeDays;
  });
}

export function matchSupplierPriceTier(
  priceTiers: readonly NhapAiV2PriceTierInput[],
  orderQty: number,
): NhapAiV2PriceTierInput | null {
  if (priceTiers.length === 0) return null;
  const qty = Math.max(1, Math.floor(orderQty));
  const sorted = [...priceTiers]
    .filter((t) => t.unitCostVnd > 0 && t.minQty > 0)
    .sort((a, b) => a.minQty - b.minQty);

  const exactMatches = sorted.filter(
    (t) => qty >= t.minQty && (t.maxQty === null || qty <= t.maxQty),
  );
  if (exactMatches.length > 0) {
    return exactMatches[exactMatches.length - 1] ?? null;
  }

  // If qty exceeds the top maxQty cap, use the highest volume tier whose minQty <= qty
  const qualifying = sorted.filter((t) => qty >= t.minQty);
  if (qualifying.length > 0) {
    return qualifying[qualifying.length - 1] ?? null;
  }

  return null;
}

export interface ResolveNhapAiV2LineParams {
  skuId?: string;
  skuCode: string;
  productName?: string;
  warehouseCode: string;
  explicitSupplierId?: string;
  explicitQuantity?: number;
  useQuantitativeQty?: boolean;
  explicitUnitCostVnd?: number;
  requestedUnitCostVnd?: number;
  nhapAiRow?: NhapAiV2SkuInputRow;
  stockFallbackRow?: Record<string, unknown>;
  tryonSignal?: {
    tryonCount7d?: number;
    modelStylingDemandCount?: number;
    tryonDemandCount?: number;
    tryonToCartRatePct?: number;
    tryonToOrderRatePct?: number;
    tryonVelocityMultiplier?: number;
    unmetDemandCount?: number;
    chatbotDemandCount?: number;
  };
  canSeeCost: boolean;
  targetCoverDays?: number;
}

export type NhapAiV2ResolvedItemRecommendation = NhapAiV2ItemRecommendation & {
  modelStylingDemandCount: number;
  tryonDemandCount: number;
};

export interface ResolvedNhapAiV2LineResult {
  recommendation: NhapAiV2ResolvedItemRecommendation;
  orderedQty: number;
  resolvedUnitCostVnd: number | null;
  missingCost: boolean;
  apExposureExceeded: boolean;
  apCreditLimitVnd: number;
  projectedApExposureVnd?: number;
  baseNeed: number;
  targetCoverDemand: number;
}

export function resolveNhapAiV2Line(
  params: ResolveNhapAiV2LineParams,
): ResolvedNhapAiV2LineResult {
  const row = params.nhapAiRow;
  const stockRow = params.stockFallbackRow;

  const rankedSuppliers = row ? rankSuppliersBySlaAndOtif(row.suppliers, params.explicitSupplierId) : [];
  const chosenSupplier = rankedSuppliers[0];

  const supplierId =
    chosenSupplier?.supplierId ??
    params.explicitSupplierId ??
    null;
  const supplierName = chosenSupplier?.supplierName ?? null;
  const supplierSlaTier = chosenSupplier?.slaTier ?? null;
  const supplierOtifPct =
    chosenSupplier?.onTimeInFullPct !== undefined ? chosenSupplier.onTimeInFullPct : null;
  const leadTimeDays = Math.max(
    1,
    Math.floor(chosenSupplier?.leadTimeDays ?? row?.leadTimeDays ?? 7),
  );
  const moq = Math.max(1, Math.floor(chosenSupplier?.moq ?? 1));

  const availableQty = Math.max(
    0,
    Math.floor(
      row?.availableQty ??
        asNum(stockRow?.availableQty ?? stockRow?.available_qty) ??
        0,
    ),
  );
  const inTransitQty = Math.max(
    0,
    Math.floor(
      row?.inTransitQty ??
        asNum(stockRow?.inTransitQty ?? stockRow?.in_transit_qty) ??
        0,
    ),
  );
  const openPoQty = Math.max(
    0,
    Math.floor(row?.openPoQty ?? asNum(stockRow?.openPoQty ?? stockRow?.open_po_qty) ?? 0),
  );
  const avgDailySales = Math.max(0, row?.avgDailySales ?? 0);
  const sigmaDailyDemand = Math.max(0, row?.sigmaDailyDemand ?? 0);
  const zScore = row?.zScore ?? DEFAULT_ROP_Z_SCORE;
  const ropUnits =
    row?.ropUnits !== undefined
      ? Math.max(0, Math.round(row.ropUnits))
      : Math.max(
          0,
          Math.round(avgDailySales * leadTimeDays + zScore * sigmaDailyDemand * Math.sqrt(leadTimeDays)),
        );
  const doiDays =
    row?.doiDays !== undefined
      ? row.doiDays
      : avgDailySales > 0
        ? Number((availableQty / avgDailySales).toFixed(1))
        : null;
  const strPct = Math.max(0, Math.min(100, row?.strPct ?? 0));

  const rawTryonCount7d = Math.max(
    0,
    Math.floor(params.tryonSignal?.tryonCount7d ?? row?.tryonCount7d ?? 0),
  );
  const modelStylingDemandCount = Math.max(
    0,
    Math.floor(
      params.tryonSignal?.modelStylingDemandCount ??
        row?.modelStylingDemandCount ??
        0,
    ),
  );
  const tryonCount7d = Math.max(rawTryonCount7d, modelStylingDemandCount);
  const tryonDemandCount = Math.max(
    tryonCount7d,
    params.tryonSignal?.tryonDemandCount !== undefined
      ? Math.floor(params.tryonSignal.tryonDemandCount)
      : rawTryonCount7d + modelStylingDemandCount,
  );
  const tryonToCartRatePct = Math.max(
    0,
    Math.min(100, params.tryonSignal?.tryonToCartRatePct ?? row?.tryonToCartRatePct ?? 0),
  );
  const tryonToOrderRatePct = Math.max(
    0,
    Math.min(100, params.tryonSignal?.tryonToOrderRatePct ?? row?.tryonToOrderRatePct ?? 0),
  );
  const rawUnmetDemandCount = Math.max(
    0,
    Math.floor(params.tryonSignal?.unmetDemandCount ?? row?.unmetDemandCount ?? 0),
  );
  const chatbotDemandCount = Math.max(
    0,
    Math.floor(params.tryonSignal?.chatbotDemandCount ?? row?.chatbotDemandCount ?? 0),
  );
  const unmetDemandCount = rawUnmetDemandCount + chatbotDemandCount;
  const aging90PlusQty = Math.max(0, Math.floor(row?.aging90PlusQty ?? 0));
  const aging61PlusQty = Math.max(
    aging90PlusQty,
    Math.floor(row?.aging61PlusQty ?? aging90PlusQty),
  );

  const computedMult = computeTryOnVelocityMultiplier({
    tryonCount7d: rawTryonCount7d,
    modelStylingDemandCount,
    tryonToCartRatePct,
    tryonToOrderRatePct,
    unmetDemandCount,
  });
  const providedMult =
    params.tryonSignal?.tryonVelocityMultiplier ?? row?.tryonVelocityMultiplier;
  const rawMult =
    modelStylingDemandCount > 0 || chatbotDemandCount > 0
      ? providedMult !== undefined
        ? Math.max(providedMult, computedMult)
        : computedMult
      : providedMult ?? computedMult;
  const tryonVelocityMultiplier = Number(Math.max(1.0, Math.min(1.8, rawMult)).toFixed(3));

  const targetCoverDays = Math.max(1, Math.floor(params.targetCoverDays ?? DEFAULT_TARGET_COVER_DAYS));
  const agingCoverDampener =
    aging61PlusQty > 0 && strPct < 30 ? (aging90PlusQty > 0 ? 0.65 : 0.8) : 1.0;
  const targetCoverDemand = Number(
    (avgDailySales * targetCoverDays * agingCoverDampener).toFixed(2),
  );
  const netSupply = availableQty + inTransitQty + openPoQty;
  const baseNeed = Number((ropUnits + targetCoverDemand - netSupply).toFixed(2));

  let quantitativeQty = 0;
  if (baseNeed > 0) {
    quantitativeQty = Math.max(
      moq,
      Math.ceil(baseNeed * tryonVelocityMultiplier + Math.ceil(unmetDemandCount * 0.5)),
    );
  } else if (unmetDemandCount > 0 && availableQty <= ropUnits) {
    quantitativeQty = Math.max(moq, Math.ceil(unmetDemandCount * tryonVelocityMultiplier));
  } else if (params.explicitQuantity !== undefined && params.explicitQuantity > 0) {
    quantitativeQty = Math.max(moq, Math.floor(params.explicitQuantity));
  } else if (availableQty <= ropUnits || tryonDemandCount >= 5 || modelStylingDemandCount >= 3) {
    quantitativeQty = Math.max(
      moq,
      Math.ceil(Math.max(1, tryonDemandCount * 0.6) * tryonVelocityMultiplier),
    );
  } else {
    quantitativeQty = Math.max(moq, 1);
  }

  const orderedQty =
    params.useQuantitativeQty || !params.explicitQuantity || params.explicitQuantity <= 0
      ? Math.max(moq, Math.min(10_000, quantitativeQty))
      : Math.max(moq, Math.min(10_000, Math.floor(params.explicitQuantity)));

  // ERP Cost Resolution Priority (ZERO fabricated cost!):
  // 0) Unit price the person wrote in the request
  // 1) Matching supplier_price_tiers unit cost for orderedQty (respecting MOQ)
  // 2) sku_valuations.weighted_avg_cost_vnd (SKU_WAC)
  // 3) sku_valuations.last_grn_unit_cost_vnd (LAST_GRN_COST)
  // 4) supplier.base_unit_cost_vnd (if catalog base price exists without tiers/WAC/GRN)
  // 5) Explicit caller-supplied unitCostVnd (if provided)
  // 6) Otherwise -> MISSING_SUPPLIER_COST (caller throws structured MISSING_SUPPLIER_COST_CONFIG)
  let pricingSource: NhapAiV2PricingSource = NhapAiV2PricingSource.MISSING_SUPPLIER_COST;
  let resolvedUnitCostVnd: number | null = null;
  let appliedMoqTier: NhapAiV2AppliedMoqTier | null = null;

  const matchedTier = chosenSupplier
    ? matchSupplierPriceTier(chosenSupplier.priceTiers, orderedQty)
    : null;

  const wacCandidate =
    row?.weightedAvgCostVnd ??
    asNum(
      stockRow?.weightedAvgCostVnd ??
        stockRow?.weighted_avg_cost_vnd ??
        stockRow?.costPriceVnd ??
        stockRow?.cost_price_vnd,
    );
  const lastGrnCandidate =
    row?.lastGrnUnitCostVnd ??
    asNum(stockRow?.lastGrnUnitCostVnd ?? stockRow?.last_grn_unit_cost_vnd);
  const baseCatalogCandidate = chosenSupplier?.baseUnitCostVnd;

  if (params.requestedUnitCostVnd) {
    pricingSource = NhapAiV2PricingSource.REQUESTED_PRICE;
    resolvedUnitCostVnd = params.requestedUnitCostVnd;
  } else if (matchedTier && matchedTier.unitCostVnd > 0) {
    pricingSource = NhapAiV2PricingSource.SUPPLIER_MOQ_TIER;
    resolvedUnitCostVnd = Math.round(matchedTier.unitCostVnd);
    appliedMoqTier = {
      minQty: matchedTier.minQty,
      maxQty: matchedTier.maxQty,
    };
  } else if (wacCandidate !== undefined && wacCandidate > 0) {
    pricingSource = NhapAiV2PricingSource.SKU_WAC;
    resolvedUnitCostVnd = Math.round(wacCandidate);
  } else if (lastGrnCandidate !== undefined && lastGrnCandidate > 0) {
    pricingSource = NhapAiV2PricingSource.LAST_GRN_COST;
    resolvedUnitCostVnd = Math.round(lastGrnCandidate);
  } else if (baseCatalogCandidate !== undefined && baseCatalogCandidate > 0) {
    pricingSource = NhapAiV2PricingSource.SUPPLIER_MOQ_TIER;
    resolvedUnitCostVnd = Math.round(baseCatalogCandidate);
    appliedMoqTier = { minQty: moq, maxQty: null };
  } else if (params.explicitUnitCostVnd !== undefined && params.explicitUnitCostVnd > 0) {
    pricingSource = NhapAiV2PricingSource.SKU_WAC;
    resolvedUnitCostVnd = Math.round(params.explicitUnitCostVnd);
  }

  const missingCost = resolvedUnitCostVnd === null;
  const lineCostVnd = resolvedUnitCostVnd !== null ? resolvedUnitCostVnd * orderedQty : undefined;

  const gmroi = row?.gmroi;
  const gmroiBand = row?.gmroiBand ?? (gmroi !== undefined ? classifyGmroiBand(gmroi) : BiGmroiBand.WATCH);
  const capitalPriority =
    row?.capitalPriority !== undefined
      ? row.capitalPriority
      : (gmroi !== undefined
          ? gmroi >= 2.5
          : gmroiBand === BiGmroiBand.EXCELLENT || gmroiBand === BiGmroiBand.HEALTHY) &&
        strPct > 70;

  const apBalanceDueVnd = chosenSupplier?.apBalanceDueVnd ?? row?.apBalanceDueVnd ?? 0;
  const apCreditLimitVnd =
    chosenSupplier?.apCreditLimitVnd ?? row?.apCreditLimitVnd ?? DEFAULT_AP_CREDIT_LIMIT_VND;
  const projectedApExposureVnd =
    lineCostVnd !== undefined ? apBalanceDueVnd + lineCostVnd : undefined;
  const apExposureExceeded =
    projectedApExposureVnd !== undefined &&
    apCreditLimitVnd > 0 &&
    projectedApExposureVnd > apCreditLimitVnd;
  const apBudgetChecked = !apExposureExceeded;

  const doiClause =
    doiDays !== null
      ? `DOI ${doiDays} ngày vs Lead Time NCC ${leadTimeDays} ngày`
      : `Lead Time NCC ${leadTimeDays} ngày`;
  const gmroiClause =
    params.canSeeCost && gmroi !== undefined
      ? `GMROI ${gmroi.toFixed(2)}x (${gmroiBand}${capitalPriority ? ' · Ưu tiên vốn' : ''})`
      : `nhóm GMROI ${gmroiBand}${capitalPriority ? ' (Ưu tiên vốn)' : ''}`;
  const slaClause = supplierSlaTier
    ? `NCC SLA hạng ${supplierSlaTier}${supplierOtifPct !== null ? ` (OTIF ${supplierOtifPct.toFixed(1)}%)` : ''}`
    : 'NCC chuẩn';
  const moqTierClause = appliedMoqTier
    ? `bậc MOQ >=${appliedMoqTier.minQty}${appliedMoqTier.maxQty ? `–${appliedMoqTier.maxQty}` : '+'} sp`
    : `MOQ >=${moq} sp`;
  const apClause = apBudgetChecked
    ? 'kiểm tra công nợ AP: Đạt (apBudgetChecked=true)'
    : 'cảnh báo hạn mức công nợ AP vượt ngưỡng — cần Kế toán/Admin duyệt 2FA (apBudgetChecked=false)';
  const modelStylingClause =
    modelStylingDemandCount > 0
      ? `, Nhu cầu cao từ Phối đồ trên Người mẫu & Thử đồ AI (Phối đồ mẫu: ${modelStylingDemandCount} lượt)`
      : '';
  const chatbotDemandClause =
    chatbotDemandCount > 0 ? `, cầu Chatbot ${chatbotDemandCount}` : '';
  const agingClause =
    aging61PlusQty > 0
      ? `, tồn >60d: ${aging61PlusQty} sp${agingCoverDampener < 1 ? ` (giảm hệ số phủ ${(agingCoverDampener * 100).toFixed(0)}%)` : ''}`
      : '';

  const raisedToMoqClause =
    !params.useQuantitativeQty && params.explicitQuantity && params.explicitQuantity < moq
      ? `yêu cầu ${params.explicitQuantity} sp nhưng NCC nhận tối thiểu ${moq} sp. `
      : '';

  const rationaleVi =
    `[NHAP_AI v2] SKU ${params.skuCode}: ${raisedToMoqClause}Tồn ${availableQty} (đang về ${inTransitQty}, PO mở ${openPoQty}) vs ROP ${ropUnits} (${doiClause}), ` +
    `STR ${strPct.toFixed(1)}%${agingClause}, ${gmroiClause}, Try-On 7 ngày: ${tryonCount7d} lượt (hệ số cầu ${tryonVelocityMultiplier}x${unmetDemandCount > 0 ? `, cầu chờ ${unmetDemandCount}` : ''}${chatbotDemandClause}${modelStylingClause}), ` +
    `${slaClause}, ${moqTierClause}, nguồn giá: ${pricingSource}, ${apClause}. Đề xuất nhập ${orderedQty} sp khóa NHAP_AI chờ phê duyệt + 2FA.`;

  const recommendation: NhapAiV2ResolvedItemRecommendation = {
    skuId: row?.skuId ?? params.skuId ?? params.skuCode,
    skuCode: params.skuCode,
    productId: row?.productId,
    productName: params.productName ?? row?.productName ?? params.skuCode,
    sizeCode: row?.sizeCode ?? inferSizeCodeFromSku(params.skuCode),
    warehouseCode: params.warehouseCode,
    supplierId,
    supplierName,
    supplierSlaTier,
    supplierOtifPct,
    leadTimeDays,
    moq,
    appliedMoqTier,
    pricingSource,
    ...(params.canSeeCost && resolvedUnitCostVnd !== null
      ? { appliedUnitCostVnd: resolvedUnitCostVnd }
      : {}),
    ...(params.canSeeCost && wacCandidate !== undefined
      ? { weightedAvgCostVnd: Math.round(wacCandidate) }
      : {}),
    ...(params.canSeeCost && lastGrnCandidate !== undefined
      ? { lastGrnUnitCostVnd: Math.round(lastGrnCandidate) }
      : {}),
    ...(params.canSeeCost && lineCostVnd !== undefined ? { lineCostVnd } : {}),
    ...(params.canSeeCost ? { apBalanceDueVnd: Math.round(apBalanceDueVnd) } : {}),
    ...(params.canSeeCost && gmroi !== undefined ? { gmroi } : {}),
    gmroiBand,
    capitalPriority,
    availableQty,
    inTransitQty,
    openPoQty,
    avgDailySales,
    sigmaDailyDemand,
    ropUnits,
    doiDays,
    strPct,
    tryonCount7d,
    modelStylingDemandCount,
    tryonDemandCount,
    tryonToCartRatePct,
    tryonToOrderRatePct,
    tryonVelocityMultiplier,
    unmetDemandCount,
    recommendedOrderQty: orderedQty,
    apBudgetChecked,
    rationaleVi,
  };

  return {
    recommendation,
    orderedQty,
    resolvedUnitCostVnd,
    missingCost,
    apExposureExceeded,
    apCreditLimitVnd,
    projectedApExposureVnd,
    baseNeed,
    targetCoverDemand,
  };
}

export function parseInventoryHealthResponse(raw: unknown): InventoryHealthCandidateInputRow[] {
  const rows: Array<Record<string, unknown>> = Array.isArray(raw)
    ? (raw as Array<Record<string, unknown>>)
    : raw && typeof raw === 'object'
      ? (['items', 'skus', 'data']
          .map((k) => (raw as Record<string, unknown>)[k])
          .find((v) => Array.isArray(v)) as Array<Record<string, unknown>> | undefined) ?? []
      : [];

  const parsed: InventoryHealthCandidateInputRow[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const skuCode = asStr(row.skuCode ?? row.sku_code);
    const skuId = asStr(row.skuId ?? row.sku_id);
    if (!skuCode && !skuId) continue;

    const agingQtyObj =
      row.agingQty && typeof row.agingQty === 'object'
        ? (row.agingQty as Record<string, unknown>)
        : row.aging_qty && typeof row.aging_qty === 'object'
          ? (row.aging_qty as Record<string, unknown>)
          : null;
    const agingValObj =
      row.agingValue && typeof row.agingValue === 'object'
        ? (row.agingValue as Record<string, unknown>)
        : row.aging_value && typeof row.aging_value === 'object'
          ? (row.aging_value as Record<string, unknown>)
          : null;

    const aging0To30Qty = Math.max(
      0,
      Math.floor(asNum(agingQtyObj?.days0To30 ?? row.aging0To30Qty ?? row.aging_0_30_qty) ?? 0),
    );
    const aging31To60Qty = Math.max(
      0,
      Math.floor(asNum(agingQtyObj?.days31To60 ?? row.aging31To60Qty ?? row.aging_31_60_qty) ?? 0),
    );
    const aging61To90Qty = Math.max(
      0,
      Math.floor(asNum(agingQtyObj?.days61To90 ?? row.aging61To90Qty ?? row.aging_61_90_qty) ?? 0),
    );
    const aging90PlusQty = Math.max(
      0,
      Math.floor(asNum(agingQtyObj?.days90Plus ?? row.aging90PlusQty ?? row.aging_90_plus_qty) ?? 0),
    );
    const agingDaysMax =
      asNum(row.agingDaysMax ?? row.aging_days_max) ??
      (aging90PlusQty > 0
        ? 95
        : aging61To90Qty > 0
          ? 75
          : aging31To60Qty > 0
            ? 45
            : 15);

    const gmroi = asNum(row.gmroi);
    const gmroiBand = normalizeGmroiBand(row.gmroiBand ?? row.gmroi_band, gmroi);
    const strPct = Math.max(0, Math.min(100, asNum(row.strPct ?? row.str_pct) ?? 0));
    const sizeCode = asStr(row.sizeCode ?? row.size_code ?? row.size) || inferSizeCodeFromSku(skuCode || skuId);

    parsed.push({
      skuId: skuId || skuCode,
      skuCode: skuCode || skuId,
      productId: asStr(row.productId ?? row.product_id) || undefined,
      productName: asStr(row.productName ?? row.product_name, skuCode || skuId),
      sizeCode: sizeCode.toUpperCase(),
      warehouseCode: asStr(row.warehouseCode ?? row.warehouse_code, 'WH_HN_CENTRAL'),
      availableQty: Math.max(0, Math.floor(asNum(row.availableQty ?? row.available_qty) ?? 0)),
      strPct,
      doiDays: asNum(row.doiDays ?? row.doi_days) ?? null,
      agingDaysMax: Math.max(0, Math.floor(agingDaysMax)),
      aging0To30Qty,
      aging31To60Qty,
      aging61To90Qty,
      aging90PlusQty,
      agingValue61To90Vnd: asNum(
        row.agingValue61To90Vnd ??
          row.aging_value_61_90_vnd ??
          agingValObj?.days61To90 ??
          agingValObj?.agingValue61To90Vnd,
      ),
      agingValue90PlusVnd: asNum(
        row.agingValue90PlusVnd ??
          row.aging_value_90_plus_vnd ??
          agingValObj?.days90Plus ??
          agingValObj?.agingValue90PlusVnd,
      ),
      gmroi,
      gmroiBand,
      deadStockClearanceCandidate:
        row.deadStockClearanceCandidate !== undefined
          ? Boolean(row.deadStockClearanceCandidate)
          : row.dead_stock_clearance_candidate !== undefined
            ? Boolean(row.dead_stock_clearance_candidate)
            : aging61To90Qty + aging90PlusQty > 0 && strPct < 30,
      weightedAvgCostVnd: asNum(
        row.weightedAvgCostVnd ?? row.weighted_avg_cost_vnd ?? row.wacVnd ?? row.wac_vnd,
      ),
      retailPriceVnd: asNum(
        row.retailPriceVnd ??
          row.retail_price_vnd ??
          row.salePriceVnd ??
          row.sale_price_vnd ??
          row.basePriceVnd ??
          row.priceVnd,
      ),
    });
  }
  return parsed;
}

export function buildClearanceOddSizeCandidates(
  healthRows: readonly InventoryHealthCandidateInputRow[],
  options: {
    targetSkuCodes?: readonly string[];
    targetProductIds?: readonly string[];
    requestedDiscountPct?: number;
    minMarginGuardPct?: number;
    canSeeCost: boolean;
    retailPriceBySkuCode?: ReadonlyMap<string, number>;
  },
): ClearanceOddSizeCandidate[] {
  const minMarginGuardPct = Math.max(
    0,
    Math.min(80, Number(options.minMarginGuardPct ?? DEFAULT_MIN_MARGIN_GUARD_PCT)),
  );
  const skuFilter =
    options.targetSkuCodes && options.targetSkuCodes.length > 0
      ? new Set(options.targetSkuCodes.map((s) => s.trim().toUpperCase()))
      : null;
  const prodFilter =
    options.targetProductIds && options.targetProductIds.length > 0
      ? new Set(options.targetProductIds.map((p) => p.trim()))
      : null;

  const filtered = healthRows.filter((row) => {
    if (skuFilter && !skuFilter.has(row.skuCode.toUpperCase())) {
      return false;
    }
    if (prodFilter && (!row.productId || !prodFilter.has(row.productId))) {
      return false;
    }
    const aging61Plus = row.aging61To90Qty + row.aging90PlusQty;
    const isOddSize = ODD_SIZE_SET.has(row.sizeCode.toUpperCase());
    if (skuFilter || prodFilter) {
      return row.availableQty > 0;
    }
    return (
      row.availableQty > 0 &&
      (row.deadStockClearanceCandidate ||
        (aging61Plus > 0 && row.strPct < 30) ||
        (row.agingDaysMax > 60 && row.strPct < 30) ||
        (isOddSize && (aging61Plus > 0 || row.strPct < 35)))
    );
  });

  const candidates: ClearanceOddSizeCandidate[] = [];
  for (const row of filtered) {
    const aging61PlusQty = row.aging61To90Qty + row.aging90PlusQty;
    const isOddSize = ODD_SIZE_SET.has(row.sizeCode.toUpperCase());
    const retailPriceVnd = Math.max(
      0,
      Math.round(
        row.retailPriceVnd ??
          options.retailPriceBySkuCode?.get(row.skuCode.toUpperCase()) ??
          2_200_000,
      ),
    );
    const wac = row.weightedAvgCostVnd;

    const heuristicMarkdownPct =
      row.aging90PlusQty > 0 && row.strPct < 15
        ? 35
        : (aging61PlusQty > 0 || row.agingDaysMax > 60) && row.strPct < 30
          ? 25
          : 15;
    const desiredMarkdownPct = Math.min(
      70,
      Math.max(5, Math.round(options.requestedDiscountPct ?? heuristicMarkdownPct)),
    );

    let suggestedMarkdownPct = desiredMarkdownPct;
    let marginGuardRespected = true;
    let postDiscountGrossMarginPct: number | undefined;

    if (wac !== undefined && wac > 0 && retailPriceVnd > 0) {
      const marginDenominator = 1 - minMarginGuardPct / 100;
      const minClearancePriceVnd =
        marginDenominator > 0 ? Math.ceil(wac / marginDenominator) : retailPriceVnd;
      const maxAllowedMarkdownPct = Math.max(
        0,
        Math.floor((1 - minClearancePriceVnd / retailPriceVnd) * 100),
      );
      if (maxAllowedMarkdownPct < 1) {
        suggestedMarkdownPct = 1;
        marginGuardRespected = false;
      } else {
        suggestedMarkdownPct = Math.max(1, Math.min(desiredMarkdownPct, maxAllowedMarkdownPct));
        marginGuardRespected = true;
      }
      const postPrice = Math.round(retailPriceVnd * (1 - suggestedMarkdownPct / 100));
      postDiscountGrossMarginPct =
        postPrice > 0 ? Number((((postPrice - wac) / postPrice) * 100).toFixed(2)) : 0;
      if (postDiscountGrossMarginPct < minMarginGuardPct) {
        marginGuardRespected = false;
      }
    } else {
      // Non-cost role or missing WAC: cap conservatively pending Admin + Finance 2FA verification
      suggestedMarkdownPct = Math.max(1, Math.min(desiredMarkdownPct, 25));
      marginGuardRespected = true;
    }

    const suggestedClearancePriceVnd = Math.round(
      retailPriceVnd * (1 - suggestedMarkdownPct / 100),
    );

    const marginNoteVi =
      options.canSeeCost && postDiscountGrossMarginPct !== undefined
        ? `biên gộp sau giảm ${postDiscountGrossMarginPct.toFixed(1)}% (sàn bảo vệ >=${minMarginGuardPct}%)`
        : `tuân thủ sàn bảo vệ biên gộp >=${minMarginGuardPct}% (nhóm GMROI ${row.gmroiBand})`;

    const rationaleVi =
      `[CLEARANCE_ODD_SIZE] SKU ${row.skuCode} (Size ${row.sizeCode}${isOddSize ? ' · lẻ size' : ''}): ` +
      `tồn ${row.availableQty} sp, tuổi tồn tối đa ${row.agingDaysMax} ngày (${aging61PlusQty} sp >60 ngày), ` +
      `STR ${row.strPct.toFixed(1)}%. Đề xuất giảm ${suggestedMarkdownPct}% (${marginNoteVi}), khóa NHAP_AI chờ Admin + 2FA phê duyệt.`;

    candidates.push({
      skuId: row.skuId,
      skuCode: row.skuCode,
      productId: row.productId,
      productName: row.productName,
      sizeCode: row.sizeCode,
      isOddSize,
      availableQty: row.availableQty,
      agingDaysMax: row.agingDaysMax,
      aging61PlusQty,
      aging90PlusQty: row.aging90PlusQty,
      strPct: row.strPct,
      doiDays: row.doiDays,
      gmroiBand: row.gmroiBand,
      retailPriceVnd,
      suggestedMarkdownPct,
      suggestedClearancePriceVnd,
      minMarginGuardPct,
      marginGuardRespected,
      ...(options.canSeeCost && wac !== undefined ? { weightedAvgCostVnd: Math.round(wac) } : {}),
      ...(options.canSeeCost && row.agingValue61To90Vnd !== undefined
        ? { agingValue61To90Vnd: Math.round(row.agingValue61To90Vnd) }
        : {}),
      ...(options.canSeeCost && row.agingValue90PlusVnd !== undefined
        ? { agingValue90PlusVnd: Math.round(row.agingValue90PlusVnd) }
        : {}),
      ...(options.canSeeCost && postDiscountGrossMarginPct !== undefined
        ? { grossMarginPct: postDiscountGrossMarginPct }
        : {}),
      rationaleVi,
    });
  }

  return candidates.sort((a, b) => {
    if (b.aging90PlusQty !== a.aging90PlusQty) return b.aging90PlusQty - a.aging90PlusQty;
    if (b.aging61PlusQty !== a.aging61PlusQty) return b.aging61PlusQty - a.aging61PlusQty;
    return a.strPct - b.strPct;
  });
}

export function extractSkuCodesFromPrompt(message: string): string[] {
  const matches = message
    // Part of a skuId such as "...-abcd-4361-87f1-..." looks like a SKU code
    .replace(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi, ' ')
    .toUpperCase()
    .match(/\b[A-Z]{2,5}-[A-Z0-9]{2,12}(?:-[A-Z0-9]{1,8}){1,3}\b/g);
  if (!matches) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of matches) {
    if (!seen.has(m)) {
      seen.add(m);
      out.push(m);
    }
  }
  return out;
}
