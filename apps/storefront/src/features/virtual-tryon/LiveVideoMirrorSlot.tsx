'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { io, type Socket } from 'socket.io-client';
import {
  GarmentLayerCategory,
  TRYON_STREAM_MAX_SECONDS,
  TryOnSignalType,
  requiresFullBodyFraming,
  type TryOnCapabilitiesDTO,
  type TryOnMultiLayerScanResponse,
} from '@atelier/contracts';
import { showAtelierToast } from '@/components/AtelierToastProvider';
import { getStoredSession } from '@/lib/api-client';
import { getOrCreateGuestSessionId } from '@/lib/guest-session';
import {
  AnywearSilhouetteGate,
  type SilhouetteGateTone,
} from './AnywearSilhouetteGate';
import { CameraGarmentScannerOverlay } from './CameraGarmentScannerOverlay';
import { installMediaPipeConsoleGuard } from './lib/mediapipeConsoleGuard';
import {
  buildOutfitCollageSheet,
  buildOutfitSignature,
  cleanAndNormalizeCustomGarmentImage,
  extractDroppedOrPastedImageSource,
} from './lib/outfitCollage';
import { OpticalBlurVeil } from './OpticalBlurVeil';
import {
  captureScoredVideoSnapshot,
  connectDecartLiveMirror,
  emitTryOnDemandSignal,
  inspectTryOnVision,
  isDecartLiveTokenError,
  mapMultiLayerScanToGarmentPayloads,
  parseTryVibeGarmentDragData,
  prepareVisionDataUrlFromCustomInput,
  requestLiveStreamOffer,
  resolveDecartRealtimeModel,
  scanMultiLayerGarmentSet,
  type DecartGarmentDescriptor,
  type DecartLiveMirrorHandle,
  type DecartTokenMeta,
  type TryOnDragGarmentPayload,
  type TryOnSynthesisGarmentInput,
  type TryOnSynthesisProgress,
  type VideoSnapshotResult,
} from './vton';

export interface LiveVideoMirrorSlotProps {
  capabilities: TryOnCapabilitiesDTO | null;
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
  onCameraActiveChange?: (active: boolean) => void;
}

type StreamPhase = 'idle' | 'connecting' | 'live' | 'expired' | 'setup_guide';

interface RawMediaPipeLandmark {
  x: number;
  y: number;
  z?: number;
  visibility?: number;
}

interface LightweightPoseHandle {
  detectForVideo: (
    video: HTMLVideoElement,
    timestampMs: number,
  ) => { landmarks?: RawMediaPipeLandmark[][] };
  close?: () => void;
}

const LOCAL_POSE_MODEL_URL = '/models/pose_landmarker_lite.task';
const CDN_POSE_MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task';
const LOCAL_POSE_WASM_URL = '/models/wasm';
const LOCAL_POSE_WASM_PROBE_URL = '/models/wasm/vision_wasm_internal.js';
const CDN_POSE_WASM_URL =
  'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@latest/wasm';

const HOT_SWAP_MIN_VEIL_MS = 1850;
const VISIBILITY_DISCONNECT_TOAST =
  'Đã tạm dừng Gương Video khi chuyển tab để tiết kiệm lượt sử dụng';

function resolveRealtimeUrl(): string {
  if (typeof window === 'undefined') return '/realtime';
  const explicit = process.env.NEXT_PUBLIC_REALTIME_URL?.trim();
  if (explicit) return `${explicit.replace(/\/+$/, '')}/realtime`;
  const { protocol, hostname, port } = window.location;
  if (port === '3000' && (hostname === '127.0.0.1' || hostname === 'localhost')) {
    return `${protocol}//${hostname}:4000/realtime`;
  }
  return '/realtime';
}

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

async function initLightweightPoseDetector(): Promise<LightweightPoseHandle | null> {
  if (typeof window === 'undefined') return null;
  installMediaPipeConsoleGuard();
  const loader = (async (): Promise<LightweightPoseHandle | null> => {
    try {
      const vision = await import('@mediapipe/tasks-vision');
      let wasmBase = CDN_POSE_WASM_URL;
      try {
        const probe = await fetch(LOCAL_POSE_WASM_PROBE_URL, { method: 'HEAD' });
        if (probe.ok) wasmBase = LOCAL_POSE_WASM_URL;
      } catch {
        // Fallback to CDN WASM
      }

      let modelUrl = CDN_POSE_MODEL_URL;
      try {
        const probe = await fetch(LOCAL_POSE_MODEL_URL, { method: 'HEAD' });
        if (probe.ok) modelUrl = LOCAL_POSE_MODEL_URL;
      } catch {
        // Fallback to CDN model
      }

      let fileset: Awaited<
        ReturnType<typeof vision.FilesetResolver.forVisionTasks>
      > | null = null;
      for (const candidate of wasmBase === LOCAL_POSE_WASM_URL
        ? [LOCAL_POSE_WASM_URL, CDN_POSE_WASM_URL]
        : [CDN_POSE_WASM_URL]) {
        try {
          fileset = await vision.FilesetResolver.forVisionTasks(candidate);
          break;
        } catch {
          // Try next candidate
        }
      }
      if (!fileset) return null;

      for (const candidate of modelUrl === LOCAL_POSE_MODEL_URL
        ? [LOCAL_POSE_MODEL_URL, CDN_POSE_MODEL_URL]
        : [CDN_POSE_MODEL_URL]) {
        try {
          const detector = await vision.PoseLandmarker.createFromOptions(fileset, {
            baseOptions: { modelAssetPath: candidate },
            runningMode: 'VIDEO',
            numPoses: 1,
            minPoseDetectionConfidence: 0.48,
            minPosePresenceConfidence: 0.48,
            minTrackingConfidence: 0.48,
          });
          return detector as unknown as LightweightPoseHandle;
        } catch {
          // Try next model candidate
        }
      }
      return null;
    } catch {
      return null;
    }
  })();

  const timeout = new Promise<null>((resolve) => {
    window.setTimeout(() => resolve(null), 5500);
  });

  return Promise.race([loader, timeout]);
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

  if (fullBodyRequired && (!hipsVisible || shoulderWidth > 0.44)) {
    return {
      isTooClose: true,
      aligned: false,
      tone: 'amber',
      hint: 'Mẫu Đầm / Quần cần lấy rộng hơn — lùi lại 1 bước để thấy eo và thân dưới',
    };
  }

  if (shoulderWidth > 0.52 || leftX < 0.04 || rightX > 0.96) {
    return {
      isTooClose: true,
      aligned: false,
      tone: 'amber',
      hint: 'Lùi lại 1 bước (~80cm–1.2m) để gương Video AI dựng dáng áo tự nhiên nhất',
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
  onCameraActiveChange,
}: LiveVideoMirrorSlotProps) {
  const streamMaxSeconds = Math.min(
    TRYON_STREAM_MAX_SECONDS,
    Math.max(10, capabilities?.streamMaxSeconds ?? TRYON_STREAM_MAX_SECONDS),
  );
  const streamAvailable = Boolean(
    capabilities?.streamVtonAvailable || capabilities?.realtimeVideoAvailable,
  );
  const liveProvider =
    capabilities?.liveVideoProvider ?? (streamAvailable ? 'decart_lucy' : 'none');
  const liveModelName = capabilities?.liveVideoModel || 'lucy-vton-latest';

  const primaryGarment = activeGarments[0] ?? null;
  const outfitSignature = buildOutfitSignature(activeGarments);
  const fullBodyRequired = activeGarments.some(
    (g) =>
      requiresFullBodyFraming(g.garmentCategory) ||
      g.slot === 'lower' ||
      g.slot === 'onePiece',
  );

  const [phase, setPhase] = useState<StreamPhase>(() =>
    streamAvailable ? 'idle' : 'setup_guide',
  );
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

  // Anywear Step-back silhouette gate state
  const [poseTooClose, setPoseTooClose] = useState(false);
  const [poseGatePassed, setPoseGatePassed] = useState(false);
  const [poseGuideTone, setPoseGuideTone] =
    useState<SilhouetteGateTone>('neutral');
  const [poseHint, setPoseHint] = useState<string>(
    'Đứng chính diện giữa gương · lùi nhẹ để hiện rõ hai vai',
  );

  const customGarmentInputRef = useRef<HTMLInputElement | null>(null);
  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);

  const decartHandleRef = useRef<DecartLiveMirrorHandle | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const socketRef = useRef<Socket | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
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
    }
  }, []);

  const captureMoment = useCallback(
    (opts: { silentToast?: boolean; preferSharpest?: boolean } = {}): boolean => {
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
        const defaultIdlePhase: StreamPhase = streamAvailable
          ? 'idle'
          : 'setup_guide';
        setPhase(opts.nextPhase ?? defaultIdlePhase);
        setRemainingSec(streamMaxSeconds);
        setPoseTooClose(false);
        setPoseGatePassed(false);
        if (opts.note !== undefined) {
          setStatusNote(opts.note);
        }
      }
    },
    [
      captureMoment,
      disconnectTransportOnly,
      stopCameraTracks,
      streamAvailable,
      streamMaxSeconds,
    ],
  );

  // Sync Cloud WebRTC setup_guide vs idle
  useEffect(() => {
    if (phase === 'idle' && !streamAvailable) {
      setPhase('setup_guide');
    } else if (phase === 'setup_guide' && streamAvailable && !setupReasonMessage) {
      setPhase('idle');
    }
  }, [phase, setupReasonMessage, streamAvailable]);

  // Guaranteed hardware & WebRTC teardown on unmount
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      disconnectTransportOnly();
      stopCameraTracks();
    };
  }, [disconnectTransportOnly, stopCameraTracks]);

  // Free-Credit Saver #2: Auto-disconnect on tab switch / minimize (`visibilitychange`)
  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'hidden' && !document.hidden) return;
      const current = phaseRef.current;
      if (current === 'live' || current === 'connecting') {
        stopLiveSession({
          captureSnap: false,
          keepLocalPreview: false,
          nextPhase: !streamAvailable ? 'setup_guide' : 'idle',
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
  }, [stopCameraTracks, stopLiveSession, streamAvailable]);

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
  // Cloud World-Model WebRTC (`Decart Lucy VTON` / `fal.ai` / `:4029`)
  // ==========================================================================

  // Throttled Anywear Step-back Gate for Cloud WebRTC mode
  useEffect(() => {
    if (phase !== 'live' && phase !== 'connecting') {
      return undefined;
    }

    let cancelled = false;
    let detector: LightweightPoseHandle | null = null;
    let pollTimer: number | null = null;
    let alignedSince: number | null = null;

    const fallbackDissolveTimer = window.setTimeout(() => {
      if (!cancelled && !detector) {
        setPoseTooClose(false);
        setPoseGuideTone('gold');
        setPoseGatePassed(true);
      }
    }, 2200);

    void initLightweightPoseDetector().then((inst) => {
      if (cancelled) {
        inst?.close?.();
        return;
      }
      detector = inst;
      if (!inst) {
        setPoseTooClose(false);
        setPoseGuideTone('gold');
        setPoseGatePassed(true);
        return;
      }

      pollTimer = window.setInterval(() => {
        if (cancelled || !detector) return;
        const videoEl = localVideoRef.current;
        if (!videoEl || videoEl.readyState < 2 || videoEl.videoWidth <= 0) return;

        try {
          const result = detector.detectForVideo(videoEl, performance.now());
          const evaluation = evaluateLiveProximity(
            result.landmarks?.[0],
            fullBodyRequired,
          );
          setPoseTooClose(evaluation.isTooClose);
          setPoseGuideTone(evaluation.tone);
          setPoseHint(evaluation.hint);

          if (evaluation.aligned && !evaluation.isTooClose) {
            if (alignedSince === null) {
              alignedSince = Date.now();
            } else if (Date.now() - alignedSince >= 650) {
              setPoseGatePassed(true);
            }
          } else {
            alignedSince = null;
            if (evaluation.isTooClose) {
              setPoseGatePassed(false);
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
  }, [fullBodyRequired, phase]);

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
                  colorHex: p.colorHex ?? '#EBCF8F',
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
                `Qwen3.5 Vision đã tự động bóc tách ${layerPayloads.length} lớp trang phục từ ảnh mẫu`,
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

        const session = getStoredSession();
        const guestSessionId = getOrCreateGuestSessionId();
        const socket = io(resolveRealtimeUrl(), {
          path: '/socket.io/',
          transports: ['websocket', 'polling'],
          withCredentials: true,
          auth: {
            ...(session?.accessToken ? { token: session.accessToken } : {}),
            guestSessionId,
          },
          timeout: 6000,
        });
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
    ensureLocalWebcamStream,
    headers,
    liveModelName,
    liveProvider,
    outfitSignature,
    primaryGarment,
    privacyConsent,
    resolveActiveOutfitDescriptor,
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
        ? 'border-amber-400/85 bg-amber-950/88 text-amber-200 shadow-[0_0_16px_rgba(245,158,11,0.45)]'
        : 'border-[#FBF7EF]/35 bg-[#1C1410]/82 text-[#FBF7EF]';

  const timerToneData =
    remainingSec <= 2 ? 'crimson' : remainingSec <= 5 ? 'amber' : 'white';

  const isStreamingUi = phase === 'live' || phase === 'connecting';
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
      className="flex h-full w-full flex-col items-center justify-center gap-1.5"
    >
      {/* Top Action Strip: Cloud World-Model Badge + Camera Garment Scan Trigger */}
      <div className="flex w-full max-w-[440px] shrink-0 flex-wrap items-center justify-between gap-1.5 px-0.5">
        <span className="inline-flex items-center gap-1.5 rounded-full border border-[#B08A4A]/45 bg-[#140E0B] px-3 py-1 text-[10px] font-medium text-[#EBCF8F]">
          <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-pulse" />
          <span>Gương Video Trực Tiếp · Thử đồ theo chuyển động</span>
        </span>

        <button
          type="button"
          data-testid="live-mirror-scan-garment-cam-btn"
          onClick={() => setScannerOpen(true)}
          title="Giơ chiếc áo hoặc quần thật lên trước Camera để tách nền sạch & mặc thử ngay!"
          className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full border border-[#EBCF8F]/70 bg-[#271C15] px-2.5 py-1 text-[10px] font-semibold text-[#EBCF8F] transition-colors hover:bg-[#EBCF8F] hover:text-[#1C1410]"
        >
          <span>📷 Quét áo thật qua Cam</span>
        </button>
      </div>

      {/* Non-blocking Vision Multi-Layer Outfit Chip (Pinterest / Editorial Drop) */}
      {multiLayerScanning ? (
        <div
          role="status"
          className="flex w-full max-w-[440px] shrink-0 items-center gap-2 rounded-xl border border-[#B08A4A]/45 bg-[#1B130F]/92 px-3 py-1 text-[10px] text-[#EBCF8F]"
        >
          <span className="h-2.5 w-2.5 shrink-0 animate-spin rounded-full border border-[#EBCF8F]/35 border-t-[#EBCF8F]" />
          <span className="truncate">
            ✦ Qwen3.5 Vision đang nhận diện &amp; bóc tách các lớp trang phục...
          </span>
        </div>
      ) : multiLayerBadgeInfo ? (
        <div
          data-testid="live-mirror-vision-multilayer-badge"
          role="status"
          className="flex w-full max-w-[440px] shrink-0 items-center justify-between gap-2 rounded-xl border border-[#EBCF8F]/55 bg-[#1B130F]/94 px-3 py-1 text-[10px] text-[#FBF7EF] shadow-sm"
        >
          <span className="min-w-0 truncate">
            <strong className="font-semibold text-[#EBCF8F]">
              ✦ Qwen3.5 Vision đã bóc tách {multiLayerBadgeInfo.layerCount} lớp:
            </strong>{' '}
            {multiLayerBadgeInfo.labels.join(' + ')}
          </span>
          <button
            type="button"
            aria-label="Đóng nhãn bóc tách đa lớp"
            onClick={() => setMultiLayerBadgeInfo(null)}
            className="shrink-0 cursor-pointer rounded-full px-1.5 py-0.5 text-[9.5px] text-[#EBD9B4]/75 hover:bg-[#2B2019] hover:text-[#EBCF8F]"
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
        className={`relative flex aspect-[3/4] min-h-0 flex-1 max-h-full max-w-full flex-col justify-between overflow-hidden rounded-2xl border bg-[#16100C] text-[#FBF7EF] shadow-[0_24px_64px_-24px_rgba(0,0,0,0.9)] transition-all ${
          dragActive
            ? 'border-[#EBCF8F] ring-2 ring-[#EBCF8F]/70'
            : 'border-[#B08A4A]/45'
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
              : phase === 'live' && remoteStreamReady
                ? 'opacity-0'
                : phase === 'setup_guide'
                  ? 'opacity-85'
                  : 'opacity-100'
          }`}
        />

        {/* Drag-over Live Hot-Swap Cue */}
        {dragActive ? (
          <div className="pointer-events-none absolute inset-0 z-40 flex items-center justify-center bg-[#1C1410]/68 p-4 text-center backdrop-blur-xs">
            <span className="rounded-full border border-[#EBCF8F] bg-[#1C1410]/92 px-4 py-2 text-xs font-semibold text-[#EBCF8F] shadow-2xl">
              ✦ Thả để tách nền sạch &amp; mặc trực tiếp lên Gương Video AI
            </span>
          </div>
        ) : null}

        {/* Anywear Step-back Gate layered cleanly over live webcam feed */}
        {isStreamingUi ? (
          <AnywearSilhouetteGate
            fullBodyRequired={fullBodyRequired}
            garmentCategory={primaryGarment?.garmentCategory ?? null}
            isTooClose={poseTooClose}
            gatePassed={poseGatePassed}
            guideTone={poseGuideTone}
            hint={poseHint}
          />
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

        {/* PHASE A: Live / Connecting HUD */}
        {isStreamingUi ? (
          <>
            {/* Top HUD */}
            <div className="relative z-20 flex flex-wrap items-center justify-between gap-1.5 p-3">
              <div className="flex flex-wrap items-center gap-1.5">
                <span
                  data-testid="live-mirror-countdown-timer"
                  data-timer-tone={timerToneData}
                  className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 font-mono text-xs font-semibold tracking-wider backdrop-blur-md transition-colors duration-300 ${timerToneClass}`}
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

                {typeof tokenMeta?.dailyRemaining === 'number' &&
                typeof tokenMeta?.dailyLimit === 'number' ? (
                  <span
                    data-testid="live-mirror-daily-cap"
                    className="hidden rounded-full border border-[#B08A4A]/40 bg-[#1C1410]/80 px-2.5 py-1 font-mono text-[9.5px] text-[#EBD9B4] backdrop-blur-md sm:inline-flex"
                  >
                    Còn {tokenMeta.dailyRemaining}/{tokenMeta.dailyLimit} phiên
                  </span>
                ) : null}
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  data-testid="live-mirror-capture-moment-btn"
                  onClick={() => {
                    captureMoment({ preferSharpest: true });
                  }}
                  title="Chụp lưu khung hình sắc nét (tự xóa sau 15 phút) vào khay đối chiếu 0/3"
                  className="cursor-pointer rounded-full border border-[#EBCF8F]/60 bg-[#2B2019]/88 px-2.5 py-1 text-[10px] font-medium text-[#FBF7EF] backdrop-blur-md transition-colors hover:border-[#EBCF8F] hover:bg-[#EBCF8F] hover:text-[#1C1410]"
                >
                  ♡ Lưu Look
                </button>

                <button
                  type="button"
                  data-testid="live-mirror-stop-btn"
                  onClick={() =>
                    stopLiveSession({
                      captureSnap: autoCaptureOnFinish,
                      keepLocalPreview: false,
                      nextPhase: 'idle',
                      note: autoCaptureOnFinish
                        ? 'Đã dừng Gương Video Trực Tiếp & lưu khung hình nét nhất vào khay đối chiếu.'
                        : 'Đã dừng Gương Video Trực Tiếp.',
                    })
                  }
                  className="cursor-pointer rounded-full border border-[#EBCF8F]/45 bg-[#1C1410]/85 px-2.5 py-1 text-[10px] font-medium text-[#EBCF8F] backdrop-blur-md hover:bg-[#EBCF8F] hover:text-[#1C1410]"
                >
                  Dừng
                </button>
              </div>
            </div>

            {/* Bottom Hot-Swap Garment Rail */}
            <div className="relative z-20 m-3 space-y-2 rounded-xl border border-[#B08A4A]/35 bg-[#1C1410]/86 p-2.5 backdrop-blur-md">
              <div className="flex flex-wrap items-center justify-between gap-2 text-[10px]">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate font-medium tracking-[0.12em] uppercase text-[#EBCF8F]">
                    Hot-Swap · Kéo thả ảnh / Ctrl+V / Quét Cam
                  </span>
                  {activeGarments.length > 1 ? (
                    <span
                      data-testid="live-mirror-outfit-sheet-badge"
                      className="shrink-0 rounded-full border border-[#EBCF8F]/60 bg-[#2B2019] px-2 py-0.5 font-mono text-[9px] font-semibold text-[#EBCF8F]"
                    >
                      ✦ Phối {activeGarments.length} món
                    </span>
                  ) : null}
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    data-testid="live-mirror-auto-capture-toggle"
                    aria-pressed={autoCaptureOnFinish}
                    onClick={() => setAutoCaptureOnFinish((prev) => !prev)}
                    title="Tự động chọn khung hình sắc nét nhất khi đồng hồ chạm 0:00"
                    className={`cursor-pointer rounded-full border px-2 py-0.5 font-mono text-[9px] transition-colors ${
                      autoCaptureOnFinish
                        ? 'border-[#EBCF8F]/70 bg-[#2B2019] text-[#EBCF8F]'
                        : 'border-[#B08A4A]/30 bg-[#140E0B] text-[#EBD9B4]/65'
                    }`}
                  >
                    {autoCaptureOnFinish ? '✓ Tự chụp 0:00' : 'Tự chụp 0:00: Tắt'}
                  </button>
                  <span className="font-mono text-[#EBD9B4]/80">
                    {phase === 'connecting'
                      ? 'Đang mở Camera...'
                      : connectionLabel}
                  </span>
                </div>
              </div>

              <div className="flex gap-1.5 overflow-x-auto pb-0.5">
                <button
                  type="button"
                  onClick={() => setScannerOpen(true)}
                  className="flex shrink-0 cursor-pointer items-center gap-1 rounded-full border border-[#EBCF8F]/80 bg-[#2E2118] px-2.5 py-1 text-[10px] font-semibold text-[#EBCF8F] transition-colors hover:bg-[#EBCF8F] hover:text-[#1C1410]"
                >
                  <span>📷 Quét áo thật qua Cam</span>
                </button>

                <button
                  type="button"
                  data-testid="live-mirror-custom-garment-btn"
                  onClick={() => customGarmentInputRef.current?.click()}
                  title="Tải lên, kéo thả ảnh hoặc dán (Ctrl+V) bất kỳ ảnh trang phục nào vào gương"
                  className="flex shrink-0 cursor-pointer items-center gap-1 rounded-full border border-dashed border-[#EBCF8F]/75 bg-[#2A1E17] px-2.5 py-1 text-[10px] font-medium text-[#EBCF8F] transition-colors hover:bg-[#EBCF8F] hover:text-[#1C1410]"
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
                          ? 'border-[#EBCF8F] bg-[#EBCF8F] font-semibold text-[#1C1410]'
                          : 'border-[#B08A4A]/35 bg-[#241A14] text-[#FBF7EF]/85 hover:border-[#EBCF8F]'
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
          </>
        ) : phase === 'setup_guide' ? (
          /* PHASE B: Cloud Provider Setup Guide + Clean Primary CTA to Generative Static HD (0đ) */
          <div
            data-testid="live-mirror-setup-guide"
            data-setup-provider={effectiveSetupMode}
            className={`relative z-20 flex h-full w-full flex-col items-center justify-between p-4 text-center ${
              localPreviewActive
                ? 'bg-gradient-to-b from-[#1C1410]/70 via-[#1C1410]/30 to-[#140E0B]/92'
                : 'bg-[radial-gradient(circle_at_50%_20%,#2B2019_0%,#1C1410_62%,#120C09_100%)]'
            }`}
          >
            <div className="flex w-full items-center justify-between gap-2">
              <span
                data-testid="live-mirror-offline-fallback-badge"
                className="inline-flex items-center gap-1.5 rounded-full border border-[#EBCF8F]/45 bg-[#1C1410]/88 px-2.5 py-1 text-[10px] font-medium text-[#EBCF8F] backdrop-blur-md"
              >
                <span
                  aria-hidden="true"
                  className={`h-1.5 w-1.5 rounded-full ${
                    localPreviewActive
                      ? 'bg-emerald-400 animate-pulse'
                      : 'bg-[#EBCF8F]'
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
                  className="cursor-pointer rounded-full border border-dashed border-[#EBCF8F]/65 bg-[#241A14]/90 px-2.5 py-1 text-[10px] font-medium text-[#EBCF8F] backdrop-blur-md hover:bg-[#EBCF8F] hover:text-[#1C1410]"
                >
                  + Thử ảnh bất kỳ
                </button>
                {!localPreviewActive ? (
                  <button
                    type="button"
                    data-testid="live-mirror-preview-webcam-btn"
                    onClick={() => void handleStartLocalPreviewOnly()}
                    className="cursor-pointer rounded-full border border-[#EBCF8F]/45 bg-[#241A14]/90 px-2.5 py-1 text-[10px] font-medium text-[#FBF7EF] backdrop-blur-md hover:border-[#EBCF8F] hover:text-[#EBCF8F]"
                  >
                    Bật gương soi
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => stopCameraTracks()}
                    className="cursor-pointer rounded-full border border-[#B08A4A]/45 bg-[#1C1410]/85 px-2.5 py-1 text-[10px] text-[#EBD9B4] backdrop-blur-md hover:border-[#EBCF8F]"
                  >
                    Tắt camera
                  </button>
                )}
              </div>
            </div>

            <div className="my-auto w-full max-w-[374px] rounded-2xl border border-[#B08A4A]/50 bg-[#1C1410]/94 p-4 text-left shadow-[0_20px_50px_rgba(0,0,0,0.75)] backdrop-blur-md">
              <p className="text-[9.5px] font-semibold tracking-[0.18em] uppercase text-[#EBCF8F]/85">
                Phòng Thử Đồ AI TryVibe
              </p>
              <h3 className="mt-1 font-editorial text-lg leading-snug font-light text-[#FBF7EF]">
                Gương Video Trực Tiếp hiện đang bận
              </h3>

              {setupReasonMessage || statusNote ? (
                <p className="mt-1.5 rounded-lg border border-amber-400/35 bg-amber-950/45 px-2.5 py-1.5 text-[10.5px] leading-snug text-amber-100">
                  {setupReasonMessage || statusNote}
                </p>
              ) : null}

              <p className="mt-2 text-[10.5px] leading-relaxed text-[#F4EBDA]/85">
                Bạn có thể chuyển ngay sang chế độ{' '}
                <strong className="text-[#EBCF8F]">Thử Ảnh Chuẩn HD</strong> để
                ướm thử mọi thiết kế với độ sắc nét cao và bảo mật riêng tư tự
                xóa sau 15 phút.
              </p>

              <div className="mt-3.5 flex flex-col gap-2">
                <button
                  type="button"
                  data-testid="live-mirror-fallback-offline-btn"
                  onClick={() => {
                    stopCameraTracks();
                    onSwitchToOfflineHd();
                  }}
                  className="w-full cursor-pointer rounded-full bg-gradient-to-r from-[#EBCF8F] via-[#D2AC65] to-[#B08A4A] px-4 py-2.5 text-center text-[11px] font-semibold tracking-[0.03em] text-[#1C1410] shadow-[0_10px_28px_rgba(235,207,143,0.28)] transition-all hover:brightness-105"
                >
                  ✦ Chuyển sang Thử Ảnh Chuẩn HD
                </button>

                <button
                  type="button"
                  data-testid="live-mirror-retry-connect-btn"
                  onClick={() => {
                    if (!privacyConsent) {
                      onPrivacyConsentChange(true);
                    }
                    void handleStartCloudWebRtcStream();
                  }}
                  className="w-full cursor-pointer rounded-full border border-[#B08A4A]/45 bg-[#18110D] px-3 py-1.5 text-[10px] font-medium text-[#EBD9B4] transition-colors hover:border-[#EBCF8F] hover:text-[#FBF7EF]"
                >
                  Thử kết nối lại Gương Video
                </button>
              </div>
            </div>

            <div className="flex w-full items-center justify-between rounded-xl border border-[#B08A4A]/25 bg-[#1C1410]/82 px-3 py-1.5 font-mono text-[9.5px] text-[#EBD9B4]/80 backdrop-blur-sm">
              <span>Bảo mật riêng tư · Tự xóa ảnh sau 15 phút</span>
              <span className="text-[#EBCF8F]">✦ Thử Ảnh Chuẩn HD</span>
            </div>
          </div>
        ) : (
          /* PHASE C: Ready-to-Start Live Video Mirror Card */
          <div className="relative z-20 flex h-full w-full flex-col items-center justify-between bg-[radial-gradient(circle_at_50%_20%,#2B2019_0%,#1C1410_62%,#120C09_100%)] p-5 text-center">
            <div className="flex w-full flex-wrap items-center justify-between gap-2">
              <span
                data-testid="live-mirror-ready-badge"
                className="inline-flex items-center gap-1.5 rounded-full border border-[#EBCF8F]/45 bg-[#241A14]/90 px-3 py-1 text-[10px] font-medium text-[#EBCF8F]"
              >
                <span
                  aria-hidden="true"
                  className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400"
                />
                <span>
                  {activeGarments.length > 1
                    ? `Phối ${activeGarments.length} món · 0:${streamMaxSeconds}`
                    : `Gương Video Trực Tiếp · 0:${streamMaxSeconds}`}
                </span>
              </span>

              <button
                type="button"
                data-testid="live-mirror-custom-garment-btn"
                onClick={() => customGarmentInputRef.current?.click()}
                className="cursor-pointer rounded-full border border-dashed border-[#EBCF8F]/65 bg-[#241A14]/90 px-2.5 py-1 text-[10px] font-medium text-[#EBCF8F] transition-colors hover:bg-[#EBCF8F] hover:text-[#1C1410]"
              >
                + Thử ảnh trang phục bất kỳ
              </button>
            </div>

            <div className="my-auto flex max-w-[348px] flex-col items-center gap-3">
              <div className="flex h-14 w-14 items-center justify-center rounded-full border border-[#EBCF8F]/45 bg-[#2B2019]/85 font-editorial text-2xl text-[#EBCF8F]">
                ✦
              </div>

              <h3 className="font-editorial text-2xl font-light text-[#FBF7EF]">
                {phase === 'expired'
                  ? 'Phiên Gương Video Đã Kết Thúc'
                  : 'Gương Video Trực Tiếp'}
              </h3>

              <p className="text-xs leading-relaxed text-[#EBD9B4]/82">
                {statusNote ||
                  'Ướm thử trực tiếp trang phục theo chuyển động cơ thể — kéo thả ảnh bất kỳ, dán Ctrl+V hoặc quét áo thật qua Camera để thử ngay.'}
              </p>

              {!privacyConsent ? (
                <label className="mt-1 flex w-full cursor-pointer items-start gap-2 rounded-xl border border-[#B08A4A]/40 bg-[#16100C]/85 p-2.5 text-left text-[10.5px] text-[#F4EBDA]/90">
                  <input
                    type="checkbox"
                    data-testid="live-mirror-privacy-checkbox"
                    checked={privacyConsent}
                    onChange={(e) => onPrivacyConsentChange(e.target.checked)}
                    className="mt-0.5 h-4 w-4 shrink-0 accent-[#EBCF8F]"
                  />
                  <span>
                    Tôi đồng ý bật Gương Video Trực Tiếp giới hạn tối đa{' '}
                    <strong className="text-[#EBCF8F]">
                      0:{streamMaxSeconds}
                    </strong>{' '}
                    và tự động ngắt camera khi chuyển tab.
                  </span>
                </label>
              ) : null}

              <div className="mt-2 flex w-full flex-col gap-2">
                <button
                  type="button"
                  data-testid="live-mirror-start-btn"
                  disabled={!privacyConsent}
                  onClick={() => void handleStartCloudWebRtcStream()}
                  className="w-full cursor-pointer rounded-full bg-gradient-to-r from-[#EBCF8F] via-[#D2AC65] to-[#B08A4A] px-5 py-2.5 text-xs font-semibold tracking-[0.12em] uppercase text-[#1C1410] transition-all hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-45"
                >
                  Bắt đầu Gương Video (0:{streamMaxSeconds})
                </button>

                <button
                  type="button"
                  data-testid="live-mirror-fallback-offline-btn"
                  onClick={onSwitchToOfflineHd}
                  className="w-full cursor-pointer rounded-full border border-[#EBCF8F]/45 bg-[#2B2019] px-5 py-2 text-[11px] font-medium text-[#EBCF8F] transition-all hover:bg-[#38291F]"
                >
                  Chuyển sang Thử Ảnh Chuẩn HD
                </button>
              </div>
            </div>

            <div className="flex w-full items-center justify-between rounded-xl border border-[#B08A4A]/22 bg-[#221813]/75 px-3 py-1.5 font-mono text-[9.5px] text-[#EBD9B4]/75">
              <span>0:40–0:06 Trắng</span>
              <span className="text-amber-300">0:05–0:03 Hổ phách</span>
              <span className="text-rose-300">0:02–0:01 Đỏ</span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
