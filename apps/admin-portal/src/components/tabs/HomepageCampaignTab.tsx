'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type FormEvent,
} from 'react';
import {
  DEFAULT_ATELIER_BRAND_ID,
  DEFAULT_SILK_LINEN_LINE_ID,
  HERO_AUTO_SLIDE_DEFAULT_MS,
  HERO_AUTO_SLIDE_MAX_MS,
  HERO_AUTO_SLIDE_MIN_MS,
  HERO_VIDEO_ALLOWED_MIME_TYPES,
  HERO_VIDEO_MAX_SIZE_BYTES,
  HeroDisplayMode,
  HeroSlotKind,
  HeroSlotStatus,
  HeroTargetScope,
  MediaAssetType,
  OnVideoMissingPolicy,
  normalizeHeroDisplayMode,
  type BrandDto,
  type BrandProductLineDto,
  type HeroMoodOverlay,
  type HeroPreviewTokenResponse,
  type HeroStageSlotDto,
  type HomeStageResponse,
  type MarketingCampaignDto,
  type MediaAssetDto,
  type ProductLineMerchandisingReadinessDto,
  type Role,
} from '@atelier/contracts';
import type { AdminTabKey } from '@/lib/admin-navigation';
import {
  adminFetch,
  buildStorefrontLiveUrl,
  extractList,
  normalizeAdminMediaUrl,
  type AdminStoredSession,
} from '@/lib/api-client';
import {
  formatDateTimeVi,
  toIsoOrNull,
  toLocalDtInput,
} from '@/lib/admin-format';
import { usePagination } from '@/hooks/usePagination';
import { PaginationBar } from '@/components/PaginationBar';
import { AdminModalShell } from '@/components/AdminModalShell';
import { emitPortalToast } from '../PortalToastBanner';
import {
  HeroMerchandisingTargetSection,
  type HeroCollectionOption,
} from './hero/HeroMerchandisingTargetSection';
import { QuickCreateProductLineModal } from './hero/QuickCreateProductLineModal';
import {
  HERO_DISPLAY_MODE_LABELS,
  SHOWCASE_CATEGORY_PILL_PRESETS,
  buildCanonicalCampaignUrl,
  buildCanonicalCollectionUrl,
  buildCanonicalProductLineUrl,
  buildSuggestedLineCtaLabel,
  clampAutoSlideIntervalMs,
  evaluateHeroPublishGuard,
  formatAutoSlideIntervalVi,
  formatHeroMetricsSummary,
  resolveAdminCarouselRotationPreview,
  resolveHeroSlotTargetDisplay,
  serializeFeaturedLineItems,
  toFeaturedLineItemDrafts,
  validateFeaturedLineItemCues,
  type HeroFeaturedLineItemDraft,
} from './hero/hero-merchandising-utils';

export const HERO_STAGE_CAMPAIGN_FILTER_STORAGE_KEY =
  'atelier_admin_hero_campaign_filter_v1';

export interface HomepageCampaignNotifyPayload {
  kind: 'success' | 'error' | 'info';
  title?: string;
  message: string;
}

export interface HomepageCampaignTabProps {
  roles?: readonly Role[];
  session?: AdminStoredSession | null;
  mfaVerified?: boolean;
  darkMode?: boolean;
  onNavigateTab?: (tab: AdminTabKey) => void;
  onNotify?: (payload: HomepageCampaignNotifyPayload) => void;
  onRefreshOverview?: () => void;
}

type MediaPickerTarget =
  | { kind: 'slotPoster' }
  | { kind: 'slotVideoDesktop' }
  | { kind: 'slotVideoMobile' };

interface HeroSlotDraftForm {
  id: string | null;
  slotKind: HeroSlotKind;
  campaignId: string;
  targetScope: HeroTargetScope;
  targetBrandId: string;
  targetBrandSlug: string;
  targetBrandName: string;
  targetProductLineId: string;
  targetProductLineSlug: string;
  targetProductLineName: string;
  targetCollectionSlug: string;
  flashCampaignSlug: string;
  enableHeroFilmstrip: boolean;
  enableTryonLineCta: boolean;
  featuredLineItems: HeroFeaturedLineItemDraft[];
  displayMode: HeroDisplayMode;
  autoSlideIntervalMs: string;
  includeFallbackInCarousel: boolean;
  categoryPillLabel: string;
  priority: string;
  eyebrowText: string;
  headlineVi: string;
  subheadlineVi: string;
  primaryCtaLabel: string;
  primaryCtaUrl: string;
  secondaryCtaLabel: string;
  secondaryCtaUrl: string;
  posterImageAssetId: string | null;
  posterImageUrl: string;
  videoDesktopAssetId: string | null;
  videoDesktopUrl: string;
  videoMobileAssetId: string | null;
  videoMobileUrl: string;
  ambientTheme: NonNullable<HeroMoodOverlay['ambientTheme']>;
  accentColorHex: string;
  textColorHex: string;
  scrimGradient: string;
  vignetteOpacity: number;
  onVideoMissingPolicy: OnVideoMissingPolicy;
  showCountdown: boolean;
  startsAt: string;
  endsAt: string;
  status: HeroSlotStatus;
}

const STOREFRONT_BASE_URL = (
  process.env.NEXT_PUBLIC_STOREFRONT_URL || 'http://localhost:3000'
).replace(/\/+$/, '');

const MOOD_PRESETS: Readonly<
  Record<
    NonNullable<HeroMoodOverlay['ambientTheme']>,
    {
      label: string;
      accentColorHex: string;
      textColorHex: string;
      scrimGradient: string;
      vignetteOpacity: number;
    }
  >
> = {
  ATELIER_WARM: {
    label: 'Đen tuyền & Bạch kim tối giản',
    accentColorHex: '#E4E4E7',
    textColorHex: '#FFFFFF',
    scrimGradient:
      'linear-gradient(90deg, rgba(17,18,20,0.92) 0%, rgba(17,18,20,0.68) 42%, rgba(17,18,20,0.2) 85%)',
    vignetteOpacity: 0.55,
  },
  HALLOWEEN_NOIR: {
    label: 'Đen tuyền & Hổ phách lễ hội',
    accentColorHex: '#B45309',
    textColorHex: '#F4F4F5',
    scrimGradient:
      'linear-gradient(90deg, rgba(12,10,14,0.94) 0%, rgba(24,10,18,0.72) 45%, rgba(18,12,22,0.28) 85%)',
    vignetteOpacity: 0.65,
  },
  FESTIVE_GOLD: {
    label: 'Đỏ lễ hội & Tết Việt',
    accentColorHex: '#F4F4F5',
    textColorHex: '#FFFFFF',
    scrimGradient:
      'linear-gradient(90deg, rgba(48,14,16,0.92) 0%, rgba(36,12,14,0.72) 45%, rgba(20,12,14,0.26) 85%)',
    vignetteOpacity: 0.55,
  },
  SUMMER_IVORY: {
    label: 'Sáng nhẹ mùa hè',
    accentColorHex: '#E4E4E7',
    textColorHex: '#FFFFFF',
    scrimGradient:
      'linear-gradient(90deg, rgba(17,18,20,0.84) 0%, rgba(17,18,20,0.55) 45%, rgba(17,18,20,0.16) 85%)',
    vignetteOpacity: 0.35,
  },
  CUSTOM: {
    label: 'Tùy chỉnh riêng',
    accentColorHex: '#E4E4E7',
    textColorHex: '#FFFFFF',
    scrimGradient:
      'linear-gradient(90deg, rgba(17,18,20,0.9) 0%, rgba(17,18,20,0.62) 45%, rgba(17,18,20,0.2) 85%)',
    vignetteOpacity: 0.5,
  },
};

const SLOT_STATUS_LABELS: Readonly<Record<HeroSlotStatus, string>> = {
  [HeroSlotStatus.ACTIVE]: 'Đang hiển thị',
  [HeroSlotStatus.SCHEDULED]: 'Đã lên lịch',
  [HeroSlotStatus.PAUSED]: 'Tạm dừng',
  [HeroSlotStatus.DRAFT]: 'Bản nháp',
  [HeroSlotStatus.EXPIRED]: 'Đã kết thúc',
};

const SLOT_KIND_LABELS: Readonly<Record<HeroSlotKind, string>> = {
  [HeroSlotKind.DEFAULT_FALLBACK]: 'Video Mặc định',
  [HeroSlotKind.CAMPAIGN_TAKEOVER]: 'Theo Chiến dịch',
};

const DISPLAY_MODE_LABELS = HERO_DISPLAY_MODE_LABELS;

const EMPTY_SLOT_FORM: HeroSlotDraftForm = {
  id: null,
  slotKind: HeroSlotKind.DEFAULT_FALLBACK,
  campaignId: '',
  targetScope: HeroTargetScope.BRAND_PRODUCT_LINE,
  targetBrandId: '',
  targetBrandSlug: '',
  targetBrandName: '',
  targetProductLineId: '',
  targetProductLineSlug: '',
  targetProductLineName: '',
  targetCollectionSlug: '',
  flashCampaignSlug: '',
  enableHeroFilmstrip: true,
  enableTryonLineCta: true,
  featuredLineItems: [],
  displayMode: HeroDisplayMode.CAROUSEL_SLIDE,
  autoSlideIntervalMs: String(HERO_AUTO_SLIDE_DEFAULT_MS),
  includeFallbackInCarousel: false,
  categoryPillLabel: '',
  priority: '0',
  eyebrowText: 'TRYVIBE MEN · GIÁ GỐC ...7.000Đ · MỚI MỞ BÁN -20% · FREESHIP TỪ 50.000Đ',
  headlineVi: 'THIẾT KẾ QUẦN ÁO NAM TỐI GIẢN MỚI NHẤT',
  subheadlineVi:
    'Áo thun, sơ mi, quần jeans, giày dép, nước hoa EDP & phụ kiện nam hệ phom F1–F5 — phối bộ & thử đồ 3D 60 FPS trước khi đặt mua.',
  primaryCtaLabel: 'Xem sản phẩm',
  primaryCtaUrl: '/bo-suu-tap',
  secondaryCtaLabel: 'Xưởng phối đồ 3D',
  secondaryCtaUrl: '/phoi-do',
  posterImageAssetId: null,
  posterImageUrl: '',
  videoDesktopAssetId: null,
  videoDesktopUrl: '',
  videoMobileAssetId: null,
  videoMobileUrl: '',
  ambientTheme: 'ATELIER_WARM',
  accentColorHex: MOOD_PRESETS.ATELIER_WARM.accentColorHex,
  textColorHex: MOOD_PRESETS.ATELIER_WARM.textColorHex,
  scrimGradient: MOOD_PRESETS.ATELIER_WARM.scrimGradient,
  vignetteOpacity: MOOD_PRESETS.ATELIER_WARM.vignetteOpacity,
  onVideoMissingPolicy: OnVideoMissingPolicy.FALLBACK_TO_POSTER,
  showCountdown: false,
  startsAt: '',
  endsAt: '',
  status: HeroSlotStatus.ACTIVE,
};

const formatVnDateTime = (iso: string | null | undefined): string =>
  formatDateTimeVi(iso, { variant: 'fullVn', emptyFallback: 'Không giới hạn' });

const toIsoOrUndefined = (localDt: string): string | undefined =>
  toIsoOrNull(localDt) ?? undefined;

function slotsOverlapInTime(a: HeroStageSlotDto, b: HeroStageSlotDto): boolean {
  const aStart = a.startsAt ? new Date(a.startsAt).getTime() : -Infinity;
  const aEnd = a.endsAt ? new Date(a.endsAt).getTime() : Infinity;
  const bStart = b.startsAt ? new Date(b.startsAt).getTime() : -Infinity;
  const bEnd = b.endsAt ? new Date(b.endsAt).getTime() : Infinity;
  if (
    Number.isNaN(aStart) ||
    Number.isNaN(aEnd) ||
    Number.isNaN(bStart) ||
    Number.isNaN(bEnd)
  ) {
    return false;
  }
  return aStart < bEnd && bStart < aEnd;
}

function resolveMediaAssetUrl(
  asset: MediaAssetDto & { url?: string },
): string | null {
  if (asset.publicUrl) return asset.publicUrl;
  if (asset.url) return asset.url;
  const variants = asset.variants ?? {};
  for (const key of [
    '1600w',
    '960w',
    '720w',
    'preview_url',
    '480w',
    'flat_768x1024',
  ]) {
    const entry = variants[key];
    if (typeof entry === 'string') return entry;
    if (entry && typeof entry === 'object' && 'url' in entry) {
      return entry.url;
    }
  }
  return null;
}

function isVideoMimeOrUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  const clean = url.split('?')[0]?.toLowerCase() ?? '';
  return clean.endsWith('.mp4') || clean.endsWith('.webm') || clean.endsWith('.mov');
}

function resolvePreviewOverlay(slot: HeroStageSlotDto | null): {
  gradient: string;
  accentHex: string;
  textHex: string;
} {
  const theme = slot?.moodOverlay?.ambientTheme ?? 'ATELIER_WARM';
  const preset = MOOD_PRESETS[theme] ?? MOOD_PRESETS.ATELIER_WARM;
  return {
    gradient: slot?.moodOverlay?.scrimGradient?.trim() || preset.scrimGradient,
    accentHex: slot?.moodOverlay?.accentColorHex?.trim() || preset.accentColorHex,
    textHex: slot?.moodOverlay?.textColorHex?.trim() || preset.textColorHex,
  };
}

export function HomepageCampaignTab({
  darkMode = false,
  onNavigateTab,
  onNotify,
  onRefreshOverview,
}: HomepageCampaignTabProps) {
  const notify = useCallback(
    (payload: HomepageCampaignNotifyPayload) => {
      if (onNotify) onNotify(payload);
      else emitPortalToast(payload);
    },
    [onNotify],
  );

  // Live Storefront Stage Preview
  const [liveStage, setLiveStage] = useState<HomeStageResponse | null>(null);
  const [liveStageLoading, setLiveStageLoading] = useState(false);
  const [previewAtLocal, setPreviewAtLocal] = useState<string>(() =>
    toLocalDtInput(new Date().toISOString()),
  );
  const [previewBusy, setPreviewBusy] = useState(false);

  // Campaigns for dropdown / filter
  const [campaigns, setCampaigns] = useState<MarketingCampaignDto[]>([]);

  // Brand, Product Line & Collection targets for Merchandising Target picker
  const [brands, setBrands] = useState<BrandDto[]>([]);
  const [productLines, setProductLines] = useState<BrandProductLineDto[]>([]);
  const [collections, setCollections] = useState<HeroCollectionOption[]>([]);
  const [brandsLoading, setBrandsLoading] = useState(false);
  const [quickLineModalOpen, setQuickLineModalOpen] = useState(false);
  const [readiness, setReadiness] =
    useState<ProductLineMerchandisingReadinessDto | null>(null);
  const [readinessLoading, setReadinessLoading] = useState(false);
  const [readinessError, setReadinessError] = useState<string | null>(null);
  const [readinessReloadNonce, setReadinessReloadNonce] = useState(0);
  const [ctaLabelTouched, setCtaLabelTouched] = useState(false);

  // Media Library Picker & Direct Upload state
  const [pickerTarget, setPickerTarget] = useState<MediaPickerTarget | null>(
    null,
  );
  const [mediaAssets, setMediaAssets] = useState<MediaAssetDto[]>([]);
  const [mediaLoading, setMediaLoading] = useState(false);
  const [mediaSearch, setMediaSearch] = useState('');
  const [mediaTypeFilter, setMediaTypeFilter] = useState<string>('ALL');

  // Dynamic Hero Stage Slots (DEFAULT_FALLBACK + CAMPAIGN_TAKEOVER)
  const [stageSlots, setStageSlots] = useState<HeroStageSlotDto[]>([]);
  const [slotsLoading, setSlotsLoading] = useState(false);
  const [slotKindFilter, setSlotKindFilter] = useState<'ALL' | HeroSlotKind>(
    'ALL',
  );
  const [slotCampaignFilter, setSlotCampaignFilter] = useState<string>('ALL');
  const [slotStatusFilter, setSlotStatusFilter] = useState<
    'ALL' | HeroSlotStatus
  >('ALL');
  const [slotSearch, setSlotSearch] = useState('');
  const [slotModalOpen, setSlotModalOpen] = useState(false);
  const [showAdvancedForm, setShowAdvancedForm] = useState(false);
  const [slotForm, setSlotForm] = useState<HeroSlotDraftForm>(EMPTY_SLOT_FORM);
  const [slotSaving, setSlotSaving] = useState(false);
  const [slotDeletingId, setSlotDeletingId] = useState<string | null>(null);
  const [slotTogglingId, setSlotTogglingId] = useState<string | null>(null);
  const [slotUploadingField, setSlotUploadingField] = useState<string | null>(
    null,
  );

  // Consume pre-selected campaign filter when navigated from Campaigns & Flash Sale
  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      const pendingCampaignId = window.sessionStorage.getItem(
        HERO_STAGE_CAMPAIGN_FILTER_STORAGE_KEY,
      );
      if (pendingCampaignId) {
        window.sessionStorage.removeItem(HERO_STAGE_CAMPAIGN_FILTER_STORAGE_KEY);
        setSlotCampaignFilter(pendingCampaignId);
        setSlotKindFilter(HeroSlotKind.CAMPAIGN_TAKEOVER);
      }
    } catch {
      // Ignore storage access errors
    }
  }, []);

  // Layered Escape key handling: close nested modals (Media Picker / Quick Create Line) first, then Hero Slot Modal
  useEffect(() => {
    if (!slotModalOpen && !pickerTarget && !quickLineModalOpen) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      if (pickerTarget) {
        setPickerTarget(null);
      } else if (quickLineModalOpen) {
        setQuickLineModalOpen(false);
      } else if (slotModalOpen) {
        setSlotModalOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [slotModalOpen, pickerTarget, quickLineModalOpen]);

  const loadLiveHomeStage = useCallback(async () => {
    setLiveStageLoading(true);
    const res = await adminFetch<HomeStageResponse>(
      '/bff/v1/storefront/home-stage',
    );
    if (res.ok && res.data) {
      setLiveStage(res.data);
    }
    setLiveStageLoading(false);
  }, []);

  const loadHeroStageSchedule = useCallback(async () => {
    setSlotsLoading(true);
    const [scheduleRes, campaignsRes] = await Promise.all([
      adminFetch<unknown>('/api/v1/admin/hero-stage-slots/schedule'),
      adminFetch<unknown>('/api/v1/admin/campaigns?limit=100'),
    ]);
    if (scheduleRes.ok) {
      const items = extractList<HeroStageSlotDto>(scheduleRes.data, [
        'items',
        'slots',
        'list',
      ]);
      setStageSlots(items);
    }
    if (campaignsRes.ok) {
      setCampaigns(
        extractList<MarketingCampaignDto>(campaignsRes.data, [
          'items',
          'campaigns',
          'list',
        ]),
      );
    }
    setSlotsLoading(false);
  }, []);

  const loadMerchandisingCatalog = useCallback(async () => {
    setBrandsLoading(true);
    const [brandsRes, linesRes, seasonsRes, occasionsRes] = await Promise.all([
      adminFetch<unknown>('/api/v1/admin/brands'),
      adminFetch<unknown>('/api/v1/admin/product-lines'),
      adminFetch<unknown>('/api/v1/admin/seasons'),
      adminFetch<unknown>('/api/v1/admin/occasions'),
    ]);

    if (brandsRes.ok) {
      setBrands(extractList<BrandDto>(brandsRes.data, ['items', 'brands', 'list']));
    }
    if (linesRes.ok) {
      setProductLines(
        extractList<BrandProductLineDto>(linesRes.data, [
          'items',
          'productLines',
          'lines',
          'list',
        ]),
      );
    }

    const nextCollections: HeroCollectionOption[] = [];
    if (seasonsRes.ok) {
      const seasonList = extractList<Record<string, unknown>>(seasonsRes.data, [
        'items',
        'seasons',
        'list',
      ]);
      for (const s of seasonList) {
        const slug = String(s.slug ?? '').trim();
        const name = String(s.name ?? slug).trim();
        if (slug) nextCollections.push({ slug, name, kind: 'SEASON' });
      }
    }
    if (occasionsRes.ok) {
      const occList = extractList<Record<string, unknown>>(occasionsRes.data, [
        'items',
        'occasions',
        'list',
      ]);
      for (const o of occList) {
        const slug = String(o.slug ?? '').trim();
        const name = String(o.name ?? slug).trim();
        if (slug) nextCollections.push({ slug, name, kind: 'OCCASION' });
      }
    }
    setCollections(nextCollections);
    setBrandsLoading(false);
  }, []);

  const refreshAllHeroData = useCallback(async () => {
    await Promise.all([
      loadHeroStageSchedule(),
      loadLiveHomeStage(),
      loadMerchandisingCatalog(),
    ]);
  }, [loadHeroStageSchedule, loadLiveHomeStage, loadMerchandisingCatalog]);

  useEffect(() => {
    void loadHeroStageSchedule();
    void loadLiveHomeStage();
    void loadMerchandisingCatalog();
  }, [
    loadHeroStageSchedule,
    loadLiveHomeStage,
    loadMerchandisingCatalog,
  ]);

  // Fetch Live Merchandising Readiness whenever a Product Line is selected in the Hero Modal
  useEffect(() => {
    if (
      !slotModalOpen ||
      slotForm.targetScope !== HeroTargetScope.BRAND_PRODUCT_LINE ||
      !slotForm.targetProductLineId
    ) {
      setReadiness(null);
      setReadinessError(null);
      setReadinessLoading(false);
      return undefined;
    }

    let cancelled = false;
    const lineId = slotForm.targetProductLineId;
    setReadinessLoading(true);
    setReadinessError(null);

    void (async () => {
      const res = await adminFetch<ProductLineMerchandisingReadinessDto>(
        `/api/v1/admin/product-lines/${encodeURIComponent(lineId)}/merchandising-readiness`,
      );
      if (cancelled) return;
      setReadinessLoading(false);
      if (res.ok && res.data) {
        setReadiness(res.data);
        const canonical =
          res.data.canonicalUrl ||
          buildCanonicalProductLineUrl(
            res.data.brand?.slug,
            res.data.line?.slug,
          );
        setSlotForm((prev) => {
          if (
            prev.targetScope !== HeroTargetScope.BRAND_PRODUCT_LINE ||
            prev.targetProductLineId !== lineId
          ) {
            return prev;
          }
          return {
            ...prev,
            targetBrandSlug: res.data!.brand?.slug || prev.targetBrandSlug,
            targetBrandName: res.data!.brand?.name || prev.targetBrandName,
            targetProductLineSlug:
              res.data!.line?.slug || prev.targetProductLineSlug,
            targetProductLineName:
              res.data!.line?.nameVi || prev.targetProductLineName,
            primaryCtaUrl: canonical,
          };
        });
      } else {
        setReadiness(null);
        setReadinessError(
          res.error?.message ||
            'Chưa thể tải dữ liệu kiểm chứng kệ hàng & bản quyền cho dòng sản phẩm này.',
        );
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    slotModalOpen,
    slotForm.targetScope,
    slotForm.targetProductLineId,
    readinessReloadNonce,
  ]);

  const loadMediaLibrary = useCallback(async () => {
    setMediaLoading(true);
    const res = await adminFetch<unknown>('/api/v1/admin/media?limit=100');
    if (res.ok) {
      setMediaAssets(
        extractList<MediaAssetDto>(res.data, ['items', 'assets', 'list']),
      );
    }
    setMediaLoading(false);
  }, []);

  const openMediaPicker = (target: MediaPickerTarget) => {
    setPickerTarget(target);
    setMediaSearch('');
    setMediaTypeFilter(
      target.kind === 'slotVideoDesktop' || target.kind === 'slotVideoMobile'
        ? MediaAssetType.HERO_VIDEO
        : target.kind === 'slotPoster'
          ? MediaAssetType.HERO_POSTER
          : 'ALL',
    );
    void loadMediaLibrary();
  };

  const applyMediaToTarget = useCallback(
    (target: MediaPickerTarget, url: string, assetId: string | null) => {
      if (target.kind === 'slotPoster') {
        setSlotForm((prev) => ({
          ...prev,
          posterImageUrl: url,
          posterImageAssetId: assetId,
        }));
      } else if (target.kind === 'slotVideoDesktop') {
        setSlotForm((prev) => ({
          ...prev,
          videoDesktopUrl: url,
          videoDesktopAssetId: assetId,
        }));
      } else if (target.kind === 'slotVideoMobile') {
        setSlotForm((prev) => ({
          ...prev,
          videoMobileUrl: url,
          videoMobileAssetId: assetId,
        }));
      }
    },
    [],
  );

  // --- Computed Stage Data ---
  const defaultFallbackSlots = useMemo(
    () => stageSlots.filter((s) => s.slotKind === HeroSlotKind.DEFAULT_FALLBACK),
    [stageSlots],
  );
  const defaultFallbackCount = defaultFallbackSlots.length;

  const activeDefaultFallbackCount = useMemo(
    () =>
      defaultFallbackSlots.filter((s) => s.status === HeroSlotStatus.ACTIVE)
        .length,
    [defaultFallbackSlots],
  );

  const liveActiveSlot: HeroStageSlotDto | null = useMemo(() => {
    if (liveStage?.activeSlot) return liveStage.activeSlot;
    return (
      stageSlots.find(
        (s) =>
          s.slotKind === HeroSlotKind.CAMPAIGN_TAKEOVER &&
          s.status === HeroSlotStatus.ACTIVE,
      ) ??
      stageSlots.find(
        (s) =>
          s.slotKind === HeroSlotKind.DEFAULT_FALLBACK &&
          s.status === HeroSlotStatus.ACTIVE,
      ) ??
      stageSlots[0] ??
      null
    );
  }, [liveStage, stageSlots]);

  const matchedEditableLiveSlot = useMemo(() => {
    if (!liveActiveSlot) return null;
    return (
      stageSlots.find((s) => s.id === liveActiveSlot.id) ?? liveActiveSlot
    );
  }, [liveActiveSlot, stageSlots]);

  const campaignById = useMemo(() => {
    const map = new Map<string, MarketingCampaignDto>();
    for (const c of campaigns) {
      map.set(c.id, c);
    }
    return map;
  }, [campaigns]);

  const overlapSummaryById = useMemo(() => {
    const activeWindowSlots = stageSlots.filter(
      (s) =>
        s.slotKind === HeroSlotKind.CAMPAIGN_TAKEOVER &&
        (s.status === HeroSlotStatus.ACTIVE ||
          s.status === HeroSlotStatus.SCHEDULED),
    );
    const map = new Map<
      string,
      {
        kind: 'FALLBACK' | 'WINNER' | 'OVERRIDDEN' | 'CAROUSEL' | 'NORMAL';
        label: string;
        detail: string;
      }
    >();
    for (const slot of stageSlots) {
      if (slot.slotKind === HeroSlotKind.DEFAULT_FALLBACK) {
        map.set(slot.id, {
          kind: 'FALLBACK',
          label: 'Dự phòng mặc định',
          detail:
            'Tự động hiển thị khi không có chiến dịch nào chạy hoặc khi video chiến dịch gặp sự cố.',
        });
        continue;
      }
      if (
        slot.status !== HeroSlotStatus.ACTIVE &&
        slot.status !== HeroSlotStatus.SCHEDULED
      ) {
        map.set(slot.id, {
          kind: 'NORMAL',
          label: SLOT_STATUS_LABELS[slot.status] ?? slot.status,
          detail: 'Không cạnh tranh khung giờ phát sóng.',
        });
        continue;
      }
      const overlapping = activeWindowSlots.filter(
        (other) => other.id !== slot.id && slotsOverlapInTime(slot, other),
      );
      if (overlapping.length === 0) {
        map.set(slot.id, {
          kind: 'NORMAL',
          label: `Độc lập (Ưu tiên ${slot.priority})`,
          detail: 'Không trùng giờ phát sóng với chiến dịch khác.',
        });
        continue;
      }
      const higherTakeover = overlapping
        .filter(
          (o) =>
            o.priority > slot.priority &&
            normalizeHeroDisplayMode(o.displayMode) ===
              HeroDisplayMode.EXCLUSIVE_TAKEOVER,
        )
        .sort((a, b) => b.priority - a.priority);
      const slotMode = normalizeHeroDisplayMode(slot.displayMode);
      const lower = overlapping.filter((o) => o.priority < slot.priority);
      if (higherTakeover.length > 0) {
        const top = higherTakeover[0]!;
        map.set(slot.id, {
          kind: 'OVERRIDDEN',
          label: `Tạm ẩn do ưu tiên thấp hơn (Ưu tiên ${slot.priority} < ${top.priority})`,
          detail: `Bị tạm ẩn khỏi băng chuyền vì "${top.campaignName || top.headlineVi}" bật Độc chiếm sân khấu đơn (Ưu tiên ${top.priority}).`,
        });
      } else if (slotMode === HeroDisplayMode.CAROUSEL_SLIDE) {
        map.set(slot.id, {
          kind: 'CAROUSEL',
          label: `Xoay vòng ${Math.round(clampAutoSlideIntervalMs(slot.autoSlideIntervalMs) / 1000)} giây (Ưu tiên ${slot.priority})`,
          detail: `Tự trượt luân phiên cùng ${overlapping.length} chiến dịch trùng giờ theo thứ tự ưu tiên giảm dần.`,
        });
      } else if (lower.length > 0) {
        const minLower = Math.min(...lower.map((l) => l.priority));
        map.set(slot.id, {
          kind: 'WINNER',
          label: `Ưu tiên cao nhất (Ưu tiên ${slot.priority} > ${minLower})`,
          detail: `Độc chiếm sân khấu đơn, tạm ẩn ${lower.length} lịch trùng giờ có độ ưu tiên thấp hơn.`,
        });
      } else {
        map.set(slot.id, {
          kind: 'WINNER',
          label: `Độc chiếm (Ưu tiên ${slot.priority})`,
          detail: `Trùng giờ với ${overlapping.length} lịch cùng mức ưu tiên.`,
        });
      }
    }
    return map;
  }, [stageSlots]);

  const brandById = useMemo(() => {
    const map = new Map<string, BrandDto>();
    for (const b of brands) {
      map.set(b.id, b);
    }
    return map;
  }, [brands]);

  const productLineById = useMemo(() => {
    const map = new Map<string, BrandProductLineDto>();
    for (const line of productLines) {
      map.set(line.id, line);
    }
    return map;
  }, [productLines]);

  const selectedBrandForModal = useMemo(
    () => (slotForm.targetBrandId ? brandById.get(slotForm.targetBrandId) ?? null : null),
    [brandById, slotForm.targetBrandId],
  );

  const publishGuard = useMemo(
    () =>
      evaluateHeroPublishGuard({
        targetScope: slotForm.targetScope,
        status: slotForm.status,
        readiness,
      }),
    [slotForm.targetScope, slotForm.status, readiness],
  );

  const cueValidation = useMemo(
    () =>
      slotForm.targetScope === HeroTargetScope.BRAND_PRODUCT_LINE
        ? validateFeaturedLineItemCues(slotForm.featuredLineItems)
        : { hasError: false, errorsByProductId: {} },
    [slotForm.targetScope, slotForm.featuredLineItems],
  );

  const filteredStageSlots = useMemo(() => {
    const q = slotSearch.trim().toLowerCase();
    return stageSlots
      .filter((s) => {
        if (slotKindFilter !== 'ALL' && s.slotKind !== slotKindFilter)
          return false;
        if (
          slotCampaignFilter !== 'ALL' &&
          s.campaignId !== slotCampaignFilter
        ) {
          return false;
        }
        if (slotStatusFilter !== 'ALL' && s.status !== slotStatusFilter)
          return false;
        if (q) {
          const hay =
            `${s.headlineVi} ${s.campaignName ?? ''} ${s.campaignSlug ?? ''} ${s.eyebrowText ?? ''} ${s.targetBrandName ?? ''} ${s.targetProductLineName ?? ''} ${s.targetProductLineSlug ?? ''} ${s.primaryCtaUrl ?? ''}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => {
        if (a.slotKind !== b.slotKind) {
          return a.slotKind === HeroSlotKind.DEFAULT_FALLBACK ? 1 : -1;
        }
        if (b.priority !== a.priority) return b.priority - a.priority;
        return (a.startsAt ?? '').localeCompare(b.startsAt ?? '');
      });
  }, [
    stageSlots,
    slotKindFilter,
    slotCampaignFilter,
    slotStatusFilter,
    slotSearch,
  ]);

  const stageSchedulePag = usePagination(filteredStageSlots, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [slotKindFilter, slotCampaignFilter, slotStatusFilter, slotSearch],
  });

  // --- Slot Modal Helpers ---
  const openCreateSlot = (defaultKind?: HeroSlotKind) => {
    const kind =
      defaultKind ??
      (slotCampaignFilter !== 'ALL'
        ? HeroSlotKind.CAMPAIGN_TAKEOVER
        : HeroSlotKind.DEFAULT_FALLBACK);
    const preCampaign =
      kind === HeroSlotKind.CAMPAIGN_TAKEOVER && slotCampaignFilter !== 'ALL'
        ? campaignById.get(slotCampaignFilter) ?? null
        : null;

    const defaultBrand =
      brandById.get(DEFAULT_ATELIER_BRAND_ID) ?? brands[0] ?? null;
    const defaultLine = defaultBrand
      ? productLines.find(
          (l) =>
            l.id === DEFAULT_SILK_LINEN_LINE_ID &&
            l.brandId === defaultBrand.id,
        ) ??
        productLines.find((l) => l.brandId === defaultBrand.id) ??
        null
      : null;

    const canonicalUrl =
      defaultBrand && defaultLine
        ? buildCanonicalProductLineUrl(defaultBrand.slug, defaultLine.slug)
        : preCampaign
          ? buildCanonicalCampaignUrl(preCampaign.slug)
          : '/bo-suu-tap';

    const suggestedLabel = defaultLine
      ? buildSuggestedLineCtaLabel(defaultLine.nameVi)
      : EMPTY_SLOT_FORM.primaryCtaLabel;

    setCtaLabelTouched(false);
    setSlotForm({
      ...EMPTY_SLOT_FORM,
      slotKind: kind,
      campaignId: preCampaign?.id ?? '',
      targetScope: HeroTargetScope.BRAND_PRODUCT_LINE,
      targetBrandId: defaultBrand?.id ?? '',
      targetBrandSlug: defaultBrand?.slug ?? '',
      targetBrandName: defaultBrand?.name ?? '',
      targetProductLineId: defaultLine?.id ?? '',
      targetProductLineSlug: defaultLine?.slug ?? '',
      targetProductLineName: defaultLine?.nameVi ?? '',
      targetCollectionSlug: '',
      flashCampaignSlug: preCampaign?.slug ?? '',
      enableHeroFilmstrip: true,
      enableTryonLineCta: true,
      featuredLineItems: [],
      displayMode: preCampaign
        ? normalizeHeroDisplayMode(preCampaign.displayMode)
        : HeroDisplayMode.CAROUSEL_SLIDE,
      autoSlideIntervalMs: String(
        clampAutoSlideIntervalMs(preCampaign?.autoSlideIntervalMs),
      ),
      includeFallbackInCarousel: Boolean(preCampaign?.includeFallbackInCarousel),
      categoryPillLabel: preCampaign?.categoryPillLabel ?? '',
      priority: kind === HeroSlotKind.CAMPAIGN_TAKEOVER ? '100' : '0',
      eyebrowText: preCampaign
        ? `CHIẾN DỊCH · ${preCampaign.code}`
        : EMPTY_SLOT_FORM.eyebrowText,
      headlineVi: preCampaign?.name ?? EMPTY_SLOT_FORM.headlineVi,
      subheadlineVi: preCampaign?.subtitle ?? EMPTY_SLOT_FORM.subheadlineVi,
      primaryCtaLabel: suggestedLabel,
      primaryCtaUrl: canonicalUrl,
      posterImageUrl:
        preCampaign?.heroBannerUrl || liveActiveSlot?.posterImageUrl || '',
      videoDesktopUrl:
        kind === HeroSlotKind.DEFAULT_FALLBACK
          ? liveActiveSlot?.videoDesktopUrl || ''
          : '',
      showCountdown: kind === HeroSlotKind.CAMPAIGN_TAKEOVER,
      startsAt: toLocalDtInput(preCampaign?.startsAt),
      endsAt: toLocalDtInput(preCampaign?.endsAt),
      status:
        kind === HeroSlotKind.CAMPAIGN_TAKEOVER
          ? HeroSlotStatus.SCHEDULED
          : HeroSlotStatus.ACTIVE,
    });
    setShowAdvancedForm(false);
    setQuickLineModalOpen(false);
    setSlotModalOpen(true);
  };

  const openEditStageSlot = (slot: HeroStageSlotDto) => {
    const theme = slot.moodOverlay?.ambientTheme ?? 'ATELIER_WARM';
    const preset = MOOD_PRESETS[theme] ?? MOOD_PRESETS.ATELIER_WARM;
    const scope =
      slot.targetScope ??
      (slot.targetProductLineId
        ? HeroTargetScope.BRAND_PRODUCT_LINE
        : slot.targetCollectionSlug
          ? HeroTargetScope.SEASONAL_COLLECTION
          : HeroTargetScope.CUSTOM_URL);
    const derivedFlashSlug =
      scope === HeroTargetScope.FLASH_SALE_CAMPAIGN
        ? slot.campaignSlug ||
          (slot.primaryCtaUrl?.startsWith('/khuyen-mai/')
            ? slot.primaryCtaUrl.replace(/^\/khuyen-mai\//, '').split('/')[0] ?? ''
            : '')
        : slot.campaignSlug ?? '';

    const matchedLine = slot.targetProductLineId
      ? productLineById.get(slot.targetProductLineId) ?? null
      : null;
    const effectiveBrandId = slot.targetBrandId ?? matchedLine?.brandId ?? '';
    const matchedBrand = effectiveBrandId
      ? brandById.get(effectiveBrandId) ?? null
      : null;

    setCtaLabelTouched(Boolean(slot.primaryCtaLabel?.trim()));
    setSlotForm({
      id: slot.id,
      slotKind: slot.slotKind,
      campaignId: slot.campaignId ?? '',
      targetScope: scope,
      targetBrandId: effectiveBrandId,
      targetBrandSlug: slot.targetBrandSlug ?? matchedBrand?.slug ?? '',
      targetBrandName: slot.targetBrandName ?? matchedBrand?.name ?? '',
      targetProductLineId: slot.targetProductLineId ?? '',
      targetProductLineSlug:
        slot.targetProductLineSlug ?? matchedLine?.slug ?? '',
      targetProductLineName:
        slot.targetProductLineName ?? matchedLine?.nameVi ?? '',
      targetCollectionSlug: slot.targetCollectionSlug ?? '',
      flashCampaignSlug: derivedFlashSlug,
      enableHeroFilmstrip: slot.enableHeroFilmstrip !== false,
      enableTryonLineCta: slot.enableTryonLineCta !== false,
      featuredLineItems: toFeaturedLineItemDrafts(slot.featuredLineItems),
      displayMode: normalizeHeroDisplayMode(slot.displayMode),
      autoSlideIntervalMs: String(
        clampAutoSlideIntervalMs(slot.autoSlideIntervalMs),
      ),
      includeFallbackInCarousel: Boolean(slot.includeFallbackInCarousel),
      categoryPillLabel: slot.categoryPillLabel ?? '',
      priority: String(slot.priority ?? 0),
      eyebrowText: slot.eyebrowText ?? '',
      headlineVi: slot.headlineVi ?? '',
      subheadlineVi: slot.subheadlineVi ?? '',
      primaryCtaLabel: slot.primaryCtaLabel ?? '',
      primaryCtaUrl:
        scope === HeroTargetScope.BRAND_PRODUCT_LINE &&
        (slot.targetBrandSlug || matchedBrand?.slug) &&
        (slot.targetProductLineSlug || matchedLine?.slug)
          ? buildCanonicalProductLineUrl(
              slot.targetBrandSlug ?? matchedBrand?.slug,
              slot.targetProductLineSlug ?? matchedLine?.slug,
            )
          : slot.primaryCtaUrl ?? '',
      secondaryCtaLabel: slot.secondaryCtaLabel ?? '',
      secondaryCtaUrl: slot.secondaryCtaUrl ?? '',
      posterImageAssetId: slot.posterImageAssetId ?? null,
      posterImageUrl: slot.posterImageUrl ?? '',
      videoDesktopAssetId: slot.videoDesktopAssetId ?? null,
      videoDesktopUrl: slot.videoDesktopUrl ?? '',
      videoMobileAssetId: slot.videoMobileAssetId ?? null,
      videoMobileUrl: slot.videoMobileUrl ?? '',
      ambientTheme: theme,
      accentColorHex:
        slot.moodOverlay?.accentColorHex ?? preset.accentColorHex,
      textColorHex: slot.moodOverlay?.textColorHex ?? preset.textColorHex,
      scrimGradient: slot.moodOverlay?.scrimGradient ?? preset.scrimGradient,
      vignetteOpacity:
        typeof slot.moodOverlay?.vignetteOpacity === 'number'
          ? slot.moodOverlay.vignetteOpacity
          : preset.vignetteOpacity,
      onVideoMissingPolicy:
        slot.onVideoMissingPolicy ?? OnVideoMissingPolicy.FALLBACK_TO_POSTER,
      showCountdown: Boolean(slot.showCountdown),
      startsAt: toLocalDtInput(slot.startsAt),
      endsAt: toLocalDtInput(slot.endsAt),
      status: slot.status,
    });
    setShowAdvancedForm(false);
    setQuickLineModalOpen(false);
    setSlotModalOpen(true);
  };

  const handleChangeTargetScope = (nextScope: HeroTargetScope) => {
    setSlotForm((prev) => {
      if (nextScope === HeroTargetScope.BRAND_PRODUCT_LINE) {
        const brand =
          (prev.targetBrandId ? brandById.get(prev.targetBrandId) : null) ??
          brandById.get(DEFAULT_ATELIER_BRAND_ID) ??
          brands[0] ??
          null;
        const line =
          (prev.targetProductLineId
            ? productLineById.get(prev.targetProductLineId)
            : null) ??
          (brand
            ? productLines.find((l) => l.brandId === brand.id) ?? null
            : null);
        return {
          ...prev,
          targetScope: nextScope,
          targetBrandId: brand?.id ?? prev.targetBrandId,
          targetBrandSlug: brand?.slug ?? prev.targetBrandSlug,
          targetBrandName: brand?.name ?? prev.targetBrandName,
          targetProductLineId: line?.id ?? prev.targetProductLineId,
          targetProductLineSlug: line?.slug ?? prev.targetProductLineSlug,
          targetProductLineName: line?.nameVi ?? prev.targetProductLineName,
          primaryCtaUrl:
            brand && line
              ? buildCanonicalProductLineUrl(brand.slug, line.slug)
              : prev.primaryCtaUrl,
          primaryCtaLabel:
            !ctaLabelTouched && line
              ? buildSuggestedLineCtaLabel(line.nameVi)
              : prev.primaryCtaLabel,
        };
      }

      if (nextScope === HeroTargetScope.SEASONAL_COLLECTION) {
        const slug = prev.targetCollectionSlug || collections[0]?.slug || '';
        const col = collections.find((c) => c.slug === slug) ?? null;
        return {
          ...prev,
          targetScope: nextScope,
          targetCollectionSlug: slug,
          primaryCtaUrl: buildCanonicalCollectionUrl(slug),
          primaryCtaLabel:
            !ctaLabelTouched && col
              ? `Khám phá ${col.name}`
              : prev.primaryCtaLabel,
        };
      }

      if (nextScope === HeroTargetScope.FLASH_SALE_CAMPAIGN) {
        const matchedCamp =
          (prev.campaignId ? campaignById.get(prev.campaignId) : null) ??
          campaigns.find((c) => c.slug === prev.flashCampaignSlug) ??
          campaigns[0] ??
          null;
        const slug = matchedCamp?.slug ?? prev.flashCampaignSlug;
        return {
          ...prev,
          targetScope: nextScope,
          flashCampaignSlug: slug,
          primaryCtaUrl: buildCanonicalCampaignUrl(slug),
          primaryCtaLabel:
            !ctaLabelTouched && matchedCamp
              ? `Săn ưu đãi ${matchedCamp.name}`
              : prev.primaryCtaLabel,
        };
      }

      return {
        ...prev,
        targetScope: nextScope,
      };
    });
  };

  const handleChangeTargetBrand = (brandId: string) => {
    const brand = brandById.get(brandId) ?? null;
    const firstLine = brand
      ? productLines.find((l) => l.brandId === brand.id) ?? null
      : null;

    setSlotForm((prev) => ({
      ...prev,
      targetBrandId: brand?.id ?? '',
      targetBrandSlug: brand?.slug ?? '',
      targetBrandName: brand?.name ?? '',
      targetProductLineId: firstLine?.id ?? '',
      targetProductLineSlug: firstLine?.slug ?? '',
      targetProductLineName: firstLine?.nameVi ?? '',
      featuredLineItems: [],
      primaryCtaUrl:
        brand && firstLine
          ? buildCanonicalProductLineUrl(brand.slug, firstLine.slug)
          : '/bo-suu-tap',
      primaryCtaLabel:
        firstLine &&
        (!ctaLabelTouched ||
          prev.primaryCtaLabel.startsWith('Khám phá '))
          ? buildSuggestedLineCtaLabel(firstLine.nameVi)
          : prev.primaryCtaLabel,
    }));
  };

  const handleChangeTargetLine = (lineId: string) => {
    const line = productLineById.get(lineId) ?? null;
    const brand =
      (line?.brandId ? brandById.get(line.brandId) : null) ??
      selectedBrandForModal;

    setSlotForm((prev) => ({
      ...prev,
      targetBrandId: brand?.id ?? prev.targetBrandId,
      targetBrandSlug: brand?.slug ?? prev.targetBrandSlug,
      targetBrandName: brand?.name ?? prev.targetBrandName,
      targetProductLineId: line?.id ?? '',
      targetProductLineSlug: line?.slug ?? '',
      targetProductLineName: line?.nameVi ?? '',
      featuredLineItems:
        prev.targetProductLineId === lineId ? prev.featuredLineItems : [],
      primaryCtaUrl:
        brand && line
          ? buildCanonicalProductLineUrl(brand.slug, line.slug)
          : prev.primaryCtaUrl,
      primaryCtaLabel:
        line &&
        (!ctaLabelTouched ||
          prev.primaryCtaLabel.startsWith('Khám phá ') ||
          !prev.primaryCtaLabel.trim())
          ? buildSuggestedLineCtaLabel(line.nameVi)
          : prev.primaryCtaLabel,
    }));
  };

  const handleQuickLineCreated = (createdLine: BrandProductLineDto) => {
    setProductLines((prev) => {
      const exists = prev.some((l) => l.id === createdLine.id);
      return exists
        ? prev.map((l) => (l.id === createdLine.id ? createdLine : l))
        : [createdLine, ...prev];
    });
    const brand =
      brandById.get(createdLine.brandId) ?? selectedBrandForModal;
    setSlotForm((prev) => ({
      ...prev,
      targetScope: HeroTargetScope.BRAND_PRODUCT_LINE,
      targetBrandId: brand?.id ?? createdLine.brandId,
      targetBrandSlug: brand?.slug ?? createdLine.brandSlug ?? prev.targetBrandSlug,
      targetBrandName: brand?.name ?? createdLine.brandName ?? prev.targetBrandName,
      targetProductLineId: createdLine.id,
      targetProductLineSlug: createdLine.slug,
      targetProductLineName: createdLine.nameVi,
      featuredLineItems: [],
      primaryCtaUrl: buildCanonicalProductLineUrl(
        brand?.slug ?? createdLine.brandSlug,
        createdLine.slug,
      ),
      primaryCtaLabel: buildSuggestedLineCtaLabel(createdLine.nameVi),
    }));
    setQuickLineModalOpen(false);
    setReadinessReloadNonce((n) => n + 1);
  };

  const handleChangeCollectionSlug = (slug: string) => {
    const col = collections.find((c) => c.slug === slug) ?? null;
    setSlotForm((prev) => ({
      ...prev,
      targetCollectionSlug: slug,
      primaryCtaUrl: buildCanonicalCollectionUrl(slug),
      primaryCtaLabel:
        col && (!ctaLabelTouched || prev.primaryCtaLabel.startsWith('Khám phá '))
          ? `Khám phá ${col.name}`
          : prev.primaryCtaLabel,
    }));
  };

  const handleSelectFlashCampaignSlug = (slug: string) => {
    const camp = campaigns.find((c) => c.slug === slug) ?? null;
    setSlotForm((prev) => ({
      ...prev,
      flashCampaignSlug: slug,
      primaryCtaUrl: buildCanonicalCampaignUrl(slug),
      primaryCtaLabel:
        camp && !ctaLabelTouched
          ? `Săn ưu đãi ${camp.name}`
          : prev.primaryCtaLabel,
    }));
  };

  const handleSelectCampaignInForm = (campaignId: string) => {
    const camp = campaignById.get(campaignId) ?? null;
    setSlotForm((prev) => {
      if (!camp) return { ...prev, campaignId };
      const shouldSyncCampaignUrl =
        prev.targetScope === HeroTargetScope.FLASH_SALE_CAMPAIGN;
      return {
        ...prev,
        campaignId,
        flashCampaignSlug: camp.slug,
        displayMode: prev.id
          ? prev.displayMode
          : normalizeHeroDisplayMode(camp.displayMode),
        autoSlideIntervalMs: prev.id
          ? prev.autoSlideIntervalMs
          : String(clampAutoSlideIntervalMs(camp.autoSlideIntervalMs)),
        categoryPillLabel:
          prev.categoryPillLabel || camp.categoryPillLabel || '',
        eyebrowText: prev.id ? prev.eyebrowText : `CHIẾN DỊCH · ${camp.code}`,
        headlineVi: prev.id && prev.headlineVi ? prev.headlineVi : camp.name,
        subheadlineVi:
          prev.id && prev.subheadlineVi
            ? prev.subheadlineVi
            : camp.subtitle ?? prev.subheadlineVi,
        primaryCtaUrl: shouldSyncCampaignUrl
          ? buildCanonicalCampaignUrl(camp.slug)
          : prev.primaryCtaUrl,
        posterImageUrl: prev.posterImageUrl || camp.heroBannerUrl || '',
        startsAt: prev.startsAt || toLocalDtInput(camp.startsAt),
        endsAt: prev.endsAt || toLocalDtInput(camp.endsAt),
      };
    });
  };

  const handleUploadSlotMedia = async (
    field: 'poster' | 'videoDesktop' | 'videoMobile',
    file: File | undefined,
  ) => {
    if (!file) return;
    const isVideoField = field === 'videoDesktop' || field === 'videoMobile';
    const mime =
      file.type ||
      (file.name.toLowerCase().endsWith('.webm')
        ? 'video/webm'
        : file.name.toLowerCase().endsWith('.mp4')
          ? 'video/mp4'
          : 'image/png');

    if (isVideoField) {
      if (
        !(HERO_VIDEO_ALLOWED_MIME_TYPES as readonly string[]).includes(mime)
      ) {
        notify({
          kind: 'error',
          title: 'ĐỊNH DẠNG VIDEO KHÔNG HỢP LỆ',
          message:
            'Chỉ hỗ trợ tệp video MP4 hoặc WebM cho Video nền Trang chủ.',
        });
        return;
      }
      if (file.size > HERO_VIDEO_MAX_SIZE_BYTES) {
        notify({
          kind: 'error',
          title: 'VIDEO VƯỢT QUÁ 25 MB',
          message:
            'Vui lòng nén video xuống dưới 25 MB để tải nhanh mượt trên Trang chủ.',
        });
        return;
      }
    }

    setSlotUploadingField(field);
    const assetType =
      field === 'poster' ? MediaAssetType.HERO_POSTER : MediaAssetType.HERO_VIDEO;
    const fd = new FormData();
    fd.append('file', file, file.name);
    fd.append('assetType', assetType);
    fd.append('fileName', file.name);
    fd.append('mimeType', mime);

    const res = await adminFetch<
      MediaAssetDto & { url?: string; assetId?: string }
    >('/api/v1/admin/media/upload', {
      method: 'POST',
      timeoutMs: 60_000,
      body: fd,
    });
    setSlotUploadingField(null);

    if (res.ok && res.data) {
      const url = resolveMediaAssetUrl(res.data) ?? '';
      const assetId = res.data.id || res.data.assetId || null;
      setSlotForm((prev) => {
        if (field === 'poster') {
          return { ...prev, posterImageUrl: url, posterImageAssetId: assetId };
        }
        if (field === 'videoDesktop') {
          return {
            ...prev,
            videoDesktopUrl: url,
            videoDesktopAssetId: assetId,
          };
        }
        return { ...prev, videoMobileUrl: url, videoMobileAssetId: assetId };
      });
      notify({
        kind: 'success',
        title: 'TẢI LÊN THÀNH CÔNG',
        message: `Đã tải ${file.name} lên kho lưu trữ ảnh và gắn vào Trang chủ.`,
      });
    } else {
      notify({
        kind: 'error',
        title: 'TẢI LÊN THẤT BẠI',
        message: res.error?.message || 'Không thể tải tệp lên kho lưu trữ ảnh.',
      });
    }
  };

  const handleSaveStageSlot = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!slotForm.headlineVi.trim()) {
      notify({
        kind: 'error',
        title: 'THIẾU TIÊU ĐỀ',
        message: 'Vui lòng nhập tiêu đề chính hiển thị trên Trang chủ.',
      });
      return;
    }
    if (
      slotForm.slotKind === HeroSlotKind.CAMPAIGN_TAKEOVER &&
      !slotForm.campaignId.trim()
    ) {
      notify({
        kind: 'error',
        title: 'CHƯA CHỌN CHIẾN DỊCH',
        message:
          'Vui lòng chọn Chiến dịch gắn với video này (hoặc đổi sang loại "Video Mặc định").',
      });
      return;
    }

    if (slotForm.targetScope === HeroTargetScope.BRAND_PRODUCT_LINE) {
      if (!slotForm.targetBrandId.trim() || !slotForm.targetProductLineId.trim()) {
        notify({
          kind: 'error',
          title: 'CHƯA CHỌN THƯƠNG HIỆU & DÒNG SẢN PHẨM',
          message:
            'Vui lòng chọn đầy đủ Thương hiệu quảng bá và Dòng sản phẩm hiển thị (hoặc chọn phạm vi đích khác).',
        });
        return;
      }
      if (publishGuard.isPublishBlocked) {
        notify({
          kind: 'error',
          title: 'KHÓA LƯU DO BẢN QUYỀN QUÁ HẠN',
          message:
            publishGuard.blockReasonVi ||
            'Không thể phát sóng hoặc lên lịch khi bản quyền dòng sản phẩm đã quá hạn.',
        });
        return;
      }
      if (cueValidation.hasError) {
        notify({
          kind: 'error',
          title: 'MỐC GIÂY VIDEO KHÔNG HỢP LỆ',
          message:
            'Vui lòng kiểm tra mục Ghim mẫu trong Video: "Đến giây" phải lớn hơn hoặc bằng "Từ giây".',
        });
        return;
      }
    }

    const selectedBrand = slotForm.targetBrandId
      ? brandById.get(slotForm.targetBrandId) ?? null
      : null;
    const selectedLine = slotForm.targetProductLineId
      ? productLineById.get(slotForm.targetProductLineId) ?? null
      : null;

    const isBrandLineScope =
      slotForm.targetScope === HeroTargetScope.BRAND_PRODUCT_LINE;
    const effectiveBrandSlug =
      selectedBrand?.slug || slotForm.targetBrandSlug.trim() || null;
    const effectiveBrandName =
      selectedBrand?.name || slotForm.targetBrandName.trim() || null;
    const effectiveLineSlug =
      selectedLine?.slug || slotForm.targetProductLineSlug.trim() || null;
    const effectiveLineName =
      selectedLine?.nameVi || slotForm.targetProductLineName.trim() || null;

    const resolvedPrimaryCtaUrl =
      isBrandLineScope && effectiveBrandSlug && effectiveLineSlug
        ? buildCanonicalProductLineUrl(effectiveBrandSlug, effectiveLineSlug)
        : slotForm.primaryCtaUrl.trim() || null;

    setSlotSaving(true);
    const payload = {
      slotKind: slotForm.slotKind,
      campaignId:
        slotForm.slotKind === HeroSlotKind.CAMPAIGN_TAKEOVER
          ? slotForm.campaignId.trim() || null
          : null,
      targetScope: slotForm.targetScope,
      targetBrandId: isBrandLineScope ? slotForm.targetBrandId || null : null,
      targetBrandSlug: isBrandLineScope ? effectiveBrandSlug : null,
      targetBrandName: isBrandLineScope ? effectiveBrandName : null,
      targetProductLineId: isBrandLineScope
        ? slotForm.targetProductLineId || null
        : null,
      targetProductLineSlug: isBrandLineScope ? effectiveLineSlug : null,
      targetProductLineName: isBrandLineScope ? effectiveLineName : null,
      targetCollectionSlug:
        slotForm.targetScope === HeroTargetScope.SEASONAL_COLLECTION
          ? slotForm.targetCollectionSlug.trim() || null
          : null,
      enableHeroFilmstrip: isBrandLineScope
        ? slotForm.enableHeroFilmstrip
        : false,
      enableTryonLineCta: isBrandLineScope
        ? slotForm.enableTryonLineCta
        : false,
      featuredLineItems: isBrandLineScope
        ? serializeFeaturedLineItems(slotForm.featuredLineItems)
        : [],
      displayMode: slotForm.displayMode,
      autoSlideIntervalMs: clampAutoSlideIntervalMs(
        slotForm.autoSlideIntervalMs,
      ),
      includeFallbackInCarousel: Boolean(slotForm.includeFallbackInCarousel),
      categoryPillLabel:
        slotForm.categoryPillLabel.trim().slice(0, 64) || null,
      priority: Math.max(0, Math.round(Number(slotForm.priority || 0))),
      eyebrowText: slotForm.eyebrowText.trim() || null,
      headlineVi: slotForm.headlineVi.trim(),
      subheadlineVi: slotForm.subheadlineVi.trim() || null,
      primaryCtaLabel: slotForm.primaryCtaLabel.trim() || null,
      primaryCtaUrl: resolvedPrimaryCtaUrl,
      secondaryCtaLabel: slotForm.secondaryCtaLabel.trim() || null,
      secondaryCtaUrl: slotForm.secondaryCtaUrl.trim() || null,
      posterImageAssetId: slotForm.posterImageAssetId || null,
      posterImageUrl: slotForm.posterImageUrl.trim() || null,
      videoDesktopAssetId: slotForm.videoDesktopAssetId || null,
      videoDesktopUrl: slotForm.videoDesktopUrl.trim() || null,
      videoMobileAssetId: slotForm.videoMobileAssetId || null,
      videoMobileUrl: slotForm.videoMobileUrl.trim() || null,
      moodOverlay: {
        ambientTheme: slotForm.ambientTheme,
        accentColorHex: slotForm.accentColorHex.trim() || '#E4E4E7',
        textColorHex: slotForm.textColorHex.trim() || '#FFFFFF',
        scrimGradient: slotForm.scrimGradient.trim() || null,
        vignetteOpacity: slotForm.vignetteOpacity,
      },
      onVideoMissingPolicy: slotForm.onVideoMissingPolicy,
      showCountdown: slotForm.showCountdown,
      startsAt:
        slotForm.slotKind === HeroSlotKind.CAMPAIGN_TAKEOVER
          ? toIsoOrUndefined(slotForm.startsAt)
          : undefined,
      endsAt:
        slotForm.slotKind === HeroSlotKind.CAMPAIGN_TAKEOVER
          ? toIsoOrUndefined(slotForm.endsAt)
          : undefined,
      status: slotForm.status,
    };

    const isEdit = Boolean(slotForm.id);
    const res = await adminFetch<HeroStageSlotDto>(
      isEdit
        ? `/api/v1/admin/hero-stage-slots/${encodeURIComponent(slotForm.id!)}`
        : '/api/v1/admin/hero-stage-slots',
      {
        method: isEdit ? 'PATCH' : 'POST',
        body: JSON.stringify(payload),
      },
    );
    setSlotSaving(false);

    if (res.ok) {
      setSlotModalOpen(false);
      notify({
        kind: 'success',
        title: isEdit ? 'ĐÃ CẬP NHẬT VIDEO TRANG CHỦ' : 'ĐÃ TẠO VIDEO TRANG CHỦ MỚI',
        message: `Đã lưu "${slotForm.headlineVi}" · Đồng bộ tức thời (< 1s) lên Trang chủ cửa hàng.`,
      });
      await refreshAllHeroData();
      onRefreshOverview?.();
    } else {
      notify({
        kind: 'error',
        title: 'LƯU THẤT BẠI',
        message: res.error?.message || 'Không thể lưu cấu hình Video Hero.',
      });
    }
  };

  const handleQuickToggleStatus = async (slot: HeroStageSlotDto) => {
    const isCurrentlyActive = slot.status === HeroSlotStatus.ACTIVE;
    if (
      isCurrentlyActive &&
      slot.slotKind === HeroSlotKind.DEFAULT_FALLBACK &&
      activeDefaultFallbackCount <= 1
    ) {
      notify({
        kind: 'error',
        title: 'KHÔNG THỂ TẠM DỪNG',
        message:
          'Trang chủ luôn cần tối thiểu 1 Video Mặc định ở trạng thái Đang phát để làm nền dự phòng.',
      });
      return;
    }

    const nextStatus = isCurrentlyActive
      ? HeroSlotStatus.PAUSED
      : HeroSlotStatus.ACTIVE;
    setSlotTogglingId(slot.id);
    const res = await adminFetch<HeroStageSlotDto>(
      `/api/v1/admin/hero-stage-slots/${encodeURIComponent(slot.id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ status: nextStatus }),
      },
    );
    setSlotTogglingId(null);
    if (res.ok) {
      notify({
        kind: 'success',
        title:
          nextStatus === HeroSlotStatus.ACTIVE
            ? 'ĐÃ BẬT PHÁT SÓNG'
            : 'ĐÃ TẠM DỪNG',
        message: `Đã chuyển "${slot.headlineVi}" sang trạng thái ${SLOT_STATUS_LABELS[nextStatus]}.`,
      });
      await refreshAllHeroData();
      onRefreshOverview?.();
    } else {
      notify({
        kind: 'error',
        title: 'ĐỔI TRẠNG THÁI THẤT BẠI',
        message: res.error?.message || 'Không thể cập nhật trạng thái phát sóng.',
      });
    }
  };

  const handleDeleteStageSlot = async (slot: HeroStageSlotDto) => {
    if (
      slot.slotKind === HeroSlotKind.DEFAULT_FALLBACK &&
      defaultFallbackCount <= 1
    ) {
      notify({
        kind: 'error',
        title: 'KHÓA BẢO VỆ MẶC ĐỊNH',
        message:
          'Không thể xóa Video Mặc định cuối cùng — Trang chủ luôn cần tối thiểu 1 bản ghi dự phòng.',
      });
      return;
    }
    setSlotDeletingId(slot.id);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/hero-stage-slots/${encodeURIComponent(slot.id)}`,
      { method: 'DELETE' },
    );
    setSlotDeletingId(null);
    if (res.ok) {
      notify({
        kind: 'success',
        title: 'ĐÃ XÓA LỊCH PHÁT SÓNG',
        message: `Đã xóa "${slot.headlineVi}" và làm mới cache Trang chủ tức thì.`,
      });
      await refreshAllHeroData();
      onRefreshOverview?.();
    } else {
      notify({
        kind: 'error',
        title: 'XÓA THẤT BẠI',
        message: res.error?.message || 'Không thể xóa mục này.',
      });
    }
  };

  const handleOpenTimeTravelPreview = async (
    slot?: HeroStageSlotDto | null,
    customLocalDt?: string,
  ) => {
    const atIso =
      toIsoOrUndefined(customLocalDt ?? previewAtLocal) ??
      slot?.startsAt ??
      new Date().toISOString();
    setPreviewBusy(true);
    const res = await adminFetch<HeroPreviewTokenResponse>(
      '/api/v1/admin/hero-stage-slots/preview-token',
      {
        method: 'POST',
        body: JSON.stringify({
          campaignId: slot?.campaignId ?? null,
          slotId: slot?.id ?? null,
          at: atIso,
          ttlSeconds: 900,
        }),
      },
    );
    setPreviewBusy(false);

    if (res.ok && res.data?.token) {
      const url = new URL(`${STOREFRONT_BASE_URL}/`);
      if (slot?.campaignId) {
        url.searchParams.set('preview_campaign_id', slot.campaignId);
      }
      if (slot?.id) {
        url.searchParams.set('preview_slot_id', slot.id);
      }
      url.searchParams.set('at', res.data.at || atIso);
      url.searchParams.set('token', res.data.token);
      window.open(url.toString(), '_blank', 'noopener,noreferrer');
      notify({
        kind: 'success',
        title: 'ĐANG MỞ XEM THỬ TRANG CHỦ',
        message: `Mở xem trước tại mốc ${formatVnDateTime(res.data.at || atIso)} trong tab mới.`,
      });
    } else {
      notify({
        kind: 'error',
        title: 'XEM THỬ THẤT BẠI',
        message:
          res.error?.message ||
          'Không thể tạo đường dẫn xem thử cho mốc thời gian này.',
      });
    }
  };

  // --- Media Picker filtering ---
  const filteredMediaAssets = useMemo(() => {
    const q = mediaSearch.trim().toLowerCase();
    return mediaAssets.filter((asset) => {
      if (mediaTypeFilter !== 'ALL' && asset.assetType !== mediaTypeFilter) {
        return false;
      }
      if (q) {
        const hay =
          `${asset.originalKey} ${asset.assetType} ${asset.publicUrl ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [mediaAssets, mediaSearch, mediaTypeFilter]);

  const mediaPickerPag = usePagination(filteredMediaAssets, {
    defaultPageSize: 12,
    pageSizeOptions: [6, 12, 24, 48],
    resetDeps: [mediaSearch, mediaTypeFilter, Boolean(pickerTarget)],
  });

  // --- Theme Tokens ---
  const cardCls = 'border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text)]';
  const subCardCls = 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]';
  const mutedCls = 'text-[var(--adm-text-muted)]';
  const secondaryCls = 'text-[var(--adm-text-muted)]';
  const goldTextCls = 'text-[var(--adm-text)]';
  const inputCls = 'border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text)] placeholder:text-[var(--adm-text-muted)] focus:border-[var(--adm-text)]';

  const liveOverlay = useMemo(
    () => resolvePreviewOverlay(liveActiveSlot),
    [liveActiveSlot],
  );
  const rotationPreview = useMemo(
    () =>
      resolveAdminCarouselRotationPreview({
        stageSlots,
        liveStage,
      }),
    [stageSlots, liveStage],
  );
  const liveVideoUrl = liveActiveSlot?.videoDesktopUrl?.trim() || null;
  const livePosterUrl = liveActiveSlot?.posterImageUrl?.trim() || null;

  const activeFilterCampaign =
    slotCampaignFilter !== 'ALL'
      ? campaignById.get(slotCampaignFilter) ?? null
      : null;

  return (
    <div data-testid="hero-stage-hub" className="space-y-4">
      {/* Compact ~56px 1-Line Header + Top-Right Create CTAs */}
      <section className={`rounded-2xl border px-4 py-3 ${cardCls}`}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-2.5">
            <h2 className="text-lg font-semibold tracking-tight">
              Video &amp; Băng chuyền Trang chủ
            </h2>
            <span
              data-testid="hero-hub-subtab-stage"
              className="rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--adm-text)]"
            >
              {stageSlots.length} lịch phát sóng
            </span>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <a
              href={buildStorefrontLiveUrl('/')}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="admin-view-on-storefront-link"
              className="whitespace-nowrap rounded-lg border border-emerald-500/35 bg-emerald-500/12 px-3 py-1.5 text-xs font-semibold text-emerald-700 transition-colors hover:bg-emerald-500/20 dark:text-emerald-300"
            >
              Xem Trang chủ ↗
            </a>
            <a
              href={buildStorefrontLiveUrl('/phoi-do')}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="admin-view-on-storefront-lookbook-link"
              className="whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-1.5 text-xs font-medium text-[var(--adm-text)] transition-colors hover:border-[var(--adm-text)]"
            >
              Xem Phối đồ ↗
            </a>
            {onNavigateTab ? (
              <button
                type="button"
                onClick={() => onNavigateTab('model-styling-studio')}
                className="rounded-lg border border-[var(--adm-border-strong)] px-3 py-1.5 text-xs font-medium transition-colors hover:border-[var(--adm-text)]"
              >
                Mở Phối Đồ &amp; Lookbook
              </button>
            ) : null}
            <button
              type="button"
              data-testid="hero-campaign-create-btn"
              onClick={() => openCreateSlot(HeroSlotKind.CAMPAIGN_TAKEOVER)}
              className="whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-1.5 text-xs font-semibold text-[var(--adm-text)] transition hover:border-[var(--adm-text)]"
            >
              + Lên lịch video chiến dịch
            </button>
            <button
              type="button"
              data-testid="hero-fallback-create-btn"
              onClick={() => openCreateSlot(HeroSlotKind.DEFAULT_FALLBACK)}
              className="whitespace-nowrap rounded-lg bg-[var(--adm-text)] px-3.5 py-1.5 text-xs font-semibold text-[var(--adm-surface)] transition hover:opacity-90"
            >
              + Thêm video mặc định
            </button>
          </div>
        </div>
      </section>

      <div className="space-y-4">
          {/* Active Campaign Filter Banner */}
          {activeFilterCampaign ? (
            <div
              className={`flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--adm-border-strong)] px-4 py-2.5 text-xs ${subCardCls}`}
            >
              <span>
                Đang lọc video Trang chủ của chiến dịch:{' '}
                <strong className={goldTextCls}>
                  {activeFilterCampaign.name} ({activeFilterCampaign.code})
                </strong>
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => openCreateSlot(HeroSlotKind.CAMPAIGN_TAKEOVER)}
                  className="rounded-lg bg-[var(--adm-text)] px-3 py-1 text-[11px] font-semibold text-[var(--adm-surface)]"
                >
                  + Gắn video cho chiến dịch này
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setSlotCampaignFilter('ALL');
                    setSlotKindFilter('ALL');
                  }}
                  className="rounded-lg border border-[var(--adm-border-strong)] px-3 py-1 text-[11px]"
                >
                  Xem tất cả
                </button>
              </div>
            </div>
          ) : null}

          {/* List-First Paginated Master Broadcast Schedule Table */}
          <section
            data-testid="hero-stage-schedule-panel"
            className={`overflow-hidden rounded-2xl border ${cardCls}`}
          >
            {/* Filter Bar */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--adm-border)] px-4 py-3">
              <div className="flex flex-wrap items-center gap-1.5">
                {(
                  [
                    ['ALL', `Tất cả (${stageSlots.length})`],
                    [
                      HeroSlotKind.CAMPAIGN_TAKEOVER,
                      `Theo chiến dịch (${stageSlots.filter((s) => s.slotKind === HeroSlotKind.CAMPAIGN_TAKEOVER).length})`,
                    ],
                    [
                      HeroSlotKind.DEFAULT_FALLBACK,
                      `Video mặc định (${defaultFallbackCount})`,
                    ],
                  ] as const
                ).map(([k, lbl]) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => {
                      setSlotKindFilter(k);
                      if (k === HeroSlotKind.DEFAULT_FALLBACK) {
                        setSlotCampaignFilter('ALL');
                      }
                    }}
                    className={`rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
                      slotKindFilter === k
                        ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                        : 'border border-[var(--adm-border-strong)]'
                    }`}
                  >
                    {lbl}
                  </button>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {campaigns.length > 0 ? (
                  <select
                    value={slotCampaignFilter}
                    onChange={(e) => {
                      const val = e.target.value;
                      setSlotCampaignFilter(val);
                      if (val !== 'ALL') {
                        setSlotKindFilter(HeroSlotKind.CAMPAIGN_TAKEOVER);
                      }
                    }}
                    aria-label="Lọc theo Chiến dịch"
                    className={`max-w-[200px] rounded-lg border px-3 py-1.5 text-xs outline-none ${inputCls}`}
                  >
                    <option value="ALL">Mọi chiến dịch</option>
                    {campaigns.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                ) : null}

                <select
                  value={slotStatusFilter}
                  onChange={(e) =>
                    setSlotStatusFilter(
                      e.target.value as 'ALL' | HeroSlotStatus,
                    )
                  }
                  aria-label="Lọc trạng thái phát sóng"
                  className={`rounded-lg border px-3 py-1.5 text-xs outline-none ${inputCls}`}
                >
                  <option value="ALL">Mọi trạng thái</option>
                  {Object.values(HeroSlotStatus).map((st) => (
                    <option key={st} value={st}>
                      {SLOT_STATUS_LABELS[st]}
                    </option>
                  ))}
                </select>

                <input
                  type="search"
                  value={slotSearch}
                  onChange={(e) => setSlotSearch(e.target.value)}
                  placeholder="Tìm tiêu đề, chiến dịch..."
                  className={`w-48 rounded-lg border px-3 py-1.5 text-xs outline-none ${inputCls}`}
                />

                <button
                  type="button"
                  onClick={() => void refreshAllHeroData()}
                  disabled={slotsLoading}
                  className="shrink-0 rounded-lg border border-[var(--adm-border-strong)] px-3 py-1.5 text-xs font-medium disabled:opacity-50"
                >
                  {slotsLoading ? 'Đang tải...' : 'Làm mới'}
                </button>
              </div>
            </div>

            {/* Table Wrapper */}
            <div className="overflow-x-auto w-full">
              <table className="w-full text-left text-xs">
                <thead
                  className={`text-[10px] uppercase tracking-[0.14em] ${
                    'border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                  }`}
                >
                  <tr>
                    <th className="px-4 py-3">Xem trước &amp; Nội dung</th>
                    <th className="px-3 py-3">
                      Thương hiệu &amp; Dòng SP đích
                    </th>
                    <th className="whitespace-nowrap px-3 py-3">
                      Hiệu quả chuyển đổi
                    </th>
                    <th className="whitespace-nowrap px-3 py-3">
                      Chế độ &amp; Ưu tiên
                    </th>
                    <th className="whitespace-nowrap px-3 py-3">
                      Khung giờ phát
                    </th>
                    <th className="whitespace-nowrap px-3 py-3">
                      Ưu tiên lịch
                    </th>
                    <th className="whitespace-nowrap px-3 py-3">Trạng thái</th>
                    <th className="whitespace-nowrap px-4 py-3 text-right">
                      Thao tác
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--adm-border)]">
                  {slotsLoading ? (
                    <tr>
                      <td
                        colSpan={8}
                        className={`px-6 py-8 text-center text-xs ${mutedCls}`}
                      >
                        Đang tải danh sách video &amp; lịch phát sóng...
                      </td>
                    </tr>
                  ) : filteredStageSlots.length === 0 ? (
                    <tr>
                      <td
                        colSpan={8}
                        className={`px-6 py-8 text-center text-xs ${mutedCls}`}
                      >
                        Chưa có video hoặc lịch phát sóng nào khớp bộ lọc.
                      </td>
                    </tr>
                  ) : (
                    stageSchedulePag.paginatedItems.map((slot) => {
                      const isLastDefaultFallback =
                        slot.slotKind === HeroSlotKind.DEFAULT_FALLBACK &&
                        defaultFallbackCount <= 1;
                      const isLastActiveDefault =
                        slot.slotKind === HeroSlotKind.DEFAULT_FALLBACK &&
                        slot.status === HeroSlotStatus.ACTIVE &&
                        activeDefaultFallbackCount <= 1;
                      const isLiveNow = liveActiveSlot?.id === slot.id;
                      const hasVideo = Boolean(slot.videoDesktopUrl?.trim());
                      const overlap = overlapSummaryById.get(slot.id);
                      const campName =
                        slot.campaignName ||
                        (slot.campaignId
                          ? campaignById.get(slot.campaignId)?.name
                          : null);
                      const targetDisplay = resolveHeroSlotTargetDisplay(slot);
                      const metricsSummary = formatHeroMetricsSummary(
                        slot.metrics,
                      );

                      return (
                        <tr
                          key={slot.id}
                          className={
                            isLiveNow
                              ? 'bg-emerald-500/10'
                              : slot.slotKind === HeroSlotKind.DEFAULT_FALLBACK
                                ? 'bg-[var(--adm-surface-subtle)]'
                                : 'hover:bg-[var(--adm-surface-subtle)]'
                          }
                        >
                          <td className="px-4 py-3 align-top">
                            <div className="flex items-start gap-3">
                              <div className="relative h-12 w-20 shrink-0 overflow-hidden rounded-lg border border-white/15 bg-[#111214]">
                                {slot.posterImageUrl ? (
                                  <img
                                    src={
                                      normalizeAdminMediaUrl(slot.posterImageUrl) ||
                                      slot.posterImageUrl
                                    }
                                    alt={slot.headlineVi}
                                    className="h-full w-full object-cover"
                                  />
                                ) : hasVideo ? (
                                  <video
                                    src={slot.videoDesktopUrl ?? undefined}
                                    muted
                                    playsInline
                                    preload="metadata"
                                    className="h-full w-full object-cover"
                                  />
                                ) : null}
                                <span className="absolute right-1 bottom-1 rounded bg-[#111214]/85 px-1 py-0.5 font-mono text-[8.5px] font-bold text-[#F4F4F5]">
                                  {hasVideo ? 'VIDEO' : 'ẢNH NỀN'}
                                </span>
                              </div>

                              <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="whitespace-nowrap rounded-md bg-[var(--adm-text)] px-2 py-0.5 text-[10px] font-semibold text-[var(--adm-surface)]">
                                    {SLOT_KIND_LABELS[slot.slotKind]}
                                  </span>
                                  {isLiveNow ? (
                                    <span className="whitespace-nowrap rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                                      ● Đang lên sóng
                                    </span>
                                  ) : null}
                                  {campName ? (
                                    <span
                                      className={`max-w-[160px] truncate rounded-full border border-[var(--adm-border-strong)] px-2 py-0.5 text-[10px] ${goldTextCls}`}
                                      title={campName}
                                    >
                                      {campName}
                                    </span>
                                  ) : null}
                                </div>
                                <p
                                  className="mt-1 max-w-[230px] truncate font-semibold"
                                  title={slot.headlineVi}
                                >
                                  {slot.headlineVi}
                                </p>
                                {slot.subheadlineVi ? (
                                  <p
                                    className={`mt-0.5 max-w-[230px] truncate text-[11px] ${mutedCls}`}
                                    title={slot.subheadlineVi}
                                  >
                                    {slot.subheadlineVi}
                                  </p>
                                ) : null}
                              </div>
                            </div>
                          </td>

                          <td className="px-3 py-3 align-top">
                            {targetDisplay.isBrandLine ? (
                              <div className="min-w-0 space-y-0.5">
                                <p
                                  className="max-w-[190px] truncate font-semibold"
                                  title={
                                    targetDisplay.brandName ??
                                    'TryVibe Fashion Store'
                                  }
                                >
                                  {targetDisplay.brandName || 'Thương hiệu'}
                                </p>
                                <p
                                  className={`max-w-[190px] truncate text-[11px] font-medium ${goldTextCls}`}
                                  title={targetDisplay.lineName ?? ''}
                                >
                                  {targetDisplay.lineName}
                                </p>
                                {targetDisplay.canonicalUrl ? (
                                  <p
                                    className={`max-w-[190px] truncate font-mono text-[10px] ${mutedCls}`}
                                    title={targetDisplay.canonicalUrl}
                                  >
                                    {targetDisplay.canonicalUrl}
                                  </p>
                                ) : null}
                                <div className="flex flex-wrap items-center gap-1 pt-0.5">
                                  {targetDisplay.filmstripEnabled ? (
                                    <span className="whitespace-nowrap rounded border border-[var(--adm-border-strong)] px-1.5 py-0.2 text-[9.5px]">
                                      Khay SP
                                    </span>
                                  ) : null}
                                  {targetDisplay.tryonCtaEnabled ? (
                                    <span className="whitespace-nowrap rounded border border-[var(--adm-border-strong)] px-1.5 py-0.2 text-[9.5px]">
                                      Thử AI
                                    </span>
                                  ) : null}
                                  {targetDisplay.pinnedCount > 0 ? (
                                    <span className="whitespace-nowrap rounded bg-[var(--adm-surface-subtle)] px-1.5 py-0.2 font-mono text-[9.5px] tabular-nums">
                                      {targetDisplay.pinnedCount} ghim
                                    </span>
                                  ) : null}
                                </div>
                              </div>
                            ) : (
                              <div className="min-w-0 space-y-0.5">
                                <span className="inline-block whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] px-2 py-0.5 text-[10px]">
                                  {targetDisplay.scopeLabel}
                                </span>
                                <p
                                  className={`max-w-[180px] truncate font-mono text-[10.5px] ${mutedCls}`}
                                  title={targetDisplay.canonicalUrl ?? '—'}
                                >
                                  {targetDisplay.canonicalUrl || '—'}
                                </p>
                              </div>
                            )}
                          </td>

                          <td className="whitespace-nowrap px-3 py-3 align-top font-mono text-[10.5px] tabular-nums">
                            <div className="space-y-0.5">
                              <p className={secondaryCls}>
                                Xem:{' '}
                                <strong>
                                  {metricsSummary.impressions.toLocaleString('vi-VN')}
                                </strong>{' '}
                                · Mở khay:{' '}
                                <strong>
                                  {metricsSummary.filmstripOpens.toLocaleString('vi-VN')}
                                </strong>
                              </p>
                              <p className={mutedCls}>
                                Nhấp:{' '}
                                <strong>
                                  {metricsSummary.lineCtaClicks.toLocaleString('vi-VN')}
                                </strong>{' '}
                                · Thử AI:{' '}
                                <strong>
                                  {metricsSummary.tryonLaunches.toLocaleString('vi-VN')}
                                </strong>
                              </p>
                              <span
                                className={`inline-flex whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] px-2 py-0.5 text-[10px] font-bold tabular-nums ${goldTextCls}`}
                              >
                                Tỷ lệ nhấp: {metricsSummary.ctrLabel}
                              </span>
                            </div>
                          </td>

                          <td className="whitespace-nowrap px-3 py-3 align-top tabular-nums">
                            <span className="inline-block rounded-full border border-[var(--adm-border-strong)] px-2.5 py-0.5 text-[10px]">
                              {DISPLAY_MODE_LABELS[normalizeHeroDisplayMode(slot.displayMode)]}
                            </span>
                            {slot.categoryPillLabel ? (
                              <p className={`mt-1 max-w-[170px] truncate text-[10.5px] ${mutedCls}`} title={slot.categoryPillLabel}>
                                Nhãn: {slot.categoryPillLabel}
                              </p>
                            ) : null}
                            <p className={`mt-1 font-mono text-xs font-bold ${goldTextCls}`}>
                              Ưu tiên {slot.priority} · {Math.round(clampAutoSlideIntervalMs(slot.autoSlideIntervalMs) / 1000)} giây
                            </p>
                          </td>

                          <td className="whitespace-nowrap px-3 py-3 align-top font-mono text-[10.5px] tabular-nums">
                            {slot.slotKind === HeroSlotKind.DEFAULT_FALLBACK ? (
                              <span className={secondaryCls}>
                                Luôn chạy (Mặc định)
                              </span>
                            ) : (
                              <>
                                <p className={secondaryCls}>
                                  Từ: {formatVnDateTime(slot.startsAt)}
                                </p>
                                <p className={`mt-0.5 ${mutedCls}`}>
                                  Đến: {formatVnDateTime(slot.endsAt)}
                                </p>
                              </>
                            )}
                          </td>

                          <td className="whitespace-nowrap px-3 py-3 align-top">
                            {overlap ? (
                              <span
                                title={overlap.detail}
                                className={`inline-flex whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10px] font-semibold ${
                                  overlap.kind === 'WINNER'
                                    ? 'border-emerald-500/45 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                                    : overlap.kind === 'OVERRIDDEN'
                                      ? 'border-amber-500/50 bg-amber-500/15 text-amber-700 dark:text-amber-300'
                                      : overlap.kind === 'FALLBACK'
                                        ? 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]'
                                        : overlap.kind === 'CAROUSEL'
                                          ? 'border-blue-500/45 bg-blue-500/15 text-blue-700 dark:text-blue-300'
                                          : 'border-[var(--adm-border-strong)] text-[var(--adm-text-muted)]'
                                }`}
                              >
                                {overlap.label}
                              </span>
                            ) : null}
                          </td>

                          <td className="whitespace-nowrap px-3 py-3 align-top">
                            <span
                              className={`inline-flex whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10px] font-semibold ${
                                slot.status === HeroSlotStatus.ACTIVE
                                  ? 'border-emerald-500/45 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                                  : slot.status === HeroSlotStatus.SCHEDULED
                                    ? 'border-blue-500/45 bg-blue-500/15 text-blue-700 dark:text-blue-300'
                                    : slot.status === HeroSlotStatus.PAUSED
                                      ? 'border-amber-500/45 bg-amber-500/15 text-amber-700 dark:text-amber-300'
                                      : slot.status === HeroSlotStatus.EXPIRED
                                        ? 'border-rose-500/35 bg-rose-500/15 text-rose-700 dark:text-rose-300'
                                        : 'border-[var(--adm-border-strong)] text-[var(--adm-text-muted)]'
                              }`}
                            >
                              {SLOT_STATUS_LABELS[slot.status]}
                            </span>
                          </td>

                          <td className="whitespace-nowrap px-4 py-3 text-right align-top">
                            <div className="flex shrink-0 items-center justify-end gap-1.5">
                              {slot.status !== HeroSlotStatus.EXPIRED ? (
                                <button
                                  type="button"
                                  disabled={
                                    slotTogglingId === slot.id ||
                                    isLastActiveDefault
                                  }
                                  title={
                                    isLastActiveDefault
                                      ? 'Không thể tạm dừng Video Mặc định đang phát cuối cùng'
                                      : slot.status === HeroSlotStatus.ACTIVE
                                        ? 'Tạm dừng phát sóng'
                                        : 'Bật phát sóng ngay'
                                  }
                                  onClick={() =>
                                    void handleQuickToggleStatus(slot)
                                  }
                                  className="whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] px-2.5 py-1 text-[10.5px] disabled:cursor-not-allowed disabled:opacity-40"
                                >
                                  {slotTogglingId === slot.id
                                    ? '...'
                                    : slot.status === HeroSlotStatus.ACTIVE
                                      ? 'Tạm dừng'
                                      : 'Phát ngay'}
                                </button>
                              ) : null}

                              <button
                                type="button"
                                onClick={() =>
                                  void handleOpenTimeTravelPreview(slot)
                                }
                                className="whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] px-2.5 py-1 text-[10.5px]"
                              >
                                Xem thử
                              </button>

                              <button
                                type="button"
                                onClick={() => openEditStageSlot(slot)}
                                className="whitespace-nowrap rounded-lg bg-[var(--adm-text)] px-3 py-1 text-[10.5px] font-medium text-[var(--adm-surface)]"
                              >
                                Sửa
                              </button>

                              <button
                                type="button"
                                data-testid={`hero-slot-delete-${slot.id}`}
                                disabled={
                                  isLastDefaultFallback ||
                                  slotDeletingId === slot.id
                                }
                                title={
                                  isLastDefaultFallback
                                    ? 'Khóa xóa: Trang chủ luôn cần tối thiểu 1 Video Mặc định dự phòng.'
                                    : 'Xóa lịch phát sóng này'
                                }
                                onClick={() => void handleDeleteStageSlot(slot)}
                                className="whitespace-nowrap rounded-lg border border-rose-500/35 bg-rose-500/15 px-2.5 py-1 text-[10.5px] text-rose-700 disabled:cursor-not-allowed disabled:opacity-40 dark:text-rose-300"
                              >
                                {slotDeletingId === slot.id
                                  ? '...'
                                  : isLastDefaultFallback
                                    ? 'Khóa bảo vệ'
                                    : 'Xóa'}
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>

            <PaginationBar
              page={stageSchedulePag.page}
              pageSize={stageSchedulePag.pageSize}
              totalItems={stageSchedulePag.totalItems}
              onPageChange={stageSchedulePag.setPage}
              onPageSizeChange={stageSchedulePag.setPageSize}
              pageSizeOptions={stageSchedulePag.pageSizeOptions}
              itemLabel="video / lịch Trang chủ"
              loading={slotsLoading}
            />
          </section>

          {/* Secondary Live Preview Card: What Customers See Right Now */}
          <section
            data-testid="hero-live-preview-card"
            className={`overflow-hidden rounded-2xl border ${cardCls}`}
          >
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--adm-border)] px-4 py-3">
              <div className="flex flex-wrap items-center gap-2.5">
                <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/45 bg-emerald-500/12 px-3 py-1 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                  <span className="h-2 w-2 animate-pulse rounded-full bg-emerald-500" />
                  Đang phát trực tiếp trên Trang chủ cửa hàng
                </span>
                {liveActiveSlot ? (
                  <span
                    className={`rounded-full border border-[var(--adm-border-strong)] px-2.5 py-0.5 text-[11px] font-medium ${goldTextCls}`}
                  >
                    {liveActiveSlot.slotKind === HeroSlotKind.CAMPAIGN_TAKEOVER
                      ? `Chiến dịch: ${liveActiveSlot.campaignName || 'Đang chạy'}`
                      : 'Video Mặc định Thương hiệu'}
                  </span>
                ) : null}
                {liveStageLoading ? (
                  <span className={`text-[11px] ${mutedCls}`}>
                    Đang đồng bộ...
                  </span>
                ) : null}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {matchedEditableLiveSlot ? (
                  <button
                    type="button"
                    data-testid="hero-live-edit-btn"
                    onClick={() => openEditStageSlot(matchedEditableLiveSlot)}
                    className="rounded-lg bg-[var(--adm-text)] px-3.5 py-1.5 text-xs font-semibold text-[var(--adm-surface)]"
                  >
                    Sửa video đang phát
                  </button>
                ) : null}
              </div>
            </div>

            <div className="grid gap-5 p-4 lg:grid-cols-[1.25fr_1fr]">
              {/* 16:9 Live Video/Poster Stage Preview */}
              <div className="relative aspect-video w-full overflow-hidden rounded-2xl border border-white/15 bg-[#111214] shadow-inner">
                {livePosterUrl ? (
                  <img
                    src={normalizeAdminMediaUrl(livePosterUrl) || livePosterUrl}
                    alt={liveActiveSlot?.headlineVi || 'Ảnh nền Trang chủ'}
                    className="absolute inset-0 h-full w-full object-cover"
                  />
                ) : null}
                {liveVideoUrl ? (
                  <video
                    key={liveVideoUrl}
                    src={liveVideoUrl}
                    poster={livePosterUrl ?? undefined}
                    autoPlay
                    muted
                    loop
                    playsInline
                    className="absolute inset-0 h-full w-full object-cover"
                  />
                ) : null}
                <div
                  className="absolute inset-0"
                  style={{ background: liveOverlay.gradient }}
                />

                <div className="absolute top-3 left-3 z-10 flex flex-wrap items-center gap-1.5">
                  <span className="rounded-full border border-white/15 bg-[#111214]/80 px-2.5 py-0.5 font-mono text-[10px] font-semibold text-[#F4F4F5] backdrop-blur-sm">
                    {liveVideoUrl
                      ? 'ĐANG PHÁT VIDEO'
                      : livePosterUrl
                        ? 'ẢNH NỀN TĨNH'
                        : 'CHƯA CẤU HÌNH'}
                  </span>
                  {liveActiveSlot?.showCountdown ? (
                    <span className="rounded-full border border-amber-400/50 bg-amber-500/20 px-2.5 py-0.5 text-[10px] font-medium text-amber-200 backdrop-blur-sm">
                      Có đếm ngược
                    </span>
                  ) : null}
                </div>

                <div
                  className="absolute inset-x-0 bottom-0 z-10 flex flex-col justify-end p-4"
                  style={{ color: liveOverlay.textHex }}
                >
                  {liveActiveSlot?.eyebrowText ? (
                    <p
                      className="truncate text-[10px] font-semibold uppercase tracking-[0.18em]"
                      style={{ color: liveOverlay.accentHex }}
                    >
                      {liveActiveSlot.eyebrowText}
                    </p>
                  ) : null}
                  <h3 className="mt-1 line-clamp-2 text-xl font-semibold leading-tight sm:text-2xl">
                    {liveActiveSlot?.headlineVi ||
                      'Mặc thử trước. Tự tin mọi khoảnh khắc.'}
                  </h3>
                  {liveActiveSlot?.subheadlineVi ? (
                    <p className="mt-1 line-clamp-2 max-w-lg text-xs opacity-85">
                      {liveActiveSlot.subheadlineVi}
                    </p>
                  ) : null}
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <span className="rounded-full bg-[var(--adm-text)] px-3.5 py-1 text-[10px] font-semibold uppercase tracking-[0.14em] text-[var(--adm-surface)]">
                      {liveActiveSlot?.primaryCtaLabel || 'Khám phá Bộ sưu tập'}
                    </span>
                    <span className="rounded-full border border-white/15 bg-[#111214]/55 px-3 py-1 text-[10px] uppercase tracking-[0.14em] text-[#F4F4F5]">
                      {liveActiveSlot?.secondaryCtaLabel || 'Phối đồ 3D'}
                    </span>
                  </div>
                </div>
              </div>

              {/* Right Column: Active Media Details + Quick Time-Travel */}
              <div className="flex flex-col justify-between gap-3">
                <div className={`rounded-2xl border p-3.5 text-xs ${subCardCls}`}>
                  <p className={`text-xs font-semibold ${goldTextCls}`}>
                    Nguồn video &amp; ảnh nền hiện tại
                  </p>
                  <dl className="mt-2 space-y-1.5 text-xs">
                    <div className="flex items-start justify-between gap-3">
                      <dt className={`shrink-0 ${mutedCls}`}>Đích quảng bá:</dt>
                      <dd
                        className="max-w-[230px] truncate text-right text-[11px] font-medium"
                        title={
                          liveStage?.promotedBrandLine
                            ? `${liveStage.promotedBrandLine.brandName} · ${liveStage.promotedBrandLine.productLineNameVi} (${liveStage.promotedBrandLine.canonicalUrl})`
                            : liveActiveSlot?.targetProductLineName
                              ? `${liveActiveSlot.targetBrandName ?? ''} · ${liveActiveSlot.targetProductLineName}`
                              : liveActiveSlot?.primaryCtaUrl || '/bo-suu-tap'
                        }
                      >
                        {liveStage?.promotedBrandLine ? (
                          <span className={goldTextCls}>
                            {liveStage.promotedBrandLine.brandName} ·{' '}
                            {liveStage.promotedBrandLine.productLineNameVi}
                          </span>
                        ) : liveActiveSlot?.targetProductLineName ? (
                          <span className={goldTextCls}>
                            {liveActiveSlot.targetBrandName
                              ? `${liveActiveSlot.targetBrandName} · `
                              : ''}
                            {liveActiveSlot.targetProductLineName}
                          </span>
                        ) : (
                          <span className="font-mono">
                            {liveActiveSlot?.primaryCtaUrl || '/bo-suu-tap'}
                          </span>
                        )}
                      </dd>
                    </div>
                    <div className="flex items-start justify-between gap-3">
                      <dt className={`shrink-0 ${mutedCls}`}>Video màn hình lớn:</dt>
                      <dd
                        className="max-w-[230px] truncate font-mono text-[11px]"
                        title={liveVideoUrl || 'Chưa gắn video (đang phát ảnh nền)'}
                      >
                        {liveVideoUrl || 'Chưa gắn — đang hiển thị ảnh nền'}
                      </dd>
                    </div>
                    <div className="flex items-start justify-between gap-3">
                      <dt className={`shrink-0 ${mutedCls}`}>Ảnh nền tĩnh:</dt>
                      <dd
                        className="max-w-[230px] truncate font-mono text-[11px]"
                        title={livePosterUrl || 'Chưa cấu hình ảnh nền'}
                      >
                        {livePosterUrl || 'Chưa cấu hình'}
                      </dd>
                    </div>
                    <div className="flex items-start justify-between gap-3">
                      <dt className={`shrink-0 ${mutedCls}`}>Khung giờ:</dt>
                      <dd className="whitespace-nowrap font-mono text-[11px] tabular-nums">
                        {liveActiveSlot?.slotKind === HeroSlotKind.DEFAULT_FALLBACK
                          ? 'Luôn phát khi không có chiến dịch'
                          : `${formatVnDateTime(liveActiveSlot?.startsAt)} → ${formatVnDateTime(liveActiveSlot?.endsAt)}`}
                      </dd>
                    </div>
                  </dl>
                </div>

                {/* Time-Travel Preview Box */}
                <div className={`rounded-2xl border p-3.5 text-xs ${subCardCls}`}>
                  <p className={`text-xs font-semibold ${goldTextCls}`}>
                    Xem thử Trang chủ tại thời điểm bất kỳ
                  </p>
                  <p className={`mt-1 text-[11px] ${mutedCls}`}>
                    Chọn mốc ngày giờ tương lai để kiểm tra chiến dịch sẽ tự bật và tự gỡ đúng giây.
                  </p>
                  <div className="mt-2.5 flex flex-wrap items-center gap-2">
                    <input
                      type="datetime-local"
                      value={previewAtLocal}
                      onChange={(e) => setPreviewAtLocal(e.target.value)}
                      aria-label="Chọn thời điểm xem thử Trang chủ"
                      className={`min-w-0 flex-1 rounded-xl border px-3 py-1.5 font-mono text-xs outline-none ${inputCls}`}
                    />
                    <button
                      type="button"
                      disabled={previewBusy}
                      onClick={() =>
                        void handleOpenTimeTravelPreview(null, previewAtLocal)
                      }
                      className="shrink-0 whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] px-3.5 py-1.5 text-xs font-medium transition-colors hover:bg-[var(--adm-surface-subtle)] disabled:opacity-50"
                    >
                      {previewBusy ? 'Đang tạo...' : 'Xem thử ↗'}
                    </button>
                  </div>
                </div>
              </div>
            </div>

            {/* Live Rotation Sequence Preview */}
            <div
              data-testid="hero-carousel-rotation-preview"
              className="border-t border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-4 py-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className={`text-xs font-semibold ${goldTextCls}`}>
                    Thứ tự xoay vòng băng chuyền trực tiếp
                  </span>
                  <span className="rounded-full bg-[var(--adm-text)] px-2.5 py-0.5 font-mono text-[10.5px] font-semibold text-[var(--adm-surface)]">
                    {rotationPreview.sequenceSummaryText}
                  </span>
                  <span className="rounded-full border border-[var(--adm-border-strong)] px-2.5 py-0.5 text-[10.5px] font-medium">
                    {DISPLAY_MODE_LABELS[rotationPreview.effectiveMode]}
                  </span>
                </div>
                <span className={`font-mono text-[11px] tabular-nums ${mutedCls}`}>
                  {rotationPreview.isAutoSliding
                    ? `Chu kỳ tự trượt: ${formatAutoSlideIntervalVi(rotationPreview.effectiveIntervalMs)}`
                    : 'Cố định sân khấu đơn'}
                </span>
              </div>

              {rotationPreview.takeoverWarningVi ? (
                <div
                  role="status"
                  data-testid="hero-carousel-takeover-warning"
                  className="mt-3 rounded-xl border border-amber-500/45 bg-amber-500/15 px-3.5 py-2 text-xs text-amber-800 dark:text-amber-200"
                >
                  <strong>⚠ Cảnh báo độc chiếm sân khấu đơn:</strong>{' '}
                  {rotationPreview.takeoverWarningVi}
                </div>
              ) : null}

              {rotationPreview.slides.length > 0 ? (
                <div className="mt-3 flex flex-wrap items-stretch gap-2.5">
                  {rotationPreview.slides.map((slide, idx) => {
                    const posterSrc =
                      normalizeAdminMediaUrl(
                        slide.posterImageUrl || '/campaigns/hero-left-mo-ban.webp',
                      ) || '/campaigns/hero-left-mo-ban.webp';
                    const matchedSlot = stageSlots.find(
                      (s) => s.id === slide.slotId,
                    );
                    return (
                      <div
                        key={`${slide.slotId}-${slide.slideNumber}`}
                        className="flex items-center gap-2"
                      >
                        <div
                          data-testid={`hero-rotation-slide-${slide.slideNumber}`}
                          className={`flex w-64 items-center gap-2.5 rounded-2xl border p-2.5 text-xs ${cardCls}`}
                        >
                          <img
                            src={posterSrc}
                            alt={slide.headlineVi}
                            className="h-14 w-12 shrink-0 rounded-xl border border-[var(--adm-border)] object-cover"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center justify-between gap-1">
                              <span className="whitespace-nowrap rounded-md bg-[var(--adm-text)] px-1.5 py-0.5 font-mono text-[10px] font-bold text-[var(--adm-surface)] tabular-nums">
                                Khung #{slide.slideNumber}
                              </span>
                              <span className={`whitespace-nowrap font-mono text-[10px] tabular-nums ${mutedCls}`}>
                                Ưu tiên {slide.priority} · {Math.round(slide.autoSlideIntervalMs / 1000)} giây
                              </span>
                            </div>
                            <p
                              className="mt-1 truncate text-[11px] font-semibold"
                              title={slide.headlineVi}
                            >
                              {slide.headlineVi}
                            </p>
                            <div className="mt-0.5 flex items-center justify-between gap-1">
                              <span
                                className={`max-w-[130px] truncate rounded-full border border-[var(--adm-border-strong)] px-2 py-0.2 text-[9.5px] ${mutedCls}`}
                                title={slide.categoryPillLabel}
                              >
                                {slide.categoryPillLabel}
                              </span>
                              {matchedSlot ? (
                                <button
                                  type="button"
                                  onClick={() => openEditStageSlot(matchedSlot)}
                                  className="shrink-0 text-[10px] font-semibold underline"
                                >
                                  Sửa
                                </button>
                              ) : null}
                            </div>
                          </div>
                        </div>
                        {idx < rotationPreview.slides.length - 1 ? (
                          <span
                            aria-hidden="true"
                            className={`font-mono text-sm font-bold ${mutedCls}`}
                          >
                            →
                          </span>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </div>
          </section>
      </div>

      {/* ===================================================================== */}
      {/* SLIDE-OVER DRAWER: SMART CREATE / EDIT HERO VIDEO SLOT                */}
      {/* ===================================================================== */}
      <AdminModalShell
        open={slotModalOpen}
        darkMode={darkMode}
        layout="drawer"
        maxWidthClassName="max-w-3xl"
        zIndexClassName="z-[75]"
        eyebrow=""
        ariaLabel="Cấu hình Video & Sân khấu Trang chủ"
        title={
          slotForm.id
            ? 'Chỉnh sửa Video & Sân khấu Trang chủ'
            : 'Thêm Video / Sân khấu Trang chủ'
        }
        footerExtra={
          <div className="min-w-0 text-[11px]">
            {publishGuard.isPublishBlocked ? (
              <span className="font-medium text-rose-600 dark:text-rose-300">
                Đang khóa lưu: Bản quyền dòng sản phẩm quá hạn
              </span>
            ) : cueValidation.hasError ? (
              <span className="font-medium text-rose-600 dark:text-rose-300">
                Kiểm tra mốc giây ghim mẫu trong video
              </span>
            ) : null}
          </div>
        }
        onClose={() => setSlotModalOpen(false)}
        onSubmit={handleSaveStageSlot}
        submitLabel="Lưu & Áp dụng ngay"
        submittingLabel="Đang lưu..."
        submitting={slotSaving}
        submitDisabled={
          slotSaving ||
          publishGuard.isPublishBlocked ||
          cueValidation.hasError
        }
        submitTestId="hero-slot-save-btn"
      >
        <div className="grid gap-3.5 sm:grid-cols-2">
          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Loại sân khấu</span>
            <select
              value={slotForm.slotKind}
              onChange={(e) => {
                const nextKind = e.target.value as HeroSlotKind;
                setSlotForm((prev) => ({
                  ...prev,
                  slotKind: nextKind,
                  priority:
                    nextKind === HeroSlotKind.CAMPAIGN_TAKEOVER
                      ? prev.priority === '0'
                        ? '100'
                        : prev.priority
                      : '0',
                  showCountdown:
                    nextKind === HeroSlotKind.CAMPAIGN_TAKEOVER,
                }));
              }}
              className={`w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
            >
              <option value={HeroSlotKind.DEFAULT_FALLBACK}>
                Video Mặc định Thương hiệu (luôn chạy dự phòng)
              </option>
              <option value={HeroSlotKind.CAMPAIGN_TAKEOVER}>
                Video theo Chiến dịch (tự bật &amp; tự gỡ theo giờ)
              </option>
            </select>
          </label>

          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Trạng thái phát sóng</span>
            <select
              value={slotForm.status}
              onChange={(e) =>
                setSlotForm({
                  ...slotForm,
                  status: e.target.value as HeroSlotStatus,
                })
              }
              className={`w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
            >
              {Object.values(HeroSlotStatus).map((st) => (
                <option key={st} value={st}>
                  {SLOT_STATUS_LABELS[st]}
                </option>
              ))}
            </select>
          </label>

          {slotForm.slotKind === HeroSlotKind.CAMPAIGN_TAKEOVER ? (
            <label className="text-xs sm:col-span-2">
              <span className={`mb-1 block font-semibold ${secondaryCls}`}>Gắn với chiến dịch khuyến mãi *</span>
              <select
                required
                value={slotForm.campaignId}
                onChange={(e) => handleSelectCampaignInForm(e.target.value)}
                className={`w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
              >
                <option value="">-- Chọn chiến dịch khuyến mãi --</option>
                {campaigns.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} ({c.code})
                  </option>
                ))}
              </select>
            </label>
          ) : null}

          {/* Multi-Campaign Carousel Config */}
          <div
            data-testid="hero-slot-carousel-config"
            className={`space-y-3 rounded-2xl border p-3.5 text-xs sm:col-span-2 ${subCardCls}`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold">
                Cấu hình băng chuyền trượt đa chiến dịch
              </span>
              <span className={`font-mono text-[10.5px] ${mutedCls}`}>
                Mặc định: Tự trượt 5 giây
              </span>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <label className="text-xs">
                <span className={`mb-1 block font-semibold ${secondaryCls}`}>Chế độ hiển thị Trang chủ *</span>
                <select
                  data-testid="hero-slot-display-mode-select"
                  value={slotForm.displayMode}
                  onChange={(e) =>
                    setSlotForm({
                      ...slotForm,
                      displayMode: e.target.value as HeroDisplayMode,
                    })
                  }
                  className={`w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                >
                  <option value={HeroDisplayMode.CAROUSEL_SLIDE}>
                    {DISPLAY_MODE_LABELS[HeroDisplayMode.CAROUSEL_SLIDE]}
                  </option>
                  <option value={HeroDisplayMode.EXCLUSIVE_TAKEOVER}>
                    {DISPLAY_MODE_LABELS[HeroDisplayMode.EXCLUSIVE_TAKEOVER]}
                  </option>
                </select>
              </label>

              <label className="text-xs">
                <span className={`mb-1 block font-semibold ${secondaryCls}`}>
                  Thứ tự ưu tiên (số lớn đứng đầu)
                </span>
                <input
                  type="number"
                  min={0}
                  max={10000}
                  data-testid="hero-slot-priority-input"
                  value={slotForm.priority}
                  onChange={(e) =>
                    setSlotForm({ ...slotForm, priority: e.target.value })
                  }
                  className={`w-full rounded-xl border px-3 py-2 font-mono text-xs tabular-nums ${inputCls}`}
                />
              </label>

              <div className="text-xs">
                <label className="block">
                  <span className={`mb-1 block font-semibold ${secondaryCls}`}>
                    Chu kỳ tự trượt ({Math.round(HERO_AUTO_SLIDE_MIN_MS / 1000)}–{Math.round(HERO_AUTO_SLIDE_MAX_MS / 1000)} giây)
                  </span>
                  <input
                    type="number"
                    min={Math.round(HERO_AUTO_SLIDE_MIN_MS / 1000)}
                    max={Math.round(HERO_AUTO_SLIDE_MAX_MS / 1000)}
                    step={0.5}
                    data-testid="hero-slot-interval-input"
                    value={
                      Math.round(
                        ((Number(slotForm.autoSlideIntervalMs) ||
                          HERO_AUTO_SLIDE_DEFAULT_MS) /
                          1000) *
                          2,
                      ) / 2
                    }
                    onChange={(e) => {
                      const rawSec = Number(e.target.value);
                      const nextMs = Number.isFinite(rawSec)
                        ? Math.round(rawSec * 1000)
                        : HERO_AUTO_SLIDE_DEFAULT_MS;
                      setSlotForm({
                        ...slotForm,
                        autoSlideIntervalMs: String(nextMs),
                      });
                    }}
                    className={`w-full rounded-xl border px-3 py-2 font-mono text-xs tabular-nums ${inputCls}`}
                  />
                </label>
                <div className="mt-1.5 flex flex-wrap gap-1">
                  {[3, 5, 8, 10, 15].map((sec) => {
                    const ms = sec * 1000;
                    return (
                      <button
                        key={sec}
                        type="button"
                        onClick={() =>
                          setSlotForm((prev) => ({
                            ...prev,
                            autoSlideIntervalMs: String(ms),
                          }))
                        }
                        className={`rounded-full border px-2 py-0.5 font-mono text-[10px] tabular-nums ${
                          Number(slotForm.autoSlideIntervalMs) === ms
                            ? 'border-[var(--adm-text)] bg-[var(--adm-text)] text-[var(--adm-surface)]'
                            : 'border-[var(--adm-border-strong)]'
                        }`}
                      >
                        {sec} giây{sec === 5 ? ' chuẩn' : ''}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="text-xs">
                <label className="block">
                  <span className={`mb-1 block font-semibold ${secondaryCls}`}>
                    Nhãn danh mục nổi bật
                  </span>
                  <input
                    type="text"
                    maxLength={64}
                    data-testid="hero-slot-category-pill-input"
                    value={slotForm.categoryPillLabel}
                    onChange={(e) =>
                      setSlotForm({
                        ...slotForm,
                        categoryPillLabel: e.target.value,
                      })
                    }
                    placeholder="VD: Khuyến mãi giờ vàng"
                    className={`w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                  />
                </label>
                <div className="mt-1.5 flex flex-wrap gap-1">
                  {SHOWCASE_CATEGORY_PILL_PRESETS.map((pill) => (
                    <button
                      key={pill}
                      type="button"
                      onClick={() =>
                        setSlotForm((prev) => ({
                          ...prev,
                          categoryPillLabel: pill,
                        }))
                      }
                      className={`rounded-full border px-2 py-0.5 text-[10px] ${
                        slotForm.categoryPillLabel === pill
                          ? 'border-[var(--adm-text)] bg-[var(--adm-text)] text-[var(--adm-surface)]'
                          : 'border-[var(--adm-border-strong)]'
                      }`}
                    >
                      {pill}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <label className="flex cursor-pointer items-center gap-2 pt-1 text-xs">
              <input
                type="checkbox"
                data-testid="hero-slot-include-fallback-checkbox"
                checked={slotForm.includeFallbackInCarousel}
                onChange={(e) =>
                  setSlotForm({
                    ...slotForm,
                    includeFallbackInCarousel: e.target.checked,
                  })
                }
                className="accent-[var(--adm-text)]"
              />
              <span>
                Ghép thêm khung mặc định thương hiệu vào cuối băng chuyền khi nhiều chiến dịch đang chạy
              </span>
            </label>
          </div>

          {/* Video Desktop Upload & Picker */}
          <div
            className={`rounded-2xl border p-3.5 text-xs sm:col-span-2 ${subCardCls}`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold">
                Video nền Trang chủ (MP4 / WebM ≤ 25 MB)
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() =>
                    openMediaPicker({ kind: 'slotVideoDesktop' })
                  }
                  className="rounded-lg border border-[var(--adm-border-strong)] px-3 py-1 text-[11px]"
                >
                  Chọn từ thư viện
                </button>
                <label className="cursor-pointer rounded-lg bg-[var(--adm-text)] px-3 py-1 text-[11px] font-semibold text-[var(--adm-surface)]">
                  {slotUploadingField === 'videoDesktop'
                    ? 'Đang tải...'
                    : '↑ Tải video MP4/WebM'}
                  <input
                    type="file"
                    accept="video/mp4,video/webm"
                    disabled={slotUploadingField === 'videoDesktop'}
                    onChange={(e) => {
                      void handleUploadSlotMedia(
                        'videoDesktop',
                        e.target.files?.[0],
                      );
                      e.target.value = '';
                    }}
                    className="hidden"
                  />
                </label>
                {slotForm.videoDesktopUrl ? (
                  <button
                    type="button"
                    onClick={() =>
                      setSlotForm((prev) => ({
                        ...prev,
                        videoDesktopUrl: '',
                        videoDesktopAssetId: null,
                      }))
                    }
                    className="rounded-lg border border-rose-500/35 bg-rose-500/15 px-2.5 py-1 text-[11px] text-rose-700 dark:text-rose-300"
                  >
                    Gỡ video
                  </button>
                ) : null}
              </div>
            </div>

            {slotForm.videoDesktopUrl ? (
              <div className="mt-2.5 overflow-hidden rounded-xl border border-white/15 bg-[#111214]">
                <video
                  key={slotForm.videoDesktopUrl}
                  src={slotForm.videoDesktopUrl}
                  poster={slotForm.posterImageUrl || undefined}
                  controls
                  muted
                  playsInline
                  className="max-h-40 w-full object-cover"
                />
              </div>
            ) : null}

            <input
              type="text"
              aria-label="Đường dẫn video nền Trang chủ"
              value={slotForm.videoDesktopUrl}
              onChange={(e) =>
                setSlotForm({
                  ...slotForm,
                  videoDesktopUrl: e.target.value,
                })
              }
              placeholder="Tải lên ở trên hoặc dán đường dẫn .mp4 / .webm (để trống nếu chỉ hiện ảnh nền)"
              className={`mt-2 w-full rounded-xl border px-3 py-1.5 font-mono text-xs ${inputCls}`}
            />
          </div>

          {/* Poster Image Upload & Picker */}
          <div
            className={`rounded-2xl border p-3.5 text-xs sm:col-span-2 ${subCardCls}`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold">
                Ảnh nền tĩnh (hiện tức thì trước khi video tải xong)
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => openMediaPicker({ kind: 'slotPoster' })}
                  className="rounded-lg border border-[var(--adm-border-strong)] px-3 py-1 text-[11px]"
                >
                  Chọn từ thư viện
                </button>
                <label className="cursor-pointer rounded-lg bg-[var(--adm-text)] px-3 py-1 text-[11px] font-semibold text-[var(--adm-surface)]">
                  {slotUploadingField === 'poster'
                    ? 'Đang tải...'
                    : '↑ Tải ảnh nền'}
                  <input
                    type="file"
                    accept="image/webp,image/png,image/jpeg"
                    disabled={slotUploadingField === 'poster'}
                    onChange={(e) => {
                      void handleUploadSlotMedia(
                        'poster',
                        e.target.files?.[0],
                      );
                      e.target.value = '';
                    }}
                    className="hidden"
                  />
                </label>
              </div>
            </div>
            <div className="mt-2 flex items-center gap-2.5">
              {slotForm.posterImageUrl ? (
                <img
                  src={
                    normalizeAdminMediaUrl(slotForm.posterImageUrl) ||
                    slotForm.posterImageUrl
                  }
                  alt="Xem trước ảnh nền"
                  className="h-12 w-20 shrink-0 rounded-lg border border-[var(--adm-border-strong)] object-cover"
                />
              ) : null}
              <input
                type="text"
                aria-label="Đường dẫn ảnh nền tĩnh"
                value={slotForm.posterImageUrl}
                onChange={(e) =>
                  setSlotForm({
                    ...slotForm,
                    posterImageUrl: e.target.value,
                  })
                }
                placeholder="/campaigns/hero-left-mo-ban.webp"
                className={`min-w-0 flex-1 rounded-xl border px-3 py-1.5 font-mono text-xs ${inputCls}`}
              />
            </div>
          </div>

          <label className="text-xs sm:col-span-2">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Tiêu đề chính hiển thị *</span>
            <input
              type="text"
              required
              value={slotForm.headlineVi}
              onChange={(e) =>
                setSlotForm({ ...slotForm, headlineVi: e.target.value })
              }
              placeholder="VD: Mặc thử trước. Tự tin mọi khoảnh khắc."
              className={`w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
            />
          </label>

          <label className="text-xs sm:col-span-2">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Mô tả ngắn bên dưới tiêu đề</span>
            <textarea
              rows={2}
              value={slotForm.subheadlineVi}
              onChange={(e) =>
                setSlotForm({ ...slotForm, subheadlineVi: e.target.value })
              }
              className={`w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
            />
          </label>

          {/* Merchandising Target Selector */}
          <HeroMerchandisingTargetSection
            darkMode={darkMode}
            targetScope={slotForm.targetScope}
            onChangeScope={handleChangeTargetScope}
            brands={brands}
            productLines={productLines}
            brandsLoading={brandsLoading}
            targetBrandId={slotForm.targetBrandId}
            targetProductLineId={slotForm.targetProductLineId}
            onChangeBrandId={handleChangeTargetBrand}
            onChangeProductLineId={handleChangeTargetLine}
            onOpenQuickCreateLine={() => setQuickLineModalOpen(true)}
            readiness={readiness}
            readinessLoading={readinessLoading}
            readinessError={readinessError}
            onReloadReadiness={() =>
              setReadinessReloadNonce((prev) => prev + 1)
            }
            publishGuard={publishGuard}
            enableHeroFilmstrip={slotForm.enableHeroFilmstrip}
            enableTryonLineCta={slotForm.enableTryonLineCta}
            onChangeEnableHeroFilmstrip={(checked) =>
              setSlotForm((prev) => ({
                ...prev,
                enableHeroFilmstrip: checked,
              }))
            }
            onChangeEnableTryonLineCta={(checked) =>
              setSlotForm((prev) => ({
                ...prev,
                enableTryonLineCta: checked,
              }))
            }
            featuredLineItems={slotForm.featuredLineItems}
            onChangeFeaturedLineItems={(items) =>
              setSlotForm((prev) => ({
                ...prev,
                featuredLineItems: items,
              }))
            }
            cueValidation={cueValidation}
            collections={collections}
            targetCollectionSlug={slotForm.targetCollectionSlug}
            onChangeCollectionSlug={handleChangeCollectionSlug}
            campaigns={campaigns}
            selectedFlashCampaignSlug={slotForm.flashCampaignSlug}
            onSelectFlashCampaignSlug={handleSelectFlashCampaignSlug}
          />

          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Nhãn nút bấm chính</span>
            <input
              type="text"
              data-testid="hero-primary-cta-label-input"
              value={slotForm.primaryCtaLabel}
              onChange={(e) => {
                setCtaLabelTouched(true);
                setSlotForm({
                  ...slotForm,
                  primaryCtaLabel: e.target.value,
                });
              }}
              placeholder="Khám phá Bộ sưu tập"
              className={`w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
            />
          </label>

          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Đường dẫn nút bấm chính</span>
            <input
              type="text"
              data-testid="hero-primary-cta-url-input"
              readOnly={
                slotForm.targetScope === HeroTargetScope.BRAND_PRODUCT_LINE
              }
              value={slotForm.primaryCtaUrl}
              onChange={(e) =>
                setSlotForm({ ...slotForm, primaryCtaUrl: e.target.value })
              }
              placeholder="/bo-suu-tap"
              className={`w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls} ${
                slotForm.targetScope === HeroTargetScope.BRAND_PRODUCT_LINE
                  ? 'cursor-not-allowed opacity-80'
                  : ''
              }`}
            />
            {slotForm.targetScope === HeroTargetScope.BRAND_PRODUCT_LINE ? (
              <span className={`mt-1 block text-[10.5px] ${goldTextCls}`}>
                Tự động đồng bộ đường dẫn theo dòng sản phẩm
              </span>
            ) : null}
          </label>

          {slotForm.slotKind === HeroSlotKind.CAMPAIGN_TAKEOVER ? (
            <>
              <label className="text-xs">
                <span className={`mb-1 block font-semibold ${secondaryCls}`}>
                  Giờ bắt đầu phát
                </span>
                <input
                  type="datetime-local"
                  value={slotForm.startsAt}
                  onChange={(e) =>
                    setSlotForm({ ...slotForm, startsAt: e.target.value })
                  }
                  className={`w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={`mb-1 block font-semibold ${secondaryCls}`}>
                  Giờ tự động gỡ
                </span>
                <input
                  type="datetime-local"
                  value={slotForm.endsAt}
                  onChange={(e) =>
                    setSlotForm({ ...slotForm, endsAt: e.target.value })
                  }
                  className={`w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>
            </>
          ) : null}
        </div>

        {/* Collapsible Advanced Options */}
        <div className="mt-4 rounded-2xl border border-[var(--adm-border)] p-3.5">
          <button
            type="button"
            onClick={() => setShowAdvancedForm((prev) => !prev)}
            className="flex w-full items-center justify-between text-left text-xs font-semibold"
          >
            <span className={goldTextCls}>
              Tùy chọn nâng cao (Video điện thoại, tông màu nền, đếm ngược)
            </span>
            <span className={mutedCls}>
              {showAdvancedForm ? 'Thu gọn ▲' : 'Mở rộng ▼'}
            </span>
          </button>

          {showAdvancedForm ? (
            <div className="mt-3.5 grid gap-3.5 border-t border-[var(--adm-border)] pt-3.5 sm:grid-cols-2">
              <label className="text-xs sm:col-span-2">
                <span className={`mb-1 block font-semibold ${secondaryCls}`}>
                  Dòng nhãn nhỏ phía trên tiêu đề
                </span>
                <input
                  type="text"
                  value={slotForm.eyebrowText}
                  onChange={(e) =>
                    setSlotForm({
                      ...slotForm,
                      eyebrowText: e.target.value,
                    })
                  }
                  className={`w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={`mb-1 block font-semibold ${secondaryCls}`}>Nhãn nút bấm phụ</span>
                <input
                  type="text"
                  value={slotForm.secondaryCtaLabel}
                  onChange={(e) =>
                    setSlotForm({
                      ...slotForm,
                      secondaryCtaLabel: e.target.value,
                    })
                  }
                  placeholder="Phối đồ 3D"
                  className={`w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={`mb-1 block font-semibold ${secondaryCls}`}>Đường dẫn nút bấm phụ</span>
                <input
                  type="text"
                  value={slotForm.secondaryCtaUrl}
                  onChange={(e) =>
                    setSlotForm({
                      ...slotForm,
                      secondaryCtaUrl: e.target.value,
                    })
                  }
                  placeholder="/phoi-do"
                  className={`w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={`mb-1 block font-semibold ${secondaryCls}`}>Tông màu &amp; lớp phủ nền</span>
                <select
                  value={slotForm.ambientTheme}
                  onChange={(e) => {
                    const nextTheme = e.target
                      .value as NonNullable<HeroMoodOverlay['ambientTheme']>;
                    const preset =
                      MOOD_PRESETS[nextTheme] ?? MOOD_PRESETS.ATELIER_WARM;
                    setSlotForm((prev) => ({
                      ...prev,
                      ambientTheme: nextTheme,
                      accentColorHex: preset.accentColorHex,
                      textColorHex: preset.textColorHex,
                      scrimGradient: preset.scrimGradient,
                      vignetteOpacity: preset.vignetteOpacity,
                    }));
                  }}
                  className={`w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                >
                  {Object.entries(MOOD_PRESETS).map(([key, item]) => (
                    <option key={key} value={key}>
                      {item.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="flex items-center gap-2 self-end pb-2 text-xs">
                <input
                  type="checkbox"
                  checked={slotForm.showCountdown}
                  onChange={(e) =>
                    setSlotForm({
                      ...slotForm,
                      showCountdown: e.target.checked,
                    })
                  }
                />
                <span>Hiển thị đồng hồ đếm ngược đến giờ kết thúc</span>
              </label>

              {/* Optional Mobile Video */}
              <div
                className={`rounded-xl border p-3 text-xs sm:col-span-2 ${subCardCls}`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium">
                    Video riêng cho điện thoại (dọc 9:16 — tùy chọn)
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() =>
                        openMediaPicker({ kind: 'slotVideoMobile' })
                      }
                      className="rounded-lg border border-[var(--adm-border-strong)] px-2.5 py-1 text-[10.5px]"
                    >
                      Chọn thư viện
                    </button>
                    <label className="cursor-pointer rounded-lg bg-[var(--adm-text)] px-2.5 py-1 text-[10.5px] font-medium text-[var(--adm-surface)]">
                      {slotUploadingField === 'videoMobile'
                        ? 'Đang tải...'
                        : '↑ Tải video điện thoại'}
                      <input
                        type="file"
                        accept="video/mp4,video/webm"
                        disabled={slotUploadingField === 'videoMobile'}
                        onChange={(e) => {
                          void handleUploadSlotMedia(
                            'videoMobile',
                            e.target.files?.[0],
                          );
                          e.target.value = '';
                        }}
                        className="hidden"
                      />
                    </label>
                  </div>
                </div>
                <input
                  type="text"
                  aria-label="Đường dẫn video điện thoại"
                  value={slotForm.videoMobileUrl}
                  onChange={(e) =>
                    setSlotForm({
                      ...slotForm,
                      videoMobileUrl: e.target.value,
                    })
                  }
                  placeholder="Để trống sẽ tự dùng video màn hình lớn"
                  className={`mt-2 w-full rounded-lg border px-2.5 py-1.5 font-mono text-xs ${inputCls}`}
                />
              </div>

              <label className="text-xs sm:col-span-2">
                <span className={`mb-1 block font-semibold ${secondaryCls}`}>
                  Xử lý dự phòng khi tệp video bị thiếu hoặc lỗi
                </span>
                <select
                  value={slotForm.onVideoMissingPolicy}
                  onChange={(e) =>
                    setSlotForm({
                      ...slotForm,
                      onVideoMissingPolicy: e.target
                        .value as OnVideoMissingPolicy,
                    })
                  }
                  className={`w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                >
                  <option value={OnVideoMissingPolicy.FALLBACK_TO_POSTER}>
                    Tự động hiện ảnh nền tĩnh (giữ chiến dịch)
                  </option>
                  <option value={OnVideoMissingPolicy.AUTO_UNPUBLISH_HERO}>
                    Tự tạm dừng và quay về Video Mặc định Thương hiệu
                  </option>
                </select>
              </label>
            </div>
          ) : null}
        </div>
      </AdminModalShell>

      {/* ===================================================================== */}
      {/* NESTED MODAL (z-[85]): QUICK CREATE PRODUCT LINE                      */}
      {/* ===================================================================== */}
      {quickLineModalOpen && selectedBrandForModal ? (
        <QuickCreateProductLineModal
          brand={selectedBrandForModal}
          darkMode={darkMode}
          onClose={() => setQuickLineModalOpen(false)}
          onCreated={handleQuickLineCreated}
          onNotify={notify}
        />
      ) : null}

      {/* ===================================================================== */}
      {/* SLIDE-OVER DRAWER: MEDIA & VIDEO LIBRARY PICKER                       */}
      {/* ===================================================================== */}
      <AdminModalShell
        open={Boolean(pickerTarget)}
        darkMode={darkMode}
        layout="drawer"
        maxWidthClassName="max-w-3xl"
        zIndexClassName="z-[85]"
        eyebrow=""
        ariaLabel="Thư viện ảnh & video Trang chủ"
        title="Chọn video hoặc ảnh từ kho lưu trữ"
        onClose={() => setPickerTarget(null)}
      >
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={mediaTypeFilter}
              onChange={(e) => setMediaTypeFilter(e.target.value)}
              className={`rounded-lg border px-3 py-1.5 text-xs outline-none ${inputCls}`}
            >
              <option value="ALL">Mọi định dạng</option>
              <option value={MediaAssetType.HERO_VIDEO}>
                Video Trang chủ (MP4 / WebM)
              </option>
              <option value={MediaAssetType.HERO_POSTER}>
                Ảnh nền Trang chủ
              </option>
              <option value={MediaAssetType.LOOKBOOK_PHOTO}>
                Ảnh Lookbook
              </option>
              <option value={MediaAssetType.EDITORIAL_PHOTO}>
                Ảnh bài viết Gu Mặc
              </option>
            </select>
            <input
              type="search"
              value={mediaSearch}
              onChange={(e) => setMediaSearch(e.target.value)}
              placeholder="Tìm theo tên tệp hoặc đường dẫn..."
              className={`flex-1 rounded-lg border px-3 py-1.5 text-xs outline-none ${inputCls}`}
            />
            <button
              type="button"
              onClick={() => void loadMediaLibrary()}
              className="rounded-lg border border-[var(--adm-border-strong)] px-3 py-1.5 text-xs"
            >
              Tải lại
            </button>
          </div>

          {mediaLoading ? (
            <p className={`py-8 text-center text-xs ${mutedCls}`}>
              Đang tải kho lưu trữ ảnh &amp; video...
            </p>
          ) : filteredMediaAssets.length === 0 ? (
            <p className={`py-8 text-center text-xs ${mutedCls}`}>
              Chưa có tệp nào khớp bộ lọc. Bạn có thể bấm nút tải lên trực
              tiếp ngay trên biểu mẫu.
            </p>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {mediaPickerPag.paginatedItems.map((asset) => {
                const url = resolveMediaAssetUrl(asset);
                const isVideo =
                  asset.assetType === MediaAssetType.HERO_VIDEO ||
                  asset.mimeType.startsWith('video/') ||
                  isVideoMimeOrUrl(url);
                return (
                  <button
                    key={asset.id}
                    type="button"
                    disabled={!url || !pickerTarget}
                    onClick={() => {
                      if (!url || !pickerTarget) return;
                      applyMediaToTarget(pickerTarget, url, asset.id);
                      setPickerTarget(null);
                      notify({
                        kind: 'info',
                        title: 'ĐÃ CHỌN TỆP',
                        message: `Đã gắn ${asset.originalKey} vào biểu mẫu.`,
                      });
                    }}
                    className={`flex flex-col overflow-hidden rounded-2xl border p-2.5 text-left transition-all hover:border-[var(--adm-text)] disabled:opacity-45 ${subCardCls}`}
                  >
                    <div className="relative flex h-32 w-full items-center justify-center overflow-hidden rounded-xl bg-[#111214]">
                      {url && isVideo ? (
                        <video
                          src={url}
                          muted
                          playsInline
                          preload="metadata"
                          className="h-full w-full object-cover"
                        />
                      ) : url ? (
                        <img
                          src={url}
                          alt={asset.originalKey}
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <span className="text-[10px] text-[#D4D4D8]">
                          Tệp lưu trữ
                        </span>
                      )}
                      {isVideo ? (
                        <span className="absolute right-1.5 bottom-1.5 rounded bg-[#111214]/85 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-[#F4F4F5]">
                          ▶ VIDEO
                        </span>
                      ) : null}
                    </div>
                    <p className={`mt-2 font-mono text-[10px] ${goldTextCls}`}>
                      {isVideo ? 'Video' : 'Hình ảnh'}
                      {asset.width && asset.height
                        ? ` · ${asset.width}×${asset.height}`
                        : ''}
                    </p>
                    <p
                      className="mt-0.5 truncate font-mono text-[11px]"
                      title={asset.originalKey}
                    >
                      {asset.originalKey}
                    </p>
                  </button>
                );
              })}
            </div>
          )}

          {!mediaLoading && filteredMediaAssets.length > 0 ? (
            <div className="overflow-hidden rounded-2xl border border-[var(--adm-border)]">
              <PaginationBar
                page={mediaPickerPag.page}
                pageSize={mediaPickerPag.pageSize}
                totalItems={mediaPickerPag.totalItems}
                onPageChange={mediaPickerPag.setPage}
                onPageSizeChange={mediaPickerPag.setPageSize}
                pageSizeOptions={mediaPickerPag.pageSizeOptions}
                itemLabel="tệp lưu trữ"
                loading={mediaLoading}
                compact
              />
            </div>
          ) : null}
        </div>
      </AdminModalShell>
    </div>
  );
}
