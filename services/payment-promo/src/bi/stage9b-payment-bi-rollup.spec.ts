import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createIsolatedPgClient,
  ensureOutboxAndProcessedEventsSchema,
  type AtelierDbClient,
  type AtelierDbExecutor,
} from '@atelier/db-client';
import type { PaymentDbService } from '../db/payment-db.service';
import { BiPaymentSummaryService } from './bi-payment-summary.service';

const SERIES_ID = '77000000-0000-4000-8000-000000000001';
const AFFILIATE_ID = '96111111-1111-4111-8111-111111111101';

describe('Stage 9B DoD #1 — Payment-Promo Zero-Truncation SQL Ledger Rollup (> 250 Transactions + E-Invoices + Affiliates, Real PGlite)', () => {
  let dbClient: AtelierDbClient;
  let tmpRoot: string;
  let biSummaryService: BiPaymentSummaryService;

  beforeAll(async () => {
    const projectTmp =
      process.env.TEMP || path.resolve(__dirname, '../../../../.project-data/tmp');
    fs.mkdirSync(projectTmp, { recursive: true });
    tmpRoot = fs.mkdtempSync(path.join(projectTmp, 'payment-stage9b-bi-'));

    dbClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://127.0.0.1:59999/payment_db_stage9b_bi',
      dbName: `payment_db_s9b_bi_${Date.now()}`,
      dataDirRoot: path.join(tmpRoot, 'pgdata'),
      forcePglite: true,
    });

    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../db/schema.sql'), 'utf8');
    // Execute TWICE to prove 100% DDL idempotency & preservation of Stage 7 immutability triggers
    await dbClient.exec(schemaSql);
    await dbClient.exec(schemaSql);
    await ensureOutboxAndProcessedEventsSchema(dbClient);

    const dbService = {
      isReady: () => true,
      query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
        dbClient.query<T>(sql, params),
      exec: (sql: string) => dbClient.exec(sql),
      transaction: <T>(fn: (tx: AtelierDbExecutor) => Promise<T>) => dbClient.transaction(fn),
    } as unknown as PaymentDbService;

    biSummaryService = new BiPaymentSummaryService(dbService);

    await dbClient.transaction(async (tx) => {
      // 1. Insert 260 SUCCEEDED charges (> legacy limit=200!) + 30 SUCCEEDED refunds + 30 FAILED/PENDING/EXPIRED
      await tx.query(
        `INSERT INTO payment_transactions (
           id, order_id, order_code, provider, tx_type, amount_vnd, gateway_fee_vnd, net_settled_vnd,
           status, idempotency_key, paid_at, created_at
         )
         SELECT
           md5('s9b-pay-chg-' || n::text)::uuid,
           md5('s9b-pay-ord-' || n::text)::uuid,
           'TX-S9B-' || LPAD(n::text, 5, '0'),
           CASE (n % 3) WHEN 0 THEN 'VIETQR' WHEN 1 THEN 'VNPAY' ELSE 'MOMO' END,
           'CHARGE',
           1500000 + ((n % 5) * 100000),
           15000 + ((n % 3) * 2500),
           (1500000 + ((n % 5) * 100000)) - (15000 + ((n % 3) * 2500)),
           'SUCCEEDED',
           'idem-chg-' || n::text,
           TIMESTAMPTZ '2026-11-30T10:00:00Z' - ((n % 10) * INTERVAL '1 day'),
           TIMESTAMPTZ '2026-11-30T10:00:00Z' - ((n % 10) * INTERVAL '1 day')
         FROM generate_series(1, 260) AS g(n)`,
      );

      await tx.query(
        `INSERT INTO payment_transactions (
           id, order_id, order_code, provider, tx_type, amount_vnd, gateway_fee_vnd, net_settled_vnd,
           status, idempotency_key, paid_at, created_at
         )
         SELECT
           md5('s9b-pay-ref-' || n::text)::uuid,
           md5('s9b-pay-ord-' || n::text)::uuid,
           'TX-S9B-' || LPAD(n::text, 5, '0'),
           'VIETQR',
           'REFUND',
           400000,
           0,
           0,
           'SUCCEEDED',
           'idem-ref-' || n::text,
           TIMESTAMPTZ '2026-11-30T11:00:00Z' - ((n % 10) * INTERVAL '1 day'),
           TIMESTAMPTZ '2026-11-30T11:00:00Z' - ((n % 10) * INTERVAL '1 day')
         FROM generate_series(1, 30) AS g(n)`,
      );

      // Non-settled noise transactions (must be strictly excluded)
      await tx.query(
        `INSERT INTO payment_transactions (
           id, order_id, order_code, provider, tx_type, amount_vnd, gateway_fee_vnd, net_settled_vnd,
           status, idempotency_key, created_at
         )
         SELECT
           md5('s9b-pay-bad-' || n::text)::uuid,
           md5('s9b-pay-bad-ord-' || n::text)::uuid,
           'TX-BAD-' || LPAD(n::text, 5, '0'),
           'VNPAY',
           'CHARGE',
           8888000,
           99000,
           0,
           CASE (n % 3) WHEN 0 THEN 'FAILED' WHEN 1 THEN 'PENDING' ELSE 'EXPIRED' END,
           'idem-bad-' || n::text,
           TIMESTAMPTZ '2026-11-28T10:00:00Z'
         FROM generate_series(1, 30) AS g(n)`,
      );

      // 2. Insert KOL Affiliate + 220 active commission rows (> 200!) + 20 CANCELLED rows
      await tx.query(
        `INSERT INTO kol_affiliates (id, code, display_name, channel_type, commission_rate_bps, status)
         VALUES ($1, 'KOL-S9B-TEST', 'KOL Stage 9B', 'TIKTOK', 800, 'ACTIVE')`,
        [AFFILIATE_ID],
      );

      await tx.query(
        `INSERT INTO affiliate_commission_ledger (
           id, affiliate_id, affiliate_code, order_id, order_code,
           net_order_basis_vnd, commission_rate_bps, original_commission_vnd, commission_vnd, clawback_vnd,
           status, created_at
         )
         SELECT
           md5('s9b-aff-' || n::text)::uuid,
           $1::uuid,
           'KOL-S9B-TEST',
           md5('s9b-pay-ord-' || n::text)::uuid,
           'TX-S9B-' || LPAD(n::text, 5, '0'),
           1500000,
           800,
           120000,
           CASE WHEN n <= 220 THEN 100000 ELSE 999000 END,
           CASE WHEN n <= 20 THEN 20000 ELSE 0 END,
           CASE
             WHEN n > 220 THEN 'CANCELLED'
             WHEN n <= 20 THEN 'CLAWBACK_RMA'
             WHEN n <= 120 THEN 'PAID'
             ELSE 'APPROVED'
           END,
           TIMESTAMPTZ '2026-11-30T10:00:00Z' - ((n % 10) * INTERVAL '1 day')
         FROM generate_series(1, 240) AS g(n)`,
        [AFFILIATE_ID],
      );

      // 3. Insert 260 Signed ORIGINAL E-Invoices + 25 ADJUSTMENT_DECREASE (negative grand_total) + 15 DRAFT/CANCELLED (excluded)
      await tx.query(
        `INSERT INTO einvoices (
           id, series_id, order_id, order_code, invoice_kind, form_code, symbol, invoice_number,
           status, buyer_type, buyer_full_name, buyer_address, buyer_email,
           subtotal_before_vat_vnd, vat_rate_pct, vat_amount_vnd, grand_total_vnd,
           cqt_signed_at, issued_at, created_at
         )
         SELECT
           md5('s9b-einv-' || n::text)::uuid,
           $1::uuid,
           md5('s9b-pay-ord-' || n::text)::uuid,
           'TX-S9B-' || LPAD(n::text, 5, '0'),
           'ORIGINAL',
           '1',
           '1C26TTR',
           LPAD(n::text, 8, '0'),
           CASE WHEN (n % 2) = 0 THEN 'SENT_TO_BUYER' ELSE 'CQT_SIGNED' END,
           'PERSONAL',
           'Khách hàng S9B',
           'Hà Nội',
           'buyer@atelier.local',
           1388889,
           8.00,
           111111,
           1500000,
           TIMESTAMPTZ '2026-11-30T10:00:00Z' - ((n % 10) * INTERVAL '1 day'),
           TIMESTAMPTZ '2026-11-30T10:00:00Z' - ((n % 10) * INTERVAL '1 day'),
           TIMESTAMPTZ '2026-11-30T10:00:00Z' - ((n % 10) * INTERVAL '1 day')
         FROM generate_series(1, 260) AS g(n)`,
        [SERIES_ID],
      );

      await tx.query(
        `INSERT INTO einvoices (
           id, series_id, order_id, order_code, rma_id, parent_einvoice_id, invoice_kind, form_code, symbol, invoice_number,
           status, buyer_type, buyer_full_name, buyer_address, buyer_email,
           subtotal_before_vat_vnd, vat_rate_pct, vat_amount_vnd, grand_total_vnd,
           cqt_signed_at, issued_at, created_at
         )
         SELECT
           md5('s9b-einv-adj-' || n::text)::uuid,
           $1::uuid,
           md5('s9b-pay-ord-' || n::text)::uuid,
           'TX-S9B-' || LPAD(n::text, 5, '0'),
           md5('s9b-rma-adj-' || n::text)::uuid,
           md5('s9b-einv-' || n::text)::uuid,
           'ADJUSTMENT_DECREASE',
           '1',
           '1C26TTR',
           LPAD((1000 + n)::text, 8, '0'),
           'CQT_SIGNED',
           'PERSONAL',
           'Khách hàng S9B',
           'Hà Nội',
           'buyer@atelier.local',
           -370370,
           8.00,
           -29630,
           -400000,
           TIMESTAMPTZ '2026-11-30T11:00:00Z' - ((n % 10) * INTERVAL '1 day'),
           TIMESTAMPTZ '2026-11-30T11:00:00Z' - ((n % 10) * INTERVAL '1 day'),
           TIMESTAMPTZ '2026-11-30T11:00:00Z' - ((n % 10) * INTERVAL '1 day')
         FROM generate_series(1, 25) AS g(n)`,
        [SERIES_ID],
      );

      await tx.query(
        `INSERT INTO einvoices (
           id, series_id, order_id, order_code, invoice_kind, form_code, symbol, invoice_number,
           status, buyer_type, buyer_full_name, buyer_address, buyer_email,
           subtotal_before_vat_vnd, vat_rate_pct, vat_amount_vnd, grand_total_vnd, created_at
         )
         SELECT
           md5('s9b-einv-draft-' || n::text)::uuid,
           $1::uuid,
           md5('s9b-einv-draft-ord-' || n::text)::uuid,
           'TX-DFT-' || LPAD(n::text, 5, '0'),
           'ORIGINAL',
           '1',
           '1C26TTR',
           NULL,
           CASE WHEN (n % 2) = 0 THEN 'DRAFT' ELSE 'CANCELLED' END,
           'PERSONAL',
           'Draft Buyer',
           'Hà Nội',
           'draft@atelier.local',
           9000000,
           8.00,
           720000,
           9720000,
           TIMESTAMPTZ '2026-11-28T10:00:00Z'
         FROM generate_series(1, 15) AS g(n)`,
        [SERIES_ID],
      );
    });
  }, 90_000);

  afterAll(async () => {
    if (dbClient) {
      await dbClient.close();
    }
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('rolls up >250 payment transactions, E-Invoices (signed + decrease adjustments), and affiliate commissions with ZERO truncation and 0₫ variance', async () => {
    const summary = await biSummaryService.getPaymentEInvoiceSummary({});

    expect(summary.truncated).toBe(false);
    // Strictly exceeds legacy limit=200 cap!
    expect(summary.succeededChargeCount).toBe(260);
    expect(summary.refundCount).toBe(30);
    expect(summary.affiliateLedgerCount).toBe(220);
    expect(summary.einvoiceSignedCount).toBe(260);
    expect(summary.einvoiceAdjustmentCount).toBe(25);

    // Exact ground-truth checks:
    // 260 charges: avg amount = 1,500,000 + avg(0,100k,200k,300k,400k)=200k -> 1,700,000 * 260 = 442,000,000
    expect(summary.totalChargedVnd).toBe(442_000_000);
    // 30 refunds * 400,000 = 12,000,000
    expect(summary.refundTotalVnd).toBe(12_000_000);
    // Gateway fee: 260 rows cycling (15000, 17500, 20000): 86*15000 + 87*17500 + 87*20000 = 1,290,000 + 1,522,500 + 1,740,000 = 4,552,500
    expect(summary.gatewayFeeVnd).toBe(4_552_500);
    // Net settled = 442,000,000 - 4,552,500 - 12,000,000 = 425,447,500
    expect(summary.netSettledVnd).toBe(425_447_500);

    // Affiliate: 220 * 100,000 = 22,000,000 (20 CANCELLED rows excluded!), clawback 20 * 20,000 = 400,000
    expect(summary.affiliateCommissionVnd).toBe(22_000_000);
    expect(summary.affiliateClawbackVnd).toBe(400_000);

    // E-Invoice: 260 * 1,500,000 = 390,000,000 signed; 25 * (-400,000) = -10,000,000 adjustment; net = 380,000,000 (15 DRAFT/CANCELLED excluded!)
    expect(summary.einvoiceSignedTotalVnd).toBe(390_000_000);
    expect(summary.einvoiceAdjustmentTotalVnd).toBe(-10_000_000);
    expect(summary.einvoiceNetTotalVnd).toBe(380_000_000);

    // Daily breakdown sums === exact grand totals (0₫ variance across 10 days)
    expect(summary.dailyBreakdown).toHaveLength(10);
    expect(summary.dailyBreakdown.reduce((s, d) => s + d.totalChargedVnd, 0)).toBe(
      summary.totalChargedVnd,
    );
    expect(summary.dailyBreakdown.reduce((s, d) => s + d.gatewayFeeVnd, 0)).toBe(
      summary.gatewayFeeVnd,
    );
    expect(summary.dailyBreakdown.reduce((s, d) => s + d.netSettledVnd, 0)).toBe(
      summary.netSettledVnd,
    );
    expect(summary.dailyBreakdown.reduce((s, d) => s + d.affiliateCommissionVnd, 0)).toBe(
      summary.affiliateCommissionVnd,
    );
    expect(summary.dailyBreakdown.reduce((s, d) => s + d.einvoiceNetTotalVnd, 0)).toBe(
      summary.einvoiceNetTotalVnd,
    );

    // Provider breakdown sums === grand totals
    expect(summary.byProvider).toHaveLength(3);
    expect(summary.byProvider.reduce((s, p) => s + p.chargedVnd, 0)).toBe(summary.totalChargedVnd);
  }, 90_000);
});
