'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { Socket } from 'socket.io-client';
import {
  GarmentLayerCategory,
  TRYON_STREAM_MAX_SECONDS,
  TryOnSignalType,
  requiresFullBodyFraming,
  type TryOnCapabilitiesDTO,
  type TryOnMultiLayerScanResponse,
} from '@atelier/contracts';
import { showAtelierToast } from '@/components/AtelierToastProvider';
import { createStorefrontSocket } from '@/lib/realtime';
import type { SilhouetteGateTone } from './AnywearSilhouetteGate';
import { CameraGarmentScannerOverlay } from './CameraGarmentScannerOverlay';
import {
  createVideoPoseLandmarkerSafe,
  type LightweightPoseHandle,
  type RawMediaPipeLandmark,
} from './lib/poseLandmarkerLoader';
import {
  buildOutfitCollageSheet,
  buildOutfitSignature,
  cleanAndNormalizeCustomGarmentImage,
  extractDroppedOrPastedImageSource,
} from './lib/outfitCollage';
import { OpticalBlurVeil } from './OpticalBlurVeil';
import {
  PoseLandmarkSmoother,
  TryOnSynthesisError,
  captureScoredVideoSnapshot,
  connectDecartLiveMirror,
  createCanvasVideoRecorder,
  createOptimalLiveGarmentRenderer,
  emitTryOnDemandSignal,
  fetchLiveGarmentRig,
  inspectTryOnVision,
  isAbortError,
  isDecartLiveTokenError,
  mapMultiLayerScanToGarmentPayloads,
  parseTryVibeGarmentDragData,
  pickBestRecorderMimeType,
  prepareVisionDataUrlFromCustomInput,
  requestLiveStreamOffer,
  resolveDecartRealtimeModel,
  scanMultiLayerGarmentSet,
  synthesizeLiveMirrorFrame,
  type CanvasVideoRecorderHandle,
  type DecartGarmentDescriptor,
  type DecartLiveMirrorHandle,
  type DecartTokenMeta,
  type LiveGarmentFitMode,
  type LiveGarmentRigLayerLike,
  type LiveMirrorCanvasRenderer,
  type NormalizedPoseLandmark,
  type TryOnDragGarmentPayload,
  type TryOnSynthesisGarmentInput,
  type TryOnSynthesisProgress,
  type VideoSnapshotResult,
} from './vton';
import {
  computeAspectCoverCrop,
  remapLandmarksForAspectCover,
} from './vton/liveGarmentMeshRenderer';

export interface LiveVideoMirrorSlotProps {
  capabilities: (TryOnCapabilitiesDTO & { selfHostedOnly?: boolean }) | null;
  privacyConsent: boolean;
  onPrivacyConsentChange: (checked: boolean) => void;
  activeGarments: TryOnSynthesisGarmentInput[];
  quickSwapGarments?: TryOnSynthesisGarmentInput[];
  headers?: Record<string, string>;
  onSwitchToOfflineHd: () => void;
  onHotSwapGarment?: (garment: TryOnSynthesisGarmentInput) => void;
  onGarmentPayloadDrop?: (payload: TryOnDragGarmentPayload) => void;
  onMultiLayerGarmentDrop?: (
    payloads: TryOnDragGarmentPayload[],
    scanResponse: TryOnMultiLayerScanResponse,
  ) => void;
  /** Invoked when user clicks "♡ Lưu Look" or 0:00 countdown finishes -> pushes EXIF-free 768x1024 snapshot into CompactCompareBar */
  onSnapshotCaptured?: (snapshot: {
    dataUrl: string;
    title: string;
    garmentSummary: string;
    productId?: string;
    variantId?: string;
    colorName?: string;
    source?: 'live_video';
  }) => void;
  /** Captures a clean webcam portrait and switches straight to HD CatVTON MPS synthesis */
  onCaptureToHdCatVton?: (snapshotDataUrl: string) => void;
  onCameraActiveChange?: (active: boolean) => void;
}

type StreamPhase =
  | 'idle'
  | 'connecting'
  | 'live'
  | 'live_smooth'
  | 'live_cpu'
  | 'expired'
  | 'setup_guide';

const HOT_SWAP_MIN_VEIL_MS = 1850;
const VISIBILITY_DISCONNECT_TOAST =
  'Đã tạm dừng Gương Video khi chuyển tab để tiết kiệm lượt sử dụng';
const POSE_CANVAS_W = 256;
const POSE_CANVAS_H = 340;
const FIT_MODE_OPTIONS: ReadonlyArray<{
  id: LiveGarmentFitMode;
  label: string;
}> = [
  { id: 'slim', label: 'Ôm' },
  { id: 'regular', label: 'Vừa' },
  { id: 'relaxed', label: 'Rộng' },
];
const RECORD_DURATION_OPTIONS = [5, 10, 15] as const;
type RecordDurationSec = (typeof RECORD_DURATION_OPTIONS)[number];
const AUTO_HD_STILLNESS_MS = 2500;
const AUTO_HD_DISPLACEMENT_MAX = 0.008;
const AUTO_HD_COOLDOWN_MS = 12000;

function formatTimerSec(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function mapSlotToLayerCategory(
  slot: TryOnSynthesisGarmentInput['slot'],
): GarmentLayerCategory {
  if (slot === 'lower') return GarmentLayerCategory.LOWER;
  if (slot === 'onePiece') return GarmentLayerCategory.OVERALL;
  if (slot === 'outerwear') return GarmentLayerCategory.OUTERWEAR;
  return GarmentLayerCategory.UPPER;
}

function buildGarmentSignature(
  garment: TryOnSynthesisGarmentInput | null | undefined,
): string {
  if (!garment) return '';
  return `${garment.productId}|${garment.variantId}|${garment.garmentRgbaDataUrl ?? garment.garmentImageUrl}`;
}

function evaluateLiveProximity(
  landmarks: ReadonlyArray<RawMediaPipeLandmark> | undefined,
  fullBodyRequired: boolean,
): { isTooClose: boolean; aligned: boolean; tone: SilhouetteGateTone; hint: string } {
  if (!landmarks || landmarks.length < 25) {
    return {
      isTooClose: false,
      aligned: false,
      tone: 'neutral',
      hint: fullBodyRequired
        ? 'Đứng cách gương 1.5m–2m để thấy rõ toàn thân'
        : 'Đứng chính diện giữa gương để AI nhận diện hai vai rõ nét',
    };
  }

  const nose = landmarks[0];
  const ls = landmarks[11];
  const rs = landmarks[12];
  const lh = landmarks[23];
  const rh = landmarks[24];

  const shouldersVisible =
    Boolean(nose && ls && rs) &&
    (nose?.visibility ?? 0) >= 0.58 &&
    (ls?.visibility ?? 0) >= 0.58 &&
    (rs?.visibility ?? 0) >= 0.58;

  if (!shouldersVisible || !ls || !rs) {
    return {
      isTooClose: true,
      aligned: false,
      tone: 'amber',
      hint: 'Bạn đang ngồi/đứng quá sát camera — hãy lùi lại 1 bước để hiện rõ hai vai',
    };
  }

  const leftX = Math.min(ls.x, rs.x);
  const rightX = Math.max(ls.x, rs.x);
  const shoulderWidth = Math.hypot(rightX - leftX, (ls.y - rs.y) * 0.75);

  const hipsVisible =
    Boolean(lh && rh) &&
    (lh?.visibility ?? 0) >= 0.4 &&
    (rh?.visibility ?? 0) >= 0.4 &&
    (lh?.y ?? 1.2) <= 0.99 &&
    (rh?.y ?? 1.2) <= 0.99;

  if (fullBodyRequired && (!hipsVisible || shoulderWidth > 0.48)) {
    return {
      isTooClose: true,
      aligned: false,
      tone: 'amber',
      hint: 'Mẫu Set phối / Quần Nam cần lấy rộng hơn — lùi lại 1 bước để thấy eo và thân dưới',
    };
  }

  if (
    shoulderWidth > 0.64 ||
    leftX < 0.04 ||
    rightX > 0.96 ||
    (nose?.y ?? 0.2) < 0.01 ||
    ls.y > 0.95 ||
    rs.y > 0.95
  ) {
    return {
      isTooClose: true,
      aligned: false,
      tone: 'amber',
      hint: 'Lùi lại 1 bước (~90cm–1.2m) để gương Video AI dựng dáng áo tự nhiên nhất',
    };
  }

  return {
    isTooClose: false,
    aligned: true,
    tone: 'gold',
    hint: 'Khung dáng chuẩn · Gương Động 30 FPS sẵn sàng',
  };
}

/**
 * Pure Generative Cloud WebRTC Live Video Mirror (`Gương Video Động · 25–30 FPS`):
 * - Connects to real generative video world-model (`Decart Lucy VTON` / `fal.ai` / Remote 24GB+ GPU `:4029`)
 * - 0:40 Free-Credit Saver circuit breaker + Anywear `Step back` silhouette gate
 * - Multi-Garment Outfit Sheet + Drag & Drop / Ctrl+V + `📷 Quét áo thật qua Cam`
 * - Honest fallback CTA to `✦ Gương AI Tĩnh HD · GPU Local (0đ)` (ZERO fake 2D AR paste!)
 */
const SMOOTH_Z_ORDER: Record<TryOnSynthesisGarmentInput['slot'], number> = {
  lower: 1,
  onePiece: 2,
  upper: 3,
  outerwear: 4,
};

function buildFallbackRigLayersFromGarments(
  garments: ReadonlyArray<TryOnSynthesisGarmentInput>,
): LiveGarmentRigLayerLike[] {
  return garments
    .slice(0, 3)
    .map((g) => ({
      productId: g.productId,
      variantId: g.variantId,
      name: g.name,
      slot: g.slot,
      zOrder: SMOOTH_Z_ORDER[g.slot] ?? 3,
      sleeveStyle: g.sleeveStyle ?? 'short_sleeve',
      garmentRgbaDataUrl: g.garmentRgbaDataUrl ?? g.garmentImageUrl,
      model3dUrl: g.model3dUrl ?? null,
      meshGrid: { cols: 10, rows: 14 },
      luminanceMean: 155,
      ...(g.garmentBounds
        ? {
            anchorRig: {
              shoulderLeft: { x: 0.25, y: 0.16 },
              shoulderRight: { x: 0.75, y: 0.16 },
              hipLeft: { x: 0.3, y: 0.88 },
              hipRight: { x: 0.7, y: 0.88 },
              neckCenter: { x: 0.5, y: 0.1 },
              sleeveLeftTip: { x: 0.08, y: 0.45 },
              sleeveRightTip: { x: 0.92, y: 0.45 },
              garmentBounds: g.garmentBounds,
            },
          }
        : {}),
    }))
    .sort((a, b) => (a.zOrder ?? 3) - (b.zOrder ?? 3));
}

export function LiveVideoMirrorSlot({
  capabilities,
  privacyConsent,
  onPrivacyConsentChange,
  activeGarments,
  quickSwapGarments = [],
  headers,
  onSwitchToOfflineHd,
  onHotSwapGarment,
  onGarmentPayloadDrop,
  onMultiLayerGarmentDrop,
  onSnapshotCaptured,
  onCaptureToHdCatVton,
  onCameraActiveChange,
}: LiveVideoMirrorSlotProps) {
  const streamMaxSeconds = Math.min(
    TRYON_STREAM_MAX_SECONDS,
    Math.max(10, capabilities?.streamMaxSeconds ?? TRYON_STREAM_MAX_SECONDS),
  );
  const streamAvailable = Boolean(
    capabilities?.streamVtonAvailable || capabilities?.realtimeVideoAvailable,
  );
  const canUseLocalCpuLive = Boolean(
    capabilities?.hdImageVtonAvailable || capabilities?.smoothLiveMirror60Fps,
  );
  const localCpuLiveAvailable = Boolean(
    !streamAvailable && canUseLocalCpuLive,
  );
  const smoothLiveAvailable = Boolean(
    canUseLocalCpuLive && capabilities?.smoothLiveMirror60Fps !== false,
  );
  const preferSmoothLocalFirst = Boolean(
    smoothLiveAvailable && (capabilities?.selfHostedOnly || !streamAvailable),
  );
  const liveProvider =
    capabilities?.liveVideoProvider ?? (streamAvailable ? 'decart_lucy' : 'none');
  const liveModelName = capabilities?.liveVideoModel || 'lucy-vton-latest';

  const primaryGarment = activeGarments[0] ?? null;
  const baseOutfitSig = buildOutfitSignature(activeGarments);
  const outfitSignature = baseOutfitSig
    ? `${baseOutfitSig}|m3d:${activeGarments.map((g) => g.model3dUrl ?? '').join(',')}`
    : '';
  const fullBodyRequired = activeGarments.some(
    (g) =>
      requiresFullBodyFraming(g.garmentCategory) ||
      g.slot === 'lower' ||
      g.slot === 'onePiece',
  );

  const [phase, setPhase] = useState<StreamPhase>(() =>
    streamAvailable || localCpuLiveAvailable ? 'idle' : 'setup_guide',
  );
  const [cpuFrameUrl, setCpuFrameUrl] = useState<string | null>(null);
  const [cpuSynthesizing, setCpuSynthesizing] = useState(false);
  const [cpuAutoSync, setCpuAutoSync] = useState(true);
  const [cpuShowCameraOnly, setCpuShowCameraOnly] = useState(false);
  const [cpuLatencyMs, setCpuLatencyMs] = useState<number | null>(null);
  const [cpuErrorMsg, setCpuErrorMsg] = useState<string | null>(null);
  // Smooth 3D 60 FPS Live Mirror state (MediaPipe Pose + One-Euro + Volumetric 3D / GLB + MediaRecorder)
  const [fitMode, setFitMode] = useState<LiveGarmentFitMode>('regular');
  const [autoHdOnStillness, setAutoHdOnStillness] = useState<boolean>(false);
  const [recordDurationSec, setRecordDurationSec] =
    useState<RecordDurationSec>(5);
  const [smoothShowOriginal, setSmoothShowOriginal] = useState<boolean>(false);
  const [smoothRigLoading, setSmoothRigLoading] = useState<boolean>(false);
  const [smoothGuestRigHint, setSmoothGuestRigHint] = useState<boolean>(false);
  const [hdHandoffPending, setHdHandoffPending] = useState<boolean>(false);
  const [smoothRecording, setSmoothRecording] = useState<boolean>(false);
  const [smoothRecRemainingSec, setSmoothRecRemainingSec] = useState<number>(5);
  const [recordedPreview, setRecordedPreview] = useState<{
    url: string;
    extension: 'mp4' | 'webm';
    durationMs: number;
    sizeBytes: number;
  } | null>(null);
  const [remainingSec, setRemainingSec] = useState<number>(streamMaxSeconds);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [setupReasonMessage, setSetupReasonMessage] = useState<string | null>(null);
  const [setupErrorCode, setSetupErrorCode] = useState<string | null>(null);
  const [remoteStreamReady, setRemoteStreamReady] = useState(false);
  const [localPreviewActive, setLocalPreviewActive] = useState(false);
  const [connectionLabel, setConnectionLabel] = useState<string>('25–30 FPS');
  const [tokenMeta, setTokenMeta] = useState<DecartTokenMeta | null>(null);
  const [scannerOpen, setScannerOpen] = useState(false);

  // Instant Live Hot-Swap + OpticalBlurVeil state (Cloud WebRTC mode)
  const [hotSwapping, setHotSwapping] = useState(false);
  const [hotSwappingId, setHotSwappingId] = useState<string | null>(null);
  const [hotSwapProgress, setHotSwapProgress] =
    useState<TryOnSynthesisProgress | null>(null);
  const [hotSwapResultKey, setHotSwapResultKey] = useState<string>('live-initial');
  const [activeSwapLabel, setActiveSwapLabel] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [autoCaptureOnFinish, setAutoCaptureOnFinish] = useState(true);
  const [multiLayerScanning, setMultiLayerScanning] = useState(false);
  const [multiLayerBadgeInfo, setMultiLayerBadgeInfo] = useState<{
    layerCount: number;
    labels: string[];
    aiProvider?: 'ollama_vision' | 'heuristic_fallback';
  } | null>(null);

  // Compact live proximity state (ref-guarded to avoid redundant React re-renders)
  const [poseTooClose, setPoseTooClose] = useState(false);
  const [poseGatePassed, setPoseGatePassed] = useState(false);
  const [poseGuideTone, setPoseGuideTone] =
    useState<SilhouetteGateTone>('neutral');
  const [poseHint, setPoseHint] = useState<string>(
    'Đứng chính diện giữa gương · lùi nhẹ để hiện rõ hai vai',
  );
  const poseTooCloseRef = useRef(false);
  const poseGatePassedRef = useRef(false);
  const poseGuideToneRef = useRef<SilhouetteGateTone>('neutral');
  const poseHintRef = useRef(
    'Đứng chính diện giữa gương · lùi nhẹ để hiện rõ hai vai',
  );

  const setPoseTooCloseGuarded = useCallback((next: boolean) => {
    if (poseTooCloseRef.current !== next) {
      poseTooCloseRef.current = next;
      setPoseTooClose(next);
    }
  }, []);

  const setPoseGatePassedGuarded = useCallback((next: boolean) => {
    if (poseGatePassedRef.current !== next) {
      poseGatePassedRef.current = next;
      setPoseGatePassed(next);
    }
  }, []);

  const setPoseGuideToneGuarded = useCallback((next: SilhouetteGateTone) => {
    if (poseGuideToneRef.current !== next) {
      poseGuideToneRef.current = next;
      setPoseGuideTone(next);
    }
  }, []);

  const setPoseHintGuarded = useCallback((next: string) => {
    if (poseHintRef.current !== next) {
      poseHintRef.current = next;
      setPoseHint(next);
    }
  }, []);

  const customGarmentInputRef = useRef<HTMLInputElement | null>(null);
  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);
  const smoothCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const fpsTextRef = useRef<HTMLSpanElement | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);

  const smoothRafRef = useRef<number | null>(null);
  const smoothStartSeqRef = useRef<number>(0);
  const smoothPoseDetectorRef = useRef<LightweightPoseHandle | null>(null);
  const smoothSmootherRef = useRef<PoseLandmarkSmoother>(
    new PoseLandmarkSmoother({ minCutoff: 1.8, beta: 6.5, dCutoff: 1.5 }),
  );
  const smoothRendererRef = useRef<LiveMirrorCanvasRenderer | null>(null);
  const smoothRendererCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const smoothLayersRef = useRef<LiveGarmentRigLayerLike[]>([]);
  const smoothRigCacheRef = useRef<Map<string, LiveGarmentRigLayerLike[]>>(
    new Map(),
  );
  const smoothRigAbortRef = useRef<AbortController | null>(null);
  const smoothRecorderRef = useRef<CanvasVideoRecorderHandle | null>(null);
  const smoothRecordTimerRef = useRef<number | null>(null);
  const smoothRecordedUrlRef = useRef<string | null>(null);
  const smoothShowOriginalRef = useRef<boolean>(false);
  smoothShowOriginalRef.current = smoothShowOriginal;
  const fitModeRef = useRef<LiveGarmentFitMode>(fitMode);
  fitModeRef.current = fitMode;
  const autoHdOnStillnessRef = useRef<boolean>(autoHdOnStillness);
  autoHdOnStillnessRef.current = autoHdOnStillness;
  const recordDurationSecRef = useRef<RecordDurationSec>(recordDurationSec);
  recordDurationSecRef.current = recordDurationSec;
  const stillnessPrevAnchorsRef = useRef<Array<{ x: number; y: number }> | null>(
    null,
  );
  const stillnessSinceMsRef = useRef<number | null>(null);
  const autoHdLastTriggeredRef = useRef<{ sig: string; atMs: number } | null>(
    null,
  );
  const outfitSignatureRef = useRef<string>(outfitSignature);
  outfitSignatureRef.current = outfitSignature;
  const handleCaptureToHdCatVtonRef = useRef<() => void>(() => {});
  const smoothLastSigRef = useRef<string>('');
  const hdHandoffInFlightRef = useRef<boolean>(false);
  const fullBodyRequiredRef = useRef<boolean>(fullBodyRequired);
  fullBodyRequiredRef.current = fullBodyRequired;

  const decartHandleRef = useRef<DecartLiveMirrorHandle | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const socketRef = useRef<Socket | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const cpuAbortRef = useRef<AbortController | null>(null);
  const cpuAutoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cpuInFlightRef = useRef(false);
  const cpuLastSigRef = useRef<string>('');
  const activeGarmentsRef = useRef(activeGarments);
  activeGarmentsRef.current = activeGarments;
  const sessionIdRef = useRef<string | null>(null);
  const unmountedRef = useRef(false);
  const hotSwapSeqRef = useRef(0);
  const lastSwappedSigRef = useRef<string>('');
  const bestFrameRef = useRef<{ sig: string; frame: VideoSnapshotResult } | null>(
    null,
  );
  const autoCaptureOnFinishRef = useRef(autoCaptureOnFinish);
  autoCaptureOnFinishRef.current = autoCaptureOnFinish;
  const phaseRef = useRef<StreamPhase>(phase);
  phaseRef.current = phase;

  const stopCameraTracks = useCallback(() => {
    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch {
          // Ignore track stop errors
        }
      });
      localStreamRef.current = null;
    }
    if (localVideoRef.current) {
      localVideoRef.current.srcObject = null;
    }
    if (!unmountedRef.current) {
      setLocalPreviewActive(false);
    }
    onCameraActiveChange?.(false);
  }, [onCameraActiveChange]);

  const disconnectTransportOnly = useCallback(() => {
    if (timerRef.current !== null) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (cpuAutoTimerRef.current !== null) {
      clearTimeout(cpuAutoTimerRef.current);
      cpuAutoTimerRef.current = null;
    }
    if (cpuAbortRef.current) {
      try {
        cpuAbortRef.current.abort();
      } catch {
        // Ignore abort cleanup
      }
      cpuAbortRef.current = null;
    }
    cpuInFlightRef.current = false;
    if (smoothRafRef.current !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(smoothRafRef.current);
      smoothRafRef.current = null;
    }
    if (smoothRigAbortRef.current) {
      try {
        smoothRigAbortRef.current.abort();
      } catch {
        // Ignore rig abort errors
      }
      smoothRigAbortRef.current = null;
    }
    if (smoothRecordTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(smoothRecordTimerRef.current);
      smoothRecordTimerRef.current = null;
    }
    if (smoothRecorderRef.current) {
      try {
        smoothRecorderRef.current.cancel();
      } catch {
        // Ignore recorder cancel errors
      }
      smoothRecorderRef.current = null;
    }
    if (smoothPoseDetectorRef.current) {
      try {
        smoothPoseDetectorRef.current.close?.();
      } catch {
        // Ignore MediaPipe detector close errors
      }
      smoothPoseDetectorRef.current = null;
    }
    if (smoothRendererRef.current) {
      try {
        smoothRendererRef.current.dispose();
      } catch {
        // Ignore renderer cleanup errors
      }
      smoothRendererRef.current = null;
    }
    smoothRendererCanvasRef.current = null;
    smoothSmootherRef.current.reset();
    if (decartHandleRef.current) {
      try {
        decartHandleRef.current.disconnect();
      } catch {
        // Ignore SDK disconnect errors
      }
      decartHandleRef.current = null;
    }
    if (socketRef.current) {
      try {
        if (sessionIdRef.current) {
          socketRef.current.emit('tryon:stream:stop', {
            sessionId: sessionIdRef.current,
          });
        }
        socketRef.current.removeAllListeners();
        socketRef.current.disconnect();
      } catch {
        // Ignore socket teardown errors
      }
      socketRef.current = null;
    }
    if (pcRef.current) {
      try {
        pcRef.current.close();
      } catch {
        // Ignore peer close errors
      }
      pcRef.current = null;
    }
    if (remoteVideoRef.current) {
      remoteVideoRef.current.srcObject = null;
    }
    sessionIdRef.current = null;
    bestFrameRef.current = null;
    if (!unmountedRef.current) {
      setRemoteStreamReady(false);
      setHotSwapping(false);
      setHotSwappingId(null);
      setHotSwapProgress(null);
      setCpuSynthesizing(false);
      setCpuFrameUrl(null);
      setCpuErrorMsg(null);
      setSmoothRigLoading(false);
      setSmoothGuestRigHint(false);
      setSmoothRecording(false);
      setSmoothRecRemainingSec(recordDurationSecRef.current);
      stillnessPrevAnchorsRef.current = null;
      stillnessSinceMsRef.current = null;
    }
  }, []);

  const clearRecordedPreview = useCallback(() => {
    if (smoothRecordedUrlRef.current) {
      try {
        URL.revokeObjectURL(smoothRecordedUrlRef.current);
      } catch {
        // Ignore revoke errors
      }
      smoothRecordedUrlRef.current = null;
    }
    if (!unmountedRef.current) {
      setRecordedPreview(null);
    }
  }, []);

  const captureMoment = useCallback(
    (opts: { silentToast?: boolean; preferSharpest?: boolean } = {}): boolean => {
      if (phaseRef.current === 'live_smooth' && smoothCanvasRef.current) {
        let dataUrl = '';
        try {
          dataUrl = smoothCanvasRef.current.toDataURL('image/webp', 0.9);
          if (
            !dataUrl ||
            (!dataUrl.startsWith('data:image/webp') &&
              !dataUrl.startsWith('data:image/jpeg'))
          ) {
            dataUrl = smoothCanvasRef.current.toDataURL('image/jpeg', 0.92);
          }
        } catch {
          dataUrl = '';
        }
        if (dataUrl && dataUrl.length >= 64) {
          const summary = activeGarments
            .map((g) => `${g.name} · ${g.colorName}`)
            .join(' + ');
          const title =
            activeSwapLabel || primaryGarment?.name || 'Khoảnh khắc Gương 3D 60 FPS';
          if (primaryGarment?.productId) {
            emitTryOnDemandSignal({
              productId: primaryGarment.productId,
              skuId: primaryGarment.variantId,
              signalType: TryOnSignalType.LIVE_VIDEO_SNAPSHOT,
              headers,
            });
          }
          onSnapshotCaptured?.({
            dataUrl,
            title,
            garmentSummary: summary || 'Gương 3D 60 FPS · Cục bộ 0₫',
            productId: primaryGarment?.productId,
            variantId: primaryGarment?.variantId,
            colorName: primaryGarment?.colorName,
            source: 'live_video',
          });
          return true;
        }
      }

      if (phaseRef.current === 'live_cpu' && cpuFrameUrl) {
        const summary = activeGarments
          .map((g) => `${g.name} · ${g.colorName}`)
          .join(' + ');
        const title =
          activeSwapLabel || primaryGarment?.name || 'Khoảnh khắc Gương Trực Tiếp AI';
        if (primaryGarment?.productId) {
          emitTryOnDemandSignal({
            productId: primaryGarment.productId,
            skuId: primaryGarment.variantId,
            signalType: TryOnSignalType.LIVE_VIDEO_SNAPSHOT,
            headers,
          });
        }
        onSnapshotCaptured?.({
          dataUrl: cpuFrameUrl,
          title,
          garmentSummary: summary || 'Gương Trực Tiếp Cục Bộ · TryVibe',
          productId: primaryGarment?.productId,
          variantId: primaryGarment?.variantId,
          colorName: primaryGarment?.colorName,
          source: 'live_video',
        });
        return true;
      }

      const hasRemoteFrame = Boolean(
        remoteVideoRef.current && remoteVideoRef.current.videoWidth > 0,
      );
      const targetVideo = hasRemoteFrame
        ? remoteVideoRef.current
        : localVideoRef.current;

      const currentScored = captureScoredVideoSnapshot(targetVideo, {
        mirrorHorizontal: !hasRemoteFrame,
      });

      const currentSig =
        outfitSignature || buildGarmentSignature(primaryGarment);
      const cachedBest = bestFrameRef.current;
      const canUseCachedBest = Boolean(
        opts.preferSharpest &&
          cachedBest &&
          cachedBest.sig === currentSig &&
          Date.now() - cachedBest.frame.capturedAt <= 4500 &&
          (!currentScored ||
            cachedBest.frame.sharpnessScore >
              currentScored.sharpnessScore * 1.05),
      );

      const dataUrl = canUseCachedBest
        ? cachedBest!.frame.dataUrl
        : currentScored?.dataUrl ?? null;

      if (!dataUrl) {
        if (!opts.silentToast) {
          showAtelierToast(
            'Khung hình Video chưa sẵn sàng — hãy đợi 1 giây rồi chụp lại.',
            'warning',
          );
        }
        return false;
      }

      const summary = activeGarments
        .map((g) => `${g.name} · ${g.colorName}`)
        .join(' + ');
      const title =
        activeSwapLabel || primaryGarment?.name || 'Khoảnh khắc Gương Video AI';

      if (primaryGarment?.productId) {
        emitTryOnDemandSignal({
          productId: primaryGarment.productId,
          skuId: primaryGarment.variantId,
          sessionId: sessionIdRef.current ?? undefined,
          signalType: TryOnSignalType.LIVE_VIDEO_SNAPSHOT,
          headers,
        });
      }

      onSnapshotCaptured?.({
        dataUrl,
        title,
        garmentSummary: summary || 'Gương Video Trực Tiếp · TryVibe',
        productId: primaryGarment?.productId,
        variantId: primaryGarment?.variantId,
        colorName: primaryGarment?.colorName,
        source: 'live_video',
      });
      return true;
    },
    [
      activeGarments,
      activeSwapLabel,
      cpuFrameUrl,
      headers,
      onSnapshotCaptured,
      outfitSignature,
      primaryGarment,
    ],
  );

  const stopLiveSession = useCallback(
    (
      opts: {
        captureSnap?: boolean;
        keepLocalPreview?: boolean;
        nextPhase?: StreamPhase;
        note?: string | null;
      } = {},
    ) => {
      if (opts.captureSnap) {
        captureMoment({ silentToast: true, preferSharpest: true });
      }
      disconnectTransportOnly();
      if (!opts.keepLocalPreview) {
        stopCameraTracks();
      }
      if (!unmountedRef.current) {
        const defaultIdlePhase: StreamPhase =
          streamAvailable || localCpuLiveAvailable ? 'idle' : 'setup_guide';
        const resolvedNextPhase = opts.nextPhase ?? defaultIdlePhase;
        phaseRef.current = resolvedNextPhase;
        setPhase(resolvedNextPhase);
        setRemainingSec(streamMaxSeconds);
        setPoseTooCloseGuarded(false);
        setPoseGatePassedGuarded(false);
        if (opts.note !== undefined) {
          setStatusNote(opts.note);
        }
      }
    },
    [
      captureMoment,
      disconnectTransportOnly,
      localCpuLiveAvailable,
      setPoseGatePassedGuarded,
      setPoseTooCloseGuarded,
      stopCameraTracks,
      streamAvailable,
      streamMaxSeconds,
    ],
  );

  // Sync Cloud WebRTC / Local CPU live mirror readiness vs setup_guide
  useEffect(() => {
    if (phase === 'idle' && !streamAvailable && !localCpuLiveAvailable) {
      setPhase('setup_guide');
    } else if (
      phase === 'setup_guide' &&
      (streamAvailable || localCpuLiveAvailable) &&
      !setupReasonMessage
    ) {
      setPhase('idle');
    }
  }, [localCpuLiveAvailable, phase, setupReasonMessage, streamAvailable]);

  // Guaranteed hardware & WebRTC teardown on unmount
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      clearRecordedPreview();
      disconnectTransportOnly();
      stopCameraTracks();
    };
  }, [clearRecordedPreview, disconnectTransportOnly, stopCameraTracks]);

  // Free-Credit Saver #2: Auto-disconnect on tab switch / minimize (`visibilitychange`)
  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'hidden' && !document.hidden) return;
      const current = phaseRef.current;
      if (
        current === 'live' ||
        current === 'live_smooth' ||
        current === 'live_cpu' ||
        current === 'connecting'
      ) {
        stopLiveSession({
          captureSnap: false,
          keepLocalPreview: false,
          nextPhase:
            !streamAvailable && !localCpuLiveAvailable ? 'setup_guide' : 'idle',
          note: VISIBILITY_DISCONNECT_TOAST,
        });
        showAtelierToast(VISIBILITY_DISCONNECT_TOAST, 'gold');
      } else if (localStreamRef.current) {
        stopCameraTracks();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [localCpuLiveAvailable, stopCameraTracks, stopLiveSession, streamAvailable]);

  // Acquire or reuse live local mirrored webcam preview
  const ensureLocalWebcamStream = useCallback(
    async (
      targetWidth = 1280,
      targetHeight = 720,
      idealFps = 30,
    ): Promise<MediaStream> => {
      const existing = localStreamRef.current;
      if (
        existing &&
        existing.getVideoTracks().some((track) => track.readyState === 'live')
      ) {
        if (localVideoRef.current && localVideoRef.current.srcObject !== existing) {
          localVideoRef.current.srcObject = existing;
          void localVideoRef.current.play().catch(() => {});
        }
        setLocalPreviewActive(true);
        return existing;
      }

      if (
        typeof navigator === 'undefined' ||
        !navigator.mediaDevices?.getUserMedia
      ) {
        throw new Error(
          'Trình duyệt hiện chưa hỗ trợ truy cập Camera trực tiếp.',
        );
      }

      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: targetWidth },
          height: { ideal: targetHeight },
          frameRate: { ideal: idealFps, max: 60 },
          facingMode: 'user',
        },
        audio: false,
      });

      if (unmountedRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        throw new Error('Component unmounted');
      }

      localStreamRef.current = stream;
      setLocalPreviewActive(true);
      onCameraActiveChange?.(true);

      if (localVideoRef.current) {
        localVideoRef.current.srcObject = stream;
        void localVideoRef.current.play().catch(() => {});
      }

      return stream;
    },
    [onCameraActiveChange],
  );

  const handleStartLocalPreviewOnly = useCallback(async () => {
    try {
      setStatusNote(null);
      await ensureLocalWebcamStream(1280, 720, 30);
    } catch (err) {
      setStatusNote(
        err instanceof Error
          ? err.message
          : 'Không thể mở camera xem trước — kiểm tra quyền camera trình duyệt.',
      );
    }
  }, [ensureLocalWebcamStream]);

  // ==========================================================================
  // Local Apple Silicon / CPU Interactive Live Mirror (`:4000` -> `:4009/v1/tryon/live-frame`)
  // ==========================================================================

  const runCpuLiveFrameCaptureAndSynthesize = useCallback(
    async (opts: { forceCancelPrevious?: boolean } = {}) => {
      if (unmountedRef.current || phaseRef.current !== 'live_cpu') return;
      const currentGarments = activeGarmentsRef.current;
      if (currentGarments.length === 0 || !privacyConsent) return;
      const videoEl = localVideoRef.current;
      if (!videoEl || videoEl.readyState < 2 || videoEl.videoWidth <= 0) return;

      if (cpuInFlightRef.current) {
        if (!opts.forceCancelPrevious) return;
        try {
          cpuAbortRef.current?.abort();
        } catch {
          // Ignore abort cleanup
        }
      }

      const snap = captureScoredVideoSnapshot(videoEl, {
        mirrorHorizontal: true,
      });
      if (!snap?.dataUrl) return;

      const controller = new AbortController();
      cpuAbortRef.current = controller;
      cpuInFlightRef.current = true;
      if (!unmountedRef.current) {
        setCpuSynthesizing(true);
        setCpuErrorMsg(null);
      }

      try {
        const res = await synthesizeLiveMirrorFrame({
          personImageDataUrl: snap.dataUrl,
          garments: currentGarments,
          lightingPreset: 'atelier',
          privacyConsent: true,
          headers,
          signal: controller.signal,
        });
        if (unmountedRef.current || controller.signal.aborted) return;
        setCpuFrameUrl(res.frameDataUrl);
        setCpuLatencyMs(res.latencyMs);
        setCpuErrorMsg(null);
        setConnectionLabel(`Cục bộ ONNX · ${res.latencyMs}ms`);
        cpuLastSigRef.current = buildOutfitSignature(currentGarments);
      } catch (err) {
        if (unmountedRef.current || isAbortError(err) || controller.signal.aborted) {
          return;
        }
        const msg =
          err instanceof Error && err.message.trim().length > 0
            ? err.message
            : 'Chưa thể cập nhật khung hình thử đồ lúc này — nhấn Ướm khung này để thử lại.';
        setCpuErrorMsg(msg);
      } finally {
        if (cpuAbortRef.current === controller) {
          cpuAbortRef.current = null;
        }
        cpuInFlightRef.current = false;
        if (!unmountedRef.current) {
          setCpuSynthesizing(false);
        }
      }
    },
    [headers, privacyConsent],
  );

  const handleStartLocalCpuLiveMirror = useCallback(async () => {
    if (!privacyConsent) {
      setStatusNote(
        'Vui lòng tích đồng ý bảo mật trước khi kích hoạt Gương Trực Tiếp.',
      );
      return;
    }
    setStatusNote(null);
    setCpuErrorMsg(null);
    setCpuShowCameraOnly(false);
    setPhase('connecting');
    setConnectionLabel('Đang mở Camera...');

    try {
      await ensureLocalWebcamStream(768, 1024, 24);
    } catch (camErr) {
      stopLiveSession({
        captureSnap: false,
        keepLocalPreview: false,
        nextPhase: 'idle',
        note:
          camErr instanceof Error
            ? camErr.message
            : 'Không thể bật camera — vui lòng cấp quyền Camera cho trình duyệt.',
      });
      return;
    }

    if (unmountedRef.current) return;
    setPhase('live_cpu');
    setConnectionLabel('Cục bộ ONNX · Đang ướm...');
    cpuLastSigRef.current = outfitSignature;
    cpuAutoTimerRef.current = setTimeout(() => {
      void runCpuLiveFrameCaptureAndSynthesize({ forceCancelPrevious: true });
    }, 450);
  }, [
    ensureLocalWebcamStream,
    outfitSignature,
    privacyConsent,
    runCpuLiveFrameCaptureAndSynthesize,
    stopLiveSession,
  ]);

  // Trigger instant local CPU Hot-Swap when garments change while in `live_cpu`
  useEffect(() => {
    if (phase !== 'live_cpu' || !outfitSignature) return undefined;
    if (outfitSignature === cpuLastSigRef.current) return undefined;
    cpuLastSigRef.current = outfitSignature;
    const primary = activeGarments[0];
    if (primary?.productId && !primary.productId.startsWith('custom-garment-')) {
      emitTryOnDemandSignal({
        productId: primary.productId,
        signalType: TryOnSignalType.LIVE_VIDEO_HOTSWAP,
        headers,
      });
    }
    void runCpuLiveFrameCaptureAndSynthesize({ forceCancelPrevious: true });
    return undefined;
  }, [
    activeGarments,
    headers,
    outfitSignature,
    phase,
    runCpuLiveFrameCaptureAndSynthesize,
  ]);

  // Gentle auto-refresh loop (recursive setTimeout, 0 setInterval) while in `live_cpu`
  useEffect(() => {
    if (phase !== 'live_cpu' || !cpuAutoSync || cpuShowCameraOnly) {
      return undefined;
    }
    let cancelled = false;
    let handle: ReturnType<typeof setTimeout> | null = null;
    const schedule = () => {
      if (cancelled) return;
      handle = setTimeout(() => {
        if (cancelled || phaseRef.current !== 'live_cpu') return;
        void runCpuLiveFrameCaptureAndSynthesize().finally(() => {
          schedule();
        });
      }, 2600);
    };
    schedule();
    return () => {
      cancelled = true;
      if (handle !== null) clearTimeout(handle);
    };
  }, [
    cpuAutoSync,
    cpuShowCameraOnly,
    phase,
    runCpuLiveFrameCaptureAndSynthesize,
  ]);

  // ==========================================================================
  // Smooth 30–60 FPS AR Live Mirror Engine (Offline MediaPipe + One-Euro + 10x14 Mesh)
  // ==========================================================================

  const loadSmoothGarmentRig = useCallback(
    async (garments: TryOnSynthesisGarmentInput[]) => {
      if (unmountedRef.current || garments.length === 0) return;
      const sig = `${buildOutfitSignature(garments)}|m3d:${garments.map((g) => g.model3dUrl ?? '').join(',')}`;

      // Immediate local fallback layers for zero-blank <300ms crossfade while server rig hydrates
      const cached = smoothRigCacheRef.current.get(sig);
      if (cached && cached.length > 0) {
        smoothLayersRef.current = cached;
        return;
      }

      smoothLayersRef.current = buildFallbackRigLayersFromGarments(garments);

      if (smoothRigAbortRef.current) {
        try {
          smoothRigAbortRef.current.abort();
        } catch {
          // Ignore abort errors
        }
      }
      const controller = new AbortController();
      smoothRigAbortRef.current = controller;
      setSmoothRigLoading(true);

      try {
        const res = await fetchLiveGarmentRig({
          garments,
          privacyConsent: true,
          headers,
          signal: controller.signal,
        });
        if (unmountedRef.current || controller.signal.aborted) return;
        if (res.ok && res.layers.length > 0) {
          const modelByProduct = new Map(
            garments.map((g) => [g.productId, g.model3dUrl ?? null]),
          );
          const mergedLayers: LiveGarmentRigLayerLike[] = res.layers.map(
            (layer) => ({
              ...layer,
              model3dUrl:
                (layer as LiveGarmentRigLayerLike).model3dUrl ??
                (layer.productId
                  ? modelByProduct.get(layer.productId)
                  : undefined) ??
                garments.find((g) => g.slot === layer.slot)?.model3dUrl ??
                null,
            }),
          );
          if (smoothRigCacheRef.current.size >= 12) {
            const oldestKey = smoothRigCacheRef.current.keys().next().value;
            if (oldestKey) smoothRigCacheRef.current.delete(oldestKey);
          }
          smoothRigCacheRef.current.set(sig, mergedLayers);
          smoothLayersRef.current = mergedLayers;
          setSmoothGuestRigHint(false);
        }
      } catch (err) {
        // Keep clean client-side border-keyed garment rendering seamlessly;
        // surface a subtle non-blocking hint pill when unauthenticated (HTTP 401).
        if (
          !unmountedRef.current &&
          !controller.signal.aborted &&
          err instanceof TryOnSynthesisError &&
          (err.statusCode === 401 ||
            err.code === 'UNAUTHORIZED' ||
            err.code === 'AUTH_REQUIRED_FOR_SERVICE')
        ) {
          setSmoothGuestRigHint(true);
        }
      } finally {
        if (smoothRigAbortRef.current === controller) {
          smoothRigAbortRef.current = null;
        }
        if (!unmountedRef.current) {
          setSmoothRigLoading(false);
        }
      }
    },
    [headers],
  );

  const handleStartSmoothLiveMirror = useCallback(async () => {
    if (!privacyConsent) {
      setStatusNote(
        'Vui lòng tích đồng ý bảo mật trước khi kích hoạt Gương 3D 60 FPS.',
      );
      return;
    }
    clearRecordedPreview();
    setStatusNote(null);
    setCpuErrorMsg(null);
    setSmoothShowOriginal(false);
    setSmoothGuestRigHint(false);
    const startSeq = smoothStartSeqRef.current + 1;
    smoothStartSeqRef.current = startSeq;
    hdHandoffInFlightRef.current = false;
    setHdHandoffPending(false);
    phaseRef.current = 'connecting';
    setPhase('connecting');
    setConnectionLabel('Đang mở Camera 60 FPS...');

    try {
      await ensureLocalWebcamStream(768, 1024, 30);
    } catch (camErr) {
      stopLiveSession({
        captureSnap: false,
        keepLocalPreview: false,
        nextPhase: 'idle',
        note:
          camErr instanceof Error
            ? camErr.message
            : 'Không thể bật camera — vui lòng cấp quyền Camera cho trình duyệt.',
      });
      return;
    }

    if (
      unmountedRef.current ||
      phaseRef.current !== 'connecting' ||
      smoothStartSeqRef.current !== startSeq ||
      !localStreamRef.current
    ) {
      return;
    }
    setConnectionLabel('Đang nạp MediaPipe Pose...');

    const detector = await createVideoPoseLandmarkerSafe();
    if (
      unmountedRef.current ||
      phaseRef.current !== 'connecting' ||
      smoothStartSeqRef.current !== startSeq ||
      !localStreamRef.current
    ) {
      detector?.close?.();
      return;
    }

    // Automatic fallback to `live_cpu` if MediaPipe Pose WASM fails to initialize
    if (!detector) {
      showAtelierToast(
        'Trình duyệt chưa khởi tạo được bộ theo dõi 60 FPS — đã tự chuyển sang Gương Cục Bộ ONNX 0₫.',
        'gold',
      );
      void handleStartLocalCpuLiveMirror();
      return;
    }

    if (smoothRafRef.current !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(smoothRafRef.current);
      smoothRafRef.current = null;
    }
    if (smoothPoseDetectorRef.current) {
      try {
        smoothPoseDetectorRef.current.close?.();
      } catch {
        // Ignore prior pose detector cleanup errors
      }
      smoothPoseDetectorRef.current = null;
    }
    smoothPoseDetectorRef.current = detector;
    smoothSmootherRef.current.reset();
    if (smoothRendererRef.current) {
      try {
        smoothRendererRef.current.dispose();
      } catch {
        // Ignore stale renderer cleanup errors
      }
      smoothRendererRef.current = null;
    }
    smoothRendererCanvasRef.current = null;
    smoothLastSigRef.current = outfitSignature;
    phaseRef.current = 'live_smooth';
    setPhase('live_smooth');
    if (fpsTextRef.current) {
      fpsTextRef.current.textContent = '~60 FPS';
    }
    setConnectionLabel('Gương 3D 60 FPS · Cục bộ 0₫');

    void loadSmoothGarmentRig(activeGarmentsRef.current);

    const poseCanvas = document.createElement('canvas');
    poseCanvas.width = POSE_CANVAS_W;
    poseCanvas.height = POSE_CANVAS_H;
    const poseCtx = poseCanvas.getContext('2d');

    let lastDetectTs = 0;
    let lastPoseVideoTime = -1;
    let lastPoseRunMs = -Infinity;
    let adaptivePoseIntervalMs = 33;
    let frameCountWindow = 0;
    let fpsWindowStart = performance.now();
    let gateTick = 0;
    let alignedSince: number | null = null;
    let latestSmoothed = smoothSmootherRef.current.smooth([], performance.now());
    let latestWorldLm: NormalizedPoseLandmark[] | null = null;

    const tick = (nowMs: number) => {
      if (unmountedRef.current || phaseRef.current !== 'live_smooth') return;
      const videoEl = localVideoRef.current;
      const canvasEl = smoothCanvasRef.current;
      const poseDetector = smoothPoseDetectorRef.current;

      if (
        videoEl &&
        canvasEl &&
        poseDetector &&
        videoEl.readyState >= 2 &&
        videoEl.videoWidth > 0
      ) {
        let renderer = smoothRendererRef.current;
        if (!renderer || smoothRendererCanvasRef.current !== canvasEl) {
          try {
            renderer?.dispose();
          } catch {
            // Ignore previous renderer cleanup errors
          }
          renderer = createOptimalLiveGarmentRenderer(canvasEl);
          smoothRendererRef.current = renderer;
          smoothRendererCanvasRef.current = canvasEl;
        }

        if (
          poseCtx &&
          videoEl.currentTime !== lastPoseVideoTime &&
          nowMs - lastPoseRunMs >= adaptivePoseIntervalMs
        ) {
          lastPoseVideoTime = videoEl.currentTime;
          lastPoseRunMs = nowMs;
          const crop = computeAspectCoverCrop(
            videoEl.videoWidth,
            videoEl.videoHeight,
            POSE_CANVAS_W,
            POSE_CANVAS_H,
          );
          poseCtx.drawImage(
            videoEl,
            crop.cropX,
            crop.cropY,
            crop.cropW,
            crop.cropH,
            0,
            0,
            POSE_CANVAS_W,
            POSE_CANVAS_H,
          );
          const detectTs = Math.max(lastDetectTs + 1, Math.round(nowMs));
          lastDetectTs = detectTs;
          try {
            const detectStart = performance.now();
            const poseRes = poseDetector.detectForVideo(poseCanvas, detectTs);
            const detectElapsed = performance.now() - detectStart;
            if (detectElapsed > 22) {
              adaptivePoseIntervalMs = Math.min(66, adaptivePoseIntervalMs + 8);
            } else if (detectElapsed < 12) {
              adaptivePoseIntervalMs = Math.max(33, adaptivePoseIntervalMs - 4);
            }

            const rawLm = poseRes.landmarks?.[0];
            const rawWorldLm = poseRes.worldLandmarks?.[0] ?? null;
            if (rawWorldLm && rawWorldLm.length >= 13) {
              latestWorldLm = rawWorldLm.map((pt) => ({
                x: pt.x,
                y: pt.y,
                z: pt.z ?? 0,
                visibility: pt.visibility ?? 1,
              }));
            }
            if (rawLm && rawLm.length >= 13) {
              latestSmoothed = smoothSmootherRef.current.smooth(rawLm, nowMs);
              gateTick += 1;
              if (gateTick % 10 === 1) {
                const evaluation = evaluateLiveProximity(
                  rawLm,
                  fullBodyRequiredRef.current,
                );
                setPoseTooCloseGuarded(evaluation.isTooClose);
                setPoseGuideToneGuarded(evaluation.tone);
                setPoseHintGuarded(
                  evaluation.aligned
                    ? 'Khung dáng chuẩn · Gương 3D 60 FPS Cục bộ 0₫'
                    : evaluation.hint,
                );
                if (evaluation.aligned && !evaluation.isTooClose) {
                  if (alignedSince === null) {
                    alignedSince = Date.now();
                  } else if (Date.now() - alignedSince >= 600) {
                    setPoseGatePassedGuarded(true);
                  }
                } else {
                  alignedSince = null;
                  if (evaluation.isTooClose) setPoseGatePassedGuarded(false);
                }
              }

              if (
                autoHdOnStillnessRef.current &&
                !hdHandoffInFlightRef.current &&
                activeGarmentsRef.current.length > 0 &&
                !poseTooCloseRef.current
              ) {
                const anchors: Array<{ x: number; y: number }> = [];
                for (const idx of [11, 12, 23, 24] as const) {
                  const pt = latestSmoothed[idx];
                  if (pt && (pt.visibility ?? 0) >= 0.35) {
                    anchors.push({ x: pt.x, y: pt.y });
                  }
                }
                const prevAnchors = stillnessPrevAnchorsRef.current;
                if (
                  anchors.length >= 2 &&
                  prevAnchors &&
                  prevAnchors.length === anchors.length
                ) {
                  let dispSum = 0;
                  for (let i = 0; i < anchors.length; i += 1) {
                    dispSum += Math.hypot(
                      anchors[i]!.x - prevAnchors[i]!.x,
                      anchors[i]!.y - prevAnchors[i]!.y,
                    );
                  }
                  const displacement = dispSum / anchors.length;
                  if (displacement < AUTO_HD_DISPLACEMENT_MAX) {
                    if (stillnessSinceMsRef.current === null) {
                      stillnessSinceMsRef.current = nowMs;
                    } else if (
                      nowMs - stillnessSinceMsRef.current >=
                      AUTO_HD_STILLNESS_MS
                    ) {
                      const curSig = outfitSignatureRef.current;
                      const prevTrig = autoHdLastTriggeredRef.current;
                      if (
                        !prevTrig ||
                        prevTrig.sig !== curSig ||
                        Date.now() - prevTrig.atMs >= AUTO_HD_COOLDOWN_MS
                      ) {
                        stillnessSinceMsRef.current = null;
                        autoHdLastTriggeredRef.current = {
                          sig: curSig,
                          atMs: Date.now(),
                        };
                        showAtelierToast(
                          'Đã giữ dáng ổn định 2,5 giây — tự động chụp & dệt CatVTON AI HD!',
                          'gold',
                        );
                        handleCaptureToHdCatVtonRef.current();
                        if (
                          unmountedRef.current ||
                          (phaseRef.current as StreamPhase) !== 'live_smooth'
                        ) {
                          return;
                        }
                      }
                    }
                  } else {
                    stillnessSinceMsRef.current = null;
                  }
                } else {
                  stillnessSinceMsRef.current = null;
                }
                stillnessPrevAnchorsRef.current =
                  anchors.length >= 2 ? anchors : null;
              } else {
                stillnessPrevAnchorsRef.current = null;
                stillnessSinceMsRef.current = null;
              }
            }
          } catch {
            // Keep rendering last smoothed pose on single-frame WASM hiccup
          }
        }

        renderer.renderToCanvas(
          videoEl,
          latestSmoothed,
          smoothLayersRef.current,
          {
            mirrorX: true,
            timestampMs: nowMs,
            showOriginalOnly: smoothShowOriginalRef.current,
            crossfadeDurationMs: 240,
            enableOcclusion: true,
            enableLightingMatch: true,
            landmarksAlreadyAspectCovered: true,
            fitMode: fitModeRef.current,
            worldLandmarks: latestWorldLm,
          },
        );

        frameCountWindow += 1;
        const elapsedWindow = nowMs - fpsWindowStart;
        if (elapsedWindow >= 500) {
          const measured = Math.max(
            15,
            Math.min(60, Math.round((frameCountWindow * 1000) / elapsedWindow)),
          );
          if (fpsTextRef.current) {
            fpsTextRef.current.textContent = `~${measured} FPS`;
          }
          frameCountWindow = 0;
          fpsWindowStart = nowMs;
        }
      }

      smoothRafRef.current = window.requestAnimationFrame(tick);
    };

    smoothRafRef.current = window.requestAnimationFrame(tick);
  }, [
    clearRecordedPreview,
    ensureLocalWebcamStream,
    handleStartLocalCpuLiveMirror,
    loadSmoothGarmentRig,
    outfitSignature,
    privacyConsent,
    setPoseGatePassedGuarded,
    setPoseGuideToneGuarded,
    setPoseHintGuarded,
    setPoseTooCloseGuarded,
    stopLiveSession,
  ]);

  // Trigger instant <300ms crossfade Hot-Swap in `live_smooth` whenever activeGarments changes
  useEffect(() => {
    if (phase !== 'live_smooth' || !outfitSignature) return undefined;
    if (outfitSignature === smoothLastSigRef.current) return undefined;
    smoothLastSigRef.current = outfitSignature;
    const primary = activeGarments[0];
    if (primary?.productId && !primary.productId.startsWith('custom-garment-')) {
      emitTryOnDemandSignal({
        productId: primary.productId,
        signalType: TryOnSignalType.LIVE_VIDEO_HOTSWAP,
        headers,
      });
    }
    void loadSmoothGarmentRig(activeGarments);
    return undefined;
  }, [activeGarments, headers, loadSmoothGarmentRig, outfitSignature, phase]);

  useEffect(() => {
    stillnessPrevAnchorsRef.current = null;
    stillnessSinceMsRef.current = null;
  }, [autoHdOnStillness, outfitSignature, phase]);

  // Record 5s / 10s / 15s 30 FPS RAM-only video directly from the Smooth 3D Mirror canvas
  const handleToggleSmoothRecord5s = useCallback(async () => {
    if (smoothRecordTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(smoothRecordTimerRef.current);
      smoothRecordTimerRef.current = null;
    }
    if (smoothRecording && smoothRecorderRef.current) {
      try {
        const res = await smoothRecorderRef.current.stop();
        smoothRecorderRef.current = null;
        if (!unmountedRef.current && res.sizeBytes > 0) {
          clearRecordedPreview();
          const url = URL.createObjectURL(res.blob);
          smoothRecordedUrlRef.current = url;
          setRecordedPreview({
            url,
            extension: res.extension,
            durationMs: res.durationMs,
            sizeBytes: res.sizeBytes,
          });
        }
      } catch {
        // Ignore stop error
      } finally {
        if (!unmountedRef.current) {
          setSmoothRecording(false);
          setSmoothRecRemainingSec(recordDurationSec);
        }
      }
      return;
    }

    const canvas = smoothCanvasRef.current;
    if (!canvas) return;
    clearRecordedPreview();
    const maxDurationMs = recordDurationSec * 1000;

    try {
      const recorder = createCanvasVideoRecorder(canvas, {
        fps: 30,
        maxDurationMs,
        onProgress: (elapsedMs) => {
          if (!unmountedRef.current) {
            setSmoothRecRemainingSec(
              Math.max(1, Math.ceil((maxDurationMs - elapsedMs) / 1000)),
            );
          }
        },
      });
      smoothRecorderRef.current = recorder;
      setSmoothRecording(true);
      setSmoothRecRemainingSec(recordDurationSec);
      recorder.start();

      // Auto-resolve once the 5s / 10s / 15s cap finishes
      smoothRecordTimerRef.current = window.setTimeout(() => {
        smoothRecordTimerRef.current = null;
        if (smoothRecorderRef.current !== recorder) return;
        void recorder
          .stop()
          .then((res) => {
            if (smoothRecorderRef.current === recorder) {
              smoothRecorderRef.current = null;
            }
            if (!unmountedRef.current && res.sizeBytes > 0) {
              clearRecordedPreview();
              const url = URL.createObjectURL(res.blob);
              smoothRecordedUrlRef.current = url;
              setRecordedPreview({
                url,
                extension: res.extension,
                durationMs: res.durationMs,
                sizeBytes: res.sizeBytes,
              });
              showAtelierToast(
                `Đã quay xong video ${recordDurationSec}s mượt 30 FPS (.${res.extension}) — tải ngay hoặc xem lại!`,
                'gold',
              );
            }
          })
          .catch(() => {
            // Cancelled or stopped early
          })
          .finally(() => {
            if (!unmountedRef.current) {
              setSmoothRecording(false);
              setSmoothRecRemainingSec(recordDurationSec);
            }
          });
      }, maxDurationMs + 60);
    } catch (err) {
      setSmoothRecording(false);
      showAtelierToast(
        err instanceof Error
          ? err.message
          : 'Trình duyệt hiện chưa hỗ trợ quay video trực tiếp.',
        'warning',
      );
    }
  }, [clearRecordedPreview, recordDurationSec, smoothRecording]);

  const handleDownloadRecordedVideo = useCallback(() => {
    if (!recordedPreview || typeof document === 'undefined') return;
    const anchor = document.createElement('a');
    anchor.href = recordedPreview.url;
    anchor.download = `tryvibe-ar-mirror-30fps.${recordedPreview.extension}`;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
  }, [recordedPreview]);

  // 1-Click Handoff: capture clean webcam frame -> shut down mirror cleanly -> switch to HD tab -> trigger CatVTON MPS!
  const handleCaptureToHdCatVtonClick = useCallback(() => {
    if (hdHandoffInFlightRef.current) return;
    const cleanSnap = captureScoredVideoSnapshot(localVideoRef.current, {
      mirrorHorizontal: true,
    });
    if (!cleanSnap?.dataUrl) {
      showAtelierToast(
        'Khung hình Camera chưa sẵn sàng — hãy đợi 1 giây rồi nhấn lại.',
        'warning',
      );
      return;
    }
    hdHandoffInFlightRef.current = true;
    setHdHandoffPending(true);
    clearRecordedPreview();
    stopLiveSession({
      captureSnap: false,
      keepLocalPreview: false,
      nextPhase: 'connecting',
      note: null,
    });
    setConnectionLabel('Đang chuyển sang CatVTON AI HD...');
    if (onCaptureToHdCatVton) {
      onCaptureToHdCatVton(cleanSnap.dataUrl);
    } else {
      hdHandoffInFlightRef.current = false;
      setHdHandoffPending(false);
      onSwitchToOfflineHd();
    }
  }, [
    clearRecordedPreview,
    onCaptureToHdCatVton,
    onSwitchToOfflineHd,
    stopLiveSession,
  ]);
  handleCaptureToHdCatVtonRef.current = handleCaptureToHdCatVtonClick;

  // ==========================================================================
  // Cloud World-Model WebRTC (`Decart Lucy VTON` / `fal.ai` / `:4029`)
  // ==========================================================================

  // Throttled Anywear Step-back Gate for Cloud WebRTC & Local CPU live modes
  // (`live_smooth` evaluates proximity directly inside its single 60 FPS PoseLandmarker loop)
  useEffect(() => {
    if (phase !== 'live' && phase !== 'live_cpu') {
      return undefined;
    }

    let cancelled = false;
    let detector: LightweightPoseHandle | null = null;
    let pollTimer: number | null = null;
    let alignedSince: number | null = null;

    const fallbackDissolveTimer = window.setTimeout(() => {
      if (!cancelled && !detector) {
        setPoseTooCloseGuarded(false);
        setPoseGuideToneGuarded('gold');
        setPoseGatePassedGuarded(true);
      }
    }, 2200);

    void createVideoPoseLandmarkerSafe().then((inst) => {
      if (cancelled) {
        inst?.close?.();
        return;
      }
      detector = inst;
      if (!inst) {
        setPoseTooCloseGuarded(false);
        setPoseGuideToneGuarded('gold');
        setPoseGatePassedGuarded(true);
        return;
      }

      pollTimer = window.setInterval(() => {
        if (cancelled || !detector) return;
        const videoEl = localVideoRef.current;
        if (!videoEl || videoEl.readyState < 2 || videoEl.videoWidth <= 0) return;

        try {
          const result = detector.detectForVideo(videoEl, performance.now());
          const rawGateLm = result.landmarks?.[0];
          const remappedGateLm = rawGateLm
            ? remapLandmarksForAspectCover(
                rawGateLm,
                videoEl.videoWidth,
                videoEl.videoHeight,
                576,
                768,
              )
            : undefined;
          const evaluation = evaluateLiveProximity(
            remappedGateLm,
            fullBodyRequired,
          );
          setPoseTooCloseGuarded(evaluation.isTooClose);
          setPoseGuideToneGuarded(evaluation.tone);
          setPoseHintGuarded(evaluation.hint);

          if (evaluation.aligned && !evaluation.isTooClose) {
            if (alignedSince === null) {
              alignedSince = Date.now();
            } else if (Date.now() - alignedSince >= 650) {
              setPoseGatePassedGuarded(true);
            }
          } else {
            alignedSince = null;
            if (evaluation.isTooClose) {
              setPoseGatePassedGuarded(false);
            }
          }
        } catch {
          // Ignore single-frame WASM detection hiccups
        }
      }, 180);
    });

    return () => {
      cancelled = true;
      window.clearTimeout(fallbackDissolveTimer);
      if (pollTimer !== null) window.clearInterval(pollTimer);
      try {
        detector?.close?.();
      } catch {
        // Ignore pose detector cleanup errors
      }
    };
  }, [
    fullBodyRequired,
    phase,
    setPoseGatePassedGuarded,
    setPoseGuideToneGuarded,
    setPoseHintGuarded,
    setPoseTooCloseGuarded,
  ]);

  // Sample rolling RAM-only sharpest frame every ~1.2s while Cloud WebRTC live
  useEffect(() => {
    if (
      phase !== 'live' ||
      hotSwapping ||
      !autoCaptureOnFinish
    ) {
      return undefined;
    }
    const sig = outfitSignature || buildGarmentSignature(primaryGarment);
    const interval = window.setInterval(() => {
      if (phaseRef.current !== 'live') {
        return;
      }
      const hasRemote = Boolean(
        remoteVideoRef.current && remoteVideoRef.current.videoWidth > 0,
      );
      const videoEl = hasRemote ? remoteVideoRef.current : localVideoRef.current;
      const scored = captureScoredVideoSnapshot(videoEl, {
        mirrorHorizontal: !hasRemote,
      });
      if (!scored) return;
      const prev = bestFrameRef.current;
      if (
        !prev ||
        prev.sig !== sig ||
        Date.now() - prev.frame.capturedAt > 4000 ||
        scored.sharpnessScore >= prev.frame.sharpnessScore
      ) {
        bestFrameRef.current = { sig, frame: scored };
      }
    }, 1200);
    return () => window.clearInterval(interval);
  }, [
    autoCaptureOnFinish,
    hotSwapping,
    outfitSignature,
    phase,
    primaryGarment,
  ]);

  // Free-Credit Saver #1: Hard 0:40 -> 0:01 countdown circuit breaker (Cloud WebRTC only)
  const startCountdownBreaker = useCallback(
    (maxSec: number) => {
      if (timerRef.current !== null) {
        clearInterval(timerRef.current);
      }
      const clampedMax = Math.min(TRYON_STREAM_MAX_SECONDS, Math.max(10, maxSec));
      setRemainingSec(clampedMax);
      const startedAt = Date.now();
      timerRef.current = setInterval(() => {
        const elapsed = Math.floor((Date.now() - startedAt) / 1000);
        const left = Math.max(0, clampedMax - elapsed);
        setRemainingSec(left);
        if (left <= 0) {
          const shouldAutoCapture = autoCaptureOnFinishRef.current;
          stopLiveSession({
            captureSnap: shouldAutoCapture,
            keepLocalPreview: false,
            nextPhase: 'expired',
            note: shouldAutoCapture
              ? 'Phiên Gương Video đã kết thúc & lưu khung hình nét nhất vào khay đối chiếu.'
              : 'Phiên Gương Video đã kết thúc an toàn.',
          });
        }
      }, 250);
    },
    [stopLiveSession],
  );

  // Build single garment descriptor OR 768x1024 #FFFFFF multi-garment Studio Outfit Sheet
  const resolveActiveOutfitDescriptor = useCallback(async (): Promise<{
    descriptor: DecartGarmentDescriptor;
    remoteImageUrl: string;
  } | null> => {
    if (activeGarments.length === 0) return null;
    if (activeGarments.length === 1) {
      const single = activeGarments[0]!;
      const imgUrl = single.garmentStudioDataUrl ?? single.garmentImageUrl;
      return {
        descriptor: {
          productId: single.productId,
          name: single.name,
          colorName: single.colorName,
          slot: single.slot,
          imageSource: imgUrl,
        },
        remoteImageUrl: imgUrl,
      };
    }

    try {
      const collage = await buildOutfitCollageSheet(activeGarments);
      return {
        descriptor: {
          productId: primaryGarment?.productId,
          name: collage.summaryTitle,
          slot: collage.effectiveSlot,
          imageSource: collage.blob,
          promptOverride: collage.combinedPrompt,
        },
        remoteImageUrl: collage.dataUrl,
      };
    } catch {
      const fallback = activeGarments[0]!;
      const imgUrl = fallback.garmentStudioDataUrl ?? fallback.garmentImageUrl;
      return {
        descriptor: {
          productId: fallback.productId,
          name: fallback.name,
          colorName: fallback.colorName,
          slot: fallback.slot,
          imageSource: imgUrl,
        },
        remoteImageUrl: imgUrl,
      };
    }
  }, [activeGarments, primaryGarment]);

  // Execute real zero-drop Hot-Swap (`realtimeClient.set`) + 4-beat OpticalBlurVeil (Cloud mode)
  const executeLiveHotSwap = useCallback(
    async (
      descriptor: DecartGarmentDescriptor,
      opts: { productId?: string; remoteImageUrl?: string } = {},
    ) => {
      if (phaseRef.current !== 'live') {
        return;
      }

      const seq = hotSwapSeqRef.current + 1;
      hotSwapSeqRef.current = seq;
      bestFrameRef.current = null;
      const startedAt = Date.now();

      setHotSwapping(true);
      setHotSwappingId(opts.productId ?? descriptor.productId ?? 'custom');
      setActiveSwapLabel(descriptor.name);
      setHotSwapProgress({
        status: 'PROCESSING',
        progressPct: 26,
        stageLabel: `Đang Hot-Swap "${descriptor.name}" trên luồng Video AI...`,
        stepCurrent: 1,
        stepTotal: 1,
      });

      try {
        const fallbackSocketUrl =
          opts.remoteImageUrl ??
          (typeof descriptor.imageSource === 'string'
            ? descriptor.imageSource
            : undefined);
        if (decartHandleRef.current) {
          await decartHandleRef.current.hotSwapGarment(descriptor);
        } else if (
          socketRef.current &&
          sessionIdRef.current &&
          fallbackSocketUrl
        ) {
          socketRef.current.emit('tryon:stream:hotswap', {
            sessionId: sessionIdRef.current,
            productId: descriptor.productId ?? 'custom-garment',
            garmentCategory: mapSlotToLayerCategory(descriptor.slot ?? 'upper'),
            garmentImageUrl: fallbackSocketUrl,
            title: descriptor.name,
          });
        } else {
          setHotSwapping(false);
          setHotSwappingId(null);
          return;
        }

        const swappedProductId = opts.productId ?? descriptor.productId;
        if (swappedProductId && !swappedProductId.startsWith('custom-garment-')) {
          emitTryOnDemandSignal({
            productId: swappedProductId,
            sessionId: sessionIdRef.current ?? undefined,
            signalType: TryOnSignalType.LIVE_VIDEO_HOTSWAP,
            headers,
          });
        }

        if (unmountedRef.current || hotSwapSeqRef.current !== seq) return;

        setHotSwapProgress({
          status: 'PROCESSING',
          progressPct: 82,
          stageLabel: 'Đang hòa trộn phom vải & ánh sáng trực tiếp (2–4 giây)...',
          stepCurrent: 1,
          stepTotal: 1,
        });

        const elapsed = Date.now() - startedAt;
        const remainingWait = Math.max(450, HOT_SWAP_MIN_VEIL_MS - elapsed);
        await new Promise<void>((resolve) => {
          window.setTimeout(resolve, remainingWait);
        });

        if (unmountedRef.current || hotSwapSeqRef.current !== seq) return;

        setHotSwapProgress({
          status: 'COMPLETED',
          progressPct: 100,
          stageLabel: `Đã mặc "${descriptor.name}" trực tiếp!`,
          stepCurrent: 1,
          stepTotal: 1,
        });
        setHotSwapResultKey(`hotswap-${seq}-${Date.now()}`);
        setHotSwapping(false);
        setHotSwappingId(null);
      } catch (err) {
        if (unmountedRef.current || hotSwapSeqRef.current !== seq) return;
        setHotSwapping(false);
        setHotSwappingId(null);
        setHotSwapProgress(null);
        showAtelierToast(
          err instanceof Error
            ? err.message
            : 'Không thể đổi trang phục lúc này — luồng Video vẫn giữ nguyên.',
          'warning',
        );
      }
    },
    [headers],
  );

  // Automatically Hot-Swap in Cloud WebRTC mode whenever activeGarments changes
  useEffect(() => {
    if (
      phase !== 'live' ||
      activeGarments.length === 0 ||
      !outfitSignature
    ) {
      return undefined;
    }
    if (outfitSignature === lastSwappedSigRef.current) {
      return undefined;
    }
    lastSwappedSigRef.current = outfitSignature;
    let cancelled = false;

    void resolveActiveOutfitDescriptor().then((resolved) => {
      if (cancelled || !resolved || phaseRef.current !== 'live') {
        return;
      }
      void executeLiveHotSwap(resolved.descriptor, {
        productId: primaryGarment?.productId,
        remoteImageUrl: resolved.remoteImageUrl,
      });
    });

    return () => {
      cancelled = true;
    };
  }, [
    activeGarments.length,
    executeLiveHotSwap,
    outfitSignature,
    phase,
    primaryGarment?.productId,
    resolveActiveOutfitDescriptor,
  ]);

  const handleScannedGarmentEquip = useCallback(
    (payload: TryOnDragGarmentPayload) => {
      setMultiLayerBadgeInfo(null);
      setActiveSwapLabel(payload.name);
      if (onGarmentPayloadDrop) {
        onGarmentPayloadDrop(payload);
        showAtelierToast(
          phaseRef.current === 'live'
            ? `Đã tách nền sạch & mặc "${payload.name}" trực tiếp lên Gương Động!`
            : `Đã quét sạch "${payload.name}" — sẵn sàng thử trên Gương AI!`,
          'gold',
        );
        return;
      }

      if (phaseRef.current === 'live') {
        void executeLiveHotSwap({
          productId: payload.productId,
          name: payload.name,
          slot: payload.slot ?? 'upper',
          imageSource: payload.garmentStudioDataUrl ?? payload.imageUrl,
        });
      }
    },
    [executeLiveHotSwap, onGarmentPayloadDrop],
  );

  const applyCustomGarmentInput = useCallback(
    async (input: {
      file?: File;
      imageUrl?: string;
      suggestedName?: string;
    }) => {
      if (!unmountedRef.current) {
        setMultiLayerScanning(true);
      }
      try {
        // Step 1: Prepare compact Vision DataURL & check for multi-layer Pinterest / editorial outfit set
        const preparedDataUrl = await prepareVisionDataUrlFromCustomInput(
          input,
          768,
        );
        if (preparedDataUrl && !unmountedRef.current) {
          const summaryHint = input.suggestedName?.trim().slice(0, 240);
          let scanRes = await scanMultiLayerGarmentSet({
            imageDataUrl: preparedDataUrl,
            ...(summaryHint ? { garmentSummary: summaryHint } : {}),
          });

          // Vision GARMENT_ANALYZE fallback when direct scan-garment-set needs explicit slot hints
          if (!scanRes) {
            const fallbackVision = await inspectTryOnVision({
              task: 'GARMENT_ANALYZE',
              imageDataUrl: preparedDataUrl,
              ...(summaryHint ? { garmentSummary: summaryHint } : {}),
            });
            const detectedLayers =
              fallbackVision?.garmentAnalysis?.detectedLayers ?? [];
            if (detectedLayers.length > 1) {
              scanRes = await scanMultiLayerGarmentSet({
                imageDataUrl: preparedDataUrl,
                targetSlots: detectedLayers.map((l) => l.slot).slice(0, 3),
                ...(summaryHint ? { garmentSummary: summaryHint } : {}),
              });
            }
          }

          if (scanRes?.ok && scanRes.layers.length > 1 && !unmountedRef.current) {
            const layerPayloads = mapMultiLayerScanToGarmentPayloads(
              scanRes,
              input.suggestedName,
            );
            if (layerPayloads.length > 1) {
              setMultiLayerBadgeInfo({
                layerCount: layerPayloads.length,
                labels: layerPayloads.map((p) => p.name),
                aiProvider: scanRes.aiProvider,
              });

              const multiGarmentInputs: TryOnSynthesisGarmentInput[] =
                layerPayloads.map((p) => ({
                  productId: p.productId,
                  variantId: p.variantId ?? `${p.productId}-v1`,
                  slot: p.slot ?? 'upper',
                  garmentCategory: p.garmentCategory,
                  name: p.name,
                  garmentImageUrl: p.garmentStudioDataUrl ?? p.imageUrl,
                  garmentStudioDataUrl: p.garmentStudioDataUrl ?? p.imageUrl,
                  ...(p.garmentRgbaDataUrl
                    ? { garmentRgbaDataUrl: p.garmentRgbaDataUrl }
                    : {}),
                  ...(p.sleeveStyle ? { sleeveStyle: p.sleeveStyle } : {}),
                  colorHex: p.colorHex ?? '#E5E5E5',
                  colorName: p.colorName ?? 'Tách lớp AI sạch',
                }));

              setActiveSwapLabel(
                `Bộ phối ${layerPayloads.length} món (${layerPayloads.map((p) => p.name).join(' + ')})`,
              );

              if (onMultiLayerGarmentDrop) {
                onMultiLayerGarmentDrop(layerPayloads, scanRes);
                return;
              }

              if (onGarmentPayloadDrop) {
                for (const item of layerPayloads) {
                  onGarmentPayloadDrop(item);
                }
              } else if (onHotSwapGarment) {
                for (const g of multiGarmentInputs) {
                  onHotSwapGarment(g);
                }
              }

              if (phaseRef.current === 'live') {
                try {
                  const collage =
                    await buildOutfitCollageSheet(multiGarmentInputs);
                  lastSwappedSigRef.current = collage.signature;
                  await executeLiveHotSwap(
                    {
                      productId: multiGarmentInputs[0]?.productId,
                      name: collage.summaryTitle,
                      slot: collage.effectiveSlot,
                      imageSource: collage.blob,
                      promptOverride: collage.combinedPrompt,
                    },
                    {
                      productId: multiGarmentInputs[0]?.productId,
                      remoteImageUrl: collage.dataUrl,
                    },
                  );
                } catch {
                  const lead = multiGarmentInputs[0];
                  if (lead) {
                    await executeLiveHotSwap({
                      productId: lead.productId,
                      name: lead.name,
                      slot: lead.slot,
                      imageSource:
                        lead.garmentStudioDataUrl ?? lead.garmentImageUrl,
                    });
                  }
                }
              }

              showAtelierToast(
                `TryVibe Fashion Store AI đã tự động bóc tách ${layerPayloads.length} lớp trang phục từ ảnh mẫu`,
                'gold',
              );
              return;
            }
          }
        }

        // Seamless single-garment clean & drop fallback (1 layer or null)
        const customPayload = await cleanAndNormalizeCustomGarmentImage(
          {
            file: input.file,
            imageUrl: input.imageUrl,
            suggestedName: input.suggestedName,
            preferredSlot: primaryGarment?.slot ?? 'upper',
          },
          headers,
        );

        handleScannedGarmentEquip(customPayload);
      } catch (err) {
        showAtelierToast(
          err instanceof Error
            ? err.message
            : 'Không thể nạp ảnh trang phục tùy chọn.',
          'warning',
        );
      } finally {
        if (!unmountedRef.current) {
          setMultiLayerScanning(false);
        }
      }
    },
    [
      executeLiveHotSwap,
      handleScannedGarmentEquip,
      headers,
      onGarmentPayloadDrop,
      onHotSwapGarment,
      onMultiLayerGarmentDrop,
      primaryGarment?.slot,
    ],
  );

  // Global Ctrl+V clipboard paste -> automatic `/garment/scan` cleaner + instant Hot-Swap!
  useEffect(() => {
    if (typeof window === 'undefined' || scannerOpen) return undefined;
    const onPaste = (event: ClipboardEvent) => {
      const activeEl = document.activeElement as HTMLElement | null;
      if (
        activeEl &&
        (activeEl.tagName === 'INPUT' ||
          activeEl.tagName === 'TEXTAREA' ||
          activeEl.isContentEditable)
      ) {
        return;
      }
      const extracted = extractDroppedOrPastedImageSource(event.clipboardData);
      if (!extracted) return;
      event.preventDefault();
      void applyCustomGarmentInput(extracted);
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [applyCustomGarmentInput, scannerOpen]);

  // Connect Cloud WebRTC stream
  const handleStartCloudWebRtcStream = useCallback(async () => {
    if (!privacyConsent) {
      setStatusNote(
        'Vui lòng tích đồng ý bảo mật trước khi kích hoạt Gương Video Động.',
      );
      return;
    }

    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof RTCPeerConnection === 'undefined'
    ) {
      setStatusNote(
        'Trình duyệt hiện chưa hỗ trợ Gương Video Trực Tiếp — vui lòng chuyển sang Thử Ảnh Chuẩn HD.',
      );
      setPhase('setup_guide');
      return;
    }

    setStatusNote(null);
    setSetupReasonMessage(null);
    setSetupErrorCode(null);
    setPhase('connecting');
    setRemoteStreamReady(false);
    setConnectionLabel('Đang xin mã phiên...');

    const sessionId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? `stream-${crypto.randomUUID()}`
        : `stream-${Date.now()}`;
    sessionIdRef.current = sessionId;

    const modelDef = resolveDecartRealtimeModel(liveModelName);
    let mediaStream: MediaStream;

    try {
      mediaStream = await ensureLocalWebcamStream(
        modelDef.width,
        modelDef.height,
        25,
      );
    } catch (camErr) {
      stopLiveSession({
        captureSnap: false,
        keepLocalPreview: false,
        nextPhase: streamAvailable ? 'idle' : 'setup_guide',
        note:
          camErr instanceof Error
            ? camErr.message
            : 'Không thể bật camera — vui lòng cấp quyền Camera cho trình duyệt.',
      });
      return;
    }

    if (unmountedRef.current) return;

    const fallbackToLocalLive = (reasonText: string, captureSnap = false) => {
      stopLiveSession({
        captureSnap,
        keepLocalPreview: true,
        nextPhase: 'connecting',
        note: null,
      });
      showAtelierToast(
        smoothLiveAvailable
          ? `${reasonText} — đã tự chuyển sang Gương 3D 60 FPS Cục Bộ 0₫.`
          : `${reasonText} — đã tự chuyển sang Gương Trực Tiếp Cục Bộ 0₫ (ONNX CPU).`,
        'gold',
      );
      void (smoothLiveAvailable
        ? handleStartSmoothLiveMirror()
        : handleStartLocalCpuLiveMirror());
    };

    if (liveProvider === 'remote_gpu') {
      try {
        const pc = new RTCPeerConnection({
          iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
        });
        pcRef.current = pc;

        mediaStream.getTracks().forEach((track) => {
          pc.addTrack(track, mediaStream);
        });

        pc.ontrack = (event) => {
          const remoteStream = event.streams[0];
          if (remoteStream && remoteVideoRef.current) {
            remoteVideoRef.current.srcObject = remoteStream;
            void remoteVideoRef.current.play().catch(() => {});
            setRemoteStreamReady(true);
          }
        };

        const socket = createStorefrontSocket({ timeout: 6000 });
        socketRef.current = socket;

        socket.on('connect', () => {
          socket.emit('tryon:stream:start', {
            sessionId,
            maxDurationSeconds: streamMaxSeconds,
          });
        });

        socket.on(
          'tryon:stream:ice',
          (payload: { candidate?: RTCIceCandidateInit }) => {
            if (payload?.candidate && pcRef.current) {
              void pcRef.current.addIceCandidate(payload.candidate).catch(() => {});
            }
          },
        );

        socket.on('tryon:stream:expired', () => {
          stopLiveSession({
            captureSnap: true,
            keepLocalPreview: false,
            nextPhase: 'expired',
            note: 'Cầu dao máy chủ 0:40 đã tự động ngắt luồng WebRTC và lưu khung hình đẹp nhất.',
          });
        });

        pc.onicecandidate = (event) => {
          if (event.candidate && socketRef.current) {
            socketRef.current.emit('tryon:stream:ice', {
              sessionId,
              candidate: event.candidate.toJSON(),
            });
          }
        };

        const offer = await pc.createOffer({
          offerToReceiveAudio: false,
          offerToReceiveVideo: true,
        });
        await pc.setLocalDescription(offer);

        const resolvedOutfit = await resolveActiveOutfitDescriptor();
        const answer = await requestLiveStreamOffer(
          {
            sessionId,
            sdp: offer.sdp ?? '',
            type: 'offer',
            privacyConsent: true,
            ...(primaryGarment
              ? {
                  garmentProductId: primaryGarment.productId,
                  garmentVariantId: primaryGarment.variantId,
                  garmentCategory: mapSlotToLayerCategory(
                    resolvedOutfit?.descriptor.slot ?? primaryGarment.slot,
                  ),
                  garmentImageUrl:
                    resolvedOutfit?.remoteImageUrl ??
                    primaryGarment.garmentImageUrl,
                }
              : {}),
            maxDurationSeconds: streamMaxSeconds,
          },
          headers,
        );

        if (unmountedRef.current) return;

        if (!answer.ok || !answer.sdp) {
          if (canUseLocalCpuLive) {
            fallbackToLocalLive('Gương Video Cloud đang bận');
            return;
          }
          setSetupErrorCode(answer.code ?? 'REMOTE_STREAM_GPU_REQUIRED');
          stopLiveSession({
            captureSnap: false,
            keepLocalPreview: true,
            nextPhase: 'setup_guide',
            note: answer.message || null,
          });
          setSetupReasonMessage(answer.message || null);
          return;
        }

        await pc.setRemoteDescription({ type: 'answer', sdp: answer.sdp });
        lastSwappedSigRef.current =
          outfitSignature || buildGarmentSignature(primaryGarment);
        setActiveSwapLabel(
          resolvedOutfit?.descriptor.name ?? primaryGarment?.name ?? null,
        );
        setPhase('live');
        setConnectionLabel('25–30 FPS');
        startCountdownBreaker(answer.streamMaxSeconds || streamMaxSeconds);
      } catch {
        if (canUseLocalCpuLive) {
          fallbackToLocalLive('Gương Video Cloud đang bận');
          return;
        }
        setSetupErrorCode('REMOTE_STREAM_GPU_REQUIRED');
        stopLiveSession({
          captureSnap: false,
          keepLocalPreview: true,
          nextPhase: 'setup_guide',
          note: 'Gương Video Trực Tiếp hiện đang bận — bạn có thể chuyển ngay sang chế độ Thử Ảnh Chuẩn HD.',
        });
      }
      return;
    }

    try {
      let resolvedMaxSec = streamMaxSeconds;
      const resolvedOutfit = await resolveActiveOutfitDescriptor();
      const initialGarmentDescriptor: DecartGarmentDescriptor | null =
        resolvedOutfit?.descriptor ?? null;

      const handle = await connectDecartLiveMirror({
        localStream: mediaStream,
        sessionId,
        liveVideoModel: liveModelName,
        initialGarment: initialGarmentDescriptor,
        headers,
        onTokenMeta: (meta) => {
          resolvedMaxSec = meta.streamMaxSeconds;
          if (!unmountedRef.current) {
            setTokenMeta(meta);
          }
        },
        onRemoteStream: (remoteStream) => {
          if (unmountedRef.current) return;
          if (remoteVideoRef.current) {
            remoteVideoRef.current.srcObject = remoteStream;
            void remoteVideoRef.current.play().catch(() => {});
          }
          setRemoteStreamReady(true);
          setConnectionLabel('Trực tiếp · 25–30 FPS');
        },
        onConnectionChange: (state) => {
          if (unmountedRef.current) return;
          if (state === 'generating' || state === 'connected') {
            setConnectionLabel('Trực tiếp · 25–30 FPS');
          } else if (state === 'reconnecting') {
            setConnectionLabel('Đang giữ kết nối...');
          } else if (state === 'connecting') {
            setConnectionLabel('Đang kết nối Gương Video...');
          }
        },
        onError: (sdkErr) => {
          if (unmountedRef.current) return;
          const msg =
            sdkErr && 'message' in sdkErr && sdkErr.message
              ? sdkErr.message
              : 'Luồng Video AI tạm gián đoạn.';
          setStatusNote(msg);
        },
        onDisconnect: (reason) => {
          if (unmountedRef.current || phaseRef.current !== 'live') return;
          const isCredits = reason === 'insufficient_credits';
          if (isCredits && canUseLocalCpuLive) {
            fallbackToLocalLive('Gương Video Cloud tạm hết lượt', true);
            return;
          }
          if (isCredits) {
            setSetupErrorCode(
              liveProvider === 'fal_lucy'
                ? 'FAL_BALANCE_EXHAUSTED'
                : 'DECART_CREDITS_EXHAUSTED',
            );
          }
          stopLiveSession({
            captureSnap: true,
            keepLocalPreview: isCredits,
            nextPhase: isCredits ? 'setup_guide' : 'expired',
            note: isCredits
              ? 'Gương Video Trực Tiếp hiện đang bận — bạn có thể chuyển ngay sang chế độ Thử Ảnh Chuẩn HD.'
              : 'Phiên Gương Video đã kết thúc an toàn và lưu khung hình cuối vào khay đối chiếu.',
          });
        },
      });

      if (unmountedRef.current) {
        handle.disconnect();
        return;
      }

      decartHandleRef.current = handle;
      lastSwappedSigRef.current =
        outfitSignature || buildGarmentSignature(primaryGarment);
      setActiveSwapLabel(
        initialGarmentDescriptor?.name ?? primaryGarment?.name ?? null,
      );
      setPhase('live');
      setConnectionLabel('Trực tiếp · 25–30 FPS');
      startCountdownBreaker(resolvedMaxSec);
    } catch (err) {
      if (unmountedRef.current) return;

      if (canUseLocalCpuLive) {
        fallbackToLocalLive('Gương Video Cloud đang bận');
        return;
      }

      if (isDecartLiveTokenError(err) && err.isNotConfigured) {
        setSetupErrorCode(err.code);
        setSetupReasonMessage(err.message);
        stopLiveSession({
          captureSnap: false,
          keepLocalPreview: true,
          nextPhase: 'setup_guide',
          note: null,
        });
        return;
      }

      if (isDecartLiveTokenError(err) && err.isRateLimited) {
        setSetupErrorCode(err.code);
        stopLiveSession({
          captureSnap: false,
          keepLocalPreview: true,
          nextPhase: 'setup_guide',
          note: err.message,
        });
        setSetupReasonMessage(err.message);
        showAtelierToast(err.message, 'warning');
        return;
      }

      const fallbackMsg =
        err instanceof Error && err.message.trim().length > 0
          ? err.message
          : 'Gương Video Trực Tiếp đang bận — bạn có thể chuyển ngay sang chế độ Thử Ảnh Chuẩn HD.';

      if (isDecartLiveTokenError(err)) {
        setSetupErrorCode(err.code);
      }
      stopLiveSession({
        captureSnap: false,
        keepLocalPreview: true,
        nextPhase: 'setup_guide',
        note: fallbackMsg,
      });
      setSetupReasonMessage(fallbackMsg);
    }
  }, [
    canUseLocalCpuLive,
    ensureLocalWebcamStream,
    handleStartLocalCpuLiveMirror,
    handleStartSmoothLiveMirror,
    headers,
    liveModelName,
    liveProvider,
    outfitSignature,
    primaryGarment,
    privacyConsent,
    resolveActiveOutfitDescriptor,
    smoothLiveAvailable,
    startCountdownBreaker,
    stopLiveSession,
    streamAvailable,
    streamMaxSeconds,
  ]);

  const handleHotSwapClick = useCallback(
    (garment: TryOnSynthesisGarmentInput) => {
      setMultiLayerBadgeInfo(null);
      setActiveSwapLabel(garment.name);
      if (onHotSwapGarment) {
        onHotSwapGarment(garment);
        return;
      }
      if (phaseRef.current === 'live') {
        lastSwappedSigRef.current = buildGarmentSignature(garment);
        void executeLiveHotSwap(
          {
            productId: garment.productId,
            name: garment.name,
            colorName: garment.colorName,
            slot: garment.slot,
            imageSource: garment.garmentStudioDataUrl ?? garment.garmentImageUrl,
          },
          { productId: garment.productId },
        );
      }
    },
    [executeLiveHotSwap, onHotSwapGarment],
  );

  const timerToneClass =
    remainingSec <= 2
      ? 'border-rose-500/90 bg-rose-950/88 text-rose-200 animate-pulse shadow-[0_0_20px_rgba(244,63,94,0.6)]'
      : remainingSec <= 5
        ? 'border-amber-400/85 bg-amber-950/88 text-[#E5E5E5] shadow-[0_0_16px_rgba(245,158,11,0.45)]'
        : 'border-[#FFFFFF]/35 bg-[#111214]/82 text-[#FFFFFF]';

  const timerToneData =
    remainingSec <= 2 ? 'crimson' : remainingSec <= 5 ? 'amber' : 'white';

  const isStreamingUi =
    phase === 'live' ||
    phase === 'live_smooth' ||
    phase === 'live_cpu' ||
    phase === 'connecting';
  const isActiveLiveStream =
    phase === 'live_smooth' || phase === 'live_cpu' || phase === 'live';
  const isSmoothLive = phase === 'live_smooth';
  const isLocalCpuLive = phase === 'live_cpu';
  const canRecordCanvas = Boolean(pickBestRecorderMimeType());
  const normalizedSetupCode = (setupErrorCode ?? '').toUpperCase();
  const effectiveSetupMode: 'fal_lucy' | 'remote_gpu' | 'decart_lucy' =
    normalizedSetupCode.startsWith('FAL_') || liveProvider === 'fal_lucy'
      ? 'fal_lucy'
      : normalizedSetupCode === 'REMOTE_STREAM_GPU_REQUIRED' ||
          liveProvider === 'remote_gpu'
        ? 'remote_gpu'
        : 'decart_lucy';

  return (
    <div
      data-testid="live-video-mirror-slot"
      data-stream-phase={phase}
      data-stream-available={String(streamAvailable)}
      data-live-provider={liveProvider}
      data-pose-gate-passed={String(poseGatePassed)}
      data-pose-tone={poseGuideTone}
      className="flex h-full w-full flex-col items-center justify-center gap-1.5"
    >
      {/* Top Action Strip: Cloud World-Model / Local CPU Live Badge + Camera Garment Scan Trigger */}
      <div className="flex w-full max-w-[440px] shrink-0 flex-wrap items-center justify-between gap-1.5 px-0.5">
        <span className="inline-flex items-center gap-1.5 rounded-full border border-[#FFFFFF]/45 bg-[#111214] px-3 py-1 text-[10px] font-medium text-[#FFFFFF]">
          <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-pulse" />
          <span>
            {preferSmoothLocalFirst || isSmoothLive
              ? 'Gương 3D 60 FPS · Cục bộ 0₫'
              : streamAvailable
                ? 'Gương Video Trực Tiếp · Thử đồ theo chuyển động'
                : localCpuLiveAvailable
                  ? 'Gương Trực Tiếp · Xử lý Cục Bộ 0₫ (ONNX CPU)'
                  : 'Gương Video Trực Tiếp · Thử đồ theo chuyển động'}
          </span>
        </span>

        <button
          type="button"
          data-testid="live-mirror-scan-garment-cam-btn"
          onClick={() => setScannerOpen(true)}
          title="Giơ chiếc áo hoặc quần thật lên trước Camera để tách nền sạch & mặc thử ngay!"
          className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full border border-[#FFFFFF]/70 bg-[#27272A] px-2.5 py-1 text-[10px] font-semibold text-[#FFFFFF] transition-colors hover:bg-[#FFFFFF] hover:text-[#111111]"
        >
          <span>📷 Quét áo thật qua Cam</span>
        </button>
      </div>

      {/* Non-blocking Vision Multi-Layer Outfit Chip (Pinterest / Editorial Drop) */}
      {multiLayerScanning ? (
        <div
          role="status"
          className="flex w-full max-w-[440px] shrink-0 items-center gap-2 rounded-xl border border-[#FFFFFF]/45 bg-[#18181B]/92 px-3 py-1 text-[10px] text-[#FFFFFF]"
        >
          <span className="h-2.5 w-2.5 shrink-0 animate-spin rounded-full border border-[#FFFFFF]/35 border-t-[#FFFFFF]" />
          <span className="truncate">
            ✦ TryVibe Fashion Store AI đang nhận diện &amp; bóc tách các lớp trang phục...
          </span>
        </div>
      ) : multiLayerBadgeInfo ? (
        <div
          data-testid="live-mirror-vision-multilayer-badge"
          role="status"
          className="flex w-full max-w-[440px] shrink-0 items-center justify-between gap-2 rounded-xl border border-[#FFFFFF]/55 bg-[#18181B]/94 px-3 py-1 text-[10px] text-[#FFFFFF] shadow-sm"
        >
          <span className="min-w-0 truncate">
            <strong className="font-semibold text-[#FFFFFF]">
              ✦ TryVibe Fashion Store AI đã bóc tách {multiLayerBadgeInfo.layerCount} lớp:
            </strong>{' '}
            {multiLayerBadgeInfo.labels.join(' + ')}
          </span>
          <button
            type="button"
            aria-label="Đóng nhãn bóc tách đa lớp"
            onClick={() => setMultiLayerBadgeInfo(null)}
            className="shrink-0 cursor-pointer rounded-full px-1.5 py-0.5 text-[9.5px] text-[#E5E5E5]/75 hover:bg-[#27272A] hover:text-[#FFFFFF]"
          >
            ✕
          </button>
        </div>
      ) : null}

      <input
        ref={customGarmentInputRef}
        type="file"
        data-testid="live-mirror-custom-garment-input"
        accept="image/jpeg,image/png,image/webp"
        className="sr-only"
        onChange={(event) => {
          const picked = event.target.files?.[0];
          event.target.value = '';
          if (picked) {
            void applyCustomGarmentInput({ file: picked });
          }
        }}
      />

      <CameraGarmentScannerOverlay
        open={scannerOpen}
        onClose={() => setScannerOpen(false)}
        onGarmentScanned={handleScannedGarmentEquip}
        sharedStream={localStreamRef.current}
        hintSlot={primaryGarment?.slot ?? 'upper'}
        headers={headers}
      />

      <div
        onDragEnter={(event) => {
          event.preventDefault();
          setDragActive(true);
        }}
        onDragOver={(event) => {
          event.preventDefault();
          setDragActive(true);
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            setDragActive(false);
          }
        }}
        onDrop={(event) => {
          event.preventDefault();
          setDragActive(false);

          const tryvibePayload = parseTryVibeGarmentDragData(event.dataTransfer);
          if (tryvibePayload) {
            setMultiLayerBadgeInfo(null);
            if (onGarmentPayloadDrop) {
              onGarmentPayloadDrop(tryvibePayload);
              return;
            }
            if (phaseRef.current === 'live' && tryvibePayload.imageUrl) {
              lastSwappedSigRef.current = `${tryvibePayload.productId}|${tryvibePayload.variantId ?? ''}|${tryvibePayload.imageUrl}`;
              void executeLiveHotSwap(
                {
                  productId: tryvibePayload.productId,
                  name: tryvibePayload.name,
                  colorName: tryvibePayload.colorName,
                  slot: tryvibePayload.slot ?? 'upper',
                  imageSource:
                    tryvibePayload.garmentStudioDataUrl ??
                    tryvibePayload.imageUrl,
                },
                { productId: tryvibePayload.productId },
              );
            }
            return;
          }

          const extracted = extractDroppedOrPastedImageSource(event.dataTransfer);
          if (extracted) {
            void applyCustomGarmentInput(extracted);
          }
        }}
        className={`relative flex aspect-[3/4] min-h-0 flex-1 max-h-full max-w-full flex-col justify-between overflow-hidden rounded-2xl border bg-[#111214] text-[#FFFFFF] shadow-[0_24px_64px_-24px_rgba(0,0,0,0.9)] transition-all ${
          dragActive
            ? 'border-[#FFFFFF] ring-2 ring-[#FFFFFF]/70'
            : 'border-[#FFFFFF]/45'
        }`}
      >
        {/* Persistent Cloud WebRTC Remote + Local Preview Video Layers */}
        <video
          ref={remoteVideoRef}
          data-testid="live-mirror-remote-video"
          autoPlay
          playsInline
          muted
          className={`absolute inset-0 h-full w-full object-cover transition-opacity duration-300 ${
            phase === 'live' && remoteStreamReady ? 'opacity-100' : 'opacity-0'
          }`}
        />
        <video
          ref={localVideoRef}
          data-testid="live-mirror-local-video"
          autoPlay
          playsInline
          muted
          style={{ transform: 'scaleX(-1)' }}
          className={`absolute inset-0 h-full w-full object-cover transition-opacity duration-300 ${
            !localPreviewActive
              ? 'opacity-0'
              : isSmoothLive
                ? 'opacity-[0.001]'
                : phase === 'live' && remoteStreamReady
                  ? 'opacity-0'
                  : phase === 'setup_guide'
                    ? 'opacity-85'
                    : 'opacity-100'
          }`}
        />

        {/* Smooth 30–60 FPS AR Live Mirror Canvas Overlay (Zero-PII RAM-only) */}
        <canvas
          ref={smoothCanvasRef}
          width={576}
          height={768}
          data-testid="live-mirror-smooth-canvas"
          className={`pointer-events-none absolute inset-0 z-10 h-full w-full object-cover transition-opacity duration-200 ${
            isSmoothLive ? 'opacity-100' : 'opacity-0'
          }`}
        />

        {/* Inline Recorded 5s Video Playback Preview Overlay */}
        {recordedPreview ? (
          <div
            data-testid="live-mirror-recorded-preview"
            className="absolute inset-0 z-30 flex flex-col justify-between bg-[#111214]/96 p-3"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-full border border-[#FFFFFF]/60 bg-[#18181B] px-2.5 py-1 font-mono text-[10px] font-semibold text-[#FFFFFF]">
                <span>🎬</span>
                <span>
                  Video 30 FPS · {(recordedPreview.durationMs / 1000).toFixed(1)}s · .
                  {recordedPreview.extension}
                </span>
              </span>
              <button
                type="button"
                data-testid="live-mirror-close-recorded-btn"
                onClick={clearRecordedPreview}
                className="cursor-pointer rounded-full border border-[#FFFFFF]/45 bg-[#111214] px-2.5 py-1 text-[10px] text-[#E5E5E5] hover:border-[#FFFFFF] hover:text-[#FFFFFF]"
              >
                ✕ Quay lại Gương
              </button>
            </div>

            <div className="relative my-2 flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-xl border border-[#FFFFFF]/45 bg-black">
              <video
                src={recordedPreview.url}
                autoPlay
                loop
                muted
                playsInline
                controls
                data-testid="live-mirror-recorded-video"
                className="h-full w-full object-contain"
              />
            </div>

            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-[9.5px] text-[#E5E5E5]/75">
                Chỉ lưu tạm trên RAM · 0₫
              </span>
              <button
                type="button"
                data-testid="live-mirror-download-recorded-btn"
                onClick={handleDownloadRecordedVideo}
                className="cursor-pointer rounded-full bg-[#FFFFFF] hover:bg-[#E5E5E5] px-3.5 py-1.5 text-[10.5px] font-semibold text-[#111111] shadow-md hover:brightness-105"
              >
                ⬇ Tải Video (.{recordedPreview.extension})
              </button>
            </div>
          </div>
        ) : null}

        {/* Local CPU/ONNX Live Try-On Synthesized Frame Overlay (Zero-PII RAM-only) */}
        {isLocalCpuLive && cpuFrameUrl && !cpuShowCameraOnly ? (
          <img
            src={cpuFrameUrl}
            alt="Kết quả Gương Trực Tiếp TryVibe"
            data-testid="live-mirror-cpu-frame"
            draggable={false}
            className="pointer-events-none absolute inset-0 z-10 h-full w-full object-cover transition-opacity duration-300"
          />
        ) : null}

        {/* Drag-over Live Hot-Swap Cue */}
        {dragActive ? (
          <div className="pointer-events-none absolute inset-0 z-40 flex items-center justify-center bg-[#111214]/82 p-4 text-center">
            <span className="rounded-full border border-[#FFFFFF] bg-[#111214]/94 px-4 py-2 text-xs font-semibold text-[#FFFFFF] shadow-2xl">
              ✦ Thả để tách nền sạch &amp; mặc trực tiếp lên Gương Video AI
            </span>
          </div>
        ) : null}

        {/* 4-beat OpticalBlurVeil during Cloud WebRTC Hot-Swap */}
        {isStreamingUi ? (
          <OpticalBlurVeil
            visible={hotSwapping}
            resultKey={hotSwapResultKey}
            progress={hotSwapProgress}
            badgeLabel="Gương Video Trực Tiếp"
            headline="Đang đổi trang phục trên Gương Video..."
            footerNote="Đang hòa trộn phom dáng · Hoàn tất sau 2–4 giây"
          />
        ) : null}

        {/* PHASE A: Live / Connecting HUD (100% hidden while smoothRecording for clean Zero-HUD video!) */}
        {isStreamingUi ? (
          smoothRecording ? null : (
            <>
              {/* Minimal Top HUD */}
              <div className="relative z-20 flex flex-wrap items-center justify-between gap-1.5 p-3">
                <div className="flex flex-wrap items-center gap-1.5">
                  {isSmoothLive ? (
                    <>
                      <span
                        data-testid="live-mirror-smooth-badge"
                        className="inline-flex items-center gap-1.5 rounded-full border border-emerald-400/55 bg-[#111214]/92 px-2.5 py-1 font-mono text-[10px] font-semibold whitespace-nowrap text-emerald-200"
                      >
                        <span
                          aria-hidden="true"
                          className={`h-2 w-2 rounded-full ${
                            smoothRigLoading
                              ? 'bg-amber-300 animate-pulse'
                              : 'bg-emerald-400'
                          }`}
                        />
                        <span>
                          {smoothRigLoading
                            ? 'Đang đổi trang phục...'
                            : 'Gương 3D 60 FPS · Cục bộ 0₫'}
                        </span>
                      </span>
                      <span
                        ref={fpsTextRef}
                        data-testid="live-mirror-fps-pill"
                        className="inline-flex items-center rounded-full border border-[#FFFFFF]/45 bg-[#111214]/92 px-2 py-1 font-mono text-[10px] font-semibold whitespace-nowrap tabular-nums text-[#FFFFFF]"
                      >
                        ~60 FPS
                      </span>
                    </>
                  ) : isLocalCpuLive ? (
                    <span
                      data-testid="live-mirror-cpu-status-pill"
                      className="inline-flex items-center gap-1.5 rounded-full border border-emerald-400/55 bg-[#111214]/92 px-3 py-1 font-mono text-[10.5px] font-semibold text-emerald-200"
                    >
                      <span
                        aria-hidden="true"
                        className={`h-2 w-2 rounded-full ${
                          cpuSynthesizing
                            ? 'bg-amber-300 animate-pulse'
                            : 'bg-emerald-400'
                        }`}
                      />
                      <span>
                        {cpuSynthesizing
                          ? 'Đang ướm đồ AI...'
                          : cpuLatencyMs
                            ? `Cục bộ AI · ${cpuLatencyMs}ms`
                            : 'Gương Trực Tiếp · Cục bộ'}
                      </span>
                    </span>
                  ) : (
                    <span
                      data-testid="live-mirror-countdown-timer"
                      data-timer-tone={timerToneData}
                      className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 font-mono text-xs font-semibold tracking-wider transition-colors duration-300 ${timerToneClass}`}
                    >
                      <span
                        aria-hidden="true"
                        className={`h-2 w-2 rounded-full ${
                          remainingSec <= 2
                            ? 'bg-rose-400'
                            : remainingSec <= 5
                              ? 'bg-amber-400'
                              : 'bg-emerald-400'
                        }`}
                      />
                      <span>{formatTimerSec(remainingSec)}</span>
                    </span>
                  )}

                  {typeof tokenMeta?.dailyRemaining === 'number' &&
                  typeof tokenMeta?.dailyLimit === 'number' ? (
                    <span
                      data-testid="live-mirror-daily-cap"
                      className="hidden rounded-full border border-[#FFFFFF]/40 bg-[#111214]/92 px-2.5 py-1 font-mono text-[9.5px] text-[#E5E5E5] sm:inline-flex"
                    >
                      Còn {tokenMeta.dailyRemaining}/{tokenMeta.dailyLimit} phiên
                    </span>
                  ) : null}
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {isSmoothLive ? (
                    <button
                      type="button"
                      data-testid="live-mirror-smooth-toggle-original-btn"
                      onClick={() => setSmoothShowOriginal((prev) => !prev)}
                      className="cursor-pointer rounded-full border border-[#FFFFFF]/55 bg-[#111214]/92 px-2.5 py-1 text-[10px] font-medium whitespace-nowrap text-[#E5E5E5] hover:border-[#FFFFFF] hover:text-[#FFFFFF]"
                    >
                      {smoothShowOriginal ? 'Xem đồ 3D' : 'So sánh gốc'}
                    </button>
                  ) : isLocalCpuLive && cpuFrameUrl ? (
                    <button
                      type="button"
                      data-testid="live-mirror-cpu-toggle-view-btn"
                      onClick={() => setCpuShowCameraOnly((prev) => !prev)}
                      className="cursor-pointer rounded-full border border-[#FFFFFF]/55 bg-[#111214]/92 px-2.5 py-1 text-[10px] font-medium text-[#E5E5E5] hover:border-[#FFFFFF] hover:text-[#FFFFFF]"
                    >
                      {cpuShowCameraOnly ? 'Xem kết quả AI' : 'So sánh gốc'}
                    </button>
                  ) : null}

                  <button
                    type="button"
                    data-testid="live-mirror-capture-moment-btn"
                    onClick={() => {
                      captureMoment({ preferSharpest: true });
                    }}
                    title="Chụp lưu khung hình sắc nét (tự xóa sau 15 phút) vào khay đối chiếu 0/3"
                    className="cursor-pointer rounded-full border border-[#FFFFFF]/60 bg-[#27272A]/92 px-2.5 py-1 text-[10px] font-medium text-[#FFFFFF] transition-colors hover:border-[#FFFFFF] hover:bg-[#FFFFFF] hover:text-[#111111]"
                  >
                    ♡ Lưu Look
                  </button>

                  <button
                    type="button"
                    data-testid="live-mirror-stop-btn"
                    onClick={() =>
                      stopLiveSession({
                        captureSnap:
                          !isLocalCpuLive && !isSmoothLive && autoCaptureOnFinish,
                        keepLocalPreview: false,
                        nextPhase: 'idle',
                        note: isSmoothLive
                          ? 'Đã dừng Gương 3D 60 FPS Cục Bộ.'
                          : isLocalCpuLive
                            ? 'Đã dừng Gương Trực Tiếp Cục Bộ.'
                            : autoCaptureOnFinish
                              ? 'Đã dừng Gương Video Trực Tiếp & lưu khung hình nét nhất vào khay đối chiếu.'
                              : 'Đã dừng Gương Video Trực Tiếp.',
                      })
                    }
                    className="cursor-pointer rounded-full border border-[#FFFFFF]/45 bg-[#111214]/92 px-2.5 py-1 text-[10px] font-medium text-[#FFFFFF] hover:bg-[#FFFFFF] hover:text-[#111111]"
                  >
                    Dừng
                  </button>
                </div>
              </div>

              {isActiveLiveStream && poseTooClose ? (
                <div
                  data-testid="live-mirror-too-close-pill"
                  role="status"
                  aria-live="polite"
                  className="pointer-events-none relative z-20 mx-3 flex justify-center"
                >
                  <span className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-[#C81E1E]/75 bg-[#111214]/92 px-3 py-1 text-[10.5px] font-medium text-[#E5E5E5] shadow-md">
                    <span
                      aria-hidden="true"
                      className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-amber-400"
                    />
                    <span className="truncate">Lùi lại 1 bước · {poseHint}</span>
                  </span>
                </div>
              ) : null}

              {isSmoothLive && smoothGuestRigHint ? (
                <div
                  data-testid="live-mirror-guest-rig-hint"
                  role="status"
                  className="relative z-20 mx-3 mb-2 flex items-center justify-between gap-2 rounded-full border border-[#FFFFFF]/45 bg-[#111214]/92 px-3 py-1 text-[10px] text-[#E5E5E5] shadow-sm"
                >
                  <span className="truncate">
                    ✦ Đăng nhập để bật tách nền AI CoreML &amp; dệt CatVTON HD
                  </span>
                  <button
                    type="button"
                    aria-label="Ẩn gợi ý đăng nhập"
                    onClick={() => setSmoothGuestRigHint(false)}
                    className="shrink-0 cursor-pointer rounded-full px-1 text-[9.5px] text-[#E5E5E5]/70 hover:text-[#FFFFFF]"
                  >
                    ✕
                  </button>
                </div>
              ) : null}

              {isLocalCpuLive && cpuErrorMsg ? (
                <div
                  role="status"
                  className="relative z-20 mx-3 mb-2 rounded-xl border border-[#C81E1E]/55 bg-[#111214]/92 px-3 py-1.5 text-[10.5px] text-[#E5E5E5]"
                >
                  {cpuErrorMsg}
                </div>
              ) : null}
            </>
          )
        ) : phase === 'setup_guide' ? (
          /* PHASE B: Cloud Provider Setup Guide + Clean Primary CTA to Generative Static HD (0đ) */
          <div
            data-testid="live-mirror-setup-guide"
            data-setup-provider={effectiveSetupMode}
            className={`relative z-20 flex h-full w-full flex-col items-center justify-between p-4 text-center ${
              localPreviewActive
                ? 'bg-gradient-to-b from-[#111214]/70 via-[#111214]/30 to-[#111214]/92'
                : 'bg-[radial-gradient(circle_at_50%_20%,#27272A_0%,#111214_62%,#111214_100%)]'
            }`}
          >
            <div className="flex w-full items-center justify-between gap-2">
              <span
                data-testid="live-mirror-offline-fallback-badge"
                className="inline-flex items-center gap-1.5 rounded-full border border-[#FFFFFF]/45 bg-[#111214]/88 px-2.5 py-1 text-[10px] font-medium text-[#FFFFFF] backdrop-blur-md"
              >
                <span
                  aria-hidden="true"
                  className={`h-1.5 w-1.5 rounded-full ${
                    localPreviewActive
                      ? 'bg-emerald-400 animate-pulse'
                      : 'bg-[#FFFFFF]'
                  }`}
                />
                <span>
                  {localPreviewActive
                    ? 'Camera Xem Trước Đang Chạy'
                    : 'Gương Video Trực Tiếp · Đang tạm bận'}
                </span>
              </span>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  data-testid="live-mirror-custom-garment-btn"
                  onClick={() => customGarmentInputRef.current?.click()}
                  className="cursor-pointer rounded-full border border-dashed border-[#FFFFFF]/65 bg-[#18181B]/90 px-2.5 py-1 text-[10px] font-medium text-[#FFFFFF] backdrop-blur-md hover:bg-[#FFFFFF] hover:text-[#111111]"
                >
                  + Thử ảnh bất kỳ
                </button>
                {!localPreviewActive ? (
                  <button
                    type="button"
                    data-testid="live-mirror-preview-webcam-btn"
                    onClick={() => void handleStartLocalPreviewOnly()}
                    className="cursor-pointer rounded-full border border-[#FFFFFF]/45 bg-[#18181B]/90 px-2.5 py-1 text-[10px] font-medium text-[#FFFFFF] backdrop-blur-md hover:border-[#FFFFFF] hover:text-[#FFFFFF]"
                  >
                    Bật gương soi
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => stopCameraTracks()}
                    className="cursor-pointer rounded-full border border-[#FFFFFF]/45 bg-[#111214]/85 px-2.5 py-1 text-[10px] text-[#E5E5E5] backdrop-blur-md hover:border-[#FFFFFF]"
                  >
                    Tắt camera
                  </button>
                )}
              </div>
            </div>

            <div className="my-auto w-full max-w-[374px] rounded-2xl border border-[#FFFFFF]/50 bg-[#111214]/94 p-4 text-left shadow-[0_20px_50px_rgba(0,0,0,0.75)] backdrop-blur-md">
              <p className="text-[9.5px] font-semibold tracking-[0.18em] uppercase text-[#FFFFFF]/85">
                Phòng Thử Đồ AI TryVibe
              </p>
              <h3 className="mt-1 font-editorial text-lg leading-snug font-light text-[#FFFFFF]">
                Gương Video Trực Tiếp hiện đang bận
              </h3>

              {setupReasonMessage || statusNote ? (
                <p className="mt-1.5 rounded-lg border border-[#FFFFFF]/25 bg-[#27272A]/85 px-2.5 py-1.5 text-[10.5px] leading-snug text-[#E5E5E5]">
                  {setupReasonMessage || statusNote}
                </p>
              ) : null}

              <p className="mt-2 text-[10.5px] leading-relaxed text-[#E5E5E5]/85">
                Bạn có thể chuyển ngay sang chế độ{' '}
                <strong className="text-[#FFFFFF]">Thử Ảnh Chuẩn HD</strong> để
                ướm thử mọi thiết kế với độ sắc nét cao và bảo mật riêng tư tự
                xóa sau 15 phút.
              </p>

              <div className="mt-3.5 flex flex-col gap-2">
                {canUseLocalCpuLive ? (
                  <button
                    type="button"
                    data-testid="live-mirror-fallback-local-cpu-btn"
                    onClick={() => {
                      if (!privacyConsent) {
                        onPrivacyConsentChange(true);
                      }
                      void (smoothLiveAvailable
                        ? handleStartSmoothLiveMirror()
                        : handleStartLocalCpuLiveMirror());
                    }}
                    className="w-full cursor-pointer rounded-full bg-[#FFFFFF] hover:bg-[#E5E5E5] px-4 py-2.5 text-center text-[11px] font-semibold tracking-[0.03em] text-[#111111] shadow-[0_10px_28px_rgba(255,255,255,0.2)] transition-all hover:brightness-105"
                  >
                    {smoothLiveAvailable
                      ? '✦ Dùng Gương 3D 60 FPS · Cục bộ 0₫'
                      : '✦ Dùng Gương Trực Tiếp Cục Bộ 0₫ (ONNX CPU)'}
                  </button>
                ) : null}

                <button
                  type="button"
                  data-testid="live-mirror-fallback-offline-btn"
                  onClick={() => {
                    stopCameraTracks();
                    onSwitchToOfflineHd();
                  }}
                  className={
                    canUseLocalCpuLive
                      ? 'w-full cursor-pointer rounded-full border border-[#FFFFFF]/60 bg-[#18181B] px-4 py-2 text-center text-[11px] font-medium text-[#FFFFFF] transition-all hover:bg-[#27272A]'
                      : 'w-full cursor-pointer rounded-full bg-[#FFFFFF] hover:bg-[#E5E5E5] px-4 py-2.5 text-center text-[11px] font-semibold tracking-[0.03em] text-[#111111] shadow-[0_10px_28px_rgba(255,255,255,0.2)] transition-all hover:brightness-105'
                  }
                >
                  ✦ Chuyển sang Thử Ảnh Chuẩn HD
                </button>

                {streamAvailable || effectiveSetupMode === 'remote_gpu' ? (
                  <button
                    type="button"
                    data-testid="live-mirror-retry-connect-btn"
                    onClick={() => {
                      if (!privacyConsent) {
                        onPrivacyConsentChange(true);
                      }
                      void handleStartCloudWebRtcStream();
                    }}
                    className="w-full cursor-pointer rounded-full border border-[#FFFFFF]/45 bg-[#18181B] px-3 py-1.5 text-[10px] font-medium text-[#E5E5E5] transition-colors hover:border-[#FFFFFF] hover:text-[#FFFFFF]"
                  >
                    Thử kết nối lại Gương Video
                  </button>
                ) : null}
              </div>
            </div>

            <div className="flex w-full items-center justify-between rounded-xl border border-[#FFFFFF]/25 bg-[#111214]/82 px-3 py-1.5 font-mono text-[9.5px] text-[#E5E5E5]/80 backdrop-blur-sm">
              <span>Bảo mật riêng tư · Tự xóa ảnh sau 15 phút</span>
              <span className="text-[#FFFFFF]">✦ Thử Ảnh Chuẩn HD</span>
            </div>
          </div>
        ) : (
          /* PHASE C: Ready-to-Start Live Video Mirror Card */
          <div className="relative z-20 flex h-full w-full flex-col items-center justify-between bg-[radial-gradient(circle_at_50%_20%,#27272A_0%,#111214_62%,#111214_100%)] p-5 text-center">
            <div className="flex w-full flex-wrap items-center justify-between gap-2">
              <span
                data-testid="live-mirror-ready-badge"
                className="inline-flex items-center gap-1.5 rounded-full border border-[#FFFFFF]/45 bg-[#18181B]/90 px-3 py-1 text-[10px] font-medium text-[#FFFFFF]"
              >
                <span
                  aria-hidden="true"
                  className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400"
                />
                <span>
                  {preferSmoothLocalFirst
                    ? activeGarments.length > 1
                      ? `Phối ${activeGarments.length} món · Gương 3D 60 FPS 0₫`
                      : 'Gương 3D 60 FPS · Cục bộ 0₫'
                    : localCpuLiveAvailable
                      ? activeGarments.length > 1
                        ? `Phối ${activeGarments.length} món · Cục bộ ONNX 0₫`
                        : 'Gương Trực Tiếp · Cục bộ ONNX 0₫'
                      : activeGarments.length > 1
                        ? `Phối ${activeGarments.length} món · 0:${streamMaxSeconds}`
                        : `Gương Video Trực Tiếp · 0:${streamMaxSeconds}`}
                </span>
              </span>

              <button
                type="button"
                data-testid="live-mirror-custom-garment-btn"
                onClick={() => customGarmentInputRef.current?.click()}
                className="cursor-pointer rounded-full border border-dashed border-[#FFFFFF]/65 bg-[#18181B]/90 px-2.5 py-1 text-[10px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#FFFFFF] hover:text-[#111111]"
              >
                + Thử ảnh trang phục bất kỳ
              </button>
            </div>

            <div className="my-auto flex max-w-[348px] flex-col items-center gap-3">
              <div className="flex h-14 w-14 items-center justify-center rounded-full border border-[#FFFFFF]/45 bg-[#27272A]/85 font-editorial text-2xl text-[#FFFFFF]">
                ✦
              </div>

              <h3 className="font-editorial text-2xl font-light text-[#FFFFFF]">
                {phase === 'expired'
                  ? 'Phiên Gương Video Đã Kết Thúc'
                  : preferSmoothLocalFirst
                    ? 'Gương 3D 60 FPS · Cục bộ 0₫'
                    : 'Gương Video Trực Tiếp'}
              </h3>

              <p className="text-xs leading-relaxed text-[#E5E5E5]/82">
                {statusNote ||
                  (preferSmoothLocalFirst
                    ? 'Ướm thử 3D mượt 60 FPS ngay trên trình duyệt & máy cục bộ 0₫ (MediaPipe 3D + lưới trang phục 3D / GLB, chỉ xử lý trong RAM) — quay video 5s/10s/15s sạch không HUD, chọn độ ôm Ôm/Vừa/Rộng hoặc tự dệt CatVTON AI HD sau 2,5s!'
                    : localCpuLiveAvailable
                      ? 'Ướm thử trực tiếp trên Camera cục bộ 0₫ (xử lý hoàn toàn trong RAM, không lưu ổ cứng) — đổi món tức thì, kéo thả ảnh hoặc quét áo thật qua Cam.'
                      : 'Ướm thử trực tiếp trang phục theo chuyển động cơ thể — kéo thả ảnh bất kỳ, dán Ctrl+V hoặc quét áo thật qua Camera để thử ngay.')}
              </p>

              {!privacyConsent ? (
                <label className="mt-1 flex w-full cursor-pointer items-start gap-2 rounded-xl border border-[#FFFFFF]/40 bg-[#111214]/85 p-2.5 text-left text-[10.5px] text-[#E5E5E5]/90">
                  <input
                    type="checkbox"
                    data-testid="live-mirror-privacy-checkbox"
                    checked={privacyConsent}
                    onChange={(e) => onPrivacyConsentChange(e.target.checked)}
                    className="mt-0.5 h-4 w-4 shrink-0 accent-[#FFFFFF]"
                  />
                  <span>
                    {preferSmoothLocalFirst || localCpuLiveAvailable ? (
                      <>
                        Tôi đồng ý bật{' '}
                        <strong className="text-[#FFFFFF]">
                          {preferSmoothLocalFirst
                            ? 'Gương 3D 60 FPS Cục Bộ'
                            : 'Gương Trực Tiếp Cục Bộ'}
                        </strong>{' '}
                        (chỉ xử lý khung hình trong RAM, tự xóa sau 15 phút và
                        tự ngắt camera khi chuyển tab).
                      </>
                    ) : (
                      <>
                        Tôi đồng ý bật Gương Video Trực Tiếp giới hạn tối đa{' '}
                        <strong className="text-[#FFFFFF]">
                          0:{streamMaxSeconds}
                        </strong>{' '}
                        và tự động ngắt camera khi chuyển tab.
                      </>
                    )}
                  </span>
                </label>
              ) : null}

              <div className="mt-2 flex w-full flex-col gap-2">
                <button
                  type="button"
                  data-testid="live-mirror-start-btn"
                  disabled={!privacyConsent}
                  onClick={() =>
                    void (preferSmoothLocalFirst
                      ? handleStartSmoothLiveMirror()
                      : localCpuLiveAvailable
                        ? handleStartLocalCpuLiveMirror()
                        : handleStartCloudWebRtcStream())
                  }
                  className="w-full cursor-pointer rounded-full bg-[#FFFFFF] hover:bg-[#E5E5E5] px-5 py-2.5 text-xs font-semibold tracking-[0.12em] uppercase text-[#111111] transition-all hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {preferSmoothLocalFirst
                    ? 'Bắt đầu Gương 3D 60 FPS (Cục bộ 0₫)'
                    : localCpuLiveAvailable
                      ? 'Bắt đầu Gương Trực Tiếp (Cục bộ 0₫)'
                      : `Bắt đầu Gương Video (0:${streamMaxSeconds})`}
                </button>

                <button
                  type="button"
                  data-testid="live-mirror-fallback-offline-btn"
                  onClick={onSwitchToOfflineHd}
                  className="w-full cursor-pointer rounded-full border border-[#FFFFFF]/45 bg-[#27272A] px-5 py-2 text-[11px] font-medium text-[#FFFFFF] transition-all hover:bg-[#3F3F46]"
                >
                  Chuyển sang Thử Ảnh Chuẩn HD
                </button>
              </div>
            </div>

            {preferSmoothLocalFirst || localCpuLiveAvailable ? (
              <div className="flex w-full items-center justify-between rounded-xl border border-[#FFFFFF]/22 bg-[#18181B]/75 px-3 py-1.5 font-mono text-[9.5px] text-[#E5E5E5]/80">
                <span className="text-emerald-300">100% Cục bộ 0₫</span>
                <span>MediaPipe · 60 FPS</span>
                <span>Chỉ lưu tạm RAM</span>
              </div>
            ) : (
              <div className="flex w-full items-center justify-between rounded-xl border border-[#FFFFFF]/22 bg-[#18181B]/75 px-3 py-1.5 font-mono text-[9.5px] text-[#E5E5E5]/75">
                <span>0:40–0:06 Trắng</span>
                <span className="text-amber-300">0:05–0:03 Hổ phách</span>
                <span className="text-rose-300">0:02–0:01 Đỏ</span>
              </div>
            )}
          </div>
        )}
      </div>

      {/* External Dock BELOW the 3:4 Mirror Viewport (keeps 100% of torso/outfit unobstructed + Zero-HUD recording stop bar) */}
      {(isSmoothLive || isLocalCpuLive || phase === 'live') ? (
        <div
          data-testid="live-mirror-external-dock"
          className="w-full max-w-[440px] shrink-0 space-y-1.5 rounded-xl border border-[#FFFFFF]/35 bg-[#111214] p-2 text-[#FFFFFF]"
        >
          {isSmoothLive ? (
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              {/* 1-Click Fit Preset Selector (Ôm / Vừa / Rộng) */}
              <div
                role="group"
                aria-label="Chọn phom đồ 3D"
                data-testid="live-mirror-fit-preset-group"
                className="inline-flex items-center rounded-full border border-[#FFFFFF]/45 bg-[#111214] p-0.5 text-[9.5px]"
              >
                {FIT_MODE_OPTIONS.map((opt) => {
                  const selected = fitMode === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      data-testid={`live-mirror-fit-${opt.id}`}
                      aria-pressed={selected}
                      onClick={() => setFitMode(opt.id)}
                      className={`cursor-pointer rounded-full px-2 py-0.5 font-medium whitespace-nowrap transition-colors ${
                        selected
                          ? 'bg-[#FFFFFF] font-semibold text-[#111111]'
                          : 'text-[#E5E5E5] hover:text-[#FFFFFF]'
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>

              {/* Zero-HUD Video Duration (5s / 10s / 15s) + Record/Stop Countdown */}
              {canRecordCanvas ? (
                <div className="inline-flex items-center gap-1">
                  {!smoothRecording ? (
                    <div
                      role="group"
                      aria-label="Thời lượng quay video"
                      data-testid="live-mirror-record-duration-group"
                      className="inline-flex items-center rounded-full border border-[#FFFFFF]/40 bg-[#111214] p-0.5 font-mono text-[9px]"
                    >
                      {RECORD_DURATION_OPTIONS.map((sec) => (
                        <button
                          key={sec}
                          type="button"
                          data-testid={`live-mirror-duration-${sec}s`}
                          aria-pressed={recordDurationSec === sec}
                          onClick={() => {
                            setRecordDurationSec(sec);
                            setSmoothRecRemainingSec(sec);
                          }}
                          className={`cursor-pointer rounded-full px-1.5 py-0.5 whitespace-nowrap tabular-nums transition-colors ${
                            recordDurationSec === sec
                              ? 'bg-[#27272A] font-semibold text-[#FFFFFF]'
                              : 'text-[#E5E5E5]/75 hover:text-[#FFFFFF]'
                          }`}
                        >
                          {sec}s
                        </button>
                      ))}
                    </div>
                  ) : null}
                  <button
                    type="button"
                    data-testid="live-mirror-record-5s-btn"
                    onClick={() => void handleToggleSmoothRecord5s()}
                    className={`cursor-pointer rounded-full border px-2.5 py-0.5 text-[9.5px] font-semibold whitespace-nowrap tabular-nums transition-colors ${
                      smoothRecording
                        ? 'border-rose-400 bg-rose-950 text-rose-200 animate-pulse'
                        : 'border-rose-400/60 bg-[#18181B] text-rose-200 hover:bg-rose-500 hover:text-white'
                    }`}
                  >
                    {smoothRecording
                      ? `■ Đang quay ${smoothRecRemainingSec}s · Dừng`
                      : `● Quay ${recordDurationSec}s`}
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-1.5 text-[10px]">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="truncate font-medium tracking-[0.1em] uppercase text-[#FFFFFF]">
                Hot-Swap · Kéo thả ảnh / Ctrl+V / Quét Cam
              </span>
              {activeGarments.length > 1 ? (
                <span
                  data-testid="live-mirror-outfit-sheet-badge"
                  className="shrink-0 rounded-full border border-[#FFFFFF]/60 bg-[#27272A] px-2 py-0.5 font-mono text-[9px] font-semibold text-[#FFFFFF]"
                >
                  ✦ Phối {activeGarments.length} món
                </span>
              ) : null}
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-1">
              {isSmoothLive ? (
                <>
                  <button
                    type="button"
                    data-testid="live-mirror-capture-to-catvton-btn"
                    disabled={hdHandoffPending}
                    onClick={handleCaptureToHdCatVtonClick}
                    className="cursor-pointer rounded-full bg-[#FFFFFF] hover:bg-[#E5E5E5] px-2.5 py-0.5 text-[9.5px] font-semibold whitespace-nowrap text-[#111111] shadow-sm transition-all hover:brightness-105 disabled:cursor-wait disabled:opacity-65"
                  >
                    {hdHandoffPending
                      ? 'Đang chuyển CatVTON HD...'
                      : '✦ Chụp & Dệt CatVTON AI Thật'}
                  </button>
                  <button
                    type="button"
                    data-testid="live-mirror-auto-hd-stillness-toggle"
                    aria-pressed={autoHdOnStillness}
                    onClick={() => setAutoHdOnStillness((prev) => !prev)}
                    title="Tự động chụp & dệt CatVTON AI HD khi giữ dáng đứng yên 2,5 giây"
                    className={`cursor-pointer rounded-full border px-2 py-0.5 font-mono text-[9px] whitespace-nowrap transition-colors ${
                      autoHdOnStillness
                        ? 'border-[#FFFFFF] bg-[#27272A] font-semibold text-[#FFFFFF]'
                        : 'border-[#FFFFFF]/35 bg-[#111214] text-[#E5E5E5]/75 hover:border-[#FFFFFF]/60'
                    }`}
                  >
                    {autoHdOnStillness ? '✓ Tự dệt HD 2,5s' : 'Tự dệt HD 2,5s'}
                  </button>
                </>
              ) : isLocalCpuLive ? (
                <>
                  <button
                    type="button"
                    data-testid="live-mirror-capture-to-catvton-btn"
                    disabled={hdHandoffPending}
                    onClick={handleCaptureToHdCatVtonClick}
                    className="cursor-pointer rounded-full bg-[#FFFFFF] hover:bg-[#E5E5E5] px-2.5 py-0.5 text-[9.5px] font-semibold whitespace-nowrap text-[#111111] transition-all hover:brightness-105 disabled:cursor-wait disabled:opacity-65"
                  >
                    {hdHandoffPending
                      ? 'Đang chuyển CatVTON HD...'
                      : '✦ Chụp & Dệt CatVTON AI Thật'}
                  </button>
                  <button
                    type="button"
                    data-testid="live-mirror-cpu-refresh-btn"
                    disabled={cpuSynthesizing}
                    onClick={() =>
                      void runCpuLiveFrameCaptureAndSynthesize({
                        forceCancelPrevious: true,
                      })
                    }
                    className="cursor-pointer rounded-full border border-[#FFFFFF]/80 bg-[#27272A] px-2.5 py-0.5 text-[9.5px] font-semibold text-[#FFFFFF] transition-all hover:bg-[#3F3F46] disabled:opacity-60"
                  >
                    {cpuSynthesizing ? 'Đang ướm...' : '↻ Ướm khung này'}
                  </button>
                  <button
                    type="button"
                    data-testid="live-mirror-cpu-autosync-toggle"
                    aria-pressed={cpuAutoSync}
                    onClick={() => setCpuAutoSync((prev) => !prev)}
                    className={`cursor-pointer rounded-full border px-2 py-0.5 font-mono text-[9px] transition-colors ${
                      cpuAutoSync
                        ? 'border-[#FFFFFF]/70 bg-[#27272A] text-[#FFFFFF]'
                        : 'border-[#FFFFFF]/30 bg-[#111214] text-[#E5E5E5]/65'
                    }`}
                  >
                    {cpuAutoSync ? '✓ Tự cập nhật' : 'Tự cập nhật: Tắt'}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  data-testid="live-mirror-auto-capture-toggle"
                  aria-pressed={autoCaptureOnFinish}
                  onClick={() => setAutoCaptureOnFinish((prev) => !prev)}
                  title="Tự động chọn khung hình sắc nét nhất khi đồng hồ chạm 0:00"
                  className={`cursor-pointer rounded-full border px-2 py-0.5 font-mono text-[9px] transition-colors ${
                    autoCaptureOnFinish
                      ? 'border-[#FFFFFF]/70 bg-[#27272A] text-[#FFFFFF]'
                      : 'border-[#FFFFFF]/30 bg-[#111214] text-[#E5E5E5]/65'
                  }`}
                >
                  {autoCaptureOnFinish ? '✓ Tự chụp 0:00' : 'Tự chụp 0:00: Tắt'}
                </button>
              )}
              {!isSmoothLive ? (
                <span className="hidden font-mono text-[9.5px] text-[#E5E5E5]/80 sm:inline">
                  {connectionLabel}
                </span>
              ) : null}
            </div>
          </div>

          <div className="flex gap-1.5 overflow-x-auto pb-0.5">
            <button
              type="button"
              onClick={() => setScannerOpen(true)}
              className="flex shrink-0 cursor-pointer items-center gap-1 rounded-full border border-[#FFFFFF]/80 bg-[#27272A] px-2.5 py-1 text-[10px] font-semibold text-[#FFFFFF] transition-colors hover:bg-[#FFFFFF] hover:text-[#111111]"
            >
              <span>📷 Quét áo thật qua Cam</span>
            </button>

            <button
              type="button"
              data-testid="live-mirror-custom-garment-btn"
              onClick={() => customGarmentInputRef.current?.click()}
              title="Tải lên, kéo thả ảnh hoặc dán (Ctrl+V) bất kỳ ảnh trang phục nào vào gương"
              className="flex shrink-0 cursor-pointer items-center gap-1 rounded-full border border-dashed border-[#FFFFFF]/75 bg-[#27272A] px-2.5 py-1 text-[10px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#FFFFFF] hover:text-[#111111]"
            >
              <span>+ Thử ảnh bất kỳ</span>
            </button>

            {quickSwapGarments.slice(0, 6).map((item) => {
              const active = primaryGarment?.productId === item.productId;
              const swapping = hotSwappingId === item.productId;
              return (
                <button
                  key={item.productId}
                  type="button"
                  data-testid={`live-hotswap-${item.productId}`}
                  onClick={() => handleHotSwapClick(item)}
                  className={`flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-[10px] transition-all ${
                    active
                      ? 'border-[#FFFFFF] bg-[#FFFFFF] font-semibold text-[#111111]'
                      : 'border-[#FFFFFF]/35 bg-[#18181B] text-[#FFFFFF]/85 hover:border-[#FFFFFF]'
                  }`}
                >
                  <span
                    className="h-2.5 w-2.5 rounded-full border border-black/25"
                    style={{ backgroundColor: item.colorHex }}
                  />
                  <span className="max-w-[96px] truncate">
                    {swapping ? 'Đang đổi...' : item.name}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}
