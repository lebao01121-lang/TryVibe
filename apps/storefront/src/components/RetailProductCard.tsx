'use client';

import Link from 'next/link';
import { useState, type ReactNode } from 'react';
import {
  TryOnGarmentCategory,
  normalizeYaMeFitType,
  resolveYaMeTryOnCategory,
  type ProductSpuDto,
} from '@atelier/contracts';
import { FlashSaleCountdown } from '@/components/FlashSaleCountdown';
import { WishlistButton } from '@/components/WishlistButton';
import {
  attachTryVibeGarmentDragData,
  pipMirrorStore,
} from '@/features/virtual-tryon/vton/pipMirrorStore';
import {
  FORMAT_VND,
  isObsoleteDemoAssetUrl,
  type ActiveFlashSaleItemView,
} from '@/lib/catalog-data';
import { normalizeMediaUrl } from '@/lib/media-url';

export interface RetailProductCardProps {
  product: ProductSpuDto;
  flashItem?: ActiveFlashSaleItemView | null;
  badgeLabel?: string | null;
  recommendedSize?: string | null;
  inStockOverride?: boolean;
  outOfStockBadgeText?: string;
  outOfStockBadgeTestId?: string;
  topOverlayBadge?: ReactNode;
  bottomLeftOverlayBadge?: ReactNode;
  showFlashCountdown?: boolean;
  enableDragToPip?: boolean;
  pipTryOnTestId?: string;
  tryOnTestId?: string;
  quickAddTestId?: string;
  testId?: string;
  onQuickTryOn?: (product: ProductSpuDto, variantIndex: number) => void;
  onQuickAdd?: (product: ProductSpuDto, variantIndex: number) => void;
  quickAddLabel?: string;
  quickAddDisabled?: boolean;
  onNavigate?: () => void;
  footerSlot?: ReactNode;
  className?: string;
}

const isProductVtonSupported = (p: ProductSpuDto): boolean => {
  if (p.tryonGarmentCategory === TryOnGarmentCategory.NONE) return false;
  const cat = resolveYaMeTryOnCategory(
    `${p.categorySlug ?? ''} ${p.categoryName ?? ''} ${p.slug} ${p.name}`,
  );
  return cat !== TryOnGarmentCategory.NONE && (Boolean(p.model3dUrl) || p.isTryonEnabled);
};

const shortFitTag = (p: ProductSpuDto): string | null => {
  if (!isProductVtonSupported(p) || !p.fitType) return null;
  return normalizeYaMeFitType(p.fitType).split('_')[0] ?? null;
};

const cleanRetailColorName = (rawColor: string | null | undefined): string =>
  (rawColor ?? '').replace(/\s+YaMe$/i, '').trim();

const normalizeRetailBadgeVi = (rawBadge: string | null | undefined): string | null => {
  const trimmed = (rawBadge ?? '').trim();
  if (!trimmed) return null;
  const upper = trimmed.toUpperCase();
  if (upper === 'NEW') return 'MỚI';
  if (upper === 'SALE') return 'GIẢM GIÁ';
  if (upper === 'BEST SELLER' || upper === 'BESTSELLER' || upper === 'HOT') {
    return 'BÁN CHẠY';
  }
  return trimmed;
};

export function RetailProductCard({
  product,
  flashItem = null,
  badgeLabel = null,
  recommendedSize = null,
  inStockOverride,
  outOfStockBadgeText = 'Tạm hết hàng',
  outOfStockBadgeTestId,
  topOverlayBadge,
  bottomLeftOverlayBadge,
  showFlashCountdown = false,
  enableDragToPip = true,
  pipTryOnTestId,
  tryOnTestId,
  quickAddTestId,
  testId,
  onQuickTryOn,
  onQuickAdd,
  quickAddLabel = '+ Thêm nhanh',
  quickAddDisabled = false,
  onNavigate,
  footerSlot,
  className = '',
}: RetailProductCardProps) {
  const [selectedVariantIdx, setSelectedVariantIdx] = useState(0);
  const [failedImageUrl, setFailedImageUrl] = useState<string | null>(null);

  const variants = product.variants ?? [];
  const safeIdx = selectedVariantIdx < variants.length ? selectedVariantIdx : 0;
  const activeVariant = variants[safeIdx] ?? variants[0];
  const activeSku =
    activeVariant?.skus.find((s) => s.inStock) ?? activeVariant?.skus[0];

  const rawCandidateUrl = normalizeMediaUrl(
    activeVariant?.lookbookMainUrl ||
      activeVariant?.rackFrontUrl ||
      activeVariant?.tryonFlatPreviewUrl ||
      product.tryonFlatAssetUrl ||
      '',
  );
  const candidateUrl =
    rawCandidateUrl && !isObsoleteDemoAssetUrl(rawCandidateUrl)
      ? rawCandidateUrl
      : product.slug
        ? `/products/${product.slug}-1.webp`
        : '';
  const primaryImageUrl =
    candidateUrl && candidateUrl !== failedImageUrl ? candidateUrl : '';
  const rawSecondaryUrl =
    activeVariant?.lookbookGalleryUrls
      ?.map((u) => normalizeMediaUrl(u))
      .find(
        (u): u is string =>
          typeof u === 'string' &&
          u.length > 0 &&
          !isObsoleteDemoAssetUrl(u) &&
          u !== primaryImageUrl,
      ) ||
    (() => {
      const normalizedRackBack = normalizeMediaUrl(activeVariant?.rackBackUrl);
      return normalizedRackBack &&
        !isObsoleteDemoAssetUrl(normalizedRackBack) &&
        normalizedRackBack !== primaryImageUrl
        ? normalizedRackBack
        : null;
    })();
  const secondaryImageUrl = rawSecondaryUrl;

  const msrp =
    (product as ProductSpuDto & { msrpPriceVnd?: number }).msrpPriceVnd ??
    activeSku?.basePriceVnd ??
    product.minPriceVnd;
  const skuSale =
    activeSku?.salePriceVnd && activeSku.salePriceVnd > 0
      ? activeSku.salePriceVnd
      : product.minPriceVnd;
  const displayPrice =
    flashItem?.flashPriceVnd ?? Math.min(skuSale, product.minPriceVnd);
  const comparePrice =
    flashItem && (flashItem.originalPriceVnd ?? msrp) > displayPrice
      ? (flashItem.originalPriceVnd ?? msrp)
      : msrp > displayPrice
        ? msrp
        : null;
  const discountPct =
    comparePrice && comparePrice > displayPrice
      ? Math.round(((comparePrice - displayPrice) / comparePrice) * 100)
      : 0;

  const isInStock =
    typeof inStockOverride === 'boolean'
      ? inStockOverride
      : product.stockStatusSummary !== 'OUT_OF_STOCK';
  const isLowStock = isInStock && product.stockStatusSummary === 'LOW_STOCK';
  const canTryOn3d = isProductVtonSupported(product);
  const fitBadge = shortFitTag(product);
  const visibleVariants = variants.slice(0, 6);
  const overflowCount = Math.max(0, variants.length - visibleVariants.length);

  const cleanBadgeLabel = normalizeRetailBadgeVi(badgeLabel);
  const isLaunch20 =
    discountPct >= 18 &&
    discountPct <= 22 &&
    (cleanBadgeLabel === 'MỚI' ||
      Boolean((product as { isNewLaunchTrial?: boolean }).isNewLaunchTrial));

  const resolvedTopBadgeText = !isInStock
    ? null
    : isLaunch20
      ? 'MỚI -20%'
      : discountPct >= 30
        ? `ƯU ĐÃI -${discountPct}%`
        : discountPct > 0
          ? cleanBadgeLabel === 'MỚI'
            ? `MỚI -${discountPct}%`
            : `-${discountPct}%`
          : flashItem || product.flashSale
            ? 'GIẢM GIÁ'
            : cleanBadgeLabel;

  const cleanActiveColorName =
    cleanRetailColorName(activeVariant?.colorName) || activeVariant?.colorName;
  const dragPayload = {
    productId: product.id,
    variantId: activeVariant?.id,
    skuId: activeSku?.id,
    slug: product.slug,
    name: product.name,
    imageUrl: primaryImageUrl,
    colorName: cleanActiveColorName,
    colorHex: activeVariant?.colorHex,
    priceVnd: displayPrice,
    garmentCategory: product.tryonGarmentCategory,
  };
  const productHref = `/san-pham/${encodeURIComponent(product.slug)}`;
  const tryOnHref = `/thu-do-ai?product=${encodeURIComponent(product.slug)}`;
  const hasQuickActions =
    Boolean(onQuickAdd) ||
    canTryOn3d ||
    Boolean(pipTryOnTestId && canTryOn3d) ||
    Boolean(bottomLeftOverlayBadge);

  return (
    <article
      data-testid={testId ?? `retail-product-card-${product.slug}`}
      data-in-stock={
        typeof inStockOverride === 'boolean' ? String(inStockOverride) : undefined
      }
      draggable={enableDragToPip && canTryOn3d}
      onDragStart={(e) => {
        if (enableDragToPip && canTryOn3d) {
          attachTryVibeGarmentDragData(e.dataTransfer, dragPayload);
        }
      }}
      className={`group flex flex-col rounded-none border-0 shadow-none bg-transparent ${className}`}
    >
      <div className="aspect-[3/4] w-full bg-[#F5F5F5] relative overflow-hidden rounded-none">
        <Link
          href={productHref}
          onClick={onNavigate}
          className="block h-full w-full"
        >
          {primaryImageUrl ? (
            <>
              <img
                src={primaryImageUrl}
                alt={product.name}
                width={600}
                height={800}
                loading="lazy"
                decoding="async"
                onError={() => setFailedImageUrl(primaryImageUrl)}
                className={`h-full w-full object-cover transition-all duration-500 group-hover:scale-[1.03] ${
                  secondaryImageUrl ? 'group-hover:opacity-0' : ''
                } ${!isInStock ? 'grayscale-[30%] opacity-85' : ''}`}
              />
              {secondaryImageUrl ? (
                <img
                  src={secondaryImageUrl}
                  alt={`${product.name} — góc chi tiết`}
                  width={600}
                  height={800}
                  loading="lazy"
                  decoding="async"
                  className="absolute inset-0 h-full w-full object-cover opacity-0 transition-all duration-500 group-hover:scale-[1.03] group-hover:opacity-100"
                />
              ) : null}
            </>
          ) : (
            <div className="flex h-full w-full flex-col items-center justify-center bg-[#F5F5F5] px-4 text-center">
              <span className="text-xs font-semibold uppercase tracking-[0.2em] text-[#202020]">
                TryVibe
              </span>
              <span className="mt-1 text-[11px] text-[#666666]">
                {product.categoryName || 'Thiết kế Nam'}
              </span>
            </div>
          )}
        </Link>

        {/* Top-left sharp solid black YaMe badges + F1..F5 fit tag */}
        <div className="pointer-events-none absolute top-2.5 left-2.5 z-10 flex max-w-[calc(100%-3rem)] flex-wrap items-center gap-1">
          {topOverlayBadge}
          {!isInStock ? (
            <span
              data-testid={outOfStockBadgeTestId}
              className="bg-[#000000] text-[#FFFFFF] text-[10px] font-medium uppercase px-2 py-1 rounded-none whitespace-nowrap"
            >
              {outOfStockBadgeText}
            </span>
          ) : resolvedTopBadgeText ? (
            <span className="bg-[#000000] text-[#FFFFFF] text-[10px] font-medium uppercase px-2 py-1 rounded-none whitespace-nowrap tabular-nums">
              {resolvedTopBadgeText}
            </span>
          ) : null}
          {fitBadge ? (
            <span className="border border-[#DDDDDD] bg-[#FFFFFF]/95 text-[#202020] text-[10px] font-semibold uppercase px-1.5 py-1 rounded-none whitespace-nowrap">
              {fitBadge}
            </span>
          ) : null}
          {isLowStock ? (
            <span className="border border-[#DDDDDD] bg-[#FFFFFF] text-[#202020] text-[10px] font-medium uppercase px-2 py-1 rounded-none whitespace-nowrap">
              Sắp hết
            </span>
          ) : null}
        </div>

        <div className="absolute top-2.5 right-2.5 z-10">
          <WishlistButton
            productId={product.id}
            preferredSkuId={activeSku?.id}
            variantId={activeVariant?.id}
            productName={product.name}
            priceVnd={displayPrice}
            className="rounded-none border-[#DDDDDD] bg-[#FFFFFF]/90 shadow-none"
          />
        </div>

        {/* Sharp 0px quick actions: Thử 3D (only for wearable apparel) & Quick Add */}
        {hasQuickActions ? (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 flex flex-col gap-1.5 p-2 transition-all duration-200 lg:translate-y-1.5 lg:opacity-0 lg:group-hover:translate-y-0 lg:group-hover:opacity-100 lg:focus-within:translate-y-0 lg:focus-within:opacity-100">
            {bottomLeftOverlayBadge || (pipTryOnTestId && canTryOn3d) ? (
              <div className="pointer-events-auto flex items-center gap-1">
                {bottomLeftOverlayBadge}
                {pipTryOnTestId && canTryOn3d ? (
                  <button
                    type="button"
                    data-testid={pipTryOnTestId}
                    onClick={() => pipMirrorStore.openOrSwapInPip(dragPayload)}
                    title="Mở Gương Nổi PiP hoặc kéo thẻ thả vào gương"
                    className="cursor-pointer rounded-none border border-[#DDDDDD] bg-[#FFFFFF]/95 px-2 py-1 text-[10px] font-medium uppercase tracking-[0.06em] text-[#202020] whitespace-nowrap transition-colors hover:border-[#000000]"
                  >
                    + Thử Ngay
                  </button>
                ) : null}
              </div>
            ) : null}

            {canTryOn3d || onQuickAdd ? (
              <div className="pointer-events-auto flex items-stretch gap-1">
                {canTryOn3d ? (
                  onQuickTryOn ? (
                    <button
                      type="button"
                      data-testid={tryOnTestId}
                      onClick={() => onQuickTryOn(product, safeIdx)}
                      className="flex-1 cursor-pointer rounded-none border border-[#1C2024] bg-[#1C2024] px-2.5 py-2 text-center text-[11px] font-medium uppercase tracking-[0.06em] text-[#FFFFFF] whitespace-nowrap transition-colors hover:bg-[#000000]"
                    >
                      Thử 3D
                    </button>
                  ) : (
                    <Link
                      href={tryOnHref}
                      data-testid={tryOnTestId}
                      onClick={onNavigate}
                      className="flex-1 rounded-none border border-[#1C2024] bg-[#1C2024] px-2.5 py-2 text-center text-[11px] font-medium uppercase tracking-[0.06em] text-[#FFFFFF] whitespace-nowrap transition-colors hover:bg-[#000000]"
                    >
                      Thử 3D
                    </Link>
                  )
                ) : null}

                {onQuickAdd ? (
                  <button
                    type="button"
                    data-testid={quickAddTestId}
                    disabled={quickAddDisabled || !isInStock}
                    onClick={() => onQuickAdd(product, safeIdx)}
                    className="flex-1 cursor-pointer rounded-none border border-[#1C2024] bg-[#FFFFFF]/95 px-2.5 py-2 text-center text-[11px] font-medium uppercase tracking-[0.05em] text-[#202020] whitespace-nowrap transition-colors hover:bg-[#1C2024] hover:text-[#FFFFFF] disabled:cursor-not-allowed disabled:border-[#DDDDDD] disabled:text-[#888888] disabled:opacity-70"
                  >
                    {!isInStock ? 'Hết hàng' : quickAddLabel}
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Product metadata */}
      <div className="flex flex-1 flex-col pt-3 pb-1">
        {visibleVariants.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2">
            {visibleVariants.map((variant, idx) => {
              const cleanSwatchLabel =
                cleanRetailColorName(variant.colorName) || 'Mặc định';
              return (
                <button
                  key={variant.id}
                  type="button"
                  aria-label={`Xem màu ${cleanSwatchLabel}`}
                  aria-pressed={idx === safeIdx}
                  title={cleanSwatchLabel}
                  onClick={() => setSelectedVariantIdx(idx)}
                  className={`h-3.5 w-3.5 cursor-pointer rounded-full border transition ${
                    idx === safeIdx
                      ? 'border-[#111111] ring-1 ring-[#111111] ring-offset-2'
                      : 'border-black/20 hover:scale-110'
                  }`}
                  style={{ backgroundColor: variant.colorHex }}
                />
              );
            })}
            {overflowCount > 0 ? (
              <span className="text-[11px] font-medium text-[#666666] whitespace-nowrap tabular-nums">
                +{overflowCount}
              </span>
            ) : null}
          </div>
        ) : null}

        <Link
          href={productHref}
          onClick={onNavigate}
          title={product.name}
          className="mt-2 block text-[13px] sm:text-[14px] leading-[1.4] text-[#202020] line-clamp-2 transition-colors hover:text-[#000000] hover:underline hover:underline-offset-2"
        >
          {product.name}
        </Link>

        {showFlashCountdown && flashItem ? (
          <div className="mt-2">
            <FlashSaleCountdown
              endsAt={flashItem.endsAt}
              flashQuota={flashItem.flashQuota}
              soldQty={flashItem.soldQty}
              flashPriceVnd={flashItem.flashPriceVnd}
              originalPriceVnd={comparePrice ?? product.minPriceVnd}
              variant="compact"
            />
          </div>
        ) : null}

        <div className="mt-1.5 flex flex-wrap items-baseline justify-between gap-1.5">
          <div className="flex flex-wrap items-baseline gap-2 tabular-nums whitespace-nowrap">
            {comparePrice ? (
              <span className="text-[12px] text-[#888888] line-through tabular-nums whitespace-nowrap">
                {FORMAT_VND(comparePrice)}
              </span>
            ) : null}
            <span className="text-[14px] font-semibold text-[#111111] tabular-nums whitespace-nowrap">
              {FORMAT_VND(displayPrice)}
            </span>
          </div>
          {recommendedSize ? (
            <span className="rounded-none border border-[#15803D]/30 bg-[#15803D]/10 px-1.5 py-0.5 text-[10px] font-semibold whitespace-nowrap tabular-nums text-[#15803D]">
              Cỡ {recommendedSize}
            </span>
          ) : null}
        </div>

        {footerSlot ? <div className="mt-2.5">{footerSlot}</div> : null}
      </div>
    </article>
  );
}
