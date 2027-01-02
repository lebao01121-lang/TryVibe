import { HttpStatus } from '@nestjs/common';
import {
  ErrorCode,
  InventoryLedgerReason,
  isValidUuid,
  toIso,
  type InventoryCostLotDto,
  type InventoryLedgerEntryDto,
  type InventoryLedgerReason as InventoryLedgerReasonValue,
  type InventoryValuationsQuery,
  type InventoryValuationsResponseDto,
  type PagePagination,
  type ReservationStatus as ReservationStatusValue,
  type ReservationType as ReservationTypeValue,
  type ReservedStockLine,
  type RmaRestockRequest,
  type RmaRestockResponse,
  type SkuValuationDto,
  type StockCardMovementDto,
  type StockCardQuery,
  type StockCardResponseDto,
  type StockLevelAdminDto,
  type StockReservationAdminDto,
  type WarehouseDto,
  type WarehouseType as WarehouseTypeValue,
} from '@atelier/contracts';
import type { AtelierDbExecutor } from '@atelier/db-client';
import { ApiDomainException } from '../common/api-exception';
import { parseColorAndSize } from './inbound-documents.util';
import {
  buildAgingBucketSummaries,
  classifyAgingBucket,
  computeAgeDays,
  normalizeWarehouseCode,
} from './inventory-accounting.util';

export interface WarehouseRow {
  id: string;
  code: string;
  name: string;
  type: WarehouseTypeValue;
  province_code: string;
  city: string;
  address: string | null;
  supports_2h_delivery: boolean;
  priority: number;
  is_active: boolean;
  created_at: Date | string;
}

export interface StockLevelRow {
  sku_id: string;
  warehouse_id: string;
  product_id: string;
  sku_code: string | null;
  available_qty: number;
  reserved_qty: number;
  committed_qty: number;
  in_transit_qty?: number;
  damaged_qty: number;
  safety_threshold: number;
  version: number;
  updated_at: Date | string;
}

export interface StockLevelJoinedRow extends StockLevelRow {
  warehouse_code: string;
  warehouse_name: string;
  warehouse_type: WarehouseTypeValue;
  warehouse_priority: number;
}

export interface SkuValuationRow {
  sku_id: string;
  warehouse_id: string;
  on_hand_qty: number | string;
  weighted_avg_cost_vnd: number | string;
  total_inventory_value_vnd: number | string;
  last_grn_unit_cost_vnd: number | string | null;
  first_inbound_at: Date | string | null;
  last_inbound_at: Date | string | null;
  updated_at: Date | string;
}

export interface InventoryCostLotRow {
  lot_id: string;
  sku_id: string;
  warehouse_id: string;
  grn_item_id: string | null;
  supplier_id: string | null;
  batch_code: string;
  received_at: Date | string;
  initial_qty: number | string;
  remaining_qty: number | string;
  landed_unit_cost_vnd: number | string;
  created_at: Date | string;
  warehouse_code?: string | null;
  sku_code?: string | null;
}

export interface ReservationRow {
  id: string;
  idempotency_key: string;
  reservation_type: ReservationTypeValue;
  reference_id: string;
  status: ReservationStatusValue;
  expires_at: Date | string;
  committed_at: Date | string | null;
  shipped_at?: Date | string | null;
  released_at: Date | string | null;
  created_at: Date | string;
}

export interface ReservationItemJoinedRow {
  id: string;
  reservation_id: string;
  sku_id: string;
  warehouse_id: string;
  warehouse_code: string;
  qty: number;
}

export interface LedgerJoinedRow {
  id: string;
  sku_id: string;
  sku_code: string | null;
  warehouse_id: string;
  warehouse_code: string | null;
  delta_available: number;
  delta_reserved: number;
  delta_committed: number;
  delta_damaged: number;
  delta_in_transit?: number;
  balance_available_after: number;
  before_qty: number | null;
  after_qty: number | null;
  unit_cost_vnd?: number | string | null;
  total_value_vnd?: number | string | null;
  wac_after_vnd?: number | string | null;
  batch_code?: string | null;
  reason: InventoryLedgerReasonValue;
  reason_code: string | null;
  reference_type?: string | null;
  reference_id: string | null;
  transfer_ref: string | null;
  actor_id: string | null;
  actor_email: string | null;
  note: string | null;
  created_at: Date | string;
}

export interface WarehouseAdminViewDto extends WarehouseDto {
  provinceCode: string;
  supports2hDelivery: boolean;
  totalAvailableQty: number;
  totalReservedQty: number;
  totalCommittedQty: number;
}

export interface LedgerAdminViewDto extends InventoryLedgerEntryDto {
  skuCode?: string;
  movementType: InventoryLedgerReasonValue;
  deltaQty: number;
  deltaDamaged: number;
  balanceAvailableAfter: number;
  beforeQty: number | null;
  afterQty: number | null;
  reasonCode: string | null;
  transferRef: string | null;
  actorEmail: string | null;
}

export interface PaginatedLedgerResult {
  items: LedgerAdminViewDto[];
  pagination: PagePagination;
}

export interface InventoryAdjustmentInput {
  sku: string;
  warehouseCode: string;
  deltaAvailable?: number;
  deltaDamaged?: number;
  reasonCode: string;
  note?: string;
  actorId?: string | null;
  actorEmail?: string | null;
}

export interface InventoryAdjustmentResult {
  before: StockLevelAdminExtendedDto;
  after: StockLevelAdminExtendedDto;
  ledgerEntry: LedgerAdminViewDto;
}

export interface CreateWarehouseInput {
  code: string;
  name: string;
  city: string;
  address?: string | null;
  isActive?: boolean;
  warehouseType?: WarehouseTypeValue;
  provinceCode?: string;
  supports2hDelivery?: boolean;
  priority?: number;
}

export interface UpdateWarehouseInput {
  name?: string;
  city?: string;
  address?: string | null;
  isActive?: boolean;
  warehouseType?: WarehouseTypeValue;
  provinceCode?: string;
  supports2hDelivery?: boolean;
  priority?: number;
}

export interface UpdateSafetyThresholdInput {
  sku: string;
  safetyThreshold: number;
  warehouseCode?: string;
}

export interface UpdateSafetyThresholdResult {
  before:
    | StockLevelAdminExtendedDto
    | {
        skuId: string;
        skuCode?: string;
        safetyThreshold: number;
        warehouses: StockLevelAdminExtendedDto[];
      };
  after:
    | StockLevelAdminExtendedDto
    | {
        skuId: string;
        skuCode?: string;
        safetyThreshold: number;
        warehouses: StockLevelAdminExtendedDto[];
      };
  updatedRows: StockLevelAdminExtendedDto[];
}

export interface ExpireSweepResult {
  expiredCount: number;
  expiredReservationIds: string[];
  expiredReferenceIds: string[];
  restoredSkus: Array<{ skuId: string; restoredQty: number; newAvailableQty: number }>;
}

export interface TestSetStockInput {
  skuId: string;
  availableQty: number;
  reservedQty?: number;
  committedQty?: number;
  damagedQty?: number;
  warehouseCode?: string;
  productId?: string;
}

export type RmaRestockInput = RmaRestockRequest & {
  orderItemId?: string | null;
  lineIndex?: number | null;
};

export type RmaRestockResult = RmaRestockResponse;

export interface StockLevelAdminExtendedDto extends StockLevelAdminDto {
  damagedQty: number;
}

export interface LowStockSkuItemDto {
  skuId: string;
  skuCode: string | null;
  productId: string;
  sizeCode: string | null;
  size: string | null;
  warehouseId: string | null;
  warehouseCode: string | null;
  warehouseName: string | null;
  availableQty: number;
  stockQty: number;
  reservedQty: number;
  committedQty: number;
  safetyThreshold: number;
  lowStockWarning: boolean;
  isOutOfStock: boolean;
  updatedAt: string;
}

export interface LowStockSkusResponseDto {
  items: LowStockSkuItemDto[];
  total: number;
  threshold: number | null;
  warehouseCode: string | null;
}

export interface SyncCatalogSkuItem {
  skuId: string;
  skuCode?: string;
  productId: string;
  sizeCode?: string;
  defaultQty?: number;
}

export interface SyncCatalogSkusResult {
  receivedCount: number;
  insertedSkuCount: number;
  skippedExistingCount: number;
  totalDistinctSkus: number;
}

export interface InventoryOpsSummaryDto {
  totalSkus: number;
  lowStockCount: number;
  outOfStockCount: number;
  lowStockSkus: number;
  outOfStockSkus: number;
  activeReservationsCount: number;
  totalAvailableQty: number;
  totalReservedQty: number;
  totalCommittedQty: number;
  totalDamagedQty: number;
  pendingAiDraftPosCount: number;
}

export function mapWarehouseRow(
  row: WarehouseRow,
  totalAvailableQty: number,
  totalReservedQty: number,
  totalCommittedQty: number,
): WarehouseAdminViewDto {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    warehouseType: row.type,
    provinceCode: row.province_code,
    city: row.city || row.province_code,
    address: row.address,
    supports2hDelivery: Boolean(row.supports_2h_delivery),
    isActive: Boolean(row.is_active),
    priority: Number(row.priority),
    createdAt: toIso(row.created_at),
    totalAvailableQty,
    totalReservedQty,
    totalCommittedQty,
  };
}

export function mapJoinedStockRow(row: StockLevelJoinedRow): StockLevelAdminExtendedDto {
  const avail = Number(row.available_qty);
  const threshold = Number(row.safety_threshold);
  return {
    id: `${row.sku_id}:${row.warehouse_id}`,
    skuId: row.sku_id,
    ...(row.sku_code ? { skuCode: row.sku_code } : {}),
    productId: row.product_id,
    warehouseId: row.warehouse_id,
    warehouseCode: row.warehouse_code,
    warehouseName: row.warehouse_name,
    availableQty: avail,
    reservedQty: Number(row.reserved_qty),
    committedQty: Number(row.committed_qty),
    damagedQty: Number(row.damaged_qty ?? 0),
    safetyThreshold: threshold,
    lowStockWarning: avail >= 1 && avail <= threshold,
    updatedAt: toIso(row.updated_at),
  };
}

export function buildStockLevelExtendedDto(params: {
  skuId: string;
  skuCode: string | null;
  productId: string;
  warehouse: WarehouseRow;
  availableQty: number;
  reservedQty: number;
  committedQty: number;
  damagedQty: number;
  safetyThreshold: number;
  updatedAt: string;
}): StockLevelAdminExtendedDto {
  return {
    id: `${params.skuId}:${params.warehouse.id}`,
    skuId: params.skuId,
    ...(params.skuCode ? { skuCode: params.skuCode } : {}),
    productId: params.productId,
    warehouseId: params.warehouse.id,
    warehouseCode: params.warehouse.code,
    warehouseName: params.warehouse.name,
    availableQty: params.availableQty,
    reservedQty: params.reservedQty,
    committedQty: params.committedQty,
    damagedQty: params.damagedQty,
    safetyThreshold: params.safetyThreshold,
    lowStockWarning: params.availableQty >= 1 && params.availableQty <= params.safetyThreshold,
    updatedAt: params.updatedAt,
  };
}

export async function loadReservationItemsFromDb(
  runner: AtelierDbExecutor,
  reservationId: string,
): Promise<ReservedStockLine[]> {
  const res = await runner.query<ReservationItemJoinedRow>(
    `SELECT sri.id, sri.reservation_id, sri.sku_id, sri.warehouse_id,
            w.code AS warehouse_code, sri.qty
     FROM stock_reservation_items sri
     INNER JOIN warehouses w ON w.id = sri.warehouse_id
     WHERE sri.reservation_id = $1
     ORDER BY sri.sku_id ASC, w.code ASC`,
    [reservationId],
  );

  return res.rows.map((row) => ({
    skuId: row.sku_id,
    qty: Number(row.qty),
    warehouseId: row.warehouse_id,
    warehouseCode: row.warehouse_code,
  }));
}

export async function queryAdminWarehouses(
  db: AtelierDbExecutor,
): Promise<WarehouseAdminViewDto[]> {
  const res = await db.query<
    WarehouseRow & {
      total_available: number | string;
      total_reserved: number | string;
      total_committed: number | string;
    }
  >(
    `SELECT w.*,
            COALESCE(SUM(sl.available_qty), 0)::int AS total_available,
            COALESCE(SUM(sl.reserved_qty), 0)::int AS total_reserved,
            COALESCE(SUM(sl.committed_qty), 0)::int AS total_committed
     FROM warehouses w
     LEFT JOIN stock_levels sl ON sl.warehouse_id = w.id
     GROUP BY w.id
     ORDER BY w.priority ASC, w.code ASC`,
  );

  return res.rows.map((row) =>
    mapWarehouseRow(
      row,
      Number(row.total_available),
      Number(row.total_reserved),
      Number(row.total_committed),
    ),
  );
}

export async function queryAdminStockLevels(
  db: AtelierDbExecutor,
  query: {
    warehouseCode?: string;
    lowStockOnly?: boolean;
    outOfStockOnly?: boolean;
    q?: string;
    limit?: number;
  },
): Promise<StockLevelAdminExtendedDto[]> {
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (query.warehouseCode && query.warehouseCode.trim()) {
    params.push(query.warehouseCode.trim().toUpperCase());
    conditions.push(`UPPER(w.code) = $${params.length}`);
  }

  if (query.lowStockOnly) {
    conditions.push('sl.available_qty >= 1 AND sl.available_qty <= sl.safety_threshold');
  }

  if (query.outOfStockOnly) {
    conditions.push('sl.available_qty = 0');
  }

  if (query.q && query.q.trim()) {
    params.push(`%${query.q.trim()}%`);
    const p = `$${params.length}`;
    conditions.push(
      `(COALESCE(sl.sku_code, '') ILIKE ${p} OR sl.sku_id::text ILIKE ${p} OR sl.product_id::text ILIKE ${p} OR w.code ILIKE ${p} OR w.name ILIKE ${p})`,
    );
  }

  const limit = Math.min(Math.max(Number(query.limit ?? 1000) || 1000, 1), 2500);
  params.push(limit);

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const res = await db.query<StockLevelJoinedRow>(
    `SELECT sl.*,
            w.code AS warehouse_code,
            w.name AS warehouse_name,
            w.type AS warehouse_type,
            w.priority AS warehouse_priority
     FROM stock_levels sl
     INNER JOIN warehouses w ON w.id = sl.warehouse_id
     ${whereClause}
     ORDER BY sl.available_qty ASC, w.priority ASC, COALESCE(sl.sku_code, sl.sku_id::text) ASC
     LIMIT $${params.length}`,
    params,
  );

  return res.rows.map(mapJoinedStockRow);
}

export async function queryLowStockSkus(
  db: AtelierDbExecutor,
  query: {
    threshold?: number;
    warehouseCode?: string;
    limit?: number;
    includeOutOfStock?: boolean;
  },
): Promise<LowStockSkusResponseDto> {
  const threshold =
    typeof query.threshold === 'number' && Number.isFinite(query.threshold)
      ? Math.max(0, Math.trunc(query.threshold))
      : undefined;
  const includeOutOfStock = query.includeOutOfStock !== false;
  const limit = Math.min(Math.max(Number(query.limit ?? 200) || 200, 1), 1000);
  const normalizedWarehouseCode = query.warehouseCode?.trim()
    ? normalizeWarehouseCode(query.warehouseCode)
    : null;

  if (normalizedWarehouseCode) {
    const conditions: string[] = ['w.is_active = TRUE', 'UPPER(w.code) = $1'];
    const params: unknown[] = [normalizedWarehouseCode];

    if (threshold !== undefined) {
      params.push(threshold);
      conditions.push(`sl.available_qty <= $${params.length}`);
    } else {
      conditions.push('sl.available_qty <= sl.safety_threshold');
    }

    if (!includeOutOfStock) {
      conditions.push('sl.available_qty >= 1');
    }

    params.push(limit);

    const res = await db.query<StockLevelJoinedRow>(
      `SELECT sl.*,
              w.code AS warehouse_code,
              w.name AS warehouse_name,
              w.type AS warehouse_type,
              w.priority AS warehouse_priority
       FROM stock_levels sl
       INNER JOIN warehouses w ON w.id = sl.warehouse_id
       WHERE ${conditions.join(' AND ')}
       ORDER BY sl.available_qty ASC, COALESCE(sl.sku_code, sl.sku_id::text) ASC
       LIMIT $${params.length}`,
      params,
    );

    const items: LowStockSkuItemDto[] = res.rows.map((row) => {
      const avail = Number(row.available_qty);
      const safetyThreshold = Number(row.safety_threshold);
      const skuCode = row.sku_code?.trim() || null;
      const sizeCode = skuCode ? parseColorAndSize(skuCode).size : null;
      return {
        skuId: row.sku_id,
        skuCode,
        productId: row.product_id,
        sizeCode,
        size: sizeCode,
        warehouseId: row.warehouse_id,
        warehouseCode: row.warehouse_code,
        warehouseName: row.warehouse_name,
        availableQty: avail,
        stockQty: avail,
        reservedQty: Number(row.reserved_qty),
        committedQty: Number(row.committed_qty),
        safetyThreshold,
        lowStockWarning: avail >= 1 && avail <= safetyThreshold,
        isOutOfStock: avail <= 0,
        updatedAt: toIso(row.updated_at),
      };
    });

    return {
      items,
      total: items.length,
      threshold: threshold ?? null,
      warehouseCode: normalizedWarehouseCode,
    };
  }

  const havingConditions: string[] = [];
  const params: unknown[] = [];

  if (threshold !== undefined) {
    params.push(threshold);
    havingConditions.push(`COALESCE(SUM(sl.available_qty), 0) <= $${params.length}`);
  } else {
    havingConditions.push('COALESCE(SUM(sl.available_qty), 0) <= MAX(sl.safety_threshold)');
  }

  if (!includeOutOfStock) {
    havingConditions.push('COALESCE(SUM(sl.available_qty), 0) >= 1');
  }

  params.push(limit);

  const res = await db.query<{
    sku_id: string;
    sku_code: string | null;
    product_id: string;
    available_qty: number | string;
    reserved_qty: number | string;
    committed_qty: number | string;
    safety_threshold: number | string;
    updated_at: Date | string;
  }>(
    `SELECT sl.sku_id,
            MAX(sl.sku_code) AS sku_code,
            sl.product_id,
            COALESCE(SUM(sl.available_qty), 0)::int AS available_qty,
            COALESCE(SUM(sl.reserved_qty), 0)::int AS reserved_qty,
            COALESCE(SUM(sl.committed_qty), 0)::int AS committed_qty,
            MAX(sl.safety_threshold)::int AS safety_threshold,
            MAX(sl.updated_at) AS updated_at
     FROM stock_levels sl
     INNER JOIN warehouses w ON w.id = sl.warehouse_id
     WHERE w.is_active = TRUE
     GROUP BY sl.sku_id, sl.product_id
     HAVING ${havingConditions.join(' AND ')}
     ORDER BY available_qty ASC, COALESCE(MAX(sl.sku_code), sl.sku_id::text) ASC
     LIMIT $${params.length}`,
    params,
  );

  const items: LowStockSkuItemDto[] = res.rows.map((row) => {
    const avail = Number(row.available_qty);
    const safetyThreshold = Number(row.safety_threshold);
    const skuCode = row.sku_code?.trim() || null;
    const sizeCode = skuCode ? parseColorAndSize(skuCode).size : null;
    return {
      skuId: row.sku_id,
      skuCode,
      productId: row.product_id,
      sizeCode,
      size: sizeCode,
      warehouseId: null,
      warehouseCode: null,
      warehouseName: null,
      availableQty: avail,
      stockQty: avail,
      reservedQty: Number(row.reserved_qty),
      committedQty: Number(row.committed_qty),
      safetyThreshold,
      lowStockWarning: avail >= 1 && avail <= safetyThreshold,
      isOutOfStock: avail <= 0,
      updatedAt: toIso(row.updated_at),
    };
  });

  return {
    items,
    total: items.length,
    threshold: threshold ?? null,
    warehouseCode: null,
  };
}

export async function queryInventoryOpsSummary(
  db: AtelierDbExecutor,
): Promise<InventoryOpsSummaryDto> {
  const [skuAggRes, activeResRes, aiPoRes] = await Promise.all([
    db.query<{
      total_skus: string | number;
      low_stock_count: string | number;
      out_of_stock_count: string | number;
      total_available_qty: string | number;
      total_reserved_qty: string | number;
      total_committed_qty: string | number;
      total_damaged_qty: string | number;
    }>(
      `WITH sku_totals AS (
         SELECT sl.sku_id,
                SUM(sl.available_qty)::int AS avail,
                SUM(sl.reserved_qty)::int AS resv,
                SUM(sl.committed_qty)::int AS comm,
                SUM(sl.damaged_qty)::int AS dmg,
                MIN(sl.safety_threshold)::int AS threshold
         FROM stock_levels sl
         INNER JOIN warehouses w ON w.id = sl.warehouse_id
         WHERE w.is_active = TRUE
         GROUP BY sl.sku_id
       )
       SELECT COUNT(*)::int AS total_skus,
              COUNT(*) FILTER (WHERE avail >= 1 AND avail <= threshold)::int AS low_stock_count,
              COUNT(*) FILTER (WHERE avail = 0)::int AS out_of_stock_count,
              COALESCE(SUM(avail), 0)::int AS total_available_qty,
              COALESCE(SUM(resv), 0)::int AS total_reserved_qty,
              COALESCE(SUM(comm), 0)::int AS total_committed_qty,
              COALESCE(SUM(dmg), 0)::int AS total_damaged_qty
       FROM sku_totals`,
    ),
    db.query<{ cnt: string | number }>(
      "SELECT COUNT(*)::int AS cnt FROM stock_reservations WHERE status = 'ACTIVE'",
    ),
    db.query<{ cnt: string | number }>(
      "SELECT COUNT(*)::int AS cnt FROM purchase_orders WHERE status = 'NHAP_AI'",
    ),
  ]);

  const agg = skuAggRes.rows[0];
  const lowStockCount = Number(agg?.low_stock_count ?? 0);
  const outOfStockCount = Number(agg?.out_of_stock_count ?? 0);
  return {
    totalSkus: Number(agg?.total_skus ?? 0),
    lowStockCount,
    outOfStockCount,
    lowStockSkus: lowStockCount,
    outOfStockSkus: outOfStockCount,
    activeReservationsCount: Number(activeResRes.rows[0]?.cnt ?? 0),
    totalAvailableQty: Number(agg?.total_available_qty ?? 0),
    totalReservedQty: Number(agg?.total_reserved_qty ?? 0),
    totalCommittedQty: Number(agg?.total_committed_qty ?? 0),
    totalDamagedQty: Number(agg?.total_damaged_qty ?? 0),
    pendingAiDraftPosCount: Number(aiPoRes.rows[0]?.cnt ?? 0),
  };
}

export async function queryAdminReservations(
  db: AtelierDbExecutor,
  query: {
    status?: string;
    referenceId?: string;
    limit?: number;
  },
): Promise<StockReservationAdminDto[]> {
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (query.status && query.status.trim()) {
    params.push(query.status.trim().toUpperCase());
    conditions.push(`status = $${params.length}`);
  }

  if (query.referenceId && query.referenceId.trim()) {
    params.push(`%${query.referenceId.trim()}%`);
    conditions.push(`reference_id ILIKE $${params.length}`);
  }

  const limit = Math.min(Math.max(Number(query.limit ?? 100) || 100, 1), 300);
  params.push(limit);

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const res = await db.query<ReservationRow>(
    `SELECT * FROM stock_reservations
     ${whereClause}
     ORDER BY created_at DESC
     LIMIT $${params.length}`,
    params,
  );

  const out: StockReservationAdminDto[] = [];
  for (const row of res.rows) {
    const items = await loadReservationItemsFromDb(db, row.id);
    out.push({
      id: row.id,
      referenceId: row.reference_id,
      reservationType: row.reservation_type,
      status: row.status,
      idempotencyKey: row.idempotency_key,
      warehouseId: items[0]?.warehouseId ?? null,
      warehouseCode: items[0]?.warehouseCode ?? null,
      items,
      expiresAt: toIso(row.expires_at),
      committedAt: row.committed_at ? toIso(row.committed_at) : null,
      releasedAt: row.released_at ? toIso(row.released_at) : null,
      createdAt: toIso(row.created_at),
    });
  }
  return out;
}

export async function queryAdminLedger(
  db: AtelierDbExecutor,
  query: {
    sku?: string;
    skuId?: string;
    warehouseCode?: string;
    reason?: string;
    movementType?: string;
    referenceId?: string;
    page?: number;
    limit?: number;
  },
): Promise<PaginatedLedgerResult> {
  const conditions: string[] = [];
  const params: unknown[] = [];

  const rawSku = (query.sku ?? query.skuId)?.trim();
  if (rawSku) {
    if (isValidUuid(rawSku)) {
      params.push(rawSku);
      conditions.push(`l.sku_id = $${params.length}`);
    } else {
      params.push(`%${rawSku}%`);
      conditions.push(
        `(l.sku_id::text ILIKE $${params.length} OR COALESCE(sl_meta.sku_code, '') ILIKE $${params.length})`,
      );
    }
  }

  if (query.warehouseCode && query.warehouseCode.trim()) {
    params.push(normalizeWarehouseCode(query.warehouseCode));
    conditions.push(`UPPER(w.code) = $${params.length}`);
  }

  const rawMovement = (query.movementType ?? query.reason)?.trim();
  if (rawMovement) {
    params.push(rawMovement.toUpperCase());
    conditions.push(`l.reason = $${params.length}`);
  }

  if (query.referenceId && query.referenceId.trim()) {
    params.push(`%${query.referenceId.trim()}%`);
    conditions.push(
      `(COALESCE(l.reference_id, '') ILIKE $${params.length} OR COALESCE(l.transfer_ref, '') ILIKE $${params.length})`,
    );
  }

  const page = Math.max(
    1,
    Number.isFinite(Number(query.page)) && Number(query.page) > 0
      ? Math.trunc(Number(query.page))
      : 1,
  );
  const defaultLimit = query.page !== undefined ? 50 : 100;
  const limit = Math.min(
    Math.max(
      Number.isFinite(Number(query.limit)) && Number(query.limit) > 0
        ? Math.trunc(Number(query.limit))
        : defaultLimit,
      1,
    ),
    500,
  );
  const offset = (page - 1) * limit;

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const countRes = await db.query<{ cnt: string | number }>(
    `SELECT COUNT(*)::int AS cnt
     FROM inventory_ledger l
     LEFT JOIN warehouses w ON w.id = l.warehouse_id
     LEFT JOIN LATERAL (
       SELECT sl.sku_code
       FROM stock_levels sl
       WHERE sl.sku_id = l.sku_id AND sl.sku_code IS NOT NULL
       LIMIT 1
     ) sl_meta ON TRUE
     ${whereClause}`,
    params,
  );
  const total = Number(countRes.rows[0]?.cnt ?? 0);
  const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

  const dataParams = [...params, limit, offset];
  const limitIdx = dataParams.length - 1;
  const offsetIdx = dataParams.length;

  const res = await db.query<LedgerJoinedRow>(
    `SELECT l.*, w.code AS warehouse_code, sl_meta.sku_code AS sku_code
     FROM inventory_ledger l
     LEFT JOIN warehouses w ON w.id = l.warehouse_id
     LEFT JOIN LATERAL (
       SELECT sl.sku_code
       FROM stock_levels sl
       WHERE sl.sku_id = l.sku_id AND sl.sku_code IS NOT NULL
       LIMIT 1
     ) sl_meta ON TRUE
     ${whereClause}
     ORDER BY l.created_at DESC
     LIMIT $${limitIdx}
     OFFSET $${offsetIdx}`,
    dataParams,
  );

  const items: LedgerAdminViewDto[] = res.rows.map((row) => {
    const deltaAvail = Number(row.delta_available);
    const availAfter = Number(row.balance_available_after);
    const computedBefore =
      row.before_qty !== null && row.before_qty !== undefined
        ? Number(row.before_qty)
        : Math.max(0, availAfter - deltaAvail);
    const computedAfter =
      row.after_qty !== null && row.after_qty !== undefined
        ? Number(row.after_qty)
        : availAfter;

    return {
      id: row.id,
      skuId: row.sku_id,
      ...(row.sku_code ? { skuCode: row.sku_code } : {}),
      warehouseId: row.warehouse_id,
      ...(row.warehouse_code ? { warehouseCode: row.warehouse_code } : {}),
      deltaAvailable: deltaAvail,
      deltaReserved: Number(row.delta_reserved),
      deltaCommitted: Number(row.delta_committed),
      deltaDamaged: Number(row.delta_damaged ?? 0),
      deltaInTransit: Number(row.delta_in_transit ?? 0),
      deltaQty: deltaAvail,
      balanceAvailable: Math.max(0, availAfter),
      balanceAvailableAfter: availAfter,
      beforeQty: computedBefore,
      afterQty: computedAfter,
      unitCostVnd: Math.max(0, Number(row.unit_cost_vnd ?? 0)),
      totalValueVnd: Number(row.total_value_vnd ?? 0),
      wacAfterVnd: Math.max(0, Number(row.wac_after_vnd ?? 0)),
      batchCode: row.batch_code ?? null,
      referenceType: row.reference_type ?? null,
      reason: row.reason,
      movementType: row.reason,
      reasonCode: row.reason_code ?? null,
      referenceId: row.reference_id,
      transferRef: row.transfer_ref ?? null,
      actorId: row.actor_id,
      actorEmail: row.actor_email ?? null,
      note: row.note,
      createdAt: toIso(row.created_at),
    };
  });

  return {
    items,
    pagination: {
      page,
      limit,
      total,
      totalPages,
    },
  };
}

export async function queryStockCard(
  db: AtelierDbExecutor,
  skuIdOrCode: string,
  query: StockCardQuery = {},
): Promise<StockCardResponseDto> {
  const rawSku = skuIdOrCode.trim();
  let resolvedSkuId: string | null = null;
  let resolvedSkuCode: string | undefined;

  const isRawSkuUuid: boolean = isValidUuid(rawSku);
  if (isRawSkuUuid) {
    resolvedSkuId = rawSku;
    const metaRes = await db.query<{ sku_code: string | null }>(
      'SELECT sku_code FROM stock_levels WHERE sku_id = $1 AND sku_code IS NOT NULL LIMIT 1',
      [rawSku],
    );
    if (metaRes.rows[0]?.sku_code) {
      resolvedSkuCode = metaRes.rows[0].sku_code;
    }
  } else {
    const byCodeRes = await db.query<{ sku_id: string; sku_code: string | null }>(
      'SELECT sku_id, sku_code FROM stock_levels WHERE UPPER(sku_code) = UPPER($1) LIMIT 1',
      [rawSku],
    );
    if (byCodeRes.rows.length > 0) {
      resolvedSkuId = byCodeRes.rows[0].sku_id;
      resolvedSkuCode = byCodeRes.rows[0].sku_code ?? rawSku.toUpperCase();
    }
  }

  if (!resolvedSkuId) {
    throw new ApiDomainException(
      HttpStatus.NOT_FOUND,
      ErrorCode.NOT_FOUND,
      `Không tìm thấy SKU "${skuIdOrCode}" trong thẻ kho.`,
    );
  }

  let filterWarehouseId: string | null = null;
  let filterWarehouseCode: string | null = null;
  if (query.warehouseId && isValidUuid(query.warehouseId.trim())) {
    const whRes = await db.query<WarehouseRow>(
      'SELECT * FROM warehouses WHERE id = $1 LIMIT 1',
      [query.warehouseId.trim()],
    );
    if (whRes.rows.length > 0) {
      filterWarehouseId = whRes.rows[0].id;
      filterWarehouseCode = whRes.rows[0].code;
    }
  } else if (query.warehouseCode && query.warehouseCode.trim()) {
    const norm = normalizeWarehouseCode(query.warehouseCode);
    const whRes = await db.query<WarehouseRow>(
      'SELECT * FROM warehouses WHERE UPPER(code) = $1 LIMIT 1',
      [norm],
    );
    if (whRes.rows.length > 0) {
      filterWarehouseId = whRes.rows[0].id;
      filterWarehouseCode = whRes.rows[0].code;
    }
  }

  const parseIsoDate = (raw?: string): Date | null => {
    if (!raw || !raw.trim()) return null;
    const d = new Date(raw.trim());
    if (Number.isNaN(d.getTime())) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        `Định dạng ngày không hợp lệ: "${raw}".`,
      );
    }
    return d;
  };

  const dateFromObj = parseIsoDate(query.dateFrom);
  const dateToObj = parseIsoDate(query.dateTo);
  const dateFromMs = dateFromObj ? dateFromObj.getTime() : null;
  const dateToMs = dateToObj ? dateToObj.getTime() : null;

  const ledgerParams: unknown[] = [resolvedSkuId];
  let whLedgerClause = '';
  if (filterWarehouseId) {
    ledgerParams.push(filterWarehouseId);
    whLedgerClause = `AND l.warehouse_id = $${ledgerParams.length}`;
  }

  const ledgerRes = await db.query<LedgerJoinedRow>(
    `SELECT l.*, w.code AS warehouse_code
     FROM inventory_ledger l
     LEFT JOIN warehouses w ON w.id = l.warehouse_id
     WHERE l.sku_id = $1 ${whLedgerClause}
     ORDER BY l.created_at ASC, l.id ASC`,
    ledgerParams,
  );

  const stockParams: unknown[] = [resolvedSkuId];
  let whStockClause = '';
  if (filterWarehouseId) {
    stockParams.push(filterWarehouseId);
    whStockClause = `AND warehouse_id = $${stockParams.length}`;
  }

  const stockAggRes = await db.query<{
    available_qty: number | string;
    reserved_qty: number | string;
    committed_qty: number | string;
    in_transit_qty: number | string;
    damaged_qty: number | string;
  }>(
    `SELECT COALESCE(SUM(available_qty), 0)::int AS available_qty,
            COALESCE(SUM(reserved_qty), 0)::int AS reserved_qty,
            COALESCE(SUM(committed_qty), 0)::int AS committed_qty,
            COALESCE(SUM(in_transit_qty), 0)::int AS in_transit_qty,
            COALESCE(SUM(damaged_qty), 0)::int AS damaged_qty
     FROM stock_levels
     WHERE sku_id = $1 ${whStockClause}`,
    stockParams,
  );

  const valAggRes = await db.query<{
    on_hand_qty: number | string;
    total_inventory_value_vnd: number | string;
    weighted_avg_cost_vnd: number | string;
  }>(
    `SELECT COALESCE(SUM(on_hand_qty), 0)::int AS on_hand_qty,
            COALESCE(SUM(total_inventory_value_vnd), 0)::bigint AS total_inventory_value_vnd,
            COALESCE(MAX(weighted_avg_cost_vnd), 0)::bigint AS weighted_avg_cost_vnd
     FROM sku_valuations
     WHERE sku_id = $1 ${whStockClause}`,
    stockParams,
  );

  const availNow = Number(stockAggRes.rows[0]?.available_qty ?? 0);
  const resvNow = Number(stockAggRes.rows[0]?.reserved_qty ?? 0);
  const commNow = Number(stockAggRes.rows[0]?.committed_qty ?? 0);
  const inTransitNow = Number(stockAggRes.rows[0]?.in_transit_qty ?? 0);
  const dmgNow = Number(stockAggRes.rows[0]?.damaged_qty ?? 0);
  const onHandNow = availNow + resvNow + commNow;

  const totalValNow = Number(valAggRes.rows[0]?.total_inventory_value_vnd ?? 0);
  const wacNow =
    onHandNow > 0
      ? Math.round(totalValNow / onHandNow)
      : Number(valAggRes.rows[0]?.weighted_avg_cost_vnd ?? 0);

  let openingQty = 0;
  let openingValueVnd = 0;
  let runningQty = 0;
  let runningValueVnd = 0;

  let equationOpeningQty = 0;
  let equationOpeningValueVnd = 0;
  let grnInboundQty = 0;
  let rmaRestockQty = 0;
  let transferInQty = 0;
  let adjustmentPlusQty = 0;
  let outboundShipQty = 0;
  let outboundRtvQty = 0;
  let shrinkageQty = 0;
  let transferOutQty = 0;
  let adjustmentMinusQty = 0;

  const movements: StockCardMovementDto[] = [];

  for (const row of ledgerRes.rows) {
    const createdAtIso = toIso(row.created_at);
    const createdMs = new Date(createdAtIso).getTime();

    const dAvail = Number(row.delta_available ?? 0);
    const dResv = Number(row.delta_reserved ?? 0);
    const dComm = Number(row.delta_committed ?? 0);
    const dDmg = Number(row.delta_damaged ?? 0);
    const dInTransit = Number(row.delta_in_transit ?? 0);
    const netQtyDelta = dAvail + dResv + dComm;

    const unitCostVnd = Math.max(0, Number(row.unit_cost_vnd ?? 0));
    const rowTotalValueVnd = Number(row.total_value_vnd ?? 0);
    const sellableValueDelta = netQtyDelta !== 0 ? rowTotalValueVnd : 0;

    if (dateFromMs !== null && createdMs < dateFromMs) {
      openingQty += netQtyDelta;
      openingValueVnd += sellableValueDelta;
      runningQty = openingQty;
      runningValueVnd = openingValueVnd;
      equationOpeningQty = openingQty;
      equationOpeningValueVnd = openingValueVnd;
      continue;
    }

    if (dateToMs !== null && createdMs > dateToMs) {
      continue;
    }

    runningQty += netQtyDelta;
    runningValueVnd += sellableValueDelta;

    switch (row.reason) {
      case InventoryLedgerReason.INITIAL_SEED:
        equationOpeningQty += Math.max(0, netQtyDelta);
        equationOpeningValueVnd += Math.max(0, sellableValueDelta);
        break;
      case InventoryLedgerReason.GRN_INBOUND:
        grnInboundQty += Math.max(0, netQtyDelta);
        break;
      case InventoryLedgerReason.RMA_RESTOCK:
        rmaRestockQty += Math.max(0, netQtyDelta);
        break;
      case InventoryLedgerReason.TRANSFER_IN:
        transferInQty += Math.max(0, netQtyDelta);
        break;
      case InventoryLedgerReason.ADJUSTMENT:
        if (netQtyDelta > 0) adjustmentPlusQty += netQtyDelta;
        else if (netQtyDelta < 0) adjustmentMinusQty += Math.abs(netQtyDelta);
        break;
      case InventoryLedgerReason.OUTBOUND_SHIP:
        outboundShipQty += Math.abs(Math.min(0, netQtyDelta));
        break;
      case InventoryLedgerReason.OUTBOUND_RTV:
        outboundRtvQty += Math.abs(Math.min(0, netQtyDelta));
        break;
      case InventoryLedgerReason.SHRINKAGE_WRITE_OFF:
        shrinkageQty += Math.abs(Math.min(0, netQtyDelta));
        break;
      case InventoryLedgerReason.TRANSFER_OUT:
      case InventoryLedgerReason.TRANSFER_IN_TRANSIT:
        transferOutQty += Math.abs(Math.min(0, netQtyDelta));
        break;
      default:
        break;
    }

    movements.push({
      id: row.id,
      skuId: row.sku_id,
      warehouseId: row.warehouse_id,
      ...(row.warehouse_code ? { warehouseCode: row.warehouse_code } : {}),
      deltaAvailable: dAvail,
      deltaReserved: dResv,
      deltaCommitted: dComm,
      deltaDamaged: dDmg,
      deltaInTransit: dInTransit,
      netQtyDelta,
      balanceAvailableAfter: Math.max(0, Number(row.balance_available_after ?? 0)),
      runningQtyAfter: Math.max(0, runningQty),
      runningValueAfterVnd: Math.max(0, runningValueVnd),
      unitCostVnd,
      totalValueVnd: rowTotalValueVnd,
      wacAfterVnd: Math.max(0, Number(row.wac_after_vnd ?? 0)),
      batchCode: row.batch_code ?? null,
      referenceType: row.reference_type ?? null,
      referenceId: row.reference_id ?? null,
      reason: row.reason,
      reasonCode: row.reason,
      actorId: row.actor_id ?? null,
      note: row.note ?? null,
      createdAt: createdAtIso,
    });
  }

  const computedClosingQty =
    equationOpeningQty +
    grnInboundQty +
    rmaRestockQty +
    transferInQty +
    adjustmentPlusQty -
    outboundShipQty -
    outboundRtvQty -
    shrinkageQty -
    transferOutQty -
    adjustmentMinusQty;

  const actualClosingQty = dateToMs === null ? onHandNow : Math.max(0, runningQty);
  const actualClosingValueVnd = dateToMs === null ? totalValNow : Math.max(0, runningValueVnd);
  const qtyVariance = computedClosingQty - actualClosingQty;
  const valueVarianceVnd = dateToMs === null ? runningValueVnd - actualClosingValueVnd : 0;
  const balanced = qtyVariance === 0 && valueVarianceVnd === 0;

  return {
    skuId: resolvedSkuId,
    ...(resolvedSkuCode ? { skuCode: resolvedSkuCode } : {}),
    warehouseId: filterWarehouseId,
    warehouseCode: filterWarehouseCode,
    dateFrom: dateFromObj ? dateFromObj.toISOString() : null,
    dateTo: dateToObj ? dateToObj.toISOString() : null,
    openingQty: Math.max(0, dateFromMs === null ? equationOpeningQty : openingQty),
    openingValueVnd: Math.max(0, dateFromMs === null ? equationOpeningValueVnd : openingValueVnd),
    closingQty: Math.max(0, actualClosingQty),
    closingValueVnd: Math.max(0, actualClosingValueVnd),
    weightedAvgCostVnd: Math.max(0, wacNow),
    totalInventoryValueVnd: Math.max(0, totalValNow),
    balanced,
    currentStock: {
      availableQty: availNow,
      reservedQty: resvNow,
      committedQty: commNow,
      inTransitQty: inTransitNow,
      damagedQty: dmgNow,
      onHandQty: onHandNow,
    },
    equation: {
      openingQty: Math.max(0, equationOpeningQty),
      grnInboundQty,
      rmaRestockQty,
      transferInQty,
      adjustmentPlusQty,
      outboundShipQty,
      outboundRtvQty,
      shrinkageQty,
      transferOutQty,
      adjustmentMinusQty,
      computedClosingQty,
      actualClosingQty,
      qtyVariance,
      valueVarianceVnd,
    },
    movements,
  };
}

export async function queryInventoryValuations(
  db: AtelierDbExecutor,
  query: InventoryValuationsQuery = {},
): Promise<InventoryValuationsResponseDto> {
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (query.warehouseId && isValidUuid(query.warehouseId.trim())) {
    params.push(query.warehouseId.trim());
    conditions.push(`sl.warehouse_id = $${params.length}`);
  } else if (query.warehouseCode && query.warehouseCode.trim()) {
    params.push(normalizeWarehouseCode(query.warehouseCode));
    conditions.push(`UPPER(w.code) = $${params.length}`);
  }

  if (query.skuId && query.skuId.trim()) {
    const rawSku = query.skuId.trim();
    const isRawSkuUuid: boolean = isValidUuid(rawSku);
    if (isRawSkuUuid) {
      params.push(rawSku);
      conditions.push(`sl.sku_id = $${params.length}`);
    } else {
      params.push(rawSku.toUpperCase());
      conditions.push(`UPPER(COALESCE(sl.sku_code, '')) = $${params.length}`);
    }
  }

  const searchRaw = (query.search ?? query.q)?.trim();
  if (searchRaw) {
    params.push(`%${searchRaw}%`);
    const p = `$${params.length}`;
    conditions.push(
      `(COALESCE(sl.sku_code, '') ILIKE ${p} OR sl.sku_id::text ILIKE ${p} OR w.code ILIKE ${p} OR w.name ILIKE ${p})`,
    );
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const rowsRes = await db.query<{
    sku_id: string;
    sku_code: string | null;
    product_id: string;
    warehouse_id: string;
    warehouse_code: string;
    available_qty: number | string;
    reserved_qty: number | string;
    committed_qty: number | string;
    in_transit_qty: number | string;
    damaged_qty: number | string;
    stock_updated_at: Date | string;
    val_on_hand_qty: number | string | null;
    weighted_avg_cost_vnd: number | string | null;
    total_inventory_value_vnd: number | string | null;
    last_grn_unit_cost_vnd: number | string | null;
    first_inbound_at: Date | string | null;
    last_inbound_at: Date | string | null;
    val_updated_at: Date | string | null;
  }>(
    `SELECT sl.sku_id,
            sl.sku_code,
            sl.product_id,
            sl.warehouse_id,
            w.code AS warehouse_code,
            sl.available_qty,
            sl.reserved_qty,
            sl.committed_qty,
            sl.in_transit_qty,
            sl.damaged_qty,
            sl.updated_at AS stock_updated_at,
            sv.on_hand_qty AS val_on_hand_qty,
            sv.weighted_avg_cost_vnd,
            sv.total_inventory_value_vnd,
            sv.last_grn_unit_cost_vnd,
            sv.first_inbound_at,
            sv.last_inbound_at,
            sv.updated_at AS val_updated_at
     FROM stock_levels sl
     INNER JOIN warehouses w ON w.id = sl.warehouse_id
     LEFT JOIN sku_valuations sv
       ON sv.sku_id = sl.sku_id AND sv.warehouse_id = sl.warehouse_id
     ${whereClause}
     ORDER BY COALESCE(sv.total_inventory_value_vnd, 0) DESC, COALESCE(sl.sku_code, sl.sku_id::text) ASC, w.code ASC
     LIMIT 500`,
    params,
  );

  const matchedKeys = new Set<string>(
    rowsRes.rows.map((r) => `${r.sku_id}:${r.warehouse_id}`),
  );
  const matchedSkuIds = [...new Set(rowsRes.rows.map((r) => r.sku_id))];

  const lotsByKey = new Map<string, InventoryCostLotDto[]>();
  const allOpenLots: InventoryCostLotDto[] = [];
  const nowMs = Date.now();

  if (matchedSkuIds.length > 0) {
    const lotsRes = await db.query<InventoryCostLotRow>(
      `SELECT l.*,
              w.code AS warehouse_code,
              sl.sku_code AS sku_code
       FROM inventory_cost_lots l
       INNER JOIN warehouses w ON w.id = l.warehouse_id
       LEFT JOIN stock_levels sl
         ON sl.sku_id = l.sku_id AND sl.warehouse_id = l.warehouse_id
       WHERE l.sku_id = ANY($1::uuid[])
         AND l.remaining_qty > 0
       ORDER BY l.received_at ASC, l.created_at ASC, l.lot_id ASC`,
      [matchedSkuIds],
    );

    for (const lot of lotsRes.rows) {
      const key = `${lot.sku_id}:${lot.warehouse_id}`;
      if (!matchedKeys.has(key)) continue;

      const remainingQty = Number(lot.remaining_qty);
      const landedUnitCostVnd = Math.max(0, Number(lot.landed_unit_cost_vnd));
      const remainingValueVnd = remainingQty * landedUnitCostVnd;
      const ageDays = computeAgeDays(lot.received_at, nowMs);
      const agingBucket = classifyAgingBucket(ageDays);

      const dto: InventoryCostLotDto = {
        lotId: lot.lot_id,
        skuId: lot.sku_id,
        ...(lot.sku_code ? { skuCode: lot.sku_code } : {}),
        warehouseId: lot.warehouse_id,
        ...(lot.warehouse_code ? { warehouseCode: lot.warehouse_code } : {}),
        grnItemId: lot.grn_item_id ?? null,
        supplierId: lot.supplier_id ?? null,
        batchCode: lot.batch_code,
        receivedAt: toIso(lot.received_at),
        ageDays,
        agingBucket,
        initialQty: Number(lot.initial_qty),
        remainingQty,
        landedUnitCostVnd,
        remainingValueVnd,
        totalValueVnd: remainingValueVnd,
        createdAt: toIso(lot.created_at),
      };

      allOpenLots.push(dto);
      const bucketList = lotsByKey.get(key) ?? [];
      bucketList.push(dto);
      lotsByKey.set(key, bucketList);
    }
  }

  const distinctSkus = new Set<string>();
  let totalOnHandQty = 0;
  let totalAvailableQty = 0;
  let totalReservedQty = 0;
  let totalCommittedQty = 0;
  let totalInTransitQty = 0;
  let totalDamagedQty = 0;
  let totalInventoryValueVnd = 0;

  const items: SkuValuationDto[] = rowsRes.rows.map((row) => {
    const avail = Number(row.available_qty ?? 0);
    const resv = Number(row.reserved_qty ?? 0);
    const comm = Number(row.committed_qty ?? 0);
    const inTransit = Number(row.in_transit_qty ?? 0);
    const dmg = Number(row.damaged_qty ?? 0);
    const onHand = avail + resv + comm;
    const wac = Math.max(0, Number(row.weighted_avg_cost_vnd ?? 0));
    const totalVal =
      row.total_inventory_value_vnd !== null && row.total_inventory_value_vnd !== undefined
        ? Math.max(0, Number(row.total_inventory_value_vnd))
        : onHand * wac;

    distinctSkus.add(row.sku_id);
    totalOnHandQty += onHand;
    totalAvailableQty += avail;
    totalReservedQty += resv;
    totalCommittedQty += comm;
    totalInTransitQty += inTransit;
    totalDamagedQty += dmg;
    totalInventoryValueVnd += totalVal;

    const key = `${row.sku_id}:${row.warehouse_id}`;
    const lots = lotsByKey.get(key) ?? [];
    const itemAgingBuckets = buildAgingBucketSummaries(
      lots.map((l) => ({
        ageDays: l.ageDays ?? 0,
        remainingQty: l.remainingQty,
        remainingValueVnd: l.remainingValueVnd ?? 0,
      })),
    );

    return {
      skuId: row.sku_id,
      ...(row.sku_code ? { skuCode: row.sku_code } : {}),
      productId: row.product_id,
      warehouseId: row.warehouse_id,
      warehouseCode: row.warehouse_code,
      onHandQty: onHand,
      availableQty: avail,
      reservedQty: resv,
      committedQty: comm,
      inTransitQty: inTransit,
      damagedQty: dmg,
      weightedAvgCostVnd: wac,
      totalInventoryValueVnd: totalVal,
      lastGrnUnitCostVnd:
        row.last_grn_unit_cost_vnd !== null && row.last_grn_unit_cost_vnd !== undefined
          ? Number(row.last_grn_unit_cost_vnd)
          : null,
      firstInboundAt: row.first_inbound_at ? toIso(row.first_inbound_at) : null,
      lastInboundAt: row.last_inbound_at ? toIso(row.last_inbound_at) : null,
      updatedAt: toIso(row.val_updated_at ?? row.stock_updated_at),
      agingBuckets: itemAgingBuckets,
      lots,
    };
  });

  const overallAgingBuckets = buildAgingBucketSummaries(
    allOpenLots.map((l) => ({
      ageDays: l.ageDays ?? 0,
      remainingQty: l.remainingQty,
      remainingValueVnd: l.remainingValueVnd ?? 0,
    })),
  );

  return {
    summary: {
      totalSkus: distinctSkus.size,
      totalOnHandQty,
      totalAvailableQty,
      totalReservedQty,
      totalCommittedQty,
      totalInTransitQty,
      totalDamagedQty,
      totalInventoryValueVnd,
    },
    agingBuckets: overallAgingBuckets,
    fifoLots: allOpenLots,
    items,
    generatedAt: new Date(nowMs).toISOString(),
  };
}
