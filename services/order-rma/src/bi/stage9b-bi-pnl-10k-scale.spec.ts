import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BiPnlWaterfallResponseDtoSchema } from '@atelier/contracts';
import {
  createIsolatedPgClient,
  ensureOutboxAndProcessedEventsSchema,
  type AtelierDbClient,
  type AtelierDbExecutor,
} from '@atelier/db-client';
import type { OrderDbService } from '../db/order-db.service';
import { BiPnlReportingService } from './bi-pnl-reporting.service';

const SKU_1 = '91000000-0000-4000-8000-000000000001';
const SKU_2 = '91000000-0000-4000-8000-000000000002';
const SKU_3 = '91000000-0000-4000-8000-000000000003';
const PROD_1 = '92000000-0000-4000-8000-000000000001';
const PROD_2 = '92000000-0000-4000-8000-000000000002';
const PROD_3 = '92000000-0000-4000-8000-000000000003';
const VAR_1 = '93000000-0000-4000-8000-000000000001';
const VAR_2 = '93000000-0000-4000-8000-000000000002';
const VAR_3 = '93000000-0000-4000-8000-000000000003';
const SUP_A = '11111111-1111-4111-8111-111111111101';
const SUP_B = '22222222-2222-4222-8222-222222222202';

function wrapOrderDb(client: AtelierDbClient): OrderDbService {
  return {
    isReady: () => true,
    query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
      client.query<T>(sql, params),
    exec: (sql: string) => client.exec(sql),
    transaction: <T>(fn: (tx: AtelierDbExecutor) => Promise<T>) => client.transaction(fn),
  } as unknown as OrderDbService;
}

describe('Stage 9B DoD #1 — Order-RMA SQL BI 4-Layer P&L Waterfall (> 10,000 Orders Zero-Truncation & 0₫ Reconciliation, Real PGlite)', () => {
  let pgClient: AtelierDbClient;
  let tempRoot: string;
  let biService: BiPnlReportingService;

  beforeAll(async () => {
    const projectTmp =
      process.env.TEMP || path.resolve(__dirname, '../../../../.project-data/tmp');
    fs.mkdirSync(projectTmp, { recursive: true });
    tempRoot = path.join(projectTmp, `pglite-order-s9b-10k-${randomUUID().slice(0, 8)}`);

    pgClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://localhost/order_db_s9b_10k',
      dbName: 'order_db_s9b_10k',
      dataDirRoot: tempRoot,
      forcePglite: true,
    });

    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../db/schema.sql'), 'utf8');
    // Execute DDL TWICE to prove 100% idempotency of fact tables, MVs, and unique indexes
    await pgClient.exec(schemaSql);
    await ensureOutboxAndProcessedEventsSchema(pgClient);
    await pgClient.exec(schemaSql);

    biService = new BiPnlReportingService(wrapOrderDb(pgClient));

    // Bulk-insert 10,050 realistic orders in pure SQL inside a single transaction (< 2s in PGlite):
    // - 8,040 valid confirmed/paid orders (CONFIRMED/PACKING/SHIPPED/DELIVERED/COMPLETED)
    // - 2,010 excluded non-revenue orders (PENDING_RESERVATION, FAILED_OUT_OF_STOCK, AWAITING_PAYMENT, CANCELLED, LATE_PAYMENT_NEEDS_REFUND)
    // - Multi-item orders (every even valid order has 2 items across 2 SKUs/categories/seasons/suppliers -> 12,060 valid items!)
    // - Voucher + Combo + Loyalty discounts, Shipping Subsidies, Packaging Costs, Gateway Fees, Affiliate Commissions
    // - Partial & Full Completed RMAs (with restock COGS reversal & shrinkage loss) + Pending/Rejected RMAs (must be ignored!)
    await pgClient.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO orders (
           id, order_code, idempotency_key, status, order_channel,
           subtotal_vnd, combo_discount_vnd, voucher_discount_vnd, loyalty_discount_vnd,
           packaging_fee_vnd, packaging_cost_vnd, shipping_fee_vnd, shipping_actual_fee_vnd,
           gateway_fee_vnd, affiliate_commission_vnd, grand_total_vnd,
           payment_method, shipping_method, shipping_address_jsonb, created_at, updated_at
         )
         SELECT
           md5('s9b-order-' || n::text)::uuid AS id,
           'S9B-' || LPAD(n::text, 6, '0') AS order_code,
           'idem-s9b-' || n::text AS idempotency_key,
           CASE
             WHEN (n % 5) = 0 THEN
               CASE ((n / 5) % 5)
                 WHEN 0 THEN 'PENDING_RESERVATION'
                 WHEN 1 THEN 'FAILED_OUT_OF_STOCK'
                 WHEN 2 THEN 'AWAITING_PAYMENT'
                 WHEN 3 THEN 'CANCELLED'
                 ELSE 'LATE_PAYMENT_NEEDS_REFUND'
               END
             ELSE
               CASE (n % 5)
                 WHEN 1 THEN 'COMPLETED'
                 WHEN 2 THEN 'DELIVERED'
                 WHEN 3 THEN 'CONFIRMED'
                 ELSE 'SHIPPED'
               END
           END AS status,
           CASE (n % 3)
             WHEN 0 THEN 'STOREFRONT'
             WHEN 1 THEN 'SHOWROOM_POS'
             ELSE 'TELESALE'
           END AS order_channel,
           CASE WHEN (n % 5) = 0 THEN 9999000 ELSE (CASE WHEN (n % 2) = 0 THEN 2600000 ELSE 1500000 END) END AS subtotal_vnd,
           CASE WHEN (n % 5) = 0 THEN 0 ELSE (CASE WHEN (n % 4) = 0 THEN 120000 ELSE 0 END) END AS combo_discount_vnd,
           CASE WHEN (n % 5) = 0 THEN 0 ELSE (CASE WHEN (n % 3) = 0 THEN 80000 ELSE 25000 END) END AS voucher_discount_vnd,
           CASE WHEN (n % 5) = 0 THEN 0 ELSE (CASE WHEN (n % 6) = 0 THEN 45000 ELSE 0 END) END AS loyalty_discount_vnd,
           30000 AS packaging_fee_vnd,
           CASE WHEN (n % 5) = 0 THEN 0 ELSE 35000 END AS packaging_cost_vnd,
           CASE WHEN (n % 2) = 0 THEN 0 ELSE 30000 END AS shipping_fee_vnd,
           CASE WHEN (n % 2) = 0 THEN 42000 ELSE 28000 END AS shipping_actual_fee_vnd,
           CASE WHEN (n % 5) = 0 THEN 0 ELSE 18500 END AS gateway_fee_vnd,
           CASE WHEN (n % 5) = 0 THEN 0 ELSE (CASE WHEN (n % 7) = 0 THEN 65000 ELSE 0 END) END AS affiliate_commission_vnd,
           CASE WHEN (n % 5) = 0 THEN 9999000 ELSE 1400000 END AS grand_total_vnd,
           'VIETQR' AS payment_method,
           'GHN' AS shipping_method,
           '{"recipientName":"Test BI","phone":"0900000000","city":"Ha Noi"}'::jsonb AS shipping_address_jsonb,
           (TIMESTAMPTZ '2026-11-30T12:00:00Z' - (((n + (n / 30)) % 30) * INTERVAL '1 day')) AS created_at,
           (TIMESTAMPTZ '2026-11-30T12:00:00Z' - (((n + (n / 30)) % 30) * INTERVAL '1 day')) AS updated_at
         FROM generate_series(1, 10050) AS g(n)`,
      );

      // Primary item for ALL 10,050 orders (including huge fake items on excluded orders!)
      await tx.query(
        `INSERT INTO order_items (
           id, order_id, product_id, variant_id, sku_id, sku_code,
           product_name, color_name, size_code, unit_price_vnd,
           allocated_discount_vnd, net_refundable_unit_vnd, qty,
           unit_cost_snapshot_vnd, cogs_total_vnd,
           category_id, seasonal_collection_id, supplier_id
         )
         SELECT
           md5('s9b-item1-' || n::text)::uuid AS id,
           md5('s9b-order-' || n::text)::uuid AS order_id,
           CASE WHEN (n % 2) = 0 THEN $1::uuid ELSE $2::uuid END AS product_id,
           CASE WHEN (n % 2) = 0 THEN $3::uuid ELSE $4::uuid END AS variant_id,
           CASE WHEN (n % 2) = 0 THEN $5::uuid ELSE $6::uuid END AS sku_id,
           CASE WHEN (n % 2) = 0 THEN 'AT-S9B-SILK-M' ELSE 'AT-S9B-LINEN-L' END AS sku_code,
           CASE WHEN (n % 2) = 0 THEN 'Đầm Lụa Tơ Tằm Ivory' ELSE 'Blazer Linen Cát Ngà' END AS product_name,
           'Ivory' AS color_name,
           'M' AS size_code,
           CASE WHEN (n % 5) = 0 THEN 9999000 ELSE 1500000 END AS unit_price_vnd,
           0 AS allocated_discount_vnd,
           1500000 AS net_refundable_unit_vnd,
           1 AS qty,
           CASE WHEN (n % 2) = 0 THEN 620000 ELSE 540000 END AS unit_cost_snapshot_vnd,
           CASE WHEN (n % 2) = 0 THEN 620000 ELSE 540000 END AS cogs_total_vnd,
           CASE WHEN (n % 2) = 0 THEN 'cat-dress' ELSE 'cat-blazer' END AS category_id,
           CASE WHEN (n % 4) = 0 THEN 'AW26_HERITAGE' ELSE 'SS26_ATELIER' END AS seasonal_collection_id,
           CASE WHEN (n % 2) = 0 THEN $7::uuid ELSE $8::uuid END AS supplier_id
         FROM generate_series(1, 10050) AS g(n)`,
        [PROD_1, PROD_2, VAR_1, VAR_2, SKU_1, SKU_2, SUP_A, SUP_B],
      );

      // Second item for every EVEN valid order (multi-item proportional allocation w/ 0₫ residual test!)
      await tx.query(
        `INSERT INTO order_items (
           id, order_id, product_id, variant_id, sku_id, sku_code,
           product_name, color_name, size_code, unit_price_vnd,
           allocated_discount_vnd, net_refundable_unit_vnd, qty,
           unit_cost_snapshot_vnd, cogs_total_vnd,
           category_id, seasonal_collection_id, supplier_id
         )
         SELECT
           md5('s9b-item2-' || n::text)::uuid AS id,
           md5('s9b-order-' || n::text)::uuid AS order_id,
           $1::uuid AS product_id,
           $2::uuid AS variant_id,
           $3::uuid AS sku_id,
           'AT-S9B-SCARF-OS' AS sku_code,
           'Khăn Lụa Heritage' AS product_name,
           'Gold' AS color_name,
           'OS' AS size_code,
           1100000 AS unit_price_vnd,
           0 AS allocated_discount_vnd,
           1100000 AS net_refundable_unit_vnd,
           1 AS qty,
           410000 AS unit_cost_snapshot_vnd,
           410000 AS cogs_total_vnd,
           'cat-accessory' AS category_id,
           'AW26_HERITAGE' AS seasonal_collection_id,
           $4::uuid AS supplier_id
         FROM generate_series(1, 10050) AS g(n)
         WHERE (n % 5) <> 0 AND (n % 2) = 0`,
        [PROD_3, VAR_3, SKU_3, SUP_B],
      );

      // Shipments with actual carrier fees for every 3rd valid order (overrides order.shipping_actual_fee_vnd)
      await tx.query(
        `INSERT INTO shipments (
           id, order_id, warehouse_code, carrier, tracking_code, status,
           actual_fee_vnd, created_at, updated_at
         )
         SELECT
           md5('s9b-ship-' || n::text)::uuid AS id,
           md5('s9b-order-' || n::text)::uuid AS order_id,
           'HN_ATELIER' AS warehouse_code,
           'GHN' AS carrier,
           'TRK-S9B-' || LPAD(n::text, 6, '0') AS tracking_code,
           'DELIVERED' AS status,
           47000 AS actual_fee_vnd,
           (TIMESTAMPTZ '2026-11-30T12:00:00Z' - (((n + (n / 30)) % 30) * INTERVAL '1 day')) AS created_at,
           (TIMESTAMPTZ '2026-11-30T12:00:00Z' - (((n + (n / 30)) % 30) * INTERVAL '1 day')) AS updated_at
         FROM generate_series(1, 10050) AS g(n)
         WHERE (n % 5) <> 0 AND (n % 3) = 0`,
      );

      // Completed RMAs (every 50th valid order: 160 RMAs with restock reversal & shrinkage loss)
      // + Pending RMAs (every 101st valid order: must NOT deduct from revenue/COGS/CM!)
      await tx.query(
        `INSERT INTO rma_requests (
           id, rma_code, order_id, rma_type, exchange_mode, status, reason_code,
           refund_amount_vnd, restock_cogs_reversal_vnd, rma_shrinkage_loss_vnd,
           created_at, updated_at
         )
         SELECT
           md5('s9b-rma-' || n::text)::uuid AS id,
           'RMA-S9B-' || LPAD(n::text, 6, '0') AS rma_code,
           md5('s9b-order-' || n::text)::uuid AS order_id,
           'RETURN_REFUND' AS rma_type,
           'NONE' AS exchange_mode,
           CASE WHEN (n % 50) = 1 THEN 'RMA_COMPLETED' ELSE 'RMA_REQUESTED' END AS status,
           'SIZE_NOT_FIT' AS reason_code,
           CASE WHEN (n % 100) = 1 THEN 1400000 ELSE 700000 END AS refund_amount_vnd,
           CASE WHEN (n % 100) = 1 THEN 540000 ELSE 0 END AS restock_cogs_reversal_vnd,
           CASE WHEN (n % 100) = 1 THEN 0 ELSE 210000 END AS rma_shrinkage_loss_vnd,
           (TIMESTAMPTZ '2026-11-30T12:00:00Z' - (((n + (n / 30)) % 30) * INTERVAL '1 day')) AS created_at,
           (TIMESTAMPTZ '2026-11-30T12:00:00Z' - (((n + (n / 30)) % 30) * INTERVAL '1 day')) AS updated_at
         FROM generate_series(1, 10050) AS g(n)
         WHERE (n % 5) <> 0 AND ((n % 50) = 1 OR (n % 101) = 2)`,
      );

      // Link rma_items for completed RMAs
      await tx.query(
        `INSERT INTO rma_items (
           id, rma_id, order_item_id, sku_id, product_id, size_purchased, qty
         )
         SELECT
           md5('s9b-rmai-' || n::text)::uuid AS id,
           md5('s9b-rma-' || n::text)::uuid AS rma_id,
           md5('s9b-item1-' || n::text)::uuid AS order_item_id,
           CASE WHEN (n % 2) = 0 THEN $1::uuid ELSE $2::uuid END AS sku_id,
           CASE WHEN (n % 2) = 0 THEN $3::uuid ELSE $4::uuid END AS product_id,
           'M' AS size_purchased,
           1 AS qty
         FROM generate_series(1, 10050) AS g(n)
         WHERE (n % 5) <> 0 AND (n % 50) = 1`,
        [SKU_1, SKU_2, PROD_1, PROD_2],
      );
    });
  }, 90_000);

  afterAll(async () => {
    if (pgClient) {
      await pgClient.close();
    }
    if (tempRoot && fs.existsSync(tempRoot)) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('refreshes bi_daily_pnl_facts & mv_bi_daily_pnl_summary across 10,050 orders with ZERO truncation and EXACT 0₫ variance across all 4 P&L Waterfall layers', async () => {
    const refreshResult = await biService.refreshBiDailyPnlFacts();
    expect(refreshResult.factRowsWritten).toBeGreaterThan(0);
    expect(refreshResult.orderCountRowsWritten).toBeGreaterThan(0);
    expect(['CONCURRENTLY', 'STANDARD']).toContain(refreshResult.mvRefreshMode);

    // Independently compute raw ground-truth totals from raw tables (zero fact table usage!)
    const rawTotals = await pgClient.query<{
      total_orders: string | number;
      valid_orders: string | number;
      excluded_orders: string | number;
      voucher_discount_vnd: string | number | bigint;
      combo_discount_vnd: string | number | bigint;
      loyalty_discount_vnd: string | number | bigint;
      shipping_subsidy_vnd: string | number | bigint;
      packaging_cost_vnd: string | number | bigint;
      gateway_fee_vnd: string | number | bigint;
      affiliate_commission_vnd: string | number | bigint;
    }>(
      `WITH ship_agg AS (
         SELECT order_id, SUM(COALESCE(actual_fee_vnd, 0))::bigint AS actual_fee, BOOL_OR(actual_fee_vnd IS NOT NULL) AS has_fee
         FROM shipments GROUP BY order_id
       )
       SELECT
         COUNT(*)::int AS total_orders,
         COUNT(*) FILTER (WHERE status IN ('CONFIRMED','PACKING','SHIPPED','DELIVERED','COMPLETED'))::int AS valid_orders,
         COUNT(*) FILTER (WHERE status IN ('PENDING_RESERVATION','FAILED_OUT_OF_STOCK','AWAITING_PAYMENT','CANCELLED','LATE_PAYMENT_NEEDS_REFUND'))::int AS excluded_orders,
         COALESCE(SUM(voucher_discount_vnd) FILTER (WHERE status IN ('CONFIRMED','PACKING','SHIPPED','DELIVERED','COMPLETED')), 0)::bigint AS voucher_discount_vnd,
         COALESCE(SUM(combo_discount_vnd) FILTER (WHERE status IN ('CONFIRMED','PACKING','SHIPPED','DELIVERED','COMPLETED')), 0)::bigint AS combo_discount_vnd,
         COALESCE(SUM(loyalty_discount_vnd) FILTER (WHERE status IN ('CONFIRMED','PACKING','SHIPPED','DELIVERED','COMPLETED')), 0)::bigint AS loyalty_discount_vnd,
         COALESCE(SUM(
           GREATEST(0::bigint, COALESCE(CASE WHEN sa.has_fee THEN sa.actual_fee ELSE NULL END, o.shipping_actual_fee_vnd, o.shipping_fee_vnd, 0) - COALESCE(o.shipping_fee_vnd, 0))
         ) FILTER (WHERE o.status IN ('CONFIRMED','PACKING','SHIPPED','DELIVERED','COMPLETED')), 0)::bigint AS shipping_subsidy_vnd,
         COALESCE(SUM(packaging_cost_vnd) FILTER (WHERE status IN ('CONFIRMED','PACKING','SHIPPED','DELIVERED','COMPLETED')), 0)::bigint AS packaging_cost_vnd,
         COALESCE(SUM(gateway_fee_vnd) FILTER (WHERE status IN ('CONFIRMED','PACKING','SHIPPED','DELIVERED','COMPLETED')), 0)::bigint AS gateway_fee_vnd,
         COALESCE(SUM(affiliate_commission_vnd) FILTER (WHERE status IN ('CONFIRMED','PACKING','SHIPPED','DELIVERED','COMPLETED')), 0)::bigint AS affiliate_commission_vnd
       FROM orders o
       LEFT JOIN ship_agg sa ON sa.order_id = o.id`,
    );

    const rawItems = await pgClient.query<{
      gmv_vnd: string | number | bigint;
      gross_cogs_vnd: string | number | bigint;
    }>(
      `SELECT
         COALESCE(SUM(oi.unit_price_vnd * oi.qty), 0)::bigint AS gmv_vnd,
         COALESCE(SUM(oi.unit_cost_snapshot_vnd * oi.qty), 0)::bigint AS gross_cogs_vnd
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
       WHERE o.status IN ('CONFIRMED','PACKING','SHIPPED','DELIVERED','COMPLETED')`,
    );

    const rawRmas = await pgClient.query<{
      rma_refund_vnd: string | number | bigint;
      restock_cogs_reversal_vnd: string | number | bigint;
      rma_shrinkage_loss_vnd: string | number | bigint;
    }>(
      `SELECT
         COALESCE(SUM(r.refund_amount_vnd), 0)::bigint AS rma_refund_vnd,
         COALESCE(SUM(r.restock_cogs_reversal_vnd), 0)::bigint AS restock_cogs_reversal_vnd,
         COALESCE(SUM(r.rma_shrinkage_loss_vnd), 0)::bigint AS rma_shrinkage_loss_vnd
       FROM rma_requests r
       JOIN orders o ON o.id = r.order_id
       WHERE r.status = 'RMA_COMPLETED'
         AND o.status IN ('CONFIRMED','PACKING','SHIPPED','DELIVERED','COMPLETED')`,
    );

    const t = rawTotals.rows[0]!;
    const i = rawItems.rows[0]!;
    const r = rawRmas.rows[0]!;

    const expectedGmv = Number(i.gmv_vnd);
    const expectedVoucher = Number(t.voucher_discount_vnd);
    const expectedCombo = Number(t.combo_discount_vnd);
    const expectedLoyalty = Number(t.loyalty_discount_vnd);
    const expectedRmaRefund = Number(r.rma_refund_vnd);
    const expectedNetRevenue =
      expectedGmv - expectedVoucher - expectedCombo - expectedLoyalty - expectedRmaRefund;
    const expectedRealizedCogs = Number(i.gross_cogs_vnd) - Number(r.restock_cogs_reversal_vnd);
    const expectedGrossProfit = expectedNetRevenue - expectedRealizedCogs;
    const expectedShippingSubsidy = Number(t.shipping_subsidy_vnd);
    const expectedGatewayFee = Number(t.gateway_fee_vnd);
    const expectedPackagingCost = Number(t.packaging_cost_vnd);
    const expectedAffiliateCost = Number(t.affiliate_commission_vnd);
    const expectedShrinkage = Number(r.rma_shrinkage_loss_vnd);
    const expectedCm =
      expectedGrossProfit -
      expectedShippingSubsidy -
      expectedGatewayFee -
      expectedPackagingCost -
      expectedAffiliateCost -
      expectedShrinkage;

    // Pass matching inventory_ledger / payment_transactions / einvoices ledger snapshots
    const report = await biService.getPnlWaterfall(
      {},
      {
        inventoryLedgerCogsVnd: expectedRealizedCogs,
        inventoryLedgerReferenceCount: 12_060,
        paymentTransactionsNetSettledVnd: expectedNetRevenue - expectedGatewayFee,
        paymentTransactionsReferenceCount: 8_040,
        einvoiceSignedTotalVnd: expectedNetRevenue + expectedRmaRefund,
        einvoiceAdjustmentTotalVnd: -expectedRmaRefund,
        einvoiceNetTotalVnd: expectedNetRevenue,
        einvoicesReferenceCount: 8_040,
      },
    );

    // 1. Validates cleanly against canonical @atelier/contracts Zod schema
    const parsed = BiPnlWaterfallResponseDtoSchema.safeParse(report);
    expect(parsed.success).toBe(true);

    // 2. Proves ZERO truncation across 10,050 orders (no 200 / 1000 row cap!)
    expect(report.truncated).toBe(false);
    expect(report.totalOrders).toBe(10_050);
    expect(report.totalValidOrders).toBe(8_040);
    expect(report.excludedNonRevenueOrders).toBe(2_010);
    expect(Number(t.valid_orders)).toBe(8_040);
    expect(Number(t.excluded_orders)).toBe(2_010);

    // 3. Proves EXACT 0₫ variance across ALL 4 P&L Waterfall layers
    expect(report.gmvVnd).toBe(expectedGmv);
    expect(report.voucherDiscountVnd).toBe(expectedVoucher);
    expect(report.comboDiscountVnd).toBe(expectedCombo);
    expect(report.loyaltyDiscountVnd).toBe(expectedLoyalty);
    expect(report.rmaRefundVnd).toBe(expectedRmaRefund);
    expect(report.netRevenueVnd).toBe(expectedNetRevenue);
    expect(report.realizedCogsVnd).toBe(expectedRealizedCogs);
    expect(report.grossProfitVnd).toBe(expectedGrossProfit);
    expect(report.shippingSubsidyVnd).toBe(expectedShippingSubsidy);
    expect(report.gatewayFeeVnd).toBe(expectedGatewayFee);
    expect(report.packagingCostVnd).toBe(expectedPackagingCost);
    expect(report.affiliateCommissionVnd).toBe(expectedAffiliateCost);
    expect(report.rmaShrinkageLossVnd).toBe(expectedShrinkage);
    expect(report.contributionMarginVnd).toBe(expectedCm);

    // 4. Proves 0₫ reconciliation across order_db, inventory_ledger, payment_transactions & einvoices
    expect(report.ledgerReconciliation.reconciled).toBe(true);
    expect(report.ledgerReconciliation.reconciledZeroVariance).toBe(true);
    expect(report.ledgerReconciliation.totalVarianceVnd).toBe(0);
    expect(report.ledgerReconciliation.gmvVarianceVnd).toBe(0);
    expect(report.ledgerReconciliation.netRevenueVarianceVnd).toBe(0);
    expect(report.ledgerReconciliation.realizedCogsVarianceVnd).toBe(0);
    expect(report.ledgerReconciliation.grossProfitVarianceVnd).toBe(0);
    expect(report.ledgerReconciliation.contributionMarginVarianceVnd).toBe(0);
    expect(report.ledgerReconciliation.inventoryLedgerVarianceVnd).toBe(0);
    expect(report.ledgerReconciliation.paymentTransactionsVarianceVnd).toBe(0);
    expect(report.ledgerReconciliation.einvoicesVarianceVnd).toBe(0);

    // 5. Daily series sum === grand totals (0₫ drift across 30 days)
    expect(report.dailySeries).toHaveLength(30);
    const sumDailyGmv = report.dailySeries.reduce((s, d) => s + d.gmvVnd, 0);
    const sumDailyCm = report.dailySeries.reduce((s, d) => s + (d.contributionMarginVnd ?? 0), 0);
    expect(sumDailyGmv).toBe(expectedGmv);
    expect(sumDailyCm).toBe(expectedCm);

    // 6. Multi-dimensional breakdowns sum === grand totals
    expect(report.byChannel?.length).toBe(3);
    expect(report.byCategory?.length).toBe(3);
    expect(report.bySeason?.length).toBe(2);
    expect(report.bySupplier?.length).toBe(2);
    expect(report.byChannel!.reduce((s, c) => s + c.gmvVnd, 0)).toBe(expectedGmv);
    expect(report.bySupplier!.reduce((s, c) => s + c.gmvVnd, 0)).toBe(expectedGmv);
  }, 90_000);

  it('supports multi-dimensional filters and computes SQL SKU sales velocity (7/14/30d + avgDailySales + sigmaDailyDemand)', async () => {
    const posFiltered = await biService.getPnlWaterfall({
      orderChannel: 'SHOWROOM_POS',
      supplierId: SUP_A,
      seasonalCollectionId: 'AW26_HERITAGE',
    });
    expect(posFiltered.truncated).toBe(false);
    expect(posFiltered.totalValidOrders).toBeGreaterThan(0);
    expect(posFiltered.byChannel).toHaveLength(1);
    expect(posFiltered.byChannel![0]!.dimensionId).toBe('SHOWROOM_POS');
    expect(posFiltered.bySupplier).toHaveLength(1);
    expect(posFiltered.bySupplier![0]!.dimensionId).toBe(SUP_A);

    const velocity = await biService.getSkuSalesVelocity({
      windowDays: 30,
      asOfDate: '2026-11-30',
    });
    expect(velocity.truncated).toBe(false);
    expect(velocity.totalSkus).toBe(3);
    const silkVel = velocity.items.find((v) => v.skuId === SKU_1);
    expect(silkVel).toBeDefined();
    expect(silkVel!.unitsSold30d).toBeGreaterThan(1_000);
    expect(silkVel!.unitsSold7d).toBeGreaterThan(0);
    expect(silkVel!.unitsSold14d).toBeGreaterThan(silkVel!.unitsSold7d);
    expect(silkVel!.avgDailySales).toBeGreaterThan(100);
    expect(silkVel!.sigmaDailyDemand).toBeGreaterThanOrEqual(0);
    expect(silkVel!.grossProfitVnd).toBe(silkVel!.netRevenueVnd - silkVel!.realizedCogsVnd);
  }, 90_000);
});
