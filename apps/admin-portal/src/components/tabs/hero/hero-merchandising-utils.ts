import {
  formatDateTimeVi,
  formatVnd,
  slugifyVi,
} from '@/lib/admin-format';

export { slugifyVi };

import {
  BrandProductLineStatus,
  BrandType,
  CopyrightReadinessStatus,
  HERO_AUTO_SLIDE_DEFAULT_MS,
  HERO_AUTO_SLIDE_MAX_MS,
  HERO_AUTO_SLIDE_MIN_MS,
  HeroDisplayMode,
  HeroSlotKind,
  HeroSlotStatus,
  HeroTargetScope,
  normalizeHeroDisplayMode,
  type HeroFeaturedLineItem,
  type HeroStageMetricsSummary,
  type HeroStageSlotDto,
  type HomeStageResponse,
  type ProductLineMerchandisingReadinessDto,
} from '@atelier/contracts';

export interface HeroFeaturedLineItemDraft {
  productId: string;
  sortOrder: number;
  cueStartSec: string;
  cueEndSec: string;
  highlightNoteVi: string;
}

export interface HeroPublishGuardInput {
  targetScope: HeroTargetScope;
  status: HeroSlotStatus;
  readiness: ProductLineMerchandisingReadinessDto | null;
}

export interface HeroPublishGuardResult {
  isLiveOrScheduled: boolean;
  isCopyrightExpired: boolean;
  isPublishBlocked: boolean;
  blockReasonVi: string | null;
  stockWarningVi: string | null;
  copyrightWarningVi: string | null;
  extraWarnings: string[];
}

export interface FeaturedLineCueValidationResult {
  hasError: boolean;
  errorsByProductId: Record<string, string>;
}

export interface HeroSlotTargetDisplay {
  scopeLabel: string;
  brandName: string | null;
  lineName: string | null;
  canonicalUrl: string | null;
  isBrandLine: boolean;
  filmstripEnabled: boolean;
  tryonCtaEnabled: boolean;
  pinnedCount: number;
}

export const HERO_TARGET_SCOPE_OPTIONS: ReadonlyArray<{
  value: HeroTargetScope;
  labelVi: string;
  badgeVi?: string;
  descriptionVi: string;
}> = [
  {
    value: HeroTargetScope.BRAND_PRODUCT_LINE,
    labelVi: 'Thương hiệu & Dòng sản phẩm',
    badgeVi: 'Khuyên dùng',
    descriptionVi:
      'Gắn trực tiếp Thương hiệu → Dòng sản phẩm, tự đồng bộ URL chuẩn, kiểm chứng kệ hàng & bật khay trượt mẫu trên Video.',
  },
  {
    value: HeroTargetScope.SEASONAL_COLLECTION,
    labelVi: 'Bộ sưu tập Mùa / Dịp mặc',
    descriptionVi:
      'Điều hướng khách tới trang Bộ sưu tập theo Mùa hoặc Dịp mặc (/bo-suu-tap/[slug]).',
  },
  {
    value: HeroTargetScope.FLASH_SALE_CAMPAIGN,
    labelVi: 'Chiến dịch Flash Sale',
    descriptionVi:
      'Điều hướng khách tới trang sự kiện ưu đãi / Flash Sale (/khuyen-mai/[slug]).',
  },
  {
    value: HeroTargetScope.CUSTOM_URL,
    labelVi: 'Đường dẫn tùy chỉnh',
    descriptionVi: 'Tự nhập đường dẫn nút bấm chính theo nhu cầu biên tập riêng.',
  },
];

export const BRAND_TYPE_LABELS: Readonly<Record<BrandType, string>> = {
  [BrandType.IN_HOUSE_ATELIER]: 'Nội bộ Atelier',
  [BrandType.PARTNER_BRAND]: 'Thương hiệu Đối tác',
  [BrandType.LIMITED_COLLAB]: 'Hợp tác Giới hạn (Collab)',
};

export const PRODUCT_LINE_STATUS_LABELS: Readonly<
  Record<BrandProductLineStatus, string>
> = {
  [BrandProductLineStatus.ACTIVE]: 'Đang hoạt động',
  [BrandProductLineStatus.DRAFT]: 'Bản nháp',
  [BrandProductLineStatus.ARCHIVED]: 'Đã lưu trữ',
};

export const COPYRIGHT_STATUS_META: Readonly<
  Record<
    CopyrightReadinessStatus,
    {
      labelVi: string;
      shortLabelVi: string;
      tone: 'emerald' | 'gold' | 'amber' | 'rose';
    }
  >
> = {
  [CopyrightReadinessStatus.VALID]: {
    labelVi: 'Bản quyền hợp lệ',
    shortLabelVi: 'Hợp lệ',
    tone: 'emerald',
  },
  [CopyrightReadinessStatus.IN_HOUSE_EXEMPT]: {
    labelVi: 'Độc quyền nội bộ Atelier',
    shortLabelVi: 'Nội bộ',
    tone: 'gold',
  },
  [CopyrightReadinessStatus.EXPIRING_SOON]: {
    labelVi: 'Bản quyền sắp hết hạn',
    shortLabelVi: 'Sắp hết hạn',
    tone: 'amber',
  },
  [CopyrightReadinessStatus.EXPIRED]: {
    labelVi: 'Bản quyền đã quá hạn',
    shortLabelVi: 'Quá hạn',
    tone: 'rose',
  },
};

export function buildProductLineCode(
  brandSlug: string | null | undefined,
  lineNameVi: string,
): string {
  const brandPrefix = (brandSlug ?? 'TVA')
    .split('-')
    .filter(Boolean)
    .map((part) => part[0] ?? '')
    .join('')
    .toUpperCase()
    .slice(0, 4);
  const slugWords = slugifyVi(lineNameVi)
    .split('-')
    .filter(Boolean)
    .slice(0, 3)
    .join('-')
    .toUpperCase();
  const safeBrand = brandPrefix || 'TVA';
  const safeLine = slugWords || 'LINE';
  return `${safeBrand}-${safeLine}`.slice(0, 48);
}

export function normalizeSlugSegment(raw: string | null | undefined): string {
  if (!raw) return '';
  return slugifyVi(raw.replace(/^\/+|\/+$/g, ''));
}

export function buildCanonicalProductLineUrl(
  brandSlug: string | null | undefined,
  lineSlug: string | null | undefined,
): string {
  const cleanBrand = normalizeSlugSegment(brandSlug);
  const cleanLine = normalizeSlugSegment(lineSlug);
  if (!cleanBrand || !cleanLine) {
    return '/bo-suu-tap';
  }
  return `/thuong-hieu/${cleanBrand}/${cleanLine}`;
}

export function buildCanonicalCollectionUrl(
  collectionSlug: string | null | undefined,
): string {
  const clean = normalizeSlugSegment(collectionSlug);
  if (!clean) return '/bo-suu-tap';
  return `/bo-suu-tap/${clean}`;
}

export function buildCanonicalCampaignUrl(
  campaignSlug: string | null | undefined,
): string {
  const clean = normalizeSlugSegment(campaignSlug);
  if (!clean) return '/khuyen-mai';
  return `/khuyen-mai/${clean}`;
}

export function buildSuggestedLineCtaLabel(
  lineNameVi: string | null | undefined,
): string {
  const trimmed = lineNameVi?.trim() ?? '';
  if (!trimmed) return 'Khám phá Bộ sưu tập';
  if (trimmed.toLowerCase().startsWith('khám phá ')) {
    return trimmed;
  }
  return `Khám phá ${trimmed}`;
}

export function formatVnDateOnly(iso: string | null | undefined): string {
  return formatDateTimeVi(iso, { variant: 'dateOnlyVn' });
}

export function formatVndCompact(amount: number | null | undefined): string {
  return formatVnd(amount);
}

export function evaluateHeroPublishGuard({
  targetScope,
  status,
  readiness,
}: HeroPublishGuardInput): HeroPublishGuardResult {
  const isLiveOrScheduled =
    status === HeroSlotStatus.ACTIVE || status === HeroSlotStatus.SCHEDULED;

  if (targetScope !== HeroTargetScope.BRAND_PRODUCT_LINE || !readiness) {
    return {
      isLiveOrScheduled,
      isCopyrightExpired: false,
      isPublishBlocked: false,
      blockReasonVi: null,
      stockWarningVi: null,
      copyrightWarningVi: null,
      extraWarnings: [],
    };
  }

  const isCopyrightExpired =
    readiness.copyrightStatus === CopyrightReadinessStatus.EXPIRED;
  const isPublishBlocked = isCopyrightExpired && isLiveOrScheduled;

  const expiryText = readiness.ngayHetHan
    ? ` (hết hạn ngày ${formatVnDateOnly(readiness.ngayHetHan)})`
    : '';

  const blockReasonVi = isCopyrightExpired
    ? `Bản quyền dòng sản phẩm này đã quá hạn${expiryText} — không thể phát sóng hoặc lên lịch trên Sân khấu Hero Trang chủ. Vui lòng gia hạn bản quyền tại Danh mục sản phẩm hoặc chuyển trạng thái về Bản nháp / Tạm dừng.`
    : null;

  const stockWarningVi =
    readiness.inStockCount === 0
      ? 'Dòng sản phẩm này hiện tạm hết tồn kho khả dụng — khách bấm vào sẽ chỉ thấy trạng thái Chờ về hàng.'
      : null;

  const copyrightWarningVi =
    readiness.copyrightStatus === CopyrightReadinessStatus.EXPIRING_SOON
      ? `Bản quyền dòng sản phẩm sắp hết hạn${
          typeof readiness.daysUntilExpiry === 'number'
            ? ` (còn ${Math.max(0, readiness.daysUntilExpiry)} ngày)`
            : ''
        }${expiryText}. Hãy chủ động gia hạn để tránh tự động ngừng hiển thị.`
      : null;

  const extraWarnings = Array.isArray(readiness.warnings)
    ? readiness.warnings.filter((w) => typeof w === 'string' && w.trim().length > 0)
    : [];

  return {
    isLiveOrScheduled,
    isCopyrightExpired,
    isPublishBlocked,
    blockReasonVi,
    stockWarningVi,
    copyrightWarningVi,
    extraWarnings,
  };
}

function parseOptionalSeconds(raw: string): {
  valid: boolean;
  value: number | null;
} {
  const trimmed = raw.trim();
  if (!trimmed) return { valid: true, value: null };
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0) {
    return { valid: false, value: null };
  }
  return { valid: true, value: num };
}

export function validateFeaturedLineItemCues(
  items: readonly HeroFeaturedLineItemDraft[],
): FeaturedLineCueValidationResult {
  const errorsByProductId: Record<string, string> = {};

  for (const item of items) {
    const startParsed = parseOptionalSeconds(item.cueStartSec);
    const endParsed = parseOptionalSeconds(item.cueEndSec);

    if (!startParsed.valid) {
      errorsByProductId[item.productId] =
        'Mốc "Từ giây" phải là số lớn hơn hoặc bằng 0.';
      continue;
    }
    if (!endParsed.valid) {
      errorsByProductId[item.productId] =
        'Mốc "Đến giây" phải là số lớn hơn hoặc bằng 0.';
      continue;
    }
    if (
      startParsed.value !== null &&
      endParsed.value !== null &&
      endParsed.value < startParsed.value
    ) {
      errorsByProductId[item.productId] =
        `Mốc "Đến giây" (${endParsed.value}s) phải lớn hơn hoặc bằng "Từ giây" (${startParsed.value}s).`;
    }
  }

  return {
    hasError: Object.keys(errorsByProductId).length > 0,
    errorsByProductId,
  };
}

export function serializeFeaturedLineItems(
  items: readonly HeroFeaturedLineItemDraft[],
): HeroFeaturedLineItem[] {
  return items.map((item, idx) => {
    const startParsed = parseOptionalSeconds(item.cueStartSec);
    const endParsed = parseOptionalSeconds(item.cueEndSec);
    return {
      productId: item.productId,
      sortOrder: idx,
      cueStartSec: startParsed.valid ? startParsed.value : null,
      cueEndSec: endParsed.valid ? endParsed.value : null,
      highlightNoteVi: item.highlightNoteVi.trim() || null,
    };
  });
}

export function toFeaturedLineItemDrafts(
  items: readonly HeroFeaturedLineItem[] | null | undefined,
): HeroFeaturedLineItemDraft[] {
  if (!Array.isArray(items)) return [];
  return [...items]
    .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))
    .map((item, idx) => ({
      productId: item.productId,
      sortOrder: idx,
      cueStartSec:
        typeof item.cueStartSec === 'number' && Number.isFinite(item.cueStartSec)
          ? String(item.cueStartSec)
          : '',
      cueEndSec:
        typeof item.cueEndSec === 'number' && Number.isFinite(item.cueEndSec)
          ? String(item.cueEndSec)
          : '',
      highlightNoteVi: item.highlightNoteVi ?? '',
    }));
}

export function resolveHeroSlotTargetDisplay(
  slot: HeroStageSlotDto,
): HeroSlotTargetDisplay {
  const scope = slot.targetScope ?? HeroTargetScope.BRAND_PRODUCT_LINE;
  const scopeMeta = HERO_TARGET_SCOPE_OPTIONS.find((opt) => opt.value === scope);
  const scopeLabel = scopeMeta?.labelVi ?? 'Thương hiệu & Dòng sản phẩm';

  const isBrandLine =
    scope === HeroTargetScope.BRAND_PRODUCT_LINE &&
    Boolean(slot.targetProductLineId || slot.targetProductLineSlug || slot.targetProductLineName);

  const canonicalUrl = isBrandLine
    ? slot.targetBrandSlug && slot.targetProductLineSlug
      ? buildCanonicalProductLineUrl(
          slot.targetBrandSlug,
          slot.targetProductLineSlug,
        )
      : slot.primaryCtaUrl || null
    : slot.primaryCtaUrl ||
      (scope === HeroTargetScope.SEASONAL_COLLECTION && slot.targetCollectionSlug
        ? buildCanonicalCollectionUrl(slot.targetCollectionSlug)
        : null);

  return {
    scopeLabel,
    brandName: slot.targetBrandName ?? slot.targetBrandSlug ?? null,
    lineName: slot.targetProductLineName ?? slot.targetProductLineSlug ?? null,
    canonicalUrl,
    isBrandLine,
    filmstripEnabled: slot.enableHeroFilmstrip !== false,
    tryonCtaEnabled: slot.enableTryonLineCta !== false,
    pinnedCount: Array.isArray(slot.featuredLineItems)
      ? slot.featuredLineItems.length
      : 0,
  };
}

export function formatHeroMetricsSummary(
  metrics: HeroStageMetricsSummary | null | undefined,
): {
  impressions: number;
  filmstripOpens: number;
  lineCtaClicks: number;
  tryonLaunches: number;
  ctrPct: number;
  ctrLabel: string;
} {
  const impressions = metrics?.impressions ?? 0;
  const filmstripOpens = metrics?.filmstripOpens ?? 0;
  const lineCtaClicks = metrics?.lineCtaClicks ?? 0;
  const tryonLaunches = metrics?.tryonLaunches ?? 0;
  const ctrPct =
    typeof metrics?.ctrPct === 'number' && Number.isFinite(metrics.ctrPct)
      ? metrics.ctrPct
      : impressions > 0
        ? Number((((lineCtaClicks + tryonLaunches) * 100) / impressions).toFixed(2))
        : 0;

  return {
    impressions,
    filmstripOpens,
    lineCtaClicks,
    tryonLaunches,
    ctrPct,
    ctrLabel: `${ctrPct.toFixed(1)}%`,
  };
}

export const HERO_DISPLAY_MODE_LABELS: Readonly<Record<HeroDisplayMode, string>> = {
  [HeroDisplayMode.CAROUSEL_SLIDE]:
    'Băng chuyền trượt đa chiến dịch (Tự trượt 5s)',
  [HeroDisplayMode.EXCLUSIVE_TAKEOVER]: 'Độc chiếm sân khấu đơn',
};

export const SHOWCASE_CATEGORY_PILL_PRESETS = [
  '⚡ Flash Sale',
  'Bộ Sưu Tập Mới',
  'Dòng Sản Phẩm Thương Hiệu',
  'Ưu Đãi VIP',
] as const;

export function clampAutoSlideIntervalMs(raw: unknown): number {
  const parsed = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
  if (!Number.isFinite(parsed) || parsed <= 0) return HERO_AUTO_SLIDE_DEFAULT_MS;
  return Math.min(
    HERO_AUTO_SLIDE_MAX_MS,
    Math.max(HERO_AUTO_SLIDE_MIN_MS, Math.round(parsed)),
  );
}

export function formatAutoSlideIntervalVi(ms: number | null | undefined): string {
  const safe = clampAutoSlideIntervalMs(ms);
  const sec = Number((safe / 1000).toFixed(1));
  return `${sec}s (${safe.toLocaleString('vi-VN')}ms)`;
}

export interface AdminRotationPreviewSlide {
  slideNumber: number;
  slotId: string;
  headlineVi: string;
  campaignName: string | null;
  categoryPillLabel: string;
  posterImageUrl: string | null;
  priority: number;
  displayMode: HeroDisplayMode;
  autoSlideIntervalMs: number;
  endsAt: string | null;
  isFallback: boolean;
}

export interface AdminCarouselRotationPreview {
  slides: AdminRotationPreviewSlide[];
  effectiveMode: HeroDisplayMode;
  effectiveIntervalMs: number;
  isAutoSliding: boolean;
  includeFallbackActive: boolean;
  overriddenCount: number;
  takeoverWarningVi: string | null;
  sequenceSummaryText: string;
}

function inferDefaultCategoryPill(slot: {
  categoryPillLabel?: string | null;
  targetScope?: HeroTargetScope | null;
  slotKind?: HeroSlotKind | null;
}): string {
  const explicit = slot.categoryPillLabel?.trim();
  if (explicit) return explicit;
  if (slot.targetScope === HeroTargetScope.FLASH_SALE_CAMPAIGN) return '⚡ Flash Sale';
  if (slot.targetScope === HeroTargetScope.SEASONAL_COLLECTION) return 'Bộ Sưu Tập Mới';
  if (slot.slotKind === HeroSlotKind.DEFAULT_FALLBACK) return 'Dòng Sản Phẩm Thương Hiệu';
  return 'Dòng Sản Phẩm Thương Hiệu';
}

function parseEndsAtSortMs(endsAt: string | null | undefined): number {
  if (!endsAt) return Number.POSITIVE_INFINITY;
  const ms = Date.parse(endsAt);
  return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY;
}

export function resolveAdminCarouselRotationPreview(params: {
  stageSlots?: readonly HeroStageSlotDto[];
  liveStage?: HomeStageResponse | null;
  nowMs?: number;
}): AdminCarouselRotationPreview {
  const nowMs = params.nowMs ?? Date.now();
  const stageSlots = params.stageSlots ?? [];
  const liveStage = params.liveStage ?? null;

  const isSlotLiveAtNow = (slot: HeroStageSlotDto): boolean => {
    if (slot.status !== HeroSlotStatus.ACTIVE) return false;
    if (slot.slotKind === HeroSlotKind.DEFAULT_FALLBACK) return true;
    const startMs = slot.startsAt ? Date.parse(slot.startsAt) : Number.NEGATIVE_INFINITY;
    const endMs = slot.endsAt ? Date.parse(slot.endsAt) : Number.POSITIVE_INFINITY;
    if (Number.isFinite(startMs) && startMs > nowMs) return false;
    if (Number.isFinite(endMs) && endMs <= nowMs) return false;
    return true;
  };

  const orderedCampaigns = stageSlots
    .filter(
      (s) => s.slotKind === HeroSlotKind.CAMPAIGN_TAKEOVER && isSlotLiveAtNow(s),
    )
    .sort((a, b) => {
      if (b.priority !== a.priority) return b.priority - a.priority;
      const endDiff = parseEndsAtSortMs(a.endsAt) - parseEndsAtSortMs(b.endsAt);
      if (endDiff !== 0) return endDiff;
      return a.id.localeCompare(b.id);
    });

  const fallbackSlot =
    stageSlots
      .filter(
        (s) => s.slotKind === HeroSlotKind.DEFAULT_FALLBACK && isSlotLiveAtNow(s),
      )
      .sort((a, b) => b.priority - a.priority)[0] ??
    liveStage?.fallbackSlot ??
    null;

  const toSlide = (
    slot: HeroStageSlotDto,
    slideNumber: number,
  ): AdminRotationPreviewSlide => ({
    slideNumber,
    slotId: slot.id,
    headlineVi: slot.headlineVi || slot.campaignName || `Slide #${slideNumber}`,
    campaignName: slot.campaignName ?? null,
    categoryPillLabel: inferDefaultCategoryPill(slot),
    posterImageUrl: slot.posterImageUrl ?? null,
    priority: slot.priority ?? 0,
    displayMode: normalizeHeroDisplayMode(slot.displayMode),
    autoSlideIntervalMs: clampAutoSlideIntervalMs(slot.autoSlideIntervalMs),
    endsAt: slot.endsAt ?? null,
    isFallback: slot.slotKind === HeroSlotKind.DEFAULT_FALLBACK,
  });

  if (orderedCampaigns.length > 0) {
    const top = orderedCampaigns[0]!;
    const topMode = normalizeHeroDisplayMode(top.displayMode);
    if (topMode === HeroDisplayMode.EXCLUSIVE_TAKEOVER) {
      const overriddenCount = Math.max(0, orderedCampaigns.length - 1);
      const slide = toSlide(top, 1);
      return {
        slides: [slide],
        effectiveMode: HeroDisplayMode.EXCLUSIVE_TAKEOVER,
        effectiveIntervalMs: slide.autoSlideIntervalMs,
        isAutoSliding: false,
        includeFallbackActive: false,
        overriddenCount,
        takeoverWarningVi:
          overriddenCount > 0
            ? `Chế độ "Độc chiếm sân khấu đơn" của "${top.campaignName || top.headlineVi}" (P=${top.priority}) đang tạm ẩn ${overriddenCount} chiến dịch chạy song song khỏi băng chuyền trượt.`
            : null,
        sequenceSummaryText: 'Slide #1',
      };
    }

    const carouselSlots = orderedCampaigns
      .filter(
        (s) => normalizeHeroDisplayMode(s.displayMode) === HeroDisplayMode.CAROUSEL_SLIDE,
      )
      .slice(0, 6);
    const includeFallbackActive = Boolean(
      carouselSlots.some((s) => s.includeFallbackInCarousel) ||
        fallbackSlot?.includeFallbackInCarousel ||
        liveStage?.includeFallbackInCarousel,
    );
    const merged =
      includeFallbackActive && fallbackSlot && carouselSlots.length < 6
        ? [...carouselSlots, fallbackSlot]
        : carouselSlots;
    const slides = merged.map((s, idx) => toSlide(s, idx + 1));
    const effectiveIntervalMs = clampAutoSlideIntervalMs(
      slides[0]?.autoSlideIntervalMs ?? liveStage?.autoSlideIntervalMs,
    );
    return {
      slides,
      effectiveMode: HeroDisplayMode.CAROUSEL_SLIDE,
      effectiveIntervalMs,
      isAutoSliding: slides.length >= 2,
      includeFallbackActive,
      overriddenCount: 0,
      takeoverWarningVi: null,
      sequenceSummaryText: slides.map((s) => `Slide #${s.slideNumber}`).join(' → '),
    };
  }

  if (liveStage?.activeSlides && liveStage.activeSlides.length > 0) {
    const slides: AdminRotationPreviewSlide[] = liveStage.activeSlides
      .slice(0, 6)
      .map((s, idx) => ({
        slideNumber: idx + 1,
        slotId: s.slotId,
        headlineVi: s.headlineVi || s.campaignName || `Slide #${idx + 1}`,
        campaignName: s.campaignName ?? null,
        categoryPillLabel: s.categoryPillLabel?.trim() || 'Dòng Sản Phẩm Thương Hiệu',
        posterImageUrl: s.posterImageUrl ?? null,
        priority: s.priority ?? 0,
        displayMode: normalizeHeroDisplayMode(s.displayMode),
        autoSlideIntervalMs: clampAutoSlideIntervalMs(s.autoSlideIntervalMs),
        endsAt: s.endsAt ?? null,
        isFallback: s.slotKind === HeroSlotKind.DEFAULT_FALLBACK,
      }));
    const topMode = slides[0]?.displayMode ?? HeroDisplayMode.CAROUSEL_SLIDE;
    return {
      slides,
      effectiveMode: topMode,
      effectiveIntervalMs: clampAutoSlideIntervalMs(
        liveStage.autoSlideIntervalMs ?? slides[0]?.autoSlideIntervalMs,
      ),
      isAutoSliding: topMode === HeroDisplayMode.CAROUSEL_SLIDE && slides.length >= 2,
      includeFallbackActive: Boolean(liveStage.includeFallbackInCarousel),
      overriddenCount: 0,
      takeoverWarningVi: null,
      sequenceSummaryText: slides.map((s) => `Slide #${s.slideNumber}`).join(' → '),
    };
  }

  const singleSlot = fallbackSlot ?? liveStage?.activeSlot ?? null;
  const fallbackSlides = singleSlot ? [toSlide(singleSlot, 1)] : [];
  return {
    slides: fallbackSlides,
    effectiveMode:
      fallbackSlides[0]?.displayMode ?? HeroDisplayMode.CAROUSEL_SLIDE,
    effectiveIntervalMs: clampAutoSlideIntervalMs(
      fallbackSlides[0]?.autoSlideIntervalMs ?? liveStage?.autoSlideIntervalMs,
    ),
    isAutoSliding: false,
    includeFallbackActive: false,
    overriddenCount: 0,
    takeoverWarningVi: null,
    sequenceSummaryText: fallbackSlides.length > 0 ? 'Slide #1' : 'Chưa có slide',
  };
}
