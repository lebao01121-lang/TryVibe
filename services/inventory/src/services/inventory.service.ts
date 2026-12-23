import * as crypto from 'node:crypto';
import { HttpStatus, Inject, Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import {
  createEventEnvelope,
  ErrorCode,
  EVENT_NAMES,
  InventoryLedgerReason,
  ReservationStatus,
  WarehouseType,
  type BatchAvailabilityRequest,
  type BatchAvailabilityResponse,
  type CommitReservationRequest,
  type InsufficientStockDetail,
  type InventoryCostLotDto,
  type InventoryLedgerEntryDto,
  type InventoryLedgerReason as InventoryLedgerReasonValue,
  type InventoryValuationsQuery,
  type InventoryValuationsResponseDto,
  type OutboundShipConsumedLot,
  type OutboundShipItemResult,
  type OutboundShipRequest,
  type OutboundShipResponse,
  type PagePagination,
  type ReleaseReservationRequest,
  type ReservationStatus as ReservationStatusValue,
  type ReservationType as ReservationTypeValue,
  type ReservedStockLine,
  type ReserveStockRequest,
  type ReserveStockResponse,
  type RmaRestockRequest,
  type RmaRestockResponse,
  type SkuAvailabilityDto,
  type SkuValuationDto,
  type StockCardMovementDto,
  type StockCardQuery,
  type StockCardResponseDto,
  type StockLevelAdminDto,
  type StockReservationAdminDto,
  type WarehouseDto,
  type WarehouseStockBreakdown,
  type WarehouseType as WarehouseTypeValue,
} from '@atelier/contracts';
import {
  insertOutboxEvent,
  tryClaimProcessedEvent,
  type AtelierDbExecutor,
} from '@atelier/db-client';
import { createChildTraceparent, createLogger } from '@atelier/observability';
import { ApiDomainException } from '../common/api-exception';
import { INVENTORY_CONFIG_TOKEN, SERVICE_NAME, type InventoryConfig } from '../config/env';
import { InventoryDatabaseService } from '../infra/database.service';
import { InventoryRabbitMqService } from '../infra/rabbitmq.service';
import { InventoryRedisService } from '../infra/redis.service';
import {
  buildAgingBucketSummaries,
  classifyAgingBucket,
  computeAgeDays,
  computeMovingWacInbound,
} from './inventory-accounting.util';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function extractSizeCodeFromSku(skuCode: string): string {
  const match = skuCode.trim().match(/(?:^|[-_])(XS|S|M|L|XL|XXL|FREESIZE)$/i);
  return match ? match[1].toUpperCase() : 'M';
}

interface WarehouseRow {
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

interface StockLevelRow {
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

interface StockLevelJoinedRow extends StockLevelRow {
  warehouse_code: string;
  warehouse_name: string;
  warehouse_type: WarehouseTypeValue;
  warehouse_priority: number;
}

interface SkuValuationRow {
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

interface InventoryCostLotRow {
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

interface ReservationRow {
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

interface ReservationItemJoinedRow {
  id: string;
  reservation_id: string;
  sku_id: string;
  warehouse_id: string;
  warehouse_code: string;
  qty: number;
}

interface LedgerJoinedRow {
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

export interface InventoryTransferInput {
  sku: string;
  fromWarehouseCode: string;
  toWarehouseCode: string;
  quantity: number;
  note?: string;
  actorId?: string | null;
  actorEmail?: string | null;
}

export interface InventoryTransferResult {
  transferRef: string;
  referenceCode: string;
  fromBefore: StockLevelAdminExtendedDto;
  fromAfter: StockLevelAdminExtendedDto;
  toBefore: StockLevelAdminExtendedDto;
  toAfter: StockLevelAdminExtendedDto;
  ledgerEntries: [LedgerAdminViewDto, LedgerAdminViewDto];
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
  before: StockLevelAdminExtendedDto | { skuId: string; skuCode?: string; safetyThreshold: number; warehouses: StockLevelAdminExtendedDto[] };
  after: StockLevelAdminExtendedDto | { skuId: string; skuCode?: string; safetyThreshold: number; warehouses: StockLevelAdminExtendedDto[] };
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
  activeReservationsCount: number;
  totalAvailableQty: number;
  totalReservedQty: number;
  totalCommittedQty: number;
  totalDamagedQty: number;
  pendingAiDraftPosCount: number;
}

const FLAGSHIP_LOW_STOCK_M_CODES = new Set<string>(['AT-AOBLLI-C1-M', 'AT-AOPODE-C1-M']);

function compareUuidAsc(a: string, b: string): number {
  const al = a.toLowerCase();
  const bl = b.toLowerCase();
  return al < bl ? -1 : al > bl ? 1 : a < b ? -1 : a > b ? 1 : 0;
}

class InsufficientStockAbortError extends Error {
  constructor(readonly insufficientSkus: InsufficientStockDetail[]) {
    super('Insufficient stock during atomic reservation');
  }
}

const WAREHOUSE_CODE_ALIASES: Record<string, string> = {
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

function normalizeWarehouseCode(raw: string): string {
  const upper = raw.trim().toUpperCase();
  return WAREHOUSE_CODE_ALIASES[upper] ?? upper;
}

function inferProvinceCode(city: string, code: string): string {
  const lower = city.toLowerCase();
  if (lower.includes('hà nội') || lower.includes('ha noi') || lower.includes('hanoi')) return 'HN';
  if (lower.includes('hồ chí minh') || lower.includes('ho chi minh') || lower.includes('hcm')) return 'HCM';
  if (lower.includes('đà nẵng') || lower.includes('da nang')) return 'DN';
  const cleaned = code.replace(/[^A-Z0-9]/gi, '').toUpperCase().slice(0, 12);
  return cleaned || 'VN';
}

function generateInventoryRef(prefix: 'ADJ' | 'TRF'): string {
  const ymd = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const suffix = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `${prefix}-${ymd}-${suffix}`;
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

@Injectable()
export class InventoryService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = createLogger('@atelier/inventory:service');
  private expireTimer: ReturnType<typeof setInterval> | null = null;
  private expireSweepInFlight = false;

  constructor(
    @Inject(INVENTORY_CONFIG_TOKEN) private readonly config: InventoryConfig,
    private readonly db: InventoryDatabaseService,
    private readonly redis: InventoryRedisService,
    private readonly rabbitmq: InventoryRabbitMqService,
  ) {}

  onModuleInit(): void {
    this.expireTimer = setInterval(() => {
      void this.runExpireSweep().catch((error) => {
        this.logger.warn({ err: error }, 'Background reservation expire sweep failed');
      });
    }, this.config.expireSweepIntervalMs);
    if (typeof this.expireTimer.unref === 'function') {
      this.expireTimer.unref();
    }
  }

  onModuleDestroy(): void {
    if (this.expireTimer) {
      clearInterval(this.expireTimer);
      this.expireTimer = null;
    }
  }

  async getBatchAvailability(input: BatchAvailabilityRequest): Promise<BatchAvailabilityResponse> {
    const requestedUnique = [...new Set(input.skuIds.map((id) => id.trim()).filter(Boolean))];
    const validUuids = requestedUnique.filter((id) => UUID_REGEX.test(id));

    const rowsBySku = new Map<string, StockLevelJoinedRow[]>();
    if (validUuids.length > 0) {
      const params: unknown[] = [validUuids];
      let whFilter = '';
      if (input.warehouseCode && input.warehouseCode.trim()) {
        params.push(input.warehouseCode.trim().toUpperCase());
        whFilter = `AND UPPER(w.code) = $${params.length}`;
      }

      const res = await this.db.query<StockLevelJoinedRow>(
        `SELECT sl.*,
                w.code AS warehouse_code,
                w.name AS warehouse_name,
                w.type AS warehouse_type,
                w.priority AS warehouse_priority
         FROM stock_levels sl
         INNER JOIN warehouses w ON w.id = sl.warehouse_id
         WHERE sl.sku_id = ANY($1::uuid[])
           AND w.is_active = TRUE
           ${whFilter}
         ORDER BY sl.sku_id ASC, w.priority ASC, w.code ASC`,
        params,
      );

      for (const row of res.rows) {
        const list = rowsBySku.get(row.sku_id) ?? [];
        list.push(row);
        rowsBySku.set(row.sku_id, list);
      }
    }

    const items: Record<string, SkuAvailabilityDto> = {};
    const list: SkuAvailabilityDto[] = [];

    for (const skuId of requestedUnique) {
      const rows = rowsBySku.get(skuId) ?? [];
      let availableQty = 0;
      let reservedQty = 0;
      let committedQty = 0;
      let damagedQty = 0;
      let safetyThreshold = 3;
      let productId = skuId;
      const warehouses: WarehouseStockBreakdown[] = [];

      for (const row of rows) {
        const avail = Number(row.available_qty);
        const resv = Number(row.reserved_qty);
        const comm = Number(row.committed_qty);
        const dmg = Number(row.damaged_qty ?? 0);
        availableQty += avail;
        reservedQty += resv;
        committedQty += comm;
        damagedQty += dmg;
        safetyThreshold = Number(row.safety_threshold);
        productId = row.product_id;

        warehouses.push({
          warehouseId: row.warehouse_id,
          warehouseCode: row.warehouse_code,
          warehouseName: row.warehouse_name,
          warehouseType: row.warehouse_type,
          availableQty: avail,
          reservedQty: resv,
          committedQty: comm,
        });
      }

      const dto: SkuAvailabilityDto & { damagedQty: number } = {
        skuId,
        productId,
        availableQty,
        reservedQty,
        committedQty,
        damagedQty,
        inStock: availableQty > 0,
        lowStockWarning: availableQty >= 1 && availableQty <= safetyThreshold,
        safetyThreshold,
        warehouses,
      };
      items[skuId] = dto;
      list.push(dto);
    }

    return { items, list };
  }

  /**
   * Zero-oversell, zero-deadlock atomic stock reservation:
   * 1. Idempotency check (`idempotency_key`)
   * 2. Merge duplicates & deterministic ascending `skuId` lock ordering
   * 3. Fast Redis atomic Lua gate (`-- ATELIER_LUA_RESERVE`)
   * 4. Single ACID PostgreSQL transaction (`SELECT ... FOR UPDATE` + guarded `UPDATE ... AND available_qty >= $1`)
   */
  async reserveStock(
    input: ReserveStockRequest,
    correlationId: string,
  ): Promise<ReserveStockResponse> {
    // Step 1: Fast idempotency check
    const existing = await this.findReservationByIdempotencyKey(input.idempotencyKey);
    if (existing) {
      return existing;
    }

    // Step 2: Merge duplicate SKUs and sort lexicographically by skuId (zero deadlock)
    const mergedMap = new Map<string, number>();
    for (const line of input.items) {
      const skuId = line.skuId.trim();
      if (!UUID_REGEX.test(skuId)) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.INSUFFICIENT_STOCK,
          `SKU ${skuId} không tồn tại trong hệ thống tồn kho.`,
          {
            insufficientSkus: [{ skuId, requestedQty: line.qty, availableQty: 0 }],
          },
        );
      }
      mergedMap.set(skuId, (mergedMap.get(skuId) ?? 0) + line.qty);
    }

    const sortedItems = [...mergedMap.entries()]
      .sort(([a], [b]) => compareUuidAsc(a, b))
      .map(([skuId, qty]) => ({ skuId, qty }));

    // Step 3: Fast Redis atomic Lua gate (-- ATELIER_LUA_RESERVE)
    let redisDecremented = false;
    let redisOutcome = await this.redis.atomicReserve(sortedItems);

    if (redisOutcome.status === 'MISS') {
      await this.warmSkuCountersIfAbsent(sortedItems.map((i) => i.skuId));
      redisOutcome = await this.redis.atomicReserve(sortedItems);
    }

    if (redisOutcome.status === 'INSUFFICIENT') {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.INSUFFICIENT_STOCK,
        'Không đủ tồn kho khả dụng để giữ chỗ.',
        {
          insufficientSkus: redisOutcome.insufficientSkus,
        },
      );
    }

    if (redisOutcome.status === 'OK') {
      redisDecremented = true;
    }

    // Step 4: Single ACID PostgreSQL transaction in exact sorted skuId order
    try {
      const txResult = await this.db.transaction(async (tx) => {
        // Re-check idempotency inside transaction against concurrent identical retries
        const replay = await this.findReservationByIdempotencyKey(input.idempotencyKey, tx);
        if (replay) {
          return { response: replay, isReplay: true, outboxEntries: [] as Array<{ id: string; eventName: string; payload: Record<string, unknown> }>, availabilityAlerts: [] as Array<{ skuId: string; totalAvailable: number; safetyThreshold: number }> };
        }

        const whRes = await tx.query<WarehouseRow>(
          'SELECT * FROM warehouses WHERE is_active = TRUE ORDER BY priority ASC, code ASC',
        );
        const warehouseById = new Map<string, WarehouseRow>();
        for (const wh of whRes.rows) {
          warehouseById.set(wh.id, wh);
        }

        const preferredCode = input.preferredWarehouseCode?.trim().toUpperCase() ?? null;
        const allocatedLines: Array<{
          skuId: string;
          qty: number;
          warehouseId: string;
          warehouseCode: string;
          newAvailable: number;
          newReserved: number;
        }> = [];
        const availabilityAlerts: Array<{
          skuId: string;
          totalAvailable: number;
          safetyThreshold: number;
        }> = [];
        const shortages: InsufficientStockDetail[] = [];

        for (const item of sortedItems) {
          const lockedRowsRes = await tx.query<StockLevelRow>(
            `SELECT * FROM stock_levels
             WHERE sku_id = $1
             ORDER BY warehouse_id ASC
             FOR UPDATE`,
            [item.skuId],
          );

          const activeCandidates = lockedRowsRes.rows
            .filter((row) => warehouseById.has(row.warehouse_id))
            .map((row) => ({
              row,
              warehouse: warehouseById.get(row.warehouse_id)!,
            }));

          const totalAvail = activeCandidates.reduce(
            (sum, entry) => sum + Number(entry.row.available_qty),
            0,
          );

          if (totalAvail < item.qty) {
            shortages.push({
              skuId: item.skuId,
              requestedQty: item.qty,
              availableQty: totalAvail,
            });
            continue;
          }

          // Order candidate warehouses: preferred first, then highest available, then priority ASC
          activeCandidates.sort((a, b) => {
            if (preferredCode) {
              const aPref = a.warehouse.code.toUpperCase() === preferredCode ? 0 : 1;
              const bPref = b.warehouse.code.toUpperCase() === preferredCode ? 0 : 1;
              if (aPref !== bPref) return aPref - bPref;
            }
            const availDiff = Number(b.row.available_qty) - Number(a.row.available_qty);
            if (availDiff !== 0) return availDiff;
            return a.warehouse.priority - b.warehouse.priority;
          });

          // Prefer single warehouse allocation when possible; otherwise split across active warehouses
          const singleFit = activeCandidates.find(
            (entry) => Number(entry.row.available_qty) >= item.qty,
          );
          const plan: Array<{ warehouseId: string; warehouseCode: string; takeQty: number }> = [];

          if (singleFit) {
            plan.push({
              warehouseId: singleFit.warehouse.id,
              warehouseCode: singleFit.warehouse.code,
              takeQty: item.qty,
            });
          } else {
            let remaining = item.qty;
            for (const entry of activeCandidates) {
              const avail = Number(entry.row.available_qty);
              if (avail <= 0 || remaining <= 0) continue;
              const takeQty = Math.min(avail, remaining);
              plan.push({
                warehouseId: entry.warehouse.id,
                warehouseCode: entry.warehouse.code,
                takeQty,
              });
              remaining -= takeQty;
            }
          }

          let remainingTotalAfter = totalAvail;
          const safetyThreshold = Number(activeCandidates[0]?.row.safety_threshold ?? 3);

          for (const step of plan) {
            const updated = await tx.query<{
              available_qty: number;
              reserved_qty: number;
              version: number;
            }>(
              `UPDATE stock_levels
               SET available_qty = available_qty - $1,
                   reserved_qty = reserved_qty + $1,
                   version = version + 1,
                   updated_at = NOW()
               WHERE sku_id = $2
                 AND warehouse_id = $3
                 AND available_qty >= $1
               RETURNING available_qty, reserved_qty, version`,
              [step.takeQty, item.skuId, step.warehouseId],
            );

            if (updated.rows.length === 0) {
              shortages.push({
                skuId: item.skuId,
                requestedQty: item.qty,
                availableQty: Math.max(0, totalAvail),
              });
              break;
            }

            const newAvail = Number(updated.rows[0].available_qty);
            const newResv = Number(updated.rows[0].reserved_qty);
            remainingTotalAfter -= step.takeQty;

            allocatedLines.push({
              skuId: item.skuId,
              qty: step.takeQty,
              warehouseId: step.warehouseId,
              warehouseCode: step.warehouseCode,
              newAvailable: newAvail,
              newReserved: newResv,
            });
          }

          if (remainingTotalAfter <= safetyThreshold) {
            availabilityAlerts.push({
              skuId: item.skuId,
              totalAvailable: Math.max(0, remainingTotalAfter),
              safetyThreshold,
            });
          }
        }

        if (shortages.length > 0) {
          throw new InsufficientStockAbortError(shortages);
        }

        const reservationId = crypto.randomUUID();
        const expiresAtDate = new Date(Date.now() + input.ttlSeconds * 1000);
        const expiresAtIso = expiresAtDate.toISOString();

        await tx.query(
          `INSERT INTO stock_reservations (
            id, idempotency_key, reservation_type, reference_id, status, expires_at, created_at
          ) VALUES ($1, $2, $3, $4, $5, $6, NOW())`,
          [
            reservationId,
            input.idempotencyKey,
            input.reservationType,
            input.referenceId,
            ReservationStatus.ACTIVE,
            expiresAtIso,
          ],
        );

        const responseItems: ReservedStockLine[] = [];

        for (const line of allocatedLines) {
          await tx.query(
            `INSERT INTO stock_reservation_items (id, reservation_id, sku_id, warehouse_id, qty)
             VALUES ($1, $2, $3, $4, $5)`,
            [crypto.randomUUID(), reservationId, line.skuId, line.warehouseId, line.qty],
          );

          const currentWac = await this.readCurrentWac(tx, line.skuId, line.warehouseId);
          await tx.query(
            `INSERT INTO inventory_ledger (
              id, sku_id, warehouse_id,
              delta_available, delta_reserved, delta_committed, delta_damaged, delta_in_transit,
              balance_available_after, unit_cost_vnd, total_value_vnd, wac_after_vnd,
              reason, reason_code, reference_type, reference_id, note, created_at
            ) VALUES (
              $1, $2, $3,
              $4, $5, 0, 0, 0,
              $6, $7, 0, $7,
              $8, $8, 'RESERVATION', $9, $10, NOW()
            )`,
            [
              crypto.randomUUID(),
              line.skuId,
              line.warehouseId,
              -line.qty,
              line.qty,
              line.newAvailable,
              currentWac,
              InventoryLedgerReason.RESERVE,
              input.referenceId,
              `Giữ chỗ tồn kho (${input.reservationType}) tại ${line.warehouseCode}`,
            ],
          );

          responseItems.push({
            skuId: line.skuId,
            qty: line.qty,
            warehouseId: line.warehouseId,
            warehouseCode: line.warehouseCode,
          });
        }

        const outboxEntries: Array<{
          id: string;
          eventName: string;
          payload: Record<string, unknown>;
        }> = [];

        const reservedEnvelope = createEventEnvelope({
          eventName: EVENT_NAMES.INVENTORY_STOCK_RESERVED,
          producer: SERVICE_NAME,
          correlationId,
          idempotencyKey: `reserve:${reservationId}`,
          payload: {
            reservationId,
            orderId: input.referenceId,
            warehouseId: responseItems[0]?.warehouseId ?? 'MULTI',
            reservedItems: responseItems.map((i) => ({ skuCode: i.skuId, quantity: i.qty })),
            expiresAt: expiresAtIso,
          },
        });
        const insertedReserved = await insertOutboxEvent(tx, {
          eventId: reservedEnvelope.eventId,
          aggregateType: 'stock_reservation',
          aggregateId: reservationId,
          eventType: EVENT_NAMES.INVENTORY_STOCK_RESERVED,
          routingKey: EVENT_NAMES.INVENTORY_STOCK_RESERVED,
          correlationId,
          payload: reservedEnvelope as unknown as Record<string, unknown>,
        });
        outboxEntries.push({
          id: insertedReserved.id,
          eventName: EVENT_NAMES.INVENTORY_STOCK_RESERVED,
          payload: reservedEnvelope as unknown as Record<string, unknown>,
        });

        for (const alert of availabilityAlerts) {
          const availPayload = {
            eventId: crypto.randomUUID(),
            eventName: 'inventory.availability.changed',
            occurredAt: new Date().toISOString(),
            correlationId,
            producer: SERVICE_NAME,
            payload: {
              skuId: alert.skuId,
              availableQty: alert.totalAvailable,
              safetyThreshold: alert.safetyThreshold,
              inStock: alert.totalAvailable > 0,
              lowStockWarning:
                alert.totalAvailable >= 1 && alert.totalAvailable <= alert.safetyThreshold,
            },
          };
          const insertedAvail = await insertOutboxEvent(tx, {
            eventId: availPayload.eventId,
            aggregateType: 'stock_level',
            aggregateId: alert.skuId,
            eventType: 'inventory.availability.changed',
            routingKey: 'inventory.availability.changed',
            correlationId,
            payload: availPayload,
          });
          outboxEntries.push({
            id: insertedAvail.id,
            eventName: 'inventory.availability.changed',
            payload: availPayload,
          });
        }

        return {
          isReplay: false,
          outboxEntries,
          availabilityAlerts,
          response: {
            reservationId,
            referenceId: input.referenceId,
            status: ReservationStatus.ACTIVE,
            expiresAt: expiresAtIso,
            idempotentReplay: false,
            items: responseItems,
          } satisfies ReserveStockResponse,
        };
      });

      if (txResult.isReplay && redisDecremented) {
        await this.redis.atomicRelease(sortedItems);
      }

      if (!txResult.isReplay) {
        void this.publishOutboxEntries(txResult.outboxEntries);
        if (txResult.availabilityAlerts.length > 0) {
          void this.notifyCatalogAvailabilityChanged(txResult.availabilityAlerts, correlationId);
        }
      }

      return txResult.response;
    } catch (error) {
      if (redisDecremented) {
        await this.redis.atomicRelease(sortedItems);
        await this.resyncRedisCountersFromDb(sortedItems.map((i) => i.skuId));
      }

      if (error instanceof InsufficientStockAbortError) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.INSUFFICIENT_STOCK,
          'Không đủ tồn kho khả dụng để giữ chỗ toàn bộ giỏ hàng.',
          {
            insufficientSkus: error.insufficientSkus,
          },
        );
      }

      // Handle rare concurrent unique constraint race on idempotency_key cleanly
      const pgErrCode = (error as { code?: string } | null)?.code;
      if (pgErrCode === '23505') {
        const replay = await this.findReservationByIdempotencyKey(input.idempotencyKey);
        if (replay) {
          return replay;
        }
      }

      throw error;
    }
  }

  async commitReservation(
    referenceIdOrId: string,
    _body?: CommitReservationRequest,
  ): Promise<ReserveStockResponse> {
    return this.db.transaction(async (tx) => {
      const resRowQuery = await tx.query<ReservationRow>(
        `SELECT * FROM stock_reservations
         WHERE reference_id = $1 OR id::text = $1
         ORDER BY created_at DESC
         LIMIT 1
         FOR UPDATE`,
        [referenceIdOrId],
      );

      if (resRowQuery.rows.length === 0) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.RESERVATION_NOT_FOUND,
          `Không tìm thấy phiên giữ chỗ tồn kho cho mã "${referenceIdOrId}".`,
        );
      }

      const reservation = resRowQuery.rows[0];
      const items = await this.loadReservationItems(reservation.id, tx);

      if (reservation.status === ReservationStatus.COMMITTED) {
        return {
          reservationId: reservation.id,
          referenceId: reservation.reference_id,
          status: ReservationStatus.COMMITTED,
          expiresAt: toIso(reservation.expires_at),
          idempotentReplay: true,
          items,
        };
      }

      if (reservation.status !== ReservationStatus.ACTIVE) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Phiên giữ chỗ đang ở trạng thái ${reservation.status}, không thể xác nhận trừ kho.`,
        );
      }

      const sortedLines = [...items].sort(
        (a, b) => compareUuidAsc(a.skuId, b.skuId) || compareUuidAsc(a.warehouseId, b.warehouseId),
      );

      for (const line of sortedLines) {
        const updated = await tx.query<{ available_qty: number }>(
          `UPDATE stock_levels
           SET reserved_qty = GREATEST(0, reserved_qty - $1),
               committed_qty = committed_qty + $1,
               version = version + 1,
               updated_at = NOW()
           WHERE sku_id = $2 AND warehouse_id = $3
           RETURNING available_qty`,
          [line.qty, line.skuId, line.warehouseId],
        );

        const availAfter = Number(updated.rows[0]?.available_qty ?? 0);
        const currentWac = await this.readCurrentWac(tx, line.skuId, line.warehouseId);
        await tx.query(
          `INSERT INTO inventory_ledger (
            id, sku_id, warehouse_id,
            delta_available, delta_reserved, delta_committed, delta_damaged, delta_in_transit,
            balance_available_after, unit_cost_vnd, total_value_vnd, wac_after_vnd,
            reason, reason_code, reference_type, reference_id, note, created_at
          ) VALUES (
            $1, $2, $3,
            0, $4, $5, 0, 0,
            $6, $7, 0, $7,
            $8, $8, 'ORDER', $9, $10, NOW()
          )`,
          [
            crypto.randomUUID(),
            line.skuId,
            line.warehouseId,
            -line.qty,
            line.qty,
            availAfter,
            currentWac,
            InventoryLedgerReason.COMMIT,
            reservation.reference_id,
            `Xác nhận trừ kho chính thức tại ${line.warehouseCode}`,
          ],
        );
      }

      await tx.query(
        `UPDATE stock_reservations
         SET status = $1, committed_at = NOW()
         WHERE id = $2`,
        [ReservationStatus.COMMITTED, reservation.id],
      );

      return {
        reservationId: reservation.id,
        referenceId: reservation.reference_id,
        status: ReservationStatus.COMMITTED,
        expiresAt: toIso(reservation.expires_at),
        idempotentReplay: false,
        items,
      };
    });
  }

  async releaseReservation(
    referenceIdOrId: string,
    body?: ReleaseReservationRequest & {
      items?: Array<{ skuId: string; qty: number; warehouseCode?: string }>;
      idempotencyKey?: string;
    },
    correlationId: string = crypto.randomUUID(),
    externalTx?: AtelierDbExecutor,
  ): Promise<ReserveStockResponse> {
    const ledgerReason: InventoryLedgerReasonValue =
      body?.reason ?? InventoryLedgerReason.CANCEL_RELEASE;
    const requestedPartialItems =
      Array.isArray(body?.items) && body.items.length > 0 ? body.items : null;
    const partialIdempotencyKey = body?.idempotencyKey?.trim() || null;

    const txOutcome = await this.runWithTx(externalTx, async (tx) => {
      const resRowQuery = await tx.query<ReservationRow>(
        `SELECT * FROM stock_reservations
         WHERE reference_id = $1 OR id::text = $1
         ORDER BY created_at DESC
         LIMIT 1
         FOR UPDATE`,
        [referenceIdOrId],
      );

      if (resRowQuery.rows.length === 0) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.RESERVATION_NOT_FOUND,
          `Không tìm thấy phiên giữ chỗ tồn kho cho mã "${referenceIdOrId}".`,
        );
      }

      const reservation = resRowQuery.rows[0];
      const items = await this.loadReservationItems(reservation.id, tx);

      if (
        reservation.status === ReservationStatus.RELEASED ||
        reservation.status === ReservationStatus.EXPIRED
      ) {
        return {
          alreadyReleased: true,
          restoredBySku: [] as Array<{ skuId: string; qty: number }>,
          response: {
            reservationId: reservation.id,
            referenceId: reservation.reference_id,
            status: reservation.status,
            expiresAt: toIso(reservation.expires_at),
            idempotentReplay: true,
            items,
          } satisfies ReserveStockResponse,
        };
      }

      const wasCommitted = reservation.status === ReservationStatus.COMMITTED;
      if (wasCommitted) {
        if (ledgerReason === InventoryLedgerReason.RELEASE_EXPIRED) {
          throw new ApiDomainException(
            HttpStatus.CONFLICT,
            ErrorCode.CONFLICT,
            'Phiên giữ chỗ đã xác nhận trừ kho (COMMITTED), không thể tự động hết hạn.',
          );
        }
        if (reservation.shipped_at) {
          throw new ApiDomainException(
            HttpStatus.CONFLICT,
            ErrorCode.CONFLICT,
            'Đơn hàng đã xuất kho (OUTBOUND_SHIP), không thể giải phóng giữ chỗ — vui lòng xử lý qua RMA.',
          );
        }
        const shippedLedger = await tx.query<{ id: string }>(
          `SELECT id FROM inventory_ledger
           WHERE reason = 'OUTBOUND_SHIP'
             AND (reference_id = $1 OR reference_id = $2)
           LIMIT 1`,
          [reservation.reference_id, reservation.id],
        );
        if (shippedLedger.rows.length > 0) {
          throw new ApiDomainException(
            HttpStatus.CONFLICT,
            ErrorCode.CONFLICT,
            'Đơn hàng đã xuất kho (OUTBOUND_SHIP), không thể giải phóng giữ chỗ — vui lòng xử lý qua RMA.',
          );
        }
      }

      if (requestedPartialItems) {
        if (partialIdempotencyKey) {
          const claimed = await tryClaimProcessedEvent(
            tx,
            'inventory.partial-release',
            partialIdempotencyKey,
          );
          if (!claimed) {
            return {
              alreadyReleased: true,
              restoredBySku: [] as Array<{ skuId: string; qty: number }>,
              response: {
                reservationId: reservation.id,
                referenceId: reservation.reference_id,
                status: reservation.status,
                expiresAt: toIso(reservation.expires_at),
                idempotentReplay: true,
                items,
              } satisfies ReserveStockResponse,
            };
          }
        }

        const rawResItems = await tx.query<{
          id: string;
          sku_id: string;
          warehouse_id: string;
          warehouse_code: string;
          qty: number | string;
        }>(
          `SELECT sri.id, sri.sku_id, sri.warehouse_id, w.code AS warehouse_code, sri.qty
           FROM stock_reservation_items sri
           INNER JOIN warehouses w ON w.id = sri.warehouse_id
           WHERE sri.reservation_id = $1
           ORDER BY sri.sku_id ASC, sri.warehouse_id ASC
           FOR UPDATE OF sri`,
          [reservation.id],
        );

        const rowTrackers = rawResItems.rows.map((r) => ({
          id: r.id,
          skuId: r.sku_id,
          warehouseId: r.warehouse_id,
          warehouseCode: r.warehouse_code,
          remainingQty: Number(r.qty),
          releaseQty: 0,
        }));

        for (const reqItem of requestedPartialItems) {
          const targetSkuId = reqItem.skuId.trim();
          const preferredWh = reqItem.warehouseCode?.trim().toUpperCase() || null;
          let need = Math.trunc(reqItem.qty);
          if (need <= 0) {
            continue;
          }

          const candidates = rowTrackers
            .filter((t) => t.skuId === targetSkuId && t.remainingQty > 0)
            .sort((a, b) => {
              if (preferredWh) {
                const aMatch = a.warehouseCode.toUpperCase() === preferredWh ? 0 : 1;
                const bMatch = b.warehouseCode.toUpperCase() === preferredWh ? 0 : 1;
                if (aMatch !== bMatch) return aMatch - bMatch;
              }
              return a.warehouseId.localeCompare(b.warehouseId);
            });

          for (const cand of candidates) {
            if (need <= 0) break;
            const take = Math.min(need, cand.remainingQty);
            cand.remainingQty -= take;
            cand.releaseQty += take;
            need -= take;
          }

          if (need > 0) {
            throw new ApiDomainException(
              HttpStatus.CONFLICT,
              ErrorCode.CONFLICT,
              `Số lượng giải phóng một phần cho SKU ${targetSkuId} vượt quá số lượng đang giữ/cam kết còn lại (thiếu ${need}).`,
            );
          }
        }

        const plannedReleases = rowTrackers
          .filter((t) => t.releaseQty > 0)
          .sort((a, b) => a.skuId.localeCompare(b.skuId) || a.warehouseId.localeCompare(b.warehouseId));

        const restoredMap = new Map<string, number>();

        for (const line of plannedReleases) {
          const currentWac = await this.readCurrentWac(tx, line.skuId, line.warehouseId);

          if (wasCommitted) {
            const updated = await tx.query<{ available_qty: number }>(
              `UPDATE stock_levels
               SET available_qty = available_qty + $1,
                   committed_qty = committed_qty - $1,
                   version = version + 1,
                   updated_at = NOW()
               WHERE sku_id = $2 AND warehouse_id = $3 AND committed_qty >= $1
               RETURNING available_qty`,
              [line.releaseQty, line.skuId, line.warehouseId],
            );

            if (updated.rows.length === 0) {
              throw new ApiDomainException(
                HttpStatus.CONFLICT,
                ErrorCode.CONFLICT,
                `Tồn kho đã cam kết (committed_qty) cho SKU ${line.skuId} tại ${line.warehouseCode} không đủ để giải phóng một phần.`,
              );
            }

            const newAvail = Number(updated.rows[0].available_qty);
            restoredMap.set(line.skuId, (restoredMap.get(line.skuId) ?? 0) + line.releaseQty);

            await tx.query(
              `INSERT INTO inventory_ledger (
                id, sku_id, warehouse_id,
                delta_available, delta_reserved, delta_committed, delta_damaged, delta_in_transit,
                balance_available_after, unit_cost_vnd, total_value_vnd, wac_after_vnd,
                reason, reason_code, reference_type, reference_id, note, created_at
              ) VALUES (
                $1, $2, $3,
                $4, 0, $5, 0, 0,
                $6, $7, 0, $7,
                $8, $8, 'ORDER', $9, $10, NOW()
              )`,
              [
                crypto.randomUUID(),
                line.skuId,
                line.warehouseId,
                line.releaseQty,
                -line.releaseQty,
                newAvail,
                currentWac,
                ledgerReason,
                reservation.reference_id,
                `Giải phóng một phần tồn kho đã cam kết do hủy dòng hàng (${ledgerReason}) tại ${line.warehouseCode}`,
              ],
            );
          } else {
            const updated = await tx.query<{ available_qty: number }>(
              `UPDATE stock_levels
               SET available_qty = available_qty + $1,
                   reserved_qty = GREATEST(0, reserved_qty - $1),
                   version = version + 1,
                   updated_at = NOW()
               WHERE sku_id = $2 AND warehouse_id = $3
               RETURNING available_qty`,
              [line.releaseQty, line.skuId, line.warehouseId],
            );

            const newAvail = Number(updated.rows[0]?.available_qty ?? line.releaseQty);
            restoredMap.set(line.skuId, (restoredMap.get(line.skuId) ?? 0) + line.releaseQty);

            await tx.query(
              `INSERT INTO inventory_ledger (
                id, sku_id, warehouse_id,
                delta_available, delta_reserved, delta_committed, delta_damaged, delta_in_transit,
                balance_available_after, unit_cost_vnd, total_value_vnd, wac_after_vnd,
                reason, reason_code, reference_type, reference_id, note, created_at
              ) VALUES (
                $1, $2, $3,
                $4, $5, 0, 0, 0,
                $6, $7, 0, $7,
                $8, $8, 'ORDER', $9, $10, NOW()
              )`,
              [
                crypto.randomUUID(),
                line.skuId,
                line.warehouseId,
                line.releaseQty,
                -line.releaseQty,
                newAvail,
                currentWac,
                ledgerReason,
                reservation.reference_id,
                `Giải phóng một phần tồn kho giữ chỗ do hủy dòng hàng (${ledgerReason}) tại ${line.warehouseCode}`,
              ],
            );
          }

          if (line.remainingQty <= 0) {
            await tx.query('DELETE FROM stock_reservation_items WHERE id = $1', [line.id]);
          } else {
            await tx.query('UPDATE stock_reservation_items SET qty = $2 WHERE id = $1', [
              line.id,
              line.remainingQty,
            ]);
          }
        }

        const remainingItems = await this.loadReservationItems(reservation.id, tx);
        let finalStatus: ReservationStatusValue = reservation.status;
        if (remainingItems.length === 0) {
          finalStatus =
            ledgerReason === InventoryLedgerReason.RELEASE_EXPIRED
              ? ReservationStatus.EXPIRED
              : ReservationStatus.RELEASED;
          await tx.query(
            `UPDATE stock_reservations
             SET status = $1, released_at = NOW()
             WHERE id = $2`,
            [finalStatus, reservation.id],
          );
        }

        const restoredBySku = [...restoredMap.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([skuId, qty]) => ({ skuId, qty }));

        if (restoredBySku.length > 0) {
          await insertOutboxEvent(tx, {
            aggregateType: 'stock_reservation',
            aggregateId: reservation.id,
            eventType: 'inventory.availability.changed',
            routingKey: 'inventory.availability.changed',
            correlationId,
            payload: {
              reason: ledgerReason,
              referenceId: reservation.reference_id,
              partial: remainingItems.length > 0,
              restoredBySku,
            },
          });
        }

        return {
          alreadyReleased: false,
          restoredBySku,
          response: {
            reservationId: reservation.id,
            referenceId: reservation.reference_id,
            status: finalStatus,
            expiresAt: toIso(reservation.expires_at),
            idempotentReplay: false,
            items: remainingItems,
          } satisfies ReserveStockResponse,
        };
      }

      const sortedLines = [...items].sort(
        (a, b) => compareUuidAsc(a.skuId, b.skuId) || compareUuidAsc(a.warehouseId, b.warehouseId),
      );
      const restoredMap = new Map<string, number>();

      for (const line of sortedLines) {
        const currentWac = await this.readCurrentWac(tx, line.skuId, line.warehouseId);

        if (wasCommitted) {
          // B1 fix: pre-ship cancellation releases committed_qty -> available_qty cleanly (zero leak!)
          const updated = await tx.query<{ available_qty: number }>(
            `UPDATE stock_levels
             SET available_qty = available_qty + $1,
                 committed_qty = committed_qty - $1,
                 version = version + 1,
                 updated_at = NOW()
             WHERE sku_id = $2 AND warehouse_id = $3 AND committed_qty >= $1
             RETURNING available_qty`,
            [line.qty, line.skuId, line.warehouseId],
          );

          if (updated.rows.length === 0) {
            throw new ApiDomainException(
              HttpStatus.CONFLICT,
              ErrorCode.CONFLICT,
              `Tồn kho đã cam kết (committed_qty) cho SKU ${line.skuId} tại ${line.warehouseCode} không đủ để hoàn trả hủy đơn.`,
            );
          }

          const newAvail = Number(updated.rows[0].available_qty);
          restoredMap.set(line.skuId, (restoredMap.get(line.skuId) ?? 0) + line.qty);

          await tx.query(
            `INSERT INTO inventory_ledger (
              id, sku_id, warehouse_id,
              delta_available, delta_reserved, delta_committed, delta_damaged, delta_in_transit,
              balance_available_after, unit_cost_vnd, total_value_vnd, wac_after_vnd,
              reason, reason_code, reference_type, reference_id, note, created_at
            ) VALUES (
              $1, $2, $3,
              $4, 0, $5, 0, 0,
              $6, $7, 0, $7,
              $8, $8, 'ORDER', $9, $10, NOW()
            )`,
            [
              crypto.randomUUID(),
              line.skuId,
              line.warehouseId,
              line.qty,
              -line.qty,
              newAvail,
              currentWac,
              ledgerReason,
              reservation.reference_id,
              `Hoàn trả tồn kho đã cam kết do hủy đơn trước xuất kho (${ledgerReason}) tại ${line.warehouseCode}`,
            ],
          );
        } else {
          const updated = await tx.query<{ available_qty: number }>(
            `UPDATE stock_levels
             SET available_qty = available_qty + $1,
                 reserved_qty = GREATEST(0, reserved_qty - $1),
                 version = version + 1,
                 updated_at = NOW()
             WHERE sku_id = $2 AND warehouse_id = $3
             RETURNING available_qty`,
            [line.qty, line.skuId, line.warehouseId],
          );

          const newAvail = Number(updated.rows[0]?.available_qty ?? line.qty);
          restoredMap.set(line.skuId, (restoredMap.get(line.skuId) ?? 0) + line.qty);

          await tx.query(
            `INSERT INTO inventory_ledger (
              id, sku_id, warehouse_id,
              delta_available, delta_reserved, delta_committed, delta_damaged, delta_in_transit,
              balance_available_after, unit_cost_vnd, total_value_vnd, wac_after_vnd,
              reason, reason_code, reference_type, reference_id, note, created_at
            ) VALUES (
              $1, $2, $3,
              $4, $5, 0, 0, 0,
              $6, $7, 0, $7,
              $8, $8, 'ORDER', $9, $10, NOW()
            )`,
            [
              crypto.randomUUID(),
              line.skuId,
              line.warehouseId,
              line.qty,
              -line.qty,
              newAvail,
              currentWac,
              ledgerReason,
              reservation.reference_id,
              `Hoàn trả tồn kho giữ chỗ (${ledgerReason}) tại ${line.warehouseCode}`,
            ],
          );
        }
      }

      const nextStatus: ReservationStatusValue =
        ledgerReason === InventoryLedgerReason.RELEASE_EXPIRED
          ? ReservationStatus.EXPIRED
          : ReservationStatus.RELEASED;

      await tx.query(
        `UPDATE stock_reservations
         SET status = $1, released_at = NOW()
         WHERE id = $2`,
        [nextStatus, reservation.id],
      );

      const restoredBySku = [...restoredMap.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([skuId, qty]) => ({ skuId, qty }));

      await insertOutboxEvent(tx, {
        aggregateType: 'stock_reservation',
        aggregateId: reservation.id,
        eventType: 'inventory.availability.changed',
        routingKey: 'inventory.availability.changed',
        correlationId,
        payload: {
          reason: ledgerReason,
          referenceId: reservation.reference_id,
          restoredBySku,
        },
      });

      return {
        alreadyReleased: false,
        restoredBySku,
        response: {
          reservationId: reservation.id,
          referenceId: reservation.reference_id,
          status: nextStatus,
          expiresAt: toIso(reservation.expires_at),
          idempotentReplay: false,
          items,
        } satisfies ReserveStockResponse,
      };
    });

    if (!externalTx && !txOutcome.alreadyReleased && txOutcome.restoredBySku.length > 0) {
      const ok = await this.redis.atomicRelease(txOutcome.restoredBySku);
      if (!ok) {
        await this.resyncRedisCountersFromDb(txOutcome.restoredBySku.map((i) => i.skuId));
      }
      void this.rabbitmq.publishDomainEvent('inventory.availability.changed', {
        eventName: 'inventory.availability.changed',
        correlationId,
        referenceId: txOutcome.response.referenceId,
        restoredBySku: txOutcome.restoredBySku,
      });
    }

    return txOutcome.response;
  }

  /**
   * Stage 5 B1 & B11 Fix: Physical outbound shipment (`POST /v1/internal/inventory/outbound-ship`
   * and RabbitMQ `order.shipped` consumer).
   * - Idempotent by `idempotencyKey` (`outbound-ship:<orderId>:<shipmentId|default>`).
   * - Locks `stock_levels`, `sku_valuations`, `inventory_cost_lots` strictly sorted by `sku_id ASC`.
   * - Decrements `committed_qty -= qty` (verifying `committed_qty >= qty`, zero negative stock!).
   * - Consumes oldest FIFO lots (`remaining_qty -= qty`) to capture non-null `supplierBatchCode`.
   * - Freezes `unitCostSnapshotVnd` from Moving WAC, updates `sku_valuations`, and writes an
   *   append-only `OUTBOUND_SHIP` row in `inventory_ledger` inside the SAME transaction.
   */
  async outboundShip(
    input: OutboundShipRequest,
    _opts: { correlationId?: string; traceparent?: string } = {},
    externalTx?: AtelierDbExecutor,
  ): Promise<OutboundShipResponse> {
    const orderId = input.orderId.trim();
    const orderCode = input.orderCode?.trim() || null;
    const shipmentId = input.shipmentId?.trim() || null;
    const idempotencyKey =
      input.idempotencyKey?.trim() || `outbound-ship:${orderId}:${shipmentId ?? 'default'}`;

    return this.runWithTx(externalTx, async (tx) => {
      // 1. Idempotency check (shared between direct HTTP & RabbitMQ order.shipped consumer)
      const existingShipRes = await tx.query<{ response_jsonb: unknown }>(
        `SELECT response_jsonb
         FROM inventory_outbound_shipments
         WHERE idempotency_key = $1
         FOR UPDATE`,
        [idempotencyKey],
      );
      if (existingShipRes.rows.length > 0) {
        const storedRaw = existingShipRes.rows[0].response_jsonb;
        const stored = (
          typeof storedRaw === 'string' ? JSON.parse(storedRaw) : storedRaw
        ) as OutboundShipResponse;
        return {
          ...stored,
          idempotentReplay: true,
        };
      }

      // 2. Locate committed stock_reservation for this order (for multi-warehouse allocation lookup)
      const reservationRes = await tx.query<ReservationRow>(
        `SELECT * FROM stock_reservations
         WHERE reference_id = $1
            OR ($2::text IS NOT NULL AND reference_id = $2)
            OR id::text = $1
         ORDER BY created_at DESC
         LIMIT 1
         FOR UPDATE`,
        [orderId, orderCode],
      );
      const reservation = reservationRes.rows[0] ?? null;
      const reservationItems = reservation
        ? await this.loadReservationItems(reservation.id, tx)
        : [];

      const resItemsBySku = new Map<string, Array<{ warehouseId: string; qty: number }>>();
      for (const rItem of reservationItems) {
        const list = resItemsBySku.get(rItem.skuId) ?? [];
        list.push({ warehouseId: rItem.warehouseId, qty: rItem.qty });
        resItemsBySku.set(rItem.skuId, list);
      }

      // Preload active warehouses map
      const whAllRes = await tx.query<WarehouseRow>(
        'SELECT * FROM warehouses ORDER BY priority ASC, code ASC',
      );
      const whById = new Map<string, WarehouseRow>();
      const whByCode = new Map<string, WarehouseRow>();
      for (const w of whAllRes.rows) {
        whById.set(w.id, w);
        whByCode.set(w.code.toUpperCase(), w);
      }

      const resolveWarehouseOpt = (
        whId?: string | null,
        whCode?: string | null,
      ): WarehouseRow | null => {
        if (whId && UUID_REGEX.test(whId.trim())) {
          const found = whById.get(whId.trim());
          if (found) return found;
        }
        if (whCode && whCode.trim()) {
          const norm = normalizeWarehouseCode(whCode);
          const found = whByCode.get(norm);
          if (found) return found;
        }
        return null;
      };

      const defaultWarehouse = resolveWarehouseOpt(input.warehouseId, input.warehouseCode);

      // 3. Sort items strictly by skuId ASC for deadlock-free locking
      const sortedItems = [...input.items].sort((a, b) => a.skuId.localeCompare(b.skuId));
      const shippedAtIso = new Date().toISOString();
      const itemResults: OutboundShipItemResult[] = [];
      let totalShippedQty = 0;
      let totalCogsVnd = 0;

      for (const item of sortedItems) {
        const skuId = item.skuId.trim();
        if (!UUID_REGEX.test(skuId)) {
          throw new ApiDomainException(
            HttpStatus.BAD_REQUEST,
            ErrorCode.VALIDATION_ERROR,
            `skuId "${skuId}" không phải UUID hợp lệ khi xuất kho OUTBOUND_SHIP.`,
          );
        }

        // Determine warehouse allocation plan for this item
        const explicitWh = resolveWarehouseOpt(item.warehouseId, item.warehouseCode) ?? defaultWarehouse;
        const allocations: Array<{ warehouse: WarehouseRow; qty: number }> = [];

        if (explicitWh) {
          allocations.push({ warehouse: explicitWh, qty: item.qty });
        } else {
          const reservedForSku = resItemsBySku.get(skuId) ?? [];
          let remainingToPlan = item.qty;

          for (const resLine of reservedForSku) {
            if (remainingToPlan <= 0) break;
            if (resLine.qty <= 0) continue;
            const wh = whById.get(resLine.warehouseId);
            if (!wh) continue;
            const take = Math.min(remainingToPlan, resLine.qty);
            if (take > 0) {
              allocations.push({ warehouse: wh, qty: take });
              resLine.qty -= take;
              remainingToPlan -= take;
            }
          }

          if (remainingToPlan > 0) {
            const committedRows = await tx.query<StockLevelRow>(
              `SELECT * FROM stock_levels
               WHERE sku_id = $1 AND committed_qty > 0
               ORDER BY warehouse_id ASC
               FOR UPDATE`,
              [skuId],
            );
            for (const row of committedRows.rows) {
              if (remainingToPlan <= 0) break;
              const wh = whById.get(row.warehouse_id);
              if (!wh) continue;
              const alreadyPlanned = allocations
                .filter((a) => a.warehouse.id === wh.id)
                .reduce((s, a) => s + a.qty, 0);
              const usable = Math.max(0, Number(row.committed_qty) - alreadyPlanned);
              const take = Math.min(remainingToPlan, usable);
              if (take > 0) {
                allocations.push({ warehouse: wh, qty: take });
                remainingToPlan -= take;
              }
            }
          }

          if (remainingToPlan > 0) {
            throw new ApiDomainException(
              HttpStatus.CONFLICT,
              ErrorCode.CONFLICT,
              `Không đủ tồn kho đã cam kết (committed_qty) cho SKU ${skuId} để xuất kho ${item.qty} sản phẩm.`,
              { skuId, requestedQty: item.qty, shortfallQty: remainingToPlan },
            );
          }
        }

        // Sort allocations by warehouse_id ASC for deterministic lock order
        allocations.sort((a, b) => a.warehouse.id.localeCompare(b.warehouse.id));

        const combinedConsumedLots: OutboundShipConsumedLot[] = [];
        let itemShippedQty = 0;
        let itemCogsTotalVnd = 0;
        let primaryWarehouse = allocations[0]?.warehouse;
        let lastWacAfterVnd = 0;

        for (const alloc of allocations) {
          const wh = alloc.warehouse;
          const takeQty = alloc.qty;

          // Lock stock_levels row
          const stockLockRes = await tx.query<StockLevelRow>(
            `SELECT * FROM stock_levels
             WHERE sku_id = $1 AND warehouse_id = $2
             FOR UPDATE`,
            [skuId, wh.id],
          );
          const stockRow = stockLockRes.rows[0] ?? null;
          const committedBefore = stockRow ? Number(stockRow.committed_qty) : 0;
          if (!stockRow || committedBefore < takeQty) {
            throw new ApiDomainException(
              HttpStatus.CONFLICT,
              ErrorCode.CONFLICT,
              `Tồn kho đã cam kết (committed_qty=${committedBefore}) cho SKU ${skuId} tại kho ${wh.code} không đủ để xuất ${takeQty}.`,
              { skuId, warehouseCode: wh.code, committedQty: committedBefore, requestedQty: takeQty },
            );
          }

          const onHandBefore =
            Number(stockRow.available_qty) + Number(stockRow.reserved_qty) + committedBefore;

          // Decrement committed_qty strictly guarded against negative stock
          const stockDecRes = await tx.query<{ available_qty: number; committed_qty: number }>(
            `UPDATE stock_levels
             SET committed_qty = committed_qty - $1,
                 version = version + 1,
                 updated_at = NOW()
             WHERE sku_id = $2 AND warehouse_id = $3 AND committed_qty >= $1
             RETURNING available_qty, committed_qty`,
            [takeQty, skuId, wh.id],
          );
          if (stockDecRes.rows.length === 0) {
            throw new ApiDomainException(
              HttpStatus.CONFLICT,
              ErrorCode.CONFLICT,
              `Không thể trừ committed_qty cho SKU ${skuId} tại kho ${wh.code}.`,
            );
          }
          const availAfter = Number(stockDecRes.rows[0].available_qty);

          // Lock sku_valuations row (initializing cleanly if legacy stock had no valuation row yet)
          const valLockRes = await tx.query<SkuValuationRow>(
            `SELECT * FROM sku_valuations
             WHERE sku_id = $1 AND warehouse_id = $2
             FOR UPDATE`,
            [skuId, wh.id],
          );
          const valRow = valLockRes.rows[0] ?? null;
          const valOnHandBefore = valRow ? Number(valRow.on_hand_qty) : onHandBefore;
          const unitCostSnapshotVnd = valRow ? Math.max(0, Number(valRow.weighted_avg_cost_vnd)) : 0;
          const totalValueBefore = valRow
            ? Math.max(0, Number(valRow.total_inventory_value_vnd))
            : valOnHandBefore * unitCostSnapshotVnd;

          const newOnHand = Math.max(0, valOnHandBefore - takeQty);
          const rawCogs = takeQty * unitCostSnapshotVnd;
          const cogsForAlloc =
            newOnHand === 0 &&
            totalValueBefore > 0 &&
            Math.abs(totalValueBefore - rawCogs) <= takeQty
              ? totalValueBefore
              : Math.min(totalValueBefore > 0 ? totalValueBefore : rawCogs, rawCogs);
          const newTotalValue = Math.max(0, totalValueBefore - cogsForAlloc);
          const wacAfterVnd =
            newOnHand > 0 ? Math.round(newTotalValue / newOnHand) : unitCostSnapshotVnd;

          await tx.query(
            `INSERT INTO sku_valuations (
              sku_id, warehouse_id, on_hand_qty, weighted_avg_cost_vnd,
              total_inventory_value_vnd, updated_at
            ) VALUES ($1, $2, $3, $4, $5, NOW())
            ON CONFLICT (sku_id, warehouse_id) DO UPDATE SET
              on_hand_qty = EXCLUDED.on_hand_qty,
              weighted_avg_cost_vnd = EXCLUDED.weighted_avg_cost_vnd,
              total_inventory_value_vnd = EXCLUDED.total_inventory_value_vnd,
              updated_at = NOW()`,
            [skuId, wh.id, newOnHand, wacAfterVnd, newTotalValue],
          );

          // Consume oldest FIFO cost lots (ORDER BY received_at ASC FOR UPDATE)
          const fifoRes = await tx.query<InventoryCostLotRow>(
            `SELECT * FROM inventory_cost_lots
             WHERE sku_id = $1 AND warehouse_id = $2 AND remaining_qty > 0
             ORDER BY received_at ASC, created_at ASC, lot_id ASC
             FOR UPDATE`,
            [skuId, wh.id],
          );

          let remainingToConsume = takeQty;
          const allocConsumedLots: OutboundShipConsumedLot[] = [];

          for (const lot of fifoRes.rows) {
            if (remainingToConsume <= 0) break;
            const lotRemaining = Number(lot.remaining_qty);
            if (lotRemaining <= 0) continue;
            const consumeQty = Math.min(remainingToConsume, lotRemaining);

            await tx.query(
              `UPDATE inventory_cost_lots
               SET remaining_qty = remaining_qty - $1
               WHERE lot_id = $2 AND remaining_qty >= $1`,
              [consumeQty, lot.lot_id],
            );

            allocConsumedLots.push({
              lotId: lot.lot_id,
              batchCode: lot.batch_code,
              supplierId: lot.supplier_id,
              qty: consumeQty,
              landedUnitCostVnd: Number(lot.landed_unit_cost_vnd),
            });
            remainingToConsume -= consumeQty;
          }

          // Deterministic fallback lot for seeded/legacy stock lacking a FIFO lot so supplierBatchCode is NEVER NULL
          if (remainingToConsume > 0) {
            const skuLabel = (stockRow.sku_code ?? skuId.slice(0, 8)).replace(/[^A-Z0-9-]/gi, '').slice(0, 20);
            const fallbackBatchCode = `LEGACY-${skuLabel}-${wh.code.slice(0, 8)}`.slice(0, 64);
            const fallbackLotId = crypto.randomUUID();
            await tx.query(
              `INSERT INTO inventory_cost_lots (
                lot_id, sku_id, warehouse_id, grn_item_id, supplier_id,
                batch_code, received_at, initial_qty, remaining_qty,
                landed_unit_cost_vnd, created_at
              ) VALUES ($1, $2, $3, NULL, NULL, $4, NOW(), $5, 0, $6, NOW())`,
              [fallbackLotId, skuId, wh.id, fallbackBatchCode, remainingToConsume, unitCostSnapshotVnd],
            );
            allocConsumedLots.push({
              lotId: fallbackLotId,
              batchCode: fallbackBatchCode,
              supplierId: null,
              qty: remainingToConsume,
              landedUnitCostVnd: unitCostSnapshotVnd,
            });
          }

          const allocPrimaryBatchCode = allocConsumedLots[0].batchCode;

          // Write balanced append-only OUTBOUND_SHIP row in inventory_ledger inside the SAME tx
          await tx.query(
            `INSERT INTO inventory_ledger (
              id, sku_id, warehouse_id,
              delta_available, delta_reserved, delta_committed, delta_damaged, delta_in_transit,
              balance_available_after, before_qty, after_qty,
              unit_cost_vnd, total_value_vnd, wac_after_vnd, batch_code,
              reason, reason_code, reference_type, reference_id, actor_id, note, created_at
            ) VALUES (
              $1, $2, $3,
              0, 0, $4, 0, 0,
              $5, $6, $7,
              $8, $9, $10, $11,
              $12, $12, 'SHIPMENT', $13, $14, $15, NOW()
            )`,
            [
              crypto.randomUUID(),
              skuId,
              wh.id,
              -takeQty,
              availAfter,
              valOnHandBefore,
              newOnHand,
              unitCostSnapshotVnd,
              -cogsForAlloc,
              wacAfterVnd,
              allocPrimaryBatchCode,
              InventoryLedgerReason.OUTBOUND_SHIP,
              shipmentId ?? orderId,
              input.actorId ?? null,
              `Xuất kho đơn ${orderCode ?? orderId} tại ${wh.code} (-${takeQty} committed, lô ${allocPrimaryBatchCode}, giá vốn WAC ${unitCostSnapshotVnd}đ)`,
            ],
          );

          combinedConsumedLots.push(...allocConsumedLots);
          itemShippedQty += takeQty;
          itemCogsTotalVnd += cogsForAlloc;
          lastWacAfterVnd = wacAfterVnd;
          if (!primaryWarehouse) {
            primaryWarehouse = wh;
          }
        }

        const effectiveUnitCostSnapshot =
          itemShippedQty > 0 ? Math.round(itemCogsTotalVnd / itemShippedQty) : 0;
        const primaryBatchCode = combinedConsumedLots[0]?.batchCode ?? `LOT-${skuId.slice(0, 8)}`;

        itemResults.push({
          skuId,
          ...(item.orderItemId ? { orderItemId: item.orderItemId } : {}),
          ...(primaryWarehouse ? { warehouseId: primaryWarehouse.id, warehouseCode: primaryWarehouse.code } : {}),
          shippedQty: itemShippedQty,
          unitCostSnapshotVnd: effectiveUnitCostSnapshot,
          cogsTotalVnd: itemCogsTotalVnd,
          supplierBatchCode: primaryBatchCode,
          wacAfterVnd: lastWacAfterVnd,
          consumedLots: combinedConsumedLots,
        });

        totalShippedQty += itemShippedQty;
        totalCogsVnd += itemCogsTotalVnd;
      }

      if (reservation) {
        await tx.query(
          `UPDATE stock_reservations
           SET shipped_at = COALESCE(shipped_at, NOW())
           WHERE id = $1`,
          [reservation.id],
        );
      }

      const response: OutboundShipResponse = {
        orderId,
        shipmentId,
        idempotentReplay: false,
        shippedAt: shippedAtIso,
        totalShippedQty,
        totalCogsVnd,
        items: itemResults,
      };

      await tx.query(
        `INSERT INTO inventory_outbound_shipments (
          idempotency_key, order_id, shipment_id, response_jsonb, created_at
        ) VALUES ($1, $2, $3, $4::jsonb, NOW())`,
        [idempotencyKey, orderId, shipmentId, JSON.stringify(response)],
      );

      return response;
    });
  }

  async runExpireSweep(correlationId: string = crypto.randomUUID()): Promise<ExpireSweepResult> {
    if (!this.db.isReady() || this.expireSweepInFlight) {
      return {
        expiredCount: 0,
        expiredReservationIds: [],
        expiredReferenceIds: [],
        restoredSkus: [],
      };
    }

    this.expireSweepInFlight = true;
    const expiredReservationIds: string[] = [];
    const expiredReferenceIds: string[] = [];
    const restoredTotalsBySku = new Map<string, number>();

    try {
      const candidates = await this.db.query<{ id: string; reference_id: string }>(
        `SELECT id, reference_id
         FROM stock_reservations
         WHERE status = 'ACTIVE' AND expires_at <= NOW()
         ORDER BY expires_at ASC
         LIMIT 100`,
      );

      for (const candidate of candidates.rows) {
        const expiredLines = await this.db.transaction(async (tx) => {
          const locked = await tx.query<ReservationRow>(
            `SELECT * FROM stock_reservations
             WHERE id = $1 AND status = 'ACTIVE' AND expires_at <= NOW()
             FOR UPDATE`,
            [candidate.id],
          );
          if (locked.rows.length === 0) {
            return null;
          }

          const items = await this.loadReservationItems(candidate.id, tx);
          const sortedLines = [...items].sort((a, b) =>
            a.skuId.localeCompare(b.skuId) || a.warehouseId.localeCompare(b.warehouseId),
          );

          for (const line of sortedLines) {
            const updated = await tx.query<{ available_qty: number }>(
              `UPDATE stock_levels
               SET available_qty = available_qty + $1,
                   reserved_qty = GREATEST(0, reserved_qty - $1),
                   version = version + 1,
                   updated_at = NOW()
               WHERE sku_id = $2 AND warehouse_id = $3
               RETURNING available_qty`,
              [line.qty, line.skuId, line.warehouseId],
            );

            const newAvail = Number(updated.rows[0]?.available_qty ?? line.qty);
            const currentWac = await this.readCurrentWac(tx, line.skuId, line.warehouseId);
            await tx.query(
              `INSERT INTO inventory_ledger (
                id, sku_id, warehouse_id,
                delta_available, delta_reserved, delta_committed, delta_damaged, delta_in_transit,
                balance_available_after, unit_cost_vnd, total_value_vnd, wac_after_vnd,
                reason, reason_code, reference_type, reference_id, note, created_at
              ) VALUES (
                $1, $2, $3,
                $4, $5, 0, 0, 0,
                $6, $7, 0, $7,
                $8, $8, 'RESERVATION', $9, $10, NOW()
              )`,
              [
                crypto.randomUUID(),
                line.skuId,
                line.warehouseId,
                line.qty,
                -line.qty,
                newAvail,
                currentWac,
                InventoryLedgerReason.RELEASE_EXPIRED,
                candidate.reference_id,
                `Tự động nhả giữ chỗ quá hạn 15 phút tại ${line.warehouseCode}`,
              ],
            );
          }

          await tx.query(
            `UPDATE stock_reservations
             SET status = $1, released_at = NOW()
             WHERE id = $2`,
            [ReservationStatus.EXPIRED, candidate.id],
          );

          await insertOutboxEvent(tx, {
            aggregateType: 'stock_reservation',
            aggregateId: candidate.id,
            eventType: 'inventory.availability.changed',
            routingKey: 'inventory.availability.changed',
            correlationId,
            payload: {
              reason: InventoryLedgerReason.RELEASE_EXPIRED,
              reservationId: candidate.id,
              referenceId: candidate.reference_id,
              items: sortedLines,
            },
          });

          return sortedLines;
        });

        if (expiredLines) {
          expiredReservationIds.push(candidate.id);
          expiredReferenceIds.push(candidate.reference_id);

          const skuAgg = new Map<string, number>();
          for (const line of expiredLines) {
            skuAgg.set(line.skuId, (skuAgg.get(line.skuId) ?? 0) + line.qty);
            restoredTotalsBySku.set(
              line.skuId,
              (restoredTotalsBySku.get(line.skuId) ?? 0) + line.qty,
            );
          }

          const releaseBatch = [...skuAgg.entries()]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([skuId, qty]) => ({ skuId, qty }));
          const releasedRedis = await this.redis.atomicRelease(releaseBatch);
          if (!releasedRedis) {
            await this.resyncRedisCountersFromDb(releaseBatch.map((item) => item.skuId));
          }
        }
      }

      const affectedSkuIds = [...restoredTotalsBySku.keys()];
      const currentTotals = await this.fetchDbAvailableTotals(affectedSkuIds);
      const restoredSkus = affectedSkuIds.map((skuId) => ({
        skuId,
        restoredQty: restoredTotalsBySku.get(skuId) ?? 0,
        newAvailableQty: currentTotals.get(skuId) ?? 0,
      }));

      if (restoredSkus.length > 0) {
        const eventPayload = {
          eventId: crypto.randomUUID(),
          eventName: 'inventory.availability.changed',
          occurredAt: new Date().toISOString(),
          correlationId,
          producer: SERVICE_NAME,
          payload: {
            reason: InventoryLedgerReason.RELEASE_EXPIRED,
            expiredReservationIds,
            restoredSkus,
          },
        };
        void this.rabbitmq.publishDomainEvent('inventory.availability.changed', eventPayload);
        void this.notifyCatalogAvailabilityChanged(
          restoredSkus.map((r) => ({
            skuId: r.skuId,
            totalAvailable: r.newAvailableQty,
            safetyThreshold: 3,
          })),
          correlationId,
        );
      }

      return {
        expiredCount: expiredReservationIds.length,
        expiredReservationIds,
        expiredReferenceIds,
        restoredSkus,
      };
    } finally {
      this.expireSweepInFlight = false;
    }
  }

  async testSetStock(input: TestSetStockInput): Promise<{
    skuId: string;
    availableQty: number;
    reservedQty: number;
    redisSyncedQty: number;
  }> {
    this.assertNonProductionTestHelper();

    if (!UUID_REGEX.test(input.skuId)) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'skuId phải là UUID hợp lệ.',
      );
    }

    const reservedQty = input.reservedQty ?? 0;
    const committedQty = input.committedQty ?? 0;

    const totalAvail = await this.db.transaction(async (tx) => {
      const targetCode = (input.warehouseCode?.trim() || 'HN_ATELIER').toUpperCase();
      const whRes = await tx.query<WarehouseRow>(
        'SELECT * FROM warehouses WHERE UPPER(code) = $1 LIMIT 1',
        [targetCode],
      );
      if (whRes.rows.length === 0) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy kho ${targetCode}.`,
        );
      }
      const targetWh = whRes.rows[0];

      const existingRows = await tx.query<StockLevelRow>(
        'SELECT * FROM stock_levels WHERE sku_id = $1 FOR UPDATE',
        [input.skuId],
      );
      const productId = input.productId ?? existingRows.rows[0]?.product_id ?? input.skuId;
      const skuCode = existingRows.rows[0]?.sku_code ?? null;

      if (!input.warehouseCode) {
        // Zero out other warehouses so total across warehouses matches exact requested test stock
        await tx.query(
          `UPDATE stock_levels
           SET available_qty = 0,
               reserved_qty = 0,
               version = version + 1,
               updated_at = NOW()
           WHERE sku_id = $1 AND warehouse_id <> $2`,
          [input.skuId, targetWh.id],
        );
      }

      await tx.query(
        `INSERT INTO stock_levels (
          sku_id, warehouse_id, product_id, sku_code,
          available_qty, reserved_qty, committed_qty, damaged_qty,
          safety_threshold, version, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, 0, 3, 1, NOW())
        ON CONFLICT (sku_id, warehouse_id) DO UPDATE SET
          available_qty = EXCLUDED.available_qty,
          reserved_qty = EXCLUDED.reserved_qty,
          committed_qty = EXCLUDED.committed_qty,
          version = stock_levels.version + 1,
          updated_at = NOW()`,
        [input.skuId, targetWh.id, productId, skuCode, input.availableQty, reservedQty, committedQty],
      );

      await tx.query(
        `INSERT INTO inventory_ledger (
          id, sku_id, warehouse_id, delta_available, delta_reserved, delta_committed,
          balance_available_after, reason, reference_id, note, created_at
        ) VALUES ($1, $2, $3, 0, 0, 0, $4, $5, $6, $7, NOW())`,
        [
          crypto.randomUUID(),
          input.skuId,
          targetWh.id,
          input.availableQty,
          InventoryLedgerReason.ADJUSTMENT,
          'TEST_SET_STOCK',
          `Điều chỉnh tồn kho kiểm thử (available=${input.availableQty}, reserved=${reservedQty})`,
        ],
      );

      const sumRes = await tx.query<{ total_avail: number | string }>(
        'SELECT COALESCE(SUM(available_qty), 0)::int AS total_avail FROM stock_levels WHERE sku_id = $1',
        [input.skuId],
      );
      return Number(sumRes.rows[0]?.total_avail ?? input.availableQty);
    });

    await this.redis.setStockAvailable(input.skuId, totalAvail);

    return {
      skuId: input.skuId,
      availableQty: totalAvail,
      reservedQty,
      redisSyncedQty: totalAvail,
    };
  }

  async testExpireReservation(params: {
    referenceId?: string;
    reservationId?: string;
  }): Promise<{
    updatedCount: number;
    reservationId: string;
    referenceId: string;
    expiresAt: string;
  }> {
    this.assertNonProductionTestHelper();
    const lookupKey = params.referenceId?.trim() || params.reservationId?.trim();
    if (!lookupKey) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Cần cung cấp referenceId hoặc reservationId.',
      );
    }

    const updated = await this.db.query<ReservationRow>(
      `UPDATE stock_reservations
       SET expires_at = NOW() - INTERVAL '1 minute'
       WHERE (reference_id = $1 OR id::text = $1)
         AND status = 'ACTIVE'
       RETURNING *`,
      [lookupKey],
    );

    if (updated.rows.length === 0) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.RESERVATION_NOT_FOUND,
        `Không tìm thấy phiên giữ chỗ ACTIVE cho "${lookupKey}".`,
      );
    }

    return {
      updatedCount: updated.rows.length,
      reservationId: updated.rows[0].id,
      referenceId: updated.rows[0].reference_id,
      expiresAt: toIso(updated.rows[0].expires_at),
    };
  }

  async createAdjustment(
    input: InventoryAdjustmentInput,
    correlationId: string = crypto.randomUUID(),
  ): Promise<InventoryAdjustmentResult> {
    const deltaAvailable = Math.trunc(input.deltaAvailable ?? 0);
    const deltaDamaged = Math.trunc(input.deltaDamaged ?? 0);

    if (deltaAvailable === 0 && deltaDamaged === 0) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Phải nhập ít nhất một giá trị điều chỉnh khác 0 (deltaAvailable hoặc deltaDamaged).',
      );
    }

    const whCode = normalizeWarehouseCode(input.warehouseCode);
    const reasonCode = input.reasonCode.trim().toUpperCase();

    const txOutcome = await this.db.transaction(async (tx) => {
      const whRes = await tx.query<WarehouseRow>(
        'SELECT * FROM warehouses WHERE UPPER(code) = $1 LIMIT 1',
        [whCode],
      );
      if (whRes.rows.length === 0) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy kho "${input.warehouseCode}".`,
        );
      }
      const warehouse = whRes.rows[0];

      const skuMeta = await this.resolveSkuForMutation(tx, input.sku);

      const lockedRes = await tx.query<StockLevelRow>(
        `SELECT * FROM stock_levels
         WHERE sku_id = $1 AND warehouse_id = $2
         FOR UPDATE`,
        [skuMeta.skuId, warehouse.id],
      );
      const existing = lockedRes.rows[0] ?? null;

      if (!existing && (deltaAvailable < 0 || deltaDamaged < 0)) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          `SKU "${skuMeta.skuCode ?? skuMeta.skuId}" chưa có bản ghi tồn kho tại kho ${warehouse.code}, không thể điều chỉnh giảm.`,
        );
      }

      const prevAvailable = existing ? Number(existing.available_qty) : 0;
      const prevReserved = existing ? Number(existing.reserved_qty) : 0;
      const prevCommitted = existing ? Number(existing.committed_qty) : 0;
      const prevDamaged = existing ? Number(existing.damaged_qty ?? 0) : 0;
      const prevThreshold = existing ? Number(existing.safety_threshold) : skuMeta.safetyThreshold;
      const prevUpdatedAt = existing ? toIso(existing.updated_at) : new Date().toISOString();

      const nextAvailable = prevAvailable + deltaAvailable;
      const nextDamaged = prevDamaged + deltaDamaged;

      if (nextAvailable < 0) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          `Điều chỉnh khiến tồn kho khả dụng (availableQty) nhỏ hơn 0 (hiện có ${prevAvailable}, delta ${deltaAvailable}).`,
        );
      }
      if (nextDamaged < 0) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          `Điều chỉnh khiến tồn hàng lỗi (damagedQty) nhỏ hơn 0 (hiện có ${prevDamaged}, delta ${deltaDamaged}).`,
        );
      }

      const beforeDto = this.buildStockLevelExtendedDto({
        skuId: skuMeta.skuId,
        skuCode: existing?.sku_code ?? skuMeta.skuCode,
        productId: existing?.product_id ?? skuMeta.productId,
        warehouse,
        availableQty: prevAvailable,
        reservedQty: prevReserved,
        committedQty: prevCommitted,
        damagedQty: prevDamaged,
        safetyThreshold: prevThreshold,
        updatedAt: prevUpdatedAt,
      });

      const upsertRes = await tx.query<StockLevelRow>(
        `INSERT INTO stock_levels (
          sku_id, warehouse_id, product_id, sku_code,
          available_qty, reserved_qty, committed_qty, damaged_qty,
          safety_threshold, version, updated_at
        ) VALUES ($1, $2, $3, $4, $5, 0, 0, $6, $7, 1, NOW())
        ON CONFLICT (sku_id, warehouse_id) DO UPDATE SET
          available_qty = EXCLUDED.available_qty,
          damaged_qty = EXCLUDED.damaged_qty,
          sku_code = COALESCE(stock_levels.sku_code, EXCLUDED.sku_code),
          version = stock_levels.version + 1,
          updated_at = NOW()
        RETURNING *`,
        [
          skuMeta.skuId,
          warehouse.id,
          existing?.product_id ?? skuMeta.productId,
          existing?.sku_code ?? skuMeta.skuCode,
          nextAvailable,
          nextDamaged,
          prevThreshold,
        ],
      );
      const updatedRow = upsertRes.rows[0];

      const afterDto = this.buildStockLevelExtendedDto({
        skuId: updatedRow.sku_id,
        skuCode: updatedRow.sku_code ?? skuMeta.skuCode,
        productId: updatedRow.product_id,
        warehouse,
        availableQty: Number(updatedRow.available_qty),
        reservedQty: Number(updatedRow.reserved_qty),
        committedQty: Number(updatedRow.committed_qty),
        damagedQty: Number(updatedRow.damaged_qty ?? 0),
        safetyThreshold: Number(updatedRow.safety_threshold),
        updatedAt: toIso(updatedRow.updated_at),
      });

      const ledgerId = crypto.randomUUID();
      const adjRef = generateInventoryRef('ADJ');
      const ledgerNote =
        input.note?.trim() ||
        `Kiểm kê / điều chỉnh tồn kho [${reasonCode}] tại ${warehouse.code}: available ${deltaAvailable >= 0 ? `+${deltaAvailable}` : deltaAvailable}, damaged ${deltaDamaged >= 0 ? `+${deltaDamaged}` : deltaDamaged}`;

      // Keep sku_valuations & FIFO lots synchronized on sellable available_qty adjustments
      const valLockRes = await tx.query<SkuValuationRow>(
        `SELECT * FROM sku_valuations
         WHERE sku_id = $1 AND warehouse_id = $2
         FOR UPDATE`,
        [skuMeta.skuId, warehouse.id],
      );
      const valRow = valLockRes.rows[0] ?? null;
      const currentWac = valRow ? Math.max(0, Number(valRow.weighted_avg_cost_vnd)) : 0;
      const valOnHandBefore = valRow
        ? Number(valRow.on_hand_qty)
        : prevAvailable + prevReserved + prevCommitted;
      const totalValBefore = valRow
        ? Math.max(0, Number(valRow.total_inventory_value_vnd))
        : valOnHandBefore * currentWac;
      const adjValueDelta = deltaAvailable * currentWac;
      const newOnHandVal = Math.max(0, valOnHandBefore + deltaAvailable);
      const newTotalVal = Math.max(0, totalValBefore + adjValueDelta);
      const wacAfter = newOnHandVal > 0 ? Math.round(newTotalVal / newOnHandVal) : currentWac;

      if (deltaAvailable !== 0 && (valRow || currentWac > 0 || newOnHandVal > 0)) {
        await tx.query(
          `INSERT INTO sku_valuations (
            sku_id, warehouse_id, on_hand_qty, weighted_avg_cost_vnd,
            total_inventory_value_vnd, updated_at
          ) VALUES ($1, $2, $3, $4, $5, NOW())
          ON CONFLICT (sku_id, warehouse_id) DO UPDATE SET
            on_hand_qty = EXCLUDED.on_hand_qty,
            weighted_avg_cost_vnd = EXCLUDED.weighted_avg_cost_vnd,
            total_inventory_value_vnd = EXCLUDED.total_inventory_value_vnd,
            updated_at = NOW()`,
          [skuMeta.skuId, warehouse.id, newOnHandVal, wacAfter, newTotalVal],
        );

        if (deltaAvailable > 0) {
          await tx.query(
            `INSERT INTO inventory_cost_lots (
              lot_id, sku_id, warehouse_id, grn_item_id, supplier_id,
              batch_code, received_at, initial_qty, remaining_qty,
              landed_unit_cost_vnd, created_at
            ) VALUES ($1, $2, $3, NULL, NULL, $4, NOW(), $5, $5, $6, NOW())`,
            [crypto.randomUUID(), skuMeta.skuId, warehouse.id, adjRef, deltaAvailable, currentWac],
          );
        } else {
          let toConsume = Math.abs(deltaAvailable);
          const openLots = await tx.query<InventoryCostLotRow>(
            `SELECT * FROM inventory_cost_lots
             WHERE sku_id = $1 AND warehouse_id = $2 AND remaining_qty > 0
             ORDER BY received_at ASC, created_at ASC, lot_id ASC
             FOR UPDATE`,
            [skuMeta.skuId, warehouse.id],
          );
          for (const lot of openLots.rows) {
            if (toConsume <= 0) break;
            const take = Math.min(toConsume, Number(lot.remaining_qty));
            if (take > 0) {
              await tx.query(
                `UPDATE inventory_cost_lots
                 SET remaining_qty = remaining_qty - $1
                 WHERE lot_id = $2 AND remaining_qty >= $1`,
                [take, lot.lot_id],
              );
              toConsume -= take;
            }
          }
        }
      }

      const ledgerInsert = await tx.query<{ created_at: Date | string }>(
        `INSERT INTO inventory_ledger (
          id, sku_id, warehouse_id,
          delta_available, delta_reserved, delta_committed, delta_damaged, delta_in_transit,
          balance_available_after, before_qty, after_qty,
          unit_cost_vnd, total_value_vnd, wac_after_vnd, batch_code,
          reason, reason_code, reference_type, reference_id, actor_id, actor_email, note, created_at
        ) VALUES (
          $1, $2, $3,
          $4, 0, 0, $5, 0,
          $6, $7, $8,
          $15, $16, $17, $11,
          $9, $10, 'ADJUSTMENT', $11, $12, $13, $14, NOW()
        )
        RETURNING created_at`,
        [
          ledgerId,
          skuMeta.skuId,
          warehouse.id,
          deltaAvailable,
          deltaDamaged,
          nextAvailable,
          prevAvailable,
          nextAvailable,
          InventoryLedgerReason.ADJUSTMENT,
          reasonCode,
          adjRef,
          input.actorId ?? null,
          input.actorEmail ?? null,
          ledgerNote,
          currentWac,
          adjValueDelta,
          wacAfter,
        ],
      );

      const ledgerEntry: LedgerAdminViewDto = {
        id: ledgerId,
        skuId: skuMeta.skuId,
        ...(afterDto.skuCode ? { skuCode: afterDto.skuCode } : {}),
        warehouseId: warehouse.id,
        warehouseCode: warehouse.code,
        deltaAvailable,
        deltaReserved: 0,
        deltaCommitted: 0,
        deltaDamaged,
        deltaQty: deltaAvailable,
        balanceAvailable: Math.max(0, nextAvailable),
        balanceAvailableAfter: nextAvailable,
        beforeQty: prevAvailable,
        afterQty: nextAvailable,
        reason: InventoryLedgerReason.ADJUSTMENT,
        movementType: InventoryLedgerReason.ADJUSTMENT,
        reasonCode,
        referenceId: adjRef,
        transferRef: null,
        actorId: input.actorId ?? null,
        actorEmail: input.actorEmail ?? null,
        note: ledgerNote,
        createdAt: toIso(ledgerInsert.rows[0]?.created_at ?? new Date()),
      };

      const totalAvailRes = await tx.query<{ total_avail: number | string }>(
        'SELECT COALESCE(SUM(available_qty), 0)::int AS total_avail FROM stock_levels WHERE sku_id = $1',
        [skuMeta.skuId],
      );
      const totalAvail = Number(totalAvailRes.rows[0]?.total_avail ?? nextAvailable);

      return {
        skuId: skuMeta.skuId,
        totalAvail,
        safetyThreshold: afterDto.safetyThreshold,
        result: {
          before: beforeDto,
          after: afterDto,
          ledgerEntry,
        } satisfies InventoryAdjustmentResult,
      };
    });

    await this.resyncRedisCountersFromDb([txOutcome.skuId]);
    if (deltaAvailable !== 0) {
      void this.notifyCatalogAvailabilityChanged(
        [
          {
            skuId: txOutcome.skuId,
            totalAvailable: txOutcome.totalAvail,
            safetyThreshold: txOutcome.safetyThreshold,
          },
        ],
        correlationId,
      );
    }

    return txOutcome.result;
  }

  async createTransfer(input: InventoryTransferInput): Promise<InventoryTransferResult> {
    const fromCode = normalizeWarehouseCode(input.fromWarehouseCode);
    const toCode = normalizeWarehouseCode(input.toWarehouseCode);
    const quantity = Math.trunc(input.quantity);

    if (fromCode === toCode) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Kho xuất (fromWarehouseCode) và kho nhận (toWarehouseCode) không được trùng nhau.',
      );
    }

    if (!Number.isInteger(quantity) || quantity <= 0) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Số lượng chuyển kho (quantity) phải lớn hơn 0.',
      );
    }

    const txOutcome = await this.db.transaction(async (tx) => {
      const whRes = await tx.query<WarehouseRow>(
        `SELECT * FROM warehouses
         WHERE UPPER(code) = ANY($1::text[])
         ORDER BY id ASC`,
        [[fromCode, toCode]],
      );
      const fromWh = whRes.rows.find((w) => w.code.toUpperCase() === fromCode);
      const toWh = whRes.rows.find((w) => w.code.toUpperCase() === toCode);

      if (!fromWh) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy kho xuất "${input.fromWarehouseCode}".`,
        );
      }
      if (!toWh) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy kho nhận "${input.toWarehouseCode}".`,
        );
      }
      if (!fromWh.is_active) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          `Kho xuất "${fromWh.code}" hiện đang tạm ngưng hoạt động.`,
        );
      }
      if (!toWh.is_active) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          `Kho nhận "${toWh.code}" hiện đang tạm ngưng hoạt động.`,
        );
      }

      const skuMeta = await this.resolveSkuForMutation(tx, input.sku);

      // Lock both warehouse rows in deterministic warehouse_id ASC order to guarantee zero deadlocks
      const lockedRes = await tx.query<StockLevelRow>(
        `SELECT * FROM stock_levels
         WHERE sku_id = $1 AND warehouse_id = ANY($2::uuid[])
         ORDER BY warehouse_id ASC
         FOR UPDATE`,
        [skuMeta.skuId, [fromWh.id, toWh.id].sort()],
      );

      const fromRow = lockedRes.rows.find((r) => r.warehouse_id === fromWh.id) ?? null;
      const toRow = lockedRes.rows.find((r) => r.warehouse_id === toWh.id) ?? null;

      const fromAvailBefore = fromRow ? Number(fromRow.available_qty) : 0;
      if (!fromRow || fromAvailBefore < quantity) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.INSUFFICIENT_STOCK,
          `Tồn kho khả dụng tại ${fromWh.code} (${fromAvailBefore}) không đủ để chuyển ${quantity} sản phẩm.`,
          {
            skuId: skuMeta.skuId,
            fromWarehouseCode: fromWh.code,
            requestedQty: quantity,
            availableQty: fromAvailBefore,
          },
        );
      }

      const toAvailBefore = toRow ? Number(toRow.available_qty) : 0;
      const fromBefore = this.buildStockLevelExtendedDto({
        skuId: skuMeta.skuId,
        skuCode: fromRow.sku_code ?? skuMeta.skuCode,
        productId: fromRow.product_id,
        warehouse: fromWh,
        availableQty: fromAvailBefore,
        reservedQty: Number(fromRow.reserved_qty),
        committedQty: Number(fromRow.committed_qty),
        damagedQty: Number(fromRow.damaged_qty ?? 0),
        safetyThreshold: Number(fromRow.safety_threshold),
        updatedAt: toIso(fromRow.updated_at),
      });

      const toBefore = this.buildStockLevelExtendedDto({
        skuId: skuMeta.skuId,
        skuCode: toRow?.sku_code ?? fromRow.sku_code ?? skuMeta.skuCode,
        productId: toRow?.product_id ?? fromRow.product_id,
        warehouse: toWh,
        availableQty: toAvailBefore,
        reservedQty: toRow ? Number(toRow.reserved_qty) : 0,
        committedQty: toRow ? Number(toRow.committed_qty) : 0,
        damagedQty: toRow ? Number(toRow.damaged_qty ?? 0) : 0,
        safetyThreshold: toRow ? Number(toRow.safety_threshold) : Number(fromRow.safety_threshold),
        updatedAt: toRow ? toIso(toRow.updated_at) : new Date().toISOString(),
      });

      // Debit source warehouse
      const debited = await tx.query<StockLevelRow>(
        `UPDATE stock_levels
         SET available_qty = available_qty - $1,
             version = version + 1,
             updated_at = NOW()
         WHERE sku_id = $2 AND warehouse_id = $3 AND available_qty >= $1
         RETURNING *`,
        [quantity, skuMeta.skuId, fromWh.id],
      );
      if (debited.rows.length === 0) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.INSUFFICIENT_STOCK,
          `Không thể trừ tồn kho tại ${fromWh.code} do biến động đồng thời.`,
        );
      }

      // Credit destination warehouse (upsert if missing)
      const credited = await tx.query<StockLevelRow>(
        `INSERT INTO stock_levels (
          sku_id, warehouse_id, product_id, sku_code,
          available_qty, reserved_qty, committed_qty, damaged_qty,
          safety_threshold, version, updated_at
        ) VALUES ($1, $2, $3, $4, $5, 0, 0, 0, $6, 1, NOW())
        ON CONFLICT (sku_id, warehouse_id) DO UPDATE SET
          available_qty = stock_levels.available_qty + EXCLUDED.available_qty,
          sku_code = COALESCE(stock_levels.sku_code, EXCLUDED.sku_code),
          version = stock_levels.version + 1,
          updated_at = NOW()
        RETURNING *`,
        [
          skuMeta.skuId,
          toWh.id,
          fromRow.product_id,
          fromRow.sku_code ?? skuMeta.skuCode,
          quantity,
          Number(fromRow.safety_threshold),
        ],
      );

      const fromUpdated = debited.rows[0];
      const toUpdated = credited.rows[0];

      const fromAfter = this.buildStockLevelExtendedDto({
        skuId: fromUpdated.sku_id,
        skuCode: fromUpdated.sku_code ?? skuMeta.skuCode,
        productId: fromUpdated.product_id,
        warehouse: fromWh,
        availableQty: Number(fromUpdated.available_qty),
        reservedQty: Number(fromUpdated.reserved_qty),
        committedQty: Number(fromUpdated.committed_qty),
        damagedQty: Number(fromUpdated.damaged_qty ?? 0),
        safetyThreshold: Number(fromUpdated.safety_threshold),
        updatedAt: toIso(fromUpdated.updated_at),
      });

      const toAfter = this.buildStockLevelExtendedDto({
        skuId: toUpdated.sku_id,
        skuCode: toUpdated.sku_code ?? skuMeta.skuCode,
        productId: toUpdated.product_id,
        warehouse: toWh,
        availableQty: Number(toUpdated.available_qty),
        reservedQty: Number(toUpdated.reserved_qty),
        committedQty: Number(toUpdated.committed_qty),
        damagedQty: Number(toUpdated.damaged_qty ?? 0),
        safetyThreshold: Number(toUpdated.safety_threshold),
        updatedAt: toIso(toUpdated.updated_at),
      });

      const transferRef = generateInventoryRef('TRF');
      const customNote = input.note?.trim();
      const outNote = customNote
        ? `Xuất chuyển kho ${fromWh.code} → ${toWh.code} (-${quantity}): ${customNote}`
        : `Xuất chuyển kho nội bộ ${fromWh.code} → ${toWh.code} (-${quantity})`;
      const inNote = customNote
        ? `Nhập chuyển kho ${fromWh.code} → ${toWh.code} (+${quantity}): ${customNote}`
        : `Nhập chuyển kho nội bộ ${fromWh.code} → ${toWh.code} (+${quantity})`;

      const outId = crypto.randomUUID();
      const inId = crypto.randomUUID();

      // Synchronize sku_valuations & FIFO cost lots between source & destination warehouses
      const valsRes = await tx.query<SkuValuationRow>(
        `SELECT * FROM sku_valuations
         WHERE sku_id = $1 AND warehouse_id = ANY($2::uuid[])
         ORDER BY warehouse_id ASC
         FOR UPDATE`,
        [skuMeta.skuId, [fromWh.id, toWh.id].sort()],
      );
      const fromVal = valsRes.rows.find((v) => v.warehouse_id === fromWh.id) ?? null;
      const toVal = valsRes.rows.find((v) => v.warehouse_id === toWh.id) ?? null;

      const transferUnitCost = fromVal ? Math.max(0, Number(fromVal.weighted_avg_cost_vnd)) : 0;
      const transferValueVnd = quantity * transferUnitCost;
      const fromOnHandBefore = fromVal
        ? Number(fromVal.on_hand_qty)
        : fromBefore.availableQty + fromBefore.reservedQty + fromBefore.committedQty;
      const fromTotalBefore = fromVal
        ? Number(fromVal.total_inventory_value_vnd)
        : fromOnHandBefore * transferUnitCost;
      const fromOnHandAfter = Math.max(0, fromOnHandBefore - quantity);
      const fromTotalAfter = Math.max(0, fromTotalBefore - transferValueVnd);
      const fromWacAfter =
        fromOnHandAfter > 0 ? Math.round(fromTotalAfter / fromOnHandAfter) : transferUnitCost;

      const toOnHandBefore = toVal
        ? Number(toVal.on_hand_qty)
        : toBefore.availableQty + toBefore.reservedQty + toBefore.committedQty;
      const toWacBefore = toVal ? Number(toVal.weighted_avg_cost_vnd) : 0;
      const toTotalBefore = toVal
        ? Number(toVal.total_inventory_value_vnd)
        : toOnHandBefore * toWacBefore;
      const toWacCalc = computeMovingWacInbound({
        onHandOld: toOnHandBefore,
        wacOld: toWacBefore,
        totalValueOld: toTotalBefore,
        inboundQty: quantity,
        effectiveUnitCostVnd: transferUnitCost,
      });

      if (fromVal || toVal || transferUnitCost > 0) {
        await tx.query(
          `INSERT INTO sku_valuations (
            sku_id, warehouse_id, on_hand_qty, weighted_avg_cost_vnd,
            total_inventory_value_vnd, updated_at
          ) VALUES ($1, $2, $3, $4, $5, NOW())
          ON CONFLICT (sku_id, warehouse_id) DO UPDATE SET
            on_hand_qty = EXCLUDED.on_hand_qty,
            weighted_avg_cost_vnd = EXCLUDED.weighted_avg_cost_vnd,
            total_inventory_value_vnd = EXCLUDED.total_inventory_value_vnd,
            updated_at = NOW()`,
          [skuMeta.skuId, fromWh.id, fromOnHandAfter, fromWacAfter, fromTotalAfter],
        );

        await tx.query(
          `INSERT INTO sku_valuations (
            sku_id, warehouse_id, on_hand_qty, weighted_avg_cost_vnd,
            total_inventory_value_vnd, first_inbound_at, last_inbound_at, updated_at
          ) VALUES ($1, $2, $3, $4, $5, NOW(), NOW(), NOW())
          ON CONFLICT (sku_id, warehouse_id) DO UPDATE SET
            on_hand_qty = EXCLUDED.on_hand_qty,
            weighted_avg_cost_vnd = EXCLUDED.weighted_avg_cost_vnd,
            total_inventory_value_vnd = EXCLUDED.total_inventory_value_vnd,
            first_inbound_at = COALESCE(sku_valuations.first_inbound_at, EXCLUDED.first_inbound_at),
            last_inbound_at = NOW(),
            updated_at = NOW()`,
          [
            skuMeta.skuId,
            toWh.id,
            toWacCalc.newOnHandQty,
            toWacCalc.newWeightedAvgCostVnd,
            toWacCalc.newTotalValueVnd,
          ],
        );
      }

      // Move FIFO cost lots from source to destination preserving original received_at & batch_code
      const srcLotsRes = await tx.query<InventoryCostLotRow>(
        `SELECT * FROM inventory_cost_lots
         WHERE sku_id = $1 AND warehouse_id = $2 AND remaining_qty > 0
         ORDER BY received_at ASC, created_at ASC, lot_id ASC
         FOR UPDATE`,
        [skuMeta.skuId, fromWh.id],
      );
      let remainingTransfer = quantity;
      let transferredBatchCode: string | null = null;
      for (const lot of srcLotsRes.rows) {
        if (remainingTransfer <= 0) break;
        const moveQty = Math.min(remainingTransfer, Number(lot.remaining_qty));
        if (moveQty <= 0) continue;
        await tx.query(
          `UPDATE inventory_cost_lots
           SET remaining_qty = remaining_qty - $1
           WHERE lot_id = $2 AND remaining_qty >= $1`,
          [moveQty, lot.lot_id],
        );
        await tx.query(
          `INSERT INTO inventory_cost_lots (
            lot_id, sku_id, warehouse_id, grn_item_id, supplier_id,
            batch_code, received_at, initial_qty, remaining_qty,
            landed_unit_cost_vnd, created_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, $9, NOW())`,
          [
            crypto.randomUUID(),
            skuMeta.skuId,
            toWh.id,
            lot.grn_item_id,
            lot.supplier_id,
            lot.batch_code,
            toIso(lot.received_at),
            moveQty,
            Number(lot.landed_unit_cost_vnd),
          ],
        );
        if (!transferredBatchCode) {
          transferredBatchCode = lot.batch_code;
        }
        remainingTransfer -= moveQty;
      }

      const outInsert = await tx.query<{ created_at: Date | string }>(
        `INSERT INTO inventory_ledger (
          id, sku_id, warehouse_id,
          delta_available, delta_reserved, delta_committed, delta_damaged, delta_in_transit,
          balance_available_after, before_qty, after_qty,
          unit_cost_vnd, total_value_vnd, wac_after_vnd, batch_code,
          reason, reason_code, reference_type, reference_id, transfer_ref, actor_id, actor_email, note, created_at
        ) VALUES (
          $1, $2, $3,
          $4, 0, 0, 0, 0,
          $5, $6, $7,
          $13, $14, $15, $16,
          $8, 'INTERNAL_TRANSFER', 'TRANSFER', $9, $9, $10, $11, $12, NOW()
        )
        RETURNING created_at`,
        [
          outId,
          skuMeta.skuId,
          fromWh.id,
          -quantity,
          fromAfter.availableQty,
          fromBefore.availableQty,
          fromAfter.availableQty,
          InventoryLedgerReason.TRANSFER_OUT,
          transferRef,
          input.actorId ?? null,
          input.actorEmail ?? null,
          outNote,
          transferUnitCost,
          -transferValueVnd,
          fromWacAfter,
          transferredBatchCode ?? transferRef,
        ],
      );

      const inInsert = await tx.query<{ created_at: Date | string }>(
        `INSERT INTO inventory_ledger (
          id, sku_id, warehouse_id,
          delta_available, delta_reserved, delta_committed, delta_damaged, delta_in_transit,
          balance_available_after, before_qty, after_qty,
          unit_cost_vnd, total_value_vnd, wac_after_vnd, batch_code,
          reason, reason_code, reference_type, reference_id, transfer_ref, actor_id, actor_email, note, created_at
        ) VALUES (
          $1, $2, $3,
          $4, 0, 0, 0, 0,
          $5, $6, $7,
          $13, $14, $15, $16,
          $8, 'INTERNAL_TRANSFER', 'TRANSFER', $9, $9, $10, $11, $12, NOW()
        )
        RETURNING created_at`,
        [
          inId,
          skuMeta.skuId,
          toWh.id,
          quantity,
          toAfter.availableQty,
          toBefore.availableQty,
          toAfter.availableQty,
          InventoryLedgerReason.TRANSFER_IN,
          transferRef,
          input.actorId ?? null,
          input.actorEmail ?? null,
          inNote,
          transferUnitCost,
          transferValueVnd,
          toWacCalc.newWeightedAvgCostVnd,
          transferredBatchCode ?? transferRef,
        ],
      );

      const outEntry: LedgerAdminViewDto = {
        id: outId,
        skuId: skuMeta.skuId,
        ...(fromAfter.skuCode ? { skuCode: fromAfter.skuCode } : {}),
        warehouseId: fromWh.id,
        warehouseCode: fromWh.code,
        deltaAvailable: -quantity,
        deltaReserved: 0,
        deltaCommitted: 0,
        deltaDamaged: 0,
        deltaQty: -quantity,
        balanceAvailable: fromAfter.availableQty,
        balanceAvailableAfter: fromAfter.availableQty,
        beforeQty: fromBefore.availableQty,
        afterQty: fromAfter.availableQty,
        reason: InventoryLedgerReason.TRANSFER_OUT,
        movementType: InventoryLedgerReason.TRANSFER_OUT,
        reasonCode: 'INTERNAL_TRANSFER',
        referenceId: transferRef,
        transferRef,
        actorId: input.actorId ?? null,
        actorEmail: input.actorEmail ?? null,
        note: outNote,
        createdAt: toIso(outInsert.rows[0]?.created_at ?? new Date()),
      };

      const inEntry: LedgerAdminViewDto = {
        id: inId,
        skuId: skuMeta.skuId,
        ...(toAfter.skuCode ? { skuCode: toAfter.skuCode } : {}),
        warehouseId: toWh.id,
        warehouseCode: toWh.code,
        deltaAvailable: quantity,
        deltaReserved: 0,
        deltaCommitted: 0,
        deltaDamaged: 0,
        deltaQty: quantity,
        balanceAvailable: toAfter.availableQty,
        balanceAvailableAfter: toAfter.availableQty,
        beforeQty: toBefore.availableQty,
        afterQty: toAfter.availableQty,
        reason: InventoryLedgerReason.TRANSFER_IN,
        movementType: InventoryLedgerReason.TRANSFER_IN,
        reasonCode: 'INTERNAL_TRANSFER',
        referenceId: transferRef,
        transferRef,
        actorId: input.actorId ?? null,
        actorEmail: input.actorEmail ?? null,
        note: inNote,
        createdAt: toIso(inInsert.rows[0]?.created_at ?? new Date()),
      };

      return {
        skuId: skuMeta.skuId,
        result: {
          transferRef,
          referenceCode: transferRef,
          fromBefore,
          fromAfter,
          toBefore,
          toAfter,
          ledgerEntries: [outEntry, inEntry] as [LedgerAdminViewDto, LedgerAdminViewDto],
        } satisfies InventoryTransferResult,
      };
    });

    await this.resyncRedisCountersFromDb([txOutcome.skuId]);
    return txOutcome.result;
  }

  async createWarehouse(input: CreateWarehouseInput): Promise<WarehouseAdminViewDto> {
    const code = input.code.trim().toUpperCase();
    if (!/^[A-Z0-9_-]{2,32}$/.test(code)) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Mã kho (code) chỉ gồm chữ cái in hoa, chữ số, dấu gạch dưới hoặc gạch ngang (2–32 ký tự).',
      );
    }

    const existing = await this.db.query<{ id: string }>(
      'SELECT id FROM warehouses WHERE UPPER(code) = $1 LIMIT 1',
      [code],
    );
    if (existing.rows.length > 0) {
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Mã kho "${code}" đã tồn tại trong hệ thống.`,
      );
    }

    const warehouseId = crypto.randomUUID();
    const warehouseType: WarehouseTypeValue =
      input.warehouseType ??
      (code.includes('CENTRAL') ? WarehouseType.CENTRAL : WarehouseType.SHOWROOM);
    const city = input.city.trim();
    const provinceCode = (input.provinceCode?.trim() || inferProvinceCode(city, code)).toUpperCase();
    const isActive = input.isActive ?? true;
    const priority = input.priority ?? 10;
    const supports2hDelivery = input.supports2hDelivery ?? warehouseType === WarehouseType.SHOWROOM;

    const inserted = await this.db.query<WarehouseRow>(
      `INSERT INTO warehouses (
        id, code, name, type, province_code, city, address,
        supports_2h_delivery, priority, is_active, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW(), NOW())
      RETURNING *`,
      [
        warehouseId,
        code,
        input.name.trim(),
        warehouseType,
        provinceCode,
        city,
        input.address?.trim() || null,
        supports2hDelivery,
        priority,
        isActive,
      ],
    );

    return this.mapWarehouseRow(inserted.rows[0], 0, 0, 0);
  }

  async updateWarehouse(
    codeOrId: string,
    input: UpdateWarehouseInput,
  ): Promise<{ before: WarehouseAdminViewDto; after: WarehouseAdminViewDto }> {
    const trimmed = codeOrId.trim();
    const isUuid = UUID_REGEX.test(trimmed);
    const normalized = isUuid ? trimmed : normalizeWarehouseCode(trimmed);

    const existingRes = await this.db.query<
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
       WHERE ${isUuid ? 'w.id = $1' : 'UPPER(w.code) = $1'}
       GROUP BY w.id
       LIMIT 1`,
      [normalized],
    );

    if (existingRes.rows.length === 0) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy kho "${codeOrId}".`,
      );
    }

    const row = existingRes.rows[0];
    const before = this.mapWarehouseRow(
      row,
      Number(row.total_available),
      Number(row.total_reserved),
      Number(row.total_committed),
    );

    const nextName = input.name !== undefined ? input.name.trim() : row.name;
    const nextCity = input.city !== undefined ? input.city.trim() : row.city;
    const nextAddress =
      input.address !== undefined ? (input.address === null ? null : input.address.trim() || null) : row.address;
    const nextType = input.warehouseType ?? row.type;
    const nextProvinceCode =
      input.provinceCode !== undefined
        ? input.provinceCode.trim().toUpperCase()
        : input.city !== undefined
          ? inferProvinceCode(nextCity, row.code)
          : row.province_code;
    const nextSupports2h =
      input.supports2hDelivery !== undefined ? input.supports2hDelivery : Boolean(row.supports_2h_delivery);
    const nextPriority = input.priority !== undefined ? input.priority : Number(row.priority);
    const nextIsActive = input.isActive !== undefined ? input.isActive : Boolean(row.is_active);

    const updatedRes = await this.db.query<WarehouseRow>(
      `UPDATE warehouses
       SET name = $1,
           type = $2,
           province_code = $3,
           city = $4,
           address = $5,
           supports_2h_delivery = $6,
           priority = $7,
           is_active = $8,
           updated_at = NOW()
       WHERE id = $9
       RETURNING *`,
      [
        nextName,
        nextType,
        nextProvinceCode,
        nextCity,
        nextAddress,
        nextSupports2h,
        nextPriority,
        nextIsActive,
        row.id,
      ],
    );

    const after = this.mapWarehouseRow(
      updatedRes.rows[0],
      before.totalAvailableQty,
      before.totalReservedQty,
      before.totalCommittedQty,
    );

    return { before, after };
  }

  async updateSafetyThreshold(
    input: UpdateSafetyThresholdInput,
  ): Promise<UpdateSafetyThresholdResult> {
    const threshold = Math.trunc(input.safetyThreshold);
    if (!Number.isInteger(threshold) || threshold < 0) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Ngưỡng cảnh báo tồn kho (safetyThreshold) phải là số nguyên >= 0.',
      );
    }

    return this.db.transaction(async (tx) => {
      const skuMeta = await this.resolveSkuForMutation(tx, input.sku);

      let targetWarehouse: WarehouseRow | null = null;
      if (input.warehouseCode && input.warehouseCode.trim()) {
        const whCode = normalizeWarehouseCode(input.warehouseCode);
        const whRes = await tx.query<WarehouseRow>(
          'SELECT * FROM warehouses WHERE UPPER(code) = $1 LIMIT 1',
          [whCode],
        );
        if (whRes.rows.length === 0) {
          throw new ApiDomainException(
            HttpStatus.NOT_FOUND,
            ErrorCode.NOT_FOUND,
            `Không tìm thấy kho "${input.warehouseCode}".`,
          );
        }
        targetWarehouse = whRes.rows[0];
      }

      const params: unknown[] = [skuMeta.skuId];
      let whFilter = '';
      if (targetWarehouse) {
        params.push(targetWarehouse.id);
        whFilter = `AND sl.warehouse_id = $${params.length}`;
      }

      const existingRes = await tx.query<StockLevelJoinedRow>(
        `SELECT sl.*,
                w.code AS warehouse_code,
                w.name AS warehouse_name,
                w.type AS warehouse_type,
                w.priority AS warehouse_priority
         FROM stock_levels sl
         INNER JOIN warehouses w ON w.id = sl.warehouse_id
         WHERE sl.sku_id = $1 ${whFilter}
         ORDER BY w.priority ASC, w.code ASC
         FOR UPDATE OF sl`,
        params,
      );

      if (existingRes.rows.length === 0) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          targetWarehouse
            ? `Không tìm thấy tồn kho cho SKU "${input.sku}" tại kho ${targetWarehouse.code}.`
            : `Không tìm thấy tồn kho cho SKU "${input.sku}".`,
        );
      }

      const beforeRows = existingRes.rows.map((row) => this.mapJoinedStockRow(row));

      const updateParams: unknown[] = [threshold, skuMeta.skuId];
      let updateWhClause = '';
      if (targetWarehouse) {
        updateParams.push(targetWarehouse.id);
        updateWhClause = 'AND warehouse_id = $3';
      }

      await tx.query(
        `UPDATE stock_levels
         SET safety_threshold = $1,
             version = version + 1,
             updated_at = NOW()
         WHERE sku_id = $2 ${updateWhClause}`,
        updateParams,
      );

      const reloadedRes = await tx.query<StockLevelJoinedRow>(
        `SELECT sl.*,
                w.code AS warehouse_code,
                w.name AS warehouse_name,
                w.type AS warehouse_type,
                w.priority AS warehouse_priority
         FROM stock_levels sl
         INNER JOIN warehouses w ON w.id = sl.warehouse_id
         WHERE sl.sku_id = $1 ${whFilter}
         ORDER BY w.priority ASC, w.code ASC`,
        params,
      );
      const afterRows = reloadedRes.rows.map((row) => this.mapJoinedStockRow(row));

      if (targetWarehouse || afterRows.length === 1) {
        return {
          before: beforeRows[0],
          after: afterRows[0],
          updatedRows: afterRows,
        };
      }

      return {
        before: {
          skuId: skuMeta.skuId,
          ...(beforeRows[0]?.skuCode ? { skuCode: beforeRows[0].skuCode } : {}),
          safetyThreshold: beforeRows[0]?.safetyThreshold ?? 3,
          warehouses: beforeRows,
        },
        after: {
          skuId: skuMeta.skuId,
          ...(afterRows[0]?.skuCode ? { skuCode: afterRows[0].skuCode } : {}),
          safetyThreshold: threshold,
          warehouses: afterRows,
        },
        updatedRows: afterRows,
      };
    });
  }

  async listAdminWarehouses(): Promise<WarehouseAdminViewDto[]> {
    const res = await this.db.query<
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

    return res.rows.map((row) => ({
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
      totalAvailableQty: Number(row.total_available),
      totalReservedQty: Number(row.total_reserved),
      totalCommittedQty: Number(row.total_committed),
    }));
  }

  async listAdminStockLevels(query: {
    warehouseCode?: string;
    lowStockOnly?: boolean;
    outOfStockOnly?: boolean;
    q?: string;
    limit?: number;
  }): Promise<StockLevelAdminExtendedDto[]> {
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

    const limit = Math.min(Math.max(Number(query.limit ?? 250) || 250, 1), 500);
    params.push(limit);

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const res = await this.db.query<StockLevelJoinedRow>(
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

    return res.rows.map((row) => {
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
    });
  }

  async rmaRestock(
    input: RmaRestockInput,
    correlationId: string = crypto.randomUUID(),
    traceparent?: string,
    externalTx?: AtelierDbExecutor,
  ): Promise<RmaRestockResult> {
    if (!UUID_REGEX.test(input.skuId)) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'skuId phải là UUID hợp lệ.',
      );
    }

    const txResult = await this.runWithTx(externalTx, async (tx) => {
      // Resolve target warehouse (explicit warehouseId > warehouseCode > HN_ATELIER > highest priority active)
      let wh: WarehouseRow | null = null;
      if (input.warehouseId && UUID_REGEX.test(input.warehouseId.trim())) {
        const byId = await tx.query<WarehouseRow>(
          'SELECT * FROM warehouses WHERE id = $1 LIMIT 1',
          [input.warehouseId.trim()],
        );
        wh = byId.rows[0] ?? null;
      }
      if (!wh) {
        const requestedCode = normalizeWarehouseCode(input.warehouseCode?.trim() || 'HN_ATELIER');
        const whRes = await tx.query<WarehouseRow>(
          'SELECT * FROM warehouses WHERE UPPER(code) = $1 OR is_active = TRUE ORDER BY CASE WHEN UPPER(code) = $1 THEN 0 ELSE 1 END, priority ASC LIMIT 1',
          [requestedCode],
        );
        wh = whRes.rows[0] ?? null;
      }
      if (!wh) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          'Không tìm thấy kho hợp lệ để hoàn nhập RMA.',
        );
      }

      // Idempotency guard when rmaId is provided (prevents double-restock across HTTP + MQ rma.qc_completed,
      // while distinguishing multiple lines of the same SKU within one RMA via orderItemId / lineIndex / referenceId suffix)
      if (input.rmaId && input.rmaId.trim()) {
        const lineQualifier =
          (input.orderItemId && input.orderItemId.trim()) ||
          (typeof input.lineIndex === 'number' && Number.isFinite(input.lineIndex)
            ? `line:${input.lineIndex}`
            : null) ||
          (input.referenceId && input.referenceId.includes(':')
            ? input.referenceId.trim()
            : null);
        const rmaKey = lineQualifier
          ? `rma:${input.rmaId.trim()}:${lineQualifier}:${input.skuId}:${input.restockable ? 'restock' : 'shrinkage'}`
          : `rma:${input.rmaId.trim()}:${input.skuId}:${input.restockable ? 'restock' : 'shrinkage'}`;
        const claimed = await tryClaimProcessedEvent(tx, 'inventory.rma-restock', rmaKey);
        if (!claimed) {
          const curStock = await tx.query<StockLevelRow>(
            'SELECT * FROM stock_levels WHERE sku_id = $1 AND warehouse_id = $2 LIMIT 1',
            [input.skuId, wh.id],
          );
          const curVal = await tx.query<SkuValuationRow>(
            'SELECT * FROM sku_valuations WHERE sku_id = $1 AND warehouse_id = $2 LIMIT 1',
            [input.skuId, wh.id],
          );
          const curWac = Number(curVal.rows[0]?.weighted_avg_cost_vnd ?? input.unitCostSnapshotVnd ?? 0);
          return {
            idempotentReplay: true,
            skuId: input.skuId,
            productId: curStock.rows[0]?.product_id ?? input.skuId,
            skuCode: curStock.rows[0]?.sku_code ?? input.skuId.slice(0, 12).toUpperCase(),
            warehouseId: wh.id,
            warehouseCode: wh.code,
            qty: input.qty,
            restockable: input.restockable,
            availableQty: Number(curStock.rows[0]?.available_qty ?? 0),
            damagedQty: Number(curStock.rows[0]?.damaged_qty ?? 0),
            unitCostVnd: input.unitCostSnapshotVnd ?? curWac,
            totalValueVnd: input.qty * (input.unitCostSnapshotVnd ?? curWac),
            wacAfterVnd: curWac,
            batchCode: input.supplierBatchCode ?? null,
          };
        }
      }

      const existing = await tx.query<StockLevelRow>(
        'SELECT * FROM stock_levels WHERE sku_id = $1 AND warehouse_id = $2 FOR UPDATE',
        [input.skuId, wh.id],
      );
      const anySku =
        existing.rows[0] ??
        (
          await tx.query<StockLevelRow>(
            'SELECT * FROM stock_levels WHERE sku_id = $1 LIMIT 1',
            [input.skuId],
          )
        ).rows[0];

      const prevAvailable = existing.rows[0] ? Number(existing.rows[0].available_qty) : 0;
      const prevReserved = existing.rows[0] ? Number(existing.rows[0].reserved_qty) : 0;
      const prevCommitted = existing.rows[0] ? Number(existing.rows[0].committed_qty) : 0;
      const prevOnHand = prevAvailable + prevReserved + prevCommitted;

      const valRes = await tx.query<SkuValuationRow>(
        `SELECT * FROM sku_valuations
         WHERE sku_id = $1 AND warehouse_id = $2
         FOR UPDATE`,
        [input.skuId, wh.id],
      );
      const valRow = valRes.rows[0] ?? null;
      const onHandOld = valRow ? Number(valRow.on_hand_qty) : prevOnHand;
      const wacOld = valRow ? Math.max(0, Number(valRow.weighted_avg_cost_vnd)) : 0;
      const totalValueOld = valRow
        ? Math.max(0, Number(valRow.total_inventory_value_vnd))
        : onHandOld * wacOld;

      const unitCostVnd =
        input.unitCostSnapshotVnd !== undefined && input.unitCostSnapshotVnd !== null
          ? Math.max(0, Math.round(input.unitCostSnapshotVnd))
          : wacOld;

      const productId = anySku?.product_id ?? input.skuId;
      const skuCode = anySku?.sku_code ?? null;
      const addAvailable = input.restockable ? input.qty : 0;
      const addDamaged = input.restockable ? 0 : input.qty;

      const updated = await tx.query<{ available_qty: number; damaged_qty: number }>(
        `INSERT INTO stock_levels (
          sku_id, warehouse_id, product_id, sku_code,
          available_qty, reserved_qty, committed_qty, damaged_qty,
          safety_threshold, version, updated_at
        ) VALUES ($1, $2, $3, $4, $5, 0, 0, $6, 3, 1, NOW())
        ON CONFLICT (sku_id, warehouse_id) DO UPDATE SET
          available_qty = stock_levels.available_qty + EXCLUDED.available_qty,
          damaged_qty = stock_levels.damaged_qty + EXCLUDED.damaged_qty,
          version = stock_levels.version + 1,
          updated_at = NOW()
        RETURNING available_qty, damaged_qty`,
        [input.skuId, wh.id, productId, skuCode, addAvailable, addDamaged],
      );

      const newAvail = Number(updated.rows[0]?.available_qty ?? prevAvailable + addAvailable);
      const newDamaged = Number(updated.rows[0]?.damaged_qty ?? addDamaged);
      const batchCode =
        input.supplierBatchCode?.trim() ||
        `RMA-${(input.rmaId ?? input.referenceId ?? input.skuId).replace(/[^A-Z0-9-]/gi, '').slice(0, 24)}`.slice(
          0,
          64,
        );
      const referenceId = input.rmaId ?? input.referenceId ?? 'RMA_RESTOCK';

      let wacAfterVnd = wacOld;
      let ledgerTotalValueVnd = input.qty * unitCostVnd;

      if (input.restockable) {
        // Re-credit sku_valuations at exact original unit_cost_snapshot_vnd
        const wacCalc = computeMovingWacInbound({
          onHandOld,
          wacOld,
          totalValueOld,
          inboundQty: input.qty,
          effectiveUnitCostVnd: unitCostVnd,
        });
        wacAfterVnd = wacCalc.newWeightedAvgCostVnd;
        ledgerTotalValueVnd = wacCalc.inboundTotalValueVnd;

        await tx.query(
          `INSERT INTO sku_valuations (
            sku_id, warehouse_id, on_hand_qty, weighted_avg_cost_vnd,
            total_inventory_value_vnd, first_inbound_at, last_inbound_at, updated_at
          ) VALUES ($1, $2, $3, $4, $5, NOW(), NOW(), NOW())
          ON CONFLICT (sku_id, warehouse_id) DO UPDATE SET
            on_hand_qty = EXCLUDED.on_hand_qty,
            weighted_avg_cost_vnd = EXCLUDED.weighted_avg_cost_vnd,
            total_inventory_value_vnd = EXCLUDED.total_inventory_value_vnd,
            first_inbound_at = COALESCE(sku_valuations.first_inbound_at, EXCLUDED.first_inbound_at),
            last_inbound_at = NOW(),
            updated_at = NOW()`,
          [
            input.skuId,
            wh.id,
            wacCalc.newOnHandQty,
            wacCalc.newWeightedAvgCostVnd,
            wacCalc.newTotalValueVnd,
          ],
        );

        // Restore original FIFO lot if it has room (preserving original aging), else create restored lot
        const matchingLotRes = await tx.query<InventoryCostLotRow>(
          `SELECT * FROM inventory_cost_lots
           WHERE sku_id = $1 AND warehouse_id = $2 AND batch_code = $3
           ORDER BY received_at DESC
           LIMIT 1
           FOR UPDATE`,
          [input.skuId, wh.id, batchCode],
        );
        const matchingLot = matchingLotRes.rows[0] ?? null;
        if (
          matchingLot &&
          Number(matchingLot.remaining_qty) + input.qty <= Number(matchingLot.initial_qty)
        ) {
          await tx.query(
            `UPDATE inventory_cost_lots
             SET remaining_qty = remaining_qty + $1
             WHERE lot_id = $2`,
            [input.qty, matchingLot.lot_id],
          );
        } else {
          await tx.query(
            `INSERT INTO inventory_cost_lots (
              lot_id, sku_id, warehouse_id, grn_item_id, supplier_id,
              batch_code, received_at, initial_qty, remaining_qty,
              landed_unit_cost_vnd, created_at
            ) VALUES ($1, $2, $3, NULL, $4, $5, NOW(), $6, $6, $7, NOW())`,
            [
              crypto.randomUUID(),
              input.skuId,
              wh.id,
              matchingLot?.supplier_id ?? null,
              batchCode,
              input.qty,
              unitCostVnd,
            ],
          );
        }

        await tx.query(
          `INSERT INTO inventory_ledger (
            id, sku_id, warehouse_id,
            delta_available, delta_reserved, delta_committed, delta_damaged, delta_in_transit,
            balance_available_after, before_qty, after_qty,
            unit_cost_vnd, total_value_vnd, wac_after_vnd, batch_code,
            reason, reason_code, reference_type, reference_id, actor_id, note, created_at
          ) VALUES (
            $1, $2, $3,
            $4, 0, 0, 0, 0,
            $5, $6, $5,
            $7, $8, $9, $10,
            $11, $11, 'RMA', $12, $13, $14, NOW()
          )`,
          [
            crypto.randomUUID(),
            input.skuId,
            wh.id,
            input.qty,
            newAvail,
            prevAvailable,
            unitCostVnd,
            ledgerTotalValueVnd,
            wacAfterVnd,
            batchCode,
            InventoryLedgerReason.RMA_RESTOCK,
            referenceId,
            input.actorId ?? null,
            input.note ??
              `Hoàn nhập kho tái bán từ RMA (+${input.qty}) lô ${batchCode} tại ${wh.code} (đơn giá ${unitCostVnd}đ)`,
          ],
        );

        // Stage 8: Emit inventory.stock.replenished via Transactional Outbox on RMA restock
        if (input.qty > 0 && newAvail > 0) {
          const resolvedSkuCode = skuCode ?? input.skuId.slice(0, 12).toUpperCase();
          const sizeCode = extractSizeCodeFromSku(resolvedSkuCode);
          await insertOutboxEvent(tx, {
            aggregateType: 'rma_restock',
            aggregateId: referenceId,
            eventType: EVENT_NAMES.INVENTORY_STOCK_REPLENISHED,
            routingKey: EVENT_NAMES.INVENTORY_STOCK_REPLENISHED,
            correlationId,
            traceparent: traceparent ?? null,
            payload: {
              skuId: input.skuId,
              productId,
              skuCode: resolvedSkuCode,
              sizeCode,
              availableQty: newAvail,
              warehouseId: wh.id,
              warehouseCode: wh.code,
              source: 'RMA_RESTOCK',
              items: [
                {
                  skuId: input.skuId,
                  productId,
                  skuCode: resolvedSkuCode,
                  sizeCode,
                  receivedQty: input.qty,
                  availableQty: newAvail,
                },
              ],
              replenishedAt: new Date().toISOString(),
            },
          });
        }
      } else {
        // Non-restockable RMA return -> increment damaged_qty & record SHRINKAGE_WRITE_OFF loss
        await tx.query(
          `INSERT INTO inventory_ledger (
            id, sku_id, warehouse_id,
            delta_available, delta_reserved, delta_committed, delta_damaged, delta_in_transit,
            balance_available_after, before_qty, after_qty,
            unit_cost_vnd, total_value_vnd, wac_after_vnd, batch_code,
            reason, reason_code, reference_type, reference_id, actor_id, note, created_at
          ) VALUES (
            $1, $2, $3,
            0, 0, 0, $4, 0,
            $5, $6, $5,
            $7, $8, $9, $10,
            $11, $11, 'RMA_SHRINKAGE', $12, $13, $14, NOW()
          )`,
          [
            crypto.randomUUID(),
            input.skuId,
            wh.id,
            input.qty,
            newAvail,
            prevAvailable,
            unitCostVnd,
            ledgerTotalValueVnd,
            wacAfterVnd,
            batchCode,
            InventoryLedgerReason.SHRINKAGE_WRITE_OFF,
            referenceId,
            input.actorId ?? null,
            input.note ??
              `Ghi nhận hàng RMA lỗi/hỏng không tái bán (+${input.qty} damaged, tổn thất ${ledgerTotalValueVnd}đ) tại ${wh.code}`,
          ],
        );
      }

      return {
        idempotentReplay: false,
        skuId: input.skuId,
        productId,
        skuCode: skuCode ?? input.skuId.slice(0, 12).toUpperCase(),
        warehouseId: wh.id,
        warehouseCode: wh.code,
        qty: input.qty,
        restockable: input.restockable,
        availableQty: newAvail,
        damagedQty: newDamaged,
        unitCostVnd,
        totalValueVnd: ledgerTotalValueVnd,
        wacAfterVnd,
        batchCode,
      };
    });

    if (!externalTx && input.restockable && !txResult.idempotentReplay) {
      const synced = await this.resyncRedisCountersFromDb([input.skuId]);
      const totalAvail = synced.get(input.skuId) ?? txResult.availableQty;
      if (this.config.catalogServiceUrl) {
        void fetch(`${this.config.catalogServiceUrl}/v1/catalog/internal/stock-replenished`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-internal-secret': this.config.internalServiceSecret,
            'X-Correlation-Id': correlationId,
            traceparent: createChildTraceparent(traceparent),
          },
          body: JSON.stringify({
            skuIds: [input.skuId],
            productIds: [txResult.productId],
            items: [
              {
                skuId: input.skuId,
                skuCode: txResult.skuCode,
                productId: txResult.productId,
                availableQty: totalAvail,
              },
            ],
          }),
        }).catch(() => undefined);
      }

      // Stage 8: Non-blocking notify-review Back-in-Stock trigger on RMA restock
      if (this.config.notifyReviewServiceUrl && totalAvail > 0) {
        const sizeCode = extractSizeCodeFromSku(txResult.skuCode);
        void fetch(`${this.config.notifyReviewServiceUrl}/internal/notify/stock-replenished`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-internal-secret': this.config.internalServiceSecret,
            'X-Correlation-Id': correlationId,
            traceparent: createChildTraceparent(traceparent),
          },
          body: JSON.stringify({
            skuId: input.skuId,
            productId: txResult.productId,
            skuCode: txResult.skuCode,
            sizeCode,
            availableQty: totalAvail,
            warehouseId: txResult.warehouseId,
            warehouseCode: txResult.warehouseCode,
            source: 'RMA_RESTOCK',
            items: [
              {
                skuId: input.skuId,
                productId: txResult.productId,
                skuCode: txResult.skuCode,
                sizeCode,
                receivedQty: input.qty,
                availableQty: totalAvail,
              },
            ],
            replenishedAt: new Date().toISOString(),
          }),
        }).catch(() => undefined);
      }
    }

    return {
      skuId: txResult.skuId,
      warehouseId: txResult.warehouseId,
      warehouseCode: txResult.warehouseCode,
      qty: txResult.qty,
      restockable: txResult.restockable,
      availableQty: txResult.availableQty,
      damagedQty: txResult.damagedQty,
      unitCostVnd: txResult.unitCostVnd,
      totalValueVnd: txResult.totalValueVnd,
      wacAfterVnd: txResult.wacAfterVnd,
      batchCode: txResult.batchCode,
      idempotentReplay: txResult.idempotentReplay,
    };
  }

  /**
   * Idempotently inserts missing stock_levels across HN_ATELIER, HCM_SHOWROOM, CENTRAL_WH
   * for newly added catalog SKUs without ever overwriting existing rows.
   */
  async syncCatalogSkus(skus: SyncCatalogSkuItem[]): Promise<SyncCatalogSkusResult> {
    const insertedForRedis: Array<{ skuId: string; totalAvail: number }> = [];
    let insertedSkuCount = 0;
    let skippedExistingCount = 0;

    const totalDistinctSkus = await this.db.transaction(async (tx) => {
      const whRes = await tx.query<{ id: string; code: string }>(
        'SELECT id, code FROM warehouses WHERE is_active = TRUE ORDER BY priority ASC',
      );
      const whByCode = new Map<string, string>();
      for (const row of whRes.rows) {
        whByCode.set(row.code.toUpperCase(), row.id);
      }

      const hnId = whByCode.get('HN_ATELIER') ?? whRes.rows[0]?.id;
      const hcmId = whByCode.get('HCM_SHOWROOM') ?? hnId;
      const centralId = whByCode.get('CENTRAL_WH') ?? hnId;

      if (!hnId) {
        throw new ApiDomainException(
          HttpStatus.INTERNAL_SERVER_ERROR,
          ErrorCode.INTERNAL_ERROR,
          'Chưa có kho hoạt động để đồng bộ tồn kho SKU.',
        );
      }

      const seen = new Set<string>();
      for (const item of skus) {
        const skuId = item.skuId.trim();
        const productId = item.productId.trim();
        if (!UUID_REGEX.test(skuId) || !UUID_REGEX.test(productId) || seen.has(skuId)) {
          continue;
        }
        seen.add(skuId);

        const existing = await tx.query<{ cnt: string | number }>(
          'SELECT COUNT(*)::int AS cnt FROM stock_levels WHERE sku_id = $1',
          [skuId],
        );
        if (Number(existing.rows[0]?.cnt ?? 0) > 0) {
          skippedExistingCount += 1;
          continue;
        }

        const skuCode = item.skuCode?.trim() || skuId.slice(0, 12).toUpperCase();
        const isFlagshipLowM = FLAGSHIP_LOW_STOCK_M_CODES.has(skuCode.toUpperCase());

        let placements: Array<{ warehouseId: string; code: string; qty: number }>;
        let safetyThreshold: number;
        let totalAvail: number;

        if (isFlagshipLowM) {
          safetyThreshold = 10;
          totalAvail = 2;
          placements = [
            { warehouseId: hnId, code: 'HN_ATELIER', qty: 2 },
            ...(centralId && centralId !== hnId
              ? [{ warehouseId: centralId, code: 'CENTRAL_WH', qty: 0 }]
              : []),
          ];
        } else {
          const targetQty = Math.max(0, Math.floor(item.defaultQty ?? 18));
          safetyThreshold = 5;
          totalAvail = targetQty;
          const hnQty = Math.round(targetQty * 0.45);
          const hcmQty = hcmId && hcmId !== hnId ? Math.round(targetQty * 0.22) : 0;
          const centralQty = Math.max(0, targetQty - hnQty - hcmQty);

          placements = [{ warehouseId: hnId, code: 'HN_ATELIER', qty: hnQty }];
          if (hcmId && hcmId !== hnId) {
            placements.push({ warehouseId: hcmId, code: 'HCM_SHOWROOM', qty: hcmQty });
          }
          if (centralId && centralId !== hnId && centralId !== hcmId) {
            placements.push({ warehouseId: centralId, code: 'CENTRAL_WH', qty: centralQty });
          } else {
            placements[0].qty += centralQty;
          }
        }

        for (const p of placements) {
          await tx.query(
            `INSERT INTO stock_levels (
              sku_id, warehouse_id, product_id, sku_code,
              available_qty, reserved_qty, committed_qty, damaged_qty,
              safety_threshold, version, updated_at
            ) VALUES ($1, $2, $3, $4, $5, 0, 0, 0, $6, 1, NOW())
            ON CONFLICT (sku_id, warehouse_id) DO NOTHING`,
            [skuId, p.warehouseId, productId, skuCode, p.qty, safetyThreshold],
          );

          await tx.query(
            `INSERT INTO inventory_ledger (
              id, sku_id, warehouse_id, delta_available, delta_reserved, delta_committed,
              balance_available_after, reason, reference_id, note, created_at
            ) VALUES ($1, $2, $3, $4, 0, 0, $4, $5, $6, $7, NOW())`,
            [
              crypto.randomUUID(),
              skuId,
              p.warehouseId,
              p.qty,
              InventoryLedgerReason.INITIAL_SEED,
              'SYNC_CATALOG_SKUS',
              `Đồng bộ tồn kho danh mục ${skuCode} tại ${p.code}`,
            ],
          );
        }

        insertedSkuCount += 1;
        insertedForRedis.push({ skuId, totalAvail });
      }

      const distinctRes = await tx.query<{ cnt: string | number }>(
        'SELECT COUNT(DISTINCT sku_id)::int AS cnt FROM stock_levels',
      );
      return Number(distinctRes.rows[0]?.cnt ?? 0);
    });

    for (const entry of insertedForRedis) {
      await this.redis.setStockAvailable(entry.skuId, entry.totalAvail);
    }

    return {
      receivedCount: skus.length,
      insertedSkuCount,
      skippedExistingCount,
      totalDistinctSkus,
    };
  }

  async getOpsSummary(): Promise<InventoryOpsSummaryDto> {
    const [skuAggRes, activeResRes, aiPoRes] = await Promise.all([
      this.db.query<{
        total_skus: string | number;
        low_stock_count: string | number;
        out_of_stock_count: string | number;
        total_available_qty: string | number;
        total_reserved_qty: string | number;
        total_committed_qty: string | number;
        total_damaged_qty: string | number;
      }>(
        `WITH sku_totals AS (
           SELECT sku_id,
                  SUM(available_qty)::int AS avail,
                  SUM(reserved_qty)::int AS resv,
                  SUM(committed_qty)::int AS comm,
                  SUM(damaged_qty)::int AS dmg,
                  MAX(safety_threshold)::int AS threshold
           FROM stock_levels
           GROUP BY sku_id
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
      this.db.query<{ cnt: string | number }>(
        "SELECT COUNT(*)::int AS cnt FROM stock_reservations WHERE status = 'ACTIVE'",
      ),
      this.db.query<{ cnt: string | number }>(
        "SELECT COUNT(*)::int AS cnt FROM purchase_orders WHERE status = 'NHAP_AI'",
      ),
    ]);

    const agg = skuAggRes.rows[0];
    return {
      totalSkus: Number(agg?.total_skus ?? 0),
      lowStockCount: Number(agg?.low_stock_count ?? 0),
      outOfStockCount: Number(agg?.out_of_stock_count ?? 0),
      activeReservationsCount: Number(activeResRes.rows[0]?.cnt ?? 0),
      totalAvailableQty: Number(agg?.total_available_qty ?? 0),
      totalReservedQty: Number(agg?.total_reserved_qty ?? 0),
      totalCommittedQty: Number(agg?.total_committed_qty ?? 0),
      totalDamagedQty: Number(agg?.total_damaged_qty ?? 0),
      pendingAiDraftPosCount: Number(aiPoRes.rows[0]?.cnt ?? 0),
    };
  }

  async listAdminReservations(query: {
    status?: string;
    referenceId?: string;
    limit?: number;
  }): Promise<StockReservationAdminDto[]> {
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
    const res = await this.db.query<ReservationRow>(
      `SELECT * FROM stock_reservations
       ${whereClause}
       ORDER BY created_at DESC
       LIMIT $${params.length}`,
      params,
    );

    const out: StockReservationAdminDto[] = [];
    for (const row of res.rows) {
      const items = await this.loadReservationItems(row.id);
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

  async listAdminLedger(query: {
    sku?: string;
    skuId?: string;
    warehouseCode?: string;
    reason?: string;
    movementType?: string;
    referenceId?: string;
    page?: number;
    limit?: number;
  }): Promise<PaginatedLedgerResult> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    const rawSku = (query.sku ?? query.skuId)?.trim();
    if (rawSku) {
      if (UUID_REGEX.test(rawSku)) {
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

    const page = Math.max(1, Number.isFinite(Number(query.page)) && Number(query.page) > 0 ? Math.trunc(Number(query.page)) : 1);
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
    const countRes = await this.db.query<{ cnt: string | number }>(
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

    const res = await this.db.query<LedgerJoinedRow>(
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

  /**
   * Stage 5 Admin Stock Card (`GET /v1/inventory/stock-card/:skuId`):
   * Returns exact Opening Qty/Value, chronological movements, Closing Qty/Value,
   * and `balanced: true` verifying the Stock Equation:
   * `Opening + GRN_INBOUND + RMA_RESTOCK + TRANSFER_IN + ADJ_PLUS - OUTBOUND_SHIP - OUTBOUND_RTV - SHRINKAGE - TRANSFER_OUT - ADJ_MINUS === Closing`.
   */
  async getStockCard(
    skuIdOrCode: string,
    query: StockCardQuery = {},
  ): Promise<StockCardResponseDto> {
    const rawSku = skuIdOrCode.trim();
    let resolvedSkuId: string | null = null;
    let resolvedSkuCode: string | undefined;

    if (UUID_REGEX.test(rawSku)) {
      resolvedSkuId = rawSku;
      const metaRes = await this.db.query<{ sku_code: string | null }>(
        'SELECT sku_code FROM stock_levels WHERE sku_id = $1 AND sku_code IS NOT NULL LIMIT 1',
        [rawSku],
      );
      if (metaRes.rows[0]?.sku_code) {
        resolvedSkuCode = metaRes.rows[0].sku_code;
      }
    } else {
      const byCodeRes = await this.db.query<{ sku_id: string; sku_code: string | null }>(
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

    // Optional warehouse resolution (accepts warehouseId UUID or warehouseCode)
    let filterWarehouseId: string | null = null;
    let filterWarehouseCode: string | null = null;
    if (query.warehouseId && UUID_REGEX.test(query.warehouseId.trim())) {
      const whRes = await this.db.query<WarehouseRow>(
        'SELECT * FROM warehouses WHERE id = $1 LIMIT 1',
        [query.warehouseId.trim()],
      );
      if (whRes.rows.length > 0) {
        filterWarehouseId = whRes.rows[0].id;
        filterWarehouseCode = whRes.rows[0].code;
      }
    } else if (query.warehouseCode && query.warehouseCode.trim()) {
      const norm = normalizeWarehouseCode(query.warehouseCode);
      const whRes = await this.db.query<WarehouseRow>(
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

    const ledgerRes = await this.db.query<LedgerJoinedRow>(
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

    const stockAggRes = await this.db.query<{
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

    const valAggRes = await this.db.query<{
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

  /**
   * Stage 5 Admin Inventory Valuations & FIFO Lot Aging (`GET /v1/inventory/valuations`):
   * Returns Moving WAC, total value, stock buckets (available/reserved/committed/in_transit/damaged),
   * active FIFO lots, and aging buckets (`0-30`, `31-60`, `61-90`, `90+` days).
   */
  async getValuations(
    query: InventoryValuationsQuery = {},
  ): Promise<InventoryValuationsResponseDto> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (query.warehouseId && UUID_REGEX.test(query.warehouseId.trim())) {
      params.push(query.warehouseId.trim());
      conditions.push(`sl.warehouse_id = $${params.length}`);
    } else if (query.warehouseCode && query.warehouseCode.trim()) {
      params.push(normalizeWarehouseCode(query.warehouseCode));
      conditions.push(`UPPER(w.code) = $${params.length}`);
    }

    if (query.skuId && query.skuId.trim()) {
      const rawSku = query.skuId.trim();
      if (UUID_REGEX.test(rawSku)) {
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
    const rowsRes = await this.db.query<{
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
      const lotsRes = await this.db.query<InventoryCostLotRow>(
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

  async resyncSkuRedisCounters(skuIds: string[]): Promise<void> {
    if (skuIds.length === 0) {
      return;
    }
    await this.resyncRedisCountersFromDb(skuIds);
  }

  private async runWithTx<T>(
    externalTx: AtelierDbExecutor | undefined,
    fn: (tx: AtelierDbExecutor) => Promise<T>,
  ): Promise<T> {
    if (externalTx) {
      return fn(externalTx);
    }
    return this.db.transaction(fn);
  }

  private async readCurrentWac(
    tx: AtelierDbExecutor,
    skuId: string,
    warehouseId: string,
  ): Promise<number> {
    const res = await tx.query<{ weighted_avg_cost_vnd: number | string }>(
      `SELECT weighted_avg_cost_vnd
       FROM sku_valuations
       WHERE sku_id = $1 AND warehouse_id = $2
       LIMIT 1`,
      [skuId, warehouseId],
    );
    return Math.max(0, Number(res.rows[0]?.weighted_avg_cost_vnd ?? 0));
  }

  private async resolveSkuForMutation(
    tx: AtelierDbExecutor,
    rawSku: string,
  ): Promise<{ skuId: string; skuCode: string | null; productId: string; safetyThreshold: number }> {
    const trimmed = rawSku.trim();
    if (UUID_REGEX.test(trimmed)) {
      const existing = await tx.query<{
        sku_id: string;
        sku_code: string | null;
        product_id: string;
        safety_threshold: number;
      }>(
        'SELECT sku_id, sku_code, product_id, safety_threshold FROM stock_levels WHERE sku_id = $1 LIMIT 1',
        [trimmed],
      );
      if (existing.rows.length > 0) {
        return {
          skuId: existing.rows[0].sku_id,
          skuCode: existing.rows[0].sku_code,
          productId: existing.rows[0].product_id,
          safetyThreshold: Number(existing.rows[0].safety_threshold ?? 3),
        };
      }
      return {
        skuId: trimmed,
        skuCode: null,
        productId: trimmed,
        safetyThreshold: 3,
      };
    }

    const byCode = await tx.query<{
      sku_id: string;
      sku_code: string | null;
      product_id: string;
      safety_threshold: number;
    }>(
      'SELECT sku_id, sku_code, product_id, safety_threshold FROM stock_levels WHERE UPPER(sku_code) = UPPER($1) LIMIT 1',
      [trimmed],
    );
    if (byCode.rows.length === 0) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy SKU "${rawSku}" trong hệ thống tồn kho.`,
      );
    }
    return {
      skuId: byCode.rows[0].sku_id,
      skuCode: byCode.rows[0].sku_code ?? trimmed.toUpperCase(),
      productId: byCode.rows[0].product_id,
      safetyThreshold: Number(byCode.rows[0].safety_threshold ?? 3),
    };
  }

  private mapWarehouseRow(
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

  private mapJoinedStockRow(row: StockLevelJoinedRow): StockLevelAdminExtendedDto {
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

  private buildStockLevelExtendedDto(params: {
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

  private assertNonProductionTestHelper(): void {
    if (this.config.nodeEnv === 'production') {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Internal test helpers are disabled in production.',
      );
    }
  }

  private async findReservationByIdempotencyKey(
    idempotencyKey: string,
    executor?: AtelierDbExecutor,
  ): Promise<ReserveStockResponse | null> {
    const runner = executor ?? this.db;
    const res = await runner.query<ReservationRow>(
      'SELECT * FROM stock_reservations WHERE idempotency_key = $1 LIMIT 1',
      [idempotencyKey],
    );
    if (res.rows.length === 0) {
      return null;
    }
    const row = res.rows[0];
    const items = await this.loadReservationItems(row.id, runner);
    return {
      reservationId: row.id,
      referenceId: row.reference_id,
      status: row.status,
      expiresAt: toIso(row.expires_at),
      idempotentReplay: true,
      items,
    };
  }

  private async loadReservationItems(
    reservationId: string,
    executor?: AtelierDbExecutor,
  ): Promise<ReservedStockLine[]> {
    const runner = executor ?? this.db;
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

  private async warmSkuCountersIfAbsent(skuIds: string[]): Promise<void> {
    const valid = skuIds.filter((id) => UUID_REGEX.test(id));
    if (valid.length === 0) {
      return;
    }
    const res = await this.db.query<{ sku_id: string; total_avail: number | string }>(
      `SELECT sku_id, COALESCE(SUM(available_qty), 0)::int AS total_avail
       FROM stock_levels
       WHERE sku_id = ANY($1::uuid[])
       GROUP BY sku_id`,
      [valid],
    );
    const map = new Map<string, number>();
    for (const row of res.rows) {
      map.set(row.sku_id, Number(row.total_avail));
    }
    for (const skuId of valid) {
      await this.redis.setStockIfAbsent(skuId, map.get(skuId) ?? 0);
    }
  }

  private async fetchDbAvailableTotals(skuIds: string[]): Promise<Map<string, number>> {
    const totals = new Map<string, number>();
    const valid = [...new Set(skuIds.filter((id) => UUID_REGEX.test(id)))];
    if (valid.length === 0) {
      return totals;
    }

    const res = await this.db.query<{ sku_id: string; total_avail: number | string }>(
      `SELECT sku_id, COALESCE(SUM(available_qty), 0)::int AS total_avail
       FROM stock_levels
       WHERE sku_id = ANY($1::uuid[])
       GROUP BY sku_id`,
      [valid],
    );
    for (const row of res.rows) {
      totals.set(row.sku_id, Number(row.total_avail));
    }
    for (const skuId of valid) {
      if (!totals.has(skuId)) {
        totals.set(skuId, 0);
      }
    }
    return totals;
  }

  private async resyncRedisCountersFromDb(skuIds: string[]): Promise<Map<string, number>> {
    const synced = await this.fetchDbAvailableTotals(skuIds);
    for (const [skuId, val] of synced.entries()) {
      await this.redis.setStockAvailable(skuId, val);
    }
    return synced;
  }

  private async publishOutboxEntries(
    entries: Array<{ id: string; eventName: string; payload: Record<string, unknown> }>,
  ): Promise<void> {
    for (const entry of entries) {
      const published = await this.rabbitmq.publishDomainEvent(entry.eventName, entry.payload);
      if (published) {
        await this.db
          .query(
            'UPDATE outbox_events SET published = TRUE, published_at = COALESCE(published_at, NOW()) WHERE id = $1',
            [entry.id],
          )
          .catch(() => undefined);
      }
    }
  }

  private async notifyCatalogAvailabilityChanged(
    alerts: Array<{ skuId: string; totalAvailable: number; safetyThreshold: number }>,
    correlationId: string,
  ): Promise<void> {
    if (!this.config.catalogServiceUrl || alerts.length === 0) {
      return;
    }
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 1500);
      try {
        await fetch(`${this.config.catalogServiceUrl}/v1/catalog/internal/inventory-changed`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Correlation-Id': correlationId,
            'x-internal-secret': this.config.internalServiceSecret,
          },
          body: JSON.stringify({ alerts }),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeout);
      }
    } catch {
      // Non-blocking best-effort notification
    }
  }
}
