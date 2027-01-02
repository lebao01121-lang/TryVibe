import { describe, expect, it } from 'vitest';
import {
  ALL_OUTFIT_SLOTS,
  CampaignLiveHighlightsDtoSchema,
  CreateCampaignSchema,
  CreatePromoBannerSchema,
  DEFAULT_CATALOG_GENDER,
  DEFAULT_GENDER_AFFINITY,
  DEFAULT_MODEL_GENDER,
  DUAL_SANDAL_SIZE_LADDER,
  EU_SHOE_SIZE_LADDER,
  ExchangePolicy,
  FitType,
  FitTypeSchema,
  Gender,
  GenderAffinity,
  HERO_AUTO_SLIDE_DEFAULT_MS,
  HERO_AUTO_SLIDE_MAX_MS,
  HERO_AUTO_SLIDE_MIN_MS,
  HeroCarouselSlideDtoSchema,
  HeroDisplayMode,
  HeroSlotKind,
  HeroSlotStatus,
  HeroStageDisplayModeSchema,
  HeroStageSlotSchema,
  HomeStageResponseDtoSchema,
  LoyaltyTier,
  LoyaltyTierSchema,
  MENS_ALPHA_SIZE_LADDER,
  MENS_WAIST_SIZE_LADDER,
  ModelGender,
  OUTFIT_SLOT_LABELS_VI,
  OutfitSlot,
  PERFUME_VOLUME_LADDER,
  ShowcasePromotedProductDtoSchema,
  SizeCode,
  SizeCodeSchema,
  SizeExchangeCandidateCardSchema,
  SizeExchangeResolutionStatus,
  SizeLadderResolver,
  TrendingShowcaseItemDtoSchema,
  TryOnGarmentCategory,
  UpdateCampaignSchema,
  UpsertHeroStageSlotInputSchema,
  WardrobeSubCategory,
  WardrobeSubCategorySchema,
  WarrantyPolicy,
  YAME_EXCHANGE_WINDOW_DAYS,
  YAME_FREESHIP_THRESHOLD_VND,
  YAME_MIN_ONLINE_ORDER_VND,
  YAME_STANDARD_WARRANTY_DAYS,
  computeYaMeVipDiscountPct,
  isSafeRelativeOrAllowlistedCtaUrl,
  normalizeLoyaltyTier,
  normalizeSizeCode,
  normalizeYaMeFitType,
  recommendSizeByMeasurements,
  resolveSizeStep,
  resolveYaMeItemPolicy,
  resolveYaMeRolling12mTier,
  resolveYaMeTryOnCategory,
  sortSizesByLadder,
} from '../index';

describe('@atelier/contracts — Stage 1 YaMe Men’s Pivot, Dual-Axis VIP & Security Helpers', () => {
  it('enforces YaMe 50.000₫ online minimum & freeship constants and Dual-Axis VIP pure math', () => {
    expect(YAME_MIN_ONLINE_ORDER_VND).toBe(50_000);
    expect(YAME_FREESHIP_THRESHOLD_VND).toBe(50_000);

    // Axis 1: Lifetime Spend -> 5%..15% (+1% per 1.000.000₫, capped at 15%)
    expect(computeYaMeVipDiscountPct(-500_000)).toBe(5);
    expect(computeYaMeVipDiscountPct(0)).toBe(5);
    expect(computeYaMeVipDiscountPct(999_999)).toBe(5);
    expect(computeYaMeVipDiscountPct(1_000_000)).toBe(6);
    expect(computeYaMeVipDiscountPct(4_999_999)).toBe(9);
    expect(computeYaMeVipDiscountPct(5_000_000)).toBe(10);
    expect(computeYaMeVipDiscountPct(10_000_000)).toBe(15);
    expect(computeYaMeVipDiscountPct(35_000_000)).toBe(15);

    // Axis 2: 12-Month Rolling Spend -> 6 YaMe Tiers (SLEEPING..DIAMOND)
    expect(resolveYaMeRolling12mTier(0)).toBe(LoyaltyTier.SLEEPING);
    expect(resolveYaMeRolling12mTier(197_000)).toBe(LoyaltyTier.MEMBER);
    expect(resolveYaMeRolling12mTier(999_999)).toBe(LoyaltyTier.MEMBER);
    expect(resolveYaMeRolling12mTier(1_000_000)).toBe(LoyaltyTier.SILVER);
    expect(resolveYaMeRolling12mTier(5_000_000)).toBe(LoyaltyTier.GOLD);
    expect(resolveYaMeRolling12mTier(10_000_000)).toBe(LoyaltyTier.PLATINUM);
    expect(resolveYaMeRolling12mTier(20_000_000)).toBe(LoyaltyTier.DIAMOND);

    // Backward-compatible BRONZE -> MEMBER coercion
    expect(LoyaltyTier.BRONZE).toBe('MEMBER');
    expect(normalizeLoyaltyTier('BRONZE')).toBe('MEMBER');
    expect(LoyaltyTierSchema.parse('BRONZE')).toBe('MEMBER');
    expect(LoyaltyTierSchema.parse('PLATINUM')).toBe('PLATINUM');
    expect(LoyaltyTierSchema.parse('SLEEPING')).toBe('SLEEPING');
  });

  it('guards ctaUrl against javascript:, protocol-relative //, control chars & unlisted external hosts ([F-05])', () => {
    expect(isSafeRelativeOrAllowlistedCtaUrl('/bo-suu-tap?sale=true')).toBe(true);
    expect(isSafeRelativeOrAllowlistedCtaUrl('/khuyen-mai')).toBe(true);
    expect(isSafeRelativeOrAllowlistedCtaUrl('https://yame.vn/collections/khuyen-mai')).toBe(true);
    expect(isSafeRelativeOrAllowlistedCtaUrl('https://tryvibe.vn/vip')).toBe(true);

    expect(isSafeRelativeOrAllowlistedCtaUrl('')).toBe(false);
    expect(isSafeRelativeOrAllowlistedCtaUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeRelativeOrAllowlistedCtaUrl('  JAVASCRIPT:fetch(1) ')).toBe(false);
    expect(isSafeRelativeOrAllowlistedCtaUrl('data:text/html,<script>alert(1)</script>')).toBe(false);
    expect(isSafeRelativeOrAllowlistedCtaUrl('//evil.example.com/phish')).toBe(false);
    expect(isSafeRelativeOrAllowlistedCtaUrl('/\\evil.example.com')).toBe(false);
    expect(isSafeRelativeOrAllowlistedCtaUrl('/bo-suu-tap\u0000evil')).toBe(false);
    expect(isSafeRelativeOrAllowlistedCtaUrl('https://attacker.example.com/steal')).toBe(false);

    expect(() =>
      CreatePromoBannerSchema.parse({
        title: 'Flash Sale',
        message: 'Giảm 50%',
        ctaUrl: 'javascript:alert(1)',
      }),
    ).toThrow(/ctaUrl/);

    expect(() =>
      UpsertHeroStageSlotInputSchema.parse({
        headlineVi: 'Hero Test',
        primaryCtaUrl: '//evil.com/open-redirect',
      }),
    ).toThrow(/ctaUrl/);
  });

  it('standardizes F1–F5 FitType, Men’s multi-category SizeCode ladders, Footwear slot & Wardrobe subcategories', () => {
    expect(DEFAULT_CATALOG_GENDER).toBe(Gender.MEN);
    expect(DEFAULT_MODEL_GENDER).toBe(ModelGender.MALE);
    expect(DEFAULT_GENDER_AFFINITY).toBe(GenderAffinity.MALE);

    expect(normalizeYaMeFitType('F1')).toBe(FitType.F1_ATHLETIC);
    expect(normalizeYaMeFitType('SLIM')).toBe(FitType.F2_SLIM);
    expect(normalizeYaMeFitType('REGULAR')).toBe(FitType.F3_REGULAR);
    expect(normalizeYaMeFitType('RELAXED')).toBe(FitType.F4_LOOSE);
    expect(normalizeYaMeFitType('OVERSIZE')).toBe(FitType.F5_BOXY_BAGGY);
    expect(FitTypeSchema.parse('F1')).toBe('F1_ATHLETIC');
    expect(FitTypeSchema.parse('F5_BOXYY_BAGGY')).toBe('F5_BOXY_BAGGY');

    // Multi-category Men's SizeCode validation
    for (const code of [
      ...MENS_ALPHA_SIZE_LADDER,
      ...MENS_WAIST_SIZE_LADDER,
      ...EU_SHOE_SIZE_LADDER,
      ...DUAL_SANDAL_SIZE_LADDER,
      ...PERFUME_VOLUME_LADDER,
      SizeCode.COMBO_3,
      SizeCode.COMBO_5,
      SizeCode.FREESIZE,
    ]) {
      expect(SizeCodeSchema.parse(code)).toBe(code);
    }

    expect(normalizeSizeCode('EU 42')).toBe('42');
    expect(normalizeSizeCode('40 / 41')).toBe('40-41');
    expect(normalizeSizeCode('50 ml')).toBe('50ML');
    expect(normalizeSizeCode('Combo 3 đôi')).toBe('COMBO_3');

    expect(
      sortSizesByLadder(['FREESIZE', '50ML', '8ML', '42-43', '40-41', '42', '40', '32', '29', 'XL', 'M']),
    ).toEqual(['M', 'XL', '29', '32', '40', '42', '40-41', '42-43', '8ML', '50ML', 'FREESIZE']);

    // Shoe & Sandal ladder stepping + footLengthCm recommendation
    expect(resolveSizeStep({ currentSize: '41', direction: 'LARGER' }).targetSize).toBe('42');
    expect(resolveSizeStep({ currentSize: '40-41', direction: 'LARGER' }).targetSize).toBe('42-43');
    const shoeRec = recommendSizeByMeasurements(
      [
        { sizeCode: '40', footLengthMinCm: 24.6, footLengthMaxCm: 25.2 },
        { sizeCode: '41', footLengthMinCm: 25.3, footLengthMaxCm: 25.9 },
        { sizeCode: '42', footLengthMinCm: 26.0, footLengthMaxCm: 26.6 },
      ],
      { footLengthCm: 26.2 },
    );
    expect(shoeRec.recommendedSize).toBe('42');
    expect(SizeLadderResolver.EU_SHOE_SIZE_LADDER).toEqual(EU_SHOE_SIZE_LADDER);

    // OutfitSlot.FOOTWEAR & Men's WardrobeSubCategory
    expect(ALL_OUTFIT_SLOTS).toContain(OutfitSlot.FOOTWEAR);
    expect(OUTFIT_SLOT_LABELS_VI[OutfitSlot.BOTTOM]).toBe('Quần Nam');
    expect(OUTFIT_SLOT_LABELS_VI[OutfitSlot.FOOTWEAR]).toBe('Giày & Dép Nam');
    for (const sub of [
      WardrobeSubCategory.SHOES_SANDALS,
      WardrobeSubCategory.PERFUME,
      WardrobeSubCategory.BACKPACKS_BAGS,
      WardrobeSubCategory.WALLETS_BELTS,
      WardrobeSubCategory.CAPS_SOCKS_BOXERS,
    ]) {
      expect(WardrobeSubCategorySchema.parse(sub)).toBe(sub);
    }
  });

  it('enforces YaMe 365-day warranty, 14-day hygiene/promo exchange rules & VTON GPU block for non-garments', () => {
    expect(YAME_STANDARD_WARRANTY_DAYS).toBe(365);
    expect(YAME_EXCHANGE_WINDOW_DAYS).toBe(14);
    expect(
      SizeExchangeCandidateCardSchema.parse({
        type: 'SIZE_EXCHANGE_CARD',
        resolutionStatus: SizeExchangeResolutionStatus.READY_TO_EXCHANGE,
      }).exchangeWindowDays,
    ).toBe(14);

    // Regular (-5% baseline) Men's Tee -> 365d warranty + full 14d exchange
    expect(resolveYaMeItemPolicy('ao-thun-nam', 5)).toEqual({
      warrantyPolicy: WarrantyPolicy.WARRANTY_365D,
      warrantyDays: 365,
      exchangePolicy: ExchangePolicy.EXCHANGE_14D_FULL,
    });

    // Deep promo (-20% launch trial / Flash Sale / Outlet) -> 365d warranty + same-SKU size-only exchange
    expect(resolveYaMeItemPolicy('quan-jeans-nam', 20)).toEqual({
      warrantyPolicy: WarrantyPolicy.WARRANTY_365D,
      warrantyDays: 365,
      exchangePolicy: ExchangePolicy.PROMO_SAME_SKU_SIZE_ONLY,
    });

    // Socks -> 365d warranty + non-exchangeable hygiene
    expect(resolveYaMeItemPolicy('tat-vo-combo-5', 5)).toEqual({
      warrantyPolicy: WarrantyPolicy.WARRANTY_365D,
      warrantyDays: 365,
      exchangePolicy: ExchangePolicy.NON_EXCHANGEABLE_HYGIENE,
    });

    // Perfume & Boxers -> NO warranty (0d) + non-exchangeable hygiene
    expect(resolveYaMeItemPolicy('nuoc-hoa-nam-edp-no-01', 5)).toEqual({
      warrantyPolicy: WarrantyPolicy.NONE,
      warrantyDays: 0,
      exchangePolicy: ExchangePolicy.NON_EXCHANGEABLE_HYGIENE,
    });
    expect(resolveYaMeItemPolicy('quan-lot-boxer-combo-3', 5)).toEqual({
      warrantyPolicy: WarrantyPolicy.NONE,
      warrantyDays: 0,
      exchangePolicy: ExchangePolicy.NON_EXCHANGEABLE_HYGIENE,
    });

    // VTON category guard: Perfume, Boxer, Socks, Shoes, Wallet, Backpack, Hat, Belt, Sandal -> NONE
    expect(resolveYaMeTryOnCategory('nuoc-hoa-edp')).toBe(TryOnGarmentCategory.NONE);
    expect(resolveYaMeTryOnCategory('quan-lot-boxer')).toBe(TryOnGarmentCategory.NONE);
    expect(resolveYaMeTryOnCategory('giay-loafer-nam')).toBe(TryOnGarmentCategory.NONE);
    expect(resolveYaMeTryOnCategory('vi-da-rfid')).toBe(TryOnGarmentCategory.NONE);
    expect(resolveYaMeTryOnCategory('non-dad-hat-theu-minimal-the-beginner Nón Nam Baseball Cap Vải Jean Wash')).toBe(
      TryOnGarmentCategory.NONE,
    );
    expect(resolveYaMeTryOnCategory('non-bucket-outdoor-chong-nang-y2010')).toBe(TryOnGarmentCategory.NONE);
    expect(resolveYaMeTryOnCategory('dep-quai-ngang-cloud-foam-weekend Dép Quai Ngang Nam')).toBe(
      TryOnGarmentCategory.NONE,
    );
    expect(resolveYaMeTryOnCategory('balo-essential-truot-nuoc-y2010 Balo Essential Trượt Nước')).toBe(
      TryOnGarmentCategory.NONE,
    );
    expect(resolveYaMeTryOnCategory('vo-cong-thai-hoc-running-beginner Combo 3 Vớ Công Thái Học')).toBe(
      TryOnGarmentCategory.NONE,
    );
    expect(resolveYaMeTryOnCategory('tat-nam-khu-mui-bamboo-combo Combo Vớ Nam Basic')).toBe(
      TryOnGarmentCategory.NONE,
    );
    expect(resolveYaMeTryOnCategory('Dây Nịt Da Bò Khóa Gài Kim')).toBe(TryOnGarmentCategory.NONE);
    expect(resolveYaMeTryOnCategory('tui-deo-cheo-nam-crossbody-cordura Túi Đeo Chéo Nam')).toBe(
      TryOnGarmentCategory.NONE,
    );

    // Wearables that previously false-matched Non Branded / cạp ẩn / Ai Cập / Túi Nắp / Bền Đẹp / Kaki / Raw Jean
    expect(resolveYaMeTryOnCategory('quan-jeans-nam')).toBe(TryOnGarmentCategory.LOWER);
    expect(resolveYaMeTryOnCategory('ao-so-mi-oxford')).toBe(TryOnGarmentCategory.UPPER);
    expect(
      resolveYaMeTryOnCategory(
        'quan-tay-ong-suong-relaxed-the-ceo Quần Tây Công Sở Casual Easycare™ - Non Branded 030 Xám Đậm',
      ),
    ).toBe(TryOnGarmentCategory.LOWER);
    expect(
      resolveYaMeTryOnCategory('quan-tay-smart-fit-cap-an-the-ceo Quần Tây Công Sở Cạp Ẩn - Non Branded 030 Đen'),
    ).toBe(TryOnGarmentCategory.LOWER);
    expect(
      resolveYaMeTryOnCategory('ao-polo-det-kim-bong-ai-cap Áo Polo Dệt Kim Bông Ai Cập'),
    ).toBe(TryOnGarmentCategory.UPPER);
    expect(
      resolveYaMeTryOnCategory(
        'ao-so-mi-tay-ngan-easycare-seventy-seven Áo Sơ Mi Tay Ngắn DurableTex™ Vải Kaki Rã Thân Cách Điệu Túi Nắp',
      ),
    ).toBe(TryOnGarmentCategory.UPPER);
    expect(
      resolveYaMeTryOnCategory(
        'ao-khoac-jean-trucker-denim-no-style Áo Khoác Raw Jean DurableTex™ Đứng Phom Bền Bỉ - Non Branded 061',
      ),
    ).toBe(TryOnGarmentCategory.UPPER);
    expect(
      resolveYaMeTryOnCategory(
        'ao-khoac-kaki-workwear-durabletex-seventy-seven Áo Khoác Vải Dệt Đứng Phom Bền Đẹp',
      ),
    ).toBe(TryOnGarmentCategory.UPPER);
    expect(
      resolveYaMeTryOnCategory('ao-khoac-canvas-overshirt-weekend Áo Khoác Kaki Cổ Bẻ Durabletex™'),
    ).toBe(TryOnGarmentCategory.UPPER);
    expect(
      resolveYaMeTryOnCategory('ao-tank-top-nam-the-thao-dry Áo Thun Ba Lỗ Tank Top - Non Branded 051'),
    ).toBe(TryOnGarmentCategory.UPPER);
  });

  it('validates Dual-Zone 5-Second Multi-Campaign Sliding Showcase contracts, displayMode coercion, autoSlideIntervalMs bounds & [F-05] CTA guards', () => {
    expect(HERO_AUTO_SLIDE_DEFAULT_MS).toBe(5000);
    expect(HERO_AUTO_SLIDE_MIN_MS).toBe(2000);
    expect(HERO_AUTO_SLIDE_MAX_MS).toBe(30000);

    // HeroStageDisplayModeSchema coerces legacy strings cleanly to CAROUSEL_SLIDE while preserving EXCLUSIVE_TAKEOVER
    expect(HeroStageDisplayModeSchema.parse('CAROUSEL_SLIDE')).toBe(HeroDisplayMode.CAROUSEL_SLIDE);
    expect(HeroStageDisplayModeSchema.parse('EXCLUSIVE_TAKEOVER')).toBe(
      HeroDisplayMode.EXCLUSIVE_TAKEOVER,
    );
    expect(HeroStageDisplayModeSchema.parse('exclusive_takeover')).toBe(
      HeroDisplayMode.EXCLUSIVE_TAKEOVER,
    );
    expect(HeroStageDisplayModeSchema.parse('SPLIT_BANNER_LEGACY')).toBe(
      HeroDisplayMode.CAROUSEL_SLIDE,
    );
    expect(HeroStageDisplayModeSchema.parse('CAROUSEL')).toBe(HeroDisplayMode.CAROUSEL_SLIDE);

    // Campaign & HeroStageSlot defaults + bounds (2000..30000ms) + partial PATCH preservation
    const campaign = CreateCampaignSchema.parse({
      slug: 'mo-ban-seventy-seven-2026',
      name: 'Mở Bán Seventy Seven -20%',
      categoryPillLabel: '⚡ Flash Sale',
    });
    expect(campaign.displayMode).toBe('CAROUSEL_SLIDE');
    expect(campaign.autoSlideIntervalMs).toBe(5000);
    expect(campaign.includeFallbackInCarousel).toBe(false);
    expect(campaign.categoryPillLabel).toBe('⚡ Flash Sale');

    expect(UpdateCampaignSchema.parse({ name: 'Updated' })).toEqual({ name: 'Updated' });

    expect(() =>
      UpsertHeroStageSlotInputSchema.parse({
        headlineVi: 'Quá nhanh',
        autoSlideIntervalMs: 1000,
      }),
    ).toThrow();
    expect(() =>
      UpsertHeroStageSlotInputSchema.parse({
        headlineVi: 'Quá chậm',
        autoSlideIntervalMs: 45_000,
      }),
    ).toThrow();

    const highlights = CampaignLiveHighlightsDtoSchema.parse({
      discountLabel: 'Giảm tới 20% + Freeship từ 50K',
      maxDiscountPct: 20,
      inStockDesignCount: 14,
      voucherCode: 'ATELIER10',
      remainingQuota: 48,
      endsAt: '2026-12-31T23:59:59.000Z',
      statusLabel: 'Đang diễn ra',
    });

    const promotedProduct = ShowcasePromotedProductDtoSchema.parse({
      productId: 'prod-coolmax-01',
      slug: 'ao-thun-nam-coolmax-co-tron',
      name: 'Áo Thun Nam Coolmax Cổ Tròn',
      imageUrl: '/products/ao-thun-nam-coolmax-co-tron-1.webp',
      secondaryImageUrl: '/products/ao-thun-nam-coolmax-co-tron-2.webp',
      basePriceVnd: 197_000,
      salePriceVnd: 158_000,
      discountPct: 20,
      availableQty: 42,
      tryonEnabled: true,
      defaultSkuId: 'sku-coolmax-l',
      defaultSize: 'L',
    });

    const slide = HeroCarouselSlideDtoSchema.parse({
      slotId: 'slot-01',
      campaignId: 'cmp-01',
      displayMode: 'LEGACY_BANNER',
      priority: 100,
      categoryPillLabel: '⚡ Flash Sale',
      badgeLabel: 'TUẦN ĐẦU MỞ BÁN -20%',
      headlineVi: 'Bền. Mềm. Không lỗi mốt.',
      subheadlineVi: 'Phom chuẩn Nam F1–F5 · Freeship từ 50.000₫',
      posterImageUrl: '/campaigns/hero-left-mo-ban.webp',
      primaryCtaLabel: 'Khám phá ngay',
      primaryCtaUrl: '/khuyen-mai/atelier-mua-le-hoi-2026',
      secondaryCtaLabel: 'Phối đồ 3D',
      secondaryCtaUrl: '/phoi-do',
      brandSlug: 'tryvibe-fashion-store',
      lineSlug: 'non-branded-gu-don-gian',
      liveHighlights: highlights,
      promotedProducts: [promotedProduct],
    });
    expect(slide.displayMode).toBe('CAROUSEL_SLIDE');
    expect(slide.autoSlideIntervalMs).toBe(5000);
    expect(slide.promotedProducts).toHaveLength(1);

    // [F-05] SafeOptionalCtaUrlSchema strictly blocks unsafe primaryCtaUrl & secondaryCtaUrl on HeroCarouselSlideDtoSchema
    expect(() =>
      HeroCarouselSlideDtoSchema.parse({
        slotId: 'slot-xss',
        headlineVi: 'XSS Test',
        primaryCtaUrl: 'javascript:alert(1)',
      }),
    ).toThrow(/ctaUrl/);
    expect(() =>
      HeroCarouselSlideDtoSchema.parse({
        slotId: 'slot-open-redirect',
        headlineVi: 'Redirect Test',
        secondaryCtaUrl: '//evil.example/phish',
      }),
    ).toThrow(/ctaUrl/);

    const trending = TrendingShowcaseItemDtoSchema.parse({
      rankNumber: 1,
      productId: 'prod-coolmax-01',
      slug: 'ao-thun-nam-coolmax-co-tron',
      name: 'Áo Thun Nam Coolmax Cổ Tròn',
      brandName: 'TryVibe Fashion Store',
      imageUrl: '/products/ao-thun-nam-coolmax-co-tron-1.webp',
      secondaryImageUrl: '/products/ao-thun-nam-coolmax-co-tron-2.webp',
      basePriceVnd: 197_000,
      salePriceVnd: 158_000,
      discountPct: 20,
      availableQty: 42,
      campaignId: 'cmp-01',
      categoryPill: 'Áo Thun Nam',
      isOnSale: true,
      tryonEnabled: true,
      defaultSkuId: 'sku-coolmax-l',
    });

    const baseSlot = HeroStageSlotSchema.parse({
      id: 'slot-fallback',
      slotKind: HeroSlotKind.DEFAULT_FALLBACK,
      headlineVi: 'TryVibe Men — Phom F1–F5',
      status: HeroSlotStatus.ACTIVE,
      createdAt: '2026-12-25T00:00:00.000Z',
      updatedAt: '2026-12-25T00:00:00.000Z',
    });

    const homeStage = HomeStageResponseDtoSchema.parse({
      resolvedAt: '2026-12-25T10:00:00.000Z',
      nearestTransitionAt: '2026-12-31T23:59:59.000Z',
      activeSlot: baseSlot,
      fallbackSlot: baseSlot,
      activeSlides: [slide],
      trendingShowcaseItems: [trending],
    });
    expect(homeStage.autoSlideIntervalMs).toBe(5000);
    expect(homeStage.activeSlides).toHaveLength(1);
    expect(homeStage.trendingShowcaseItems[0]?.rankNumber).toBe(1);
  });
});
