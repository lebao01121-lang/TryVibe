'use client';

import dynamic from 'next/dynamic';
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
import {
  SizeCode,
  type CartDto,
  type StorefrontBrandLineDetailDto,
  type StorefrontBrandLineProductDto,
} from '@atelier/contracts';
import { showAtelierToast } from '@/components/AtelierToastProvider';
import { FlashSaleCountdown } from '@/components/FlashSaleCountdown';
import { PaginationBar } from '@/components/PaginationBar';
import { WishlistButton } from '@/components/WishlistButton';
import { usePagination } from '@/hooks/usePagination';
import { apiFetch, getStoredSession } from '@/lib/api-client';
import { requireStorefrontAuthForService } from '@/lib/auth-gate';
import {
  FORMAT_VND,
  buildFlashSaleLookup,
  findFlashSaleForProduct,
  getPrimaryVariantImage,
  type ActiveFlashSaleEventView,
} from '@/lib/catalog-data';
import {
  emitCartUpdated,
  openProductLineTryOn,
  openQuickBagDrawer,
  requestCartCountRefresh,
} from '@/lib/storefront-actions';
import {
  buildInitialGarmentRef,
  buildLineRackItems,
  buildTryOnLineContext,
  deriveLineColorSwatches,
  filterAndSortBrandLineProducts,
  formatBrandTypeLabelVi,
  isBrandLineProductInStock,
  type BrandLineSortOption,
} from './brand-line-utils';

const ClothingRack3D = dynamic(
  () =>
    import('@/features/rack-3d/ClothingRack3D').then((m) => m.ClothingRack3D),
  {
    ssr: false,
    loading: () => (
      <div className="flex min-h-[600px] items-center justify-center rounded-[28px] border border-[#B08A4A]/30 bg-[#1C1410] p-10 text-center text-[#EBCF8F]">
        <div>
          <p className="text-[11px] uppercase tracking-[0.22em] text-[#EBCF8F]/75">
            Sào đồ 3D Showroom
          </p>
          <p className="font-editorial mt-2 text-2xl font-light">
            Đang chuẩn bị thanh treo đồng và ánh sáng Studio...
          </p>
        </div>
      </div>
    ),
  },
);

const BODY_PROFILE_STORAGE_KEY = 'atelier_body_profile_v1';

const SIZE_FILTER_OPTIONS = [
  SizeCode.XS,
  SizeCode.S,
  SizeCode.M,
  SizeCode.L,
  SizeCode.XL,
  SizeCode.XXL,
] as const;

const SORT_OPTIONS: ReadonlyArray<{
  value: BrandLineSortOption;
  label: string;
}> = [
  { value: 'default', label: 'Mặc định: Sẵn kho ưu tiên' },
  { value: 'price_asc', label: 'Giá tăng dần' },
  { value: 'price_desc', label: 'Giá giảm dần' },
  { value: 'newest', label: 'Mới nhất' },
];

function readStoredRecommendedSize(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(BODY_PROFILE_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as { recommendedSize?: unknown } | null;
      if (
        parsed &&
        typeof parsed.recommendedSize === 'string' &&
        parsed.recommendedSize.trim()
      ) {
        return parsed.recommendedSize.trim().toUpperCase();
      }
    }
    const sessionSize = window.sessionStorage.getItem(
      'atelier_last_recommended_size',
    );
    return sessionSize?.trim() ? sessionSize.trim().toUpperCase() : null;
  } catch {
    return null;
  }
}

export interface BrandProductLineClientProps {
  detail: StorefrontBrandLineDetailDto;
  initialFlashSales?: ActiveFlashSaleEventView[];
}

export function BrandProductLineClient({
  detail,
  initialFlashSales = [],
}: BrandProductLineClientProps) {
  const router = useRouter();
  const { brand, line, copyrightVerified, copyrightBadgeLabelVi, stats } =
    detail;

  const gridTopRef = useRef<HTMLDivElement | null>(null);

  const [viewMode, setViewMode] = useState<'grid' | 'rack3d'>('grid');
  const [selectedSize, setSelectedSize] = useState<string>('');
  const [mySizeHint, setMySizeHint] = useState<string | null>(null);
  const [mySizeActive, setMySizeActive] = useState(false);
  const [colorFamily, setColorFamily] = useState<string>('');
  const [minPriceInput, setMinPriceInput] = useState<string>('');
  const [maxPriceInput, setMaxPriceInput] = useState<string>('');
  const [tryOnOnly, setTryOnOnly] = useState(false);
  const [sortBy, setSortBy] = useState<BrandLineSortOption>('default');
  const [buyingProductId, setBuyingProductId] = useState<string | null>(null);

  // Back-in-Stock alert modal state for out-of-stock designs
  const [bisProduct, setBisProduct] =
    useState<StorefrontBrandLineProductDto | null>(null);
  const [bisSkuId, setBisSkuId] = useState<string>('');
  const [bisEmail, setBisEmail] = useState<string>('');
  const [bisPhone, setBisPhone] = useState<string>('');
  const [bisSubmitting, setBisSubmitting] = useState(false);
  const [bisFeedback, setBisFeedback] = useState<{
    kind: 'success' | 'error';
    text: string;
  } | null>(null);

  useEffect(() => {
    setMySizeHint(readStoredRecommendedSize());
    const session = getStoredSession();
    if (session?.user?.email) {
      setBisEmail(session.user.email);
    }
  }, []);

  const flashLookup = useMemo(
    () => buildFlashSaleLookup(initialFlashSales),
    [initialFlashSales],
  );

  // Strictly line-scoped 3D rack items (ZERO out-of-line designs)
  const lineRackItems = useMemo(() => buildLineRackItems(detail), [detail]);
  const canShow3dRack = Boolean(line.enable3dRack && lineRackItems.length > 0);

  // Full-line Try-On context
  const lineContext = useMemo(() => buildTryOnLineContext(detail), [detail]);
  const firstTryOnProduct = useMemo(
    () =>
      detail.tryonProducts.find((p) => p.isTryonEnabled) ??
      detail.products.find((p) => p.isTryonEnabled && isBrandLineProductInStock(p)) ??
      detail.products.find((p) => p.isTryonEnabled) ??
      detail.products[0] ??
      null,
    [detail.products, detail.tryonProducts],
  );

  const colorSwatches = useMemo(
    () => deriveLineColorSwatches(detail.products),
    [detail.products],
  );

  const activeSizeFilter = mySizeActive && mySizeHint ? mySizeHint : selectedSize;

  const filteredProducts = useMemo(() => {
    const parsedMin = minPriceInput.trim() ? Number(minPriceInput) : null;
    const parsedMax = maxPriceInput.trim() ? Number(maxPriceInput) : null;
    return filterAndSortBrandLineProducts(detail.products, {
      size: activeSizeFilter,
      colorFamily,
      minPriceVnd:
        parsedMin !== null && Number.isFinite(parsedMin) ? parsedMin : null,
      maxPriceVnd:
        parsedMax !== null && Number.isFinite(parsedMax) ? parsedMax : null,
      tryOnOnly,
      sort: sortBy,
    });
  }, [
    activeSizeFilter,
    colorFamily,
    detail.products,
    maxPriceInput,
    minPriceInput,
    sortBy,
    tryOnOnly,
  ]);

  const pagination = usePagination(filteredProducts, {
    initialPageSize: 12,
    resetDeps: [
      activeSizeFilter,
      colorFamily,
      minPriceInput,
      maxPriceInput,
      tryOnOnly,
      sortBy,
    ],
  });

  const hasActiveFilters = Boolean(
    activeSizeFilter ||
      colorFamily ||
      minPriceInput.trim() ||
      maxPriceInput.trim() ||
      tryOnOnly ||
      sortBy !== 'default',
  );

  const handleResetFilters = useCallback(() => {
    setSelectedSize('');
    setMySizeActive(false);
    setColorFamily('');
    setMinPriceInput('');
    setMaxPriceInput('');
    setTryOnOnly(false);
    setSortBy('default');
  }, []);

  const handleToggleMySize = useCallback(() => {
    if (mySizeActive) {
      setMySizeActive(false);
      return;
    }
    const stored = readStoredRecommendedSize();
    if (stored) {
      setMySizeHint(stored);
      setSelectedSize('');
      setMySizeActive(true);
      showAtelierToast(
        `Đang lọc thiết kế còn hàng theo Size của bạn (${stored}).`,
        'gold',
      );
      return;
    }
    showAtelierToast(
      'Bạn chưa lưu hồ sơ Size cá nhân — hãy chọn nhanh kích cỡ XS–XL bên cạnh.',
      'gold',
    );
  }, [mySizeActive]);

  const handleTryOnFullLine = useCallback(() => {
    openProductLineTryOn({
      lineContext,
      initialGarment: buildInitialGarmentRef(firstTryOnProduct),
      mode: 'MODAL',
    });
  }, [firstTryOnProduct, lineContext]);

  const handleTryOnProduct = useCallback(
    (product: StorefrontBrandLineProductDto) => {
      openProductLineTryOn({
        lineContext,
        initialGarment: buildInitialGarmentRef(product),
        mode: 'MODAL',
      });
    },
    [lineContext],
  );

  const handleBuyNow = useCallback(
    async (product: StorefrontBrandLineProductDto) => {
      let selectedVariantIndex = -1;
      let selectedVariant: (typeof product.variants)[number] | undefined;
      let selectedSku: (typeof product.variants)[number]['skus'][number] | undefined;

      for (let vIdx = 0; vIdx < product.variants.length; vIdx += 1) {
        const candidateVariant = product.variants[vIdx]!;
        const candidateSku = candidateVariant.skus.find((sku) => {
          const qty = (sku as { availableQty?: unknown }).availableQty;
          if (typeof qty === 'number') {
            return qty > 0;
          }
          return Boolean(sku.inStock);
        });
        if (candidateSku) {
          selectedVariantIndex = vIdx;
          selectedVariant = candidateVariant;
          selectedSku = candidateSku;
          break;
        }
      }

      if (
        !selectedVariant ||
        !selectedSku ||
        !isBrandLineProductInStock(product)
      ) {
        showAtelierToast(
          'Thiết kế tạm hết hàng. Vui lòng đăng ký nhận thông báo khi về hàng.',
          'warning',
        );
        return;
      }

      const { lookbookUrl } = getPrimaryVariantImage(
        product,
        Math.max(0, selectedVariantIndex),
      );
      if (!getStoredSession()?.accessToken) {
        requireStorefrontAuthForService({
          type: 'BUY_NOW',
          productId: product.id,
          variantId: selectedVariant.id,
          skuId: selectedSku.id,
          sizeCode: selectedSku.sizeCode,
          colorName: selectedVariant.colorName,
          quantity: 1,
          unitPriceVnd: selectedSku.salePriceVnd ?? product.minPriceVnd,
          productTitle: product.name,
          thumbnailUrl: lookbookUrl || undefined,
          returnPath: '/thanh-toan',
          createdAt: Date.now(),
        });
        return;
      }

      setBuyingProductId(product.id);
      const res = await apiFetch<CartDto>('/bff/v1/storefront/cart/items', {
        method: 'POST',
        body: JSON.stringify({
          skuId: selectedSku.id,
          productId: product.id,
          variantId: selectedVariant.id,
          qty: 1,
          fromAiTryon: false,
        }),
      });
      setBuyingProductId(null);

      if (res.ok && res.data) {
        emitCartUpdated(res.data);
        requestCartCountRefresh();
        router.push('/thanh-toan');
      } else {
        showAtelierToast(
          res.error?.message || 'Chưa thể chuyển đến thanh toán lúc này.',
          'error',
        );
      }
    },
    [router],
  );

  const handleOpenBackInStock = useCallback(
    (product: StorefrontBrandLineProductDto) => {
      const firstVariant = product.variants[0];
      const targetSku =
        firstVariant?.skus.find((s) => !s.inStock) ?? firstVariant?.skus[0];
      setBisProduct(product);
      setBisSkuId(targetSku?.id ?? '');
      setBisFeedback(null);
    },
    [],
  );

  const handleSubmitBackInStock = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!bisProduct) return;
    const allSkus = bisProduct.variants.flatMap((v) =>
      v.skus.map((s) => ({ sku: s, colorName: v.colorName })),
    );
    const chosen =
      allSkus.find((entry) => entry.sku.id === bisSkuId) ?? allSkus[0];

    if (!chosen || !bisEmail.trim().includes('@')) {
      setBisFeedback({
        kind: 'error',
        text: 'Vui lòng nhập địa chỉ email hợp lệ để nhận thông báo khi hàng về lại.',
      });
      return;
    }

    setBisSubmitting(true);
    setBisFeedback(null);
    const res = await apiFetch<{ subscribed?: boolean; message?: string }>(
      '/bff/v1/storefront/alerts/back-in-stock',
      {
        method: 'POST',
        skipAuthRefresh: true,
        body: JSON.stringify({
          productId: bisProduct.id,
          skuId: chosen.sku.id,
          skuCode: chosen.sku.skuCode,
          sizeCode: chosen.sku.sizeCode,
          email: bisEmail.trim().toLowerCase(),
          ...(bisPhone.trim() ? { phone: bisPhone.trim() } : {}),
        }),
      },
    );
    setBisSubmitting(false);

    if (res.ok) {
      const msg =
        res.data?.message ||
        `Đã đăng ký báo khi về hàng cho "${bisProduct.name}" (${chosen.colorName} · Size ${chosen.sku.sizeCode}).`;
      setBisFeedback({ kind: 'success', text: msg });
      showAtelierToast(msg, 'success');
    } else {
      setBisFeedback({
        kind: 'error',
        text:
          res.error?.message ||
          'Chưa thể đăng ký thông báo lúc này. Vui lòng thử lại sau.',
      });
    }
  };

  const heroPreviewUrl =
    line.heroBannerUrl ||
    brand.coverImageUrl ||
    (detail.products[0]
      ? getPrimaryVariantImage(detail.products[0], 0).lookbookUrl
      : null);

  const brandInitials = brand.name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() ?? '')
    .join('');

  return (
    <div className="mx-auto max-w-7xl px-6 py-10 lg:px-10">
      {/* Breadcrumb */}
      <nav
        aria-label="Đường dẫn dòng sản phẩm"
        className="flex flex-wrap items-center gap-2 text-xs text-[#7A6A5B]"
      >
        <Link href="/" className="transition-colors hover:text-[#1C1410]">
          Trang chủ
        </Link>
        <span aria-hidden="true">/</span>
        <Link
          href="/bo-suu-tap"
          className="transition-colors hover:text-[#1C1410]"
        >
          Bộ sưu tập
        </Link>
        <span aria-hidden="true">/</span>
        <Link
          href={`/thuong-hieu/${encodeURIComponent(brand.slug)}`}
          className="transition-colors hover:text-[#1C1410]"
        >
          {brand.name}
        </Link>
        <span aria-hidden="true">/</span>
        <span className="font-medium text-[#1C1410]">{line.nameVi}</span>
      </nav>

      {/* Editorial Product Line Header */}
      <section
        data-testid="brand-line-editorial-header"
        className="mt-6 overflow-hidden rounded-[32px] border border-[#B08A4A]/32 bg-gradient-to-br from-[#FFFDF9] via-[#FBF7EF] to-[#F4EBDA]/80 p-7 shadow-[0_26px_64px_-34px_rgba(28,20,16,0.3)] lg:p-10"
      >
        <div className="grid items-center gap-8 lg:grid-cols-[minmax(0,1.28fr)_minmax(280px,0.72fr)]">
          <div>
            {/* Brand Identity + Authenticity Badges */}
            <div className="flex flex-wrap items-center gap-2.5">
              <Link
                href={`/thuong-hieu/${encodeURIComponent(brand.slug)}`}
                className="inline-flex items-center gap-2 rounded-full border border-[#B08A4A]/40 bg-white/90 px-3 py-1 text-xs font-medium text-[#1C1410] transition-colors hover:border-[#8A672C]"
              >
                {brand.logoUrl ? (
                  <img
                    src={brand.logoUrl}
                    alt={brand.name}
                    className="h-4 w-4 rounded-full object-contain"
                  />
                ) : (
                  <span className="inline-flex h-4 w-4 items-center justify-center rounded-full bg-[#1C1410] text-[8px] font-semibold text-[#EBCF8F]">
                    {brandInitials || 'TV'}
                  </span>
                )}
                <span>{brand.name}</span>
              </Link>

              <span className="rounded-full border border-[#B08A4A]/30 bg-[#F4EBDA]/80 px-3 py-1 text-[10px] font-medium uppercase tracking-[0.16em] text-[#8A672C]">
                {formatBrandTypeLabelVi(brand.brandType)}
              </span>

              {copyrightVerified ? (
                <span
                  data-testid="brand-line-copyright-badge"
                  className="inline-flex items-center gap-1.5 rounded-full border border-[#8A672C]/45 bg-[#1C1410] px-3.5 py-1 text-[10.5px] font-medium text-[#EBCF8F]"
                >
                  <span aria-hidden="true">✓</span>
                  <span>
                    {copyrightBadgeLabelVi ||
                      'Xác thực chính hãng · Bản quyền hợp lệ'}
                  </span>
                </span>
              ) : null}
            </div>

            {/* Line Title & Tagline */}
            <h1 className="font-editorial mt-4 text-4xl font-light leading-[1.12] text-[#1C1410] sm:text-5xl">
              {line.nameVi}
            </h1>

            {line.taglineVi ? (
              <p className="mt-2.5 text-base font-light text-[#5C4B41]">
                {line.taglineVi}
              </p>
            ) : null}

            {/* Signature Material Badge */}
            {line.signatureMaterial ? (
              <div className="mt-4 inline-flex items-center gap-2 rounded-2xl border border-[#B08A4A]/35 bg-white/85 px-4 py-2 text-xs text-[#2B2019]">
                <span className="text-[10px] font-semibold uppercase tracking-[0.18em] text-[#8A672C]">
                  Chất liệu chủ đạo
                </span>
                <span className="h-3 w-px bg-[#B08A4A]/35" aria-hidden="true" />
                <span className="font-medium text-[#1C1410]">
                  {line.signatureMaterial}
                </span>
              </div>
            ) : null}

            {/* Craftsmanship Story */}
            {line.storyVi ? (
              <p className="mt-4 max-w-2xl text-sm leading-relaxed text-[#5C4B41]">
                {line.storyVi}
              </p>
            ) : null}

            {/* Live Stats */}
            <div className="mt-6 flex flex-wrap items-center gap-3">
              <div className="rounded-2xl border border-[#B08A4A]/25 bg-white/85 px-4 py-2">
                <p className="text-[10px] uppercase tracking-[0.15em] text-[#8A672C]">
                  Thiết kế trong dòng
                </p>
                <p className="font-mono text-lg font-semibold tabular-nums text-[#1C1410]">
                  {stats.totalPublished}
                </p>
              </div>
              <div className="rounded-2xl border border-[#B08A4A]/25 bg-white/85 px-4 py-2">
                <p className="text-[10px] uppercase tracking-[0.15em] text-[#8A672C]">
                  Sẵn kho ngay
                </p>
                <p className="font-mono text-lg font-semibold tabular-nums text-[#1C1410]">
                  {stats.inStockCount}
                </p>
              </div>
              <div className="rounded-2xl border border-[#B08A4A]/25 bg-white/85 px-4 py-2">
                <p className="text-[10px] uppercase tracking-[0.15em] text-[#8A672C]">
                  Hỗ trợ Thử đồ AI
                </p>
                <p className="font-mono text-lg font-semibold tabular-nums text-[#1C1410]">
                  {stats.tryonEnabledCount}
                </p>
              </div>
            </div>

            {/* Primary CTAs */}
            <div className="mt-6 flex flex-wrap items-center gap-3">
              <button
                type="button"
                data-testid="brand-line-tryon-all-btn"
                onClick={handleTryOnFullLine}
                className="inline-flex cursor-pointer items-center gap-2 rounded-full border border-[#D6B485]/45 bg-[#1C1410] px-6 py-3 text-xs font-medium uppercase tracking-[0.18em] text-[#EBCF8F] shadow-[0_14px_30px_-14px_rgba(28,20,16,0.65)] transition-all hover:bg-[#2B2019] hover:shadow-[0_18px_36px_-14px_rgba(176,138,74,0.45)]"
              >
                <span aria-hidden="true">✦</span>
                <span>Mặc thử trọn dòng bằng AI</span>
              </button>

              <Link
                href={`/bo-suu-tap?thuong-hieu=${encodeURIComponent(brand.slug)}&dong=${encodeURIComponent(line.slug)}`}
                className="inline-flex items-center gap-2 rounded-full border border-[#B08A4A]/45 bg-white/85 px-5 py-3 text-xs font-medium text-[#1C1410] transition-colors hover:border-[#8A672C] hover:bg-[#F4EBDA]"
              >
                Xem trong Bộ sưu tập →
              </Link>
            </div>
          </div>

          {/* Editorial Visual Preview */}
          <div className="relative overflow-hidden rounded-[26px] border border-[#B08A4A]/32 bg-[#F4EBDA]">
            {heroPreviewUrl ? (
              <img
                src={heroPreviewUrl}
                alt={`${line.nameVi} — ${brand.name}`}
                className="aspect-[4/5] w-full object-cover"
              />
            ) : (
              <div className="flex aspect-[4/5] flex-col items-center justify-center bg-gradient-to-b from-[#2B2019] to-[#1C1410] p-8 text-center text-[#EBCF8F]">
                <p className="text-[11px] uppercase tracking-[0.22em] text-[#EBCF8F]/75">
                  {brand.name}
                </p>
                <p className="font-editorial mt-3 text-3xl font-light">
                  {line.nameVi}
                </p>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Mode Switcher: 2D Editorial Grid <-> Sào Đồ 3D Showroom */}
      <div
        ref={gridTopRef}
        className="mt-10 flex flex-wrap items-center justify-between gap-4 border-b border-[#B08A4A]/25 pb-5"
      >
        <div>
          <p className="atelier-eyebrow text-[#8A672C]">
            Trưng bày thiết kế độc quyền · {brand.name}
          </p>
          <h2 className="font-editorial mt-1 text-3xl font-light text-[#1C1410]">
            {viewMode === 'rack3d'
              ? `Sào đồ 3D Showroom · ${line.nameVi}`
              : `Danh mục thiết kế ${line.nameVi}`}
          </h2>
        </div>

        {canShow3dRack ? (
          <div
            role="tablist"
            aria-label="Chế độ xem dòng sản phẩm"
            data-testid="brand-line-view-toggle"
            className="inline-flex items-center rounded-full border border-[#B08A4A]/35 bg-[#F4EBDA]/80 p-1"
          >
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'grid'}
              data-testid="brand-line-mode-grid"
              onClick={() => setViewMode('grid')}
              className={`cursor-pointer rounded-full px-4 py-1.5 text-xs font-medium transition-colors ${
                viewMode === 'grid'
                  ? 'bg-[#1C1410] text-[#EBCF8F] shadow-xs'
                  : 'text-[#5C4B41] hover:text-[#1C1410]'
              }`}
            >
              Lưới thiết kế 2D ({filteredProducts.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'rack3d'}
              data-testid="brand-line-mode-rack3d"
              onClick={() => setViewMode('rack3d')}
              className={`cursor-pointer rounded-full px-4 py-1.5 text-xs font-medium transition-colors ${
                viewMode === 'rack3d'
                  ? 'bg-[#1C1410] text-[#EBCF8F] shadow-xs'
                  : 'text-[#5C4B41] hover:text-[#1C1410]'
              }`}
            >
              Sào đồ 3D Showroom ({lineRackItems.length})
            </button>
          </div>
        ) : null}
      </div>

      {/* 3D Showroom Rack Mode (Strictly Scoped to This Product Line) */}
      {viewMode === 'rack3d' && canShow3dRack ? (
        <section
          data-testid="brand-line-rack3d-panel"
          className="mt-6 overflow-hidden rounded-[28px] border border-[#B08A4A]/35 bg-[#1C1410]"
        >
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#B08A4A]/25 px-6 py-4 text-[#FBF7EF]">
            <div className="flex flex-wrap items-center gap-2.5 text-xs">
              <span className="rounded-full border border-[#EBCF8F]/45 bg-[#EBCF8F]/12 px-3 py-0.5 text-[10px] font-medium uppercase tracking-[0.16em] text-[#EBCF8F]">
                Độc quyền dòng sản phẩm
              </span>
              <span className="text-[#FBF7EF]/80">
                Chỉ treo đúng{' '}
                <strong className="font-mono text-[#EBCF8F]">
                  {lineRackItems.length}
                </strong>{' '}
                thiết kế thuộc dòng <strong>{line.nameVi}</strong>
              </span>
            </div>
            <button
              type="button"
              onClick={handleTryOnFullLine}
              className="cursor-pointer rounded-full border border-[#EBCF8F]/60 bg-[#EBCF8F] px-4 py-1.5 text-[11px] font-medium uppercase tracking-[0.14em] text-[#1C1410] transition-opacity hover:opacity-90"
            >
              ✦ Mặc thử trọn dòng bằng AI
            </button>
          </div>
          <ClothingRack3D items={lineRackItems} />
        </section>
      ) : (
        <>
          {/* Smart Filter & Sort Bar */}
          <section
            data-testid="brand-line-filter-bar"
            className="mt-6 rounded-3xl border border-[#B08A4A]/25 bg-[#F4EBDA]/55 p-5"
          >
            <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-4">
              <input
                type="number"
                min={0}
                step={100000}
                value={minPriceInput}
                onChange={(e) => setMinPriceInput(e.target.value)}
                placeholder="Giá tối thiểu (VND)"
                aria-label="Giá tối thiểu"
                className="rounded-full border border-[#B08A4A]/35 bg-white px-4 py-2 font-mono text-xs text-[#1C1410] outline-none focus:border-[#8A672C]"
              />
              <input
                type="number"
                min={0}
                step={100000}
                value={maxPriceInput}
                onChange={(e) => setMaxPriceInput(e.target.value)}
                placeholder="Giá tối đa (VND)"
                aria-label="Giá tối đa"
                className="rounded-full border border-[#B08A4A]/35 bg-white px-4 py-2 font-mono text-xs text-[#1C1410] outline-none focus:border-[#8A672C]"
              />
              <select
                aria-label="Sắp xếp thiết kế trong dòng"
                data-testid="brand-line-sort-select"
                value={sortBy}
                onChange={(e) =>
                  setSortBy(e.target.value as BrandLineSortOption)
                }
                className="rounded-full border border-[#B08A4A]/35 bg-white px-4 py-2 text-xs text-[#1C1410] outline-none focus:border-[#8A672C]"
              >
                {SORT_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>

              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  aria-pressed={tryOnOnly}
                  onClick={() => setTryOnOnly((prev) => !prev)}
                  className={`flex-1 cursor-pointer rounded-full px-3.5 py-2 text-xs font-medium transition-colors ${
                    tryOnOnly
                      ? 'bg-[#1C1410] text-[#EBCF8F]'
                      : 'border border-[#B08A4A]/40 bg-white text-[#1C1410] hover:border-[#8A672C]'
                  }`}
                >
                  ✦ Hỗ trợ Thử đồ AI
                </button>
                {hasActiveFilters ? (
                  <button
                    type="button"
                    onClick={handleResetFilters}
                    className="cursor-pointer rounded-full border border-[#B08A4A]/35 bg-[#FBF7EF] px-3.5 py-2 text-xs text-[#8A672C] hover:border-[#8A672C] hover:text-[#1C1410]"
                  >
                    Đặt lại
                  </button>
                ) : null}
              </div>
            </div>

            {/* Size & My Size Filter Row */}
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-[#B08A4A]/18 pt-4">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[11px] uppercase tracking-[0.16em] text-[#8A672C]">
                  Kích cỡ còn hàng:
                </span>
                <button
                  type="button"
                  aria-pressed={!activeSizeFilter}
                  onClick={() => {
                    setSelectedSize('');
                    setMySizeActive(false);
                  }}
                  className={`cursor-pointer rounded-full px-3 py-1 text-xs transition-colors ${
                    !activeSizeFilter
                      ? 'bg-[#1C1410] text-[#EBCF8F]'
                      : 'border border-[#B08A4A]/35 bg-white text-[#2B2019] hover:border-[#8A672C]'
                  }`}
                >
                  Tất cả
                </button>
                {SIZE_FILTER_OPTIONS.map((code) => {
                  const selected = activeSizeFilter === code;
                  return (
                    <button
                      key={code}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => {
                        setMySizeActive(false);
                        setSelectedSize((prev) => (prev === code ? '' : code));
                      }}
                      className={`cursor-pointer rounded-full px-3 py-1 text-xs transition-colors ${
                        selected
                          ? 'bg-[#1C1410] text-[#EBCF8F]'
                          : 'border border-[#B08A4A]/35 bg-white text-[#2B2019] hover:border-[#8A672C]'
                      }`}
                    >
                      {code}
                    </button>
                  );
                })}
              </div>

              <button
                type="button"
                data-testid="brand-line-mysize-btn"
                aria-pressed={mySizeActive}
                onClick={handleToggleMySize}
                className={`cursor-pointer rounded-full px-4 py-1.5 text-xs font-medium transition-colors ${
                  mySizeActive
                    ? 'bg-[#8A672C] text-[#FBF7EF]'
                    : 'border border-[#8A672C] bg-[#FBF7EF] text-[#8A672C] hover:bg-[#1C1410] hover:text-[#EBCF8F]'
                }`}
              >
                ✓ Size của tôi{mySizeHint ? ` (${mySizeHint})` : ''}
              </button>
            </div>

            {/* Color Family Swatches */}
            {colorSwatches.length > 0 ? (
              <div className="mt-3.5 flex flex-wrap items-center gap-2 border-t border-[#B08A4A]/18 pt-3.5">
                <span className="text-[11px] uppercase tracking-[0.16em] text-[#8A672C]">
                  Màu sắc:
                </span>
                <button
                  type="button"
                  aria-pressed={!colorFamily}
                  onClick={() => setColorFamily('')}
                  className={`cursor-pointer rounded-full px-3 py-1 text-xs transition-colors ${
                    !colorFamily
                      ? 'bg-[#1C1410] text-[#EBCF8F]'
                      : 'border border-[#B08A4A]/35 bg-white text-[#2B2019] hover:border-[#8A672C]'
                  }`}
                >
                  Tất cả màu
                </button>
                {colorSwatches.map((swatch) => {
                  const selected = colorFamily === swatch.slug;
                  return (
                    <button
                      key={swatch.slug}
                      type="button"
                      aria-pressed={selected}
                      onClick={() =>
                        setColorFamily((prev) =>
                          prev === swatch.slug ? '' : swatch.slug,
                        )
                      }
                      className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1 text-xs transition-all ${
                        selected
                          ? 'border-[#1C1410] bg-[#1C1410] text-[#EBCF8F]'
                          : 'border-[#B08A4A]/35 bg-white text-[#2B2019] hover:border-[#8A672C]'
                      }`}
                    >
                      <span
                        className="h-3.5 w-3.5 shrink-0 rounded-full border border-black/20"
                        style={{ backgroundColor: swatch.hex }}
                        aria-hidden="true"
                      />
                      <span>{swatch.label}</span>
                      <span className="font-mono text-[10px] opacity-70">
                        ({swatch.count})
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : null}
          </section>

          {/* 4-Column Editorial Product Grid */}
          {filteredProducts.length === 0 ? (
            <div className="mt-10 rounded-3xl border border-[#B08A4A]/25 bg-[#F4EBDA]/50 p-10 text-center">
              <p className="font-editorial text-3xl text-[#1C1410]">
                Không tìm thấy thiết kế phù hợp trong dòng {line.nameVi}
              </p>
              <p className="mt-2 text-xs text-[#7A6A5B]">
                Thử bỏ bớt điều kiện lọc kích cỡ, màu sắc hoặc khoảng giá để xem
                toàn bộ dòng sản phẩm.
              </p>
              <button
                type="button"
                onClick={handleResetFilters}
                className="mt-5 cursor-pointer rounded-full bg-[#1C1410] px-6 py-2.5 text-xs uppercase tracking-[0.18em] text-[#EBCF8F]"
              >
                Hiển thị toàn bộ dòng sản phẩm
              </button>
            </div>
          ) : (
            <>
              <div
                data-testid="brand-line-products-grid"
                className="mt-8 grid gap-6 sm:grid-cols-2 lg:grid-cols-4"
              >
                {pagination.pageItems.map((product) => {
                  const { lookbookUrl } = getPrimaryVariantImage(product, 0);
                  const firstVariant = product.variants[0];
                  const firstSku =
                    firstVariant?.skus.find((s) => s.inStock) ??
                    firstVariant?.skus[0];
                  const inStock = isBrandLineProductInStock(product);
                  const isLowStock =
                    inStock &&
                    (product.stockStatusSummary === 'LOW_STOCK' ||
                      (typeof product.availableQty === 'number' &&
                        product.availableQty > 0 &&
                        product.availableQty <= 5));
                  const flashItem = findFlashSaleForProduct(
                    product,
                    flashLookup,
                  );
                  const basePrice =
                    firstSku?.basePriceVnd ?? product.minPriceVnd;
                  const displayPrice =
                    flashItem?.flashPriceVnd ??
                    (firstSku?.salePriceVnd && firstSku.salePriceVnd > 0
                      ? Math.min(firstSku.salePriceVnd, product.minPriceVnd)
                      : product.minPriceVnd);
                  const comparePrice =
                    flashItem && flashItem.flashPriceVnd < product.minPriceVnd
                      ? product.minPriceVnd
                      : basePrice > displayPrice
                        ? basePrice
                        : null;
                  const discountPct =
                    comparePrice && comparePrice > displayPrice
                      ? Math.round(
                          ((comparePrice - displayPrice) / comparePrice) * 100,
                        )
                      : 0;
                  const isBuying = buyingProductId === product.id;

                  return (
                    <article
                      key={product.id}
                      data-testid={`brand-line-product-${product.slug}`}
                      data-in-stock={inStock ? 'true' : 'false'}
                      className={`group flex flex-col rounded-3xl border bg-[#FBF7EF] p-3.5 transition-all hover:shadow-lg ${
                        inStock
                          ? 'border-[#B08A4A]/25 hover:border-[#8A672C]'
                          : 'border-[#B08A4A]/18 opacity-90 hover:border-[#B08A4A]/45'
                      }`}
                    >
                      {/* Lookbook Image — strictly preserving smooth hover zoom `group-hover:scale-[1.06]` */}
                      <div className="relative aspect-[3/4] overflow-hidden rounded-2xl bg-[#F4EBDA]">
                        <Link
                          href={`/san-pham/${encodeURIComponent(product.slug)}`}
                          data-cursor="view"
                          data-cursor-label="XEM"
                          className="block h-full w-full"
                        >
                          <img
                            src={lookbookUrl}
                            alt={product.name}
                            width={600}
                            height={800}
                            loading="lazy"
                            decoding="async"
                            className={`h-full w-full object-cover transition-transform duration-700 ease-out group-hover:scale-[1.06] ${
                              !inStock ? 'grayscale-[22%]' : ''
                            }`}
                          />
                        </Link>

                        {/* Wishlist Button (Auth-Gated) */}
                        <div className="absolute top-3 right-3 z-10">
                          <WishlistButton
                            productId={product.id}
                            preferredSkuId={firstSku?.id}
                            variantId={firstVariant?.id}
                            productName={product.name}
                            priceVnd={displayPrice}
                          />
                        </div>

                        {/* AI Try-On Button on Card */}
                        {product.isTryonEnabled ? (
                          <button
                            type="button"
                            data-testid={`brand-line-tryon-${product.slug}`}
                            onClick={() => handleTryOnProduct(product)}
                            className="absolute right-3 bottom-3 z-10 cursor-pointer rounded-full bg-[#1C1410]/90 px-3 py-1 text-[10px] font-medium uppercase tracking-[0.15em] text-[#EBCF8F] backdrop-blur-sm transition-colors hover:bg-[#EBCF8F] hover:text-[#1C1410]"
                          >
                            ✦ Ướm thử AI
                          </button>
                        ) : null}

                        {/* Stock & Discount Badges */}
                        <div className="pointer-events-none absolute top-3 left-3 z-10 flex flex-col items-start gap-1.5">
                          {discountPct > 0 ? (
                            <span className="rounded-full bg-[#8B2E2E] px-2.5 py-0.5 font-mono text-[10px] font-semibold tracking-[0.06em] text-[#FFFDF9] shadow-sm">
                              −{discountPct}%
                            </span>
                          ) : null}
                          {!inStock ? (
                            <span
                              data-testid={`brand-line-oos-badge-${product.slug}`}
                              className="rounded-full bg-[#1C1410]/88 px-2.5 py-0.5 text-[10px] font-medium text-[#EBCF8F]"
                            >
                              Tạm hết — Báo khi về hàng
                            </span>
                          ) : isLowStock ? (
                            <span className="rounded-full bg-[#FBF4E4]/95 px-2.5 py-0.5 text-[10px] font-medium text-[#8B2E2E] ring-1 ring-[#B08A4A]/40">
                              Sắp hết hàng
                            </span>
                          ) : null}
                        </div>
                      </div>

                      {flashItem ? (
                        <div className="mt-2.5">
                          <FlashSaleCountdown
                            endsAt={flashItem.endsAt}
                            flashQuota={flashItem.flashQuota}
                            soldQty={flashItem.soldQty}
                            flashPriceVnd={flashItem.flashPriceVnd}
                            originalPriceVnd={product.minPriceVnd}
                            variant="compact"
                          />
                        </div>
                      ) : null}

                      <div className="mt-3.5 flex flex-1 flex-col justify-between px-1">
                        <div>
                          <p className="text-[10px] uppercase tracking-[0.18em] text-[#8A672C]">
                            {product.categoryName}
                          </p>
                          <Link
                            href={`/san-pham/${encodeURIComponent(product.slug)}`}
                            className="font-editorial mt-1 block text-2xl leading-tight text-[#1C1410] transition-colors hover:text-[#8A672C]"
                          >
                            {product.name}
                          </Link>
                          <p className="mt-1 line-clamp-1 text-xs text-[#7A6A5B]">
                            {product.fabricComposition}
                          </p>
                        </div>

                        <div className="mt-3 flex items-center justify-between border-t border-[#B08A4A]/15 pt-2.5">
                          <div className="flex gap-1">
                            {product.variants.map((v) => (
                              <span
                                key={v.id}
                                title={v.colorName}
                                className="h-3.5 w-3.5 rounded-full border border-[#2B2019]/25"
                                style={{ backgroundColor: v.colorHex }}
                              />
                            ))}
                          </div>
                          <div className="text-right">
                            <span className="font-editorial text-xl tabular-nums text-[#8A672C]">
                              {FORMAT_VND(displayPrice)}
                            </span>
                            {comparePrice ? (
                              <span className="ml-1.5 text-[11px] tabular-nums text-[#7A6A5B] line-through">
                                {FORMAT_VND(comparePrice)}
                              </span>
                            ) : null}
                          </div>
                        </div>

                        {/* Service CTAs */}
                        <div className="mt-3 flex items-center gap-2">
                          {inStock ? (
                            <>
                              <button
                                type="button"
                                data-testid={`brand-line-add-cart-${product.slug}`}
                                onClick={() => openQuickBagDrawer(product)}
                                className="flex-1 cursor-pointer rounded-full bg-[#1C1410] px-3 py-2 text-[10.5px] font-medium uppercase tracking-[0.12em] text-[#EBCF8F] transition-opacity hover:opacity-90"
                              >
                                + Thêm vào giỏ
                              </button>
                              <button
                                type="button"
                                disabled={isBuying}
                                data-testid={`brand-line-buy-now-${product.slug}`}
                                onClick={() => void handleBuyNow(product)}
                                className="cursor-pointer rounded-full border border-[#8A672C] bg-white px-3 py-2 text-[10.5px] font-medium uppercase tracking-[0.12em] text-[#8A672C] transition-colors hover:bg-[#8A672C] hover:text-[#FBF7EF] disabled:opacity-50"
                              >
                                {isBuying ? '...' : 'Mua ngay'}
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              data-testid={`brand-line-notify-btn-${product.slug}`}
                              onClick={() => handleOpenBackInStock(product)}
                              className="flex-1 cursor-pointer rounded-full border border-[#8A672C]/60 bg-[#F4EBDA] px-3 py-2 text-[10.5px] font-medium uppercase tracking-[0.12em] text-[#8A672C] transition-colors hover:bg-[#1C1410] hover:text-[#EBCF8F]"
                            >
                              Báo khi về hàng
                            </button>
                          )}
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>

              <PaginationBar
                page={pagination.page}
                totalPages={pagination.totalPages}
                totalItems={pagination.totalItems}
                pageSize={pagination.pageSize}
                pageSizeOptions={[12, 24, 48]}
                itemLabel="thiết kế"
                scrollTargetRef={gridTopRef}
                alwaysShow
                ariaLabel="Phân trang thiết kế trong dòng sản phẩm"
                testId="brand-line-pagination"
                onPageChange={pagination.setPage}
                onPageSizeChange={pagination.setPageSize}
              />
            </>
          )}
        </>
      )}

      {/* Back-in-Stock Subscription Modal */}
      {bisProduct ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="brand-line-bis-title"
          data-testid="brand-line-bis-modal"
          className="fixed inset-0 z-[1100] flex items-center justify-center bg-[#120D0A]/70 px-4 backdrop-blur-xs"
          onClick={(e) => {
            if (e.target === e.currentTarget) setBisProduct(null);
          }}
        >
          <div className="relative w-full max-w-md rounded-3xl border border-[#B08A4A]/40 bg-[#FFFDF9] p-6 text-[#1C1410] shadow-2xl">
            <button
              type="button"
              aria-label="Đóng hộp thoại báo khi về hàng"
              onClick={() => setBisProduct(null)}
              className="absolute top-4 right-4 inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-full border border-[#B08A4A]/35 text-sm text-[#5C4B41] hover:bg-[#F4EBDA]"
            >
              ×
            </button>

            <p className="text-[10px] font-medium uppercase tracking-[0.2em] text-[#8A672C]">
              Thông báo hàng về lại
            </p>
            <h3
              id="brand-line-bis-title"
              className="font-editorial mt-1.5 text-2xl font-light text-[#1C1410]"
            >
              {bisProduct.name}
            </h3>
            <p className="mt-1 text-xs text-[#6E5C4E]">
              Để lại email của bạn, TryVibe sẽ báo ngay ngay khi kích cỡ bạn cần
              có hàng trở lại.
            </p>

            <form
              onSubmit={(e) => void handleSubmitBackInStock(e)}
              className="mt-5 space-y-3.5"
            >
              <div>
                <label
                  htmlFor="brand-line-bis-sku"
                  className="block text-[11px] font-medium uppercase tracking-[0.14em] text-[#8A672C]"
                >
                  Chọn màu &amp; kích cỡ
                </label>
                <select
                  id="brand-line-bis-sku"
                  value={bisSkuId}
                  onChange={(e) => setBisSkuId(e.target.value)}
                  className="mt-1.5 w-full rounded-2xl border border-[#B08A4A]/35 bg-white px-3.5 py-2.5 text-xs text-[#1C1410] outline-none focus:border-[#8A672C]"
                >
                  {bisProduct.variants.flatMap((v) =>
                    v.skus.map((sku) => (
                      <option key={sku.id} value={sku.id}>
                        {v.colorName} · Size {sku.sizeCode}
                        {sku.inStock ? ' (Còn hàng)' : ' (Tạm hết)'}
                      </option>
                    )),
                  )}
                </select>
              </div>

              <div>
                <label
                  htmlFor="brand-line-bis-email"
                  className="block text-[11px] font-medium uppercase tracking-[0.14em] text-[#8A672C]"
                >
                  Email nhận thông báo
                </label>
                <input
                  id="brand-line-bis-email"
                  type="email"
                  required
                  value={bisEmail}
                  onChange={(e) => setBisEmail(e.target.value)}
                  placeholder="ten@gmail.com"
                  className="mt-1.5 w-full rounded-2xl border border-[#B08A4A]/35 bg-white px-3.5 py-2.5 text-xs text-[#1C1410] outline-none focus:border-[#8A672C]"
                />
              </div>

              <div>
                <label
                  htmlFor="brand-line-bis-phone"
                  className="block text-[11px] font-medium uppercase tracking-[0.14em] text-[#8A672C]"
                >
                  Số điện thoại (không bắt buộc)
                </label>
                <input
                  id="brand-line-bis-phone"
                  type="tel"
                  value={bisPhone}
                  onChange={(e) => setBisPhone(e.target.value)}
                  placeholder="09xx xxx xxx"
                  className="mt-1.5 w-full rounded-2xl border border-[#B08A4A]/35 bg-white px-3.5 py-2.5 text-xs text-[#1C1410] outline-none focus:border-[#8A672C]"
                />
              </div>

              {bisFeedback ? (
                <p
                  className={`rounded-2xl px-3.5 py-2.5 text-xs ${
                    bisFeedback.kind === 'success'
                      ? 'border border-[#8A672C]/35 bg-[#F4EBDA] text-[#1C1410]'
                      : 'border border-[#8B2E2E]/35 bg-[#FFF5F4] text-[#8B2E2E]'
                  }`}
                >
                  {bisFeedback.text}
                </p>
              ) : null}

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setBisProduct(null)}
                  className="cursor-pointer rounded-full border border-[#B08A4A]/35 px-4 py-2 text-xs text-[#5C4B41] hover:bg-[#F4EBDA]"
                >
                  Đóng
                </button>
                <button
                  type="submit"
                  disabled={bisSubmitting}
                  className="cursor-pointer rounded-full bg-[#1C1410] px-5 py-2 text-xs font-medium uppercase tracking-[0.16em] text-[#EBCF8F] disabled:opacity-50"
                >
                  {bisSubmitting ? 'Đang gửi...' : 'Đăng ký báo hàng về'}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}
    </div>
  );
}
