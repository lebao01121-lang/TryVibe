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
      code: 'TVA-SILK-LINEN',
      slug: DEFAULT_SILK_LINEN_LINE_SLUG,
      nameVi: 'Dòng Lụa Tơ Tằm & Linen Hữu Cơ',
      lookbookMoodPreset: 'ATELIER_GOLD',
      enable3dRack: true,
      status: BrandProductLineStatus.ACTIVE,
      sortOrder: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      licenseId: null,
    },
    canonicalUrl: '/thuong-hieu/tryvibe-atelier/lua-to-tam-linen-huu-co',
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
      slugifyVi('Dòng Lụa Tơ Tằm & Linen Hữu Cơ'),
      'dong-lua-to-tam-linen-huu-co',
    );
    assert.equal(
      buildCanonicalProductLineUrl(
        ' /TryVibe-Atelier/ ',
        'Lụa Tơ Tằm & Linen Hữu Cơ',
      ),
      '/thuong-hieu/tryvibe-atelier/lua-to-tam-linen-huu-co',
    );
    assert.equal(buildCanonicalProductLineUrl('', 'abc'), '/bo-suu-tap');
    assert.equal(
      buildCanonicalCollectionUrl('xuong-may-mua-he'),
      '/bo-suu-tap/xuong-may-mua-he',
    );
    assert.equal(
      buildCanonicalCampaignUrl('flash-sale-he'),
      '/khuyen-mai/flash-sale-he',
    );
    assert.equal(
      buildSuggestedLineCtaLabel('Dòng Lụa Tơ Tằm'),
      'Khám phá Dòng Lụa Tơ Tằm',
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
        highlightNoteVi: '  Đầm lụa xuất hiện mở màn  ',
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
        highlightNoteVi: 'Đầm lụa xuất hiện mở màn',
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
});
