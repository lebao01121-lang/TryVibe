import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BrandProductLineStatus,
  BrandType,
  CopyrightReadinessStatus,
  DEFAULT_ATELIER_BRAND_ID,
  DEFAULT_ATELIER_BRAND_SLUG,
  DEFAULT_SILK_LINEN_LINE_ID,
  DEFAULT_SILK_LINEN_LINE_SLUG,
  HeroSlotStatus,
  HeroTargetScope,
  type ProductLineMerchandisingReadinessDto,
} from '@atelier/contracts';
import {
  buildCanonicalCampaignUrl,
  buildCanonicalCollectionUrl,
  buildCanonicalProductLineUrl,
  buildSuggestedLineCtaLabel,
  evaluateHeroPublishGuard,
  formatHeroMetricsSummary,
  serializeFeaturedLineItems,
  slugifyVi,
  validateFeaturedLineItemCues,
} from './hero-merchandising-utils';

function makeReadiness(
  overrides: Partial<ProductLineMerchandisingReadinessDto> = {},
): ProductLineMerchandisingReadinessDto {
  return {
    brand: {
      id: DEFAULT_ATELIER_BRAND_ID,
      slug: DEFAULT_ATELIER_BRAND_SLUG,
      name: 'TryVibe Atelier',
      originCountry: 'Việt Nam',
      brandType: BrandType.IN_HOUSE_ATELIER,
      isActive: true,
      sortOrder: 0,
    },
    line: {
      id: DEFAULT_SILK_LINEN_LINE_ID,
      brandId: DEFAULT_ATELIER_BRAND_ID,
      code: 'YM-SEVENTY-SEVEN',
      slug: DEFAULT_SILK_LINEN_LINE_SLUG,
      nameVi: 'Dòng Seventy Seven Thiết Yếu Nam',
      lookbookMoodPreset: 'ATELIER_GOLD',
      enable3dRack: true,
      status: BrandProductLineStatus.ACTIVE,
      sortOrder: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      licenseId: null,
    },
    canonicalUrl: '/thuong-hieu/tryvibe/seventy-seven',
    publishedCount: 6,
    inStockCount: 5,
    tryonEnabledCount: 6,
    copyrightStatus: CopyrightReadinessStatus.IN_HOUSE_EXEMPT,
    licenseId: null,
    ngayHetHan: null,
    daysUntilExpiry: null,
    canPublishOnHero: true,
    warnings: [],
    products: [],
    ...overrides,
  };
}

describe('hero-merchandising-utils', () => {
  it('chuẩn hóa slug tiếng Việt và URL chuẩn /thuong-hieu/[brandSlug]/[lineSlug]', () => {
    assert.equal(
      slugifyVi('Dòng Seventy Seven & Áo Thun Nam'),
      'dong-seventy-seven-ao-thun-nam',
    );
    assert.equal(
      buildCanonicalProductLineUrl(
        ' /TryVibe/ ',
        'Dòng Seventy Seven Nam',
      ),
      '/thuong-hieu/tryvibe/dong-seventy-seven-nam',
    );
    assert.equal(buildCanonicalProductLineUrl('', 'abc'), '/bo-suu-tap');
    assert.equal(
      buildCanonicalCollectionUrl('ao-thun-nam-f3'),
      '/bo-suu-tap/ao-thun-nam-f3',
    );
    assert.equal(
      buildCanonicalCampaignUrl('flash-sale-he'),
      '/khuyen-mai/flash-sale-he',
    );
    assert.equal(
      buildSuggestedLineCtaLabel('Dòng Seventy Seven'),
      'Khám phá Dòng Seventy Seven',
    );
    assert.equal(
      buildSuggestedLineCtaLabel('Khám phá Bộ Sưu Tập Đêm'),
      'Khám phá Bộ Sưu Tập Đêm',
    );
  });

  it('cảnh báo hổ phách khi inStockCount === 0 nhưng không khóa lưu nếu bản quyền hợp lệ', () => {
    const guard = evaluateHeroPublishGuard({
      targetScope: HeroTargetScope.BRAND_PRODUCT_LINE,
      status: HeroSlotStatus.ACTIVE,
      readiness: makeReadiness({
        inStockCount: 0,
        copyrightStatus: CopyrightReadinessStatus.VALID,
      }),
    });

    assert.equal(guard.isPublishBlocked, false);
    assert.equal(guard.isCopyrightExpired, false);
    assert.ok(guard.stockWarningVi?.includes('tạm hết tồn kho khả dụng'));
  });

  it('khóa cứng lưu khi copyrightStatus === EXPIRED và trạng thái là ACTIVE hoặc SCHEDULED', () => {
    const expiredReadiness = makeReadiness({
      copyrightStatus: CopyrightReadinessStatus.EXPIRED,
      ngayHetHan: '2025-12-31T00:00:00.000Z',
      canPublishOnHero: false,
    });

    const activeGuard = evaluateHeroPublishGuard({
      targetScope: HeroTargetScope.BRAND_PRODUCT_LINE,
      status: HeroSlotStatus.ACTIVE,
      readiness: expiredReadiness,
    });
    assert.equal(activeGuard.isCopyrightExpired, true);
    assert.equal(activeGuard.isPublishBlocked, true);
    assert.ok(activeGuard.blockReasonVi?.includes('quá hạn'));

    const scheduledGuard = evaluateHeroPublishGuard({
      targetScope: HeroTargetScope.BRAND_PRODUCT_LINE,
      status: HeroSlotStatus.SCHEDULED,
      readiness: expiredReadiness,
    });
    assert.equal(scheduledGuard.isPublishBlocked, true);

    // Cho phép lưu dạng bản nháp hoặc tạm dừng dù bản quyền quá hạn
    const draftGuard = evaluateHeroPublishGuard({
      targetScope: HeroTargetScope.BRAND_PRODUCT_LINE,
      status: HeroSlotStatus.DRAFT,
      readiness: expiredReadiness,
    });
    assert.equal(draftGuard.isCopyrightExpired, true);
    assert.equal(draftGuard.isPublishBlocked, false);
  });

  it('validate cueEndSec >= cueStartSec và chuẩn hóa payload featuredLineItems', () => {
    const invalid = validateFeaturedLineItemCues([
      {
        productId: 'prod-1',
        sortOrder: 0,
        cueStartSec: '12',
        cueEndSec: '8',
        highlightNoteVi: 'Áo blazer',
      },
      {
        productId: 'prod-2',
        sortOrder: 1,
        cueStartSec: '-1',
        cueEndSec: '5',
        highlightNoteVi: '',
      },
    ]);

    assert.equal(invalid.hasError, true);
    assert.ok(invalid.errorsByProductId['prod-1']);
    assert.ok(invalid.errorsByProductId['prod-2']);

    const validDrafts = [
      {
        productId: 'prod-1',
        sortOrder: 0,
        cueStartSec: '0',
        cueEndSec: '8',
        highlightNoteVi: '  Áo Polo Nam xuất hiện mở màn  ',
      },
      {
        productId: 'prod-2',
        sortOrder: 1,
        cueStartSec: '8',
        cueEndSec: '8',
        highlightNoteVi: '',
      },
    ];
    const valid = validateFeaturedLineItemCues(validDrafts);
    assert.equal(valid.hasError, false);
    assert.deepEqual(valid.errorsByProductId, {});

    const serialized = serializeFeaturedLineItems(validDrafts);
    assert.deepEqual(serialized, [
      {
        productId: 'prod-1',
        sortOrder: 0,
        cueStartSec: 0,
        cueEndSec: 8,
        highlightNoteVi: 'Áo Polo Nam xuất hiện mở màn',
      },
      {
        productId: 'prod-2',
        sortOrder: 1,
        cueStartSec: 8,
        cueEndSec: 8,
        highlightNoteVi: null,
      },
    ]);
  });

  it('tính toán và định dạng chính xác chỉ số chuyển đổi Hero Metrics', () => {
    const metrics = formatHeroMetricsSummary({
      impressions: 200,
      filmstripOpens: 45,
      lineCtaClicks: 20,
      tryonLaunches: 10,
      ctrPct: 15,
    });
    assert.equal(metrics.impressions, 200);
    assert.equal(metrics.filmstripOpens, 45);
    assert.equal(metrics.lineCtaClicks, 20);
    assert.equal(metrics.tryonLaunches, 10);
    assert.equal(metrics.ctrLabel, '15.0%');

    const empty = formatHeroMetricsSummary(null);
    assert.equal(empty.ctrLabel, '0.0%');
  });

  it('xếp thứ tự Băng chuyền CAROUSEL_SLIDE (5s mặc định) theo priority DESC, endsAt ASC và cảnh báo Độc chiếm EXCLUSIVE_TAKEOVER', async () => {
    const {
      HeroDisplayMode,
      HeroSlotKind,
      HeroSlotStatus,
      HeroTargetScope,
    } = await import('@atelier/contracts');
    const {
      HERO_DISPLAY_MODE_LABELS,
      clampAutoSlideIntervalMs,
      resolveAdminCarouselRotationPreview,
    } = await import('./hero-merchandising-utils');

    assert.equal(
      HERO_DISPLAY_MODE_LABELS[HeroDisplayMode.CAROUSEL_SLIDE],
      'Băng chuyền trượt đa chiến dịch (Tự trượt 5s)',
    );
    assert.equal(
      HERO_DISPLAY_MODE_LABELS[HeroDisplayMode.EXCLUSIVE_TAKEOVER],
      'Độc chiếm sân khấu đơn',
    );
    assert.equal(clampAutoSlideIntervalMs(undefined), 5000);
    assert.equal(clampAutoSlideIntervalMs(500), 2000);
    assert.equal(clampAutoSlideIntervalMs(99000), 30000);

    const nowMs = Date.parse('2026-12-25T12:00:00.000Z');
    const makeSlot = (
      overrides: Partial<import('@atelier/contracts').HeroStageSlotDto> & {
        id: string;
        headlineVi: string;
      },
    ): import('@atelier/contracts').HeroStageSlotDto =>
      ({
        slotKind: HeroSlotKind.CAMPAIGN_TAKEOVER,
        campaignId: `camp-${overrides.id}`,
        targetScope: HeroTargetScope.BRAND_PRODUCT_LINE,
        enableHeroFilmstrip: true,
        enableTryonLineCta: true,
        featuredLineItems: [],
        displayMode: HeroDisplayMode.CAROUSEL_SLIDE,
        autoSlideIntervalMs: 5000,
        includeFallbackInCarousel: false,
        categoryPillLabel: null,
        priority: 100,
        posterImageUrl: '/campaigns/hero-left-mo-ban.webp',
        onVideoMissingPolicy: 'FALLBACK_TO_POSTER',
        showCountdown: true,
        startsAt: '2026-12-24T00:00:00.000Z',
        endsAt: '2026-12-30T00:00:00.000Z',
        status: HeroSlotStatus.ACTIVE,
        createdAt: '2026-12-24T00:00:00.000Z',
        updatedAt: '2026-12-24T00:00:00.000Z',
        ...overrides,
      }) as import('@atelier/contracts').HeroStageSlotDto;

    const slots = [
      makeSlot({
        id: 'slot-vip',
        headlineVi: 'Ưu Đãi VIP Trọn Đời 15%',
        priority: 80,
        categoryPillLabel: 'Ưu Đãi VIP',
        posterImageUrl: '/campaigns/hero-right-phoi-do-vip.webp',
        endsAt: '2026-12-31T00:00:00.000Z',
      }),
      makeSlot({
        id: 'slot-flash',
        headlineVi: 'Flash Sale Giờ Vàng -40%',
        priority: 200,
        categoryPillLabel: '⚡ Flash Sale',
        posterImageUrl: '/campaigns/promo-flash-sale.webp',
        endsAt: '2026-12-26T00:00:00.000Z',
      }),
      makeSlot({
        id: 'slot-drop-late',
        headlineVi: 'Dòng Seventy Seven Cool Touch',
        priority: 120,
        categoryPillLabel: 'Dòng Sản Phẩm Thương Hiệu',
        posterImageUrl: '/campaigns/line-seventy-seven.webp',
        endsAt: '2026-12-29T00:00:00.000Z',
      }),
      makeSlot({
        id: 'slot-drop-early',
        headlineVi: 'Bộ Sưu Tập Mới Mở Bán -20%',
        priority: 120,
        categoryPillLabel: 'Bộ Sưu Tập Mới',
        posterImageUrl: '/campaigns/hero-left-mo-ban.webp',
        endsAt: '2026-12-27T00:00:00.000Z',
      }),
      makeSlot({
        id: 'slot-expired',
        headlineVi: 'Chiến dịch Đã Hết Hạn',
        priority: 999,
        endsAt: '2026-12-25T11:59:59.000Z',
      }),
      makeSlot({
        id: 'slot-fallback',
        slotKind: HeroSlotKind.DEFAULT_FALLBACK,
        campaignId: null,
        headlineVi: 'Sân khấu Mặc Định TryVibe Men',
        priority: 0,
        startsAt: null,
        endsAt: null,
      }),
    ];

    const rotation = resolveAdminCarouselRotationPreview({
      stageSlots: slots,
      nowMs,
    });
    assert.equal(rotation.effectiveMode, HeroDisplayMode.CAROUSEL_SLIDE);
    assert.equal(rotation.effectiveIntervalMs, 5000);
    assert.equal(rotation.isAutoSliding, true);
    assert.equal(
      rotation.sequenceSummaryText,
      'Slide #1 → Slide #2 → Slide #3 → Slide #4',
    );
    assert.deepEqual(
      rotation.slides.map((s) => s.slotId),
      ['slot-flash', 'slot-drop-early', 'slot-drop-late', 'slot-vip'],
    );
    assert.equal(rotation.takeoverWarningVi, null);

    // Enabling includeFallbackInCarousel appends the fallback slide at the end
    const withFallback = resolveAdminCarouselRotationPreview({
      stageSlots: slots.map((s) =>
        s.id === 'slot-flash' ? { ...s, includeFallbackInCarousel: true } : s,
      ),
      nowMs,
    });
    assert.equal(
      withFallback.sequenceSummaryText,
      'Slide #1 → Slide #2 → Slide #3 → Slide #4 → Slide #5',
    );
    assert.equal(withFallback.slides[4]?.slotId, 'slot-fallback');

    // Highest-priority EXCLUSIVE_TAKEOVER overrides concurrent slides and emits warning
    const takeover = resolveAdminCarouselRotationPreview({
      stageSlots: slots.map((s) =>
        s.id === 'slot-flash'
          ? { ...s, displayMode: HeroDisplayMode.EXCLUSIVE_TAKEOVER }
          : s,
      ),
      nowMs,
    });
    assert.equal(takeover.effectiveMode, HeroDisplayMode.EXCLUSIVE_TAKEOVER);
    assert.equal(takeover.isAutoSliding, false);
    assert.equal(takeover.sequenceSummaryText, 'Slide #1');
    assert.equal(takeover.slides.length, 1);
    assert.equal(takeover.overriddenCount, 3);
    assert.ok(takeover.takeoverWarningVi?.includes('3 chiến dịch'));
  });
});
