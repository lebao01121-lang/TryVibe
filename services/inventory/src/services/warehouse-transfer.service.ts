import * as crypto from 'node:crypto';
import { HttpStatus, Inject, Injectable, Optional } from '@nestjs/common';
import {
  ErrorCode,
  EVENT_NAMES,
  InventoryLedgerReason,
  isValidUuid,
  toIso,
} from '@atelier/contracts';
import { insertOutboxEvent, type AtelierDbExecutor } from '@atelier/db-client';
import { ApiDomainException } from '../common/api-exception';
import { INVENTORY_CONFIG_TOKEN, type InventoryConfig } from '../config/env';
import { InventoryDatabaseService } from '../infra/database.service';
import { InventoryRabbitMqService } from '../infra/rabbitmq.service';
import { InventoryRedisService } from '../infra/redis.service';
import {
  compareUuidAsc,
  computeMovingWacInbound,
  consumeFifoCostLotsTx,
  insertCostLotTx,
  insertInventoryLedgerRowTx,
  normalizeWarehouseCode,
  postInternalJsonNonFatal,
  upsertSkuValuationTx,
} from './inventory-accounting.util';

export type WarehouseTransferStatusValue =
  | 'DRAFT'
  | 'APPROVED'
  | 'IN_TRANSIT'
  | 'RECEIVED_PARTIAL'
  | 'COMPLETED'
  | 'CANCELLED';

interface WarehouseRow {
  id: string;
  code: string;
  name: string;
  is_active: boolean;
}

interface StockLevelRow {
  sku_id: string;
  warehouse_id: string;
  product_id: string;
  sku_code: string | null;
  available_qty: number | string;
  reserved_qty: number | string;
  committed_qty: number | string;
  in_transit_qty: number | string;
  damaged_qty: number | string;
  safety_threshold: number | string;
}

interface SkuValuationRow {
  sku_id: string;
  warehouse_id: string;
  on_hand_qty: number | string;
  weighted_avg_cost_vnd: number | string;
  total_inventory_value_vnd: number | string;
}

interface TransferredLotSnapshot {
  grnItemId: string | null;
  supplierId: string | null;
  batchCode: string;
  receivedAt: string;
  qty: number;
  remainingToReceive: number;
  landedUnitCostVnd: number;
}

interface TransferOrderJoinedRow {
  id: string;
  transfer_code: string;
  from_warehouse_id: string;
  from_warehouse_code: string;
  from_warehouse_name: string;
  to_warehouse_id: string;
  to_warehouse_code: string;
  to_warehouse_name: string;
  status: WarehouseTransferStatusValue;
  expected_arrival_date?: string | null;
  note: string | null;
  created_by: string | null;
  approved_by: string | null;
  approved_at: Date | string | null;
  dispatched_by: string | null;
  dispatched_at: Date | string | null;
  received_by: string | null;
  received_at: Date | string | null;
  cancelled_by: string | null;
  cancelled_at: Date | string | null;
  cancel_reason: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface TransferItemRow {
  id: string;
  transfer_order_id: string;
  sku_id: string;
  sku_code: string;
  product_id: string;
  requested_qty: number | string;
  dispatched_qty: number | string;
  received_accepted_qty: number | string;
  received_damaged_qty: number | string;
  unit_cost_vnd: number | string;
  batch_code: string | null;
  lot_allocations_jsonb: unknown;
}

export interface WarehouseTransferItemDto {
  id: string;
  transferOrderId: string;
  skuId: string;
  skuCode: string;
  productId: string;
  requestedQty: number;
  dispatchedQty: number;
  receivedQty: number;
  damagedQty: number;
  receivedAcceptedQty: number;
  receivedDamagedQty: number;
  remainingInTransitQty: number;
  unitCostVnd: number;
  totalValueVnd: number;
  lineValueVnd: number;
  batchCode: string | null;
}

export interface WarehouseTransferOrderDto {
  id: string;
  transferCode: string;
  fromWarehouseId: string;
  fromWarehouseCode: string;
  fromWarehouseName: string;
  toWarehouseId: string;
  toWarehouseCode: string;
  toWarehouseName: string;
  status: WarehouseTransferStatusValue;
  expectedArrivalDate: string | null;
  note: string | null;
  totalRequestedQty: number;
  totalDispatchedQty: number;
  totalReceivedQty: number;
  totalDamagedQty: number;
  totalReceivedAcceptedQty: number;
  totalReceivedDamagedQty: number;
  totalValueVnd: number;
  createdBy: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
  dispatchedBy: string | null;
  dispatchedAt: string | null;
  receivedBy: string | null;
  receivedAt: string | null;
  cancelledBy: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;
  items: WarehouseTransferItemDto[];
  createdAt: string;
  updatedAt: string;
}

export interface CreateTransferOrderInput {
  fromWarehouseCode: string;
  toWarehouseCode: string;
  expectedArrivalDate?: string | null;
  note?: string | null;
  items: Array<{
    skuId?: string;
    sku?: string;
    skuCode?: string;
    requestedQty: number;
  }>;
}

export interface ReceiveTransferOrderInput {
  note?: string | null;
  items?: Array<{
    transferItemId?: string;
    skuId?: string;
    skuCode?: string;
    acceptedQty: number;
    damagedQty?: number;
  }>;
}

function generateTransferCode(): string {
  const ymd = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const suffix = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `WTO-${ymd}-${suffix}`;
}

function parseLotSnapshots(raw: unknown): TransferredLotSnapshot[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === 'object'))
    .map((entry) => ({
      grnItemId: typeof entry.grnItemId === 'string' ? entry.grnItemId : null,
      supplierId: typeof entry.supplierId === 'string' ? entry.supplierId : null,
      batchCode: typeof entry.batchCode === 'string' ? entry.batchCode : 'TRANSFER-LOT',
      receivedAt: typeof entry.receivedAt === 'string' ? entry.receivedAt : new Date().toISOString(),
      qty: Math.max(0, Number(entry.qty ?? 0)),
      remainingToReceive: Math.max(0, Number(entry.remainingToReceive ?? entry.qty ?? 0)),
      landedUnitCostVnd: Math.max(0, Number(entry.landedUnitCostVnd ?? 0)),
    }));
}

@Injectable()
export class WarehouseTransferService {
  constructor(
    private readonly db: InventoryDatabaseService,
    private readonly redis: InventoryRedisService,
    @Optional()
    @Inject(INVENTORY_CONFIG_TOKEN)
    private readonly config?: InventoryConfig,
    @Optional()
    private readonly rabbitmq?: InventoryRabbitMqService,
  ) {}

  async listTransferOrders(filters?: {
    status?: string;
    fromWarehouseCode?: string;
    toWarehouseCode?: string;
    limit?: number;
  }): Promise<WarehouseTransferOrderDto[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filters?.status && filters.status.trim()) {
      params.push(filters.status.trim().toUpperCase());
      conditions.push(`wto.status = $${params.length}`);
    }
    if (filters?.fromWarehouseCode && filters.fromWarehouseCode.trim()) {
      params.push(normalizeWarehouseCode(filters.fromWarehouseCode));
      conditions.push(`UPPER(wf.code) = $${params.length}`);
    }
    if (filters?.toWarehouseCode && filters.toWarehouseCode.trim()) {
      params.push(normalizeWarehouseCode(filters.toWarehouseCode));
      conditions.push(`UPPER(wt.code) = $${params.length}`);
    }

    const limit = Math.min(Math.max(Number(filters?.limit ?? 100) || 100, 1), 300);
    params.push(limit);
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const res = await this.db.query<TransferOrderJoinedRow>(
      `SELECT wto.*,
              wf.code AS from_warehouse_code,
              wf.name AS from_warehouse_name,
              wt.code AS to_warehouse_code,
              wt.name AS to_warehouse_name
       FROM warehouse_transfer_orders wto
       INNER JOIN warehouses wf ON wf.id = wto.from_warehouse_id
       INNER JOIN warehouses wt ON wt.id = wto.to_warehouse_id
       ${whereClause}
       ORDER BY wto.created_at DESC
       LIMIT $${params.length}::int`,
      params,
    );

    const out: WarehouseTransferOrderDto[] = [];
    for (const row of res.rows) {
      out.push(await this.hydrateTransferOrder(row));
    }
    return out;
  }

  async getTransferOrderById(idOrCode: string): Promise<WarehouseTransferOrderDto> {
    const row = await this.fetchTransferOrderRow(idOrCode);
    if (!row) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy phiếu chuyển kho "${idOrCode}".`,
      );
    }
    return this.hydrateTransferOrder(row);
  }

  async createTransferOrder(
    input: CreateTransferOrderInput,
    opts?: { actorId?: string | null },
  ): Promise<WarehouseTransferOrderDto> {
    if (!input.items || input.items.length === 0) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Phiếu chuyển kho cần ít nhất 1 dòng SKU.',
      );
    }

    const fromCode = normalizeWarehouseCode(input.fromWarehouseCode);
    const toCode = normalizeWarehouseCode(input.toWarehouseCode);
    if (fromCode === toCode) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Kho xuất và kho nhận phải khác nhau.',
      );
    }

    return this.db.transaction(async (tx) => {
      const fromWh = await this.resolveActiveWarehouse(tx, fromCode, 'kho xuất');
      const toWh = await this.resolveActiveWarehouse(tx, toCode, 'kho nhận');

      // Merge duplicate SKUs
      const mergedBySkuId = new Map<
        string,
        { skuId: string; skuCode: string; productId: string; requestedQty: number }
      >();

      for (const raw of input.items) {
        const qty = Math.trunc(raw.requestedQty);
        if (!Number.isInteger(qty) || qty <= 0) {
          throw new ApiDomainException(
            HttpStatus.BAD_REQUEST,
            ErrorCode.VALIDATION_ERROR,
            'Số lượng yêu cầu chuyển kho (requestedQty) phải > 0.',
          );
        }
        const keyRaw = (raw.skuId ?? raw.sku ?? raw.skuCode ?? '').trim();
        if (!keyRaw) {
          throw new ApiDomainException(
            HttpStatus.BAD_REQUEST,
            ErrorCode.VALIDATION_ERROR,
            'Mỗi dòng chuyển kho cần có skuId hoặc skuCode.',
          );
        }
        const meta = await this.resolveSku(tx, keyRaw, raw.skuCode);
        const existing = mergedBySkuId.get(meta.skuId);
        if (existing) {
          existing.requestedQty += qty;
        } else {
          mergedBySkuId.set(meta.skuId, {
            skuId: meta.skuId,
            skuCode: meta.skuCode,
            productId: meta.productId,
            requestedQty: qty,
          });
        }
      }

      const transferId = crypto.randomUUID();
      const transferCode = generateTransferCode();

      await tx.query(
        `INSERT INTO warehouse_transfer_orders (
          id, transfer_code, from_warehouse_id, to_warehouse_id, status,
          expected_arrival_date, note, created_by, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, 'DRAFT', $5, $6, $7, NOW(), NOW())`,
        [
          transferId,
          transferCode,
          fromWh.id,
          toWh.id,
          input.expectedArrivalDate?.trim() || null,
          input.note?.trim() || null,
          opts?.actorId ?? null,
        ],
      );

      const sortedItems = [...mergedBySkuId.values()].sort((a, b) =>
        compareUuidAsc(a.skuId, b.skuId),
      );
      for (const item of sortedItems) {
        const valRes = await tx.query<{ weighted_avg_cost_vnd: number | string }>(
          `SELECT weighted_avg_cost_vnd
           FROM sku_valuations
           WHERE sku_id = $1 AND warehouse_id = $2
           LIMIT 1`,
          [item.skuId, fromWh.id],
        );
        const refUnitCost = Math.max(0, Number(valRes.rows[0]?.weighted_avg_cost_vnd ?? 0));

        await tx.query(
          `INSERT INTO warehouse_transfer_items (
            id, transfer_order_id, sku_id, sku_code, product_id,
            requested_qty, dispatched_qty, received_accepted_qty, received_damaged_qty,
            unit_cost_vnd, lot_allocations_jsonb
          ) VALUES ($1, $2, $3, $4, $5, $6::int, 0, 0, 0, $7::bigint, '[]'::jsonb)`,
          [
            crypto.randomUUID(),
            transferId,
            item.skuId,
            item.skuCode,
            item.productId,
            item.requestedQty,
            refUnitCost,
          ],
        );
      }

      const reloaded = await this.fetchTransferOrderRow(transferId, tx);
      if (!reloaded) {
        throw new Error('Failed to reload created transfer order');
      }
      return this.hydrateTransferOrder(reloaded, tx);
    });
  }

  async approveTransferOrder(
    idOrCode: string,
    opts?: { actorId?: string | null },
  ): Promise<WarehouseTransferOrderDto> {
    return this.db.transaction(async (tx) => {
      const order = await this.fetchTransferOrderRow(idOrCode, tx, true);
      if (!order) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy phiếu chuyển kho "${idOrCode}".`,
        );
      }

      if (order.status === 'APPROVED') {
        return this.hydrateTransferOrder(order, tx);
      }

      if (order.status !== 'DRAFT') {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Chỉ có thể duyệt phiếu chuyển kho ở trạng thái DRAFT (hiện tại: ${order.status}).`,
        );
      }

      await tx.query(
        `UPDATE warehouse_transfer_orders
         SET status = 'APPROVED',
             approved_by = $1,
             approved_at = NOW(),
             updated_at = NOW()
         WHERE id = $2`,
        [opts?.actorId ?? null, order.id],
      );

      const reloaded = await this.fetchTransferOrderRow(order.id, tx);
      return this.hydrateTransferOrder(reloaded!, tx);
    });
  }

  /**
   * Step 1 of 2-Step Warehouse Transfer: `APPROVED -> IN_TRANSIT`.
   * Locks source & dest `stock_levels` strictly ordered by `(sku_id ASC, warehouse_id ASC)`,
   * deducts source `available_qty`, increments destination `in_transit_qty`, moves FIFO cost lots
   * into the transfer item snapshot, and writes balanced `TRANSFER_IN_TRANSIT` ledger rows preserving source WAC.
   */
  async dispatchTransferOrder(
    idOrCode: string,
    opts?: { actorId?: string | null; actorEmail?: string | null; note?: string },
  ): Promise<WarehouseTransferOrderDto> {
    const outcome = await this.db.transaction(async (tx) => {
      const order = await this.fetchTransferOrderRow(idOrCode, tx, true);
      if (!order) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy phiếu chuyển kho "${idOrCode}".`,
        );
      }

      if (order.status !== 'APPROVED') {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Chỉ có thể xuất chuyển kho (dispatch) khi phiếu ở trạng thái APPROVED (hiện tại: ${order.status}).`,
        );
      }

      const itemsRes = await tx.query<TransferItemRow>(
        `SELECT * FROM warehouse_transfer_items
         WHERE transfer_order_id = $1
         ORDER BY sku_id ASC`,
        [order.id],
      );

      if (itemsRes.rows.length === 0) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'Phiếu chuyển kho không có dòng sản phẩm nào để xuất.',
        );
      }

      const affectedSkuIds: string[] = [];
      const skuAvailDeltaMap = new Map<
        string,
        { skuCode: string; deltaAvail: number; safetyThreshold: number }
      >();
      const sortedWhIds = [order.from_warehouse_id, order.to_warehouse_id].sort(compareUuidAsc);

      for (const item of itemsRes.rows) {
        const qty = Number(item.requested_qty);
        affectedSkuIds.push(item.sku_id);

        // Lock source & dest stock_levels in deterministic (sku_id, warehouse_id) order
        const stockRes = await tx.query<StockLevelRow>(
          `SELECT * FROM stock_levels
           WHERE sku_id = $1 AND warehouse_id = ANY($2::uuid[])
           ORDER BY sku_id ASC, warehouse_id ASC
           FOR UPDATE`,
          [item.sku_id, sortedWhIds],
        );

        const fromStock = stockRes.rows.find((r) => r.warehouse_id === order.from_warehouse_id) ?? null;
        const toStock = stockRes.rows.find((r) => r.warehouse_id === order.to_warehouse_id) ?? null;
        const fromAvailBefore = fromStock ? Number(fromStock.available_qty) : 0;

        if (!fromStock || fromAvailBefore < qty) {
          throw new ApiDomainException(
            HttpStatus.CONFLICT,
            ErrorCode.INSUFFICIENT_STOCK,
            `Tồn kho khả dụng tại ${order.from_warehouse_code} cho SKU ${item.sku_code} (${fromAvailBefore}) không đủ để xuất chuyển ${qty} sản phẩm.`,
            {
              skuId: item.sku_id,
              skuCode: item.sku_code,
              fromWarehouseCode: order.from_warehouse_code,
              requestedQty: qty,
              availableQty: fromAvailBefore,
            },
          );
        }

        // Lock valuations in deterministic warehouse_id ASC order
        const valsRes = await tx.query<SkuValuationRow>(
          `SELECT * FROM sku_valuations
           WHERE sku_id = $1 AND warehouse_id = ANY($2::uuid[])
           ORDER BY sku_id ASC, warehouse_id ASC
           FOR UPDATE`,
          [item.sku_id, sortedWhIds],
        );
        const fromVal = valsRes.rows.find((v) => v.warehouse_id === order.from_warehouse_id) ?? null;
        const toVal = valsRes.rows.find((v) => v.warehouse_id === order.to_warehouse_id) ?? null;

        const srcWac = fromVal ? Math.max(0, Number(fromVal.weighted_avg_cost_vnd)) : Math.max(0, Number(item.unit_cost_vnd));
        const transferValueVnd = qty * srcWac;
        const fromOnHandBefore = fromVal
          ? Number(fromVal.on_hand_qty)
          : fromAvailBefore + Number(fromStock.reserved_qty) + Number(fromStock.committed_qty);
        const fromTotalBefore = fromVal
          ? Number(fromVal.total_inventory_value_vnd)
          : fromOnHandBefore * srcWac;
        const fromOnHandAfter = Math.max(0, fromOnHandBefore - qty);
        const fromTotalAfter = Math.max(0, fromTotalBefore - transferValueVnd);
        const fromWacAfter =
          fromOnHandAfter > 0 ? Math.round(fromTotalAfter / fromOnHandAfter) : srcWac;

        const destWacOld = toVal ? Math.max(0, Number(toVal.weighted_avg_cost_vnd)) : 0;
        const destAvailBefore = toStock ? Number(toStock.available_qty) : 0;

        // Guarded deduct on source available_qty (Zero Negative Stock!)
        const debited = await tx.query<{ available_qty: number }>(
          `UPDATE stock_levels
           SET available_qty = available_qty - $1::int,
               version = version + 1,
               updated_at = NOW()
           WHERE sku_id = $2
             AND warehouse_id = $3
             AND available_qty >= $1::int
           RETURNING available_qty`,
          [qty, item.sku_id, order.from_warehouse_id],
        );
        if (debited.rows.length === 0) {
          throw new ApiDomainException(
            HttpStatus.CONFLICT,
            ErrorCode.INSUFFICIENT_STOCK,
            `Không thể trừ tồn kho xuất cho SKU ${item.sku_code} tại ${order.from_warehouse_code}.`,
          );
        }
        const fromAvailAfter = Number(debited.rows[0].available_qty);
        const prevMeta = skuAvailDeltaMap.get(item.sku_id);
        skuAvailDeltaMap.set(item.sku_id, {
          skuCode: item.sku_code,
          deltaAvail: (prevMeta?.deltaAvail ?? 0) - qty,
          safetyThreshold: Math.max(1, Number(fromStock.safety_threshold ?? 5)),
        });

        // Increment destination in_transit_qty (upsert if SKU row absent at destination)
        await tx.query(
          `INSERT INTO stock_levels (
            sku_id, warehouse_id, product_id, sku_code,
            available_qty, reserved_qty, committed_qty, in_transit_qty, damaged_qty,
            safety_threshold, version, updated_at
          ) VALUES ($1, $2, $3, $4, 0, 0, 0, $5::int, 0, $6::int, 1, NOW())
          ON CONFLICT (sku_id, warehouse_id) DO UPDATE SET
            in_transit_qty = stock_levels.in_transit_qty + EXCLUDED.in_transit_qty,
            sku_code = COALESCE(stock_levels.sku_code, EXCLUDED.sku_code),
            version = stock_levels.version + 1,
            updated_at = NOW()`,
          [
            item.sku_id,
            order.to_warehouse_id,
            item.product_id,
            item.sku_code,
            qty,
            Number(fromStock.safety_threshold ?? 3),
          ],
        );

        // Update source sku_valuations
        if (fromVal || srcWac > 0) {
          await upsertSkuValuationTx(tx, {
            skuId: item.sku_id,
            warehouseId: order.from_warehouse_id,
            onHandQty: fromOnHandAfter,
            weightedAvgCostVnd: fromWacAfter,
            totalInventoryValueVnd: fromTotalAfter,
          });
        }

        // Consume FIFO lots from source and store lot snapshots on transfer item for destination receive
        const consumedLots = await consumeFifoCostLotsTx(tx, {
          skuId: item.sku_id,
          warehouseId: order.from_warehouse_id,
          qty,
        });
        const movedLots: TransferredLotSnapshot[] = consumedLots.map((lot) => ({
          grnItemId: lot.grnItemId,
          supplierId: lot.supplierId,
          batchCode: lot.batchCode,
          receivedAt: lot.receivedAt,
          qty: lot.qty,
          remainingToReceive: lot.qty,
          landedUnitCostVnd: lot.landedUnitCostVnd,
        }));
        const primaryBatchCode = movedLots[0]?.batchCode ?? order.transfer_code;

        await tx.query(
          `UPDATE warehouse_transfer_items
           SET dispatched_qty = $1::int,
               unit_cost_vnd = $2::bigint,
               batch_code = $3,
               lot_allocations_jsonb = $4::jsonb
           WHERE id = $5`,
          [qty, srcWac, primaryBatchCode, JSON.stringify(movedLots), item.id],
        );

        const noteSuffix = opts?.note?.trim() ? ` — ${opts.note.trim()}` : '';
        await insertInventoryLedgerRowTx(tx, {
          skuId: item.sku_id,
          warehouseId: order.from_warehouse_id,
          deltaAvailable: -qty,
          balanceAvailableAfter: fromAvailAfter,
          beforeQty: fromAvailBefore,
          afterQty: fromAvailAfter,
          unitCostVnd: srcWac,
          totalValueVnd: -transferValueVnd,
          wacAfterVnd: fromWacAfter,
          batchCode: primaryBatchCode,
          reason: InventoryLedgerReason.TRANSFER_IN_TRANSIT,
          reasonCode: 'TRANSFER_DISPATCH',
          referenceType: 'WAREHOUSE_TRANSFER',
          referenceId: order.transfer_code,
          transferRef: order.transfer_code,
          actorId: opts?.actorId ?? null,
          actorEmail: opts?.actorEmail ?? null,
          note: `Xuất chuyển kho 2 bước ${order.transfer_code} (${order.from_warehouse_code} → ${order.to_warehouse_code}, -${qty})${noteSuffix}`,
        });

        await insertInventoryLedgerRowTx(tx, {
          skuId: item.sku_id,
          warehouseId: order.to_warehouse_id,
          deltaInTransit: qty,
          balanceAvailableAfter: destAvailBefore,
          beforeQty: destAvailBefore,
          afterQty: destAvailBefore,
          unitCostVnd: srcWac,
          totalValueVnd: 0,
          wacAfterVnd: destWacOld,
          batchCode: primaryBatchCode,
          reason: InventoryLedgerReason.TRANSFER_IN_TRANSIT,
          reasonCode: 'TRANSFER_IN_TRANSIT_DEST',
          referenceType: 'WAREHOUSE_TRANSFER',
          referenceId: order.transfer_code,
          transferRef: order.transfer_code,
          actorId: opts?.actorId ?? null,
          actorEmail: opts?.actorEmail ?? null,
          note: `Hàng đang luân chuyển đến ${order.to_warehouse_code} theo phiếu ${order.transfer_code} (+${qty} in_transit)${noteSuffix}`,
        });
      }

      await tx.query(
        `UPDATE warehouse_transfer_orders
         SET status = 'IN_TRANSIT',
             dispatched_by = $1,
             dispatched_at = NOW(),
             updated_at = NOW()
         WHERE id = $2`,
        [opts?.actorId ?? null, order.id],
      );

      const availabilityAlerts = await this.recordTransferAvailabilityChangesTx(tx, {
        warehouseId: order.from_warehouse_id,
        warehouseCode: order.from_warehouse_code,
        transferCode: order.transfer_code,
        skuMeta: skuAvailDeltaMap,
      });

      const reloaded = await this.fetchTransferOrderRow(order.id, tx);
      return {
        dto: await this.hydrateTransferOrder(reloaded!, tx),
        affectedSkuIds,
        availabilityAlerts,
      };
    });

    this.rabbitmq?.notifyOutboxNewEvent?.();
    await this.resyncRedisCountersFromDb(outcome.affectedSkuIds);
    await this.notifyCatalogAvailabilityChanged(
      outcome.availabilityAlerts,
      `transfer-dispatch:${outcome.dto.transferCode}`,
    );
    return outcome.dto;
  }

  /**
   * Step 2 of 2-Step Warehouse Transfer: `IN_TRANSIT | RECEIVED_PARTIAL -> RECEIVED_PARTIAL | COMPLETED`.
   * Deducts destination `in_transit_qty`, adds `acceptedQty` to `available_qty` & `damagedQty` to `damaged_qty`,
   * updates destination `sku_valuations` & FIFO `inventory_cost_lots`, and writes `TRANSFER_IN` ledger row!
   */
  async receiveTransferOrder(
    idOrCode: string,
    input: ReceiveTransferOrderInput,
    opts?: { actorId?: string | null; actorEmail?: string | null },
  ): Promise<WarehouseTransferOrderDto> {
    const outcome = await this.db.transaction(async (tx) => {
      const order = await this.fetchTransferOrderRow(idOrCode, tx, true);
      if (!order) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy phiếu chuyển kho "${idOrCode}".`,
        );
      }

      if (order.status !== 'IN_TRANSIT' && order.status !== 'RECEIVED_PARTIAL') {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Chỉ có thể nhận hàng cho phiếu chuyển kho ở trạng thái IN_TRANSIT hoặc RECEIVED_PARTIAL (hiện tại: ${order.status}).`,
        );
      }

      const itemsRes = await tx.query<TransferItemRow>(
        `SELECT * FROM warehouse_transfer_items
         WHERE transfer_order_id = $1
         ORDER BY sku_id ASC`,
        [order.id],
      );
      const itemById = new Map<string, TransferItemRow>();
      const itemBySkuId = new Map<string, TransferItemRow>();
      const itemBySkuCode = new Map<string, TransferItemRow>();
      for (const it of itemsRes.rows) {
        itemById.set(it.id, it);
        itemBySkuId.set(it.sku_id, it);
        itemBySkuCode.set(it.sku_code.toUpperCase(), it);
      }

      const rawLines: NonNullable<ReceiveTransferOrderInput['items']> =
        input.items && input.items.length > 0
          ? input.items
          : itemsRes.rows
              .map((it) => {
                const remaining =
                  Number(it.dispatched_qty) -
                  Number(it.received_accepted_qty) -
                  Number(it.received_damaged_qty);
                return {
                  transferItemId: it.id,
                  skuId: it.sku_id,
                  skuCode: it.sku_code,
                  acceptedQty: Math.max(0, remaining),
                  damagedQty: 0,
                };
              })
              .filter((line) => line.acceptedQty > 0);

      if (rawLines.length === 0) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'Không có dòng sản phẩm hợp lệ cần nhận trên phiếu chuyển kho.',
        );
      }

      const mergedByItemId = new Map<
        string,
        { item: TransferItemRow; acceptedQty: number; damagedQty: number }
      >();

      for (const line of rawLines) {
        const item =
          (line.transferItemId ? itemById.get(line.transferItemId) : undefined) ??
          (line.skuId ? itemBySkuId.get(line.skuId) : undefined) ??
          (line.skuCode ? itemBySkuCode.get(line.skuCode.trim().toUpperCase()) : undefined);

        if (!item) {
          throw new ApiDomainException(
            HttpStatus.BAD_REQUEST,
            ErrorCode.VALIDATION_ERROR,
            `Không tìm thấy dòng sản phẩm chuyển kho tương ứng (${line.transferItemId ?? line.skuId ?? line.skuCode ?? 'unknown'}).`,
          );
        }

        const acceptedQty = Math.trunc(line.acceptedQty);
        const damagedQty = Math.trunc(line.damagedQty ?? 0);
        if (acceptedQty < 0 || damagedQty < 0 || acceptedQty + damagedQty <= 0) {
          throw new ApiDomainException(
            HttpStatus.BAD_REQUEST,
            ErrorCode.VALIDATION_ERROR,
            `Số lượng nhận cho SKU ${item.sku_code} không hợp lệ (acceptedQty=${acceptedQty}, damagedQty=${damagedQty}).`,
          );
        }

        const prev = mergedByItemId.get(item.id);
        if (prev) {
          prev.acceptedQty += acceptedQty;
          prev.damagedQty += damagedQty;
        } else {
          mergedByItemId.set(item.id, { item, acceptedQty, damagedQty });
        }
      }

      const resolvedLines = [...mergedByItemId.values()];
      for (const entry of resolvedLines) {
        const { item, acceptedQty, damagedQty } = entry;
        const remainingInTransit =
          Number(item.dispatched_qty) -
          Number(item.received_accepted_qty) -
          Number(item.received_damaged_qty);

        if (acceptedQty + damagedQty > remainingInTransit) {
          throw new ApiDomainException(
            HttpStatus.BAD_REQUEST,
            ErrorCode.VALIDATION_ERROR,
            `Tổng số lượng nhận (${acceptedQty + damagedQty}) cho SKU ${item.sku_code} vượt quá số lượng đang luân chuyển (${remainingInTransit}).`,
          );
        }
      }

      resolvedLines.sort((a, b) => {
        const al = a.item.sku_id.toLowerCase();
        const bl = b.item.sku_id.toLowerCase();
        return al < bl ? -1 : al > bl ? 1 : a.item.sku_id < b.item.sku_id ? -1 : a.item.sku_id > b.item.sku_id ? 1 : 0;
      });

      const affectedSkuIds: string[] = [];
      const skuAvailDeltaMap = new Map<
        string,
        { skuCode: string; deltaAvail: number; safetyThreshold: number }
      >();
      for (const entry of resolvedLines) {
        const { item, acceptedQty, damagedQty } = entry;
        const totalLineQty = acceptedQty + damagedQty;
        const unitCostVnd = Math.max(0, Number(item.unit_cost_vnd));
        affectedSkuIds.push(item.sku_id);

        // Lock dest stock_levels & sku_valuations
        const destStockRes = await tx.query<StockLevelRow>(
          `SELECT * FROM stock_levels
           WHERE sku_id = $1 AND warehouse_id = $2
           FOR UPDATE`,
          [item.sku_id, order.to_warehouse_id],
        );
        const destStock = destStockRes.rows[0];
        if (!destStock || Number(destStock.in_transit_qty) < totalLineQty) {
          throw new ApiDomainException(
            HttpStatus.CONFLICT,
            ErrorCode.CONFLICT,
            `Tồn kho in_transit tại ${order.to_warehouse_code} cho SKU ${item.sku_code} không đủ để xác nhận nhận ${totalLineQty} sản phẩm.`,
          );
        }

        const destAvailBefore = Number(destStock.available_qty);
        const destReservedBefore = Number(destStock.reserved_qty);
        const destCommittedBefore = Number(destStock.committed_qty);

        const destValRes = await tx.query<SkuValuationRow>(
          `SELECT * FROM sku_valuations
           WHERE sku_id = $1 AND warehouse_id = $2
           FOR UPDATE`,
          [item.sku_id, order.to_warehouse_id],
        );
        const destVal = destValRes.rows[0] ?? null;
        const onHandOld = destVal
          ? Number(destVal.on_hand_qty)
          : destAvailBefore + destReservedBefore + destCommittedBefore;
        const wacOld = destVal ? Number(destVal.weighted_avg_cost_vnd) : 0;
        const totalValueOld = destVal ? Number(destVal.total_inventory_value_vnd) : onHandOld * wacOld;

        // Guarded update: deduct in_transit_qty, add acceptedQty to available_qty, damagedQty to damaged_qty
        const updatedStock = await tx.query<{ available_qty: number }>(
          `UPDATE stock_levels
           SET in_transit_qty = in_transit_qty - $1::int,
               available_qty = available_qty + $2::int,
               damaged_qty = damaged_qty + $3::int,
               version = version + 1,
               updated_at = NOW()
           WHERE sku_id = $4
             AND warehouse_id = $5
             AND in_transit_qty >= $1::int
           RETURNING available_qty`,
          [totalLineQty, acceptedQty, damagedQty, item.sku_id, order.to_warehouse_id],
        );
        if (updatedStock.rows.length === 0) {
          throw new ApiDomainException(
            HttpStatus.CONFLICT,
            ErrorCode.CONFLICT,
            `Không thể trừ in_transit_qty cho SKU ${item.sku_code} tại ${order.to_warehouse_code}.`,
          );
        }
        const destAvailAfter = Number(updatedStock.rows[0].available_qty);
        if (acceptedQty > 0) {
          const prevMeta = skuAvailDeltaMap.get(item.sku_id);
          skuAvailDeltaMap.set(item.sku_id, {
            skuCode: item.sku_code,
            deltaAvail: (prevMeta?.deltaAvail ?? 0) + acceptedQty,
            safetyThreshold: Math.max(1, Number(destStock.safety_threshold ?? 5)),
          });
        }

        const wacCalc = computeMovingWacInbound({
          onHandOld,
          wacOld,
          totalValueOld,
          inboundQty: acceptedQty,
          effectiveUnitCostVnd: unitCostVnd,
        });

        const lotSnapshots = parseLotSnapshots(item.lot_allocations_jsonb);
        if (acceptedQty > 0) {
          await upsertSkuValuationTx(tx, {
            skuId: item.sku_id,
            warehouseId: order.to_warehouse_id,
            onHandQty: wacCalc.newOnHandQty,
            weightedAvgCostVnd: wacCalc.newWeightedAvgCostVnd,
            totalInventoryValueVnd: wacCalc.newTotalValueVnd,
            touchInboundTimestamps: true,
          });

          // Recreate destination FIFO lots from moved lot snapshots preserving original received_at & batch_code
          let remainingToAllocate = acceptedQty;
          for (const snap of lotSnapshots) {
            if (remainingToAllocate <= 0) break;
            const take = Math.min(remainingToAllocate, snap.remainingToReceive);
            if (take <= 0) continue;
            await insertCostLotTx(tx, {
              skuId: item.sku_id,
              warehouseId: order.to_warehouse_id,
              grnItemId: snap.grnItemId,
              supplierId: snap.supplierId,
              batchCode: snap.batchCode,
              receivedAt: snap.receivedAt,
              qty: take,
              landedUnitCostVnd: snap.landedUnitCostVnd,
            });
            snap.remainingToReceive -= take;
            remainingToAllocate -= take;
          }

          if (remainingToAllocate > 0) {
            await insertCostLotTx(tx, {
              skuId: item.sku_id,
              warehouseId: order.to_warehouse_id,
              batchCode: item.batch_code ?? order.transfer_code,
              qty: remainingToAllocate,
              landedUnitCostVnd: unitCostVnd,
            });
          }
        }

        // Consume remainingToReceive for damagedQty too so snapshots stay consistent on partial receipts
        let remainingDmgSnap = damagedQty;
        for (const snap of lotSnapshots) {
          if (remainingDmgSnap <= 0) break;
          const take = Math.min(remainingDmgSnap, snap.remainingToReceive);
          snap.remainingToReceive -= take;
          remainingDmgSnap -= take;
        }

        await tx.query(
          `UPDATE warehouse_transfer_items
           SET received_accepted_qty = received_accepted_qty + $1::int,
               received_damaged_qty = received_damaged_qty + $2::int,
               lot_allocations_jsonb = $3::jsonb
           WHERE id = $4`,
          [acceptedQty, damagedQty, JSON.stringify(lotSnapshots), item.id],
        );

        const noteSuffix = input.note?.trim() ? ` — ${input.note.trim()}` : '';
        await insertInventoryLedgerRowTx(tx, {
          skuId: item.sku_id,
          warehouseId: order.to_warehouse_id,
          deltaAvailable: acceptedQty,
          deltaDamaged: damagedQty,
          deltaInTransit: -totalLineQty,
          balanceAvailableAfter: destAvailAfter,
          beforeQty: destAvailBefore,
          afterQty: destAvailAfter,
          unitCostVnd,
          totalValueVnd: wacCalc.inboundTotalValueVnd,
          wacAfterVnd: acceptedQty > 0 ? wacCalc.newWeightedAvgCostVnd : wacOld,
          batchCode: item.batch_code ?? order.transfer_code,
          reason: InventoryLedgerReason.TRANSFER_IN,
          reasonCode: 'TRANSFER_RECEIVE',
          referenceType: 'WAREHOUSE_TRANSFER',
          referenceId: order.transfer_code,
          transferRef: order.transfer_code,
          actorId: opts?.actorId ?? null,
          actorEmail: opts?.actorEmail ?? null,
          note: `Xác nhận nhận hàng chuyển kho ${order.transfer_code} tại ${order.to_warehouse_code}: đạt ${acceptedQty}, hỏng ${damagedQty}${noteSuffix}`,
        });
      }

      const updatedItemsRes = await tx.query<TransferItemRow>(
        'SELECT * FROM warehouse_transfer_items WHERE transfer_order_id = $1',
        [order.id],
      );
      const allCompleted = updatedItemsRes.rows.every(
        (it) =>
          Number(it.received_accepted_qty) + Number(it.received_damaged_qty) >=
          Number(it.dispatched_qty),
      );
      const nextStatus: WarehouseTransferStatusValue = allCompleted
        ? 'COMPLETED'
        : 'RECEIVED_PARTIAL';

      await tx.query(
        `UPDATE warehouse_transfer_orders
         SET status = $1,
             received_by = $2,
             received_at = NOW(),
             updated_at = NOW()
         WHERE id = $3`,
        [nextStatus, opts?.actorId ?? null, order.id],
      );

      const availabilityAlerts = await this.recordTransferAvailabilityChangesTx(tx, {
        warehouseId: order.to_warehouse_id,
        warehouseCode: order.to_warehouse_code,
        transferCode: order.transfer_code,
        skuMeta: skuAvailDeltaMap,
      });

      const reloaded = await this.fetchTransferOrderRow(order.id, tx);
      return {
        dto: await this.hydrateTransferOrder(reloaded!, tx),
        affectedSkuIds,
        availabilityAlerts,
      };
    });

    this.rabbitmq?.notifyOutboxNewEvent?.();
    await this.resyncRedisCountersFromDb(outcome.affectedSkuIds);
    await this.notifyCatalogAvailabilityChanged(
      outcome.availabilityAlerts,
      `transfer-receive:${outcome.dto.transferCode}`,
    );
    return outcome.dto;
  }

  async cancelTransferOrder(
    idOrCode: string,
    input?: { reason?: string },
    opts?: { actorId?: string | null },
  ): Promise<WarehouseTransferOrderDto> {
    return this.db.transaction(async (tx) => {
      const order = await this.fetchTransferOrderRow(idOrCode, tx, true);
      if (!order) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy phiếu chuyển kho "${idOrCode}".`,
        );
      }

      if (order.status !== 'DRAFT' && order.status !== 'APPROVED') {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Không thể hủy phiếu chuyển kho đang ở trạng thái ${order.status}.`,
        );
      }

      await tx.query(
        `UPDATE warehouse_transfer_orders
         SET status = 'CANCELLED',
             cancel_reason = $1,
             cancelled_by = $2,
             cancelled_at = NOW(),
             updated_at = NOW()
         WHERE id = $3`,
        [input?.reason?.trim() || null, opts?.actorId ?? null, order.id],
      );

      const reloaded = await this.fetchTransferOrderRow(order.id, tx);
      return this.hydrateTransferOrder(reloaded!, tx);
    });
  }

  private async fetchTransferOrderRow(
    idOrCode: string,
    executor?: AtelierDbExecutor,
    forUpdate = false,
  ): Promise<TransferOrderJoinedRow | null> {
    const runner = executor ?? this.db;
    const trimmed = idOrCode.trim();
    const isUuid = isValidUuid(trimmed);
    const lockClause = forUpdate ? 'FOR UPDATE OF wto' : '';
    const res = await runner.query<TransferOrderJoinedRow>(
      `SELECT wto.*,
              wf.code AS from_warehouse_code,
              wf.name AS from_warehouse_name,
              wt.code AS to_warehouse_code,
              wt.name AS to_warehouse_name
       FROM warehouse_transfer_orders wto
       INNER JOIN warehouses wf ON wf.id = wto.from_warehouse_id
       INNER JOIN warehouses wt ON wt.id = wto.to_warehouse_id
       WHERE ${isUuid ? 'wto.id = $1' : 'UPPER(wto.transfer_code) = UPPER($1)'}
       LIMIT 1
       ${lockClause}`,
      [trimmed],
    );
    return res.rows[0] ?? null;
  }

  private async hydrateTransferOrder(
    row: TransferOrderJoinedRow,
    executor?: AtelierDbExecutor,
  ): Promise<WarehouseTransferOrderDto> {
    const runner = executor ?? this.db;
    const itemsRes = await runner.query<TransferItemRow>(
      `SELECT * FROM warehouse_transfer_items
       WHERE transfer_order_id = $1
       ORDER BY sku_code ASC`,
      [row.id],
    );

    const items: WarehouseTransferItemDto[] = itemsRes.rows.map((it) => {
      const requestedQty = Number(it.requested_qty);
      const dispatchedQty = Number(it.dispatched_qty);
      const receivedAcceptedQty = Number(it.received_accepted_qty);
      const receivedDamagedQty = Number(it.received_damaged_qty);
      const unitCostVnd = Number(it.unit_cost_vnd);
      const effectiveQty = dispatchedQty > 0 ? dispatchedQty : requestedQty;
      const lineVal = effectiveQty * unitCostVnd;
      return {
        id: it.id,
        transferOrderId: it.transfer_order_id,
        skuId: it.sku_id,
        skuCode: it.sku_code,
        productId: it.product_id,
        requestedQty,
        dispatchedQty,
        receivedQty: receivedAcceptedQty,
        damagedQty: receivedDamagedQty,
        receivedAcceptedQty,
        receivedDamagedQty,
        remainingInTransitQty: Math.max(0, dispatchedQty - receivedAcceptedQty - receivedDamagedQty),
        unitCostVnd,
        totalValueVnd: lineVal,
        lineValueVnd: lineVal,
        batchCode: it.batch_code ?? null,
      };
    });

    const totalReceivedAcceptedQty = items.reduce((sum, it) => sum + it.receivedAcceptedQty, 0);
    const totalReceivedDamagedQty = items.reduce((sum, it) => sum + it.receivedDamagedQty, 0);

    return {
      id: row.id,
      transferCode: row.transfer_code,
      fromWarehouseId: row.from_warehouse_id,
      fromWarehouseCode: row.from_warehouse_code,
      fromWarehouseName: row.from_warehouse_name,
      toWarehouseId: row.to_warehouse_id,
      toWarehouseCode: row.to_warehouse_code,
      toWarehouseName: row.to_warehouse_name,
      status: row.status,
      expectedArrivalDate: row.expected_arrival_date ?? null,
      note: row.note ?? null,
      totalRequestedQty: items.reduce((sum, it) => sum + it.requestedQty, 0),
      totalDispatchedQty: items.reduce((sum, it) => sum + it.dispatchedQty, 0),
      totalReceivedQty: totalReceivedAcceptedQty,
      totalDamagedQty: totalReceivedDamagedQty,
      totalReceivedAcceptedQty,
      totalReceivedDamagedQty,
      totalValueVnd: items.reduce((sum, it) => sum + it.lineValueVnd, 0),
      createdBy: row.created_by ?? null,
      approvedBy: row.approved_by ?? null,
      approvedAt: row.approved_at ? toIso(row.approved_at) : null,
      dispatchedBy: row.dispatched_by ?? null,
      dispatchedAt: row.dispatched_at ? toIso(row.dispatched_at) : null,
      receivedBy: row.received_by ?? null,
      receivedAt: row.received_at ? toIso(row.received_at) : null,
      cancelledBy: row.cancelled_by ?? null,
      cancelledAt: row.cancelled_at ? toIso(row.cancelled_at) : null,
      cancelReason: row.cancel_reason ?? null,
      items,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  private async resolveActiveWarehouse(
    tx: AtelierDbExecutor,
    normalizedCode: string,
    label: string,
  ): Promise<WarehouseRow> {
    const res = await tx.query<WarehouseRow>(
      'SELECT id, code, name, is_active FROM warehouses WHERE UPPER(code) = $1 LIMIT 1',
      [normalizedCode],
    );
    if (res.rows.length === 0) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy ${label} "${normalizedCode}".`,
      );
    }
    if (!res.rows[0].is_active) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        `${label} "${res.rows[0].code}" hiện đang tạm ngưng hoạt động.`,
      );
    }
    return res.rows[0];
  }

  private async resolveSku(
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
          skuId: byId.rows[0].sku_id,
          skuCode: rawSkuCode?.trim() || byId.rows[0].sku_code || trimmed.slice(0, 12).toUpperCase(),
          productId: byId.rows[0].product_id,
        };
      }
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy SKU "${rawSku}" trong hệ thống tồn kho.`,
      );
    }

    const codeLookup = rawSkuCode?.trim() || trimmed;
    const byCode = await tx.query<{ sku_id: string; sku_code: string | null; product_id: string }>(
      'SELECT sku_id, sku_code, product_id FROM stock_levels WHERE UPPER(sku_code) = UPPER($1) LIMIT 1',
      [codeLookup],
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
      skuCode: byCode.rows[0].sku_code || codeLookup.toUpperCase(),
      productId: byCode.rows[0].product_id,
    };
  }

  private async resyncRedisCountersFromDb(skuIds: string[]): Promise<void> {
    const valid = [...new Set(skuIds.filter((id) => isValidUuid(id)))];
    if (valid.length === 0) return;
    const res = await this.db.query<{ sku_id: string; total_avail: number | string }>(
      `SELECT sku_id, COALESCE(SUM(available_qty), 0)::int AS total_avail
       FROM stock_levels
       WHERE sku_id = ANY($1::uuid[])
       GROUP BY sku_id`,
      [valid],
    );
    for (const row of res.rows) {
      await this.redis.setStockAvailable(row.sku_id, Number(row.total_avail));
    }
  }

  private async recordTransferAvailabilityChangesTx(
    tx: AtelierDbExecutor,
    params: {
      warehouseId: string;
      warehouseCode: string;
      transferCode: string;
      skuMeta: Map<string, { skuCode: string; deltaAvail: number; safetyThreshold: number }>;
    },
  ): Promise<Array<{ skuId: string; totalAvailable: number; safetyThreshold: number }>> {
    const validSkuIds = [...params.skuMeta.keys()].filter((id) => isValidUuid(id));
    if (validSkuIds.length === 0) return [];

    const totalsRes = await tx.query<{ sku_id: string; total_avail: number | string }>(
      `SELECT sku_id, COALESCE(SUM(available_qty), 0)::int AS total_avail
       FROM stock_levels
       WHERE sku_id = ANY($1::uuid[])
       GROUP BY sku_id`,
      [validSkuIds],
    );
    const totalMap = new Map(totalsRes.rows.map((r) => [r.sku_id, Number(r.total_avail)]));
    const alerts: Array<{ skuId: string; totalAvailable: number; safetyThreshold: number }> = [];
    const nowIso = new Date().toISOString();

    for (const [skuId, meta] of params.skuMeta.entries()) {
      if (!isValidUuid(skuId) || meta.deltaAvail === 0) continue;
      const afterTotal = Math.max(0, totalMap.get(skuId) ?? 0);
      const beforeTotal = Math.max(0, afterTotal - meta.deltaAvail);
      const safety = Math.max(1, meta.safetyThreshold);
      alerts.push({ skuId, totalAvailable: afterTotal, safetyThreshold: safety });

      const bucketOf = (qty: number): 'OUT' | 'LOW' | 'IN' =>
        qty <= 0 ? 'OUT' : qty <= safety ? 'LOW' : 'IN';
      if (bucketOf(beforeTotal) !== bucketOf(afterTotal)) {
        await insertOutboxEvent(tx, {
          aggregateType: 'stock_level',
          aggregateId: skuId,
          eventType: EVENT_NAMES.INVENTORY_STOCK_AVAILABILITY_CHANGED,
          routingKey: EVENT_NAMES.INVENTORY_STOCK_AVAILABILITY_CHANGED,
          correlationId: `transfer:${params.transferCode}`,
          traceparent: null,
          payload: {
            skuId,
            skuCode: meta.skuCode,
            warehouseId: params.warehouseId,
            warehouseCode: params.warehouseCode,
            availableQty: afterTotal,
            previousAvailableQty: beforeTotal,
            safetyThreshold: safety,
            inStock: afterTotal > 0,
            lowStock: afterTotal > 0 && afterTotal <= safety,
            source: 'WAREHOUSE_TRANSFER',
            referenceId: params.transferCode,
            occurredAt: nowIso,
          },
        });
      }
    }
    return alerts;
  }

  private async notifyCatalogAvailabilityChanged(
    alerts: Array<{ skuId: string; totalAvailable: number; safetyThreshold: number }>,
    correlationId: string,
  ): Promise<void> {
    if (!this.config?.catalogServiceUrl || alerts.length === 0) return;
    await postInternalJsonNonFatal(
      `${this.config.catalogServiceUrl}/v1/catalog/internal/inventory-changed`,
      this.config.internalServiceSecret,
      { alerts },
      { correlationId, timeoutMs: 1500 },
    );
  }
}
