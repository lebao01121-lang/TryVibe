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
  YAME_LOYALTY_TIERS,
  computeYaMeVipDiscountPct,
  normalizeLoyaltyTier,
  resolveYaMeRolling12mTier,
  type AdminCustomerSummaryDto,
  type CustomerRfmSnapshotDto,
  type LoyaltyPointLedgerDto,
  type LoyaltyWalletDto,
  type NotificationLogDto,
  type OrderDTO,
  type PosVipLookupResultDto,
  type RmaRequestDTO,
  type VerifiedReviewDto,
  type VoucherCodePoolDto,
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
  isSafeExternalHttpUrl,
  hasAdminPermission,
  hasAnyAdminPermission,
  normalizeAdminMediaUrl,
  type PaginationMeta,
} from '@/lib/api-client';
import {
  formatDateTimeVi as formatDateTime,
  formatIntegerVi,
  formatVnd as FORMAT_VND,
} from '@/lib/admin-format';
import { usePagination } from '@/hooks/usePagination';
import { AdminModalShell } from '@/components/AdminModalShell';
import { PaginationBar } from '@/components/PaginationBar';
import { dispatchAdminNavigate } from '@/lib/admin-cross-tab-intent';
import { emitPortalToast } from '../PortalToastBanner';
import { fetchAdminCatalogSkuDirectory } from './procurement/procurement-utils';

export type CrmFocusedPage = 'CUSTOMERS' | 'REVIEWS';

export interface CrmModerationTabProps {
  roles: readonly Role[];
  darkMode?: boolean;
  focusedPage?: CrmFocusedPage;
  onRefreshOverview?: () => void;
}

type CrmSubTab = 'customers' | 'reviews' | 'notifications';
type SentimentFilter = 'ALL' | 'POSITIVE' | 'NEUTRAL' | 'NEGATIVE';
type HiddenFilter = 'ALL' | 'VISIBLE' | 'HIDDEN';

interface ExtendedAdminReview extends VerifiedReviewDto {
  productName?: string;
  productSlug?: string;
  skuCode?: string;
  thumbnailUrl?: string | null;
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
  [LoyaltyTxType.CLAWBACK_RMA]: 'Thu hồi khi đổi trả',
  [LoyaltyTxType.EXPIRE]: 'Hết hạn điểm',
  [LoyaltyTxType.ADMIN_ADJUST]: 'Điều chỉnh Quản trị',
};

const VIP_TIER_LABEL_VI: Record<string, string> = {
  SLEEPING: 'Ngủ đông',
  MEMBER: 'Thành viên',
  SILVER: 'Hạng Bạc',
  GOLD: 'Hạng Vàng',
  PLATINUM: 'Hạng Bạch Kim',
  DIAMOND: 'Hạng Kim Cương',
};

function formatVipTierVi(tier: string | null | undefined): string {
  const key = String(tier ?? '').trim().toUpperCase();
  return VIP_TIER_LABEL_VI[key] ?? 'Thành viên';
}

const YAME_VIP_6_TIERS = [
  {
    tier: 'SLEEPING',
    discount: '5%–15%',
    threshold: '0₫ / 12 tháng',
    perk: 'Giữ nguyên % chiết khấu trọn đời (5% + 1%/1tr, trần 15%)',
  },
  {
    tier: 'MEMBER',
    discount: '5%+',
    threshold: '> 0 – 999.999₫ / 12 tháng',
    perk: 'Miễn phí giao từ 50K · Đổi hàng 14 ngày · Bảo hành 365 ngày',
  },
  {
    tier: 'SILVER',
    discount: '6%+',
    threshold: '1.000.000₫+ / 12 tháng',
    perk: 'Ví ưu đãi Sinh nhật + tích lũy chiết khấu trọn đời',
  },
  {
    tier: 'GOLD',
    discount: '10%+',
    threshold: '5.000.000₫+ / 12 tháng',
    perk: 'Phiếu Hoàn tiền Ví ưu đãi & đặc quyền mở bán sớm',
  },
  {
    tier: 'PLATINUM',
    discount: '15%',
    threshold: '10.000.000₫+ / 12 tháng',
    perk: 'Chạm trần giảm trực tiếp 15% hàng nguyên giá / giảm -5%',
  },
  {
    tier: 'DIAMOND',
    discount: '15%',
    threshold: '20.000.000₫+ / 12 tháng',
    perk: 'Hạng cao nhất · Quà VIP đặc biệt & ưu tiên giữ đồ cửa hàng',
  },
] as const;

const SENTIMENT_LABEL_VI: Record<'POSITIVE' | 'NEUTRAL' | 'NEGATIVE', string> = {
  POSITIVE: 'Tích cực',
  NEUTRAL: 'Trung lập',
  NEGATIVE: 'Tiêu cực',
};

const NOTIF_CHANNEL_LABEL_VI: Record<string, string> = {
  EMAIL: 'Email',
  ZALO_ZNS: 'Zalo ZNS',
  SMS: 'Tin nhắn SMS',
};

const NOTIF_STATUS_LABEL_VI: Record<string, string> = {
  SENT: 'Đã gửi',
  FAILED: 'Gửi lỗi',
  PENDING: 'Đang chờ gửi',
};

const PAYMENT_METHOD_LABEL_VI: Record<string, string> = {
  COD: 'Thu hộ (COD)',
  VIETQR: 'Chuyển khoản VietQR',
  SEPAY: 'Chuyển khoản SePay',
  BANK_TRANSFER: 'Chuyển khoản ngân hàng',
  CASH: 'Tiền mặt tại quầy',
  CARD: 'Thẻ ngân hàng',
};

const RMA_STATUS_LABEL_VI: Record<string, string> = {
  REQUESTED: 'Chờ duyệt',
  PENDING: 'Chờ duyệt',
  APPROVED: 'Đã duyệt',
  IN_TRANSIT: 'Đang gửi hàng về',
  RECEIVED: 'Đã nhận hàng đổi',
  QC_PASSED: 'Đạt kiểm định',
  COMPLETED: 'Hoàn tất',
  REJECTED: 'Đã từ chối',
  CANCELLED: 'Đã hủy',
};

const RMA_TYPE_LABEL_VI: Record<string, string> = {
  EXCHANGE: 'Đổi size / mẫu',
  RETURN_REFUND: 'Trả hàng hoàn tiền',
  REFUND: 'Hoàn tiền',
  WARRANTY: 'Bảo hành 365 ngày',
  REPAIR: 'Sửa chữa bảo hành',
};

const OFFER_KIND_LABEL_VI: Record<string, string> = {
  BIRTHDAY: 'Quà sinh nhật',
  CASHBACK: 'Hoàn tiền VIP',
  CAMPAIGN: 'Chiến dịch ưu đãi',
};

const VOUCHER_STATUS_LABEL_VI: Record<string, string> = {
  ACTIVE: 'Khả dụng',
  AVAILABLE: 'Khả dụng',
  ISSUED: 'Khả dụng',
  USED: 'Đã sử dụng',
  REDEEMED: 'Đã sử dụng',
  EXPIRED: 'Đã hết hạn',
};

function resolveReviewModerationBadge(rev: ExtendedAdminReview): {
  labelVi: string;
  tone: 'approved' | 'pending' | 'rejected';
} {
  const raw = String(rev.moderationStatus ?? '').trim().toUpperCase();
  if (isReviewHidden(rev) || raw === 'REJECTED' || raw === 'HIDDEN') {
    return { labelVi: 'Đã từ chối', tone: 'rejected' };
  }
  if (raw === 'PENDING') {
    return { labelVi: 'Chờ duyệt', tone: 'pending' };
  }
  return { labelVi: 'Đã duyệt hiển thị', tone: 'approved' };
}

export function sanitizeSafeImageUrls(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((x) => (typeof x === 'string' ? x.trim() : ''))
    .filter((url) => isSafeExternalHttpUrl(url));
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
  focusedPage,
  onRefreshOverview,
}: CrmModerationTabProps) {
  const canModerateReviews = hasAnyAdminPermission(roles, [
    Permission.ORDER_MANAGE,
    Permission.CATALOG_PRODUCT_WRITE,
  ]);
  const canReadOrders = hasAdminPermission(roles, Permission.ORDER_READ);
  const canManageCrmLoyalty =
    roles.includes(Role.SUPER_ADMIN) ||
    hasAnyAdminPermission(roles, [
      Permission.MARKETING_CAMPAIGN_MANAGE,
      Permission.ORDER_MANAGE,
    ]);

  const [activeSubTab, setActiveSubTab] = useState<CrmSubTab>(() =>
    focusedPage === 'REVIEWS' ? 'reviews' : 'customers',
  );
  const [showVipLookupDrawer, setShowVipLookupDrawer] = useState(false);

  useEffect(() => {
    if (focusedPage === 'REVIEWS') {
      setActiveSubTab('reviews');
    } else if (focusedPage === 'CUSTOMERS') {
      setActiveSubTab('customers');
    }
  }, [focusedPage]);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  // Stage 8 RFM 6-cell Matrix state
  const [rfmBuckets, setRfmBuckets] = useState<RfmSegmentSummaryBucket[]>([]);
  const [rfmSnapshots, setRfmSnapshots] = useState<CustomerRfmSnapshotDto[]>([]);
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
  const [drawerOfferWallet, setDrawerOfferWallet] = useState<VoucherCodePoolDto[]>([]);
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
  const [catalogSkus, setCatalogSkus] = useState<
    Awaited<ReturnType<typeof fetchAdminCatalogSkuDirectory>>
  >([]);

  // Monotonic request sequence refs & mount guard to prevent stale/out-of-order
  // async responses from flashing obsolete errors or overwriting fresher data.
  const mountedRef = useRef(true);
  const customersReqSeqRef = useRef(0);
  const reviewsReqSeqRef = useRef(0);
  const notifsReqSeqRef = useRef(0);
  const rfmReqSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    void fetchAdminCatalogSkuDirectory().then((items) => {
      if (mountedRef.current) setCatalogSkus(items);
    });
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const productPhotoLookup = useMemo(() => {
    const byKey = new Map<
      string,
      { thumbnailUrl: string | null; productName: string }
    >();
    for (const item of catalogSkus) {
      const thumb = normalizeAdminMediaUrl(item.thumbnailUrl);
      const entry = { thumbnailUrl: thumb, productName: item.productName };
      if (item.productId) {
        const existing = byKey.get(item.productId);
        if (!existing || (!existing.thumbnailUrl && thumb)) {
          byKey.set(item.productId, entry);
        }
      }
      if (item.skuId) byKey.set(item.skuId, entry);
      if (item.skuCode) byKey.set(item.skuCode.toUpperCase(), entry);
      if (item.productName) {
        const nameKey = item.productName.trim().toLowerCase();
        const existingByName = byKey.get(nameKey);
        if (!existingByName || (!existingByName.thumbnailUrl && thumb)) {
          byKey.set(nameKey, entry);
        }
      }
    }
    return byKey;
  }, [catalogSkus]);

  // Load Customers
  const loadCustomers = useCallback(async () => {
    const reqId = ++customersReqSeqRef.current;
    setCustomersLoading(true);
    setErrorBanner(null);
    const rfmFiltering = selectedRfmFilter !== 'ALL';
    const qs = buildQueryString({
      q: customerSearch.trim() || undefined,
      vipTier: tierFilter !== 'ALL' ? tierFilter : undefined,
      rfmSegment: rfmFiltering ? selectedRfmFilter : undefined,
      page: rfmFiltering ? 1 : customerPage,
      limit: rfmFiltering ? 200 : customerPageSize,
    });
    const res = await adminFetch<unknown>(`/api/v1/admin/customers${qs}`);
    if (!mountedRef.current || reqId !== customersReqSeqRef.current) return;
    if (res.ok) {
      const parsed = extractPaginatedList<AdminCustomerSummaryDto>(
        res.data,
        ['items', 'customers', 'users', 'list'],
        rfmFiltering ? 200 : customerPageSize,
      );
      setCustomers(parsed.items);
      setCustomerPagination(parsed.pagination);
      if (
        !rfmFiltering &&
        customerPage > parsed.pagination.totalPages &&
        parsed.pagination.totalPages >= 1
      ) {
        setCustomerPage(parsed.pagination.totalPages);
      }
    } else {
      setErrorBanner(
        res.error?.message ||
          'Chưa thể tải danh sách khách hàng VIP lúc này.',
      );
    }
    setCustomersLoading(false);
  }, [customerPage, customerPageSize, customerSearch, selectedRfmFilter, tierFilter]);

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
          'Chưa thể tải danh sách đánh giá sao cần kiểm duyệt lúc này.',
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
          'Chưa thể tải nhật ký gửi thông báo Email / Zalo ZNS lúc này.',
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
        title: 'Đã tính lại phân khúc khách hàng',
        message: 'Đã tổng hợp dữ liệu đơn hàng thực tế và cập nhật 6 nhóm phân khúc khách hàng.',
      });
      await loadRfmSegments();
      onRefreshOverview?.();
    } else {
      emitPortalToast({
        kind: 'error',
        title: 'Tính lại phân khúc thất bại',
        message: res.error?.message || 'Không thể chạy tính lại phân khúc lúc này.',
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

  const [vipProbeInput, setVipProbeInput] = useState('');
  const [vipProbeResult, setVipProbeResult] =
    useState<PosVipLookupResultDto | null>(null);
  const [vipProbeError, setVipProbeError] = useState<string | null>(null);
  const [vipProbeBusy, setVipProbeBusy] = useState(false);

  const handleVipInspectorLookup = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const q = vipProbeInput.trim();
    if (!q) return;
    setVipProbeBusy(true);
    setVipProbeError(null);
    const param = q.toUpperCase().startsWith('YMVIP-')
      ? `vipBarcode=${encodeURIComponent(q)}`
      : `phone=${encodeURIComponent(q)}`;
    const res = await adminFetch<PosVipLookupResultDto>(
      `/api/v1/admin/crm/vip-lookup?${param}`,
    );
    setVipProbeBusy(false);
    if (res.ok && res.data) setVipProbeResult(res.data);
    else {
      setVipProbeResult(null);
      setVipProbeError(res.error?.message || 'Không tìm thấy số điện thoại hoặc mã thẻ thành viên hợp lệ.');
    }
  };

  const loadCustomerLoyalty = useCallback(async (userId: string, phone?: string | null) => {
    const [loyaltyRes, walletRes] = await Promise.all([
      adminFetch<LoyaltyWalletDto>(
        `/api/v1/admin/crm/customers/${encodeURIComponent(userId)}/loyalty`,
      ),
      phone
        ? adminFetch<PosVipLookupResultDto>(
            `/api/v1/admin/crm/vip-lookup?phone=${encodeURIComponent(phone)}`,
          )
        : Promise.resolve({ ok: false, data: null } as const),
    ]);
    setDrawerLoyalty(loyaltyRes.ok && loyaltyRes.data ? loyaltyRes.data : null);
    setDrawerOfferWallet(
      walletRes.ok && walletRes.data ? walletRes.data.availableVouchers : [],
    );
  }, []);

  // Open Customer Detail Drawer & load live order/RMA + Loyalty Wallet/Ledger
  const handleOpenCustomerDrawer = async (
    customer: AdminCustomerSummaryDto,
  ) => {
    setSelectedCustomer(customer);
    setDrawerLoyalty(null);
    setDrawerOfferWallet([]);
    setAdjustPoints('');
    setAdjustReason('');
    setAdjustError(null);
    setDrawerLoading(true);

    const loyaltyPromise = loadCustomerLoyalty(customer.id, customer.phone);

    if (!canReadOrders) {
      setDrawerOrders([]);
      setDrawerRmas([]);
      await loyaltyPromise;
      setDrawerLoading(false);
      return;
    }

    const encodedCustomerQuery = encodeURIComponent(customer.email.trim());
    const [ordersRes, rmasRes] = await Promise.all([
      adminFetch<unknown>(`/api/v1/admin/orders?q=${encodedCustomerQuery}&limit=100`),
      adminFetch<unknown>(`/api/v1/admin/rma?q=${encodedCustomerQuery}&limit=100`),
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
      setAdjustError('Vui lòng nhập lý do điều chỉnh bắt buộc (tối thiểu 3 ký tự).');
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
        title: 'Đã điều chỉnh điểm thưởng (Đã lưu nhật ký)',
        message: `Đã ${pointsDelta > 0 ? `cộng +${pointsDelta}` : `trừ ${pointsDelta}`} điểm cho ${selectedCustomer.fullName}.`,
      });
      await loadCustomerLoyalty(selectedCustomer.id);
      onRefreshOverview?.();
    } else {
      setAdjustError(
        res.error?.message || 'Không thể điều chỉnh điểm thành viên (kiểm tra số dư hoặc xác thực 2 lớp).',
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
        title: 'Đã cập nhật kiểm duyệt đánh giá',
        message: nextHidden
          ? `Đã ẩn đánh giá của ${rev.reviewerName} khỏi trang bán hàng.`
          : `Đã duyệt hiển thị lại đánh giá của ${rev.reviewerName} trên trang bán hàng.`,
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
      const tier = normalizeLoyaltyTier(c.vipTier || c.loyaltyTier);
      if (tierFilter !== 'ALL' && tier !== tierFilter) return false;
      if (selectedRfmFilter !== 'ALL') {
        const snap = rfmByUserId.get(c.id);
        const dtoSeg = (c as AdminCustomerSummaryDto & { rfmSegment?: string }).rfmSegment;
        const effectiveSeg = snap?.segment ?? dtoSeg;
        if (!effectiveSeg || effectiveSeg !== selectedRfmFilter) return false;
      }
      if (q) {
        const hay = `${c.fullName} ${c.email} ${c.phone ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [customerSearch, customers, rfmByUserId, selectedRfmFilter, tierFilter]);

  const effectiveCustomerTotal =
    selectedRfmFilter !== 'ALL' ? visibleCustomers.length : customerPagination.total;
  const safeCustomerPage = useMemo(() => {
    const maxPages = Math.max(1, Math.ceil(effectiveCustomerTotal / customerPageSize));
    return Math.min(customerPage, maxPages);
  }, [customerPage, customerPageSize, effectiveCustomerTotal]);
  const pagedCustomers = useMemo(() => {
    if (selectedRfmFilter === 'ALL') return visibleCustomers;
    const start = (safeCustomerPage - 1) * customerPageSize;
    return visibleCustomers.slice(start, start + customerPageSize);
  }, [customerPageSize, safeCustomerPage, selectedRfmFilter, visibleCustomers]);

  // Client-side pagination for Customer Detail Drawer lists
  const drawerLedgerItems = useMemo(
    () => drawerLoyalty?.ledger ?? [],
    [drawerLoyalty],
  );
  const drawerLedgerPag = usePagination(drawerLedgerItems, {
    defaultPageSize: 10,
    resetDeps: [selectedCustomer?.id],
  });
  const drawerOfferWalletPag = usePagination(drawerOfferWallet, {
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
  const cardCls = 'border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text)]';
  const subCardCls = 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]';
  const mutedCls = 'text-[var(--adm-text-muted)]';
  const goldTextCls = 'text-[var(--adm-text)]';
  const inputCls = 'border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text)] placeholder:text-[var(--adm-text-muted)] focus:border-[var(--adm-text)]';
  const tableHeadCls = 'border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]';
  const rowHoverCls = 'hover:bg-[var(--adm-surface-subtle)]';

  const getTierBadgeCls = (tier: LoyaltyTier): string => {
    switch (tier) {
      case LoyaltyTier.DIAMOND:
        return darkMode ? 'border-sky-400/45 bg-sky-950/60 text-sky-200' : 'border-sky-500/40 bg-sky-50 text-sky-900';
      case LoyaltyTier.GOLD:
      return darkMode ? 'border-amber-400/45 bg-amber-950/45 text-amber-200' : 'border-[#B45309]/35 bg-[#B45309]/10 text-[#B45309]';
      case LoyaltyTier.SILVER:
        return darkMode ? 'border-zinc-400/40 bg-zinc-800 text-zinc-200' : 'border-zinc-400/50 bg-zinc-100 text-zinc-800';
      default:
        return 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]';
    }
  };

  return (
    <div data-testid="crm-moderation-tab" className="space-y-4">
      {/* Compact ~56px Header */}
      <section className={`rounded-2xl border px-5 py-3 ${cardCls}`}>
        <div className="flex min-h-[44px] flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h2 className="text-base font-bold tracking-tight">
              {focusedPage === 'CUSTOMERS'
                ? 'Hồ sơ Khách hàng & Hạng VIP'
                : focusedPage === 'REVIEWS'
                  ? 'Duyệt Đánh giá Sao Sản phẩm'
                  : 'Khách VIP & Đánh giá sao'}
            </h2>
            <p className={`mt-0.5 truncate text-xs ${mutedCls}`}>
              {focusedPage === 'CUSTOMERS'
                ? 'Quản lý danh bạ khách hàng thành viên, phân nhóm sức mua, tín nhiệm nhận hàng COD và tra cứu thẻ VIP.'
                : focusedPage === 'REVIEWS'
                  ? 'Kiểm duyệt đánh giá sao sản phẩm, đối chiếu ảnh thật trên kệ và ảnh khách chụp thực tế.'
                  : 'Quản lý hạng thành viên VIP, tín nhiệm nhận hàng thu hộ, kiểm duyệt đánh giá sao sản phẩm và nhật ký thông báo.'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {!focusedPage
              ? (
                  [
                    ['customers', '1. Khách hàng VIP & Tín nhiệm'],
                    ['reviews', '2. Kiểm duyệt Đánh giá sao'],
                    ['notifications', '3. Nhật ký Thông báo'],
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
                      className={`rounded-xl px-3.5 py-1.5 text-xs font-medium transition-colors ${
                        active
                          ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                          : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)] hover:border-[var(--adm-text)]'
                      }`}
                    >
                      {label}
                    </button>
                  );
                })
              : null}

            {activeSubTab === 'customers' ? (
              <button
                type="button"
                data-testid="crm-open-vip-lookup-drawer-btn"
                onClick={() => setShowVipLookupDrawer(true)}
                className="rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-1.5 text-xs font-semibold text-[var(--adm-text)] hover:opacity-85"
              >
                Tra cứu nhanh SĐT / Mã VIP
              </button>
            ) : null}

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
              className="rounded-xl bg-[var(--adm-text)] px-3.5 py-1.5 text-xs font-semibold text-[var(--adm-surface)] hover:opacity-90"
            >
              Làm mới
            </button>
          </div>
        </div>

        {errorBanner ? (
          <div
            role="alert"
            className={`mt-3 rounded-xl border px-3.5 py-2.5 text-xs ${
              darkMode ? 'border-rose-500/45 bg-rose-500/15 text-rose-200' : 'border-rose-500/35 bg-rose-500/12 text-rose-700'
            }`}
          >
            {errorBanner}
          </div>
        ) : null}
      </section>

      {/* SUB-TAB 1: DANH BẠ KHÁCH HÀNG VIP ABOVE THE FOLD */}
      {activeSubTab === 'customers' ? (
        <div className="space-y-4">
          <section className={`overflow-hidden rounded-2xl border ${cardCls}`}>
            {/* Compact 1-Row RFM Segment Filter Pill Strip */}
            <div
              data-testid="crm-rfm-matrix"
              className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-5 py-2.5"
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setSelectedRfmFilter('ALL');
                    setCustomerPage(1);
                  }}
                  className={`whitespace-nowrap rounded-full px-3 py-1 text-[11px] font-semibold transition-colors ${
                    selectedRfmFilter === 'ALL'
                      ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                      : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]'
                  }`}
                >
                  Tất cả khách ({customerPagination.total})
                </button>
                {rfmMatrixCells.map((cell) => {
                  const meta = RFM_CELL_META[cell.segment];
                  const isSelected = selectedRfmFilter === cell.segment;
                  return (
                    <button
                      key={cell.segment}
                      type="button"
                      data-testid={`rfm-cell-${cell.segment}`}
                      title={`${meta.ruleHint} · ${FORMAT_VND(cell.totalMonetaryVnd)} (${cell.revenueSharePct.toFixed(1)}% doanh thu)`}
                      onClick={() => {
                        setSelectedRfmFilter((prev) =>
                          prev === cell.segment ? 'ALL' : cell.segment,
                        );
                        setCustomerPage(1);
                      }}
                      className={`whitespace-nowrap rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
                        isSelected
                          ? 'bg-[var(--adm-text)] text-[var(--adm-surface)] font-semibold'
                          : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text)] hover:border-[var(--adm-text)]'
                      }`}
                    >
                      {meta.labelVi} ({cell.customerCount})
                    </button>
                  );
                })}
              </div>

              <div className="flex items-center gap-2">
                {rfmTotalMonetaryVnd > 0 ? (
                  <span className={`whitespace-nowrap font-mono text-[10.5px] tabular-nums ${mutedCls}`}>
                    Chi tiêu nhóm: {FORMAT_VND(rfmTotalMonetaryVnd)}
                  </span>
                ) : null}
                <button
                  type="button"
                  data-testid="crm-rfm-recompute-btn"
                  disabled={rfmRecomputing || rfmLoading}
                  onClick={() => void handleRecomputeRfm()}
                  className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1 text-[11px] font-medium text-[var(--adm-text)] hover:opacity-85 disabled:opacity-50"
                >
                  {rfmRecomputing ? 'Đang cập nhật...' : 'Tính lại nhóm khách'}
                </button>
              </div>
            </div>

            {/* Customer Directory Toolbar */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--adm-border)] px-5 py-3">
              <div>
                <h3 className="text-sm font-semibold">
                  Danh bạ Khách hàng VIP ({effectiveCustomerTotal})
                  {selectedRfmFilter !== 'ALL'
                    ? ` · Nhóm ${RFM_CELL_META[selectedRfmFilter]?.labelVi ?? selectedRfmFilter}`
                    : ''}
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
                  placeholder="Tìm tên, email, SĐT khách hàng..."
                  className={`w-60 rounded-full border px-4 py-1.5 text-xs outline-none ${inputCls}`}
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
                  <option value="ALL">Tất cả 6 hạng thành viên</option>
                  {YAME_LOYALTY_TIERS.map((tier) => (
                    <option key={tier} value={tier}>
                      {formatVipTierVi(tier)}
                    </option>
                  ))}
                </select>
              </div>
            </div>

          <div className="overflow-x-auto w-full">
            <table className="w-full text-left text-xs">
              <thead
                className={`text-[10px] uppercase tracking-[0.12em] ${tableHeadCls}`}
              >
                <tr>
                  <th className="px-4 py-3">Khách hàng</th>
                  <th className="whitespace-nowrap px-3.5 py-3">Hạng thành viên</th>
                  <th className="whitespace-nowrap px-3.5 py-3">Lượt thử đồ AI (Còn / Ngày)</th>
                  <th className="whitespace-nowrap px-3.5 py-3">Tín nhiệm nhận hàng</th>
                  <th className="whitespace-nowrap px-3.5 py-3 text-right">Đơn hàng / Đổi trả</th>
                  <th className="whitespace-nowrap px-4 py-3 text-right">Hồ sơ</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--adm-border)]">
                {customersLoading ? (
                  <tr>
                    <td
                      colSpan={6}
                      className={`px-6 py-8 text-center text-xs ${mutedCls}`}
                    >
                      Đang tải danh sách khách hàng VIP...
                    </td>
                  </tr>
                ) : pagedCustomers.length === 0 ? (
                  <tr>
                    <td
                      colSpan={6}
                      className={`px-6 py-8 text-center text-xs ${mutedCls}`}
                    >
                      Không tìm thấy khách hàng nào khớp bộ lọc.
                    </td>
                  </tr>
                ) : (
                  pagedCustomers.map((c) => {
                    const tier = normalizeLoyaltyTier(c.vipTier || c.loyaltyTier);
                    const vipPct =
                      c.vipDiscountPct ??
                      computeYaMeVipDiscountPct(c.lifetimeSpendVnd ?? 0);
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
                    const rfmSnap = rfmByUserId.get(c.id);
                    return (
                      <tr key={c.id} className={rowHoverCls}>
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-3">
                            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[var(--adm-text)] font-mono text-[11px] font-bold text-[var(--adm-surface)]">
                              {getInitials(c.fullName)}
                            </span>
                            <div className="min-w-0">
                              <p className="max-w-[210px] truncate font-semibold" title={c.fullName}>
                                {c.fullName}
                              </p>
                              <p
                                className={`max-w-[230px] truncate font-mono text-[10.5px] ${mutedCls}`}
                                title={`${c.email}${c.phone ? ` · ${c.phone}` : ''}`}
                              >
                                {c.email}
                                {c.phone ? ` · ${c.phone}` : ''}
                              </p>
                            </div>
                          </div>
                        </td>
                        <td className="whitespace-nowrap px-3.5 py-3">
                          <div className="flex flex-wrap items-center gap-1">
                            <span
                              className={`inline-flex whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold tabular-nums ${getTierBadgeCls(tier)}`}
                            >
                              {formatVipTierVi(tier)} · -{vipPct}%
                            </span>
                            {rfmSnap ? (
                              <span className="inline-flex whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2 py-0.5 text-[10px] font-medium text-[var(--adm-text)]">
                                {RFM_CELL_META[rfmSnap.segment]?.labelVi ?? rfmSnap.segment}
                              </span>
                            ) : null}
                          </div>
                        </td>
                        <td className="whitespace-nowrap px-3.5 py-3 font-mono tabular-nums">
                          <span className="font-semibold">
                            <AnimatedTelemetryNumber value={c.tryOnQuotaRemaining} />
                          </span>{' '}
                          <span className={mutedCls}>
                            / {c.tryOnDailyLimit} lượt
                          </span>
                        </td>
                        <td className="whitespace-nowrap px-3.5 py-3 tabular-nums">
                          <div className="flex items-center gap-2">
                            <div className="w-24 shrink-0">
                              <LiveStreamProgressBar
                                percent={trust}
                                tone={trustTone}
                                height="sm"
                                isDark={darkMode}
                                ariaLabel={`Điểm tín nhiệm nhận hàng ${trust}/100`}
                              />
                            </div>
                            <span className="whitespace-nowrap font-mono text-[11px] font-semibold tabular-nums">
                              <AnimatedTelemetryNumber value={trust} />/100
                            </span>
                          </div>
                        </td>
                        <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono tabular-nums">
                          <span className="font-semibold">
                            {c.orderCount ?? 0}
                          </span>{' '}
                          đơn ·{' '}
                          <span
                            className={
                              (c.rmaCount ?? 0) > 0
                                ? 'font-semibold text-[#B45309]'
                                : mutedCls
                            }
                          >
                            {c.rmaCount ?? 0} đổi trả
                          </span>
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 text-right">
                          <button
                            type="button"
                            onClick={() => void handleOpenCustomerDrawer(c)}
                            className="shrink-0 whitespace-nowrap rounded-full border border-[var(--adm-text)] bg-[var(--adm-text)] px-3 py-1 text-[11px] font-medium text-[var(--adm-surface)] transition-colors hover:opacity-90"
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
            page={safeCustomerPage}
            pageSize={customerPageSize}
            totalItems={effectiveCustomerTotal}
            onPageChange={setCustomerPage}
            onPageSizeChange={(nextSize) => {
              setCustomerPageSize(nextSize);
              setCustomerPage(1);
            }}
            itemLabel="khách hàng"
            loading={customersLoading}
          />
        </section>

        {/* SLIDE-OVER DRAWER: Tra cứu nhanh SĐT / Mã VIP & Chính sách 6 Hạng */}
        <AdminModalShell
          open={showVipLookupDrawer}
          darkMode={darkMode}
          layout="drawer"
          ariaLabel="Tra cứu nhanh số điện thoại hoặc mã thẻ VIP"
          testId="crm-vip-5tier-strip"
          maxWidthClassName="max-w-lg"
          eyebrow=""
          title="Tra cứu nhanh SĐT / Mã VIP & Quyền lợi 6 Hạng"
          onClose={() => setShowVipLookupDrawer(false)}
          cancelLabel="Đóng"
        >
          <div className="space-y-4 text-xs">
            <form onSubmit={handleVipInspectorLookup} className="space-y-2">
              <label className="block font-semibold text-[var(--adm-text)]">
                Số điện thoại hoặc mã thẻ thành viên VIP
              </label>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={vipProbeInput}
                  onChange={(e) => setVipProbeInput(e.target.value)}
                  placeholder="Nhập SĐT hoặc mã thẻ YMVIP-..."
                  className={`flex-1 rounded-xl border px-3.5 py-2 text-xs outline-none ${inputCls}`}
                />
                <button
                  type="submit"
                  disabled={vipProbeBusy}
                  className="shrink-0 whitespace-nowrap rounded-xl bg-[var(--adm-text)] px-4 py-2 text-xs font-semibold text-[var(--adm-surface)] disabled:opacity-50"
                >
                  {vipProbeBusy ? 'Đang tra...' : 'Tra cứu thẻ VIP'}
                </button>
              </div>
            </form>

            {vipProbeResult ? (
              <div className="rounded-2xl border border-emerald-500/35 bg-emerald-500/12 p-3.5 text-xs">
                <p className="font-semibold">
                  {vipProbeResult.fullName} ({vipProbeResult.maskedPhone})
                </p>
                <p className="mt-1">
                  Hạng 12 tháng:{' '}
                  <strong>{formatVipTierVi(vipProbeResult.currentTier)}</strong> ·
                  Chiết khấu VIP:{' '}
                  <strong className="font-mono text-emerald-700 dark:text-emerald-300">
                    -{vipProbeResult.vipDiscountPct}%
                  </strong>
                </p>
                <p className={`mt-1 font-mono text-[11px] tabular-nums ${mutedCls}`}>
                  Tích lũy trọn đời: {FORMAT_VND(vipProbeResult.lifetimeSpendVnd)} ·
                  12 tháng gần nhất: {FORMAT_VND(vipProbeResult.rolling12mSpendVnd)} ·
                  Ví ưu đãi: {vipProbeResult.availableVouchers.length} phiếu
                </p>
              </div>
            ) : vipProbeError ? (
              <p className="rounded-xl border border-rose-500/35 bg-rose-500/12 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-300">
                {vipProbeError}
              </p>
            ) : null}

            <div className="space-y-2">
              <p className={`text-[11px] font-semibold ${mutedCls}`}>
                Bảng quyền lợi 6 hạng thành viên TryVibe (Chiết khấu trọn đời 5%–15%)
              </p>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {YAME_VIP_6_TIERS.map((item) => (
                  <div
                    key={item.tier}
                    className={`rounded-xl border p-3 text-[11px] ${subCardCls}`}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="font-bold text-[var(--adm-text)]">
                        {formatVipTierVi(item.tier)}
                      </span>
                      <span className="whitespace-nowrap rounded-full border border-emerald-500/35 bg-emerald-500/12 px-2 py-0.5 font-mono text-[10px] font-semibold text-emerald-700 dark:text-emerald-300 tabular-nums">
                        -{item.discount}
                      </span>
                    </div>
                    <p className={`mt-1 font-mono text-[10px] tabular-nums ${mutedCls}`}>
                      {item.threshold}
                    </p>
                    <p className={`mt-0.5 text-[10.5px] ${mutedCls}`}>
                      {item.perk}
                    </p>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </AdminModalShell>
        </div>
      ) : null}

      {/* SUB-TAB 2: KIỂM DUYỆT ĐÁNH GIÁ SAO (REAL DB PRODUCT PHOTOS + TABLE) */}
      {activeSubTab === 'reviews' ? (
        <section className={`overflow-hidden rounded-2xl border ${cardCls}`}>
          <div className="border-b border-[var(--adm-border)] px-5 py-3.5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="font-editorial text-xl">
                  Kiểm duyệt Đánh giá Sao Sản phẩm ({reviewPagination.total})
                </h3>
                <p className={`text-[11px] ${mutedCls}`}>
                  Đối chiếu ảnh sản phẩm thật trên kệ, cảm xúc bình luận và ảnh khách chụp thực tế.
                </p>
              </div>
              {!canModerateReviews ? (
                <span className="rounded-full border border-amber-500/40 bg-amber-500/15 px-3 py-1 text-[10.5px] font-medium text-amber-700 dark:text-amber-300">
                  Chế độ chỉ xem (cần quyền Quản lý đơn hàng hoặc Sản phẩm để ẩn/xóa)
                </span>
              ) : null}
            </div>

            <div className="mt-3 flex flex-wrap items-center gap-2">
              <input
                type="search"
                value={reviewSearch}
                onChange={(e) => {
                  setReviewSearch(e.target.value);
                  setReviewPage(1);
                }}
                placeholder="Tìm bình luận, tên khách, tên sản phẩm..."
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
                aria-label="Lọc theo sắc thái bình luận"
                className={`rounded-full border px-3 py-1.5 text-xs ${inputCls}`}
              >
                <option value="ALL">Tất cả sắc thái</option>
                <option value="POSITIVE">Tích cực</option>
                <option value="NEUTRAL">Trung lập</option>
                <option value="NEGATIVE">Tiêu cực</option>
              </select>

              <select
                value={hiddenFilter}
                onChange={(e) => {
                  setHiddenFilter(e.target.value as HiddenFilter);
                  setReviewPage(1);
                }}
                aria-label="Lọc theo trạng thái duyệt hiển thị"
                className={`rounded-full border px-3 py-1.5 text-xs ${inputCls}`}
              >
                <option value="ALL">Tất cả trạng thái</option>
                <option value="VISIBLE">Đã duyệt hiển thị</option>
                <option value="HIDDEN">Đã từ chối / Đang ẩn</option>
              </select>
            </div>
          </div>

          <div className="overflow-x-auto w-full">
            <table className="w-full min-w-[760px] text-left text-xs">
              <thead className={`text-[10px] uppercase tracking-[0.12em] ${tableHeadCls}`}>
                <tr>
                  <th className="px-4 py-3">Sản phẩm được đánh giá</th>
                  <th className="whitespace-nowrap px-3 py-3">Khách hàng &amp; Số sao</th>
                  <th className="px-3 py-3">Nội dung &amp; Ảnh thực tế</th>
                  <th className="whitespace-nowrap px-3 py-3">Trạng thái</th>
                  <th className="whitespace-nowrap px-4 py-3 text-right">Thao tác</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--adm-border)]">
                {reviewsLoading ? (
                  <tr>
                    <td colSpan={5} className={`px-6 py-8 text-center text-xs ${mutedCls}`}>
                      Đang tải danh sách đánh giá sản phẩm...
                    </td>
                  </tr>
                ) : reviews.length === 0 ? (
                  <tr>
                    <td colSpan={5} className={`px-6 py-8 text-center text-xs ${mutedCls}`}>
                      Không có đánh giá nào khớp bộ lọc hiện tại.
                    </td>
                  </tr>
                ) : (
                  reviews.map((rev) => {
                    const sentiment = resolveReviewSentiment(rev);
                    const hidden = isReviewHidden(rev);
                    const modBadge = resolveReviewModerationBadge(rev);
                    const matchedCatalog =
                      productPhotoLookup.get(rev.productId) ??
                      (rev.skuId ? productPhotoLookup.get(rev.skuId) : undefined) ??
                      (rev.skuCode
                        ? productPhotoLookup.get(rev.skuCode.toUpperCase())
                        : undefined) ??
                      (rev.productName
                        ? productPhotoLookup.get(rev.productName.trim().toLowerCase())
                        : undefined);
                    const productThumbUrl =
                      normalizeAdminMediaUrl(rev.thumbnailUrl) ||
                      matchedCatalog?.thumbnailUrl ||
                      null;
                    const resolvedProductName =
                      rev.productName ||
                      matchedCatalog?.productName ||
                      `Mã SP ${rev.productId.slice(0, 10)}`;
                    const sentimentCls =
                      sentiment.label === 'POSITIVE'
                        ? 'border-emerald-500/40 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                        : sentiment.label === 'NEGATIVE'
                          ? 'border-rose-500/45 bg-rose-500/15 text-rose-700 dark:text-rose-300'
                          : 'border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-300';
                    const modBadgeCls =
                      modBadge.tone === 'approved'
                        ? 'border-emerald-500/40 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                        : modBadge.tone === 'pending'
                          ? 'border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-300'
                          : 'border-rose-500/45 bg-rose-500/15 text-rose-700 dark:text-rose-300';
                    const safePhotos = sanitizeSafeImageUrls(rev.photoUrls);

                    return (
                      <tr
                        key={rev.id}
                        className={`${rowHoverCls} ${hidden ? 'opacity-75' : ''}`}
                      >
                        <td className="px-4 py-3 align-top">
                          <div className="flex items-center gap-2.5">
                            <div className="flex h-12 w-9 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)]">
                              {productThumbUrl ? (
                                <img
                                  src={productThumbUrl}
                                  alt={resolvedProductName}
                                  loading="lazy"
                                  className="h-full w-full object-cover"
                                />
                              ) : (
                                <svg
                                  aria-hidden="true"
                                  viewBox="0 0 24 24"
                                  fill="none"
                                  stroke="currentColor"
                                  strokeWidth="1.6"
                                  className={`h-4 w-4 ${mutedCls}`}
                                >
                                  <path d="M9 4.5a3 3 0 0 0 6 0l4.5 2.5-2 3.5-2.5-1V19a1 1 0 0 1-1 1h-4a1 1 0 0 1-1-1V9.5l-2.5 1-2-3.5L9 4.5Z" />
                                </svg>
                              )}
                            </div>
                            <div className="min-w-0">
                              <p
                                title={resolvedProductName}
                                className="max-w-[190px] truncate font-semibold"
                              >
                                {resolvedProductName}
                              </p>
                              <p className={`mt-0.5 whitespace-nowrap text-[10.5px] ${mutedCls}`}>
                                Size {rev.sizePurchased} ·{' '}
                                {FIT_LABEL_VI[rev.fitFeedback] ?? 'Chuẩn size'}
                              </p>
                            </div>
                          </div>
                        </td>

                        <td className="whitespace-nowrap px-3 py-3 align-top tabular-nums">
                          <p className="max-w-[150px] truncate font-semibold" title={rev.reviewerName}>
                            {rev.reviewerName}
                          </p>
                          <div className="mt-0.5 flex items-center gap-1.5">
                            <span className="font-mono text-[#B45309]">
                              {'★'.repeat(rev.rating)}
                              {'☆'.repeat(Math.max(0, 5 - rev.rating))}
                            </span>
                            <span
                              className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${sentimentCls}`}
                            >
                              {SENTIMENT_LABEL_VI[sentiment.label]}
                            </span>
                          </div>
                          <p className={`mt-0.5 font-mono text-[10px] ${mutedCls}`}>
                            {formatDateTime(rev.createdAt)}
                          </p>
                        </td>

                        <td className="max-w-[320px] px-3 py-3 align-top">
                          <p
                            className="line-clamp-3 leading-relaxed"
                            title={rev.comment}
                          >
                            {rev.comment}
                          </p>

                          {safePhotos.length > 0 ? (
                            <div className="mt-2 flex flex-wrap items-center gap-1.5">
                              {safePhotos.map((url, idx) => (
                                <a
                                  key={`${rev.id}-photo-${idx}`}
                                  href={url}
                                  target="_blank"
                                  rel="noreferrer"
                                  title="Mở ảnh thực tế khách chụp"
                                  className="block h-11 w-11 overflow-hidden rounded-lg border border-[var(--adm-border-strong)] bg-black/10 transition-transform hover:scale-105"
                                >
                                  <img
                                    src={url}
                                    alt={`Ảnh đánh giá ${idx + 1} của ${rev.reviewerName}`}
                                    loading="lazy"
                                    className="h-full w-full object-cover"
                                  />
                                </a>
                              ))}
                              {typeof rev.loyaltyBonusAwardedPoints === 'number' &&
                              rev.loyaltyBonusAwardedPoints > 0 ? (
                                <span className="whitespace-nowrap rounded-full border border-emerald-500/40 bg-emerald-500/12 px-2 py-0.5 font-mono text-[10px] font-semibold text-emerald-700 dark:text-emerald-300 tabular-nums">
                                  +{rev.loyaltyBonusAwardedPoints} điểm thưởng
                                </span>
                              ) : null}
                            </div>
                          ) : null}

                          {rev.moderationNote ? (
                            <p className={`mt-1 text-[10.5px] italic ${mutedCls}`}>
                              Ghi chú: {rev.moderationNote}
                            </p>
                          ) : null}
                        </td>

                        <td className="whitespace-nowrap px-3 py-3 align-top">
                          <span
                            className={`inline-flex whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold ${modBadgeCls}`}
                          >
                            {modBadge.labelVi}
                          </span>
                        </td>

                        <td className="whitespace-nowrap px-4 py-3 text-right align-top">
                          {canModerateReviews ? (
                            <div className="inline-flex shrink-0 items-center gap-1.5">
                              <button
                                type="button"
                                data-testid={`btn-toggle-review-${rev.id}`}
                                disabled={busyAction === `mod-${rev.id}`}
                                onClick={() => void handleToggleHideReview(rev)}
                                className={`whitespace-nowrap rounded-full px-3 py-1 text-[10.5px] font-medium transition-colors disabled:opacity-50 ${
                                  hidden
                                    ? 'bg-[#15803D] text-white'
                                    : 'border border-[#B45309]/35 text-[#B45309] hover:bg-amber-500/12'
                                }`}
                              >
                                {busyAction === `mod-${rev.id}`
                                  ? 'Đang lưu...'
                                  : hidden
                                    ? 'Duyệt hiển thị'
                                    : 'Ẩn đánh giá'}
                              </button>

                              <button
                                type="button"
                                data-testid={`btn-delete-review-${rev.id}`}
                                onClick={() => setConfirmDeleteReview(rev)}
                                className="whitespace-nowrap rounded-full border border-[#C81E1E]/35 px-2.5 py-1 text-[10.5px] font-medium text-[#C81E1E] hover:bg-[#C81E1E] hover:text-white"
                              >
                                Xóa
                              </button>
                            </div>
                          ) : (
                            <span className={`text-[10.5px] ${mutedCls}`}>Chỉ xem</span>
                          )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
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

      {/* SUB-TAB 3: NHẬT KÝ THÔNG BÁO EMAIL / ZALO ZNS */}
      {!focusedPage && activeSubTab === 'notifications' ? (
        <section className={`overflow-hidden rounded-2xl border ${cardCls}`}>
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--adm-border)] px-5 py-3.5">
            <div>
              <h3 className="font-editorial text-xl">
                Nhật ký Thông báo Hệ thống ({notifPagination.total})
              </h3>
              <p className={`text-[11px] ${mutedCls}`}>
                Theo dõi trạng thái gửi Email, Zalo ZNS và tin nhắn SMS tới khách hàng.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <input
                type="search"
                value={notifSearch}
                onChange={(e) => {
                  setNotifSearch(e.target.value);
                  setNotifPage(1);
                }}
                placeholder="Tìm người nhận, mẫu tin, tiêu đề..."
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
                <option value={NotificationChannel.EMAIL}>Email</option>
                <option value={NotificationChannel.ZALO_ZNS}>Zalo ZNS</option>
                <option value={NotificationChannel.SMS}>Tin nhắn SMS</option>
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
                <option value="SENT">Đã gửi</option>
                <option value="FAILED">Gửi lỗi</option>
                <option value="PENDING">Đang chờ gửi</option>
              </select>
            </div>
          </div>

          <div className="divide-y divide-[var(--adm-border)]">
            {notifsLoading ? (
              <p className={`p-8 text-center text-xs ${mutedCls}`}>
                Đang tải nhật ký thông báo...
              </p>
            ) : notifLogs.length === 0 ? (
              <p className={`p-8 text-center text-xs ${mutedCls}`}>
                Chưa có bản ghi thông báo nào khớp bộ lọc.
              </p>
            ) : (
              notifLogs.map((log) => {
                const expanded = expandedNotifId === log.id;
                const upperStatus = log.status.toUpperCase();
                const okStatus = upperStatus === 'SENT';
                const channelVi =
                  NOTIF_CHANNEL_LABEL_VI[log.channel.toUpperCase()] ?? log.channel;
                const statusVi =
                  NOTIF_STATUS_LABEL_VI[upperStatus] ?? log.status;
                return (
                  <div key={log.id} className="px-5 py-3.5 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="space-y-0.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="rounded-full bg-[var(--adm-text)] px-2.5 py-0.5 text-[10px] font-semibold text-[var(--adm-surface)]">
                            {channelVi}
                          </span>
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                              okStatus
                                ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                                : upperStatus === 'PENDING'
                                  ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                                  : 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                            }`}
                          >
                            {statusVi}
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
                        <span className={`font-mono text-[10px] tabular-nums ${mutedCls}`}>
                          Thử lại: {log.retryCount} lần ·{' '}
                          {formatDateTime(log.sentAt || log.createdAt)}
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedNotifId(expanded ? null : log.id)
                          }
                          className="rounded-full border border-[var(--adm-border-strong)] px-3 py-1 text-[10.5px] font-medium text-[var(--adm-text)]"
                        >
                          {expanded ? 'Ẩn dữ liệu gửi' : 'Xem dữ liệu gửi'}
                        </button>
                      </div>
                    </div>

                    {expanded ? (
                      <pre className="mt-3 max-h-56 overflow-auto rounded-xl bg-[#111214] p-3 font-mono text-[11px] text-[#F4F4F5]">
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
          className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-xs"
        >
          <div
            className={`adm-drawer-enter flex h-full w-full max-w-xl flex-col overflow-y-auto border-l p-6 shadow-2xl ${cardCls}`}
          >
            <div className="flex items-start justify-between border-b border-[var(--adm-border)] pb-4">
              <div className="flex items-center gap-3">
                <span className="flex h-11 w-11 items-center justify-center rounded-2xl bg-[var(--adm-text)] font-mono text-sm font-bold text-[var(--adm-surface)]">
                  {getInitials(selectedCustomer.fullName)}
                </span>
                <div>
                  <p className={`ledger-eyebrow ${goldTextCls}`}>
                    Hồ sơ khách hàng 360°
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
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  data-testid="crm-open-cskh-btn"
                  onClick={() => {
                    const q = selectedCustomer.email;
                    setSelectedCustomer(null);
                    dispatchAdminNavigate({
                      tab: 'chatbot-sessions',
                      searchQuery: q,
                    });
                  }}
                  className="rounded-full bg-[var(--adm-text)] px-3.5 py-1 text-xs font-medium text-[var(--adm-surface)] hover:opacity-90"
                >
                  Mở hội thoại CSKH
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedCustomer(null)}
                  className="rounded-full border border-[var(--adm-border-strong)] px-3 py-1 text-xs"
                >
                  Đóng
                </button>
              </div>
            </div>

            {/* VIP + Quota + Trust Score KPIs */}
            <div className="mt-5 grid grid-cols-3 gap-3 text-xs">
              <div className={`rounded-2xl border p-3.5 ${subCardCls}`}>
                <p className={`text-[10px] uppercase ${mutedCls}`}>Hạng thành viên</p>
                <p className="mt-1 text-base font-bold">
                  {formatVipTierVi(selectedCustomer.vipTier || selectedCustomer.loyaltyTier)}
                </p>
              </div>
              <div className={`rounded-2xl border p-3.5 ${subCardCls}`}>
                <p className={`text-[10px] uppercase ${mutedCls}`}>
                  Tín nhiệm nhận hàng
                </p>
                <p className="mt-1 font-mono text-base font-bold tabular-nums">
                  {Math.round(selectedCustomer.codTrustScore)} / 100
                </p>
              </div>
              <div className={`rounded-2xl border p-3.5 ${subCardCls}`}>
                <p className={`text-[10px] uppercase ${mutedCls}`}>
                  Thử đồ AI hôm nay
                </p>
                <p className="mt-1 font-mono text-base font-bold tabular-nums">
                  {selectedCustomer.tryOnQuotaRemaining}/
                  {selectedCustomer.tryOnDailyLimit}
                </p>
              </div>
            </div>

            {/* Loyalty Wallet, Admin Point Adjustment & Ledger */}
            <div
              data-testid="crm-loyalty-wallet-panel"
              className={`mt-5 rounded-2xl border p-4 text-xs ${subCardCls}`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className={`ledger-eyebrow ${goldTextCls}`}>
                    Ví Điểm Thưởng Thành Viên (1 điểm = 1.000₫)
                  </p>
                  <p className="mt-1 font-mono text-xl font-bold tabular-nums">
                    {drawerLoyalty ? (
                      <>
                        {formatIntegerVi(drawerLoyalty.availablePoints)}{' '}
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
                  <span className="rounded-full border border-[var(--adm-text)] bg-[var(--adm-text)] px-3 py-1 font-mono text-[10px] font-bold text-[var(--adm-surface)]">
                    Mã giới thiệu: {drawerLoyalty.referralCode}
                  </span>
                ) : null}
              </div>

              {drawerLoyalty ? (
                <div className={`mt-2 flex flex-wrap gap-3 text-[11px] tabular-nums ${mutedCls}`}>
                  <span>
                    Chiết khấu VIP trọn đời:{' '}
                    <strong className="text-[#15803D]">
                      -{drawerLoyalty.vipDiscountPct ?? computeYaMeVipDiscountPct(drawerLoyalty.lifetimeSpendVnd)}%
                    </strong>
                  </span>
                  <span>Chi tiêu tích lũy: <strong>{FORMAT_VND(drawerLoyalty.lifetimeSpendVnd)}</strong></span>
                  <span>
                    12 tháng gần nhất:{' '}
                    <strong>
                      {FORMAT_VND(drawerLoyalty.rolling12mSpendVnd ?? drawerLoyalty.lifetimeSpendVnd)} (
                      {formatVipTierVi(
                        resolveYaMeRolling12mTier(
                          drawerLoyalty.rolling12mSpendVnd ?? drawerLoyalty.lifetimeSpendVnd,
                        ),
                      )}
                      )
                    </strong>
                  </span>
                  {drawerLoyalty.nextTier ? (
                    <span>
                      Lên {formatVipTierVi(drawerLoyalty.nextTier)}: còn{' '}
                      <strong>{FORMAT_VND(drawerLoyalty.remainingToNextTierVnd ?? 0)}</strong>
                    </span>
                  ) : null}
                </div>
              ) : null}

              {/* Admin Point Adjustment Form */}
              {canManageCrmLoyalty ? (
                <form
                  onSubmit={handleSubmitLoyaltyAdjust}
                  data-testid="crm-loyalty-adjust-form"
                  className="mt-3.5 space-y-2.5 border-t border-[var(--adm-border)] pt-3.5"
                >
                  <p className="text-[11px] font-semibold">
                    Điều chỉnh Điểm thủ công (Bắt buộc ghi lý do đối chiếu)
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
                    placeholder="Lý do điều chỉnh bắt buộc (VD: Bù điểm đơn hàng trễ / Thưởng khách VIP)..."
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
                    className="rounded-full bg-[var(--adm-text)] px-4 py-1.5 text-[11px] font-semibold text-[var(--adm-surface)] disabled:opacity-50"
                  >
                    {adjustSubmitting ? 'Đang ghi sổ...' : 'Ghi sổ Điều chỉnh Điểm'}
                  </button>
                </form>
              ) : null}

              {/* Point Ledger History */}
              <div className="mt-3.5 border-t border-[var(--adm-border)] pt-3">
                <p className={`mb-2 text-[10.5px] font-semibold uppercase ${goldTextCls}`}>
                  Sổ cái Biến động Điểm ({drawerLedgerItems.length})
                </p>
                {drawerLedgerItems.length === 0 ? (
                  <p className={`text-[11px] ${mutedCls}`}>
                    Chưa có giao dịch tích/đổi điểm nào.
                  </p>
                ) : (
                  <div className="overflow-hidden rounded-xl border border-[var(--adm-border)]">
                    <div className="space-y-1.5 p-2">
                      {drawerLedgerPag.paginatedItems.map((tx: LoyaltyPointLedgerDto) => (
                        <div
                          key={tx.id}
                          className="flex items-start justify-between gap-2 rounded-xl border border-[var(--adm-border)] px-2.5 py-2 text-[11px]"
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

              {/* Offer Wallet Ledger (Ví ưu đãi) */}
              <div className="mt-3.5 border-t border-[var(--adm-border)] pt-3">
                <p className={`mb-2 text-[10.5px] font-semibold uppercase ${goldTextCls}`}>
                  Ví Phiếu Ưu Đãi Của Khách ({drawerOfferWallet.length})
                </p>
                {drawerOfferWallet.length === 0 ? (
                  <p className={`text-[11px] ${mutedCls}`}>
                    Chưa có phiếu ưu đãi khả dụng (Sinh nhật / Hoàn tiền / Chiến dịch).
                  </p>
                ) : (
                  <div className="overflow-hidden rounded-xl border border-[var(--adm-border)]">
                    <div className="space-y-1.5 p-2">
                      {drawerOfferWalletPag.paginatedItems.map((vc) => {
                        const kindKey = String(vc.offerKind ?? 'CAMPAIGN').toUpperCase();
                        const statusKey = String(vc.status ?? '').toUpperCase();
                        return (
                          <div
                            key={vc.id}
                            className="flex items-center justify-between gap-2 rounded-xl border border-[var(--adm-border)] px-2.5 py-2 text-[11px]"
                          >
                            <div className="min-w-0">
                              <span className="font-mono font-bold">{vc.code}</span>
                              <span className={`ml-1.5 text-[10.5px] ${mutedCls}`}>
                                · {OFFER_KIND_LABEL_VI[kindKey] ?? 'Chiến dịch ưu đãi'}
                              </span>
                            </div>
                            <span className="whitespace-nowrap text-[10.5px] font-semibold text-[#15803D] tabular-nums">
                              {VOUCHER_STATUS_LABEL_VI[statusKey] ?? 'Khả dụng'}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                    <PaginationBar
                      page={drawerOfferWalletPag.page}
                      pageSize={drawerOfferWalletPag.pageSize}
                      totalItems={drawerOfferWalletPag.totalItems}
                      onPageChange={drawerOfferWalletPag.setPage}
                      onPageSizeChange={drawerOfferWalletPag.setPageSize}
                      pageSizeOptions={drawerOfferWalletPag.pageSizeOptions}
                      itemLabel="phiếu ưu đãi"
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
                  Tài khoản hiện tại không có quyền xem chi tiết đơn hàng của khách.
                </p>
              ) : drawerLoading ? (
                <p className={`p-4 text-center ${mutedCls}`}>
                  Đang tải lịch sử đơn hàng &amp; đổi trả...
                </p>
              ) : drawerOrders.length === 0 ? (
                <p className={`rounded-2xl border p-4 ${subCardCls} ${mutedCls}`}>
                  Khách hàng chưa có đơn hàng nào.
                </p>
              ) : (
                <div className="space-y-2.5">
                  {drawerOrdersPag.paginatedItems.map((ord) => {
                    const payKey = String(ord.paymentMethod ?? '').toUpperCase();
                    return (
                      <div
                        key={ord.id}
                        className={`rounded-2xl border p-3.5 ${subCardCls}`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedCustomer(null);
                              dispatchAdminNavigate({
                                tab: 'orders',
                                orderCode: ord.orderCode,
                                searchQuery: ord.orderCode,
                              });
                            }}
                            className="whitespace-nowrap font-mono font-bold underline decoration-dotted underline-offset-2 tabular-nums hover:opacity-80"
                          >
                            {ord.orderCode}
                          </button>
                          <span className="whitespace-nowrap text-[10.5px] font-semibold">
                            {ORDER_STATUS_VI[ord.status] ?? 'Đã ghi nhận'}
                          </span>
                        </div>
                        <p className={`mt-1 whitespace-nowrap text-[11px] tabular-nums ${mutedCls}`}>
                          {formatDateTime(ord.createdAt)} ·{' '}
                          {PAYMENT_METHOD_LABEL_VI[payKey] ?? ord.paymentMethod} ·{' '}
                          <strong className="font-mono">{FORMAT_VND(ord.totalAmountVnd)}</strong>
                        </p>
                      </div>
                    );
                  })}
                  <div className="overflow-hidden rounded-2xl border border-[var(--adm-border)]">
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
                Lịch sử Đổi trả &amp; Bảo hành ({drawerRmas.length})
              </p>
              {drawerRmas.length === 0 ? (
                <p className={`rounded-2xl border p-4 ${subCardCls} ${mutedCls}`}>
                  Chưa phát sinh phiếu đổi trả hoặc bảo hành nào.
                </p>
              ) : (
                <div className="space-y-2.5">
                  {drawerRmasPag.paginatedItems.map((rma) => {
                    const rmaStKey = String(rma.status ?? '').toUpperCase();
                    const rmaTypeKey = String(rma.type ?? '').toUpperCase();
                    return (
                      <div
                        key={rma.id}
                        className={`rounded-2xl border p-3.5 ${subCardCls}`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedCustomer(null);
                              dispatchAdminNavigate({
                                tab: 'orders',
                                subTab: 'RMA',
                                focusRma: true,
                                rmaCode: rma.rmaCode,
                                searchQuery: rma.rmaCode,
                              });
                            }}
                            className="whitespace-nowrap font-mono font-bold underline decoration-dotted underline-offset-2 tabular-nums hover:opacity-80"
                          >
                            {rma.rmaCode}
                          </button>
                          <span className="whitespace-nowrap rounded-full bg-[var(--adm-text)] px-2 py-0.5 text-[10px] font-semibold text-[var(--adm-surface)]">
                            {RMA_STATUS_LABEL_VI[rmaStKey] ?? rma.status}
                          </span>
                        </div>
                        <p className={`mt-1 text-[11px] ${mutedCls}`}>
                          {RMA_TYPE_LABEL_VI[rmaTypeKey] ?? rma.type} ·{' '}
                          {formatDateTime(rma.createdAt)}
                        </p>
                      </div>
                    );
                  })}
                  <div className="overflow-hidden rounded-2xl border border-[var(--adm-border)]">
                    <PaginationBar
                      page={drawerRmasPag.page}
                      pageSize={drawerRmasPag.pageSize}
                      totalItems={drawerRmasPag.totalItems}
                      onPageChange={drawerRmasPag.setPage}
                      onPageSizeChange={drawerRmasPag.setPageSize}
                      pageSizeOptions={drawerRmasPag.pageSizeOptions}
                      itemLabel="phiếu đổi trả"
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
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
        >
          <div className="w-full max-w-md rounded-2xl border border-[#C81E1E]/35 bg-[var(--adm-surface)] p-6 text-[var(--adm-text)] shadow-2xl">
            <h3 className="font-editorial text-2xl">
              Xác nhận xóa đánh giá này?
            </h3>
            <p className="mt-2 text-xs text-[var(--adm-text-muted)]">
              Đánh giá của <strong>{confirmDeleteReview.reviewerName}</strong> sẽ
              bị xóa khỏi hệ thống và điểm sao trung bình của sản phẩm sẽ được
              tính lại tự động.
            </p>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmDeleteReview(null)}
                className="rounded-full border border-[var(--adm-border-strong)] px-4 py-2 text-xs text-[var(--adm-text-muted)]"
              >
                Hủy
              </button>
              <button
                type="button"
                disabled={busyAction === `del-${confirmDeleteReview.id}`}
                onClick={() => void handleConfirmDeleteReview()}
                className="rounded-full bg-[#C81E1E] px-5 py-2 text-xs font-semibold text-white disabled:opacity-50"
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
