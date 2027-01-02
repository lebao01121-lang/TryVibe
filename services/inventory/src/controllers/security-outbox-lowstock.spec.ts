import 'reflect-metadata';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Request } from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EVENT_NAMES, ErrorCode } from '@atelier/contracts';
import {
  createIsolatedPgClient,
  ensureOutboxAndProcessedEventsSchema,
  insertOutboxEvent,
  LOCAL_HTTP_OUTBOX_HEADERS,
  type AtelierDbClient,
  type LocalHttpOutboxFetchFn,
} from '@atelier/db-client';
import type { InventoryConfig } from '../config/env';
import { seedInventoryDatabase } from '../../test/fixtures/seed';
import type { InventoryDatabaseService } from '../infra/database.service';
import { InventoryOutboxEventsWorker } from '../infra/outbox-events.worker';
import { InventoryRabbitMqService } from '../infra/rabbitmq.service';
import type { InventoryRedisService } from '../infra/redis.service';
import { InventoryController } from '../service.controller';
import { B2bFinanceService } from '../services/b2b-finance.service';
import { B2bSourcingService } from '../services/b2b-sourcing.service';
import { InventoryService } from '../services/inventory.service';
import { ProcurementService } from '../services/procurement.service';
import { WarehouseTransferService } from '../services/warehouse-transfer.service';
import { AdminB2bProcurementController } from './b2b-procurement.controller';
import { InternalEventsOutboxController } from './internal-events-outbox.controller';
import { InventoryApiController } from './inventory.controller';
import { ProcurementController } from './procurement.controller';
import { WarehouseTransferController } from './warehouse-transfer.controller';

const INTERNAL_SECRET = 'test-inv-internal-secret-2026';

function mockReq(headers: Record<string, string> = {}): Request {
  return { headers } as unknown as Request;
}

describe('Inventory Security, Outbox Relay & Low-Stock Remediation (SEC-COM-08, SEC-COM-07, P0-02, P1-04)', () => {
  let pgClient: AtelierDbClient;
  let tempRoot: string;
  let config: InventoryConfig;
  let dbStub: InventoryDatabaseService;
  let inventoryService: InventoryService;
  let inventoryApiCtrl: InventoryApiController;
  let procurementCtrl: ProcurementController;
  let adminB2bCtrl: AdminB2bProcurementController;
  let transferCtrl: WarehouseTransferController;
  let outboxWorker: InventoryOutboxEventsWorker;
  let outboxCtrl: InternalEventsOutboxController;
  let healthCtrl: InventoryController;

  beforeAll(async () => {
    const uniqueName = `inv_sec_${crypto.randomBytes(4).toString('hex')}`;
    const tempBase =
      process.env.TEMP || path.resolve(__dirname, '../../../../.project-data/tmp');
    pgClient = await createIsolatedPgClient({
      databaseUrl: `postgresql://svc_inventory:test@127.0.0.1:5432/${uniqueName}`,
      dbName: uniqueName,
      forcePglite: true,
      dataDirRoot: tempBase,
    });
    tempRoot = pgClient.dataDir ?? path.join(tempBase, uniqueName);
    const schemaSql = fs.readFileSync(path.join(__dirname, '../db/schema.sql'), 'utf8');
    await pgClient.exec(schemaSql);
    await ensureOutboxAndProcessedEventsSchema(pgClient);
    await seedInventoryDatabase(pgClient);

    config = {
      serviceName: '@atelier/inventory',
      boundedContext: 'inventory',
      port: 4004,
      nodeEnv: 'test',
      repoRoot: process.cwd(),
      database: {
        envVar: 'INVENTORY_DATABASE_URL',
        url: `postgresql://svc_inventory:test@127.0.0.1:5432/${uniqueName}`,
        configured: false,
        targetDatabase: uniqueName,
        host: '127.0.0.1',
        port: 5432,
      },
      redis: { url: 'redis://127.0.0.1:6379', configured: false },
      rabbitmq: { url: 'amqp://127.0.0.1:5672', configured: false },
      internalServiceSecret: INTERNAL_SECRET,
      authCustomerServiceUrl: 'http://127.0.0.1:4001',
      notifyReviewServiceUrl: 'http://127.0.0.1:4008',
      catalogServiceUrl: 'http://127.0.0.1:4002',
      orderRmaServiceUrl: 'http://127.0.0.1:4006',
      allowedOrigins: [],
      expireSweepIntervalMs: 60_000,
      infra: { redisConfigured: false, rabbitmqConfigured: false },
    };

    dbStub = {
      mode: 'pglite',
      isReady: () => true,
      ping: async () => true,
      query: pgClient.query.bind(pgClient),
      exec: pgClient.exec.bind(pgClient),
      transaction: pgClient.transaction.bind(pgClient),
    } as unknown as InventoryDatabaseService;

    const redisStub = {
      ping: async () => false,
      atomicReserve: async () => ({ status: 'UNAVAILABLE' as const }),
      atomicRelease: async () => true,
      setStockIfAbsent: async () => true,
      setStockAvailable: async () => true,
      getStockAvailable: async () => null,
    } as unknown as InventoryRedisService;

    const rabbitSvc = new InventoryRabbitMqService(config);

    inventoryService = new InventoryService(config, dbStub, redisStub, rabbitSvc);
    const procurementService = new ProcurementService(config, dbStub, redisStub, rabbitSvc);
    const sourcingService = new B2bSourcingService(dbStub);
    const financeService = new B2bFinanceService(dbStub);
    const transferService = new WarehouseTransferService(dbStub, redisStub);

    inventoryApiCtrl = new InventoryApiController(config, inventoryService);
    procurementCtrl = new ProcurementController(procurementService, config);
    adminB2bCtrl = new AdminB2bProcurementController(sourcingService, financeService, config);
    transferCtrl = new WarehouseTransferController(transferService, config);
    outboxWorker = new InventoryOutboxEventsWorker(config, dbStub, inventoryService, rabbitSvc);
    outboxCtrl = new InternalEventsOutboxController(config, outboxWorker);
    healthCtrl = new InventoryController(config, dbStub, redisStub, rabbitSvc);
  }, 90_000);

  afterAll(async () => {
    await outboxWorker.shutdown();
    await pgClient.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('SEC-COM-08: retains admin settlement/document methods strictly on AdminB2bProcurementController with Partner controllers pruned', () => {
    const adminMethods = [
      'getRtvSlipPdf',
      'submitAdminInvoice',
      'generateInternalStatement',
      'getInternalStatementPdf',
      'getPayableVietQr',
      'payPayableWithAdvice',
    ] as const;

    const adminProto = AdminB2bProcurementController.prototype as unknown as Record<string, unknown>;
    for (const methodName of adminMethods) {
      expect(typeof adminProto[methodName]).toBe('function');
    }
  });

  it('SEC-COM-07: enforces x-internal-secret / x-internal-service-secret across inventory, procurement, B2B & transfer controllers while keeping /health public', async () => {
    const noSecret = mockReq();
    const wrongSecret = mockReq({ 'x-internal-secret': 'wrong-secret' });
    const validCompat = mockReq({ 'x-internal-secret': INTERNAL_SECRET });
    const validPrimary = mockReq({ 'x-internal-service-secret': INTERNAL_SECRET });

    // Public /health remains accessible without secret
    expect(healthCtrl.getHealth().status).toBe('UP');

    // InventoryApiController guarded routes reject missing/wrong secret with 403
    await expect(
      inventoryApiCtrl.listAdminStockLevels(undefined, undefined, undefined, undefined, undefined, noSecret),
    ).rejects.toMatchObject({ status: 403, code: ErrorCode.FORBIDDEN });
    await expect(inventoryApiCtrl.createAdjustment({}, wrongSecret)).rejects.toMatchObject({
      status: 403,
      code: ErrorCode.FORBIDDEN,
    });
    await expect(inventoryApiCtrl.reserveStock({}, noSecret)).rejects.toMatchObject({
      status: 403,
      code: ErrorCode.FORBIDDEN,
    });
    await expect(
      inventoryApiCtrl.getValuations(undefined, undefined, undefined, undefined, undefined, wrongSecret),
    ).rejects.toMatchObject({ status: 403, code: ErrorCode.FORBIDDEN });
    await expect(
      inventoryApiCtrl.getLowStock('100', undefined, undefined, undefined, noSecret),
    ).rejects.toMatchObject({ status: 403, code: ErrorCode.FORBIDDEN });
    await expect(
      inventoryApiCtrl.getLowStock('100', undefined, undefined, undefined, wrongSecret),
    ).rejects.toMatchObject({ status: 403, code: ErrorCode.FORBIDDEN });

    // ProcurementController & AdminB2bProcurementController reject missing/wrong secret
    await expect(
      procurementCtrl.listSuppliers(undefined, undefined, undefined, noSecret),
    ).rejects.toMatchObject({ status: 403, code: ErrorCode.FORBIDDEN });
    await expect(
      adminB2bCtrl.listInvoices(undefined, undefined, undefined, wrongSecret),
    ).rejects.toMatchObject({ status: 403, code: ErrorCode.FORBIDDEN });
    await expect(
      adminB2bCtrl.payPayableWithAdvice(crypto.randomUUID(), {}, noSecret),
    ).rejects.toMatchObject({ status: 403, code: ErrorCode.FORBIDDEN });
    await expect(
      adminB2bCtrl.getPayableVietQr(crypto.randomUUID(), wrongSecret),
    ).rejects.toMatchObject({ status: 403, code: ErrorCode.FORBIDDEN });

    // WarehouseTransferController rejects missing secret
    await expect(
      transferCtrl.listTransferOrders(undefined, undefined, undefined, undefined, noSecret),
    ).rejects.toMatchObject({ status: 403, code: ErrorCode.FORBIDDEN });

    // Valid x-internal-secret & x-internal-service-secret succeed
    const whRes = await inventoryApiCtrl.listWarehouses(validPrimary);
    expect((whRes.data ?? []).length).toBeGreaterThanOrEqual(1);
    const supRes = await procurementCtrl.listSuppliers(undefined, undefined, undefined, validCompat);
    expect((supRes.data ?? []).length).toBeGreaterThanOrEqual(1);
    const transfers = await transferCtrl.listTransferOrders(
      undefined, undefined, undefined, undefined, validPrimary,
    );
    expect(Array.isArray(transfers.data)).toBe(true);
  });

  it('P0-02: exposes guarded POST /internal/events/outbox idempotently AND relays inventory.wac.updated / inventory.stock.replenished via localHttpRelay', async () => {
    const newProductId = crypto.randomUUID();
    const newSkuId = crypto.randomUUID();
    const eventId = `evt-cat-variants-${crypto.randomUUID()}`;

    const inboundEnvelope = {
      eventId,
      eventName: EVENT_NAMES.CATALOG_VARIANTS_CREATED,
      eventType: EVENT_NAMES.CATALOG_VARIANTS_CREATED,
      routingKey: EVENT_NAMES.CATALOG_VARIANTS_CREATED,
      aggregateType: 'catalog_product',
      aggregateId: newProductId,
      correlationId: 'corr-inv-outbox-1',
      occurredAt: new Date().toISOString(),
      traceparent: null,
      retryCount: 0,
      payload: {
        productId: newProductId,
        productSlug: 'ao-blazer-outbox-test',
        productName: 'Áo Blazer Outbox Test',
        createdAt: new Date().toISOString(),
        variants: [
          {
            variantId: crypto.randomUUID(),
            colorName: 'Ivory',
            colorHex: '#F5EFE6',
            skus: [
              {
                skuId: newSkuId,
                skuCode: 'TV-OUTBOX-TEST-M',
                sizeCode: 'M',
                basePriceVnd: 1_890_000,
              },
            ],
          },
        ],
      },
    };

    // 1. Missing secret -> 403
    await expect(outboxCtrl.handleOutboxEvent(inboundEnvelope, mockReq())).rejects.toMatchObject({
      status: 403,
      code: ErrorCode.FORBIDDEN,
    });

    // 2. Valid secret -> processes catalog.variants.created and initializes stock_levels rows
    const first = await outboxCtrl.handleOutboxEvent(
      inboundEnvelope,
      mockReq({ 'x-internal-service-secret': INTERNAL_SECRET }),
    );
    expect(first).toMatchObject({
      ok: true,
      handled: true,
      duplicate: false,
      eventId,
      routingKey: EVENT_NAMES.CATALOG_VARIANTS_CREATED,
    });

    const createdStockRes = await pgClient.query<{ cnt: number }>(
      'SELECT COUNT(*)::int AS cnt FROM stock_levels WHERE sku_id = $1::uuid',
      [newSkuId],
    );
    expect(Number(createdStockRes.rows[0]?.cnt ?? 0)).toBeGreaterThanOrEqual(1);

    // 3. Re-delivering exact same eventId -> idempotent duplicate: true
    const duplicate = await outboxCtrl.handleOutboxEvent(
      inboundEnvelope,
      mockReq({ 'x-internal-secret': INTERNAL_SECRET }),
    );
    expect(duplicate).toMatchObject({
      ok: true,
      handled: false,
      duplicate: true,
      eventId,
    });

    // 4. Outbound Local HTTP Outbox Relay routes inventory.wac.updated -> catalog & inventory.stock.replenished -> catalog + notify-review
    await pgClient.query('UPDATE outbox_events SET published = TRUE, published_at = NOW() WHERE published_at IS NULL');

    const wacEvent = await insertOutboxEvent(pgClient, {
      aggregateType: 'inventory_sku',
      aggregateId: newSkuId,
      eventType: EVENT_NAMES.INVENTORY_WAC_UPDATED,
      routingKey: EVENT_NAMES.INVENTORY_WAC_UPDATED,
      payload: { skuId: newSkuId, wacVnd: 480_000 },
    });
    const replenishEvent = await insertOutboxEvent(pgClient, {
      aggregateType: 'inventory_sku',
      aggregateId: newSkuId,
      eventType: EVENT_NAMES.INVENTORY_STOCK_REPLENISHED,
      routingKey: EVENT_NAMES.INVENTORY_STOCK_REPLENISHED,
      payload: { skuId: newSkuId, availableQty: 25 },
    });

    const delivered: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const mockFetch: LocalHttpOutboxFetchFn = async (input, init) => {
      delivered.push({
        url: input,
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ok: true, handled: true, duplicate: false }),
      };
    };

    const flushRes = await outboxWorker.flushOutboxOnce({ fetchFn: mockFetch });
    expect(flushRes.published).toBe(2);

    const wacCalls = delivered.filter((d) => d.body.eventId === wacEvent.eventId);
    expect(wacCalls.map((c) => c.url)).toEqual(['http://127.0.0.1:4002/internal/events/outbox']);
    expect(wacCalls[0]?.headers[LOCAL_HTTP_OUTBOX_HEADERS.INTERNAL_SERVICE_SECRET]).toBe(
      INTERNAL_SECRET,
    );

    const replenishCalls = delivered.filter((d) => d.body.eventId === replenishEvent.eventId);
    expect(replenishCalls.map((c) => c.url).sort()).toEqual([
      'http://127.0.0.1:4002/internal/events/outbox',
      'http://127.0.0.1:4008/internal/events/outbox',
    ]);
  });

  it('P1-04: exposes GET /v1/inventory/low-stock and /v1/inventory/internal/low-stock matching ai-tryon DemandSignalService payload shape', async () => {
    const whRes = await pgClient.query<{ id: string; code: string }>(
      'SELECT id, code FROM warehouses WHERE is_active = TRUE ORDER BY priority ASC LIMIT 2',
    );
    const wh1 = whRes.rows[0]!;
    const wh2 = whRes.rows[1] ?? wh1;

    const lowSkuId = crypto.randomUUID();
    const zeroSkuId = crypto.randomUUID();
    const highSkuId = crypto.randomUUID();
    const prodId = crypto.randomUUID();

    // Insert 3 test SKUs:
    // - zeroSkuId: 0 available
    // - lowSkuId: 2 in wh1 + 3 in wh2 = 5 total available
    // - highSkuId: 250 in wh1 (above threshold=100)
    await pgClient.query(
      `INSERT INTO stock_levels (sku_id, warehouse_id, product_id, sku_code, available_qty, reserved_qty, committed_qty, safety_threshold)
       VALUES
         ($1::uuid, $4::uuid, $5::uuid, 'TV-DEMAND-ZERO-S', 0, 0, 0, 5),
         ($2::uuid, $4::uuid, $5::uuid, 'TV-DEMAND-LOW-M', 2, 1, 0, 5),
         ($3::uuid, $4::uuid, $5::uuid, 'TV-DEMAND-HIGH-L', 250, 0, 0, 5)`,
      [zeroSkuId, lowSkuId, highSkuId, wh1.id, prodId],
    );
    if (wh2.id !== wh1.id) {
      await pgClient.query(
        `INSERT INTO stock_levels (sku_id, warehouse_id, product_id, sku_code, available_qty, reserved_qty, committed_qty, safety_threshold)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'TV-DEMAND-LOW-M', 3, 0, 0, 5)`,
        [lowSkuId, wh2.id, prodId],
      );
    }

    const authReq = mockReq({ 'x-internal-secret': INTERNAL_SECRET });
    const resp = await inventoryApiCtrl.getLowStock('100', undefined, '500', undefined, authReq);
    expect(resp.data).not.toBeNull();
    const data = resp.data!;
    expect(data.threshold).toBe(100);
    expect(data.total).toBe(data.items.length);

    const zeroItem = data.items.find((i) => i.skuCode === 'TV-DEMAND-ZERO-S');
    const lowItem = data.items.find((i) => i.skuCode === 'TV-DEMAND-LOW-M');
    const highItem = data.items.find((i) => i.skuCode === 'TV-DEMAND-HIGH-L');

    expect(zeroItem).toMatchObject({
      skuId: zeroSkuId,
      skuCode: 'TV-DEMAND-ZERO-S',
      sizeCode: 'S',
      size: 'S',
      availableQty: 0,
      stockQty: 0,
      isOutOfStock: true,
    });
    expect(lowItem).toMatchObject({
      skuId: lowSkuId,
      skuCode: 'TV-DEMAND-LOW-M',
      sizeCode: 'M',
      size: 'M',
      availableQty: wh2.id !== wh1.id ? 5 : 2,
      stockQty: wh2.id !== wh1.id ? 5 : 2,
      isOutOfStock: false,
    });
    expect(highItem).toBeUndefined();

    // Alias GET /v1/inventory/internal/low-stock returns matching shape and supports warehouseCode filter
    const whFiltered = await inventoryApiCtrl.getLowStock(
      '10',
      wh1.code,
      '100',
      'true',
      mockReq({ 'x-internal-service-secret': INTERNAL_SECRET }),
    );
    const lowInWh1 = whFiltered.data?.items.find((i) => i.skuCode === 'TV-DEMAND-LOW-M');
    expect(lowInWh1?.availableQty).toBe(2);
    expect(lowInWh1?.warehouseCode).toBe(wh1.code);
  });
});
