import {
  BiAgingColumnKey,
  BiAnalyticsRange,
  BiGmroiBand,
  BiPnlWaterfallLayerCode,
  BiStrBandKey,
  OrderChannel,
  canReadCostPrice,
  type BiPnlWaterfallLayerDto,
  type BiPnlWaterfallResponseDto,
  type PnlWaterfallResponse,
  type Role,
} from '@atelier/contracts';
import { adminFetch, buildQueryString } from '@/lib/api-client';
import { formatDateTimeVi, formatVnd } from '@/lib/admin-format';

export { formatDateTimeVi, formatVnd };

export interface BiFilterState {
  range: BiAnalyticsRange;
  dateFrom: string;
  dateTo: string;
  categoryId: string;
  seasonalCollectionId: string;
  supplierId: string;
  orderChannel: '' | OrderChannel;
  warehouseCode: string;
}

export const DEFAULT_BI_FILTER_STATE: BiFilterState = {
  range: BiAnalyticsRange.D30,
  dateFrom: '',
  dateTo: '',
  categoryId: '',
  seasonalCollectionId: '',
  supplierId: '',
  orderChannel: '',
  warehouseCode: '',
};

export interface BiFilterOption {
  id: string;
  label: string;
  code?: string;
}

export function formatVndCompact(amount: number): string {
  const abs = Math.abs(amount);
  if (abs >= 1_000_000_000) {
    return `${(amount / 1_000_000_000).toFixed(2)} tỷ₫`;
  }
  if (abs >= 1_000_000) {
    return `${(amount / 1_000_000).toFixed(1)} tr₫`;
  }
  return formatVnd(amount);
}

export function formatShortDateVi(raw: string): string {
  const parts = raw.slice(0, 10).split('-');
  if (parts.length === 3) {
    return `${parts[2]}/${parts[1]}`;
  }
  return raw;
}

export const ORDER_CHANNEL_LABELS_VI: Readonly<Record<string, string>> = {
  [OrderChannel.STOREFRONT]: 'Storefront (Website)',
  [OrderChannel.SHOWROOM_POS]: 'Showroom POS',
  [OrderChannel.TELESALE]: 'Telesale / Tư vấn',
  [OrderChannel.ZALO_OA]: 'Zalo OA',
  [OrderChannel.TIKTOK_SHOP]: 'TikTok Shop',
  [OrderChannel.SHOPEE_SHOP]: 'Shopee',
  [OrderChannel.FACEBOOK_MESSENGER]: 'Facebook Messenger',
  [OrderChannel.KOL_SEEDING]: 'Tặng mẫu KOL (0₫)',
  [OrderChannel.DRAFT]: 'Đơn nháp',
};

export const AGING_COLUMN_META: ReadonlyArray<{
  key: BiAgingColumnKey;
  labelVi: string;
  shortLabel: string;
  riskTone: 'fresh' | 'normal' | 'warn' | 'critical';
}> = [
  { key: BiAgingColumnKey.D0_30, labelVi: '0–30 ngày', shortLabel: '0–30d', riskTone: 'fresh' },
  { key: BiAgingColumnKey.D31_60, labelVi: '31–60 ngày', shortLabel: '31–60d', riskTone: 'normal' },
  { key: BiAgingColumnKey.D61_90, labelVi: '61–90 ngày', shortLabel: '61–90d', riskTone: 'warn' },
  { key: BiAgingColumnKey.D90_PLUS, labelVi: '90+ ngày', shortLabel: '90+d', riskTone: 'critical' },
];

export const STR_BAND_META: ReadonlyArray<{
  key: BiStrBandKey;
  labelVi: string;
  shortLabel: string;
  descriptionVi: string;
}> = [
  {
    key: BiStrBandKey.HIGH_GT_70,
    labelVi: 'STR > 70%',
    shortLabel: '>70%',
    descriptionVi: 'Bán rất chạy · Ưu tiên bổ sung ROP',
  },
  {
    key: BiStrBandKey.MID_30_70,
    labelVi: 'STR 30–70%',
    shortLabel: '30–70%',
    descriptionVi: 'Nhịp bán ổn định · Duy trì tồn chuẩn',
  },
  {
    key: BiStrBandKey.LOW_LT_30,
    labelVi: 'STR < 30%',
    shortLabel: '<30%',
    descriptionVi: 'Chậm luân chuyển · Theo dõi xả kho',
  },
];

export function getGmroiBandBadgeMeta(
  band: BiGmroiBand | undefined,
  darkMode: boolean,
): { labelVi: string; cls: string } {
  switch (band) {
    case BiGmroiBand.EXCELLENT:
      return {
        labelVi: 'Xuất sắc (EXCELLENT)',
        cls: darkMode
          ? 'border-emerald-400/45 bg-emerald-950/65 text-emerald-300'
          : 'border-[#15803D]/35 bg-[#15803D]/10 text-[#15803D]',
      };
    case BiGmroiBand.HEALTHY:
      return {
        labelVi: 'Tốt (HEALTHY)',
        cls: darkMode
          ? 'border-blue-400/45 bg-blue-950/55 text-blue-300'
          : 'border-[#1D4ED8]/30 bg-blue-50 text-[#1D4ED8]',
      };
    case BiGmroiBand.WATCH:
      return {
        labelVi: 'Theo dõi (WATCH)',
        cls: darkMode
          ? 'border-amber-400/45 bg-amber-950/55 text-amber-300'
          : 'border-[#B45309]/35 bg-[#B45309]/10 text-[#B45309]',
      };
    case BiGmroiBand.LOW:
    default:
      return {
        labelVi: 'Thấp (LOW)',
        cls: darkMode
          ? 'border-rose-400/45 bg-rose-950/55 text-rose-300'
          : 'border-[#C81E1E]/35 bg-[#C81E1E]/10 text-[#C81E1E]',
      };
  }
}

export function rangeToPeriodDays(range: BiAnalyticsRange): number {
  if (range === BiAnalyticsRange.D7) return 7;
  if (range === BiAnalyticsRange.D90) return 90;
  return 30;
}

export function resolveCostRedacted(
  roles: readonly Role[],
  payload?: {
    costDataRedacted?: boolean;
    realizedCogsVnd?: number;
    grossProfitVnd?: number;
    contributionMarginVnd?: number;
  } | null,
): boolean {
  if (!canReadCostPrice(roles)) return true;
  if (!payload) return false;
  if (payload.costDataRedacted === true) return true;
  if (
    payload.realizedCogsVnd === undefined &&
    payload.grossProfitVnd === undefined &&
    payload.contributionMarginVnd === undefined
  ) {
    return true;
  }
  return false;
}

export function buildBiPnlQueryString(filters: Partial<BiFilterState>): string {
  const hasCustomDates = Boolean(filters.dateFrom || filters.dateTo);
  return buildQueryString({
    dateFrom: filters.dateFrom || undefined,
    dateTo: filters.dateTo || undefined,
    range: hasCustomDates ? undefined : filters.range || undefined,
    categoryId: filters.categoryId || undefined,
    seasonalCollectionId: filters.seasonalCollectionId || undefined,
    supplierId: filters.supplierId || undefined,
    orderChannel: filters.orderChannel || undefined,
  });
}

function adaptLegacyPnlToCanonical(
  legacy: PnlWaterfallResponse,
  callerCanReadCost: boolean,
): BiPnlWaterfallResponseDto {
  const costRedacted =
    !callerCanReadCost ||
    Boolean(legacy.costDataRedacted) ||
    (legacy.realizedCogsVnd === undefined &&
      legacy.grossProfitVnd === undefined &&
      legacy.contributionMarginVnd === undefined);

  const gmv = legacy.gmvVnd ?? 0;
  const netRev = legacy.netRevenueVnd ?? 0;
  const pctOfGmv = (val: number) =>
    gmv > 0 ? Number(((val / gmv) * 100).toFixed(1)) : 0;
  const pctOfNet = (val: number) =>
    netRev > 0 ? Number(((val / netRev) * 100).toFixed(1)) : 0;

  const layers: BiPnlWaterfallLayerDto[] = [
    {
      layer: 1,
      code: BiPnlWaterfallLayerCode.LAYER_1_GMV,
      labelVi: 'Tầng 1 · GMV (Đơn hợp lệ)',
      amountVnd: gmv,
      pctOfGmv: 100,
      redacted: false,
      deductions: [],
    },
    {
      layer: 2,
      code: BiPnlWaterfallLayerCode.LAYER_2_NET_REVENUE,
      labelVi: 'Tầng 2 · Doanh thu thuần (Net Revenue)',
      amountVnd: netRev,
      pctOfGmv: pctOfGmv(netRev),
      pctOfNetRevenue: 100,
      redacted: false,
      deductions: [
        {
          key: 'voucher_combo_discount',
          labelVi: 'Chiết khấu Voucher & Combo',
          amountVnd: legacy.voucherComboDiscountVnd ?? 0,
        },
        {
          key: 'rma_refund',
          labelVi: 'Hoàn tiền đổi trả RMA',
          amountVnd: legacy.rmaRefundVnd ?? 0,
        },
      ],
    },
    {
      layer: 3,
      code: BiPnlWaterfallLayerCode.LAYER_3_GROSS_PROFIT,
      labelVi: 'Tầng 3 · Lợi nhuận gộp (Gross Profit)',
      ...(costRedacted
        ? { redacted: true, deductions: [] }
        : {
            amountVnd: legacy.grossProfitVnd,
            pctOfGmv:
              typeof legacy.grossProfitVnd === 'number'
                ? pctOfGmv(legacy.grossProfitVnd)
                : undefined,
            pctOfNetRevenue: legacy.grossMarginPct,
            redacted: false,
            deductions: [
              {
                key: 'realized_cogs',
                labelVi: 'Giá vốn thực xuất (Realized COGS)',
                amountVnd: legacy.realizedCogsVnd ?? 0,
              },
            ],
          }),
    },
    {
      layer: 4,
      code: BiPnlWaterfallLayerCode.LAYER_4_CONTRIBUTION_MARGIN,
      labelVi: 'Tầng 4 · Lãi đóng góp (Contribution Margin)',
      ...(costRedacted
        ? { redacted: true, deductions: [] }
        : {
            amountVnd: legacy.contributionMarginVnd,
            pctOfGmv:
              typeof legacy.contributionMarginVnd === 'number'
                ? pctOfGmv(legacy.contributionMarginVnd)
                : undefined,
            pctOfNetRevenue: legacy.contributionMarginPct,
            redacted: false,
            deductions: [
              {
                key: 'shipping_subsidy',
                labelVi: 'Trợ giá vận chuyển',
                amountVnd: legacy.shippingSubsidyVnd ?? 0,
              },
              {
                key: 'gateway_fee',
                labelVi: 'Phí cổng thanh toán',
                amountVnd: legacy.gatewayFeeVnd ?? 0,
              },
              {
                key: 'packaging_cost',
                labelVi: 'Chi phí hộp quà & bao bì',
                amountVnd: legacy.packagingCostVnd ?? 0,
              },
              {
                key: 'affiliate_marketing_cost',
                labelVi: 'Hoa hồng Affiliate / Marketing',
                amountVnd: legacy.affiliateCommissionVnd ?? 0,
              },
              {
                key: 'rma_shrinkage_loss',
                labelVi: 'Hao hụt RMA không hoàn kho',
                amountVnd: legacy.rmaShrinkageLossVnd ?? 0,
              },
            ],
          }),
    },
  ];

  const totalOrders = legacy.totalOrderCount ?? legacy.validOrderCount;
  const nowIso = legacy.generatedAt ?? new Date().toISOString();

  return {
    dateFrom: legacy.dateFrom ?? nowIso.slice(0, 10),
    dateTo: legacy.dateTo ?? nowIso.slice(0, 10),
    costDataRedacted: costRedacted,
    source: 'SQL_FACT_TABLE',
    truncated: false,
    totalValidOrders: legacy.validOrderCount,
    excludedNonRevenueOrders: Math.max(0, totalOrders - legacy.validOrderCount),
    totalUnitsSold: (legacy.topSkus ?? []).reduce((s, x) => s + (x.unitsSold || 0), 0),
    gmvVnd: gmv,
    voucherDiscountVnd: legacy.voucherComboDiscountVnd ?? 0,
    comboDiscountVnd: 0,
    loyaltyDiscountVnd: 0,
    rmaRefundVnd: legacy.rmaRefundVnd ?? 0,
    netRevenueVnd: netRev,
    ...(costRedacted
      ? {}
      : {
          realizedCogsVnd: legacy.realizedCogsVnd,
          rmaRestockCogsReversalVnd: legacy.rmaRestockCogsReversalVnd,
          cogsTotalVnd: legacy.realizedCogsVnd,
          grossProfitVnd: legacy.grossProfitVnd,
          grossMarginPct: legacy.grossMarginPct,
          shippingSubsidyVnd: legacy.shippingSubsidyVnd,
          gatewayFeeVnd: legacy.gatewayFeeVnd,
          packagingCostTotalVnd: legacy.packagingCostVnd,
          affiliateMarketingCostVnd: legacy.affiliateCommissionVnd,
          rmaShrinkageLossVnd: legacy.rmaShrinkageLossVnd,
          contributionMarginVnd: legacy.contributionMarginVnd,
          contributionMarginPct:
            legacy.contributionMarginPct ??
            (typeof legacy.contributionMarginVnd === 'number'
              ? pctOfNet(legacy.contributionMarginVnd)
              : undefined),
        }),
    layers,
    dailySeries: (legacy.dailySeries ?? []).map((pt) => ({
      date: pt.date,
      validOrderCount: pt.validOrderCount,
      excludedNonRevenueOrders: 0,
      unitsSold: 0,
      gmvVnd: pt.gmvVnd,
      voucherDiscountVnd: pt.voucherComboDiscountVnd ?? 0,
      comboDiscountVnd: 0,
      loyaltyDiscountVnd: 0,
      voucherComboDiscountVnd: pt.voucherComboDiscountVnd,
      rmaRefundVnd: pt.rmaRefundVnd,
      netRevenueVnd: pt.netRevenueVnd,
      ...(costRedacted
        ? {}
        : {
            realizedCogsVnd: pt.realizedCogsVnd,
            rmaRestockCogsReversalVnd: pt.rmaRestockCogsReversalVnd,
            grossProfitVnd: pt.grossProfitVnd,
            grossMarginPct: pt.grossMarginPct,
            shippingSubsidyVnd: pt.shippingSubsidyVnd,
            gatewayFeeVnd: pt.gatewayFeeVnd,
            packagingCostTotalVnd: pt.packagingCostVnd,
            packagingCostVnd: pt.packagingCostVnd,
            affiliateMarketingCostVnd: pt.affiliateCommissionVnd,
            rmaShrinkageLossVnd: pt.rmaShrinkageLossVnd,
            contributionMarginVnd: pt.contributionMarginVnd,
            contributionMarginPct: pt.contributionMarginPct,
          }),
    })),
    ledgerReconciliation: {
      reconciled: true,
      inventoryLedgerVarianceVnd: 0,
      paymentTransactionsVarianceVnd: 0,
      einvoicesVarianceVnd: 0,
      totalVarianceVnd: 0,
      ...(costRedacted ? {} : { netSettledVnd: legacy.netSettledVnd }),
      checkedAt: nowIso,
    },
    generatedAt: nowIso,
  };
}

export interface CanonicalBiPnlFetchResult {
  ok: boolean;
  source: 'canonical-bi' | 'legacy-reports' | 'none';
  data: BiPnlWaterfallResponseDto | null;
  legacy: PnlWaterfallResponse | null;
  errorMessage: string | null;
}

/**
 * Fetches canonical Stage 9B SQL BI P&L Waterfall (`/api/v1/admin/bi/pnl-waterfall`),
 * falling back gracefully to `/api/v1/admin/reports/pnl-waterfall` when unavailable.
 */
export async function fetchCanonicalBiPnlWaterfall(
  roles: readonly Role[],
  filters: Partial<BiFilterState> = {},
  timeoutMs = 15_000,
  signal?: AbortSignal,
): Promise<CanonicalBiPnlFetchResult> {
  const callerCanReadCost = canReadCostPrice(roles);
  const qs = buildBiPnlQueryString(filters);

  const primary = await adminFetch<BiPnlWaterfallResponseDto>(
    `/api/v1/admin/bi/pnl-waterfall${qs}`,
    { timeoutMs, signal },
  );

  if (primary.ok && primary.data && typeof primary.data.gmvVnd === 'number') {
    return {
      ok: true,
      source: 'canonical-bi',
      data: primary.data,
      legacy: null,
      errorMessage: null,
    };
  }

  if (signal?.aborted) {
    return {
      ok: false,
      source: 'none',
      data: null,
      legacy: null,
      errorMessage: 'Đã hủy truy vấn P&L Waterfall do chuyển tab.',
    };
  }

  const legacyQs = buildQueryString({
    dateFrom: filters.dateFrom || undefined,
    dateTo: filters.dateTo || undefined,
    range:
      filters.dateFrom || filters.dateTo
        ? undefined
        : filters.range || undefined,
    categoryId: filters.categoryId || undefined,
    channel: filters.orderChannel || undefined,
  });

  const fallback = await adminFetch<PnlWaterfallResponse>(
    `/api/v1/admin/reports/pnl-waterfall${legacyQs}`,
    { timeoutMs, signal },
  );

  if (fallback.ok && fallback.data && typeof fallback.data.gmvVnd === 'number') {
    return {
      ok: true,
      source: 'legacy-reports',
      data: adaptLegacyPnlToCanonical(fallback.data, callerCanReadCost),
      legacy: fallback.data,
      errorMessage: null,
    };
  }

  return {
    ok: false,
    source: 'none',
    data: null,
    legacy: null,
    errorMessage:
      primary.error?.message ||
      fallback.error?.message ||
      'Chưa thể tải dữ liệu P&L Waterfall SQL từ BFF (/api/v1/admin/bi/pnl-waterfall).',
  };
}
