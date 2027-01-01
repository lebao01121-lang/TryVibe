'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { io, type Socket } from 'socket.io-client';
import {
  BuyerVatInfoSchema,
  BuyerVatType,
  ErrorCode,
  HTTP_HEADERS,
  normalizeVietnamTaxCode,
  OrderStatus,
  PaymentMethod,
  PixelEventName,
  PromoStatus,
  PromoType,
  PromotionStackingGroup,
  ShippingMethod,
  validateVietnamTaxCode,
  type BuyerVatInfo,
  type CartDto,
  type CartItemDto,
  type CustomerAddressDto,
  type EvaluatePromotionResultDTO,
  type LoyaltyWalletDto,
  type OrderDTO,
  type PackagingOptionDto,
  type PromotionDTO,
  type SePayOrderStatusDTO,
  type StorefrontBootstrapDto,
} from '@atelier/contracts';
import { PaginationBar } from '@/components/PaginationBar';
import { GiftCardPreview } from '@/features/drawer-bag/GiftCardPreview';
import { usePagination } from '@/hooks/usePagination';
import {
  apiFetch,
  getBffBaseUrl,
  getStoredSession,
  subscribeSession,
} from '@/lib/api-client';
import { emitPixelEvent, getOrderAttributionFields } from '@/lib/attribution';
import { FORMAT_VND } from '@/lib/catalog-data';
import { getOrCreateGuestSessionId } from '@/lib/guest-session';
import {
  emitCartUpdated,
  onCartUpdated,
  refreshCartCount,
} from '@/lib/storefront-actions';
import {
  VN_PROVINCES,
  getDefaultDivisionSelection,
  getDistrictsByProvinceCode,
  getWardsByDistrictCode,
  resolveDivisionSelection,
  selectDistrictCascade,
  selectProvinceCascade,
  selectWardCascade,
  type VnDivisionSelection,
} from '@/lib/vn-admin-divisions';

const PENDING_PAYMENT_STORAGE_KEY = 'atelier_pending_payment_v1';

const DEFAULT_SEPAY_BANK_FALLBACK = {
  bankBin: '970422',
  bankCode: 'MB',
  bankName: 'MB Bank',
  accountNo: '0000000000',
  accountName: 'TRYVIBE ATELIER',
} as const;

type ExtendedPaymentIntent = NonNullable<OrderDTO['paymentIntent']> & {
  qrDataUrl?: string | null;
  qrImageUrl?: string | null;
  qrSvgDataUrl?: string | null;
  rawQrSvgDataUrl?: string | null;
  rawQrPngDataUrl?: string | null;
  bankCode?: string | null;
  bankName?: string | null;
  bankBin?: string | null;
  accountNo?: string | null;
  accountName?: string | null;
};

interface ResolvedSePayBankDetails {
  bankName: string;
  bankShortName: string;
  bankSubtitle: string | null;
  bankCode: string;
  bankBin: string;
  bankDisplay: string;
  accountNo: string;
  accountName: string;
}

function resolveSePayBankDetails(
  intent: ExtendedPaymentIntent | null | undefined,
): ResolvedSePayBankDetails {
  const bankInfo = intent?.bankInfo ?? null;
  const rawBankName =
    bankInfo?.bankName?.trim() ||
    intent?.bankName?.trim() ||
    DEFAULT_SEPAY_BANK_FALLBACK.bankName;
  const bankCode = (
    bankInfo?.bankCode?.trim() ||
    intent?.bankCode?.trim() ||
    DEFAULT_SEPAY_BANK_FALLBACK.bankCode
  ).toUpperCase();
  const bankBin =
    bankInfo?.bankBin?.trim() ||
    intent?.bankBin?.trim() ||
    DEFAULT_SEPAY_BANK_FALLBACK.bankBin;
  const accountNo =
    bankInfo?.accountNo?.trim() ||
    intent?.accountNo?.trim() ||
    DEFAULT_SEPAY_BANK_FALLBACK.accountNo;
  const accountName = (
    bankInfo?.accountName?.trim() ||
    intent?.accountName?.trim() ||
    DEFAULT_SEPAY_BANK_FALLBACK.accountName
  ).toUpperCase();

  const parenMatch = /^([^(]+?)\s*\(([^)]+)\)\s*$/.exec(rawBankName);
  const bankShortName = parenMatch?.[1]?.trim() || rawBankName;
  const rawParen = parenMatch?.[2]?.trim() || null;
  const bankSubtitle =
    rawParen &&
    rawParen.toUpperCase() !== bankCode &&
    !rawParen.includes(bankBin)
      ? rawParen
      : null;

  const metaParts: string[] = [];
  if (bankCode && !bankShortName.toUpperCase().includes(`(${bankCode})`)) {
    metaParts.push(bankCode);
  }
  if (bankBin && !bankShortName.includes(bankBin)) {
    metaParts.push(bankBin);
  }
  const bankDisplay =
    metaParts.length > 0
      ? `${bankShortName} (${metaParts.join(' · ')})`
      : bankShortName;

  return {
    bankName: rawBankName,
    bankShortName,
    bankSubtitle,
    bankCode,
    bankBin,
    bankDisplay,
    accountNo,
    accountName,
  };
}

function buildSePayQrUrl(params: {
  accountNo: string;
  bankCode: string;
  amountVnd: number;
  transferContent: string;
}): string {
  const qs = new URLSearchParams({
    acc: params.accountNo,
    bank: params.bankCode,
    amount: String(Math.max(0, Math.round(params.amountVnd))),
    des: params.transferContent,
    template: 'compact',
  });
  return `https://qr.sepay.vn/img?${qs.toString()}`;
}

function resolveSePayQrCandidates(
  intent: ExtendedPaymentIntent | null | undefined,
  bank: ResolvedSePayBankDetails,
  amountVnd: number,
  transferContent: string,
): Array<{ url: string; source: 'SEPAY_CDN' | 'LOCAL_EMVCO' }> {
  const candidates: Array<{ url: string; source: 'SEPAY_CDN' | 'LOCAL_EMVCO' }> = [];
  const seen = new Set<string>();
  const push = (
    url: string | null | undefined,
    source: 'SEPAY_CDN' | 'LOCAL_EMVCO',
  ) => {
    const clean = url?.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    candidates.push({ url: clean, source });
  };

  if (intent?.sepayQrImageUrl?.trim()) {
    push(intent.sepayQrImageUrl, 'SEPAY_CDN');
  } else if (bank.accountNo && bank.bankCode) {
    push(
      buildSePayQrUrl({
        accountNo: bank.accountNo,
        bankCode: bank.bankCode,
        amountVnd,
        transferContent,
      }),
      'SEPAY_CDN',
    );
  }

  push(intent?.qrDataUrl, 'LOCAL_EMVCO');
  push(intent?.rawQrPngDataUrl, 'LOCAL_EMVCO');
  push(intent?.rawQrSvgDataUrl, 'LOCAL_EMVCO');
  push(intent?.vietQrImageUrl, 'LOCAL_EMVCO');
  push(intent?.qrSvgDataUrl, 'LOCAL_EMVCO');
  push(intent?.qrImageUrl, 'LOCAL_EMVCO');

  return candidates;
}

async function copyTextWithFallback(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback
  }
  if (typeof document === 'undefined') return false;
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    ta.style.pointerEvents = 'none';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function clearPendingPaymentStorage(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(PENDING_PAYMENT_STORAGE_KEY);
  } catch {
    // Ignore private-mode storage restrictions
  }
}

const DAY_NAMES_VI = [
  'Chủ nhật',
  'Thứ hai',
  'Thứ ba',
  'Thứ tư',
  'Thứ năm',
  'Thứ sáu',
  'Thứ bảy',
] as const;

const TWO_HOUR_SLOTS = [
  '09:00–11:00',
  '11:00–13:00',
  '13:00–15:00',
  '15:00–17:00',
  '17:00–19:00',
] as const;

function formatPromotionHint(promo: PromotionDTO): string {
  if (promo.type === PromoType.FREESHIP) {
    return promo.minOrderVnd > 0
      ? `Miễn phí vận chuyển (đơn từ ${FORMAT_VND(promo.minOrderVnd)})`
      : 'Miễn phí vận chuyển';
  }
  if (promo.discountPercent != null && promo.discountPercent > 0) {
    return promo.maxDiscountVnd
      ? `Giảm ${promo.discountPercent}% (tối đa ${FORMAT_VND(promo.maxDiscountVnd)})`
      : `Giảm ${promo.discountPercent}%`;
  }
  if (promo.discountAmountVnd != null && promo.discountAmountVnd > 0) {
    return `Giảm ngay ${FORMAT_VND(promo.discountAmountVnd)}`;
  }
  return promo.description || promo.name;
}

function extractPromotionsList(payload: unknown): PromotionDTO[] {
  if (Array.isArray(payload)) {
    return payload as PromotionDTO[];
  }
  if (payload && typeof payload === 'object') {
    const rec = payload as Record<string, unknown>;
    if (Array.isArray(rec.promotions)) {
      return rec.promotions as PromotionDTO[];
    }
    if (Array.isArray(rec.items)) {
      return rec.items as PromotionDTO[];
    }
  }
  return [];
}

interface DeliveryDayOption {
  isoDate: string;
  label: string;
  dm: string;
}

function buildNextThreeDays(): DeliveryDayOption[] {
  const now = Date.now();
  return [0, 1, 2].map((offset) => {
    const d = new Date(now + offset * 86_400_000);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return {
      isoDate: `${yyyy}-${mm}-${dd}`,
      label: offset === 0 ? 'Hôm nay' : offset === 1 ? 'Ngày mai' : DAY_NAMES_VI[d.getDay()] ?? 'Ngày kia',
      dm: `${d.getDate()}/${d.getMonth() + 1}`,
    };
  });
}

function createIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `chk-${crypto.randomUUID()}`;
  }
  return `chk-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function computeEstimatedShippingFee(
  method: ShippingMethod,
  subtotalAfterCombo: number,
  freeShipThreshold: number,
): number {
  if (method === ShippingMethod.PICKUP) return 0;
  if (method === ShippingMethod.AHAMOVE_2H) return 45_000;
  if (subtotalAfterCombo >= freeShipThreshold) return 0;
  return method === ShippingMethod.GHN ? 35_000 : 30_000;
}

function formatMmSs(totalSec: number): string {
  const safe = Math.max(0, Math.floor(totalSec));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function isShippingPromotion(promo: PromotionDTO): boolean {
  return (
    promo.stackingGroup === PromotionStackingGroup.SHIPPING ||
    promo.type === PromoType.FREESHIP
  );
}

interface CheckoutPromotionEval extends EvaluatePromotionResultDTO {
  comboDiscountPct?: number;
  comboDiscountVnd?: number;
  voucherDiscountVnd?: number;
  shippingFeeVnd?: number;
  shippingVoucherCode?: string | null;
  campaignId?: string | null;
  linkedAffiliateId?: string | null;
  affiliateCode?: string | null;
}

export function CheckoutPageClient() {
  const router = useRouter();
  const deliveryDays = useMemo(() => buildNextThreeDays(), []);
  const idempotencyKeyRef = useRef<string>(createIdempotencyKey());
  const socketRef = useRef<Socket | null>(null);
  const pollRef = useRef<number | null>(null);
  const initiateCheckoutTrackedRef = useRef<boolean>(false);

  const [loading, setLoading] = useState(true);
  const [cart, setCart] = useState<CartDto | null>(null);
  const [packagingOptions, setPackagingOptions] = useState<PackagingOptionDto[]>(
    [],
  );
  const [savedAddresses, setSavedAddresses] = useState<CustomerAddressDto[]>([]);
  const [selectedAddressId, setSelectedAddressId] = useState<string>('custom');

  // Step 1: Shipping Address & Smart Logistics
  const [recipientName, setRecipientName] = useState('');
  const [phone, setPhone] = useState('');
  const [customerEmail, setCustomerEmail] = useState('');
  const [division, setDivision] = useState<VnDivisionSelection>(() =>
    getDefaultDivisionSelection(),
  );
  const [streetLine, setStreetLine] = useState('');
  const [shippingMethod, setShippingMethod] = useState<ShippingMethod>(
    ShippingMethod.GHN,
  );
  const [deliveryDayIdx, setDeliveryDayIdx] = useState(0);
  const [deliverySlotIdx, setDeliverySlotIdx] = useState(1);

  // Step 2: Combo, Stacked Vouchers (1 PRODUCT + 1 SHIPPING), Loyalty Points & Gift Card
  const [giftWrapEnabled, setGiftWrapEnabled] = useState(false);
  const [selectedPkgId, setSelectedPkgId] = useState<string>('');
  const [giftNote, setGiftNote] = useState('');
  const [voucherInput, setVoucherInput] = useState('');
  const [shippingVoucherInput, setShippingVoucherInput] = useState('');
  const [appliedProductVoucherCode, setAppliedProductVoucherCode] = useState<string | null>(
    null,
  );
  const [appliedShippingVoucherCode, setAppliedShippingVoucherCode] = useState<
    string | null
  >(null);
  const [activePromotions, setActivePromotions] = useState<PromotionDTO[]>([]);
  const [promotionsLoading, setPromotionsLoading] = useState(true);
  const [voucherEval, setVoucherEval] = useState<CheckoutPromotionEval | null>(null);
  const [evaluatingVoucher, setEvaluatingVoucher] = useState(false);

  // Stage 8 Loyalty Wallet & Redemption
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [loyaltyWallet, setLoyaltyWallet] = useState<LoyaltyWalletDto | null>(null);
  const [loyaltyPointsInput, setLoyaltyPointsInput] = useState(0);

  // Step 3: Payment, E-Invoice (VAT) & Order Submission
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>(
    PaymentMethod.VIETQR,
  );
  const [vatInvoiceRequested, setVatInvoiceRequested] = useState(false);
  const [vatBuyerType, setVatBuyerType] = useState<BuyerVatType>(BuyerVatType.CORPORATE);
  const [vatTaxCode, setVatTaxCode] = useState('');
  const [vatCompanyName, setVatCompanyName] = useState('');
  const [vatFullName, setVatFullName] = useState('');
  const [vatTaxAddress, setVatTaxAddress] = useState('');
  const [vatInvoiceEmail, setVatInvoiceEmail] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [codDepositNotice, setCodDepositNotice] = useState<string | null>(null);

  // VietQR / SePay Awaiting Payment State
  const [createdOrder, setCreatedOrder] = useState<OrderDTO | null>(null);
  const [countdownSec, setCountdownSec] = useState(15 * 60);

  const savedAddressesPagination = usePagination(savedAddresses, {
    initialPageSize: 4,
  });
  const activePromotionsPagination = usePagination(activePromotions, {
    initialPageSize: 10,
  });
  const summaryCartItems = useMemo(() => cart?.items ?? [], [cart?.items]);
  const summaryItemsPagination = usePagination(summaryCartItems, {
    initialPageSize: 10,
  });
  const [simulatingPayment, setSimulatingPayment] = useState(false);
  const [checkingSePay, setCheckingSePay] = useState(false);
  const [sepayStatusNotice, setSepayStatusNotice] = useState<{
    kind: 'info' | 'success' | 'warning';
    text: string;
  } | null>(null);
  const [qrCandidateIdx, setQrCandidateIdx] = useState<number>(0);
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [copiedToast, setCopiedToast] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const handleCopyField = useCallback(
    async (fieldKey: string, value: string, label?: string) => {
      if (!value) return;
      const ok = await copyTextWithFallback(value);
      if (!ok) return;
      setCopiedField(fieldKey);
      setCopiedToast(label ? `Đã sao chép ${label}` : 'Đã sao chép vào bộ nhớ tạm');
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedField(null);
        setCopiedToast(null);
        copyTimerRef.current = null;
      }, 2200);
    },
    [],
  );

  const applySavedAddress = useCallback((addr: CustomerAddressDto) => {
    setSelectedAddressId(addr.id);
    setRecipientName(addr.recipientName);
    setPhone(addr.phone);
    const resolved = resolveDivisionSelection({
      provinceCode: addr.provinceCode,
      provinceName: addr.provinceName,
      districtCode: addr.districtCode,
      districtName: addr.districtName,
      wardCode: addr.wardCode,
      wardName: addr.wardName,
    });
    if (resolved) {
      setDivision(resolved);
    } else {
      setDivision({
        provinceCode: addr.provinceCode || '',
        provinceName: addr.provinceName,
        districtCode: addr.districtCode || '',
        districtName: addr.districtName,
        wardCode: addr.wardCode || '',
        wardName: addr.wardName,
      });
    }
    setStreetLine(addr.streetLine);
  }, []);

  const initialLoadInFlightRef = useRef<boolean>(false);
  const loadedMemberTokenRef = useRef<string | null>(null);
  const createdOrderRef = useRef<OrderDTO | null>(null);
  createdOrderRef.current = createdOrder;

  const applyCartSnapshot = useCallback((nextCart: CartDto) => {
    setCart(nextCart);
    if (nextCart.packagingOptionId) {
      setSelectedPkgId(nextCart.packagingOptionId);
    }
    if (nextCart.giftNote) {
      setGiftNote(nextCart.giftNote);
    }
    if (
      (nextCart.packagingPriceVnd && nextCart.packagingPriceVnd > 0) ||
      Boolean(nextCart.giftNote?.trim())
    ) {
      setGiftWrapEnabled(true);
    }
    if (nextCart.items.length > 0 && !initiateCheckoutTrackedRef.current) {
      initiateCheckoutTrackedRef.current = true;
      void emitPixelEvent({
        eventName: PixelEventName.INITIATE_CHECKOUT,
        valueVnd: nextCart.subtotalVnd,
        productIds: nextCart.items.map((item) => item.productId),
      });
    }
  }, []);

  // Load live cart, packaging options, active promotions, and logged-in saved addresses
  useEffect(() => {
    let cancelled = false;

    const hydrateMemberData = async (
      existingAddrRes?: Awaited<ReturnType<typeof apiFetch<CustomerAddressDto[]>>>,
      existingLoyaltyRes?: Awaited<ReturnType<typeof apiFetch<LoyaltyWalletDto>>>,
    ) => {
      const currentSession = getStoredSession();
      const token = currentSession?.accessToken ?? null;
      setIsAuthenticated(Boolean(token));
      if (!token) {
        loadedMemberTokenRef.current = null;
        return;
      }
      if (currentSession?.user?.email) {
        setCustomerEmail((prev) => prev || currentSession.user!.email);
      }
      if (currentSession?.user?.fullName) {
        setRecipientName((prev) => prev || currentSession.user!.fullName);
      }

      const [addrRes, loyaltyRes] =
        existingAddrRes && existingLoyaltyRes
          ? [existingAddrRes, existingLoyaltyRes]
          : await Promise.all([
              apiFetch<CustomerAddressDto[]>('/bff/v1/customers/me/addresses'),
              apiFetch<LoyaltyWalletDto>('/bff/v1/customers/me/loyalty'),
            ]);

      if (cancelled) return;
      loadedMemberTokenRef.current = token;

      if (addrRes.ok && Array.isArray(addrRes.data) && addrRes.data.length > 0) {
        setSavedAddresses(addrRes.data);
        const defaultAddr = addrRes.data.find((a) => a.isDefault) ?? addrRes.data[0]!;
        applySavedAddress(defaultAddr);
      }

      if (loyaltyRes.ok && loyaltyRes.data) {
        setLoyaltyWallet(loyaltyRes.data);
      }
    };

    const loadInitial = async () => {
      initialLoadInFlightRef.current = true;
      setLoading(true);
      setPromotionsLoading(true);
      const session = getStoredSession();
      const loggedIn = Boolean(session?.accessToken);
      setIsAuthenticated(loggedIn);
      if (session?.user?.email) {
        setCustomerEmail((prev) => prev || session.user!.email);
      }
      if (session?.user?.fullName) {
        setRecipientName((prev) => prev || session.user!.fullName);
      }

      const [cartRes, bootRes, promosRes, addrRes, loyaltyRes] = await Promise.all([
        apiFetch<CartDto>('/bff/v1/storefront/cart'),
        apiFetch<StorefrontBootstrapDto>('/bff/v1/storefront/bootstrap', {
          skipAuthRefresh: true,
        }),
        apiFetch<PromotionDTO[] | { items?: PromotionDTO[]; promotions?: PromotionDTO[] }>(
          '/bff/v1/storefront/promotions',
          { skipAuthRefresh: true },
        ),
        loggedIn
          ? apiFetch<CustomerAddressDto[]>('/bff/v1/customers/me/addresses')
          : Promise.resolve(null),
        loggedIn
          ? apiFetch<LoyaltyWalletDto>('/bff/v1/customers/me/loyalty')
          : Promise.resolve(null),
      ]);

      if (cancelled) return;

      if (bootRes.ok && bootRes.data?.packagingOptions?.length) {
        setPackagingOptions(bootRes.data.packagingOptions);
        const defPkg =
          bootRes.data.packagingOptions.find((p) => p.isDefault) ??
          bootRes.data.packagingOptions[0];
        if (defPkg) setSelectedPkgId(defPkg.id);
      }

      if (cartRes.ok && cartRes.data) {
        applyCartSnapshot(cartRes.data);
      }

      if (promosRes.ok && promosRes.data) {
        const nowMs = Date.now();
        const rawList = extractPromotionsList(promosRes.data);
        const liveActive = rawList.filter((promo) => {
          if (promo.status && promo.status !== PromoStatus.ACTIVE) return false;
          if (promo.startsAt && new Date(promo.startsAt).getTime() > nowMs) return false;
          if (promo.endsAt && new Date(promo.endsAt).getTime() < nowMs) return false;
          if (promo.maxUses != null && promo.usedCount >= promo.maxUses) return false;
          return Boolean(promo.code);
        });
        setActivePromotions(liveActive);
      } else {
        setActivePromotions([]);
      }
      setPromotionsLoading(false);

      // If silent refresh restored a session while fetching /cart (e.g. new tab with HttpOnly cookie),
      // hydrate saved addresses and loyalty wallet immediately as well.
      if (addrRes && loyaltyRes) {
        await hydrateMemberData(addrRes, loyaltyRes);
      } else if (getStoredSession()?.accessToken) {
        await hydrateMemberData();
      }

      initialLoadInFlightRef.current = false;
      if (!cancelled) {
        setLoading(false);
      }
    };

    const reloadAfterSessionChange = async () => {
      const nextSession = getStoredSession();
      const nextToken = nextSession?.accessToken ?? null;
      setIsAuthenticated(Boolean(nextToken));

      if (!nextToken) {
        loadedMemberTokenRef.current = null;
        if (!createdOrderRef.current) {
          setCart(null);
        }
        return;
      }

      if (initialLoadInFlightRef.current || nextToken === loadedMemberTokenRef.current) {
        return;
      }

      const [cartRes, addrRes, loyaltyRes] = await Promise.all([
        apiFetch<CartDto>('/bff/v1/storefront/cart'),
        apiFetch<CustomerAddressDto[]>('/bff/v1/customers/me/addresses'),
        apiFetch<LoyaltyWalletDto>('/bff/v1/customers/me/loyalty'),
      ]);

      if (cancelled) return;

      if (cartRes.ok && cartRes.data) {
        applyCartSnapshot(cartRes.data);
      }
      await hydrateMemberData(addrRes, loyaltyRes);
      setLoading(false);
    };

    const unsubSession = subscribeSession(() => {
      void reloadAfterSessionChange();
    });

    const unsubCart = onCartUpdated((updatedCart) => {
      if (cancelled) return;
      if (updatedCart) {
        applyCartSnapshot(updatedCart);
        setLoading(false);
      } else if (!createdOrderRef.current) {
        setCart(null);
      }
    });

    void loadInitial();
    return () => {
      cancelled = true;
      unsubSession();
      unsubCart();
    };
  }, [applyCartSnapshot, applySavedAddress]);

  const liveMstValidation = useMemo(() => {
    const raw = vatTaxCode.trim();
    if (!raw) {
      return null;
    }
    return validateVietnamTaxCode(raw);
  }, [vatTaxCode]);

  const formattedShippingAddressLine = useMemo(() => {
    return [
      streetLine.trim(),
      division.wardName.trim(),
      division.districtName.trim(),
      division.provinceName.trim(),
    ]
      .filter(Boolean)
      .join(', ');
  }, [division.districtName, division.provinceName, division.wardName, streetLine]);

  const activePackaging = useMemo(
    () =>
      packagingOptions.find((p) => p.id === selectedPkgId) ??
      packagingOptions[0] ??
      null,
    [packagingOptions, selectedPkgId],
  );

  const subtotalVnd = cart?.subtotalVnd ?? 0;
  const comboDiscountPct =
    voucherEval?.valid && typeof voucherEval.comboDiscountPct === 'number'
      ? voucherEval.comboDiscountPct
      : (cart?.comboDiscountPct ?? 0);
  const comboDiscountVnd =
    voucherEval?.valid && typeof voucherEval.comboDiscountVnd === 'number'
      ? Math.max(0, voucherEval.comboDiscountVnd)
      : (cart?.comboDiscountVnd ?? 0);
  const freeShipThreshold = cart?.freeShipThresholdVnd ?? 2_000_000;
  const rawShippingFeeVnd = computeEstimatedShippingFee(
    shippingMethod,
    Math.max(0, subtotalVnd - comboDiscountVnd),
    freeShipThreshold,
  );
  const packagingPriceVnd = activePackaging?.priceVnd ?? 0;
  // Stage 8 Fix B6: payment-promo returns `discountVnd = comboDiscountVnd + voucherDiscountVnd`.
  // Extract the pure product voucher discount so comboDiscountVnd is NEVER subtracted twice!
  const rawVoucherDiscountVnd = useMemo(() => {
    if (!voucherEval?.valid) return 0;
    if (typeof voucherEval.voucherDiscountVnd === 'number') {
      return Math.max(0, voucherEval.voucherDiscountVnd);
    }
    if (typeof voucherEval.comboDiscountVnd === 'number') {
      return Math.max(0, voucherEval.discountVnd - voucherEval.comboDiscountVnd);
    }
    if (voucherEval.promoType === PromoType.OUTFIT_COMBO) {
      return 0;
    }
    return Math.max(0, voucherEval.discountVnd);
  }, [voucherEval]);
  const voucherDiscountVnd = Math.min(
    Math.max(0, subtotalVnd - comboDiscountVnd),
    rawVoucherDiscountVnd,
  );

  // Stage 8 Loyalty Points Redemption: 1 điểm = 1.000₫, strict <= 20% merchandise net (0₫ variance w/ order-rma & VAT)
  const loyaltyPointValueVnd = loyaltyWallet?.pointValueVnd ?? 1_000;
  const loyaltyMaxRedeemPct = loyaltyWallet?.maxRedeemPct ?? 20;
  const availableLoyaltyPoints = Math.max(0, loyaltyWallet?.availablePoints ?? 0);
  const orderEligibleForLoyaltyVnd = Math.max(
    0,
    subtotalVnd - comboDiscountVnd - voucherDiscountVnd,
  );
  const maxAllowedLoyaltyDiscountVnd = Math.floor(
    (orderEligibleForLoyaltyVnd * loyaltyMaxRedeemPct) / 100,
  );
  const maxRedeemablePoints = Math.min(
    availableLoyaltyPoints,
    Math.floor(maxAllowedLoyaltyDiscountVnd / loyaltyPointValueVnd),
  );
  const effectiveLoyaltyPointsUsed = Math.max(
    0,
    Math.min(Math.trunc(loyaltyPointsInput), maxRedeemablePoints),
  );
  const loyaltyDiscountVnd = effectiveLoyaltyPointsUsed * loyaltyPointValueVnd;

  useEffect(() => {
    if (loyaltyPointsInput > maxRedeemablePoints) {
      setLoyaltyPointsInput(maxRedeemablePoints);
    }
  }, [loyaltyPointsInput, maxRedeemablePoints]);

  const shippingDiscountVnd = voucherEval?.valid
    ? Math.min(rawShippingFeeVnd, Math.max(0, voucherEval.shippingDiscountVnd ?? 0))
    : 0;
  const effectiveShippingFee = Math.max(0, rawShippingFeeVnd - shippingDiscountVnd);
  const totalMerchandiseDiscountVnd = Math.min(
    subtotalVnd,
    comboDiscountVnd + voucherDiscountVnd + loyaltyDiscountVnd,
  );
  const estimatedTotalVnd = Math.max(
    0,
    subtotalVnd - totalMerchandiseDiscountVnd + packagingPriceVnd + effectiveShippingFee,
  );

  // Regenerate idempotency key if user changes core checkout payload before submitting
  useEffect(() => {
    if (!createdOrder) {
      idempotencyKeyRef.current = createIdempotencyKey();
    }
  }, [
    appliedProductVoucherCode,
    appliedShippingVoucherCode,
    cart?.totalQty,
    createdOrder,
    effectiveLoyaltyPointsUsed,
    paymentMethod,
    selectedPkgId,
    shippingMethod,
    vatInvoiceRequested,
    vatBuyerType,
    voucherEval?.voucherCode,
    voucherEval?.shippingPromoCode,
  ]);

  const evaluateStackedPromotions = useCallback(
    async (
      nextProductCode: string | null,
      nextShippingCode: string | null,
      overrideShippingFeeVnd?: number,
    ) => {
      const cleanProduct = nextProductCode?.trim().toUpperCase() || null;
      const cleanShipping = nextShippingCode?.trim().toUpperCase() || null;

      if (!cart || cart.items.length === 0 || (!cleanProduct && !cleanShipping)) {
        setVoucherEval(null);
        setAppliedProductVoucherCode(null);
        setAppliedShippingVoucherCode(null);
        return;
      }

      setEvaluatingVoucher(true);
      setErrorMessage(null);

      const distinctSlots = new Set(
        cart.items.map((item) => item.slot).filter(Boolean),
      ).size;
      const session = getStoredSession();
      const effectiveTier =
        loyaltyWallet?.currentTier ?? session?.user?.loyaltyTier ?? undefined;
      const evalShippingFee =
        overrideShippingFeeVnd !== undefined
          ? overrideShippingFeeVnd
          : rawShippingFeeVnd;

      const res = await apiFetch<CheckoutPromotionEval>(
        '/bff/v1/storefront/promotions/evaluate',
        {
          method: 'POST',
          skipAuthRefresh: true,
          body: JSON.stringify({
            ...(cleanProduct ? { voucherCode: cleanProduct } : {}),
            ...(cleanShipping ? { shippingPromoCode: cleanShipping } : {}),
            ...(effectiveTier ? { loyaltyTier: effectiveTier } : {}),
            ...(effectiveLoyaltyPointsUsed > 0
              ? {
                  loyaltyPointsUsed: effectiveLoyaltyPointsUsed,
                  loyaltyDiscountVnd,
                }
              : {}),
            items: cart.items.map((item) => {
              const extendedItem = item as CartItemDto & {
                skuCode?: string;
                categorySlug?: string;
              };
              return {
                skuId: item.skuId,
                productId: item.productId,
                ...(extendedItem.skuCode ? { skuCode: extendedItem.skuCode } : {}),
                ...(extendedItem.categorySlug
                  ? { categorySlug: extendedItem.categorySlug }
                  : {}),
                sizeCode: item.sizeCode,
                unitPriceVnd: item.unitPriceVnd,
                qty: item.qty,
                slot: item.slot,
                bundleGroupId: item.bundleGroupId,
              };
            }),
            subtotalVnd: cart.subtotalVnd,
            shippingFeeVnd: evalShippingFee,
            comboDistinctSlots: distinctSlots,
          }),
        },
      );

      setEvaluatingVoucher(false);
      if (res.ok && res.data) {
        setVoucherEval(res.data);
        if (res.data.valid) {
          const resolvedShipCode =
            res.data.shippingPromoCode ??
            res.data.shippingVoucherCode ??
            (res.data.promoType === PromoType.FREESHIP && !cleanShipping
              ? res.data.voucherCode
              : cleanShipping);
          const resolvedProdCode =
            res.data.promoType === PromoType.FREESHIP && !cleanProduct
              ? null
              : cleanProduct ??
                (res.data.voucherCode && res.data.voucherCode !== resolvedShipCode
                  ? res.data.voucherCode
                  : null);
          setAppliedProductVoucherCode(resolvedProdCode);
          setAppliedShippingVoucherCode(resolvedShipCode || null);
        }
      } else {
        setVoucherEval({
          valid: false,
          voucherCode: cleanProduct ?? cleanShipping,
          promotionId: null,
          promoType: null,
          discountVnd: 0,
          shippingDiscountVnd: 0,
          totalDiscountVnd: 0,
          allocatedItems: [],
          reason: res.error?.message || 'Mã ưu đãi không hợp lệ hoặc đã hết lượt.',
        });
      }
    },
    [
      cart,
      effectiveLoyaltyPointsUsed,
      loyaltyDiscountVnd,
      loyaltyWallet?.currentTier,
      rawShippingFeeVnd,
    ],
  );

  const handleEvaluateVoucher = useCallback(
    async (explicitCode?: string, explicitGroup?: 'PRODUCT' | 'SHIPPING') => {
      const code = (explicitCode ?? voucherInput).trim().toUpperCase();
      if (!code || !cart || cart.items.length === 0) {
        await evaluateStackedPromotions(null, appliedShippingVoucherCode);
        return;
      }

      const matchedPromo = activePromotions.find(
        (p) => p.code.toUpperCase() === code,
      );
      const isShip =
        explicitGroup === 'SHIPPING' ||
        (explicitGroup !== 'PRODUCT' &&
          Boolean(matchedPromo && isShippingPromotion(matchedPromo)));

      if (isShip) {
        setShippingVoucherInput(code);
        await evaluateStackedPromotions(appliedProductVoucherCode, code);
      } else {
        setVoucherInput(code);
        await evaluateStackedPromotions(code, appliedShippingVoucherCode);
      }
    },
    [
      activePromotions,
      appliedProductVoucherCode,
      appliedShippingVoucherCode,
      cart,
      evaluateStackedPromotions,
      voucherInput,
    ],
  );

  const handleApplyShippingVoucher = useCallback(
    async (explicitCode?: string) => {
      const code = (explicitCode ?? shippingVoucherInput).trim().toUpperCase();
      if (!code) {
        await evaluateStackedPromotions(appliedProductVoucherCode, null);
        return;
      }
      setShippingVoucherInput(code);
      await evaluateStackedPromotions(appliedProductVoucherCode, code);
    },
    [appliedProductVoucherCode, evaluateStackedPromotions, shippingVoucherInput],
  );

  const handleClearProductVoucher = useCallback(async () => {
    setVoucherInput('');
    setAppliedProductVoucherCode(null);
    await evaluateStackedPromotions(null, appliedShippingVoucherCode);
  }, [appliedShippingVoucherCode, evaluateStackedPromotions]);

  const handleClearShippingVoucher = useCallback(async () => {
    setShippingVoucherInput('');
    setAppliedShippingVoucherCode(null);
    await evaluateStackedPromotions(appliedProductVoucherCode, null);
  }, [appliedProductVoucherCode, evaluateStackedPromotions]);

  // Re-evaluate stacked vouchers when shipping method changes so shippingDiscountVnd stays accurate
  useEffect(() => {
    if (
      !createdOrder &&
      cart &&
      cart.items.length > 0 &&
      (appliedProductVoucherCode || appliedShippingVoucherCode)
    ) {
      void evaluateStackedPromotions(
        appliedProductVoucherCode,
        appliedShippingVoucherCode,
        rawShippingFeeVnd,
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shippingMethod]);

  const cleanupOrderTracking = useCallback(() => {
    if (pollRef.current !== null) {
      window.clearInterval(pollRef.current);
      pollRef.current = null;
    }
    if (socketRef.current) {
      socketRef.current.disconnect();
      socketRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      cleanupOrderTracking();
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, [cleanupOrderTracking]);

  // Live 15:00 countdown & Socket.io `order:subscribe` + HTTP polling when VietQR order is awaiting payment
  useEffect(() => {
    if (!createdOrder || createdOrder.status !== OrderStatus.AWAITING_PAYMENT) {
      return undefined;
    }

    const orderCode = createdOrder.orderCode;
    const expiresIso =
      createdOrder.reservationExpiresAt ?? createdOrder.paymentIntent?.expiresAt ?? null;
    const targetMs = expiresIso
      ? new Date(expiresIso).getTime()
      : Date.now() + 15 * 60 * 1000;

    const tickCountdown = () => {
      setCountdownSec(Math.max(0, Math.floor((targetMs - Date.now()) / 1000)));
    };
    tickCountdown();
    const countdownTimer = window.setInterval(tickCountdown, 1000);

    const handlePaidRedirect = () => {
      cleanupOrderTracking();
      clearPendingPaymentStorage();
      refreshCartCount();
      router.push(`/don-hang/${encodeURIComponent(orderCode)}`);
    };

    try {
      const session = getStoredSession();
      const guestSessionId = getOrCreateGuestSessionId();
      const explicitRealtimeUrl = process.env.NEXT_PUBLIC_REALTIME_URL?.trim();
      const realtimeSocketUrl = explicitRealtimeUrl
        ? `${explicitRealtimeUrl.replace(/\/+$/, '')}/realtime`
        : typeof window !== 'undefined' &&
            window.location.port === '3000' &&
            (window.location.hostname === '127.0.0.1' ||
              window.location.hostname === 'localhost')
          ? `${window.location.protocol}//${window.location.hostname}:4000/realtime`
          : `${getBffBaseUrl()}/realtime`;

      const socket = io(realtimeSocketUrl, {
        path: '/socket.io/',
        transports: ['websocket', 'polling'],
        withCredentials: true,
        auth: {
          ...(session?.accessToken ? { token: session.accessToken } : {}),
          guestSessionId,
        },
        reconnectionAttempts: 3,
        timeout: 5000,
      });
      socketRef.current = socket;

      socket.on('connect', () => {
        socket.emit('order:subscribe', { orderId: orderCode, orderCode });
      });

      socket.on('order:paid', () => {
        handlePaidRedirect();
      });

      socket.on('order:updated', (payload: { status?: OrderStatus }) => {
        if (
          payload?.status === OrderStatus.CONFIRMED ||
          payload?.status === OrderStatus.PACKING
        ) {
          handlePaidRedirect();
        }
      });
    } catch {
      // Fall back cleanly to polling below
    }

    let pollTick = 0;
    pollRef.current = window.setInterval(async () => {
      pollTick += 1;
      const statusRes = await apiFetch<OrderDTO>(
        `/bff/v1/storefront/orders/${encodeURIComponent(orderCode)}`,
      );
      if (statusRes.ok && statusRes.data) {
        if (
          statusRes.data.status === OrderStatus.CONFIRMED ||
          statusRes.data.status === OrderStatus.PACKING ||
          statusRes.data.status === OrderStatus.SHIPPED ||
          statusRes.data.status === OrderStatus.DELIVERED
        ) {
          handlePaidRedirect();
          return;
        }
      }

      // Every 2nd tick also query SePay live reconciliation status so local dev with SEPAY_API_TOKEN auto-confirms
      if (pollTick % 2 === 0) {
        const sepayRes = await apiFetch<SePayOrderStatusDTO>(
          `/bff/v1/payments/sepay/status/${encodeURIComponent(orderCode)}`,
        );
        if (sepayRes.ok && sepayRes.data) {
          if (sepayRes.data.paid) {
            handlePaidRedirect();
            return;
          }
          const upperStatus = sepayRes.data.status.toUpperCase();
          if (upperStatus === 'EXPIRED' || upperStatus === 'FAILED') {
            setSepayStatusNotice({
              kind: 'warning',
              text:
                sepayRes.data.message ||
                'Phiên giữ chỗ QR đã hết hạn hoặc giao dịch không thành công. Vui lòng tạo đơn mới hoặc liên hệ CSKH.',
            });
          }
        }
      }
    }, 2500);

    return () => {
      window.clearInterval(countdownTimer);
      cleanupOrderTracking();
    };
  }, [cleanupOrderTracking, createdOrder, router]);

  const handleSubmitOrder = async () => {
    setErrorMessage(null);
    setCodDepositNotice(null);

    if (!cart || cart.items.length === 0) {
      setErrorMessage('Giỏ hàng của bạn đang trống. Hãy chọn ít nhất 1 thiết kế.');
      return;
    }

    if (
      !recipientName.trim() ||
      phone.trim().length < 8 ||
      !streetLine.trim() ||
      !division.provinceName.trim() ||
      !division.districtName.trim() ||
      !division.wardName.trim()
    ) {
      setErrorMessage('Vui lòng điền đầy đủ họ tên, số điện thoại và địa chỉ giao hàng.');
      return;
    }

    let validatedBuyerVatInfo: BuyerVatInfo | null = null;
    if (vatInvoiceRequested) {
      const normalizedTaxCode = normalizeVietnamTaxCode(vatTaxCode);
      const effectiveVatEmail = (vatInvoiceEmail.trim() || customerEmail.trim()) || null;
      const effectiveVatName = (vatFullName.trim() || recipientName.trim()) || null;
      const effectiveVatAddress =
        (vatTaxAddress.trim() || formattedShippingAddressLine) || null;

      const parsedVat = BuyerVatInfoSchema.safeParse({
        buyerType: vatBuyerType,
        taxCode: normalizedTaxCode || null,
        companyName: vatCompanyName.trim() || null,
        fullName: effectiveVatName,
        taxAddress: effectiveVatAddress,
        invoiceEmail: effectiveVatEmail,
      });

      if (!parsedVat.success) {
        setErrorMessage(
          parsedVat.error.issues[0]?.message ||
            'Thông tin xuất Hóa đơn điện tử (VAT) chưa hợp lệ. Vui lòng kiểm tra lại Mã số thuế và tên đơn vị.',
        );
        return;
      }
      validatedBuyerVatInfo = parsedVat.data;
    }

    setSubmitting(true);

    const chosenDay = deliveryDays[deliveryDayIdx];
    const chosenSlot = TWO_HOUR_SLOTS[deliverySlotIdx];
    const returnUrl =
      typeof window !== 'undefined'
        ? `${window.location.origin}/thanh-toan/ket-qua`
        : undefined;

    const attributionFields = getOrderAttributionFields();
    const resolvedVoucherCode =
      appliedProductVoucherCode ||
      (voucherEval?.valid && voucherEval.promoType !== PromoType.FREESHIP
        ? voucherEval.voucherCode
        : null);
    const resolvedShippingPromoCode =
      appliedShippingVoucherCode ||
      (voucherEval?.valid
        ? voucherEval.shippingPromoCode ??
          voucherEval.shippingVoucherCode ??
          (voucherEval.promoType === PromoType.FREESHIP
            ? voucherEval.voucherCode
            : null)
        : null);

    // Intentionally send ZERO price fields — order-rma resolves authoritative prices server-side
    const res = await apiFetch<OrderDTO>('/bff/v1/storefront/orders', {
      method: 'POST',
      headers: {
        [HTTP_HEADERS.IDEMPOTENCY_KEY]: idempotencyKeyRef.current,
      },
      body: JSON.stringify({
        shippingAddress: {
          recipientName: recipientName.trim(),
          phone: phone.trim(),
          provinceCode: division.provinceCode || undefined,
          provinceName: division.provinceName.trim(),
          districtCode: division.districtCode || undefined,
          districtName: division.districtName.trim(),
          wardCode: division.wardCode || undefined,
          wardName: division.wardName.trim(),
          streetLine: streetLine.trim(),
        },
        shippingMethod,
        deliveryDate:
          shippingMethod === ShippingMethod.AHAMOVE_2H ? chosenDay?.isoDate ?? null : null,
        deliverySlot:
          shippingMethod === ShippingMethod.AHAMOVE_2H ? chosenSlot ?? null : null,
        paymentMethod,
        ...(returnUrl ? { returnUrl } : {}),
        voucherCode: resolvedVoucherCode,
        ...(resolvedShippingPromoCode
          ? { shippingPromoCode: resolvedShippingPromoCode }
          : {}),
        ...(effectiveLoyaltyPointsUsed > 0
          ? { loyaltyPointsUsed: effectiveLoyaltyPointsUsed }
          : {}),
        ...attributionFields,
        ...(voucherEval?.valid &&
        voucherEval.affiliateCode &&
        !attributionFields.affiliateCode
          ? { affiliateCode: voucherEval.affiliateCode }
          : {}),
        packagingOptionId: activePackaging?.id ?? null,
        giftNote: giftNote.trim() ? giftNote.trim().slice(0, 140) : null,
        customerEmail: customerEmail.trim() || null,
        vatInvoiceRequested,
        ...(vatInvoiceRequested && validatedBuyerVatInfo
          ? { buyerVatInfo: validatedBuyerVatInfo }
          : {}),
        items: cart.items.map((item) => ({
          skuId: item.skuId,
          qty: item.qty,
          bundleGroupId: item.bundleGroupId,
          fromAiTryon: item.fromAiTryon,
        })),
      }),
    });

    setSubmitting(false);

    if (!res.ok || !res.data) {
      if (res.error?.code === ErrorCode.COD_RISK_DEPOSIT_REQUIRED) {
        setCodDepositNotice(
          res.error.message ||
            'Đơn hàng giá trị cao hoặc điểm tin cậy COD thấp yêu cầu chuyển khoản QR tự động SePay MB Bank / VNPay hoặc cọc trước.',
        );
        setPaymentMethod(PaymentMethod.VIETQR);
      } else {
        setErrorMessage(
          res.error?.message || 'Không thể khởi tạo đơn hàng lúc này. Vui lòng thử lại.',
        );
      }
      return;
    }

    const order = res.data;
    void emitPixelEvent({
      eventName: PixelEventName.PURCHASE,
      orderCode: order.orderCode,
      valueVnd: order.totalAmountVnd,
      productIds: cart.items.map((item) => item.productId),
    });
    emitCartUpdated(null);
    refreshCartCount();

    const externalPaymentUrl = order.paymentIntent?.paymentUrl;
    if (
      (order.paymentMethod === PaymentMethod.VNPAY ||
        order.paymentMethod === PaymentMethod.MOMO) &&
      typeof externalPaymentUrl === 'string' &&
      /^https?:\/\//i.test(externalPaymentUrl)
    ) {
      if (typeof window !== 'undefined') {
        try {
          window.sessionStorage.setItem(
            'atelier_pending_payment_v1',
            JSON.stringify({
              orderId: order.id,
              orderCode: order.orderCode,
              provider: order.paymentMethod,
              amountVnd: order.totalAmountVnd,
              createdAt: new Date().toISOString(),
            }),
          );
        } catch {
          // Ignore private-mode storage restrictions
        }
        window.location.assign(externalPaymentUrl);
      }
      return;
    }

    if (
      order.paymentMethod === PaymentMethod.VIETQR &&
      order.status === OrderStatus.AWAITING_PAYMENT
    ) {
      if (typeof window !== 'undefined') {
        try {
          const extIntent = order.paymentIntent as ExtendedPaymentIntent | null | undefined;
          const bankDetails = resolveSePayBankDetails(extIntent);
          const compactOrderCode = order.orderCode.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
          const resolvedTransferContent =
            extIntent?.transferContent?.trim() || `TRYVIBE ${compactOrderCode}`;
          const qrCandidates = resolveSePayQrCandidates(
            extIntent,
            bankDetails,
            order.totalAmountVnd,
            resolvedTransferContent,
          );
          const localFallback =
            qrCandidates.find((c) => c.source === 'LOCAL_EMVCO')?.url ?? null;

          window.sessionStorage.setItem(
            PENDING_PAYMENT_STORAGE_KEY,
            JSON.stringify({
              orderId: order.id,
              orderCode: order.orderCode,
              provider: 'SEPAY',
              amountVnd: order.totalAmountVnd,
              sepayQrImageUrl:
                qrCandidates.find((c) => c.source === 'SEPAY_CDN')?.url ?? null,
              qrDataUrl: localFallback,
              vietQrPayload: extIntent?.vietQrPayload ?? null,
              transferContent: resolvedTransferContent,
              providerMode: extIntent?.providerMode ?? null,
              expiresAt:
                order.reservationExpiresAt ?? extIntent?.expiresAt ?? null,
              bankInfo: {
                bankBin: bankDetails.bankBin,
                bankCode: bankDetails.bankCode,
                bankName: bankDetails.bankName,
                accountNo: bankDetails.accountNo,
                accountName: bankDetails.accountName,
              },
              createdAt: new Date().toISOString(),
            }),
          );
        } catch {
          // Ignore private-mode storage restrictions
        }
      }
      setQrCandidateIdx(0);
      setSepayStatusNotice(null);
      setCreatedOrder(order);
      // The QR screen replaces this page: show it from the top, not from where the button was
      window.scrollTo(0, 0);
      return;
    }

    router.push(`/don-hang/${encodeURIComponent(order.orderCode)}`);
  };

  const handleCheckSePayStatus = async () => {
    if (!createdOrder || checkingSePay) return;
    setCheckingSePay(true);
    setErrorMessage(null);
    setSepayStatusNotice(null);

    const res = await apiFetch<SePayOrderStatusDTO>(
      `/bff/v1/payments/sepay/status/${encodeURIComponent(createdOrder.orderCode)}`,
      { timeoutMs: 12_000 },
    );

    setCheckingSePay(false);
    if (!res.ok || !res.data) {
      setSepayStatusNotice({
        kind: 'warning',
        text:
          res.error?.message ||
          'Chưa thể kết nối kiểm tra giao dịch SePay lúc này. Vui lòng thử lại sau vài giây.',
      });
      return;
    }

    if (res.data.paid) {
      setSepayStatusNotice({
        kind: 'success',
        text:
          res.data.message ||
          `Đã xác nhận thanh toán SePay cho đơn #${createdOrder.orderCode}. Đang chuyển tới trang theo dõi đơn hàng...`,
      });
      cleanupOrderTracking();
      clearPendingPaymentStorage();
      refreshCartCount();
      router.push(`/don-hang/${encodeURIComponent(createdOrder.orderCode)}`);
      return;
    }

    const upperStatus = res.data.status.toUpperCase();
    if (upperStatus === 'EXPIRED' || upperStatus === 'FAILED') {
      setSepayStatusNotice({
        kind: 'warning',
        text:
          res.data.message ||
          'Mã QR đơn hàng này đã hết hạn hoặc giao dịch thất bại. Vui lòng tạo đơn mới nếu bạn chưa chuyển khoản.',
      });
      return;
    }

    setSepayStatusNotice({
      kind: 'info',
      text:
        res.data.message ||
        'Chưa ghi nhận chuyển khoản khớp đơn hàng. Nếu bạn vừa chuyển, vui lòng đợi 5–15 giây để MB Bank báo về SePay rồi nhấn kiểm tra lại.',
    });
  };

  const handleSimulateDevWebhook = async () => {
    if (!createdOrder) return;
    setSimulatingPayment(true);
    setErrorMessage(null);
    setSepayStatusNotice(null);

    const res = await apiFetch<Record<string, unknown>>(
      '/bff/v1/storefront/payments/sepay/simulate',
      {
        method: 'POST',
        body: JSON.stringify({
          orderId: createdOrder.id,
          orderCode: createdOrder.orderCode,
          amountVnd: createdOrder.totalAmountVnd,
        }),
      },
    );

    setSimulatingPayment(false);
    if (!res.ok) {
      setErrorMessage(
        res.error?.message || 'Không thể giả lập chuyển khoản SePay lúc này.',
      );
      return;
    }

    setSepayStatusNotice({
      kind: 'success',
      text: `Đã giả lập chuyển khoản SePay thành công cho đơn #${createdOrder.orderCode}. Đang cập nhật trạng thái...`,
    });
  };

  const showDevSimulateButton =
    process.env.NEXT_PUBLIC_PAYMENT_MODE !== 'live';

  // VIETQR / SEPAY LIVE PAYMENT STAGE
  if (createdOrder && createdOrder.status === OrderStatus.AWAITING_PAYMENT) {
    const intent = createdOrder.paymentIntent as ExtendedPaymentIntent | null | undefined;
    const isSePayLive = intent?.providerMode === 'LIVE';
    const bankDetails = resolveSePayBankDetails(intent);
    const compactOrderCode = createdOrder.orderCode
      .replace(/[^A-Za-z0-9]/g, '')
      .toUpperCase();
    const transferContent =
      intent?.transferContent?.trim() || `TRYVIBE ${compactOrderCode}`;
    const qrPayload =
      intent?.vietQrPayload ||
      `VIETQR|TRYVIBE|${bankDetails.bankBin}|${bankDetails.accountNo}|${createdOrder.totalAmountVnd}|${transferContent}`;

    const qrCandidates = resolveSePayQrCandidates(
      intent,
      bankDetails,
      createdOrder.totalAmountVnd,
      transferContent,
    );
    const activeQrCandidate =
      qrCandidateIdx >= 0 && qrCandidateIdx < qrCandidates.length
        ? qrCandidates[qrCandidateIdx]
        : null;
    const isExpiredCountdown = countdownSec <= 0;

    return (
      <div className="mx-auto max-w-4xl px-6 py-12 lg:px-10">
        <div
          data-testid="checkout-sepay-stage"
          className="rounded-[28px] border border-[#B08A4A]/40 bg-[#FBF7EF] p-7 shadow-xl sm:p-10"
        >
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#B08A4A]/25 pb-5">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <p className="eyebrow text-[#8A672C]">
                  Chuyển khoản QR tự động · SePay MB Bank · Giữ kho 15 phút
                </p>
                <span
                  data-testid="checkout-sepay-mode-badge"
                  className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[10px] font-semibold uppercase tracking-[0.14em] ${
                    isSePayLive
                      ? 'border-emerald-700/35 bg-emerald-50 text-emerald-900'
                      : 'border-[#B08A4A]/50 bg-[#F4EBDA] text-[#5C431C]'
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      isSePayLive ? 'bg-emerald-600' : 'bg-[#B08A4A]'
                    }`}
                  />
                  {isSePayLive
                    ? 'SePay Live · Tự động 5–15 giây'
                    : 'SePay MB Bank · Tự động xác nhận'}
                </span>
              </div>
              <h1 className="mt-1.5 font-editorial text-4xl font-light text-[#1C1410]">
                Đơn hàng #{createdOrder.orderCode}
              </h1>
            </div>
            <div
              data-testid="checkout-sepay-countdown"
              className={`shrink-0 whitespace-nowrap rounded-full border px-4 py-2 font-mono text-sm tabular-nums ${
                isExpiredCountdown
                  ? 'border-red-400/70 bg-red-50 font-semibold text-red-900'
                  : 'border-[#B08A4A]/50 bg-[#1C1410] text-[#EBCF8F]'
              }`}
            >
              {isExpiredCountdown
                ? 'Hết hạn giữ kho (00:00)'
                : `Còn ${formatMmSs(countdownSec)}`}
            </div>
          </div>

          {copiedToast ? (
            <div
              role="status"
              data-testid="checkout-copy-toast"
              className="mt-4 flex items-center justify-between gap-2 rounded-2xl border border-[#B08A4A]/50 bg-[#1C1410] px-4 py-2.5 text-xs text-[#EBCF8F] shadow-sm"
            >
              <span className="font-medium">✓ {copiedToast}</span>
              <span className="text-[10px] uppercase tracking-[0.16em] opacity-80">
                SePay MB Bank
              </span>
            </div>
          ) : null}

          <div className="mt-7 grid items-start gap-8 md:grid-cols-[280px_1fr]">
            {/* SePay VietQR Code Image with automatic onError fallback to local EMVCo qrDataUrl */}
            <div className="mx-auto flex w-full max-w-[280px] flex-col items-center rounded-3xl border border-[#B08A4A]/35 bg-white p-5 shadow-md">
              <div className="mb-2.5 flex w-full items-center justify-between gap-2 text-[10px] font-semibold uppercase tracking-[0.14em] text-[#8A672C]">
                <span>SePay VietQR</span>
                <span className="rounded-full bg-[#F4EBDA] px-2 py-0.5 font-mono text-[10px] text-[#5C431C]">
                  {bankDetails.bankCode} · {bankDetails.bankBin}
                </span>
              </div>
              {activeQrCandidate ? (
                <img
                  src={activeQrCandidate.url}
                  alt={`Mã VietQR SePay ${bankDetails.bankShortName} đơn hàng ${createdOrder.orderCode}`}
                  data-testid="checkout-sepay-qr-img"
                  data-qr-source={activeQrCandidate.source}
                  onError={() => {
                    setQrCandidateIdx((prev) => prev + 1);
                  }}
                  className="aspect-square w-full rounded-xl bg-white object-contain"
                />
              ) : (
                <div className="flex aspect-square w-full flex-col items-center justify-center rounded-xl border-2 border-dashed border-[#B08A4A]/45 bg-[#FBF7EF] p-4 text-center">
                  <span className="font-editorial text-2xl text-[#8A672C]">
                    SePay · {bankDetails.bankShortName}
                  </span>
                  <span className="mt-1 font-mono text-xs font-semibold text-[#1C1410]">
                    {bankDetails.accountNo}
                  </span>
                  <span className="mt-2 font-mono text-[11px] break-all text-[#2B2019]">
                    {transferContent}
                  </span>
                </div>
              )}
              <p className="mt-3 text-center text-[11px] leading-snug text-[#7A6A5B]">
                Mở ứng dụng ngân hàng để quét mã QR — số tiền &amp; nội dung chuyển khoản sẽ tự động
                điền sẵn.
              </p>
              {activeQrCandidate?.source === 'LOCAL_EMVCO' ? (
                <span className="mt-2 rounded-full border border-[#B08A4A]/35 bg-[#FBF7EF] px-2.5 py-0.5 text-[10px] text-[#7A6A5B]">
                  Mã EMVCo VietQR dự phòng chuẩn NAPAS 247
                </span>
              ) : null}
            </div>

            <div className="space-y-4">
              {/* Structured Bank Transfer Card with individual 1-click Copy buttons */}
              <div className="rounded-2xl border border-[#B08A4A]/30 bg-white p-4 text-xs shadow-xs sm:p-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-[10px] font-semibold uppercase tracking-[0.2em] text-[#8A672C]">
                    Thông tin chuyển khoản ngân hàng
                  </p>
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-2.5 py-0.5 text-[10px] font-medium text-emerald-900">
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-600" />
                    Tự động đối soát 24/7
                  </span>
                </div>

                <dl className="mt-3 divide-y divide-[#B08A4A]/15">
                  <div className="flex items-center justify-between gap-3 py-2.5 first:pt-0">
                    <div className="min-w-0">
                      <dt className="text-[11px] text-[#7A6A5B]">Ngân hàng</dt>
                      <dd
                        data-testid="checkout-sepay-bank-name"
                        className="mt-0.5 font-semibold text-[#1C1410]"
                      >
                        {bankDetails.bankDisplay}
                      </dd>
                      {bankDetails.bankSubtitle ? (
                        <p className="text-[10.5px] text-[#7A6A5B]">
                          {bankDetails.bankSubtitle}
                        </p>
                      ) : null}
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        void handleCopyField('bank', bankDetails.bankDisplay, 'Tên ngân hàng')
                      }
                      className={`shrink-0 whitespace-nowrap rounded-lg border px-2.5 py-1 text-[10px] font-medium uppercase tracking-[0.12em] transition-colors ${
                        copiedField === 'bank'
                          ? 'border-emerald-700/40 bg-emerald-50 text-emerald-900'
                          : 'border-[#B08A4A]/35 bg-[#FBF7EF] text-[#5C431C] hover:border-[#8A672C]'
                      }`}
                    >
                      {copiedField === 'bank' ? '✓ Đã chép' : 'Sao chép'}
                    </button>
                  </div>

                  <div className="flex items-center justify-between gap-3 py-2.5">
                    <div className="min-w-0">
                      <dt className="text-[11px] text-[#7A6A5B]">Số tài khoản</dt>
                      <dd
                        data-testid="checkout-sepay-account-no"
                        className="mt-0.5 whitespace-nowrap font-mono text-base font-semibold tracking-wider tabular-nums text-[#1C1410]"
                      >
                        {bankDetails.accountNo}
                      </dd>
                    </div>
                    <button
                      type="button"
                      data-testid="checkout-copy-account-no"
                      onClick={() =>
                        void handleCopyField(
                          'accountNo',
                          bankDetails.accountNo,
                          `Số tài khoản (${bankDetails.accountNo})`,
                        )
                      }
                      className={`shrink-0 whitespace-nowrap rounded-lg border px-2.5 py-1 text-[10px] font-medium uppercase tracking-[0.12em] transition-colors ${
                        copiedField === 'accountNo'
                          ? 'border-emerald-700/40 bg-emerald-50 text-emerald-900'
                          : 'border-[#B08A4A]/35 bg-[#FBF7EF] text-[#5C431C] hover:border-[#8A672C]'
                      }`}
                    >
                      {copiedField === 'accountNo' ? '✓ Đã chép' : 'Sao chép'}
                    </button>
                  </div>

                  <div className="flex items-center justify-between gap-3 py-2.5">
                    <div className="min-w-0">
                      <dt className="text-[11px] text-[#7A6A5B]">Chủ tài khoản</dt>
                      <dd
                        data-testid="checkout-sepay-account-name"
                        className="mt-0.5 font-semibold uppercase tracking-wide text-[#1C1410]"
                      >
                        {bankDetails.accountName}
                      </dd>
                    </div>
                    <button
                      type="button"
                      data-testid="checkout-copy-account-name"
                      onClick={() =>
                        void handleCopyField(
                          'accountName',
                          bankDetails.accountName,
                          `Chủ tài khoản (${bankDetails.accountName})`,
                        )
                      }
                      className={`shrink-0 whitespace-nowrap rounded-lg border px-2.5 py-1 text-[10px] font-medium uppercase tracking-[0.12em] transition-colors ${
                        copiedField === 'accountName'
                          ? 'border-emerald-700/40 bg-emerald-50 text-emerald-900'
                          : 'border-[#B08A4A]/35 bg-[#FBF7EF] text-[#5C431C] hover:border-[#8A672C]'
                      }`}
                    >
                      {copiedField === 'accountName' ? '✓ Đã chép' : 'Sao chép'}
                    </button>
                  </div>

                  <div className="flex items-center justify-between gap-3 py-2.5">
                    <div className="min-w-0">
                      <dt className="text-[11px] text-[#7A6A5B]">Số tiền chính xác</dt>
                      <dd
                        data-testid="checkout-sepay-amount"
                        className="mt-0.5 whitespace-nowrap font-editorial text-2xl font-medium tabular-nums text-[#1C1410]"
                      >
                        {FORMAT_VND(createdOrder.totalAmountVnd)}
                      </dd>
                    </div>
                    <button
                      type="button"
                      data-testid="checkout-copy-amount"
                      onClick={() =>
                        void handleCopyField(
                          'amount',
                          String(Math.round(createdOrder.totalAmountVnd)),
                          `Số tiền (${FORMAT_VND(createdOrder.totalAmountVnd)})`,
                        )
                      }
                      className={`shrink-0 whitespace-nowrap rounded-lg border px-2.5 py-1 text-[10px] font-medium uppercase tracking-[0.12em] transition-colors ${
                        copiedField === 'amount'
                          ? 'border-emerald-700/40 bg-emerald-50 text-emerald-900'
                          : 'border-[#B08A4A]/35 bg-[#FBF7EF] text-[#5C431C] hover:border-[#8A672C]'
                      }`}
                    >
                      {copiedField === 'amount' ? '✓ Đã chép' : 'Sao chép'}
                    </button>
                  </div>
                </dl>

                {/* Highlighted Transfer Content for SePay Auto-Matching */}
                <div className="mt-3 rounded-xl border border-[#B08A4A]/45 bg-[#F4EBDA]/80 p-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-[#8A672C]">
                        Nội dung chuyển khoản (bắt buộc)
                      </p>
                      <code
                        data-testid="checkout-sepay-transfer-content"
                        className="mt-1 inline-block rounded bg-white px-2.5 py-1 font-mono text-sm font-semibold text-[#1C1410]"
                      >
                        {transferContent}
                      </code>
                    </div>
                    <button
                      type="button"
                      data-testid="checkout-copy-transfer-content"
                      onClick={() =>
                        void handleCopyField(
                          'content',
                          transferContent,
                          `Nội dung chuyển khoản (${transferContent})`,
                        )
                      }
                      className={`shrink-0 whitespace-nowrap rounded-lg px-3 py-1.5 text-[10px] font-medium uppercase tracking-[0.14em] transition-colors ${
                        copiedField === 'content'
                          ? 'bg-emerald-800 text-emerald-50'
                          : 'bg-[#1C1410] text-[#EBCF8F] hover:bg-[#2E2118]'
                      }`}
                    >
                      {copiedField === 'content' ? '✓ Đã sao chép' : 'Sao chép nội dung'}
                    </button>
                  </div>
                  <p className="mt-2 text-[11px] leading-relaxed text-[#5C431C]">
                    Giữ nguyên nội dung chuyển khoản để SePay tự động xác nhận đơn trong 5–15 giây.
                  </p>
                </div>
              </div>

              {/* Compact EMVCo VietQR Payload Box */}
              <div className="rounded-xl border border-[#B08A4A]/25 bg-white p-3 text-xs">
                <p className="text-[10px] uppercase tracking-[0.18em] text-[#8A672C]">
                  Chuỗi EMVCo VietQR Payload
                </p>
                <div className="mt-1.5 flex items-center gap-2">
                  <input
                    type="text"
                    readOnly
                    value={qrPayload}
                    aria-label="VietQR Payload"
                    className="min-w-0 flex-1 rounded-lg bg-[#FBF7EF] px-2.5 py-1.5 font-mono text-[11px] text-[#2B2019]"
                  />
                  <button
                    type="button"
                    onClick={() =>
                      void handleCopyField('payload', qrPayload, 'Chuỗi EMVCo VietQR')
                    }
                    className={`shrink-0 whitespace-nowrap rounded-lg px-3 py-1.5 text-[10px] uppercase tracking-[0.14em] transition-colors ${
                      copiedField === 'payload'
                        ? 'bg-emerald-800 text-emerald-50'
                        : 'bg-[#1C1410] text-[#EBCF8F]'
                    }`}
                  >
                    {copiedField === 'payload' ? '✓ Đã chép' : 'Sao chép'}
                  </button>
                </div>
              </div>

              <div className="flex items-start gap-2.5 rounded-xl border border-[#B08A4A]/25 bg-white/75 px-3.5 py-2.5 text-xs leading-relaxed text-[#5C4B41]">
                <span className="mt-1.5 h-2 w-2 shrink-0 animate-pulse rounded-full bg-emerald-600" />
                <p>
                  Đang tự động lắng nghe tín hiệu đối soát SePay thời gian thực (Socket.io &amp;
                  đồng bộ định kỳ) — trang sẽ tự động chuyển sang theo dõi đơn hàng ngay khi giao
                  dịch MB Bank hoàn tất.
                </p>
              </div>

              {sepayStatusNotice ? (
                <p
                  role="status"
                  data-testid="checkout-sepay-status-notice"
                  className={`rounded-xl border px-3.5 py-2.5 text-xs ${
                    sepayStatusNotice.kind === 'success'
                      ? 'border-emerald-300 bg-emerald-50 text-emerald-950'
                      : sepayStatusNotice.kind === 'warning'
                        ? 'border-red-300 bg-red-50 text-red-900'
                        : 'border-[#B08A4A]/45 bg-[#F4EBDA]/80 text-[#3B2E25]'
                  }`}
                >
                  {sepayStatusNotice.text}
                </p>
              ) : null}

              {errorMessage ? (
                <p className="rounded-xl border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-900">
                  {errorMessage}
                </p>
              ) : null}

              <div className="flex flex-wrap items-center gap-3 pt-1">
                <button
                  type="button"
                  data-testid="sepay-check-status-btn"
                  disabled={checkingSePay}
                  onClick={() => void handleCheckSePayStatus()}
                  className="btn btn--gold !px-5 !py-2.5 !text-xs disabled:opacity-50"
                >
                  {checkingSePay
                    ? 'Đang kiểm tra giao dịch SePay...'
                    : 'Tôi đã chuyển khoản · Kiểm tra ngay'}
                </button>

                <Link
                  href={`/don-hang/${encodeURIComponent(createdOrder.orderCode)}`}
                  className="btn btn--line !px-5 !py-2.5 !text-xs"
                >
                  Theo dõi đơn #{createdOrder.orderCode}
                </Link>

                {showDevSimulateButton ? (
                  <button
                    type="button"
                    data-testid="sepay-dev-simulate-btn"
                    disabled={simulatingPayment}
                    onClick={() => void handleSimulateDevWebhook()}
                    className="rounded-full border border-[#8A672C]/50 bg-[#F4EBDA] px-4 py-2.5 text-[11px] font-medium tracking-[0.12em] text-[#5C431C] transition-colors hover:bg-[#EBCF8F] disabled:opacity-50"
                  >
                    {simulatingPayment
                      ? 'Đang giả lập SePay...'
                      : 'Giả lập chuyển khoản SePay (Dev)'}
                  </button>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-7xl px-4 py-10 sm:px-6 lg:px-10 lg:py-14">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#B08A4A]/25 pb-7">
        <div>
          <p className="eyebrow text-[#8A672C]">Thanh toán Một trang · Quiet Luxury</p>
          <h1 className="mt-2 font-editorial text-4xl font-light text-[#1C1410] sm:text-5xl">
            Hoàn tất đơn hàng TryVibe
          </h1>
        </div>
        <Link
          href="/bo-suu-tap"
          className="text-xs uppercase tracking-[0.18em] text-[#8A672C] underline underline-offset-4"
        >
          ← Tiếp tục chọn thiết kế
        </Link>
      </div>

      {loading ? (
        <div className="py-16 text-center text-sm text-[#7A6A5B]">
          Đang tải giỏ hàng và sổ địa chỉ của bạn...
        </div>
      ) : !cart || cart.items.length === 0 ? (
        <div className="mx-auto my-14 max-w-lg rounded-[28px] border border-[#B08A4A]/30 bg-[#FBF7EF] p-10 text-center">
          <p className="eyebrow">Giỏ hàng đang trống</p>
          <h2 className="mt-2 font-editorial text-3xl text-[#1C1410]">
            Chưa có thiết kế nào sẵn sàng thanh toán
          </h2>
          <p className="mt-3 text-sm text-[#7A6A5B]">
            Chọn sản phẩm từ bộ sưu tập hoặc phối trọn bộ tại Phòng Phối Đồ để nhận
            ưu đãi Combo −5% / −10%.
          </p>
          <div className="mt-6 flex flex-wrap justify-center gap-3">
            <Link href="/bo-suu-tap" className="btn btn--gold !py-3">
              Khám phá Bộ sưu tập
            </Link>
            <Link href="/phoi-do" className="btn btn--line !py-3">
              Mở Phòng Phối Đồ
            </Link>
          </div>
        </div>
      ) : (
        <div className="mt-9 grid items-start gap-8 lg:grid-cols-[1.28fr_0.92fr]">
          {/* LEFT: 3 STREAMLINED EDITORIAL STEPS */}
          <div className="space-y-8">
            {/* BƯỚC 1: ĐỊA CHỈ & GIAO VẬN THÔNG MINH */}
            <section className="rounded-[28px] border border-[#B08A4A]/28 bg-white/90 p-6 shadow-sm sm:p-7">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="eyebrow text-[#8A672C]">Bước 1 / 3</p>
                  <h2 className="mt-1 font-editorial text-3xl font-light text-[#1C1410]">
                    Địa chỉ &amp; Giao vận Thông minh
                  </h2>
                </div>
                {savedAddresses.length > 0 ? (
                  <span className="rounded-full bg-[#F4EBDA] px-3 py-1 text-[11px] text-[#8A672C]">
                    {savedAddresses.length} địa chỉ đã lưu
                  </span>
                ) : null}
              </div>

              {/* Saved Addresses quick picker when logged in */}
              {savedAddresses.length > 0 ? (
                <>
                  <div className="mt-4 grid gap-2.5 sm:grid-cols-2">
                    {savedAddressesPagination.pageItems.map((addr) => {
                      const active = selectedAddressId === addr.id;
                      return (
                        <button
                          key={addr.id}
                          type="button"
                          onClick={() => applySavedAddress(addr)}
                          className={`rounded-2xl border p-3.5 text-left text-xs transition-colors ${
                            active
                              ? 'border-[#1C1410] bg-[#1C1410] text-[#FBF7EF]'
                              : 'border-[#B08A4A]/30 bg-[#FBF7EF] text-[#2B2019] hover:border-[#8A672C]'
                          }`}
                        >
                          <p className="font-medium">
                            {addr.recipientName} · {addr.phone}
                          </p>
                          <p className="mt-1 opacity-80">
                            {addr.streetLine}, {addr.wardName}, {addr.districtName},{' '}
                            {addr.provinceName}
                          </p>
                        </button>
                      );
                    })}
                  </div>
                  <PaginationBar
                    page={savedAddressesPagination.page}
                    totalPages={savedAddressesPagination.totalPages}
                    totalItems={savedAddressesPagination.totalItems}
                    pageSize={savedAddressesPagination.pageSize}
                    pageSizeOptions={[4, 8]}
                    itemLabel="địa chỉ đã lưu"
                    compact
                    ariaLabel="Phân trang địa chỉ giao hàng đã lưu"
                    onPageChange={savedAddressesPagination.setPage}
                    onPageSizeChange={savedAddressesPagination.setPageSize}
                  />
                </>
              ) : null}

              {/* Inline Vietnamese Address Form */}
              <div className="mt-5 grid gap-3 sm:grid-cols-2">
                <label className="text-xs">
                  <span className="text-[#6B5B4C]">Họ tên người nhận *</span>
                  <input
                    type="text"
                    required
                    value={recipientName}
                    onChange={(e) => {
                      setSelectedAddressId('custom');
                      setRecipientName(e.target.value);
                    }}
                    placeholder="Nguyễn Minh Anh"
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF]/60 px-3.5 py-2.5 text-sm text-[#1C1410] outline-none focus:border-[#8A672C]"
                  />
                </label>

                <label className="text-xs">
                  <span className="text-[#6B5B4C]">Số điện thoại *</span>
                  <input
                    type="tel"
                    required
                    value={phone}
                    onChange={(e) => {
                      setSelectedAddressId('custom');
                      setPhone(e.target.value);
                    }}
                    placeholder="0912345678"
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF]/60 px-3.5 py-2.5 text-sm text-[#1C1410] outline-none focus:border-[#8A672C]"
                  />
                </label>

                <label className="text-xs sm:col-span-2">
                  <span className="text-[#6B5B4C]">Email nhận xác nhận &amp; ảnh đóng gói</span>
                  <input
                    type="email"
                    value={customerEmail}
                    onChange={(e) => setCustomerEmail(e.target.value)}
                    placeholder="ten@gmail.com"
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF]/60 px-3.5 py-2.5 text-sm text-[#1C1410] outline-none focus:border-[#8A672C]"
                  />
                </label>

                <label className="text-xs">
                  <span className="text-[#6B5B4C]">Tỉnh / Thành phố *</span>
                  <select
                    required
                    value={division.provinceCode}
                    onChange={(e) => {
                      setSelectedAddressId('custom');
                      setDivision(selectProvinceCascade(e.target.value));
                    }}
                    data-testid="checkout-province-select"
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF]/60 px-3.5 py-2.5 text-sm text-[#1C1410] outline-none focus:border-[#8A672C]"
                  >
                    {!VN_PROVINCES.some((p) => p.code === division.provinceCode) &&
                    division.provinceName ? (
                      <option value={division.provinceCode}>{division.provinceName}</option>
                    ) : null}
                    {VN_PROVINCES.map((p) => (
                      <option key={p.code} value={p.code}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="text-xs">
                  <span className="text-[#6B5B4C]">Quận / Huyện *</span>
                  <select
                    required
                    value={division.districtCode}
                    onChange={(e) => {
                      setSelectedAddressId('custom');
                      setDivision(
                        selectDistrictCascade(division.provinceCode, e.target.value),
                      );
                    }}
                    data-testid="checkout-district-select"
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF]/60 px-3.5 py-2.5 text-sm text-[#1C1410] outline-none focus:border-[#8A672C]"
                  >
                    {(() => {
                      const districts = getDistrictsByProvinceCode(division.provinceCode);
                      const hasCurrent = districts.some(
                        (d) => d.code === division.districtCode,
                      );
                      return (
                        <>
                          {!hasCurrent && division.districtName ? (
                            <option value={division.districtCode}>
                              {division.districtName}
                            </option>
                          ) : null}
                          {districts.map((d) => (
                            <option key={d.code} value={d.code}>
                              {d.name}
                            </option>
                          ))}
                        </>
                      );
                    })()}
                  </select>
                </label>

                <label className="text-xs">
                  <span className="text-[#6B5B4C]">Phường / Xã *</span>
                  <select
                    required
                    value={division.wardCode}
                    onChange={(e) => {
                      setSelectedAddressId('custom');
                      setDivision(
                        selectWardCascade(
                          division.provinceCode,
                          division.districtCode,
                          e.target.value,
                        ),
                      );
                    }}
                    data-testid="checkout-ward-select"
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF]/60 px-3.5 py-2.5 text-sm text-[#1C1410] outline-none focus:border-[#8A672C]"
                  >
                    {(() => {
                      const wards = getWardsByDistrictCode(
                        division.provinceCode,
                        division.districtCode,
                      );
                      const hasCurrent = wards.some((w) => w.code === division.wardCode);
                      return (
                        <>
                          {!hasCurrent && division.wardName ? (
                            <option value={division.wardCode}>{division.wardName}</option>
                          ) : null}
                          {wards.map((w) => (
                            <option key={w.code} value={w.code}>
                              {w.name}
                            </option>
                          ))}
                        </>
                      );
                    })()}
                  </select>
                </label>

                <label className="text-xs">
                  <span className="text-[#6B5B4C]">Số nhà, tên đường *</span>
                  <input
                    type="text"
                    required
                    value={streetLine}
                    onChange={(e) => {
                      setSelectedAddressId('custom');
                      setStreetLine(e.target.value);
                    }}
                    placeholder="28 Tràng Tiền"
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF]/60 px-3.5 py-2.5 text-sm text-[#1C1410] outline-none focus:border-[#8A672C]"
                  />
                </label>
              </div>

              {/* 4 Smart Shipping Methods */}
              <div className="mt-6 space-y-2.5 border-t border-[#B08A4A]/20 pt-5">
                <p className="text-[11px] font-medium uppercase tracking-[0.2em] text-[#8A672C]">
                  Chọn phương thức giao vận
                </p>

                <div className="grid gap-2.5 sm:grid-cols-2">
                  {[
                    {
                      method: ShippingMethod.GHN,
                      title: 'GHN Tiêu chuẩn (1–3 ngày)',
                      desc: 'Miễn phí từ 2.000.000₫ · Hộp chống nhăn, đồng kiểm khi nhận hàng.',
                      feeLabel:
                        subtotalVnd - comboDiscountVnd >= freeShipThreshold
                          ? 'Miễn phí'
                          : '35.000₫',
                    },
                    {
                      method: ShippingMethod.GHTK,
                      title: 'GHTK Toàn quốc',
                      desc: 'Miễn phí từ 2.000.000₫ · Giao tận cửa khắp 63 tỉnh thành.',
                      feeLabel:
                        subtotalVnd - comboDiscountVnd >= freeShipThreshold
                          ? 'Miễn phí'
                          : '30.000₫',
                    },
                    {
                      method: ShippingMethod.AHAMOVE_2H,
                      title: 'Giao hỏa tốc 2 giờ',
                      desc: 'Chọn chính xác khung 2 giờ giao nội thành Hà Nội & TP.HCM.',
                      feeLabel: '45.000₫',
                    },
                    {
                      method: ShippingMethod.PICKUP,
                      title: 'Nhận tại Showroom TryVibe',
                      desc: '28 Tràng Tiền, Hoàn Kiếm (HN) & 14 Xuân Thủy, Thảo Điền (TP.HCM).',
                      feeLabel: 'Miễn phí',
                    },
                  ].map((opt) => {
                    const selected = shippingMethod === opt.method;
                    return (
                      <button
                        key={opt.method}
                        type="button"
                        onClick={() => setShippingMethod(opt.method)}
                        className={`flex flex-col justify-between rounded-2xl border p-4 text-left transition-all ${
                          selected
                            ? 'border-[#1C1410] bg-[#1C1410] text-[#FBF7EF] shadow-md'
                            : 'border-[#B08A4A]/30 bg-[#FBF7EF]/70 text-[#2B2019] hover:border-[#8A672C]'
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <span className="text-sm font-medium">{opt.title}</span>
                          <span
                            className={`shrink-0 text-xs font-medium ${
                              selected ? 'text-[#EBCF8F]' : 'text-[#8A672C]'
                            }`}
                          >
                            {opt.feeLabel}
                          </span>
                        </div>
                        <p className="mt-1.5 text-[11px] opacity-75">{opt.desc}</p>
                      </button>
                    );
                  })}
                </div>

                {/* Express 2H Day & 5 Two-Hour Slot Picker (#odDays & #odSlots) */}
                {shippingMethod === ShippingMethod.AHAMOVE_2H ? (
                  <div className="mt-4 space-y-3 rounded-2xl border border-[#B08A4A]/35 bg-[#F4EBDA]/60 p-4">
                    <p className="text-[11px] font-medium uppercase tracking-[0.2em] text-[#8A672C]">
                      Chọn ngày &amp; khung giờ giao hỏa tốc 2 giờ
                    </p>

                    <div id="odDays" className="seg grid grid-cols-3 gap-2">
                      {deliveryDays.map((day, idx) => {
                        const active = idx === deliveryDayIdx;
                        return (
                          <button
                            key={day.isoDate}
                            type="button"
                            aria-pressed={active}
                            onClick={() => setDeliveryDayIdx(idx)}
                            className={`flex flex-col items-center rounded-xl border px-3 py-2 text-center transition-colors ${
                              active
                                ? 'on border-[#1C1410] bg-[#1C1410] text-[#EBCF8F]'
                                : 'border-[#8A672C]/30 bg-white text-[#2B2019]'
                            }`}
                          >
                            <b className="font-editorial text-lg font-medium">{day.label}</b>
                            <small className="text-[11px] opacity-75">{day.dm}</small>
                          </button>
                        );
                      })}
                    </div>

                    <div id="odSlots" className="chips flex flex-wrap gap-2">
                      {TWO_HOUR_SLOTS.map((slot, idx) => {
                        const active = idx === deliverySlotIdx;
                        return (
                          <button
                            key={slot}
                            type="button"
                            aria-pressed={active}
                            onClick={() => setDeliverySlotIdx(idx)}
                            className={`rounded-full border px-3.5 py-1.5 text-xs transition-colors ${
                              active
                                ? 'on border-[#1C1410] bg-[#1C1410] text-[#EBCF8F]'
                                : 'border-[#8A672C]/30 bg-white text-[#2B2019]'
                            }`}
                          >
                            {slot}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : null}
              </div>
            </section>

            {/* BƯỚC 2: ƯU ĐÃI COMBO, VOUCHER XẾP CHỒNG, LOYALTY & THIỆP QUÀ */}
            <section className="rounded-[28px] border border-[#B08A4A]/28 bg-white/90 p-6 shadow-sm sm:p-7">
              <p className="eyebrow text-[#8A672C]">Bước 2 / 3</p>
              <h2 className="mt-1 font-editorial text-3xl font-light text-[#1C1410]">
                Ưu đãi Combo, Mã Voucher, Điểm thưởng &amp; Thiệp quà
              </h2>

              {/* Stacked Voucher Evaluation (1 PRODUCT + 1 SHIPPING simultaneously) */}
              <div className="mt-5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label
                    htmlFor="checkout-voucher"
                    className="block text-[11px] font-medium uppercase tracking-[0.2em] text-[#8A672C]"
                  >
                    Mã ưu đãi TryVibe (Áp dụng đồng thời 1 Mã sản phẩm + 1 Mã Freeship)
                  </label>
                  <div className="flex flex-wrap gap-1.5">
                    {appliedProductVoucherCode ? (
                      <span
                        data-testid="checkout-applied-product-voucher"
                        className="inline-flex items-center gap-1.5 rounded-full bg-[#1C1410] px-3 py-0.5 text-[10px] font-medium text-[#EBCF8F]"
                      >
                        Sản phẩm: {appliedProductVoucherCode}
                        <button
                          type="button"
                          onClick={() => void handleClearProductVoucher()}
                          aria-label="Gỡ mã giảm giá sản phẩm"
                          className="ml-0.5 opacity-80 hover:opacity-100"
                        >
                          ×
                        </button>
                      </span>
                    ) : null}
                    {appliedShippingVoucherCode ? (
                      <span
                        data-testid="checkout-applied-shipping-voucher"
                        className="inline-flex items-center gap-1.5 rounded-full bg-emerald-900 px-3 py-0.5 text-[10px] font-medium text-emerald-50"
                      >
                        Freeship: {appliedShippingVoucherCode}
                        <button
                          type="button"
                          onClick={() => void handleClearShippingVoucher()}
                          aria-label="Gỡ mã Freeship"
                          className="ml-0.5 opacity-80 hover:opacity-100"
                        >
                          ×
                        </button>
                      </span>
                    ) : null}
                  </div>
                </div>

                <div className="grid gap-2.5 sm:grid-cols-2">
                  {/* Product Voucher Input */}
                  <div className="flex gap-2">
                    <input
                      id="checkout-voucher"
                      type="text"
                      value={voucherInput}
                      onChange={(e) => setVoucherInput(e.target.value.toUpperCase())}
                      placeholder="Mã giảm giá / Mã KOL (VD: LINH10)"
                      className="min-w-0 flex-1 rounded-full border border-[#B08A4A]/40 bg-[#FBF7EF] px-4 py-2.5 font-mono text-xs uppercase text-[#1C1410] outline-none focus:border-[#8A672C]"
                    />
                    <button
                      type="button"
                      disabled={evaluatingVoucher}
                      onClick={() => void handleEvaluateVoucher(undefined, 'PRODUCT')}
                      className="shrink-0 rounded-full bg-[#1C1410] px-4 py-2.5 text-[11px] uppercase tracking-[0.14em] text-[#EBCF8F] disabled:opacity-50"
                    >
                      {evaluatingVoucher ? '...' : 'Áp dụng'}
                    </button>
                  </div>

                  {/* Shipping / Freeship Voucher Input */}
                  <div className="flex gap-2">
                    <input
                      id="checkout-shipping-voucher"
                      data-testid="checkout-shipping-voucher-input"
                      type="text"
                      value={shippingVoucherInput}
                      onChange={(e) =>
                        setShippingVoucherInput(e.target.value.toUpperCase())
                      }
                      placeholder="Mã Freeship (xếp chồng)"
                      className="min-w-0 flex-1 rounded-full border border-[#B08A4A]/40 bg-[#FBF7EF] px-4 py-2.5 font-mono text-xs uppercase text-[#1C1410] outline-none focus:border-[#8A672C]"
                    />
                    <button
                      type="button"
                      data-testid="checkout-shipping-voucher-btn"
                      disabled={evaluatingVoucher}
                      onClick={() => void handleApplyShippingVoucher()}
                      className="shrink-0 rounded-full border border-[#1C1410] bg-white px-4 py-2.5 text-[11px] uppercase tracking-[0.14em] text-[#1C1410] transition-colors hover:bg-[#1C1410] hover:text-[#EBCF8F] disabled:opacity-50"
                    >
                      {evaluatingVoucher ? '...' : 'Freeship'}
                    </button>
                  </div>
                </div>

                <div
                  data-testid="checkout-live-promotions"
                  className="flex flex-wrap items-center gap-1.5"
                >
                  {promotionsLoading ? (
                    <span className="text-[11px] text-[#7A6A5B]">
                      Đang tải các chương trình ưu đãi đang mở...
                    </span>
                  ) : activePromotions.length > 0 ? (
                    <>
                      {activePromotionsPagination.pageItems.map((promo) => {
                        const shippingPromo = isShippingPromotion(promo);
                        const isApplied = shippingPromo
                          ? appliedShippingVoucherCode?.toUpperCase() ===
                            promo.code.toUpperCase()
                          : appliedProductVoucherCode?.toUpperCase() ===
                            promo.code.toUpperCase();
                        return (
                          <button
                            key={promo.id}
                            type="button"
                            data-testid="checkout-promo-chip"
                            data-stacking-group={shippingPromo ? 'SHIPPING' : 'PRODUCT'}
                            onClick={() =>
                              void handleEvaluateVoucher(
                                promo.code,
                                shippingPromo ? 'SHIPPING' : 'PRODUCT',
                              )
                            }
                            className={`rounded-full border px-3 py-1 text-[11px] transition-colors ${
                              isApplied
                                ? 'border-[#1C1410] bg-[#1C1410] text-[#EBCF8F]'
                                : shippingPromo
                                  ? 'border-emerald-700/35 bg-emerald-50/75 text-emerald-950 hover:bg-emerald-100'
                                  : 'border-[#B08A4A]/35 bg-[#F4EBDA]/70 text-[#5C431C] hover:bg-[#EBCF8F]'
                            }`}
                          >
                            <span className="mr-1 text-[9px] uppercase tracking-[0.12em] opacity-75">
                              {shippingPromo ? '[Freeship]' : '[Sản phẩm]'}
                            </span>
                            <strong>{promo.code}</strong> · {formatPromotionHint(promo)}
                          </button>
                        );
                      })}
                      <PaginationBar
                        page={activePromotionsPagination.page}
                        totalPages={activePromotionsPagination.totalPages}
                        totalItems={activePromotionsPagination.totalItems}
                        pageSize={activePromotionsPagination.pageSize}
                        pageSizeOptions={[10, 20, 50]}
                        itemLabel="mã ưu đãi"
                        compact
                        className="mt-2 w-full"
                        ariaLabel="Phân trang mã ưu đãi đang mở"
                        onPageChange={activePromotionsPagination.setPage}
                        onPageSizeChange={activePromotionsPagination.setPageSize}
                      />
                    </>
                  ) : (
                    <span className="text-[11px] text-[#7A6A5B]">
                      Hiện chưa có mã ưu đãi công khai nào đang mở — bạn vẫn có thể nhập mã
                      riêng nếu có.
                    </span>
                  )}
                </div>

                {voucherEval ? (
                  <p
                    role="status"
                    data-testid="checkout-voucher-status"
                    className={`rounded-xl px-3.5 py-2 text-xs ${
                      voucherEval.valid
                        ? 'border border-emerald-300 bg-emerald-50 text-emerald-900'
                        : 'border border-amber-300 bg-amber-50 text-amber-900'
                    }`}
                  >
                    {voucherEval.valid
                      ? `Đã áp dụng ưu đãi${appliedProductVoucherCode ? ` [${appliedProductVoucherCode}]` : ''}${voucherEval.affiliateCode ? ` (Ưu đãi KOL ${voucherEval.affiliateCode})` : ''}${appliedShippingVoucherCode ? ` + [${appliedShippingVoucherCode}]` : ''}: tiết kiệm ${FORMAT_VND(voucherDiscountVnd + shippingDiscountVnd)}${comboDiscountVnd > 0 ? ` (+ Combo Set ${FORMAT_VND(comboDiscountVnd)})` : ''} (phân bổ theo từng thiết kế).`
                      : voucherEval.reason || 'Mã ưu đãi chưa đủ điều kiện áp dụng.'}
                  </p>
                ) : null}
              </div>

              {/* Đổi điểm Loyalty (1 điểm = 1.000₫, tối đa 20% giá trị hàng hóa) */}
              <div
                data-testid="checkout-loyalty-card"
                className="mt-6 rounded-2xl border border-[#B08A4A]/35 bg-[#FBF7EF]/85 p-4 sm:p-5"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <p className="text-[10px] font-semibold uppercase tracking-[0.2em] text-[#8A672C]">
                      TryVibe Privé · Đổi điểm Loyalty
                    </p>
                    <h3 className="mt-0.5 font-editorial text-2xl font-light text-[#1C1410]">
                      Quy đổi điểm thưởng trực tiếp
                    </h3>
                  </div>
                  {isAuthenticated && loyaltyWallet ? (
                    <span className="rounded-full bg-[#1C1410] px-3 py-1 text-[11px] font-medium text-[#EBCF8F]">
                      {availableLoyaltyPoints.toLocaleString('vi-VN')} điểm khả dụng
                    </span>
                  ) : null}
                </div>

                {!isAuthenticated ? (
                  <p className="mt-2 text-xs text-[#6B5B4C]">
                    <Link
                      href="/dang-nhap"
                      className="font-medium text-[#8A672C] underline underline-offset-4 hover:text-[#1C1410]"
                    >
                      Đăng nhập thành viên TryVibe
                    </Link>{' '}
                    để tích điểm và quy đổi trực tiếp{' '}
                    <strong>1 điểm = 1.000₫</strong> (tối đa 20% giá trị đơn hàng).
                  </p>
                ) : availableLoyaltyPoints <= 0 ? (
                  <p className="mt-2 text-xs text-[#6B5B4C]">
                    Ví điểm của bạn hiện có <strong>0 điểm</strong>. Đơn hàng này sẽ giúp
                    bạn tích thêm điểm thưởng ngay khi hoàn tất!
                  </p>
                ) : (
                  <div className="mt-3 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#5C4B41]">
                      <span>
                        1 điểm = <strong>{FORMAT_VND(loyaltyPointValueVnd)}</strong> · Tối đa{' '}
                        <strong>{loyaltyMaxRedeemPct}%</strong> giá trị hàng hóa (
                        <strong className="text-[#8A672C]">
                          {maxRedeemablePoints.toLocaleString('vi-VN')} điểm ={' '}
                          {FORMAT_VND(maxRedeemablePoints * loyaltyPointValueVnd)}
                        </strong>
                        )
                      </span>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          data-testid="checkout-loyalty-max-btn"
                          onClick={() => setLoyaltyPointsInput(maxRedeemablePoints)}
                          disabled={maxRedeemablePoints <= 0}
                          className="rounded-full border border-[#8A672C] px-2.5 py-0.5 text-[10px] font-medium uppercase tracking-[0.12em] text-[#8A672C] hover:bg-[#1C1410] hover:text-[#EBCF8F] disabled:opacity-40"
                        >
                          Dùng tối đa
                        </button>
                        {effectiveLoyaltyPointsUsed > 0 ? (
                          <button
                            type="button"
                            onClick={() => setLoyaltyPointsInput(0)}
                            className="rounded-full border border-[#B08A4A]/40 px-2.5 py-0.5 text-[10px] text-[#7A6A5B] hover:text-[#1C1410]"
                          >
                            Đặt lại 0
                          </button>
                        ) : null}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-3">
                      <input
                        type="range"
                        min={0}
                        max={maxRedeemablePoints}
                        step={1}
                        value={effectiveLoyaltyPointsUsed}
                        onChange={(e) =>
                          setLoyaltyPointsInput(
                            Math.max(
                              0,
                              Math.min(maxRedeemablePoints, Number(e.target.value) || 0),
                            ),
                          )
                        }
                        aria-label="Thanh trượt số điểm Loyalty muốn đổi"
                        data-testid="checkout-loyalty-slider"
                        className="h-2 min-w-[160px] flex-1 cursor-pointer accent-[#B08A4A]"
                      />
                      <div className="flex items-center gap-1.5">
                        <input
                          type="number"
                          min={0}
                          max={maxRedeemablePoints}
                          value={effectiveLoyaltyPointsUsed}
                          onChange={(e) => {
                            const raw = Math.trunc(Number(e.target.value) || 0);
                            setLoyaltyPointsInput(
                              Math.max(0, Math.min(maxRedeemablePoints, raw)),
                            );
                          }}
                          aria-label="Số điểm Loyalty muốn đổi"
                          data-testid="checkout-loyalty-input"
                          className="w-24 rounded-xl border border-[#B08A4A]/40 bg-white px-3 py-1.5 text-right font-mono text-sm text-[#1C1410] outline-none focus:border-[#8A672C]"
                        />
                        <span className="text-xs text-[#6B5B4C]">điểm</span>
                      </div>
                    </div>

                    {loyaltyDiscountVnd > 0 ? (
                      <p
                        data-testid="checkout-loyalty-preview"
                        className="rounded-xl border border-emerald-300 bg-emerald-50 px-3.5 py-2 text-xs text-emerald-900"
                      >
                        Đang đổi <strong>{effectiveLoyaltyPointsUsed.toLocaleString('vi-VN')} điểm</strong> → giảm trực tiếp{' '}
                        <strong>−{FORMAT_VND(loyaltyDiscountVnd)}</strong> vào tổng thanh toán
                        (đồng bộ 100% với Biên lai &amp; Hóa đơn VAT).
                      </p>
                    ) : null}
                  </div>
                )}
              </div>

              {/* Collapsible Gift Wrap + Live <GiftCardPreview /> (opt-in checkbox, default collapsed) */}
              <div className="mt-6 border-t border-[#B08A4A]/20 pt-5">
                <label className="flex cursor-pointer items-center gap-3 rounded-2xl border border-[#B08A4A]/30 bg-[#FBF7EF]/85 px-4 py-3 text-xs text-[#1C1410]">
                  <input
                    type="checkbox"
                    data-testid="checkout-gift-wrap-checkbox"
                    checked={giftWrapEnabled}
                    onChange={(e) => {
                      const checked = e.target.checked;
                      setGiftWrapEnabled(checked);
                      if (!checked) {
                        const freeDefault =
                          packagingOptions.find((p) => p.isDefault) ??
                          packagingOptions.find((p) => p.priceVnd === 0) ??
                          packagingOptions[0];
                        if (freeDefault) setSelectedPkgId(freeDefault.id);
                        setGiftNote('');
                      }
                    }}
                    className="h-4 w-4 rounded border-[#8A672C]/50 accent-[#1C1410]"
                  />
                  <span className="font-medium">
                    Đặt làm quà tặng (Chọn hộp quà &amp; thiệp viết tay)
                  </span>
                </label>

                {giftWrapEnabled ? (
                  <div className="mt-4 grid items-center gap-6 md:grid-cols-2">
                    <div className="space-y-4">
                      <div>
                        <p className="mb-2 text-[11px] font-medium uppercase tracking-[0.2em] text-[#8A672C]">
                          Hộp đóng gói Signature
                        </p>
                        <div className="space-y-2">
                          {packagingOptions.length === 0 ? (
                            <p className="rounded-xl border border-[#B08A4A]/25 bg-[#FBF7EF] px-3 py-2.5 text-xs text-[#7A6A5B]">
                              Đóng gói tiêu chuẩn TryVibe (cửa hàng chưa cấu hình tùy chọn hộp quà riêng).
                            </p>
                          ) : null}
                          {packagingOptions.map((pkg) => {
                            const selected = pkg.id === activePackaging?.id;
                            return (
                              <button
                                key={pkg.id}
                                type="button"
                                onClick={() => setSelectedPkgId(pkg.id)}
                                className={`flex w-full items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left text-xs transition-colors ${
                                  selected
                                    ? 'border-[#1C1410] bg-[#1C1410] text-[#EBCF8F]'
                                    : 'border-[#B08A4A]/30 bg-[#FBF7EF] text-[#2B2019]'
                                }`}
                              >
                                <span className="flex items-center gap-2">
                                  <span
                                    className="h-3.5 w-3.5 shrink-0 rounded-full border border-black/15"
                                    style={{ backgroundColor: pkg.swatchHex }}
                                  />
                                  <span>{pkg.name}</span>
                                </span>
                                <span className="shrink-0">
                                  {pkg.priceVnd > 0 ? `+${FORMAT_VND(pkg.priceVnd)}` : 'Miễn phí'}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      <label className="block space-y-1.5">
                        <div className="flex items-center justify-between text-[11px] font-medium uppercase tracking-[0.2em] text-[#8A672C]">
                          <span>Lời nhắn thiệp viết tay</span>
                          <span className="font-mono text-[10px] text-[#7A6A5B]">
                            {giftNote.length}/140
                          </span>
                        </div>
                        <textarea
                          rows={3}
                          maxLength={140}
                          value={giftNote}
                          onChange={(e) => setGiftNote(e.target.value.slice(0, 140))}
                          placeholder="Viết vài dòng cho người nhận…"
                          className="w-full resize-none rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3.5 py-2.5 font-editorial text-lg text-[#1C1410] outline-none focus:border-[#8A672C]"
                        />
                      </label>
                    </div>

                    <div className="py-3">
                      <GiftCardPreview note={giftNote} visible inline />
                    </div>
                  </div>
                ) : null}
              </div>
            </section>

            {/* BƯỚC 3: THANH TOÁN & XÁC NHẬN */}
            <section className="rounded-[28px] border border-[#B08A4A]/28 bg-white/90 p-6 shadow-sm sm:p-7">
              <p className="eyebrow text-[#8A672C]">Bước 3 / 3</p>
              <h2 className="mt-1 font-editorial text-3xl font-light text-[#1C1410]">
                Phương thức Thanh toán An toàn
              </h2>

              {codDepositNotice ? (
                <div className="mt-4 rounded-2xl border border-amber-400 bg-amber-50 p-4 text-xs text-amber-950">
                  <strong>Yêu cầu xác thực thanh toán trước:</strong>{' '}
                  {codDepositNotice}
                </div>
              ) : null}

              <div className="mt-5 grid gap-3 sm:grid-cols-2">
                {[
                  {
                    method: PaymentMethod.VIETQR,
                    title: 'Chuyển khoản QR tự động · SePay MB Bank',
                    badge: 'Xác nhận tự động 5–15 giây',
                    recommended: true,
                    desc: 'Quét mã VietQR SePay (MB Bank) — tự động điền số tiền & nội dung, đối soát 24/7 tức thì và giữ tồn kho 15 phút.',
                  },
                  {
                    method: PaymentMethod.VNPAY,
                    title: 'VNPay QR / Thẻ Quốc tế',
                    badge: null,
                    recommended: false,
                    desc: 'Hỗ trợ ATM nội địa, Visa, Mastercard, JCB.',
                  },
                  {
                    method: PaymentMethod.MOMO,
                    title: 'Ví điện tử MoMo',
                    badge: null,
                    recommended: false,
                    desc: 'Xác nhận nhanh trong 1 chạm trên ứng dụng MoMo.',
                  },
                  {
                    method: PaymentMethod.COD,
                    title: 'Thanh toán khi nhận hàng (COD)',
                    badge: null,
                    recommended: false,
                    desc: 'Đồng kiểm trước khi thanh toán (áp dụng đánh giá điểm tin cậy).',
                  },
                ].map((opt) => {
                  const selected = paymentMethod === opt.method;
                  return (
                    <button
                      key={opt.method}
                      type="button"
                      data-testid={`checkout-payment-method-${opt.method.toLowerCase()}`}
                      onClick={() => setPaymentMethod(opt.method)}
                      className={`flex flex-col justify-between rounded-2xl border p-4 text-left transition-all ${
                        selected
                          ? 'border-[#1C1410] bg-[#1C1410] text-[#FBF7EF] shadow-md'
                          : 'border-[#B08A4A]/30 bg-[#FBF7EF]/70 text-[#2B2019] hover:border-[#8A672C]'
                      }`}
                    >
                      <div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <p className="text-sm font-medium">{opt.title}</p>
                        </div>
                        {opt.badge || opt.recommended ? (
                          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                            {opt.badge ? (
                              <span
                                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
                                  selected
                                    ? 'border-emerald-400/40 bg-emerald-950/60 text-emerald-200'
                                    : 'border-emerald-700/30 bg-emerald-50 text-emerald-900'
                                }`}
                              >
                                <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                                {opt.badge}
                              </span>
                            ) : null}
                            {opt.recommended ? (
                              <span
                                className={`rounded-full px-2 py-0.5 text-[10px] font-medium uppercase tracking-[0.1em] ${
                                  selected
                                    ? 'bg-[#B08A4A]/25 text-[#EBCF8F]'
                                    : 'bg-[#F4EBDA] text-[#8A672C]'
                                }`}
                              >
                                Khuyên dùng
                              </span>
                            ) : null}
                          </div>
                        ) : null}
                        <p className="mt-1.5 text-[11px] opacity-75">{opt.desc}</p>
                      </div>
                    </button>
                  );
                })}
              </div>

              {/* Xuất Hóa đơn điện tử (VAT) — Quiet Luxury Card */}
              <div
                data-testid="checkout-vat-card"
                className="mt-6 rounded-2xl border border-[#B08A4A]/35 bg-[#FBF7EF]/85 p-5 transition-all"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <p className="text-[10px] font-semibold uppercase tracking-[0.2em] text-[#8A672C]">
                      Chứng từ Thuế · Nghị định 123 / Thông tư 78
                    </p>
                    <h3 className="mt-1 font-editorial text-2xl font-light text-[#1C1410]">
                      Xuất Hóa đơn điện tử (VAT)
                    </h3>
                    <p className="mt-1 text-xs text-[#6B5B4C]">
                      Hóa đơn GTGT có mã Cơ quan Thuế (PDF &amp; XML gốc) sẽ tự động phát hành và
                      gửi qua email ngay khi đơn hàng được thanh toán.
                    </p>
                  </div>

                  <label className="inline-flex cursor-pointer items-center gap-2.5 rounded-full border border-[#B08A4A]/45 bg-white px-4 py-2 text-xs font-medium text-[#1C1410] shadow-xs">
                    <input
                      type="checkbox"
                      checked={vatInvoiceRequested}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setVatInvoiceRequested(checked);
                        if (checked) {
                          if (!vatInvoiceEmail && customerEmail) {
                            setVatInvoiceEmail(customerEmail);
                          }
                          if (!vatFullName && recipientName) {
                            setVatFullName(recipientName);
                          }
                          if (!vatTaxAddress && formattedShippingAddressLine) {
                            setVatTaxAddress(formattedShippingAddressLine);
                          }
                        }
                      }}
                      data-testid="checkout-vat-toggle"
                      className="h-4 w-4 accent-[#1C1410]"
                    />
                    <span>Xuất hóa đơn VAT</span>
                  </label>
                </div>

                {vatInvoiceRequested ? (
                  <div
                    data-testid="checkout-vat-fields"
                    className="mt-5 space-y-4 border-t border-[#B08A4A]/20 pt-5"
                  >
                    {/* Personal vs Corporate Toggle */}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[11px] font-medium uppercase tracking-[0.16em] text-[#8A672C]">
                        Đối tượng xuất hóa đơn
                      </span>
                      <div className="inline-flex rounded-full border border-[#B08A4A]/40 bg-white p-1 text-xs">
                        <button
                          type="button"
                          data-testid="checkout-vat-type-corporate"
                          onClick={() => setVatBuyerType(BuyerVatType.CORPORATE)}
                          className={`rounded-full px-4 py-1.5 font-medium transition-colors ${
                            vatBuyerType === BuyerVatType.CORPORATE
                              ? 'bg-[#1C1410] text-[#EBCF8F]'
                              : 'text-[#5C4B41] hover:text-[#1C1410]'
                          }`}
                        >
                          Doanh nghiệp / Tổ chức
                        </button>
                        <button
                          type="button"
                          data-testid="checkout-vat-type-personal"
                          onClick={() => setVatBuyerType(BuyerVatType.PERSONAL)}
                          className={`rounded-full px-4 py-1.5 font-medium transition-colors ${
                            vatBuyerType === BuyerVatType.PERSONAL
                              ? 'bg-[#1C1410] text-[#EBCF8F]'
                              : 'text-[#5C4B41] hover:text-[#1C1410]'
                          }`}
                        >
                          Cá nhân
                        </button>
                      </div>
                    </div>

                    <div className="grid gap-3.5 sm:grid-cols-2">
                      <label className="text-xs">
                        <span className="text-[#5C4B41]">
                          Mã số thuế (MST){' '}
                          {vatBuyerType === BuyerVatType.CORPORATE ? '*' : '(tùy chọn)'}
                        </span>
                        <input
                          type="text"
                          value={vatTaxCode}
                          onChange={(e) => setVatTaxCode(e.target.value)}
                          placeholder="0109998888 hoặc 0109998888-001"
                          data-testid="checkout-vat-mst-input"
                          className={`mt-1 w-full rounded-xl border bg-white px-3.5 py-2.5 font-mono text-sm text-[#1C1410] outline-none transition-colors ${
                            liveMstValidation
                              ? liveMstValidation.valid
                                ? 'border-emerald-600/60 focus:border-emerald-700'
                                : 'border-[#8B2E2E]/60 focus:border-[#8B2E2E]'
                              : 'border-[#B08A4A]/35 focus:border-[#8A672C]'
                          }`}
                        />
                        {liveMstValidation ? (
                          <span
                            data-testid="checkout-vat-mst-status"
                            className={`mt-1 block text-[11px] ${
                              liveMstValidation.valid
                                ? 'font-medium text-emerald-800'
                                : 'text-[#8B2E2E]'
                            }`}
                          >
                            {liveMstValidation.valid
                              ? `✓ MST hợp lệ: ${liveMstValidation.normalized}`
                              : liveMstValidation.error}
                          </span>
                        ) : vatBuyerType === BuyerVatType.CORPORATE ? (
                          <span className="mt-1 block text-[11px] text-[#7A6A5B]">
                            Nhập 10 chữ số (doanh nghiệp) hoặc 10-3 chữ số (chi nhánh).
                          </span>
                        ) : null}
                      </label>

                      {vatBuyerType === BuyerVatType.CORPORATE ? (
                        <label className="text-xs">
                          <span className="text-[#5C4B41]">Tên công ty / Đơn vị *</span>
                          <input
                            type="text"
                            value={vatCompanyName}
                            onChange={(e) => setVatCompanyName(e.target.value)}
                            placeholder="Công ty TNHH Thời Trang Việt Nam"
                            data-testid="checkout-vat-company-input"
                            className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3.5 py-2.5 text-sm text-[#1C1410] outline-none focus:border-[#8A672C]"
                          />
                        </label>
                      ) : (
                        <label className="text-xs">
                          <span className="text-[#5C4B41]">Họ tên người mua trên hóa đơn *</span>
                          <input
                            type="text"
                            value={vatFullName}
                            onChange={(e) => setVatFullName(e.target.value)}
                            placeholder={recipientName || 'Nguyễn Minh Anh'}
                            data-testid="checkout-vat-fullname-input"
                            className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3.5 py-2.5 text-sm text-[#1C1410] outline-none focus:border-[#8A672C]"
                          />
                        </label>
                      )}

                      {vatBuyerType === BuyerVatType.CORPORATE ? (
                        <label className="text-xs">
                          <span className="text-[#5C4B41]">Người đại diện / Người mua hàng</span>
                          <input
                            type="text"
                            value={vatFullName}
                            onChange={(e) => setVatFullName(e.target.value)}
                            placeholder={recipientName || 'Nguyễn Minh Anh'}
                            data-testid="checkout-vat-fullname-input"
                            className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3.5 py-2.5 text-sm text-[#1C1410] outline-none focus:border-[#8A672C]"
                          />
                        </label>
                      ) : null}

                      <label className="text-xs">
                        <span className="text-[#5C4B41]">Email nhận hóa đơn PDF &amp; XML</span>
                        <input
                          type="email"
                          value={vatInvoiceEmail}
                          onChange={(e) => setVatInvoiceEmail(e.target.value)}
                          placeholder={customerEmail || 'ketoan@congty.vn'}
                          data-testid="checkout-vat-email-input"
                          className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3.5 py-2.5 text-sm text-[#1C1410] outline-none focus:border-[#8A672C]"
                        />
                      </label>

                      <label className="text-xs sm:col-span-2">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[#5C4B41]">
                            Địa chỉ ghi trên hóa đơn (theo ĐKKD / CCCD)
                          </span>
                          {formattedShippingAddressLine ? (
                            <button
                              type="button"
                              onClick={() => setVatTaxAddress(formattedShippingAddressLine)}
                              className="text-[11px] font-medium text-[#8A672C] underline underline-offset-4 hover:text-[#1C1410]"
                            >
                              Dùng địa chỉ giao hàng
                            </button>
                          ) : null}
                        </div>
                        <input
                          type="text"
                          value={vatTaxAddress}
                          onChange={(e) => setVatTaxAddress(e.target.value)}
                          placeholder="Số 28 Tràng Tiền, Quận Hoàn Kiếm, TP. Hà Nội"
                          data-testid="checkout-vat-address-input"
                          className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3.5 py-2.5 text-sm text-[#1C1410] outline-none focus:border-[#8A672C]"
                        />
                      </label>
                    </div>
                  </div>
                ) : null}
              </div>
            </section>
          </div>

          {/* RIGHT STICKY: ORDER SUMMARY & SUBMIT CTA */}
          <aside className="space-y-5 lg:sticky lg:top-28">
            <div className="rounded-[28px] border border-[#B08A4A]/35 bg-[#F4EBDA]/75 p-6 shadow-md">
              <p className="eyebrow text-[#8A672C]">
                Tóm tắt đơn hàng · {cart.totalQty} sản phẩm
              </p>

              <ul className="mt-4 max-h-[300px] space-y-3 overflow-y-auto border-b border-[#B08A4A]/20 pb-4 pr-1">
                {summaryItemsPagination.pageItems.map((item) => (
                  <li key={item.id} className="flex items-center gap-3">
                    <div className="h-16 w-12 shrink-0 overflow-hidden rounded-xl border border-[#B08A4A]/25 bg-white p-1">
                      {item.imageUrl ? (
                        <img
                          src={item.imageUrl}
                          alt={item.productName}
                          className="h-full w-full object-contain"
                        />
                      ) : (
                        <div
                          className="h-full w-full rounded"
                          style={{ backgroundColor: item.colorHex }}
                        />
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <p
                        title={item.productName}
                        className="truncate font-editorial text-lg leading-tight text-[#1C1410]"
                      >
                        {item.productName}
                      </p>
                      <p className="text-[11px] text-[#6B5B4C]">
                        {item.colorName} · Size {item.sizeCode} · SL {item.qty}
                      </p>
                    </div>
                    <span className="shrink-0 whitespace-nowrap font-editorial text-base tabular-nums text-[#2B2019]">
                      {FORMAT_VND(item.lineTotalVnd)}
                    </span>
                  </li>
                ))}
              </ul>
              <PaginationBar
                page={summaryItemsPagination.page}
                totalPages={summaryItemsPagination.totalPages}
                totalItems={summaryItemsPagination.totalItems}
                pageSize={summaryItemsPagination.pageSize}
                pageSizeOptions={[10, 20, 50]}
                itemLabel="sản phẩm"
                compact
                ariaLabel="Phân trang danh sách sản phẩm trong đơn hàng"
                onPageChange={summaryItemsPagination.setPage}
                onPageSizeChange={summaryItemsPagination.setPageSize}
              />

              <div className="mt-4 space-y-2 text-xs text-[#5C4B41]">
                <div className="flex justify-between">
                  <span>Tạm tính trang phục</span>
                  <span>{FORMAT_VND(subtotalVnd)}</span>
                </div>
                {comboDiscountVnd > 0 ? (
                  <div className="flex justify-between font-medium text-[#8A672C]">
                    <span>Ưu đãi Combo Set (−{comboDiscountPct}%)</span>
                    <span>−{FORMAT_VND(comboDiscountVnd)}</span>
                  </div>
                ) : null}
                {voucherDiscountVnd > 0 ? (
                  <div
                    data-testid="checkout-summary-product-voucher"
                    className="flex justify-between font-medium text-emerald-800"
                  >
                    <span>
                      Voucher sản phẩm ({appliedProductVoucherCode || voucherEval?.voucherCode})
                    </span>
                    <span>−{FORMAT_VND(voucherDiscountVnd)}</span>
                  </div>
                ) : null}
                {loyaltyDiscountVnd > 0 ? (
                  <div
                    data-testid="checkout-summary-loyalty"
                    className="flex justify-between font-medium text-[#8A672C]"
                  >
                    <span>
                      Đổi điểm Loyalty ({effectiveLoyaltyPointsUsed.toLocaleString('vi-VN')} điểm)
                    </span>
                    <span>−{FORMAT_VND(loyaltyDiscountVnd)}</span>
                  </div>
                ) : null}
                <div className="flex justify-between">
                  <span>Đóng gói ({activePackaging?.name || 'Tiêu chuẩn'})</span>
                  <span>
                    {packagingPriceVnd > 0 ? `+${FORMAT_VND(packagingPriceVnd)}` : 'Miễn phí'}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span>
                    Phí giao hàng (
                    {shippingMethod === ShippingMethod.GHN
                      ? 'GHN Tiêu chuẩn'
                      : shippingMethod === ShippingMethod.GHTK
                        ? 'GHTK Toàn quốc'
                        : shippingMethod === ShippingMethod.AHAMOVE_2H
                          ? 'Hỏa tốc 2 giờ'
                          : 'Nhận tại Showroom'}
                    )
                  </span>
                  <span>
                    {rawShippingFeeVnd > 0
                      ? `+${FORMAT_VND(rawShippingFeeVnd)}`
                      : 'Miễn phí'}
                  </span>
                </div>
                {shippingDiscountVnd > 0 ? (
                  <div
                    data-testid="checkout-summary-shipping-voucher"
                    className="flex justify-between font-medium text-emerald-800"
                  >
                    <span>
                      Voucher Freeship ({appliedShippingVoucherCode || voucherEval?.shippingPromoCode || 'FREESHIP'})
                    </span>
                    <span>−{FORMAT_VND(shippingDiscountVnd)}</span>
                  </div>
                ) : null}
              </div>

              <div className="mt-5 flex items-baseline justify-between border-t border-[#B08A4A]/25 pt-4">
                <div>
                  <span className="text-[11px] uppercase tracking-[0.2em] text-[#6B5B4C]">
                    Tổng thanh toán
                  </span>
                  {vatInvoiceRequested ? (
                    <p className="mt-0.5 text-[10px] text-[#8A672C]">
                      Đã bao gồm thuế GTGT · khớp 100% Hóa đơn VAT
                    </p>
                  ) : null}
                </div>
                <b
                  data-testid="checkout-summary-total"
                  className="font-editorial text-4xl font-medium text-[#1C1410]"
                >
                  {FORMAT_VND(estimatedTotalVnd)}
                </b>
              </div>

              {errorMessage ? (
                <p
                  role="alert"
                  className="mt-4 rounded-xl border border-red-300 bg-red-50 px-3.5 py-2.5 text-xs text-red-900"
                >
                  {errorMessage}
                </p>
              ) : null}

              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleSubmitOrder()}
                className="btn btn--gold mt-5 w-full !py-4 disabled:opacity-50"
              >
                {submitting
                  ? 'Đang giữ tồn kho & tạo đơn...'
                  : paymentMethod === PaymentMethod.VIETQR
                    ? 'Tạo mã QR SePay MB Bank & Đặt hàng'
                    : paymentMethod === PaymentMethod.VNPAY
                      ? 'Tiếp tục thanh toán VNPay'
                      : paymentMethod === PaymentMethod.MOMO
                        ? 'Tiếp tục thanh toán ví MoMo'
                        : 'Xác nhận đặt hàng'}
              </button>

              <p className="mt-3 text-center text-[11px] text-[#7A6A5B]">
                Bảo vệ giao dịch chống trùng đơn tự động · Tồn kho giữ an toàn 15 phút.
              </p>
            </div>
          </aside>
        </div>
      )}
    </div>
  );
}
