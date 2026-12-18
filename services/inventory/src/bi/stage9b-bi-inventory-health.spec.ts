import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BiAgingColumnKey,
  BiGmroiBand,
  BiInventoryHealthResponseDtoSchema,
  BiStrBandKey,
  BiSupplierProfitabilityResponseDtoSchema,
  NhapAiV2SupplierOptionSchema,
  PartnerForecastCalendarResponseSchema,
  WarehouseType,
} from '@atelier/contracts';
import { createIsolatedPgClient, type AtelierDbClient } from '@atelier/db-client';
import type { Request } from 'express';
import type { InventoryConfig } from '../config/env';
import type { InventoryDatabaseService } from '../infra/database.service';
import { BiInventoryHealthController } from './bi-inventory-health.controller';
import { BiInventoryHealthService } from './bi-inventory-health.service';

const WH_CENTRAL_ID = '95000000-0000-4000-8000-000000000001';
const SUP_A_ID = '95111111-1111-4111-8111-111111111101';
const SUP_B_ID = '95222222-2222-4222-8222-222222222202';
const SKU_FAST_ID = '95333333-3333-4333-8333-333333333301';
const SKU_DEAD_ID = '95333333-3333-4333-8333-333333333302';
const SKU_SUP_B_ID = '95333333-3333-4333-8333-333333333303';
const PROD_1 = '95444444-4444-4444-8444-444444444401';
const PROD_2 = '95444444-4444-4444-8444-444444444402';
const PROD_3 = '95444444-4444-4444-8444-444444444403';
const CAT_FAST_ID = '95555555-5555-4555-8555-555555555501';
const CAT_DEAD_ID = '95555555-5555-4555-8555-555555555502';
const CAT_SUP_B_ID = '95555555-5555-4555-8555-555555555503';
const PO_A_OPEN_ID = '95666666-6666-4666-8666-666666666601';
const PO_A_DONE_ID = '95666666-6666-4666-8666-666666666602';
const PO_ITEM_OPEN_ID = '95666666-6666-4666-8666-666666666611';
const PO_ITEM_DONE_ID = '95666666-6666-4666-8666-666666666612';
const GRN_A_ID = '95777777-7777-4777-8777-777777777701';
const GRN_ITEM_A_ID = '95777777-7777-4777-8777-777777777711';
const RTV_A_ID = '95888888-8888-4888-8888-888888888801';
const DN_A_ID = '95888888-8888-4888-8888-888888888802';
const AP_A_ID = '95999999-9999-4999-8999-999999999901';

const AS_OF_ISO = '2026-12-01T00:00:00.000Z';

describe('Stage 9B DoD #1 — Inventory 6 Fashion KPIs, 4×3 Heatmap, Supplier Profitability, NHAP_AI v2 ERP Feed & Partner Forecast Isolation (Real PGlite)', () => {
  let db: AtelierDbClient;
  let tempDir: string;
  let biService: BiInventoryHealthService;
  let biController: BiInventoryHealthController;

  beforeAll(async () => {
    const tempBase =
      process.env.TEMP || path.resolve(__dirname, '../../../../.project-data/tmp');
    fs.mkdirSync(tempBase, { recursive: true });
    const uniqueName = `inv_s9b_${crypto.randomBytes(4).toString('hex')}`;

    db = await createIsolatedPgClient({
      databaseUrl: `postgresql://svc_inventory:test@127.0.0.1:5432/${uniqueName}`,
      dbName: uniqueName,
      forcePglite: true,
      dataDirRoot: tempBase,
    });
    tempDir = db.dataDir ?? path.join(tempBase, uniqueName);

    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../db/schema.sql'), 'utf8');
    // Execute twice to prove 100% DDL idempotency of BI fact tables + MVs
    await db.exec(schemaSql);
    await db.exec(schemaSql);

    // Seed warehouse, 2 suppliers, 3 SKUs, valuations, multi-age cost lots, POs, GRNs, RTV, Debit Note, AP, SLA
    await db.query(
      `INSERT INTO warehouses (id, code, name, type, province_code, city, priority, is_active)
       VALUES ($1, 'CENTRAL_WH', 'Kho Tổng Miền Bắc', $2, 'HN', 'Hà Nội', 1, TRUE)`,
      [WH_CENTRAL_ID, WarehouseType.CENTRAL],
    );

    await db.query(
      `INSERT INTO suppliers (id, code, name, contact_email, lead_time_days, payment_terms_days, defect_rate_pct, status, is_active, kyc_status, payment_term_code, otif_target_pct, sla_tier)
       VALUES
         ($1, 'SUP-A-SILK', 'Xưởng Lụa Bảo Lộc A', 'sup-a@atelier.local', 9, 30, 1.5, 'ACTIVE', TRUE, 'VERIFIED', 'NET_30', 96, 'A'),
         ($2, 'SUP-B-LINEN', 'Xưởng Linen Hà Nội B', 'sup-b@atelier.local', 7, 30, 2.0, 'ACTIVE', TRUE, 'VERIFIED', 'NET_30', 94, 'B')`,
      [SUP_A_ID, SUP_B_ID],
    );

    // SLA snapshot for SUP-A (97.5% OTIF, 9 days avg lead time, Tier A)
    await db.query(
      `INSERT INTO supplier_sla_snapshots (
         id, supplier_id, period_ym, total_pos_evaluated, on_time_pos, in_full_pos, otif_pos,
         on_time_in_full_pct, fill_rate_pct, defect_rate_pct, avg_lead_time_days, computed_tier
       ) VALUES ($1, $2, '2026-11', 20, 19, 20, 19, 97.50, 99.00, 4.00, 9.00, 'A')`,
      [crypto.randomUUID(), SUP_A_ID],
    );

    // Stock levels
    await db.query(
      `INSERT INTO stock_levels (sku_id, warehouse_id, product_id, sku_code, available_qty, reserved_qty, committed_qty, in_transit_qty, damaged_qty, safety_threshold)
       VALUES
         ($1, $4, $5, 'AT-SILK-FAST-M', 18, 0, 0, 4, 0, 10),
         ($2, $4, $6, 'AT-WOOL-DEAD-XL', 40, 0, 0, 0, 0, 5),
         ($3, $4, $7, 'AT-LINEN-SUPB-S', 25, 0, 0, 2, 0, 5)`,
      [SKU_FAST_ID, SKU_DEAD_ID, SKU_SUP_B_ID, WH_CENTRAL_ID, PROD_1, PROD_2, PROD_3],
    );

    // Valuations (WAC & total inventory value)
    await db.query(
      `INSERT INTO sku_valuations (sku_id, warehouse_id, on_hand_qty, weighted_avg_cost_vnd, total_inventory_value_vnd, last_grn_unit_cost_vnd)
       VALUES
         ($1, $4, 18, 500000, 9000000, 495000),
         ($2, $4, 40, 400000, 16000000, 390000),
         ($3, $4, 25, 350000, 8750000, 345000)`,
      [SKU_FAST_ID, SKU_DEAD_ID, SKU_SUP_B_ID, WH_CENTRAL_ID],
    );

    // Cost lots across all 4 aging buckets (relative to AS_OF_ISO = 2026-12-01T00:00:00Z):
    // - SKU_FAST: 18 units @ 10 days old (0_30 bucket) -> value 9,000,000
    // - SKU_DEAD: 5 @ 15d (0_30), 5 @ 45d (31_60), 10 @ 75d (61_90), 20 @ 120d (90_PLUS) -> value 16,000,000
    // - SKU_SUP_B: 25 @ 20d (0_30) -> value 8,750,000
    await db.query(
      `INSERT INTO inventory_cost_lots (lot_id, sku_id, warehouse_id, supplier_id, batch_code, received_at, initial_qty, remaining_qty, landed_unit_cost_vnd)
       VALUES
         ($1, $7, $10, $11, 'BATCH-FAST-01', TIMESTAMPTZ '2026-11-21T00:00:00Z', 18, 18, 500000),
         ($2, $8, $10, $11, 'BATCH-DEAD-15D', TIMESTAMPTZ '2026-11-16T00:00:00Z', 5, 5, 400000),
         ($3, $8, $10, $11, 'BATCH-DEAD-45D', TIMESTAMPTZ '2026-10-17T00:00:00Z', 5, 5, 400000),
         ($4, $8, $10, $11, 'BATCH-DEAD-75D', TIMESTAMPTZ '2026-09-17T00:00:00Z', 10, 10, 400000),
         ($5, $8, $10, $11, 'BATCH-DEAD-120D', TIMESTAMPTZ '2026-08-03T00:00:00Z', 20, 20, 400000),
         ($6, $9, $10, $12, 'BATCH-SUPB-20D', TIMESTAMPTZ '2026-11-11T00:00:00Z', 25, 25, 350000)`,
      [
        crypto.randomUUID(),
        crypto.randomUUID(),
        crypto.randomUUID(),
        crypto.randomUUID(),
        crypto.randomUUID(),
        crypto.randomUUID(),
        SKU_FAST_ID,
        SKU_DEAD_ID,
        SKU_SUP_B_ID,
        WH_CENTRAL_ID,
        SUP_A_ID,
        SUP_B_ID,
      ],
    );

    // Supplier SKU Catalog + MOQ Price Tiers (SKU_FAST & SKU_DEAD -> SUP_A; SKU_SUP_B -> SUP_B)
    await db.query(
      `INSERT INTO supplier_sku_catalog (id, supplier_id, sku_id, sku_code, product_id, supplier_sku_code, moq, base_unit_cost_vnd, lead_time_days, is_preferred, is_active)
       VALUES
         ($1, $4, $6, 'AT-SILK-FAST-M', $9, 'NCC-A-SILK-M', 20, 520000, 9, TRUE, TRUE),
         ($2, $4, $7, 'AT-WOOL-DEAD-XL', $10, 'NCC-A-WOOL-XL', 15, 410000, 9, TRUE, TRUE),
         ($3, $5, $8, 'AT-LINEN-SUPB-S', $11, 'NCC-B-LINEN-S', 10, 360000, 7, TRUE, TRUE)`,
      [
        CAT_FAST_ID,
        CAT_DEAD_ID,
        CAT_SUP_B_ID,
        SUP_A_ID,
        SUP_B_ID,
        SKU_FAST_ID,
        SKU_DEAD_ID,
        SKU_SUP_B_ID,
        PROD_1,
        PROD_2,
        PROD_3,
      ],
    );

    await db.query(
      `INSERT INTO supplier_price_tiers (id, catalog_item_id, min_qty, max_qty, unit_cost_vnd)
       VALUES
         ($1, $4, 20, 49, 500000),
         ($2, $4, 50, 99, 470000),
         ($3, $4, 100, NULL, 440000)`,
      [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), CAT_FAST_ID],
    );

    // Open PO (10 units pending -> open_po_qty = 10) + Completed PO + GRN w/ landed cost + QC defects + RTV + Debit Note + AP payable
    await db.query(
      `INSERT INTO purchase_orders (id, po_number, supplier_id, warehouse_id, status, expected_delivery_date, total_amount_vnd)
       VALUES
         ($1, 'PO-S9B-OPEN', $3, $4, 'IN_TRANSIT', '2026-12-10', 5000000),
         ($2, 'PO-S9B-DONE', $3, $4, 'HOAN_TAT', '2026-11-20', 25000000)`,
      [PO_A_OPEN_ID, PO_A_DONE_ID, SUP_A_ID, WH_CENTRAL_ID],
    );

    await db.query(
      `INSERT INTO purchase_order_items (id, po_id, sku_id, sku_code, product_id, product_name, ordered_qty, received_qty, received_accepted_qty, rejected_defect_qty, unit_cost_vnd)
       VALUES
         ($1, $3, $5, 'AT-SILK-FAST-M', $6, 'Đầm Lụa Tơ Tằm Cao Cấp', 10, 0, 0, 0, 500000),
         ($2, $4, $5, 'AT-SILK-FAST-M', $6, 'Đầm Lụa Tơ Tằm Cao Cấp', 50, 50, 48, 2, 500000)`,
      [PO_ITEM_OPEN_ID, PO_ITEM_DONE_ID, PO_A_OPEN_ID, PO_A_DONE_ID, SKU_FAST_ID, PROD_1],
    );

    await db.query(
      `INSERT INTO goods_receipts (id, grn_number, po_id, warehouse_id, freight_cost_vnd, import_duty_vnd, packaging_cost_vnd, other_landed_cost_vnd)
       VALUES ($1, 'GRN-S9B-01', $2, $3, 300000, 150000, 50000, 0)`,
      [GRN_A_ID, PO_A_DONE_ID, WH_CENTRAL_ID],
    );

    await db.query(
      `INSERT INTO goods_receipt_items (id, grn_id, po_item_id, sku_id, received_qty, accepted_qty, rejected_defect_qty, batch_code)
       VALUES ($1, $2, $3, $4, 50, 48, 2, 'BATCH-GRN-01')`,
      [GRN_ITEM_A_ID, GRN_A_ID, PO_ITEM_DONE_ID, SKU_FAST_ID],
    );

    await db.query(
      `INSERT INTO return_to_vendor_orders (id, rtv_number, supplier_id, po_id, grn_id, warehouse_id, status, total_return_qty, total_return_value_vnd)
       VALUES ($1, 'RTV-S9B-01', $2, $3, $4, $5, 'APPROVED', 2, 1000000)`,
      [RTV_A_ID, SUP_A_ID, PO_A_DONE_ID, GRN_A_ID, WH_CENTRAL_ID],
    );

    await db.query(
      `INSERT INTO supplier_debit_notes (id, debit_note_number, supplier_id, rtv_id, po_id, amount_vnd, status)
       VALUES ($1, 'DN-S9B-01', $2, $3, $4, 1000000, 'APPLIED_TO_AP')`,
      [DN_A_ID, SUP_A_ID, RTV_A_ID, PO_A_DONE_ID],
    );

    await db.query(
      `INSERT INTO supplier_payables (id, supplier_id, grn_id, po_id, amount_payable_vnd, debit_offset_vnd, paid_amount_vnd, balance_due_vnd, status, due_date)
       VALUES ($1, $2, $3, $4, 24500000, 1000000, 10000000, 13500000, 'PARTIALLY_PAID', '2026-12-20')`,
      [AP_A_ID, SUP_A_ID, GRN_A_ID, PO_A_DONE_ID],
    );

    const dbService = {
      isReady: () => true,
      query: db.query.bind(db),
      exec: db.exec.bind(db),
      transaction: db.transaction.bind(db),
    } as unknown as InventoryDatabaseService;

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
      internalServiceSecret: 'test-internal-secret',
      authCustomerServiceUrl: '',
      notifyReviewServiceUrl: '',
      catalogServiceUrl: '',
      orderRmaServiceUrl: '',
      allowedOrigins: [],
      expireSweepIntervalMs: 60_000,
      infra: { redisConfigured: false, rabbitmqConfigured: false },
    };

    biService = new BiInventoryHealthService(dbService, config);
    biController = new BiInventoryHealthController(config, biService);
  }, 90_000);

  afterAll(async () => {
    if (db) {
      await db.close();
    }
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('computes all 6 Fashion Inventory KPIs (STR, Turnover, DOI, Aging 4 buckets, GMROI, exact ROP Z=1.65) and 4×3 heatmap', async () => {
    const refresh = await biService.refreshBiInventoryFacts({
      windowDays: 30,
      asOfIso: AS_OF_ISO,
      salesVelocityOverride: [
        {
          skuId: SKU_FAST_ID,
          unitsSold7d: 22,
          unitsSold14d: 44,
          unitsSold30d: 90,
          avgDailySales: 3.0,
          sigmaDailyDemand: 1.2,
          netRevenueVnd: 72_000_000,
          realizedCogsVnd: 45_000_000,
          grossProfitVnd: 27_000_000,
        },
        {
          skuId: SKU_DEAD_ID,
          unitsSold7d: 1,
          unitsSold14d: 2,
          unitsSold30d: 4,
          avgDailySales: 0.1333,
          sigmaDailyDemand: 0.35,
          netRevenueVnd: 5_600_000,
          realizedCogsVnd: 1_600_000,
          grossProfitVnd: 4_000_000,
        },
        {
          skuId: SKU_SUP_B_ID,
          unitsSold7d: 7,
          unitsSold14d: 14,
          unitsSold30d: 30,
          avgDailySales: 1.0,
          sigmaDailyDemand: 0.5,
          netRevenueVnd: 27_000_000,
          realizedCogsVnd: 10_500_000,
          grossProfitVnd: 16_500_000,
        },
      ],
    });

    expect(refresh.skuHealthRowsWritten).toBe(3);
    expect(refresh.supplierRowsWritten).toBe(2);
    expect(refresh.salesVelocitySource).toBe('OVERRIDE');

    const health = await biService.getInventoryHealth();
    expect(BiInventoryHealthResponseDtoSchema.safeParse(health).success).toBe(true);
    expect(health.truncated).toBe(false);
    expect(health.heatmap).toHaveLength(12); // 4 aging columns x 3 STR bands

    // SKU 1: Fast Mover / Capital Priority / Below ROP
    const fast = health.items.find((i) => i.skuId === SKU_FAST_ID)!;
    expect(fast).toBeDefined();
    // 1) STR % = 90 / (90 + 18) * 100 = 83.33%
    expect(fast.strPct).toBeCloseTo(83.33, 2);
    expect(fast.strBand).toBe(BiStrBandKey.HIGH_GT_70);
    // 2) Inventory Turnover = ROUND(45M * 365 / 30) / 9M = 547.5M / 9M = 60.83
    expect(fast.inventoryTurnover).toBeCloseTo(60.83, 2);
    // 3) DOI = 18 / 3.0 = 6.00 days
    expect(fast.doiDays).toBeCloseTo(6.0, 2);
    // 4) Aging 4 buckets
    expect(fast.agingQty).toEqual({
      days0To30: 18,
      days31To60: 0,
      days61To90: 0,
      days90Plus: 0,
      total: 18,
    });
    expect(fast.agingValue0To30Vnd).toBe(9_000_000);
    // 5) GMROI = 27M / 9M = 3.00 -> EXCELLENT + capitalPriority = true (>= 2.5)
    expect(fast.gmroi).toBeCloseTo(3.0, 2);
    expect(fast.gmroiBand).toBe(BiGmroiBand.EXCELLENT);
    expect(fast.capitalPriority).toBe(true);
    // 6) ROP = ROUND(3.0 * 9 + 1.65 * 1.2 * SQRT(9)) = ROUND(27 + 5.94) = 33
    expect(fast.leadTimeDays).toBe(9);
    expect(fast.zScore).toBe(1.65);
    expect(fast.ropUnits).toBe(33);
    expect(fast.availableQty).toBe(18);
    expect(fast.inTransitQty).toBe(4);
    expect(fast.openPoQty).toBe(10);
    expect(fast.belowRop).toBe(true);
    expect(fast.deadStockClearanceCandidate).toBe(false);

    // SKU 2: Dead-Stock across ALL 4 aging buckets
    const dead = health.items.find((i) => i.skuId === SKU_DEAD_ID)!;
    expect(dead).toBeDefined();
    expect(dead.strPct).toBeCloseTo(9.09, 2);
    expect(dead.strBand).toBe(BiStrBandKey.LOW_LT_30);
    expect(dead.agingQty).toEqual({
      days0To30: 5,
      days31To60: 5,
      days61To90: 10,
      days90Plus: 20,
      total: 40,
    });
    expect(dead.agingValue0To30Vnd).toBe(2_000_000);
    expect(dead.agingValue31To60Vnd).toBe(2_000_000);
    expect(dead.agingValue61To90Vnd).toBe(4_000_000);
    expect(dead.agingValue90PlusVnd).toBe(8_000_000);
    expect(dead.dominantAgingBucket).toBe(BiAgingColumnKey.D90_PLUS);
    expect(dead.gmroi).toBeCloseTo(0.25, 2);
    expect(dead.gmroiBand).toBe(BiGmroiBand.LOW);
    expect(dead.capitalPriority).toBe(false);
    expect(dead.deadStockClearanceCandidate).toBe(true);

    // Verify heatmap placement
    const hotCell = health.heatmap.find(
      (c) => c.strBand === BiStrBandKey.HIGH_GT_70 && c.agingColumn === BiAgingColumnKey.D0_30,
    )!;
    expect(hotCell.skuCount).toBe(1);
    expect(hotCell.skuIds).toContain(SKU_FAST_ID);

    const deadCell = health.heatmap.find(
      (c) => c.strBand === BiStrBandKey.LOW_LT_30 && c.agingColumn === BiAgingColumnKey.D90_PLUS,
    )!;
    expect(deadCell.skuCount).toBe(1);
    expect(deadCell.skuIds).toContain(SKU_DEAD_ID);
    expect(deadCell.clearanceRecommended).toBe(true);
  }, 90_000);

  it('populates bi_supplier_profitability_facts and NHAP_AI v2 ERP pricing feed (MOQ tiers + WAC + AP exposure)', async () => {
    const supReport = await biService.getSupplierProfitability();
    expect(BiSupplierProfitabilityResponseDtoSchema.safeParse(supReport).success).toBe(true);
    expect(supReport.totalSuppliers).toBe(2);

    const supA = supReport.items.find((s) => s.supplierId === SUP_A_ID)!;
    expect(supA).toBeDefined();
    expect(supA.totalPos).toBe(2);
    expect(supA.totalPoValueVnd).toBe(30_000_000);
    expect(supA.totalGrnCount).toBe(1);
    expect(supA.totalLandedCostVnd).toBe(500_000);
    // GRN value = 48 * 500,000 + 500,000 landed = 24,500,000
    expect(supA.totalGrnValueVnd).toBe(24_500_000);
    // QC Defect % = 2 / 50 * 100 = 4.00%
    expect(supA.qcDefectRatePct).toBeCloseTo(4.0, 2);
    expect(supA.totalRtvCount).toBe(1);
    expect(supA.totalRtvValueVnd).toBe(1_000_000);
    expect(supA.debitOffsetVnd).toBe(1_000_000);
    expect(supA.onTimeInFullPct).toBeCloseTo(97.5, 2);
    expect(supA.avgLeadTimeDays).toBeCloseTo(9.0, 2);
    expect(supA.apBalanceDueVnd).toBe(13_500_000);
    // Net revenue (72M + 5.6M = 77.6M), GP (27M + 4M = 31M), Avg Inv (9M + 16M = 25M) -> GMROI = 31/25 = 1.24
    expect(supA.netRevenueVnd).toBe(77_600_000);
    expect(supA.grossProfitVnd).toBe(31_000_000);
    expect(supA.supplierGmroi).toBeCloseTo(1.24, 2);

    // NHAP_AI v2 ERP feed
    const nhapFeed = await biService.getNhapAiInputs({ skuId: SKU_FAST_ID });
    expect(nhapFeed.truncated).toBe(false);
    expect(nhapFeed.items).toHaveLength(1);
    const fastFeed = nhapFeed.items[0]!;
    expect(fastFeed.weightedAvgCostVnd).toBe(500_000);
    expect(fastFeed.lastGrnUnitCostVnd).toBe(495_000);
    expect(fastFeed.openPoQty).toBe(10);
    expect(fastFeed.inTransitQty).toBe(4);
    expect(fastFeed.ropUnits).toBe(33);
    expect(fastFeed.apBalanceDueVnd).toBe(13_500_000);
    expect(fastFeed.suppliers).toHaveLength(1);
    expect(NhapAiV2SupplierOptionSchema.safeParse(fastFeed.suppliers[0]).success).toBe(true);
    expect(fastFeed.suppliers[0]!.moq).toBe(20);
    expect(fastFeed.suppliers[0]!.priceTiers).toHaveLength(3);
    expect(fastFeed.suppliers[0]!.priceTiers![0]!.unitCostVnd).toBe(500_000);
    expect(fastFeed.suppliers[0]!.priceTiers![2]!.unitCostVnd).toBe(440_000);
  }, 90_000);

  it('enforces strict tenant isolation and zero cost/retail/margin leakage on Partner Forecast Calendar', async () => {
    const calendarA = await biService.getPartnerForecastCalendar(SUP_A_ID);
    // Strict allowlist schema check (throws if ANY unapproved key exists!)
    expect(PartnerForecastCalendarResponseSchema.safeParse(calendarA).success).toBe(true);
    expect(calendarA.supplierId).toBe(SUP_A_ID);
    expect(calendarA.horizonDays).toEqual([30, 60, 90]);
    expect(calendarA.items.map((i) => i.skuId).sort()).toEqual([SKU_DEAD_ID, SKU_FAST_ID].sort());
    // Strictly ZERO SKUs belonging to Supplier B
    expect(calendarA.items.some((i) => i.skuId === SKU_SUP_B_ID)).toBe(false);
    expect(calendarA.totalProjected30dUnits).toBeGreaterThan(0);
    expect(calendarA.totalProjected60dUnits).toBeGreaterThanOrEqual(calendarA.totalProjected30dUnits);
    expect(calendarA.totalProjected90dUnits).toBeGreaterThanOrEqual(calendarA.totalProjected60dUnits);

    // Zero cost/retail/margin strings anywhere in serialized payload
    const serialized = JSON.stringify(calendarA);
    for (const forbiddenKey of [
      'retailPrice',
      'salePrice',
      'weightedAvgCost',
      'unitCost',
      'gmroi',
      'marginPct',
      'grossProfit',
      'cogs',
      'apBalanceDue',
    ]) {
      expect(serialized).not.toContain(forbiddenKey);
    }

    // Controller rejects cross-tenant x-supplier-id header mismatch with 403 Forbidden
    const forgedReq = {
      headers: {
        'x-internal-secret': 'test-internal-secret',
        'x-supplier-id': SUP_B_ID,
      },
    } as unknown as Request;

    await expect(
      biController.getPartnerForecastCalendar(SUP_A_ID, undefined, forgedReq),
    ).rejects.toMatchObject({ status: 403 });
  }, 90_000);
});
