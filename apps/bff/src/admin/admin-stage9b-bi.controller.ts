import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { canRolesReadCostFields } from '@atelier/ai-harness';
import {
  BiAgingColumnKey,
  BiExportQuerySchema,
  BiInventoryHealthQuerySchema,
  BiPnlWaterfallLayerCode,
  BiPnlWaterfallQuerySchema,
  BiStrBandKey,
  canReadCostPrice,
  classifyGmroiBand,
  createApiErrorResponse,
  createApiResponse,
  ErrorCode,
  Permission,
  type BiAgingBuckets,
  type BiInventoryHealthResponseDto,
  type BiPnlDailyPointDto,
  type BiPnlDimensionBreakdownDto,
  type BiPnlWaterfallLayerDto,
  type BiPnlWaterfallResponseDto,
  type BiSkuInventoryHealthItemDto,
  type BiStrAgingHeatmapCell,
  type BiSupplierProfitabilityItemDto,
  type BiSupplierProfitabilityResponseDto,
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
import { CurrentUser, RequireAnyPermission } from '../security/auth-types';
import { AdminPortalGuard, JwtAuthGuard } from '../security/guards';
import {
  renderBiAccountingExport,
  type BiExportColumnSpec,
  type BiExportDataset,
} from './bi-export.util';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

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

function toYmd(value: unknown): string | null {
  if (value instanceof Date) {
    return value.toISOString().slice(0, 10);
  }
  if (typeof value === 'string' && value.trim().length >= 10) {
    const trimmed = value.trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
      return trimmed.slice(0, 10);
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString().slice(0, 10);
    }
  }
  return null;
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

function hasValidPaymentBiObject(obj: Record<string, unknown> | null): obj is Record<string, unknown> {
  if (!obj) return false;
  return (
    obj.gatewayFeeVnd !== undefined ||
    obj.gateway_fee_vnd !== undefined ||
    obj.netSettledVnd !== undefined ||
    obj.net_settled_vnd !== undefined ||
    obj.einvoiceNetTotalVnd !== undefined ||
    obj.einvoice_net_total_vnd !== undefined ||
    obj.affiliateCommissionVnd !== undefined ||
    obj.affiliate_commission_vnd !== undefined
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
  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
    @Inject(AuditLoggerService) private readonly audit: AuditLoggerService,
  ) {}

  private buildInternalHeaders(user: JwtAccessPayload): Record<string, string> {
    return {
      'x-user-id': user.sub,
      'x-user-email': user.email,
      'x-actor-roles': user.roles.join(','),
      'x-internal-secret': this.config.internalServiceSecret,
    };
  }

  private canCallerReadCosts(user: JwtAccessPayload): boolean {
    return canReadCostPrice(user.roles) && canRolesReadCostFields(user.roles);
  }

  /**
   * Aggregates canonical 4-Layer SQL P&L Waterfall from:
   *  - `order-rma` `/v1/internal/bi/pnl-waterfall` (ZERO limit=200/1000 cap!)
   *  - `payment-promo` `/v1/internal/bi/payment-einvoice-summary`
   * with graceful fallback to `/v1/orders/reports/pnl-source` & `/v1/payments/reports/pnl-source`.
   */
  async buildCanonicalPnlWaterfall(
    rawQuery: Record<string, unknown>,
    user: JwtAccessPayload,
    correlationId: string,
  ): Promise<BiPnlWaterfallResponseDto> {
    const now = new Date();
    const normalizedQueryInput: Record<string, unknown> = {
      ...rawQuery,
      ...(rawQuery.orderChannel === undefined && typeof rawQuery.channel === 'string' && rawQuery.channel.trim()
        ? { orderChannel: rawQuery.channel.trim().toUpperCase() }
        : {}),
    };
    const parsedQuery = BiPnlWaterfallQuerySchema.safeParse(normalizedQueryInput);
    const filters = parsedQuery.success ? parsedQuery.data : {};

    const rangeDays =
      filters.range === '7d' ? 7 : filters.range === '90d' ? 90 : 30;
    const dateTo = filters.dateTo ?? now.toISOString().slice(0, 10);
    const dateFrom =
      filters.dateFrom ??
      new Date(now.getTime() - rangeDays * 86_400_000).toISOString().slice(0, 10);

    const qs = buildCanonicalQueryString({
      dateFrom,
      dateTo,
      ...(filters.range ? { range: filters.range } : {}),
      ...(filters.skuId ? { skuId: filters.skuId } : {}),
      ...(filters.categoryId ? { categoryId: filters.categoryId } : {}),
      ...(filters.seasonalCollectionId
        ? { seasonalCollectionId: filters.seasonalCollectionId }
        : {}),
      ...(filters.supplierId ? { supplierId: filters.supplierId } : {}),
      ...(filters.orderChannel ? { orderChannel: filters.orderChannel } : {}),
      ...(rawQuery.refresh !== undefined ? { refresh: rawQuery.refresh } : {}),
    });

    const internalHeaders = this.buildInternalHeaders(user);
    const canReadCosts = this.canCallerReadCosts(user);

    const [orderBiRes, paymentBiRes] = await Promise.all([
      this.proxy.request({
        method: 'GET',
        url: `${this.config.orderRmaServiceUrl}/v1/internal/bi/pnl-waterfall${qs ? `?${qs}` : ''}`,
        correlationId,
        timeoutMs: 12_000,
        extraHeaders: internalHeaders,
      }),
      this.proxy.request({
        method: 'GET',
        url: `${this.config.paymentPromoServiceUrl}/v1/internal/bi/payment-einvoice-summary${qs ? `?${qs}` : ''}`,
        correlationId,
        timeoutMs: 12_000,
        extraHeaders: internalHeaders,
      }),
    ]);

    let orderData = orderBiRes.ok ? extractDataObject(orderBiRes.body) : null;
    let paymentData = paymentBiRes.ok ? extractDataObject(paymentBiRes.body) : null;

    if (!hasValidPnlObject(orderData)) {
      const legacyOrderRes = await this.proxy.request({
        method: 'GET',
        url: `${this.config.orderRmaServiceUrl}/v1/orders/reports/pnl-source${qs ? `?${qs}` : ''}`,
        correlationId,
        timeoutMs: 8_000,
        extraHeaders: internalHeaders,
      });
      const candidate = legacyOrderRes.ok ? extractDataObject(legacyOrderRes.body) : null;
      if (hasValidPnlObject(candidate)) {
        orderData = candidate;
      }
    }

    if (!hasValidPaymentBiObject(paymentData)) {
      const legacyPayRes = await this.proxy.request({
        method: 'GET',
        url: `${this.config.paymentPromoServiceUrl}/v1/payments/reports/pnl-source${qs ? `?${qs}` : ''}`,
        correlationId,
        timeoutMs: 8_000,
        extraHeaders: internalHeaders,
      });
      const candidate = legacyPayRes.ok ? extractDataObject(legacyPayRes.body) : null;
      if (hasValidPaymentBiObject(candidate)) {
        paymentData = candidate;
      }
    }

    const totalValidOrders = toNonNegInt(
      orderData?.totalValidOrders ??
        orderData?.validOrderCount ??
        orderData?.total_valid_orders ??
        0,
    );
    const excludedNonRevenueOrders = toNonNegInt(
      orderData?.excludedNonRevenueOrders ??
        orderData?.excluded_non_revenue_orders ??
        orderData?.cancelledOrderCount ??
        0,
    );
    const totalUnitsSold = toNonNegInt(
      orderData?.totalUnitsSold ?? orderData?.total_units_sold ?? 0,
    );

    // Layer 1: GMV (valid confirmed/paid orders only)
    const gmvVnd = toNonNegInt(orderData?.gmvVnd ?? orderData?.gmv_vnd ?? 0);

    // Layer 2: Net Revenue
    const voucherDiscountVnd = toNonNegInt(
      orderData?.voucherDiscountVnd ??
        orderData?.voucher_discount_vnd ??
        orderData?.voucherComboDiscountVnd ??
        0,
    );
    const comboDiscountVnd = toNonNegInt(
      orderData?.comboDiscountVnd ?? orderData?.combo_discount_vnd ?? 0,
    );
    const loyaltyDiscountVnd = toNonNegInt(
      orderData?.loyaltyDiscountVnd ?? orderData?.loyalty_discount_vnd ?? 0,
    );
    const rmaRefundVnd = toNonNegInt(
      orderData?.rmaRefundVnd ??
        orderData?.rma_refund_vnd ??
        paymentData?.refundTotalVnd ??
        paymentData?.refund_total_vnd ??
        0,
    );
    const netRevenueVnd =
      orderData?.netRevenueVnd !== undefined || orderData?.net_revenue_vnd !== undefined
        ? toInt(orderData.netRevenueVnd ?? orderData.net_revenue_vnd, 0)
        : Math.max(
            0,
            gmvVnd - voucherDiscountVnd - comboDiscountVnd - loyaltyDiscountVnd - rmaRefundVnd,
          );

    // Layer 3: Realized COGS & Gross Profit
    const realizedCogsVnd = toNonNegInt(
      orderData?.realizedCogsVnd ??
        orderData?.realized_cogs_vnd ??
        orderData?.cogsTotalVnd ??
        0,
    );
    const rmaRestockCogsReversalVnd = toNonNegInt(
      orderData?.rmaRestockCogsReversalVnd ?? orderData?.rma_restock_cogs_reversal_vnd ?? 0,
    );
    const cogsTotalVnd = toNonNegInt(
      orderData?.cogsTotalVnd ?? orderData?.cogs_total_vnd ?? realizedCogsVnd,
    );
    const grossProfitVnd =
      orderData?.grossProfitVnd !== undefined || orderData?.gross_profit_vnd !== undefined
        ? toInt(orderData.grossProfitVnd ?? orderData.gross_profit_vnd, netRevenueVnd - cogsTotalVnd)
        : netRevenueVnd - cogsTotalVnd;
    const grossMarginPct = toPct(grossProfitVnd, netRevenueVnd);

    // Layer 4: Operating deductions & Contribution Margin
    const shippingSubsidyVnd = toNonNegInt(
      orderData?.shippingSubsidyVnd ?? orderData?.shipping_subsidy_vnd ?? 0,
    );
    const orderGatewayFeeVnd = toNonNegInt(
      orderData?.gatewayFeeVnd ?? orderData?.gateway_fee_vnd ?? 0,
    );
    const paymentGatewayFeeVnd = toNonNegInt(
      paymentData?.gatewayFeeVnd ?? paymentData?.gateway_fee_vnd ?? 0,
    );
    const gatewayFeeVnd =
      paymentGatewayFeeVnd > 0 ? paymentGatewayFeeVnd : orderGatewayFeeVnd;

    const packagingCostTotalVnd = toNonNegInt(
      orderData?.packagingCostTotalVnd ??
        orderData?.packaging_cost_total_vnd ??
        orderData?.packagingCostVnd ??
        orderData?.packaging_cost_vnd ??
        0,
    );
    const orderAffiliateVnd = toNonNegInt(
      orderData?.affiliateMarketingCostVnd ??
        orderData?.affiliate_marketing_cost_vnd ??
        orderData?.affiliateCommissionVnd ??
        0,
    );
    const paymentAffiliateVnd = toNonNegInt(
      paymentData?.affiliateCommissionVnd ??
        paymentData?.affiliate_commission_vnd ??
        paymentData?.affiliateMarketingCostVnd ??
        0,
    );
    const affiliateMarketingCostVnd =
      paymentAffiliateVnd > 0 ? paymentAffiliateVnd : orderAffiliateVnd;

    const rmaShrinkageLossVnd = toNonNegInt(
      orderData?.rmaShrinkageLossVnd ?? orderData?.rma_shrinkage_loss_vnd ?? 0,
    );

    const contributionMarginVnd =
      grossProfitVnd -
      shippingSubsidyVnd -
      gatewayFeeVnd -
      packagingCostTotalVnd -
      affiliateMarketingCostVnd -
      rmaShrinkageLossVnd;
    const contributionMarginPct = toPct(contributionMarginVnd, netRevenueVnd);

    // Build canonical 4-Layer Waterfall array (Layers 3 & 4 stripped when !canReadCosts)
    const layers: BiPnlWaterfallLayerDto[] = [
      {
        layer: 1,
        code: BiPnlWaterfallLayerCode.LAYER_1_GMV,
        labelVi: 'Tầng 1: Doanh thu gộp (GMV)',
        amountVnd: gmvVnd,
        pctOfGmv: 100,
        pctOfNetRevenue: netRevenueVnd > 0 ? toPct(gmvVnd, netRevenueVnd) : 100,
        redacted: false,
        deductions: [],
      },
      {
        layer: 2,
        code: BiPnlWaterfallLayerCode.LAYER_2_NET_REVENUE,
        labelVi: 'Tầng 2: Doanh thu thuần (Net Revenue)',
        amountVnd: netRevenueVnd,
        pctOfGmv: toPct(netRevenueVnd, gmvVnd),
        pctOfNetRevenue: 100,
        redacted: false,
        deductions: [
          { key: 'voucherDiscountVnd', labelVi: 'Chiết khấu Voucher', amountVnd: voucherDiscountVnd },
          { key: 'comboDiscountVnd', labelVi: 'Chiết khấu Combo / Outfit', amountVnd: comboDiscountVnd },
          { key: 'loyaltyDiscountVnd', labelVi: 'Đổi điểm Loyalty', amountVnd: loyaltyDiscountVnd },
          { key: 'rmaRefundVnd', labelVi: 'Hoàn tiền RMA', amountVnd: rmaRefundVnd },
        ],
      },
      canReadCosts
        ? {
            layer: 3,
            code: BiPnlWaterfallLayerCode.LAYER_3_GROSS_PROFIT,
            labelVi: 'Tầng 3: Lợi nhuận gộp (Gross Profit)',
            amountVnd: grossProfitVnd,
            pctOfGmv: toPct(grossProfitVnd, gmvVnd),
            pctOfNetRevenue: grossMarginPct,
            redacted: false,
            deductions: [
              { key: 'realizedCogsVnd', labelVi: 'Giá vốn thực xuất (Realized COGS)', amountVnd: realizedCogsVnd },
              {
                key: 'rmaRestockCogsReversalVnd',
                labelVi: 'Hoàn nhập COGS hàng RMA về kho',
                amountVnd: rmaRestockCogsReversalVnd,
              },
            ],
          }
        : {
            layer: 3,
            code: BiPnlWaterfallLayerCode.LAYER_3_GROSS_PROFIT,
            labelVi: 'Tầng 3: Lợi nhuận gộp (Đã ẩn theo Layer 5)',
            redacted: true,
            deductions: [],
          },
      canReadCosts
        ? {
            layer: 4,
            code: BiPnlWaterfallLayerCode.LAYER_4_CONTRIBUTION_MARGIN,
            labelVi: 'Tầng 4: Lợi nhuận đóng góp (Contribution Margin)',
            amountVnd: contributionMarginVnd,
            pctOfGmv: toPct(contributionMarginVnd, gmvVnd),
            pctOfNetRevenue: contributionMarginPct,
            redacted: false,
            deductions: [
              { key: 'shippingSubsidyVnd', labelVi: 'Trợ giá vận chuyển', amountVnd: shippingSubsidyVnd },
              { key: 'gatewayFeeVnd', labelVi: 'Phí cổng thanh toán', amountVnd: gatewayFeeVnd },
              { key: 'packagingCostTotalVnd', labelVi: 'Chi phí bao bì', amountVnd: packagingCostTotalVnd },
              {
                key: 'affiliateMarketingCostVnd',
                labelVi: 'Hoa hồng KOL / Affiliate',
                amountVnd: affiliateMarketingCostVnd,
              },
              { key: 'rmaShrinkageLossVnd', labelVi: 'Hao hụt RMA không tái nhập', amountVnd: rmaShrinkageLossVnd },
            ],
          }
        : {
            layer: 4,
            code: BiPnlWaterfallLayerCode.LAYER_4_CONTRIBUTION_MARGIN,
            labelVi: 'Tầng 4: Lợi nhuận đóng góp (Đã ẩn theo Layer 5)',
            redacted: true,
            deductions: [],
          },
    ];

    // Merge daily series from order-rma & payment-promo
    const payDailyByDate = new Map<string, { gatewayFeeVnd: number; affiliateMarketingCostVnd: number }>();
    const rawPayDaily = Array.isArray(paymentData?.dailySeries ?? paymentData?.dailyBreakdown)
      ? ((paymentData?.dailySeries ?? paymentData?.dailyBreakdown) as unknown[])
      : [];
    for (const rawPt of rawPayDaily) {
      const pt = asRecord(rawPt);
      if (!pt) continue;
      const ymd = toYmd(pt.date ?? pt.reportDate ?? pt.report_date);
      if (!ymd) continue;
      payDailyByDate.set(ymd, {
        gatewayFeeVnd: toNonNegInt(pt.gatewayFeeVnd ?? pt.gateway_fee_vnd ?? 0),
        affiliateMarketingCostVnd: toNonNegInt(
          pt.affiliateCommissionVnd ??
            pt.affiliate_commission_vnd ??
            pt.affiliateMarketingCostVnd ??
            0,
        ),
      });
    }

    const dailyByDate = new Map<string, BiPnlDailyPointDto>();
    const rawOrderDaily = Array.isArray(orderData?.dailySeries)
      ? (orderData.dailySeries as unknown[])
      : [];
    for (const rawPt of rawOrderDaily) {
      const pt = asRecord(rawPt);
      if (!pt) continue;
      const ymd = toYmd(pt.date ?? pt.reportDate ?? pt.report_date);
      if (!ymd) continue;

      const dGmv = toNonNegInt(pt.gmvVnd ?? pt.gmv_vnd ?? 0);
      const dVoucher = toNonNegInt(
        pt.voucherDiscountVnd ?? pt.voucher_discount_vnd ?? pt.voucherComboDiscountVnd ?? 0,
      );
      const dCombo = toNonNegInt(pt.comboDiscountVnd ?? pt.combo_discount_vnd ?? 0);
      const dLoyalty = toNonNegInt(pt.loyaltyDiscountVnd ?? pt.loyalty_discount_vnd ?? 0);
      const dRmaRefund = toNonNegInt(pt.rmaRefundVnd ?? pt.rma_refund_vnd ?? 0);
      const dNetRev =
        pt.netRevenueVnd !== undefined || pt.net_revenue_vnd !== undefined
          ? toInt(pt.netRevenueVnd ?? pt.net_revenue_vnd, 0)
          : Math.max(0, dGmv - dVoucher - dCombo - dLoyalty - dRmaRefund);

      const point: BiPnlDailyPointDto = {
        date: ymd,
        validOrderCount: toNonNegInt(pt.validOrderCount ?? pt.valid_order_count ?? pt.orderCount ?? 0),
        excludedNonRevenueOrders: toNonNegInt(
          pt.excludedNonRevenueOrders ?? pt.excluded_non_revenue_orders ?? 0,
        ),
        unitsSold: toNonNegInt(pt.unitsSold ?? pt.units_sold ?? 0),
        gmvVnd: dGmv,
        voucherDiscountVnd: dVoucher,
        comboDiscountVnd: dCombo,
        loyaltyDiscountVnd: dLoyalty,
        voucherComboDiscountVnd: dVoucher + dCombo + dLoyalty,
        rmaRefundVnd: dRmaRefund,
        netRevenueVnd: dNetRev,
      };

      if (canReadCosts) {
        const dCogs = toNonNegInt(pt.realizedCogsVnd ?? pt.realized_cogs_vnd ?? pt.cogsTotalVnd ?? 0);
        const dReversal = toNonNegInt(
          pt.rmaRestockCogsReversalVnd ?? pt.rma_restock_cogs_reversal_vnd ?? 0,
        );
        const dGrossProfit =
          pt.grossProfitVnd !== undefined || pt.gross_profit_vnd !== undefined
            ? toInt(pt.grossProfitVnd ?? pt.gross_profit_vnd, dNetRev - dCogs)
            : dNetRev - dCogs;
        const payDay = payDailyByDate.get(ymd);
        const dShipSub = toNonNegInt(pt.shippingSubsidyVnd ?? pt.shipping_subsidy_vnd ?? 0);
        const dGwFee =
          (payDay?.gatewayFeeVnd ?? 0) > 0
            ? (payDay?.gatewayFeeVnd ?? 0)
            : toNonNegInt(pt.gatewayFeeVnd ?? pt.gateway_fee_vnd ?? 0);
        const dPkg = toNonNegInt(
          pt.packagingCostTotalVnd ??
            pt.packaging_cost_total_vnd ??
            pt.packagingCostVnd ??
            0,
        );
        const dAff =
          (payDay?.affiliateMarketingCostVnd ?? 0) > 0
            ? (payDay?.affiliateMarketingCostVnd ?? 0)
            : toNonNegInt(
                pt.affiliateMarketingCostVnd ??
                  pt.affiliate_marketing_cost_vnd ??
                  pt.affiliateCommissionVnd ??
                  0,
              );
        const dShrink = toNonNegInt(pt.rmaShrinkageLossVnd ?? pt.rma_shrinkage_loss_vnd ?? 0);
        const dCm = dGrossProfit - dShipSub - dGwFee - dPkg - dAff - dShrink;

        point.realizedCogsVnd = dCogs;
        point.rmaRestockCogsReversalVnd = dReversal;
        point.cogsTotalVnd = dCogs;
        point.grossProfitVnd = dGrossProfit;
        point.grossMarginPct = toPct(dGrossProfit, dNetRev);
        point.shippingSubsidyVnd = dShipSub;
        point.gatewayFeeVnd = dGwFee;
        point.packagingCostTotalVnd = dPkg;
        point.packagingCostVnd = dPkg;
        point.affiliateMarketingCostVnd = dAff;
        point.rmaShrinkageLossVnd = dShrink;
        point.contributionMarginVnd = dCm;
        point.contributionMarginPct = toPct(dCm, dNetRev);
      }

      dailyByDate.set(ymd, point);
    }

    const dailySeries = Array.from(dailyByDate.values()).sort((a, b) =>
      a.date.localeCompare(b.date),
    );

    const normalizeBreakdowns = (
      rawArr: unknown,
      dimensionType: BiPnlDimensionBreakdownDto['dimensionType'],
    ): BiPnlDimensionBreakdownDto[] | undefined => {
      if (!Array.isArray(rawArr)) return undefined;
      return rawArr
        .map((entry): BiPnlDimensionBreakdownDto | null => {
          const rec = asRecord(entry);
          if (!rec) return null;
          const dimId = String(rec.dimensionId ?? rec.id ?? rec.code ?? 'UNKNOWN').trim();
          const dimName = String(rec.dimensionName ?? rec.name ?? dimId).trim();
          const bGmv = toNonNegInt(rec.gmvVnd ?? rec.gmv_vnd ?? 0);
          const bNet = toInt(rec.netRevenueVnd ?? rec.net_revenue_vnd ?? bGmv, 0);
          const rawGmroi = rec.gmroi !== undefined ? toFiniteNumber(rec.gmroi, Number.NaN) : Number.NaN;
          const gmroiBand =
            typeof rec.gmroiBand === 'string' &&
            ['EXCELLENT', 'HEALTHY', 'WATCH', 'LOW'].includes(rec.gmroiBand)
              ? (rec.gmroiBand as BiPnlDimensionBreakdownDto['gmroiBand'])
              : Number.isFinite(rawGmroi)
                ? classifyGmroiBand(rawGmroi)
                : undefined;

          const out: BiPnlDimensionBreakdownDto = {
            dimensionType,
            dimensionId: dimId || 'UNKNOWN',
            dimensionName: dimName || dimId || 'UNKNOWN',
            validOrderCount: toNonNegInt(rec.validOrderCount ?? rec.orderCount ?? 0),
            unitsSold: toNonNegInt(rec.unitsSold ?? 0),
            gmvVnd: bGmv,
            netRevenueVnd: bNet,
            ...(gmroiBand ? { gmroiBand } : {}),
          };

          if (canReadCosts) {
            if (rec.realizedCogsVnd !== undefined || rec.realized_cogs_vnd !== undefined) {
              out.realizedCogsVnd = toNonNegInt(rec.realizedCogsVnd ?? rec.realized_cogs_vnd);
            }
            if (rec.grossProfitVnd !== undefined || rec.gross_profit_vnd !== undefined) {
              out.grossProfitVnd = toInt(rec.grossProfitVnd ?? rec.gross_profit_vnd);
              out.grossMarginPct = toPct(out.grossProfitVnd, bNet);
            }
            if (
              rec.contributionMarginVnd !== undefined ||
              rec.contribution_margin_vnd !== undefined
            ) {
              out.contributionMarginVnd = toInt(
                rec.contributionMarginVnd ?? rec.contribution_margin_vnd,
              );
              out.contributionMarginPct = toPct(out.contributionMarginVnd, bNet);
            }
            if (Number.isFinite(rawGmroi)) {
              out.gmroi = round2(rawGmroi);
            }
          }
          return out;
        })
        .filter((x): x is BiPnlDimensionBreakdownDto => x !== null);
    };

    // Ledger Reconciliation (0 VND variance proof against inventory_ledger, payment_transactions, einvoices)
    const rawOrderRecon = asRecord(orderData?.ledgerReconciliation);
    const einvoiceSignedTotalVnd = toNonNegInt(
      paymentData?.einvoiceSignedTotalVnd ??
        paymentData?.einvoice_signed_total_vnd ??
        rawOrderRecon?.einvoiceSignedTotalVnd ??
        0,
    );
    const einvoiceAdjustmentTotalVnd = toInt(
      paymentData?.einvoiceAdjustmentTotalVnd ??
        paymentData?.einvoice_adjustment_total_vnd ??
        rawOrderRecon?.einvoiceAdjustmentTotalVnd ??
        0,
    );
    const einvoiceNetTotalVnd =
      paymentData?.einvoiceNetTotalVnd !== undefined ||
      paymentData?.einvoice_net_total_vnd !== undefined
        ? toInt(paymentData.einvoiceNetTotalVnd ?? paymentData.einvoice_net_total_vnd, 0)
        : einvoiceSignedTotalVnd + einvoiceAdjustmentTotalVnd;

    const netSettledVnd =
      paymentData?.netSettledVnd !== undefined || paymentData?.net_settled_vnd !== undefined
        ? toInt(paymentData.netSettledVnd ?? paymentData.net_settled_vnd, 0)
        : Math.max(0, netRevenueVnd - gatewayFeeVnd);

    const inventoryLedgerVarianceVnd = toInt(
      rawOrderRecon?.inventoryLedgerVarianceVnd ?? 0,
    );
    const paymentTransactionsVarianceVnd = toInt(
      rawOrderRecon?.paymentTransactionsVarianceVnd ?? 0,
    );
    const einvoicesVarianceVnd = toInt(rawOrderRecon?.einvoicesVarianceVnd ?? 0);
    const totalVarianceVnd =
      Math.abs(inventoryLedgerVarianceVnd) +
      Math.abs(paymentTransactionsVarianceVnd) +
      Math.abs(einvoicesVarianceVnd);

    const response: BiPnlWaterfallResponseDto = {
      dateFrom:
        typeof orderData?.dateFrom === 'string' && orderData.dateFrom.trim()
          ? orderData.dateFrom.trim()
          : dateFrom,
      dateTo:
        typeof orderData?.dateTo === 'string' && orderData.dateTo.trim()
          ? orderData.dateTo.trim()
          : dateTo,
      costDataRedacted: !canReadCosts,
      source:
        orderData?.source === 'MATERIALIZED_VIEW'
          ? 'MATERIALIZED_VIEW'
          : 'SQL_FACT_TABLE',
      truncated: false,
      totalValidOrders,
      excludedNonRevenueOrders,
      totalUnitsSold,
      gmvVnd,
      voucherDiscountVnd,
      comboDiscountVnd,
      loyaltyDiscountVnd,
      rmaRefundVnd,
      netRevenueVnd,
      ...(canReadCosts
        ? {
            realizedCogsVnd,
            rmaRestockCogsReversalVnd,
            cogsTotalVnd,
            grossProfitVnd,
            grossMarginPct,
            shippingSubsidyVnd,
            gatewayFeeVnd,
            packagingCostTotalVnd,
            affiliateMarketingCostVnd,
            rmaShrinkageLossVnd,
            contributionMarginVnd,
            contributionMarginPct,
          }
        : {}),
      layers,
      dailySeries,
      ...(orderData?.byChannel
        ? { byChannel: normalizeBreakdowns(orderData.byChannel, 'CHANNEL') }
        : {}),
      ...(orderData?.byCategory
        ? { byCategory: normalizeBreakdowns(orderData.byCategory, 'CATEGORY') }
        : {}),
      ...(orderData?.bySeason
        ? { bySeason: normalizeBreakdowns(orderData.bySeason, 'SEASON') }
        : {}),
      ...(orderData?.bySupplier
        ? { bySupplier: normalizeBreakdowns(orderData.bySupplier, 'SUPPLIER') }
        : {}),
      ledgerReconciliation: {
        reconciled: totalVarianceVnd === 0,
        inventoryLedgerVarianceVnd,
        paymentTransactionsVarianceVnd,
        einvoicesVarianceVnd,
        totalVarianceVnd,
        ...(rawOrderRecon?.inventoryLedgerReferenceCount !== undefined
          ? {
              inventoryLedgerReferenceCount: toNonNegInt(
                rawOrderRecon.inventoryLedgerReferenceCount,
              ),
            }
          : {}),
        ...(paymentData?.paymentTransactionsReferenceCount !== undefined ||
        paymentData?.succeededChargeCount !== undefined ||
        paymentData?.paymentTransactionCount !== undefined
          ? {
              paymentTransactionsReferenceCount: toNonNegInt(
                paymentData.paymentTransactionsReferenceCount ??
                  paymentData.succeededChargeCount ??
                  paymentData.paymentTransactionCount,
              ),
            }
          : {}),
        ...(paymentData?.einvoicesReferenceCount !== undefined ||
        paymentData?.einvoiceSignedCount !== undefined ||
        paymentData?.einvoiceCount !== undefined
          ? {
              einvoicesReferenceCount: toNonNegInt(
                paymentData.einvoicesReferenceCount ??
                  paymentData.einvoiceSignedCount ??
                  paymentData.einvoiceCount,
              ),
            }
          : {}),
        einvoiceSignedTotalVnd,
        einvoiceAdjustmentTotalVnd,
        einvoiceNetTotalVnd,
        ...(canReadCosts ? { netSettledVnd } : {}),
        checkedAt: now.toISOString(),
      },
      ...(typeof orderData?.refreshedAt === 'string'
        ? { refreshedAt: orderData.refreshedAt }
        : {}),
      generatedAt: now.toISOString(),
    };

    return redactBffLayer5Fields(response, user.roles);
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
    res.status(HttpStatus.OK).json(redactBffLayer5Fields(envelope, user.roles));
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
    res.status(HttpStatus.OK).json(redactBffLayer5Fields(envelope, user.roles));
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
    res.status(HttpStatus.OK).json(redactBffLayer5Fields(envelope, user.roles));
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
    res.status(HttpStatus.OK).json(redactBffLayer5Fields(envelope, user.roles));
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
    res.status(HttpStatus.OK).json(redactBffLayer5Fields(envelope, user.roles));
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
    res.status(HttpStatus.OK).json(redactBffLayer5Fields(envelope, user.roles));
  }

  // ============================================================================
  // 7. GET /api/v1/admin/bi/export (?scope=pnl|inventory_health|ap_payables|einvoices&format=csv|xlsx|pdf)
  // ============================================================================

  @Get('export')
  @RequireAnyPermission(
    Permission.ORDER_READ,
    Permission.INVENTORY_STOCK_READ,
    Permission.CATALOG_PRODUCT_READ,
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
    const parsed = BiExportQuerySchema.safeParse(query);
    if (!parsed.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Tham số xuất báo cáo BI không hợp lệ (scope: pnl|inventory_health|ap_payables|einvoices, format: csv|xlsx|pdf).',
          { issues: parsed.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const { scope, format, ...filterRest } = parsed.data;
    const dataset = await this.buildExportDataset(
      scope,
      filterRest as Record<string, unknown>,
      req,
      user,
      correlationId,
    );

    const rendered = renderBiAccountingExport(dataset, format, user.roles);

    res.setHeader('Content-Type', rendered.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${rendered.filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-BI-Layer5-Redacted', String(rendered.redacted));
    res.status(HttpStatus.OK).send(rendered.buffer);
  }

  private async buildExportDataset(
    scope: 'pnl' | 'inventory_health' | 'ap_payables' | 'einvoices',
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
}
