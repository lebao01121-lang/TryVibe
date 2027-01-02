import {
  HERO_AUTO_SLIDE_DEFAULT_MS,
  HERO_AUTO_SLIDE_MAX_MS,
  HERO_AUTO_SLIDE_MIN_MS,
  HeroDisplayMode,
  TryOnGarmentCategory,
  foldVietnamese,
  resolveYaMeTryOnCategory,
  type CampaignHero,
  type CampaignLiveHighlightsDto,
  type HeroCarouselSlideDto,
  type HomeStageResponse,
  type ProductSpuDto,
  type ShowcasePromotedProductDto,
  type TrendingShowcaseItemDto,
} from '@atelier/contracts';
import { sanitizeSafeCtaUrl } from '@/lib/auth-gate';
import type { StorefrontHeroView } from '@/lib/bootstrap';
import {
  buildFlashSaleLookup,
  findFlashSaleForProduct,
  getPrimaryVariantImage,
  isObsoleteDemoAssetUrl,
  resolveYaMeCampaignBannerUrl,
  type ActiveFlashSaleEventView,
  type StorefrontCampaignView,
} from '@/lib/catalog-data';
import { normalizeMediaUrl } from '@/lib/media-url';

export const DEFAULT_CAMPAIGN_FALLBACK_WEBP = '/campaigns/hero-left-mo-ban.webp';
export const DEFAULT_PRODUCT_FALLBACK_WEBP =
  '/products/ao-thun-nam-coolmax-co-tron-1.webp';

export function resolveSafeAtelierMediaSrc(
  src: string | null | undefined,
  fallbackSrc: string,
): string {
  const normalized = normalizeMediaUrl(src);
  if (normalized && !isObsoleteDemoAssetUrl(normalized)) {
    return normalized;
  }
  const normalizedFallback = normalizeMediaUrl(fallbackSrc);
  return normalizedFallback && !isObsoleteDemoAssetUrl(normalizedFallback)
    ? normalizedFallback
    : DEFAULT_CAMPAIGN_FALLBACK_WEBP;
}

export type ShowcasePillKey =
  | 'ALL'
  | 'FLASH_SALE'
  | 'NEW_COLLECTION'
  | 'BRAND_LINE'
  | 'VIP_OFFER';

export interface ShowcaseCategoryPillOption {
  readonly key: ShowcasePillKey;
  readonly label: string;
}

export const SHOWCASE_CATEGORY_PILLS: readonly ShowcaseCategoryPillOption[] = [
  { key: 'ALL', label: 'Tất cả Đang Diễn Ra' },
  { key: 'FLASH_SALE', label: '⚡ Flash Sale' },
  { key: 'NEW_COLLECTION', label: 'Bộ Sưu Tập Mới' },
  { key: 'BRAND_LINE', label: 'Dòng Sản Phẩm Thương Hiệu' },
  { key: 'VIP_OFFER', label: 'Ưu Đãi VIP' },
] as const;

export function clampAutoSlideIntervalMs(raw?: number | null): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return HERO_AUTO_SLIDE_DEFAULT_MS;
  }
  return Math.min(
    HERO_AUTO_SLIDE_MAX_MS,
    Math.max(HERO_AUTO_SLIDE_MIN_MS, Math.round(raw)),
  );
}

export function classifySlidePillKey(
  slide: Pick<
    HeroCarouselSlideDto,
    'categoryPillLabel' | 'badgeLabel' | 'headlineVi' | 'brandSlug' | 'lineSlug'
  >,
): Exclude<ShowcasePillKey, 'ALL'> {
  const probe = foldVietnamese(
    `${slide.categoryPillLabel ?? ''} ${slide.badgeLabel ?? ''} ${slide.headlineVi ?? ''}`,
  );
  if (/flash|⚡|gio vang|deal soc/.test(probe)) return 'FLASH_SALE';
  if (/vip|sinh nhat|hoan tien|5%|15%/.test(probe)) return 'VIP_OFFER';
  if (
    /thuong hieu|dong san pham|seventy|ceo|non branded|y2010/.test(probe) ||
    Boolean(slide.brandSlug && slide.lineSlug)
  ) {
    return 'BRAND_LINE';
  }
  return 'NEW_COLLECTION';
}

export function isSlideActiveAt(
  slide: Pick<HeroCarouselSlideDto, 'startsAt' | 'endsAt'>,
  nowMs: number | null | undefined,
  isPreview = false,
): boolean {
  if (nowMs == null) return true;
  if (slide.endsAt) {
    const endMs = Date.parse(slide.endsAt);
    if (Number.isFinite(endMs) && nowMs >= endMs) {
      return false;
    }
  }
  if (!isPreview && slide.startsAt) {
    const startMs = Date.parse(slide.startsAt);
    if (Number.isFinite(startMs) && nowMs < startMs) {
      return false;
    }
  }
  return true;
}

export function formatCountdownHhMmSs(
  endsAt: string | null | undefined,
  nowMs: number | null | undefined,
): string | null {
  if (!endsAt || nowMs == null) return null;
  const endMs = Date.parse(endsAt);
  if (!Number.isFinite(endMs) || endMs <= nowMs) return null;
  const totalSec = Math.max(0, Math.floor((endMs - nowMs) / 1000));
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `CÒN ${pad(hours)}:${pad(mins)}:${pad(secs)}`;
}

function isProductVtonAllowed(p: ProductSpuDto): boolean {
  if (p.tryonGarmentCategory === TryOnGarmentCategory.NONE) return false;
  const cat = resolveYaMeTryOnCategory(
    `${p.categorySlug ?? ''} ${p.categoryName ?? ''} ${p.slug} ${p.name}`,
  );
  return cat !== TryOnGarmentCategory.NONE && Boolean(p.isTryonEnabled);
}

function estimateAvailableQty(p: ProductSpuDto): number {
  let sum = 0;
  let foundNumeric = false;
  for (const v of p.variants ?? []) {
    for (const s of v.skus ?? []) {
      const q = (s as { availableQty?: unknown }).availableQty;
      if (typeof q === 'number' && Number.isFinite(q)) {
        foundNumeric = true;
        sum += Math.max(0, q);
      } else if (s.inStock) {
        sum += 5;
      }
    }
  }
  if (foundNumeric) return sum;
  return p.stockStatusSummary === 'OUT_OF_STOCK' ? 0 : Math.max(sum, 1);
}

export function toPromotedProductDto(
  product: ProductSpuDto,
  flashPriceOverride?: number,
): ShowcasePromotedProductDto {
  const firstVar = product.variants?.[0];
  const inStockSku =
    firstVar?.skus.find((s) => s.inStock) ?? firstVar?.skus?.[0];
  const basePrice = Math.max(
    inStockSku?.basePriceVnd ?? product.minPriceVnd,
    product.minPriceVnd,
  );
  const rawSale =
    flashPriceOverride ??
    (inStockSku?.salePriceVnd && inStockSku.salePriceVnd > 0
      ? Math.min(inStockSku.salePriceVnd, product.minPriceVnd)
      : product.minPriceVnd);
  const discountPct =
    basePrice > rawSale
      ? Math.round(((basePrice - rawSale) / basePrice) * 100)
      : 0;
  const { lookbookUrl } = getPrimaryVariantImage(product, 0);
  const secondary =
    firstVar?.rackBackUrl && !isObsoleteDemoAssetUrl(firstVar.rackBackUrl)
      ? normalizeMediaUrl(firstVar.rackBackUrl)
      : `/products/${product.slug}-2.webp`;

  return {
    productId: product.id,
    slug: product.slug,
    name: product.name,
    imageUrl:
      normalizeMediaUrl(lookbookUrl) || `/products/${product.slug}-1.webp`,
    secondaryImageUrl: secondary,
    basePriceVnd: basePrice,
    salePriceVnd: rawSale,
    discountPct,
    availableQty: estimateAvailableQty(product),
    tryonEnabled: isProductVtonAllowed(product),
    defaultSkuId: inStockSku?.id ?? null,
    defaultSize: inStockSku?.sizeCode ?? null,
  };
}

export function resolveSlideLiveHighlights(
  slide: HeroCarouselSlideDto,
  nowMs: number | null | undefined,
): CampaignLiveHighlightsDto {
  if (slide.liveHighlights) {
    const countdown = formatCountdownHhMmSs(
      slide.liveHighlights.endsAt ?? slide.endsAt,
      nowMs,
    );
    return {
      ...slide.liveHighlights,
      statusLabel: countdown || slide.liveHighlights.statusLabel || 'Đang mở bán',
    };
  }
  const inStockCount = slide.promotedProducts.filter(
    (p) => p.availableQty > 0,
  ).length;
  const maxPct = slide.promotedProducts.reduce(
    (acc, p) => Math.max(acc, p.discountPct),
    20,
  );
  const countdown = formatCountdownHhMmSs(slide.endsAt, nowMs);
  return {
    discountLabel: `Ưu đãi tới -${maxPct}%`,
    maxDiscountPct: maxPct,
    inStockDesignCount: inStockCount,
    voucherCode: null,
    remainingQuota: null,
    endsAt: slide.endsAt,
    statusLabel: countdown || 'Đang diễn ra · Freeship từ 50K',
  };
}

function sanitizeSlideDto(
  slide: HeroCarouselSlideDto,
  fallbackProducts: readonly ShowcasePromotedProductDto[],
): HeroCarouselSlideDto {
  const defaultCta =
    slide.brandSlug && slide.lineSlug
      ? `/thuong-hieu/${encodeURIComponent(slide.brandSlug)}/${encodeURIComponent(slide.lineSlug)}`
      : slide.campaignSlug
        ? `/khuyen-mai/${encodeURIComponent(slide.campaignSlug)}`
        : '/khuyen-mai';
  const poster = normalizeMediaUrl(slide.posterImageUrl);
  return {
    ...slide,
    headlineVi: slide.headlineVi.normalize('NFC'),
    posterImageUrl:
      poster && !isObsoleteDemoAssetUrl(poster)
        ? poster
        : '/campaigns/hero-left-mo-ban.webp',
    primaryCtaUrl: sanitizeSafeCtaUrl(slide.primaryCtaUrl, defaultCta),
    secondaryCtaUrl: slide.secondaryCtaUrl
      ? sanitizeSafeCtaUrl(slide.secondaryCtaUrl, '/phoi-do')
      : '/phoi-do',
    autoSlideIntervalMs: clampAutoSlideIntervalMs(slide.autoSlideIntervalMs),
    promotedProducts:
      slide.promotedProducts.length > 0
        ? slide.promotedProducts
        : fallbackProducts.slice(0, 4),
  };
}

function buildSynthesizedSlides(options: {
  initialStage: HomeStageResponse | null;
  fallbackHero?: StorefrontHeroView | CampaignHero | null;
  campaigns: readonly StorefrontCampaignView[];
  flashSales: readonly ActiveFlashSaleEventView[];
  promotedPool: readonly ShowcasePromotedProductDto[];
}): HeroCarouselSlideDto[] {
  const { initialStage, fallbackHero, campaigns, flashSales, promotedPool } =
    options;
  const out: HeroCarouselSlideDto[] = [];
  const activeFlash = flashSales[0];
  const promotedInStockCount = promotedPool.filter(
    (p) => p.availableQty > 0,
  ).length;
  const promotedSlice2to6InStockCount = promotedPool
    .slice(2, 6)
    .filter((p) => p.availableQty > 0).length;

  if (activeFlash) {
    const flashInStockCount = activeFlash.items.filter(
      (it) => it.flashQuota - it.soldQty > 0,
    ).length;
    const totalRemaining = activeFlash.items.reduce(
      (sum, it) => sum + Math.max(0, it.flashQuota - it.soldQty),
      0,
    );
    out.push({
      slotId: `synth-flash-${activeFlash.id}`,
      campaignId: activeFlash.campaignId ?? activeFlash.id,
      campaignSlug: activeFlash.slug ?? null,
      displayMode: HeroDisplayMode.CAROUSEL_SLIDE,
      priority: 100,
      categoryPillLabel: '⚡ Flash Sale',
      badgeLabel: '⚡ FLASH SALE GIỚI HẠN',
      headlineVi: activeFlash.title || 'Flash Sale Khung Giờ Vàng Đồ Nam',
      subheadlineVi: 'Săn thiết kế Nam giảm sâu theo khung giờ · Freeship từ 50.000₫',
      posterImageUrl: '/campaigns/promo-flash-sale.webp',
      videoWebmUrl: null,
      videoMp4Url: null,
      primaryCtaLabel: '▶ Săn Sale ngay',
      primaryCtaUrl: '/khuyen-mai',
      secondaryCtaLabel: '✦ Thử đồ AI',
      secondaryCtaUrl: '/thu-do-ai',
      startsAt: activeFlash.startsAt,
      endsAt: activeFlash.endsAt,
      autoSlideIntervalMs: HERO_AUTO_SLIDE_DEFAULT_MS,
      brandSlug: null,
      lineSlug: null,
      liveHighlights: {
        discountLabel: 'Ưu đãi Flash Sale tới -50%',
        maxDiscountPct: 50,
        inStockDesignCount:
          activeFlash.items.length > 0 ? flashInStockCount : promotedInStockCount,
        voucherCode: null,
        remainingQuota: totalRemaining > 0 ? totalRemaining : null,
        endsAt: activeFlash.endsAt,
        statusLabel: 'Suất giới hạn thời gian thực',
      },
      promotedProducts: promotedPool.slice(0, 4),
    });
  }

  for (let i = 0; i < Math.min(3, campaigns.length); i += 1) {
    const camp = campaigns[i]!;
    const isFlash = (camp.type || camp.campaignType) === 'FLASH_SALE';
    const isVip = (camp.type || camp.campaignType) === 'VIP_PRIVATE';
    out.push({
      slotId: `synth-camp-${camp.id}`,
      campaignId: camp.id,
      campaignSlug: camp.slug,
      campaignName: camp.name,
      displayMode: HeroDisplayMode.CAROUSEL_SLIDE,
      priority: 90 - i * 10,
      categoryPillLabel: isFlash
        ? '⚡ Flash Sale'
        : isVip
          ? 'Ưu Đãi VIP'
          : 'Bộ Sưu Tập Mới',
      badgeLabel: isFlash
        ? '⚡ FLASH SALE'
        : isVip
          ? '✦ ĐẶC QUYỀN VIP 5%–15%'
          : '✦ MỞ BÁN MỚI -20%',
      headlineVi: camp.name,
      subheadlineVi:
        camp.subtitle ||
        camp.description ||
        'Phom chuẩn Nam giới Việt F1–F5 · Freeship toàn quốc từ 50.000₫',
      posterImageUrl: resolveYaMeCampaignBannerUrl(camp),
      videoWebmUrl: null,
      videoMp4Url: null,
      primaryCtaLabel: camp.ctaLabel || '▶ Khám phá ngay',
      primaryCtaUrl: `/khuyen-mai/${encodeURIComponent(camp.slug)}`,
      secondaryCtaLabel: '✦ Thử đồ AI',
      secondaryCtaUrl: '/thu-do-ai',
      startsAt: camp.startsAt ?? null,
      endsAt: camp.endsAt ?? null,
      autoSlideIntervalMs: HERO_AUTO_SLIDE_DEFAULT_MS,
      brandSlug: null,
      lineSlug: null,
      liveHighlights: null,
      promotedProducts: promotedPool.slice(0, 4),
    });
  }

  if (out.length === 0) {
    const slot = initialStage?.activeSlot ?? initialStage?.fallbackSlot ?? null;
    const poster =
      normalizeMediaUrl(slot?.posterImageUrl) ||
      normalizeMediaUrl(fallbackHero?.posterUrl) ||
      '/campaigns/hero-left-mo-ban.webp';
    out.push(
      {
        slotId: slot?.id || 'default-mens-launch',
        campaignId: slot?.campaignId ?? null,
        displayMode: HeroDisplayMode.CAROUSEL_SLIDE,
        priority: 80,
        categoryPillLabel: 'Bộ Sưu Tập Mới',
        badgeLabel: '✦ MỞ BÁN ĐỒ NAM MỚI -20%',
        headlineVi:
          slot?.headlineVi ||
          fallbackHero?.title ||
          'Thời Trang & Phụ Kiện Nam Tối Giản Phom F1–F5',
        subheadlineVi:
          slot?.subheadlineVi ||
          fallbackHero?.lead ||
          'Áo thun Coolmax, Sơ mi chống nhăn, Jeans 29–36, Giày 39–45 & Nước hoa EDP.',
        posterImageUrl: poster,
        videoWebmUrl: normalizeMediaUrl(fallbackHero?.videoWebmUrl),
        videoMp4Url: normalizeMediaUrl(fallbackHero?.videoMp4Url),
        primaryCtaLabel: '▶ Khám phá ngay',
        primaryCtaUrl: slot?.primaryCtaUrl || '/khuyen-mai',
        secondaryCtaLabel: '✦ Thử đồ AI',
        secondaryCtaUrl: '/thu-do-ai',
        startsAt: slot?.startsAt ?? null,
        endsAt: slot?.endsAt ?? null,
        autoSlideIntervalMs: clampAutoSlideIntervalMs(slot?.autoSlideIntervalMs),
        brandSlug: slot?.targetBrandSlug ?? 'tryvibe-men',
        lineSlug: slot?.targetProductLineSlug ?? null,
        liveHighlights: {
          discountLabel: 'Mở bán mới giảm -20%',
          maxDiscountPct: 20,
          inStockDesignCount: promotedInStockCount,
          voucherCode: null,
          remainingQuota: null,
          endsAt: slot?.endsAt ?? null,
          statusLabel: 'Freeship 100% từ 50.000₫',
        },
        promotedProducts: promotedPool.slice(0, 4),
      },
      {
        slotId: 'default-seventy-seven-line',
        campaignId: null,
        displayMode: HeroDisplayMode.CAROUSEL_SLIDE,
        priority: 70,
        categoryPillLabel: 'Dòng Sản Phẩm Thương Hiệu',
        badgeLabel: '✦ TRYVIBE MEN · SEVENTY SEVEN',
        headlineVi: 'Dòng Thiết Kế Seventy Seven & Phối Đồ 3D Nam',
        subheadlineVi: 'Hệ phom F1–F5 trẻ trung, phối trọn bộ Áo · Quần · Giày · Phụ kiện.',
        posterImageUrl: '/campaigns/line-seventy-seven.webp',
        videoWebmUrl: null,
        videoMp4Url: null,
        primaryCtaLabel: '▶ Khám phá dòng',
        primaryCtaUrl: '/bo-suu-tap?dong=seventy-seven',
        secondaryCtaLabel: '✦ Thử đồ AI',
        secondaryCtaUrl: '/phoi-do',
        startsAt: null,
        endsAt: null,
        autoSlideIntervalMs: HERO_AUTO_SLIDE_DEFAULT_MS,
        brandSlug: 'tryvibe-men',
        lineSlug: 'seventy-seven',
        liveHighlights: {
          discountLabel: 'Giảm mặc định -5% + Combo 3/5',
          maxDiscountPct: 20,
          inStockDesignCount:
            promotedPool.length > 2
              ? promotedSlice2to6InStockCount
              : promotedInStockCount,
          voucherCode: null,
          remainingQuota: null,
          endsAt: null,
          statusLabel: 'Bảo hành đường may 365 ngày',
        },
        promotedProducts: promotedPool.slice(2, 6),
      },
      {
        slotId: 'default-vip-privilege',
        campaignId: null,
        displayMode: HeroDisplayMode.CAROUSEL_SLIDE,
        priority: 60,
        categoryPillLabel: 'Ưu Đãi VIP',
        badgeLabel: '✦ ĐẶC QUYỀN THẺ VIP 5%–15%',
        headlineVi: 'Chiết Khấu VIP Trọn Đời 5%–15% & Ví Ưu Đãi',
        subheadlineVi: 'Tích lũy không tụt hạng chiết khấu · Đổi size 14 ngày toàn hệ thống.',
        posterImageUrl: '/campaigns/hero-right-phoi-do-vip.webp',
        videoWebmUrl: null,
        videoMp4Url: null,
        primaryCtaLabel: '▶ Mở Ví Ưu Đãi VIP',
        primaryCtaUrl: '/vip',
        secondaryCtaLabel: '✦ Thử đồ AI',
        secondaryCtaUrl: '/thu-do-ai',
        startsAt: null,
        endsAt: null,
        autoSlideIntervalMs: HERO_AUTO_SLIDE_DEFAULT_MS,
        brandSlug: null,
        lineSlug: null,
        liveHighlights: {
          discountLabel: 'Chiết khấu VIP -5% .. -15%',
          maxDiscountPct: 15,
          inStockDesignCount: promotedInStockCount,
          voucherCode: null,
          remainingQuota: null,
          endsAt: null,
          statusLabel: 'Giữ mẫu 0₫ tại 16 cửa hàng',
        },
        promotedProducts: promotedPool.slice(0, 4),
      },
    );
  }

  return out;
}

export interface ResolveShowcaseSlidesParams {
  initialStage?: HomeStageResponse | null;
  fallbackHero?: StorefrontHeroView | CampaignHero | null;
  campaigns?: readonly StorefrontCampaignView[];
  flashSales?: readonly ActiveFlashSaleEventView[];
  products?: readonly ProductSpuDto[];
  nowMs?: number | null;
}

export function resolveActiveShowcaseSlides(
  params: ResolveShowcaseSlidesParams,
): HeroCarouselSlideDto[] {
  const {
    initialStage = null,
    fallbackHero = null,
    campaigns = [],
    flashSales = [],
    products = [],
  } = params;
  const nowMs = params.nowMs === undefined ? Date.now() : params.nowMs;

  const flashLookup = buildFlashSaleLookup([...flashSales]);
  const promotedPool = products.slice(0, 12).map((p) => {
    const fl = findFlashSaleForProduct(p, flashLookup);
    return toPromotedProductDto(p, fl?.flashPriceVnd);
  });

  const isPreview = Boolean(initialStage?.isPreview);
  const stageSlides = initialStage?.activeSlides ?? [];

  const baseCandidates =
    stageSlides.length > 0
      ? stageSlides
      : buildSynthesizedSlides({
          initialStage,
          fallbackHero,
          campaigns,
          flashSales,
          promotedPool,
        });

  const liveFiltered = baseCandidates
    .filter((slide) => isSlideActiveAt(slide, nowMs, isPreview))
    .map((slide) => sanitizeSlideDto(slide, promotedPool));

  const sorted = [...liveFiltered].sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    const aEnd = a.endsAt ? Date.parse(a.endsAt) : Number.POSITIVE_INFINITY;
    const bEnd = b.endsAt ? Date.parse(b.endsAt) : Number.POSITIVE_INFINITY;
    return aEnd - bEnd;
  });

  if (sorted.length > 0) {
    if (sorted[0]!.displayMode === HeroDisplayMode.EXCLUSIVE_TAKEOVER) {
      return [sorted[0]!];
    }
    return sorted;
  }

  const fallbackSlot = initialStage?.fallbackSlot;
  return [
    sanitizeSlideDto(
      {
        slotId: fallbackSlot?.id || 'fallback-default-slot',
        campaignId: null,
        displayMode: HeroDisplayMode.EXCLUSIVE_TAKEOVER,
        priority: 0,
        categoryPillLabel: 'Bộ Sưu Tập Mới',
        badgeLabel: '✦ TRYVIBE MEN',
        headlineVi:
          fallbackSlot?.headlineVi ||
          fallbackHero?.title ||
          'Thời Trang & Phụ Kiện Nam Tối Giản',
        subheadlineVi:
          fallbackSlot?.subheadlineVi ||
          fallbackHero?.lead ||
          'Hệ phom F1–F5 · Quần 29–36 · Giày 39–45 · Freeship từ 50.000₫',
        posterImageUrl:
          normalizeMediaUrl(fallbackSlot?.posterImageUrl) ||
          '/campaigns/hero-left-mo-ban.webp',
        videoWebmUrl: null,
        videoMp4Url: null,
        primaryCtaLabel: '▶ Khám phá ngay',
        primaryCtaUrl: '/bo-suu-tap',
        secondaryCtaLabel: '✦ Thử đồ AI',
        secondaryCtaUrl: '/thu-do-ai',
        startsAt: null,
        endsAt: null,
        autoSlideIntervalMs: HERO_AUTO_SLIDE_DEFAULT_MS,
        brandSlug: null,
        lineSlug: null,
        liveHighlights: null,
        promotedProducts: promotedPool.slice(0, 4),
      },
      promotedPool,
    ),
  ];
}

export interface PeekCardDescriptor {
  readonly slide: HeroCarouselSlideDto;
  readonly targetIndex: number;
  readonly cloneKey: string;
}

export interface CenterPeekLayoutState {
  readonly mode: 'empty' | 'single' | 'dual-clone' | 'multi';
  readonly activeIndex: number;
  readonly center: HeroCarouselSlideDto | null;
  readonly leftPeek: PeekCardDescriptor | null;
  readonly rightPeek: PeekCardDescriptor | null;
  readonly autoSlideEnabled: boolean;
}

export function computeCenterPeekSlots(
  slides: readonly HeroCarouselSlideDto[],
  rawActiveIndex: number,
): CenterPeekLayoutState {
  const count = slides.length;
  if (count === 0) {
    return {
      mode: 'empty',
      activeIndex: 0,
      center: null,
      leftPeek: null,
      rightPeek: null,
      autoSlideEnabled: false,
    };
  }
  const safeIdx = ((rawActiveIndex % count) + count) % count;
  const center = slides[safeIdx]!;

  if (count === 1 || center.displayMode === HeroDisplayMode.EXCLUSIVE_TAKEOVER) {
    return {
      mode: 'single',
      activeIndex: safeIdx,
      center,
      leftPeek: null,
      rightPeek: null,
      autoSlideEnabled: false,
    };
  }

  if (count === 2) {
    const otherIdx = safeIdx === 0 ? 1 : 0;
    const other = slides[otherIdx]!;
    return {
      mode: 'dual-clone',
      activeIndex: safeIdx,
      center,
      leftPeek: {
        slide: other,
        targetIndex: otherIdx,
        cloneKey: `dual-left-${other.slotId}`,
      },
      rightPeek: {
        slide: other,
        targetIndex: otherIdx,
        cloneKey: `dual-right-${other.slotId}`,
      },
      autoSlideEnabled: true,
    };
  }

  const prevIdx = (safeIdx - 1 + count) % count;
  const nextIdx = (safeIdx + 1) % count;
  return {
    mode: 'multi',
    activeIndex: safeIdx,
    center,
    leftPeek: {
      slide: slides[prevIdx]!,
      targetIndex: prevIdx,
      cloneKey: `left-${slides[prevIdx]!.slotId}`,
    },
    rightPeek: {
      slide: slides[nextIdx]!,
      targetIndex: nextIdx,
      cloneKey: `right-${slides[nextIdx]!.slotId}`,
    },
    autoSlideEnabled: true,
  };
}

export interface CarouselPauseFlags {
  hovered: boolean;
  dragging: boolean;
  filmstripOpen: boolean;
  documentHidden: boolean;
  reducedMotion: boolean;
}

export interface CarouselTimerController {
  getIndex: () => number;
  isPaused: () => boolean;
  isAutoSlideActive: () => boolean;
  setIndex: (nextIndex: number) => void;
  next: () => void;
  prev: () => void;
  setPauseFlag: (key: keyof CarouselPauseFlags, value: boolean) => void;
  configure: (config: {
    slideCount: number;
    autoSlideEnabled: boolean;
    intervalMs?: number | null;
  }) => void;
  dispose: () => void;
}

export function createCarouselTimerController(options: {
  slideCount: number;
  autoSlideEnabled: boolean;
  intervalMs?: number | null;
  initialIndex?: number;
  onIndexChange?: (nextIndex: number) => void;
}): CarouselTimerController {
  let slideCount = Math.max(0, options.slideCount);
  let autoSlideEnabled = options.autoSlideEnabled && slideCount > 1;
  let intervalMs = clampAutoSlideIntervalMs(options.intervalMs);
  let activeIndex =
    slideCount > 0
      ? ((options.initialIndex ?? 0) % slideCount + slideCount) % slideCount
      : 0;
  let timerHandle: ReturnType<typeof setTimeout> | null = null;

  const flags: CarouselPauseFlags = {
    hovered: false,
    dragging: false,
    filmstripOpen: false,
    documentHidden: false,
    reducedMotion: false,
  };

  const clearTimer = () => {
    if (timerHandle !== null) {
      clearTimeout(timerHandle);
      timerHandle = null;
    }
  };

  const isPaused = () =>
    flags.hovered ||
    flags.dragging ||
    flags.filmstripOpen ||
    flags.documentHidden ||
    flags.reducedMotion;

  const scheduleNext = () => {
    clearTimer();
    if (!autoSlideEnabled || slideCount <= 1 || isPaused()) return;
    timerHandle = setTimeout(() => {
      timerHandle = null;
      if (!autoSlideEnabled || slideCount <= 1 || isPaused()) return;
      activeIndex = (activeIndex + 1) % slideCount;
      options.onIndexChange?.(activeIndex);
      scheduleNext();
    }, intervalMs);
  };

  scheduleNext();

  return {
    getIndex: () => activeIndex,
    isPaused,
    isAutoSlideActive: () => autoSlideEnabled && slideCount > 1 && !isPaused(),
    setIndex: (nextIndex: number) => {
      if (slideCount <= 0) {
        activeIndex = 0;
        clearTimer();
        return;
      }
      activeIndex = ((nextIndex % slideCount) + slideCount) % slideCount;
      options.onIndexChange?.(activeIndex);
      scheduleNext();
    },
    next: () => {
      if (slideCount <= 1) return;
      activeIndex = (activeIndex + 1) % slideCount;
      options.onIndexChange?.(activeIndex);
      scheduleNext();
    },
    prev: () => {
      if (slideCount <= 1) return;
      activeIndex = (activeIndex - 1 + slideCount) % slideCount;
      options.onIndexChange?.(activeIndex);
      scheduleNext();
    },
    setPauseFlag: (key, value) => {
      if (flags[key] === value) return;
      flags[key] = value;
      scheduleNext();
    },
    configure: (next) => {
      slideCount = Math.max(0, next.slideCount);
      autoSlideEnabled = next.autoSlideEnabled && slideCount > 1;
      intervalMs = clampAutoSlideIntervalMs(next.intervalMs);
      if (slideCount === 0) {
        activeIndex = 0;
      } else if (activeIndex >= slideCount) {
        activeIndex = activeIndex % slideCount;
        options.onIndexChange?.(activeIndex);
      }
      scheduleNext();
    },
    dispose: clearTimer,
  };
}

export function resolveTrendingShowcaseItems(params: {
  initialStage?: HomeStageResponse | null;
  products?: readonly ProductSpuDto[];
  flashSales?: readonly ActiveFlashSaleEventView[];
  limit?: number;
}): TrendingShowcaseItemDto[] {
  const {
    initialStage = null,
    products = [],
    flashSales = [],
    limit = 10,
  } = params;

  const stageItems = initialStage?.trendingShowcaseItems ?? [];
  if (stageItems.length > 0) {
    return [...stageItems]
      .sort((a, b) => {
        const aIn = a.availableQty > 0 ? 1 : 0;
        const bIn = b.availableQty > 0 ? 1 : 0;
        if (bIn !== aIn) return bIn - aIn;
        return a.rankNumber - b.rankNumber;
      })
      .slice(0, limit)
      .map((item, idx) => ({
        ...item,
        rankNumber: idx + 1,
        imageUrl:
          normalizeMediaUrl(item.imageUrl) || `/products/${item.slug}-1.webp`,
        secondaryImageUrl:
          normalizeMediaUrl(item.secondaryImageUrl) ||
          `/products/${item.slug}-2.webp`,
      }));
  }

  const flashLookup = buildFlashSaleLookup([...flashSales]);
  const derived = products.map((product) => {
    const fl = findFlashSaleForProduct(product, flashLookup);
    const dto = toPromotedProductDto(product, fl?.flashPriceVnd);
    const isFlash = Boolean(fl || product.flashSale);
    const pill: string = isFlash
      ? '⚡ Flash Sale'
      : product.productLineSlug
        ? 'Dòng Sản Phẩm Thương Hiệu'
        : dto.discountPct >= 18
          ? 'Bộ Sưu Tập Mới'
          : 'Ưu Đãi VIP';
    return {
      productId: dto.productId,
      slug: dto.slug,
      name: dto.name,
      brandName: product.brandName || 'TryVibe Men',
      imageUrl: dto.imageUrl,
      secondaryImageUrl: dto.secondaryImageUrl ?? null,
      basePriceVnd: dto.basePriceVnd,
      salePriceVnd: dto.salePriceVnd,
      discountPct: dto.discountPct,
      availableQty: dto.availableQty,
      campaignId: fl?.flashSaleId ?? null,
      categoryPill: pill,
      isOnSale: isFlash || dto.discountPct > 0,
      tryonEnabled: dto.tryonEnabled,
      defaultSkuId: dto.defaultSkuId ?? null,
      defaultSize: dto.defaultSize ?? null,
    };
  });

  derived.sort((a, b) => {
    const aIn = a.availableQty > 0 ? 1 : 0;
    const bIn = b.availableQty > 0 ? 1 : 0;
    if (bIn !== aIn) return bIn - aIn;
    if (Number(b.isOnSale) !== Number(a.isOnSale)) {
      return Number(b.isOnSale) - Number(a.isOnSale);
    }
    return b.discountPct - a.discountPct;
  });

  return derived.slice(0, limit).map((item, idx) => ({
    ...item,
    rankNumber: idx + 1,
  }));
}

export function filterTrendingItemsByPill(
  items: readonly TrendingShowcaseItemDto[],
  pillKey: ShowcasePillKey,
): TrendingShowcaseItemDto[] {
  if (pillKey === 'ALL') return [...items];
  const matched = items.filter((it) => {
    const probe = foldVietnamese(it.categoryPill);
    if (pillKey === 'FLASH_SALE') return /flash|⚡/.test(probe) || it.discountPct >= 25;
    if (pillKey === 'BRAND_LINE') return /thuong hieu|dong/.test(probe);
    if (pillKey === 'VIP_OFFER') return /vip/.test(probe) || it.discountPct <= 15;
    return /bo suu tap|moi/.test(probe) || it.discountPct >= 15;
  });
  const base = matched.length > 0 ? matched : [...items];
  return base.map((it, idx) => ({ ...it, rankNumber: idx + 1 }));
}
