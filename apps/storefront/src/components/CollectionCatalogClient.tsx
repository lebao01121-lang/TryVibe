'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BrandProductLineStatus,
  COLOR_FAMILY_CATALOG,
  SizeCode,
  normalizeColorFamily,
  type CustomerBodyProfileDto,
  type ProductSpuDto,
  type SizeRecommendResponse,
  type StorefrontBrandOverviewDto,
} from '@atelier/contracts';
import { FlashSaleCountdown } from '@/components/FlashSaleCountdown';
import { PaginationBar } from '@/components/PaginationBar';
import { WishlistButton } from '@/components/WishlistButton';
import { apiFetch, getStoredSession } from '@/lib/api-client';
import { emitPixelEvent } from '@/lib/attribution';
import { unwrapStorefrontBrandsPayload } from '@/lib/bootstrap';
import {
  attachTryVibeGarmentDragData,
  pipMirrorStore,
} from '@/features/virtual-tryon/vton/pipMirrorStore';
import {
  FORMAT_VND,
  buildFlashSaleLookup,
  extractActiveFlashSales,
  extractCatalogQueryResult,
  findFlashSaleForProduct,
  getPrimaryVariantImage,
  type ActiveFlashSaleEventView,
  type CatalogColorFamilyBucket,
  type CatalogFacetDistribution,
} from '@/lib/catalog-data';
import { openQuickBagDrawer } from '@/lib/storefront-actions';

const BODY_PROFILE_STORAGE_KEY = 'atelier_body_profile_v1';

const SIZE_FILTER_OPTIONS = [
  SizeCode.XS,
  SizeCode.S,
  SizeCode.M,
  SizeCode.L,
  SizeCode.XL,
  SizeCode.XXL,
] as const;

const QUICK_MY_SIZES = ['XS', 'S', 'M', 'L', 'XL'] as const;

const SORT_OPTIONS = [
  { value: '', label: 'Nổi bật nhất' },
  { value: 'bestseller', label: 'Bán chạy nhất' },
  { value: 'newest', label: 'Mới nhất' },
  { value: 'rating', label: 'Đánh giá cao' },
  { value: 'price_asc', label: 'Giá: Thấp → Cao' },
  { value: 'price_desc', label: 'Giá: Cao → Thấp' },
] as const;

interface StoredBodyProfile {
  heightCm?: number;
  weightKg?: number;
  bustCm?: number;
  waistCm?: number;
  hipCm?: number;
  fitPreference?: string;
  recommendedSize?: string;
  updatedAt?: number;
}

function readStoredBodyProfile(): StoredBodyProfile | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(BODY_PROFILE_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as StoredBodyProfile | null;
      if (parsed && typeof parsed === 'object') {
        return {
          ...parsed,
          recommendedSize:
            typeof parsed.recommendedSize === 'string' &&
              parsed.recommendedSize.trim()
              ? parsed.recommendedSize.trim().toUpperCase()
              : undefined,
        };
      }
    }
    const sessionSize = window.sessionStorage.getItem(
      'atelier_last_recommended_size',
    );
    if (sessionSize && sessionSize.trim()) {
      return { recommendedSize: sessionSize.trim().toUpperCase() };
    }
    return null;
  } catch {
    return null;
  }
}

function saveBodyProfileSize(
  recommendedSize: string,
  base?: StoredBodyProfile | null,
): StoredBodyProfile {
  const normalized = recommendedSize.trim().toUpperCase();
  const nextProfile: StoredBodyProfile = {
    ...(base ?? {}),
    fitPreference: base?.fitPreference || 'TRUE_TO_SIZE',
    recommendedSize: normalized,
    updatedAt: Date.now(),
  };
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(
        BODY_PROFILE_STORAGE_KEY,
        JSON.stringify(nextProfile),
      );
      window.sessionStorage.setItem('atelier_last_recommended_size', normalized);
      window.dispatchEvent(
        new CustomEvent('atelier:body-profile-updated', { detail: nextProfile }),
      );
    } catch {
      // Ignore private browsing storage errors
    }
  }
  return nextProfile;
}

function hasInStockSize(product: ProductSpuDto, targetSize: string): boolean {
  const want = targetSize.trim().toUpperCase();
  return product.variants.some((variant) =>
    variant.skus.some((sku) => sku.sizeCode.toUpperCase() === want && sku.inStock),
  );
}

function matchesColorFamily(product: ProductSpuDto, targetFamilySlug: string): boolean {
  const want = targetFamilySlug.trim().toLowerCase();
  if (!want) return true;
  if (product.colorFamily && normalizeColorFamily(product.colorFamily).slug === want) {
    return true;
  }
  return product.variants.some((variant) => {
    const candidate = variant.colorFamily || variant.colorName;
    return normalizeColorFamily(candidate).slug === want;
  });
}

export interface CollectionCatalogClientProps {
  initialCategorySlug?: string;
  initialOccasionSlug?: string;
  initialSeasonSlug?: string;
  initialBrandSlug?: string;
  initialProductLineSlug?: string;
  initialBrands?: StorefrontBrandOverviewDto[];
  headingTitle?: string;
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

export function CollectionCatalogClient({
  initialCategorySlug,
  initialOccasionSlug,
  initialSeasonSlug,
  initialBrandSlug,
  initialProductLineSlug,
  initialBrands = [],
  headingTitle,
  initialProducts,
  initialTotal,
  initialPage = 1,
  initialPageSize = 12,
  initialTotalPages = 1,
  initialFacets,
  initialFlashSales = [],
  initialSource,
  initialConnectionError = null,
}: CollectionCatalogClientProps) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const catalogTopRef = useRef<HTMLDivElement | null>(null);

  const q = searchParams.get('q') ?? '';
  const categoryQuery =
    searchParams.get('category') ?? searchParams.get('categorySlug') ?? '';
  const activeCategorySlug = categoryQuery || initialCategorySlug || '';
  const brandQuery =
    searchParams.get('thuong-hieu') ?? searchParams.get('brandSlug') ?? '';
  const activeBrandSlug = brandQuery || initialBrandSlug || '';
  const productLineQuery =
    searchParams.get('dong') ?? searchParams.get('productLineSlug') ?? '';
  const activeProductLineSlug = productLineQuery || initialProductLineSlug || '';
  const mySize = (searchParams.get('mySize') ?? '').trim().toUpperCase();
  const size = (searchParams.get('size') ?? '').trim().toUpperCase();
  const effectiveSize = mySize || size;
  const colorFamily = (searchParams.get('colorFamily') ?? '').trim().toLowerCase();
  const color = searchParams.get('color') ?? '';
  const occasion = searchParams.get('occasion') ?? initialOccasionSlug ?? '';
  const season = searchParams.get('season') ?? initialSeasonSlug ?? '';
  const minPrice = searchParams.get('minPrice') ?? '';
  const maxPrice = searchParams.get('maxPrice') ?? '';
  const isTryonEnabled = searchParams.get('isTryonEnabled') ?? '';
  const sort = searchParams.get('sort') ?? '';
  const pageParam = Number(searchParams.get('page') ?? String(initialPage));
  const currentPage =
    Number.isFinite(pageParam) && pageParam > 0 ? Math.floor(pageParam) : 1;
  const pageSizeParam = Number(
    searchParams.get('pageSize') ?? String(initialPageSize),
  );
  const currentPageSize =
    pageSizeParam === 24 || pageSizeParam === 48 ? pageSizeParam : 12;

  const [searchInput, setSearchInput] = useState(q);
  const [products, setProducts] = useState<ProductSpuDto[]>(initialProducts);
  const [brands, setBrands] = useState<StorefrontBrandOverviewDto[]>(initialBrands);
  const [totalCount, setTotalCount] = useState<number>(
    initialTotal ?? initialProducts.length,
  );
  const [totalPages, setTotalPages] = useState<number>(
    Math.max(1, initialTotalPages),
  );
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
  const [savedProfile, setSavedProfile] = useState<StoredBodyProfile | null>(null);
  const [mySizeStatus, setMySizeStatus] = useState<string | null>(null);
  const [showQuickSizePicker, setShowQuickSizePicker] = useState(false);

  const initialQuerySignature = useMemo(
    () =>
      JSON.stringify({
        activeCategorySlug,
        activeBrandSlug,
        activeProductLineSlug,
        q,
        mySize,
        size,
        colorFamily,
        color,
        occasion,
        season,
        minPrice,
        maxPrice,
        isTryonEnabled,
        sort,
        currentPage,
        currentPageSize,
      }),
    [
      activeCategorySlug,
      activeBrandSlug,
      activeProductLineSlug,
      q,
      mySize,
      size,
      colorFamily,
      color,
      occasion,
      season,
      minPrice,
      maxPrice,
      isTryonEnabled,
      sort,
      currentPage,
      currentPageSize,
    ],
  );
  const ssrSignatureRef = useRef<string>(initialQuerySignature);

  useEffect(() => {
    setSearchInput(q);
  }, [q]);

  // Refresh live Flash Sales client-side if SSR didn't receive any
  useEffect(() => {
    if (initialFlashSales.length > 0) return undefined;
    let cancelled = false;
    void apiFetch<unknown>('/bff/v1/storefront/flash-sales/active', {
      skipAuthRefresh: true,
      timeoutMs: 3500,
    }).then((res) => {
      if (!cancelled && res.ok && res.data) {
        const parsed = extractActiveFlashSales(res.data);
        if (parsed.length > 0) {
          setFlashSales(parsed);
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, [initialFlashSales.length]);

  // Hydrate storefront brands & active product lines if SSR returned empty
  useEffect(() => {
    if (initialBrands.length > 0) return undefined;
    let cancelled = false;
    void apiFetch<unknown>('/bff/v1/storefront/brands', {
      skipAuthRefresh: true,
      timeoutMs: 3500,
    }).then((res) => {
      if (!cancelled && res.ok && res.data) {
        const parsed = unwrapStorefrontBrandsPayload(res.data);
        if (parsed.length > 0) {
          setBrands(parsed);
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, [initialBrands.length]);

  const flashLookup = useMemo(
    () => buildFlashSaleLookup(flashSales),
    [flashSales],
  );

  // Read shared body profile from localStorage (`atelier_body_profile_v1`) & listen for updates
  useEffect(() => {
    setSavedProfile(readStoredBodyProfile());

    const onProfileUpdated = (event: Event) => {
      const custom = event as CustomEvent<StoredBodyProfile | undefined>;
      if (custom.detail && typeof custom.detail === 'object') {
        setSavedProfile(custom.detail);
      } else {
        setSavedProfile(readStoredBodyProfile());
      }
    };

    const onStorage = (event: StorageEvent) => {
      if (event.key === BODY_PROFILE_STORAGE_KEY) {
        setSavedProfile(readStoredBodyProfile());
      }
    };

    window.addEventListener('atelier:body-profile-updated', onProfileUpdated);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener('atelier:body-profile-updated', onProfileUpdated);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  useEffect(() => {
    // Skip redundant fetch on initial SSR hydration when URL params match SSR props
    if (ssrSignatureRef.current === initialQuerySignature) {
      ssrSignatureRef.current = '__hydrated__';
      setProducts(initialProducts);
      setTotalCount(initialTotal ?? initialProducts.length);
      setTotalPages(Math.max(1, initialTotalPages));
      return;
    }

    let cancelled = false;
    const loadFiltered = async () => {
      setLoading(true);
      const params = new URLSearchParams();
      if (activeCategorySlug) params.set('categorySlug', activeCategorySlug);
      if (activeBrandSlug) params.set('brandSlug', activeBrandSlug);
      if (activeProductLineSlug) params.set('productLineSlug', activeProductLineSlug);
      if (q) params.set('q', q);
      if (mySize) {
        params.set('size', mySize);
        params.set('inStockSize', mySize);
        params.set('inStockOnly', 'true');
      } else if (size) {
        params.set('size', size);
      }
      if (colorFamily) params.set('colorFamily', colorFamily);
      if (color) params.set('color', color);
      if (occasion) params.set('occasion', occasion);
      if (season) params.set('season', season);
      if (minPrice) params.set('minPrice', minPrice);
      if (maxPrice) params.set('maxPrice', maxPrice);
      if (isTryonEnabled === 'true') params.set('isTryonEnabled', 'true');
      if (sort) params.set('sort', sort);
      params.set('page', String(currentPage));
      params.set('pageSize', String(currentPageSize));

      const qs = params.toString();
      const res = await apiFetch<unknown>(
        `/bff/v1/storefront/products${qs ? `?${qs}` : ''}`,
        { skipAuthRefresh: true },
      );

      if (!cancelled) {
        if (res.ok && res.data) {
          setDataSource('live-bff');
          setConnectionError(null);
          const parsed = extractCatalogQueryResult(
            res.data,
            currentPage,
            currentPageSize,
          );
          let list = parsed.items;
          if (activeBrandSlug) {
            const wantBrand = activeBrandSlug.trim().toLowerCase();
            const brandMatched = list.filter(
              (p) =>
                (p.brandSlug && p.brandSlug.toLowerCase() === wantBrand) ||
                p.brandName.toLowerCase().replace(/\s+/g, '-') === wantBrand,
            );
            if (brandMatched.length > 0 || list.some((p) => Boolean(p.brandSlug))) {
              list = brandMatched;
            }
          }
          if (activeProductLineSlug) {
            const wantLine = activeProductLineSlug.trim().toLowerCase();
            const lineMatched = list.filter(
              (p) =>
                p.productLineSlug &&
                p.productLineSlug.toLowerCase() === wantLine,
            );
            if (
              lineMatched.length > 0 ||
              list.some((p) => Boolean(p.productLineSlug))
            ) {
              list = lineMatched;
            }
          }
          if (mySize) {
            list = list.filter((p) => hasInStockSize(p, mySize));
          }
          if (isTryonEnabled === 'true') {
            list = list.filter((p) => p.isTryonEnabled);
          }
          if (colorFamily) {
            const familyMatched = list.filter((p) =>
              matchesColorFamily(p, colorFamily),
            );
            // Keep server result if server already normalized via Meilisearch/DB
            if (familyMatched.length > 0 || list.length === 0) {
              list = familyMatched;
            }
          }
          setProducts(list);
          setTotalCount(mySize ? list.length : parsed.total);
          setTotalPages(Math.max(1, parsed.totalPages));

          setFacets((prev) => {
            const occLabelHints = new Map(prev.occasions.map((o) => [o.slug, o.label]));
            const seasonLabelHints = new Map(prev.seasons.map((s) => [s.slug, s.label]));
            const nextDist = parsed.facetDistribution;
            return {
              categories:
                nextDist.categories.length > 0 && !activeCategorySlug
                  ? nextDist.categories
                  : prev.categories.length > 0
                    ? prev.categories
                    : nextDist.categories,
              colorFamilies:
                nextDist.colorFamilies.length > 0
                  ? nextDist.colorFamilies
                  : prev.colorFamilies,
              occasions:
                nextDist.occasions.length > 0
                  ? nextDist.occasions.map((o) => ({
                    ...o,
                    label: occLabelHints.get(o.slug) || o.label,
                  }))
                  : prev.occasions,
              seasons:
                nextDist.seasons.length > 0
                  ? nextDist.seasons.map((s) => ({
                    ...s,
                    label: seasonLabelHints.get(s.slug) || s.label,
                  }))
                  : prev.seasons,
              priceRange: nextDist.priceRange ?? prev.priceRange,
            };
          });
        } else {
          setDataSource('bff-unavailable');
          setConnectionError(
            res.error?.message ||
              'Không thể kết nối tới máy chủ danh mục sản phẩm (BFF). Vui lòng thử lại sau giây lát.',
          );
          setProducts([]);
          setTotalCount(0);
          setTotalPages(1);
        }
        setLoading(false);
      }
    };

    void loadFiltered();
    return () => {
      cancelled = true;
    };
  }, [
    initialQuerySignature,
    initialProducts,
    initialTotal,
    initialTotalPages,
    activeCategorySlug,
    activeBrandSlug,
    activeProductLineSlug,
    q,
    mySize,
    size,
    colorFamily,
    color,
    occasion,
    season,
    minPrice,
    maxPrice,
    isTryonEnabled,
    sort,
    currentPage,
    currentPageSize,
  ]);

  const updateFilters = useCallback(
    (patch: Record<string, string>, resetPage = true) => {
      const next = new URLSearchParams(searchParams.toString());
      for (const [key, value] of Object.entries(patch)) {
        const trimmed = value.trim();
        if (trimmed) {
          next.set(key, trimmed);
        } else {
          next.delete(key);
        }
      }
      if (resetPage && !('page' in patch)) {
        next.delete('page');
      }
      const routeSlug =
        initialCategorySlug || initialOccasionSlug || initialSeasonSlug;
      const base = routeSlug ? `/bo-suu-tap/${routeSlug}` : '/bo-suu-tap';
      const qs = next.toString();
      router.replace(qs ? `${base}?${qs}` : base, { scroll: false });
    },
    [initialCategorySlug, initialOccasionSlug, initialSeasonSlug, router, searchParams],
  );

  const updateFilter = useCallback(
    (key: string, value: string) => {
      updateFilters({ [key]: value }, key !== 'page');
    },
    [updateFilters],
  );

  const buildCategoryHref = (slug?: string) => {
    const next = new URLSearchParams(searchParams.toString());
    next.delete('category');
    next.delete('categorySlug');
    next.delete('page');
    const qs = next.toString();
    const base = slug ? `/bo-suu-tap/${slug}` : '/bo-suu-tap';
    return qs ? `${base}?${qs}` : base;
  };

  const handleApplyQuickMySize = (chosenSize: string) => {
    const normalized = chosenSize.trim().toUpperCase();
    const updated = saveBodyProfileSize(normalized, savedProfile);
    setSavedProfile(updated);
    setShowQuickSizePicker(false);
    setMySizeStatus(
      `Đã lưu Size ${normalized} vào hồ sơ vóc dáng và đang lọc các thiết kế còn hàng cỡ ${normalized}.`,
    );
    updateFilters({ mySize: normalized, size: '' });
  };

  const handleToggleMySize = async () => {
    if (mySize) {
      setMySizeStatus(null);
      setShowQuickSizePicker(false);
      updateFilters({ mySize: '', size: '' });
      return;
    }

    const profile = readStoredBodyProfile();
    if (profile?.recommendedSize) {
      setSavedProfile(profile);
      setShowQuickSizePicker(false);
      const bodyMeta =
        profile.heightCm && profile.weightKg
          ? ` (từ hồ sơ ${Math.round(profile.heightCm)}cm · ${Math.round(profile.weightKg)}kg)`
          : '';
      setMySizeStatus(
        `Đang lọc sản phẩm còn hàng theo Size ${profile.recommendedSize}${bodyMeta}.`,
      );
      updateFilters({ mySize: profile.recommendedSize, size: '' });
      return;
    }

    const referenceProduct = products[0] ?? initialProducts[0];
    if (profile?.heightCm && profile?.weightKg && referenceProduct) {
      setMySizeStatus('Đang tính kích cỡ phù hợp từ hồ sơ số đo của bạn...');
      const recRes = await apiFetch<SizeRecommendResponse>(
        '/bff/v1/storefront/size-recommend',
        {
          method: 'POST',
          skipAuthRefresh: true,
          body: JSON.stringify({
            productSlug: referenceProduct.slug,
            heightCm: profile.heightCm,
            weightKg: profile.weightKg,
            bustCm: profile.bustCm ?? undefined,
            waistCm: profile.waistCm ?? undefined,
            hipCm: profile.hipCm ?? undefined,
          }),
        },
      );
      if (recRes.ok && recRes.data?.recommendedSize) {
        const updated = saveBodyProfileSize(recRes.data.recommendedSize, profile);
        setSavedProfile(updated);
        setShowQuickSizePicker(false);
        setMySizeStatus(
          `Đang lọc sản phẩm còn hàng theo Size ${recRes.data.recommendedSize} (${profile.heightCm}cm / ${profile.weightKg}kg).`,
        );
        updateFilters({ mySize: recRes.data.recommendedSize, size: '' });
        return;
      }
    }

    const session = getStoredSession();
    if (session?.accessToken) {
      setMySizeStatus('Đang đồng bộ hồ sơ số đo cá nhân...');
      const profileRes = await apiFetch<CustomerBodyProfileDto>(
        '/bff/v1/customers/me/body-profile',
      );
      if (profileRes.ok && profileRes.data && referenceProduct) {
        const recRes = await apiFetch<SizeRecommendResponse>(
          '/bff/v1/storefront/size-recommend',
          {
            method: 'POST',
            body: JSON.stringify({
              productSlug: referenceProduct.slug,
              heightCm: profileRes.data.heightCm,
              weightKg: profileRes.data.weightKg,
              bustCm: profileRes.data.bustCm ?? undefined,
              waistCm: profileRes.data.waistCm ?? undefined,
              hipCm: profileRes.data.hipCm ?? undefined,
              shoulderCm: profileRes.data.shoulderCm ?? undefined,
              fitPreference: profileRes.data.fitPreference,
            }),
          },
        );

        if (recRes.ok && recRes.data?.recommendedSize) {
          const updated = saveBodyProfileSize(recRes.data.recommendedSize, {
            heightCm: profileRes.data.heightCm,
            weightKg: profileRes.data.weightKg,
            bustCm: profileRes.data.bustCm ?? undefined,
            waistCm: profileRes.data.waistCm ?? undefined,
            hipCm: profileRes.data.hipCm ?? undefined,
          });
          setSavedProfile(updated);
          setShowQuickSizePicker(false);
          setMySizeStatus(
            `Đang lọc sản phẩm còn hàng theo Size ${recRes.data.recommendedSize} (từ hồ sơ ${profileRes.data.heightCm}cm / ${profileRes.data.weightKg}kg).`,
          );
          updateFilters({ mySize: recRes.data.recommendedSize, size: '' });
          return;
        }
      }
    }

    setShowQuickSizePicker((prev) => !prev);
    setMySizeStatus(
      'Chưa có hồ sơ size đã lưu. Chọn nhanh cỡ của bạn bên dưới hoặc tính chi tiết bằng Cố vấn Size AI:',
    );
  };

  // True Color Family Swatches driven by live facetDistribution (enriched with canonical hex/labels)
  const colorSwatches = useMemo<CatalogColorFamilyBucket[]>(() => {
    const bySlug = new Map<string, CatalogColorFamilyBucket>();
    for (const bucket of facets.colorFamilies) {
      const canonical = normalizeColorFamily(bucket.slug || bucket.label);
      const existing = bySlug.get(canonical.slug);
      bySlug.set(canonical.slug, {
        slug: canonical.slug,
        label: canonical.label,
        hex: bucket.hex || canonical.hex,
        count: (existing?.count ?? 0) + bucket.count,
      });
    }
    // Keep currently active colorFamily visible so user can toggle it off cleanly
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
  }, [colorFamily, facets.colorFamilies]);

  const activeBrandOverview = useMemo(
    () =>
      brands.find(
        (b) => b.brand.slug.toLowerCase() === activeBrandSlug.toLowerCase(),
      ) ?? null,
    [activeBrandSlug, brands],
  );

  const visibleProductLines = useMemo(() => {
    const sourceOverviews = activeBrandOverview
      ? [activeBrandOverview]
      : brands;
    return sourceOverviews.flatMap((overview) =>
      (overview.lines ?? [])
        .filter((line) => line.status === BrandProductLineStatus.ACTIVE)
        .map((line) => ({
          brandSlug: overview.brand.slug,
          brandName: overview.brand.name,
          line,
        })),
    );
  }, [activeBrandOverview, brands]);

  const activeProductLineEntry = useMemo(
    () =>
      visibleProductLines.find(
        (entry) =>
          entry.line.slug.toLowerCase() === activeProductLineSlug.toLowerCase(),
      ) ?? null,
    [activeProductLineSlug, visibleProductLines],
  );

  const vitrineHref = useMemo(() => {
    if (activeProductLineEntry) {
      return `/thuong-hieu/${encodeURIComponent(activeProductLineEntry.brandSlug)}/${encodeURIComponent(activeProductLineEntry.line.slug)}`;
    }
    if (activeBrandSlug && activeProductLineSlug) {
      return `/thuong-hieu/${encodeURIComponent(activeBrandSlug)}/${encodeURIComponent(activeProductLineSlug)}`;
    }
    if (activeBrandSlug) {
      return `/thuong-hieu/${encodeURIComponent(activeBrandSlug)}`;
    }
    return null;
  }, [activeBrandSlug, activeProductLineEntry, activeProductLineSlug]);

  const activeHeading =
    activeProductLineEntry?.line.nameVi ||
    activeBrandOverview?.brand.name ||
    facets.categories.find((c) => c.slug === activeCategorySlug)?.label ||
    headingTitle ||
    'Tất cả bộ sưu tập';

  const firstProductSlug = products[0]?.slug ?? initialProducts[0]?.slug ?? null;
  const hasAnyActiveFilter = Boolean(
    activeCategorySlug ||
      activeBrandSlug ||
      activeProductLineSlug ||
      q ||
      effectiveSize ||
      colorFamily ||
      color ||
      occasion ||
      season ||
      minPrice ||
      maxPrice ||
      isTryonEnabled === 'true',
  );
  const isTryOnFilterActive = isTryonEnabled === 'true';
  const isMySizeFilterActive = Boolean(mySize);
  const savedSizeHint = savedProfile?.recommendedSize;

  return (
    <div ref={catalogTopRef} className="mx-auto max-w-7xl px-6 py-10 lg:px-10">
      <div className="border-b border-[#B08A4A]/25 pb-7">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="atelier-eyebrow text-[#8A672C]">
            Bộ sưu tập TryVibe · Sẵn kho XS–XL &amp; Thử đồ AI
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded-full border border-[#B08A4A]/35 bg-[#F4EBDA] px-3.5 py-1 text-[11px] font-medium text-[#8A672C]">
              {totalCount} thiết kế
            </span>
          </div>
        </div>
        <h1 className="font-editorial mt-2 text-5xl font-light text-[#1C1410]">
          {activeHeading}
        </h1>

        {/* Dynamic Live Categories from facetDistribution */}
        <div
          data-testid="plp-dynamic-categories"
          className="mt-5 flex flex-wrap gap-2"
        >
          <Link
            href={buildCategoryHref()}
            className={`rounded-full px-4 py-1.5 text-xs transition-colors ${!activeCategorySlug && !initialOccasionSlug && !initialSeasonSlug
              ? 'bg-[#1C1410] text-[#EBCF8F]'
              : 'border border-[#B08A4A]/35 bg-[#FBF7EF] text-[#2B2019] hover:border-[#8A672C]'
              }`}
          >
            Tất cả
          </Link>
          {facets.categories.map((cat) => (
            <Link
              key={cat.slug}
              href={buildCategoryHref(cat.slug)}
              className={`rounded-full px-4 py-1.5 text-xs transition-colors ${activeCategorySlug === cat.slug
                ? 'bg-[#1C1410] text-[#EBCF8F]'
                : 'border border-[#B08A4A]/35 bg-[#FBF7EF] text-[#2B2019] hover:border-[#8A672C]'
                }`}
            >
              {cat.label}
              {cat.count > 0 ? (
                <span className="ml-1.5 font-mono text-[10px] opacity-75">
                  ({cat.count})
                </span>
              ) : null}
            </Link>
          ))}
        </div>

        {/* Brand & Product Line Two-Way Synced Pill Strip (`?thuong-hieu=&dong=`) */}
        {brands.length > 0 || activeBrandSlug || activeProductLineSlug ? (
          <div
            data-testid="plp-brand-line-strip"
            className="mt-4 space-y-2.5 border-t border-[#B08A4A]/18 pt-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[11px] uppercase tracking-[0.16em] text-[#8A672C]">
                  Thương hiệu:
                </span>
                <button
                  type="button"
                  onClick={() =>
                    updateFilters({
                      'thuong-hieu': '',
                      brandSlug: '',
                      dong: '',
                      productLineSlug: '',
                    })
                  }
                  className={`cursor-pointer rounded-full px-3 py-1 text-xs transition-colors ${
                    !activeBrandSlug
                      ? 'bg-[#1C1410] text-[#EBCF8F]'
                      : 'border border-[#B08A4A]/35 bg-[#FBF7EF] text-[#2B2019] hover:border-[#8A672C]'
                  }`}
                >
                  Tất cả thương hiệu
                </button>
                {brands.map((overview) => {
                  const selected =
                    activeBrandSlug.toLowerCase() ===
                    overview.brand.slug.toLowerCase();
                  return (
                    <button
                      key={overview.brand.id}
                      type="button"
                      data-testid={`plp-brand-pill-${overview.brand.slug}`}
                      aria-pressed={selected}
                      onClick={() =>
                        updateFilters({
                          'thuong-hieu': selected ? '' : overview.brand.slug,
                          brandSlug: '',
                          dong: '',
                          productLineSlug: '',
                        })
                      }
                      className={`cursor-pointer rounded-full px-3.5 py-1 text-xs transition-colors ${
                        selected
                          ? 'bg-[#1C1410] text-[#EBCF8F]'
                          : 'border border-[#B08A4A]/35 bg-[#FBF7EF] text-[#2B2019] hover:border-[#8A672C]'
                      }`}
                    >
                      {overview.brand.name}
                    </button>
                  );
                })}
              </div>

              {vitrineHref ? (
                <Link
                  href={vitrineHref}
                  data-testid="plp-open-vitrine-link"
                  className="inline-flex items-center gap-1.5 rounded-full border border-[#8A672C]/55 bg-[#F4EBDA] px-4 py-1.5 text-[11px] font-medium text-[#8A672C] transition-colors hover:bg-[#1C1410] hover:text-[#EBCF8F]"
                >
                  <span>
                    {activeProductLineEntry
                      ? `Mở không gian riêng: ${activeProductLineEntry.line.nameVi}`
                      : activeBrandOverview
                        ? `Mở trang thương hiệu: ${activeBrandOverview.brand.name}`
                        : 'Mở không gian thương hiệu'}
                  </span>
                  <span aria-hidden="true">→</span>
                </Link>
              ) : null}
            </div>

            {visibleProductLines.length > 0 ? (
              <div
                data-testid="plp-product-line-pills"
                className="flex flex-wrap items-center gap-2"
              >
                <span className="text-[11px] uppercase tracking-[0.16em] text-[#8A672C]">
                  Dòng sản phẩm:
                </span>
                <button
                  type="button"
                  onClick={() =>
                    updateFilters({ dong: '', productLineSlug: '' })
                  }
                  className={`cursor-pointer rounded-full px-3 py-1 text-xs transition-colors ${
                    !activeProductLineSlug
                      ? 'bg-[#8A672C] text-[#FBF7EF]'
                      : 'border border-[#B08A4A]/35 bg-white text-[#2B2019] hover:border-[#8A672C]'
                  }`}
                >
                  Tất cả dòng
                </button>
                {visibleProductLines.map(({ brandSlug: bSlug, line }) => {
                  const selected =
                    activeProductLineSlug.toLowerCase() ===
                    line.slug.toLowerCase();
                  return (
                    <button
                      key={line.id}
                      type="button"
                      data-testid={`plp-line-pill-${line.slug}`}
                      aria-pressed={selected}
                      onClick={() =>
                        updateFilters({
                          'thuong-hieu': bSlug,
                          brandSlug: '',
                          dong: selected ? '' : line.slug,
                          productLineSlug: '',
                        })
                      }
                      className={`cursor-pointer rounded-full px-3 py-1 text-xs transition-colors ${
                        selected
                          ? 'bg-[#8A672C] text-[#FBF7EF]'
                          : 'border border-[#B08A4A]/35 bg-white text-[#2B2019] hover:border-[#8A672C]'
                      }`}
                    >
                      {line.nameVi}
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Multi-Facet Dynamic Filter Bar synced with URL Search Params */}
      <section className="mt-6 rounded-3xl border border-[#B08A4A]/25 bg-[#F4EBDA]/55 p-5">
        <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-5">
          <form
            onSubmit={(event) => {
              event.preventDefault();
              const nextQ = searchInput.trim();
              updateFilter('q', nextQ);
              if (nextQ) {
                void emitPixelEvent({ eventName: 'Search' });
              }
            }}
            className="flex gap-2 lg:col-span-2"
          >
            <input
              type="search"
              data-testid="plp-search-input"
              value={searchInput}
              onChange={(event) => {
                const nextVal = event.target.value;
                setSearchInput(nextVal);
                if (nextVal === '' && q !== '') {
                  updateFilter('q', '');
                }
              }}
              placeholder="Tìm không dấu: ao so mi lua, ao len cashmere..."
              className="flex-1 rounded-full border border-[#B08A4A]/35 bg-white px-4 py-2 text-xs text-[#1C1410] outline-none focus:border-[#8A672C]"
            />
            <button
              type="submit"
              data-testid="plp-search-submit"
              className="rounded-full bg-[#1C1410] px-4 py-2 text-[11px] uppercase tracking-[0.14em] text-[#EBCF8F]"
            >
              Tìm
            </button>
          </form>

          <select
            aria-label="Lọc theo dịp mặc"
            data-testid="plp-occasion-select"
            value={occasion}
            onChange={(event) => updateFilter('occasion', event.target.value)}
            className="rounded-full border border-[#B08A4A]/35 bg-white px-3.5 py-2 text-xs text-[#1C1410]"
          >
            <option value="">Tất cả dịp mặc</option>
            {facets.occasions.map((occ) => (
              <option key={occ.slug} value={occ.slug}>
                {occ.label}
                {occ.count > 0 ? ` (${occ.count})` : ''}
              </option>
            ))}
          </select>

          <select
            aria-label="Lọc theo mùa"
            data-testid="plp-season-select"
            value={season}
            onChange={(event) => updateFilter('season', event.target.value)}
            className="rounded-full border border-[#B08A4A]/35 bg-white px-3.5 py-2 text-xs text-[#1C1410]"
          >
            <option value="">Tất cả mùa BST</option>
            {facets.seasons.map((drop) => (
              <option key={drop.slug} value={drop.slug}>
                {drop.label}
                {drop.count > 0 ? ` (${drop.count})` : ''}
              </option>
            ))}
          </select>

          <select
            aria-label="Sắp xếp theo"
            data-testid="plp-sort-select"
            value={sort}
            onChange={(event) => updateFilter('sort', event.target.value)}
            className="rounded-full border border-[#B08A4A]/35 bg-white px-3.5 py-2 text-xs text-[#1C1410]"
          >
            {SORT_OPTIONS.map((opt) => (
              <option key={opt.value || 'default'} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        {/* True Color Family Swatches (clicking "Kem" matches "Kem Ngà", "Kem Sữa", etc.) */}
        {colorSwatches.length > 0 ? (
          <div
            data-testid="plp-color-family-swatches"
            className="mt-4 flex flex-wrap items-center gap-2 border-t border-[#B08A4A]/18 pt-3.5"
          >
            <span className="text-[11px] uppercase tracking-[0.16em] text-[#8A672C]">
              Nhóm màu:
            </span>
            <button
              type="button"
              onClick={() => updateFilters({ colorFamily: '', color: '' })}
              className={`rounded-full px-3 py-1 text-xs transition-colors ${!colorFamily && !color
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
                  data-testid={`plp-color-swatch-${swatch.slug}`}
                  aria-pressed={selected}
                  onClick={() =>
                    updateFilters({
                      colorFamily: selected ? '' : swatch.slug,
                      color: '',
                    })
                  }
                  className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs transition-all ${selected
                    ? 'border-[#1C1410] bg-[#1C1410] text-[#EBCF8F] shadow-sm'
                    : 'border-[#B08A4A]/35 bg-white text-[#2B2019] hover:border-[#8A672C]'
                    }`}
                >
                  <span
                    className="h-3.5 w-3.5 shrink-0 rounded-full border border-black/20"
                    style={{ backgroundColor: swatch.hex }}
                    aria-hidden="true"
                  />
                  <span>{swatch.label}</span>
                  {swatch.count > 0 ? (
                    <span className="font-mono text-[10px] opacity-70">
                      ({swatch.count})
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        ) : null}

        <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <input
            type="number"
            min={0}
            step={100000}
            value={minPrice}
            onChange={(e) => updateFilter('minPrice', e.target.value)}
            placeholder={
              facets.priceRange
                ? `Giá tối thiểu (từ ${FORMAT_VND(facets.priceRange.minVnd)})`
                : 'Giá tối thiểu (VND)'
            }
            aria-label="Giá tối thiểu"
            className="rounded-full border border-[#B08A4A]/35 bg-white px-3.5 py-1.5 font-mono text-xs"
          />
          <input
            type="number"
            min={0}
            step={100000}
            value={maxPrice}
            onChange={(e) => updateFilter('maxPrice', e.target.value)}
            placeholder={
              facets.priceRange
                ? `Giá tối đa (đến ${FORMAT_VND(facets.priceRange.maxVnd)})`
                : 'Giá tối đa (VND)'
            }
            aria-label="Giá tối đa"
            className="rounded-full border border-[#B08A4A]/35 bg-white px-3.5 py-1.5 font-mono text-xs"
          />
        </div>

        {/* Size pills + 2 Strategic Quick Toggle Chips */}
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-[#B08A4A]/20 pt-4">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] uppercase tracking-[0.16em] text-[#8A672C]">
              Kích cỡ:
            </span>
            {SIZE_FILTER_OPTIONS.map((code) => {
              const selected = effectiveSize === code;
              return (
                <button
                  key={code}
                  type="button"
                  aria-pressed={selected}
                  onClick={() =>
                    updateFilters({
                      size: selected ? '' : code,
                      mySize: '',
                    })
                  }
                  className={`rounded-full px-3 py-1 text-xs transition-colors ${selected
                    ? 'bg-[#1C1410] text-[#EBCF8F]'
                    : 'border border-[#B08A4A]/35 bg-white text-[#2B2019] hover:border-[#8A672C]'
                    }`}
                >
                  {code}
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              data-testid="plp-filter-tryon"
              aria-pressed={isTryOnFilterActive}
              onClick={() =>
                updateFilter(
                  'isTryonEnabled',
                  isTryOnFilterActive ? '' : 'true',
                )
              }
              className={`rounded-full px-4 py-1.5 text-xs font-medium transition-colors ${isTryOnFilterActive
                ? 'bg-[#1C1410] text-[#EBCF8F] shadow-sm'
                : 'border border-[#B08A4A]/45 bg-white text-[#1C1410] hover:border-[#8A672C]'
                }`}
            >
              ✦ Hỗ trợ Thử đồ AI
            </button>

            <button
              type="button"
              data-testid="plp-filter-mysize"
              aria-pressed={isMySizeFilterActive}
              onClick={() => void handleToggleMySize()}
              className={`rounded-full px-4 py-1.5 text-xs font-medium transition-colors ${isMySizeFilterActive
                ? 'bg-[#8A672C] text-[#FBF7EF] shadow-sm'
                : 'border border-[#8A672C] bg-[#FBF7EF] text-[#8A672C] hover:bg-[#1C1410] hover:text-[#EBCF8F]'
                }`}
            >
              ✓ Còn hàng theo Size của tôi
              {isMySizeFilterActive
                ? ` (${mySize})`
                : savedSizeHint
                  ? ` (${savedSizeHint})`
                  : ''}
            </button>
          </div>
        </div>

        {mySizeStatus ? (
          <p className="mt-3 text-xs text-[#5C4B41]">{mySizeStatus}</p>
        ) : null}

        {showQuickSizePicker ? (
          <div
            data-testid="plp-mysize-quick-picker"
            className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-4 py-3"
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[11px] font-medium uppercase tracking-[0.14em] text-[#8A672C]">
                Chọn nhanh Size của bạn:
              </span>
              {QUICK_MY_SIZES.map((sz) => (
                <button
                  key={sz}
                  type="button"
                  data-testid={`plp-quick-size-${sz}`}
                  onClick={() => handleApplyQuickMySize(sz)}
                  className="rounded-full border border-[#8A672C]/50 bg-white px-3.5 py-1 text-xs font-medium text-[#1C1410] transition-colors hover:bg-[#1C1410] hover:text-[#EBCF8F]"
                >
                  Size {sz}
                </button>
              ))}
            </div>
            <Link
              href={
                firstProductSlug
                  ? `/san-pham/${firstProductSlug}#pdp-size-advisor`
                  : '/phoi-do'
              }
              className="text-xs font-medium text-[#8A672C] underline underline-offset-4 hover:text-[#1C1410]"
            >
              Hoặc tính chuẩn theo số đo tại Cố vấn Size AI →
            </Link>
          </div>
        ) : null}
      </section>

      {dataSource === 'bff-unavailable' ? (
        <div
          data-testid="plp-bff-unavailable-banner"
          role="alert"
          className="mt-8 flex flex-col items-start justify-between gap-4 rounded-3xl border border-[#B08A4A]/45 bg-[#F4EBDA]/75 p-7 sm:flex-row sm:items-center"
        >
          <div className="space-y-1">
            <p className="text-[11px] font-semibold uppercase tracking-[0.2em] text-[#8A672C]">
              Mất kết nối máy chủ danh mục
            </p>
            <p className="font-editorial text-2xl text-[#1C1410]">
              Không thể tải danh sách sản phẩm lúc này
            </p>
            <p className="text-xs text-[#5C4B41]">
              {connectionError ||
                'Không thể kết nối tới máy chủ danh mục sản phẩm (BFF). Vui lòng thử tải lại trang.'}
            </p>
          </div>
          <button
            type="button"
            onClick={() => router.refresh()}
            className="shrink-0 cursor-pointer rounded-full bg-[#1C1410] px-6 py-2.5 text-xs uppercase tracking-[0.18em] text-[#EBCF8F] transition-opacity hover:opacity-90"
          >
            Thử tải lại
          </button>
        </div>
      ) : null}

      {loading ? (
        <div
          className="mt-8 grid gap-6 sm:grid-cols-2 lg:grid-cols-4"
          aria-busy="true"
          aria-label="Đang lọc danh mục sản phẩm"
        >
          {Array.from({ length: 8 }).map((_, idx) => (
            <div
              key={`catalog-skeleton-${idx}`}
              className="flex flex-col rounded-3xl border border-[#B08A4A]/20 bg-[#FBF7EF] p-3.5"
            >
              <div className="atelier-skeleton aspect-[3/4] w-full rounded-2xl" />
              <div className="mt-3.5 space-y-2 px-1">
                <div className="atelier-skeleton h-2.5 w-20 rounded-full" />
                <div className="atelier-skeleton h-6 w-4/5 rounded-lg" />
                <div className="atelier-skeleton h-3 w-3/5 rounded-full" />
                <div className="mt-3 flex items-center justify-between border-t border-[#B08A4A]/15 pt-2.5">
                  <div className="flex gap-1">
                    <span className="atelier-skeleton h-3.5 w-3.5 rounded-full" />
                    <span className="atelier-skeleton h-3.5 w-3.5 rounded-full" />
                  </div>
                  <div className="atelier-skeleton h-5 w-24 rounded-md" />
                </div>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="mt-8 grid gap-6 sm:grid-cols-2 lg:grid-cols-4">
          {products.map((product) => {
            // Always keep primary lookbook image with smooth hover zoom (no flatUrl swap)
            const { lookbookUrl } = getPrimaryVariantImage(product, 0);
            const firstVariant = product.variants[0];
            const hoverGalleryUrl =
              firstVariant?.lookbookGalleryUrls?.find(
                (url) => typeof url === 'string' && url.trim().length > 0 && url !== lookbookUrl,
              ) ?? null;
            const firstSku =
              firstVariant?.skus.find((s) => s.inStock) ?? firstVariant?.skus[0];
            const flashItem = findFlashSaleForProduct(product, flashLookup);
            const basePrice = firstSku?.basePriceVnd ?? product.minPriceVnd;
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
                ? Math.round(((comparePrice - displayPrice) / comparePrice) * 100)
                : 0;
            const isLowStock = product.stockStatusSummary === 'LOW_STOCK';
            const isOutOfStock = product.stockStatusSummary === 'OUT_OF_STOCK';

            const dragPayload = {
              productId: product.id,
              variantId: firstVariant?.id,
              slug: product.slug,
              name: product.name,
              imageUrl: lookbookUrl,
              colorName: firstVariant?.colorName,
              colorHex: firstVariant?.colorHex,
              priceVnd: displayPrice,
              garmentCategory: product.tryonGarmentCategory,
            };

            return (
              <article
                key={product.id}
                draggable={product.isTryonEnabled}
                onDragStart={(event) => {
                  if (!product.isTryonEnabled) return;
                  attachTryVibeGarmentDragData(event.dataTransfer, dragPayload);
                }}
                className="group flex flex-col rounded-3xl border border-[#B08A4A]/25 bg-[#FBF7EF] p-3.5 transition-all hover:border-[#8A672C] hover:shadow-lg"
              >
                <div className="relative aspect-[3/4] overflow-hidden rounded-2xl bg-[#F4EBDA]">
                  <Link
                    href={`/san-pham/${product.slug}`}
                    data-cursor="view"
                    data-cursor-label="XEM"
                    className="block h-full w-full"
                  >
                    {lookbookUrl ? (
                      <img
                        src={lookbookUrl}
                        alt={product.name}
                        width={600}
                        height={800}
                        loading="lazy"
                        decoding="async"
                        className={
                          hoverGalleryUrl
                            ? 'h-full w-full object-cover transition-all duration-500 group-hover:scale-[1.03] group-hover:opacity-0'
                            : 'h-full w-full object-cover transition-transform duration-700 ease-out group-hover:scale-[1.06]'
                        }
                      />
                    ) : (
                      <div className="flex h-full w-full flex-col items-center justify-center bg-gradient-to-b from-[#F4EBDA] to-[#EAE0CC] text-center">
                        <span className="font-editorial text-3xl font-light tracking-[0.22em] text-[#8A672C]">
                          T&amp;V
                        </span>
                        <span className="mt-1.5 text-[10px] uppercase tracking-[0.2em] text-[#7A6A5B]">
                          Đang cập nhật ảnh
                        </span>
                      </div>
                    )}
                    {hoverGalleryUrl ? (
                      <img
                        src={hoverGalleryUrl}
                        alt={`${product.name} — góc chụp chi tiết`}
                        width={600}
                        height={800}
                        loading="lazy"
                        decoding="async"
                        className="absolute inset-0 h-full w-full object-cover opacity-0 transition-all duration-500 group-hover:scale-[1.03] group-hover:opacity-100"
                      />
                    ) : null}
                  </Link>

                  <div className="absolute top-3 right-3 z-10">
                    <WishlistButton
                      productId={product.id}
                      preferredSkuId={firstSku?.id}
                      variantId={firstVariant?.id}
                      productName={product.name}
                      priceVnd={displayPrice}
                    />
                  </div>

                  {product.isTryonEnabled ? (
                    <>
                      <button
                        type="button"
                        data-testid={`plp-pip-tryon-${product.slug}`}
                        onClick={() => pipMirrorStore.openOrSwapInPip(dragPayload)}
                        title="Mở Gương Nổi PiP hoặc kéo thẻ này thả vào gương"
                        className="absolute top-3 left-3 z-10 cursor-pointer rounded-full border border-[#EBCF8F]/65 bg-[#1C1410]/86 px-2.5 py-1 text-[10px] font-medium tracking-[0.08em] text-[#EBCF8F] backdrop-blur-sm transition-all hover:bg-[#EBCF8F] hover:text-[#1C1410]"
                      >
                        + Thử Ngay
                      </button>
                      <Link
                        href={`/san-pham/${product.slug}?tryon=1`}
                        className="absolute right-3 bottom-3 rounded-full bg-[#1C1410]/90 px-3 py-1 text-[10px] uppercase tracking-[0.16em] text-[#EBCF8F]"
                      >
                        ✦ Ướm thử AI
                      </Link>
                    </>
                  ) : null}

                  {discountPct > 0 || isLowStock || isOutOfStock ? (
                    <div className="pointer-events-none absolute bottom-3 left-3 z-10 flex flex-wrap gap-1.5">
                      {discountPct > 0 ? (
                        <span className="rounded-full bg-[#8B2E2E] px-2.5 py-0.5 font-mono text-[10px] font-semibold tracking-[0.06em] text-[#FFFDF9] shadow-sm">
                          −{discountPct}%
                        </span>
                      ) : null}
                      {isOutOfStock ? (
                        <span className="rounded-full bg-[#1C1410]/85 px-2.5 py-0.5 text-[10px] font-medium text-[#FBF7EF]">
                          Tạm hết hàng
                        </span>
                      ) : isLowStock ? (
                        <span className="rounded-full bg-[#FBF4E4]/95 px-2.5 py-0.5 text-[10px] font-medium text-[#8B2E2E] ring-1 ring-[#B08A4A]/40">
                          Sắp hết hàng
                        </span>
                      ) : null}
                    </div>
                  ) : null}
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
                      href={`/san-pham/${product.slug}`}
                      className="font-editorial mt-1 block text-2xl leading-tight text-[#1C1410] hover:text-[#8A672C]"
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
                      <span className="font-editorial text-xl text-[#8A672C]">
                        {FORMAT_VND(displayPrice)}
                      </span>
                      {comparePrice ? (
                        <span className="ml-1.5 text-[11px] text-[#7A6A5B] line-through">
                          {FORMAT_VND(comparePrice)}
                        </span>
                      ) : null}
                    </div>
                  </div>

                  <div className="mt-2.5 flex items-center gap-2">
                    <button
                      type="button"
                      data-testid={`plp-quick-add-${product.slug}`}
                      disabled={isOutOfStock}
                      onClick={() => openQuickBagDrawer(product)}
                      className="flex-1 cursor-pointer rounded-full bg-[#1C1410] px-3 py-2 text-[10.5px] font-medium uppercase tracking-[0.14em] text-[#EBCF8F] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
                    >
                      {isOutOfStock ? 'Tạm hết hàng' : '+ Thêm giỏ'}
                    </button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Full Pagination Controls (`PaginationBar` standard with 12/24/48 pageSize) */}
      {!loading && totalCount > 0 ? (
        <PaginationBar
          page={currentPage}
          totalPages={totalPages}
          totalItems={totalCount}
          pageSize={currentPageSize}
          pageSizeOptions={[12, 24, 48]}
          itemLabel="thiết kế"
          scrollTargetRef={catalogTopRef}
          alwaysShow
          ariaLabel="Phân trang bộ sưu tập"
          testId="plp-pagination"
          prevTestId="plp-page-prev"
          nextTestId="plp-page-next"
          onPageChange={(nextPage) =>
            updateFilter('page', String(Math.max(1, nextPage)))
          }
          onPageSizeChange={(nextSize) =>
            updateFilters({ pageSize: String(nextSize), page: '' })
          }
        />
      ) : null}

      {!loading && products.length === 0 && dataSource !== 'bff-unavailable' ? (
        <div
          data-testid="plp-empty-state"
          className="mt-10 rounded-3xl border border-[#B08A4A]/25 bg-[#F4EBDA]/50 p-10 text-center"
        >
          <p className="font-editorial text-3xl text-[#1C1410]">
            {hasAnyActiveFilter
              ? 'Không tìm thấy thiết kế phù hợp'
              : 'Bộ sưu tập hiện chưa có sản phẩm nào'}
          </p>
          <p className="mt-2 text-xs text-[#7A6A5B]">
            {hasAnyActiveFilter
              ? 'Thử bỏ bớt bộ lọc kích cỡ, nhóm màu hoặc tìm kiếm từ khóa khác.'
              : 'Các thiết kế mới sẵn kho XS–XL sẽ xuất hiện ngay tại đây khi cửa hàng xuất bản.'}
          </p>
          {hasAnyActiveFilter ? (
            <Link
              href="/bo-suu-tap"
              className="mt-5 inline-block rounded-full bg-[#1C1410] px-6 py-2.5 text-xs uppercase tracking-[0.18em] text-[#EBCF8F]"
            >
              Đặt lại bộ lọc
            </Link>
          ) : (
            <Link
              href="/"
              className="mt-5 inline-block rounded-full bg-[#1C1410] px-6 py-2.5 text-xs uppercase tracking-[0.18em] text-[#EBCF8F]"
            >
              Quay về trang chủ
            </Link>
          )}
        </div>
      ) : null}
    </div>
  );
}
