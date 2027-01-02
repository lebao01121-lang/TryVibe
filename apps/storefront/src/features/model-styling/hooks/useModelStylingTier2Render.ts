'use client';

import {
  useCallback,
  useEffect,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import {
  GenderSwitchMode,
  ModelComboRenderStatus,
  ModelGender,
  ModelRenderTier,
  type AccessoryOverlayLayerDto,
  type ModelComboRenderQualityMode,
  type ModelOutfitComboDto,
  type OutfitHotspotPinDto,
  type OutfitSlotAssignmentDto,
  type StudioModelDto,
} from '@atelier/contracts';
import { getStoredSession } from '@/lib/api-client';
import type { PendingServiceIntent } from '@/lib/auth-gate';
import {
  fetchModelComboRenderJob,
  isModelStylingAbortError,
  isModelStylingApiError,
  requestModelComboRender,
  type StorefrontLookbookPresetDto,
  type StorefrontModelComboRenderResponseDto,
  type StorefrontWardrobeCandidateDto,
} from '../storefront-model-styling-api';
import {
  TIER2_AUTH_GATE_REASON_VI,
  TIER2_DEBOUNCE_MS,
  TIER2_POLL_INTERVAL_MS,
  buildAccessoryOverlayFromSlots,
  buildSlotCardsFromResolvedProducts,
  buildSnapshotFromSlotsMap,
  buildStageOverlaysFromSlots,
  buildStylingHistorySnapshot,
  evaluateAuthGatePolicy,
  mapRenderJobStatusToUnifiedState,
  resolveStageImages,
  slotsMapToAssignmentDto,
  type ModelStageSide,
  type ScanContextMeta,
  type ScanStageVisualLayer,
  type ScanTransitionMode,
  type ScanTransitionState,
  type ScanZone,
  type StylingHistorySnapshot,
  type UnifiedRenderState,
  type UnifiedSlotsMap,
} from '../unified-model-styling-state';

export interface StylingLatestStateView {
  studioModels: StudioModelDto[];
  activePreset: StorefrontLookbookPresetDto | null;
  activeStudioModel: StudioModelDto | null;
  genderSwitchMode: GenderSwitchMode;
  activeSide: ModelStageSide;
  slotsMap: UnifiedSlotsMap;
  comboHash: string | null;
  comboRecord: ModelOutfitComboDto | null;
  hotspots: OutfitHotspotPinDto[];
  accessoryOverlay: AccessoryOverlayLayerDto | null;
  stageOverlays: AccessoryOverlayLayerDto[];
  tier2ResultImageUrl: string | null;
  activeFrontImageUrl: string | null;
  isCustomizedFromPreset: boolean;
  activeRenderJobId: string | null;
  isAuthenticated: boolean;
  scanTransition: ScanTransitionState;
}

export interface UseModelStylingTier2RenderParams {
  isAuthenticated: boolean;
  activeRenderJobId: string | null;
  latestRef: MutableRefObject<StylingLatestStateView>;
  isMountedRef: MutableRefObject<boolean>;
  scanSeqRef: MutableRefObject<number>;
  pendingTier2ScanRef: MutableRefObject<ScanContextMeta | null>;
  tier2RequestAbortRef: MutableRefObject<AbortController | null>;
  tier2DebounceTimerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>;
  setRenderTier: Dispatch<SetStateAction<ModelRenderTier>>;
  setQueuePosition: Dispatch<SetStateAction<number | null>>;
  setActiveRenderJobId: Dispatch<SetStateAction<string | null>>;
  setTier2ResultImageUrl: Dispatch<SetStateAction<string | null>>;
  setComboRecord: Dispatch<SetStateAction<ModelOutfitComboDto | null>>;
  setHotspots: Dispatch<SetStateAction<OutfitHotspotPinDto[]>>;
  setAccessoryOverlay: Dispatch<SetStateAction<AccessoryOverlayLayerDto | null>>;
  setStageOverlays: Dispatch<SetStateAction<AccessoryOverlayLayerDto[]>>;
  setSlotsMap: Dispatch<SetStateAction<UnifiedSlotsMap>>;
  setRenderState: Dispatch<SetStateAction<UnifiedRenderState>>;
  setRenderError: Dispatch<SetStateAction<string | null>>;
  setRequiresLoginForTier2: Dispatch<SetStateAction<boolean>>;
  setAuthPromptNoticeVi: Dispatch<SetStateAction<string | null>>;
  cancelPendingTier2Work: () => void;
  captureCurrentVisualLayer: () => ScanStageVisualLayer;
  commitHistoryPush: (snapshot: StylingHistorySnapshot) => void;
  enterAwaitingAiLaserLoop: (meta: ScanContextMeta) => void;
  enterWipingReveal: (params: {
    seq: number;
    transitionMode: ScanTransitionMode;
    targetScanZone: ScanZone;
    scanningCardProductId: string | null;
    scanningLabelVi: string | null;
    previousLayer: ScanStageVisualLayer;
    incomingLayer: ScanStageVisualLayer;
  }) => void;
  preloadImageUrl: (url: string | null | undefined) => Promise<unknown>;
  resetScanTransitionToIdle: (expectedSeq?: number) => void;
  requireAuthForService: (intent: PendingServiceIntent) => void;
}

export function useModelStylingTier2Render(
  params: UseModelStylingTier2RenderParams,
) {
  const {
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
  } = params;

  const applyRenderJobUpdate = useCallback(
    (payload: {
      jobId?: string | null;
      comboHash?: string | null;
      status: ModelComboRenderStatus;
      renderTier?: ModelRenderTier;
      queuePosition?: number | null;
      resultImageUrl?: string | null;
      comboRecord?: ModelOutfitComboDto | null;
      accessoryOverlay?: AccessoryOverlayLayerDto | null;
      stageOverlays?: AccessoryOverlayLayerDto[];
      hotspots?: OutfitHotspotPinDto[];
      resolvedProducts?: StorefrontWardrobeCandidateDto[];
      errorMessage?: string | null;
    }): boolean => {
      const currentJobId = latestRef.current.activeRenderJobId;
      const currentComboHash = latestRef.current.comboHash;

      // Ignore stale events that belong to an older superseded combo/job
      if (
        currentJobId &&
        payload.jobId &&
        payload.jobId !== currentJobId &&
        currentComboHash &&
        payload.comboHash &&
        payload.comboHash !== currentComboHash
      ) {
        return false;
      }
      if (
        !currentJobId &&
        currentComboHash &&
        payload.comboHash &&
        payload.comboHash !== currentComboHash
      ) {
        return false;
      }

      if (payload.renderTier) {
        setRenderTier(payload.renderTier);
      }
      if (payload.queuePosition !== undefined) {
        setQueuePosition(payload.queuePosition);
      }

      if (
        payload.status === ModelComboRenderStatus.SUCCEEDED ||
        payload.status === ModelComboRenderStatus.CACHE_HIT
      ) {
        const resolvedFrontUrl =
          payload.resultImageUrl ?? payload.comboRecord?.frontImageUrl ?? null;
        const pendingScan = pendingTier2ScanRef.current;
        pendingTier2ScanRef.current = null;
        const previousLayer =
          pendingScan?.previousLayer ??
          latestRef.current.scanTransition.previousLayer ??
          captureCurrentVisualLayer();
        const seq = pendingScan?.seq ?? ++scanSeqRef.current;
        scanSeqRef.current = seq;
        const targetScanZone = pendingScan?.targetScanZone ?? 'FULL_BODY';
        const transitionMode =
          pendingScan?.transitionMode ?? 'VERTICAL_MASK_WIPE';

        setActiveRenderJobId(null);
        setQueuePosition(null);

        void preloadImageUrl(resolvedFrontUrl).then(() => {
          if (!isMountedRef.current || scanSeqRef.current !== seq) {
            return;
          }

          const cur = latestRef.current;
          const nextComboRecord = payload.comboRecord ?? cur.comboRecord;
          const nextTier2Url = resolvedFrontUrl ?? cur.tier2ResultImageUrl;
          const nextHotspots =
            payload.hotspots && payload.hotspots.length > 0
              ? payload.hotspots
              : payload.comboRecord?.hotspots &&
                  payload.comboRecord.hotspots.length > 0
                ? payload.comboRecord.hotspots
                : cur.hotspots;
          const nextSlots =
            payload.resolvedProducts && payload.resolvedProducts.length > 0
              ? buildSlotCardsFromResolvedProducts(
                  payload.resolvedProducts,
                  cur.slotsMap,
                )
              : cur.slotsMap;
          const nextStageOverlays = buildStageOverlaysFromSlots(
            cur.activeStudioModel,
            nextSlots,
            payload.stageOverlays ?? cur.stageOverlays,
          );
          const nextOverlay =
            payload.accessoryOverlay !== undefined
              ? payload.accessoryOverlay
              : (buildAccessoryOverlayFromSlots(
                  cur.activeStudioModel,
                  nextSlots,
                  nextStageOverlays,
                ) ?? cur.accessoryOverlay);

          if (resolvedFrontUrl) {
            setTier2ResultImageUrl(resolvedFrontUrl);
          }
          if (payload.comboRecord) {
            setComboRecord(payload.comboRecord);
          }
          if (
            (payload.hotspots && payload.hotspots.length > 0) ||
            (payload.comboRecord?.hotspots &&
              payload.comboRecord.hotspots.length > 0)
          ) {
            setHotspots(nextHotspots);
          }
          setAccessoryOverlay(nextOverlay);
          setStageOverlays(nextStageOverlays);
          if (payload.resolvedProducts && payload.resolvedProducts.length > 0) {
            setSlotsMap(nextSlots);
          }
          setRenderState('TIER1_READY');
          setRenderError(null);
          setRequiresLoginForTier2(false);
          setAuthPromptNoticeVi(null);

          const nextImages = resolveStageImages({
            comboRecord: nextComboRecord,
            tier2ResultImageUrl: nextTier2Url,
            activePreset: cur.activePreset,
            activeStudioModel: cur.activeStudioModel,
            isCustomizedFromPreset: cur.isCustomizedFromPreset,
          });

          commitHistoryPush(
            buildStylingHistorySnapshot({
              studioModel: cur.activeStudioModel,
              genderSwitchMode: cur.genderSwitchMode,
              activePresetId: cur.activePreset?.id ?? null,
              isCustomizedFromPreset: cur.isCustomizedFromPreset,
              comboHash: payload.comboHash ?? cur.comboHash,
              comboRecord: nextComboRecord,
              slotsMap: nextSlots,
              hotspots: nextHotspots,
              accessoryOverlay: nextOverlay,
              stageOverlays: nextStageOverlays,
              tier2ResultImageUrl: nextTier2Url,
              frontImageUrl: nextImages.frontImageUrl,
              backImageUrl: nextImages.backImageUrl,
            }),
          );

          if (previousLayer.frontImageUrl) {
            enterWipingReveal({
              seq,
              transitionMode,
              targetScanZone,
              scanningCardProductId:
                pendingScan?.scanningCardProductId ?? null,
              scanningLabelVi: pendingScan?.scanningLabelVi ?? null,
              previousLayer,
              incomingLayer: {
                frontImageUrl: nextImages.frontImageUrl,
                backImageUrl: nextImages.backImageUrl,
                studioModelId: cur.activeStudioModel?.id ?? null,
                modelGender:
                  cur.activeStudioModel?.gender ?? ModelGender.MALE,
                accessoryOverlay: nextOverlay,
                stageOverlays: nextStageOverlays,
              },
            });
          } else {
            resetScanTransitionToIdle(seq);
          }
        });

        return true;
      }

      if (payload.status === ModelComboRenderStatus.FAILED) {
        pendingTier2ScanRef.current = null;
        resetScanTransitionToIdle();
        setRenderState('TIER2_FAILED');
        setRenderError(
          payload.errorMessage?.trim() ||
            'AI chưa thể kết xuất bộ phối này. Vui lòng thử lại.',
        );
        setActiveRenderJobId(null);
        setQueuePosition(null);
        return true;
      }

      if (payload.status === ModelComboRenderStatus.CANCELLED_SUPERSEDED) {
        if (!payload.jobId || payload.jobId === currentJobId) {
          pendingTier2ScanRef.current = null;
          resetScanTransitionToIdle();
          setActiveRenderJobId(null);
          setQueuePosition(null);
        }
        return true;
      }

      setRenderState(mapRenderJobStatusToUnifiedState(payload.status));
      return false;
    },
    [
      captureCurrentVisualLayer,
      commitHistoryPush,
      enterWipingReveal,
      isMountedRef,
      latestRef,
      pendingTier2ScanRef,
      preloadImageUrl,
      resetScanTransitionToIdle,
      scanSeqRef,
      setAccessoryOverlay,
      setActiveRenderJobId,
      setAuthPromptNoticeVi,
      setComboRecord,
      setHotspots,
      setQueuePosition,
      setRenderError,
      setRenderState,
      setRenderTier,
      setRequiresLoginForTier2,
      setSlotsMap,
      setStageOverlays,
      setTier2ResultImageUrl,
    ],
  );

  // ==========================================================================
  // Tier-2 On-Demand Trigger (350ms debounce + 90s Auth Gate for Guests)
  // ==========================================================================

  const triggerTier2OnDemandRender = useCallback(
    (params: {
      studioModelId: string;
      modelGender: ModelGender;
      genderSwitchMode: GenderSwitchMode;
      slots: OutfitSlotAssignmentDto;
      comboHash: string | null;
      qualityMode?: ModelComboRenderQualityMode;
      forceRerender?: boolean;
      immediate?: boolean;
      slotsMapOverride?: UnifiedSlotsMap;
      activeModelLabel?: string;
      scanMeta?: ScanContextMeta;
    }) => {
      const buildRenderIntentPayload = () => {
        const cur = latestRef.current;
        const effectiveSlotsMap = params.slotsMapOverride ?? cur.slotsMap;
        const snapshot = buildSnapshotFromSlotsMap({
          activePresetId: cur.activePreset?.id ?? null,
          activeStudioModelId: params.studioModelId,
          activeModelGender: params.modelGender,
          genderSwitchMode: params.genderSwitchMode,
          viewSide: cur.activeSide,
          slotsMap: effectiveSlotsMap,
          fallbackSlotsDto: params.slots,
        });
        const matchedModel = cur.studioModels.find(
          (m) => m.id === params.studioModelId,
        );
        const modelLabel =
          params.activeModelLabel ??
          matchedModel?.statsLabelVi ??
          'Người mẫu Nam TryVibe';
        return {
          type: 'MODEL_STYLING_RENDER_COMBO' as const,
          snapshot,
          comboHash: params.comboHash,
          qualityMode: params.qualityMode ?? 'fast',
          forceRerender: params.forceRerender ?? false,
          productTitle:
            cur.activePreset?.titleVi ?? 'Bộ tự phối trên Người mẫu',
          ...(cur.activeFrontImageUrl
            ? { thumbnailUrl: cur.activeFrontImageUrl }
            : {}),
          modelLabel,
          returnPath: snapshot.returnPath,
          createdAt: Date.now(),
        };
      };

      const authed =
        latestRef.current.isAuthenticated ||
        Boolean(getStoredSession()?.accessToken);
      const gateDecision = evaluateAuthGatePolicy({
        action: 'TRIGGER_TIER2_RENDER',
        isAuthenticated: authed,
        cacheHit: false,
      });

      if (gateDecision.requiresAuth) {
        cancelPendingTier2Work();
        pendingTier2ScanRef.current = null;
        resetScanTransitionToIdle();
        setRequiresLoginForTier2(true);
        setAuthPromptNoticeVi(
          gateDecision.reasonVi ?? TIER2_AUTH_GATE_REASON_VI,
        );
        setRenderTier(ModelRenderTier.TIER2_ONDEMAND_AI);
        setRenderState('IDLE');

        requireAuthForService(buildRenderIntentPayload());
        return;
      }

      cancelPendingTier2Work();
      setRequiresLoginForTier2(false);
      setAuthPromptNoticeVi(null);
      setRenderError(null);
      setRenderTier(ModelRenderTier.TIER2_ONDEMAND_AI);
      setRenderState('TIER2_QUEUED');

      const effectiveScanMeta: ScanContextMeta = params.scanMeta ?? {
        seq: ++scanSeqRef.current,
        previousLayer: captureCurrentVisualLayer(),
        targetScanZone: 'FULL_BODY',
        transitionMode: 'VERTICAL_MASK_WIPE',
        scanningCardProductId: null,
        scanningLabelVi:
          latestRef.current.activePreset?.titleVi ?? 'Bộ phối AI',
        actionKind: 'SELECT_GARMENT',
      };
      enterAwaitingAiLaserLoop(effectiveScanMeta);

      const dispatchRender = async () => {
        const controller = new AbortController();
        tier2RequestAbortRef.current = controller;
        try {
          const response: StorefrontModelComboRenderResponseDto =
            await requestModelComboRender(
              {
                studioModelId: params.studioModelId,
                slots: params.slots,
                topProductId: params.slots.topProductId ?? null,
                bottomProductId: params.slots.bottomProductId ?? null,
                onePieceProductId: params.slots.onePieceProductId ?? null,
                outerwearProductId: params.slots.outerwearProductId ?? null,
                accessoryProductId: params.slots.accessoryProductId ?? null,
                genderSwitchMode: params.genderSwitchMode,
                qualityMode: params.qualityMode ?? 'fast',
                forceRerender: params.forceRerender ?? false,
              },
              controller.signal,
            );

          if (controller.signal.aborted) return;

          const isTerminal = applyRenderJobUpdate(response);
          if (!isTerminal && response.jobId) {
            setActiveRenderJobId(response.jobId);
          }
        } catch (err) {
          if (controller.signal.aborted || isModelStylingAbortError(err)) {
            return;
          }
          pendingTier2ScanRef.current = null;
          resetScanTransitionToIdle(effectiveScanMeta.seq);
          if (
            isModelStylingApiError(err) &&
            (err.status === 401 || err.code === 'AUTH_REQUIRED_FOR_SERVICE')
          ) {
            setRequiresLoginForTier2(true);
            setAuthPromptNoticeVi(TIER2_AUTH_GATE_REASON_VI);
            setRenderState('IDLE');
            requireAuthForService(buildRenderIntentPayload());
            return;
          }

          setRenderState('TIER2_FAILED');
          setRenderError(
            isModelStylingApiError(err)
              ? err.message
              : 'Không thể kết nối AI kết xuất tổ hợp trang phục.',
          );
        }
      };

      if (params.immediate) {
        void dispatchRender();
      } else {
        tier2DebounceTimerRef.current = setTimeout(() => {
          tier2DebounceTimerRef.current = null;
          void dispatchRender();
        }, TIER2_DEBOUNCE_MS);
      }
    },
    [
      applyRenderJobUpdate,
      cancelPendingTier2Work,
      captureCurrentVisualLayer,
      enterAwaitingAiLaserLoop,
      latestRef,
      pendingTier2ScanRef,
      requireAuthForService,
      resetScanTransitionToIdle,
      scanSeqRef,
      setActiveRenderJobId,
      setAuthPromptNoticeVi,
      setRenderError,
      setRenderState,
      setRenderTier,
      setRequiresLoginForTier2,
      tier2DebounceTimerRef,
      tier2RequestAbortRef,
    ],
  );

  // ==========================================================================

  // Recursive setTimeout(2500ms) Fallback Poller (cancelled + clearTimeout + AbortController)
  // ==========================================================================

  useEffect(() => {
    if (!activeRenderJobId || !isAuthenticated) {
      return undefined;
    }

    let cancelled = false;
    let pollTimeoutId: ReturnType<typeof setTimeout> | null = null;
    const pollAbortController = new AbortController();

    const scheduleNextPoll = () => {
      if (cancelled) return;
      pollTimeoutId = setTimeout(() => {
        void runPollTick();
      }, TIER2_POLL_INTERVAL_MS);
    };

    const runPollTick = async () => {
      if (cancelled || pollAbortController.signal.aborted) {
        return;
      }
      try {
        const job = await fetchModelComboRenderJob(
          activeRenderJobId,
          pollAbortController.signal,
        );
        if (cancelled) return;
        const isTerminal = applyRenderJobUpdate(job);
        if (!isTerminal && !cancelled) {
          scheduleNextPoll();
        }
      } catch (err) {
        if (cancelled || isModelStylingAbortError(err)) {
          return;
        }
        if (
          isModelStylingApiError(err) &&
          (err.status === 401 || err.code === 'AUTH_REQUIRED_FOR_SERVICE')
        ) {
          setRequiresLoginForTier2(true);
          setRenderState('TIER2_FAILED');
          setRenderError(err.message);
          setActiveRenderJobId(null);
          return;
        }
        scheduleNextPoll();
      }
    };

    scheduleNextPoll();

    return () => {
      cancelled = true;
      if (pollTimeoutId !== null) {
        clearTimeout(pollTimeoutId);
      }
      pollAbortController.abort();
    };
  }, [
    activeRenderJobId,
    applyRenderJobUpdate,
    isAuthenticated,
    setActiveRenderJobId,
    setRenderError,
    setRenderState,
    setRequiresLoginForTier2,
  ]);

  // ==========================================================================

  const retryTier2Render = useCallback(
    (qualityMode: ModelComboRenderQualityMode = 'fast') => {
      const model = latestRef.current.activeStudioModel;
      if (!model) return;
      const scanMeta: ScanContextMeta = {
        seq: ++scanSeqRef.current,
        previousLayer: captureCurrentVisualLayer(),
        targetScanZone: 'FULL_BODY',
        transitionMode: 'VERTICAL_MASK_WIPE',
        scanningCardProductId: null,
        scanningLabelVi:
          latestRef.current.activePreset?.titleVi ?? 'Kết xuất lại bộ phối AI',
        actionKind: 'SELECT_GARMENT',
      };
      triggerTier2OnDemandRender({
        studioModelId: model.id,
        modelGender: model.gender,
        genderSwitchMode: latestRef.current.genderSwitchMode,
        slots: slotsMapToAssignmentDto(latestRef.current.slotsMap),
        comboHash: latestRef.current.comboHash,
        qualityMode,
        forceRerender: false,
        immediate: true,
        scanMeta,
      });
    },
    [captureCurrentVisualLayer, latestRef, scanSeqRef, triggerTier2OnDemandRender],
  );

  return {
    applyRenderJobUpdate,
    triggerTier2OnDemandRender,
    retryTier2Render,
  };
}
