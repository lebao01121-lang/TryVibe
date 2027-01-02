'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BrandProductLineStatus,
  COLOR_FAMILY_CATALOG,
  YAME_CANONICAL_FIT_CODES,
  YAME_CATEGORY_HIERARCHY,
  YAME_DESIGN_LINES,
  YAME_FIT_LABELS_VI,
  expandYaMeCategoryFilterSlugs,
  isPrimaryStoreBrandSlug,
  normalizeColorFamily,
  normalizeYaMeFitType,
  resolveCanonicalYaMeLineSlug,
  type OccasionLookbookDto,
  type ProductSpuDto,
  type SeasonalCollectionDto,
  type StorefrontBrandOverviewDto,
} from '@atelier/contracts';
import { PaginationBar } from '@/components/PaginationBar';
import { RetailProductCard } from '@/components/RetailProductCard';
import { apiFetch } from '@/lib/api-client';
import { emitPixelEvent } from '@/lib/attribution';
import { unwrapStorefrontBrandsPayload } from '@/lib/bootstrap';
import {
  FORMAT_VND,
  YAME_PRICE_BUCKETS,
  buildFlashSaleLookup,
  deriveFacetsFromProducts,
  extractActiveFlashSales,
  extractCatalogQueryResult,
  filterStorefrontCatalogProducts,
  findFlashSaleForProduct,
  matchesColorFamily,
  matchesYaMePriceBucket,
  productMatchesCategorySlug,
  type ActiveFlashSaleEventView,
  type CatalogColorFamilyBucket,
  type CatalogFacetBucket,
  type CatalogFacetDistribution,
} from '@/lib/catalog-data';
import { openQuickBagDrawer } from '@/lib/storefront-actions';

const BODY_PROFILE_STORAGE_KEY = 'atelier_body_profile_v1';
// shortcut: 160-item client fallback hydrates full 93-SPU catalog in one request, upgrade to server-side paged BFF query if catalog exceeds 200 SPUs
const CLIENT_MASTER_CATALOG_LIMIT = 160;

const MENS_SIZE_GROUPS = [
  { group: 'Áo · Short · Boxer', codes: ['S', 'M', 'L', 'XL', 'XXL'] },
  {
    group: 'Lưng quần Jeans · Tây',
    codes: ['29', '30', '31', '32', '33', '34', '35', '36'],
  },
  {
    group: 'Giày & Dép Nam',
    codes: ['39', '40', '41', '42', '43', '44', '45', '40-41', '42-43', '44-45'],
  },
  {
    group: 'Nước hoa & Combo',
    codes: ['8ML', '50ML', 'COMBO_3', 'COMBO_5', 'FREESIZE'],
  },
] as const;

const ALL_CHILD_SUBCATEGORIES = YAME_CATEGORY_HIERARCHY.flatMap((parent) =>
  parent.children.map((child) => ({
    parentSlug: parent.slug,
    slug: child.slug,
    label: child.name,
  })),
);

const PARENT_LABEL_BY_SLUG = new Map<string, string>(
  YAME_CATEGORY_HIERARCHY.map((p) => [p.slug, p.name]),
);
const CHILD_LABEL_BY_SLUG = new Map<string, string>(
  ALL_CHILD_SUBCATEGORIES.map((c) => [c.slug, c.label]),
);
const DESIGN_LINE_LABEL_BY_SLUG = new Map<string, string>(
  YAME_DESIGN_LINES.map((l) => [l.slug, l.nameVi]),
);

const SORT_OPTIONS = [
  { value: '', label: 'Nổi bật nhất' },
  { value: 'newest', label: 'Mới mở bán (-20%)' },
  { value: 'bestseller', label: 'Bán chạy nhất' },
  { value: 'price_asc', label: 'Giá: Thấp → Cao' },
  { value: 'price_desc', label: 'Giá: Cao → Thấp' },
  { value: 'rating', label: 'Đánh giá cao' },
] as const;

type FacetPopoverKey =
  | 'category'
  | 'subType'
  | 'fit'
  | 'line'
  | 'price'
  | 'color';

function readSavedSize(): string | undefined {
  if (typeof window === 'undefined') return undefined;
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
    const s = window.sessionStorage.getItem('atelier_last_recommended_size');
    return s?.trim() ? s.trim().toUpperCase() : undefined;
  } catch {
    return undefined;
  }
}

function persistSavedSize(size: string): void {
  if (typeof window === 'undefined') return;
  const normalized = size.trim().toUpperCase();
  try {
    const prevRaw = window.localStorage.getItem(BODY_PROFILE_STORAGE_KEY);
    const prev = prevRaw
      ? (JSON.parse(prevRaw) as Record<string, unknown>)
      : {};
    const next = {
      ...prev,
      fitPreference: prev.fitPreference || 'TRUE_TO_SIZE',
      recommendedSize: normalized,
      updatedAt: Date.now(),
    };
    window.localStorage.setItem(BODY_PROFILE_STORAGE_KEY, JSON.stringify(next));
    window.sessionStorage.setItem('atelier_last_recommended_size', normalized);
    window.dispatchEvent(
      new CustomEvent('atelier:body-profile-updated', { detail: next }),
    );
  } catch {
    // Ignore storage quota errors
  }
}

function hasMatchingSize(
  product: ProductSpuDto,
  targetSize: string,
  requireStock = false,
): boolean {
  const want = targetSize.trim().toUpperCase();
  return product.variants.some((v) =>
    v.skus.some(
      (sku) =>
        sku.sizeCode.toUpperCase() === want && (!requireStock || sku.inStock),
    ),
  );
}

export interface YaMeCollectionClientProps {
  initialCategorySlug?: string;
  initialSubCategorySlug?: string;
  initialOccasionSlug?: string;
  initialSeasonSlug?: string;
  initialBrandSlug?: string;
  initialProductLineSlug?: string;
  initialBrands?: StorefrontBrandOverviewDto[];
  initialOccasions?: OccasionLookbookDto[];
  initialSeasons?: SeasonalCollectionDto[];
  headingTitle?: string;
  editorialDescription?: string;
  initialAllProducts?: ProductSpuDto[];
  initialProducts: ProductSpuDto[];
  initialTotal?: number;
  initialPage?: number;
  initialPageSize?: number;
  initialTotalPages?: number;
  initialFacets: CatalogFacetDistribution;
  initialFlashSales?: ActiveFlashSaleEventView[];
  initialSource: 'live-bff' | 'bff-unavailable';
  initialConnectionError?: string | null;
}

export function YaMeCollectionClient({
  initialCategorySlug,
  initialSubCategorySlug,
  initialOccasionSlug,
  initialSeasonSlug,
  initialBrandSlug,
  initialProductLineSlug,
  initialBrands = [],
  initialOccasions = [],
  initialSeasons = [],
  headingTitle,
  editorialDescription,
  initialAllProducts,
  initialProducts,
  initialTotal,
  initialPage = 1,
  initialPageSize = 12,
  initialFacets,
  initialFlashSales = [],
  initialSource,
  initialConnectionError = null,
}: YaMeCollectionClientProps) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const catalogTopRef = useRef<HTMLDivElement | null>(null);
  const filterBarRef = useRef<HTMLDivElement | null>(null);

  const q = searchParams.get('q') ?? '';
  const saleOnly = searchParams.get('sale') === '1';
  const station = (searchParams.get('station') ?? '').trim().toLowerCase();
  const categoryQuery =
    searchParams.get('category') ?? searchParams.get('categorySlug') ?? '';
  const activeCategorySlug = (
    station === 'thiet-yeu' ? '' : categoryQuery || initialCategorySlug || ''
  )
    .trim()
    .toLowerCase();

  const subCategoryQuery =
    searchParams.get('kieu') ??
    searchParams.get('style') ??
    searchParams.get('subCategory') ??
    searchParams.get('subCategorySlug') ??
    searchParams.get('subType') ??
    '';
  const activeSubCategorySlug = (
    subCategoryQuery ||
    initialSubCategorySlug ||
    ''
  )
    .trim()
    .toLowerCase();

  const brandQuery =
    searchParams.get('thuong-hieu') ?? searchParams.get('brandSlug') ?? '';
  const activeBrandSlug = (brandQuery || initialBrandSlug || '')
    .trim()
    .toLowerCase();

  const productLineQuery =
    searchParams.get('dong') ??
    searchParams.get('line') ??
    searchParams.get('productLineSlug') ??
    '';
  const activeProductLineSlug = resolveCanonicalYaMeLineSlug(
    productLineQuery || initialProductLineSlug || '',
  );

  const fitQuery =
    searchParams.get('fit') ??
    searchParams.get('fitCode') ??
    searchParams.get('fitType') ??
    '';
  const fitCode = fitQuery.trim().toUpperCase();

  const priceBucket = (searchParams.get('priceBucket') ?? '')
    .trim()
    .toLowerCase();
  const mySize = (searchParams.get('mySize') ?? '').trim().toUpperCase();
  const size = (searchParams.get('size') ?? '').trim().toUpperCase();
  const effectiveSize = mySize || size;
  const colorFamily = (searchParams.get('colorFamily') ?? '')
    .trim()
    .toLowerCase();
  const color = searchParams.get('color') ?? '';
  const occasion = (
    searchParams.get('occasion') ??
    initialOccasionSlug ??
    ''
  )
    .trim()
    .toLowerCase();
  const season = (searchParams.get('season') ?? initialSeasonSlug ?? '')
    .trim()
    .toLowerCase();
  const minPrice = searchParams.get('minPrice') ?? '';
  const maxPrice = searchParams.get('maxPrice') ?? '';
  const isTryonEnabled = searchParams.get('isTryonEnabled') ?? '';
  const isTryOnFilterActive = isTryonEnabled === 'true';
  const sort = searchParams.get('sort') ?? '';

  const pageParam = Number(searchParams.get('page') ?? String(initialPage));
  const currentPage =
    Number.isFinite(pageParam) && pageParam > 0 ? Math.floor(pageParam) : 1;
  const pageSizeParam = Number(
    searchParams.get('pageSize') ?? String(initialPageSize),
  );
  const currentPageSize =
    pageSizeParam === 24 || pageSizeParam === 48 ? pageSizeParam : 12;

  const seedMaster =
    initialAllProducts && initialAllProducts.length > 0
      ? initialAllProducts
      : initialProducts;

  const [openFacet, setOpenFacet] = useState<FacetPopoverKey | null>(null);
  const [desktopCols, setDesktopCols] = useState<3 | 4>(3);
  const [searchInput, setSearchInput] = useState(q);
  const [draftMinPrice, setDraftMinPrice] = useState(minPrice);
  const [draftMaxPrice, setDraftMaxPrice] = useState(maxPrice);
  const [allProducts, setAllProducts] = useState<ProductSpuDto[]>(seedMaster);
  const [brands, setBrands] =
    useState<StorefrontBrandOverviewDto[]>(initialBrands);
  const [facets, setFacets] = useState<CatalogFacetDistribution>(initialFacets);
  const [flashSales, setFlashSales] =
    useState<ActiveFlashSaleEventView[]>(initialFlashSales);
  const [loading, setLoading] = useState(false);
  const [dataSource, setDataSource] = useState<'live-bff' | 'bff-unavailable'>(
    initialSource,
  );
  const [connectionError, setConnectionError] = useState<string | null>(
    initialConnectionError,
  );
  const [savedSizeHint, setSavedSizeHint] = useState<string | undefined>(
    undefined,
  );

  useEffect(() => {
    if (initialAllProducts && initialAllProducts.length > 0) {
      setAllProducts(initialAllProducts);
      setDataSource(initialSource);
      setConnectionError(initialConnectionError);
    }
  }, [initialAllProducts, initialConnectionError, initialSource]);

  useEffect(() => {
    setSearchInput(q);
  }, [q]);

  useEffect(() => {
    setDraftMinPrice(minPrice);
    setDraftMaxPrice(maxPrice);
  }, [minPrice, maxPrice]);

  useEffect(() => {
    setSavedSizeHint(readSavedSize());
    const sync = () => setSavedSizeHint(readSavedSize());
    window.addEventListener('atelier:body-profile-updated', sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener('atelier:body-profile-updated', sync);
      window.removeEventListener('storage', sync);
    };
  }, []);

  useEffect(() => {
    if (!openFacet) return undefined;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (
        filterBarRef.current &&
        target &&
        !filterBarRef.current.contains(target)
      ) {
        setOpenFacet(null);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpenFacet(null);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [openFacet]);

  useEffect(() => {
    if (initialFlashSales.length > 0) return undefined;
    let cancelled = false;
    void apiFetch<unknown>('/bff/v1/storefront/flash-sales/active', {
      skipAuthRefresh: true,
      timeoutMs: 3500,
    }).then((res) => {
      if (!cancelled && res.ok && res.data) {
        const parsed = extractActiveFlashSales(res.data);
        if (parsed.length > 0) setFlashSales(parsed);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [initialFlashSales.length]);

  useEffect(() => {
    if (initialBrands.length > 0) return undefined;
    let cancelled = false;
    void apiFetch<unknown>('/bff/v1/storefront/brands', {
      skipAuthRefresh: true,
      timeoutMs: 3500,
    }).then((res) => {
      if (!cancelled && res.ok && res.data) {
        const parsed = unwrapStorefrontBrandsPayload(res.data);
        if (parsed.length > 0) setBrands(parsed);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [initialBrands.length]);

  const reloadMasterCatalog = useCallback(async () => {
    setLoading(true);
    const res = await apiFetch<unknown>(
      `/bff/v1/storefront/products?page=1&pageSize=${CLIENT_MASTER_CATALOG_LIMIT}`,
      { skipAuthRefresh: true },
    );
    if (res.ok && res.data) {
      const parsed = extractCatalogQueryResult(
        res.data,
        1,
        CLIENT_MASTER_CATALOG_LIMIT,
      );
      setAllProducts(parsed.items);
      setFacets(deriveFacetsFromProducts(parsed.items));
      setDataSource('live-bff');
      setConnectionError(null);
    } else {
      setDataSource('bff-unavailable');
      setConnectionError(
        res.error?.message ||
          'Không thể kết nối tới máy chủ danh mục sản phẩm (BFF). Vui lòng thử lại sau giây lát.',
      );
    }
    setLoading(false);
  }, []);

  const needsClientCatalogHydration =
    (!initialAllProducts || initialAllProducts.length === 0) &&
    initialSource !== 'bff-unavailable' &&
    Boolean(
      !initialTotal ||
        initialProducts.length === 0 ||
        initialProducts.length < initialTotal,
    );

  useEffect(() => {
    if (!needsClientCatalogHydration) return undefined;
    void reloadMasterCatalog();
    return undefined;
  }, [needsClientCatalogHydration, reloadMasterCatalog]);

  const flashLookup = useMemo(
    () => buildFlashSaleLookup(flashSales),
    [flashSales],
  );

  const occasionProductSlugs = useMemo(() => {
    if (!occasion) return undefined;
    return initialOccasions.find(
      (o) =>
        o.slug.toLowerCase() === occasion || o.key?.toLowerCase() === occasion,
    )?.productSlugs;
  }, [initialOccasions, occasion]);

  const seasonProductSlugs = useMemo(() => {
    if (!season) return undefined;
    return initialSeasons.find((s) => s.slug.toLowerCase() === season)
      ?.productSlugs;
  }, [initialSeasons, season]);

  const filteredProducts = useMemo(
    () =>
      filterStorefrontCatalogProducts(
        allProducts,
        {
          category: activeCategorySlug || undefined,
          subCategory: activeSubCategorySlug || undefined,
          productLine: activeProductLineSlug || undefined,
          brandSlug: activeBrandSlug || undefined,
          fitCode: fitCode || undefined,
          priceBucket: priceBucket || undefined,
          minPrice: minPrice || undefined,
          maxPrice: maxPrice || undefined,
          size: size || undefined,
          mySize: mySize || undefined,
          colorFamily: colorFamily || undefined,
          color: color || undefined,
          occasion: occasion || undefined,
          occasionProductSlugs,
          season: season || undefined,
          seasonProductSlugs,
          saleOnly,
          isTryonEnabled: isTryOnFilterActive,
          q: q || undefined,
          sort: sort || undefined,
        },
        flashLookup,
      ),
    [
      allProducts,
      activeCategorySlug,
      activeSubCategorySlug,
      activeProductLineSlug,
      activeBrandSlug,
      fitCode,
      priceBucket,
      minPrice,
      maxPrice,
      size,
      mySize,
      colorFamily,
      color,
      occasion,
      occasionProductSlugs,
      season,
      seasonProductSlugs,
      saleOnly,
      isTryOnFilterActive,
      q,
      sort,
      flashLookup,
    ],
  );

  const totalCount = filteredProducts.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / currentPageSize));
  const clampedPage = Math.min(currentPage, totalPages);
  const visibleProducts = useMemo(
    () =>
      filteredProducts.slice(
        (clampedPage - 1) * currentPageSize,
        clampedPage * currentPageSize,
      ),
    [clampedPage, currentPageSize, filteredProducts],
  );

  const updateFilters = useCallback(
    (patch: Record<string, string>, resetPage = true, forceRootBase = false) => {
      const next = new URLSearchParams(searchParams.toString());
      for (const [key, value] of Object.entries(patch)) {
        const trimmed = value.trim();
        if (trimmed) next.set(key, trimmed);
        else next.delete(key);
      }
      if (resetPage && !('page' in patch)) next.delete('page');
      const routeSlug = forceRootBase
        ? ''
        : initialCategorySlug ||
          initialSubCategorySlug ||
          initialProductLineSlug ||
          initialOccasionSlug ||
          initialSeasonSlug;
      const base = routeSlug ? `/bo-suu-tap/${routeSlug}` : '/bo-suu-tap';
      const qs = next.toString();
      router.replace(qs ? `${base}?${qs}` : base, { scroll: false });
    },
    [
      initialCategorySlug,
      initialOccasionSlug,
      initialProductLineSlug,
      initialSeasonSlug,
      initialSubCategorySlug,
      router,
      searchParams,
    ],
  );

  useEffect(() => {
    if (!loading && currentPage > totalPages && totalPages >= 1) {
      updateFilters({ page: totalPages > 1 ? String(totalPages) : '' }, false);
    }
  }, [currentPage, loading, totalPages, updateFilters]);

  const categoryOptions = useMemo<readonly CatalogFacetBucket[]>(() => {
    return YAME_CATEGORY_HIERARCHY.map((parent) => {
      const liveCount =
        allProducts.length > 0
          ? allProducts.filter((p) => productMatchesCategorySlug(p, parent.slug))
              .length
          : (facets.categories.find((c) => c.slug === parent.slug)?.count ?? 0);
      return {
        slug: parent.slug,
        label: parent.name,
        count: liveCount,
      };
    });
  }, [allProducts, facets.categories]);

  const subCategoryOptions = useMemo(() => {
    const allowedSlugs = activeCategorySlug
      ? new Set(expandYaMeCategoryFilterSlugs(activeCategorySlug))
      : null;
    const base = allowedSlugs
      ? ALL_CHILD_SUBCATEGORIES.filter((c) => allowedSlugs.has(c.slug))
      : ALL_CHILD_SUBCATEGORIES;
    return base.map((child) => ({
      ...child,
      count:
        allProducts.length > 0
          ? allProducts.filter((p) => productMatchesCategorySlug(p, child.slug))
              .length
          : 0,
    }));
  }, [activeCategorySlug, allProducts]);

  const fitCountMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const code of YAME_CANONICAL_FIT_CODES) {
      map.set(
        code,
        allProducts.filter((p) => normalizeYaMeFitType(p.fitType) === code)
          .length,
      );
    }
    return map;
  }, [allProducts]);

  const priceBucketCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const preset of YAME_PRICE_BUCKETS) {
      map.set(
        preset.id,
        allProducts.filter((p) => {
          const fl = findFlashSaleForProduct(p, flashLookup);
          return matchesYaMePriceBucket(
            fl?.flashPriceVnd ?? p.minPriceVnd,
            preset.id,
          );
        }).length,
      );
    }
    return map;
  }, [allProducts, flashLookup]);

  const colorSwatches = useMemo<CatalogColorFamilyBucket[]>(() => {
    const bySlug = new Map<string, CatalogColorFamilyBucket>();
    if (allProducts.length > 0) {
      for (const entry of COLOR_FAMILY_CATALOG) {
        const count = allProducts.filter((p) =>
          matchesColorFamily(p, entry.slug),
        ).length;
        if (count > 0 || colorFamily === entry.slug) {
          bySlug.set(entry.slug, {
            slug: entry.slug,
            label: entry.label,
            hex: entry.hex,
            count,
          });
        }
      }
    } else {
      const source =
        facets.colorFamilies.length > 0
          ? facets.colorFamilies
          : COLOR_FAMILY_CATALOG.map((c) => ({
              slug: c.slug,
              label: c.label,
              hex: c.hex,
              count: 0,
            }));
      for (const bucket of source) {
        const canonical = normalizeColorFamily(bucket.slug || bucket.label);
        const existing = bySlug.get(canonical.slug);
        bySlug.set(canonical.slug, {
          slug: canonical.slug,
          label: canonical.label,
          hex: bucket.hex || canonical.hex,
          count: (existing?.count ?? 0) + bucket.count,
        });
      }
    }
    if (colorFamily && !bySlug.has(colorFamily)) {
      const match =
        COLOR_FAMILY_CATALOG.find((c) => c.slug === colorFamily) ??
        normalizeColorFamily(colorFamily);
      bySlug.set(match.slug, {
        slug: match.slug,
        label: match.label,
        hex: match.hex,
        count: 0,
      });
    }
    return Array.from(bySlug.values()).sort(
      (a, b) => b.count - a.count || a.label.localeCompare(b.label, 'vi'),
    );
  }, [allProducts, colorFamily, facets.colorFamilies]);

  const activeBrandOverview = useMemo(
    () =>
      brands.find(
        (b) =>
          b.brand.slug.toLowerCase() === activeBrandSlug ||
          (isPrimaryStoreBrandSlug(activeBrandSlug) &&
            isPrimaryStoreBrandSlug(b.brand.slug)),
      ) ?? null,
    [activeBrandSlug, brands],
  );

  const designLineOptions = useMemo(() => {
    const sourceOverviews = activeBrandOverview ? [activeBrandOverview] : brands;
    const bffByCanonical = new Map<
      string,
      { brandSlug: string; nameVi: string; count?: number }
    >();
    for (const overview of sourceOverviews) {
      for (const line of overview.lines ?? []) {
        if (line.status !== BrandProductLineStatus.ACTIVE) continue;
        const canonical = resolveCanonicalYaMeLineSlug(line.slug);
        if (!canonical || bffByCanonical.has(canonical)) continue;
        bffByCanonical.set(canonical, {
          brandSlug: overview.brand.slug,
          nameVi: line.nameVi,
          count: line.publishedProductCount,
        });
      }
    }

    return YAME_DESIGN_LINES.map((canonicalLine) => {
      const bffEntry = bffByCanonical.get(canonicalLine.slug);
      const liveCount =
        allProducts.length > 0
          ? allProducts.filter(
              (p) =>
                resolveCanonicalYaMeLineSlug(p.productLineSlug) ===
                canonicalLine.slug,
            ).length
          : (bffEntry?.count ?? 0);
      return {
        slug: canonicalLine.slug,
        label: bffEntry?.nameVi || canonicalLine.nameVi,
        brandSlug: bffEntry?.brandSlug ?? '',
        count: liveCount,
      };
    });
  }, [activeBrandOverview, allProducts, brands]);

  const activeHeading =
    (saleOnly &&
    !activeCategorySlug &&
    !activeSubCategorySlug &&
    !activeProductLineSlug
      ? 'Khuyến Mãi & Sale Đồ Nam'
      : null) ||
    (activeSubCategorySlug
      ? CHILD_LABEL_BY_SLUG.get(activeSubCategorySlug)
      : null) ||
    (activeProductLineSlug
      ? DESIGN_LINE_LABEL_BY_SLUG.get(activeProductLineSlug) ||
        designLineOptions.find((l) => l.slug === activeProductLineSlug)?.label
      : null) ||
    (activeCategorySlug
      ? PARENT_LABEL_BY_SLUG.get(activeCategorySlug) ||
        categoryOptions.find((c) => c.slug === activeCategorySlug)?.label
      : null) ||
    (priceBucket === 'lt50k' ? 'Phụ Kiện Ghép Đơn Dưới 50.000₫' : null) ||
    activeBrandOverview?.brand.name ||
    headingTitle ||
    'Tất Cả Thiết Kế Nam';

  const categorySelectedCount =
    (activeCategorySlug ? 1 : 0) +
    (saleOnly ? 1 : 0) +
    (isTryOnFilterActive ? 1 : 0);
  const subTypeSelectedCount =
    (activeSubCategorySlug ? 1 : 0) + (effectiveSize ? 1 : 0);
  const fitSelectedCount = fitCode ? 1 : 0;
  const lineSelectedCount =
    (activeProductLineSlug ? 1 : 0) +
    (activeBrandSlug && !activeProductLineSlug ? 1 : 0) +
    (occasion ? 1 : 0) +
    (season ? 1 : 0);
  const priceSelectedCount = priceBucket || minPrice || maxPrice ? 1 : 0;
  const colorSelectedCount = colorFamily || color ? 1 : 0;

  const clearSubCategoryPatch = {
    kieu: '',
    style: '',
    subCategory: '',
    subCategorySlug: '',
    subType: '',
  };

  const activeChips = useMemo(() => {
    const chips: Array<{ id: string; label: string; clear: () => void }> = [];
    if (q) {
      chips.push({
        id: 'q',
        label: `Tìm kiếm: “${q}”`,
        clear: () => updateFilters({ q: '' }),
      });
    }
    if (saleOnly) {
      chips.push({
        id: 'sale',
        label: 'Đang giảm giá',
        clear: () => updateFilters({ sale: '' }),
      });
    }
    if (activeCategorySlug) {
      const catLabel =
        PARENT_LABEL_BY_SLUG.get(activeCategorySlug) ||
        categoryOptions.find((c) => c.slug === activeCategorySlug)?.label ||
        activeCategorySlug;
      chips.push({
        id: 'category',
        label: `Chủng loại: ${catLabel}`,
        clear: () =>
          updateFilters(
            { category: '', categorySlug: '', station: '' },
            true,
            true,
          ),
      });
    }
    if (activeSubCategorySlug) {
      const stLabel =
        CHILD_LABEL_BY_SLUG.get(activeSubCategorySlug) ||
        PARENT_LABEL_BY_SLUG.get(activeSubCategorySlug) ||
        activeSubCategorySlug;
      chips.push({
        id: 'subCategory',
        label: `Kiểu: ${stLabel}`,
        clear: () =>
          updateFilters(
            {
              kieu: '',
              style: '',
              subCategory: '',
              subCategorySlug: '',
              subType: '',
            },
            true,
            true,
          ),
      });
    }
    if (fitCode) {
      const norm = normalizeYaMeFitType(fitCode);
      chips.push({
        id: 'fitCode',
        label: `Dáng: ${YAME_FIT_LABELS_VI[norm]}`,
        clear: () => updateFilters({ fit: '', fitCode: '', fitType: '' }),
      });
    }
    if (activeProductLineSlug) {
      const lineLabel =
        DESIGN_LINE_LABEL_BY_SLUG.get(activeProductLineSlug) ||
        designLineOptions.find((l) => l.slug === activeProductLineSlug)
          ?.label ||
        activeProductLineSlug;
      chips.push({
        id: 'line',
        label: `Dòng: ${lineLabel}`,
        clear: () =>
          updateFilters(
            { dong: '', line: '', productLineSlug: '' },
            true,
            true,
          ),
      });
    } else if (activeBrandSlug) {
      const brandLabel = activeBrandOverview?.brand.name || activeBrandSlug;
      chips.push({
        id: 'brand',
        label: `Thương hiệu: ${brandLabel}`,
        clear: () => updateFilters({ 'thuong-hieu': '', brandSlug: '' }),
      });
    }
    if (effectiveSize) {
      chips.push({
        id: 'size',
        label: mySize ? `Size của tôi: ${mySize}` : `Size: ${effectiveSize}`,
        clear: () => updateFilters({ size: '', mySize: '' }),
      });
    }
    if (priceBucket) {
      const normBucket = priceBucket.replace(/_/g, '-');
      const bLabel =
        YAME_PRICE_BUCKETS.find((b) => b.id === normBucket)?.label ||
        priceBucket;
      chips.push({
        id: 'priceBucket',
        label: `Khoảng giá: ${bLabel}`,
        clear: () =>
          updateFilters({ priceBucket: '', minPrice: '', maxPrice: '' }),
      });
    } else if (minPrice || maxPrice) {
      const minText = minPrice ? FORMAT_VND(Number(minPrice)) : '0₫';
      const maxText = maxPrice ? FORMAT_VND(Number(maxPrice)) : 'trở lên';
      chips.push({
        id: 'price',
        label: maxPrice
          ? `Giá: ${minText} – ${maxText}`
          : `Giá: từ ${minText}`,
        clear: () => updateFilters({ minPrice: '', maxPrice: '' }),
      });
    }
    if (colorFamily || color) {
      const colorLabel =
        colorSwatches.find((c) => c.slug === colorFamily)?.label ||
        color ||
        colorFamily;
      chips.push({
        id: 'color',
        label: `Màu sắc: ${colorLabel}`,
        clear: () => updateFilters({ colorFamily: '', color: '' }),
      });
    }
    if (isTryOnFilterActive) {
      chips.push({
        id: 'tryon',
        label: 'Hỗ trợ Thử đồ 3D',
        clear: () => updateFilters({ isTryonEnabled: '' }),
      });
    }
    return chips;
  }, [
    q,
    saleOnly,
    activeCategorySlug,
    categoryOptions,
    activeSubCategorySlug,
    fitCode,
    activeProductLineSlug,
    designLineOptions,
    activeBrandSlug,
    activeBrandOverview,
    effectiveSize,
    mySize,
    priceBucket,
    minPrice,
    maxPrice,
    colorFamily,
    color,
    colorSwatches,
    isTryOnFilterActive,
    updateFilters,
  ]);

  const handleClearAllFilters = () => {
    setOpenFacet(null);
    router.replace('/bo-suu-tap', { scroll: false });
  };

  const toggleFacet = (key: FacetPopoverKey) =>
    setOpenFacet((prev) => (prev === key ? null : key));

  return (
    <div
      ref={catalogTopRef}
      className="min-h-[65vh] bg-[#FCFCFC] text-[#202020]"
    >
      <div className="page-width mx-auto max-w-[1200px] px-5 py-8 lg:px-[50px]">
        <nav
          aria-label="Breadcrumb"
          className="flex flex-wrap items-center gap-2 text-[14px] text-[#121212]"
        >
          <Link href="/" className="transition-colors hover:underline">
            Trang chủ
          </Link>
          <span aria-hidden="true" className="text-[#777777]">
            ›
          </span>
          {activeCategorySlug ||
          activeSubCategorySlug ||
          activeProductLineSlug ||
          saleOnly ? (
            <>
              <Link
                href="/bo-suu-tap"
                className="transition-colors hover:underline"
              >
                Bộ sưu tập Nam
              </Link>
              <span aria-hidden="true" className="text-[#777777]">
                ›
              </span>
              <span className="text-[#121212]">{activeHeading}</span>
            </>
          ) : (
            <span className="text-[#121212]">{activeHeading}</span>
          )}
        </nav>

        <div className="mt-2 mb-6 flex flex-col justify-between gap-4 md:flex-row md:items-end">
          <div>
            <h1 className="font-[family-name:var(--yame-serif,Georgia,serif)] text-[32px] leading-tight font-normal text-[#000000] sm:text-[40px]">
              {activeHeading}
            </h1>
            {q ? (
              <p className="mt-1.5 text-[13px] text-[#666666]">
                Kết quả tìm kiếm cho từ khóa{' '}
                <strong className="font-medium text-[#202020]">“{q}”</strong>
              </p>
            ) : null}
          </div>

          <form
            onSubmit={(event) => {
              event.preventDefault();
              const nextQ = searchInput.trim();
              updateFilters({ q: nextQ });
              if (nextQ) void emitPixelEvent({ eventName: 'Search' });
            }}
            className="flex w-full max-w-[440px] items-stretch"
          >
            <input
              type="search"
              data-testid="plp-search-input"
              value={searchInput}
              onChange={(event) => {
                const val = event.target.value;
                setSearchInput(val);
                if (val === '' && q !== '') updateFilters({ q: '' });
              }}
              placeholder="Tìm áo thun, sơ mi, quần jeans, giày, nước hoa..."
              className="h-[45px] flex-1 rounded-none border border-[#202020]/55 bg-[#FFFFFF] px-3.5 text-[13px] text-[#202020] placeholder:text-[#888888] outline-none focus:border-[#000000]"
            />
            <button
              type="submit"
              data-testid="plp-search-submit"
              aria-label="Tìm kiếm thiết kế nam"
              className="h-[45px] cursor-pointer rounded-none bg-[#1C2024] px-4 text-[13px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#000000]"
            >
              Tìm
            </button>
          </form>
        </div>

        {/* YaMe 6-Facet Horizontal Filter & Sort Bar */}
        <div
          ref={filterBarRef}
          data-testid="yame-collection-filter-bar"
          className="relative z-30 border-y border-[#EEEEEE] py-3.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2.5">
              <span className="text-[13px] font-medium text-[#202020]">
                Bộ lọc:
              </span>

              {/* Facet 1: Chủng loại (10 Parent Categories) */}
              <div className="relative">
                <button
                  type="button"
                  data-testid="facet-trigger-category"
                  aria-expanded={openFacet === 'category'}
                  onClick={() => toggleFacet('category')}
                  className="inline-flex cursor-pointer items-center gap-1 text-[13px] text-[#202020] hover:text-[#000000]"
                >
                  <span
                    className={
                      categorySelectedCount > 0
                        ? 'font-semibold underline underline-offset-4'
                        : ''
                    }
                  >
                    Chủng loại
                    {categorySelectedCount > 0
                      ? ` (${categorySelectedCount})`
                      : ''}
                  </span>
                  <span aria-hidden="true" className="text-[10px]">
                    ▾
                  </span>
                </button>

                {openFacet === 'category' ? (
                  <div className="absolute top-full left-0 z-40 mt-3 w-[310px] rounded-none border border-[#E5E5E5] bg-[#FFFFFF] p-4 shadow-[0_10px_30px_rgba(0,0,0,0.06)]">
                    <div className="mb-3 flex items-center justify-between border-b border-[#EEEEEE] pb-2.5 text-[13px]">
                      <span className="text-[#666666] tabular-nums">
                        Đã chọn {categorySelectedCount}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          updateFilters(
                            {
                              category: '',
                              categorySlug: '',
                              sale: '',
                              isTryonEnabled: '',
                              station: '',
                            },
                            true,
                            true,
                          )
                        }
                        className="cursor-pointer text-[#202020] underline underline-offset-4 hover:text-[#000000]"
                      >
                        Đặt lại
                      </button>
                    </div>
                    <div className="max-h-64 space-y-2 overflow-y-auto pr-1">
                      {categoryOptions.map((cat) => {
                        const checked = activeCategorySlug === cat.slug;
                        return (
                          <label
                            key={cat.slug}
                            className="flex cursor-pointer items-center justify-between gap-2 py-0.5 text-[13px] text-[#202020]"
                          >
                            <span className="flex items-center gap-2.5">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => {
                                  const nextCat = checked ? '' : cat.slug;
                                  const shouldClearSub =
                                    Boolean(nextCat) &&
                                    Boolean(activeSubCategorySlug) &&
                                    !expandYaMeCategoryFilterSlugs(
                                      nextCat,
                                    ).includes(activeSubCategorySlug);
                                  updateFilters(
                                    {
                                      category: nextCat,
                                      categorySlug: '',
                                      station: '',
                                      ...(shouldClearSub
                                        ? clearSubCategoryPatch
                                        : {}),
                                    },
                                    true,
                                    true,
                                  );
                                }}
                                className="h-4 w-4 rounded-none border-[#CCCCCC] accent-[#1C2024]"
                              />
                              <span>{cat.label}</span>
                            </span>
                            {cat.count > 0 ? (
                              <span className="text-[12px] text-[#888888] tabular-nums">
                                ({cat.count})
                              </span>
                            ) : null}
                          </label>
                        );
                      })}
                      <div className="mt-2 space-y-2 border-t border-[#EEEEEE] pt-2.5">
                        <label className="flex cursor-pointer items-center gap-2.5 py-0.5 text-[13px] text-[#202020]">
                          <input
                            type="checkbox"
                            checked={saleOnly}
                            onChange={() =>
                              updateFilters({ sale: saleOnly ? '' : '1' })
                            }
                            className="h-4 w-4 rounded-none border-[#CCCCCC] accent-[#1C2024]"
                          />
                          <span>Đang ưu đãi / Mở bán -20%</span>
                        </label>
                        <label className="flex cursor-pointer items-center gap-2.5 py-0.5 text-[13px] text-[#202020]">
                          <input
                            type="checkbox"
                            data-testid="plp-filter-tryon"
                            checked={isTryOnFilterActive}
                            onChange={() =>
                              updateFilters({
                                isTryonEnabled: isTryOnFilterActive
                                  ? ''
                                  : 'true',
                              })
                            }
                            className="h-4 w-4 rounded-none border-[#CCCCCC] accent-[#1C2024]"
                          />
                          <span>Hỗ trợ Thử đồ 3D (Áo/Quần)</span>
                        </label>
                      </div>
                    </div>
                  </div>
                ) : null}
              </div>

              {/* Facet 2: Kiểu sản phẩm (29 Canonical Child Sub-Categories) & Thang Size */}
              <div className="relative">
                <button
                  type="button"
                  data-testid="facet-trigger-subtype"
                  aria-expanded={openFacet === 'subType'}
                  onClick={() => toggleFacet('subType')}
                  className="inline-flex cursor-pointer items-center gap-1 text-[13px] text-[#202020] hover:text-[#000000]"
                >
                  <span
                    className={
                      subTypeSelectedCount > 0
                        ? 'font-semibold underline underline-offset-4'
                        : ''
                    }
                  >
                    Kiểu sản phẩm
                    {subTypeSelectedCount > 0
                      ? ` (${subTypeSelectedCount})`
                      : ''}
                  </span>
                  <span aria-hidden="true" className="text-[10px]">
                    ▾
                  </span>
                </button>

                {openFacet === 'subType' ? (
                  <div className="absolute top-full left-0 z-40 mt-3 w-[350px] rounded-none border border-[#E5E5E5] bg-[#FFFFFF] p-4 shadow-[0_10px_30px_rgba(0,0,0,0.06)]">
                    <div className="mb-3 flex items-center justify-between border-b border-[#EEEEEE] pb-2.5 text-[13px]">
                      <span className="text-[#666666] tabular-nums">
                        Đã chọn {subTypeSelectedCount}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          updateFilters(
                            {
                              ...clearSubCategoryPatch,
                              size: '',
                              mySize: '',
                            },
                            true,
                            true,
                          )
                        }
                        className="cursor-pointer text-[#202020] underline underline-offset-4 hover:text-[#000000]"
                      >
                        Đặt lại
                      </button>
                    </div>

                    <div className="max-h-80 space-y-3 overflow-y-auto pr-1">
                      <div className="space-y-1.5">
                        <p className="text-[11px] font-semibold uppercase tracking-[0.1em] text-[#888888]">
                          Kiểu thiết kế Nam
                        </p>
                        {subCategoryOptions.map((opt) => {
                          const checked = activeSubCategorySlug === opt.slug;
                          return (
                            <label
                              key={opt.slug}
                              className="flex cursor-pointer items-center justify-between gap-2 py-0.5 text-[13px] text-[#202020]"
                            >
                              <span className="flex items-center gap-2.5">
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() =>
                                    updateFilters(
                                      {
                                        ...clearSubCategoryPatch,
                                        kieu: checked ? '' : opt.slug,
                                      },
                                      true,
                                      true,
                                    )
                                  }
                                  className="h-4 w-4 rounded-none border-[#CCCCCC] accent-[#1C2024]"
                                />
                                <span>{opt.label}</span>
                              </span>
                              {opt.count > 0 ? (
                                <span className="text-[12px] text-[#888888] tabular-nums">
                                  ({opt.count})
                                </span>
                              ) : null}
                            </label>
                          );
                        })}
                      </div>

                      {MENS_SIZE_GROUPS.map((grp) => (
                        <div
                          key={grp.group}
                          className="border-t border-[#EEEEEE] pt-2.5"
                        >
                          <p className="mb-2 text-[11px] font-semibold uppercase tracking-[0.1em] text-[#888888]">
                            Size {grp.group}
                          </p>
                          <div className="flex flex-wrap gap-1.5">
                            {grp.codes.map((code) => {
                              const selected = effectiveSize === code;
                              return (
                                <button
                                  key={code}
                                  type="button"
                                  aria-pressed={selected}
                                  onClick={() => {
                                    if (selected) {
                                      updateFilters({ size: '', mySize: '' });
                                    } else {
                                      persistSavedSize(code);
                                      setSavedSizeHint(code);
                                      updateFilters({ size: code, mySize: '' });
                                    }
                                  }}
                                  className={`h-8 min-w-[42px] cursor-pointer rounded-none border px-2 text-[12px] font-medium tabular-nums transition-colors ${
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
                      ))}

                      {savedSizeHint ? (
                        <label className="flex cursor-pointer items-center gap-2 border-t border-[#EEEEEE] pt-2.5 text-[12px] text-[#202020]">
                          <input
                            type="checkbox"
                            checked={Boolean(mySize)}
                            onChange={() =>
                              updateFilters({
                                mySize: mySize ? '' : savedSizeHint,
                                size: '',
                              })
                            }
                            className="h-4 w-4 rounded-none border-[#CCCCCC] accent-[#1C2024]"
                          />
                          <span>
                            Chỉ hiện mẫu còn kho Size của tôi ({savedSizeHint})
                          </span>
                        </label>
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </div>

              {/* Facet 3: Dáng F1–F5 */}
              <div className="relative">
                <button
                  type="button"
                  data-testid="facet-trigger-fit"
                  aria-expanded={openFacet === 'fit'}
                  onClick={() => toggleFacet('fit')}
                  className="inline-flex cursor-pointer items-center gap-1 text-[13px] text-[#202020] hover:text-[#000000]"
                >
                  <span
                    className={
                      fitSelectedCount > 0
                        ? 'font-semibold underline underline-offset-4'
                        : ''
                    }
                  >
                    Dáng F1–F5
                    {fitCode
                      ? ` (${normalizeYaMeFitType(fitCode).split('_')[0]})`
                      : ''}
                  </span>
                  <span aria-hidden="true" className="text-[10px]">
                    ▾
                  </span>
                </button>

                {openFacet === 'fit' ? (
                  <div className="absolute top-full left-0 z-40 mt-3 w-[320px] rounded-none border border-[#E5E5E5] bg-[#FFFFFF] p-4 shadow-[0_10px_30px_rgba(0,0,0,0.06)]">
                    <div className="mb-3 flex items-center justify-between border-b border-[#EEEEEE] pb-2.5 text-[13px]">
                      <span className="text-[#666666] tabular-nums">
                        Đã chọn {fitSelectedCount}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          updateFilters({ fit: '', fitCode: '', fitType: '' })
                        }
                        className="cursor-pointer text-[#202020] underline underline-offset-4 hover:text-[#000000]"
                      >
                        Đặt lại
                      </button>
                    </div>
                    <div className="space-y-2">
                      {YAME_CANONICAL_FIT_CODES.map((code) => {
                        const checked =
                          Boolean(fitCode) &&
                          normalizeYaMeFitType(fitCode) === code;
                        const count = fitCountMap.get(code) ?? 0;
                        return (
                          <label
                            key={code}
                            className="flex cursor-pointer items-center justify-between gap-2 py-0.5 text-[13px] text-[#202020]"
                          >
                            <span className="flex items-center gap-2.5">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() =>
                                  updateFilters({
                                    fit: '',
                                    fitType: '',
                                    fitCode: checked ? '' : code,
                                  })
                                }
                                className="h-4 w-4 rounded-none border-[#CCCCCC] accent-[#1C2024]"
                              />
                              <span>{YAME_FIT_LABELS_VI[code]}</span>
                            </span>
                            {count > 0 ? (
                              <span className="text-[12px] text-[#888888] tabular-nums">
                                ({count})
                              </span>
                            ) : null}
                          </label>
                        );
                      })}
                    </div>
                  </div>
                ) : null}
              </div>

              {/* Facet 4: Dòng sản phẩm (All 7 Canonical YaMe Design Lines) */}
              <div className="relative">
                <button
                  type="button"
                  data-testid="facet-trigger-line"
                  aria-expanded={openFacet === 'line'}
                  onClick={() => toggleFacet('line')}
                  className="inline-flex cursor-pointer items-center gap-1 text-[13px] text-[#202020] hover:text-[#000000]"
                >
                  <span
                    className={
                      lineSelectedCount > 0
                        ? 'font-semibold underline underline-offset-4'
                        : ''
                    }
                  >
                    Dòng sản phẩm
                    {lineSelectedCount > 0 ? ` (${lineSelectedCount})` : ''}
                  </span>
                  <span aria-hidden="true" className="text-[10px]">
                    ▾
                  </span>
                </button>

                {openFacet === 'line' ? (
                  <div className="absolute top-full left-0 z-40 mt-3 w-[325px] rounded-none border border-[#E5E5E5] bg-[#FFFFFF] p-4 shadow-[0_10px_30px_rgba(0,0,0,0.06)]">
                    <div className="mb-3 flex items-center justify-between border-b border-[#EEEEEE] pb-2.5 text-[13px]">
                      <span className="text-[#666666] tabular-nums">
                        Đã chọn {lineSelectedCount}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          updateFilters(
                            {
                              'thuong-hieu': '',
                              brandSlug: '',
                              dong: '',
                              line: '',
                              productLineSlug: '',
                              occasion: '',
                              season: '',
                            },
                            true,
                            true,
                          )
                        }
                        className="cursor-pointer text-[#202020] underline underline-offset-4 hover:text-[#000000]"
                      >
                        Đặt lại
                      </button>
                    </div>

                    <div className="max-h-72 space-y-2 overflow-y-auto pr-1">
                      {designLineOptions.map((ln) => {
                        const checked = activeProductLineSlug === ln.slug;
                        return (
                          <label
                            key={ln.slug}
                            className="flex cursor-pointer items-center justify-between gap-2 py-0.5 text-[13px] text-[#202020]"
                          >
                            <span className="flex items-center gap-2.5">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() =>
                                  updateFilters(
                                    {
                                      'thuong-hieu': checked
                                        ? ''
                                        : ln.brandSlug,
                                      brandSlug: '',
                                      dong: checked ? '' : ln.slug,
                                      line: '',
                                      productLineSlug: '',
                                    },
                                    true,
                                    true,
                                  )
                                }
                                className="h-4 w-4 rounded-none border-[#CCCCCC] accent-[#1C2024]"
                              />
                              <span>{ln.label}</span>
                            </span>
                            {ln.count > 0 ? (
                              <span className="text-[12px] text-[#888888] tabular-nums">
                                ({ln.count})
                              </span>
                            ) : null}
                          </label>
                        );
                      })}
                    </div>
                  </div>
                ) : null}
              </div>

              {/* Facet 5: Khoảng giá (<50K..>400K) */}
              <div className="relative">
                <button
                  type="button"
                  data-testid="facet-trigger-price"
                  aria-expanded={openFacet === 'price'}
                  onClick={() => toggleFacet('price')}
                  className="inline-flex cursor-pointer items-center gap-1 text-[13px] text-[#202020] hover:text-[#000000]"
                >
                  <span
                    className={
                      priceSelectedCount > 0
                        ? 'font-semibold underline underline-offset-4'
                        : ''
                    }
                  >
                    Khoảng giá
                    {priceSelectedCount > 0 ? ` (${priceSelectedCount})` : ''}
                  </span>
                  <span aria-hidden="true" className="text-[10px]">
                    ▾
                  </span>
                </button>

                {openFacet === 'price' ? (
                  <div className="absolute top-full left-0 z-40 mt-3 w-[310px] rounded-none border border-[#E5E5E5] bg-[#FFFFFF] p-4 shadow-[0_10px_30px_rgba(0,0,0,0.06)]">
                    <div className="mb-3 flex items-center justify-between border-b border-[#EEEEEE] pb-2.5 text-[13px]">
                      <span className="text-[#666666] tabular-nums">
                        Đã chọn {priceSelectedCount}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setDraftMinPrice('');
                          setDraftMaxPrice('');
                          updateFilters({
                            priceBucket: '',
                            minPrice: '',
                            maxPrice: '',
                          });
                        }}
                        className="cursor-pointer text-[#202020] underline underline-offset-4 hover:text-[#000000]"
                      >
                        Đặt lại
                      </button>
                    </div>

                    <div className="space-y-2">
                      {YAME_PRICE_BUCKETS.map((preset) => {
                        const normBucket = priceBucket.replace(/_/g, '-');
                        const checked =
                          normBucket === preset.id ||
                          (!priceBucket &&
                            minPrice === preset.min &&
                            maxPrice === preset.max &&
                            Boolean(minPrice || maxPrice));
                        const count = priceBucketCounts.get(preset.id) ?? 0;
                        return (
                          <label
                            key={preset.id}
                            className="flex cursor-pointer items-center justify-between gap-2 py-0.5 text-[13px] text-[#202020]"
                          >
                            <span className="flex items-center gap-2.5">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() =>
                                  updateFilters({
                                    priceBucket: checked ? '' : preset.id,
                                    minPrice: '',
                                    maxPrice: '',
                                  })
                                }
                                className="h-4 w-4 rounded-none border-[#CCCCCC] accent-[#1C2024]"
                              />
                              <span className="tabular-nums">
                                {preset.label}
                              </span>
                            </span>
                            {count > 0 ? (
                              <span className="text-[12px] text-[#888888] tabular-nums">
                                ({count})
                              </span>
                            ) : null}
                          </label>
                        );
                      })}
                    </div>

                    <div className="mt-3 border-t border-[#EEEEEE] pt-3">
                      <div className="grid grid-cols-2 gap-2">
                        <input
                          type="number"
                          min={0}
                          step={50000}
                          value={draftMinPrice}
                          onChange={(e) => setDraftMinPrice(e.target.value)}
                          placeholder="Từ (₫)"
                          aria-label="Giá tối thiểu"
                          className="h-9 w-full rounded-none border border-[#DDDDDD] bg-[#FFFFFF] px-2.5 text-[12px] text-[#202020] tabular-nums outline-none focus:border-[#000000]"
                        />
                        <input
                          type="number"
                          min={0}
                          step={50000}
                          value={draftMaxPrice}
                          onChange={(e) => setDraftMaxPrice(e.target.value)}
                          placeholder="Đến (₫)"
                          aria-label="Giá tối đa"
                          className="h-9 w-full rounded-none border border-[#DDDDDD] bg-[#FFFFFF] px-2.5 text-[12px] text-[#202020] tabular-nums outline-none focus:border-[#000000]"
                        />
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          updateFilters({
                            priceBucket: '',
                            minPrice: draftMinPrice,
                            maxPrice: draftMaxPrice,
                          });
                          setOpenFacet(null);
                        }}
                        className="mt-2.5 h-9 w-full cursor-pointer rounded-none bg-[#1C2024] text-[12px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#000000]"
                      >
                        Áp dụng khoảng giá
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>

              {/* Facet 6: Màu sắc */}
              <div className="relative">
                <button
                  type="button"
                  data-testid="facet-trigger-color"
                  aria-expanded={openFacet === 'color'}
                  onClick={() => toggleFacet('color')}
                  className="inline-flex cursor-pointer items-center gap-1 text-[13px] text-[#202020] hover:text-[#000000]"
                >
                  <span
                    className={
                      colorSelectedCount > 0
                        ? 'font-semibold underline underline-offset-4'
                        : ''
                    }
                  >
                    Màu sắc
                    {colorSelectedCount > 0 ? ` (${colorSelectedCount})` : ''}
                  </span>
                  <span aria-hidden="true" className="text-[10px]">
                    ▾
                  </span>
                </button>

                {openFacet === 'color' ? (
                  <div
                    data-testid="plp-color-family-swatches"
                    className="absolute top-full left-0 z-40 mt-3 w-[290px] rounded-none border border-[#E5E5E5] bg-[#FFFFFF] p-4 shadow-[0_10px_30px_rgba(0,0,0,0.06)]"
                  >
                    <div className="mb-3 flex items-center justify-between border-b border-[#EEEEEE] pb-2.5 text-[13px]">
                      <span className="text-[#666666] tabular-nums">
                        Đã chọn {colorSelectedCount}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          updateFilters({ colorFamily: '', color: '' })
                        }
                        className="cursor-pointer text-[#202020] underline underline-offset-4 hover:text-[#000000]"
                      >
                        Đặt lại
                      </button>
                    </div>

                    <div className="max-h-64 space-y-2 overflow-y-auto pr-1">
                      {colorSwatches.map((swatch) => {
                        const checked = colorFamily === swatch.slug;
                        return (
                          <label
                            key={swatch.slug}
                            data-testid={`plp-color-swatch-${swatch.slug}`}
                            className="flex cursor-pointer items-center justify-between gap-2 py-0.5 text-[13px] text-[#202020]"
                          >
                            <span className="flex items-center gap-2.5">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() =>
                                  updateFilters({
                                    colorFamily: checked ? '' : swatch.slug,
                                    color: '',
                                  })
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
                            {swatch.count > 0 ? (
                              <span className="text-[12px] text-[#888888] tabular-nums">
                                ({swatch.count})
                              </span>
                            ) : null}
                          </label>
                        );
                      })}
                    </div>
                  </div>
                ) : null}
              </div>
            </div>

            {/* Right Side: Sort Select + 3/4 Col Toggle + Total Count */}
            <div className="flex flex-wrap items-center gap-4">
              <label className="inline-flex items-center gap-2 text-[13px] text-[#202020]">
                <span className="text-[#666666]">Sắp xếp theo:</span>
                <select
                  aria-label="Sắp xếp theo"
                  data-testid="plp-sort-select"
                  value={sort}
                  onChange={(event) =>
                    updateFilters({ sort: event.target.value })
                  }
                  className="cursor-pointer rounded-none border-0 border-b border-[#202020]/30 bg-transparent py-1.5 pr-4 text-[13px] text-[#202020] outline-none focus:border-[#000000]"
                >
                  {SORT_OPTIONS.map((opt) => (
                    <option key={opt.value || 'default'} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>

              <div
                className="hidden items-center border border-[#DDDDDD] bg-[#FFFFFF] lg:inline-flex"
                role="group"
                aria-label="Số cột hiển thị"
              >
                <button
                  type="button"
                  aria-pressed={desktopCols === 3}
                  aria-label="Hiển thị 3 cột"
                  onClick={() => setDesktopCols(3)}
                  className={`h-7 cursor-pointer rounded-none px-2 text-[11px] tabular-nums transition-colors ${
                    desktopCols === 3
                      ? 'bg-[#1C2024] text-[#FFFFFF]'
                      : 'text-[#666666] hover:text-[#000000]'
                  }`}
                >
                  3 cột
                </button>
                <button
                  type="button"
                  aria-pressed={desktopCols === 4}
                  aria-label="Hiển thị 4 cột"
                  onClick={() => setDesktopCols(4)}
                  className={`h-7 cursor-pointer rounded-none px-2 text-[11px] tabular-nums transition-colors ${
                    desktopCols === 4
                      ? 'bg-[#1C2024] text-[#FFFFFF]'
                      : 'text-[#666666] hover:text-[#000000]'
                  }`}
                >
                  4 cột
                </button>
              </div>

              <span className="whitespace-nowrap text-[13px] text-[#666666] tabular-nums">
                {totalCount.toLocaleString('vi-VN')} sản phẩm
              </span>
            </div>
          </div>
        </div>

        {/* Active Filter Chips Bar */}
        {activeChips.length > 0 ? (
          <div
            data-testid="yame-active-filter-chips"
            className="mt-3.5 flex flex-wrap items-center gap-2"
          >
            {activeChips.map((chip) => (
              <button
                key={chip.id}
                type="button"
                onClick={chip.clear}
                className="inline-flex cursor-pointer items-center gap-2 rounded-none border border-[#DDDDDD] bg-[#FFFFFF] px-3 py-1.5 text-[12px] text-[#202020] transition-colors hover:border-[#000000]"
              >
                <span>{chip.label}</span>
                <span aria-hidden="true" className="text-[#888888]">
                  ×
                </span>
              </button>
            ))}
            <button
              type="button"
              onClick={handleClearAllFilters}
              className="ml-1 cursor-pointer text-[12px] text-[#202020] underline underline-offset-4 hover:text-[#000000]"
            >
              Xóa tất cả
            </button>
          </div>
        ) : null}

        {dataSource === 'bff-unavailable' ? (
          <div
            data-testid="plp-bff-unavailable-banner"
            role="alert"
            className="mt-7 flex flex-col items-start justify-between gap-4 rounded-none border border-[#E5E5E5] bg-[#FFFFFF] p-6 sm:flex-row sm:items-center"
          >
            <div className="space-y-1">
              <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#C81E1E]">
                Mất kết nối danh mục
              </p>
              <p className="text-base font-medium text-[#000000]">
                Không thể tải danh sách sản phẩm lúc này
              </p>
              <p className="text-[13px] text-[#666666]">
                {connectionError ||
                  'Không thể kết nối tới máy chủ danh mục sản phẩm (BFF). Vui lòng thử tải lại trang.'}
              </p>
            </div>
            <button
              type="button"
              onClick={() => void reloadMasterCatalog()}
              className="h-[42px] shrink-0 cursor-pointer rounded-none bg-[#1C2024] px-5 text-[13px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#000000]"
            >
              Thử tải lại
            </button>
          </div>
        ) : null}

        {loading ? (
          <div
            className={`mt-7 grid grid-cols-2 gap-x-3 gap-y-7 ${
              desktopCols === 4 ? 'lg:grid-cols-4' : 'lg:grid-cols-3'
            }`}
            aria-busy="true"
            aria-label="Đang lọc danh mục sản phẩm nam"
          >
            {Array.from({ length: 6 }).map((_, idx) => (
              <div key={`plp-skeleton-${idx}`} className="flex flex-col">
                <div className="aspect-[3/4] w-full animate-pulse rounded-none bg-[#F4F4F4]" />
                <div className="mt-3 space-y-2">
                  <div className="flex gap-1.5">
                    <span className="h-3.5 w-3.5 rounded-full bg-[#EEEEEE]" />
                    <span className="h-3.5 w-3.5 rounded-full bg-[#EEEEEE]" />
                  </div>
                  <div className="h-4 w-4/5 animate-pulse rounded-none bg-[#EEEEEE]" />
                  <div className="h-4 w-24 animate-pulse rounded-none bg-[#EEEEEE]" />
                </div>
              </div>
            ))}
          </div>
        ) : visibleProducts.length > 0 ? (
          <div
            data-testid="yame-collection-product-grid"
            className={`mt-7 grid grid-cols-2 gap-x-3 gap-y-7 ${
              desktopCols === 4 ? 'lg:grid-cols-4' : 'lg:grid-cols-3'
            }`}
          >
            {visibleProducts.map((product) => {
              const flashItem = findFlashSaleForProduct(product, flashLookup);
              const targetRecommendedSize =
                effectiveSize && hasMatchingSize(product, effectiveSize, true)
                  ? effectiveSize
                  : savedSizeHint &&
                      hasMatchingSize(product, savedSizeHint, true)
                    ? savedSizeHint
                    : null;

              return (
                <RetailProductCard
                  key={product.id}
                  product={product}
                  flashItem={flashItem}
                  showFlashCountdown={Boolean(flashItem)}
                  recommendedSize={targetRecommendedSize}
                  pipTryOnTestId={`plp-pip-tryon-${product.slug}`}
                  quickAddTestId={`plp-quick-add-${product.slug}`}
                  onQuickAdd={(p) => openQuickBagDrawer(p)}
                />
              );
            })}
          </div>
        ) : dataSource !== 'bff-unavailable' ? (
          <div
            data-testid="plp-empty-state"
            className="mt-8 rounded-none border border-[#E5E5E5] bg-[#FFFFFF] p-12 text-center"
          >
            <p className="font-[family-name:var(--yame-serif,Georgia,serif)] text-2xl text-[#000000]">
              {activeChips.length > 0
                ? 'Không tìm thấy thiết kế phù hợp'
                : 'Bộ sưu tập hiện đang cập nhật thiết kế mới'}
            </p>
            <p className="mt-2 text-[13px] text-[#666666]">
              {activeChips.length > 0
                ? 'Thử gỡ bớt điều kiện lọc dáng F1–F5, kích cỡ, khoảng giá hoặc tìm từ khóa khác.'
                : 'Các mẫu thời trang & phụ kiện Nam mới sẽ hiển thị ngay tại đây khi mở bán.'}
            </p>
            {activeChips.length > 0 ? (
              <button
                type="button"
                onClick={handleClearAllFilters}
                className="mt-5 inline-flex h-[42px] cursor-pointer items-center justify-center rounded-none bg-[#1C2024] px-6 text-[13px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#000000]"
              >
                Đặt lại tất cả bộ lọc
              </button>
            ) : (
              <Link
                href="/"
                className="mt-5 inline-flex h-[42px] items-center justify-center rounded-none bg-[#1C2024] px-6 text-[13px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#000000]"
              >
                Về trang chủ
              </Link>
            )}
          </div>
        ) : null}

        {!loading && totalCount > 0 ? (
          <PaginationBar
            page={clampedPage}
            totalPages={totalPages}
            totalItems={totalCount}
            pageSize={currentPageSize}
            pageSizeOptions={[12, 24, 48]}
            itemLabel="sản phẩm"
            scrollTargetRef={catalogTopRef}
            alwaysShow
            ariaLabel="Phân trang bộ sưu tập nam"
            testId="plp-pagination"
            prevTestId="plp-page-prev"
            nextTestId="plp-page-next"
            onPageChange={(nextPage) =>
              updateFilters(
                {
                  page: String(
                    Math.min(Math.max(1, nextPage), Math.max(1, totalPages)),
                  ),
                },
                false,
              )
            }
            onPageSizeChange={(nextSize) =>
              updateFilters({ pageSize: String(nextSize), page: '' })
            }
          />
        ) : null}

        <section
          aria-label={`Giới thiệu ${activeHeading}`}
          className="mt-10 border-t border-[#EEEEEE] pt-8 text-[14px] leading-relaxed text-[#666666]"
        >
          <h2 className="font-[family-name:var(--yame-serif,Georgia,serif)] text-[22px] font-normal text-[#000000]">
            {activeHeading} · Hệ Phom Nam F1–F5 &amp; Freeship Toàn Quốc Từ
            50.000₫
          </h2>
          <p className="mt-2.5 max-w-3xl">
            {editorialDescription ||
              'Thiết kế Nam giới tại TryVibe chuẩn hóa theo 5 cấp độ rộng F1–F5, vòng lưng quần 29–36, giày dép 39–45 và nước hoa EDP No.01–No.10, kèm ưu đãi Thẻ VIP 5–15% trọn đời.'}
          </p>
          <div className="mt-4 flex flex-wrap items-center gap-5 text-[13px] text-[#202020]">
            <Link
              href="/phoi-do"
              className="underline underline-offset-4 transition-colors hover:text-[#000000]"
            >
              Phối bộ đồ Nam tại Studio →
            </Link>
            <Link
              href="/vip"
              className="underline underline-offset-4 transition-colors hover:text-[#000000]"
            >
              Thẻ Thành Viên VIP 5%–15% →
            </Link>
            <Link
              href="/cua-hang"
              className="underline underline-offset-4 transition-colors hover:text-[#000000]"
            >
              Kiểm kho Cửa hàng gần nhất →
            </Link>
          </div>
        </section>
      </div>
    </div>
  );
}
