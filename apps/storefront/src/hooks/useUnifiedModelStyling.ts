'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Socket } from 'socket.io-client';
import {
  GenderAffinity,
  GenderSwitchMode,
  ModelComboRenderStatus,
  ModelGender,
  ModelRenderTier,
  ModelStylingComboUpdatedEventSchema,
  ModelStylingSocketEvents,
  OUTFIT_SLOT_LABELS_VI,
  OutfitOccasion,
  OutfitSlot,
  ResolveOutfitAction,
  deriveDefaultOutfitHotspots,
  type AccessoryOverlayLayerDto,
  type ModelOutfitComboDto,
  type OutfitHotspotPinDto,
  type OutfitSlotAssignmentDto,
  type StudioModelDto,
  type WardrobeCandidateDto,
} from '@atelier/contracts';
import { showAtelierToast } from '@/components/AtelierToastProvider';
import { useStorefrontAuthGate } from '@/components/auth/StorefrontAuthGateProvider';
import { getStoredSession } from '@/lib/api-client';
import { createStorefrontSocket } from '@/lib/realtime';
import {
  MODEL_STYLING_REPLAY_READY_EVENT,
  clearModelStylingDraftSnapshot,
  consumeModelStylingDraftSnapshot,
  consumePendingModelStylingIntentOnce,
  type ModelStylingReplayReadyDetail,
  type ModelStylingSnapshot,
} from '@/lib/auth-gate';
import {
  openQuickBagDrawer,
  openVirtualTryOnModal,
  refreshCartCount,
} from '@/lib/storefront-actions';
import { useModelStylingSavedOutfits } from '@/features/model-styling/hooks/useModelStylingSavedOutfits';
import { useModelStylingTier2Render } from '@/features/model-styling/hooks/useModelStylingTier2Render';
import {
  addOutfitBundleToCart,
  createCustomerSavedOutfit,
  fetchModelStylingBootstrap,
  fetchWardrobeCandidates,
  isModelStylingAbortError,
  isModelStylingApiError,
  recordModelStylingTelemetry,
  resolveModelStylingSlots,
  type StorefrontBrandOptionDto,
  type StorefrontLookbookPresetDto,
  type StorefrontModelStylingOccasionSummaryDto,
  type StorefrontResolveOutfitSlotsResponseDto,
  type StorefrontWardrobeCandidateDto,
  type StorefrontWardrobeCandidatesQuery,
  type StorefrontWardrobeSubCategory,
} from '@/features/model-styling/storefront-model-styling-api';
import {
  GENDER_BANNER_AUTO_HIDE_MS,
  INITIAL_SCAN_TRANSITION_STATE,
  LIGHTING_MOOD_OPTIONS,
  MAX_STYLING_HISTORY_STEPS,
  NON_GPU_OVERLAY_OR_COMPANION_SLOTS,
  SCAN_WIPE_SAFETY_TIMEOUT_MS,
  SCAN_ZONE_BOUNDS_PCT,
  applyModelStylingSnapshotSlotOverrides,
  buildAccessoryOverlayFromSlots,
  buildFabricInspectorItems,
  buildOpenTryOnOptionsFromSlots,
  buildOutfitTryOnPayload,
  buildSlotCardsFromResolvedProducts,
  buildSnapshotFromSlotsMap,
  buildStageOverlaysFromSlots,
  buildStylingHistorySnapshot,
  buildVirtualTryOnGarmentList,
  computeCheckedBundleSummary,
  createInitialStylingHistory,
  deriveBrandsFromPresets,
  diffChangedSlots,
  doesCurrentStateMatchSnapshot,
  filterPresetsByOccasion,
  getOrderedSlotCards,
  getTargetProductId,
  persistActiveStudioSnapshot,
  pushStylingHistorySnapshot,
  readPresetQueryFallbackFromUrl,
  resolveInitialBootstrapSelection,
  resolveScanTransitionMode,
  resolveStageImages,
  resolveTargetScanZone,
  scrollToModelStylingRoot,
  selectRecommendedExtraCandidates,
  slotsMapToAssignmentDto,
  snapshotSlotsToAssignmentDto,
  stepStylingHistoryRedo,
  stepStylingHistoryUndo,
  toggleSlotCardCheckedForCart,
  updateSlotCardSkuSelection,
  type AnchorProductMeta,
  type CameraFraming,
  type CheckedBundleSummary,
  type FabricInspectorItem,
  type GenderSwitchBannerState,
  type GenderSwitchControlValue,
  type LightingMoodOption,
  type LightingMoodPreset,
  type ModelStageSide,
  type OpenTryOnOptionsWithOutfit,
  type OutfitTryOnAccessoryItem,
  type OutfitTryOnPayload,
  type OutfitTryOnWearableItem,
  type PendingGenderConfirmState,
  type PendingGenderConfirmTargetProduct,
  type ScanContextMeta,
  type ScanStageVisualLayer,
  type ScanTransitionMode,
  type ScanTransitionPhase,
  type ScanTransitionState,
  type ScanZone,
  type StylingHistorySnapshot,
  type StylingHistoryState,
  type UndoVisualSnapshot,
  type UnifiedRenderState,
  type UnifiedSlotCardState,
  type UnifiedSlotsMap,
  type UnifiedVirtualTryOnGarmentItem,
  type UseUnifiedModelStylingOptions,
  type UseUnifiedModelStylingResult,
} from '@/features/model-styling/unified-model-styling-state';
import { usePredictiveImagePreloader } from '@/features/model-styling/usePredictiveImagePreloader';

export type { UseUnifiedModelStylingOptions, UseUnifiedModelStylingResult };

export function useUnifiedModelStyling(
  options: UseUnifiedModelStylingOptions = {},
): UseUnifiedModelStylingResult {
  const {
    initialPresetId = null,
    anchorProductId = null,
    anchorProductMeta = null,
    initialOccasion = 'ALL',
    onCartUpdated,
    onOpenVirtualTryOn,
  } = options;

  const {
    isAuthenticated,
    requireAuthForService,
    registerModelStylingSnapshotProvider,
    registerModelStylingReplayHandler,
  } = useStorefrontAuthGate();

  const { preloadImageUrl, scheduleHoverPreload, cancelHoverPreload } =
    usePredictiveImagePreloader();

  // Bootstrap & preset state
  const [isBootstrapping, setIsBootstrapping] = useState<boolean>(true);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);
  const [studioModels, setStudioModels] = useState<StudioModelDto[]>([]);
  const [presets, setPresets] = useState<StorefrontLookbookPresetDto[]>([]);
  const [occasions, setOccasions] = useState<
    StorefrontModelStylingOccasionSummaryDto[]
  >([]);
  const [brands, setBrands] = useState<StorefrontBrandOptionDto[]>([]);
  const [recommendedPool, setRecommendedPool] = useState<
    StorefrontWardrobeCandidateDto[]
  >([]);
  const [isLoadingRecommendedExtras, setIsLoadingRecommendedExtras] =
    useState<boolean>(false);
  const [selectedOccasion, setSelectedOccasion] = useState<
    OutfitOccasion | 'ALL'
  >(initialOccasion);
  const [activePreset, setActivePreset] =
    useState<StorefrontLookbookPresetDto | null>(null);
  const [isCustomizedFromPreset, setIsCustomizedFromPreset] =
    useState<boolean>(false);

  // Active stage & model state
  const [activeStudioModel, setActiveStudioModel] =
    useState<StudioModelDto | null>(null);
  const [genderSwitchMode, setGenderSwitchMode] = useState<GenderSwitchMode>(
    GenderSwitchMode.AUTO,
  );
  const [activeSide, setActiveSide] = useState<ModelStageSide>('FRONT');
  const [showHotspots, setShowHotspots] = useState<boolean>(true);
  const [slotsMap, setSlotsMap] = useState<UnifiedSlotsMap>({});
  const [comboHash, setComboHash] = useState<string | null>(null);
  const [comboRecord, setComboRecord] = useState<ModelOutfitComboDto | null>(
    null,
  );
  const [hotspots, setHotspots] = useState<OutfitHotspotPinDto[]>([]);
  const [accessoryOverlay, setAccessoryOverlay] =
    useState<AccessoryOverlayLayerDto | null>(null);
  const [stageOverlays, setStageOverlays] = useState<
    AccessoryOverlayLayerDto[]
  >([]);
  const [tier2ResultImageUrl, setTier2ResultImageUrl] = useState<string | null>(
    null,
  );

  // 3-Tier render & realtime job state
  const [isResolvingSlots, setIsResolvingSlots] = useState<boolean>(false);
  const [renderState, setRenderState] = useState<UnifiedRenderState>('IDLE');
  const [renderTier, setRenderTier] = useState<ModelRenderTier>(
    ModelRenderTier.TIER1_PREBAKED_CACHE,
  );
  const [activeRenderJobId, setActiveRenderJobId] = useState<string | null>(
    null,
  );
  const [queuePosition, setQueuePosition] = useState<number | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [requiresLoginForTier2, setRequiresLoginForTier2] =
    useState<boolean>(false);
  const [authPromptNoticeVi, setAuthPromptNoticeVi] = useState<string | null>(
    null,
  );

  // Gender switch UX state
  const [genderSwitchBanner, setGenderSwitchBanner] =
    useState<GenderSwitchBannerState | null>(null);
  const [pendingGenderConfirm, setPendingGenderConfirm] =
    useState<PendingGenderConfirmState | null>(null);

  // 15-step styling history, camera framing, lighting mood & 3-phase scan transition
  const [historyState, setHistoryState] = useState<StylingHistoryState>(() =>
    createInitialStylingHistory(),
  );
  const [cameraFraming, setCameraFraming] = useState<CameraFraming>('FULL');
  const [lightingMood, setLightingMood] =
    useState<LightingMoodPreset>('WARM_ATELIER');
  const [scanTransition, setScanTransition] = useState<ScanTransitionState>(
    INITIAL_SCAN_TRANSITION_STATE,
  );

  // Lifecycle & cancellation refs
  const bootstrapAbortRef = useRef<AbortController | null>(null);
  const resolveAbortRef = useRef<AbortController | null>(null);
  const tier2RequestAbortRef = useRef<AbortController | null>(null);
  const tier2DebounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const bannerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scanSafetyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scanSeqRef = useRef<number>(0);
  const pendingTier2ScanRef = useRef<ScanContextMeta | null>(null);
  const historyStateRef = useRef<StylingHistoryState>(historyState);
  const isMountedRef = useRef<boolean>(true);
  const undoVisualRef = useRef<UndoVisualSnapshot | null>(null);
  const socketRef = useRef<Socket | null>(null);
  const replayingPendingRef = useRef<boolean>(false);
  const onCartUpdatedRef = useRef(onCartUpdated);
  const onOpenVirtualTryOnRef = useRef(onOpenVirtualTryOn);

  useEffect(() => {
    onCartUpdatedRef.current = onCartUpdated;
    onOpenVirtualTryOnRef.current = onOpenVirtualTryOn;
  }, [onCartUpdated, onOpenVirtualTryOn]);

  // Derived view values
  const filteredPresets = useMemo(
    () => filterPresetsByOccasion(presets, selectedOccasion),
    [presets, selectedOccasion],
  );

  const activeModelGender: ModelGender =
    activeStudioModel?.gender ?? ModelGender.MALE;

  const genderSwitchControl: GenderSwitchControlValue =
    genderSwitchMode === GenderSwitchMode.AUTO ? 'AUTO' : activeModelGender;

  const slotCards = useMemo(() => getOrderedSlotCards(slotsMap), [slotsMap]);

  const checkedBundleSummary = useMemo(
    () => computeCheckedBundleSummary(slotsMap),
    [slotsMap],
  );

  const virtualTryOnGarments = useMemo(
    () => buildVirtualTryOnGarmentList(slotsMap),
    [slotsMap],
  );

  const fabricInspectorItems = useMemo(
    () => buildFabricInspectorItems(slotsMap),
    [slotsMap],
  );

  // Load a cached candidate pool once per studio model / gender for "✦ GỢI Ý THÊM CHO BẠN"
  const activeStudioModelIdForExtras = activeStudioModel?.id ?? null;
  useEffect(() => {
    if (isBootstrapping || !activeStudioModelIdForExtras) {
      return undefined;
    }

    const controller = new AbortController();
    setIsLoadingRecommendedExtras(true);

    void fetchWardrobeCandidates(
      {
        activeStudioModelId: activeStudioModelIdForExtras,
        activeModelGender,
        inStockOnly: true,
        limit: 24,
        page: 1,
      },
      controller.signal,
    )
      .then((res) => {
        if (controller.signal.aborted) return;
        setRecommendedPool(Array.isArray(res.items) ? res.items : []);
      })
      .catch(() => {
        // Fail-soft: preset resolvedProducts fallback remains available
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setIsLoadingRecommendedExtras(false);
        }
      });

    return () => {
      controller.abort();
    };
  }, [isBootstrapping, activeStudioModelIdForExtras, activeModelGender]);

  const recommendedExtras = useMemo(
    () =>
      selectRecommendedExtraCandidates({
        slotCards,
        recommendedPool,
        presets,
        activeModelGender,
      }),
    [activeModelGender, presets, recommendedPool, slotCards],
  );

  const { frontImageUrl: activeFrontImageUrl, backImageUrl: activeBackImageUrl } =
    useMemo(
      () =>
        resolveStageImages({
          comboRecord,
          tier2ResultImageUrl,
          activePreset,
          activeStudioModel,
          isCustomizedFromPreset,
        }),
      [
        comboRecord,
        tier2ResultImageUrl,
        activePreset,
        activeStudioModel,
        isCustomizedFromPreset,
      ],
    );

  // Always-fresh state refs for async & socket handlers (synced in effects)
  const latestRef = useRef({
    studioModels,
    presets,
    activePreset,
    activeStudioModel,
    genderSwitchMode,
    activeSide,
    slotsMap,
    comboHash,
    comboRecord,
    hotspots,
    accessoryOverlay,
    stageOverlays,
    tier2ResultImageUrl,
    activeFrontImageUrl,
    activeBackImageUrl,
    isCustomizedFromPreset,
    activeRenderJobId,
    isAuthenticated,
    isBootstrapping,
    initialPresetId,
    anchorProductId,
    anchorProductMeta,
    historyState,
    scanTransition,
  });

  useEffect(() => {
    latestRef.current = {
      studioModels,
      presets,
      activePreset,
      activeStudioModel,
      genderSwitchMode,
      activeSide,
      slotsMap,
      comboHash,
      comboRecord,
      hotspots,
      accessoryOverlay,
      stageOverlays,
      tier2ResultImageUrl,
      activeFrontImageUrl,
      activeBackImageUrl,
      isCustomizedFromPreset,
      activeRenderJobId,
      isAuthenticated,
      isBootstrapping,
      initialPresetId,
      anchorProductId,
      anchorProductMeta,
      historyState,
      scanTransition,
    };
  }, [
    studioModels,
    presets,
    activePreset,
    activeStudioModel,
    genderSwitchMode,
    activeSide,
    slotsMap,
    comboHash,
    comboRecord,
    hotspots,
    accessoryOverlay,
    stageOverlays,
    tier2ResultImageUrl,
    activeFrontImageUrl,
    activeBackImageUrl,
    isCustomizedFromPreset,
    activeRenderJobId,
    isAuthenticated,
    isBootstrapping,
    initialPresetId,
    anchorProductId,
    anchorProductMeta,
    historyState,
    scanTransition,
  ]);

  const canFlipToBack = Boolean(activeBackImageUrl);
  const activeStageImageUrl =
    activeSide === 'BACK' && activeBackImageUrl
      ? activeBackImageUrl
      : activeFrontImageUrl;

  // Sync active studio outfit snapshot for cross-modal VTON handoff
  useEffect(() => {
    if (Object.keys(slotsMap).length > 0) {
      persistActiveStudioSnapshot(slotsMap);
    }
  }, [slotsMap]);

  // Register live ModelStylingSnapshot provider for DWELL_TIMEOUT auto-save
  useEffect(() => {
    return registerModelStylingSnapshotProvider(() => {
      const cur = latestRef.current;
      if (
        Object.keys(cur.slotsMap).length === 0 &&
        !cur.activeStudioModel?.id
      ) {
        return null;
      }
      return buildSnapshotFromSlotsMap({
        activePresetId: cur.activePreset?.id ?? null,
        activeStudioModelId: cur.activeStudioModel?.id ?? null,
        activeModelGender: cur.activeStudioModel?.gender ?? ModelGender.MALE,
        genderSwitchMode: cur.genderSwitchMode,
        viewSide: cur.activeSide,
        slotsMap: cur.slotsMap,
      });
    });
  }, [registerModelStylingSnapshotProvider]);

  // ==========================================================================
  // Cancellation & Timer Cleanup Helpers
  // ==========================================================================

  const cancelPendingTier2Work = useCallback(() => {
    if (tier2DebounceTimerRef.current !== null) {
      clearTimeout(tier2DebounceTimerRef.current);
      tier2DebounceTimerRef.current = null;
    }
    if (tier2RequestAbortRef.current) {
      tier2RequestAbortRef.current.abort();
      tier2RequestAbortRef.current = null;
    }
    setActiveRenderJobId(null);
    setQueuePosition(null);
  }, []);

  const clearBannerTimer = useCallback(() => {
    if (bannerTimerRef.current !== null) {
      clearTimeout(bannerTimerRef.current);
      bannerTimerRef.current = null;
    }
  }, []);

  const dismissGenderSwitchBanner = useCallback(() => {
    clearBannerTimer();
    setGenderSwitchBanner(null);
  }, [clearBannerTimer]);

  const showGenderSwitchBannerTimed = useCallback(
    (banner: GenderSwitchBannerState) => {
      clearBannerTimer();
      setGenderSwitchBanner(banner);
      bannerTimerRef.current = setTimeout(() => {
        setGenderSwitchBanner(null);
        bannerTimerRef.current = null;
      }, GENDER_BANNER_AUTO_HIDE_MS);
    },
    [clearBannerTimer],
  );

  // Global mount/unmount lifecycle & timer cleanup
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      bootstrapAbortRef.current?.abort();
      resolveAbortRef.current?.abort();
      tier2RequestAbortRef.current?.abort();
      if (tier2DebounceTimerRef.current !== null) {
        clearTimeout(tier2DebounceTimerRef.current);
        tier2DebounceTimerRef.current = null;
      }
      if (bannerTimerRef.current !== null) {
        clearTimeout(bannerTimerRef.current);
        bannerTimerRef.current = null;
      }
      if (scanSafetyTimerRef.current !== null) {
        clearTimeout(scanSafetyTimerRef.current);
        scanSafetyTimerRef.current = null;
      }
    };
  }, []);

  // ==========================================================================
  // 15-Step History & 3-Phase Zero-Blink Scan Transition Machine Helpers
  // ==========================================================================

  const commitHistoryReset = useCallback(
    (snapshot: StylingHistorySnapshot | null) => {
      const next = createInitialStylingHistory(snapshot);
      historyStateRef.current = next;
      setHistoryState(next);
    },
    [],
  );

  const commitHistoryPush = useCallback((snapshot: StylingHistorySnapshot) => {
    setHistoryState((prev) => {
      const next = pushStylingHistorySnapshot(
        prev,
        snapshot,
        MAX_STYLING_HISTORY_STEPS,
      );
      historyStateRef.current = next;
      return next;
    });
  }, []);

  const clearScanSafetyTimer = useCallback(() => {
    if (scanSafetyTimerRef.current !== null) {
      clearTimeout(scanSafetyTimerRef.current);
      scanSafetyTimerRef.current = null;
    }
  }, []);

  const captureCurrentVisualLayer = useCallback((): ScanStageVisualLayer => {
    const cur = latestRef.current;
    if (
      (cur.scanTransition.phase === 'CARD_SWEEP' ||
        cur.scanTransition.phase === 'AWAITING_AI_LASER_LOOP') &&
      cur.scanTransition.previousLayer
    ) {
      return cur.scanTransition.previousLayer;
    }
    return {
      frontImageUrl: cur.activeFrontImageUrl,
      backImageUrl: cur.activeBackImageUrl,
      studioModelId: cur.activeStudioModel?.id ?? null,
      modelGender: cur.activeStudioModel?.gender ?? ModelGender.MALE,
      accessoryOverlay: cur.accessoryOverlay,
      stageOverlays: cur.stageOverlays,
    };
  }, []);

  const resetScanTransitionToIdle = useCallback(
    (expectedSeq?: number) => {
      if (
        typeof expectedSeq === 'number' &&
        scanSeqRef.current !== expectedSeq
      ) {
        return;
      }
      clearScanSafetyTimer();
      scanSeqRef.current += 1;
      const nextSeq = scanSeqRef.current;
      pendingTier2ScanRef.current = null;
      setScanTransition((prev) => ({
        ...prev,
        phase: 'IDLE',
        previousLayer: null,
        incomingLayer: null,
        scanningCardProductId: null,
        scanningLabelVi: null,
        transitionSeq: nextSeq,
      }));
    },
    [clearScanSafetyTimer],
  );

  const completeScanTransition = useCallback(
    (seq?: number) => {
      setScanTransition((prev) => {
        if (typeof seq === 'number' && seq !== prev.transitionSeq) {
          return prev;
        }
        clearScanSafetyTimer();
        if (prev.phase === 'IDLE') {
          return prev;
        }
        return {
          ...prev,
          phase: 'IDLE',
          previousLayer: null,
          incomingLayer: null,
          scanningCardProductId: null,
          scanningLabelVi: null,
        };
      });
    },
    [clearScanSafetyTimer],
  );

  const beginCardSweepScan = useCallback(
    (params: {
      targetScanZone: ScanZone;
      scanningCardProductId?: string | null;
      scanningLabelVi?: string | null;
      transitionMode?: ScanTransitionMode;
      actionKind: ScanContextMeta['actionKind'];
      previousLayerOverride?: ScanStageVisualLayer | null;
    }): ScanContextMeta => {
      clearScanSafetyTimer();
      pendingTier2ScanRef.current = null;
      scanSeqRef.current += 1;
      const seq = scanSeqRef.current;
      const previousLayer =
        params.previousLayerOverride ?? captureCurrentVisualLayer();
      const transitionMode = params.transitionMode ?? 'VERTICAL_MASK_WIPE';
      const meta: ScanContextMeta = {
        seq,
        previousLayer,
        targetScanZone: params.targetScanZone,
        transitionMode,
        scanningCardProductId: params.scanningCardProductId ?? null,
        scanningLabelVi: params.scanningLabelVi ?? null,
        actionKind: params.actionKind,
      };
      setScanTransition({
        phase: 'CARD_SWEEP',
        transitionMode,
        targetScanZone: params.targetScanZone,
        scanningCardProductId: meta.scanningCardProductId,
        scanningLabelVi: meta.scanningLabelVi,
        previousLayer,
        incomingLayer: null,
        transitionSeq: seq,
      });
      return meta;
    },
    [captureCurrentVisualLayer, clearScanSafetyTimer],
  );

  const enterAwaitingAiLaserLoop = useCallback(
    (meta: ScanContextMeta) => {
      clearScanSafetyTimer();
      scanSeqRef.current = meta.seq;
      pendingTier2ScanRef.current = meta;
      setScanTransition({
        phase: 'AWAITING_AI_LASER_LOOP',
        transitionMode: meta.transitionMode,
        targetScanZone: meta.targetScanZone,
        scanningCardProductId: meta.scanningCardProductId,
        scanningLabelVi: meta.scanningLabelVi,
        previousLayer: meta.previousLayer,
        incomingLayer: null,
        transitionSeq: meta.seq,
      });
    },
    [clearScanSafetyTimer],
  );

  const enterWipingReveal = useCallback(
    (params: {
      seq: number;
      transitionMode: ScanTransitionMode;
      targetScanZone: ScanZone;
      scanningCardProductId?: string | null;
      scanningLabelVi?: string | null;
      previousLayer: ScanStageVisualLayer;
      incomingLayer: ScanStageVisualLayer;
    }) => {
      clearScanSafetyTimer();
      pendingTier2ScanRef.current = null;
      setScanTransition({
        phase: 'WIPING_REVEAL',
        transitionMode: params.transitionMode,
        targetScanZone: params.targetScanZone,
        scanningCardProductId: params.scanningCardProductId ?? null,
        scanningLabelVi: params.scanningLabelVi ?? null,
        previousLayer: params.previousLayer,
        incomingLayer: params.incomingLayer,
        transitionSeq: params.seq,
      });
      scanSafetyTimerRef.current = setTimeout(() => {
        scanSafetyTimerRef.current = null;
        setScanTransition((prev) => {
          if (prev.transitionSeq !== params.seq || prev.phase === 'IDLE') {
            return prev;
          }
          return {
            ...prev,
            phase: 'IDLE',
            previousLayer: null,
            incomingLayer: null,
            scanningCardProductId: null,
            scanningLabelVi: null,
          };
        });
      }, SCAN_WIPE_SAFETY_TIMEOUT_MS);
    },
    [clearScanSafetyTimer],
  );

  // ==========================================================================

  const {
    applyRenderJobUpdate,
    triggerTier2OnDemandRender,
    retryTier2Render,
  } = useModelStylingTier2Render({
    isAuthenticated,
    activeRenderJobId,
    latestRef,
    isMountedRef,
    scanSeqRef,
    pendingTier2ScanRef,
    tier2RequestAbortRef,
    tier2DebounceTimerRef,
    setRenderTier,
    setQueuePosition,
    setActiveRenderJobId,
    setTier2ResultImageUrl,
    setComboRecord,
    setHotspots,
    setAccessoryOverlay,
    setStageOverlays,
    setSlotsMap,
    setRenderState,
    setRenderError,
    setRequiresLoginForTier2,
    setAuthPromptNoticeVi,
    cancelPendingTier2Work,
    captureCurrentVisualLayer,
    commitHistoryPush,
    enterAwaitingAiLaserLoop,
    enterWipingReveal,
    preloadImageUrl,
    resetScanTransitionToIdle,
    requireAuthForService,
  });

  // Socket.io Authenticated Realtime Listener (`model-styling:combo-updated`)
  // ==========================================================================

  useEffect(() => {
    if (!isAuthenticated || typeof window === 'undefined') {
      if (socketRef.current) {
        socketRef.current.disconnect();
        socketRef.current = null;
      }
      return undefined;
    }

    const session = getStoredSession();
    if (!session?.accessToken) {
      return undefined;
    }

    const socket = createStorefrontSocket({
      reconnectionAttempts: 5,
      timeout: 6000,
    });
    socketRef.current = socket;

    const handleComboUpdated = (rawPayload: unknown) => {
      const parsed = ModelStylingComboUpdatedEventSchema.safeParse(rawPayload);
      if (parsed.success) {
        applyRenderJobUpdate(parsed.data);
        return;
      }
      if (
        rawPayload &&
        typeof rawPayload === 'object' &&
        'status' in rawPayload &&
        typeof (rawPayload as { status?: unknown }).status === 'string'
      ) {
        const fallback = rawPayload as {
          jobId?: string | null;
          comboHash?: string | null;
          status: ModelComboRenderStatus;
          renderTier?: ModelRenderTier;
          queuePosition?: number | null;
          resultImageUrl?: string | null;
          comboRecord?: ModelOutfitComboDto | null;
          accessoryOverlay?: AccessoryOverlayLayerDto | null;
          stageOverlays?: AccessoryOverlayLayerDto[];
          errorMessage?: string | null;
        };
        applyRenderJobUpdate(fallback);
      }
    };

    socket.on(ModelStylingSocketEvents.COMBO_UPDATED, handleComboUpdated);

    return () => {
      socket.off(ModelStylingSocketEvents.COMBO_UPDATED, handleComboUpdated);
      socket.disconnect();
      if (socketRef.current === socket) {
        socketRef.current = null;
      }
    };
  }, [isAuthenticated, applyRenderJobUpdate]);

  // ==========================================================================

  // Apply Preset Hydration Helper (Tier 1 instant)
  // ==========================================================================

  const hydrateFromPreset = useCallback(
    (
      preset: StorefrontLookbookPresetDto,
      modelsList: readonly StudioModelDto[],
      previousSlots?: UnifiedSlotsMap | null,
      opts?: { historyMode?: 'RESET' | 'PUSH' | 'NONE' },
    ): {
      matchedModel: StudioModelDto | null;
      hydratedSlots: UnifiedSlotsMap;
      overlay: AccessoryOverlayLayerDto | null;
      stageOverlays: AccessoryOverlayLayerDto[];
      resolvedHotspots: OutfitHotspotPinDto[];
      comboRecord: ModelOutfitComboDto;
      frontImageUrl: string | null;
      backImageUrl: string | null;
    } => {
      cancelPendingTier2Work();
      setPendingGenderConfirm(null);

      const matchedModel =
        modelsList.find((m) => m.id === preset.studioModelId) ??
        preset.studioModel ??
        modelsList.find(
          (m) => m.gender === (preset.modelGender ?? ModelGender.MALE),
        ) ??
        modelsList[0] ??
        null;

      const hydratedSlots = buildSlotCardsFromResolvedProducts(
        preset.resolvedProducts ?? [],
        previousSlots ?? null,
      );

      const resolvedStageOverlays = buildStageOverlaysFromSlots(
        matchedModel,
        hydratedSlots,
        preset.stageOverlays,
      );
      const overlay =
        preset.accessoryOverlay ??
        buildAccessoryOverlayFromSlots(
          matchedModel,
          hydratedSlots,
          resolvedStageOverlays,
        );
      const resolvedHotspots =
        preset.hotspots && preset.hotspots.length > 0
          ? preset.hotspots
          : matchedModel
            ? deriveDefaultOutfitHotspots({
                studioModel: matchedModel,
                slots: preset.slots,
                resolvedProducts: preset.resolvedProducts ?? [],
              })
            : [];

      const nextComboRecord: ModelOutfitComboDto = {
        id: preset.id,
        comboHash: preset.comboHash,
        studioModelId: preset.studioModelId,
        topProductId: preset.slots.topProductId ?? null,
        bottomProductId: preset.slots.bottomProductId ?? null,
        onePieceProductId: preset.slots.onePieceProductId ?? null,
        outerwearProductId: preset.slots.outerwearProductId ?? null,
        frontImageUrl: preset.heroImageUrl || preset.frontImageUrl || '',
        backImageUrl: preset.backImageUrl ?? null,
        hotspots: resolvedHotspots,
        renderSource: 'STUDIO_PHOTO',
        hitCount: 0,
        isVerified: true,
      };

      const resolvedImages = resolveStageImages({
        comboRecord: nextComboRecord,
        tier2ResultImageUrl: null,
        activePreset: preset,
        activeStudioModel: matchedModel,
        isCustomizedFromPreset: false,
      });

      setActivePreset(preset);
      setIsCustomizedFromPreset(false);
      setActiveStudioModel(matchedModel);
      setSlotsMap(hydratedSlots);
      setComboHash(preset.comboHash);
      setComboRecord(nextComboRecord);
      setHotspots(resolvedHotspots);
      setAccessoryOverlay(overlay);
      setStageOverlays(resolvedStageOverlays);
      setTier2ResultImageUrl(null);
      setActiveSide('FRONT');
      setRenderTier(ModelRenderTier.TIER1_PREBAKED_CACHE);
      setRenderState('TIER1_READY');
      setRenderError(null);
      setRequiresLoginForTier2(false);
      setAuthPromptNoticeVi(null);

      const historyMode = opts?.historyMode ?? 'PUSH';
      if (historyMode !== 'NONE') {
        const snapshot = buildStylingHistorySnapshot({
          studioModel: matchedModel,
          genderSwitchMode: latestRef.current.genderSwitchMode,
          activePresetId: preset.id,
          isCustomizedFromPreset: false,
          comboHash: preset.comboHash,
          comboRecord: nextComboRecord,
          slotsMap: hydratedSlots,
          hotspots: resolvedHotspots,
          accessoryOverlay: overlay,
          stageOverlays: resolvedStageOverlays,
          tier2ResultImageUrl: null,
          frontImageUrl: resolvedImages.frontImageUrl,
          backImageUrl: resolvedImages.backImageUrl,
        });
        if (historyMode === 'RESET') {
          commitHistoryReset(snapshot);
        } else {
          commitHistoryPush(snapshot);
        }
      }

      return {
        matchedModel,
        hydratedSlots,
        overlay,
        stageOverlays: resolvedStageOverlays,
        resolvedHotspots,
        comboRecord: nextComboRecord,
        frontImageUrl: resolvedImages.frontImageUrl,
        backImageUrl: resolvedImages.backImageUrl,
      };
    },
    [cancelPendingTier2Work, commitHistoryPush, commitHistoryReset],
  );

  // ==========================================================================
  // Apply `resolve-slots` Response (Handles Tier 1, Tier 2, Tier 3, Gender UX)
  // ==========================================================================

  const applyResolveSlotsResponse = useCallback(
    (
      response: StorefrontResolveOutfitSlotsResponseDto,
      context: {
        action: ResolveOutfitAction;
        targetSlot?: OutfitSlot;
        targetProduct?: PendingGenderConfirmTargetProduct;
        previousVisual: UndoVisualSnapshot;
        markCustomized: boolean;
        modelsOverride?: readonly StudioModelDto[];
        scanContext?: ScanContextMeta;
      },
    ) => {
      const modelsList = context.modelsOverride ?? latestRef.current.studioModels;

      if (!response.applied && response.requiresGenderConfirm && response.suggestedGender) {
        if (context.scanContext) {
          resetScanTransitionToIdle(context.scanContext.seq);
        }
        setPendingGenderConfirm(null);
        return;
      }

      setPendingGenderConfirm(null);

      const nextModel =
        modelsList.find((m) => m.id === response.activeStudioModelId) ??
        modelsList.find((m) => m.gender === response.activeModelGender) ??
        latestRef.current.activeStudioModel;

      const nextSlotsMap = buildSlotCardsFromResolvedProducts(
        response.resolvedProducts ?? [],
        context.previousVisual.slotsMap,
      );

      const resolvedHotspots =
        response.hotspots && response.hotspots.length > 0
          ? response.hotspots
          : nextModel
            ? deriveDefaultOutfitHotspots({
                studioModel: nextModel,
                slots: response.slots,
                resolvedProducts: response.resolvedProducts ?? [],
              })
            : [];

      const nextStageOverlays = buildStageOverlaysFromSlots(
        nextModel ?? null,
        nextSlotsMap,
        response.stageOverlays,
      );
      const nextOverlay =
        response.accessoryOverlay !== undefined
          ? response.accessoryOverlay
          : buildAccessoryOverlayFromSlots(
              nextModel ?? null,
              nextSlotsMap,
              nextStageOverlays,
            );

      const prevModelInfo = context.previousVisual.activeStudioModel
        ? {
            studioModelId: context.previousVisual.activeStudioModel.id,
            modelGender: context.previousVisual.activeStudioModel.gender,
          }
        : context.scanContext
          ? {
              studioModelId: context.scanContext.previousLayer.studioModelId,
              modelGender: context.scanContext.previousLayer.modelGender,
            }
          : null;
      const nextModelInfo = nextModel
        ? { studioModelId: nextModel.id, modelGender: nextModel.gender }
        : {
            studioModelId: response.activeStudioModelId ?? null,
            modelGender: response.activeModelGender,
          };

      const transitionMode = resolveScanTransitionMode(
        prevModelInfo,
        nextModelInfo,
      );
      const instantSwapTransitionMode = resolveScanTransitionMode(
        prevModelInfo,
        nextModelInfo,
        { isInstantCacheSwap: true },
      );

      const isAccessoryOnlyTier3 =
        response.renderTier === ModelRenderTier.TIER3_ACCESSORY_COMPOSITE ||
        (Boolean(
          context.targetSlot &&
            NON_GPU_OVERLAY_OR_COMPANION_SLOTS.has(context.targetSlot),
        ) &&
          !response.autoSwitchedGender);

      const changedSlots = diffChangedSlots(
        context.previousVisual.slotsMap,
        nextSlotsMap,
      );

      const effectiveScanZone: ScanZone =
        transitionMode === 'MODEL_GENDER_CROSS_GLIDE' ||
        context.scanContext?.actionKind === 'PRESET' ||
        context.scanContext?.actionKind === 'SWITCH_MODEL'
          ? 'FULL_BODY'
          : isAccessoryOnlyTier3
            ? 'ACCESSORY_SPOT'
            : resolveTargetScanZone({
                action: context.scanContext?.actionKind,
                changedSlots,
                targetSlot: context.targetSlot,
              });

      const commitPreloadedTier1OrTier3 = (opts: {
        preloadUrl: string | null | undefined;
        effectiveComboRecord: ModelOutfitComboDto | null;
        nextTier2Url: string | null;
        resolvedTier: ModelRenderTier;
        wipeMode: ScanTransitionMode;
        wipeZone: ScanZone;
        clearAuthPrompt?: boolean;
        resetSideWhenNoBack?: boolean;
        showSwitchBanner?: boolean;
      }) => {
        const scanCtx = context.scanContext;
        void preloadImageUrl(opts.preloadUrl).then(() => {
          if (!isMountedRef.current) return;
          if (scanCtx && scanSeqRef.current !== scanCtx.seq) return;

          setActiveStudioModel(nextModel ?? null);
          setGenderSwitchMode(response.genderSwitchMode);
          setSlotsMap(nextSlotsMap);
          setComboHash(response.comboHash);
          setIsCustomizedFromPreset(context.markCustomized);
          setHotspots(resolvedHotspots);
          setAccessoryOverlay(nextOverlay);
          setStageOverlays(nextStageOverlays);

          if (opts.showSwitchBanner && response.autoSwitchedGender && response.switchNoticeVi) {
            undoVisualRef.current = context.previousVisual;
            showGenderSwitchBannerTimed({
              switchNoticeVi: response.switchNoticeVi,
              targetGender: response.activeModelGender,
              undoSnapshot: response.undoSnapshot ?? null,
            });
          }

          if (isAccessoryOnlyTier3) {
            if (response.comboRecord) setComboRecord(response.comboRecord);
          } else {
            setComboRecord(opts.effectiveComboRecord);
            setTier2ResultImageUrl(opts.nextTier2Url);
          }
          setRenderTier(opts.resolvedTier);
          setRenderState('TIER1_READY');
          setRenderError(null);
          if (isAccessoryOnlyTier3 || opts.clearAuthPrompt) {
            setRequiresLoginForTier2(false);
          }
          if (opts.clearAuthPrompt) {
            setAuthPromptNoticeVi(null);
          }
          if (opts.resetSideWhenNoBack && !response.comboRecord?.backImageUrl) {
            setActiveSide('FRONT');
          }

          const nextImages = resolveStageImages({
            comboRecord: opts.effectiveComboRecord,
            tier2ResultImageUrl: opts.nextTier2Url,
            activePreset: latestRef.current.activePreset,
            activeStudioModel: nextModel ?? null,
            isCustomizedFromPreset: context.markCustomized,
          });

          commitHistoryPush(
            buildStylingHistorySnapshot({
              studioModel: nextModel ?? null,
              genderSwitchMode: response.genderSwitchMode,
              activePresetId: latestRef.current.activePreset?.id ?? null,
              isCustomizedFromPreset: context.markCustomized,
              comboHash: response.comboHash,
              comboRecord: opts.effectiveComboRecord,
              slotsMap: nextSlotsMap,
              hotspots: resolvedHotspots,
              accessoryOverlay: nextOverlay,
              stageOverlays: nextStageOverlays,
              tier2ResultImageUrl: opts.nextTier2Url,
              frontImageUrl: nextImages.frontImageUrl,
              backImageUrl: nextImages.backImageUrl,
            }),
          );

          if (scanCtx && scanCtx.previousLayer.frontImageUrl) {
            enterWipingReveal({
              seq: scanCtx.seq,
              transitionMode: opts.wipeMode,
              targetScanZone: opts.wipeZone,
              scanningCardProductId: scanCtx.scanningCardProductId,
              scanningLabelVi: scanCtx.scanningLabelVi,
              previousLayer: scanCtx.previousLayer,
              incomingLayer: {
                frontImageUrl: nextImages.frontImageUrl,
                backImageUrl: nextImages.backImageUrl,
                studioModelId: nextModel?.id ?? null,
                modelGender: nextModel?.gender ?? ModelGender.MALE,
                accessoryOverlay: nextOverlay,
                stageOverlays: nextStageOverlays,
              },
            });
          } else if (scanCtx) {
            resetScanTransitionToIdle(scanCtx.seq);
          }
        });
      };

      if (isAccessoryOnlyTier3) {
        const targetOverlay = context.targetSlot
          ? nextStageOverlays.find((ov) => ov.slot === context.targetSlot)
          : null;
        commitPreloadedTier1OrTier3({
          preloadUrl:
            targetOverlay?.accessoryCutoutUrl ??
            nextOverlay?.accessoryCutoutUrl ??
            null,
          effectiveComboRecord: response.comboRecord ?? latestRef.current.comboRecord,
          nextTier2Url: latestRef.current.tier2ResultImageUrl,
          resolvedTier: ModelRenderTier.TIER3_ACCESSORY_COMPOSITE,
          wipeMode: 'SMOOTH_GARMENT_DISSOLVE',
          wipeZone: effectiveScanZone,
        });
        return;
      }

      if (response.cacheHit && response.comboRecord) {
        cancelPendingTier2Work();
        const nextImages = resolveStageImages({
          comboRecord: response.comboRecord,
          tier2ResultImageUrl: null,
          activePreset: latestRef.current.activePreset,
          activeStudioModel: nextModel ?? null,
          isCustomizedFromPreset: context.markCustomized,
        });
        commitPreloadedTier1OrTier3({
          preloadUrl: nextImages.frontImageUrl,
          effectiveComboRecord: response.comboRecord,
          nextTier2Url: null,
          resolvedTier: response.renderTier ?? ModelRenderTier.TIER1_PREBAKED_CACHE,
          wipeMode: instantSwapTransitionMode,
          wipeZone: effectiveScanZone,
          clearAuthPrompt: true,
          resetSideWhenNoBack: true,
          showSwitchBanner: true,
        });
        return;
      }

      if (!response.cacheHit && response.requiresOnDemandRender !== false) {
        setActiveStudioModel(nextModel ?? null);
        setGenderSwitchMode(response.genderSwitchMode);
        setSlotsMap(nextSlotsMap);
        setComboHash(response.comboHash);
        setIsCustomizedFromPreset(context.markCustomized);
        setHotspots(resolvedHotspots);
        setAccessoryOverlay(nextOverlay);
        setStageOverlays(nextStageOverlays);

        if (response.autoSwitchedGender && response.switchNoticeVi) {
          undoVisualRef.current = context.previousVisual;
          showGenderSwitchBannerTimed({
            switchNoticeVi: response.switchNoticeVi,
            targetGender: response.activeModelGender,
            undoSnapshot: response.undoSnapshot ?? null,
          });
        }

        if (response.comboRecord) {
          setComboRecord(response.comboRecord);
        }
        setActiveSide('FRONT');

        const tier2ScanMeta: ScanContextMeta = context.scanContext
          ? {
              ...context.scanContext,
              transitionMode,
              targetScanZone: effectiveScanZone,
            }
          : {
              seq: ++scanSeqRef.current,
              previousLayer: captureCurrentVisualLayer(),
              targetScanZone: effectiveScanZone,
              transitionMode,
              scanningCardProductId: context.targetProduct
                ? getTargetProductId(context.targetProduct) || null
                : null,
              scanningLabelVi:
                context.targetProduct?.title?.trim() ||
                (context.targetSlot
                  ? OUTFIT_SLOT_LABELS_VI[context.targetSlot]
                  : 'Bộ phối AI'),
              actionKind: 'SELECT_GARMENT',
            };

        triggerTier2OnDemandRender({
          studioModelId:
            response.targetStudioModelId || response.activeStudioModelId,
          modelGender: response.activeModelGender,
          genderSwitchMode: response.genderSwitchMode,
          slots: response.slots,
          comboHash: response.comboHash,
          slotsMapOverride: nextSlotsMap,
          activeModelLabel: nextModel?.statsLabelVi,
          scanMeta: tier2ScanMeta,
        });
        return;
      }

      cancelPendingTier2Work();
      const nextImages = resolveStageImages({
        comboRecord: response.comboRecord ?? null,
        tier2ResultImageUrl: null,
        activePreset: latestRef.current.activePreset,
        activeStudioModel: nextModel ?? null,
        isCustomizedFromPreset: context.markCustomized,
      });
      commitPreloadedTier1OrTier3({
        preloadUrl: nextImages.frontImageUrl,
        effectiveComboRecord: response.comboRecord ?? null,
        nextTier2Url: null,
        resolvedTier: response.renderTier ?? ModelRenderTier.TIER1_PREBAKED_CACHE,
        wipeMode: instantSwapTransitionMode,
        wipeZone: effectiveScanZone,
        showSwitchBanner: true,
      });
    },
    [
      cancelPendingTier2Work,
      captureCurrentVisualLayer,
      commitHistoryPush,
      enterWipingReveal,
      preloadImageUrl,
      resetScanTransitionToIdle,
      showGenderSwitchBannerTimed,
      triggerTier2OnDemandRender,
    ],
  );

  // Execute `resolve-slots` with AbortController race-condition guard
  // ==========================================================================

  const executeResolveSlots = useCallback(
    async (
      payload: Parameters<typeof resolveModelStylingSlots>[0],
      context: {
        targetSlot?: OutfitSlot;
        targetProduct?: PendingGenderConfirmTargetProduct;
        markCustomized: boolean;
        modelsOverride?: readonly StudioModelDto[];
        scanContext?: ScanContextMeta;
      },
    ): Promise<StorefrontResolveOutfitSlotsResponseDto | null> => {
      resolveAbortRef.current?.abort();
      const controller = new AbortController();
      resolveAbortRef.current = controller;

      const previousVisual: UndoVisualSnapshot = {
        comboHash: latestRef.current.comboHash,
        activeStudioModel: latestRef.current.activeStudioModel,
        genderSwitchMode: latestRef.current.genderSwitchMode,
        slotsMap: latestRef.current.slotsMap,
        comboRecord: latestRef.current.comboRecord,
        hotspots: latestRef.current.hotspots,
        accessoryOverlay: latestRef.current.accessoryOverlay,
        stageOverlays: latestRef.current.stageOverlays,
        tier2ResultImageUrl: latestRef.current.tier2ResultImageUrl,
        activePreset: latestRef.current.activePreset,
        isCustomizedFromPreset: latestRef.current.isCustomizedFromPreset,
      };

      setIsResolvingSlots(true);
      try {
        const res = await resolveModelStylingSlots(payload, controller.signal);
        if (controller.signal.aborted) {
          return null;
        }
        applyResolveSlotsResponse(res, {
          action: payload.action,
          targetSlot: context.targetSlot,
          targetProduct: context.targetProduct,
          previousVisual,
          markCustomized: context.markCustomized,
          modelsOverride: context.modelsOverride,
          scanContext: context.scanContext,
        });
        return res;
      } catch (err) {
        if (controller.signal.aborted || isModelStylingAbortError(err)) {
          return null;
        }
        if (context.scanContext) {
          resetScanTransitionToIdle(context.scanContext.seq);
        }
        setRenderError(
          isModelStylingApiError(err)
            ? err.message
            : 'Không thể cập nhật tổ hợp trang phục trên người mẫu.',
        );
        return null;
      } finally {
        if (resolveAbortRef.current === controller) {
          setIsResolvingSlots(false);
        }
      }
    },
    [applyResolveSlotsResponse, resetScanTransitionToIdle],
  );

  // ==========================================================================
  // Bootstrap Loader
  // ==========================================================================

  const loadBootstrap = useCallback(async () => {
    bootstrapAbortRef.current?.abort();
    const controller = new AbortController();
    bootstrapAbortRef.current = controller;

    setIsBootstrapping(true);
    setBootstrapError(null);

    try {
      const data = await fetchModelStylingBootstrap(undefined, controller.signal);
      if (controller.signal.aborted) return;

      setStudioModels(data.studioModels);
      setPresets(data.presets);
      setOccasions(data.occasions);
      const nextBrands =
        Array.isArray(data.brands) && data.brands.length > 0
          ? data.brands
          : deriveBrandsFromPresets(data.presets);
      setBrands(nextBrands);

      const effectivePresetId =
        latestRef.current.initialPresetId ?? readPresetQueryFallbackFromUrl();
      const initial = resolveInitialBootstrapSelection({
        studioModels: data.studioModels,
        presets: data.presets,
        initialPresetId: effectivePresetId,
        anchorProductId: latestRef.current.anchorProductId,
        anchorProductMeta: latestRef.current.anchorProductMeta,
      });

      if (initial.selectedPreset) {
        hydrateFromPreset(initial.selectedPreset, data.studioModels, null, {
          historyMode: 'RESET',
        });
      } else if (initial.selectedStudioModel) {
        setActiveStudioModel(initial.selectedStudioModel);
        setRenderState('IDLE');
        commitHistoryReset(
          buildStylingHistorySnapshot({
            studioModel: initial.selectedStudioModel,
            genderSwitchMode: GenderSwitchMode.AUTO,
            activePresetId: null,
            isCustomizedFromPreset: false,
            comboHash: null,
            comboRecord: null,
            slotsMap: {},
            hotspots: [],
            accessoryOverlay: null,
            stageOverlays: [],
            tier2ResultImageUrl: null,
            frontImageUrl: initial.selectedStudioModel.baseFrontImageUrl ?? null,
            backImageUrl: initial.selectedStudioModel.baseBackImageUrl ?? null,
          }),
        );
      }

      if (
        initial.needsAnchorResolve &&
        latestRef.current.anchorProductId &&
        initial.selectedStudioModel
      ) {
        const baseSlots: OutfitSlotAssignmentDto = initial.selectedPreset
          ? initial.selectedPreset.slots
          : {};
        await executeResolveSlots(
          {
            action: ResolveOutfitAction.SELECT_GARMENT,
            activeStudioModelId: initial.selectedStudioModel.id,
            genderSwitchMode: GenderSwitchMode.AUTO,
            currentSlots: baseSlots,
            ...(initial.anchorSlot ? { targetSlot: initial.anchorSlot } : {}),
            targetProductId: latestRef.current.anchorProductId,
            allowAutoFill: true,
          },
          {
            targetSlot: initial.anchorSlot ?? undefined,
            markCustomized: true,
            modelsOverride: data.studioModels,
          },
        );
      }
    } catch (err) {
      if (controller.signal.aborted || isModelStylingAbortError(err)) {
        return;
      }
      setBootstrapError(
        isModelStylingApiError(err)
          ? err.message
          : 'Không thể khởi tạo Phòng Phối Đồ trên Người Mẫu.',
      );
    } finally {
      if (bootstrapAbortRef.current === controller) {
        setIsBootstrapping(false);
      }
    }
  }, [commitHistoryReset, executeResolveSlots, hydrateFromPreset]);

  useEffect(() => {
    void loadBootstrap();
  }, [loadBootstrap, anchorProductId, initialPresetId]);

  // ==========================================================================
  // Snapshot Restoration & Single-Use PendingIntent / DWELL_TIMEOUT Replay Engine
  // ==========================================================================

  const restoreModelStylingSnapshotState = useCallback(
    async (
      snapshot: ModelStylingSnapshot,
    ): Promise<{
      studioModel: StudioModelDto | null;
      slotsMap: UnifiedSlotsMap;
      comboHash: string | null;
      frontImageUrl: string | null;
      activePresetId: string | null;
      genderSwitchMode: GenderSwitchMode;
    }> => {
      const cur = latestRef.current;
      const targetGender =
        snapshot.activeModelGender === 'FEMALE'
          ? ModelGender.FEMALE
          : ModelGender.MALE;
      const targetSwitchMode =
        snapshot.genderSwitchMode === 'PINNED'
          ? GenderSwitchMode.PINNED
          : GenderSwitchMode.AUTO;

      const targetModel =
        (snapshot.activeStudioModelId
          ? cur.studioModels.find((m) => m.id === snapshot.activeStudioModelId)
          : undefined) ??
        cur.studioModels.find(
          (m) => m.gender === targetGender && m.isDefault && m.isActive,
        ) ??
        cur.studioModels.find((m) => m.gender === targetGender) ??
        cur.activeStudioModel;

      const matchedPreset = snapshot.activePresetId
        ? (cur.presets.find((p) => p.id === snapshot.activePresetId) ??
          cur.activePreset)
        : cur.activePreset;

      setGenderSwitchMode(targetSwitchMode);
      setActiveSide(snapshot.viewSide === 'BACK' ? 'BACK' : 'FRONT');
      if (matchedPreset) {
        setActivePreset(matchedPreset);
      }

      // Fast path (in-modal login): stage already holds exact same model & slot productIds
      if (
        doesCurrentStateMatchSnapshot(
          cur.activeStudioModel?.id ?? null,
          cur.slotsMap,
          snapshot,
        )
      ) {
        const overriddenSlots = applyModelStylingSnapshotSlotOverrides(
          cur.slotsMap,
          snapshot.slots,
        );
        setSlotsMap(overriddenSlots);
        scrollToModelStylingRoot();
        return {
          studioModel: cur.activeStudioModel ?? targetModel ?? null,
          slotsMap: overriddenSlots,
          comboHash: cur.comboHash,
          frontImageUrl: cur.activeFrontImageUrl,
          activePresetId: matchedPreset?.id ?? snapshot.activePresetId,
          genderSwitchMode: targetSwitchMode,
        };
      }

      // Full hydration path (post-redirect / OAuth / DWELL_TIMEOUT reload)
      if (!targetModel) {
        scrollToModelStylingRoot();
        return {
          studioModel: null,
          slotsMap: cur.slotsMap,
          comboHash: cur.comboHash,
          frontImageUrl: cur.activeFrontImageUrl,
          activePresetId: matchedPreset?.id ?? snapshot.activePresetId,
          genderSwitchMode: targetSwitchMode,
        };
      }

      const assignmentDto = snapshotSlotsToAssignmentDto(snapshot.slots);
      const hasAnySnapshotSlot = Object.keys(snapshot.slots).length > 0;

      if (!hasAnySnapshotSlot) {
        setActiveStudioModel(targetModel);
        scrollToModelStylingRoot();
        return {
          studioModel: targetModel,
          slotsMap: cur.slotsMap,
          comboHash: cur.comboHash,
          frontImageUrl: targetModel.baseFrontImageUrl ?? cur.activeFrontImageUrl,
          activePresetId: matchedPreset?.id ?? snapshot.activePresetId,
          genderSwitchMode: targetSwitchMode,
        };
      }

      try {
        const response = await resolveModelStylingSlots({
          action: ResolveOutfitAction.SWITCH_MODEL,
          activeStudioModelId: targetModel.id,
          targetStudioModelId: targetModel.id,
          targetGender,
          genderSwitchMode: targetSwitchMode,
          currentSlots: assignmentDto,
          allowAutoFill: false,
        });

        const resolvedModel =
          cur.studioModels.find((m) => m.id === response.activeStudioModelId) ??
          targetModel;
        const baseHydrated = buildSlotCardsFromResolvedProducts(
          response.resolvedProducts ?? [],
          null,
        );
        const restoredSlots = applyModelStylingSnapshotSlotOverrides(
          baseHydrated,
          snapshot.slots,
        );
        const resolvedHotspots =
          response.hotspots && response.hotspots.length > 0
            ? response.hotspots
            : deriveDefaultOutfitHotspots({
                studioModel: resolvedModel,
                slots: response.slots,
                resolvedProducts: response.resolvedProducts ?? [],
              });
        const resolvedStageOverlays = buildStageOverlaysFromSlots(
          resolvedModel,
          restoredSlots,
          response.stageOverlays,
        );
        const resolvedOverlay =
          response.accessoryOverlay !== undefined
            ? response.accessoryOverlay
            : buildAccessoryOverlayFromSlots(
                resolvedModel,
                restoredSlots,
                resolvedStageOverlays,
              );

        setActiveStudioModel(resolvedModel);
        setGenderSwitchMode(response.genderSwitchMode);
        setSlotsMap(restoredSlots);
        setComboHash(response.comboHash);
        setComboRecord(response.comboRecord ?? null);
        setHotspots(resolvedHotspots);
        setAccessoryOverlay(resolvedOverlay);
        setStageOverlays(resolvedStageOverlays);
        setIsCustomizedFromPreset(
          Boolean(!matchedPreset || response.comboHash !== matchedPreset.comboHash),
        );
        if (response.cacheHit && response.comboRecord) {
          setRenderTier(
            response.renderTier ?? ModelRenderTier.TIER1_PREBAKED_CACHE,
          );
          setRenderState('TIER1_READY');
          setRenderError(null);
        }
        scrollToModelStylingRoot();

        return {
          studioModel: resolvedModel,
          slotsMap: restoredSlots,
          comboHash: response.comboHash,
          frontImageUrl:
            response.comboRecord?.frontImageUrl ??
            resolvedModel.baseFrontImageUrl ??
            cur.activeFrontImageUrl,
          activePresetId: matchedPreset?.id ?? snapshot.activePresetId,
          genderSwitchMode: response.genderSwitchMode,
        };
      } catch {
        setActiveStudioModel(targetModel);
        scrollToModelStylingRoot();
        return {
          studioModel: targetModel,
          slotsMap: cur.slotsMap,
          comboHash: cur.comboHash,
          frontImageUrl: targetModel.baseFrontImageUrl ?? cur.activeFrontImageUrl,
          activePresetId: matchedPreset?.id ?? snapshot.activePresetId,
          genderSwitchMode: targetSwitchMode,
        };
      }
    },
    [],
  );

  const dispatchPersonalTryOnWithTelemetry = useCallback(
    (params: {
      targetSlots: UnifiedSlotsMap;
      studioModel: StudioModelDto | null;
      sourcePresetId: string | null;
      comboHash: string | null;
    }) => {
      const garments = buildVirtualTryOnGarmentList(params.targetSlots);
      const payloadCtx = {
        studioModelId: params.studioModel?.id ?? null,
        studioModelGender: params.studioModel?.gender ?? ModelGender.MALE,
        sourcePresetId: params.sourcePresetId,
        comboHash: params.comboHash,
      };
      const tryOnOptions = buildOpenTryOnOptionsFromSlots(
        params.targetSlots,
        payloadCtx,
      );
      persistActiveStudioSnapshot(params.targetSlots);

      const productIds = garments.map((g) => g.productId);
      const skuIds = garments
        .map((g) => g.skuId)
        .filter((id): id is string => Boolean(id));

      // Best-effort Zero-PII demand signal telemetry (strictly zero personal photo/PII)
      void recordModelStylingTelemetry({
        eventType: 'MODEL_STYLING_PERSONAL_TRYON',
        productIds,
        skuIds,
        studioModelId: params.studioModel?.id ?? null,
        comboHash: params.comboHash,
      });

      const virtualTryOnHandler = onOpenVirtualTryOnRef.current;
      if (virtualTryOnHandler) {
        virtualTryOnHandler(garments, tryOnOptions);
      } else {
        openVirtualTryOnModal(tryOnOptions);
      }
    },
    [],
  );

  const {
    isAddingBundleToCart,
    setIsAddingBundleToCart,
    lastBundleCartResult,
    setLastBundleCartResult,
    bundleCartError,
    setBundleCartError,
    savedOutfits,
    setSavedOutfits,
    isLoadingSavedOutfits,
    isSavingOutfit,
    setIsSavingOutfit,
    savedOutfitsError,
    setSavedOutfitsError,
    addCheckedBundleToCart,
    loadSavedOutfits,
    saveCurrentOutfit,
    applySavedOutfit,
    deleteSavedOutfit,
    openPersonalVirtualTryOn,
  } = useModelStylingSavedOutfits({
    selectedOccasion,
    latestRef,
    onCartUpdatedRef,
    setAuthPromptNoticeVi,
    requireAuthForService,
    beginCardSweepScan,
    executeResolveSlots,
    dispatchPersonalTryOnWithTelemetry,
  });

  const processPendingModelStylingReplay = useCallback(
    async (expectedToken?: string) => {
      const authed =
        latestRef.current.isAuthenticated ||
        Boolean(getStoredSession()?.accessToken);
      if (!authed || latestRef.current.isBootstrapping || replayingPendingRef.current) {
        return;
      }

      const pendingIntent = consumePendingModelStylingIntentOnce(expectedToken);
      if (pendingIntent) {
        clearModelStylingDraftSnapshot();
        replayingPendingRef.current = true;
        try {
          const restored = await restoreModelStylingSnapshotState(
            pendingIntent.snapshot,
          );
          const restoredSlotsDto = slotsMapToAssignmentDto(restored.slotsMap);
          const effectiveModelId =
            restored.studioModel?.id ??
            pendingIntent.snapshot.activeStudioModelId ??
            '';
          const effectiveModelGender =
            restored.studioModel?.gender ?? ModelGender.MALE;

          switch (pendingIntent.type) {
            case 'MODEL_STYLING_RENDER_COMBO': {
              if (effectiveModelId) {
                triggerTier2OnDemandRender({
                  studioModelId: effectiveModelId,
                  modelGender: effectiveModelGender,
                  genderSwitchMode: restored.genderSwitchMode,
                  slots: restoredSlotsDto,
                  comboHash: pendingIntent.comboHash ?? restored.comboHash,
                  qualityMode: pendingIntent.qualityMode ?? 'fast',
                  forceRerender: pendingIntent.forceRerender ?? false,
                  immediate: true,
                  slotsMapOverride: restored.slotsMap,
                });
              }
              break;
            }

            case 'MODEL_STYLING_ADD_BUNDLE_CART': {
              const summary = computeCheckedBundleSummary(restored.slotsMap);
              if (summary.bundleItems.length > 0) {
                setIsAddingBundleToCart(true);
                setBundleCartError(null);
                try {
                  const result = await addOutfitBundleToCart({
                    ...(effectiveModelId ? { studioModelId: effectiveModelId } : {}),
                    comboHash:
                      pendingIntent.comboHash ?? restored.comboHash ?? undefined,
                    ...(restored.activePresetId
                      ? { lookbookPresetId: restored.activePresetId }
                      : {}),
                    items: summary.bundleItems,
                    ...(pendingIntent.packagingOptionId !== undefined
                      ? { packagingOptionId: pendingIntent.packagingOptionId }
                      : {}),
                    ...(pendingIntent.giftNote !== undefined
                      ? { giftNote: pendingIntent.giftNote }
                      : {}),
                  });
                  setLastBundleCartResult(result);
                  refreshCartCount();
                  const cartUpdatedHandler = onCartUpdatedRef.current;
                  if (cartUpdatedHandler) {
                    cartUpdatedHandler(result);
                  } else {
                    showAtelierToast(
                      `Đã thêm ${result.addedItems.length} món vào giỏ hàng TryVibe.`,
                      'success',
                    );
                    if (pendingIntent.openCartDrawer !== false) {
                      openQuickBagDrawer(null);
                    }
                  }
                } catch (err) {
                  setBundleCartError(
                    isModelStylingApiError(err)
                      ? err.message
                      : 'Không thể tự động thêm bộ phối vào giỏ hàng.',
                  );
                } finally {
                  setIsAddingBundleToCart(false);
                }
              }
              break;
            }

            case 'MODEL_STYLING_SAVE_OUTFIT': {
              if (effectiveModelId) {
                const titleVi =
                  pendingIntent.titleVi?.trim() ||
                  pendingIntent.productTitle?.trim() ||
                  'Bộ phối riêng của tôi';
                setIsSavingOutfit(true);
                setSavedOutfitsError(null);
                try {
                  const created = await createCustomerSavedOutfit({
                    titleVi,
                    occasion:
                      (pendingIntent.occasion as OutfitOccasion | null) ?? null,
                    studioModelId: effectiveModelId,
                    slots: restoredSlotsDto,
                    previewImageUrl:
                      pendingIntent.previewImageUrl ?? restored.frontImageUrl,
                    noteVi: pendingIntent.noteVi ?? null,
                    isPublic: false,
                    ...(restored.activePresetId
                      ? { sourcePresetId: restored.activePresetId }
                      : {}),
                    modelGender: effectiveModelGender,
                    isGenderPinned:
                      restored.genderSwitchMode === GenderSwitchMode.PINNED,
                  });
                  setSavedOutfits((prev) => [
                    created,
                    ...prev.filter((item) => item.id !== created.id),
                  ]);
                  showAtelierToast(
                    `Đã lưu "${titleVi}" vào tủ đồ cá nhân.`,
                    'success',
                  );
                } catch (err) {
                  setSavedOutfitsError(
                    isModelStylingApiError(err)
                      ? err.message
                      : 'Không thể lưu bộ phối đồ vào tủ đồ cá nhân.',
                  );
                } finally {
                  setIsSavingOutfit(false);
                }
              }
              break;
            }

            case 'MODEL_STYLING_PERSONAL_TRYON': {
              dispatchPersonalTryOnWithTelemetry({
                targetSlots: restored.slotsMap,
                studioModel: restored.studioModel,
                sourcePresetId: restored.activePresetId,
                comboHash: pendingIntent.comboHash ?? restored.comboHash,
              });
              break;
            }
          }
        } finally {
          replayingPendingRef.current = false;
        }
        return;
      }

      // If no explicit action intent, restore auto-captured DWELL_TIMEOUT draft snapshot
      const dwellDraft = consumeModelStylingDraftSnapshot();
      if (dwellDraft) {
        replayingPendingRef.current = true;
        try {
          await restoreModelStylingSnapshotState(dwellDraft);
          showAtelierToast(
            'Đã khôi phục nguyên vẹn bộ trang phục bạn đang phối.',
            'gold',
          );
        } finally {
          replayingPendingRef.current = false;
        }
      }
    },
    [
      dispatchPersonalTryOnWithTelemetry,
      restoreModelStylingSnapshotState,
      setBundleCartError,
      setIsAddingBundleToCart,
      setIsSavingOutfit,
      setLastBundleCartResult,
      setSavedOutfits,
      setSavedOutfitsError,
      triggerTier2OnDemandRender,
    ],
  );

  // Auto-replay after login/register/OAuth once bootstrap finishes
  useEffect(() => {
    if (!isAuthenticated || isBootstrapping) return;
    void processPendingModelStylingReplay();
  }, [isAuthenticated, isBootstrapping, processPendingModelStylingReplay]);

  // Register direct replay callback & custom event listener for instant in-modal unlock
  useEffect(() => {
    const unregisterHandler = registerModelStylingReplayHandler((detail) => {
      void processPendingModelStylingReplay(detail.intentToken);
    });

    const handleReplayReadyEvent = (event: Event) => {
      const detail = (event as CustomEvent<ModelStylingReplayReadyDetail>).detail;
      void processPendingModelStylingReplay(detail?.intentToken);
    };

    if (typeof window !== 'undefined') {
      window.addEventListener(
        MODEL_STYLING_REPLAY_READY_EVENT,
        handleReplayReadyEvent,
      );
    }

    return () => {
      unregisterHandler();
      if (typeof window !== 'undefined') {
        window.removeEventListener(
          MODEL_STYLING_REPLAY_READY_EVENT,
          handleReplayReadyEvent,
        );
      }
    };
  }, [processPendingModelStylingReplay, registerModelStylingReplayHandler]);

  // ==========================================================================
  // Public Interaction Actions
  // ==========================================================================

  const applyPresetWithZeroBlinkScan = useCallback(
    async (target: StorefrontLookbookPresetDto) => {
      const cur = latestRef.current;
      const previousLayer = captureCurrentVisualLayer();
      const matchedModel =
        cur.studioModels.find((m) => m.id === target.studioModelId) ??
        target.studioModel ??
        cur.studioModels.find(
          (m) => m.gender === (target.modelGender ?? ModelGender.MALE),
        ) ??
        cur.studioModels[0] ??
        null;

      const transitionMode = resolveScanTransitionMode(
        {
          studioModelId: previousLayer.studioModelId,
          modelGender: previousLayer.modelGender,
        },
        matchedModel
          ? {
              studioModelId: matchedModel.id,
              modelGender: matchedModel.gender,
            }
          : null,
        { isInstantCacheSwap: true },
      );

      const nextFrontPreviewUrl =
        target.heroImageUrl ||
        target.frontImageUrl ||
        matchedModel?.baseFrontImageUrl ||
        null;

      const scanMeta = beginCardSweepScan({
        targetScanZone: 'FULL_BODY',
        scanningCardProductId: target.id,
        scanningLabelVi: target.titleVi,
        transitionMode,
        actionKind: 'PRESET',
        previousLayerOverride: previousLayer,
      });

      await preloadImageUrl(nextFrontPreviewUrl);
      if (!isMountedRef.current || scanSeqRef.current !== scanMeta.seq) {
        return;
      }

      const hydrated = hydrateFromPreset(
        target,
        latestRef.current.studioModels,
        latestRef.current.slotsMap,
        { historyMode: 'PUSH' },
      );

      if (previousLayer.frontImageUrl) {
        enterWipingReveal({
          seq: scanMeta.seq,
          transitionMode,
          targetScanZone: 'FULL_BODY',
          scanningCardProductId: target.id,
          scanningLabelVi: target.titleVi,
          previousLayer,
          incomingLayer: {
            frontImageUrl: hydrated.frontImageUrl,
            backImageUrl: hydrated.backImageUrl,
            studioModelId: hydrated.matchedModel?.id ?? null,
            modelGender:
              hydrated.matchedModel?.gender ?? ModelGender.MALE,
            accessoryOverlay: hydrated.overlay,
            stageOverlays: hydrated.stageOverlays,
          },
        });
      } else {
        resetScanTransitionToIdle(scanMeta.seq);
      }
    },
    [
      beginCardSweepScan,
      captureCurrentVisualLayer,
      enterWipingReveal,
      hydrateFromPreset,
      preloadImageUrl,
      resetScanTransitionToIdle,
    ],
  );

  const selectPreset = useCallback(
    async (presetId: string) => {
      const target = latestRef.current.presets.find(
        (preset) => preset.id === presetId || preset.slug === presetId,
      );
      if (target) {
        await applyPresetWithZeroBlinkScan(target);
        return;
      }
      const modelId = latestRef.current.activeStudioModel?.id;
      if (!modelId) return;
      const scanContext = beginCardSweepScan({
        targetScanZone: 'FULL_BODY',
        scanningCardProductId: presetId,
        scanningLabelVi: 'Bộ mẫu phối sẵn',
        actionKind: 'PRESET',
      });
      await executeResolveSlots(
        {
          action: ResolveOutfitAction.APPLY_PRESET,
          activeStudioModelId: modelId,
          genderSwitchMode: latestRef.current.genderSwitchMode,
          currentSlots: slotsMapToAssignmentDto(latestRef.current.slotsMap),
          presetId,
          allowAutoFill: true,
        },
        { markCustomized: false, scanContext },
      );
    },
    [applyPresetWithZeroBlinkScan, beginCardSweepScan, executeResolveSlots],
  );

  const selectGarmentForSlot = useCallback(
    async (slot: OutfitSlot, product: PendingGenderConfirmTargetProduct) => {
      const modelId = latestRef.current.activeStudioModel?.id;
      const productId = getTargetProductId(product);
      if (!modelId || !productId) return;

      const targetScanZone = resolveTargetScanZone({
        action: 'SELECT_GARMENT',
        targetSlot: slot,
      });
      const scanContext = beginCardSweepScan({
        targetScanZone,
        scanningCardProductId: productId,
        scanningLabelVi:
          product.title?.trim() || OUTFIT_SLOT_LABELS_VI[slot],
        actionKind: 'SELECT_GARMENT',
      });

      await executeResolveSlots(
        {
          action: ResolveOutfitAction.SELECT_GARMENT,
          activeStudioModelId: modelId,
          genderSwitchMode: latestRef.current.genderSwitchMode,
          currentSlots: slotsMapToAssignmentDto(latestRef.current.slotsMap),
          targetSlot: slot,
          targetProductId: productId,
          allowAutoFill: true,
        },
        {
          targetSlot: slot,
          targetProduct: product,
          markCustomized: true,
          scanContext,
        },
      );
    },
    [beginCardSweepScan, executeResolveSlots],
  );

  const removeGarmentFromSlot = useCallback(
    async (slot: OutfitSlot) => {
      const modelId = latestRef.current.activeStudioModel?.id;
      if (!modelId) return;

      const existingCard = latestRef.current.slotsMap[slot];
      const targetScanZone = resolveTargetScanZone({
        action: 'REMOVE_SLOT',
        targetSlot: slot,
      });
      const scanContext = beginCardSweepScan({
        targetScanZone,
        scanningCardProductId: existingCard?.productId ?? null,
        scanningLabelVi:
          existingCard?.title?.trim() || OUTFIT_SLOT_LABELS_VI[slot],
        actionKind: 'REMOVE_SLOT',
      });

      await executeResolveSlots(
        {
          action: ResolveOutfitAction.REMOVE_SLOT,
          activeStudioModelId: modelId,
          genderSwitchMode: latestRef.current.genderSwitchMode,
          currentSlots: slotsMapToAssignmentDto(latestRef.current.slotsMap),
          targetSlot: slot,
          allowAutoFill: true,
        },
        {
          targetSlot: slot,
          markCustomized: true,
          scanContext,
        },
      );
    },
    [beginCardSweepScan, executeResolveSlots],
  );

  const setGenderSwitchControl = useCallback(
    async (control: GenderSwitchControlValue) => {
      setPendingGenderConfirm(null);
      if (control === 'AUTO') {
        setGenderSwitchMode(GenderSwitchMode.AUTO);
        return;
      }

      const targetGender: ModelGender = ModelGender.MALE;
      setGenderSwitchMode(GenderSwitchMode.PINNED);

      const currentModel = latestRef.current.activeStudioModel;
      const targetModel =
        latestRef.current.studioModels.find(
          (m) => m.gender === targetGender && m.isDefault && m.isActive,
        ) ??
        latestRef.current.studioModels.find(
          (m) => m.gender === targetGender && m.isActive,
        ) ??
        latestRef.current.studioModels.find((m) => m.gender === targetGender);

      if (!currentModel || !targetModel) return;
      if (currentModel.id === targetModel.id) return;

      const transitionMode = resolveScanTransitionMode(
        {
          studioModelId: currentModel.id,
          modelGender: currentModel.gender,
        },
        {
          studioModelId: targetModel.id,
          modelGender: targetModel.gender,
        },
      );
      const scanContext = beginCardSweepScan({
        targetScanZone: 'FULL_BODY',
        scanningCardProductId: null,
        scanningLabelVi: 'Mẫu Nam Studio',
        transitionMode,
        actionKind: 'SWITCH_MODEL',
      });

      await executeResolveSlots(
        {
          action: ResolveOutfitAction.SWITCH_MODEL,
          activeStudioModelId: currentModel.id,
          targetStudioModelId: targetModel.id,
          targetGender,
          genderSwitchMode: GenderSwitchMode.PINNED,
          currentSlots: slotsMapToAssignmentDto(latestRef.current.slotsMap),
          allowAutoFill: true,
        },
        { markCustomized: true, scanContext },
      );
    },
    [beginCardSweepScan, executeResolveSlots],
  );

  const confirmPendingGenderSwitch = useCallback(async () => {
    const pending = pendingGenderConfirm;
    if (!pending) return;
    setPendingGenderConfirm(null);

    const modelId = latestRef.current.activeStudioModel?.id;
    const productId = getTargetProductId(pending.targetProduct);
    if (!modelId || !productId) return;

    const scanContext = beginCardSweepScan({
      targetScanZone: 'FULL_BODY',
      scanningCardProductId: productId,
      scanningLabelVi: pending.targetProduct.title?.trim() || 'Chuyển người mẫu',
      transitionMode: 'MODEL_GENDER_CROSS_GLIDE',
      actionKind: 'SWITCH_MODEL',
    });

    await executeResolveSlots(
      {
        action: ResolveOutfitAction.SELECT_GARMENT,
        activeStudioModelId: modelId,
        genderSwitchMode: GenderSwitchMode.AUTO,
        currentSlots: slotsMapToAssignmentDto(latestRef.current.slotsMap),
        targetSlot: pending.targetSlot,
        targetProductId: productId,
        targetGender: pending.suggestedGender,
        confirmGenderSwitch: true,
        allowAutoFill: true,
      },
      {
        targetSlot: pending.targetSlot,
        targetProduct: pending.targetProduct,
        markCustomized: true,
        scanContext,
      },
    );
  }, [beginCardSweepScan, executeResolveSlots, pendingGenderConfirm]);

  const cancelPendingGenderSwitch = useCallback(() => {
    setPendingGenderConfirm(null);
  }, []);

  const undoLastGenderSwitch = useCallback(async () => {
    const banner = genderSwitchBanner;
    dismissGenderSwitchBanner();
    cancelPendingTier2Work();
    setPendingGenderConfirm(null);

    const cachedVisual = undoVisualRef.current;
    undoVisualRef.current = null;

    if (
      cachedVisual &&
      (!banner?.undoSnapshot ||
        cachedVisual.comboHash === banner.undoSnapshot.comboHash)
    ) {
      const previousLayer = captureCurrentVisualLayer();
      const targetImages = resolveStageImages({
        comboRecord: cachedVisual.comboRecord,
        tier2ResultImageUrl: cachedVisual.tier2ResultImageUrl,
        activePreset: cachedVisual.activePreset,
        activeStudioModel: cachedVisual.activeStudioModel,
        isCustomizedFromPreset: cachedVisual.isCustomizedFromPreset,
      });
      const transitionMode = resolveScanTransitionMode(
        {
          studioModelId: previousLayer.studioModelId,
          modelGender: previousLayer.modelGender,
        },
        cachedVisual.activeStudioModel
          ? {
              studioModelId: cachedVisual.activeStudioModel.id,
              modelGender: cachedVisual.activeStudioModel.gender,
            }
          : null,
      );
      const scanMeta = beginCardSweepScan({
        targetScanZone: 'FULL_BODY',
        scanningLabelVi: 'Hoàn tác chuyển mẫu',
        transitionMode,
        actionKind: 'UNDO_REDO',
        previousLayerOverride: previousLayer,
      });

      await preloadImageUrl(targetImages.frontImageUrl);
      if (!isMountedRef.current || scanSeqRef.current !== scanMeta.seq) {
        return;
      }

      setActiveStudioModel(cachedVisual.activeStudioModel);
      setGenderSwitchMode(cachedVisual.genderSwitchMode);
      setSlotsMap(cachedVisual.slotsMap);
      setComboHash(cachedVisual.comboHash);
      setComboRecord(cachedVisual.comboRecord);
      setHotspots(cachedVisual.hotspots);
      setAccessoryOverlay(cachedVisual.accessoryOverlay);
      setStageOverlays(cachedVisual.stageOverlays);
      setTier2ResultImageUrl(cachedVisual.tier2ResultImageUrl);
      setActivePreset(cachedVisual.activePreset);
      setIsCustomizedFromPreset(cachedVisual.isCustomizedFromPreset);
      setRenderState('TIER1_READY');
      setRenderError(null);
      setRequiresLoginForTier2(false);

      commitHistoryPush(
        buildStylingHistorySnapshot({
          studioModel: cachedVisual.activeStudioModel,
          genderSwitchMode: cachedVisual.genderSwitchMode,
          activePresetId: cachedVisual.activePreset?.id ?? null,
          isCustomizedFromPreset: cachedVisual.isCustomizedFromPreset,
          comboHash: cachedVisual.comboHash,
          comboRecord: cachedVisual.comboRecord,
          slotsMap: cachedVisual.slotsMap,
          hotspots: cachedVisual.hotspots,
          accessoryOverlay: cachedVisual.accessoryOverlay,
          stageOverlays: cachedVisual.stageOverlays,
          tier2ResultImageUrl: cachedVisual.tier2ResultImageUrl,
          frontImageUrl: targetImages.frontImageUrl,
          backImageUrl: targetImages.backImageUrl,
        }),
      );

      if (previousLayer.frontImageUrl) {
        enterWipingReveal({
          seq: scanMeta.seq,
          transitionMode,
          targetScanZone: 'FULL_BODY',
          scanningLabelVi: 'Hoàn tác chuyển mẫu',
          previousLayer,
          incomingLayer: {
            frontImageUrl: targetImages.frontImageUrl,
            backImageUrl: targetImages.backImageUrl,
            studioModelId: cachedVisual.activeStudioModel?.id ?? null,
            modelGender:
              cachedVisual.activeStudioModel?.gender ?? ModelGender.MALE,
            accessoryOverlay: cachedVisual.accessoryOverlay,
            stageOverlays: cachedVisual.stageOverlays,
          },
        });
      } else {
        resetScanTransitionToIdle(scanMeta.seq);
      }
      return;
    }

    if (banner?.undoSnapshot) {
      const snap = banner.undoSnapshot;
      const scanContext = beginCardSweepScan({
        targetScanZone: 'FULL_BODY',
        scanningLabelVi: 'Hoàn tác chuyển mẫu',
        transitionMode: 'MODEL_GENDER_CROSS_GLIDE',
        actionKind: 'SWITCH_MODEL',
      });
      await executeResolveSlots(
        {
          action: ResolveOutfitAction.SWITCH_MODEL,
          activeStudioModelId: snap.studioModelId,
          targetStudioModelId: snap.studioModelId,
          targetGender: snap.modelGender,
          genderSwitchMode: snap.genderSwitchMode,
          currentSlots: snap.slots,
          allowAutoFill: false,
        },
        { markCustomized: true, scanContext },
      );
    }
  }, [
    beginCardSweepScan,
    cancelPendingTier2Work,
    captureCurrentVisualLayer,
    commitHistoryPush,
    dismissGenderSwitchBanner,
    enterWipingReveal,
    executeResolveSlots,
    genderSwitchBanner,
    preloadImageUrl,
    resetScanTransitionToIdle,
  ]);

  const applyHistoryStepSnapshot = useCallback(
    (snapshot: StylingHistorySnapshot, directionLabelVi: string) => {
      cancelPendingTier2Work();
      dismissGenderSwitchBanner();
      setPendingGenderConfirm(null);

      const cur = latestRef.current;
      const previousLayer = captureCurrentVisualLayer();
      const targetModel =
        (snapshot.studioModelId
          ? cur.studioModels.find((m) => m.id === snapshot.studioModelId)
          : undefined) ??
        cur.studioModels.find(
          (m) => m.gender === snapshot.modelGender && m.isDefault && m.isActive,
        ) ??
        cur.studioModels.find((m) => m.gender === snapshot.modelGender) ??
        cur.activeStudioModel;
      const matchedPreset = snapshot.activePresetId
        ? (cur.presets.find((p) => p.id === snapshot.activePresetId) ??
          cur.activePreset)
        : cur.activePreset;

      const transitionMode = resolveScanTransitionMode(
        {
          studioModelId: previousLayer.studioModelId,
          modelGender: previousLayer.modelGender,
        },
        {
          studioModelId: targetModel?.id ?? snapshot.studioModelId,
          modelGender: targetModel?.gender ?? snapshot.modelGender,
        },
        { isInstantCacheSwap: true },
      );
      const changedSlots = diffChangedSlots(cur.slotsMap, snapshot.slotsMap);
      const targetScanZone: ScanZone =
        transitionMode === 'MODEL_GENDER_CROSS_GLIDE'
          ? 'FULL_BODY'
          : resolveTargetScanZone({
              action: 'UNDO_REDO',
              changedSlots,
            });

      const resolvedImages = resolveStageImages({
        comboRecord: snapshot.comboRecord,
        tier2ResultImageUrl: snapshot.tier2ResultImageUrl,
        activePreset: matchedPreset,
        activeStudioModel: targetModel ?? null,
        isCustomizedFromPreset: snapshot.isCustomizedFromPreset,
      });
      const nextFrontUrl =
        snapshot.frontImageUrl ?? resolvedImages.frontImageUrl;
      const nextBackUrl =
        snapshot.backImageUrl ?? resolvedImages.backImageUrl;

      const scanMeta = beginCardSweepScan({
        targetScanZone,
        scanningLabelVi: directionLabelVi,
        transitionMode,
        actionKind: 'UNDO_REDO',
        previousLayerOverride: previousLayer,
      });

      const preloadTarget =
        nextFrontUrl && nextFrontUrl !== previousLayer.frontImageUrl
          ? nextFrontUrl
          : (snapshot.accessoryOverlay?.accessoryCutoutUrl ?? nextFrontUrl);

      void preloadImageUrl(preloadTarget).then(() => {
        if (!isMountedRef.current || scanSeqRef.current !== scanMeta.seq) {
          return;
        }

        setActiveStudioModel(targetModel ?? null);
        setGenderSwitchMode(snapshot.genderSwitchMode);
        if (matchedPreset) {
          setActivePreset(matchedPreset);
        }
        setIsCustomizedFromPreset(snapshot.isCustomizedFromPreset);
        setSlotsMap(snapshot.slotsMap);
        setComboHash(snapshot.comboHash);
        setComboRecord(snapshot.comboRecord);
        setHotspots(snapshot.hotspots);
        setAccessoryOverlay(snapshot.accessoryOverlay);
        setStageOverlays(
          snapshot.stageOverlays ??
            buildStageOverlaysFromSlots(targetModel ?? null, snapshot.slotsMap),
        );
        setTier2ResultImageUrl(snapshot.tier2ResultImageUrl);
        if (!nextBackUrl) {
          setActiveSide('FRONT');
        }
        setRenderTier(ModelRenderTier.TIER1_PREBAKED_CACHE);
        setRenderState('TIER1_READY');
        setRenderError(null);
        setRequiresLoginForTier2(false);
        setAuthPromptNoticeVi(null);

        if (previousLayer.frontImageUrl) {
          enterWipingReveal({
            seq: scanMeta.seq,
            transitionMode,
            targetScanZone,
            scanningLabelVi: directionLabelVi,
            previousLayer,
            incomingLayer: {
              frontImageUrl: nextFrontUrl,
              backImageUrl: nextBackUrl,
              studioModelId: targetModel?.id ?? snapshot.studioModelId,
              modelGender: targetModel?.gender ?? snapshot.modelGender,
              accessoryOverlay: snapshot.accessoryOverlay,
              stageOverlays: snapshot.stageOverlays,
            },
          });
        } else {
          resetScanTransitionToIdle(scanMeta.seq);
        }
      });
    },
    [
      beginCardSweepScan,
      cancelPendingTier2Work,
      captureCurrentVisualLayer,
      dismissGenderSwitchBanner,
      enterWipingReveal,
      preloadImageUrl,
      resetScanTransitionToIdle,
    ],
  );

  const undoStylingStep = useCallback(() => {
    const { nextState, snapshot } = stepStylingHistoryUndo(
      historyStateRef.current,
    );
    if (!snapshot) return;
    historyStateRef.current = nextState;
    setHistoryState(nextState);
    applyHistoryStepSnapshot(snapshot, 'Hoàn tác bước phối');
  }, [applyHistoryStepSnapshot]);

  const redoStylingStep = useCallback(() => {
    const { nextState, snapshot } = stepStylingHistoryRedo(
      historyStateRef.current,
    );
    if (!snapshot) return;
    historyStateRef.current = nextState;
    setHistoryState(nextState);
    applyHistoryStepSnapshot(snapshot, 'Làm lại bước phối');
  }, [applyHistoryStepSnapshot]);

  const resetToBasePreset = useCallback(async () => {
    const basePreset =
      latestRef.current.activePreset ?? latestRef.current.presets[0];
    if (!basePreset) return;
    dismissGenderSwitchBanner();
    await applyPresetWithZeroBlinkScan(basePreset);
  }, [applyPresetWithZeroBlinkScan, dismissGenderSwitchBanner]);

  const resetToInitialPreset = useCallback(async () => {
    setCameraFraming('FULL');
    await resetToBasePreset();
  }, [resetToBasePreset]);

  const toggleCameraFraming = useCallback(() => {
    setCameraFraming((prev) => (prev === 'FULL' ? 'MID' : 'FULL'));
  }, []);

  const selectSkuForSlot = useCallback((slot: OutfitSlot, skuId: string) => {
    setSlotsMap((prev) => updateSlotCardSkuSelection(prev, slot, skuId));
  }, []);

  const toggleSlotCheckedForCart = useCallback(
    (slot: OutfitSlot, checked?: boolean) => {
      setSlotsMap((prev) => toggleSlotCardCheckedForCart(prev, slot, checked));
    },
    [],
  );

  const flipSide = useCallback(() => {
    setActiveSide((prev) => {
      if (prev === 'FRONT' && canFlipToBack) {
        return 'BACK';
      }
      return 'FRONT';
    });
  }, [canFlipToBack]);

  const toggleHotspots = useCallback(() => {
    setShowHotspots((prev) => !prev);
  }, []);

  const loadWardrobeCandidates = useCallback(
    (query?: StorefrontWardrobeCandidatesQuery, signal?: AbortSignal) => {
      const currentSlots = slotsMapToAssignmentDto(latestRef.current.slotsMap);
      const mergedQuery: StorefrontWardrobeCandidatesQuery = {
        activeStudioModelId: latestRef.current.activeStudioModel?.id,
        activeModelGender: latestRef.current.activeStudioModel?.gender,
        genderSwitchMode: latestRef.current.genderSwitchMode,
        ...(currentSlots.headwearProductId
          ? { headwearProductId: currentSlots.headwearProductId }
          : {}),
        ...(currentSlots.topProductId
          ? { topProductId: currentSlots.topProductId }
          : {}),
        ...(currentSlots.bottomProductId
          ? { bottomProductId: currentSlots.bottomProductId }
          : {}),
        ...(currentSlots.onePieceProductId
          ? { onePieceProductId: currentSlots.onePieceProductId }
          : {}),
        ...(currentSlots.outerwearProductId
          ? { outerwearProductId: currentSlots.outerwearProductId }
          : {}),
        ...(currentSlots.socksProductId
          ? { socksProductId: currentSlots.socksProductId }
          : {}),
        ...(currentSlots.footwearProductId
          ? { footwearProductId: currentSlots.footwearProductId }
          : {}),
        ...(currentSlots.accessoryProductId
          ? { accessoryProductId: currentSlots.accessoryProductId }
          : {}),
        ...(currentSlots.companionProductId
          ? { companionProductId: currentSlots.companionProductId }
          : {}),
        ...query,
      };
      return fetchWardrobeCandidates(mergedQuery, signal);
    },
    [],
  );

  // ==========================================================================

  const historyLength = historyState.entries.length;
  const historyIndex = historyState.index;
  const canUndo = historyIndex > 0;
  const canRedo = historyIndex >= 0 && historyIndex < historyLength - 1;

  return {
    isBootstrapping,
    bootstrapError,
    studioModels,
    presets,
    occasions,
    brands,
    selectedOccasion,
    setSelectedOccasion,
    filteredPresets,
    activePreset,
    isCustomizedFromPreset,
    reloadBootstrap: loadBootstrap,

    activeStudioModel,
    activeModelGender,
    genderSwitchMode,
    genderSwitchControl,
    setGenderSwitchControl,
    activeSide,
    setActiveSide,
    flipSide,
    showHotspots,
    setShowHotspots,
    toggleHotspots,
    activeFrontImageUrl,
    activeBackImageUrl,
    activeStageImageUrl,
    canFlipToBack,
    comboHash,
    comboRecord,
    hotspots,
    accessoryOverlay,
    stageOverlays,

    slotsMap,
    slotCards,
    checkedBundleSummary,
    virtualTryOnGarments,
    fabricInspectorItems,
    isResolvingSlots,
    selectPreset,
    selectGarmentForSlot,
    removeGarmentFromSlot,
    selectSkuForSlot,
    toggleSlotCheckedForCart,
    resetToBasePreset,

    canUndo,
    canRedo,
    historyLength,
    historyIndex,
    undoStylingStep,
    redoStylingStep,
    resetToInitialPreset,

    cameraFraming,
    setCameraFraming,
    toggleCameraFraming,
    lightingMood,
    setLightingMood,
    scanTransition,
    completeScanTransition,
    scheduleHoverPreload,
    cancelHoverPreload,

    renderState,
    renderTier,
    activeRenderJobId,
    queuePosition,
    renderError,
    requiresLoginForTier2,
    authPromptNoticeVi,
    retryTier2Render,

    genderSwitchBanner,
    dismissGenderSwitchBanner,
    undoLastGenderSwitch,
    pendingGenderConfirm,
    confirmPendingGenderSwitch,
    cancelPendingGenderSwitch,

    recommendedExtras,
    isLoadingRecommendedExtras,
    loadWardrobeCandidates,

    isAuthenticated,
    isAddingBundleToCart,
    lastBundleCartResult,
    bundleCartError,
    addCheckedBundleToCart,
    savedOutfits,
    isLoadingSavedOutfits,
    isSavingOutfit,
    savedOutfitsError,
    loadSavedOutfits,
    saveCurrentOutfit,
    applySavedOutfit,
    deleteSavedOutfit,
    openPersonalVirtualTryOn,
  };
}

export type {
  AnchorProductMeta,
  CameraFraming,
  CheckedBundleSummary,
  FabricInspectorItem,
  GenderSwitchBannerState,
  GenderSwitchControlValue,
  LightingMoodOption,
  LightingMoodPreset,
  ModelStageSide,
  OpenTryOnOptionsWithOutfit,
  OutfitTryOnAccessoryItem,
  OutfitTryOnPayload,
  OutfitTryOnWearableItem,
  PendingGenderConfirmState,
  PendingGenderConfirmTargetProduct,
  ScanStageVisualLayer,
  ScanTransitionMode,
  ScanTransitionPhase,
  ScanTransitionState,
  ScanZone,
  StorefrontBrandOptionDto,
  StorefrontLookbookPresetDto,
  StorefrontWardrobeCandidateDto,
  StorefrontWardrobeSubCategory,
  StylingHistorySnapshot,
  StylingHistoryState,
  UnifiedRenderState,
  UnifiedSlotCardState,
  UnifiedSlotsMap,
  UnifiedVirtualTryOnGarmentItem,
  WardrobeCandidateDto,
};
export {
  GenderAffinity,
  GenderSwitchMode,
  INITIAL_SCAN_TRANSITION_STATE,
  LIGHTING_MOOD_OPTIONS,
  MAX_STYLING_HISTORY_STEPS,
  ModelGender,
  OutfitOccasion,
  OutfitSlot,
  SCAN_ZONE_BOUNDS_PCT,
  buildOutfitTryOnPayload,
};
