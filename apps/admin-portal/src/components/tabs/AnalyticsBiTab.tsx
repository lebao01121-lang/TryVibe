'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BiAnalyticsRange,
  Permission,
  canReadCostPrice,
  type BiAnalyticsSummaryDto,
  type BiPnlWaterfallResponseDto,
  type BiSeriesPointDto,
  type CatalogSkuDirectoryItemDto,
  type PlatformProductRevenueRowDto,
  type Role,
  type TryOnDemandSignalsResponse,
} from '@atelier/contracts';
import {
  AnimatedTelemetryNumber,
  LiveComboAreaBarChart,
  LiveDonutBreakdownChart,
  LiveStreamProgressBar,
  type LiveDonutSegment,
} from '@atelier/motion-kit';
import {
  adminFetch,
  downloadUtf8BomCsv,
  extractList,
  hasAdminPermission,
  normalizeAdminMediaUrl,
} from '@/lib/api-client';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import {
  DownloadIcon,
  RefreshIcon,
  SearchIcon,
  ShieldLockIcon,
} from '../AdminIcons';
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
import { SkuVisualCell } from './procurement/SkuVisualCell';
import {
  buildCatalogSkuLookupMap,
  fetchAdminCatalogSkuDirectory,
} from './procurement/procurement-utils';
import { resolveOrderChannelBadge } from './orders/order-utils';

type RevenueGranularity = 'day' | 'month' | 'year';
type RevenueChannelKey =
  | 'STOREFRONT'
  | 'SHOWROOM_POS'
  | 'O2O'
  | 'TIKTOK_SHOP'
  | 'SHOPEE_SHOP'
  | 'FACEBOOK_MESSENGER'
  | 'ZALO_OA';
type RevenueChannelFilter = 'ALL' | RevenueChannelKey;

const BI_REVENUE_PLATFORM_OPTIONS: ReadonlyArray<{
  key: RevenueChannelFilter;
  label: string;
}> = [
  { key: 'ALL', label: 'Tất cả nền tảng' },
  { key: 'STOREFRONT', label: 'Website' },
  { key: 'SHOWROOM_POS', label: 'Tại quầy POS' },
  { key: 'O2O', label: 'Giữ đồ cửa hàng' },
  { key: 'TIKTOK_SHOP', label: 'TikTok Shop' },
  { key: 'SHOPEE_SHOP', label: 'Shopee' },
  { key: 'FACEBOOK_MESSENGER', label: 'Facebook Messenger' },
  { key: 'ZALO_OA', label: 'Zalo OA' },
];

interface RevenueTimelineKpis {
  grossMerchandiseVnd: number;
  discountTotalVnd: number;
  platformFeeTotalVnd?: number;
  rmaRefundVnd: number;
  netRevenueVnd: number;
  cashCollectedVnd: number;
  shippingCollectedVnd: number;
  realizedCogsVnd: number | null;
  realizedGrossProfitVnd: number | null;
  realizedGrossMarginPct: number | null;
  validOrderCount: number;
  totalOrderCount: number;
  cancelledOrderCount: number;
  deliveredOrderCount: number;
  pendingFulfillmentCount: number;
  rmaCount: number;
}

interface RevenueTimelineSeriesPoint {
  bucketKey: string;
  label: string;
  netRevenueVnd: number;
  cashCollectedVnd: number;
  grossProfitVnd: number | null;
  cogsVnd: number | null;
  validOrderCount: number;
  cancelledOrderCount: number;
}

interface RevenueChannelBreakdownItem {
  channelKey: RevenueChannelKey | 'POS';
  label: string;
  netRevenueVnd: number;
  orderCount: number;
  cancelledCount: number;
  sharePct: number;
}

interface RevenueTimelineOrderRow {
  id: string;
  orderCode: string;
  occurredAt: string;
  orderChannel?: RevenueChannelKey | 'POS';
  channelKey?: RevenueChannelKey | 'POS';
  channelLabel: string;
  status: string;
  customerName: string;
  customerPhone: string;
  primarySkuCode: string;
  primaryProductName: string;
  primaryVariantLabel: string;
  primaryImageUrl: string | null;
  itemCount: number;
  subtotalVnd: number;
  discountVnd: number;
  platformFeeVnd?: number;
  netMerchandiseVnd: number;
  shippingFeeVnd: number;
  grandTotalVnd: number;
  cashCollectedVnd: number;
  cogsVnd: number | null;
  grossProfitVnd: number | null;
  receiptNumber: string | null;
  providerTxId: string | null;
}

interface RevenueTimelineTopProductRow {
  skuCode: string;
  productName: string;
  variantLabel: string;
  imageUrl: string | null;
  soldQty: number;
  netRevenueVnd: number;
  cogsVnd: number | null;
  grossProfitVnd: number | null;
}

interface RevenueTimelinePayload {
  granularity: RevenueGranularity;
  year: number;
  days: number;
  dateFrom: string;
  dateTo: string;
  costRedacted: boolean;
  kpis: RevenueTimelineKpis;
  series: RevenueTimelineSeriesPoint[];
  channelBreakdown: RevenueChannelBreakdownItem[];
  orders: RevenueTimelineOrderRow[];
  topProducts: RevenueTimelineTopProductRow[];
  platformProductRows?: PlatformProductRevenueRowDto[];
}

const EMPTY_TIMELINE_KPIS: RevenueTimelineKpis = {
  grossMerchandiseVnd: 0,
  discountTotalVnd: 0,
  rmaRefundVnd: 0,
  netRevenueVnd: 0,
  cashCollectedVnd: 0,
  shippingCollectedVnd: 0,
  realizedCogsVnd: null,
  realizedGrossProfitVnd: null,
  realizedGrossMarginPct: null,
  validOrderCount: 0,
  totalOrderCount: 0,
  cancelledOrderCount: 0,
  deliveredOrderCount: 0,
  pendingFulfillmentCount: 0,
  rmaCount: 0,
};

function getCurrentVietnamYear(): number {
  const formatted = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
  }).format(new Date());
  return Number(formatted) || 2026;
}

function unwrapRevenueTimelinePayload(
  raw: unknown,
): RevenueTimelinePayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const root = raw as Record<string, unknown>;
  const target =
    'kpis' in root && 'series' in root
      ? root
      : root.data && typeof root.data === 'object'
        ? (root.data as Record<string, unknown>)
        : null;
  if (!target || !Array.isArray(target.series)) return null;
  return target as unknown as RevenueTimelinePayload;
}

function formatOrderStatusVi(
  status: string | null | undefined,
  darkMode: boolean,
): { label: string; cls: string } {
  const normalized = String(status ?? '').trim().toUpperCase();
  if (normalized === 'COMPLETED' || normalized === 'DELIVERED') {
    return {
      label: normalized === 'COMPLETED' ? 'Hoàn tất' : 'Đã giao hàng',
      cls: darkMode
        ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
        : 'border-emerald-600/35 bg-emerald-500/12 text-emerald-800',
    };
  }
  if (
    normalized === 'CONFIRMED' ||
    normalized === 'PACKING' ||
    normalized === 'SHIPPED'
  ) {
    const labelMap: Record<string, string> = {
      CONFIRMED: 'Đã xác nhận',
      PACKING: 'Đang đóng gói',
      SHIPPED: 'Đang giao vận',
    };
    return {
      label: labelMap[normalized] ?? 'Đang xử lý',
      cls: darkMode
        ? 'border-blue-500/40 bg-blue-500/15 text-blue-300'
        : 'border-blue-600/35 bg-blue-500/12 text-blue-800',
    };
  }
  if (
    normalized === 'AWAITING_PAYMENT' ||
    normalized === 'PENDING_RESERVATION'
  ) {
    return {
      label:
        normalized === 'AWAITING_PAYMENT' ? 'Chờ thanh toán' : 'Chờ giữ tồn',
      cls: darkMode
        ? 'border-amber-500/40 bg-amber-500/15 text-amber-300'
        : 'border-amber-600/35 bg-amber-500/15 text-amber-800',
    };
  }
  if (
    normalized === 'CANCELLED' ||
    normalized === 'FAILED_OUT_OF_STOCK' ||
    normalized === 'LATE_PAYMENT_NEEDS_REFUND'
  ) {
    const errLabel =
      normalized === 'LATE_PAYMENT_NEEDS_REFUND'
        ? 'Thanh toán trễ'
        : normalized === 'FAILED_OUT_OF_STOCK'
          ? 'Tạm hết hàng'
          : 'Đã hủy';
    return {
      label: errLabel,
      cls: darkMode
        ? 'border-rose-500/40 bg-rose-500/15 text-rose-300'
        : 'border-rose-600/35 bg-rose-500/15 text-rose-800',
    };
  }
  return {
    label: status || 'Đang xử lý',
    cls: 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]',
  };
}

function normalizeBiRevenueChannelKey(
  raw: string | null | undefined,
): RevenueChannelKey {
  const key = (raw ?? '').trim().toUpperCase();
  if (key === 'SHOWROOM_POS' || key === 'POS') return 'SHOWROOM_POS';
  if (key === 'O2O') return 'O2O';
  if (key === 'TIKTOK_SHOP' || key === 'TIKTOK') return 'TIKTOK_SHOP';
  if (key === 'SHOPEE_SHOP' || key === 'SHOPEE') return 'SHOPEE_SHOP';
  if (
    key === 'FACEBOOK_MESSENGER' ||
    key === 'FACEBOOK' ||
    key === 'FB_MESSENGER'
  ) {
    return 'FACEBOOK_MESSENGER';
  }
  if (key === 'ZALO_OA' || key === 'ZALO') return 'ZALO_OA';
  return 'STOREFRONT';
}

function resolveChannelFilterMatch(
  row: RevenueTimelineOrderRow,
  filter: RevenueChannelFilter,
): boolean {
  if (filter === 'ALL') return true;
  const rawChannel = row.orderChannel ?? row.channelKey;
  if (rawChannel) {
    return normalizeBiRevenueChannelKey(rawChannel) === filter;
  }
  const label = (row.channelLabel || '').toUpperCase();
  if (filter === 'SHOWROOM_POS') {
    return label.includes('POS') || label.includes('TẠI QUẦY');
  }
  if (filter === 'O2O') {
    return label.includes('O2O') || label.includes('GIỮ ĐỒ');
  }
  if (filter === 'TIKTOK_SHOP') return label.includes('TIKTOK');
  if (filter === 'SHOPEE_SHOP') return label.includes('SHOPEE');
  if (filter === 'FACEBOOK_MESSENGER') {
    return label.includes('FACEBOOK') || label.includes('MESSENGER');
  }
  if (filter === 'ZALO_OA') return label.includes('ZALO');
  return (
    !label.includes('POS') &&
    !label.includes('TẠI QUẦY') &&
    !label.includes('O2O') &&
    !label.includes('GIỮ ĐỒ') &&
    !label.includes('TIKTOK') &&
    !label.includes('SHOPEE') &&
    !label.includes('FACEBOOK') &&
    !label.includes('ZALO')
  );
}

function formatChannelLabelVi(
  channelKey: string,
  fallbackLabel?: string,
): string {
  const key = normalizeBiRevenueChannelKey(channelKey);
  if (key === 'STOREFRONT') return 'Website';
  if (key === 'SHOWROOM_POS') return 'Tại quầy POS';
  if (key === 'O2O') return 'Giữ đồ cửa hàng';
  if (key === 'TIKTOK_SHOP') return 'TikTok Shop';
  if (key === 'SHOPEE_SHOP') return 'Shopee';
  if (key === 'FACEBOOK_MESSENGER') return 'Facebook Messenger';
  if (key === 'ZALO_OA') return 'Zalo OA';
  return fallbackLabel || 'Website';
}

function formatRmaReasonVi(code: string | null | undefined): string {
  const normalized = String(code ?? '').trim().toUpperCase();
  if (!normalized) return '—';
  const map: Record<string, string> = {
    SIZE_TOO_SMALL: 'Chật cỡ',
    SIZE_TOO_LARGE: 'Rộng cỡ',
    SIZE_EXCHANGE: 'Đổi cỡ',
    DEFECTIVE: 'Lỗi đường may / vải',
    COLOR_MISMATCH: 'Khác tông màu',
    WRONG_ITEM: 'Giao nhầm mẫu',
    CHANGED_MIND: 'Đổi nhu cầu',
  };
  return map[normalized] ?? code!;
}

function formatSignalPriorityVi(priority: string | null | undefined): string {
  const normalized = String(priority ?? '').trim().toUpperCase();
  if (normalized === 'CRITICAL') return 'Khẩn cấp';
  if (normalized === 'HIGH') return 'Ưu tiên cao';
  if (normalized === 'MEDIUM') return 'Trung bình';
  if (normalized === 'LOW') return 'Theo dõi';
  return priority || 'Trung bình';
}

export interface AnalyticsBiTabProps {
  roles: readonly Role[];
  darkMode?: boolean;
  onOpenCopilotWithPrompt?: (prompt: string) => void;
}

type AnalyticsSubView = 'revenue_timeline' | 'bi_9b' | 'reconciliation';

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

const CHANNEL_DONUT_COLORS: Record<string, string> = {
  STOREFRONT: '#10B981',
  SHOWROOM_POS: '#3B82F6',
  POS: '#3B82F6',
  O2O: '#F59E0B',
  TIKTOK_SHOP: '#D946EF',
  SHOPEE_SHOP: '#F97316',
  FACEBOOK_MESSENGER: '#2563EB',
  ZALO_OA: '#0EA5E9',
};

interface BiCategorySlugOption {
  slug: string;
  label: string;
}

interface BiProductFilterOption {
  productId: string;
  label: string;
}

export function AnalyticsBiTab({
  roles,
  darkMode = false,
  onOpenCopilotWithPrompt,
}: AnalyticsBiTabProps) {
  const currentVnYear = useMemo(() => getCurrentVietnamYear(), []);
  const [subView, setSubView] = useState<AnalyticsSubView>('revenue_timeline');

  // Primary Day / Month / Year Revenue Center state
  const [granularity, setGranularity] = useState<RevenueGranularity>('day');
  const [daysWindow, setDaysWindow] = useState<7 | 14 | 30 | 90>(14);
  const [selectedYear, setSelectedYear] = useState<number>(currentVnYear);
  const [channelFilter, setChannelFilter] =
    useState<RevenueChannelFilter>('ALL');
  const [selectedCategorySlug, setSelectedCategorySlug] = useState<string>('');
  const [selectedProductId, setSelectedProductId] = useState<string>('');
  const [productSearchInput, setProductSearchInput] = useState<string>('');
  const [debouncedProductQuery, setDebouncedProductQuery] =
    useState<string>('');
  const [rawCategorySlugOptions, setRawCategorySlugOptions] = useState<
    BiCategorySlugOption[]
  >([]);
  const [orderSearch, setOrderSearch] = useState('');
  const [timelineData, setTimelineData] =
    useState<RevenueTimelinePayload | null>(null);
  const [timelineLoading, setTimelineLoading] = useState(true);
  const [timelineError, setTimelineError] = useState<string | null>(null);

  // Stage 9B Deep P&L & Inventory Aging state
  const [filters, setFilters] = useState<BiFilterState>(DEFAULT_BI_FILTER_STATE);
  const [biRefreshNonce, setBiRefreshNonce] = useState(0);
  const [biData, setBiData] = useState<BiAnalyticsSummaryDto | null>(null);
  const [pnlData, setPnlData] = useState<BiPnlWaterfallResponseDto | null>(null);
  const [tryOnSignals, setTryOnSignals] =
    useState<TryOnDemandSignalsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Dimension dropdown filter options & real DB SKU photo directory
  const [rawCategoryOptions, setRawCategoryOptions] = useState<BiFilterOption[]>(
    [],
  );
  const [rawSeasonOptions, setRawSeasonOptions] = useState<BiFilterOption[]>([]);
  const [rawSupplierOptions, setRawSupplierOptions] = useState<BiFilterOption[]>(
    [],
  );
  const [catalogSkus, setCatalogSkus] = useState<CatalogSkuDirectoryItemDto[]>(
    [],
  );

  const callerCanReadCost = canReadCostPrice(roles);
  const canReadSuppliers = hasAdminPermission(roles, Permission.INVENTORY_PO_READ);
  const canReadCatalog = hasAdminPermission(roles, Permission.CATALOG_PRODUCT_READ);
  const canReadTryOnSignals =
    hasAdminPermission(roles, Permission.TRYON_SIGNALS_READ) ||
    hasAdminPermission(roles, Permission.INVENTORY_STOCK_READ);

  // Enrich SKU lookup map with real product photos returned directly on order/topProduct rows
  const skuLookupMap = useMemo(() => {
    const extraSkus: CatalogSkuDirectoryItemDto[] = [];
    const seen = new Set(catalogSkus.map((s) => s.skuCode.toUpperCase()));
    const pushExtra = (
      skuCode: string | null | undefined,
      productName: string | null | undefined,
      variantLabel: string | null | undefined,
      rawImageUrl: string | null | undefined,
      priceVnd: number,
    ) => {
      const code = (skuCode || '').trim();
      if (!code || seen.has(code.toUpperCase())) return;
      seen.add(code.toUpperCase());
      const parts = (variantLabel || '')
        .split(/[·/]/)
        .map((p) => p.trim())
        .filter(Boolean);
      extraSkus.push({
        skuId: code,
        skuCode: code,
        productId: code,
        productName: (productName || code).replace(/\s+YaMe$/i, ''),
        colorName: (parts[0] || '').replace(/\s+YaMe$/i, ''),
        sizeCode: parts[1] || '',
        thumbnailUrl: normalizeAdminMediaUrl(rawImageUrl) || null,
        retailPriceVnd: priceVnd,
      });
    };
    for (const ord of timelineData?.orders ?? []) {
      pushExtra(
        ord.primarySkuCode,
        ord.primaryProductName,
        ord.primaryVariantLabel,
        ord.primaryImageUrl,
        ord.netMerchandiseVnd,
      );
    }
    for (const prod of timelineData?.topProducts ?? []) {
      pushExtra(
        prod.skuCode,
        prod.productName,
        prod.variantLabel,
        prod.imageUrl,
        prod.netRevenueVnd,
      );
    }
    for (const row of timelineData?.platformProductRows ?? []) {
      pushExtra(
        row.skuCode,
        row.productName,
        row.categoryName ?? '',
        row.imageUrl,
        row.grossMerchandiseVnd,
      );
    }
    return buildCatalogSkuLookupMap([...catalogSkus, ...extraSkus]);
  }, [catalogSkus, timelineData]);

  useEffect(() => {
    const trimmed = productSearchInput.trim();
    const timer = window.setTimeout(() => {
      setDebouncedProductQuery(trimmed);
    }, 240);
    return () => window.clearTimeout(timer);
  }, [productSearchInput]);

  // Hydrate filter dropdowns & real DB SKU photo directory once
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
      canReadCatalog
        ? fetchAdminCatalogSkuDirectory()
        : Promise.resolve([] as CatalogSkuDirectoryItemDto[]),
    ]).then(([catRes, seasonRes, supRes, skuRows]) => {
      if (cancelled) return;
      if (catRes?.ok) {
        setRawCategoryOptions(
          extractFilterOptions(catRes.data, ['items', 'categories', 'list']),
        );
        const rawCatRows = extractList<Record<string, unknown>>(catRes.data, [
          'items',
          'categories',
          'list',
        ]);
        const slugSeen = new Set<string>();
        const slugOpts: BiCategorySlugOption[] = [];
        for (const row of rawCatRows) {
          const slug = String(
            row.slug ?? row.categorySlug ?? row.id ?? '',
          ).trim();
          const label = String(row.name ?? row.title ?? slug).trim();
          if (!slug || !label || slugSeen.has(slug.toLowerCase())) continue;
          slugSeen.add(slug.toLowerCase());
          slugOpts.push({ slug, label });
        }
        setRawCategorySlugOptions(slugOpts);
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
      if (Array.isArray(skuRows) && skuRows.length > 0) {
        setCatalogSkus(skuRows);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [canReadCatalog, canReadSuppliers]);

  // Load real-data Day / Month / Year Revenue Timeline from BFF (:4000)
  const loadRevenueTimeline = useCallback(
    async (
      nextGranularity: RevenueGranularity,
      nextYear: number,
      nextDays: number,
      crossFilters?: {
        orderChannel?: RevenueChannelFilter;
        categorySlug?: string;
        productId?: string;
        q?: string;
      },
      notify = false,
    ) => {
      setTimelineLoading(true);
      setTimelineError(null);
      const qs = new URLSearchParams({
        granularity: nextGranularity,
        year: String(nextYear),
        days: String(nextDays),
      });
      if (crossFilters?.orderChannel && crossFilters.orderChannel !== 'ALL') {
        qs.set('orderChannel', crossFilters.orderChannel);
      }
      if (crossFilters?.categorySlug?.trim()) {
        qs.set('categorySlug', crossFilters.categorySlug.trim());
      }
      if (crossFilters?.productId?.trim()) {
        qs.set('productId', crossFilters.productId.trim());
      }
      if (crossFilters?.q?.trim()) {
        qs.set('q', crossFilters.q.trim());
      }
      const res = await adminFetch<unknown>(
        `/api/v1/admin/reports/revenue-timeline?${qs.toString()}`,
        { timeoutMs: 15_000 },
      );
      const parsed = res.ok ? unwrapRevenueTimelinePayload(res.data) : null;
      if (parsed) {
        setTimelineData(parsed);
        if (notify) {
          emitPortalToast({
            kind: 'success',
            title: 'ĐÃ CẬP NHẬT DOANH THU THỰC TẾ',
            message: `Đã đồng bộ sổ cái doanh thu (${
              nextGranularity === 'day'
                ? `${nextDays} ngày gần nhất`
                : nextGranularity === 'month'
                  ? `12 tháng năm ${nextYear}`
                  : `giai đoạn 3 năm đến ${nextYear}`
            }).`,
          });
        }
      } else {
        setTimelineError(
          res.error?.message ||
            'Chưa thể tải dữ liệu doanh thu theo Ngày · Tháng · Năm từ máy chủ.',
        );
      }
      setTimelineLoading(false);
    },
    [],
  );

  useEffect(() => {
    void loadRevenueTimeline(
      granularity,
      selectedYear,
      daysWindow,
      {
        orderChannel: channelFilter,
        categorySlug: selectedCategorySlug,
        productId: selectedProductId,
        q: debouncedProductQuery,
      },
      false,
    );
  }, [
    loadRevenueTimeline,
    granularity,
    selectedYear,
    daysWindow,
    channelFilter,
    selectedCategorySlug,
    selectedProductId,
    debouncedProductQuery,
    biRefreshNonce,
  ]);

  const loadAnalytics = useCallback(
    async (activeFilters: BiFilterState, notify = false) => {
      setLoading(true);
      setErrorMessage(null);

      const biParams = new URLSearchParams({ range: activeFilters.range });
      if (activeFilters.dateFrom) biParams.set('dateFrom', activeFilters.dateFrom);
      if (activeFilters.dateTo) biParams.set('dateTo', activeFilters.dateTo);
      if (activeFilters.categoryId) {
        biParams.set('categoryId', activeFilters.categoryId);
      }
      if (activeFilters.orderChannel) {
        biParams.set('orderChannel', activeFilters.orderChannel);
      }

      const [pnlRes, biRes, tryOnRes] = await Promise.all([
        fetchCanonicalBiPnlWaterfall(roles, activeFilters, 15_000),
        adminFetch<BiAnalyticsSummaryDto>(
          `/api/v1/admin/analytics/bi?${biParams.toString()}`,
          { timeoutMs: 15_000 },
        ),
        canReadTryOnSignals
          ? adminFetch<TryOnDemandSignalsResponse>(
              '/bff/v1/admin/tryon/demand-signals',
              { timeoutMs: 10_000 },
            )
          : Promise.resolve(null),
      ]);

      if (pnlRes.ok && pnlRes.data) {
        setPnlData(pnlRes.data);
      }
      if (biRes.ok && biRes.data) {
        setBiData(biRes.data);
      }
      if (tryOnRes?.ok && tryOnRes.data && Array.isArray(tryOnRes.data.signals)) {
        setTryOnSignals(tryOnRes.data);
      }

      if ((pnlRes.ok && pnlRes.data) || (biRes.ok && biRes.data)) {
        if (notify) {
          emitPortalToast({
            kind: 'success',
            title: 'ĐÃ CẬP NHẬT BÁO CÁO KINH DOANH',
            message: `Đã đồng bộ thác lợi nhuận 4 tầng & chỉ số tồn kho (${activeFilters.range}).`,
          });
        }
      } else {
        setErrorMessage(
          pnlRes.errorMessage ||
            biRes.error?.message ||
            'Chưa thể tải dữ liệu báo cáo kinh doanh và đối soát lãi lỗ.',
        );
      }
      setLoading(false);
    },
    [roles, canReadTryOnSignals],
  );

  useEffect(() => {
    if (subView !== 'revenue_timeline') {
      void loadAnalytics(filters, false);
    }
  }, [subView, loadAnalytics, filters, biRefreshNonce]);

  const handleBiRefreshed = useCallback(() => {
    setBiRefreshNonce((prev) => prev + 1);
  }, []);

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

  const isTimelineCostRedacted = useMemo(
    () => !callerCanReadCost || Boolean(timelineData?.costRedacted),
    [callerCanReadCost, timelineData?.costRedacted],
  );

  const timelineKpis = timelineData?.kpis ?? EMPTY_TIMELINE_KPIS;
  const timelineSeries = useMemo(
    () => timelineData?.series ?? [],
    [timelineData],
  );
  const timelineComboDivisor = useMemo(() => {
    const maxVnd = timelineSeries.reduce(
      (max, pt) =>
        Math.max(
          max,
          Math.abs(pt.netRevenueVnd || 0),
          Math.abs(pt.cashCollectedVnd || 0),
          Math.abs(pt.grossProfitVnd || 0),
        ),
      0,
    );
    if (maxVnd >= 10_000_000_000) return 1_000_000_000;
    if (maxVnd >= 10_000_000) return 1_000_000;
    return 1_000;
  }, [timelineSeries]);

  const timelineDonut = useMemo<{
    segments: LiveDonutSegment[];
    total: number;
    unit: string;
  }>(() => {
    const raw = timelineData?.channelBreakdown ?? [];
    const rawTotal = raw.reduce(
      (sum, ch) => sum + Math.max(0, ch.netRevenueVnd || 0),
      0,
    );
    const divisor =
      rawTotal >= 10_000_000_000
        ? 1_000_000_000
        : rawTotal >= 10_000_000
          ? 1_000_000
          : 1_000;
    const unit =
      divisor === 1_000_000_000
        ? 'tỷ ₫'
        : divisor === 1_000_000
          ? 'triệu ₫'
          : 'nghìn ₫';
    const segments = raw.map((ch) => {
      const normalizedKey = normalizeBiRevenueChannelKey(ch.channelKey);
      return {
        id: normalizedKey,
        label: formatChannelLabelVi(normalizedKey, ch.label),
        value: Math.round(Math.max(0, ch.netRevenueVnd || 0) / divisor),
        sharePct: ch.sharePct,
        color: CHANNEL_DONUT_COLORS[normalizedKey] || '#10B981',
        unitLabel: unit,
      };
    });
    return {
      segments,
      total: Math.round(rawTotal / divisor),
      unit,
    };
  }, [timelineData]);

  const filteredTimelineOrders = useMemo(() => {
    const list = timelineData?.orders ?? [];
    const q = orderSearch.trim().toLowerCase();
    return list.filter((ord) => {
      if (!resolveChannelFilterMatch(ord, channelFilter)) return false;
      if (!q) return true;
      const haystack = [
        ord.orderCode,
        ord.customerName,
        ord.customerPhone,
        ord.primarySkuCode,
        ord.primaryProductName,
        ord.receiptNumber ?? '',
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [timelineData, channelFilter, orderSearch]);

  const timelineCategoryOptions = useMemo<BiCategorySlugOption[]>(() => {
    const map = new Map<string, BiCategorySlugOption>();
    for (const opt of rawCategorySlugOptions) {
      map.set(opt.slug.toLowerCase(), opt);
    }
    for (const row of timelineData?.platformProductRows ?? []) {
      const slug = (row.categorySlug ?? '').trim();
      if (!slug || map.has(slug.toLowerCase())) continue;
      map.set(slug.toLowerCase(), {
        slug,
        label: (row.categoryName || slug).trim(),
      });
    }
    return Array.from(map.values()).sort((a, b) =>
      a.label.localeCompare(b.label, 'vi'),
    );
  }, [rawCategorySlugOptions, timelineData?.platformProductRows]);

  const timelineProductOptions = useMemo<BiProductFilterOption[]>(() => {
    const map = new Map<string, BiProductFilterOption>();
    for (const sku of catalogSkus) {
      const pid = (sku.productId ?? '').trim();
      const name = (sku.productName ?? '').trim();
      if (!pid || !name || map.has(pid)) continue;
      map.set(pid, { productId: pid, label: name });
    }
    for (const row of timelineData?.platformProductRows ?? []) {
      const pid = (row.productId ?? '').trim();
      const name = (row.productName ?? '').trim();
      if (!pid || !name || map.has(pid)) continue;
      map.set(pid, { productId: pid, label: name });
    }
    return Array.from(map.values()).sort((a, b) =>
      a.label.localeCompare(b.label, 'vi'),
    );
  }, [catalogSkus, timelineData?.platformProductRows]);

  const timelineResetDeps = [
    granularity,
    daysWindow,
    selectedYear,
    channelFilter,
    selectedCategorySlug,
    selectedProductId,
    productSearchInput,
    debouncedProductQuery,
    orderSearch,
  ] as const;

  const timelineOrdersPag = usePagination(filteredTimelineOrders, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: timelineResetDeps,
  });

  const platformProductRows = useMemo<PlatformProductRevenueRowDto[]>(() => {
    const rows = timelineData?.platformProductRows ?? [];
    const localQ = productSearchInput.trim().toLowerCase();
    return rows.filter((row) => {
      if (
        channelFilter !== 'ALL' &&
        normalizeBiRevenueChannelKey(row.orderChannel) !== channelFilter
      ) {
        return false;
      }
      if (
        selectedCategorySlug &&
        (row.categorySlug ?? '').trim().toLowerCase() !==
          selectedCategorySlug.trim().toLowerCase()
      ) {
        return false;
      }
      if (
        selectedProductId &&
        (row.productId ?? '').trim().toLowerCase() !==
          selectedProductId.trim().toLowerCase()
      ) {
        return false;
      }
      if (localQ) {
        const hay = [
          row.productName,
          row.skuCode,
          row.categoryName ?? '',
          row.categorySlug ?? '',
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(localQ)) return false;
      }
      return true;
    });
  }, [
    timelineData?.platformProductRows,
    channelFilter,
    selectedCategorySlug,
    selectedProductId,
    productSearchInput,
  ]);

  const platformProductPag = usePagination(platformProductRows, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: timelineResetDeps,
  });

  const timelineTopProducts = useMemo(
    () => timelineData?.topProducts ?? [],
    [timelineData],
  );
  const timelineTopProductsPag = usePagination(timelineTopProducts, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: timelineResetDeps,
  });

  const hasActiveTimelineCrossFilter =
    channelFilter !== 'ALL' ||
    Boolean(selectedCategorySlug) ||
    Boolean(selectedProductId) ||
    productSearchInput.trim().length > 0;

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
  const tryOnSignalItems = useMemo(
    () => tryOnSignals?.signals ?? [],
    [tryOnSignals],
  );
  const tryOnSignalsPag = usePagination(tryOnSignalItems, {
    defaultPageSize: 10,
    resetDeps: filterResetDeps,
  });

  const dateStamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');

  const handleExportTimelineCsv = () => {
    const headers = isTimelineCostRedacted
      ? [
          'Kỳ báo cáo',
          'Nhãn hiển thị',
          'Doanh thu hàng thuần (VND)',
          'Thực thu thanh toán (VND)',
          'Số đơn hợp lệ',
          'Số đơn đã hủy',
        ]
      : [
          'Kỳ báo cáo',
          'Nhãn hiển thị',
          'Doanh thu hàng thuần (VND)',
          'Thực thu thanh toán (VND)',
          'Giá vốn đã xuất (VND)',
          'Lãi gộp đã chốt (VND)',
          'Số đơn hợp lệ',
          'Số đơn đã hủy',
        ];
    const rows = timelineSeries.map((pt) =>
      isTimelineCostRedacted
        ? [
            pt.bucketKey,
            pt.label,
            pt.netRevenueVnd,
            pt.cashCollectedVnd,
            pt.validOrderCount,
            pt.cancelledOrderCount,
          ]
        : [
            pt.bucketKey,
            pt.label,
            pt.netRevenueVnd,
            pt.cashCollectedVnd,
            pt.cogsVnd ?? '',
            pt.grossProfitVnd ?? '',
            pt.validOrderCount,
            pt.cancelledOrderCount,
          ],
    );
    downloadUtf8BomCsv(
      `tryvibe-doanh-thu-${granularity}-${selectedYear}-${dateStamp}.csv`,
      headers,
      rows,
    );
    emitPortalToast({
      kind: 'success',
      title: 'ĐÃ XUẤT BÁO CÁO DOANH THU (CSV)',
      message: `Đã tải ${rows.length} dòng doanh thu theo ${
        granularity === 'day'
          ? 'Ngày'
          : granularity === 'month'
            ? 'Tháng'
            : 'Năm'
      } chuẩn tiếng Việt.`,
    });
  };

  const handleExportSeriesCsv = () => {
    if (!biData && !pnlData) return;
    const headers = isCostRedacted
      ? [
          'Ngày',
          'Doanh thu thuần (VND)',
          'Hoàn tiền (VND)',
          'Số đơn hàng',
          'Số phiếu đổi trả',
        ]
      : [
          'Ngày',
          'Doanh thu thuần (VND)',
          'Giá vốn thực xuất (VND)',
          'Lợi nhuận gộp (VND)',
          'Tỷ suất lãi gộp (%)',
          'Hoàn tiền (VND)',
          'Số đơn hàng',
          'Số phiếu đổi trả',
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
      title: 'ĐÃ XUẤT BÁO CÁO DOANH THU',
      message: isCostRedacted
        ? `Đã xuất ${rows.length} dòng doanh thu chuẩn tiếng Việt (đã tự động ẩn cột giá vốn theo phân quyền).`
        : `Đã xuất ${rows.length} dòng báo cáo doanh thu, giá vốn và biên lợi nhuận chuẩn tiếng Việt.`,
    });
  };

  const handleExportTopSkusCsv = () => {
    if (!biData && !pnlData) return;
    const headers = isCostRedacted
      ? ['Mã SKU', 'Tên sản phẩm', 'Số lượng bán', 'Doanh thu thuần (VND)']
      : [
          'Mã SKU',
          'Tên sản phẩm',
          'Số lượng bán',
          'Doanh thu thuần (VND)',
          'Giá vốn thực xuất (VND)',
          'Lợi nhuận gộp (VND)',
          'Tỷ suất lãi gộp (%)',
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
      title: 'ĐÃ XUẤT SẢN PHẨM BÁN CHẠY (CSV)',
      message: `Đã tải ${rows.length} dòng sản phẩm bán chạy chuẩn tiếng Việt.`,
    });
  };

  // Theme classes (100% Modern Retail Ops tokens)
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
  const rowHoverCls = darkMode
    ? 'hover:bg-[#272930]'
    : 'hover:bg-[var(--adm-surface-subtle)]';
  const paginationCls = darkMode
    ? '!border-[var(--adm-border)] !bg-[#202227] [&_p]:!text-[#A1A1AA] [&_p_span]:!text-[#F4F4F5]'
    : '';
  const activePillCls = darkMode
    ? 'bg-white text-[#111111]'
    : 'bg-[var(--adm-text)] text-[var(--adm-surface)]';

  return (
    <div data-testid="analytics-bi-tab" className="space-y-4">
      {/* Compact ~56px Header + Sub-View Switcher + Day/Month/Year Sliding Granularity Pills */}
      <header
        className={`flex min-h-[56px] flex-wrap items-center justify-between gap-3 rounded-2xl border px-5 py-2.5 ${cardCls}`}
      >
        <div className="flex flex-wrap items-center gap-2.5">
          <h2 className="text-base font-semibold tracking-tight">
            Doanh thu &amp; Lợi nhuận (Ngày · Tháng · Năm)
          </h2>

          <div
            role="tablist"
            aria-label="Chế độ xem báo cáo doanh thu"
            className="inline-flex flex-wrap rounded-full border border-[var(--adm-border-strong)] p-0.5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={subView === 'revenue_timeline'}
              data-testid="bi-subview-timeline"
              onClick={() => setSubView('revenue_timeline')}
              className={`rounded-full px-3 py-1 text-xs font-semibold transition-colors ${
                subView === 'revenue_timeline' ? activePillCls : mutedCls
              }`}
            >
              1. Doanh thu Ngày · Tháng · Năm
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subView === 'bi_9b'}
              data-testid="bi-subview-overview"
              onClick={() => setSubView('bi_9b')}
              className={`rounded-full px-3 py-1 text-xs font-semibold transition-colors ${
                subView === 'bi_9b' ? activePillCls : mutedCls
              }`}
            >
              2. Phân tích Lãi lỗ &amp; Tuổi kho
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subView === 'reconciliation'}
              data-testid="bi-subview-reconciliation"
              onClick={() => setSubView('reconciliation')}
              className={`rounded-full px-3 py-1 text-xs font-semibold transition-colors ${
                subView === 'reconciliation' ? activePillCls : mutedCls
              }`}
            >
              3. Đối soát Sổ kho
            </button>
          </div>
        </div>

        {subView === 'revenue_timeline' ? (
          <div className="flex flex-wrap items-center gap-2">
            {/* Sliding Granularity Pills: Theo Ngày | Theo Tháng (T01–T12) | Theo Năm */}
            <div
              data-testid="revenue-granularity-switcher"
              className="inline-flex rounded-full border border-[var(--adm-border-strong)] p-0.5"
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
                  data-testid={`rev-granularity-${key}`}
                  onClick={() => setGranularity(key)}
                  className={`whitespace-nowrap rounded-full px-3 py-1 text-xs font-semibold transition-colors ${
                    granularity === key ? activePillCls : mutedCls
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {granularity === 'day' ? (
              <div className="inline-flex rounded-full border border-[var(--adm-border-strong)] p-0.5">
                {([7, 14, 30, 90] as const).map((d) => (
                  <button
                    key={d}
                    type="button"
                    data-testid={`rev-days-${d}`}
                    onClick={() => setDaysWindow(d)}
                    className={`whitespace-nowrap rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors ${
                      daysWindow === d ? activePillCls : mutedCls
                    }`}
                  >
                    {d} ngày
                  </button>
                ))}
              </div>
            ) : (
              <select
                aria-label="Chọn năm báo cáo doanh thu"
                data-testid="rev-year-select"
                value={selectedYear}
                onChange={(e) => setSelectedYear(Number(e.target.value))}
                className={`rounded-xl border border-[var(--adm-border-strong)] px-2.5 py-1 font-mono text-xs outline-none ${subCardCls}`}
              >
                {[currentVnYear, currentVnYear - 1, currentVnYear - 2].map(
                  (yr) => (
                    <option key={yr} value={yr}>
                      Năm {yr}
                    </option>
                  ),
                )}
              </select>
            )}

            <button
              type="button"
              data-testid="btn-export-bi-csv"
              disabled={timelineSeries.length === 0}
              onClick={handleExportTimelineCsv}
              className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-xl px-3.5 py-1.5 text-xs font-semibold disabled:opacity-45 ${activePillCls}`}
            >
              <DownloadIcon size={13} />
              Xuất doanh thu CSV
            </button>

            <button
              type="button"
              disabled={timelineLoading}
              onClick={() =>
                void loadRevenueTimeline(
                  granularity,
                  selectedYear,
                  daysWindow,
                  {
                    orderChannel: channelFilter,
                    categorySlug: selectedCategorySlug,
                    productId: selectedProductId,
                    q: productSearchInput.trim(),
                  },
                  true,
                )
              }
              className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-xl border border-[var(--adm-border-strong)] px-3 py-1.5 text-xs font-medium hover:bg-[var(--adm-surface-subtle)] disabled:opacity-50"
            >
              <RefreshIcon size={13} />
              <span>{timelineLoading ? 'Đang tải...' : 'Làm mới'}</span>
            </button>
          </div>
        ) : subView === 'bi_9b' ? (
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-full border border-[var(--adm-border-strong)] p-0.5">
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
                    className={`rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                      active ? activePillCls : mutedCls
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
              className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-semibold disabled:opacity-45 ${activePillCls}`}
            >
              <DownloadIcon size={13} />
              Xuất doanh thu CSV
            </button>

            <button
              type="button"
              disabled={!biData && !pnlData}
              onClick={handleExportTopSkusCsv}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--adm-border-strong)] px-3 py-1.5 text-xs font-medium hover:bg-[var(--adm-surface-subtle)] disabled:opacity-45"
            >
              <DownloadIcon size={13} />
              Xuất sản phẩm bán chạy
            </button>

            <button
              type="button"
              disabled={loading}
              onClick={() => void loadAnalytics(filters, true)}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--adm-border-strong)] px-3 py-1.5 text-xs disabled:opacity-50"
            >
              <RefreshIcon size={13} />
              <span>{loading ? 'Đang tải...' : 'Làm mới'}</span>
            </button>
          </div>
        ) : null}
      </header>

      {subView === 'revenue_timeline' ? (
        <>
          {/* Simultaneous Cross-Filter Bar: [Nền tảng bán] × [Sản phẩm / Danh mục] × [Khoảng thời gian] */}
          <section
            data-testid="bi-omnichannel-cross-filter-bar"
            className={`rounded-2xl border p-4 ${cardCls}`}
          >
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-12">
              <label className="block xl:col-span-3">
                <span className={`block text-[11px] font-semibold ${mutedCls}`}>
                  Nền tảng bán
                </span>
                <select
                  data-testid="bi-filter-platform-select"
                  aria-label="Lọc báo cáo doanh thu theo nền tảng bán"
                  value={channelFilter}
                  onChange={(e) =>
                    setChannelFilter(e.target.value as RevenueChannelFilter)
                  }
                  className={`mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] px-3 py-1.5 text-xs outline-none ${subCardCls}`}
                >
                  {BI_REVENUE_PLATFORM_OPTIONS.map((opt) => (
                    <option key={opt.key} value={opt.key}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="block xl:col-span-2">
                <span className={`block text-[11px] font-semibold ${mutedCls}`}>
                  Danh mục sản phẩm
                </span>
                <select
                  data-testid="bi-filter-category-select"
                  aria-label="Lọc báo cáo doanh thu theo danh mục sản phẩm"
                  value={selectedCategorySlug}
                  onChange={(e) => setSelectedCategorySlug(e.target.value)}
                  className={`mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] px-3 py-1.5 text-xs outline-none ${subCardCls}`}
                >
                  <option value="">Tất cả danh mục</option>
                  {timelineCategoryOptions.map((cat) => (
                    <option key={cat.slug} value={cat.slug}>
                      {cat.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="block xl:col-span-3">
                <span className={`block text-[11px] font-semibold ${mutedCls}`}>
                  Sản phẩm cụ thể
                </span>
                <select
                  data-testid="bi-filter-product-select"
                  aria-label="Lọc báo cáo doanh thu theo sản phẩm cụ thể"
                  value={selectedProductId}
                  onChange={(e) => setSelectedProductId(e.target.value)}
                  className={`mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] px-3 py-1.5 text-xs outline-none ${subCardCls}`}
                >
                  <option value="">Tất cả sản phẩm</option>
                  {timelineProductOptions.map((prod) => (
                    <option key={prod.productId} value={prod.productId}>
                      {prod.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="block xl:col-span-4">
                <span className={`block text-[11px] font-semibold ${mutedCls}`}>
                  Tìm nhanh tên sản phẩm / mã SKU
                </span>
                <div className="relative mt-1">
                  <SearchIcon
                    size={13}
                    className={`pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 ${mutedCls}`}
                  />
                  <input
                    type="search"
                    data-testid="bi-filter-product-search-input"
                    value={productSearchInput}
                    onChange={(e) => setProductSearchInput(e.target.value)}
                    placeholder="Nhập tên sản phẩm hoặc mã SKU..."
                    aria-label="Tìm nhanh tên sản phẩm hoặc mã SKU trong báo cáo doanh thu"
                    className={`w-full rounded-xl border border-[var(--adm-border-strong)] py-1.5 pr-3 pl-8 text-xs outline-none ${subCardCls}`}
                  />
                </div>
              </label>
            </div>

            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--adm-border)] pt-2.5 text-xs">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className={`mr-1 text-[11px] font-semibold ${mutedCls}`}>
                  Khoảng thời gian nhanh:
                </span>
                {(
                  [
                    { label: '7 ngày', gran: 'day' as const, days: 7 as const },
                    {
                      label: '30 ngày',
                      gran: 'day' as const,
                      days: 30 as const,
                    },
                    {
                      label: '90 ngày',
                      gran: 'day' as const,
                      days: 90 as const,
                    },
                  ] as const
                ).map((preset) => {
                  const active =
                    granularity === preset.gran && daysWindow === preset.days;
                  return (
                    <button
                      key={preset.label}
                      type="button"
                      data-testid={`bi-quick-range-${preset.days}d`}
                      onClick={() => {
                        setGranularity('day');
                        setDaysWindow(preset.days);
                      }}
                      className={`whitespace-nowrap rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
                        active ? activePillCls : mutedCls
                      }`}
                    >
                      {preset.label}
                    </button>
                  );
                })}
                <button
                  type="button"
                  data-testid="bi-quick-range-this-year"
                  onClick={() => {
                    setGranularity('month');
                    setSelectedYear(currentVnYear);
                  }}
                  className={`whitespace-nowrap rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
                    granularity === 'month' && selectedYear === currentVnYear
                      ? activePillCls
                      : mutedCls
                  }`}
                >
                  Năm nay ({currentVnYear})
                </button>
              </div>

              {hasActiveTimelineCrossFilter ? (
                <button
                  type="button"
                  data-testid="bi-reset-cross-filters-btn"
                  onClick={() => {
                    setChannelFilter('ALL');
                    setSelectedCategorySlug('');
                    setSelectedProductId('');
                    setProductSearchInput('');
                    setDebouncedProductQuery('');
                  }}
                  className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] px-3 py-1 text-[11px] font-semibold hover:bg-[var(--adm-surface-subtle)]"
                >
                  Đặt lại bộ lọc
                </button>
              ) : null}
            </div>
          </section>

          {timelineError ? (
            <div
              role="alert"
              className="rounded-2xl border border-rose-500/35 bg-rose-500/15 px-4 py-2.5 text-xs text-rose-700 dark:text-rose-200"
            >
              {timelineError}
            </div>
          ) : null}

          {/* 4 Crisp Single-Line Executive KPI Cards */}
          <section
            data-testid="revenue-timeline-kpis"
            className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 xl:grid-cols-4"
          >
            <div className={`rounded-2xl border p-4 ${cardCls}`}>
              <div className="flex items-center justify-between gap-2">
                <p className={`truncate text-xs font-medium ${mutedCls}`}>
                  Doanh thu hàng thuần
                </p>
                <span className="shrink-0 whitespace-nowrap rounded-full bg-emerald-500/12 px-2 py-0.5 font-mono text-[10.5px] font-semibold text-emerald-700 tabular-nums dark:text-emerald-300">
                  {timelineKpis.validOrderCount} đơn hợp lệ
                </span>
              </div>
              <p className="adm-tabular mt-1.5 font-mono text-2xl font-bold tabular-nums">
                <AnimatedTelemetryNumber
                  value={timelineKpis.netRevenueVnd}
                  format="vnd"
                />
              </p>
              <p className={`mt-1 truncate text-[11px] ${mutedCls}`}>
                Tiền hàng gốc:{' '}
                <strong className="font-mono tabular-nums">
                  {formatVnd(timelineKpis.grossMerchandiseVnd)}
                </strong>{' '}
                · Giảm giá:{' '}
                <strong className="font-mono tabular-nums">
                  {formatVnd(timelineKpis.discountTotalVnd)}
                </strong>
              </p>
            </div>

            <div className={`rounded-2xl border p-4 ${cardCls}`}>
              <div className="flex items-center justify-between gap-2">
                <p className={`truncate text-xs font-medium ${mutedCls}`}>
                  Tổng thực thu thanh toán
                </p>
                <span className="shrink-0 whitespace-nowrap rounded-full bg-blue-500/15 px-2 py-0.5 font-mono text-[10.5px] font-semibold text-blue-700 tabular-nums dark:text-blue-300">
                  Đã đối soát thu
                </span>
              </div>
              <p className="adm-tabular mt-1.5 font-mono text-2xl font-bold tabular-nums">
                <AnimatedTelemetryNumber
                  value={timelineKpis.cashCollectedVnd}
                  format="vnd"
                />
              </p>
              <p className={`mt-1 truncate text-[11px] ${mutedCls}`}>
                Phí giao hàng thu khách:{' '}
                <strong className="font-mono tabular-nums">
                  {formatVnd(timelineKpis.shippingCollectedVnd)}
                </strong>
              </p>
            </div>

            <div className={`rounded-2xl border p-4 ${cardCls}`}>
              <div className="flex items-center justify-between gap-2">
                <p className={`truncate text-xs font-medium ${mutedCls}`}>
                  Lãi gộp đã chốt
                </p>
                {!isTimelineCostRedacted &&
                typeof timelineKpis.realizedGrossMarginPct === 'number' ? (
                  <span className="shrink-0 whitespace-nowrap rounded-full bg-emerald-500/12 px-2 py-0.5 font-mono text-[10.5px] font-semibold text-emerald-700 tabular-nums dark:text-emerald-300">
                    {timelineKpis.realizedGrossMarginPct.toFixed(1)}%
                  </span>
                ) : null}
              </div>
              {isTimelineCostRedacted ? (
                <div className="mt-2 flex items-center gap-1.5 text-xs font-semibold text-[var(--adm-text-muted)]">
                  <ShieldLockIcon size={15} />
                  <span>Đã ẩn theo phân quyền</span>
                </div>
              ) : (
                <p
                  className={`adm-tabular mt-1.5 font-mono text-2xl font-bold tabular-nums ${
                    darkMode ? 'text-emerald-300' : 'text-emerald-700'
                  }`}
                >
                  <AnimatedTelemetryNumber
                    value={timelineKpis.realizedGrossProfitVnd ?? 0}
                    format="vnd"
                  />
                </p>
              )}
              <p className={`mt-1 truncate text-[11px] ${mutedCls}`}>
                {isTimelineCostRedacted
                  ? 'Bảo mật giá nhập và biên lợi nhuận nội bộ'
                  : `Giá vốn thực xuất: ${formatVnd(timelineKpis.realizedCogsVnd ?? 0)}`}
              </p>
            </div>

            <div className={`rounded-2xl border p-4 ${cardCls}`}>
              <div className="flex items-center justify-between gap-2">
                <p className={`truncate text-xs font-medium ${mutedCls}`}>
                  Trạng thái đơn &amp; Đổi trả
                </p>
                <span className="shrink-0 whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] px-2 py-0.5 font-mono text-[10.5px] font-semibold tabular-nums">
                  {timelineKpis.totalOrderCount} tổng đơn
                </span>
              </div>
              <p className="adm-tabular mt-1.5 truncate whitespace-nowrap font-mono text-xl leading-8 font-bold tabular-nums xl:text-[22px]">
                {timelineKpis.deliveredOrderCount} giao ·{' '}
                {timelineKpis.pendingFulfillmentCount} chờ
              </p>
              <p className={`mt-1 truncate text-[11px] ${mutedCls}`}>
                Đã hủy: <strong>{timelineKpis.cancelledOrderCount}</strong> · Hoàn
                trả:{' '}
                <strong className="font-mono tabular-nums">
                  {formatVnd(timelineKpis.rmaRefundVnd)}
                </strong>
              </p>
            </div>
          </section>

          {/* Main Chart Grid (8-Col Combo Bar+Spline + 4-Col Channel Donut) */}
          <section className="grid grid-cols-1 gap-4 xl:grid-cols-12">
            <div className={`rounded-2xl border p-5 xl:col-span-8 ${cardCls}`}>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="text-base font-semibold tracking-tight">
                    {granularity === 'day'
                      ? `Biểu đồ Doanh thu theo Ngày (${daysWindow} ngày gần nhất)`
                      : granularity === 'month'
                        ? `Biểu đồ Doanh thu 12 Tháng (T01–T12 năm ${selectedYear})`
                        : `Biểu đồ Doanh thu theo Năm (${selectedYear - 2} – ${selectedYear})`}
                  </h3>
                  <p className={`mt-0.5 text-xs ${mutedCls}`}>
                    Kỳ đối chiếu:{' '}
                    <span className="font-mono tabular-nums">
                      {timelineData?.dateFrom || '—'} →{' '}
                      {timelineData?.dateTo || '—'}
                    </span>{' '}
                    · Ngày không phát sinh đơn hiển thị trung thực 0₫
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-3 text-[11px]">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="h-2.5 w-2.5 rounded-xs bg-[var(--adm-text)]" />
                    Doanh thu hàng thuần (Cột)
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="h-2.5 w-2.5 rounded-xs bg-[#34D399]" />
                    {isTimelineCostRedacted
                      ? 'Thực thu thanh toán (Đường)'
                      : 'Lãi gộp đã chốt (Đường)'}
                  </span>
                </div>
              </div>

              {timelineLoading && !timelineData ? (
                <p className={`py-14 text-center text-xs ${mutedCls}`}>
                  Đang tải biểu đồ doanh thu thực tế từ cơ sở dữ liệu...
                </p>
              ) : (
                <LiveComboAreaBarChart
                  className="mt-3"
                  isDark={darkMode}
                  points={timelineSeries.map((pt) => {
                    const lineRaw =
                      !isTimelineCostRedacted &&
                      typeof pt.grossProfitVnd === 'number'
                        ? pt.grossProfitVnd
                        : pt.cashCollectedVnd;
                    return {
                      label: pt.label,
                      tooltipLabel: `${pt.label} (${pt.bucketKey})`,
                      barValue: Math.round(
                        (pt.netRevenueVnd || 0) / timelineComboDivisor,
                      ),
                      lineValue: Math.round(
                        (lineRaw || 0) / timelineComboDivisor,
                      ),
                      metaLabel: `Thực thu: ${formatVnd(pt.cashCollectedVnd)} · ${pt.validOrderCount} đơn hợp lệ${
                        pt.cancelledOrderCount > 0
                          ? ` · ${pt.cancelledOrderCount} đã hủy`
                          : ''
                      }`,
                    };
                  })}
                  barLabel="Doanh thu hàng thuần"
                  lineLabel={
                    isTimelineCostRedacted
                      ? 'Thực thu thanh toán'
                      : 'Lãi gộp đã chốt'
                  }
                  formatBarValue={(v) =>
                    formatVndCompact(v * timelineComboDivisor)
                  }
                  formatLineValue={(v) =>
                    formatVndCompact(v * timelineComboDivisor)
                  }
                  emptyText="Chưa có giao dịch doanh thu nào trong kỳ đã chọn."
                />
              )}
            </div>

            <div className={`rounded-2xl border p-5 xl:col-span-4 ${cardCls}`}>
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h3 className="text-base font-semibold tracking-tight">
                    Tỷ trọng Doanh thu theo Kênh bán
                  </h3>
                  <p className={`mt-0.5 text-xs ${mutedCls}`}>
                    Bấm vào kênh để lọc bảng sổ cái đơn hàng bên dưới
                  </p>
                </div>
                {channelFilter !== 'ALL' ? (
                  <button
                    type="button"
                    onClick={() => setChannelFilter('ALL')}
                    className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] px-2.5 py-0.5 text-[11px] font-medium"
                  >
                    Bỏ lọc
                  </button>
                ) : null}
              </div>

              <div className="mt-4">
                <LiveDonutBreakdownChart
                  segments={timelineDonut.segments}
                  totalOverride={timelineDonut.total}
                  centerLabel="DOANH THU"
                  centerUnit={timelineDonut.unit}
                  size={148}
                  className="!grid-cols-1"
                  isDark={darkMode}
                  onSelectSegment={(seg) => {
                    const key = seg.id as RevenueChannelFilter;
                    setChannelFilter((prev) => (prev === key ? 'ALL' : key));
                  }}
                  emptyText="Chưa phát sinh doanh thu theo kênh trong kỳ này."
                />
              </div>
            </div>
          </section>

          {/* Order Revenue Ledger Table (Real DB Product Photos + Flush 1440x900 + PaginationBar) */}
          <section
            data-testid="revenue-orders-ledger-section"
            className={`overflow-hidden rounded-2xl border ${cardCls}`}
          >
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--adm-border)] px-5 py-3.5">
              <div>
                <h3 className="text-base font-semibold tracking-tight">
                  Bảng Sổ cái Đơn hàng &amp; Doanh thu thực tế (
                  {filteredTimelineOrders.length} đơn)
                </h3>
                <p className={`text-xs ${mutedCls}`}>
                  Đối chiếu chi tiết tiền hàng, chiết khấu ưu đãi, phí vận chuyển và thực thu từng đơn
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="inline-flex flex-wrap rounded-full border border-[var(--adm-border-strong)] p-0.5">
                  {BI_REVENUE_PLATFORM_OPTIONS.map(({ key, label }) => (
                    <button
                      key={key}
                      type="button"
                      data-testid={`bi-ledger-channel-pill-${key.toLowerCase()}`}
                      onClick={() => setChannelFilter(key)}
                      className={`whitespace-nowrap rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors ${
                        channelFilter === key ? activePillCls : mutedCls
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                <div className="relative">
                  <SearchIcon
                    size={13}
                    className={`pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 ${mutedCls}`}
                  />
                  <input
                    type="search"
                    value={orderSearch}
                    onChange={(e) => setOrderSearch(e.target.value)}
                    placeholder="Tìm mã đơn, khách, SĐT, SKU..."
                    aria-label="Tìm kiếm trong sổ cái đơn hàng doanh thu"
                    className={`w-56 rounded-xl border border-[var(--adm-border-strong)] py-1.5 pr-3 pl-8 text-xs outline-none ${subCardCls}`}
                  />
                </div>
              </div>
            </div>

            <div className="overflow-x-auto w-full">
              <table className="w-full text-left text-xs">
                <thead className={`text-[10.5px] font-semibold uppercase tracking-[0.08em] ${tableHeadCls}`}>
                  <tr>
                    <th className="whitespace-nowrap px-3 py-2.5">Mã đơn &amp; Ngày</th>
                    <th className="px-3 py-2.5">Sản phẩm chính</th>
                    <th className="whitespace-nowrap px-3 py-2.5">Khách hàng &amp; Kênh</th>
                    <th className="whitespace-nowrap px-3 py-2.5">Trạng thái</th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right">
                      Tiền hàng / Giảm
                    </th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right">
                      Doanh thu thuần
                    </th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right">
                      Thực thu
                    </th>
                    {!isTimelineCostRedacted ? (
                      <th className="whitespace-nowrap px-3 py-2.5 text-right">
                        Lãi gộp
                      </th>
                    ) : null}
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--adm-border)]">
                  {timelineOrdersPag.paginatedItems.length === 0 ? (
                    <tr>
                      <td
                        colSpan={isTimelineCostRedacted ? 7 : 8}
                        className={`px-4 py-8 text-center text-xs ${mutedCls}`}
                      >
                        Chưa có đơn hàng nào khớp bộ lọc trong kỳ báo cáo đã chọn.
                      </td>
                    </tr>
                  ) : (
                    timelineOrdersPag.paginatedItems.map((ord) => {
                      const statusMeta = formatOrderStatusVi(
                        ord.status,
                        darkMode,
                      );
                      return (
                        <tr key={ord.id} className={rowHoverCls}>
                          <td className="whitespace-nowrap px-3 py-2.5 align-top font-mono tabular-nums">
                            <p className="font-semibold">{ord.orderCode}</p>
                            <p className={`mt-0.5 text-[10.5px] ${mutedCls}`}>
                              {formatDateTimeVi(ord.occurredAt)}
                            </p>
                            {ord.receiptNumber ? (
                              <p className={`text-[10px] ${mutedCls}`}>
                                BL: {ord.receiptNumber}
                              </p>
                            ) : null}
                          </td>

                          <td className="px-3 py-2.5 align-top">
                            <SkuVisualCell
                              skuCode={ord.primarySkuCode}
                              skuLookupMap={skuLookupMap}
                              compact
                              subtitleExtra={
                                ord.itemCount > 1 ? (
                                  <span className="rounded bg-[var(--adm-surface-subtle)] px-1.5 py-0.5 text-[10px] font-medium">
                                    +{ord.itemCount - 1} món khác
                                  </span>
                                ) : undefined
                              }
                            />
                          </td>

                          <td className="px-3 py-2.5 align-top">
                            <p
                              className="max-w-[165px] truncate font-medium"
                              title={ord.customerName || 'Khách mua lẻ'}
                            >
                              {ord.customerName || 'Khách mua lẻ'}
                            </p>
                            <p
                              className={`max-w-[165px] truncate font-mono text-[10.5px] tabular-nums ${mutedCls}`}
                              title={`${ord.customerPhone || ''} · ${ord.channelLabel || ''}`}
                            >
                              {ord.customerPhone ? `${ord.customerPhone} · ` : ''}
                              {ord.channelLabel}
                            </p>
                          </td>

                          <td className="whitespace-nowrap px-3 py-2.5 align-top tabular-nums">
                            <span
                              className={`inline-flex whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold ${statusMeta.cls}`}
                            >
                              {statusMeta.label}
                            </span>
                          </td>

                          <td className="whitespace-nowrap px-3 py-2.5 text-right align-top font-mono tabular-nums">
                            <p>{formatVnd(ord.subtotalVnd)}</p>
                            {ord.discountVnd > 0 ? (
                              <p className="text-[10.5px] text-amber-700 dark:text-amber-300">
                                −{formatVnd(ord.discountVnd)}
                              </p>
                            ) : (
                              <p className={`text-[10.5px] ${mutedCls}`}>
                                Giảm 0₫
                              </p>
                            )}
                          </td>

                          <td className="whitespace-nowrap px-3 py-2.5 text-right align-top font-mono font-semibold tabular-nums">
                            <p>{formatVnd(ord.netMerchandiseVnd)}</p>
                            {ord.shippingFeeVnd > 0 ? (
                              <p className={`text-[10px] font-normal ${mutedCls}`}>
                                +Giao {formatVnd(ord.shippingFeeVnd)}
                              </p>
                            ) : null}
                          </td>

                          <td className="whitespace-nowrap px-3 py-2.5 text-right align-top font-mono font-semibold tabular-nums">
                            {formatVnd(ord.cashCollectedVnd)}
                          </td>

                          {!isTimelineCostRedacted ? (
                            <td className="whitespace-nowrap px-3 py-2.5 text-right align-top font-mono tabular-nums">
                              {typeof ord.grossProfitVnd === 'number' ? (
                                <span
                                  className={
                                    ord.grossProfitVnd >= 0
                                      ? darkMode
                                        ? 'font-semibold text-emerald-300'
                                        : 'font-semibold text-emerald-700'
                                      : 'font-semibold text-rose-600 dark:text-rose-300'
                                  }
                                >
                                  {formatVnd(ord.grossProfitVnd)}
                                </span>
                              ) : (
                                '—'
                              )}
                            </td>
                          ) : null}
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>

            <PaginationBar
              page={timelineOrdersPag.page}
              pageSize={timelineOrdersPag.pageSize}
              totalItems={timelineOrdersPag.totalItems}
              onPageChange={timelineOrdersPag.setPage}
              onPageSizeChange={timelineOrdersPag.setPageSize}
              pageSizeOptions={timelineOrdersPag.pageSizeOptions}
              itemLabel="đơn hàng"
              className={paginationCls}
            />
          </section>

          {/* Dedicated Paginated Cross-Table: Doanh thu theo Sản phẩm × Nền tảng */}
          <section
            data-testid="bi-platform-product-table-section"
            className={`overflow-hidden rounded-2xl border ${cardCls}`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--adm-border)] px-5 py-3.5">
              <div>
                <h3 className="text-base font-semibold tracking-tight">
                  Doanh thu theo Sản phẩm × Nền tảng (
                  {platformProductRows.length} dòng)
                </h3>
                <p className={`text-xs ${mutedCls}`}>
                  Tách bạch số lượng bán thực (đã trừ hủy &amp; đổi trả), doanh thu giá bán gộp, chiết khấu / phí sàn khấu trừ và thực thu ròng về shop
                </p>
              </div>
              {isTimelineCostRedacted ? (
                <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] px-2.5 py-1 text-[11px] font-medium">
                  <ShieldLockIcon size={13} />
                  <span>Đã ẩn cột Lợi nhuận gộp theo phân quyền</span>
                </span>
              ) : null}
            </div>

            <div className="overflow-x-auto w-full">
              <table className="w-full text-left text-xs">
                <thead
                  className={`text-[10.5px] font-semibold uppercase tracking-[0.08em] ${tableHeadCls}`}
                >
                  <tr>
                    <th className="px-4 py-2.5">Sản phẩm &amp; Mã SKU</th>
                    <th className="whitespace-nowrap px-3 py-2.5">
                      Nền tảng bán
                    </th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right">
                      Số lượng bán thực
                    </th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right">
                      Doanh thu giá bán gộp
                    </th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right">
                      Chiết khấu / Phí sàn khấu trừ
                    </th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right">
                      Thực thu ròng về shop
                    </th>
                    {!isTimelineCostRedacted ? (
                      <th className="whitespace-nowrap px-4 py-2.5 text-right">
                        Lợi nhuận gộp
                      </th>
                    ) : null}
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--adm-border)]">
                  {platformProductPag.paginatedItems.length === 0 ? (
                    <tr>
                      <td
                        colSpan={isTimelineCostRedacted ? 6 : 7}
                        className={`px-4 py-8 text-center text-xs ${mutedCls}`}
                      >
                        Chưa phát sinh doanh thu sản phẩm theo nền tảng khớp bộ lọc trong kỳ đã chọn.
                      </td>
                    </tr>
                  ) : (
                    platformProductPag.paginatedItems.map((row) => {
                      const platformBadge = resolveOrderChannelBadge(
                        row.orderChannel,
                      );
                      return (
                        <tr
                          key={`${row.skuCode}::${row.orderChannel}`}
                          className={rowHoverCls}
                        >
                          <td className="px-4 py-2.5">
                            <SkuVisualCell
                              skuId={row.skuId ?? undefined}
                              skuCode={row.skuCode}
                              skuLookupMap={skuLookupMap}
                              compact
                              subtitleExtra={
                                row.categoryName ? (
                                  <span
                                    title={row.categoryName}
                                    className="max-w-[140px] truncate rounded bg-[var(--adm-surface-subtle)] px-1.5 py-0.5 text-[10px] font-medium"
                                  >
                                    {row.categoryName}
                                  </span>
                                ) : undefined
                              }
                            />
                          </td>

                          <td className="whitespace-nowrap px-3 py-2.5">
                            <span
                              className={`inline-flex whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold ${platformBadge.cls}`}
                            >
                              {platformBadge.label}
                            </span>
                          </td>

                          <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono font-semibold tabular-nums">
                            {row.soldQty} sản phẩm
                          </td>

                          <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums">
                            {formatVnd(row.grossMerchandiseVnd)}
                          </td>

                          <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums">
                            {row.discountAndPlatformFeeVnd > 0 ? (
                              <span
                                title={`Chiết khấu: ${formatVnd(row.discountVnd)} · Phí sàn: ${formatVnd(row.platformFeeVnd)}`}
                                className="text-amber-700 dark:text-amber-300"
                              >
                                −{formatVnd(row.discountAndPlatformFeeVnd)}
                              </span>
                            ) : (
                              <span className={mutedCls}>0₫</span>
                            )}
                          </td>

                          <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono font-semibold tabular-nums">
                            {formatVnd(row.netShopPayoutVnd)}
                          </td>

                          {!isTimelineCostRedacted ? (
                            <td className="whitespace-nowrap px-4 py-2.5 text-right font-mono tabular-nums">
                              {typeof row.grossProfitVnd === 'number' ? (
                                <span
                                  className={
                                    row.grossProfitVnd >= 0
                                      ? darkMode
                                        ? 'font-semibold text-emerald-300'
                                        : 'font-semibold text-emerald-700'
                                      : 'font-semibold text-rose-600 dark:text-rose-300'
                                  }
                                >
                                  {formatVnd(row.grossProfitVnd)}
                                </span>
                              ) : (
                                '—'
                              )}
                            </td>
                          ) : null}
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>

            <PaginationBar
              page={platformProductPag.page}
              pageSize={platformProductPag.pageSize}
              totalItems={platformProductPag.totalItems}
              onPageChange={platformProductPag.setPage}
              onPageSizeChange={platformProductPag.setPageSize}
              pageSizeOptions={platformProductPag.pageSizeOptions}
              itemLabel="dòng sản phẩm × nền tảng"
              className={paginationCls}
            />
          </section>

          {/* Top Revenue Products Table with Real DB Garment Photos */}
          <section
            data-testid="revenue-top-products-section"
            className={`overflow-hidden rounded-2xl border ${cardCls}`}
          >
            <div className="flex items-center justify-between gap-2 border-b border-[var(--adm-border)] px-5 py-3.5">
              <div>
                <h3 className="text-base font-semibold tracking-tight">
                  Top sản phẩm mang lại doanh thu ({timelineTopProducts.length} mẫu)
                </h3>
                <p className={`text-xs ${mutedCls}`}>
                  Xếp hạng theo doanh thu hàng thuần thực tế trong kỳ đã chọn
                </p>
              </div>
            </div>

            <div className="overflow-x-auto w-full">
              <table className="w-full text-left text-xs">
                <thead className={`text-[10.5px] font-semibold uppercase tracking-[0.08em] ${tableHeadCls}`}>
                  <tr>
                    <th className="px-4 py-2.5">Sản phẩm &amp; Biến thể SKU</th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right">
                      Số lượng đã bán
                    </th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right">
                      Doanh thu hàng thuần
                    </th>
                    {!isTimelineCostRedacted ? (
                      <th className="whitespace-nowrap px-4 py-2.5 text-right">
                        Lãi gộp thực tế
                      </th>
                    ) : null}
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--adm-border)]">
                  {timelineTopProductsPag.paginatedItems.length === 0 ? (
                    <tr>
                      <td
                        colSpan={isTimelineCostRedacted ? 3 : 4}
                        className={`px-4 py-8 text-center text-xs ${mutedCls}`}
                      >
                        Chưa phát sinh sản phẩm bán ra trong kỳ báo cáo đã chọn.
                      </td>
                    </tr>
                  ) : (
                    timelineTopProductsPag.paginatedItems.map((prod) => (
                      <tr key={prod.skuCode} className={rowHoverCls}>
                        <td className="px-4 py-2.5">
                          <SkuVisualCell
                            skuCode={prod.skuCode}
                            skuLookupMap={skuLookupMap}
                            compact
                          />
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono font-semibold tabular-nums">
                          {prod.soldQty} sản phẩm
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono font-semibold tabular-nums">
                          {formatVnd(prod.netRevenueVnd)}
                        </td>
                        {!isTimelineCostRedacted ? (
                          <td className="whitespace-nowrap px-4 py-2.5 text-right font-mono tabular-nums">
                            {typeof prod.grossProfitVnd === 'number' ? (
                              <span
                                className={
                                  darkMode
                                    ? 'font-semibold text-emerald-300'
                                    : 'font-semibold text-emerald-700'
                                }
                              >
                                {formatVnd(prod.grossProfitVnd)}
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
              page={timelineTopProductsPag.page}
              pageSize={timelineTopProductsPag.pageSize}
              totalItems={timelineTopProductsPag.totalItems}
              onPageChange={timelineTopProductsPag.setPage}
              onPageSizeChange={timelineTopProductsPag.setPageSize}
              pageSizeOptions={timelineTopProductsPag.pageSizeOptions}
              itemLabel="sản phẩm"
              compact
              className={paginationCls}
            />
          </section>
        </>
      ) : subView === 'reconciliation' ? (
        <ReportsReconciliationTab
          roles={roles}
          darkMode={darkMode}
          filters={filters}
          onOpenCopilotWithPrompt={onOpenCopilotWithPrompt}
        />
      ) : (
        <>
          {/* Executive 4 KPIs & 4-Layer P&L Summary */}
          <section className={`rounded-2xl border p-5 ${cardCls}`}>
            {pnlData?.generatedAt || biData?.generatedAt ? (
              <p className={`font-mono text-[11px] ${mutedCls}`}>
                Kỳ báo cáo:{' '}
                {(pnlData?.dateFrom ?? biData?.from ?? '').slice(0, 10)} →{' '}
                {(pnlData?.dateTo ?? biData?.to ?? '').slice(0, 10)} · Cập nhật:{' '}
                {formatDateTimeVi(pnlData?.generatedAt ?? biData?.generatedAt)}
              </p>
            ) : null}

            {errorMessage ? (
              <div
                role="alert"
                className="mt-3 rounded-2xl border border-rose-500/35 bg-rose-500/15 px-4 py-2.5 text-xs text-rose-700 dark:text-rose-200"
              >
                {errorMessage}
              </div>
            ) : null}

            {isCostRedacted ? (
              <div
                data-testid="bi-layer5-redaction-banner"
                role="note"
                className="mt-3 flex items-start gap-3 rounded-2xl border border-amber-500/35 bg-amber-500/15 px-4 py-3 text-xs text-amber-800 dark:text-amber-200"
              >
                <ShieldLockIcon size={18} className="mt-0.5 shrink-0" />
                <div>
                  <p className="font-semibold">
                    Chỉ số Giá vốn &amp; Biên lợi nhuận được bảo mật theo phân quyền
                  </p>
                  <p className="mt-0.5 opacity-90">
                    Tài khoản hiện tại không có quyền xem giá nhập hàng và giá vốn tài chính. Hệ thống đã tự động ẩn toàn bộ cột giá vốn, lợi nhuận gộp và lợi nhuận đóng góp trên màn hình cũng như trong tệp tải xuống.
                  </p>
                </div>
              </div>
            ) : null}

            <div className="mt-4 grid grid-cols-1 gap-3.5 sm:grid-cols-2 xl:grid-cols-4">
              <div className={`telemetry-spotlight-card rounded-2xl border p-4 ${subCardCls}`}>
                <p
                  className={`text-[10px] font-semibold uppercase tracking-[0.16em] ${mutedCls}`}
                >
                  Doanh thu thuần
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
                  Tổng giá trị đơn:{' '}
                  <strong className="font-mono">
                    {pnlData || biData ? formatVnd(effectiveGmvVnd) : '—'}
                  </strong>{' '}
                  · Hoàn đổi trả:{' '}
                  <strong className="font-mono">
                    {pnlData || biData ? formatVnd(effectiveRefundedVnd) : '—'}
                  </strong>
                </p>
              </div>

              <div className={`telemetry-spotlight-card rounded-2xl border p-4 ${subCardCls}`}>
                <p
                  className={`text-[10px] font-semibold uppercase tracking-[0.16em] ${mutedCls}`}
                >
                  Giá vốn thực xuất
                </p>
                {isCostRedacted ? (
                  <div className="mt-2 flex items-center gap-1.5 text-xs font-semibold text-[var(--adm-text-muted)]">
                    <ShieldLockIcon size={15} />
                    <span>Đã ẩn theo phân quyền</span>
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
                    : 'Giá vốn bình quân xuất kho trừ hoàn nhập'}
                </p>
              </div>

              <div className={`telemetry-spotlight-card rounded-2xl border p-4 ${subCardCls}`}>
                <p
                  className={`text-[10px] font-semibold uppercase tracking-[0.16em] ${mutedCls}`}
                >
                  Lợi nhuận gộp
                </p>
                {isCostRedacted ? (
                  <div className="mt-2 flex items-center gap-1.5 text-xs font-semibold text-[var(--adm-text-muted)]">
                    <ShieldLockIcon size={15} />
                    <span>Đã ẩn theo phân quyền</span>
                  </div>
                ) : (
                  <div className="mt-1.5 flex items-baseline gap-2">
                    <span
                      className={`adm-tabular font-mono text-2xl font-bold ${
                        darkMode ? 'text-emerald-300' : 'text-emerald-700'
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
                      <span className="rounded-full bg-emerald-500/12 px-2 py-0.5 font-mono text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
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
                    ? 'Bảo mật biên lợi nhuận nội bộ'
                    : authorizedContributionMarginVnd !== undefined
                      ? `Lãi đóng góp: ${formatVnd(authorizedContributionMarginVnd)} · ${(authorizedContributionMarginPct ?? 0).toFixed(1)}%`
                      : 'Doanh thu thuần trừ giá vốn thực xuất'}
                </p>
              </div>

              <div className={`telemetry-spotlight-card rounded-2xl border p-4 ${subCardCls}`}>
                <p
                  className={`text-[10px] font-semibold uppercase tracking-[0.16em] ${mutedCls}`}
                >
                  Đơn hợp lệ &amp; Tỷ lệ đổi trả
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
                  Đổi trả:{' '}
                  <strong className="font-mono">
                    <AnimatedTelemetryNumber value={effectiveRmaCount} /> phiếu
                  </strong>
                  {` · ${effectiveRmaRatePct.toFixed(1)}%`}
                </p>
              </div>
            </div>

            {pnlData ? (
              <div
                data-testid="bi-pnl-waterfall-breakdown"
                className={`mt-4 rounded-2xl border p-4 ${subCardCls}`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className={`text-[11px] font-semibold ${goldTextCls}`}>
                    Thác lợi nhuận 4 tầng đồng bộ sổ cái thời gian thực
                  </p>
                  <span className={`text-[11px] ${mutedCls}`}>
                    Tổng tiền hàng → Doanh thu thuần → Lợi nhuận gộp → Lãi đóng góp
                  </span>
                </div>
                <div className="mt-3 grid grid-cols-2 gap-3 lg:grid-cols-4">
                  <div className="rounded-xl border border-[var(--adm-border)] p-3">
                    <p className={`text-[10px] uppercase tracking-[0.12em] ${mutedCls}`}>
                      1. Tổng giá trị đơn hợp lệ
                    </p>
                    <p className={`mt-1 font-mono text-base font-bold ${goldTextCls}`}>
                      {formatVnd(pnlData.gmvVnd)}
                    </p>
                    <p className={`mt-0.5 text-[10px] ${mutedCls}`}>
                      {pnlData.totalValidOrders.toLocaleString('vi-VN')} đơn xác nhận / thu tiền
                    </p>
                  </div>
                  <div className="rounded-xl border border-[var(--adm-border)] p-3">
                    <p className={`text-[10px] uppercase tracking-[0.12em] ${mutedCls}`}>
                      2. Doanh thu thuần
                    </p>
                    <p className="mt-1 font-mono text-base font-bold">
                      {formatVnd(pnlData.netRevenueVnd)}
                    </p>
                    <p className={`mt-0.5 text-[10px] ${mutedCls}`}>
                      −Khuyến mãi {formatVnd(effectiveDiscountsVnd)} · −Hoàn trả{' '}
                      {formatVnd(pnlData.rmaRefundVnd)}
                    </p>
                  </div>
                  <div className="rounded-xl border border-[var(--adm-border)] p-3">
                    <p className={`text-[10px] uppercase tracking-[0.12em] ${mutedCls}`}>
                      3. Lợi nhuận gộp
                    </p>
                    {isCostRedacted ? (
                      <p className="mt-1 text-xs font-semibold text-[var(--adm-text-muted)]">
                        Đã ẩn theo phân quyền
                      </p>
                    ) : (
                      <>
                        <p
                          className={`mt-1 font-mono text-base font-bold ${
                            darkMode ? 'text-emerald-300' : 'text-emerald-700'
                          }`}
                        >
                          {authorizedGrossMarginVnd !== undefined
                            ? `${formatVnd(authorizedGrossMarginVnd)} · ${(authorizedGrossMarginPct ?? 0).toFixed(1)}%`
                            : '—'}
                        </p>
                        <p className={`mt-0.5 text-[10px] ${mutedCls}`}>
                          Giá vốn {formatVnd(authorizedCogsVnd ?? 0)}
                          {typeof pnlData.rmaRestockCogsReversalVnd === 'number' &&
                          pnlData.rmaRestockCogsReversalVnd > 0
                            ? ` · Hoàn nhập kho ${formatVnd(pnlData.rmaRestockCogsReversalVnd)}`
                            : ''}
                        </p>
                      </>
                    )}
                  </div>
                  <div className="rounded-xl border border-[var(--adm-border)] p-3">
                    <p className={`text-[10px] uppercase tracking-[0.12em] ${mutedCls}`}>
                      4. Lãi đóng góp
                    </p>
                    {isCostRedacted ? (
                      <p className="mt-1 text-xs font-semibold text-[var(--adm-text-muted)]">
                        Đã ẩn theo phân quyền
                      </p>
                    ) : (
                      <>
                        <p
                          className={`mt-1 font-mono text-base font-bold ${
                            darkMode ? 'text-emerald-300' : 'text-emerald-700'
                          }`}
                        >
                          {authorizedContributionMarginVnd !== undefined
                            ? `${formatVnd(authorizedContributionMarginVnd)} · ${(authorizedContributionMarginPct ?? 0).toFixed(1)}%`
                            : '—'}
                        </p>
                        <p className={`mt-0.5 text-[10px] ${mutedCls}`}>
                          Phí thanh toán {formatVnd(pnlData.gatewayFeeVnd ?? 0)} · Hỗ trợ vận chuyển{' '}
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

          <BiInventoryAgingHeatmapPanel
            filters={filters}
            isCostRedacted={isCostRedacted}
            refreshNonce={biRefreshNonce}
            onOpenCopilotWithPrompt={onOpenCopilotWithPrompt}
            darkMode={darkMode}
          />

          <BiProfitabilityExportPanel
            pnlData={pnlData}
            filters={filters}
            isCostRedacted={isCostRedacted}
            refreshNonce={biRefreshNonce}
            darkMode={darkMode}
          />

          <section className={`rounded-3xl border p-6 ${cardCls}`}>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="font-editorial text-2xl">
                  {isCostRedacted
                    ? 'Biểu đồ Doanh thu thuần theo ngày'
                    : 'Biểu đồ Doanh thu thuần & Giá vốn hàng bán theo ngày'}
                </h3>
              </div>

              <div className="flex items-center gap-4 text-[11px]">
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-sm bg-[var(--adm-text)]" />
                  Doanh thu thuần
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-sm bg-[#34D399]" />
                  {isCostRedacted ? 'Số đơn hàng' : 'Giá vốn hàng bán'}
                </span>
              </div>
            </div>

            {loading && !biData && !pnlData ? (
              <p className={`py-14 text-center text-xs ${mutedCls}`}>
                Đang tổng hợp biểu đồ kinh doanh...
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
                      ? `Đơn: ${pt.orderCount} · Đổi trả: ${pt.rmaCount} · Lãi gộp: ${formatVnd(pt.grossMarginVnd)}`
                      : `Đơn: ${pt.orderCount} · Đổi trả: ${pt.rmaCount}`,
                }))}
                barLabel="Doanh thu thuần"
                lineLabel={
                  isCostRedacted ? 'Số đơn hàng' : 'Giá vốn hàng bán'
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

          <div className="grid gap-6 xl:grid-cols-2">
            <section className={`overflow-hidden rounded-3xl border ${cardCls}`}>
              <div className="flex items-center justify-between gap-2 border-b border-[var(--adm-border)] px-6 py-4">
                <h3 className="font-editorial text-2xl">
                  Sản phẩm Bán chạy nhất ({unifiedTopSkus.length} SKU)
                </h3>
              </div>

              <div className="overflow-x-auto w-full">
                <table className="w-full min-w-[520px] text-left text-xs">
                  <thead
                    className={`text-[10px] uppercase tracking-[0.14em] ${tableHeadCls}`}
                  >
                    <tr>
                      <th className="px-4 py-3">Sản phẩm &amp; Biến thể SKU</th>
                      <th className="px-3 py-3 text-right">SL bán</th>
                      <th className="px-3 py-3 text-right">Doanh thu thuần</th>
                      {!isCostRedacted ? (
                        <th className="px-4 py-3 text-right">Lãi gộp</th>
                      ) : null}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--adm-border)]">
                    {topSkusPag.paginatedItems.length === 0 ? (
                      <tr>
                        <td
                          colSpan={isCostRedacted ? 3 : 4}
                          className={`px-4 py-8 text-center text-xs ${mutedCls}`}
                        >
                          Chưa có dữ liệu sản phẩm bán chạy trong kỳ đã chọn.
                        </td>
                      </tr>
                    ) : (
                      topSkusPag.paginatedItems.map((sku) => (
                        <tr key={sku.skuId} className={rowHoverCls}>
                          <td className="px-4 py-3">
                            <SkuVisualCell
                              skuId={sku.skuId}
                              skuCode={sku.skuCode}
                              skuLookupMap={skuLookupMap}
                              compact
                            />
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
                                      : 'text-emerald-700'
                                  }
                                >
                                  {formatVnd(sku.grossMarginVnd)}
                                  {typeof sku.grossMarginPct === 'number'
                                    ? ` · ${sku.grossMarginPct.toFixed(0)}%`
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

            <section className={`overflow-hidden rounded-3xl border ${cardCls}`}>
              <div className="flex items-center justify-between gap-2 border-b border-[var(--adm-border)] px-6 py-4">
                <h3 className="font-editorial text-2xl">
                  Sản phẩm có Tỷ lệ Đổi trả cao ({highRmaSkus.length} SKU)
                </h3>
              </div>

              <div className="overflow-x-auto w-full">
                <table className="w-full min-w-[520px] text-left text-xs">
                  <thead
                    className={`text-[10px] uppercase tracking-[0.14em] ${tableHeadCls}`}
                  >
                    <tr>
                      <th className="px-4 py-3">Sản phẩm &amp; Biến thể SKU</th>
                      <th className="px-3 py-3 text-right">Đổi trả / Bán</th>
                      <th className="px-3 py-3 text-right">Tỷ lệ đổi trả</th>
                      <th className="px-4 py-3">Nguyên nhân chính</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--adm-border)]">
                    {highRmaPag.paginatedItems.length === 0 ? (
                      <tr>
                        <td
                          colSpan={4}
                          className={`px-4 py-8 text-center text-xs ${mutedCls}`}
                        >
                          Chưa ghi nhận sản phẩm có tỷ lệ đổi trả bất thường trong kỳ đã chọn.
                        </td>
                      </tr>
                    ) : (
                      highRmaPag.paginatedItems.map((sku) => {
                        const highRisk = sku.rmaRatePct >= 15;
                        return (
                          <tr key={sku.skuId} className={rowHoverCls}>
                            <td className="px-4 py-3">
                              <SkuVisualCell
                                skuId={sku.skuId}
                                skuCode={sku.skuCode}
                                skuLookupMap={skuLookupMap}
                                compact
                              />
                            </td>
                            <td className="adm-tabular whitespace-nowrap px-3 py-3 text-right font-mono tabular-nums">
                              <strong>{sku.rmaCount}</strong> / {sku.unitsSold}
                            </td>
                            <td className="adm-tabular whitespace-nowrap px-3 py-3 text-right font-mono tabular-nums">
                              <span
                                className={`inline-flex whitespace-nowrap rounded-full px-2 py-0.5 text-[10.5px] font-semibold ${
                                  highRisk
                                    ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                                    : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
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
                            <td className="whitespace-nowrap px-4 py-3 text-[11px]">
                              {formatRmaReasonVi(sku.dominantReasonCode)}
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

          {canReadTryOnSignals ? (
            <section
              data-testid="bi-tryon-demand-signals-section"
              className={`overflow-hidden rounded-3xl border ${cardCls}`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--adm-border)] px-6 py-4">
                <div>
                  <p className={`ledger-eyebrow ${goldTextCls}`}>
                    Tín hiệu Cầu Thử Đồ Cao · Tồn Thấp ({tryOnSignalItems.length} SKU)
                  </p>
                  <h3 className="font-editorial mt-0.5 text-2xl">
                    Top SKU Thử Đồ Nhiều &amp; Đề Xuất Nhập Kho Bổ Sung
                  </h3>
                </div>
                {tryOnSignals?.generatedAt ? (
                  <span className={`whitespace-nowrap font-mono text-[11px] tabular-nums ${mutedCls}`}>
                    Cập nhật {formatDateTimeVi(tryOnSignals.generatedAt)}
                  </span>
                ) : null}
              </div>

              <div className="overflow-x-auto w-full">
                <table className="w-full min-w-[640px] text-left text-xs">
                  <thead
                    className={`text-[10px] uppercase tracking-[0.14em] ${tableHeadCls}`}
                  >
                    <tr>
                      <th className="px-5 py-3">Thiết kế &amp; SKU</th>
                      <th className="whitespace-nowrap px-4 py-3 text-right">Lượt thử</th>
                      <th className="whitespace-nowrap px-4 py-3 text-right">Tồn khả dụng</th>
                      <th className="whitespace-nowrap px-4 py-3 text-right">Đề xuất nhập</th>
                      <th className="whitespace-nowrap px-4 py-3">Mức ưu tiên</th>
                      {onOpenCopilotWithPrompt ? (
                        <th className="whitespace-nowrap px-5 py-3 text-right">Thao tác</th>
                      ) : null}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--adm-border)]">
                    {tryOnSignalsPag.paginatedItems.length === 0 ? (
                      <tr>
                        <td
                          colSpan={onOpenCopilotWithPrompt ? 6 : 5}
                          className={`px-6 py-8 text-center text-xs ${mutedCls}`}
                        >
                          Chưa ghi nhận SKU nào có cầu thử đồ vượt ngưỡng tồn kho an toàn.
                        </td>
                      </tr>
                    ) : (
                      tryOnSignalsPag.paginatedItems.map((sig) => {
                        const high =
                          String(sig.priority).toUpperCase() === 'CRITICAL' ||
                          String(sig.priority).toUpperCase() === 'HIGH';
                        return (
                          <tr
                            key={`${sig.draftCode}-${sig.skuCode}`}
                            className={rowHoverCls}
                          >
                            <td className="px-5 py-3">
                              <SkuVisualCell
                                skuCode={sig.skuCode}
                                skuLookupMap={skuLookupMap}
                                compact
                              />
                            </td>
                            <td className="whitespace-nowrap px-4 py-3 text-right font-mono font-semibold tabular-nums">
                              {sig.tryonCount}
                            </td>
                            <td className="whitespace-nowrap px-4 py-3 text-right font-mono tabular-nums">
                              {sig.stockQty}
                            </td>
                            <td className="whitespace-nowrap px-4 py-3 text-right font-mono font-semibold tabular-nums">
                              +{sig.recommendedQty}
                            </td>
                            <td className="whitespace-nowrap px-4 py-3 tabular-nums">
                              <span
                                className={`inline-flex whitespace-nowrap rounded-full px-2.5 py-0.5 text-[10px] font-semibold ${
                                  high
                                    ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                                    : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                                }`}
                              >
                                {formatSignalPriorityVi(sig.priority)}
                              </span>
                            </td>
                            {onOpenCopilotWithPrompt ? (
                              <td className="whitespace-nowrap px-5 py-3 text-right">
                                <div className="whitespace-nowrap shrink-0 flex items-center justify-end gap-1.5">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      onOpenCopilotWithPrompt(
                                        `Lập đề xuất đơn đặt hàng bổ sung cho SKU ${sig.skuCode} (${sig.title}, tồn hiện tại ${sig.stockQty}, đề xuất +${sig.recommendedQty}).`,
                                      )
                                    }
                                    className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] px-3 py-1 text-[11px] font-medium hover:border-[var(--adm-text)]"
                                  >
                                    Lập đề xuất nhập hàng
                                  </button>
                                </div>
                              </td>
                            ) : null}
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
              <PaginationBar
                page={tryOnSignalsPag.page}
                pageSize={tryOnSignalsPag.pageSize}
                totalItems={tryOnSignalsPag.totalItems}
                onPageChange={tryOnSignalsPag.setPage}
                onPageSizeChange={tryOnSignalsPag.setPageSize}
                pageSizeOptions={tryOnSignalsPag.pageSizeOptions}
                itemLabel="SKU"
                compact
                className={paginationCls}
              />
            </section>
          ) : null}
        </>
      )}
    </div>
  );
}
