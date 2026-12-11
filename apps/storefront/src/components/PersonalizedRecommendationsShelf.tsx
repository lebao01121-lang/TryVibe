'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  PERSONALIZED_SIGNAL_LABELS_VI,
  PersonalizedSignalTag,
  TryOnGarmentCategory,
  TryOnMode,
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
import { WishlistButton } from '@/components/WishlistButton';
import { apiFetch, getStoredSession, subscribeSession } from '@/lib/api-client';
import {
  getCurrentReturnPath,
  requireStorefrontAuthForService,
} from '@/lib/auth-gate';
import { emitPixelEvent } from '@/lib/attribution';
import { FORMAT_VND, getPrimaryVariantImage } from '@/lib/catalog-data';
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
    badgeClass: 'border-[#2E6B47]/35 bg-[#EEF8F2]/95 text-[#1F5636]',
    dotClass: 'bg-[#2E6B47]',
    fallbackLabel: 'Phù hợp số đo của bạn',
  },
  [PersonalizedSignalTag.TRYON_SIGNAL]: {
    badgeClass: 'border-[#B08A4A]/65 bg-[#1C1410] text-[#EBCF8F]',
    dotClass: 'bg-[#EBCF8F]',
    fallbackLabel: 'Từ Phòng Thử Đồ AI',
  },
  [PersonalizedSignalTag.CHAT_INTENT]: {
    badgeClass: 'border-[#8A672C]/40 bg-[#F4EBDA] text-[#5C431C]',
    dotClass: 'bg-[#8A672C]',
    fallbackLabel: 'Liên quan trò chuyện Stylist',
  },
  [PersonalizedSignalTag.WISHLIST]: {
    badgeClass: 'border-[#8B2E2E]/35 bg-[#FFF5F4] text-[#8B2E2E]',
    dotClass: 'bg-[#8B2E2E]',
    fallbackLabel: 'Trong danh sách yêu thích',
  },
  [PersonalizedSignalTag.RFM_SEGMENT]: {
    badgeClass:
      'border-[#B08A4A]/65 bg-gradient-to-r from-[#F4EBDA] to-[#EBD9B4] text-[#4E3814]',
    dotClass: 'bg-[#B08A4A]',
    fallbackLabel: 'Đặc quyền khách hàng VIP',
  },
  [PersonalizedSignalTag.TRENDING_SEASON]: {
    badgeClass: 'border-[#B08A4A]/35 bg-[#FBF7EF]/95 text-[#7A5B26]',
    dotClass: 'bg-[#B08A4A]',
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

function inferTryOnSlot(
  item: PersonalizedRecommendationItem,
  catalogProduct: ProductSpuDto | null,
): 'upper' | 'lower' | 'onePiece' | 'outerwear' {
  if (catalogProduct?.tryonGarmentCategory === TryOnGarmentCategory.OVERALL) {
    return 'onePiece';
  }
  if (catalogProduct?.tryonGarmentCategory === TryOnGarmentCategory.LOWER) {
    return 'lower';
  }

  const text = `${item.categorySlug ?? ''} ${item.categoryName ?? ''} ${item.slug} ${item.name}`.toLowerCase();

  if (
    text.includes('dam-') ||
    text.includes('đầm') ||
    text.includes('vay-lien') ||
    text.includes('ao-dai') ||
    text.includes('áo dài')
  ) {
    return 'onePiece';
  }

  if (
    text.includes('quan-') ||
    text.includes('quần') ||
    text.includes('chan-vay') ||
    text.includes('chân váy') ||
    text.includes('culottes')
  ) {
    return 'lower';
  }

  if (
    text.includes('ao-khoac') ||
    text.includes('áo khoác') ||
    text.includes('ao-blazer') ||
    text.includes('blazer') ||
    text.includes('trench') ||
    text.includes('tweed') ||
    text.includes('cardigan') ||
    text.includes('mang-to') ||
    text.includes('măng tô')
  ) {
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
        return {
          skuId: matched.id,
          variantId: variant.id,
          sizeCode: matched.sizeCode,
        };
      }
    }
  }

  for (const variant of product.variants) {
    const inStockSku = variant.skus.find((sku) => sku.inStock);
    if (inStockSku) {
      return {
        skuId: inStockSku.id,
        variantId: variant.id,
        sizeCode: inStockSku.sizeCode,
      };
    }
  }

  const firstVariant = product.variants[0];
  const firstSku = firstVariant?.skus[0];
  if (firstVariant && firstSku) {
    return {
      skuId: firstSku.id,
      variantId: firstVariant.id,
      sizeCode: firstSku.sizeCode,
    };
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

  const [savedPreferredSize, setSavedPreferredSize] = useState<string | null>(
    null,
  );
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

  // Build local catalog index from live catalog products for crisp lookbook imagery & SKU resolution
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

  // Hydrate saved body profile preferred size (Zero-PII local size hint) & listen for updates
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

  // Clean up button feedback timers on unmount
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
    if (excludeProductId?.trim()) {
      ids.add(excludeProductId.trim());
    }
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

  // Fetch personalized recommendations from BFF (silent collapse on offline/error/empty)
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

  // Refresh GSAP ScrollTriggers on Home after the shelf renders or silently collapses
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
      if (brokenImageIds.has(item.productId)) {
        return null;
      }
      if (item.primaryImageUrl && item.primaryImageUrl.trim().length > 0) {
        return item.primaryImageUrl.trim();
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
            resolvedSku = resolveSkuFromCatalogProduct(
              catalogProduct,
              targetSize,
            );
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

        setRecentlyAddedIds((prev) => {
          const next = new Set(prev);
          next.add(item.productId);
          return next;
        });

        const existingTimer = addedTimersRef.current.get(item.productId);
        if (existingTimer !== undefined) {
          window.clearTimeout(existingTimer);
        }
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

  if (!enabled) {
    return null;
  }

  // Initial graceful skeleton while BFF call is in flight
  if (loading && !hasSettled) {
    if (surface === 'cart') {
      return (
        <section
          aria-busy="true"
          aria-label="Đang tải gợi ý hoàn thiện bản phối"
          data-testid="personalized-reco-skeleton-cart"
          className={`rounded-2xl border border-[#B08A4A]/20 bg-[#F4EBDA]/45 p-3.5 ${className}`}
        >
          <div className="atelier-skeleton h-2.5 w-36 rounded-full" />
          <div className="atelier-skeleton mt-1.5 h-5 w-60 rounded-lg" />
          <div className="mt-3 space-y-2.5">
            {Array.from({ length: Math.min(2, effectiveLimit) }).map(
              (_, idx) => (
                <div
                  key={`cart-reco-skel-${idx}`}
                  className="flex items-center gap-3 rounded-xl border border-[#B08A4A]/15 bg-[#FBF7EF] p-2.5"
                >
                  <div className="atelier-skeleton h-20 w-14 shrink-0 rounded-lg" />
                  <div className="flex-1 space-y-2">
                    <div className="atelier-skeleton h-3 w-28 rounded-full" />
                    <div className="atelier-skeleton h-4 w-4/5 rounded-md" />
                    <div className="atelier-skeleton h-3.5 w-24 rounded-md" />
                  </div>
                </div>
              ),
            )}
          </div>
        </section>
      );
    }

    const wrapperClass =
      surface === 'home'
        ? 'border-b border-[#B08A4A]/20 bg-[#FBF7EF] py-14 sm:py-16'
        : 'mt-14 border-t border-[#B08A4A]/20 pt-10';
    const innerClass =
      surface === 'home' ? 'mx-auto max-w-7xl px-6 lg:px-10' : '';

    return (
      <section
        aria-busy="true"
        aria-label="Đang tải tuyển chọn dành riêng cho bạn"
        data-nav-theme={surface === 'home' ? 'light' : undefined}
        data-testid={`personalized-reco-skeleton-${surface}`}
        className={`${wrapperClass} ${className}`}
      >
        <div className={innerClass}>
          <div className="atelier-skeleton h-3 w-44 rounded-full" />
          <div className="atelier-skeleton mt-2 h-9 w-72 rounded-xl" />
          <div className="mt-6 grid gap-5 sm:grid-cols-2 lg:grid-cols-4">
            {Array.from({ length: effectiveLimit }).map((_, idx) => (
              <div
                key={`reco-skel-${surface}-${idx}`}
                className="flex flex-col rounded-3xl border border-[#B08A4A]/20 bg-[#FBF7EF] p-3"
              >
                <div className="atelier-skeleton aspect-[3/4] w-full rounded-2xl" />
                <div className="mt-3 space-y-2 px-1">
                  <div className="atelier-skeleton h-4 w-32 rounded-full" />
                  <div className="atelier-skeleton h-5 w-4/5 rounded-lg" />
                  <div className="atelier-skeleton h-5 w-24 rounded-md" />
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>
    );
  }

  // Silent collapse if empty or BFF offline (0 layout shift / 0 error overlay)
  if (visibleItems.length === 0) {
    return null;
  }

  const activeSignals = (response?.signalsUsed ?? []).slice(0, 3);
  const resolvedPreferredSize = response?.preferredSize ?? effectivePreferredSize;

  // --------------------------------------------------------------------------
  // COMPACT SURFACE: CART DRAWER CROSS-SELL STRIP (2–3 items)
  // --------------------------------------------------------------------------
  if (surface === 'cart') {
    return (
      <section
        data-testid="personalized-reco-shelf-cart"
        aria-label="Gợi ý hoàn thiện bản phối dành riêng cho bạn"
        className={`rounded-2xl border border-[#B08A4A]/28 bg-gradient-to-br from-[#F4EBDA]/65 to-[#FBF7EF] p-3.5 ${className}`}
      >
        <div className="flex items-start justify-between gap-2">
          <div>
            <p className="text-[10px] font-medium tracking-[0.2em] uppercase text-[#8A672C]">
              Tuyển chọn dành riêng cho bạn
            </p>
            <h3 className="font-editorial mt-0.5 text-xl leading-snug text-[#1C1410]">
              Gợi ý hoàn thiện bản phối dành riêng cho bạn
            </h3>
          </div>
          {resolvedPreferredSize ? (
            <span className="shrink-0 rounded-full border border-[#2E6B47]/30 bg-[#EEF8F2] px-2 py-0.5 font-mono text-[10px] font-medium text-[#1F5636]">
              Size {resolvedPreferredSize}
            </span>
          ) : null}
        </div>

        <ul className="mt-3 space-y-2.5">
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
              item.isTryonEnabled || Boolean(catalogProduct?.isTryonEnabled);
            const isAdding = addingProductId === item.productId;
            const isJustAdded = recentlyAddedIds.has(item.productId);

            return (
              <li
                key={item.productId}
                data-testid="personalized-reco-card"
                className="flex items-start gap-3 rounded-xl border border-[#B08A4A]/22 bg-[#FBF7EF] p-2.5 transition-colors hover:border-[#8A672C]/55"
              >
                <Link
                  href={`/san-pham/${encodeURIComponent(item.slug)}`}
                  onClick={onNavigate}
                  className="relative h-20 w-14 shrink-0 overflow-hidden rounded-lg border border-[#B08A4A]/20 bg-[#F4EBDA]"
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
                    <div className="flex h-full w-full items-center justify-center font-editorial text-sm italic text-[#8A672C]">
                      TV
                    </div>
                  )}
                  {item.isFlashSale ? (
                    <span className="absolute top-1 left-1 rounded-full bg-[#1C1410]/90 px-1.5 py-0.5 text-[8px] font-medium tracking-[0.06em] text-[#EBCF8F]">
                      {discountPct ? `−${discountPct}%` : 'SALE'}
                    </span>
                  ) : null}
                </Link>

                <div className="min-w-0 flex-1">
                  <div className="flex items-start justify-between gap-1.5">
                    <span
                      data-testid="personalized-reco-signal-badge"
                      className={`inline-flex max-w-full items-center gap-1 truncate rounded-full border px-2 py-0.5 text-[9px] font-medium tracking-[0.04em] ${signalStyle.badgeClass}`}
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
                      className="!h-6 !w-6 shrink-0"
                    />
                  </div>

                  <Link
                    href={`/san-pham/${encodeURIComponent(item.slug)}`}
                    onClick={onNavigate}
                    className="font-editorial mt-1 block truncate text-base leading-tight text-[#1C1410] hover:text-[#8A672C]"
                  >
                    {item.name}
                  </Link>

                  <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span className="font-editorial text-base font-medium text-[#8A672C]">
                      {FORMAT_VND(item.priceVnd)}
                    </span>
                    {hasDiscount && item.originalPriceVnd ? (
                      <span className="text-[10px] text-[#7A6A5B] line-through">
                        {FORMAT_VND(item.originalPriceVnd)}
                      </span>
                    ) : null}
                    {item.matchedSizeCode ? (
                      <span
                        className={`rounded-full px-1.5 py-0.5 font-mono text-[9px] font-medium ${
                          item.matchedSizeAvailableQty != null &&
                          item.matchedSizeAvailableQty > 0 &&
                          item.matchedSizeAvailableQty <= 5
                            ? 'bg-amber-50 text-amber-800'
                            : 'bg-[#EEF8F2] text-[#1F5636]'
                        }`}
                      >
                        Size {item.matchedSizeCode}
                        {item.matchedSizeAvailableQty != null &&
                        item.matchedSizeAvailableQty > 0
                          ? ` · Còn ${item.matchedSizeAvailableQty}`
                          : ' · Sẵn hàng'}
                      </span>
                    ) : null}
                  </div>

                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      disabled={isAdding}
                      data-testid="personalized-reco-quick-add"
                      onClick={() => void handleQuickAdd(item)}
                      className="cursor-pointer rounded-full bg-[#1C1410] px-2.5 py-1 text-[10px] font-medium tracking-[0.08em] text-[#EBCF8F] transition-opacity hover:opacity-90 disabled:opacity-50"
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
                        className="cursor-pointer rounded-full border border-[#B08A4A]/55 bg-white px-2.5 py-1 text-[10px] font-medium tracking-[0.06em] text-[#1C1410] transition-colors hover:border-[#1C1410] hover:bg-[#F4EBDA]"
                      >
                        ✦ Thử đồ AI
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

  // --------------------------------------------------------------------------
  // EDITORIAL 4-CARD SHELF: HOME & PDP SURFACES
  // --------------------------------------------------------------------------
  const isHome = surface === 'home';
  const sectionClass = isHome
    ? 'border-b border-[#B08A4A]/20 bg-[#FBF7EF] py-14 sm:py-16 text-[#2B2019]'
    : 'mt-14 border-t border-[#B08A4A]/20 pt-10';
  const containerClass = isHome ? 'mx-auto max-w-7xl px-6 lg:px-10' : '';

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
            <p className="atelier-eyebrow text-[#8A672C]">
              {response?.personalized
                ? 'Cá nhân hóa đa tín hiệu · TryVibe Fashion Store'
                : 'Tuyển chọn theo mùa · TryVibe Fashion Store'}
            </p>
            <h2
              id={`personalized-reco-heading-${surface}`}
              className="font-editorial mt-1.5 text-3xl font-light text-[#1C1410] sm:text-4xl"
            >
              Tuyển chọn dành riêng cho bạn
            </h2>
            <p className="mt-1.5 text-xs leading-relaxed text-[#7A6A5B] sm:text-sm">
              {isHome
                ? 'Gợi ý thiết kế sẵn kho theo số đo cơ thể, gu thử đồ AI, trò chuyện cùng Stylist và xu hướng nổi bật.'
                : 'Những thiết kế đồng điệu được chọn lọc riêng dựa trên vóc dáng, lịch sử thử đồ AI và bộ sưu tập yêu thích của bạn.'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {resolvedPreferredSize ? (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-[#2E6B47]/30 bg-[#EEF8F2] px-3 py-1 text-[11px] font-medium text-[#1F5636]">
                <span
                  className="h-1.5 w-1.5 rounded-full bg-[#2E6B47]"
                  aria-hidden="true"
                />
                Ưu tiên còn hàng Size {resolvedPreferredSize}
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
                      className={`hidden items-center gap-1.5 rounded-full border px-2.5 py-1 text-[10px] font-medium tracking-[0.04em] sm:inline-flex ${cfg.badgeClass}`}
                    >
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${cfg.dotClass}`}
                        aria-hidden="true"
                      />
                      {getSignalLabelVi(sig)}
                    </span>
                  );
                })
              : null}
            <Link
              href="/bo-suu-tap"
              className="text-xs font-medium text-[#8A672C] underline underline-offset-4 transition-colors hover:text-[#1C1410]"
            >
              Khám phá toàn bộ →
            </Link>
          </div>
        </div>

        <div className="mt-6 grid gap-5 sm:grid-cols-2 lg:grid-cols-4">
          {visibleItems.map((item) => {
            const catalogProduct = findCatalogProduct(item);
            const imageUrl = resolveItemImage(item, catalogProduct);
            const resolvedSku = catalogProduct
              ? resolveSkuFromCatalogProduct(
                  catalogProduct,
                  item.matchedSizeCode ?? resolvedPreferredSize,
                )
              : null;

            const primaryStyle =
              SIGNAL_BADGE_STYLES[item.primarySignalTag] ??
              SIGNAL_BADGE_STYLES[PersonalizedSignalTag.TRENDING_SEASON];
            const primaryLabel = getSignalLabelVi(
              item.primarySignalTag,
              item.reasonVi,
            );
            const secondarySignal = item.signalTags.find(
              (tag) => tag !== item.primarySignalTag,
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
              item.isTryonEnabled || Boolean(catalogProduct?.isTryonEnabled);
            const isAdding = addingProductId === item.productId;
            const isJustAdded = recentlyAddedIds.has(item.productId);

            return (
              <article
                key={item.productId}
                data-testid="personalized-reco-card"
                className="group flex flex-col rounded-3xl border border-[#B08A4A]/25 bg-[#FBF7EF] p-3 transition-all duration-300 hover:border-[#8A672C] hover:shadow-[0_18px_40px_-24px_rgba(28,20,16,0.35)]"
              >
                {/* Editorial 3:4 Image Frame */}
                <div className="relative aspect-[3/4] overflow-hidden rounded-2xl bg-[#F4EBDA]">
                  <Link
                    href={`/san-pham/${encodeURIComponent(item.slug)}`}
                    onClick={onNavigate}
                    data-cursor="view"
                    data-cursor-label="XEM"
                    className="block h-full w-full"
                  >
                    {imageUrl ? (
                      <img
                        src={imageUrl}
                        alt={item.name}
                        width={600}
                        height={800}
                        loading="lazy"
                        decoding="async"
                        onError={() =>
                          setBrokenImageIds((prev) =>
                            new Set(prev).add(item.productId),
                          )
                        }
                        className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-[1.03]"
                      />
                    ) : (
                      <div className="flex h-full w-full flex-col items-center justify-center bg-gradient-to-br from-[#F4EBDA] to-[#EBD9B4]/75 px-4 text-center">
                        <span className="font-editorial text-4xl font-light italic text-[#8A672C]">
                          TryVibe
                        </span>
                        <span className="mt-1 text-[10px] tracking-[0.22em] uppercase text-[#7A6A5B]">
                          Ready-to-Wear
                        </span>
                      </div>
                    )}
                  </Link>

                  {/* Top-Left Primary Signal Badge + Flash Sale Tag */}
                  <div className="pointer-events-none absolute top-2.5 left-2.5 z-10 flex max-w-[calc(100%-3.5rem)] flex-col items-start gap-1.5">
                    <span
                      data-testid="personalized-reco-signal-badge"
                      className={`inline-flex max-w-full items-center gap-1.5 rounded-full border px-2.5 py-1 text-[10px] font-medium tracking-[0.04em] shadow-sm backdrop-blur-sm ${primaryStyle.badgeClass}`}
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
                        className="inline-flex items-center gap-1 rounded-full border border-[#EBCF8F]/60 bg-[#8B2E2E] px-2.5 py-0.5 text-[10px] font-medium tracking-[0.1em] uppercase text-[#FBF7EF] shadow-sm"
                      >
                        ⚡ Flash Sale
                        {discountPct && discountPct > 0
                          ? ` −${discountPct}%`
                          : ''}
                      </span>
                    ) : null}
                  </div>

                  {/* Top-Right Wishlist Heart */}
                  <div className="absolute top-2.5 right-2.5 z-10">
                    <WishlistButton
                      productId={item.productId}
                      preferredSkuId={
                        resolvedSku?.skuId ?? item.defaultSkuId ?? undefined
                      }
                      variantId={resolvedSku?.variantId}
                      productName={item.name}
                      priceVnd={item.priceVnd}
                    />
                  </div>

                  {/* Bottom-Left Live Matching Size Stock Pill */}
                  {displayMatchedSize ? (
                    <span
                      data-testid="personalized-reco-size-stock"
                      className={`pointer-events-none absolute bottom-2.5 left-2.5 z-10 inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[10px] font-medium backdrop-blur-sm ${
                        isLowMatchedStock
                          ? 'border-amber-300/80 bg-[#FFFBF2]/95 text-amber-900'
                          : 'border-[#2E6B47]/35 bg-[#FBF7EF]/95 text-[#1F5636]'
                      }`}
                    >
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${
                          isLowMatchedStock ? 'bg-amber-600' : 'bg-[#2E6B47]'
                        }`}
                        aria-hidden="true"
                      />
                      Size {displayMatchedSize}
                      {item.matchedSizeAvailableQty != null &&
                      item.matchedSizeAvailableQty > 0
                        ? isLowMatchedStock
                          ? ` · Chỉ còn ${item.matchedSizeAvailableQty}`
                          : ` · Còn ${item.matchedSizeAvailableQty}`
                        : ' · Sẵn hàng'}
                    </span>
                  ) : null}
                </div>

                {/* Card Copy & Metadata */}
                <div className="mt-3 flex flex-1 flex-col justify-between px-1">
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <p className="truncate text-[10px] uppercase tracking-[0.18em] text-[#8A672C]">
                        {item.categoryName || 'TryVibe Store'}
                      </p>
                      {secondarySignal ? (
                        <span className="truncate text-[10px] text-[#7A6A5B]">
                          · {getSignalLabelVi(secondarySignal)}
                        </span>
                      ) : null}
                    </div>

                    <Link
                      href={`/san-pham/${encodeURIComponent(item.slug)}`}
                      onClick={onNavigate}
                      className="font-editorial mt-1 line-clamp-2 block text-xl leading-snug text-[#1C1410] transition-colors hover:text-[#8A672C]"
                    >
                      {item.name}
                    </Link>

                    {!displayMatchedSize && item.inStockSizes.length > 0 ? (
                      <p className="mt-1 font-mono text-[10px] text-[#7A6A5B]">
                        Sẵn size: {item.inStockSizes.slice(0, 5).join(' · ')}
                      </p>
                    ) : null}
                  </div>

                  {/* Price Row */}
                  <div className="mt-3 border-t border-[#B08A4A]/15 pt-2.5">
                    <div className="flex items-baseline justify-between gap-2">
                      <div className="flex flex-wrap items-baseline gap-1.5">
                        <span className="font-editorial text-xl font-medium text-[#8A672C]">
                          {FORMAT_VND(item.priceVnd)}
                        </span>
                        {hasDiscount && item.originalPriceVnd ? (
                          <span className="text-xs text-[#7A6A5B] line-through">
                            {FORMAT_VND(item.originalPriceVnd)}
                          </span>
                        ) : null}
                      </div>
                    </div>

                    {/* Action Row: Quick Add to Cart + Direct Thử đồ AI */}
                    <div className="mt-2.5 flex items-center gap-2">
                      <button
                        type="button"
                        disabled={isAdding}
                        data-testid="personalized-reco-quick-add"
                        onClick={() => void handleQuickAdd(item)}
                        className="flex-1 cursor-pointer rounded-full bg-[#1C1410] px-3 py-2 text-[11px] font-medium tracking-[0.08em] text-[#EBCF8F] transition-opacity hover:opacity-90 disabled:opacity-50"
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
                          className="cursor-pointer rounded-full border border-[#B08A4A]/55 bg-white px-3 py-2 text-[11px] font-medium tracking-[0.06em] text-[#1C1410] transition-colors hover:border-[#1C1410] hover:bg-[#F4EBDA]"
                        >
                          ✦ Thử đồ AI
                        </button>
                      ) : null}
                    </div>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      </div>
    </section>
  );
}
