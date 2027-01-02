'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import {
  TryOnMode,
  resolveYaMeTryOnCategory,
  type HeroCarouselSlideDto,
  type ShowcasePromotedProductDto,
} from '@atelier/contracts';
import { usePrefersReducedMotion } from '@atelier/motion-kit';
import { showAtelierToast } from '@/components/AtelierToastProvider';
import { SafeAtelierImage } from '@/components/SafeAtelierImage';
import {
  getCurrentReturnPath,
  requireStorefrontAuthForService,
} from '@/lib/auth-gate';
import { FORMAT_VND } from '@/lib/catalog-data';
import { normalizeMediaUrl } from '@/lib/media-url';
import { openVirtualTryOnModal } from '@/lib/storefront-actions';
import {
  clampAutoSlideIntervalMs,
  computeCenterPeekSlots,
  createCarouselTimerController,
  formatCountdownHhMmSs,
  resolveSlideLiveHighlights,
  type CarouselTimerController,
} from './dual-zone-showcase-state';

export interface CenterPeekHeroCarouselProps {
  slides: readonly HeroCarouselSlideDto[];
  activeIndex: number;
  onActiveIndexChange: (nextIndex: number) => void;
  effectiveMediaMode?: 'VIDEO' | 'POSTER';
  defaultIntervalMs?: number;
  nowMs: number | null;
}

export function CenterPeekHeroCarousel({
  slides,
  activeIndex,
  onActiveIndexChange,
  effectiveMediaMode,
  defaultIntervalMs = 5000,
  nowMs,
}: CenterPeekHeroCarouselProps) {
  const router = useRouter();
  const reducedMotion = usePrefersReducedMotion();

  const [filmstripOpen, setFilmstripOpen] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [failedVideoSlideId, setFailedVideoSlideId] = useState<string | null>(
    null,
  );

  const dragStartXRef = useRef<number | null>(null);
  const controllerRef = useRef<CarouselTimerController | null>(null);
  const onChangeRef = useRef(onActiveIndexChange);
  onChangeRef.current = onActiveIndexChange;

  const peekLayout = useMemo(
    () => computeCenterPeekSlots(slides, activeIndex),
    [slides, activeIndex],
  );
  const centerSlide = peekLayout.center;

  const activeIntervalMs = clampAutoSlideIntervalMs(
    centerSlide?.autoSlideIntervalMs ?? defaultIntervalMs,
  );

  // Initialize & sync deterministic 5000ms timer controller
  useEffect(() => {
    const ctrl = createCarouselTimerController({
      slideCount: slides.length,
      autoSlideEnabled: peekLayout.autoSlideEnabled,
      intervalMs: activeIntervalMs,
      initialIndex: peekLayout.activeIndex,
      onIndexChange: (nextIdx) => onChangeRef.current(nextIdx),
    });
    controllerRef.current = ctrl;
    return () => {
      ctrl.dispose();
      controllerRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const ctrl = controllerRef.current;
    if (!ctrl) return;
    ctrl.configure({
      slideCount: slides.length,
      autoSlideEnabled: peekLayout.autoSlideEnabled,
      intervalMs: activeIntervalMs,
    });
    if (ctrl.getIndex() !== peekLayout.activeIndex) {
      ctrl.setIndex(peekLayout.activeIndex);
    }
  }, [
    slides.length,
    peekLayout.autoSlideEnabled,
    peekLayout.activeIndex,
    activeIntervalMs,
  ]);

  useEffect(() => {
    controllerRef.current?.setPauseFlag('hovered', hovered);
  }, [hovered]);

  useEffect(() => {
    controllerRef.current?.setPauseFlag('dragging', dragging);
  }, [dragging]);

  useEffect(() => {
    controllerRef.current?.setPauseFlag('filmstripOpen', filmstripOpen);
  }, [filmstripOpen]);

  useEffect(() => {
    controllerRef.current?.setPauseFlag('reducedMotion', reducedMotion);
  }, [reducedMotion]);

  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const syncVisibility = () => {
      controllerRef.current?.setPauseFlag(
        'documentHidden',
        document.visibilityState === 'hidden',
      );
    };
    syncVisibility();
    document.addEventListener('visibilitychange', syncVisibility);
    return () =>
      document.removeEventListener('visibilitychange', syncVisibility);
  }, []);

  const goToSlide = useCallback((targetIdx: number) => {
    setFilmstripOpen(false);
    if (controllerRef.current) {
      controllerRef.current.setIndex(targetIdx);
    } else {
      onChangeRef.current(targetIdx);
    }
  }, []);

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      setFilmstripOpen(false);
      controllerRef.current?.next();
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      setFilmstripOpen(false);
      controllerRef.current?.prev();
    } else if (event.key === 'Escape') {
      setFilmstripOpen(false);
    }
  }, []);

  const handlePointerDown = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      if ((event.target as HTMLElement | null)?.closest('a,button')) return;
      dragStartXRef.current = event.clientX;
      setDragging(true);
    },
    [],
  );

  const handlePointerEnd = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      const startX = dragStartXRef.current;
      dragStartXRef.current = null;
      setDragging(false);
      if (startX === null || slides.length <= 1) return;
      const deltaX = event.clientX - startX;
      if (Math.abs(deltaX) >= 42) {
        setFilmstripOpen(false);
        if (deltaX < 0) controllerRef.current?.next();
        else controllerRef.current?.prev();
      }
    },
    [slides.length],
  );

  const handleLaunchTryOn = useCallback(
    (targetProduct?: ShowcasePromotedProductDto | null) => {
      if (!centerSlide) return;
      const tryOnItem =
        targetProduct ??
        centerSlide.promotedProducts.find((p) => p.tryonEnabled) ??
        centerSlide.promotedProducts[0] ??
        null;

      requireStorefrontAuthForService(
        {
          type: 'OPEN_TRYON',
          ...(tryOnItem?.productId ? { productId: tryOnItem.productId } : {}),
          ...(tryOnItem?.defaultSkuId ? { skuId: tryOnItem.defaultSkuId } : {}),
          ...(tryOnItem?.imageUrl
            ? { garmentImageUrl: tryOnItem.imageUrl }
            : {}),
          productTitle: tryOnItem?.name || centerSlide.headlineVi,
          ...(centerSlide.brandSlug ? { brandSlug: centerSlide.brandSlug } : {}),
          ...(centerSlide.lineSlug
            ? { productLineSlug: centerSlide.lineSlug }
            : {}),
          ...(centerSlide.lineName
            ? { productLineName: centerSlide.lineName }
            : {}),
          mode: 'MODAL',
          returnPath: getCurrentReturnPath(),
          createdAt: Date.now(),
        },
        () => {
          if (tryOnItem && tryOnItem.tryonEnabled) {
            const cat = resolveYaMeTryOnCategory(
              `${tryOnItem.slug} ${tryOnItem.name}`,
            );
            const ref = {
              productId: tryOnItem.productId,
              ...(tryOnItem.defaultSkuId
                ? { skuId: tryOnItem.defaultSkuId }
                : {}),
              slug: tryOnItem.slug,
              productName: tryOnItem.name,
              imageUrl: tryOnItem.imageUrl,
              garmentCategory: cat,
            };
            openVirtualTryOnModal(
              cat === 'LOWER'
                ? { mode: TryOnMode.SINGLE, lower: ref }
                : { mode: TryOnMode.SINGLE, upper: ref },
            );
          } else {
            router.push('/thu-do-ai');
          }
        },
      );
    },
    [centerSlide, router],
  );

  if (!centerSlide) return null;

  const isPosterForced = effectiveMediaMode === 'POSTER';
  const webmSourceUrl = (() => {
    const raw = normalizeMediaUrl(centerSlide.videoWebmUrl) ?? '';
    return raw.toLowerCase().endsWith('.webm') || raw.includes('webm')
      ? raw
      : '';
  })();
  const mp4SourceUrl = (() => {
    const raw = normalizeMediaUrl(centerSlide.videoMp4Url) ?? '';
    return raw.toLowerCase().endsWith('.mp4') || raw ? raw : '';
  })();
  const hasCenterVideo =
    !isPosterForced &&
    failedVideoSlideId !== centerSlide.slotId &&
    Boolean(webmSourceUrl || mp4SourceUrl);

  const highlights = resolveSlideLiveHighlights(centerSlide, nowMs);
  const topCountdownText =
    formatCountdownHhMmSs(centerSlide.endsAt, nowMs) || 'LIMITED DROP';
  const topBadgeText = (
    centerSlide.badgeLabel ||
    (centerSlide.brandName && centerSlide.lineName
      ? `✦ ${centerSlide.brandName.toUpperCase()} · ${centerSlide.lineName.toUpperCase()}`
      : centerSlide.categoryPillLabel || '✦ TRYVIBE MEN SHOWCASE')
  ).normalize('NFC');

  const summaryParts = [
    `${highlights.inStockDesignCount} Thiết kế sẵn kho`,
    highlights.discountLabel || `Ưu đãi tới -${highlights.maxDiscountPct}%`,
    ...(highlights.voucherCode ? [`Mã: ${highlights.voucherCode}`] : []),
  ];

  const isPaused =
    hovered || dragging || filmstripOpen || reducedMotion || !peekLayout.autoSlideEnabled;

  return (
    <div
      data-testid="center-peek-campaign-carousel"
      data-carousel-mode={peekLayout.mode}
      data-active-slide-index={peekLayout.activeIndex}
      data-auto-slide-paused={String(isPaused)}
      role="region"
      aria-roledescription="carousel"
      aria-label={'Sân khấu chiến dịch nổi bật TryVibe'.normalize('NFC')}
      tabIndex={0}
      onKeyDown={handleKeyDown}
      className="relative mx-auto max-w-[1440px] overflow-hidden px-2 py-2 outline-none sm:px-5"
    >
      <div className="relative flex items-center justify-center gap-3 sm:gap-5">
        {/* Left Symmetric Peek Card (Poster-Only, Zero Video Decode) */}
        {peekLayout.leftPeek ? (
          <button
            key={peekLayout.leftPeek.cloneKey}
            type="button"
            data-testid="carousel-left-peek"
            aria-label={`Chuyển tới chiến dịch trước: ${peekLayout.leftPeek.slide.headlineVi}`}
            onClick={() => goToSlide(peekLayout.leftPeek!.targetIndex)}
            className="group relative hidden aspect-[4/5] w-[13%] shrink-0 scale-95 cursor-pointer overflow-hidden rounded-[20px] border border-[#E5E5E3] bg-[#F6F6F5] opacity-55 transition-all duration-500 hover:opacity-80 sm:block sm:aspect-[16/9]"
          >
            <SafeAtelierImage
              src={peekLayout.leftPeek.slide.posterImageUrl}
              alt={peekLayout.leftPeek.slide.headlineVi}
              width={480}
              height={320}
              loading="lazy"
              className="h-full w-full object-cover object-top"
            />
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 bg-black/25"
            />
          </button>
        ) : null}

        {/* Center Focus Active Slide Card */}
        <article
          data-testid="carousel-center-active-card"
          data-slot-id={centerSlide.slotId}
          onMouseEnter={() => setHovered(true)}
          onMouseLeave={() => setHovered(false)}
          onPointerDown={handlePointerDown}
          onPointerUp={handlePointerEnd}
          onPointerCancel={handlePointerEnd}
          className={`relative aspect-[4/5] overflow-hidden rounded-[24px] border border-[#E5E5E3] bg-[#111111] text-[#FFFFFF] transition-all duration-500 sm:aspect-[16/9] ${
            peekLayout.mode === 'single'
              ? 'w-[94%] lg:w-[78%]'
              : 'w-[82%] lg:w-[68%]'
          }`}
        >
          {/* LCP-Safe Poster Image via SafeAtelierImage (fetchPriority="high") */}
          <SafeAtelierImage
            src={centerSlide.posterImageUrl}
            alt={centerSlide.headlineVi}
            width={1120}
            height={630}
            fetchPriority="high"
            loading="eager"
            decoding="async"
            testId="carousel-center-poster"
            className="h-full w-full object-cover object-top transition-transform duration-700"
          />

          {/* Center-Only Video Playback (Zero Video Decode on Peek Slides) */}
          {hasCenterVideo ? (
            <video
              key={centerSlide.slotId}
              autoPlay
              muted
              loop
              playsInline
              preload="metadata"
              poster={centerSlide.posterImageUrl || undefined}
              onError={() => setFailedVideoSlideId(centerSlide.slotId)}
              className="pointer-events-none absolute inset-0 h-full w-full object-cover object-top"
            >
              {webmSourceUrl ? (
                <source src={webmSourceUrl} type="video/webm" />
              ) : null}
              {mp4SourceUrl ? (
                <source src={mp4SourceUrl} type="video/mp4" />
              ) : null}
            </video>
          ) : null}

          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/85 via-black/30 to-black/15"
          />

          {/* Top Floating Pills: Left Campaign/Brand Badge + Right Live Countdown */}
          <div className="absolute inset-x-0 top-0 z-10 flex flex-wrap items-center justify-between gap-2 p-4 sm:p-6">
            <span
              data-testid="carousel-top-left-badge"
              className="inline-flex items-center rounded-full border border-white/20 bg-black/55 px-3.5 py-1.5 text-[11px] font-semibold uppercase tracking-[0.1em] text-[#FFFFFF] backdrop-blur-md"
            >
              {topBadgeText}
            </span>

            <span
              data-testid="carousel-top-right-countdown"
              className="inline-flex items-center rounded-full border border-white/20 bg-white/90 px-3.5 py-1.5 text-[11px] font-semibold uppercase tracking-[0.08em] text-[#111111] tabular-nums"
            >
              {topCountdownText}
            </span>
          </div>

          {/* Prev / Next Quick Arrows on Mobile & Desktop */}
          {slides.length > 1 ? (
            <>
              <button
                type="button"
                aria-label="Chiến dịch trước"
                data-testid="carousel-prev-btn"
                onClick={() => {
                  setFilmstripOpen(false);
                  controllerRef.current?.prev();
                }}
                className="absolute top-1/2 left-3 z-10 inline-flex h-9 w-9 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full border border-white/25 bg-black/45 text-base text-[#FFFFFF] backdrop-blur-sm transition-colors hover:bg-black/75"
              >
                ‹
              </button>
              <button
                type="button"
                aria-label="Chiến dịch tiếp theo"
                data-testid="carousel-next-btn"
                onClick={() => {
                  setFilmstripOpen(false);
                  controllerRef.current?.next();
                }}
                className="absolute top-1/2 right-3 z-10 inline-flex h-9 w-9 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full border border-white/25 bg-black/45 text-base text-[#FFFFFF] backdrop-blur-sm transition-colors hover:bg-black/75"
              >
                ›
              </button>
            </>
          ) : null}

          {/* Bottom Content & Balanced 3-Button Action Row */}
          <div className="absolute inset-x-0 bottom-0 z-10 p-4 sm:p-7">
            <h1 className="max-w-2xl font-[family-name:var(--yame-serif,Georgia,serif)] text-[24px] leading-[1.16] font-normal text-[#FFFFFF] sm:text-[34px] lg:text-[40px]">
              {centerSlide.headlineVi.normalize('NFC')}
            </h1>

            <p
              data-testid="carousel-summary-line"
              className="mt-1.5 text-[12.5px] font-medium text-white/85 tabular-nums sm:text-[13.5px]"
            >
              {summaryParts.join(' • ')}
            </p>

            {/* Balanced 3-Button Row */}
            <div className="mt-4 flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                data-testid="showcase-slide-tryon-btn"
                onClick={() => handleLaunchTryOn(null)}
                className="inline-flex h-[40px] cursor-pointer items-center justify-center rounded-full border border-white/35 bg-black/40 px-4 text-[12px] font-medium text-[#FFFFFF] backdrop-blur-sm transition-colors hover:border-[#FFFFFF] hover:bg-black/65"
              >
                ✦ Thử đồ AI
              </button>

              <Link
                href={centerSlide.primaryCtaUrl || '/khuyen-mai'}
                data-testid="showcase-slide-primary-cta"
                className="inline-flex h-[42px] items-center justify-center rounded-full border border-white/15 bg-[#111111] px-6 text-[12.5px] font-semibold tracking-[0.03em] text-[#FFFFFF] transition-colors hover:bg-[#FFFFFF] hover:text-[#111111]"
              >
                {centerSlide.primaryCtaLabel || '▶ Khám phá ngay'}
              </Link>

              <button
                type="button"
                data-testid="showcase-quick-view-btn"
                aria-expanded={filmstripOpen}
                onClick={() => setFilmstripOpen((prev) => !prev)}
                className={`inline-flex h-[40px] cursor-pointer items-center justify-center rounded-full border px-4 text-[12px] font-medium transition-colors ${
                  filmstripOpen
                    ? 'border-[#FFFFFF] bg-[#FFFFFF] text-[#111111]'
                    : 'border-white/35 bg-black/40 text-[#FFFFFF] backdrop-blur-sm hover:border-[#FFFFFF]'
                }`}
              >
                {filmstripOpen ? '✕ Đóng xem nhanh' : 'ⓘ Xem nhanh'}
              </button>
            </div>

            {/* Slide Dots & 5s Auto-Slide Progress Indicator */}
            {slides.length > 1 ? (
              <div className="mt-4 flex items-center gap-2">
                {slides.map((s, idx) => {
                  const active = idx === peekLayout.activeIndex;
                  return (
                    <button
                      key={s.slotId}
                      type="button"
                      aria-label={`Chuyển tới slide ${idx + 1}: ${s.headlineVi}`}
                      aria-current={active ? 'true' : undefined}
                      onClick={() => goToSlide(idx)}
                      className={`h-1.5 cursor-pointer overflow-hidden rounded-full transition-all ${
                        active ? 'w-10 bg-white/35' : 'w-2.5 bg-white/30 hover:bg-white/60'
                      }`}
                    >
                      {active ? (
                        <span
                          className={`block h-full bg-[#FFFFFF] transition-all ${
                            isPaused ? 'w-1/2' : 'w-full'
                          }`}
                        />
                      ) : null}
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>
        </article>

        {/* Right Symmetric Peek Card (Poster-Only, Zero Video Decode) */}
        {peekLayout.rightPeek ? (
          <button
            key={peekLayout.rightPeek.cloneKey}
            type="button"
            data-testid="carousel-right-peek"
            aria-label={`Chuyển tới chiến dịch tiếp theo: ${peekLayout.rightPeek.slide.headlineVi}`}
            onClick={() => goToSlide(peekLayout.rightPeek!.targetIndex)}
            className="group relative hidden aspect-[4/5] w-[13%] shrink-0 scale-95 cursor-pointer overflow-hidden rounded-[20px] border border-[#E5E5E3] bg-[#F6F6F5] opacity-55 transition-all duration-500 hover:opacity-80 sm:block sm:aspect-[16/9]"
          >
            <SafeAtelierImage
              src={peekLayout.rightPeek.slide.posterImageUrl}
              alt={peekLayout.rightPeek.slide.headlineVi}
              width={480}
              height={320}
              loading="lazy"
              className="h-full w-full object-cover object-top"
            />
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 bg-black/25"
            />
          </button>
        ) : null}
      </div>

      {/* Inline Shoppable Filmstrip Drawer (Opens via `ⓘ Xem nhanh` & Pauses 5s Timer) */}
      {filmstripOpen ? (
        <div
          data-testid="showcase-shoppable-filmstrip"
          className="mx-auto mt-3 w-full max-w-[1040px] rounded-[20px] border border-[#E5E5E3] bg-[#FFFFFF] p-4 text-[#202020]"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E5E5E3] pb-3">
            <div>
              <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#666660]">
                THIẾT KẾ TRONG CHIẾN DỊCH (ĐANG TẠM DỪNG TỰ TRƯỢT)
              </p>
              <p className="text-[14px] font-semibold text-[#111111]">
                {centerSlide.headlineVi}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setFilmstripOpen(false)}
              className="cursor-pointer rounded-full border border-[#E5E5E3] px-3 py-1 text-[11px] font-medium text-[#202020] hover:border-[#111111]"
            >
              Đóng ✕
            </button>
          </div>

          {centerSlide.promotedProducts.length > 0 ? (
            <div className="mt-3.5 grid grid-cols-2 gap-3 sm:grid-cols-4">
              {centerSlide.promotedProducts.slice(0, 4).map((prod) => (
                <div
                  key={prod.productId}
                  data-testid={`filmstrip-product-${prod.slug}`}
                  className="flex flex-col justify-between rounded-[14px] border border-[#E5E5E3] bg-[#FCFCFC] p-2.5"
                >
                  <div>
                    <Link
                      href={`/san-pham/${encodeURIComponent(prod.slug)}`}
                      className="relative block aspect-[3/4] w-full overflow-hidden rounded-[10px] bg-[#F5F5F5]"
                    >
                      <SafeAtelierImage
                        src={prod.imageUrl}
                        fallbackKind="product"
                        alt={prod.name}
                        width={240}
                        height={320}
                        className="h-full w-full object-cover"
                      />
                      {prod.discountPct > 0 ? (
                        <span className="absolute top-2 left-2 rounded-full bg-[#111111] px-2 py-0.5 text-[10px] font-semibold text-[#FFFFFF] tabular-nums">
                          -{prod.discountPct}%
                        </span>
                      ) : null}
                    </Link>

                    <Link
                      href={`/san-pham/${encodeURIComponent(prod.slug)}`}
                      title={prod.name}
                      className="mt-2 line-clamp-1 block text-[12.5px] font-medium text-[#111111] hover:underline"
                    >
                      {prod.name}
                    </Link>

                    <div className="mt-0.5 flex items-baseline gap-1.5 whitespace-nowrap tabular-nums">
                      <span className="text-[13px] font-semibold text-[#111111]">
                        {FORMAT_VND(prod.salePriceVnd)}
                      </span>
                      {prod.basePriceVnd > prod.salePriceVnd ? (
                        <span className="text-[11px] text-[#888888] line-through">
                          {FORMAT_VND(prod.basePriceVnd)}
                        </span>
                      ) : null}
                    </div>
                  </div>

                  <div className="mt-2.5 flex items-center gap-1.5">
                    {prod.tryonEnabled ? (
                      <button
                        type="button"
                        onClick={() => handleLaunchTryOn(prod)}
                        className="h-7 flex-1 cursor-pointer rounded-full border border-[#1C2024] bg-[#FFFFFF] px-2 text-[11px] font-medium text-[#1C2024] transition-colors hover:bg-[#1C2024] hover:text-[#FFFFFF]"
                      >
                        ✦ Thử AI
                      </button>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => {
                        if (!prod.defaultSkuId) {
                          router.push(`/san-pham/${encodeURIComponent(prod.slug)}`);
                          return;
                        }
                        requireStorefrontAuthForService(
                          {
                            type: 'ADD_TO_CART',
                            productId: prod.productId,
                            skuId: prod.defaultSkuId,
                            ...(prod.defaultSize
                              ? { sizeCode: prod.defaultSize }
                              : {}),
                            quantity: 1,
                            unitPriceVnd: prod.salePriceVnd,
                            productTitle: prod.name,
                            thumbnailUrl: prod.imageUrl,
                            openCartDrawer: true,
                            returnPath: getCurrentReturnPath(),
                            createdAt: Date.now(),
                          },
                          () => {
                            showAtelierToast(
                              `Đang mở chi tiết size "${prod.name}".`,
                              'success',
                            );
                            router.push(
                              `/san-pham/${encodeURIComponent(prod.slug)}`,
                            );
                          },
                        );
                      }}
                      className="h-7 flex-1 cursor-pointer rounded-full bg-[#1C2024] px-2 text-[11px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#000000]"
                    >
                      Chọn size
                    </button>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p className="mt-3 text-[12.5px] text-[#666660]">
              Nhấn &ldquo;Khám phá ngay&rdquo; để xem toàn bộ sản phẩm thuộc chương trình.
            </p>
          )}
        </div>
      ) : null}
    </div>
  );
}
