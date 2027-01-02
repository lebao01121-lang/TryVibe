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
 * Best-effort internal lookup of SKU Moving WAC / unit cost from inventory service
 * (strictly internal; NEVER exposed to non-cost-authorized roles).
 * Supports both `/v1/inventory/internal/sku-wac?skuIds=...` and the canonical
 * `services/inventory` (`:4004`) `/v1/inventory/valuations` Moving WAC endpoint.
 */
export async function fetchInternalSkuCostsMap(params: {
  inventoryServiceUrl?: string;
  internalServiceSecret?: string;
  skuIds: readonly string[];
}): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const baseUrl = params.inventoryServiceUrl?.trim().replace(/\/+$/, '');
  const uniqueSkus = Array.from(new Set(params.skuIds.map((s) => s.trim()).filter(Boolean)));
  if (!baseUrl || uniqueSkus.length === 0) {
    return out;
  }

  const recordCost = (key: string | undefined | null, rawCost: unknown): void => {
    const clean = key?.trim();
    const cost = Number(rawCost ?? 0);
    if (!clean || !Number.isFinite(cost) || cost <= 0) {
      return;
    }
    const rounded = Math.round(cost);
    const prev = out.get(clean) ?? 0;
    if (rounded > prev) {
      out.set(clean, rounded);
    }
    const upper = clean.toUpperCase();
    const prevUpper = out.get(upper) ?? 0;
    if (rounded > prevUpper) {
      out.set(upper, rounded);
    }
  };

  type ValuationLikeRow = {
    skuId?: string;
    skuCode?: string;
    wacVnd?: number;
    weightedAvgCostVnd?: number;
    unitCostVnd?: number;
    lastGrnUnitCostVnd?: number | null;
    onHandQty?: number;
  };

  const ingestValuationItems = (items: readonly ValuationLikeRow[]): void => {
    // Aggregate weighted average across multi-warehouse rows when onHandQty > 0
    const agg = new Map<string, { weightedSum: number; qtySum: number; maxCost: number; codes: Set<string> }>();
    for (const entry of items) {
      const idKey = entry.skuId?.trim() || entry.skuCode?.trim();
      const rawCost = Number(
        entry.weightedAvgCostVnd ??
          entry.wacVnd ??
          entry.unitCostVnd ??
          entry.lastGrnUnitCostVnd ??
          0,
      );
      if (!idKey || !Number.isFinite(rawCost) || rawCost <= 0) {
        continue;
      }
      const qty = Math.max(0, Number(entry.onHandQty ?? 0));
      const cur = agg.get(idKey) ?? { weightedSum: 0, qtySum: 0, maxCost: 0, codes: new Set<string>() };
      if (qty > 0) {
        cur.weightedSum += rawCost * qty;
        cur.qtySum += qty;
      }
      if (rawCost > cur.maxCost) {
        cur.maxCost = rawCost;
      }
      if (entry.skuId?.trim()) cur.codes.add(entry.skuId.trim());
      if (entry.skuCode?.trim()) cur.codes.add(entry.skuCode.trim());
      agg.set(idKey, cur);
    }

    for (const bucket of agg.values()) {
      const resolvedWac =
        bucket.qtySum > 0 ? Math.round(bucket.weightedSum / bucket.qtySum) : Math.round(bucket.maxCost);
      for (const alias of bucket.codes) {
        recordCost(alias, resolvedWac);
      }
    }
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1_500);
  try {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'x-internal-secret': params.internalServiceSecret ?? '',
    };

    // 1. Direct internal batch endpoint (fast path / backward-compatible hook)
    const resp = await fetch(
      `${baseUrl}/v1/inventory/internal/sku-wac?skuIds=${encodeURIComponent(uniqueSkus.join(','))}`,
      {
        method: 'GET',
        headers,
        signal: controller.signal,
      },
    ).catch(() => null);

    if (resp?.ok) {
      const body = (await resp.json().catch(() => null)) as {
        data?:
          | Record<string, number>
          | ValuationLikeRow[]
          | { items?: ValuationLikeRow[] };
        items?: ValuationLikeRow[];
      } | null;
      const rawItems = Array.isArray(body?.data)
        ? body.data
        : Array.isArray(body?.items)
          ? body.items
          : body?.data &&
              typeof body.data === 'object' &&
              Array.isArray((body.data as { items?: ValuationLikeRow[] }).items)
            ? (body.data as { items: ValuationLikeRow[] }).items
            : null;
      if (rawItems) {
        ingestValuationItems(rawItems);
      } else if (body?.data && typeof body.data === 'object') {
        for (const [skuKey, val] of Object.entries(body.data as Record<string, unknown>)) {
          recordCost(skuKey, val);
        }
      }
    }

    // 2. Canonical services/inventory (:4004) Moving WAC endpoint fallback (`/v1/inventory/valuations`)
    const unresolvedSkus = uniqueSkus.filter(
      (sku) => !out.has(sku) && !out.has(sku.toUpperCase()),
    );
    if (unresolvedSkus.length > 0) {
      const valuationsUrl =
        unresolvedSkus.length === 1
          ? `${baseUrl}/v1/inventory/valuations?skuId=${encodeURIComponent(unresolvedSkus[0]!)}`
          : `${baseUrl}/v1/inventory/valuations`;
      const valResp = await fetch(valuationsUrl, {
        method: 'GET',
        headers,
        signal: controller.signal,
      }).catch(() => null);

      if (valResp?.ok) {
        const valBody = (await valResp.json().catch(() => null)) as {
          data?: { items?: ValuationLikeRow[] } | ValuationLikeRow[];
          items?: ValuationLikeRow[];
        } | null;
        const valItems = Array.isArray(valBody?.data)
          ? valBody.data
          : valBody?.data && Array.isArray(valBody.data.items)
            ? valBody.data.items
            : Array.isArray(valBody?.items)
              ? valBody.items
              : [];
        if (valItems.length > 0) {
          ingestValuationItems(valItems);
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
