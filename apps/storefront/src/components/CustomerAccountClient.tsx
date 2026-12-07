'use client';

import Link from 'next/link';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  FitPreference,
  LoyaltyTier,
  LoyaltyTxType,
  OrderStatus,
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
  clearStoredSession,
  getStoredSession,
  setStoredSession,
} from '@/lib/api-client';
import { FORMAT_VND } from '@/lib/catalog-data';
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
import { invalidateWishlistCache } from './WishlistButton';

type AccountTab =
  | 'profile'
  | 'orders'
  | 'outfits'
  | 'wishlist'
  | 'loyalty'
  | 'referral'
  | 'preferences';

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

const VIP_TIERS: ReadonlyArray<{
  tier: LoyaltyTier;
  label: string;
  thresholdVnd: number;
  perk: string;
}> = [
  {
    tier: LoyaltyTier.BRONZE,
    label: 'Bronze',
    thresholdVnd: 0,
    perk: 'Tích 1 điểm / 100.000₫ chi tiêu',
  },
  {
    tier: LoyaltyTier.SILVER,
    label: 'Silver',
    thresholdVnd: 5_000_000,
    perk: 'Ưu tiên hạn mức thử đồ AI & quà sinh nhật',
  },
  {
    tier: LoyaltyTier.GOLD,
    label: 'Gold',
    thresholdVnd: 15_000_000,
    perk: 'Chỉnh gấu miễn phí & mở sớm BST theo mùa',
  },
  {
    tier: LoyaltyTier.DIAMOND,
    label: 'Diamond',
    thresholdVnd: 40_000_000,
    perk: 'Private Atelier Stylist & giao hỏa tốc 2H ưu tiên',
  },
];

const LOYALTY_TX_LABELS: Record<LoyaltyTxType, string> = {
  [LoyaltyTxType.EARN_ORDER]: 'Tích điểm đơn hàng',
  [LoyaltyTxType.EARN_REVIEW]: 'Thưởng đánh giá có ảnh',
  [LoyaltyTxType.EARN_REFERRAL]: 'Thưởng giới thiệu bạn bè',
  [LoyaltyTxType.REDEEM_CHECKOUT]: 'Đổi điểm khi thanh toán',
  [LoyaltyTxType.CLAWBACK_RMA]: 'Điều chỉnh điểm hoàn trả (RMA)',
  [LoyaltyTxType.EXPIRE]: 'Điểm hết hạn',
  [LoyaltyTxType.ADMIN_ADJUST]: 'Điều chỉnh từ TryVibe Atelier',
};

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

function getTierIndex(tier: string | undefined | null): number {
  const idx = VIP_TIERS.findIndex((t) => t.tier === tier);
  return idx >= 0 ? idx : 0;
}

export function CustomerAccountClient() {
  const [activeTab, setActiveTab] = useState<AccountTab>('profile');
  const [loading, setLoading] = useState(true);
  const [user, setUser] = useState<UserSummaryDto | null>(null);
  const [quota, setQuota] = useState<TryOnQuotaDto | null>(null);
  const [addresses, setAddresses] = useState<CustomerAddressDto[]>([]);
  const [orders, setOrders] = useState<OrderDTO[]>([]);
  const [savedOutfits, setSavedOutfits] = useState<SavedOutfitDto[]>([]);
  const [copiedOutfitCode, setCopiedOutfitCode] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  // Stage 8 Growth States
  const [wishlistItems, setWishlistItems] = useState<CustomerWishlistItemDto[]>([]);
  const [priceDropEnabledIds, setPriceDropEnabledIds] = useState<Record<string, boolean>>({});
  const [wishlistBusyId, setWishlistBusyId] = useState<string | null>(null);
  const [loyaltyWallet, setLoyaltyWallet] = useState<LoyaltyWalletDto | null>(null);
  const [referralInfo, setReferralInfo] = useState<CustomerReferralResponse | null>(null);
  const [copiedReferral, setCopiedReferral] = useState<'code' | 'link' | null>(null);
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

  // Body Profile form state
  const [heightCm, setHeightCm] = useState('165');
  const [weightKg, setWeightKg] = useState('54');
  const [bustCm, setBustCm] = useState('');
  const [waistCm, setWaistCm] = useState('');
  const [hipCm, setHipCm] = useState('');
  const [shoulderCm, setShoulderCm] = useState('');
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

  const addressesPagination = usePagination(addresses, {
    initialPageSize: 5,
    resetDeps: [activeTab],
  });
  const ordersPagination = usePagination(orders, {
    initialPageSize: 10,
    resetDeps: [activeTab],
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
    const requestedTab = params.get('tab') as AccountTab | null;
    if (requestedTab && VALID_TABS.has(requestedTab)) {
      setActiveTab(requestedTab);
    }
  }, []);

  const loadAccountData = async () => {
    setLoading(true);
    const session = getStoredSession();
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

    if (meRes.ok && meRes.data) {
      setUser(meRes.data);
      const current = getStoredSession();
      if (current) {
        setStoredSession({ ...current, user: meRes.data });
      }
    } else if (session.user) {
      setUser(session.user);
    } else {
      setUser(null);
    }

    if (profileRes.ok && profileRes.data) {
      setHeightCm(String(profileRes.data.heightCm));
      setWeightKg(String(profileRes.data.weightKg));
      setBustCm(profileRes.data.bustCm != null ? String(profileRes.data.bustCm) : '');
      setWaistCm(profileRes.data.waistCm != null ? String(profileRes.data.waistCm) : '');
      setHipCm(profileRes.data.hipCm != null ? String(profileRes.data.hipCm) : '');
      setShoulderCm(
        profileRes.data.shoulderCm != null ? String(profileRes.data.shoulderCm) : '',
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
          bustCm: bustCm ? Number(bustCm) : null,
          waistCm: waistCm ? Number(waistCm) : null,
          hipCm: hipCm ? Number(hipCm) : null,
          shoulderCm: shoulderCm ? Number(shoulderCm) : null,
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
    await apiFetch('/bff/v1/auth/logout', {
      method: 'POST',
      skipAuthRefresh: true,
    });
    clearStoredSession();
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
      setWishlistItems((prev) => prev.filter((item) => item.productId !== productId));
      invalidateWishlistCache();
      setStatusMessage('Đã gỡ thiết kế khỏi danh sách Yêu thích.');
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
        `Đã bật thông báo giảm giá cho "${item.productName || 'thiết kế đã lưu'}" — Atelier sẽ báo qua email ${user.email} khi giá tốt hơn.`,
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
        `Đã thêm "${item.productName || 'thiết kế'}" vào Túi đồ của bạn.`,
      );
    } else {
      setStatusMessage(
        res.error?.message || 'Phiên bản này hiện hết hàng — vui lòng chọn size khác.',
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
      <div className="mx-auto max-w-7xl px-6 py-16 text-sm text-[#7A6A5B]">
        Đang tải thông tin tài khoản...
      </div>
    );
  }

  if (!user) {
    return (
      <div className="mx-auto max-w-xl px-6 py-20 text-center">
        <div className="rounded-3xl border border-[#B08A4A]/30 bg-[#FBF7EF] p-10">
          <p className="atelier-eyebrow text-[#8A672C]">Không gian cá nhân</p>
          <h1 className="font-editorial mt-2 text-4xl font-light text-[#1C1410]">
            Đăng nhập để quản lý Hồ sơ &amp; Đơn hàng
          </h1>
          <p className="mt-3 text-sm text-[#7A6A5B]">
            Cập nhật chiều cao, cân nặng, theo dõi hành trình đơn hàng, tích lũy
            điểm thưởng VIP, lưu danh sách yêu thích và truy cập tủ đồ Outfit của
            riêng bạn.
          </p>
          <div className="mt-7 flex flex-wrap justify-center gap-3">
            <Link
              href="/dang-nhap"
              className="rounded-full bg-[#1C1410] px-7 py-3 text-xs uppercase tracking-[0.18em] text-[#EBCF8F]"
            >
              Đăng nhập
            </Link>
            <Link
              href="/dang-ky"
              className="rounded-full border border-[#8A672C] px-7 py-3 text-xs uppercase tracking-[0.18em] text-[#8A672C]"
            >
              Đăng ký mới
            </Link>
          </div>
          <div className="mt-5">
            <Link
              href="/quen-mat-khau"
              data-testid="account-forgot-password-link"
              className="text-xs font-medium text-[#8A672C] underline underline-offset-4 transition-colors hover:text-[#1C1410]"
            >
              Quên mật khẩu?
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const currentTier =
    loyaltyWallet?.currentTier ?? quota?.loyaltyTier ?? user.loyaltyTier;
  const availablePoints = loyaltyWallet?.availablePoints ?? 0;
  const pointValueVnd = loyaltyWallet?.pointValueVnd ?? 1_000;
  const availableValueVnd =
    loyaltyWallet?.availableValueVnd ?? availablePoints * pointValueVnd;
  const lifetimeSpendVnd = loyaltyWallet?.lifetimeSpendVnd ?? 0;
  const currentTierIdx = getTierIndex(currentTier);
  const nextTierDef =
    currentTierIdx < VIP_TIERS.length - 1 ? VIP_TIERS[currentTierIdx + 1] : null;
  const nextTierThresholdVnd =
    loyaltyWallet?.nextTierThresholdVnd ?? nextTierDef?.thresholdVnd ?? null;
  const remainingToNextTierVnd =
    loyaltyWallet?.remainingToNextTierVnd ??
    (nextTierThresholdVnd != null
      ? Math.max(0, nextTierThresholdVnd - lifetimeSpendVnd)
      : 0);
  const tierProgressPct =
    nextTierThresholdVnd && nextTierThresholdVnd > 0
      ? Math.min(100, Math.round((lifetimeSpendVnd / nextTierThresholdVnd) * 100))
      : 100;

  const personalReferralCode =
    referralInfo?.referralCode ?? loyaltyWallet?.referralCode ?? '';
  const referralShareLink =
    typeof window !== 'undefined' && personalReferralCode
      ? `${window.location.origin}/?ref=${encodeURIComponent(personalReferralCode)}`
      : personalReferralCode
        ? `/?ref=${encodeURIComponent(personalReferralCode)}`
        : '';

  return (
    <div className="mx-auto max-w-7xl px-6 py-12 lg:px-10">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#B08A4A]/25 pb-7">
        <div>
          <p className="atelier-eyebrow text-[#8A672C]">
            Thành viên {currentTier}
          </p>
          <h1 className="font-editorial mt-1 text-5xl font-light text-[#1C1410]">
            Xin chào, {user.fullName}
          </h1>
          <p className="mt-1 text-xs text-[#7A6A5B]">{user.email}</p>
        </div>

        <button
          type="button"
          onClick={handleLogout}
          className="rounded-full border border-[#8A672C] px-5 py-2 text-xs uppercase tracking-[0.16em] text-[#8A672C] hover:bg-[#1C1410] hover:text-[#EBCF8F]"
        >
          Đăng xuất
        </button>
      </div>

      {statusMessage ? (
        <div
          role="status"
          data-testid="account-status-banner"
          className="mt-6 rounded-2xl border border-[#B08A4A]/35 bg-[#F4EBDA] px-5 py-3 text-xs text-[#1C1410]"
        >
          {statusMessage}
        </div>
      ) : null}

      {/* Loyalty VIP Tier, Points Wallet & Daily AI Try-On Quota */}
      <div className="mt-8 grid gap-5 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-3xl border border-[#B08A4A]/25 bg-[#1C1410] p-6 text-[#FBF7EF]">
          <p className="atelier-eyebrow text-[#EBCF8F]">Hạng thành viên VIP</p>
          <p className="font-editorial mt-2 text-4xl text-[#EBCF8F]">
            {currentTier}
          </p>
          <p className="mt-1 text-xs text-[#FBF7EF]/70">
            {remainingToNextTierVnd > 0 && nextTierDef
              ? `Còn ${FORMAT_VND(remainingToNextTierVnd)} để lên hạng ${nextTierDef.label}`
              : 'Hạng cao nhất — Ưu tiên Atelier trọn đời'}
          </p>
        </div>

        <button
          type="button"
          onClick={() => setActiveTab('loyalty')}
          data-testid="account-kpi-loyalty"
          className="rounded-3xl border border-[#B08A4A]/30 bg-[#FBF7EF] p-6 text-left transition-colors hover:border-[#8A672C]"
        >
          <p className="atelier-eyebrow text-[#8A672C]">Ví Điểm thưởng Loyalty</p>
          <p className="font-editorial mt-2 text-4xl text-[#1C1410]">
            {availablePoints.toLocaleString('vi-VN')}{' '}
            <span className="text-lg text-[#8A672C]">điểm</span>
          </p>
          <p className="mt-1 text-xs text-[#7A6A5B]">
            Tương đương {FORMAT_VND(availableValueVnd)} (1 điểm = 1.000₫)
          </p>
        </button>

        <div className="rounded-3xl border border-[#B08A4A]/25 bg-[#FBF7EF] p-6">
          <p className="atelier-eyebrow text-[#8A672C]">Hạn mức Thử đồ AI hôm nay</p>
          <p className="font-editorial mt-2 text-4xl text-[#1C1410]">
            {quota ? `${quota.remainingToday} / ${quota.dailyLimit}` : '—'}
          </p>
          <p className="mt-1 text-xs text-[#7A6A5B]">
            {quota
              ? `Đã dùng ${quota.usedToday} lượt hôm nay`
              : 'Đang đồng bộ hạn mức từ dịch vụ tài khoản'}
          </p>
        </div>

        <div className="rounded-3xl border border-[#B08A4A]/25 bg-[#F4EBDA]/60 p-6">
          <p className="atelier-eyebrow text-[#8A672C]">Thao tác nhanh</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Link
              href="/bo-suu-tap"
              className="rounded-full bg-[#1C1410] px-4 py-2 text-[11px] uppercase tracking-[0.14em] text-[#EBCF8F]"
            >
              Bộ sưu tập
            </Link>
            <Link
              href="/thu-do-ai"
              className="rounded-full border border-[#8A672C] px-4 py-2 text-[11px] uppercase tracking-[0.14em] text-[#8A672C]"
            >
              Phòng thử AI
            </Link>
          </div>
        </div>
      </div>

      {/* Editorial Account Tabs (7 tabs: 3 core + 4 Stage 8 growth tabs) */}
      <div
        className="mt-9 flex flex-wrap gap-2 border-b border-[#B08A4A]/25 pb-4"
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
              className={`rounded-full px-4 py-2.5 text-xs uppercase tracking-[0.14em] transition-colors ${
                active
                  ? 'bg-[#1C1410] font-medium text-[#EBCF8F]'
                  : 'border border-[#B08A4A]/35 bg-white text-[#5C4B41] hover:border-[#8A672C]'
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* TAB 1: PROFILE, BODY MEASUREMENTS & ADDRESS BOOK */}
      {activeTab === 'profile' ? (
        <div className="mt-8 grid gap-8 lg:grid-cols-2">
          {/* Body Profile Form */}
          <section className="rounded-3xl border border-[#B08A4A]/25 bg-white p-6">
            <p className="atelier-eyebrow text-[#8A672C]">
              Hồ sơ số đo (CustomerBodyProfile)
            </p>
            <h2 className="font-editorial mt-1 text-3xl text-[#1C1410]">
              Cập nhật số đo chuẩn xác
            </h2>
            <form onSubmit={handleSaveProfile} className="mt-5 space-y-4">
              <div className="grid grid-cols-2 gap-3">
                <label className="text-xs">
                  <span className="text-[#5C4B41]">Chiều cao (cm)</span>
                  <input
                    type="number"
                    required
                    min={120}
                    max={230}
                    value={heightCm}
                    onChange={(e) => setHeightCm(e.target.value)}
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 px-3 py-2 font-mono text-sm"
                  />
                </label>
                <label className="text-xs">
                  <span className="text-[#5C4B41]">Cân nặng (kg)</span>
                  <input
                    type="number"
                    required
                    min={25}
                    max={200}
                    value={weightKg}
                    onChange={(e) => setWeightKg(e.target.value)}
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 px-3 py-2 font-mono text-sm"
                  />
                </label>
                <label className="text-xs">
                  <span className="text-[#5C4B41]">Ngực (cm)</span>
                  <input
                    type="number"
                    value={bustCm}
                    onChange={(e) => setBustCm(e.target.value)}
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 px-3 py-2 font-mono text-sm"
                  />
                </label>
                <label className="text-xs">
                  <span className="text-[#5C4B41]">Eo (cm)</span>
                  <input
                    type="number"
                    value={waistCm}
                    onChange={(e) => setWaistCm(e.target.value)}
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 px-3 py-2 font-mono text-sm"
                  />
                </label>
                <label className="text-xs">
                  <span className="text-[#5C4B41]">Mông (cm)</span>
                  <input
                    type="number"
                    value={hipCm}
                    onChange={(e) => setHipCm(e.target.value)}
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 px-3 py-2 font-mono text-sm"
                  />
                </label>
                <label className="text-xs">
                  <span className="text-[#5C4B41]">Vai (cm)</span>
                  <input
                    type="number"
                    value={shoulderCm}
                    onChange={(e) => setShoulderCm(e.target.value)}
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 px-3 py-2 font-mono text-sm"
                  />
                </label>
              </div>

              <label className="block text-xs">
                <span className="text-[#5C4B41]">Phong cách mặc ưu tiên</span>
                <select
                  value={fitPreference}
                  onChange={(e) =>
                    setFitPreference(e.target.value as FitPreference)
                  }
                  className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 text-sm"
                >
                  <option value={FitPreference.SLIM}>Ôm vừa (SLIM)</option>
                  <option value={FitPreference.REGULAR}>Tiêu chuẩn (REGULAR)</option>
                  <option value={FitPreference.RELAXED}>Thoải mái (RELAXED)</option>
                </select>
              </label>

              <button
                type="submit"
                disabled={savingProfile}
                className="rounded-full bg-[#1C1410] px-6 py-2.5 text-xs uppercase tracking-[0.18em] text-[#EBCF8F]"
              >
                {savingProfile ? 'Đang lưu...' : 'Lưu hồ sơ số đo'}
              </button>
            </form>
          </section>

          {/* Address Book CRUD */}
          <section
            ref={addressesSectionRef}
            className="scroll-mt-28 rounded-3xl border border-[#B08A4A]/25 bg-white p-6"
          >
            <p className="atelier-eyebrow text-[#8A672C]">
              Sổ địa chỉ giao nhận (CustomerAddress)
            </p>
            <h2 className="font-editorial mt-1 text-3xl text-[#1C1410]">
              Địa chỉ đã lưu ({addresses.length})
            </h2>

            <div className="mt-4 space-y-3">
              {addressesPagination.pageItems.map((addr) => (
                <div
                  key={addr.id}
                  className="flex flex-wrap items-start justify-between gap-3 rounded-2xl border border-[#B08A4A]/25 bg-[#FBF7EF] p-4 text-xs"
                >
                  <div>
                    <p className="font-medium text-[#1C1410]">
                      {addr.recipientName} · {addr.phone}
                      {addr.isDefault ? (
                        <span className="ml-2 rounded-full bg-[#1C1410] px-2.5 py-0.5 text-[10px] text-[#EBCF8F]">
                          Mặc định
                        </span>
                      ) : null}
                    </p>
                    <p className="mt-1 text-[#7A6A5B]">
                      {addr.streetLine}, {addr.wardName}, {addr.districtName},{' '}
                      {addr.provinceName}
                    </p>
                  </div>
                  <div className="flex gap-2">
                    {!addr.isDefault ? (
                      <button
                        type="button"
                        onClick={() => handleSetDefaultAddress(addr.id)}
                        className="text-[#8A672C] underline underline-offset-2"
                      >
                        Đặt mặc định
                      </button>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => handleDeleteAddress(addr.id)}
                      className="text-[#8B2E2E] underline underline-offset-2"
                    >
                      Xóa
                    </button>
                  </div>
                </div>
              ))}
            </div>

            <PaginationBar
              page={addressesPagination.page}
              totalPages={addressesPagination.totalPages}
              totalItems={addressesPagination.totalItems}
              pageSize={addressesPagination.pageSize}
              pageSizeOptions={[5, 10]}
              itemLabel="địa chỉ"
              compact
              scrollTargetRef={addressesSectionRef}
              ariaLabel="Phân trang sổ địa chỉ"
              onPageChange={addressesPagination.setPage}
              onPageSizeChange={addressesPagination.setPageSize}
            />

            <form
              onSubmit={handleAddAddress}
              className="mt-6 space-y-3 border-t border-[#B08A4A]/20 pt-5"
            >
              <p className="text-xs font-medium uppercase tracking-[0.16em] text-[#8A672C]">
                Thêm địa chỉ mới
              </p>
              <div className="grid gap-2.5 sm:grid-cols-2">
                <input
                  type="text"
                  required
                  placeholder="Tên người nhận"
                  value={recipientName}
                  onChange={(e) => setRecipientName(e.target.value)}
                  className="rounded-xl border border-[#B08A4A]/35 px-3 py-2 text-xs"
                />
                <input
                  type="tel"
                  required
                  placeholder="Số điện thoại"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  className="rounded-xl border border-[#B08A4A]/35 px-3 py-2 text-xs"
                />
                <label className="text-[11px] text-[#5C4B41]">
                  <span>Tỉnh / Thành phố</span>
                  <select
                    required
                    value={division.provinceCode}
                    onChange={(e) => setDivision(selectProvinceCascade(e.target.value))}
                    data-testid="account-province-select"
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 text-xs text-[#1C1410]"
                  >
                    {VN_PROVINCES.map((p) => (
                      <option key={p.code} value={p.code}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="text-[11px] text-[#5C4B41]">
                  <span>Quận / Huyện</span>
                  <select
                    required
                    value={division.districtCode}
                    onChange={(e) =>
                      setDivision(
                        selectDistrictCascade(division.provinceCode, e.target.value),
                      )
                    }
                    data-testid="account-district-select"
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 text-xs text-[#1C1410]"
                  >
                    {availableDistricts.map((d) => (
                      <option key={d.code} value={d.code}>
                        {d.name}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="text-[11px] text-[#5C4B41]">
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
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 text-xs text-[#1C1410]"
                  >
                    {availableWards.map((w) => (
                      <option key={w.code} value={w.code}>
                        {w.name}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="text-[11px] text-[#5C4B41]">
                  <span>Số nhà, tên đường</span>
                  <input
                    type="text"
                    required
                    placeholder="Số nhà, tên đường"
                    value={streetLine}
                    onChange={(e) => setStreetLine(e.target.value)}
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 px-3 py-2 text-xs text-[#1C1410]"
                  />
                </label>
              </div>

              <label className="flex items-center gap-2 text-xs text-[#5C4B41]">
                <input
                  type="checkbox"
                  checked={isDefault}
                  onChange={(e) => setIsDefault(e.target.checked)}
                  className="accent-[#B08A4A]"
                />
                Đặt làm địa chỉ giao hàng mặc định
              </label>

              <button
                type="submit"
                className="rounded-full border border-[#1C1410] px-5 py-2 text-xs uppercase tracking-[0.16em] text-[#1C1410] hover:bg-[#1C1410] hover:text-[#EBCF8F]"
              >
                Thêm địa chỉ
              </button>
            </form>
          </section>

          {/* Change Password Security Section */}
          <section
            data-testid="change-password-section"
            className="rounded-3xl border border-[#B08A4A]/25 bg-white p-6 lg:col-span-2"
          >
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div>
                <p className="atelier-eyebrow text-[#8A672C]">Bảo mật tài khoản</p>
                <h2 className="font-editorial mt-1 text-3xl text-[#1C1410]">
                  Đổi mật khẩu
                </h2>
                <p className="mt-1 text-xs text-[#7A6A5B]">
                  Cập nhật mật khẩu định kỳ để bảo vệ hồ sơ số đo, sổ địa chỉ và lịch sử đơn hàng của bạn.
                </p>
              </div>
              <Link
                href="/quen-mat-khau"
                className="text-xs font-medium text-[#8A672C] underline underline-offset-4 hover:text-[#1C1410]"
              >
                Quên mật khẩu hiện tại? Khôi phục qua email
              </Link>
            </div>

            <form
              onSubmit={handleChangePassword}
              className="mt-5 grid gap-4 md:grid-cols-3"
            >
              <label className="text-xs">
                <span className="text-[#5C4B41]">Mật khẩu hiện tại *</span>
                <input
                  type="password"
                  required
                  autoComplete="current-password"
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  placeholder="••••••••"
                  data-testid="change-password-current-input"
                  className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF]/50 px-3.5 py-2.5 text-sm text-[#1C1410] outline-none focus:border-[#8A672C]"
                />
              </label>

              <label className="text-xs">
                <span className="text-[#5C4B41]">Mật khẩu mới (tối thiểu 8 ký tự) *</span>
                <input
                  type="password"
                  required
                  minLength={8}
                  autoComplete="new-password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder="••••••••"
                  data-testid="change-password-new-input"
                  className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF]/50 px-3.5 py-2.5 text-sm text-[#1C1410] outline-none focus:border-[#8A672C]"
                />
              </label>

              <label className="text-xs">
                <span className="text-[#5C4B41]">Xác nhận mật khẩu mới *</span>
                <input
                  type="password"
                  required
                  minLength={8}
                  autoComplete="new-password"
                  value={confirmNewPassword}
                  onChange={(e) => setConfirmNewPassword(e.target.value)}
                  placeholder="••••••••"
                  data-testid="change-password-confirm-input"
                  className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF]/50 px-3.5 py-2.5 text-sm text-[#1C1410] outline-none focus:border-[#8A672C]"
                />
              </label>

              <div className="space-y-3 md:col-span-3">
                {passwordSuccess ? (
                  <p
                    role="status"
                    data-testid="change-password-success"
                    className="rounded-xl border border-emerald-300 bg-emerald-50 px-4 py-2.5 text-xs text-emerald-950"
                  >
                    {passwordSuccess}
                  </p>
                ) : null}

                {passwordError ? (
                  <p
                    role="alert"
                    data-testid="change-password-error"
                    className="rounded-xl border border-[#8B2E2E]/35 bg-[#FFF5F4] px-4 py-2.5 text-xs text-[#8B2E2E]"
                  >
                    {passwordError}
                  </p>
                ) : null}

                <button
                  type="submit"
                  disabled={changingPassword}
                  data-testid="change-password-submit-btn"
                  className="rounded-full bg-[#1C1410] px-6 py-2.5 text-xs uppercase tracking-[0.18em] text-[#EBCF8F] transition-opacity hover:opacity-90 disabled:opacity-50"
                >
                  {changingPassword ? 'Đang cập nhật mật khẩu...' : 'Cập nhật mật khẩu'}
                </button>
              </div>
            </form>
          </section>
        </div>
      ) : null}

      {/* TAB 2: ĐƠN HÀNG, ĐỔI SIZE & MUA LẠI 1 CHẠM */}
      {activeTab === 'orders' ? (
        <section ref={ordersSectionRef} className="mt-8 scroll-mt-28 space-y-4">
          {orders.length === 0 ? (
            <div className="rounded-3xl border border-dashed border-[#B08A4A]/40 bg-white/75 p-12 text-center">
              <p className="font-editorial text-3xl text-[#1C1410]">
                Bạn chưa có đơn hàng nào tại TryVibe
              </p>
              <p className="mt-2 text-xs text-[#7A6A5B]">
                Khám phá bộ sưu tập mới nhất và nhận ưu đãi Combo khi phối trọn bộ.
              </p>
              <Link href="/bo-suu-tap" className="btn btn--gold mt-6 !py-3">
                Khám phá Bộ sưu tập
              </Link>
            </div>
          ) : (
            <>
              <div className="space-y-4">
                {ordersPagination.pageItems.map((order) => (
                  <article
                    key={order.id}
                    className="flex flex-wrap items-center justify-between gap-4 rounded-3xl border border-[#B08A4A]/28 bg-white p-5 shadow-sm"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <Link
                          href={`/don-hang/${encodeURIComponent(order.orderCode)}`}
                          className="whitespace-nowrap font-mono text-sm font-semibold tabular-nums text-[#1C1410] hover:text-[#8A672C]"
                        >
                          #{order.orderCode}
                        </Link>
                        <span className="whitespace-nowrap rounded-full bg-[#1C1410] px-3 py-0.5 text-[10px] uppercase tracking-[0.14em] text-[#EBCF8F]">
                          {ORDER_STATUS_BADGE[order.status] ?? order.status}
                        </span>
                        {order.shipment?.packPhotoUrl ? (
                          <span className="whitespace-nowrap rounded-full border border-[#B08A4A]/45 bg-[#F4EBDA] px-2.5 py-0.5 text-[10px] text-[#8A672C]">
                            Có ảnh hộp quà
                          </span>
                        ) : null}
                      </div>
                      <p className="text-xs tabular-nums text-[#6B5B4C]">
                        <span className="whitespace-nowrap">
                          {new Date(order.createdAt).toLocaleString('vi-VN')}
                        </span>{' '}
                        · {order.items.length} thiết kế · {order.paymentMethod} ·{' '}
                        {order.shippingMethod}
                      </p>
                      <p className="font-editorial text-lg text-[#2B2019]">
                        {order.items
                          .slice(0, 2)
                          .map((i) => `${i.productName} (${i.sizeCode})`)
                          .join(' · ')}
                        {order.items.length > 2 ? ` +${order.items.length - 2} mẫu khác` : ''}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-3">
                      <div className="mr-1 text-right tabular-nums">
                        <p className="text-[10px] uppercase tracking-[0.18em] text-[#7A6A5B]">
                          Tổng đơn
                        </p>
                        <p className="font-editorial whitespace-nowrap text-2xl text-[#1C1410]">
                          {FORMAT_VND(order.totalAmountVnd)}
                        </p>
                      </div>
                      <button
                        type="button"
                        data-testid="account-order-reorder-btn"
                        disabled={reorderingCode === order.orderCode}
                        onClick={() => void handleOneClickReorder(order)}
                        className="whitespace-nowrap rounded-full border border-[#B08A4A] bg-[#FBF7EF] px-4 py-2 text-xs uppercase tracking-[0.12em] text-[#5C431C] transition-colors hover:bg-[#1C1410] hover:text-[#EBCF8F] disabled:opacity-50"
                      >
                        {reorderingCode === order.orderCode
                          ? 'Đang thêm...'
                          : '↻ Mua lại'}
                      </button>
                      <Link
                        href={`/don-hang/${encodeURIComponent(order.orderCode)}`}
                        className="whitespace-nowrap rounded-full border border-[#1C1410] px-4 py-2 text-xs uppercase tracking-[0.14em] text-[#1C1410] transition-colors hover:bg-[#1C1410] hover:text-[#EBCF8F]"
                      >
                        {order.status === OrderStatus.DELIVERED
                          ? 'Đổi size / Đánh giá →'
                          : 'Theo dõi đơn →'}
                      </Link>
                    </div>
                  </article>
                ))}
              </div>

              <PaginationBar
                page={ordersPagination.page}
                totalPages={ordersPagination.totalPages}
                totalItems={ordersPagination.totalItems}
                pageSize={ordersPagination.pageSize}
                pageSizeOptions={[10, 20]}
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
        <section ref={outfitsSectionRef} className="mt-8 scroll-mt-28">
          {savedOutfits.length === 0 ? (
            <div className="rounded-3xl border border-dashed border-[#B08A4A]/40 bg-white/75 p-12 text-center">
              <p className="font-editorial text-3xl text-[#1C1410]">
                Chưa có bộ phối nào trong Tủ đồ Outfit
              </p>
              <p className="mt-2 text-xs text-[#7A6A5B]">
                Tạo bộ phối 7 tầng tại Outfit Studio và nhấn “Lưu &amp; Chia sẻ Set đồ”
                để lưu vào không gian riêng của bạn.
              </p>
              <Link href="/phoi-do" className="btn btn--gold mt-6 !py-3">
                Mở Outfit Studio
              </Link>
            </div>
          ) : (
            <>
              <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
                {outfitsPagination.pageItems.map((outfit) => (
                <article
                  key={outfit.id}
                  className="flex flex-col justify-between rounded-3xl border border-[#B08A4A]/30 bg-white p-5 shadow-sm"
                >
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-[11px] text-[#8A672C]">
                        #{outfit.shareCode}
                      </span>
                      <span className="text-[11px] text-[#7A6A5B]">
                        {outfit.slots.length} tầng phối
                      </span>
                    </div>
                    <h3 className="mt-1.5 font-editorial text-2xl leading-snug text-[#1C1410]">
                      {outfit.title}
                    </h3>
                    <div className="mt-3 flex flex-wrap gap-1.5">
                      {outfit.slots.map((slot, idx) => (
                        <span
                          key={`${outfit.id}-${slot.skuId}-${idx}`}
                          className="rounded-full border border-[#B08A4A]/35 bg-[#FBF7EF] px-2.5 py-0.5 text-[10px] text-[#5C431C]"
                        >
                          {slot.slot} · {slot.productName || slot.sizeCode || 'Atelier'}
                        </span>
                      ))}
                    </div>
                    {outfit.giftNote ? (
                      <p className="mt-3 font-script text-lg text-[#5C4B41]">
                        “{outfit.giftNote}”
                      </p>
                    ) : null}
                  </div>

                  <div className="mt-5 flex flex-wrap items-center justify-between gap-2 border-t border-[#B08A4A]/20 pt-3.5">
                    <Link
                      href={`/phoi-do?share=${encodeURIComponent(outfit.shareCode)}`}
                      className="rounded-full bg-[#1C1410] px-4 py-2 text-[11px] uppercase tracking-[0.14em] text-[#EBCF8F]"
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
                      className="text-xs text-[#8A672C] underline underline-offset-2"
                    >
                      {copiedOutfitCode === outfit.shareCode ? 'Đã sao chép' : 'Chép link'}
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
          className="mt-8 scroll-mt-28"
        >
          {wishlistItems.length === 0 ? (
            <div className="rounded-3xl border border-dashed border-[#B08A4A]/40 bg-white/75 p-12 text-center">
              <p className="font-editorial text-3xl text-[#1C1410]">
                Danh sách Sản phẩm Yêu thích đang trống
              </p>
              <p className="mt-2 text-xs text-[#7A6A5B]">
                Nhấn biểu tượng trái tim trên bất kỳ thiết kế nào để lưu lại và nhận
                thông báo ngay khi có ưu đãi giảm giá.
              </p>
              <Link href="/bo-suu-tap" className="btn btn--gold mt-6 !py-3">
                Khám phá Bộ sưu tập
              </Link>
            </div>
          ) : (
            <>
            <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
              {wishlistPagination.pageItems.map((item) => {
                const currentPrice = item.currentPriceVnd ?? item.priceAtSaveVnd;
                const dropped =
                  Boolean(item.priceDropped) ||
                  (item.priceAtSaveVnd > 0 && currentPrice < item.priceAtSaveVnd);
                const alertOn = Boolean(
                  priceDropEnabledIds[item.productId] || item.priceDropAlertEnabled,
                );
                const busy = wishlistBusyId === item.productId;
                const detailHref = item.productSlug
                  ? `/san-pham/${encodeURIComponent(item.productSlug)}`
                  : '/bo-suu-tap';

                return (
                  <article
                    key={item.id}
                    data-testid="account-wishlist-card"
                    className="flex flex-col justify-between overflow-hidden rounded-3xl border border-[#B08A4A]/30 bg-white shadow-sm"
                  >
                    <div>
                      <Link
                        href={detailHref}
                        className="relative block aspect-[4/5] w-full overflow-hidden bg-[#FBF7EF]"
                      >
                        {item.imageUrl ? (
                          <img
                            src={item.imageUrl}
                            alt={item.productName || 'Thiết kế TryVibe'}
                            className="h-full w-full object-cover transition-transform duration-500 hover:scale-105"
                          />
                        ) : (
                          <div className="flex h-full w-full items-center justify-center font-editorial text-2xl text-[#8A672C]">
                            TryVibe Atelier
                          </div>
                        )}
                        {dropped ? (
                          <span className="absolute left-3 top-3 rounded-full bg-[#8B2635] px-3 py-1 text-[10px] font-medium uppercase tracking-[0.14em] text-[#FBF7EF]">
                            Đang giảm giá
                          </span>
                        ) : null}
                        {item.inStock === false ? (
                          <span className="absolute right-3 top-3 rounded-full bg-[#1C1410]/85 px-3 py-1 text-[10px] uppercase tracking-[0.14em] text-[#EBCF8F]">
                            Tạm hết hàng
                          </span>
                        ) : null}
                      </Link>

                      <div className="p-5">
                        <Link
                          href={detailHref}
                          className="font-editorial text-2xl leading-snug text-[#1C1410] hover:text-[#8A672C]"
                        >
                          {item.productName || 'Thiết kế TryVibe Atelier'}
                        </Link>
                        <div className="mt-2 flex flex-wrap items-baseline gap-2">
                          <span className="font-editorial text-xl font-medium text-[#8A672C]">
                            {FORMAT_VND(currentPrice)}
                          </span>
                          {dropped && item.priceAtSaveVnd > currentPrice ? (
                            <span className="text-xs text-[#7A6A5B] line-through">
                              {FORMAT_VND(item.priceAtSaveVnd)}
                            </span>
                          ) : null}
                        </div>
                        <p className="mt-1 text-[11px] text-[#7A6A5B]">
                          Lưu ngày {new Date(item.createdAt).toLocaleDateString('vi-VN')}
                        </p>
                      </div>
                    </div>

                    <div className="space-y-2.5 border-t border-[#B08A4A]/20 px-5 py-4">
                      <button
                        type="button"
                        disabled={busy}
                        data-testid="wishlist-price-drop-btn"
                        onClick={() => void handleTogglePriceDropAlert(item)}
                        className={`flex w-full items-center justify-between rounded-xl border px-3.5 py-2 text-xs transition-colors ${
                          alertOn
                            ? 'border-emerald-300 bg-emerald-50 font-medium text-emerald-900'
                            : 'border-[#B08A4A]/35 bg-[#FBF7EF] text-[#5C431C] hover:border-[#8A672C]'
                        }`}
                      >
                        <span>
                          {alertOn ? '✓ Đang theo dõi giảm giá' : '🔔 Báo tôi khi giảm giá'}
                        </span>
                        <span className="text-[10px] uppercase tracking-[0.14em]">
                          {alertOn ? 'Đã bật' : 'Bật'}
                        </span>
                      </button>

                      <div className="flex items-center gap-2">
                        {item.preferredSkuId && item.inStock !== false ? (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleAddWishlistToCart(item)}
                            className="flex-1 rounded-full bg-[#1C1410] px-4 py-2 text-[11px] uppercase tracking-[0.14em] text-[#EBCF8F] hover:opacity-90 disabled:opacity-50"
                          >
                            Thêm vào giỏ
                          </button>
                        ) : (
                          <Link
                            href={detailHref}
                            className="flex-1 rounded-full bg-[#1C1410] px-4 py-2 text-center text-[11px] uppercase tracking-[0.14em] text-[#EBCF8F]"
                          >
                            Chọn size →
                          </Link>
                        )}
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleRemoveWishlistItem(item.productId)}
                          className="rounded-full border border-[#8B2E2E]/40 px-3.5 py-2 text-[11px] uppercase tracking-[0.12em] text-[#8B2E2E] hover:bg-[#FFF5F4] disabled:opacity-50"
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
              itemLabel="thiết kế yêu thích"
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

      {/* TAB 5: VÍ ĐIỂM THƯỞNG & TIẾN TRÌNH HẠNG VIP */}
      {activeTab === 'loyalty' ? (
        <section data-testid="account-loyalty-section" className="mt-8 space-y-6">
          <div className="grid gap-6 lg:grid-cols-[1.05fr_1.25fr]">
            {/* Wallet Balance Card */}
            <div className="rounded-3xl border border-[#B08A4A]/40 bg-[#1C1410] p-7 text-[#FBF7EF] shadow-lg">
              <p className="atelier-eyebrow text-[#EBCF8F]">
                TryVibe Privé · Ví Điểm thưởng
              </p>
              <div className="mt-4 flex flex-wrap items-baseline justify-between gap-3">
                <div>
                  <p className="text-xs text-[#FBF7EF]/70">Số dư điểm khả dụng</p>
                  <p
                    data-testid="loyalty-available-points"
                    className="font-editorial mt-1 text-5xl text-[#EBCF8F]"
                  >
                    {availablePoints.toLocaleString('vi-VN')} điểm
                  </p>
                </div>
                <div className="rounded-2xl border border-[#B08A4A]/40 bg-white/5 px-4 py-2.5 text-right">
                  <p className="text-[10px] uppercase tracking-[0.16em] text-[#EBCF8F]/80">
                    Quy đổi tiền mặt
                  </p>
                  <p className="font-editorial text-2xl text-[#FBF7EF]">
                    {FORMAT_VND(availableValueVnd)}
                  </p>
                </div>
              </div>

              <div className="mt-5 grid grid-cols-2 gap-3 border-t border-[#B08A4A]/25 pt-4 text-xs">
                <div>
                  <p className="text-[#FBF7EF]/60">Tổng điểm đã tích lũy</p>
                  <p className="mt-0.5 font-mono text-sm text-[#EBCF8F]">
                    +{(loyaltyWallet?.lifetimePointsEarned ?? 0).toLocaleString('vi-VN')} điểm
                  </p>
                </div>
                <div>
                  <p className="text-[#FBF7EF]/60">Tổng chi tiêu xét hạng</p>
                  <p className="mt-0.5 font-mono text-sm text-[#FBF7EF]">
                    {FORMAT_VND(lifetimeSpendVnd)}
                  </p>
                </div>
              </div>

              <div className="mt-5 rounded-2xl border border-[#B08A4A]/30 bg-[#2B2019] p-4 text-xs leading-relaxed text-[#FBF7EF]/85">
                <p>
                  • Quy đổi trực tiếp tại bước Thanh toán:{' '}
                  <strong className="text-[#EBCF8F]">
                    1 điểm = {FORMAT_VND(pointValueVnd)}
                  </strong>
                  , tối đa <strong className="text-[#EBCF8F]">20%</strong> giá trị hàng hóa mỗi đơn.
                </p>
                {loyaltyWallet?.birthdayVoucherEligible ? (
                  <p className="mt-2 text-[#EBCF8F]">
                    ✦ Đặc quyền Sinh nhật của bạn đang sẵn sàng kích hoạt trong năm nay!
                  </p>
                ) : null}
              </div>
            </div>

            {/* VIP Tier Progress Stepper */}
            <div className="rounded-3xl border border-[#B08A4A]/30 bg-white p-7 shadow-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="atelier-eyebrow text-[#8A672C]">
                    Tiến trình Hạng Thành viên VIP
                  </p>
                  <h2 className="font-editorial mt-1 text-3xl text-[#1C1410]">
                    Hạng hiện tại: {currentTier}
                  </h2>
                </div>
                <span className="rounded-full bg-[#F4EBDA] px-3.5 py-1 text-xs font-medium text-[#8A672C]">
                  {tierProgressPct}% chặng tiếp theo
                </span>
              </div>

              {/* Progress Bar */}
              <div className="mt-5">
                <div className="h-2.5 w-full overflow-hidden rounded-full bg-[#F4EBDA]">
                  <div
                    className="h-full rounded-full bg-gradient-to-r from-[#B08A4A] to-[#1C1410] transition-all duration-500"
                    style={{ width: `${Math.max(4, tierProgressPct)}%` }}
                  />
                </div>
                <p className="mt-2 text-xs text-[#6B5B4C]">
                  {nextTierDef && nextTierThresholdVnd != null ? (
                    <>
                      Đã tích lũy <strong>{FORMAT_VND(lifetimeSpendVnd)}</strong> /{' '}
                      <strong>{FORMAT_VND(nextTierThresholdVnd)}</strong> — còn{' '}
                      <strong className="text-[#8A672C]">
                        {FORMAT_VND(remainingToNextTierVnd)}
                      </strong>{' '}
                      để nâng lên hạng <strong>{nextTierDef.label}</strong>.
                    </>
                  ) : (
                    'Chúc mừng bạn đang ở hạng thành viên cao nhất DIAMOND của TryVibe Atelier.'
                  )}
                </p>
              </div>

              {/* 4 Tier Cards */}
              <div className="mt-5 grid gap-3 sm:grid-cols-2">
                {VIP_TIERS.map((step, idx) => {
                  const unlocked = idx <= currentTierIdx;
                  const isCurrent = idx === currentTierIdx;
                  return (
                    <div
                      key={step.tier}
                      className={`rounded-2xl border p-3.5 text-xs ${
                        isCurrent
                          ? 'border-[#1C1410] bg-[#1C1410] text-[#FBF7EF]'
                          : unlocked
                            ? 'border-[#B08A4A]/45 bg-[#FBF7EF] text-[#1C1410]'
                            : 'border-[#B08A4A]/20 bg-white text-[#7A6A5B]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-editorial text-lg font-medium">
                          {step.label}
                        </span>
                        <span
                          className={`text-[10px] uppercase tracking-[0.14em] ${
                            isCurrent ? 'text-[#EBCF8F]' : 'text-[#8A672C]'
                          }`}
                        >
                          {isCurrent
                            ? 'Đang giữ hạng'
                            : step.thresholdVnd === 0
                              ? 'Khởi điểm'
                              : `Từ ${FORMAT_VND(step.thresholdVnd)}`}
                        </span>
                      </div>
                      <p className="mt-1 opacity-80">{step.perk}</p>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Ledger Table */}
          <div
            ref={ledgerSectionRef}
            className="scroll-mt-28 rounded-3xl border border-[#B08A4A]/28 bg-white p-6 shadow-sm"
          >
            <p className="atelier-eyebrow text-[#8A672C]">Sổ cái Điểm thưởng</p>
            <h3 className="font-editorial mt-1 text-3xl text-[#1C1410]">
              Lịch sử tích lũy &amp; quy đổi điểm
            </h3>

            {loyaltyLedger.length === 0 ? (
              <p className="mt-4 rounded-2xl border border-dashed border-[#B08A4A]/35 bg-[#FBF7EF]/60 px-5 py-8 text-center text-xs text-[#7A6A5B]">
                Chưa phát sinh giao dịch điểm thưởng. Hoàn tất đơn hàng đầu tiên hoặc
                viết đánh giá kèm ảnh thực tế để nhận ngay +50 điểm thưởng!
              </p>
            ) : (
              <>
                <div className="mt-4 w-full overflow-x-auto">
                  <table className="w-full min-w-[600px] text-left text-xs">
                    <thead>
                      <tr className="border-b border-[#B08A4A]/25 text-[10px] uppercase tracking-[0.16em] text-[#8A672C]">
                        <th className="whitespace-nowrap py-2.5 pr-4">Thời gian</th>
                        <th className="whitespace-nowrap py-2.5 pr-4">Loại giao dịch</th>
                        <th className="py-2.5 pr-4">Ghi chú / Đơn hàng</th>
                        <th className="whitespace-nowrap py-2.5 pr-4 text-right">Biến động</th>
                        <th className="whitespace-nowrap py-2.5 text-right">Số dư sau GD</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#B08A4A]/15">
                      {ledgerPagination.pageItems.map((entry) => (
                        <tr key={entry.id} className="text-[#2B2019]">
                          <td className="whitespace-nowrap py-3 pr-4 font-mono text-[11px] tabular-nums text-[#7A6A5B]">
                            {new Date(entry.createdAt).toLocaleString('vi-VN')}
                          </td>
                          <td className="whitespace-nowrap py-3 pr-4 font-medium">
                            {LOYALTY_TX_LABELS[entry.txType] ?? entry.txType}
                          </td>
                          <td className="py-3 pr-4 text-[#6B5B4C]">
                            {entry.orderCode ? (
                              <Link
                                href={`/don-hang/${encodeURIComponent(entry.orderCode)}`}
                                className="whitespace-nowrap font-mono tabular-nums text-[#8A672C] underline underline-offset-2"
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
                                ? 'text-emerald-800'
                                : 'text-[#8B2E2E]'
                            }`}
                          >
                            {entry.pointsDelta >= 0 ? `+${entry.pointsDelta}` : entry.pointsDelta}
                          </td>
                          <td className="whitespace-nowrap py-3 text-right font-mono tabular-nums text-[#1C1410]">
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
        <section data-testid="account-referral-section" className="mt-8 space-y-6">
          <div className="rounded-3xl border border-[#B08A4A]/35 bg-[#FBF7EF] p-7 shadow-sm">
            <p className="atelier-eyebrow text-[#8A672C]">
              Chương trình Đại sứ Thân thiết · TryVibe Referral
            </p>
            <h2 className="font-editorial mt-1 text-4xl font-light text-[#1C1410]">
              Chia sẻ phong cách — Cùng nhận điểm thưởng Atelier
            </h2>
            <p className="mt-2 max-w-2xl text-xs leading-relaxed text-[#6B5B4C]">
              Gửi đường dẫn cá nhân của bạn cho bạn bè. Khi người được giới thiệu
              hoàn tất đơn hàng đầu tiên tại TryVibe, ví Loyalty của bạn sẽ tự động
              nhận{' '}
              <strong className="text-[#1C1410]">
                +{referralInfo?.rewardPerFirstOrderPoints ?? 100} điểm (
                {FORMAT_VND((referralInfo?.rewardPerFirstOrderPoints ?? 100) * pointValueVnd)})
              </strong>
              .
            </p>

            <div className="mt-6 grid gap-4 md:grid-cols-2">
              <div className="rounded-2xl border border-[#B08A4A]/35 bg-white p-4">
                <p className="text-[10px] uppercase tracking-[0.18em] text-[#8A672C]">
                  Mã giới thiệu cá nhân
                </p>
                <div className="mt-2 flex items-center justify-between gap-2">
                  <code
                    data-testid="referral-code-value"
                    className="font-mono text-xl font-semibold tracking-[0.14em] text-[#1C1410]"
                  >
                    {personalReferralCode || 'Đang khởi tạo...'}
                  </code>
                  <button
                    type="button"
                    data-testid="referral-copy-code-btn"
                    disabled={!personalReferralCode}
                    onClick={() => void handleCopyReferral('code', personalReferralCode)}
                    className="rounded-full bg-[#1C1410] px-4 py-1.5 text-[11px] uppercase tracking-[0.14em] text-[#EBCF8F] disabled:opacity-40"
                  >
                    {copiedReferral === 'code' ? 'Đã chép mã' : 'Sao chép mã'}
                  </button>
                </div>
              </div>

              <div className="rounded-2xl border border-[#B08A4A]/35 bg-white p-4">
                <p className="text-[10px] uppercase tracking-[0.18em] text-[#8A672C]">
                  Liên kết chia sẻ (tự động gắn ?ref=)
                </p>
                <div className="mt-2 flex items-center gap-2">
                  <input
                    type="text"
                    readOnly
                    value={referralShareLink}
                    aria-label="Liên kết giới thiệu cá nhân"
                    className="min-w-0 flex-1 rounded-xl bg-[#FBF7EF] px-3 py-1.5 font-mono text-xs text-[#2B2019]"
                  />
                  <button
                    type="button"
                    data-testid="referral-copy-link-btn"
                    disabled={!referralShareLink}
                    onClick={() => void handleCopyReferral('link', referralShareLink)}
                    className="shrink-0 rounded-full border border-[#8A672C] px-4 py-1.5 text-[11px] uppercase tracking-[0.14em] text-[#8A672C] hover:bg-[#1C1410] hover:text-[#EBCF8F] disabled:opacity-40"
                  >
                    {copiedReferral === 'link' ? 'Đã chép link' : 'Chép link'}
                  </button>
                </div>
              </div>
            </div>

            <div className="mt-6 grid gap-4 sm:grid-cols-3">
              <div className="rounded-2xl border border-[#B08A4A]/25 bg-white p-4">
                <p className="text-[11px] text-[#7A6A5B]">Bạn bè đã mua đơn đầu</p>
                <p className="font-editorial mt-1 text-3xl text-[#1C1410]">
                  {referralInfo?.referredCount ?? 0} người
                </p>
              </div>
              <div className="rounded-2xl border border-[#B08A4A]/25 bg-white p-4">
                <p className="text-[11px] text-[#7A6A5B]">Tổng điểm thưởng giới thiệu</p>
                <p className="font-editorial mt-1 text-3xl text-[#8A672C]">
                  +{(referralInfo?.totalReferralPointsEarned ?? 0).toLocaleString('vi-VN')} điểm
                </p>
              </div>
              <div className="rounded-2xl border border-[#B08A4A]/25 bg-white p-4">
                <p className="text-[11px] text-[#7A6A5B]">Giá trị quy đổi tương ứng</p>
                <p className="font-editorial mt-1 text-3xl text-[#1C1410]">
                  {FORMAT_VND(
                    (referralInfo?.totalReferralPointsEarned ?? 0) * pointValueVnd,
                  )}
                </p>
              </div>
            </div>
          </div>

          {referralRewards.length > 0 ? (
            <div
              ref={referralRewardsRef}
              className="scroll-mt-28 rounded-3xl border border-[#B08A4A]/25 bg-white p-6"
            >
              <p className="atelier-eyebrow text-[#8A672C]">Thưởng gần đây</p>
              <ul className="mt-3 divide-y divide-[#B08A4A]/15 text-xs">
                {referralRewardsPagination.pageItems.map((reward) => (
                  <li
                    key={reward.id}
                    className="flex flex-wrap items-center justify-between gap-2 py-3"
                  >
                    <div>
                      <p className="font-medium text-[#1C1410]">
                        {reward.note || 'Thưởng giới thiệu bạn bè thành công'}
                      </p>
                      <p className="whitespace-nowrap font-mono text-[11px] tabular-nums text-[#7A6A5B]">
                        {new Date(reward.createdAt).toLocaleString('vi-VN')}
                      </p>
                    </div>
                    <span className="whitespace-nowrap font-mono font-semibold tabular-nums text-emerald-800">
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
                pageSizeOptions={[10, 20]}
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
          className="mt-8 rounded-3xl border border-[#B08A4A]/30 bg-white p-7 shadow-sm"
        >
          <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#B08A4A]/20 pb-5">
            <div>
              <p className="atelier-eyebrow text-[#8A672C]">
                Quyền riêng tư &amp; Trải nghiệm Quiet Luxury
              </p>
              <h2 className="font-editorial mt-1 text-3xl text-[#1C1410]">
                Tùy chọn Nhận tin &amp; Giờ yên tĩnh
              </h2>
              <p className="mt-1 max-w-2xl text-xs text-[#7A6A5B]">
                Bạn toàn quyền kiểm soát kênh liên hệ, tần suất thông báo ưu đãi hàng tuần
                và khung giờ nghỉ ngơi. Các thông báo giao dịch đơn hàng, giao vận và hóa
                đơn VAT vẫn luôn được gửi kịp thời.
              </p>
            </div>
            <span className="rounded-full border border-[#B08A4A]/45 bg-[#F4EBDA] px-4 py-1.5 text-xs font-medium text-[#5C431C]">
              🌙 Giờ yên tĩnh: {String(prefQuietStart).padStart(2, '0')}:00 –{' '}
              {String(prefQuietEnd).padStart(2, '0')}:00 (GMT+7)
            </span>
          </div>

          <form onSubmit={handleSavePreferences} className="mt-6 space-y-5">
            <div className="grid gap-4 md:grid-cols-2">
              <label className="flex cursor-pointer items-start justify-between gap-4 rounded-2xl border border-[#B08A4A]/28 bg-[#FBF7EF]/70 p-4">
                <div>
                  <p className="text-sm font-medium text-[#1C1410]">
                    Nhận bản tin &amp; ưu đãi qua Email
                  </p>
                  <p className="mt-1 text-xs text-[#6B5B4C]">
                    Nhận lời mời mở bán BST theo mùa, cảnh báo giảm giá Wishlist và mã
                    ưu đãi thành viên VIP qua {user.email}.
                  </p>
                </div>
                <input
                  type="checkbox"
                  checked={prefEmailOptIn}
                  onChange={(e) => setPrefEmailOptIn(e.target.checked)}
                  data-testid="pref-email-optin"
                  className="mt-1 h-5 w-5 shrink-0 accent-[#1C1410]"
                />
              </label>

              <label className="flex cursor-pointer items-start justify-between gap-4 rounded-2xl border border-[#B08A4A]/28 bg-[#FBF7EF]/70 p-4">
                <div>
                  <p className="text-sm font-medium text-[#1C1410]">
                    Nhận thông báo ưu đãi qua Zalo ZNS
                  </p>
                  <p className="mt-1 text-xs text-[#6B5B4C]">
                    Tin nhắn ngắn gọn từ Zalo OA chính thức của TryVibe khi sản phẩm yêu
                    thích có hàng lại hoặc mở Flash Sale VIP.
                  </p>
                </div>
                <input
                  type="checkbox"
                  checked={prefZnsOptIn}
                  onChange={(e) => setPrefZnsOptIn(e.target.checked)}
                  data-testid="pref-zns-optin"
                  className="mt-1 h-5 w-5 shrink-0 accent-[#1C1410]"
                />
              </label>
            </div>

            <div className="grid gap-4 sm:grid-cols-3">
              <label className="text-xs">
                <span className="font-medium text-[#5C4B41]">
                  Giới hạn tin quảng bá tối đa / tuần
                </span>
                <select
                  value={prefMaxPerWeek}
                  onChange={(e) => setPrefMaxPerWeek(Number(e.target.value))}
                  data-testid="pref-max-weekly-select"
                  className="mt-1.5 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3.5 py-2.5 text-sm text-[#1C1410]"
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
                <span className="font-medium text-[#5C4B41]">
                  Bắt đầu Giờ yên tĩnh (mặc định 22h)
                </span>
                <select
                  value={prefQuietStart}
                  onChange={(e) => setPrefQuietStart(Number(e.target.value))}
                  data-testid="pref-quiet-start-select"
                  className="mt-1.5 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3.5 py-2.5 text-sm text-[#1C1410]"
                >
                  {[20, 21, 22, 23].map((h) => (
                    <option key={h} value={h}>
                      {String(h).padStart(2, '0')}:00
                    </option>
                  ))}
                </select>
              </label>

              <label className="text-xs">
                <span className="font-medium text-[#5C4B41]">
                  Kết thúc Giờ yên tĩnh (mặc định 08h)
                </span>
                <select
                  value={prefQuietEnd}
                  onChange={(e) => setPrefQuietEnd(Number(e.target.value))}
                  data-testid="pref-quiet-end-select"
                  className="mt-1.5 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3.5 py-2.5 text-sm text-[#1C1410]"
                >
                  {[6, 7, 8, 9, 10].map((h) => (
                    <option key={h} value={h}>
                      {String(h).padStart(2, '0')}:00
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="rounded-2xl border border-[#B08A4A]/25 bg-[#F4EBDA]/55 px-4 py-3 text-xs text-[#5C431C]">
              Trong khung{' '}
              <strong>
                Giờ yên tĩnh {String(prefQuietStart).padStart(2, '0')}h–
                {String(prefQuietEnd).padStart(2, '0')}h ({prefTimezone})
              </strong>
              , mọi chiến dịch tiếp thị tự động sẽ được tạm hoãn và chuyển sang sáng hôm
              sau để bảo vệ sự thư thái của bạn.
            </div>

            {prefsNotice ? (
              <p
                role="status"
                data-testid="pref-save-notice"
                className={`rounded-xl border px-4 py-2.5 text-xs ${
                  prefsNotice.kind === 'success'
                    ? 'border-emerald-300 bg-emerald-50 text-emerald-950'
                    : 'border-[#8B2E2E]/35 bg-[#FFF5F4] text-[#8B2E2E]'
                }`}
              >
                {prefsNotice.text}
              </p>
            ) : null}

            <button
              type="submit"
              disabled={savingPrefs}
              data-testid="pref-save-btn"
              className="rounded-full bg-[#1C1410] px-7 py-2.5 text-xs uppercase tracking-[0.18em] text-[#EBCF8F] transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {savingPrefs ? 'Đang lưu cài đặt...' : 'Lưu tùy chọn nhận tin'}
            </button>
          </form>
        </section>
      ) : null}
    </div>
  );
}
