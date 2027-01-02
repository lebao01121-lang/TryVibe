'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FitType,
  Gender,
  PERSONALIZED_SIGNAL_LABELS_VI,
  PersonalizedSignalTag,
  ProductStatus,
  SizeCode,
  StockStatusSummary,
  StretchLevel,
  TryOnGarmentCategory,
  TryOnMode,
  resolveYaMeTryOnCategory,
  type CartDto,
  type PersonalizedRecommendationItem,
  type PersonalizedRecommendationSurface,
  type PersonalizedRecommendationsResponse,
  type ProductSpuDto,
} from '@atelier/contracts';
import {
  BODY_PROFILE_UPDATED_EVENT,
  loadSharedBodyProfile,
  type SharedBodyProfileV1,
} from '@/components/AnatomicalFitVisualizer';
import { showAtelierToast } from '@/components/AtelierToastProvider';
import { RetailProductCard } from '@/components/RetailProductCard';
import { WishlistButton } from '@/components/WishlistButton';
import { apiFetch, getStoredSession, subscribeSession } from '@/lib/api-client';
import {
  getCurrentReturnPath,
  requireStorefrontAuthForService,
} from '@/lib/auth-gate';
import { emitPixelEvent } from '@/lib/attribution';
import {
  FORMAT_VND,
  getPrimaryVariantImage,
  type ActiveFlashSaleItemView,
} from '@/lib/catalog-data';
import { normalizeMediaUrl } from '@/lib/media-url';
import { ensureGsapRegistered, ScrollTrigger } from '@/lib/gsap-setup';
import {
  emitCartUpdated,
  openVirtualTryOnModal,
  type OpenTryOnOptions,
  type TryOnGarmentRef,
} from '@/lib/storefront-actions';

export interface PersonalizedRecommendationsShelfProps {
  surface: PersonalizedRecommendationSurface;
  excludeProductId?: string;
  excludeProductIds?: readonly string[];
  excludeProductSlugs?: readonly string[];
  preferredSizeOverride?: string | null;
  limit?: number;
  enabled?: boolean;
  catalogProducts?: readonly ProductSpuDto[];
  onItemAddedToCart?: (
    cart: CartDto,
    item: PersonalizedRecommendationItem,
  ) => void;
  onNavigate?: () => void;
  className?: string;
}

const SIGNAL_BADGE_STYLES: Record<
  PersonalizedSignalTag,
  { badgeClass: string; dotClass: string; fallbackLabel: string }
> = {
  [PersonalizedSignalTag.BODY_FIT_MATCH]: {
    badgeClass: 'border-[#15803D]/25 bg-[#FFFFFF]/95 text-[#15803D]',
    dotClass: 'bg-[#15803D]',
    fallbackLabel: 'Phù hợp số đo của bạn',
  },
  [PersonalizedSignalTag.TRYON_SIGNAL]: {
    badgeClass: 'border-[#111111] bg-[#111111] text-[#FFFFFF]',
    dotClass: 'bg-[#FFFFFF]',
    fallbackLabel: 'Từ Phòng Thử Đồ 3D',
  },
  [PersonalizedSignalTag.CHAT_INTENT]: {
    badgeClass: 'border-[#E5E5E3] bg-[#FFFFFF]/95 text-[#111111]',
    dotClass: 'bg-[#111111]',
    fallbackLabel: 'Liên quan trò chuyện Stylist',
  },
  [PersonalizedSignalTag.WISHLIST]: {
    badgeClass: 'border-[#C81E1E]/25 bg-[#FFFFFF]/95 text-[#C81E1E]',
    dotClass: 'bg-[#C81E1E]',
    fallbackLabel: 'Trong danh sách yêu thích',
  },
  [PersonalizedSignalTag.RFM_SEGMENT]: {
    badgeClass: 'border-[#111111] bg-[#F6F6F5] text-[#111111]',
    dotClass: 'bg-[#111111]',
    fallbackLabel: 'Đặc quyền khách hàng VIP',
  },
  [PersonalizedSignalTag.TRENDING_SEASON]: {
    badgeClass: 'border-[#E5E5E3] bg-[#FFFFFF]/95 text-[#666660]',
    dotClass: 'bg-[#666660]',
    fallbackLabel: 'Xu hướng mùa này',
  },
};

function getSignalLabelVi(tag: PersonalizedSignalTag, fallbackReason?: string): string {
  return (
    PERSONALIZED_SIGNAL_LABELS_VI[tag] ??
    SIGNAL_BADGE_STYLES[tag]?.fallbackLabel ??
    fallbackReason ??
    'Xu hướng mùa này'
  );
}

function resolveRecoTryOnCategory(
  item: PersonalizedRecommendationItem,
  catalogProduct: ProductSpuDto | null,
): TryOnGarmentCategory {
  if (catalogProduct?.tryonGarmentCategory === TryOnGarmentCategory.NONE) {
    return TryOnGarmentCategory.NONE;
  }
  const probe = `${item.categorySlug ?? ''} ${item.categoryName ?? ''} ${item.slug} ${item.name}`;
  const inferred = resolveYaMeTryOnCategory(probe);
  if (inferred === TryOnGarmentCategory.NONE) return TryOnGarmentCategory.NONE;
  return catalogProduct?.tryonGarmentCategory ?? inferred;
}

function inferTryOnSlot(
  item: PersonalizedRecommendationItem,
  catalogProduct: ProductSpuDto | null,
): 'upper' | 'lower' | 'onePiece' | 'outerwear' | null {
  const cat = resolveRecoTryOnCategory(item, catalogProduct);
  if (cat === TryOnGarmentCategory.NONE) return null;
  if (cat === TryOnGarmentCategory.OVERALL) return 'onePiece';
  if (cat === TryOnGarmentCategory.LOWER) return 'lower';
  const text = `${item.categorySlug ?? ''} ${item.categoryName ?? ''} ${item.slug} ${item.name}`.toLowerCase();
  if (/\b(ao[-_\s]?khoac|áo khoác|blazer|bomber|hoodie|trench|cardigan|jacket)\b/.test(text)) {
    return 'outerwear';
  }
  return 'upper';
}

function resolveSkuFromCatalogProduct(
  product: ProductSpuDto,
  preferredSize: string | null,
): { skuId: string; variantId: string; sizeCode: string } | null {
  const normalizedSize = preferredSize?.trim().toUpperCase() || null;
  if (normalizedSize) {
    for (const variant of product.variants) {
      const matched = variant.skus.find(
        (sku) => sku.sizeCode.toUpperCase() === normalizedSize && sku.inStock,
      );
      if (matched) {
        return { skuId: matched.id, variantId: variant.id, sizeCode: matched.sizeCode };
      }
    }
  }
  for (const variant of product.variants) {
    const inStockSku = variant.skus.find((sku) => sku.inStock);
    if (inStockSku) {
      return { skuId: inStockSku.id, variantId: variant.id, sizeCode: inStockSku.sizeCode };
    }
  }
  const firstVariant = product.variants[0];
  const firstSku = firstVariant?.skus[0];
  if (firstVariant && firstSku) {
    return { skuId: firstSku.id, variantId: firstVariant.id, sizeCode: firstSku.sizeCode };
  }
  return null;
}

function extractSingleProduct(payload: unknown): ProductSpuDto | null {
  if (!payload || typeof payload !== 'object') return null;
  const rec = payload as Record<string, unknown>;
  if (typeof rec.id === 'string' && Array.isArray(rec.variants)) {
    return rec as unknown as ProductSpuDto;
  }
  if (rec.product && typeof rec.product === 'object') {
    const prod = rec.product as Record<string, unknown>;
    if (typeof prod.id === 'string' && Array.isArray(prod.variants)) {
      return prod as unknown as ProductSpuDto;
    }
  }
  return null;
}

function buildFallbackProductDto(
  item: PersonalizedRecommendationItem,
  imageUrl: string | null,
): ProductSpuDto {
  const basePrice =
    item.originalPriceVnd && item.originalPriceVnd > item.priceVnd
      ? item.originalPriceVnd
      : item.priceVnd;
  return {
    id: item.productId,
    categoryId: item.categorySlug || 'cat-reco',
    categorySlug: item.categorySlug || 'bo-suu-tap',
    categoryName: item.categoryName || 'TryVibe Fashion Store',
    slug: item.slug,
    name: item.name,
    subtitle: item.inStockSizes.length > 0 ? `Sẵn size: ${item.inStockSizes.slice(0, 5).join(' · ')}` : null,
    brandName: 'TryVibe Fashion Store',
    description: item.reasonVi || item.name,
    fabricComposition:
      item.inStockSizes.length > 0
        ? `Sẵn size: ${item.inStockSizes.slice(0, 5).join(' · ')}`
        : item.categoryName || 'TryVibe Fashion Store',
    fitType: FitType.F3_REGULAR,
    stretchLevel: StretchLevel.LIGHT,
    fabricWeight: '',
    gender: Gender.MEN,
    isTryonEnabled:
      item.isTryonEnabled &&
      resolveRecoTryOnCategory(item, null) !== TryOnGarmentCategory.NONE,
    tryonGarmentCategory: resolveRecoTryOnCategory(item, null),
    tryonFlatAssetUrl: imageUrl,
    fitCalibrationNote: null,
    minPriceVnd: item.priceVnd,
    stockStatusSummary: StockStatusSummary.IN_STOCK,
    status: ProductStatus.PUBLISHED,
    sizeChartId: null,
    occasionSlugs: [],
    seasonSlugs: [],
    variants: [
      {
        id: `${item.productId}-v0`,
        productId: item.productId,
        colorName: 'Tiêu chuẩn',
        colorHex: '#111111',
        lookbookMainUrl: imageUrl,
        rackFrontAssetId: null,
        rackBackAssetId: null,
        studioLayerAssetId: null,
        tryonFlatPreviewUrl: imageUrl,
        layerSpecJsonb: null,
        skus: [
          {
            id: item.defaultSkuId ?? `${item.productId}-sku0`,
            variantId: `${item.productId}-v0`,
            skuCode: item.slug,
            sizeCode: (item.matchedSizeCode as SizeCode) || SizeCode.M,
            basePriceVnd: basePrice,
            salePriceVnd: item.priceVnd,
            weightGrams: 300,
            inStock: true,
            isReturnable: true,
          },
        ],
      },
    ],
    createdAt: '',
    updatedAt: '',
  };
}

export function PersonalizedRecommendationsShelf({
  surface,
  excludeProductId,
  excludeProductIds,
  excludeProductSlugs,
  preferredSizeOverride,
  limit,
  enabled = true,
  catalogProducts,
  onItemAddedToCart,
  onNavigate,
  className = '',
}: PersonalizedRecommendationsShelfProps) {
  const effectiveLimit = limit ?? (surface === 'cart' ? 3 : 4);

  const [savedPreferredSize, setSavedPreferredSize] = useState<string | null>(null);
  const [sessionVersion, setSessionVersion] = useState(0);
  const [loading, setLoading] = useState(false);
  const [hasSettled, setHasSettled] = useState(false);
  const [response, setResponse] =
    useState<PersonalizedRecommendationsResponse | null>(null);
  const [addingProductId, setAddingProductId] = useState<string | null>(null);
  const [recentlyAddedIds, setRecentlyAddedIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [brokenImageIds, setBrokenImageIds] = useState<Set<string>>(
    () => new Set(),
  );

  const addedTimersRef = useRef<Map<string, number>>(new Map());

  const catalogIndex = useMemo(() => {
    const byId = new Map<string, ProductSpuDto>();
    const bySlug = new Map<string, ProductSpuDto>();
    if (catalogProducts) {
      for (const p of catalogProducts) {
        byId.set(p.id, p);
        bySlug.set(p.slug, p);
      }
    }
    return { byId, bySlug };
  }, [catalogProducts]);

  useEffect(() => {
    const syncProfile = (profile?: SharedBodyProfileV1 | null) => {
      const current = profile ?? loadSharedBodyProfile();
      setSavedPreferredSize(current?.recommendedSize ?? null);
    };
    syncProfile();

    const onProfileUpdated = (event: Event) => {
      const detail = (event as CustomEvent<SharedBodyProfileV1>).detail;
      syncProfile(detail ?? null);
    };
    window.addEventListener(BODY_PROFILE_UPDATED_EVENT, onProfileUpdated);
    const unsubSession = subscribeSession(() => {
      setSessionVersion((v) => v + 1);
    });
    return () => {
      window.removeEventListener(BODY_PROFILE_UPDATED_EVENT, onProfileUpdated);
      unsubSession();
    };
  }, []);

  useEffect(() => {
    const timers = addedTimersRef.current;
    return () => {
      timers.forEach((timerId) => window.clearTimeout(timerId));
      timers.clear();
    };
  }, []);

  const effectivePreferredSize = useMemo(() => {
    const raw = preferredSizeOverride ?? savedPreferredSize;
    if (!raw) return null;
    const cleaned = raw.trim().toUpperCase();
    return cleaned.length > 0 ? cleaned : null;
  }, [preferredSizeOverride, savedPreferredSize]);

  const excludedIdKey = useMemo(() => {
    const ids = new Set<string>();
    if (excludeProductId?.trim()) ids.add(excludeProductId.trim());
    if (excludeProductIds) {
      for (const id of excludeProductIds) {
        if (id?.trim()) ids.add(id.trim());
      }
    }
    return Array.from(ids).sort().join(',');
  }, [excludeProductId, excludeProductIds]);

  const excludedSlugSet = useMemo(() => {
    const slugs = new Set<string>();
    if (excludeProductSlugs) {
      for (const slug of excludeProductSlugs) {
        if (slug?.trim()) slugs.add(slug.trim());
      }
    }
    return slugs;
  }, [excludeProductSlugs]);

  const excludedIdSet = useMemo(() => {
    if (!excludedIdKey) return new Set<string>();
    return new Set(excludedIdKey.split(',').filter(Boolean));
  }, [excludedIdKey]);

  useEffect(() => {
    if (!enabled) return undefined;

    const controller = new AbortController();
    let cancelled = false;

    const params = new URLSearchParams();
    params.set('surface', surface);
    params.set('limit', String(effectiveLimit));
    if (excludeProductId?.trim()) {
      params.set('excludeProductId', excludeProductId.trim());
    }
    if (excludedIdKey) {
      params.set('excludeProductIds', excludedIdKey);
    }
    if (effectivePreferredSize) {
      params.set('preferredSize', effectivePreferredSize);
    }

    setLoading(true);

    void apiFetch<PersonalizedRecommendationsResponse>(
      `/bff/v1/storefront/recommendations/personalized?${params.toString()}`,
      {
        skipAuthRefresh: true,
        timeoutMs: 4500,
        signal: controller.signal,
      },
    )
      .then((res) => {
        if (cancelled) return;
        if (res.ok && res.data && Array.isArray(res.data.items)) {
          setResponse(res.data);
        } else {
          setResponse(null);
        }
        setLoading(false);
        setHasSettled(true);
      })
      .catch(() => {
        if (cancelled) return;
        setResponse(null);
        setLoading(false);
        setHasSettled(true);
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [
    enabled,
    surface,
    effectiveLimit,
    excludeProductId,
    excludedIdKey,
    effectivePreferredSize,
    sessionVersion,
  ]);

  const visibleItems = useMemo(() => {
    const raw = response?.items ?? [];
    return raw
      .filter(
        (item) =>
          !excludedIdSet.has(item.productId) &&
          !excludedIdSet.has(item.slug) &&
          !excludedSlugSet.has(item.slug),
      )
      .slice(0, effectiveLimit);
  }, [response?.items, excludedIdSet, excludedSlugSet, effectiveLimit]);

  useEffect(() => {
    if (surface !== 'home' || !hasSettled || typeof window === 'undefined') {
      return undefined;
    }
    const rafId = window.requestAnimationFrame(() => {
      try {
        ensureGsapRegistered();
        ScrollTrigger.refresh();
      } catch {
        // Ignore ScrollTrigger refresh errors during route transitions
      }
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [surface, hasSettled, visibleItems.length]);

  const findCatalogProduct = useCallback(
    (item: PersonalizedRecommendationItem): ProductSpuDto | null =>
      catalogIndex.byId.get(item.productId) ??
      catalogIndex.bySlug.get(item.slug) ??
      null,
    [catalogIndex],
  );

  const resolveItemImage = useCallback(
    (
      item: PersonalizedRecommendationItem,
      catalogProduct: ProductSpuDto | null,
    ): string | null => {
      if (brokenImageIds.has(item.productId)) return null;
      if (item.primaryImageUrl && item.primaryImageUrl.trim().length > 0) {
        const normalizedPrimary = normalizeMediaUrl(item.primaryImageUrl);
        if (normalizedPrimary) return normalizedPrimary;
      }
      if (catalogProduct) {
        return getPrimaryVariantImage(catalogProduct, 0).lookbookUrl;
      }
      return null;
    },
    [brokenImageIds],
  );

  const handleQuickAdd = useCallback(
    async (item: PersonalizedRecommendationItem) => {
      if (addingProductId) return;
      setAddingProductId(item.productId);

      const targetSize = item.matchedSizeCode ?? effectivePreferredSize ?? null;
      let catalogProduct = findCatalogProduct(item);
      let resolvedSku = catalogProduct
        ? resolveSkuFromCatalogProduct(catalogProduct, targetSize)
        : null;

      if (!resolvedSku) {
        const detailRes = await apiFetch<unknown>(
          `/bff/v1/storefront/products/${encodeURIComponent(item.slug)}`,
          { skipAuthRefresh: true, timeoutMs: 3500 },
        );
        if (detailRes.ok && detailRes.data) {
          catalogProduct = extractSingleProduct(detailRes.data);
          if (catalogProduct) {
            resolvedSku = resolveSkuFromCatalogProduct(catalogProduct, targetSize);
          }
        }
      }

      const skuIdToAdd = resolvedSku?.skuId ?? item.defaultSkuId ?? null;
      if (!skuIdToAdd) {
        setAddingProductId(null);
        showAtelierToast(
          `Vui lòng mở chi tiết "${item.name}" để chọn kích cỡ còn hàng.`,
          'warning',
        );
        return;
      }

      if (!getStoredSession()?.accessToken) {
        setAddingProductId(null);
        requireStorefrontAuthForService({
          type: 'ADD_TO_CART',
          productId: item.productId,
          ...(resolvedSku?.variantId ? { variantId: resolvedSku.variantId } : {}),
          skuId: skuIdToAdd,
          sizeCode: resolvedSku?.sizeCode ?? item.matchedSizeCode ?? undefined,
          quantity: 1,
          unitPriceVnd: item.priceVnd,
          productTitle: item.name,
          thumbnailUrl: resolveItemImage(item, catalogProduct) || undefined,
          openCartDrawer: true,
          returnPath: getCurrentReturnPath(),
          createdAt: Date.now(),
        });
        return;
      }

      const res = await apiFetch<CartDto>('/bff/v1/storefront/cart/items', {
        method: 'POST',
        skipAuthRefresh: true,
        body: JSON.stringify({
          skuId: skuIdToAdd,
          productId: item.productId,
          ...(resolvedSku?.variantId ? { variantId: resolvedSku.variantId } : {}),
          qty: 1,
          fromAiTryon: false,
        }),
      });

      setAddingProductId(null);

      if (res.ok && res.data) {
        emitCartUpdated(res.data);
        void emitPixelEvent({
          eventName: 'AddToCart',
          productIds: [item.productId],
          valueVnd: item.priceVnd,
        });

        const sizeNote = resolvedSku?.sizeCode
          ? ` (Size ${resolvedSku.sizeCode})`
          : item.matchedSizeCode
            ? ` (Size ${item.matchedSizeCode})`
            : '';

        if (onItemAddedToCart) {
          onItemAddedToCart(res.data, item);
        } else {
          showAtelierToast(
            `Đã thêm "${item.name}"${sizeNote} vào giỏ hàng TryVibe.`,
            'success',
          );
        }

        setRecentlyAddedIds((prev) => new Set(prev).add(item.productId));

        const existingTimer = addedTimersRef.current.get(item.productId);
        if (existingTimer !== undefined) window.clearTimeout(existingTimer);
        const timerId = window.setTimeout(() => {
          addedTimersRef.current.delete(item.productId);
          setRecentlyAddedIds((prev) => {
            const next = new Set(prev);
            next.delete(item.productId);
            return next;
          });
        }, 2200);
        addedTimersRef.current.set(item.productId, timerId);
      } else {
        showAtelierToast(
          res.error?.message ||
            'Chưa thể thêm sản phẩm vào giỏ hàng lúc này. Vui lòng thử lại.',
          'error',
        );
      }
    },
    [
      addingProductId,
      effectivePreferredSize,
      findCatalogProduct,
      onItemAddedToCart,
      resolveItemImage,
    ],
  );

  const handleLaunchTryOn = useCallback(
    (item: PersonalizedRecommendationItem) => {
      const catalogProduct = findCatalogProduct(item);
      const resolvedSku = catalogProduct
        ? resolveSkuFromCatalogProduct(
            catalogProduct,
            item.matchedSizeCode ?? effectivePreferredSize,
          )
        : null;
      const imageUrl = resolveItemImage(item, catalogProduct);

      const garmentRef: TryOnGarmentRef = {
        productId: item.productId,
        ...(resolvedSku?.variantId ? { variantId: resolvedSku.variantId } : {}),
        ...(resolvedSku?.skuId || item.defaultSkuId
          ? { skuId: resolvedSku?.skuId ?? item.defaultSkuId ?? undefined }
          : {}),
        slug: item.slug,
        productName: item.name,
        imageUrl,
      };

      const slot = inferTryOnSlot(item, catalogProduct);
      if (!slot) return;
      const opts: OpenTryOnOptions = {
        mode: TryOnMode.SINGLE,
        ...(slot === 'onePiece'
          ? { onePiece: garmentRef }
          : slot === 'lower'
            ? { lower: garmentRef }
            : slot === 'outerwear'
              ? { outerwear: garmentRef }
              : { upper: garmentRef }),
      };

      openVirtualTryOnModal(opts);
    },
    [effectivePreferredSize, findCatalogProduct, resolveItemImage],
  );

  if (!enabled) return null;

  if (loading && !hasSettled) {
    if (surface === 'cart') {
      return (
        <section
          aria-busy="true"
          aria-label="Đang tải gợi ý hoàn thiện bản phối"
          data-testid="personalized-reco-skeleton-cart"
          className={`rounded-xl border border-[#E5E5E3] bg-[#F6F6F5] p-3.5 ${className}`}
        >
          <div className="h-2.5 w-36 animate-pulse rounded bg-[#E5E5E3]" />
          <div className="mt-1.5 h-5 w-60 animate-pulse rounded bg-[#E5E5E3]" />
          <div className="mt-3 space-y-2.5">
            {Array.from({ length: Math.min(2, effectiveLimit) }).map((_, idx) => (
              <div
                key={`cart-reco-skel-${idx}`}
                className="flex items-center gap-3 rounded-lg border border-[#E5E5E3] bg-[#FFFFFF] p-2.5"
              >
                <div className="h-20 w-14 shrink-0 animate-pulse rounded bg-[#F6F6F5]" />
                <div className="flex-1 space-y-2">
                  <div className="h-3 w-28 animate-pulse rounded bg-[#F6F6F5]" />
                  <div className="h-4 w-4/5 animate-pulse rounded bg-[#F6F6F5]" />
                  <div className="h-3.5 w-24 animate-pulse rounded bg-[#F6F6F5]" />
                </div>
              </div>
            ))}
          </div>
        </section>
      );
    }

    const wrapperClass =
      surface === 'home'
        ? 'border-b border-[#E5E5E3] bg-[#FFFFFF] py-12 sm:py-14'
        : 'mt-12 border-t border-[#E5E5E3] pt-10';
    const innerClass =
      surface === 'home' ? 'mx-auto max-w-7xl px-4 sm:px-6 lg:px-10' : '';

    return (
      <section
        aria-busy="true"
        aria-label="Đang tải tuyển chọn dành riêng cho bạn"
        data-nav-theme={surface === 'home' ? 'light' : undefined}
        data-testid={`personalized-reco-skeleton-${surface}`}
        className={`${wrapperClass} ${className}`}
      >
        <div className={innerClass}>
          <div className="h-3 w-44 animate-pulse rounded bg-[#F6F6F5]" />
          <div className="mt-2 h-8 w-72 animate-pulse rounded bg-[#F6F6F5]" />
          <div className="mt-6 grid gap-5 sm:grid-cols-2 lg:grid-cols-4">
            {Array.from({ length: effectiveLimit }).map((_, idx) => (
              <div
                key={`reco-skel-${surface}-${idx}`}
                className="flex flex-col overflow-hidden rounded-xl border border-[#E5E5E3] bg-[#FFFFFF]"
              >
                <div className="aspect-[3/4] w-full animate-pulse bg-[#F6F6F5]" />
                <div className="space-y-2 p-3.5">
                  <div className="h-3.5 w-32 animate-pulse rounded bg-[#F6F6F5]" />
                  <div className="h-4 w-4/5 animate-pulse rounded bg-[#F6F6F5]" />
                  <div className="h-4 w-24 animate-pulse rounded bg-[#F6F6F5]" />
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>
    );
  }

  if (visibleItems.length === 0) return null;

  const activeSignals = (response?.signalsUsed ?? []).slice(0, 3);
  const resolvedPreferredSize = response?.preferredSize ?? effectivePreferredSize;

  // COMPACT SURFACE: CART DRAWER CROSS-SELL STRIP
  if (surface === 'cart') {
    return (
      <section
        data-testid="personalized-reco-shelf-cart"
        aria-label="Gợi ý hoàn thiện bản phối dành riêng cho bạn"
        className={`rounded-xl border border-[#E5E5E3] bg-[#F6F6F5] p-3.5 ${className}`}
      >
        <div className="flex items-start justify-between gap-2">
          <div>
            <p className="text-[10.5px] font-medium uppercase tracking-[0.14em] text-[#666660]">
              Tuyển chọn dành riêng cho bạn
            </p>
            <h3 className="mt-0.5 text-sm font-semibold leading-snug text-[#111111]">
              Gợi ý hoàn thiện bản phối
            </h3>
          </div>
          {resolvedPreferredSize ? (
            <span className="shrink-0 rounded-md border border-[#15803D]/25 bg-[#15803D]/10 px-2 py-0.5 text-[10.5px] font-medium text-[#15803D]">
              Size {resolvedPreferredSize}
            </span>
          ) : null}
        </div>

        <ul className="mt-3 space-y-2">
          {visibleItems.map((item) => {
            const catalogProduct = findCatalogProduct(item);
            const imageUrl = resolveItemImage(item, catalogProduct);
            const resolvedSku = catalogProduct
              ? resolveSkuFromCatalogProduct(
                  catalogProduct,
                  item.matchedSizeCode ?? resolvedPreferredSize,
                )
              : null;
            const signalStyle =
              SIGNAL_BADGE_STYLES[item.primarySignalTag] ??
              SIGNAL_BADGE_STYLES[PersonalizedSignalTag.TRENDING_SEASON];
            const signalLabel = getSignalLabelVi(
              item.primarySignalTag,
              item.reasonVi,
            );
            const hasDiscount =
              Boolean(item.originalPriceVnd) &&
              (item.originalPriceVnd ?? 0) > item.priceVnd;
            const discountPct =
              item.flashSaleDiscountPct ??
              (hasDiscount && item.originalPriceVnd
                ? Math.round(
                    ((item.originalPriceVnd - item.priceVnd) /
                      item.originalPriceVnd) *
                      100,
                  )
                : null);
            const canTryOn =
              resolveRecoTryOnCategory(item, catalogProduct) !==
                TryOnGarmentCategory.NONE &&
              (item.isTryonEnabled || Boolean(catalogProduct?.isTryonEnabled));
            const isAdding = addingProductId === item.productId;
            const isJustAdded = recentlyAddedIds.has(item.productId);

            return (
              <li
                key={item.productId}
                data-testid="personalized-reco-card"
                className="flex items-start gap-3 rounded-lg border border-[#E5E5E3] bg-[#FFFFFF] p-2.5 transition hover:border-[#111111]/40"
              >
                <Link
                  href={`/san-pham/${encodeURIComponent(item.slug)}`}
                  onClick={onNavigate}
                  className="relative h-20 w-14 shrink-0 overflow-hidden rounded-md border border-[#E5E5E3] bg-[#F6F6F5]"
                >
                  {imageUrl ? (
                    <img
                      src={imageUrl}
                      alt={item.name}
                      loading="lazy"
                      decoding="async"
                      onError={() =>
                        setBrokenImageIds((prev) =>
                          new Set(prev).add(item.productId),
                        )
                      }
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center text-xs font-semibold text-[#666660]">
                      TV
                    </div>
                  )}
                  {item.isFlashSale ? (
                    <span className="absolute top-1 left-1 rounded bg-[#C81E1E] px-1.5 py-0.5 text-[8.5px] font-semibold text-white tabular-nums">
                      {discountPct ? `-${discountPct}%` : 'SALE'}
                    </span>
                  ) : null}
                </Link>

                <div className="min-w-0 flex-1">
                  <div className="flex items-start justify-between gap-1.5">
                    <span
                      data-testid="personalized-reco-signal-badge"
                      className={`inline-flex max-w-full items-center gap-1 truncate rounded-md border px-1.5 py-0.5 text-[9.5px] font-medium ${signalStyle.badgeClass}`}
                    >
                      <span
                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${signalStyle.dotClass}`}
                        aria-hidden="true"
                      />
                      <span className="truncate">{signalLabel}</span>
                    </span>
                    <WishlistButton
                      productId={item.productId}
                      preferredSkuId={
                        resolvedSku?.skuId ?? item.defaultSkuId ?? undefined
                      }
                      variantId={resolvedSku?.variantId}
                      productName={item.name}
                      priceVnd={item.priceVnd}
                      className="!h-6 !w-6 shrink-0 border-[#E5E5E3] bg-[#FFFFFF]"
                    />
                  </div>

                  <Link
                    href={`/san-pham/${encodeURIComponent(item.slug)}`}
                    onClick={onNavigate}
                    title={item.name}
                    className="mt-1 block truncate text-xs font-medium text-[#111111] hover:text-[#666660]"
                  >
                    {item.name}
                  </Link>

                  <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 tabular-nums">
                    <span
                      className={`whitespace-nowrap text-xs font-semibold ${
                        hasDiscount ? 'text-[#C81E1E]' : 'text-[#111111]'
                      }`}
                    >
                      {FORMAT_VND(item.priceVnd)}
                    </span>
                    {hasDiscount && item.originalPriceVnd ? (
                      <span className="whitespace-nowrap text-[10.5px] text-[#666660] line-through">
                        {FORMAT_VND(item.originalPriceVnd)}
                      </span>
                    ) : null}
                    {item.matchedSizeCode ? (
                      <span className="rounded border border-[#15803D]/25 bg-[#15803D]/10 px-1.5 py-0.5 text-[9.5px] font-medium text-[#15803D]">
                        Hợp size {item.matchedSizeCode}
                      </span>
                    ) : null}
                  </div>

                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      disabled={isAdding}
                      data-testid="personalized-reco-quick-add"
                      onClick={() => void handleQuickAdd(item)}
                      className="cursor-pointer rounded-md bg-[#111111] px-2.5 py-1 text-[10.5px] font-medium text-[#FFFFFF] transition hover:bg-[#111111]/88 disabled:opacity-50"
                    >
                      {isAdding
                        ? 'Đang thêm...'
                        : isJustAdded
                          ? '✓ Đã thêm'
                          : '+ Thêm vào giỏ'}
                    </button>
                    {canTryOn ? (
                      <button
                        type="button"
                        data-testid="personalized-reco-tryon-btn"
                        onClick={() => handleLaunchTryOn(item)}
                        className="cursor-pointer rounded-md border border-[#E5E5E3] bg-[#FFFFFF] px-2.5 py-1 text-[10.5px] font-medium text-[#111111] transition hover:border-[#111111]"
                      >
                        Thử 3D
                      </button>
                    ) : null}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      </section>
    );
  }

  // 4-CARD MINIMALIST RETAIL SHELF: HOME & PDP SURFACES
  const isHome = surface === 'home';
  const sectionClass = isHome
    ? 'border-b border-[#E5E5E3] bg-[#FFFFFF] py-12 sm:py-14 text-[#111111]'
    : 'mt-12 border-t border-[#E5E5E3] pt-10';
  const containerClass = isHome ? 'mx-auto max-w-7xl px-4 sm:px-6 lg:px-10' : '';

  return (
    <section
      data-nav-theme={isHome ? 'light' : undefined}
      data-testid={`personalized-reco-shelf-${surface}`}
      aria-labelledby={`personalized-reco-heading-${surface}`}
      className={`${sectionClass} ${className}`}
    >
      <div className={containerClass}>
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="max-w-2xl">
            <p className="text-xs font-medium uppercase tracking-[0.14em] text-[#666660]">
              {response?.personalized
                ? 'Cá nhân hóa theo Gu & Số đo · TryVibe Fashion Store'
                : 'Tuyển chọn theo mùa · TryVibe Fashion Store'}
            </p>
            <h2
              id={`personalized-reco-heading-${surface}`}
              className="mt-1 text-2xl font-semibold tracking-tight text-[#111111] sm:text-3xl"
            >
              Tuyển chọn dành riêng cho bạn
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-[#666660] sm:text-sm">
              {isHome
                ? 'Gợi ý sản phẩm sẵn kho theo số đo cơ thể, lịch sử Thử Đồ 3D và xu hướng nổi bật.'
                : 'Sản phẩm đồng điệu được chọn lọc dựa trên vóc dáng, lịch sử Thử Đồ 3D và danh sách yêu thích của bạn.'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {resolvedPreferredSize ? (
              <span className="inline-flex items-center gap-1.5 rounded-md border border-[#15803D]/25 bg-[#15803D]/10 px-2.5 py-1 text-xs font-medium text-[#15803D]">
                <span className="h-1.5 w-1.5 rounded-full bg-[#15803D]" aria-hidden="true" />
                Ưu tiên Size {resolvedPreferredSize}
              </span>
            ) : null}
            {response?.personalized && activeSignals.length > 0
              ? activeSignals.map((sig) => {
                  const cfg =
                    SIGNAL_BADGE_STYLES[sig] ??
                    SIGNAL_BADGE_STYLES[PersonalizedSignalTag.TRENDING_SEASON];
                  return (
                    <span
                      key={sig}
                      className={`hidden items-center gap-1.5 rounded-md border px-2.5 py-1 text-[10.5px] font-medium sm:inline-flex ${cfg.badgeClass}`}
                    >
                      <span className={`h-1.5 w-1.5 rounded-full ${cfg.dotClass}`} aria-hidden="true" />
                      {getSignalLabelVi(sig)}
                    </span>
                  );
                })
              : null}
            <Link
              href="/bo-suu-tap"
              className="text-xs font-medium text-[#111111] underline underline-offset-4 transition-colors hover:text-[#666660]"
            >
              Khám phá toàn bộ →
            </Link>
          </div>
        </div>

        <div className="mt-6 grid gap-5 sm:grid-cols-2 lg:grid-cols-4">
          {visibleItems.map((item) => {
            const catalogProduct = findCatalogProduct(item);
            const imageUrl = resolveItemImage(item, catalogProduct);
            const cardProduct =
              catalogProduct ?? buildFallbackProductDto(item, imageUrl);

            const primaryStyle =
              SIGNAL_BADGE_STYLES[item.primarySignalTag] ??
              SIGNAL_BADGE_STYLES[PersonalizedSignalTag.TRENDING_SEASON];
            const primaryLabel = getSignalLabelVi(
              item.primarySignalTag,
              item.reasonVi,
            );

            const hasDiscount =
              Boolean(item.originalPriceVnd) &&
              (item.originalPriceVnd ?? 0) > item.priceVnd;
            const discountPct =
              item.flashSaleDiscountPct ??
              (hasDiscount && item.originalPriceVnd
                ? Math.round(
                    ((item.originalPriceVnd - item.priceVnd) /
                      item.originalPriceVnd) *
                      100,
                  )
                : null);

            const syntheticFlash: ActiveFlashSaleItemView | null =
              hasDiscount || item.isFlashSale
                ? {
                    flashSaleId: `reco-${item.productId}`,
                    endsAt: new Date(Date.now() + 86_400_000).toISOString(),
                    skuId: item.defaultSkuId ?? '',
                    productId: item.productId,
                    productSlug: item.slug,
                    productName: item.name,
                    flashPriceVnd: item.priceVnd,
                    originalPriceVnd: item.originalPriceVnd ?? undefined,
                    flashQuota: 0,
                    soldQty: 0,
                  }
                : null;

            const matchedSizeFromCatalog =
              !item.matchedSizeCode &&
              resolvedPreferredSize &&
              catalogProduct?.variants.some((v) =>
                v.skus.some(
                  (s) =>
                    s.sizeCode.toUpperCase() === resolvedPreferredSize &&
                    s.inStock,
                ),
              )
                ? resolvedPreferredSize
                : null;

            const displayMatchedSize =
              item.matchedSizeCode ?? matchedSizeFromCatalog;
            const isLowMatchedStock =
              item.matchedSizeAvailableQty != null &&
              item.matchedSizeAvailableQty > 0 &&
              item.matchedSizeAvailableQty <= 5;
            const canTryOn =
              resolveRecoTryOnCategory(item, catalogProduct) !==
                TryOnGarmentCategory.NONE &&
              (item.isTryonEnabled || Boolean(catalogProduct?.isTryonEnabled));
            const isAdding = addingProductId === item.productId;
            const isJustAdded = recentlyAddedIds.has(item.productId);

            return (
              <RetailProductCard
                key={item.productId}
                product={cardProduct}
                testId="personalized-reco-card"
                flashItem={syntheticFlash}
                recommendedSize={displayMatchedSize}
                onNavigate={onNavigate}
                onQuickTryOn={canTryOn ? () => handleLaunchTryOn(item) : undefined}
                topOverlayBadge={
                  <>
                    <span
                      data-testid="personalized-reco-signal-badge"
                      className={`inline-flex max-w-full items-center gap-1 rounded-md border px-2 py-0.5 text-[10px] font-medium ${primaryStyle.badgeClass}`}
                    >
                      <span
                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${primaryStyle.dotClass}`}
                        aria-hidden="true"
                      />
                      <span className="truncate">{primaryLabel}</span>
                    </span>
                    {item.isFlashSale ? (
                      <span
                        data-testid="personalized-reco-flash-badge"
                        className="inline-flex items-center rounded-md bg-[#C81E1E] px-2 py-0.5 text-[10px] font-semibold text-white tabular-nums"
                      >
                        Flash Sale{discountPct && discountPct > 0 ? ` -${discountPct}%` : ''}
                      </span>
                    ) : null}
                  </>
                }
                bottomLeftOverlayBadge={
                  displayMatchedSize ? (
                    <span
                      data-testid="personalized-reco-size-stock"
                      className={`pointer-events-none inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[10px] font-medium tabular-nums ${
                        isLowMatchedStock
                          ? 'border-[#C81E1E]/25 bg-[#FFFFFF]/95 text-[#C81E1E]'
                          : 'border-[#15803D]/25 bg-[#FFFFFF]/95 text-[#15803D]'
                      }`}
                    >
                      Size {displayMatchedSize}
                      {item.matchedSizeAvailableQty != null &&
                      item.matchedSizeAvailableQty > 0
                        ? ` · Còn ${item.matchedSizeAvailableQty}`
                        : ''}
                    </span>
                  ) : null
                }
                footerSlot={
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={isAdding}
                      data-testid="personalized-reco-quick-add"
                      onClick={() => void handleQuickAdd(item)}
                      className="flex-1 cursor-pointer rounded-lg bg-[#111111] px-3 py-2 text-xs font-medium text-[#FFFFFF] transition hover:bg-[#111111]/88 disabled:opacity-50"
                    >
                      {isAdding
                        ? 'Đang thêm...'
                        : isJustAdded
                          ? '✓ Đã thêm giỏ'
                          : 'Thêm nhanh'}
                    </button>
                    {canTryOn ? (
                      <button
                        type="button"
                        data-testid="personalized-reco-tryon-btn"
                        onClick={() => handleLaunchTryOn(item)}
                        className="cursor-pointer rounded-lg border border-[#E5E5E3] bg-[#FFFFFF] px-2.5 py-2 text-xs font-medium text-[#111111] transition hover:border-[#111111]"
                      >
                        Thử 3D
                      </button>
                    ) : null}
                  </div>
                }
              />
            );
          })}
        </div>
      </div>
    </section>
  );
}
