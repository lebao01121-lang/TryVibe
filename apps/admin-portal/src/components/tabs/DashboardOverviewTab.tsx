'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import {
  OrderStatus,
  Permission,
  PurchaseOrderStatus,
  RmaReasonCode,
  RmaStatus,
  RmaType,
  Role,
  type BiPnlWaterfallResponseDto,
  type OrderDTO,
  type ProductSpuDto,
  type PurchaseOrderDTO,
  type RmaRequestDTO,
  type StockLevelAdminDto,
  type UserSummaryDto,
} from '@atelier/contracts';
import {
  AnimatedTelemetryNumber,
  LiveComboAreaBarChart,
  LiveDonutBreakdownChart,
  LiveEcgIcon,
  LiveKpiSparkCard,
  LiveStackedHealthBar,
} from '@atelier/motion-kit';
import type { AdminLiveOverviewData } from '@/lib/admin-overview';
import {
  canAccessAdminTab,
  type AdminTabKey,
} from '@/lib/admin-navigation';
import {
  adminFetch,
  extractList as extractListBase,
  hasAdminPermission,
} from '@/lib/api-client';
import { dispatchAdminNavigate } from '@/lib/admin-cross-tab-intent';
import { formatDateTimeVi, formatVnd } from '@/lib/admin-format';
import {
  AdminNavIcon,
  BoxIcon,
  ChevronRightIcon,
  SparklesIcon,
} from '@/components/AdminIcons';
import { PaginationBar } from '@/components/PaginationBar';
import { emitPortalToast } from '@/components/PortalToastBanner';
import { usePagination } from '@/hooks/usePagination';
import { fetchCanonicalBiPnlWaterfall } from './bi/bi-utils';

export interface DashboardLiveBadges {
  pendingOrdersRma: number;
  lowStockCount: number;
  openPoCount: number;
  servicesReady: number;
  servicesTotal: number;
}

export interface DashboardOverviewTabProps {
  roles: readonly Role[];
  userEmail: string;
  bffOnline: boolean;
  liveOverview: AdminLiveOverviewData | null;
  onNavigateTab: (tab: AdminTabKey) => void;
  onOpenCopilot: () => void;
  refreshNonce: number;
  syncTick?: number;
  darkMode?: boolean;
  pendingCskhCount?: number;
  onLiveBadgesChange?: (badges: DashboardLiveBadges) => void;
}

interface AiFunnelSnapshot {
  localAi?: {
    activeMainModel?: string;
    reachable?: boolean;
    avgTokensPerSec?: number;
  };
  funnel?: {
    tryOnModalOpens?: number;
    tryOnCompleted?: number;
    addToCartAfterTryOn?: number;
    paidOrders?: number;
  };
  tryon?: {
    totalSessions?: number;
    completedSessions?: number;
    cacheHitCount?: number;
    cacheHitRatePct?: number;
    cacheHitSavingsPct?: number;
    addToCartAfterTryonCount?: number;
    addToCartAfterTryOnSignals?: number;
  };
  orders?: {
    totalOrders?: number;
    paidOrders?: number;
    deliveredOrders?: number;
    totalRmas?: number;
  };
  payments?: {
    totalPaidVnd?: number;
  };
  inventory?: {
    lowStockCount?: number;
    outOfStockCount?: number;
    pendingAiDraftPosCount?: number;
  };
  cacheHitSavingsPct?: number;
}

interface TryOnDemandSummarySnapshot {
  items?: Array<{
    productId?: string;
    productName?: string;
    tryOnSessions?: number;
    addToCartCount?: number;
    tryOnToCartRatePct?: number;
  }>;
  signalCounts?: {
    MO_PHONG_THU?: number;
    THU_THANH_CONG?: number;
    THEM_GIO_SAU_THU?: number;
    MUA_SAU_THU?: number;
  };
  tryOnToCartRate?: number;
  tryOnToCartRatePct?: number;
  /** Completed try-ons per day, keyed YYYY-MM-DD */
  dailyTryOns?: Record<string, number>;
}

type TimeframeKey = '7d' | '14d' | 'all';

interface ActivityBucket {
  key: string;
  label: string;
  fullDate: string;
  orderCount: number;
  revenueVnd: number;
  aiActivity: number;
}

interface RecentQueueItem {
  id: string;
  kind: 'ORDER' | 'RMA';
  code: string;
  title: string;
  subtitle: string;
  createdAt: string;
  metricLabel: string;
  statusLabel: string;
  statusTone: 'emerald' | 'gold' | 'amber' | 'rose' | 'neutral';
  canQuickApproveRma: boolean;
  rmaId?: string;
  rmaCode?: string;
}

interface CategorySlice {
  key: string;
  label: string;
  count: number;
  pct: number;
  color: string;
}

interface DashboardFinancialPulseSnapshot {
  monthLabel: string;
  monthNetRevenueVnd: number;
  monthValidOrders: number;
  monthInboundCompletedVnd: number;
  inventoryValuationVnd: number;
  monthCashInVnd: number;
  monthCashOutVnd: number;
  monthNetCashflowVnd: number;
}

function getCurrentVnMonthMeta(): { monthKey: string; monthLabel: string } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
  })
    .format(new Date())
    .split('-');
  const year = parts[0] || '2026';
  const month = parts[1] || '01';
  return {
    monthKey: `${year}-${month}`,
    monthLabel: `Tháng ${month}/${year}`,
  };
}

function unwrapReportPayload(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  if ('kpis' in rec || 'series' in rec) return rec;
  if (rec.data && typeof rec.data === 'object') {
    return rec.data as Record<string, unknown>;
  }
  return null;
}

const OVERVIEW_LIST_KEYS = [
  'orders',
  'rmas',
  'requests',
  'products',
  'purchaseOrders',
  'ledger',
  'users',
] as const;

const extractList = <T,>(data: unknown): T[] =>
  extractListBase<T>(data, OVERVIEW_LIST_KEYS);

function formatClock(date: Date): string {
  return new Intl.DateTimeFormat('vi-VN', {
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

const formatShortDateTime = (iso: string | null | undefined): string =>
  formatDateTimeVi(iso, { variant: 'noYear' });

function toDayKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatDayLabel(dayKey: string): string {
  const parts = dayKey.split('-');
  if (parts.length !== 3) return dayKey;
  return `${parts[2]}/${parts[1]}`;
}

function resolveOrderStatusMeta(status: OrderStatus): {
  label: string;
  tone: RecentQueueItem['statusTone'];
} {
  switch (status) {
    case OrderStatus.COMPLETED:
      return { label: 'Hoàn tất', tone: 'emerald' };
    case OrderStatus.DELIVERED:
      return { label: 'Đã giao', tone: 'emerald' };
    case OrderStatus.SHIPPED:
      return { label: 'Đang giao', tone: 'gold' };
    case OrderStatus.PACKING:
      return { label: 'Đóng gói', tone: 'gold' };
    case OrderStatus.CONFIRMED:
      return { label: 'Đã xác nhận', tone: 'gold' };
    case OrderStatus.AWAITING_PAYMENT:
      return { label: 'Chờ thanh toán', tone: 'amber' };
    case OrderStatus.PENDING_RESERVATION:
      return { label: 'Chờ giữ tồn', tone: 'amber' };
    case OrderStatus.LATE_PAYMENT_NEEDS_REFUND:
      return { label: 'Thanh toán trễ', tone: 'rose' };
    case OrderStatus.FAILED_OUT_OF_STOCK:
      return { label: 'Hết hàng', tone: 'rose' };
    case OrderStatus.CANCELLED:
      return { label: 'Đã hủy', tone: 'neutral' };
    default:
      return { label: status, tone: 'neutral' };
  }
}

function resolveRmaStatusMeta(status: string): {
  label: string;
  tone: RecentQueueItem['statusTone'];
} {
  switch (status) {
    case RmaStatus.RMA_REQUESTED:
    case 'REQUESTED':
      return { label: 'Chờ duyệt RMA', tone: 'amber' };
    case RmaStatus.RMA_APPROVED:
    case RmaStatus.INSTANT_2WAY_DISPATCHED:
    case RmaStatus.EXCHANGE_RESERVED:
      return { label: 'Đã duyệt đổi', tone: 'gold' };
    case RmaStatus.QC_INSPECTING:
    case RmaStatus.RETURN_IN_TRANSIT:
      return { label: 'Đang kiểm QC', tone: 'gold' };
    case RmaStatus.QC_PASSED:
    case RmaStatus.RMA_COMPLETED:
    case RmaStatus.EXCHANGE_SHIPPED:
      return { label: 'Hoàn tất RMA', tone: 'emerald' };
    case RmaStatus.QC_FAILED:
    case RmaStatus.RMA_REJECTED:
      return { label: 'Từ chối / Lỗi QC', tone: 'rose' };
    default:
      return { label: status, tone: 'neutral' };
  }
}

const RMA_REASON_VI: Record<RmaReasonCode, string> = {
  [RmaReasonCode.SAI_KICH_CO_CHAT]: 'Hơi chật',
  [RmaReasonCode.SAI_KICH_CO_RONG]: 'Hơi rộng',
  [RmaReasonCode.SAI_MAU_MO_TA]: 'Khác màu',
  [RmaReasonCode.LOI_SAN_XUAT]: 'Lỗi may',
  [RmaReasonCode.KHAC]: 'Lý do khác',
};

const RMA_TYPE_VI: Record<RmaType, string> = {
  [RmaType.SIZE_EXCHANGE]: 'Đổi size',
  [RmaType.COLOR_EXCHANGE]: 'Đổi màu',
  [RmaType.RETURN_REFUND]: 'Hoàn tiền',
  [RmaType.WARRANTY_REPAIR]: 'Bảo hành sửa chữa',
};

function classifyProductCategory(product: ProductSpuDto): string {
  const hay =
    `${product.categorySlug ?? ''} ${product.categoryName ?? ''} ${product.name ?? ''}`.toLowerCase();
  if (/(nuoc-hoa|nước hoa|perfume|edp|fragrance)/.test(hay)) return 'perfume';
  if (/(giay|giày|dep|dép|loafer|sneaker|sandal|shoe)/.test(hay)) return 'footwear';
  if (/(khoac|khoác|blazer|bomber|jacket|cardigan|coat|vest)/.test(hay)) return 'outerwear';
  if (/(quan|quần|jeans|denim|trouser|chino|short|pant)/.test(hay) && !/(lot|lót|boxer)/.test(hay)) return 'bottoms';
  if (/(phu-kien|phụ kiện|balo|tui|túi|vi-da|ví|that-lung|thắt lưng|non|nón|tat|tất|vo|vớ|boxer|belt|wallet|bag|cap|sock)/.test(hay)) return 'accessories';
  return 'mens_tops';
}

const CATEGORY_BUCKETS: ReadonlyArray<{
  key: string;
  label: string;
  lightColor: string;
  darkColor: string;
}> = [
  { key: 'mens_tops', label: 'Áo Nam', lightColor: '#111111', darkColor: '#F4F4F5' },
  { key: 'bottoms', label: 'Quần & Jeans', lightColor: '#B45309', darkColor: '#FBBF24' },
  { key: 'outerwear', label: 'Áo Khoác', lightColor: '#15803D', darkColor: '#34D399' },
  { key: 'footwear', label: 'Giày Dép', lightColor: '#1D4ED8', darkColor: '#60A5FA' },
  { key: 'perfume', label: 'Nước Hoa', lightColor: '#7C3AED', darkColor: '#C4B5FD' },
  { key: 'accessories', label: 'Phụ Kiện', lightColor: '#666660', darkColor: '#A1A1AA' },
];

function createScopedTimeoutSignal(
  parentSignal: AbortSignal,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void } {
  const scoped = new AbortController();
  const onParentAbort = () => {
    scoped.abort(parentSignal.reason);
  };
  if (parentSignal.aborted) {
    scoped.abort(parentSignal.reason);
  } else {
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    scoped.abort();
  }, timeoutMs);
  return {
    signal: scoped.signal,
    cleanup: () => {
      clearTimeout(timer);
      parentSignal.removeEventListener('abort', onParentAbort);
    },
  };
}

async function fetchWithDashboardSignal<T>(
  path: string,
  parentSignal: AbortSignal,
  timeoutMs = 12_000,
) {
  const { signal, cleanup } = createScopedTimeoutSignal(parentSignal, timeoutMs);
  try {
    return await adminFetch<T>(path, { signal, timeoutMs });
  } finally {
    cleanup();
  }
}

async function fetchPnlWithDashboardSignal(
  roles: readonly Role[],
  parentSignal: AbortSignal,
  timeoutMs = 12_000,
) {
  const { signal, cleanup } = createScopedTimeoutSignal(parentSignal, timeoutMs);
  try {
    return await fetchCanonicalBiPnlWaterfall(roles, {}, timeoutMs, signal);
  } finally {
    cleanup();
  }
}

export function DashboardOverviewTab({
  roles,
  userEmail,
  bffOnline,
  liveOverview,
  onNavigateTab,
  onOpenCopilot,
  refreshNonce,
  syncTick = 0,
  darkMode = false,
  pendingCskhCount = 0,
  onLiveBadgesChange,
}: DashboardOverviewTabProps) {
  const [orders, setOrders] = useState<OrderDTO[]>([]);
  const [pnlWaterfall, setPnlWaterfall] =
    useState<BiPnlWaterfallResponseDto | null>(null);
  const [rmas, setRmas] = useState<RmaRequestDTO[]>([]);
  const [products, setProducts] = useState<ProductSpuDto[]>([]);
  const [stockLevels, setStockLevels] = useState<StockLevelAdminDto[]>([]);
  const [purchaseOrders, setPurchaseOrders] = useState<PurchaseOrderDTO[]>([]);
  const [users, setUsers] = useState<UserSummaryDto[]>([]);
  const [aiFunnel, setAiFunnel] = useState<AiFunnelSnapshot | null>(null);
  const [tryOnDemand, setTryOnDemand] =
    useState<TryOnDemandSummarySnapshot | null>(null);
  const [financialPulse, setFinancialPulse] =
    useState<DashboardFinancialPulseSnapshot>(() => ({
      monthLabel: getCurrentVnMonthMeta().monthLabel,
      monthNetRevenueVnd: 0,
      monthValidOrders: 0,
      monthInboundCompletedVnd: 0,
      inventoryValuationVnd: 0,
      monthCashInVnd: 0,
      monthCashOutVnd: 0,
      monthNetCashflowVnd: 0,
    }));

  const [loading, setLoading] = useState(true);
  const [lastUpdatedLabel, setLastUpdatedLabel] = useState<string>(() =>
    formatClock(new Date()),
  );
  const [timeframe, setTimeframe] = useState<TimeframeKey>('7d');
  const [approvingRmaId, setApprovingRmaId] = useState<string | null>(null);
  const [freshQueueIds, setFreshQueueIds] = useState<Set<string>>(
    () => new Set(),
  );
  const prevQueueIdsRef = useRef<Set<string>>(new Set());
  const hasLoadedOnceRef = useRef(false);
  const dashboardAbortRef = useRef<AbortController | null>(null);
  const dashboardInFlightRef = useRef(false);
  const lastDashboardSyncAtRef = useRef<number>(0);

  const canReadOrders = hasAdminPermission(roles, Permission.ORDER_READ);
  const canManageRma = hasAdminPermission(roles, Permission.ORDER_RMA_MANAGE);
  const canReadCatalog = hasAdminPermission(roles, Permission.CATALOG_PRODUCT_READ);
  const canReadInventory = hasAdminPermission(
    roles,
    Permission.INVENTORY_STOCK_READ,
  );
  const canReadPo = hasAdminPermission(roles, Permission.INVENTORY_PO_READ);
  const canReadAiFunnel =
    hasAdminPermission(roles, Permission.ADMIN_AUDIT_READ) ||
    hasAdminPermission(roles, Permission.TRYON_SIGNALS_READ) ||
    hasAdminPermission(roles, Permission.INVENTORY_STOCK_READ);
  const canReadTryOn = hasAdminPermission(roles, Permission.TRYON_SIGNALS_READ);
  const canReadUsers =
    roles.includes(Role.SUPER_ADMIN) &&
    hasAdminPermission(roles, Permission.ADMIN_RBAC_MANAGE);
  const canReadInboundPulse =
    (roles.includes(Role.SUPER_ADMIN) ||
      roles.includes(Role.WAREHOUSE_MANAGER)) &&
    canReadPo;
  const canReadCashflowPulse = canAccessAdminTab(roles, 'cashflow-ledger');

  // Hydrate real-data monthly financial pulse strip (zero fake/fallback numbers)
  useEffect(() => {
    let cancelled = false;
    const { monthKey, monthLabel } = getCurrentVnMonthMeta();
    void Promise.all([
      canAccessAdminTab(roles, 'analytics-bi')
        ? adminFetch<unknown>(
            '/api/v1/admin/reports/revenue-timeline?granularity=month',
            { timeoutMs: 12_000 },
          )
        : Promise.resolve(null),
      canReadInboundPulse
        ? adminFetch<unknown>(
            '/api/v1/admin/reports/inbound-timeline?granularity=month',
            { timeoutMs: 12_000 },
          )
        : Promise.resolve(null),
      canReadCashflowPulse
        ? adminFetch<unknown>(
            '/api/v1/admin/reports/cashflow-ledger?granularity=month',
            { timeoutMs: 12_000 },
          )
        : Promise.resolve(null),
    ]).then(([revRes, inbRes, cfRes]) => {
      if (cancelled) return;
      const revData = revRes?.ok ? unwrapReportPayload(revRes.data) : null;
      const inbData = inbRes?.ok ? unwrapReportPayload(inbRes.data) : null;
      const cfData = cfRes?.ok ? unwrapReportPayload(cfRes.data) : null;

      const findMonthBucket = (
        payload: Record<string, unknown> | null,
      ): Record<string, unknown> | null => {
        if (!payload || !Array.isArray(payload.series)) return null;
        return (
          (payload.series as Array<Record<string, unknown>>).find(
            (b) => String(b.bucketKey ?? '') === monthKey,
          ) ?? null
        );
      };

      const revBucket = findMonthBucket(revData);
      const revKpis = (revData?.kpis as Record<string, unknown> | undefined) ?? {};
      const inbBucket = findMonthBucket(inbData);
      const inbKpis = (inbData?.kpis as Record<string, unknown> | undefined) ?? {};
      const cfBucket = findMonthBucket(cfData);
      const cfKpis = (cfData?.kpis as Record<string, unknown> | undefined) ?? {};

      setFinancialPulse({
        monthLabel,
        monthNetRevenueVnd: Number(
          revBucket?.netRevenueVnd ?? revKpis.netRevenueVnd ?? 0,
        ) || 0,
        monthValidOrders: Number(
          revBucket?.validOrderCount ?? revKpis.validOrderCount ?? 0,
        ) || 0,
        monthInboundCompletedVnd: Number(
          inbBucket?.completedInboundVnd ?? inbKpis.completedInboundVnd ?? 0,
        ) || 0,
        inventoryValuationVnd: Number(inbKpis.inventoryValuationVnd ?? 0) || 0,
        monthCashInVnd: Number(
          cfBucket?.cashInVnd ?? cfKpis.totalCashInVnd ?? 0,
        ) || 0,
        monthCashOutVnd: Number(
          cfBucket?.cashOutVnd ?? cfKpis.totalCashOutVnd ?? 0,
        ) || 0,
        monthNetCashflowVnd: Number(
          cfBucket?.netCashflowVnd ?? cfKpis.netCashflowVnd ?? 0,
        ) || 0,
      });
    });
    return () => {
      cancelled = true;
    };
  }, [
    roles,
    canReadInboundPulse,
    canReadCashflowPulse,
    refreshNonce,
    syncTick,
  ]);

  const loadDashboardData = useCallback(
    async (silent = false) => {
      if (
        silent &&
        ((typeof document !== 'undefined' &&
          document.visibilityState === 'hidden') ||
          dashboardInFlightRef.current)
      ) {
        return;
      }

      dashboardAbortRef.current?.abort();
      const abortController = new AbortController();
      dashboardAbortRef.current = abortController;
      dashboardInFlightRef.current = true;
      const { signal } = abortController;
      lastDashboardSyncAtRef.current = Date.now();

      if (!silent) {
        setLoading(true);
      }

      try {
        const [
          pnlRes,
          ordersRes,
          rmaRes,
          productsRes,
          stockRes,
          poRes,
          funnelRes,
          tryOnRes,
          usersRes,
        ] = await Promise.all([
          fetchPnlWithDashboardSignal(roles, signal, 12_000),
          canReadOrders
            ? fetchWithDashboardSignal<unknown>('/api/v1/admin/orders', signal)
            : null,
          canReadOrders
            ? fetchWithDashboardSignal<unknown>('/api/v1/admin/rma', signal)
            : null,
          canReadCatalog
            ? fetchWithDashboardSignal<unknown>(
                '/api/v1/admin/products?limit=200&pageSize=200',
                signal,
              )
            : null,
          canReadInventory
            ? fetchWithDashboardSignal<unknown>(
                '/api/v1/admin/inventory/stock-levels?limit=2500',
                signal,
              )
            : null,
          canReadPo
            ? fetchWithDashboardSignal<unknown>(
                '/api/v1/admin/procurement/purchase-orders',
                signal,
              )
            : null,
          canReadAiFunnel
            ? fetchWithDashboardSignal<AiFunnelSnapshot>(
                '/api/v1/admin/ops/ai-funnel',
                signal,
                12_000,
              )
            : null,
          canReadTryOn
            ? fetchWithDashboardSignal<TryOnDemandSummarySnapshot>(
                '/api/v1/admin/tryon/demand-summary',
                signal,
                10_000,
              )
            : null,
          canReadUsers
            ? fetchWithDashboardSignal<unknown>('/api/v1/admin/users', signal)
            : null,
        ]);

        if (signal.aborted || dashboardAbortRef.current !== abortController) {
          return;
        }

        if (pnlRes?.ok && pnlRes.data) setPnlWaterfall(pnlRes.data);
        if (ordersRes?.ok) setOrders(extractList<OrderDTO>(ordersRes.data));
        if (rmaRes?.ok) setRmas(extractList<RmaRequestDTO>(rmaRes.data));
        if (productsRes?.ok)
          setProducts(extractList<ProductSpuDto>(productsRes.data));
        if (stockRes?.ok)
          setStockLevels(extractList<StockLevelAdminDto>(stockRes.data));
        if (poRes?.ok)
          setPurchaseOrders(extractList<PurchaseOrderDTO>(poRes.data));
        if (funnelRes?.ok && funnelRes.data) setAiFunnel(funnelRes.data);
        if (tryOnRes?.ok && tryOnRes.data) setTryOnDemand(tryOnRes.data);
        if (usersRes?.ok) setUsers(extractList<UserSummaryDto>(usersRes.data));

        setLastUpdatedLabel(formatClock(new Date()));
        hasLoadedOnceRef.current = true;
        setLoading(false);
      } finally {
        if (dashboardAbortRef.current === abortController) {
          dashboardAbortRef.current = null;
          dashboardInFlightRef.current = false;
        }
      }
    },
    [
      roles,
      canReadOrders,
      canReadCatalog,
      canReadInventory,
      canReadPo,
      canReadAiFunnel,
      canReadTryOn,
      canReadUsers,
    ],
  );

  // Abort any in-flight dashboard fetches immediately when switching tabs or unmounting
  useEffect(() => {
    return () => {
      dashboardAbortRef.current?.abort();
      dashboardAbortRef.current = null;
      dashboardInFlightRef.current = false;
    };
  }, []);

  useEffect(() => {
    void loadDashboardData(false);
  }, [loadDashboardData, refreshNonce]);

  useEffect(() => {
    if (syncTick <= 0 || dashboardInFlightRef.current) return;
    if (Date.now() - lastDashboardSyncAtRef.current < 55_000) {
      return;
    }
    void loadDashboardData(true);
  }, [loadDashboardData, syncTick]);

  // 60s background auto-sync on DashboardOverviewTab (eliminating 15s burst congestion):
  // - Pauses ONLY when `document.visibilityState === 'hidden'` (multi-window / DevTools /
  //   2-monitor operations stay live without window-focus gating).
  // - Skips overlapping ticks when a previous refresh wave is still in-flight.
  useEffect(() => {
    const pollTimer = window.setInterval(() => {
      if (
        (typeof document !== 'undefined' &&
          document.visibilityState === 'hidden') ||
        dashboardInFlightRef.current
      ) {
        return;
      }
      if (Date.now() - lastDashboardSyncAtRef.current < 55_000) {
        return;
      }
      void loadDashboardData(true);
    }, 60_000);

    return () => {
      window.clearInterval(pollTimer);
    };
  }, [loadDashboardData]);

  // Throttled (>= 60_000 ms) single refresh when browser tab returns to `'visible'`
  useEffect(() => {
    if (typeof document === 'undefined') {
      return undefined;
    }
    const handleVisibilityChange = () => {
      if (
        document.visibilityState !== 'visible' ||
        dashboardInFlightRef.current
      ) {
        return;
      }
      if (Date.now() - lastDashboardSyncAtRef.current < 60_000) {
        return;
      }
      void loadDashboardData(true);
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [loadDashboardData]);

  // Derived operational KPIs
  const metrics = useMemo(() => {
    const pnlTotalOrders = pnlWaterfall
      ? pnlWaterfall.totalValidOrders + pnlWaterfall.excludedNonRevenueOrders
      : 0;
    const totalOrders = Math.max(
      orders.length,
      pnlTotalOrders,
      aiFunnel?.orders?.totalOrders ?? 0,
    );
    const completedOrders = orders.filter(
      (o) =>
        o.status === OrderStatus.DELIVERED ||
        o.status === OrderStatus.COMPLETED,
    ).length;
    const activeInProgressOrders = orders.filter(
      (o) =>
        o.status === OrderStatus.PENDING_RESERVATION ||
        o.status === OrderStatus.AWAITING_PAYMENT ||
        o.status === OrderStatus.CONFIRMED ||
        o.status === OrderStatus.PACKING ||
        o.status === OrderStatus.SHIPPED,
    ).length;
    const pendingOrdersCount = orders.filter(
      (o) =>
        o.status === OrderStatus.PENDING_RESERVATION ||
        o.status === OrderStatus.AWAITING_PAYMENT ||
        o.status === OrderStatus.CONFIRMED ||
        o.status === OrderStatus.PACKING ||
        o.status === OrderStatus.LATE_PAYMENT_NEEDS_REFUND,
    ).length;
    const latePaymentOrders = orders.filter(
      (o) => o.status === OrderStatus.LATE_PAYMENT_NEEDS_REFUND,
    ).length;
    const cancelledOrders = orders.filter(
      (o) =>
        o.status === OrderStatus.CANCELLED ||
        o.status === OrderStatus.FAILED_OUT_OF_STOCK,
    ).length;

    // Unified Single-Source SQL P&L GMV (/api/v1/admin/bi/pnl-waterfall with graceful fallback)
    const validGmvStatuses = new Set<OrderStatus>([
      OrderStatus.CONFIRMED,
      OrderStatus.PACKING,
      OrderStatus.SHIPPED,
      OrderStatus.DELIVERED,
      OrderStatus.COMPLETED,
    ]);
    const gmvFromOrders = orders
      .filter((o) => validGmvStatuses.has(o.status))
      .reduce((sum, o) => sum + (Number(o.totalAmountVnd) || 0), 0);
    const totalRevenueVnd =
      pnlWaterfall !== null
        ? pnlWaterfall.gmvVnd
        : gmvFromOrders > 0
          ? gmvFromOrders
          : Number(
              aiFunnel?.payments?.totalPaidVnd ??
                liveOverview?.liveMetrics?.totalRevenueVnd ??
                0,
            );
    const netRevenueVnd =
      pnlWaterfall !== null ? pnlWaterfall.netRevenueVnd : totalRevenueVnd;

    const openRmaCount = rmas.filter(
      (r) =>
        r.status !== RmaStatus.RMA_COMPLETED &&
        r.status !== RmaStatus.RMA_REJECTED,
    ).length;
    const totalRmas = Math.max(rmas.length, aiFunnel?.orders?.totalRmas ?? 0);

    const sqlTotalOrders = Number(aiFunnel?.orders?.totalOrders ?? 0);
    const sqlDeliveredOrders = Number(aiFunnel?.orders?.deliveredOrders ?? 0);
    const orderCompletionPct =
      sqlTotalOrders > 0 && sqlTotalOrders >= orders.length && sqlDeliveredOrders > 0
        ? Math.min(100, Math.round((sqlDeliveredOrders / sqlTotalOrders) * 100))
        : orders.length > 0
          ? Math.min(100, Math.round((completedOrders / orders.length) * 100))
          : totalOrders > 0
            ? Math.min(100, Math.round((sqlDeliveredOrders / totalOrders) * 100))
            : 0;
    const slaCompletionPct =
      totalOrders > 0
        ? Math.max(
            0,
            Math.min(
              100,
              Math.round(
                ((totalOrders - cancelledOrders - latePaymentOrders) /
                  totalOrders) *
                  100,
              ),
            ),
          )
        : 100;

    // Try-On & AI metrics
    const demandTryOns =
      tryOnDemand?.signalCounts?.THU_THANH_CONG ??
      (tryOnDemand?.items ?? []).reduce(
        (sum, it) => sum + (Number(it.tryOnSessions) || 0),
        0,
      );
    const funnelTryOns =
      aiFunnel?.tryon?.completedSessions ??
      aiFunnel?.tryon?.totalSessions ??
      aiFunnel?.funnel?.tryOnCompleted ??
      0;
    const tryOnSessions = Math.max(demandTryOns, funnelTryOns);

    const demandAtc =
      tryOnDemand?.signalCounts?.THEM_GIO_SAU_THU ??
      (tryOnDemand?.items ?? []).reduce(
        (sum, it) => sum + (Number(it.addToCartCount) || 0),
        0,
      );
    const funnelAtc =
      aiFunnel?.tryon?.addToCartAfterTryonCount ??
      aiFunnel?.tryon?.addToCartAfterTryOnSignals ??
      aiFunnel?.funnel?.addToCartAfterTryOn ??
      0;
    const addToCartAfterTryOn = Math.max(demandAtc, funnelAtc);

    const tryOnToCartRatePct =
      typeof tryOnDemand?.tryOnToCartRatePct === 'number'
        ? Math.round(tryOnDemand.tryOnToCartRatePct)
        : typeof tryOnDemand?.tryOnToCartRate === 'number'
          ? Math.round(tryOnDemand.tryOnToCartRate * 100)
          : tryOnSessions > 0
            ? Math.round((addToCartAfterTryOn / tryOnSessions) * 100)
            : 0;

    const cacheHitPct = Math.round(
      aiFunnel?.cacheHitSavingsPct ??
        aiFunnel?.tryon?.cacheHitSavingsPct ??
        aiFunnel?.tryon?.cacheHitRatePct ??
        0,
    );

    // Inventory metrics (aggregate by distinct skuId across warehouses to match /v1/inventory/ops/summary)
    let outOfStockCount = 0;
    let lowStockCount = 0;
    let healthyStockCount = 0;
    let totalAvailableUnits = 0;
    let distinctSkuCount = 0;
    const warehouseCodes = new Set<string>();

    if (stockLevels.length > 0) {
      const bySku = new Map<string, { avail: number; threshold: number }>();
      for (const row of stockLevels) {
        warehouseCodes.add(row.warehouseCode);
        const qty = Math.max(0, Number(row.availableQty) || 0);
        totalAvailableUnits += qty;
        const rowThreshold =
          typeof row.safetyThreshold === 'number' && row.safetyThreshold >= 0
            ? row.safetyThreshold
            : 3;
        const existing = bySku.get(row.skuId);
        if (existing) {
          existing.avail += qty;
          existing.threshold = Math.min(existing.threshold, rowThreshold);
        } else {
          bySku.set(row.skuId, { avail: qty, threshold: rowThreshold });
        }
      }
      distinctSkuCount = bySku.size;
      for (const agg of bySku.values()) {
        if (agg.avail <= 0) {
          outOfStockCount += 1;
        } else if (agg.avail <= agg.threshold) {
          lowStockCount += 1;
        } else {
          healthyStockCount += 1;
        }
      }
    } else if (products.length > 0) {
      for (const p of products) {
        for (const v of p.variants ?? []) {
          for (const sku of v.skus ?? []) {
            if (!sku.inStock) outOfStockCount += 1;
            else healthyStockCount += 1;
          }
        }
      }
    } else if (aiFunnel?.inventory) {
      outOfStockCount = Number(aiFunnel.inventory.outOfStockCount ?? 0);
      lowStockCount = Number(aiFunnel.inventory.lowStockCount ?? 0);
    }

    const totalSkuRows =
      distinctSkuCount > 0
        ? distinctSkuCount
        : outOfStockCount + lowStockCount + healthyStockCount;

    // Procurement & IAM metrics
    const totalPos = purchaseOrders.length;
    const openPos = purchaseOrders.filter(
      (po) =>
        po.status !== PurchaseOrderStatus.HOAN_TAT &&
        po.status !== PurchaseOrderStatus.DA_HUY &&
        po.status !== PurchaseOrderStatus.CANCELLED,
    ).length;
    const aiDraftPos = Math.max(
      purchaseOrders.filter((po) => po.status === PurchaseOrderStatus.NHAP_AI)
        .length,
      Number(aiFunnel?.inventory?.pendingAiDraftPosCount ?? 0),
    );
    const totalUsers = users.length;
    const internalStaffCount = users.filter((u) =>
      u.roles.some(
        (r) =>
          r === Role.SUPER_ADMIN ||
          r === Role.CATALOG_AI_OPERATOR ||
          r === Role.WAREHOUSE_MANAGER ||
          r === Role.ORDER_STAFF,
      ),
    ).length;

    const servicesTotal = liveOverview?.ledger.modules.length ?? 11;
    const servicesReady = liveOverview
      ? liveOverview.ledger.modules.filter((m) => m.status === 'active').length
      : bffOnline
        ? servicesTotal
        : 0;

    const rmaRatePct =
      totalOrders > 0 ? Number(((totalRmas / totalOrders) * 100).toFixed(1)) : 0;

    return {
      totalOrders,
      completedOrders: Math.max(completedOrders, sqlDeliveredOrders),
      activeInProgressOrders,
      pendingOrdersCount,
      latePaymentOrders,
      cancelledOrders,
      totalRevenueVnd,
      netRevenueVnd,
      openRmaCount,
      totalRmas,
      orderCompletionPct,
      slaCompletionPct,
      rmaRatePct,
      tryOnSessions,
      addToCartAfterTryOn,
      tryOnToCartRatePct,
      cacheHitPct,
      outOfStockCount,
      lowStockCount,
      healthyStockCount,
      totalSkuRows,
      totalAvailableUnits,
      warehouseCount: warehouseCodes.size || 3,
      totalPos,
      openPos,
      aiDraftPos,
      totalUsers,
      internalStaffCount,
      servicesReady,
      servicesTotal,
    };
  }, [
    orders,
    pnlWaterfall,
    rmas,
    products,
    stockLevels,
    purchaseOrders,
    users,
    aiFunnel,
    tryOnDemand,
    liveOverview,
    bffOnline,
  ]);

  // Bubble live badge counts up to shell sidebar & notification popover
  useEffect(() => {
    if (!onLiveBadgesChange) return;
    onLiveBadgesChange({
      pendingOrdersRma: metrics.pendingOrdersCount + metrics.openRmaCount,
      lowStockCount: metrics.lowStockCount + metrics.outOfStockCount,
      openPoCount: metrics.openPos,
      servicesReady: metrics.servicesReady,
      servicesTotal: metrics.servicesTotal,
    });
  }, [
    onLiveBadgesChange,
    metrics.pendingOrdersCount,
    metrics.openRmaCount,
    metrics.lowStockCount,
    metrics.outOfStockCount,
    metrics.openPos,
    metrics.servicesReady,
    metrics.servicesTotal,
  ]);

  // Build real timeframe buckets for Combo Growth Chart & KPI mini sparklines
  const chartBuckets = useMemo<ActivityBucket[]>(() => {
    const now = new Date();
    let daysCount = timeframe === '7d' ? 7 : timeframe === '14d' ? 14 : 10;

    const orderDateMap = new Map<string, { count: number; rev: number }>();
    const dailyTryOns = tryOnDemand?.dailyTryOns ?? {};
    let earliestTs = now.getTime();

    const validRevenueStatuses = new Set<OrderStatus>([
      OrderStatus.CONFIRMED,
      OrderStatus.PACKING,
      OrderStatus.SHIPPED,
      OrderStatus.DELIVERED,
      OrderStatus.COMPLETED,
    ]);

    if (pnlWaterfall && pnlWaterfall.dailySeries.length > 0) {
      for (const pt of pnlWaterfall.dailySeries) {
        const key = pt.date.slice(0, 10);
        const dt = new Date(`${key}T00:00:00Z`);
        if (!Number.isNaN(dt.getTime()) && dt.getTime() < earliestTs) {
          earliestTs = dt.getTime();
        }
        orderDateMap.set(key, {
          count: pt.validOrderCount,
          rev: pt.gmvVnd,
        });
      }
    } else {
      for (const o of orders) {
        const dt = new Date(o.createdAt);
        if (Number.isNaN(dt.getTime())) continue;
        if (dt.getTime() < earliestTs) earliestTs = dt.getTime();
        const key = toDayKey(dt);
        const curr = orderDateMap.get(key) ?? { count: 0, rev: 0 };
        curr.count += 1;
        if (validRevenueStatuses.has(o.status)) {
          curr.rev += Number(o.totalAmountVnd) || 0;
        }
        orderDateMap.set(key, curr);
      }
    }

    for (const day of Object.keys(dailyTryOns)) {
      const parsed = Date.parse(day);
      if (!Number.isNaN(parsed)) {
        earliestTs = Math.min(earliestTs, parsed);
      }
    }

    if (timeframe === 'all') {
      const spanDays = Math.ceil((now.getTime() - earliestTs) / 86_400_000) + 1;
      daysCount = Math.max(7, Math.min(21, spanDays));
    }

    const keys: string[] = [];
    for (let i = daysCount - 1; i >= 0; i -= 1) {
      const d = new Date(now);
      d.setHours(0, 0, 0, 0);
      d.setDate(d.getDate() - i);
      keys.push(toDayKey(d));
    }

    return keys.map((key) => {
      const o = orderDateMap.get(key) ?? { count: 0, rev: 0 };

      return {
        key,
        label: formatDayLabel(key),
        fullDate: key,
        orderCount: o.count,
        revenueVnd: o.rev,
        aiActivity: dailyTryOns[key] ?? 0,
      };
    });
  }, [orders, pnlWaterfall, tryOnDemand, timeframe]);

  // 7-bar sparkline values for Card 1
  const miniBarHeights = useMemo(() => {
    const slice = chartBuckets.slice(-7);
    const maxVal = Math.max(
      ...slice.map((b) => Math.max(b.orderCount, b.aiActivity > 0 ? 0.5 : 0)),
      1,
    );
    return slice.map((b) => {
      const score = b.orderCount > 0 ? b.orderCount : b.aiActivity > 0 ? 0.35 : 0.12;
      return Math.max(16, Math.round((score / maxVal) * 100));
    });
  }, [chartBuckets]);

  // Combined recent Orders & RMA queue for Row 3 Right
  const recentQueue = useMemo<RecentQueueItem[]>(() => {
    const orderItems: RecentQueueItem[] = orders.map((o) => {
      const statusMeta = resolveOrderStatusMeta(o.status);
      const firstItem = o.items?.[0];
      const itemTitle = firstItem
        ? `${firstItem.productName}${o.items.length > 1 ? ` (+${o.items.length - 1})` : ''}`
        : o.shippingAddress?.recipientName || 'Đơn hàng Atelier';
      return {
        id: `order-${o.id}`,
        kind: 'ORDER',
        code: o.orderCode,
        title: itemTitle,
        subtitle: `${o.shippingAddress?.recipientName || o.customerEmail || 'Khách Atelier'} · ${formatShortDateTime(o.createdAt)}`,
        createdAt: o.createdAt,
        metricLabel: formatVnd(o.totalAmountVnd),
        statusLabel: statusMeta.label,
        statusTone: statusMeta.tone,
        canQuickApproveRma: false,
      };
    });

    const rmaItems: RecentQueueItem[] = rmas.map((r) => {
      const statusMeta = resolveRmaStatusMeta(r.status);
      const isPendingApproval =
        r.status === RmaStatus.RMA_REQUESTED ||
        (r.status as string) === 'REQUESTED';
      return {
        id: `rma-${r.id}`,
        kind: 'RMA',
        code: r.rmaCode,
        title: `${RMA_TYPE_VI[r.type] ?? r.type} · ${RMA_REASON_VI[r.reasonCode] ?? r.reasonCode}`,
        subtitle: `Đơn ${r.orderCode || r.orderId.slice(0, 10)} · SL ${r.qty} · ${formatShortDateTime(r.createdAt)}`,
        createdAt: r.createdAt,
        metricLabel:
          r.refundAmountVnd && r.refundAmountVnd > 0
            ? formatVnd(r.refundAmountVnd)
            : r.exchangeMode === 'INSTANT_2WAY'
              ? 'Đổi 2 chiều'
              : 'Kiểm định QC',
        statusLabel: statusMeta.label,
        statusTone: statusMeta.tone,
        canQuickApproveRma: isPendingApproval && canManageRma,
        rmaId: r.id,
        rmaCode: r.rmaCode,
      };
    });

    // Prioritize pending RMA approvals & late-payment alerts, then newest chronologically
    return [...rmaItems, ...orderItems].sort((a, b) => {
      if (a.canQuickApproveRma !== b.canQuickApproveRma) {
        return a.canQuickApproveRma ? -1 : 1;
      }
      if ((a.statusTone === 'rose') !== (b.statusTone === 'rose')) {
        return a.statusTone === 'rose' ? -1 : 1;
      }
      return (
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      );
    });
  }, [orders, rmas, canManageRma]);

  const recentQueuePag = usePagination(recentQueue, {
    defaultPageSize: 6,
    pageSizeOptions: [6, 10, 20, 50],
    resetDeps: [timeframe],
  });

  // Category Donut slices from live products
  const categorySlices = useMemo<CategorySlice[]>(() => {
    const counts = new Map<string, number>();
    for (const bucket of CATEGORY_BUCKETS) {
      counts.set(bucket.key, 0);
    }
    for (const product of products) {
      const bucketKey = classifyProductCategory(product);
      counts.set(bucketKey, (counts.get(bucketKey) ?? 0) + 1);
    }

    const total = products.length;
    return CATEGORY_BUCKETS.map((bucket) => {
      const count = counts.get(bucket.key) ?? 0;
      return {
        key: bucket.key,
        label: bucket.label,
        count,
        pct: total > 0 ? Math.round((count / total) * 100) : 0,
        color: darkMode ? bucket.darkColor : bucket.lightColor,
      };
    });
  }, [products, darkMode]);

  const handleQuickApproveRma = async (rmaId: string, rmaCode: string) => {
    setApprovingRmaId(rmaId);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/rma/${encodeURIComponent(rmaId)}/approve`,
      { method: 'POST', body: JSON.stringify({}) },
    );
    if (res.ok) {
      emitPortalToast({
        kind: 'success',
        title: 'DUYỆT NHANH RMA',
        message: `Đã duyệt nhanh phiếu ${rmaCode} từ bảng điều hành tổng quan.`,
      });
      await loadDashboardData();
    } else {
      emitPortalToast({
        kind: 'error',
        title: 'DUYỆT RMA THẤT BẠI',
        message: res.error?.message || `Không thể duyệt phiếu ${rmaCode}.`,
      });
    }
    setApprovingRmaId(null);
  };

  // Detect newly arrived queue items during live sync for 1.5s Champagne border flash
  useEffect(() => {
    const nextIds = new Set(recentQueue.map((item) => item.id));
    if (prevQueueIdsRef.current.size > 0) {
      const newlyAdded = new Set<string>();
      for (const id of nextIds) {
        if (!prevQueueIdsRef.current.has(id)) {
          newlyAdded.add(id);
        }
      }
      if (newlyAdded.size > 0) {
        setFreshQueueIds(newlyAdded);
        const timer = window.setTimeout(() => {
          setFreshQueueIds(new Set());
        }, 1600);
        prevQueueIdsRef.current = nextIds;
        return () => window.clearTimeout(timer);
      }
    }
    prevQueueIdsRef.current = nextIds;
    return undefined;
  }, [recentQueue]);

  // Derived data for LiveChartPrimitives (zero random jitter, 100% real API metrics)
  const tryOnCurveValues = useMemo(
    () => chartBuckets.slice(-7).map((b) => b.aiActivity),
    [chartBuckets],
  );

  const comboChartPoints = useMemo(
    () =>
      chartBuckets.map((b) => ({
        label: b.label,
        tooltipLabel: `Ngày ${b.label} (${b.fullDate})`,
        barValue: b.orderCount,
        lineValue: b.aiActivity,
        metaLabel:
          b.revenueVnd > 0 ? `Doanh thu: ${formatVnd(b.revenueVnd)}` : undefined,
      })),
    [chartBuckets],
  );

  const donutChartSegments = useMemo(
    () =>
      categorySlices.map((s) => ({
        id: s.key,
        label: s.label,
        value: s.count,
        sharePct: s.pct,
        color: s.color,
        unitLabel: 'mẫu',
      })),
    [categorySlices],
  );

  // Order status bar distribution for Row 4 Right
  const statusBar = useMemo(() => {
    const done = metrics.completedOrders;
    const processing = metrics.activeInProgressOrders;
    const alerts = metrics.openRmaCount + metrics.latePaymentOrders;
    const sum = done + processing + alerts;

    if (sum === 0) {
      return {
        done: 0,
        processing: 0,
        alerts: 0,
        donePct: 0,
        processingPct: 0,
        alertsPct: 0,
      };
    }

    const donePct = Math.round((done / sum) * 100);
    const processingPct = Math.round((processing / sum) * 100);
    const alertsPct = alerts > 0 ? Math.max(0, 100 - donePct - processingPct) : 0;

    return {
      done,
      processing,
      alerts,
      donePct,
      processingPct,
      alertsPct,
    };
  }, [
    metrics.completedOrders,
    metrics.activeInProgressOrders,
    metrics.openRmaCount,
    metrics.latePaymentOrders,
  ]);

  // Modern Retail Ops semantic theme tokens (Crisp Light #F6F6F7/#FFFFFF & Dark #0F1012/#17181C)
  const ui = darkMode
    ? {
        card: 'border-[var(--adm-border)] bg-[var(--adm-surface)] shadow-sm',
        cardInteractive:
          'border-[var(--adm-border)] bg-[var(--adm-surface)] hover:border-[var(--adm-border-strong)] shadow-sm',
        subCard: 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)]',
        divider: 'border-[var(--adm-border)]',
        heading: 'text-[var(--adm-text)]',
        body: 'text-zinc-300',
        muted: 'text-[var(--adm-text-muted)]',
        goldText: 'text-[var(--adm-text)]',
        iconBox:
          'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]',
        pillGold: 'border-white/20 bg-white/10 text-[#F4F4F5]',
        pillEmerald: 'border-emerald-500/35 bg-emerald-950/60 text-emerald-300',
        pillAmber: 'border-amber-500/35 bg-amber-950/60 text-amber-300',
        pillRose: 'border-rose-500/35 bg-rose-950/60 text-rose-300',
        pillNeutral:
          'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]',
        tabActive:
          'bg-[var(--adm-text)] text-[var(--adm-surface)] font-semibold',
        tabIdle:
          'border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)] hover:border-[var(--adm-border-strong)] hover:text-[var(--adm-text)]',
        chartGrid: 'rgba(255, 255, 255, 0.09)',
        chartAxis: '#A1A1AA',
        ringTrack: 'rgba(255, 255, 255, 0.12)',
        tooltipBg: 'border-white/20 bg-[#17181C]/95 text-[#F4F4F5]',
      }
    : {
        card: 'border-[var(--adm-border)] bg-[var(--adm-surface)] shadow-2xs',
        cardInteractive:
          'border-[var(--adm-border)] bg-[var(--adm-surface)] hover:border-[var(--adm-border-strong)] shadow-2xs hover:shadow-xs',
        subCard: 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)]',
        divider: 'border-[var(--adm-border)]',
        heading: 'text-[var(--adm-text)]',
        body: 'text-zinc-700',
        muted: 'text-[var(--adm-text-muted)]',
        goldText: 'text-[var(--adm-text)]',
        iconBox:
          'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]',
        pillGold: 'border-[#D4D4D0] bg-[#F6F6F5] text-[#111111]',
        pillEmerald: 'border-[#15803D]/30 bg-[#ECFDF5] text-[#15803D]',
        pillAmber: 'border-[#B45309]/30 bg-[#FFFBEB] text-[#B45309]',
        pillRose: 'border-[#C81E1E]/30 bg-[#FEF2F2] text-[#C81E1E]',
        pillNeutral:
          'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]',
        tabActive: 'bg-[#111111] text-white font-semibold',
        tabIdle:
          'border border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text-muted)] hover:border-[var(--adm-border-strong)] hover:text-[var(--adm-text)]',
        chartGrid: 'rgba(17, 17, 17, 0.08)',
        chartAxis: '#666660',
        ringTrack: 'rgba(17, 17, 17, 0.10)',
        tooltipBg: 'border-[#111111]/20 bg-[#111111] text-white',
      };

  const pillClassByTone = (tone: RecentQueueItem['statusTone']): string => {
    switch (tone) {
      case 'emerald':
        return ui.pillEmerald;
      case 'gold':
        return ui.pillGold;
      case 'amber':
        return ui.pillAmber;
      case 'rose':
        return ui.pillRose;
      default:
        return ui.pillNeutral;
    }
  };

  const primaryCtaTarget: AdminTabKey = canAccessAdminTab(roles, 'orders')
    ? 'orders'
    : 'catalog';
  const primaryCtaCount =
    primaryCtaTarget === 'orders'
      ? metrics.totalOrders + metrics.totalRmas
      : products.length;
  const primaryCtaLabel =
    primaryCtaTarget === 'orders'
      ? `+ Quản lý Đơn & Đổi trả (${primaryCtaCount})`
      : `+ Quản lý Danh mục (${primaryCtaCount})`;

  const periodOrderTotal = chartBuckets.reduce((s, b) => s + b.orderCount, 0);
  const periodRevenueTotal = chartBuckets.reduce((s, b) => s + b.revenueVnd, 0);

  return (
    <div data-testid="dashboard-overview-tab" className="space-y-5">
      {/* ROW 1 — Modern Retail Ops Control Center Banner */}
      <section
        data-testid="dashboard-welcome-banner"
        className="relative overflow-hidden rounded-xl border border-white/10 bg-[#111214] px-6 py-5 text-white shadow-sm"
      >
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 overflow-hidden rounded-xl"
        >
          <div className="pointer-events-none absolute right-0 top-0 h-48 w-48 rounded-full bg-white/[0.04] blur-3xl" />
          <div className="pointer-events-none absolute bottom-0 left-1/3 h-36 w-64 rounded-full bg-white/[0.03] blur-3xl" />
        </div>

        <div className="relative flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="min-w-0 space-y-1.5">
            <div className="flex flex-wrap items-center gap-2.5 text-[11px]">
              <span className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border border-white/15 bg-white/10 px-2.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-white">
                <span className="relative flex h-2 w-2 items-center justify-center">
                  {bffOnline ? (
                    <span
                      aria-hidden="true"
                      className="telemetry-anim telemetry-beacon-ring absolute inset-0 rounded-full bg-emerald-400/75"
                    />
                  ) : null}
                  <span
                    className={`relative h-1.5 w-1.5 rounded-full ${
                      bffOnline ? 'bg-emerald-400' : 'bg-amber-400'
                    }`}
                  />
                </span>
                BÀN TRỰC HÔM NAY
              </span>
              <span className="whitespace-nowrap font-mono text-[11px] tabular-nums text-zinc-400">
                Cập nhật lúc {lastUpdatedLabel}
              </span>
              {loading && !hasLoadedOnceRef.current ? (
                <span className="font-mono text-[10px] text-zinc-300">
                  · Đang đồng bộ dữ liệu...
                </span>
              ) : null}
            </div>

            <h2 className="text-xl font-semibold leading-snug tracking-tight text-white sm:text-2xl">
              Bàn Trực Ca Ngày — Việc cần xử lý &amp; dòng tiền thực hôm nay
            </h2>

            <p className="text-xs tabular-nums text-zinc-400">
              Phiên trực <span className="font-mono text-white">{userEmail}</span>{' '}
              · <AnimatedTelemetryNumber value={metrics.pendingOrdersCount} format="integer" /> đơn chờ xử lý ·{' '}
              <AnimatedTelemetryNumber value={metrics.openRmaCount} format="integer" /> phiếu đổi trả ·{' '}
              <AnimatedTelemetryNumber value={metrics.outOfStockCount + metrics.lowStockCount} format="integer" /> SKU sắp cạn
            </p>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={() => onNavigateTab(primaryCtaTarget)}
              className="inline-flex items-center gap-2 whitespace-nowrap rounded-lg bg-white px-4 py-2.5 text-xs font-semibold text-[#111111] shadow-xs transition-colors hover:bg-zinc-200"
            >
              <span>{primaryCtaLabel}</span>
            </button>

            <button
              type="button"
              onClick={onOpenCopilot}
              className="inline-flex items-center gap-2 whitespace-nowrap rounded-lg border border-white/20 bg-white/5 px-4 py-2.5 text-xs font-medium text-white transition-colors hover:border-white/40 hover:bg-white/10"
            >
              <SparklesIcon size={15} className="text-zinc-200" />
              <span>Trợ lý Ca Trực AI</span>
            </button>
          </div>
        </div>

        {/* 6 Shift Action Quick-Jump Cards */}
        <div
          data-testid="dashboard-shift-actions-strip"
          className="relative mt-4 grid grid-cols-1 gap-2.5 border-t border-white/10 pt-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6"
        >
          {(
            [
              {
                id: 'shift-pack-ship',
                label: 'Đơn chờ soạn & đóng gói',
                count: metrics.pendingOrdersCount,
                urgent: metrics.pendingOrdersCount > 0,
                tab: 'orders' as AdminTabKey,
                onJump: () => {
                  dispatchAdminNavigate({ tab: 'orders', subTab: 'ORDERS' });
                  onNavigateTab('orders');
                },
              },
              {
                id: 'shift-late-refund',
                label: 'Chuyển khoản trễ cần hoàn',
                count: metrics.latePaymentOrders,
                urgent: metrics.latePaymentOrders > 0,
                tab: 'orders' as AdminTabKey,
                onJump: () => {
                  dispatchAdminNavigate({
                    tab: 'orders',
                    subTab: 'ORDERS',
                    searchQuery: 'LATE_PAYMENT',
                  });
                  onNavigateTab('orders');
                },
              },
              {
                id: 'shift-pending-rma',
                label: 'Đổi trả & Bảo hành chờ duyệt',
                count: metrics.openRmaCount,
                urgent: metrics.openRmaCount > 0,
                tab: 'orders' as AdminTabKey,
                onJump: () => {
                  dispatchAdminNavigate({
                    tab: 'orders',
                    subTab: 'RMA',
                    focusRma: true,
                  });
                  onNavigateTab('orders');
                },
              },
              {
                id: 'shift-pending-cskh',
                label: 'Khách chờ CSKH hỗ trợ',
                count: pendingCskhCount,
                urgent: pendingCskhCount > 0,
                tab: 'chatbot-sessions' as AdminTabKey,
                onJump: () => onNavigateTab('chatbot-sessions'),
              },
              {
                id: 'shift-low-stock',
                label: 'SKU hết / tồn thấp',
                count: metrics.outOfStockCount + metrics.lowStockCount,
                urgent: metrics.outOfStockCount > 0,
                tab: 'inventory' as AdminTabKey,
                onJump: () => {
                  dispatchAdminNavigate({
                    tab: 'inventory',
                    stockFilter: 'LOW_OUT',
                  });
                  onNavigateTab('inventory');
                },
              },
              {
                id: 'shift-open-po',
                label: 'Đơn nhập PO chờ GRN',
                count: metrics.openPos,
                urgent: metrics.openPos > 0,
                tab: 'procurement' as AdminTabKey,
                onJump: () => onNavigateTab('procurement'),
              },
            ] as const
          ).map((act) => {
            const permitted = canAccessAdminTab(roles, act.tab);
            return (
              <button
                key={act.id}
                type="button"
                data-testid={act.id}
                disabled={!permitted}
                onClick={() => permitted && act.onJump()}
                className="flex items-center justify-between gap-2 rounded-xl border border-white/12 bg-white/[0.04] px-3.5 py-2.5 text-left text-xs transition-colors hover:border-white/30 hover:bg-white/[0.08] disabled:cursor-default disabled:opacity-55"
              >
                <span className="truncate text-zinc-200" title={act.label}>
                  {act.label}
                </span>
                <span
                  className={`shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 font-mono text-[11px] font-bold tabular-nums ${
                    act.urgent
                      ? 'bg-amber-400 text-[#111111]'
                      : 'bg-white/12 text-zinc-200'
                  }`}
                >
                  {act.count}
                </span>
              </button>
            );
          })}
        </div>
      </section>

      {/* ROW 1B — 1-Click Real-Data Financial Pulse Strip (Doanh Thu · Nhập Kho · Thu Chi) */}
      <section
        data-testid="dashboard-financial-pulse-strip"
        aria-label="Mạch tài chính thực tế trong tháng"
        className="grid grid-cols-1 gap-3.5 md:grid-cols-3"
      >
        <div
          className={`flex items-center justify-between gap-3 rounded-xl border px-4 py-3.5 ${ui.card}`}
        >
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--adm-text-muted)]">
              <AdminNavIcon tab="analytics-bi" size={14} className="shrink-0" />
              <span className="truncate">
                Doanh thu hàng thuần tháng này ({financialPulse.monthLabel})
              </span>
            </div>
            <p className="adm-tabular mt-1 font-mono text-xl font-bold tabular-nums">
              {formatVnd(financialPulse.monthNetRevenueVnd)}
            </p>
            <p className={`mt-0.5 truncate text-[11px] ${ui.muted}`}>
              {financialPulse.monthValidOrders} đơn hợp lệ đã ghi nhận
            </p>
          </div>
          {canAccessAdminTab(roles, 'analytics-bi') ? (
            <button
              type="button"
              data-testid="pulse-jump-analytics-bi"
              onClick={() => onNavigateTab('analytics-bi')}
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-1.5 text-xs font-semibold text-[var(--adm-text)] transition-colors hover:bg-[var(--adm-text)] hover:text-[var(--adm-surface)]"
            >
              <span>Xem biểu đồ</span>
              <ChevronRightIcon size={13} />
            </button>
          ) : null}
        </div>

        <div
          className={`flex items-center justify-between gap-3 rounded-xl border px-4 py-3.5 ${ui.card}`}
        >
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--adm-text-muted)]">
              <AdminNavIcon
                tab="inbound-analytics"
                size={14}
                className="shrink-0"
              />
              <span className="truncate">
                Giá trị đã nhập kho tháng này ({financialPulse.monthLabel})
              </span>
            </div>
            {canReadInboundPulse ? (
              <>
                <p className="adm-tabular mt-1 font-mono text-xl font-bold tabular-nums">
                  {formatVnd(financialPulse.monthInboundCompletedVnd)}
                </p>
                <p className={`mt-0.5 truncate text-[11px] ${ui.muted}`}>
                  Vốn tồn kho hiện hữu:{' '}
                  <span className="font-mono font-medium tabular-nums">
                    {formatVnd(financialPulse.inventoryValuationVnd)}
                  </span>
                </p>
              </>
            ) : (
              <>
                <p className="mt-1 text-sm font-semibold text-[var(--adm-text-muted)]">
                  Đã ẩn theo phân quyền
                </p>
                <p className={`mt-0.5 truncate text-[11px] ${ui.muted}`}>
                  Chỉ tài khoản kho và quản trị xem giá nhập
                </p>
              </>
            )}
          </div>
          {canAccessAdminTab(roles, 'inbound-analytics') ? (
            <button
              type="button"
              data-testid="pulse-jump-inbound-analytics"
              onClick={() => onNavigateTab('inbound-analytics')}
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-1.5 text-xs font-semibold text-[var(--adm-text)] transition-colors hover:bg-[var(--adm-text)] hover:text-[var(--adm-surface)]"
            >
              <span>Vốn nhập kho</span>
              <ChevronRightIcon size={13} />
            </button>
          ) : null}
        </div>

        <div
          className={`flex items-center justify-between gap-3 rounded-xl border px-4 py-3.5 ${ui.card}`}
        >
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--adm-text-muted)]">
              <AdminNavIcon
                tab="cashflow-ledger"
                size={14}
                className="shrink-0"
              />
              <span className="truncate">
                Dòng tiền thực thu − chi ({financialPulse.monthLabel})
              </span>
            </div>
            <p
              className={`adm-tabular mt-1 font-mono text-xl font-bold tabular-nums ${
                financialPulse.monthNetCashflowVnd >= 0
                  ? darkMode
                    ? 'text-emerald-300'
                    : 'text-emerald-700'
                  : darkMode
                    ? 'text-rose-300'
                    : 'text-rose-700'
              }`}
            >
              {formatVnd(financialPulse.monthNetCashflowVnd)}
            </p>
            <p className={`mt-0.5 truncate text-[11px] ${ui.muted}`}>
              Thu:{' '}
              <span className="font-mono tabular-nums">
                {formatVnd(financialPulse.monthCashInVnd)}
              </span>{' '}
              · Chi:{' '}
              <span className="font-mono tabular-nums">
                {formatVnd(financialPulse.monthCashOutVnd)}
              </span>
            </p>
          </div>
          {canReadCashflowPulse ? (
            <button
              type="button"
              data-testid="pulse-jump-cashflow-ledger"
              onClick={() => onNavigateTab('cashflow-ledger')}
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-1.5 text-xs font-semibold text-[var(--adm-text)] transition-colors hover:bg-[var(--adm-text)] hover:text-[var(--adm-surface)]"
            >
              <span>Mở sổ quỹ</span>
              <ChevronRightIcon size={13} />
            </button>
          ) : null}
        </div>
      </section>

      {/* ROW 2 — 4 Live GPU KPI Sparkline Cards (4 Variants) */}
      <section
        data-testid="dashboard-kpi-grid"
        className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4"
      >
        <LiveKpiSparkCard
          testId="kpi-orders-revenue"
          cardIndex={0}
          isDark={darkMode}
          title="Đơn hàng & Doanh thu"
          icon={<AdminNavIcon tab="orders" size={14} />}
          value={metrics.totalOrders}
          valueFormat="integer"
          subtitle={
            <span
              title={`Doanh thu thuần (Net Revenue): ${formatVnd(metrics.netRevenueVnd)}`}
              className={`font-mono text-[11px] ${ui.goldText}`}
            >
              <AnimatedTelemetryNumber
                value={metrics.totalRevenueVnd}
                format="compactVnd"
              />{' '}
              GMV
              {pnlWaterfall ? (
                <span className={`ml-1.5 text-[10px] ${ui.muted}`}>
                  (Thuần{' '}
                  <AnimatedTelemetryNumber
                    value={metrics.netRevenueVnd}
                    format="compactVnd"
                  />
                  )
                </span>
              ) : null}
            </span>
          }
          variant="sparkBars"
          sparkBars={{
            values: miniBarHeights,
            badgePercent: metrics.orderCompletionPct,
            tone: 'gold',
          }}
          footerLeft={
            <>
              <AnimatedTelemetryNumber value={metrics.completedOrders} /> hoàn tất ·{' '}
              <AnimatedTelemetryNumber value={metrics.pendingOrdersCount} /> chờ xử lý
            </>
          }
          footerRight={
            <span
              className={`rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold ${ui.pillEmerald}`}
            >
              {metrics.orderCompletionPct}% hoàn tất
            </span>
          }
          onClick={() =>
            canAccessAdminTab(roles, 'orders') && onNavigateTab('orders')
          }
        />

        <LiveKpiSparkCard
          testId="kpi-ai-tryon"
          cardIndex={1}
          isDark={darkMode}
          title="Chuyển đổi Thử Đồ & Mua sắm"
          icon={<AdminNavIcon tab="payments" size={14} />}
          value={metrics.tryOnSessions}
          valueFormat="integer"
          unitLabel="lượt"
          subtitle={
            <span className={`font-mono text-[11px] ${ui.goldText}`}>
              <AnimatedTelemetryNumber
                value={metrics.tryOnToCartRatePct}
                format="percent"
              />{' '}
              chuyển đổi giỏ
            </span>
          }
          variant="laserCurve"
          laserCurve={{
            values: tryOnCurveValues,
            tone: 'gold',
          }}
          footerLeft={
            <>
              <AnimatedTelemetryNumber value={metrics.addToCartAfterTryOn} /> thêm giỏ ·{' '}
              <AnimatedTelemetryNumber value={metrics.openRmaCount} /> đổi trả mở
            </>
          }
          footerRight={
            <span
              className={`rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold ${ui.pillGold}`}
            >
              Báo cáo P&amp;L
            </span>
          }
          onClick={() =>
            canAccessAdminTab(roles, 'reports') && onNavigateTab('reports')
          }
        />

        <LiveKpiSparkCard
          testId="kpi-inventory-sku"
          cardIndex={2}
          isDark={darkMode}
          title="Kho SKU & Vùng tồn"
          icon={<BoxIcon size={14} />}
          value={metrics.totalSkuRows}
          valueFormat="integer"
          unitLabel="SKU"
          subtitle={
            <span className={`font-mono text-[11px] ${ui.goldText}`}>
              <AnimatedTelemetryNumber
                value={metrics.totalAvailableUnits}
                format="integer"
              />{' '}
              sp sẵn bán
            </span>
          }
          variant="radialGauge"
          radialGauge={{
            current: metrics.healthyStockCount,
            total: Math.max(1, metrics.totalSkuRows),
            centerText: `${metrics.healthyStockCount}/${metrics.totalSkuRows}`,
            legendItems: [
              { label: 'Hết', value: metrics.outOfStockCount, tone: 'crimson' },
              { label: 'Thấp', value: metrics.lowStockCount, tone: 'amber' },
              { label: 'Ổn', value: metrics.healthyStockCount, tone: 'emerald' },
            ],
          }}
          footerLeft={<>{metrics.warehouseCount} kho đồng bộ tồn thực</>}
          footerRight={
            <span
              className={`rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold ${
                metrics.outOfStockCount > 0 ? ui.pillAmber : ui.pillGold
              }`}
            >
              Kho Trung Tâm
            </span>
          }
          onClick={() =>
            canAccessAdminTab(roles, 'inventory') && onNavigateTab('inventory')
          }
        />

        <LiveKpiSparkCard
          testId="kpi-procurement-iam"
          cardIndex={3}
          isDark={darkMode}
          title="Thu mua B2B & IAM"
          icon={<AdminNavIcon tab="procurement" size={14} />}
          value={metrics.openPos}
          valueFormat="integer"
          subtitle={
            <span className={`font-mono text-[11px] ${ui.goldText}`}>
              <AnimatedTelemetryNumber value={metrics.openPos} /> PO mở ·{' '}
              <AnimatedTelemetryNumber
                value={metrics.totalUsers || roles.length}
              />{' '}
              tài khoản
            </span>
          }
          variant="dualStreamBars"
          dualStreamBars={[
            {
              label: 'PO B2B',
              value: metrics.totalPos > 0 ? metrics.totalPos - metrics.openPos + 1 : 0,
              max: Math.max(1, metrics.totalPos + 1),
              displayValue: metrics.totalPos,
              tone: 'gold',
            },
            {
              label: 'IAM',
              value: Math.max(1, metrics.internalStaffCount),
              max: Math.max(1, metrics.totalUsers || roles.length),
              displayValue: metrics.totalUsers || roles.length,
              tone: 'emerald',
            },
          ]}
          footerLeft={
            <>
              <AnimatedTelemetryNumber value={metrics.aiDraftPos} /> nháp NHAP_AI ·{' '}
              {roles.length} vai trò phiên
            </>
          }
          footerRight={
            <span
              className={`rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold ${ui.pillGold}`}
            >
              RBAC &amp; B2B
            </span>
          }
          onClick={() =>
            canAccessAdminTab(roles, 'procurement')
              ? onNavigateTab('procurement')
              : canAccessAdminTab(roles, 'iam') && onNavigateTab('iam')
          }
        />
      </section>

      {/* ROW 3 — Asymmetric 2-Column Command Grid (Live Combo Growth Chart + Recent Orders & RMA Queue) */}
      <section className="grid min-w-0 grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1.62fr)_minmax(0,1fr)]">
        {/* Left: Live Combo Growth Chart */}
        <div
          data-testid="dashboard-timeframe-tabs"
          className={`min-w-0 overflow-hidden rounded-xl border p-5 ${ui.card}`}
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h3
                className={`text-lg font-semibold tracking-tight ${ui.heading}`}
              >
                Biểu đồ Tăng trưởng Đơn hàng &amp; Lượt Thử Đồ AI
              </h3>
              <p className={`mt-0.5 text-xs ${ui.muted}`}>
                Phân tích đa chiều thời gian thực từ Order-RMA (:4006) &amp; AI
                Try-On Studio (:4009)
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-3 text-[11px]">
              <span className={`inline-flex items-center gap-1.5 ${ui.body}`}>
                <span className="h-2.5 w-2.5 rounded-sm bg-[var(--adm-text)]" />
                Số đơn hàng (Cột)
              </span>
              <span className={`inline-flex items-center gap-1.5 ${ui.body}`}>
                <span
                  className="h-0.5 w-3.5 rounded-full"
                  style={{
                    backgroundColor: darkMode ? '#34D399' : '#059669',
                  }}
                />
                Lượt thử AI (Miền)
              </span>
            </div>
          </div>

          <LiveComboAreaBarChart
            className="mt-4"
            points={comboChartPoints}
            barLabel="Số đơn hàng (Cột)"
            lineLabel="Lượt thử AI (Miền)"
            formatBarValue={(v) => `${Math.round(v)} đơn`}
            formatLineValue={(v) => `${Math.round(v)} lượt`}
            timeframes={[
              { id: '7d', label: '7 ngày' },
              { id: '14d', label: '14 ngày' },
              { id: 'all', label: 'Tất cả' },
            ]}
            activeTimeframe={timeframe}
            onTimeframeChange={(id) => setTimeframe(id as TimeframeKey)}
            isDark={darkMode}
            summaryRight={
              <div
                className={`flex flex-wrap items-center gap-3 font-mono text-[11px] tabular-nums ${ui.muted}`}
              >
                <span>
                  Đơn kỳ:{' '}
                  <strong className={ui.heading}>
                    <AnimatedTelemetryNumber value={periodOrderTotal} />
                  </strong>
                </span>
                <span>
                  GMV:{' '}
                  <strong className={ui.goldText}>
                    <AnimatedTelemetryNumber
                      value={periodRevenueTotal}
                      format="compactVnd"
                    />
                  </strong>
                </span>
              </div>
            }
          />
        </div>

        {/* Right: Recent Orders & RMA Quick Action Queue */}
        <div
          className={`flex min-w-0 flex-col justify-between overflow-hidden rounded-xl border p-5 ${ui.card}`}
        >
          <div>
            <div className="flex items-start justify-between gap-2">
              <div>
                <h3
                  className={`font-editorial text-xl font-semibold tracking-wide ${ui.heading}`}
                >
                  Đơn hàng &amp; Yêu cầu RMA gần đây
                </h3>
                <p className={`mt-0.5 text-xs ${ui.muted}`}>
                  Duyệt hoặc chuyển xử lý nhanh ngay tại chỗ
                </p>
              </div>
              {canAccessAdminTab(roles, 'orders') ? (
                <button
                  type="button"
                  onClick={() => onNavigateTab('orders')}
                  className={`shrink-0 text-xs font-medium transition-colors hover:underline ${ui.goldText}`}
                >
                  Xem tất cả ({orders.length + rmas.length})
                </button>
              ) : null}
            </div>

            <div className="mt-4 space-y-2.5">
              {!canReadOrders ? (
                <div
                  className={`rounded-xl border p-5 text-center text-xs ${ui.subCard}`}
                >
                  <p className={`font-medium ${ui.heading}`}>
                    Phạm vi vai trò hiện tại không bao gồm sổ Đơn hàng &amp; RMA
                  </p>
                  <p className={`mt-1 ${ui.muted}`}>
                    Bạn có thể quản lý danh mục sản phẩm hoặc tín hiệu thử đồ AI
                    ngay từ thanh điều hướng.
                  </p>
                  <button
                    type="button"
                    onClick={() => onNavigateTab('catalog')}
                    className={`mt-3 rounded-lg border px-3 py-1.5 text-[11px] font-medium ${ui.pillGold}`}
                  >
                    Mở Danh mục SPU/SKU →
                  </button>
                </div>
              ) : recentQueue.length === 0 ? (
                <div
                  className={`rounded-xl border p-6 text-center text-xs ${ui.subCard} ${ui.muted}`}
                >
                  {loading
                    ? 'Đang tải danh sách đơn hàng & yêu cầu RMA...'
                    : 'Chưa có đơn hàng hoặc phiếu RMA nào cần xử lý.'}
                </div>
              ) : (
                recentQueuePag.paginatedItems.map((item, idx) => (
                  <div
                    key={item.id}
                    style={{ '--row-idx': idx } as CSSProperties}
                    className={`telemetry-anim telemetry-row-stagger flex items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 transition-colors ${ui.subCard} ${
                      freshQueueIds.has(item.id) ? 'telemetry-row-flash' : ''
                    }`}
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-3">
                      <span
                        className={`inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border font-mono text-[10px] font-bold ${
                          item.kind === 'RMA' ? ui.pillAmber : ui.iconBox
                        }`}
                      >
                        {item.kind === 'RMA' ? 'RMA' : 'TX'}
                      </span>

                      <div className="min-w-0 flex-1">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span
                            className={`shrink-0 whitespace-nowrap font-mono text-xs font-semibold ${ui.heading}`}
                          >
                            {item.code}
                          </span>
                          <span
                            className={`min-w-0 truncate text-xs ${ui.body}`}
                            title={item.title}
                          >
                            · {item.title}
                          </span>
                        </div>
                        <p className={`mt-0.5 truncate text-[11px] ${ui.muted}`}>
                          {item.subtitle}
                        </p>
                      </div>
                    </div>

                    <div className="flex shrink-0 flex-col items-end gap-1">
                      <span
                        className={`font-mono text-[11px] font-semibold tabular-nums ${ui.heading}`}
                      >
                        {item.metricLabel}
                      </span>

                      <div className="flex items-center gap-1.5">
                        {item.canQuickApproveRma &&
                        item.rmaId &&
                        item.rmaCode ? (
                          <button
                            type="button"
                            disabled={approvingRmaId === item.rmaId}
                            onClick={() =>
                              void handleQuickApproveRma(
                                item.rmaId!,
                                item.rmaCode!,
                              )
                            }
                            className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md bg-[var(--adm-text)] px-2.5 py-0.5 text-[10px] font-semibold text-[var(--adm-surface)] transition-opacity hover:opacity-90 disabled:opacity-50"
                          >
                            <span className="relative flex h-1.5 w-1.5 items-center justify-center">
                              <span
                                aria-hidden="true"
                                className="telemetry-anim telemetry-beacon-ring absolute inset-0 rounded-full bg-amber-400/80"
                              />
                              <span className="relative h-1.5 w-1.5 rounded-full bg-amber-400" />
                            </span>
                            <span>
                              {approvingRmaId === item.rmaId
                                ? 'Đang duyệt...'
                                : 'Duyệt nhanh'}
                            </span>
                          </button>
                        ) : (
                          <span
                            className={`rounded-md border px-2 py-0.5 text-[10px] font-medium ${pillClassByTone(
                              item.statusTone,
                            )}`}
                          >
                            {item.statusLabel}
                          </span>
                        )}

                        {canAccessAdminTab(roles, 'orders') ? (
                          <button
                            type="button"
                            aria-label={`Mở chi tiết ${item.code}`}
                            onClick={() => {
                              dispatchAdminNavigate({
                                tab: 'orders',
                                subTab: item.kind === 'RMA' ? 'RMA' : 'ORDERS',
                                ...(item.kind === 'RMA'
                                  ? {
                                      rmaCode: item.code,
                                      searchQuery: item.code,
                                      focusRma: true,
                                    }
                                  : {
                                      orderCode: item.code,
                                      searchQuery: item.code,
                                    }),
                              });
                              onNavigateTab('orders');
                            }}
                            className={`inline-flex h-6 w-6 items-center justify-center rounded-md border transition-colors ${ui.tabIdle}`}
                          >
                            <ChevronRightIcon size={13} />
                          </button>
                        ) : null}
                      </div>
                    </div>
                  </div>
                ))
              )}
            </div>
            {recentQueuePag.totalPages > 1 ? (
              <PaginationBar
                compact
                page={recentQueuePag.page}
                pageSize={recentQueuePag.pageSize}
                totalItems={recentQueuePag.totalItems}
                onPageChange={recentQueuePag.setPage}
                onPageSizeChange={recentQueuePag.setPageSize}
                pageSizeOptions={recentQueuePag.pageSizeOptions}
                itemLabel="mục xử lý"
                className="mt-3 rounded-xl"
              />
            ) : null}
          </div>
        </div>
      </section>

      {/* ROW 4 — Bottom 2-Column Analytical Grid (Live Orbital Category Donut + Live ECG Health Stack) */}
      <section className="grid min-w-0 grid-cols-1 gap-5 lg:grid-cols-2">
        {/* Bottom Left: Live Orbital Category Donut Chart */}
        <div className={`min-w-0 overflow-hidden rounded-xl border p-5 ${ui.card}`}>
          <div className="flex items-start justify-between gap-2">
            <div>
              <h3
                className={`font-editorial text-xl font-semibold tracking-wide ${ui.heading}`}
              >
                Biểu đồ Donut Cơ cấu Danh mục &amp; Thiết kế
              </h3>
              <p className={`mt-0.5 text-xs ${ui.muted}`}>
                Tỷ trọng phân bổ thiết kế SPU hiện hành trên Storefront TryVibe
              </p>
            </div>
            {canAccessAdminTab(roles, 'catalog') ? (
              <button
                type="button"
                onClick={() => onNavigateTab('catalog')}
                className={`shrink-0 text-xs font-medium hover:underline ${ui.goldText}`}
              >
                Chi tiết →
              </button>
            ) : null}
          </div>

          <LiveDonutBreakdownChart
            className="mt-5"
            segments={donutChartSegments}
            centerLabel="TỔNG"
            centerUnit="thiết kế"
            totalOverride={products.length}
            isDark={darkMode}
            onSelectSegment={() =>
              canAccessAdminTab(roles, 'catalog') && onNavigateTab('catalog')
            }
          />
        </div>

        {/* Bottom Right: Order Status Structure & Shift Cashflow Summary */}
        <div
          className={`flex min-w-0 flex-col justify-between overflow-hidden rounded-xl border p-5 ${ui.card}`}
        >
          <div>
            <div className="flex items-start justify-between gap-2">
              <div>
                <h3
                  className={`font-editorial text-xl font-semibold tracking-wide ${ui.heading}`}
                >
                  Tiến độ Ca Trực &amp; Dòng Tiền Thực
                </h3>
                <p className={`mt-0.5 text-xs ${ui.muted}`}>
                  Tỷ lệ hoàn tất đơn hàng, cảnh báo hoàn tiền trễ &amp; doanh thu thuần thực thu
                </p>
              </div>
              <span
                className={`inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border ${ui.iconBox}`}
                title="Nhịp vận hành ca trực"
              >
                <LiveEcgIcon
                  size={20}
                  color={darkMode ? '#34D399' : '#059669'}
                />
              </span>
            </div>

            {/* Live Multi-segment Stacked Status Bar */}
            <div className={`mt-5 rounded-xl border p-4 ${ui.subCard}`}>
              <LiveStackedHealthBar
                isDark={darkMode}
                segments={[
                  {
                    id: 'done',
                    label: 'Đã giao / Hoàn tất',
                    value: statusBar.done,
                    tone: 'emerald',
                  },
                  {
                    id: 'processing',
                    label: 'Đang xử lý',
                    value: statusBar.processing,
                    tone: 'amber',
                  },
                  {
                    id: 'alerts',
                    label: 'RMA / Cảnh báo trễ',
                    value: statusBar.alerts,
                    tone: 'crimson',
                  },
                ]}
              />
            </div>
          </div>

          {/* 2 Bottom Summary Sub-cards */}
          <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className={`rounded-xl border p-4 ${ui.subCard}`}>
              <p className={`text-[11px] font-medium ${ui.muted}`}>
                Tỷ lệ hoàn tất SLA ca trực
              </p>
              <div className="mt-1.5 flex items-baseline justify-between gap-2">
                <p
                  className={`font-mono text-2xl font-bold tabular-nums ${ui.heading}`}
                >
                  <AnimatedTelemetryNumber
                    value={metrics.slaCompletionPct}
                    format="percent"
                  />
                </p>
                <span
                  className={`rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold ${ui.pillEmerald}`}
                >
                  RMA {metrics.rmaRatePct}%
                </span>
              </div>
              <p className={`mt-1.5 text-[11px] ${ui.muted}`}>
                {metrics.latePaymentOrders === 0
                  ? '0 cảnh báo thanh toán trễ · Đúng chuẩn đóng gói'
                  : `${metrics.latePaymentOrders} đơn thanh toán trễ cần hoàn tiền`}
              </p>
            </div>

            <div
              onClick={() =>
                canAccessAdminTab(roles, 'payments') && onNavigateTab('payments')
              }
              className={`rounded-xl border p-4 transition-colors ${ui.subCard} ${
                canAccessAdminTab(roles, 'payments')
                  ? 'cursor-pointer hover:border-[var(--adm-border-strong)]'
                  : ''
              }`}
            >
              <p className={`text-[11px] font-medium ${ui.muted}`}>
                Doanh thu thuần &amp; Đối soát
              </p>
              <div className="mt-1.5 flex items-baseline justify-between gap-2">
                <p
                  className={`font-mono text-2xl font-bold tabular-nums ${ui.heading}`}
                >
                  <AnimatedTelemetryNumber
                    value={metrics.netRevenueVnd}
                    format="compactVnd"
                  />
                </p>
                <span
                  className={`rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold ${
                    metrics.openPos === 0 ? ui.pillEmerald : ui.pillAmber
                  }`}
                >
                  <AnimatedTelemetryNumber value={metrics.openPos} /> PO mở
                </span>
              </div>
              <p className={`mt-1.5 truncate font-mono text-[11px] ${ui.muted}`}>
                GMV: {formatVnd(metrics.totalRevenueVnd)}
              </p>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
