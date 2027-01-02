'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import {
  OUTFIT_OCCASION_LABELS_VI,
  OUTFIT_SLOT_LABELS_VI,
  OutfitSlot,
  type AccessoryOverlayLayerDto,
  type ModelOutfitComboDto,
  type OutfitHotspotPinDto,
  type StudioModelDto,
} from '@atelier/contracts';
import {
  SafeAtelierImage,
  type SafeAtelierImageStatus,
} from '@/components/SafeAtelierImage';
import { FORMAT_VND } from '@/lib/catalog-data';
import type { StorefrontLookbookPresetDto } from './storefront-model-styling-api';
import { StudioAvatar3DCanvas } from './StudioAvatar3DCanvas';
import { StudioStage3DBackdrop } from './StudioStage3DBackdrop';
import {
  BELT_OCCLUDED_BY_OUTERWEAR_NOTE_VI,
  COMPANION_TRAY_BADGE_VI,
  SCAN_ZONE_BOUNDS_PCT,
  SOCKS_OCCLUDED_STATUS_NOTE_VI,
  isBeltOccludedByOuterwear,
  isDedicatedTransparentCutoutUrl,
  isSocksOccludedByLongBottom,
  type CameraFraming,
  type GenderSwitchBannerState,
  type LightingMoodPreset,
  type ModelStageSide,
  type ScanStageVisualLayer,
  type ScanTransitionState,
  type StudioStageRenderMode,
  type UnifiedRenderState,
  type UnifiedSlotCardState,
  type UnifiedSlotsMap,
} from './unified-model-styling-state';
import styles from './unified-model-styling.module.css';

export interface ModelScanStageCanvasProps {
  activeStudioModel: StudioModelDto | null;
  frontImageUrl: string | null;
  backImageUrl: string | null;
  viewSide: ModelStageSide;
  cameraFraming: CameraFraming;
  lightingMood: LightingMoodPreset;
  scanTransition: ScanTransitionState;
  onScanTransitionComplete: (seq?: number) => void;
  activePreset?: StorefrontLookbookPresetDto | null;
  activePresetIndex: number;
  totalPresets: number;
  isCustomizedFromPreset: boolean;
  comboRecord?: ModelOutfitComboDto | null;
  renderState: UnifiedRenderState;
  queuePosition?: number | null;
  renderError?: string | null;
  requiresLoginForTier2?: boolean;
  authPromptNoticeVi?: string | null;
  onRetryTier2Render?: () => void;
  accessoryOverlay: AccessoryOverlayLayerDto | null;
  stageOverlays?: readonly AccessoryOverlayLayerDto[];
  hotspots: readonly OutfitHotspotPinDto[];
  showHotspots?: boolean;
  activeSelectedSlot?: OutfitSlot | null;
  onSelectHotspotSlot: (slot: OutfitSlot) => void;
  slotCards: readonly UnifiedSlotCardState[];
  onSelectFloatingSlot: (slot: OutfitSlot) => void;
  onRemoveSlot?: (slot: OutfitSlot) => void | Promise<void>;
  genderSwitchBanner: GenderSwitchBannerState | null;
  onUndoGenderSwitch: () => void | Promise<void>;
  onDismissGenderSwitchBanner: () => void;
  isBootstrapping?: boolean;
  isBusy?: boolean;
  activePresetBackImageUrl?: string | null;
  hasDedicatedBackImage?: boolean;
  initialMainImageStatus?: SafeAtelierImageStatus;
  stageRenderMode?: StudioStageRenderMode;
  slotsMap?: UnifiedSlotsMap;
  onChangeStageRenderMode?: (mode: StudioStageRenderMode) => void;
  className?: string;
}

const REMOVABLE_SLOTS: ReadonlySet<OutfitSlot> = new Set([
  OutfitSlot.HEADWEAR,
  OutfitSlot.OUTERWEAR,
  OutfitSlot.SOCKS,
  OutfitSlot.FOOTWEAR,
  OutfitSlot.ACCESSORY,
  OutfitSlot.COMPANION,
]);

const VERTICAL_WIPE_DURATION_MS = 520;
const SMOOTH_DISSOLVE_DURATION_MS = 300;
const CROSS_GLIDE_DURATION_MS = 420;
const REDUCED_MOTION_DURATION_MS = 120;

const LIGHTING_MOOD_CLASS_MAP: Record<LightingMoodPreset, string> = {
  WARM_ATELIER: styles.lightingWarmAtelier,
  DAYLIGHT: styles.lightingDaylight,
  COOL_STUDIO: styles.lightingCoolStudio,
  EVENING_GLOW: styles.lightingEveningGlow,
};

function formatTwoDigits(value: number): string {
  const safe = Math.max(1, Math.floor(Number.isFinite(value) ? value : 1));
  return String(safe).padStart(2, '0');
}

function prefersReducedMotionQuery(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Deterministic cubic-bezier(0.22, 1, 0.36, 1) evaluator (Newton-Raphson)
 * so the 60fps requestAnimationFrame wipe matches CSS easing identically.
 */
function sampleBezier(a: number, b: number, t: number): number {
  const c = 3 * a;
  const d = 3 * (b - a) - c;
  const e = 1 - c - d;
  return ((e * t + d) * t + c) * t;
}

function sampleBezierDerivative(a: number, b: number, t: number): number {
  const c = 3 * a;
  const d = 3 * (b - a) - c;
  const e = 1 - c - d;
  return (3 * e * t + 2 * d) * t + c;
}

function easeAtelierOut(progress: number): number {
  if (progress <= 0) return 0;
  if (progress >= 1) return 1;
  const p1x = 0.22;
  const p1y = 1.0;
  const p2x = 0.36;
  const p2y = 1.0;

  let t = progress;
  for (let i = 0; i < 6; i += 1) {
    const xErr = sampleBezier(p1x, p2x, t) - progress;
    if (Math.abs(xErr) < 1e-5) break;
    const dx = sampleBezierDerivative(p1x, p2x, t);
    if (Math.abs(dx) < 1e-6) break;
    t = Math.max(0, Math.min(1, t - xErr / dx));
  }
  return sampleBezier(p1y, p2y, t);
}

function resolveVisualLayerUrl(
  layer: ScanStageVisualLayer | null | undefined,
  viewSide: ModelStageSide,
  fallbackUrl: string | null,
): string | null {
  if (!layer) return fallbackUrl;
  if (viewSide === 'BACK') {
    return (
      layer.backImageUrl?.trim() ||
      layer.frontImageUrl?.trim() ||
      fallbackUrl
    );
  }
  return layer.frontImageUrl?.trim() || fallbackUrl;
}

function buildWipeMaskCss(wipePct: number): string {
  const safePct = Math.max(0, Math.min(105, wipePct));
  const formatted = safePct.toFixed(2);
  return `linear-gradient(to bottom, rgba(0,0,0,1) calc(${formatted}% - 5%), rgba(0,0,0,0) calc(${formatted}% + 5%))`;
}

function hasDedicatedTransparentPngCutout(
  cutoutUrl: string | null | undefined,
  slotCards: readonly UnifiedSlotCardState[],
  productId?: string | null,
): boolean {
  const matchedCard = productId
    ? slotCards.find((card) => card.productId === productId)
    : undefined;
  if (!isDedicatedTransparentCutoutUrl(cutoutUrl, matchedCard?.imageUrl)) {
    return false;
  }
  const clean = cutoutUrl?.trim() ?? '';
  return !slotCards.some((card) => card.imageUrl?.trim() === clean);
}

/**
 * Full-bleed 60fps Model Scan Stage Canvas with 3D WebGL Studio Hall.
 * - Zero-blink dual-layer image stack (BaseOutfitLayer + IncomingOutfitLayer)
 * - Phase 2: Body-zone constrained laser scan loop during Tier 2 AI tailoring
 * - Phase 3A: Hardware-accelerated vertical mask wipe synced with laser bar
 * - Phase 3B: Studio Depth Cross-Glide (420ms) on Female <-> Male switch
 * - Phase 3C: Smooth Garment Dissolve (300ms) on instant pre-baked swaps
 * - Strict Hotspot & Tier-3 Accessory Overlay guard (only visible when IDLE & LOADED)
 */
export function ModelScanStageCanvas({
  activeStudioModel,
  frontImageUrl,
  backImageUrl,
  viewSide,
  cameraFraming,
  lightingMood,
  scanTransition,
  onScanTransitionComplete,
  activePreset = null,
  activePresetIndex,
  totalPresets,
  isCustomizedFromPreset,
  comboRecord = null,
  renderState,
  queuePosition = null,
  renderError = null,
  requiresLoginForTier2 = false,
  authPromptNoticeVi = null,
  onRetryTier2Render,
  accessoryOverlay,
  stageOverlays,
  hotspots,
  showHotspots = true,
  activeSelectedSlot = null,
  onSelectHotspotSlot,
  slotCards,
  onSelectFloatingSlot,
  onRemoveSlot,
  genderSwitchBanner,
  onUndoGenderSwitch,
  onDismissGenderSwitchBanner,
  isBootstrapping = false,
  isBusy = false,
  activePresetBackImageUrl = null,
  hasDedicatedBackImage,
  initialMainImageStatus,
  stageRenderMode = 'PHOTO_STUDIO',
  slotsMap,
  onChangeStageRenderMode,
  className = '',
}: ModelScanStageCanvasProps) {
  const is3DStageMode = stageRenderMode === 'AVATAR_3D';
  const lightingClass =
    LIGHTING_MOOD_CLASS_MAP[lightingMood] ?? styles.lightingWarmAtelier;

  const onScanTransitionCompleteRef = useRef(onScanTransitionComplete);
  onScanTransitionCompleteRef.current = onScanTransitionComplete;

  const wipeLayerRef = useRef<HTMLDivElement | null>(null);
  const wipeBarRef = useRef<HTMLDivElement | null>(null);
  const dissolveSheenRef = useRef<HTMLDivElement | null>(null);
  const completedSeqRef = useRef<number>(-1);

  const [incomingImgErrorSeq, setIncomingImgErrorSeq] = useState<number>(-1);
  const [settledCurtainUrl, setSettledCurtainUrl] = useState<string | null>(
    null,
  );

  const resolvedHasDedicatedBack = useMemo(() => {
    if (typeof hasDedicatedBackImage === 'boolean') {
      return hasDedicatedBackImage;
    }
    if (comboRecord?.backImageUrl && comboRecord.backImageUrl.trim().length > 0) {
      return true;
    }
    if (!isCustomizedFromPreset) {
      if (
        activePresetBackImageUrl &&
        activePresetBackImageUrl.trim().length > 0
      ) {
        return true;
      }
      if (
        backImageUrl &&
        backImageUrl.trim().length > 0 &&
        backImageUrl !== activeStudioModel?.baseBackImageUrl
      ) {
        return true;
      }
    }
    return false;
  }, [
    activePresetBackImageUrl,
    activeStudioModel?.baseBackImageUrl,
    backImageUrl,
    comboRecord?.backImageUrl,
    hasDedicatedBackImage,
    isCustomizedFromPreset,
  ]);

  const targetStageImageUrl = useMemo(() => {
    if (viewSide === 'BACK') {
      return (
        backImageUrl ||
        activePresetBackImageUrl ||
        activeStudioModel?.baseBackImageUrl ||
        frontImageUrl ||
        null
      );
    }
    return frontImageUrl || activeStudioModel?.baseFrontImageUrl || null;
  }, [
    activePresetBackImageUrl,
    activeStudioModel?.baseBackImageUrl,
    activeStudioModel?.baseFrontImageUrl,
    backImageUrl,
    frontImageUrl,
    viewSide,
  ]);

  const isTransitionActive = scanTransition.phase !== 'IDLE';
  const isWipingReveal = scanTransition.phase === 'WIPING_REVEAL';
  const isAwaitingLaserLoop =
    scanTransition.phase === 'AWAITING_AI_LASER_LOOP';
  const isCrossGlide =
    isWipingReveal &&
    scanTransition.transitionMode === 'MODEL_GENDER_CROSS_GLIDE';
  const isVerticalMaskWipe =
    isWipingReveal && scanTransition.transitionMode === 'VERTICAL_MASK_WIPE';
  const isSmoothDissolve =
    isWipingReveal &&
    scanTransition.transitionMode === 'SMOOTH_GARMENT_DISSOLVE';

  // Pin base layer to previousLayer during active transitions so there is ZERO blank flash
  const baseLayerUrl = useMemo(() => {
    if (isTransitionActive && scanTransition.previousLayer) {
      return resolveVisualLayerUrl(
        scanTransition.previousLayer,
        viewSide,
        targetStageImageUrl,
      );
    }
    return targetStageImageUrl;
  }, [
    isTransitionActive,
    scanTransition.previousLayer,
    targetStageImageUrl,
    viewSide,
  ]);

  const incomingLayerUrl = useMemo(() => {
    if (!isWipingReveal) return null;
    return resolveVisualLayerUrl(
      scanTransition.incomingLayer,
      viewSide,
      targetStageImageUrl,
    );
  }, [
    isWipingReveal,
    scanTransition.incomingLayer,
    targetStageImageUrl,
    viewSide,
  ]);

  // Track exact image load status keyed by baseLayerUrl to guarantee zero stale LOADED bleed
  const normalizedBaseSrc = baseLayerUrl?.trim() ?? '';
  const [mainImgState, setMainImgState] = useState<{
    src: string;
    status: SafeAtelierImageStatus;
  }>(() => ({
    src: normalizedBaseSrc,
    status: initialMainImageStatus ?? (normalizedBaseSrc ? 'LOADING' : 'ERROR'),
  }));

  const handleMainImgStatusChange = useCallback(
    (status: SafeAtelierImageStatus) => {
      setMainImgState({ src: normalizedBaseSrc, status });
      if (status === 'LOADED' && normalizedBaseSrc) {
        setSettledCurtainUrl(normalizedBaseSrc);
      }
    },
    [normalizedBaseSrc],
  );

  const mainImgStatus: SafeAtelierImageStatus = !normalizedBaseSrc
    ? 'ERROR'
    : mainImgState.src === normalizedBaseSrc
      ? mainImgState.status
      : 'LOADING';

  // Drive 60fps Phase 3 transitions (VERTICAL_MASK_WIPE via rAF, MODEL_GENDER_CROSS_GLIDE via timer)
  useEffect(() => {
    if (scanTransition.phase !== 'WIPING_REVEAL') {
      return undefined;
    }

    const seq = scanTransition.transitionSeq;
    const reducedMotion = prefersReducedMotionQuery();

    const finishOnce = () => {
      if (completedSeqRef.current === seq) return;
      completedSeqRef.current = seq;
      if (incomingLayerUrl && incomingLayerUrl.trim().length > 0) {
        setSettledCurtainUrl(incomingLayerUrl.trim());
      }
      onScanTransitionCompleteRef.current(seq);
    };

    if (scanTransition.transitionMode === 'MODEL_GENDER_CROSS_GLIDE') {
      const durationMs = reducedMotion
        ? REDUCED_MOTION_DURATION_MS
        : CROSS_GLIDE_DURATION_MS;
      const timerId = window.setTimeout(finishOnce, durationMs);
      return () => {
        window.clearTimeout(timerId);
      };
    }

    if (scanTransition.transitionMode === 'SMOOTH_GARMENT_DISSOLVE') {
      const durationMs = reducedMotion
        ? REDUCED_MOTION_DURATION_MS
        : SMOOTH_DISSOLVE_DURATION_MS;
      const startTime = performance.now();
      let rafId = 0;

      const applyDissolveFrame = (elapsedMs: number) => {
        const rawT = Math.max(0, Math.min(1, elapsedMs / durationMs));
        const easedT = reducedMotion ? rawT : easeAtelierOut(rawT);
        const layerEl = wipeLayerRef.current;
        const sheenEl = dissolveSheenRef.current;

        if (layerEl) {
          layerEl.style.maskImage = 'none';
          layerEl.style.webkitMaskImage = 'none';
          layerEl.style.opacity = easedT.toFixed(3);
        }
        if (sheenEl) {
          sheenEl.style.setProperty(
            '--sheen-progress',
            `${(easedT * 100).toFixed(2)}%`,
          );
          sheenEl.style.opacity = reducedMotion
            ? '0'
            : (Math.sin(rawT * Math.PI) * 0.92).toFixed(3);
        }

        if (rawT >= 1) {
          if (layerEl) {
            layerEl.style.opacity = '1';
          }
          finishOnce();
          return;
        }

        rafId = window.requestAnimationFrame((now) => {
          applyDissolveFrame(now - startTime);
        });
      };

      rafId = window.requestAnimationFrame((now) => {
        applyDissolveFrame(now - startTime);
      });

      return () => {
        window.cancelAnimationFrame(rafId);
      };
    }

    // VERTICAL_MASK_WIPE: direct DOM style updates inside requestAnimationFrame (0 React re-renders)
    const durationMs = reducedMotion
      ? REDUCED_MOTION_DURATION_MS
      : VERTICAL_WIPE_DURATION_MS;
    const startTime = performance.now();
    let rafId = 0;

    const applyFrame = (elapsedMs: number) => {
      const rawT = Math.max(0, Math.min(1, elapsedMs / durationMs));
      const easedT = reducedMotion ? rawT : easeAtelierOut(rawT);
      const layerEl = wipeLayerRef.current;
      const barEl = wipeBarRef.current;

      if (reducedMotion) {
        if (layerEl) {
          layerEl.style.maskImage = 'none';
          layerEl.style.webkitMaskImage = 'none';
          layerEl.style.opacity = easedT.toFixed(3);
        }
        if (barEl) {
          barEl.style.opacity = '0';
        }
      } else {
        const wipePct = easedT * 105;
        const barPct = Math.min(100, easedT * 100);
        const maskValue = buildWipeMaskCss(wipePct);
        if (layerEl) {
          layerEl.style.opacity = '1';
          layerEl.style.maskImage = maskValue;
          layerEl.style.webkitMaskImage = maskValue;
        }
        if (barEl) {
          barEl.style.setProperty('--wipe-progress', `${barPct.toFixed(2)}%`);
          barEl.style.opacity = rawT > 0.92 ? String((1 - rawT) / 0.08) : '1';
        }
      }

      if (rawT >= 1) {
        if (layerEl) {
          layerEl.style.maskImage = 'none';
          layerEl.style.webkitMaskImage = 'none';
          layerEl.style.opacity = '1';
        }
        finishOnce();
        return;
      }

      rafId = window.requestAnimationFrame((now) => {
        applyFrame(now - startTime);
      });
    };

    rafId = window.requestAnimationFrame((now) => {
      applyFrame(now - startTime);
    });

    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [
    incomingLayerUrl,
    scanTransition.phase,
    scanTransition.transitionMode,
    scanTransition.transitionSeq,
  ]);

  const isTier2Busy =
    renderState === 'TIER2_QUEUED' || renderState === 'TIER2_RENDERING';

  // STRICT GUARD: Only render hotspots & Tier 3 accessory overlay when IDLE, LOADED, and not Tier 2 busy
  const isStageIdleAndLoaded =
    scanTransition.phase === 'IDLE' &&
    mainImgStatus === 'LOADED' &&
    !isBootstrapping &&
    !isTier2Busy;

  const canRenderHotspots =
    isStageIdleAndLoaded &&
    viewSide === 'FRONT' &&
    showHotspots &&
    hotspots.length > 0;

  const slotCardBySlot = useMemo(() => {
    const map = new Map<OutfitSlot, UnifiedSlotCardState>();
    for (const card of slotCards) {
      map.set(card.slot, card);
    }
    return map;
  }, [slotCards]);

  const slotsMapFromCards = useMemo<UnifiedSlotsMap>(() => {
    const map: UnifiedSlotsMap = {};
    for (const card of slotCards) {
      map[card.slot] = card;
    }
    return map;
  }, [slotCards]);

  const socksOccludedByLongBottom = useMemo(
    () => isSocksOccludedByLongBottom(slotsMapFromCards),
    [slotsMapFromCards],
  );

  const effectiveStageOverlays = useMemo<readonly AccessoryOverlayLayerDto[]>(() => {
    if (Array.isArray(stageOverlays) && stageOverlays.length > 0) {
      return stageOverlays;
    }
    return accessoryOverlay ? [accessoryOverlay] : [];
  }, [accessoryOverlay, stageOverlays]);

  const beltOccludedByOuterwear = useMemo(
    () =>
      isBeltOccludedByOuterwear(slotsMapFromCards, effectiveStageOverlays),
    [effectiveStageOverlays, slotsMapFromCards],
  );

  const renderableBodyOverlays = useMemo<AccessoryOverlayLayerDto[]>(() => {
    return effectiveStageOverlays
      .filter((ov) => {
        if (ov.slot === OutfitSlot.COMPANION) return false;
        if (ov.hiddenByLongBottom) return false;
        if (
          (ov as AccessoryOverlayLayerDto & { hiddenByOuterwear?: boolean })
            .hiddenByOuterwear
        ) {
          return false;
        }
        if (ov.slot === OutfitSlot.SOCKS && socksOccludedByLongBottom) {
          return false;
        }
        if (
          (ov.slot === OutfitSlot.ACCESSORY || ov.anchorZone === 'WAIST') &&
          beltOccludedByOuterwear &&
          ov.anchorZone === 'WAIST'
        ) {
          return false;
        }
        if (ov.slot === OutfitSlot.ACCESSORY && beltOccludedByOuterwear) {
          return false;
        }
        return hasDedicatedTransparentPngCutout(
          ov.accessoryCutoutUrl,
          slotCards,
          ov.productId,
        );
      })
      .sort((a, b) => (a.zIndex ?? 10) - (b.zIndex ?? 10));
  }, [
    beltOccludedByOuterwear,
    effectiveStageOverlays,
    slotCards,
    socksOccludedByLongBottom,
  ]);

  const visibleStageOverlays = useMemo<AccessoryOverlayLayerDto[]>(() => {
    if (!isStageIdleAndLoaded || viewSide !== 'FRONT') {
      return [];
    }
    return renderableBodyOverlays;
  }, [isStageIdleAndLoaded, renderableBodyOverlays, viewSide]);

  const activeHandOcclusionMaskUrl = useMemo<string | null>(() => {
    for (const ov of visibleStageOverlays) {
      if (ov.handOcclusionEnabled && ov.foregroundHandMaskUrl) {
        return ov.foregroundHandMaskUrl;
      }
    }
    return null;
  }, [visibleStageOverlays]);

  const canRenderAccessoryOverlay = visibleStageOverlays.length > 0;

  const companionDockEntries = useMemo(() => {
    const bodyRenderedIds = new Set(
      renderableBodyOverlays.map((ov) => ov.productId),
    );
    const entries: Array<{
      card: UnifiedSlotCardState;
      badgeVi: string | null;
    }> = [];

    for (const card of slotCards) {
      if (card.slot === OutfitSlot.COMPANION || card.isCompanionOnly) {
        entries.push({ card, badgeVi: COMPANION_TRAY_BADGE_VI });
        continue;
      }
      if (card.slot === OutfitSlot.SOCKS) {
        const sockLayer = effectiveStageOverlays.find(
          (ov) => ov.slot === OutfitSlot.SOCKS || ov.productId === card.productId,
        );
        if (sockLayer?.hiddenByLongBottom || socksOccludedByLongBottom) {
          entries.push({
            card,
            badgeVi: sockLayer?.statusNoteVi ?? SOCKS_OCCLUDED_STATUS_NOTE_VI,
          });
          continue;
        }
      }
      if (card.slot === OutfitSlot.ACCESSORY) {
        const accLayer = effectiveStageOverlays.find(
          (ov) =>
            ov.slot === OutfitSlot.ACCESSORY || ov.productId === card.productId,
        ) as
          | (AccessoryOverlayLayerDto & { hiddenByOuterwear?: boolean })
          | undefined;
        if (accLayer?.hiddenByOuterwear || beltOccludedByOuterwear) {
          entries.push({
            card,
            badgeVi:
              accLayer?.statusNoteVi ?? BELT_OCCLUDED_BY_OUTERWEAR_NOTE_VI,
          });
          continue;
        }
      }
      if (
        !is3DStageMode &&
        (card.slot === OutfitSlot.HEADWEAR ||
          card.slot === OutfitSlot.SOCKS ||
          card.slot === OutfitSlot.FOOTWEAR ||
          card.slot === OutfitSlot.ACCESSORY) &&
        !bodyRenderedIds.has(card.productId)
      ) {
        entries.push({ card, badgeVi: null });
      }
    }
    return entries;
  }, [
    beltOccludedByOuterwear,
    effectiveStageOverlays,
    is3DStageMode,
    renderableBodyOverlays,
    slotCards,
    socksOccludedByLongBottom,
  ]);

  const floatingCards = useMemo(
    () =>
      slotCards
        .filter((c) => c.slot !== OutfitSlot.COMPANION && !c.isCompanionOnly)
        .slice(0, 8),
    [slotCards],
  );

  const safePresetDisplayIndex = Math.max(0, activePresetIndex);
  const safeTotalPresets = Math.max(1, totalPresets);

  const activeOccasionLabelVi = useMemo(() => {
    const code = activePreset?.occasion ?? activePreset?.occasionTag ?? null;
    return code ? OUTFIT_OCCASION_LABELS_VI[code] : null;
  }, [activePreset?.occasion, activePreset?.occasionTag]);

  const stageImageAlt = activeStudioModel
    ? `${activeStudioModel.displayNameVi} — ${
        viewSide === 'BACK' ? 'Góc nhìn mặt sau' : 'Góc nhìn mặt trước'
      }`
    : 'Người mẫu phối đồ TryVibe Fashion Store';

  const activeZoneBounds =
    SCAN_ZONE_BOUNDS_PCT[scanTransition.targetScanZone] ??
    SCAN_ZONE_BOUNDS_PCT.FULL_BODY;

  const zoneLaserStyle = useMemo(
    () =>
      ({
        '--scan-top': `${activeZoneBounds.topPct}%`,
        '--scan-bottom': `${activeZoneBounds.bottomPct}%`,
      }) as CSSProperties,
    [activeZoneBounds.bottomPct, activeZoneBounds.topPct],
  );

  const initialWipeMaskStyle = useMemo<CSSProperties>(() => {
    if (isSmoothDissolve) {
      return { opacity: 0 };
    }
    if (isVerticalMaskWipe) {
      return {
        maskImage: buildWipeMaskCss(0),
        WebkitMaskImage: buildWipeMaskCss(0),
      };
    }
    return {};
  }, [isSmoothDissolve, isVerticalMaskWipe]);

  const initialWipeBarStyle = useMemo(
    () =>
      ({
        '--wipe-progress': '0%',
      }) as CSSProperties,
    [],
  );

  const isUsingReferenceBackView =
    viewSide === 'BACK' && !resolvedHasDedicatedBack;

  const showZeroBlinkCurtain = Boolean(
    !isTransitionActive &&
      settledCurtainUrl &&
      normalizedBaseSrc &&
      settledCurtainUrl === normalizedBaseSrc &&
      mainImgStatus === 'LOADING',
  );

  const showIncomingImg = Boolean(
    isWipingReveal &&
      incomingLayerUrl &&
      incomingLayerUrl.trim().length > 0 &&
      incomingImgErrorSeq !== scanTransition.transitionSeq,
  );

  const scanningLabelText =
    scanTransition.scanningLabelVi?.trim() || 'tổ hợp trang phục mới';

  return (
    <section
      data-testid="model-scan-stage-canvas"
      data-stage-render-mode={stageRenderMode}
      data-view-side={viewSide}
      data-camera-framing={cameraFraming}
      data-lighting-mood={lightingMood}
      data-render-state={renderState}
      data-scan-phase={scanTransition.phase}
      data-scan-mode={scanTransition.transitionMode}
      data-main-img-status={mainImgStatus}
      aria-label="Sảnh Studio người mẫu tràn viền"
      className={`relative h-full w-full overflow-hidden select-none ${lightingClass} ${className}`.trim()}
    >
      {/* 1. Architectural Full-Bleed 3D WebGL Studio Hall Backdrop (4 Physical Lighting Moods + Parallax) */}
      <StudioStage3DBackdrop
        lightingMood={lightingMood}
        cameraFraming={cameraFraming}
      />

      {/* 2. Top Center Status Badge & Auto Gender-Switch Banner (Inside Open Central Corridor) */}
      <div className="pointer-events-none absolute inset-x-0 top-3 z-20 flex flex-col items-center gap-2 px-4">
        <div className="pointer-events-auto flex flex-wrap items-center justify-center gap-2">
          {isCustomizedFromPreset ? (
            <div
              data-testid="custom-outfit-badge"
              className="inline-flex items-center gap-1.5 rounded-full border border-[#FFFFFF]/60 bg-[#111214]/90 px-3 py-1 text-[11px] font-medium whitespace-nowrap text-[#FFFFFF] shadow-[0_10px_24px_-12px_rgba(0,0,0,0.8)]"
            >
              <span aria-hidden="true">✦</span>
              <span>Bộ tự phối</span>
            </div>
          ) : (
            <div
              data-testid="preset-counter-badge"
              className="inline-flex items-center gap-1.5 rounded-full border border-[#FFFFFF]/30 bg-[#111214]/90 px-3 py-1 text-[11px] font-medium whitespace-nowrap tabular-nums text-[#E5E5E5] shadow-[0_10px_24px_-12px_rgba(0,0,0,0.8)]"
            >
              <span>
                Bộ phối #{formatTwoDigits(safePresetDisplayIndex + 1)} /{' '}
                {formatTwoDigits(safeTotalPresets)}
              </span>
              {activeOccasionLabelVi ? (
                <>
                  <span aria-hidden="true" className="text-[#A1A1AA]/60">
                    ·
                  </span>
                  <span className="max-w-[110px] truncate text-[#FFFFFF]">
                    {activeOccasionLabelVi}
                  </span>
                </>
              ) : null}
            </div>
          )}

          {viewSide === 'BACK' ? (
            <span className="inline-flex items-center gap-1 rounded-full border border-[#FFFFFF]/32 bg-[#111214]/90 px-2.5 py-1 text-[10.5px] font-medium whitespace-nowrap text-[#FFFFFF]">
              <span aria-hidden="true">↻</span>
              <span>Mặt sau</span>
            </span>
          ) : null}
        </div>

        {/* Auto Gender-Switch Frosted Glass Strip + Undo */}
        {genderSwitchBanner ? (
          <div
            data-testid="auto-gender-switch-toast"
            role="status"
            aria-live="polite"
            className={`${styles.floatingGlassCard} pointer-events-auto flex w-full max-w-[440px] items-center justify-between gap-2.5 !rounded-xl border-[#FFFFFF]/45 px-3 py-2 text-xs text-[#FFFFFF]`}
          >
            <div className="flex min-w-0 items-center gap-2">
              <span aria-hidden="true" className="shrink-0 text-[#FFFFFF]">
                ✦
              </span>
              <span className="truncate leading-snug">
                {genderSwitchBanner.switchNoticeVi}
              </span>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                data-testid="gender-switch-undo-btn"
                onClick={() => {
                  void onUndoGenderSwitch();
                }}
                className="cursor-pointer rounded-full border border-[#FFFFFF]/75 bg-[#FFFFFF]/16 px-2.5 py-0.5 text-[11px] font-semibold whitespace-nowrap text-[#FFFFFF] transition-colors hover:bg-[#FFFFFF] hover:text-[#111111]"
              >
                Hoàn tác
              </button>
              <button
                type="button"
                aria-label="Đóng thông báo chuyển người mẫu"
                onClick={onDismissGenderSwitchBanner}
                className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-full text-sm text-[#E5E5E5]/75 transition-colors hover:bg-[#FFFFFF]/10 hover:text-[#FFFFFF]"
              >
                ×
              </button>
            </div>
          </div>
        ) : null}
      </div>

      {/* 3. Real-Time 360° 3D Avatar Stage OR Full-Bleed 2D Photo Studio Stage */}
      {is3DStageMode ? (
        <div className="absolute inset-0 z-10">
          <StudioAvatar3DCanvas
            slotsMap={slotsMap ?? slotsMapFromCards}
            cameraFraming={cameraFraming}
            lightingMood={lightingMood}
            viewSide={viewSide}
            onSwitchToPhotoMode={
              onChangeStageRenderMode
                ? () => onChangeStageRenderMode('PHOTO_STUDIO')
                : undefined
            }
          />
        </div>
      ) : (
      <div className="relative z-10 flex h-full w-full flex-col items-center justify-end px-4 pt-11 pb-[112px] lg:pb-[108px]">
        <div
          data-testid="model-camera-framing-rig"
          className={`relative flex h-full max-h-full w-full items-center justify-center ${
            cameraFraming === 'MID' ? styles.cameraMid : styles.cameraFull
          }`}
        >
          {/* Locked 3:4 Dual-Layer Transparent RGBA Model Canvas Frame */}
          <div
            className={`group relative aspect-[3/4] h-full max-h-full w-auto max-w-full bg-transparent select-none ${styles.stageSubjectGroup} ${styles.lightingModelSubject}`}
          >
            {/* Grounded 3D Podium Shoe Contact Shadows & Floor Specular Reflection (aligned to actual shoe soles at y = 936/1024 = 91.4%, leaving 8.6% bottom transparent margin) */}
            <div
              aria-hidden="true"
              data-testid="model-shoe-grounding-shadow"
              className="pointer-events-none absolute inset-x-0 bottom-[7.2%] z-[1] flex justify-center"
            >
              <div className="relative h-12 w-[min(320px,82%)]">
                <div className={styles.modelFloorReflection} />
                <div className={styles.modelAmbientShadow} />
                <div className={styles.modelContactShadow} />
              </div>
            </div>

            {/* Layer 1: BaseOutfitLayer (SafeAtelierImage — transparent RGBA, zero box frame) */}
            <div
              data-testid="model-base-outfit-layer"
              className={`absolute inset-0 z-[2] bg-transparent ${
                isCrossGlide ? styles.crossGlideOutgoing : ''
              }`}
            >
              <SafeAtelierImage
                src={baseLayerUrl}
                alt={stageImageAlt}
                fallbackVariant="model"
                fallbackLabel={
                  isBootstrapping
                    ? 'Đang chuẩn bị người mẫu'
                    : activeStudioModel?.displayNameVi || 'Người mẫu TryVibe'
                }
                priority
                loading="eager"
                className="h-full w-full bg-transparent"
                imgClassName="h-full w-full bg-transparent object-contain object-bottom drop-shadow-[0_20px_34px_rgba(0,0,0,0.56)]"
                onLoadStatusChange={handleMainImgStatusChange}
                data-testid="center-stage-model-image"
              />
            </div>

            {/* Zero-Blink 1-Frame Settled Curtain while SafeAtelierImage syncs cached LOADED */}
            {showZeroBlinkCurtain && settledCurtainUrl ? (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 z-[3]"
              >
                <img
                  src={settledCurtainUrl}
                  alt=""
                  loading="eager"
                  decoding="sync"
                  draggable={false}
                  onError={() => setSettledCurtainUrl(null)}
                  className="block h-full w-full object-contain object-bottom text-[0px] text-transparent drop-shadow-[0_18px_32px_rgba(0,0,0,0.52)]"
                />
              </div>
            ) : null}

            {/* Layer 2: IncomingOutfitLayer (Phase 3 — 60fps Vertical Mask Wipe or Depth Cross-Glide) */}
            {isWipingReveal ? (
              <div
                key={`wipe-${scanTransition.transitionSeq}`}
                ref={wipeLayerRef}
                data-testid="model-scan-wipe-layer"
                data-scan-phase={scanTransition.phase}
                data-scan-mode={scanTransition.transitionMode}
                style={initialWipeMaskStyle}
                className={`pointer-events-none absolute inset-0 z-[5] ${
                  isCrossGlide ? styles.crossGlideIncoming : ''
                }`}
              >
                {showIncomingImg && incomingLayerUrl ? (
                  <img
                    src={incomingLayerUrl}
                    alt=""
                    aria-hidden="true"
                    loading="eager"
                    decoding="sync"
                    draggable={false}
                    onError={() =>
                      setIncomingImgErrorSeq(scanTransition.transitionSeq)
                    }
                    className="block h-full w-full object-contain object-bottom text-[0px] text-transparent drop-shadow-[0_18px_32px_rgba(0,0,0,0.52)]"
                  />
                ) : null}
              </div>
            ) : null}

            {/* Phase 3A Leading Laser Scan Bar synced with mask wipe */}
            {isVerticalMaskWipe ? (
              <div
                key={`bar-${scanTransition.transitionSeq}`}
                ref={wipeBarRef}
                data-testid="model-wipe-scan-bar"
                aria-hidden="true"
                style={initialWipeBarStyle}
                className={styles.wipeScanBar}
              />
            ) : null}

            {/* Phase 3C Soft Silk Sheen Band across Target Garment Zone (300ms Instant Dissolve) */}
            {isSmoothDissolve ? (
              <div
                key={`sheen-${scanTransition.transitionSeq}`}
                ref={dissolveSheenRef}
                data-testid="model-garment-dissolve-sheen"
                data-scan-zone={scanTransition.targetScanZone}
                aria-hidden="true"
                style={zoneLaserStyle}
                className={styles.garmentDissolveSheen}
              />
            ) : null}

            {/* Phase 3B Finishing Sheen Sweep on Gender Cross-Glide */}
            {isCrossGlide ? (
              <div
                key={`glide-sweep-${scanTransition.transitionSeq}`}
                aria-hidden="true"
                className={styles.crossGlideFinishSweep}
              />
            ) : null}

            {/* Phase 2: Active Body-Zone Oscillating Laser Loop (AWAITING_AI_LASER_LOOP) */}
            {isAwaitingLaserLoop ? (
              <>
                <div
                  data-testid="model-scan-zone-laser"
                  data-scan-zone={scanTransition.targetScanZone}
                  aria-hidden="true"
                  style={zoneLaserStyle}
                  className={styles.activeZoneLaserLoop}
                />

                <div
                  data-testid="tier2-silk-shimmer"
                  role="status"
                  aria-live="polite"
                  className="pointer-events-none absolute inset-x-0 bottom-5 z-[25] flex flex-col items-center gap-1.5 px-3"
                >
                  <div className="inline-flex max-w-full items-center gap-2 rounded-full border border-[#FFFFFF]/55 bg-[#111214]/88 px-3.5 py-1.5 text-[11.5px] font-medium text-[#FFFFFF] shadow-[0_14px_30px_-10px_rgba(0,0,0,0.85)] backdrop-blur-md">
                    <span className={styles.silkSpinner} aria-hidden="true" />
                    <span className="truncate">
                      ✦ Đang quét &amp; ướm {scanningLabelText}...
                    </span>
                    {typeof queuePosition === 'number' && queuePosition > 1 ? (
                      <span className="shrink-0 rounded-full border border-[#FFFFFF]/45 bg-[#FFFFFF]/16 px-2 py-0.5 text-[10px] font-semibold tabular-nums text-[#FFFFFF]">
                        #{queuePosition}
                      </span>
                    ) : null}
                  </div>
                </div>
              </>
            ) : null}

            {/* Tier 3: Simultaneous Multi-Layer RGBA Stage Overlays (SOCKS -> FOOTWEAR -> ACCESSORY -> HEADWEAR) — STRICTLY gated on IDLE & LOADED & !Tier2Busy */}
            {canRenderAccessoryOverlay ? (
              <div
                data-testid="accessory-composite-overlay"
                className="pointer-events-none absolute inset-0 z-10 overflow-hidden"
              >
                {visibleStageOverlays.map((layer) => (
                  <div
                    key={`${layer.slot ?? layer.anchorZone}-${layer.productId}`}
                    data-testid={`stage-overlay-layer-${layer.slot ?? layer.anchorZone}`}
                    data-anchor-zone={layer.anchorZone}
                    className="pointer-events-none absolute"
                    style={{
                      left: `${layer.anchorXPct}%`,
                      top: `${layer.anchorYPct}%`,
                      width: `${layer.renderedWidthPct}%`,
                      zIndex: layer.zIndex ?? 10,
                      transform: `translate(-50%, -50%) rotate(${layer.rotationDeg}deg)`,
                      filter: layer.dropShadowCss,
                    }}
                  >
                    <SafeAtelierImage
                      src={layer.accessoryCutoutUrl}
                      alt={
                        layer.slot
                          ? OUTFIT_SLOT_LABELS_VI[layer.slot]
                          : 'Phụ kiện phối trên người mẫu'
                      }
                      hideOnError
                      loading="eager"
                      className="w-full"
                      imgClassName="h-auto w-full object-contain"
                    />
                  </div>
                ))}

                {activeHandOcclusionMaskUrl ? (
                  <SafeAtelierImage
                    data-testid="accessory-hand-occlusion-mask"
                    src={activeHandOcclusionMaskUrl}
                    alt=""
                    hideOnError
                    loading="eager"
                    className="pointer-events-none absolute inset-0 z-[15] h-full w-full"
                    imgClassName="h-full w-full object-contain object-bottom"
                  />
                ) : null}
              </div>
            ) : null}

            {/* Interactive 2-Way Garment Hotspots (◉) — clean at rest, revealed subtly on hover or focus */}
            {canRenderHotspots ? (
              <div
                className={`${styles.hotspotLayer} opacity-0 transition-opacity duration-200 group-hover:opacity-100 focus-within:opacity-100`}
              >
                {hotspots.map((pin) => {
                  const isActive = activeSelectedSlot === pin.slot;
                  const liveCard = slotCardBySlot.get(pin.slot);
                  const slotLabelVi = OUTFIT_SLOT_LABELS_VI[pin.slot];
                  const displayTitle = liveCard?.title ?? pin.labelVi;
                  const displayPriceVnd =
                    liveCard?.effectivePriceVnd ?? pin.priceVnd ?? null;

                  const displayPinYPct =
                    pin.slot === OutfitSlot.HEADWEAR
                      ? Math.min(pin.pinYPct, 3.4)
                      : pin.pinYPct;

                  const tooltipPosClasses = [
                    styles.hotspotTooltip,
                    displayPinYPct < 26 ? styles.hotspotTooltipBelow : '',
                    pin.pinXPct < 26 ? styles.hotspotTooltipAlignLeft : '',
                    pin.pinXPct > 74 ? styles.hotspotTooltipAlignRight : '',
                  ]
                    .filter(Boolean)
                    .join(' ');

                  return (
                    <button
                      key={`${pin.slot}-${pin.productId}`}
                      type="button"
                      data-testid={`stage-hotspot-${pin.slot}`}
                      data-active={isActive ? 'true' : 'false'}
                      aria-pressed={isActive}
                      aria-label={`Đổi món khe ${slotLabelVi}: ${displayTitle}`}
                      onClick={() => onSelectHotspotSlot(pin.slot)}
                      style={{
                        left: `${pin.pinXPct}%`,
                        top: `${displayPinYPct}%`,
                      }}
                      className={`${styles.hotspotBtn} ${
                        isActive ? styles.hotspotBtnActive : ''
                      }`}
                    >
                      <span
                        className={styles.hotspotHaloRing}
                        aria-hidden="true"
                      />
                      <span
                        className={styles.hotspotCoreDot}
                        aria-hidden="true"
                      />

                      <span className={tooltipPosClasses} role="tooltip">
                        <span className="block text-[9.5px] font-semibold tracking-[0.16em] text-[#FFFFFF] uppercase">
                          {slotLabelVi}
                        </span>
                        <span className="mt-0.5 line-clamp-2 block text-[11.5px] leading-snug font-medium text-[#FFFFFF]">
                          {displayTitle}
                        </span>
                        <span className="mt-1 flex items-center justify-between gap-2 text-[10.5px] tabular-nums text-[#E5E5E5]/80">
                          <span>Bấm để đổi món</span>
                          {typeof displayPriceVnd === 'number' &&
                          displayPriceVnd > 0 ? (
                            <strong className="shrink-0 font-semibold text-[#FFFFFF]">
                              {FORMAT_VND(displayPriceVnd)}
                            </strong>
                          ) : null}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : null}

            {/* Compact Floating Active Slot Thumbnails — hidden on Desktop (lg/xl) where RightYourLookPanel is already open */}
            {floatingCards.length > 0 && cameraFraming === 'FULL' ? (
              <aside
                data-testid="floating-active-slot-cards"
                aria-label="Các món đang mặc trên người mẫu"
                className="pointer-events-auto absolute top-1/2 right-2 z-20 hidden -translate-y-1/2 flex-col gap-1.5 md:flex lg:hidden xl:hidden"
              >
                {floatingCards.map((card) => {
                  const isActive = activeSelectedSlot === card.slot;
                  const slotLabelVi = OUTFIT_SLOT_LABELS_VI[card.slot];
                  const isRemovable =
                    Boolean(onRemoveSlot) && REMOVABLE_SLOTS.has(card.slot);
                  const isOutOfStock = card.availableQty <= 0 || !card.inStock;

                  return (
                    <div
                      key={card.slot}
                      className="group relative flex items-center justify-end"
                    >
                      <div className="relative">
                        <button
                          type="button"
                          data-testid={`floating-slot-card-${card.slot}`}
                          aria-pressed={isActive}
                          aria-label={`Chọn khe ${slotLabelVi}: ${card.title}`}
                          title={`${slotLabelVi}: ${card.title}`}
                          onClick={() => onSelectFloatingSlot(card.slot)}
                          className={`relative block h-[50px] w-[50px] cursor-pointer overflow-hidden rounded-xl bg-[#FFFFFF] p-0.5 shadow-[0_12px_26px_-10px_rgba(0,0,0,0.82)] transition-all duration-200 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#FFFFFF] ${
                            isActive
                              ? 'scale-[1.05] border-2 border-[#FFFFFF] ring-2 ring-[#FFFFFF]/40'
                              : 'border border-[#FFFFFF]/55 hover:scale-[1.04] hover:border-[#FFFFFF]'
                          }`}
                        >
                          <SafeAtelierImage
                            src={card.imageUrl}
                            alt={card.title}
                            fallbackVariant="square"
                            fallbackLabel={slotLabelVi}
                            className="h-full w-full rounded-[8px] bg-[#FFFFFF]"
                            imgClassName="h-full w-full object-cover"
                          />
                          <span className="pointer-events-none absolute inset-x-0 bottom-0 truncate bg-[#111214]/82 px-1 py-0.5 text-center text-[7.5px] font-medium tracking-[0.04em] text-[#FFFFFF]">
                            {slotLabelVi}
                          </span>
                          {isOutOfStock ? (
                            <span
                              title="Tạm hết hàng"
                              className="pointer-events-none absolute top-1 left-1 h-2 w-2 rounded-full bg-[#C81E1E] ring-1 ring-[#111214]"
                            />
                          ) : null}
                        </button>

                        {isRemovable && onRemoveSlot ? (
                          <button
                            type="button"
                            data-testid={`floating-slot-remove-${card.slot}`}
                            aria-label={`Cởi bỏ ${slotLabelVi}`}
                            title={`Cởi bỏ ${slotLabelVi}`}
                            disabled={isBusy}
                            onClick={(event) => {
                              event.stopPropagation();
                              void onRemoveSlot(card.slot);
                            }}
                            className="absolute -top-1.5 -right-1.5 z-10 inline-flex h-4.5 w-4.5 cursor-pointer items-center justify-center rounded-full border border-[#FFFFFF]/60 bg-[#111214]/95 text-[10px] font-semibold leading-none text-[#FFFFFF] opacity-0 shadow-md transition-opacity duration-150 group-hover:opacity-100 hover:border-[#FFFFFF] hover:bg-[#C81E1E] focus:opacity-100 disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            ×
                          </button>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </aside>
            ) : null}
          </div>
        </div>
      </div>
      )}

      {/* 3b. Compact Corner Companion Tray (positioned in open center corridor above bottom dock so neither LeftWardrobeExplorer nor StudioCameraAndLightingDock overlaps it) */}
      {companionDockEntries.length > 0 ? (
        <aside
          data-testid="stage-corner-companion-dock"
          aria-label="Phụ kiện và đồ mang kèm bộ phối"
          className="pointer-events-auto absolute bottom-[164px] left-3.5 lg:left-[372px] z-20 flex max-w-[248px] flex-col gap-1.5"
        >
          {companionDockEntries.map(({ card, badgeVi }) => {
            const slotLabelVi = OUTFIT_SLOT_LABELS_VI[card.slot];
            const isActive = activeSelectedSlot === card.slot;
            return (
              <div
                key={card.slot}
                className={`group flex items-center gap-2 border bg-[#111214]/90 p-1.5 text-left text-[#FFFFFF] shadow-[0_12px_24px_-10px_rgba(0,0,0,0.85)] backdrop-blur-md transition-colors ${
                  isActive ? 'border-[#FFFFFF]' : 'border-[#FFFFFF]/28 hover:border-[#FFFFFF]/70'
                }`}
              >
                <button
                  type="button"
                  data-testid={`corner-dock-slot-${card.slot}`}
                  onClick={() => onSelectFloatingSlot(card.slot)}
                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
                >
                  <SafeAtelierImage
                    src={card.imageUrl}
                    alt={card.title}
                    fallbackVariant="square"
                    fallbackLabel={slotLabelVi}
                    className="h-10 w-10 shrink-0 overflow-hidden bg-[#F4F4F4]"
                    imgClassName="h-full w-full object-cover"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block text-[9px] font-semibold uppercase tracking-[0.12em] text-[#A1A1AA]">
                      {slotLabelVi}
                    </span>
                    <span
                      title={card.title}
                      className="block truncate text-[11px] font-medium text-[#FFFFFF]"
                    >
                      {card.title}
                    </span>
                    {badgeVi ? (
                      <span
                        data-testid={`corner-dock-badge-${card.slot}`}
                        className="mt-0.5 inline-block rounded-full border border-[#FFFFFF]/30 bg-[#27272A]/90 px-1.5 py-0.25 text-[8.5px] font-medium whitespace-nowrap text-[#E5E5E5]"
                      >
                        {badgeVi}
                      </span>
                    ) : null}
                  </span>
                </button>
                {onRemoveSlot ? (
                  <button
                    type="button"
                    aria-label={`Gỡ ${slotLabelVi}`}
                    disabled={isBusy}
                    onClick={() => void onRemoveSlot(card.slot)}
                    className="inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center text-xs text-[#E5E5E5]/75 hover:bg-[#C81E1E] hover:text-[#FFFFFF] disabled:opacity-40"
                  >
                    ×
                  </button>
                ) : null}
              </div>
            );
          })}
        </aside>
      ) : null}

      {/* 4. Non-Blocking Status Strips (Back Reference / Tier 2 Error / Auth Gate Notice) */}
      <div className="pointer-events-none absolute inset-x-0 bottom-[162px] z-20 flex flex-col items-center gap-1.5 px-4">
        {!is3DStageMode &&
        isUsingReferenceBackView &&
        isStageIdleAndLoaded &&
        !renderError &&
        !requiresLoginForTier2 ? (
          <div
            data-testid="back-view-reference-notice"
            className="pointer-events-auto inline-flex items-center gap-1.5 rounded-full border border-[#FFFFFF]/32 bg-[#111214]/92 px-3 py-1 text-[10.5px] text-[#E5E5E5]"
          >
            <span aria-hidden="true" className="text-[#FFFFFF]">
              ◎
            </span>
            <span>Đang xem góc sau tham khảo của người mẫu</span>
          </div>
        ) : null}

        {!isTier2Busy && renderState === 'TIER2_FAILED' && renderError ? (
          <div
            data-testid="tier2-render-error-strip"
            role="alert"
            className={`${styles.floatingGlassCard} pointer-events-auto flex w-full max-w-[420px] items-center justify-between gap-2.5 !rounded-xl border-[#FFFFFF]/45 px-3 py-1.5 text-[11px] text-[#FFFFFF]`}
          >
            <span className="min-w-0 truncate">{renderError}</span>
            {onRetryTier2Render ? (
              <button
                type="button"
                onClick={onRetryTier2Render}
                className="shrink-0 cursor-pointer rounded-full border border-[#FFFFFF]/70 bg-[#FFFFFF]/16 px-2.5 py-0.5 text-[10.5px] font-medium whitespace-nowrap text-[#FFFFFF] hover:bg-[#FFFFFF] hover:text-[#111111]"
              >
                Thử lại
              </button>
            ) : null}
          </div>
        ) : !isTier2Busy && requiresLoginForTier2 && authPromptNoticeVi ? (
          <div
            data-testid="tier2-auth-notice-strip"
            role="status"
            className={`${styles.floatingGlassCard} pointer-events-auto flex w-full max-w-[420px] items-center justify-between gap-2.5 !rounded-xl border-[#FFFFFF]/45 px-3 py-1.5 text-[11px] text-[#FFFFFF]`}
          >
            <span className="min-w-0 truncate">{authPromptNoticeVi}</span>
            {onRetryTier2Render ? (
              <button
                type="button"
                onClick={onRetryTier2Render}
                className="shrink-0 cursor-pointer rounded-full border border-[#FFFFFF]/70 bg-[#FFFFFF]/16 px-2.5 py-0.5 text-[10.5px] font-medium whitespace-nowrap text-[#FFFFFF] hover:bg-[#FFFFFF] hover:text-[#111111]"
              >
                Kết xuất AI
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}
