'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BiAnalyticsRange,
  Permission,
  canReadCostPrice,
  hasPermission,
  type BiAnalyticsSummaryDto,
  type BiPnlWaterfallResponseDto,
  type BiSeriesPointDto,
  type Role,
} from '@atelier/contracts';
import {
  AnimatedTelemetryNumber,
  LiveComboAreaBarChart,
  LiveStreamProgressBar,
} from '@atelier/motion-kit';
import { adminFetch, downloadUtf8BomCsv, extractList } from '@/lib/api-client';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import { DownloadIcon, ShieldLockIcon } from '../AdminIcons';
import { emitPortalToast } from '../PortalToastBanner';
import { ReportsReconciliationTab } from './ReportsReconciliationTab';
import { BiInventoryAgingHeatmapPanel } from './bi/BiInventoryAgingHeatmapPanel';
import { BiPnlWaterfallPanel } from './bi/BiPnlWaterfallPanel';
import { BiProfitabilityExportPanel } from './bi/BiProfitabilityExportPanel';
import {
  DEFAULT_BI_FILTER_STATE,
  fetchCanonicalBiPnlWaterfall,
  formatDateTimeVi,
  formatShortDateVi,
  formatVnd,
  formatVndCompact,
  resolveCostRedacted,
  type BiFilterOption,
  type BiFilterState,
} from './bi/bi-utils';

export interface AnalyticsBiTabProps {
  roles: readonly Role[];
  darkMode?: boolean;
  onOpenCopilotWithPrompt?: (prompt: string) => void;
}

type AnalyticsSubView = 'bi_9b' | 'reconciliation';

function extractFilterOptions(
  data: unknown,
  fallbackKeys: readonly string[],
): BiFilterOption[] {
  const rows = extractList<Record<string, unknown>>(data, fallbackKeys);
  const seen = new Set<string>();
  const options: BiFilterOption[] = [];
  for (const row of rows) {
    const id = String(row.id ?? row.dimensionId ?? '').trim();
    const label = String(
      row.name ?? row.title ?? row.dimensionName ?? row.code ?? id,
    ).trim();
    if (!id || !label || seen.has(id)) continue;
    seen.add(id);
    options.push({
      id,
      label,
      code: typeof row.code === 'string' ? row.code : undefined,
    });
  }
  return options;
}

function mergeFilterOptions(
  primary: readonly BiFilterOption[],
  fromBreakdown:
    | ReadonlyArray<{ dimensionId: string; dimensionName: string }>
    | undefined,
): BiFilterOption[] {
  const map = new Map<string, BiFilterOption>();
  for (const opt of primary) {
    map.set(opt.id, opt);
  }
  for (const row of fromBreakdown ?? []) {
    if (!map.has(row.dimensionId)) {
      map.set(row.dimensionId, {
        id: row.dimensionId,
        label: row.dimensionName,
      });
    }
  }
  return Array.from(map.values());
}

export function AnalyticsBiTab({
  roles,
  darkMode = false,
  onOpenCopilotWithPrompt,
}: AnalyticsBiTabProps) {
  const [subView, setSubView] = useState<AnalyticsSubView>('bi_9b');
  const [filters, setFilters] = useState<BiFilterState>(DEFAULT_BI_FILTER_STATE);
  const [biRefreshNonce, setBiRefreshNonce] = useState(0);

  const [biData, setBiData] = useState<BiAnalyticsSummaryDto | null>(null);
  const [pnlData, setPnlData] = useState<BiPnlWaterfallResponseDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Dimension dropdown filter options
  const [rawCategoryOptions, setRawCategoryOptions] = useState<BiFilterOption[]>(
    [],
  );
  const [rawSeasonOptions, setRawSeasonOptions] = useState<BiFilterOption[]>([]);
  const [rawSupplierOptions, setRawSupplierOptions] = useState<BiFilterOption[]>(
    [],
  );

  const callerCanReadCost = canReadCostPrice(roles);
  const canReadSuppliers = hasPermission(roles, Permission.INVENTORY_PO_READ);
  const canReadCatalog = hasPermission(roles, Permission.CATALOG_PRODUCT_READ);

  // Hydrate filter dropdowns once (strictly respecting RBAC permissions)
  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      canReadCatalog
        ? adminFetch<unknown>('/api/v1/admin/categories', { timeoutMs: 10_000 })
        : Promise.resolve(null),
      canReadCatalog
        ? adminFetch<unknown>('/api/v1/admin/seasons', { timeoutMs: 10_000 })
        : Promise.resolve(null),
      canReadSuppliers
        ? adminFetch<unknown>('/api/v1/admin/procurement/suppliers', {
            timeoutMs: 10_000,
          })
        : Promise.resolve(null),
    ]).then(([catRes, seasonRes, supRes]) => {
      if (cancelled) return;
      if (catRes?.ok) {
        setRawCategoryOptions(
          extractFilterOptions(catRes.data, ['items', 'categories', 'list']),
        );
      }
      if (seasonRes?.ok) {
        setRawSeasonOptions(
          extractFilterOptions(seasonRes.data, ['items', 'seasons', 'list']),
        );
      }
      if (supRes?.ok) {
        setRawSupplierOptions(
          extractFilterOptions(supRes.data, ['items', 'suppliers', 'list']),
        );
      }
    });
    return () => {
      cancelled = true;
    };
  }, [canReadCatalog, canReadSuppliers]);

  const loadAnalytics = useCallback(
    async (activeFilters: BiFilterState, notify = false) => {
      setLoading(true);
      setErrorMessage(null);

      const [pnlRes, biRes] = await Promise.all([
        fetchCanonicalBiPnlWaterfall(roles, activeFilters, 15_000),
        adminFetch<BiAnalyticsSummaryDto>(
          `/api/v1/admin/analytics/bi?range=${encodeURIComponent(activeFilters.range)}`,
          { timeoutMs: 15_000 },
        ),
      ]);

      if (pnlRes.ok && pnlRes.data) {
        setPnlData(pnlRes.data);
      }
      if (biRes.ok && biRes.data) {
        setBiData(biRes.data);
      }

      if ((pnlRes.ok && pnlRes.data) || (biRes.ok && biRes.data)) {
        if (notify) {
          emitPortalToast({
            kind: 'success',
            title: 'PHÂN TÍCH BI & P&L SQL 9B',
            message: `Đã đồng bộ thác lợi nhuận SQL 4 tầng & 6 KPI tồn kho (${activeFilters.range}).`,
          });
        }
      } else {
        setErrorMessage(
          pnlRes.errorMessage ||
            biRes.error?.message ||
            'Chưa thể tải dữ liệu phân tích BI & P&L từ BFF (/api/v1/admin/bi/pnl-waterfall).',
        );
      }
      setLoading(false);
    },
    [roles],
  );

  useEffect(() => {
    void loadAnalytics(filters, false);
  }, [loadAnalytics, filters, biRefreshNonce]);

  const handleBiRefreshed = useCallback(() => {
    setBiRefreshNonce((prev) => prev + 1);
  }, []);

  /**
   * Strict Layer 5 Zero-Trust Redaction detection:
   * Never render fake/placeholder COGS, Gross Margin, Contribution Margin, or numeric GMROI
   * when API omits cost fields or caller lacks cost permission.
   */
  const isCostRedacted = useMemo(() => {
    if (!callerCanReadCost) return true;
    if (pnlData) {
      return resolveCostRedacted(roles, pnlData);
    }
    if (!biData) return false;
    if (biData.costDataRedacted) return true;
    return (
      biData.cogsVnd === undefined &&
      biData.totalCogsVnd === undefined &&
      biData.grossMarginVnd === undefined
    );
  }, [biData, callerCanReadCost, pnlData, roles]);

  const categoryOptions = useMemo(
    () => mergeFilterOptions(rawCategoryOptions, pnlData?.byCategory),
    [rawCategoryOptions, pnlData?.byCategory],
  );
  const seasonOptions = useMemo(
    () => mergeFilterOptions(rawSeasonOptions, pnlData?.bySeason),
    [rawSeasonOptions, pnlData?.bySeason],
  );
  const supplierOptions = useMemo(
    () => mergeFilterOptions(rawSupplierOptions, pnlData?.bySupplier),
    [rawSupplierOptions, pnlData?.bySupplier],
  );

  const effectiveGmvVnd = pnlData?.gmvVnd ?? biData?.grossRevenueVnd ?? 0;
  const effectiveNetRevenueVnd =
    pnlData?.netRevenueVnd ?? biData?.netRevenueVnd ?? 0;
  const effectiveRefundedVnd = pnlData?.rmaRefundVnd ?? biData?.refundedVnd ?? 0;
  const effectiveDiscountsVnd = pnlData
    ? pnlData.voucherDiscountVnd +
      pnlData.comboDiscountVnd +
      pnlData.loyaltyDiscountVnd
    : 0;
  const effectiveOrderCount =
    pnlData?.totalValidOrders ?? biData?.orderCount ?? 0;
  const effectiveRmaCount = biData?.rmaCount ?? 0;
  const effectiveRmaRatePct =
    effectiveOrderCount > 0
      ? Number(((effectiveRmaCount / effectiveOrderCount) * 100).toFixed(1))
      : (biData?.rmaRatePct ?? 0);

  const authorizedCogsVnd = !isCostRedacted
    ? (pnlData?.realizedCogsVnd ??
      pnlData?.cogsTotalVnd ??
      biData?.cogsVnd ??
      biData?.totalCogsVnd)
    : undefined;
  const authorizedGrossMarginVnd = !isCostRedacted
    ? (pnlData?.grossProfitVnd ?? biData?.grossMarginVnd)
    : undefined;
  const authorizedGrossMarginPct = !isCostRedacted
    ? (pnlData?.grossMarginPct ?? biData?.grossMarginPct)
    : undefined;
  const authorizedContributionMarginVnd = !isCostRedacted
    ? pnlData?.contributionMarginVnd
    : undefined;
  const authorizedContributionMarginPct = !isCostRedacted
    ? pnlData?.contributionMarginPct
    : undefined;

  // Authoritative unified daily series from Canonical SQL P&L Waterfall
  const series = useMemo<BiSeriesPointDto[]>(() => {
    if (pnlData && pnlData.dailySeries.length > 0) {
      return pnlData.dailySeries.map((pt) => ({
        date: pt.date,
        netRevenueVnd: Math.max(0, pt.netRevenueVnd),
        refundedVnd: pt.rmaRefundVnd,
        orderCount: pt.validOrderCount,
        rmaCount: 0,
        ...(!isCostRedacted && typeof pt.realizedCogsVnd === 'number'
          ? { cogsVnd: pt.realizedCogsVnd }
          : {}),
        ...(!isCostRedacted && typeof pt.grossProfitVnd === 'number'
          ? { grossMarginVnd: pt.grossProfitVnd }
          : {}),
        ...(!isCostRedacted && typeof pt.grossMarginPct === 'number'
          ? { grossMarginPct: pt.grossMarginPct }
          : {}),
      }));
    }
    return biData?.series ?? [];
  }, [biData, isCostRedacted, pnlData]);

  const unifiedTopSkus = useMemo(() => biData?.topSkus ?? [], [biData]);
  const highRmaSkus = useMemo(() => biData?.highRmaSkus ?? [], [biData]);

  const filterResetDeps = [
    filters.range,
    filters.dateFrom,
    filters.dateTo,
    filters.categoryId,
    filters.seasonalCollectionId,
    filters.supplierId,
    filters.orderChannel,
  ] as const;

  const topSkusPag = usePagination(unifiedTopSkus, {
    defaultPageSize: 10,
    resetDeps: filterResetDeps,
  });
  const highRmaPag = usePagination(highRmaSkus, {
    defaultPageSize: 10,
    resetDeps: filterResetDeps,
  });

  // Quick Client-side UTF-8 BOM CSV Exports (preserving legacy data-testid buttons)
  const dateStamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');

  const handleExportSeriesCsv = () => {
    if (!biData && !pnlData) return;
    const headers = isCostRedacted
      ? [
          'Ngày',
          'Doanh thu ròng (VND)',
          'Hoàn tiền (VND)',
          'Số đơn hàng',
          'Số phiếu RMA',
        ]
      : [
          'Ngày',
          'Doanh thu ròng (VND)',
          'Giá vốn COGS (VND)',
          'Biên lợi nhuận gộp (VND)',
          'Biên lợi nhuận (%)',
          'Hoàn tiền (VND)',
          'Số đơn hàng',
          'Số phiếu RMA',
        ];

    const rows = series.map((pt) =>
      isCostRedacted
        ? [pt.date, pt.netRevenueVnd, pt.refundedVnd, pt.orderCount, pt.rmaCount]
        : [
            pt.date,
            pt.netRevenueVnd,
            pt.cogsVnd ?? '',
            pt.grossMarginVnd ?? '',
            pt.grossMarginPct ?? '',
            pt.refundedVnd,
            pt.orderCount,
            pt.rmaCount,
          ],
    );

    downloadUtf8BomCsv(
      `tryvibe-bi-doanh-thu-${filters.range}-${dateStamp}.csv`,
      headers,
      rows,
    );
    emitPortalToast({
      kind: 'success',
      title: 'XUẤT BÁO CÁO BI (CSV)',
      message: isCostRedacted
        ? `Đã xuất ${rows.length} dòng doanh thu chuẩn UTF-8 BOM (đã tự động ẩn cột Giá vốn theo Layer 5 RBAC).`
        : `Đã xuất ${rows.length} dòng báo cáo Doanh thu, COGS & Biên lợi nhuận chuẩn UTF-8 BOM.`,
    });
  };

  const handleExportTopSkusCsv = () => {
    if (!biData && !pnlData) return;
    const headers = isCostRedacted
      ? ['Mã SKU', 'Tên sản phẩm', 'Số lượng bán', 'Doanh thu ròng (VND)']
      : [
          'Mã SKU',
          'Tên sản phẩm',
          'Số lượng bán',
          'Doanh thu ròng (VND)',
          'Giá vốn COGS (VND)',
          'Lợi nhuận gộp (VND)',
          'Biên lợi nhuận (%)',
        ];

    const rows = unifiedTopSkus.map((sku) =>
      isCostRedacted
        ? [sku.skuCode, sku.productName, sku.unitsSold, sku.netRevenueVnd]
        : [
            sku.skuCode,
            sku.productName,
            sku.unitsSold,
            sku.netRevenueVnd,
            sku.cogsVnd ?? '',
            sku.grossMarginVnd ?? '',
            sku.grossMarginPct ?? '',
          ],
    );

    downloadUtf8BomCsv(
      `tryvibe-bi-top-sku-${filters.range}-${dateStamp}.csv`,
      headers,
      rows,
    );
    emitPortalToast({
      kind: 'success',
      title: 'XUẤT TOP SKU (CSV)',
      message: `Đã xuất ${rows.length} dòng Top SKU bán chạy chuẩn UTF-8 BOM.`,
    });
  };

  // Theme classes
  const cardCls = darkMode
    ? 'border-[#B08A4A]/30 bg-[#1A130E] text-[#FBF7EF]'
    : 'border-[#B08A4A]/25 bg-[#FFFDF9] text-[#1C1410]';
  const subCardCls = darkMode
    ? 'border-[#B08A4A]/25 bg-[#231912] text-[#FBF7EF]'
    : 'border-[#B08A4A]/20 bg-[#FBF7EF] text-[#1C1410]';
  const mutedCls = darkMode ? 'text-[#B4A391]' : 'text-[#7A6A5B]';
  const goldTextCls = darkMode ? 'text-[#EBCF8F]' : 'text-[#8A672C]';
  const tableHeadCls = darkMode
    ? 'border-b border-[#B08A4A]/25 bg-[#241A13] text-[#EBCF8F]'
    : 'border-b border-[#B08A4A]/20 bg-[#F4EBDA]/75 text-[#8A672C]';
  const rowHoverCls = darkMode ? 'hover:bg-[#251B14]' : 'hover:bg-[#FBF7EF]/85';
  const paginationCls = darkMode
    ? '!border-[#B08A4A]/25 !bg-[#231912] [&_p]:!text-[#B4A391] [&_p_span]:!text-[#FBF7EF]'
    : '';

  return (
    <div data-testid="analytics-bi-tab" className="space-y-6">
      {/* Top Sub-View Switcher: Unified SQL BI 9B vs Detailed Ledger Reconciliation */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex rounded-full border border-[#B08A4A]/35 p-1">
          <button
            type="button"
            data-testid="bi-subview-overview"
            onClick={() => setSubView('bi_9b')}
            className={`rounded-full px-4 py-1.5 text-xs font-semibold transition-colors ${
              subView === 'bi_9b'
                ? darkMode
                  ? 'bg-[#EBCF8F] text-[#1C1410]'
                  : 'bg-[#1C1410] text-[#EBCF8F]'
                : mutedCls
            }`}
          >
            Trung tâm BI SQL 9B (P&amp;L · Heatmap · GMROI · Export)
          </button>
          <button
            type="button"
            data-testid="bi-subview-reconciliation"
            onClick={() => setSubView('reconciliation')}
            className={`rounded-full px-4 py-1.5 text-xs font-semibold transition-colors ${
              subView === 'reconciliation'
                ? darkMode
                  ? 'bg-[#EBCF8F] text-[#1C1410]'
                  : 'bg-[#1C1410] text-[#EBCF8F]'
                : mutedCls
            }`}
          >
            Sổ Đối soát Đơn hàng · PO B2B · Sổ cái Kho
          </button>
        </div>

        {pnlData ? (
          <span className={`font-mono text-[11px] ${mutedCls}`}>
            Nguồn chuẩn SQL BI: <code>/api/v1/admin/bi/pnl-waterfall</code> ·{' '}
            {pnlData.ledgerReconciliation.totalVarianceVnd === 0
              ? '0₫ lệch sổ cái'
              : `Lệch ${formatVnd(pnlData.ledgerReconciliation.totalVarianceVnd)}`}{' '}
            · 0 cắt cụt
          </span>
        ) : null}
      </div>

      {subView === 'reconciliation' ? (
        <ReportsReconciliationTab
          roles={roles}
          darkMode={darkMode}
          onOpenCopilotWithPrompt={onOpenCopilotWithPrompt}
        />
      ) : (
        <>
          {/* Header + Range Toggle + Quick CSV Export + Executive 4 KPIs */}
          <section className={`rounded-3xl border p-6 ${cardCls}`}>
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <p className={`ledger-eyebrow ${goldTextCls}`}>
                  Business Intelligence · Stage 9B Unified SQL P&amp;L, Inventory KPIs &amp; GMROI
                </p>
                <h2 className="font-editorial mt-1 text-3xl font-normal tracking-tight">
                  Phân tích BI &amp; Đối soát Hiệu suất Kinh doanh
                </h2>
                <p className={`mt-1 text-xs leading-relaxed ${mutedCls}`}>
                  Hợp nhất 100% nguồn doanh thu, giá vốn WAC, lợi nhuận gộp, lãi đóng góp, 6 KPI tồn kho thời trang &amp; xuất kế toán CSV/XLSX/PDF bảo vệ bởi Layer 5 RBAC.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {/* Range Selector */}
                <div className="inline-flex rounded-full border border-[#B08A4A]/35 p-0.5">
                  {(
                    [
                      [BiAnalyticsRange.D7, '7 ngày'],
                      [BiAnalyticsRange.D30, '30 ngày'],
                      [BiAnalyticsRange.D90, '90 ngày'],
                    ] as const
                  ).map(([key, label]) => {
                    const active =
                      !filters.dateFrom &&
                      !filters.dateTo &&
                      filters.range === key;
                    return (
                      <button
                        key={key}
                        type="button"
                        data-testid={`bi-range-${key}`}
                        onClick={() =>
                          setFilters((prev) => ({
                            ...prev,
                            range: key,
                            dateFrom: '',
                            dateTo: '',
                          }))
                        }
                        className={`rounded-full px-3.5 py-1.5 text-xs font-medium transition-colors ${
                          active
                            ? darkMode
                              ? 'bg-[#EBCF8F] text-[#1C1410]'
                              : 'bg-[#1C1410] text-[#EBCF8F]'
                            : mutedCls
                        }`}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>

                <button
                  type="button"
                  data-testid="btn-export-bi-csv"
                  disabled={!biData && !pnlData}
                  onClick={handleExportSeriesCsv}
                  className={`inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-xs font-semibold disabled:opacity-45 ${
                    darkMode
                      ? 'bg-[#EBCF8F] text-[#1C1410]'
                      : 'bg-[#1C1410] text-[#EBCF8F]'
                  }`}
                >
                  <DownloadIcon size={14} />
                  Xuất CSV BI
                </button>

                <button
                  type="button"
                  disabled={!biData && !pnlData}
                  onClick={handleExportTopSkusCsv}
                  className={`inline-flex items-center gap-1.5 rounded-full border px-3.5 py-2 text-xs font-medium disabled:opacity-45 ${
                    darkMode
                      ? 'border-[#EBCF8F]/40 text-[#EBCF8F] hover:bg-[#231912]'
                      : 'border-[#B08A4A]/50 bg-white text-[#1C1410] hover:bg-[#F4EBDA]'
                  }`}
                >
                  <DownloadIcon size={13} />
                  CSV Top SKU
                </button>

                <button
                  type="button"
                  disabled={loading}
                  onClick={() => void loadAnalytics(filters, true)}
                  className="rounded-full border border-[#B08A4A]/40 px-3.5 py-2 text-xs disabled:opacity-50"
                >
                  {loading ? 'Đang tải...' : 'Làm mới'}
                </button>
              </div>
            </div>

            {pnlData?.generatedAt || biData?.generatedAt ? (
              <p className={`mt-2 font-mono text-[10.5px] ${mutedCls}`}>
                Kỳ đối soát:{' '}
                {(pnlData?.dateFrom ?? biData?.from ?? '').slice(0, 10)} →{' '}
                {(pnlData?.dateTo ?? biData?.to ?? '').slice(0, 10)} · Cập nhật:{' '}
                {formatDateTimeVi(pnlData?.generatedAt ?? biData?.generatedAt)}
              </p>
            ) : null}

            {errorMessage ? (
              <div
                role="alert"
                className={`mt-4 rounded-2xl border px-4 py-3 text-xs ${
                  darkMode
                    ? 'border-rose-500/45 bg-rose-950/40 text-rose-200'
                    : 'border-[#8B2E2E]/35 bg-[#FFF5F4] text-[#8B2E2E]'
                }`}
              >
                {errorMessage}
              </div>
            ) : null}

            {/* Explicit Layer 5 Zero-Trust Redaction Banner when COGS/Margin/GMROI redacted */}
            {isCostRedacted ? (
              <div
                data-testid="bi-layer5-redaction-banner"
                role="note"
                className={`mt-4 flex items-start gap-3 rounded-2xl border px-4 py-3.5 text-xs ${
                  darkMode
                    ? 'border-[#EBCF8F]/40 bg-[#261C14] text-[#EBCF8F]'
                    : 'border-[#B08A4A]/55 bg-[#FFF8EB] text-[#7A5316]'
                }`}
              >
                <ShieldLockIcon size={18} className="mt-0.5 shrink-0" />
                <div>
                  <p className="font-semibold">
                    Dữ liệu Giá vốn, Biên lợi nhuận &amp; GMROI số được bảo vệ bởi Layer 5 Redaction
                  </p>
                  <p className="mt-0.5 opacity-90">
                    Vai trò hiện tại không có quyền{' '}
                    <code>finance.cost_price.read</code> hoặc{' '}
                    <code>procurement.cost_price.read</code>. BFF đã tự động loại bỏ hoàn toàn các trường Giá vốn (COGS/WAC), Lãi gộp, Lãi đóng góp và GMROI số khỏi cả phản hồi API lẫn tệp xuất CSV/XLSX/PDF — thay bằng xếp hạng định tính <code>gmroiBand</code> và chỉ số đơn vị an toàn.
                  </p>
                </div>
              </div>
            ) : null}

            {/* 4 Executive KPI Cards */}
            <div className="mt-5 grid grid-cols-1 gap-3.5 sm:grid-cols-2 xl:grid-cols-4">
              {/* Card 1: Net Revenue */}
              <div className={`telemetry-spotlight-card rounded-2xl border p-4 ${subCardCls}`}>
                <p
                  className={`text-[10px] font-semibold uppercase tracking-[0.16em] ${mutedCls}`}
                >
                  Doanh thu ròng (Net Revenue)
                </p>
                <p
                  className={`adm-tabular mt-1.5 font-mono text-2xl font-bold ${goldTextCls}`}
                >
                  {pnlData || biData ? (
                    <AnimatedTelemetryNumber
                      value={effectiveNetRevenueVnd}
                      format="vnd"
                    />
                  ) : (
                    '—'
                  )}
                </p>
                <p className={`mt-1.5 text-[11px] ${mutedCls}`}>
                  GMV:{' '}
                  <strong className="font-mono">
                    {pnlData || biData ? formatVnd(effectiveGmvVnd) : '—'}
                  </strong>{' '}
                  · Hoàn RMA:{' '}
                  <strong className="font-mono">
                    {pnlData || biData ? formatVnd(effectiveRefundedVnd) : '—'}
                  </strong>
                </p>
              </div>

              {/* Card 2: COGS (Hidden cleanly when Layer 5 redacted) */}
              <div className={`telemetry-spotlight-card rounded-2xl border p-4 ${subCardCls}`}>
                <p
                  className={`text-[10px] font-semibold uppercase tracking-[0.16em] ${mutedCls}`}
                >
                  Giá vốn thực xuất (Realized COGS)
                </p>
                {isCostRedacted ? (
                  <div className="mt-2 flex items-center gap-1.5 font-mono text-xs font-semibold text-[#B08A4A]">
                    <ShieldLockIcon size={15} />
                    <span>Ẩn theo Layer 5 RBAC</span>
                  </div>
                ) : (
                  <p className="adm-tabular mt-1.5 font-mono text-2xl font-bold">
                    {authorizedCogsVnd !== undefined ? (
                      <AnimatedTelemetryNumber
                        value={authorizedCogsVnd}
                        format="vnd"
                      />
                    ) : (
                      '—'
                    )}
                  </p>
                )}
                <p className={`mt-1.5 text-[11px] ${mutedCls}`}>
                  {isCostRedacted
                    ? 'Không hiển thị dữ liệu giá nhập'
                    : 'Khóa WAC lúc xuất kho − Hoàn nhập RMA'}
                </p>
              </div>

              {/* Card 3: Gross Margin VND & % (Hidden cleanly when Layer 5 redacted) */}
              <div className={`telemetry-spotlight-card rounded-2xl border p-4 ${subCardCls}`}>
                <p
                  className={`text-[10px] font-semibold uppercase tracking-[0.16em] ${mutedCls}`}
                >
                  Biên lợi nhuận gộp (Gross Margin)
                </p>
                {isCostRedacted ? (
                  <div className="mt-2 flex items-center gap-1.5 font-mono text-xs font-semibold text-[#B08A4A]">
                    <ShieldLockIcon size={15} />
                    <span>Ẩn theo Layer 5 RBAC</span>
                  </div>
                ) : (
                  <div className="mt-1.5 flex items-baseline gap-2">
                    <span
                      className={`adm-tabular font-mono text-2xl font-bold ${
                        darkMode ? 'text-emerald-300' : 'text-[#1E4B32]'
                      }`}
                    >
                      {authorizedGrossMarginVnd !== undefined ? (
                        <AnimatedTelemetryNumber
                          value={authorizedGrossMarginVnd}
                          format="vnd"
                        />
                      ) : (
                        '—'
                      )}
                    </span>
                    {authorizedGrossMarginPct !== undefined ? (
                      <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 font-mono text-[11px] font-semibold text-emerald-600">
                        <AnimatedTelemetryNumber
                          value={authorizedGrossMarginPct}
                          format="percent"
                          decimals={1}
                        />
                      </span>
                    ) : null}
                  </div>
                )}
                <p className={`mt-1.5 text-[11px] ${mutedCls}`}>
                  {isCostRedacted
                    ? 'Bảo vệ biên lợi nhuận nội bộ'
                    : authorizedContributionMarginVnd !== undefined
                      ? `Lãi đóng góp (CM): ${formatVnd(authorizedContributionMarginVnd)} (${(authorizedContributionMarginPct ?? 0).toFixed(1)}%)`
                      : 'Doanh thu ròng − Giá vốn thực xuất'}
                </p>
              </div>

              {/* Card 4: Orders & RMA Rate */}
              <div className={`telemetry-spotlight-card rounded-2xl border p-4 ${subCardCls}`}>
                <p
                  className={`text-[10px] font-semibold uppercase tracking-[0.16em] ${mutedCls}`}
                >
                  Đơn hợp lệ &amp; Tỷ lệ RMA
                </p>
                <p className="adm-tabular mt-1.5 font-mono text-2xl font-bold">
                  {pnlData || biData ? (
                    <>
                      <AnimatedTelemetryNumber value={effectiveOrderCount} /> đơn
                    </>
                  ) : (
                    '—'
                  )}
                </p>
                <p className={`mt-1.5 text-[11px] ${mutedCls}`}>
                  RMA:{' '}
                  <strong className="font-mono">
                    <AnimatedTelemetryNumber value={effectiveRmaCount} /> phiếu
                  </strong>
                  {` (${effectiveRmaRatePct.toFixed(1)}%)`}
                </p>
              </div>
            </div>

            {/* Summary 4-Layer Strip (preserving legacy data-testid="bi-pnl-waterfall-breakdown") */}
            {pnlData ? (
              <div
                data-testid="bi-pnl-waterfall-breakdown"
                className={`mt-4 rounded-2xl border p-4 ${subCardCls}`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className={`font-mono text-[10px] font-semibold uppercase tracking-[0.16em] ${goldTextCls}`}>
                    THÁC LỢI NHUẬN P&amp;L 4 TẦNG ĐỒNG BỘ SQL (0 CẮT CỤT DỮ LIỆU)
                  </p>
                  <span className={`font-mono text-[10px] ${mutedCls}`}>
                    GMV → Net Revenue → Gross Profit → Contribution Margin
                  </span>
                </div>
                <div className="mt-3 grid grid-cols-2 gap-3 lg:grid-cols-4">
                  <div className="rounded-xl border border-[#B08A4A]/20 p-3">
                    <p className={`text-[10px] uppercase tracking-[0.12em] ${mutedCls}`}>
                      1. GMV (Đơn hợp lệ)
                    </p>
                    <p className={`mt-1 font-mono text-base font-bold ${goldTextCls}`}>
                      {formatVnd(pnlData.gmvVnd)}
                    </p>
                    <p className={`mt-0.5 text-[10px] ${mutedCls}`}>
                      {pnlData.totalValidOrders.toLocaleString('vi-VN')} đơn xác nhận/thu tiền
                    </p>
                  </div>
                  <div className="rounded-xl border border-[#B08A4A]/20 p-3">
                    <p className={`text-[10px] uppercase tracking-[0.12em] ${mutedCls}`}>
                      2. Doanh thu thuần
                    </p>
                    <p className="mt-1 font-mono text-base font-bold">
                      {formatVnd(pnlData.netRevenueVnd)}
                    </p>
                    <p className={`mt-0.5 text-[10px] ${mutedCls}`}>
                      −KM {formatVnd(effectiveDiscountsVnd)} · −RMA{' '}
                      {formatVnd(pnlData.rmaRefundVnd)}
                    </p>
                  </div>
                  <div className="rounded-xl border border-[#B08A4A]/20 p-3">
                    <p className={`text-[10px] uppercase tracking-[0.12em] ${mutedCls}`}>
                      3. Lợi nhuận gộp (GP)
                    </p>
                    {isCostRedacted ? (
                      <p className="mt-1 font-mono text-xs font-semibold text-[#B08A4A]">
                        Ẩn theo Layer 5 RBAC
                      </p>
                    ) : (
                      <>
                        <p
                          className={`mt-1 font-mono text-base font-bold ${
                            darkMode ? 'text-emerald-300' : 'text-[#1E4B32]'
                          }`}
                        >
                          {authorizedGrossMarginVnd !== undefined
                            ? `${formatVnd(authorizedGrossMarginVnd)} (${(authorizedGrossMarginPct ?? 0).toFixed(1)}%)`
                            : '—'}
                        </p>
                        <p className={`mt-0.5 text-[10px] ${mutedCls}`}>
                          COGS {formatVnd(authorizedCogsVnd ?? 0)}
                          {typeof pnlData.rmaRestockCogsReversalVnd === 'number' &&
                          pnlData.rmaRestockCogsReversalVnd > 0
                            ? ` (Hoàn nhập ${formatVnd(pnlData.rmaRestockCogsReversalVnd)})`
                            : ''}
                        </p>
                      </>
                    )}
                  </div>
                  <div className="rounded-xl border border-[#B08A4A]/20 p-3">
                    <p className={`text-[10px] uppercase tracking-[0.12em] ${mutedCls}`}>
                      4. Lãi đóng góp (CM)
                    </p>
                    {isCostRedacted ? (
                      <p className="mt-1 font-mono text-xs font-semibold text-[#B08A4A]">
                        Ẩn theo Layer 5 RBAC
                      </p>
                    ) : (
                      <>
                        <p
                          className={`mt-1 font-mono text-base font-bold ${
                            darkMode ? 'text-emerald-300' : 'text-[#1E4B32]'
                          }`}
                        >
                          {authorizedContributionMarginVnd !== undefined
                            ? `${formatVnd(authorizedContributionMarginVnd)} (${(authorizedContributionMarginPct ?? 0).toFixed(1)}%)`
                            : '—'}
                        </p>
                        <p className={`mt-0.5 text-[10px] ${mutedCls}`}>
                          Phí cổng {formatVnd(pnlData.gatewayFeeVnd ?? 0)} · Trợ ship{' '}
                          {formatVnd(pnlData.shippingSubsidyVnd ?? 0)} · Đóng gói{' '}
                          {formatVnd(pnlData.packagingCostTotalVnd ?? 0)}
                        </p>
                      </>
                    )}
                  </div>
                </div>
              </div>
            ) : null}
          </section>

          {/* Stage 9B Modular Panel 1: Visual 4-Layer P&L Waterfall + Multi-Dimension Filters */}
          <BiPnlWaterfallPanel
            pnlData={pnlData}
            isCostRedacted={isCostRedacted}
            filters={filters}
            onFiltersChange={setFilters}
            onBiRefreshed={handleBiRefreshed}
            categoryOptions={categoryOptions}
            seasonOptions={seasonOptions}
            supplierOptions={supplierOptions}
            canFilterSupplier={canReadSuppliers}
            loading={loading}
            darkMode={darkMode}
          />

          {/* Stage 9B Modular Panel 2: 6 Fashion KPIs, 4x3 STR x Aging Heatmap & 1-Click AI Copilot Triggers */}
          <BiInventoryAgingHeatmapPanel
            filters={filters}
            isCostRedacted={isCostRedacted}
            refreshNonce={biRefreshNonce}
            onOpenCopilotWithPrompt={onOpenCopilotWithPrompt}
            darkMode={darkMode}
          />

          {/* Stage 9B Modular Panel 3: Multi-Dimensional GMROI Tables & Accounting Export Center (CSV/XLSX/PDF) */}
          <BiProfitabilityExportPanel
            pnlData={pnlData}
            filters={filters}
            isCostRedacted={isCostRedacted}
            refreshNonce={biRefreshNonce}
            darkMode={darkMode}
          />

          {/* Interactive Live Telemetry Combo Chart: Revenue vs COGS/Orders */}
          <section className={`rounded-3xl border p-6 ${cardCls}`}>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className={`ledger-eyebrow ${goldTextCls}`}>
                  Time-Series Performance Chart ({filters.range})
                </p>
                <h3 className="font-editorial mt-0.5 text-2xl">
                  {isCostRedacted
                    ? 'Biểu đồ Doanh thu ròng theo ngày'
                    : 'Biểu đồ Doanh thu ròng vs Giá vốn hàng bán (COGS)'}
                </h3>
              </div>

              <div className="flex items-center gap-4 text-[11px]">
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-sm bg-[#B08A4A]" />
                  Doanh thu ròng (Cột)
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-sm bg-[#34D399]" />
                  {isCostRedacted ? 'Số đơn hàng (Miền)' : 'Giá vốn COGS (Miền)'}
                </span>
              </div>
            </div>

            {loading && !biData && !pnlData ? (
              <p className={`py-14 text-center text-xs ${mutedCls}`}>
                Đang tổng hợp biểu đồ BI...
              </p>
            ) : (
              <LiveComboAreaBarChart
                className="mt-4"
                isDark={darkMode}
                points={series.map((pt) => ({
                  label: formatShortDateVi(pt.date),
                  tooltipLabel: `Ngày ${pt.date}`,
                  barValue: Math.round((pt.netRevenueVnd || 0) / 1000),
                  lineValue:
                    !isCostRedacted && typeof pt.cogsVnd === 'number'
                      ? Math.round(pt.cogsVnd / 1000)
                      : pt.orderCount,
                  metaLabel:
                    !isCostRedacted && typeof pt.grossMarginVnd === 'number'
                      ? `Đơn: ${pt.orderCount} · RMA: ${pt.rmaCount} · Lãi gộp: ${formatVnd(pt.grossMarginVnd)}`
                      : `Đơn: ${pt.orderCount} · RMA: ${pt.rmaCount}`,
                }))}
                barLabel="Doanh thu ròng (nghìn ₫)"
                lineLabel={
                  isCostRedacted ? 'Số đơn hàng' : 'Giá vốn COGS (nghìn ₫)'
                }
                formatBarValue={(v) => formatVndCompact(v * 1000)}
                formatLineValue={(v) =>
                  isCostRedacted
                    ? `${Math.round(v)} đơn`
                    : formatVndCompact(v * 1000)
                }
                emptyText="Chưa có dữ liệu chuỗi thời gian cho khoảng thời gian đã chọn."
              />
            )}
          </section>

          {/* Bottom 2-Column Analytical Tables: Top Selling SKUs & High RMA Rate SKUs */}
          <div className="grid gap-6 xl:grid-cols-2">
            {/* Table 1: Top Selling SKUs */}
            <section className={`overflow-hidden rounded-3xl border ${cardCls}`}>
              <div className="border-b border-[#B08A4A]/20 px-6 py-4">
                <p className={`ledger-eyebrow ${goldTextCls}`}>
                  Best Sellers ({unifiedTopSkus.length} SKU)
                </p>
                <h3 className="font-editorial mt-0.5 text-2xl">
                  Top SKU Bán chạy nhất
                </h3>
              </div>

              <div className="w-full overflow-x-auto">
                <table className="w-full min-w-[520px] text-left text-xs">
                  <thead
                    className={`text-[10px] uppercase tracking-[0.14em] ${tableHeadCls}`}
                  >
                    <tr>
                      <th className="px-4 py-3">SKU / Sản phẩm</th>
                      <th className="px-3 py-3 text-right">SL bán</th>
                      <th className="px-3 py-3 text-right">Doanh thu ròng</th>
                      {!isCostRedacted ? (
                        <th className="px-4 py-3 text-right">Lãi gộp</th>
                      ) : null}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#B08A4A]/15">
                    {topSkusPag.paginatedItems.length === 0 ? (
                      <tr>
                        <td
                          colSpan={isCostRedacted ? 3 : 4}
                          className={`px-4 py-8 text-center text-xs ${mutedCls}`}
                        >
                          Chưa có dữ liệu SKU bán chạy trong kỳ {filters.range}.
                        </td>
                      </tr>
                    ) : (
                      topSkusPag.paginatedItems.map((sku) => (
                        <tr key={sku.skuId} className={rowHoverCls}>
                          <td className="px-4 py-3">
                            <p
                              title={sku.productName}
                              className="max-w-[220px] truncate font-medium"
                            >
                              {sku.productName}
                            </p>
                            <p className={`whitespace-nowrap font-mono text-[10.5px] ${mutedCls}`}>
                              {sku.skuCode}
                            </p>
                          </td>
                          <td className="adm-tabular whitespace-nowrap px-3 py-3 text-right font-mono font-semibold tabular-nums">
                            {sku.unitsSold}
                          </td>
                          <td
                            className={`adm-tabular whitespace-nowrap px-3 py-3 text-right font-mono font-semibold tabular-nums ${goldTextCls}`}
                          >
                            {formatVnd(sku.netRevenueVnd)}
                          </td>
                          {!isCostRedacted ? (
                            <td className="adm-tabular whitespace-nowrap px-4 py-3 text-right font-mono tabular-nums">
                              {typeof sku.grossMarginVnd === 'number' ? (
                                <span
                                  className={
                                    darkMode
                                      ? 'text-emerald-300'
                                      : 'text-[#1E4B32]'
                                  }
                                >
                                  {formatVnd(sku.grossMarginVnd)}
                                  {typeof sku.grossMarginPct === 'number'
                                    ? ` (${sku.grossMarginPct.toFixed(0)}%)`
                                    : ''}
                                </span>
                              ) : (
                                '—'
                              )}
                            </td>
                          ) : null}
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
              <PaginationBar
                page={topSkusPag.page}
                pageSize={topSkusPag.pageSize}
                totalItems={topSkusPag.totalItems}
                onPageChange={topSkusPag.setPage}
                onPageSizeChange={topSkusPag.setPageSize}
                pageSizeOptions={topSkusPag.pageSizeOptions}
                itemLabel="SKU"
                compact
                className={paginationCls}
              />
            </section>

            {/* Table 2: High RMA Rate SKUs */}
            <section className={`overflow-hidden rounded-3xl border ${cardCls}`}>
              <div className="border-b border-[#B08A4A]/20 px-6 py-4">
                <p className={`ledger-eyebrow ${goldTextCls}`}>
                  Fit &amp; Quality Risk Alert ({highRmaSkus.length}{' '}
                  SKU)
                </p>
                <h3 className="font-editorial mt-0.5 text-2xl">
                  Top SKU có Tỷ lệ Đổi trả (RMA) cao
                </h3>
              </div>

              <div className="w-full overflow-x-auto">
                <table className="w-full min-w-[520px] text-left text-xs">
                  <thead
                    className={`text-[10px] uppercase tracking-[0.14em] ${tableHeadCls}`}
                  >
                    <tr>
                      <th className="px-4 py-3">SKU / Sản phẩm</th>
                      <th className="px-3 py-3 text-right">RMA / Bán</th>
                      <th className="px-3 py-3 text-right">Tỷ lệ RMA</th>
                      <th className="px-4 py-3">Lý do chủ đạo</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#B08A4A]/15">
                    {highRmaPag.paginatedItems.length === 0 ? (
                      <tr>
                        <td
                          colSpan={4}
                          className={`px-4 py-8 text-center text-xs ${mutedCls}`}
                        >
                          Chưa ghi nhận SKU có tỷ lệ đổi trả bất thường trong kỳ{' '}
                          {filters.range}.
                        </td>
                      </tr>
                    ) : (
                      highRmaPag.paginatedItems.map((sku) => {
                        const highRisk = sku.rmaRatePct >= 15;
                        return (
                          <tr key={sku.skuId} className={rowHoverCls}>
                            <td className="px-4 py-3">
                              <p
                                title={sku.productName}
                                className="max-w-[220px] truncate font-medium"
                              >
                                {sku.productName}
                              </p>
                              <p className={`whitespace-nowrap font-mono text-[10.5px] ${mutedCls}`}>
                                {sku.skuCode}
                              </p>
                            </td>
                            <td className="adm-tabular whitespace-nowrap px-3 py-3 text-right font-mono tabular-nums">
                              <strong>{sku.rmaCount}</strong> / {sku.unitsSold}
                            </td>
                            <td className="adm-tabular whitespace-nowrap px-3 py-3 text-right font-mono tabular-nums">
                              <span
                                className={`inline-flex whitespace-nowrap rounded-full px-2 py-0.5 text-[10.5px] font-semibold ${
                                  highRisk
                                    ? 'bg-rose-500/15 text-rose-600'
                                    : 'bg-amber-500/15 text-amber-600'
                                }`}
                              >
                                {sku.rmaRatePct.toFixed(1)}%
                              </span>
                              <div className="ml-auto mt-1 w-16">
                                <LiveStreamProgressBar
                                  percent={Math.min(100, sku.rmaRatePct)}
                                  tone={highRisk ? 'crimson' : 'amber'}
                                  height="xs"
                                  isDark={darkMode}
                                />
                              </div>
                            </td>
                            <td className="whitespace-nowrap px-4 py-3 font-mono text-[11px]">
                              {sku.dominantReasonCode}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
              <PaginationBar
                page={highRmaPag.page}
                pageSize={highRmaPag.pageSize}
                totalItems={highRmaPag.totalItems}
                onPageChange={highRmaPag.setPage}
                onPageSizeChange={highRmaPag.setPageSize}
                pageSizeOptions={highRmaPag.pageSizeOptions}
                itemLabel="SKU"
                compact
                className={paginationCls}
              />
            </section>
          </div>
        </>
      )}
    </div>
  );
}
