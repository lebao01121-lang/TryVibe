import { describe, expect, it } from 'vitest';
import {
  BrandCopyrightDtoSchema,
  BrandCopyrightStatus,
  BrandCopyrightStatusSchema,
  BrandDtoSchema,
  BrandProductLineDtoSchema,
  BrandProductLineStatus,
  BrandProductLineStatusSchema,
  BrandType,
  BrandTypeSchema,
  CatalogFacetDistributionSchema,
  CopyrightReadinessStatus,
  CopyrightReadinessStatusSchema,
  CreateBrandCopyrightInputSchema,
  CreateBrandInputSchema,
  CreateBrandProductLineInputSchema,
  DEFAULT_ATELIER_BRAND_ID,
  DEFAULT_ATELIER_BRAND_SLUG,
  DEFAULT_EVENING_SATIN_LINE_ID,
  DEFAULT_EVENING_SATIN_LINE_SLUG,
  DEFAULT_SILK_LINEN_LINE_ID,
  DEFAULT_SILK_LINEN_LINE_SLUG,
  DEFAULT_TAILORED_OFFICE_LINE_ID,
  DEFAULT_TAILORED_OFFICE_LINE_SLUG,
  FitType,
  Gender,
  HeroDisplayMode,
  HeroFeaturedLineItemSchema,
  HeroSlotKind,
  HeroSlotStatus,
  HeroStageMetricsSummarySchema,
  HeroStageSlotSchema,
  HeroStageTrackEventSchema,
  HeroStageTrackEventType,
  HeroStageTrackEventTypeSchema,
  HeroTargetScope,
  HeroTargetScopeSchema,
  HomeStageResponseSchema,
  OnVideoMissingPolicy,
  PendingOpenTryOnIntentSchema,
  PendingServiceIntentSchema,
  ProductLineMerchandisingProductItemSchema,
  ProductLineMerchandisingReadinessDtoSchema,
  ProductSpuDtoSchema,
  ProductStatus,
  PromotedBrandLineDtoSchema,
  PromotedBrandLineItemSchema,
  SizeCode,
  StockStatusSummary,
  StorefrontBrandLineDetailDtoSchema,
  StorefrontBrandOverviewDtoSchema,
  StretchLevel,
  TryOnGarmentCategory,
  TryOnLineContextSchema,
  UpdateBrandCopyrightInputSchema,
  UpdateBrandInputSchema,
  UpdateBrandProductLineInputSchema,
  UpsertHeroStageSlotInputSchema,
} from './index';

const NOW_ISO = '2026-12-05T09:00:00.000Z';

function buildSampleSpu(overrides: Record<string, unknown> = {}) {
  return {
    id: 'prod-silk-01',
    categoryId: 'cat-ao-so-mi',
    categorySlug: 'ao-so-mi',
    categoryName: 'Áo Sơ Mi',
    slug: 'ao-so-mi-lua-to-tam-kem-nga',
    name: 'Áo Sơ Mi Lụa Tơ Tằm Kem Ngà',
    subtitle: 'Lụa Bảo Lộc 19mm dệt thủ công',
    brandName: 'TryVibe Atelier',
    description: 'Thiết kế tối giản từ lụa tơ tằm tự nhiên.',
    fabricComposition: '100% Lụa Tơ Tằm Mulberry',
    fitType: FitType.REGULAR,
    stretchLevel: StretchLevel.NONE,
    fabricWeight: '19 momme',
    gender: Gender.WOMEN,
    isTryonEnabled: true,
    tryonGarmentCategory: TryOnGarmentCategory.UPPER,
    tryonFlatAssetUrl: 'https://cdn.atelier.local/tryon/silk-01-flat.png',
    fitCalibrationNote: 'Phom chuẩn, nên chọn đúng size.',
    minPriceVnd: 2_450_000,
    stockStatusSummary: StockStatusSummary.IN_STOCK,
    status: ProductStatus.PUBLISHED,
    sizeChartId: 'sc-top-women',
    occasionSlugs: ['cong-so', 'dao-pho'],
    seasonSlugs: ['xuan-he'],
    variants: [
      {
        id: 'var-silk-kem',
        productId: 'prod-silk-01',
        colorName: 'Kem Ngà',
        colorHex: '#F3E9D7',
        lookbookMainUrl: 'https://cdn.atelier.local/lookbook/silk-01.webp',
        rackFrontAssetId: 'asset-rack-front-1',
        rackBackAssetId: 'asset-rack-back-1',
        studioLayerAssetId: 'asset-studio-1',
        tryonFlatPreviewUrl: 'https://cdn.atelier.local/tryon/silk-01-flat.png',
        layerSpecJsonb: null,
        skus: [
          {
            id: 'sku-silk-kem-m',
            variantId: 'var-silk-kem',
            skuCode: 'TV-SLK-KEM-M',
            sizeCode: SizeCode.M,
            basePriceVnd: 2_650_000,
            salePriceVnd: 2_450_000,
            weightGrams: 220,
            inStock: true,
            isReturnable: true,
          },
        ],
      },
    ],
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    ...overrides,
  };
}

function buildSampleBrand(overrides: Record<string, unknown> = {}) {
  return {
    id: DEFAULT_ATELIER_BRAND_ID,
    slug: DEFAULT_ATELIER_BRAND_SLUG,
    name: 'TryVibe Atelier',
    logoUrl: 'https://cdn.atelier.local/brands/tryvibe-atelier-logo.svg',
    coverImageUrl: 'https://cdn.atelier.local/brands/tryvibe-atelier-cover.webp',
    originCountry: 'Việt Nam',
    brandType: BrandType.IN_HOUSE_ATELIER,
    storyVi: 'Xưởng may di sản tôn vinh chất liệu tơ tằm và linen hữu cơ Việt Nam.',
    isActive: true,
    sortOrder: 1,
    productLineCount: 3,
    publishedProductCount: 18,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    ...overrides,
  };
}

function buildSampleLine(overrides: Record<string, unknown> = {}) {
  return {
    id: DEFAULT_SILK_LINEN_LINE_ID,
    brandId: DEFAULT_ATELIER_BRAND_ID,
    brandSlug: DEFAULT_ATELIER_BRAND_SLUG,
    brandName: 'TryVibe Atelier',
    brandLogoUrl: 'https://cdn.atelier.local/brands/tryvibe-atelier-logo.svg',
    brandType: BrandType.IN_HOUSE_ATELIER,
    licenseId: null,
    ngayHetHan: null,
    licenseExpiresAt: null,
    copyrightStatus: CopyrightReadinessStatus.IN_HOUSE_EXEMPT,
    code: 'LINE-SILK-LINEN',
    slug: DEFAULT_SILK_LINEN_LINE_SLUG,
    nameVi: 'Lụa Tơ Tằm & Linen Hữu Cơ',
    taglineVi: 'Chạm nhẹ làn da, thanh thoát từng chuyển động',
    storyVi: 'Kết hợp sợi lụa Bảo Lộc và linen hữu cơ thoáng khí cho khí hậu nhiệt đới.',
    signatureMaterial: 'Lụa tơ tằm 19mm & Linen hữu cơ Bỉ',
    heroBannerUrl: 'https://cdn.atelier.local/lines/silk-linen-banner.webp',
    heroVideoUrl: 'https://cdn.atelier.local/lines/silk-linen-hero.mp4',
    lookbookMoodPreset: 'ATELIER_GOLD',
    enable3dRack: true,
    status: BrandProductLineStatus.ACTIVE,
    sortOrder: 1,
    canonicalUrl: `/thuong-hieu/${DEFAULT_ATELIER_BRAND_SLUG}/${DEFAULT_SILK_LINEN_LINE_SLUG}`,
    publishedProductCount: 6,
    inStockProductCount: 6,
    tryonProductCount: 5,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    ...overrides,
  };
}

describe('@atelier/contracts — Brand & Product Line Hero Merchandising Contracts', () => {
  it('exports deterministic seed UUID and slug constants shared between catalog-lookbook and payment-promo', () => {
    expect(DEFAULT_ATELIER_BRAND_ID).toBe('81000000-0000-4000-8000-000000000001');
    expect(DEFAULT_ATELIER_BRAND_SLUG).toBe('tryvibe-atelier');
    expect(DEFAULT_SILK_LINEN_LINE_ID).toBe('82000000-0000-4000-8000-000000000001');
    expect(DEFAULT_SILK_LINEN_LINE_SLUG).toBe('lua-to-tam-linen-huu-co');
    expect(DEFAULT_EVENING_SATIN_LINE_ID).toBe('82000000-0000-4000-8000-000000000002');
    expect(DEFAULT_EVENING_SATIN_LINE_SLUG).toBe('da-tiec-lua-satin-tweed');
    expect(DEFAULT_TAILORED_OFFICE_LINE_ID).toBe('82000000-0000-4000-8000-000000000003');
    expect(DEFAULT_TAILORED_OFFICE_LINE_SLUG).toBe('cong-so-di-san-may-san');
  });

  it('validates all Brand, Line, Copyright, HeroTargetScope and HeroStageTrackEventType enums', () => {
    for (const v of Object.values(BrandType)) {
      expect(BrandTypeSchema.parse(v)).toBe(v);
    }
    for (const v of Object.values(BrandProductLineStatus)) {
      expect(BrandProductLineStatusSchema.parse(v)).toBe(v);
    }
    for (const v of Object.values(CopyrightReadinessStatus)) {
      expect(CopyrightReadinessStatusSchema.parse(v)).toBe(v);
    }
    for (const v of Object.values(BrandCopyrightStatus)) {
      expect(BrandCopyrightStatusSchema.parse(v)).toBe(v);
    }
    for (const v of Object.values(HeroTargetScope)) {
      expect(HeroTargetScopeSchema.parse(v)).toBe(v);
    }
    for (const v of Object.values(HeroStageTrackEventType)) {
      expect(HeroStageTrackEventTypeSchema.parse(v)).toBe(v);
    }

    expect(BrandTypeSchema.safeParse('UNKNOWN').success).toBe(false);
    expect(CopyrightReadinessStatusSchema.safeParse('INVALID').success).toBe(false);
    expect(HeroTargetScopeSchema.safeParse('LEGACY_UNKNOWN').success).toBe(false);
    expect(HeroStageTrackEventTypeSchema.safeParse('CLICK').success).toBe(false);
  });

  it('validates Brand, BrandCopyright and BrandProductLine CRUD & DTO schemas with safe defaults', () => {
    const createCopyright = CreateBrandCopyrightInputSchema.parse({
      code: 'LIC-COLLAB-2026',
      brandId: 'brand-partner-1',
      titleVi: 'Bản quyền BST Collab Gốm Bát Tràng 2026',
      licensorName: 'Nghệ Nhân Gốm Bát Tràng Studio',
      contractRef: 'HD-BQ-2026-09',
      startsAt: '2026-01-01T00:00:00.000Z',
      ngayHetHan: '2027-06-30T23:59:59.000Z',
      notes: 'Gia hạn trước 30 ngày.',
    });
    expect(createCopyright.status).toBe(BrandCopyrightStatus.ACTIVE);

    const copyrightDto = BrandCopyrightDtoSchema.parse({
      id: 'lic-1',
      ...createCopyright,
      code: createCopyright.code!,
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    });
    expect(copyrightDto.ngayHetHan).toBe('2027-06-30T23:59:59.000Z');

    const updateCopyright = UpdateBrandCopyrightInputSchema.parse({
      status: BrandCopyrightStatus.REVOKED,
    });
    expect(updateCopyright).toEqual({ status: 'REVOKED' });

    const createBrand = CreateBrandInputSchema.parse({
      slug: DEFAULT_ATELIER_BRAND_SLUG,
      name: 'TryVibe Atelier',
    });
    expect(createBrand.originCountry).toBe('Việt Nam');
    expect(createBrand.brandType).toBe(BrandType.IN_HOUSE_ATELIER);
    expect(createBrand.isActive).toBe(true);
    expect(createBrand.sortOrder).toBe(0);

    const updateBrand = UpdateBrandInputSchema.parse({ name: 'TryVibe Atelier Heritage' });
    expect(updateBrand).toEqual({ name: 'TryVibe Atelier Heritage' });

    const minimalBrandDto = BrandDtoSchema.parse({
      id: DEFAULT_ATELIER_BRAND_ID,
      slug: DEFAULT_ATELIER_BRAND_SLUG,
      name: 'TryVibe Atelier',
    });
    expect(minimalBrandDto.originCountry).toBe('Việt Nam');
    expect(minimalBrandDto.brandType).toBe('IN_HOUSE_ATELIER');

    const createLine = CreateBrandProductLineInputSchema.parse({
      brandId: DEFAULT_ATELIER_BRAND_ID,
      slug: DEFAULT_SILK_LINEN_LINE_SLUG,
      nameVi: 'Lụa Tơ Tằm & Linen Hữu Cơ',
      productIds: ['prod-silk-01', 'prod-linen-02'],
      ngayHetHan: '2027-12-31T23:59:59.000Z',
      licensorName: 'TryVibe Studio',
      licenseCode: 'LIC-ATELIER-01',
    });
    expect(createLine.lookbookMoodPreset).toBe('ATELIER_GOLD');
    expect(createLine.enable3dRack).toBe(true);
    expect(createLine.status).toBe(BrandProductLineStatus.ACTIVE);
    expect(createLine.sortOrder).toBe(0);
    expect(createLine.productIds).toHaveLength(2);

    const updateLine = UpdateBrandProductLineInputSchema.parse({
      enable3dRack: false,
    });
    expect(updateLine).toEqual({ enable3dRack: false });

    const parsedLine = BrandProductLineDtoSchema.parse(buildSampleLine());
    expect(parsedLine.licenseId).toBeNull();
    expect(parsedLine.copyrightStatus).toBe(CopyrightReadinessStatus.IN_HOUSE_EXEMPT);
  });

  it('validates ProductLineMerchandisingReadinessDtoSchema and strictly rejects cost/WAC/COGS leaks', () => {
    const sampleItem = {
      productId: 'prod-silk-01',
      slug: 'ao-so-mi-lua-to-tam-kem-nga',
      name: 'Áo Sơ Mi Lụa Tơ Tằm Kem Ngà',
      subtitle: 'Lụa Bảo Lộc 19mm',
      minPriceVnd: 2_450_000,
      salePriceVnd: 2_450_000,
      flashPriceVnd: 1_990_000,
      isFlashSale: true,
      primaryImageUrl: 'https://cdn.atelier.local/lookbook/silk-01.webp',
      tryonFlatAssetUrl: 'https://cdn.atelier.local/tryon/silk-01-flat.png',
      colorSwatches: [{ variantId: 'var-silk-kem', colorName: 'Kem Ngà', colorHex: '#F3E9D7' }],
      availableQty: 14,
      inStock: true,
      inStockSizes: ['S', 'M', 'L'],
      defaultSkuId: 'sku-silk-kem-m',
      defaultVariantId: 'var-silk-kem',
      isTryonEnabled: true,
      tryonGarmentCategory: TryOnGarmentCategory.UPPER,
    };

    const readiness = ProductLineMerchandisingReadinessDtoSchema.parse({
      brand: buildSampleBrand(),
      line: buildSampleLine(),
      canonicalUrl: `/thuong-hieu/${DEFAULT_ATELIER_BRAND_SLUG}/${DEFAULT_SILK_LINEN_LINE_SLUG}`,
      publishedCount: 6,
      inStockCount: 6,
      tryonEnabledCount: 5,
      copyrightStatus: CopyrightReadinessStatus.IN_HOUSE_EXEMPT,
      licenseId: null,
      ngayHetHan: null,
      expiresAt: null,
      daysUntilExpiry: null,
      canPublishOnHero: true,
      warnings: [],
      products: [sampleItem],
    });
    expect(readiness.canPublishOnHero).toBe(true);
    expect(readiness.products[0]?.colorSwatches[0]?.colorHex).toBe('#F3E9D7');

    // Expired license case supports negative daysUntilExpiry and blocks Hero publish
    const expiredReadiness = ProductLineMerchandisingReadinessDtoSchema.parse({
      brand: buildSampleBrand({ brandType: BrandType.PARTNER_BRAND }),
      line: buildSampleLine({
        licenseId: 'lic-expired-1',
        copyrightStatus: CopyrightReadinessStatus.EXPIRED,
        ngayHetHan: '2026-11-01T00:00:00.000Z',
      }),
      canonicalUrl: '/thuong-hieu/partner/collab-line',
      publishedCount: 3,
      inStockCount: 2,
      tryonEnabledCount: 1,
      copyrightStatus: CopyrightReadinessStatus.EXPIRED,
      licenseId: 'lic-expired-1',
      ngayHetHan: '2026-11-01T00:00:00.000Z',
      expiresAt: '2026-11-01T00:00:00.000Z',
      daysUntilExpiry: -34,
      canPublishOnHero: false,
      warnings: ['Bản quyền dòng sản phẩm đã hết hạn.'],
      products: [],
    });
    expect(expiredReadiness.daysUntilExpiry).toBe(-34);
    expect(expiredReadiness.canPublishOnHero).toBe(false);

    // Layer-5 strict guard: MUST reject cost/WAC/COGS fields
    expect(() =>
      ProductLineMerchandisingProductItemSchema.parse({
        ...sampleItem,
        costPriceVnd: 850_000,
      }),
    ).toThrow();
    expect(() =>
      ProductLineMerchandisingProductItemSchema.parse({
        ...sampleItem,
        weightedAvgCostVnd: 840_000,
      }),
    ).toThrow();
    expect(() =>
      ProductLineMerchandisingReadinessDtoSchema.parse({
        ...readiness,
        cogsWacVnd: 12_500_000,
      }),
    ).toThrow();
  });

  it('validates StorefrontBrandOverviewDtoSchema, StorefrontBrandLineDetailDtoSchema, TryOnLineContextSchema & backward-compatible ProductSpuDto/Facets', () => {
    // Legacy SPU payload (without new optional brand/line fields) stays valid
    const legacySpu = ProductSpuDtoSchema.parse(buildSampleSpu());
    expect(legacySpu.brandId).toBeUndefined();
    expect(legacySpu.productLineId).toBeUndefined();

    // Extended SPU payload with brand & product line linkage
    const extendedSpu = ProductSpuDtoSchema.parse(
      buildSampleSpu({
        brandId: DEFAULT_ATELIER_BRAND_ID,
        brandSlug: DEFAULT_ATELIER_BRAND_SLUG,
        productLineId: DEFAULT_SILK_LINEN_LINE_ID,
        productLineSlug: DEFAULT_SILK_LINEN_LINE_SLUG,
        productLineName: 'Lụa Tơ Tằm & Linen Hữu Cơ',
      }),
    );
    expect(extendedSpu.productLineSlug).toBe(DEFAULT_SILK_LINEN_LINE_SLUG);

    // Facets support brands and productLines while remaining backward compatible
    const facets = CatalogFacetDistributionSchema.parse({
      brands: [{ value: DEFAULT_ATELIER_BRAND_SLUG, label: 'TryVibe Atelier', count: 18 }],
      productLines: [
        { value: DEFAULT_SILK_LINEN_LINE_SLUG, label: 'Lụa Tơ Tằm & Linen Hữu Cơ', count: 6 },
      ],
    });
    expect(facets.brands?.[0]?.count).toBe(18);
    expect(facets.productLines?.[0]?.value).toBe(DEFAULT_SILK_LINEN_LINE_SLUG);

    const overview = StorefrontBrandOverviewDtoSchema.parse({
      brand: buildSampleBrand(),
      lines: [buildSampleLine()],
      copyrightVerified: true,
      copyrightBadgeLabelVi: 'Chính hãng TryVibe Atelier',
      stats: {
        totalPublished: 18,
        inStockCount: 16,
        tryonEnabledCount: 14,
      },
    });
    expect(overview.lines).toHaveLength(1);

    const lineDetail = StorefrontBrandLineDetailDtoSchema.parse({
      brand: buildSampleBrand(),
      line: buildSampleLine(),
      copyrightVerified: true,
      copyrightBadgeLabelVi: 'Chính hãng TryVibe Atelier',
      stats: {
        totalPublished: 6,
        inStockCount: 6,
        tryonEnabledCount: 5,
      },
      products: [
        {
          ...extendedSpu,
          availableQty: 14,
          inStock: true,
        },
      ],
      rackItems: [
        {
          productId: extendedSpu.id,
          slug: extendedSpu.slug,
          name: extendedSpu.name,
          subtitle: extendedSpu.subtitle,
          fabricComposition: extendedSpu.fabricComposition,
          fabricWeight: extendedSpu.fabricWeight,
          minPriceVnd: extendedSpu.minPriceVnd,
          isTryonEnabled: true,
          tryonGarmentCategory: TryOnGarmentCategory.UPPER,
          variants: [
            {
              id: 'var-silk-kem',
              colorName: 'Kem Ngà',
              colorHex: '#F3E9D7',
              frontCutoutUrl: 'https://cdn.atelier.local/rack/silk-front.png',
              backCutoutUrl: 'https://cdn.atelier.local/rack/silk-back.png',
              lookbookMainUrl: 'https://cdn.atelier.local/lookbook/silk-01.webp',
              tryonFlatPreviewUrl: 'https://cdn.atelier.local/tryon/silk-01-flat.png',
              rackFrontAssetId: 'asset-rack-front-1',
              hangerAnchorX: 0.5,
              hangerAnchorY: 0.12,
              inStockSizes: [SizeCode.M],
              skus: extendedSpu.variants[0]!.skus,
            },
          ],
        },
      ],
      tryonProducts: [extendedSpu],
    });
    expect(lineDetail.products[0]?.availableQty).toBe(14);
    expect(lineDetail.rackItems).toHaveLength(1);
    expect(lineDetail.tryonProducts).toHaveLength(1);

    const tryOnContext = TryOnLineContextSchema.parse({
      productLineId: DEFAULT_SILK_LINEN_LINE_ID,
      productLineSlug: DEFAULT_SILK_LINEN_LINE_SLUG,
      brandSlug: DEFAULT_ATELIER_BRAND_SLUG,
      productLineName: 'Lụa Tơ Tằm & Linen Hữu Cơ',
      lineProductIds: ['prod-silk-01', 'prod-linen-02'],
    });
    expect(tryOnContext.lineProductIds).toHaveLength(2);
  });

  it('enforces cueEndSec >= cueStartSec refinement on HeroFeaturedLineItemSchema & PromotedBrandLineItemSchema', () => {
    // Valid numeric cues (including 0 and equal start/end)
    expect(
      HeroFeaturedLineItemSchema.parse({
        productId: 'prod-1',
        sortOrder: 0,
        cueStartSec: 0,
        cueEndSec: 8.5,
        highlightNoteVi: 'Xuất hiện ở cảnh mở đầu',
      }).cueEndSec,
    ).toBe(8.5);

    expect(
      HeroFeaturedLineItemSchema.parse({
        productId: 'prod-1',
        cueStartSec: 5,
        cueEndSec: 5,
      }).cueStartSec,
    ).toBe(5);

    // Coerced numeric strings
    const coerced = HeroFeaturedLineItemSchema.parse({
      productId: 'prod-1',
      sortOrder: '2',
      cueStartSec: '4',
      cueEndSec: '12',
    });
    expect(coerced.sortOrder).toBe(2);
    expect(coerced.cueStartSec).toBe(4);
    expect(coerced.cueEndSec).toBe(12);

    // Nullable / omitted cues are valid without triggering invalid comparison
    const onlyStart = HeroFeaturedLineItemSchema.parse({
      productId: 'prod-1',
      cueStartSec: 10,
      cueEndSec: null,
    });
    expect(onlyStart.cueStartSec).toBe(10);
    expect(onlyStart.cueEndSec).toBeNull();

    const onlyEnd = HeroFeaturedLineItemSchema.parse({
      productId: 'prod-1',
      cueStartSec: null,
      cueEndSec: 15,
    });
    expect(onlyEnd.cueStartSec).toBeNull();
    expect(onlyEnd.cueEndSec).toBe(15);

    // Invalid: cueEndSec < cueStartSec
    expect(() =>
      HeroFeaturedLineItemSchema.parse({
        productId: 'prod-1',
        cueStartSec: 12,
        cueEndSec: 4,
      }),
    ).toThrow(/cueEndSec/);

    expect(() =>
      HeroFeaturedLineItemSchema.parse({
        productId: 'prod-1',
        cueStartSec: 3,
        cueEndSec: 0,
      }),
    ).toThrow(/cueEndSec/);

    // Invalid: negative cue time
    expect(() =>
      HeroFeaturedLineItemSchema.parse({
        productId: 'prod-1',
        cueStartSec: -1,
        cueEndSec: 5,
      }),
    ).toThrow();

    // PromotedBrandLineItemSchema also enforces cueEndSec >= cueStartSec and Layer-5 strictness
    expect(() =>
      PromotedBrandLineItemSchema.parse({
        productId: 'prod-1',
        slug: 'ao-so-mi-lua',
        name: 'Áo Sơ Mi Lụa',
        minPriceVnd: 2_450_000,
        primaryImageUrl: null,
        cueStartSec: 10,
        cueEndSec: 3,
      }),
    ).toThrow(/cueEndSec/);

    expect(() =>
      PromotedBrandLineItemSchema.parse({
        productId: 'prod-1',
        slug: 'ao-so-mi-lua',
        name: 'Áo Sơ Mi Lụa',
        minPriceVnd: 2_450_000,
        primaryImageUrl: null,
        costPriceVnd: 900_000,
      }),
    ).toThrow();
  });

  it('maintains 100% backward compatibility for legacy HeroStageSlot payloads and supports full Brand Line Hero merchandising & tracking', () => {
    // Legacy UpsertHeroStageSlotInput without new Brand/Line fields
    const legacyUpsert = UpsertHeroStageSlotInputSchema.parse({
      slotKind: HeroSlotKind.CAMPAIGN_TAKEOVER,
      campaignId: 'cmp-legacy-1',
      displayMode: HeroDisplayMode.EXCLUSIVE_TAKEOVER,
      priority: 10,
      headlineVi: 'Chiến Dịch Cũ Không Có Dòng Sản Phẩm',
      posterImageUrl: 'https://cdn.atelier.local/hero/legacy.webp',
      onVideoMissingPolicy: OnVideoMissingPolicy.FALLBACK_TO_POSTER,
      status: HeroSlotStatus.ACTIVE,
    });
    expect(legacyUpsert.targetScope).toBe(HeroTargetScope.BRAND_PRODUCT_LINE);
    expect(legacyUpsert.enableHeroFilmstrip).toBe(true);
    expect(legacyUpsert.enableTryonLineCta).toBe(true);
    expect(legacyUpsert.featuredLineItems).toEqual([]);

    // Legacy HeroStageSlot DTO without new fields
    const legacySlotDto = HeroStageSlotSchema.parse({
      id: 'hero-legacy-1',
      slotKind: HeroSlotKind.DEFAULT_FALLBACK,
      headlineVi: 'TryVibe Atelier — Thanh Lịch Vượt Thời Gian',
      status: HeroSlotStatus.ACTIVE,
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    });
    expect(legacySlotDto.targetScope).toBe(HeroTargetScope.BRAND_PRODUCT_LINE);
    expect(legacySlotDto.enableHeroFilmstrip).toBe(true);
    expect(legacySlotDto.enableTryonLineCta).toBe(true);
    expect(legacySlotDto.featuredLineItems).toEqual([]);
    expect(legacySlotDto.metrics).toBeUndefined();

    // Full new Brand & Product Line Hero Slot
    const brandLineUpsert = UpsertHeroStageSlotInputSchema.parse({
      slotKind: HeroSlotKind.CAMPAIGN_TAKEOVER,
      targetScope: HeroTargetScope.BRAND_PRODUCT_LINE,
      targetBrandId: DEFAULT_ATELIER_BRAND_ID,
      targetBrandSlug: DEFAULT_ATELIER_BRAND_SLUG,
      targetBrandName: 'TryVibe Atelier',
      targetProductLineId: DEFAULT_SILK_LINEN_LINE_ID,
      targetProductLineSlug: DEFAULT_SILK_LINEN_LINE_SLUG,
      targetProductLineName: 'Lụa Tơ Tằm & Linen Hữu Cơ',
      enableHeroFilmstrip: true,
      enableTryonLineCta: true,
      featuredLineItems: [
        {
          productId: 'prod-silk-01',
          sortOrder: 0,
          cueStartSec: 0,
          cueEndSec: 10,
          highlightNoteVi: 'Áo sơ mi lụa Bảo Lộc nổi bật',
        },
      ],
      headlineVi: 'Lụa Tơ Tằm & Linen Hữu Cơ — TryVibe Atelier',
      videoDesktopUrl: 'https://cdn.atelier.local/hero/silk-linen.mp4',
      posterImageUrl: 'https://cdn.atelier.local/hero/silk-linen-poster.webp',
      status: HeroSlotStatus.ACTIVE,
    });

    const metrics = HeroStageMetricsSummarySchema.parse({
      impressions: 1200,
      filmstripOpens: 340,
      lineCtaClicks: 180,
      tryonLaunches: 95,
      ctrPct: 15.0,
    });

    const activeSlot = HeroStageSlotSchema.parse({
      id: 'hero-brand-line-1',
      ...brandLineUpsert,
      metrics,
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    });
    expect(activeSlot.targetProductLineId).toBe(DEFAULT_SILK_LINEN_LINE_ID);
    expect(activeSlot.metrics?.tryonLaunches).toBe(95);

    const promotedBrandLine = PromotedBrandLineDtoSchema.parse({
      brandId: DEFAULT_ATELIER_BRAND_ID,
      brandSlug: DEFAULT_ATELIER_BRAND_SLUG,
      brandName: 'TryVibe Atelier',
      brandLogoUrl: 'https://cdn.atelier.local/brands/tryvibe-atelier-logo.svg',
      brandType: BrandType.IN_HOUSE_ATELIER,
      originCountry: 'Việt Nam',
      productLineId: DEFAULT_SILK_LINEN_LINE_ID,
      productLineCode: 'LINE-SILK-LINEN',
      productLineSlug: DEFAULT_SILK_LINEN_LINE_SLUG,
      productLineNameVi: 'Lụa Tơ Tằm & Linen Hữu Cơ',
      taglineVi: 'Chạm nhẹ làn da, thanh thoát từng chuyển động',
      signatureMaterial: 'Lụa tơ tằm 19mm & Linen hữu cơ Bỉ',
      enable3dRack: true,
      canonicalUrl: `/thuong-hieu/${DEFAULT_ATELIER_BRAND_SLUG}/${DEFAULT_SILK_LINEN_LINE_SLUG}`,
      copyrightStatus: CopyrightReadinessStatus.IN_HOUSE_EXEMPT,
      copyrightVerified: true,
      copyrightBadgeLabelVi: 'Chính hãng TryVibe Atelier',
      publishedCount: 6,
      inStockCount: 6,
      tryonEnabledCount: 5,
      lineProductIds: ['prod-silk-01'],
      items: [
        {
          productId: 'prod-silk-01',
          slug: 'ao-so-mi-lua-to-tam-kem-nga',
          name: 'Áo Sơ Mi Lụa Tơ Tằm Kem Ngà',
          minPriceVnd: 2_450_000,
          primaryImageUrl: 'https://cdn.atelier.local/lookbook/silk-01.webp',
          colorSwatches: [{ colorName: 'Kem Ngà', colorHex: '#F3E9D7' }],
          availableQty: 14,
          inStock: true,
          inStockSizes: ['S', 'M', 'L'],
          isTryonEnabled: true,
          tryonGarmentCategory: TryOnGarmentCategory.UPPER,
          sortOrder: 0,
          cueStartSec: 0,
          cueEndSec: 10,
          highlightNoteVi: 'Áo sơ mi lụa Bảo Lộc nổi bật',
        },
      ],
    });

    // Layer-5 strict guard on PromotedBrandLineDtoSchema
    expect(() =>
      PromotedBrandLineDtoSchema.parse({
        ...promotedBrandLine,
        weightedAvgCostVnd: 750_000,
      }),
    ).toThrow();

    // HomeStageResponse supports both with and without promotedBrandLine
    const homeStageWithLine = HomeStageResponseSchema.parse({
      resolvedAt: NOW_ISO,
      nearestTransitionAt: null,
      isPreview: false,
      activeSlot,
      fallbackSlot: legacySlotDto,
      carouselSlots: [activeSlot],
      promotedBrandLine,
      effectiveMediaMode: 'VIDEO',
      recommendedTtlSeconds: 60,
    });
    expect(homeStageWithLine.promotedBrandLine?.items).toHaveLength(1);

    const homeStageLegacy = HomeStageResponseSchema.parse({
      resolvedAt: NOW_ISO,
      nearestTransitionAt: null,
      activeSlot: legacySlotDto,
      fallbackSlot: legacySlotDto,
    });
    expect(homeStageLegacy.promotedBrandLine).toBeUndefined();

    // HeroStageTrackEventSchema
    const trackEvent = HeroStageTrackEventSchema.parse({
      slotId: 'hero-brand-line-1',
      eventType: HeroStageTrackEventType.TRYON_LAUNCH,
      productLineId: DEFAULT_SILK_LINEN_LINE_ID,
      lineSlug: DEFAULT_SILK_LINEN_LINE_SLUG,
      productId: 'prod-silk-01',
      visitorHash: 'vh_hero_001',
    });
    expect(trackEvent.eventType).toBe('TRYON_LAUNCH');
  });

  it('extends PendingOpenTryOnIntentSchema with optional Brand Product Line context while staying backward compatible', () => {
    const now = Date.now();

    // Legacy OPEN_TRYON without line fields
    const legacyIntent = PendingServiceIntentSchema.parse({
      type: 'OPEN_TRYON',
      productId: 'prod-silk-01',
      mode: 'MODAL',
      returnPath: '/san-pham/ao-so-mi-lua-to-tam-kem-nga',
      createdAt: now,
    });
    expect(legacyIntent.type).toBe('OPEN_TRYON');

    // Extended OPEN_TRYON with Brand Product Line context
    const lineTryOnIntent = PendingOpenTryOnIntentSchema.parse({
      type: 'OPEN_TRYON',
      productId: 'prod-silk-01',
      productLineId: DEFAULT_SILK_LINEN_LINE_ID,
      productLineSlug: DEFAULT_SILK_LINEN_LINE_SLUG,
      brandSlug: DEFAULT_ATELIER_BRAND_SLUG,
      productLineName: 'Lụa Tơ Tằm & Linen Hữu Cơ',
      lineProductIds: ['prod-silk-01', 'prod-linen-02'],
      mode: 'PAGE',
      returnPath: `/thuong-hieu/${DEFAULT_ATELIER_BRAND_SLUG}/${DEFAULT_SILK_LINEN_LINE_SLUG}`,
      createdAt: now,
    });
    expect(lineTryOnIntent.productLineId).toBe(DEFAULT_SILK_LINEN_LINE_ID);
    expect(lineTryOnIntent.lineProductIds).toEqual(['prod-silk-01', 'prod-linen-02']);

    // Also validates through discriminated union PendingServiceIntentSchema
    const parsedUnion = PendingServiceIntentSchema.parse(lineTryOnIntent);
    expect(parsedUnion.type).toBe('OPEN_TRYON');
    if (parsedUnion.type === 'OPEN_TRYON') {
      expect(parsedUnion.brandSlug).toBe(DEFAULT_ATELIER_BRAND_SLUG);
      expect(parsedUnion.productLineSlug).toBe(DEFAULT_SILK_LINEN_LINE_SLUG);
      expect(parsedUnion.productLineName).toBe('Lụa Tơ Tằm & Linen Hữu Cơ');
    }
  });
});
