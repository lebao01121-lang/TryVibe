import * as crypto from 'node:crypto';
import { HttpStatus } from '@nestjs/common';
import {
  ErrorCode,
  InventoryAgingBucketKey,
  isValidUuid,
  toIso,
  type InventoryAgingBucketKey as InventoryAgingBucketKeyValue,
  type InventoryAgingBucketSummary,
  type InventoryLedgerReason as InventoryLedgerReasonValue,
} from '@atelier/contracts';
import type { AtelierDbExecutor } from '@atelier/db-client';
import { createChildTraceparent } from '@atelier/observability';
import { ApiDomainException } from '../common/api-exception';

export const WAREHOUSE_CODE_ALIASES: Readonly<Record<string, string>> = {
  WH_HN_CENTRAL: 'CENTRAL_WH',
  HN_CENTRAL: 'CENTRAL_WH',
  CENTRAL: 'CENTRAL_WH',
  CENTRAL_WH: 'CENTRAL_WH',
  WH_HN: 'HN_ATELIER',
  HN: 'HN_ATELIER',
  HN_ATELIER: 'HN_ATELIER',
  WH_HCM: 'HCM_SHOWROOM',
  HCM: 'HCM_SHOWROOM',
  HCM_SHOWROOM: 'HCM_SHOWROOM',
};

export function normalizeWarehouseCode(raw: string): string {
  const upper = raw.trim().toUpperCase();
  return WAREHOUSE_CODE_ALIASES[upper] ?? upper;
}

export function extractSizeCodeFromSku(skuCode: string): string {
  const match = skuCode
    .trim()
    .match(/(?:^|[-_])(XXXL|3XL|2XL|XXL|XXS|XS|XL|FREESIZE|FREE|S|M|L|2[6-9]|3[0-4])$/i);
  return match ? match[1]!.toUpperCase() : 'M';
}

export function compareUuidAsc(a: string, b: string): number {
  const al = a.toLowerCase();
  const bl = b.toLowerCase();
  return al < bl ? -1 : al > bl ? 1 : a < b ? -1 : a > b ? 1 : 0;
}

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

export async function resolveActiveWarehouseTx(
  tx: AtelierDbExecutor,
  rawCode?: string,
): Promise<{ id: string; code: string; name: string }> {
  const mapped = normalizeWarehouseCode(rawCode?.trim() || 'CENTRAL_WH');
  const exact = await tx.query<{ id: string; code: string; name: string }>(
    'SELECT id, code, name FROM warehouses WHERE UPPER(code) = $1 LIMIT 1',
    [mapped],
  );
  if (exact.rows.length > 0) return exact.rows[0]!;
  const fallback = await tx.query<{ id: string; code: string; name: string }>(
    'SELECT id, code, name FROM warehouses WHERE is_active = TRUE ORDER BY priority ASC LIMIT 1',
  );
  if (fallback.rows.length === 0) {
    throw new ApiDomainException(
      HttpStatus.NOT_FOUND,
      ErrorCode.NOT_FOUND,
      'Không tìm thấy kho hợp lệ trong hệ thống.',
    );
  }
  return fallback.rows[0]!;
}

export async function resolveSkuFromStockLevelsTx(
  tx: AtelierDbExecutor,
  rawSku: string,
  rawSkuCode?: string,
): Promise<{ skuId: string; skuCode: string; productId: string }> {
  const trimmed = rawSku.trim();
  if (isValidUuid(trimmed)) {
    const byId = await tx.query<{ sku_id: string; sku_code: string | null; product_id: string }>(
      'SELECT sku_id, sku_code, product_id FROM stock_levels WHERE sku_id = $1 LIMIT 1',
      [trimmed],
    );
    if (byId.rows.length > 0) {
      return {
        skuId: byId.rows[0]!.sku_id,
        skuCode:
          rawSkuCode?.trim() || byId.rows[0]!.sku_code || trimmed.slice(0, 12).toUpperCase(),
        productId: byId.rows[0]!.product_id,
      };
    }
    return {
      skuId: trimmed,
      skuCode: rawSkuCode?.trim() || trimmed.slice(0, 12).toUpperCase(),
      productId: trimmed,
    };
  }

  const codeLookup = rawSkuCode?.trim() || trimmed;
  const byCode = await tx.query<{ sku_id: string; sku_code: string | null; product_id: string }>(
    'SELECT sku_id, sku_code, product_id FROM stock_levels WHERE UPPER(sku_code) = UPPER($1) LIMIT 1',
    [codeLookup],
  );
  if (byCode.rows.length > 0) {
    return {
      skuId: byCode.rows[0]!.sku_id,
      skuCode: byCode.rows[0]!.sku_code || codeLookup.toUpperCase(),
      productId: byCode.rows[0]!.product_id,
    };
  }
  throw new ApiDomainException(
    HttpStatus.BAD_REQUEST,
    ErrorCode.VALIDATION_ERROR,
    `Không tìm thấy SKU "${rawSku}" trong danh mục tồn kho.`,
  );
}

export async function upsertSkuValuationTx(
  tx: AtelierDbExecutor,
  params: {
    skuId: string;
    warehouseId: string;
    onHandQty: number;
    weightedAvgCostVnd: number;
    totalInventoryValueVnd: number;
    touchInboundTimestamps?: boolean;
  },
): Promise<void> {
  if (params.touchInboundTimestamps) {
    await tx.query(
      `INSERT INTO sku_valuations (
        sku_id, warehouse_id, on_hand_qty, weighted_avg_cost_vnd,
        total_inventory_value_vnd, first_inbound_at, last_inbound_at, updated_at
      ) VALUES ($1, $2, $3::int, $4::bigint, $5::bigint, NOW(), NOW(), NOW())
      ON CONFLICT (sku_id, warehouse_id) DO UPDATE SET
        on_hand_qty = EXCLUDED.on_hand_qty,
        weighted_avg_cost_vnd = EXCLUDED.weighted_avg_cost_vnd,
        total_inventory_value_vnd = EXCLUDED.total_inventory_value_vnd,
        first_inbound_at = COALESCE(sku_valuations.first_inbound_at, EXCLUDED.first_inbound_at),
        last_inbound_at = NOW(),
        updated_at = NOW()`,
      [
        params.skuId,
        params.warehouseId,
        params.onHandQty,
        params.weightedAvgCostVnd,
        params.totalInventoryValueVnd,
      ],
    );
    return;
  }
  await tx.query(
    `INSERT INTO sku_valuations (
      sku_id, warehouse_id, on_hand_qty, weighted_avg_cost_vnd,
      total_inventory_value_vnd, updated_at
    ) VALUES ($1, $2, $3::int, $4::bigint, $5::bigint, NOW())
    ON CONFLICT (sku_id, warehouse_id) DO UPDATE SET
      on_hand_qty = EXCLUDED.on_hand_qty,
      weighted_avg_cost_vnd = EXCLUDED.weighted_avg_cost_vnd,
      total_inventory_value_vnd = EXCLUDED.total_inventory_value_vnd,
      updated_at = NOW()`,
    [
      params.skuId,
      params.warehouseId,
      params.onHandQty,
      params.weightedAvgCostVnd,
      params.totalInventoryValueVnd,
    ],
  );
}

export async function insertCostLotTx(
  tx: AtelierDbExecutor,
  params: {
    lotId?: string;
    skuId: string;
    warehouseId: string;
    grnItemId?: string | null;
    supplierId?: string | null;
    batchCode: string;
    receivedAt?: Date | string | null;
    qty: number;
    landedUnitCostVnd: number;
  },
): Promise<string> {
  const lotId = params.lotId ?? crypto.randomUUID();
  const receivedAtIso = params.receivedAt ? toIso(params.receivedAt) : new Date().toISOString();
  await tx.query(
    `INSERT INTO inventory_cost_lots (
      lot_id, sku_id, warehouse_id, grn_item_id, supplier_id,
      batch_code, received_at, initial_qty, remaining_qty,
      landed_unit_cost_vnd, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8::int, $8::int, $9::bigint, NOW())`,
    [
      lotId,
      params.skuId,
      params.warehouseId,
      params.grnItemId ?? null,
      params.supplierId ?? null,
      params.batchCode,
      receivedAtIso,
      params.qty,
      params.landedUnitCostVnd,
    ],
  );
  return lotId;
}

export interface ConsumedFifoLotSnapshot {
  lotId: string;
  grnItemId: string | null;
  supplierId: string | null;
  batchCode: string;
  receivedAt: string;
  qty: number;
  landedUnitCostVnd: number;
}

export async function consumeFifoCostLotsTx(
  tx: AtelierDbExecutor,
  params: { skuId: string; warehouseId: string; qty: number },
): Promise<ConsumedFifoLotSnapshot[]> {
  let remaining = Math.max(0, Math.trunc(params.qty));
  if (remaining <= 0) return [];
  const openLots = await tx.query<{
    lot_id: string;
    grn_item_id: string | null;
    supplier_id: string | null;
    batch_code: string;
    received_at: Date | string;
    remaining_qty: number | string;
    landed_unit_cost_vnd: number | string;
  }>(
    `SELECT lot_id, grn_item_id, supplier_id, batch_code, received_at, remaining_qty, landed_unit_cost_vnd
     FROM inventory_cost_lots
     WHERE sku_id = $1 AND warehouse_id = $2 AND remaining_qty > 0
     ORDER BY received_at ASC, created_at ASC, lot_id ASC
     FOR UPDATE`,
    [params.skuId, params.warehouseId],
  );
  const consumed: ConsumedFifoLotSnapshot[] = [];
  for (const lot of openLots.rows) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, Number(lot.remaining_qty));
    if (take <= 0) continue;
    await tx.query(
      `UPDATE inventory_cost_lots
       SET remaining_qty = remaining_qty - $1::int
       WHERE lot_id = $2 AND remaining_qty >= $1::int`,
      [take, lot.lot_id],
    );
    consumed.push({
      lotId: lot.lot_id,
      grnItemId: lot.grn_item_id,
      supplierId: lot.supplier_id,
      batchCode: lot.batch_code,
      receivedAt: toIso(lot.received_at),
      qty: take,
      landedUnitCostVnd: Number(lot.landed_unit_cost_vnd),
    });
    remaining -= take;
  }
  return consumed;
}

export interface InventoryLedgerInsertInput {
  id?: string;
  skuId: string;
  warehouseId: string;
  deltaAvailable?: number;
  deltaReserved?: number;
  deltaCommitted?: number;
  deltaDamaged?: number;
  deltaInTransit?: number;
  balanceAvailableAfter: number;
  beforeQty?: number | null;
  afterQty?: number | null;
  unitCostVnd?: number;
  totalValueVnd?: number;
  wacAfterVnd?: number;
  batchCode?: string | null;
  reason: InventoryLedgerReasonValue;
  reasonCode?: string | null;
  referenceType?: string | null;
  referenceId?: string | null;
  transferRef?: string | null;
  actorId?: string | null;
  actorEmail?: string | null;
  note?: string | null;
}

export async function insertInventoryLedgerRowTx(
  tx: AtelierDbExecutor,
  entry: InventoryLedgerInsertInput,
): Promise<{ id: string; createdAt: string }> {
  const id = entry.id ?? crypto.randomUUID();
  const res = await tx.query<{ created_at: Date | string }>(
    `INSERT INTO inventory_ledger (
      id, sku_id, warehouse_id,
      delta_available, delta_reserved, delta_committed, delta_damaged, delta_in_transit,
      balance_available_after, before_qty, after_qty,
      unit_cost_vnd, total_value_vnd, wac_after_vnd, batch_code,
      reason, reason_code, reference_type, reference_id, transfer_ref,
      actor_id, actor_email, note, created_at
    ) VALUES (
      $1, $2, $3,
      $4::int, $5::int, $6::int, $7::int, $8::int,
      $9::int, $10::int, $11::int,
      $12::bigint, $13::bigint, $14::bigint, $15,
      $16, $17, $18, $19, $20,
      $21, $22, $23, NOW()
    )
    RETURNING created_at`,
    [
      id,
      entry.skuId,
      entry.warehouseId,
      entry.deltaAvailable ?? 0,
      entry.deltaReserved ?? 0,
      entry.deltaCommitted ?? 0,
      entry.deltaDamaged ?? 0,
      entry.deltaInTransit ?? 0,
      entry.balanceAvailableAfter,
      entry.beforeQty ?? entry.balanceAvailableAfter,
      entry.afterQty ?? entry.balanceAvailableAfter,
      entry.unitCostVnd ?? 0,
      entry.totalValueVnd ?? 0,
      entry.wacAfterVnd ?? 0,
      entry.batchCode ?? null,
      entry.reason,
      entry.reasonCode ?? entry.reason,
      entry.referenceType ?? null,
      entry.referenceId ?? null,
      entry.transferRef ?? null,
      entry.actorId ?? null,
      entry.actorEmail ?? null,
      entry.note ?? null,
    ],
  );
  return {
    id,
    createdAt: toIso(res.rows[0]?.created_at ?? new Date()),
  };
}

export async function postInternalJsonNonFatal(
  url: string,
  internalSecret: string,
  body: unknown,
  opts: {
    correlationId: string;
    traceparent?: string;
    timeoutMs?: number;
    onError?: (error: unknown) => void;
  },
): Promise<void> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), opts.timeoutMs ?? 3000);
  try {
    await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-secret': internalSecret,
        'X-Correlation-Id': opts.correlationId,
        traceparent: createChildTraceparent(opts.traceparent),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (error) {
    opts.onError?.(error);
  } finally {
    clearTimeout(timeout);
  }
}
