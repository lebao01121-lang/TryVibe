'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ChangeEvent,
  type FormEvent,
} from 'react';
import {
  DEFAULT_ATELIER_BRAND_ID,
  DEFAULT_SILK_LINEN_LINE_ID,
  HERO_VIDEO_ALLOWED_MIME_TYPES,
  HERO_VIDEO_MAX_SIZE_BYTES,
  HeroDisplayMode,
  HeroSlotKind,
  HeroSlotStatus,
  HeroTargetScope,
  MediaAssetType,
  OnVideoMissingPolicy,
  type AtelierStep,
  type BrandDto,
  type BrandProductLineDto,
  type CampaignFinale,
  type CampaignHero,
  type CampaignIntro,
  type FeaturedVoice,
  type HeroMoodOverlay,
  type HeroPreviewTokenResponse,
  type HeroStageSlotDto,
  type HomeStageResponse,
  type HomepageCampaignDto,
  type MarketingCampaignDto,
  type MediaAssetDto,
  type ProductLineMerchandisingReadinessDto,
  type Role,
} from '@atelier/contracts';
import type { AdminTabKey } from '@/lib/admin-navigation';
import { adminFetch, type AdminStoredSession } from '@/lib/api-client';
import { usePagination } from '@/hooks/usePagination';
import { PaginationBar } from '@/components/PaginationBar';
import { emitPortalToast } from '../PortalToastBanner';
import {
  HeroMerchandisingTargetSection,
  type HeroCollectionOption,
} from './hero/HeroMerchandisingTargetSection';
import { QuickCreateProductLineModal } from './hero/QuickCreateProductLineModal';
import {
  buildCanonicalCampaignUrl,
  buildCanonicalCollectionUrl,
  buildCanonicalProductLineUrl,
  buildSuggestedLineCtaLabel,
  evaluateHeroPublishGuard,
  formatHeroMetricsSummary,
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

type HubSection = 'HERO_STAGE' | 'OTHER_SECTIONS';

type MediaPickerTarget =
  | { kind: 'slotPoster' }
  | { kind: 'slotVideoDesktop' }
  | { kind: 'slotVideoMobile' }
  | { kind: 'stepImage'; stepIndex: number };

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
  process.env.NEXT_PUBLIC_STOREFRONT_URL || 'http://127.0.0.1:3000'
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
    label: 'Atelier Warm (Vàng đồng & Nâu ấm)',
    accentColorHex: '#EBCF8F',
    textColorHex: '#FBF7EF',
    scrimGradient:
      'linear-gradient(90deg, rgba(28,20,16,0.92) 0%, rgba(28,20,16,0.68) 42%, rgba(28,20,16,0.2) 85%)',
    vignetteOpacity: 0.55,
  },
  HALLOWEEN_NOIR: {
    label: 'Halloween Noir (Đen tuyền & Hổ phách)',
    accentColorHex: '#F59E0B',
    textColorHex: '#FEF3C7',
    scrimGradient:
      'linear-gradient(90deg, rgba(12,10,14,0.94) 0%, rgba(24,10,18,0.72) 45%, rgba(18,12,22,0.28) 85%)',
    vignetteOpacity: 0.65,
  },
  FESTIVE_GOLD: {
    label: 'Festive Gold (Tết / Lễ hội Đỏ Vàng)',
    accentColorHex: '#F3D692',
    textColorHex: '#FFFDF5',
    scrimGradient:
      'linear-gradient(90deg, rgba(48,14,16,0.92) 0%, rgba(36,12,14,0.72) 45%, rgba(28,12,12,0.26) 85%)',
    vignetteOpacity: 0.55,
  },
  SUMMER_IVORY: {
    label: 'Summer Ivory (Kem sáng tinh giản)',
    accentColorHex: '#F3DFB1',
    textColorHex: '#FFFDF8',
    scrimGradient:
      'linear-gradient(90deg, rgba(28,20,16,0.84) 0%, rgba(28,20,16,0.55) 45%, rgba(28,20,16,0.16) 85%)',
    vignetteOpacity: 0.35,
  },
  CUSTOM: {
    label: 'Tùy chỉnh (Custom)',
    accentColorHex: '#EBCF8F',
    textColorHex: '#FBF7EF',
    scrimGradient:
      'linear-gradient(90deg, rgba(28,20,16,0.9) 0%, rgba(28,20,16,0.62) 45%, rgba(28,20,16,0.2) 85%)',
    vignetteOpacity: 0.5,
  },
};

const SLOT_STATUS_LABELS: Readonly<Record<HeroSlotStatus, string>> = {
  [HeroSlotStatus.ACTIVE]: 'Đang phát',
  [HeroSlotStatus.SCHEDULED]: 'Đã lên lịch',
  [HeroSlotStatus.PAUSED]: 'Tạm dừng',
  [HeroSlotStatus.DRAFT]: 'Bản nháp',
  [HeroSlotStatus.EXPIRED]: 'Đã hết hạn',
};

const SLOT_KIND_LABELS: Readonly<Record<HeroSlotKind, string>> = {
  [HeroSlotKind.DEFAULT_FALLBACK]: 'Video Mặc định',
  [HeroSlotKind.CAMPAIGN_TAKEOVER]: 'Theo Chiến dịch',
};

const DISPLAY_MODE_LABELS: Readonly<Record<HeroDisplayMode, string>> = {
  [HeroDisplayMode.EXCLUSIVE_TAKEOVER]: 'Độc chiếm trang chủ',
  [HeroDisplayMode.CAROUSEL_SLIDE]: 'Slide xoay vòng',
};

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
  displayMode: HeroDisplayMode.EXCLUSIVE_TAKEOVER,
  priority: '0',
  eyebrowText: 'TRYVIBE FASHION STORE · SẴN KHO XS–XL · THỬ ĐỒ AI',
  headlineVi: 'Mặc thử trước. Tự tin mọi khoảnh khắc.',
  subheadlineVi:
    'Tuyển chọn thiết kế lụa tơ tằm và linen hữu cơ may sẵn chuẩn phom dáng Việt — ướm thử dáng thật bằng AI trước khi đặt mua.',
  primaryCtaLabel: 'Khám phá Bộ sưu tập',
  primaryCtaUrl: '/bo-suu-tap',
  secondaryCtaLabel: 'Lookbook Tour',
  secondaryCtaUrl: '/cam-hung',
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

const EMPTY_INTRO: CampaignIntro = {
  monogramLeft: '',
  monogramAmp: '&',
  monogramRight: '',
  tagline: '',
  brandName: '',
  brandSub: '',
};

const EMPTY_HERO: CampaignHero = {
  eyebrow: '',
  title: '',
  lead: '',
  primaryCtaLabel: '',
  serviceNote: '',
  posterUrl: '',
  videoWebmUrl: '',
  videoMp4Url: '',
};

const EMPTY_FINALE: CampaignFinale = {
  eyebrow: '',
  leadMain: '',
  leadEmphasis: '',
  ctaLabel: '',
  showroomInfo: '',
  wordmark: '',
  featuredVoices: [],
};

function formatVnDateTime(iso: string | null | undefined): string {
  if (!iso) return 'Không giới hạn';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso.slice(0, 16);
  return new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(dt);
}

function toLocalDtInput(iso: string | null | undefined): string {
  if (!iso) return '';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}T${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
}

function toIsoOrUndefined(localDt: string): string | undefined {
  const trimmed = localDt.trim();
  if (!trimmed) return undefined;
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
}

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

function extractList<T>(data: unknown, keys: string[]): T[] {
  if (Array.isArray(data)) return data as T[];
  if (data && typeof data === 'object') {
    const rec = data as Record<string, unknown>;
    for (const k of keys) {
      if (Array.isArray(rec[k])) return rec[k] as T[];
    }
  }
  return [];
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

  // Active sub-tab
  const [activeSection, setActiveSection] = useState<HubSection>('HERO_STAGE');

  // Homepage secondary sections (Intro / Atelier Steps / Finale)
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [intro, setIntro] = useState<CampaignIntro>(EMPTY_INTRO);
  const [heroLegacySnapshot, setHeroLegacySnapshot] =
    useState<CampaignHero>(EMPTY_HERO);
  const [atelierSteps, setAtelierSteps] = useState<AtelierStep[]>([]);
  const [finale, setFinale] = useState<CampaignFinale>(EMPTY_FINALE);
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);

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
  const [uploadingFieldKey, setUploadingFieldKey] = useState<string | null>(
    null,
  );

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
        setActiveSection('HERO_STAGE');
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

  const loadHomepageSecondary = useCallback(async () => {
    setLoading(true);
    setFeedback(null);
    const res = await adminFetch<HomepageCampaignDto>(
      '/api/v1/admin/homepage-campaign',
    );
    if (res.ok && res.data) {
      if (res.data.intro) setIntro(res.data.intro);
      if (res.data.hero) {
        setHeroLegacySnapshot({
          ...res.data.hero,
          posterUrl: res.data.hero.posterUrl ?? res.data.heroPosterUrl ?? '',
          videoWebmUrl: res.data.hero.videoWebmUrl ?? '',
          videoMp4Url:
            res.data.hero.videoMp4Url ?? res.data.heroVideoUrl ?? '',
        });
      }
      if (Array.isArray(res.data.atelierSteps)) {
        setAtelierSteps(res.data.atelierSteps);
      }
      if (res.data.finale) setFinale(res.data.finale);
      setUpdatedAt(res.data.updatedAt ?? null);
    } else if (!res.ok) {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          'Chưa thể tải cấu hình phần nội dung trang chủ từ BFF.',
      });
    }
    setLoading(false);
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
    void loadHomepageSecondary();
    void loadHeroStageSchedule();
    void loadLiveHomeStage();
    void loadMerchandisingCatalog();
  }, [
    loadHomepageSecondary,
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
      } else if (target.kind === 'stepImage') {
        setAtelierSteps((prev) =>
          prev.map((step, i) =>
            i === target.stepIndex ? { ...step, imageUrl: url } : step,
          ),
        );
      }
    },
    [],
  );

  const handleDirectUploadStep = async (
    target: { kind: 'stepImage'; stepIndex: number },
    fieldKey: string,
    event: ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0];
    if (!file) return;
    setUploadingFieldKey(fieldKey);
    try {
      const formData = new FormData();
      formData.append('file', file);
      formData.append('assetType', MediaAssetType.LOOKBOOK_PHOTO);
      const res = await adminFetch<MediaAssetDto & { url?: string }>(
        '/api/v1/admin/media/upload',
        {
          method: 'POST',
          timeoutMs: 60_000,
          body: formData,
        },
      );
      if (res.ok && res.data) {
        const url = resolveMediaAssetUrl(res.data);
        if (url) {
          applyMediaToTarget(target, url, res.data.id ?? null);
          notify({
            kind: 'success',
            title: 'TẢI ẢNH THÀNH CÔNG',
            message: `Đã tải lên ${file.name} vào Thư viện Media.`,
          });
        }
      } else {
        notify({
          kind: 'error',
          title: 'TẢI ẢNH THẤT BẠI',
          message: res.error?.message || 'Không thể tải ảnh lên Media Pipeline.',
        });
      }
    } finally {
      setUploadingFieldKey(null);
      event.target.value = '';
    }
  };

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
          label: `Độc lập (P=${slot.priority})`,
          detail: 'Không trùng giờ phát sóng với chiến dịch khác.',
        });
        continue;
      }
      const higher = overlapping
        .filter((o) => o.priority > slot.priority)
        .sort((a, b) => b.priority - a.priority);
      const lower = overlapping.filter((o) => o.priority < slot.priority);
      if (higher.length > 0) {
        const top = higher[0]!;
        map.set(slot.id, {
          kind: 'OVERRIDDEN',
          label: `Bị đè (P=${slot.priority} < ${top.priority})`,
          detail: `Bị ghi đè khi trùng giờ bởi "${top.campaignName || top.headlineVi}" (ưu tiên ${top.priority}).`,
        });
      } else if (lower.length > 0) {
        const minLower = Math.min(...lower.map((l) => l.priority));
        map.set(slot.id, {
          kind: 'WINNER',
          label: `Ưu tiên đè (P=${slot.priority} > ${minLower})`,
          detail: `Đè lên ${lower.length} lịch trùng giờ có độ ưu tiên thấp hơn.`,
        });
      } else if (slot.displayMode === HeroDisplayMode.CAROUSEL_SLIDE) {
        map.set(slot.id, {
          kind: 'CAROUSEL',
          label: `Xoay vòng (P=${slot.priority})`,
          detail: `Xoay vòng cùng ${overlapping.length} slide khác có cùng mức ưu tiên.`,
        });
      } else {
        map.set(slot.id, {
          kind: 'WINNER',
          label: `Cùng ưu tiên P=${slot.priority}`,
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
      priority: kind === HeroSlotKind.CAMPAIGN_TAKEOVER ? '100' : '0',
      eyebrowText: preCampaign
        ? `CHIẾN DỊCH · ${preCampaign.code}`
        : EMPTY_SLOT_FORM.eyebrowText,
      headlineVi: preCampaign?.name ?? EMPTY_SLOT_FORM.headlineVi,
      subheadlineVi: preCampaign?.subtitle ?? EMPTY_SLOT_FORM.subheadlineVi,
      primaryCtaLabel: suggestedLabel,
      primaryCtaUrl: canonicalUrl,
      posterImageUrl:
        preCampaign?.heroBannerUrl || heroLegacySnapshot.posterUrl || '',
      videoDesktopUrl:
        kind === HeroSlotKind.DEFAULT_FALLBACK
          ? heroLegacySnapshot.videoMp4Url ||
            heroLegacySnapshot.videoWebmUrl ||
            ''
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
      displayMode: slot.displayMode,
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
        message: `Đã tải ${file.name} lên kho MinIO và gắn vào sân khấu Hero.`,
      });
    } else {
      notify({
        kind: 'error',
        title: 'TẢI LÊN THẤT BẠI',
        message: res.error?.message || 'Không thể tải tệp lên Media Pipeline.',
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
        accentColorHex: slotForm.accentColorHex.trim() || '#EBCF8F',
        textColorHex: slotForm.textColorHex.trim() || '#FBF7EF',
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
        title: isEdit ? 'ĐÃ CẬP NHẬT VIDEO HERO' : 'ĐÃ TẠO VIDEO HERO MỚI',
        message: `Đã lưu "${slotForm.headlineVi}" và tự động làm mới Trang chủ (:3000) tức thì.`,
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

  // --- Secondary Homepage Sections handlers ---
  const updateStep = (index: number, patch: Partial<AtelierStep>) => {
    setAtelierSteps((prev) =>
      prev.map((step, i) => (i === index ? { ...step, ...patch } : step)),
    );
  };

  const updateVoice = (index: number, patch: Partial<FeaturedVoice>) => {
    setFinale((prev) => ({
      ...prev,
      featuredVoices: prev.featuredVoices.map((voice, i) =>
        i === index ? { ...voice, ...patch } : voice,
      ),
    }));
  };

  const handleSaveSecondarySections = async (
    event: FormEvent<HTMLFormElement>,
  ) => {
    event.preventDefault();
    setSaving(true);
    setFeedback(null);

    const normalizedHero: CampaignHero = {
      ...heroLegacySnapshot,
      videoWebmUrl: heroLegacySnapshot.videoWebmUrl?.trim()
        ? heroLegacySnapshot.videoWebmUrl.trim()
        : null,
      videoMp4Url: heroLegacySnapshot.videoMp4Url?.trim()
        ? heroLegacySnapshot.videoMp4Url.trim()
        : null,
    };

    const res = await adminFetch<HomepageCampaignDto>(
      '/api/v1/admin/homepage-campaign',
      {
        method: 'PUT',
        body: JSON.stringify({
          tagline: intro.tagline,
          eyebrow: normalizedHero.eyebrow,
          title: normalizedHero.title,
          subtitle: normalizedHero.lead,
          ctaLabel: normalizedHero.primaryCtaLabel,
          serviceNote: normalizedHero.serviceNote,
          heroPosterUrl: normalizedHero.posterUrl || null,
          heroVideoUrl:
            normalizedHero.videoMp4Url || normalizedHero.videoWebmUrl || null,
          intro,
          hero: normalizedHero,
          atelierSteps,
          finale,
        }),
      },
    );

    if (res.ok && res.data) {
      setUpdatedAt(res.data.updatedAt ?? new Date().toISOString());
      const msg =
        'Đã lưu nội dung Màn mở màn, Hành trình Xưởng may & Cuối trang thành công! Cache Trang chủ đã được làm mới tức thì.';
      setFeedback({ kind: 'success', message: msg });
      notify({
        kind: 'success',
        title: 'ĐÃ LƯU NỘI DUNG TRANG CHỦ',
        message: msg,
      });
      onRefreshOverview?.();
    } else {
      const msg = res.error?.message || 'Lưu nội dung Trang chủ thất bại.';
      setFeedback({ kind: 'error', message: msg });
      notify({
        kind: 'error',
        title: 'LƯU THẤT BẠI',
        message: msg,
      });
    }
    setSaving(false);
  };

  // --- Theme Tokens ---
  const cardCls = darkMode
    ? 'border-[#B08A4A]/30 bg-[#1A130E] text-[#FBF7EF]'
    : 'border-[#B08A4A]/25 bg-[#FFFDF9] text-[#1C1410]';
  const subCardCls = darkMode
    ? 'border-[#B08A4A]/25 bg-[#231912] text-[#FBF7EF]'
    : 'border-[#B08A4A]/25 bg-[#FBF7EF] text-[#1C1410]';
  const mutedCls = darkMode ? 'text-[#B4A391]' : 'text-[#7A6A5B]';
  const secondaryCls = darkMode ? 'text-[#DFD2C2]' : 'text-[#5C4B41]';
  const goldTextCls = darkMode ? 'text-[#EBCF8F]' : 'text-[#8A672C]';
  const inputCls = darkMode
    ? 'border-[#B08A4A]/35 bg-[#140E0A] text-[#FBF7EF] placeholder:text-[#8E7D6B] focus:border-[#EBCF8F]'
    : 'border-[#B08A4A]/35 bg-white text-[#1C1410] placeholder:text-[#7A6A5B] focus:border-[#1C1410]';

  const liveOverlay = useMemo(
    () => resolvePreviewOverlay(liveActiveSlot),
    [liveActiveSlot],
  );
  const liveVideoUrl = liveActiveSlot?.videoDesktopUrl?.trim() || null;
  const livePosterUrl =
    liveActiveSlot?.posterImageUrl?.trim() ||
    heroLegacySnapshot.posterUrl?.trim() ||
    null;

  const activeFilterCampaign =
    slotCampaignFilter !== 'ALL'
      ? campaignById.get(slotCampaignFilter) ?? null
      : null;

  return (
    <div data-testid="hero-stage-hub" className="space-y-6">
      {/* Unified Header & 2 Sub-tabs */}
      <section className={`rounded-3xl border p-6 ${cardCls}`}>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <p className={`ledger-eyebrow ${goldTextCls}`}>
              Trung tâm Quản trị Video &amp; Sân khấu Trang chủ (:3000) · 1 Nguồn Dữ Liệu Duy Nhất
            </p>
            <h2 className="font-editorial mt-1 text-3xl font-normal tracking-tight">
              Video &amp; Hero Trang chủ Storefront
            </h2>
            <p className={`mt-1 text-xs leading-relaxed ${mutedCls}`}>
              Quản lý tập trung toàn bộ video nền MP4/WebM, ảnh Poster dự phòng và lịch phát sóng
              theo Chiến dịch hiển thị ở màn hình đầu tiên của Trang chủ. Mọi thay đổi có hiệu lực
              tức thì.
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <a
              href={STOREFRONT_BASE_URL}
              target="_blank"
              rel="noreferrer"
              className={`rounded-full border px-4 py-2 text-xs font-medium transition-colors ${
                darkMode
                  ? 'border-[#EBCF8F]/45 bg-[#231912] text-[#EBCF8F] hover:bg-[#2F2117]'
                  : 'border-[#B08A4A]/45 bg-[#FBF7EF] text-[#8A672C] hover:border-[#1C1410]'
              }`}
            >
              Mở Trang chủ (:3000) ↗
            </a>
            {onNavigateTab ? (
              <button
                type="button"
                onClick={() => onNavigateTab('media')}
                className="rounded-full border border-[#B08A4A]/40 px-4 py-2 text-xs transition-colors hover:border-[#B08A4A]"
              >
                Mở Thư viện Media &amp; Video
              </button>
            ) : null}
          </div>
        </div>

        {/* 2 Clean Sub-tabs */}
        <div className="mt-5 flex flex-wrap gap-2">
          <button
            type="button"
            data-testid="hero-hub-subtab-stage"
            onClick={() => setActiveSection('HERO_STAGE')}
            className={`rounded-full px-4 py-2 text-xs font-medium transition-colors ${
              activeSection === 'HERO_STAGE'
                ? darkMode
                  ? 'bg-[#EBCF8F] text-[#1C1410]'
                  : 'bg-[#1C1410] text-[#EBCF8F]'
                : darkMode
                  ? 'border border-[#B08A4A]/35 bg-[#231912] text-[#DFD2C2]'
                  : 'border border-[#B08A4A]/35 bg-[#FBF7EF] text-[#5C4B41]'
            }`}
          >
            1. Video &amp; Sân khấu Hero ({stageSlots.length})
          </button>
          <button
            type="button"
            data-testid="hero-hub-subtab-other"
            onClick={() => setActiveSection('OTHER_SECTIONS')}
            className={`rounded-full px-4 py-2 text-xs font-medium transition-colors ${
              activeSection === 'OTHER_SECTIONS'
                ? darkMode
                  ? 'bg-[#EBCF8F] text-[#1C1410]'
                  : 'bg-[#1C1410] text-[#EBCF8F]'
                : darkMode
                  ? 'border border-[#B08A4A]/35 bg-[#231912] text-[#DFD2C2]'
                  : 'border border-[#B08A4A]/35 bg-[#FBF7EF] text-[#5C4B41]'
            }`}
          >
            2. Nội dung khác Trang chủ (Mở màn · Xưởng may · Cuối trang)
          </button>
        </div>
      </section>

      {/* ===================================================================== */}
      {/* TAB 1: VIDEO & HERO STAGE (LIVE PREVIEW + SCHEDULE TABLE)            */}
      {/* ===================================================================== */}
      {activeSection === 'HERO_STAGE' ? (
        <div className="space-y-6">
          {/* Live Preview Card: What Customers See Right Now on :3000 */}
          <section
            data-testid="hero-live-preview-card"
            className={`overflow-hidden rounded-3xl border ${cardCls}`}
          >
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#B08A4A]/20 px-6 py-4">
              <div className="flex flex-wrap items-center gap-2.5">
                <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/45 bg-emerald-500/15 px-3 py-1 text-[11px] font-semibold text-emerald-600 dark:text-emerald-300">
                  <span className="h-2 w-2 animate-pulse rounded-full bg-emerald-500" />
                  Đang phát trực tiếp trên Trang chủ (:3000)
                </span>
                {liveActiveSlot ? (
                  <span
                    className={`rounded-full border border-[#B08A4A]/40 px-2.5 py-0.5 text-[11px] font-medium ${goldTextCls}`}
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
                <button
                  type="button"
                  onClick={() => void refreshAllHeroData()}
                  className="rounded-full border border-[#B08A4A]/40 px-3.5 py-1.5 text-xs"
                >
                  Làm mới
                </button>
                {matchedEditableLiveSlot ? (
                  <button
                    type="button"
                    data-testid="hero-live-edit-btn"
                    onClick={() => openEditStageSlot(matchedEditableLiveSlot)}
                    className={`rounded-full px-4 py-1.5 text-xs font-semibold ${
                      darkMode
                        ? 'bg-[#EBCF8F] text-[#1C1410]'
                        : 'bg-[#1C1410] text-[#EBCF8F]'
                    }`}
                  >
                    ✎ Sửa / Đổi Video đang phát
                  </button>
                ) : null}
              </div>
            </div>

            <div className="grid gap-6 p-6 lg:grid-cols-[1.35fr_1fr]">
              {/* 16:9 Live Video/Poster Stage Preview */}
              <div className="relative aspect-video w-full overflow-hidden rounded-2xl border border-[#B08A4A]/35 bg-[#16100C] shadow-inner">
                {livePosterUrl ? (
                  <img
                    src={livePosterUrl}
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

                {/* Top Media Mode Pill */}
                <div className="absolute top-3 left-3 z-10 flex flex-wrap items-center gap-1.5">
                  <span className="rounded-full border border-[#EBCF8F]/45 bg-[#1C1410]/80 px-2.5 py-0.5 font-mono text-[10px] font-semibold text-[#EBCF8F] backdrop-blur-sm">
                    {liveVideoUrl
                      ? '▶ ĐANG PHÁT VIDEO'
                      : livePosterUrl
                        ? '🖼 ẢNH POSTER TĨNH'
                        : '✦ CHƯA CẤU HÌNH MEDIA'}
                  </span>
                  {liveActiveSlot?.showCountdown ? (
                    <span className="rounded-full border border-amber-400/50 bg-amber-500/20 px-2.5 py-0.5 text-[10px] font-medium text-amber-200 backdrop-blur-sm">
                      Có đếm ngược
                    </span>
                  ) : null}
                </div>

                {/* Simulated Hero Text & CTA Overlay */}
                <div
                  className="absolute inset-x-0 bottom-0 z-10 flex flex-col justify-end p-5"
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
                  <h3 className="font-editorial mt-1 line-clamp-2 text-2xl leading-tight sm:text-3xl">
                    {liveActiveSlot?.headlineVi ||
                      'Mặc thử trước. Tự tin mọi khoảnh khắc.'}
                  </h3>
                  {liveActiveSlot?.subheadlineVi ? (
                    <p className="mt-1.5 line-clamp-2 max-w-lg text-xs opacity-85">
                      {liveActiveSlot.subheadlineVi}
                    </p>
                  ) : null}
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <span className="rounded-full bg-[#B08A4A] px-3.5 py-1 text-[10px] font-semibold uppercase tracking-[0.14em] text-[#1C1410]">
                      {liveActiveSlot?.primaryCtaLabel || 'Khám phá Bộ sưu tập'}
                    </span>
                    <span className="rounded-full border border-[#EBCF8F]/55 bg-[#1C1410]/55 px-3 py-1 text-[10px] uppercase tracking-[0.14em] text-[#EBCF8F]">
                      {liveActiveSlot?.secondaryCtaLabel || 'Lookbook Tour'}
                    </span>
                  </div>
                </div>
              </div>

              {/* Right Column: Active Media Details + Quick Time-Travel */}
              <div className="flex flex-col justify-between gap-4">
                <div className="space-y-3">
                  <div className={`rounded-2xl border p-3.5 text-xs ${subCardCls}`}>
                    <p className={`text-[10px] font-semibold uppercase tracking-[0.16em] ${goldTextCls}`}>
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
                        <dt className={`shrink-0 ${mutedCls}`}>Video Desktop:</dt>
                        <dd
                          className="max-w-[230px] truncate font-mono text-[11px]"
                          title={liveVideoUrl || 'Chưa gắn video (đang phát ảnh Poster)'}
                        >
                          {liveVideoUrl || 'Chưa gắn — đang hiển thị ảnh Poster'}
                        </dd>
                      </div>
                      <div className="flex items-start justify-between gap-3">
                        <dt className={`shrink-0 ${mutedCls}`}>Ảnh Poster:</dt>
                        <dd
                          className="max-w-[230px] truncate font-mono text-[11px]"
                          title={livePosterUrl || 'Chưa cấu hình ảnh Poster'}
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
                    <p className={`text-[10px] font-semibold uppercase tracking-[0.16em] ${goldTextCls}`}>
                      Xem thử Trang chủ tại thời điểm bất kỳ
                    </p>
                    <p className={`mt-1 text-[11px] ${mutedCls}`}>
                      Chọn mốc ngày giờ tương lai để kiểm tra chiến dịch sẽ tự bật/tự gỡ đúng
                      giây trên Trang chủ trước khi phát sóng thật.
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
                        className="shrink-0 whitespace-nowrap rounded-full border border-[#B08A4A]/50 px-3.5 py-1.5 text-xs font-medium transition-colors hover:bg-[#B08A4A]/15 disabled:opacity-50"
                      >
                        {previewBusy ? 'Đang tạo...' : 'Xem thử ↗'}
                      </button>
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    data-testid="hero-fallback-create-btn"
                    onClick={() => openCreateSlot(HeroSlotKind.DEFAULT_FALLBACK)}
                    className={`flex-1 whitespace-nowrap rounded-full px-4 py-2.5 text-xs font-semibold uppercase tracking-[0.1em] ${
                      darkMode
                        ? 'bg-[#EBCF8F] text-[#1C1410]'
                        : 'bg-[#1C1410] text-[#EBCF8F]'
                    }`}
                  >
                    + Thêm Video Mặc định
                  </button>
                  <button
                    type="button"
                    data-testid="hero-campaign-create-btn"
                    onClick={() => openCreateSlot(HeroSlotKind.CAMPAIGN_TAKEOVER)}
                    className="flex-1 whitespace-nowrap rounded-full border border-[#B08A4A]/55 px-4 py-2.5 text-xs font-semibold uppercase tracking-[0.1em]"
                  >
                    + Lên lịch Video Chiến dịch
                  </button>
                </div>
              </div>
            </div>
          </section>

          {/* Active Campaign Filter Banner (when deep-linked from Campaigns & Flash Sale) */}
          {activeFilterCampaign ? (
            <div
              className={`flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#B08A4A]/45 px-5 py-3 text-xs ${subCardCls}`}
            >
              <span>
                Đang lọc Video Hero của chiến dịch:{' '}
                <strong className={goldTextCls}>
                  {activeFilterCampaign.name} ({activeFilterCampaign.code})
                </strong>
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => openCreateSlot(HeroSlotKind.CAMPAIGN_TAKEOVER)}
                  className={`rounded-full px-3.5 py-1 text-[11px] font-semibold ${
                    darkMode
                      ? 'bg-[#EBCF8F] text-[#1C1410]'
                      : 'bg-[#1C1410] text-[#EBCF8F]'
                  }`}
                >
                  + Gắn Video cho chiến dịch này
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setSlotCampaignFilter('ALL');
                    setSlotKindFilter('ALL');
                  }}
                  className="rounded-full border border-[#B08A4A]/40 px-3 py-1 text-[11px]"
                >
                  Xem tất cả
                </button>
              </div>
            </div>
          ) : null}

          {/* Paginated Master Broadcast Schedule Table */}
          <section
            data-testid="hero-stage-schedule-panel"
            className={`overflow-hidden rounded-3xl border ${cardCls}`}
          >
            <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#B08A4A]/20 p-6">
              <div className="min-w-0">
                <p className={`ledger-eyebrow ${goldTextCls}`}>
                  Danh sách Video &amp; Lịch Phát Sóng Trang chủ · Giờ Việt Nam (Asia/Ho_Chi_Minh)
                </p>
                <h3 className="font-editorial mt-1 text-2xl">
                  Tất cả Video &amp; Sân khấu Hero ({filteredStageSlots.length})
                </h3>
                <p className={`mt-1 text-xs ${mutedCls}`}>
                  Khi có Chiến dịch đang trong khung giờ phát, video Chiến dịch có độ ưu tiên cao
                  nhất sẽ tự động thay thế Video Mặc định và tự quay về Mặc định ngay khi hết giờ.
                </p>
              </div>
              <button
                type="button"
                onClick={() => void refreshAllHeroData()}
                disabled={slotsLoading}
                className="shrink-0 rounded-full border border-[#B08A4A]/45 px-4 py-2 text-xs disabled:opacity-50"
              >
                {slotsLoading ? 'Đang tải...' : 'Làm mới danh sách'}
              </button>
            </div>

            {/* Filter Bar */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#B08A4A]/15 px-6 py-3.5">
              <div className="flex flex-wrap items-center gap-1.5">
                {(
                  [
                    ['ALL', `Tất cả (${stageSlots.length})`],
                    [
                      HeroSlotKind.CAMPAIGN_TAKEOVER,
                      `Theo Chiến dịch (${stageSlots.filter((s) => s.slotKind === HeroSlotKind.CAMPAIGN_TAKEOVER).length})`,
                    ],
                    [
                      HeroSlotKind.DEFAULT_FALLBACK,
                      `Video Mặc định (${defaultFallbackCount})`,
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
                        ? darkMode
                          ? 'bg-[#EBCF8F] text-[#1C1410]'
                          : 'bg-[#1C1410] text-[#EBCF8F]'
                        : 'border border-[#B08A4A]/35'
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
                    className={`max-w-[200px] rounded-full border px-3 py-1.5 text-xs outline-none ${inputCls}`}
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
                  className={`rounded-full border px-3 py-1.5 text-xs outline-none ${inputCls}`}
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
                  className={`w-48 rounded-full border px-3.5 py-1.5 text-xs outline-none ${inputCls}`}
                />
              </div>
            </div>

            {/* Table Wrapper */}
            <div className="w-full overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead
                  className={`text-[10px] uppercase tracking-[0.14em] ${
                    darkMode
                      ? 'border-b border-[#B08A4A]/25 bg-[#241A13] text-[#EBCF8F]'
                      : 'border-b border-[#B08A4A]/20 bg-[#F4EBDA]/75 text-[#8A672C]'
                  }`}
                >
                  <tr>
                    <th className="px-5 py-3">Xem trước &amp; Nội dung</th>
                    <th className="px-4 py-3">
                      Thương hiệu &amp; Dòng SP đích
                    </th>
                    <th className="whitespace-nowrap px-4 py-3">
                      Hiệu quả chuyển đổi
                    </th>
                    <th className="whitespace-nowrap px-4 py-3">
                      Chế độ &amp; Ưu tiên
                    </th>
                    <th className="whitespace-nowrap px-4 py-3">
                      Khung giờ phát (VN)
                    </th>
                    <th className="whitespace-nowrap px-4 py-3">
                      Ưu tiên lịch
                    </th>
                    <th className="whitespace-nowrap px-4 py-3">Trạng thái</th>
                    <th className="whitespace-nowrap px-5 py-3 text-right">
                      Thao tác
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#B08A4A]/15">
                  {slotsLoading ? (
                    <tr>
                      <td
                        colSpan={8}
                        className={`px-6 py-8 text-center text-xs ${mutedCls}`}
                      >
                        Đang tải danh sách Video &amp; Lịch phát sóng...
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
                              ? darkMode
                                ? 'bg-emerald-950/25'
                                : 'bg-emerald-50/55'
                              : slot.slotKind === HeroSlotKind.DEFAULT_FALLBACK
                                ? darkMode
                                  ? 'bg-[#281E14]/50'
                                  : 'bg-[#FBF5E8]/60'
                                : ''
                          }
                        >
                          <td className="px-5 py-3.5 align-top">
                            <div className="flex items-start gap-3">
                              <div className="relative h-12 w-20 shrink-0 overflow-hidden rounded-lg border border-[#B08A4A]/35 bg-[#16100C]">
                                {slot.posterImageUrl ? (
                                  <img
                                    src={slot.posterImageUrl}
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
                                <span className="absolute right-1 bottom-1 rounded bg-[#16100C]/85 px-1 py-0.5 font-mono text-[8.5px] font-bold text-[#EBCF8F]">
                                  {hasVideo ? 'VIDEO' : 'POSTER'}
                                </span>
                              </div>

                              <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span
                                    className={`whitespace-nowrap rounded-md px-2 py-0.5 text-[10px] font-semibold ${
                                      slot.slotKind ===
                                      HeroSlotKind.DEFAULT_FALLBACK
                                        ? 'bg-[#B08A4A] text-[#1C1410]'
                                        : 'bg-[#1C1410] text-[#EBCF8F]'
                                    }`}
                                  >
                                    {SLOT_KIND_LABELS[slot.slotKind]}
                                  </span>
                                  {isLiveNow ? (
                                    <span className="whitespace-nowrap rounded-full bg-emerald-500/20 px-2 py-0.5 text-[10px] font-semibold text-emerald-600 dark:text-emerald-300">
                                      ● Đang lên sóng
                                    </span>
                                  ) : null}
                                  {campName ? (
                                    <span
                                      className={`max-w-[160px] truncate rounded-full border border-[#B08A4A]/35 px-2 py-0.5 text-[10px] ${goldTextCls}`}
                                      title={campName}
                                    >
                                      {campName}
                                    </span>
                                  ) : null}
                                </div>
                                <p
                                  className="mt-1 max-w-[240px] truncate font-semibold"
                                  title={slot.headlineVi}
                                >
                                  {slot.headlineVi}
                                </p>
                                {slot.subheadlineVi ? (
                                  <p
                                    className={`mt-0.5 max-w-[240px] truncate text-[11px] ${mutedCls}`}
                                    title={slot.subheadlineVi}
                                  >
                                    {slot.subheadlineVi}
                                  </p>
                                ) : null}
                              </div>
                            </div>
                          </td>

                          <td className="px-4 py-3.5 align-top">
                            {targetDisplay.isBrandLine ? (
                              <div className="min-w-0 space-y-0.5">
                                <p
                                  className="max-w-[200px] truncate font-semibold"
                                  title={
                                    targetDisplay.brandName ??
                                    'TryVibe Atelier'
                                  }
                                >
                                  {targetDisplay.brandName || 'Thương hiệu'}
                                </p>
                                <p
                                  className={`max-w-[200px] truncate text-[11px] font-medium ${goldTextCls}`}
                                  title={targetDisplay.lineName ?? ''}
                                >
                                  {targetDisplay.lineName}
                                </p>
                                {targetDisplay.canonicalUrl ? (
                                  <p
                                    className={`max-w-[200px] truncate font-mono text-[10px] ${mutedCls}`}
                                    title={targetDisplay.canonicalUrl}
                                  >
                                    {targetDisplay.canonicalUrl}
                                  </p>
                                ) : null}
                                <div className="flex flex-wrap items-center gap-1 pt-0.5">
                                  {targetDisplay.filmstripEnabled ? (
                                    <span className="whitespace-nowrap rounded border border-[#B08A4A]/35 px-1.5 py-0.2 text-[9.5px]">
                                      Khay SP
                                    </span>
                                  ) : null}
                                  {targetDisplay.tryonCtaEnabled ? (
                                    <span className="whitespace-nowrap rounded border border-[#B08A4A]/35 px-1.5 py-0.2 text-[9.5px]">
                                      Thử AI
                                    </span>
                                  ) : null}
                                  {targetDisplay.pinnedCount > 0 ? (
                                    <span className="whitespace-nowrap rounded bg-[#B08A4A]/15 px-1.5 py-0.2 font-mono text-[9.5px] tabular-nums">
                                      {targetDisplay.pinnedCount} ghim
                                    </span>
                                  ) : null}
                                </div>
                              </div>
                            ) : (
                              <div className="min-w-0 space-y-0.5">
                                <span className="inline-block whitespace-nowrap rounded-full border border-[#B08A4A]/35 px-2 py-0.5 text-[10px]">
                                  {targetDisplay.scopeLabel}
                                </span>
                                <p
                                  className={`max-w-[190px] truncate font-mono text-[10.5px] ${mutedCls}`}
                                  title={targetDisplay.canonicalUrl ?? '—'}
                                >
                                  {targetDisplay.canonicalUrl || '—'}
                                </p>
                              </div>
                            )}
                          </td>

                          <td className="whitespace-nowrap px-4 py-3.5 align-top font-mono text-[10.5px] tabular-nums">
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
                                Click dòng:{' '}
                                <strong>
                                  {metricsSummary.lineCtaClicks.toLocaleString('vi-VN')}
                                </strong>{' '}
                                · Thử AI:{' '}
                                <strong>
                                  {metricsSummary.tryonLaunches.toLocaleString('vi-VN')}
                                </strong>
                              </p>
                              <span
                                className={`inline-flex whitespace-nowrap rounded-full border border-[#B08A4A]/40 px-2 py-0.5 text-[10px] font-bold tabular-nums ${goldTextCls}`}
                              >
                                CTR: {metricsSummary.ctrLabel}
                              </span>
                            </div>
                          </td>

                          <td className="whitespace-nowrap px-4 py-3.5 align-top tabular-nums">
                            <span className="inline-block rounded-full border border-[#B08A4A]/40 px-2.5 py-0.5 text-[10px]">
                              {DISPLAY_MODE_LABELS[slot.displayMode]}
                            </span>
                            <p className={`mt-1 font-mono text-xs font-bold ${goldTextCls}`}>
                              Ưu tiên: {slot.priority}
                            </p>
                          </td>

                          <td className="whitespace-nowrap px-4 py-3.5 align-top font-mono text-[10.5px] tabular-nums">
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

                          <td className="whitespace-nowrap px-4 py-3.5 align-top">
                            {overlap ? (
                              <span
                                title={overlap.detail}
                                className={`inline-flex whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10px] font-semibold ${
                                  overlap.kind === 'WINNER'
                                    ? 'border-emerald-500/45 bg-emerald-500/15 text-emerald-600 dark:text-emerald-300'
                                    : overlap.kind === 'OVERRIDDEN'
                                      ? 'border-amber-500/50 bg-amber-500/15 text-amber-700 dark:text-amber-300'
                                      : overlap.kind === 'FALLBACK'
                                        ? 'border-[#B08A4A]/50 bg-[#B08A4A]/15 text-[#8A672C] dark:text-[#EBCF8F]'
                                        : overlap.kind === 'CAROUSEL'
                                          ? 'border-sky-500/45 bg-sky-500/15 text-sky-600 dark:text-sky-300'
                                          : 'border-[#7A6A5B]/35 text-[#7A6A5B]'
                                }`}
                              >
                                {overlap.label}
                              </span>
                            ) : null}
                          </td>

                          <td className="whitespace-nowrap px-4 py-3.5 align-top">
                            <span
                              className={`inline-flex whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10px] font-semibold ${
                                slot.status === HeroSlotStatus.ACTIVE
                                  ? 'border-emerald-500/45 bg-emerald-500/15 text-emerald-600 dark:text-emerald-300'
                                  : slot.status === HeroSlotStatus.SCHEDULED
                                    ? 'border-sky-500/45 bg-sky-500/15 text-sky-600 dark:text-sky-300'
                                    : slot.status === HeroSlotStatus.PAUSED
                                      ? 'border-amber-500/45 bg-amber-500/15 text-amber-700 dark:text-amber-300'
                                      : 'border-[#7A6A5B]/35 text-[#7A6A5B]'
                              }`}
                            >
                              {SLOT_STATUS_LABELS[slot.status]}
                            </span>
                          </td>

                          <td className="whitespace-nowrap px-5 py-3.5 text-right align-top">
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
                                  className="whitespace-nowrap rounded-full border border-[#B08A4A]/45 px-2.5 py-1 text-[10.5px] disabled:cursor-not-allowed disabled:opacity-40"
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
                                className="whitespace-nowrap rounded-full border border-[#B08A4A]/45 px-2.5 py-1 text-[10.5px]"
                              >
                                Xem thử
                              </button>

                              <button
                                type="button"
                                onClick={() => openEditStageSlot(slot)}
                                className={`whitespace-nowrap rounded-full px-3 py-1 text-[10.5px] font-medium ${
                                  darkMode
                                    ? 'bg-[#EBCF8F]/20 text-[#EBCF8F]'
                                    : 'bg-[#1C1410] text-[#EBCF8F]'
                                }`}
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
                                className="whitespace-nowrap rounded-full border border-[#8B2E2E]/45 px-2.5 py-1 text-[10.5px] text-[#8B2E2E] disabled:cursor-not-allowed disabled:opacity-40 dark:text-rose-300"
                              >
                                {slotDeletingId === slot.id
                                  ? '...'
                                  : isLastDefaultFallback
                                    ? '🔒 Khóa'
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
              itemLabel="video / lịch Hero"
              loading={slotsLoading}
            />
          </section>
        </div>
      ) : null}

      {/* ===================================================================== */}
      {/* TAB 2: OTHER HOMEPAGE SECTIONS (INTRO / ATELIER STEPS / FINALE)      */}
      {/* Legacy duplicated Hero form has been permanently removed here.       */}
      {/* ===================================================================== */}
      {activeSection === 'OTHER_SECTIONS' ? (
        loading ? (
          <p className={`text-xs ${mutedCls}`}>
            Đang tải cấu hình nội dung Trang chủ...
          </p>
        ) : (
          <form onSubmit={handleSaveSecondarySections} className="space-y-6">
            <div
              className={`flex flex-wrap items-center justify-between gap-4 rounded-3xl border p-6 ${cardCls}`}
            >
              <div>
                <p className={`ledger-eyebrow ${goldTextCls}`}>
                  Nội dung phụ Trang chủ · Tự động làm mới Cache Storefront
                </p>
                <h3 className="font-editorial mt-1 text-2xl">
                  Màn mở màn, Hành trình Xưởng may &amp; Phần kết Trang chủ
                </h3>
                <p className={`mt-1 text-xs ${mutedCls}`}>
                  Lưu ý: Video &amp; ảnh nền đầu trang chủ đã được quản lý tập trung duy nhất tại{' '}
                  <button
                    type="button"
                    onClick={() => setActiveSection('HERO_STAGE')}
                    className={`underline ${goldTextCls}`}
                  >
                    Tab 1: Video &amp; Sân khấu Hero
                  </button>
                  .
                </p>
                {updatedAt ? (
                  <p className={`mt-1 font-mono text-[11px] ${mutedCls}`}>
                    Cập nhật lần cuối:{' '}
                    {new Date(updatedAt).toLocaleString('vi-VN')}
                  </p>
                ) : null}
              </div>

              <div className="flex gap-2.5">
                <button
                  type="button"
                  onClick={() => void loadHomepageSecondary()}
                  className={`rounded-full border px-4 py-2 text-xs ${
                    darkMode
                      ? 'border-[#B08A4A]/45 text-[#EBCF8F]'
                      : 'border-[#B08A4A]/45 text-[#8A672C]'
                  }`}
                >
                  Tải lại
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className={`rounded-full px-6 py-2 text-xs font-medium uppercase tracking-[0.14em] disabled:opacity-50 ${
                    darkMode
                      ? 'bg-[#EBCF8F] text-[#1C1410]'
                      : 'bg-[#1C1410] text-[#EBCF8F]'
                  }`}
                >
                  {saving ? 'Đang lưu...' : 'Lưu thay đổi'}
                </button>
              </div>
            </div>

            {feedback ? (
              <div
                role="status"
                className={`rounded-2xl border px-5 py-3.5 text-xs ${
                  feedback.kind === 'success'
                    ? darkMode
                      ? 'border-emerald-500/45 bg-emerald-950/50 text-emerald-200'
                      : 'border-[#2E6B47]/35 bg-[#F2FBF6] text-[#1E4B32]'
                    : darkMode
                      ? 'border-rose-500/45 bg-rose-950/50 text-rose-200'
                      : 'border-[#8B2E2E]/35 bg-[#FFF5F4] text-[#8B2E2E]'
                }`}
              >
                {feedback.message}
              </div>
            ) : null}

            {/* Section 1: Intro Curtain */}
            <section className={`rounded-3xl border p-6 ${cardCls}`}>
              <p className={`ledger-eyebrow ${goldTextCls}`}>
                1. Màn mở màn (Intro Curtain) &amp; Nhận diện Thương hiệu
              </p>
              <div className="mt-4 grid gap-4 sm:grid-cols-3">
                <label className="text-xs">
                  <span className={secondaryCls}>Monogram Trái</span>
                  <input
                    type="text"
                    value={intro.monogramLeft}
                    onChange={(e) =>
                      setIntro({ ...intro, monogramLeft: e.target.value })
                    }
                    className={`mt-1 w-full rounded-xl border px-3 py-2 text-sm outline-none ${inputCls}`}
                  />
                </label>
                <label className="text-xs">
                  <span className={secondaryCls}>Ký tự nối (&amp;)</span>
                  <input
                    type="text"
                    value={intro.monogramAmp}
                    onChange={(e) =>
                      setIntro({ ...intro, monogramAmp: e.target.value })
                    }
                    className={`mt-1 w-full rounded-xl border px-3 py-2 text-sm outline-none ${inputCls}`}
                  />
                </label>
                <label className="text-xs">
                  <span className={secondaryCls}>Monogram Phải</span>
                  <input
                    type="text"
                    value={intro.monogramRight}
                    onChange={(e) =>
                      setIntro({ ...intro, monogramRight: e.target.value })
                    }
                    className={`mt-1 w-full rounded-xl border px-3 py-2 text-sm outline-none ${inputCls}`}
                  />
                </label>
                <label className="text-xs">
                  <span className={secondaryCls}>Tên thương hiệu</span>
                  <input
                    type="text"
                    value={intro.brandName}
                    onChange={(e) =>
                      setIntro({ ...intro, brandName: e.target.value })
                    }
                    className={`mt-1 w-full rounded-xl border px-3 py-2 text-sm outline-none ${inputCls}`}
                  />
                </label>
                <label className="text-xs">
                  <span className={secondaryCls}>Phụ đề nhỏ</span>
                  <input
                    type="text"
                    value={intro.brandSub}
                    onChange={(e) =>
                      setIntro({ ...intro, brandSub: e.target.value })
                    }
                    className={`mt-1 w-full rounded-xl border px-3 py-2 text-sm outline-none ${inputCls}`}
                  />
                </label>
                <label className="text-xs">
                  <span className={secondaryCls}>Khẩu hiệu mở màn</span>
                  <input
                    type="text"
                    value={intro.tagline}
                    onChange={(e) =>
                      setIntro({ ...intro, tagline: e.target.value })
                    }
                    className={`mt-1 w-full rounded-xl border px-3 py-2 text-sm outline-none ${inputCls}`}
                  />
                </label>
              </div>
            </section>

            {/* Section 2: Atelier Steps */}
            <section className={`rounded-3xl border p-6 ${cardCls}`}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className={`ledger-eyebrow ${goldTextCls}`}>
                  2. Hành trình Xưởng may (#atelier)
                </p>
                <button
                  type="button"
                  onClick={() =>
                    setAtelierSteps((prev) => [
                      ...prev,
                      {
                        stepOrder: prev.length + 1,
                        timeTarget: '18:00',
                        title: `Công đoạn ${prev.length + 1}`,
                        description: 'Mô tả công đoạn thủ công tại xưởng.',
                        imageUrl: '',
                        imageAlt: 'Ảnh công đoạn xưởng may',
                      },
                    ])
                  }
                  className="rounded-full border border-[#B08A4A]/40 px-3 py-1 text-[11px]"
                >
                  + Thêm bước
                </button>
              </div>

              <div className="mt-4 grid gap-4 md:grid-cols-2">
                {atelierSteps.map((step, idx) => (
                  <div
                    key={`step-${step.stepOrder}-${idx}`}
                    className={`space-y-3 rounded-2xl border p-4 ${subCardCls}`}
                  >
                    <div className="flex items-center justify-between">
                      <p
                        className={`font-mono text-[11px] font-semibold ${goldTextCls}`}
                      >
                        Bước 0{step.stepOrder}
                      </p>
                      {atelierSteps.length > 1 ? (
                        <button
                          type="button"
                          onClick={() =>
                            setAtelierSteps((prev) =>
                              prev
                                .filter((_, i) => i !== idx)
                                .map((s, orderIdx) => ({
                                  ...s,
                                  stepOrder: orderIdx + 1,
                                })),
                            )
                          }
                          className="text-[10.5px] text-[#8B2E2E] hover:underline dark:text-rose-300"
                        >
                          Xóa bước
                        </button>
                      ) : null}
                    </div>

                    <div className="grid grid-cols-[110px_1fr] gap-2.5">
                      <label className="text-xs">
                        <span className={secondaryCls}>Mốc giờ</span>
                        <input
                          type="text"
                          value={step.timeTarget}
                          onChange={(e) =>
                            updateStep(idx, { timeTarget: e.target.value })
                          }
                          className={`mt-1 w-full rounded-lg border px-2.5 py-1.5 font-mono text-xs outline-none ${inputCls}`}
                        />
                      </label>
                      <label className="text-xs">
                        <span className={secondaryCls}>Tiêu đề công đoạn</span>
                        <input
                          type="text"
                          value={step.title}
                          onChange={(e) =>
                            updateStep(idx, { title: e.target.value })
                          }
                          className={`mt-1 w-full rounded-lg border px-2.5 py-1.5 text-xs outline-none ${inputCls}`}
                        />
                      </label>
                    </div>

                    <label className="block text-xs">
                      <span className={secondaryCls}>Mô tả chi tiết</span>
                      <textarea
                        rows={2}
                        value={step.description}
                        onChange={(e) =>
                          updateStep(idx, { description: e.target.value })
                        }
                        className={`mt-1 w-full rounded-lg border px-2.5 py-1.5 text-xs outline-none ${inputCls}`}
                      />
                    </label>

                    <div className="space-y-1.5 text-xs">
                      <span className={secondaryCls}>Ảnh công đoạn</span>
                      <input
                        type="text"
                        value={step.imageUrl}
                        onChange={(e) =>
                          updateStep(idx, { imageUrl: e.target.value })
                        }
                        placeholder="https://.../atelier-step.webp"
                        className={`w-full rounded-lg border px-2.5 py-1.5 font-mono text-[11px] outline-none ${inputCls}`}
                      />
                      <div className="mt-1.5 flex flex-wrap items-center gap-2">
                        {step.imageUrl ? (
                          <img
                            src={step.imageUrl}
                            alt={step.imageAlt || 'Xem trước'}
                            className="h-10 w-10 shrink-0 rounded-lg border border-[#B08A4A]/35 object-cover"
                          />
                        ) : null}
                        <button
                          type="button"
                          onClick={() =>
                            openMediaPicker({
                              kind: 'stepImage',
                              stepIndex: idx,
                            })
                          }
                          className="rounded-full border border-[#B08A4A]/45 px-3 py-1 text-[11px]"
                        >
                          Chọn từ Thư viện
                        </button>
                        <label
                          className={`cursor-pointer rounded-full px-3 py-1 text-[11px] font-medium ${
                            darkMode
                              ? 'bg-[#EBCF8F] text-[#1C1410]'
                              : 'bg-[#1C1410] text-[#EBCF8F]'
                          }`}
                        >
                          {uploadingFieldKey === `step-${idx}`
                            ? 'Đang tải...'
                            : '↑ Tải ảnh lên'}
                          <input
                            type="file"
                            accept="image/webp,image/png,image/jpeg"
                            disabled={uploadingFieldKey === `step-${idx}`}
                            onChange={(e) =>
                              void handleDirectUploadStep(
                                { kind: 'stepImage', stepIndex: idx },
                                `step-${idx}`,
                                e,
                              )
                            }
                            className="hidden"
                          />
                        </label>
                      </div>
                    </div>

                    <label className="block text-xs">
                      <span className={secondaryCls}>Chú thích ảnh</span>
                      <input
                        type="text"
                        value={step.imageAlt}
                        onChange={(e) =>
                          updateStep(idx, { imageAlt: e.target.value })
                        }
                        className={`mt-1 w-full rounded-lg border px-2.5 py-1.5 text-xs outline-none ${inputCls}`}
                      />
                    </label>
                  </div>
                ))}
              </div>
            </section>

            {/* Section 3: Finale & Featured Voices */}
            <section className={`rounded-3xl border p-6 ${cardCls}`}>
              <p className={`ledger-eyebrow ${goldTextCls}`}>
                3. Phần kết, Chữ rọi sáng &amp; Đánh giá Xác thực (#contact)
              </p>
              <div className="mt-4 grid gap-4 sm:grid-cols-2">
                <label className="text-xs">
                  <span className={secondaryCls}>Dòng chính</span>
                  <input
                    type="text"
                    value={finale.leadMain}
                    onChange={(e) =>
                      setFinale({ ...finale, leadMain: e.target.value })
                    }
                    className={`mt-1 w-full rounded-xl border px-3 py-2 text-sm outline-none ${inputCls}`}
                  />
                </label>
                <label className="text-xs">
                  <span className={secondaryCls}>Dòng nhấn in nghiêng</span>
                  <input
                    type="text"
                    value={finale.leadEmphasis}
                    onChange={(e) =>
                      setFinale({ ...finale, leadEmphasis: e.target.value })
                    }
                    className={`mt-1 w-full rounded-xl border px-3 py-2 text-sm outline-none ${inputCls}`}
                  />
                </label>
                <label className="text-xs">
                  <span className={secondaryCls}>Thông tin Showroom</span>
                  <input
                    type="text"
                    value={finale.showroomInfo}
                    onChange={(e) =>
                      setFinale({ ...finale, showroomInfo: e.target.value })
                    }
                    className={`mt-1 w-full rounded-xl border px-3 py-2 text-sm outline-none ${inputCls}`}
                  />
                </label>
                <label className="text-xs">
                  <span className={secondaryCls}>Chữ rọi sáng khổ lớn</span>
                  <input
                    type="text"
                    value={finale.wordmark}
                    onChange={(e) =>
                      setFinale({ ...finale, wordmark: e.target.value })
                    }
                    className={`mt-1 w-full rounded-xl border px-3 py-2 text-sm outline-none ${inputCls}`}
                  />
                </label>
              </div>

              <div className="mt-6 space-y-3">
                <p
                  className={`text-xs font-semibold uppercase tracking-[0.16em] ${goldTextCls}`}
                >
                  Đánh giá xác thực nổi bật
                </p>
                <div className="grid gap-3 lg:grid-cols-3">
                  {finale.featuredVoices.map((voice, vIdx) => (
                    <div
                      key={`voice-${vIdx}`}
                      className={`space-y-2 rounded-2xl border p-3.5 text-xs ${subCardCls}`}
                    >
                      <input
                        type="text"
                        value={voice.author}
                        onChange={(e) =>
                          updateVoice(vIdx, { author: e.target.value })
                        }
                        placeholder="Tên khách hàng"
                        className={`w-full rounded-lg border px-2.5 py-1.5 text-xs font-medium outline-none ${inputCls}`}
                      />
                      <input
                        type="text"
                        value={voice.fitMeta}
                        onChange={(e) =>
                          updateVoice(vIdx, { fitMeta: e.target.value })
                        }
                        placeholder="Số đo & Size đã mặc"
                        className={`w-full rounded-lg border px-2.5 py-1.5 font-mono text-[11px] outline-none ${inputCls}`}
                      />
                      <textarea
                        rows={2}
                        value={voice.quote}
                        onChange={(e) =>
                          updateVoice(vIdx, { quote: e.target.value })
                        }
                        placeholder="Trích dẫn đánh giá"
                        className={`w-full rounded-lg border px-2.5 py-1.5 text-xs outline-none ${inputCls}`}
                      />
                    </div>
                  ))}
                </div>
              </div>
            </section>
          </form>
        )
      ) : null}

      {/* ===================================================================== */}
      {/* MODAL: SMART CREATE / EDIT HERO VIDEO SLOT                            */}
      {/* ===================================================================== */}
      {slotModalOpen ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Cấu hình Video & Sân khấu Hero Trang chủ"
          className="fixed inset-0 z-[75] flex items-center justify-center bg-[#0D0805]/72 p-4 sm:p-6 backdrop-blur-xs"
        >
          <form
            onSubmit={handleSaveStageSlot}
            className={`flex max-h-[88vh] w-full max-w-3xl flex-col overflow-hidden rounded-3xl border shadow-2xl ${cardCls}`}
          >
            {/* Pinned Header */}
            <div className="flex shrink-0 items-start justify-between gap-3 border-b border-[#B08A4A]/20 px-6 py-4">
              <div>
                <p className={`ledger-eyebrow ${goldTextCls}`}>
                  {SLOT_KIND_LABELS[slotForm.slotKind]}
                </p>
                <h3 className="font-editorial mt-0.5 text-2xl">
                  {slotForm.id
                    ? 'Chỉnh sửa Video & Sân khấu Hero'
                    : 'Thêm Video / Sân khấu Hero Trang chủ'}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setSlotModalOpen(false)}
                className="shrink-0 rounded-full border border-[#B08A4A]/40 px-3 py-1 text-xs transition-colors hover:border-[#B08A4A]"
              >
                Đóng ✕
              </button>
            </div>

            {/* Scrollable Middle Body */}
            <div className="adm-modal-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 py-4">
            {/* Primary Fields */}
            <div className="grid gap-3.5 sm:grid-cols-2">
              <label className="text-xs">
                <span className={secondaryCls}>Loại sân khấu</span>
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
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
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
                <span className={secondaryCls}>Trạng thái phát sóng</span>
                <select
                  value={slotForm.status}
                  onChange={(e) =>
                    setSlotForm({
                      ...slotForm,
                      status: e.target.value as HeroSlotStatus,
                    })
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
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
                  <span className={secondaryCls}>Gắn với Chiến dịch *</span>
                  <select
                    required
                    value={slotForm.campaignId}
                    onChange={(e) => handleSelectCampaignInForm(e.target.value)}
                    className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                  >
                    <option value="">-- Chọn chiến dịch Marketing --</option>
                    {campaigns.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name} ({c.code}) · {c.status}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}

              {/* Video Desktop Upload & Picker */}
              <div
                className={`rounded-2xl border p-3.5 text-xs sm:col-span-2 ${subCardCls}`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold">
                    Video nền Trang chủ (MP4 / WebM ≤ 25MB)
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() =>
                        openMediaPicker({ kind: 'slotVideoDesktop' })
                      }
                      className="rounded-full border border-[#B08A4A]/45 px-3 py-1 text-[11px]"
                    >
                      Chọn từ Thư viện
                    </button>
                    <label
                      className={`cursor-pointer rounded-full px-3 py-1 text-[11px] font-semibold ${
                        darkMode
                          ? 'bg-[#EBCF8F] text-[#1C1410]'
                          : 'bg-[#1C1410] text-[#EBCF8F]'
                      }`}
                    >
                      {slotUploadingField === 'videoDesktop'
                        ? 'Đang tải...'
                        : '↑ Tải Video MP4/WebM'}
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
                        className="rounded-full border border-[#8B2E2E]/40 px-2.5 py-1 text-[11px] text-[#8B2E2E] dark:text-rose-300"
                      >
                        Gỡ video
                      </button>
                    ) : null}
                  </div>
                </div>

                {slotForm.videoDesktopUrl ? (
                  <div className="mt-2.5 overflow-hidden rounded-xl border border-[#B08A4A]/30 bg-[#16100C]">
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
                  value={slotForm.videoDesktopUrl}
                  onChange={(e) =>
                    setSlotForm({
                      ...slotForm,
                      videoDesktopUrl: e.target.value,
                    })
                  }
                  placeholder="Tải lên ở trên hoặc dán đường dẫn .mp4 / .webm (để trống nếu chỉ hiện ảnh Poster)"
                  className={`mt-2 w-full rounded-xl border px-3 py-1.5 font-mono text-xs ${inputCls}`}
                />
              </div>

              {/* Poster Image Upload & Picker */}
              <div
                className={`rounded-2xl border p-3.5 text-xs sm:col-span-2 ${subCardCls}`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold">
                    Ảnh Poster nền (hiện tức thì trước khi video tải xong)
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => openMediaPicker({ kind: 'slotPoster' })}
                      className="rounded-full border border-[#B08A4A]/45 px-3 py-1 text-[11px]"
                    >
                      Chọn từ Thư viện
                    </button>
                    <label
                      className={`cursor-pointer rounded-full px-3 py-1 text-[11px] font-semibold ${
                        darkMode
                          ? 'bg-[#EBCF8F] text-[#1C1410]'
                          : 'bg-[#1C1410] text-[#EBCF8F]'
                      }`}
                    >
                      {slotUploadingField === 'poster'
                        ? 'Đang tải...'
                        : '↑ Tải ảnh Poster'}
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
                      src={slotForm.posterImageUrl}
                      alt="Poster preview"
                      className="h-12 w-20 shrink-0 rounded-lg border border-[#B08A4A]/35 object-cover"
                    />
                  ) : null}
                  <input
                    type="text"
                    value={slotForm.posterImageUrl}
                    onChange={(e) =>
                      setSlotForm({
                        ...slotForm,
                        posterImageUrl: e.target.value,
                      })
                    }
                    placeholder="https://.../hero-poster.webp"
                    className={`min-w-0 flex-1 rounded-xl border px-3 py-1.5 font-mono text-xs ${inputCls}`}
                  />
                </div>
              </div>

              <label className="text-xs sm:col-span-2">
                <span className={secondaryCls}>Tiêu đề chính hiển thị *</span>
                <input
                  type="text"
                  required
                  value={slotForm.headlineVi}
                  onChange={(e) =>
                    setSlotForm({ ...slotForm, headlineVi: e.target.value })
                  }
                  placeholder="VD: Mặc thử trước. Tự tin mọi khoảnh khắc."
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                />
              </label>

              <label className="text-xs sm:col-span-2">
                <span className={secondaryCls}>Mô tả ngắn bên dưới tiêu đề</span>
                <textarea
                  rows={2}
                  value={slotForm.subheadlineVi}
                  onChange={(e) =>
                    setSlotForm({ ...slotForm, subheadlineVi: e.target.value })
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                />
              </label>

              {/* Merchandising Target Selector (Brand -> Product Line -> Live Readiness -> Cue Pinning) */}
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
                <span className={secondaryCls}>Nhãn nút bấm chính</span>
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
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Đường dẫn nút bấm chính</span>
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
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls} ${
                    slotForm.targetScope === HeroTargetScope.BRAND_PRODUCT_LINE
                      ? 'cursor-not-allowed opacity-80'
                      : ''
                  }`}
                />
                {slotForm.targetScope === HeroTargetScope.BRAND_PRODUCT_LINE ? (
                  <span className={`mt-1 block text-[10.5px] ${goldTextCls}`}>
                    Tự động đồng bộ URL theo Dòng sản phẩm
                  </span>
                ) : null}
              </label>

              {slotForm.slotKind === HeroSlotKind.CAMPAIGN_TAKEOVER ? (
                <>
                  <label className="text-xs">
                    <span className={secondaryCls}>
                      Giờ bắt đầu phát (VN)
                    </span>
                    <input
                      type="datetime-local"
                      value={slotForm.startsAt}
                      onChange={(e) =>
                        setSlotForm({ ...slotForm, startsAt: e.target.value })
                      }
                      className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                    />
                  </label>

                  <label className="text-xs">
                    <span className={secondaryCls}>
                      Giờ tự động gỡ (VN)
                    </span>
                    <input
                      type="datetime-local"
                      value={slotForm.endsAt}
                      onChange={(e) =>
                        setSlotForm({ ...slotForm, endsAt: e.target.value })
                      }
                      className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                    />
                  </label>
                </>
              ) : null}
            </div>

            {/* Collapsible Advanced Options */}
            <div className="mt-4 rounded-2xl border border-[#B08A4A]/25 p-3.5">
              <button
                type="button"
                onClick={() => setShowAdvancedForm((prev) => !prev)}
                className="flex w-full items-center justify-between text-left text-xs font-semibold"
              >
                <span className={goldTextCls}>
                  Tùy chọn nâng cao (Video Mobile, Bảng màu Mood, Đếm ngược, Ưu tiên)
                </span>
                <span className={mutedCls}>
                  {showAdvancedForm ? 'Thu gọn ▲' : 'Mở rộng ▼'}
                </span>
              </button>

              {showAdvancedForm ? (
                <div className="mt-3.5 grid gap-3.5 border-t border-[#B08A4A]/15 pt-3.5 sm:grid-cols-2">
                  <label className="text-xs sm:col-span-2">
                    <span className={secondaryCls}>
                      Dòng nhãn nhỏ phía trên tiêu đề (Eyebrow)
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
                      className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                    />
                  </label>

                  <label className="text-xs">
                    <span className={secondaryCls}>Nhãn nút bấm phụ</span>
                    <input
                      type="text"
                      value={slotForm.secondaryCtaLabel}
                      onChange={(e) =>
                        setSlotForm({
                          ...slotForm,
                          secondaryCtaLabel: e.target.value,
                        })
                      }
                      placeholder="Lookbook Tour"
                      className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                    />
                  </label>

                  <label className="text-xs">
                    <span className={secondaryCls}>Đường dẫn nút bấm phụ</span>
                    <input
                      type="text"
                      value={slotForm.secondaryCtaUrl}
                      onChange={(e) =>
                        setSlotForm({
                          ...slotForm,
                          secondaryCtaUrl: e.target.value,
                        })
                      }
                      placeholder="/cam-hung"
                      className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                    />
                  </label>

                  <label className="text-xs">
                    <span className={secondaryCls}>Bảng màu &amp; lớp phủ Mood</span>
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
                      className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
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

                  <label className="text-xs">
                    <span className={secondaryCls}>Chế độ hiển thị</span>
                    <select
                      value={slotForm.displayMode}
                      onChange={(e) =>
                        setSlotForm({
                          ...slotForm,
                          displayMode: e.target.value as HeroDisplayMode,
                        })
                      }
                      className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                    >
                      <option value={HeroDisplayMode.EXCLUSIVE_TAKEOVER}>
                        Độc chiếm toàn màn hình Hero
                      </option>
                      <option value={HeroDisplayMode.CAROUSEL_SLIDE}>
                        Slide xoay vòng cùng các chiến dịch khác
                      </option>
                    </select>
                  </label>

                  <label className="text-xs">
                    <span className={secondaryCls}>
                      Độ ưu tiên khi trùng giờ (số lớn hơn thắng)
                    </span>
                    <input
                      type="number"
                      min={0}
                      max={10000}
                      value={slotForm.priority}
                      onChange={(e) =>
                        setSlotForm({ ...slotForm, priority: e.target.value })
                      }
                      className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                    />
                  </label>

                  {/* Optional Mobile Video */}
                  <div
                    className={`rounded-xl border p-3 text-xs sm:col-span-2 ${subCardCls}`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium">
                        Video riêng cho Điện thoại (dọc 9:16 — tùy chọn)
                      </span>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            openMediaPicker({ kind: 'slotVideoMobile' })
                          }
                          className="rounded-full border border-[#B08A4A]/45 px-2.5 py-1 text-[10.5px]"
                        >
                          Chọn thư viện
                        </button>
                        <label className="cursor-pointer rounded-full bg-[#1C1410] px-2.5 py-1 text-[10.5px] font-medium text-[#EBCF8F]">
                          {slotUploadingField === 'videoMobile'
                            ? 'Đang tải...'
                            : '↑ Tải video Mobile'}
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
                      value={slotForm.videoMobileUrl}
                      onChange={(e) =>
                        setSlotForm({
                          ...slotForm,
                          videoMobileUrl: e.target.value,
                        })
                      }
                      placeholder="Để trống sẽ tự dùng Video Desktop"
                      className={`mt-2 w-full rounded-lg border px-2.5 py-1.5 font-mono text-xs ${inputCls}`}
                    />
                  </div>

                  <label className="text-xs sm:col-span-2">
                    <span className={secondaryCls}>
                      Xử lý dự phòng khi tệp Video bị thiếu hoặc lỗi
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
                      className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                    >
                      <option value={OnVideoMissingPolicy.FALLBACK_TO_POSTER}>
                        Tự động hiện Ảnh Poster tĩnh (giữ chiến dịch)
                      </option>
                      <option value={OnVideoMissingPolicy.AUTO_UNPUBLISH_HERO}>
                        Tự tạm dừng và quay về Video Mặc định Thương hiệu
                      </option>
                    </select>
                  </label>
                </div>
              ) : null}
            </div>
            </div>

            {/* Pinned Footer */}
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-[#B08A4A]/20 px-6 py-4">
              <div className="min-w-0 text-[11px]">
                {publishGuard.isPublishBlocked ? (
                  <span className="font-medium text-rose-600 dark:text-rose-300">
                    ⛔ Đang khóa lưu: Bản quyền dòng SP quá hạn
                  </span>
                ) : cueValidation.hasError ? (
                  <span className="font-medium text-rose-600 dark:text-rose-300">
                    ⚠ Kiểm tra mốc giây ghim mẫu trong Video
                  </span>
                ) : null}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setSlotModalOpen(false)}
                  className="rounded-full border border-[#B08A4A]/40 px-4 py-2 text-xs transition-colors hover:border-[#B08A4A]"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  data-testid="hero-slot-save-btn"
                  disabled={
                    slotSaving ||
                    publishGuard.isPublishBlocked ||
                    cueValidation.hasError
                  }
                  title={
                    publishGuard.isPublishBlocked
                      ? publishGuard.blockReasonVi ?? undefined
                      : cueValidation.hasError
                        ? 'Mốc Đến giây phải lớn hơn hoặc bằng Từ giây'
                        : undefined
                  }
                  className={`rounded-full px-6 py-2 text-xs font-semibold uppercase tracking-[0.12em] disabled:cursor-not-allowed disabled:opacity-45 ${
                    darkMode
                      ? 'bg-[#EBCF8F] text-[#1C1410]'
                      : 'bg-[#1C1410] text-[#EBCF8F]'
                  }`}
                >
                  {slotSaving ? 'Đang lưu...' : 'Lưu & Áp dụng ngay'}
                </button>
              </div>
            </div>
          </form>
        </div>
      ) : null}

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
      {/* MODAL: MEDIA & VIDEO LIBRARY PICKER                                   */}
      {/* ===================================================================== */}
      {pickerTarget ? (
        <div
          role="dialog"
          aria-modal="true"
          data-modal-layer="nested"
          aria-label="Thư viện Media & Video"
          onClick={(e) => {
            if (e.target === e.currentTarget) setPickerTarget(null);
          }}
          className="fixed inset-0 z-[85] flex items-center justify-center bg-[#0D0805]/72 p-4 sm:p-6 backdrop-blur-xs"
        >
          <div
            className={`flex max-h-[86vh] w-full max-w-3xl flex-col overflow-hidden rounded-3xl border p-6 shadow-2xl ${cardCls}`}
          >
            <div className="flex shrink-0 flex-wrap items-start justify-between gap-3 border-b border-[#B08A4A]/20 pb-4">
              <div>
                <p className={`ledger-eyebrow ${goldTextCls}`}>
                  Thư viện Media &amp; Video · MinIO
                </p>
                <h3 className="font-editorial mt-0.5 text-2xl">
                  Chọn Video / Ảnh từ Thư viện
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setPickerTarget(null)}
                className="rounded-full border border-[#B08A4A]/40 px-3 py-1 text-xs transition-colors hover:border-[#B08A4A]"
              >
                Đóng ✕
              </button>
            </div>

            <div className="mt-4 flex shrink-0 flex-wrap items-center gap-2">
              <select
                value={mediaTypeFilter}
                onChange={(e) => setMediaTypeFilter(e.target.value)}
                className={`rounded-full border px-3 py-1.5 text-xs outline-none ${inputCls}`}
              >
                <option value="ALL">Mọi định dạng Media</option>
                <option value={MediaAssetType.HERO_VIDEO}>
                  Video Hero (MP4 / WebM)
                </option>
                <option value={MediaAssetType.HERO_POSTER}>
                  Ảnh Poster Hero
                </option>
                <option value={MediaAssetType.LOOKBOOK_PHOTO}>
                  Ảnh Lookbook
                </option>
                <option value={MediaAssetType.EDITORIAL_PHOTO}>
                  Ảnh Tạp chí Editorial
                </option>
              </select>
              <input
                type="search"
                value={mediaSearch}
                onChange={(e) => setMediaSearch(e.target.value)}
                placeholder="Tìm theo tên tệp hoặc đường dẫn..."
                className={`flex-1 rounded-full border px-3.5 py-1.5 text-xs outline-none ${inputCls}`}
              />
              <button
                type="button"
                onClick={() => void loadMediaLibrary()}
                className="rounded-full border border-[#B08A4A]/40 px-3 py-1.5 text-xs"
              >
                Tải lại
              </button>
            </div>

            <div className="adm-modal-scroll mt-4 min-h-0 flex-1 overflow-y-auto overscroll-contain pr-1">
              {mediaLoading ? (
                <p className={`py-8 text-center text-xs ${mutedCls}`}>
                  Đang tải Thư viện Media &amp; Video...
                </p>
              ) : filteredMediaAssets.length === 0 ? (
                <p className={`py-8 text-center text-xs ${mutedCls}`}>
                  Chưa có tệp nào khớp bộ lọc. Bạn có thể bấm nút tải lên trực
                  tiếp ngay trên form.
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
                        disabled={!url}
                        onClick={() => {
                          if (!url) return;
                          applyMediaToTarget(pickerTarget, url, asset.id);
                          setPickerTarget(null);
                          notify({
                            kind: 'info',
                            title: 'ĐÃ CHỌN TỆP',
                            message: `Đã gắn ${asset.originalKey} vào biểu mẫu.`,
                          });
                        }}
                        className={`flex flex-col overflow-hidden rounded-2xl border p-2.5 text-left transition-all hover:border-[#B08A4A] disabled:opacity-45 ${subCardCls}`}
                      >
                        <div className="relative flex h-32 w-full items-center justify-center overflow-hidden rounded-xl bg-[#16100C]">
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
                            <span className="font-mono text-[10px] text-[#EBCF8F]">
                              {asset.assetType}
                            </span>
                          )}
                          {isVideo ? (
                            <span className="absolute right-1.5 bottom-1.5 rounded bg-[#16100C]/85 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-[#EBCF8F]">
                              ▶ VIDEO
                            </span>
                          ) : null}
                        </div>
                        <p className={`mt-2 font-mono text-[10px] ${goldTextCls}`}>
                          {asset.assetType}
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
            </div>

            {!mediaLoading && filteredMediaAssets.length > 0 ? (
              <div className="mt-3 overflow-hidden rounded-2xl border border-[#B08A4A]/20">
                <PaginationBar
                  page={mediaPickerPag.page}
                  pageSize={mediaPickerPag.pageSize}
                  totalItems={mediaPickerPag.totalItems}
                  onPageChange={mediaPickerPag.setPage}
                  onPageSizeChange={mediaPickerPag.setPageSize}
                  pageSizeOptions={mediaPickerPag.pageSizeOptions}
                  itemLabel="tài nguyên Media"
                  loading={mediaLoading}
                  compact
                />
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
