import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Request } from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createIsolatedPgClient, type AtelierDbClient } from '@atelier/db-client';
import type { InventoryConfig } from '../config/env';
import { ProcurementController } from '../controllers/procurement.controller';
import type { InventoryDatabaseService } from '../infra/database.service';
import type { InventoryRabbitMqService } from '../infra/rabbitmq.service';
import type { InventoryRedisService } from '../infra/redis.service';
import { B2bSourcingService } from './b2b-sourcing.service';
import { ProcurementService } from './procurement.service';

const SUPPLIER_B_ID = '22222222-2222-4222-8222-222222222202';

const TEST_INTERNAL_SECRET = 'test-model-tier-pricing-secret';

function buildInternalReq(actorId = 'admin-procurement-1'): Request {
  return {
    headers: {
      'x-internal-secret': TEST_INTERNAL_SECRET,
      'x-user-id': actorId,
      'x-correlation-id': `corr-${crypto.randomUUID()}`,
    },
  } as unknown as Request;
}

describe('Model-Level Wholesale Tier Pricing & PO Deposit Persistence (Isolated PGlite)', () => {
  let pgClient: AtelierDbClient;
  let tempRoot: string;
  let procurement: ProcurementService;
  let procurementCtrl: ProcurementController;
  let sourcing: B2bSourcingService;
  let warehouseId: string;

  const JACKET_PRODUCT_ID = 'aa111111-1111-4111-8111-111111111101';
  const TROUSER_PRODUCT_ID = 'bb222222-2222-4222-8222-222222222202';

  const JACKET_SKUS = [
    { skuId: 'cc111111-1111-4111-8111-000000000001', skuCode: 'TV-JKT-NAVY-S', size: 'S' },
    { skuId: 'cc111111-1111-4111-8111-000000000002', skuCode: 'TV-JKT-NAVY-M', size: 'M' },
    { skuId: 'cc111111-1111-4111-8111-000000000003', skuCode: 'TV-JKT-NAVY-L', size: 'L' },
    { skuId: 'cc111111-1111-4111-8111-000000000004', skuCode: 'TV-JKT-NAVY-XL', size: 'XL' },
    { skuId: 'cc111111-1111-4111-8111-000000000005', skuCode: 'TV-JKT-NAVY-XXL', size: 'XXL' },
  ] as const;

  const TROUSER_SKU = {
    skuId: 'dd222222-2222-4222-8222-000000000001',
    skuCode: 'TV-TRS-CREAM-M',
    size: 'M',
  };

  const BASE_UNIT_COST_VND = 251_000;
  const TIER_30_UNIT_COST_VND = 238_450;

  beforeAll(async () => {
    const uniqueName = `inv_model_tier_${crypto.randomBytes(4).toString('hex')}`;
    const tempBase =
      process.env.TEMP || path.resolve(__dirname, '../../../../.project-data/tmp');
    fs.mkdirSync(tempBase, { recursive: true });

    pgClient = await createIsolatedPgClient({
      databaseUrl: `postgresql://svc_inventory:test@127.0.0.1:5432/${uniqueName}`,
      dbName: uniqueName,
      forcePglite: true,
      dataDirRoot: tempBase,
    });
    tempRoot = pgClient.dataDir ?? path.join(tempBase, uniqueName);

    const schemaSql = fs.readFileSync(path.join(__dirname, '../db/schema.sql'), 'utf8');
    await pgClient.exec(schemaSql);

    warehouseId = '99000000-0000-4000-8000-000000000001';
    await pgClient.query(
      `INSERT INTO warehouses (id, code, name, type, province_code, city, is_active)
       VALUES ($1::uuid, 'CENTRAL_WH', 'Kho Tổng Trung Tâm', 'CENTRAL', '79', 'TP. Hồ Chí Minh', TRUE)`,
      [warehouseId],
    );
    await pgClient.query(
      `INSERT INTO suppliers (
         id, code, name, contact_email, lead_time_days, payment_terms_days,
         defect_rate_pct, status, is_active, supplier_tax_type, payment_term_code, kyc_status, sla_tier
       ) VALUES (
         $1::uuid, 'SUP-B-DENIM', 'Xưởng May Denim Sài Gòn', 'workshop@tryvibe.vn', 7, 7,
         0, 'ACTIVE', TRUE, 'HOUSEHOLD_WORKSHOP', 'COD_B2B', 'VERIFIED', 'B'
       )`,
      [SUPPLIER_B_ID],
    );

    // Seed 5 sizes of the same Jacket model (JACKET_PRODUCT_ID) + 1 separate Trouser model
    for (const sku of JACKET_SKUS) {
      await pgClient.query(
        `INSERT INTO stock_levels (
           sku_id, warehouse_id, product_id, sku_code,
           available_qty, reserved_qty, committed_qty, damaged_qty, safety_threshold
         ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 5, 0, 0, 0, 3)
         ON CONFLICT (sku_id, warehouse_id) DO NOTHING`,
        [sku.skuId, warehouseId, JACKET_PRODUCT_ID, sku.skuCode],
      );
    }

    await pgClient.query(
      `INSERT INTO stock_levels (
         sku_id, warehouse_id, product_id, sku_code,
         available_qty, reserved_qty, committed_qty, damaged_qty, safety_threshold
       ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 5, 0, 0, 0, 3)
       ON CONFLICT (sku_id, warehouse_id) DO NOTHING`,
      [TROUSER_SKU.skuId, warehouseId, TROUSER_PRODUCT_ID, TROUSER_SKU.skuCode],
    );

    const dbStub = {
      query: pgClient.query.bind(pgClient),
      exec: pgClient.exec.bind(pgClient),
      transaction: pgClient.transaction.bind(pgClient),
    } as unknown as InventoryDatabaseService;
    const redisStub = {
      setStockAvailable: async () => undefined,
      getStockAvailable: async () => null,
    } as unknown as InventoryRedisService;
    const rabbitStub = {
      publishDomainEvent: async () => true,
    } as unknown as InventoryRabbitMqService;
    const configStub = {
      authCustomerServiceUrl: '',
      notifyReviewServiceUrl: '',
      catalogServiceUrl: '',
      internalServiceSecret: TEST_INTERNAL_SECRET,
    } as unknown as InventoryConfig;

    procurement = new ProcurementService(configStub, dbStub, redisStub, rabbitStub);
    procurementCtrl = new ProcurementController(procurement, configStub);
    sourcing = new B2bSourcingService(dbStub);

    for (const sku of [...JACKET_SKUS, TROUSER_SKU]) {
      await sourcing.upsertSupplierCatalogItem(SUPPLIER_B_ID, {
        skuId: sku.skuId,
        moq: 10,
        baseUnitCostVnd: BASE_UNIT_COST_VND,
        priceTiers: [{ minQty: 30, maxQty: null, unitCostVnd: TIER_30_UNIT_COST_VND }],
      });
    }
  }, 90_000);

  afterAll(async () => {
    await pgClient.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('(a) unlocks min_qty=30 wholesale tier across 5 sizes of the same productId (6+8+8+6+4=32) on both createPurchaseOrder (persisting depositPaidVnd) and createQuickDirectGrn', async () => {
    const sizeQtys = [6, 8, 8, 6, 4] as const; // total = 32 >= 30 (each individual size < 30)

    // 1. Planned Purchase Order via controller (with optional depositPaidVnd)
    const poRes = await procurementCtrl.createPurchaseOrder(
      {
        supplierId: SUPPLIER_B_ID,
        warehouseCode: 'CENTRAL_WH',
        expectedDeliveryDate: '2026-12-31',
        depositPaidVnd: 1_500_000,
        note: 'Đặt 5 size Áo Khoác Navy gom đủ mốc sỉ >= 30 chiếc',
        items: JACKET_SKUS.map((sku, idx) => ({
          skuId: sku.skuId,
          skuCode: sku.skuCode,
          orderedQty: sizeQtys[idx]!,
          unitCostVnd: 0,
        })),
      },
      buildInternalReq(),
    );

    const po = poRes.data!;
    expect(po.items).toHaveLength(5);
    for (const line of po.items) {
      expect(line.unitCostVnd).toBe(TIER_30_UNIT_COST_VND);
    }
    expect(po.totalAmountVnd).toBe(32 * TIER_30_UNIT_COST_VND);
    expect(po.depositPaidVnd).toBe(1_500_000);

    // 2. Quick Direct GRN with the same 5-size split (6+8+8+6+4 = 32)
    const quickGrn = await procurement.createQuickDirectGrn(
      {
        supplierId: SUPPLIER_B_ID,
        warehouseCode: 'CENTRAL_WH',
        freightCostVnd: 0,
        importDutyVnd: 0,
        packagingCostVnd: 0,
        otherLandedCostVnd: 0,
        depositPaidVnd: 1_000_000,
        items: JACKET_SKUS.map((sku, idx) => ({
          skuId: sku.skuId,
          skuCode: sku.skuCode,
          acceptedQty: sizeQtys[idx]!,
          rejectedDefectQty: 0,
          unitCostVnd: 0,
          qcPhotos: [],
        })),
      },
      { actorId: 'admin-procurement-1', correlationId: 'corr-qgrn-32' },
    );

    expect(quickGrn.purchaseOrder.items).toHaveLength(5);
    for (const line of quickGrn.purchaseOrder.items) {
      expect(line.unitCostVnd).toBe(TIER_30_UNIT_COST_VND);
    }
    expect(quickGrn.purchaseOrder.totalAmountVnd).toBe(32 * TIER_30_UNIT_COST_VND);
    expect(quickGrn.payable.amountPayableVnd).toBe(32 * TIER_30_UNIT_COST_VND);
    expect(quickGrn.payable.depositDeductedVnd).toBe(1_000_000);
    expect(quickGrn.payable.balanceDueVnd).toBe(32 * TIER_30_UNIT_COST_VND - 1_000_000);
  });

  it('(b) uses base_unit_cost_vnd when combined model quantity is 12 < 30 (without leaking quantities from a second distinct productId)', async () => {
    const smallSizeQtys = [2, 3, 3, 2, 2] as const; // Jacket total = 12 < 30

    const po = await procurement.createPurchaseOrder(
      {
        supplierId: SUPPLIER_B_ID,
        warehouseCode: 'CENTRAL_WH',
        expectedDeliveryDate: '2026-12-31',
        createdSource: 'USER',
        items: [
          ...JACKET_SKUS.map((sku, idx) => ({
            skuId: sku.skuId,
            skuCode: sku.skuCode,
            orderedQty: smallSizeQtys[idx]!,
            unitCostVnd: 0,
          })),
          // Even with 25 trousers in the same PO (12 + 25 = 37 across PO), neither model reaches 30!
          {
            skuId: TROUSER_SKU.skuId,
            skuCode: TROUSER_SKU.skuCode,
            orderedQty: 25,
            unitCostVnd: 0,
          },
        ],
      },
      { forceAiDraft: false, actorId: 'admin-procurement-1', correlationId: 'corr-po-12' },
    );

    expect(po.items).toHaveLength(6);
    for (const line of po.items) {
      expect(line.unitCostVnd).toBe(BASE_UNIT_COST_VND);
    }
    expect(po.totalAmountVnd).toBe((12 + 25) * BASE_UNIT_COST_VND);
    expect(po.depositPaidVnd).toBe(0);
  });

  it('(c) preserves explicit manual unitCostVnd > 0 on an overridden size while counting all 32 pieces of the model so sibling sizes still unlock the wholesale tier', async () => {
    const sizeQtys = [6, 8, 8, 6, 4] as const; // S..XL = 28 auto-priced + XXL = 4 manual -> model total = 32 >= 30
    const MANUAL_XXL_COST_VND = 225_000;

    const po = await procurement.createPurchaseOrder(
      {
        supplierId: SUPPLIER_B_ID,
        warehouseCode: 'CENTRAL_WH',
        expectedDeliveryDate: '2026-12-31',
        createdSource: 'USER',
        items: JACKET_SKUS.map((sku, idx) => ({
          skuId: sku.skuId,
          skuCode: sku.skuCode,
          orderedQty: sizeQtys[idx]!,
          unitCostVnd: idx === 4 ? MANUAL_XXL_COST_VND : 0,
        })),
      },
      { forceAiDraft: false, actorId: 'admin-procurement-1', correlationId: 'corr-po-manual' },
    );

    const xxlLine = po.items.find((i) => i.skuId === JACKET_SKUS[4].skuId)!;
    expect(xxlLine.unitCostVnd).toBe(MANUAL_XXL_COST_VND);

    const autoLines = po.items.filter((i) => i.skuId !== JACKET_SKUS[4].skuId);
    expect(autoLines).toHaveLength(4);
    for (const line of autoLines) {
      expect(line.unitCostVnd).toBe(TIER_30_UNIT_COST_VND);
    }
    expect(po.totalAmountVnd).toBe(28 * TIER_30_UNIT_COST_VND + 4 * MANUAL_XXL_COST_VND);
  });
});
