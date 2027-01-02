'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  TRYON_STREAM_MAX_SECONDS,
  TryOnGarmentCategory,
  TryOnMode,
  TryOnSignalType,
  requiresFullBodyFraming,
} from '@atelier/contracts';
import { showAtelierToast } from '@/components/AtelierToastProvider';
import { FORMAT_VND } from '@/lib/catalog-data';
import {
  openVirtualTryOnModal,
  type OpenTryOnOptions,
} from '@/lib/storefront-actions';
import { CameraGarmentScannerOverlay } from './CameraGarmentScannerOverlay';
import {
  cleanAndNormalizeCustomGarmentImage,
  extractDroppedOrPastedImageSource,
  inferSlotFromGarmentText,
  isCustomGarmentProductId,
} from './lib/outfitCollage';
import { OpticalBlurVeil } from './OpticalBlurVeil';
import {
  LIGHTING_PRESET_CSS_FILTER,
  MAX_COMPARE_SAVED_LOOKS,
  captureScoredVideoSnapshot,
  connectDecartLiveMirror,
  emitTryOnDemandSignal,
  fetchTryOnCapabilities,
  getCachedTryOnCapabilities,
  isAbortError,
  isDecartLiveTokenError,
  parseTryVibeGarmentDragData,
  pipMirrorStore,
  resolveDecartRealtimeModel,
  sessionPersonStore,
  synthesizeTryOn,
  type DecartGarmentDescriptor,
  type DecartLiveMirrorHandle,
  type PipMirrorSnapshot,
  type TryOnDragGarmentPayload,
  type TryOnGarmentSlot,
  type TryOnSynthesisProgress,
  type VideoSnapshotResult,
} from './vton';

export interface FloatingTryOnPiPProps {
  /** Hide when fullscreen VirtualTryOnModal is open */
  hidden?: boolean;
  /** Expand back into fullscreen VirtualTryOnModal with current garment */
  onExpandToModal?: (opts: OpenTryOnOptions) => void;
}

type PipLivePhase = 'idle' | 'connecting' | 'live' | 'expired' | 'setup_guide';

const VISIBILITY_TOAST_MESSAGE =
  'Đã tự tạm dừng Gương Video khi chuyển tab để tiết kiệm lượt sử dụng';
const PIP_HOT_SWAP_MIN_VEIL_MS = 1750;

function formatTimerSec(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function inferSlotFromPayload(
  payload: TryOnDragGarmentPayload,
): TryOnGarmentSlot {
  if (payload.slot) return payload.slot;
  if (payload.garmentCategory === TryOnGarmentCategory.OVERALL) return 'onePiece';
  if (payload.garmentCategory === TryOnGarmentCategory.LOWER) return 'lower';
  const inferred = inferSlotFromGarmentText(`${payload.slug ?? ''} ${payload.name}`);
  if (payload.garmentCategory === TryOnGarmentCategory.UPPER) {
    return inferred.slot === 'outerwear' ? 'outerwear' : 'upper';
  }
  return inferred.slot;
}

function buildOpenOptsFromGarment(
  garment: TryOnDragGarmentPayload | null,
): OpenTryOnOptions {
  if (!garment) return { mode: TryOnMode.SINGLE };
  const ref = {
    productId: garment.productId,
    variantId: garment.variantId,
    skuId: garment.skuId,
    slug: garment.slug,
    productName: garment.name,
    imageUrl: garment.imageUrl,
  };
  const slot = inferSlotFromPayload(garment);
  if (slot === 'onePiece') return { mode: TryOnMode.SINGLE, onePiece: ref };
  if (slot === 'lower') return { mode: TryOnMode.SINGLE, lower: ref };
  if (slot === 'outerwear') return { mode: TryOnMode.SINGLE, outerwear: ref };
  return { mode: TryOnMode.SINGLE, upper: ref };
}

function buildGarmentSig(garment: TryOnDragGarmentPayload | null): string {
  if (!garment) return '';
  return `${garment.productId}|${garment.variantId ?? ''}|${garment.garmentRgbaDataUrl ?? garment.imageUrl}`;
}

/**
 * Corner Picture-in-Picture (`PiP`) floating Try-On mirror:
 * - **`☁ Cloud World-Model`** (`live_webrtc`): Real Decart / fal.ai generative WebRTC stream + 0:40 Free-Credit Saver.
 * - **`📷 Quét áo thật qua Cam`**: Camera Garment Scan-to-Wear right from corner PiP.
 * - **Offline HD CatVTON** (`offline_hd`): 0đ static generative AI HD on local RTX 3050 Ti (ZERO fake 2D AR paste).
 */
export function FloatingTryOnPiP({
  hidden = false,
  onExpandToModal,
}: FloatingTryOnPiPProps) {
  const [snap, setSnap] = useState<PipMirrorSnapshot>(() =>
    pipMirrorStore.getSnapshot(),
  );
  const [dragOver, setDragOver] = useState(false);
  const [remainingSeconds, setRemainingSeconds] = useState(900);
  const [retryCount, setRetryCount] = useState(0);
  const [scannerOpen, setScannerOpen] = useState(false);

  // Live Video PiP state (Cloud WebRTC only)
  const [livePhase, setLivePhase] = useState<PipLivePhase>('idle');
  const [liveRemainingSec, setLiveRemainingSec] = useState<number>(
    TRYON_STREAM_MAX_SECONDS,
  );
  const [liveRemoteReady, setLiveRemoteReady] = useState(false);
  const [liveLocalReady, setLiveLocalReady] = useState(false);
  const [liveHotSwapping, setLiveHotSwapping] = useState(false);
  const [liveHotSwapProgress, setLiveHotSwapProgress] =
    useState<TryOnSynthesisProgress | null>(null);
  const [liveHotSwapResultKey, setLiveHotSwapResultKey] =
    useState<string>('pip-live-init');
  const [liveNotice, setLiveNotice] = useState<string | null>(null);
  const [pipSetupErrorCode, setPipSetupErrorCode] = useState<string | null>(null);
  const [autoCaptureOnFinish, setAutoCaptureOnFinish] = useState(true);

  const pipCustomGarmentInputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const reqIdRef = useRef(0);

  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);

  const decartHandleRef = useRef<DecartLiveMirrorHandle | null>(null);
  const liveTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const liveSessionIdRef = useRef<string | null>(null);
  const liveHotSwapSeqRef = useRef(0);
  const pipSnapSeqRef = useRef(0);
  const lastLiveGarmentSigRef = useRef('');
  const bestFrameRef = useRef<{ sig: string; frame: VideoSnapshotResult } | null>(
    null,
  );
  const autoCaptureOnFinishRef = useRef(autoCaptureOnFinish);
  autoCaptureOnFinishRef.current = autoCaptureOnFinish;
  const livePhaseRef = useRef<PipLivePhase>(livePhase);
  livePhaseRef.current = livePhase;
  const unmountedRef = useRef(false);

  const visible = !hidden && snap.isOpen && snap.isMinimized;
  const effectiveCaps = snap.capabilities ?? getCachedTryOnCapabilities();
  const streamAvailable = Boolean(
    effectiveCaps?.streamVtonAvailable || effectiveCaps?.realtimeVideoAvailable,
  );
  const streamMaxSeconds = Math.min(
    TRYON_STREAM_MAX_SECONDS,
    Math.max(10, effectiveCaps?.streamMaxSeconds ?? TRYON_STREAM_MAX_SECONDS),
  );
  const liveProvider =
    effectiveCaps?.liveVideoProvider ?? (streamAvailable ? 'decart_lucy' : 'none');
  const liveModelName = effectiveCaps?.liveVideoModel || 'lucy-vton-latest';

  // Live Video PiP is active only for real Cloud WebRTC
  const useLivePiPMode = snap.mode === 'live_webrtc';

  useEffect(() => {
    const unsub = pipMirrorStore.subscribe(setSnap);
    return unsub;
  }, []);

  // Hydrate capabilities automatically when PiP opens
  useEffect(() => {
    if (!visible || snap.capabilities) return undefined;
    let cancelled = false;
    void fetchTryOnCapabilities().then((caps) => {
      if (!cancelled) {
        pipMirrorStore.patch({ capabilities: caps });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [snap.capabilities, visible]);

  const stopLiveCameraTracks = useCallback(() => {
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
      setLiveLocalReady(false);
    }
  }, []);

  const capturePipLiveMoment = useCallback(
    (opts: { silentToast?: boolean; preferSharpest?: boolean } = {}): boolean => {
      const garment = pipMirrorStore.getSnapshot().activeGarment;
      const hasRemote = Boolean(
        remoteVideoRef.current && remoteVideoRef.current.videoWidth > 0,
      );
      const targetVideo = hasRemote ? remoteVideoRef.current : localVideoRef.current;

      const currentScored = captureScoredVideoSnapshot(targetVideo, {
        mirrorHorizontal: !hasRemote,
      });

      const currentSig = buildGarmentSig(garment);
      const cachedBest = bestFrameRef.current;
      const useCached = Boolean(
        opts.preferSharpest &&
          cachedBest &&
          cachedBest.sig === currentSig &&
          Date.now() - cachedBest.frame.capturedAt <= 4500 &&
          (!currentScored ||
            cachedBest.frame.sharpnessScore >
              currentScored.sharpnessScore * 1.05),
      );

      const dataUrl = useCached
        ? cachedBest!.frame.dataUrl
        : currentScored?.dataUrl ?? null;

      if (!dataUrl) {
        if (!opts.silentToast) {
          showAtelierToast(
            'Khung hình Video PiP chưa sẵn sàng — hãy đợi 1 giây rồi lưu lại.',
            'warning',
          );
        }
        return false;
      }

      const title = garment?.name || 'Khoảnh khắc Live Video PiP';
      const colorPart = garment?.colorName ? ` · ${garment.colorName}` : '';
      pipSnapSeqRef.current += 1;
      const { looks } = pipMirrorStore.pushSavedLook({
        id: `pip-live-snap-${Date.now()}-${pipSnapSeqRef.current.toString(36)}`,
        title,
        subtitle: `Live Video PiP${colorPart}`,
        priceVnd: garment?.priceVnd ?? 0,
        resultDataUrl: dataUrl,
        createdAt: Date.now(),
        garmentSummary: `${title}${colorPart}`,
        source: 'live_video',
        productId: garment?.productId,
        variantId: garment?.variantId,
        skuId: garment?.skuId,
        slug: garment?.slug,
      });

      if (garment?.productId && !isCustomGarmentProductId(garment.productId)) {
        emitTryOnDemandSignal({
          productId: garment.productId,
          skuId: garment.skuId ?? garment.variantId,
          sessionId: liveSessionIdRef.current ?? undefined,
          signalType: TryOnSignalType.LIVE_VIDEO_SNAPSHOT,
        });
      }

      if (!opts.silentToast) {
        showAtelierToast(
          `Đã lưu "${title}" vào khay đối chiếu (${looks.length}/${MAX_COMPARE_SAVED_LOOKS}) — Bấm Mở rộng để so sánh & thêm giỏ!`,
          'gold',
        );
      }
      return true;
    },
    [],
  );

  const stopPipLiveStream = useCallback(
    (
      opts: {
        captureSnap?: boolean;
        keepLocalPreview?: boolean;
        nextPhase?: PipLivePhase;
        notice?: string | null;
      } = {},
    ) => {
      if (opts.captureSnap) {
        capturePipLiveMoment({ silentToast: true, preferSharpest: true });
      }
      if (liveTimerRef.current !== null) {
        clearInterval(liveTimerRef.current);
        liveTimerRef.current = null;
      }
      if (decartHandleRef.current) {
        try {
          decartHandleRef.current.disconnect();
        } catch {
          // Ignore disconnect errors
        }
        decartHandleRef.current = null;
      }
      if (remoteVideoRef.current) {
        remoteVideoRef.current.srcObject = null;
      }
      if (!opts.keepLocalPreview) {
        stopLiveCameraTracks();
      }
      liveSessionIdRef.current = null;
      bestFrameRef.current = null;
      pipMirrorStore.patch({ liveActive: false });
      if (!unmountedRef.current) {
        setLiveRemoteReady(false);
        setLiveHotSwapping(false);
        setLiveHotSwapProgress(null);
        setLiveRemainingSec(streamMaxSeconds);
        setLivePhase(opts.nextPhase ?? 'idle');
        if (opts.notice !== undefined) {
          setLiveNotice(opts.notice);
        }
      }
    },
    [capturePipLiveMoment, stopLiveCameraTracks, streamMaxSeconds],
  );

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      if (liveTimerRef.current !== null) {
        clearInterval(liveTimerRef.current);
        liveTimerRef.current = null;
      }
      decartHandleRef.current?.disconnect();
      decartHandleRef.current = null;
      stopLiveCameraTracks();
    };
  }, [stopLiveCameraTracks]);

  useEffect(() => {
    if (!visible || !useLivePiPMode) {
      if (
        decartHandleRef.current ||
        localStreamRef.current ||
        livePhaseRef.current === 'live' ||
        livePhaseRef.current === 'connecting'
      ) {
        stopPipLiveStream({ keepLocalPreview: false, nextPhase: 'idle' });
      }
    }
  }, [stopPipLiveStream, useLivePiPMode, visible]);

  // Free-Credit Saver: auto-disconnect PiP Live Video on tab switch / minimize
  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const onVisibilityChange = () => {
      if (document.visibilityState !== 'hidden' && !document.hidden) return;
      if (
        livePhaseRef.current === 'live' ||
        livePhaseRef.current === 'connecting'
      ) {
        stopPipLiveStream({
          keepLocalPreview: false,
          nextPhase: 'idle',
          notice: VISIBILITY_TOAST_MESSAGE,
        });
        showAtelierToast(VISIBILITY_TOAST_MESSAGE, 'gold');
      } else if (localStreamRef.current) {
        stopLiveCameraTracks();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [stopLiveCameraTracks, stopPipLiveStream]);

  // ==========================================================================
  // Cloud WebRTC inside PiP (`cloud_webrtc`)
  // ==========================================================================

  useEffect(() => {
    if (
      !visible ||
      !useLivePiPMode ||
      livePhase !== 'live' ||
      liveHotSwapping ||
      !autoCaptureOnFinish
    ) {
      return undefined;
    }
    const sig = buildGarmentSig(snap.activeGarment);
    const interval = window.setInterval(() => {
      if (livePhaseRef.current !== 'live') {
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
    liveHotSwapping,
    livePhase,
    snap.activeGarment,
    useLivePiPMode,
    visible,
  ]);

  const startPipCountdown = useCallback(
    (maxSec: number) => {
      if (liveTimerRef.current !== null) {
        clearInterval(liveTimerRef.current);
      }
      const clamped = Math.min(TRYON_STREAM_MAX_SECONDS, Math.max(10, maxSec));
      setLiveRemainingSec(clamped);
      const startedAt = Date.now();
      liveTimerRef.current = setInterval(() => {
        const elapsed = Math.floor((Date.now() - startedAt) / 1000);
        const left = Math.max(0, clamped - elapsed);
        setLiveRemainingSec(left);
        if (left <= 0) {
          const shouldCapture = autoCaptureOnFinishRef.current;
          stopPipLiveStream({
            captureSnap: shouldCapture,
            keepLocalPreview: false,
            nextPhase: 'expired',
            notice: shouldCapture
              ? 'Phiên Gương Video đã kết thúc & lưu khung hình nét nhất vào khay đối chiếu.'
              : 'Phiên Gương Video đã kết thúc an toàn.',
          });
        }
      }, 250);
    },
    [stopPipLiveStream],
  );

  const handleStartPipCloudStream = useCallback(async () => {
    if (!snap.privacyConsent) {
      pipMirrorStore.patch({ privacyConsent: true });
    }

    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof RTCPeerConnection === 'undefined'
    ) {
      setLiveNotice('Trình duyệt hiện chưa hỗ trợ Gương Video Trực Tiếp.');
      setLivePhase('setup_guide');
      return;
    }

    pipMirrorStore.patch({ mode: 'live_webrtc' });
    setLiveNotice(null);
    setPipSetupErrorCode(null);
    setLivePhase('connecting');
    setLiveRemoteReady(false);

    const modelDef = resolveDecartRealtimeModel(liveModelName);
    let mediaStream = localStreamRef.current;

    try {
      if (
        !mediaStream ||
        !mediaStream.getVideoTracks().some((t) => t.readyState === 'live')
      ) {
        mediaStream = await navigator.mediaDevices.getUserMedia({
          video: {
            width: { ideal: modelDef.width },
            height: { ideal: modelDef.height },
            frameRate: { ideal: 25, max: 30 },
            facingMode: 'user',
          },
          audio: false,
        });
        if (unmountedRef.current) {
          mediaStream.getTracks().forEach((t) => t.stop());
          return;
        }
        localStreamRef.current = mediaStream;
        setLiveLocalReady(true);
        if (localVideoRef.current) {
          localVideoRef.current.srcObject = mediaStream;
          void localVideoRef.current.play().catch(() => {});
        }
      }
    } catch {
      stopPipLiveStream({
        keepLocalPreview: false,
        nextPhase: 'idle',
        notice: 'Không thể bật camera — kiểm tra quyền Camera trình duyệt.',
      });
      return;
    }

    const sessionId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? `pip-stream-${crypto.randomUUID()}`
        : `pip-stream-${Date.now()}`;
    liveSessionIdRef.current = sessionId;

    const garment = snap.activeGarment;
    const initialGarment: DecartGarmentDescriptor | null =
      garment && garment.imageUrl
        ? {
            productId: garment.productId,
            name: garment.name,
            colorName: garment.colorName,
            slot: inferSlotFromPayload(garment),
            imageSource: garment.garmentStudioDataUrl ?? garment.imageUrl,
          }
        : null;

    try {
      let resolvedMaxSec = streamMaxSeconds;
      const handle = await connectDecartLiveMirror({
        localStream: mediaStream,
        sessionId,
        liveVideoModel: liveModelName,
        initialGarment,
        onTokenMeta: (meta) => {
          resolvedMaxSec = meta.streamMaxSeconds;
        },
        onRemoteStream: (remoteStream) => {
          if (unmountedRef.current) return;
          if (remoteVideoRef.current) {
            remoteVideoRef.current.srcObject = remoteStream;
            void remoteVideoRef.current.play().catch(() => {});
          }
          setLiveRemoteReady(true);
        },
        onDisconnect: (reason) => {
          if (unmountedRef.current || livePhaseRef.current !== 'live') return;
          if (reason === 'insufficient_credits') {
            setPipSetupErrorCode(
              liveProvider === 'fal_lucy'
                ? 'FAL_BALANCE_EXHAUSTED'
                : 'DECART_CREDITS_EXHAUSTED',
            );
          }
          stopPipLiveStream({
            keepLocalPreview: reason === 'insufficient_credits',
            nextPhase: reason === 'insufficient_credits' ? 'setup_guide' : 'expired',
            notice:
              reason === 'insufficient_credits'
                ? 'Gương Video Trực Tiếp hiện đang bận — hãy chuyển sang Thử Ảnh Chuẩn HD bên dưới.'
                : 'Phiên Gương Video đã đóng an toàn.',
          });
        },
      });

      if (unmountedRef.current) {
        handle.disconnect();
        return;
      }

      decartHandleRef.current = handle;
      lastLiveGarmentSigRef.current = buildGarmentSig(garment);
      setLivePhase('live');
      pipMirrorStore.patch({ liveActive: true, errorMessage: null });
      startPipCountdown(resolvedMaxSec);
    } catch (err) {
      if (unmountedRef.current) return;
      if (isDecartLiveTokenError(err) && err.isNotConfigured) {
        setPipSetupErrorCode(err.code);
        stopPipLiveStream({
          keepLocalPreview: true,
          nextPhase: 'setup_guide',
          notice: err.message,
        });
        return;
      }
      if (isDecartLiveTokenError(err)) {
        setPipSetupErrorCode(err.code);
      }
      const msg =
        err instanceof Error && err.message
          ? err.message
          : 'Gương Video Trực Tiếp đang bận — hãy chuyển sang Thử Ảnh Chuẩn HD.';
      stopPipLiveStream({
        keepLocalPreview: true,
        nextPhase: 'setup_guide',
        notice: msg,
      });
    }
  }, [
    liveModelName,
    liveProvider,
    snap.activeGarment,
    snap.privacyConsent,
    startPipCountdown,
    stopPipLiveStream,
    streamMaxSeconds,
  ]);

  const executePipHotSwap = useCallback(
    async (descriptor: DecartGarmentDescriptor) => {
      if (livePhaseRef.current !== 'live' || !decartHandleRef.current) {
        return;
      }
      const seq = liveHotSwapSeqRef.current + 1;
      liveHotSwapSeqRef.current = seq;
      bestFrameRef.current = null;
      const startedAt = Date.now();

      setLiveHotSwapping(true);
      setLiveHotSwapProgress({
        status: 'PROCESSING',
        progressPct: 30,
        stageLabel: `Hot-Swap "${descriptor.name}"...`,
        stepCurrent: 1,
        stepTotal: 1,
      });

      try {
        await decartHandleRef.current.hotSwapGarment(descriptor);
        if (unmountedRef.current || liveHotSwapSeqRef.current !== seq) return;

        const activeGarment = pipMirrorStore.getSnapshot().activeGarment;
        const swappedProductId = descriptor.productId ?? activeGarment?.productId;
        if (swappedProductId && !isCustomGarmentProductId(swappedProductId)) {
          emitTryOnDemandSignal({
            productId: swappedProductId,
            skuId: activeGarment?.skuId ?? activeGarment?.variantId,
            sessionId: liveSessionIdRef.current ?? undefined,
            signalType: TryOnSignalType.LIVE_VIDEO_HOTSWAP,
          });
        }

        setLiveHotSwapProgress({
          status: 'PROCESSING',
          progressPct: 84,
          stageLabel: 'Hòa trộn vải trực tiếp...',
          stepCurrent: 1,
          stepTotal: 1,
        });

        const remaining = Math.max(
          420,
          PIP_HOT_SWAP_MIN_VEIL_MS - (Date.now() - startedAt),
        );
        await new Promise<void>((resolve) => {
          window.setTimeout(resolve, remaining);
        });

        if (unmountedRef.current || liveHotSwapSeqRef.current !== seq) return;

        setLiveHotSwapResultKey(`pip-hotswap-${seq}-${Date.now()}`);
        setLiveHotSwapping(false);
        setLiveHotSwapProgress(null);
      } catch (err) {
        if (unmountedRef.current || liveHotSwapSeqRef.current !== seq) return;
        setLiveHotSwapping(false);
        setLiveHotSwapProgress(null);
        showAtelierToast(
          err instanceof Error ? err.message : 'Không thể Hot-Swap sản phẩm này.',
          'warning',
        );
      }
    },
    [],
  );

  // Trigger Cloud WebRTC Hot-Swap whenever activeGarment changes
  useEffect(() => {
    if (
      !visible ||
      !useLivePiPMode ||
      livePhase !== 'live' ||
      !snap.activeGarment
    ) {
      return;
    }
    const garment = snap.activeGarment;
    const sig = buildGarmentSig(garment);
    if (!sig || !garment.imageUrl) return;
    if (sig === lastLiveGarmentSigRef.current && snap.swapNonce === 0) return;
    lastLiveGarmentSigRef.current = sig;

    void executePipHotSwap({
      productId: garment.productId,
      name: garment.name,
      colorName: garment.colorName,
      slot: inferSlotFromPayload(garment),
      imageSource: garment.garmentStudioDataUrl ?? garment.imageUrl,
    });
  }, [
    executePipHotSwap,
    livePhase,
    snap.activeGarment,
    snap.swapNonce,
    useLivePiPMode,
    visible,
  ]);

  // Keep session TTL pill live while Offline HD PiP is visible
  useEffect(() => {
    if (!visible || useLivePiPMode) return undefined;
    const syncTtl = () => {
      const live = sessionPersonStore.getFrame();
      if (live) {
        setRemainingSeconds(sessionPersonStore.getRemainingSeconds());
      } else {
        setRemainingSeconds(0);
        const current = pipMirrorStore.getSnapshot();
        if (current.personFrame !== null || current.resultDataUrl !== null) {
          abortRef.current?.abort();
          pipMirrorStore.patch({
            personFrame: null,
            resultDataUrl: null,
            providerBadge: null,
            synthesizing: false,
          });
        }
      }
    };
    syncTtl();
    const timer = window.setInterval(syncTtl, 1000);
    return () => window.clearInterval(timer);
  }, [useLivePiPMode, visible]);

  // Run Offline CatVTON synthesis ONLY when in Offline HD mode
  useEffect(() => {
    if (
      !visible ||
      useLivePiPMode ||
      !snap.activeGarment ||
      !snap.personFrame ||
      !snap.privacyConsent
    ) {
      return undefined;
    }

    const garment = snap.activeGarment;
    const personFrame = snap.personFrame;
    const slot = inferSlotFromPayload(garment);
    const garmentCategory =
      garment.garmentCategory ??
      (slot === 'onePiece'
        ? TryOnGarmentCategory.OVERALL
        : slot === 'lower'
          ? TryOnGarmentCategory.LOWER
          : TryOnGarmentCategory.UPPER);

    const reqId = reqIdRef.current + 1;
    reqIdRef.current = reqId;
    const controller = new AbortController();
    abortRef.current = controller;

    pipMirrorStore.patch({
      synthesizing: true,
      progressPct: 12,
      stageLabel: 'Đang chuẩn bị ảnh thử đồ AI chuẩn HD...',
      errorMessage: null,
    });

    void synthesizeTryOn({
      personFrame,
      garments: [
        {
          productId: garment.productId,
          variantId: garment.variantId ?? `${garment.productId}-default`,
          slot,
          garmentCategory,
          name: garment.name,
          garmentImageUrl: garment.imageUrl,
          garmentRgbaDataUrl: garment.garmentRgbaDataUrl,
          garmentStudioDataUrl: garment.garmentStudioDataUrl,
          sleeveStyle: garment.sleeveStyle,
          garmentBounds: garment.garmentBounds,
          colorHex: garment.colorHex ?? '#D4D4D8',
          colorName: garment.colorName ?? 'Nguyên bản',
        },
      ],
      lightingPreset: snap.lightingPreset,
      privacyConsent: true,
      garmentCategory,
      requiresFullBodyFraming: requiresFullBodyFraming(garmentCategory),
      mode: 'SINGLE',
      qualityMode: 'fast',
      signal: controller.signal,
      onProgress: (update) => {
        if (reqIdRef.current === reqId) {
          pipMirrorStore.patch({
            progressPct: update.progressPct,
            stageLabel: update.stageLabel,
          });
        }
      },
    })
      .then((res) => {
        if (reqIdRef.current !== reqId) return;
        if (abortRef.current === controller) abortRef.current = null;
        pipMirrorStore.patch({
          resultDataUrl: res.resultDataUrl,
          providerBadge: res.providerBadge,
          synthesizing: false,
          progressPct: 100,
          stageLabel: '',
          errorMessage: null,
        });
      })
      .catch((err) => {
        if (reqIdRef.current !== reqId) return;
        if (abortRef.current === controller) abortRef.current = null;
        if (isAbortError(err)) {
          pipMirrorStore.patch({ synthesizing: false });
          return;
        }
        const msg =
          err instanceof Error && err.message.trim().length > 0
            ? err.message
            : 'Không thể hoàn tất ướm thử AI lúc này (0 lượt bị trừ).';
        pipMirrorStore.patch({
          resultDataUrl: null,
          synthesizing: false,
          errorMessage: msg,
        });
      });

    return () => {
      controller.abort();
      if (abortRef.current === controller) abortRef.current = null;
    };
  }, [
    retryCount,
    snap.activeGarment,
    snap.lightingPreset,
    snap.personFrame,
    snap.privacyConsent,
    snap.swapNonce,
    useLivePiPMode,
    visible,
  ]);

  const handleExpand = useCallback(() => {
    const wasLive = useLivePiPMode;
    stopPipLiveStream({ keepLocalPreview: false, nextPhase: 'idle' });
    const opts = buildOpenOptsFromGarment(snap.activeGarment);
    pipMirrorStore.patch({
      isMinimized: false,
      mode: wasLive ? 'live_webrtc' : snap.mode,
    });
    if (onExpandToModal) {
      onExpandToModal(opts);
    } else {
      openVirtualTryOnModal(opts);
    }
  }, [
    onExpandToModal,
    snap.activeGarment,
    snap.mode,
    stopPipLiveStream,
    useLivePiPMode,
  ]);

  const applyPipCustomGarmentInput = useCallback(
    async (input: {
      file?: File;
      imageUrl?: string;
      suggestedName?: string;
    }) => {
      try {
        const preferredSlot = snap.activeGarment
          ? inferSlotFromPayload(snap.activeGarment)
          : 'upper';
        const customPayload = await cleanAndNormalizeCustomGarmentImage({
          file: input.file,
          imageUrl: input.imageUrl,
          suggestedName: input.suggestedName,
          preferredSlot,
        });
        pipMirrorStore.openOrSwapInPip(customPayload);
        showAtelierToast(
          useLivePiPMode && livePhaseRef.current === 'live'
            ? `Đã tách nền sạch & mặc "${customPayload.name}" trên Gương PiP!`
            : `Đã nạp "${customPayload.name}" vào Gương PiP!`,
          'gold',
        );
      } catch (err) {
        showAtelierToast(
          err instanceof Error
            ? err.message
            : 'Không thể nạp ảnh trang phục tùy chọn vào Gương PiP.',
          'warning',
        );
      }
    },
    [snap.activeGarment, useLivePiPMode],
  );

  // Global Ctrl+V clipboard paste while PiP is visible
  useEffect(() => {
    if (!visible || scannerOpen || typeof window === 'undefined') return undefined;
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
      void applyPipCustomGarmentInput(extracted);
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [applyPipCustomGarmentInput, scannerOpen, visible]);

  if (!visible) {
    return null;
  }

  const hasValidPipResult = Boolean(
    snap.resultDataUrl &&
      snap.personFrame?.dataUrl &&
      snap.resultDataUrl !== snap.personFrame.dataUrl &&
      !snap.errorMessage,
  );

  const ttlMin = String(Math.floor(remainingSeconds / 60)).padStart(2, '0');
  const ttlSec = String(remainingSeconds % 60).padStart(2, '0');

  const liveTimerToneClass =
    liveRemainingSec <= 2
      ? 'border-[#C81E1E] bg-[#C81E1E]/90 text-[#FFFFFF] animate-pulse'
      : liveRemainingSec <= 5
        ? 'border-[#E5E5E3]/70 bg-[#27272A]/95 text-[#FFFFFF]'
        : 'border-[#E5E5E3]/35 bg-[#111214]/85 text-[#FFFFFF]';

  const liveTimerToneData =
    liveRemainingSec <= 2 ? 'crimson' : liveRemainingSec <= 5 ? 'amber' : 'white';
  const normalizedPipCode = (pipSetupErrorCode ?? '').toUpperCase();
  const pipSetupMode: 'fal_lucy' | 'remote_gpu' | 'decart_lucy' =
    normalizedPipCode.startsWith('FAL_') || liveProvider === 'fal_lucy'
      ? 'fal_lucy'
      : normalizedPipCode === 'REMOTE_STREAM_GPU_REQUIRED' ||
          liveProvider === 'remote_gpu'
        ? 'remote_gpu'
        : 'decart_lucy';

  return (
    <aside
      data-testid="floating-tryon-pip"
      data-pip-mode={useLivePiPMode ? 'live_webrtc' : 'offline_hd'}
      aria-label="Gương Thử Đồ Nổi TryVibe PiP"
      onDragEnter={(event) => {
        event.preventDefault();
        setDragOver(true);
      }}
      onDragOver={(event) => {
        event.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setDragOver(false);
        }
      }}
      onDrop={(event) => {
        event.preventDefault();
        setDragOver(false);
        const payload = parseTryVibeGarmentDragData(event.dataTransfer);
        if (payload) {
          pipMirrorStore.openOrSwapInPip(payload);
          showAtelierToast(
            useLivePiPMode && livePhase === 'live'
              ? `Đang mặc "${payload.name}" trực tiếp trên Gương PiP!`
              : `Đã kéo "${payload.name}" vào Gương PiP!`,
            'gold',
          );
          return;
        }
        const extracted = extractDroppedOrPastedImageSource(event.dataTransfer);
        if (extracted) {
          void applyPipCustomGarmentInput(extracted);
        }
      }}
      className={`fixed right-5 bottom-5 z-[1100] flex w-[272px] flex-col overflow-hidden rounded-2xl border bg-[#18181B]/96 text-[#FFFFFF] shadow-[0_28px_72px_-16px_rgba(0,0,0,0.85)] backdrop-blur-xl transition-all sm:w-[296px] ${
        dragOver
          ? 'scale-[1.02] border-[#FFFFFF] ring-2 ring-[#FFFFFF]/60'
          : 'border-[#27272A]'
      }`}
    >
      <input
        ref={pipCustomGarmentInputRef}
        type="file"
        data-testid="pip-custom-garment-input"
        accept="image/jpeg,image/png,image/webp"
        className="sr-only"
        onChange={(event) => {
          const picked = event.target.files?.[0];
          event.target.value = '';
          if (picked) {
            void applyPipCustomGarmentInput({ file: picked });
          }
        }}
      />

      <CameraGarmentScannerOverlay
        open={scannerOpen}
        onClose={() => setScannerOpen(false)}
        sharedStream={localStreamRef.current}
        hintSlot={
          snap.activeGarment ? inferSlotFromPayload(snap.activeGarment) : 'upper'
        }
        onGarmentScanned={(payload) => {
          pipMirrorStore.openOrSwapInPip(payload);
          showAtelierToast(
            `Đã quét sạch "${payload.name}" & mặc lên Gương PiP!`,
            'gold',
          );
        }}
      />

      {/* Compact Studio Header with Live / Offline Mode Pill + Fullscreen Expand */}
      <div className="flex items-center justify-between gap-1.5 border-b border-[#27272A] px-3 py-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            aria-hidden="true"
            className={`h-1.5 w-1.5 shrink-0 rounded-full ${
              useLivePiPMode && livePhase === 'live'
                ? 'bg-[#15803D] animate-pulse'
                : 'bg-[#FFFFFF]'
            }`}
          />
          <span className="truncate text-[10px] font-semibold tracking-[0.1em] uppercase text-[#FFFFFF]">
            {useLivePiPMode ? 'Gương Video PiP' : 'TryVibe ✦ PiP'}
          </span>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            data-testid="pip-mode-toggle-btn"
            onClick={() => {
              if (useLivePiPMode) {
                stopPipLiveStream({ keepLocalPreview: false, nextPhase: 'idle' });
                pipMirrorStore.patch({ mode: 'offline_hd' });
              } else {
                abortRef.current?.abort();
                pipMirrorStore.patch({
                  mode: 'live_webrtc',
                  synthesizing: false,
                });
                setLivePhase(streamAvailable ? 'idle' : 'setup_guide');
              }
            }}
            title={
              useLivePiPMode
                ? 'Chuyển sang Thử Ảnh Chuẩn HD'
                : 'Chuyển sang Gương Video Trực Tiếp'
            }
            className="cursor-pointer rounded-full border border-[#27272A] bg-[#111214] px-2 py-0.5 text-[9.5px] font-medium text-[#E5E5E3] transition-colors hover:border-[#FFFFFF] hover:text-[#FFFFFF]"
          >
            {useLivePiPMode ? 'Ảnh HD' : 'Gương Video'}
          </button>

          <button
            type="button"
            data-testid="pip-expand-btn"
            onClick={handleExpand}
            title="Phóng toàn màn hình Phòng Thử Đồ AI"
            className="cursor-pointer rounded-full border border-[#E5E5E3]/35 bg-[#27272A] px-2 py-0.5 text-[9.5px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#FFFFFF] hover:text-[#111111]"
          >
            ↗ Mở rộng
          </button>

          <button
            type="button"
            data-testid="pip-close-btn"
            onClick={() => {
              abortRef.current?.abort();
              stopPipLiveStream({ keepLocalPreview: false, nextPhase: 'idle' });
              sessionPersonStore.clearFrame(true);
              pipMirrorStore.closePip();
            }}
            aria-label="Đóng gương nổi PiP"
            className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-full border border-[#27272A] text-xs text-[#E5E5E3]/80 hover:border-[#FFFFFF] hover:text-[#FFFFFF]"
          >
            ✕
          </button>
        </div>
      </div>

      {/* 3:4 Portrait Mirror Viewport */}
      <div className="relative aspect-[3/4] w-full overflow-hidden bg-[#111214]">
        {useLivePiPMode ? (
          <>
            {/* Persistent Cloud Live Video Layers */}
            <video
              ref={remoteVideoRef}
              data-testid="pip-live-remote-video"
              autoPlay
              playsInline
              muted
              className={`absolute inset-0 h-full w-full object-cover transition-opacity duration-300 ${
                livePhase === 'live' && liveRemoteReady
                  ? 'opacity-100'
                  : 'opacity-0'
              }`}
            />
            <video
              ref={localVideoRef}
              data-testid="pip-live-local-video"
              autoPlay
              playsInline
              muted
              style={{ transform: 'scaleX(-1)' }}
              className={`absolute inset-0 h-full w-full object-cover transition-opacity duration-300 ${
                !liveLocalReady
                  ? 'opacity-0'
                  : livePhase === 'live' && liveRemoteReady
                    ? 'opacity-0'
                    : livePhase === 'setup_guide'
                      ? 'opacity-80'
                      : 'opacity-100'
              }`}
            />

            {livePhase === 'live' || livePhase === 'connecting' ? (
              <>
                {/* Top HUD */}
                <div className="relative z-20 flex items-center justify-between gap-1 p-2">
                  <span
                    data-testid="pip-live-countdown-timer"
                    data-timer-tone={liveTimerToneData}
                    className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold backdrop-blur-md transition-colors ${liveTimerToneClass}`}
                  >
                    <span
                      aria-hidden="true"
                      className={`h-1.5 w-1.5 rounded-full ${
                        liveRemainingSec <= 2
                          ? 'bg-rose-400'
                          : liveRemainingSec <= 5
                            ? 'bg-amber-400'
                            : 'bg-emerald-400'
                      }`}
                    />
                    <span>{formatTimerSec(liveRemainingSec)}</span>
                  </span>

                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      data-testid="pip-live-capture-look-btn"
                      onClick={() => {
                        capturePipLiveMoment({ preferSharpest: true });
                      }}
                      title="Chụp lưu khung hình sắc nét vào khay đối chiếu 0/3"
                      className="cursor-pointer rounded-full border border-[#E5E5E3]/45 bg-[#18181B]/90 px-2 py-0.5 text-[9.5px] font-medium text-[#FFFFFF] backdrop-blur-md transition-colors hover:border-[#FFFFFF] hover:bg-[#FFFFFF] hover:text-[#111111]"
                    >
                      ♡ Lưu Look
                    </button>

                    <button
                      type="button"
                      data-testid="pip-live-stop-btn"
                      onClick={() =>
                        stopPipLiveStream({
                          captureSnap: autoCaptureOnFinish,
                          keepLocalPreview: false,
                          nextPhase: 'idle',
                          notice: autoCaptureOnFinish
                            ? 'Đã dừng Gương Video & lưu khung hình nét nhất vào khay đối chiếu.'
                            : 'Đã dừng Gương Video Trực Tiếp.',
                        })
                      }
                      className="cursor-pointer rounded-full border border-[#E5E5E3]/40 bg-[#111214]/88 px-2 py-0.5 text-[9.5px] font-medium text-[#FFFFFF] backdrop-blur-md hover:bg-[#FFFFFF] hover:text-[#111111]"
                    >
                      Dừng
                    </button>
                  </div>
                </div>

                <button
                  type="button"
                  data-testid="pip-live-auto-capture-toggle"
                  aria-pressed={autoCaptureOnFinish}
                  onClick={() => setAutoCaptureOnFinish((prev) => !prev)}
                  title="Tự động lưu khung hình sắc nét nhất khi hết 0:40"
                  className={`absolute bottom-2.5 left-2.5 z-20 cursor-pointer rounded-full border px-2 py-0.5 font-mono text-[8.5px] backdrop-blur-md transition-colors ${
                    autoCaptureOnFinish
                      ? 'border-[#FFFFFF]/55 bg-[#111214]/85 text-[#FFFFFF]'
                      : 'border-[#27272A] bg-[#111214]/75 text-[#A1A1AA]'
                  }`}
                >
                  {autoCaptureOnFinish ? '✓ Tự chụp 0:00' : 'Tự chụp 0:00: Tắt'}
                </button>

                {/* OpticalBlurVeil during Cloud Live PiP Hot-Swap */}
                <OpticalBlurVeil
                  visible={liveHotSwapping}
                  resultKey={liveHotSwapResultKey}
                  compact
                  badgeLabel="Gương Video Trực Tiếp"
                  progress={liveHotSwapProgress}
                />
              </>
            ) : livePhase === 'setup_guide' ? (
              <div
                data-testid="pip-live-setup-guide"
                data-setup-provider={pipSetupMode}
                className="relative z-20 flex h-full w-full flex-col items-center justify-between bg-gradient-to-b from-[#111214]/75 via-[#111214]/55 to-[#111214]/95 p-3 text-center"
              >
                <span className="rounded-full border border-[#E5E5E3]/30 bg-[#18181B]/90 px-2.5 py-0.5 text-[9px] font-medium text-[#FFFFFF]">
                  Gương Video Trực Tiếp
                </span>
                <div className="my-auto w-full space-y-2 rounded-xl border border-[#27272A] bg-[#18181B]/95 p-3 text-left backdrop-blur-md">
                  <p className="font-editorial text-sm leading-snug text-[#FFFFFF]">
                    Gương Video Trực Tiếp đang bận
                  </p>
                  <p className="text-[9.5px] leading-snug text-[#E5E5E3]/85">
                    {liveNotice ||
                      'Hệ thống thử đồ video đang bận, bạn có thể chuyển sang Thử Ảnh Chuẩn HD hoặc thử lại sau giây lát.'}
                  </p>

                  <button
                    type="button"
                    data-testid="pip-switch-offline-btn"
                    onClick={() => {
                      stopPipLiveStream({ keepLocalPreview: false, nextPhase: 'idle' });
                      pipMirrorStore.patch({ mode: 'offline_hd' });
                    }}
                    className="w-full cursor-pointer rounded-full bg-[#FFFFFF] px-3 py-1.5 text-[9.5px] font-semibold text-[#111111] transition-colors hover:bg-[#E5E5E3]"
                  >
                    ✦ Chuyển sang Thử Ảnh Chuẩn HD
                  </button>
                </div>
                <span className="font-mono text-[8.5px] text-[#A1A1AA]">
                  Bảo mật riêng tư · Tự xóa ảnh sau 15 phút
                </span>
              </div>
            ) : (
              /* Ready / Expired Live Video PiP Start Card */
              <div className="relative z-20 flex h-full w-full flex-col items-center justify-center gap-2 bg-[#111214] p-3.5 text-center">
                <span className="flex h-10 w-10 items-center justify-center rounded-full border border-[#27272A] bg-[#18181B] font-editorial text-base text-[#FFFFFF]">
                  ✦
                </span>
                <p className="font-editorial text-base leading-tight text-[#FFFFFF]">
                  {livePhase === 'expired'
                    ? 'Phiên Gương Video Đã Kết Thúc'
                    : 'Gương Video Trực Tiếp'}
                </p>
                <p className="text-[9.5px] leading-snug text-[#A1A1AA]">
                  {liveNotice ||
                    'Bật Gương Video Trực Tiếp, rồi kéo thả bất kỳ thiết kế nào vào gương để ướm thử ngay.'}
                </p>

                <button
                  type="button"
                  data-testid="pip-live-start-btn"
                  onClick={() => void handleStartPipCloudStream()}
                  className="mt-1 w-full cursor-pointer rounded-full bg-[#FFFFFF] px-3.5 py-2 text-[9.5px] font-semibold tracking-[0.06em] uppercase text-[#111111] transition-colors hover:bg-[#E5E5E3]"
                >
                  ▶ Bật Gương Video (0:{streamMaxSeconds})
                </button>

                <button
                  type="button"
                  onClick={() => pipMirrorStore.patch({ mode: 'offline_hd' })}
                  className="cursor-pointer text-[9.5px] text-[#E5E5E3]/85 underline underline-offset-2 hover:text-[#FFFFFF]"
                >
                  Hoặc dùng Thử Ảnh Chuẩn HD
                </button>
              </div>
            )}
          </>
        ) : (
          /* OFFLINE HD CATVTON FALLBACK MODE */
          <>
            {hasValidPipResult && snap.resultDataUrl ? (
              <img
                src={snap.resultDataUrl}
                alt={snap.activeGarment?.name ?? 'Kết quả thử đồ PiP'}
                data-testid="pip-ai-result-img"
                style={{ filter: LIGHTING_PRESET_CSS_FILTER[snap.lightingPreset] }}
                className="h-full w-full object-cover"
              />
            ) : snap.personFrame?.dataUrl ? (
              <img
                src={snap.personFrame.dataUrl}
                alt={snap.personFrame.label}
                className={`h-full w-full object-cover ${
                  snap.errorMessage ? 'opacity-45 brightness-75' : 'opacity-75'
                }`}
              />
            ) : (
              <div className="flex h-full w-full flex-col items-center justify-center gap-2.5 p-4 text-center">
                <span className="flex h-11 w-11 items-center justify-center rounded-full border border-[#27272A] bg-[#18181B] font-editorial text-lg text-[#FFFFFF]">
                  ✦
                </span>
                <p className="font-editorial text-lg leading-tight text-[#FFFFFF]">
                  Kéo thả sản phẩm vào đây
                </p>
                <p className="text-[10.5px] leading-snug text-[#A1A1AA]">
                  Tải ảnh chân dung của bạn hoặc bật Gương Camera để ướm thử AI HD trực tiếp.
                </p>
                <div className="mt-1 flex flex-col gap-1.5">
                  <button
                    type="button"
                    data-testid="pip-open-tryon-capture-btn"
                    onClick={handleExpand}
                    className="cursor-pointer rounded-full bg-[#FFFFFF] px-3.5 py-1.5 text-[9.5px] font-semibold tracking-[0.05em] uppercase text-[#111111] transition-colors hover:bg-[#E5E5E3]"
                  >
                    ✦ Tải ảnh / Bật Camera
                  </button>
                </div>
              </div>
            )}

            {snap.personFrame ? (
              <span className="pointer-events-none absolute top-2.5 left-2.5 z-10 rounded-full border border-[#E5E5E3]/30 bg-[#111214]/80 px-2 py-0.5 font-mono text-[9px] text-[#FFFFFF] backdrop-blur-sm">
                🔒 {ttlMin}:{ttlSec}
              </span>
            ) : null}

            {snap.errorMessage && !snap.synthesizing ? (
              <div
                data-testid="pip-error-recovery"
                role="alert"
                className="absolute inset-x-2.5 bottom-2.5 z-20 rounded-xl border border-[#C81E1E]/60 bg-[#18181B]/95 p-2.5 text-left text-[10px] text-[#FFFFFF] shadow-xl backdrop-blur-md"
              >
                <p className="font-semibold text-[#FCA5A5]">
                  Không thể tạo sinh · +1 lượt đã hoàn
                </p>
                <p className="mt-0.5 line-clamp-3 leading-snug text-[#E5E5E3]/85">
                  {snap.errorMessage}
                </p>
                <div className="mt-2 flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setRetryCount((c) => c + 1)}
                    className="cursor-pointer rounded-full bg-[#FFFFFF] px-2.5 py-0.5 text-[9.5px] font-semibold text-[#111111] hover:bg-[#E5E5E3]"
                  >
                    Thử lại
                  </button>
                  <button
                    type="button"
                    onClick={handleExpand}
                    className="cursor-pointer rounded-full border border-[#27272A] px-2.5 py-0.5 text-[9.5px] text-[#FFFFFF] hover:border-[#FFFFFF]"
                  >
                    Mở gương
                  </button>
                </div>
              </div>
            ) : null}

            <OpticalBlurVeil
              visible={snap.synthesizing}
              resultKey={snap.resultDataUrl}
              compact
              progress={
                snap.synthesizing
                  ? {
                      status: 'PROCESSING',
                      progressPct: snap.progressPct,
                      stageLabel: snap.stageLabel,
                      stepCurrent: 1,
                      stepTotal: 1,
                    }
                  : null
              }
              onCancel={() => {
                abortRef.current?.abort();
                pipMirrorStore.patch({ synthesizing: false });
              }}
            />
          </>
        )}

        {dragOver ? (
          <div className="pointer-events-none absolute inset-0 z-30 flex flex-col items-center justify-center bg-[#111214]/75 p-4 text-center backdrop-blur-xs">
            <p className="rounded-full border border-[#FFFFFF] bg-[#18181B]/95 px-3.5 py-1.5 text-[11px] font-semibold text-[#FFFFFF]">
              {useLivePiPMode && livePhase === 'live'
                ? '✦ Thả để mặc Live 30 FPS ngay'
                : '✦ Thả để mặc thử ngay'}
            </p>
          </div>
        ) : null}
      </div>

      {/* Bottom Active Garment Strip + Camera Scan + Custom Garment Upload Pill */}
      <div className="flex flex-col gap-1.5 border-t border-[#27272A] bg-[#18181B] px-3 py-2">
        <div className="flex items-center justify-between gap-2">
          {snap.activeGarment ? (
            <div className="flex min-w-0 flex-1 items-center gap-2">
              {snap.activeGarment.garmentRgbaDataUrl ||
              snap.activeGarment.imageUrl ? (
                <img
                  src={
                    snap.activeGarment.garmentRgbaDataUrl ||
                    snap.activeGarment.imageUrl
                  }
                  alt={snap.activeGarment.name}
                  className="h-9 w-7 shrink-0 rounded border border-[#27272A] bg-[#F6F6F5] object-cover"
                />
              ) : null}
              <div className="min-w-0 flex-1">
                <p className="truncate text-[10.5px] font-medium text-[#FFFFFF]">
                  {snap.activeGarment.name}
                </p>
                <p className="truncate font-mono text-[9.5px] text-[#E5E5E3]">
                  {snap.activeGarment.priceVnd
                    ? FORMAT_VND(snap.activeGarment.priceVnd)
                    : 'Kéo thả / Ctrl+V / Quét Cam'}
                </p>
              </div>
            </div>
          ) : (
            <p className="truncate text-[10px] text-[#A1A1AA]">
              Kéo thả ảnh hoặc quét áo thật qua Cam
            </p>
          )}

          {snap.savedLooks.length > 0 ? (
            <button
              type="button"
              data-testid="pip-open-compare-tray-btn"
              onClick={handleExpand}
              title="Mở Phòng Thử Đồ AI để đối chiếu các Look đã lưu, xem Size 4 vùng & thêm vào giỏ hàng"
              className="shrink-0 cursor-pointer rounded-full bg-[#FFFFFF] px-2.5 py-1 text-[9.5px] font-semibold text-[#111111] shadow-xs transition-all hover:bg-[#E5E5E3]"
            >
              Khay {snap.savedLooks.length}/{MAX_COMPARE_SAVED_LOOKS} · Giỏ ↗
            </button>
          ) : null}
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            data-testid="pip-scan-garment-cam-btn"
            onClick={() => setScannerOpen(true)}
            title="Giơ phẳng chiếc áo / quần thật trước Camera để tách nền sạch & mặc thử"
            className="flex-1 cursor-pointer truncate rounded-full border border-[#E5E5E3]/45 bg-[#27272A] px-2 py-1 text-[9.5px] font-semibold text-[#FFFFFF] transition-colors hover:bg-[#FFFFFF] hover:text-[#111111]"
          >
            📷 Quét áo thật qua Cam
          </button>

          <button
            type="button"
            data-testid="pip-custom-garment-btn"
            onClick={() => pipCustomGarmentInputRef.current?.click()}
            title="Tải lên, kéo thả ảnh sản phẩm bất kỳ hoặc dán Ctrl+V"
            className="cursor-pointer rounded-full border border-dashed border-[#E5E5E3]/40 bg-[#111214] px-2.5 py-1 text-[9.5px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#FFFFFF] hover:text-[#111111]"
          >
            + Ảnh bất kỳ
          </button>
        </div>
      </div>
    </aside>
  );
}
