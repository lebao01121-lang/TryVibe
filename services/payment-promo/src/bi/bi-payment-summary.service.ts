import { Injectable } from '@nestjs/common';
import { PaymentDbService } from '../db/payment-db.service';

export interface BiPaymentEInvoiceSummaryQuery {
  dateFrom?: string;
  dateTo?: string;
  range?: '7d' | '30d' | '90d' | 'all' | string;
}

export interface BiPaymentProviderRollup {
  provider: string;
  chargeCount: number;
  chargedVnd: number;
  refundCount: number;
  refundTotalVnd: number;
  gatewayFeeVnd: number;
  netSettledVnd: number;
}

export interface BiPaymentEInvoiceDailyPoint {
  date: string;
  succeededChargeCount: number;
  refundCount: number;
  totalChargedVnd: number;
  refundTotalVnd: number;
  gatewayFeeVnd: number;
  netSettledVnd: number;
  affiliateCommissionVnd: number;
  affiliateClawbackVnd: number;
  einvoiceSignedCount: number;
  einvoiceAdjustmentCount: number;
  einvoiceSignedTotalVnd: number;
  einvoiceAdjustmentTotalVnd: number;
  einvoiceNetTotalVnd: number;
  einvoiceVatTotalVnd: number;
}

export interface BiPaymentEInvoiceSummaryResult {
  dateFrom?: string;
  dateTo?: string;
  // Payment Transaction SQL Rollups (ZERO pagination / ZERO limit=200 truncation!)
  succeededChargeCount: number;
  refundCount: number;
  totalChargedVnd: number;
  refundTotalVnd: number;
  gatewayFeeVnd: number;
  netSettledVnd: number;
  // Affiliate / Marketing Commission Ledger SQL Rollups
  affiliateLedgerCount: number;
  affiliateCommissionVnd: number;
  affiliateClawbackVnd: number;
  // Vietnam E-Invoice (NĐ 123 / TT 78) SQL Rollups
  einvoiceSignedCount: number;
  einvoiceAdjustmentCount: number;
  einvoiceSignedTotalVnd: number;
  einvoiceAdjustmentTotalVnd: number;
  einvoiceNetTotalVnd: number;
  einvoiceVatTotalVnd: number;
  // Breakdowns
  byProvider: BiPaymentProviderRollup[];
  dailyBreakdown: BiPaymentEInvoiceDailyPoint[];
  truncated: false;
  generatedAt: string;
}

function toInt(value: string | number | bigint | null | undefined): number {
  if (typeof value === 'bigint') return Number(value);
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? Math.round(n) : 0;
}

function resolveDateWindow(rawQuery: BiPaymentEInvoiceSummaryQuery): {
  dateFromIso?: string;
  dateToIso?: string;
} {
  let dateFromIso: string | undefined;
  let dateToIso: string | undefined;

  if (rawQuery.dateFrom && rawQuery.dateFrom.trim().length > 0) {
    const trimmed = rawQuery.dateFrom.trim();
    const candidate = /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
      ? `${trimmed}T00:00:00.000Z`
      : trimmed;
    const d = new Date(candidate);
    if (Number.isFinite(d.getTime())) {
      dateFromIso = d.toISOString();
    }
  }
  if (rawQuery.dateTo && rawQuery.dateTo.trim().length > 0) {
    const trimmed = rawQuery.dateTo.trim();
    const candidate = /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
      ? `${trimmed}T23:59:59.999Z`
      : trimmed;
    const d = new Date(candidate);
    if (Number.isFinite(d.getTime())) {
      dateToIso = d.toISOString();
    }
  }

  if (!dateFromIso && rawQuery.range && rawQuery.range !== 'all') {
    const days = rawQuery.range === '7d' ? 7 : rawQuery.range === '90d' ? 90 : 30;
    const now = new Date();
    dateFromIso = new Date(now.getTime() - days * 86_400_000).toISOString();
    if (!dateToIso) {
      dateToIso = now.toISOString();
    }
  }

  return { dateFromIso, dateToIso };
}

@Injectable()
export class BiPaymentSummaryService {
  constructor(private readonly db: PaymentDbService) {}

  /**
   * Pure SQL zero-truncation rollup over ALL `payment_transactions`, `affiliate_commission_ledger`,
   * and `einvoices` (NO `limit=200` / `limit=1000` cap!) for exact 0₫ BI reconciliation with `order-rma`.
   */
  async getPaymentEInvoiceSummary(
    rawQuery: BiPaymentEInvoiceSummaryQuery = {},
  ): Promise<BiPaymentEInvoiceSummaryResult> {
    const { dateFromIso, dateToIso } = resolveDateWindow(rawQuery);

    const buildTimeWhere = (tsExpr: string): { whereSql: string; params: unknown[] } => {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (dateFromIso) {
        params.push(dateFromIso);
        clauses.push(`${tsExpr} >= $${params.length}::timestamptz`);
      }
      if (dateToIso) {
        params.push(dateToIso);
        clauses.push(`${tsExpr} <= $${params.length}::timestamptz`);
      }
      return {
        whereSql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
        params,
      };
    };

    const payFilter = buildTimeWhere('COALESCE(paid_at, created_at)');
    const affFilter = buildTimeWhere('created_at');
    const einvFilter = buildTimeWhere('COALESCE(cqt_signed_at, issued_at, created_at)');

    const [
      payTotRes,
      payProviderRes,
      payDailyRes,
      affTotRes,
      affDailyRes,
      einvTotRes,
      einvDailyRes,
    ] = await Promise.all([
      this.db.query<{
        succeeded_charge_count: string | number;
        refund_count: string | number;
        total_charged_vnd: string | number | bigint;
        refund_total_vnd: string | number | bigint;
        gateway_fee_vnd: string | number | bigint;
        net_settled_vnd: string | number | bigint;
      }>(
        `SELECT
           COUNT(*) FILTER (WHERE tx_type = 'CHARGE' AND status IN ('SUCCEEDED', 'LATE_SUCCEEDED', 'REFUNDED'))::int AS succeeded_charge_count,
           COUNT(*) FILTER (WHERE tx_type = 'REFUND' AND status = 'SUCCEEDED')::int AS refund_count,
           COALESCE(SUM(amount_vnd) FILTER (WHERE tx_type = 'CHARGE' AND status IN ('SUCCEEDED', 'LATE_SUCCEEDED', 'REFUNDED')), 0)::bigint AS total_charged_vnd,
           COALESCE(SUM(amount_vnd) FILTER (WHERE tx_type = 'REFUND' AND status = 'SUCCEEDED'), 0)::bigint AS refund_total_vnd,
           COALESCE(SUM(COALESCE(gateway_fee_vnd, 0)) FILTER (WHERE tx_type = 'CHARGE' AND status IN ('SUCCEEDED', 'LATE_SUCCEEDED', 'REFUNDED')), 0)::bigint AS gateway_fee_vnd,
           COALESCE(SUM(
             CASE
               WHEN tx_type = 'CHARGE' AND status IN ('SUCCEEDED', 'LATE_SUCCEEDED', 'REFUNDED')
                 THEN COALESCE(net_settled_vnd, amount_vnd - COALESCE(gateway_fee_vnd, 0))
               WHEN tx_type = 'REFUND' AND status = 'SUCCEEDED'
                 THEN -amount_vnd
               ELSE 0
             END
           ), 0)::bigint AS net_settled_vnd
         FROM payment_transactions
         ${payFilter.whereSql}`,
        payFilter.params,
      ),
      this.db.query<{
        provider: string;
        charge_count: string | number;
        refund_count: string | number;
        charged_vnd: string | number | bigint;
        refund_total_vnd: string | number | bigint;
        gateway_fee_vnd: string | number | bigint;
        net_settled_vnd: string | number | bigint;
      }>(
        `SELECT
           provider,
           COUNT(*) FILTER (WHERE tx_type = 'CHARGE' AND status IN ('SUCCEEDED', 'LATE_SUCCEEDED', 'REFUNDED'))::int AS charge_count,
           COUNT(*) FILTER (WHERE tx_type = 'REFUND' AND status = 'SUCCEEDED')::int AS refund_count,
           COALESCE(SUM(amount_vnd) FILTER (WHERE tx_type = 'CHARGE' AND status IN ('SUCCEEDED', 'LATE_SUCCEEDED', 'REFUNDED')), 0)::bigint AS charged_vnd,
           COALESCE(SUM(amount_vnd) FILTER (WHERE tx_type = 'REFUND' AND status = 'SUCCEEDED'), 0)::bigint AS refund_total_vnd,
           COALESCE(SUM(COALESCE(gateway_fee_vnd, 0)) FILTER (WHERE tx_type = 'CHARGE' AND status IN ('SUCCEEDED', 'LATE_SUCCEEDED', 'REFUNDED')), 0)::bigint AS gateway_fee_vnd,
           COALESCE(SUM(
             CASE
               WHEN tx_type = 'CHARGE' AND status IN ('SUCCEEDED', 'LATE_SUCCEEDED', 'REFUNDED')
                 THEN COALESCE(net_settled_vnd, amount_vnd - COALESCE(gateway_fee_vnd, 0))
               WHEN tx_type = 'REFUND' AND status = 'SUCCEEDED'
                 THEN -amount_vnd
               ELSE 0
             END
           ), 0)::bigint AS net_settled_vnd
         FROM payment_transactions
         ${payFilter.whereSql}
         GROUP BY provider
         ORDER BY charged_vnd DESC`,
        payFilter.params,
      ),
      this.db.query<{
        date: string;
        succeeded_charge_count: string | number;
        refund_count: string | number;
        total_charged_vnd: string | number | bigint;
        refund_total_vnd: string | number | bigint;
        gateway_fee_vnd: string | number | bigint;
        net_settled_vnd: string | number | bigint;
      }>(
        `SELECT
           TO_CHAR(COALESCE(paid_at, created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS date,
           COUNT(*) FILTER (WHERE tx_type = 'CHARGE' AND status IN ('SUCCEEDED', 'LATE_SUCCEEDED', 'REFUNDED'))::int AS succeeded_charge_count,
           COUNT(*) FILTER (WHERE tx_type = 'REFUND' AND status = 'SUCCEEDED')::int AS refund_count,
           COALESCE(SUM(amount_vnd) FILTER (WHERE tx_type = 'CHARGE' AND status IN ('SUCCEEDED', 'LATE_SUCCEEDED', 'REFUNDED')), 0)::bigint AS total_charged_vnd,
           COALESCE(SUM(amount_vnd) FILTER (WHERE tx_type = 'REFUND' AND status = 'SUCCEEDED'), 0)::bigint AS refund_total_vnd,
           COALESCE(SUM(COALESCE(gateway_fee_vnd, 0)) FILTER (WHERE tx_type = 'CHARGE' AND status IN ('SUCCEEDED', 'LATE_SUCCEEDED', 'REFUNDED')), 0)::bigint AS gateway_fee_vnd,
           COALESCE(SUM(
             CASE
               WHEN tx_type = 'CHARGE' AND status IN ('SUCCEEDED', 'LATE_SUCCEEDED', 'REFUNDED')
                 THEN COALESCE(net_settled_vnd, amount_vnd - COALESCE(gateway_fee_vnd, 0))
               WHEN tx_type = 'REFUND' AND status = 'SUCCEEDED'
                 THEN -amount_vnd
               ELSE 0
             END
           ), 0)::bigint AS net_settled_vnd
         FROM payment_transactions
         ${payFilter.whereSql}
         GROUP BY 1
         ORDER BY date ASC`,
        payFilter.params,
      ),
      this.db.query<{
        ledger_count: string | number;
        commission_vnd: string | number | bigint;
        clawback_vnd: string | number | bigint;
      }>(
        `SELECT
           COUNT(*) FILTER (WHERE status IN ('PENDING', 'APPROVED', 'PAID', 'CLAWBACK_RMA'))::int AS ledger_count,
           COALESCE(SUM(commission_vnd) FILTER (WHERE status IN ('PENDING', 'APPROVED', 'PAID', 'CLAWBACK_RMA')), 0)::bigint AS commission_vnd,
           COALESCE(SUM(clawback_vnd) FILTER (WHERE status IN ('PENDING', 'APPROVED', 'PAID', 'CLAWBACK_RMA')), 0)::bigint AS clawback_vnd
         FROM affiliate_commission_ledger
         ${affFilter.whereSql}`,
        affFilter.params,
      ),
      this.db.query<{
        date: string;
        commission_vnd: string | number | bigint;
        clawback_vnd: string | number | bigint;
      }>(
        `SELECT
           TO_CHAR(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS date,
           COALESCE(SUM(commission_vnd) FILTER (WHERE status IN ('PENDING', 'APPROVED', 'PAID', 'CLAWBACK_RMA')), 0)::bigint AS commission_vnd,
           COALESCE(SUM(clawback_vnd) FILTER (WHERE status IN ('PENDING', 'APPROVED', 'PAID', 'CLAWBACK_RMA')), 0)::bigint AS clawback_vnd
         FROM affiliate_commission_ledger
         ${affFilter.whereSql}
         GROUP BY 1
         ORDER BY date ASC`,
        affFilter.params,
      ),
      this.db.query<{
        signed_count: string | number;
        adjustment_count: string | number;
        signed_total_vnd: string | number | bigint;
        adjustment_total_vnd: string | number | bigint;
        vat_total_vnd: string | number | bigint;
      }>(
        `SELECT
           COUNT(*) FILTER (
             WHERE invoice_kind IN ('ORIGINAL', 'REPLACEMENT')
               AND status IN ('CQT_SIGNED', 'SENT_TO_BUYER', 'ADJUSTED')
           )::int AS signed_count,
           COUNT(*) FILTER (
             WHERE invoice_kind IN ('ADJUSTMENT_DECREASE', 'ADJUSTMENT_INCREASE')
               AND status IN ('CQT_SIGNED', 'SENT_TO_BUYER', 'ADJUSTED')
           )::int AS adjustment_count,
           COALESCE(SUM(grand_total_vnd) FILTER (
             WHERE invoice_kind IN ('ORIGINAL', 'REPLACEMENT')
               AND status IN ('CQT_SIGNED', 'SENT_TO_BUYER', 'ADJUSTED')
           ), 0)::bigint AS signed_total_vnd,
           COALESCE(SUM(grand_total_vnd) FILTER (
             WHERE invoice_kind IN ('ADJUSTMENT_DECREASE', 'ADJUSTMENT_INCREASE')
               AND status IN ('CQT_SIGNED', 'SENT_TO_BUYER', 'ADJUSTED')
           ), 0)::bigint AS adjustment_total_vnd,
           COALESCE(SUM(vat_amount_vnd) FILTER (
             WHERE status IN ('CQT_SIGNED', 'SENT_TO_BUYER', 'ADJUSTED')
           ), 0)::bigint AS vat_total_vnd
         FROM einvoices
         ${einvFilter.whereSql}`,
        einvFilter.params,
      ),
      this.db.query<{
        date: string;
        signed_count: string | number;
        adjustment_count: string | number;
        signed_total_vnd: string | number | bigint;
        adjustment_total_vnd: string | number | bigint;
        vat_total_vnd: string | number | bigint;
      }>(
        `SELECT
           TO_CHAR(COALESCE(cqt_signed_at, issued_at, created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS date,
           COUNT(*) FILTER (
             WHERE invoice_kind IN ('ORIGINAL', 'REPLACEMENT')
               AND status IN ('CQT_SIGNED', 'SENT_TO_BUYER', 'ADJUSTED')
           )::int AS signed_count,
           COUNT(*) FILTER (
             WHERE invoice_kind IN ('ADJUSTMENT_DECREASE', 'ADJUSTMENT_INCREASE')
               AND status IN ('CQT_SIGNED', 'SENT_TO_BUYER', 'ADJUSTED')
           )::int AS adjustment_count,
           COALESCE(SUM(grand_total_vnd) FILTER (
             WHERE invoice_kind IN ('ORIGINAL', 'REPLACEMENT')
               AND status IN ('CQT_SIGNED', 'SENT_TO_BUYER', 'ADJUSTED')
           ), 0)::bigint AS signed_total_vnd,
           COALESCE(SUM(grand_total_vnd) FILTER (
             WHERE invoice_kind IN ('ADJUSTMENT_DECREASE', 'ADJUSTMENT_INCREASE')
               AND status IN ('CQT_SIGNED', 'SENT_TO_BUYER', 'ADJUSTED')
           ), 0)::bigint AS adjustment_total_vnd,
           COALESCE(SUM(vat_amount_vnd) FILTER (
             WHERE status IN ('CQT_SIGNED', 'SENT_TO_BUYER', 'ADJUSTED')
           ), 0)::bigint AS vat_total_vnd
         FROM einvoices
         ${einvFilter.whereSql}
         GROUP BY 1
         ORDER BY date ASC`,
        einvFilter.params,
      ),
    ]);

    const payTot = payTotRes.rows[0];
    const affTot = affTotRes.rows[0];
    const einvTot = einvTotRes.rows[0];

    const einvoiceSignedTotalVnd = Math.max(0, toInt(einvTot?.signed_total_vnd));
    const einvoiceAdjustmentTotalVnd = toInt(einvTot?.adjustment_total_vnd);
    const einvoiceNetTotalVnd = einvoiceSignedTotalVnd + einvoiceAdjustmentTotalVnd;

    // Merge all daily dates cleanly across payment_transactions, affiliate_commission_ledger, and einvoices
    const dailyMap = new Map<string, BiPaymentEInvoiceDailyPoint>();
    const ensureDay = (date: string): BiPaymentEInvoiceDailyPoint => {
      let existing = dailyMap.get(date);
      if (!existing) {
        existing = {
          date,
          succeededChargeCount: 0,
          refundCount: 0,
          totalChargedVnd: 0,
          refundTotalVnd: 0,
          gatewayFeeVnd: 0,
          netSettledVnd: 0,
          affiliateCommissionVnd: 0,
          affiliateClawbackVnd: 0,
          einvoiceSignedCount: 0,
          einvoiceAdjustmentCount: 0,
          einvoiceSignedTotalVnd: 0,
          einvoiceAdjustmentTotalVnd: 0,
          einvoiceNetTotalVnd: 0,
          einvoiceVatTotalVnd: 0,
        };
        dailyMap.set(date, existing);
      }
      return existing;
    };

    for (const row of payDailyRes.rows) {
      const pt = ensureDay(row.date);
      pt.succeededChargeCount = toInt(row.succeeded_charge_count);
      pt.refundCount = toInt(row.refund_count);
      pt.totalChargedVnd = Math.max(0, toInt(row.total_charged_vnd));
      pt.refundTotalVnd = Math.max(0, toInt(row.refund_total_vnd));
      pt.gatewayFeeVnd = Math.max(0, toInt(row.gateway_fee_vnd));
      pt.netSettledVnd = toInt(row.net_settled_vnd);
    }

    for (const row of affDailyRes.rows) {
      const pt = ensureDay(row.date);
      pt.affiliateCommissionVnd = Math.max(0, toInt(row.commission_vnd));
      pt.affiliateClawbackVnd = Math.max(0, toInt(row.clawback_vnd));
    }

    for (const row of einvDailyRes.rows) {
      const pt = ensureDay(row.date);
      const signed = Math.max(0, toInt(row.signed_total_vnd));
      const adj = toInt(row.adjustment_total_vnd);
      pt.einvoiceSignedCount = toInt(row.signed_count);
      pt.einvoiceAdjustmentCount = toInt(row.adjustment_count);
      pt.einvoiceSignedTotalVnd = signed;
      pt.einvoiceAdjustmentTotalVnd = adj;
      pt.einvoiceNetTotalVnd = signed + adj;
      pt.einvoiceVatTotalVnd = toInt(row.vat_total_vnd);
    }

    const dailyBreakdown = Array.from(dailyMap.values()).sort((a, b) =>
      a.date.localeCompare(b.date),
    );

    return {
      ...(dateFromIso ? { dateFrom: dateFromIso } : {}),
      ...(dateToIso ? { dateTo: dateToIso } : {}),
      succeededChargeCount: toInt(payTot?.succeeded_charge_count),
      refundCount: toInt(payTot?.refund_count),
      totalChargedVnd: Math.max(0, toInt(payTot?.total_charged_vnd)),
      refundTotalVnd: Math.max(0, toInt(payTot?.refund_total_vnd)),
      gatewayFeeVnd: Math.max(0, toInt(payTot?.gateway_fee_vnd)),
      netSettledVnd: toInt(payTot?.net_settled_vnd),
      affiliateLedgerCount: toInt(affTot?.ledger_count),
      affiliateCommissionVnd: Math.max(0, toInt(affTot?.commission_vnd)),
      affiliateClawbackVnd: Math.max(0, toInt(affTot?.clawback_vnd)),
      einvoiceSignedCount: toInt(einvTot?.signed_count),
      einvoiceAdjustmentCount: toInt(einvTot?.adjustment_count),
      einvoiceSignedTotalVnd,
      einvoiceAdjustmentTotalVnd,
      einvoiceNetTotalVnd,
      einvoiceVatTotalVnd: toInt(einvTot?.vat_total_vnd),
      byProvider: payProviderRes.rows.map((p) => ({
        provider: p.provider,
        chargeCount: toInt(p.charge_count),
        chargedVnd: Math.max(0, toInt(p.charged_vnd)),
        refundCount: toInt(p.refund_count),
        refundTotalVnd: Math.max(0, toInt(p.refund_total_vnd)),
        gatewayFeeVnd: Math.max(0, toInt(p.gateway_fee_vnd)),
        netSettledVnd: toInt(p.net_settled_vnd),
      })),
      dailyBreakdown,
      truncated: false,
      generatedAt: new Date().toISOString(),
    };
  }
}
