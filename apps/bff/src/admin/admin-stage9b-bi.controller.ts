import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Optional,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  asRecord,
  ADMIN_PORTAL_ROLES,
  AdminBiGranularitySchema,
  AdminGetOperationalBottlenecksInputSchema,
  AdminGetTopSellingProductsInputSchema,
  AdminTopSellingMetricSchema,
  BiAgingColumnKey,
  BiExportFormat,
  BiExportFormatSchema,
  BiExportQuerySchema,
  BiInventoryHealthQuerySchema,
  BiStrBandKey,
  canReadCostPrice,
  classifyGmroiBand,
  CopilotChartType,
  CopilotChartValueUnit,
  createApiErrorResponse,
  createApiResponse,
  ErrorCode,
  Permission,
  Role,
  type AdminBiGranularity,
  type AdminGetOperationalBottlenecksOutput,
  type AdminGetRevenuePnlChartOutput,
  type AdminGetTopSellingProductsOutput,
  type AdminTopSellingMetric,
  type AdminTopSellingProductItem,
  type BiAgingBuckets,
  type BiInventoryHealthResponseDto,
  type BiPnlDailyPointDto,
  type BiPnlWaterfallResponseDto,
  type BiSkuInventoryHealthItemDto,
  type BiStrAgingHeatmapCell,
  type BiSupplierProfitabilityItemDto,
  type BiSupplierProfitabilityResponseDto,
  type CopilotChartPayload,
  type CopilotChartSeriesPoint,
  type CopilotChartSummaryKpi,
  type GroundedCitation,
  type JwtAccessPayload,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import type { Request, Response } from 'express';
import { HttpProxyService } from '../common/http-proxy.service';
import {
  buildCanonicalQueryString,
  redactBffLayer5Fields,
} from '../common/sanitize';
import { BFF_CONFIG_TOKEN, type BffConfig } from '../config/env';
import { AuditLoggerService } from '../security/audit-logger.service';
import {
  CurrentUser,
  RequireAnyPermission,
  RequirePermissions,
} from '../security/auth-types';
import { AdminPortalGuard, JwtAuthGuard } from '../security/guards';
import { projectChatProofAndOrderByRole } from '../common/pii-projection';
import { BiPnlWaterfallService } from './bi-pnl-waterfall.service';
import {
  renderBiAccountingExport,
  type BiExportColumnSpec,
  type BiExportDataset,
} from './bi-export.util';


function extractDataObject(body: unknown): Record<string, unknown> | null {
  const root = asRecord(body);
  if (!root) return null;
  if (root.data !== undefined) {
    return asRecord(root.data);
  }
  return root;
}

function extractDataList(body: unknown): Record<string, unknown>[] {
  if (Array.isArray(body)) {
    return body.filter((entry): entry is Record<string, unknown> => Boolean(asRecord(entry)));
  }
  const root = asRecord(body);
  if (!root) return [];
  const data = root.data !== undefined ? root.data : root;
  if (Array.isArray(data)) {
    return data.filter((entry): entry is Record<string, unknown> => Boolean(asRecord(entry)));
  }
  const dataObj = asRecord(data);
  if (dataObj) {
    const candidate =
      dataObj.items ?? dataObj.rows ?? dataObj.payables ?? dataObj.einvoices ?? dataObj.signals;
    if (Array.isArray(candidate)) {
      return candidate.filter((entry): entry is Record<string, unknown> => Boolean(asRecord(entry)));
    }
  }
  return [];
}

function toFiniteNumber(value: unknown, fallback = 0): number {
  if (value === null || value === undefined || value === '') {
    return fallback;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function toInt(value: unknown, fallback = 0): number {
  return Math.round(toFiniteNumber(value, fallback));
}

function toNonNegInt(value: unknown, fallback = 0): number {
  return Math.max(0, toInt(value, fallback));
}

function round2(value: number): number {
  return Number.isFinite(value) ? Number(value.toFixed(2)) : 0;
}

function toPct(numerator: number, denominator: number): number {
  if (!Number.isFinite(denominator) || denominator <= 0) {
    return 0;
  }
  return round2((numerator / denominator) * 100);
}

function hasValidPnlObject(obj: Record<string, unknown> | null): obj is Record<string, unknown> {
  if (!obj) return false;
  return (
    obj.gmvVnd !== undefined ||
    obj.gmv_vnd !== undefined ||
    obj.netRevenueVnd !== undefined ||
    obj.net_revenue_vnd !== undefined ||
    obj.totalValidOrders !== undefined ||
    obj.validOrderCount !== undefined
  );
}

function normalizeAgingBuckets(raw: unknown): BiAgingBuckets {
  const rec = asRecord(raw);
  const d0 = toNonNegInt(rec?.days0To30 ?? rec?.days_0_30 ?? rec?.bucket0To30 ?? 0);
  const d31 = toNonNegInt(rec?.days31To60 ?? rec?.days_31_60 ?? rec?.bucket31To60 ?? 0);
  const d61 = toNonNegInt(rec?.days61To90 ?? rec?.days_61_90 ?? rec?.bucket61To90 ?? 0);
  const d90 = toNonNegInt(rec?.days90Plus ?? rec?.days_90_plus ?? rec?.bucket90Plus ?? 0);
  return {
    days0To30: d0,
    days31To60: d31,
    days61To90: d61,
    days90Plus: d90,
    total: d0 + d31 + d61 + d90,
  };
}

function buildDefault4x3Heatmap(
  items: readonly BiSkuInventoryHealthItemDto[],
  canReadCosts: boolean,
): BiStrAgingHeatmapCell[] {
  const agingCols: readonly BiAgingColumnKey[] = [
    BiAgingColumnKey.D0_30,
    BiAgingColumnKey.D31_60,
    BiAgingColumnKey.D61_90,
    BiAgingColumnKey.D90_PLUS,
  ];
  const strBands: readonly BiStrBandKey[] = [
    BiStrBandKey.LOW_LT_30,
    BiStrBandKey.MID_30_70,
    BiStrBandKey.HIGH_GT_70,
  ];

  const cells = new Map<string, BiStrAgingHeatmapCell>();
  for (const agingColumn of agingCols) {
    for (const strBand of strBands) {
      const clearanceRecommended =
        strBand === BiStrBandKey.LOW_LT_30 &&
        (agingColumn === BiAgingColumnKey.D61_90 || agingColumn === BiAgingColumnKey.D90_PLUS);
      const restockUrgent =
        strBand === BiStrBandKey.HIGH_GT_70 &&
        (agingColumn === BiAgingColumnKey.D0_30 || agingColumn === BiAgingColumnKey.D31_60);
      cells.set(`${agingColumn}|${strBand}`, {
        agingColumn,
        strBand,
        skuCount: 0,
        totalUnits: 0,
        skuIds: [],
        ...(canReadCosts ? { totalInventoryValueVnd: 0 } : {}),
        clearanceRecommended,
        restockUrgent,
      });
    }
  }

  for (const item of items) {
    const strBand: BiStrBandKey =
      item.strPct < 30
        ? BiStrBandKey.LOW_LT_30
        : item.strPct <= 70
          ? BiStrBandKey.MID_30_70
          : BiStrBandKey.HIGH_GT_70;

    // Assign dominant aging column (oldest non-zero bucket has priority for dead-stock visibility)
    let agingColumn: BiAgingColumnKey = BiAgingColumnKey.D0_30;
    if (item.agingQty.days90Plus > 0) {
      agingColumn = BiAgingColumnKey.D90_PLUS;
    } else if (item.agingQty.days61To90 > 0) {
      agingColumn = BiAgingColumnKey.D61_90;
    } else if (item.agingQty.days31To60 > 0) {
      agingColumn = BiAgingColumnKey.D31_60;
    }

    const cell = cells.get(`${agingColumn}|${strBand}`);
    if (!cell) continue;
    cell.skuCount += 1;
    cell.totalUnits += Math.max(0, item.availableQty);
    cell.skuIds.push(item.skuId);
    if (canReadCosts) {
      cell.totalInventoryValueVnd =
        (cell.totalInventoryValueVnd ?? 0) + (item.avgInventoryValueVnd ?? 0);
    }
  }

  return Array.from(cells.values());
}

function formatVndSimple(amount: number): string {
  return `${new Intl.NumberFormat('en-US').format(Math.round(amount))} VND`;
}

// ============================================================================
// Stage 9B Canonical SQL BI Admin Controller (`/api/v1/admin/bi/*`)
// ============================================================================

@Controller('api/v1/admin/bi')
@UseGuards(JwtAuthGuard, AdminPortalGuard)
export class AdminStage9bBiController {
  private readonly biPnlWaterfall: BiPnlWaterfallService;

  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
    @Inject(AuditLoggerService) private readonly audit: AuditLoggerService,
    @Optional()
    @Inject(BiPnlWaterfallService)
    biPnlWaterfall?: BiPnlWaterfallService,
  ) {
    this.biPnlWaterfall =
      biPnlWaterfall ?? new BiPnlWaterfallService(this.config, this.proxy);
  }

  private buildInternalHeaders(user: JwtAccessPayload): Record<string, string> {
    return {
      'x-user-id': user.sub,
      'x-user-email': user.email,
      'x-actor-roles': user.roles.join(','),
      'x-internal-secret': this.config.internalServiceSecret,
    };
  }

  private canCallerReadCosts(user: JwtAccessPayload): boolean {
    return canReadCostPrice(user.roles, user.permissions);
  }

  /**
   * Aggregates canonical 4-Layer SQL P&L Waterfall from:
   *  - `order-rma` `/v1/internal/bi/pnl-waterfall` (unbounded SQL aggregation, ZERO pagination cap!)
   *  - `payment-promo` `/v1/internal/bi/payment-einvoice-summary`
   * with graceful fallback to `/v1/orders/reports/pnl-source` & `/v1/payments/reports/pnl-source`.
   */
  async buildCanonicalPnlWaterfall(
    rawQuery: Record<string, unknown>,
    user: JwtAccessPayload,
    correlationId: string,
  ): Promise<BiPnlWaterfallResponseDto> {
    return this.biPnlWaterfall.buildCanonicalPnlWaterfall(
      rawQuery,
      user,
      correlationId,
    );
  }

  // ============================================================================
  // 1. GET /api/v1/admin/bi/pnl-waterfall
  // ============================================================================

  @Get('pnl-waterfall')
  @RequireAnyPermission(
    Permission.ORDER_READ,
    Permission.CATALOG_PRODUCT_READ,
    Permission.INVENTORY_STOCK_READ,
    Permission.ADMIN_AUDIT_READ,
  )
  async getCanonicalPnlWaterfall(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const data = await this.buildCanonicalPnlWaterfall(query, user, correlationId);
    const envelope = createApiResponse(data, {
      correlationId,
      service: this.config.serviceName,
    });
    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).json(redactBffLayer5Fields(envelope, user.roles, user.permissions));
  }

  // ============================================================================
  // 2. GET /api/v1/admin/bi/inventory-health (6 Fashion KPIs + 4x3 Heatmap + ROP)
  // ============================================================================

  @Get('inventory-health')
  @RequireAnyPermission(
    Permission.INVENTORY_STOCK_READ,
    Permission.CATALOG_PRODUCT_READ,
    Permission.ORDER_READ,
    Permission.ADMIN_AUDIT_READ,
  )
  async getInventoryHealth(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const parsed = BiInventoryHealthQuerySchema.safeParse(query);
    if (!parsed.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Tham số truy vấn sức khỏe tồn kho BI không hợp lệ.',
          { issues: parsed.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const qs = buildCanonicalQueryString({
      ...(parsed.data as Record<string, unknown>),
      ...(query.capitalPriorityOnly !== undefined
        ? { capitalPriorityOnly: query.capitalPriorityOnly }
        : {}),
      ...(query.refresh !== undefined ? { refresh: query.refresh } : {}),
    });
    const canReadCosts = this.canCallerReadCosts(user);

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.inventoryServiceUrl}/v1/internal/bi/inventory-health${qs ? `?${qs}` : ''}`,
      req,
      correlationId,
      timeoutMs: 12_000,
      extraHeaders: this.buildInternalHeaders(user),
    });

    const dataObj = upstream.ok ? extractDataObject(upstream.body) : null;
    const rawItems = Array.isArray(dataObj?.items)
      ? (dataObj.items as unknown[])
      : extractDataList(upstream.body);

    const items: BiSkuInventoryHealthItemDto[] = [];
    for (const rawEntry of rawItems) {
      const rec = asRecord(rawEntry);
      if (!rec) continue;
      const skuId = String(rec.skuId ?? rec.sku_id ?? '').trim();
      const skuCode = String(rec.skuCode ?? rec.sku_code ?? skuId).trim();
      if (!skuId && !skuCode) continue;

      const agingQty = normalizeAgingBuckets(
        rec.agingQty ?? {
          days0To30: rec.agingQty0To30 ?? rec.aging_qty_0_30 ?? 0,
          days31To60: rec.agingQty31To60 ?? rec.aging_qty_31_60 ?? 0,
          days61To90: rec.agingQty61To90 ?? rec.aging_qty_61_90 ?? 0,
          days90Plus: rec.agingQty90Plus ?? rec.aging_qty_90_plus ?? 0,
        },
      );
      const agingValue = normalizeAgingBuckets(
        rec.agingValue ?? {
          days0To30: rec.agingValue0To30Vnd ?? rec.aging_value_0_30_vnd ?? 0,
          days31To60: rec.agingValue31To60Vnd ?? rec.aging_value_31_60_vnd ?? 0,
          days61To90: rec.agingValue61To90Vnd ?? rec.aging_value_61_90_vnd ?? 0,
          days90Plus: rec.agingValue90PlusVnd ?? rec.aging_value_90_plus_vnd ?? 0,
        },
      );

      const rawGmroi = toFiniteNumber(rec.gmroi, 0);
      const gmroiBand =
        typeof rec.gmroiBand === 'string' &&
        ['EXCELLENT', 'HEALTHY', 'WATCH', 'LOW'].includes(rec.gmroiBand)
          ? (rec.gmroiBand as BiSkuInventoryHealthItemDto['gmroiBand'])
          : classifyGmroiBand(rawGmroi);

      const availableQty = toNonNegInt(rec.availableQty ?? rec.available_qty ?? 0);
      const ropUnits = toNonNegInt(rec.ropUnits ?? rec.rop_units ?? 0);
      const strPct = Math.min(100, Math.max(0, round2(toFiniteNumber(rec.strPct ?? rec.str_pct, 0))));
      const aging61Plus = agingQty.days61To90 + agingQty.days90Plus;

      const item: BiSkuInventoryHealthItemDto = {
        skuId: skuId || skuCode,
        skuCode: skuCode || skuId,
        ...(typeof rec.productId === 'string' ? { productId: rec.productId } : {}),
        ...(typeof rec.productName === 'string' ? { productName: rec.productName } : {}),
        categoryId: typeof rec.categoryId === 'string' ? rec.categoryId : null,
        categoryName: typeof rec.categoryName === 'string' ? rec.categoryName : null,
        seasonalCollectionId:
          typeof rec.seasonalCollectionId === 'string' ? rec.seasonalCollectionId : null,
        supplierId: typeof rec.supplierId === 'string' ? rec.supplierId : null,
        supplierName: typeof rec.supplierName === 'string' ? rec.supplierName : null,
        ...(typeof rec.sizeCode === 'string' ? { sizeCode: rec.sizeCode } : {}),
        warehouseCode:
          typeof rec.warehouseCode === 'string' && rec.warehouseCode.trim()
            ? rec.warehouseCode.trim()
            : 'ALL',
        strPct,
        inventoryTurnover: Math.max(
          0,
          round2(toFiniteNumber(rec.inventoryTurnover ?? rec.inventory_turnover, 0)),
        ),
        doiDays:
          rec.doiDays === null || rec.doi_days === null
            ? null
            : Math.max(0, round2(toFiniteNumber(rec.doiDays ?? rec.doi_days, 0))),
        agingQty,
        gmroiBand,
        capitalPriority:
          typeof rec.capitalPriority === 'boolean'
            ? rec.capitalPriority
            : rawGmroi >= 2.5,
        ropUnits,
        sigmaDailyDemand: Math.max(
          0,
          round2(toFiniteNumber(rec.sigmaDailyDemand ?? rec.sigma_daily_demand, 0)),
        ),
        avgDailySales: Math.max(
          0,
          round2(toFiniteNumber(rec.avgDailySales ?? rec.avg_daily_sales, 0)),
        ),
        leadTimeDays: Math.max(1, toInt(rec.leadTimeDays ?? rec.lead_time_days, 7)),
        zScore: toFiniteNumber(rec.zScore ?? rec.z_score, 1.65),
        availableQty,
        onHandQty: toNonNegInt(rec.onHandQty ?? rec.on_hand_qty ?? availableQty),
        inTransitQty: toNonNegInt(rec.inTransitQty ?? rec.in_transit_qty ?? 0),
        openPoQty: toNonNegInt(rec.openPoQty ?? rec.open_po_qty ?? 0),
        unitsSoldPeriod: toNonNegInt(rec.unitsSoldPeriod ?? rec.units_sold_period ?? 0),
        belowRop:
          typeof rec.belowRop === 'boolean' ? rec.belowRop : availableQty <= ropUnits,
        deadStockClearanceCandidate:
          typeof rec.deadStockClearanceCandidate === 'boolean'
            ? rec.deadStockClearanceCandidate
            : aging61Plus > 0 && strPct < 30,
        ...(rec.retailPriceVnd !== undefined
          ? { retailPriceVnd: toNonNegInt(rec.retailPriceVnd) }
          : {}),
        ...(rec.salePriceVnd !== undefined
          ? { salePriceVnd: toNonNegInt(rec.salePriceVnd) }
          : {}),
        ...(typeof rec.updatedAt === 'string' ? { updatedAt: rec.updatedAt } : {}),
      };

      if (canReadCosts) {
        item.agingValue = agingValue;
        item.agingValue0To30Vnd = agingValue.days0To30;
        item.agingValue31To60Vnd = agingValue.days31To60;
        item.agingValue61To90Vnd = agingValue.days61To90;
        item.agingValue90PlusVnd = agingValue.days90Plus;
        item.gmroi = round2(rawGmroi);
        if (rec.weightedAvgCostVnd !== undefined || rec.weighted_avg_cost_vnd !== undefined) {
          item.weightedAvgCostVnd = toNonNegInt(
            rec.weightedAvgCostVnd ?? rec.weighted_avg_cost_vnd,
          );
        }
        if (rec.avgInventoryValueVnd !== undefined || rec.avg_inventory_value_vnd !== undefined) {
          item.avgInventoryValueVnd = toNonNegInt(
            rec.avgInventoryValueVnd ?? rec.avg_inventory_value_vnd,
          );
        }
        if (rec.annualizedCogsVnd !== undefined || rec.annualized_cogs_vnd !== undefined) {
          item.annualizedCogsVnd = toNonNegInt(
            rec.annualizedCogsVnd ?? rec.annualized_cogs_vnd,
          );
        }
        if (rec.grossProfitVnd !== undefined || rec.gross_profit_vnd !== undefined) {
          item.grossProfitVnd = toInt(rec.grossProfitVnd ?? rec.gross_profit_vnd);
        }
      }

      items.push(item);
    }

    const totalSkus = items.length;
    const totalAvailableQty = items.reduce((s, i) => s + i.availableQty, 0);
    const totalInTransitQty = items.reduce((s, i) => s + i.inTransitQty, 0);
    const totalOpenPoQty = items.reduce((s, i) => s + i.openPoQty, 0);
    const avgStrPct =
      totalSkus > 0
        ? round2(items.reduce((s, i) => s + i.strPct, 0) / totalSkus)
        : 0;
    const avgTurnover =
      totalSkus > 0
        ? round2(items.reduce((s, i) => s + i.inventoryTurnover, 0) / totalSkus)
        : 0;
    const validDois = items
      .map((i) => i.doiDays)
      .filter((d): d is number => d !== null && Number.isFinite(d));
    const avgDoiDays =
      validDois.length > 0
        ? round2(validDois.reduce((s, d) => s + d, 0) / validDois.length)
        : null;

    const agingTotalsQty: BiAgingBuckets = {
      days0To30: items.reduce((s, i) => s + i.agingQty.days0To30, 0),
      days31To60: items.reduce((s, i) => s + i.agingQty.days31To60, 0),
      days61To90: items.reduce((s, i) => s + i.agingQty.days61To90, 0),
      days90Plus: items.reduce((s, i) => s + i.agingQty.days90Plus, 0),
      total: items.reduce((s, i) => s + (i.agingQty.total ?? 0), 0),
    };

    const agingTotalsValue: BiAgingBuckets | undefined = canReadCosts
      ? {
          days0To30: items.reduce((s, i) => s + (i.agingValue?.days0To30 ?? 0), 0),
          days31To60: items.reduce((s, i) => s + (i.agingValue?.days31To60 ?? 0), 0),
          days61To90: items.reduce((s, i) => s + (i.agingValue?.days61To90 ?? 0), 0),
          days90Plus: items.reduce((s, i) => s + (i.agingValue?.days90Plus ?? 0), 0),
          total: items.reduce((s, i) => s + (i.agingValue?.total ?? 0), 0),
        }
      : undefined;

    const rawSummary = asRecord(dataObj?.summary);
    const summaryGmroiRaw = toFiniteNumber(
      rawSummary?.gmroi,
      totalSkus > 0
        ? items.reduce((s, i) => s + (i.gmroi ?? 0), 0) / totalSkus
        : 0,
    );
    const summaryGmroiBand =
      typeof rawSummary?.gmroiBand === 'string' &&
      ['EXCELLENT', 'HEALTHY', 'WATCH', 'LOW'].includes(rawSummary.gmroiBand)
        ? (rawSummary.gmroiBand as BiSkuInventoryHealthItemDto['gmroiBand'])
        : classifyGmroiBand(summaryGmroiRaw);

    const upstreamHeatmap = Array.isArray(dataObj?.heatmap)
      ? (dataObj.heatmap as BiStrAgingHeatmapCell[])
      : null;
    const heatmap =
      upstreamHeatmap && upstreamHeatmap.length === 12
        ? upstreamHeatmap
        : buildDefault4x3Heatmap(items, canReadCosts);

    const responseData: BiInventoryHealthResponseDto = {
      periodDays: toNonNegInt(dataObj?.periodDays ?? parsed.data.periodDays ?? 30) || 30,
      costDataRedacted: !canReadCosts,
      summary: {
        totalSkus: toNonNegInt(rawSummary?.totalSkus ?? totalSkus),
        totalAvailableQty: toNonNegInt(rawSummary?.totalAvailableQty ?? totalAvailableQty),
        totalInTransitQty: toNonNegInt(rawSummary?.totalInTransitQty ?? totalInTransitQty),
        totalOpenPoQty: toNonNegInt(rawSummary?.totalOpenPoQty ?? totalOpenPoQty),
        avgStrPct: round2(toFiniteNumber(rawSummary?.avgStrPct, avgStrPct)),
        avgTurnover: round2(toFiniteNumber(rawSummary?.avgTurnover, avgTurnover)),
        avgDoiDays:
          rawSummary?.avgDoiDays !== undefined
            ? rawSummary.avgDoiDays === null
              ? null
              : round2(toFiniteNumber(rawSummary.avgDoiDays, 0))
            : avgDoiDays,
        belowRopCount: toNonNegInt(
          rawSummary?.belowRopCount ?? items.filter((i) => i.belowRop).length,
        ),
        deadStockCandidateCount: toNonNegInt(
          rawSummary?.deadStockCandidateCount ??
            items.filter((i) => i.deadStockClearanceCandidate).length,
        ),
        capitalPriorityCount: toNonNegInt(
          rawSummary?.capitalPriorityCount ?? items.filter((i) => i.capitalPriority).length,
        ),
        gmroiBand: summaryGmroiBand,
        ...(canReadCosts
          ? {
              totalInventoryValueVnd: toNonNegInt(
                rawSummary?.totalInventoryValueVnd ??
                  items.reduce((s, i) => s + (i.avgInventoryValueVnd ?? 0), 0),
              ),
              gmroi: round2(summaryGmroiRaw),
            }
          : {}),
      },
      agingTotalsQty,
      ...(agingTotalsValue ? { agingValue: agingTotalsValue } : {}),
      heatmap,
      items,
      ...(typeof dataObj?.refreshedAt === 'string'
        ? { refreshedAt: dataObj.refreshedAt }
        : {}),
      generatedAt: new Date().toISOString(),
    };

    const envelope = createApiResponse(responseData, {
      correlationId,
      service: this.config.serviceName,
    });
    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).json(redactBffLayer5Fields(envelope, user.roles, user.permissions));
  }

  // ============================================================================
  // 3. GET /api/v1/admin/bi/supplier-profitability
  // ============================================================================

  @Get('supplier-profitability')
  @RequireAnyPermission(
    Permission.INVENTORY_PO_READ,
    Permission.INVENTORY_STOCK_READ,
    Permission.CATALOG_PRODUCT_READ,
    Permission.ORDER_READ,
    Permission.ADMIN_AUDIT_READ,
  )
  async getSupplierProfitability(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const qs = buildCanonicalQueryString(query);
    const canReadCosts = this.canCallerReadCosts(user);

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.inventoryServiceUrl}/v1/internal/bi/supplier-profitability${qs ? `?${qs}` : ''}`,
      req,
      correlationId,
      timeoutMs: 12_000,
      extraHeaders: this.buildInternalHeaders(user),
    });

    const dataObj = upstream.ok ? extractDataObject(upstream.body) : null;
    const rawItems = Array.isArray(dataObj?.items)
      ? (dataObj.items as unknown[])
      : extractDataList(upstream.body);

    const items: BiSupplierProfitabilityItemDto[] = [];
    for (const rawEntry of rawItems) {
      const rec = asRecord(rawEntry);
      if (!rec) continue;
      const supplierId = String(rec.supplierId ?? rec.supplier_id ?? '').trim();
      if (!supplierId) continue;

      const rawGmroi = toFiniteNumber(rec.supplierGmroi ?? rec.supplier_gmroi ?? rec.gmroi, 0);
      const gmroiBand =
        typeof rec.gmroiBand === 'string' &&
        ['EXCELLENT', 'HEALTHY', 'WATCH', 'LOW'].includes(rec.gmroiBand)
          ? (rec.gmroiBand as BiSupplierProfitabilityItemDto['gmroiBand'])
          : classifyGmroiBand(rawGmroi);

      const entry: BiSupplierProfitabilityItemDto = {
        supplierId,
        ...(typeof rec.supplierCode === 'string' ? { supplierCode: rec.supplierCode } : {}),
        supplierName:
          String(rec.supplierName ?? rec.supplier_name ?? rec.name ?? supplierId).trim() ||
          supplierId,
        ...(typeof rec.slaTier === 'string' && ['A', 'B', 'C', 'D'].includes(rec.slaTier)
          ? { slaTier: rec.slaTier as BiSupplierProfitabilityItemDto['slaTier'] }
          : {}),
        totalPos: toNonNegInt(rec.totalPos ?? rec.total_pos ?? 0),
        totalGrnCount: toNonNegInt(rec.totalGrnCount ?? rec.total_grn_count ?? 0),
        totalRtvCount: toNonNegInt(rec.totalRtvCount ?? rec.total_rtv_count ?? 0),
        onTimeInFullPct: Math.min(
          100,
          Math.max(0, round2(toFiniteNumber(rec.onTimeInFullPct ?? rec.on_time_in_full_pct, 100))),
        ),
        qcDefectRatePct: Math.min(
          100,
          Math.max(0, round2(toFiniteNumber(rec.qcDefectRatePct ?? rec.qc_defect_rate_pct, 0))),
        ),
        avgLeadTimeDays: Math.max(
          0,
          round2(toFiniteNumber(rec.avgLeadTimeDays ?? rec.avg_lead_time_days, 7)),
        ),
        unitsSold: toNonNegInt(rec.unitsSold ?? rec.units_sold ?? 0),
        netRevenueVnd: toInt(rec.netRevenueVnd ?? rec.net_revenue_vnd ?? 0),
        gmroiBand,
        capitalPriority:
          typeof rec.capitalPriority === 'boolean'
            ? rec.capitalPriority
            : rawGmroi >= 2.5,
        ...(typeof rec.updatedAt === 'string' ? { updatedAt: rec.updatedAt } : {}),
      };

      if (canReadCosts) {
        entry.totalPoValueVnd = toNonNegInt(rec.totalPoValueVnd ?? rec.total_po_value_vnd ?? 0);
        entry.totalGrnValueVnd = toNonNegInt(rec.totalGrnValueVnd ?? rec.total_grn_value_vnd ?? 0);
        entry.totalLandedCostVnd = toNonNegInt(
          rec.totalLandedCostVnd ?? rec.total_landed_cost_vnd ?? 0,
        );
        entry.totalRtvValueVnd = toNonNegInt(rec.totalRtvValueVnd ?? rec.total_rtv_value_vnd ?? 0);
        entry.debitOffsetVnd = toNonNegInt(rec.debitOffsetVnd ?? rec.debit_offset_vnd ?? 0);
        entry.apBalanceDueVnd = toNonNegInt(rec.apBalanceDueVnd ?? rec.ap_balance_due_vnd ?? 0);
        entry.avgInventoryValueVnd = toNonNegInt(
          rec.avgInventoryValueVnd ?? rec.avg_inventory_value_vnd ?? 0,
        );
        entry.realizedCogsVnd = toNonNegInt(rec.realizedCogsVnd ?? rec.realized_cogs_vnd ?? 0);
        entry.grossProfitVnd = toInt(
          rec.grossProfitVnd ?? rec.gross_profit_vnd ?? entry.netRevenueVnd - entry.realizedCogsVnd,
        );
        entry.grossMarginPct = toPct(entry.grossProfitVnd, entry.netRevenueVnd);
        entry.supplierGmroi = round2(rawGmroi);
      }

      items.push(entry);
    }

    const responseData: BiSupplierProfitabilityResponseDto = {
      costDataRedacted: !canReadCosts,
      totalSuppliers: items.length,
      items,
      ...(typeof dataObj?.refreshedAt === 'string'
        ? { refreshedAt: dataObj.refreshedAt }
        : {}),
      generatedAt: new Date().toISOString(),
    };

    const envelope = createApiResponse(responseData, {
      correlationId,
      service: this.config.serviceName,
    });
    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).json(redactBffLayer5Fields(envelope, user.roles, user.permissions));
  }

  // ============================================================================
  // 4. GET /api/v1/admin/bi/roas-attribution
  // ============================================================================

  @Get('roas-attribution')
  @RequireAnyPermission(
    Permission.MARKETING_CAMPAIGN_MANAGE,
    Permission.ORDER_READ,
    Permission.CATALOG_PRODUCT_READ,
    Permission.ADMIN_AUDIT_READ,
  )
  async getRoasAttribution(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const qs = buildCanonicalQueryString(query);
    const internalHeaders = this.buildInternalHeaders(user);
    const canReadCosts = this.canCallerReadCosts(user);

    const [attrRes, pnlData] = await Promise.all([
      this.proxy.request({
        method: 'GET',
        url: `${this.config.paymentPromoServiceUrl}/v1/analytics/attribution${qs ? `?${qs}` : ''}`,
        req,
        correlationId,
        timeoutMs: 10_000,
        extraHeaders: internalHeaders,
      }),
      this.buildCanonicalPnlWaterfall(query, user, correlationId),
    ]);

    const attrObj = attrRes.ok ? extractDataObject(attrRes.body) : null;
    const totalClicks = toNonNegInt(attrObj?.totalClicks ?? attrObj?.clicks ?? 0);
    const totalAttributedOrders = toNonNegInt(
      attrObj?.totalAttributedOrders ?? attrObj?.attributedOrders ?? 0,
    );
    const totalAttributedRevenueVnd = toNonNegInt(
      attrObj?.totalAttributedRevenueVnd ??
        attrObj?.attributedRevenueVnd ??
        pnlData.netRevenueVnd,
    );
    const totalMarketingSpendVnd = toNonNegInt(
      attrObj?.totalCommissionVnd ??
        attrObj?.affiliateCommissionVnd ??
        attrObj?.totalMarketingSpendVnd ??
        pnlData.affiliateMarketingCostVnd ??
        0,
    );

    const roas =
      totalMarketingSpendVnd > 0
        ? round2(totalAttributedRevenueVnd / totalMarketingSpendVnd)
        : 0;
    const poas =
      canReadCosts && totalMarketingSpendVnd > 0 && pnlData.grossProfitVnd !== undefined
        ? round2(pnlData.grossProfitVnd / totalMarketingSpendVnd)
        : undefined;

    const sanitizeAttributionList = (raw: unknown): unknown[] => {
      if (!Array.isArray(raw)) return [];
      if (canReadCosts) return raw;
      return raw.map((item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
        const copy = { ...(item as Record<string, unknown>) };
        delete copy.commissionVnd;
        delete copy.commission_vnd;
        delete copy.spendVnd;
        delete copy.spend_vnd;
        delete copy.cacVnd;
        delete copy.cac_vnd;
        return copy;
      });
    };

    const rawByAffiliate =
      attrObj?.byAffiliate ?? attrObj?.byKol ?? attrObj?.affiliates;

    const payload: Record<string, unknown> = {
      dateFrom: pnlData.dateFrom,
      dateTo: pnlData.dateTo,
      costDataRedacted: !canReadCosts,
      summary: {
        totalClicks,
        totalAttributedOrders,
        totalAttributedRevenueVnd,
        gmvVnd: pnlData.gmvVnd,
        netRevenueVnd: pnlData.netRevenueVnd,
        conversionRatePct: toPct(totalAttributedOrders, totalClicks),
        roas,
        ...(canReadCosts
          ? {
              affiliateMarketingCostVnd: totalMarketingSpendVnd,
              grossProfitVnd: pnlData.grossProfitVnd ?? 0,
              contributionMarginVnd: pnlData.contributionMarginVnd ?? 0,
              poas: poas ?? 0,
            }
          : {}),
      },
      bySource: sanitizeAttributionList(attrObj?.bySource),
      byCampaign: sanitizeAttributionList(attrObj?.byCampaign),
      byAffiliate: sanitizeAttributionList(rawByAffiliate),
      byChannel: pnlData.byChannel ?? [],
      generatedAt: new Date().toISOString(),
    };

    const envelope = createApiResponse(payload, {
      correlationId,
      service: this.config.serviceName,
    });
    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).json(redactBffLayer5Fields(envelope, user.roles, user.permissions));
  }

  // ============================================================================
  // 5. GET /api/v1/admin/bi/nhap-ai-inputs (Feeds NHAP_AI v2 w/ Real MOQ + WAC + KPIs)
  // ============================================================================

  @Get('nhap-ai-inputs')
  @RequireAnyPermission(
    Permission.INVENTORY_STOCK_READ,
    Permission.INVENTORY_PO_READ,
    Permission.CATALOG_PRODUCT_READ,
    Permission.ADMIN_AUDIT_READ,
  )
  async getNhapAiInputs(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const qs = buildCanonicalQueryString(query);
    const internalHeaders = this.buildInternalHeaders(user);
    const canReadCosts = this.canCallerReadCosts(user);

    const [invRes, tryonRes] = await Promise.all([
      this.proxy.request({
        method: 'GET',
        url: `${this.config.inventoryServiceUrl}/v1/internal/bi/nhap-ai-inputs${qs ? `?${qs}` : ''}`,
        req,
        correlationId,
        timeoutMs: 12_000,
        extraHeaders: internalHeaders,
      }),
      this.proxy
        .request({
          method: 'GET',
          url: `${this.config.aiTryonServiceUrl}/v1/tryon/demand-signals?periodDays=14&limit=100`,
          correlationId,
          timeoutMs: 4_000,
          extraHeaders: internalHeaders,
        })
        .catch(() => null),
    ]);

    // Index Zero-PII Try-On v2 demand signals by skuId / skuCode / productId
    const tryonBySkuId = new Map<string, Record<string, unknown>>();
    const tryonBySkuCode = new Map<string, Record<string, unknown>>();
    if (tryonRes?.ok) {
      const tryonObj = extractDataObject(tryonRes.body);
      const rawSignals = Array.isArray(tryonObj?.signals)
        ? (tryonObj.signals as unknown[])
        : extractDataList(tryonRes.body);
      for (const sig of rawSignals) {
        const rec = asRecord(sig);
        if (!rec) continue;
        const sid = typeof rec.skuId === 'string' ? rec.skuId.trim() : '';
        const scode = typeof rec.skuCode === 'string' ? rec.skuCode.trim().toUpperCase() : '';
        if (sid) tryonBySkuId.set(sid, rec);
        if (scode) tryonBySkuCode.set(scode, rec);
      }
    }

    const invObj = invRes.ok ? extractDataObject(invRes.body) : null;
    const rawItems = Array.isArray(invObj?.items)
      ? (invObj.items as unknown[])
      : extractDataList(invRes.body);

    const enrichedItems = rawItems
      .map((raw) => {
        const rec = asRecord(raw);
        if (!rec) return null;
        const skuId = String(rec.skuId ?? rec.sku_id ?? '').trim();
        const skuCode = String(rec.skuCode ?? rec.sku_code ?? skuId).trim();
        const tryonSig =
          (skuId ? tryonBySkuId.get(skuId) : undefined) ??
          (skuCode ? tryonBySkuCode.get(skuCode.toUpperCase()) : undefined);

        const rawGmroi = toFiniteNumber(rec.gmroi, 0);
        const gmroiBand =
          typeof rec.gmroiBand === 'string' &&
          ['EXCELLENT', 'HEALTHY', 'WATCH', 'LOW'].includes(rec.gmroiBand)
            ? rec.gmroiBand
            : classifyGmroiBand(rawGmroi);

        return {
          ...rec,
          skuId: skuId || skuCode,
          skuCode: skuCode || skuId,
          gmroiBand,
          capitalPriority:
            typeof rec.capitalPriority === 'boolean' ? rec.capitalPriority : rawGmroi >= 2.5,
          tryonCount7d: toNonNegInt(
            rec.tryonCount7d ?? tryonSig?.tryonCount7d ?? tryonSig?.tryOnSessions ?? 0,
          ),
          tryonToCartRatePct: round2(
            toFiniteNumber(
              rec.tryonToCartRatePct ??
                tryonSig?.tryonToCartRatePct ??
                tryonSig?.tryOnToCartRatePct,
              0,
            ),
          ),
          tryonToOrderRatePct: round2(
            toFiniteNumber(
              rec.tryonToOrderRatePct ?? tryonSig?.tryonToOrderRatePct,
              0,
            ),
          ),
          tryonVelocityMultiplier: Math.max(
            1,
            Math.min(
              2.5,
              round2(
                toFiniteNumber(
                  rec.tryonVelocityMultiplier ?? tryonSig?.tryonVelocityMultiplier,
                  1,
                ),
              ),
            ),
          ),
          unmetDemandCount: toNonNegInt(
            rec.unmetDemandCount ?? tryonSig?.unmetDemandCount ?? 0,
          ),
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    const payload = {
      modelVersion: 'NHAP_AI_V2' as const,
      costDataRedacted: !canReadCosts,
      truncated: false as const,
      total: enrichedItems.length,
      totalItems: enrichedItems.length,
      belowRopItems: enrichedItems.filter(
        (item) => Boolean((item as Record<string, unknown>).belowRop),
      ).length,
      deadStockItems: enrichedItems.filter(
        (item) => Boolean((item as Record<string, unknown>).deadStockClearanceCandidate),
      ).length,
      items: enrichedItems,
      generatedAt: new Date().toISOString(),
    };

    const envelope = createApiResponse(payload, {
      correlationId,
      service: this.config.serviceName,
    });
    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).json(redactBffLayer5Fields(envelope, user.roles, user.permissions));
  }

  // ============================================================================
  // 6. POST /api/v1/admin/bi/refresh (Concurrent MV/Fact Refresh + Audit Log)
  // ============================================================================

  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @RequireAnyPermission(
    Permission.ORDER_READ,
    Permission.INVENTORY_STOCK_READ,
    Permission.ADMIN_AUDIT_READ,
  )
  async refreshBiFacts(
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const internalHeaders = this.buildInternalHeaders(user);
    const startedAtMs = Date.now();

    const [orderRefreshRes, inventoryRefreshRes] = await Promise.all([
      this.proxy.request({
        method: 'POST',
        url: `${this.config.orderRmaServiceUrl}/v1/internal/bi/refresh`,
        req,
        body: { actorId: user.sub, actorEmail: user.email },
        correlationId,
        timeoutMs: 25_000,
        extraHeaders: internalHeaders,
      }),
      this.proxy.request({
        method: 'POST',
        url: `${this.config.inventoryServiceUrl}/v1/internal/bi/refresh`,
        req,
        body: { actorId: user.sub, actorEmail: user.email },
        correlationId,
        timeoutMs: 25_000,
        extraHeaders: internalHeaders,
      }),
    ]);

    const refreshedAt = new Date().toISOString();
    const durationMs = Math.max(0, Date.now() - startedAtMs);

    const auditPayload = {
      orderRmaOk: orderRefreshRes.ok,
      orderRmaStatus: orderRefreshRes.status,
      inventoryOk: inventoryRefreshRes.ok,
      inventoryStatus: inventoryRefreshRes.status,
      durationMs,
      refreshedAt,
    };

    const auditLogId = await this.audit.record({
      actorId: user.sub,
      actorEmail: user.email,
      action: 'BI_FACTS_REFRESHED',
      resourceType: 'bi_materialized_views',
      resourceId: 'canonical_bi_facts',
      beforeJsonb: null,
      afterJsonb: auditPayload,
      correlationId,
      ipAddress: this.proxy.extractClientIp(req),
    });

    const envelope = createApiResponse(
      {
        refreshed: orderRefreshRes.ok || inventoryRefreshRes.ok,
        refreshedAt,
        durationMs,
        auditLogId,
        orderRma: {
          ok: orderRefreshRes.ok,
          status: orderRefreshRes.status,
          details: orderRefreshRes.ok ? extractDataObject(orderRefreshRes.body) : null,
        },
        inventory: {
          ok: inventoryRefreshRes.ok,
          status: inventoryRefreshRes.status,
          details: inventoryRefreshRes.ok ? extractDataObject(inventoryRefreshRes.body) : null,
        },
      },
      {
        correlationId,
        service: this.config.serviceName,
      },
    );

    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).json(redactBffLayer5Fields(envelope, user.roles, user.permissions));
  }

  // ============================================================================
  // 7. GET /api/v1/admin/bi/export (?scope=pnl|inventory_health|ap_payables|einvoices&format=csv|xlsx|pdf)
  // ============================================================================

  private hasCallerPermission(user: JwtAccessPayload, permission: Permission): boolean {
    return (
      user.roles.includes(Role.SUPER_ADMIN) ||
      (Array.isArray(user.permissions) && user.permissions.includes(permission))
    );
  }

  private resolveBiExportScopePermission(rawScope: string): Permission | null {
    switch (rawScope) {
      case 'einvoices':
        return Permission.EINVOICE_READ;
      case 'po':
      case 'procurement':
      case 'ap_payables':
        return Permission.INVENTORY_PO_READ;
      case 'orders':
        return Permission.ORDER_READ;
      case 'inventory':
      case 'inventory_ledger':
      case 'inventory_health':
        return Permission.INVENTORY_STOCK_READ;
      default:
        return null;
    }
  }

  @Get('export')
  @RequireAnyPermission(
    Permission.ORDER_READ,
    Permission.INVENTORY_STOCK_READ,
    Permission.INVENTORY_PO_READ,
    Permission.EINVOICE_READ,
    Permission.ADMIN_AUDIT_READ,
  )
  async exportBiReport(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const rawScopeInput =
      typeof query.scope === 'string' ? query.scope.trim().toLowerCase() : '';
    const canonicalScope =
      rawScopeInput === 'inventory' ? 'inventory_ledger' : rawScopeInput;
    const requiredScopePerm = this.resolveBiExportScopePermission(canonicalScope);
    if (requiredScopePerm && !this.hasCallerPermission(user, requiredScopePerm)) {
      res.status(HttpStatus.FORBIDDEN).json(
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          `Tài khoản không có quyền xuất báo cáo BI cho phạm vi "${rawScopeInput}" (yêu cầu quyền ${requiredScopePerm}).`,
          {
            scope: rawScopeInput,
            requiredPermission: requiredScopePerm,
            roles: user.roles,
          },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const validBiScopes = [
      'pnl',
      'inventory_health',
      'ap_payables',
      'einvoices',
      'orders',
      'inventory_ledger',
    ] as const;
    type ExtendedBiScope = (typeof validBiScopes)[number];
    const isExtendedBiScope = (s: string): s is ExtendedBiScope =>
      (validBiScopes as readonly string[]).includes(s);

    const parsedFormat = BiExportFormatSchema.safeParse(
      typeof query.format === 'string'
        ? query.format.trim().toLowerCase()
        : BiExportFormat.CSV,
    );
    const { scope: _ignoreScope, format: _ignoreFmt, q, status, ...baseFilters } = query;
    const baseParsed = BiExportQuerySchema.safeParse({
      ...baseFilters,
      scope: 'pnl',
      format: BiExportFormat.CSV,
    });
    if (!isExtendedBiScope(canonicalScope) || !parsedFormat.success || !baseParsed.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Tham số xuất báo cáo BI không hợp lệ (scope: pnl|inventory_health|ap_payables|einvoices|orders|inventory_ledger, format: csv|xlsx|pdf).',
          {
            issues: !parsedFormat.success
              ? parsedFormat.error.issues
              : !baseParsed.success
                ? baseParsed.error.issues
                : [{ path: ['scope'], message: 'Invalid scope' }],
          },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const scope: ExtendedBiScope = canonicalScope;
    const format = parsedFormat.data;
    const { scope: _unusedS, format: _unusedF, ...validatedFilters } = baseParsed.data;
    const filterRest: Record<string, unknown> = {
      ...validatedFilters,
      ...(typeof q === 'string' && q.trim() ? { q: q.trim() } : {}),
      ...(typeof status === 'string' && status.trim() ? { status: status.trim() } : {}),
    };
    const dataset = await this.buildExportDataset(
      scope,
      filterRest,
      req,
      user,
      correlationId,
    );
    const maskedDataset: BiExportDataset = user.roles.includes(Role.SUPER_ADMIN)
      ? dataset
      : {
          ...dataset,
          rows: projectChatProofAndOrderByRole(dataset.rows, user.roles, {
            preserveRoleCostAccess: true,
          }),
        };

    const rendered = renderBiAccountingExport(
      maskedDataset,
      format,
      user.roles,
      user.permissions,
    );

    res.setHeader('Content-Type', rendered.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${rendered.filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-BI-Layer5-Redacted', String(rendered.redacted));
    res.status(HttpStatus.OK).send(rendered.buffer);
  }

  private async buildExportDataset(
    scope:
      | 'pnl'
      | 'inventory_health'
      | 'ap_payables'
      | 'einvoices'
      | 'orders'
      | 'inventory_ledger',
    filters: Record<string, unknown>,
    req: Request,
    user: JwtAccessPayload,
    correlationId: string,
  ): Promise<BiExportDataset> {
    const internalHeaders = this.buildInternalHeaders(user);
    const qs = buildCanonicalQueryString(filters);

    if (scope === 'pnl') {
      const pnl = await this.buildCanonicalPnlWaterfall(filters, user, correlationId);
      const columns: BiExportColumnSpec[] = [
        { key: 'date', label: 'Ngay' },
        { key: 'validOrderCount', label: 'Don hop le', numeric: true },
        { key: 'unitsSold', label: 'So luong ban', numeric: true },
        { key: 'gmvVnd', label: 'GMV (VND)', numeric: true },
        { key: 'voucherDiscountVnd', label: 'Giam Voucher (VND)', numeric: true },
        { key: 'comboDiscountVnd', label: 'Giam Combo (VND)', numeric: true },
        { key: 'loyaltyDiscountVnd', label: 'Diem Loyalty (VND)', numeric: true },
        { key: 'rmaRefundVnd', label: 'Hoan RMA (VND)', numeric: true },
        { key: 'netRevenueVnd', label: 'Doanh thu thuan (VND)', numeric: true },
        { key: 'realizedCogsVnd', label: 'Realized COGS (VND)', numeric: true, costRestricted: true },
        { key: 'grossProfitVnd', label: 'Gross Profit (VND)', numeric: true, costRestricted: true },
        { key: 'grossMarginPct', label: 'Gross Margin (%)', numeric: true, costRestricted: true },
        { key: 'shippingSubsidyVnd', label: 'Tro gia Ship (VND)', numeric: true, costRestricted: true },
        { key: 'gatewayFeeVnd', label: 'Phi cong TT (VND)', numeric: true, costRestricted: true },
        { key: 'packagingCostTotalVnd', label: 'Bao bi (VND)', numeric: true, costRestricted: true },
        { key: 'affiliateMarketingCostVnd', label: 'Affiliate/KOL (VND)', numeric: true, costRestricted: true },
        { key: 'rmaShrinkageLossVnd', label: 'Hao hut RMA (VND)', numeric: true, costRestricted: true },
        { key: 'contributionMarginVnd', label: 'Contribution Margin (VND)', numeric: true, costRestricted: true },
        { key: 'contributionMarginPct', label: 'Contribution Margin (%)', numeric: true, costRestricted: true },
      ];

      const rows: Record<string, unknown>[] =
        pnl.dailySeries.length > 0
          ? pnl.dailySeries.map((pt) => ({ ...pt }))
          : [
              {
                date: `${pnl.dateFrom}..${pnl.dateTo}`,
                validOrderCount: pnl.totalValidOrders,
                unitsSold: pnl.totalUnitsSold,
                gmvVnd: pnl.gmvVnd,
                voucherDiscountVnd: pnl.voucherDiscountVnd,
                comboDiscountVnd: pnl.comboDiscountVnd,
                loyaltyDiscountVnd: pnl.loyaltyDiscountVnd,
                rmaRefundVnd: pnl.rmaRefundVnd,
                netRevenueVnd: pnl.netRevenueVnd,
                ...(pnl.realizedCogsVnd !== undefined
                  ? {
                      realizedCogsVnd: pnl.realizedCogsVnd,
                      grossProfitVnd: pnl.grossProfitVnd,
                      grossMarginPct: pnl.grossMarginPct,
                      shippingSubsidyVnd: pnl.shippingSubsidyVnd,
                      gatewayFeeVnd: pnl.gatewayFeeVnd,
                      packagingCostTotalVnd: pnl.packagingCostTotalVnd,
                      affiliateMarketingCostVnd: pnl.affiliateMarketingCostVnd,
                      rmaShrinkageLossVnd: pnl.rmaShrinkageLossVnd,
                      contributionMarginVnd: pnl.contributionMarginVnd,
                      contributionMarginPct: pnl.contributionMarginPct,
                    }
                  : {}),
              },
            ];

      return {
        scope: 'pnl',
        title: 'Bao cao Thac Loi nhuan 4 Tang (Canonical SQL P&L Waterfall)',
        subtitle: `Period: ${pnl.dateFrom} -> ${pnl.dateTo} | Valid Orders: ${pnl.totalValidOrders} | Truncated: false`,
        sheetName: 'PnL_Waterfall',
        filenamePrefix: 'tryvibe-bi-pnl-waterfall',
        columns,
        rows,
        summaryPairs: [
          { label: 'Total Valid Orders', value: String(pnl.totalValidOrders) },
          { label: 'Layer 1 GMV', value: formatVndSimple(pnl.gmvVnd) },
          { label: 'Layer 2 Net Revenue', value: formatVndSimple(pnl.netRevenueVnd) },
          {
            label: 'Layer 3 Gross Profit',
            value: `${formatVndSimple(pnl.grossProfitVnd ?? 0)} (${pnl.grossMarginPct ?? 0}%)`,
            costRestricted: true,
          },
          {
            label: 'Layer 4 Contribution Margin',
            value: `${formatVndSimple(pnl.contributionMarginVnd ?? 0)} (${pnl.contributionMarginPct ?? 0}%)`,
            costRestricted: true,
          },
          {
            label: 'Ledger Reconciliation Variance',
            value: `${pnl.ledgerReconciliation.totalVarianceVnd} VND (${pnl.ledgerReconciliation.reconciled ? 'RECONCILED' : 'VARIANCE'})`,
          },
        ],
      };
    }

    if (scope === 'inventory_health') {
      const invRes = await this.proxy.request({
        method: 'GET',
        url: `${this.config.inventoryServiceUrl}/v1/internal/bi/inventory-health${qs ? `?${qs}` : ''}`,
        req,
        correlationId,
        timeoutMs: 12_000,
        extraHeaders: internalHeaders,
      });
      const rawItems = extractDataList(invRes.body);

      const columns: BiExportColumnSpec[] = [
        { key: 'skuCode', label: 'Ma SKU' },
        { key: 'productName', label: 'San pham' },
        { key: 'warehouseCode', label: 'Kho' },
        { key: 'availableQty', label: 'Ton kha dung', numeric: true },
        { key: 'inTransitQty', label: 'Dang van chuyen', numeric: true },
        { key: 'openPoQty', label: 'PO dang mo', numeric: true },
        { key: 'strPct', label: 'STR (%)', numeric: true },
        { key: 'inventoryTurnover', label: 'Vong quay', numeric: true },
        { key: 'doiDays', label: 'DOI (ngay)', numeric: true },
        { key: 'agingQty0To30', label: 'Tuoi 0-30d (SL)', numeric: true },
        { key: 'agingQty31To60', label: 'Tuoi 31-60d (SL)', numeric: true },
        { key: 'agingQty61To90', label: 'Tuoi 61-90d (SL)', numeric: true },
        { key: 'agingQty90Plus', label: 'Tuoi 90+d (SL)', numeric: true },
        { key: 'ropUnits', label: 'ROP (don vi)', numeric: true },
        { key: 'gmroiBand', label: 'Nhom hieu qua von' },
        { key: 'belowRop', label: 'Duoi ROP' },
        { key: 'deadStockClearanceCandidate', label: 'Can xa kho' },
        { key: 'weightedAvgCostVnd', label: 'WAC (VND)', numeric: true, costRestricted: true },
        { key: 'avgInventoryValueVnd', label: 'Gia tri ton TB (VND)', numeric: true, costRestricted: true },
        { key: 'agingValue90PlusVnd', label: 'Gia tri ton 90+d (VND)', numeric: true, costRestricted: true },
        { key: 'gmroi', label: 'GMROI', numeric: true, costRestricted: true },
        { key: 'grossProfitVnd', label: 'Gross Profit (VND)', numeric: true, costRestricted: true },
      ];

      const rows = rawItems.map((rec) => {
        const agingQty = normalizeAgingBuckets(
          rec.agingQty ?? {
            days0To30: rec.agingQty0To30 ?? 0,
            days31To60: rec.agingQty31To60 ?? 0,
            days61To90: rec.agingQty61To90 ?? 0,
            days90Plus: rec.agingQty90Plus ?? 0,
          },
        );
        const agingVal = normalizeAgingBuckets(
          rec.agingValue ?? {
            days0To30: rec.agingValue0To30Vnd ?? 0,
            days31To60: rec.agingValue31To60Vnd ?? 0,
            days61To90: rec.agingValue61To90Vnd ?? 0,
            days90Plus: rec.agingValue90PlusVnd ?? 0,
          },
        );
        const rawGmroi = toFiniteNumber(rec.gmroi, 0);
        return {
          ...rec,
          skuCode: String(rec.skuCode ?? rec.sku_code ?? rec.skuId ?? ''),
          productName: String(rec.productName ?? rec.product_name ?? ''),
          warehouseCode: String(rec.warehouseCode ?? rec.warehouse_code ?? 'ALL'),
          availableQty: toNonNegInt(rec.availableQty ?? rec.available_qty ?? 0),
          inTransitQty: toNonNegInt(rec.inTransitQty ?? rec.in_transit_qty ?? 0),
          openPoQty: toNonNegInt(rec.openPoQty ?? rec.open_po_qty ?? 0),
          strPct: round2(toFiniteNumber(rec.strPct ?? rec.str_pct, 0)),
          inventoryTurnover: round2(toFiniteNumber(rec.inventoryTurnover ?? rec.inventory_turnover, 0)),
          doiDays: rec.doiDays ?? rec.doi_days ?? '',
          agingQty0To30: agingQty.days0To30,
          agingQty31To60: agingQty.days31To60,
          agingQty61To90: agingQty.days61To90,
          agingQty90Plus: agingQty.days90Plus,
          ropUnits: toNonNegInt(rec.ropUnits ?? rec.rop_units ?? 0),
          gmroiBand:
            typeof rec.gmroiBand === 'string' ? rec.gmroiBand : classifyGmroiBand(rawGmroi),
          belowRop: Boolean(rec.belowRop),
          deadStockClearanceCandidate: Boolean(rec.deadStockClearanceCandidate),
          weightedAvgCostVnd: toNonNegInt(rec.weightedAvgCostVnd ?? rec.weighted_avg_cost_vnd ?? 0),
          avgInventoryValueVnd: toNonNegInt(rec.avgInventoryValueVnd ?? rec.avg_inventory_value_vnd ?? 0),
          agingValue90PlusVnd: agingVal.days90Plus,
          gmroi: round2(rawGmroi),
          grossProfitVnd: toInt(rec.grossProfitVnd ?? rec.gross_profit_vnd ?? 0),
        };
      });

      return {
        scope: 'inventory_health',
        title: 'Bao cao Suc khoe Ton kho Thoi trang (6 KPIs & Aging)',
        subtitle: `Total SKUs: ${rows.length}`,
        sheetName: 'Inventory_Health',
        filenamePrefix: 'tryvibe-bi-inventory-health',
        columns,
        rows,
        summaryPairs: [
          { label: 'Total SKUs', value: String(rows.length) },
          {
            label: 'Below ROP SKUs',
            value: String(rows.filter((r) => r.belowRop === true).length),
          },
          {
            label: 'Dead-Stock Clearance Candidates',
            value: String(rows.filter((r) => r.deadStockClearanceCandidate === true).length),
          },
        ],
      };
    }

    if (scope === 'ap_payables') {
      const apRes = await this.proxy.request({
        method: 'GET',
        url: `${this.config.inventoryServiceUrl}/v1/procurement/payables${qs ? `?${qs}` : ''}`,
        req,
        correlationId,
        timeoutMs: 12_000,
        extraHeaders: internalHeaders,
      });
      const rawItems = extractDataList(apRes.body);

      const columns: BiExportColumnSpec[] = [
        { key: 'id', label: 'Ma cong no' },
        { key: 'supplierName', label: 'Nha cung cap' },
        { key: 'poNumber', label: 'So PO' },
        { key: 'invoiceNumber', label: 'So hoa don NCC' },
        { key: 'status', label: 'Trang thai' },
        { key: 'dueDate', label: 'Han thanh toan' },
        { key: 'amountPayableVnd', label: 'Tong phai tra (VND)', numeric: true, costRestricted: true },
        { key: 'debitOffsetVnd', label: 'Bu tru Debit Note (VND)', numeric: true, costRestricted: true },
        { key: 'paidAmountVnd', label: 'Da thanh toan (VND)', numeric: true, costRestricted: true },
        { key: 'balanceDueVnd', label: 'Con no AP (VND)', numeric: true, costRestricted: true },
      ];

      const rows = rawItems.map((rec) => ({
        ...rec,
        id: String(rec.id ?? rec.payableCode ?? ''),
        supplierName: String(rec.supplierName ?? rec.supplier_name ?? rec.supplierId ?? ''),
        poNumber: String(rec.poNumber ?? rec.po_number ?? rec.poId ?? ''),
        invoiceNumber: String(rec.invoiceNumber ?? rec.invoice_number ?? ''),
        status: String(rec.status ?? ''),
        dueDate: String(rec.dueDate ?? rec.due_date ?? '').slice(0, 10),
        amountPayableVnd: toNonNegInt(
          rec.amountPayableVnd ?? rec.payableAmountVnd ?? rec.totalAmountVnd ?? 0,
        ),
        debitOffsetVnd: toNonNegInt(rec.debitOffsetVnd ?? rec.debit_offset_vnd ?? 0),
        paidAmountVnd: toNonNegInt(rec.paidAmountVnd ?? rec.paid_amount_vnd ?? 0),
        balanceDueVnd: toNonNegInt(rec.balanceDueVnd ?? rec.balance_due_vnd ?? 0),
      }));

      return {
        scope: 'ap_payables',
        title: 'Bao cao Cong no Phai tra Nha cung cap (AP Payables)',
        subtitle: `Total Payables: ${rows.length}`,
        sheetName: 'AP_Payables',
        filenamePrefix: 'tryvibe-bi-ap-payables',
        columns,
        rows,
        summaryPairs: [
          { label: 'Total AP Records', value: String(rows.length) },
          {
            label: 'Total Balance Due',
            value: formatVndSimple(rows.reduce((s, r) => s + r.balanceDueVnd, 0)),
            costRestricted: true,
          },
        ],
      };
    }

    if (scope === 'orders') {
      const ordersQs = buildCanonicalQueryString({
        ...(typeof filters.dateFrom === 'string' ? { from: filters.dateFrom } : {}),
        ...(typeof filters.dateTo === 'string' ? { to: filters.dateTo } : {}),
        ...(typeof filters.orderChannel === 'string' ? { orderChannel: filters.orderChannel } : {}),
        ...(typeof filters.status === 'string' ? { status: filters.status } : {}),
        ...(typeof filters.q === 'string' ? { q: filters.q } : {}),
        limit: 5000,
      });
      const ordRes = await this.proxy.request({
        method: 'GET',
        url: `${this.config.orderRmaServiceUrl}/v1/admin/orders?${ordersQs}`,
        req,
        correlationId,
        timeoutMs: 15_000,
        extraHeaders: internalHeaders,
      });
      const rawOrders = extractDataList(ordRes.body).slice(0, 5000);
      const columns: BiExportColumnSpec[] = [
        { key: 'orderCode', label: 'Ma don hang' },
        { key: 'status', label: 'Trang thai' },
        { key: 'paymentStatus', label: 'Thanh toan' },
        { key: 'paymentMethod', label: 'Phuong thuc TT' },
        { key: 'orderChannel', label: 'Kenh ban' },
        { key: 'customerName', label: 'Khach hang' },
        { key: 'customerPhone', label: 'SDT' },
        { key: 'customerEmail', label: 'Email' },
        { key: 'grandTotalVnd', label: 'Tong thanh toan (VND)', numeric: true },
        { key: 'discountTotalVnd', label: 'Giam gia (VND)', numeric: true },
        { key: 'shippingFeeVnd', label: 'Phi ship (VND)', numeric: true },
        { key: 'realizedCogsVnd', label: 'Gia von COGS (VND)', numeric: true, costRestricted: true },
        { key: 'createdAt', label: 'Ngay tao' },
        { key: 'deliveredAt', label: 'Ngay giao' },
      ];
      const rows = rawOrders.map((rec) => {
        const ship = asRecord(rec.shippingAddress ?? rec.shipping_address);
        return {
          ...rec,
          orderCode: String(rec.orderCode ?? rec.order_code ?? rec.code ?? ''),
          status: String(rec.status ?? ''),
          paymentStatus: String(rec.paymentStatus ?? rec.payment_status ?? ''),
          paymentMethod: String(rec.paymentMethod ?? rec.payment_method ?? ''),
          orderChannel: String(rec.orderChannel ?? rec.order_channel ?? 'WEB_STOREFRONT'),
          customerName: String(
            rec.customerName ?? rec.customer_name ?? ship?.recipientName ?? '',
          ),
          customerPhone: String(rec.customerPhone ?? rec.customer_phone ?? ship?.phone ?? ''),
          customerEmail: String(rec.customerEmail ?? rec.customer_email ?? ship?.email ?? ''),
          grandTotalVnd: toInt(
            rec.grandTotalVnd ?? rec.finalTotalVnd ?? rec.totalVnd ?? rec.totalAmountVnd ?? 0,
          ),
          discountTotalVnd: toInt(
            rec.discountTotalVnd ?? rec.discountVnd ?? rec.voucherDiscountVnd ?? 0,
          ),
          shippingFeeVnd: toInt(rec.shippingFeeVnd ?? rec.shipping_fee_vnd ?? 0),
          realizedCogsVnd: toInt(rec.realizedCogsVnd ?? rec.cogsTotalVnd ?? 0),
          createdAt: String(rec.createdAt ?? rec.created_at ?? '').slice(0, 19),
          deliveredAt: String(rec.deliveredAt ?? rec.delivered_at ?? '').slice(0, 19),
        };
      });
      return {
        scope: 'orders',
        title: 'Bang ke Chi tiet Don hang OMS / POS (Uncapped Export)',
        subtitle: `Total Orders Exported: ${rows.length}`,
        sheetName: 'OMS_Orders',
        filenamePrefix: 'tryvibe-bi-orders',
        columns,
        rows,
        summaryPairs: [
          { label: 'Total Orders', value: String(rows.length) },
          {
            label: 'Total Gross Order Value',
            value: formatVndSimple(rows.reduce((s, r) => s + r.grandTotalVnd, 0)),
          },
        ],
      };
    }

    if (scope === 'inventory_ledger') {
      const ledgerQs = buildCanonicalQueryString({
        ...(typeof filters.warehouseCode === 'string'
          ? { warehouseCode: filters.warehouseCode }
          : {}),
        ...(typeof filters.skuId === 'string' ? { skuId: filters.skuId } : {}),
        ...(typeof filters.dateFrom === 'string' ? { from: filters.dateFrom } : {}),
        ...(typeof filters.dateTo === 'string' ? { to: filters.dateTo } : {}),
        ...(typeof filters.q === 'string' ? { q: filters.q } : {}),
        limit: 5000,
      });
      const ledRes = await this.proxy.request({
        method: 'GET',
        url: `${this.config.inventoryServiceUrl}/v1/inventory/admin/ledger?${ledgerQs}`,
        req,
        correlationId,
        timeoutMs: 15_000,
        extraHeaders: internalHeaders,
      });
      const rawEntries = extractDataList(ledRes.body).slice(0, 5000);
      const columns: BiExportColumnSpec[] = [
        { key: 'createdAt', label: 'Thoi gian' },
        { key: 'warehouseCode', label: 'Ma kho' },
        { key: 'skuCode', label: 'Ma SKU' },
        { key: 'productName', label: 'San pham' },
        { key: 'movementType', label: 'Loai bien dong' },
        { key: 'quantityDelta', label: 'Bien dong SL', numeric: true },
        { key: 'balanceAfterQty', label: 'Ton sau GD', numeric: true },
        { key: 'referenceType', label: 'Loai chung tu' },
        { key: 'referenceCode', label: 'Ma chung tu' },
        { key: 'unitCostVnd', label: 'Gia von don vi (VND)', numeric: true, costRestricted: true },
        { key: 'totalCostVnd', label: 'Tong gia von (VND)', numeric: true, costRestricted: true },
        { key: 'note', label: 'Ghi chu' },
      ];
      const rows = rawEntries.map((rec) => {
        const qtyDelta = toInt(
          rec.quantityDelta ?? rec.qtyDelta ?? rec.deltaQty ?? rec.changeQty ?? rec.quantity ?? 0,
        );
        const unitCost = toNonNegInt(
          rec.unitCostVnd ?? rec.weightedAvgCostVnd ?? rec.wacVnd ?? 0,
        );
        return {
          ...rec,
          createdAt: String(rec.createdAt ?? rec.created_at ?? '').slice(0, 19),
          warehouseCode: String(rec.warehouseCode ?? rec.warehouse_code ?? ''),
          skuCode: String(rec.skuCode ?? rec.sku_code ?? rec.skuId ?? ''),
          productName: String(rec.productName ?? rec.product_name ?? ''),
          movementType: String(rec.movementType ?? rec.movement_type ?? rec.type ?? ''),
          quantityDelta: qtyDelta,
          balanceAfterQty: toInt(
            rec.balanceAfterQty ?? rec.afterQty ?? rec.endingQty ?? rec.availableQty ?? 0,
          ),
          referenceType: String(rec.referenceType ?? rec.reference_type ?? ''),
          referenceCode: String(
            rec.referenceCode ?? rec.reference_code ?? rec.referenceId ?? '',
          ),
          unitCostVnd: unitCost,
          totalCostVnd: toNonNegInt(rec.totalCostVnd ?? Math.abs(qtyDelta) * unitCost),
          note: String(rec.note ?? rec.reason ?? ''),
        };
      });
      return {
        scope: 'inventory_ledger',
        title: 'So cai Bien dong Ton kho (Inventory Stock Ledger)',
        subtitle: `Total Ledger Entries Exported: ${rows.length}`,
        sheetName: 'Inventory_Ledger',
        filenamePrefix: 'tryvibe-bi-inventory-ledger',
        columns,
        rows,
        summaryPairs: [
          { label: 'Total Ledger Rows', value: String(rows.length) },
        ],
      };
    }

    // scope === 'einvoices'
    const invRes = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/einvoices${qs ? `?${qs}` : ''}`,
      req,
      correlationId,
      timeoutMs: 12_000,
      extraHeaders: internalHeaders,
    });
    const rawItems = extractDataList(invRes.body);

    const columns: BiExportColumnSpec[] = [
      { key: 'invoiceNumber', label: 'So HDDT' },
      { key: 'seriesSymbol', label: 'Ky hieu' },
      { key: 'orderCode', label: 'Ma don hang' },
      { key: 'buyerName', label: 'Nguoi mua' },
      { key: 'buyerTaxCode', label: 'MST nguoi mua' },
      { key: 'status', label: 'Trang thai' },
      { key: 'subtotalVnd', label: 'Tien hang truoc VAT (VND)', numeric: true },
      { key: 'vatAmountVnd', label: 'Thue VAT (VND)', numeric: true },
      { key: 'totalAmountVnd', label: 'Tong thanh toan (VND)', numeric: true },
      { key: 'issuedAt', label: 'Ngay phat hanh' },
    ];

    const rows = rawItems.map((rec) => ({
      ...rec,
      invoiceNumber: String(rec.invoiceNumber ?? rec.invoice_number ?? ''),
      seriesSymbol: String(rec.seriesSymbol ?? rec.series_symbol ?? rec.symbol ?? ''),
      orderCode: String(rec.orderCode ?? rec.order_code ?? ''),
      buyerName: String(rec.buyerName ?? rec.buyer_name ?? ''),
      buyerTaxCode: String(rec.buyerTaxCode ?? rec.buyer_tax_code ?? ''),
      status: String(rec.status ?? ''),
      subtotalVnd: toInt(rec.subtotalVnd ?? rec.subtotal_vnd ?? 0),
      vatAmountVnd: toInt(rec.vatAmountVnd ?? rec.vat_amount_vnd ?? 0),
      totalAmountVnd: toInt(rec.totalAmountVnd ?? rec.total_amount_vnd ?? 0),
      issuedAt: String(rec.issuedAt ?? rec.issued_at ?? rec.createdAt ?? '').slice(0, 19),
    }));

    return {
      scope: 'einvoices',
      title: 'Bang ke Hoa don Dien tu ND 123 / TT 78 (E-Invoices)',
      subtitle: `Total E-Invoices: ${rows.length}`,
      sheetName: 'E_Invoices_TT78',
      filenamePrefix: 'tryvibe-bi-einvoices',
      columns,
      rows,
      summaryPairs: [
        { label: 'Total E-Invoices', value: String(rows.length) },
        {
          label: 'Total Gross Invoice Amount',
          value: formatVndSimple(rows.reduce((s, r) => s + r.totalAmountVnd, 0)),
        },
      ],
    };
  }

  // ============================================================================
  // Helpers for Asia/Ho_Chi_Minh (+07:00) Calendar & Admin Copilot BI Endpoints
  // ============================================================================

  private ensureBiCopilotReadPermission(
    user: JwtAccessPayload,
    res: Response,
    correlationId: string,
  ): boolean {
    const hasAdminRole = user.roles.some((role) => ADMIN_PORTAL_ROLES.includes(role));
    const userPerms = Array.isArray(user.permissions) ? user.permissions : [];
    const canReadBiSummary =
      user.roles.includes(Role.SUPER_ADMIN) ||
      userPerms.includes(Permission.ORDER_READ) ||
      userPerms.includes(Permission.CATALOG_PRODUCT_READ) ||
      userPerms.includes(Permission.INVENTORY_STOCK_READ);

    if (!hasAdminRole || !canReadBiSummary) {
      res.status(HttpStatus.FORBIDDEN).json(
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          'Tài khoản không có quyền truy cập dữ liệu phân tích vận hành BI.',
          { roles: user.roles },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return false;
    }
    return true;
  }

  private ensureBiPnlChartPermission(
    user: JwtAccessPayload,
    res: Response,
    correlationId: string,
  ): boolean {
    const eligiblePnlChartRoles: readonly Role[] = [
      Role.SUPER_ADMIN,
      Role.WAREHOUSE_MANAGER,
      Role.CATALOG_AI_OPERATOR,
    ];
    const hasPnlChartRole = user.roles.some((role) =>
      eligiblePnlChartRoles.includes(role),
    );
    const hasTryonSignalsPerm =
      user.roles.includes(Role.SUPER_ADMIN) ||
      (Array.isArray(user.permissions) &&
        user.permissions.includes(Permission.TRYON_SIGNALS_READ));

    if (!hasPnlChartRole || !hasTryonSignalsPerm) {
      res.status(HttpStatus.FORBIDDEN).json(
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          'Tài khoản không có quyền truy cập API biểu đồ doanh thu & P&L quản trị (chặn CUSTOMER và ORDER_STAFF).',
          {
            roles: user.roles,
            allowedRoles: eligiblePnlChartRoles,
          },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return false;
    }
    return true;
  }

  private resolveVnBiWindow(
    query: Record<string, unknown>,
    defaultDays = 7,
  ): {
    dateFrom: string;
    dateTo: string;
    fromIso: string;
    toIso: string;
    prevDateFrom: string;
    prevDateTo: string;
    daysCount: number;
    periodLabelVi: string;
  } {
    const vnOffsetMs = 7 * 3_600_000;
    const dayMs = 86_400_000;

    const toVnYmd = (raw: unknown): string | null => {
      if (typeof raw !== 'string') return null;
      const trimmed = raw.trim();
      if (!trimmed) return null;
      if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
        return trimmed;
      }
      const parsedMs = Date.parse(trimmed);
      if (Number.isFinite(parsedMs)) {
        const shifted = new Date(parsedMs + vnOffsetMs);
        const y = shifted.getUTCFullYear();
        const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
        const d = String(shifted.getUTCDate()).padStart(2, '0');
        return `${y}-${m}-${d}`;
      }
      if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
        return trimmed.slice(0, 10);
      }
      return null;
    };

    const ymdToUtcMs = (ymd: string): number => {
      const [y, m, d] = ymd.split('-').map((x) => Number(x));
      return Date.UTC(y || 2026, (m || 1) - 1, d || 1);
    };

    const addDays = (ymd: string, delta: number): string => {
      const next = new Date(ymdToUtcMs(ymd) + delta * dayMs);
      const y = next.getUTCFullYear();
      const m = String(next.getUTCMonth() + 1).padStart(2, '0');
      const d = String(next.getUTCDate()).padStart(2, '0');
      return `${y}-${m}-${d}`;
    };

    const formatDmY = (ymd: string): string => {
      const [y, m, d] = ymd.split('-');
      return d && m && y ? `${d}/${m}/${y}` : ymd;
    };

    const formatDm = (ymd: string): string => {
      const [, m, d] = ymd.split('-');
      return d && m ? `${d}/${m}` : ymd;
    };

    const nowVn = new Date(Date.now() + vnOffsetMs);
    const todayVnYmd = `${nowVn.getUTCFullYear()}-${String(nowVn.getUTCMonth() + 1).padStart(2, '0')}-${String(nowVn.getUTCDate()).padStart(2, '0')}`;

    const rawToYmd = toVnYmd(query.toIso ?? query.dateTo) ?? todayVnYmd;
    const rawFromYmd =
      toVnYmd(query.fromIso ?? query.dateFrom) ??
      addDays(rawToYmd, -Math.max(0, defaultDays - 1));

    const [dateFrom, dateTo] =
      rawFromYmd <= rawToYmd ? [rawFromYmd, rawToYmd] : [rawToYmd, rawFromYmd];

    const daysCount = Math.max(
      1,
      Math.round((ymdToUtcMs(dateTo) - ymdToUtcMs(dateFrom)) / dayMs) + 1,
    );
    const prevDateTo = addDays(dateFrom, -1);
    const prevDateFrom = addDays(dateFrom, -daysCount);

    const fromIso =
      typeof query.fromIso === 'string' &&
      query.fromIso.trim().length > 10 &&
      !Number.isNaN(Date.parse(query.fromIso.trim()))
        ? query.fromIso.trim()
        : `${dateFrom}T00:00:00.000+07:00`;
    const toIso =
      typeof query.toIso === 'string' &&
      query.toIso.trim().length > 10 &&
      !Number.isNaN(Date.parse(query.toIso.trim()))
        ? query.toIso.trim()
        : `${dateTo}T23:59:59.999+07:00`;

    const explicitLabel =
      typeof query.periodLabelVi === 'string' && query.periodLabelVi.trim().length > 0
        ? query.periodLabelVi.trim()
        : null;
    const periodLabelVi =
      explicitLabel ??
      (dateFrom === dateTo
        ? `Ngày ${formatDmY(dateFrom)}`
        : `${daysCount} ngày (${formatDm(dateFrom)} – ${formatDmY(dateTo)})`);

    return {
      dateFrom,
      dateTo,
      fromIso,
      toIso,
      prevDateFrom,
      prevDateTo,
      daysCount,
      periodLabelVi,
    };
  }

  private foldVietnameseSearch(text: string): string {
    return (text ?? '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[đĐ]/g, 'd')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim();
  }

  private formatVndVi(amountVnd: number): string {
    return `${new Intl.NumberFormat('vi-VN').format(Math.round(amountVnd))}₫`;
  }

  // ============================================================================
  // 8. GET /api/v1/admin/bi/top-selling-products (Copilot HORIZONTAL_BAR BI)
  // ============================================================================

  @Get('top-selling-products')
  @RequireAnyPermission(
    Permission.ORDER_READ,
    Permission.CATALOG_PRODUCT_READ,
    Permission.INVENTORY_STOCK_READ,
    Permission.ADMIN_AUDIT_READ,
  )
  async getTopSellingProducts(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    if (!this.ensureBiCopilotReadPermission(user, res, correlationId)) {
      return;
    }

    const canReadCosts = this.canCallerReadCosts(user);

    const rawLimit =
      query.limit !== undefined && String(query.limit).trim() !== ''
        ? Number(query.limit)
        : 5;
    const rawMetric =
      typeof query.metric === 'string' && query.metric.trim() !== ''
        ? query.metric.trim().toUpperCase()
        : 'QUANTITY';
    const rawCategoryFilter =
      typeof query.categoryFilter === 'string' && query.categoryFilter.trim() !== ''
        ? query.categoryFilter.trim()
        : undefined;

    const parsedInput = AdminGetTopSellingProductsInputSchema.safeParse({
      fromIso: typeof query.fromIso === 'string' ? query.fromIso : undefined,
      toIso: typeof query.toIso === 'string' ? query.toIso : undefined,
      dateFrom: typeof query.dateFrom === 'string' ? query.dateFrom : undefined,
      dateTo: typeof query.dateTo === 'string' ? query.dateTo : undefined,
      periodLabelVi:
        typeof query.periodLabelVi === 'string' ? query.periodLabelVi : undefined,
      limit: rawLimit,
      metric: rawMetric,
      categoryFilter: rawCategoryFilter,
    });

    if (!parsedInput.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Tham số truy vấn top sản phẩm bán chạy không hợp lệ (limit 1..20, metric QUANTITY|REVENUE|GROSS_PROFIT).',
          { issues: parsedInput.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const requestedMetric = AdminTopSellingMetricSchema.parse(parsedInput.data.metric);
    const effectiveMetric: AdminTopSellingMetric =
      !canReadCosts && requestedMetric === 'GROSS_PROFIT'
        ? 'REVENUE'
        : requestedMetric;
    const limit = parsedInput.data.limit;
    const categoryFilter = parsedInput.data.categoryFilter;
    const window = this.resolveVnBiWindow(query, 7);
    const internalHeaders = this.buildInternalHeaders(user);
    const pnlQs = buildCanonicalQueryString({
      dateFrom: window.dateFrom,
      dateTo: window.dateTo,
    });

    const [pnlSettled, catalogSettled, invSettled] = await Promise.allSettled([
      (async () => {
        const primary = await this.proxy.request({
          method: 'GET',
          url: `${this.config.orderRmaServiceUrl}/v1/internal/bi/pnl-waterfall?${pnlQs}`,
          correlationId,
          timeoutMs: 12_000,
          extraHeaders: internalHeaders,
        });
        const primaryObj = primary.ok ? extractDataObject(primary.body) : null;
        if (hasValidPnlObject(primaryObj)) {
          return primaryObj;
        }
        const fallback = await this.proxy.request({
          method: 'GET',
          url: `${this.config.orderRmaServiceUrl}/v1/orders/reports/pnl-source?${pnlQs}`,
          correlationId,
          timeoutMs: 8_000,
          extraHeaders: internalHeaders,
        });
        return fallback.ok ? extractDataObject(fallback.body) : primaryObj;
      })(),
      (async () => {
        const primary = await this.proxy.request({
          method: 'GET',
          url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/admin/products`,
          correlationId,
          timeoutMs: 8_000,
          extraHeaders: internalHeaders,
        });
        if (primary.ok) {
          return extractDataList(primary.body);
        }
        const fallback = await this.proxy.request({
          method: 'GET',
          url: `${this.config.upstreams.catalogLookbookUrl}/v1/products`,
          correlationId,
          timeoutMs: 6_000,
          extraHeaders: internalHeaders,
        });
        return fallback.ok ? extractDataList(fallback.body) : [];
      })(),
      (async () => {
        const primary = await this.proxy.request({
          method: 'GET',
          url: `${this.config.inventoryServiceUrl}/v1/internal/bi/inventory-health`,
          correlationId,
          timeoutMs: 10_000,
          extraHeaders: internalHeaders,
        });
        if (primary.ok) {
          return { ok: true, rows: extractDataList(primary.body) };
        }
        const fallbackAdmin = await this.proxy.request({
          method: 'GET',
          url: `${this.config.inventoryServiceUrl}/v1/inventory/admin/stock-levels?limit=500`,
          correlationId,
          timeoutMs: 8_000,
          extraHeaders: internalHeaders,
        });
        if (fallbackAdmin.ok) {
          return { ok: true, rows: extractDataList(fallbackAdmin.body) };
        }
        const fallbackPublic = await this.proxy.request({
          method: 'GET',
          url: `${this.config.inventoryServiceUrl}/v1/stock-levels?limit=500`,
          correlationId,
          timeoutMs: 6_000,
          extraHeaders: internalHeaders,
        });
        return {
          ok: fallbackPublic.ok,
          rows: fallbackPublic.ok ? extractDataList(fallbackPublic.body) : [],
        };
      })(),
    ]);

    const orderData = pnlSettled.status === 'fulfilled' ? pnlSettled.value : null;
    const catalogProducts =
      catalogSettled.status === 'fulfilled' ? catalogSettled.value : [];
    const inventoryPayload =
      invSettled.status === 'fulfilled' ? invSettled.value : { ok: false, rows: [] };

    interface CatalogSkuMeta {
      productId: string | null;
      productName: string | null;
      categoryName: string | null;
      categorySlug: string | null;
      colorName: string | null;
      sizeCode: string | null;
    }

    const metaBySkuId = new Map<string, CatalogSkuMeta>();
    const metaBySkuCode = new Map<string, CatalogSkuMeta>();
    const metaByProductId = new Map<string, CatalogSkuMeta>();

    for (const prod of catalogProducts) {
      const productId =
        typeof prod.id === 'string' && prod.id.trim()
          ? prod.id.trim()
          : typeof prod.productId === 'string' && prod.productId.trim()
            ? prod.productId.trim()
            : null;
      const productName =
        typeof prod.name === 'string' && prod.name.trim()
          ? prod.name.trim()
          : typeof prod.title === 'string' && prod.title.trim()
            ? prod.title.trim()
            : null;
      const catObj = asRecord(prod.category);
      const categoryName =
        (typeof prod.categoryName === 'string' && prod.categoryName.trim()) ||
        (typeof catObj?.name === 'string' && catObj.name.trim()) ||
        (typeof prod.categorySlug === 'string' && prod.categorySlug.trim()) ||
        (typeof prod.categoryId === 'string' && prod.categoryId.trim()) ||
        null;
      const categorySlug =
        (typeof prod.categorySlug === 'string' && prod.categorySlug.trim()) ||
        (typeof catObj?.slug === 'string' && catObj.slug.trim()) ||
        null;

      const baseMeta: CatalogSkuMeta = {
        productId,
        productName,
        categoryName,
        categorySlug,
        colorName: null,
        sizeCode: null,
      };
      if (productId) {
        metaByProductId.set(productId, baseMeta);
      }

      const variants = Array.isArray(prod.variants)
        ? (prod.variants as unknown[])
        : [];
      for (const rawVar of variants) {
        const variant = asRecord(rawVar);
        if (!variant) continue;
        const colorName =
          (typeof variant.colorName === 'string' && variant.colorName.trim()) ||
          (typeof variant.color === 'string' && variant.color.trim()) ||
          null;
        const skus = Array.isArray(variant.skus) ? (variant.skus as unknown[]) : [];
        for (const rawSku of skus) {
          const sku = asRecord(rawSku);
          if (!sku) continue;
          const sid = typeof sku.id === 'string' ? sku.id.trim() : '';
          const scode =
            typeof sku.skuCode === 'string'
              ? sku.skuCode.trim()
              : typeof sku.code === 'string'
                ? sku.code.trim()
                : '';
          const sizeCode =
            (typeof sku.sizeCode === 'string' && sku.sizeCode.trim()) ||
            (typeof sku.size === 'string' && sku.size.trim()) ||
            null;
          const skuMeta: CatalogSkuMeta = {
            productId,
            productName,
            categoryName,
            categorySlug,
            colorName,
            sizeCode,
          };
          if (sid) metaBySkuId.set(sid, skuMeta);
          if (scode) metaBySkuCode.set(scode.toUpperCase(), skuMeta);
        }
      }

      const directSkus = Array.isArray(prod.skus) ? (prod.skus as unknown[]) : [];
      for (const rawSku of directSkus) {
        const sku = asRecord(rawSku);
        if (!sku) continue;
        const sid = typeof sku.id === 'string' ? sku.id.trim() : '';
        const scode =
          typeof sku.skuCode === 'string'
            ? sku.skuCode.trim()
            : typeof sku.code === 'string'
              ? sku.code.trim()
              : '';
        const skuMeta: CatalogSkuMeta = {
          productId,
          productName,
          categoryName,
          categorySlug,
          colorName:
            (typeof sku.colorName === 'string' && sku.colorName.trim()) || null,
          sizeCode:
            (typeof sku.sizeCode === 'string' && sku.sizeCode.trim()) ||
            (typeof sku.size === 'string' && sku.size.trim()) ||
            null,
        };
        if (sid && !metaBySkuId.has(sid)) metaBySkuId.set(sid, skuMeta);
        if (scode && !metaBySkuCode.has(scode.toUpperCase())) {
          metaBySkuCode.set(scode.toUpperCase(), skuMeta);
        }
      }
    }

    interface StockMeta {
      availableQty: number;
      ropUnits: number;
      hasAllAggregate: boolean;
      seenWarehouses: Set<string>;
      productName?: string;
      categoryName?: string;
      sizeCode?: string;
      retailPriceVnd?: number;
      weightedAvgCostVnd?: number;
    }

    const stockBySkuId = new Map<string, StockMeta>();
    const stockBySkuCode = new Map<string, StockMeta>();

    for (const row of inventoryPayload.rows) {
      const sid = String(row.skuId ?? row.sku_id ?? '').trim();
      const scode = String(row.skuCode ?? row.sku_code ?? row.sku ?? '').trim();
      const wh = String(row.warehouseCode ?? row.warehouse_code ?? 'ALL')
        .trim()
        .toUpperCase();
      const avail = toNonNegInt(
        row.availableQty ?? row.available_qty ?? row.onHandQty ?? row.on_hand_qty ?? 0,
      );
      const rop = toNonNegInt(
        row.ropUnits ?? row.rop_units ?? row.safetyThreshold ?? row.safety_threshold ?? 0,
      );
      const pName =
        typeof row.productName === 'string' && row.productName.trim()
          ? row.productName.trim()
          : undefined;
      const cName =
        typeof row.categoryName === 'string' && row.categoryName.trim()
          ? row.categoryName.trim()
          : undefined;
      const sz =
        typeof row.sizeCode === 'string' && row.sizeCode.trim()
          ? row.sizeCode.trim()
          : undefined;
      const retailPrice =
        row.retailPriceVnd !== undefined || row.salePriceVnd !== undefined
          ? toNonNegInt(row.retailPriceVnd ?? row.salePriceVnd)
          : undefined;
      const wac =
        row.weightedAvgCostVnd !== undefined || row.weighted_avg_cost_vnd !== undefined
          ? toNonNegInt(row.weightedAvgCostVnd ?? row.weighted_avg_cost_vnd)
          : undefined;

      const upsertStock = (map: Map<string, StockMeta>, key: string) => {
        const existing = map.get(key);
        if (!existing) {
          map.set(key, {
            availableQty: avail,
            ropUnits: rop,
            hasAllAggregate: wh === 'ALL',
            seenWarehouses: wh === 'ALL' ? new Set() : new Set([wh]),
            productName: pName,
            categoryName: cName,
            sizeCode: sz,
            retailPriceVnd: retailPrice,
            weightedAvgCostVnd: wac,
          });
          return;
        }
        if (wh === 'ALL') {
          existing.availableQty = avail;
          existing.ropUnits = Math.max(existing.ropUnits, rop);
          existing.hasAllAggregate = true;
        } else if (!existing.hasAllAggregate && !existing.seenWarehouses.has(wh)) {
          existing.availableQty += avail;
          existing.ropUnits += rop;
          existing.seenWarehouses.add(wh);
        }
        existing.productName = existing.productName ?? pName;
        existing.categoryName = existing.categoryName ?? cName;
        existing.sizeCode = existing.sizeCode ?? sz;
        existing.retailPriceVnd = existing.retailPriceVnd ?? retailPrice;
        existing.weightedAvgCostVnd = existing.weightedAvgCostVnd ?? wac;
      };

      if (sid) upsertStock(stockBySkuId, sid);
      if (scode) upsertStock(stockBySkuCode, scode.toUpperCase());
    }

    const totalValidOrders = toNonNegInt(
      orderData?.totalValidOrders ??
        orderData?.validOrderCount ??
        orderData?.total_valid_orders ??
        0,
    );
    const totalUnitsSoldOverall = toNonNegInt(
      orderData?.totalUnitsSold ?? orderData?.total_units_sold ?? 0,
    );
    const totalNetRevenueOverall = toNonNegInt(
      orderData?.netRevenueVnd ?? orderData?.net_revenue_vnd ?? 0,
    );

    const rawTopSkus: unknown[] = Array.isArray(orderData?.topSkus)
      ? (orderData.topSkus as unknown[])
      : Array.isArray(orderData?.byProduct)
        ? (orderData.byProduct as unknown[])
        : Array.isArray(orderData?.items)
          ? (orderData.items as unknown[])
          : !hasValidPnlObject(orderData) && inventoryPayload.rows.length > 0
            ? inventoryPayload.rows.filter(
                (r) =>
                  toNonNegInt(
                    r.unitsSold ??
                      r.units_sold ??
                      r.unitsSoldPeriod ??
                      r.units_sold_period ??
                      0,
                  ) > 0,
              )
            : [];
    const foldedCategoryFilter = categoryFilter
      ? this.foldVietnameseSearch(categoryFilter)
      : '';

    interface GroupedTopSkuAcc {
      skuCode: string;
      skuId: string | null;
      productId: string | null;
      productName: string;
      categoryName: string | null;
      categorySlug: string | null;
      categoryId: string | null;
      colorName: string | null;
      sizeCode: string | null;
      unitsSold: number;
      hasOrderCount: boolean;
      orderCount: number;
      gmvVnd: number;
      netRevenueVnd: number;
      realizedCogsVnd: number;
      grossProfitVnd: number;
      aggregateExplicitStock: { availableQty: number; ropUnits: number | null } | null;
      warehouseExplicitStock: Map<string, { availableQty: number; ropUnits: number | null }>;
      fallbackRopUnits: number | null;
    }

    const groupedBySku = new Map<string, GroupedTopSkuAcc>();

    for (const rawEntry of rawTopSkus) {
      const rec = asRecord(rawEntry);
      if (!rec) continue;

      const skuId =
        typeof rec.skuId === 'string' && rec.skuId.trim()
          ? rec.skuId.trim()
          : typeof rec.sku_id === 'string' && rec.sku_id.trim()
            ? rec.sku_id.trim()
            : null;
      const rawSkuCode =
        (typeof rec.skuCode === 'string' && rec.skuCode.trim()) ||
        (typeof rec.sku_code === 'string' && rec.sku_code.trim()) ||
        skuId ||
        '';
      const normalizedSku = rawSkuCode.trim().toUpperCase();
      if (!normalizedSku) continue;

      const unitsSold = toNonNegInt(
        rec.unitsSold ??
          rec.units_sold ??
          rec.netUnitsSold ??
          rec.unitsSoldPeriod ??
          rec.units_sold_period ??
          0,
      );
      const stockMeta =
        stockBySkuCode.get(normalizedSku) ??
        (skuId ? stockBySkuId.get(skuId) : undefined);
      const unitRetailFallback = toNonNegInt(
        rec.retailPriceVnd ?? rec.salePriceVnd ?? stockMeta?.retailPriceVnd ?? 0,
      );
      const gmvVnd = toNonNegInt(
        rec.gmvVnd ?? rec.gmv_vnd ?? (unitsSold > 0 ? unitsSold * unitRetailFallback : 0),
      );
      const netRevenueVnd = Math.max(
        0,
        toInt(rec.netRevenueVnd ?? rec.net_revenue_vnd ?? rec.revenueVnd ?? gmvVnd, 0),
      );
      if (unitsSold <= 0 && netRevenueVnd <= 0) {
        continue;
      }

      const rawProductId =
        typeof rec.productId === 'string' && rec.productId.trim()
          ? rec.productId.trim()
          : typeof rec.product_id === 'string' && rec.product_id.trim()
            ? rec.product_id.trim()
            : null;

      const catMeta =
        (skuId ? metaBySkuId.get(skuId) : undefined) ??
        metaBySkuCode.get(normalizedSku) ??
        (rawProductId ? metaByProductId.get(rawProductId) : undefined);

      const productId = rawProductId ?? catMeta?.productId ?? null;
      const productName =
        (typeof rec.productName === 'string' && rec.productName.trim()) ||
        (typeof rec.product_name === 'string' && rec.product_name.trim()) ||
        catMeta?.productName ||
        stockMeta?.productName ||
        normalizedSku;
      const rawCategoryId =
        typeof rec.categoryId === 'string' && rec.categoryId.trim()
          ? rec.categoryId.trim()
          : null;
      const categoryName =
        (typeof rec.categoryName === 'string' && rec.categoryName.trim()) ||
        catMeta?.categoryName ||
        stockMeta?.categoryName ||
        rawCategoryId;
      const colorName =
        (typeof rec.colorName === 'string' && rec.colorName.trim()) ||
        catMeta?.colorName ||
        null;
      const sizeCode =
        (typeof rec.sizeCode === 'string' && rec.sizeCode.trim()) ||
        catMeta?.sizeCode ||
        stockMeta?.sizeCode ||
        null;

      const unitWacFallback = toNonNegInt(
        rec.weightedAvgCostVnd ?? rec.weighted_avg_cost_vnd ?? stockMeta?.weightedAvgCostVnd ?? 0,
      );
      const realizedCogsVnd = toNonNegInt(
        rec.realizedCogsVnd ??
          rec.realized_cogs_vnd ??
          (unitsSold > 0 && unitWacFallback > 0 ? unitsSold * unitWacFallback : 0),
      );
      const grossProfitVnd =
        rec.grossProfitVnd !== undefined || rec.gross_profit_vnd !== undefined
          ? toInt(
              rec.grossProfitVnd ?? rec.gross_profit_vnd,
              netRevenueVnd - realizedCogsVnd,
            )
          : netRevenueVnd - realizedCogsVnd;

      const hasExplicitAvail =
        rec.availableQty !== undefined && rec.availableQty !== null;
      const explicitAvail = hasExplicitAvail ? toNonNegInt(rec.availableQty) : null;
      const explicitRop =
        rec.ropUnits !== undefined && rec.ropUnits !== null
          ? toNonNegInt(rec.ropUnits)
          : null;
      const wh = String(rec.warehouseCode ?? rec.warehouse_code ?? '')
        .trim()
        .toUpperCase();
      const hasRowOrderCount =
        rec.validOrderCount !== undefined || rec.orderCount !== undefined;
      const rowOrderCount = hasRowOrderCount
        ? toNonNegInt(rec.validOrderCount ?? rec.orderCount)
        : 0;

      let acc = groupedBySku.get(normalizedSku);
      if (!acc) {
        acc = {
          skuCode: normalizedSku,
          skuId,
          productId,
          productName,
          categoryName,
          categorySlug: catMeta?.categorySlug ?? null,
          categoryId: rawCategoryId,
          colorName,
          sizeCode,
          unitsSold: 0,
          hasOrderCount: false,
          orderCount: 0,
          gmvVnd: 0,
          netRevenueVnd: 0,
          realizedCogsVnd: 0,
          grossProfitVnd: 0,
          aggregateExplicitStock: null,
          warehouseExplicitStock: new Map(),
          fallbackRopUnits: null,
        };
        groupedBySku.set(normalizedSku, acc);
      } else {
        acc.skuId = acc.skuId ?? skuId;
        acc.productId = acc.productId ?? productId;
        if (
          acc.productName.toUpperCase() === normalizedSku &&
          productName.toUpperCase() !== normalizedSku
        ) {
          acc.productName = productName;
        }
        acc.categoryName = acc.categoryName ?? categoryName;
        acc.categorySlug = acc.categorySlug ?? catMeta?.categorySlug ?? null;
        acc.categoryId = acc.categoryId ?? rawCategoryId;
        acc.colorName = acc.colorName ?? colorName;
        acc.sizeCode = acc.sizeCode ?? sizeCode;
      }

      acc.unitsSold += unitsSold;
      if (hasRowOrderCount) {
        acc.hasOrderCount = true;
        acc.orderCount += rowOrderCount;
      }
      acc.gmvVnd += gmvVnd;
      acc.netRevenueVnd += netRevenueVnd;
      acc.realizedCogsVnd += realizedCogsVnd;
      acc.grossProfitVnd += grossProfitVnd;

      if (explicitAvail !== null) {
        if (wh && wh !== 'ALL') {
          acc.warehouseExplicitStock.set(wh, {
            availableQty: explicitAvail,
            ropUnits: explicitRop,
          });
        } else {
          acc.aggregateExplicitStock = {
            availableQty: explicitAvail,
            ropUnits: explicitRop ?? acc.aggregateExplicitStock?.ropUnits ?? null,
          };
        }
      } else if (explicitRop !== null) {
        acc.fallbackRopUnits = Math.max(acc.fallbackRopUnits ?? 0, explicitRop);
      }
    }

    const candidateItems: AdminTopSellingProductItem[] = [];
    for (const acc of groupedBySku.values()) {
      if (foldedCategoryFilter) {
        const haystack = this.foldVietnameseSearch(
          [
            acc.categoryName ?? '',
            acc.categorySlug ?? '',
            acc.categoryId ?? '',
            acc.productName,
          ].join(' '),
        );
        if (!haystack.includes(foldedCategoryFilter)) {
          continue;
        }
      }

      const stockMeta =
        stockBySkuCode.get(acc.skuCode) ??
        (acc.skuId ? stockBySkuId.get(acc.skuId) : undefined);

      let availableQty: number | null;
      let ropUnits: number | null;
      if (acc.aggregateExplicitStock) {
        availableQty = acc.aggregateExplicitStock.availableQty;
        ropUnits =
          acc.aggregateExplicitStock.ropUnits ??
          acc.fallbackRopUnits ??
          (stockMeta ? stockMeta.ropUnits : null);
      } else if (acc.warehouseExplicitStock.size > 0) {
        let sumAvail = 0;
        let sumRop = 0;
        let hasRop = false;
        for (const ws of acc.warehouseExplicitStock.values()) {
          sumAvail += ws.availableQty;
          if (ws.ropUnits !== null) {
            sumRop += ws.ropUnits;
            hasRop = true;
          }
        }
        availableQty = sumAvail;
        ropUnits = hasRop
          ? sumRop
          : acc.fallbackRopUnits ?? (stockMeta ? stockMeta.ropUnits : null);
      } else {
        availableQty = stockMeta
          ? stockMeta.availableQty
          : inventoryPayload.ok
            ? 0
            : null;
        ropUnits =
          acc.fallbackRopUnits ?? (stockMeta ? stockMeta.ropUnits : null);
      }

      const dailyVelocity = acc.unitsSold / Math.max(1, window.daysCount);
      const restockThreshold = Math.max(
        3,
        (ropUnits && ropUnits > 0 ? ropUnits : 0) || Math.ceil(dailyVelocity * 5),
      );
      const needsRestockAlert =
        availableQty !== null && availableQty !== undefined
          ? availableQty <= restockThreshold
          : false;

      const item: AdminTopSellingProductItem = {
        rank: 1,
        skuId: acc.skuId,
        skuCode: acc.skuCode,
        productId: acc.productId,
        productName: acc.productName,
        categoryName: acc.categoryName,
        colorName: acc.colorName,
        sizeCode: acc.sizeCode,
        unitsSold: acc.unitsSold,
        ...(acc.hasOrderCount ? { orderCount: acc.orderCount } : {}),
        gmvVnd: acc.gmvVnd,
        netRevenueVnd: acc.netRevenueVnd,
        availableQty,
        ropUnits,
        needsRestockAlert,
      };

      if (canReadCosts) {
        item.realizedCogsVnd = acc.realizedCogsVnd;
        item.grossProfitVnd = acc.grossProfitVnd;
        item.grossMarginPct = toPct(acc.grossProfitVnd, acc.netRevenueVnd);
      }

      candidateItems.push(item);
    }

    candidateItems.sort((a, b) => {
      if (effectiveMetric === 'REVENUE') {
        return b.netRevenueVnd - a.netRevenueVnd || b.unitsSold - a.unitsSold;
      }
      if (effectiveMetric === 'GROSS_PROFIT' && canReadCosts) {
        return (
          (b.grossProfitVnd ?? 0) - (a.grossProfitVnd ?? 0) ||
          b.netRevenueVnd - a.netRevenueVnd
        );
      }
      return b.unitsSold - a.unitsSold || b.netRevenueVnd - a.netRevenueVnd;
    });

    const items = candidateItems.slice(0, limit).map((item, idx) => ({
      ...item,
      rank: idx + 1,
    }));

    const resolvedTotalUnits =
      foldedCategoryFilter || totalUnitsSoldOverall === 0
        ? candidateItems.reduce((sum, it) => sum + it.unitsSold, 0)
        : totalUnitsSoldOverall;
    const resolvedTotalNetRevenue =
      foldedCategoryFilter || totalNetRevenueOverall === 0
        ? candidateItems.reduce((sum, it) => sum + it.netRevenueVnd, 0)
        : totalNetRevenueOverall;
    const restockAlertCount = items.filter((i) => i.needsRestockAlert).length;

    const primaryMetricLabelVi =
      effectiveMetric === 'QUANTITY'
        ? 'Số lượng bán (sp)'
        : effectiveMetric === 'GROSS_PROFIT'
          ? 'Lợi nhuận gộp (VND)'
          : 'Doanh thu thuần (VND)';
    const secondaryMetricLabelVi =
      effectiveMetric === 'QUANTITY'
        ? 'Doanh thu thuần (VND)'
        : effectiveMetric === 'REVENUE' && canReadCosts
          ? 'Lợi nhuận gộp (VND)'
          : effectiveMetric === 'GROSS_PROFIT'
            ? 'Doanh thu thuần (VND)'
            : 'Số lượng bán (sp)';

    const points: CopilotChartSeriesPoint[] = items.map((item) => {
      const labelParts = [
        item.productName,
        item.colorName,
        item.sizeCode ? `Size ${item.sizeCode}` : null,
      ].filter((p): p is string => Boolean(p));
      const label =
        labelParts.length > 1
          ? labelParts.join(' · ')
          : `${item.productName} (${item.skuCode})`;

      const primaryValue =
        effectiveMetric === 'QUANTITY'
          ? item.unitsSold
          : effectiveMetric === 'GROSS_PROFIT' && canReadCosts
            ? (item.grossProfitVnd ?? 0)
            : item.netRevenueVnd;
      const secondaryValue =
        effectiveMetric === 'QUANTITY'
          ? item.netRevenueVnd
          : effectiveMetric === 'REVENUE' && canReadCosts
            ? (item.grossProfitVnd ?? 0)
            : effectiveMetric === 'GROSS_PROFIT'
              ? item.netRevenueVnd
              : item.unitsSold;

      return {
        key: item.skuCode,
        label,
        primaryValue,
        secondaryValue,
        unitCount: item.unitsSold,
        availableQty: item.availableQty ?? null,
        alertFlag: item.needsRestockAlert,
        ...(item.needsRestockAlert ? { badgeVi: 'Sắp hết tồn' } : {}),
      };
    });

    const summaryKpis: CopilotChartSummaryKpi[] = [
      {
        labelVi: 'Đơn hợp lệ',
        valueFormatted: `${totalValidOrders} đơn`,
        tone: 'neutral',
      },
      {
        labelVi: 'Tổng SL bán',
        valueFormatted: `${resolvedTotalUnits} sp`,
        tone: resolvedTotalUnits > 0 ? 'positive' : 'neutral',
      },
      {
        labelVi: 'Doanh thu thuần',
        valueFormatted: this.formatVndVi(resolvedTotalNetRevenue),
        tone: resolvedTotalNetRevenue > 0 ? 'positive' : 'neutral',
      },
      ...(restockAlertCount > 0
        ? [
            {
              labelVi: 'Sắp hết tồn',
              valueFormatted: `${restockAlertCount} SKU`,
              tone: 'warning' as const,
            },
          ]
        : []),
    ];

    const chartPayload: CopilotChartPayload = {
      chartId: `bi-top-selling-${window.dateFrom}-${window.dateTo}-${effectiveMetric.toLowerCase()}`,
      chartType: CopilotChartType.HORIZONTAL_BAR,
      titleVi: `Top sản phẩm bán chạy (${window.periodLabelVi})`,
      subtitleVi:
        items.length === 0
          ? 'Chưa phát sinh đơn hàng hợp lệ trong khung thời gian đã chọn'
          : `Xếp hạng Top ${items.length} SKU theo ${primaryMetricLabelVi.toLowerCase()}`,
      periodLabelVi: window.periodLabelVi,
      fromIso: window.fromIso,
      toIso: window.toIso,
      primaryMetricLabelVi,
      secondaryMetricLabelVi,
      valueUnit:
        effectiveMetric === 'QUANTITY'
          ? CopilotChartValueUnit.QUANTITY
          : CopilotChartValueUnit.VND,
      costDataRedacted: !canReadCosts,
      points,
      summaryKpis,
      csvFilename: `tryvibe-top-selling-${window.dateFrom}-to-${window.dateTo}.csv`,
    };

    const topItem = items[0];
    const summaryVi =
      items.length === 0
        ? `Trong kỳ ${window.periodLabelVi}, hệ thống ghi nhận 0 đơn hàng hợp lệ nên chưa có sản phẩm phát sinh doanh số.`
        : `Trong kỳ ${window.periodLabelVi}, dẫn đầu là ${topItem?.productName ?? topItem?.skuCode} (${topItem?.skuCode}) với ${topItem?.unitsSold ?? 0} sản phẩm bán ra và doanh thu thuần ${this.formatVndVi(topItem?.netRevenueVnd ?? 0)}${restockAlertCount > 0 ? `; có ${restockAlertCount} SKU bán chạy cần lưu ý nhập bù tồn kho.` : '.'}`;

    const citations: GroundedCitation[] = [
      {
        sourceId: `bi:top-selling:${window.dateFrom}:${window.dateTo}`,
        title: `Sổ cái BI Đơn hàng hợp lệ (${window.periodLabelVi})`,
        snippet: summaryVi,
        score: 1,
      },
    ];

    const output: AdminGetTopSellingProductsOutput = {
      fromIso: window.fromIso,
      toIso: window.toIso,
      periodLabelVi: window.periodLabelVi,
      metric: effectiveMetric,
      costDataRedacted: !canReadCosts,
      totalValidOrders,
      totalUnitsSold: resolvedTotalUnits,
      totalNetRevenueVnd: resolvedTotalNetRevenue,
      items,
      chartPayload,
      summaryVi,
      citations,
    };

    const envelope = createApiResponse(output, {
      correlationId,
      service: this.config.serviceName,
    });
    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).json(redactBffLayer5Fields(envelope, user.roles, user.permissions));
  }

  // ============================================================================
  // 9. GET /api/v1/admin/bi/revenue-pnl-chart (COMBO_BAR_LINE / WATERFALL_PNL)
  // ============================================================================

  @Get('revenue-pnl-chart')
  @RequirePermissions(Permission.TRYON_SIGNALS_READ)
  async getRevenuePnlChart(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    if (!this.ensureBiPnlChartPermission(user, res, correlationId)) {
      return;
    }

    const canReadCosts = this.canCallerReadCosts(user);

    const rawGranularity =
      typeof query.granularity === 'string' && query.granularity.trim() !== ''
        ? query.granularity.trim().toUpperCase()
        : 'DAY';
    const parsedGranularity = AdminBiGranularitySchema.safeParse(rawGranularity);
    if (!parsedGranularity.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Tham số granularity không hợp lệ (chấp nhận DAY, WEEK hoặc MONTH).',
          { issues: parsedGranularity.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }
    const granularity: AdminBiGranularity = parsedGranularity.data;

    const rawChartStyle =
      typeof query.chartStyle === 'string' && query.chartStyle.trim() !== ''
        ? query.chartStyle.trim().toUpperCase()
        : typeof query.chartType === 'string' && query.chartType.trim() !== ''
          ? query.chartType.trim().toUpperCase()
          : CopilotChartType.COMBO_BAR_LINE;
    const chartStyle =
      rawChartStyle === CopilotChartType.WATERFALL_PNL
        ? CopilotChartType.WATERFALL_PNL
        : CopilotChartType.COMBO_BAR_LINE;

    const rawCompare = query.comparePreviousPeriod;
    const comparePreviousPeriod =
      rawCompare === undefined || rawCompare === null || String(rawCompare).trim() === ''
        ? true
        : !['false', '0', 'no'].includes(String(rawCompare).trim().toLowerCase());

    const window = this.resolveVnBiWindow(query, 7);

    const [currentPnl, prevPnl] = await Promise.all([
      this.buildCanonicalPnlWaterfall(
        { ...query, dateFrom: window.dateFrom, dateTo: window.dateTo },
        user,
        correlationId,
      ),
      comparePreviousPeriod
        ? this.buildCanonicalPnlWaterfall(
            {
              ...query,
              dateFrom: window.prevDateFrom,
              dateTo: window.prevDateTo,
            },
            user,
            correlationId,
          )
        : Promise.resolve(null),
    ]);

    const dailyMap = new Map<string, BiPnlDailyPointDto>();
    for (const pt of currentPnl.dailySeries) {
      dailyMap.set(pt.date, pt);
    }

    const dayMs = 86_400_000;
    const ymdToUtcMs = (ymd: string): number => {
      const [y, m, d] = ymd.split('-').map((x) => Number(x));
      return Date.UTC(y || 2026, (m || 1) - 1, d || 1);
    };
    const addDays = (ymd: string, delta: number): string => {
      const next = new Date(ymdToUtcMs(ymd) + delta * dayMs);
      return `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-${String(next.getUTCDate()).padStart(2, '0')}`;
    };
    const formatShortDm = (ymd: string): string => {
      const [, m, d] = ymd.split('-');
      return d && m ? `${d}/${m}` : ymd;
    };

    interface ContinuousBucket {
      key: string;
      label: string;
      dateFrom: string;
      dateTo: string;
      orderCount: number;
      unitsSold: number;
      gmvVnd: number;
      discountVnd: number;
      rmaRefundVnd: number;
      netRevenueVnd: number;
      realizedCogsVnd: number;
      grossProfitVnd: number;
    }

    // Zero-fill every continuous calendar day in Asia/Ho_Chi_Minh [window.dateFrom .. window.dateTo]
    const continuousDays: ContinuousBucket[] = [];
    for (let i = 0; i < window.daysCount; i += 1) {
      const ymd = addDays(window.dateFrom, i);
      const existing = dailyMap.get(ymd);
      const dGmv = existing?.gmvVnd ?? 0;
      const dDisc =
        existing?.voucherComboDiscountVnd ??
        (existing?.voucherDiscountVnd ?? 0) +
          (existing?.comboDiscountVnd ?? 0) +
          (existing?.loyaltyDiscountVnd ?? 0);
      const dRma = existing?.rmaRefundVnd ?? 0;
      const dNet = existing?.netRevenueVnd ?? 0;
      const dCogs = canReadCosts ? (existing?.realizedCogsVnd ?? 0) : 0;
      const dGp = canReadCosts
        ? (existing?.grossProfitVnd ?? dNet - dCogs)
        : 0;

      continuousDays.push({
        key: ymd,
        label: formatShortDm(ymd),
        dateFrom: ymd,
        dateTo: ymd,
        orderCount: existing?.validOrderCount ?? 0,
        unitsSold: existing?.unitsSold ?? 0,
        gmvVnd: dGmv,
        discountVnd: dDisc,
        rmaRefundVnd: dRma,
        netRevenueVnd: dNet,
        realizedCogsVnd: dCogs,
        grossProfitVnd: dGp,
      });
    }

    let buckets: ContinuousBucket[] = continuousDays;
    if (granularity === 'WEEK') {
      const weekMap = new Map<string, ContinuousBucket>();
      for (const day of continuousDays) {
        const dt = new Date(ymdToUtcMs(day.key));
        const dow = dt.getUTCDay(); // 0 Sun .. 6 Sat
        const offsetToMonday = dow === 0 ? -6 : 1 - dow;
        const mondayYmd = addDays(day.key, offsetToMonday);
        const clippedStart = mondayYmd < window.dateFrom ? window.dateFrom : mondayYmd;
        const sundayYmd = addDays(mondayYmd, 6);
        const clippedEnd = sundayYmd > window.dateTo ? window.dateTo : sundayYmd;
        const bucketKey = `${clippedStart}..${clippedEnd}`;
        const existing = weekMap.get(bucketKey);
        if (!existing) {
          weekMap.set(bucketKey, {
            key: bucketKey,
            label:
              clippedStart === clippedEnd
                ? formatShortDm(clippedStart)
                : `${formatShortDm(clippedStart)}–${formatShortDm(clippedEnd)}`,
            dateFrom: clippedStart,
            dateTo: clippedEnd,
            orderCount: day.orderCount,
            unitsSold: day.unitsSold,
            gmvVnd: day.gmvVnd,
            discountVnd: day.discountVnd,
            rmaRefundVnd: day.rmaRefundVnd,
            netRevenueVnd: day.netRevenueVnd,
            realizedCogsVnd: day.realizedCogsVnd,
            grossProfitVnd: day.grossProfitVnd,
          });
        } else {
          existing.orderCount += day.orderCount;
          existing.unitsSold += day.unitsSold;
          existing.gmvVnd += day.gmvVnd;
          existing.discountVnd += day.discountVnd;
          existing.rmaRefundVnd += day.rmaRefundVnd;
          existing.netRevenueVnd += day.netRevenueVnd;
          existing.realizedCogsVnd += day.realizedCogsVnd;
          existing.grossProfitVnd += day.grossProfitVnd;
        }
      }
      buckets = Array.from(weekMap.values());
    } else if (granularity === 'MONTH') {
      const monthMap = new Map<string, ContinuousBucket>();
      for (const day of continuousDays) {
        const ym = day.key.slice(0, 7);
        const [y, m] = ym.split('-');
        const existing = monthMap.get(ym);
        if (!existing) {
          monthMap.set(ym, {
            key: ym,
            label: `${m}/${y}`,
            dateFrom: day.dateFrom,
            dateTo: day.dateTo,
            orderCount: day.orderCount,
            unitsSold: day.unitsSold,
            gmvVnd: day.gmvVnd,
            discountVnd: day.discountVnd,
            rmaRefundVnd: day.rmaRefundVnd,
            netRevenueVnd: day.netRevenueVnd,
            realizedCogsVnd: day.realizedCogsVnd,
            grossProfitVnd: day.grossProfitVnd,
          });
        } else {
          existing.dateTo = day.dateTo;
          existing.orderCount += day.orderCount;
          existing.unitsSold += day.unitsSold;
          existing.gmvVnd += day.gmvVnd;
          existing.discountVnd += day.discountVnd;
          existing.rmaRefundVnd += day.rmaRefundVnd;
          existing.netRevenueVnd += day.netRevenueVnd;
          existing.realizedCogsVnd += day.realizedCogsVnd;
          existing.grossProfitVnd += day.grossProfitVnd;
        }
      }
      buckets = Array.from(monthMap.values());
    }

    const computeDeltaPct = (curr: number, prev: number): number => {
      if (Math.abs(prev) < 1e-6) {
        return curr > 0 ? 100 : curr < 0 ? -100 : 0;
      }
      return round2(((curr - prev) / Math.abs(prev)) * 100);
    };

    const previousNetRevenueVnd =
      comparePreviousPeriod && prevPnl ? prevPnl.netRevenueVnd : null;
    const netRevenueDeltaPct =
      comparePreviousPeriod && prevPnl
        ? computeDeltaPct(currentPnl.netRevenueVnd, prevPnl.netRevenueVnd)
        : null;
    const grossProfitDeltaPct =
      canReadCosts && comparePreviousPeriod && prevPnl
        ? computeDeltaPct(
            currentPnl.grossProfitVnd ?? 0,
            prevPnl.grossProfitVnd ?? 0,
          )
        : undefined;

    const series: Record<string, unknown>[] = buckets.map((b) => ({
      key: b.key,
      date: b.dateFrom,
      dateFrom: b.dateFrom,
      dateTo: b.dateTo,
      label: b.label,
      orderCount: b.orderCount,
      unitsSold: b.unitsSold,
      gmvVnd: b.gmvVnd,
      discountVnd: b.discountVnd,
      rmaRefundVnd: b.rmaRefundVnd,
      netRevenueVnd: b.netRevenueVnd,
      ...(canReadCosts
        ? {
            realizedCogsVnd: b.realizedCogsVnd,
            grossProfitVnd: b.grossProfitVnd,
            grossMarginPct: toPct(b.grossProfitVnd, b.netRevenueVnd),
          }
        : {}),
    }));

    const points: CopilotChartSeriesPoint[] =
      chartStyle === CopilotChartType.WATERFALL_PNL
        ? currentPnl.layers
            .filter((layer) => canReadCosts || !layer.redacted)
            .map((layer) => ({
              key: layer.code,
              label: layer.labelVi,
              primaryValue: layer.amountVnd ?? 0,
              secondaryValue: layer.pctOfNetRevenue ?? null,
              unitCount: currentPnl.totalValidOrders,
            }))
        : buckets.map((b) => ({
            key: b.key,
            label: b.label,
            primaryValue: b.netRevenueVnd,
            ...(canReadCosts ? { secondaryValue: b.grossProfitVnd } : {}),
            unitCount: b.orderCount,
          }));

    const summaryKpis: CopilotChartSummaryKpi[] = [
      {
        labelVi: 'Doanh thu thuần',
        valueFormatted: this.formatVndVi(currentPnl.netRevenueVnd),
        deltaPct: netRevenueDeltaPct,
        tone:
          netRevenueDeltaPct !== null && netRevenueDeltaPct < 0
            ? 'warning'
            : 'positive',
      },
      {
        labelVi: 'Đơn hợp lệ',
        valueFormatted: `${currentPnl.totalValidOrders} đơn`,
        tone: 'neutral',
      },
      ...(canReadCosts
        ? [
            {
              labelVi: 'Lợi nhuận gộp',
              valueFormatted: this.formatVndVi(currentPnl.grossProfitVnd ?? 0),
              deltaPct: grossProfitDeltaPct ?? null,
              tone:
                (currentPnl.grossProfitVnd ?? 0) >= 0
                  ? ('positive' as const)
                  : ('negative' as const),
            },
            {
              labelVi: 'Biên lãi gộp',
              valueFormatted: `${currentPnl.grossMarginPct ?? 0}%`,
              tone: 'neutral' as const,
            },
          ]
        : []),
    ];

    const chartPayload: CopilotChartPayload = {
      chartId: `bi-revenue-pnl-${window.dateFrom}-${window.dateTo}-${granularity.toLowerCase()}-${chartStyle.toLowerCase()}`,
      chartType: chartStyle,
      titleVi:
        chartStyle === CopilotChartType.WATERFALL_PNL
          ? `Thác lợi nhuận P&L (${window.periodLabelVi})`
          : `Biểu đồ doanh thu${canReadCosts ? ' & lãi gộp' : ''} (${window.periodLabelVi})`,
      subtitleVi:
        comparePreviousPeriod && netRevenueDeltaPct !== null
          ? `So với kỳ liền trước (${window.prevDateFrom} -> ${window.prevDateTo}): ${netRevenueDeltaPct >= 0 ? '+' : ''}${netRevenueDeltaPct}%`
          : `Chuỗi thời gian theo ${granularity === 'DAY' ? 'ngày' : granularity === 'WEEK' ? 'tuần' : 'tháng'} (Asia/Ho_Chi_Minh)`,
      periodLabelVi: window.periodLabelVi,
      fromIso: window.fromIso,
      toIso: window.toIso,
      primaryMetricLabelVi:
        chartStyle === CopilotChartType.WATERFALL_PNL
          ? 'Giá trị tầng P&L (VND)'
          : 'Doanh thu thuần (VND)',
      secondaryMetricLabelVi:
        chartStyle === CopilotChartType.WATERFALL_PNL
          ? 'Tỷ trọng (%)'
          : canReadCosts
            ? 'Lợi nhuận gộp (VND)'
            : null,
      valueUnit: CopilotChartValueUnit.VND,
      costDataRedacted: !canReadCosts,
      points,
      summaryKpis,
      csvFilename: `tryvibe-revenue-pnl-${window.dateFrom}-to-${window.dateTo}.csv`,
    };

    const totalDiscountVnd =
      currentPnl.voucherDiscountVnd +
      currentPnl.comboDiscountVnd +
      currentPnl.loyaltyDiscountVnd;

    const deltaClauseVi =
      netRevenueDeltaPct !== null
        ? ` (${netRevenueDeltaPct >= 0 ? 'tăng +' : 'giảm '}${netRevenueDeltaPct}% so với kỳ trước)`
        : '';
    const profitClauseVi = canReadCosts
      ? `, lợi nhuận gộp ${this.formatVndVi(currentPnl.grossProfitVnd ?? 0)} (biên ${currentPnl.grossMarginPct ?? 0}%)`
      : '';
    const summaryVi = `Kỳ ${window.periodLabelVi} ghi nhận ${currentPnl.totalValidOrders} đơn hợp lệ, doanh thu thuần đạt ${this.formatVndVi(currentPnl.netRevenueVnd)}${deltaClauseVi}${profitClauseVi}.`;

    const output: AdminGetRevenuePnlChartOutput = {
      fromIso: window.fromIso,
      toIso: window.toIso,
      periodLabelVi: window.periodLabelVi,
      granularity,
      costDataRedacted: !canReadCosts,
      totalValidOrders: currentPnl.totalValidOrders,
      gmvVnd: currentPnl.gmvVnd,
      discountVnd: totalDiscountVnd,
      refundRmaVnd: currentPnl.rmaRefundVnd,
      netRevenueVnd: currentPnl.netRevenueVnd,
      ...(canReadCosts
        ? {
            realizedCogsVnd: currentPnl.realizedCogsVnd ?? 0,
            grossProfitVnd: currentPnl.grossProfitVnd ?? 0,
            grossMarginPct: currentPnl.grossMarginPct ?? 0,
            ...(grossProfitDeltaPct !== undefined ? { grossProfitDeltaPct } : {}),
          }
        : {}),
      previousNetRevenueVnd,
      netRevenueDeltaPct,
      series,
      chartPayload,
      summaryVi,
      citations: [
        {
          sourceId: `bi:revenue-pnl:${window.dateFrom}:${window.dateTo}`,
          title: `Thác tài chính P&L (${window.periodLabelVi})`,
          snippet: summaryVi,
          score: 1,
        },
      ],
    };

    const envelope = createApiResponse(output, {
      correlationId,
      service: this.config.serviceName,
    });
    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).json(redactBffLayer5Fields(envelope, user.roles, user.permissions));
  }

  // ============================================================================
  // 10. GET /api/v1/admin/bi/operational-bottlenecks (Shift-Start Ops Digest)
  // ============================================================================

  @Get('operational-bottlenecks')
  @RequireAnyPermission(
    Permission.ORDER_READ,
    Permission.CATALOG_PRODUCT_READ,
    Permission.INVENTORY_STOCK_READ,
    Permission.ADMIN_AUDIT_READ,
  )
  async getOperationalBottlenecks(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    if (!this.ensureBiCopilotReadPermission(user, res, correlationId)) {
      return;
    }

    const parsedInput = AdminGetOperationalBottlenecksInputSchema.safeParse({
      slaThresholdHours:
        query.slaThresholdHours !== undefined && String(query.slaThresholdHours).trim() !== ''
          ? Number(query.slaThresholdHours)
          : 24,
      limit:
        query.limit !== undefined && String(query.limit).trim() !== ''
          ? Number(query.limit)
          : 10,
    });

    if (!parsedInput.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Tham số truy vấn điểm nghẽn vận hành không hợp lệ.',
          { issues: parsedInput.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const { slaThresholdHours, limit } = parsedInput.data;
    const canReadCosts = this.canCallerReadCosts(user);
    const internalHeaders = this.buildInternalHeaders(user);
    const nowMs = Date.now();
    const slaCutoffMs = slaThresholdHours * 3_600_000;

    const [
      ordersSettled,
      rmaSettled,
      invHealthSettled,
      promoDraftsSettled,
      hitlProposalsSettled,
    ] = await Promise.allSettled([
      this.proxy.request({
        method: 'GET',
        url: `${this.config.orderRmaServiceUrl}/v1/admin/orders?limit=100`,
        correlationId,
        timeoutMs: 8_000,
        extraHeaders: internalHeaders,
      }),
      this.proxy.request({
        method: 'GET',
        url: `${this.config.orderRmaServiceUrl}/v1/admin/rma?limit=100`,
        correlationId,
        timeoutMs: 8_000,
        extraHeaders: internalHeaders,
      }),
      this.proxy.request({
        method: 'GET',
        url: `${this.config.inventoryServiceUrl}/v1/internal/bi/inventory-health`,
        correlationId,
        timeoutMs: 10_000,
        extraHeaders: internalHeaders,
      }),
      this.proxy.request({
        method: 'GET',
        url: `${this.config.paymentPromoServiceUrl}/v1/promotions/admin?status=NHAP_AI`,
        correlationId,
        timeoutMs: 6_000,
        extraHeaders: internalHeaders,
      }),
      this.proxy.request({
        method: 'GET',
        url: `${this.config.upstreams.mcpCopilotUrl}/internal/admin/ai-proposals?status=PENDING_ADMIN_APPROVAL`,
        correlationId,
        timeoutMs: 6_000,
        extraHeaders: internalHeaders,
      }),
    ]);

    const rawOrders =
      ordersSettled.status === 'fulfilled' && ordersSettled.value.ok
        ? extractDataList(ordersSettled.value.body)
        : [];
    const preShipStatuses = new Set([
      'CONFIRMED',
      'PAID',
      'PROCESSING',
      'PACKING',
      'PENDING_SHIPMENT',
      'READY_TO_SHIP',
      'AWAITING_SHIPMENT',
    ]);
    const delayedOrdersAll: Record<string, unknown>[] = [];
    for (const ord of rawOrders) {
      const statusUpper = String(ord.status ?? '').trim().toUpperCase();
      if (!preShipStatuses.has(statusUpper)) continue;
      const createdAtStr =
        typeof ord.createdAt === 'string'
          ? ord.createdAt
          : typeof ord.created_at === 'string'
            ? ord.created_at
            : '';
      const createdMs = createdAtStr ? Date.parse(createdAtStr) : Number.NaN;
      const ageMs = Number.isFinite(createdMs) ? nowMs - createdMs : 0;
      const isDelayed =
        ord.slaBreached === true ||
        (Number.isFinite(createdMs) && ageMs >= slaCutoffMs);
      if (!isDelayed) continue;

      delayedOrdersAll.push({
        orderId: ord.id ?? null,
        orderCode: ord.orderCode ?? ord.order_code ?? ord.code ?? ord.id ?? 'UNKNOWN',
        status: statusUpper,
        totalVnd: toNonNegInt(
          ord.totalVnd ?? ord.finalTotalVnd ?? ord.grandTotalVnd ?? 0,
        ),
        ageHours: round2(Math.max(0, ageMs) / 3_600_000),
        createdAt: createdAtStr || null,
      });
    }
    delayedOrdersAll.sort(
      (a, b) => toFiniteNumber(b.ageHours, 0) - toFiniteNumber(a.ageHours, 0),
    );

    const rawRmas =
      rmaSettled.status === 'fulfilled' && rmaSettled.value.ok
        ? extractDataList(rmaSettled.value.body)
        : [];
    const closedRmaStatuses = new Set([
      'COMPLETED',
      'REJECTED',
      'CANCELLED',
      'REFUNDED',
      'CLOSED',
    ]);
    const pendingRmasAll: Record<string, unknown>[] = [];
    for (const rma of rawRmas) {
      const statusUpper = String(rma.status ?? '').trim().toUpperCase();
      if (!statusUpper || closedRmaStatuses.has(statusUpper)) continue;
      pendingRmasAll.push({
        rmaId: rma.id ?? rma.rmaId ?? null,
        rmaCode: rma.rmaCode ?? rma.code ?? rma.id ?? 'RMA',
        orderCode: rma.orderCode ?? rma.order_code ?? null,
        status: statusUpper,
        rmaType: rma.rmaType ?? rma.type ?? null,
        reasonCode: rma.reasonCode ?? rma.reason ?? null,
        refundAmountVnd: toNonNegInt(rma.refundAmountVnd ?? rma.refund_amount_vnd ?? 0),
        createdAt: rma.createdAt ?? rma.created_at ?? null,
      });
    }

    const rawInvItems =
      invHealthSettled.status === 'fulfilled' && invHealthSettled.value.ok
        ? extractDataList(invHealthSettled.value.body)
        : [];
    const lowStockAll: Record<string, unknown>[] = [];
    const deadStockAll: Record<string, unknown>[] = [];

    for (const rec of rawInvItems) {
      const skuId = String(rec.skuId ?? rec.sku_id ?? '').trim();
      const skuCode = String(rec.skuCode ?? rec.sku_code ?? skuId).trim();
      if (!skuCode) continue;

      const availableQty = toNonNegInt(rec.availableQty ?? rec.available_qty ?? 0);
      const ropUnits = toNonNegInt(rec.ropUnits ?? rec.rop_units ?? 0);
      const strPct = round2(toFiniteNumber(rec.strPct ?? rec.str_pct, 0));
      const unitsSoldPeriod = toNonNegInt(
        rec.unitsSoldPeriod ?? rec.units_sold_period ?? 0,
      );
      const agingQty = normalizeAgingBuckets(
        rec.agingQty ?? {
          days0To30: rec.agingQty0To30 ?? rec.aging_qty_0_30 ?? 0,
          days31To60: rec.agingQty31To60 ?? rec.aging_qty_31_60 ?? 0,
          days61To90: rec.agingQty61To90 ?? rec.aging_qty_61_90 ?? 0,
          days90Plus: rec.agingQty90Plus ?? rec.aging_qty_90_plus ?? 0,
        },
      );
      const aging61PlusQty = agingQty.days61To90 + agingQty.days90Plus;
      const belowRop =
        typeof rec.belowRop === 'boolean' ? rec.belowRop : availableQty <= ropUnits;
      const restockUrgent =
        belowRop && (unitsSoldPeriod > 0 || strPct >= 50 || ropUnits > 0);
      const isDeadStock =
        rec.deadStockClearanceCandidate === true ||
        (aging61PlusQty > 0 && strPct < 30) ||
        aging61PlusQty >= 5;

      if (belowRop || restockUrgent) {
        lowStockAll.push({
          skuId: skuId || skuCode,
          skuCode,
          productName: rec.productName ?? rec.product_name ?? skuCode,
          warehouseCode: rec.warehouseCode ?? rec.warehouse_code ?? 'ALL',
          availableQty,
          ropUnits,
          unitsSoldPeriod,
          strPct,
        });
      }

      if (isDeadStock && aging61PlusQty > 0) {
        deadStockAll.push({
          skuId: skuId || skuCode,
          skuCode,
          productName: rec.productName ?? rec.product_name ?? skuCode,
          warehouseCode: rec.warehouseCode ?? rec.warehouse_code ?? 'ALL',
          availableQty,
          aging61PlusQty,
          days61To90Qty: agingQty.days61To90,
          days90PlusQty: agingQty.days90Plus,
          strPct,
        });
      }
    }

    lowStockAll.sort(
      (a, b) =>
        toFiniteNumber(a.availableQty, 0) - toFiniteNumber(b.availableQty, 0) ||
        toFiniteNumber(b.unitsSoldPeriod, 0) - toFiniteNumber(a.unitsSoldPeriod, 0),
    );
    deadStockAll.sort(
      (a, b) =>
        toFiniteNumber(b.aging61PlusQty, 0) - toFiniteNumber(a.aging61PlusQty, 0),
    );

    const rawHitlProposals =
      hitlProposalsSettled.status === 'fulfilled' && hitlProposalsSettled.value.ok
        ? extractDataList(hitlProposalsSettled.value.body)
        : [];
    const rawPromoDrafts =
      promoDraftsSettled.status === 'fulfilled' && promoDraftsSettled.value.ok
        ? extractDataList(promoDraftsSettled.value.body).filter(
            (p) =>
              String(p.status ?? '').trim().toUpperCase() === 'NHAP_AI' ||
              String(p.status ?? '').trim().toUpperCase() === 'PENDING_HITL_APPROVAL',
          )
        : [];

    const pendingProposalsAll: Record<string, unknown>[] = [
      ...rawHitlProposals.map((p) => ({
        proposalId: p.proposalId ?? p.id ?? null,
        proposalCode: p.proposalCode ?? p.proposal_code ?? p.id ?? 'PROP',
        proposalType: p.proposalType ?? p.proposal_type ?? 'ADMIN_HITL_PROPOSAL',
        status: p.status ?? 'PENDING_ADMIN_APPROVAL',
        title: p.title ?? 'Đề xuất AI chờ duyệt',
        createdAt: p.createdAt ?? p.created_at ?? null,
      })),
      ...rawPromoDrafts.map((d) => ({
        proposalId: d.id ?? d.code ?? null,
        proposalCode: d.code ?? d.id ?? 'NHAP_AI_PROMO',
        proposalType: 'PROMOTION_CLEARANCE',
        status: d.status ?? 'NHAP_AI',
        title: d.name ?? d.title ?? `Khuyến mãi nháp AI (${String(d.code ?? '')})`,
        createdAt: d.createdAt ?? d.created_at ?? null,
      })),
    ];

    const nowIso = new Date(nowMs).toISOString();
    const summaryVi = `Tổng hợp đầu ca: ${delayedOrdersAll.length} đơn trễ SLA > ${slaThresholdHours}h, ${pendingRmasAll.length} yêu cầu RMA/hoàn tiền chờ xử lý, ${lowStockAll.length} SKU bán chạy chạm ngưỡng ROP, ${deadStockAll.length} SKU tồn lâu > 60 ngày, và ${pendingProposalsAll.length} đề xuất AI chờ Quản trị viên phê duyệt.`;

    const output: AdminGetOperationalBottlenecksOutput = {
      generatedAt: nowIso,
      costDataRedacted: !canReadCosts,
      delayedOrdersCount: delayedOrdersAll.length,
      pendingRmaCount: pendingRmasAll.length,
      lowStockFastMoversCount: lowStockAll.length,
      deadStockCount: deadStockAll.length,
      pendingHitlProposalsCount: pendingProposalsAll.length,
      delayedOrders: delayedOrdersAll.slice(0, limit),
      pendingRmas: pendingRmasAll.slice(0, limit),
      lowStockSkus: lowStockAll.slice(0, limit),
      deadStockSkus: deadStockAll.slice(0, limit),
      pendingProposals: pendingProposalsAll.slice(0, limit),
      summaryVi,
      citations: [
        {
          sourceId: `bi:operational-bottlenecks:${nowIso.slice(0, 10)}`,
          title: 'Báo cáo Điểm nghẽn Vận hành Thời gian thực (OMS · Kho · AI HITL)',
          snippet: summaryVi,
          score: 1,
        },
      ],
    };

    const envelope = createApiResponse(output, {
      correlationId,
      service: this.config.serviceName,
    });
    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).json(redactBffLayer5Fields(envelope, user.roles, user.permissions));
  }
}
