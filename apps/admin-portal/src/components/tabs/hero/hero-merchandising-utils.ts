import {
  BrandProductLineStatus,
  BrandType,
  CopyrightReadinessStatus,
  HeroSlotStatus,
  HeroTargetScope,
  type HeroFeaturedLineItem,
  type HeroStageMetricsSummary,
  type HeroStageSlotDto,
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

export function slugifyVi(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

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
  if (!iso) return '—';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso.slice(0, 10);
  return new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).format(dt);
}

export function formatVndCompact(amount: number | null | undefined): string {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return '—';
  return `${new Intl.NumberFormat('vi-VN').format(Math.round(amount))}₫`;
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
