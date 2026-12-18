import {
  HttpStatus,
  Inject,
  Injectable,
  Optional,
  type OnApplicationShutdown,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import {
  BiAgingColumnKey,
  BiStrBandKey,
  classifyGmroiBand,
  ErrorCode,
  PartnerForecastCalendarResponseSchema,
  type BiAgingBuckets,
  type BiGmroiBand,
  type BiInventoryHealthResponseDto,
  type BiSkuInventoryHealthItemDto,
  type BiStrAgingHeatmapCell,
  type BiSupplierProfitabilityItemDto,
  type BiSupplierProfitabilityResponseDto,
  type NhapAiV2SupplierOption,
  type PartnerForecastCalendarItem,
  type PartnerForecastCalendarResponse,
  type SupplierSlaTier,
} from '@atelier/contracts';
import { createLogger } from '@atelier/observability';
import { ApiDomainException } from '../common/api-exception';
import { INVENTORY_CONFIG_TOKEN, SERVICE_NAME, type InventoryConfig } from '../config/env';
import { InventoryDatabaseService } from '../infra/database.service';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const Z_SCORE_95 = 1.65;

const AGING_COLUMNS: readonly BiAgingColumnKey[] = [
  BiAgingColumnKey.D0_30,
  BiAgingColumnKey.D31_60,
  BiAgingColumnKey.D61_90,
  BiAgingColumnKey.D90_PLUS,
];
const STR_BANDS: readonly BiStrBandKey[] = [
  BiStrBandKey.LOW_LT_30,
  BiStrBandKey.MID_30_70,
  BiStrBandKey.HIGH_GT_70,
];

export interface ExternalSkuSalesVelocityInput {
  skuId: string;
  warehouseCode?: string | null;
  unitsSold7d?: number;
  unitsSold14d?: number;
  unitsSold30d?: number;
  netUnitsSoldWindow?: number;
  avgDailySales?: number;
  sigmaDailyDemand?: number;
  netRevenueVnd?: number;
  realizedCogsVnd?: number;
  grossProfitVnd?: number;
}

export interface BiSkuInventoryHealthItemExtended extends BiSkuInventoryHealthItemDto {
  warehouseId: string;
  preferredSupplierId: string | null;
  reservedQty: number;
  committedQty: number;
  damagedQty: number;
  endingOnHandQty: number;
  lastGrnUnitCostVnd: number | null;
  endingInventoryValueVnd: number;
  unitsSold7d: number;
  unitsSold14d: number;
  netUnitsSold30d: number;
  netRevenue30dVnd: number;
  realizedCogs30dVnd: number;
  grossProfit30dVnd: number;
  strBand: BiStrBandKey;
  dominantAgingBucket: BiAgingColumnKey;
  refreshedAt: string;
}

export interface BiInventoryHealthResponse extends BiInventoryHealthResponseDto {
  items: BiSkuInventoryHealthItemExtended[];
  truncated: false;
  mvRefreshMode: 'CONCURRENTLY' | 'STANDARD';
}

export interface BiSupplierProfitabilityItemExtended extends BiSupplierProfitabilityItemDto {
  poCount: number;
  grnCount: number;
  rtvCount: number;
  totalReceivedQty: number;
  totalRejectedDefectQty: number;
  debitNoteTotalVnd: number;
  slaOtifPct: number;
  apTotalPayableVnd: number;
  apPaidVnd: number;
  endingInventoryValueVnd: number;
  refreshedAt: string;
}

export interface BiSupplierProfitabilityResponse extends BiSupplierProfitabilityResponseDto {
  totalPoValueVnd: number;
  totalGrnValueVnd: number;
  totalLandedCostVnd: number;
  totalApBalanceDueVnd: number;
  totalNetRevenueVnd: number;
  totalGrossProfitVnd: number;
  items: BiSupplierProfitabilityItemExtended[];
  truncated: false;
  mvRefreshMode: 'CONCURRENTLY' | 'STANDARD';
}

export interface NhapAiSkuInputItem {
  skuId: string;
  skuCode: string;
  productId: string;
  productName?: string;
  sizeCode?: string;
  warehouseId: string;
  warehouseCode: string;
  availableQty: number;
  reservedQty: number;
  committedQty: number;
  inTransitQty: number;
  openPoQty: number;
  endingOnHandQty: number;
  weightedAvgCostVnd: number;
  lastGrnUnitCostVnd: number | null;
  strPct: number;
  inventoryTurnover: number;
  doiDays: number | null;
  agingQty: BiAgingBuckets;
  agingValue: BiAgingBuckets;
  gmroi: number;
  gmroiBand: BiGmroiBand;
  capitalPriority: boolean;
  ropUnits: number;
  avgDailySales: number;
  sigmaDailyDemand: number;
  leadTimeDays: number;
  zScore: number;
  belowRop: boolean;
  deadStockClearanceCandidate: boolean;
  preferredSupplierId: string | null;
  preferredSupplierCode: string | null;
  preferredSupplierName: string | null;
  preferredSupplierSlaTier: SupplierSlaTier | null;
  preferredSupplierOtifPct: number | null;
  preferredSupplierMoq: number | null;
  preferredSupplierLeadTimeDays: number | null;
  preferredSupplierBaseUnitCostVnd: number | null;
  apBalanceDueVnd: number;
  suppliers: NhapAiV2SupplierOption[];
}

export interface NhapAiInputsResponse {
  totalItems: number;
  belowRopItems: number;
  deadStockItems: number;
  items: NhapAiSkuInputItem[];
  truncated: false;
  generatedAt: string;
}

export interface BiInventoryRefreshResult {
  skuHealthRowsWritten: number;
  supplierRowsWritten: number;
  skuMvRefreshMode: 'CONCURRENTLY' | 'STANDARD';
  supplierMvRefreshMode: 'CONCURRENTLY' | 'STANDARD';
  salesVelocitySource: 'OVERRIDE' | 'ORDER_RMA_HTTP' | 'INVENTORY_LEDGER_FALLBACK';
  durationMs: number;
  refreshedAt: string;
}

function toInt(value: string | number | bigint | null | undefined): number {
  if (typeof value === 'bigint') return Number(value);
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? Math.round(n) : 0;
}

function toNum(value: string | number | bigint | null | undefined): number {
  if (typeof value === 'bigint') return Number(value);
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function toIsoString(value: Date | string | null | undefined): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString();
  }
  return new Date().toISOString();
}

function extractSizeFromSkuCode(skuCode: string | null | undefined): string | undefined {
  if (!skuCode) return undefined;
  const parts = skuCode.trim().toUpperCase().split('-');
  const last = parts[parts.length - 1];
  if (last && /^(XXS|XS|S|M|L|XL|XXL|2XL|3XL|OS|FS|FREE|FREESIZE)$/.test(last)) {
    return last;
  }
  return undefined;
}

function normalizeSlaTier(raw: string | null | undefined): SupplierSlaTier {
  const upper = (raw ?? 'B').trim().toUpperCase();
  if (upper === 'A' || upper === 'B' || upper === 'C' || upper === 'D') {
    return upper;
  }
  return 'B';
}

function normalizeAgingColumn(raw: string | null | undefined): BiAgingColumnKey {
  if (
    raw === BiAgingColumnKey.D0_30 ||
    raw === BiAgingColumnKey.D31_60 ||
    raw === BiAgingColumnKey.D61_90 ||
    raw === BiAgingColumnKey.D90_PLUS
  ) {
    return raw;
  }
  return BiAgingColumnKey.D0_30;
}

function normalizeStrBand(raw: string | null | undefined): BiStrBandKey {
  if (
    raw === BiStrBandKey.LOW_LT_30 ||
    raw === BiStrBandKey.MID_30_70 ||
    raw === BiStrBandKey.HIGH_GT_70
  ) {
    return raw;
  }
  return BiStrBandKey.LOW_LT_30;
}

function makeAgingBuckets(
  d0: number,
  d31: number,
  d61: number,
  d90: number,
): BiAgingBuckets {
  const days0To30 = Math.max(0, Math.round(d0));
  const days31To60 = Math.max(0, Math.round(d31));
  const days61To90 = Math.max(0, Math.round(d61));
  const days90Plus = Math.max(0, Math.round(d90));
  return {
    days0To30,
    days31To60,
    days61To90,
    days90Plus,
    total: days0To30 + days31To60 + days61To90 + days90Plus,
  };
}

@Injectable()
export class BiInventoryHealthService
  implements OnModuleInit, OnApplicationShutdown, OnModuleDestroy
{
  private readonly logger = createLogger(`${SERVICE_NAME}:bi-inventory`);
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private bootTimer: ReturnType<typeof setTimeout> | null = null;
  private refreshInFlight = false;
  private lastSkuMvMode: 'CONCURRENTLY' | 'STANDARD' = 'CONCURRENTLY';
  private lastSupplierMvMode: 'CONCURRENTLY' | 'STANDARD' = 'CONCURRENTLY';
  private lastRefreshedAt: string | null = null;

  constructor(
    private readonly db: InventoryDatabaseService,
    @Optional()
    @Inject(INVENTORY_CONFIG_TOKEN)
    private readonly config?: InventoryConfig,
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
    }, 3_000);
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

  private async runPeriodicRefreshSafe(): Promise<void> {
    if (this.refreshInFlight || !this.db.isReady()) {
      return;
    }
    this.refreshInFlight = true;
    try {
      await this.refreshBiInventoryFacts();
    } catch (error: unknown) {
      this.logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'Periodic BI inventory health refresh warning (non-fatal)',
      );
    } finally {
      this.refreshInFlight = false;
    }
  }

  private async fetchOrderRmaSalesVelocity(
    windowDays: number,
  ): Promise<ExternalSkuSalesVelocityInput[] | null> {
    const baseUrl = this.config?.orderRmaServiceUrl?.trim();
    if (!baseUrl) {
      return null;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    try {
      const response = await fetch(
        `${baseUrl.replace(/\/+$/, '')}/v1/internal/bi/sku-sales-velocity?windowDays=${windowDays}`,
        {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            'x-internal-secret': this.config?.internalServiceSecret ?? '',
          },
          signal: controller.signal,
        },
      );
      if (!response.ok) {
        return null;
      }
      const payload = (await response.json()) as {
        data?: { items?: ExternalSkuSalesVelocityInput[] };
        items?: ExternalSkuSalesVelocityInput[];
      };
      const items = payload.data?.items ?? payload.items;
      return Array.isArray(items) ? items : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private async refreshMaterializedViewWithFallback(
    viewName: 'mv_bi_sku_inventory_health' | 'mv_bi_supplier_profitability',
  ): Promise<'CONCURRENTLY' | 'STANDARD'> {
    try {
      await this.db.query(`REFRESH MATERIALIZED VIEW CONCURRENTLY ${viewName}`);
      return 'CONCURRENTLY';
    } catch {
      await this.db.query(`REFRESH MATERIALIZED VIEW ${viewName}`);
      return 'STANDARD';
    }
  }

  async refreshBiInventoryFacts(opts?: {
    windowDays?: number;
    asOfIso?: string;
    salesVelocityOverride?: ExternalSkuSalesVelocityInput[];
  }): Promise<BiInventoryRefreshResult> {
    const startMs = Date.now();
    const windowDays =
      opts?.windowDays && Number.isFinite(opts.windowDays) && opts.windowDays >= 1
        ? Math.round(opts.windowDays)
        : 30;
    const asOfIso = opts?.asOfIso ?? new Date().toISOString();

    let salesVelocitySource: 'OVERRIDE' | 'ORDER_RMA_HTTP' | 'INVENTORY_LEDGER_FALLBACK';
    let velocityList: ExternalSkuSalesVelocityInput[];

    if (opts?.salesVelocityOverride) {
      salesVelocitySource = 'OVERRIDE';
      velocityList = opts.salesVelocityOverride;
    } else {
      const fromOrderRma = await this.fetchOrderRmaSalesVelocity(windowDays);
      if (fromOrderRma && fromOrderRma.length > 0) {
        salesVelocitySource = 'ORDER_RMA_HTTP';
        velocityList = fromOrderRma;
      } else {
        salesVelocitySource = 'INVENTORY_LEDGER_FALLBACK';
        velocityList = [];
      }
    }

    const sanitizedVelocity = velocityList
      .filter((v) => v && typeof v.skuId === 'string' && UUID_REGEX.test(v.skuId))
      .map((v) => {
        const net30 = Math.max(
          0,
          Math.round(Number(v.netUnitsSoldWindow ?? v.unitsSold30d ?? 0)),
        );
        const avgDaily =
          v.avgDailySales !== undefined && Number.isFinite(Number(v.avgDailySales))
            ? Math.max(0, Number(v.avgDailySales))
            : net30 / windowDays;
        return {
          sku_id: v.skuId,
          warehouse_code: v.warehouseCode?.trim() || null,
          units_sold_7d: Math.max(0, Math.round(Number(v.unitsSold7d ?? 0))),
          units_sold_14d: Math.max(0, Math.round(Number(v.unitsSold14d ?? 0))),
          net_units_sold_30d: net30,
          avg_daily_sales: avgDaily,
          sigma_daily_demand: Math.max(0, Number(v.sigmaDailyDemand ?? 0)),
          net_revenue_30d_vnd: Math.round(Number(v.netRevenueVnd ?? 0)),
          realized_cogs_30d_vnd: Math.max(0, Math.round(Number(v.realizedCogsVnd ?? 0))),
          gross_profit_30d_vnd: Math.round(Number(v.grossProfitVnd ?? 0)),
        };
      });

    const useExternalVelocity = salesVelocitySource !== 'INVENTORY_LEDGER_FALLBACK';

    const { skuHealthRowsWritten, supplierRowsWritten } = await this.db.transaction(async (tx) => {
      await tx.query('DELETE FROM bi_sku_inventory_health_facts');

      const skuInsertRes = await tx.query<{ inserted_rows: string | number }>(
        `WITH ext_vel_raw AS (
           SELECT *
           FROM jsonb_to_recordset($1::jsonb) AS x(
             sku_id UUID,
             warehouse_code VARCHAR(64),
             units_sold_7d INTEGER,
             units_sold_14d INTEGER,
             net_units_sold_30d INTEGER,
             avg_daily_sales NUMERIC(12,4),
             sigma_daily_demand NUMERIC(12,4),
             net_revenue_30d_vnd BIGINT,
             realized_cogs_30d_vnd BIGINT,
             gross_profit_30d_vnd BIGINT
           )
         ),
         latest_sla AS (
           SELECT DISTINCT ON (supplier_id)
             supplier_id,
             on_time_in_full_pct,
             avg_lead_time_days,
             computed_tier
           FROM supplier_sla_snapshots
           ORDER BY supplier_id, period_ym DESC, computed_at DESC
         ),
         preferred_supplier AS (
           SELECT DISTINCT ON (ssc.sku_id)
             ssc.sku_id,
             ssc.supplier_id,
             COALESCE(NULLIF(ls.avg_lead_time_days, 0), ssc.lead_time_days::numeric, s.lead_time_days::numeric, 7)::numeric(8,2) AS effective_lead_time_days
           FROM supplier_sku_catalog ssc
           JOIN suppliers s ON s.id = ssc.supplier_id
           LEFT JOIN latest_sla ls ON ls.supplier_id = ssc.supplier_id
           WHERE ssc.is_active = TRUE
           ORDER BY
             ssc.sku_id,
             ssc.is_preferred DESC,
             CASE COALESCE(ls.computed_tier, s.sla_tier, 'B')
               WHEN 'A' THEN 1 WHEN 'B' THEN 2 WHEN 'C' THEN 3 ELSE 4
             END ASC,
             COALESCE(ls.on_time_in_full_pct, s.otif_target_pct, 95) DESC,
             COALESCE(NULLIF(ls.avg_lead_time_days, 0), ssc.lead_time_days::numeric, s.lead_time_days::numeric, 7) ASC,
             ssc.base_unit_cost_vnd ASC
         ),
         lot_supplier_fallback AS (
           SELECT DISTINCT ON (l.sku_id, l.warehouse_id)
             l.sku_id,
             l.warehouse_id,
             l.supplier_id,
             COALESCE(NULLIF(ls.avg_lead_time_days, 0), s.lead_time_days::numeric, 7)::numeric(8,2) AS effective_lead_time_days
           FROM inventory_cost_lots l
           JOIN suppliers s ON s.id = l.supplier_id
           LEFT JOIN latest_sla ls ON ls.supplier_id = l.supplier_id
           WHERE l.supplier_id IS NOT NULL
           ORDER BY l.sku_id, l.warehouse_id, l.received_at DESC
         ),
         open_pos AS (
           SELECT
             poi.sku_id,
             po.warehouse_id,
             COALESCE(SUM(GREATEST(0, poi.ordered_qty - poi.received_qty)), 0)::int AS open_po_qty
           FROM purchase_order_items poi
           JOIN purchase_orders po ON po.id = poi.po_id
           WHERE po.status NOT IN ('HOAN_TAT', 'AP_APPROVED', 'CANCELLED', 'SUPPLIER_REJECTED')
           GROUP BY poi.sku_id, po.warehouse_id
         ),
         aging_agg AS (
           SELECT
             l.sku_id,
             l.warehouse_id,
             COALESCE(SUM(l.remaining_qty) FILTER (WHERE (EXTRACT(EPOCH FROM ($2::timestamptz - l.received_at)) / 86400.0) <= 30), 0)::int AS aging_qty_0_30,
             COALESCE(SUM(l.remaining_qty::bigint * l.landed_unit_cost_vnd) FILTER (WHERE (EXTRACT(EPOCH FROM ($2::timestamptz - l.received_at)) / 86400.0) <= 30), 0)::bigint AS aging_value_0_30_vnd,
             COALESCE(SUM(l.remaining_qty) FILTER (WHERE (EXTRACT(EPOCH FROM ($2::timestamptz - l.received_at)) / 86400.0) > 30 AND (EXTRACT(EPOCH FROM ($2::timestamptz - l.received_at)) / 86400.0) <= 60), 0)::int AS aging_qty_31_60,
             COALESCE(SUM(l.remaining_qty::bigint * l.landed_unit_cost_vnd) FILTER (WHERE (EXTRACT(EPOCH FROM ($2::timestamptz - l.received_at)) / 86400.0) > 30 AND (EXTRACT(EPOCH FROM ($2::timestamptz - l.received_at)) / 86400.0) <= 60), 0)::bigint AS aging_value_31_60_vnd,
             COALESCE(SUM(l.remaining_qty) FILTER (WHERE (EXTRACT(EPOCH FROM ($2::timestamptz - l.received_at)) / 86400.0) > 60 AND (EXTRACT(EPOCH FROM ($2::timestamptz - l.received_at)) / 86400.0) <= 90), 0)::int AS aging_qty_61_90,
             COALESCE(SUM(l.remaining_qty::bigint * l.landed_unit_cost_vnd) FILTER (WHERE (EXTRACT(EPOCH FROM ($2::timestamptz - l.received_at)) / 86400.0) > 60 AND (EXTRACT(EPOCH FROM ($2::timestamptz - l.received_at)) / 86400.0) <= 90), 0)::bigint AS aging_value_61_90_vnd,
             COALESCE(SUM(l.remaining_qty) FILTER (WHERE (EXTRACT(EPOCH FROM ($2::timestamptz - l.received_at)) / 86400.0) > 90), 0)::int AS aging_qty_90_plus,
             COALESCE(SUM(l.remaining_qty::bigint * l.landed_unit_cost_vnd) FILTER (WHERE (EXTRACT(EPOCH FROM ($2::timestamptz - l.received_at)) / 86400.0) > 90), 0)::bigint AS aging_value_90_plus_vnd
           FROM inventory_cost_lots l
           WHERE l.remaining_qty > 0
           GROUP BY l.sku_id, l.warehouse_id
         ),
         ledger_period_delta AS (
           SELECT
             il.sku_id,
             il.warehouse_id,
             COALESCE(SUM(
               CASE
                 WHEN il.reason IN ('GRN_INBOUND', 'RMA_RESTOCK', 'TRANSFER_IN') THEN ABS(il.total_value_vnd)
                 WHEN il.reason IN ('OUTBOUND_SHIP', 'OUTBOUND_RTV', 'SHRINKAGE_WRITE_OFF', 'TRANSFER_OUT') THEN -ABS(il.total_value_vnd)
                 WHEN il.reason = 'ADJUSTMENT' THEN il.total_value_vnd
                 ELSE 0
               END
             ), 0)::bigint AS net_value_delta_vnd
           FROM inventory_ledger il
           WHERE il.created_at >= ($2::timestamptz - ($3::int * INTERVAL '1 day'))
             AND il.created_at <= $2::timestamptz
             AND il.reason <> 'INITIAL_SEED'
           GROUP BY il.sku_id, il.warehouse_id
         ),
         ledger_fallback_daily AS (
           SELECT
             il.sku_id,
             il.warehouse_id,
             (il.created_at AT TIME ZONE 'UTC')::date AS day_date,
             GREATEST(
               0,
               COALESCE(SUM(CASE WHEN il.reason = 'OUTBOUND_SHIP' THEN ABS(COALESCE(il.delta_committed, 0)) + ABS(COALESCE(il.delta_available, 0)) ELSE 0 END), 0)
               - COALESCE(SUM(CASE WHEN il.reason = 'RMA_RESTOCK' THEN GREATEST(0, COALESCE(il.delta_available, 0)) ELSE 0 END), 0)
             )::int AS day_net_units,
             GREATEST(
               0::bigint,
               COALESCE(SUM(CASE WHEN il.reason = 'OUTBOUND_SHIP' THEN ABS(il.total_value_vnd) ELSE 0 END), 0)
               - COALESCE(SUM(CASE WHEN il.reason = 'RMA_RESTOCK' THEN ABS(il.total_value_vnd) ELSE 0 END), 0)
             )::bigint AS day_realized_cogs_vnd
           FROM inventory_ledger il
           WHERE il.created_at >= ($2::timestamptz - (GREATEST(30, $3::int) * INTERVAL '1 day'))
             AND il.created_at <= $2::timestamptz
             AND il.reason IN ('OUTBOUND_SHIP', 'RMA_RESTOCK')
           GROUP BY il.sku_id, il.warehouse_id, (il.created_at AT TIME ZONE 'UTC')::date
         ),
         ledger_fallback_vel AS (
           SELECT
             sku_id,
             warehouse_id,
             COALESCE(SUM(day_net_units) FILTER (WHERE day_date >= (($2::timestamptz AT TIME ZONE 'UTC')::date - 6)), 0)::int AS units_sold_7d,
             COALESCE(SUM(day_net_units) FILTER (WHERE day_date >= (($2::timestamptz AT TIME ZONE 'UTC')::date - 13)), 0)::int AS units_sold_14d,
             COALESCE(SUM(day_net_units) FILTER (WHERE day_date >= (($2::timestamptz AT TIME ZONE 'UTC')::date - ($3::int - 1))), 0)::int AS net_units_sold_30d,
             COALESCE(SUM((day_net_units::numeric * day_net_units::numeric)) FILTER (WHERE day_date >= (($2::timestamptz AT TIME ZONE 'UTC')::date - ($3::int - 1))), 0) AS sum_sq_units,
             COALESCE(SUM(day_realized_cogs_vnd) FILTER (WHERE day_date >= (($2::timestamptz AT TIME ZONE 'UTC')::date - ($3::int - 1))), 0)::bigint AS realized_cogs_30d_vnd
           FROM ledger_fallback_daily
           GROUP BY sku_id, warehouse_id
         ),
         stock_base AS (
           SELECT
             sl.sku_id,
             sl.warehouse_id,
             w.code AS warehouse_code,
             COALESCE(NULLIF(BTRIM(sl.sku_code), ''), LEFT(sl.sku_id::text, 12)) AS sku_code,
             sl.product_id,
             sl.available_qty,
             sl.reserved_qty,
             sl.committed_qty,
             sl.in_transit_qty,
             sl.damaged_qty,
             CASE
               WHEN COALESCE(sv.on_hand_qty, 0) > 0 THEN sv.on_hand_qty
               ELSE (sl.available_qty + sl.reserved_qty + sl.committed_qty)
             END::int AS ending_on_hand_qty,
             COALESCE(sv.weighted_avg_cost_vnd, 0)::bigint AS weighted_avg_cost_vnd,
             sv.last_grn_unit_cost_vnd,
             CASE
               WHEN COALESCE(sv.total_inventory_value_vnd, 0) > 0 THEN sv.total_inventory_value_vnd
               ELSE ((sl.available_qty + sl.reserved_qty + sl.committed_qty)::bigint * COALESCE(sv.weighted_avg_cost_vnd, 0))
             END::bigint AS ending_inventory_value_vnd,
             COALESCE(op.open_po_qty, 0)::int AS open_po_qty,
             COALESCE(ps.supplier_id, lsf.supplier_id) AS preferred_supplier_id,
             COALESCE(ps.effective_lead_time_days, lsf.effective_lead_time_days, 7)::numeric(8,2) AS lead_time_days,
             COALESCE(ag.aging_qty_0_30, 0)::int AS aging_qty_0_30,
             COALESCE(ag.aging_value_0_30_vnd, 0)::bigint AS aging_value_0_30_vnd,
             COALESCE(ag.aging_qty_31_60, 0)::int AS aging_qty_31_60,
             COALESCE(ag.aging_value_31_60_vnd, 0)::bigint AS aging_value_31_60_vnd,
             COALESCE(ag.aging_qty_61_90, 0)::int AS aging_qty_61_90,
             COALESCE(ag.aging_value_61_90_vnd, 0)::bigint AS aging_value_61_90_vnd,
             COALESCE(ag.aging_qty_90_plus, 0)::int AS aging_qty_90_plus,
             COALESCE(ag.aging_value_90_plus_vnd, 0)::bigint AS aging_value_90_plus_vnd,
             COALESCE(lpd.net_value_delta_vnd, 0)::bigint AS net_value_delta_vnd,
             ROW_NUMBER() OVER (PARTITION BY sl.sku_id ORDER BY w.priority ASC, w.code ASC) AS wh_rn,
             SUM(
               CASE
                 WHEN COALESCE(sv.on_hand_qty, 0) > 0 THEN sv.on_hand_qty
                 ELSE (sl.available_qty + sl.reserved_qty + sl.committed_qty)
               END
             ) OVER (PARTITION BY sl.sku_id)::numeric AS sku_total_on_hand
           FROM stock_levels sl
           JOIN warehouses w ON w.id = sl.warehouse_id
           LEFT JOIN sku_valuations sv ON sv.sku_id = sl.sku_id AND sv.warehouse_id = sl.warehouse_id
           LEFT JOIN open_pos op ON op.sku_id = sl.sku_id AND op.warehouse_id = sl.warehouse_id
           LEFT JOIN preferred_supplier ps ON ps.sku_id = sl.sku_id
           LEFT JOIN lot_supplier_fallback lsf ON lsf.sku_id = sl.sku_id AND lsf.warehouse_id = sl.warehouse_id
           LEFT JOIN aging_agg ag ON ag.sku_id = sl.sku_id AND ag.warehouse_id = sl.warehouse_id
           LEFT JOIN ledger_period_delta lpd ON lpd.sku_id = sl.sku_id AND lpd.warehouse_id = sl.warehouse_id
         ),
         enriched AS (
           SELECT
             sb.*,
             CASE
               WHEN sb.net_value_delta_vnd = 0 THEN sb.ending_inventory_value_vnd
               ELSE ROUND((GREATEST(0::bigint, sb.ending_inventory_value_vnd - sb.net_value_delta_vnd) + sb.ending_inventory_value_vnd)::numeric / 2.0)::bigint
             END AS avg_inventory_value_vnd,
             COALESCE(
               ev_wh.units_sold_7d,
               CASE WHEN $4::boolean THEN ROUND(COALESCE(ev_sku.units_sold_7d, 0)::numeric * CASE WHEN sb.sku_total_on_hand > 0 THEN (sb.ending_on_hand_qty::numeric / sb.sku_total_on_hand) WHEN sb.wh_rn = 1 THEN 1.0 ELSE 0.0 END)::int
                    ELSE COALESCE(lfv.units_sold_7d, 0) END
             )::int AS units_sold_7d,
             COALESCE(
               ev_wh.units_sold_14d,
               CASE WHEN $4::boolean THEN ROUND(COALESCE(ev_sku.units_sold_14d, 0)::numeric * CASE WHEN sb.sku_total_on_hand > 0 THEN (sb.ending_on_hand_qty::numeric / sb.sku_total_on_hand) WHEN sb.wh_rn = 1 THEN 1.0 ELSE 0.0 END)::int
                    ELSE COALESCE(lfv.units_sold_14d, 0) END
             )::int AS units_sold_14d,
             COALESCE(
               ev_wh.net_units_sold_30d,
               CASE WHEN $4::boolean THEN ROUND(COALESCE(ev_sku.net_units_sold_30d, 0)::numeric * CASE WHEN sb.sku_total_on_hand > 0 THEN (sb.ending_on_hand_qty::numeric / sb.sku_total_on_hand) WHEN sb.wh_rn = 1 THEN 1.0 ELSE 0.0 END)::int
                    ELSE COALESCE(lfv.net_units_sold_30d, 0) END
             )::int AS net_units_sold_30d,
             COALESCE(
               ev_wh.avg_daily_sales,
               CASE WHEN $4::boolean THEN ROUND(COALESCE(ev_sku.avg_daily_sales, 0)::numeric * CASE WHEN sb.sku_total_on_hand > 0 THEN (sb.ending_on_hand_qty::numeric / sb.sku_total_on_hand) WHEN sb.wh_rn = 1 THEN 1.0 ELSE 0.0 END, 4)
                    ELSE ROUND(COALESCE(lfv.net_units_sold_30d, 0)::numeric / GREATEST(1, $3::int)::numeric, 4) END
             )::numeric(12,4) AS avg_daily_sales,
             COALESCE(
               ev_wh.sigma_daily_demand,
               CASE WHEN $4::boolean THEN ROUND(COALESCE(ev_sku.sigma_daily_demand, 0)::numeric * CASE WHEN sb.sku_total_on_hand > 0 THEN (sb.ending_on_hand_qty::numeric / sb.sku_total_on_hand) WHEN sb.wh_rn = 1 THEN 1.0 ELSE 0.0 END, 4)
                    ELSE ROUND(
                      SQRT(
                        GREATEST(
                          0::numeric,
                          (COALESCE(lfv.sum_sq_units, 0)::numeric / GREATEST(1, $3::int)::numeric)
                          - POWER(COALESCE(lfv.net_units_sold_30d, 0)::numeric / GREATEST(1, $3::int)::numeric, 2)
                        )
                      ),
                      4
                    ) END
             )::numeric(12,4) AS sigma_daily_demand,
             COALESCE(
               ev_wh.net_revenue_30d_vnd,
               CASE WHEN $4::boolean THEN ROUND(COALESCE(ev_sku.net_revenue_30d_vnd, 0)::numeric * CASE WHEN sb.sku_total_on_hand > 0 THEN (sb.ending_on_hand_qty::numeric / sb.sku_total_on_hand) WHEN sb.wh_rn = 1 THEN 1.0 ELSE 0.0 END)::bigint
                    ELSE 0::bigint END
             )::bigint AS net_revenue_30d_vnd,
             COALESCE(
               ev_wh.realized_cogs_30d_vnd,
               CASE WHEN $4::boolean THEN ROUND(COALESCE(ev_sku.realized_cogs_30d_vnd, 0)::numeric * CASE WHEN sb.sku_total_on_hand > 0 THEN (sb.ending_on_hand_qty::numeric / sb.sku_total_on_hand) WHEN sb.wh_rn = 1 THEN 1.0 ELSE 0.0 END)::bigint
                    ELSE COALESCE(lfv.realized_cogs_30d_vnd, 0)::bigint END
             )::bigint AS realized_cogs_30d_vnd,
             COALESCE(
               ev_wh.gross_profit_30d_vnd,
               CASE WHEN $4::boolean THEN ROUND(COALESCE(ev_sku.gross_profit_30d_vnd, 0)::numeric * CASE WHEN sb.sku_total_on_hand > 0 THEN (sb.ending_on_hand_qty::numeric / sb.sku_total_on_hand) WHEN sb.wh_rn = 1 THEN 1.0 ELSE 0.0 END)::bigint
                    ELSE 0::bigint END
             )::bigint AS gross_profit_30d_vnd
           FROM stock_base sb
           LEFT JOIN ext_vel_raw ev_wh
             ON ev_wh.sku_id = sb.sku_id
            AND ev_wh.warehouse_code IS NOT NULL
            AND ev_wh.warehouse_code = sb.warehouse_code
           LEFT JOIN ext_vel_raw ev_sku
             ON ev_sku.sku_id = sb.sku_id
            AND ev_sku.warehouse_code IS NULL
           LEFT JOIN ledger_fallback_vel lfv
             ON lfv.sku_id = sb.sku_id
            AND lfv.warehouse_id = sb.warehouse_id
         ),
         computed AS (
           SELECT
             e.*,
             ROUND(e.realized_cogs_30d_vnd::numeric * 365.0 / GREATEST(1, $3::int)::numeric)::bigint AS annualized_cogs_vnd,
             COALESCE(
               ROUND((e.net_units_sold_30d::numeric / NULLIF((e.net_units_sold_30d + e.ending_on_hand_qty)::numeric, 0)) * 100.0, 2),
               0
             )::numeric(8,2) AS str_pct,
             COALESCE(
               ROUND(
                 ROUND(e.realized_cogs_30d_vnd::numeric * 365.0 / GREATEST(1, $3::int)::numeric)
                 / NULLIF(e.avg_inventory_value_vnd::numeric, 0),
                 2
               ),
               0
             )::numeric(10,2) AS inventory_turnover,
             CASE
               WHEN e.avg_daily_sales > 0
                 THEN ROUND(e.ending_on_hand_qty::numeric / e.avg_daily_sales::numeric, 2)
               ELSE NULL
             END::numeric(10,2) AS doi_days,
             COALESCE(
               ROUND(e.gross_profit_30d_vnd::numeric / NULLIF(e.avg_inventory_value_vnd::numeric, 0), 2),
               0
             )::numeric(10,2) AS gmroi,
             ROUND(
               e.avg_daily_sales::numeric * e.lead_time_days::numeric
               + ${Z_SCORE_95}::numeric * e.sigma_daily_demand::numeric * SQRT(GREATEST(0::numeric, e.lead_time_days::numeric))
             )::int AS rop_units,
             CASE
               WHEN e.aging_qty_90_plus >= GREATEST(e.aging_qty_61_90, e.aging_qty_31_60, e.aging_qty_0_30) AND e.aging_qty_90_plus > 0 THEN '90_PLUS'
               WHEN e.aging_qty_61_90 >= GREATEST(e.aging_qty_31_60, e.aging_qty_0_30) AND e.aging_qty_61_90 > 0 THEN '61_90'
               WHEN e.aging_qty_31_60 >= e.aging_qty_0_30 AND e.aging_qty_31_60 > 0 THEN '31_60'
               ELSE '0_30'
             END AS dominant_aging_bucket
           FROM enriched e
         ),
         inserted AS (
           INSERT INTO bi_sku_inventory_health_facts (
             sku_id,
             warehouse_code,
             warehouse_id,
             sku_code,
             product_id,
             preferred_supplier_id,
             available_qty,
             reserved_qty,
             committed_qty,
             in_transit_qty,
             damaged_qty,
             ending_on_hand_qty,
             open_po_qty,
             weighted_avg_cost_vnd,
             last_grn_unit_cost_vnd,
             ending_inventory_value_vnd,
             avg_inventory_value_vnd,
             units_sold_7d,
             units_sold_14d,
             net_units_sold_30d,
             avg_daily_sales,
             sigma_daily_demand,
             lead_time_days,
             z_score,
             net_revenue_30d_vnd,
             realized_cogs_30d_vnd,
             annualized_cogs_vnd,
             gross_profit_30d_vnd,
             str_pct,
             str_band,
             inventory_turnover,
             doi_days,
             aging_qty_0_30,
             aging_value_0_30_vnd,
             aging_qty_31_60,
             aging_value_31_60_vnd,
             aging_qty_61_90,
             aging_value_61_90_vnd,
             aging_qty_90_plus,
             aging_value_90_plus_vnd,
             dominant_aging_bucket,
             gmroi,
             gmroi_band,
             capital_priority,
             rop_units,
             below_rop,
             dead_stock_clearance_candidate,
             refreshed_at
           )
           SELECT
             c.sku_id,
             c.warehouse_code,
             c.warehouse_id,
             c.sku_code,
             c.product_id,
             c.preferred_supplier_id,
             c.available_qty,
             c.reserved_qty,
             c.committed_qty,
             c.in_transit_qty,
             c.damaged_qty,
             c.ending_on_hand_qty,
             c.open_po_qty,
             c.weighted_avg_cost_vnd,
             c.last_grn_unit_cost_vnd,
             c.ending_inventory_value_vnd,
             c.avg_inventory_value_vnd,
             c.units_sold_7d,
             c.units_sold_14d,
             c.net_units_sold_30d,
             c.avg_daily_sales,
             c.sigma_daily_demand,
             c.lead_time_days,
             ${Z_SCORE_95}::numeric(4,2),
             c.net_revenue_30d_vnd,
             c.realized_cogs_30d_vnd,
             c.annualized_cogs_vnd,
             c.gross_profit_30d_vnd,
             c.str_pct,
             CASE
               WHEN c.str_pct < 30 THEN 'LOW_LT_30'
               WHEN c.str_pct <= 70 THEN 'MID_30_70'
               ELSE 'HIGH_GT_70'
             END AS str_band,
             c.inventory_turnover,
             c.doi_days,
             c.aging_qty_0_30,
             c.aging_value_0_30_vnd,
             c.aging_qty_31_60,
             c.aging_value_31_60_vnd,
             c.aging_qty_61_90,
             c.aging_value_61_90_vnd,
             c.aging_qty_90_plus,
             c.aging_value_90_plus_vnd,
             c.dominant_aging_bucket,
             c.gmroi,
             CASE
               WHEN c.gmroi >= 3.0 THEN 'EXCELLENT'
               WHEN c.gmroi >= 2.0 THEN 'HEALTHY'
               WHEN c.gmroi >= 1.0 THEN 'WATCH'
               ELSE 'LOW'
             END AS gmroi_band,
             (c.gmroi >= 2.5) AS capital_priority,
             c.rop_units,
             (c.available_qty <= c.rop_units) AS below_rop,
             ((c.aging_qty_61_90 + c.aging_qty_90_plus) > 0 AND c.str_pct < 30) AS dead_stock_clearance_candidate,
             NOW()
           FROM computed c
           RETURNING 1
         )
         SELECT COUNT(*)::int AS inserted_rows FROM inserted`,
        [JSON.stringify(sanitizedVelocity), asOfIso, windowDays, useExternalVelocity],
      );

      await tx.query('DELETE FROM bi_supplier_profitability_facts');

      const supplierInsertRes = await tx.query<{ inserted_rows: string | number }>(
        `WITH po_agg AS (
           SELECT
             supplier_id,
             COUNT(*)::int AS po_count,
             COALESCE(SUM(total_amount_vnd), 0)::bigint AS total_po_value_vnd
           FROM purchase_orders
           WHERE status <> 'CANCELLED'
           GROUP BY supplier_id
         ),
         grn_header_agg AS (
           SELECT
             po.supplier_id,
             COUNT(DISTINCT gr.id)::int AS grn_count,
             COALESCE(SUM(gr.freight_cost_vnd + gr.import_duty_vnd + gr.packaging_cost_vnd + gr.other_landed_cost_vnd), 0)::bigint AS total_landed_cost_vnd
           FROM goods_receipts gr
           JOIN purchase_orders po ON po.id = gr.po_id
           GROUP BY po.supplier_id
         ),
         grn_item_agg AS (
           SELECT
             po.supplier_id,
             COALESCE(SUM(gri.received_qty), 0)::int AS total_received_qty,
             COALESCE(SUM(gri.rejected_defect_qty), 0)::int AS total_rejected_defect_qty,
             COALESCE(SUM(gri.accepted_qty::bigint * poi.unit_cost_vnd), 0)::bigint AS accepted_goods_value_vnd
           FROM goods_receipt_items gri
           JOIN goods_receipts gr ON gr.id = gri.grn_id
           JOIN purchase_orders po ON po.id = gr.po_id
           JOIN purchase_order_items poi ON poi.id = gri.po_item_id
           GROUP BY po.supplier_id
         ),
         rtv_agg AS (
           SELECT
             supplier_id,
             COUNT(*)::int AS rtv_count,
             COALESCE(SUM(total_return_value_vnd), 0)::bigint AS total_rtv_value_vnd
           FROM return_to_vendor_orders
           WHERE status <> 'CANCELLED'
           GROUP BY supplier_id
         ),
         dn_agg AS (
           SELECT
             supplier_id,
             COALESCE(SUM(amount_vnd), 0)::bigint AS debit_note_total_vnd
           FROM supplier_debit_notes
           WHERE status NOT IN ('CANCELLED', 'VOID')
           GROUP BY supplier_id
         ),
         ap_agg AS (
           SELECT
             supplier_id,
             COALESCE(SUM(amount_payable_vnd), 0)::bigint AS ap_total_payable_vnd,
             COALESCE(SUM(paid_amount_vnd), 0)::bigint AS ap_paid_vnd,
             COALESCE(SUM(balance_due_vnd), 0)::bigint AS ap_balance_due_vnd
           FROM supplier_payables
           GROUP BY supplier_id
         ),
         latest_sla AS (
           SELECT DISTINCT ON (supplier_id)
             supplier_id,
             on_time_in_full_pct,
             avg_lead_time_days,
             defect_rate_pct,
             computed_tier
           FROM supplier_sla_snapshots
           ORDER BY supplier_id, period_ym DESC, computed_at DESC
         ),
         health_agg AS (
           SELECT
             preferred_supplier_id AS supplier_id,
             COALESCE(SUM(ending_inventory_value_vnd), 0)::bigint AS ending_inventory_value_vnd,
             COALESCE(SUM(avg_inventory_value_vnd), 0)::bigint AS avg_inventory_value_vnd,
             COALESCE(SUM(net_revenue_30d_vnd), 0)::bigint AS net_revenue_vnd,
             COALESCE(SUM(realized_cogs_30d_vnd), 0)::bigint AS realized_cogs_vnd,
             COALESCE(SUM(gross_profit_30d_vnd), 0)::bigint AS gross_profit_vnd
           FROM bi_sku_inventory_health_facts
           WHERE preferred_supplier_id IS NOT NULL
           GROUP BY preferred_supplier_id
         ),
         sup_computed AS (
           SELECT
             s.id AS supplier_id,
             s.code AS supplier_code,
             s.name AS supplier_name,
             COALESCE(ls.computed_tier, s.sla_tier, 'B') AS sla_tier,
             COALESCE(po.po_count, 0)::int AS po_count,
             COALESCE(po.total_po_value_vnd, 0)::bigint AS total_po_value_vnd,
             COALESCE(gh.grn_count, 0)::int AS grn_count,
             (COALESCE(gi.accepted_goods_value_vnd, 0) + COALESCE(gh.total_landed_cost_vnd, 0))::bigint AS total_grn_value_vnd,
             COALESCE(gh.total_landed_cost_vnd, 0)::bigint AS total_landed_cost_vnd,
             COALESCE(gi.total_received_qty, 0)::int AS total_received_qty,
             COALESCE(gi.total_rejected_defect_qty, 0)::int AS total_rejected_defect_qty,
             CASE
               WHEN COALESCE(gi.total_received_qty, 0) > 0
                 THEN ROUND((gi.total_rejected_defect_qty::numeric / gi.total_received_qty::numeric) * 100.0, 2)
               ELSE COALESCE(ls.defect_rate_pct, s.defect_rate_pct, 0)
             END::numeric(6,2) AS qc_defect_rate_pct,
             COALESCE(rtv.rtv_count, 0)::int AS rtv_count,
             COALESCE(rtv.total_rtv_value_vnd, 0)::bigint AS total_rtv_value_vnd,
             COALESCE(dn.debit_note_total_vnd, 0)::bigint AS debit_note_total_vnd,
             COALESCE(ls.on_time_in_full_pct, s.otif_target_pct, 100)::numeric(6,2) AS sla_otif_pct,
             COALESCE(NULLIF(ls.avg_lead_time_days, 0), s.lead_time_days::numeric, 7)::numeric(6,2) AS avg_lead_time_days,
             COALESCE(ap.ap_total_payable_vnd, 0)::bigint AS ap_total_payable_vnd,
             COALESCE(ap.ap_paid_vnd, 0)::bigint AS ap_paid_vnd,
             COALESCE(ap.ap_balance_due_vnd, 0)::bigint AS ap_balance_due_vnd,
             COALESCE(ha.ending_inventory_value_vnd, 0)::bigint AS ending_inventory_value_vnd,
             COALESCE(ha.avg_inventory_value_vnd, 0)::bigint AS avg_inventory_value_vnd,
             COALESCE(ha.net_revenue_vnd, 0)::bigint AS net_revenue_vnd,
             COALESCE(ha.realized_cogs_vnd, 0)::bigint AS realized_cogs_vnd,
             COALESCE(ha.gross_profit_vnd, 0)::bigint AS gross_profit_vnd,
             COALESCE(
               ROUND(COALESCE(ha.gross_profit_vnd, 0)::numeric / NULLIF(COALESCE(ha.avg_inventory_value_vnd, 0)::numeric, 0), 2),
               0
             )::numeric(10,2) AS supplier_gmroi
           FROM suppliers s
           LEFT JOIN po_agg po ON po.supplier_id = s.id
           LEFT JOIN grn_header_agg gh ON gh.supplier_id = s.id
           LEFT JOIN grn_item_agg gi ON gi.supplier_id = s.id
           LEFT JOIN rtv_agg rtv ON rtv.supplier_id = s.id
           LEFT JOIN dn_agg dn ON dn.supplier_id = s.id
           LEFT JOIN ap_agg ap ON ap.supplier_id = s.id
           LEFT JOIN latest_sla ls ON ls.supplier_id = s.id
           LEFT JOIN health_agg ha ON ha.supplier_id = s.id
         ),
         inserted AS (
           INSERT INTO bi_supplier_profitability_facts (
             supplier_id,
             supplier_code,
             supplier_name,
             sla_tier,
             po_count,
             total_po_value_vnd,
             grn_count,
             total_grn_value_vnd,
             total_landed_cost_vnd,
             total_received_qty,
             total_rejected_defect_qty,
             qc_defect_rate_pct,
             rtv_count,
             total_rtv_value_vnd,
             debit_note_total_vnd,
             sla_otif_pct,
             avg_lead_time_days,
             ap_total_payable_vnd,
             ap_paid_vnd,
             ap_balance_due_vnd,
             ending_inventory_value_vnd,
             avg_inventory_value_vnd,
             net_revenue_vnd,
             realized_cogs_vnd,
             gross_profit_vnd,
             supplier_gmroi,
             gmroi_band,
             refreshed_at
           )
           SELECT
             sc.supplier_id,
             sc.supplier_code,
             sc.supplier_name,
             sc.sla_tier,
             sc.po_count,
             sc.total_po_value_vnd,
             sc.grn_count,
             sc.total_grn_value_vnd,
             sc.total_landed_cost_vnd,
             sc.total_received_qty,
             sc.total_rejected_defect_qty,
             sc.qc_defect_rate_pct,
             sc.rtv_count,
             sc.total_rtv_value_vnd,
             sc.debit_note_total_vnd,
             sc.sla_otif_pct,
             sc.avg_lead_time_days,
             sc.ap_total_payable_vnd,
             sc.ap_paid_vnd,
             sc.ap_balance_due_vnd,
             sc.ending_inventory_value_vnd,
             sc.avg_inventory_value_vnd,
             sc.net_revenue_vnd,
             sc.realized_cogs_vnd,
             sc.gross_profit_vnd,
             sc.supplier_gmroi,
             CASE
               WHEN sc.supplier_gmroi >= 3.0 THEN 'EXCELLENT'
               WHEN sc.supplier_gmroi >= 2.0 THEN 'HEALTHY'
               WHEN sc.supplier_gmroi >= 1.0 THEN 'WATCH'
               ELSE 'LOW'
             END AS gmroi_band,
             NOW()
           FROM sup_computed sc
           RETURNING 1
         )
         SELECT COUNT(*)::int AS inserted_rows FROM inserted`,
      );

      return {
        skuHealthRowsWritten: toInt(skuInsertRes.rows[0]?.inserted_rows),
        supplierRowsWritten: toInt(supplierInsertRes.rows[0]?.inserted_rows),
      };
    });

    const [skuMvRefreshMode, supplierMvRefreshMode] = await Promise.all([
      this.refreshMaterializedViewWithFallback('mv_bi_sku_inventory_health'),
      this.refreshMaterializedViewWithFallback('mv_bi_supplier_profitability'),
    ]);

    const nowIso = new Date().toISOString();
    this.lastSkuMvMode = skuMvRefreshMode;
    this.lastSupplierMvMode = supplierMvRefreshMode;
    this.lastRefreshedAt = nowIso;

    return {
      skuHealthRowsWritten,
      supplierRowsWritten,
      skuMvRefreshMode,
      supplierMvRefreshMode,
      salesVelocitySource,
      durationMs: Date.now() - startMs,
      refreshedAt: nowIso,
    };
  }

  private async ensureFactsHydrated(forceRefresh: boolean): Promise<void> {
    if (forceRefresh) {
      await this.refreshBiInventoryFacts();
      return;
    }
    const [factsRes, stockRes] = await Promise.all([
      this.db.query<{ cnt: string | number }>(
        'SELECT COUNT(*)::int AS cnt FROM bi_sku_inventory_health_facts',
      ),
      this.db.query<{ cnt: string | number }>('SELECT COUNT(*)::int AS cnt FROM stock_levels'),
    ]);
    if (toInt(factsRes.rows[0]?.cnt) === 0 && toInt(stockRes.rows[0]?.cnt) > 0) {
      await this.refreshBiInventoryFacts();
    }
  }

  async getInventoryHealth(query?: {
    warehouseCode?: string;
    supplierId?: string;
    skuId?: string;
    belowRopOnly?: boolean | string;
    deadStockOnly?: boolean | string;
    capitalPriorityOnly?: boolean | string;
    refresh?: boolean | string;
  }): Promise<BiInventoryHealthResponse> {
    const forceRefresh =
      query?.refresh === true || query?.refresh === 'true' || query?.refresh === '1';
    await this.ensureFactsHydrated(forceRefresh);

    const clauses: string[] = [];
    const params: unknown[] = [];

    if (query?.warehouseCode?.trim()) {
      params.push(query.warehouseCode.trim().toUpperCase());
      clauses.push(`UPPER(h.warehouse_code) = $${params.length}`);
    }
    if (query?.supplierId?.trim()) {
      params.push(query.supplierId.trim());
      clauses.push(`h.preferred_supplier_id::text = $${params.length}`);
    }
    if (query?.skuId?.trim()) {
      params.push(query.skuId.trim());
      clauses.push(
        `(h.sku_id::text = $${params.length} OR UPPER(h.sku_code) = UPPER($${params.length}))`,
      );
    }
    if (query?.belowRopOnly === true || query?.belowRopOnly === 'true' || query?.belowRopOnly === '1') {
      clauses.push('h.below_rop = TRUE');
    }
    if (query?.deadStockOnly === true || query?.deadStockOnly === 'true' || query?.deadStockOnly === '1') {
      clauses.push('h.dead_stock_clearance_candidate = TRUE');
    }
    if (
      query?.capitalPriorityOnly === true ||
      query?.capitalPriorityOnly === 'true' ||
      query?.capitalPriorityOnly === '1'
    ) {
      clauses.push('h.capital_priority = TRUE');
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';

    const rowsRes = await this.db.query<{
      sku_id: string;
      warehouse_code: string;
      warehouse_id: string;
      sku_code: string;
      product_id: string;
      preferred_supplier_id: string | null;
      supplier_name: string | null;
      available_qty: number | string;
      reserved_qty: number | string;
      committed_qty: number | string;
      in_transit_qty: number | string;
      damaged_qty: number | string;
      ending_on_hand_qty: number | string;
      open_po_qty: number | string;
      weighted_avg_cost_vnd: string | number | bigint;
      last_grn_unit_cost_vnd: string | number | bigint | null;
      ending_inventory_value_vnd: string | number | bigint;
      avg_inventory_value_vnd: string | number | bigint;
      units_sold_7d: number | string;
      units_sold_14d: number | string;
      net_units_sold_30d: number | string;
      avg_daily_sales: string | number;
      sigma_daily_demand: string | number;
      lead_time_days: string | number;
      z_score: string | number;
      net_revenue_30d_vnd: string | number | bigint;
      realized_cogs_30d_vnd: string | number | bigint;
      annualized_cogs_vnd: string | number | bigint;
      gross_profit_30d_vnd: string | number | bigint;
      str_pct: string | number;
      str_band: string;
      inventory_turnover: string | number;
      doi_days: string | number | null;
      aging_qty_0_30: number | string;
      aging_value_0_30_vnd: string | number | bigint;
      aging_qty_31_60: number | string;
      aging_value_31_60_vnd: string | number | bigint;
      aging_qty_61_90: number | string;
      aging_value_61_90_vnd: string | number | bigint;
      aging_qty_90_plus: number | string;
      aging_value_90_plus_vnd: string | number | bigint;
      dominant_aging_bucket: string;
      gmroi: string | number;
      gmroi_band: string;
      capital_priority: boolean;
      rop_units: number | string;
      below_rop: boolean;
      dead_stock_clearance_candidate: boolean;
      refreshed_at: Date | string;
    }>(
      `SELECT h.*, s.name AS supplier_name
       FROM mv_bi_sku_inventory_health h
       LEFT JOIN suppliers s ON s.id = h.preferred_supplier_id
       ${whereSql}
       ORDER BY h.below_rop DESC, h.gmroi DESC, h.str_pct DESC, h.sku_code ASC`,
      params,
    );

    const items: BiSkuInventoryHealthItemExtended[] = rowsRes.rows.map((r) => {
      const gmroi = Number(toNum(r.gmroi).toFixed(2));
      const gmroiBand = classifyGmroiBand(gmroi);
      const agingQty = makeAgingBuckets(
        toInt(r.aging_qty_0_30),
        toInt(r.aging_qty_31_60),
        toInt(r.aging_qty_61_90),
        toInt(r.aging_qty_90_plus),
      );
      const v0 = Math.max(0, toInt(r.aging_value_0_30_vnd));
      const v31 = Math.max(0, toInt(r.aging_value_31_60_vnd));
      const v61 = Math.max(0, toInt(r.aging_value_61_90_vnd));
      const v90 = Math.max(0, toInt(r.aging_value_90_plus_vnd));
      const agingValue = makeAgingBuckets(v0, v31, v61, v90);
      const sizeCode = extractSizeFromSkuCode(r.sku_code);
      const endingOnHandQty = Math.max(0, toInt(r.ending_on_hand_qty));
      const refreshedAt = toIsoString(r.refreshed_at);
      const leadTimeInt = Math.max(1, Math.round(toNum(r.lead_time_days)));

      return {
        skuId: r.sku_id,
        skuCode: r.sku_code,
        productId: r.product_id,
        ...(sizeCode ? { sizeCode } : {}),
        warehouseId: r.warehouse_id,
        warehouseCode: r.warehouse_code,
        supplierId: r.preferred_supplier_id ?? null,
        supplierName: r.supplier_name ?? null,
        preferredSupplierId: r.preferred_supplier_id ?? null,
        availableQty: Math.max(0, toInt(r.available_qty)),
        onHandQty: endingOnHandQty,
        reservedQty: Math.max(0, toInt(r.reserved_qty)),
        committedQty: Math.max(0, toInt(r.committed_qty)),
        inTransitQty: Math.max(0, toInt(r.in_transit_qty)),
        damagedQty: Math.max(0, toInt(r.damaged_qty)),
        endingOnHandQty,
        openPoQty: Math.max(0, toInt(r.open_po_qty)),
        weightedAvgCostVnd: Math.max(0, toInt(r.weighted_avg_cost_vnd)),
        lastGrnUnitCostVnd:
          r.last_grn_unit_cost_vnd !== null && r.last_grn_unit_cost_vnd !== undefined
            ? Math.max(0, toInt(r.last_grn_unit_cost_vnd))
            : null,
        endingInventoryValueVnd: Math.max(0, toInt(r.ending_inventory_value_vnd)),
        avgInventoryValueVnd: Math.max(0, toInt(r.avg_inventory_value_vnd)),
        unitsSold7d: Math.max(0, toInt(r.units_sold_7d)),
        unitsSold14d: Math.max(0, toInt(r.units_sold_14d)),
        netUnitsSold30d: Math.max(0, toInt(r.net_units_sold_30d)),
        unitsSoldPeriod: Math.max(0, toInt(r.net_units_sold_30d)),
        avgDailySales: Math.max(0, Number(toNum(r.avg_daily_sales).toFixed(4))),
        sigmaDailyDemand: Math.max(0, Number(toNum(r.sigma_daily_demand).toFixed(4))),
        leadTimeDays: leadTimeInt,
        zScore: Number(toNum(r.z_score || Z_SCORE_95).toFixed(2)),
        netRevenue30dVnd: toInt(r.net_revenue_30d_vnd),
        realizedCogs30dVnd: Math.max(0, toInt(r.realized_cogs_30d_vnd)),
        annualizedCogsVnd: Math.max(0, toInt(r.annualized_cogs_vnd)),
        grossProfit30dVnd: toInt(r.gross_profit_30d_vnd),
        grossProfitVnd: toInt(r.gross_profit_30d_vnd),
        strPct: Math.min(100, Math.max(0, Number(toNum(r.str_pct).toFixed(2)))),
        strBand: normalizeStrBand(r.str_band),
        inventoryTurnover: Math.max(0, Number(toNum(r.inventory_turnover).toFixed(2))),
        doiDays:
          r.doi_days !== null && r.doi_days !== undefined
            ? Math.max(0, Number(toNum(r.doi_days).toFixed(2)))
            : null,
        agingQty,
        agingValue,
        agingValue0To30Vnd: v0,
        agingValue31To60Vnd: v31,
        agingValue61To90Vnd: v61,
        agingValue90PlusVnd: v90,
        dominantAgingBucket: normalizeAgingColumn(r.dominant_aging_bucket),
        gmroi,
        gmroiBand,
        capitalPriority: Boolean(r.capital_priority),
        ropUnits: Math.max(0, toInt(r.rop_units)),
        belowRop: Boolean(r.below_rop),
        deadStockClearanceCandidate: Boolean(r.dead_stock_clearance_candidate),
        updatedAt: refreshedAt,
        refreshedAt,
      };
    });

    const heatmapMap = new Map<string, BiStrAgingHeatmapCell>();
    for (const strBand of STR_BANDS) {
      for (const agingColumn of AGING_COLUMNS) {
        heatmapMap.set(`${strBand}:${agingColumn}`, {
          agingColumn,
          strBand,
          skuCount: 0,
          totalUnits: 0,
          skuIds: [],
          totalInventoryValueVnd: 0,
          clearanceRecommended:
            strBand === BiStrBandKey.LOW_LT_30 &&
            (agingColumn === BiAgingColumnKey.D61_90 || agingColumn === BiAgingColumnKey.D90_PLUS),
          restockUrgent: strBand === BiStrBandKey.HIGH_GT_70 && agingColumn === BiAgingColumnKey.D0_30,
        });
      }
    }

    let totalAvailableQty = 0;
    let totalInTransitQty = 0;
    let totalOpenPoQty = 0;
    let sumStr = 0;
    let sumTurnover = 0;
    let sumDoi = 0;
    let doiCount = 0;
    let totalInventoryValueVnd = 0;
    let totalAvgInventoryValueVnd = 0;
    let totalGrossProfitVnd = 0;
    let belowRopCount = 0;
    let deadStockCandidateCount = 0;
    let capitalPriorityCount = 0;
    let aq0 = 0;
    let aq31 = 0;
    let aq61 = 0;
    let aq90 = 0;
    let av0 = 0;
    let av31 = 0;
    let av61 = 0;
    let av90 = 0;

    for (const item of items) {
      totalAvailableQty += item.availableQty;
      totalInTransitQty += item.inTransitQty;
      totalOpenPoQty += item.openPoQty;
      sumStr += item.strPct;
      sumTurnover += item.inventoryTurnover;
      if (item.doiDays !== null) {
        sumDoi += item.doiDays;
        doiCount += 1;
      }
      totalInventoryValueVnd += item.endingInventoryValueVnd;
      totalAvgInventoryValueVnd += item.avgInventoryValueVnd ?? 0;
      totalGrossProfitVnd += item.grossProfit30dVnd;
      if (item.belowRop) belowRopCount += 1;
      if (item.deadStockClearanceCandidate) deadStockCandidateCount += 1;
      if (item.capitalPriority) capitalPriorityCount += 1;

      aq0 += item.agingQty.days0To30;
      aq31 += item.agingQty.days31To60;
      aq61 += item.agingQty.days61To90;
      aq90 += item.agingQty.days90Plus;

      av0 += item.agingValue0To30Vnd ?? 0;
      av31 += item.agingValue31To60Vnd ?? 0;
      av61 += item.agingValue61To90Vnd ?? 0;
      av90 += item.agingValue90PlusVnd ?? 0;

      const cell = heatmapMap.get(`${item.strBand}:${item.dominantAgingBucket}`);
      if (cell) {
        cell.skuCount += 1;
        cell.totalUnits += item.endingOnHandQty;
        cell.skuIds.push(item.skuId);
        cell.totalInventoryValueVnd =
          (cell.totalInventoryValueVnd ?? 0) + item.endingInventoryValueVnd;
        if (item.deadStockClearanceCandidate) {
          cell.clearanceRecommended = true;
        }
        if (item.belowRop) {
          cell.restockUrgent = true;
        }
      }
    }

    const rowCount = items.length;
    const overallGmroi =
      totalAvgInventoryValueVnd > 0
        ? Number((totalGrossProfitVnd / totalAvgInventoryValueVnd).toFixed(2))
        : 0;
    const refreshedAt = items[0]?.refreshedAt ?? this.lastRefreshedAt ?? new Date().toISOString();

    return {
      periodDays: 30,
      costDataRedacted: false,
      summary: {
        totalSkus: rowCount,
        totalAvailableQty,
        totalInTransitQty,
        totalOpenPoQty,
        avgStrPct: rowCount > 0 ? Number((sumStr / rowCount).toFixed(2)) : 0,
        avgTurnover: rowCount > 0 ? Number((sumTurnover / rowCount).toFixed(2)) : 0,
        avgDoiDays: doiCount > 0 ? Number((sumDoi / doiCount).toFixed(2)) : null,
        belowRopCount,
        deadStockCandidateCount,
        capitalPriorityCount,
        gmroiBand: classifyGmroiBand(overallGmroi),
        totalInventoryValueVnd,
        gmroi: overallGmroi,
      },
      agingTotalsQty: makeAgingBuckets(aq0, aq31, aq61, aq90),
      agingValue: makeAgingBuckets(av0, av31, av61, av90),
      heatmap: Array.from(heatmapMap.values()),
      items,
      truncated: false,
      mvRefreshMode: this.lastSkuMvMode,
      refreshedAt,
      generatedAt: new Date().toISOString(),
    };
  }

  async getSupplierProfitability(query?: {
    supplierId?: string;
    slaTier?: string;
    refresh?: boolean | string;
  }): Promise<BiSupplierProfitabilityResponse> {
    const forceRefresh =
      query?.refresh === true || query?.refresh === 'true' || query?.refresh === '1';
    await this.ensureFactsHydrated(forceRefresh);

    const clauses: string[] = [];
    const params: unknown[] = [];
    if (query?.supplierId?.trim()) {
      params.push(query.supplierId.trim());
      clauses.push(`sp.supplier_id::text = $${params.length}`);
    }
    if (query?.slaTier?.trim()) {
      params.push(query.slaTier.trim().toUpperCase());
      clauses.push(`UPPER(sp.sla_tier) = $${params.length}`);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';

    const [res, unitsRes] = await Promise.all([
      this.db.query<{
        supplier_id: string;
        supplier_code: string;
        supplier_name: string;
        sla_tier: string;
        po_count: number | string;
        total_po_value_vnd: string | number | bigint;
        grn_count: number | string;
        total_grn_value_vnd: string | number | bigint;
        total_landed_cost_vnd: string | number | bigint;
        total_received_qty: number | string;
        total_rejected_defect_qty: number | string;
        qc_defect_rate_pct: string | number;
        rtv_count: number | string;
        total_rtv_value_vnd: string | number | bigint;
        debit_note_total_vnd: string | number | bigint;
        sla_otif_pct: string | number;
        avg_lead_time_days: string | number;
        ap_total_payable_vnd: string | number | bigint;
        ap_paid_vnd: string | number | bigint;
        ap_balance_due_vnd: string | number | bigint;
        ending_inventory_value_vnd: string | number | bigint;
        avg_inventory_value_vnd: string | number | bigint;
        net_revenue_vnd: string | number | bigint;
        realized_cogs_vnd: string | number | bigint;
        gross_profit_vnd: string | number | bigint;
        supplier_gmroi: string | number;
        gmroi_band: string;
        refreshed_at: Date | string;
      }>(
        `SELECT sp.*
         FROM mv_bi_supplier_profitability sp
         ${whereSql}
         ORDER BY sp.supplier_gmroi DESC, sp.gross_profit_vnd DESC, sp.supplier_code ASC`,
        params,
      ),
      this.db.query<{ supplier_id: string; units_sold: string | number }>(
        `SELECT
           preferred_supplier_id::text AS supplier_id,
           COALESCE(SUM(net_units_sold_30d), 0)::int AS units_sold
         FROM mv_bi_sku_inventory_health
         WHERE preferred_supplier_id IS NOT NULL
         GROUP BY preferred_supplier_id`,
      ),
    ]);

    const unitsBySupplier = new Map<string, number>();
    for (const u of unitsRes.rows) {
      unitsBySupplier.set(u.supplier_id, Math.max(0, toInt(u.units_sold)));
    }

    const items: BiSupplierProfitabilityItemExtended[] = res.rows.map((r) => {
      const supplierGmroi = Number(toNum(r.supplier_gmroi).toFixed(2));
      const netRevenueVnd = toInt(r.net_revenue_vnd);
      const grossProfitVnd = toInt(r.gross_profit_vnd);
      const grossMarginPct =
        netRevenueVnd > 0 ? Math.round((grossProfitVnd / netRevenueVnd) * 10_000) / 100 : 0;
      const slaOtifPct = Math.min(100, Math.max(0, Number(toNum(r.sla_otif_pct).toFixed(2))));
      const qcDefectRatePct = Math.min(
        100,
        Math.max(0, Number(toNum(r.qc_defect_rate_pct).toFixed(2))),
      );
      const poCount = Math.max(0, toInt(r.po_count));
      const grnCount = Math.max(0, toInt(r.grn_count));
      const rtvCount = Math.max(0, toInt(r.rtv_count));
      const debitNoteTotalVnd = Math.max(0, toInt(r.debit_note_total_vnd));
      const refreshedAt = toIsoString(r.refreshed_at);

      return {
        supplierId: r.supplier_id,
        supplierCode: r.supplier_code,
        supplierName: r.supplier_name,
        slaTier: normalizeSlaTier(r.sla_tier),
        totalPos: poCount,
        poCount,
        totalGrnCount: grnCount,
        grnCount,
        totalRtvCount: rtvCount,
        rtvCount,
        onTimeInFullPct: slaOtifPct,
        slaOtifPct,
        qcDefectRatePct,
        avgLeadTimeDays: Math.max(0, Number(toNum(r.avg_lead_time_days).toFixed(2))),
        unitsSold: unitsBySupplier.get(r.supplier_id) ?? 0,
        totalPoValueVnd: Math.max(0, toInt(r.total_po_value_vnd)),
        totalGrnValueVnd: Math.max(0, toInt(r.total_grn_value_vnd)),
        totalLandedCostVnd: Math.max(0, toInt(r.total_landed_cost_vnd)),
        totalReceivedQty: Math.max(0, toInt(r.total_received_qty)),
        totalRejectedDefectQty: Math.max(0, toInt(r.total_rejected_defect_qty)),
        totalRtvValueVnd: Math.max(0, toInt(r.total_rtv_value_vnd)),
        debitOffsetVnd: debitNoteTotalVnd,
        debitNoteTotalVnd,
        apTotalPayableVnd: Math.max(0, toInt(r.ap_total_payable_vnd)),
        apPaidVnd: Math.max(0, toInt(r.ap_paid_vnd)),
        apBalanceDueVnd: Math.max(0, toInt(r.ap_balance_due_vnd)),
        endingInventoryValueVnd: Math.max(0, toInt(r.ending_inventory_value_vnd)),
        avgInventoryValueVnd: Math.max(0, toInt(r.avg_inventory_value_vnd)),
        netRevenueVnd,
        realizedCogsVnd: Math.max(0, toInt(r.realized_cogs_vnd)),
        grossProfitVnd,
        grossMarginPct,
        supplierGmroi,
        gmroiBand: classifyGmroiBand(supplierGmroi),
        capitalPriority: supplierGmroi >= 2.5,
        updatedAt: refreshedAt,
        refreshedAt,
      };
    });

    return {
      costDataRedacted: false,
      totalSuppliers: items.length,
      totalPoValueVnd: items.reduce((acc, i) => acc + (i.totalPoValueVnd ?? 0), 0),
      totalGrnValueVnd: items.reduce((acc, i) => acc + (i.totalGrnValueVnd ?? 0), 0),
      totalLandedCostVnd: items.reduce((acc, i) => acc + (i.totalLandedCostVnd ?? 0), 0),
      totalApBalanceDueVnd: items.reduce((acc, i) => acc + (i.apBalanceDueVnd ?? 0), 0),
      totalNetRevenueVnd: items.reduce((acc, i) => acc + i.netRevenueVnd, 0),
      totalGrossProfitVnd: items.reduce((acc, i) => acc + (i.grossProfitVnd ?? 0), 0),
      items,
      truncated: false,
      mvRefreshMode: this.lastSupplierMvMode,
      refreshedAt: items[0]?.refreshedAt ?? this.lastRefreshedAt ?? new Date().toISOString(),
      generatedAt: new Date().toISOString(),
    };
  }

  async getNhapAiInputs(query?: {
    skuId?: string;
    warehouseCode?: string;
    supplierId?: string;
    belowRopOnly?: boolean | string;
    refresh?: boolean | string;
  }): Promise<NhapAiInputsResponse> {
    const health = await this.getInventoryHealth({
      skuId: query?.skuId,
      warehouseCode: query?.warehouseCode,
      supplierId: query?.supplierId,
      belowRopOnly: query?.belowRopOnly,
      refresh: query?.refresh,
    });

    const skuIds = Array.from(new Set(health.items.map((it) => it.skuId)));
    const suppliersBySku = new Map<string, NhapAiV2SupplierOption[]>();
    const productNameBySku = new Map<string, string>();

    if (skuIds.length > 0) {
      const [catalogRes, tiersRes, nameRes] = await Promise.all([
        this.db.query<{
          catalog_item_id: string;
          sku_id: string;
          supplier_id: string;
          supplier_code: string;
          supplier_name: string;
          sla_tier: string;
          on_time_in_full_pct: string | number;
          lead_time_days: string | number;
          moq: number | string;
          is_preferred: boolean;
          base_unit_cost_vnd: string | number | bigint;
          ap_balance_due_vnd: string | number | bigint;
        }>(
          `WITH latest_sla AS (
             SELECT DISTINCT ON (supplier_id)
               supplier_id,
               on_time_in_full_pct,
               avg_lead_time_days,
               computed_tier
             FROM supplier_sla_snapshots
             ORDER BY supplier_id, period_ym DESC, computed_at DESC
           ),
           ap_due AS (
             SELECT supplier_id, COALESCE(SUM(balance_due_vnd), 0)::bigint AS ap_balance_due_vnd
             FROM supplier_payables
             GROUP BY supplier_id
           )
           SELECT
             ssc.id::text AS catalog_item_id,
             ssc.sku_id::text AS sku_id,
             s.id::text AS supplier_id,
             s.code AS supplier_code,
             s.name AS supplier_name,
             COALESCE(ls.computed_tier, s.sla_tier, 'B') AS sla_tier,
             COALESCE(ls.on_time_in_full_pct, s.otif_target_pct, 95)::numeric(6,2) AS on_time_in_full_pct,
             COALESCE(NULLIF(ls.avg_lead_time_days, 0), ssc.lead_time_days::numeric, s.lead_time_days::numeric, 7)::numeric(6,2) AS lead_time_days,
             ssc.moq,
             ssc.is_preferred,
             ssc.base_unit_cost_vnd,
             COALESCE(ap.ap_balance_due_vnd, 0)::bigint AS ap_balance_due_vnd
           FROM supplier_sku_catalog ssc
           JOIN suppliers s ON s.id = ssc.supplier_id
           LEFT JOIN latest_sla ls ON ls.supplier_id = s.id
           LEFT JOIN ap_due ap ON ap.supplier_id = s.id
           WHERE ssc.is_active = TRUE
             AND s.is_active = TRUE
             AND ssc.sku_id = ANY($1::uuid[])
           ORDER BY
             ssc.sku_id,
             ssc.is_preferred DESC,
             CASE COALESCE(ls.computed_tier, s.sla_tier, 'B')
               WHEN 'A' THEN 1 WHEN 'B' THEN 2 WHEN 'C' THEN 3 ELSE 4
             END ASC,
             COALESCE(ls.on_time_in_full_pct, s.otif_target_pct, 95) DESC,
             COALESCE(NULLIF(ls.avg_lead_time_days, 0), ssc.lead_time_days::numeric, s.lead_time_days::numeric, 7) ASC,
             ssc.base_unit_cost_vnd ASC`,
          [skuIds],
        ),
        this.db.query<{
          id: string;
          catalog_item_id: string;
          min_qty: number | string;
          max_qty: number | string | null;
          unit_cost_vnd: string | number | bigint;
        }>(
          `SELECT
             pt.id::text AS id,
             pt.catalog_item_id::text AS catalog_item_id,
             pt.min_qty,
             pt.max_qty,
             pt.unit_cost_vnd
           FROM supplier_price_tiers pt
           JOIN supplier_sku_catalog ssc ON ssc.id = pt.catalog_item_id
           WHERE ssc.sku_id = ANY($1::uuid[])
           ORDER BY pt.catalog_item_id, pt.min_qty ASC`,
          [skuIds],
        ),
        this.db.query<{ sku_id: string; product_name: string }>(
          `SELECT DISTINCT ON (sku_id) sku_id::text AS sku_id, product_name
           FROM purchase_order_items
           WHERE sku_id = ANY($1::uuid[])
             AND product_name IS NOT NULL
             AND BTRIM(product_name) <> ''`,
          [skuIds],
        ),
      ]);

      for (const n of nameRes.rows) {
        productNameBySku.set(n.sku_id, n.product_name);
      }

      const tiersByCatalogId = new Map<
        string,
        NonNullable<NhapAiV2SupplierOption['priceTiers']>
      >();
      for (const tier of tiersRes.rows) {
        const list = tiersByCatalogId.get(tier.catalog_item_id) ?? [];
        list.push({
          id: tier.id,
          catalogItemId: tier.catalog_item_id,
          minQty: Math.max(1, toInt(tier.min_qty)),
          maxQty: tier.max_qty !== null && tier.max_qty !== undefined ? toInt(tier.max_qty) : null,
          unitCostVnd: Math.max(0, toInt(tier.unit_cost_vnd)),
        });
        tiersByCatalogId.set(tier.catalog_item_id, list);
      }

      for (const row of catalogRes.rows) {
        const list = suppliersBySku.get(row.sku_id) ?? [];
        list.push({
          supplierId: row.supplier_id,
          supplierCode: row.supplier_code,
          supplierName: row.supplier_name,
          slaTier: normalizeSlaTier(row.sla_tier),
          onTimeInFullPct: Math.min(
            100,
            Math.max(0, Number(toNum(row.on_time_in_full_pct).toFixed(2))),
          ),
          leadTimeDays: Math.max(1, Math.round(toNum(row.lead_time_days))),
          moq: Math.max(1, toInt(row.moq)),
          isPreferred: Boolean(row.is_preferred),
          baseUnitCostVnd: Math.max(0, toInt(row.base_unit_cost_vnd)),
          apBalanceDueVnd: Math.max(0, toInt(row.ap_balance_due_vnd)),
          apCreditLimitVnd: null,
          priceTiers: tiersByCatalogId.get(row.catalog_item_id) ?? [],
        });
        suppliersBySku.set(row.sku_id, list);
      }
    }

    const items: NhapAiSkuInputItem[] = health.items.map((h) => {
      const suppliers = suppliersBySku.get(h.skuId) ?? [];
      const topSupplier = suppliers[0] ?? null;
      const productName = productNameBySku.get(h.skuId);
      return {
        skuId: h.skuId,
        skuCode: h.skuCode,
        productId: h.productId ?? h.skuId,
        ...(productName ? { productName } : {}),
        ...(h.sizeCode ? { sizeCode: h.sizeCode } : {}),
        warehouseId: h.warehouseId,
        warehouseCode: h.warehouseCode,
        availableQty: h.availableQty,
        reservedQty: h.reservedQty,
        committedQty: h.committedQty,
        inTransitQty: h.inTransitQty,
        openPoQty: h.openPoQty,
        endingOnHandQty: h.endingOnHandQty,
        weightedAvgCostVnd: h.weightedAvgCostVnd ?? 0,
        lastGrnUnitCostVnd: h.lastGrnUnitCostVnd,
        strPct: h.strPct,
        inventoryTurnover: h.inventoryTurnover,
        doiDays: h.doiDays,
        agingQty: h.agingQty,
        agingValue: h.agingValue ?? makeAgingBuckets(0, 0, 0, 0),
        gmroi: h.gmroi ?? 0,
        gmroiBand: h.gmroiBand,
        capitalPriority: h.capitalPriority,
        ropUnits: h.ropUnits,
        avgDailySales: h.avgDailySales,
        sigmaDailyDemand: h.sigmaDailyDemand,
        leadTimeDays: h.leadTimeDays,
        zScore: h.zScore,
        belowRop: h.belowRop,
        deadStockClearanceCandidate: h.deadStockClearanceCandidate,
        preferredSupplierId: topSupplier?.supplierId ?? h.preferredSupplierId,
        preferredSupplierCode: topSupplier?.supplierCode ?? null,
        preferredSupplierName: topSupplier?.supplierName ?? null,
        preferredSupplierSlaTier: topSupplier?.slaTier ?? null,
        preferredSupplierOtifPct: topSupplier?.onTimeInFullPct ?? null,
        preferredSupplierMoq: topSupplier?.moq ?? null,
        preferredSupplierLeadTimeDays: topSupplier?.leadTimeDays ?? null,
        preferredSupplierBaseUnitCostVnd: topSupplier?.baseUnitCostVnd ?? null,
        apBalanceDueVnd: topSupplier?.apBalanceDueVnd ?? 0,
        suppliers,
      };
    });

    return {
      totalItems: items.length,
      belowRopItems: items.filter((i) => i.belowRop).length,
      deadStockItems: items.filter((i) => i.deadStockClearanceCandidate).length,
      items,
      truncated: false,
      generatedAt: new Date().toISOString(),
    };
  }

  /**
   * STRICT Tenant-Isolated Partner Forecast Demand Calendar.
   * Validated via `.strict()` `PartnerForecastCalendarResponseSchema` from `@atelier/contracts` —
   * ZERO retail prices, ZERO WAC, ZERO margins, ZERO internal costs, ZERO other suppliers!
   */
  async getPartnerForecastCalendar(
    supplierId: string,
    opts?: { refresh?: boolean | string },
  ): Promise<PartnerForecastCalendarResponse> {
    const cleanSupplierId = supplierId.trim();
    if (!UUID_REGEX.test(cleanSupplierId)) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'supplierId phải là UUID hợp lệ.',
      );
    }

    const supRes = await this.db.query<{ id: string; code: string; name: string }>(
      'SELECT id::text AS id, code, name FROM suppliers WHERE id = $1::uuid LIMIT 1',
      [cleanSupplierId],
    );
    const supplier = supRes.rows[0];
    if (!supplier) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy nhà cung cấp "${cleanSupplierId}".`,
      );
    }

    const forceRefresh =
      opts?.refresh === true || opts?.refresh === 'true' || opts?.refresh === '1';
    await this.ensureFactsHydrated(forceRefresh);

    const rowsRes = await this.db.query<{
      sku_id: string;
      sku_code: string;
      supplier_sku_code: string | null;
      product_name: string | null;
      moq: number | string;
      lead_time_days: number | string;
      avg_daily_sales: string | number;
      sigma_daily_demand: string | number;
      total_available_qty: number | string;
      total_in_transit_qty: number | string;
      total_open_po_qty: number | string;
      total_rop_units: number | string;
      avg_str_pct: string | number;
    }>(
      `WITH po_names AS (
         SELECT DISTINCT ON (sku_id) sku_id, product_name
         FROM purchase_order_items
         WHERE product_name IS NOT NULL AND BTRIM(product_name) <> ''
       )
       SELECT
         ssc.sku_id::text AS sku_id,
         ssc.sku_code,
         ssc.supplier_sku_code,
         pn.product_name,
         ssc.moq,
         ssc.lead_time_days,
         COALESCE(SUM(h.avg_daily_sales), 0)::numeric(12,4) AS avg_daily_sales,
         COALESCE(SQRT(SUM(POWER(h.sigma_daily_demand, 2))), 0)::numeric(12,4) AS sigma_daily_demand,
         COALESCE(SUM(h.available_qty), 0)::int AS total_available_qty,
         COALESCE(SUM(h.in_transit_qty), 0)::int AS total_in_transit_qty,
         COALESCE(SUM(h.open_po_qty), 0)::int AS total_open_po_qty,
         COALESCE(SUM(h.rop_units), 0)::int AS total_rop_units,
         COALESCE(AVG(h.str_pct), 0)::numeric(8,2) AS avg_str_pct
       FROM supplier_sku_catalog ssc
       LEFT JOIN mv_bi_sku_inventory_health h ON h.sku_id = ssc.sku_id
       LEFT JOIN po_names pn ON pn.sku_id = ssc.sku_id
       WHERE ssc.supplier_id = $1::uuid
         AND ssc.is_active = TRUE
       GROUP BY ssc.sku_id, ssc.sku_code, ssc.supplier_sku_code, pn.product_name, ssc.moq, ssc.lead_time_days
       ORDER BY avg_daily_sales DESC, ssc.sku_code ASC`,
      [cleanSupplierId],
    );

    const now = new Date();
    const nextOrderDate = new Date(now.getTime() + 14 * 86_400_000).toISOString().slice(0, 10);

    const items: PartnerForecastCalendarItem[] = rowsRes.rows.map((r) => {
      const moq = Math.max(1, toInt(r.moq));
      const leadTimeDays = Math.max(1, toInt(r.lead_time_days));
      const avgDaily = Math.max(0, toNum(r.avg_daily_sales));
      const sigmaDaily = Math.max(0, toNum(r.sigma_daily_demand));
      const strPct = toNum(r.avg_str_pct);

      const projectedDemand30dUnits =
        avgDaily > 0 ? Math.max(1, Math.ceil(avgDaily * 30 + 0.5 * sigmaDaily * Math.sqrt(30))) : 0;
      const projectedDemand60dUnits =
        avgDaily > 0
          ? Math.max(
              projectedDemand30dUnits,
              Math.ceil(avgDaily * 60 + 0.5 * sigmaDaily * Math.sqrt(60)),
            )
          : 0;
      const projectedDemand90dUnits =
        avgDaily > 0
          ? Math.max(
              projectedDemand60dUnits,
              Math.ceil(avgDaily * 90 + 0.5 * sigmaDaily * Math.sqrt(90)),
            )
          : 0;

      const pipelineStock =
        toInt(r.total_available_qty) + toInt(r.total_in_transit_qty) + toInt(r.total_open_po_qty);
      const rawShortfall = Math.max(
        0,
        projectedDemand30dUnits + toInt(r.total_rop_units) - pipelineStock,
      );
      const recommendedPrepUnits = rawShortfall > 0 ? Math.max(moq, rawShortfall) : 0;

      const demandConfidence: 'HIGH' | 'MEDIUM' | 'LOW' =
        strPct >= 65 || avgDaily >= 2 ? 'HIGH' : avgDaily > 0 ? 'MEDIUM' : 'LOW';

      const fabricMaterialHint =
        recommendedPrepUnits > 0
          ? `Khuyến nghị chuẩn bị nguyên liệu cho ~${recommendedPrepUnits} sản phẩm (MOQ ${moq}, lead time ${leadTimeDays} ngày).`
          : `Duy trì kế hoạch vải & phụ liệu tiêu chuẩn (MOQ ${moq}, lead time ${leadTimeDays} ngày).`;

      return {
        skuId: r.sku_id,
        skuCode: r.sku_code,
        supplierSkuCode: r.supplier_sku_code ?? null,
        productName: r.product_name?.trim() || `Sản phẩm ${r.sku_code}`,
        sizeCode: extractSizeFromSkuCode(r.sku_code) ?? null,
        colorName: null,
        categorySlug: null,
        moq,
        leadTimeDays,
        projectedDemand30dUnits,
        projectedDemand60dUnits,
        projectedDemand90dUnits,
        recommendedPrepUnits,
        demandConfidence,
        fabricMaterialHint,
        upcomingCampaignSlugs: [],
        nextExpectedOrderWindow: recommendedPrepUnits > 0 ? nextOrderDate : null,
      };
    });

    const totalProjected30dUnits = items.reduce((acc, i) => acc + i.projectedDemand30dUnits, 0);
    const totalProjected60dUnits = items.reduce((acc, i) => acc + i.projectedDemand60dUnits, 0);
    const totalProjected90dUnits = items.reduce((acc, i) => acc + i.projectedDemand90dUnits, 0);

    const payload: PartnerForecastCalendarResponse = {
      supplierId: supplier.id,
      supplierCode: supplier.code,
      supplierName: supplier.name,
      horizonDays: [30, 60, 90],
      totalProjected30dUnits,
      totalProjected60dUnits,
      totalProjected90dUnits,
      items,
      seasonalCampaigns: [],
      materialPrepSummaryVi:
        items.length > 0
          ? `Dự báo 30/60/90 ngày cho ${items.length} SKU thuộc xưởng ${supplier.name}: ${totalProjected30dUnits} / ${totalProjected60dUnits} / ${totalProjected90dUnits} sản phẩm.`
          : `Chưa có SKU nào đang hoạt động trong danh mục cung ứng của ${supplier.name}.`,
      generatedAt: now.toISOString(),
    };

    // Strict allowlist enforcement: guarantees ZERO leaked cost/retail/margin/other-supplier fields!
    return PartnerForecastCalendarResponseSchema.parse(payload);
  }
}
