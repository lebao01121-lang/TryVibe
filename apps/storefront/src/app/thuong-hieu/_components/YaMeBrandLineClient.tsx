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
  TryOnGarmentCategory,
  resolveCanonicalYaMeLineSlug,
  resolveYaMeTryOnCategory,
  type CartDto,
  type StorefrontBrandLineDetailDto,
  type StorefrontBrandLineProductDto,
} from '@atelier/contracts';
import { showAtelierToast } from '@/components/AtelierToastProvider';
import {
  buildInitialGarmentRef,
  buildLineRackItems,
  buildTryOnLineContext,
  deriveLineColorSwatches,
  filterAndSortBrandLineProducts,
  formatBrandTypeLabelVi,
  isBrandLineProductInStock,
  productHasInStockSize,
  type BrandLineSortOption,
} from '@/components/brand/brand-line-utils';
import { PaginationBar } from '@/components/PaginationBar';
import { RetailProductCard } from '@/components/RetailProductCard';
import { usePagination } from '@/hooks/usePagination';
import { apiFetch, getStoredSession } from '@/lib/api-client';
import { requireStorefrontAuthForService } from '@/lib/auth-gate';
import {
  FORMAT_VND,
  buildFlashSaleLookup,
  findFlashSaleForProduct,
  getPrimaryVariantImage,
  resolveYaMeProductLineBannerUrl,
  type ActiveFlashSaleEventView,
} from '@/lib/catalog-data';
import { normalizeMediaUrl } from '@/lib/media-url';
import {
  emitCartUpdated,
  openProductLineTryOn,
  openQuickBagDrawer,
  requestCartCountRefresh,
} from '@/lib/storefront-actions';

const ClothingRack3D = dynamic(
  () =>
    import('@/features/rack-3d/ClothingRack3D').then((m) => m.ClothingRack3D),
  {
    ssr: false,
    loading: () => (
      <div className="flex min-h-[560px] items-center justify-center rounded-none border border-[#E5E5E5] bg-[#FFFFFF] p-10 text-center text-[#202020]">
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-[#666666]">
            SÀO ĐỒ 3D SHOWROOM
          </p>
          <p className="mt-2 font-[family-name:var(--yame-serif,Georgia,serif)] text-2xl text-[#000000]">
            Đang tải không gian trưng bày 3D...
          </p>
        </div>
      </div>
    ),
  },
);

const BODY_PROFILE_STORAGE_KEY = 'atelier_body_profile_v1';

const DEFAULT_MENS_LINE_SIZES = [
  SizeCode.S,
  SizeCode.M,
  SizeCode.L,
  SizeCode.XL,
  SizeCode.XXL,
  SizeCode.W29,
  SizeCode.W30,
  SizeCode.W31,
  SizeCode.W32,
  SizeCode.W34,
  SizeCode.EU40,
  SizeCode.EU41,
  SizeCode.EU42,
  SizeCode.EU43,
  SizeCode.VOL_8ML,
  SizeCode.VOL_50ML,
  SizeCode.FREESIZE,
] as const;

const SORT_OPTIONS: ReadonlyArray<{
  value: BrandLineSortOption;
  label: string;
}> = [
  { value: 'default', label: 'Nổi bật & sẵn kho' },
  { value: 'newest', label: 'Mới nhất' },
  { value: 'price_asc', label: 'Giá: Thấp → Cao' },
  { value: 'price_desc', label: 'Giá: Cao → Thấp' },
];

type LinePopoverKey = 'size' | 'color' | 'price';

function readStoredRecommendedSize(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(BODY_PROFILE_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as { recommendedSize?: unknown } | null;
      if (
        typeof parsed?.recommendedSize === 'string' &&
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

export interface YaMeBrandLineClientProps {
  detail: StorefrontBrandLineDetailDto;
  initialFlashSales?: ActiveFlashSaleEventView[];
}

export function YaMeBrandLineClient({
  detail,
  initialFlashSales = [],
}: YaMeBrandLineClientProps) {
  const router = useRouter();
  const { brand, line, copyrightVerified, copyrightBadgeLabelVi, stats } =
    detail;

  const gridTopRef = useRef<HTMLDivElement | null>(null);
  const filterBarRef = useRef<HTMLElement | null>(null);

  const [viewMode, setViewMode] = useState<'grid' | 'rack3d'>('grid');
  const [openPopover, setOpenPopover] = useState<LinePopoverKey | null>(null);
  const [selectedSize, setSelectedSize] = useState<string>('');
  const [mySizeHint, setMySizeHint] = useState<string | null>(null);
  const [mySizeActive, setMySizeActive] = useState(false);
  const [colorFamily, setColorFamily] = useState<string>('');
  const [minPriceInput, setMinPriceInput] = useState<string>('');
  const [maxPriceInput, setMaxPriceInput] = useState<string>('');
  const [tryOnOnly, setTryOnOnly] = useState(false);
  const [sortBy, setSortBy] = useState<BrandLineSortOption>('default');
  const [buyingProductId, setBuyingProductId] = useState<string | null>(null);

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

  useEffect(() => {
    if (!openPopover && !bisProduct) return undefined;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (
        openPopover &&
        filterBarRef.current &&
        target &&
        !filterBarRef.current.contains(target)
      ) {
        setOpenPopover(null);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpenPopover(null);
        setBisProduct(null);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [openPopover, bisProduct]);

  const flashLookup = useMemo(
    () => buildFlashSaleLookup(initialFlashSales),
    [initialFlashSales],
  );

  const lineRackItems = useMemo(() => buildLineRackItems(detail), [detail]);
  const canShow3dRack = Boolean(line.enable3dRack && lineRackItems.length > 0);

  const lineContext = useMemo(() => buildTryOnLineContext(detail), [detail]);
  const canTryOnLineProduct = useCallback(
    (p: StorefrontBrandLineProductDto) =>
      Boolean(p.isTryonEnabled) &&
      resolveYaMeTryOnCategory(`${p.categorySlug ?? ''} ${p.slug} ${p.name}`) !==
        TryOnGarmentCategory.NONE,
    [],
  );
  const firstTryOnProduct = useMemo(
    () =>
      detail.tryonProducts.find(canTryOnLineProduct) ??
      detail.products.find(
        (p) => canTryOnLineProduct(p) && isBrandLineProductInStock(p),
      ) ??
      detail.products.find(canTryOnLineProduct) ??
      null,
    [canTryOnLineProduct, detail.products, detail.tryonProducts],
  );

  const sizeOptions = useMemo(() => {
    const found = new Set<string>();
    for (const p of detail.products) {
      for (const v of p.variants ?? []) {
        for (const s of v.skus ?? []) {
          if (s.sizeCode) found.add(s.sizeCode.toUpperCase());
        }
      }
    }
    return found.size > 0 ? Array.from(found) : [...DEFAULT_MENS_LINE_SIZES];
  }, [detail.products]);

  const colorSwatches = useMemo(
    () => deriveLineColorSwatches(detail.products),
    [detail.products],
  );

  const activeSizeFilter =
    mySizeActive && mySizeHint ? mySizeHint : selectedSize;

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
    setOpenPopover(null);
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
        `Đang lọc sản phẩm còn hàng theo Size của bạn (${stored}).`,
        'success',
      );
      return;
    }
    setOpenPopover('size');
    showAtelierToast(
      'Hãy chọn kích cỡ phù hợp (S–XXL, 29–36, 39–45) trong bộ lọc Kích cỡ.',
      'warning',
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
          if (typeof qty === 'number') return qty > 0;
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
          'Sản phẩm tạm hết hàng. Vui lòng đăng ký nhận thông báo khi về hàng.',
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
      setBisFeedback({ kind: 'success' as const, text: msg });
      showAtelierToast(msg, 'success');
    } else {
      setBisFeedback({
        kind: 'error' as const,
        text:
          res.error?.message ||
          'Chưa thể đăng ký thông báo lúc này. Vui lòng thử lại sau.',
      });
    }
  };

  const heroPreviewUrl = resolveYaMeProductLineBannerUrl(
    line.slug,
    line.heroBannerUrl,
  );

  const brandInitials = brand.name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() ?? '')
    .join('');

  return (
    <div className="min-h-[65vh] bg-[#FCFCFC] text-[#202020]">
      <div className="page-width mx-auto max-w-[1200px] px-5 py-8 lg:px-[50px]">
        {/* Left-aligned Breadcrumb */}
        <nav
          aria-label="Đường dẫn dòng sản phẩm"
          className="flex flex-wrap items-center gap-2 text-[14px] text-[#121212]"
        >
          <Link href="/" className="transition-colors hover:underline">
            Trang chủ
          </Link>
          <span aria-hidden="true" className="text-[#777777]">
            ›
          </span>
          <Link href="/bo-suu-tap" className="transition-colors hover:underline">
            Bộ sưu tập
          </Link>
          <span aria-hidden="true" className="text-[#777777]">
            ›
          </span>
          <Link
            href={`/thuong-hieu/${encodeURIComponent(brand.slug)}`}
            className="transition-colors hover:underline"
          >
            {brand.name}
          </Link>
          <span aria-hidden="true" className="text-[#777777]">
            ›
          </span>
          <span className="text-[#121212]">{line.nameVi}</span>
        </nav>

        {/* Sharp YaMe Product Line Header */}
        <section
          data-testid="brand-line-editorial-header"
          className="mt-4 overflow-hidden rounded-none border border-[#E5E5E5] bg-[#FFFFFF] p-6 lg:p-10"
        >
          <div className="grid items-center gap-8 lg:grid-cols-12">
            <div className="lg:col-span-7">
              <div className="flex flex-wrap items-center gap-2">
                <Link
                  href={`/thuong-hieu/${encodeURIComponent(brand.slug)}`}
                  className="inline-flex items-center gap-2 rounded-none border border-[#DDDDDD] bg-[#FCFCFC] px-3 py-1 text-[12px] font-medium text-[#202020] transition-colors hover:border-[#000000]"
                >
                  {normalizeMediaUrl(brand.logoUrl) ? (
                    <img
                      src={normalizeMediaUrl(brand.logoUrl)!}
                      alt={brand.name}
                      className="h-4 w-4 rounded-full object-contain"
                    />
                  ) : (
                    <span className="inline-flex h-4 w-4 items-center justify-center rounded-full bg-[#000000] text-[8px] font-semibold text-[#FFFFFF]">
                      {brandInitials || 'TV'}
                    </span>
                  )}
                  <span>{brand.name}</span>
                </Link>

                <span className="rounded-none bg-[#000000] px-2.5 py-1 text-[10px] font-medium uppercase tracking-[0.12em] text-[#FFFFFF]">
                  {formatBrandTypeLabelVi(brand.brandType)}
                </span>

                {copyrightVerified ? (
                  <span
                    data-testid="brand-line-copyright-badge"
                    className="inline-flex items-center gap-1.5 rounded-none border border-[#15803D]/30 bg-[#15803D]/10 px-3 py-1 text-[12px] font-medium text-[#15803D]"
                  >
                    <span aria-hidden="true">✓</span>
                    <span>
                      {copyrightBadgeLabelVi ||
                        'Xác thực chính hãng · Bản quyền hợp lệ'}
                    </span>
                  </span>
                ) : null}
              </div>

              <h1 className="mt-4 font-[family-name:var(--yame-serif,Georgia,serif)] text-[32px] leading-tight font-normal text-[#000000] sm:text-[44px]">
                {line.nameVi}
              </h1>

              {line.taglineVi ? (
                <p className="mt-2 text-[14px] text-[#666666]">{line.taglineVi}</p>
              ) : null}

              {line.signatureMaterial ? (
                <div className="mt-4 inline-flex items-center gap-2 rounded-none border border-[#EEEEEE] bg-[#FCFCFC] px-3.5 py-2 text-[12px] text-[#202020]">
                  <span className="text-[10px] font-semibold uppercase tracking-[0.12em] text-[#666666]">
                    Chất liệu chủ đạo
                  </span>
                  <span className="h-3 w-px bg-[#DDDDDD]" aria-hidden="true" />
                  <span className="font-medium text-[#000000]">
                    {line.signatureMaterial}
                  </span>
                </div>
              ) : null}

              {line.storyVi ? (
                <p className="mt-3.5 max-w-2xl text-[14px] leading-relaxed text-[#666666]">
                  {line.storyVi}
                </p>
              ) : null}

              <div className="mt-5 flex flex-wrap items-center gap-3">
                <div className="rounded-none border border-[#EEEEEE] bg-[#FCFCFC] px-4 py-2">
                  <p className="text-[10px] uppercase tracking-[0.12em] text-[#666666]">
                    Sản phẩm
                  </p>
                  <p className="whitespace-nowrap text-lg font-semibold text-[#000000] tabular-nums">
                    {stats.totalPublished}
                  </p>
                </div>
                <div className="rounded-none border border-[#EEEEEE] bg-[#FCFCFC] px-4 py-2">
                  <p className="text-[10px] uppercase tracking-[0.12em] text-[#666666]">
                    Sẵn kho
                  </p>
                  <p className="whitespace-nowrap text-lg font-semibold text-[#000000] tabular-nums">
                    {stats.inStockCount}
                  </p>
                </div>
                <div className="rounded-none border border-[#EEEEEE] bg-[#FCFCFC] px-4 py-2">
                  <p className="text-[10px] uppercase tracking-[0.12em] text-[#666666]">
                    Thử đồ 3D
                  </p>
                  <p className="whitespace-nowrap text-lg font-semibold text-[#000000] tabular-nums">
                    {stats.tryonEnabledCount}
                  </p>
                </div>
              </div>

              <div className="mt-6 flex flex-wrap items-center gap-3">
                {firstTryOnProduct ? (
                  <button
                    type="button"
                    data-testid="brand-line-tryon-all-btn"
                    onClick={handleTryOnFullLine}
                    className="inline-flex h-[45px] cursor-pointer items-center justify-center rounded-none bg-[#1C2024] px-6 text-[13px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#000000]"
                  >
                    Thử 3D trọn dòng sản phẩm
                  </button>
                ) : null}

                <Link
                  href={
                    firstTryOnProduct?.id
                      ? `/phoi-do?productId=${encodeURIComponent(firstTryOnProduct.id)}`
                      : '/phoi-do'
                  }
                  data-testid="brand-line-style-studio-link"
                  className="inline-flex h-[45px] items-center justify-center rounded-none border border-[#1C2024] bg-[#FFFFFF] px-5 text-[13px] font-medium text-[#1C2024] transition-colors hover:bg-[#1C2024] hover:text-[#FFFFFF]"
                >
                  Phối đồ trên Người mẫu
                </Link>

                <Link
                  href={`/bo-suu-tap?thuong-hieu=${encodeURIComponent(brand.slug)}&dong=${encodeURIComponent(resolveCanonicalYaMeLineSlug(line.slug) || line.slug)}`}
                  className="text-[13px] text-[#202020] underline underline-offset-4 hover:text-[#000000]"
                >
                  Xem trong Bộ sưu tập →
                </Link>
              </div>
            </div>

            <div className="lg:col-span-5">
              <div className="relative overflow-hidden rounded-none bg-[#F5F5F5]">
                <img
                  src={heroPreviewUrl}
                  alt={`${line.nameVi} — ${brand.name}`}
                  className="aspect-[4/5] w-full object-cover"
                />
              </div>
            </div>
          </div>
        </section>

        {/* Mode Switcher: 2D Gallery <-> Sào Đồ 3D Showroom */}
        <div
          ref={gridTopRef}
          className="mt-9 flex flex-wrap items-end justify-between gap-4 border-b border-[#EEEEEE] pb-4"
        >
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#666666]">
              TRƯNG BÀY DÒNG SẢN PHẨM · {brand.name}
            </p>
            <h2 className="mt-1 font-[family-name:var(--yame-serif,Georgia,serif)] text-[28px] leading-tight font-normal text-[#000000]">
              {viewMode === 'rack3d'
                ? `Sào Đồ 3D Showroom · ${line.nameVi}`
                : `Thiết Kế Thuộc Dòng ${line.nameVi}`}
            </h2>
          </div>

          {canShow3dRack ? (
            <div
              role="tablist"
              aria-label="Chế độ xem dòng sản phẩm"
              data-testid="brand-line-view-toggle"
              className="inline-flex items-center border border-[#DDDDDD] bg-[#FFFFFF]"
            >
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === 'grid'}
                data-testid="brand-line-mode-grid"
                onClick={() => setViewMode('grid')}
                className={`h-9 cursor-pointer rounded-none px-4 text-[12px] font-medium transition-colors tabular-nums ${
                  viewMode === 'grid'
                    ? 'bg-[#1C2024] text-[#FFFFFF]'
                    : 'text-[#666666] hover:text-[#000000]'
                }`}
              >
                Lưới sản phẩm ({filteredProducts.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === 'rack3d'}
                data-testid="brand-line-mode-rack3d"
                onClick={() => setViewMode('rack3d')}
                className={`h-9 cursor-pointer rounded-none px-4 text-[12px] font-medium transition-colors tabular-nums ${
                  viewMode === 'rack3d'
                    ? 'bg-[#1C2024] text-[#FFFFFF]'
                    : 'text-[#666666] hover:text-[#000000]'
                }`}
              >
                Sào đồ 3D ({lineRackItems.length})
              </button>
            </div>
          ) : null}
        </div>

        {viewMode === 'rack3d' && canShow3dRack ? (
          <section
            data-testid="brand-line-rack3d-panel"
            className="mt-6 overflow-hidden rounded-none border border-[#000000] bg-[#000000]"
          >
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/15 px-6 py-4 text-[#FFFFFF]">
              <div className="flex flex-wrap items-center gap-2.5 text-xs">
                <span className="rounded-none bg-[#FFFFFF]/15 px-2.5 py-0.5 text-[10px] font-semibold uppercase tracking-[0.12em] text-[#FFFFFF]">
                  Độc quyền dòng sản phẩm
                </span>
                <span className="text-[#FFFFFF]/80">
                  Chỉ treo đúng{' '}
                  <strong className="font-semibold tabular-nums text-[#FFFFFF]">
                    {lineRackItems.length}
                  </strong>{' '}
                  thiết kế thuộc dòng <strong>{line.nameVi}</strong>
                </span>
              </div>
              <button
                type="button"
                onClick={handleTryOnFullLine}
                className="h-8 cursor-pointer rounded-none bg-[#FFFFFF] px-4 text-xs font-medium text-[#000000] transition-colors hover:bg-[#EEEEEE]"
              >
                Thử 3D trọn dòng
              </button>
            </div>
            <ClothingRack3D items={lineRackItems} />
          </section>
        ) : (
          <>
            {/* YaMe Horizontal Popover Filter & Sort Bar */}
            <section
              ref={filterBarRef}
              data-testid="brand-line-filter-bar"
              className="relative z-30 border-b border-[#EEEEEE] py-3.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex flex-wrap items-center gap-x-5 gap-y-2.5">
                  <span className="text-[13px] font-medium text-[#202020]">
                    Bộ lọc:
                  </span>

                  {/* Kích cỡ popover */}
                  <div className="relative">
                    <button
                      type="button"
                      aria-expanded={openPopover === 'size'}
                      onClick={() =>
                        setOpenPopover((p) => (p === 'size' ? null : 'size'))
                      }
                      className="inline-flex cursor-pointer items-center gap-1.5 text-[13px] text-[#202020] hover:text-[#000000]"
                    >
                      <span
                        className={
                          activeSizeFilter
                            ? 'font-semibold underline underline-offset-4'
                            : ''
                        }
                      >
                        Kích cỡ{activeSizeFilter ? ` (${activeSizeFilter})` : ''}
                      </span>
                      <span aria-hidden="true" className="text-[10px]">
                        ▾
                      </span>
                    </button>

                    {openPopover === 'size' ? (
                      <div className="absolute top-full left-0 z-40 mt-3 w-[280px] rounded-none border border-[#E5E5E5] bg-[#FFFFFF] p-4 shadow-[0_10px_30px_rgba(0,0,0,0.06)]">
                        <div className="mb-3 flex items-center justify-between border-b border-[#EEEEEE] pb-2.5 text-[13px]">
                          <span className="text-[#666666] tabular-nums">
                            Đã chọn {activeSizeFilter ? 1 : 0}
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedSize('');
                              setMySizeActive(false);
                            }}
                            className="cursor-pointer text-[#202020] underline underline-offset-4 hover:text-[#000000]"
                          >
                            Đặt lại
                          </button>
                        </div>
                        <div className="grid grid-cols-3 gap-2">
                          {sizeOptions.map((code) => {
                            const selected = activeSizeFilter === code;
                            return (
                              <button
                                key={code}
                                type="button"
                                aria-pressed={selected}
                                onClick={() => {
                                  setMySizeActive(false);
                                  setSelectedSize((prev) =>
                                    prev === code ? '' : code,
                                  );
                                }}
                                className={`h-9 cursor-pointer rounded-none border text-[13px] font-medium transition-colors ${
                                  selected
                                    ? 'border-[#1C2024] bg-[#1C2024] text-[#FFFFFF]'
                                    : 'border-[#DDDDDD] bg-[#FFFFFF] text-[#202020] hover:border-[#000000]'
                                }`}
                              >
                                {code}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    ) : null}
                  </div>

                  {/* Màu sắc popover */}
                  {colorSwatches.length > 0 ? (
                    <div className="relative">
                      <button
                        type="button"
                        aria-expanded={openPopover === 'color'}
                        onClick={() =>
                          setOpenPopover((p) => (p === 'color' ? null : 'color'))
                        }
                        className="inline-flex cursor-pointer items-center gap-1.5 text-[13px] text-[#202020] hover:text-[#000000]"
                      >
                        <span
                          className={
                            colorFamily
                              ? 'font-semibold underline underline-offset-4'
                              : ''
                          }
                        >
                          Màu sắc{colorFamily ? ' (1)' : ''}
                        </span>
                        <span aria-hidden="true" className="text-[10px]">
                          ▾
                        </span>
                      </button>

                      {openPopover === 'color' ? (
                        <div className="absolute top-full left-0 z-40 mt-3 w-[280px] rounded-none border border-[#E5E5E5] bg-[#FFFFFF] p-4 shadow-[0_10px_30px_rgba(0,0,0,0.06)]">
                          <div className="mb-3 flex items-center justify-between border-b border-[#EEEEEE] pb-2.5 text-[13px]">
                            <span className="text-[#666666] tabular-nums">
                              Đã chọn {colorFamily ? 1 : 0}
                            </span>
                            <button
                              type="button"
                              onClick={() => setColorFamily('')}
                              className="cursor-pointer text-[#202020] underline underline-offset-4 hover:text-[#000000]"
                            >
                              Đặt lại
                            </button>
                          </div>
                          <div className="max-h-60 space-y-2 overflow-y-auto pr-1">
                            {colorSwatches.map((swatch) => {
                              const checked = colorFamily === swatch.slug;
                              return (
                                <label
                                  key={swatch.slug}
                                  className="flex cursor-pointer items-center justify-between gap-2 py-0.5 text-[13px] text-[#202020]"
                                >
                                  <span className="flex items-center gap-2.5">
                                    <input
                                      type="checkbox"
                                      checked={checked}
                                      onChange={() =>
                                        setColorFamily((prev) =>
                                          prev === swatch.slug ? '' : swatch.slug,
                                        )
                                      }
                                      className="h-4 w-4 rounded-none border-[#CCCCCC] accent-[#1C2024]"
                                    />
                                    <span
                                      className="h-3.5 w-3.5 shrink-0 rounded-full border border-black/20"
                                      style={{ backgroundColor: swatch.hex }}
                                      aria-hidden="true"
                                    />
                                    <span>{swatch.label}</span>
                                  </span>
                                  <span className="text-[12px] text-[#888888] tabular-nums">
                                    ({swatch.count})
                                  </span>
                                </label>
                              );
                            })}
                          </div>
                        </div>
                      ) : null}
                    </div>
                  ) : null}

                  {/* Khoảng giá popover */}
                  <div className="relative">
                    <button
                      type="button"
                      aria-expanded={openPopover === 'price'}
                      onClick={() =>
                        setOpenPopover((p) => (p === 'price' ? null : 'price'))
                      }
                      className="inline-flex cursor-pointer items-center gap-1.5 text-[13px] text-[#202020] hover:text-[#000000]"
                    >
                      <span
                        className={
                          minPriceInput || maxPriceInput
                            ? 'font-semibold underline underline-offset-4'
                            : ''
                        }
                      >
                        Khoảng giá{minPriceInput || maxPriceInput ? ' (1)' : ''}
                      </span>
                      <span aria-hidden="true" className="text-[10px]">
                        ▾
                      </span>
                    </button>

                    {openPopover === 'price' ? (
                      <div className="absolute top-full left-0 z-40 mt-3 w-[290px] rounded-none border border-[#E5E5E5] bg-[#FFFFFF] p-4 shadow-[0_10px_30px_rgba(0,0,0,0.06)]">
                        <div className="mb-3 flex items-center justify-between border-b border-[#EEEEEE] pb-2.5 text-[13px]">
                          <span className="text-[#666666] tabular-nums">
                            Đã chọn {minPriceInput || maxPriceInput ? 1 : 0}
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              setMinPriceInput('');
                              setMaxPriceInput('');
                            }}
                            className="cursor-pointer text-[#202020] underline underline-offset-4 hover:text-[#000000]"
                          >
                            Đặt lại
                          </button>
                        </div>
                        <div className="grid grid-cols-2 gap-2">
                          <input
                            type="number"
                            min={0}
                            step={50000}
                            value={minPriceInput}
                            onChange={(e) => setMinPriceInput(e.target.value)}
                            placeholder="Từ (₫)"
                            aria-label="Giá tối thiểu"
                            className="h-9 w-full rounded-none border border-[#DDDDDD] bg-[#FFFFFF] px-2.5 text-[12px] text-[#202020] tabular-nums outline-none focus:border-[#000000]"
                          />
                          <input
                            type="number"
                            min={0}
                            step={50000}
                            value={maxPriceInput}
                            onChange={(e) => setMaxPriceInput(e.target.value)}
                            placeholder="Đến (₫)"
                            aria-label="Giá tối đa"
                            className="h-9 w-full rounded-none border border-[#DDDDDD] bg-[#FFFFFF] px-2.5 text-[12px] text-[#202020] tabular-nums outline-none focus:border-[#000000]"
                          />
                        </div>
                      </div>
                    ) : null}
                  </div>

                  {/* Quick toggles: Thử đồ 3D & Size của tôi */}
                  <button
                    type="button"
                    aria-pressed={tryOnOnly}
                    onClick={() => setTryOnOnly((prev) => !prev)}
                    className={`cursor-pointer text-[13px] transition-colors ${
                      tryOnOnly
                        ? 'font-semibold text-[#000000] underline underline-offset-4'
                        : 'text-[#666666] hover:text-[#000000]'
                    }`}
                  >
                    Thử đồ 3D
                  </button>

                  <button
                    type="button"
                    data-testid="brand-line-mysize-btn"
                    aria-pressed={mySizeActive}
                    onClick={handleToggleMySize}
                    className={`cursor-pointer text-[13px] transition-colors ${
                      mySizeActive
                        ? 'font-semibold text-[#15803D] underline underline-offset-4'
                        : 'text-[#666666] hover:text-[#000000]'
                    }`}
                  >
                    Size của tôi{mySizeHint ? ` (${mySizeHint})` : ''}
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-4">
                  <label className="inline-flex items-center gap-2 text-[13px] text-[#202020]">
                    <span className="text-[#666666]">Sắp xếp theo:</span>
                    <select
                      aria-label="Sắp xếp thiết kế trong dòng"
                      data-testid="brand-line-sort-select"
                      value={sortBy}
                      onChange={(e) =>
                        setSortBy(e.target.value as BrandLineSortOption)
                      }
                      className="cursor-pointer rounded-none border-0 border-b border-[#202020]/30 bg-transparent py-1.5 pr-4 text-[13px] text-[#202020] outline-none focus:border-[#000000]"
                    >
                      {SORT_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </label>

                  <span className="whitespace-nowrap text-[13px] text-[#666666] tabular-nums">
                    {filteredProducts.length.toLocaleString('vi-VN')} sản phẩm
                  </span>
                </div>
              </div>

              {/* Active Filter Chips */}
              {hasActiveFilters ? (
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  {activeSizeFilter ? (
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedSize('');
                        setMySizeActive(false);
                      }}
                      className="inline-flex cursor-pointer items-center gap-2 rounded-none border border-[#DDDDDD] bg-[#FFFFFF] px-3 py-1 text-[12px] text-[#202020] hover:border-[#000000]"
                    >
                      <span>Kích cỡ: {activeSizeFilter}</span>
                      <span aria-hidden="true">×</span>
                    </button>
                  ) : null}
                  {colorFamily ? (
                    <button
                      type="button"
                      onClick={() => setColorFamily('')}
                      className="inline-flex cursor-pointer items-center gap-2 rounded-none border border-[#DDDDDD] bg-[#FFFFFF] px-3 py-1 text-[12px] text-[#202020] hover:border-[#000000]"
                    >
                      <span>
                        Màu:{' '}
                        {colorSwatches.find((c) => c.slug === colorFamily)
                          ?.label || colorFamily}
                      </span>
                      <span aria-hidden="true">×</span>
                    </button>
                  ) : null}
                  {minPriceInput || maxPriceInput ? (
                    <button
                      type="button"
                      onClick={() => {
                        setMinPriceInput('');
                        setMaxPriceInput('');
                      }}
                      className="inline-flex cursor-pointer items-center gap-2 rounded-none border border-[#DDDDDD] bg-[#FFFFFF] px-3 py-1 text-[12px] text-[#202020] hover:border-[#000000]"
                    >
                      <span>
                        Giá:{' '}
                        {minPriceInput ? FORMAT_VND(Number(minPriceInput)) : '0₫'}{' '}
                        –{' '}
                        {maxPriceInput
                          ? FORMAT_VND(Number(maxPriceInput))
                          : 'trở lên'}
                      </span>
                      <span aria-hidden="true">×</span>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={handleResetFilters}
                    className="ml-1 cursor-pointer text-[12px] text-[#202020] underline underline-offset-4 hover:text-[#000000]"
                  >
                    Đặt lại tất cả
                  </button>
                </div>
              ) : null}
            </section>

            {filteredProducts.length === 0 ? (
              <div className="mt-8 rounded-none border border-[#E5E5E5] bg-[#FFFFFF] p-10 text-center">
                <p className="font-[family-name:var(--yame-serif,Georgia,serif)] text-2xl text-[#000000]">
                  Không tìm thấy sản phẩm phù hợp trong dòng {line.nameVi}
                </p>
                <p className="mt-2 text-[13px] text-[#666666]">
                  Thử bỏ bớt điều kiện lọc kích cỡ, màu sắc hoặc khoảng giá để xem
                  toàn bộ dòng sản phẩm.
                </p>
                <button
                  type="button"
                  onClick={handleResetFilters}
                  className="mt-5 inline-flex h-[42px] cursor-pointer items-center justify-center rounded-none bg-[#1C2024] px-6 text-[13px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#000000]"
                >
                  Hiển thị toàn bộ dòng sản phẩm
                </button>
              </div>
            ) : (
              <>
                <div
                  data-testid="brand-line-products-grid"
                  className="mt-7 grid grid-cols-2 gap-x-3 gap-y-7 lg:grid-cols-3"
                >
                  {pagination.pageItems.map((product) => {
                    const inStock = isBrandLineProductInStock(product);
                    const flashItem = findFlashSaleForProduct(
                      product,
                      flashLookup,
                    );
                    const isBuying = buyingProductId === product.id;
                    const matchedSize =
                      activeSizeFilter &&
                      productHasInStockSize(product, activeSizeFilter)
                        ? activeSizeFilter
                        : mySizeHint &&
                            productHasInStockSize(product, mySizeHint)
                          ? mySizeHint
                          : null;

                    return (
                      <RetailProductCard
                        key={product.id}
                        product={product}
                        testId={`brand-line-product-${product.slug}`}
                        inStockOverride={inStock}
                        outOfStockBadgeText="Tạm hết hàng"
                        outOfStockBadgeTestId={`brand-line-oos-badge-${product.slug}`}
                        tryOnTestId={`brand-line-tryon-${product.slug}`}
                        onQuickTryOn={
                          canTryOnLineProduct(product)
                            ? () => handleTryOnProduct(product)
                            : undefined
                        }
                        flashItem={flashItem}
                        showFlashCountdown={Boolean(flashItem)}
                        recommendedSize={matchedSize}
                        footerSlot={
                          <div className="space-y-1.5 pt-1">
                            <div className="flex items-center gap-1.5">
                              {inStock ? (
                                <>
                                  <button
                                    type="button"
                                    data-testid={`brand-line-add-cart-${product.slug}`}
                                    onClick={() => openQuickBagDrawer(product)}
                                    className="h-9 flex-1 cursor-pointer rounded-none bg-[#1C2024] px-2.5 text-[12px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#000000]"
                                  >
                                    + Thêm giỏ
                                  </button>
                                  <button
                                    type="button"
                                    disabled={isBuying}
                                    data-testid={`brand-line-buy-now-${product.slug}`}
                                    onClick={() => void handleBuyNow(product)}
                                    className="h-9 cursor-pointer rounded-none border border-[#1C2024] bg-[#FFFFFF] px-2.5 text-[12px] font-medium text-[#1C2024] transition-colors hover:bg-[#1C2024] hover:text-[#FFFFFF] disabled:opacity-50"
                                  >
                                    {isBuying ? '...' : 'Mua ngay'}
                                  </button>
                                </>
                              ) : (
                                <button
                                  type="button"
                                  data-testid={`brand-line-notify-btn-${product.slug}`}
                                  onClick={() => handleOpenBackInStock(product)}
                                  className="h-9 flex-1 cursor-pointer rounded-none border border-[#1C2024] bg-[#FFFFFF] px-3 text-[12px] font-medium text-[#1C2024] transition-colors hover:bg-[#1C2024] hover:text-[#FFFFFF]"
                                >
                                  Báo khi về hàng
                                </button>
                              )}
                            </div>
                            <Link
                              href={`/phoi-do?productId=${encodeURIComponent(product.id)}`}
                              data-testid={`brand-line-style-on-model-${product.slug}`}
                              className="block w-full rounded-none border border-[#DDDDDD] bg-[#FCFCFC] px-3 py-1.5 text-center text-[11px] font-medium text-[#202020] transition-colors hover:border-[#000000]"
                            >
                              Phối đồ trên Người mẫu
                            </Link>
                          </div>
                        }
                      />
                    );
                  })}
                </div>

                <PaginationBar
                  page={pagination.page}
                  totalPages={pagination.totalPages}
                  totalItems={pagination.totalItems}
                  pageSize={pagination.pageSize}
                  pageSizeOptions={[12, 24, 48]}
                  itemLabel="sản phẩm"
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

        {/* Sharp Back-in-Stock Subscription Modal */}
        {bisProduct ? (
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="brand-line-bis-title"
            data-testid="brand-line-bis-modal"
            className="fixed inset-0 z-[1100] flex items-center justify-center bg-black/55 px-4"
            onClick={(e) => {
              if (e.target === e.currentTarget) setBisProduct(null);
            }}
          >
            <div className="relative w-full max-w-md rounded-none border border-[#E5E5E5] bg-[#FFFFFF] p-6 text-[#202020] shadow-[0_10px_30px_rgba(0,0,0,0.12)]">
              <button
                type="button"
                aria-label="Đóng hộp thoại báo khi về hàng"
                onClick={() => setBisProduct(null)}
                className="absolute top-4 right-4 inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-none border border-[#DDDDDD] text-sm text-[#666666] hover:border-[#000000] hover:text-[#000000]"
              >
                ×
              </button>

              <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#666666]">
                THÔNG BÁO HÀNG VỀ LẠI
              </p>
              <h3
                id="brand-line-bis-title"
                className="mt-1 font-[family-name:var(--yame-serif,Georgia,serif)] text-2xl text-[#000000]"
              >
                {bisProduct.name}
              </h3>
              <p className="mt-1 text-[13px] text-[#666666]">
                Để lại email của bạn, TryVibe sẽ báo ngay khi kích cỡ bạn cần có
                hàng trở lại.
              </p>

              <form
                onSubmit={(e) => void handleSubmitBackInStock(e)}
                className="mt-5 space-y-3.5"
              >
                <div>
                  <label
                    htmlFor="brand-line-bis-sku"
                    className="block text-xs font-medium text-[#202020]"
                  >
                    Chọn màu &amp; kích cỡ
                  </label>
                  <select
                    id="brand-line-bis-sku"
                    value={bisSkuId}
                    onChange={(e) => setBisSkuId(e.target.value)}
                    className="mt-1.5 h-[42px] w-full rounded-none border border-[#DDDDDD] bg-[#FFFFFF] px-3 text-xs text-[#202020] outline-none focus:border-[#000000]"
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
                    className="block text-xs font-medium text-[#202020]"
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
                    className="mt-1.5 h-[42px] w-full rounded-none border border-[#DDDDDD] bg-[#FFFFFF] px-3 text-xs text-[#202020] outline-none focus:border-[#000000]"
                  />
                </div>

                <div>
                  <label
                    htmlFor="brand-line-bis-phone"
                    className="block text-xs font-medium text-[#202020]"
                  >
                    Số điện thoại (không bắt buộc)
                  </label>
                  <input
                    id="brand-line-bis-phone"
                    type="tel"
                    value={bisPhone}
                    onChange={(e) => setBisPhone(e.target.value)}
                    placeholder="09xx xxx xxx"
                    className="mt-1.5 h-[42px] w-full rounded-none border border-[#DDDDDD] bg-[#FFFFFF] px-3 text-xs text-[#202020] outline-none focus:border-[#000000]"
                  />
                </div>

                {bisFeedback ? (
                  <p
                    className={`rounded-none px-3.5 py-2.5 text-xs ${
                      bisFeedback.kind === 'success'
                        ? 'border border-[#15803D]/30 bg-[#15803D]/10 text-[#15803D]'
                        : 'border border-[#C81E1E]/30 bg-[#C81E1E]/10 text-[#C81E1E]'
                    }`}
                  >
                    {bisFeedback.text}
                  </p>
                ) : null}

                <div className="flex items-center justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => setBisProduct(null)}
                    className="h-[40px] cursor-pointer rounded-none border border-[#DDDDDD] px-4 text-xs font-medium text-[#666666] hover:border-[#000000] hover:text-[#000000]"
                  >
                    Đóng
                  </button>
                  <button
                    type="submit"
                    disabled={bisSubmitting}
                    className="h-[40px] cursor-pointer rounded-none bg-[#1C2024] px-5 text-xs font-medium text-[#FFFFFF] transition-colors hover:bg-[#000000] disabled:opacity-50"
                  >
                    {bisSubmitting ? 'Đang gửi...' : 'Đăng ký báo hàng về'}
                  </button>
                </div>
              </form>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
