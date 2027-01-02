import { Inject, Injectable } from '@nestjs/common';
import {
  asRecord,
  BiPnlWaterfallLayerCode,
  BiPnlWaterfallQuerySchema,
  canReadCostPrice,
  classifyGmroiBand,
  type BiPnlDailyPointDto,
  type BiPnlDimensionBreakdownDto,
  type BiPnlWaterfallLayerDto,
  type BiPnlWaterfallResponseDto,
  type JwtAccessPayload,
  type PnlWaterfallDailyPointDto,
  type PnlWaterfallResponse,
  type PnlWaterfallTopSkuDto,
} from '@atelier/contracts';
import { HttpProxyService } from '../common/http-proxy.service';
import {
  buildCanonicalQueryString,
  redactBffLayer5Fields,
} from '../common/sanitize';
import { BFF_CONFIG_TOKEN, type BffConfig } from '../config/env';

function extractDataObject(body: unknown): Record<string, unknown> | null {
  const root = asRecord(body);
  if (!root) return null;
  return root.data !== undefined ? asRecord(root.data) : root;
}

function toFiniteNumber(value: unknown, fallback = 0): number {
  if (value === null || value === undefined || value === '') return fallback;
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
  if (!Number.isFinite(denominator) || denominator <= 0) return 0;
  return round2((numerator / denominator) * 100);
}

function hasValidPnlObject(obj: Record<string, unknown> | null): obj is Record<string, unknown> {
  return Boolean(
    obj &&
      (obj.gmvVnd !== undefined ||
        obj.gmv_vnd !== undefined ||
        obj.netRevenueVnd !== undefined ||
        obj.net_revenue_vnd !== undefined ||
        obj.totalValidOrders !== undefined ||
        obj.validOrderCount !== undefined),
  );
}

function hasValidPaymentBiObject(obj: Record<string, unknown> | null): obj is Record<string, unknown> {
  return Boolean(
    obj &&
      (obj.gatewayFeeVnd !== undefined ||
        obj.gateway_fee_vnd !== undefined ||
        obj.netSettledVnd !== undefined ||
        obj.net_settled_vnd !== undefined ||
        obj.einvoiceNetTotalVnd !== undefined ||
        obj.einvoice_net_total_vnd !== undefined ||
        obj.affiliateCommissionVnd !== undefined ||
        obj.affiliate_commission_vnd !== undefined),
  );
}

export interface MergedSqlPnlWaterfallResult {
  canReadCosts: boolean;
  dateFrom: string | undefined;
  dateTo: string | undefined;
  range: '7d' | '30d' | '90d';
  rangeDays: number;
  pnl: PnlWaterfallResponse;
  highRmaSkusFromSql: Array<Record<string, unknown>>;
  sources: {
    orderPnlOk: boolean;
    paymentPnlOk: boolean;
    usedPaymentWaterfallFallback: boolean;
  };
}

interface UnifiedPnlSources {
  now: Date;
  canReadCosts: boolean;
  orderData: Record<string, unknown> | null;
  paymentData: Record<string, unknown> | null;
  orderPnlOk: boolean;
  paymentPnlOk: boolean;
  usedPaymentWaterfallFallback: boolean;
  payDailyByDate: Map<string, { gatewayFeeVnd: number; affiliateCostVnd: number }>;
}

@Injectable()
export class BiPnlWaterfallService {
  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
  ) {}

  private buildInternalHeaders(user: JwtAccessPayload): Record<string, string> {
    return {
      'x-user-id': user.sub,
      'x-user-email': user.email,
      'x-actor-roles': user.roles.join(','),
      'x-internal-secret': this.config.internalServiceSecret,
    };
  }

  private async fetchUpstreamPnlSources(
    qs: string,
    user: JwtAccessPayload,
    correlationId: string,
    allowPaymentWaterfallFallback: boolean,
  ): Promise<UnifiedPnlSources> {
    const now = new Date();
    const canReadCosts = canReadCostPrice(user.roles, user.permissions);
    const internalHeaders = this.buildInternalHeaders(user);
    const suffix = qs ? `?${qs}` : '';

    const [orderBiRes, paymentBiRes] = await Promise.all([
      this.proxy.request({
        method: 'GET',
        url: `${this.config.orderRmaServiceUrl}/v1/internal/bi/pnl-waterfall${suffix}`,
        correlationId,
        timeoutMs: 12_000,
        extraHeaders: internalHeaders,
      }),
      this.proxy.request({
        method: 'GET',
        url: `${this.config.paymentPromoServiceUrl}/v1/internal/bi/payment-einvoice-summary${suffix}`,
        correlationId,
        timeoutMs: 12_000,
        extraHeaders: internalHeaders,
      }),
    ]);

    let orderData = orderBiRes.ok ? extractDataObject(orderBiRes.body) : null;
    let paymentData = paymentBiRes.ok ? extractDataObject(paymentBiRes.body) : null;
    let orderPnlOk = hasValidPnlObject(orderData);
    let paymentPnlOk = hasValidPaymentBiObject(paymentData);
    let usedPaymentWaterfallFallback = false;

    if (!orderPnlOk) orderData = null;
    if (!paymentPnlOk) paymentData = null;

    if (!orderData || !paymentData) {
      const [legacyOrderRes, legacyPayRes] = await Promise.all([
        !orderData
          ? this.proxy.request({
              method: 'GET',
              url: `${this.config.orderRmaServiceUrl}/v1/orders/reports/pnl-source${suffix}`,
              correlationId,
              timeoutMs: 8_000,
              extraHeaders: internalHeaders,
            })
          : Promise.resolve(null),
        !paymentData
          ? this.proxy.request({
              method: 'GET',
              url: `${this.config.paymentPromoServiceUrl}/v1/payments/reports/pnl-source${suffix}`,
              correlationId,
              timeoutMs: 8_000,
              extraHeaders: internalHeaders,
            })
          : Promise.resolve(null),
      ]);

      const orderCand = legacyOrderRes?.ok ? extractDataObject(legacyOrderRes.body) : null;
      if (hasValidPnlObject(orderCand)) {
        orderData = orderCand;
        orderPnlOk = true;
      }
      const payCand = legacyPayRes?.ok ? extractDataObject(legacyPayRes.body) : null;
      if (hasValidPaymentBiObject(payCand)) {
        paymentData = payCand;
        paymentPnlOk = true;
      }
    }

    if (allowPaymentWaterfallFallback && !orderData && !paymentData) {
      const waterfallRes = await this.proxy.request({
        method: 'GET',
        url: `${this.config.paymentPromoServiceUrl}/v1/payments/reports/pnl-waterfall${suffix}`,
        correlationId,
        timeoutMs: 8_000,
        extraHeaders: internalHeaders,
      });
      if (waterfallRes.ok) {
        const merged = extractDataObject(waterfallRes.body);
        orderData = merged;
        paymentData = merged;
        usedPaymentWaterfallFallback = true;
      }
    }

    const payDailyByDate = new Map<string, { gatewayFeeVnd: number; affiliateCostVnd: number }>();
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
        affiliateCostVnd: toNonNegInt(
          pt.affiliateCommissionVnd ??
            pt.affiliate_commission_vnd ??
            pt.affiliateMarketingCostVnd ??
            0,
        ),
      });
    }

    return {
      now,
      canReadCosts,
      orderData,
      paymentData,
      orderPnlOk,
      paymentPnlOk,
      usedPaymentWaterfallFallback,
      payDailyByDate,
    };
  }

  async buildCanonicalPnlWaterfall(
    rawQuery: Record<string, unknown>,
    user: JwtAccessPayload,
    correlationId: string,
  ): Promise<BiPnlWaterfallResponseDto> {
    const now = new Date();
    const normalizedQueryInput: Record<string, unknown> = {
      ...rawQuery,
      ...(rawQuery.orderChannel === undefined &&
      typeof rawQuery.channel === 'string' &&
      rawQuery.channel.trim()
        ? { orderChannel: rawQuery.channel.trim().toUpperCase() }
        : {}),
    };
    const parsedQuery = BiPnlWaterfallQuerySchema.safeParse(normalizedQueryInput);
    const filters = parsedQuery.success ? parsedQuery.data : {};

    const rangeDays = filters.range === '7d' ? 7 : filters.range === '90d' ? 90 : 30;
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

    const { canReadCosts, orderData, paymentData, payDailyByDate } =
      await this.fetchUpstreamPnlSources(qs, user, correlationId, false);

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

    const gmvVnd = toNonNegInt(orderData?.gmvVnd ?? orderData?.gmv_vnd ?? 0);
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

    const shippingSubsidyVnd = toNonNegInt(
      orderData?.shippingSubsidyVnd ?? orderData?.shipping_subsidy_vnd ?? 0,
    );
    const paymentGatewayFeeVnd = toNonNegInt(
      paymentData?.gatewayFeeVnd ?? paymentData?.gateway_fee_vnd ?? 0,
    );
    const gatewayFeeVnd =
      paymentGatewayFeeVnd > 0
        ? paymentGatewayFeeVnd
        : toNonNegInt(orderData?.gatewayFeeVnd ?? orderData?.gateway_fee_vnd ?? 0);

    const packagingCostTotalVnd = toNonNegInt(
      orderData?.packagingCostTotalVnd ??
        orderData?.packaging_cost_total_vnd ??
        orderData?.packagingCostVnd ??
        orderData?.packaging_cost_vnd ??
        0,
    );
    const paymentAffiliateVnd = toNonNegInt(
      paymentData?.affiliateCommissionVnd ??
        paymentData?.affiliate_commission_vnd ??
        paymentData?.affiliateMarketingCostVnd ??
        0,
    );
    const affiliateMarketingCostVnd =
      paymentAffiliateVnd > 0
        ? paymentAffiliateVnd
        : toNonNegInt(
            orderData?.affiliateMarketingCostVnd ??
              orderData?.affiliate_marketing_cost_vnd ??
              orderData?.affiliateCommissionVnd ??
              0,
          );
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
          pt.packagingCostTotalVnd ?? pt.packaging_cost_total_vnd ?? pt.packagingCostVnd ?? 0,
        );
        const dAff =
          (payDay?.affiliateCostVnd ?? 0) > 0
            ? (payDay?.affiliateCostVnd ?? 0)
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

    const inventoryLedgerVarianceVnd = toInt(rawOrderRecon?.inventoryLedgerVarianceVnd ?? 0);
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

    return redactBffLayer5Fields(response, user.roles, user.permissions);
  }

  async fetchMergedSqlPnlWaterfall(
    query: Record<string, unknown>,
    user: JwtAccessPayload,
    correlationId: string,
  ): Promise<MergedSqlPnlWaterfallResult> {
    const now = new Date();
    const rawRange =
      typeof query.range === 'string' ? query.range.trim().toLowerCase() : '';
    const range: '7d' | '30d' | '90d' =
      rawRange === '7d' ? '7d' : rawRange === '90d' ? '90d' : '30d';
    const rangeDays = range === '7d' ? 7 : range === '90d' ? 90 : 30;

    const explicitDateFrom =
      typeof query.dateFrom === 'string' && query.dateFrom.trim().length > 0
        ? query.dateFrom.trim()
        : typeof query.from === 'string' && query.from.trim().length > 0
          ? query.from.trim()
          : undefined;
    const explicitDateTo =
      typeof query.dateTo === 'string' && query.dateTo.trim().length > 0
        ? query.dateTo.trim()
        : typeof query.to === 'string' && query.to.trim().length > 0
          ? query.to.trim()
          : undefined;
    const hasExplicitDateBounds = Boolean(explicitDateFrom || explicitDateTo);

    let dateFrom = explicitDateFrom;
    let dateTo = explicitDateTo;

    if (!dateFrom && (rawRange === '7d' || rawRange === '30d' || rawRange === '90d')) {
      dateFrom = new Date(now.getTime() - rangeDays * 86_400_000).toISOString();
      dateTo = dateTo ?? now.toISOString();
    }

    const resolvedOrderChannel =
      typeof query.orderChannel === 'string' && query.orderChannel.trim()
        ? query.orderChannel.trim().toUpperCase()
        : typeof query.channel === 'string' && query.channel.trim()
          ? query.channel.trim().toUpperCase()
          : undefined;

    const qs = buildCanonicalQueryString({
      ...(dateFrom ? { dateFrom } : {}),
      ...(dateTo ? { dateTo } : {}),
      ...(!hasExplicitDateBounds &&
      (rawRange === '7d' || rawRange === '30d' || rawRange === '90d')
        ? { range }
        : {}),
      ...(typeof query.skuId === 'string' && query.skuId.trim()
        ? { skuId: query.skuId.trim() }
        : {}),
      ...(typeof query.categoryId === 'string' && query.categoryId.trim()
        ? { categoryId: query.categoryId.trim() }
        : {}),
      ...(typeof query.seasonalCollectionId === 'string' && query.seasonalCollectionId.trim()
        ? { seasonalCollectionId: query.seasonalCollectionId.trim() }
        : {}),
      ...(typeof query.supplierId === 'string' && query.supplierId.trim()
        ? { supplierId: query.supplierId.trim() }
        : {}),
      ...(resolvedOrderChannel
        ? { channel: resolvedOrderChannel, orderChannel: resolvedOrderChannel }
        : {}),
    });

    const {
      canReadCosts,
      orderData,
      paymentData,
      orderPnlOk,
      paymentPnlOk,
      usedPaymentWaterfallFallback,
      payDailyByDate,
    } = await this.fetchUpstreamPnlSources(qs, user, correlationId, true);

    const gmvVnd = toNonNegInt(orderData?.gmvVnd ?? paymentData?.gmvVnd ?? 0);
    const stage9bCombinedDiscountVnd =
      toFiniteNumber(orderData?.voucherDiscountVnd, 0) +
      toFiniteNumber(orderData?.comboDiscountVnd, 0) +
      toFiniteNumber(orderData?.loyaltyDiscountVnd, 0);
    const voucherComboDiscountVnd = toNonNegInt(
      toFiniteNumber(
        orderData?.voucherComboDiscountVnd,
        stage9bCombinedDiscountVnd > 0
          ? stage9bCombinedDiscountVnd
          : toFiniteNumber(paymentData?.voucherComboDiscountVnd, 0),
      ),
    );
    const rmaRefundVnd = toNonNegInt(
      toFiniteNumber(
        orderData?.rmaRefundVnd,
        toFiniteNumber(paymentData?.rmaRefundVnd ?? paymentData?.refundTotalVnd, 0),
      ),
    );
    const netRevenueVnd =
      orderData?.netRevenueVnd !== undefined
        ? toInt(orderData.netRevenueVnd, 0)
        : Math.max(0, gmvVnd - voucherComboDiscountVnd - rmaRefundVnd);

    const realizedCogsVnd = toNonNegInt(
      toFiniteNumber(
        orderData?.realizedCogsVnd ?? orderData?.cogsTotalVnd,
        toFiniteNumber(paymentData?.realizedCogsVnd, 0),
      ),
    );
    const rmaRestockCogsReversalVnd = toNonNegInt(
      toFiniteNumber(
        orderData?.rmaRestockCogsReversalVnd,
        toFiniteNumber(paymentData?.rmaRestockCogsReversalVnd, 0),
      ),
    );
    const grossProfitVnd = netRevenueVnd - realizedCogsVnd;
    const grossMarginPct = toPct(grossProfitVnd, netRevenueVnd);

    const shippingSubsidyVnd = toNonNegInt(
      toFiniteNumber(
        orderData?.shippingSubsidyVnd,
        toFiniteNumber(paymentData?.shippingSubsidyVnd, 0),
      ),
    );
    const gatewayFeeVnd = toNonNegInt(
      toFiniteNumber(paymentData?.gatewayFeeVnd, toFiniteNumber(orderData?.gatewayFeeVnd, 0)),
    );
    const netSettledVnd =
      paymentData?.netSettledVnd !== undefined
        ? toInt(paymentData.netSettledVnd, 0)
        : Math.max(0, netRevenueVnd - gatewayFeeVnd);
    const packagingCostVnd = toNonNegInt(
      toFiniteNumber(
        orderData?.packagingCostTotalVnd ?? orderData?.packagingCostVnd,
        toFiniteNumber(paymentData?.packagingCostVnd, 0),
      ),
    );
    const rmaShrinkageLossVnd = toNonNegInt(
      toFiniteNumber(
        orderData?.rmaShrinkageLossVnd,
        toFiniteNumber(paymentData?.rmaShrinkageLossVnd, 0),
      ),
    );
    const affiliateCommissionVnd = toNonNegInt(
      toFiniteNumber(
        paymentData?.affiliateCommissionVnd ?? paymentData?.affiliateMarketingCostVnd,
        toFiniteNumber(
          orderData?.affiliateMarketingCostVnd ?? orderData?.affiliateCommissionVnd,
          0,
        ),
      ),
    );
    const contributionMarginVnd =
      grossProfitVnd -
      shippingSubsidyVnd -
      gatewayFeeVnd -
      packagingCostVnd -
      rmaShrinkageLossVnd -
      affiliateCommissionVnd;
    const contributionMarginPct = toPct(contributionMarginVnd, netRevenueVnd);

    const validOrderCount = toNonNegInt(
      toFiniteNumber(
        orderData?.totalValidOrders ?? orderData?.validOrderCount,
        toFiniteNumber(paymentData?.validOrderCount, 0),
      ),
    );
    const totalOrderCount = Math.max(
      validOrderCount,
      toInt(
        orderData?.totalOrderCount,
        validOrderCount + toFiniteNumber(orderData?.excludedNonRevenueOrders, 0),
      ),
    );
    const completedOrderCount = toNonNegInt(
      toFiniteNumber(
        orderData?.completedOrderCount,
        toFiniteNumber(paymentData?.completedOrderCount, 0),
      ),
    );
    const cancelledOrderCount = toNonNegInt(
      toFiniteNumber(
        orderData?.cancelledOrderCount ?? orderData?.excludedNonRevenueOrders,
        toFiniteNumber(paymentData?.cancelledOrderCount, 0),
      ),
    );
    const rmaCount = toNonNegInt(
      toFiniteNumber(orderData?.rmaCount, toFiniteNumber(paymentData?.rmaCount, 0)),
    );

    const rawOrderDaily = Array.isArray(orderData?.dailySeries) ? orderData.dailySeries : [];
    const dailyByDate = new Map<string, PnlWaterfallDailyPointDto>();

    for (const rawPt of rawOrderDaily) {
      const pt = asRecord(rawPt);
      if (!pt) continue;
      const ymd = toYmd(pt.date ?? pt.reportDate ?? pt.report_date);
      if (!ymd) continue;
      const dGmv = toNonNegInt(pt.gmvVnd);
      const dCombinedDisc =
        toFiniteNumber(pt.voucherDiscountVnd, 0) +
        toFiniteNumber(pt.comboDiscountVnd, 0) +
        toFiniteNumber(pt.loyaltyDiscountVnd, 0);
      const dDiscount = toNonNegInt(
        toFiniteNumber(pt.voucherComboDiscountVnd, dCombinedDisc > 0 ? dCombinedDisc : 0),
      );
      const dRmaRefund = toNonNegInt(pt.rmaRefundVnd);
      const dNetRev =
        pt.netRevenueVnd !== undefined
          ? toInt(pt.netRevenueVnd, 0)
          : Math.max(0, dGmv - dDiscount - dRmaRefund);
      const dOrders = toNonNegInt(pt.validOrderCount ?? pt.orderCount);

      const point: PnlWaterfallDailyPointDto = {
        date: ymd,
        validOrderCount: dOrders,
        gmvVnd: dGmv,
        voucherComboDiscountVnd: dDiscount,
        rmaRefundVnd: dRmaRefund,
        netRevenueVnd: dNetRev,
      };

      if (canReadCosts) {
        const dCogs = toNonNegInt(pt.realizedCogsVnd ?? pt.cogsTotalVnd);
        const dReversal = toNonNegInt(pt.rmaRestockCogsReversalVnd);
        const dGrossProfit = dNetRev - dCogs;
        const dShipSub = toNonNegInt(pt.shippingSubsidyVnd);
        const paymentDay = payDailyByDate.get(ymd);
        const dGwFee = paymentDay?.gatewayFeeVnd ?? toNonNegInt(pt.gatewayFeeVnd);
        const dAffComm =
          paymentDay?.affiliateCostVnd ??
          toNonNegInt(pt.affiliateCommissionVnd ?? pt.affiliateMarketingCostVnd);
        const dPkg = toNonNegInt(pt.packagingCostTotalVnd ?? pt.packagingCostVnd);
        const dShrink = toNonNegInt(pt.rmaShrinkageLossVnd);
        const dCm = dGrossProfit - dShipSub - dGwFee - dPkg - dShrink - dAffComm;

        point.realizedCogsVnd = dCogs;
        point.rmaRestockCogsReversalVnd = dReversal;
        point.grossProfitVnd = dGrossProfit;
        point.grossMarginPct = toPct(dGrossProfit, dNetRev);
        point.shippingSubsidyVnd = dShipSub;
        point.gatewayFeeVnd = dGwFee;
        point.packagingCostVnd = dPkg;
        point.rmaShrinkageLossVnd = dShrink;
        point.affiliateCommissionVnd = dAffComm;
        point.contributionMarginVnd = dCm;
        point.contributionMarginPct = toPct(dCm, dNetRev);
      }

      dailyByDate.set(ymd, point);
    }

    for (const [ymd, payDay] of payDailyByDate.entries()) {
      if (dailyByDate.has(ymd)) continue;
      const point: PnlWaterfallDailyPointDto = {
        date: ymd,
        validOrderCount: 0,
        gmvVnd: 0,
        voucherComboDiscountVnd: 0,
        rmaRefundVnd: 0,
        netRevenueVnd: 0,
      };
      if (canReadCosts) {
        point.realizedCogsVnd = 0;
        point.rmaRestockCogsReversalVnd = 0;
        point.grossProfitVnd = 0;
        point.grossMarginPct = 0;
        point.shippingSubsidyVnd = 0;
        point.gatewayFeeVnd = payDay.gatewayFeeVnd;
        point.packagingCostVnd = 0;
        point.rmaShrinkageLossVnd = 0;
        point.affiliateCommissionVnd = payDay.affiliateCostVnd;
        point.contributionMarginVnd = -(payDay.gatewayFeeVnd + payDay.affiliateCostVnd);
        point.contributionMarginPct = 0;
      }
      dailyByDate.set(ymd, point);
    }

    const dailySeries = Array.from(dailyByDate.values()).sort((a, b) =>
      a.date.localeCompare(b.date),
    );

    const rawTopSkus = Array.isArray(orderData?.topSkus)
      ? orderData.topSkus
      : Array.isArray(paymentData?.topSkus)
        ? paymentData.topSkus
        : [];
    const topSkus: PnlWaterfallTopSkuDto[] = [];

    for (const rawSku of rawTopSkus) {
      const s = asRecord(rawSku);
      if (!s) continue;
      const skuId =
        typeof s.skuId === 'string' && s.skuId.trim()
          ? s.skuId.trim()
          : typeof s.skuCode === 'string' && s.skuCode.trim()
            ? s.skuCode.trim()
            : 'UNKNOWN-SKU';
      const skuCode =
        typeof s.skuCode === 'string' && s.skuCode.trim() ? s.skuCode.trim() : skuId;
      const productId =
        typeof s.productId === 'string' && s.productId.trim() ? s.productId.trim() : skuId;
      const productName =
        typeof s.productName === 'string' && s.productName.trim()
          ? s.productName.trim()
          : skuCode;
      const unitsSold = toNonNegInt(s.unitsSold);
      const sGmv = toNonNegInt(s.gmvVnd);
      const sDiscount = toNonNegInt(s.voucherComboDiscountVnd);
      const sRmaRefund = toNonNegInt(s.rmaRefundVnd);
      const sNetRev = toInt(s.netRevenueVnd, Math.max(0, sGmv - sDiscount - sRmaRefund));

      const entry: PnlWaterfallTopSkuDto = {
        skuId,
        skuCode,
        productId,
        productName,
        categoryId: typeof s.categoryId === 'string' ? s.categoryId : null,
        unitsSold,
        gmvVnd: sGmv,
        voucherComboDiscountVnd: sDiscount,
        rmaRefundVnd: sRmaRefund,
        netRevenueVnd: sNetRev,
      };

      if (canReadCosts) {
        const sCogs = toNonNegInt(s.realizedCogsVnd);
        const sReversal = toNonNegInt(s.rmaRestockCogsReversalVnd);
        const sGrossProfit =
          s.grossProfitVnd !== undefined
            ? toInt(s.grossProfitVnd, sNetRev - sCogs)
            : sNetRev - sCogs;
        entry.realizedCogsVnd = sCogs;
        entry.rmaRestockCogsReversalVnd = sReversal;
        entry.grossProfitVnd = sGrossProfit;
        entry.grossMarginPct = toPct(sGrossProfit, sNetRev);
        if (s.contributionMarginVnd !== undefined) {
          entry.contributionMarginVnd = toInt(s.contributionMarginVnd, sGrossProfit);
          entry.contributionMarginPct = toPct(entry.contributionMarginVnd, sNetRev);
        }
      }

      topSkus.push(entry);
    }

    const pnl: PnlWaterfallResponse = {
      ...(dateFrom ? { dateFrom } : {}),
      ...(dateTo ? { dateTo } : {}),
      gmvVnd,
      voucherComboDiscountVnd,
      rmaRefundVnd,
      netRevenueVnd,
      validOrderCount,
      totalOrderCount,
      completedOrderCount,
      cancelledOrderCount,
      rmaCount,
      topSkus,
      dailySeries,
      generatedAt: now.toISOString(),
    };

    if (canReadCosts) {
      pnl.realizedCogsVnd = realizedCogsVnd;
      pnl.rmaRestockCogsReversalVnd = rmaRestockCogsReversalVnd;
      pnl.grossProfitVnd = grossProfitVnd;
      pnl.grossMarginPct = grossMarginPct;
      pnl.shippingSubsidyVnd = shippingSubsidyVnd;
      pnl.gatewayFeeVnd = gatewayFeeVnd;
      pnl.packagingCostVnd = packagingCostVnd;
      pnl.rmaShrinkageLossVnd = rmaShrinkageLossVnd;
      pnl.affiliateCommissionVnd = affiliateCommissionVnd;
      pnl.contributionMarginVnd = contributionMarginVnd;
      pnl.contributionMarginPct = contributionMarginPct;
      pnl.netSettledVnd = netSettledVnd;
    }

    const highRmaSkusFromSql = Array.isArray(orderData?.highRmaSkus)
      ? orderData.highRmaSkus.filter((x): x is Record<string, unknown> => Boolean(asRecord(x)))
      : [];

    return {
      canReadCosts,
      dateFrom,
      dateTo,
      range,
      rangeDays,
      pnl,
      highRmaSkusFromSql,
      sources: {
        orderPnlOk,
        paymentPnlOk,
        usedPaymentWaterfallFallback,
      },
    };
  }
}
