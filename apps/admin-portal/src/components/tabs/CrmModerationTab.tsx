'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import {
  FitFeedback,
  LoyaltyTier,
  LoyaltyTxType,
  NotificationChannel,
  OrderStatus,
  Permission,
  ReviewModerationStatus,
  RfmSegment,
  Role,
  hasAnyPermission,
  hasPermission,
  type AdminCustomerSummaryDto,
  type CustomerRfmSnapshotDto,
  type LoyaltyPointLedgerDto,
  type LoyaltyWalletDto,
  type NotificationLogDto,
  type OrderDTO,
  type RmaRequestDTO,
  type VerifiedReviewDto,
} from '@atelier/contracts';
import {
  AnimatedTelemetryNumber,
  LiveStreamProgressBar,
} from '@atelier/motion-kit';
import {
  adminFetch,
  buildQueryString,
  extractList,
  extractPaginatedList,
  type PaginationMeta,
} from '@/lib/api-client';
import { usePagination } from '@/hooks/usePagination';
import { PaginationBar } from '@/components/PaginationBar';
import { emitPortalToast } from '../PortalToastBanner';

export interface CrmModerationTabProps {
  roles: readonly Role[];
  darkMode?: boolean;
  onRefreshOverview?: () => void;
}

type CrmSubTab = 'customers' | 'reviews' | 'notifications';
type SentimentFilter = 'ALL' | 'POSITIVE' | 'NEUTRAL' | 'NEGATIVE';
type HiddenFilter = 'ALL' | 'VISIBLE' | 'HIDDEN';

interface ExtendedAdminReview extends VerifiedReviewDto {
  productName?: string;
  productSlug?: string;
  diemCamXucNlp?: number | null;
}

interface RfmSegmentSummaryBucket {
  segment: RfmSegment;
  customerCount: number;
  totalMonetaryVnd: number;
  revenueSharePct: number;
  avgRecencyDays?: number;
  avgFrequency?: number;
}

interface RfmOverviewResponse {
  totalCustomers?: number;
  totalMonetaryVnd?: number;
  computedAt?: string | null;
  summary?: RfmSegmentSummaryBucket[];
  items?: CustomerRfmSnapshotDto[];
}

const RFM_CELL_META: Record<
  RfmSegment,
  { labelVi: string; ruleHint: string; tone: 'emerald' | 'gold' | 'espresso' | 'amber' | 'crimson' }
> = {
  [RfmSegment.CHAMPIONS]: {
    labelVi: 'Khách Tinh Hoa',
    ruleHint: 'Mua gần đây, tần suất cao & chi tiêu lớn',
    tone: 'emerald',
  },
  [RfmSegment.LOYAL]: {
    labelVi: 'Trung Thành',
    ruleHint: 'Quay lại đều đặn, gắn bó thương hiệu',
    tone: 'gold',
  },
  [RfmSegment.NEW_VIP]: {
    labelVi: 'VIP Mới',
    ruleHint: 'Khách mới 1–2 đơn nhưng giá trị cao (≥ 12tr)',
    tone: 'espresso',
  },
  [RfmSegment.POTENTIAL]: {
    labelVi: 'Tiềm Năng',
    ruleHint: 'Khách tăng trưởng — phù hợp ưu đãi upsell',
    tone: 'gold',
  },
  [RfmSegment.AT_RISK]: {
    labelVi: 'Có Nguy Cơ Rời Bỏ',
    ruleHint: '61–120 ngày chưa mua lại — cần Win-back',
    tone: 'amber',
  },
  [RfmSegment.HIBERNATING]: {
    labelVi: 'Ngủ Đông',
    ruleHint: '> 120 ngày không giao dịch hoặc chưa có đơn',
    tone: 'crimson',
  },
};

const LOYALTY_TX_LABEL_VI: Record<LoyaltyTxType, string> = {
  [LoyaltyTxType.EARN_ORDER]: 'Tích điểm Đơn hàng',
  [LoyaltyTxType.EARN_REVIEW]: 'Thưởng Đánh giá Ảnh',
  [LoyaltyTxType.EARN_REFERRAL]: 'Thưởng Giới thiệu',
  [LoyaltyTxType.REDEEM_CHECKOUT]: 'Đổi điểm Thanh toán',
  [LoyaltyTxType.CLAWBACK_RMA]: 'Thu hồi RMA',
  [LoyaltyTxType.EXPIRE]: 'Hết hạn điểm',
  [LoyaltyTxType.ADMIN_ADJUST]: 'Điều chỉnh Quản trị',
};

function sanitizeSafeImageUrls(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((x) => (typeof x === 'string' ? x.trim() : ''))
    .filter(
      (url) =>
        url.startsWith('https://') ||
        url.startsWith('http://') ||
        url.startsWith('/'),
    );
}

const FORMAT_VND = (amount: number): string =>
  `${new Intl.NumberFormat('vi-VN').format(Math.round(amount))}₫`;

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  try {
    return new Intl.DateTimeFormat('vi-VN', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(iso));
  } catch {
    return iso.slice(0, 16);
  }
}

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'KH';
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ''}${parts[parts.length - 1]![0] ?? ''}`.toUpperCase();
}

function resolveReviewSentiment(
  rev: ExtendedAdminReview,
): { label: 'POSITIVE' | 'NEUTRAL' | 'NEGATIVE'; score: number | null } {
  const rawScore = rev.sentimentScore ?? rev.diemCamXucNlp ?? null;
  const score =
    typeof rawScore === 'number' && Number.isFinite(rawScore)
      ? Math.round(rawScore * 100) / 100
      : null;

  if (
    rev.sentimentLabel === 'POSITIVE' ||
    rev.sentimentLabel === 'NEUTRAL' ||
    rev.sentimentLabel === 'NEGATIVE'
  ) {
    return { label: rev.sentimentLabel, score };
  }
  if (score !== null) {
    if (score >= 0.2) return { label: 'POSITIVE', score };
    if (score <= -0.2) return { label: 'NEGATIVE', score };
  }
  return { label: 'NEUTRAL', score };
}

function isReviewHidden(rev: ExtendedAdminReview): boolean {
  if (typeof rev.isHidden === 'boolean') return rev.isHidden;
  const status = String(rev.moderationStatus ?? '').toUpperCase();
  return status === 'HIDDEN' || status === ReviewModerationStatus.REJECTED;
}

const FIT_LABEL_VI: Record<FitFeedback, string> = {
  [FitFeedback.RUNS_SMALL]: 'Hơi chật',
  [FitFeedback.TRUE_TO_SIZE]: 'Chuẩn size',
  [FitFeedback.RUNS_LARGE]: 'Hơi rộng',
};

const ORDER_STATUS_VI: Record<OrderStatus, string> = {
  [OrderStatus.PENDING_RESERVATION]: 'Chờ giữ tồn',
  [OrderStatus.FAILED_OUT_OF_STOCK]: 'Hết hàng',
  [OrderStatus.AWAITING_PAYMENT]: 'Chờ thanh toán',
  [OrderStatus.CONFIRMED]: 'Đã xác nhận',
  [OrderStatus.PACKING]: 'Đang đóng gói',
  [OrderStatus.SHIPPED]: 'Đang giao vận',
  [OrderStatus.DELIVERED]: 'Đã giao',
  [OrderStatus.COMPLETED]: 'Hoàn tất',
  [OrderStatus.CANCELLED]: 'Đã hủy',
  [OrderStatus.LATE_PAYMENT_NEEDS_REFUND]: 'Thanh toán trễ',
};

export function CrmModerationTab({
  roles,
  darkMode = false,
  onRefreshOverview,
}: CrmModerationTabProps) {
  const canModerateReviews = hasAnyPermission(roles, [
    Permission.ORDER_MANAGE,
    Permission.CATALOG_PRODUCT_WRITE,
  ]);
  const canReadOrders = hasPermission(roles, Permission.ORDER_READ);
  const canManageCrmLoyalty =
    roles.includes(Role.SUPER_ADMIN) ||
    hasAnyPermission(roles, [
      Permission.MARKETING_CAMPAIGN_MANAGE,
      Permission.ORDER_MANAGE,
    ]);

  const [activeSubTab, setActiveSubTab] = useState<CrmSubTab>('customers');
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  // Stage 8 RFM 6-cell Matrix state
  const [rfmBuckets, setRfmBuckets] = useState<RfmSegmentSummaryBucket[]>([]);
  const [rfmSnapshots, setRfmSnapshots] = useState<CustomerRfmSnapshotDto[]>([]);
  const [rfmComputedAt, setRfmComputedAt] = useState<string | null>(null);
  const [rfmTotalMonetaryVnd, setRfmTotalMonetaryVnd] = useState(0);
  const [rfmLoading, setRfmLoading] = useState(false);
  const [rfmRecomputing, setRfmRecomputing] = useState(false);
  const [selectedRfmFilter, setSelectedRfmFilter] = useState<'ALL' | RfmSegment>('ALL');

  // Sub-tab 1: Customers CRM state
  const [customers, setCustomers] = useState<AdminCustomerSummaryDto[]>([]);
  const [customerPagination, setCustomerPagination] = useState<PaginationMeta>({
    page: 1,
    limit: 20,
    total: 0,
    totalPages: 1,
  });
  const [customersLoading, setCustomersLoading] = useState(true);
  const [customerSearch, setCustomerSearch] = useState('');
  const [tierFilter, setTierFilter] = useState<'ALL' | LoyaltyTier>('ALL');
  const [customerPage, setCustomerPage] = useState(1);
  const [customerPageSize, setCustomerPageSize] = useState(15);

  // Customer Detail Drawer + Orders/RMAs + Stage 8 Loyalty Wallet & Ledger
  const [selectedCustomer, setSelectedCustomer] =
    useState<AdminCustomerSummaryDto | null>(null);
  const [drawerOrders, setDrawerOrders] = useState<OrderDTO[]>([]);
  const [drawerRmas, setDrawerRmas] = useState<RmaRequestDTO[]>([]);
  const [drawerLoyalty, setDrawerLoyalty] = useState<LoyaltyWalletDto | null>(null);
  const [drawerLoading, setDrawerLoading] = useState(false);
  const [adjustDirection, setAdjustDirection] = useState<'ADD' | 'SUBTRACT'>('ADD');
  const [adjustPoints, setAdjustPoints] = useState('');
  const [adjustReason, setAdjustReason] = useState('');
  const [adjustSubmitting, setAdjustSubmitting] = useState(false);
  const [adjustError, setAdjustError] = useState<string | null>(null);

  // Sub-tab 2: Reviews Moderation state
  const [reviews, setReviews] = useState<ExtendedAdminReview[]>([]);
  const [reviewPagination, setReviewPagination] = useState<PaginationMeta>({
    page: 1,
    limit: 20,
    total: 0,
    totalPages: 1,
  });
  const [reviewsLoading, setReviewsLoading] = useState(false);
  const [ratingFilter, setRatingFilter] = useState<string>('ALL');
  const [sentimentFilter, setSentimentFilter] =
    useState<SentimentFilter>('ALL');
  const [hiddenFilter, setHiddenFilter] = useState<HiddenFilter>('ALL');
  const [reviewSearch, setReviewSearch] = useState('');
  const [reviewPage, setReviewPage] = useState(1);
  const [reviewPageSize, setReviewPageSize] = useState(15);
  const [confirmDeleteReview, setConfirmDeleteReview] =
    useState<ExtendedAdminReview | null>(null);

  // Sub-tab 3: Notification Logs state
  const [notifLogs, setNotifLogs] = useState<NotificationLogDto[]>([]);
  const [notifPagination, setNotifPagination] = useState<PaginationMeta>({
    page: 1,
    limit: 15,
    total: 0,
    totalPages: 1,
  });
  const [notifsLoading, setNotifsLoading] = useState(false);
  const [channelFilter, setChannelFilter] = useState<string>('ALL');
  const [notifStatusFilter, setNotifStatusFilter] = useState<string>('ALL');
  const [notifSearch, setNotifSearch] = useState('');
  const [notifPage, setNotifPage] = useState(1);
  const [notifPageSize, setNotifPageSize] = useState(15);
  const [expandedNotifId, setExpandedNotifId] = useState<string | null>(null);

  // Monotonic request sequence refs & mount guard to prevent stale/out-of-order
  // async responses from flashing obsolete errors or overwriting fresher data.
  const mountedRef = useRef(true);
  const customersReqSeqRef = useRef(0);
  const reviewsReqSeqRef = useRef(0);
  const notifsReqSeqRef = useRef(0);
  const rfmReqSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Load Customers
  const loadCustomers = useCallback(async () => {
    const reqId = ++customersReqSeqRef.current;
    setCustomersLoading(true);
    setErrorBanner(null);
    const qs = buildQueryString({
      q: customerSearch.trim() || undefined,
      vipTier: tierFilter !== 'ALL' ? tierFilter : undefined,
      page: customerPage,
      limit: customerPageSize,
    });
    const res = await adminFetch<unknown>(`/api/v1/admin/customers${qs}`);
    if (!mountedRef.current || reqId !== customersReqSeqRef.current) return;
    if (res.ok) {
      const parsed = extractPaginatedList<AdminCustomerSummaryDto>(
        res.data,
        ['items', 'customers', 'users', 'list'],
        customerPageSize,
      );
      setCustomers(parsed.items);
      setCustomerPagination(parsed.pagination);
      if (customerPage > parsed.pagination.totalPages && parsed.pagination.totalPages >= 1) {
        setCustomerPage(parsed.pagination.totalPages);
      }
    } else {
      setErrorBanner(
        res.error?.message ||
          'Chưa thể tải danh sách khách hàng CRM từ BFF (/api/v1/admin/customers).',
      );
    }
    setCustomersLoading(false);
  }, [customerPage, customerPageSize, customerSearch, tierFilter]);

  // Load Reviews
  const loadReviews = useCallback(async () => {
    const reqId = ++reviewsReqSeqRef.current;
    setReviewsLoading(true);
    setErrorBanner(null);
    const qs = buildQueryString({
      rating: ratingFilter !== 'ALL' ? Number(ratingFilter) : undefined,
      sentiment: sentimentFilter !== 'ALL' ? sentimentFilter : undefined,
      sentimentLabel: sentimentFilter !== 'ALL' ? sentimentFilter : undefined,
      isHidden:
        hiddenFilter === 'HIDDEN'
          ? 'true'
          : hiddenFilter === 'VISIBLE'
            ? 'false'
            : undefined,
      q: reviewSearch.trim() || undefined,
      page: reviewPage,
      limit: reviewPageSize,
    });
    const res = await adminFetch<unknown>(`/api/v1/admin/reviews${qs}`);
    if (!mountedRef.current || reqId !== reviewsReqSeqRef.current) return;
    if (res.ok) {
      const parsed = extractPaginatedList<ExtendedAdminReview>(
        res.data,
        ['items', 'reviews', 'list'],
        reviewPageSize,
      );
      setReviews(parsed.items);
      setReviewPagination(parsed.pagination);
      if (reviewPage > parsed.pagination.totalPages && parsed.pagination.totalPages >= 1) {
        setReviewPage(parsed.pagination.totalPages);
      }
    } else {
      setErrorBanner(
        res.error?.message ||
          'Chưa thể tải danh sách đánh giá cần kiểm duyệt (/api/v1/admin/reviews).',
      );
    }
    setReviewsLoading(false);
  }, [hiddenFilter, ratingFilter, reviewPage, reviewPageSize, reviewSearch, sentimentFilter]);

  // Load Notification Logs
  const loadNotificationLogs = useCallback(async () => {
    const reqId = ++notifsReqSeqRef.current;
    setNotifsLoading(true);
    setErrorBanner(null);
    const qs = buildQueryString({
      channel: channelFilter !== 'ALL' ? channelFilter : undefined,
      status: notifStatusFilter !== 'ALL' ? notifStatusFilter : undefined,
      q: notifSearch.trim() || undefined,
      page: notifPage,
      limit: notifPageSize,
    });
    const res = await adminFetch<unknown>(
      `/api/v1/admin/notifications/logs${qs}`,
    );
    if (!mountedRef.current || reqId !== notifsReqSeqRef.current) return;
    if (res.ok) {
      const parsed = extractPaginatedList<NotificationLogDto>(
        res.data,
        ['items', 'logs', 'notifications', 'list'],
        notifPageSize,
      );
      setNotifLogs(parsed.items);
      setNotifPagination(parsed.pagination);
      if (notifPage > parsed.pagination.totalPages && parsed.pagination.totalPages >= 1) {
        setNotifPage(parsed.pagination.totalPages);
      }
    } else {
      setErrorBanner(
        res.error?.message ||
          'Chưa thể tải nhật ký thông báo Email / ZNS (/api/v1/admin/notifications/logs).',
      );
    }
    setNotifsLoading(false);
  }, [channelFilter, notifPage, notifPageSize, notifSearch, notifStatusFilter]);

  // Load RFM 6-Segment Matrix
  const loadRfmSegments = useCallback(async () => {
    const reqId = ++rfmReqSeqRef.current;
    setRfmLoading(true);
    const res = await adminFetch<RfmOverviewResponse>('/api/v1/admin/crm/rfm-segments');
    if (!mountedRef.current || reqId !== rfmReqSeqRef.current) return;
    if (res.ok && res.data) {
      const payload = res.data;
      const items = Array.isArray(payload.items) ? payload.items : [];
      setRfmSnapshots(items);
      setRfmComputedAt(payload.computedAt ?? null);

      const summaryList = Array.isArray(payload.summary) ? payload.summary : [];
      if (summaryList.length > 0) {
        setRfmBuckets(summaryList);
        setRfmTotalMonetaryVnd(
          typeof payload.totalMonetaryVnd === 'number'
            ? payload.totalMonetaryVnd
            : summaryList.reduce((sum, b) => sum + (b.totalMonetaryVnd || 0), 0),
        );
      } else {
        // Fallback compute summary from snapshots
        const totalMon = items.reduce((s, it) => s + (it.monetaryVnd || 0), 0);
        setRfmTotalMonetaryVnd(totalMon);
        const grouped = Object.values(RfmSegment).map((seg) => {
          const matching = items.filter((it) => it.segment === seg);
          const mon = matching.reduce((s, it) => s + (it.monetaryVnd || 0), 0);
          return {
            segment: seg,
            customerCount: matching.length,
            totalMonetaryVnd: mon,
            revenueSharePct: totalMon > 0 ? Math.round((mon / totalMon) * 1000) / 10 : 0,
          };
        });
        setRfmBuckets(grouped);
      }
    }
    setRfmLoading(false);
  }, []);

  const handleRecomputeRfm = async () => {
    setRfmRecomputing(true);
    const res = await adminFetch<unknown>('/api/v1/admin/crm/rfm-segments/recompute', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    setRfmRecomputing(false);
    if (res.ok) {
      emitPortalToast({
        kind: 'success',
        title: 'TÍNH LẠI PHÂN KHÚC RFM',
        message: 'Đã tổng hợp dữ liệu đơn hàng thực tế và cập nhật Ma trận 6 phân khúc RFM.',
      });
      await loadRfmSegments();
      onRefreshOverview?.();
    } else {
      emitPortalToast({
        kind: 'error',
        title: 'TÍNH RFM THẤT BẠI',
        message: res.error?.message || 'Không thể chạy tính lại RFM lúc này.',
      });
    }
  };

  useEffect(() => {
    if (activeSubTab === 'customers') {
      void loadCustomers();
    }
  }, [activeSubTab, loadCustomers]);

  useEffect(() => {
    if (activeSubTab === 'customers') {
      void loadRfmSegments();
    }
  }, [activeSubTab, loadRfmSegments]);

  useEffect(() => {
    if (activeSubTab === 'reviews') {
      void loadReviews();
    }
  }, [activeSubTab, loadReviews]);

  useEffect(() => {
    if (activeSubTab === 'notifications') {
      void loadNotificationLogs();
    }
  }, [activeSubTab, loadNotificationLogs]);

  const loadCustomerLoyalty = useCallback(async (userId: string) => {
    const loyaltyRes = await adminFetch<LoyaltyWalletDto>(
      `/api/v1/admin/crm/customers/${encodeURIComponent(userId)}/loyalty`,
    );
    if (loyaltyRes.ok && loyaltyRes.data) {
      setDrawerLoyalty(loyaltyRes.data);
    } else {
      setDrawerLoyalty(null);
    }
  }, []);

  // Open Customer Detail Drawer & load live order/RMA + Loyalty Wallet/Ledger
  const handleOpenCustomerDrawer = async (
    customer: AdminCustomerSummaryDto,
  ) => {
    setSelectedCustomer(customer);
    setDrawerLoyalty(null);
    setAdjustPoints('');
    setAdjustReason('');
    setAdjustError(null);
    setDrawerLoading(true);

    const loyaltyPromise = loadCustomerLoyalty(customer.id);

    if (!canReadOrders) {
      setDrawerOrders([]);
      setDrawerRmas([]);
      await loyaltyPromise;
      setDrawerLoading(false);
      return;
    }

    const [ordersRes, rmasRes] = await Promise.all([
      adminFetch<unknown>('/api/v1/admin/orders?limit=200'),
      adminFetch<unknown>('/api/v1/admin/rma?limit=200'),
      loyaltyPromise,
    ]);

    const emailLower = customer.email.trim().toLowerCase();
    const matchedOrders = ordersRes.ok
      ? extractList<OrderDTO>(ordersRes.data, ['items', 'orders', 'list']).filter(
          (o) =>
            o.userId === customer.id ||
            (o.customerEmail ?? '').trim().toLowerCase() === emailLower,
        )
      : [];
    const matchedOrderIds = new Set(matchedOrders.map((o) => o.id));
    const matchedRmas = rmasRes.ok
      ? extractList<RmaRequestDTO>(rmasRes.data, ['items', 'rmas', 'list']).filter(
          (r) =>
            r.userId === customer.id || matchedOrderIds.has(r.orderId),
        )
      : [];

    setDrawerOrders(matchedOrders);
    setDrawerRmas(matchedRmas);
    setDrawerLoading(false);
  };

  const handleSubmitLoyaltyAdjust = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!selectedCustomer || !canManageCrmLoyalty) return;
    setAdjustError(null);

    const absPoints = Math.round(Number(adjustPoints || 0));
    const trimmedReason = adjustReason.trim();
    if (!Number.isFinite(absPoints) || absPoints <= 0) {
      setAdjustError('Số điểm điều chỉnh phải là số nguyên lớn hơn 0.');
      return;
    }
    if (trimmedReason.length < 3) {
      setAdjustError('Vui lòng nhập lý do Audit bắt buộc (tối thiểu 3 ký tự).');
      return;
    }

    const pointsDelta = adjustDirection === 'SUBTRACT' ? -absPoints : absPoints;
    setAdjustSubmitting(true);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/crm/customers/${encodeURIComponent(selectedCustomer.id)}/points-adjust`,
      {
        method: 'POST',
        body: JSON.stringify({
          pointsDelta,
          reason: trimmedReason,
        }),
      },
    );
    setAdjustSubmitting(false);

    if (res.ok) {
      setAdjustPoints('');
      setAdjustReason('');
      emitPortalToast({
        kind: 'success',
        title: 'ĐIỀU CHỈNH ĐIỂM LOYALTY (AUDIT LOGGED)',
        message: `Đã ${pointsDelta > 0 ? `cộng +${pointsDelta}` : `trừ ${pointsDelta}`} điểm cho ${selectedCustomer.fullName}.`,
      });
      await loadCustomerLoyalty(selectedCustomer.id);
      onRefreshOverview?.();
    } else {
      setAdjustError(
        res.error?.message || 'Không thể điều chỉnh điểm Loyalty (kiểm tra số dư hoặc quyền 2FA).',
      );
    }
  };

  // Review Moderation Actions
  const handleToggleHideReview = async (rev: ExtendedAdminReview) => {
    if (!canModerateReviews) return;
    const currentlyHidden = isReviewHidden(rev);
    const nextHidden = !currentlyHidden;
    setBusyAction(`mod-${rev.id}`);
    setErrorBanner(null);

    const res = await adminFetch<unknown>(
      `/api/v1/admin/reviews/${encodeURIComponent(rev.id)}/moderation`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          isHidden: nextHidden,
          moderationStatus: nextHidden ? 'HIDDEN' : 'VISIBLE',
          moderationNote: nextHidden
            ? 'Ẩn bởi quản trị viên từ CRM Moderation'
            : 'Hiển thị lại trên Storefront',
        }),
      },
    );

    if (res.ok) {
      emitPortalToast({
        kind: 'success',
        title: 'KIỂM DUYỆT ĐÁNH GIÁ',
        message: nextHidden
          ? `Đã ẩn đánh giá của ${rev.reviewerName} khỏi Storefront.`
          : `Đã hiển thị lại đánh giá của ${rev.reviewerName} trên Storefront.`,
      });
      await loadReviews();
      onRefreshOverview?.();
    } else {
      setErrorBanner(
        res.error?.message || 'Cập nhật trạng thái kiểm duyệt đánh giá thất bại.',
      );
    }
    setBusyAction(null);
  };

  const handleConfirmDeleteReview = async () => {
    if (!confirmDeleteReview || !canModerateReviews) return;
    setBusyAction(`del-${confirmDeleteReview.id}`);
    setErrorBanner(null);

    const res = await adminFetch<unknown>(
      `/api/v1/admin/reviews/${encodeURIComponent(confirmDeleteReview.id)}`,
      { method: 'DELETE' },
    );

    if (res.ok) {
      emitPortalToast({
        kind: 'info',
        title: 'XÓA ĐÁNH GIÁ',
        message: `Đã xóa đánh giá của ${confirmDeleteReview.reviewerName} và cập nhật lại điểm trung bình.`,
      });
      setConfirmDeleteReview(null);
      await loadReviews();
      onRefreshOverview?.();
    } else {
      setErrorBanner(res.error?.message || 'Không thể xóa đánh giá này.');
    }
    setBusyAction(null);
  };

  const rfmByUserId = useMemo(() => {
    const map = new Map<string, CustomerRfmSnapshotDto>();
    rfmSnapshots.forEach((snap) => map.set(snap.userId, snap));
    return map;
  }, [rfmSnapshots]);

  const rfmMatrixCells = useMemo(() => {
    const bySeg = new Map<RfmSegment, RfmSegmentSummaryBucket>();
    rfmBuckets.forEach((b) => bySeg.set(b.segment, b));
    return (
      [
        RfmSegment.CHAMPIONS,
        RfmSegment.LOYAL,
        RfmSegment.NEW_VIP,
        RfmSegment.POTENTIAL,
        RfmSegment.AT_RISK,
        RfmSegment.HIBERNATING,
      ] as const
    ).map((seg) => {
      const b = bySeg.get(seg);
      return {
        segment: seg,
        customerCount: b?.customerCount ?? 0,
        totalMonetaryVnd: b?.totalMonetaryVnd ?? 0,
        revenueSharePct: b?.revenueSharePct ?? 0,
      };
    });
  }, [rfmBuckets]);

  // Client-side guard filtering on customers if backend doesn't filter by tier/RFM
  const visibleCustomers = useMemo(() => {
    const q = customerSearch.trim().toLowerCase();
    return customers.filter((c) => {
      const tier = c.vipTier || c.loyaltyTier;
      if (tierFilter !== 'ALL' && tier !== tierFilter) return false;
      if (selectedRfmFilter !== 'ALL') {
        const snap = rfmByUserId.get(c.id);
        if (!snap || snap.segment !== selectedRfmFilter) return false;
      }
      if (q) {
        const hay = `${c.fullName} ${c.email} ${c.phone ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [customerSearch, customers, rfmByUserId, selectedRfmFilter, tierFilter]);

  // Client-side pagination for Customer Detail Drawer lists
  const drawerLedgerItems = useMemo(
    () => drawerLoyalty?.ledger ?? [],
    [drawerLoyalty],
  );
  const drawerLedgerPag = usePagination(drawerLedgerItems, {
    defaultPageSize: 10,
    resetDeps: [selectedCustomer?.id],
  });
  const drawerOrdersPag = usePagination(drawerOrders, {
    defaultPageSize: 10,
    resetDeps: [selectedCustomer?.id],
  });
  const drawerRmasPag = usePagination(drawerRmas, {
    defaultPageSize: 10,
    resetDeps: [selectedCustomer?.id],
  });

  // Theme tokens
  const cardCls = darkMode
    ? 'border-[#B08A4A]/30 bg-[#1A130E] text-[#FBF7EF]'
    : 'border-[#B08A4A]/25 bg-[#FFFDF9] text-[#1C1410]';
  const subCardCls = darkMode
    ? 'border-[#B08A4A]/25 bg-[#231912] text-[#FBF7EF]'
    : 'border-[#B08A4A]/20 bg-[#FBF7EF] text-[#1C1410]';
  const mutedCls = darkMode ? 'text-[#B4A391]' : 'text-[#7A6A5B]';
  const goldTextCls = darkMode ? 'text-[#EBCF8F]' : 'text-[#8A672C]';
  const inputCls = darkMode
    ? 'border-[#B08A4A]/35 bg-[#140E0A] text-[#FBF7EF] placeholder:text-[#8E7D6B] focus:border-[#EBCF8F]'
    : 'border-[#B08A4A]/35 bg-[#FBF7EF] text-[#1C1410] placeholder:text-[#7A6A5B] focus:border-[#1C1410]';
  const tableHeadCls = darkMode
    ? 'border-b border-[#B08A4A]/25 bg-[#241A13] text-[#EBCF8F]'
    : 'border-b border-[#B08A4A]/20 bg-[#F4EBDA]/75 text-[#8A672C]';
  const rowHoverCls = darkMode ? 'hover:bg-[#251B14]' : 'hover:bg-[#FBF7EF]/85';

  const getTierBadgeCls = (tier: LoyaltyTier): string => {
    switch (tier) {
      case LoyaltyTier.DIAMOND:
        return darkMode
          ? 'border-sky-400/45 bg-sky-950/60 text-sky-200'
          : 'border-sky-500/40 bg-sky-50 text-sky-900';
      case LoyaltyTier.GOLD:
        return darkMode
          ? 'border-[#EBCF8F]/50 bg-[#352616] text-[#EBCF8F]'
          : 'border-[#B08A4A] bg-[#FFF8EB] text-[#8A5A12]';
      case LoyaltyTier.SILVER:
        return darkMode
          ? 'border-zinc-400/40 bg-zinc-800 text-zinc-200'
          : 'border-zinc-400/50 bg-zinc-100 text-zinc-800';
      default:
        return darkMode
          ? 'border-[#B08A4A]/25 bg-[#261C15] text-[#C2B3A3]'
          : 'border-[#B08A4A]/30 bg-[#F4EBDA]/70 text-[#5C4B41]';
    }
  };

  return (
    <div data-testid="crm-moderation-tab" className="space-y-6">
      {/* Header & 3 Sub-Tabs Navigation */}
      <section className={`rounded-3xl border p-6 ${cardCls}`}>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className={`ledger-eyebrow ${goldTextCls}`}>
              Customer CRM · Reviews NLP Moderation · Notification Audit Logs
            </p>
            <h2 className="font-editorial mt-1 text-3xl font-normal tracking-tight">
              Khách hàng VIP, Kiểm duyệt Đánh giá &amp; Nhật ký Thông báo
            </h2>
            <p className={`mt-1 text-xs leading-relaxed ${mutedCls}`}>
              Quản trị hạng thành viên VIP, điểm tín nhiệm COD &amp; quota Thử
              đồ AI; kiểm duyệt hiển thị đánh giá NLP trên Storefront và tra cứu
              nhật ký gửi Email / Zalo ZNS.
            </p>
          </div>

          <button
            type="button"
            onClick={() => {
              if (activeSubTab === 'customers') {
                void loadCustomers();
                void loadRfmSegments();
              } else if (activeSubTab === 'reviews') {
                void loadReviews();
              } else {
                void loadNotificationLogs();
              }
            }}
            className={`rounded-full px-4 py-2 text-xs font-medium uppercase tracking-[0.14em] ${
              darkMode
                ? 'bg-[#EBCF8F] text-[#1C1410] hover:bg-[#F5DDA7]'
                : 'bg-[#1C1410] text-[#EBCF8F] hover:opacity-90'
            }`}
          >
            Làm mới dữ liệu
          </button>
        </div>

        {/* 3 Clean Sub-Tab Switcher Pills */}
        <div className="mt-5 flex flex-wrap gap-2">
          {(
            [
              ['customers', '1. Khách hàng VIP & Tín nhiệm'],
              ['reviews', '2. Kiểm duyệt Đánh giá (Reviews)'],
              ['notifications', '3. Nhật ký Thông báo Email / ZNS'],
            ] as const
          ).map(([key, label]) => {
            const active = activeSubTab === key;
            return (
              <button
                key={key}
                type="button"
                data-testid={`crm-subtab-${key}`}
                onClick={() => {
                  setErrorBanner(null);
                  setActiveSubTab(key);
                }}
                className={`rounded-full px-4 py-2 text-xs font-medium transition-colors ${
                  active
                    ? darkMode
                      ? 'bg-[#EBCF8F] text-[#1C1410]'
                      : 'bg-[#1C1410] text-[#EBCF8F]'
                    : darkMode
                      ? 'border border-[#B08A4A]/35 bg-[#231912] text-[#DFD2C2] hover:border-[#EBCF8F]'
                      : 'border border-[#B08A4A]/35 bg-[#FBF7EF] text-[#5C4B41] hover:border-[#1C1410]'
                }`}
              >
                {label}
              </button>
            );
          })}
        </div>

        {errorBanner ? (
          <div
            role="alert"
            className={`mt-4 rounded-2xl border px-4 py-3 text-xs ${
              darkMode
                ? 'border-rose-500/45 bg-rose-950/40 text-rose-200'
                : 'border-[#8B2E2E]/35 bg-[#FFF5F4] text-[#8B2E2E]'
            }`}
          >
            {errorBanner}
          </div>
        ) : null}
      </section>

      {/* SUB-TAB 1: MA TRẬN RFM 6 PHÂN KHÚC & KHÁCH HÀNG VIP / LOYALTY */}
      {activeSubTab === 'customers' ? (
        <div className="space-y-6">
          {/* Interactive 6-Cell RFM Segment Matrix */}
          <section
            data-testid="crm-rfm-matrix"
            className={`rounded-3xl border p-6 ${cardCls}`}
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <p className={`ledger-eyebrow ${goldTextCls}`}>
                  RFM Customer Segmentation Matrix · GET /api/v1/admin/crm/rfm-segments
                </p>
                <h3 className="font-editorial mt-0.5 text-2xl">
                  Ma trận 6 Phân khúc RFM (Nhấn ô để lọc Khách hàng)
                </h3>
                <p className={`mt-0.5 font-mono text-[10.5px] ${mutedCls}`}>
                  Tổng giá trị chi tiêu phân tích: <strong>{FORMAT_VND(rfmTotalMonetaryVnd)}</strong>
                  {rfmComputedAt ? ` · Cập nhật gần nhất: ${formatDateTime(rfmComputedAt)}` : ''}
                </p>
                <div className="mt-2 flex flex-wrap gap-1.5 text-[10px]">
                  <span className="rounded-full border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-0.5 font-mono font-semibold text-emerald-700 dark:text-emerald-300">
                    PolicyGuard: Cap ≤ 2 tin/tuần
                  </span>
                  <span className="rounded-full border border-[#B08A4A]/45 bg-[#B08A4A]/12 px-2.5 py-0.5 font-mono font-semibold text-[#8A672C] dark:text-[#EBCF8F]">
                    Giờ yên tĩnh 22:00–08:00 (VN)
                  </span>
                  <span className="rounded-full border border-sky-500/40 bg-sky-500/10 px-2.5 py-0.5 font-mono font-semibold text-sky-700 dark:text-sky-300">
                    6 Phân khúc RFM (Champions · Loyal · New VIP · Potential · At Risk · Hibernating)
                  </span>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {selectedRfmFilter !== 'ALL' ? (
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedRfmFilter('ALL');
                      setCustomerPage(1);
                    }}
                    className="rounded-full border border-[#B08A4A]/45 px-3.5 py-1.5 text-xs"
                  >
                    Bỏ lọc RFM ({selectedRfmFilter})
                  </button>
                ) : null}
                <button
                  type="button"
                  data-testid="crm-rfm-recompute-btn"
                  disabled={rfmRecomputing || rfmLoading}
                  onClick={() => void handleRecomputeRfm()}
                  className={`rounded-full px-4 py-1.5 text-xs font-semibold uppercase tracking-[0.12em] disabled:opacity-50 ${
                    darkMode
                      ? 'bg-[#EBCF8F] text-[#1C1410]'
                      : 'bg-[#1C1410] text-[#EBCF8F]'
                  }`}
                >
                  {rfmRecomputing ? 'Đang tính lại RFM...' : '↻ Tính lại RFM'}
                </button>
              </div>
            </div>

            <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {rfmMatrixCells.map((cell) => {
                const meta = RFM_CELL_META[cell.segment];
                const isSelected = selectedRfmFilter === cell.segment;
                return (
                  <button
                    key={cell.segment}
                    type="button"
                    data-testid={`rfm-cell-${cell.segment}`}
                    onClick={() => {
                      setSelectedRfmFilter((prev) =>
                        prev === cell.segment ? 'ALL' : cell.segment,
                      );
                      setCustomerPage(1);
                    }}
                    className={`rounded-2xl border p-4 text-left transition-all ${subCardCls} ${
                      isSelected
                        ? 'ring-2 ring-[#B08A4A] border-[#B08A4A]'
                        : 'hover:border-[#B08A4A]/55'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="rounded-md bg-[#1C1410] px-2 py-0.5 font-mono text-[10px] font-bold text-[#EBCF8F]">
                        {cell.segment}
                      </span>
                      <span className={`font-mono text-xs font-bold ${goldTextCls}`}>
                        {cell.revenueSharePct.toFixed(1)}% DT
                      </span>
                    </div>
                    <p className="mt-2 text-sm font-semibold">{meta.labelVi}</p>
                    <p className={`mt-0.5 text-[11px] ${mutedCls}`}>{meta.ruleHint}</p>

                    <div className="mt-3 flex items-baseline justify-between font-mono text-xs">
                      <span>
                        <strong className="text-base">
                          <AnimatedTelemetryNumber value={cell.customerCount} />
                        </strong>{' '}
                        <span className={mutedCls}>khách</span>
                      </span>
                      <span className="adm-tabular font-semibold">
                        {FORMAT_VND(cell.totalMonetaryVnd)}
                      </span>
                    </div>
                    <div className="mt-2">
                      <LiveStreamProgressBar
                        percent={Math.min(100, Math.round(cell.revenueSharePct))}
                        tone={meta.tone}
                        height="xs"
                        isDark={darkMode}
                        ariaLabel={`Tỷ trọng doanh thu phân khúc ${cell.segment}`}
                      />
                    </div>
                  </button>
                );
              })}
            </div>
          </section>

          <section className={`overflow-hidden rounded-3xl border ${cardCls}`}>
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#B08A4A]/20 px-6 py-4">
            <div>
              <p className={`ledger-eyebrow ${goldTextCls}`}>
                GET /api/v1/admin/customers · VIP Tier · RFM Segment · Loyalty Wallet · COD Trust
              </p>
              <h3 className="font-editorial mt-0.5 text-2xl">
                Danh bạ Khách hàng ({customerPagination.total})
                {selectedRfmFilter !== 'ALL' ? ` · Lọc ${selectedRfmFilter}` : ''}
              </h3>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <input
                type="search"
                value={customerSearch}
                onChange={(e) => {
                  setCustomerSearch(e.target.value);
                  setCustomerPage(1);
                }}
                placeholder="Tìm tên, email, SĐT..."
                className={`w-56 rounded-full border px-4 py-1.5 text-xs outline-none ${inputCls}`}
              />

              <select
                value={tierFilter}
                onChange={(e) => {
                  setTierFilter(e.target.value as 'ALL' | LoyaltyTier);
                  setCustomerPage(1);
                }}
                aria-label="Lọc theo hạng VIP"
                className={`rounded-full border px-3 py-1.5 text-xs ${inputCls}`}
              >
                <option value="ALL">Tất cả hạng</option>
                <option value={LoyaltyTier.DIAMOND}>DIAMOND</option>
                <option value={LoyaltyTier.GOLD}>GOLD</option>
                <option value={LoyaltyTier.SILVER}>SILVER</option>
                <option value={LoyaltyTier.BRONZE}>BRONZE</option>
              </select>
            </div>
          </div>

          <div className="overflow-x-auto w-full">
            <table className="w-full text-left text-xs">
              <thead
                className={`text-[10px] uppercase tracking-[0.14em] ${tableHeadCls}`}
              >
                <tr>
                  <th className="px-5 py-3">Khách hàng</th>
                  <th className="whitespace-nowrap px-4 py-3">Hạng VIP</th>
                  <th className="whitespace-nowrap px-4 py-3">Try-On Quota (Còn / Ngày)</th>
                  <th className="whitespace-nowrap px-4 py-3">Tín nhiệm COD</th>
                  <th className="whitespace-nowrap px-4 py-3 text-right">Đơn / RMA</th>
                  <th className="whitespace-nowrap px-5 py-3 text-right">Hồ sơ</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#B08A4A]/15">
                {customersLoading ? (
                  <tr>
                    <td
                      colSpan={6}
                      className={`px-6 py-8 text-center text-xs ${mutedCls}`}
                    >
                      Đang tải danh sách khách hàng CRM...
                    </td>
                  </tr>
                ) : visibleCustomers.length === 0 ? (
                  <tr>
                    <td
                      colSpan={6}
                      className={`px-6 py-8 text-center text-xs ${mutedCls}`}
                    >
                      Không tìm thấy khách hàng nào khớp bộ lọc.
                    </td>
                  </tr>
                ) : (
                  visibleCustomers.map((c) => {
                    const tier = c.vipTier || c.loyaltyTier || LoyaltyTier.BRONZE;
                    const trust = Math.min(
                      100,
                      Math.max(0, Math.round(Number(c.codTrustScore ?? 100))),
                    );
                    const trustTone =
                      trust >= 80
                        ? 'emerald'
                        : trust >= 50
                          ? 'amber'
                          : 'crimson';
                    return (
                      <tr key={c.id} className={rowHoverCls}>
                        <td className="px-5 py-3.5">
                          <div className="flex items-center gap-3">
                            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-[#B08A4A] to-[#8A672C] font-mono text-[11px] font-bold text-[#FBF7EF]">
                              {getInitials(c.fullName)}
                            </span>
                            <div className="min-w-0">
                              <p className="max-w-[220px] truncate font-semibold" title={c.fullName}>
                                {c.fullName}
                              </p>
                              <p
                                className={`max-w-[240px] truncate font-mono text-[10.5px] ${mutedCls}`}
                                title={`${c.email}${c.phone ? ` · ${c.phone}` : ''}`}
                              >
                                {c.email}
                                {c.phone ? ` · ${c.phone}` : ''}
                              </p>
                            </div>
                          </div>
                        </td>
                        <td className="whitespace-nowrap px-4 py-3.5">
                          <div className="flex flex-wrap items-center gap-1">
                            <span
                              className={`inline-flex whitespace-nowrap rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-semibold ${getTierBadgeCls(tier)}`}
                            >
                              {tier}
                            </span>
                            {rfmByUserId.get(c.id) ? (
                              <span className="inline-flex whitespace-nowrap rounded-full border border-[#B08A4A]/40 bg-[#B08A4A]/12 px-2 py-0.5 font-mono text-[9.5px] font-semibold text-[#8A672C] dark:text-[#EBCF8F]">
                                {rfmByUserId.get(c.id)!.segment}
                              </span>
                            ) : null}
                          </div>
                        </td>
                        <td className="whitespace-nowrap px-4 py-3.5 font-mono tabular-nums">
                          <span className="font-semibold">
                            <AnimatedTelemetryNumber value={c.tryOnQuotaRemaining} />
                          </span>{' '}
                          <span className={mutedCls}>
                            / {c.tryOnDailyLimit} lượt
                          </span>
                        </td>
                        <td className="whitespace-nowrap px-4 py-3.5 tabular-nums">
                          <div className="flex items-center gap-2">
                            <div className="w-24 shrink-0">
                              <LiveStreamProgressBar
                                percent={trust}
                                tone={trustTone}
                                height="sm"
                                isDark={darkMode}
                                ariaLabel={`Điểm tín nhiệm COD ${trust}/100`}
                              />
                            </div>
                            <span className="whitespace-nowrap font-mono text-[11px] font-semibold tabular-nums">
                              <AnimatedTelemetryNumber value={trust} />/100
                            </span>
                          </div>
                        </td>
                        <td className="whitespace-nowrap px-4 py-3.5 text-right font-mono tabular-nums">
                          <span className="font-semibold">
                            {c.orderCount ?? 0}
                          </span>{' '}
                          đơn ·{' '}
                          <span
                            className={
                              (c.rmaCount ?? 0) > 0
                                ? 'font-semibold text-[#D9822B]'
                                : mutedCls
                            }
                          >
                            {c.rmaCount ?? 0} RMA
                          </span>
                        </td>
                        <td className="whitespace-nowrap px-5 py-3.5 text-right">
                          <button
                            type="button"
                            onClick={() => void handleOpenCustomerDrawer(c)}
                            className={`shrink-0 whitespace-nowrap rounded-full border px-3 py-1 text-[11px] font-medium transition-colors ${
                              darkMode
                                ? 'border-[#EBCF8F]/40 text-[#EBCF8F] hover:bg-[#EBCF8F] hover:text-[#1C1410]'
                                : 'border-[#1C1410] text-[#1C1410] hover:bg-[#1C1410] hover:text-[#EBCF8F]'
                            }`}
                          >
                            Xem chi tiết
                          </button>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          <PaginationBar
            page={customerPage}
            pageSize={customerPageSize}
            totalItems={customerPagination.total}
            onPageChange={setCustomerPage}
            onPageSizeChange={(nextSize) => {
              setCustomerPageSize(nextSize);
              setCustomerPage(1);
            }}
            itemLabel="khách hàng"
            loading={customersLoading}
          />
        </section>
        </div>
      ) : null}

      {/* SUB-TAB 2: KIỂM DUYỆT ĐÁNH GIÁ (REVIEWS MODERATION) */}
      {activeSubTab === 'reviews' ? (
        <section className={`overflow-hidden rounded-3xl border ${cardCls}`}>
          <div className="border-b border-[#B08A4A]/20 px-6 py-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className={`ledger-eyebrow ${goldTextCls}`}>
                  GET /api/v1/admin/reviews · NLP Sentiment &amp; Storefront
                  Visibility
                </p>
                <h3 className="font-editorial mt-0.5 text-2xl">
                  Kiểm duyệt Đánh giá Khách hàng ({reviewPagination.total})
                </h3>
              </div>
              {!canModerateReviews ? (
                <span className="rounded-full border border-amber-500/40 bg-amber-500/15 px-3 py-1 font-mono text-[10px] text-amber-500">
                  Chế độ xem (cần ORDER_MANAGE / CATALOG_PRODUCT_WRITE để ẩn/xóa)
                </span>
              ) : null}
            </div>

            <div className="mt-4 flex flex-wrap items-center gap-2">
              <input
                type="search"
                value={reviewSearch}
                onChange={(e) => {
                  setReviewSearch(e.target.value);
                  setReviewPage(1);
                }}
                placeholder="Tìm nội dung bình luận, người đánh giá..."
                className={`w-60 rounded-full border px-4 py-1.5 text-xs outline-none ${inputCls}`}
              />

              <select
                value={ratingFilter}
                onChange={(e) => {
                  setRatingFilter(e.target.value);
                  setReviewPage(1);
                }}
                aria-label="Lọc theo số sao"
                className={`rounded-full border px-3 py-1.5 text-xs ${inputCls}`}
              >
                <option value="ALL">Tất cả số sao (1–5★)</option>
                <option value="5">★★★★★ (5 sao)</option>
                <option value="4">★★★★ (4 sao)</option>
                <option value="3">★★★ (3 sao)</option>
                <option value="2">★★ (2 sao)</option>
                <option value="1">★ (1 sao)</option>
              </select>

              <select
                value={sentimentFilter}
                onChange={(e) => {
                  setSentimentFilter(e.target.value as SentimentFilter);
                  setReviewPage(1);
                }}
                aria-label="Lọc theo cảm xúc NLP"
                className={`rounded-full border px-3 py-1.5 text-xs ${inputCls}`}
              >
                <option value="ALL">Tất cả Sentiment</option>
                <option value="POSITIVE">POSITIVE · Tích cực</option>
                <option value="NEUTRAL">NEUTRAL · Trung lập</option>
                <option value="NEGATIVE">NEGATIVE · Tiêu cực</option>
              </select>

              <select
                value={hiddenFilter}
                onChange={(e) => {
                  setHiddenFilter(e.target.value as HiddenFilter);
                  setReviewPage(1);
                }}
                aria-label="Lọc theo trạng thái ẩn/hiện"
                className={`rounded-full border px-3 py-1.5 text-xs ${inputCls}`}
              >
                <option value="ALL">Tất cả hiển thị</option>
                <option value="VISIBLE">Đang hiển thị</option>
                <option value="HIDDEN">Đang bị ẩn</option>
              </select>
            </div>
          </div>

          <div className="divide-y divide-[#B08A4A]/15 p-4">
            {reviewsLoading ? (
              <p className={`p-8 text-center text-xs ${mutedCls}`}>
                Đang tải đánh giá từ dịch vụ notify-review (:4008)...
              </p>
            ) : reviews.length === 0 ? (
              <p className={`p-8 text-center text-xs ${mutedCls}`}>
                Không có đánh giá nào khớp bộ lọc hiện tại.
              </p>
            ) : (
              reviews.map((rev) => {
                const sentiment = resolveReviewSentiment(rev);
                const hidden = isReviewHidden(rev);
                const sentimentCls =
                  sentiment.label === 'POSITIVE'
                    ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-600'
                    : sentiment.label === 'NEGATIVE'
                      ? 'border-rose-500/45 bg-rose-500/15 text-rose-600'
                      : 'border-amber-500/40 bg-amber-500/15 text-amber-600';
                return (
                  <article
                    key={rev.id}
                    className={`my-2 rounded-2xl border p-4 text-xs ${subCardCls} ${
                      hidden ? 'opacity-75' : ''
                    }`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <strong className="text-sm">{rev.reviewerName}</strong>
                          <span className="font-mono text-[#D9822B]">
                            {'★'.repeat(rev.rating)}
                            {'☆'.repeat(Math.max(0, 5 - rev.rating))}
                          </span>
                          <span
                            className={`rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold ${sentimentCls}`}
                          >
                            {sentiment.label}
                            {sentiment.score !== null
                              ? ` (${sentiment.score > 0 ? '+' : ''}${sentiment.score})`
                              : ''}
                          </span>
                          <span className="rounded-full border border-[#B08A4A]/35 px-2 py-0.5 font-mono text-[10px]">
                            Size {rev.sizePurchased} ·{' '}
                            {FIT_LABEL_VI[rev.fitFeedback] ?? rev.fitFeedback}
                          </span>
                          <span
                            className={`rounded-full px-2.5 py-0.5 font-mono text-[10px] font-semibold ${
                              hidden
                                ? 'bg-[#8B2E2E] text-white'
                                : 'bg-[#2E6B47]/20 text-[#2E6B47]'
                            }`}
                          >
                            {hidden ? 'ĐÃ ẨN KHỎI STOREFRONT' : 'HIỂN THỊ'}
                          </span>
                        </div>

                        <p className={`text-[11px] ${mutedCls}`}>
                          SP: {rev.productName || rev.productId.slice(0, 14)} ·{' '}
                          {formatDateTime(rev.createdAt)}
                        </p>

                        <p className="mt-1.5 leading-relaxed">{rev.comment}</p>

                        {(() => {
                          const safePhotos = sanitizeSafeImageUrls(rev.photoUrls);
                          if (safePhotos.length === 0) return null;
                          return (
                            <div className="mt-2.5">
                              <div className="mb-1.5 flex flex-wrap items-center gap-2">
                                <span className={`font-mono text-[10px] font-semibold ${goldTextCls}`}>
                                  📷 Ảnh thực tế ({safePhotos.length})
                                </span>
                                {typeof rev.loyaltyBonusAwardedPoints === 'number' &&
                                rev.loyaltyBonusAwardedPoints > 0 ? (
                                  <span className="rounded-full border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 font-mono text-[9.5px] font-semibold text-emerald-500">
                                    +{rev.loyaltyBonusAwardedPoints} điểm Loyalty
                                  </span>
                                ) : null}
                              </div>
                              <div className="flex flex-wrap gap-2">
                                {safePhotos.map((url, idx) => (
                                  <a
                                    key={`${rev.id}-photo-${idx}`}
                                    href={url}
                                    target="_blank"
                                    rel="noreferrer"
                                    title="Mở ảnh đánh giá kích thước đầy đủ"
                                    className="block h-14 w-14 overflow-hidden rounded-xl border border-[#B08A4A]/40 bg-black/10 transition-transform hover:scale-105"
                                  >
                                    <img
                                      src={url}
                                      alt={`Ảnh đánh giá ${idx + 1} của ${rev.reviewerName}`}
                                      className="h-full w-full object-cover"
                                    />
                                  </a>
                                ))}
                              </div>
                            </div>
                          );
                        })()}

                        {rev.moderationNote ? (
                          <p className={`text-[10.5px] italic ${mutedCls}`}>
                            Ghi chú kiểm duyệt: {rev.moderationNote}
                          </p>
                        ) : null}
                      </div>

                      {canModerateReviews ? (
                        <div className="flex shrink-0 items-center gap-2">
                          <button
                            type="button"
                            data-testid={`btn-toggle-review-${rev.id}`}
                            disabled={busyAction === `mod-${rev.id}`}
                            onClick={() => void handleToggleHideReview(rev)}
                            className={`rounded-full px-3.5 py-1.5 text-[10.5px] font-medium transition-colors disabled:opacity-50 ${
                              hidden
                                ? 'bg-[#2E6B47] text-white'
                                : 'border border-[#D9822B]/55 text-[#9A5B13] hover:bg-[#FFF6E5]'
                            }`}
                          >
                            {busyAction === `mod-${rev.id}`
                              ? 'Đang lưu...'
                              : hidden
                                ? 'Hiện lại'
                                : 'Ẩn đánh giá'}
                          </button>

                          <button
                            type="button"
                            data-testid={`btn-delete-review-${rev.id}`}
                            onClick={() => setConfirmDeleteReview(rev)}
                            className="rounded-full border border-[#8B2E2E]/50 px-3 py-1.5 text-[10.5px] font-medium text-[#8B2E2E] hover:bg-[#8B2E2E] hover:text-white"
                          >
                            Xóa
                          </button>
                        </div>
                      ) : null}
                    </div>
                  </article>
                );
              })
            )}
          </div>

          <PaginationBar
            page={reviewPage}
            pageSize={reviewPageSize}
            totalItems={reviewPagination.total}
            onPageChange={setReviewPage}
            onPageSizeChange={(nextSize) => {
              setReviewPageSize(nextSize);
              setReviewPage(1);
            }}
            itemLabel="đánh giá"
            loading={reviewsLoading}
          />
        </section>
      ) : null}

      {/* SUB-TAB 3: NHẬT KÝ THÔNG BÁO EMAIL / ZNS */}
      {activeSubTab === 'notifications' ? (
        <section className={`overflow-hidden rounded-3xl border ${cardCls}`}>
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#B08A4A]/20 px-6 py-4">
            <div>
              <p className={`ledger-eyebrow ${goldTextCls}`}>
                GET /api/v1/admin/notifications/logs · Email SMTP / Zalo ZNS /
                SMS
              </p>
              <h3 className="font-editorial mt-0.5 text-2xl">
                Nhật ký Thông báo Hệ thống ({notifPagination.total})
              </h3>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <input
                type="search"
                value={notifSearch}
                onChange={(e) => {
                  setNotifSearch(e.target.value);
                  setNotifPage(1);
                }}
                placeholder="Tìm người nhận, template, tiêu đề..."
                className={`w-56 rounded-full border px-4 py-1.5 text-xs outline-none ${inputCls}`}
              />

              <select
                value={channelFilter}
                onChange={(e) => {
                  setChannelFilter(e.target.value);
                  setNotifPage(1);
                }}
                aria-label="Lọc kênh thông báo"
                className={`rounded-full border px-3 py-1.5 text-xs ${inputCls}`}
              >
                <option value="ALL">Tất cả kênh</option>
                <option value={NotificationChannel.EMAIL}>EMAIL</option>
                <option value={NotificationChannel.ZALO_ZNS}>ZALO_ZNS</option>
                <option value={NotificationChannel.SMS}>SMS</option>
              </select>

              <select
                value={notifStatusFilter}
                onChange={(e) => {
                  setNotifStatusFilter(e.target.value);
                  setNotifPage(1);
                }}
                aria-label="Lọc trạng thái gửi"
                className={`rounded-full border px-3 py-1.5 text-xs ${inputCls}`}
              >
                <option value="ALL">Tất cả trạng thái</option>
                <option value="SENT">SENT</option>
                <option value="FAILED">FAILED</option>
                <option value="PENDING">PENDING</option>
              </select>
            </div>
          </div>

          <div className="divide-y divide-[#B08A4A]/15">
            {notifsLoading ? (
              <p className={`p-8 text-center text-xs ${mutedCls}`}>
                Đang tải nhật ký thông báo Email / ZNS...
              </p>
            ) : notifLogs.length === 0 ? (
              <p className={`p-8 text-center text-xs ${mutedCls}`}>
                Chưa có bản ghi thông báo nào khớp bộ lọc.
              </p>
            ) : (
              notifLogs.map((log) => {
                const expanded = expandedNotifId === log.id;
                const okStatus = log.status.toUpperCase() === 'SENT';
                return (
                  <div key={log.id} className="px-6 py-3.5 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="space-y-0.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="rounded-full bg-[#1C1410] px-2.5 py-0.5 font-mono text-[10px] text-[#EBCF8F]">
                            {log.channel}
                          </span>
                          <span
                            className={`rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold ${
                              okStatus
                                ? 'bg-emerald-500/15 text-emerald-600'
                                : 'bg-rose-500/15 text-rose-600'
                            }`}
                          >
                            {log.status}
                          </span>
                          <span className="font-mono font-semibold">
                            {log.templateCode}
                          </span>
                          <span className={mutedCls}>→ {log.recipient}</span>
                        </div>
                        {log.subject ? (
                          <p className={`text-[11px] ${mutedCls}`}>
                            Tiêu đề: {log.subject}
                          </p>
                        ) : null}
                      </div>

                      <div className="flex items-center gap-3">
                        <span className={`font-mono text-[10px] ${mutedCls}`}>
                          Retry: {log.retryCount} ·{' '}
                          {formatDateTime(log.sentAt || log.createdAt)}
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedNotifId(expanded ? null : log.id)
                          }
                          className="rounded-full border border-[#B08A4A]/45 px-3 py-1 text-[10px] uppercase tracking-[0.12em] text-[#B08A4A]"
                        >
                          {expanded ? 'Ẩn Payload' : 'Xem Payload'}
                        </button>
                      </div>
                    </div>

                    {expanded ? (
                      <pre className="mt-3 max-h-56 overflow-auto rounded-xl bg-[#16100C] p-3 font-mono text-[11px] text-[#EBCF8F]">
                        {JSON.stringify(
                          log.payload ?? { eventId: log.eventId },
                          null,
                          2,
                        )}
                      </pre>
                    ) : null}
                  </div>
                );
              })
            )}
          </div>

          <PaginationBar
            page={notifPage}
            pageSize={notifPageSize}
            totalItems={notifPagination.total}
            onPageChange={setNotifPage}
            onPageSizeChange={(nextSize) => {
              setNotifPageSize(nextSize);
              setNotifPage(1);
            }}
            itemLabel="nhật ký"
            loading={notifsLoading}
          />
        </section>
      ) : null}

      {/* SLIDE-OVER CUSTOMER DETAIL DRAWER */}
      {selectedCustomer ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Hồ sơ chi tiết khách hàng"
          data-testid="crm-customer-drawer"
          className="fixed inset-0 z-50 flex justify-end bg-[#1C1410]/65 backdrop-blur-xs"
        >
          <div
            className={`adm-drawer-enter flex h-full w-full max-w-xl flex-col overflow-y-auto border-l p-6 shadow-2xl ${cardCls}`}
          >
            <div className="flex items-start justify-between border-b border-[#B08A4A]/25 pb-4">
              <div className="flex items-center gap-3">
                <span className="flex h-11 w-11 items-center justify-center rounded-2xl bg-gradient-to-br from-[#B08A4A] to-[#8A672C] font-mono text-sm font-bold text-[#FBF7EF]">
                  {getInitials(selectedCustomer.fullName)}
                </span>
                <div>
                  <p className={`ledger-eyebrow ${goldTextCls}`}>
                    Customer 360° Profile
                  </p>
                  <h3 className="font-editorial text-2xl">
                    {selectedCustomer.fullName}
                  </h3>
                  <p className={`font-mono text-[11px] ${mutedCls}`}>
                    {selectedCustomer.email}
                    {selectedCustomer.phone ? ` · ${selectedCustomer.phone}` : ''}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSelectedCustomer(null)}
                className="rounded-full border border-[#B08A4A]/40 px-3 py-1 text-xs"
              >
                Đóng
              </button>
            </div>

            {/* VIP + Quota + Trust Score KPIs */}
            <div className="mt-5 grid grid-cols-3 gap-3 text-xs">
              <div className={`rounded-2xl border p-3.5 ${subCardCls}`}>
                <p className={`text-[10px] uppercase ${mutedCls}`}>Hạng VIP</p>
                <p className="mt-1 font-mono text-base font-bold">
                  {selectedCustomer.vipTier || selectedCustomer.loyaltyTier}
                </p>
              </div>
              <div className={`rounded-2xl border p-3.5 ${subCardCls}`}>
                <p className={`text-[10px] uppercase ${mutedCls}`}>
                  Tín nhiệm COD
                </p>
                <p className="mt-1 font-mono text-base font-bold">
                  {Math.round(selectedCustomer.codTrustScore)} / 100
                </p>
              </div>
              <div className={`rounded-2xl border p-3.5 ${subCardCls}`}>
                <p className={`text-[10px] uppercase ${mutedCls}`}>
                  Try-On hôm nay
                </p>
                <p className="mt-1 font-mono text-base font-bold">
                  {selectedCustomer.tryOnQuotaRemaining}/
                  {selectedCustomer.tryOnDailyLimit}
                </p>
              </div>
            </div>

            {/* Stage 8 Loyalty Wallet, Admin Point Adjustment & Ledger */}
            <div
              data-testid="crm-loyalty-wallet-panel"
              className={`mt-5 rounded-2xl border p-4 text-xs ${subCardCls}`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className={`ledger-eyebrow ${goldTextCls}`}>
                    Ví Điểm Thưởng Loyalty (1 điểm = 1.000₫)
                  </p>
                  <p className="mt-1 font-mono text-xl font-bold">
                    {drawerLoyalty ? (
                      <>
                        {new Intl.NumberFormat('vi-VN').format(drawerLoyalty.availablePoints)}{' '}
                        điểm{' '}
                        <span className={`text-xs font-normal ${goldTextCls}`}>
                          (≈ {FORMAT_VND(drawerLoyalty.availablePoints * (drawerLoyalty.pointValueVnd || 1000))})
                        </span>
                      </>
                    ) : drawerLoading ? (
                      <span className={`text-xs font-normal ${mutedCls}`}>Đang tải ví điểm...</span>
                    ) : (
                      <span className={`text-xs font-normal ${mutedCls}`}>0 điểm (chưa phát sinh)</span>
                    )}
                  </p>
                </div>
                {drawerLoyalty?.referralCode ? (
                  <span className="rounded-full border border-[#B08A4A]/45 bg-[#1C1410] px-3 py-1 font-mono text-[10px] font-bold text-[#EBCF8F]">
                    REF: {drawerLoyalty.referralCode}
                  </span>
                ) : null}
              </div>

              {drawerLoyalty ? (
                <div className={`mt-2 flex flex-wrap gap-3 font-mono text-[10.5px] ${mutedCls}`}>
                  <span>Chi tiêu tích lũy: <strong>{FORMAT_VND(drawerLoyalty.lifetimeSpendVnd)}</strong></span>
                  <span>Tổng tích lũy: <strong>{drawerLoyalty.lifetimePointsEarned}đ</strong></span>
                  {drawerLoyalty.nextTier ? (
                    <span>
                      Lên hạng {drawerLoyalty.nextTier}: còn{' '}
                      <strong>{FORMAT_VND(drawerLoyalty.remainingToNextTierVnd ?? 0)}</strong>
                    </span>
                  ) : null}
                </div>
              ) : null}

              {/* Admin Point Adjustment Form (Mandatory Audit Reason) */}
              {canManageCrmLoyalty ? (
                <form
                  onSubmit={handleSubmitLoyaltyAdjust}
                  data-testid="crm-loyalty-adjust-form"
                  className="mt-3.5 space-y-2.5 border-t border-[#B08A4A]/20 pt-3.5"
                >
                  <p className="text-[11px] font-semibold">
                    Điều chỉnh Điểm thủ công (Bắt buộc Lý do Audit)
                  </p>
                  <div className="grid grid-cols-3 gap-2">
                    <select
                      value={adjustDirection}
                      onChange={(e) =>
                        setAdjustDirection(e.target.value as 'ADD' | 'SUBTRACT')
                      }
                      aria-label="Loại điều chỉnh điểm"
                      className={`rounded-xl border px-2.5 py-1.5 text-xs ${inputCls}`}
                    >
                      <option value="ADD">+ Cộng điểm</option>
                      <option value="SUBTRACT">- Trừ điểm</option>
                    </select>
                    <input
                      type="number"
                      min={1}
                      required
                      value={adjustPoints}
                      onChange={(e) => setAdjustPoints(e.target.value)}
                      placeholder="Số điểm (VD: 50)"
                      className={`col-span-2 rounded-xl border px-3 py-1.5 font-mono text-xs outline-none ${inputCls}`}
                    />
                  </div>
                  <input
                    type="text"
                    required
                    minLength={3}
                    value={adjustReason}
                    onChange={(e) => setAdjustReason(e.target.value)}
                    placeholder="Lý do Audit bắt buộc (VD: Bù điểm đơn hàng trễ / Thưởng CSKH VIP)..."
                    className={`w-full rounded-xl border px-3 py-1.5 text-xs outline-none ${inputCls}`}
                  />
                  {adjustError ? (
                    <p role="alert" className="text-[11px] text-rose-500">
                      {adjustError}
                    </p>
                  ) : null}
                  <button
                    type="submit"
                    disabled={adjustSubmitting}
                    data-testid="crm-loyalty-adjust-submit"
                    className={`rounded-full px-4 py-1.5 text-[11px] font-semibold uppercase tracking-[0.12em] disabled:opacity-50 ${
                      darkMode
                        ? 'bg-[#EBCF8F] text-[#1C1410]'
                        : 'bg-[#1C1410] text-[#EBCF8F]'
                    }`}
                  >
                    {adjustSubmitting ? 'Đang ghi sổ...' : 'Ghi sổ Điều chỉnh Điểm'}
                  </button>
                </form>
              ) : null}

              {/* Point Ledger History */}
              <div className="mt-3.5 border-t border-[#B08A4A]/20 pt-3">
                <p className={`mb-2 font-mono text-[10px] uppercase ${goldTextCls}`}>
                  Sổ cái Biến động Điểm ({drawerLedgerItems.length})
                </p>
                {drawerLedgerItems.length === 0 ? (
                  <p className={`text-[11px] ${mutedCls}`}>
                    Chưa có giao dịch tích/đổi điểm nào.
                  </p>
                ) : (
                  <div className="overflow-hidden rounded-xl border border-[#B08A4A]/20">
                    <div className="space-y-1.5 p-2">
                      {drawerLedgerPag.paginatedItems.map((tx: LoyaltyPointLedgerDto) => (
                        <div
                          key={tx.id}
                          className="flex items-start justify-between gap-2 rounded-xl border border-[#B08A4A]/20 px-2.5 py-2 text-[11px]"
                        >
                          <div className="min-w-0">
                            <span className="font-semibold">
                              {LOYALTY_TX_LABEL_VI[tx.txType] ?? tx.txType}
                            </span>
                            {tx.orderCode ? (
                              <span className={`ml-1.5 font-mono text-[10px] ${mutedCls}`}>
                                #{tx.orderCode}
                              </span>
                            ) : null}
                            {tx.note ? (
                              <p className={`truncate text-[10.5px] ${mutedCls}`} title={tx.note}>
                                {tx.note}
                              </p>
                            ) : null}
                          </div>
                          <div className="shrink-0 text-right font-mono tabular-nums">
                            <span
                              className={`font-bold ${
                                tx.pointsDelta >= 0 ? 'text-emerald-500' : 'text-rose-500'
                              }`}
                            >
                              {tx.pointsDelta > 0 ? `+${tx.pointsDelta}` : tx.pointsDelta}
                            </span>
                            <p className={`whitespace-nowrap text-[10px] ${mutedCls}`}>
                              Còn {tx.balanceAfter} · {formatDateTime(tx.createdAt)}
                            </p>
                          </div>
                        </div>
                      ))}
                    </div>
                    <PaginationBar
                      page={drawerLedgerPag.page}
                      pageSize={drawerLedgerPag.pageSize}
                      totalItems={drawerLedgerPag.totalItems}
                      onPageChange={drawerLedgerPag.setPage}
                      onPageSizeChange={drawerLedgerPag.setPageSize}
                      pageSizeOptions={drawerLedgerPag.pageSizeOptions}
                      itemLabel="giao dịch"
                      compact
                    />
                  </div>
                )}
              </div>
            </div>

            {/* Order History */}
            <div className="mt-6 space-y-2.5 text-xs">
              <p className={`ledger-eyebrow ${goldTextCls}`}>
                Lịch sử Đơn hàng ({drawerOrders.length})
              </p>
              {!canReadOrders ? (
                <p className={`rounded-2xl border p-4 ${subCardCls} ${mutedCls}`}>
                  Vai trò hiện tại không có quyền <code>order.read</code> để xem
                  chi tiết đơn hàng.
                </p>
              ) : drawerLoading ? (
                <p className={`p-4 text-center ${mutedCls}`}>
                  Đang tải lịch sử đơn hàng &amp; RMA...
                </p>
              ) : drawerOrders.length === 0 ? (
                <p className={`rounded-2xl border p-4 ${subCardCls} ${mutedCls}`}>
                  Khách hàng chưa có đơn hàng nào.
                </p>
              ) : (
                <div className="space-y-2.5">
                  {drawerOrdersPag.paginatedItems.map((ord) => (
                    <div
                      key={ord.id}
                      className={`rounded-2xl border p-3.5 ${subCardCls}`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="whitespace-nowrap font-mono font-bold tabular-nums">
                          {ord.orderCode}
                        </span>
                        <span className="whitespace-nowrap font-mono text-[10.5px] font-semibold">
                          {ORDER_STATUS_VI[ord.status] ?? ord.status}
                        </span>
                      </div>
                      <p className={`mt-1 whitespace-nowrap font-mono text-[11px] tabular-nums ${mutedCls}`}>
                        {formatDateTime(ord.createdAt)} · {ord.paymentMethod} ·{' '}
                        <strong>{FORMAT_VND(ord.totalAmountVnd)}</strong>
                      </p>
                    </div>
                  ))}
                  <div className="overflow-hidden rounded-2xl border border-[#B08A4A]/20">
                    <PaginationBar
                      page={drawerOrdersPag.page}
                      pageSize={drawerOrdersPag.pageSize}
                      totalItems={drawerOrdersPag.totalItems}
                      onPageChange={drawerOrdersPag.setPage}
                      onPageSizeChange={drawerOrdersPag.setPageSize}
                      pageSizeOptions={drawerOrdersPag.pageSizeOptions}
                      itemLabel="đơn hàng"
                      compact
                    />
                  </div>
                </div>
              )}
            </div>

            {/* RMA History */}
            <div className="mt-6 space-y-2.5 text-xs">
              <p className={`ledger-eyebrow ${goldTextCls}`}>
                Lịch sử Đổi / Trả hàng RMA ({drawerRmas.length})
              </p>
              {drawerRmas.length === 0 ? (
                <p className={`rounded-2xl border p-4 ${subCardCls} ${mutedCls}`}>
                  Chưa phát sinh yêu cầu RMA nào.
                </p>
              ) : (
                <div className="space-y-2.5">
                  {drawerRmasPag.paginatedItems.map((rma) => (
                    <div
                      key={rma.id}
                      className={`rounded-2xl border p-3.5 ${subCardCls}`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="whitespace-nowrap font-mono font-bold tabular-nums">
                          {rma.rmaCode}
                        </span>
                        <span className="whitespace-nowrap rounded-full bg-[#1C1410] px-2 py-0.5 font-mono text-[10px] text-[#EBCF8F]">
                          {rma.status}
                        </span>
                      </div>
                      <p className={`mt-1 text-[11px] ${mutedCls}`}>
                        {rma.type} · {rma.reasonCode} ·{' '}
                        {formatDateTime(rma.createdAt)}
                      </p>
                    </div>
                  ))}
                  <div className="overflow-hidden rounded-2xl border border-[#B08A4A]/20">
                    <PaginationBar
                      page={drawerRmasPag.page}
                      pageSize={drawerRmasPag.pageSize}
                      totalItems={drawerRmasPag.totalItems}
                      onPageChange={drawerRmasPag.setPage}
                      onPageSizeChange={drawerRmasPag.setPageSize}
                      pageSizeOptions={drawerRmasPag.pageSizeOptions}
                      itemLabel="yêu cầu RMA"
                      compact
                    />
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      ) : null}

      {/* MODAL: Confirm Delete Review */}
      {confirmDeleteReview ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Xác nhận xóa đánh giá"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1C1410]/70 p-4 backdrop-blur-sm"
        >
          <div className="w-full max-w-md rounded-3xl border border-[#8B2E2E]/40 bg-[#FBF7EF] p-6 text-[#1C1410] shadow-2xl">
            <p className="ledger-eyebrow text-[#8B2E2E]">
              DELETE /api/v1/admin/reviews/:id
            </p>
            <h3 className="font-editorial mt-1 text-3xl">
              Xác nhận xóa đánh giá?
            </h3>
            <p className="mt-2 text-xs text-[#5C4B41]">
              Đánh giá của <strong>{confirmDeleteReview.reviewerName}</strong> sẽ
              bị xóa/lưu trữ và điểm đánh giá trung bình của sản phẩm sẽ được
              tính lại.
            </p>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmDeleteReview(null)}
                className="rounded-full border border-[#B08A4A]/40 px-4 py-2 text-xs text-[#5C4B41]"
              >
                Hủy
              </button>
              <button
                type="button"
                disabled={busyAction === `del-${confirmDeleteReview.id}`}
                onClick={() => void handleConfirmDeleteReview()}
                className="rounded-full bg-[#8B2E2E] px-5 py-2 text-xs font-medium uppercase tracking-[0.14em] text-white disabled:opacity-50"
              >
                {busyAction === `del-${confirmDeleteReview.id}`
                  ? 'Đang xóa...'
                  : 'Xác nhận xóa'}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
