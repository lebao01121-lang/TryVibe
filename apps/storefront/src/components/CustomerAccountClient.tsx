'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import type { Socket } from 'socket.io-client';
import {
  FitPreference,
  LoyaltyTier,
  LoyaltyTxType,
  OrderStatus,
  ShippingMethod,
  computeYaMeVipDiscountPct,
  normalizeLoyaltyTier,
  type CartDto,
  type CustomerAddressDto,
  type CustomerBodyProfileDto,
  type CustomerChannelPreferencesDto,
  type CustomerWishlistItemDto,
  type LoyaltyPointLedgerDto,
  type LoyaltyWalletDto,
  type OrderDTO,
  type SavedOutfitDto,
  type TryOnQuotaDto,
  type UserSummaryDto,
} from '@atelier/contracts';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import {
  apiFetch,
  getStoredSession,
  hasStorefrontSessionHint,
  logoutCustomer,
  restoreSessionFromRefreshCookie,
  setStoredSession,
} from '@/lib/api-client';
import { hasCsrfSessionHintCookie } from '@/lib/auth-gate';
import { FORMAT_VND } from '@/lib/catalog-data';
import { normalizeMediaUrl } from '@/lib/media-url';
import { createStorefrontSocket } from '@/lib/realtime';
import { executeOneClickReorder } from '@/lib/reorder-helper';
import {
  emitCartUpdated,
  openQuickBagDrawer,
  refreshCartCount,
} from '@/lib/storefront-actions';
import {
  VN_PROVINCES,
  getDefaultDivisionSelection,
  getDistrictsByProvinceCode,
  getWardsByDistrictCode,
  selectDistrictCascade,
  selectProvinceCascade,
  selectWardCascade,
  type VnDivisionSelection,
} from '@/lib/vn-admin-divisions';
import { orderHasIssuedSoftReceipt } from '@/features/orders/TryVibeReceiptDocumentView';
import { invalidateWishlistCache } from './WishlistButton';

type AccountTab =
  | 'profile'
  | 'orders'
  | 'outfits'
  | 'wishlist'
  | 'loyalty'
  | 'referral'
  | 'preferences';

type OrderFilterMode = 'all' | 'instore_hold' | 'warranty_365';

type VipProgramTier =
  | 'SLEEPING'
  | 'MEMBER'
  | 'SILVER'
  | 'GOLD'
  | 'PLATINUM'
  | 'DIAMOND';

const VALID_TABS: ReadonlySet<AccountTab> = new Set([
  'profile',
  'orders',
  'outfits',
  'wishlist',
  'loyalty',
  'referral',
  'preferences',
]);

interface ChangePasswordResponse {
  accessToken?: string;
  csrfToken?: string;
  user?: UserSummaryDto;
  message?: string;
  changed?: boolean;
}

interface CustomerReferralResponse {
  userId?: string;
  referralCode?: string | null;
  sharePath?: string | null;
  referredCount?: number;
  totalReferralPointsEarned?: number;
  rewardPerFirstOrderPoints?: number;
  recentRewards?: LoyaltyPointLedgerDto[];
}

const ORDER_STATUS_BADGE: Record<OrderStatus, string> = {
  [OrderStatus.PENDING_RESERVATION]: 'Đang giữ kho',
  [OrderStatus.FAILED_OUT_OF_STOCK]: 'Hết hàng',
  [OrderStatus.AWAITING_PAYMENT]: 'Chờ thanh toán',
  [OrderStatus.CONFIRMED]: 'Đã xác nhận',
  [OrderStatus.PACKING]: 'Đang đóng gói',
  [OrderStatus.SHIPPED]: 'Đang giao vận',
  [OrderStatus.DELIVERED]: 'Đã giao',
  [OrderStatus.COMPLETED]: 'Hoàn tất',
  [OrderStatus.CANCELLED]: 'Đã hủy',
  [OrderStatus.LATE_PAYMENT_NEEDS_REFUND]: 'Chờ hoàn tiền trễ',
};

export const VIP_5_TIERS: ReadonlyArray<{
  tier: VipProgramTier;
  label: string;
  thresholdVnd: number;
  rangeLabel: string;
  discountPct: number;
  perk: string;
}> = [
  {
    tier: 'SLEEPING',
    label: 'SLEEPING',
    thresholdVnd: 0,
    rangeLabel: '0₫ / 12 tháng gần nhất',
    discountPct: 5,
    perk: 'Bảo lưu đặc quyền VIP trọn đời 5%–15% · phát sinh 1 đơn mới để kích hoạt lại Ví ưu đãi',
  },
  {
    tier: 'MEMBER',
    label: 'MEMBER',
    thresholdVnd: 0,
    rangeLabel: '1₫ – 999.999₫ / 12 tháng',
    discountPct: 5,
    perk: 'VIP trọn đời từ 5% (+1% mỗi 1 triệu tích lũy) · Freeship đơn từ 50.000₫ & BH 365 ngày',
  },
  {
    tier: 'SILVER',
    label: 'SILVER',
    thresholdVnd: 1_000_000,
    rangeLabel: '1.000.000₫+ / 12 tháng',
    discountPct: 6,
    perk: 'Mở Ví ưu đãi Silver, quà Sinh nhật & ưu đãi thành viên định kỳ',
  },
  {
    tier: 'GOLD',
    label: 'GOLD',
    thresholdVnd: 5_000_000,
    rangeLabel: '5.000.000₫+ / 12 tháng',
    discountPct: 10,
    perk: 'Ví ưu đãi Gold, hoàn điểm Cashback & ưu tiên giữ đồ 0₫ tại cửa hàng',
  },
  {
    tier: 'PLATINUM',
    label: 'PLATINUM',
    thresholdVnd: 10_000_000,
    rangeLabel: '10.000.000₫+ / 12 tháng',
    discountPct: 15,
    perk: 'Đạt trần giảm VIP 15% trọn đời, hạn mức thử đồ 3D/AI cao & quà Platinum',
  },
  {
    tier: 'DIAMOND',
    label: 'DIAMOND',
    thresholdVnd: 20_000_000,
    rangeLabel: '20.000.000₫+ / 12 tháng',
    discountPct: 15,
    perk: 'Đặc quyền Diamond cao nhất: VIP 15%, Voucher độc quyền & giao hỏa tốc ưu tiên',
  },
];

const NON_QUALIFYING_ORDER_STATUSES: ReadonlySet<OrderStatus> = new Set([
  OrderStatus.CANCELLED,
  OrderStatus.FAILED_OUT_OF_STOCK,
  OrderStatus.LATE_PAYMENT_NEEDS_REFUND,
]);

const DAY_MS = 24 * 60 * 60 * 1000;
const YEAR_365_MS = 365 * DAY_MS;

const LOYALTY_TX_LABELS: Record<LoyaltyTxType, string> = {
  [LoyaltyTxType.EARN_ORDER]: 'Tích điểm đơn hàng',
  [LoyaltyTxType.EARN_REVIEW]: 'Thưởng đánh giá có ảnh',
  [LoyaltyTxType.EARN_REFERRAL]: 'Thưởng giới thiệu bạn bè',
  [LoyaltyTxType.REDEEM_CHECKOUT]: 'Đổi điểm khi thanh toán',
  [LoyaltyTxType.CLAWBACK_RMA]: 'Điều chỉnh điểm hoàn trả (RMA)',
  [LoyaltyTxType.EXPIRE]: 'Điểm hết hạn',
  [LoyaltyTxType.ADMIN_ADJUST]: 'Điều chỉnh từ TryVibe Fashion Store',
};

const FIELD_INPUT_CLASS =
  'mt-1 w-full rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-3 py-2 text-sm text-[#111111] placeholder:text-[#666660]/70 outline-none transition-colors focus:border-[#111111] focus:ring-2 focus:ring-[#111111]/10';

function extractWishlistItems(payload: unknown): CustomerWishlistItemDto[] {
  if (Array.isArray(payload)) {
    return payload as CustomerWishlistItemDto[];
  }
  if (payload && typeof payload === 'object') {
    const rec = payload as Record<string, unknown>;
    if (Array.isArray(rec.items)) {
      return rec.items as CustomerWishlistItemDto[];
    }
    if (Array.isArray(rec.wishlist)) {
      return rec.wishlist as CustomerWishlistItemDto[];
    }
  }
  return [];
}

function getBackendTierMinIndex(backendTier: string | undefined | null): number {
  if (!backendTier) return 0;
  switch (normalizeLoyaltyTier(backendTier)) {
    case LoyaltyTier.DIAMOND:
      return 5;
    case LoyaltyTier.PLATINUM:
      return 4;
    case LoyaltyTier.GOLD:
      return 3;
    case LoyaltyTier.SILVER:
      return 2;
    case LoyaltyTier.MEMBER:
      return 1;
    case LoyaltyTier.SLEEPING:
    default:
      return 0;
  }
}

export function computeVipProgramSummary(
  orders: ReadonlyArray<OrderDTO>,
  wallet: LoyaltyWalletDto | null,
  backendTier: string | undefined | null,
  nowMs: number,
) {
  const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const cutoffMs = safeNowMs - YEAR_365_MS;
  let rolling12mOrdersSpendVnd = 0;

  for (const order of orders) {
    if (NON_QUALIFYING_ORDER_STATUSES.has(order.status)) continue;
    const createdMs = Date.parse(order.createdAt);
    if (!Number.isFinite(createdMs) || createdMs < cutoffMs) continue;
    if (
      typeof order.totalAmountVnd === 'number' &&
      Number.isFinite(order.totalAmountVnd)
    ) {
      rolling12mOrdersSpendVnd += Math.max(0, Math.round(order.totalAmountVnd));
    }
  }

  const backendIdx = getBackendTierMinIndex(backendTier);
  const backendFloorVnd = VIP_5_TIERS[backendIdx]?.thresholdVnd ?? 0;
  const fallbackLifetimeSpendVnd =
    typeof wallet?.lifetimeSpendVnd === 'number' &&
    Number.isFinite(wallet.lifetimeSpendVnd)
      ? Math.max(0, Math.round(wallet.lifetimeSpendVnd))
      : 0;
  const walletRolling12m =
    typeof wallet?.rolling12mSpendVnd === 'number' &&
    Number.isFinite(wallet.rolling12mSpendVnd)
      ? Math.max(0, Math.round(wallet.rolling12mSpendVnd))
      : null;
  const baseSpendVnd =
    walletRolling12m !== null
      ? Math.max(walletRolling12m, rolling12mOrdersSpendVnd)
      : rolling12mOrdersSpendVnd > 0
        ? rolling12mOrdersSpendVnd
        : fallbackLifetimeSpendVnd;
  const effectiveSpend12mVnd = Math.max(baseSpendVnd, backendFloorVnd);

  let resolvedIdx = backendIdx;
  for (let i = VIP_5_TIERS.length - 1; i >= 2; i -= 1) {
    if (effectiveSpend12mVnd >= VIP_5_TIERS[i]!.thresholdVnd) {
      resolvedIdx = Math.max(resolvedIdx, i);
      break;
    }
  }
  if (resolvedIdx < 1 && effectiveSpend12mVnd > 0) {
    resolvedIdx = 1;
  }

  const vipDiscountPct =
    wallet?.vipDiscountPct ?? computeYaMeVipDiscountPct(fallbackLifetimeSpendVnd);

  const currentTierDef = VIP_5_TIERS[resolvedIdx]!;
  const nextTierDef =
    resolvedIdx < VIP_5_TIERS.length - 1 ? VIP_5_TIERS[resolvedIdx + 1]! : null;
  const remainingToNextTierVnd = nextTierDef
    ? nextTierDef.tier === 'MEMBER'
      ? Math.max(0, 50_000 - effectiveSpend12mVnd)
      : Math.max(0, nextTierDef.thresholdVnd - effectiveSpend12mVnd)
    : 0;
  const progressPct = nextTierDef
    ? nextTierDef.thresholdVnd > 0
      ? Math.min(
          100,
          Math.round((effectiveSpend12mVnd / nextTierDef.thresholdVnd) * 100),
        )
      : 0
    : 100;

  return {
    currentTierDef,
    currentTierIdx: resolvedIdx,
    nextTierDef,
    effectiveSpend12mVnd,
    remainingToNextTierVnd,
    progressPct,
    vipDiscountPct,
    usedRollingOrders: rolling12mOrdersSpendVnd > 0,
  };
}

export function isInStoreHoldOrder(order: OrderDTO): boolean {
  return order.shippingMethod === ShippingMethod.PICKUP;
}

export function getOrderWarrantyInfo(order: OrderDTO, nowMs: number) {
  const eligible =
    order.status === OrderStatus.DELIVERED ||
    order.status === OrderStatus.COMPLETED;
  if (!eligible) {
    return { eligible: false, active: false, remainingDays: 0 };
  }
  let refMs = Number.NaN;
  for (const candidate of [
    order.deliveredAt,
    order.completedAt,
    order.paidAt,
    order.createdAt,
  ]) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    const parsed = Date.parse(candidate);
    if (Number.isFinite(parsed)) {
      refMs = parsed;
      break;
    }
  }
  if (!Number.isFinite(refMs)) {
    return { eligible: false, active: false, remainingDays: 0 };
  }
  const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const elapsedDays = Math.max(0, Math.floor((safeNowMs - refMs) / DAY_MS));
  const remainingDays = Math.max(0, 365 - elapsedDays);
  return { eligible: true, active: remainingDays > 0, remainingDays };
}

function getOrderReceiptHref(order: OrderDTO): string {
  const ext = order as OrderDTO & {
    publicVerifyToken?: string | null;
    receiptVerifyToken?: string | null;
  };
  const token = (ext.publicVerifyToken ?? ext.receiptVerifyToken ?? '').trim();
  if (token.length > 0) {
    return `/bien-lai/${encodeURIComponent(token)}`;
  }
  return `/don-hang/${encodeURIComponent(order.orderCode)}#order-tax-documents`;
}

const SAFE_ORDER_CODE_PARAM_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/;

export interface CustomerAccountClientProps {
  initialTab?: string;
  initialOrderCode?: string;
}

export function CustomerAccountClient({
  initialTab,
  initialOrderCode,
}: CustomerAccountClientProps = {}) {
  const router = useRouter();
  const [activeTab, setActiveTab] = useState<AccountTab>(() => {
    if (initialOrderCode && SAFE_ORDER_CODE_PARAM_RE.test(initialOrderCode)) {
      return 'orders';
    }
    if (initialTab && VALID_TABS.has(initialTab as AccountTab)) {
      return initialTab as AccountTab;
    }
    return 'profile';
  });
  const [orderFilter, setOrderFilter] = useState<OrderFilterMode>('all');
  const [loading, setLoading] = useState(true);
  const [user, setUser] = useState<UserSummaryDto | null>(null);
  const [quota, setQuota] = useState<TryOnQuotaDto | null>(null);
  const [addresses, setAddresses] = useState<CustomerAddressDto[]>([]);
  const [orders, setOrders] = useState<OrderDTO[]>([]);
  const [savedOutfits, setSavedOutfits] = useState<SavedOutfitDto[]>([]);
  const [copiedOutfitCode, setCopiedOutfitCode] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  // Stage 8 Growth States
  const [wishlistItems, setWishlistItems] = useState<CustomerWishlistItemDto[]>(
    [],
  );
  const [priceDropEnabledIds, setPriceDropEnabledIds] = useState<
    Record<string, boolean>
  >({});
  const [wishlistBusyId, setWishlistBusyId] = useState<string | null>(null);
  const [loyaltyWallet, setLoyaltyWallet] = useState<LoyaltyWalletDto | null>(
    null,
  );
  const [referralInfo, setReferralInfo] =
    useState<CustomerReferralResponse | null>(null);
  const [copiedReferral, setCopiedReferral] = useState<'code' | 'link' | null>(
    null,
  );
  const [reorderingCode, setReorderingCode] = useState<string | null>(null);

  // Stage 8 Channel Preferences & Quiet Hours state
  const [prefEmailOptIn, setPrefEmailOptIn] = useState(true);
  const [prefZnsOptIn, setPrefZnsOptIn] = useState(false);
  const [prefMaxPerWeek, setPrefMaxPerWeek] = useState(2);
  const [prefQuietStart, setPrefQuietStart] = useState(22);
  const [prefQuietEnd, setPrefQuietEnd] = useState(8);
  const [prefTimezone, setPrefTimezone] = useState('Asia/Ho_Chi_Minh');
  const [savingPrefs, setSavingPrefs] = useState(false);
  const [prefsNotice, setPrefsNotice] = useState<{
    kind: 'success' | 'error';
    text: string;
  } | null>(null);

  // Men's Body Profile form state (default 172cm / 66kg)
  const [heightCm, setHeightCm] = useState('172');
  const [weightKg, setWeightKg] = useState('66');
  const [bustCm, setBustCm] = useState('');
  const [waistCm, setWaistCm] = useState('');
  const [hipCm, setHipCm] = useState('');
  const [shoulderCm, setShoulderCm] = useState('');
  const [footLengthCm, setFootLengthCm] = useState('');
  const [fitPreference, setFitPreference] = useState<FitPreference>(
    FitPreference.REGULAR,
  );
  const [savingProfile, setSavingProfile] = useState(false);

  // New Address form state (cascading official Vietnamese administrative divisions)
  const [recipientName, setRecipientName] = useState('');
  const [phone, setPhone] = useState('');
  const [division, setDivision] = useState<VnDivisionSelection>(() =>
    getDefaultDivisionSelection(),
  );
  const [streetLine, setStreetLine] = useState('');
  const [isDefault, setIsDefault] = useState(true);

  // Change Password form state
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [changingPassword, setChangingPassword] = useState(false);
  const [passwordSuccess, setPasswordSuccess] = useState<string | null>(null);
  const [passwordError, setPasswordError] = useState<string | null>(null);

  const [nowMs, setNowMs] = useState(() => Date.now());

  const availableDistricts = getDistrictsByProvinceCode(division.provinceCode);
  const availableWards = getWardsByDistrictCode(
    division.provinceCode,
    division.districtCode,
  );

  // Refs & Pagination across all Account lists/tables
  const addressesSectionRef = useRef<HTMLElement | null>(null);
  const ordersSectionRef = useRef<HTMLElement | null>(null);
  const outfitsSectionRef = useRef<HTMLElement | null>(null);
  const wishlistSectionRef = useRef<HTMLElement | null>(null);
  const ledgerSectionRef = useRef<HTMLDivElement | null>(null);
  const referralRewardsRef = useRef<HTMLDivElement | null>(null);

  const loyaltyLedger = useMemo(
    () => loyaltyWallet?.ledger ?? [],
    [loyaltyWallet?.ledger],
  );
  const referralRewards = useMemo(
    () => referralInfo?.recentRewards ?? [],
    [referralInfo?.recentRewards],
  );

  const inStoreHoldCount = useMemo(
    () => orders.filter((order) => isInStoreHoldOrder(order)).length,
    [orders],
  );
  const warrantyActiveCount = useMemo(
    () =>
      orders.filter((order) => getOrderWarrantyInfo(order, nowMs).active).length,
    [orders, nowMs],
  );
  const filteredOrders = useMemo(() => {
    if (orderFilter === 'instore_hold') {
      return orders.filter((order) => isInStoreHoldOrder(order));
    }
    if (orderFilter === 'warranty_365') {
      return orders.filter((order) => getOrderWarrantyInfo(order, nowMs).active);
    }
    return orders;
  }, [orders, orderFilter, nowMs]);

  const addressesPagination = usePagination(addresses, {
    initialPageSize: 5,
    resetDeps: [activeTab],
  });
  const ordersPagination = usePagination(filteredOrders, {
    initialPageSize: 10,
    resetDeps: [activeTab, orderFilter],
  });
  const outfitsPagination = usePagination(savedOutfits, {
    initialPageSize: 9,
    resetDeps: [activeTab],
  });
  const wishlistPagination = usePagination(wishlistItems, {
    initialPageSize: 9,
    resetDeps: [activeTab],
  });
  const ledgerPagination = usePagination(loyaltyLedger, {
    initialPageSize: 10,
    resetDeps: [activeTab],
  });
  const referralRewardsPagination = usePagination(referralRewards, {
    initialPageSize: 10,
    resetDeps: [activeTab],
  });

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const requestedOrder = (
      params.get('order') ??
      params.get('orderCode') ??
      initialOrderCode ??
      ''
    ).trim();
    if (requestedOrder && SAFE_ORDER_CODE_PARAM_RE.test(requestedOrder)) {
      setActiveTab('orders');
      router.replace(`/don-hang/${encodeURIComponent(requestedOrder)}`);
      return;
    }
    const requestedTab = (params.get('tab') ?? initialTab ?? null) as
      | AccountTab
      | null;
    if (requestedTab && VALID_TABS.has(requestedTab)) {
      setActiveTab(requestedTab);
    }
  }, [initialOrderCode, initialTab, router]);

  const loadAccountData = async () => {
    setLoading(true);
    setNowMs(Date.now());
    let session = getStoredSession();
    if (!session?.accessToken && (hasStorefrontSessionHint() || hasCsrfSessionHintCookie())) {
      session = await restoreSessionFromRefreshCookie();
    }
    if (!session?.accessToken) {
      setUser(null);
      setLoading(false);
      return;
    }

    const [
      meRes,
      profileRes,
      addrRes,
      quotaRes,
      ordersRes,
      outfitsRes,
      wishlistRes,
      loyaltyRes,
      referralRes,
      prefsRes,
    ] = await Promise.all([
      apiFetch<UserSummaryDto>('/bff/v1/auth/me'),
      apiFetch<CustomerBodyProfileDto>('/bff/v1/customers/me/body-profile'),
      apiFetch<CustomerAddressDto[]>('/bff/v1/customers/me/addresses'),
      apiFetch<TryOnQuotaDto>('/bff/v1/customers/me/tryon-quota'),
      apiFetch<OrderDTO[]>('/bff/v1/storefront/orders/me'),
      apiFetch<SavedOutfitDto[]>('/bff/v1/storefront/outfits/me'),
      apiFetch<CustomerWishlistItemDto[] | { items?: CustomerWishlistItemDto[] }>(
        '/bff/v1/customers/me/wishlist',
      ),
      apiFetch<LoyaltyWalletDto>('/bff/v1/customers/me/loyalty'),
      apiFetch<CustomerReferralResponse>('/bff/v1/customers/me/referral'),
      apiFetch<CustomerChannelPreferencesDto>('/bff/v1/customers/me/preferences'),
    ]);

    const resolvedLoyaltyTier =
      loyaltyRes.ok && loyaltyRes.data?.currentTier
        ? loyaltyRes.data.currentTier
        : meRes.ok && meRes.data?.loyaltyTier
          ? meRes.data.loyaltyTier
          : session.user?.loyaltyTier;

    if (meRes.ok && meRes.data) {
      const syncedUser: UserSummaryDto = resolvedLoyaltyTier
        ? { ...meRes.data, loyaltyTier: resolvedLoyaltyTier }
        : meRes.data;
      setUser(syncedUser);
      const current = getStoredSession();
      if (current) {
        setStoredSession({ ...current, user: syncedUser });
      }
    } else if (session.user) {
      const syncedFallback: UserSummaryDto = resolvedLoyaltyTier
        ? { ...session.user, loyaltyTier: resolvedLoyaltyTier }
        : session.user;
      setUser(syncedFallback);
      const current = getStoredSession();
      if (current && current.user?.loyaltyTier !== syncedFallback.loyaltyTier) {
        setStoredSession({ ...current, user: syncedFallback });
      }
    } else {
      setUser(null);
    }

    if (profileRes.ok && profileRes.data) {
      setHeightCm(String(profileRes.data.heightCm));
      setWeightKg(String(profileRes.data.weightKg));
      const resolvedChest = profileRes.data.chestCm ?? profileRes.data.bustCm;
      setBustCm(resolvedChest != null ? String(resolvedChest) : '');
      setWaistCm(profileRes.data.waistCm != null ? String(profileRes.data.waistCm) : '');
      setHipCm(profileRes.data.hipCm != null ? String(profileRes.data.hipCm) : '');
      setShoulderCm(
        profileRes.data.shoulderCm != null ? String(profileRes.data.shoulderCm) : '',
      );
      setFootLengthCm(
        profileRes.data.footLengthCm != null ? String(profileRes.data.footLengthCm) : '',
      );
      setFitPreference(profileRes.data.fitPreference);
    }

    if (addrRes.ok && Array.isArray(addrRes.data)) {
      setAddresses(addrRes.data);
    }
    if (quotaRes.ok && quotaRes.data) {
      setQuota(quotaRes.data);
    }
    if (ordersRes.ok && Array.isArray(ordersRes.data)) {
      setOrders(ordersRes.data);
    }
    if (outfitsRes.ok && Array.isArray(outfitsRes.data)) {
      setSavedOutfits(outfitsRes.data);
    }
    if (wishlistRes.ok && wishlistRes.data) {
      const items = extractWishlistItems(wishlistRes.data);
      setWishlistItems(items);
      const initialAlerts: Record<string, boolean> = {};
      for (const item of items) {
        if (item.priceDropAlertEnabled) {
          initialAlerts[item.productId] = true;
        }
      }
      setPriceDropEnabledIds(initialAlerts);
    }
    if (loyaltyRes.ok && loyaltyRes.data) {
      setLoyaltyWallet(loyaltyRes.data);
    }
    if (referralRes.ok && referralRes.data) {
      setReferralInfo(referralRes.data);
    }
    if (prefsRes.ok && prefsRes.data) {
      setPrefEmailOptIn(Boolean(prefsRes.data.marketingEmailOptIn));
      setPrefZnsOptIn(Boolean(prefsRes.data.marketingZnsOptIn));
      if (typeof prefsRes.data.maxMktPerWeek === 'number') {
        setPrefMaxPerWeek(prefsRes.data.maxMktPerWeek);
      }
      if (typeof prefsRes.data.quietHoursStart === 'number') {
        setPrefQuietStart(prefsRes.data.quietHoursStart);
      }
      if (typeof prefsRes.data.quietHoursEnd === 'number') {
        setPrefQuietEnd(prefsRes.data.quietHoursEnd);
      }
      if (prefsRes.data.timezone) {
        setPrefTimezone(prefsRes.data.timezone);
      }
    }

    setLoading(false);
  };

  useEffect(() => {
    void loadAccountData();
  }, []);

  const liveSyncInFlightRef = useRef(false);
  const refreshLiveOrdersAndVipTier = useCallback(async () => {
    if (liveSyncInFlightRef.current) return;
    const session = getStoredSession();
    if (!session?.accessToken) return;
    liveSyncInFlightRef.current = true;
    try {
      const [meRes, ordersRes, loyaltyRes] = await Promise.all([
        apiFetch<UserSummaryDto>('/bff/v1/auth/me'),
        apiFetch<OrderDTO[]>('/bff/v1/storefront/orders/me'),
        apiFetch<LoyaltyWalletDto>('/bff/v1/customers/me/loyalty'),
      ]);

      setNowMs(Date.now());
      if (ordersRes.ok && Array.isArray(ordersRes.data)) {
        setOrders(ordersRes.data);
      }
      if (loyaltyRes.ok && loyaltyRes.data) {
        setLoyaltyWallet(loyaltyRes.data);
      }

      const freshTier =
        loyaltyRes.ok && loyaltyRes.data?.currentTier
          ? loyaltyRes.data.currentTier
          : meRes.ok && meRes.data?.loyaltyTier
            ? meRes.data.loyaltyTier
            : undefined;
      const baseUser =
        meRes.ok && meRes.data ? meRes.data : getStoredSession()?.user ?? null;
      if (baseUser) {
        const nextUser: UserSummaryDto = freshTier
          ? { ...baseUser, loyaltyTier: freshTier }
          : baseUser;
        setUser(nextUser);
        const current = getStoredSession();
        if (
          current &&
          (current.user?.loyaltyTier !== nextUser.loyaltyTier ||
            current.user?.fullName !== nextUser.fullName ||
            current.user?.email !== nextUser.email)
        ) {
          setStoredSession({ ...current, user: nextUser });
        }
      }
    } finally {
      liveSyncInFlightRef.current = false;
    }
  }, []);

  const visibleOrderCodesKey = useMemo(
    () =>
      ordersPagination.pageItems
        .map((order) => order.orderCode)
        .filter(Boolean)
        .join('|'),
    [ordersPagination.pageItems],
  );

  useEffect(() => {
    if (!user) return undefined;

    let socket: Socket | null = null;
    const visibleCodes = visibleOrderCodesKey
      ? visibleOrderCodesKey.split('|').filter(Boolean)
      : [];

    if (visibleCodes.length > 0) {
      try {
        socket = createStorefrontSocket({
          reconnectionAttempts: 3,
          timeout: 5000,
        });
        const subscribeVisibleOrders = () => {
          for (const code of visibleCodes) {
            socket?.emit('order:subscribe', { orderId: code, orderCode: code });
          }
        };
        socket.on('connect', subscribeVisibleOrders);
        socket.on('order:paid', () => {
          void refreshLiveOrdersAndVipTier();
        });
        socket.on('order:updated', () => {
          void refreshLiveOrdersAndVipTier();
        });
        socket.on('payment:late-alert', () => {
          void refreshLiveOrdersAndVipTier();
        });
      } catch {
        // Realtime socket optional when offline
      }
    }

    const onVisibilityChange = () => {
      if (
        typeof document !== 'undefined' &&
        document.visibilityState === 'visible'
      ) {
        void refreshLiveOrdersAndVipTier();
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    return () => {
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      if (socket) {
        socket.disconnect();
        socket = null;
      }
    };
  }, [refreshLiveOrdersAndVipTier, user, visibleOrderCodesKey]);

  const handleSaveProfile = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSavingProfile(true);
    setStatusMessage(null);

    const res = await apiFetch<CustomerBodyProfileDto>(
      '/bff/v1/customers/me/body-profile',
      {
        method: 'PUT',
        body: JSON.stringify({
          heightCm: Number(heightCm),
          weightKg: Number(weightKg),
          chestCm: bustCm ? Number(bustCm) : null,
          bustCm: bustCm ? Number(bustCm) : null,
          waistCm: waistCm ? Number(waistCm) : null,
          hipCm: hipCm ? Number(hipCm) : null,
          shoulderCm: shoulderCm ? Number(shoulderCm) : null,
          footLengthCm: footLengthCm ? Number(footLengthCm) : null,
          fitPreference,
        }),
      },
    );

    if (res.ok) {
      setStatusMessage('Đã lưu hồ sơ số đo vào hệ thống thành công.');
    } else {
      setStatusMessage(res.error?.message || 'Lưu hồ sơ số đo thất bại.');
    }
    setSavingProfile(false);
  };

  const handleAddAddress = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setStatusMessage(null);

    const res = await apiFetch<CustomerAddressDto>(
      '/bff/v1/customers/me/addresses',
      {
        method: 'POST',
        body: JSON.stringify({
          recipientName: recipientName.trim(),
          phone: phone.trim(),
          provinceCode: division.provinceCode,
          provinceName: division.provinceName,
          districtCode: division.districtCode,
          districtName: division.districtName,
          wardCode: division.wardCode,
          wardName: division.wardName,
          streetLine: streetLine.trim(),
          isDefault,
        }),
      },
    );

    if (res.ok) {
      setRecipientName('');
      setPhone('');
      setStreetLine('');
      setStatusMessage('Đã thêm địa chỉ giao hàng mới.');
      await loadAccountData();
    } else {
      setStatusMessage(res.error?.message || 'Không thể thêm địa chỉ mới.');
    }
  };

  const handleChangePassword = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setPasswordSuccess(null);
    setPasswordError(null);

    if (!currentPassword) {
      setPasswordError('Vui lòng nhập mật khẩu hiện tại.');
      return;
    }
    if (newPassword.length < 8) {
      setPasswordError('Mật khẩu mới cần có tối thiểu 8 ký tự.');
      return;
    }
    if (newPassword === currentPassword) {
      setPasswordError('Mật khẩu mới phải khác mật khẩu hiện tại.');
      return;
    }
    if (newPassword !== confirmNewPassword) {
      setPasswordError('Xác nhận mật khẩu mới không khớp.');
      return;
    }

    setChangingPassword(true);
    const res = await apiFetch<ChangePasswordResponse>(
      '/bff/v1/auth/change-password',
      {
        method: 'POST',
        body: JSON.stringify({
          currentPassword,
          newPassword,
        }),
      },
    );
    setChangingPassword(false);

    if (!res.ok) {
      setPasswordError(
        res.error?.message ||
          'Đổi mật khẩu thất bại. Vui lòng kiểm tra lại mật khẩu hiện tại.',
      );
      return;
    }

    if (res.data?.accessToken) {
      const current = getStoredSession();
      setStoredSession({
        accessToken: res.data.accessToken,
        csrfToken: res.data.csrfToken || current?.csrfToken || '',
        user: res.data.user ?? current?.user ?? user,
      });
    }

    setCurrentPassword('');
    setNewPassword('');
    setConfirmNewPassword('');
    setPasswordSuccess(
      res.data?.message ||
        'Đổi mật khẩu thành công. Phiên bảo mật tài khoản của bạn đã được làm mới.',
    );
  };

  const handleSetDefaultAddress = async (id: string) => {
    const res = await apiFetch<CustomerAddressDto>(
      `/bff/v1/customers/me/addresses/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ isDefault: true }),
      },
    );
    if (res.ok) {
      setStatusMessage('Đã cập nhật địa chỉ giao hàng mặc định.');
      await loadAccountData();
    }
  };

  const handleDeleteAddress = async (id: string) => {
    const res = await apiFetch<unknown>(
      `/bff/v1/customers/me/addresses/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    );
    if (res.ok) {
      setStatusMessage('Đã xóa địa chỉ.');
      await loadAccountData();
    }
  };

  const handleLogout = async () => {
    await logoutCustomer();
    invalidateWishlistCache();
    setUser(null);
  };

  const handleOneClickReorder = async (order: OrderDTO) => {
    setReorderingCode(order.orderCode);
    setStatusMessage(null);
    const result = await executeOneClickReorder(order.orderCode, order.items);
    setReorderingCode(null);
    setStatusMessage(result.message);
  };

  const handleRemoveWishlistItem = async (productId: string) => {
    setWishlistBusyId(productId);
    setStatusMessage(null);
    const res = await apiFetch<unknown>(
      `/bff/v1/customers/me/wishlist/${encodeURIComponent(productId)}`,
      { method: 'DELETE' },
    );
    setWishlistBusyId(null);
    if (res.ok) {
      setWishlistItems((prev) =>
        prev.filter((item) => item.productId !== productId),
      );
      invalidateWishlistCache();
      setStatusMessage('Đã gỡ sản phẩm khỏi danh sách Yêu thích.');
    } else {
      setStatusMessage(
        res.error?.message || 'Không thể gỡ sản phẩm khỏi danh sách Yêu thích.',
      );
    }
  };

  const handleTogglePriceDropAlert = async (item: CustomerWishlistItemDto) => {
    if (!user) return;
    setWishlistBusyId(item.productId);
    setStatusMessage(null);

    const currentPrice = item.currentPriceVnd ?? item.priceAtSaveVnd;
    const targetPriceVnd = Math.max(1_000, Math.floor(currentPrice * 0.9));

    const res = await apiFetch<unknown>('/bff/v1/storefront/alerts/price-drop', {
      method: 'POST',
      body: JSON.stringify({
        productId: item.productId,
        ...(item.preferredSkuId ? { skuId: item.preferredSkuId } : {}),
        targetPriceVnd,
        email: user.email,
      }),
    });
    setWishlistBusyId(null);

    if (res.ok) {
      setPriceDropEnabledIds((prev) => ({
        ...prev,
        [item.productId]: true,
      }));
      setStatusMessage(
        `Đã bật thông báo giảm giá cho "${item.productName || 'sản phẩm đã lưu'}" — TryVibe Fashion Store sẽ báo qua email ${user.email} khi giá tốt hơn.`,
      );
    } else {
      setStatusMessage(
        res.error?.message || 'Chưa thể kích hoạt cảnh báo giảm giá lúc này.',
      );
    }
  };

  const handleAddWishlistToCart = async (item: CustomerWishlistItemDto) => {
    if (!item.preferredSkuId) return;
    setWishlistBusyId(item.productId);
    setStatusMessage(null);

    const res = await apiFetch<CartDto>('/bff/v1/storefront/cart/items', {
      method: 'POST',
      body: JSON.stringify({
        skuId: item.preferredSkuId,
        qty: 1,
      }),
    });
    setWishlistBusyId(null);

    if (res.ok && res.data) {
      emitCartUpdated(res.data);
      refreshCartCount();
      openQuickBagDrawer();
      setStatusMessage(
        `Đã thêm "${item.productName || 'sản phẩm'}" vào Giỏ hàng của bạn.`,
      );
    } else {
      setStatusMessage(
        res.error?.message ||
          'Phiên bản này hiện hết hàng — vui lòng chọn size khác.',
      );
    }
  };

  const handleCopyReferral = async (mode: 'code' | 'link', value: string) => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopiedReferral(mode);
      window.setTimeout(() => setCopiedReferral(null), 2200);
    } catch {
      setStatusMessage(`Mã giới thiệu của bạn: ${value}`);
    }
  };

  const handleSavePreferences = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSavingPrefs(true);
    setPrefsNotice(null);

    const res = await apiFetch<CustomerChannelPreferencesDto>(
      '/bff/v1/customers/me/preferences',
      {
        method: 'PUT',
        body: JSON.stringify({
          marketingEmailOptIn: prefEmailOptIn,
          marketingZnsOptIn: prefZnsOptIn,
          maxMktPerWeek: Math.max(0, Math.min(14, Math.trunc(prefMaxPerWeek))),
          quietHoursStart: prefQuietStart,
          quietHoursEnd: prefQuietEnd,
          timezone: prefTimezone || 'Asia/Ho_Chi_Minh',
        }),
      },
    );
    setSavingPrefs(false);

    if (res.ok) {
      setPrefsNotice({
        kind: 'success',
        text: 'Đã lưu tùy chọn nhận tin & khung Giờ yên tĩnh thành công.',
      });
    } else {
      setPrefsNotice({
        kind: 'error',
        text:
          res.error?.message ||
          'Chưa thể lưu tùy chọn nhận tin lúc này. Vui lòng thử lại.',
      });
    }
  };

  if (loading) {
    return (
      <div className="mx-auto max-w-7xl px-6 py-16 text-sm text-[#666660]">
        Đang tải thông tin tài khoản...
      </div>
    );
  }

  if (!user) {
    return (
      <div className="mx-auto max-w-xl px-6 py-16 text-center">
        <div className="rounded-none border border-[#E5E5E3] bg-[#F6F6F5] p-10">
          <p className="font-mono text-[11px] font-semibold uppercase tracking-[0.18em] text-[#666660]">
            TryVibe Fashion Store · Tài khoản
          </p>
          <h1 className="mt-2 text-3xl font-bold tracking-[-0.02em] text-[#111111]">
            Đăng nhập để quản lý VIP &amp; Bảo hành 365 ngày
          </h1>
          <p className="mt-3 text-sm text-[#666660]">
            Theo dõi hạng VIP 5 cấp giảm đến 15%, tra cứu bảo hành 365 ngày theo
            SĐT, đơn giữ hàng 0₫ tại shop và tủ đồ cá nhân của bạn.
          </p>
          <div className="mt-7 flex flex-wrap justify-center gap-3">
            <Link
              href="/dang-nhap"
              className="rounded-none bg-[#1C2024] px-7 py-3 text-xs font-semibold uppercase tracking-[0.14em] text-[#FFFFFF] transition-colors hover:bg-[#000000]"
            >
              Đăng nhập
            </Link>
            <Link
              href="/dang-ky"
              className="rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-7 py-3 text-xs font-semibold uppercase tracking-[0.14em] text-[#111111] transition-colors hover:border-[#111111]"
            >
              Đăng ký mới
            </Link>
          </div>
          <div className="mt-5">
            <Link
              href="/quen-mat-khau"
              data-testid="account-forgot-password-link"
              className="text-xs font-medium text-[#666660] underline decoration-[#E5E5E3] underline-offset-4 transition-colors hover:text-[#111111]"
            >
              Quên mật khẩu?
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const backendTier =
    loyaltyWallet?.currentTier ?? quota?.loyaltyTier ?? user.loyaltyTier;
  const vipSummary = computeVipProgramSummary(
    orders,
    loyaltyWallet,
    backendTier,
    nowMs,
  );
  const availablePoints = loyaltyWallet?.availablePoints ?? 0;
  const pointValueVnd = loyaltyWallet?.pointValueVnd ?? 1_000;
  const availableValueVnd =
    loyaltyWallet?.availableValueVnd ?? availablePoints * pointValueVnd;
  const lifetimeSpendVnd = loyaltyWallet?.lifetimeSpendVnd ?? 0;

  const personalReferralCode =
    referralInfo?.referralCode ?? loyaltyWallet?.referralCode ?? '';
  const referralShareLink =
    typeof window !== 'undefined' && personalReferralCode
      ? `${window.location.origin}/?ref=${encodeURIComponent(personalReferralCode)}`
      : personalReferralCode
        ? `/?ref=${encodeURIComponent(personalReferralCode)}`
        : '';

  return (
    <div className="mx-auto max-w-[1200px] px-5 py-10 lg:px-[50px]">
      {/* Header */}
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#E5E5E3] pb-6">
        <div>
          <p className="font-mono text-[11px] font-semibold uppercase tracking-[0.16em] text-[#666660]">
            TryVibe Fashion Store · Hạng {vipSummary.currentTierDef.label}
          </p>
          <h1 className="mt-1 text-3xl font-bold tracking-[-0.02em] text-[#111111] sm:text-4xl">
            Xin chào, {user.fullName}
          </h1>
          <p className="mt-1 text-xs text-[#666660]">{user.email}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <Link
            href="/vip"
            className="rounded-none bg-[#1C2024] px-4 py-2 text-xs font-semibold uppercase tracking-[0.12em] text-[#FFFFFF] transition-colors hover:bg-[#000000]"
          >
            Ví VIP &amp; Mã vạch
          </Link>
          <Link
            href="/tra-cuu-don-hang"
            className="rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-4 py-2 text-xs font-semibold uppercase tracking-[0.12em] text-[#111111] transition-colors hover:border-[#111111] hover:bg-[#F6F6F5]"
          >
            Tra cứu bảo hành SĐT
          </Link>
          <button
            type="button"
            onClick={handleLogout}
            className="rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-4 py-2 text-xs font-semibold uppercase tracking-[0.12em] text-[#111111] transition-colors hover:border-[#C81E1E] hover:text-[#C81E1E]"
          >
            Đăng xuất
          </button>
        </div>
      </div>

      {statusMessage ? (
        <div
          role="status"
          data-testid="account-status-banner"
          className="mt-5 rounded-none border border-[#E5E5E3] bg-[#F6F6F5] px-4 py-3 text-xs font-medium text-[#111111]"
        >
          {statusMessage}
        </div>
      ) : null}

      {/* 5-Tier VIP Membership Card (Account Summary) */}
      <section
        data-testid="vip-5-tier-card"
        aria-label="Thẻ thành viên VIP 5 hạng TryVibe"
        className="mt-7 rounded-none border border-[#1C2024] bg-[#1C2024] p-6 text-[#FFFFFF]"
      >
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.18em] text-white/65">
              YaMe Dual-Axis VIP · Trọn đời 5%–15% &amp; 6 Hạng 12 Tháng
            </p>
            <div className="mt-1.5 flex flex-wrap items-center gap-2.5">
              <span className="text-3xl font-bold tracking-[-0.02em] text-[#FFFFFF]">
                {vipSummary.currentTierDef.label}
              </span>
              <span className="rounded-none border border-white/25 bg-white/10 px-3 py-0.5 font-mono text-[11px] font-semibold tabular-nums text-[#FFFFFF]">
                Đặc quyền VIP trọn đời −{vipSummary.vipDiscountPct}%
              </span>
              {loyaltyWallet?.vipBarcode ? (
                <span className="rounded-none border border-white/20 bg-black/30 px-2.5 py-0.5 font-mono text-[11px] tabular-nums text-white/85">
                  {loyaltyWallet.vipBarcode}
                </span>
              ) : null}
            </div>
            <p className="mt-1.5 text-xs text-white/75">
              {vipSummary.currentTierDef.perk}
            </p>
          </div>

          <div className="text-left sm:text-right">
            <p className="font-mono text-[10px] uppercase tracking-[0.16em] text-white/60">
              Chi tiêu 12 tháng · Tích lũy trọn đời {FORMAT_VND(lifetimeSpendVnd)}
            </p>
            <p className="mt-1 font-mono text-2xl font-bold tabular-nums text-[#FFFFFF]">
              {FORMAT_VND(vipSummary.effectiveSpend12mVnd)}
            </p>
            <div className="mt-1 flex flex-wrap items-center gap-3 sm:justify-end">
              <Link
                href="/vip"
                className="text-xs font-semibold text-[#FFFFFF] underline decoration-white/50 underline-offset-4 hover:text-white/85"
              >
                Mở Ví VIP &amp; Mã vạch →
              </Link>
              <button
                type="button"
                onClick={() => setActiveTab('loyalty')}
                className="text-xs font-medium text-white/80 underline decoration-white/35 underline-offset-4 transition-colors hover:text-[#FFFFFF]"
              >
                Chi tiết 6 hạng →
              </button>
            </div>
          </div>
        </div>

        {/* Monochrome Progress Bar */}
        <div className="mt-5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="tabular-nums text-white/80">
              {vipSummary.nextTierDef ? (
                <>
                  Còn{' '}
                  <strong className="font-mono font-semibold text-[#FFFFFF]">
                    {FORMAT_VND(vipSummary.remainingToNextTierVnd)}
                  </strong>{' '}
                  để lên hạng{' '}
                  <strong className="text-[#FFFFFF]">
                    {vipSummary.nextTierDef.label}
                  </strong>{' '}
                  (giảm {vipSummary.nextTierDef.discountPct}%)
                </>
              ) : (
                'Bạn đang giữ hạng cao nhất DIAMOND — Giảm trực tiếp 15% hóa đơn & giao hỏa tốc ưu tiên.'
              )}
            </span>
            <span className="font-mono text-xs font-semibold tabular-nums text-white/85">
              {vipSummary.progressPct}%
            </span>
          </div>
          <div className="mt-2 h-2 w-full overflow-hidden rounded-none bg-white/15">
            <div
              className="h-full rounded-none bg-[#FFFFFF] transition-all duration-300"
              style={{ width: `${Math.max(4, vipSummary.progressPct)}%` }}
            />
          </div>
        </div>

        {/* 6-Tier Rolling 12m Milestone Strip */}
        <div className="mt-5 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
          {VIP_5_TIERS.map((step, idx) => {
            const isCurrent = idx === vipSummary.currentTierIdx;
            const unlocked = idx <= vipSummary.currentTierIdx;
            return (
              <div
                key={step.tier}
                className={`rounded-none border px-3 py-2.5 text-xs ${
                  isCurrent
                    ? 'border-[#FFFFFF] bg-[#FFFFFF] text-[#111111]'
                    : unlocked
                      ? 'border-white/25 bg-white/10 text-[#FFFFFF]'
                      : 'border-white/12 bg-white/[0.03] text-white/60'
                }`}
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="font-mono text-[11px] font-bold">
                    {step.label}
                  </span>
                  <span className="whitespace-nowrap font-mono text-[10px] font-semibold tabular-nums">
                    {step.discountPct > 0 ? `-${step.discountPct}%` : 'BH 365d'}
                  </span>
                </div>
                <p
                  className={`mt-0.5 truncate font-mono text-[10px] tabular-nums ${
                    isCurrent ? 'text-[#666660]' : 'text-current opacity-75'
                  }`}
                  title={step.rangeLabel}
                >
                  {step.thresholdVnd === 0
                    ? '0₫'
                    : FORMAT_VND(step.thresholdVnd)}
                </p>
              </div>
            );
          })}
        </div>
      </section>

      {/* Secondary KPI Row: Points Wallet, AI Try-On Quota, 365-Day Warranty & Quick Actions */}
      <div className="mt-5 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <button
          type="button"
          onClick={() => setActiveTab('loyalty')}
          data-testid="account-kpi-loyalty"
          className="rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-5 text-left transition-colors hover:border-[#111111]"
        >
          <p className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.14em] text-[#666660]">
            Ví Điểm thưởng Loyalty
          </p>
          <p className="mt-1.5 font-mono text-3xl font-bold tabular-nums text-[#111111]">
            {availablePoints.toLocaleString('vi-VN')}{' '}
            <span className="text-sm font-medium text-[#666660]">điểm</span>
          </p>
          <p className="mt-1 text-xs tabular-nums text-[#666660]">
            Tương đương {FORMAT_VND(availableValueVnd)} (1 điểm = 1.000₫)
          </p>
        </button>

        <div className="rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-5">
          <p className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.14em] text-[#666660]">
            Hạn mức Thử đồ AI hôm nay
          </p>
          <p className="mt-1.5 font-mono text-3xl font-bold tabular-nums text-[#111111]">
            {quota ? `${quota.remainingToday} / ${quota.dailyLimit}` : '—'}
          </p>
          <p className="mt-1 text-xs text-[#666660]">
            {quota
              ? `Đã dùng ${quota.usedToday} lượt hôm nay`
              : 'Đang đồng bộ hạn mức từ dịch vụ tài khoản'}
          </p>
        </div>

        <div className="rounded-none border border-[#E5E5E3] bg-[#F6F6F5] p-5 sm:col-span-2 lg:col-span-1">
          <p className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.14em] text-[#666660]">
            Thao tác nhanh
          </p>
          <p className="mt-1 text-xs text-[#666660]">
            Đơn còn bảo hành 365 ngày:{' '}
            <strong className="font-mono font-semibold tabular-nums text-[#15803D]">
              {warrantyActiveCount}
            </strong>{' '}
            · Giữ 0₫ tại shop:{' '}
            <strong className="font-mono font-semibold tabular-nums text-[#111111]">
              {inStoreHoldCount}
            </strong>
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Link
              href="/bo-suu-tap"
              className="rounded-none bg-[#1C2024] px-4 py-2 text-[11px] font-semibold uppercase tracking-[0.12em] text-[#FFFFFF] transition-colors hover:bg-[#000000]"
            >
              Bộ sưu tập
            </Link>
            <Link
              href="/thu-do-ai"
              className="rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-4 py-2 text-[11px] font-semibold uppercase tracking-[0.12em] text-[#111111] transition-colors hover:border-[#111111]"
            >
              Phòng thử AI
            </Link>
          </div>
        </div>
      </div>

      {/* Account Tabs */}
      <div
        className="mt-8 flex flex-wrap gap-2 border-b border-[#E5E5E3] pb-4"
        role="tablist"
        aria-label="Danh mục tài khoản"
      >
        {(
          [
            { key: 'profile', label: 'Hồ sơ & Số đo' },
            { key: 'orders', label: `Đơn hàng (${orders.length})` },
            { key: 'outfits', label: `Tủ đồ Outfit (${savedOutfits.length})` },
            { key: 'wishlist', label: `Yêu thích (${wishlistItems.length})` },
            { key: 'loyalty', label: 'Ví Điểm & Hạng VIP' },
            { key: 'referral', label: 'Giới thiệu Bạn bè' },
            { key: 'preferences', label: 'Nhận tin & Giờ yên tĩnh' },
          ] as const
        ).map((tab) => {
          const active = activeTab === tab.key;
          return (
            <button
              key={tab.key}
              type="button"
              role="tab"
              data-testid={`account-tab-${tab.key}`}
              aria-selected={active}
              onClick={() => setActiveTab(tab.key)}
              className={`rounded-none px-4 py-2 text-xs font-semibold uppercase tracking-[0.1em] transition-colors ${
                active
                  ? 'bg-[#111111] text-[#FFFFFF]'
                  : 'border border-[#E5E5E3] bg-[#FFFFFF] text-[#666660] hover:border-[#111111] hover:text-[#111111]'
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* TAB 1: PROFILE, BODY MEASUREMENTS & ADDRESS BOOK */}
      {activeTab === 'profile' ? (
        <div className="mt-7 grid gap-6 lg:grid-cols-2">
          {/* Body Profile Form */}
          <section className="rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-6">
            <p className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.16em] text-[#666660]">
              Hồ sơ số đo (CustomerBodyProfile)
            </p>
            <h2 className="mt-1 text-2xl font-bold tracking-[-0.01em] text-[#111111]">
              Cập nhật số đo chuẩn xác
            </h2>
            <form onSubmit={handleSaveProfile} className="mt-5 space-y-4">
              <div className="grid grid-cols-2 gap-3">
                <label className="text-xs">
                  <span className="font-medium text-[#666660]">Chiều cao (cm)</span>
                  <input
                    type="number"
                    required
                    min={120}
                    max={230}
                    value={heightCm}
                    onChange={(e) => setHeightCm(e.target.value)}
                    className={`${FIELD_INPUT_CLASS} font-mono tabular-nums`}
                  />
                </label>
                <label className="text-xs">
                  <span className="font-medium text-[#666660]">Cân nặng (kg)</span>
                  <input
                    type="number"
                    required
                    min={25}
                    max={200}
                    value={weightKg}
                    onChange={(e) => setWeightKg(e.target.value)}
                    className={`${FIELD_INPUT_CLASS} font-mono tabular-nums`}
                  />
                </label>
                <label className="text-xs">
                  <span className="font-medium text-[#666660]">Vòng ngực Nam (cm)</span>
                  <input
                    type="number"
                    value={bustCm}
                    onChange={(e) => setBustCm(e.target.value)}
                    placeholder="96"
                    className={`${FIELD_INPUT_CLASS} font-mono tabular-nums`}
                  />
                </label>
                <label className="text-xs">
                  <span className="font-medium text-[#666660]">Vòng lưng quần (cm · 29–36)</span>
                  <input
                    type="number"
                    value={waistCm}
                    onChange={(e) => setWaistCm(e.target.value)}
                    placeholder="80"
                    className={`${FIELD_INPUT_CLASS} font-mono tabular-nums`}
                  />
                </label>
                <label className="text-xs">
                  <span className="font-medium text-[#666660]">Vòng mông (cm)</span>
                  <input
                    type="number"
                    value={hipCm}
                    onChange={(e) => setHipCm(e.target.value)}
                    placeholder="96"
                    className={`${FIELD_INPUT_CLASS} font-mono tabular-nums`}
                  />
                </label>
                <label className="text-xs">
                  <span className="font-medium text-[#666660]">Rộng vai (cm)</span>
                  <input
                    type="number"
                    value={shoulderCm}
                    onChange={(e) => setShoulderCm(e.target.value)}
                    placeholder="45"
                    className={`${FIELD_INPUT_CLASS} font-mono tabular-nums`}
                  />
                </label>
                <label className="text-xs sm:col-span-2">
                  <span className="font-medium text-[#666660]">
                    Chiều dài bàn chân (cm · Cố vấn giày 39–45)
                  </span>
                  <input
                    type="number"
                    step="0.5"
                    min={18}
                    max={33}
                    value={footLengthCm}
                    onChange={(e) => setFootLengthCm(e.target.value)}
                    placeholder="26.0"
                    className={`${FIELD_INPUT_CLASS} font-mono tabular-nums`}
                  />
                </label>
              </div>

              <label className="block text-xs">
                <span className="font-medium text-[#666660]">
                  Phom mặc Nam ưu tiên (Hệ F1–F5)
                </span>
                <select
                  value={fitPreference}
                  onChange={(e) =>
                    setFitPreference(e.target.value as FitPreference)
                  }
                  className={FIELD_INPUT_CLASS}
                >
                  <option value={FitPreference.SLIM}>F1 / F2 — Ôm gọn &amp; Vừa vặn (SLIM)</option>
                  <option value={FitPreference.REGULAR}>F3 — Tiêu chuẩn hằng ngày (REGULAR)</option>
                  <option value={FitPreference.RELAXED}>F4 / F5 — Rộng thoải mái &amp; Boxy (RELAXED)</option>
                </select>
              </label>

              <button
                type="submit"
                disabled={savingProfile}
                className="rounded-none bg-[#1C2024] px-6 py-2.5 text-xs font-semibold uppercase tracking-[0.14em] text-[#FFFFFF] transition-colors hover:bg-[#000000] disabled:opacity-50"
              >
                {savingProfile ? 'Đang lưu...' : 'Lưu hồ sơ số đo'}
              </button>
            </form>
          </section>

          {/* Address Book CRUD */}
          <section
            ref={addressesSectionRef}
            className="scroll-mt-28 rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-6"
          >
            <p className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.16em] text-[#666660]">
              Sổ địa chỉ giao nhận (CustomerAddress)
            </p>
            <h2 className="mt-1 text-2xl font-bold tracking-[-0.01em] text-[#111111]">
              Địa chỉ đã lưu ({addresses.length})
            </h2>

            <div className="mt-4 space-y-3">
              {addressesPagination.pageItems.map((addr) => {
                const fullAddress = `${addr.streetLine}, ${addr.wardName}, ${addr.districtName}, ${addr.provinceName}`;
                return (
                  <div
                    key={addr.id}
                    className="flex flex-wrap items-start justify-between gap-3 rounded-none border border-[#E5E5E3] bg-[#F6F6F5] p-4 text-xs"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="font-semibold text-[#111111]">
                        {addr.recipientName} ·{' '}
                        <span className="font-mono tabular-nums">{addr.phone}</span>
                        {addr.isDefault ? (
                          <span className="ml-2 inline-flex rounded-none bg-[#111111] px-2.5 py-0.5 text-[10px] font-semibold text-[#FFFFFF]">
                            Mặc định
                          </span>
                        ) : null}
                      </p>
                      <p
                        className="mt-1 truncate text-[#666660]"
                        title={fullAddress}
                      >
                        {fullAddress}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-3 whitespace-nowrap">
                      {!addr.isDefault ? (
                        <button
                          type="button"
                          onClick={() => handleSetDefaultAddress(addr.id)}
                          className="font-medium text-[#111111] underline decoration-[#E5E5E3] underline-offset-4 hover:decoration-[#111111]"
                        >
                          Đặt mặc định
                        </button>
                      ) : null}
                      <button
                        type="button"
                        onClick={() => handleDeleteAddress(addr.id)}
                        className="font-medium text-[#C81E1E] underline decoration-[#C81E1E]/35 underline-offset-4 hover:decoration-[#C81E1E]"
                      >
                        Xóa
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>

            <PaginationBar
              page={addressesPagination.page}
              totalPages={addressesPagination.totalPages}
              totalItems={addressesPagination.totalItems}
              pageSize={addressesPagination.pageSize}
              pageSizeOptions={[5, 10, 20, 50]}
              itemLabel="địa chỉ"
              compact
              scrollTargetRef={addressesSectionRef}
              ariaLabel="Phân trang sổ địa chỉ"
              onPageChange={addressesPagination.setPage}
              onPageSizeChange={addressesPagination.setPageSize}
            />

            <form
              onSubmit={handleAddAddress}
              className="mt-6 space-y-3 border-t border-[#E5E5E3] pt-5"
            >
              <p className="font-mono text-[11px] font-semibold uppercase tracking-[0.14em] text-[#666660]">
                Thêm địa chỉ mới
              </p>
              <div className="grid gap-2.5 sm:grid-cols-2">
                <input
                  type="text"
                  required
                  placeholder="Tên người nhận"
                  value={recipientName}
                  onChange={(e) => setRecipientName(e.target.value)}
                  className="rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-3 py-2 text-xs text-[#111111] outline-none focus:border-[#111111]"
                />
                <input
                  type="tel"
                  required
                  placeholder="Số điện thoại"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  className="rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-3 py-2 text-xs text-[#111111] outline-none focus:border-[#111111]"
                />
                <label className="text-[11px] text-[#666660]">
                  <span>Tỉnh / Thành phố</span>
                  <select
                    required
                    value={division.provinceCode}
                    onChange={(e) =>
                      setDivision(selectProvinceCascade(e.target.value))
                    }
                    data-testid="account-province-select"
                    className="mt-1 w-full rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-3 py-2 text-xs text-[#111111] outline-none focus:border-[#111111]"
                  >
                    {VN_PROVINCES.map((p) => (
                      <option key={p.code} value={p.code}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="text-[11px] text-[#666660]">
                  <span>Quận / Huyện</span>
                  <select
                    required
                    value={division.districtCode}
                    onChange={(e) =>
                      setDivision(
                        selectDistrictCascade(
                          division.provinceCode,
                          e.target.value,
                        ),
                      )
                    }
                    data-testid="account-district-select"
                    className="mt-1 w-full rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-3 py-2 text-xs text-[#111111] outline-none focus:border-[#111111]"
                  >
                    {availableDistricts.map((d) => (
                      <option key={d.code} value={d.code}>
                        {d.name}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="text-[11px] text-[#666660]">
                  <span>Phường / Xã</span>
                  <select
                    required
                    value={division.wardCode}
                    onChange={(e) =>
                      setDivision(
                        selectWardCascade(
                          division.provinceCode,
                          division.districtCode,
                          e.target.value,
                        ),
                      )
                    }
                    data-testid="account-ward-select"
                    className="mt-1 w-full rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-3 py-2 text-xs text-[#111111] outline-none focus:border-[#111111]"
                  >
                    {availableWards.map((w) => (
                      <option key={w.code} value={w.code}>
                        {w.name}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="text-[11px] text-[#666660]">
                  <span>Số nhà, tên đường</span>
                  <input
                    type="text"
                    required
                    placeholder="Số nhà, tên đường"
                    value={streetLine}
                    onChange={(e) => setStreetLine(e.target.value)}
                    className="mt-1 w-full rounded-none border border-[#E5E5E3] bg-[#FFFFFF] px-3 py-2 text-xs text-[#111111] outline-none focus:border-[#111111]"
                  />
                </label>
              </div>

              <label className="flex items-center gap-2 text-xs text-[#666660]">
                <input
                  type="checkbox"
                  checked={isDefault}
                  onChange={(e) => setIsDefault(e.target.checked)}
                  className="accent-[#111111]"
                />
                Đặt làm địa chỉ giao hàng mặc định
              </label>

              <button
                type="submit"
                className="rounded-none border border-[#111111] bg-[#FFFFFF] px-5 py-2 text-xs font-semibold uppercase tracking-[0.12em] text-[#111111] transition-colors hover:bg-[#111111] hover:text-[#FFFFFF]"
              >
                Thêm địa chỉ
              </button>
            </form>
          </section>

          {/* Change Password Security Section */}
          <section
            data-testid="change-password-section"
            className="rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-6 lg:col-span-2"
          >
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div>
                <p className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.16em] text-[#666660]">
                  Bảo mật tài khoản
                </p>
                <h2 className="mt-1 text-2xl font-bold tracking-[-0.01em] text-[#111111]">
                  Đổi mật khẩu
                </h2>
                <p className="mt-1 text-xs text-[#666660]">
                  Cập nhật mật khẩu định kỳ để bảo vệ hồ sơ số đo, sổ địa chỉ và
                  lịch sử đơn hàng của bạn.
                </p>
              </div>
              <Link
                href="/quen-mat-khau"
                className="text-xs font-medium text-[#111111] underline decoration-[#E5E5E3] underline-offset-4 transition-colors hover:decoration-[#111111]"
              >
                Quên mật khẩu hiện tại? Khôi phục qua email
              </Link>
            </div>

            <form
              onSubmit={handleChangePassword}
              className="mt-5 grid gap-4 md:grid-cols-3"
            >
              <label className="text-xs">
                <span className="font-medium text-[#666660]">
                  Mật khẩu hiện tại *
                </span>
                <input
                  type="password"
                  required
                  autoComplete="current-password"
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  placeholder="••••••••"
                  data-testid="change-password-current-input"
                  className={FIELD_INPUT_CLASS}
                />
              </label>

              <label className="text-xs">
                <span className="font-medium text-[#666660]">
                  Mật khẩu mới (tối thiểu 8 ký tự) *
                </span>
                <input
                  type="password"
                  required
                  minLength={8}
                  autoComplete="new-password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder="••••••••"
                  data-testid="change-password-new-input"
                  className={FIELD_INPUT_CLASS}
                />
              </label>

              <label className="text-xs">
                <span className="font-medium text-[#666660]">
                  Xác nhận mật khẩu mới *
                </span>
                <input
                  type="password"
                  required
                  minLength={8}
                  autoComplete="new-password"
                  value={confirmNewPassword}
                  onChange={(e) => setConfirmNewPassword(e.target.value)}
                  placeholder="••••••••"
                  data-testid="change-password-confirm-input"
                  className={FIELD_INPUT_CLASS}
                />
              </label>

              <div className="space-y-3 md:col-span-3">
                {passwordSuccess ? (
                  <p
                    role="status"
                    data-testid="change-password-success"
                    className="rounded-none border border-[#15803D]/30 bg-[#F0FDF4] px-4 py-2.5 text-xs text-[#15803D]"
                  >
                    {passwordSuccess}
                  </p>
                ) : null}

                {passwordError ? (
                  <p
                    role="alert"
                    data-testid="change-password-error"
                    className="rounded-none border border-[#C81E1E]/30 bg-[#FEF2F2] px-4 py-2.5 text-xs text-[#C81E1E]"
                  >
                    {passwordError}
                  </p>
                ) : null}

                <button
                  type="submit"
                  disabled={changingPassword}
                  data-testid="change-password-submit-btn"
                  className="rounded-none bg-[#1C2024] px-6 py-2.5 text-xs font-semibold uppercase tracking-[0.14em] text-[#FFFFFF] transition-colors hover:bg-[#000000] disabled:opacity-50"
                >
                  {changingPassword
                    ? 'Đang cập nhật mật khẩu...'
                    : 'Cập nhật mật khẩu'}
                </button>
              </div>
            </form>
          </section>
        </div>
      ) : null}

      {/* TAB 2: ĐƠN HÀNG, GIỮ HÀNG 0₫ TẠI SHOP & BẢO HÀNH 365 NGÀY */}
      {activeTab === 'orders' ? (
        <section ref={ordersSectionRef} className="mt-7 scroll-mt-28 space-y-4">
          {/* Filter Chips (auto-resets page = 1 via usePagination resetDeps) */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-none border border-[#E5E5E3] bg-[#F6F6F5] p-3.5">
            <div
              data-testid="account-orders-filter-bar"
              role="group"
              aria-label="Lọc danh sách đơn hàng"
              className="flex flex-wrap items-center gap-2"
            >
              {(
                [
                  {
                    key: 'all',
                    label: `Tất cả đơn (${orders.length})`,
                    testId: 'orders-filter-all',
                  },
                  {
                    key: 'instore_hold',
                    label: `Giữ hàng 0₫ tại shop (${inStoreHoldCount})`,
                    testId: 'orders-filter-instore-hold',
                  },
                  {
                    key: 'warranty_365',
                    label: `Còn bảo hành 365 ngày (${warrantyActiveCount})`,
                    testId: 'orders-filter-warranty-365',
                  },
                ] as const
              ).map((chip) => {
                const selected = orderFilter === chip.key;
                return (
                  <button
                    key={chip.key}
                    type="button"
                    data-testid={chip.testId}
                    aria-pressed={selected}
                    onClick={() => setOrderFilter(chip.key)}
                    className={`rounded-none px-3.5 py-2 text-xs font-semibold transition-colors ${
                      selected
                        ? 'bg-[#111111] text-[#FFFFFF]'
                        : 'border border-[#E5E5E3] bg-[#FFFFFF] text-[#111111] hover:border-[#111111]'
                    }`}
                  >
                    {chip.label}
                  </button>
                );
              })}
            </div>

            <Link
              href="/tra-cuu-don-hang"
              className="whitespace-nowrap text-xs font-semibold text-[#111111] underline decoration-[#E5E5E3] underline-offset-4 hover:decoration-[#111111]"
            >
              Tra cứu bảo hành bằng SĐT →
            </Link>
          </div>

          {orders.length === 0 ? (
            <div className="rounded-none border border-dashed border-[#E5E5E3] bg-[#FFFFFF] p-12 text-center">
              <p className="text-2xl font-bold text-[#111111]">
                Bạn chưa có đơn hàng nào tại TryVibe
              </p>
              <p className="mt-2 text-xs text-[#666660]">
                Khám phá bộ sưu tập mới nhất, đặt giữ hàng 0₫ tại shop hoặc nhận
                bảo hành 365 ngày theo SĐT.
              </p>
              <Link
                href="/bo-suu-tap"
                className="mt-6 inline-flex items-center justify-center rounded-none bg-[#1C2024] px-6 py-3 text-xs font-semibold uppercase tracking-[0.14em] text-[#FFFFFF] transition-colors hover:bg-[#000000]"
              >
                Khám phá Bộ sưu tập
              </Link>
            </div>
          ) : filteredOrders.length === 0 ? (
            <div className="rounded-none border border-dashed border-[#E5E5E3] bg-[#FFFFFF] p-10 text-center">
              <p className="text-lg font-semibold text-[#111111]">
                Không có đơn hàng nào khớp bộ lọc hiện tại
              </p>
              <p className="mt-1 text-xs text-[#666660]">
                Chuyển về &ldquo;Tất cả đơn&rdquo; để xem toàn bộ lịch sử mua hàng
                của bạn.
              </p>
              <button
                type="button"
                onClick={() => setOrderFilter('all')}
                className="mt-4 rounded-none border border-[#111111] px-5 py-2 text-xs font-semibold uppercase tracking-[0.12em] text-[#111111] hover:bg-[#111111] hover:text-[#FFFFFF]"
              >
                Xem tất cả đơn ({orders.length})
              </button>
            </div>
          ) : (
            <>
              <div className="space-y-4">
                {ordersPagination.pageItems.map((order) => {
                  const inStoreHold = isInStoreHoldOrder(order);
                  const warranty = getOrderWarrantyInfo(order, nowMs);
                  const hasReceipt = orderHasIssuedSoftReceipt(order);
                  const receiptHref = getOrderReceiptHref(order);
                  const itemSummary =
                    order.items
                      .slice(0, 2)
                      .map((i) => `${i.productName} (${i.sizeCode})`)
                      .join(' · ') +
                    (order.items.length > 2
                      ? ` +${order.items.length - 2} mẫu khác`
                      : '');

                  return (
                    <article
                      key={order.id}
                      className="rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-5"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-4">
                        <div className="min-w-0 flex-1 space-y-1.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <Link
                              href={`/don-hang/${encodeURIComponent(order.orderCode)}`}
                              className="whitespace-nowrap font-mono text-sm font-bold tabular-nums text-[#111111] hover:underline"
                            >
                              #{order.orderCode}
                            </Link>
                            <span className="whitespace-nowrap rounded-none bg-[#111111] px-3 py-0.5 text-[10px] font-semibold uppercase tracking-[0.12em] text-[#FFFFFF]">
                              {ORDER_STATUS_BADGE[order.status] ?? order.status}
                            </span>
                            {inStoreHold ? (
                              <span
                                data-testid="order-instore-hold-badge"
                                className="whitespace-nowrap rounded-none border border-[#111111]/25 bg-[#F6F6F5] px-2.5 py-0.5 text-[10.5px] font-semibold text-[#111111]"
                              >
                                Giữ hàng 0₫ tại shop
                              </span>
                            ) : null}
                            {warranty.eligible ? (
                              <span
                                data-testid="order-warranty-365-badge"
                                title="Bảo hành 365 ngày — Hư là sửa miễn phí bằng SĐT tại mọi cửa hàng TryVibe"
                                className={`whitespace-nowrap rounded-none border px-2.5 py-0.5 text-[10.5px] font-semibold tabular-nums ${
                                  warranty.active
                                    ? 'border-[#15803D]/30 bg-[#F0FDF4] text-[#15803D]'
                                    : 'border-[#E5E5E3] bg-[#F6F6F5] text-[#666660]'
                                }`}
                              >
                                {warranty.active
                                  ? `Bảo hành 365 ngày · Còn ${warranty.remainingDays} ngày`
                                  : 'Hết hạn bảo hành 365 ngày'}
                              </span>
                            ) : null}
                            {hasReceipt ? (
                              <Link
                                href={receiptHref}
                                data-testid="order-soft-receipt-badge"
                                title="Xem biên lai bán hàng điện tử quy chuẩn TryVibe Fashion Store"
                                className="whitespace-nowrap rounded-none border border-[#E5E5E3] bg-[#F6F6F5] px-2.5 py-0.5 text-[10.5px] font-medium text-[#111111] transition-colors hover:border-[#111111] hover:bg-[#111111] hover:text-[#FFFFFF]"
                              >
                                Biên lai điện tử
                              </Link>
                            ) : null}
                            {order.shipment?.packPhotoUrl ? (
                              <span className="whitespace-nowrap rounded-none border border-[#E5E5E3] bg-[#F6F6F5] px-2.5 py-0.5 text-[10px] font-medium text-[#666660]">
                                Có ảnh đóng gói
                              </span>
                            ) : null}
                          </div>

                          <p className="text-xs tabular-nums text-[#666660]">
                            <span className="whitespace-nowrap">
                              {new Date(order.createdAt).toLocaleString('vi-VN')}
                            </span>{' '}
                            · {order.items.length} sản phẩm ·{' '}
                            {order.paymentMethod} · {order.shippingMethod}
                          </p>

                          <p
                            className="max-w-2xl truncate text-sm font-semibold text-[#111111]"
                            title={itemSummary}
                          >
                            {itemSummary}
                          </p>

                          {warranty.eligible && warranty.active ? (
                            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1 text-[11.5px] text-[#15803D]">
                              <span>Hư là sửa miễn phí bằng SĐT</span>
                              <span className="text-[#E5E5E3]" aria-hidden="true">
                                |
                              </span>
                              <Link
                                href={`/tra-cuu-don-hang?orderCode=${encodeURIComponent(order.orderCode)}`}
                                className="font-semibold underline underline-offset-4 hover:text-[#111111]"
                              >
                                Tra cứu bảo hành
                              </Link>
                              <Link
                                href={`/don-hang/${encodeURIComponent(order.orderCode)}`}
                                className="font-semibold underline underline-offset-4 hover:text-[#111111]"
                              >
                                Chi tiết đơn
                              </Link>
                              {hasReceipt ? (
                                <Link
                                  href={receiptHref}
                                  className="font-semibold underline underline-offset-4 hover:text-[#111111]"
                                >
                                  Xem biên lai
                                </Link>
                              ) : null}
                            </div>
                          ) : null}
                        </div>

                        <div className="flex shrink-0 flex-wrap items-center gap-2.5">
                          <div className="mr-1 text-right tabular-nums">
                            <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-[#666660]">
                              Tổng đơn
                            </p>
                            <p className="whitespace-nowrap font-mono text-xl font-bold text-[#111111]">
                              {FORMAT_VND(order.totalAmountVnd)}
                            </p>
                          </div>
                          <button
                            type="button"
                            data-testid="account-order-reorder-btn"
                            disabled={reorderingCode === order.orderCode}
                            onClick={() => void handleOneClickReorder(order)}
                            className="whitespace-nowrap rounded-none border border-[#E5E5E3] bg-[#F6F6F5] px-4 py-2 text-xs font-semibold uppercase tracking-[0.1em] text-[#111111] transition-colors hover:border-[#111111] hover:bg-[#111111] hover:text-[#FFFFFF] disabled:opacity-50"
                          >
                            {reorderingCode === order.orderCode
                              ? 'Đang thêm...'
                              : '↻ Mua lại'}
                          </button>
                          <Link
                            href={`/don-hang/${encodeURIComponent(order.orderCode)}`}
                            className="whitespace-nowrap rounded-none border border-[#111111] bg-[#FFFFFF] px-4 py-2 text-xs font-semibold uppercase tracking-[0.1em] text-[#111111] transition-colors hover:bg-[#111111] hover:text-[#FFFFFF]"
                          >
                            {order.status === OrderStatus.DELIVERED
                              ? 'Đổi size / Đánh giá →'
                              : 'Theo dõi đơn →'}
                          </Link>
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>

              <PaginationBar
                page={ordersPagination.page}
                totalPages={ordersPagination.totalPages}
                totalItems={ordersPagination.totalItems}
                pageSize={ordersPagination.pageSize}
                pageSizeOptions={[10, 20, 50]}
                itemLabel="đơn hàng"
                scrollTargetRef={ordersSectionRef}
                ariaLabel="Phân trang lịch sử đơn hàng"
                testId="account-orders-pagination"
                onPageChange={ordersPagination.setPage}
                onPageSizeChange={ordersPagination.setPageSize}
              />
            </>
          )}
        </section>
      ) : null}

      {/* TAB 3: TỦ ĐỒ OUTFIT ĐÃ LƯU */}
      {activeTab === 'outfits' ? (
        <section ref={outfitsSectionRef} className="mt-7 scroll-mt-28">
          {savedOutfits.length === 0 ? (
            <div className="rounded-none border border-dashed border-[#E5E5E3] bg-[#FFFFFF] p-12 text-center">
              <p className="text-2xl font-bold text-[#111111]">
                Chưa có bộ phối nào trong Tủ đồ Outfit
              </p>
              <p className="mt-2 text-xs text-[#666660]">
                Tạo bộ phối tại Outfit Studio và nhấn “Lưu &amp; Chia sẻ Set đồ”
                để lưu vào không gian riêng của bạn.
              </p>
              <Link
                href="/phoi-do"
                className="mt-6 inline-flex items-center justify-center rounded-none bg-[#1C2024] px-6 py-3 text-xs font-semibold uppercase tracking-[0.14em] text-[#FFFFFF] transition-colors hover:bg-[#000000]"
              >
                Mở Outfit Studio
              </Link>
            </div>
          ) : (
            <>
              <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
                {outfitsPagination.pageItems.map((outfit) => (
                  <article
                    key={outfit.id}
                    className="flex flex-col justify-between rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-5"
                  >
                    <div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-[11px] font-semibold text-[#111111]">
                          #{outfit.shareCode}
                        </span>
                        <span className="text-[11px] tabular-nums text-[#666660]">
                          {outfit.slots.length} tầng phối
                        </span>
                      </div>
                      <h3
                        className="mt-1.5 truncate text-lg font-bold text-[#111111]"
                        title={outfit.title}
                      >
                        {outfit.title}
                      </h3>
                      <div className="mt-3 flex flex-wrap gap-1.5">
                        {outfit.slots.map((slot, idx) => (
                          <span
                            key={`${outfit.id}-${slot.skuId}-${idx}`}
                            className="rounded-none border border-[#E5E5E3] bg-[#F6F6F5] px-2.5 py-0.5 text-[10px] text-[#111111]"
                          >
                            {slot.slot} ·{' '}
                            {slot.productName || slot.sizeCode || 'TryVibe'}
                          </span>
                        ))}
                      </div>
                      {outfit.giftNote ? (
                        <p className="mt-3 text-xs italic text-[#666660]">
                          “{outfit.giftNote}”
                        </p>
                      ) : null}
                    </div>

                    <div className="mt-5 flex flex-wrap items-center justify-between gap-2 border-t border-[#E5E5E3] pt-3.5">
                      <Link
                        href={`/phoi-do?share=${encodeURIComponent(outfit.shareCode)}`}
                        className="rounded-none bg-[#1C2024] px-4 py-2 text-[11px] font-semibold uppercase tracking-[0.12em] text-[#FFFFFF] transition-colors hover:bg-[#000000]"
                      >
                        Mở trong Studio →
                      </Link>
                      <button
                        type="button"
                        onClick={async () => {
                          const url = `${window.location.origin}/phoi-do?share=${encodeURIComponent(outfit.shareCode)}`;
                          try {
                            await navigator.clipboard.writeText(url);
                            setCopiedOutfitCode(outfit.shareCode);
                          } catch {
                            // ignore clipboard error
                          }
                        }}
                        className="text-xs font-medium text-[#666660] underline decoration-[#E5E5E3] underline-offset-4 hover:text-[#111111]"
                      >
                        {copiedOutfitCode === outfit.shareCode
                          ? 'Đã sao chép'
                          : 'Chép link'}
                      </button>
                    </div>
                  </article>
                ))}
              </div>
              <PaginationBar
                page={outfitsPagination.page}
                totalPages={outfitsPagination.totalPages}
                totalItems={outfitsPagination.totalItems}
                pageSize={outfitsPagination.pageSize}
                pageSizeOptions={[9, 18]}
                itemLabel="bộ phối"
                scrollTargetRef={outfitsSectionRef}
                ariaLabel="Phân trang tủ đồ Outfit"
                testId="account-outfits-pagination"
                onPageChange={outfitsPagination.setPage}
                onPageSizeChange={outfitsPagination.setPageSize}
              />
            </>
          )}
        </section>
      ) : null}

      {/* TAB 4: SẢN PHẨM YÊU THÍCH (WISHLIST + PRICE-DROP ALERT) */}
      {activeTab === 'wishlist' ? (
        <section
          ref={wishlistSectionRef}
          data-testid="account-wishlist-section"
          className="mt-7 scroll-mt-28"
        >
          {wishlistItems.length === 0 ? (
            <div className="rounded-none border border-dashed border-[#E5E5E3] bg-[#FFFFFF] p-12 text-center">
              <p className="text-2xl font-bold text-[#111111]">
                Danh sách Sản phẩm Yêu thích đang trống
              </p>
              <p className="mt-2 text-xs text-[#666660]">
                Nhấn biểu tượng trái tim trên bất kỳ sản phẩm nào để lưu lại và
                nhận thông báo ngay khi có ưu đãi giảm giá.
              </p>
              <Link
                href="/bo-suu-tap"
                className="mt-6 inline-flex items-center justify-center rounded-none bg-[#1C2024] px-6 py-3 text-xs font-semibold uppercase tracking-[0.14em] text-[#FFFFFF] transition-colors hover:bg-[#000000]"
              >
                Khám phá Bộ sưu tập
              </Link>
            </div>
          ) : (
            <>
              <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
                {wishlistPagination.pageItems.map((item) => {
                  const currentPrice =
                    item.currentPriceVnd ?? item.priceAtSaveVnd;
                  const dropped =
                    Boolean(item.priceDropped) ||
                    (item.priceAtSaveVnd > 0 &&
                      currentPrice < item.priceAtSaveVnd);
                  const alertOn = Boolean(
                    priceDropEnabledIds[item.productId] ||
                      item.priceDropAlertEnabled,
                  );
                  const busy = wishlistBusyId === item.productId;
                  const detailHref = item.productSlug
                    ? `/san-pham/${encodeURIComponent(item.productSlug)}`
                    : '/bo-suu-tap';
                  const imageSrc = normalizeMediaUrl(item.imageUrl);

                  return (
                    <article
                      key={item.id}
                      data-testid="account-wishlist-card"
                      className="flex flex-col justify-between overflow-hidden rounded-none border border-[#E5E5E3] bg-[#FFFFFF]"
                    >
                      <div>
                        <Link
                          href={detailHref}
                          className="relative block aspect-[4/5] w-full overflow-hidden bg-[#F6F6F5]"
                        >
                          {imageSrc ? (
                            <img
                              src={imageSrc}
                              alt={item.productName || 'Sản phẩm TryVibe'}
                              className="h-full w-full object-cover transition-transform duration-500 hover:scale-105"
                            />
                          ) : (
                            <div className="flex h-full w-full items-center justify-center text-sm font-semibold text-[#666660]">
                              TryVibe Fashion Store
                            </div>
                          )}
                          {dropped ? (
                            <span className="absolute left-3 top-3 rounded-none bg-[#C81E1E] px-2.5 py-1 text-[10px] font-semibold uppercase tracking-[0.12em] text-[#FFFFFF]">
                              Đang giảm giá
                            </span>
                          ) : null}
                          {item.inStock === false ? (
                            <span className="absolute right-3 top-3 rounded-none bg-[#111111]/90 px-2.5 py-1 text-[10px] font-semibold uppercase tracking-[0.12em] text-[#FFFFFF]">
                              Tạm hết hàng
                            </span>
                          ) : null}
                        </Link>

                        <div className="p-4">
                          <Link
                            href={detailHref}
                            title={item.productName || 'Sản phẩm TryVibe Fashion Store'}
                            className="block truncate text-base font-bold text-[#111111] hover:underline"
                          >
                            {item.productName || 'Sản phẩm TryVibe Fashion Store'}
                          </Link>
                          <div className="mt-1.5 flex flex-wrap items-baseline gap-2 tabular-nums">
                            <span className="font-mono text-base font-bold text-[#111111]">
                              {FORMAT_VND(currentPrice)}
                            </span>
                            {dropped && item.priceAtSaveVnd > currentPrice ? (
                              <span className="font-mono text-xs text-[#666660] line-through">
                                {FORMAT_VND(item.priceAtSaveVnd)}
                              </span>
                            ) : null}
                          </div>
                          <p className="mt-1 text-[11px] tabular-nums text-[#666660]">
                            Lưu ngày{' '}
                            {new Date(item.createdAt).toLocaleDateString('vi-VN')}
                          </p>
                        </div>
                      </div>

                      <div className="space-y-2.5 border-t border-[#E5E5E3] px-4 py-3.5">
                        <button
                          type="button"
                          disabled={busy}
                          data-testid="wishlist-price-drop-btn"
                          onClick={() => void handleTogglePriceDropAlert(item)}
                          className={`flex w-full items-center justify-between rounded-none border px-3.5 py-2 text-xs transition-colors ${
                            alertOn
                              ? 'border-[#15803D]/30 bg-[#F0FDF4] font-semibold text-[#15803D]'
                              : 'border-[#E5E5E3] bg-[#F6F6F5] text-[#111111] hover:border-[#111111]'
                          }`}
                        >
                          <span>
                            {alertOn
                              ? '✓ Đang theo dõi giảm giá'
                              : 'Báo tôi khi giảm giá'}
                          </span>
                          <span className="font-mono text-[10px] uppercase tracking-[0.12em]">
                            {alertOn ? 'Đã bật' : 'Bật'}
                          </span>
                        </button>

                        <div className="flex items-center gap-2">
                          {item.preferredSkuId && item.inStock !== false ? (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleAddWishlistToCart(item)}
                              className="flex-1 rounded-none bg-[#1C2024] px-4 py-2 text-[11px] font-semibold uppercase tracking-[0.12em] text-[#FFFFFF] hover:bg-[#000000] disabled:opacity-50"
                            >
                              Thêm vào giỏ
                            </button>
                          ) : (
                            <Link
                              href={detailHref}
                              className="flex-1 rounded-none bg-[#1C2024] px-4 py-2 text-center text-[11px] font-semibold uppercase tracking-[0.12em] text-[#FFFFFF] hover:bg-[#000000]"
                            >
                              Chọn size →
                            </Link>
                          )}
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              void handleRemoveWishlistItem(item.productId)
                            }
                            className="rounded-none border border-[#C81E1E]/35 px-3.5 py-2 text-[11px] font-semibold uppercase tracking-[0.1em] text-[#C81E1E] hover:bg-[#FEF2F2] disabled:opacity-50"
                          >
                            Xóa
                          </button>
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
              <PaginationBar
                page={wishlistPagination.page}
                totalPages={wishlistPagination.totalPages}
                totalItems={wishlistPagination.totalItems}
                pageSize={wishlistPagination.pageSize}
                pageSizeOptions={[9, 18]}
                itemLabel="sản phẩm yêu thích"
                scrollTargetRef={wishlistSectionRef}
                ariaLabel="Phân trang danh sách yêu thích"
                testId="account-wishlist-pagination"
                onPageChange={wishlistPagination.setPage}
                onPageSizeChange={wishlistPagination.setPageSize}
              />
            </>
          )}
        </section>
      ) : null}

      {/* TAB 5: VÍ ĐIỂM THƯỞNG & 5-TIER VIP MEMBERSHIP */}
      {activeTab === 'loyalty' ? (
        <section
          data-testid="account-loyalty-section"
          className="mt-7 space-y-6"
        >
          <div className="grid gap-6 lg:grid-cols-[1fr_1.35fr]">
            {/* Wallet Balance Card */}
            <div className="rounded-none border border-[#E5E5E3] bg-[#111111] p-6 text-[#FFFFFF]">
              <p className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.16em] text-white/65">
                TryVibe Fashion Store · Ví Điểm thưởng
              </p>
              <div className="mt-4 flex flex-wrap items-baseline justify-between gap-3">
                <div>
                  <p className="text-xs text-white/70">Số dư điểm khả dụng</p>
                  <p
                    data-testid="loyalty-available-points"
                    className="mt-1 font-mono text-4xl font-bold tabular-nums text-[#FFFFFF]"
                  >
                    {availablePoints.toLocaleString('vi-VN')} điểm
                  </p>
                </div>
                <div className="rounded-none border border-white/15 bg-white/5 px-4 py-2.5 text-right">
                  <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-white/65">
                    Quy đổi tiền mặt
                  </p>
                  <p className="mt-0.5 font-mono text-xl font-bold tabular-nums text-[#FFFFFF]">
                    {FORMAT_VND(availableValueVnd)}
                  </p>
                </div>
              </div>

              <div className="mt-5 grid grid-cols-2 gap-3 border-t border-white/15 pt-4 text-xs">
                <div>
                  <p className="text-white/60">Tổng điểm đã tích lũy</p>
                  <p className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-[#FFFFFF]">
                    +{(loyaltyWallet?.lifetimePointsEarned ?? 0).toLocaleString('vi-VN')}{' '}
                    điểm
                  </p>
                </div>
                <div>
                  <p className="text-white/60">Chi tiêu xét hạng 12 tháng</p>
                  <p className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-[#FFFFFF]">
                    {FORMAT_VND(vipSummary.effectiveSpend12mVnd)}
                  </p>
                </div>
              </div>

              <div className="mt-5 rounded-none border border-white/15 bg-white/5 p-4 text-xs leading-relaxed text-white/80">
                <p>
                  • Quy đổi trực tiếp tại bước Thanh toán:{' '}
                  <strong className="text-[#FFFFFF]">
                    1 điểm = {FORMAT_VND(pointValueVnd)}
                  </strong>
                  , tối đa <strong className="text-[#FFFFFF]">20%</strong> giá
                  trị hàng hóa mỗi đơn.
                </p>
                <p className="mt-1.5 text-white/70">
                  • Tổng chi tiêu trọn đời ghi nhận:{' '}
                  <strong className="font-mono tabular-nums text-[#FFFFFF]">
                    {FORMAT_VND(lifetimeSpendVnd)}
                  </strong>
                </p>
                {loyaltyWallet?.birthdayVoucherEligible ? (
                  <p className="mt-2 font-semibold text-[#FFFFFF]">
                    ✓ Đặc quyền Sinh nhật của bạn đang sẵn sàng kích hoạt trong
                    năm nay!
                  </p>
                ) : null}
              </div>
            </div>

            {/* 5-Tier VIP Membership Breakdown */}
            <div
              data-testid="loyalty-vip-5-tier-grid"
              className="rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-6"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.16em] text-[#666660]">
                    YaMe Dual-Axis VIP · 6 Hạng 12 Tháng &amp; Trọn đời −{vipSummary.vipDiscountPct}%
                  </p>
                  <h2 className="mt-1 text-2xl font-bold tracking-[-0.01em] text-[#111111]">
                    Hạng hiện tại: {vipSummary.currentTierDef.label}
                  </h2>
                </div>
                <Link
                  href="/vip"
                  className="rounded-none bg-[#1C2024] px-3 py-1.5 font-mono text-[11px] font-semibold uppercase tracking-[0.1em] text-[#FFFFFF] hover:bg-[#000000]"
                >
                  Ví VIP &amp; Mã vạch →
                </Link>
              </div>

              <div className="mt-4">
                <div className="h-2 w-full overflow-hidden rounded-none bg-[#E5E5E3]">
                  <div
                    className="h-full rounded-none bg-[#111111] transition-all duration-300"
                    style={{ width: `${Math.max(4, vipSummary.progressPct)}%` }}
                  />
                </div>
                <p className="mt-2 text-xs tabular-nums text-[#666660]">
                  {vipSummary.nextTierDef ? (
                    <>
                      Đã tích lũy{' '}
                      <strong className="font-mono text-[#111111]">
                        {FORMAT_VND(vipSummary.effectiveSpend12mVnd)}
                      </strong>{' '}
                      /{' '}
                      <strong className="font-mono text-[#111111]">
                        {FORMAT_VND(vipSummary.nextTierDef.thresholdVnd)}
                      </strong>{' '}
                      — còn{' '}
                      <strong className="font-mono text-[#111111]">
                        {FORMAT_VND(vipSummary.remainingToNextTierVnd)}
                      </strong>{' '}
                      để nâng lên hạng{' '}
                      <strong className="text-[#111111]">
                        {vipSummary.nextTierDef.label}
                      </strong>
                      .
                    </>
                  ) : (
                    'Chúc mừng bạn đang ở hạng cao nhất DIAMOND — Giảm trực tiếp 15% hóa đơn & giao hỏa tốc ưu tiên.'
                  )}
                </p>
              </div>

              {/* 5 Tier Cards */}
              <div className="mt-5 grid gap-2.5 sm:grid-cols-2">
                {VIP_5_TIERS.map((step, idx) => {
                  const unlocked = idx <= vipSummary.currentTierIdx;
                  const isCurrent = idx === vipSummary.currentTierIdx;
                  return (
                    <div
                      key={step.tier}
                      className={`rounded-none border p-3.5 text-xs ${
                        isCurrent
                          ? 'border-[#111111] bg-[#111111] text-[#FFFFFF]'
                          : unlocked
                            ? 'border-[#111111]/35 bg-[#F6F6F5] text-[#111111]'
                            : 'border-[#E5E5E3] bg-[#FFFFFF] text-[#666660]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-sm font-bold">
                          {step.label}
                        </span>
                        <span
                          className={`whitespace-nowrap font-mono text-[10px] font-semibold uppercase tracking-[0.1em] ${
                            isCurrent ? 'text-white/85' : 'text-[#111111]'
                          }`}
                        >
                          {isCurrent
                            ? 'Đang giữ hạng'
                            : step.discountPct > 0
                              ? `Giảm ${step.discountPct}%`
                              : 'Khởi điểm'}
                        </span>
                      </div>
                      <p
                        className={`mt-1 font-mono text-[11px] tabular-nums ${
                          isCurrent ? 'text-white/80' : 'text-[#666660]'
                        }`}
                      >
                        {step.rangeLabel}
                      </p>
                      <p className="mt-1 leading-snug opacity-90">{step.perk}</p>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Ledger Table */}
          <div
            ref={ledgerSectionRef}
            className="scroll-mt-28 rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-6"
          >
            <p className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.16em] text-[#666660]">
              Sổ cái Điểm thưởng
            </p>
            <h3 className="mt-1 text-2xl font-bold tracking-[-0.01em] text-[#111111]">
              Lịch sử tích lũy &amp; quy đổi điểm
            </h3>

            {loyaltyLedger.length === 0 ? (
              <p className="mt-4 rounded-none border border-dashed border-[#E5E5E3] bg-[#F6F6F5] px-5 py-8 text-center text-xs text-[#666660]">
                Chưa phát sinh giao dịch điểm thưởng. Hoàn tất đơn hàng đầu tiên
                hoặc viết đánh giá kèm ảnh thực tế để nhận ngay +50 điểm thưởng!
              </p>
            ) : (
              <>
                <div className="mt-4 overflow-x-auto w-full">
                  <table className="w-full min-w-[620px] text-left text-xs">
                    <thead>
                      <tr className="border-b border-[#E5E5E3] font-mono text-[10px] uppercase tracking-[0.14em] text-[#666660]">
                        <th className="whitespace-nowrap py-2.5 pr-4">
                          Thời gian
                        </th>
                        <th className="whitespace-nowrap py-2.5 pr-4">
                          Loại giao dịch
                        </th>
                        <th className="py-2.5 pr-4">Ghi chú / Đơn hàng</th>
                        <th className="whitespace-nowrap py-2.5 pr-4 text-right">
                          Biến động
                        </th>
                        <th className="whitespace-nowrap py-2.5 text-right">
                          Số dư sau GD
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#E5E5E3]">
                      {ledgerPagination.pageItems.map((entry) => (
                        <tr key={entry.id} className="text-[#111111]">
                          <td className="whitespace-nowrap py-3 pr-4 font-mono text-[11px] tabular-nums text-[#666660]">
                            {new Date(entry.createdAt).toLocaleString('vi-VN')}
                          </td>
                          <td className="whitespace-nowrap py-3 pr-4 font-medium">
                            {LOYALTY_TX_LABELS[entry.txType] ?? entry.txType}
                          </td>
                          <td
                            className="max-w-[260px] truncate py-3 pr-4 text-[#666660]"
                            title={entry.note || entry.orderCode || undefined}
                          >
                            {entry.orderCode ? (
                              <Link
                                href={`/don-hang/${encodeURIComponent(entry.orderCode)}`}
                                className="whitespace-nowrap font-mono tabular-nums text-[#111111] underline underline-offset-2"
                              >
                                #{entry.orderCode}
                              </Link>
                            ) : null}
                            {entry.orderCode && entry.note ? ' · ' : ''}
                            {entry.note || (!entry.orderCode ? '—' : '')}
                          </td>
                          <td
                            className={`whitespace-nowrap py-3 pr-4 text-right font-mono font-semibold tabular-nums ${
                              entry.pointsDelta >= 0
                                ? 'text-[#15803D]'
                                : 'text-[#C81E1E]'
                            }`}
                          >
                            {entry.pointsDelta >= 0
                              ? `+${entry.pointsDelta}`
                              : entry.pointsDelta}
                          </td>
                          <td className="whitespace-nowrap py-3 text-right font-mono tabular-nums text-[#111111]">
                            {entry.balanceAfter.toLocaleString('vi-VN')}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <PaginationBar
                  page={ledgerPagination.page}
                  totalPages={ledgerPagination.totalPages}
                  totalItems={ledgerPagination.totalItems}
                  pageSize={ledgerPagination.pageSize}
                  pageSizeOptions={[10, 20, 50]}
                  itemLabel="giao dịch điểm"
                  scrollTargetRef={ledgerSectionRef}
                  ariaLabel="Phân trang sổ cái điểm thưởng"
                  testId="account-loyalty-ledger-pagination"
                  onPageChange={ledgerPagination.setPage}
                  onPageSizeChange={ledgerPagination.setPageSize}
                />
              </>
            )}
          </div>
        </section>
      ) : null}

      {/* TAB 6: GIỚI THIỆU BẠN BÈ (REFERRAL) */}
      {activeTab === 'referral' ? (
        <section
          data-testid="account-referral-section"
          className="mt-7 space-y-6"
        >
          <div className="rounded-none border border-[#E5E5E3] bg-[#F6F6F5] p-6">
            <p className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.16em] text-[#666660]">
              Chương trình Giới thiệu · TryVibe Referral
            </p>
            <h2 className="mt-1 text-2xl font-bold tracking-[-0.01em] text-[#111111] sm:text-3xl">
              Chia sẻ phong cách — Cùng nhận điểm thưởng TryVibe
            </h2>
            <p className="mt-2 max-w-2xl text-xs leading-relaxed text-[#666660]">
              Gửi đường dẫn cá nhân của bạn cho bạn bè. Khi người được giới
              thiệu hoàn tất đơn hàng đầu tiên tại TryVibe Fashion Store, ví
              Loyalty của bạn sẽ tự động nhận{' '}
              <strong className="font-mono tabular-nums text-[#111111]">
                +{referralInfo?.rewardPerFirstOrderPoints ?? 100} điểm (
                {FORMAT_VND(
                  (referralInfo?.rewardPerFirstOrderPoints ?? 100) *
                    pointValueVnd,
                )}
                )
              </strong>
              .
            </p>

            <div className="mt-6 grid gap-4 md:grid-cols-2">
              <div className="rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-4">
                <p className="font-mono text-[10px] uppercase tracking-[0.16em] text-[#666660]">
                  Mã giới thiệu cá nhân
                </p>
                <div className="mt-2 flex items-center justify-between gap-2">
                  <code
                    data-testid="referral-code-value"
                    className="font-mono text-xl font-bold tracking-[0.12em] text-[#111111]"
                  >
                    {personalReferralCode || 'Đang khởi tạo...'}
                  </code>
                  <button
                    type="button"
                    data-testid="referral-copy-code-btn"
                    disabled={!personalReferralCode}
                    onClick={() =>
                      void handleCopyReferral('code', personalReferralCode)
                    }
                    className="rounded-none bg-[#1C2024] px-4 py-1.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-[#FFFFFF] hover:bg-[#000000] disabled:opacity-40"
                  >
                    {copiedReferral === 'code' ? 'Đã chép mã' : 'Sao chép mã'}
                  </button>
                </div>
              </div>

              <div className="rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-4">
                <p className="font-mono text-[10px] uppercase tracking-[0.16em] text-[#666660]">
                  Liên kết chia sẻ (tự động gắn ?ref=)
                </p>
                <div className="mt-2 flex items-center gap-2">
                  <input
                    type="text"
                    readOnly
                    value={referralShareLink}
                    aria-label="Liên kết giới thiệu cá nhân"
                    className="min-w-0 flex-1 rounded-none border border-[#E5E5E3] bg-[#F6F6F5] px-3 py-1.5 font-mono text-xs text-[#111111]"
                  />
                  <button
                    type="button"
                    data-testid="referral-copy-link-btn"
                    disabled={!referralShareLink}
                    onClick={() =>
                      void handleCopyReferral('link', referralShareLink)
                    }
                    className="shrink-0 rounded-none border border-[#111111] bg-[#FFFFFF] px-4 py-1.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-[#111111] hover:bg-[#111111] hover:text-[#FFFFFF] disabled:opacity-40"
                  >
                    {copiedReferral === 'link' ? 'Đã chép link' : 'Chép link'}
                  </button>
                </div>
              </div>
            </div>

            <div className="mt-6 grid gap-4 sm:grid-cols-3">
              <div className="rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-4">
                <p className="text-[11px] text-[#666660]">
                  Bạn bè đã mua đơn đầu
                </p>
                <p className="mt-1 font-mono text-2xl font-bold tabular-nums text-[#111111]">
                  {referralInfo?.referredCount ?? 0} người
                </p>
              </div>
              <div className="rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-4">
                <p className="text-[11px] text-[#666660]">
                  Tổng điểm thưởng giới thiệu
                </p>
                <p className="mt-1 font-mono text-2xl font-bold tabular-nums text-[#15803D]">
                  +{(referralInfo?.totalReferralPointsEarned ?? 0).toLocaleString('vi-VN')}{' '}
                  điểm
                </p>
              </div>
              <div className="rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-4">
                <p className="text-[11px] text-[#666660]">
                  Giá trị quy đổi tương ứng
                </p>
                <p className="mt-1 font-mono text-2xl font-bold tabular-nums text-[#111111]">
                  {FORMAT_VND(
                    (referralInfo?.totalReferralPointsEarned ?? 0) *
                      pointValueVnd,
                  )}
                </p>
              </div>
            </div>
          </div>

          {referralRewards.length > 0 ? (
            <div
              ref={referralRewardsRef}
              className="scroll-mt-28 rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-6"
            >
              <p className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.16em] text-[#666660]">
                Thưởng gần đây
              </p>
              <ul className="mt-3 divide-y divide-[#E5E5E3] text-xs">
                {referralRewardsPagination.pageItems.map((reward) => (
                  <li
                    key={reward.id}
                    className="flex flex-wrap items-center justify-between gap-2 py-3"
                  >
                    <div className="min-w-0">
                      <p className="font-semibold text-[#111111]">
                        {reward.note || 'Thưởng giới thiệu bạn bè thành công'}
                      </p>
                      <p className="whitespace-nowrap font-mono text-[11px] tabular-nums text-[#666660]">
                        {new Date(reward.createdAt).toLocaleString('vi-VN')}
                      </p>
                    </div>
                    <span className="whitespace-nowrap font-mono font-semibold tabular-nums text-[#15803D]">
                      +{reward.pointsDelta} điểm
                    </span>
                  </li>
                ))}
              </ul>
              <PaginationBar
                page={referralRewardsPagination.page}
                totalPages={referralRewardsPagination.totalPages}
                totalItems={referralRewardsPagination.totalItems}
                pageSize={referralRewardsPagination.pageSize}
                pageSizeOptions={[10, 20, 50]}
                itemLabel="lượt thưởng"
                scrollTargetRef={referralRewardsRef}
                ariaLabel="Phân trang lịch sử thưởng giới thiệu"
                onPageChange={referralRewardsPagination.setPage}
                onPageSizeChange={referralRewardsPagination.setPageSize}
              />
            </div>
          ) : null}
        </section>
      ) : null}

      {/* TAB 7: TÙY CHỌN NHẬN TIN & GIỜ YÊN TĨNH */}
      {activeTab === 'preferences' ? (
        <section
          data-testid="account-preferences-section"
          className="mt-7 rounded-none border border-[#E5E5E3] bg-[#FFFFFF] p-6"
        >
          <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#E5E5E3] pb-5">
            <div>
              <p className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.16em] text-[#666660]">
                Quyền riêng tư &amp; Thông báo
              </p>
              <h2 className="mt-1 text-2xl font-bold tracking-[-0.01em] text-[#111111]">
                Tùy chọn Nhận tin &amp; Giờ yên tĩnh
              </h2>
              <p className="mt-1 max-w-2xl text-xs text-[#666660]">
                Bạn toàn quyền kiểm soát kênh liên hệ, tần suất thông báo ưu đãi
                hàng tuần và khung giờ nghỉ ngơi. Các thông báo giao dịch đơn
                hàng, bảo hành 365 ngày và hóa đơn VAT vẫn luôn được gửi kịp
                thời.
              </p>
            </div>
            <span className="whitespace-nowrap rounded-none border border-[#E5E5E3] bg-[#F6F6F5] px-4 py-1.5 font-mono text-xs font-semibold tabular-nums text-[#111111]">
              Giờ yên tĩnh: {String(prefQuietStart).padStart(2, '0')}:00 –{' '}
              {String(prefQuietEnd).padStart(2, '0')}:00 (GMT+7)
            </span>
          </div>

          <form onSubmit={handleSavePreferences} className="mt-6 space-y-5">
            <div className="grid gap-4 md:grid-cols-2">
              <label className="flex cursor-pointer items-start justify-between gap-4 rounded-none border border-[#E5E5E3] bg-[#F6F6F5] p-4">
                <div>
                  <p className="text-sm font-semibold text-[#111111]">
                    Nhận bản tin &amp; ưu đãi qua Email
                  </p>
                  <p className="mt-1 text-xs text-[#666660]">
                    Nhận lời mời mở bán BST theo mùa, cảnh báo giảm giá Wishlist
                    và mã ưu đãi thành viên VIP qua {user.email}.
                  </p>
                </div>
                <input
                  type="checkbox"
                  checked={prefEmailOptIn}
                  onChange={(e) => setPrefEmailOptIn(e.target.checked)}
                  data-testid="pref-email-optin"
                  className="mt-1 h-5 w-5 shrink-0 accent-[#111111]"
                />
              </label>

              <label className="flex cursor-pointer items-start justify-between gap-4 rounded-none border border-[#E5E5E3] bg-[#F6F6F5] p-4">
                <div>
                  <p className="text-sm font-semibold text-[#111111]">
                    Nhận thông báo ưu đãi qua Zalo ZNS
                  </p>
                  <p className="mt-1 text-xs text-[#666660]">
                    Tin nhắn ngắn gọn từ Zalo OA chính thức của TryVibe khi sản
                    phẩm yêu thích có hàng lại hoặc mở Flash Sale VIP.
                  </p>
                </div>
                <input
                  type="checkbox"
                  checked={prefZnsOptIn}
                  onChange={(e) => setPrefZnsOptIn(e.target.checked)}
                  data-testid="pref-zns-optin"
                  className="mt-1 h-5 w-5 shrink-0 accent-[#111111]"
                />
              </label>
            </div>

            <div className="grid gap-4 sm:grid-cols-3">
              <label className="text-xs">
                <span className="font-medium text-[#666660]">
                  Giới hạn tin quảng bá tối đa / tuần
                </span>
                <select
                  value={prefMaxPerWeek}
                  onChange={(e) => setPrefMaxPerWeek(Number(e.target.value))}
                  data-testid="pref-max-weekly-select"
                  className={FIELD_INPUT_CLASS}
                >
                  <option value={0}>0 tin / tuần (Chỉ nhận tin đơn hàng)</option>
                  <option value={1}>Tối đa 1 tin / tuần</option>
                  <option value={2}>Tối đa 2 tin / tuần (Khuyên dùng)</option>
                  <option value={3}>Tối đa 3 tin / tuần</option>
                  <option value={5}>Tối đa 5 tin / tuần</option>
                  <option value={7}>Tối đa 7 tin / tuần</option>
                </select>
              </label>

              <label className="text-xs">
                <span className="font-medium text-[#666660]">
                  Bắt đầu Giờ yên tĩnh (mặc định 22h)
                </span>
                <select
                  value={prefQuietStart}
                  onChange={(e) => setPrefQuietStart(Number(e.target.value))}
                  data-testid="pref-quiet-start-select"
                  className={FIELD_INPUT_CLASS}
                >
                  {[20, 21, 22, 23].map((h) => (
                    <option key={h} value={h}>
                      {String(h).padStart(2, '0')}:00
                    </option>
                  ))}
                </select>
              </label>

              <label className="text-xs">
                <span className="font-medium text-[#666660]">
                  Kết thúc Giờ yên tĩnh (mặc định 08h)
                </span>
                <select
                  value={prefQuietEnd}
                  onChange={(e) => setPrefQuietEnd(Number(e.target.value))}
                  data-testid="pref-quiet-end-select"
                  className={FIELD_INPUT_CLASS}
                >
                  {[6, 7, 8, 9, 10].map((h) => (
                    <option key={h} value={h}>
                      {String(h).padStart(2, '0')}:00
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="rounded-none border border-[#E5E5E3] bg-[#F6F6F5] px-4 py-3 text-xs text-[#111111]">
              Trong khung{' '}
              <strong className="font-mono tabular-nums">
                Giờ yên tĩnh {String(prefQuietStart).padStart(2, '0')}h–
                {String(prefQuietEnd).padStart(2, '0')}h ({prefTimezone})
              </strong>
              , mọi chiến dịch tiếp thị tự động sẽ được tạm hoãn và chuyển sang
              sáng hôm sau.
            </div>

            {prefsNotice ? (
              <p
                role="status"
                data-testid="pref-save-notice"
                className={`rounded-none border px-4 py-2.5 text-xs ${
                  prefsNotice.kind === 'success'
                    ? 'border-[#15803D]/30 bg-[#F0FDF4] text-[#15803D]'
                    : 'border-[#C81E1E]/30 bg-[#FEF2F2] text-[#C81E1E]'
                }`}
              >
                {prefsNotice.text}
              </p>
            ) : null}

            <button
              type="submit"
              disabled={savingPrefs}
              data-testid="pref-save-btn"
              className="rounded-none bg-[#1C2024] px-7 py-2.5 text-xs font-semibold uppercase tracking-[0.14em] text-[#FFFFFF] transition-colors hover:bg-[#000000] disabled:opacity-50"
            >
              {savingPrefs ? 'Đang lưu cài đặt...' : 'Lưu tùy chọn nhận tin'}
            </button>
          </form>
        </section>
      ) : null}
    </div>
  );
}
