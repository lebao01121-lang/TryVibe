'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BiExportFormat,
  BiExportScope,
  type BiPnlDimensionBreakdownDto,
  type BiPnlWaterfallResponseDto,
  type BiSupplierProfitabilityResponseDto,
} from '@atelier/contracts';
import {
  adminFetch,
  adminFetchBlob,
  buildQueryString,
  triggerBlobDownload,
} from '@/lib/api-client';
import { DownloadIcon, ShieldLockIcon } from '@/components/AdminIcons';
import { PaginationBar } from '@/components/PaginationBar';
import { emitPortalToast } from '@/components/PortalToastBanner';
import { usePagination } from '@/hooks/usePagination';
import {
  ORDER_CHANNEL_LABELS_VI,
  formatVnd,
  formatVndCompact,
  getGmroiBandBadgeMeta,
  type BiFilterState,
} from './bi-utils';

export interface BiProfitabilityExportPanelProps {
  pnlData: BiPnlWaterfallResponseDto | null;
  filters: BiFilterState;
  isCostRedacted: boolean;
  refreshNonce: number;
  darkMode?: boolean;
}

type ProfitabilityTabKey = 'suppliers' | 'seasons' | 'categories' | 'channels';

interface RoasAttributionSourceItem {
  key: string;
  label?: string;
  clicks?: number;
  orders?: number;
  netRevenueVnd?: number;
  commissionVnd?: number;
  roas?: number | null;
}

interface RoasAttributionPayload {
  dateFrom?: string;
  dateTo?: string;
  costDataRedacted?: boolean;
  summary?: {
    totalClicks?: number;
    totalAttributedOrders?: number;
    totalAttributedRevenueVnd?: number;
    gmvVnd?: number;
    netRevenueVnd?: number;
    conversionRatePct?: number;
    roas?: number | null;
    affiliateMarketingCostVnd?: number;
    grossProfitVnd?: number;
    contributionMarginVnd?: number;
    poas?: number | null;
  };
  // Legacy /api/v1/admin/analytics/attribution fallback fields
  blendedRoas?: number | null;
  totalAttributedOrders?: number;
  bySource?: RoasAttributionSourceItem[];
  byCampaign?: RoasAttributionSourceItem[];
  byAffiliate?: RoasAttributionSourceItem[];
}

const EXPORT_SCOPE_CARDS: ReadonlyArray<{
  scope: BiExportScope;
  title: string;
  description: string;
  costSensitiveNote?: string;
}> = [
  {
    scope: BiExportScope.PNL,
    title: 'Báo cáo P&L 4 Tầng',
    description: 'GMV, Doanh thu thuần, Giá vốn thực xuất, Lãi gộp & Lãi đóng góp theo ngày',
    costSensitiveNote: 'Tự động ẩn cột COGS/Lãi gộp/CM khi thiếu quyền Layer 5',
  },
  {
    scope: BiExportScope.INVENTORY_HEALTH,
    title: 'Sức khỏe Tồn kho (6 KPIs)',
    description: 'STR %, Turnover, DOI, Aging 4 bậc, GMROI / gmroiBand & điểm đặt hàng ROP',
    costSensitiveNote: 'Tự động ẩn cột WAC/Giá trị tồn/GMROI số khi thiếu quyền Layer 5',
  },
  {
    scope: BiExportScope.AP_PAYABLES,
    title: 'Công nợ Nhà cung cấp (AP)',
    description: 'Tổng hợp PO, GRN 3-Way Match, RTV, Debit Offset & Công nợ đến hạn theo NCC',
    costSensitiveNote: 'Các cột công nợ & giá nhập được bảo vệ theo Layer 5 RBAC',
  },
  {
    scope: BiExportScope.EINVOICES,
    title: 'Bảng kê Hóa đơn TT 78',
    description: 'Hóa đơn điện tử đã ký số, hóa đơn điều chỉnh giảm RMA & đối soát doanh thu thuế',
  },
];

function extractFilenameFromHeaders(
  headers: Headers | null,
  fallback: string,
): string {
  const disposition = headers?.get('content-disposition');
  if (!disposition) return fallback;
  const utf8Match = disposition.match(/filename\*=UTF-8''([^;\r\n]+)/i);
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1].trim());
    } catch {
      return utf8Match[1].trim();
    }
  }
  const simpleMatch = disposition.match(/filename="?([^";\r\n]+)"?/i);
  return simpleMatch?.[1]?.trim() || fallback;
}

export function BiProfitabilityExportPanel({
  pnlData,
  filters,
  isCostRedacted,
  refreshNonce,
  darkMode = false,
}: BiProfitabilityExportPanelProps) {
  const [activeTab, setActiveTab] = useState<ProfitabilityTabKey>('suppliers');
  const [supplierData, setSupplierData] =
    useState<BiSupplierProfitabilityResponseDto | null>(null);
  const [roasData, setRoasData] = useState<RoasAttributionPayload | null>(null);
  const [loadingExtra, setLoadingExtra] = useState(true);
  const [exportingKey, setExportingKey] = useState<string | null>(null);

  const loadDimensionData = useCallback(async () => {
    setLoadingExtra(true);
    const supQs = buildQueryString({
      supplierId: filters.supplierId || undefined,
    });
    const hasCustomDates = Boolean(filters.dateFrom || filters.dateTo);
    const roasQs = buildQueryString({
      dateFrom: filters.dateFrom || undefined,
      dateTo: filters.dateTo || undefined,
      range: hasCustomDates ? undefined : filters.range || undefined,
    });

    const [supRes, roasPrimary] = await Promise.all([
      adminFetch<BiSupplierProfitabilityResponseDto>(
        `/api/v1/admin/bi/supplier-profitability${supQs}`,
        { timeoutMs: 15_000 },
      ),
      adminFetch<RoasAttributionPayload>(
        `/api/v1/admin/bi/roas-attribution${roasQs}`,
        { timeoutMs: 12_000 },
      ),
    ]);

    if (supRes.ok && supRes.data) {
      setSupplierData(supRes.data);
    }

    if (roasPrimary.ok && roasPrimary.data) {
      setRoasData(roasPrimary.data);
    } else {
      const roasFallback = await adminFetch<RoasAttributionPayload>(
        '/api/v1/admin/analytics/attribution',
        { timeoutMs: 10_000 },
      );
      if (roasFallback.ok && roasFallback.data) {
        setRoasData(roasFallback.data);
      }
    }

    setLoadingExtra(false);
  }, [filters.dateFrom, filters.dateTo, filters.range, filters.supplierId]);

  useEffect(() => {
    void loadDimensionData();
  }, [loadDimensionData, refreshNonce]);

  const effectiveCostRedacted =
    isCostRedacted ||
    Boolean(supplierData?.costDataRedacted) ||
    Boolean(pnlData?.costDataRedacted);

  const supplierItems = useMemo(
    () => supplierData?.items ?? [],
    [supplierData?.items],
  );
  const activeDimensionRows = useMemo<readonly BiPnlDimensionBreakdownDto[]>(() => {
    if (activeTab === 'seasons') return pnlData?.bySeason ?? [];
    if (activeTab === 'categories') return pnlData?.byCategory ?? [];
    if (activeTab === 'channels') return pnlData?.byChannel ?? [];
    return [];
  }, [activeTab, pnlData?.byCategory, pnlData?.byChannel, pnlData?.bySeason]);
  const roasSources = useMemo(
    () => roasData?.bySource ?? [],
    [roasData?.bySource],
  );

  const supplierPag = usePagination(supplierItems, {
    defaultPageSize: 15,
    resetDeps: [
      activeTab,
      filters.supplierId,
      filters.range,
      filters.dateFrom,
      filters.dateTo,
    ],
  });
  const dimensionPag = usePagination(activeDimensionRows, {
    defaultPageSize: 15,
    resetDeps: [
      activeTab,
      filters.range,
      filters.dateFrom,
      filters.dateTo,
      filters.categoryId,
      filters.seasonalCollectionId,
      filters.supplierId,
      filters.orderChannel,
    ],
  });
  const roasPag = usePagination(roasSources, {
    defaultPageSize: 10,
    resetDeps: [activeTab, filters.range, filters.dateFrom, filters.dateTo],
  });

  const handleDownloadAccountingExport = async (
    scope: BiExportScope,
    format: BiExportFormat,
  ) => {
    const busyId = `${scope}:${format}`;
    setExportingKey(busyId);

    const qs = buildQueryString({
      scope,
      format,
      dateFrom: filters.dateFrom || undefined,
      dateTo: filters.dateTo || undefined,
      categoryId: filters.categoryId || undefined,
      seasonalCollectionId: filters.seasonalCollectionId || undefined,
      supplierId: filters.supplierId || undefined,
      orderChannel: filters.orderChannel || undefined,
      warehouseCode: filters.warehouseCode || undefined,
    });

    const res = await adminFetchBlob(`/api/v1/admin/bi/export${qs}`, {
      timeoutMs: 25_000,
    });

    if (res.ok && res.data) {
      const dateStamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const fallbackName = `tryvibe-bi-${scope}-${dateStamp}.${format}`;
      const filename = extractFilenameFromHeaders(res.headers, fallbackName);
      triggerBlobDownload(res.data, filename);
      emitPortalToast({
        kind: 'success',
        title: `XUẤT BÁO CÁO KẾ TOÁN (${format.toUpperCase()})`,
        message: effectiveCostRedacted
          ? `Đã tải ${filename} (BFF đã tự động ẩn cột Giá vốn & GMROI số theo Layer 5 RBAC).`
          : `Đã tải tệp ${filename} chuẩn đối soát kế toán TryVibe.`,
      });
    } else {
      emitPortalToast({
        kind: 'error',
        title: 'XUẤT BÁO CÁO THẤT BẠI',
        message:
          res.error?.message ||
          `Không thể xuất báo cáo ${scope} (${format.toUpperCase()}) từ /api/v1/admin/bi/export.`,
      });
    }

    setExportingKey(null);
  };

  // Theme tokens
  const cardCls = darkMode
    ? 'border-white/10 bg-[#17181C] text-[#F4F4F5]'
    : 'border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text)]';
  const subCardCls = darkMode
    ? 'border-white/10 bg-[#202227] text-[#F4F4F5]'
    : 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]';
    const mutedCls = darkMode ? 'text-[#A1A1AA]' : 'text-[var(--adm-text-muted)]';
  const goldTextCls = darkMode ? 'text-[#F4F4F5]' : 'text-[var(--adm-text-muted)]';
  const tableHeadCls = darkMode
    ? 'border-b border-white/10 bg-[#202227] text-[#F4F4F5]'
    : 'border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]';
  const rowHoverCls = darkMode ? 'hover:bg-[#272930]' : 'hover:bg-[var(--adm-surface-subtle)]';
  const paginationCls = darkMode
    ? '!border-[var(--adm-border)] !bg-[#202227] [&_p]:!text-[#A1A1AA] [&_p_span]:!text-[#F4F4F5]'
    : '';

  const renderDimensionTable = (
    rows: readonly BiPnlDimensionBreakdownDto[],
    dimensionHeading: string,
    emptyText: string,
    itemLabel: string,
  ) => (
    <div>
      <div className="w-full overflow-x-auto">
        <table className="w-full min-w-[780px] text-left text-xs">
          <thead className={`text-[10px] uppercase tracking-[0.13em] ${tableHeadCls}`}>
            <tr>
              <th className="px-4 py-3">{dimensionHeading}</th>
              <th className="px-3 py-3 text-right">Đơn / SL</th>
              <th className="px-3 py-3 text-right">GMV</th>
              <th className="px-3 py-3 text-right">Doanh thu thuần</th>
              {!effectiveCostRedacted ? (
                <>
                  <th className="px-3 py-3 text-right">COGS</th>
                  <th className="px-3 py-3 text-right">Lợi nhuận gộp</th>
                  <th className="px-3 py-3 text-right">Lãi đóng góp</th>
                  <th className="px-4 py-3 text-right">GMROI</th>
                </>
              ) : (
                <th className="px-4 py-3 text-right">Xếp hạng Vốn (Band)</th>
              )}
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--adm-border)]">
            {rows.length === 0 ? (
              <tr>
                <td
                  colSpan={effectiveCostRedacted ? 5 : 8}
                  className={`px-4 py-8 text-center text-xs ${mutedCls}`}
                >
                  {emptyText}
                </td>
              </tr>
            ) : (
              rows.map((row) => {
                const bandMeta = getGmroiBandBadgeMeta(row.gmroiBand, darkMode);
                const dimensionLabel =
                  row.dimensionType === 'CHANNEL'
                    ? ORDER_CHANNEL_LABELS_VI[row.dimensionId] ??
                      row.dimensionName
                    : row.dimensionName;
                return (
                  <tr key={`${row.dimensionType}-${row.dimensionId}`} className={rowHoverCls}>
                    <td className="px-4 py-3">
                      <p
                        title={dimensionLabel}
                        className="max-w-[220px] truncate font-semibold"
                      >
                        {dimensionLabel}
                      </p>
                      <p className={`whitespace-nowrap font-mono text-[10px] ${mutedCls}`}>
                        {row.dimensionId}
                      </p>
                    </td>
                    <td className="adm-tabular whitespace-nowrap px-3 py-3 text-right font-mono tabular-nums">
                      <strong>{row.validOrderCount.toLocaleString('vi-VN')}</strong> đơn
                      <p className={`text-[10px] ${mutedCls}`}>
                        {row.unitsSold.toLocaleString('vi-VN')} sp
                      </p>
                    </td>
                    <td className="adm-tabular whitespace-nowrap px-3 py-3 text-right font-mono tabular-nums">
                      {formatVnd(row.gmvVnd)}
                    </td>
                    <td
                      className={`adm-tabular whitespace-nowrap px-3 py-3 text-right font-mono font-semibold tabular-nums ${goldTextCls}`}
                    >
                      {formatVnd(row.netRevenueVnd)}
                    </td>
                    {!effectiveCostRedacted ? (
                      <>
                        <td className="adm-tabular whitespace-nowrap px-3 py-3 text-right font-mono tabular-nums">
                          {typeof row.realizedCogsVnd === 'number'
                            ? formatVnd(row.realizedCogsVnd)
                            : '—'}
                        </td>
                        <td className="adm-tabular whitespace-nowrap px-3 py-3 text-right font-mono tabular-nums">
                          {typeof row.grossProfitVnd === 'number' ? (
                            <span
                              className={
                              darkMode ? 'text-emerald-300' : 'text-[#15803D]'
                              }
                            >
                              {formatVnd(row.grossProfitVnd)}
                              {typeof row.grossMarginPct === 'number'
                                ? ` (${row.grossMarginPct.toFixed(1)}%)`
                                : ''}
                            </span>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td className="adm-tabular whitespace-nowrap px-3 py-3 text-right font-mono tabular-nums">
                          {typeof row.contributionMarginVnd === 'number'
                            ? `${formatVnd(row.contributionMarginVnd)}${
                                typeof row.contributionMarginPct === 'number'
                                  ? ` (${row.contributionMarginPct.toFixed(1)}%)`
                                  : ''
                              }`
                            : '—'}
                        </td>
                        <td className="adm-tabular whitespace-nowrap px-4 py-3 text-right font-mono font-semibold tabular-nums">
                          {typeof row.gmroi === 'number' ? (
                            <span>{row.gmroi.toFixed(2)}x</span>
                          ) : row.gmroiBand ? (
                            <span
                              className={`inline-flex whitespace-nowrap rounded-full border px-2 py-0.5 text-[10px] ${bandMeta.cls}`}
                            >
                              {row.gmroiBand}
                            </span>
                          ) : (
                            '—'
                          )}
                        </td>
                      </>
                    ) : (
                      <td className="whitespace-nowrap px-4 py-3 text-right">
                        {row.gmroiBand ? (
                          <span
                            className={`inline-flex whitespace-nowrap rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold ${bandMeta.cls}`}
                          >
                            {row.gmroiBand}
                          </span>
                        ) : (
                          <span className={`font-mono text-[10px] ${mutedCls}`}>
                            Đang xếp hạng
                          </span>
                        )}
                      </td>
                    )}
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
      <PaginationBar
        page={dimensionPag.page}
        pageSize={dimensionPag.pageSize}
        totalItems={dimensionPag.totalItems}
        onPageChange={dimensionPag.setPage}
        onPageSizeChange={dimensionPag.setPageSize}
        pageSizeOptions={dimensionPag.pageSizeOptions}
        itemLabel={itemLabel}
        className={paginationCls}
      />
    </div>
  );

  return (
    <div className="space-y-6">
      {/* Multi-Dimensional GMROI & Profitability Ranking Tables */}
      <section
        data-testid="bi-profitability-panel"
        className={`overflow-hidden rounded-3xl border ${cardCls}`}
      >
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[var(--adm-border)] px-6 py-5">
          <div>
            <p className={`ledger-eyebrow ${goldTextCls}`}>
              Stage 9B · Multi-Dimensional GMROI &amp; Profitability Rankings
            </p>
            <h3 className="font-editorial mt-1 text-2xl font-normal tracking-tight sm:text-3xl">
              Bảng Xếp Hạng Hiệu Suất Sinh Lời &amp; GMROI Đa Chiều
            </h3>
            <p className={`mt-1 text-xs ${mutedCls}`}>
              So sánh hiệu quả sử dụng vốn theo Nhà cung cấp (<code>bi_supplier_profitability_facts</code>), Bộ sưu tập Mùa, Danh mục và Kênh bán / ROAS.
            </p>
          </div>

          <div className="flex flex-wrap gap-1.5">
            {(
              [
                ['suppliers', 'Nhà cung cấp'],
                ['seasons', 'Bộ sưu tập Mùa'],
                ['categories', 'Danh mục'],
                ['channels', 'Kênh bán & ROAS'],
              ] as const
            ).map(([tKey, tLabel]) => (
              <button
                key={tKey}
                type="button"
                data-testid={`bi-prof-tab-${tKey}`}
                onClick={() => setActiveTab(tKey)}
                className={`rounded-full px-3.5 py-1.5 text-xs font-medium transition-colors ${
                  activeTab === tKey
                    ? darkMode
                      ? 'bg-white font-semibold text-[#111111]'
                      : 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                    : darkMode
                      ? 'border border-white/10 bg-[#202227] text-[#A1A1AA]'
                      : 'border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                }`}
              >
                {tLabel}
              </button>
            ))}
          </div>
        </div>

        {/* Tab 1: Supplier Profitability */}
        {activeTab === 'suppliers' ? (
          <div>
            <div className="w-full overflow-x-auto">
              <table className="w-full min-w-[820px] text-left text-xs">
                <thead className={`text-[10px] uppercase tracking-[0.13em] ${tableHeadCls}`}>
                  <tr>
                    <th className="px-4 py-3">Nhà cung cấp / SLA</th>
                    <th className="px-3 py-3 text-right">PO · GRN · RTV</th>
                    <th className="px-3 py-3 text-right">OTIF / Lỗi QC / Lead</th>
                    <th className="px-3 py-3 text-right">SL bán &amp; DT thuần</th>
                    {!effectiveCostRedacted ? (
                      <>
                        <th className="px-3 py-3 text-right">Giá trị nhập / Công nợ AP</th>
                        <th className="px-3 py-3 text-right">Lãi gộp</th>
                        <th className="px-4 py-3 text-right">Supplier GMROI</th>
                      </>
                    ) : (
                      <th className="px-4 py-3 text-right">Xếp hạng Vốn (Band)</th>
                    )}
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--adm-border)]">
                  {loadingExtra && !supplierData ? (
                    <tr>
                      <td
                        colSpan={effectiveCostRedacted ? 5 : 7}
                        className={`px-4 py-8 text-center ${mutedCls}`}
                      >
                        Đang tải bảng hiệu suất lợi nhuận theo Nhà cung cấp...
                      </td>
                    </tr>
                  ) : supplierPag.paginatedItems.length === 0 ? (
                    <tr>
                      <td
                        colSpan={effectiveCostRedacted ? 5 : 7}
                        className={`px-4 py-8 text-center ${mutedCls}`}
                      >
                        Chưa có dữ liệu đối soát lợi nhuận nhà cung cấp trong kỳ.
                      </td>
                    </tr>
                  ) : (
                    supplierPag.paginatedItems.map((sup) => {
                      const bandMeta = getGmroiBandBadgeMeta(
                        sup.gmroiBand,
                        darkMode,
                      );
                      return (
                        <tr key={sup.supplierId} className={rowHoverCls}>
                          <td className="px-4 py-3">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                title={sup.supplierName}
                                className="max-w-[200px] truncate font-semibold"
                              >
                                {sup.supplierName}
                              </span>
                              {sup.slaTier ? (
                                <span
                                  className={`whitespace-nowrap rounded-full border px-2 py-0.5 font-mono text-[9.5px] font-semibold ${
                                    darkMode
                                      ? 'border-white/20 bg-[#202227] text-[#F4F4F5]'
                                      : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                                  }`}
                                >
                                  Hạng {sup.slaTier}
                                </span>
                              ) : null}
                            </div>
                            <p className={`mt-0.5 whitespace-nowrap font-mono text-[10px] ${mutedCls}`}>
                              {sup.supplierCode || sup.supplierId}
                            </p>
                          </td>

                          <td className="adm-tabular whitespace-nowrap px-3 py-3 text-right font-mono tabular-nums">
                            <span>{sup.totalPos} PO</span> ·{' '}
                            <span>{sup.totalGrnCount} GRN</span>
                            <p className={`text-[10px] ${mutedCls}`}>
                              {sup.totalRtvCount} RTV trả hàng
                            </p>
                          </td>

                          <td className="adm-tabular whitespace-nowrap px-3 py-3 text-right font-mono tabular-nums">
                            <span
                              className={
                                sup.onTimeInFullPct >= 90
                                  ? darkMode
                                    ? 'text-emerald-300'
                                  : 'text-[#15803D]'
                                  : 'text-amber-600'
                              }
                            >
                              OTIF {sup.onTimeInFullPct.toFixed(1)}%
                            </span>
                            <p className={`text-[10px] ${mutedCls}`}>
                              QC lỗi {sup.qcDefectRatePct.toFixed(1)}% · Lead{' '}
                              {sup.avgLeadTimeDays.toFixed(1)}d
                            </p>
                          </td>

                          <td className="adm-tabular whitespace-nowrap px-3 py-3 text-right font-mono tabular-nums">
                            <p className={`font-semibold ${goldTextCls}`}>
                              {formatVnd(sup.netRevenueVnd)}
                            </p>
                            <p className={`text-[10px] ${mutedCls}`}>
                              {sup.unitsSold.toLocaleString('vi-VN')} sp
                            </p>
                          </td>

                          {!effectiveCostRedacted ? (
                            <>
                              <td className="adm-tabular whitespace-nowrap px-3 py-3 text-right font-mono tabular-nums">
                                <p>
                                  GRN:{' '}
                                  {typeof sup.totalGrnValueVnd === 'number'
                                    ? formatVndCompact(sup.totalGrnValueVnd)
                                    : '—'}
                                </p>
                                <p className={`text-[10px] ${mutedCls}`}>
                                  AP nợ:{' '}
                                  {typeof sup.apBalanceDueVnd === 'number'
                                    ? formatVndCompact(sup.apBalanceDueVnd)
                                    : '—'}
                                </p>
                              </td>
                              <td className="adm-tabular whitespace-nowrap px-3 py-3 text-right font-mono tabular-nums">
                                {typeof sup.grossProfitVnd === 'number' ? (
                                  <span
                                    className={
                                      darkMode
                                        ? 'text-emerald-300'
                                        : 'text-[#15803D]'
                                    }
                                  >
                                    {formatVnd(sup.grossProfitVnd)}
                                    {typeof sup.grossMarginPct === 'number'
                                      ? ` (${sup.grossMarginPct.toFixed(1)}%)`
                                      : ''}
                                  </span>
                                ) : (
                                  '—'
                                )}
                              </td>
                              <td className="adm-tabular whitespace-nowrap px-4 py-3 text-right font-mono tabular-nums">
                                {typeof sup.supplierGmroi === 'number' ? (
                                  <p className="text-sm font-bold">
                                    {sup.supplierGmroi.toFixed(2)}x
                                  </p>
                                ) : null}
                                <span
                                  className={`inline-flex whitespace-nowrap rounded-full border px-2 py-0.5 text-[9.5px] font-semibold ${bandMeta.cls}`}
                                >
                                  {sup.gmroiBand}
                                </span>
                              </td>
                            </>
                          ) : (
                            <td className="whitespace-nowrap px-4 py-3 text-right">
                              <span
                                className={`inline-flex whitespace-nowrap rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold ${bandMeta.cls}`}
                              >
                                {sup.gmroiBand}
                              </span>
                              {sup.capitalPriority ? (
                                <p className={`mt-0.5 font-mono text-[9.5px] ${goldTextCls}`}>
                                  ★ Ưu tiên vốn
                                </p>
                              ) : null}
                            </td>
                          )}
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
            <PaginationBar
              page={supplierPag.page}
              pageSize={supplierPag.pageSize}
              totalItems={supplierPag.totalItems}
              onPageChange={supplierPag.setPage}
              onPageSizeChange={supplierPag.setPageSize}
              pageSizeOptions={supplierPag.pageSizeOptions}
              itemLabel="nhà cung cấp"
              className={paginationCls}
            />
          </div>
        ) : null}

        {/* Tab 2: Seasonal Collections */}
        {activeTab === 'seasons'
          ? renderDimensionTable(
              dimensionPag.paginatedItems,
              'Bộ sưu tập Mùa (Seasonal Collection)',
              'Chưa có phân bổ doanh thu theo Bộ sưu tập Mùa trong kỳ lọc.',
              'bộ sưu tập',
            )
          : null}

        {/* Tab 3: Categories */}
        {activeTab === 'categories'
          ? renderDimensionTable(
              dimensionPag.paginatedItems,
              'Danh mục sản phẩm (Category)',
              'Chưa có phân bổ doanh thu theo Danh mục trong kỳ lọc.',
              'danh mục',
            )
          : null}

        {/* Tab 4: Sales Channels & ROAS Attribution */}
        {activeTab === 'channels' ? (
          <div className="space-y-4">
            {renderDimensionTable(
              dimensionPag.paginatedItems,
              'Kênh bán hàng (Sales Channel)',
              'Chưa có dữ liệu đơn hàng theo kênh bán (Storefront / Showroom POS / Telesale).',
              'kênh bán',
            )}

            {roasData ? (
              <div className="border-t border-[var(--adm-border)] px-6 py-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className={`font-mono text-[10px] font-semibold uppercase tracking-[0.14em] ${goldTextCls}`}>
                      ROAS &amp; UTM / KOL Attribution
                    </p>
                    <p className={`mt-0.5 text-xs ${mutedCls}`}>
                      Hiệu quả chuyển đổi chiến dịch tiếp thị và đối tác KOL.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 font-mono text-xs">
                    <span className={`rounded-full border px-3 py-1 ${subCardCls}`}>
                      ROAS:{' '}
                      <strong className={goldTextCls}>
                        {typeof (roasData.summary?.roas ?? roasData.blendedRoas) ===
                        'number'
                          ? `${Number(roasData.summary?.roas ?? roasData.blendedRoas).toFixed(2)}x`
                          : '—'}
                      </strong>
                    </span>
                    {!effectiveCostRedacted &&
                    typeof roasData.summary?.poas === 'number' ? (
                      <span className={`rounded-full border px-3 py-1 ${subCardCls}`}>
                        POAS:{' '}
                        <strong
                          className={
                          darkMode ? 'text-emerald-300' : 'text-[#15803D]'
                          }
                        >
                          {roasData.summary.poas.toFixed(2)}x
                        </strong>
                      </span>
                    ) : null}
                    <span className={`rounded-full border px-3 py-1 ${subCardCls}`}>
                      Đơn gắn UTM:{' '}
                      <strong>
                        {roasData.summary?.totalAttributedOrders ??
                          roasData.totalAttributedOrders ??
                          0}
                      </strong>
                      {typeof roasData.summary?.conversionRatePct === 'number'
                        ? ` (${roasData.summary.conversionRatePct.toFixed(1)}% CR)`
                        : ''}
                    </span>
                  </div>
                </div>

                {roasSources.length > 0 ? (
                  <>
                    <div className="mt-3 grid grid-cols-1 gap-2.5 md:grid-cols-3">
                      {roasPag.paginatedItems.map((src) => (
                        <div
                          key={src.key}
                          className={`rounded-2xl border p-3.5 text-xs ${subCardCls}`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span
                              title={src.label || src.key}
                              className="truncate font-semibold"
                            >
                              {src.label || src.key}
                            </span>
                            <span className={`shrink-0 whitespace-nowrap font-mono font-bold tabular-nums ${goldTextCls}`}>
                              {typeof src.roas === 'number'
                                ? `ROAS ${src.roas.toFixed(2)}x`
                                : 'Organic'}
                            </span>
                          </div>
                          <p className={`mt-1 font-mono text-[11px] tabular-nums ${mutedCls}`}>
                            DT thuần:{' '}
                            <strong>{formatVnd(src.netRevenueVnd ?? 0)}</strong> ·{' '}
                            {src.orders ?? 0} đơn
                          </p>
                          {!effectiveCostRedacted &&
                          typeof src.commissionVnd === 'number' &&
                          src.commissionVnd > 0 ? (
                            <p className={`mt-0.5 font-mono text-[10px] tabular-nums ${mutedCls}`}>
                              Hoa hồng KOL: {formatVnd(src.commissionVnd)}
                            </p>
                          ) : null}
                        </div>
                      ))}
                    </div>
                    <PaginationBar
                      page={roasPag.page}
                      pageSize={roasPag.pageSize}
                      totalItems={roasPag.totalItems}
                      onPageChange={roasPag.setPage}
                      onPageSizeChange={roasPag.setPageSize}
                      pageSizeOptions={roasPag.pageSizeOptions}
                      itemLabel="nguồn UTM"
                      compact
                      className={`mt-3 rounded-2xl border border-[var(--adm-border)] ${paginationCls}`}
                    />
                  </>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </section>

      {/* Trung tâm Xuất Báo cáo Kế toán (Accounting Export Center: CSV / XLSX / PDF) */}
      <section
        data-testid="bi-accounting-export-center"
        className={`rounded-3xl border p-6 ${cardCls}`}
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className={`ledger-eyebrow ${goldTextCls}`}>
              Accounting Export Center · UTF-8 BOM CSV · Native Excel (.xlsx) · PDF TT 78
            </p>
            <h3 className="font-editorial mt-1 text-2xl font-normal tracking-tight sm:text-3xl">
              Trung Tâm Xuất Báo Cáo Kế Toán (CSV / XLSX / PDF)
            </h3>
            <p className={`mt-1 text-xs ${mutedCls}`}>
              Tải trực tiếp tệp báo cáo chuẩn kế toán từ BFF (<code>/api/v1/admin/bi/export</code>) khớp hoàn toàn với bộ lọc ngày, danh mục, mùa, NCC và kênh bán đang chọn.
            </p>
          </div>

          {effectiveCostRedacted ? (
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 font-mono text-[10.5px] font-semibold ${
                darkMode
 ? 'border-white/20 bg-[#202227] text-[#F4F4F5]'
 : 'border-[var(--adm-border-strong)] bg-[#B45309]/10 text-[var(--adm-text-muted)]'
              }`}
            >
              <ShieldLockIcon size={13} />
              Layer 5 Redaction bật cho mọi tệp xuất
            </span>
          ) : null}
        </div>

        <div className="mt-5 grid grid-cols-1 gap-4 md:grid-cols-2">
          {EXPORT_SCOPE_CARDS.map((card) => (
            <article
              key={card.scope}
              data-testid={`bi-export-card-${card.scope}`}
              className={`flex flex-col justify-between gap-3 rounded-2xl border p-4 ${subCardCls}`}
            >
              <div>
                <div className="flex items-center justify-between gap-2">
                  <h4 className="text-sm font-semibold">{card.title}</h4>
                  <span className={`font-mono text-[10px] uppercase ${goldTextCls}`}>
                    scope={card.scope}
                  </span>
                </div>
                <p className={`mt-1 text-xs leading-relaxed ${mutedCls}`}>
                  {card.description}
                </p>
                {effectiveCostRedacted && card.costSensitiveNote ? (
                  <p className="mt-1.5 font-mono text-[10px] text-[var(--adm-text-muted)]">
                    🔒 {card.costSensitiveNote}
                  </p>
                ) : null}
              </div>

              <div className="flex flex-wrap items-center gap-2 border-t border-[var(--adm-border)] pt-3">
                {(
                  [
                    [BiExportFormat.CSV, 'CSV (UTF-8 BOM)', true],
                    [BiExportFormat.XLSX, 'Excel (.xlsx)', false],
                    [BiExportFormat.PDF, 'PDF Kế toán', false],
                  ] as const
                ).map(([fmt, label, primary]) => {
                  const busy = exportingKey === `${card.scope}:${fmt}`;
                  return (
                    <button
                      key={fmt}
                      type="button"
                      data-testid={`btn-bi-export-${card.scope}-${fmt}`}
                      disabled={exportingKey !== null}
                      onClick={() =>
                        void handleDownloadAccountingExport(card.scope, fmt)
                      }
                      className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[11px] font-semibold transition-opacity disabled:opacity-50 ${
                        primary
                          ? darkMode
                            ? 'bg-white text-[#111111]'
                            : 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                          : darkMode
                            ? 'border border-white/20 bg-[#17181C] text-[#F4F4F5] hover:bg-[#202227]'
                            : 'border border-[var(--adm-border-strong)] bg-white text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]'
                      }`}
                    >
                      <DownloadIcon size={12} />
                      <span>{busy ? 'Đang tạo tệp...' : label}</span>
                    </button>
                  );
                })}
              </div>
            </article>
          ))}
        </div>
      </section>
    </div>
  );
}
