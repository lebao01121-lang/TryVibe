import {
  Inject,
  Injectable,
  Optional,
  type OnApplicationShutdown,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import {
  BiPnlWaterfallLayerCode,
  OrderStatus,
  toIso,
  type BiLedgerReconciliationDto,
  type BiPnlDailyPointDto,
  type BiPnlDimensionBreakdownDto,
  type BiPnlWaterfallLayerDto,
  type BiPnlWaterfallResponseDto,
} from '@atelier/contracts';
import { createLogger } from '@atelier/observability';
import { ORDER_CONFIG_TOKEN, SERVICE_NAME, type OrderRmaConfig } from '../config/env';
import { OrderDbService } from '../db/order-db.service';

export const VALID_BI_PNL_ORDER_STATUSES = [
  OrderStatus.CONFIRMED,
  OrderStatus.PACKING,
  OrderStatus.SHIPPED,
  OrderStatus.DELIVERED,
  OrderStatus.COMPLETED,
] as const;

export const EXCLUDED_BI_PNL_ORDER_STATUSES = [
  OrderStatus.PENDING_RESERVATION,
  OrderStatus.FAILED_OUT_OF_STOCK,
  OrderStatus.AWAITING_PAYMENT,
  OrderStatus.CANCELLED,
  OrderStatus.LATE_PAYMENT_NEEDS_REFUND,
] as const;

const VALID_STATUS_SQL_LIST = VALID_BI_PNL_ORDER_STATUSES.map((s) => `'${s}'`).join(', ');
const EXCLUDED_STATUS_SQL_LIST = EXCLUDED_BI_PNL_ORDER_STATUSES.map((s) => `'${s}'`).join(', ');

export interface BiPnlWaterfallFilter {
  dateFrom?: string;
  dateTo?: string;
  range?: '7d' | '30d' | '90d' | 'all' | string;
  skuId?: string;
  categoryId?: string;
  seasonalCollectionId?: string;
  supplierId?: string;
  orderChannel?: string;
  channel?: string;
  refresh?: boolean | string;
}

export interface BiPnlTopSkuItem {
  skuId: string;
  skuCode: string;
  productId: string;
  productName: string;
  categoryId: string | null;
  seasonalCollectionId: string | null;
  supplierId: string | null;
  unitsSold: number;
  returnedUnits: number;
  netUnitsSold: number;
  gmvVnd: number;
  voucherDiscountVnd: number;
  comboDiscountVnd: number;
  loyaltyDiscountVnd: number;
  voucherComboDiscountVnd: number;
  rmaRefundVnd: number;
  netRevenueVnd: number;
  realizedCogsVnd: number;
  rmaRestockCogsReversalVnd: number;
  grossProfitVnd: number;
  grossMarginPct: number;
  shippingSubsidyVnd: number;
  gatewayFeeVnd: number;
  packagingCostVnd: number;
  affiliateCommissionVnd: number;
  rmaShrinkageLossVnd: number;
  contributionMarginVnd: number;
  contributionMarginPct: number;
}

export interface BiPnlLedgerReconciliationExtended extends BiLedgerReconciliationDto {
  orderLedgerGmvVnd: number;
  factGmvVnd: number;
  gmvVarianceVnd: number;
  netRevenueVarianceVnd: number;
  realizedCogsVarianceVnd: number;
  grossProfitVarianceVnd: number;
  contributionMarginVarianceVnd: number;
  reconciledZeroVariance: boolean;
}

export interface BiPnlWaterfallResult extends BiPnlWaterfallResponseDto {
  filters: {
    skuId: string | null;
    categoryId: string | null;
    seasonalCollectionId: string | null;
    supplierId: string | null;
    orderChannel: string | null;
  };
  voucherComboDiscountVnd: number;
  grossCogsVnd: number;
  packagingCostVnd: number;
  affiliateCommissionVnd: number;
  totalOrders: number;
  validOrderCount: number;
  completedOrderCount: number;
  cancelledOrderCount: number;
  rmaCount: number;
  unitsSold: number;
  returnedUnits: number;
  netUnitsSold: number;
  topSkus: BiPnlTopSkuItem[];
  ledgerReconciliation: BiPnlLedgerReconciliationExtended;
  mvRefreshMode: 'CONCURRENTLY' | 'STANDARD';
}

export interface BiRefreshFactsResult {
  factRowsWritten: number;
  orderCountRowsWritten: number;
  mvRefreshMode: 'CONCURRENTLY' | 'STANDARD';
  durationMs: number;
  refreshedAt: string;
}

export interface BiSkuSalesVelocityItem {
  skuId: string;
  skuCode: string;
  productId: string;
  productName: string;
  categoryId: string | null;
  seasonalCollectionId: string | null;
  supplierId: string | null;
  unitsSold7d: number;
  unitsSold14d: number;
  unitsSold30d: number;
  netUnitsSoldWindow: number;
  avgDailySales: number;
  sigmaDailyDemand: number;
  gmvVnd: number;
  netRevenueVnd: number;
  realizedCogsVnd: number;
  grossProfitVnd: number;
  grossMarginPct: number;
}

export interface BiSkuSalesVelocityResponse {
  windowDays: number;
  dateFrom: string;
  dateTo: string;
  totalSkus: number;
  truncated: false;
  items: BiSkuSalesVelocityItem[];
  generatedAt: string;
}

export interface ExternalReconciliationSnapshot {
  inventoryLedgerCogsVnd?: number | null;
  inventoryLedgerReferenceCount?: number;
  paymentTransactionsNetSettledVnd?: number | null;
  paymentTransactionsReferenceCount?: number;
  einvoiceSignedTotalVnd?: number;
  einvoiceAdjustmentTotalVnd?: number;
  einvoiceNetTotalVnd?: number | null;
  einvoicesReferenceCount?: number;
  gatewayFeeVnd?: number | null;
  affiliateCommissionVnd?: number | null;
}

function roundPct(numerator: number, denominator: number): number {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) {
    return 0;
  }
  return Math.round((numerator / denominator) * 10_000) / 100;
}

function roundMetric(value: number, decimals = 4): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function toInt(value: string | number | bigint | null | undefined): number {
  if (typeof value === 'bigint') return Number(value);
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? Math.round(n) : 0;
}

function normalizeYmd(value: string | undefined, isEnd: boolean): { ymd?: string; iso?: string } {
  if (!value || value.trim().length === 0) {
    return {};
  }
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return {
      ymd: trimmed,
      iso: `${trimmed}${isEnd ? 'T23:59:59.999Z' : 'T00:00:00.000Z'}`,
    };
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    return {};
  }
  return {
    ymd: parsed.toISOString().slice(0, 10),
    iso: parsed.toISOString(),
  };
}

function unassignToNull(value: string | null | undefined): string | null {
  if (!value || value === 'UNASSIGNED') {
    return null;
  }
  return value;
}

const toIsoString = toIso;

@Injectable()
export class BiPnlReportingService
  implements OnModuleInit, OnApplicationShutdown, OnModuleDestroy
{
  private readonly logger = createLogger(`${SERVICE_NAME}:bi-pnl`);
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private bootTimer: ReturnType<typeof setTimeout> | null = null;
  private refreshInFlight = false;
  private lastRefreshMode: 'CONCURRENTLY' | 'STANDARD' = 'CONCURRENTLY';
  private lastRefreshedAt: string | null = null;
  private lastBackgroundWatermark: string | null = null;

  constructor(
    private readonly db: OrderDbService,
    @Optional()
    @Inject(ORDER_CONFIG_TOKEN)
    private readonly config?: OrderRmaConfig,
  ) {}

  onModuleInit(): void {
    if (this.config?.nodeEnv === 'test') {
      return;
    }
    this.refreshTimer = setInterval(() => {
      void this.runPeriodicRefreshSafe();
    }, 120_000);
    this.refreshTimer.unref?.();

    this.bootTimer = setTimeout(() => {
      this.bootTimer = null;
      void this.runPeriodicRefreshSafe();
    }, 2_500);
    this.bootTimer.unref?.();
  }

  onApplicationShutdown(): void {
    this.stopTimer();
  }

  onModuleDestroy(): void {
    this.stopTimer();
  }

  private stopTimer(): void {
    if (this.bootTimer) {
      clearTimeout(this.bootTimer);
      this.bootTimer = null;
    }
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  private async computeBackgroundWatermark(): Promise<string> {
    const res = await this.db.query<{ c: string | number; m: string | null }>(
      `SELECT COUNT(*)::int AS c, COALESCE(MAX(updated_at)::text, '') AS m FROM orders`,
    );
    const row = res.rows[0];
    return `${toInt(row?.c)}:${String(row?.m ?? '')}`;
  }

  public async runPeriodicRefreshSafe(): Promise<{
    skipped: boolean;
    watermark: string | null;
  }> {
    if (this.refreshInFlight || !this.db.isReady()) {
      return { skipped: true, watermark: this.lastBackgroundWatermark };
    }
    this.refreshInFlight = true;
    try {
      const watermark = await this.computeBackgroundWatermark();
      if (this.lastBackgroundWatermark !== null && watermark === this.lastBackgroundWatermark) {
        return { skipped: true, watermark };
      }
      await this.refreshBiDailyPnlFacts();
      this.lastBackgroundWatermark = watermark;
      return { skipped: false, watermark };
    } catch (error: unknown) {
      this.logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'Periodic BI P&L fact refresh warning (non-fatal)',
      );
      return { skipped: true, watermark: this.lastBackgroundWatermark };
    } finally {
      this.refreshInFlight = false;
    }
  }

  /**
   * Pure SQL rollup over ALL `orders`, `order_items`, `shipments`, `rma_requests`, `rma_items`
   * into `bi_daily_order_counts` + `bi_daily_pnl_facts`, followed by
   * `REFRESH MATERIALIZED VIEW CONCURRENTLY mv_bi_daily_pnl_summary` (with automatic fallback
   * to standard `REFRESH MATERIALIZED VIEW` when PGlite rejects `CONCURRENTLY`).
   *
   * Zero row cap / zero truncation — handles >10,000 orders with EXACT 0₫ allocation residual.
   */
  async refreshBiDailyPnlFacts(): Promise<BiRefreshFactsResult> {
    const startMs = Date.now();
    const nowIso = new Date().toISOString();

    const { factRowsWritten, orderCountRowsWritten } = await this.db.transaction(async (tx) => {
      await tx.query('DELETE FROM bi_daily_order_counts');
      const countInsertRes = await tx.query<{ inserted_rows: string | number }>(
        `WITH rma_orders_by_date AS (
           SELECT
             (o.created_at AT TIME ZONE 'UTC')::date AS report_date,
             UPPER(COALESCE(NULLIF(BTRIM(o.order_channel), ''), 'STOREFRONT')) AS order_channel,
             COUNT(DISTINCT r.id)::int AS rma_count
           FROM rma_requests r
           JOIN orders o ON o.id = r.order_id
           WHERE o.status IN (${VALID_STATUS_SQL_LIST})
             AND UPPER(COALESCE(NULLIF(BTRIM(o.order_channel), ''), 'STOREFRONT')) <> 'KOL_SEEDING'
           GROUP BY 1, 2
         ),
         ord_counts AS (
           SELECT
             (o.created_at AT TIME ZONE 'UTC')::date AS report_date,
             UPPER(COALESCE(NULLIF(BTRIM(o.order_channel), ''), 'STOREFRONT')) AS order_channel,
             COUNT(*)::int AS total_orders,
             COUNT(*) FILTER (WHERE o.status IN (${VALID_STATUS_SQL_LIST}))::int AS valid_orders,
             COUNT(*) FILTER (WHERE o.status IN ('DELIVERED', 'COMPLETED'))::int AS completed_orders,
             COUNT(*) FILTER (WHERE o.status IN ('CANCELLED', 'FAILED_OUT_OF_STOCK', 'LATE_PAYMENT_NEEDS_REFUND'))::int AS cancelled_orders,
             COUNT(*) FILTER (
               WHERE o.status IN (${EXCLUDED_STATUS_SQL_LIST})
                  OR o.status NOT IN (${VALID_STATUS_SQL_LIST})
             )::int AS excluded_non_revenue_orders
           FROM orders o
           WHERE UPPER(COALESCE(NULLIF(BTRIM(o.order_channel), ''), 'STOREFRONT')) <> 'KOL_SEEDING'
           GROUP BY 1, 2
         ),
         inserted AS (
           INSERT INTO bi_daily_order_counts (
             report_date,
             order_channel,
             total_orders,
             valid_orders,
             completed_orders,
             cancelled_orders,
             excluded_non_revenue_orders,
             rma_orders,
             refreshed_at
           )
           SELECT
             oc.report_date,
             oc.order_channel,
             oc.total_orders,
             oc.valid_orders,
             oc.completed_orders,
             oc.cancelled_orders,
             oc.excluded_non_revenue_orders,
             COALESCE(ro.rma_count, 0)::int,
             NOW()
           FROM ord_counts oc
           LEFT JOIN rma_orders_by_date ro
             ON ro.report_date = oc.report_date
            AND ro.order_channel = oc.order_channel
           RETURNING 1
         )
         SELECT COUNT(*)::int AS inserted_rows FROM inserted`,
      );

      await tx.query('DELETE FROM bi_daily_pnl_facts');
      const factInsertRes = await tx.query<{ inserted_rows: string | number }>(
        `WITH ship_agg AS (
           SELECT
             order_id,
             SUM(COALESCE(actual_fee_vnd, 0))::bigint AS total_actual_fee_vnd,
             BOOL_OR(actual_fee_vnd IS NOT NULL) AS has_actual_fee
           FROM shipments
           WHERE cancelled_at IS NULL
           GROUP BY order_id
         ),
         valid_orders AS (
           SELECT
             o.id AS order_id,
             (o.created_at AT TIME ZONE 'UTC')::date AS report_date,
             UPPER(COALESCE(NULLIF(BTRIM(o.order_channel), ''), 'STOREFRONT')) AS order_channel,
             COALESCE(o.voucher_discount_vnd, 0)::bigint AS voucher_discount_vnd,
             COALESCE(o.combo_discount_vnd, 0)::bigint AS combo_discount_vnd,
             COALESCE(o.loyalty_discount_vnd, 0)::bigint AS loyalty_discount_vnd,
             GREATEST(
               0::bigint,
               COALESCE(
                 CASE WHEN sa.has_actual_fee THEN sa.total_actual_fee_vnd ELSE NULL END,
                 o.shipping_actual_fee_vnd,
                 o.shipping_fee_vnd,
                 0
               ) - COALESCE(o.shipping_fee_vnd, 0)
             )::bigint AS shipping_subsidy_vnd,
             CASE
               WHEN COALESCE(o.packaging_cost_vnd, 0) > 0 THEN o.packaging_cost_vnd
               ELSE COALESCE(o.packaging_fee_vnd, 0)
             END::bigint AS packaging_cost_vnd,
             COALESCE(o.gateway_fee_vnd, 0)::bigint AS gateway_fee_vnd,
             COALESCE(o.affiliate_commission_vnd, 0)::bigint AS affiliate_commission_vnd
           FROM orders o
           LEFT JOIN ship_agg sa ON sa.order_id = o.id
           WHERE o.status IN (${VALID_STATUS_SQL_LIST})
             AND UPPER(COALESCE(NULLIF(BTRIM(o.order_channel), ''), 'STOREFRONT')) <> 'KOL_SEEDING'
         ),
         completed_rmas AS (
           SELECT
             r.id AS rma_id,
             r.order_id,
             r.rma_type,
             CASE WHEN r.rma_type = 'RETURN_REFUND' THEN COALESCE(r.refund_amount_vnd, 0) ELSE 0 END::bigint AS refund_amount_vnd,
             COALESCE(r.restock_cogs_reversal_vnd, 0)::bigint AS restock_cogs_reversal_vnd,
             COALESCE(r.rma_shrinkage_loss_vnd, 0)::bigint AS rma_shrinkage_loss_vnd
           FROM rma_requests r
           JOIN valid_orders vo ON vo.order_id = r.order_id
           WHERE r.status = 'RMA_COMPLETED'
         ),
         rma_item_weights AS (
           SELECT
             ri.rma_id,
             ri.order_item_id,
             CASE WHEN cr.rma_type = 'RETURN_REFUND' THEN ri.qty ELSE 0 END::int AS returned_units,
             (ri.qty * GREATEST(1::bigint, oi.unit_price_vnd))::bigint AS weight,
             cr.refund_amount_vnd,
             cr.restock_cogs_reversal_vnd,
             cr.rma_shrinkage_loss_vnd,
             ROW_NUMBER() OVER (PARTITION BY ri.rma_id ORDER BY ri.id) AS rma_rn,
             COUNT(*) OVER (PARTITION BY ri.rma_id) AS rma_cnt,
             SUM(ri.qty * GREATEST(1::bigint, oi.unit_price_vnd)) OVER (PARTITION BY ri.rma_id)::bigint AS rma_total_weight
           FROM rma_items ri
           JOIN completed_rmas cr ON cr.rma_id = ri.rma_id
           JOIN order_items oi ON oi.id = ri.order_item_id
         ),
         rma_item_base AS (
           SELECT
             rma_id,
             order_item_id,
             returned_units,
             rma_rn,
             rma_cnt,
             refund_amount_vnd,
             restock_cogs_reversal_vnd,
             rma_shrinkage_loss_vnd,
             FLOOR((refund_amount_vnd::numeric * weight::numeric) / NULLIF(rma_total_weight, 0)::numeric)::bigint AS base_refund,
             FLOOR((restock_cogs_reversal_vnd::numeric * weight::numeric) / NULLIF(rma_total_weight, 0)::numeric)::bigint AS base_reversal,
             FLOOR((rma_shrinkage_loss_vnd::numeric * weight::numeric) / NULLIF(rma_total_weight, 0)::numeric)::bigint AS base_shrinkage
           FROM rma_item_weights
         ),
         rma_by_order_item AS (
           SELECT
             order_item_id,
             SUM(returned_units)::int AS returned_units,
             SUM(
               base_refund + CASE WHEN rma_rn = rma_cnt THEN (refund_amount_vnd - sum_base_refund) ELSE 0 END
             )::bigint AS rma_refund_vnd,
             SUM(
               base_reversal + CASE WHEN rma_rn = rma_cnt THEN (restock_cogs_reversal_vnd - sum_base_reversal) ELSE 0 END
             )::bigint AS rma_restock_cogs_reversal_vnd,
             SUM(
               base_shrinkage + CASE WHEN rma_rn = rma_cnt THEN (rma_shrinkage_loss_vnd - sum_base_shrinkage) ELSE 0 END
             )::bigint AS rma_shrinkage_loss_vnd
           FROM (
             SELECT
               rib.*,
               SUM(base_refund) OVER (PARTITION BY rma_id)::bigint AS sum_base_refund,
               SUM(base_reversal) OVER (PARTITION BY rma_id)::bigint AS sum_base_reversal,
               SUM(base_shrinkage) OVER (PARTITION BY rma_id)::bigint AS sum_base_shrinkage
             FROM rma_item_base rib
           ) t
           GROUP BY order_item_id
         ),
         header_only_rma_by_order AS (
           SELECT
             cr.order_id,
             SUM(cr.refund_amount_vnd)::bigint AS refund_amount_vnd,
             SUM(cr.restock_cogs_reversal_vnd)::bigint AS restock_cogs_reversal_vnd,
             SUM(cr.rma_shrinkage_loss_vnd)::bigint AS rma_shrinkage_loss_vnd
           FROM completed_rmas cr
           WHERE NOT EXISTS (SELECT 1 FROM rma_items ri WHERE ri.rma_id = cr.rma_id)
           GROUP BY cr.order_id
         ),
         order_lines AS (
           SELECT
             oi.id AS order_item_id,
             oi.order_id,
             vo.report_date,
             vo.order_channel,
             oi.sku_id,
             oi.sku_code,
             oi.product_id,
             oi.product_name,
             COALESCE(NULLIF(BTRIM(oi.category_id), ''), 'UNASSIGNED') AS category_id,
             COALESCE(NULLIF(BTRIM(oi.seasonal_collection_id), ''), 'UNASSIGNED') AS seasonal_collection_id,
             COALESCE(NULLIF(BTRIM(oi.supplier_id::text), ''), 'UNASSIGNED') AS supplier_id,
             GREATEST(0, oi.qty - COALESCE(oi.cancelled_qty, 0))::int AS net_qty,
             (oi.unit_price_vnd * GREATEST(0, oi.qty - COALESCE(oi.cancelled_qty, 0)))::bigint AS line_gmv_vnd,
             COALESCE(oi.allocated_discount_vnd, 0)::bigint AS line_allocated_discount_vnd,
             COALESCE(
               oi.cogs_total_vnd,
               COALESCE(oi.unit_cost_snapshot_vnd, 0) * GREATEST(0, oi.qty - COALESCE(oi.cancelled_qty, 0))
             )::bigint AS line_gross_cogs_vnd,
             vo.voucher_discount_vnd AS ord_voucher_discount_vnd,
             vo.combo_discount_vnd AS ord_combo_discount_vnd,
             vo.loyalty_discount_vnd AS ord_loyalty_discount_vnd,
             vo.shipping_subsidy_vnd AS ord_shipping_subsidy_vnd,
             vo.packaging_cost_vnd AS ord_packaging_cost_vnd,
             vo.gateway_fee_vnd AS ord_gateway_fee_vnd,
             vo.affiliate_commission_vnd AS ord_affiliate_commission_vnd,
             COALESCE(hro.refund_amount_vnd, 0)::bigint AS ord_hdr_rma_refund_vnd,
             COALESCE(hro.restock_cogs_reversal_vnd, 0)::bigint AS ord_hdr_rma_reversal_vnd,
             COALESCE(hro.rma_shrinkage_loss_vnd, 0)::bigint AS ord_hdr_rma_shrinkage_vnd,
             COALESCE(roi.returned_units, 0)::int AS item_returned_units,
             COALESCE(roi.rma_refund_vnd, 0)::bigint AS item_rma_refund_vnd,
             COALESCE(roi.rma_restock_cogs_reversal_vnd, 0)::bigint AS item_rma_reversal_vnd,
             COALESCE(roi.rma_shrinkage_loss_vnd, 0)::bigint AS item_rma_shrinkage_vnd,
             ROW_NUMBER() OVER (PARTITION BY oi.order_id ORDER BY oi.id) AS line_rn,
             COUNT(*) OVER (PARTITION BY oi.order_id) AS line_cnt,
             SUM(oi.unit_price_vnd * GREATEST(0, oi.qty - COALESCE(oi.cancelled_qty, 0))) OVER (PARTITION BY oi.order_id)::bigint AS ord_gmv_vnd,
             SUM(COALESCE(oi.allocated_discount_vnd, 0)) OVER (PARTITION BY oi.order_id)::bigint AS ord_allocated_discount_sum_vnd
           FROM order_items oi
           JOIN valid_orders vo ON vo.order_id = oi.order_id
           LEFT JOIN rma_by_order_item roi ON roi.order_item_id = oi.id
           LEFT JOIN header_only_rma_by_order hro ON hro.order_id = oi.order_id
         ),
         order_lines_base AS (
           SELECT
             ol.*,
             CASE
               WHEN (ol.ord_voucher_discount_vnd + ol.ord_combo_discount_vnd + ol.ord_loyalty_discount_vnd) = 0
                 AND ol.ord_allocated_discount_sum_vnd > 0
                 THEN ol.line_allocated_discount_vnd
               WHEN ol.ord_gmv_vnd > 0
                 THEN FLOOR((ol.ord_voucher_discount_vnd::numeric * ol.line_gmv_vnd::numeric) / ol.ord_gmv_vnd::numeric)::bigint
               ELSE FLOOR(ol.ord_voucher_discount_vnd::numeric / GREATEST(1, ol.line_cnt)::numeric)::bigint
             END AS base_voucher_vnd,
             CASE
               WHEN (ol.ord_voucher_discount_vnd + ol.ord_combo_discount_vnd + ol.ord_loyalty_discount_vnd) = 0
                 AND ol.ord_allocated_discount_sum_vnd > 0
                 THEN ol.ord_allocated_discount_sum_vnd
               ELSE ol.ord_voucher_discount_vnd
             END AS eff_ord_voucher_vnd,
             CASE
               WHEN ol.ord_gmv_vnd > 0
                 THEN FLOOR((ol.ord_combo_discount_vnd::numeric * ol.line_gmv_vnd::numeric) / ol.ord_gmv_vnd::numeric)::bigint
               ELSE FLOOR(ol.ord_combo_discount_vnd::numeric / GREATEST(1, ol.line_cnt)::numeric)::bigint
             END AS base_combo_vnd,
             CASE
               WHEN ol.ord_gmv_vnd > 0
                 THEN FLOOR((ol.ord_loyalty_discount_vnd::numeric * ol.line_gmv_vnd::numeric) / ol.ord_gmv_vnd::numeric)::bigint
               ELSE FLOOR(ol.ord_loyalty_discount_vnd::numeric / GREATEST(1, ol.line_cnt)::numeric)::bigint
             END AS base_loyalty_vnd,
             CASE
               WHEN ol.ord_gmv_vnd > 0
                 THEN FLOOR((ol.ord_shipping_subsidy_vnd::numeric * ol.line_gmv_vnd::numeric) / ol.ord_gmv_vnd::numeric)::bigint
               ELSE FLOOR(ol.ord_shipping_subsidy_vnd::numeric / GREATEST(1, ol.line_cnt)::numeric)::bigint
             END AS base_ship_subsidy_vnd,
             CASE
               WHEN ol.ord_gmv_vnd > 0
                 THEN FLOOR((ol.ord_packaging_cost_vnd::numeric * ol.line_gmv_vnd::numeric) / ol.ord_gmv_vnd::numeric)::bigint
               ELSE FLOOR(ol.ord_packaging_cost_vnd::numeric / GREATEST(1, ol.line_cnt)::numeric)::bigint
             END AS base_packaging_vnd,
             CASE
               WHEN ol.ord_gmv_vnd > 0
                 THEN FLOOR((ol.ord_gateway_fee_vnd::numeric * ol.line_gmv_vnd::numeric) / ol.ord_gmv_vnd::numeric)::bigint
               ELSE FLOOR(ol.ord_gateway_fee_vnd::numeric / GREATEST(1, ol.line_cnt)::numeric)::bigint
             END AS base_gateway_fee_vnd,
             CASE
               WHEN ol.ord_gmv_vnd > 0
                 THEN FLOOR((ol.ord_affiliate_commission_vnd::numeric * ol.line_gmv_vnd::numeric) / ol.ord_gmv_vnd::numeric)::bigint
               ELSE FLOOR(ol.ord_affiliate_commission_vnd::numeric / GREATEST(1, ol.line_cnt)::numeric)::bigint
             END AS base_affiliate_vnd,
             CASE
               WHEN ol.ord_gmv_vnd > 0
                 THEN FLOOR((ol.ord_hdr_rma_refund_vnd::numeric * ol.line_gmv_vnd::numeric) / ol.ord_gmv_vnd::numeric)::bigint
               ELSE FLOOR(ol.ord_hdr_rma_refund_vnd::numeric / GREATEST(1, ol.line_cnt)::numeric)::bigint
             END AS base_hdr_rma_refund_vnd,
             CASE
               WHEN ol.ord_gmv_vnd > 0
                 THEN FLOOR((ol.ord_hdr_rma_reversal_vnd::numeric * ol.line_gmv_vnd::numeric) / ol.ord_gmv_vnd::numeric)::bigint
               ELSE FLOOR(ol.ord_hdr_rma_reversal_vnd::numeric / GREATEST(1, ol.line_cnt)::numeric)::bigint
             END AS base_hdr_rma_reversal_vnd,
             CASE
               WHEN ol.ord_gmv_vnd > 0
                 THEN FLOOR((ol.ord_hdr_rma_shrinkage_vnd::numeric * ol.line_gmv_vnd::numeric) / ol.ord_gmv_vnd::numeric)::bigint
               ELSE FLOOR(ol.ord_hdr_rma_shrinkage_vnd::numeric / GREATEST(1, ol.line_cnt)::numeric)::bigint
             END AS base_hdr_rma_shrinkage_vnd
           FROM order_lines ol
         ),
         order_lines_exact AS (
           SELECT
             b.report_date,
             b.order_channel,
             b.sku_id,
             b.sku_code,
             b.product_id,
             b.product_name,
             b.category_id,
             b.seasonal_collection_id,
             b.supplier_id,
             CASE WHEN b.line_rn = 1 THEN 1 ELSE 0 END AS primary_order_count,
             1 AS order_line_count,
             b.net_qty AS units_sold,
             b.item_returned_units AS returned_units,
             GREATEST(0, b.net_qty - b.item_returned_units) AS net_units_sold,
             b.line_gmv_vnd AS gmv_vnd,
             (b.base_voucher_vnd + CASE WHEN b.line_rn = b.line_cnt THEN (b.eff_ord_voucher_vnd - SUM(b.base_voucher_vnd) OVER (PARTITION BY b.order_id)) ELSE 0 END)::bigint AS voucher_discount_vnd,
             (b.base_combo_vnd + CASE WHEN b.line_rn = b.line_cnt THEN (b.ord_combo_discount_vnd - SUM(b.base_combo_vnd) OVER (PARTITION BY b.order_id)) ELSE 0 END)::bigint AS combo_discount_vnd,
             (b.base_loyalty_vnd + CASE WHEN b.line_rn = b.line_cnt THEN (b.ord_loyalty_discount_vnd - SUM(b.base_loyalty_vnd) OVER (PARTITION BY b.order_id)) ELSE 0 END)::bigint AS loyalty_discount_vnd,
             (b.item_rma_refund_vnd + b.base_hdr_rma_refund_vnd + CASE WHEN b.line_rn = b.line_cnt THEN (b.ord_hdr_rma_refund_vnd - SUM(b.base_hdr_rma_refund_vnd) OVER (PARTITION BY b.order_id)) ELSE 0 END)::bigint AS rma_refund_vnd,
             b.line_gross_cogs_vnd AS gross_cogs_vnd,
             (b.item_rma_reversal_vnd + b.base_hdr_rma_reversal_vnd + CASE WHEN b.line_rn = b.line_cnt THEN (b.ord_hdr_rma_reversal_vnd - SUM(b.base_hdr_rma_reversal_vnd) OVER (PARTITION BY b.order_id)) ELSE 0 END)::bigint AS rma_restock_cogs_reversal_vnd,
             (b.base_ship_subsidy_vnd + CASE WHEN b.line_rn = b.line_cnt THEN (b.ord_shipping_subsidy_vnd - SUM(b.base_ship_subsidy_vnd) OVER (PARTITION BY b.order_id)) ELSE 0 END)::bigint AS shipping_subsidy_vnd,
             (b.base_gateway_fee_vnd + CASE WHEN b.line_rn = b.line_cnt THEN (b.ord_gateway_fee_vnd - SUM(b.base_gateway_fee_vnd) OVER (PARTITION BY b.order_id)) ELSE 0 END)::bigint AS gateway_fee_vnd,
             (b.base_packaging_vnd + CASE WHEN b.line_rn = b.line_cnt THEN (b.ord_packaging_cost_vnd - SUM(b.base_packaging_vnd) OVER (PARTITION BY b.order_id)) ELSE 0 END)::bigint AS packaging_cost_vnd,
             (b.base_affiliate_vnd + CASE WHEN b.line_rn = b.line_cnt THEN (b.ord_affiliate_commission_vnd - SUM(b.base_affiliate_vnd) OVER (PARTITION BY b.order_id)) ELSE 0 END)::bigint AS affiliate_commission_vnd,
             (b.item_rma_shrinkage_vnd + b.base_hdr_rma_shrinkage_vnd + CASE WHEN b.line_rn = b.line_cnt THEN (b.ord_hdr_rma_shrinkage_vnd - SUM(b.base_hdr_rma_shrinkage_vnd) OVER (PARTITION BY b.order_id)) ELSE 0 END)::bigint AS rma_shrinkage_loss_vnd
           FROM order_lines_base b
         ),
         rolled_facts AS (
           SELECT
             report_date,
             order_channel,
             sku_id,
             MAX(sku_code) AS sku_code,
             (ARRAY_AGG(product_id ORDER BY product_id))[1] AS product_id,
             MAX(product_name) AS product_name,
             category_id,
             seasonal_collection_id,
             supplier_id,
             SUM(primary_order_count)::int AS primary_order_count,
             SUM(order_line_count)::int AS order_line_count,
             SUM(units_sold)::int AS units_sold,
             SUM(returned_units)::int AS returned_units,
             SUM(net_units_sold)::int AS net_units_sold,
             SUM(gmv_vnd)::bigint AS gmv_vnd,
             SUM(voucher_discount_vnd)::bigint AS voucher_discount_vnd,
             SUM(combo_discount_vnd)::bigint AS combo_discount_vnd,
             SUM(loyalty_discount_vnd)::bigint AS loyalty_discount_vnd,
             SUM(rma_refund_vnd)::bigint AS rma_refund_vnd,
             SUM(gross_cogs_vnd)::bigint AS gross_cogs_vnd,
             SUM(rma_restock_cogs_reversal_vnd)::bigint AS rma_restock_cogs_reversal_vnd,
             SUM(shipping_subsidy_vnd)::bigint AS shipping_subsidy_vnd,
             SUM(gateway_fee_vnd)::bigint AS gateway_fee_vnd,
             SUM(packaging_cost_vnd)::bigint AS packaging_cost_vnd,
             SUM(affiliate_commission_vnd)::bigint AS affiliate_commission_vnd,
             SUM(rma_shrinkage_loss_vnd)::bigint AS rma_shrinkage_loss_vnd
           FROM order_lines_exact
           GROUP BY
             report_date,
             order_channel,
             sku_id,
             category_id,
             seasonal_collection_id,
             supplier_id
         ),
         inserted_facts AS (
           INSERT INTO bi_daily_pnl_facts (
             report_date,
             order_channel,
             sku_id,
             sku_code,
             product_id,
             product_name,
             category_id,
             seasonal_collection_id,
             supplier_id,
             primary_order_count,
             order_line_count,
             units_sold,
             returned_units,
             net_units_sold,
             gmv_vnd,
             voucher_discount_vnd,
             combo_discount_vnd,
             loyalty_discount_vnd,
             rma_refund_vnd,
             net_revenue_vnd,
             gross_cogs_vnd,
             rma_restock_cogs_reversal_vnd,
             realized_cogs_vnd,
             gross_profit_vnd,
             shipping_subsidy_vnd,
             gateway_fee_vnd,
             packaging_cost_vnd,
             affiliate_commission_vnd,
             rma_shrinkage_loss_vnd,
             contribution_margin_vnd,
             refreshed_at
           )
           SELECT
             rf.report_date,
             rf.order_channel,
             rf.sku_id,
             rf.sku_code,
             rf.product_id,
             rf.product_name,
             rf.category_id,
             rf.seasonal_collection_id,
             rf.supplier_id,
             rf.primary_order_count,
             rf.order_line_count,
             rf.units_sold,
             rf.returned_units,
             rf.net_units_sold,
             rf.gmv_vnd,
             rf.voucher_discount_vnd,
             rf.combo_discount_vnd,
             rf.loyalty_discount_vnd,
             rf.rma_refund_vnd,
             (rf.gmv_vnd - rf.voucher_discount_vnd - rf.combo_discount_vnd - rf.loyalty_discount_vnd - rf.rma_refund_vnd)::bigint AS net_revenue_vnd,
             rf.gross_cogs_vnd,
             rf.rma_restock_cogs_reversal_vnd,
             (rf.gross_cogs_vnd - rf.rma_restock_cogs_reversal_vnd)::bigint AS realized_cogs_vnd,
             ((rf.gmv_vnd - rf.voucher_discount_vnd - rf.combo_discount_vnd - rf.loyalty_discount_vnd - rf.rma_refund_vnd) - (rf.gross_cogs_vnd - rf.rma_restock_cogs_reversal_vnd))::bigint AS gross_profit_vnd,
             rf.shipping_subsidy_vnd,
             rf.gateway_fee_vnd,
             rf.packaging_cost_vnd,
             rf.affiliate_commission_vnd,
             rf.rma_shrinkage_loss_vnd,
             (((rf.gmv_vnd - rf.voucher_discount_vnd - rf.combo_discount_vnd - rf.loyalty_discount_vnd - rf.rma_refund_vnd) - (rf.gross_cogs_vnd - rf.rma_restock_cogs_reversal_vnd))
               - rf.shipping_subsidy_vnd
               - rf.gateway_fee_vnd
               - rf.packaging_cost_vnd
               - rf.affiliate_commission_vnd
               - rf.rma_shrinkage_loss_vnd)::bigint AS contribution_margin_vnd,
             NOW()
           FROM rolled_facts rf
           RETURNING 1
         )
         SELECT COUNT(*)::int AS inserted_rows FROM inserted_facts`,
      );

      return {
        orderCountRowsWritten: toInt(countInsertRes.rows[0]?.inserted_rows),
        factRowsWritten: toInt(factInsertRes.rows[0]?.inserted_rows),
      };
    });

    let mvRefreshMode: 'CONCURRENTLY' | 'STANDARD' = 'CONCURRENTLY';
    try {
      await this.db.query('REFRESH MATERIALIZED VIEW CONCURRENTLY mv_bi_daily_pnl_summary');
    } catch {
      mvRefreshMode = 'STANDARD';
      await this.db.query('REFRESH MATERIALIZED VIEW mv_bi_daily_pnl_summary');
    }

    this.lastRefreshMode = mvRefreshMode;
    this.lastRefreshedAt = nowIso;

    return {
      factRowsWritten,
      orderCountRowsWritten,
      mvRefreshMode,
      durationMs: Date.now() - startMs,
      refreshedAt: nowIso,
    };
  }

  private async ensureFactsHydrated(forceRefresh: boolean): Promise<void> {
    if (forceRefresh) {
      await this.refreshBiDailyPnlFacts();
      return;
    }
    const [countsCheck, ordersCheck] = await Promise.all([
      this.db.query<{ cnt: string | number }>('SELECT COUNT(*)::int AS cnt FROM bi_daily_order_counts'),
      this.db.query<{ cnt: string | number }>('SELECT COUNT(*)::int AS cnt FROM orders'),
    ]);
    const hasFacts = toInt(countsCheck.rows[0]?.cnt) > 0;
    const hasOrders = toInt(ordersCheck.rows[0]?.cnt) > 0;
    if (!hasFacts && hasOrders) {
      await this.refreshBiDailyPnlFacts();
    }
  }

  async getPnlWaterfall(
    rawFilter: BiPnlWaterfallFilter = {},
    externalReconciliation?: ExternalReconciliationSnapshot,
  ): Promise<BiPnlWaterfallResult> {
    const forceRefresh =
      rawFilter.refresh === true ||
      rawFilter.refresh === 'true' ||
      rawFilter.refresh === '1';
    await this.ensureFactsHydrated(forceRefresh);

    let fromNorm = normalizeYmd(rawFilter.dateFrom, false);
    const toNorm = normalizeYmd(rawFilter.dateTo, true);

    if (!fromNorm.ymd && rawFilter.range && rawFilter.range !== 'all') {
      const days =
        rawFilter.range === '7d' ? 7 : rawFilter.range === '90d' ? 90 : 30;
      const fromDate = new Date(Date.now() - days * 86_400_000);
      fromNorm = {
        ymd: fromDate.toISOString().slice(0, 10),
        iso: fromDate.toISOString(),
      };
    }

    const skuFilter = rawFilter.skuId?.trim() || null;
    const categoryFilter = rawFilter.categoryId?.trim() || null;
    const seasonFilter = rawFilter.seasonalCollectionId?.trim() || null;
    const supplierFilter = rawFilter.supplierId?.trim() || null;
    const rawChannel = (rawFilter.orderChannel ?? rawFilter.channel)?.trim().toUpperCase() || null;
    const channelFilter = rawChannel && rawChannel !== 'ALL' ? rawChannel : null;

    const factParams: unknown[] = [];
    const factClauses: string[] = [];

    if (fromNorm.ymd) {
      factParams.push(fromNorm.ymd);
      factClauses.push(`f.report_date >= $${factParams.length}::date`);
    }
    if (toNorm.ymd) {
      factParams.push(toNorm.ymd);
      factClauses.push(`f.report_date <= $${factParams.length}::date`);
    }
    if (channelFilter) {
      factParams.push(channelFilter);
      factClauses.push(`f.order_channel = $${factParams.length}`);
    }
    if (skuFilter) {
      factParams.push(skuFilter);
      factClauses.push(
        `(f.sku_id::text = $${factParams.length} OR UPPER(f.sku_code) = UPPER($${factParams.length}))`,
      );
    }
    if (categoryFilter) {
      factParams.push(categoryFilter);
      factClauses.push(`f.category_id = $${factParams.length}`);
    }
    if (seasonFilter) {
      factParams.push(seasonFilter);
      factClauses.push(`f.seasonal_collection_id = $${factParams.length}`);
    }
    if (supplierFilter) {
      factParams.push(supplierFilter);
      factClauses.push(`f.supplier_id = $${factParams.length}`);
    }

    const factWhere = factClauses.length > 0 ? `WHERE ${factClauses.join(' AND ')}` : '';
    const useMvSummary = !skuFilter;
    const summaryTable = useMvSummary ? 'mv_bi_daily_pnl_summary' : 'bi_daily_pnl_facts';
    const orderCountCol = useMvSummary ? 'f.valid_orders' : 'f.primary_order_count';

    const countParams: unknown[] = [];
    const countClauses: string[] = [];
    if (fromNorm.ymd) {
      countParams.push(fromNorm.ymd);
      countClauses.push(`c.report_date >= $${countParams.length}::date`);
    }
    if (toNorm.ymd) {
      countParams.push(toNorm.ymd);
      countClauses.push(`c.report_date <= $${countParams.length}::date`);
    }
    if (channelFilter) {
      countParams.push(channelFilter);
      countClauses.push(`c.order_channel = $${countParams.length}`);
    }
    const countWhere = countClauses.length > 0 ? `WHERE ${countClauses.join(' AND ')}` : '';

    const isUnfilteredDimension = !skuFilter && !categoryFilter && !seasonFilter && !supplierFilter;

    interface AggMetricsRow {
      valid_orders: string | number;
      units_sold: string | number;
      returned_units: string | number;
      net_units_sold: string | number;
      gmv_vnd: string | number | bigint;
      voucher_discount_vnd: string | number | bigint;
      combo_discount_vnd: string | number | bigint;
      loyalty_discount_vnd: string | number | bigint;
      rma_refund_vnd: string | number | bigint;
      net_revenue_vnd: string | number | bigint;
      gross_cogs_vnd: string | number | bigint;
      rma_restock_cogs_reversal_vnd: string | number | bigint;
      realized_cogs_vnd: string | number | bigint;
      gross_profit_vnd: string | number | bigint;
      shipping_subsidy_vnd: string | number | bigint;
      gateway_fee_vnd: string | number | bigint;
      packaging_cost_vnd: string | number | bigint;
      affiliate_commission_vnd: string | number | bigint;
      rma_shrinkage_loss_vnd: string | number | bigint;
      contribution_margin_vnd: string | number | bigint;
      refreshed_at?: Date | string | null;
    }

    const aggCols = `
      COALESCE(SUM(${orderCountCol}), 0)::int AS valid_orders,
      COALESCE(SUM(f.units_sold), 0)::int AS units_sold,
      COALESCE(SUM(f.returned_units), 0)::int AS returned_units,
      COALESCE(SUM(f.net_units_sold), 0)::int AS net_units_sold,
      COALESCE(SUM(f.gmv_vnd), 0)::bigint AS gmv_vnd,
      COALESCE(SUM(f.voucher_discount_vnd), 0)::bigint AS voucher_discount_vnd,
      COALESCE(SUM(f.combo_discount_vnd), 0)::bigint AS combo_discount_vnd,
      COALESCE(SUM(f.loyalty_discount_vnd), 0)::bigint AS loyalty_discount_vnd,
      COALESCE(SUM(f.rma_refund_vnd), 0)::bigint AS rma_refund_vnd,
      COALESCE(SUM(f.net_revenue_vnd), 0)::bigint AS net_revenue_vnd,
      COALESCE(SUM(f.gross_cogs_vnd), 0)::bigint AS gross_cogs_vnd,
      COALESCE(SUM(f.rma_restock_cogs_reversal_vnd), 0)::bigint AS rma_restock_cogs_reversal_vnd,
      COALESCE(SUM(f.realized_cogs_vnd), 0)::bigint AS realized_cogs_vnd,
      COALESCE(SUM(f.gross_profit_vnd), 0)::bigint AS gross_profit_vnd,
      COALESCE(SUM(f.shipping_subsidy_vnd), 0)::bigint AS shipping_subsidy_vnd,
      COALESCE(SUM(f.gateway_fee_vnd), 0)::bigint AS gateway_fee_vnd,
      COALESCE(SUM(f.packaging_cost_vnd), 0)::bigint AS packaging_cost_vnd,
      COALESCE(SUM(f.affiliate_commission_vnd), 0)::bigint AS affiliate_commission_vnd,
      COALESCE(SUM(f.rma_shrinkage_loss_vnd), 0)::bigint AS rma_shrinkage_loss_vnd,
      COALESCE(SUM(f.contribution_margin_vnd), 0)::bigint AS contribution_margin_vnd
    `;

    const [
      totalsRes,
      orderCountsRes,
      dailyRes,
      dailyExcludedRes,
      byChannelRes,
      byCategoryRes,
      bySeasonRes,
      bySupplierRes,
      topSkusRes,
      rawReconRes,
    ] = await Promise.all([
      this.db.query<AggMetricsRow>(
        `SELECT ${aggCols}, MAX(f.refreshed_at) AS refreshed_at
         FROM ${summaryTable} f
         ${factWhere}`,
        factParams,
      ),
      this.db.query<{
        total_orders: string | number;
        valid_orders: string | number;
        completed_orders: string | number;
        cancelled_orders: string | number;
        excluded_non_revenue_orders: string | number;
        rma_orders: string | number;
      }>(
        `SELECT
           COALESCE(SUM(c.total_orders), 0)::int AS total_orders,
           COALESCE(SUM(c.valid_orders), 0)::int AS valid_orders,
           COALESCE(SUM(c.completed_orders), 0)::int AS completed_orders,
           COALESCE(SUM(c.cancelled_orders), 0)::int AS cancelled_orders,
           COALESCE(SUM(c.excluded_non_revenue_orders), 0)::int AS excluded_non_revenue_orders,
           COALESCE(SUM(c.rma_orders), 0)::int AS rma_orders
         FROM bi_daily_order_counts c
         ${countWhere}`,
        countParams,
      ),
      this.db.query<AggMetricsRow & { report_date: string }>(
        `SELECT
           TO_CHAR(f.report_date, 'YYYY-MM-DD') AS report_date,
           ${aggCols}
         FROM ${summaryTable} f
         ${factWhere}
         GROUP BY f.report_date
         ORDER BY f.report_date ASC`,
        factParams,
      ),
      this.db.query<{
        report_date: string;
        valid_orders: string | number;
        excluded_non_revenue_orders: string | number;
      }>(
        `SELECT
           TO_CHAR(c.report_date, 'YYYY-MM-DD') AS report_date,
           COALESCE(SUM(c.valid_orders), 0)::int AS valid_orders,
           COALESCE(SUM(c.excluded_non_revenue_orders), 0)::int AS excluded_non_revenue_orders
         FROM bi_daily_order_counts c
         ${countWhere}
         GROUP BY c.report_date
         ORDER BY c.report_date ASC`,
        countParams,
      ),
      this.db.query<AggMetricsRow & { dim_key: string }>(
        `SELECT f.order_channel AS dim_key, ${aggCols}
         FROM ${summaryTable} f
         ${factWhere}
         GROUP BY f.order_channel
         ORDER BY net_revenue_vnd DESC`,
        factParams,
      ),
      this.db.query<AggMetricsRow & { dim_key: string }>(
        `SELECT f.category_id AS dim_key, ${aggCols}
         FROM ${summaryTable} f
         ${factWhere}
         GROUP BY f.category_id
         ORDER BY net_revenue_vnd DESC`,
        factParams,
      ),
      this.db.query<AggMetricsRow & { dim_key: string }>(
        `SELECT f.seasonal_collection_id AS dim_key, ${aggCols}
         FROM ${summaryTable} f
         ${factWhere}
         GROUP BY f.seasonal_collection_id
         ORDER BY net_revenue_vnd DESC`,
        factParams,
      ),
      this.db.query<AggMetricsRow & { dim_key: string }>(
        `SELECT f.supplier_id AS dim_key, ${aggCols}
         FROM ${summaryTable} f
         ${factWhere}
         GROUP BY f.supplier_id
         ORDER BY net_revenue_vnd DESC`,
        factParams,
      ),
      this.db.query<{
        sku_id: string;
        sku_code: string;
        product_id: string;
        product_name: string;
        category_id: string;
        seasonal_collection_id: string;
        supplier_id: string;
        units_sold: string | number;
        returned_units: string | number;
        net_units_sold: string | number;
        gmv_vnd: string | number | bigint;
        voucher_discount_vnd: string | number | bigint;
        combo_discount_vnd: string | number | bigint;
        loyalty_discount_vnd: string | number | bigint;
        rma_refund_vnd: string | number | bigint;
        net_revenue_vnd: string | number | bigint;
        realized_cogs_vnd: string | number | bigint;
        rma_restock_cogs_reversal_vnd: string | number | bigint;
        gross_profit_vnd: string | number | bigint;
        shipping_subsidy_vnd: string | number | bigint;
        gateway_fee_vnd: string | number | bigint;
        packaging_cost_vnd: string | number | bigint;
        affiliate_commission_vnd: string | number | bigint;
        rma_shrinkage_loss_vnd: string | number | bigint;
        contribution_margin_vnd: string | number | bigint;
      }>(
        `SELECT
           f.sku_id::text AS sku_id,
           MAX(f.sku_code) AS sku_code,
           (ARRAY_AGG(f.product_id ORDER BY f.product_id))[1]::text AS product_id,
           MAX(f.product_name) AS product_name,
           MAX(f.category_id) AS category_id,
           MAX(f.seasonal_collection_id) AS seasonal_collection_id,
           MAX(f.supplier_id) AS supplier_id,
           COALESCE(SUM(f.units_sold), 0)::int AS units_sold,
           COALESCE(SUM(f.returned_units), 0)::int AS returned_units,
           COALESCE(SUM(f.net_units_sold), 0)::int AS net_units_sold,
           COALESCE(SUM(f.gmv_vnd), 0)::bigint AS gmv_vnd,
           COALESCE(SUM(f.voucher_discount_vnd), 0)::bigint AS voucher_discount_vnd,
           COALESCE(SUM(f.combo_discount_vnd), 0)::bigint AS combo_discount_vnd,
           COALESCE(SUM(f.loyalty_discount_vnd), 0)::bigint AS loyalty_discount_vnd,
           COALESCE(SUM(f.rma_refund_vnd), 0)::bigint AS rma_refund_vnd,
           COALESCE(SUM(f.net_revenue_vnd), 0)::bigint AS net_revenue_vnd,
           COALESCE(SUM(f.realized_cogs_vnd), 0)::bigint AS realized_cogs_vnd,
           COALESCE(SUM(f.rma_restock_cogs_reversal_vnd), 0)::bigint AS rma_restock_cogs_reversal_vnd,
           COALESCE(SUM(f.gross_profit_vnd), 0)::bigint AS gross_profit_vnd,
           COALESCE(SUM(f.shipping_subsidy_vnd), 0)::bigint AS shipping_subsidy_vnd,
           COALESCE(SUM(f.gateway_fee_vnd), 0)::bigint AS gateway_fee_vnd,
           COALESCE(SUM(f.packaging_cost_vnd), 0)::bigint AS packaging_cost_vnd,
           COALESCE(SUM(f.affiliate_commission_vnd), 0)::bigint AS affiliate_commission_vnd,
           COALESCE(SUM(f.rma_shrinkage_loss_vnd), 0)::bigint AS rma_shrinkage_loss_vnd,
           COALESCE(SUM(f.contribution_margin_vnd), 0)::bigint AS contribution_margin_vnd
         FROM bi_daily_pnl_facts f
         ${factWhere}
         GROUP BY f.sku_id
         ORDER BY net_revenue_vnd DESC, units_sold DESC
         LIMIT 50`,
        factParams,
      ),
      isUnfilteredDimension
        ? this.queryRawOrderLedgerReconciliation(fromNorm.ymd, toNorm.ymd, channelFilter)
        : Promise.resolve(null),
    ]);

    const tot = totalsRes.rows[0];
    const cnt = orderCountsRes.rows[0];

    const gmvVnd = Math.max(0, toInt(tot?.gmv_vnd));
    const voucherDiscountVnd = Math.max(0, toInt(tot?.voucher_discount_vnd));
    const comboDiscountVnd = Math.max(0, toInt(tot?.combo_discount_vnd));
    const loyaltyDiscountVnd = Math.max(0, toInt(tot?.loyalty_discount_vnd));
    const voucherComboDiscountVnd = voucherDiscountVnd + comboDiscountVnd + loyaltyDiscountVnd;
    const rmaRefundVnd = Math.max(0, toInt(tot?.rma_refund_vnd));
    const netRevenueVnd = toInt(tot?.net_revenue_vnd);

    const grossCogsVnd = Math.max(0, toInt(tot?.gross_cogs_vnd));
    const rmaRestockCogsReversalVnd = Math.max(0, toInt(tot?.rma_restock_cogs_reversal_vnd));
    const realizedCogsVnd = Math.max(0, toInt(tot?.realized_cogs_vnd));
    const grossProfitVnd = toInt(tot?.gross_profit_vnd);
    const grossMarginPct = roundPct(grossProfitVnd, netRevenueVnd);

    const shippingSubsidyVnd = Math.max(0, toInt(tot?.shipping_subsidy_vnd));
    const factGatewayFeeVnd = Math.max(0, toInt(tot?.gateway_fee_vnd));
    const packagingCostVnd = Math.max(0, toInt(tot?.packaging_cost_vnd));
    const factAffiliateCommissionVnd = Math.max(0, toInt(tot?.affiliate_commission_vnd));
    const rmaShrinkageLossVnd = Math.max(0, toInt(tot?.rma_shrinkage_loss_vnd));

    const gatewayFeeVnd =
      factGatewayFeeVnd > 0
        ? factGatewayFeeVnd
        : Math.max(0, Math.round(externalReconciliation?.gatewayFeeVnd ?? 0));
    const affiliateCommissionVnd =
      factAffiliateCommissionVnd > 0
        ? factAffiliateCommissionVnd
        : Math.max(0, Math.round(externalReconciliation?.affiliateCommissionVnd ?? 0));

    const contributionMarginVnd =
      grossProfitVnd -
      shippingSubsidyVnd -
      gatewayFeeVnd -
      packagingCostVnd -
      affiliateCommissionVnd -
      rmaShrinkageLossVnd;
    const contributionMarginPct = roundPct(contributionMarginVnd, netRevenueVnd);

    const factValidOrders = toInt(tot?.valid_orders);
    const totalValidOrders = isUnfilteredDimension ? toInt(cnt?.valid_orders) : factValidOrders;
    const totalOrders = isUnfilteredDimension ? toInt(cnt?.total_orders) : factValidOrders;
    const completedOrderCount = isUnfilteredDimension ? toInt(cnt?.completed_orders) : 0;
    const cancelledOrderCount = isUnfilteredDimension ? toInt(cnt?.cancelled_orders) : 0;
    const excludedNonRevenueOrders = isUnfilteredDimension
      ? toInt(cnt?.excluded_non_revenue_orders)
      : 0;
    const rmaCount = isUnfilteredDimension ? toInt(cnt?.rma_orders) : 0;
    const unitsSold = Math.max(0, toInt(tot?.units_sold));
    const returnedUnits = Math.max(0, toInt(tot?.returned_units));
    const netUnitsSold = Math.max(0, toInt(tot?.net_units_sold));

    const excludedByDate = new Map<string, { valid: number; excluded: number }>();
    for (const row of dailyExcludedRes.rows) {
      excludedByDate.set(row.report_date, {
        valid: toInt(row.valid_orders),
        excluded: toInt(row.excluded_non_revenue_orders),
      });
    }

    const dailySeries: BiPnlDailyPointDto[] = dailyRes.rows.map((row) => {
      const dGmv = Math.max(0, toInt(row.gmv_vnd));
      const dVoucher = Math.max(0, toInt(row.voucher_discount_vnd));
      const dCombo = Math.max(0, toInt(row.combo_discount_vnd));
      const dLoyalty = Math.max(0, toInt(row.loyalty_discount_vnd));
      const dRmaRefund = Math.max(0, toInt(row.rma_refund_vnd));
      const dNetRev = toInt(row.net_revenue_vnd);
      const dGrossCogs = Math.max(0, toInt(row.gross_cogs_vnd));
      const dReversal = Math.max(0, toInt(row.rma_restock_cogs_reversal_vnd));
      const dRealizedCogs = Math.max(0, toInt(row.realized_cogs_vnd));
      const dGrossProfit = toInt(row.gross_profit_vnd);
      const dShipSub = Math.max(0, toInt(row.shipping_subsidy_vnd));
      const dGw = Math.max(0, toInt(row.gateway_fee_vnd));
      const dPkg = Math.max(0, toInt(row.packaging_cost_vnd));
      const dAff = Math.max(0, toInt(row.affiliate_commission_vnd));
      const dShrink = Math.max(0, toInt(row.rma_shrinkage_loss_vnd));
      const dCm = toInt(row.contribution_margin_vnd);
      const dayCountMeta = excludedByDate.get(row.report_date);

      return {
        date: row.report_date,
        validOrderCount: isUnfilteredDimension
          ? (dayCountMeta?.valid ?? toInt(row.valid_orders))
          : toInt(row.valid_orders),
        excludedNonRevenueOrders: isUnfilteredDimension ? (dayCountMeta?.excluded ?? 0) : 0,
        unitsSold: Math.max(0, toInt(row.units_sold)),
        gmvVnd: dGmv,
        voucherDiscountVnd: dVoucher,
        comboDiscountVnd: dCombo,
        loyaltyDiscountVnd: dLoyalty,
        voucherComboDiscountVnd: dVoucher + dCombo + dLoyalty,
        rmaRefundVnd: dRmaRefund,
        netRevenueVnd: dNetRev,
        realizedCogsVnd: dRealizedCogs,
        rmaRestockCogsReversalVnd: dReversal,
        cogsTotalVnd: dGrossCogs,
        grossProfitVnd: dGrossProfit,
        grossMarginPct: roundPct(dGrossProfit, dNetRev),
        shippingSubsidyVnd: dShipSub,
        gatewayFeeVnd: dGw,
        packagingCostTotalVnd: dPkg,
        packagingCostVnd: dPkg,
        affiliateMarketingCostVnd: dAff,
        rmaShrinkageLossVnd: dShrink,
        contributionMarginVnd: dCm,
        contributionMarginPct: roundPct(dCm, dNetRev),
      };
    });

    const mapBreakdown = (
      dimensionType: BiPnlDimensionBreakdownDto['dimensionType'],
      rows: Array<AggMetricsRow & { dim_key: string }>,
    ): BiPnlDimensionBreakdownDto[] =>
      rows.map((r) => {
        const bNet = toInt(r.net_revenue_vnd);
        const bGp = toInt(r.gross_profit_vnd);
        const bCm = toInt(r.contribution_margin_vnd);
        return {
          dimensionType,
          dimensionId: r.dim_key,
          dimensionName: r.dim_key,
          validOrderCount: Math.max(0, toInt(r.valid_orders)),
          unitsSold: Math.max(0, toInt(r.units_sold)),
          gmvVnd: Math.max(0, toInt(r.gmv_vnd)),
          netRevenueVnd: bNet,
          realizedCogsVnd: Math.max(0, toInt(r.realized_cogs_vnd)),
          grossProfitVnd: bGp,
          grossMarginPct: roundPct(bGp, bNet),
          contributionMarginVnd: bCm,
          contributionMarginPct: roundPct(bCm, bNet),
        };
      });

    const topSkus: BiPnlTopSkuItem[] = topSkusRes.rows.map((r) => {
      const sVoucher = Math.max(0, toInt(r.voucher_discount_vnd));
      const sCombo = Math.max(0, toInt(r.combo_discount_vnd));
      const sLoyalty = Math.max(0, toInt(r.loyalty_discount_vnd));
      const sNet = toInt(r.net_revenue_vnd);
      const sGp = toInt(r.gross_profit_vnd);
      const sCm = toInt(r.contribution_margin_vnd);
      return {
        skuId: r.sku_id,
        skuCode: r.sku_code,
        productId: r.product_id,
        productName: r.product_name,
        categoryId: unassignToNull(r.category_id),
        seasonalCollectionId: unassignToNull(r.seasonal_collection_id),
        supplierId: unassignToNull(r.supplier_id),
        unitsSold: Math.max(0, toInt(r.units_sold)),
        returnedUnits: Math.max(0, toInt(r.returned_units)),
        netUnitsSold: Math.max(0, toInt(r.net_units_sold)),
        gmvVnd: Math.max(0, toInt(r.gmv_vnd)),
        voucherDiscountVnd: sVoucher,
        comboDiscountVnd: sCombo,
        loyaltyDiscountVnd: sLoyalty,
        voucherComboDiscountVnd: sVoucher + sCombo + sLoyalty,
        rmaRefundVnd: Math.max(0, toInt(r.rma_refund_vnd)),
        netRevenueVnd: sNet,
        realizedCogsVnd: Math.max(0, toInt(r.realized_cogs_vnd)),
        rmaRestockCogsReversalVnd: Math.max(0, toInt(r.rma_restock_cogs_reversal_vnd)),
        grossProfitVnd: sGp,
        grossMarginPct: roundPct(sGp, sNet),
        shippingSubsidyVnd: Math.max(0, toInt(r.shipping_subsidy_vnd)),
        gatewayFeeVnd: Math.max(0, toInt(r.gateway_fee_vnd)),
        packagingCostVnd: Math.max(0, toInt(r.packaging_cost_vnd)),
        affiliateCommissionVnd: Math.max(0, toInt(r.affiliate_commission_vnd)),
        rmaShrinkageLossVnd: Math.max(0, toInt(r.rma_shrinkage_loss_vnd)),
        contributionMarginVnd: sCm,
        contributionMarginPct: roundPct(sCm, sNet),
      };
    });

    const orderLedgerGmvVnd = rawReconRes ? rawReconRes.gmvVnd : gmvVnd;
    const gmvVarianceVnd = gmvVnd - orderLedgerGmvVnd;
    const netRevenueVarianceVnd = rawReconRes ? netRevenueVnd - rawReconRes.netRevenueVnd : 0;
    const realizedCogsVarianceVnd = rawReconRes ? realizedCogsVnd - rawReconRes.realizedCogsVnd : 0;
    const grossProfitVarianceVnd = rawReconRes ? grossProfitVnd - rawReconRes.grossProfitVnd : 0;
    const contributionMarginVarianceVnd = rawReconRes
      ? toInt(tot?.contribution_margin_vnd) - rawReconRes.contributionMarginVnd
      : 0;

    const inventoryLedgerVarianceVnd =
      externalReconciliation?.inventoryLedgerCogsVnd !== undefined &&
      externalReconciliation?.inventoryLedgerCogsVnd !== null
        ? realizedCogsVnd - externalReconciliation.inventoryLedgerCogsVnd
        : realizedCogsVarianceVnd;
    const paymentTransactionsVarianceVnd =
      externalReconciliation?.paymentTransactionsNetSettledVnd !== undefined &&
      externalReconciliation?.paymentTransactionsNetSettledVnd !== null
        ? netRevenueVnd - gatewayFeeVnd - externalReconciliation.paymentTransactionsNetSettledVnd
        : netRevenueVarianceVnd;
    const einvoicesVarianceVnd =
      externalReconciliation?.einvoiceNetTotalVnd !== undefined &&
      externalReconciliation?.einvoiceNetTotalVnd !== null
        ? netRevenueVnd - externalReconciliation.einvoiceNetTotalVnd
        : 0;

    const totalVarianceVnd =
      Math.abs(gmvVarianceVnd) +
      Math.abs(netRevenueVarianceVnd) +
      Math.abs(realizedCogsVarianceVnd) +
      Math.abs(grossProfitVarianceVnd) +
      Math.abs(contributionMarginVarianceVnd) +
      Math.abs(inventoryLedgerVarianceVnd) +
      Math.abs(paymentTransactionsVarianceVnd) +
      Math.abs(einvoicesVarianceVnd);

    const reconciledZeroVariance = totalVarianceVnd === 0;

    const layers: BiPnlWaterfallLayerDto[] = [
      {
        layer: 1,
        code: BiPnlWaterfallLayerCode.LAYER_1_GMV,
        labelVi: 'Tầng 1 — Tổng giá trị hàng hóa (GMV đơn hợp lệ)',
        amountVnd: gmvVnd,
        pctOfGmv: gmvVnd > 0 ? 100 : 0,
        pctOfNetRevenue: roundPct(gmvVnd, netRevenueVnd),
        redacted: false,
        deductions: [],
      },
      {
        layer: 2,
        code: BiPnlWaterfallLayerCode.LAYER_2_NET_REVENUE,
        labelVi: 'Tầng 2 — Doanh thu thuần (Net Revenue)',
        amountVnd: netRevenueVnd,
        pctOfGmv: roundPct(netRevenueVnd, gmvVnd),
        pctOfNetRevenue: netRevenueVnd > 0 ? 100 : 0,
        redacted: false,
        deductions: [
          { key: 'voucherDiscountVnd', labelVi: 'Giảm giá Voucher', amountVnd: voucherDiscountVnd },
          { key: 'comboDiscountVnd', labelVi: 'Giảm giá Combo Outfit', amountVnd: comboDiscountVnd },
          { key: 'loyaltyDiscountVnd', labelVi: 'Đổi điểm Loyalty', amountVnd: loyaltyDiscountVnd },
          { key: 'rmaRefundVnd', labelVi: 'Hoàn tiền RMA', amountVnd: rmaRefundVnd },
        ],
      },
      {
        layer: 3,
        code: BiPnlWaterfallLayerCode.LAYER_3_GROSS_PROFIT,
        labelVi: 'Tầng 3 — Lợi nhuận gộp (Gross Profit)',
        amountVnd: grossProfitVnd,
        pctOfGmv: roundPct(grossProfitVnd, gmvVnd),
        pctOfNetRevenue: grossMarginPct,
        redacted: false,
        deductions: [
          { key: 'realizedCogsVnd', labelVi: 'Giá vốn thực xuất (Realized COGS)', amountVnd: realizedCogsVnd },
          {
            key: 'rmaRestockCogsReversalVnd',
            labelVi: 'Hoàn nhập COGS hàng RMA tái nhập kho',
            amountVnd: rmaRestockCogsReversalVnd,
          },
        ],
      },
      {
        layer: 4,
        code: BiPnlWaterfallLayerCode.LAYER_4_CONTRIBUTION_MARGIN,
        labelVi: 'Tầng 4 — Biên đóng góp (Contribution Margin)',
        amountVnd: contributionMarginVnd,
        pctOfGmv: roundPct(contributionMarginVnd, gmvVnd),
        pctOfNetRevenue: contributionMarginPct,
        redacted: false,
        deductions: [
          { key: 'shippingSubsidyVnd', labelVi: 'Trợ giá vận chuyển', amountVnd: shippingSubsidyVnd },
          { key: 'gatewayFeeVnd', labelVi: 'Phí cổng thanh toán', amountVnd: gatewayFeeVnd },
          { key: 'packagingCostTotalVnd', labelVi: 'Chi phí hộp/bao bì', amountVnd: packagingCostVnd },
          {
            key: 'affiliateMarketingCostVnd',
            labelVi: 'Hoa hồng KOL / Affiliate',
            amountVnd: affiliateCommissionVnd,
          },
          { key: 'rmaShrinkageLossVnd', labelVi: 'Hao hụt RMA không tái bán', amountVnd: rmaShrinkageLossVnd },
        ],
      },
    ];

    const nowIso = new Date().toISOString();
    const todayYmd = nowIso.slice(0, 10);
    const effectiveDateFrom =
      fromNorm.iso ?? (dailySeries[0]?.date ? `${dailySeries[0].date}T00:00:00.000Z` : `${todayYmd}T00:00:00.000Z`);
    const effectiveDateTo =
      toNorm.iso ??
      (dailySeries.length > 0
        ? `${dailySeries[dailySeries.length - 1]!.date}T23:59:59.999Z`
        : `${todayYmd}T23:59:59.999Z`);

    const refreshedAt = tot?.refreshed_at
      ? toIsoString(tot.refreshed_at)
      : (this.lastRefreshedAt ?? nowIso);

    return {
      dateFrom: effectiveDateFrom,
      dateTo: effectiveDateTo,
      costDataRedacted: false,
      source: useMvSummary ? 'MATERIALIZED_VIEW' : 'SQL_FACT_TABLE',
      truncated: false,
      filters: {
        skuId: skuFilter,
        categoryId: categoryFilter,
        seasonalCollectionId: seasonFilter,
        supplierId: supplierFilter,
        orderChannel: channelFilter,
      },
      totalOrders,
      totalValidOrders,
      validOrderCount: totalValidOrders,
      completedOrderCount,
      cancelledOrderCount,
      excludedNonRevenueOrders,
      rmaCount,
      totalUnitsSold: unitsSold,
      unitsSold,
      returnedUnits,
      netUnitsSold,
      gmvVnd,
      voucherDiscountVnd,
      comboDiscountVnd,
      loyaltyDiscountVnd,
      voucherComboDiscountVnd,
      rmaRefundVnd,
      netRevenueVnd,
      grossCogsVnd,
      cogsTotalVnd: grossCogsVnd,
      rmaRestockCogsReversalVnd,
      realizedCogsVnd,
      grossProfitVnd,
      grossMarginPct,
      shippingSubsidyVnd,
      gatewayFeeVnd,
      packagingCostTotalVnd: packagingCostVnd,
      packagingCostVnd,
      affiliateMarketingCostVnd: affiliateCommissionVnd,
      affiliateCommissionVnd,
      rmaShrinkageLossVnd,
      contributionMarginVnd,
      contributionMarginPct,
      layers,
      dailySeries,
      byChannel: mapBreakdown('CHANNEL', byChannelRes.rows),
      byCategory: mapBreakdown('CATEGORY', byCategoryRes.rows),
      bySeason: mapBreakdown('SEASON', bySeasonRes.rows),
      bySupplier: mapBreakdown('SUPPLIER', bySupplierRes.rows),
      topSkus,
      ledgerReconciliation: {
        reconciled: reconciledZeroVariance,
        reconciledZeroVariance,
        orderLedgerGmvVnd,
        factGmvVnd: gmvVnd,
        gmvVarianceVnd,
        netRevenueVarianceVnd,
        realizedCogsVarianceVnd,
        grossProfitVarianceVnd,
        contributionMarginVarianceVnd,
        inventoryLedgerVarianceVnd,
        paymentTransactionsVarianceVnd,
        einvoicesVarianceVnd,
        totalVarianceVnd,
        ...(externalReconciliation?.inventoryLedgerReferenceCount !== undefined
          ? { inventoryLedgerReferenceCount: externalReconciliation.inventoryLedgerReferenceCount }
          : {}),
        ...(externalReconciliation?.paymentTransactionsReferenceCount !== undefined
          ? {
              paymentTransactionsReferenceCount:
                externalReconciliation.paymentTransactionsReferenceCount,
            }
          : {}),
        ...(externalReconciliation?.einvoicesReferenceCount !== undefined
          ? { einvoicesReferenceCount: externalReconciliation.einvoicesReferenceCount }
          : {}),
        ...(externalReconciliation?.einvoiceSignedTotalVnd !== undefined
          ? { einvoiceSignedTotalVnd: externalReconciliation.einvoiceSignedTotalVnd }
          : {}),
        ...(externalReconciliation?.einvoiceAdjustmentTotalVnd !== undefined
          ? { einvoiceAdjustmentTotalVnd: externalReconciliation.einvoiceAdjustmentTotalVnd }
          : {}),
        ...(externalReconciliation?.einvoiceNetTotalVnd !== undefined &&
        externalReconciliation?.einvoiceNetTotalVnd !== null
          ? { einvoiceNetTotalVnd: externalReconciliation.einvoiceNetTotalVnd }
          : {}),
        ...(externalReconciliation?.paymentTransactionsNetSettledVnd !== undefined &&
        externalReconciliation?.paymentTransactionsNetSettledVnd !== null
          ? { netSettledVnd: externalReconciliation.paymentTransactionsNetSettledVnd }
          : {}),
        checkedAt: nowIso,
      },
      refreshedAt,
      mvRefreshMode: this.lastRefreshMode,
      generatedAt: nowIso,
    };
  }

  private async queryRawOrderLedgerReconciliation(
    dateFromYmd?: string,
    dateToYmd?: string,
    channelFilter?: string | null,
  ): Promise<{
    gmvVnd: number;
    netRevenueVnd: number;
    realizedCogsVnd: number;
    grossProfitVnd: number;
    contributionMarginVnd: number;
  }> {
    const params: unknown[] = [];
    const clauses: string[] = [
      `o.status IN (${VALID_STATUS_SQL_LIST})`,
      `UPPER(COALESCE(NULLIF(BTRIM(o.order_channel), ''), 'STOREFRONT')) <> 'KOL_SEEDING'`,
    ];
    if (dateFromYmd) {
      params.push(dateFromYmd);
      clauses.push(`(o.created_at AT TIME ZONE 'UTC')::date >= $${params.length}::date`);
    }
    if (dateToYmd) {
      params.push(dateToYmd);
      clauses.push(`(o.created_at AT TIME ZONE 'UTC')::date <= $${params.length}::date`);
    }
    if (channelFilter) {
      params.push(channelFilter);
      clauses.push(
        `UPPER(COALESCE(NULLIF(BTRIM(o.order_channel), ''), 'STOREFRONT')) = $${params.length}`,
      );
    }
    const whereSql = clauses.join(' AND ');

    const [ordRes, itemRes, rmaRes] = await Promise.all([
      this.db.query<{
        voucher_discount_vnd: string | number | bigint;
        combo_discount_vnd: string | number | bigint;
        loyalty_discount_vnd: string | number | bigint;
        fallback_allocated_discount_vnd: string | number | bigint;
        shipping_subsidy_vnd: string | number | bigint;
        packaging_cost_vnd: string | number | bigint;
        gateway_fee_vnd: string | number | bigint;
        affiliate_commission_vnd: string | number | bigint;
      }>(
        `WITH ship_agg AS (
           SELECT
             order_id,
             SUM(COALESCE(actual_fee_vnd, 0))::bigint AS total_actual_fee_vnd,
             BOOL_OR(actual_fee_vnd IS NOT NULL) AS has_actual_fee
           FROM shipments
           WHERE cancelled_at IS NULL
           GROUP BY order_id
         ),
         item_disc AS (
           SELECT order_id, COALESCE(SUM(allocated_discount_vnd), 0)::bigint AS sum_alloc
           FROM order_items
           GROUP BY order_id
         )
         SELECT
           COALESCE(SUM(COALESCE(o.voucher_discount_vnd, 0)), 0)::bigint AS voucher_discount_vnd,
           COALESCE(SUM(COALESCE(o.combo_discount_vnd, 0)), 0)::bigint AS combo_discount_vnd,
           COALESCE(SUM(COALESCE(o.loyalty_discount_vnd, 0)), 0)::bigint AS loyalty_discount_vnd,
           COALESCE(SUM(
             CASE
               WHEN (COALESCE(o.voucher_discount_vnd, 0) + COALESCE(o.combo_discount_vnd, 0) + COALESCE(o.loyalty_discount_vnd, 0)) = 0
                 AND COALESCE(idsc.sum_alloc, 0) > 0
                 THEN idsc.sum_alloc
               ELSE 0
             END
           ), 0)::bigint AS fallback_allocated_discount_vnd,
           COALESCE(SUM(
             GREATEST(
               0::bigint,
               COALESCE(
                 CASE WHEN sa.has_actual_fee THEN sa.total_actual_fee_vnd ELSE NULL END,
                 o.shipping_actual_fee_vnd,
                 o.shipping_fee_vnd,
                 0
               ) - COALESCE(o.shipping_fee_vnd, 0)
             )
           ), 0)::bigint AS shipping_subsidy_vnd,
           COALESCE(SUM(
             CASE
               WHEN COALESCE(o.packaging_cost_vnd, 0) > 0 THEN o.packaging_cost_vnd
               ELSE COALESCE(o.packaging_fee_vnd, 0)
             END
           ), 0)::bigint AS packaging_cost_vnd,
           COALESCE(SUM(COALESCE(o.gateway_fee_vnd, 0)), 0)::bigint AS gateway_fee_vnd,
           COALESCE(SUM(COALESCE(o.affiliate_commission_vnd, 0)), 0)::bigint AS affiliate_commission_vnd
         FROM orders o
         LEFT JOIN ship_agg sa ON sa.order_id = o.id
         LEFT JOIN item_disc idsc ON idsc.order_id = o.id
         WHERE ${whereSql}
           AND EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = o.id)`,
        params,
      ),
      this.db.query<{
        gmv_vnd: string | number | bigint;
        gross_cogs_vnd: string | number | bigint;
      }>(
        `SELECT
           COALESCE(SUM(oi.unit_price_vnd * GREATEST(0, oi.qty - COALESCE(oi.cancelled_qty, 0))), 0)::bigint AS gmv_vnd,
           COALESCE(SUM(
             COALESCE(
               oi.cogs_total_vnd,
               COALESCE(oi.unit_cost_snapshot_vnd, 0) * GREATEST(0, oi.qty - COALESCE(oi.cancelled_qty, 0))
             )
           ), 0)::bigint AS gross_cogs_vnd
         FROM order_items oi
         JOIN orders o ON o.id = oi.order_id
         WHERE ${whereSql}`,
        params,
      ),
      this.db.query<{
        rma_refund_vnd: string | number | bigint;
        rma_restock_cogs_reversal_vnd: string | number | bigint;
        rma_shrinkage_loss_vnd: string | number | bigint;
      }>(
        `SELECT
           COALESCE(SUM(CASE WHEN r.rma_type = 'RETURN_REFUND' THEN COALESCE(r.refund_amount_vnd, 0) ELSE 0 END), 0)::bigint AS rma_refund_vnd,
           COALESCE(SUM(COALESCE(r.restock_cogs_reversal_vnd, 0)), 0)::bigint AS rma_restock_cogs_reversal_vnd,
           COALESCE(SUM(COALESCE(r.rma_shrinkage_loss_vnd, 0)), 0)::bigint AS rma_shrinkage_loss_vnd
         FROM rma_requests r
         JOIN orders o ON o.id = r.order_id
         WHERE r.status = 'RMA_COMPLETED'
           AND ${whereSql}
           AND EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = o.id)`,
        params,
      ),
    ]);

    const ord = ordRes.rows[0];
    const itm = itemRes.rows[0];
    const rma = rmaRes.rows[0];

    const gmvVnd = toInt(itm?.gmv_vnd);
    const totalDiscounts =
      toInt(ord?.voucher_discount_vnd) +
      toInt(ord?.combo_discount_vnd) +
      toInt(ord?.loyalty_discount_vnd) +
      toInt(ord?.fallback_allocated_discount_vnd);
    const rmaRefundVnd = toInt(rma?.rma_refund_vnd);
    const netRevenueVnd = gmvVnd - totalDiscounts - rmaRefundVnd;
    const realizedCogsVnd =
      toInt(itm?.gross_cogs_vnd) - toInt(rma?.rma_restock_cogs_reversal_vnd);
    const grossProfitVnd = netRevenueVnd - realizedCogsVnd;
    const contributionMarginVnd =
      grossProfitVnd -
      toInt(ord?.shipping_subsidy_vnd) -
      toInt(ord?.gateway_fee_vnd) -
      toInt(ord?.packaging_cost_vnd) -
      toInt(ord?.affiliate_commission_vnd) -
      toInt(rma?.rma_shrinkage_loss_vnd);

    return {
      gmvVnd,
      netRevenueVnd,
      realizedCogsVnd,
      grossProfitVnd,
      contributionMarginVnd,
    };
  }

  async getSkuSalesVelocity(rawQuery?: {
    windowDays?: number | string;
    asOfDate?: string;
    skuId?: string;
    refresh?: boolean | string;
  }): Promise<BiSkuSalesVelocityResponse> {
    const forceRefresh =
      rawQuery?.refresh === true ||
      rawQuery?.refresh === 'true' ||
      rawQuery?.refresh === '1';
    await this.ensureFactsHydrated(forceRefresh);

    const parsedWindow = Number(rawQuery?.windowDays ?? 30);
    const windowDays =
      Number.isFinite(parsedWindow) && parsedWindow >= 1 && parsedWindow <= 365
        ? Math.round(parsedWindow)
        : 30;

    const asOfDateObj =
      rawQuery?.asOfDate && !Number.isNaN(Date.parse(rawQuery.asOfDate))
        ? new Date(rawQuery.asOfDate)
        : new Date();
    const toYmd = asOfDateObj.toISOString().slice(0, 10);
    const fromDateObj = new Date(asOfDateObj.getTime() - (windowDays - 1) * 86_400_000);
    const fromYmd = fromDateObj.toISOString().slice(0, 10);
    const d7Ymd = new Date(asOfDateObj.getTime() - 6 * 86_400_000).toISOString().slice(0, 10);
    const d14Ymd = new Date(asOfDateObj.getTime() - 13 * 86_400_000).toISOString().slice(0, 10);
    const d30Ymd = new Date(asOfDateObj.getTime() - 29 * 86_400_000).toISOString().slice(0, 10);
    const earliestYmd = fromYmd < d30Ymd ? fromYmd : d30Ymd;

    const skuFilter = rawQuery?.skuId?.trim() || null;
    const params: unknown[] = [earliestYmd, toYmd, fromYmd, d7Ymd, d14Ymd, d30Ymd];
    let skuClause = '';
    if (skuFilter) {
      params.push(skuFilter);
      skuClause = `AND (f.sku_id::text = $${params.length} OR UPPER(f.sku_code) = UPPER($${params.length}))`;
    }

    const res = await this.db.query<{
      sku_id: string;
      sku_code: string;
      product_id: string;
      product_name: string;
      category_id: string;
      seasonal_collection_id: string;
      supplier_id: string;
      units_7d: string | number;
      units_14d: string | number;
      units_30d: string | number;
      units_window: string | number;
      sum_sq_window: string | number;
      gmv_vnd: string | number | bigint;
      net_revenue_vnd: string | number | bigint;
      realized_cogs_vnd: string | number | bigint;
      gross_profit_vnd: string | number | bigint;
    }>(
      `WITH sku_daily AS (
         SELECT
           f.sku_id,
           MAX(f.sku_code) AS sku_code,
           (ARRAY_AGG(f.product_id ORDER BY f.product_id))[1] AS product_id,
           MAX(f.product_name) AS product_name,
           MAX(f.category_id) AS category_id,
           MAX(f.seasonal_collection_id) AS seasonal_collection_id,
           MAX(f.supplier_id) AS supplier_id,
           f.report_date,
           COALESCE(SUM(f.net_units_sold), 0)::int AS day_units,
           COALESCE(SUM(f.gmv_vnd), 0)::bigint AS day_gmv_vnd,
           COALESCE(SUM(f.net_revenue_vnd), 0)::bigint AS day_net_revenue_vnd,
           COALESCE(SUM(f.realized_cogs_vnd), 0)::bigint AS day_realized_cogs_vnd,
           COALESCE(SUM(f.gross_profit_vnd), 0)::bigint AS day_gross_profit_vnd
         FROM bi_daily_pnl_facts f
         WHERE f.report_date >= $1::date
           AND f.report_date <= $2::date
           ${skuClause}
         GROUP BY f.sku_id, f.report_date
       )
       SELECT
         sku_id::text AS sku_id,
         MAX(sku_code) AS sku_code,
         (ARRAY_AGG(product_id ORDER BY product_id))[1]::text AS product_id,
         MAX(product_name) AS product_name,
         MAX(category_id) AS category_id,
         MAX(seasonal_collection_id) AS seasonal_collection_id,
         MAX(supplier_id) AS supplier_id,
         COALESCE(SUM(day_units) FILTER (WHERE report_date >= $4::date), 0)::int AS units_7d,
         COALESCE(SUM(day_units) FILTER (WHERE report_date >= $5::date), 0)::int AS units_14d,
         COALESCE(SUM(day_units) FILTER (WHERE report_date >= $6::date), 0)::int AS units_30d,
         COALESCE(SUM(day_units) FILTER (WHERE report_date >= $3::date), 0)::int AS units_window,
         COALESCE(SUM((day_units::numeric * day_units::numeric)) FILTER (WHERE report_date >= $3::date), 0) AS sum_sq_window,
         COALESCE(SUM(day_gmv_vnd) FILTER (WHERE report_date >= $3::date), 0)::bigint AS gmv_vnd,
         COALESCE(SUM(day_net_revenue_vnd) FILTER (WHERE report_date >= $3::date), 0)::bigint AS net_revenue_vnd,
         COALESCE(SUM(day_realized_cogs_vnd) FILTER (WHERE report_date >= $3::date), 0)::bigint AS realized_cogs_vnd,
         COALESCE(SUM(day_gross_profit_vnd) FILTER (WHERE report_date >= $3::date), 0)::bigint AS gross_profit_vnd
       FROM sku_daily
       GROUP BY sku_id
       ORDER BY units_window DESC, net_revenue_vnd DESC`,
      params,
    );

    const items: BiSkuSalesVelocityItem[] = res.rows.map((row) => {
      const unitsWindow = toInt(row.units_window);
      const sumSq = Number(row.sum_sq_window ?? 0);
      const meanDaily = unitsWindow / windowDays;
      const variance = Math.max(0, sumSq / windowDays - meanDaily * meanDaily);
      const sigma = Math.sqrt(variance);
      const netRev = toInt(row.net_revenue_vnd);
      const realizedCogs = toInt(row.realized_cogs_vnd);
      const grossProfit = toInt(row.gross_profit_vnd);

      return {
        skuId: row.sku_id,
        skuCode: row.sku_code,
        productId: row.product_id,
        productName: row.product_name,
        categoryId: unassignToNull(row.category_id),
        seasonalCollectionId: unassignToNull(row.seasonal_collection_id),
        supplierId: unassignToNull(row.supplier_id),
        unitsSold7d: toInt(row.units_7d),
        unitsSold14d: toInt(row.units_14d),
        unitsSold30d: toInt(row.units_30d),
        netUnitsSoldWindow: unitsWindow,
        avgDailySales: roundMetric(meanDaily, 4),
        sigmaDailyDemand: roundMetric(sigma, 4),
        gmvVnd: toInt(row.gmv_vnd),
        netRevenueVnd: netRev,
        realizedCogsVnd: realizedCogs,
        grossProfitVnd: grossProfit,
        grossMarginPct: roundPct(grossProfit, netRev),
      };
    });

    return {
      windowDays,
      dateFrom: fromYmd,
      dateTo: toYmd,
      totalSkus: items.length,
      truncated: false,
      items,
      generatedAt: new Date().toISOString(),
    };
  }
}
