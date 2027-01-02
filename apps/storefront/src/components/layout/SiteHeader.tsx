'use client';

import { useLenis } from 'lenis/react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent,
} from 'react';
import type { CartDto, UserSummaryDto } from '@atelier/contracts';
import { usePrefersReducedMotion, useScrollLock } from '@atelier/motion-kit';
import { useWishlistIds } from '@/components/WishlistButton';
import {
  apiFetch,
  getStoredSession,
  subscribeSession,
} from '@/lib/api-client';
import {
  getCurrentReturnPath,
  purgeLegacyGuestCartStorage,
  requireStorefrontAuthForService,
} from '@/lib/auth-gate';
import { normalizeMediaUrl } from '@/lib/media-url';
import {
  onCartUpdated,
  onRefreshCartCount,
  openQuickBagDrawer,
} from '@/lib/storefront-actions';
import { SearchOverlay } from './SearchOverlay';
import { TopbarPromoBanner } from './TopbarPromoBanner';

export interface SiteHeaderProps {
  brandName?: string;
  brandSub?: string;
}

type MegaCategoryKey =
  | 'ao-thun'
  | 'ao-so-mi'
  | 'ao-khoac'
  | 'quan-jeans'
  | 'quan-dai'
  | 'quan-tay'
  | 'quan-short'
  | 'phu-kien';

interface MegaProductTypeLink {
  readonly label: string;
  readonly href: string;
}

interface MegaAccessoryPillar {
  readonly heading: string;
  readonly promoTitle: string;
  readonly promoSubtitle: string;
  readonly promoHref: string;
  readonly promoImage: string;
  readonly items: readonly MegaProductTypeLink[];
}

interface MegaDesignLine {
  readonly title: string;
  readonly subtitle: string;
  readonly href: string;
  readonly testId?: string;
}

interface MegaCategoryConfig {
  readonly key: MegaCategoryKey;
  readonly label: string;
  readonly href: string;
  readonly testId?: string;
  readonly productTypes: readonly MegaProductTypeLink[];
  readonly accessoryPillars?: readonly MegaAccessoryPillar[];
  readonly promoTitle: string;
  readonly promoSubtitle: string;
  readonly promoHref: string;
  readonly promoImage: string;
}

export const DESIGN_LINES: readonly MegaDesignLine[] = [
  {
    title: 'Non Branded · Thiết Yếu',
    subtitle: 'Mặc bền · Mặc mềm · Giảm mặc định -5%',
    href: '/bo-suu-tap?dong=non-branded',
  },
  {
    title: 'Seventy Seven · Năng Động',
    subtitle: 'Phom F1–F5 trẻ trung cho nam giới Việt',
    href: '/bo-suu-tap?dong=seventy-seven',
  },
  {
    title: 'The CEO · Công Sở Nam',
    subtitle: 'Sơ mi chống nhăn & quần tây đứng phom',
    href: '/bo-suu-tap?dong=the-ceo',
  },
  {
    title: 'The No Style · Phóng Khoáng',
    subtitle: 'Phom F4 Loose & F5 Boxy/Baggy hiện đại',
    href: '/bo-suu-tap?dong=the-no-style',
  },
  {
    title: 'The Weekend · Thư Giãn',
    subtitle: 'Thoáng mát cuối tuần, dạo phố & du lịch',
    href: '/bo-suu-tap?dong=the-weekend',
  },
  {
    title: 'The Beginner · Thể Thao',
    subtitle: 'Co giãn vận động, khô nhanh & khử mùi',
    href: '/bo-suu-tap?dong=the-beginner',
  },
  {
    title: '#Y2010 · Phụ Kiện & Nước Hoa',
    subtitle: 'Giày dép, Nước hoa EDP, Balo & Ví da RFID',
    href: '/bo-suu-tap?dong=y2010',
  },
  {
    title: 'Xưởng Phối Đồ & Thử 3D',
    subtitle: 'Ghép set trên người mẫu Nam & thử 3D 60 FPS',
    href: '/phoi-do',
  },
  {
    title: 'Mặc Đúng Gu · Tạp Chí Nam',
    subtitle: 'Cẩm nang chọn phom F1–F5, giày & nước hoa',
    href: '/cam-hung',
    testId: 'header-editorial-link',
  },
] as const;

export const ACCESSORY_PILLARS: readonly MegaAccessoryPillar[] = [
  {
    heading: 'BALO · TÚI · VÍ · THẮT LƯNG',
    promoTitle: 'BALO · TÚI ĐEO · VÍ DA RFID',
    promoSubtitle: 'Trượt nước Cordura · Da bò khóa tự động · Bảo hành 365 ngày',
    promoHref: '/bo-suu-tap?category=phu-kien',
    promoImage: '/campaigns/mega-phu-kien.webp',
    items: [
      { label: 'Balo Nam Laptop & Du Lịch', href: '/bo-suu-tap?category=phu-kien&kieu=balo' },
      { label: 'Túi Đeo Chéo / Messenger / Tote', href: '/bo-suu-tap?category=phu-kien&kieu=tui-deo' },
      { label: 'Ví Da Nam Chống Quét RFID', href: '/bo-suu-tap?category=phu-kien&kieu=vi-da' },
      { label: 'Thắt Lưng Da Nam Khóa Tự Động', href: '/bo-suu-tap?category=phu-kien&kieu=that-lung' },
    ],
  },
  {
    heading: 'GIÀY DÉP · BOXER · TẤT VỚ',
    promoTitle: 'GIÀY LOAFER/SNEAKER & DÉP 39–45',
    promoSubtitle: 'Size 39–45 & 40-41..44-45 · Combo 3 Boxer · Combo 3/5 Tất',
    promoHref: '/bo-suu-tap?category=giay-dep',
    promoImage: '/campaigns/mega-giay-dep.webp',
    items: [
      { label: 'Giày Loafer & Sneaker Nam (39–44)', href: '/bo-suu-tap?category=giay-dep&kieu=giay-nam' },
      { label: 'Dép EVA & Đế Trấu Nam (40-41..44-45)', href: '/bo-suu-tap?category=giay-dep&kieu=dep-nam' },
      { label: 'Quần Lót Boxer Nam Combo 3', href: '/bo-suu-tap?category=phu-kien&kieu=quan-lot' },
      { label: 'Tất Vớ Khử Mùi Combo 3 / Combo 5', href: '/bo-suu-tap?category=phu-kien&kieu=tat-vo' },
    ],
  },
  {
    heading: 'NƯỚC HOA EDP · NÓN NAM',
    promoTitle: 'NƯỚC HOA NAM EDP NO.01–NO.10',
    promoSubtitle: 'Lưu hương 8–12h (8ml & 50ml) · Nón Twill & Bucket #Y2010',
    promoHref: '/bo-suu-tap?category=nuoc-hoa',
    promoImage: '/campaigns/mega-nuoc-hoa.webp',
    items: [
      { label: 'Nước Hoa Nam EDP No.01–No.10 (8ml / 50ml)', href: '/bo-suu-tap?category=nuoc-hoa&kieu=nuoc-hoa-edp' },
      { label: 'Nón Kết & Bucket Nam Tối Giản', href: '/bo-suu-tap?category=phu-kien&kieu=non-nam' },
      { label: 'Phụ Kiện Ghép Đơn < 50.000₫ (Mở Freeship)', href: '/bo-suu-tap?priceBucket=lt50k' },
      { label: 'Xem tất cả Phụ Kiện Nam', href: '/bo-suu-tap?category=phu-kien' },
    ],
  },
] as const;

export const MEGA_CATEGORIES: readonly MegaCategoryConfig[] = [
  {
    key: 'ao-thun',
    label: 'ÁO THUN',
    href: '/bo-suu-tap?category=ao-thun',
    testId: 'header-megamenu-trigger',
    productTypes: [
      { label: 'Áo Thun Cổ Tròn Nam (F2–F5)', href: '/bo-suu-tap?category=ao-thun&kieu=ao-thun-co-tron' },
      { label: 'Áo Polo & Henley Nam Chuẩn Phom', href: '/bo-suu-tap?category=ao-thun&kieu=ao-polo-henley' },
      { label: 'Áo Tank Top & Ba Lỗ Thể Thao (F1)', href: '/bo-suu-tap?category=ao-thun&kieu=ao-tank-top' },
      { label: 'Áo Thun Dệt Kim Nam Cao Cấp', href: '/bo-suu-tap?category=ao-thun&kieu=ao-thun-det-kim' },
      { label: 'Xem tất cả Áo Thun Nam', href: '/bo-suu-tap?category=ao-thun' },
    ],
    promoTitle: 'ÁO THUN & POLO NAM MỚI -20%',
    promoSubtitle: 'Giá gốc từ 147.000₫ · Phom F1–F5 · S–XXL',
    promoHref: '/bo-suu-tap?category=ao-thun',
    promoImage: '/campaigns/mega-ao-thun.webp',
  },
  {
    key: 'ao-so-mi',
    label: 'ÁO SƠ MI',
    href: '/bo-suu-tap?category=ao-so-mi',
    productTypes: [
      { label: 'Sơ Mi Dài Tay Công Sở Chống Nhăn (The CEO)', href: '/bo-suu-tap?category=ao-so-mi&kieu=ao-so-mi-tay-dai' },
      { label: 'Sơ Mi Ngắn Tay & Cổ Cuban Thoáng Mát', href: '/bo-suu-tap?category=ao-so-mi&kieu=ao-so-mi-tay-ngan' },
      { label: 'Sơ Mi Phom Chuẩn Regular (F3)', href: '/bo-suu-tap?category=ao-so-mi&fit=F3_REGULAR' },
      { label: 'Xem tất cả Áo Sơ Mi Nam', href: '/bo-suu-tap?category=ao-so-mi' },
    ],
    promoTitle: 'SƠ MI NAM CHỐNG NHĂN',
    promoSubtitle: 'Sợi Bamboo & Oxford · S–XXL · Bảo hành 365 ngày',
    promoHref: '/bo-suu-tap?category=ao-so-mi',
    promoImage: '/campaigns/mega-ao-so-mi.webp',
  },
  {
    key: 'ao-khoac',
    label: 'ÁO KHOÁC',
    href: '/bo-suu-tap?category=ao-khoac',
    productTypes: [
      { label: 'Áo Khoác Gió & Dù Trượt Nước', href: '/bo-suu-tap?category=ao-khoac&kieu=ao-khoac-du' },
      { label: 'Áo Khoác Hoodie & Sweater Thun', href: '/bo-suu-tap?category=ao-khoac&kieu=ao-khoac-thun' },
      { label: 'Áo Khoác Bomber, Jean & Kaki', href: '/bo-suu-tap?category=ao-khoac&kieu=ao-khoac-jean-kaki' },
      { label: 'Áo Khoác Blazer & Cardigan Nam', href: '/bo-suu-tap?category=ao-khoac&kieu=ao-khoac-blazer' },
      { label: 'Xem tất cả Áo Khoác Nam', href: '/bo-suu-tap?category=ao-khoac' },
    ],
    promoTitle: 'ÁO KHOÁC NAM ĐA THỜI TIẾT',
    promoSubtitle: 'Trượt nước · Chống nắng · Phối lớp gọn gàng',
    promoHref: '/bo-suu-tap?category=ao-khoac',
    promoImage: '/campaigns/mega-ao-khoac.webp',
  },
  {
    key: 'quan-jeans',
    label: 'QUẦN JEANS',
    href: '/bo-suu-tap?category=quan-jeans',
    productTypes: [
      { label: 'Quần Jeans Slim & Straight (F2–F3 · 29–36)', href: '/bo-suu-tap?category=quan-jeans&kieu=quan-jeans-slim-regular' },
      { label: 'Quần Jeans Baggy & Ống Rộng (F4–F5 · 29–36)', href: '/bo-suu-tap?category=quan-jeans&kieu=quan-jeans-baggy-ong-rong' },
      { label: 'Quần Jeans Công Nghệ Co Giãn', href: '/bo-suu-tap?category=quan-jeans&kieu=quan-jeans-cong-nghe' },
      { label: 'Xem tất cả Quần Jeans Nam', href: '/bo-suu-tap?category=quan-jeans' },
    ],
    promoTitle: 'DENIM & JEANS NAM SIZE 29–36',
    promoSubtitle: 'Đủ 3 phom Slim · Straight · Baggy · Khóa YKK bền bỉ',
    promoHref: '/bo-suu-tap?category=quan-jeans',
    promoImage: '/campaigns/mega-quan-jeans.webp',
  },
  {
    key: 'quan-dai',
    label: 'QUẦN DÀI',
    href: '/bo-suu-tap?category=quan-dai',
    productTypes: [
      { label: 'Quần Dài Kaki, Chinos & Cargo (29–36)', href: '/bo-suu-tap?category=quan-dai&kieu=quan-dai-kaki-cargo' },
      { label: 'Quần Dài Lưng Thun & Jogger Nam', href: '/bo-suu-tap?category=quan-dai&kieu=quan-dai-lung-thun-jogger' },
      { label: 'Xem tất cả Quần Dài Nam', href: '/bo-suu-tap?category=quan-dai' },
    ],
    promoTitle: 'QUẦN DÀI KAKI & CARGO NAM',
    promoSubtitle: 'Co giãn thoải mái · Mặc đi làm & dạo phố',
    promoHref: '/bo-suu-tap?category=quan-dai',
    promoImage: '/campaigns/mega-quan-dai.webp',
  },
  {
    key: 'quan-tay',
    label: 'QUẦN TÂY',
    href: '/bo-suu-tap?category=quan-tay',
    productTypes: [
      { label: 'Quần Tây Công Sở Smart-Fit (29–36)', href: '/bo-suu-tap?category=quan-tay&kieu=quan-tay-cong-so' },
      { label: 'Quần Tây Ống Suông & Ống Rộng', href: '/bo-suu-tap?category=quan-tay&kieu=quan-tay-ong-suong' },
      { label: 'Xem tất cả Quần Tây Nam', href: '/bo-suu-tap?category=quan-tay' },
    ],
    promoTitle: 'QUẦN TÂY NAM THE CEO',
    promoSubtitle: 'Đứng ly sắc nét · Vòng lưng chuẩn 29–36',
    promoHref: '/bo-suu-tap?category=quan-tay',
    promoImage: '/campaigns/mega-quan-tay.webp',
  },
  {
    key: 'quan-short',
    label: 'QUẦN SHORT',
    href: '/bo-suu-tap?category=quan-short',
    productTypes: [
      { label: 'Quần Short Lưng Thun & Thể Thao', href: '/bo-suu-tap?category=quan-short&kieu=quan-short-lung-thun' },
      { label: 'Quần Short Kaki & Jeans Lưng Gài', href: '/bo-suu-tap?category=quan-short&kieu=quan-short-kaki-jeans' },
      { label: 'Xem tất cả Quần Short Nam', href: '/bo-suu-tap?category=quan-short' },
    ],
    promoTitle: 'QUẦN SHORT NAM THOÁNG MÁT',
    promoSubtitle: 'Giá từ 147.000₫ · Freeship toàn quốc từ 50K',
    promoHref: '/bo-suu-tap?category=quan-short',
    promoImage: '/campaigns/mega-quan-short.webp',
  },
  {
    key: 'phu-kien',
    label: 'PHỤ KIỆN',
    href: '/bo-suu-tap?category=phu-kien',
    testId: 'header-accessories-trigger',
    productTypes: ACCESSORY_PILLARS.flatMap((p) => p.items),
    accessoryPillars: ACCESSORY_PILLARS,
    promoTitle: 'GIÀY DÉP · NƯỚC HOA EDP · BALO NAM',
    promoSubtitle: 'Giày 39–44 · EDP No.01–No.10 · Combo Boxer & Tất vớ',
    promoHref: '/bo-suu-tap?category=phu-kien',
    promoImage: '/campaigns/mega-phu-kien.webp',
  },
] as const;

export function formatCompactAccountDisplay(fullName: string): {
  shortName: string;
  initials: string;
} {
  const cleaned = fullName
    .replace(/\s*\([^)]*\)\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const baseName = cleaned || fullName.trim() || 'Tài khoản';
  const words = baseName.split(' ').filter(Boolean);
  const shortName =
    words.length >= 3 ? `${words[0]} ${words[words.length - 1]}` : baseName;

  let initials = 'TV';
  if (words.length >= 2) {
    const firstChar = Array.from(words[0] ?? '')[0] ?? '';
    const lastChar = Array.from(words[words.length - 1] ?? '')[0] ?? '';
    initials = `${firstChar}${lastChar}`.toUpperCase();
  } else if (words.length === 1) {
    initials = Array.from(words[0] ?? '')
      .slice(0, 2)
      .join('')
      .toUpperCase();
  }
  return { shortName, initials: initials || 'TV' };
}

function ChevronSvg({ active }: { active: boolean }) {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      aria-hidden="true"
      className={`shrink-0 transition-transform duration-200 ${
        active ? 'rotate-180 text-[#E60000]' : 'group-hover:text-[#E60000]'
      }`}
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

export function SiteHeader({
  brandName = 'TryVibe',
  brandSub = 'Fashion Store',
}: SiteHeaderProps) {
  const pathname = usePathname();
  const router = useRouter();
  const lenis = useLenis();
  const reducedMotion = usePrefersReducedMotion();
  const wishlistIds = useWishlistIds();

  const [scrolled, setScrolled] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [quickQuery, setQuickQuery] = useState('');
  const [activeMegaKey, setActiveMegaKey] = useState<MegaCategoryKey | null>(
    null,
  );
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [expandedMobileKey, setExpandedMobileKey] =
    useState<MegaCategoryKey | null>('phu-kien');
  const [user, setUser] = useState<UserSummaryDto | null>(null);
  const [cartQty, setCartQty] = useState(0);

  const shellRef = useRef<HTMLElement | null>(null);
  const lastMegaTriggerRef = useRef<HTMLElement | null>(null);
  const hoverCloseTimerRef = useRef<number | null>(null);

  const activeMega =
    MEGA_CATEGORIES.find((c) => c.key === activeMegaKey) ?? null;
  const megaMenuOpen = activeMega !== null;

  useScrollLock(mobileMenuOpen);

  useEffect(() => {
    setActiveMegaKey(null);
    setMobileMenuOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onScroll = () => setScrolled(window.scrollY > 16);
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  useEffect(() => {
    return () => {
      if (hoverCloseTimerRef.current !== null) {
        window.clearTimeout(hoverCloseTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      return undefined;
    }
    const root = document.documentElement;
    root.style.setProperty('--announcement-h', '0px');

    const syncHeaderHeightVar = () => {
      const el = shellRef.current;
      const navHeight = el
        ? Math.max(64, Math.round(el.getBoundingClientRect().height))
        : 80;
      const nextPx = `${navHeight}px`;
      if (root.style.getPropertyValue('--nav-h') !== nextPx) {
        root.style.setProperty('--nav-h', nextPx);
      }
      if (root.style.getPropertyValue('--storefront-header-h') !== nextPx) {
        root.style.setProperty('--storefront-header-h', nextPx);
      }
    };

    syncHeaderHeightVar();
    const resizeObserver =
      typeof ResizeObserver !== 'undefined' && shellRef.current
        ? new ResizeObserver(syncHeaderHeightVar)
        : null;
    if (resizeObserver && shellRef.current) {
      resizeObserver.observe(shellRef.current);
    }
    window.addEventListener('resize', syncHeaderHeightVar, { passive: true });

    return () => {
      resizeObserver?.disconnect();
      window.removeEventListener('resize', syncHeaderHeightVar);
    };
  }, [pathname]);

  const loadCartCount = useCallback(async () => {
    const session = getStoredSession();
    if (!session?.accessToken) {
      purgeLegacyGuestCartStorage();
      setCartQty(0);
      return;
    }
    const res = await apiFetch<CartDto>('/bff/v1/storefront/cart', {
      skipAuthRefresh: true,
      timeoutMs: 4000,
    });
    if (res.ok && res.data && typeof res.data.totalQty === 'number') {
      setCartQty(res.data.totalQty);
    } else if (res.status === 401) {
      setCartQty(0);
    }
  }, []);

  useEffect(() => {
    const syncUser = () => {
      const session = getStoredSession();
      setUser(session?.user ?? null);
      if (!session?.accessToken) {
        purgeLegacyGuestCartStorage();
        setCartQty(0);
        return;
      }
      void loadCartCount();
    };
    syncUser();
    const unsubSession = subscribeSession(syncUser);
    const unsubCart = onCartUpdated((cart) => {
      if (!getStoredSession()?.accessToken) {
        setCartQty(0);
        return;
      }
      if (cart && typeof cart.totalQty === 'number') {
        setCartQty(cart.totalQty);
      } else {
        void loadCartCount();
      }
    });
    const unsubRefresh = onRefreshCartCount(() => {
      void loadCartCount();
    });

    return () => {
      unsubSession();
      unsubCart();
      unsubRefresh();
    };
  }, [loadCartCount]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (megaMenuOpen) {
          setActiveMegaKey(null);
          lastMegaTriggerRef.current?.focus();
          return;
        }
        if (mobileMenuOpen) {
          setMobileMenuOpen(false);
          return;
        }
      }

      const target = event.target as HTMLElement | null;
      const isInputFocused =
        target?.tagName === 'INPUT' ||
        target?.tagName === 'TEXTAREA' ||
        target?.tagName === 'SELECT' ||
        target?.isContentEditable;

      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setActiveMegaKey(null);
        setMobileMenuOpen(false);
        setSearchOpen((prev) => !prev);
        return;
      }

      if (event.key === '/' && !isInputFocused && !searchOpen) {
        event.preventDefault();
        setActiveMegaKey(null);
        setMobileMenuOpen(false);
        setSearchOpen(true);
      }
    };

    const onPointerDown = (event: PointerEvent) => {
      if (!megaMenuOpen) return;
      const node = event.target as Node | null;
      if (node && shellRef.current && !shellRef.current.contains(node)) {
        setActiveMegaKey(null);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('pointerdown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('pointerdown', onPointerDown);
    };
  }, [megaMenuOpen, mobileMenuOpen, searchOpen]);

  const handleBrandClick = useCallback(
    (event: MouseEvent<HTMLAnchorElement>) => {
      setActiveMegaKey(null);
      setMobileMenuOpen(false);
      if (pathname !== '/') return;
      event.preventDefault();
      const prefersReduced =
        reducedMotion ||
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (lenis) {
        lenis.scrollTo(0, {
          immediate: prefersReduced,
          duration: prefersReduced ? undefined : 0.8,
        });
      } else {
        window.scrollTo({
          top: 0,
          behavior: prefersReduced ? 'auto' : 'smooth',
        });
      }
      window.history?.replaceState?.(null, '', '/');
    },
    [lenis, pathname, reducedMotion],
  );

  const handleTryOnGateClick = useCallback(
    (event: MouseEvent<HTMLAnchorElement>) => {
      setActiveMegaKey(null);
      setMobileMenuOpen(false);
      if (!getStoredSession()?.accessToken) {
        event.preventDefault();
        requireStorefrontAuthForService({
          type: 'OPEN_TRYON',
          mode: 'PAGE',
          returnPath: '/thu-do-ai',
          createdAt: Date.now(),
        });
      }
    },
    [],
  );

  const handleOpenCart = useCallback(() => {
    setActiveMegaKey(null);
    setMobileMenuOpen(false);
    requireStorefrontAuthForService(
      {
        type: 'OPEN_CART_DRAWER',
        returnPath: getCurrentReturnPath(),
        createdAt: Date.now(),
      },
      () => openQuickBagDrawer(null),
    );
  }, []);

  const cancelPendingMegaClose = useCallback(() => {
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  }, []);

  const handleMegaEnter = useCallback(
    (key?: MegaCategoryKey) => {
      cancelPendingMegaClose();
      if (key) setActiveMegaKey(key);
    },
    [cancelPendingMegaClose],
  );

  const handleMegaLeave = useCallback(() => {
    cancelPendingMegaClose();
    hoverCloseTimerRef.current = window.setTimeout(() => {
      setActiveMegaKey(null);
    }, 130);
  }, [cancelPendingMegaClose]);

  const handleQuickSearchSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = quickQuery.trim();
    setActiveMegaKey(null);
    setMobileMenuOpen(false);
    router.push(
      trimmed ? `/bo-suu-tap?q=${encodeURIComponent(trimmed)}` : '/bo-suu-tap',
    );
  };

  const accountDisplay = user
    ? formatCompactAccountDisplay(user.fullName)
    : null;
  const wishlistCount = user ? wishlistIds.size : 0;

  const iconBtnClass =
    'inline-flex h-8 w-8 sm:h-9 sm:w-9 shrink-0 cursor-pointer items-center justify-center rounded-none text-[#000000] transition-colors hover:bg-[#F5F5F5] hover:text-[#E60000]';

  return (
    <>
      <TopbarPromoBanner />
      <header
        ref={shellRef}
        data-testid="yame-site-header"
        className={`sticky top-0 z-[90] w-full min-h-[64px] lg:h-[80px] transition-colors duration-200 ${
          scrolled
            ? 'border-b border-[#E0E0E0]/60 bg-white/75 text-[#000000] backdrop-blur-[10px]'
            : 'border-b border-[#F0F0F0] bg-[#FFFFFF] text-[#000000]'
        }`}
      >
        <div className="mx-auto flex h-full min-h-[64px] max-w-[1536px] items-center justify-between gap-3 px-4 lg:h-[80px] lg:px-5 xl:gap-4 xl:px-6 2xl:px-8">
          {/* Left: Mobile Menu Button + Geometric TryVibe Emblem & Wordmark */}
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              data-testid="header-mobile-menu-btn"
              onClick={() => {
                setActiveMegaKey(null);
                setMobileMenuOpen((prev) => !prev);
              }}
              aria-expanded={mobileMenuOpen}
              aria-controls="storefront-mobile-drawer"
              aria-label={
                mobileMenuOpen ? 'Đóng menu điều hướng' : 'Mở menu điều hướng'
              }
              className={`${iconBtnClass} min-[1025px]:hidden`}
            >
              {mobileMenuOpen ? (
                <svg
                  width="20"
                  height="20"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  aria-hidden="true"
                >
                  <path d="M18 6 6 18M6 6l12 12" />
                </svg>
              ) : (
                <svg
                  width="20"
                  height="20"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  aria-hidden="true"
                >
                  <path d="M3 6h18M3 12h18M3 18h18" />
                </svg>
              )}
            </button>

            <Link
              href="/"
              onClick={handleBrandClick}
              aria-label={`${brandName} ${brandSub}`}
              className="inline-flex shrink-0 items-center gap-2 rounded-none text-[#000000]"
            >
              <svg
                width="25"
                height="25"
                viewBox="0 0 28 28"
                fill="none"
                aria-hidden="true"
                className="shrink-0"
              >
                <rect
                  x="1"
                  y="1"
                  width="26"
                  height="26"
                  stroke="#000000"
                  strokeWidth="2"
                />
                <path
                  d="M6.5 8.5h15M11.5 8.5v11.5M14.5 11l3 9 3.5-9"
                  stroke="#000000"
                  strokeWidth="2"
                  strokeLinecap="square"
                />
              </svg>
              <span className="text-[18px] font-bold tracking-[-0.03em] whitespace-nowrap xl:text-[20px]">
                {brandName}
                <span className="text-[11px] font-semibold tracking-normal text-[#666666]">
                  .vn
                </span>
              </span>
              <span className="sr-only">{brandSub}</span>
            </Link>
          </div>

          {/* Center (>= 1025px): 100% Men's Categories + 3-Pillar Phụ Kiện + Phối Đồ & 3D + VIP + Cửa Hàng */}
          <nav
            aria-label="Điều hướng thời trang và phụ kiện nam"
            className="hidden min-w-0 flex-1 items-center gap-1.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden [&>:first-child]:ml-auto [&>:last-child]:mr-auto min-[1025px]:flex xl:gap-2 2xl:gap-2.5"
          >
            <Link
              href="/khuyen-mai"
              data-testid="header-promo-link"
              onMouseEnter={() => setActiveMegaKey(null)}
              className="inline-flex shrink-0 items-center rounded-none py-2 text-[10.5px] font-bold uppercase tracking-[0.015em] whitespace-nowrap text-[#E60000] transition-opacity hover:opacity-80 xl:text-[11px] 2xl:text-[11.5px]"
            >
              SALE
            </Link>

            {MEGA_CATEGORIES.map((cat) => {
              const isOpen = activeMegaKey === cat.key;
              return (
                <div
                  key={cat.key}
                  onMouseEnter={() => handleMegaEnter(cat.key)}
                  onMouseLeave={handleMegaLeave}
                  className="relative flex h-full shrink-0 items-center"
                >
                  <button
                    type="button"
                    data-testid={cat.testId}
                    aria-expanded={isOpen}
                    aria-haspopup="true"
                    aria-controls="yame-megamenu-panel"
                    onClick={(event) => {
                      lastMegaTriggerRef.current = event.currentTarget;
                      setActiveMegaKey((prev) =>
                        prev === cat.key ? null : cat.key,
                      );
                    }}
                    onMouseEnter={(event) => {
                      lastMegaTriggerRef.current = event.currentTarget;
                    }}
                    className={`group inline-flex cursor-pointer items-center gap-0.5 rounded-none py-2 text-[10.5px] font-semibold uppercase tracking-[0.015em] whitespace-nowrap transition-colors xl:text-[11px] 2xl:text-[11.5px] ${
                      isOpen
                        ? 'text-[#E60000]'
                        : 'text-[#000000] hover:text-[#E60000]'
                    }`}
                  >
                    <span>{cat.label}</span>
                    <ChevronSvg active={isOpen} />
                  </button>
                </div>
              );
            })}

            <Link
              href="/phoi-do"
              onMouseEnter={() => setActiveMegaKey(null)}
              aria-current={
                pathname === '/phoi-do' ||
                pathname.startsWith('/phoi-do/') ||
                pathname === '/thu-do-ai'
                  ? 'page'
                  : undefined
              }
              className={`inline-flex shrink-0 items-center rounded-none py-2 text-[10.5px] font-semibold uppercase tracking-[0.015em] whitespace-nowrap transition-colors xl:text-[11px] 2xl:text-[11.5px] ${
                pathname === '/phoi-do' || pathname.startsWith('/phoi-do/')
                  ? 'text-[#E60000]'
                  : 'text-[#000000] hover:text-[#E60000]'
              }`}
            >
              PHỐI ĐỒ &amp; 3D
            </Link>

            <Link
              href="/vip"
              data-testid="header-vip-link"
              onMouseEnter={() => setActiveMegaKey(null)}
              aria-current={pathname === '/vip' ? 'page' : undefined}
              className={`inline-flex shrink-0 items-center rounded-none py-2 text-[10.5px] font-bold uppercase tracking-[0.02em] whitespace-nowrap transition-colors xl:text-[11px] 2xl:text-[11.5px] ${
                pathname === '/vip'
                  ? 'text-[#E60000]'
                  : 'text-[#000000] hover:text-[#E60000]'
              }`}
            >
              VIP
            </Link>

            <Link
              href="/cua-hang"
              data-testid="header-stores-link"
              onMouseEnter={() => setActiveMegaKey(null)}
              aria-current={pathname === '/cua-hang' ? 'page' : undefined}
              className={`inline-flex shrink-0 items-center rounded-none py-2 text-[10.5px] font-semibold uppercase tracking-[0.015em] whitespace-nowrap transition-colors xl:text-[11px] 2xl:text-[11.5px] ${
                pathname === '/cua-hang'
                  ? 'text-[#E60000]'
                  : 'text-[#000000] hover:text-[#E60000]'
              }`}
            >
              CỬA HÀNG
            </Link>
          </nav>

          {/* Right Icons: Quick Search, Account, Wishlist, Cart Bag */}
          <div className="flex shrink-0 items-center gap-0.5">
            <form
              onSubmit={handleQuickSearchSubmit}
              className="mr-1 hidden h-[34px] w-[116px] shrink-0 items-center border-b border-[#202020]/25 focus-within:border-[#000000] 2xl:flex"
            >
              <input
                type="search"
                value={quickQuery}
                onChange={(e) => setQuickQuery(e.target.value)}
                placeholder="Tìm đồ nam..."
                aria-label="Tìm nhanh sản phẩm nam"
                className="min-w-0 flex-1 bg-transparent text-[12px] text-[#202020] placeholder-[#888888] outline-none"
              />
            </form>

            <button
              type="button"
              data-testid="header-search-btn"
              onClick={() => {
                setActiveMegaKey(null);
                setMobileMenuOpen(false);
                setSearchOpen(true);
              }}
              aria-label="Mở tìm kiếm (Phím / hoặc Ctrl+K)"
              title="Tìm kiếm"
              className={iconBtnClass}
            >
              <svg
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.75"
                aria-hidden="true"
              >
                <circle cx="11" cy="11" r="7" />
                <path d="m20 20-3.5-3.5" />
              </svg>
            </button>

            <Link
              href={user ? '/tai-khoan' : '/dang-nhap'}
              data-testid="header-account-link"
              title={user ? user.fullName : 'Tài khoản TryVibe'}
              aria-label={
                user ? `Tài khoản ${user.fullName}` : 'Đăng nhập tài khoản'
              }
              className={
                accountDisplay
                  ? 'inline-flex h-9 items-center gap-1.5 rounded-none px-1.5 text-[12px] font-medium text-[#000000] transition-colors hover:bg-[#F5F5F5]'
                  : iconBtnClass
              }
            >
              {accountDisplay ? (
                <>
                  <span
                    aria-hidden="true"
                    className="inline-flex h-6 w-6 items-center justify-center rounded-none bg-[#1C2024] text-[10px] font-bold text-[#FFFFFF]"
                  >
                    {accountDisplay.initials}
                  </span>
                  <span className="hidden max-w-[74px] truncate 2xl:inline">
                    {accountDisplay.shortName}
                  </span>
                </>
              ) : (
                <svg
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  aria-hidden="true"
                >
                  <circle cx="12" cy="8" r="4" />
                  <path d="M5 20c1.2-3.6 3.8-5.5 7-5.5s5.8 1.9 7 5.5" />
                </svg>
              )}
            </Link>

            <Link
              href={user ? '/tai-khoan' : '/dang-nhap'}
              data-testid="header-wishlist-link"
              aria-label={
                wishlistCount > 0
                  ? `Danh sách yêu thích (${wishlistCount} thiết kế)`
                  : 'Danh sách yêu thích'
              }
              title="Danh sách yêu thích"
              className={`relative ${iconBtnClass}`}
            >
              <svg
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.75"
                aria-hidden="true"
              >
                <path d="M19.5 12.572 12 20l-7.5-7.428A5 5 0 1 1 12 6.006a5 5 0 1 1 7.5 6.566Z" />
              </svg>
              {wishlistCount > 0 ? (
                <span className="absolute top-0.5 right-0.5 flex h-4 min-w-4 items-center justify-center rounded-none bg-[#1C2024] px-1 text-[10px] font-bold leading-none tabular-nums text-[#FFFFFF]">
                  {wishlistCount > 99 ? '99+' : wishlistCount}
                </span>
              ) : null}
            </Link>

            <button
              type="button"
              data-testid="header-cart-btn"
              onClick={handleOpenCart}
              aria-label={
                user && cartQty > 0
                  ? `Mở giỏ hàng (${cartQty} sản phẩm)`
                  : 'Mở giỏ hàng'
              }
              title="Giỏ hàng của bạn"
              className={`relative ${iconBtnClass}`}
            >
              <svg
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.75"
                aria-hidden="true"
              >
                <path d="M6 8h12l-1 12H7L6 8Z" />
                <path d="M9 8V6a3 3 0 0 1 6 0v2" />
              </svg>
              <span
                data-testid="header-cart-badge"
                data-cart-qty={user ? cartQty : 0}
                className={
                  user && cartQty > 0
                    ? 'absolute top-0.5 right-0.5 flex h-4 min-w-4 items-center justify-center rounded-none bg-[#E60000] px-1 text-[10px] font-bold leading-none tabular-nums text-[#FFFFFF]'
                    : 'sr-only'
                }
              >
                {user && cartQty > 0 ? (cartQty > 99 ? '99+' : cartQty) : '0'}
              </span>
            </button>
          </div>
        </div>

        {/* Desktop YaMe Mega-Menu (3-Pillar layout for PHỤ KIỆN; 3-Col ProductType + DesignLine + Lookbook for Apparel) */}
        {activeMega ? (
          <div
            id="yame-megamenu-panel"
            data-testid="header-megamenu-panel"
            data-active-category={activeMega.key}
            role="region"
            aria-label={`Danh mục ${activeMega.label}`}
            onMouseEnter={() => handleMegaEnter()}
            onMouseLeave={handleMegaLeave}
            className="hidden rounded-none border-b border-[#F0F0F0] bg-[#FFFFFF] px-10 py-10 text-[#202020] shadow-[0_10px_30px_rgba(0,0,0,0.05)] min-[1025px]:block"
          >
            <div className="mx-auto flex max-w-[1440px] items-start">
              {activeMega.accessoryPillars ? (
                <div className="grid w-full grid-cols-3 gap-8">
                  {activeMega.accessoryPillars.map((pillar) => (
                    <div
                      key={pillar.heading}
                      className="flex flex-col justify-between border-r border-[#F0F0F0] pr-8 last:border-r-0 last:pr-0"
                    >
                      <div>
                        <Link
                          href={pillar.promoHref}
                          onClick={() => setActiveMegaKey(null)}
                          className="group relative mb-5 block aspect-[16/10] w-full overflow-hidden rounded-none bg-[#F5F5F5]"
                        >
                          <img
                            src={normalizeMediaUrl(pillar.promoImage) ?? pillar.promoImage}
                            alt={pillar.promoTitle}
                            className="h-full w-full object-cover object-center transition-transform duration-500 group-hover:scale-105"
                          />
                          <div className="absolute inset-0 bg-gradient-to-t from-black/75 via-black/20 to-transparent" />
                          <div className="absolute inset-x-0 bottom-0 p-4 text-[#FFFFFF]">
                            <p className="text-[12px] font-bold uppercase tracking-[0.05em]">
                              {pillar.promoTitle}
                            </p>
                            <p className="mt-0.5 text-[11px] text-white/85">
                              {pillar.promoSubtitle}
                            </p>
                          </div>
                        </Link>

                        <p className="text-[12px] font-bold uppercase tracking-[0.06em] text-[#000000]">
                          {pillar.heading}
                        </p>
                        <ul className="mt-3.5 space-y-2.5">
                          {pillar.items.map((pt) => (
                            <li key={pt.label}>
                              <Link
                                href={pt.href}
                                onClick={() => setActiveMegaKey(null)}
                                className="block text-[14px] leading-snug text-[#202020] transition-colors hover:text-[#E60000]"
                              >
                                {pt.label}
                              </Link>
                            </li>
                          ))}
                        </ul>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <>
                  {/* Col 1: THEO KIỂU SẢN PHẨM */}
                  <div className="w-[260px] shrink-0 border-r border-[#F0F0F0] pr-8">
                    <p className="text-[12px] font-bold uppercase tracking-[0.06em] text-[#000000]">
                      THEO KIỂU SẢN PHẨM
                    </p>
                    <ul className="mt-4 space-y-3">
                      {activeMega.productTypes.map((pt) => (
                        <li key={pt.label}>
                          <Link
                            href={pt.href}
                            onClick={() => setActiveMegaKey(null)}
                            className="block text-[15px] leading-snug text-[#202020] transition-colors hover:text-[#E60000]"
                          >
                            {pt.label}
                          </Link>
                        </li>
                      ))}
                    </ul>
                  </div>

                  {/* Col 2: THEO DÒNG THIẾT KẾ NAM */}
                  <div className="flex-1 border-r border-[#F0F0F0] px-8">
                    <div className="flex items-center justify-between gap-3">
                      <p className="text-[12px] font-bold uppercase tracking-[0.06em] text-[#000000]">
                        THEO DÒNG THIẾT KẾ NAM
                      </p>
                      <Link
                        href="/thu-do-ai"
                        onClick={handleTryOnGateClick}
                        className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[#202020] underline underline-offset-4 hover:text-[#E60000]"
                      >
                        Phòng Thử Đồ 3D 60 FPS →
                      </Link>
                    </div>
                    <div className="mt-4 grid grid-cols-2 gap-x-8 gap-y-5">
                      {DESIGN_LINES.map((line) => (
                        <Link
                          key={line.title}
                          href={line.href}
                          data-testid={line.testId}
                          onClick={() => setActiveMegaKey(null)}
                          className="group block rounded-none"
                        >
                          <p className="text-[15px] font-medium text-[#202020] transition-colors group-hover:text-[#E60000]">
                            {line.title}
                          </p>
                          <p className="mt-0.5 text-[13px] leading-snug text-[#888888]">
                            {line.subtitle}
                          </p>
                        </Link>
                      ))}
                    </div>
                  </div>

                  {/* Right Col: 1:1 Square Male Promo Lookbook Card */}
                  <div className="w-[24%] shrink-0 pl-8">
                    <Link
                      href={activeMega.promoHref}
                      onClick={() => setActiveMegaKey(null)}
                      className="group relative block aspect-square w-full overflow-hidden rounded-none bg-[#F5F5F5]"
                    >
                      <img
                        src={normalizeMediaUrl(activeMega.promoImage) ?? activeMega.promoImage}
                        alt={activeMega.promoTitle}
                        className="h-full w-full object-cover object-top transition-transform duration-500 group-hover:scale-105"
                      />
                      <div className="absolute inset-0 bg-gradient-to-t from-black/75 via-black/20 to-transparent" />
                      <div className="absolute inset-x-0 bottom-0 p-5 text-[#FFFFFF]">
                        <p className="text-[13px] font-bold uppercase tracking-[0.05em]">
                          {activeMega.promoTitle}
                        </p>
                        <p className="mt-1 text-[12px] text-white/80">
                          {activeMega.promoSubtitle}
                        </p>
                        <span className="mt-2 inline-block text-[12px] font-medium underline underline-offset-4">
                          Xem bộ sưu tập
                        </span>
                      </div>
                    </Link>
                  </div>
                </>
              )}
            </div>
          </div>
        ) : null}
      </header>

      {/* Mobile (<= 1024px) Left Slide-Over Menu Drawer */}
      {mobileMenuOpen ? (
        <div
          className="fixed inset-0 z-[110] bg-black/50 min-[1025px]:hidden"
          onClick={(e) => {
            if (e.target === e.currentTarget) setMobileMenuOpen(false);
          }}
        >
          <aside
            id="storefront-mobile-drawer"
            data-testid="header-mobile-drawer"
            role="dialog"
            aria-modal="true"
            aria-label="Menu điều hướng di động TryVibe"
            data-lenis-prevent=""
            className="flex h-[100dvh] w-full max-w-[340px] flex-col overflow-y-auto rounded-none border-r border-[#EEEEEE] bg-[#FFFFFF] text-[#202020]"
          >
            <div className="flex items-center justify-between border-b border-[#EEEEEE] px-5 py-4">
              <span className="text-[18px] font-bold tracking-tight text-[#000000]">
                {brandName}
                <span className="text-[11px] font-semibold text-[#666666]">
                  .vn
                </span>
              </span>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                aria-label="Đóng menu di động"
                className="flex h-9 w-9 cursor-pointer items-center justify-center rounded-none border border-[#EEEEEE] bg-[#F5F5F5] text-lg text-[#202020]"
              >
                ×
              </button>
            </div>

            <div className="flex-1 p-5">
              <form
                onSubmit={handleQuickSearchSubmit}
                className="flex h-[42px] items-center border border-[#DDDDDD] bg-[#FCFCFC] px-3"
              >
                <input
                  type="search"
                  value={quickQuery}
                  onChange={(e) => setQuickQuery(e.target.value)}
                  placeholder="Tìm áo thun, jeans, giày, nước hoa..."
                  className="min-w-0 flex-1 bg-transparent text-[13px] text-[#202020] placeholder-[#888888] outline-none"
                />
                <button
                  type="submit"
                  aria-label="Tìm kiếm"
                  className="cursor-pointer pl-2 text-[12px] font-semibold uppercase text-[#000000]"
                >
                  Tìm
                </button>
              </form>

              <nav
                aria-label="Danh mục di động"
                className="mt-5 divide-y divide-[#EEEEEE]"
              >
                <Link
                  href="/khuyen-mai"
                  onClick={() => setMobileMenuOpen(false)}
                  className="flex items-center justify-between py-3 text-[12px] font-bold uppercase tracking-[0.04em] text-[#E60000]"
                >
                  <span>SALE · MỞ BÁN -20% &amp; OUTLET</span>
                  <span>→</span>
                </Link>

                {MEGA_CATEGORIES.map((cat) => {
                  const expanded = expandedMobileKey === cat.key;
                  return (
                    <div key={cat.key} className="py-2.5">
                      <button
                        type="button"
                        aria-expanded={expanded}
                        onClick={() =>
                          setExpandedMobileKey((prev) =>
                            prev === cat.key ? null : cat.key,
                          )
                        }
                        className="flex w-full cursor-pointer items-center justify-between py-1 text-left text-[12px] font-semibold uppercase tracking-[0.04em] text-[#000000]"
                      >
                        <span>{cat.label}</span>
                        <ChevronSvg active={expanded} />
                      </button>
                      {expanded ? (
                        <ul className="mt-2 space-y-2 border-l border-[#EEEEEE] pl-3">
                          {cat.productTypes.map((pt) => (
                            <li key={pt.label}>
                              <Link
                                href={pt.href}
                                onClick={() => setMobileMenuOpen(false)}
                                className="block py-0.5 text-[13px] text-[#666666] hover:text-[#000000]"
                              >
                                {pt.label}
                              </Link>
                            </li>
                          ))}
                        </ul>
                      ) : null}
                    </div>
                  );
                })}

                <Link
                  href="/phoi-do"
                  onClick={() => setMobileMenuOpen(false)}
                  className="flex items-center justify-between py-3 text-[12px] font-semibold uppercase tracking-[0.04em] text-[#000000]"
                >
                  <span>PHỐI ĐỒ &amp; XƯỞNG STUDIO NAM</span>
                  <span>→</span>
                </Link>

                <Link
                  href="/thu-do-ai"
                  onClick={handleTryOnGateClick}
                  className="flex items-center justify-between py-3 text-[12px] font-semibold uppercase tracking-[0.04em] text-[#000000]"
                >
                  <span>PHÒNG THỬ ĐỒ 3D 60 FPS</span>
                  <span>→</span>
                </Link>

                <Link
                  href="/vip"
                  onClick={() => setMobileMenuOpen(false)}
                  className="flex items-center justify-between py-3 text-[12px] font-bold uppercase tracking-[0.04em] text-[#000000]"
                >
                  <span>THẺ THÀNH VIÊN VIP (5–15%) &amp; VÍ ƯU ĐÃI</span>
                  <span>→</span>
                </Link>

                <Link
                  href="/cua-hang"
                  onClick={() => setMobileMenuOpen(false)}
                  className="flex items-center justify-between py-3 text-[12px] font-semibold uppercase tracking-[0.04em] text-[#000000]"
                >
                  <span>HỆ THỐNG CỬA HÀNG O2O</span>
                  <span>→</span>
                </Link>
              </nav>
            </div>

            <div className="border-t border-[#EEEEEE] bg-[#FCFCFC] px-5 py-4 text-[12px] text-[#666666]">
              <div className="flex items-center justify-between gap-3">
                <Link
                  href={user ? '/tai-khoan' : '/dang-nhap'}
                  onClick={() => setMobileMenuOpen(false)}
                  className="font-semibold text-[#000000]"
                >
                  {accountDisplay
                    ? `Tài khoản: ${accountDisplay.shortName}`
                    : 'Đăng nhập / Đăng ký'}
                </Link>
                <Link
                  href="/tra-cuu-don-hang"
                  onClick={() => setMobileMenuOpen(false)}
                  className="underline underline-offset-4 hover:text-[#000000]"
                >
                  Tra cứu đơn
                </Link>
              </div>
            </div>
          </aside>
        </div>
      ) : null}

      {/* Mobile (<= 1024px) Fixed Bottom Bar */}
      <nav
        aria-label="Thanh điều hướng nhanh di động"
        data-testid="mobile-bottom-nav"
        className="fixed inset-x-0 bottom-0 z-[88] grid h-[58px] grid-cols-5 border-t border-[#EEEEEE] bg-[#FFFFFF] pb-[var(--safe-bottom,0px)] text-[#202020] min-[1025px]:hidden"
      >
        <Link
          href="/"
          onClick={handleBrandClick}
          className={`flex flex-col items-center justify-center gap-0.5 text-[10px] font-medium ${
            pathname === '/' ? 'text-[#000000] font-semibold' : 'text-[#666666]'
          }`}
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
            <path d="M3 10.5 12 3l9 7.5V21h-6v-6H9v6H3V10.5Z" />
          </svg>
          <span>Trang chủ</span>
        </Link>

        <Link
          href="/khuyen-mai"
          className="flex flex-col items-center justify-center gap-0.5 text-[10px] font-semibold text-[#E60000]"
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
            <path d="M20.59 13.41 13.42 20.58a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82Z" />
            <circle cx="7" cy="7" r="1.2" fill="currentColor" />
          </svg>
          <span>Sale</span>
        </Link>

        <Link
          href="/vip"
          className={`flex flex-col items-center justify-center gap-0.5 text-[10px] font-medium ${
            pathname === '/vip'
              ? 'text-[#000000] font-semibold'
              : 'text-[#666666]'
          }`}
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
            <path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9L12 3Z" />
          </svg>
          <span>VIP</span>
        </Link>

        <button
          type="button"
          onClick={handleOpenCart}
          className="relative flex cursor-pointer flex-col items-center justify-center gap-0.5 text-[10px] font-medium text-[#666666] hover:text-[#000000]"
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
            <path d="M6 8h12l-1 12H7L6 8Z" />
            <path d="M9 8V6a3 3 0 0 1 6 0v2" />
          </svg>
          <span>Giỏ</span>
          {user && cartQty > 0 ? (
            <span className="absolute top-1 right-3 flex h-4 min-w-4 items-center justify-center rounded-none bg-[#E60000] px-1 text-[9px] font-bold leading-none tabular-nums text-[#FFFFFF]">
              {cartQty > 99 ? '99+' : cartQty}
            </span>
          ) : null}
        </button>

        <Link
          href="/phoi-do"
          className={`flex flex-col items-center justify-center gap-0.5 text-[10px] font-medium ${
            pathname === '/phoi-do' || pathname.startsWith('/phoi-do/')
              ? 'text-[#000000] font-semibold'
              : 'text-[#666666]'
          }`}
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
            <path d="M12 6a2 2 0 1 1 2-2c0 1.1-.9 1.6-2 2.4V8" />
            <path d="M3 18 12 9l9 9H3Z" />
          </svg>
          <span>Phối 3D</span>
        </Link>
      </nav>

      <SearchOverlay
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
      />
    </>
  );
}
