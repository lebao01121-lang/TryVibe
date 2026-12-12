import {
  canReadCostPrice,
  isLayer5RestrictedFieldKey,
  LAYER5_RESTRICTED_FIELD_KEYS,
  Role,
} from '@atelier/contracts';
import { redactRestrictedFields } from '@atelier/ai-harness';

const RESTRICTED_SUBSTRING_TOKENS = [
  'wac',
  'cogs',
  'gmroi',
  'landed_cost',
  'landedcost',
  'landed_unit_cost',
  'landedunitcost',
  'allocated_landed_cost',
  'allocatedlandedcost',
  'gross_margin',
  'grossmargin',
  'contribution_margin',
  'contributionmargin',
  'gross_profit',
  'grossprofit',
  'gateway_fee',
  'gatewayfee',
  'net_settled',
  'netsettled',
  'cost_price',
  'costprice',
  'unit_cost',
  'unitcost',
  'base_unit_cost',
  'baseunitcost',
  'proposed_unit_cost',
  'proposedunitcost',
  'target_unit_cost',
  'targetunitcost',
  'quoted_unit_cost',
  'quotedunitcost',
  'tier_unit_cost',
  'tierunitcost',
  'po_unit_cost',
  'pounitcost',
  'freight_cost',
  'freightcost',
  'import_duty',
  'importduty',
  'packaging_cost',
  'packagingcost',
  'other_landed_cost',
  'otherlandedcost',
  'total_inventory_value',
  'totalinventoryvalue',
  'inventory_value',
  'inventoryvalue',
  'opening_value',
  'openingvalue',
  'closing_value',
  'closingvalue',
  'running_value',
  'runningvalue',
  'remaining_value',
  'remainingvalue',
  'aging_value',
  'agingvalue',
  'value_variance',
  'valuevariance',
  'total_value_vnd',
  'totalvaluevnd',
  'shipping_subsidy',
  'shippingsubsidy',
  'shrinkage_loss',
  'shrinkageloss',
  'debit_offset',
  'debitoffset',
  'balance_due',
  'balancedue',
  'supplier_payable',
  'supplierpayable',
  'amount_payable',
  'amountpayable',
  'payable_amount',
  'payableamount',
  'total_payable',
  'totalpayable',
  'marketing_budget',
  'marketingbudget',
  'campaign_budget',
  'campaignbudget',
  'budget_vnd',
  'budgetvnd',
  'budget_cap',
  'budgetcap',
  'budget_spent',
  'budgetspent',
  'total_return_value',
  'totalreturnvalue',
  'line_return_value',
  'linereturnvalue',
  'carrier_fee_variance',
  'carrierfeevariance',
  'expected_fee',
  'expectedfee',
  'actual_fee',
  'actualfee',
  'net_profit',
  'netprofit',
  'profit_vnd',
  'profitvnd',
  'profit_pct',
  'profitpct',
  'profit_margin',
  'profitmargin',
  'unit_profit',
  'unitprofit',
  'actual_margin',
  'actualmargin',
  'projected_margin',
  'projectedmargin',
  'estimated_margin',
  'estimatedmargin',
  'seeding_cogs',
  'seedingcogs',
  'true_net_profit',
  'truenetprofit',
  'true_net_roas',
  'truenetroas',
  'cogs_wac',
  'cogswac',
  'gianhap',
  'gia_nhap',
] as const;

const PARTNER_RESTRICTED_KEY_SET: ReadonlySet<string> = new Set([
  ...LAYER5_RESTRICTED_FIELD_KEYS,
  'cost',
  'margin',
  'marginPct',
  'margin_pct',
]);

/**
 * Commercial B2B fields belonging strictly to the authenticated supplier's OWN
 * PO / RFQ / MOQ Catalog / Counter-Offer / Invoice / RTV / Debit Note / AP / Statement.
 * These remain readable on Partner Portal (:3002), while ALL internal Atelier WAC,
 * Landed Cost, COGS, Retail Margin, Inventory Valuation, Gateway Fee, and Carrier Fee
 * Variance fields are unconditionally stripped.
 */
const PARTNER_OWN_COMMERCIAL_KEYS: ReadonlySet<string> = new Set([
  'unitcostvnd',
  'unit_cost_vnd',
  'baseunitcostvnd',
  'base_unit_cost_vnd',
  'quotedunitcostvnd',
  'quoted_unit_cost_vnd',
  'proposedunitcostvnd',
  'proposed_unit_cost_vnd',
  'tierunitcostvnd',
  'tier_unit_cost_vnd',
  'targetunitcostvnd',
  'target_unit_cost_vnd',
  'pounitcostvnd',
  'po_unit_cost_vnd',
  'linecostvnd',
  'line_cost_vnd',
  'totalcostvnd',
  'total_cost_vnd',
  'debitoffsetvnd',
  'debit_offset_vnd',
  'balanceduevnd',
  'balance_due_vnd',
  'paidamountvnd',
  'paid_amount_vnd',
  'amountpayablevnd',
  'amount_payable_vnd',
  'payableamountvnd',
  'payable_amount_vnd',
  'totalreturnvaluevnd',
  'total_return_value_vnd',
  'linereturnvaluevnd',
  'line_return_value_vnd',
  'suggestedretailvnd',
  'suggested_retail_vnd',
]);

const PARTNER_INTERNAL_ONLY_KEYS: ReadonlySet<string> = new Set([
  'salepricevnd',
  'sale_price_vnd',
  'retailpricevnd',
  'retail_price_vnd',
  'retailmarginpct',
  'retail_margin_pct',
  'profitmargin',
  'profit_margin',
  'costprice',
  'cost_price',
  'costpricevnd',
  'cost_price_vnd',
  'wholesalecostvnd',
  'wholesale_cost_vnd',
  'wholesalepricevnd',
  'wholesale_price_vnd',
  'avgcostvnd',
  'avg_cost_vnd',
  'averagecostvnd',
  'average_cost_vnd',
  'estimatedcostvnd',
  'estimated_cost_vnd',
  'suppliercost',
  'supplier_cost',
  'gianhap',
  'gia_nhap',
  // Stage 8 Partner Isolation: ZERO marketing budget, ZERO KOL commissions, ZERO internal margins
  'budgetvnd',
  'budget_vnd',
  'budgetcapvnd',
  'budget_cap_vnd',
  'budgetspentvnd',
  'budget_spent_vnd',
  'marketingbudgetvnd',
  'marketing_budget_vnd',
  'marketingbudget',
  'marketing_budget',
  'campaignbudgetvnd',
  'campaign_budget_vnd',
  'commissionvnd',
  'commission_vnd',
  'commissionamountvnd',
  'commission_amount_vnd',
  'commissionratebps',
  'commission_rate_bps',
  'commissionratepct',
  'commission_rate_pct',
  'affiliatecommissionvnd',
  'affiliate_commission_vnd',
  'kolcommissionvnd',
  'kol_commission_vnd',
  'totalcommissionvnd',
  'total_commission_vnd',
  'approvedcommissionvnd',
  'approved_commission_vnd',
  'paidcommissionvnd',
  'paid_commission_vnd',
  'netpayablecommissionvnd',
  'net_payable_commission_vnd',
  'clawbackamountvnd',
  'clawback_amount_vnd',
  'payoutbatchref',
  'payout_batch_ref',
  'minmarginguardpct',
  'min_margin_guard_pct',
  'marginguardpassed',
  'margin_guard_passed',
]);

const STOREFRONT_STRIP_KEYS: ReadonlySet<string> = new Set([
  ...LAYER5_RESTRICTED_FIELD_KEYS,
  'cost',
  'margin',
  'marginPct',
  'margin_pct',
  'minMarginGuardPct',
  'min_margin_guard_pct',
  'budgetVnd',
  'budget_vnd',
  'budgetCapVnd',
  'budget_cap_vnd',
  'budgetSpentVnd',
  'budget_spent_vnd',
  'affiliateCommissionVnd',
  'affiliate_commission_vnd',
  'commissionRateBps',
  'commission_rate_bps',
  'commissionAmountVnd',
  'commission_amount_vnd',
  'supplierId',
  'supplier_id',
  'supplierName',
  'supplier_name',
  'supplierCode',
  'supplier_code',
  'supplierBatchCode',
  'supplier_batch_code',
  'assignedWarehouseCode',
  'assigned_warehouse_code',
  'wholesaleCostVnd',
  'wholesale_cost_vnd',
  'wholesalePriceVnd',
  'wholesale_price_vnd',
  'supplierPayable',
  'supplier_payable',
]);

function matchesRestrictedToken(lower: string): boolean {
  for (const token of RESTRICTED_SUBSTRING_TOKENS) {
    if (lower.includes(token)) {
      return true;
    }
  }
  return false;
}

const SAFE_METADATA_KEYS: ReadonlySet<string> = new Set([
  'costRedacted',
  'cost_redacted',
  'costDataRedacted',
  'cost_data_redacted',
  'costPricePermissionRequired',
  'marginGuardPassed',
  'margin_guard_passed',
  'minMarginGuardPct',
  'min_margin_guard_pct',
  // Stage 9B: qualitative GMROI tier remains visible for CATALOG_AI_OPERATOR without leaking numeric GMROI/COGS/WAC
  'gmroiBand',
  'gmroi_band',
]);

const STAGE9B_EXACT_RESTRICTED_LOWER_KEYS: ReadonlySet<string> = new Set([
  'gmroi',
  'poas',
  'supplier_gmroi',
  'suppliergmroi',
  'total_po_value_vnd',
  'totalpovaluevnd',
  'total_grn_value_vnd',
  'totalgrnvaluevnd',
  'total_rtv_value_vnd',
  'totalrtvvaluevnd',
  'affiliate_commission_vnd',
  'affiliatecommissionvnd',
  'marketing_cost_vnd',
  'marketingcostvnd',
  'affiliate_marketing_cost_vnd',
  'affiliatemarketingcostvnd',
]);

export function isStage5RestrictedCostKey(key: string): boolean {
  if (!key || SAFE_METADATA_KEYS.has(key)) {
    return false;
  }
  const lower = key.toLowerCase();
  if (STAGE9B_EXACT_RESTRICTED_LOWER_KEYS.has(lower)) {
    return true;
  }
  if (isLayer5RestrictedFieldKey(key) || PARTNER_RESTRICTED_KEY_SET.has(key)) {
    return true;
  }
  if (
    lower === 'cost' ||
    lower === 'margin' ||
    lower === 'marginpct' ||
    lower === 'margin_pct' ||
    lower.endsWith('costvnd') ||
    lower.endsWith('_cost_vnd') ||
    lower.endsWith('marginvnd') ||
    lower.endsWith('_margin_vnd') ||
    lower.endsWith('marginpct') ||
    lower.endsWith('_margin_pct')
  ) {
    return true;
  }
  return matchesRestrictedToken(lower);
}

export function isPartnerRestrictedInternalKey(key: string): boolean {
  if (!key) {
    return false;
  }
  const lower = key.toLowerCase();
  if (PARTNER_OWN_COMMERCIAL_KEYS.has(lower)) {
    return false;
  }
  if (PARTNER_INTERNAL_ONLY_KEYS.has(lower)) {
    return true;
  }
  if (SAFE_METADATA_KEYS.has(key)) {
    return false;
  }
  return isStage5RestrictedCostKey(key);
}

function isSensitiveStorefrontKey(key: string): boolean {
  if (STOREFRONT_STRIP_KEYS.has(key) || isStage5RestrictedCostKey(key)) {
    return true;
  }
  const lower = key.toLowerCase();
  return (
    lower === 'supplierid' ||
    lower === 'supplier_id' ||
    lower === 'suppliername' ||
    lower === 'supplier_name' ||
    lower === 'suppliercode' ||
    lower === 'supplier_code' ||
    lower === 'supplierbatchcode' ||
    lower === 'supplier_batch_code' ||
    lower === 'wholesalecostvnd' ||
    lower === 'wholesale_cost_vnd' ||
    lower === 'wholesalepricevnd' ||
    lower === 'wholesale_price_vnd'
  );
}

function isAiDraftRecord(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  const status = String(rec.status ?? rec.poStatus ?? rec.draftStatus ?? '')
    .trim()
    .toUpperCase();
  return status === 'NHAP_AI';
}

function stripRecursive(
  value: unknown,
  predicate: (key: string) => boolean,
  activeAncestors: WeakSet<object>,
  options: { filterAiDrafts?: boolean } = {},
): unknown {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (value instanceof Date) {
    return new Date(value.getTime());
  }
  if (activeAncestors.has(value)) {
    return undefined;
  }
  activeAncestors.add(value);

  try {
    if (Array.isArray(value)) {
      const items = options.filterAiDrafts
        ? value.filter((item) => !isAiDraftRecord(item))
        : value;
      return items.map((item) => stripRecursive(item, predicate, activeAncestors, options));
    }

    const record = value as Record<string, unknown>;
    const cleaned: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(record)) {
      if (predicate(key)) {
        continue;
      }
      cleaned[key] = stripRecursive(entry, predicate, activeAncestors, options);
    }
    return cleaned;
  } finally {
    activeAncestors.delete(value);
  }
}

/**
 * Unconditionally strips ALL Layer-5 & Stage-6 cost/WAC/COGS/landed-cost/margin/fee/AP
 * fields plus internal supplier/warehouse allocation metadata for Storefront (:3000) responses.
 */
export function stripStorefrontSensitiveFields<T>(payload: T): T {
  return stripRecursive(
    payload,
    isSensitiveStorefrontKey,
    new WeakSet<object>(),
  ) as T;
}

/**
 * Unconditionally strips ALL internal Atelier WAC, Landed Cost, COGS, Retail Price/Margin,
 * Inventory Valuation, Gateway Fee, Carrier Fee Variance, and `NHAP_AI` draft records for
 * Partner Portal (:3002) SUPPLIER responses, while preserving the authenticated supplier's
 * own B2B commercial fields (`unitCostVnd`, `baseUnitCostVnd`, `proposedUnitCostVnd`,
 * `quotedUnitCostVnd`, `debitOffsetVnd`, `balanceDueVnd`, `amountPayableVnd`,
 * `totalReturnValueVnd`, `suggestedRetailVnd`).
 */
export function stripPartnerRestrictedFields<T>(payload: T): T {
  return stripRecursive(
    payload,
    isPartnerRestrictedInternalKey,
    new WeakSet<object>(),
    { filterAiDrafts: true },
  ) as T;
}

/**
 * Role-aware Layer-5 BFF redaction combining `@atelier/ai-harness`'s
 * `redactRestrictedFields` with `@atelier/contracts`'s canonical
 * `LAYER5_RESTRICTED_FIELD_KEYS` recursive strip.
 * Only roles with `canReadCostPrice(roles)` (`SUPER_ADMIN`, `WAREHOUSE_MANAGER`)
 * receive cost/WAC/COGS/margin/fee/carrier-fee-variance fields; all other roles
 * (`ORDER_STAFF`, `CATALOG_AI_OPERATOR`, `CUSTOMER`) receive 0 occurrences.
 */
export function redactBffLayer5Fields<T>(
  payload: T,
  roles: readonly Role[] | Role,
): T {
  if (canReadCostPrice(roles)) {
    return payload;
  }
  const harnessRedacted = redactRestrictedFields(payload, roles);
  return stripRecursive(
    harnessRedacted,
    isStage5RestrictedCostKey,
    new WeakSet<object>(),
  ) as T;
}

const DEFAULT_MARGIN_GUARD_BLOCKED_MESSAGE =
  'Mức giảm giá vượt ngưỡng bảo vệ biên lợi nhuận tối thiểu (Margin Guard). Vui lòng điều chỉnh mức giảm hoặc liên hệ Quản trị cao nhất.';

const DEFAULT_MARGIN_GUARD_HITL_MESSAGE =
  'Mức giảm giá chạm ngưỡng kiểm soát biên lợi nhuận và đã được chuyển sang trạng thái chờ SUPER_ADMIN phê duyệt (HITL).';

export function isSuperAdminRole(roles: readonly Role[] | Role): boolean {
  const roleList: readonly Role[] = typeof roles === 'string' ? [roles] : roles;
  return roleList.includes(Role.SUPER_ADMIN);
}

/**
 * Strict Marketing Layer-5 Redaction:
 * For marketing campaigns, True Net ROAS, KOL Seeding COGS, and promotions,
 * ONLY `SUPER_ADMIN` may receive WAC/COGS/True Net Profit/True Net ROAS figures.
 * Every other role (`CATALOG_AI_OPERATOR`, `ORDER_STAFF`, `WAREHOUSE_MANAGER`, `CUSTOMER`)
 * has 100% of restricted monetary cost/margin keys stripped recursively.
 */
export function redactMarketingLayer5Fields<T>(
  payload: T,
  roles: readonly Role[] | Role,
): T {
  if (isSuperAdminRole(roles)) {
    return payload;
  }
  const harnessRedacted = redactRestrictedFields(payload, [Role.CATALOG_AI_OPERATOR]);
  return stripRecursive(
    harnessRedacted,
    isStage5RestrictedCostKey,
    new WeakSet<object>(),
  ) as T;
}

function buildSafeMarginGuardObject(raw: Record<string, unknown>): {
  marginGuardPassed: false;
  code: 'MARGIN_GUARD_BLOCKED' | 'MARGIN_GUARD_HITL_REQUIRED';
  message: string;
  status?: string;
  id?: string;
} {
  const rawCode = String(raw.code ?? '').toUpperCase();
  const isHitl =
    rawCode === 'MARGIN_GUARD_HITL_REQUIRED' ||
    String(raw.status ?? '').toUpperCase() === 'PENDING_HITL_APPROVAL';
  const code = isHitl ? 'MARGIN_GUARD_HITL_REQUIRED' : 'MARGIN_GUARD_BLOCKED';
  const rawMessage =
    typeof raw.message === 'string' && raw.message.trim().length > 0
      ? raw.message.trim()
      : isHitl
        ? DEFAULT_MARGIN_GUARD_HITL_MESSAGE
        : DEFAULT_MARGIN_GUARD_BLOCKED_MESSAGE;

  return {
    marginGuardPassed: false,
    code,
    message: rawMessage,
    ...(isHitl && typeof raw.status === 'string' ? { status: raw.status } : {}),
    ...(isHitl && typeof raw.id === 'string' ? { id: raw.id } : {}),
  };
}

function isMarginGuardViolationRecord(rec: Record<string, unknown> | null): boolean {
  if (!rec) return false;
  const codeUpper = String(rec.code ?? '').toUpperCase();
  return (
    rec.marginGuardPassed === false ||
    rec.margin_guard_passed === false ||
    codeUpper === 'MARGIN_GUARD_BLOCKED' ||
    codeUpper === 'MARGIN_GUARD_HITL_REQUIRED'
  );
}

/**
 * Stage 8 Layer-5 defense-in-depth sanitizer for Marketing & Voucher endpoints.
 * Strictly permits ONLY `SUPER_ADMIN` to view absolute WAC/COGS/True Net ROAS values.
 * Applies `redactMarketingLayer5Fields` and guarantees that any `MARGIN_GUARD_BLOCKED`
 * or `MARGIN_GUARD_HITL_REQUIRED` response for non-SUPER_ADMIN roles returns ONLY safe
 * status/code/message fields with 0 numeric cost/WAC/COGS/margin/profit fields anywhere.
 */
export function sanitizeMarginGuardResponse<T>(
  payload: T,
  roles: readonly Role[] | Role,
): T {
  const redacted = redactMarketingLayer5Fields(payload, roles);
  if (
    isSuperAdminRole(roles) ||
    !redacted ||
    typeof redacted !== 'object' ||
    Array.isArray(redacted)
  ) {
    return redacted;
  }

  const root = { ...(redacted as Record<string, unknown>) };

  // Case 1: top-level margin guard rejection object
  if (isMarginGuardViolationRecord(root)) {
    return buildSafeMarginGuardObject(root) as unknown as T;
  }

  // Case 2: standard ApiErrorResponse envelope `{ success: false, error: { code, message, details } }`
  if (root.error && typeof root.error === 'object' && !Array.isArray(root.error)) {
    const errObj = { ...(root.error as Record<string, unknown>) };
    const detailsObj =
      errObj.details && typeof errObj.details === 'object' && !Array.isArray(errObj.details)
        ? (errObj.details as Record<string, unknown>)
        : null;
    if (isMarginGuardViolationRecord(errObj) || isMarginGuardViolationRecord(detailsObj)) {
      const safeGuard = buildSafeMarginGuardObject(detailsObj ?? errObj);
      root.error = {
        ...errObj,
        code: safeGuard.code,
        message: safeGuard.message,
        details: safeGuard,
      };
      root.marginGuardPassed = false;
      root.code = safeGuard.code;
      root.message = safeGuard.message;
      return root as unknown as T;
    }
  }

  // Case 3: standard ApiResponse envelope `{ success: true/false, data: ... }`
  if (root.data && typeof root.data === 'object' && !Array.isArray(root.data)) {
    const dataObj = { ...(root.data as Record<string, unknown>) };
    if (isMarginGuardViolationRecord(dataObj)) {
      const safeGuard = buildSafeMarginGuardObject(dataObj);
      root.data = safeGuard;
      return root as unknown as T;
    }
    if (
      dataObj.marginGuard &&
      typeof dataObj.marginGuard === 'object' &&
      !Array.isArray(dataObj.marginGuard) &&
      isMarginGuardViolationRecord(dataObj.marginGuard as Record<string, unknown>)
    ) {
      dataObj.marginGuard = buildSafeMarginGuardObject(
        dataObj.marginGuard as Record<string, unknown>,
      );
      dataObj.marginGuardPassed = false;
      root.data = dataObj;
    }
  }

  return root as unknown as T;
}

export function buildCanonicalQueryString(
  query: Record<string, unknown>,
): string {
  const pairs: Array<[string, string]> = [];
  for (const [key, rawValue] of Object.entries(query)) {
    if (rawValue === undefined || rawValue === null) {
      continue;
    }
    if (Array.isArray(rawValue)) {
      for (const item of rawValue) {
        if (item !== undefined && item !== null && String(item).trim() !== '') {
          pairs.push([key, String(item).trim()]);
        }
      }
    } else {
      const str = String(rawValue).trim();
      if (str !== '') {
        pairs.push([key, str]);
      }
    }
  }

  pairs.sort((a, b) => {
    const keyCmp = a[0].localeCompare(b[0]);
    return keyCmp !== 0 ? keyCmp : a[1].localeCompare(b[1]);
  });

  const params = new URLSearchParams();
  for (const [k, v] of pairs) {
    params.append(k, v);
  }
  return params.toString();
}
