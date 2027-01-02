import {
  KolKpiContractStatus,
  KolKpiScopeType,
  KolVideoPayoutStatus,
  KolVideoPlatform,
  type KolProductKpiContractDto,
  type KolVideoSubmissionDto,
  type ProductSpuDto,
} from '@atelier/contracts';
import { normalizeAdminMediaUrl } from '@/lib/api-client';

export const KOL_KPI_SCOPE_LABEL_VI: Record<KolKpiScopeType, string> = {
  [KolKpiScopeType.PRODUCT]: 'Sản phẩm cụ thể',
  [KolKpiScopeType.CATEGORY]: 'Nhóm danh mục',
  [KolKpiScopeType.ALL_CATALOG]: 'Toàn bộ kệ hàng',
};

export const KOL_KPI_STATUS_LABEL_VI: Record<KolKpiContractStatus, string> = {
  [KolKpiContractStatus.ACTIVE]: 'Đang hiệu lực',
  [KolKpiContractStatus.PAUSED]: 'Tạm dừng',
  [KolKpiContractStatus.COMPLETED]: 'Đã hoàn tất',
  [KolKpiContractStatus.EXPIRED]: 'Đã hết hạn',
  [KolKpiContractStatus.CANCELLED]: 'Đã hủy',
};

export const KOL_VIDEO_PLATFORM_LABEL_VI: Record<KolVideoPlatform, string> = {
  [KolVideoPlatform.TIKTOK]: 'TikTok',
  [KolVideoPlatform.FACEBOOK_REELS]: 'Facebook Reels',
  [KolVideoPlatform.INSTAGRAM_REELS]: 'Instagram Reels',
  [KolVideoPlatform.YOUTUBE_SHORTS]: 'YouTube Shorts',
};

export const KOL_VIDEO_PAYOUT_STATUS_LABEL_VI: Record<KolVideoPayoutStatus, string> = {
  [KolVideoPayoutStatus.PENDING_HOLD]: 'Đang chờ đủ 7 ngày công khai',
  [KolVideoPayoutStatus.ANOMALY_REVIEW]: 'Đang chờ shop kiểm duyệt',
  [KolVideoPayoutStatus.APPROVED_FOR_PAYOUT]: 'Đủ điều kiện nhận thưởng',
  [KolVideoPayoutStatus.SETTLED]: 'Đã quyết toán',
  [KolVideoPayoutStatus.REJECTED]: 'Từ chối chi thưởng',
};

const ALLOWED_VIDEO_HOSTS = new Set([
  'tiktok.com',
  'www.tiktok.com',
  'vm.tiktok.com',
  'vt.tiktok.com',
  'm.tiktok.com',
  'facebook.com',
  'www.facebook.com',
  'm.facebook.com',
  'fb.watch',
  'instagram.com',
  'www.instagram.com',
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtu.be',
]);

export interface ProductVisualLookupItem {
  id: string;
  name: string;
  slug: string;
  categorySlug: string | null;
  categoryName: string | null;
  thumbnailUrl: string | null;
}

export function formatKolCommissionPct(rawRateBps: unknown): string | null {
  const num = typeof rawRateBps === 'number' ? rawRateBps : Number(rawRateBps);
  if (rawRateBps === null || rawRateBps === undefined || rawRateBps === '' || !Number.isFinite(num)) {
    return null;
  }
  return `${(Math.max(0, num) / 100).toFixed(2)}%`;
}

export function buildProductVisualMap(
  products: readonly ProductSpuDto[],
): Map<string, ProductVisualLookupItem> {
  const map = new Map<string, ProductVisualLookupItem>();
  for (const p of products) {
    const rec = p as unknown as Record<string, unknown>;
    const rawThumb =
      (typeof rec.thumbnailUrl === 'string' && rec.thumbnailUrl) ||
      p.variants?.[0]?.lookbookMainUrl ||
      p.variants?.[0]?.studioLayerUrl ||
      null;
    const catObj =
      rec.category && typeof rec.category === 'object'
        ? (rec.category as Record<string, unknown>)
        : null;
    const categorySlug =
      (typeof rec.categorySlug === 'string' && rec.categorySlug) ||
      (typeof catObj?.slug === 'string' && catObj.slug) ||
      null;
    const categoryName =
      (typeof rec.categoryName === 'string' && rec.categoryName) ||
      (typeof catObj?.name === 'string' && catObj.name) ||
      categorySlug;

    map.set(p.id, {
      id: p.id,
      name: p.name,
      slug: p.slug,
      categorySlug,
      categoryName,
      thumbnailUrl: normalizeAdminMediaUrl(rawThumb) || null,
    });
  }
  return map;
}

export function parseHashtagInputList(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const token of raw.split(/[\s,;]+/)) {
    const trimmed = token.trim().replace(/^#+/, '');
    if (!trimmed) continue;
    const tag = `#${trimmed.toLowerCase()}`;
    if (!seen.has(tag)) {
      seen.add(tag);
      out.push(tag);
    }
  }
  return out.length > 0 ? out : ['#tryvibe'];
}

export function extractHashtagsFromCaption(caption: string): string[] {
  if (!caption) return [];
  const matches = caption.match(/#[\p{L}\p{N}_]+/gu) ?? [];
  return Array.from(new Set(matches.map((m) => m.toLowerCase())));
}

export function validateOfficialHttpsVideoUrl(rawUrl: string): {
  valid: boolean;
  normalizedUrl: string;
  detectedPlatform: KolVideoPlatform | null;
  errorVi: string | null;
} {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return {
      valid: false,
      normalizedUrl: '',
      detectedPlatform: null,
      errorVi: 'Vui lòng dán đường dẫn video công khai của bạn.',
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      valid: false,
      normalizedUrl: trimmed,
      detectedPlatform: null,
      errorVi: 'Đường dẫn video không đúng định dạng URL hợp lệ.',
    };
  }
  if (parsed.protocol !== 'https:') {
    return {
      valid: false,
      normalizedUrl: trimmed,
      detectedPlatform: null,
      errorVi: 'Đường dẫn video bắt buộc sử dụng giao thức bảo mật https://.',
    };
  }
  if (parsed.username || parsed.password) {
    return {
      valid: false,
      normalizedUrl: trimmed,
      detectedPlatform: null,
      errorVi: 'Đường dẫn video không được chứa thông tin xác thực nội bộ.',
    };
  }
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_VIDEO_HOSTS.has(host)) {
    return {
      valid: false,
      normalizedUrl: trimmed,
      detectedPlatform: null,
      errorVi:
        'Chỉ chấp nhận đường dẫn chính thức từ TikTok, Facebook Reels, Instagram Reels hoặc YouTube Shorts.',
    };
  }

  let detectedPlatform: KolVideoPlatform = KolVideoPlatform.TIKTOK;
  if (host.includes('facebook') || host === 'fb.watch') {
    detectedPlatform = KolVideoPlatform.FACEBOOK_REELS;
  } else if (host.includes('instagram')) {
    detectedPlatform = KolVideoPlatform.INSTAGRAM_REELS;
  } else if (host.includes('youtube') || host === 'youtu.be') {
    detectedPlatform = KolVideoPlatform.YOUTUBE_SHORTS;
  }

  return {
    valid: true,
    normalizedUrl: parsed.toString(),
    detectedPlatform,
    errorVi: null,
  };
}

export function computeKpiContractProgress(contract: Pick<
  KolProductKpiContractDto,
  'qualifiedNetQty' | 'milestones'
>): {
  qualifiedQty: number;
  activeTargetQty: number;
  highestTargetQty: number;
  percent: number;
} {
  const sorted = [...(contract.milestones ?? [])].sort(
    (a, b) => a.targetSoldQty - b.targetSoldQty,
  );
  const qualifiedQty = Math.max(0, Number(contract.qualifiedNetQty ?? 0));
  const highestTargetQty =
    sorted.length > 0 ? sorted[sorted.length - 1]!.targetSoldQty : 0;
  const nextTier = sorted.find((t) => qualifiedQty < t.targetSoldQty);
  const activeTargetQty = nextTier
    ? nextTier.targetSoldQty
    : highestTargetQty || 1;
  const percent =
    activeTargetQty > 0
      ? Math.min(100, Math.round((qualifiedQty / activeTargetQty) * 100))
      : 0;
  return {
    qualifiedQty,
    activeTargetQty,
    highestTargetQty,
    percent,
  };
}

export function computeUnsettledKolBonuses(params: {
  affiliateId: string;
  campaignId?: string | null;
  kpiContracts: readonly KolProductKpiContractDto[];
  videos: readonly KolVideoSubmissionDto[];
}): {
  unsettledKpiBonusVnd: number;
  unsettledViewBonusVnd: number;
  eligibleContractCount: number;
  eligibleVideoCount: number;
} {
  const { affiliateId, campaignId, kpiContracts, videos } = params;
  if (!affiliateId) {
    return {
      unsettledKpiBonusVnd: 0,
      unsettledViewBonusVnd: 0,
      eligibleContractCount: 0,
      eligibleVideoCount: 0,
    };
  }

  let unsettledKpiBonusVnd = 0;
  let eligibleContractCount = 0;
  for (const c of kpiContracts) {
    if (c.affiliateId !== affiliateId) continue;
    if (
      c.status !== KolKpiContractStatus.ACTIVE &&
      c.status !== KolKpiContractStatus.COMPLETED
    ) {
      continue;
    }
    if (c.fraudHold) continue;
    if (campaignId && c.campaignId && c.campaignId !== campaignId) continue;
    const rem = Math.max(
      0,
      Number(c.unlockedBonusVnd ?? 0) - Number(c.settledBonusVnd ?? 0),
    );
    if (rem > 0) {
      unsettledKpiBonusVnd += rem;
      eligibleContractCount += 1;
    }
  }

  let unsettledViewBonusVnd = 0;
  let eligibleVideoCount = 0;
  for (const v of videos) {
    if (v.affiliateId !== affiliateId) continue;
    if (v.payoutStatus !== KolVideoPayoutStatus.APPROVED_FOR_PAYOUT) continue;
    if (v.settlementId) continue;
    if (v.anomalyFlag) continue;
    if (campaignId && v.campaignId && v.campaignId !== campaignId) continue;
    const reward = Math.max(0, Number(v.cappedViewRewardVnd ?? 0));
    if (reward > 0) {
      unsettledViewBonusVnd += reward;
      eligibleVideoCount += 1;
    }
  }

  return {
    unsettledKpiBonusVnd,
    unsettledViewBonusVnd,
    eligibleContractCount,
    eligibleVideoCount,
  };
}
