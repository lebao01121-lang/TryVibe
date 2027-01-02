'use client';

import { useCallback, useEffect, useMemo, useState, type JSX } from 'react';
import {
  Permission,
  type CatalogSkuDirectoryItemDto,
  type Role,
} from '@atelier/contracts';
import {
  LiveComboAreaBarChart,
  LiveDonutBreakdownChart,
  type LiveComboChartPoint,
  type LiveDonutSegment,
} from '@atelier/motion-kit';
import {
  adminFetch,
  buildQueryString,
  downloadUtf8BomCsv,
  hasAdminPermission,
  normalizeAdminMediaUrl,
} from '@/lib/api-client';
import { formatDateTimeVi, formatVnd } from '@/lib/admin-format';
import type { AdminTabKey } from '@/lib/admin-navigation';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import {
  DownloadIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
} from '../AdminIcons';
import { emitPortalToast } from '../PortalToastBanner';
import { SkuVisualCell } from './procurement/SkuVisualCell';
import {
  buildCatalogSkuLookupMap,
  fetchAdminCatalogSkuDirectory,
  type HumanSkuDisplayMeta,
} from './procurement/procurement-utils';

export type FinancialReportGranularity = 'day' | 'month' | 'year';

export interface InboundTimelineKpis {
  completedInboundVnd: number;
  completedInboundQty: number;
  completedGrnCount: number;
  pendingPoVnd: number;
  pendingPoQty: number;
  pendingPoCount: number;
  totalPoVnd: number;
  totalPoCount: number;
  payableBalanceDueVnd: number;
  payablePaidVnd: number;
  payableOpenCount: number;
  inventoryValuationVnd: number;
  inventoryOnHandQty: number;
}

export interface InboundTimelineSeriesPoint {
  bucketKey: string;
  label: string;
  completedInboundVnd: number;
  pendingPoVnd: number;
  completedQty: number;
  totalOrderedQty: number;
  poCount: number;
}

export interface InboundSupplierBreakdownItem {
  supplierId: string;
  supplierCode: string;
  supplierName: string;
  bankName: string | null;
  completedInboundVnd: number;
  pendingPoVnd: number;
  totalPoVnd: number;
  poCount: number;
  grnCount: number;
  balanceDueVnd: number;
  sharePct: number;
}

export interface InboundPurchaseOrderRow {
  id: string;
  poNumber: string;
  grnNumber: string | null;
  occurredAt: string;
  status: string;
  isCompleted: boolean;
  supplierId: string;
  supplierCode: string;
  supplierName: string;
  supplierBankName: string | null;
  primarySkuCode: string;
  primaryProductName: string;
  primaryVariantLabel: string;
  primaryImageUrl: string | null;
  totalQty: number;
  receivedQty: number;
  unitCostVnd: number;
  totalAmountVnd: number;
  payableBalanceDueVnd: number;
  payableDueDate: string | null;
}

export interface InboundTimelineReportDto {
  granularity: FinancialReportGranularity;
  year: number;
  days: number;
  dateFrom: string;
  dateTo: string;
  kpis: InboundTimelineKpis;
  series: InboundTimelineSeriesPoint[];
  supplierBreakdown: InboundSupplierBreakdownItem[];
  purchaseOrders: InboundPurchaseOrderRow[];
}

export interface InboundAnalyticsTabProps {
  roles: readonly Role[];
  darkMode?: boolean;
  onNavigateTab?: (tab: AdminTabKey) => void;
}

const EMPTY_INBOUND_KPIS: InboundTimelineKpis = {
  completedInboundVnd: 0,
  completedInboundQty: 0,
  completedGrnCount: 0,
  pendingPoVnd: 0,
  pendingPoQty: 0,
  pendingPoCount: 0,
  totalPoVnd: 0,
  totalPoCount: 0,
  payableBalanceDueVnd: 0,
  payablePaidVnd: 0,
  payableOpenCount: 0,
  inventoryValuationVnd: 0,
  inventoryOnHandQty: 0,
};

const DONUT_PALETTE = [
  '#15803D',
  '#1D4ED8',
  '#B45309',
  '#0F766E',
  '#4338CA',
  '#BE123C',
] as const;

export function getVietnamTodayIso(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

export function sanitizeRetailDisplayText(
  raw: string | null | undefined,
  replacement = 'TryVibe',
): string {
  const cleaned = String(raw ?? '')
    .replace(/\byame\b/gi, replacement)
    .replace(/\s{2,}/g, ' ')
    .trim();
  return cleaned;
}

export function unwrapFinancialReportPayload<T extends object>(
  raw: unknown,
  requiredKey: keyof T,
): T | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  if (requiredKey in record) return record as T;
  if (record.data && typeof record.data === 'object') {
    const nested = record.data as Record<string, unknown>;
    if (requiredKey in nested) return nested as T;
  }
  return null;
}

export function formatInboundPoStatusVi(
  status: string | null | undefined,
  isCompleted?: boolean,
): { label: string; cls: string } {
  const upper = String(status ?? '').trim().toUpperCase();
  if (isCompleted || upper === 'COMPLETED' || upper === 'GRN_COMPLETED') {
    return {
      label: 'Đã nhập kho',
      cls: 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
    };
  }
  if (upper === 'PARTIAL_GRN' || upper === 'PARTIALLY_RECEIVED') {
    return {
      label: 'Nhập kho một phần',
      cls: 'border-blue-500/35 bg-blue-500/15 text-blue-700 dark:text-blue-300',
    };
  }
  if (upper === 'PENDING_RECONCILE') {
    return {
      label: 'Chờ đối soát thanh toán',
      cls: 'border-amber-500/35 bg-amber-500/15 text-amber-800 dark:text-amber-300',
    };
  }
  if (upper === 'NHAP_AI') {
    return {
      label: 'Đặt xưởng chờ duyệt',
      cls: 'border-amber-500/35 bg-amber-500/15 text-amber-800 dark:text-amber-300',
    };
  }
  if (
    upper === 'PO_CONFIRMED' ||
    upper === 'NCC_DA_XAC_NHAN' ||
    upper === 'IN_TRANSIT' ||
    upper === 'PARTIALLY_SHIPPED'
  ) {
    return {
      label: 'Xưởng đã chốt · Chờ giao',
      cls: 'border-blue-500/35 bg-blue-500/15 text-blue-700 dark:text-blue-300',
    };
  }
  if (
    upper === 'PO_SENT_ZALO' ||
    upper === 'CHO_NCC_XAC_NHAN' ||
    upper === 'NEGOTIATING'
  ) {
    return {
      label: 'Chờ xưởng xác nhận',
      cls: 'border-amber-500/35 bg-amber-500/15 text-amber-800 dark:text-amber-300',
    };
  }
  if (upper === 'CANCELLED' || upper === 'REJECTED') {
    return {
      label: 'Đã hủy đơn đặt',
      cls: 'border-rose-500/35 bg-rose-500/15 text-rose-700 dark:text-rose-300',
    };
  }
  if (upper === 'PO_DRAFT' || upper === 'DRAFT') {
    return {
      label: 'Bản nháp đặt xưởng',
      cls: 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]',
    };
  }
  return {
    label: 'Đang xử lý nhập hàng',
    cls: 'border-blue-500/35 bg-blue-500/15 text-blue-700 dark:text-blue-300',
  };
}

export function scaleDonutVndUnit(maxAmountVnd: number): {
  divisor: number;
  unitLabel: string;
} {
  if (maxAmountVnd >= 10_000_000) {
    return { divisor: 1_000_000, unitLabel: 'triệu ₫' };
  }
  if (maxAmountVnd >= 10_000) {
    return { divisor: 1_000, unitLabel: 'nghìn ₫' };
  }
  return { divisor: 1, unitLabel: '₫' };
}

export interface ComboVndAxisScale {
  divisor: number;
  unitLabel: 'triệu ₫' | 'nghìn ₫';
  scaleValue: (vnd: number) => number;
  formatValue: (scaled: number) => string;
}

export function resolveComboVndAxisScale(
  maxAmountVnd: number,
): ComboVndAxisScale {
  if (maxAmountVnd >= 10_000_000) {
    return {
      divisor: 1_000_000,
      unitLabel: 'triệu ₫',
      scaleValue: (vnd: number) =>
        Math.max(0, Math.round(Math.max(0, vnd) / 100_000) / 10),
      formatValue: (scaled: number) =>
        `${scaled.toLocaleString('vi-VN', { maximumFractionDigits: 1 })} triệu ₫`,
    };
  }
  return {
    divisor: 1_000,
    unitLabel: 'nghìn ₫',
    scaleValue: (vnd: number) =>
      Math.max(0, Math.round(Math.max(0, vnd) / 1_000)),
    formatValue: (scaled: number) =>
      `${Math.round(scaled).toLocaleString('vi-VN')} nghìn ₫`,
  };
}

export function InboundAnalyticsTab({
  roles,
  darkMode = false,
  onNavigateTab,
}: InboundAnalyticsTabProps): JSX.Element {
  const currentVnYear = useMemo(
    () => Number(getVietnamTodayIso().slice(0, 4)) || 2026,
    [],
  );
  const yearOptions = useMemo(
    () => [currentVnYear, currentVnYear - 1, currentVnYear - 2],
    [currentVnYear],
  );

  const [granularity, setGranularity] =
    useState<FinancialReportGranularity>('day');
  const [days, setDays] = useState<7 | 14 | 30>(14);
  const [year, setYear] = useState<number>(currentVnYear);
  const [supplierFilter, setSupplierFilter] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<
    'ALL' | 'COMPLETED' | 'PENDING'
  >('ALL');
  const [barMode, setBarMode] = useState<'COMPLETED' | 'TOTAL_PO'>('TOTAL_PO');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [report, setReport] = useState<InboundTimelineReportDto | null>(null);
  const [catalogSkus, setCatalogSkus] = useState<CatalogSkuDirectoryItemDto[]>(
    [],
  );
  const [loading, setLoading] = useState<boolean>(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const canReadCatalog = hasAdminPermission(roles, Permission.CATALOG_PRODUCT_READ);

  useEffect(() => {
    if (!canReadCatalog) return undefined;
    let cancelled = false;
    void fetchAdminCatalogSkuDirectory().then((items) => {
      if (!cancelled && items.length > 0) {
        setCatalogSkus(items);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [canReadCatalog]);

  const loadInboundTimeline = useCallback(
    async (notify = false) => {
      setLoading(true);
      setErrorMessage(null);
      const qs = buildQueryString({
        granularity,
        days: granularity === 'day' ? days : undefined,
        year,
      });
      const res = await adminFetch<unknown>(
        `/api/v1/admin/reports/inbound-timeline${qs}`,
        { timeoutMs: 15_000 },
      );
      const parsed = res.ok
        ? unwrapFinancialReportPayload<InboundTimelineReportDto>(
            res.data,
            'kpis',
          )
        : null;
      if (parsed) {
        setReport(parsed);
        if (notify) {
          emitPortalToast({
            kind: 'success',
            title: 'ĐÃ CẬP NHẬT BIỂU ĐỒ NHẬP HÀNG',
            message: 'Đã đồng bộ dữ liệu nhập kho, đơn đặt xưởng và vốn tồn kho thực tế.',
          });
        }
      } else {
        setErrorMessage(
          res.error?.message ||
            'Chưa thể tải báo cáo biểu đồ nhập hàng và vốn tồn kho.',
        );
      }
      setLoading(false);
    },
    [granularity, days, year],
  );

  useEffect(() => {
    void loadInboundTimeline(false);
  }, [loadInboundTimeline]);

  const kpis = report?.kpis ?? EMPTY_INBOUND_KPIS;
  const series = useMemo(() => report?.series ?? [], [report]);
  const supplierBreakdown = useMemo(
    () => report?.supplierBreakdown ?? [],
    [report],
  );
  const purchaseOrders = useMemo(
    () => report?.purchaseOrders ?? [],
    [report],
  );

  const enrichedSkuLookupMap = useMemo(() => {
    const base = buildCatalogSkuLookupMap(catalogSkus);
    for (const po of purchaseOrders) {
      const code = (po.primarySkuCode || '').trim();
      if (!code) continue;
      const existing = base.get(code) ?? base.get(code.toUpperCase());
      const cleanVariant = sanitizeRetailDisplayText(po.primaryVariantLabel, '')
        .replace(/^·+|·+$/g, '')
        .trim();
      const parts = cleanVariant
        .split(/[·/]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const colorName =
        existing?.colorName || parts[0] || '';
      const sizeCode =
        existing?.sizeCode ||
        (parts[1] ? parts[1].replace(/^size\s+/i, '').replace(/^cỡ\s+/i, '') : '');
      const safeThumb =
        existing?.thumbnailUrl ||
        (po.primaryImageUrl
          ? normalizeAdminMediaUrl(po.primaryImageUrl) || null
          : null);
      const productName =
        sanitizeRetailDisplayText(po.primaryProductName) ||
        existing?.productName ||
        code;
      const title = [productName, colorName, sizeCode ? `Cỡ ${sizeCode}` : '']
        .filter(Boolean)
        .join(' · ');
      const meta: HumanSkuDisplayMeta = {
        skuId: existing?.skuId || code,
        skuCode: code,
        productId: existing?.productId || '',
        productName,
        colorName,
        colorHex: existing?.colorHex ?? null,
        sizeCode,
        thumbnailUrl: safeThumb,
        retailPriceVnd: existing?.retailPriceVnd ?? 0,
        hasCatalogMeta: true,
        title,
        subtitle: code,
        fullLabel: `${title} (${code})`,
      };
      base.set(code, meta);
      base.set(code.toUpperCase(), meta);
    }
    return base;
  }, [catalogSkus, purchaseOrders]);

  const inboundComboScale = useMemo(() => {
    const maxRawVnd = series.reduce((acc, pt) => {
      const val =
        barMode === 'COMPLETED'
          ? Math.max(0, pt.completedInboundVnd)
          : Math.max(0, pt.completedInboundVnd + pt.pendingPoVnd);
      return Math.max(acc, val);
    }, 0);
    return resolveComboVndAxisScale(maxRawVnd);
  }, [series, barMode]);

  const chartPoints = useMemo<LiveComboChartPoint[]>(
    () =>
      series.map((pt) => {
        const rawBarVnd =
          barMode === 'COMPLETED'
            ? Math.max(0, pt.completedInboundVnd)
            : Math.max(0, pt.completedInboundVnd + pt.pendingPoVnd);
        const lineVal =
          barMode === 'COMPLETED'
            ? Math.max(0, pt.completedQty)
            : Math.max(0, pt.totalOrderedQty);
        return {
          label: pt.label,
          tooltipLabel: `${pt.label} · ${pt.poCount} đơn đặt xưởng`,
          barValue: inboundComboScale.scaleValue(rawBarVnd),
          lineValue: lineVal,
          metaLabel: `Đã nhập: ${formatVnd(pt.completedInboundVnd)} · Chờ nhập: ${formatVnd(pt.pendingPoVnd)}`,
        };
      }),
    [series, barMode, inboundComboScale],
  );

  const donutScale = useMemo(() => {
    const total = supplierBreakdown.reduce(
      (sum, item) => sum + Math.max(0, item.totalPoVnd),
      0,
    );
    return scaleDonutVndUnit(total);
  }, [supplierBreakdown]);

  const supplierDonutSegments = useMemo<LiveDonutSegment[]>(
    () =>
      supplierBreakdown
        .filter((item) => item.totalPoVnd > 0 || item.completedInboundVnd > 0)
        .map((item, idx) => ({
          id: item.supplierId,
          label: sanitizeRetailDisplayText(item.supplierName),
          value: Math.max(
            0,
            Math.round(item.totalPoVnd / donutScale.divisor),
          ),
          sharePct: Math.round(item.sharePct),
          color: DONUT_PALETTE[idx % DONUT_PALETTE.length]!,
          unitLabel: donutScale.unitLabel,
        })),
    [supplierBreakdown, donutScale],
  );

  const filteredPurchaseOrders = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return purchaseOrders.filter((po) => {
      if (supplierFilter && po.supplierId !== supplierFilter) {
        return false;
      }
      if (statusFilter === 'COMPLETED' && !po.isCompleted) {
        return false;
      }
      if (statusFilter === 'PENDING' && po.isCompleted) {
        return false;
      }
      if (q) {
        const hay = [
          po.poNumber,
          po.grnNumber ?? '',
          sanitizeRetailDisplayText(po.supplierName),
          po.supplierCode,
          po.primarySkuCode,
          sanitizeRetailDisplayText(po.primaryProductName),
          sanitizeRetailDisplayText(po.primaryVariantLabel, ''),
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [purchaseOrders, supplierFilter, statusFilter, searchQuery]);

  const poPag = usePagination(filteredPurchaseOrders, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [
      granularity,
      year,
      days,
      supplierFilter,
      statusFilter,
      searchQuery,
    ],
  });

  const handleExportCsv = () => {
    const dateStamp = getVietnamTodayIso().replace(/-/g, '');
    const headers = [
      'Mã đơn đặt xưởng',
      'Mã phiếu nhập kho',
      'Thời gian',
      'Trạng thái',
      'Xưởng cung cấp',
      'Ngân hàng xưởng',
      'Mã SKU chính',
      'Sản phẩm chính',
      'SL đặt',
      'SL đã nhập',
      'Đơn giá nhập (VND)',
      'Tổng giá trị lô (VND)',
      'Công nợ còn phải trả (VND)',
    ];
    const rows = filteredPurchaseOrders.map((po) => [
      po.poNumber,
      po.grnNumber ?? '',
      formatDateTimeVi(po.occurredAt),
      formatInboundPoStatusVi(po.status, po.isCompleted).label,
      sanitizeRetailDisplayText(po.supplierName),
      po.supplierBankName ?? '',
      po.primarySkuCode,
      sanitizeRetailDisplayText(po.primaryProductName),
      po.totalQty,
      po.receivedQty,
      po.unitCostVnd,
      po.totalAmountVnd,
      po.payableBalanceDueVnd,
    ]);
    downloadUtf8BomCsv(
      `tryvibe-nhap-hang-von-kho-${granularity}-${dateStamp}.csv`,
      headers,
      rows,
    );
    emitPortalToast({
      kind: 'success',
      title: 'ĐÃ XUẤT SỔ NHẬP HÀNG CSV',
      message: `Đã xuất ${rows.length} chứng từ nhập hàng và đặt xưởng chuẩn tiếng Việt.`,
    });
  };

  const cardCls = darkMode
    ? 'border-white/10 bg-[#17181C] text-[#F4F4F5]'
    : 'border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text)]';
  const subCardCls = darkMode
    ? 'border-white/10 bg-[#202227] text-[#F4F4F5]'
    : 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]';
  const mutedCls = darkMode ? 'text-[#A1A1AA]' : 'text-[var(--adm-text-muted)]';
  const activePillCls = darkMode
    ? 'bg-white text-[#111111] shadow-xs'
    : 'bg-[var(--adm-text)] text-[var(--adm-surface)] shadow-xs';
  const idlePillCls = darkMode
    ? 'text-[#A1A1AA] hover:text-[#F4F4F5]'
    : 'text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]';
  const inputCls = darkMode
    ? 'border-white/15 bg-[#0F1012] text-[#F4F4F5] placeholder:text-[#A1A1AA] focus:border-white'
    : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text)] placeholder:text-[var(--adm-text-muted)] focus:border-[var(--adm-text)]';

  return (
    <div data-testid="inbound-analytics-tab" className="space-y-4">
      {/* Compact ~56px Top Header Bar */}
      <section
        className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 ${cardCls}`}
      >
        <div className="min-w-0">
          <h2 className="truncate text-base font-bold tracking-tight">
            Biểu đồ Nhập hàng, Đặt xưởng &amp; Vốn tồn kho
          </h2>
          <p className={`mt-0.5 truncate text-xs ${mutedCls}`}>
            Đối chiếu tiến độ hàng về kho, đơn đặt xưởng chờ giao, công nợ phải trả và giá trị vốn tồn kho thực tế
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Granularity Switcher */}
          <div
            role="tablist"
            aria-label="Khung thời gian biểu đồ nhập hàng"
            className={`inline-flex items-center rounded-full border p-0.5 text-xs ${subCardCls}`}
          >
            {(
              [
                ['day', 'Theo Ngày'],
                ['month', 'Theo Tháng (T01–T12)'],
                ['year', 'Theo Năm'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={granularity === key}
                data-testid={`inbound-granularity-${key}`}
                onClick={() => setGranularity(key)}
                className={`whitespace-nowrap rounded-full px-3 py-1 text-[11px] font-semibold transition-colors ${
                  granularity === key ? activePillCls : idlePillCls
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {granularity === 'day' ? (
            <select
              aria-label="Số ngày hiển thị"
              value={days}
              onChange={(e) => setDays(Number(e.target.value) as 7 | 14 | 30)}
              className={`rounded-full border px-3 py-1 text-xs font-medium outline-none ${inputCls}`}
            >
              <option value={7}>7 ngày gần nhất</option>
              <option value={14}>14 ngày gần nhất</option>
              <option value={30}>30 ngày gần nhất</option>
            </select>
          ) : (
            <select
              aria-label="Năm thống kê nhập hàng"
              value={year}
              onChange={(e) => setYear(Number(e.target.value))}
              className={`rounded-full border px-3 py-1 text-xs font-medium outline-none ${inputCls}`}
            >
              {yearOptions.map((y) => (
                <option key={y} value={y}>
                  Năm {y}
                </option>
              ))}
            </select>
          )}

          <select
            aria-label="Lọc theo xưởng cung cấp"
            data-testid="inbound-supplier-filter"
            value={supplierFilter}
            onChange={(e) => setSupplierFilter(e.target.value)}
            className={`max-w-[190px] truncate rounded-full border px-3 py-1 text-xs font-medium outline-none ${inputCls}`}
          >
            <option value="">Tất cả xưởng cung cấp</option>
            {supplierBreakdown.map((sup) => (
              <option key={sup.supplierId} value={sup.supplierId}>
                {sanitizeRetailDisplayText(sup.supplierName)}
              </option>
            ))}
          </select>

          <button
            type="button"
            aria-label="Làm mới dữ liệu nhập hàng"
            disabled={loading}
            onClick={() => void loadInboundTimeline(true)}
            className={`inline-flex items-center gap-1 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-45 ${subCardCls}`}
          >
            <RefreshIcon size={13} />
          </button>

          <button
            type="button"
            data-testid="btn-export-inbound-csv"
            onClick={handleExportCsv}
            className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-3.5 py-1.5 text-xs font-medium transition-colors ${subCardCls}`}
          >
            <DownloadIcon size={13} />
            Xuất CSV
          </button>

          <button
            type="button"
            data-testid="btn-navigate-create-po"
            onClick={() => onNavigateTab?.('procurement')}
            className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-4 py-1.5 text-xs font-semibold transition-opacity hover:opacity-90 ${activePillCls}`}
          >
            <PlusIcon size={13} />
            Tạo phiếu nhập mới
          </button>
        </div>
      </section>

      {errorMessage ? (
        <div
          role="alert"
          className="rounded-xl border border-rose-500/35 bg-rose-500/15 px-4 py-2.5 text-xs text-rose-700 dark:text-rose-300"
        >
          {errorMessage}
        </div>
      ) : null}

      {/* 4 Crisp Single-Line KPI Cards */}
      <section className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <article className={`rounded-xl border p-4 ${cardCls}`}>
          <div className="flex items-center justify-between gap-2">
            <span className={`truncate text-xs font-medium ${mutedCls}`}>
              Đã nhập kho hoàn tất
            </span>
            <span className="shrink-0 whitespace-nowrap rounded-full border border-emerald-500/35 bg-emerald-500/12 px-2 py-0.5 font-mono text-[10.5px] font-semibold tabular-nums text-emerald-700 dark:text-emerald-300">
              {kpis.completedGrnCount} phiếu nhập
            </span>
          </div>
          <p className="mt-2 whitespace-nowrap font-mono text-xl font-bold tabular-nums text-emerald-700 dark:text-emerald-300">
            {formatVnd(kpis.completedInboundVnd)}
          </p>
          <p className={`mt-1 truncate text-[11px] tabular-nums ${mutedCls}`}>
            {kpis.completedInboundQty.toLocaleString('vi-VN')} sản phẩm đã kiểm nhận vào kho
          </p>
        </article>

        <article className={`rounded-xl border p-4 ${cardCls}`}>
          <div className="flex items-center justify-between gap-2">
            <span className={`truncate text-xs font-medium ${mutedCls}`}>
              Đơn đặt xưởng chờ duyệt
            </span>
            <span className="shrink-0 whitespace-nowrap rounded-full border border-amber-500/35 bg-amber-500/15 px-2 py-0.5 font-mono text-[10.5px] font-semibold tabular-nums text-amber-800 dark:text-amber-300">
              {kpis.pendingPoCount} đơn đặt
            </span>
          </div>
          <p className="mt-2 whitespace-nowrap font-mono text-xl font-bold tabular-nums">
            {formatVnd(kpis.pendingPoVnd)}
          </p>
          <p className={`mt-1 truncate text-[11px] tabular-nums ${mutedCls}`}>
            {kpis.pendingPoQty.toLocaleString('vi-VN')} sản phẩm đang chờ xưởng giao
          </p>
        </article>

        <article className={`rounded-xl border p-4 ${cardCls}`}>
          <div className="flex items-center justify-between gap-2">
            <span className={`truncate text-xs font-medium ${mutedCls}`}>
              Công nợ xưởng còn phải trả
            </span>
            <button
              type="button"
              data-testid="btn-jump-suppliers-payables"
              onClick={() => onNavigateTab?.('suppliers-payables')}
              className="shrink-0 whitespace-nowrap rounded-full border border-blue-500/35 bg-blue-500/15 px-2.5 py-0.5 text-[10.5px] font-semibold text-blue-700 transition-colors hover:bg-blue-600 hover:text-white dark:text-blue-300"
            >
              Thanh toán VietQR
            </button>
          </div>
          <p className="mt-2 whitespace-nowrap font-mono text-xl font-bold tabular-nums text-amber-700 dark:text-amber-300">
            {formatVnd(kpis.payableBalanceDueVnd)}
          </p>
          <p className={`mt-1 truncate text-[11px] tabular-nums ${mutedCls}`}>
            Đã trả: {formatVnd(kpis.payablePaidVnd)} · {kpis.payableOpenCount} khoản mở
          </p>
        </article>

        <article className={`rounded-xl border p-4 ${cardCls}`}>
          <div className="flex items-center justify-between gap-2">
            <span className={`truncate text-xs font-medium ${mutedCls}`}>
              Tổng giá trị vốn tồn kho
            </span>
            <span className="shrink-0 whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2 py-0.5 font-mono text-[10.5px] font-semibold tabular-nums">
              {kpis.inventoryOnHandQty.toLocaleString('vi-VN')} sản phẩm
            </span>
          </div>
          <p className="mt-2 whitespace-nowrap font-mono text-xl font-bold tabular-nums">
            {formatVnd(kpis.inventoryValuationVnd)}
          </p>
          <p className={`mt-1 truncate text-[11px] ${mutedCls}`}>
            Tổng vốn hàng tồn kho hiện hữu toàn chuỗi
          </p>
        </article>
      </section>

      {/* Main Chart Grid (8 / 4) */}
      <section className="grid grid-cols-1 gap-4 xl:grid-cols-12">
        <div className={`rounded-xl border p-4 xl:col-span-8 ${cardCls}`}>
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-bold">
                Diễn biến Giá trị Nhập kho &amp; Sản lượng Đặt xưởng
              </h3>
              <p className={`text-xs ${mutedCls}`}>
                Đã nhập kho:{' '}
                <strong className="font-mono tabular-nums text-emerald-700 dark:text-emerald-300">
                  {formatVnd(kpis.completedInboundVnd)}
                </strong>{' '}
                · Chờ nhập:{' '}
                <strong className="font-mono tabular-nums text-amber-700 dark:text-amber-300">
                  {formatVnd(kpis.pendingPoVnd)}
                </strong>
              </p>
            </div>

            <div
              className={`inline-flex items-center rounded-full border p-0.5 text-[11px] ${subCardCls}`}
            >
              {(
                [
                  ['TOTAL_PO', 'Tổng nhập & đặt'],
                  ['COMPLETED', 'Đã nhập kho'],
                ] as const
              ).map(([modeKey, label]) => (
                <button
                  key={modeKey}
                  type="button"
                  onClick={() => setBarMode(modeKey)}
                  className={`whitespace-nowrap rounded-full px-2.5 py-0.5 font-semibold transition-colors ${
                    barMode === modeKey ? activePillCls : idlePillCls
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <LiveComboAreaBarChart
            points={chartPoints}
            barLabel={
              barMode === 'COMPLETED'
                ? `Giá trị đã nhập kho (${inboundComboScale.unitLabel})`
                : `Tổng nhập & đặt xưởng (${inboundComboScale.unitLabel})`
            }
            lineLabel={
              barMode === 'COMPLETED'
                ? 'Sản lượng đã nhập (SP)'
                : 'Tổng sản lượng đặt (SP)'
            }
            formatBarValue={inboundComboScale.formatValue}
            formatLineValue={(val) => `${Math.round(val)} SP`}
            isDark={darkMode}
            emptyText="Chưa phát sinh phiếu nhập hàng hoặc đơn đặt xưởng trong kỳ đã chọn."
          />
        </div>

        <div className={`rounded-xl border p-4 xl:col-span-4 ${cardCls}`}>
          <div className="mb-3 flex items-start justify-between gap-2">
            <div>
              <h3 className="text-sm font-bold">Tỷ trọng theo Xưởng cung cấp</h3>
              <p className={`text-xs ${mutedCls}`}>
                Bấm vào từng xưởng để lọc sổ chứng từ bên dưới
              </p>
            </div>
            {supplierFilter ? (
              <button
                type="button"
                onClick={() => setSupplierFilter('')}
                className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] px-2.5 py-0.5 text-[10.5px] font-medium"
              >
                Bỏ lọc xưởng
              </button>
            ) : null}
          </div>

          <LiveDonutBreakdownChart
            segments={supplierDonutSegments}
            centerLabel="TỔNG ĐẶT"
            centerUnit={donutScale.unitLabel}
            size={148}
            className="!grid-cols-1"
            isDark={darkMode}
            onSelectSegment={(seg) =>
              setSupplierFilter((prev) => (prev === seg.id ? '' : seg.id))
            }
            emptyText="Chưa có dữ liệu phân bổ xưởng cung cấp trong kỳ."
          />
        </div>
      </section>

      {/* Bottom PO & Inbound Ledger Table */}
      <section className={`overflow-hidden rounded-xl border ${cardCls}`}>
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--adm-border)] px-4 py-3">
          <div>
            <h3 className="text-sm font-bold">
              Sổ Chứng Từ Nhập Kho &amp; Đơn Đặt Xưởng ({filteredPurchaseOrders.length})
            </h3>
            <p className={`text-xs ${mutedCls}`}>
              Đối chiếu thực tế từng lô hàng, ảnh sản phẩm thật, đơn giá nhập và số dư công nợ phải trả
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <SearchIcon
                size={13}
                className={`pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 ${mutedCls}`}
              />
              <input
                type="search"
                data-testid="inbound-po-search-input"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Tìm mã đơn đặt, phiếu nhập, xưởng, SKU..."
                className={`w-64 rounded-full border py-1.5 pr-3.5 pl-8 text-xs outline-none ${inputCls}`}
              />
            </div>

            <div className="flex flex-wrap gap-1">
              {(
                [
                  ['ALL', 'Tất cả'],
                  ['COMPLETED', 'Đã nhập kho'],
                  ['PENDING', 'Đặt xưởng chờ nhập'],
                ] as const
              ).map(([stKey, label]) => (
                <button
                  key={stKey}
                  type="button"
                  onClick={() => setStatusFilter(stKey)}
                  className={`whitespace-nowrap rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
                    statusFilter === stKey
                      ? activePillCls
                      : `border ${subCardCls}`
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="overflow-x-auto w-full">
          <table className="w-full text-left text-xs">
            <thead
              className={`border-b border-[var(--adm-border)] text-[10px] uppercase tracking-[0.1em] ${
                darkMode
                  ? 'bg-[#202227] text-[#A1A1AA]'
                  : 'bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
              }`}
            >
              <tr>
                <th className="whitespace-nowrap px-3 py-2.5">
                  Mã đơn / Phiếu nhập
                </th>
                <th className="px-3 py-2.5">Sản phẩm chính</th>
                <th className="px-3 py-2.5">Xưởng cung cấp</th>
                <th className="whitespace-nowrap px-3 py-2.5 text-right">
                  SL nhận / đặt
                </th>
                <th className="whitespace-nowrap px-3 py-2.5 text-right">
                  Giá trị lô nhập
                </th>
                <th className="whitespace-nowrap px-3 py-2.5 text-right">
                  Công nợ còn lại
                </th>
                <th className="whitespace-nowrap px-3 py-2.5">Trạng thái</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--adm-border)]">
              {poPag.paginatedItems.length === 0 ? (
                <tr>
                  <td
                    colSpan={7}
                    className={`px-6 py-10 text-center text-xs ${mutedCls}`}
                  >
                    {loading
                      ? 'Đang tải sổ chứng từ nhập hàng và đặt xưởng...'
                      : 'Chưa có chứng từ nhập kho hoặc đơn đặt xưởng nào khớp bộ lọc trong kỳ.'}
                  </td>
                </tr>
              ) : (
                poPag.paginatedItems.map((po) => {
                  const statusMeta = formatInboundPoStatusVi(
                    po.status,
                    po.isCompleted,
                  );
                  const cleanSupplier = sanitizeRetailDisplayText(
                    po.supplierName,
                  );
                  return (
                    <tr
                      key={po.id}
                      className={
                        darkMode
                          ? 'hover:bg-[#272930]'
                          : 'hover:bg-[var(--adm-surface-subtle)]'
                      }
                    >
                      <td className="whitespace-nowrap px-3 py-2.5 align-top tabular-nums">
                        <p className="font-mono text-xs font-bold">
                          {po.poNumber}
                        </p>
                        {po.grnNumber ? (
                          <p className="mt-0.5 font-mono text-[10.5px] text-emerald-700 dark:text-emerald-300">
                            Phiếu nhập: {po.grnNumber}
                          </p>
                        ) : null}
                        <p className={`mt-0.5 font-mono text-[10px] ${mutedCls}`}>
                          {formatDateTimeVi(po.occurredAt)}
                        </p>
                      </td>

                      <td className="px-3 py-2.5 align-top">
                        <SkuVisualCell
                          compact
                          skuCode={po.primarySkuCode}
                          skuLookupMap={enrichedSkuLookupMap}
                        />
                      </td>

                      <td className="px-3 py-2.5 align-top">
                        <p
                          className="max-w-[165px] truncate font-medium"
                          title={cleanSupplier}
                        >
                          {cleanSupplier || 'Xưởng gia công'}
                        </p>
                        <p
                          className={`mt-0.5 max-w-[165px] truncate text-[10.5px] ${mutedCls}`}
                          title={
                            [po.supplierCode, po.supplierBankName]
                              .filter(Boolean)
                              .join(' · ')
                          }
                        >
                          {[po.supplierCode, po.supplierBankName]
                            .filter(Boolean)
                            .join(' · ') || '—'}
                        </p>
                      </td>

                      <td className="whitespace-nowrap px-3 py-2.5 text-right align-top font-mono tabular-nums">
                        <span className="font-bold">
                          {po.receivedQty.toLocaleString('vi-VN')}
                        </span>
                        <span className={mutedCls}>
                          {' '}
                          / {po.totalQty.toLocaleString('vi-VN')}
                        </span>
                      </td>

                      <td className="whitespace-nowrap px-3 py-2.5 text-right align-top tabular-nums">
                        <p className="font-mono font-bold">
                          {formatVnd(po.totalAmountVnd)}
                        </p>
                        {po.unitCostVnd > 0 ? (
                          <p className={`mt-0.5 font-mono text-[10px] ${mutedCls}`}>
                            Đơn giá: {formatVnd(po.unitCostVnd)}
                          </p>
                        ) : null}
                      </td>

                      <td className="whitespace-nowrap px-3 py-2.5 text-right align-top tabular-nums">
                        <p
                          className={`font-mono font-bold ${
                            po.payableBalanceDueVnd > 0
                              ? 'text-amber-700 dark:text-amber-300'
                              : mutedCls
                          }`}
                        >
                          {formatVnd(po.payableBalanceDueVnd)}
                        </p>
                        {po.payableDueDate ? (
                          <p className={`mt-0.5 font-mono text-[10px] ${mutedCls}`}>
                            Hạn: {formatDateTimeVi(po.payableDueDate)}
                          </p>
                        ) : null}
                      </td>

                      <td className="whitespace-nowrap px-3 py-2.5 align-top">
                        <span
                          className={`inline-flex rounded-full border px-2.5 py-0.5 text-[10.5px] font-medium tabular-nums ${statusMeta.cls}`}
                        >
                          {statusMeta.label}
                        </span>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        <PaginationBar
          page={poPag.page}
          pageSize={poPag.pageSize}
          totalItems={poPag.totalItems}
          onPageChange={poPag.setPage}
          onPageSizeChange={poPag.setPageSize}
          pageSizeOptions={poPag.pageSizeOptions}
          itemLabel="chứng từ nhập hàng"
          loading={loading}
        />
      </section>
    </div>
  );
}
