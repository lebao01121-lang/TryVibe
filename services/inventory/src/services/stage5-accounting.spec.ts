import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ErrorCode,
  EVENT_NAMES,
  InventoryLedgerReason,
  InventoryValuationsResponseDtoSchema,
  OutboundShipResponseSchema,
  PurchaseOrderCreatedSource,
  PurchaseOrderStatus,
  StockCardResponseDtoSchema,
  WarehouseType,
} from '@atelier/contracts';
import {
  createIsolatedPgClient,
  OutboxRelayRunner,
  type AtelierDbClient,
  type OutboxPublishMessage,
} from '@atelier/db-client';
import type { InventoryConfig } from '../config/env';
import { seedInventoryDatabase } from '../db/seed';
import type { InventoryDatabaseService } from '../infra/database.service';
import { InventoryOutboxEventsWorker } from '../infra/outbox-events.worker';
import type { InventoryRabbitMqService } from '../infra/rabbitmq.service';
import type { InventoryRedisService } from '../infra/redis.service';
import { allocateGrnLandedCosts } from './inventory-accounting.util';
import { InventoryService } from './inventory.service';
import { ProcurementService } from './procurement.service';

const SUP_A_ID = '51111111-1111-4111-8111-111111111101';
const WH_CENTRAL_ID = '52222222-2222-4222-8222-222222222201';
const WH_HN_ID = '52222222-2222-4222-8222-222222222202';
const SKU_BLAZER = '53333333-3333-4333-8333-333333333301';
const SKU_SILK = '53333333-3333-4333-8333-333333333302';
const PROD_BLAZER = '54444444-4444-4444-8444-444444444401';
const PROD_SILK = '54444444-4444-4444-8444-444444444402';

interface PgHarness {
  db: AtelierDbClient;
  dataDir: string;
  inventoryService: InventoryService;
  procurementService: ProcurementService;
  worker: InventoryOutboxEventsWorker;
}

describe('Stage 5 Inventory Accounting Engine (Real PGlite — DoD #1 & DoD #2)', () => {
  const activeHarnesses: PgHarness[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (activeHarnesses.length > 0) {
      const h = activeHarnesses.pop()!;
      await h.worker.shutdown();
      await h.db.close();
      fs.rmSync(h.dataDir, { recursive: true, force: true });
    }
  });

  async function createRealPgHarness(options?: { seedLegacyBeforeSchema?: boolean }): Promise<PgHarness> {
    const uniqueName = `inv_s5_${crypto.randomBytes(4).toString('hex')}`;
    const tempBase =
      process.env.TEMP || path.resolve(__dirname, '../../../../.project-data/tmp');

    const db = await createIsolatedPgClient({
      databaseUrl: `postgresql://svc_inventory:test@127.0.0.1:5432/${uniqueName}`,
      dbName: uniqueName,
      forcePglite: true,
      dataDirRoot: tempBase,
    });
    const dataDir = db.dataDir ?? path.join(tempBase, uniqueName);

    const schemaSql = fs.readFileSync(
      path.resolve(__dirname, '../db/schema.sql'),
      'utf8',
    );

    if (options?.seedLegacyBeforeSchema) {
      // Simulate pre-Stage 5 `.local-pgdata` legacy tables (single-PK processed_events + DA_HUY PO!)
      await db.exec(`
        CREATE TABLE warehouses (
          id UUID PRIMARY KEY,
          code VARCHAR(32) NOT NULL UNIQUE,
          name VARCHAR(160) NOT NULL,
          type VARCHAR(24) NOT NULL,
          province_code VARCHAR(32) NOT NULL,
          city VARCHAR(120) NOT NULL DEFAULT '',
          address TEXT,
          supports_2h_delivery BOOLEAN NOT NULL DEFAULT FALSE,
          priority INTEGER NOT NULL DEFAULT 10,
          is_active BOOLEAN NOT NULL DEFAULT TRUE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE suppliers (
          id UUID PRIMARY KEY,
          code VARCHAR(32) NOT NULL UNIQUE,
          name VARCHAR(160) NOT NULL,
          contact_email VARCHAR(255) NOT NULL,
          lead_time_days INTEGER NOT NULL DEFAULT 7,
          defect_rate_pct NUMERIC(5,2) NOT NULL DEFAULT 0,
          status VARCHAR(24) NOT NULL DEFAULT 'ACTIVE',
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE purchase_orders (
          id UUID PRIMARY KEY,
          po_number VARCHAR(32) NOT NULL UNIQUE,
          supplier_id UUID NOT NULL REFERENCES suppliers(id),
          warehouse_id UUID NOT NULL REFERENCES warehouses(id),
          status VARCHAR(32) NOT NULL CHECK (status IN ('NHAP_AI','CHO_NCC_XAC_NHAN','NCC_DA_XAC_NHAN','HOAN_TAT_MOT_PHAN','HOAN_TAT','DA_HUY','CANCELLED','SUPPLIER_REJECTED')),
          created_source VARCHAR(24) NOT NULL DEFAULT 'USER',
          expected_delivery_date VARCHAR(32) NOT NULL,
          confirmed_delivery_date VARCHAR(32),
          supplier_note TEXT,
          total_amount_vnd BIGINT NOT NULL DEFAULT 0,
          notes TEXT,
          rationale TEXT,
          created_by VARCHAR(64),
          approved_by VARCHAR(64),
          approved_at TIMESTAMPTZ,
          confirmed_by VARCHAR(64),
          confirmed_at TIMESTAMPTZ,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE processed_events (
          event_id VARCHAR(128) PRIMARY KEY,
          processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE outbox_events (
          id UUID PRIMARY KEY,
          event_name VARCHAR(120) NOT NULL,
          payload_jsonb JSONB NOT NULL,
          published BOOLEAN NOT NULL DEFAULT FALSE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `);
      await db.query(
        `INSERT INTO warehouses (id, code, name, type, province_code, city, priority)
         VALUES ($1, 'CENTRAL_WH', 'Kho Tổng', 'CENTRAL', 'HN', 'Hà Nội', 1)`,
        [WH_CENTRAL_ID],
      );
      await db.query(
        `INSERT INTO suppliers (id, code, name, contact_email, lead_time_days, defect_rate_pct)
         VALUES ($1, 'SUP-LEG', 'Legacy Supplier', 'leg@atelier.vn', 5, 0)`,
        [SUP_A_ID],
      );
      await db.query(
        `INSERT INTO purchase_orders (id, po_number, supplier_id, warehouse_id, status, expected_delivery_date)
         VALUES ($1, 'PO-LEG-001', $2, $3, 'DA_HUY', '2026-12-01')`,
        [crypto.randomUUID(), SUP_A_ID, WH_CENTRAL_ID],
      );
      await db.query(
        `INSERT INTO processed_events (event_id) VALUES ('legacy-evt-1')`,
      );
    }

    // Run schema.sql TWICE to verify 100% idempotency on both fresh and legacy DBs
    await db.exec(schemaSql);
    await db.exec(schemaSql);

    await db.query(
      `INSERT INTO warehouses (id, code, name, type, province_code, city, priority, is_active)
       VALUES ($1, 'CENTRAL_WH', 'Kho Tổng Trung Tâm', $2, 'HN', 'Hà Nội', 1, TRUE)
       ON CONFLICT (code) DO NOTHING`,
      [WH_CENTRAL_ID, WarehouseType.CENTRAL],
    );
    await db.query(
      `INSERT INTO warehouses (id, code, name, type, province_code, city, priority, is_active)
       VALUES ($1, 'HN_ATELIER', 'Atelier Hà Nội', $2, 'HN', 'Hà Nội', 2, TRUE)
       ON CONFLICT (code) DO NOTHING`,
      [WH_HN_ID, WarehouseType.SHOWROOM],
    );
    await db.query(
      `INSERT INTO suppliers (id, code, name, contact_email, lead_time_days, payment_terms_days, defect_rate_pct, status, is_active)
       VALUES ($1, 'SUP-A-SILK', 'Xưởng Lụa Bảo Lộc', 'sup-a@atelier.vn', 5, 30, 0, 'ACTIVE', TRUE)
       ON CONFLICT (id) DO NOTHING`,
      [SUP_A_ID],
    );

    // Seed empty SKU metadata rows (0 stock, 0 valuation) so POs can reference SKU_BLAZER / SKU_SILK cleanly
    await db.query(
      `INSERT INTO stock_levels (sku_id, warehouse_id, product_id, sku_code, available_qty, reserved_qty, committed_qty, in_transit_qty, damaged_qty, safety_threshold)
       VALUES ($1, $2, $3, 'AT-BLZ-S5-M', 0, 0, 0, 0, 0, 3)
       ON CONFLICT (sku_id, warehouse_id) DO NOTHING`,
      [SKU_BLAZER, WH_CENTRAL_ID, PROD_BLAZER],
    );
    await db.query(
      `INSERT INTO stock_levels (sku_id, warehouse_id, product_id, sku_code, available_qty, reserved_qty, committed_qty, in_transit_qty, damaged_qty, safety_threshold)
       VALUES ($1, $2, $3, 'AT-SLK-S5-S', 0, 0, 0, 0, 0, 3)
       ON CONFLICT (sku_id, warehouse_id) DO NOTHING`,
      [SKU_SILK, WH_CENTRAL_ID, PROD_SILK],
    );

    const dbService = {
      isReady: () => true,
      query: db.query.bind(db),
      exec: db.exec.bind(db),
      transaction: db.transaction.bind(db),
    } as unknown as InventoryDatabaseService;

    const redis = {
      atomicReserve: vi.fn(async () => ({ status: 'UNAVAILABLE' as const })),
      atomicRelease: vi.fn(async () => true),
      setStockIfAbsent: vi.fn(async () => true),
      setStockAvailable: vi.fn(async () => true),
    } as unknown as InventoryRedisService;

    const rabbitmq = {
      publishDomainEvent: vi.fn(async () => true),
    } as unknown as InventoryRabbitMqService;

    const config: InventoryConfig = {
      serviceName: '@atelier/inventory',
      boundedContext: 'inventory',
      port: 4004,
      nodeEnv: 'test',
      repoRoot: '.',
      database: {
        envVar: 'INVENTORY_DATABASE_URL',
        url: 'postgresql://localhost/inventory_db',
        configured: false,
        targetDatabase: uniqueName,
        host: '127.0.0.1',
        port: 5432,
      },
      redis: { url: 'redis://127.0.0.1:6379', configured: false },
      rabbitmq: { url: 'amqp://127.0.0.1:5672', configured: false },
      internalServiceSecret: 'test-secret',
      authCustomerServiceUrl: '',
      notifyReviewServiceUrl: '',
      catalogServiceUrl: '',
      allowedOrigins: [],
      expireSweepIntervalMs: 60_000,
      infra: { redisConfigured: false, rabbitmqConfigured: false },
    };

    const inventoryService = new InventoryService(config, dbService, redis, rabbitmq);
    const procurementService = new ProcurementService(config, dbService, redis, rabbitmq);
    const worker = new InventoryOutboxEventsWorker(config, dbService, inventoryService);

    const harness: PgHarness = {
      db,
      dataDir,
      inventoryService,
      procurementService,
      worker,
    };
    activeHarnesses.push(harness);
    return harness;
  }

  it('idempotently upgrades legacy DA_HUY -> CANCELLED and composite PK processed_events(consumer_group, event_id)', async () => {
    const { db } = await createRealPgHarness({ seedLegacyBeforeSchema: true });

    const poRes = await db.query<{ status: string }>(
      "SELECT status FROM purchase_orders WHERE po_number = 'PO-LEG-001'",
    );
    expect(poRes.rows[0]?.status).toBe(PurchaseOrderStatus.CANCELLED);

    // DA_HUY is no longer permitted by CHECK constraint
    await expect(
      db.query(
        `INSERT INTO purchase_orders (id, po_number, supplier_id, warehouse_id, status, expected_delivery_date)
         VALUES ($1, 'PO-BAD-DAHUY', $2, $3, 'DA_HUY', '2026-12-01')`,
        [crypto.randomUUID(), SUP_A_ID, WH_CENTRAL_ID],
      ),
    ).rejects.toThrow();

    // Composite PK allows same event_id across two distinct consumer groups, blocks duplicate within same group
    await db.query(
      `INSERT INTO processed_events (consumer_group, event_id) VALUES ('group-a', 'evt-shared-1')`,
    );
    await db.query(
      `INSERT INTO processed_events (consumer_group, event_id) VALUES ('group-b', 'evt-shared-1')`,
    );
    await expect(
      db.query(
        `INSERT INTO processed_events (consumer_group, event_id) VALUES ('group-a', 'evt-shared-1')`,
      ),
    ).rejects.toThrow();
  }, 90_000);

  it('allocates GRN landed cost proportionally with 100% exact remainder on largest line', () => {
    const allocated = allocateGrnLandedCosts(
      [
        { key: 'line-a', acceptedQty: 3, poUnitCostVnd: 100_000 }, // base 300k
        { key: 'line-b', acceptedQty: 7, poUnitCostVnd: 100_000 }, // base 700k (largest)
      ],
      100_001, // odd VND total landed cost!
    );
    const a = allocated.get('line-a')!;
    const b = allocated.get('line-b')!;
    expect(a.allocatedLandedCostVnd + b.allocatedLandedCostVnd).toBe(100_001);
    expect(b.allocatedLandedCostVnd).toBeGreaterThan(a.allocatedLandedCostVnd);
  });

  it('DoD #1: closed-loop PO -> Confirm -> GRN+LandedCost -> Moving WAC & FIFO Lots -> Reserve -> Commit -> OUTBOUND_SHIP -> RMA Restock = 0 qty variance & 0 VND value variance + non-null supplierBatchCode', async () => {
    const { db, inventoryService, procurementService, worker } = await createRealPgHarness();

    // 1. Create PO (multi-SKU: 10 x SKU_BLAZER @ 500,000 + 5 x SKU_SILK @ 1,000,000)
    const po1 = await procurementService.createPurchaseOrder(
      {
        supplierId: SUP_A_ID,
        warehouseCode: 'CENTRAL_WH',
        expectedDeliveryDate: '2026-12-05',
        createdSource: PurchaseOrderCreatedSource.USER,
        items: [
          { skuId: SKU_BLAZER, skuCode: 'AT-BLZ-S5-M', orderedQty: 10, unitCostVnd: 500_000 },
          { skuId: SKU_SILK, skuCode: 'AT-SLK-S5-S', orderedQty: 5, unitCostVnd: 1_000_000 },
        ],
      },
      { forceAiDraft: false, actorId: 'wh-mgr-1', correlationId: 'corr-dod1-po1' },
    );
    expect(po1.status).toBe(PurchaseOrderStatus.CHO_NCC_XAC_NHAN);

    // 2. Supplier confirms PO -> NCC_DA_XAC_NHAN
    const confirmedPo1 = await procurementService.confirmPartnerPurchaseOrder(
      SUP_A_ID,
      po1.id,
      { confirmedDeliveryDate: '2026-12-06' },
      { actorId: 'sup-a-user', correlationId: 'corr-dod1-conf1' },
    );
    expect(confirmedPo1.status).toBe(PurchaseOrderStatus.NCC_DA_XAC_NHAN);

    const po1Blazer = confirmedPo1.items.find((i) => i.skuId === SKU_BLAZER)!;
    const po1Silk = confirmedPo1.items.find((i) => i.skuId === SKU_SILK)!;

    // 3. GRN #1 with Landed Cost = 400,000 VND (freight 200k + importDuty 100k + packaging 60k + other 40k)
    //    SKU_BLAZER: received 12, accepted 10, rejected 2 (base = 5,000,000 -> 50% share = 200,000 -> +20,000/unit -> Effective Unit Cost = 520,000!)
    //    SKU_SILK:   received 5,  accepted 5,  rejected 0 (base = 5,000,000 -> 50% share = 200,000 -> +40,000/unit -> Effective Unit Cost = 1,040,000!)
    const grn1 = await procurementService.createGoodsReceipt(
      {
        poId: po1.id,
        warehouseCode: 'CENTRAL_WH',
        freightCostVnd: 200_000,
        importDutyVnd: 100_000,
        packagingCostVnd: 60_000,
        otherLandedCostVnd: 40_000,
        items: [
          {
            poItemId: po1Blazer.id,
            skuId: SKU_BLAZER,
            receivedQty: 12,
            acceptedQty: 10,
            rejectedDefectQty: 2,
            batchCode: 'LOT-BLZ-001',
          },
          {
            poItemId: po1Silk.id,
            skuId: SKU_SILK,
            receivedQty: 5,
            acceptedQty: 5,
            rejectedDefectQty: 0,
            batchCode: 'LOT-SLK-001',
          },
        ],
      },
      { actorId: 'wh-mgr-1', correlationId: 'corr-dod1-grn1' },
    );

    expect(grn1.poStatus).toBe(PurchaseOrderStatus.HOAN_TAT);
    expect(grn1.freightCostVnd).toBe(200_000);
    expect(grn1.importDutyVnd).toBe(100_000);
    expect(grn1.packagingCostVnd).toBe(60_000);
    expect(grn1.otherLandedCostVnd).toBe(40_000);

    // Verify B9: delta_damaged = 2 recorded in inventory_ledger AND suppliers.defect_rate_pct auto-recomputed (2 / 17 = 11.76%)
    const grn1Ledger = await db.query<{
      delta_available: number;
      delta_damaged: number;
      unit_cost_vnd: string;
      total_value_vnd: string;
      wac_after_vnd: string;
      batch_code: string;
    }>(
      `SELECT delta_available, delta_damaged, unit_cost_vnd, total_value_vnd, wac_after_vnd, batch_code
       FROM inventory_ledger
       WHERE sku_id = $1 AND reason = 'GRN_INBOUND'`,
      [SKU_BLAZER],
    );
    expect(grn1Ledger.rows).toHaveLength(1);
    expect(Number(grn1Ledger.rows[0].delta_available)).toBe(10);
    expect(Number(grn1Ledger.rows[0].delta_damaged)).toBe(2);
    expect(Number(grn1Ledger.rows[0].unit_cost_vnd)).toBe(520_000);
    expect(Number(grn1Ledger.rows[0].total_value_vnd)).toBe(5_200_000);
    expect(Number(grn1Ledger.rows[0].wac_after_vnd)).toBe(520_000);
    expect(grn1Ledger.rows[0].batch_code).toBe('LOT-BLZ-001');

    const supAfterGrn1 = await db.query<{ defect_rate_pct: string }>(
      'SELECT defect_rate_pct FROM suppliers WHERE id = $1',
      [SUP_A_ID],
    );
    expect(Number(supAfterGrn1.rows[0].defect_rate_pct)).toBeCloseTo(11.76, 2);

    // Verify inventory.wac.updated outbox event written in SAME tx & relayable by OutboxRelayRunner
    const publishedMessages: OutboxPublishMessage[] = [];
    const relay = new OutboxRelayRunner({
      db,
      publishFn: async (msg) => {
        publishedMessages.push(msg);
      },
    });
    const flushRes = await relay.flushOnce();
    expect(flushRes.published).toBeGreaterThanOrEqual(3); // 2 x inventory.wac.updated + 1 x inventory.stock.replenished
    const blazerWacMsg = publishedMessages.find(
      (m) => m.routingKey === EVENT_NAMES.INVENTORY_WAC_UPDATED && m.aggregateId === SKU_BLAZER,
    );
    expect(blazerWacMsg).toBeDefined();
    expect(blazerWacMsg?.payload.weightedAvgCostVnd).toBe(520_000);

    // 4. Second PO & GRN #2 at higher cost (10 x SKU_BLAZER @ 580,000 + 200,000 freight -> 600,000/unit)
    //    Moving WAC = (10 * 520,000 + 10 * 600,000) / 20 = 11,200,000 / 20 = 560,000 VND!
    const po2 = await procurementService.createPurchaseOrder(
      {
        supplierId: SUP_A_ID,
        warehouseCode: 'CENTRAL_WH',
        expectedDeliveryDate: '2026-12-08',
        createdSource: PurchaseOrderCreatedSource.USER,
        items: [{ skuId: SKU_BLAZER, skuCode: 'AT-BLZ-S5-M', orderedQty: 10, unitCostVnd: 580_000 }],
      },
      { forceAiDraft: false, actorId: 'wh-mgr-1', correlationId: 'corr-dod1-po2' },
    );
    await procurementService.confirmPartnerPurchaseOrder(
      SUP_A_ID,
      po2.id,
      { confirmedDeliveryDate: '2026-12-09' },
      { actorId: 'sup-a-user', correlationId: 'corr-dod1-conf2' },
    );
    await procurementService.createGoodsReceipt(
      {
        poId: po2.id,
        warehouseCode: 'CENTRAL_WH',
        freightCostVnd: 200_000,
        importDutyVnd: 0,
        packagingCostVnd: 0,
        otherLandedCostVnd: 0,
        items: [
          {
            poItemId: po2.items[0].id,
            skuId: SKU_BLAZER,
            receivedQty: 10,
            acceptedQty: 10,
            rejectedDefectQty: 0,
            batchCode: 'LOT-BLZ-002',
          },
        ],
      },
      { actorId: 'wh-mgr-1', correlationId: 'corr-dod1-grn2' },
    );

    const valAfterGrn2 = await inventoryService.getValuations({ skuId: SKU_BLAZER });
    expect(InventoryValuationsResponseDtoSchema.safeParse(valAfterGrn2).success).toBe(true);
    expect(valAfterGrn2.items[0].onHandQty).toBe(20);
    expect(valAfterGrn2.items[0].weightedAvgCostVnd).toBe(560_000);
    expect(valAfterGrn2.items[0].totalInventoryValueVnd).toBe(11_200_000);
    expect(valAfterGrn2.fifoLots).toHaveLength(2);

    // 5. Order Reserve (12 units) -> Commit -> OUTBOUND_SHIP (12 units)
    //    FIFO consumes ALL 10 from LOT-BLZ-001 + 2 from LOT-BLZ-002!
    //    COGS = 12 * 560,000 = 6,720,000 VND; remaining on-hand = 8 units, value = 4,480,000 VND!
    const orderId = 'ORD-S5-DOD1-001';
    const shipmentId = 'SHP-S5-DOD1-001';

    await inventoryService.reserveStock(
      {
        idempotencyKey: `res:${orderId}`,
        referenceId: orderId,
        reservationType: 'CHECKOUT',
        ttlSeconds: 900,
        items: [{ skuId: SKU_BLAZER, qty: 12 }],
      },
      'corr-dod1-res',
    );
    await inventoryService.commitReservation(orderId);

    const stockBeforeShip = await db.query<{ available_qty: number; reserved_qty: number; committed_qty: number }>(
      'SELECT available_qty, reserved_qty, committed_qty FROM stock_levels WHERE sku_id = $1 AND warehouse_id = $2',
      [SKU_BLAZER, WH_CENTRAL_ID],
    );
    expect(Number(stockBeforeShip.rows[0].available_qty)).toBe(8);
    expect(Number(stockBeforeShip.rows[0].reserved_qty)).toBe(0);
    expect(Number(stockBeforeShip.rows[0].committed_qty)).toBe(12);

    const shipRes = await inventoryService.outboundShip({
      orderId,
      orderCode: orderId,
      shipmentId,
      items: [{ skuId: SKU_BLAZER, qty: 12, orderItemId: 'oi-1' }],
    });
    expect(OutboundShipResponseSchema.safeParse(shipRes).success).toBe(true);
    expect(shipRes.idempotentReplay).toBe(false);
    expect(shipRes.totalShippedQty).toBe(12);
    expect(shipRes.totalCogsVnd).toBe(6_720_000);
    expect(shipRes.items[0].unitCostSnapshotVnd).toBe(560_000);
    expect(shipRes.items[0].cogsTotalVnd).toBe(6_720_000);
    expect(shipRes.items[0].supplierBatchCode).toBe('LOT-BLZ-001'); // Non-null oldest FIFO batch!
    expect(shipRes.items[0].consumedLots).toHaveLength(2);
    expect(shipRes.items[0].consumedLots[0]).toMatchObject({ batchCode: 'LOT-BLZ-001', qty: 10 });
    expect(shipRes.items[0].consumedLots[1]).toMatchObject({ batchCode: 'LOT-BLZ-002', qty: 2 });

    // B1 Check: committed_qty MUST drop to EXACT 0 after OUTBOUND_SHIP!
    const stockAfterShip = await db.query<{ available_qty: number; reserved_qty: number; committed_qty: number }>(
      'SELECT available_qty, reserved_qty, committed_qty FROM stock_levels WHERE sku_id = $1 AND warehouse_id = $2',
      [SKU_BLAZER, WH_CENTRAL_ID],
    );
    expect(Number(stockAfterShip.rows[0].committed_qty)).toBe(0);
    expect(Number(stockAfterShip.rows[0].available_qty)).toBe(8);

    // Idempotent replay via direct HTTP AND via RabbitMQ order.shipped consumer MUST NOT double-decrement!
    const shipReplay = await inventoryService.outboundShip({
      orderId,
      orderCode: orderId,
      shipmentId,
      items: [{ skuId: SKU_BLAZER, qty: 12 }],
    });
    expect(shipReplay.idempotentReplay).toBe(true);
    expect(shipReplay.totalCogsVnd).toBe(6_720_000);

    const mqShipOutcome = await worker.handleDomainEvent({
      eventId: 'evt-order-shipped-1',
      routingKey: EVENT_NAMES.ORDER_SHIPPED,
      payload: {
        orderId,
        orderCode: orderId,
        shipmentId,
        items: [{ skuId: SKU_BLAZER, qty: 12 }],
        shippedAt: new Date().toISOString(),
      },
    });
    expect(mqShipOutcome.processed).toBe(true);
    // Duplicate MQ delivery suppressed by processed_events
    const mqShipDup = await worker.handleDomainEvent({
      eventId: 'evt-order-shipped-1',
      routingKey: EVENT_NAMES.ORDER_SHIPPED,
      payload: {
        orderId,
        orderCode: orderId,
        shipmentId,
        items: [{ skuId: SKU_BLAZER, qty: 12 }],
        shippedAt: new Date().toISOString(),
      },
    });
    expect(mqShipDup.duplicate).toBe(true);

    // 6. RMA Restock (2 units restockable = true at frozen unit_cost_snapshot_vnd = 560,000) via rma.qc_completed event
    //    AND 1 unit non-restockable (shrinkage -> damaged_qty += 1, SHRINKAGE_WRITE_OFF)
    const rmaRestockEvt = await worker.handleDomainEvent({
      eventId: 'evt-rma-restock-1',
      routingKey: EVENT_NAMES.RMA_QC_COMPLETED,
      payload: {
        rmaId: 'RMA-S5-001',
        orderId,
        warehouseCode: 'CENTRAL_WH',
        inspectorId: 'qc-staff-1',
        skuId: SKU_BLAZER,
        qty: 2,
        restockable: true,
        unitCostSnapshotVnd: 560_000,
        supplierBatchCode: 'LOT-BLZ-001',
        inspectedAt: new Date().toISOString(),
      },
    });
    expect(rmaRestockEvt.processed).toBe(true);

    // Duplicate HTTP rmaRestock for same rmaId MUST be idempotent replay (0 double-restock!)
    const rmaRestockDupHttp = await inventoryService.rmaRestock({
      rmaId: 'RMA-S5-001',
      orderId,
      skuId: SKU_BLAZER,
      qty: 2,
      restockable: true,
      warehouseCode: 'CENTRAL_WH',
      unitCostSnapshotVnd: 560_000,
      supplierBatchCode: 'LOT-BLZ-001',
    });
    expect(rmaRestockDupHttp.idempotentReplay).toBe(true);

    const rmaShrinkage = await inventoryService.rmaRestock({
      rmaId: 'RMA-S5-002',
      orderId,
      skuId: SKU_BLAZER,
      qty: 1,
      restockable: false,
      warehouseCode: 'CENTRAL_WH',
      unitCostSnapshotVnd: 560_000,
      supplierBatchCode: 'LOT-BLZ-001',
    });
    expect(rmaShrinkage.restockable).toBe(false);
    expect(rmaShrinkage.damagedQty).toBe(3); // 2 from GRN defect + 1 from RMA shrinkage!
    expect(rmaShrinkage.totalValueVnd).toBe(560_000);

    // 7. Verify Stock Card Equation = 100% BALANCED (0 qty variance & 0 VND value variance!)
    const stockCard = await inventoryService.getStockCard(SKU_BLAZER, {
      warehouseCode: 'CENTRAL_WH',
    });
    expect(StockCardResponseDtoSchema.safeParse(stockCard).success).toBe(true);
    expect(stockCard.balanced).toBe(true);
    expect(stockCard.openingQty).toBe(0);
    expect(stockCard.openingValueVnd).toBe(0);
    // 0 + 20 (GRN) + 2 (RMA_RESTOCK) - 12 (OUTBOUND_SHIP) = 10 units @ 560,000 = 5,600,000 VND!
    expect(stockCard.closingQty).toBe(10);
    expect(stockCard.closingValueVnd).toBe(5_600_000);
    expect(stockCard.weightedAvgCostVnd).toBe(560_000);
    expect(stockCard.currentStock).toEqual({
      availableQty: 10,
      reservedQty: 0,
      committedQty: 0,
      inTransitQty: 0,
      damagedQty: 3,
      onHandQty: 10,
    });
    expect(stockCard.equation).toMatchObject({
      openingQty: 0,
      grnInboundQty: 20,
      rmaRestockQty: 2,
      outboundShipQty: 12,
      computedClosingQty: 10,
      actualClosingQty: 10,
      qtyVariance: 0,
      valueVarianceVnd: 0,
    });

    // 8. Verify Valuations & FIFO aging buckets reflect exact remaining 10 units (2 restored LOT-BLZ-001 + 8 LOT-BLZ-002)
    const finalVals = await inventoryService.getValuations({ skuId: SKU_BLAZER });
    expect(finalVals.summary.totalOnHandQty).toBe(10);
    expect(finalVals.summary.totalCommittedQty).toBe(0);
    expect(finalVals.summary.totalDamagedQty).toBe(3);
    expect(finalVals.summary.totalInventoryValueVnd).toBe(5_600_000);
    expect(finalVals.fifoLots.reduce((s, l) => s + l.remainingQty, 0)).toBe(10);
    expect(finalVals.agingBuckets.find((b) => b.bucket === '0-30')?.qty).toBe(10);
  }, 90_000);

  it('DoD #2: guarantees committed_qty === 0 after CANCEL_RELEASE or OUTBOUND_SHIP, enforces Zero Negative Stock, and locks GRN against invalid PO statuses', async () => {
    const { db, inventoryService, procurementService, worker } = await createRealPgHarness();

    // Create AI Draft PO -> NHAP_AI -> GRN MUST throw 409 CONFLICT
    const aiPo = await procurementService.createPurchaseOrder(
      {
        supplierId: SUP_A_ID,
        warehouseCode: 'CENTRAL_WH',
        expectedDeliveryDate: '2026-12-10',
        createdSource: PurchaseOrderCreatedSource.AI_COPILOT,
        items: [{ skuId: SKU_BLAZER, skuCode: 'AT-BLZ-S5-M', orderedQty: 6, unitCostVnd: 500_000 }],
      },
      { forceAiDraft: true, actorId: 'ai', correlationId: 'corr-dod2-ai' },
    );
    await expect(
      procurementService.createGoodsReceipt(
        {
          poId: aiPo.id,
          warehouseCode: 'CENTRAL_WH',
          freightCostVnd: 0,
          importDutyVnd: 0,
          packagingCostVnd: 0,
          otherLandedCostVnd: 0,
          items: [
            {
              poItemId: aiPo.items[0].id,
              skuId: SKU_BLAZER,
              receivedQty: 6,
              acceptedQty: 6,
              rejectedDefectQty: 0,
              batchCode: 'B-AI',
            },
          ],
        },
        { correlationId: 'corr-bad-ai' },
      ),
    ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });

    // Submit -> CHO_NCC_XAC_NHAN -> GRN MUST STILL throw 409 CONFLICT!
    await procurementService.submitPurchaseOrder(aiPo.id, {
      actorId: 'admin',
      correlationId: 'corr-sub-dod2',
    });
    await expect(
      procurementService.createGoodsReceipt(
        {
          poId: aiPo.id,
          warehouseCode: 'CENTRAL_WH',
          freightCostVnd: 0,
          importDutyVnd: 0,
          packagingCostVnd: 0,
          otherLandedCostVnd: 0,
          items: [
            {
              poItemId: aiPo.items[0].id,
              skuId: SKU_BLAZER,
              receivedQty: 6,
              acceptedQty: 6,
              rejectedDefectQty: 0,
              batchCode: 'B-UNCONF',
            },
          ],
        },
        { correlationId: 'corr-bad-unconf' },
      ),
    ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });

    // Confirm PO -> NCC_DA_XAC_NHAN -> GRN succeeds and completes PO -> HOAN_TAT
    await procurementService.confirmPartnerPurchaseOrder(
      SUP_A_ID,
      aiPo.id,
      { confirmedDeliveryDate: '2026-12-11' },
      { actorId: 'sup-a', correlationId: 'corr-conf-dod2' },
    );
    const doneGrn = await procurementService.createGoodsReceipt(
      {
        poId: aiPo.id,
        warehouseCode: 'CENTRAL_WH',
        freightCostVnd: 0,
        importDutyVnd: 0,
        packagingCostVnd: 0,
        otherLandedCostVnd: 0,
        items: [
          {
            poItemId: aiPo.items[0].id,
            skuId: SKU_BLAZER,
            receivedQty: 6,
            acceptedQty: 6,
            rejectedDefectQty: 0,
            batchCode: 'B-OK-1',
          },
        ],
      },
      { correlationId: 'corr-grn-ok' },
    );
    expect(doneGrn.poStatus).toBe(PurchaseOrderStatus.HOAN_TAT);

    // GRN on already HOAN_TAT PO MUST throw 409 CONFLICT!
    await expect(
      procurementService.createGoodsReceipt(
        {
          poId: aiPo.id,
          warehouseCode: 'CENTRAL_WH',
          freightCostVnd: 0,
          importDutyVnd: 0,
          packagingCostVnd: 0,
          otherLandedCostVnd: 0,
          items: [
            {
              poItemId: aiPo.items[0].id,
              skuId: SKU_BLAZER,
              receivedQty: 1,
              acceptedQty: 1,
              rejectedDefectQty: 0,
              batchCode: 'B-OVER',
            },
          ],
        },
        { correlationId: 'corr-bad-done' },
      ),
    ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });

    // Reserve 4 -> Commit 4 -> Cancel pre-ship via order.cancelled consumer -> committed_qty MUST return to 0!
    const cancelOrderId = 'ORD-S5-CANCEL-001';
    await inventoryService.reserveStock(
      {
        idempotencyKey: `res:${cancelOrderId}`,
        referenceId: cancelOrderId,
        reservationType: 'CHECKOUT',
        ttlSeconds: 900,
        items: [{ skuId: SKU_BLAZER, qty: 4 }],
      },
      'corr-can-res',
    );
    await inventoryService.commitReservation(cancelOrderId);

    const midStock = await db.query<{ available_qty: number; committed_qty: number }>(
      'SELECT available_qty, committed_qty FROM stock_levels WHERE sku_id = $1 AND warehouse_id = $2',
      [SKU_BLAZER, WH_CENTRAL_ID],
    );
    expect(Number(midStock.rows[0].available_qty)).toBe(2);
    expect(Number(midStock.rows[0].committed_qty)).toBe(4);

    // Cannot auto-expire a committed reservation
    await expect(
      inventoryService.releaseReservation(cancelOrderId, {
        reason: InventoryLedgerReason.RELEASE_EXPIRED,
      }),
    ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });

    // Cancel via order.cancelled consumer
    const cancelEvt = await worker.handleDomainEvent({
      eventId: 'evt-cancel-committed-1',
      routingKey: EVENT_NAMES.ORDER_CANCELLED,
      payload: {
        orderId: cancelOrderId,
        orderCode: cancelOrderId,
        reason: 'Khách đổi ý trước khi đóng gói',
        wasPaid: true,
        cancelledAt: new Date().toISOString(),
      },
    });
    expect(cancelEvt.processed).toBe(true);

    const afterCancel = await db.query<{ available_qty: number; reserved_qty: number; committed_qty: number }>(
      'SELECT available_qty, reserved_qty, committed_qty FROM stock_levels WHERE sku_id = $1 AND warehouse_id = $2',
      [SKU_BLAZER, WH_CENTRAL_ID],
    );
    expect(Number(afterCancel.rows[0].available_qty)).toBe(6);
    expect(Number(afterCancel.rows[0].reserved_qty)).toBe(0);
    expect(Number(afterCancel.rows[0].committed_qty)).toBe(0);

    // Zero Negative Stock: OUTBOUND_SHIP exceeding committed_qty MUST throw 409 CONFLICT
    await expect(
      inventoryService.outboundShip({
        orderId: 'ORD-S5-OVERSHIP',
        items: [{ skuId: SKU_BLAZER, qty: 2, warehouseCode: 'CENTRAL_WH' }],
      }),
    ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });

    // Reserve 2 -> Commit 2 -> OUTBOUND_SHIP 2 -> subsequent CANCEL_RELEASE MUST throw 409 CONFLICT!
    const shipOrderId = 'ORD-S5-SHIP-LOCK';
    await inventoryService.reserveStock(
      {
        idempotencyKey: `res:${shipOrderId}`,
        referenceId: shipOrderId,
        reservationType: 'CHECKOUT',
        ttlSeconds: 900,
        items: [{ skuId: SKU_BLAZER, qty: 2 }],
      },
      'corr-lock-res',
    );
    await inventoryService.commitReservation(shipOrderId);
    await inventoryService.outboundShip({
      orderId: shipOrderId,
      shipmentId: 'SHP-LOCK-1',
      items: [{ skuId: SKU_BLAZER, qty: 2 }],
    });

    await expect(
      inventoryService.releaseReservation(shipOrderId, {
        reason: InventoryLedgerReason.CANCEL_RELEASE,
      }),
    ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });

    const finalCard = await inventoryService.getStockCard(SKU_BLAZER, {
      warehouseCode: 'CENTRAL_WH',
    });
    expect(finalCard.balanced).toBe(true);
    expect(finalCard.closingQty).toBe(4);
    expect(finalCard.currentStock?.committedQty).toBe(0);
  }, 90_000);

  it('bootstraps fresh inventory_db via schema.sql + seedInventoryDatabase (2x idempotent) with populated sku_valuations & balanced Stock Card', async () => {
    const uniqueName = `inv_seed_s5_${crypto.randomBytes(4).toString('hex')}`;
    const tempBase =
      process.env.TEMP || path.resolve(__dirname, '../../../../.project-data/tmp');
    const db = await createIsolatedPgClient({
      databaseUrl: `postgresql://svc_inventory:test@127.0.0.1:5432/${uniqueName}`,
      dbName: uniqueName,
      forcePglite: true,
      dataDirRoot: tempBase,
    });
    const dataDir = db.dataDir ?? path.join(tempBase, uniqueName);
    try {
      const schemaSql = fs.readFileSync(
        path.resolve(__dirname, '../db/schema.sql'),
        'utf8',
      );
      await db.exec(schemaSql);

      const firstSeed = await seedInventoryDatabase(db);
      expect(firstSeed.skipped).toBe(false);
      expect(firstSeed.skusCount).toBe(100);

      const secondSeed = await seedInventoryDatabase(db);
      expect(secondSeed.skipped).toBe(true);

      const valCountRes = await db.query<{ cnt: string | number }>(
        'SELECT COUNT(*)::int AS cnt FROM sku_valuations',
      );
      expect(Number(valCountRes.rows[0]?.cnt ?? 0)).toBeGreaterThanOrEqual(100);

      const lotCountRes = await db.query<{ cnt: string | number }>(
        'SELECT COUNT(*)::int AS cnt FROM inventory_cost_lots WHERE remaining_qty > 0',
      );
      expect(Number(lotCountRes.rows[0]?.cnt ?? 0)).toBeGreaterThan(0);
    } finally {
      await db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  }, 90_000);

  it('Audit Regression (INV-3 & INV-4): handles idempotent partial pre-ship CANCEL_RELEASE without committed_qty leak and multi-line same-SKU split-WH OUTBOUND_SHIP', async () => {
    const { db, inventoryService } = await createRealPgHarness();

    // Seed 2 units of SKU_BLAZER in CENTRAL_WH and 2 units in HN_ATELIER (total 4)
    await db.query(
      `UPDATE stock_levels
       SET available_qty = 2, reserved_qty = 0, committed_qty = 0
       WHERE sku_id = $1 AND warehouse_id = $2`,
      [SKU_BLAZER, WH_CENTRAL_ID],
    );
    await db.query(
      `INSERT INTO stock_levels (sku_id, warehouse_id, product_id, sku_code, available_qty, reserved_qty, committed_qty, in_transit_qty, damaged_qty, safety_threshold)
       VALUES ($1, $2, $3, 'AT-BLZ-S5-M', 2, 0, 0, 0, 0, 2)
       ON CONFLICT (sku_id, warehouse_id) DO UPDATE SET available_qty = 2, reserved_qty = 0, committed_qty = 0`,
      [SKU_BLAZER, WH_HN_ID, PROD_BLAZER],
    );
    await db.query(
      `INSERT INTO sku_valuations (sku_id, warehouse_id, on_hand_qty, weighted_avg_cost_vnd, total_inventory_value_vnd, last_grn_unit_cost_vnd)
       VALUES ($1, $2, 2, 500000, 1000000, 500000), ($1, $3, 2, 500000, 1000000, 500000)
       ON CONFLICT (sku_id, warehouse_id) DO UPDATE SET on_hand_qty = 2, weighted_avg_cost_vnd = 500000, total_inventory_value_vnd = 1000000`,
      [SKU_BLAZER, WH_CENTRAL_ID, WH_HN_ID],
    );

    const orderId = 'ORD-S5-SPLIT-PARTIAL-01';
    const resv = await inventoryService.reserveStock(
      {
        idempotencyKey: `res:${orderId}`,
        referenceId: orderId,
        reservationType: 'CHECKOUT',
        ttlSeconds: 900,
        items: [{ skuId: SKU_BLAZER, qty: 4 }],
      },
      'corr-split-resv',
    );
    expect(resv.items).toHaveLength(2);
    await inventoryService.commitReservation(orderId);

    // Partial pre-ship cancel of 1 unit from CENTRAL_WH (moves committed_qty -> available_qty, ZERO phantom stock!)
    const partialRel = await inventoryService.releaseReservation(
      orderId,
      {
        reason: InventoryLedgerReason.CANCEL_RELEASE,
        idempotencyKey: 'partial-cancel:ord-1:item-1:1',
        items: [{ skuId: SKU_BLAZER, qty: 1, warehouseCode: 'CENTRAL_WH' }],
      },
      'corr-partial-rel',
    );
    expect(partialRel.idempotentReplay).toBe(false);
    expect(partialRel.status).toBe('COMMITTED');
    expect(partialRel.items.reduce((s, it) => s + it.qty, 0)).toBe(3);

    // Idempotent replay with same key MUST NOT double-release!
    const replayRel = await inventoryService.releaseReservation(
      orderId,
      {
        reason: InventoryLedgerReason.CANCEL_RELEASE,
        idempotencyKey: 'partial-cancel:ord-1:item-1:1',
        items: [{ skuId: SKU_BLAZER, qty: 1, warehouseCode: 'CENTRAL_WH' }],
      },
      'corr-partial-rel-replay',
    );
    expect(replayRel.idempotentReplay).toBe(true);

    const centralMid = await db.query<{ available_qty: number; committed_qty: number }>(
      'SELECT available_qty, committed_qty FROM stock_levels WHERE sku_id = $1 AND warehouse_id = $2',
      [SKU_BLAZER, WH_CENTRAL_ID],
    );
    expect(Number(centralMid.rows[0].available_qty)).toBe(1);
    expect(Number(centralMid.rows[0].committed_qty)).toBe(1);

    // Multi-line same-SKU split-WH OUTBOUND_SHIP (2 lines for SKU_BLAZER without explicit warehouseCode: 1 + 2 = 3)
    const shipRes = await inventoryService.outboundShip({
      orderId,
      shipmentId: 'SHP-SPLIT-MULTI-1',
      items: [
        { skuId: SKU_BLAZER, qty: 1, orderItemId: 'oi-line-1' },
        { skuId: SKU_BLAZER, qty: 2, orderItemId: 'oi-line-2' },
      ],
    });
    expect(shipRes.totalShippedQty).toBe(3);
    expect(shipRes.items).toHaveLength(2);

    const stockAfter = await db.query<{ warehouse_id: string; available_qty: number; committed_qty: number }>(
      'SELECT warehouse_id, available_qty, committed_qty FROM stock_levels WHERE sku_id = $1 ORDER BY warehouse_id ASC',
      [SKU_BLAZER],
    );
    for (const row of stockAfter.rows) {
      expect(Number(row.committed_qty)).toBe(0);
    }
    const centralAfter = stockAfter.rows.find((r) => r.warehouse_id === WH_CENTRAL_ID)!;
    const hnAfter = stockAfter.rows.find((r) => r.warehouse_id === WH_HN_ID)!;
    expect(Number(centralAfter.available_qty)).toBe(1);
    expect(Number(hnAfter.available_qty)).toBe(0);
  }, 90_000);

  it('Stage 5 (v9.0) DoD #2 & #3: consumes catalog.variants.created -> stock_levels=0, confirms PO internally (PO_CONFIRMED) -> GRN+LandedCost -> OUTBOUND_SHIP -> RMA Restock with 0 variance', async () => {
    const { db, inventoryService, procurementService, worker } = await createRealPgHarness();

    const newProductId = crypto.randomUUID();
    const newVariantId = crypto.randomUUID();
    const newSkuS = crypto.randomUUID();
    const newSkuM = crypto.randomUUID();

    // 1. Consume `catalog.variants.created` asynchronously -> initializes stock_levels = 0 across default warehouses
    const initRes = await worker.handleDomainEvent({
      eventId: `catalog.variants.created:${newProductId}`,
      routingKey: EVENT_NAMES.CATALOG_VARIANTS_CREATED,
      payload: {
        productId: newProductId,
        productSlug: 'ao-so-mi-v9-test',
        productName: 'Áo Sơ Mi Lụa v9',
        status: 'DRAFT',
        licenseId: null,
        licenseExpiresAt: null,
        variants: [
          {
            variantId: newVariantId,
            colorName: 'Trắng Ngà',
            colorHex: '#EFE7DA',
            skus: [
              { skuId: newSkuS, skuCode: 'TV-V9-S', sizeCode: 'S', basePriceVnd: 1_990_000, costPriceVnd: 0 },
              { skuId: newSkuM, skuCode: 'TV-V9-M', sizeCode: 'M', basePriceVnd: 1_990_000, costPriceVnd: 0 },
            ],
          },
        ],
        createdAt: new Date().toISOString(),
      },
    });
    expect(initRes.processed).toBe(true);
    expect(initRes.duplicate).toBe(false);

    // Duplicate delivery suppressed by processed_events
    const dupInit = await worker.handleDomainEvent({
      eventId: `catalog.variants.created:${newProductId}`,
      routingKey: EVENT_NAMES.CATALOG_VARIANTS_CREATED,
      payload: {
        productId: newProductId,
        productSlug: 'ao-so-mi-v9-test',
        productName: 'Áo Sơ Mi Lụa v9',
        status: 'DRAFT',
        variants: [],
        createdAt: new Date().toISOString(),
      },
    });
    expect(dupInit.processed).toBe(false);
    expect(dupInit.duplicate).toBe(true);

    const stockRows = await db.query<{
      sku_id: string;
      available_qty: number;
      reserved_qty: number;
      committed_qty: number;
      damaged_qty: number;
    }>(
      `SELECT sku_id, available_qty, reserved_qty, committed_qty, damaged_qty
       FROM stock_levels
       WHERE sku_id IN ($1, $2)`,
      [newSkuS, newSkuM],
    );
    expect(stockRows.rows.length).toBeGreaterThanOrEqual(4); // 2 SKUs x 2 default warehouses
    for (const r of stockRows.rows) {
      expect(Number(r.available_qty)).toBe(0);
      expect(Number(r.reserved_qty)).toBe(0);
      expect(Number(r.committed_qty)).toBe(0);
      expect(Number(r.damaged_qty)).toBe(0);
    }

    // 2. Internal Procurement PO lifecycle (no Partner Portal): Create NHAP_AI -> Submit -> Internal Confirm (PO_CONFIRMED)
    const po = await procurementService.createPurchaseOrder(
      {
        supplierId: SUP_A_ID,
        warehouseCode: 'CENTRAL_WH',
        expectedDeliveryDate: '2026-12-20',
        createdSource: 'AI_COPILOT',
        items: [
          {
            skuId: newSkuS,
            skuCode: 'TV-V9-S',
            productName: 'Áo Sơ Mi Lụa v9',
            orderedQty: 10,
            unitCostVnd: 500_000,
          },
        ],
      },
      { forceAiDraft: true, actorId: 'wh-mgr-1', correlationId: 'corr-v9-po' },
    );
    expect(po.status).toBe(PurchaseOrderStatus.NHAP_AI);

    await procurementService.submitPurchaseOrder(po.id, {
      actorId: 'wh-mgr-1',
      correlationId: 'corr-v9-submit',
    });

    const confirmedPo = await procurementService.confirmPurchaseOrderInternal(
      po.id,
      { confirmedDeliveryDate: '2026-12-22', note: 'Thu mua nội bộ đã chốt với xưởng' },
      { actorId: 'wh-mgr-1', correlationId: 'corr-v9-confirm' },
    );
    expect(confirmedPo.status).toBe(PurchaseOrderStatus.PO_CONFIRMED);

    // 3. GRN on PO_CONFIRMED with Landed Cost = 200,000 VND (10 accepted -> Effective Unit Cost = 520,000 VND)
    await procurementService.createGoodsReceipt(
      {
        poId: po.id,
        warehouseCode: 'CENTRAL_WH',
        freightCostVnd: 150_000,
        importDutyVnd: 0,
        packagingCostVnd: 50_000,
        otherLandedCostVnd: 0,
        items: [
          {
            poItemId: po.items[0]!.id,
            skuId: newSkuS,
            receivedQty: 10,
            acceptedQty: 10,
            rejectedDefectQty: 0,
            batchCode: 'BATCH-V9-001',
          },
        ],
      },
      { actorId: 'wh-mgr-1', correlationId: 'corr-v9-grn' },
    );
    const valAfterGrn = await db.query<{ weighted_avg_cost_vnd: string }>(
      'SELECT weighted_avg_cost_vnd FROM sku_valuations WHERE sku_id = $1',
      [newSkuS],
    );
    expect(Number(valAfterGrn.rows[0]?.weighted_avg_cost_vnd)).toBe(520_000);

    // Verify `inventory.stock.availability_changed` was emitted on 0 -> >0 transition!
    const availOutbox = await db.query<{ event_name: string; payload_jsonb: { inStock: boolean; skuId: string } }>(
      `SELECT event_name, payload_jsonb
       FROM outbox_events
       WHERE aggregate_id = $1 AND event_name = $2`,
      [newSkuS, EVENT_NAMES.INVENTORY_STOCK_AVAILABILITY_CHANGED],
    );
    expect(availOutbox.rows).toHaveLength(1);
    expect(availOutbox.rows[0]?.payload_jsonb.inStock).toBe(true);

    // 4. Reserve -> Commit -> OUTBOUND_SHIP -> RMA Restock -> 100% balanced Stock Card (0 qty variance, 0 VND variance)
    const ordId = 'ORD-V9-CLOSED-LOOP';
    await inventoryService.reserveStock(
      {
        idempotencyKey: `res:${ordId}`,
        referenceId: ordId,
        reservationType: 'CHECKOUT',
        ttlSeconds: 900,
        items: [{ skuId: newSkuS, qty: 2 }],
      },
      'corr-v9-res',
    );
    await inventoryService.commitReservation(ordId);
    const shipRes = await inventoryService.outboundShip({
      orderId: ordId,
      shipmentId: 'SHP-V9-01',
      warehouseCode: 'CENTRAL_WH',
      items: [{ skuId: newSkuS, qty: 2 }],
    });
    expect(shipRes.items[0]?.unitCostSnapshotVnd).toBe(520_000);
    expect(shipRes.items[0]?.supplierBatchCode).toBe('BATCH-V9-001');

    await inventoryService.rmaRestock(
      {
        rmaId: 'RMA-V9-01',
        orderId: ordId,
        skuId: newSkuS,
        qty: 1,
        restockable: true,
        warehouseCode: 'CENTRAL_WH',
        unitCostSnapshotVnd: 520_000,
        supplierBatchCode: 'BATCH-V9-001',
      },
      'corr-v9-rma',
    );

    const stockCard = await inventoryService.getStockCard(newSkuS, {
      warehouseCode: 'CENTRAL_WH',
    });
    expect(stockCard.balanced).toBe(true);
    expect(stockCard.closingQty).toBe(9);
    expect(stockCard.closingValueVnd).toBe(9 * 520_000);
    expect(stockCard.currentStock?.committedQty).toBe(0);
  }, 90_000);
});
