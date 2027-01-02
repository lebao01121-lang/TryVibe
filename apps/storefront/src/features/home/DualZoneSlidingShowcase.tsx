'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  CampaignHero,
  HomeStageResponse,
  ProductSpuDto,
} from '@atelier/contracts';
import { showAtelierToast } from '@/components/AtelierToastProvider';
import type { StorefrontHeroView } from '@/lib/bootstrap';
import type {
  ActiveFlashSaleEventView,
  StorefrontCampaignView,
} from '@/lib/catalog-data';
import { CenterPeekHeroCarousel } from './CenterPeekHeroCarousel';
import {
  SHOWCASE_CATEGORY_PILLS,
  classifySlidePillKey,
  filterTrendingItemsByPill,
  resolveActiveShowcaseSlides,
  resolveSlideLiveHighlights,
  resolveTrendingShowcaseItems,
  type ShowcasePillKey,
} from './dual-zone-showcase-state';
import { TrendingShowcaseRail } from './TrendingShowcaseRail';

export interface DualZoneSlidingShowcaseProps {
  initialStage: HomeStageResponse | null;
  fallbackHero?: StorefrontHeroView | CampaignHero | null;
  campaigns?: readonly StorefrontCampaignView[];
  flashSales?: readonly ActiveFlashSaleEventView[];
  products?: readonly ProductSpuDto[];
  surface?: 'home' | 'promotions';
}

export function DualZoneSlidingShowcase({
  initialStage,
  fallbackHero = null,
  campaigns = [],
  flashSales = [],
  products = [],
  surface = 'home',
}: DualZoneSlidingShowcaseProps) {
  const [selectedPill, setSelectedPill] = useState<ShowcasePillKey>('ALL');
  const [activeSlideIndex, setActiveSlideIndex] = useState<number>(0);
  const [nowMs, setNowMs] = useState<number | null>(null);

  // Hydrate wall-clock post-mount (prevents React #418 SSR/client 1s text mismatch), then tick 1000ms for 0s expiry eviction
  useEffect(() => {
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);

  const allActiveSlides = useMemo(
    () =>
      resolveActiveShowcaseSlides({
        initialStage,
        fallbackHero,
        campaigns,
        flashSales,
        products,
        nowMs,
      }),
    [initialStage, fallbackHero, campaigns, flashSales, products, nowMs],
  );

  const visibleSlides = useMemo(() => {
    if (selectedPill === 'ALL') return allActiveSlides;
    const filtered = allActiveSlides.filter(
      (s) => classifySlidePillKey(s) === selectedPill,
    );
    return filtered.length > 0 ? filtered : allActiveSlides;
  }, [allActiveSlides, selectedPill]);

  useEffect(() => {
    if (activeSlideIndex >= visibleSlides.length) {
      setActiveSlideIndex(0);
    }
  }, [activeSlideIndex, visibleSlides.length]);

  const activeSlide =
    visibleSlides[activeSlideIndex % Math.max(1, visibleSlides.length)] ??
    visibleSlides[0] ??
    null;

  const liveHighlights = useMemo(
    () =>
      activeSlide ? resolveSlideLiveHighlights(activeSlide, nowMs) : null,
    [activeSlide, nowMs],
  );

  // Zone 2 Trending items depend ONLY on base data + explicit user pill click (NEVER on activeSlideIndex!)
  const baseTrendingItems = useMemo(
    () =>
      resolveTrendingShowcaseItems({
        initialStage,
        products,
        flashSales,
        limit: 12,
      }),
    [initialStage, products, flashSales],
  );

  const filteredTrendingItems = useMemo(
    () => filterTrendingItemsByPill(baseTrendingItems, selectedPill),
    [baseTrendingItems, selectedPill],
  );

  const handleSelectPill = useCallback(
    (pillKey: ShowcasePillKey) => {
      setSelectedPill(pillKey);
      if (pillKey === 'ALL') {
        setActiveSlideIndex(0);
        return;
      }
      const matchIdx = allActiveSlides.findIndex(
        (s) => classifySlidePillKey(s) === pillKey,
      );
      setActiveSlideIndex(matchIdx >= 0 ? matchIdx : 0);
    },
    [allActiveSlides],
  );

  const handleCopyVoucher = useCallback(async (code: string) => {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard) {
        await navigator.clipboard.writeText(code);
      }
      showAtelierToast(`Đã sao chép mã ưu đãi ${code}.`, 'success');
    } catch {
      showAtelierToast(`Mã ưu đãi: ${code}`, 'success');
    }
  }, []);

  return (
    <section
      data-testid="dual-zone-sliding-showcase"
      data-showcase-surface={surface}
      data-nav-theme="light"
      aria-label={'Sân khấu đa chiến dịch và kệ thịnh hành TryVibe'.normalize(
        'NFC',
      )}
      className="bg-[#FCFCFC] pt-4 pb-6 text-[#202020]"
    >
      {/* TIER 1: ShowcaseCategoryPills */}
      <div className="mx-auto max-w-[1400px] px-4 pb-2 sm:px-5">
        <div
          role="tablist"
          aria-label="Lọc nhanh nhóm chiến dịch đang diễn ra"
          data-testid="showcase-category-pills"
          className="flex items-center gap-2 overflow-x-auto pb-1.5 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {SHOWCASE_CATEGORY_PILLS.map((pill) => {
            const active = selectedPill === pill.key;
            return (
              <button
                key={pill.key}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`showcase-pill-${pill.key}`}
                onClick={() => handleSelectPill(pill.key)}
                className={`h-9 shrink-0 cursor-pointer rounded-full border px-4 text-[12.5px] font-medium whitespace-nowrap transition-colors ${
                  active
                    ? 'border-[#111111] bg-[#111111] text-[#FFFFFF]'
                    : 'border-[#E5E5E3] bg-[#FFFFFF] text-[#202020] hover:border-[#111111]'
                }`}
              >
                {pill.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* TIER 2 (ZONE 1): CenterPeekCampaignCarousel */}
      <CenterPeekHeroCarousel
        slides={visibleSlides}
        activeIndex={activeSlideIndex}
        onActiveIndexChange={setActiveSlideIndex}
        effectiveMediaMode={initialStage?.effectiveMediaMode}
        defaultIntervalMs={initialStage?.autoSlideIntervalMs ?? 5000}
        nowMs={nowMs}
      />

      {/* TIER 3: CampaignHighlightsStrip (4 Dynamic Metric Boxes synced with Active Slide) */}
      {liveHighlights ? (
        <div
          data-testid="campaign-highlights-strip"
          className="mx-auto mt-3.5 max-w-[1160px] px-4 sm:px-5"
        >
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            <div
              data-testid="highlight-box-discount"
              className="rounded-[14px] border border-[#E5E5E3] bg-[#FFFFFF] px-3.5 py-2.5"
            >
              <p className="text-[10.5px] font-medium uppercase tracking-[0.08em] text-[#666660]">
                Mức ưu đãi
              </p>
              <p className="mt-0.5 truncate text-[13.5px] font-semibold text-[#111111] tabular-nums">
                {liveHighlights.discountLabel}
              </p>
            </div>

            <div
              data-testid="highlight-box-stock"
              className="rounded-[14px] border border-[#E5E5E3] bg-[#FFFFFF] px-3.5 py-2.5"
            >
              <p className="text-[10.5px] font-medium uppercase tracking-[0.08em] text-[#666660]">
                Thiết kế sẵn size
              </p>
              <p className="mt-0.5 whitespace-nowrap text-[13.5px] font-semibold text-[#15803D] tabular-nums">
                {liveHighlights.inStockDesignCount} thiết kế sẵn kho
              </p>
            </div>

            <div
              data-testid="highlight-box-voucher"
              className="rounded-[14px] border border-[#E5E5E3] bg-[#FFFFFF] px-3.5 py-2.5"
            >
              <p className="text-[10.5px] font-medium uppercase tracking-[0.08em] text-[#666660]">
                {liveHighlights.voucherCode
                  ? 'Mã Voucher kèm theo'
                  : 'Đặc quyền đơn hàng'}
              </p>
              {liveHighlights.voucherCode ? (
                <button
                  type="button"
                  onClick={() =>
                    void handleCopyVoucher(liveHighlights.voucherCode!)
                  }
                  className="mt-0.5 inline-flex cursor-pointer items-center gap-1.5 font-mono text-[13px] font-semibold text-[#111111] underline underline-offset-4 hover:text-[#C81E1E]"
                >
                  <span>{liveHighlights.voucherCode}</span>
                  <span className="font-sans text-[10px] text-[#666660]">
                    Sao chép
                  </span>
                </button>
              ) : liveHighlights.remainingQuota !== null ? (
                <p className="mt-0.5 whitespace-nowrap text-[13.5px] font-semibold text-[#C81E1E] tabular-nums">
                  Còn {liveHighlights.remainingQuota} suất Flash Sale
                </p>
              ) : (
                <p className="mt-0.5 truncate text-[13px] font-semibold text-[#111111]">
                  Freeship 100% từ 50.000₫
                </p>
              )}
            </div>

            <div
              data-testid="highlight-box-status"
              className="rounded-[14px] border border-[#E5E5E3] bg-[#FFFFFF] px-3.5 py-2.5"
            >
              <p className="text-[10.5px] font-medium uppercase tracking-[0.08em] text-[#666660]">
                Thời hạn &amp; Trạng thái
              </p>
              <p className="mt-0.5 truncate text-[13px] font-semibold text-[#111111] tabular-nums">
                {liveHighlights.statusLabel}
              </p>
            </div>
          </div>
        </div>
      ) : null}

      {/* TIER 4 (ZONE 2): TrendingShowcaseRail */}
      <TrendingShowcaseRail
        items={filteredTrendingItems}
        viewAllHref={surface === 'promotions' ? '/bo-suu-tap?sale=1' : '/khuyen-mai'}
      />
    </section>
  );
}
