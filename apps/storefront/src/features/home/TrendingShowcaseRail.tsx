'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  TryOnMode,
  resolveYaMeTryOnCategory,
  type TrendingShowcaseItemDto,
} from '@atelier/contracts';
import { usePrefersReducedMotion } from '@atelier/motion-kit';
import { SafeAtelierImage } from '@/components/SafeAtelierImage';
import {
  getCurrentReturnPath,
  requireStorefrontAuthForService,
} from '@/lib/auth-gate';
import { FORMAT_VND } from '@/lib/catalog-data';
import { openVirtualTryOnModal } from '@/lib/storefront-actions';

export interface TrendingShowcaseRailProps {
  items: readonly TrendingShowcaseItemDto[];
  viewAllHref?: string;
}

export function TrendingShowcaseRail({
  items,
  viewAllHref = '/khuyen-mai',
}: TrendingShowcaseRailProps) {
  const reducedMotion = usePrefersReducedMotion();
  const railRef = useRef<HTMLDivElement | null>(null);
  const [paused, setPaused] = useState(false);

  const scrollByStep = useCallback((direction: 1 | -1) => {
    const el = railRef.current;
    if (!el) return;
    const step = 256 * direction;
    const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
    if (direction === 1 && el.scrollLeft >= maxScroll - 12) {
      el.scrollTo({ left: 0, behavior: 'smooth' });
      return;
    }
    el.scrollBy({ left: step, behavior: 'smooth' });
  }, []);

  // Gentle independent auto-scroll (decoupled from Zone 1 5000ms timer!)
  useEffect(() => {
    if (paused || reducedMotion || items.length <= 3) return undefined;
    const timer = window.setTimeout(() => {
      scrollByStep(1);
    }, 4200);
    return () => window.clearTimeout(timer);
  }, [paused, reducedMotion, items.length, scrollByStep]);

  const handleTryOnCard = useCallback((item: TrendingShowcaseItemDto) => {
    requireStorefrontAuthForService(
      {
        type: 'OPEN_TRYON',
        productId: item.productId,
        ...(item.defaultSkuId ? { skuId: item.defaultSkuId } : {}),
        garmentImageUrl: item.imageUrl,
        productTitle: item.name,
        mode: 'MODAL',
        returnPath: getCurrentReturnPath(),
        createdAt: Date.now(),
      },
      () => {
        const cat = resolveYaMeTryOnCategory(`${item.slug} ${item.name}`);
        const ref = {
          productId: item.productId,
          ...(item.defaultSkuId ? { skuId: item.defaultSkuId } : {}),
          slug: item.slug,
          productName: item.name,
          imageUrl: item.imageUrl,
          garmentCategory: cat,
        };
        openVirtualTryOnModal(
          cat === 'LOWER'
            ? { mode: TryOnMode.SINGLE, lower: ref }
            : { mode: TryOnMode.SINGLE, upper: ref },
        );
      },
    );
  }, []);

  if (items.length === 0) return null;

  return (
    <section
      data-testid="trending-showcase-rail-section"
      aria-labelledby="trending-showcase-heading"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onTouchStart={() => setPaused(true)}
      onTouchEnd={() => setPaused(false)}
      className="mx-auto mt-6 max-w-[1400px] px-4 sm:px-5"
    >
      <div className="flex items-center justify-between gap-3 pb-3">
        <div className="flex items-center gap-3">
          <h2
            id="trending-showcase-heading"
            className="text-[14px] font-bold uppercase tracking-[0.12em] text-[#111111] sm:text-[15px]"
          >
            {'THỊNH HÀNH & ĐANG SALE'.normalize('NFC')}
          </h2>
          <Link
            href={viewAllHref}
            className="inline-flex items-center gap-1 text-[12.5px] font-medium text-[#666660] transition-colors hover:text-[#111111]"
          >
            <span>Xem tất cả</span>
            <span aria-hidden="true">&gt;</span>
          </Link>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            aria-label="Cuộn kệ thịnh hành sang trái"
            data-testid="trending-rail-prev-btn"
            onClick={() => {
              setPaused(true);
              scrollByStep(-1);
            }}
            className="inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-full border border-[#E5E5E3] bg-[#FFFFFF] text-sm text-[#111111] transition-colors hover:border-[#111111]"
          >
            ‹
          </button>
          <button
            type="button"
            aria-label="Cuộn kệ thịnh hành sang phải"
            data-testid="trending-rail-next-btn"
            onClick={() => {
              setPaused(true);
              scrollByStep(1);
            }}
            className="inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-full border border-[#E5E5E3] bg-[#FFFFFF] text-sm text-[#111111] transition-colors hover:border-[#111111]"
          >
            ›
          </button>
        </div>
      </div>

      <div
        ref={railRef}
        data-testid="trending-showcase-rail"
        className="flex snap-x snap-mandatory gap-3.5 overflow-x-auto pb-3 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {items.map((item) => (
          <article
            key={item.productId}
            data-testid={`trending-card-top-${item.rankNumber}`}
            className="group w-[188px] shrink-0 snap-start rounded-[16px] border border-[#E5E5E3] bg-[#FFFFFF] p-2.5 transition-colors hover:border-[#111111] sm:w-[216px]"
          >
            <div className="relative aspect-[3/4] w-full overflow-hidden rounded-[12px] bg-[#F5F5F5]">
              <Link
                href={`/san-pham/${encodeURIComponent(item.slug)}`}
                className="block h-full w-full"
              >
                <SafeAtelierImage
                  src={item.imageUrl}
                  fallbackKind="product"
                  alt={item.name}
                  width={300}
                  height={400}
                  className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-[1.04]"
                />
              </Link>

              {/* Top-Left Rank Badge: TOP 1, TOP 2, TOP 3... */}
              <span
                data-testid={`trending-rank-badge-${item.rankNumber}`}
                className="pointer-events-none absolute top-2 left-2 rounded-full bg-[#111111] px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-[0.06em] text-[#FFFFFF] whitespace-nowrap tabular-nums"
              >
                TOP {item.rankNumber}
              </span>

              {/* Top-Right Status Badge: ⚡ SALE or ✦ THỬ AI */}
              {item.isOnSale ? (
                <span className="pointer-events-none absolute top-2 right-2 rounded-full border border-black/10 bg-[#FFFFFF]/95 px-2 py-0.5 text-[10px] font-semibold text-[#C81E1E] whitespace-nowrap tabular-nums">
                  ⚡ SALE{item.discountPct > 0 ? ` -${item.discountPct}%` : ''}
                </span>
              ) : item.tryonEnabled ? (
                <button
                  type="button"
                  onClick={() => handleTryOnCard(item)}
                  className="absolute top-2 right-2 cursor-pointer rounded-full border border-black/10 bg-[#FFFFFF]/95 px-2 py-0.5 text-[10px] font-semibold text-[#111111] whitespace-nowrap transition-colors hover:bg-[#111111] hover:text-[#FFFFFF]"
                >
                  ✦ THỬ AI
                </button>
              ) : null}
            </div>

            <div className="pt-2.5">
              <p className="truncate text-[10.5px] font-medium uppercase tracking-[0.06em] text-[#666660]">
                {item.categoryPill}
              </p>
              <Link
                href={`/san-pham/${encodeURIComponent(item.slug)}`}
                title={item.name}
                className="mt-0.5 line-clamp-1 block text-[13px] font-medium text-[#111111] hover:underline"
              >
                {item.name}
              </Link>

              <div className="mt-1 flex items-center justify-between gap-1.5 whitespace-nowrap tabular-nums">
                <div className="flex items-baseline gap-1.5">
                  <span className="text-[13.5px] font-semibold text-[#111111]">
                    {FORMAT_VND(item.salePriceVnd)}
                  </span>
                  {item.basePriceVnd > item.salePriceVnd ? (
                    <span className="text-[11px] text-[#888888] line-through">
                      {FORMAT_VND(item.basePriceVnd)}
                    </span>
                  ) : null}
                </div>

                {item.tryonEnabled && item.isOnSale ? (
                  <button
                    type="button"
                    onClick={() => handleTryOnCard(item)}
                    title="Ướm thử trên Phòng Thử Đồ AI"
                    className="cursor-pointer rounded-full border border-[#E5E5E3] px-2 py-0.5 text-[10px] font-medium text-[#202020] transition-colors hover:border-[#111111]"
                  >
                    ✦ AI
                  </button>
                ) : null}
              </div>
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}
