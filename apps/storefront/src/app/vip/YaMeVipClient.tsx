'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  VoucherOfferKind,
  YAME_FREESHIP_THRESHOLD_VND,
  YAME_LOYALTY_TIERS,
  YAME_MIN_ONLINE_ORDER_VND,
  computeYaMeVipDiscountPct,
  normalizeLoyaltyTier,
  resolveYaMeRolling12mTier,
  type LoyaltyPointLedgerDto,
  type LoyaltyTier,
  type LoyaltyWalletDto,
  type PromotionDto,
  type VoucherCodePoolDto,
} from '@atelier/contracts';
import { showAtelierToast } from '@/components/AtelierToastProvider';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import {
  apiFetch,
  getStoredSession,
  subscribeSession,
  type StoredSession,
} from '@/lib/api-client';
import { FORMAT_VND } from '@/lib/catalog-data';

type OfferTabKey = 'ALL' | 'BIRTHDAY' | 'CASHBACK' | 'CAMPAIGN' | 'PUBLIC';

interface NormalizedOfferItem {
  id: string;
  code: string;
  kind: Exclude<OfferTabKey, 'ALL'>;
  title: string;
  description: string;
  badgeText: string;
  minOrderVnd: number;
  expiresAt: string | null;
}

interface TierSpecRow {
  tier: LoyaltyTier;
  labelVi: string;
  rolling12mRangeVi: string;
  birthdayPerkVi: string;
  servicePerkVi: string;
}

const VIP_RULER_STEPS = Array.from({ length: 11 }, (_, idx) => ({
  spendMillion: idx,
  spendVnd: idx * 1_000_000,
  pct: 5 + idx,
}));

const TIER_SPEC_ROWS: readonly TierSpecRow[] = [
  {
    tier: 'SLEEPING',
    labelVi: 'Sleeping VIP',
    rolling12mRangeVi: '0₫ / 12 tháng gần nhất',
    birthdayPerkVi: 'Kích hoạt lại ngay sau 1 đơn bất kỳ',
    servicePerkVi: 'Bảo lưu 100% mức chiết khấu VIP trọn đời 5%–15%',
  },
  {
    tier: 'MEMBER',
    labelVi: 'Member',
    rolling12mRangeVi: '> 0₫ – < 1.000.000₫',
    birthdayPerkVi: 'Mã ưu đãi chiến dịch mở bán mới',
    servicePerkVi: 'Đổi hàng 14 ngày · Bảo hành 365 ngày · Freeship từ 50.000₫',
  },
  {
    tier: 'SILVER',
    labelVi: 'Silver VIP',
    rolling12mRangeVi: '1.000.000₫ – < 5.000.000₫',
    birthdayPerkVi: 'Phiếu quà Sinh nhật tự động vào Ví ưu đãi',
    servicePerkVi: 'Giữ đồ 0₫ tại cửa hàng 24h · Đổi size nhanh toàn hệ thống',
  },
  {
    tier: 'GOLD',
    labelVi: 'Gold VIP',
    rolling12mRangeVi: '5.000.000₫ – < 10.000.000₫',
    birthdayPerkVi: 'Phiếu Sinh nhật nâng cấp + Hoàn tiền chiến dịch',
    servicePerkVi: 'Tăng hạn mức Phòng Thử Đồ 3D · Ưu tiên giữ mẫu mới mở bán',
  },
  {
    tier: 'PLATINUM',
    labelVi: 'Platinum VIP',
    rolling12mRangeVi: '10.000.000₫ – < 20.000.000₫',
    birthdayPerkVi: 'Gói phiếu Sinh nhật & Hoàn tiền hàng quý',
    servicePerkVi: 'Mở khóa sớm BST Nam giới hạn & Nước hoa EDP phiên bản mới',
  },
  {
    tier: 'DIAMOND',
    labelVi: 'Diamond VIP',
    rolling12mRangeVi: '≥ 20.000.000₫',
    birthdayPerkVi: 'Đặc quyền Sinh nhật cao nhất & Voucher tri ân riêng',
    servicePerkVi: 'CSKH ưu tiên 1-1 · Hạn mức Thử đồ 3D & Giữ đồ tối đa',
  },
];

const OFFER_TABS: ReadonlyArray<{ key: OfferTabKey; label: string }> = [
  { key: 'ALL', label: 'Tất cả ưu đãi' },
  { key: 'BIRTHDAY', label: 'Sinh nhật' },
  { key: 'CASHBACK', label: 'Hoàn tiền' },
  { key: 'CAMPAIGN', label: 'Chiến dịch' },
  { key: 'PUBLIC', label: 'Công khai' },
];

const KIND_LABELS_VI: Record<Exclude<OfferTabKey, 'ALL'>, string> = {
  BIRTHDAY: 'SINH NHẬT',
  CASHBACK: 'HOÀN TIỀN',
  CAMPAIGN: 'CHIẾN DỊCH',
  PUBLIC: 'CÔNG KHAI',
};

const TX_TYPE_LABELS_VI: Record<string, string> = {
  EARN_ORDER: 'Tích lũy đơn hàng',
  EARN_REVIEW: 'Thưởng đánh giá sản phẩm',
  EARN_REFERRAL: 'Thưởng giới thiệu bạn bè',
  REDEEM_CHECKOUT: 'Đổi điểm thanh toán',
  CLAWBACK_RMA: 'Điều chỉnh hoàn/đổi hàng',
  EXPIRE: 'Hết hạn chu kỳ',
  ADMIN_ADJUST: 'Điều chỉnh hệ thống',
};

function buildBarcodeBars(code: string): number[] {
  const clean = code.trim() || 'YMVIP-TRYVIBE';
  const bars: number[] = [];
  for (let i = 0; i < Math.min(44, clean.length * 2); i += 1) {
    const ch = clean.charCodeAt(i % clean.length);
    bars.push(((ch + i * 7) % 3) + 1);
  }
  return bars;
}

function parseVipWalletPayload(raw: unknown): {
  wallet: LoyaltyWalletDto | null;
  vouchers: VoucherCodePoolDto[];
  promotions: PromotionDto[];
} {
  if (!raw || typeof raw !== 'object') {
    return { wallet: null, vouchers: [], promotions: [] };
  }
  const rec = raw as Record<string, unknown>;
  const wallet =
    rec.wallet && typeof rec.wallet === 'object'
      ? (rec.wallet as LoyaltyWalletDto)
      : typeof rec.userId === 'string' && typeof rec.lifetimeSpendVnd === 'number'
        ? (rec as unknown as LoyaltyWalletDto)
        : null;
  const rawVouchers =
    (Array.isArray(rec.vouchers) && rec.vouchers) ||
    (Array.isArray(rec.offers) && rec.offers) ||
    (Array.isArray(rec.availableVouchers) && rec.availableVouchers) ||
    [];
  const promotions = Array.isArray(rec.promotions)
    ? (rec.promotions as PromotionDto[])
    : [];
  return {
    wallet,
    vouchers: rawVouchers as VoucherCodePoolDto[],
    promotions,
  };
}

function toOfferItemFromPool(v: VoucherCodePoolDto): NormalizedOfferItem {
  const rawKind = (v.offerKind || VoucherOfferKind.CAMPAIGN).toUpperCase();
  const kind: Exclude<OfferTabKey, 'ALL'> =
    rawKind === 'BIRTHDAY' ||
    rawKind === 'CASHBACK' ||
    rawKind === 'PUBLIC' ||
    rawKind === 'CAMPAIGN'
      ? rawKind
      : 'CAMPAIGN';
  const badgeText =
    typeof v.discountPercent === 'number' && v.discountPercent > 0
      ? `Giảm ${v.discountPercent}%`
      : typeof v.discountAmountVnd === 'number' && v.discountAmountVnd > 0
        ? `Giảm ${FORMAT_VND(v.discountAmountVnd)}`
        : 'Ưu đãi VIP';
  return {
    id: `pool-${v.id}`,
    code: v.code,
    kind,
    title: v.title || `Phiếu ${KIND_LABELS_VI[kind]} · ${badgeText}`,
    description:
      v.description ||
      'Áp dụng cho đơn hàng Thời trang & Phụ kiện Nam đủ điều kiện tại TryVibe.',
    badgeText,
    minOrderVnd: v.minOrderVnd ?? YAME_MIN_ONLINE_ORDER_VND,
    expiresAt: v.expiresAt ?? null,
  };
}

function toOfferItemFromPromo(p: PromotionDto): NormalizedOfferItem {
  const badgeText =
    p.type === 'FREESHIP'
      ? 'Freeship 100%'
      : typeof p.discountPercent === 'number' && p.discountPercent > 0
        ? `Giảm ${p.discountPercent}%`
        : typeof p.discountAmountVnd === 'number' && p.discountAmountVnd > 0
          ? `Giảm ${FORMAT_VND(p.discountAmountVnd)}`
          : 'Ưu đãi mở bán';
  return {
    id: `promo-${p.id}`,
    code: p.code,
    kind: p.isPrivate ? 'CAMPAIGN' : 'PUBLIC',
    title: p.name,
    description:
      p.description ||
      'Nhập mã ở bước thanh toán để nhận ưu đãi trực tiếp trên đơn hàng.',
    badgeText,
    minOrderVnd: Math.max(p.minOrderVnd || 0, YAME_MIN_ONLINE_ORDER_VND),
    expiresAt: p.endsAt ?? null,
  };
}

export function YaMeVipClient() {
  const [session, setSession] = useState<StoredSession | null>(null);
  const [wallet, setWallet] = useState<LoyaltyWalletDto | null>(null);
  const [poolVouchers, setPoolVouchers] = useState<VoucherCodePoolDto[]>([]);
  const [publicPromos, setPublicPromos] = useState<PromotionDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshingBarcode, setRefreshingBarcode] = useState(false);
  const [simulatedSpendMillion, setSimulatedSpendMillion] = useState<number>(3);
  const [offerTab, setOfferTab] = useState<OfferTabKey>('ALL');
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const offersTopRef = useRef<HTMLElement | null>(null);
  const ledgerTopRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    setSession(getStoredSession());
    return subscribeSession(() => {
      setSession(getStoredSession());
    });
  }, []);

  useEffect(() => {
    if (!wallet?.vipBarcodeExpiresAt) return undefined;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [wallet?.vipBarcodeExpiresAt]);

  const loadVipData = useCallback(
    async (activeSession: StoredSession | null, isBarcodeRefresh = false) => {
      if (isBarcodeRefresh) setRefreshingBarcode(true);
      else setLoading(true);

      const promosPromise = apiFetch<
        PromotionDto[] | { items?: PromotionDto[] }
      >('/bff/v1/storefront/promotions', { skipAuthRefresh: true });

      if (!activeSession?.accessToken) {
        const promosRes = await promosPromise;
        const promoList = Array.isArray(promosRes.data)
          ? promosRes.data
          : promosRes.data?.items ?? [];
        setWallet(null);
        setPoolVouchers([]);
        setPublicPromos(promoList);
        setLoading(false);
        setRefreshingBarcode(false);
        return;
      }

      const vipRes = await apiFetch<unknown>('/bff/v1/storefront/vip/wallet');
      const promosRes = await promosPromise;
      const promoList = Array.isArray(promosRes.data)
        ? promosRes.data
        : promosRes.data?.items ?? [];

      if (vipRes.ok && vipRes.data) {
        const parsed = parseVipWalletPayload(vipRes.data);
        setWallet(parsed.wallet);
        setPoolVouchers(parsed.vouchers);
        setPublicPromos(
          parsed.promotions.length > 0 ? parsed.promotions : promoList,
        );
      } else {
        const fallbackRes = await apiFetch<LoyaltyWalletDto>(
          '/bff/v1/customers/me/loyalty',
        );
        setWallet(fallbackRes.ok ? fallbackRes.data : null);
        setPoolVouchers([]);
        setPublicPromos(promoList);
      }

      setLoading(false);
      setRefreshingBarcode(false);
      if (isBarcodeRefresh) {
        showAtelierToast('Đã làm mới mã vạch VIP động (hiệu lực 5 phút).', 'success');
      }
    },
    [],
  );

  useEffect(() => {
    void loadVipData(session, false);
  }, [loadVipData, session]);

  const isAuthenticated = Boolean(session?.accessToken);
  const lifetimeSpendVnd = wallet
    ? wallet.lifetimeSpendVnd
    : simulatedSpendMillion * 1_000_000;
  const rolling12mSpendVnd = wallet
    ? (wallet.rolling12mSpendVnd ?? wallet.lifetimeSpendVnd)
    : simulatedSpendMillion * 1_000_000;

  const activeVipPct =
    wallet?.vipDiscountPct ?? computeYaMeVipDiscountPct(lifetimeSpendVnd);
  const activeTier: LoyaltyTier = wallet
    ? normalizeLoyaltyTier(wallet.currentTier)
    : resolveYaMeRolling12mTier(rolling12mSpendVnd);

  const nextMillionTargetVnd =
    activeVipPct >= 15
      ? null
      : (activeVipPct - 4) * 1_000_000;
  const remainingToNextPctVnd =
    wallet?.remainingToNextVipPctVnd ??
    (nextMillionTargetVnd !== null
      ? Math.max(0, nextMillionTargetVnd - lifetimeSpendVnd)
      : 0);

  const barcodeRemainingSec = useMemo(() => {
    if (!wallet?.vipBarcodeExpiresAt) return null;
    const exp = Date.parse(wallet.vipBarcodeExpiresAt);
    if (!Number.isFinite(exp)) return null;
    return Math.max(0, Math.floor((exp - nowMs) / 1000));
  }, [nowMs, wallet?.vipBarcodeExpiresAt]);

  const barcodeBars = useMemo(
    () => buildBarcodeBars(wallet?.vipBarcode || 'YMVIP-LOCKED'),
    [wallet?.vipBarcode],
  );

  const allOffers = useMemo(() => {
    const seenCodes = new Set<string>();
    const merged: NormalizedOfferItem[] = [];
    for (const v of poolVouchers) {
      if (v.status && v.status !== 'AVAILABLE') continue;
      const item = toOfferItemFromPool(v);
      seenCodes.add(item.code.toUpperCase());
      merged.push(item);
    }
    for (const p of publicPromos) {
      if (seenCodes.has(p.code.toUpperCase())) continue;
      seenCodes.add(p.code.toUpperCase());
      merged.push(toOfferItemFromPromo(p));
    }
    return merged;
  }, [poolVouchers, publicPromos]);

  const filteredOffers = useMemo(
    () =>
      offerTab === 'ALL'
        ? allOffers
        : allOffers.filter((item) => item.kind === offerTab),
    [allOffers, offerTab],
  );

  const offersPagination = usePagination(filteredOffers, {
    initialPageSize: 10,
    resetDeps: [offerTab, isAuthenticated],
  });

  const ledgerEntries: LoyaltyPointLedgerDto[] = useMemo(
    () => wallet?.ledger ?? [],
    [wallet?.ledger],
  );

  const ledgerPagination = usePagination(ledgerEntries, {
    initialPageSize: 10,
    resetDeps: [wallet?.userId],
  });

  const handleCopyVoucher = useCallback(async (code: string) => {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard) {
        await navigator.clipboard.writeText(code);
      }
      showAtelierToast(`Đã sao chép mã ưu đãi ${code}.`, 'success');
    } catch {
      showAtelierToast(`Mã ưu đãi của bạn: ${code}`, 'success');
    }
  }, []);

  return (
    <div className="min-h-[70vh] bg-[#FCFCFC] text-[#202020]">
      <div className="page-width mx-auto max-w-[1280px] px-4 py-8 lg:px-10">
        {/* Breadcrumb */}
        <nav
          aria-label="Breadcrumb"
          className="flex flex-wrap items-center gap-2 text-[13px] text-[#666666]"
        >
          <Link href="/" className="text-[#202020] hover:underline">
            Trang chủ
          </Link>
          <span aria-hidden="true">›</span>
          <span className="text-[#202020]">Thành viên VIP &amp; Ví ưu đãi</span>
        </nav>

        {/* Top Split Hero: Dual-Axis VIP Overview + Dynamic POS Barcode Card */}
        <section
          data-testid="vip-hero-section"
          className="mt-4 grid gap-6 lg:grid-cols-12"
        >
          <div className="rounded-none border border-[#E5E5E5] bg-[#FFFFFF] p-6 sm:p-8 lg:col-span-7">
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded-none bg-[#000000] px-2.5 py-1 text-[10px] font-semibold uppercase tracking-[0.14em] text-[#FFFFFF]">
                CHÍNH SÁCH VIP 2 TRỤC
              </span>
              <span className="rounded-none border border-[#DDDDDD] bg-[#FCFCFC] px-2.5 py-1 text-[10px] font-semibold uppercase tracking-[0.1em] text-[#202020] tabular-nums">
                FREESHIP 100% TỪ {FORMAT_VND(YAME_FREESHIP_THRESHOLD_VND)}
              </span>
            </div>

            <h1 className="mt-3 font-[family-name:var(--yame-serif,Georgia,serif)] text-[30px] leading-tight font-normal text-[#000000] sm:text-[40px]">
              Chiết Khấu VIP Trọn Đời 5% – 15%
            </h1>

            <p className="mt-2.5 text-[14px] leading-relaxed text-[#666666]">
              Mở tài khoản nhận ngay mức giảm VIP <strong>5%</strong> từ đơn đầu
              tiên. Mỗi <strong>1.000.000₫</strong> chi tiêu tích lũy trọn đời cộng
              thêm <strong>+1%</strong> (tối đa <strong>15%</strong> ở mốc{' '}
              <strong>10.000.000₫</strong> — không bao giờ tụt mức chiết khấu).
            </p>

            {/* Live KPI Summary Strip */}
            <div className="mt-6 grid grid-cols-2 gap-3 sm:grid-cols-3">
              <div className="rounded-none border border-[#EEEEEE] bg-[#FCFCFC] p-4">
                <p className="text-[11px] uppercase tracking-[0.08em] text-[#666666]">
                  {isAuthenticated ? 'Chiết khấu VIP hiện tại' : 'Mức VIP mô phỏng'}
                </p>
                <p
                  data-testid="vip-active-discount-pct"
                  className="mt-1 whitespace-nowrap text-[28px] font-bold text-[#000000] tabular-nums"
                >
                  -{activeVipPct}%
                </p>
              </div>

              <div className="rounded-none border border-[#EEEEEE] bg-[#FCFCFC] p-4">
                <p className="text-[11px] uppercase tracking-[0.08em] text-[#666666]">
                  Tích lũy trọn đời
                </p>
                <p
                  data-testid="vip-lifetime-spend"
                  className="mt-1 whitespace-nowrap text-[18px] font-semibold text-[#202020] tabular-nums"
                >
                  {FORMAT_VND(lifetimeSpendVnd)}
                </p>
              </div>

              <div className="col-span-2 rounded-none border border-[#EEEEEE] bg-[#FCFCFC] p-4 sm:col-span-1">
                <p className="text-[11px] uppercase tracking-[0.08em] text-[#666666]">
                  Hạng thẻ 12 tháng
                </p>
                <p
                  data-testid="vip-current-tier"
                  className="mt-1 whitespace-nowrap text-[18px] font-semibold text-[#15803D] tabular-nums"
                >
                  {activeTier}
                </p>
              </div>
            </div>

            {!isAuthenticated ? (
              <div className="mt-5 rounded-none border border-[#E5E5E5] bg-[#FDFCFA] p-4">
                <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
                  <label
                    htmlFor="vip-spend-simulator"
                    className="font-semibold uppercase tracking-[0.06em] text-[#202020]"
                  >
                    Thanh trượt thử tính quyền lợi VIP theo mức tích lũy:
                  </label>
                  <span className="font-semibold text-[#000000] tabular-nums">
                    {FORMAT_VND(simulatedSpendMillion * 1_000_000)} → Giảm -{activeVipPct}%
                  </span>
                </div>
                <input
                  id="vip-spend-simulator"
                  data-testid="vip-spend-simulator"
                  type="range"
                  min={0}
                  max={22}
                  step={1}
                  value={simulatedSpendMillion}
                  onChange={(e) => setSimulatedSpendMillion(Number(e.target.value))}
                  className="mt-2.5 h-1.5 w-full cursor-pointer accent-[#1C2024]"
                />
                <div className="mt-1 flex justify-between text-[11px] text-[#888888] tabular-nums">
                  <span>0₫ (5%)</span>
                  <span>5.000.000₫ (10%)</span>
                  <span>10.000.000₫+ (15%)</span>
                  <span>20.000.000₫ (DIAMOND)</span>
                </div>
              </div>
            ) : nextMillionTargetVnd !== null ? (
              <p className="mt-4 text-[13px] text-[#666666] tabular-nums">
                Còn thêm{' '}
                <strong className="text-[#000000]">
                  {FORMAT_VND(remainingToNextPctVnd)}
                </strong>{' '}
                chi tiêu tích lũy để nâng chiết khấu trọn đời lên{' '}
                <strong className="text-[#E60000]">-{activeVipPct + 1}%</strong>.
              </p>
            ) : (
              <p className="mt-4 text-[13px] font-medium text-[#15803D]">
                Bạn đã đạt mức chiết khấu VIP trọn đời tối đa -15%.
              </p>
            )}
          </div>

          {/* Dynamic Anti-Screenshot YMVIP Barcode Card (Authenticated JWT Only — Zero Phone Enumeration) */}
          <div
            data-testid="vip-dynamic-barcode-card"
            className="flex flex-col justify-between rounded-none border border-[#1C2024] bg-[#000000] p-6 text-[#FFFFFF] sm:p-8 lg:col-span-5"
          >
            <div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-[0.18em] text-[#CCCCCC]">
                  TRYVIBE VIP PASS · POS &amp; ONLINE
                </span>
                <span className="rounded-none border border-white/25 px-2.5 py-0.5 text-[11px] font-semibold text-[#FBB118] tabular-nums">
                  {activeTier} · -{activeVipPct}%
                </span>
              </div>

              {isAuthenticated ? (
                <>
                  <p className="mt-3 text-[18px] font-semibold text-[#FFFFFF]">
                    {session?.user?.fullName || 'Thành viên TryVibe Nam'}
                  </p>
                  <p className="mt-0.5 text-[12px] text-[#AAAAAA]">
                    Đưa mã vạch động này cho thu ngân tại cửa hàng để áp dụng ngay
                    chiết khấu VIP -{activeVipPct}% &amp; phiếu trong Ví ưu đãi.
                  </p>

                  <div className="mt-5 rounded-none bg-[#FFFFFF] p-4 text-[#000000]">
                    {loading && !wallet ? (
                      <p className="py-6 text-center text-[12px] text-[#666666]">
                        Đang đồng bộ mã vạch VIP bảo mật...
                      </p>
                    ) : wallet?.vipBarcode ? (
                      <>
                        <svg
                          role="img"
                          aria-label={`Mã vạch thành viên ${wallet.vipBarcode}`}
                          viewBox="0 0 220 56"
                          className="h-14 w-full"
                        >
                          {barcodeBars.map((w, idx) => (
                            <rect
                              key={`${idx}-${w}`}
                              x={6 + idx * 4.7}
                              y={4}
                              width={idx % 2 === 0 ? w * 1.25 : 1.1}
                              height={48}
                              fill={idx % 2 === 0 ? '#000000' : '#FFFFFF'}
                            />
                          ))}
                        </svg>
                        <p
                          data-testid="vip-barcode-value"
                          className="mt-2 text-center font-mono text-[12px] font-semibold tracking-[0.12em] text-[#000000] tabular-nums"
                        >
                          {wallet.vipBarcode}
                        </p>
                      </>
                    ) : (
                      <p className="py-5 text-center text-[12px] text-[#666666]">
                        Mã vạch POS sẽ tự động cấp khi dịch vụ tài khoản trực tuyến.
                      </p>
                    )}
                  </div>

                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[12px] text-[#CCCCCC]">
                    <span className="tabular-nums">
                      {barcodeRemainingSec !== null
                        ? `Tự khóa chống chụp màn hình sau: ${Math.floor(barcodeRemainingSec / 60)}:${String(barcodeRemainingSec % 60).padStart(2, '0')}`
                        : 'Mã ký HMAC bảo mật · Không hiển thị SĐT cá nhân'}
                    </span>
                    <button
                      type="button"
                      data-testid="vip-refresh-barcode-btn"
                      disabled={refreshingBarcode}
                      onClick={() => void loadVipData(session, true)}
                      className="cursor-pointer rounded-none border border-white/30 bg-transparent px-3 py-1.5 text-[11px] font-semibold uppercase tracking-[0.08em] text-[#FFFFFF] transition-colors hover:border-[#FFFFFF] hover:bg-white/10 disabled:opacity-50"
                    >
                      {refreshingBarcode ? 'Đang cấp mới...' : 'Làm mới mã vạch'}
                    </button>
                  </div>
                </>
              ) : (
                <div className="mt-5 rounded-none border border-white/15 bg-white/5 p-5">
                  <p className="text-[15px] font-semibold text-[#FFFFFF]">
                    Đăng nhập để mở Mã vạch YMVIP &amp; Ví ưu đãi cá nhân
                  </p>
                  <p className="mt-2 text-[12px] leading-relaxed text-[#CCCCCC]">
                    Để bảo vệ quyền riêng tư và chống dò số điện thoại khách hàng,
                    mã vạch VIP động (ký HMAC 5 phút) và Ví ưu đãi chỉ hiển thị sau
                    khi đăng nhập tài khoản chính chủ.
                  </p>
                  <div className="mt-5 flex flex-wrap gap-2.5">
                    <Link
                      href="/dang-nhap?returnTo=%2Fvip"
                      data-testid="vip-login-cta"
                      className="inline-flex h-[44px] items-center justify-center rounded-none bg-[#FFFFFF] px-5 text-[12px] font-semibold uppercase tracking-[0.08em] text-[#000000] transition-colors hover:bg-[#F0F0F0]"
                    >
                      Đăng nhập mở Thẻ VIP
                    </Link>
                    <Link
                      href="/dang-ky"
                      className="inline-flex h-[44px] items-center justify-center rounded-none border border-white/35 px-4 text-[12px] font-medium uppercase tracking-[0.08em] text-[#FFFFFF] transition-colors hover:border-[#FFFFFF]"
                    >
                      Đăng ký nhận ngay -5%
                    </Link>
                  </div>
                </div>
              )}
            </div>

            <div className="mt-5 border-t border-white/15 pt-3 text-[11px] text-[#AAAAAA]">
              Quy tắc bảo vệ biên giá: VIP 5%–15% áp dụng cho hàng nguyên giá / giảm
              nhẹ -5%; không cộng dồn thêm trên hàng Mở Bán -20%, Flash Sale, Outlet
              -30%..-63%.
            </div>
          </div>
        </section>

        {/* Axis 1: 11-Step Lifetime VIP Discount Ruler (5% -> 15%) */}
        <section
          data-testid="vip-lifetime-ruler"
          className="mt-8 rounded-none border border-[#E5E5E5] bg-[#FFFFFF] p-6 sm:p-8"
        >
          <div className="flex flex-wrap items-end justify-between gap-2">
            <div>
              <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#666666]">
                TRỤC 1 · TÍCH LŨY CHI TIÊU TRỌN ĐỜI
              </p>
              <h2 className="mt-1 font-[family-name:var(--yame-serif,Georgia,serif)] text-[26px] font-normal text-[#000000]">
                Thước Chiết Khấu VIP Trực Tiếp 5% → 15%
              </h2>
            </div>
            <span className="text-[12px] text-[#666666] tabular-nums">
              +1% cho mỗi 1.000.000₫ tích lũy · Trần 15% từ 10.000.000₫
            </span>
          </div>

          <div className="mt-5 grid grid-cols-3 gap-2 sm:grid-cols-6 lg:grid-cols-11">
            {VIP_RULER_STEPS.map((step) => {
              const reached = activeVipPct >= step.pct;
              const isCurrent = activeVipPct === step.pct;
              return (
                <div
                  key={step.pct}
                  className={`rounded-none border p-3 text-center transition-colors tabular-nums ${
                    isCurrent
                      ? 'border-[#1C2024] bg-[#1C2024] text-[#FFFFFF]'
                      : reached
                        ? 'border-[#202020] bg-[#F5F5F5] text-[#000000]'
                        : 'border-[#EEEEEE] bg-[#FCFCFC] text-[#888888]'
                  }`}
                >
                  <p className="text-[18px] font-bold">-{step.pct}%</p>
                  <p
                    className={`mt-0.5 text-[11px] ${
                      isCurrent ? 'text-[#CCCCCC]' : 'text-[#666666]'
                    }`}
                  >
                    {step.spendMillion === 0
                      ? 'Từ 0₫'
                      : `≥ ${step.spendMillion} triệu`}
                  </p>
                </div>
              );
            })}
          </div>
        </section>

        {/* Axis 2: 6-Tier 12-Month Rolling Spend Table */}
        <section
          data-testid="vip-6tier-table"
          className="mt-8 rounded-none border border-[#E5E5E5] bg-[#FFFFFF] p-6 sm:p-8"
        >
          <div className="flex flex-wrap items-end justify-between gap-2">
            <div>
              <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#666666]">
                TRỤC 2 · CHI TIÊU 12 THÁNG GẦN NHẤT ({YAME_LOYALTY_TIERS.length} HẠNG THẺ)
              </p>
              <h2 className="mt-1 font-[family-name:var(--yame-serif,Georgia,serif)] text-[26px] font-normal text-[#000000]">
                Bảng Đặc Quyền Hạng Thẻ &amp; Dịch Vụ Hậu Mãi
              </h2>
            </div>
            <span className="text-[12px] text-[#666666] tabular-nums">
              Chi tiêu 12 tháng hiện tại: {FORMAT_VND(rolling12mSpendVnd)}
            </span>
          </div>

          <div className="mt-5 overflow-x-auto w-full">
            <table className="w-full border-collapse text-left text-[13px]">
              <thead>
                <tr className="border-b border-[#202020] bg-[#FCFCFC] text-[11px] font-semibold uppercase tracking-[0.08em] text-[#666666]">
                  <th className="whitespace-nowrap px-4 py-3">Hạng thẻ</th>
                  <th className="whitespace-nowrap px-4 py-3">
                    Chi tiêu 12 tháng
                  </th>
                  <th className="px-4 py-3">Đặc quyền Ví ưu đãi &amp; Sinh nhật</th>
                  <th className="px-4 py-3">Chính sách Bảo hành &amp; O2O</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#EEEEEE]">
                {TIER_SPEC_ROWS.map((row) => {
                  const isCurrent = row.tier === activeTier;
                  return (
                    <tr
                      key={row.tier}
                      className={
                        isCurrent ? 'bg-[#FDFCFA] font-medium' : 'bg-[#FFFFFF]'
                      }
                    >
                      <td className="whitespace-nowrap px-4 py-3.5 tabular-nums">
                        <span className="inline-flex items-center gap-2">
                          <span className="font-semibold text-[#000000]">
                            {row.labelVi}
                          </span>
                          {isCurrent ? (
                            <span className="rounded-none bg-[#15803D] px-2 py-0.5 text-[10px] font-semibold uppercase text-[#FFFFFF]">
                              Đang kích hoạt
                            </span>
                          ) : null}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3.5 text-[#202020] tabular-nums">
                        {row.rolling12mRangeVi}
                      </td>
                      <td
                        className="max-w-[320px] truncate px-4 py-3.5 text-[#202020]"
                        title={row.birthdayPerkVi}
                      >
                        {row.birthdayPerkVi}
                      </td>
                      <td
                        className="max-w-[340px] truncate px-4 py-3.5 text-[#666666]"
                        title={row.servicePerkVi}
                      >
                        {row.servicePerkVi}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>

        {/* Offer Wallet (Ví Ưu Đãi) — Paginated */}
        <section
          ref={offersTopRef}
          data-testid="vip-offer-wallet-section"
          className="mt-8 rounded-none border border-[#E5E5E5] bg-[#FFFFFF] p-6 sm:p-8"
        >
          <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#EEEEEE] pb-4">
            <div>
              <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#666666]">
                VÍ ƯU ĐÃI (OFFER WALLET)
              </p>
              <h2 className="mt-1 font-[family-name:var(--yame-serif,Georgia,serif)] text-[26px] font-normal text-[#000000]">
                Phiếu Giảm Giá Sinh Nhật, Hoàn Tiền &amp; Chiến Dịch
              </h2>
            </div>

            <div className="flex flex-wrap items-center gap-1.5" role="tablist">
              {OFFER_TABS.map((tab) => {
                const selected = offerTab === tab.key;
                return (
                  <button
                    key={tab.key}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    onClick={() => setOfferTab(tab.key)}
                    className={`h-8 cursor-pointer rounded-none px-3 text-[12px] font-medium transition-colors ${
                      selected
                        ? 'border border-[#1C2024] bg-[#1C2024] text-[#FFFFFF]'
                        : 'border border-[#DDDDDD] bg-[#FFFFFF] text-[#202020] hover:border-[#000000]'
                    }`}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>
          </div>

          {filteredOffers.length === 0 ? (
            <div className="mt-6 rounded-none border border-[#EEEEEE] bg-[#FCFCFC] p-8 text-center">
              <p className="text-[14px] font-medium text-[#202020]">
                {loading
                  ? 'Đang tải danh sách phiếu trong Ví ưu đãi...'
                  : 'Hiện chưa có phiếu nào trong phân nhóm này.'}
              </p>
              <p className="mt-1.5 text-[12px] text-[#666666]">
                {isAuthenticated
                  ? 'Phiếu Sinh nhật và Hoàn tiền sẽ tự động cấp vào Ví ưu đãi khi đến kỳ hoặc sau khi hoàn tất đơn hàng.'
                  : 'Đăng nhập tài khoản VIP để xem các mã Sinh nhật và Hoàn tiền cấp riêng cho bạn.'}
              </p>
              <div className="mt-4 flex flex-wrap justify-center gap-3">
                <Link
                  href="/khuyen-mai"
                  className="inline-flex h-[40px] items-center justify-center rounded-none bg-[#1C2024] px-5 text-[12px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#000000]"
                >
                  Xem Deal Mở Bán -20% &amp; Flash Sale
                </Link>
                {!isAuthenticated ? (
                  <Link
                    href="/dang-nhap?returnTo=%2Fvip"
                    className="inline-flex h-[40px] items-center justify-center rounded-none border border-[#1C2024] bg-[#FFFFFF] px-5 text-[12px] font-medium text-[#1C2024] transition-colors hover:bg-[#1C2024] hover:text-[#FFFFFF]"
                  >
                    Đăng nhập mở Ví ưu đãi
                  </Link>
                ) : null}
              </div>
            </div>
          ) : (
            <>
              <div className="mt-6 grid gap-4 md:grid-cols-2">
                {offersPagination.pageItems.map((offer) => (
                  <article
                    key={offer.id}
                    data-testid={`vip-offer-card-${offer.code}`}
                    className="flex flex-col justify-between rounded-none border border-[#E5E5E5] bg-[#FCFCFC] p-5"
                  >
                    <div>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="rounded-none bg-[#000000] px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.1em] text-[#FFFFFF]">
                          {KIND_LABELS_VI[offer.kind]}
                        </span>
                        <span className="whitespace-nowrap rounded-none border border-[#E60000]/30 bg-[#E60000]/10 px-2.5 py-0.5 text-[11px] font-semibold text-[#E60000] tabular-nums">
                          {offer.badgeText}
                        </span>
                      </div>

                      <h3
                        className="mt-2.5 truncate text-[15px] font-semibold text-[#000000]"
                        title={offer.title}
                      >
                        {offer.title}
                      </h3>
                      <p
                        className="mt-1 line-clamp-2 text-[12px] text-[#666666]"
                        title={offer.description}
                      >
                        {offer.description}
                      </p>
                    </div>

                    <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-[#EEEEEE] pt-3">
                      <div className="text-[11px] text-[#666666] tabular-nums">
                        <span className="font-mono font-semibold text-[#000000]">
                          {offer.code}
                        </span>
                        <span> · Đơn từ {FORMAT_VND(offer.minOrderVnd)}</span>
                        {offer.expiresAt ? (
                          <span>
                            {' '}
                            · HSD{' '}
                            {new Date(offer.expiresAt).toLocaleDateString('vi-VN')}
                          </span>
                        ) : null}
                      </div>

                      <div className="flex shrink-0 items-center gap-2 whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => void handleCopyVoucher(offer.code)}
                          className="h-8 cursor-pointer rounded-none border border-[#1C2024] bg-[#FFFFFF] px-3 text-[11px] font-medium text-[#1C2024] transition-colors hover:bg-[#1C2024] hover:text-[#FFFFFF]"
                        >
                          Sao chép mã
                        </button>
                        <Link
                          href="/gio-hang"
                          className="inline-flex h-8 items-center justify-center rounded-none bg-[#1C2024] px-3 text-[11px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#000000]"
                        >
                          Dùng ngay
                        </Link>
                      </div>
                    </div>
                  </article>
                ))}
              </div>

              <PaginationBar
                page={offersPagination.page}
                totalPages={offersPagination.totalPages}
                totalItems={offersPagination.totalItems}
                pageSize={offersPagination.pageSize}
                pageSizeOptions={[10, 20, 50]}
                itemLabel="phiếu ưu đãi"
                scrollTargetRef={offersTopRef}
                alwaysShow
                ariaLabel="Phân trang Ví ưu đãi VIP"
                testId="vip-offers-pagination"
                onPageChange={offersPagination.setPage}
                onPageSizeChange={offersPagination.setPageSize}
              />
            </>
          )}
        </section>

        {/* Loyalty Ledger Table (Authenticated with transactions) */}
        {isAuthenticated && ledgerEntries.length > 0 ? (
          <section
            ref={ledgerTopRef}
            data-testid="vip-ledger-section"
            className="mt-8 rounded-none border border-[#E5E5E5] bg-[#FFFFFF] p-6 sm:p-8"
          >
            <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#666666]">
              NHẬT KÝ TÍCH LŨY &amp; ĐIỂM THƯỞNG
            </p>
            <h2 className="mt-1 font-[family-name:var(--yame-serif,Georgia,serif)] text-[24px] font-normal text-[#000000]">
              Lịch Sử Giao Dịch Thành Viên ({wallet?.availablePoints ?? 0} điểm khả dụng)
            </h2>

            <div className="mt-4 overflow-x-auto w-full">
              <table className="w-full border-collapse text-left text-[13px]">
                <thead>
                  <tr className="border-b border-[#202020] bg-[#FCFCFC] text-[11px] font-semibold uppercase tracking-[0.08em] text-[#666666]">
                    <th className="whitespace-nowrap px-4 py-3">Thời gian</th>
                    <th className="whitespace-nowrap px-4 py-3">Loại giao dịch</th>
                    <th className="whitespace-nowrap px-4 py-3">Mã đơn</th>
                    <th className="px-4 py-3">Ghi chú</th>
                    <th className="whitespace-nowrap px-4 py-3 text-right">
                      Biến động điểm
                    </th>
                    <th className="whitespace-nowrap px-4 py-3 text-right">
                      Số dư sau
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#EEEEEE]">
                  {ledgerPagination.pageItems.map((entry) => (
                    <tr key={entry.id}>
                      <td className="whitespace-nowrap px-4 py-3 text-[#666666] tabular-nums">
                        {new Date(entry.createdAt).toLocaleDateString('vi-VN')}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 font-medium text-[#202020]">
                        {TX_TYPE_LABELS_VI[entry.txType] || entry.txType}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 font-mono text-[12px] text-[#202020] tabular-nums">
                        {entry.orderCode || '—'}
                      </td>
                      <td
                        className="max-w-[260px] truncate px-4 py-3 text-[#666666]"
                        title={entry.note || ''}
                      >
                        {entry.note || '—'}
                      </td>
                      <td
                        className={`whitespace-nowrap px-4 py-3 text-right font-semibold tabular-nums ${
                          entry.pointsDelta >= 0
                            ? 'text-[#15803D]'
                            : 'text-[#C81E1E]'
                        }`}
                      >
                        {entry.pointsDelta >= 0
                          ? `+${entry.pointsDelta}`
                          : entry.pointsDelta}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-right text-[#202020] tabular-nums">
                        {entry.balanceAfter}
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
              itemLabel="giao dịch"
              scrollTargetRef={ledgerTopRef}
              alwaysShow
              ariaLabel="Phân trang lịch sử điểm VIP"
              testId="vip-ledger-pagination"
              onPageChange={ledgerPagination.setPage}
              onPageSizeChange={ledgerPagination.setPageSize}
            />
          </section>
        ) : null}

        {/* Category Warranty & Exchange Policy Summary Strip */}
        <section className="mt-8 grid gap-4 md:grid-cols-3">
          <div className="rounded-none border border-[#E5E5E5] bg-[#FFFFFF] p-5">
            <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[#000000]">
              01 · ĐƠN TỐI THIỂU &amp; FREESHIP 50.000Đ
            </p>
            <p className="mt-2 text-[13px] leading-relaxed text-[#666666]">
              Đơn đặt hàng Online áp dụng từ{' '}
              <strong>{FORMAT_VND(YAME_MIN_ONLINE_ORDER_VND)}</strong> và tự động{' '}
              <strong>Miễn phí vận chuyển 100% toàn quốc</strong>. Mua lẻ trực tiếp
              tại quầy POS không giới hạn giá trị tối thiểu.
            </p>
          </div>

          <div className="rounded-none border border-[#E5E5E5] bg-[#FFFFFF] p-5">
            <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[#000000]">
              02 · BẢO HÀNH 365 NGÀY ĐƯỜNG MAY &amp; PHỤ LIỆU
            </p>
            <p className="mt-2 text-[13px] leading-relaxed text-[#666666]">
              Áp dụng 365 ngày cho Áo, Quần, Giày Dép, Balo, Túi, Ví da và Thắt
              lưng. Không áp dụng chế độ bảo hành đối với Nước hoa EDP và Quần lót
              Boxer.
            </p>
          </div>

          <div className="rounded-none border border-[#E5E5E5] bg-[#FFFFFF] p-5">
            <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[#000000]">
              03 · ĐỔI HÀNG 14 NGÀY THEO DANH MỤC
            </p>
            <p className="mt-2 text-[13px] leading-relaxed text-[#666666]">
              Mọi khách hàng được đổi trong <strong>14 ngày</strong>. Hàng khuyến
              mãi sâu (≥ 20%) hỗ trợ đổi size trên cùng mã/màu. Không đổi trả Tất
              vớ, Đồ lót Boxer và Nước hoa vì lý do vệ sinh.
            </p>
          </div>
        </section>
      </div>
    </div>
  );
}
