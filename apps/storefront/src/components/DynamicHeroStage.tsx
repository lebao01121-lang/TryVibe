'use client';

import { useGSAP } from '@gsap/react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type SyntheticEvent as ReactSyntheticEvent,
} from 'react';
import {
  HeroStageTrackEventType,
  HeroTargetScope,
  TryOnGarmentCategory,
  TryOnMode,
  type CampaignHero,
  type HeroHotspot,
  type HeroStageSlot,
  type HomeStageResponse,
  type ProductSpuDto,
  type PromotedBrandLineItem,
} from '@atelier/contracts';
import { useMotionState } from '@atelier/motion-kit';
import { HeroShoppableFilmstrip } from '@/components/hero/HeroShoppableFilmstrip';
import {
  buildGarmentRefFromPromotedItem,
  buildHeroLineTryOnParams,
  buildHeroUtmUrl,
  findActiveVideoCueItem,
  resolvePromotedBrandLineCounts,
  sortPromotedLineItems,
  trackHeroStageEvent,
} from '@/components/hero/hero-cue-utils';
import { MagneticButton } from '@/components/motion/MagneticButton';
import { SplitShimmerText } from '@/components/motion/SplitShimmerText';
import { apiFetch, getStoredSession } from '@/lib/api-client';
import { requireStorefrontAuthForService } from '@/lib/auth-gate';
import type { StorefrontHeroView } from '@/lib/bootstrap';
import { FORMAT_VND, getPrimaryVariantImage } from '@/lib/catalog-data';
import { ensureGsapRegistered, gsap } from '@/lib/gsap-setup';
import {
  openProductLineTryOn,
  openQuickBagDrawer,
  openVirtualTryOnModal,
} from '@/lib/storefront-actions';

export interface DynamicHeroStageProps {
  initialStage: HomeStageResponse | null;
  fallbackHero: StorefrontHeroView | CampaignHero;
  tagline?: string;
  catalogProducts?: ProductSpuDto[];
}

const DEFAULT_RETAIL_EYEBROW =
  'TRYVIBE FASHION STORE · SẴN KHO XS–XL · THỬ ĐỒ AI · HÀ NỘI';
const DEFAULT_RETAIL_LEAD =
  'Tuyển chọn thiết kế lụa tơ tằm và linen hữu cơ may sẵn chuẩn phom dáng Việt — ướm thử dáng thật bằng AI trước khi đặt mua.';
const DEFAULT_RETAIL_SERVICE_NOTE =
  'Sẵn size XS–XL · Đổi size miễn phí 7–14 ngày · Xóa ảnh AI sau 15 phút';
const BESPOKE_COPY_RE =
  /may\s*đo|đặt\s*may|xưởng\s*may|nhà\s*mốt|fashion\s*atelier/i;

type ExtendedMoodOverlay = {
  themePreset?: string | null;
  ambientTheme?: string | null;
  overlayOpacity?: number | null;
  tintOpacity?: number | null;
  vignetteOpacity?: number | null;
  scrimGradient?: string | null;
  tintColor?: string | null;
  accentColorHex?: string | null;
  accentColor?: string | null;
  textColorHex?: string | null;
  badgeBgHex?: string | null;
  badgeColor?: string | null;
};

type ExtendedHeroStageSlot = HeroStageSlot & {
  moodOverlayJsonb?: ExtendedMoodOverlay | null;
  hotspotsJsonb?: HeroHotspot[] | null;
  effectiveMediaMode?: 'VIDEO' | 'POSTER';
};

interface MoodThemeStyle {
  overlayBackground: string;
  overlayOpacity: number;
  accentHex: string;
  textHex: string;
  badgeBgHex: string;
  presetLabel: string | null;
}

const MOOD_PRESET_MAP: Record<
  string,
  {
    gradient: string;
    accentHex: string;
    textHex: string;
    badgeBgHex: string;
    label: string;
  }
> = {
  ATELIER_GOLD: {
    gradient:
      'radial-gradient(ellipse at 72% 40%, rgba(28, 20, 16, 0.04), rgba(28, 20, 16, 0.42) 48%, rgba(28, 20, 16, 0.9)), linear-gradient(90deg, rgba(28, 20, 16, 0.92), rgba(28, 20, 16, 0.72) 38%, rgba(28, 20, 16, 0.34) 64%, rgba(28, 20, 16, 0.1) 86%)',
    accentHex: '#EBCF8F',
    textHex: '#FBF7EF',
    badgeBgHex: 'rgba(176, 138, 74, 0.24)',
    label: 'Atelier Gold',
  },
  ATELIER_WARM: {
    gradient:
      'radial-gradient(ellipse at 72% 40%, rgba(28, 20, 16, 0.04), rgba(28, 20, 16, 0.4) 48%, rgba(28, 20, 16, 0.88)), linear-gradient(90deg, rgba(28, 20, 16, 0.9), rgba(28, 20, 16, 0.7) 36%, rgba(28, 20, 16, 0.34) 62%, rgba(28, 20, 16, 0.08) 84%)',
    accentHex: '#EBCF8F',
    textHex: '#FBF7EF',
    badgeBgHex: 'rgba(176, 138, 74, 0.24)',
    label: 'Atelier Warm',
  },
  FESTIVE_GOLD: {
    gradient:
      'radial-gradient(ellipse at 70% 35%, rgba(176, 138, 74, 0.14), rgba(28, 18, 12, 0.52) 52%, rgba(20, 13, 9, 0.92)), linear-gradient(90deg, rgba(24, 15, 10, 0.92), rgba(28, 18, 12, 0.72) 40%, rgba(28, 18, 12, 0.25) 75%)',
    accentHex: '#F3D692',
    textHex: '#FFFBF2',
    badgeBgHex: 'rgba(235, 207, 143, 0.22)',
    label: 'Festive Gold',
  },
  HALLOWEEN_MIDNIGHT: {
    gradient:
      'radial-gradient(ellipse at 74% 38%, rgba(180, 74, 24, 0.18), rgba(14, 10, 18, 0.62) 48%, rgba(10, 8, 14, 0.95)), linear-gradient(90deg, rgba(10, 8, 14, 0.94), rgba(22, 14, 26, 0.76) 42%, rgba(18, 12, 22, 0.32) 76%)',
    accentHex: '#F59E0B',
    textHex: '#FBF7EF',
    badgeBgHex: 'rgba(245, 158, 11, 0.22)',
    label: 'Halloween Midnight',
  },
  HALLOWEEN_NOIR: {
    gradient:
      'radial-gradient(ellipse at 74% 38%, rgba(180, 74, 24, 0.16), rgba(14, 10, 18, 0.62) 48%, rgba(10, 8, 14, 0.95)), linear-gradient(90deg, rgba(10, 8, 14, 0.94), rgba(22, 14, 26, 0.76) 42%, rgba(18, 12, 22, 0.32) 76%)',
    accentHex: '#F59E0B',
    textHex: '#FBF7EF',
    badgeBgHex: 'rgba(245, 158, 11, 0.22)',
    label: 'Halloween Noir',
  },
  CRIMSON_VELVET: {
    gradient:
      'radial-gradient(ellipse at 72% 40%, rgba(139, 38, 53, 0.22), rgba(40, 12, 18, 0.62) 48%, rgba(22, 8, 12, 0.94)), linear-gradient(90deg, rgba(28, 9, 14, 0.94), rgba(52, 16, 24, 0.76) 42%, rgba(28, 9, 14, 0.3) 76%)',
    accentHex: '#F3D692',
    textHex: '#FFF8F2',
    badgeBgHex: 'rgba(176, 46, 66, 0.35)',
    label: 'Crimson Velvet',
  },
  SUMMER_IVORY: {
    gradient:
      'radial-gradient(ellipse at 72% 40%, rgba(28, 20, 16, 0.04), rgba(36, 27, 20, 0.38) 50%, rgba(28, 20, 16, 0.84)), linear-gradient(90deg, rgba(28, 20, 16, 0.86), rgba(28, 20, 16, 0.6) 40%, rgba(28, 20, 16, 0.2) 74%)',
    accentHex: '#F3DFB1',
    textHex: '#FFFDF8',
    badgeBgHex: 'rgba(235, 207, 143, 0.24)',
    label: 'Summer Ivory',
  },
};

function normalizeMediaUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('/bff/') ||
    trimmed.startsWith('/api/')
  ) {
    return trimmed;
  }
  return null;
}

function clampOpacity(value: number | null | undefined, fallback = 1): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0.15, Math.min(1, value));
}

function resolveMoodTheme(slot: ExtendedHeroStageSlot | null): MoodThemeStyle {
  const rawOverlay: ExtendedMoodOverlay = {
    ...(slot?.moodOverlayJsonb ?? {}),
    ...(slot?.moodOverlay ?? {}),
  };

  const presetKey = String(
    rawOverlay.themePreset || rawOverlay.ambientTheme || '',
  )
    .trim()
    .toUpperCase();
  const preset = MOOD_PRESET_MAP[presetKey] ?? MOOD_PRESET_MAP.ATELIER_GOLD!;

  const customGradient = rawOverlay.scrimGradient?.trim();
  const tintColor = rawOverlay.tintColor?.trim();
  const overlayBackground = customGradient
    ? customGradient
    : tintColor
      ? `linear-gradient(90deg, ${tintColor}, rgba(28, 20, 16, 0.62) 45%, rgba(28, 20, 16, 0.18) 85%)`
      : preset.gradient;

  const rawOpacity =
    rawOverlay.overlayOpacity ??
    rawOverlay.tintOpacity ??
    rawOverlay.vignetteOpacity;
  const overlayOpacity = clampOpacity(rawOpacity, 1);

  return {
    overlayBackground,
    overlayOpacity,
    accentHex:
      rawOverlay.accentColorHex?.trim() ||
      rawOverlay.accentColor?.trim() ||
      preset.accentHex,
    textHex: rawOverlay.textColorHex?.trim() || preset.textHex,
    badgeBgHex:
      rawOverlay.badgeBgHex?.trim() ||
      rawOverlay.badgeColor?.trim() ||
      preset.badgeBgHex,
    presetLabel: MOOD_PRESET_MAP[presetKey]?.label ?? null,
  };
}

function buildFallbackSlotFromHero(
  hero: StorefrontHeroView | CampaignHero,
): ExtendedHeroStageSlot {
  const nowIso = new Date().toISOString();
  const safeEyebrow = (
    BESPOKE_COPY_RE.test(hero.eyebrow) ? DEFAULT_RETAIL_EYEBROW : hero.eyebrow
  ).normalize('NFC');
  const safeLead = BESPOKE_COPY_RE.test(hero.lead)
    ? DEFAULT_RETAIL_LEAD
    : hero.lead;
  const primaryCtaLabel =
    !hero.primaryCtaLabel ||
    BESPOKE_COPY_RE.test(hero.primaryCtaLabel) ||
    hero.primaryCtaLabel === 'Khám phá bộ sưu tập'
      ? 'Mua sắm ngay'
      : hero.primaryCtaLabel;

  return {
    id: 'default-bootstrap-fallback',
    slotKind: 'DEFAULT_FALLBACK',
    campaignId: null,
    campaignName: null,
    campaignSlug: null,
    targetScope: HeroTargetScope.CUSTOM_URL,
    targetBrandId: null,
    targetBrandSlug: null,
    targetBrandName: null,
    targetProductLineId: null,
    targetProductLineSlug: null,
    targetProductLineName: null,
    targetCollectionSlug: null,
    enableHeroFilmstrip: false,
    enableTryonLineCta: false,
    featuredLineItems: [],
    metrics: null,
    displayMode: 'EXCLUSIVE_TAKEOVER',
    priority: 0,
    eyebrowText: safeEyebrow,
    headlineVi: hero.title.normalize('NFC'),
    subheadlineVi: safeLead,
    primaryCtaLabel,
    primaryCtaUrl: '/bo-suu-tap',
    secondaryCtaLabel: 'Lookbook Tour',
    secondaryCtaUrl: '/cam-hung',
    videoDesktopAssetId: null,
    videoDesktopUrl: normalizeMediaUrl(hero.videoMp4Url || hero.videoWebmUrl),
    videoMobileAssetId: null,
    videoMobileUrl: null,
    posterImageAssetId: null,
    posterImageUrl: normalizeMediaUrl(hero.posterUrl),
    moodOverlay: { ambientTheme: 'ATELIER_WARM' },
    hotspots: [],
    showCountdown: false,
    onVideoMissingPolicy: 'FALLBACK_TO_POSTER',
    teaserStartsAt: null,
    startsAt: null,
    endsAt: null,
    status: 'ACTIVE',
    updatedBy: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

function extractSlotHotspots(slot: ExtendedHeroStageSlot | null): HeroHotspot[] {
  if (!slot) return [];
  const list =
    Array.isArray(slot.hotspots) && slot.hotspots.length > 0
      ? slot.hotspots
      : Array.isArray(slot.hotspotsJsonb)
        ? slot.hotspotsJsonb
        : [];
  return list.filter(
    (item): item is HeroHotspot =>
      Boolean(
        item &&
          typeof item.productId === 'string' &&
          Number.isFinite(Number(item.pinXPct)) &&
          Number.isFinite(Number(item.pinYPct)),
      ),
  );
}

interface CountdownParts {
  days: number;
  hours: string;
  minutes: string;
  seconds: string;
  expired: boolean;
}

function computeCountdownParts(endsAt: string, nowMs: number): CountdownParts {
  const targetMs = Date.parse(endsAt);
  if (!Number.isFinite(targetMs)) {
    return {
      days: 0,
      hours: '00',
      minutes: '00',
      seconds: '00',
      expired: false,
    };
  }
  const diffMs = Math.max(0, targetMs - nowMs);
  if (diffMs <= 0) {
    return {
      days: 0,
      hours: '00',
      minutes: '00',
      seconds: '00',
      expired: true,
    };
  }
  const totalSeconds = Math.floor(diffMs / 1000);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return {
    days,
    hours: String(hours).padStart(2, '0'),
    minutes: String(minutes).padStart(2, '0'),
    seconds: String(seconds).padStart(2, '0'),
    expired: false,
  };
}

function detectSaveDataMode(): boolean {
  if (typeof navigator === 'undefined') return false;
  const conn = (
    navigator as Navigator & {
      connection?: { saveData?: boolean; effectiveType?: string };
    }
  ).connection;
  if (!conn) return false;
  return Boolean(
    conn.saveData ||
      conn.effectiveType === '2g' ||
      conn.effectiveType === 'slow-2g',
  );
}

export function DynamicHeroStage({
  initialStage,
  fallbackHero,
  catalogProducts = [],
}: DynamicHeroStageProps) {
  const sectionRef = useRef<HTMLElement | null>(null);
  const searchParams = useSearchParams();
  const { cameraActive, reducedMotion } = useMotionState();

  const previewCampaignId = searchParams.get('preview_campaign_id') ?? '';
  const previewSlotId = searchParams.get('preview_slot_id') ?? '';
  const previewAt = searchParams.get('at') ?? '';
  const previewToken = searchParams.get('token') ?? '';
  const hasPreviewQuery = Boolean(
    previewCampaignId || previewSlotId || previewAt || previewToken,
  );

  const bootstrapFallbackSlot = useMemo(
    () => buildFallbackSlotFromHero(fallbackHero),
    [fallbackHero],
  );

  const [stage, setStage] = useState<HomeStageResponse | null>(initialStage);
  const [expiredToFallback, setExpiredToFallback] = useState(false);
  const [isCrossfading, setIsCrossfading] = useState(false);
  const [activeSlideIndex, setActiveSlideIndex] = useState(0);
  const [activeHotspotKey, setActiveHotspotKey] = useState<string | null>(null);
  const [filmstripOpen, setFilmstripOpen] = useState(false);
  const [activeCueProductId, setActiveCueProductId] = useState<string | null>(
    null,
  );
  const [dismissedCueProductId, setDismissedCueProductId] = useState<
    string | null
  >(null);

  // Media hydration & 0%-black-box guards
  const [videoHydrated, setVideoHydrated] = useState(false);
  const [videoLoaded, setVideoLoaded] = useState(false);
  const [videoFailed, setVideoFailed] = useState(false);
  const [isMobileViewport, setIsMobileViewport] = useState(false);
  const [saveDataEnabled, setSaveDataEnabled] = useState(false);
  const [prefersReducedMedia, setPrefersReducedMedia] = useState(false);

  const expireRefreshTriggeredRef = useRef(false);
  const trackedImpressionsRef = useRef<Set<string>>(new Set());
  const lastCueCheckMsRef = useRef<number>(0);
  const filmstripDockRef = useRef<HTMLDivElement | null>(null);

  const fetchLiveHomeStage = useCallback(
    async (withPreviewParams: boolean) => {
      const qs = new URLSearchParams();
      if (withPreviewParams) {
        if (previewCampaignId) qs.set('preview_campaign_id', previewCampaignId);
        if (previewSlotId) qs.set('preview_slot_id', previewSlotId);
        if (previewAt) qs.set('at', previewAt);
        if (previewToken) qs.set('token', previewToken);
      }
      const queryStr = qs.toString();
      const res = await apiFetch<HomeStageResponse>(
        `/bff/v1/storefront/home-stage${queryStr ? `?${queryStr}` : ''}`,
        { skipAuthRefresh: true, timeoutMs: 5000 },
      );
      if (res.ok && res.data && res.data.activeSlot) {
        setStage(res.data);
        setExpiredToFallback(false);
        setActiveSlideIndex(0);
        setActiveHotspotKey(null);
      }
    },
    [previewAt, previewCampaignId, previewSlotId, previewToken],
  );

  // Hydrate client-side if preview query changed or initialStage was unavailable
  useEffect(() => {
    if (hasPreviewQuery || !initialStage) {
      void fetchLiveHomeStage(hasPreviewQuery);
    }
  }, [fetchLiveHomeStage, hasPreviewQuery, initialStage]);

  // Detect mobile viewport, saveData, prefers-reduced-motion
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    setSaveDataEnabled(detectSaveDataMode());

    const mobileMq = window.matchMedia('(max-width: 768px)');
    const motionMq = window.matchMedia('(prefers-reduced-motion: reduce)');
    setIsMobileViewport(mobileMq.matches);
    setPrefersReducedMedia(motionMq.matches);

    const onMobileChange = (e: MediaQueryListEvent) =>
      setIsMobileViewport(e.matches);
    const onMotionChange = (e: MediaQueryListEvent) =>
      setPrefersReducedMedia(e.matches);

    mobileMq.addEventListener?.('change', onMobileChange);
    motionMq.addEventListener?.('change', onMotionChange);
    return () => {
      mobileMq.removeEventListener?.('change', onMobileChange);
      motionMq.removeEventListener?.('change', onMotionChange);
    };
  }, []);

  const isPreviewMode = Boolean(stage?.isPreview || hasPreviewQuery);

  const resolvedFallbackSlot: ExtendedHeroStageSlot =
    (stage?.fallbackSlot as ExtendedHeroStageSlot | undefined) ??
    bootstrapFallbackSlot;

  const carouselSlides: ExtendedHeroStageSlot[] = useMemo(() => {
    if (expiredToFallback) return [resolvedFallbackSlot];
    const slides = (stage?.carouselSlots ?? []) as ExtendedHeroStageSlot[];
    if (
      stage?.activeSlot?.displayMode === 'CAROUSEL_SLIDE' &&
      slides.length > 1
    ) {
      return slides;
    }
    if (stage?.activeSlot) {
      return [stage.activeSlot as ExtendedHeroStageSlot];
    }
    return [resolvedFallbackSlot];
  }, [expiredToFallback, resolvedFallbackSlot, stage]);

  const displayedSlot: ExtendedHeroStageSlot = expiredToFallback
    ? resolvedFallbackSlot
    : (carouselSlides[activeSlideIndex] ??
      (stage?.activeSlot as ExtendedHeroStageSlot | undefined) ??
      resolvedFallbackSlot);

  // Reset video state when displayed slot changes
  const activeVideoUrl = useMemo(() => {
    const desktop = normalizeMediaUrl(displayedSlot.videoDesktopUrl);
    const mobile = normalizeMediaUrl(displayedSlot.videoMobileUrl);
    return isMobileViewport ? (mobile ?? desktop) : (desktop ?? mobile);
  }, [
    displayedSlot.videoDesktopUrl,
    displayedSlot.videoMobileUrl,
    isMobileViewport,
  ]);

  useEffect(() => {
    setVideoLoaded(false);
    setVideoFailed(false);
    setActiveCueProductId(null);
    setDismissedCueProductId(null);
    lastCueCheckMsRef.current = 0;
  }, [displayedSlot.id, activeVideoUrl]);

  useEffect(() => {
    setFilmstripOpen(false);
  }, [displayedSlot.id, expiredToFallback]);

  const activePromotedBrandLine = useMemo(() => {
    if (expiredToFallback || !stage?.promotedBrandLine) return null;
    if (displayedSlot.id === stage.activeSlot?.id) {
      return stage.promotedBrandLine;
    }
    if (
      displayedSlot.targetProductLineId &&
      displayedSlot.targetProductLineId ===
        stage.promotedBrandLine.productLineId
    ) {
      return stage.promotedBrandLine;
    }
    return null;
  }, [
    displayedSlot.id,
    displayedSlot.targetProductLineId,
    expiredToFallback,
    stage,
  ]);

  const sortedPromotedItems = useMemo(
    () => sortPromotedLineItems(activePromotedBrandLine?.items),
    [activePromotedBrandLine?.items],
  );

  const promotedCounts = useMemo(
    () =>
      activePromotedBrandLine
        ? resolvePromotedBrandLineCounts(activePromotedBrandLine)
        : null,
    [activePromotedBrandLine],
  );

  const isFilmstripAllowed = Boolean(
    activePromotedBrandLine &&
      (displayedSlot.enableHeroFilmstrip ?? true) &&
      sortedPromotedItems.length > 0,
  );

  const isTryonLineCtaAllowed = Boolean(
    activePromotedBrandLine &&
      (displayedSlot.enableTryonLineCta ?? true) &&
      promotedCounts &&
      promotedCounts.tryonDesigns > 0,
  );

  const promotedLineUtmUrl = useMemo(() => {
    if (!activePromotedBrandLine) return null;
    return buildHeroUtmUrl(activePromotedBrandLine.canonicalUrl, {
      slotId: displayedSlot.id,
      lineSlug: activePromotedBrandLine.productLineSlug,
    });
  }, [activePromotedBrandLine, displayedSlot.id]);

  // Send IMPRESSION exactly once per activeSlot.id on mount
  useEffect(() => {
    const slotId = displayedSlot.id;
    if (
      !slotId ||
      slotId === 'default-bootstrap-fallback' ||
      isPreviewMode ||
      trackedImpressionsRef.current.has(slotId)
    ) {
      return;
    }
    trackedImpressionsRef.current.add(slotId);
    void trackHeroStageEvent({
      slotId,
      eventType: HeroStageTrackEventType.IMPRESSION,
      productLineId:
        activePromotedBrandLine?.productLineId ??
        displayedSlot.targetProductLineId ??
        null,
      lineSlug:
        activePromotedBrandLine?.productLineSlug ??
        displayedSlot.targetProductLineSlug ??
        null,
    });
  }, [
    activePromotedBrandLine?.productLineId,
    activePromotedBrandLine?.productLineSlug,
    displayedSlot.id,
    displayedSlot.targetProductLineId,
    displayedSlot.targetProductLineSlug,
    isPreviewMode,
  ]);

  const handleVideoTimeUpdate = useCallback(
    (event: ReactSyntheticEvent<HTMLVideoElement>) => {
      if (sortedPromotedItems.length === 0) return;
      const nowMs = Date.now();
      if (nowMs - lastCueCheckMsRef.current < 250) {
        return;
      }
      lastCueCheckMsRef.current = nowMs;
      const currentTimeSec = event.currentTarget.currentTime;
      const matched = findActiveVideoCueItem(
        sortedPromotedItems,
        currentTimeSec,
      );
      const nextId = matched?.productId ?? null;
      setActiveCueProductId((prev) => (prev === nextId ? prev : nextId));
    },
    [sortedPromotedItems],
  );

  const activeCueItem = useMemo(() => {
    if (!activeCueProductId || activeCueProductId === dismissedCueProductId) {
      return null;
    }
    return (
      sortedPromotedItems.find(
        (item) => item.productId === activeCueProductId,
      ) ?? null
    );
  }, [activeCueProductId, dismissedCueProductId, sortedPromotedItems]);

  // Defer ambient video mount until browser idle post-LCP
  useEffect(() => {
    if (!activeVideoUrl || typeof window === 'undefined') return undefined;
    const win = window as Window & {
      requestIdleCallback?: (
        callback: () => void,
        options?: { timeout: number },
      ) => number;
      cancelIdleCallback?: (id: number) => void;
    };

    if (typeof win.requestIdleCallback === 'function') {
      const idleId = win.requestIdleCallback(() => setVideoHydrated(true), {
        timeout: 350,
      });
      return () => {
        win.cancelIdleCallback?.(idleId);
      };
    }

    const timerId = window.setTimeout(() => setVideoHydrated(true), 160);
    return () => {
      window.clearTimeout(timerId);
    };
  }, [activeVideoUrl]);

  // Real-time countdown & 0s auto-expire crossfade to fallbackSlot
  const [countdown, setCountdown] = useState<CountdownParts | null>(() => {
    if (!displayedSlot.showCountdown || !displayedSlot.endsAt) return null;
    const baseMs =
      isPreviewMode && previewAt && Number.isFinite(Date.parse(previewAt))
        ? Date.parse(previewAt)
        : Date.now();
    return computeCountdownParts(displayedSlot.endsAt, baseMs);
  });

  useEffect(() => {
    expireRefreshTriggeredRef.current = false;

    if (
      !displayedSlot.endsAt ||
      expiredToFallback ||
      displayedSlot.slotKind === 'DEFAULT_FALLBACK'
    ) {
      setCountdown(null);
      return undefined;
    }

    const endsAtIso = displayedSlot.endsAt;

    if (isPreviewMode) {
      const previewAnchorMs =
        previewAt && Number.isFinite(Date.parse(previewAt))
          ? Date.parse(previewAt)
          : stage?.resolvedAt && Number.isFinite(Date.parse(stage.resolvedAt))
            ? Date.parse(stage.resolvedAt)
            : Date.now();
      setCountdown(
        displayedSlot.showCountdown
          ? computeCountdownParts(endsAtIso, previewAnchorMs)
          : null,
      );
      return undefined;
    }

    const tick = () => {
      const parts = computeCountdownParts(endsAtIso, Date.now());
      if (displayedSlot.showCountdown) {
        setCountdown(parts);
      } else {
        setCountdown(null);
      }

      if (parts.expired && !expireRefreshTriggeredRef.current) {
        expireRefreshTriggeredRef.current = true;
        setIsCrossfading(true);
        setActiveHotspotKey(null);
        window.setTimeout(() => {
          setExpiredToFallback(true);
          setCountdown(null);
          setIsCrossfading(false);
          void fetchLiveHomeStage(false);
        }, 320);
      }
    };

    tick();
    const intervalId = window.setInterval(tick, 1000);
    return () => {
      window.clearInterval(intervalId);
    };
  }, [
    displayedSlot.endsAt,
    displayedSlot.id,
    displayedSlot.showCountdown,
    displayedSlot.slotKind,
    expiredToFallback,
    fetchLiveHomeStage,
    isPreviewMode,
    previewAt,
    stage?.resolvedAt,
  ]);

  // GSAP scroll parallax preserving HeroEditorial feel
  useGSAP(
    () => {
      ensureGsapRegistered();
      if (reducedMotion || cameraActive) return;

      const tl = gsap.timeline({
        scrollTrigger: {
          trigger: sectionRef.current,
          start: 'top top',
          end: 'bottom top',
          scrub: true,
        },
      });

      tl.to('.hero__film', { scale: 1.18, yPercent: 8, ease: 'none' }, 0)
        .to(
          '.hero__lead, .hero__actions',
          { yPercent: -24, opacity: 0, ease: 'none' },
          0,
        )
        .to(
          '.hero__title .ch',
          {
            yPercent: (index: number) => -36 - index * 10,
            opacity: 0,
            stagger: 0.02,
            ease: 'none',
          },
          0,
        );
    },
    {
      scope: sectionRef,
      dependencies: [reducedMotion, cameraActive, displayedSlot.id],
      revertOnUpdate: true,
    },
  );

  // Hydrate hotspot metadata with catalogProducts when available
  const productById = useMemo(() => {
    const map = new Map<string, ProductSpuDto>();
    for (const p of catalogProducts) {
      map.set(p.id, p);
      if (p.slug) map.set(p.slug, p);
    }
    return map;
  }, [catalogProducts]);

  const hotspots = useMemo(
    () => (expiredToFallback ? [] : extractSlotHotspots(displayedSlot)),
    [displayedSlot, expiredToFallback],
  );

  const moodStyle = useMemo(
    () => resolveMoodTheme(displayedSlot),
    [displayedSlot],
  );

  const posterSrc =
    normalizeMediaUrl(displayedSlot.posterImageUrl) ??
    normalizeMediaUrl(resolvedFallbackSlot.posterImageUrl) ??
    normalizeMediaUrl(fallbackHero.posterUrl);

  const isPosterForcedByBackend =
    displayedSlot.effectiveMediaMode === 'POSTER' ||
    stage?.effectiveMediaMode === 'POSTER';

  const shouldRenderVideo =
    Boolean(activeVideoUrl) &&
    videoHydrated &&
    !videoFailed &&
    !isPosterForcedByBackend &&
    !saveDataEnabled &&
    !prefersReducedMedia &&
    !reducedMotion &&
    !cameraActive;

  const safeEyebrow = (
    displayedSlot.eyebrowText?.trim() ||
    (BESPOKE_COPY_RE.test(fallbackHero.eyebrow)
      ? DEFAULT_RETAIL_EYEBROW
      : fallbackHero.eyebrow)
  ).normalize('NFC');

  const safeTitle = (
    displayedSlot.headlineVi?.trim() || fallbackHero.title
  ).normalize('NFC');

  const safeLead =
    displayedSlot.subheadlineVi?.trim() ||
    (BESPOKE_COPY_RE.test(fallbackHero.lead)
      ? DEFAULT_RETAIL_LEAD
      : fallbackHero.lead);

  const safeServiceNote = BESPOKE_COPY_RE.test(fallbackHero.serviceNote)
    ? DEFAULT_RETAIL_SERVICE_NOTE
    : fallbackHero.serviceNote;

  const primaryCtaLabel =
    displayedSlot.primaryCtaLabel?.trim() ||
    (activePromotedBrandLine
      ? `Khám phá ${activePromotedBrandLine.productLineNameVi}`
      : !fallbackHero.primaryCtaLabel ||
          BESPOKE_COPY_RE.test(fallbackHero.primaryCtaLabel)
        ? 'Mua sắm ngay'
        : fallbackHero.primaryCtaLabel);
  const primaryCtaUrl =
    promotedLineUtmUrl ||
    displayedSlot.primaryCtaUrl?.trim() ||
    (displayedSlot.campaignSlug
      ? `/khuyen-mai/${encodeURIComponent(displayedSlot.campaignSlug)}`
      : '/bo-suu-tap');

  const rawSecondaryCtaLabel =
    displayedSlot.secondaryCtaLabel?.trim() || 'Lookbook Tour';
  const rawSecondaryCtaUrl =
    displayedSlot.secondaryCtaUrl?.trim() || '/cam-hung';
  const secondaryDuplicatesTryOn =
    rawSecondaryCtaUrl.replace(/\/+$/, '') === '/thu-do-ai' ||
    /thử\s*đồ\s*ai|try-?on/i.test(rawSecondaryCtaLabel);
  const secondaryCtaLabel = secondaryDuplicatesTryOn
    ? 'Lookbook Tour'
    : rawSecondaryCtaLabel;
  const secondaryCtaUrl = secondaryDuplicatesTryOn
    ? '/cam-hung'
    : rawSecondaryCtaUrl;

  const handleTrackLineCtaClick = useCallback(() => {
    if (!activePromotedBrandLine) return;
    void trackHeroStageEvent({
      slotId: displayedSlot.id,
      eventType: HeroStageTrackEventType.LINE_CTA_CLICK,
      productLineId: activePromotedBrandLine.productLineId,
      lineSlug: activePromotedBrandLine.productLineSlug,
    });
  }, [activePromotedBrandLine, displayedSlot.id]);

  const handleOpenFilmstrip = useCallback(
    (scrollIntoView = false) => {
      if (!activePromotedBrandLine || !isFilmstripAllowed) return;
      setFilmstripOpen((wasOpen) => {
        if (!wasOpen) {
          void trackHeroStageEvent({
            slotId: displayedSlot.id,
            eventType: HeroStageTrackEventType.FILMSTRIP_OPEN,
            productLineId: activePromotedBrandLine.productLineId,
            lineSlug: activePromotedBrandLine.productLineSlug,
          });
        }
        return true;
      });
      if (scrollIntoView && typeof window !== 'undefined') {
        window.requestAnimationFrame(() => {
          filmstripDockRef.current?.scrollIntoView({
            behavior: reducedMotion ? 'auto' : 'smooth',
            block: 'nearest',
          });
        });
      }
    },
    [
      activePromotedBrandLine,
      displayedSlot.id,
      isFilmstripAllowed,
      reducedMotion,
    ],
  );

  const handleToggleFilmstrip = useCallback(() => {
    if (!activePromotedBrandLine || !isFilmstripAllowed) return;
    setFilmstripOpen((wasOpen) => {
      const nextOpen = !wasOpen;
      if (nextOpen) {
        void trackHeroStageEvent({
          slotId: displayedSlot.id,
          eventType: HeroStageTrackEventType.FILMSTRIP_OPEN,
          productLineId: activePromotedBrandLine.productLineId,
          lineSlug: activePromotedBrandLine.productLineSlug,
        });
      }
      return nextOpen;
    });
  }, [activePromotedBrandLine, displayedSlot.id, isFilmstripAllowed]);

  const handleLaunchLineTryOn = useCallback(
    (selectedItem?: PromotedBrandLineItem | null) => {
      if (!activePromotedBrandLine) return;
      const params = buildHeroLineTryOnParams(
        activePromotedBrandLine,
        selectedItem ?? null,
      );
      void trackHeroStageEvent({
        slotId: displayedSlot.id,
        eventType: HeroStageTrackEventType.TRYON_LAUNCH,
        productLineId: activePromotedBrandLine.productLineId,
        lineSlug: activePromotedBrandLine.productLineSlug,
        productId:
          selectedItem?.productId ?? params.initialGarment?.productId ?? null,
      });

      if (displayedSlot.enableTryonLineCta ?? true) {
        openProductLineTryOn(params);
        return;
      }

      const garmentRef =
        buildGarmentRefFromPromotedItem(selectedItem) ?? params.initialGarment;
      if (!garmentRef) return;
      if (garmentRef.garmentCategory === TryOnGarmentCategory.OVERALL) {
        openVirtualTryOnModal({ mode: TryOnMode.SINGLE, onePiece: garmentRef });
      } else if (garmentRef.garmentCategory === TryOnGarmentCategory.LOWER) {
        openVirtualTryOnModal({ mode: TryOnMode.SINGLE, lower: garmentRef });
      } else {
        openVirtualTryOnModal({ mode: TryOnMode.SINGLE, upper: garmentRef });
      }
    },
    [
      activePromotedBrandLine,
      displayedSlot.enableTryonLineCta,
      displayedSlot.id,
    ],
  );

  const handleHotspotTryOn = (hotspot: HeroHotspot, matched?: ProductSpuDto) => {
    const variant = matched?.variants[0];
    const sku = variant?.skus.find((s) => s.inStock) ?? variant?.skus[0];
    const ref = {
      productId: matched?.id ?? hotspot.productId,
      variantId: variant?.id,
      skuId: hotspot.skuId ?? sku?.id,
      slug: matched?.slug ?? hotspot.productSlug,
      productName: matched?.name ?? hotspot.labelVi ?? hotspot.productName,
      imageUrl:
        hotspot.imageUrl ??
        (matched ? getPrimaryVariantImage(matched, 0).lookbookUrl : null),
    };

    if (matched?.tryonGarmentCategory === TryOnGarmentCategory.OVERALL) {
      openVirtualTryOnModal({ mode: TryOnMode.SINGLE, onePiece: ref });
    } else if (matched?.tryonGarmentCategory === TryOnGarmentCategory.LOWER) {
      openVirtualTryOnModal({ mode: TryOnMode.SINGLE, lower: ref });
    } else {
      openVirtualTryOnModal({ mode: TryOnMode.SINGLE, upper: ref });
    }
  };

  const previewAtDisplay = useMemo(() => {
    const raw = previewAt || stage?.previewAt || stage?.resolvedAt;
    if (!raw) return null;
    const d = new Date(raw);
    return Number.isNaN(d.getTime()) ? raw : d.toLocaleString('vi-VN');
  }, [previewAt, stage?.previewAt, stage?.resolvedAt]);

  return (
    <section
      ref={sectionRef}
      className="hero"
      id="top"
      data-nav-theme="dark"
      data-testid="dynamic-hero-stage"
      data-slot-kind={displayedSlot.slotKind}
      data-slot-id={displayedSlot.id}
    >
      {/* Time-Travel Preview Banner */}
      {isPreviewMode ? (
        <div
          data-testid="hero-time-travel-preview-banner"
          className="fixed top-[72px] right-4 left-4 z-40 mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#EBCF8F]/60 bg-[#1C1410]/92 px-4 py-2.5 text-xs text-[#FBF7EF] shadow-xl backdrop-blur-md"
        >
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="inline-flex items-center gap-1.5 rounded-full bg-[#B08A4A] px-2.5 py-0.5 text-[10px] font-semibold uppercase tracking-[0.14em] text-[#1C1410]">
              ✦ Time-Travel Preview
            </span>
            <span>
              Đang xem thử sân khấu tương lai
              {previewAtDisplay ? (
                <>
                  {' '}
                  tại mốc{' '}
                  <strong className="font-mono text-[#EBCF8F] tabular-nums">
                    {previewAtDisplay}
                  </strong>
                </>
              ) : null}
              {displayedSlot.campaignName ? (
                <> · Chiến dịch: <strong>{displayedSlot.campaignName}</strong></>
              ) : null}
            </span>
          </div>
          <Link
            href="/"
            className="rounded-full border border-[#EBCF8F]/50 px-3 py-1 text-[10px] font-medium uppercase tracking-[0.14em] text-[#EBCF8F] transition-colors hover:bg-[#EBCF8F] hover:text-[#1C1410]"
          >
            Thoát chế độ xem thử
          </Link>
        </div>
      ) : null}

      {/* Media Window (0% Black Box Architecture) */}
      <div
        className={`hero__window transition-opacity duration-500 ${
          isCrossfading ? 'opacity-20' : 'opacity-100'
        }`}
      >
        {/* Base Poster Layer — real published poster or architectural Quiet Luxury backdrop */}
        <div className="hero__film">
          {posterSrc ? (
            <img
              src={posterSrc}
              alt={`${safeTitle} — ${safeEyebrow}`}
              width={1920}
              height={1080}
              fetchPriority="high"
              decoding="async"
              className="hero__kenburns h-full w-full object-cover object-[68%_32%]"
            />
          ) : (
            <div
              data-testid="hero-architectural-stage"
              aria-hidden="true"
              className="relative h-full w-full overflow-hidden bg-[radial-gradient(ellipse_at_74%_36%,rgba(235,207,143,0.34),rgba(176,138,74,0.14)_34%,rgba(43,32,25,0.94)_70%,#1C1410_100%)]"
            >
              <div className="pointer-events-none absolute inset-6 rounded-[32px] border border-[#EBCF8F]/16 sm:inset-10" />
              <div className="pointer-events-none absolute top-1/2 right-[12%] hidden h-[420px] w-[320px] -translate-y-1/2 flex-col items-center justify-center rounded-t-full border border-[#EBCF8F]/25 bg-gradient-to-b from-[#FBF7EF]/10 via-[#B08A4A]/6 to-transparent backdrop-blur-[2px] lg:flex">
                <span className="font-editorial text-6xl font-light tracking-[0.2em] text-[#EBCF8F]/55">
                  T&amp;V
                </span>
                <span className="mt-3 text-[10px] uppercase tracking-[0.34em] text-[#FBF7EF]/50">
                  TRYVIBE · FASHION STORE
                </span>
              </div>
            </div>
          )}
        </div>

        {/* Progressive Ambient Video Layer — fades in ONLY once frames are decoded */}
        {shouldRenderVideo && activeVideoUrl ? (
          <video
            key={`${displayedSlot.id}:${activeVideoUrl}`}
            className={`hero__film transition-opacity duration-700 ${
              videoLoaded ? 'opacity-100' : 'opacity-0'
            }`}
            id="heroFilm"
            data-testid="hero-stage-video"
            autoPlay
            muted
            playsInline
            loop
            preload="metadata"
            poster={posterSrc ?? undefined}
            onLoadedData={() => setVideoLoaded(true)}
            onTimeUpdate={handleVideoTimeUpdate}
            onError={() => {
              setVideoLoaded(false);
              setVideoFailed(true);
            }}
          >
            {activeVideoUrl.toLowerCase().endsWith('.webm') ? (
              <source src={activeVideoUrl} type="video/webm" />
            ) : (
              <source src={activeVideoUrl} type="video/mp4" />
            )}
          </video>
        ) : null}

        {/* Mood Overlay Scrim */}
        <div
          className="hero__veil transition-all duration-700"
          style={{
            background: moodStyle.overlayBackground,
            opacity: moodStyle.overlayOpacity,
          }}
        />
      </div>

      {/* Interactive Product Hotspots directly on Hero Stage */}
      {hotspots.length > 0 ? (
        <div
          className="pointer-events-none absolute inset-0 z-10"
          data-testid="hero-hotspots-layer"
        >
          {hotspots.map((hotspot, index) => {
            const key = hotspot.id || `${hotspot.productId}-${index}`;
            const isOpen = activeHotspotKey === key;
            const matched =
              productById.get(hotspot.productId) ??
              (hotspot.productSlug
                ? productById.get(hotspot.productSlug)
                : undefined);
            const title =
              hotspot.labelVi ||
              hotspot.productName ||
              matched?.name ||
              'Thiết kế TryVibe';
            const priceVnd = hotspot.priceVnd ?? matched?.minPriceVnd ?? 0;
            const slug = hotspot.productSlug || matched?.slug || '';
            const thumbUrl =
              hotspot.imageUrl ||
              (matched ? getPrimaryVariantImage(matched, 0).lookbookUrl : null);

            const alignRight = hotspot.pinXPct > 62;
            const alignAbove = hotspot.pinYPct > 58;

            return (
              <div
                key={key}
                className="pointer-events-auto absolute -translate-x-1/2 -translate-y-1/2"
                style={{
                  left: `${Math.min(92, Math.max(8, hotspot.pinXPct))}%`,
                  top: `${Math.min(82, Math.max(18, hotspot.pinYPct))}%`,
                }}
              >
                <button
                  type="button"
                  data-testid={`hero-hotspot-pin-${index}`}
                  aria-expanded={isOpen}
                  aria-label={`Xem nhanh sản phẩm: ${title}`}
                  onClick={() =>
                    setActiveHotspotKey((prev) => (prev === key ? null : key))
                  }
                  className="group relative flex h-9 w-9 cursor-pointer items-center justify-center rounded-full border border-[#EBCF8F] bg-[#1C1410]/80 text-[#EBCF8F] shadow-lg backdrop-blur-md transition-transform hover:scale-110"
                >
                  <span className="absolute inset-0 animate-ping rounded-full bg-[#EBCF8F]/30" />
                  <span className="relative h-2.5 w-2.5 rounded-full bg-[#EBCF8F]" />
                </button>

                {isOpen ? (
                  <div
                    data-testid={`hero-hotspot-card-${index}`}
                    className={`absolute z-30 w-64 rounded-2xl border border-[#EBCF8F]/45 bg-[#1C1410]/94 p-3.5 text-[#FBF7EF] shadow-2xl backdrop-blur-md ${
                      alignRight ? 'right-0' : 'left-0'
                    } ${alignAbove ? 'bottom-12' : 'top-12'}`}
                  >
                    <div className="flex items-start gap-3">
                      {thumbUrl ? (
                        <img
                          src={thumbUrl}
                          alt={title}
                          className="h-16 w-12 shrink-0 rounded-xl object-cover"
                        />
                      ) : null}
                      <div className="min-w-0 flex-1">
                        <p className="line-clamp-2 font-editorial text-lg leading-snug text-[#FBF7EF]">
                          {title}
                        </p>
                        {priceVnd > 0 ? (
                          <p className="mt-0.5 font-mono text-xs text-[#EBCF8F] tabular-nums">
                            {FORMAT_VND(priceVnd)}
                          </p>
                        ) : null}
                      </div>
                      <button
                        type="button"
                        onClick={() => setActiveHotspotKey(null)}
                        aria-label="Đóng thẻ sản phẩm"
                        className="text-xs text-[#FBF7EF]/60 hover:text-[#EBCF8F]"
                      >
                        ✕
                      </button>
                    </div>

                    <div className="mt-3 flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        onClick={() => handleHotspotTryOn(hotspot, matched)}
                        className="flex-1 cursor-pointer rounded-full bg-[#B08A4A] px-3 py-1.5 text-[10px] font-semibold uppercase tracking-[0.12em] text-[#1C1410] transition-colors hover:bg-[#EBCF8F]"
                      >
                        ✦ Ướm thử AI
                      </button>
                      {matched ? (
                        <button
                          type="button"
                          onClick={() => openQuickBagDrawer(matched)}
                          className="cursor-pointer rounded-full border border-[#EBCF8F]/50 px-3 py-1.5 text-[10px] uppercase tracking-[0.12em] text-[#EBCF8F] hover:bg-[#EBCF8F]/15"
                        >
                          + Giỏ
                        </button>
                      ) : null}
                      {slug ? (
                        <Link
                          href={`/san-pham/${encodeURIComponent(slug)}`}
                          className="w-full rounded-full border border-white/20 px-3 py-1.5 text-center text-[10px] uppercase tracking-[0.14em] text-[#FBF7EF]/90 hover:border-[#EBCF8F] hover:text-[#EBCF8F]"
                        >
                          Xem chi tiết →
                        </Link>
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}

      {/* Editorial Copy & CTAs */}
      <div
        className={`hero__copy transition-opacity duration-500 ${
          isCrossfading ? 'opacity-20' : 'opacity-100'
        }`}
        style={{ color: moodStyle.textHex }}
      >
        <div className="flex flex-wrap items-center gap-3">
          <p className="eyebrow" style={{ color: moodStyle.accentHex }}>
            {safeEyebrow}
          </p>

          {/* Real-Time Campaign Countdown */}
          {countdown && !countdown.expired && !expiredToFallback ? (
            <div
              data-testid="hero-stage-countdown"
              className="inline-flex items-center gap-2 rounded-full border px-3.5 py-1 text-[11px] font-medium backdrop-blur-md tabular-nums"
              style={{
                borderColor: `${moodStyle.accentHex}70`,
                backgroundColor: moodStyle.badgeBgHex,
                color: moodStyle.textHex,
              }}
            >
              <span
                className="h-1.5 w-1.5 animate-pulse rounded-full"
                style={{ backgroundColor: moodStyle.accentHex }}
              />
              <span className="uppercase tracking-[0.14em] opacity-85">
                Kết thúc sau
              </span>
              <span
                className="font-mono font-semibold"
                style={{ color: moodStyle.accentHex }}
              >
                {countdown.days > 0 ? `${countdown.days} ngày · ` : ''}
                {countdown.hours}:{countdown.minutes}:{countdown.seconds}
              </span>
            </div>
          ) : null}
        </div>

        {/* Now Showing Brand Pill (Editorial Quiet Luxury frosted pill above headlineVi) */}
        {activePromotedBrandLine && promotedCounts ? (
          <div className="mt-3">
            {isFilmstripAllowed ? (
              <button
                type="button"
                data-testid="hero-now-showing-pill"
                onClick={() => handleOpenFilmstrip(true)}
                className="group inline-flex max-w-full cursor-pointer items-center gap-2 rounded-full border border-[#EBCF8F]/45 bg-[#1C1410]/68 px-3.5 py-1.5 text-left text-[11px] text-[#FBF7EF] shadow-lg backdrop-blur-md transition-all hover:border-[#EBCF8F] hover:bg-[#1C1410]/86"
              >
                <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-[#EBCF8F]" />
                <span className="truncate leading-snug">
                  <span className="font-semibold uppercase tracking-[0.16em] text-[#EBCF8F]">
                    ĐANG QUẢNG BÁ
                  </span>
                  <span className="mx-1.5 text-[#EBCF8F]/60">·</span>
                  <span className="font-medium text-[#FBF7EF]">
                    {activePromotedBrandLine.brandName} —{' '}
                    {activePromotedBrandLine.productLineNameVi}
                  </span>
                  <span className="mx-1.5 text-[#EBCF8F]/60">·</span>
                  <span className="font-mono text-[#EBCF8F] tabular-nums">
                    {promotedCounts.totalPublishedDesigns} thiết kế
                  </span>
                </span>
                <span
                  aria-hidden="true"
                  className="shrink-0 text-[10px] text-[#EBCF8F] transition-transform group-hover:translate-y-0.5"
                >
                  ↓
                </span>
              </button>
            ) : (
              <Link
                href={promotedLineUtmUrl ?? activePromotedBrandLine.canonicalUrl}
                data-testid="hero-now-showing-pill"
                onClick={handleTrackLineCtaClick}
                className="group inline-flex max-w-full items-center gap-2 rounded-full border border-[#EBCF8F]/45 bg-[#1C1410]/68 px-3.5 py-1.5 text-left text-[11px] text-[#FBF7EF] shadow-lg backdrop-blur-md transition-all hover:border-[#EBCF8F] hover:bg-[#1C1410]/86"
              >
                <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-[#EBCF8F]" />
                <span className="truncate leading-snug">
                  <span className="font-semibold uppercase tracking-[0.16em] text-[#EBCF8F]">
                    ĐANG QUẢNG BÁ
                  </span>
                  <span className="mx-1.5 text-[#EBCF8F]/60">·</span>
                  <span className="font-medium text-[#FBF7EF]">
                    {activePromotedBrandLine.brandName} —{' '}
                    {activePromotedBrandLine.productLineNameVi}
                  </span>
                  <span className="mx-1.5 text-[#EBCF8F]/60">·</span>
                  <span className="font-mono text-[#EBCF8F] tabular-nums">
                    {promotedCounts.totalPublishedDesigns} thiết kế
                  </span>
                </span>
                <span
                  aria-hidden="true"
                  className="shrink-0 text-[10px] text-[#EBCF8F] transition-transform group-hover:translate-x-0.5"
                >
                  →
                </span>
              </Link>
            )}
          </div>
        ) : null}

        <SplitShimmerText
          text={safeTitle}
          as="h1"
          className="hero__title shimmer"
        />

        <p className="hero__lead">{safeLead}</p>

        <div className="hero__actions">
          <span data-testid="hero-primary-cta" className="inline-flex">
            <MagneticButton
              href={primaryCtaUrl}
              onClick={
                activePromotedBrandLine ? handleTrackLineCtaClick : undefined
              }
              className="btn btn--gold"
              cursorLabel="Khám phá"
            >
              {primaryCtaLabel}
            </MagneticButton>
          </span>

          {isTryonLineCtaAllowed ? (
            <span data-testid="hero-tryon-line-cta" className="inline-flex">
              <MagneticButton
                type="button"
                onClick={() => handleLaunchLineTryOn(null)}
                className="inline-flex cursor-pointer items-center gap-2 rounded-full border border-[#EBCF8F]/65 bg-[#1C1410]/55 px-7 py-3.5 text-[11px] font-medium uppercase tracking-[0.2em] text-[#EBCF8F] backdrop-blur-md transition-colors hover:border-[#EBCF8F] hover:bg-[#EBCF8F]/18"
                cursorLabel="Thử AI"
              >
                ✦ Ướm thử dòng này bằng AI
              </MagneticButton>
            </span>
          ) : (
            <>
              <span data-testid="hero-lookbook-tour-cta" className="inline-flex">
                <MagneticButton
                  href={secondaryCtaUrl}
                  className="inline-flex items-center gap-2 rounded-full border border-[#EBCF8F]/60 bg-[#1C1410]/45 px-7 py-3.5 text-[11px] font-medium uppercase tracking-[0.2em] text-[#EBCF8F] backdrop-blur-sm transition-colors hover:border-[#EBCF8F] hover:bg-[#EBCF8F]/15"
                  cursorLabel="Lookbook"
                >
                  {secondaryCtaLabel}
                </MagneticButton>
              </span>

              {!activePromotedBrandLine ? (
                <MagneticButton
                  href="/thu-do-ai"
                  className="inline-flex items-center gap-2 rounded-full border border-[#FBF7EF]/35 bg-[#1C1410]/35 px-6 py-3.5 text-[11px] font-medium uppercase tracking-[0.2em] text-[#FBF7EF] backdrop-blur-sm transition-colors hover:border-[#EBCF8F] hover:text-[#EBCF8F]"
                  cursorLabel="Thử AI"
                  onClick={(event) => {
                    if (!getStoredSession()?.accessToken) {
                      event.preventDefault();
                      requireStorefrontAuthForService({
                        type: 'OPEN_TRYON',
                        mode: 'PAGE',
                        returnPath: '/thu-do-ai',
                        createdAt: Date.now(),
                      });
                    }
                  }}
                >
                  ✦ Thử đồ AI
                </MagneticButton>
              ) : null}
            </>
          )}

          <span className="hero__note">{safeServiceNote}</span>
        </div>

        {/* Carousel Slide Selector (when CAROUSEL_SLIDE has > 1 slide) */}
        {carouselSlides.length > 1 ? (
          <div
            className="mt-5 flex items-center gap-2"
            role="tablist"
            aria-label="Chọn cảnh sân khấu chính"
          >
            {carouselSlides.map((slide, idx) => (
              <button
                key={slide.id}
                type="button"
                role="tab"
                aria-selected={idx === activeSlideIndex}
                onClick={() => {
                  setActiveSlideIndex(idx);
                  setActiveHotspotKey(null);
                }}
                className={`h-1.5 cursor-pointer rounded-full transition-all ${
                  idx === activeSlideIndex
                    ? 'w-8 bg-[#EBCF8F]'
                    : 'w-2.5 bg-[#FBF7EF]/35 hover:bg-[#FBF7EF]/70'
                }`}
                aria-label={`Cảnh ${idx + 1}: ${slide.headlineVi}`}
              />
            ))}
          </div>
        ) : null}
      </div>

      {/* Live Video Cue Card (bottom-right frosted card synced to video timestamp) */}
      {activePromotedBrandLine && activeCueItem && !filmstripOpen ? (
        <aside
          data-testid="hero-live-cue-card"
          data-cue-product-id={activeCueItem.productId}
          aria-label="Thiết kế đang xuất hiện trong video"
          className="relative z-20 mt-6 w-full max-w-[360px] rounded-2xl border border-[#EBCF8F]/45 bg-[#1C1410]/84 p-3.5 text-[#FBF7EF] shadow-[0_24px_60px_-20px_rgba(0,0,0,0.82)] backdrop-blur-xl transition-all duration-300 lg:absolute lg:right-12 lg:bottom-28 lg:mt-0 lg:w-[328px]"
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[9px] font-semibold uppercase tracking-[0.18em] text-[#EBCF8F]">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#EBCF8F]" />
              Đang xuất hiện trong video
            </span>
            <button
              type="button"
              onClick={() => setDismissedCueProductId(activeCueItem.productId)}
              aria-label="Ẩn thẻ thiết kế đang mặc"
              className="cursor-pointer text-[11px] text-[#FBF7EF]/55 transition-colors hover:text-[#EBCF8F]"
            >
              ✕
            </button>
          </div>

          <div className="flex items-start gap-3">
            <Link
              href={buildHeroUtmUrl(
                `/san-pham/${encodeURIComponent(activeCueItem.slug)}`,
                {
                  slotId: displayedSlot.id,
                  lineSlug: activePromotedBrandLine.productLineSlug,
                },
              )}
              className="group relative aspect-[3/4] w-16 shrink-0 overflow-hidden rounded-xl bg-[#2A1E17]"
            >
              {activeCueItem.primaryImageUrl ? (
                <img
                  src={activeCueItem.primaryImageUrl}
                  alt={activeCueItem.name}
                  className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-[1.06]"
                />
              ) : (
                <div className="flex h-full w-full items-center justify-center font-editorial text-sm text-[#EBCF8F]/60">
                  T&amp;V
                </div>
              )}
            </Link>

            <div className="min-w-0 flex-1">
              <Link
                href={buildHeroUtmUrl(
                  `/san-pham/${encodeURIComponent(activeCueItem.slug)}`,
                  {
                    slotId: displayedSlot.id,
                    lineSlug: activePromotedBrandLine.productLineSlug,
                  },
                )}
                className="block truncate font-editorial text-lg leading-snug text-[#FBF7EF] transition-colors hover:text-[#EBCF8F]"
                title={activeCueItem.name}
              >
                {activeCueItem.name}
              </Link>

              {activeCueItem.highlightNoteVi ? (
                <p
                  className="mt-0.5 truncate text-[11px] text-[#FBF7EF]/70"
                  title={activeCueItem.highlightNoteVi}
                >
                  {activeCueItem.highlightNoteVi}
                </p>
              ) : null}

              {/* Price / Flash Sale */}
              <div className="mt-1 flex flex-wrap items-baseline gap-1.5 whitespace-nowrap tabular-nums">
                {activeCueItem.isFlashSale &&
                typeof activeCueItem.flashPriceVnd === 'number' &&
                activeCueItem.flashPriceVnd > 0 ? (
                  <>
                    <span className="font-mono text-xs font-semibold text-[#EBCF8F]">
                      {FORMAT_VND(activeCueItem.flashPriceVnd)}
                    </span>
                    {activeCueItem.minPriceVnd > activeCueItem.flashPriceVnd ? (
                      <span className="font-mono text-[10px] text-[#FBF7EF]/45 line-through">
                        {FORMAT_VND(activeCueItem.minPriceVnd)}
                      </span>
                    ) : null}
                    <span className="rounded-full bg-[#B08A4A] px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-[0.1em] text-[#1C1410]">
                      Flash
                    </span>
                  </>
                ) : (
                  <span className="font-mono text-xs font-semibold text-[#EBCF8F]">
                    {FORMAT_VND(
                      activeCueItem.salePriceVnd ?? activeCueItem.minPriceVnd,
                    )}
                  </span>
                )}
              </div>

              {/* Color Swatches */}
              {activeCueItem.colorSwatches.length > 0 ? (
                <div className="mt-1.5 flex items-center gap-1.5">
                  {activeCueItem.colorSwatches.slice(0, 4).map((swatch, idx) => (
                    <span
                      key={swatch.variantId ?? `${swatch.colorName}-${idx}`}
                      title={swatch.colorName}
                      aria-label={`Màu ${swatch.colorName}`}
                      className="h-2.5 w-2.5 shrink-0 rounded-full border border-[#FBF7EF]/45"
                      style={{ backgroundColor: swatch.colorHex }}
                    />
                  ))}
                  {activeCueItem.colorSwatches.length > 4 ? (
                    <span className="font-mono text-[10px] text-[#FBF7EF]/60 tabular-nums">
                      +{activeCueItem.colorSwatches.length - 4}
                    </span>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-1.5">
            {activeCueItem.isTryonEnabled ? (
              <button
                type="button"
                data-testid="hero-live-cue-tryon"
                onClick={() => handleLaunchLineTryOn(activeCueItem)}
                className="flex-1 cursor-pointer whitespace-nowrap rounded-full bg-[#B08A4A] px-3 py-1.5 text-[10px] font-semibold uppercase tracking-[0.12em] text-[#1C1410] transition-colors hover:bg-[#EBCF8F]"
              >
                ✦ Ướm thử AI
              </button>
            ) : null}
            <Link
              href={buildHeroUtmUrl(
                `/san-pham/${encodeURIComponent(activeCueItem.slug)}`,
                {
                  slotId: displayedSlot.id,
                  lineSlug: activePromotedBrandLine.productLineSlug,
                },
              )}
              data-testid="hero-live-cue-detail"
              className="whitespace-nowrap rounded-full border border-[#EBCF8F]/45 px-3 py-1.5 text-[10px] font-medium uppercase tracking-[0.12em] text-[#FBF7EF]/92 transition-colors hover:border-[#EBCF8F] hover:text-[#EBCF8F]"
            >
              Xem mẫu
            </Link>
            <Link
              href={promotedLineUtmUrl ?? activePromotedBrandLine.canonicalUrl}
              onClick={handleTrackLineCtaClick}
              data-testid="hero-live-cue-line"
              className="whitespace-nowrap rounded-full border border-white/20 px-3 py-1.5 text-[10px] font-medium uppercase tracking-[0.12em] text-[#EBCF8F]/90 transition-colors hover:border-[#EBCF8F] hover:bg-[#EBCF8F]/10"
            >
              Xem trọn dòng →
            </Link>
          </div>
        </aside>
      ) : null}

      {/* Bottom Shoppable Filmstrip Dock (compact toggle + collapsible luxury glass tray) */}
      {activePromotedBrandLine && isFilmstripAllowed ? (
        <div
          ref={filmstripDockRef}
          className={`relative z-20 mt-7 w-full max-w-[1280px] ${
            filmstripOpen ? '' : 'lg:pr-28'
          }`}
        >
          {!filmstripOpen ? (
            <button
              type="button"
              data-testid="hero-filmstrip-toggle"
              aria-expanded={false}
              onClick={handleToggleFilmstrip}
              className="group inline-flex max-w-full cursor-pointer items-center gap-3 rounded-full border border-[#EBCF8F]/40 bg-[#1C1410]/74 py-2 pr-4 pl-2.5 text-left text-xs text-[#FBF7EF] shadow-xl backdrop-blur-md transition-all hover:border-[#EBCF8F] hover:bg-[#1C1410]/88"
            >
              <span className="flex shrink-0 -space-x-2">
                {sortedPromotedItems.slice(0, 3).map((item) => (
                  <span
                    key={item.productId}
                    className="inline-block h-7 w-7 overflow-hidden rounded-full border border-[#EBCF8F]/60 bg-[#2A1E17]"
                  >
                    {item.primaryImageUrl ? (
                      <img
                        src={item.primaryImageUrl}
                        alt=""
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <span className="flex h-full w-full items-center justify-center font-editorial text-[10px] text-[#EBCF8F]">
                        T
                      </span>
                    )}
                  </span>
                ))}
              </span>
              <span className="truncate font-medium text-[#FBF7EF]">
                Xem nhanh{' '}
                <strong className="font-mono text-[#EBCF8F] tabular-nums">
                  {sortedPromotedItems.length}
                </strong>{' '}
                thiết kế trong dòng
              </span>
              <span
                aria-hidden="true"
                className="shrink-0 rounded-full border border-[#EBCF8F]/45 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.14em] text-[#EBCF8F] transition-colors group-hover:bg-[#EBCF8F] group-hover:text-[#1C1410]"
              >
                Mở khay ↑
              </span>
            </button>
          ) : (
            <HeroShoppableFilmstrip
              slotId={displayedSlot.id}
              promotedBrandLine={activePromotedBrandLine}
              activeCueProductId={activeCueProductId}
              enableTryonLineCta={displayedSlot.enableTryonLineCta ?? true}
              onClose={() => setFilmstripOpen(false)}
            />
          )}
        </div>
      ) : null}

      {!filmstripOpen ? (
        <div className="hero__scroll" aria-hidden="true">
          <span />
          Cuộn xuống
        </div>
      ) : null}
    </section>
  );
}
