import {
  asRecord,
  canReadCostPrice,
  isLayer5RestrictedFieldKey,
  redactRestrictedFields,
  Role,
  type Permission,
} from '@atelier/contracts';

// Normalized (lowercase, `_`-stripped) substring tokens covering WAC/COGS/margin/fee/AP/budget fields
const RESTRICTED_SUBSTRING_RE =
  /wac|cogs|gmroi|landedcost|unitcost|grossmargin|contributionmargin|grossprofit|gatewayfee|netsettled|costprice|freightcost|importduty|packagingcost|inventoryvalue|openingvalue|closingvalue|runningvalue|remainingvalue|agingvalue|valuevariance|totalvaluevnd|shippingsubsidy|shrinkageloss|debitoffset|balancedue|supplierpayable|amountpayable|payableamount|totalpayable|marketingbudget|campaignbudget|budgetvnd|budgetcap|budgetspent|totalreturnvalue|linereturnvalue|carrierfeevariance|expectedfee|actualfee|netprofit|profitvnd|profitpct|profitmargin|unitprofit|actualmargin|projectedmargin|estimatedmargin|truenetroas|gianhap/;

const RESTRICTED_EXACT_NORMALIZED: ReadonlySet<string> = new Set([
  'cost',
  'margin',
  'marginpct',
  'poas',
  'totalpovaluevnd',
  'totalgrnvaluevnd',
  'totalrtvvaluevnd',
  'affiliatecommissionvnd',
]);

// Storefront-only extra stripped keys (normalized without `_`), including `minmarginguardpct`
const STOREFRONT_EXTRA_NORMALIZED: ReadonlySet<string> = new Set([
  'minmarginguardpct',
  'commissionratebps',
  'commissionamountvnd',
  'supplierid',
  'suppliername',
  'suppliercode',
  'supplierbatchcode',
  'assignedwarehousecode',
  'wholesalecostvnd',
  'wholesalepricevnd',
]);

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

export function isStage5RestrictedCostKey(key: string): boolean {
  if (!key || SAFE_METADATA_KEYS.has(key)) return false;
  if (isLayer5RestrictedFieldKey(key)) return true;
  const norm = key.toLowerCase().replace(/_/g, '');
  return (
    RESTRICTED_EXACT_NORMALIZED.has(norm) ||
    norm.endsWith('costvnd') ||
    norm.endsWith('marginvnd') ||
    norm.endsWith('marginpct') ||
    RESTRICTED_SUBSTRING_RE.test(norm)
  );
}

function isSensitiveStorefrontKey(key: string): boolean {
  if (!key) return false;
  const norm = key.toLowerCase().replace(/_/g, '');
  return STOREFRONT_EXTRA_NORMALIZED.has(norm) || isStage5RestrictedCostKey(key);
}

function stripRecursive(
  value: unknown,
  predicate: (key: string) => boolean,
  seen: WeakSet<object> = new WeakSet<object>(),
): unknown {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (value instanceof Date) return new Date(value.getTime());
  if (seen.has(value)) return undefined;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => stripRecursive(item, predicate, seen));
    }
    const cleaned: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (!predicate(key)) {
        cleaned[key] = stripRecursive(entry, predicate, seen);
      }
    }
    return cleaned;
  } finally {
    seen.delete(value);
  }
}

/**
 * Unconditionally strips ALL Layer-5 & Stage-6 cost/WAC/COGS/landed-cost/margin/fee/AP
 * fields plus internal supplier/warehouse allocation metadata for Storefront (:3000) responses.
 */
export function stripStorefrontSensitiveFields<T>(payload: T): T {
  const harnessRedacted = redactRestrictedFields(payload, [Role.CUSTOMER]);
  return stripRecursive(harnessRedacted, isSensitiveStorefrontKey) as T;
}

/**
 * Role-aware Layer-5 BFF redaction delegating canonical restricted-key stripping to
 * `@atelier/ai-harness`'s `redactRestrictedFields` plus BFF substring/Stage-9B rules.
 */
export function redactBffLayer5Fields<T>(
  payload: T,
  roles: readonly Role[] | Role,
  grantedPermissions?: readonly Permission[],
): T {
  if (canReadCostPrice(roles, grantedPermissions)) return payload;
  return stripRecursive(
    redactRestrictedFields(payload, roles, grantedPermissions),
    isStage5RestrictedCostKey,
  ) as T;
}

const DEFAULT_MARGIN_GUARD_BLOCKED_MESSAGE =
  'Mức giảm giá vượt ngưỡng bảo vệ biên lợi nhuận tối thiểu (Margin Guard). Vui lòng điều chỉnh mức giảm hoặc liên hệ Quản trị cao nhất.';

const DEFAULT_MARGIN_GUARD_HITL_MESSAGE =
  'Mức giảm giá chạm ngưỡng kiểm soát biên lợi nhuận và đã được chuyển sang trạng thái chờ SUPER_ADMIN phê duyệt (HITL).';

export function isSuperAdminRole(roles: readonly Role[] | Role): boolean {
  return (typeof roles === 'string' ? [roles] : roles).includes(Role.SUPER_ADMIN);
}

/**
 * Strict Marketing Layer-5 Redaction: ONLY `SUPER_ADMIN` may receive WAC/COGS/True Net Profit/ROAS.
 */
export function redactMarketingLayer5Fields<T>(
  payload: T,
  roles: readonly Role[] | Role,
): T {
  if (isSuperAdminRole(roles)) return payload;
  return stripRecursive(
    redactRestrictedFields(payload, [Role.CATALOG_AI_OPERATOR]),
    isStage5RestrictedCostKey,
  ) as T;
}

function buildSafeMarginGuardObject(raw: Record<string, unknown>): {
  marginGuardPassed: false;
  code: 'MARGIN_GUARD_BLOCKED' | 'MARGIN_GUARD_HITL_REQUIRED';
  message: string;
  status?: string;
  id?: string;
} {
  const isHitl =
    String(raw.code ?? '').toUpperCase() === 'MARGIN_GUARD_HITL_REQUIRED' ||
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
 * Guarantees any `MARGIN_GUARD_BLOCKED` / `MARGIN_GUARD_HITL_REQUIRED` response for
 * non-SUPER_ADMIN roles returns ONLY safe status/code/message fields with 0 numeric cost/margin fields.
 */
export function sanitizeMarginGuardResponse<T>(
  payload: T,
  roles: readonly Role[] | Role,
): T {
  const redacted = redactMarketingLayer5Fields(payload, roles);
  const redactedRec = isSuperAdminRole(roles) ? null : asRecord(redacted);
  if (!redactedRec) return redacted;

  const root = { ...redactedRec };

  if (isMarginGuardViolationRecord(root)) {
    return buildSafeMarginGuardObject(root) as unknown as T;
  }

  const errObj = asRecord(root.error);
  if (errObj) {
    const detailsObj = asRecord(errObj.details);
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

  const dataObj = asRecord(root.data);
  if (dataObj) {
    if (isMarginGuardViolationRecord(dataObj)) {
      root.data = buildSafeMarginGuardObject(dataObj);
      return root as unknown as T;
    }
    const marginGuard = asRecord(dataObj.marginGuard);
    if (isMarginGuardViolationRecord(marginGuard)) {
      root.data = {
        ...dataObj,
        marginGuard: buildSafeMarginGuardObject(marginGuard!),
        marginGuardPassed: false,
      };
    }
  }

  return root as unknown as T;
}

export function buildCanonicalQueryString(query: Record<string, unknown>): string {
  const pairs: Array<[string, string]> = [];
  for (const [key, rawValue] of Object.entries(query)) {
    if (rawValue === undefined || rawValue === null) continue;
    for (const item of Array.isArray(rawValue) ? rawValue : [rawValue]) {
      if (item !== undefined && item !== null) {
        const str = String(item).trim();
        if (str !== '') pairs.push([key, str]);
      }
    }
  }
  pairs.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
  const params = new URLSearchParams();
  for (const [k, v] of pairs) params.append(k, v);
  return params.toString();
}
