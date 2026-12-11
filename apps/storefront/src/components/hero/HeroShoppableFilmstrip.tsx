'use client';

import Link from 'next/link';
import { useMemo, useRef } from 'react';
import {
  HeroStageTrackEventType,
  TryOnGarmentCategory,
  TryOnMode,
  type PromotedBrandLineDto,
  type PromotedBrandLineItem,
} from '@atelier/contracts';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import { FORMAT_VND } from '@/lib/catalog-data';
import {
  openProductLineTryOn,
  openVirtualTryOnModal,
} from '@/lib/storefront-actions';
import {
  buildGarmentRefFromPromotedItem,
  buildHeroLineTryOnParams,
  buildHeroUtmUrl,
  resolvePromotedBrandLineCounts,
  sortPromotedLineItems,
  trackHeroStageEvent,
} from './hero-cue-utils';

export interface HeroShoppableFilmstripProps {
  slotId: string;
  promotedBrandLine: PromotedBrandLineDto;
  activeCueProductId?: string | null;
  enableTryonLineCta?: boolean;
  onClose?: () => void;
}

function resolveDisplayPricing(item: PromotedBrandLineItem): {
  activePriceVnd: number;
  compareAtPriceVnd: number | null;
  isFlash: boolean;
} {
  if (
    item.isFlashSale &&
    typeof item.flashPriceVnd === 'number' &&
    item.flashPriceVnd > 0
  ) {
    return {
      activePriceVnd: item.flashPriceVnd,
      compareAtPriceVnd:
        item.minPriceVnd > item.flashPriceVnd ? item.minPriceVnd : null,
      isFlash: true,
    };
  }

  if (
    typeof item.salePriceVnd === 'number' &&
    item.salePriceVnd > 0 &&
    item.salePriceVnd < item.minPriceVnd
  ) {
    return {
      activePriceVnd: item.salePriceVnd,
      compareAtPriceVnd: item.minPriceVnd,
      isFlash: false,
    };
  }

  return {
    activePriceVnd: item.salePriceVnd ?? item.minPriceVnd,
    compareAtPriceVnd: null,
    isFlash: false,
  };
}

export function HeroShoppableFilmstrip({
  slotId,
  promotedBrandLine,
  activeCueProductId = null,
  enableTryonLineCta = true,
  onClose,
}: HeroShoppableFilmstripProps) {
  const trayRef = useRef<HTMLDivElement | null>(null);
  const railRef = useRef<HTMLDivElement | null>(null);

  const orderedItems = useMemo(
    () => sortPromotedLineItems(promotedBrandLine.items),
    [promotedBrandLine.items],
  );

  const pagination = usePagination(orderedItems, {
    initialPageSize: 6,
    resetDeps: [promotedBrandLine.productLineId, slotId],
  });

  const counts = useMemo(
    () => resolvePromotedBrandLineCounts(promotedBrandLine),
    [promotedBrandLine],
  );

  const exploreLineUrl = useMemo(
    () =>
      buildHeroUtmUrl(promotedBrandLine.canonicalUrl, {
        slotId,
        lineSlug: promotedBrandLine.productLineSlug,
      }),
    [promotedBrandLine.canonicalUrl, promotedBrandLine.productLineSlug, slotId],
  );

  const handleScrollRail = (direction: -1 | 1) => {
    const rail = railRef.current;
    if (!rail) return;
    rail.scrollBy({
      left: direction * 260,
      behavior: 'smooth',
    });
  };

  const handleTryOnItem = (item: PromotedBrandLineItem) => {
    void trackHeroStageEvent({
      slotId,
      eventType: HeroStageTrackEventType.TRYON_LAUNCH,
      productLineId: promotedBrandLine.productLineId,
      lineSlug: promotedBrandLine.productLineSlug,
      productId: item.productId,
    });

    if (enableTryonLineCta) {
      openProductLineTryOn(buildHeroLineTryOnParams(promotedBrandLine, item));
      return;
    }

    const garmentRef = buildGarmentRefFromPromotedItem(item);
    if (!garmentRef) return;

    if (item.tryonGarmentCategory === TryOnGarmentCategory.OVERALL) {
      openVirtualTryOnModal({ mode: TryOnMode.SINGLE, onePiece: garmentRef });
    } else if (item.tryonGarmentCategory === TryOnGarmentCategory.LOWER) {
      openVirtualTryOnModal({ mode: TryOnMode.SINGLE, lower: garmentRef });
    } else {
      openVirtualTryOnModal({ mode: TryOnMode.SINGLE, upper: garmentRef });
    }
  };

  const handleExploreLineClick = () => {
    void trackHeroStageEvent({
      slotId,
      eventType: HeroStageTrackEventType.LINE_CTA_CLICK,
      productLineId: promotedBrandLine.productLineId,
      lineSlug: promotedBrandLine.productLineSlug,
    });
  };

  if (orderedItems.length === 0) {
    return null;
  }

  return (
    <div
      ref={trayRef}
      data-testid="hero-shoppable-filmstrip"
      className="w-full rounded-[24px] border border-[#EBCF8F]/35 bg-[#1C1410]/84 p-4 text-[#FBF7EF] shadow-[0_26px_70px_-24px_rgba(0,0,0,0.78)] backdrop-blur-xl sm:p-5"
    >
      {/* Filmstrip Header */}
      <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2.5 border-b border-[#B08A4A]/25 pb-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-[#EBCF8F]/40 bg-[#B08A4A]/20 px-2.5 py-0.5 text-[10px] font-semibold uppercase tracking-[0.18em] text-[#EBCF8F]">
              ✦ Shoppable Filmstrip
            </span>
            <span
              className="truncate text-xs font-medium text-[#FBF7EF]/90"
              title={`${promotedBrandLine.brandName} — ${promotedBrandLine.productLineNameVi}`}
            >
              {promotedBrandLine.brandName} ·{' '}
              <span className="text-[#EBCF8F]">
                {promotedBrandLine.productLineNameVi}
              </span>
            </span>
            <span className="whitespace-nowrap font-mono text-[11px] text-[#FBF7EF]/65 tabular-nums">
              ({orderedItems.length} thiết kế nổi bật)
            </span>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => handleScrollRail(-1)}
            aria-label="Cuộn khay sản phẩm sang trái"
            className="hidden h-7 w-7 cursor-pointer items-center justify-center rounded-full border border-[#B08A4A]/40 bg-[#17110E]/80 text-xs text-[#EBCF8F] transition-colors hover:border-[#EBCF8F] hover:bg-[#B08A4A]/20 sm:inline-flex"
          >
            ‹
          </button>
          <button
            type="button"
            onClick={() => handleScrollRail(1)}
            aria-label="Cuộn khay sản phẩm sang phải"
            className="hidden h-7 w-7 cursor-pointer items-center justify-center rounded-full border border-[#B08A4A]/40 bg-[#17110E]/80 text-xs text-[#EBCF8F] transition-colors hover:border-[#EBCF8F] hover:bg-[#B08A4A]/20 sm:inline-flex"
          >
            ›
          </button>
          {onClose ? (
            <button
              type="button"
              onClick={onClose}
              data-testid="hero-filmstrip-close"
              aria-label="Thu gọn khay trượt thiết kế"
              className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-[#FBF7EF]/25 bg-[#17110E]/75 px-3 py-1 text-[10px] font-medium uppercase tracking-[0.16em] text-[#FBF7EF]/85 transition-colors hover:border-[#EBCF8F] hover:text-[#EBCF8F]"
            >
              Thu gọn ✕
            </button>
          ) : null}
        </div>
      </div>

      {/* Horizontal Scrollable Filmstrip Cards */}
      <div
        ref={railRef}
        className="flex snap-x snap-mandatory gap-3.5 overflow-x-auto pb-2 [scrollbar-color:rgba(176,138,74,0.45)_transparent] [scrollbar-width:thin]"
      >
        {pagination.pageItems.map((item) => {
          const pricing = resolveDisplayPricing(item);
          const isCueActive = activeCueProductId === item.productId;
          const detailHref = buildHeroUtmUrl(
            `/san-pham/${encodeURIComponent(item.slug)}`,
            {
              slotId,
              lineSlug: promotedBrandLine.productLineSlug,
            },
          );
          const visibleSwatches = (item.colorSwatches ?? []).slice(0, 5);
          const extraSwatchCount = Math.max(
            0,
            (item.colorSwatches?.length ?? 0) - visibleSwatches.length,
          );

          return (
            <article
              key={item.productId}
              data-testid={`hero-filmstrip-card-${item.productId}`}
              data-cue-active={isCueActive ? 'true' : 'false'}
              className={`group flex w-[212px] shrink-0 snap-start flex-col rounded-2xl border p-2.5 transition-all duration-300 sm:w-[224px] ${
                isCueActive
                  ? 'border-[#EBCF8F] bg-[#2B1F16]/90 shadow-[0_0_24px_-6px_rgba(235,207,143,0.45)]'
                  : 'border-[#B08A4A]/28 bg-[#17110E]/78 hover:border-[#EBCF8F]/60 hover:bg-[#241A13]/85'
              }`}
            >
              {/* 3:4 Portrait Media */}
              <Link
                href={detailHref}
                className="relative block aspect-[3/4] w-full overflow-hidden rounded-xl bg-[#2A1E17]"
              >
                {item.primaryImageUrl ? (
                  <img
                    src={item.primaryImageUrl}
                    alt={item.name}
                    loading="lazy"
                    decoding="async"
                    className="h-full w-full object-cover transition-transform duration-700 ease-out group-hover:scale-[1.06]"
                  />
                ) : (
                  <div className="flex h-full w-full items-center justify-center bg-gradient-to-b from-[#2A1E17] to-[#1C1410] font-editorial text-2xl tracking-[0.14em] text-[#EBCF8F]/55">
                    T&amp;V
                  </div>
                )}

                {/* Subtle status badges */}
                <div className="pointer-events-none absolute top-2 right-2 left-2 flex flex-wrap items-start justify-between gap-1">
                  {pricing.isFlash ? (
                    <span className="rounded-full bg-[#B08A4A] px-2 py-0.5 text-[9px] font-semibold uppercase tracking-[0.14em] text-[#1C1410] shadow-xs">
                      Flash Sale
                    </span>
                  ) : null}
                  {isCueActive ? (
                    <span className="ml-auto rounded-full border border-[#EBCF8F]/70 bg-[#1C1410]/85 px-2 py-0.5 text-[9px] font-semibold uppercase tracking-[0.12em] text-[#EBCF8F] backdrop-blur-sm">
                      ✦ Trong video
                    </span>
                  ) : !item.inStock || item.availableQty === 0 ? (
                    <span className="ml-auto rounded-full border border-white/20 bg-[#1C1410]/80 px-2 py-0.5 text-[9px] uppercase tracking-[0.12em] text-[#FBF7EF]/75 backdrop-blur-sm">
                      Chờ về hàng
                    </span>
                  ) : null}
                </div>
              </Link>

              {/* Card Body */}
              <div className="mt-2.5 flex flex-1 flex-col">
                <Link
                  href={detailHref}
                  className="block truncate font-editorial text-base leading-snug text-[#FBF7EF] transition-colors hover:text-[#EBCF8F]"
                  title={item.name}
                >
                  {item.name}
                </Link>

                {/* Price */}
                <div className="mt-1 flex flex-wrap items-baseline gap-1.5 whitespace-nowrap tabular-nums">
                  <span className="font-mono text-xs font-semibold text-[#EBCF8F]">
                    {FORMAT_VND(pricing.activePriceVnd)}
                  </span>
                  {pricing.compareAtPriceVnd ? (
                    <span className="font-mono text-[11px] text-[#FBF7EF]/45 line-through">
                      {FORMAT_VND(pricing.compareAtPriceVnd)}
                    </span>
                  ) : null}
                </div>

                {/* Color Swatches */}
                <div className="mt-2 flex min-h-[16px] items-center gap-1.5">
                  {visibleSwatches.map((swatch, idx) => (
                    <span
                      key={swatch.variantId ?? `${swatch.colorName}-${idx}`}
                      title={swatch.colorName}
                      aria-label={`Màu ${swatch.colorName}`}
                      className="h-3 w-3 shrink-0 rounded-full border border-[#FBF7EF]/40 shadow-xs"
                      style={{ backgroundColor: swatch.colorHex }}
                    />
                  ))}
                  {extraSwatchCount > 0 ? (
                    <span className="font-mono text-[10px] text-[#FBF7EF]/60 tabular-nums">
                      +{extraSwatchCount}
                    </span>
                  ) : null}
                </div>

                {/* Actions */}
                <div className="mt-3 flex items-center gap-1.5 pt-1">
                  {item.isTryonEnabled ? (
                    <button
                      type="button"
                      onClick={() => handleTryOnItem(item)}
                      data-testid={`hero-filmstrip-tryon-${item.productId}`}
                      className="flex-1 cursor-pointer whitespace-nowrap rounded-full bg-[#B08A4A] px-2.5 py-1.5 text-[10px] font-semibold uppercase tracking-[0.1em] text-[#1C1410] transition-colors hover:bg-[#EBCF8F]"
                    >
                      ✦ Ướm thử AI
                    </button>
                  ) : null}
                  <Link
                    href={detailHref}
                    data-testid={`hero-filmstrip-detail-${item.productId}`}
                    className={`whitespace-nowrap rounded-full border border-[#EBCF8F]/40 px-2.5 py-1.5 text-center text-[10px] font-medium uppercase tracking-[0.1em] text-[#FBF7EF]/90 transition-colors hover:border-[#EBCF8F] hover:text-[#EBCF8F] ${
                      item.isTryonEnabled ? 'shrink-0' : 'flex-1'
                    }`}
                  >
                    Xem chi tiết
                  </Link>
                </div>
              </div>
            </article>
          );
        })}

        {/* Final Luxury Navigation Card — Explore Full Product Line */}
        <Link
          href={exploreLineUrl}
          onClick={handleExploreLineClick}
          data-testid="hero-filmstrip-explore-line-card"
          className="group flex w-[212px] shrink-0 snap-start flex-col justify-between rounded-2xl border border-[#EBCF8F]/45 bg-gradient-to-b from-[#2A1F16]/90 via-[#1E1510]/92 to-[#17100C]/95 p-4 text-[#FBF7EF] transition-all duration-300 hover:border-[#EBCF8F] hover:shadow-[0_0_28px_-8px_rgba(235,207,143,0.45)] sm:w-[228px]"
        >
          <div>
            <span className="inline-flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.2em] text-[#EBCF8F]">
              ✦ {promotedBrandLine.brandName}
            </span>
            <p className="mt-3 font-editorial text-2xl leading-tight font-light text-[#FBF7EF] transition-colors group-hover:text-[#EBCF8F]">
              Khám phá trọn vẹn {promotedBrandLine.productLineNameVi} →
            </p>
            {promotedBrandLine.signatureMaterial ? (
              <p
                className="mt-2.5 line-clamp-2 text-xs leading-relaxed text-[#FBF7EF]/70"
                title={promotedBrandLine.signatureMaterial}
              >
                {promotedBrandLine.signatureMaterial}
              </p>
            ) : null}
          </div>

          <div className="mt-4 border-t border-[#B08A4A]/25 pt-3">
            <p className="font-mono text-[11px] text-[#EBCF8F]/90 tabular-nums">
              {counts.totalPublishedDesigns} thiết kế · {counts.inStockDesigns}{' '}
              sẵn kho
            </p>
            <span className="mt-2 inline-flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.18em] text-[#EBCF8F] transition-transform group-hover:translate-x-0.5">
              Vào gian hàng dòng →
            </span>
          </div>
        </Link>
      </div>

      {/* Pagination Bar (enforces pagination-and-tables rule for dynamic lists) */}
      <PaginationBar
        page={pagination.page}
        totalPages={pagination.totalPages}
        totalItems={pagination.totalItems}
        pageSize={pagination.pageSize}
        onPageChange={pagination.setPage}
        onPageSizeChange={pagination.setPageSize}
        pageSizeOptions={[6, 12, 24]}
        itemLabel="thiết kế"
        scrollTargetRef={trayRef}
        tone="dark"
        compact
        ariaLabel="Phân trang khay sản phẩm trên Sân khấu Hero"
        testId="hero-filmstrip-pagination"
      />
    </div>
  );
}
