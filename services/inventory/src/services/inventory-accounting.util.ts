import {
  InventoryAgingBucketKey,
  type InventoryAgingBucketKey as InventoryAgingBucketKeyValue,
  type InventoryAgingBucketSummary,
} from '@atelier/contracts';

export interface LandedCostLineInput {
  key: string;
  acceptedQty: number;
  poUnitCostVnd: number;
}

export interface LandedCostLineAllocation {
  key: string;
  acceptedQty: number;
  poUnitCostVnd: number;
  baseLineCostVnd: number;
  allocatedLandedCostVnd: number;
  effectiveUnitCostVnd: number;
  totalLineValueVnd: number;
}

/**
 * Allocates total landed cost proportionally across accepted GRN lines by
 * `line_base_cost / sum_base_cost` (falling back to `acceptedQty` if all base costs are 0).
 * Any integer rounding remainder is assigned to the largest accepted line so
 * `SUM(allocatedLandedCostVnd) === totalLandedCostVnd` (100% exact).
 */
export function allocateGrnLandedCosts(
  lines: readonly LandedCostLineInput[],
  totalLandedCostVnd: number,
): Map<string, LandedCostLineAllocation> {
  const safeTotalLanded = Math.max(0, Math.round(totalLandedCostVnd));
  const result = new Map<string, LandedCostLineAllocation>();

  const acceptedLines = lines.filter((line) => line.acceptedQty > 0);
  const baseCosts = acceptedLines.map((line) => ({
    line,
    baseCost: Math.max(0, Math.round(line.acceptedQty * line.poUnitCostVnd)),
  }));
  const sumBaseCost = baseCosts.reduce((sum, entry) => sum + entry.baseCost, 0);
  const sumAcceptedQty = acceptedLines.reduce((sum, line) => sum + line.acceptedQty, 0);

  const allocations = new Map<string, number>();

  if (safeTotalLanded > 0 && acceptedLines.length > 0) {
    let allocatedSum = 0;
    let largestKey = acceptedLines[0].key;
    let largestWeight = -1;

    for (const entry of baseCosts) {
      const weight = sumBaseCost > 0 ? entry.baseCost : entry.line.acceptedQty;
      const denom = sumBaseCost > 0 ? sumBaseCost : sumAcceptedQty;
      const share = denom > 0 ? Math.floor((safeTotalLanded * weight) / denom) : 0;
      allocations.set(entry.line.key, share);
      allocatedSum += share;

      if (weight > largestWeight) {
        largestWeight = weight;
        largestKey = entry.line.key;
      }
    }

    const remainder = safeTotalLanded - allocatedSum;
    if (remainder !== 0) {
      allocations.set(largestKey, (allocations.get(largestKey) ?? 0) + remainder);
    }
  }

  for (const line of lines) {
    const baseLineCostVnd = Math.max(0, Math.round(line.acceptedQty * line.poUnitCostVnd));
    const allocatedLandedCostVnd = allocations.get(line.key) ?? 0;
    const effectiveUnitCostVnd =
      line.acceptedQty > 0
        ? Math.max(0, line.poUnitCostVnd + Math.round(allocatedLandedCostVnd / line.acceptedQty))
        : Math.max(0, line.poUnitCostVnd);
    const totalLineValueVnd =
      line.acceptedQty > 0 ? line.acceptedQty * effectiveUnitCostVnd : 0;

    result.set(line.key, {
      key: line.key,
      acceptedQty: line.acceptedQty,
      poUnitCostVnd: line.poUnitCostVnd,
      baseLineCostVnd,
      allocatedLandedCostVnd,
      effectiveUnitCostVnd,
      totalLineValueVnd,
    });
  }

  return result;
}

export interface MovingWacResult {
  newOnHandQty: number;
  newTotalValueVnd: number;
  newWeightedAvgCostVnd: number;
  inboundTotalValueVnd: number;
}

/**
 * Computes updated Moving Weighted Average Cost (Moving WAC) atomically for an inbound
 * movement (GRN or RMA restock).
 *
 * `WAC_new = Math.round((totalValueOld + inboundQty * effectiveUnitCost) / (onHandOld + inboundQty))`
 * When `totalValueOld === onHandOld * wacOld` (standard case), this matches
 * `Math.round((onHandOld * wacOld + inboundQty * effectiveUnitCost) / (onHandOld + inboundQty))`
 * identically while preserving exact 0 VND variance against cumulative ledger values.
 */
export function computeMovingWacInbound(params: {
  onHandOld: number;
  wacOld: number;
  totalValueOld: number;
  inboundQty: number;
  effectiveUnitCostVnd: number;
}): MovingWacResult {
  const safeOnHandOld = Math.max(0, Math.trunc(params.onHandOld));
  const safeWacOld = Math.max(0, Math.round(params.wacOld));
  const safeTotalValueOld = Math.max(0, Math.round(params.totalValueOld));
  const safeInboundQty = Math.max(0, Math.trunc(params.inboundQty));
  const safeUnitCost = Math.max(0, Math.round(params.effectiveUnitCostVnd));

  const inboundTotalValueVnd = safeInboundQty * safeUnitCost;
  const newOnHandQty = safeOnHandOld + safeInboundQty;
  const newTotalValueVnd = safeTotalValueOld + inboundTotalValueVnd;

  if (newOnHandQty <= 0) {
    return {
      newOnHandQty: 0,
      newTotalValueVnd: 0,
      newWeightedAvgCostVnd: safeUnitCost > 0 ? safeUnitCost : safeWacOld,
      inboundTotalValueVnd: 0,
    };
  }

  const newWeightedAvgCostVnd = Math.round(newTotalValueVnd / newOnHandQty);
  return {
    newOnHandQty,
    newTotalValueVnd,
    newWeightedAvgCostVnd,
    inboundTotalValueVnd,
  };
}

export function classifyAgingBucket(ageDays: number): InventoryAgingBucketKeyValue {
  const safeDays = Math.max(0, Math.floor(ageDays));
  if (safeDays <= 30) return InventoryAgingBucketKey.DAYS_0_30;
  if (safeDays <= 60) return InventoryAgingBucketKey.DAYS_31_60;
  if (safeDays <= 90) return InventoryAgingBucketKey.DAYS_61_90;
  return InventoryAgingBucketKey.DAYS_90_PLUS;
}

export function computeAgeDays(receivedAt: Date | string, nowMs: number = Date.now()): number {
  const ts = receivedAt instanceof Date ? receivedAt.getTime() : new Date(receivedAt).getTime();
  if (!Number.isFinite(ts)) {
    return 0;
  }
  return Math.max(0, Math.floor((nowMs - ts) / 86_400_000));
}

export function buildAgingBucketSummaries(
  lots: ReadonlyArray<{ ageDays: number; remainingQty: number; remainingValueVnd: number }>,
): InventoryAgingBucketSummary[] {
  const orderedKeys: InventoryAgingBucketKeyValue[] = [
    InventoryAgingBucketKey.DAYS_0_30,
    InventoryAgingBucketKey.DAYS_31_60,
    InventoryAgingBucketKey.DAYS_61_90,
    InventoryAgingBucketKey.DAYS_90_PLUS,
  ];
  const acc = new Map<
    InventoryAgingBucketKeyValue,
    { lotCount: number; qty: number; valueVnd: number }
  >();
  for (const key of orderedKeys) {
    acc.set(key, { lotCount: 0, qty: 0, valueVnd: 0 });
  }

  let totalQty = 0;
  for (const lot of lots) {
    if (lot.remainingQty <= 0) continue;
    const key = classifyAgingBucket(lot.ageDays);
    const entry = acc.get(key)!;
    entry.lotCount += 1;
    entry.qty += lot.remainingQty;
    entry.valueVnd += Math.max(0, Math.round(lot.remainingValueVnd));
    totalQty += lot.remainingQty;
  }

  return orderedKeys.map((bucket) => {
    const entry = acc.get(bucket)!;
    const sharePct =
      totalQty > 0 ? Math.round((entry.qty / totalQty) * 10_000) / 100 : 0;
    return {
      bucket,
      lotCount: entry.lotCount,
      qty: entry.qty,
      totalInventoryValueVnd: entry.valueVnd,
      agingValueVnd: entry.valueVnd,
      sharePct,
    };
  });
}

/**
 * Unwraps nested domain event envelopes (`OutboxRelayRunner` wrapper and/or `EventEnvelope`)
 * cleanly so consumers handle both direct domain payloads and wrapped envelopes seamlessly.
 */
export function unwrapDomainEventPayload(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  let current = raw as Record<string, unknown>;
  for (let depth = 0; depth < 3; depth += 1) {
    const nested = current.payload;
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      current = nested as Record<string, unknown>;
    } else {
      break;
    }
  }
  return current;
}
