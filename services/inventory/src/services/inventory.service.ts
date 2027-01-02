import * as crypto from 'node:crypto';
import {
  HttpStatus,
  Inject,
  Injectable,
  OnApplicationShutdown,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import {
  createEventEnvelope,
  ErrorCode,
  EVENT_NAMES,
  InventoryLedgerReason,
  isValidUuid,
  ReservationStatus,
  toIso,
  WarehouseType,
  type BatchAvailabilityRequest,
  type BatchAvailabilityResponse,
  type BatchCycleCountRequestDto,
  type BatchCycleCountResponseDto,
  type BatchCycleCountResultItemDto,
  type CommitReservationRequest,
  type InsufficientStockDetail,
  type InventoryLedgerReason as InventoryLedgerReasonValue,
  type InventoryValuationsQuery,
  type InventoryValuationsResponseDto,
  type OutboundShipConsumedLot,
  type OutboundShipItemResult,
  type OutboundShipRequest,
  type OutboundShipResponse,
  type ReleaseReservationRequest,
  type ReservationStatus as ReservationStatusValue,
  type ReservedStockLine,
  type ReserveStockRequest,
  type ReserveStockResponse,
  type SkuAvailabilityDto,
  type StockCardQuery,
  type StockCardResponseDto,
  type StockReservationAdminDto,
  type WarehouseStockBreakdown,
  type WarehouseType as WarehouseTypeValue,
} from '@atelier/contracts';
import {
  insertOutboxEvent,
  tryClaimProcessedEvent,
  type AtelierDbExecutor,
} from '@atelier/db-client';
import { createLogger } from '@atelier/observability';
import { ApiDomainException } from '../common/api-exception';
import { INVENTORY_CONFIG_TOKEN, SERVICE_NAME, type InventoryConfig } from '../config/env';
import { InventoryDatabaseService } from '../infra/database.service';
import { InventoryRabbitMqService } from '../infra/rabbitmq.service';
import { InventoryRedisService } from '../infra/redis.service';
import {
  compareUuidAsc,
  computeMovingWacInbound,
  consumeFifoCostLotsTx,
  extractSizeCodeFromSku,
  insertCostLotTx,
  insertInventoryLedgerRowTx,
  normalizeWarehouseCode,
  postInternalJsonNonFatal,
  upsertSkuValuationTx,
} from './inventory-accounting.util';
import {
  buildStockLevelExtendedDto,
  loadReservationItemsFromDb,
  mapJoinedStockRow,
  mapWarehouseRow,
  queryAdminLedger,
  queryAdminReservations,
  queryAdminStockLevels,
  queryAdminWarehouses,
  queryInventoryOpsSummary,
  queryInventoryValuations,
  queryLowStockSkus,
  queryStockCard,
  type CreateWarehouseInput,
  type ExpireSweepResult,
  type InventoryAdjustmentInput,
  type InventoryAdjustmentResult,
  type InventoryCostLotRow,
  type InventoryOpsSummaryDto,
  type LedgerAdminViewDto,
  type LowStockSkusResponseDto,
  type PaginatedLedgerResult,
  type ReservationRow,
  type RmaRestockInput,
  type RmaRestockResult,
  type SkuValuationRow,
  type StockLevelAdminExtendedDto,
  type StockLevelJoinedRow,
  type StockLevelRow,
  type SyncCatalogSkuItem,
  type SyncCatalogSkusResult,
  type TestSetStockInput,
  type UpdateSafetyThresholdInput,
  type UpdateSafetyThresholdResult,
  type UpdateWarehouseInput,
  type WarehouseAdminViewDto,
  type WarehouseRow,
} from './inventory-admin-queries.helper';

export type {
  CreateWarehouseInput,
  ExpireSweepResult,
  InventoryAdjustmentInput,
  InventoryAdjustmentResult,
  InventoryOpsSummaryDto,
  LedgerAdminViewDto,
  LowStockSkuItemDto,
  LowStockSkusResponseDto,
  PaginatedLedgerResult,
  RmaRestockInput,
  RmaRestockResult,
  StockLevelAdminExtendedDto,
  SyncCatalogSkuItem,
  SyncCatalogSkusResult,
  TestSetStockInput,
  UpdateSafetyThresholdInput,
  UpdateSafetyThresholdResult,
  UpdateWarehouseInput,
  WarehouseAdminViewDto,
} from './inventory-admin-queries.helper';

const FLAGSHIP_LOW_STOCK_M_CODES = new Set<string>(['AT-AOBLLI-C1-M', 'AT-AOPODE-C1-M']);

class InsufficientStockAbortError extends Error {
  constructor(readonly insufficientSkus: InsufficientStockDetail[]) {
    super('Insufficient stock during atomic reservation');
  }
}

function inferProvinceCode(city: string, code: string): string {
  const lower = city.toLowerCase();
  if (lower.includes('hà nội') || lower.includes('ha noi') || lower.includes('hanoi')) return 'HN';
  if (lower.includes('hồ chí minh') || lower.includes('ho chi minh') || lower.includes('hcm')) return 'HCM';
  if (lower.includes('đà nẵng') || lower.includes('da nang')) return 'DN';
  const cleaned = code.replace(/[^A-Z0-9]/gi, '').toUpperCase().slice(0, 12);
  return cleaned || 'VN';
}

function generateInventoryRef(prefix: 'ADJ' | 'CC'): string {
  const ymd = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const suffix = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `${prefix}-${ymd}-${suffix}`;
}

@Injectable()
export class InventoryService implements OnModuleInit, OnModuleDestroy, OnApplicationShutdown {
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
    this.expireTimer.unref?.();
  }

  onApplicationShutdown(): void {
    this.stopExpireTimer();
  }

  onModuleDestroy(): void {
    this.stopExpireTimer();
  }

  private stopExpireTimer(): void {
    if (this.expireTimer) {
      clearInterval(this.expireTimer);
      this.expireTimer = null;
    }
  }

  async getBatchAvailability(input: BatchAvailabilityRequest): Promise<BatchAvailabilityResponse> {
    const requestedUnique = [...new Set(input.skuIds.map((id) => id.trim()).filter(Boolean))];
    const validUuids = requestedUnique.filter((id) => isValidUuid(id));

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
      if (!isValidUuid(skuId)) {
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

        // Lock all requested SKUs in one deterministic sorted query (sku_id ASC, warehouse_id ASC)
        const requestedSkuIds = Array.from(new Set(sortedItems.map((i) => i.skuId)));
        const lockedAllRes =
          requestedSkuIds.length > 0
            ? await tx.query<StockLevelRow>(
                `SELECT * FROM stock_levels
                 WHERE sku_id = ANY($1::uuid[])
                 ORDER BY sku_id ASC, warehouse_id ASC
                 FOR UPDATE`,
                [requestedSkuIds],
              )
            : { rows: [] as StockLevelRow[] };
        const lockedBySku = new Map<string, StockLevelRow[]>();
        for (const row of lockedAllRes.rows) {
          const list = lockedBySku.get(row.sku_id) ?? [];
          list.push(row);
          lockedBySku.set(row.sku_id, list);
        }

        const plannedSteps: Array<{
          skuId: string;
          warehouseId: string;
          warehouseCode: string;
          takeQty: number;
        }> = [];
        const skuTotalsAfter = new Map<string, { remaining: number; safetyThreshold: number }>();

        for (const item of sortedItems) {
          const activeCandidates = (lockedBySku.get(item.skuId) ?? [])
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
          if (singleFit) {
            plannedSteps.push({
              skuId: item.skuId,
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
              plannedSteps.push({
                skuId: item.skuId,
                warehouseId: entry.warehouse.id,
                warehouseCode: entry.warehouse.code,
                takeQty,
              });
              remaining -= takeQty;
            }
          }

          skuTotalsAfter.set(item.skuId, {
            remaining: Math.max(0, totalAvail - item.qty),
            safetyThreshold: Number(activeCandidates[0]?.row.safety_threshold ?? 3),
          });
        }

        if (shortages.length > 0) {
          throw new InsufficientStockAbortError(shortages);
        }

        // Batch-deduct available_qty -> reserved_qty across all planned (skuId, warehouseId) rows
        const aggSteps = new Map<
          string,
          { skuId: string; warehouseId: string; warehouseCode: string; takeQty: number }
        >();
        for (const step of plannedSteps) {
          const key = `${step.skuId}:${step.warehouseId}`;
          const prev = aggSteps.get(key);
          if (prev) prev.takeQty += step.takeQty;
          else aggSteps.set(key, { ...step });
        }
        const uniqueSteps = Array.from(aggSteps.values()).sort(
          (a, b) => compareUuidAsc(a.skuId, b.skuId) || compareUuidAsc(a.warehouseId, b.warehouseId),
        );

        if (uniqueSteps.length > 0) {
          const updated = await tx.query<{
            sku_id: string;
            warehouse_id: string;
            available_qty: number;
            reserved_qty: number;
          }>(
            `UPDATE stock_levels sl
             SET available_qty = sl.available_qty - u.qty,
                 reserved_qty = sl.reserved_qty + u.qty,
                 version = sl.version + 1,
                 updated_at = NOW()
             FROM unnest($1::uuid[], $2::uuid[], $3::int[]) AS u(sku_id, warehouse_id, qty)
             WHERE sl.sku_id = u.sku_id
               AND sl.warehouse_id = u.warehouse_id
               AND sl.available_qty >= u.qty
             RETURNING sl.sku_id, sl.warehouse_id, sl.available_qty, sl.reserved_qty`,
            [
              uniqueSteps.map((s) => s.skuId),
              uniqueSteps.map((s) => s.warehouseId),
              uniqueSteps.map((s) => s.takeQty),
            ],
          );

          const updatedMap = new Map(
            updated.rows.map((r) => [`${r.sku_id}:${r.warehouse_id}`, r]),
          );
          if (updated.rows.length !== uniqueSteps.length) {
            const failedShortages: InsufficientStockDetail[] = [];
            for (const step of uniqueSteps) {
              if (!updatedMap.has(`${step.skuId}:${step.warehouseId}`)) {
                failedShortages.push({
                  skuId: step.skuId,
                  requestedQty: step.takeQty,
                  availableQty: 0,
                });
              }
            }
            throw new InsufficientStockAbortError(failedShortages);
          }

          for (const step of uniqueSteps) {
            const row = updatedMap.get(`${step.skuId}:${step.warehouseId}`)!;
            allocatedLines.push({
              skuId: step.skuId,
              qty: step.takeQty,
              warehouseId: step.warehouseId,
              warehouseCode: step.warehouseCode,
              newAvailable: Number(row.available_qty),
              newReserved: Number(row.reserved_qty),
            });
          }
        }

        for (const [skuId, info] of skuTotalsAfter.entries()) {
          if (info.remaining <= info.safetyThreshold) {
            availabilityAlerts.push({
              skuId,
              totalAvailable: info.remaining,
              safetyThreshold: info.safetyThreshold,
            });
          }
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

        const responseItems: ReservedStockLine[] = allocatedLines.map((line) => ({
          skuId: line.skuId,
          qty: line.qty,
          warehouseId: line.warehouseId,
          warehouseCode: line.warehouseCode,
        }));

        if (allocatedLines.length > 0) {
          await tx.query(
            `INSERT INTO stock_reservation_items (id, reservation_id, sku_id, warehouse_id, qty)
             SELECT u.id, $1::uuid, u.sku_id, u.warehouse_id, u.qty
             FROM unnest($2::uuid[], $3::uuid[], $4::uuid[], $5::int[]) AS u(id, sku_id, warehouse_id, qty)`,
            [
              reservationId,
              allocatedLines.map(() => crypto.randomUUID()),
              allocatedLines.map((l) => l.skuId),
              allocatedLines.map((l) => l.warehouseId),
              allocatedLines.map((l) => l.qty),
            ],
          );

          const wacMap = await this.readCurrentWacMap(tx, allocatedLines);
          await this.batchInsertLedgerRows(
            tx,
            allocatedLines.map((line) => {
              const currentWac = wacMap.get(`${line.skuId}:${line.warehouseId}`) ?? 0;
              return {
                skuId: line.skuId,
                warehouseId: line.warehouseId,
                deltaAvailable: -line.qty,
                deltaReserved: line.qty,
                balanceAvailableAfter: line.newAvailable,
                unitCostVnd: currentWac,
                totalValueVnd: 0,
                wacAfterVnd: currentWac,
                reason: InventoryLedgerReason.RESERVE,
                referenceType: 'RESERVATION',
                referenceId: input.referenceId,
                note: `Giữ chỗ tồn kho (${input.reservationType}) tại ${line.warehouseCode}`,
              };
            }),
          );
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
        this.rabbitmq.notifyOutboxNewEvent?.();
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

      if (sortedLines.length > 0) {
        const aggCommit = new Map<string, { skuId: string; warehouseId: string; qty: number }>();
        for (const line of sortedLines) {
          const key = `${line.skuId}:${line.warehouseId}`;
          const prev = aggCommit.get(key);
          if (prev) prev.qty += line.qty;
          else aggCommit.set(key, { skuId: line.skuId, warehouseId: line.warehouseId, qty: line.qty });
        }
        const commitRows = Array.from(aggCommit.values()).sort(
          (a, b) => compareUuidAsc(a.skuId, b.skuId) || compareUuidAsc(a.warehouseId, b.warehouseId),
        );

        // Lock target rows in deterministic (sku_id ASC, warehouse_id ASC) order
        await tx.query(
          `SELECT sku_id, warehouse_id FROM stock_levels
           WHERE sku_id = ANY($1::uuid[]) AND warehouse_id = ANY($2::uuid[])
           ORDER BY sku_id ASC, warehouse_id ASC
           FOR UPDATE`,
          [
            Array.from(new Set(commitRows.map((r) => r.skuId))),
            Array.from(new Set(commitRows.map((r) => r.warehouseId))),
          ],
        );

        const updatedRes = await tx.query<{
          sku_id: string;
          warehouse_id: string;
          available_qty: number;
        }>(
          `UPDATE stock_levels sl
           SET reserved_qty = GREATEST(0, sl.reserved_qty - u.qty),
               committed_qty = sl.committed_qty + u.qty,
               version = sl.version + 1,
               updated_at = NOW()
           FROM unnest($1::uuid[], $2::uuid[], $3::int[]) AS u(sku_id, warehouse_id, qty)
           WHERE sl.sku_id = u.sku_id AND sl.warehouse_id = u.warehouse_id
           RETURNING sl.sku_id, sl.warehouse_id, sl.available_qty`,
          [
            commitRows.map((r) => r.skuId),
            commitRows.map((r) => r.warehouseId),
            commitRows.map((r) => r.qty),
          ],
        );
        const availAfterMap = new Map(
          updatedRes.rows.map((r) => [`${r.sku_id}:${r.warehouse_id}`, Number(r.available_qty ?? 0)]),
        );
        const wacMap = await this.readCurrentWacMap(tx, sortedLines);

        await this.batchInsertLedgerRows(
          tx,
          sortedLines.map((line) => {
            const key = `${line.skuId}:${line.warehouseId}`;
            const currentWac = wacMap.get(key) ?? 0;
            return {
              skuId: line.skuId,
              warehouseId: line.warehouseId,
              deltaReserved: -line.qty,
              deltaCommitted: line.qty,
              balanceAvailableAfter: availAfterMap.get(key) ?? 0,
              unitCostVnd: currentWac,
              totalValueVnd: 0,
              wacAfterVnd: currentWac,
              reason: InventoryLedgerReason.COMMIT,
              referenceType: 'ORDER',
              referenceId: reservation.reference_id,
              note: `Xác nhận trừ kho chính thức tại ${line.warehouseCode}`,
            };
          }),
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
              return compareUuidAsc(a.warehouseId, b.warehouseId);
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
          .sort(
            (a, b) =>
              compareUuidAsc(a.skuId, b.skuId) || compareUuidAsc(a.warehouseId, b.warehouseId),
          );

        const restoredMap =
          plannedReleases.length > 0
            ? await this.applyStockReleaseLinesTx(tx, {
                lines: plannedReleases.map((l) => ({
                  skuId: l.skuId,
                  warehouseId: l.warehouseId,
                  warehouseCode: l.warehouseCode,
                  qty: l.releaseQty,
                })),
                wasCommitted,
                ledgerReason,
                referenceId: reservation.reference_id,
                conflictLabel: 'giải phóng một phần',
                notePrefixCommitted: 'Giải phóng một phần tồn kho đã cam kết do hủy dòng hàng',
                notePrefixReserved: 'Giải phóng một phần tồn kho giữ chỗ do hủy dòng hàng',
              })
            : new Map<string, number>();

        if (plannedReleases.length > 0) {
          const toDeleteIds = plannedReleases.filter((l) => l.remainingQty <= 0).map((l) => l.id);
          const toUpdateRows = plannedReleases.filter((l) => l.remainingQty > 0);
          if (toDeleteIds.length > 0) {
            await tx.query('DELETE FROM stock_reservation_items WHERE id = ANY($1::uuid[])', [
              toDeleteIds,
            ]);
          }
          if (toUpdateRows.length > 0) {
            await tx.query(
              `UPDATE stock_reservation_items sri
               SET qty = u.qty
               FROM unnest($1::uuid[], $2::int[]) AS u(id, qty)
               WHERE sri.id = u.id`,
              [toUpdateRows.map((l) => l.id), toUpdateRows.map((l) => l.remainingQty)],
            );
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
          .sort(([a], [b]) => compareUuidAsc(a, b))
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
      const restoredMap =
        sortedLines.length > 0
          ? await this.applyStockReleaseLinesTx(tx, {
              lines: sortedLines,
              wasCommitted,
              ledgerReason,
              referenceId: reservation.reference_id,
              conflictLabel: 'hoàn trả hủy đơn',
              notePrefixCommitted: 'Hoàn trả tồn kho đã cam kết do hủy đơn trước xuất kho',
              notePrefixReserved: 'Hoàn trả tồn kho giữ chỗ',
            })
          : new Map<string, number>();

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
        .sort(([a], [b]) => compareUuidAsc(a, b))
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
      this.rabbitmq.notifyOutboxNewEvent?.();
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

  private async applyStockReleaseLinesTx(
    tx: AtelierDbExecutor,
    params: {
      lines: ReadonlyArray<{ skuId: string; warehouseId: string; warehouseCode: string; qty: number }>;
      wasCommitted: boolean;
      ledgerReason: InventoryLedgerReasonValue;
      referenceId: string;
      conflictLabel: string;
      notePrefixCommitted: string;
      notePrefixReserved: string;
    },
  ): Promise<Map<string, number>> {
    const restoredMap = new Map<string, number>();
    const aggRel = new Map<
      string,
      { skuId: string; warehouseId: string; warehouseCode: string; qty: number }
    >();
    for (const line of params.lines) {
      const key = `${line.skuId}:${line.warehouseId}`;
      const prev = aggRel.get(key);
      if (prev) prev.qty += line.qty;
      else aggRel.set(key, { ...line });
    }
    const relRows = Array.from(aggRel.values()).sort(
      (a, b) => compareUuidAsc(a.skuId, b.skuId) || compareUuidAsc(a.warehouseId, b.warehouseId),
    );

    await tx.query(
      `SELECT sku_id, warehouse_id FROM stock_levels
       WHERE sku_id = ANY($1::uuid[]) AND warehouse_id = ANY($2::uuid[])
       ORDER BY sku_id ASC, warehouse_id ASC
       FOR UPDATE`,
      [
        Array.from(new Set(relRows.map((r) => r.skuId))),
        Array.from(new Set(relRows.map((r) => r.warehouseId))),
      ],
    );

    const wacMap = await this.readCurrentWacMap(tx, params.lines);
    const updatedRes = await tx.query<{
      sku_id: string;
      warehouse_id: string;
      available_qty: number;
    }>(
      params.wasCommitted
        ? `UPDATE stock_levels sl
           SET available_qty = sl.available_qty + u.qty,
               committed_qty = sl.committed_qty - u.qty,
               version = sl.version + 1,
               updated_at = NOW()
           FROM unnest($1::uuid[], $2::uuid[], $3::int[]) AS u(sku_id, warehouse_id, qty)
           WHERE sl.sku_id = u.sku_id AND sl.warehouse_id = u.warehouse_id AND sl.committed_qty >= u.qty
           RETURNING sl.sku_id, sl.warehouse_id, sl.available_qty`
        : `UPDATE stock_levels sl
           SET available_qty = sl.available_qty + u.qty,
               reserved_qty = GREATEST(0, sl.reserved_qty - u.qty),
               version = sl.version + 1,
               updated_at = NOW()
           FROM unnest($1::uuid[], $2::uuid[], $3::int[]) AS u(sku_id, warehouse_id, qty)
           WHERE sl.sku_id = u.sku_id AND sl.warehouse_id = u.warehouse_id
           RETURNING sl.sku_id, sl.warehouse_id, sl.available_qty`,
      [relRows.map((r) => r.skuId), relRows.map((r) => r.warehouseId), relRows.map((r) => r.qty)],
    );
    const availMap = new Map(
      updatedRes.rows.map((r) => [`${r.sku_id}:${r.warehouse_id}`, Number(r.available_qty)]),
    );

    if (params.wasCommitted && updatedRes.rows.length !== relRows.length) {
      const failed = relRows.find((r) => !availMap.has(`${r.skuId}:${r.warehouseId}`))!;
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        `Tồn kho đã cam kết (committed_qty) cho SKU ${failed.skuId} tại ${failed.warehouseCode} không đủ để ${params.conflictLabel}.`,
      );
    }

    for (const line of params.lines) {
      restoredMap.set(line.skuId, (restoredMap.get(line.skuId) ?? 0) + line.qty);
    }

    await this.batchInsertLedgerRows(
      tx,
      params.lines.map((line) => {
        const key = `${line.skuId}:${line.warehouseId}`;
        const currentWac = wacMap.get(key) ?? 0;
        return {
          skuId: line.skuId,
          warehouseId: line.warehouseId,
          deltaAvailable: line.qty,
          deltaReserved: params.wasCommitted ? 0 : -line.qty,
          deltaCommitted: params.wasCommitted ? -line.qty : 0,
          balanceAvailableAfter: availMap.get(key) ?? line.qty,
          unitCostVnd: currentWac,
          totalValueVnd: 0,
          wacAfterVnd: currentWac,
          reason: params.ledgerReason,
          referenceType: 'ORDER',
          referenceId: params.referenceId,
          note: `${params.wasCommitted ? params.notePrefixCommitted : params.notePrefixReserved} (${params.ledgerReason}) tại ${line.warehouseCode}`,
        };
      }),
    );

    return restoredMap;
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
        if (whId && isValidUuid(whId.trim())) {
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
      const sortedItems = [...input.items].sort((a, b) =>
        compareUuidAsc(a.skuId.trim(), b.skuId.trim()),
      );
      for (const item of sortedItems) {
        const skuId = item.skuId.trim();
        if (!isValidUuid(skuId)) {
          throw new ApiDomainException(
            HttpStatus.BAD_REQUEST,
            ErrorCode.VALIDATION_ERROR,
            `skuId "${skuId}" không phải UUID hợp lệ khi xuất kho OUTBOUND_SHIP.`,
          );
        }
      }

      // Batch-lock stock_levels, sku_valuations & FIFO cost lots in strict (sku_id ASC, warehouse_id ASC) order
      const shipSkuIds = Array.from(new Set(sortedItems.map((i) => i.skuId.trim())));
      const stockByKey = new Map<
        string,
        {
          skuId: string;
          warehouseId: string;
          skuCode: string | null;
          availableQty: number;
          reservedQty: number;
          committedQty: number;
        }
      >();
      const stockRowsBySku = new Map<
        string,
        Array<{
          skuId: string;
          warehouseId: string;
          skuCode: string | null;
          availableQty: number;
          reservedQty: number;
          committedQty: number;
        }>
      >();
      const valByKey = new Map<
        string,
        { onHandQty: number; weightedAvgCostVnd: number; totalInventoryValueVnd: number }
      >();
      const lotsByKey = new Map<
        string,
        Array<{
          lotId: string;
          batchCode: string;
          supplierId: string | null;
          remainingQty: number;
          landedUnitCostVnd: number;
        }>
      >();

      if (shipSkuIds.length > 0) {
        const lockedStockRes = await tx.query<StockLevelRow>(
          `SELECT * FROM stock_levels
           WHERE sku_id = ANY($1::uuid[])
           ORDER BY sku_id ASC, warehouse_id ASC
           FOR UPDATE`,
          [shipSkuIds],
        );
        for (const r of lockedStockRes.rows) {
          const state = {
            skuId: r.sku_id,
            warehouseId: r.warehouse_id,
            skuCode: r.sku_code ?? null,
            availableQty: Number(r.available_qty),
            reservedQty: Number(r.reserved_qty),
            committedQty: Number(r.committed_qty),
          };
          stockByKey.set(`${r.sku_id}:${r.warehouse_id}`, state);
          const list = stockRowsBySku.get(r.sku_id) ?? [];
          list.push(state);
          stockRowsBySku.set(r.sku_id, list);
        }

        const lockedValRes = await tx.query<SkuValuationRow>(
          `SELECT * FROM sku_valuations
           WHERE sku_id = ANY($1::uuid[])
           ORDER BY sku_id ASC, warehouse_id ASC
           FOR UPDATE`,
          [shipSkuIds],
        );
        for (const r of lockedValRes.rows) {
          valByKey.set(`${r.sku_id}:${r.warehouse_id}`, {
            onHandQty: Number(r.on_hand_qty),
            weightedAvgCostVnd: Math.max(0, Number(r.weighted_avg_cost_vnd)),
            totalInventoryValueVnd: Math.max(0, Number(r.total_inventory_value_vnd)),
          });
        }

        const lockedLotsRes = await tx.query<InventoryCostLotRow>(
          `SELECT * FROM inventory_cost_lots
           WHERE sku_id = ANY($1::uuid[]) AND remaining_qty > 0
           ORDER BY sku_id ASC, warehouse_id ASC, received_at ASC, created_at ASC, lot_id ASC
           FOR UPDATE`,
          [shipSkuIds],
        );
        for (const l of lockedLotsRes.rows) {
          const key = `${l.sku_id}:${l.warehouse_id}`;
          const list = lotsByKey.get(key) ?? [];
          list.push({
            lotId: l.lot_id,
            batchCode: l.batch_code,
            supplierId: l.supplier_id,
            remainingQty: Number(l.remaining_qty),
            landedUnitCostVnd: Number(l.landed_unit_cost_vnd),
          });
          lotsByKey.set(key, list);
        }
      }

      const shippedAtIso = new Date().toISOString();
      const itemResults: OutboundShipItemResult[] = [];
      let totalShippedQty = 0;
      let totalCogsVnd = 0;

      const stockCommittedDecByKey = new Map<
        string,
        { skuId: string; warehouseId: string; warehouseCode: string; qty: number }
      >();
      const valuationUpsertByKey = new Map<
        string,
        { skuId: string; warehouseId: string; onHand: number; wac: number; totalValue: number }
      >();
      const lotConsumeById = new Map<string, number>();
      const fallbackLotsToInsert: Array<{
        lotId: string;
        skuId: string;
        warehouseId: string;
        batchCode: string;
        initialQty: number;
        unitCostVnd: number;
      }> = [];
      const outboundLedgerRows: Parameters<InventoryService['batchInsertLedgerRows']>[1] = [];

      for (const item of sortedItems) {
        const skuId = item.skuId.trim();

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
            for (const row of stockRowsBySku.get(skuId) ?? []) {
              if (remainingToPlan <= 0) break;
              if (row.committedQty <= 0) continue;
              const wh = whById.get(row.warehouseId);
              if (!wh) continue;
              const alreadyPlanned = allocations
                .filter((a) => a.warehouse.id === wh.id)
                .reduce((s, a) => s + a.qty, 0);
              const usable = Math.max(0, row.committedQty - alreadyPlanned);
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

        // Sort allocations by warehouse_id ASC for deterministic accounting order
        allocations.sort((a, b) => compareUuidAsc(a.warehouse.id, b.warehouse.id));

        const combinedConsumedLots: OutboundShipConsumedLot[] = [];
        let itemShippedQty = 0;
        let itemCogsTotalVnd = 0;
        let primaryWarehouse = allocations[0]?.warehouse;
        let lastWacAfterVnd = 0;

        for (const alloc of allocations) {
          const wh = alloc.warehouse;
          const takeQty = alloc.qty;
          const key = `${skuId}:${wh.id}`;

          const stockRow = stockByKey.get(key) ?? null;
          const committedBefore = stockRow ? stockRow.committedQty : 0;
          if (!stockRow || committedBefore < takeQty) {
            throw new ApiDomainException(
              HttpStatus.CONFLICT,
              ErrorCode.CONFLICT,
              `Tồn kho đã cam kết (committed_qty=${committedBefore}) cho SKU ${skuId} tại kho ${wh.code} không đủ để xuất ${takeQty}.`,
              { skuId, warehouseCode: wh.code, committedQty: committedBefore, requestedQty: takeQty },
            );
          }

          const onHandBefore = stockRow.availableQty + stockRow.reservedQty + committedBefore;
          stockRow.committedQty -= takeQty;
          const availAfter = stockRow.availableQty;

          const prevDec = stockCommittedDecByKey.get(key);
          if (prevDec) prevDec.qty += takeQty;
          else stockCommittedDecByKey.set(key, { skuId, warehouseId: wh.id, warehouseCode: wh.code, qty: takeQty });

          const valRow = valByKey.get(key) ?? null;
          const valOnHandBefore = valRow ? valRow.onHandQty : onHandBefore;
          const unitCostSnapshotVnd = valRow ? valRow.weightedAvgCostVnd : 0;
          const totalValueBefore = valRow
            ? valRow.totalInventoryValueVnd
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

          valByKey.set(key, {
            onHandQty: newOnHand,
            weightedAvgCostVnd: wacAfterVnd,
            totalInventoryValueVnd: newTotalValue,
          });
          valuationUpsertByKey.set(key, {
            skuId,
            warehouseId: wh.id,
            onHand: newOnHand,
            wac: wacAfterVnd,
            totalValue: newTotalValue,
          });

          // Consume oldest FIFO cost lots in memory (already locked ORDER BY received_at ASC FOR UPDATE)
          let remainingToConsume = takeQty;
          const allocConsumedLots: OutboundShipConsumedLot[] = [];
          for (const lot of lotsByKey.get(key) ?? []) {
            if (remainingToConsume <= 0) break;
            if (lot.remainingQty <= 0) continue;
            const consumeQty = Math.min(remainingToConsume, lot.remainingQty);
            lot.remainingQty -= consumeQty;
            lotConsumeById.set(lot.lotId, (lotConsumeById.get(lot.lotId) ?? 0) + consumeQty);
            allocConsumedLots.push({
              lotId: lot.lotId,
              batchCode: lot.batchCode,
              supplierId: lot.supplierId,
              qty: consumeQty,
              landedUnitCostVnd: lot.landedUnitCostVnd,
            });
            remainingToConsume -= consumeQty;
          }

          // Deterministic fallback lot for seeded/legacy stock lacking a FIFO lot so supplierBatchCode is NEVER NULL
          if (remainingToConsume > 0) {
            const skuLabel = (stockRow.skuCode ?? skuId.slice(0, 8)).replace(/[^A-Z0-9-]/gi, '').slice(0, 20);
            const fallbackBatchCode = `LEGACY-${skuLabel}-${wh.code.slice(0, 8)}`.slice(0, 64);
            const fallbackLotId = crypto.randomUUID();
            fallbackLotsToInsert.push({
              lotId: fallbackLotId,
              skuId,
              warehouseId: wh.id,
              batchCode: fallbackBatchCode,
              initialQty: remainingToConsume,
              unitCostVnd: unitCostSnapshotVnd,
            });
            allocConsumedLots.push({
              lotId: fallbackLotId,
              batchCode: fallbackBatchCode,
              supplierId: null,
              qty: remainingToConsume,
              landedUnitCostVnd: unitCostSnapshotVnd,
            });
          }

          const allocPrimaryBatchCode = allocConsumedLots[0].batchCode;
          outboundLedgerRows.push({
            skuId,
            warehouseId: wh.id,
            deltaCommitted: -takeQty,
            balanceAvailableAfter: availAfter,
            beforeQty: valOnHandBefore,
            afterQty: newOnHand,
            unitCostVnd: unitCostSnapshotVnd,
            totalValueVnd: -cogsForAlloc,
            wacAfterVnd,
            batchCode: allocPrimaryBatchCode,
            reason: InventoryLedgerReason.OUTBOUND_SHIP,
            referenceType: 'SHIPMENT',
            referenceId: shipmentId ?? orderId,
            actorId: input.actorId ?? null,
            note: `Xuất kho đơn ${orderCode ?? orderId} tại ${wh.code} (-${takeQty} committed, lô ${allocPrimaryBatchCode}, giá vốn WAC ${unitCostSnapshotVnd}đ)`,
          });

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

      // Flush batched stock_levels, sku_valuations, inventory_cost_lots, and inventory_ledger writes
      const stockDecRows = Array.from(stockCommittedDecByKey.values()).sort(
        (a, b) => compareUuidAsc(a.skuId, b.skuId) || compareUuidAsc(a.warehouseId, b.warehouseId),
      );
      if (stockDecRows.length > 0) {
        const stockDecRes = await tx.query<{ sku_id: string; warehouse_id: string }>(
          `UPDATE stock_levels sl
           SET committed_qty = sl.committed_qty - u.qty,
               version = sl.version + 1,
               updated_at = NOW()
           FROM unnest($1::uuid[], $2::uuid[], $3::int[]) AS u(sku_id, warehouse_id, qty)
           WHERE sl.sku_id = u.sku_id AND sl.warehouse_id = u.warehouse_id AND sl.committed_qty >= u.qty
           RETURNING sl.sku_id, sl.warehouse_id`,
          [
            stockDecRows.map((r) => r.skuId),
            stockDecRows.map((r) => r.warehouseId),
            stockDecRows.map((r) => r.qty),
          ],
        );
        if (stockDecRes.rows.length !== stockDecRows.length) {
          const okKeys = new Set(stockDecRes.rows.map((r) => `${r.sku_id}:${r.warehouse_id}`));
          const failed = stockDecRows.find((r) => !okKeys.has(`${r.skuId}:${r.warehouseId}`))!;
          throw new ApiDomainException(
            HttpStatus.CONFLICT,
            ErrorCode.CONFLICT,
            `Không thể trừ committed_qty cho SKU ${failed.skuId} tại kho ${failed.warehouseCode}.`,
          );
        }
      }

      const valUpsertRows = Array.from(valuationUpsertByKey.values()).sort(
        (a, b) => compareUuidAsc(a.skuId, b.skuId) || compareUuidAsc(a.warehouseId, b.warehouseId),
      );
      if (valUpsertRows.length > 0) {
        await tx.query(
          `INSERT INTO sku_valuations (
            sku_id, warehouse_id, on_hand_qty, weighted_avg_cost_vnd,
            total_inventory_value_vnd, updated_at
          )
          SELECT u.sku_id, u.warehouse_id, u.on_hand_qty, u.wac, u.total_value, NOW()
          FROM unnest($1::uuid[], $2::uuid[], $3::int[], $4::bigint[], $5::bigint[])
            AS u(sku_id, warehouse_id, on_hand_qty, wac, total_value)
          ON CONFLICT (sku_id, warehouse_id) DO UPDATE SET
            on_hand_qty = EXCLUDED.on_hand_qty,
            weighted_avg_cost_vnd = EXCLUDED.weighted_avg_cost_vnd,
            total_inventory_value_vnd = EXCLUDED.total_inventory_value_vnd,
            updated_at = NOW()`,
          [
            valUpsertRows.map((r) => r.skuId),
            valUpsertRows.map((r) => r.warehouseId),
            valUpsertRows.map((r) => r.onHand),
            valUpsertRows.map((r) => r.wac),
            valUpsertRows.map((r) => r.totalValue),
          ],
        );
      }

      if (lotConsumeById.size > 0) {
        const lotEntries = Array.from(lotConsumeById.entries());
        await tx.query(
          `UPDATE inventory_cost_lots l
           SET remaining_qty = l.remaining_qty - u.qty
           FROM unnest($1::uuid[], $2::int[]) AS u(lot_id, qty)
           WHERE l.lot_id = u.lot_id AND l.remaining_qty >= u.qty`,
          [lotEntries.map(([id]) => id), lotEntries.map(([, q]) => q)],
        );
      }

      if (fallbackLotsToInsert.length > 0) {
        await tx.query(
          `INSERT INTO inventory_cost_lots (
            lot_id, sku_id, warehouse_id, grn_item_id, supplier_id,
            batch_code, received_at, initial_qty, remaining_qty,
            landed_unit_cost_vnd, created_at
          )
          SELECT u.lot_id, u.sku_id, u.warehouse_id, NULL, NULL,
                 u.batch_code, NOW(), u.initial_qty, 0, u.unit_cost_vnd, NOW()
          FROM unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::text[], $5::int[], $6::bigint[])
            AS u(lot_id, sku_id, warehouse_id, batch_code, initial_qty, unit_cost_vnd)`,
          [
            fallbackLotsToInsert.map((l) => l.lotId),
            fallbackLotsToInsert.map((l) => l.skuId),
            fallbackLotsToInsert.map((l) => l.warehouseId),
            fallbackLotsToInsert.map((l) => l.batchCode),
            fallbackLotsToInsert.map((l) => l.initialQty),
            fallbackLotsToInsert.map((l) => l.unitCostVnd),
          ],
        );
      }

      await this.batchInsertLedgerRows(tx, outboundLedgerRows);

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
          const sortedLines = [...items].sort(
            (a, b) =>
              compareUuidAsc(a.skuId, b.skuId) || compareUuidAsc(a.warehouseId, b.warehouseId),
          );

          if (sortedLines.length > 0) {
            const aggExp = new Map<string, { skuId: string; warehouseId: string; qty: number }>();
            for (const line of sortedLines) {
              const key = `${line.skuId}:${line.warehouseId}`;
              const prev = aggExp.get(key);
              if (prev) prev.qty += line.qty;
              else aggExp.set(key, { skuId: line.skuId, warehouseId: line.warehouseId, qty: line.qty });
            }
            const expRows = Array.from(aggExp.values()).sort(
              (a, b) =>
                compareUuidAsc(a.skuId, b.skuId) || compareUuidAsc(a.warehouseId, b.warehouseId),
            );

            await tx.query(
              `SELECT sku_id, warehouse_id FROM stock_levels
               WHERE sku_id = ANY($1::uuid[]) AND warehouse_id = ANY($2::uuid[])
               ORDER BY sku_id ASC, warehouse_id ASC
               FOR UPDATE`,
              [
                Array.from(new Set(expRows.map((r) => r.skuId))),
                Array.from(new Set(expRows.map((r) => r.warehouseId))),
              ],
            );

            const updatedRes = await tx.query<{
              sku_id: string;
              warehouse_id: string;
              available_qty: number;
            }>(
              `UPDATE stock_levels sl
               SET available_qty = sl.available_qty + u.qty,
                   reserved_qty = GREATEST(0, sl.reserved_qty - u.qty),
                   version = sl.version + 1,
                   updated_at = NOW()
               FROM unnest($1::uuid[], $2::uuid[], $3::int[]) AS u(sku_id, warehouse_id, qty)
               WHERE sl.sku_id = u.sku_id AND sl.warehouse_id = u.warehouse_id
               RETURNING sl.sku_id, sl.warehouse_id, sl.available_qty`,
              [
                expRows.map((r) => r.skuId),
                expRows.map((r) => r.warehouseId),
                expRows.map((r) => r.qty),
              ],
            );
            const availMap = new Map(
              updatedRes.rows.map((r) => [`${r.sku_id}:${r.warehouse_id}`, Number(r.available_qty)]),
            );
            const wacMap = await this.readCurrentWacMap(tx, sortedLines);

            await this.batchInsertLedgerRows(
              tx,
              sortedLines.map((line) => {
                const key = `${line.skuId}:${line.warehouseId}`;
                const currentWac = wacMap.get(key) ?? 0;
                return {
                  skuId: line.skuId,
                  warehouseId: line.warehouseId,
                  deltaAvailable: line.qty,
                  deltaReserved: -line.qty,
                  balanceAvailableAfter: availMap.get(key) ?? line.qty,
                  unitCostVnd: currentWac,
                  totalValueVnd: 0,
                  wacAfterVnd: currentWac,
                  reason: InventoryLedgerReason.RELEASE_EXPIRED,
                  referenceType: 'RESERVATION',
                  referenceId: candidate.reference_id,
                  note: `Tự động nhả giữ chỗ quá hạn 15 phút tại ${line.warehouseCode}`,
                };
              }),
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
            .sort(([a], [b]) => compareUuidAsc(a, b))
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
        this.rabbitmq.notifyOutboxNewEvent?.();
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

    if (!isValidUuid(input.skuId)) {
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
        await upsertSkuValuationTx(tx, {
          skuId: skuMeta.skuId,
          warehouseId: warehouse.id,
          onHandQty: newOnHandVal,
          weightedAvgCostVnd: wacAfter,
          totalInventoryValueVnd: newTotalVal,
        });

        if (deltaAvailable > 0) {
          await insertCostLotTx(tx, {
            skuId: skuMeta.skuId,
            warehouseId: warehouse.id,
            batchCode: adjRef,
            qty: deltaAvailable,
            landedUnitCostVnd: currentWac,
          });
        } else {
          await consumeFifoCostLotsTx(tx, {
            skuId: skuMeta.skuId,
            warehouseId: warehouse.id,
            qty: Math.abs(deltaAvailable),
          });
        }
      }

      const ledgerInserted = await insertInventoryLedgerRowTx(tx, {
        id: ledgerId,
        skuId: skuMeta.skuId,
        warehouseId: warehouse.id,
        deltaAvailable,
        deltaDamaged,
        balanceAvailableAfter: nextAvailable,
        beforeQty: prevAvailable,
        afterQty: nextAvailable,
        unitCostVnd: currentWac,
        totalValueVnd: adjValueDelta,
        wacAfterVnd: wacAfter,
        batchCode: adjRef,
        reason: InventoryLedgerReason.ADJUSTMENT,
        reasonCode,
        referenceType: 'ADJUSTMENT',
        referenceId: adjRef,
        actorId: input.actorId ?? null,
        actorEmail: input.actorEmail ?? null,
        note: ledgerNote,
      });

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
        createdAt: ledgerInserted.createdAt,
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

  /**
   * Phase C: ACID Batch Warehouse Cycle-Count (`POST /v1/inventory/cycle-count`).
   * Locks all target `(sku_id, warehouse_id)` rows in deterministic `skuId ASC` order inside
   * ONE PostgreSQL transaction, computes `delta = countedQty - available_qty`, updates
   * `available_qty = countedQty` + Moving WAC/FIFO lots, writes `CYCLE_COUNT` ledger entries
   * sharing `reference_id = CC-...`, resyncs Redis counters, and notifies Catalog on `0 <-> >0` crossings.
   */
  async batchCycleCount(
    input: BatchCycleCountRequestDto,
    correlationId: string = crypto.randomUUID(),
  ): Promise<BatchCycleCountResponseDto> {
    if (!input.items || input.items.length === 0) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Phiếu kiểm kê kho hàng loạt cần ít nhất 1 dòng SKU.',
      );
    }

    const whCode = normalizeWarehouseCode(input.warehouseCode);
    const batchCode = generateInventoryRef('CC');
    const countedAt = new Date().toISOString();
    const customReason = input.reason?.trim() || 'CYCLE_COUNT';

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
      if (!warehouse.is_active) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          `Kho "${warehouse.code}" hiện đang tạm ngưng hoạt động.`,
        );
      }

      // Deduplicate by resolved SKU ID (last countedQty wins) and sort strictly by skuId ASC for deadlock safety
      const dedupBySkuId = new Map<
        string,
        {
          skuId: string;
          skuCode: string | null;
          productId: string;
          safetyThreshold: number;
          countedQty: number;
        }
      >();

      for (const rawItem of input.items) {
        const countedQty = Math.trunc(rawItem.countedQty);
        if (!Number.isInteger(countedQty) || countedQty < 0) {
          throw new ApiDomainException(
            HttpStatus.BAD_REQUEST,
            ErrorCode.VALIDATION_ERROR,
            `Số lượng thực đếm (countedQty) cho SKU "${rawItem.skuId}" phải là số nguyên >= 0.`,
          );
        }
        const skuMeta = await this.resolveSkuForMutation(tx, rawItem.skuCode ?? rawItem.skuId);
        dedupBySkuId.set(skuMeta.skuId, {
          skuId: skuMeta.skuId,
          skuCode: rawItem.skuCode?.trim() || skuMeta.skuCode,
          productId: skuMeta.productId,
          safetyThreshold: skuMeta.safetyThreshold,
          countedQty,
        });
      }

      const sortedTargets = Array.from(dedupBySkuId.values()).sort((a, b) =>
        compareUuidAsc(a.skuId, b.skuId),
      );

      let adjustedCount = 0;
      let unchangedCount = 0;
      const resultItems: BatchCycleCountResultItemDto[] = [];
      const changedSkuIds: string[] = [];
      const availabilityAlerts: Array<{
        skuId: string;
        totalAvailable: number;
        safetyThreshold: number;
      }> = [];

      for (const target of sortedTargets) {
        const lockedRes = await tx.query<StockLevelRow>(
          `SELECT * FROM stock_levels
           WHERE sku_id = $1 AND warehouse_id = $2
           FOR UPDATE`,
          [target.skuId, warehouse.id],
        );
        const existing = lockedRes.rows[0] ?? null;
        const previousQty = existing ? Math.max(0, Number(existing.available_qty)) : 0;
        const deltaQty = target.countedQty - previousQty;
        const resolvedSkuCode = existing?.sku_code ?? target.skuCode ?? undefined;

        if (deltaQty === 0) {
          unchangedCount += 1;
          resultItems.push({
            skuId: target.skuId,
            ...(resolvedSkuCode ? { skuCode: resolvedSkuCode } : {}),
            previousQty,
            countedQty: target.countedQty,
            deltaQty: 0,
          });
          continue;
        }

        adjustedCount += 1;
        changedSkuIds.push(target.skuId);
        const prevReserved = existing ? Number(existing.reserved_qty) : 0;
        const prevCommitted = existing ? Number(existing.committed_qty) : 0;
        const prevDamaged = existing ? Number(existing.damaged_qty ?? 0) : 0;
        const threshold = existing ? Number(existing.safety_threshold) : target.safetyThreshold;

        const beforeTotalRes = await tx.query<{ total_avail: number | string }>(
          'SELECT COALESCE(SUM(available_qty), 0)::int AS total_avail FROM stock_levels WHERE sku_id = $1',
          [target.skuId],
        );
        const beforeTotal = Number(beforeTotalRes.rows[0]?.total_avail ?? previousQty);

        await tx.query<StockLevelRow>(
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
            target.skuId,
            warehouse.id,
            existing?.product_id ?? target.productId,
            existing?.sku_code ?? target.skuCode,
            target.countedQty,
            prevDamaged,
            threshold,
          ],
        );

        const valLockRes = await tx.query<SkuValuationRow>(
          `SELECT * FROM sku_valuations
           WHERE sku_id = $1 AND warehouse_id = $2
           FOR UPDATE`,
          [target.skuId, warehouse.id],
        );
        const valRow = valLockRes.rows[0] ?? null;
        const currentWac = valRow ? Math.max(0, Number(valRow.weighted_avg_cost_vnd)) : 0;
        const valOnHandBefore = valRow
          ? Number(valRow.on_hand_qty)
          : previousQty + prevReserved + prevCommitted;
        const totalValBefore = valRow
          ? Math.max(0, Number(valRow.total_inventory_value_vnd))
          : valOnHandBefore * currentWac;
        const valueDelta = deltaQty * currentWac;
        const newOnHandVal = Math.max(0, valOnHandBefore + deltaQty);
        const newTotalVal = Math.max(0, totalValBefore + valueDelta);
        const wacAfter = newOnHandVal > 0 ? Math.round(newTotalVal / newOnHandVal) : currentWac;

        if (valRow || currentWac > 0 || newOnHandVal > 0) {
          await upsertSkuValuationTx(tx, {
            skuId: target.skuId,
            warehouseId: warehouse.id,
            onHandQty: newOnHandVal,
            weightedAvgCostVnd: wacAfter,
            totalInventoryValueVnd: newTotalVal,
          });
          if (deltaQty > 0) {
            await insertCostLotTx(tx, {
              skuId: target.skuId,
              warehouseId: warehouse.id,
              batchCode,
              qty: deltaQty,
              landedUnitCostVnd: currentWac,
            });
          } else {
            await consumeFifoCostLotsTx(tx, {
              skuId: target.skuId,
              warehouseId: warehouse.id,
              qty: Math.abs(deltaQty),
            });
          }
        }

        const ledgerNote =
          input.note?.trim() ||
          `Kiểm kê kho [${customReason}] tại ${warehouse.code}: thực đếm ${target.countedQty} (trước ${previousQty}, chênh lệch ${deltaQty > 0 ? `+${deltaQty}` : deltaQty})`;

        await insertInventoryLedgerRowTx(tx, {
          id: crypto.randomUUID(),
          skuId: target.skuId,
          warehouseId: warehouse.id,
          deltaAvailable: deltaQty,
          balanceAvailableAfter: target.countedQty,
          beforeQty: previousQty,
          afterQty: target.countedQty,
          unitCostVnd: currentWac,
          totalValueVnd: valueDelta,
          wacAfterVnd: wacAfter,
          batchCode,
          reason: InventoryLedgerReason.ADJUSTMENT,
          reasonCode: 'CYCLE_COUNT',
          referenceType: 'CYCLE_COUNT',
          referenceId: batchCode,
          actorId: input.actorId ?? null,
          actorEmail: input.actorEmail ?? null,
          note: ledgerNote,
        });

        const afterTotalRes = await tx.query<{ total_avail: number | string }>(
          'SELECT COALESCE(SUM(available_qty), 0)::int AS total_avail FROM stock_levels WHERE sku_id = $1',
          [target.skuId],
        );
        const afterTotal = Number(afterTotalRes.rows[0]?.total_avail ?? target.countedQty);
        if ((beforeTotal === 0) !== (afterTotal === 0) || beforeTotal !== afterTotal) {
          availabilityAlerts.push({
            skuId: target.skuId,
            totalAvailable: afterTotal,
            safetyThreshold: threshold,
          });
        }

        resultItems.push({
          skuId: target.skuId,
          ...(resolvedSkuCode ? { skuCode: resolvedSkuCode } : {}),
          previousQty,
          countedQty: target.countedQty,
          deltaQty,
        });
      }

      return {
        changedSkuIds,
        availabilityAlerts,
        response: {
          batchCode,
          warehouseCode: warehouse.code,
          adjustedCount,
          unchangedCount,
          items: resultItems,
          countedAt,
        } satisfies BatchCycleCountResponseDto,
      };
    });

    if (txOutcome.changedSkuIds.length > 0) {
      await this.resyncRedisCountersFromDb(txOutcome.changedSkuIds);
    }
    if (txOutcome.availabilityAlerts.length > 0) {
      void this.notifyCatalogAvailabilityChanged(txOutcome.availabilityAlerts, correlationId);
    }

    return txOutcome.response;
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
    const isUuid = isValidUuid(trimmed);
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
    return queryAdminWarehouses(this.db);
  }

  async listAdminStockLevels(query: {
    warehouseCode?: string;
    lowStockOnly?: boolean;
    outOfStockOnly?: boolean;
    q?: string;
    limit?: number;
  }): Promise<StockLevelAdminExtendedDto[]> {
    return queryAdminStockLevels(this.db, query);
  }

  async listLowStockSkus(query: {
    threshold?: number;
    warehouseCode?: string;
    limit?: number;
    includeOutOfStock?: boolean;
  }): Promise<LowStockSkusResponseDto> {
    return queryLowStockSkus(this.db, query);
  }

  async rmaRestock(
    input: RmaRestockInput,
    correlationId: string = crypto.randomUUID(),
    traceparent?: string,
    externalTx?: AtelierDbExecutor,
  ): Promise<RmaRestockResult> {
    if (!isValidUuid(input.skuId)) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'skuId phải là UUID hợp lệ.',
      );
    }

    const txResult = await this.runWithTx(externalTx, async (tx) => {
      // Resolve target warehouse (explicit warehouseId > warehouseCode > HN_ATELIER > highest priority active)
      let wh: WarehouseRow | null = null;
      if (input.warehouseId && isValidUuid(input.warehouseId.trim())) {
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

        await upsertSkuValuationTx(tx, {
          skuId: input.skuId,
          warehouseId: wh.id,
          onHandQty: wacCalc.newOnHandQty,
          weightedAvgCostVnd: wacCalc.newWeightedAvgCostVnd,
          totalInventoryValueVnd: wacCalc.newTotalValueVnd,
          touchInboundTimestamps: true,
        });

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
          await insertCostLotTx(tx, {
            skuId: input.skuId,
            warehouseId: wh.id,
            supplierId: matchingLot?.supplier_id ?? null,
            batchCode,
            qty: input.qty,
            landedUnitCostVnd: unitCostVnd,
          });
        }

        await insertInventoryLedgerRowTx(tx, {
          skuId: input.skuId,
          warehouseId: wh.id,
          deltaAvailable: input.qty,
          balanceAvailableAfter: newAvail,
          beforeQty: prevAvailable,
          afterQty: newAvail,
          unitCostVnd,
          totalValueVnd: ledgerTotalValueVnd,
          wacAfterVnd,
          batchCode,
          reason: InventoryLedgerReason.RMA_RESTOCK,
          referenceType: 'RMA',
          referenceId,
          actorId: input.actorId ?? null,
          note:
            input.note ??
            `Hoàn nhập kho tái bán từ RMA (+${input.qty}) lô ${batchCode} tại ${wh.code} (đơn giá ${unitCostVnd}đ)`,
        });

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
        await insertInventoryLedgerRowTx(tx, {
          skuId: input.skuId,
          warehouseId: wh.id,
          deltaDamaged: input.qty,
          balanceAvailableAfter: newAvail,
          beforeQty: prevAvailable,
          afterQty: newAvail,
          unitCostVnd,
          totalValueVnd: ledgerTotalValueVnd,
          wacAfterVnd,
          batchCode,
          reason: InventoryLedgerReason.SHRINKAGE_WRITE_OFF,
          referenceType: 'RMA_SHRINKAGE',
          referenceId,
          actorId: input.actorId ?? null,
          note:
            input.note ??
            `Ghi nhận hàng RMA lỗi/hỏng không tái bán (+${input.qty} damaged, tổn thất ${ledgerTotalValueVnd}đ) tại ${wh.code}`,
        });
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
      this.rabbitmq.notifyOutboxNewEvent?.();
      const synced = await this.resyncRedisCountersFromDb([input.skuId]);
      const totalAvail = synced.get(input.skuId) ?? txResult.availableQty;
      if (this.config.catalogServiceUrl) {
        void postInternalJsonNonFatal(
          `${this.config.catalogServiceUrl}/v1/catalog/internal/stock-replenished`,
          this.config.internalServiceSecret,
          {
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
          },
          { correlationId, traceparent },
        );
      }

      if (this.config.notifyReviewServiceUrl && totalAvail > 0) {
        const sizeCode = extractSizeCodeFromSku(txResult.skuCode);
        void postInternalJsonNonFatal(
          `${this.config.notifyReviewServiceUrl}/internal/notify/stock-replenished`,
          this.config.internalServiceSecret,
          {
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
          },
          { correlationId, traceparent },
        );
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
      const validItems: Array<{
        skuId: string;
        productId: string;
        skuCode: string;
        defaultQty?: number;
      }> = [];
      for (const item of skus) {
        const skuId = item.skuId.trim();
        const productId = item.productId.trim();
        if (!isValidUuid(skuId) || !isValidUuid(productId) || seen.has(skuId)) {
          continue;
        }
        seen.add(skuId);
        validItems.push({
          skuId,
          productId,
          skuCode: item.skuCode?.trim() || skuId.slice(0, 12).toUpperCase(),
          defaultQty: item.defaultQty,
        });
      }

      const existingSet = new Set<string>();
      if (validItems.length > 0) {
        const existingRes = await tx.query<{ sku_id: string }>(
          'SELECT DISTINCT sku_id FROM stock_levels WHERE sku_id = ANY($1::uuid[])',
          [validItems.map((i) => i.skuId)],
        );
        for (const r of existingRes.rows) existingSet.add(r.sku_id);
      }

      const stockRowsToInsert: Array<{
        skuId: string;
        warehouseId: string;
        productId: string;
        skuCode: string;
        qty: number;
        safetyThreshold: number;
      }> = [];
      const syncLedgerRows: Parameters<InventoryService['batchInsertLedgerRows']>[1] = [];

      for (const item of validItems) {
        if (existingSet.has(item.skuId)) {
          skippedExistingCount += 1;
          continue;
        }

        const isFlagshipLowM = FLAGSHIP_LOW_STOCK_M_CODES.has(item.skuCode.toUpperCase());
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
          stockRowsToInsert.push({
            skuId: item.skuId,
            warehouseId: p.warehouseId,
            productId: item.productId,
            skuCode: item.skuCode,
            qty: p.qty,
            safetyThreshold,
          });
          syncLedgerRows.push({
            skuId: item.skuId,
            warehouseId: p.warehouseId,
            deltaAvailable: p.qty,
            balanceAvailableAfter: p.qty,
            reason: InventoryLedgerReason.INITIAL_SEED,
            referenceId: 'SYNC_CATALOG_SKUS',
            note: `Đồng bộ tồn kho danh mục ${item.skuCode} tại ${p.code}`,
          });
        }

        insertedSkuCount += 1;
        insertedForRedis.push({ skuId: item.skuId, totalAvail });
      }

      if (stockRowsToInsert.length > 0) {
        await tx.query(
          `INSERT INTO stock_levels (
            sku_id, warehouse_id, product_id, sku_code,
            available_qty, reserved_qty, committed_qty, damaged_qty,
            safety_threshold, version, updated_at
          )
          SELECT u.sku_id, u.warehouse_id, u.product_id, u.sku_code,
                 u.qty, 0, 0, 0, u.safety_threshold, 1, NOW()
          FROM unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::text[], $5::int[], $6::int[])
            AS u(sku_id, warehouse_id, product_id, sku_code, qty, safety_threshold)
          ON CONFLICT (sku_id, warehouse_id) DO NOTHING`,
          [
            stockRowsToInsert.map((r) => r.skuId),
            stockRowsToInsert.map((r) => r.warehouseId),
            stockRowsToInsert.map((r) => r.productId),
            stockRowsToInsert.map((r) => r.skuCode),
            stockRowsToInsert.map((r) => r.qty),
            stockRowsToInsert.map((r) => r.safetyThreshold),
          ],
        );
        await this.batchInsertLedgerRows(tx, syncLedgerRows);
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
    return queryInventoryOpsSummary(this.db);
  }

  async listAdminReservations(query: {
    status?: string;
    referenceId?: string;
    limit?: number;
  }): Promise<StockReservationAdminDto[]> {
    return queryAdminReservations(this.db, query);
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
    return queryAdminLedger(this.db, query);
  }

  async getStockCard(
    skuIdOrCode: string,
    query: StockCardQuery = {},
  ): Promise<StockCardResponseDto> {
    return queryStockCard(this.db, skuIdOrCode, query);
  }

  async getValuations(
    query: InventoryValuationsQuery = {},
  ): Promise<InventoryValuationsResponseDto> {
    return queryInventoryValuations(this.db, query);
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

  private async readCurrentWacMap(
    tx: AtelierDbExecutor,
    pairs: ReadonlyArray<{ skuId: string; warehouseId: string }>,
  ): Promise<Map<string, number>> {
    const map = new Map<string, number>();
    if (pairs.length === 0) return map;
    const skuIds = Array.from(new Set(pairs.map((p) => p.skuId)));
    const warehouseIds = Array.from(new Set(pairs.map((p) => p.warehouseId)));
    const res = await tx.query<{
      sku_id: string;
      warehouse_id: string;
      weighted_avg_cost_vnd: number | string;
    }>(
      `SELECT sku_id, warehouse_id, weighted_avg_cost_vnd
       FROM sku_valuations
       WHERE sku_id = ANY($1::uuid[]) AND warehouse_id = ANY($2::uuid[])`,
      [skuIds, warehouseIds],
    );
    for (const r of res.rows) {
      map.set(`${r.sku_id}:${r.warehouse_id}`, Math.max(0, Number(r.weighted_avg_cost_vnd ?? 0)));
    }
    return map;
  }

  private async batchInsertLedgerRows(
    tx: AtelierDbExecutor,
    rows: Array<{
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
      referenceType?: string | null;
      referenceId: string;
      actorId?: string | null;
      note: string;
    }>,
  ): Promise<void> {
    if (rows.length === 0) return;
    await tx.query(
      `INSERT INTO inventory_ledger (
        id, sku_id, warehouse_id,
        delta_available, delta_reserved, delta_committed, delta_damaged, delta_in_transit,
        balance_available_after, before_qty, after_qty,
        unit_cost_vnd, total_value_vnd, wac_after_vnd, batch_code,
        reason, reason_code, reference_type, reference_id, actor_id, note, created_at
      )
      SELECT u.id, u.sku_id, u.warehouse_id,
             u.delta_available, u.delta_reserved, u.delta_committed, u.delta_damaged, u.delta_in_transit,
             u.balance_available_after, u.before_qty, u.after_qty,
             u.unit_cost_vnd, u.total_value_vnd, u.wac_after_vnd, u.batch_code,
             u.reason, u.reason, u.reference_type, u.reference_id, u.actor_id, u.note, NOW()
      FROM unnest(
        $1::uuid[], $2::uuid[], $3::uuid[],
        $4::int[], $5::int[], $6::int[], $7::int[], $8::int[],
        $9::int[], $10::int[], $11::int[],
        $12::bigint[], $13::bigint[], $14::bigint[], $15::text[],
        $16::text[], $17::text[], $18::text[], $19::text[], $20::text[]
      ) AS u(
        id, sku_id, warehouse_id,
        delta_available, delta_reserved, delta_committed, delta_damaged, delta_in_transit,
        balance_available_after, before_qty, after_qty,
        unit_cost_vnd, total_value_vnd, wac_after_vnd, batch_code,
        reason, reference_type, reference_id, actor_id, note
      )`,
      [
        rows.map(() => crypto.randomUUID()),
        rows.map((r) => r.skuId),
        rows.map((r) => r.warehouseId),
        rows.map((r) => r.deltaAvailable ?? 0),
        rows.map((r) => r.deltaReserved ?? 0),
        rows.map((r) => r.deltaCommitted ?? 0),
        rows.map((r) => r.deltaDamaged ?? 0),
        rows.map((r) => r.deltaInTransit ?? 0),
        rows.map((r) => r.balanceAvailableAfter),
        rows.map((r) => r.beforeQty ?? null),
        rows.map((r) => r.afterQty ?? null),
        rows.map((r) => r.unitCostVnd ?? 0),
        rows.map((r) => r.totalValueVnd ?? 0),
        rows.map((r) => r.wacAfterVnd ?? 0),
        rows.map((r) => r.batchCode ?? null),
        rows.map((r) => r.reason),
        rows.map((r) => r.referenceType ?? null),
        rows.map((r) => r.referenceId),
        rows.map((r) => r.actorId ?? null),
        rows.map((r) => r.note),
      ],
    );
  }

  private async resolveSkuForMutation(
    tx: AtelierDbExecutor,
    rawSku: string,
  ): Promise<{ skuId: string; skuCode: string | null; productId: string; safetyThreshold: number }> {
    const trimmed = rawSku.trim();
    if (isValidUuid(trimmed)) {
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
      skuCode: byCode.rows[0].sku_code ?? String(trimmed).toUpperCase(),
      productId: byCode.rows[0].product_id,
      safetyThreshold: Number(byCode.rows[0].safety_threshold ?? 3),
    };
  }

  private mapWarehouseRow = mapWarehouseRow;

  private mapJoinedStockRow = mapJoinedStockRow;

  private buildStockLevelExtendedDto = buildStockLevelExtendedDto;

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
    return loadReservationItemsFromDb(executor ?? this.db, reservationId);
  }

  private async warmSkuCountersIfAbsent(skuIds: string[]): Promise<void> {
    const valid = skuIds.filter((id) => isValidUuid(id));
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
    const valid = [...new Set(skuIds.filter((id) => isValidUuid(id)))];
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
    if (!this.config.catalogServiceUrl || alerts.length === 0) return;
    await postInternalJsonNonFatal(
      `${this.config.catalogServiceUrl}/v1/catalog/internal/inventory-changed`,
      this.config.internalServiceSecret,
      { alerts },
      { correlationId, timeoutMs: 1500 },
    );
  }
}
