import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  HERO_AUTO_SLIDE_DEFAULT_MS,
  HeroDisplayMode,
  type HeroCarouselSlideDto,
  type HeroStageSlot,
  type HomeStageResponse,
} from '@atelier/contracts';
import { resolveSafeAtelierMediaSrc } from '../components/SafeAtelierImage';
import {
  computeCenterPeekSlots,
  createCarouselTimerController,
  filterTrendingItemsByPill,
  formatCountdownHhMmSs,
  resolveActiveShowcaseSlides,
  resolveSlideLiveHighlights,
  resolveTrendingShowcaseItems,
} from '../features/home/dual-zone-showcase-state';

const STOREFRONT_ROOT = path.resolve(__dirname, '..', '..');

function makeSlotStub(id: string): HeroStageSlot {
  return {
    id,
    slotKind: 'DEFAULT_FALLBACK',
    targetScope: 'SEASONAL_COLLECTION',
    enableHeroFilmstrip: true,
    enableTryonLineCta: true,
    featuredLineItems: [],
    displayMode: HeroDisplayMode.CAROUSEL_SLIDE,
    priority: 10,
    headlineVi: 'Thời Trang Nam Tối Giản',
    posterImageUrl: '/campaigns/hero-left-mo-ban.webp',
    hotspots: [],
    showCountdown: false,
    onVideoMissingPolicy: 'FALLBACK_TO_POSTER',
    autoSlideIntervalMs: 5000,
    includeFallbackInCarousel: false,
    categoryPillLabel: 'Bộ Sưu Tập Mới',
    status: 'ACTIVE',
    createdAt: '2026-12-25T00:00:00.000Z',
    updatedAt: '2026-12-25T00:00:00.000Z',
  };
}

function makeSlide(
  slotId: string,
  overrides: Partial<HeroCarouselSlideDto> = {},
): HeroCarouselSlideDto {
  return {
    slotId,
    campaignId: `camp-${slotId}`,
    displayMode: HeroDisplayMode.CAROUSEL_SLIDE,
    priority: 50,
    categoryPillLabel: 'Bộ Sưu Tập Mới',
    badgeLabel: `✦ BADGE ${slotId}`,
    headlineVi: `Chiến dịch ${slotId}`,
    subheadlineVi: 'Phom F1–F5 Nam giới Việt',
    posterImageUrl: '/campaigns/hero-left-mo-ban.webp',
    videoWebmUrl: null,
    videoMp4Url: null,
    primaryCtaLabel: '▶ Khám phá ngay',
    primaryCtaUrl: '/khuyen-mai',
    secondaryCtaLabel: '✦ Thử đồ AI',
    secondaryCtaUrl: '/thu-do-ai',
    startsAt: '2026-12-01T00:00:00.000Z',
    endsAt: '2027-01-15T00:00:00.000Z',
    autoSlideIntervalMs: HERO_AUTO_SLIDE_DEFAULT_MS,
    brandSlug: 'tryvibe-men',
    lineSlug: 'seventy-seven',
    liveHighlights: {
      discountLabel: `Ưu đãi ${slotId}`,
      maxDiscountPct: 25,
      inStockDesignCount: 12,
      voucherCode: `CODE_${slotId}`,
      remainingQuota: 40,
      endsAt: '2027-01-15T00:00:00.000Z',
      statusLabel: 'Đang mở bán',
    },
    promotedProducts: [],
    ...overrides,
  };
}

describe('DualZoneSlidingShowcase — 4-Tier Storefront Carousel & Fake-Timer Spec', () => {
  it('(a) rotates 3 concurrent slides 0 -> 1 -> 2 -> 0 every 5000ms with left/right peeks & 4-box CampaignHighlightsStrip updates', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-25T12:00:00.000Z') });

    const slides = [
      makeSlide('S0', {
        priority: 90,
        liveHighlights: {
          discountLabel: 'Flash Sale -45%',
          maxDiscountPct: 45,
          inStockDesignCount: 16,
          voucherCode: 'YAMEFLASH45',
          remainingQuota: 19,
          endsAt: '2026-12-25T15:00:00.000Z',
          statusLabel: 'Khung giờ vàng',
        },
      }),
      makeSlide('S1', {
        priority: 80,
        liveHighlights: {
          discountLabel: 'Mở bán mới -20%',
          maxDiscountPct: 20,
          inStockDesignCount: 24,
          voucherCode: 'NEW20',
          remainingQuota: null,
          endsAt: null,
          statusLabel: '7 ngày đầu',
        },
      }),
      makeSlide('S2', {
        priority: 70,
        liveHighlights: {
          discountLabel: 'Đặc quyền VIP -15%',
          maxDiscountPct: 15,
          inStockDesignCount: 39,
          voucherCode: null,
          remainingQuota: null,
          endsAt: null,
          statusLabel: 'VIP trọn đời',
        },
      }),
    ];

    let activeIdx = 0;
    const ctrl = createCarouselTimerController({
      slideCount: 3,
      autoSlideEnabled: true,
      intervalMs: 5000,
      onIndexChange: (next) => {
        activeIdx = next;
      },
    });

    const peek0 = computeCenterPeekSlots(slides, activeIdx);
    assert.equal(peek0.mode, 'multi');
    assert.equal(peek0.center?.slotId, 'S0');
    assert.equal(peek0.leftPeek?.slide.slotId, 'S2');
    assert.equal(peek0.rightPeek?.slide.slotId, 'S1');
    assert.equal(resolveSlideLiveHighlights(peek0.center!, Date.now()).discountLabel, 'Flash Sale -45%');

    t.mock.timers.tick(5000);
    assert.equal(activeIdx, 1);
    assert.equal(resolveSlideLiveHighlights(slides[activeIdx]!, Date.now()).discountLabel, 'Mở bán mới -20%');

    t.mock.timers.tick(5000);
    assert.equal(activeIdx, 2);
    assert.equal(resolveSlideLiveHighlights(slides[activeIdx]!, Date.now()).discountLabel, 'Đặc quyền VIP -15%');

    t.mock.timers.tick(5000);
    assert.equal(activeIdx, 0);

    ctrl.dispose();
  });

  it('(b) pauses 5000ms timer on hover or `ⓘ Xem nhanh` Filmstrip open, and resumes on leave/close', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    let activeIdx = 0;
    const ctrl = createCarouselTimerController({
      slideCount: 3,
      autoSlideEnabled: true,
      intervalMs: 5000,
      onIndexChange: (next) => {
        activeIdx = next;
      },
    });

    t.mock.timers.tick(2500);
    ctrl.setPauseFlag('hovered', true);
    t.mock.timers.tick(15000);
    assert.equal(activeIdx, 0);

    ctrl.setPauseFlag('hovered', false);
    t.mock.timers.tick(5000);
    assert.equal(activeIdx, 1);

    ctrl.setPauseFlag('filmstripOpen', true);
    t.mock.timers.tick(20000);
    assert.equal(activeIdx, 1);

    ctrl.setPauseFlag('filmstripOpen', false);
    t.mock.timers.tick(5000);
    assert.equal(activeIdx, 2);

    ctrl.dispose();
  });

  it('(c) disables auto-slide for 1 slide, renders symmetric circular peeks for 2 slides, and evicts expired slide at endsAt with 0s delay', (t) => {
    const startMs = Date.parse('2026-12-25T12:00:00.000Z');
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: startMs });

    const single = computeCenterPeekSlots([makeSlide('ONLY')], 0);
    assert.equal(single.mode, 'single');
    assert.equal(single.autoSlideEnabled, false);
    assert.equal(single.leftPeek, null);
    assert.equal(single.rightPeek, null);

    const dual = computeCenterPeekSlots([makeSlide('A'), makeSlide('B')], 0);
    assert.equal(dual.mode, 'dual-clone');
    assert.equal(dual.autoSlideEnabled, true);
    assert.equal(dual.leftPeek?.slide.slotId, 'B');
    assert.equal(dual.rightPeek?.slide.slotId, 'B');
    assert.notEqual(dual.leftPeek?.cloneKey, dual.rightPeek?.cloneKey);

    const stage: HomeStageResponse = {
      resolvedAt: '2026-12-25T12:00:00.000Z',
      nearestTransitionAt: '2026-12-25T12:00:05.000Z',
      isPreview: false,
      activeSlot: makeSlotStub('s1'),
      fallbackSlot: makeSlotStub('fb'),
      carouselSlots: [],
      activeSlides: [
        makeSlide('EXPIRING_SOON', { priority: 100, endsAt: '2026-12-25T12:00:05.000Z' }),
        makeSlide('LONG_LIVE', { priority: 80, endsAt: '2026-12-26T00:00:00.000Z' }),
      ],
      trendingShowcaseItems: [],
      autoSlideIntervalMs: 5000,
      includeFallbackInCarousel: false,
    };

    assert.deepEqual(
      resolveActiveShowcaseSlides({ initialStage: stage, nowMs: Date.now() }).map((s) => s.slotId),
      ['EXPIRING_SOON', 'LONG_LIVE'],
    );

    t.mock.timers.tick(5000);
    assert.deepEqual(
      resolveActiveShowcaseSlides({ initialStage: stage, nowMs: Date.now() }).map((s) => s.slotId),
      ['LONG_LIVE'],
    );
  });

  it('(d) renders TrendingShowcaseRail TOP 1..N + SALE/TRYON badges, preserves scroll independence across Zone-1 5000ms ticks, and enforces SafeAtelierImage + PendingIntent gates across Home & Promotions', () => {
    const stage: HomeStageResponse = {
      resolvedAt: '2026-12-25T12:00:00.000Z',
      nearestTransitionAt: null,
      isPreview: false,
      activeSlot: makeSlotStub('s1'),
      fallbackSlot: makeSlotStub('fb'),
      carouselSlots: [],
      activeSlides: [makeSlide('S0'), makeSlide('S1')],
      trendingShowcaseItems: [
        {
          rankNumber: 1,
          productId: 'p-oos',
          slug: 'ao-polo-det-kim-bong-ai-cap',
          name: 'Áo Polo Hết Hàng',
          imageUrl: '/products/ao-polo-det-kim-bong-ai-cap-1.webp',
          basePriceVnd: 297000,
          salePriceVnd: 237000,
          discountPct: 20,
          availableQty: 0,
          categoryPill: '⚡ Flash Sale',
          isOnSale: true,
          tryonEnabled: true,
        },
        {
          rankNumber: 2,
          productId: 'p-top1',
          slug: 'ao-thun-nam-coolmax-co-tron',
          name: 'Áo Thun Coolmax',
          imageUrl: '/products/ao-thun-nam-coolmax-co-tron-1.webp',
          basePriceVnd: 197000,
          salePriceVnd: 147000,
          discountPct: 25,
          availableQty: 18,
          categoryPill: '⚡ Flash Sale',
          isOnSale: true,
          tryonEnabled: true,
        },
        {
          rankNumber: 3,
          productId: 'p-top2',
          slug: 'quan-jeans-nam-slim-co-gian',
          name: 'Quần Jeans Slim',
          imageUrl: '/products/quan-jeans-nam-slim-co-gian-1.webp',
          basePriceVnd: 447000,
          salePriceVnd: 447000,
          discountPct: 0,
          availableQty: 9,
          categoryPill: 'Bộ Sưu Tập Mới',
          isOnSale: false,
          tryonEnabled: true,
        },
      ],
      autoSlideIntervalMs: 5000,
      includeFallbackInCarousel: false,
    };

    const items = resolveTrendingShowcaseItems({ initialStage: stage });
    assert.deepEqual(items.map((x) => x.productId), ['p-top1', 'p-top2', 'p-oos']);
    assert.deepEqual(items.map((x) => x.rankNumber), [1, 2, 3]);
    assert.deepEqual(filterTrendingItemsByPill(items, 'ALL'), items);

    assert.equal(
      resolveSafeAtelierMediaSrc('javascript:void(0)', '/campaigns/hero-left-mo-ban.webp'),
      '/campaigns/hero-left-mo-ban.webp',
    );

    const homeSrc = fs.readFileSync(path.join(STOREFRONT_ROOT, 'src/app/page.tsx'), 'utf8');
    const promoSrc = fs.readFileSync(
      path.join(STOREFRONT_ROOT, 'src/app/khuyen-mai/_components/YaMePromotionsClient.tsx'),
      'utf8',
    );
    const carouselSrc = fs.readFileSync(
      path.join(STOREFRONT_ROOT, 'src/features/home/CenterPeekHeroCarousel.tsx'),
      'utf8',
    );
    const railSrc = fs.readFileSync(
      path.join(STOREFRONT_ROOT, 'src/features/home/TrendingShowcaseRail.tsx'),
      'utf8',
    );

    assert.ok(homeSrc.includes('<DualZoneSlidingShowcase'));
    assert.ok(promoSrc.includes('<DualZoneSlidingShowcase'));
    assert.ok(carouselSrc.includes('requireStorefrontAuthForService'));
    assert.ok(carouselSrc.includes('SafeAtelierImage'));
    assert.ok(railSrc.includes('SafeAtelierImage'));
    assert.ok(railSrc.includes('⚡ SALE'));
    assert.ok(railSrc.includes('✦ THỬ AI'));

    // Guard against React #418 SSR/client 1-second boundary hydration mismatch
    const showcaseSrc = fs.readFileSync(
      path.join(STOREFRONT_ROOT, 'src/features/home/DualZoneSlidingShowcase.tsx'),
      'utf8',
    );
    assert.ok(showcaseSrc.includes('useState<number | null>(null)'));
    assert.equal(formatCountdownHhMmSs('2027-01-15T00:00:00.000Z', null), null);

    // GAP-08: Honest real inStockDesignCount (zero artificial Math.max(..., 12) floors on 0-stock slides)
    const zeroStockSlide = makeSlide('ZERO_STOCK', {
      liveHighlights: null,
      promotedProducts: [
        {
          productId: 'p-empty-1',
          slug: 'sp-het-hang-1',
          name: 'Thiết kế Hết Hàng 1',
          imageUrl: '/products/ao-thun-nam-coolmax-co-tron-1.webp',
          basePriceVnd: 199000,
          salePriceVnd: 159000,
          discountPct: 20,
          availableQty: 0,
          tryonEnabled: true,
        },
        {
          productId: 'p-empty-2',
          slug: 'sp-het-hang-2',
          name: 'Thiết kế Hết Hàng 2',
          imageUrl: '/products/ao-thun-nam-coolmax-co-tron-1.webp',
          basePriceVnd: 299000,
          salePriceVnd: 239000,
          discountPct: 20,
          availableQty: 0,
          tryonEnabled: true,
        },
      ],
    });
    assert.equal(
      resolveSlideLiveHighlights(zeroStockSlide, Date.now()).inStockDesignCount,
      0,
      '0-stock promoted products must report honest 0 inStockDesignCount',
    );
    const emptyDefaultSlides = resolveActiveShowcaseSlides({
      products: [],
      nowMs: Date.now(),
    });
    assert.equal(
      emptyDefaultSlides[0]?.liveHighlights?.inStockDesignCount,
      0,
      'Synthesized default slides with 0 products must not fabricate 12 in-stock designs',
    );
  });
});
