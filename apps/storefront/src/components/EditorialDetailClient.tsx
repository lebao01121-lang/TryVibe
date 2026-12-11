'use client';

import Link from 'next/link';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  TryOnGarmentCategory,
  TryOnMode,
  type CartDto,
  type EditorialArticle,
  type EditorialBlock,
  type EditorialEmbeddedProductSummary,
  type LookbookHotspot,
  type LookbookHotspotSizeOption,
  type ProductSpuDto,
} from '@atelier/contracts';
import { PaginationBar } from '@/components/PaginationBar';
import { pipMirrorStore } from '@/features/virtual-tryon/vton/pipMirrorStore';
import { usePagination } from '@/hooks/usePagination';
import { apiFetch, getStoredSession } from '@/lib/api-client';
import {
  getCurrentReturnPath,
  requireStorefrontAuthForService,
} from '@/lib/auth-gate';
import { FORMAT_VND, getPrimaryVariantImage } from '@/lib/catalog-data';
import {
  emitCartUpdated,
  openQuickBagDrawer,
  openVirtualTryOnModal,
} from '@/lib/storefront-actions';

export interface EditorialDetailClientProps {
  article: EditorialArticle;
  catalogProducts?: ProductSpuDto[];
}

interface ShoppableProductItem {
  productId: string;
  slug: string;
  name: string;
  priceVnd: number;
  originalPriceVnd?: number;
  imageUrl: string | null;
  isTryonEnabled: boolean;
  garmentCategory?: TryOnGarmentCategory;
  sizes: LookbookHotspotSizeOption[];
  matchedProduct?: ProductSpuDto;
}

function detectSaveDataOrReducedMotion(): boolean {
  if (typeof window === 'undefined') return false;
  const reduced =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const conn = (
    navigator as Navigator & {
      connection?: { saveData?: boolean; effectiveType?: string };
    }
  ).connection;
  const saveData = Boolean(
    conn?.saveData ||
      conn?.effectiveType === '2g' ||
      conn?.effectiveType === 'slow-2g',
  );
  return reduced || saveData;
}

function buildSizesFromProduct(product: ProductSpuDto): LookbookHotspotSizeOption[] {
  const sizes: LookbookHotspotSizeOption[] = [];
  for (const variant of product.variants) {
    for (const sku of variant.skus) {
      sizes.push({
        skuId: sku.id,
        skuCode: sku.skuCode,
        sizeCode: sku.sizeCode,
        colorName: variant.colorName,
        salePriceVnd: sku.salePriceVnd ?? sku.basePriceVnd,
        inStock: sku.inStock,
      });
    }
  }
  return sizes;
}

function SafeEditorialVideo({
  videoUrl,
  posterUrl,
  alt,
  aspectClass = 'aspect-[16/9]',
}: {
  videoUrl: string;
  posterUrl: string | null;
  alt: string;
  aspectClass?: string;
}) {
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [blockVideo, setBlockVideo] = useState(false);

  useEffect(() => {
    setBlockVideo(detectSaveDataOrReducedMotion());
  }, []);

  const showVideo = !blockVideo && !failed && Boolean(videoUrl.trim());

  return (
    <div
      className={`relative w-full overflow-hidden rounded-3xl bg-[#1C1410] ${aspectClass}`}
    >
      {posterUrl ? (
        <img
          src={posterUrl}
          alt={alt}
          className="h-full w-full object-cover"
        />
      ) : (
        <div className="flex h-full w-full items-center justify-center bg-[radial-gradient(circle_at_50%_35%,rgba(235,207,143,0.18),#1C1410_72%)] font-editorial text-4xl font-light tracking-[0.22em] text-[#EBCF8F]/60">
          T&amp;V
        </div>
      )}
      {showVideo ? (
        <video
          className={`absolute inset-0 h-full w-full object-cover transition-opacity duration-500 ${
            loaded ? 'opacity-100' : 'opacity-0'
          }`}
          autoPlay
          muted
          loop
          playsInline
          controls
          poster={posterUrl ?? undefined}
          onLoadedData={() => setLoaded(true)}
          onError={() => {
            setLoaded(false);
            setFailed(true);
          }}
        >
          {videoUrl.toLowerCase().endsWith('.webm') ? (
            <source src={videoUrl} type="video/webm" />
          ) : (
            <source src={videoUrl} type="video/mp4" />
          )}
        </video>
      ) : null}
    </div>
  );
}

interface ShoppableProductCardProps {
  item: ShoppableProductItem;
  highlighted?: boolean;
  selectedSkuId: string;
  busySkuId: string | null;
  addedNotice: string | null;
  onSelectSku: (productId: string, skuId: string) => void;
  onAddToCart: (item: ShoppableProductItem, sku: LookbookHotspotSizeOption | null) => void;
  onOpenTryOn: (item: ShoppableProductItem, sku: LookbookHotspotSizeOption | null) => void;
  onOpenPip: (item: ShoppableProductItem) => void;
}

function ShoppableProductCard({
  item,
  highlighted = false,
  selectedSkuId,
  busySkuId,
  addedNotice,
  onSelectSku,
  onAddToCart,
  onOpenTryOn,
  onOpenPip,
}: ShoppableProductCardProps) {
  const activeSku =
    item.sizes.find((s) => s.skuId === selectedSkuId) ??
    item.sizes.find((s) => s.inStock) ??
    item.sizes[0] ??
    null;

  const displayPrice = activeSku?.salePriceVnd ?? item.priceVnd;
  const isBusy = Boolean(activeSku && busySkuId === activeSku.skuId);

  return (
    <article
      data-testid={`editorial-shoppable-card-${item.slug || item.productId}`}
      className={`flex flex-col justify-between rounded-3xl border bg-[#FBF7EF] p-4 transition-all ${
        highlighted
          ? 'border-[#8A672C] ring-2 ring-[#B08A4A]/40 shadow-lg'
          : 'border-[#B08A4A]/25 hover:border-[#8A672C] hover:shadow-md'
      }`}
    >
      <div>
        <div className="relative aspect-[3/4] overflow-hidden rounded-2xl bg-[#F4EBDA]">
          <Link
            href={
              item.slug ? `/san-pham/${encodeURIComponent(item.slug)}` : '/bo-suu-tap'
            }
            className="block h-full w-full"
          >
            {item.imageUrl ? (
              <img
                src={item.imageUrl}
                alt={item.name}
                loading="lazy"
                className="h-full w-full object-cover transition-transform duration-700 ease-out hover:scale-[1.06]"
              />
            ) : (
              <div className="flex h-full w-full items-center justify-center bg-gradient-to-b from-[#F4EBDA] to-[#EAE0CC] font-editorial text-3xl font-light tracking-[0.22em] text-[#8A672C]">
                T&amp;V
              </div>
            )}
          </Link>
          {item.isTryonEnabled ? (
            <button
              type="button"
              onClick={() => onOpenPip(item)}
              className="absolute top-3 left-3 cursor-pointer rounded-full border border-[#EBCF8F]/65 bg-[#1C1410]/85 px-2.5 py-1 text-[10px] font-medium text-[#EBCF8F] backdrop-blur-sm hover:bg-[#EBCF8F] hover:text-[#1C1410]"
            >
              + Gương PiP
            </button>
          ) : null}
        </div>

        <div className="mt-3.5 px-0.5">
          <Link
            href={
              item.slug ? `/san-pham/${encodeURIComponent(item.slug)}` : '/bo-suu-tap'
            }
            className="font-editorial block text-xl leading-snug text-[#1C1410] hover:text-[#8A672C]"
          >
            {item.name}
          </Link>
          <div className="mt-1 flex items-baseline gap-2 tabular-nums">
            <span className="font-editorial text-2xl text-[#8A672C]">
              {FORMAT_VND(displayPrice)}
            </span>
            {item.originalPriceVnd && item.originalPriceVnd > displayPrice ? (
              <span className="text-xs text-[#7A6A5B] line-through">
                {FORMAT_VND(item.originalPriceVnd)}
              </span>
            ) : null}
          </div>

          {/* Inline Size Picker */}
          {item.sizes.length > 0 ? (
            <div className="mt-3">
              <p className="text-[10px] font-medium uppercase tracking-[0.16em] text-[#7A6A5B]">
                Chọn Size
                {activeSku?.colorName ? ` · ${activeSku.colorName}` : ''}
              </p>
              <div
                className="mt-1.5 flex flex-wrap gap-1.5"
                role="radiogroup"
                aria-label={`Chọn kích cỡ cho ${item.name}`}
              >
                {item.sizes.slice(0, 8).map((sz) => {
                  const selected = activeSku?.skuId === sz.skuId;
                  return (
                    <button
                      key={sz.skuId}
                      type="button"
                      disabled={!sz.inStock}
                      aria-checked={selected}
                      role="radio"
                      onClick={() => onSelectSku(item.productId, sz.skuId)}
                      className={`min-w-[36px] cursor-pointer rounded-full border px-2.5 py-1 font-mono text-[11px] transition-colors disabled:cursor-not-allowed disabled:opacity-35 ${
                        selected
                          ? 'border-[#1C1410] bg-[#1C1410] text-[#EBCF8F]'
                          : 'border-[#B08A4A]/40 bg-white text-[#1C1410] hover:border-[#8A672C]'
                      }`}
                    >
                      {sz.sizeCode}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>
      </div>

      <div className="mt-4 space-y-2 border-t border-[#B08A4A]/15 pt-3">
        {addedNotice ? (
          <p className="rounded-xl border border-emerald-300 bg-emerald-50 px-3 py-1.5 text-[11px] text-emerald-900">
            {addedNotice}
          </p>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={isBusy || (item.sizes.length > 0 && !activeSku?.inStock)}
            data-testid={`editorial-add-to-cart-${item.slug || item.productId}`}
            onClick={() => onAddToCart(item, activeSku)}
            className="flex-1 cursor-pointer rounded-full bg-[#1C1410] px-3.5 py-2 text-[11px] font-medium uppercase tracking-[0.14em] text-[#EBCF8F] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
          >
            {isBusy ? 'Đang thêm...' : '+ Thêm vào giỏ'}
          </button>
          <button
            type="button"
            data-testid={`editorial-tryon-${item.slug || item.productId}`}
            onClick={() => onOpenTryOn(item, activeSku)}
            className="cursor-pointer rounded-full border border-[#8A672C]/60 bg-white px-3.5 py-2 text-[11px] font-medium text-[#1C1410] transition-colors hover:bg-[#1C1410] hover:text-[#EBCF8F]"
          >
            ✦ Ướm thử AI ngay
          </button>
        </div>
      </div>
    </article>
  );
}

interface InteractiveHotspotStageProps {
  stageKey: string;
  imageUrl: string | null;
  caption?: string | null;
  hotspots: LookbookHotspot[];
  resolveProduct: (
    productId: string,
    hotspot?: LookbookHotspot,
  ) => ShoppableProductItem;
  selectedSkuMap: Record<string, string>;
  busySkuId: string | null;
  addedNoticeMap: Record<string, string>;
  onSelectSku: (productId: string, skuId: string) => void;
  onAddToCart: (item: ShoppableProductItem, sku: LookbookHotspotSizeOption | null) => void;
  onOpenTryOn: (item: ShoppableProductItem, sku: LookbookHotspotSizeOption | null) => void;
  onOpenPip: (item: ShoppableProductItem) => void;
}

function InteractiveHotspotStage({
  stageKey,
  imageUrl,
  caption,
  hotspots,
  resolveProduct,
  selectedSkuMap,
  busySkuId,
  addedNoticeMap,
  onSelectSku,
  onAddToCart,
  onOpenTryOn,
  onOpenPip,
}: InteractiveHotspotStageProps) {
  const [activeIdx, setActiveIdx] = useState<number>(0);
  const activeHotspot = hotspots[activeIdx] ?? hotspots[0] ?? null;
  const activeProduct = activeHotspot
    ? resolveProduct(activeHotspot.productId, activeHotspot)
    : null;

  return (
    <div
      data-testid={`editorial-hotspot-stage-${stageKey}`}
      className="grid items-start gap-6 rounded-[32px] border border-[#B08A4A]/30 bg-[#F4EBDA]/45 p-4 sm:p-6 lg:grid-cols-[1.35fr_0.85fr]"
    >
      {/* Interactive Pinned Lookbook Photo */}
      <div>
        <div className="relative overflow-hidden rounded-2xl bg-[#1C1410]">
          {imageUrl ? (
            <img
              src={imageUrl}
              alt={caption || 'Lookbook mua sắm tại chỗ TryVibe'}
              className="w-full object-cover"
            />
          ) : (
            <div className="flex aspect-[4/3] w-full flex-col items-center justify-center bg-[radial-gradient(circle_at_50%_35%,rgba(235,207,143,0.2),#1C1410_72%)]">
              <span className="font-editorial text-4xl font-light tracking-[0.22em] text-[#EBCF8F]/70">
                T&amp;V
              </span>
            </div>
          )}

          {hotspots.map((hs, idx) => {
            const isSelected = idx === activeIdx;
            const label =
              hs.labelVi || hs.label || hs.productName || `Thiết kế #${idx + 1}`;
            return (
              <button
                key={hs.id || `${hs.productId}-${idx}`}
                type="button"
                data-testid={`editorial-hotspot-pin-${stageKey}-${idx}`}
                aria-label={`Chọn điểm ghim: ${label}`}
                aria-pressed={isSelected}
                onClick={() => setActiveIdx(idx)}
                style={{
                  left: `${Math.min(94, Math.max(6, hs.pinXPct))}%`,
                  top: `${Math.min(92, Math.max(8, hs.pinYPct))}%`,
                }}
                className={`group absolute -translate-x-1/2 -translate-y-1/2 cursor-pointer rounded-full border transition-all ${
                  isSelected
                    ? 'z-20 scale-115 border-[#EBCF8F] bg-[#1C1410] p-2.5 text-[#EBCF8F] shadow-xl ring-4 ring-[#EBCF8F]/35'
                    : 'z-10 border-[#EBCF8F]/85 bg-[#1C1410]/78 p-2 text-[#FBF7EF] shadow-lg hover:scale-110'
                }`}
              >
                <span className="flex h-3 w-3 items-center justify-center rounded-full bg-[#EBCF8F] font-mono text-[9px] font-bold text-[#1C1410]">
                  {idx + 1}
                </span>
              </button>
            );
          })}
        </div>

        {caption ? (
          <p className="mt-3 text-center text-xs italic text-[#6B5B4C]">
            {caption}
          </p>
        ) : null}

        {hotspots.length > 1 ? (
          <div className="mt-3 flex flex-wrap gap-1.5">
            {hotspots.map((hs, idx) => {
              const label =
                hs.labelVi || hs.label || hs.productName || `Sản phẩm ${idx + 1}`;
              return (
                <button
                  key={`chip-${hs.id || hs.productId}-${idx}`}
                  type="button"
                  onClick={() => setActiveIdx(idx)}
                  className={`cursor-pointer rounded-full px-3 py-1 text-[11px] transition-colors ${
                    idx === activeIdx
                      ? 'bg-[#1C1410] text-[#EBCF8F]'
                      : 'border border-[#B08A4A]/35 bg-white text-[#2B2019] hover:border-[#8A672C]'
                  }`}
                >
                  #{idx + 1} · {label}
                </button>
              );
            })}
          </div>
        ) : null}
      </div>

      {/* Active Hotspot Shop-The-Look Panel */}
      {activeProduct ? (
        <div className="space-y-3">
          <div className="flex items-center justify-between px-1">
            <p className="text-[10px] font-semibold uppercase tracking-[0.2em] text-[#8A672C]">
              ✦ Mua ngay từ điểm ghim #{activeIdx + 1}
            </p>
            <span className="text-[11px] text-[#7A6A5B]">
              {activeIdx + 1}/{hotspots.length} thiết kế
            </span>
          </div>

          <ShoppableProductCard
            item={activeProduct}
            highlighted
            selectedSkuId={selectedSkuMap[activeProduct.productId] ?? ''}
            busySkuId={busySkuId}
            addedNotice={addedNoticeMap[activeProduct.productId] ?? null}
            onSelectSku={onSelectSku}
            onAddToCart={onAddToCart}
            onOpenTryOn={onOpenTryOn}
            onOpenPip={onOpenPip}
          />
        </div>
      ) : null}
    </div>
  );
}

export function EditorialDetailClient({
  article,
  catalogProducts = [],
}: EditorialDetailClientProps) {
  const [selectedSkuMap, setSelectedSkuMap] = useState<Record<string, string>>(
    {},
  );
  const [busySkuId, setBusySkuId] = useState<string | null>(null);
  const [addedNoticeMap, setAddedNoticeMap] = useState<Record<string, string>>(
    {},
  );
  const [errorNotice, setErrorNotice] = useState<string | null>(null);
  const productsShelfRef = useRef<HTMLElement | null>(null);

  const catalogById = useMemo(() => {
    const map = new Map<string, ProductSpuDto>();
    for (const p of catalogProducts) {
      map.set(p.id, p);
      if (p.slug) map.set(p.slug, p);
    }
    return map;
  }, [catalogProducts]);

  const embeddedById = useMemo(() => {
    const map = new Map<string, EditorialEmbeddedProductSummary>();
    for (const p of article.embeddedProducts ?? []) {
      map.set(p.productId, p);
      if (p.slug) map.set(p.slug, p);
    }
    return map;
  }, [article.embeddedProducts]);

  const resolveProduct = useMemo(() => {
    return (
      productId: string,
      hotspot?: LookbookHotspot,
    ): ShoppableProductItem => {
      const embedded =
        embeddedById.get(productId) ??
        (hotspot?.productSlug ? embeddedById.get(hotspot.productSlug) : undefined);
      const catalog =
        catalogById.get(productId) ??
        (embedded?.slug ? catalogById.get(embedded.slug) : undefined) ??
        (hotspot?.productSlug ? catalogById.get(hotspot.productSlug) : undefined);

      const sizes: LookbookHotspotSizeOption[] =
        hotspot?.availableSizes && hotspot.availableSizes.length > 0
          ? hotspot.availableSizes
          : embedded?.sizes && embedded.sizes.length > 0
            ? embedded.sizes
            : catalog
              ? buildSizesFromProduct(catalog)
              : [];

      const imageUrl =
        hotspot?.imageUrl ||
        embedded?.imageUrl ||
        (catalog ? getPrimaryVariantImage(catalog, 0).lookbookUrl : '') ||
        null;

      return {
        productId: embedded?.productId ?? catalog?.id ?? productId,
        slug: embedded?.slug ?? catalog?.slug ?? hotspot?.productSlug ?? '',
        name:
          hotspot?.labelVi ??
          hotspot?.label ??
          embedded?.name ??
          hotspot?.productName ??
          catalog?.name ??
          'Thiết kế TryVibe',
        priceVnd:
          hotspot?.salePriceVnd ??
          embedded?.salePriceVnd ??
          embedded?.minPriceVnd ??
          hotspot?.minPriceVnd ??
          catalog?.minPriceVnd ??
          0,
        originalPriceVnd:
          hotspot?.originalPriceVnd ?? embedded?.originalPriceVnd,
        imageUrl,
        isTryonEnabled:
          hotspot?.isTryonEnabled ??
          embedded?.isTryonEnabled ??
          catalog?.isTryonEnabled ??
          true,
        garmentCategory: catalog?.tryonGarmentCategory,
        sizes,
        matchedProduct: catalog,
      };
    };
  }, [catalogById, embeddedById]);

  // Normalized blocks array (supports both `blocks` and legacy `blocksJsonb`)
  const blocks: EditorialBlock[] = useMemo(() => {
    const ext = article as EditorialArticle & {
      blocksJsonb?: EditorialBlock[];
    };
    const raw =
      Array.isArray(article.blocks) && article.blocks.length > 0
        ? article.blocks
        : Array.isArray(ext.blocksJsonb)
          ? ext.blocksJsonb
          : [];
    return [...raw].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
  }, [article]);

  // Collect all unique shoppable products referenced anywhere in this article
  const allReferencedProducts = useMemo(() => {
    const seen = new Map<string, ShoppableProductItem>();
    const addProduct = (pid: string, hs?: LookbookHotspot) => {
      if (!pid || seen.has(pid)) return;
      seen.set(pid, resolveProduct(pid, hs));
    };

    for (const hs of article.hotspots ?? []) {
      addProduct(hs.productId, hs);
    }
    for (const prod of article.embeddedProducts ?? []) {
      addProduct(prod.productId);
    }
    for (const pid of article.embeddedProductIds ?? []) {
      addProduct(pid);
    }
    for (const block of blocks) {
      for (const hs of block.hotspots ?? []) {
        addProduct(hs.productId, hs);
      }
      for (const pid of block.productIds ?? []) {
        addProduct(pid);
      }
    }
    return Array.from(seen.values());
  }, [
    article.embeddedProductIds,
    article.embeddedProducts,
    article.hotspots,
    blocks,
    resolveProduct,
  ]);

  const productsPagination = usePagination(allReferencedProducts, {
    initialPageSize: 12,
    resetDeps: [article.id],
  });

  const handleSelectSku = (productId: string, skuId: string) => {
    setSelectedSkuMap((prev) => ({ ...prev, [productId]: skuId }));
  };

  const handleAddToCart = async (
    item: ShoppableProductItem,
    sku: LookbookHotspotSizeOption | null,
  ) => {
    setErrorNotice(null);

    if (!sku) {
      if (item.matchedProduct) {
        openQuickBagDrawer(item.matchedProduct);
      }
      return;
    }

    if (!getStoredSession()?.accessToken) {
      requireStorefrontAuthForService({
        type: 'ADD_TO_CART',
        productId: item.productId,
        skuId: sku.skuId,
        sizeCode: sku.sizeCode,
        colorName: sku.colorName,
        quantity: 1,
        unitPriceVnd: sku.salePriceVnd ?? item.priceVnd,
        productTitle: item.name,
        thumbnailUrl: item.imageUrl ?? undefined,
        openCartDrawer: true,
        returnPath: getCurrentReturnPath(),
        createdAt: Date.now(),
      });
      return;
    }

    setBusySkuId(sku.skuId);
    const res = await apiFetch<CartDto>('/bff/v1/storefront/cart/items', {
      method: 'POST',
      body: JSON.stringify({
        skuId: sku.skuId,
        qty: 1,
      }),
    });
    setBusySkuId(null);

    if (res.ok && res.data) {
      emitCartUpdated(res.data);
      setAddedNoticeMap((prev) => ({
        ...prev,
        [item.productId]: `✓ Đã thêm Size ${sku.sizeCode} vào giỏ hàng!`,
      }));
      openQuickBagDrawer(null);
      window.setTimeout(() => {
        setAddedNoticeMap((prev) => {
          const next = { ...prev };
          delete next[item.productId];
          return next;
        });
      }, 4000);
    } else {
      setErrorNotice(
        res.error?.message ||
          'Không thể thêm sản phẩm vào giỏ lúc này. Vui lòng thử lại.',
      );
    }
  };

  const handleOpenTryOn = (
    item: ShoppableProductItem,
    sku: LookbookHotspotSizeOption | null,
  ) => {
    const ref = {
      productId: item.productId,
      skuId: sku?.skuId,
      slug: item.slug || undefined,
      productName: item.name,
      imageUrl: item.imageUrl,
    };
    if (item.garmentCategory === TryOnGarmentCategory.OVERALL) {
      openVirtualTryOnModal({ mode: TryOnMode.SINGLE, onePiece: ref });
    } else if (item.garmentCategory === TryOnGarmentCategory.LOWER) {
      openVirtualTryOnModal({ mode: TryOnMode.SINGLE, lower: ref });
    } else {
      openVirtualTryOnModal({ mode: TryOnMode.SINGLE, upper: ref });
    }
  };

  const handleOpenPip = (item: ShoppableProductItem) => {
    pipMirrorStore.openOrSwapInPip({
      productId: item.productId,
      slug: item.slug || item.productId,
      name: item.name,
      imageUrl: item.imageUrl || '',
      priceVnd: item.priceVnd,
      garmentCategory: item.garmentCategory,
    });
  };

  const coverImageSrc = article.coverImageUrl?.trim() || null;
  const coverVideoSrc = article.coverVideoUrl?.trim() || null;
  const topLevelHotspots = article.hotspots ?? [];
  const publishedDate = useMemo(() => {
    const raw = article.publishedAt || article.publishAt || article.createdAt;
    if (!raw) return null;
    const d = new Date(raw);
    return Number.isNaN(d.getTime())
      ? null
      : d.toLocaleDateString('vi-VN', {
          day: '2-digit',
          month: 'long',
          year: 'numeric',
        });
  }, [article.createdAt, article.publishAt, article.publishedAt]);

  return (
    <article
      data-testid="editorial-detail-page"
      className="mx-auto max-w-6xl px-6 py-10 lg:px-10"
    >
      {/* Breadcrumb */}
      <nav aria-label="Breadcrumb" className="mb-6 text-xs text-[#7A6A5B]">
        <Link href="/" className="hover:text-[#8A672C]">
          Trang chủ
        </Link>{' '}
        /{' '}
        <Link href="/cam-hung" className="hover:text-[#8A672C]">
          Lookbook &amp; Cảm hứng
        </Link>{' '}
        / <span className="text-[#1C1410]">{article.title}</span>
      </nav>

      {/* Editorial Header */}
      <header className="max-w-4xl">
        <div className="flex flex-wrap items-center gap-3 text-[11px] uppercase tracking-[0.18em] text-[#8A672C]">
          <span>TryVibe Shoppable Editorial</span>
          {publishedDate ? (
            <>
              <span>·</span>
              <time dateTime={article.publishedAt || article.createdAt}>
                {publishedDate}
              </time>
            </>
          ) : null}
          {allReferencedProducts.length > 0 ? (
            <>
              <span>·</span>
              <span>{allReferencedProducts.length} thiết kế mua tại chỗ</span>
            </>
          ) : null}
        </div>

        <h1 className="font-editorial mt-3 text-4xl font-light leading-tight text-[#1C1410] sm:text-6xl">
          {article.title}
        </h1>

        {article.summary ? (
          <p className="mt-4 text-base leading-relaxed text-[#5C4B41]">
            {article.summary}
          </p>
        ) : null}
      </header>

      {errorNotice ? (
        <div
          role="alert"
          className="mt-6 rounded-2xl border border-red-300 bg-red-50 px-4 py-3 text-xs text-red-900"
        >
          {errorNotice}
        </div>
      ) : null}

      {/* Cover Media OR Interactive Cover Hotspot Lookbook */}
      <section className="mt-8">
        {coverVideoSrc ? (
          <SafeEditorialVideo
            videoUrl={coverVideoSrc}
            posterUrl={coverImageSrc}
            alt={article.title}
          />
        ) : topLevelHotspots.length > 0 ? (
          <InteractiveHotspotStage
            stageKey="cover"
            imageUrl={coverImageSrc}
            caption="Chạm vào các điểm ghim đánh số trên ảnh để chọn Size, Ướm thử AI hoặc Thêm vào giỏ hàng ngay."
            hotspots={topLevelHotspots}
            resolveProduct={resolveProduct}
            selectedSkuMap={selectedSkuMap}
            busySkuId={busySkuId}
            addedNoticeMap={addedNoticeMap}
            onSelectSku={handleSelectSku}
            onAddToCart={(item, sku) => void handleAddToCart(item, sku)}
            onOpenTryOn={handleOpenTryOn}
            onOpenPip={handleOpenPip}
          />
        ) : coverImageSrc ? (
          <div className="overflow-hidden rounded-[32px] border border-[#B08A4A]/25 bg-[#F4EBDA]">
            <img
              src={coverImageSrc}
              alt={article.title}
              className="max-h-[620px] w-full object-cover"
            />
          </div>
        ) : null}
      </section>

      {/* If cover was video AND topLevelHotspots also exist, render dedicated interactive Hotspot Lookbook right beneath */}
      {coverVideoSrc && topLevelHotspots.length > 0 ? (
        <section className="mt-10">
          <div className="mb-4">
            <p className="atelier-eyebrow text-[#8A672C]">
              Shop The Look · Điểm ghim tương tác
            </p>
            <h2 className="font-editorial mt-1 text-3xl font-light text-[#1C1410]">
              Chạm vào thiết kế để Ướm thử AI &amp; Đặt mua
            </h2>
          </div>
          <InteractiveHotspotStage
            stageKey="cover-hotspots"
            imageUrl={coverImageSrc}
            hotspots={topLevelHotspots}
            resolveProduct={resolveProduct}
            selectedSkuMap={selectedSkuMap}
            busySkuId={busySkuId}
            addedNoticeMap={addedNoticeMap}
            onSelectSku={handleSelectSku}
            onAddToCart={(item, sku) => void handleAddToCart(item, sku)}
            onOpenTryOn={handleOpenTryOn}
            onOpenPip={handleOpenPip}
          />
        </section>
      ) : null}

      {/* Editorial Content Blocks */}
      {blocks.length > 0 ? (
        <div className="mt-12 space-y-12">
          {blocks.map((block, idx) => {
            const blockKey = block.id || `block-${idx}`;

            if (block.type === 'HERO_TEXT') {
              return (
                <section key={blockKey} className="mx-auto max-w-3xl text-center">
                  {block.headingVi ? (
                    <h2 className="font-editorial text-3xl font-light text-[#1C1410] sm:text-4xl">
                      {block.headingVi}
                    </h2>
                  ) : null}
                  {block.bodyVi ? (
                    <p className="mt-4 whitespace-pre-line text-sm leading-relaxed text-[#5C4B41] sm:text-base">
                      {block.bodyVi}
                    </p>
                  ) : null}
                </section>
              );
            }

            if (block.type === 'RICH_TEXT') {
              return (
                <section key={blockKey} className="mx-auto max-w-3xl space-y-3">
                  {block.headingVi ? (
                    <h2 className="font-editorial text-3xl font-light text-[#1C1410]">
                      {block.headingVi}
                    </h2>
                  ) : null}
                  {block.bodyVi ? (
                    <div className="space-y-3 whitespace-pre-line text-sm leading-8 text-[#2B2019] sm:text-[15px]">
                      {block.bodyVi}
                    </div>
                  ) : null}
                </section>
              );
            }

            if (block.type === 'QUOTE') {
              return (
                <blockquote
                  key={blockKey}
                  className="mx-auto max-w-3xl rounded-3xl border-l-4 border-[#B08A4A] bg-[#F4EBDA]/60 px-7 py-6"
                >
                  <p className="font-editorial text-2xl font-light italic leading-relaxed text-[#1C1410] sm:text-3xl">
                    &ldquo;{block.bodyVi || block.headingVi}&rdquo;
                  </p>
                  {block.captionVi ? (
                    <footer className="mt-3 text-xs uppercase tracking-[0.18em] text-[#8A672C]">
                      — {block.captionVi}
                    </footer>
                  ) : null}
                </blockquote>
              );
            }

            if (block.type === 'IMAGE_FULL') {
              const imgSrc = block.imageUrl?.trim() || coverImageSrc;
              if (!imgSrc) return null;
              return (
                <figure key={blockKey} className="space-y-3">
                  <div className="overflow-hidden rounded-3xl border border-[#B08A4A]/25 bg-[#F4EBDA]">
                    <img
                      src={imgSrc}
                      alt={block.captionVi || block.headingVi || article.title}
                      loading="lazy"
                      className="w-full object-cover"
                    />
                  </div>
                  {block.captionVi ? (
                    <figcaption className="text-center text-xs italic text-[#6B5B4C]">
                      {block.captionVi}
                    </figcaption>
                  ) : null}
                </figure>
              );
            }

            if (block.type === 'VIDEO_EMBED' && block.videoUrl?.trim()) {
              return (
                <section key={blockKey} className="space-y-3">
                  {block.headingVi ? (
                    <h2 className="font-editorial text-3xl font-light text-[#1C1410]">
                      {block.headingVi}
                    </h2>
                  ) : null}
                  <SafeEditorialVideo
                    videoUrl={block.videoUrl.trim()}
                    posterUrl={block.imageUrl?.trim() || coverImageSrc}
                    alt={block.headingVi || article.title}
                  />
                  {block.captionVi ? (
                    <p className="text-center text-xs italic text-[#6B5B4C]">
                      {block.captionVi}
                    </p>
                  ) : null}
                </section>
              );
            }

            if (block.type === 'LOOKBOOK_SHOPPABLE') {
              const stageImg = block.imageUrl?.trim() || coverImageSrc;
              const blockHotspots =
                block.hotspots && block.hotspots.length > 0
                  ? block.hotspots
                  : topLevelHotspots;
              return (
                <section key={blockKey} className="space-y-4">
                  {block.headingVi ? (
                    <div>
                      <p className="atelier-eyebrow text-[#8A672C]">
                        Lookbook Mua Sắm Tại Chỗ
                      </p>
                      <h2 className="font-editorial mt-1 text-3xl font-light text-[#1C1410]">
                        {block.headingVi}
                      </h2>
                    </div>
                  ) : null}
                  {blockHotspots.length > 0 ? (
                    <InteractiveHotspotStage
                      stageKey={blockKey}
                      imageUrl={stageImg}
                      caption={block.captionVi}
                      hotspots={blockHotspots}
                      resolveProduct={resolveProduct}
                      selectedSkuMap={selectedSkuMap}
                      busySkuId={busySkuId}
                      addedNoticeMap={addedNoticeMap}
                      onSelectSku={handleSelectSku}
                      onAddToCart={(item, sku) => void handleAddToCart(item, sku)}
                      onOpenTryOn={handleOpenTryOn}
                      onOpenPip={handleOpenPip}
                    />
                  ) : stageImg ? (
                    <div className="overflow-hidden rounded-3xl border border-[#B08A4A]/25 bg-[#F4EBDA]">
                      <img
                        src={stageImg}
                        alt={block.captionVi || block.headingVi || article.title}
                        className="w-full object-cover"
                      />
                    </div>
                  ) : null}
                </section>
              );
            }

            if (block.type === 'PRODUCT_GRID') {
              const gridItems = (block.productIds ?? []).map((pid) =>
                resolveProduct(pid),
              );
              if (gridItems.length === 0) return null;
              return (
                <section key={blockKey} className="space-y-5">
                  {block.headingVi ? (
                    <div>
                      <p className="atelier-eyebrow text-[#8A672C]">
                        Thiết kế chọn lọc
                      </p>
                      <h2 className="font-editorial mt-1 text-3xl font-light text-[#1C1410]">
                        {block.headingVi}
                      </h2>
                    </div>
                  ) : null}
                  <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
                    {gridItems.map((item) => (
                      <ShoppableProductCard
                        key={`${blockKey}-${item.productId}`}
                        item={item}
                        selectedSkuId={selectedSkuMap[item.productId] ?? ''}
                        busySkuId={busySkuId}
                        addedNotice={addedNoticeMap[item.productId] ?? null}
                        onSelectSku={handleSelectSku}
                        onAddToCart={(it, sku) => void handleAddToCart(it, sku)}
                        onOpenTryOn={handleOpenTryOn}
                        onOpenPip={handleOpenPip}
                      />
                    ))}
                  </div>
                </section>
              );
            }

            if (block.type === 'CTA_BANNER') {
              return (
                <section
                  key={blockKey}
                  className="rounded-[32px] border border-[#B08A4A]/40 bg-[#1C1410] p-8 text-center text-[#FBF7EF] shadow-lg sm:p-10"
                >
                  {block.headingVi ? (
                    <h2 className="font-editorial text-3xl font-light text-[#EBCF8F] sm:text-4xl">
                      {block.headingVi}
                    </h2>
                  ) : null}
                  {block.bodyVi ? (
                    <p className="mx-auto mt-3 max-w-2xl text-sm text-[#FBF7EF]/80">
                      {block.bodyVi}
                    </p>
                  ) : null}
                  <div className="mt-6 flex justify-center">
                    <Link
                      href={block.ctaUrl?.trim() || '/bo-suu-tap'}
                      className="rounded-full bg-[#B08A4A] px-7 py-3 text-xs font-medium uppercase tracking-[0.18em] text-[#1C1410] transition-colors hover:bg-[#EBCF8F]"
                    >
                      {block.ctaLabel?.trim() || 'Khám phá ngay'}
                    </Link>
                  </div>
                </section>
              );
            }

            return null;
          })}
        </div>
      ) : null}

      {/* Full Paginated Shoppable Products Shelf from the Article */}
      {allReferencedProducts.length > 0 ? (
        <section
          ref={productsShelfRef}
          data-testid="editorial-embedded-products-shelf"
          className="mt-14 scroll-mt-28 border-t border-[#B08A4A]/25 pt-10"
        >
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div>
              <p className="atelier-eyebrow text-[#8A672C]">
                Shop The Story · Chọn Size &amp; Mua Ngay
              </p>
              <h2 className="font-editorial mt-1 text-3xl font-light text-[#1C1410] sm:text-4xl">
                Thiết kế xuất hiện trong bài viết ({allReferencedProducts.length})
              </h2>
            </div>
            <Link
              href="/bo-suu-tap"
              className="text-xs text-[#8A672C] underline underline-offset-4 hover:text-[#1C1410]"
            >
              Xem toàn bộ Bộ sưu tập →
            </Link>
          </div>

          <div className="mt-7 grid gap-6 sm:grid-cols-2 lg:grid-cols-4">
            {productsPagination.pageItems.map((item) => (
              <ShoppableProductCard
                key={`shelf-${item.productId}`}
                item={item}
                selectedSkuId={selectedSkuMap[item.productId] ?? ''}
                busySkuId={busySkuId}
                addedNotice={addedNoticeMap[item.productId] ?? null}
                onSelectSku={handleSelectSku}
                onAddToCart={(it, sku) => void handleAddToCart(it, sku)}
                onOpenTryOn={handleOpenTryOn}
                onOpenPip={handleOpenPip}
              />
            ))}
          </div>

          <PaginationBar
            page={productsPagination.page}
            totalPages={productsPagination.totalPages}
            totalItems={productsPagination.totalItems}
            pageSize={productsPagination.pageSize}
            pageSizeOptions={[12, 24]}
            itemLabel="thiết kế"
            scrollTargetRef={productsShelfRef}
            ariaLabel="Phân trang thiết kế trong bài viết"
            testId="editorial-products-pagination"
            onPageChange={productsPagination.setPage}
            onPageSizeChange={productsPagination.setPageSize}
          />
        </section>
      ) : null}

      {/* Footer Navigation */}
      <div className="mt-12 flex flex-wrap items-center justify-between gap-4 border-t border-[#B08A4A]/25 pt-6">
        <Link
          href="/cam-hung"
          className="rounded-full border border-[#8A672C]/50 px-5 py-2.5 text-xs uppercase tracking-[0.16em] text-[#8A672C] transition-colors hover:bg-[#1C1410] hover:text-[#EBCF8F]"
        >
          ← Tất cả bài Lookbook &amp; Cảm hứng
        </Link>
        <Link
          href="/bo-suu-tap"
          className="rounded-full bg-[#1C1410] px-6 py-2.5 text-xs uppercase tracking-[0.16em] text-[#EBCF8F] hover:opacity-90"
        >
          Khám phá Bộ sưu tập TryVibe →
        </Link>
      </div>
    </article>
  );
}
