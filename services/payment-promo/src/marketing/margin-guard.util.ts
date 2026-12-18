/**
 * Layer-5 Safe Margin Guard Utility
 *
 * SECURITY INVARIANT:
 * - NEVER return numeric WAC, unit cost, total cost, COGS, profit VND, or exact gross margin %
 *   in any error payload or response body exposed to non-cost-authorized operators (`CATALOG_AI_OPERATOR`,
 *   `ORDER_STAFF`, `CUSTOMER`, `SUPPLIER`).
 * - When a discount breaches `minMarginGuardPct`, return ONLY:
 *   `{ marginGuardPassed: false, code: 'MARGIN_GUARD_BLOCKED', message }`
 */

export interface MarginGuardCheckResult {
  marginGuardPassed: boolean;
  code?: 'MARGIN_GUARD_BLOCKED' | 'MARGIN_GUARD_HITL_REQUIRED';
  message?: string;
}

export interface MarginGuardItemInput {
  skuId?: string;
  skuCode?: string;
  qty: number;
  unitPriceVnd: number;
  /** Internal cost / WAC per unit (strictly NEVER echoed in output!) */
  unitCostVnd?: number | null;
}

export const MARGIN_GUARD_BLOCKED_MESSAGE =
  'Mức giảm giá vượt ngưỡng bảo vệ biên lợi nhuận tối thiểu của chiến dịch. / Discount blocked by minimum margin guard policy.';

export const MARGIN_GUARD_HITL_REQUIRED_MESSAGE =
  'Biên lợi nhuận gộp dự kiến thấp hơn ngưỡng an toàn. Chương trình đã chuyển sang trạng thái chờ SUPER_ADMIN phê duyệt (HITL).';

/**
 * Evaluates margin guard specifically for Promotion / Flash Sale creation & activation HITL flow.
 * Strictly returns ONLY `{ marginGuardPassed: true }` OR
 * `{ marginGuardPassed: false, code: 'MARGIN_GUARD_HITL_REQUIRED', message }` — ZERO WAC/COGS/margin leakage!
 */
export function evaluateHitlMarginGuard(params: {
  minMarginGuardPct: number | null | undefined;
  items: readonly MarginGuardItemInput[];
  totalItemDiscountVnd: number;
}): MarginGuardCheckResult {
  const res = evaluateMarginGuard(params);
  if (!res.marginGuardPassed) {
    return {
      marginGuardPassed: false,
      code: 'MARGIN_GUARD_HITL_REQUIRED',
      message: MARGIN_GUARD_HITL_REQUIRED_MESSAGE,
    };
  }
  return { marginGuardPassed: true };
}

/**
 * Evaluates whether net revenue after total item discounts still satisfies `minMarginGuardPct`.
 * Formula: `(netRevenueVnd - totalCostVnd) / netRevenueVnd * 100 >= minMarginGuardPct`.
 *
 * Strictly returns `{ marginGuardPassed: true }` OR `{ marginGuardPassed: false, code: 'MARGIN_GUARD_BLOCKED', message }`
 * with ZERO numeric cost/WAC/margin leakage!
 */
export function evaluateMarginGuard(params: {
  minMarginGuardPct: number | null | undefined;
  items: readonly MarginGuardItemInput[];
  totalItemDiscountVnd: number;
}): MarginGuardCheckResult {
  const minMarginPct = Number(params.minMarginGuardPct ?? 0);
  if (!Number.isFinite(minMarginPct) || minMarginPct <= 0) {
    return { marginGuardPassed: true };
  }

  let grossRevenueVnd = 0;
  let totalCostVnd = 0;
  let hasCostSignal = false;

  for (const item of params.items) {
    const qty = Math.max(0, Number(item.qty ?? 0));
    const price = Math.max(0, Number(item.unitPriceVnd ?? 0));
    grossRevenueVnd += qty * price;
    if (
      item.unitCostVnd !== undefined &&
      item.unitCostVnd !== null &&
      Number.isFinite(Number(item.unitCostVnd)) &&
      Number(item.unitCostVnd) > 0
    ) {
      hasCostSignal = true;
      totalCostVnd += qty * Math.max(0, Number(item.unitCostVnd));
    }
  }

  if (!hasCostSignal || grossRevenueVnd <= 0) {
    return { marginGuardPassed: true };
  }

  const netRevenueVnd = Math.max(0, grossRevenueVnd - Math.max(0, params.totalItemDiscountVnd));
  if (netRevenueVnd <= 0 || netRevenueVnd <= totalCostVnd) {
    return {
      marginGuardPassed: false,
      code: 'MARGIN_GUARD_BLOCKED',
      message: MARGIN_GUARD_BLOCKED_MESSAGE,
    };
  }

  const actualMarginPct = ((netRevenueVnd - totalCostVnd) / netRevenueVnd) * 100;
  if (actualMarginPct + 1e-6 < minMarginPct) {
    return {
      marginGuardPassed: false,
      code: 'MARGIN_GUARD_BLOCKED',
      message: MARGIN_GUARD_BLOCKED_MESSAGE,
    };
  }

  return { marginGuardPassed: true };
}

/**
 * Best-effort internal lookup of SKU WAC/cost from inventory service (strictly internal; never exposed).
 */
export async function fetchInternalSkuCostsMap(params: {
  inventoryServiceUrl?: string;
  internalServiceSecret?: string;
  skuIds: readonly string[];
}): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const baseUrl = params.inventoryServiceUrl?.trim();
  const uniqueSkus = Array.from(new Set(params.skuIds.map((s) => s.trim()).filter(Boolean)));
  if (!baseUrl || uniqueSkus.length === 0) {
    return out;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1_500);
  try {
    const resp = await fetch(
      `${baseUrl.replace(/\/+$/, '')}/v1/inventory/internal/sku-wac?skuIds=${encodeURIComponent(uniqueSkus.join(','))}`,
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'x-internal-secret': params.internalServiceSecret ?? '',
        },
        signal: controller.signal,
      },
    );
    if (!resp.ok) {
      return out;
    }
    const body = (await resp.json().catch(() => null)) as {
      data?: Record<string, number> | Array<{ skuId?: string; wacVnd?: number; unitCostVnd?: number }>;
      items?: Array<{ skuId?: string; wacVnd?: number; unitCostVnd?: number }>;
    } | null;
    const rawItems = Array.isArray(body?.data)
      ? body.data
      : Array.isArray(body?.items)
        ? body.items
        : null;
    if (rawItems) {
      for (const entry of rawItems) {
        const skuId = entry.skuId?.trim();
        const cost = Number(entry.wacVnd ?? entry.unitCostVnd ?? 0);
        if (skuId && Number.isFinite(cost) && cost > 0) {
          out.set(skuId, Math.round(cost));
        }
      }
    } else if (body?.data && typeof body.data === 'object') {
      for (const [skuId, val] of Object.entries(body.data)) {
        const cost = Number(val);
        if (skuId && Number.isFinite(cost) && cost > 0) {
          out.set(skuId, Math.round(cost));
        }
      }
    }
  } catch {
    // Non-fatal when inventory service is offline or endpoint absent
  } finally {
    clearTimeout(timer);
  }

  return out;
}
