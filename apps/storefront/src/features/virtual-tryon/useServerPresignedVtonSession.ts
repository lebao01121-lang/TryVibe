'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import type { Socket } from 'socket.io-client';
import {
  TryOnMode,
  TryOnSource,
  type TryOnGarmentCategory,
  type TryOnVisionInspectResponse,
} from '@atelier/contracts';
import { showAtelierToast } from '@/components/AtelierToastProvider';
import { apiFetch } from '@/lib/api-client';
import { detectImageMimeFromBytes } from '@/lib/image-binary-guard';
import { rewriteLocalMinioUrl } from '@/lib/media-url';
import type { SavedTryOnLook } from './CompactCompareBar';
import type { SequentialP1TryOnStep } from './outfit-tryon-bridge';
import {
  computeSha256Hex,
  type LightingPresetId,
  type SessionPersonFrame,
  type TryOnSynthesisGarmentInput,
} from './vton';
import {
  BFF_OFFLINE_GUIDANCE,
  getTryOnBffReachability,
  isAbortError,
  isNetworkUnreachableError,
  loadTryOnResultImage,
  markTryOnBffReachability,
  resolveTryOnJobMaxWaitMs,
  shouldSkipAuthRefreshForTryOn,
  type TryOnBffReachability,
} from './vton/tryOnSynthesisClient';
import type { TryOnSynthesisProgress } from './vton/types';
import {
  MAX_SERVER_VTON_BYTES,
  SERVER_VTON_DEFAULT_TTL_SEC,
  SERVER_VTON_POLL_INTERVAL_MS,
  buildSynthesisVisionHints,
  bytesToBase64,
  dataUrlToUint8Array,
  parseExpiryToMs,
  readNumberField,
  readStringField,
  serializeFullPoseLandmarks,
  toServerPoseLandmarks,
  waitWithSignalTimeout,
  type ActiveGarmentSpec,
  type ServerVtonErrorBanner,
  type ServerVtonPortraitDraft,
  type ServerVtonSessionResult,
  type TryOnQuotaSnapshot,
} from './vton/virtual-tryon-modal-helpers';

export interface UseServerPresignedVtonSessionParams {
  isActive: boolean;
  serverPrivacyConsent: boolean;
  personFrame: SessionPersonFrame | null;
  activeGarmentSpecs: readonly ActiveGarmentSpec[];
  synthesisGarments: readonly TryOnSynthesisGarmentInput[];
  tryOnMode: TryOnMode;
  lightingPreset: LightingPresetId;
  activeGarmentCategory: TryOnGarmentCategory;
  needsFullBodyFraming: boolean;
  outfitTryOnRunMode: 'full_outfit' | 'single_item';
  outfitTryOnSteps: readonly SequentialP1TryOnStep[];
  priorityClass: 'P1_PRIVATE_USER_TRYON';
  getGuestHeader: () => Record<string, string>;
  createTryOnSocket: () => Socket;
  setBffReachability: Dispatch<SetStateAction<TryOnBffReachability>>;
  setViewingSavedLook: Dispatch<SetStateAction<SavedTryOnLook | null>>;
  portraitVisionPromiseRef: MutableRefObject<{
    key: string;
    promise: Promise<TryOnVisionInspectResponse | null>;
    settled: boolean;
  } | null>;
  portraitVisionAbortRef: MutableRefObject<AbortController | null>;
  portraitVisionResultRef: MutableRefObject<TryOnVisionInspectResponse | null>;
  setPortraitVisionLoading: Dispatch<SetStateAction<boolean>>;
  garmentVisionAbortRef: MutableRefObject<AbortController | null>;
  garmentVisionPromiseRef: MutableRefObject<Promise<TryOnVisionInspectResponse | null> | null>;
  garmentVisionResultRef: MutableRefObject<TryOnVisionInspectResponse | null>;
  setGarmentVisionLoading: Dispatch<SetStateAction<boolean>>;
}

export function useServerPresignedVtonSession(
  params: UseServerPresignedVtonSessionParams,
) {
  const {
    isActive,
    serverPrivacyConsent,
    personFrame,
    activeGarmentSpecs,
    synthesisGarments,
    tryOnMode,
    lightingPreset,
    activeGarmentCategory,
    needsFullBodyFraming,
    outfitTryOnRunMode,
    outfitTryOnSteps,
    priorityClass,
    getGuestHeader,
    createTryOnSocket,
    setBffReachability,
    setViewingSavedLook,
    portraitVisionPromiseRef,
    portraitVisionAbortRef,
    portraitVisionResultRef,
    setPortraitVisionLoading,
    garmentVisionAbortRef,
    garmentVisionPromiseRef,
    garmentVisionResultRef,
    setGarmentVisionLoading,
  } = params;

  const [serverQuota, setServerQuota] = useState<TryOnQuotaSnapshot | null>(
    null,
  );
  const [serverQuotaLoading, setServerQuotaLoading] = useState(false);
  const [serverPortrait, setServerPortrait] =
    useState<ServerVtonPortraitDraft | null>(null);
  const [serverFileError, setServerFileError] = useState<string | null>(null);
  const [serverRunning, setServerRunning] = useState(false);
  const [serverProgress, setServerProgress] =
    useState<TryOnSynthesisProgress | null>(null);
  const [serverResult, setServerResult] =
    useState<ServerVtonSessionResult | null>(null);
  const [serverErrorBanner, setServerErrorBanner] =
    useState<ServerVtonErrorBanner | null>(null);
  const [serverPurgeSeconds, setServerPurgeSeconds] = useState<number>(
    SERVER_VTON_DEFAULT_TTL_SEC,
  );
  const [serverPurgedNotice, setServerPurgedNotice] = useState(false);
  const serverFileInputRef = useRef<HTMLInputElement | null>(null);
  const serverAbortRef = useRef<AbortController | null>(null);
  const serverSocketRef = useRef<Socket | null>(null);
  const serverPollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cleanupServerVtonTransport = useCallback(() => {
    if (serverPollTimerRef.current !== null) {
      clearTimeout(serverPollTimerRef.current);
      serverPollTimerRef.current = null;
    }
    if (serverSocketRef.current) {
      try {
        serverSocketRef.current.removeAllListeners();
        serverSocketRef.current.disconnect();
      } catch {
        // Ignore disconnect errors
      }
      serverSocketRef.current = null;
    }
    if (serverAbortRef.current) {
      serverAbortRef.current.abort();
      serverAbortRef.current = null;
    }
  }, []);

  const resetServerVtonSession = useCallback(() => {
    cleanupServerVtonTransport();
    setServerRunning(false);
    setServerProgress(null);
    setServerResult(null);
    setServerErrorBanner(null);
    setServerPortrait(null);
    setServerFileError(null);
    setServerPurgedNotice(false);
  }, [cleanupServerVtonTransport]);

  const fetchServerVtonQuota = useCallback(
    async (force = false) => {
      if (!force && getTryOnBffReachability() === 'offline') {
        setBffReachability('offline');
        setServerQuotaLoading(false);
        return;
      }
      setServerQuotaLoading(true);
      const res = await apiFetch<TryOnQuotaSnapshot>(
        '/bff/v1/storefront/tryon/quota',
        {
          headers: getGuestHeader(),
          skipAuthRefresh: shouldSkipAuthRefreshForTryOn(),
          timeoutMs: 7000,
        },
      );
      if (res.ok && res.data && typeof res.data.remainingQuota === 'number') {
        markTryOnBffReachability('online');
        setBffReachability('online');
        setServerQuota(res.data);
      } else if (
        isNetworkUnreachableError(
          res.status,
          res.error?.code,
          res.error?.message,
        )
      ) {
        markTryOnBffReachability('offline');
        setBffReachability('offline');
      }
      setServerQuotaLoading(false);
    },
    [getGuestHeader, setBffReachability],
  );

  // Live 15:00 -> 00:00 hard-purge countdown for Server VTON result (recursive setTimeout, 0 setInterval)
  useEffect(() => {
    if (!isActive || !serverResult) return undefined;
    let cancelled = false;
    let timerId: number | null = null;
    const syncRemaining = () => {
      if (cancelled) return;
      const secs = Math.max(
        0,
        Math.floor((serverResult.purgeAtMs - Date.now()) / 1000),
      );
      setServerPurgeSeconds(secs);
      if (secs <= 0) {
        setServerResult(null);
        setServerPortrait((prev) =>
          prev
            ? {
                ...prev,
                uploadedTempImageId: undefined,
                uploadedObjectKey: undefined,
                uploadedPurgeAtMs: undefined,
              }
            : null,
        );
        setServerPurgedNotice(true);
        showAtelierToast(
          'Ảnh thử đồ AI đã được tự động xóa hoàn toàn sau 15 phút bảo mật.',
          'gold',
        );
        return;
      }
      timerId = window.setTimeout(syncRemaining, 1000);
    };
    syncRemaining();
    return () => {
      cancelled = true;
      if (timerId !== null) {
        window.clearTimeout(timerId);
      }
    };
  }, [isActive, serverResult]);

  const handleServerVtonSelectFile = useCallback(async (file: File) => {
    setServerFileError(null);
    setServerErrorBanner(null);
    setServerPurgedNotice(false);

    if (file.size <= 0) {
      setServerFileError('Tệp ảnh rỗng — vui lòng chọn ảnh chân dung hợp lệ.');
      return;
    }
    if (file.size > MAX_SERVER_VTON_BYTES) {
      setServerFileError(
        'Ảnh vượt quá giới hạn 10MB — vui lòng chọn ảnh dung lượng nhẹ hơn.',
      );
      return;
    }

    try {
      const arrayBuf = await file.arrayBuffer();
      const bytes = new Uint8Array(arrayBuf);
      const detectedMime = detectImageMimeFromBytes(bytes);
      if (!detectedMime) {
        setServerFileError(
          'Magic Bytes không hợp lệ — hệ thống chỉ chấp nhận ảnh JPEG, PNG hoặc WebP thực.',
        );
        return;
      }

      const sha256Hash = await computeSha256Hex(bytes);
      const previewDataUrl = `data:${detectedMime};base64,${bytesToBase64(bytes)}`;

      setServerPortrait({
        label: file.name.slice(0, 42) || 'Ảnh chân dung của bạn',
        previewDataUrl,
        bytes,
        contentType: detectedMime,
        sha256Hash,
        source: TryOnSource.STATIC_UPLOAD,
        poseLandmarks: null,
      });
      setServerResult(null);
      setViewingSavedLook(null);
    } catch {
      setServerFileError('Không thể đọc dữ liệu tệp ảnh. Vui lòng thử ảnh khác.');
    }
  }, [setViewingSavedLook]);

  const handleServerVtonImportCurrentFrame = useCallback(async () => {
    if (!personFrame) return;
    setServerFileError(null);
    setServerErrorBanner(null);
    setServerPurgedNotice(false);

    const bytes = dataUrlToUint8Array(personFrame.dataUrl);
    if (!bytes) {
      setServerFileError('Không thể chuyển đổi khung ảnh hiện tại sang định dạng nhị phân.');
      return;
    }
    const detectedMime = detectImageMimeFromBytes(bytes) ?? 'image/jpeg';
    const sha256Hash = await computeSha256Hex(bytes);

    setServerPortrait({
      label: personFrame.label,
      previewDataUrl: personFrame.dataUrl,
      bytes,
      contentType: detectedMime,
      sha256Hash,
      source:
        personFrame.source === 'camera'
          ? TryOnSource.CAMERA_MEDIAPIPE
          : TryOnSource.STATIC_UPLOAD,
      poseLandmarks: toServerPoseLandmarks(personFrame.poseLandmarks),
      rawPoseLandmarks: personFrame.poseLandmarks,
    });
    setServerResult(null);
    setViewingSavedLook(null);
  }, [personFrame, setViewingSavedLook]);

  const handleCancelServerVton = useCallback(() => {
    const activeJobId = serverProgress?.jobId;
    cleanupServerVtonTransport();
    setServerRunning(false);
    setServerProgress(null);
    if (activeJobId) {
      void apiFetch<unknown>(
        `/bff/v1/tryon/jobs/${encodeURIComponent(activeJobId)}/cancel`,
        {
          method: 'POST',
          headers: getGuestHeader(),
          skipAuthRefresh: true,
          timeoutMs: 4000,
          body: JSON.stringify({ reason: 'USER_CANCELLED' }),
        },
      ).then(() => {
        void fetchServerVtonQuota();
      });
    }
    showAtelierToast('Đã hủy phiên thử đồ AI.', 'gold');
  }, [cleanupServerVtonTransport, fetchServerVtonQuota, getGuestHeader, serverProgress?.jobId]);

  const monitorServerVtonSession = useCallback(
    (opts: {
      sessionId: string;
      pollEndpoint: string;
      totalSteps: number;
      usedSynthesizeFallback: boolean;
      controller: AbortController;
    }) => {
      const {
        sessionId,
        pollEndpoint,
        totalSteps,
        usedSynthesizeFallback,
        controller,
      } = opts;

      let settled = false;
      let pollInFlight = false;
      let loadingResult = false;
      let highestPct = 15;

      const finishCleanup = () => {
        if (serverPollTimerRef.current !== null) {
          clearTimeout(serverPollTimerRef.current);
          serverPollTimerRef.current = null;
        }
        if (serverSocketRef.current) {
          try {
            serverSocketRef.current.removeAllListeners();
            serverSocketRef.current.disconnect();
          } catch {
            // Ignore cleanup errors
          }
          serverSocketRef.current = null;
        }
        if (serverAbortRef.current === controller) {
          serverAbortRef.current = null;
        }
      };

      const applyTelemetryUpdate = (
        raw: unknown,
        forcedEvent?: 'progress' | 'completed' | 'failed',
      ) => {
        if (settled || controller.signal.aborted) return;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
        const data = raw as Record<string, unknown>;

        const evtSessionId = readStringField(data, 'sessionId', 'jobId');
        if (evtSessionId && evtSessionId !== sessionId) return;

        const remainingQuota = readNumberField(
          data,
          'remainingQuota',
          'quotaRemaining',
        );
        if (remainingQuota !== null) {
          setServerQuota((prev) =>
            prev
              ? { ...prev, remainingQuota }
              : { remainingQuota, dailyLimit: Math.max(5, remainingQuota) },
          );
        }

        const rawStatus = (readStringField(data, 'status') ?? '').toUpperCase();
        const isCompleted =
          forcedEvent === 'completed' || rawStatus === 'COMPLETED';
        const isFailed =
          forcedEvent === 'failed' ||
          rawStatus === 'FAILED' ||
          rawStatus === 'CANCELLED';

        if (isFailed) {
          settled = true;
          finishCleanup();
          setServerRunning(false);
          setServerProgress(null);

          const errorCode =
            readStringField(data, 'errorCode', 'code') ?? 'VTON_PROVIDER_ERROR';
          const isPoseClose = errorCode.toUpperCase() === 'POSE_TOO_CLOSE';
          const quotaRefunded =
            typeof data.quotaRefunded === 'boolean'
              ? data.quotaRefunded
              : isPoseClose || rawStatus === 'FAILED';
          const rawMsg =
            readStringField(data, 'errorMessage', 'message', 'stepMessage') ??
            (isPoseClose
              ? 'Ảnh chụp quá gần khung hình — Đã tự động hoàn trả lại +1 lượt thử đồ AI.'
              : 'Hệ thống thử đồ AI đang bận, vui lòng thử lại sau giây lát — Đã hoàn trả +1 lượt thử.');

          setServerErrorBanner({
            code: errorCode.toUpperCase(),
            message: rawMsg,
            quotaRefunded,
            remainingQuota,
          });
          void fetchServerVtonQuota();
          return;
        }

        const rawResultUrl = readStringField(
          data,
          'sanitizedMinioPresignedUrl',
          'resultUrl',
          'resultImageUrl',
        );
        const resultUrl = rawResultUrl ? rewriteLocalMinioUrl(rawResultUrl) : null;
        if (isCompleted && resultUrl) {
          if (loadingResult) return;
          loadingResult = true;
          const providerUsed =
            readStringField(data, 'providerUsed', 'provider') ??
            'SMART_POSE_WARP';
          const cacheHit =
            data.cacheHit === true || providerUsed.toUpperCase() === 'CACHE_HIT';
          const providerDisplayBadge =
            readStringField(data, 'providerDisplayBadge', 'providerBadge') ??
            (cacheHit
              ? '⚡ Kết quả tức thì · Không trừ lượt'
              : '✦ Thử Ảnh Chuẩn HD');
          const expiresAtIso = readStringField(data, 'purgeAt', 'expiresAt');
          const purgeAtMs = parseExpiryToMs(expiresAtIso);
          const durationMs = readNumberField(data, 'totalDurationMs', 'durationMs');

          loadTryOnResultImage(resultUrl, controller.signal).then(
            (resultDataUrl) => {
              if (settled) return;
              settled = true;
              finishCleanup();
              setServerResult({
                sessionId,
                resultUrl: resultDataUrl,
                providerUsed,
                providerDisplayBadge,
                cacheHit,
                expiresAtIso,
                purgeAtMs,
                remainingQuota,
                durationMs,
                usedSynthesizeFallback,
              });
              setServerPurgeSeconds(
                Math.max(0, Math.floor((purgeAtMs - Date.now()) / 1000)),
              );
              setServerPurgedNotice(false);
              setServerErrorBanner(null);
              setServerRunning(false);
              setServerProgress(null);
              void fetchServerVtonQuota();
            },
            () => {
              loadingResult = false; // The next poll tries again
            },
          );
          return;
        }

        const pct = readNumberField(data, 'progressPct', 'progress');
        if (pct !== null) {
          highestPct = Math.max(highestPct, Math.min(98, Math.round(pct)));
        }
        const stepOrder = Math.max(
          1,
          Math.round(readNumberField(data, 'stepOrder', 'stepCurrent') ?? 1),
        );
        const reportedTotal = Math.max(
          1,
          Math.round(
            readNumberField(data, 'totalSteps', 'stepTotal') ?? totalSteps,
          ),
        );
        const stepMsg =
          readStringField(data, 'stepMessage', 'stageLabel', 'message') ??
          'Đang xử lý ảnh thử đồ chuẩn HD...';

        setServerProgress({
          jobId: sessionId,
          status: 'PROCESSING',
          progressPct: highestPct,
          stageLabel: stepMsg,
          stepCurrent: Math.min(stepOrder, reportedTotal),
          stepTotal: reportedTotal,
        });
      };

      // 1. Authenticated Socket.io realtime subscription (`tryon:subscribe`)
      if (typeof window !== 'undefined') {
        try {
          const socket = createTryOnSocket();
          serverSocketRef.current = socket;

          socket.on('connect', () => {
            if (settled) return;
            socket.emit('tryon:subscribe', { sessionId, jobId: sessionId });
          });
          socket.on('tryon:progress', (payload: unknown) =>
            applyTelemetryUpdate(payload, 'progress'),
          );
          socket.on('tryon:completed', (payload: unknown) =>
            applyTelemetryUpdate(payload, 'completed'),
          );
          socket.on('tryon:failed', (payload: unknown) =>
            applyTelemetryUpdate(payload, 'failed'),
          );
          socket.on('connect_error', () => {
            // Silent fallback to HTTP polling
          });
        } catch {
          // Silent fallback to HTTP polling
        }
      }

      // 2. Parallel HTTP Polling fallback (`GET /bff/v1/storefront/tryon/sessions/:id`)
      // Uses recursive setTimeout (0 setInterval) with clean AbortController cancellation
      const scheduleNextPoll = () => {
        if (settled || controller.signal.aborted) return;
        serverPollTimerRef.current = setTimeout(() => {
          void pollOnce();
        }, SERVER_VTON_POLL_INTERVAL_MS);
      };

      const pollOnce = async () => {
        if (settled || pollInFlight || controller.signal.aborted) return;
        pollInFlight = true;
        try {
          const pollRes = await apiFetch<Record<string, unknown>>(pollEndpoint, {
            method: 'GET',
            headers: getGuestHeader(),
            skipAuthRefresh: true,
            timeoutMs: 6000,
            signal: controller.signal,
          });
          if (pollRes.ok && pollRes.data) {
            applyTelemetryUpdate(pollRes.data);
          }
        } catch {
          // Retry on next scheduled timeout
        } finally {
          pollInFlight = false;
          scheduleNextPoll();
        }
      };

      void pollOnce();

      // Safety timeout guard
      const timeoutHandle = window.setTimeout(() => {
        if (settled) return;
        settled = true;
        finishCleanup();
        setServerRunning(false);
        setServerProgress(null);
        setServerErrorBanner({
          code: 'SERVER_VTON_TIMEOUT',
          message:
            'Hệ thống thử đồ AI đang bận, vui lòng thử lại sau giây lát. Lượt thử sẽ được hoàn lại tự động nếu phiên bị gián đoạn.',
          quotaRefunded: false,
          remainingQuota: serverQuota?.remainingQuota ?? null,
        });
        void fetchServerVtonQuota();
      }, resolveTryOnJobMaxWaitMs(totalSteps));

      controller.signal.addEventListener(
        'abort',
        () => {
          window.clearTimeout(timeoutHandle);
          settled = true;
          finishCleanup();
        },
        { once: true },
      );
    },
    [createTryOnSocket, fetchServerVtonQuota, getGuestHeader, serverQuota?.remainingQuota],
  );

  const handleRunServerVton = useCallback(async () => {
    if (!serverPrivacyConsent) {
      setServerFileError(
        'Vui lòng tích chọn đồng ý bảo mật 15 phút (privacyConsent = true) trước khi tải ảnh lên.',
      );
      return;
    }
    if (!serverPortrait) {
      setServerFileError(
        'Vui lòng chọn ảnh chân dung (JPEG/PNG/WebP <= 10MB) hoặc dùng khung ảnh hiện tại.',
      );
      return;
    }
    if (activeGarmentSpecs.length === 0) {
      setServerFileError('Vui lòng chọn ít nhất 1 thiết kế trong Tủ đồ Atelier.');
      return;
    }

    cleanupServerVtonTransport();
    const controller = new AbortController();
    serverAbortRef.current = controller;

    setServerFileError(null);
    setServerErrorBanner(null);
    setServerPurgedNotice(false);
    setViewingSavedLook(null);
    setServerRunning(true);

    const upperSpec = activeGarmentSpecs.find((s) => s.slot === 'upper');
    const lowerSpec = activeGarmentSpecs.find((s) => s.slot === 'lower');
    const onePieceSpec = activeGarmentSpecs.find((s) => s.slot === 'onePiece');
    const outerwearSpec = activeGarmentSpecs.find(
      (s) => s.slot === 'outerwear',
    );
    const activePieceCount = [
      upperSpec,
      lowerSpec,
      onePieceSpec,
      outerwearSpec,
    ].filter(Boolean).length;
    const sessionMode: TryOnMode =
      tryOnMode === TryOnMode.MIX_MATCH_OUTFIT && activePieceCount >= 2
        ? TryOnMode.MIX_MATCH_OUTFIT
        : TryOnMode.SINGLE;
    const expectedSteps =
      sessionMode === TryOnMode.MIX_MATCH_OUTFIT
        ? Math.max(2, activePieceCount)
        : 1;

    setServerProgress({
      status: 'QUEUED',
      progressPct: 12,
      stageLabel: 'Đang khởi tạo không gian riêng tư bảo mật 15 phút...',
      stepCurrent: 1,
      stepTotal: expectedSteps,
    });

    // Coordinate Ollama VRAM handoff before launching server CatVTON synthesis
    const activePortraitEntry = portraitVisionPromiseRef.current;
    if (activePortraitEntry && !activePortraitEntry.settled) {
      await waitWithSignalTimeout(
        activePortraitEntry.promise,
        4_500,
        controller.signal,
      );
      if (!controller.signal.aborted && !activePortraitEntry.settled) {
        portraitVisionAbortRef.current?.abort();
        portraitVisionAbortRef.current = null;
        if (portraitVisionPromiseRef.current === activePortraitEntry) {
          portraitVisionPromiseRef.current = null;
        }
        setPortraitVisionLoading(false);
      }
    }
    if (controller.signal.aborted) return;
    if (garmentVisionAbortRef.current) {
      garmentVisionAbortRef.current.abort();
      garmentVisionAbortRef.current = null;
      garmentVisionPromiseRef.current = null;
      setGarmentVisionLoading(false);
    }

    const runSynthesizeFallback = async (fallbackReason: string) => {
      if (controller.signal.aborted) return;
      setServerProgress({
        status: 'QUEUED',
        progressPct: 18,
        stageLabel: `${fallbackReason} Đang xử lý ảnh thử đồ AI chuẩn HD...`,
        stepCurrent: 1,
        stepTotal: expectedSteps,
      });

      const fallbackPoseLandmarks =
        serializeFullPoseLandmarks(serverPortrait.rawPoseLandmarks) ??
        serverPortrait.poseLandmarks?.landmarks ??
        serverPortrait.poseLandmarks ??
        undefined;

      const fallbackVisionHints = buildSynthesisVisionHints(
        portraitVisionResultRef.current,
        garmentVisionResultRef.current,
        synthesisGarments,
      );

      const synthRes = await apiFetch<Record<string, unknown>>(
        '/bff/v1/tryon/synthesize',
        {
          method: 'POST',
          headers: getGuestHeader(),
          skipAuthRefresh: shouldSkipAuthRefreshForTryOn(),
          timeoutMs: 28_000,
          signal: controller.signal,
          body: JSON.stringify({
            personImageDataUrl: serverPortrait.previewDataUrl,
            personFrameHash: serverPortrait.sha256Hash,
            mode:
              sessionMode === TryOnMode.MIX_MATCH_OUTFIT ? 'OUTFIT' : 'SINGLE',
            lightingPreset,
            privacyConsent: true,
            garmentCategory: activeGarmentCategory,
            requiresFullBodyFraming: needsFullBodyFraming,
            ...(fallbackPoseLandmarks
              ? { poseLandmarks: fallbackPoseLandmarks }
              : {}),
            ...(fallbackVisionHints ? { visionHints: fallbackVisionHints } : {}),
            garments: synthesisGarments.map((g) => ({
              productId: g.productId,
              variantId: g.variantId,
              slot: g.slot,
              ...(g.garmentCategory ? { garmentCategory: g.garmentCategory } : {}),
              name: g.name,
              garmentImageUrl: g.garmentImageUrl,
              cleanGarmentUrl768x1024: g.garmentImageUrl,
              colorHex: g.colorHex,
              colorName: g.colorName,
            })),
          }),
        },
      );

      if (controller.signal.aborted) return;

      if (!synthRes.ok || !synthRes.data) {
        const networkUnreachable = isNetworkUnreachableError(
          synthRes.status,
          synthRes.error?.code,
          synthRes.error?.message,
        );
        setServerRunning(false);
        setServerProgress(null);
        if (networkUnreachable) {
          markTryOnBffReachability('offline');
          setBffReachability('offline');
        }
        setServerErrorBanner({
          code: networkUnreachable
            ? 'BFF_UNREACHABLE'
            : synthRes.error?.code ?? 'SERVER_VTON_ERROR',
          message: networkUnreachable
            ? BFF_OFFLINE_GUIDANCE
            : synthRes.error?.message ||
              'Hệ thống thử đồ AI đang bận, vui lòng thử lại sau giây lát.',
          quotaRefunded: false,
          remainingQuota: serverQuota?.remainingQuota ?? null,
        });
        if (!networkUnreachable) {
          void fetchServerVtonQuota(true);
        }
        return;
      }

      const data = synthRes.data;
      const rawStatus = (readStringField(data, 'status') ?? '').toUpperCase();
      const remainingQuota = readNumberField(
        data,
        'remainingQuota',
        'quotaRemaining',
      );
      if (remainingQuota !== null) {
        setServerQuota((prev) =>
          prev
            ? { ...prev, remainingQuota }
            : { remainingQuota, dailyLimit: Math.max(5, remainingQuota) },
        );
      }

      const rawImmediateUrl = readStringField(
        data,
        'sanitizedMinioPresignedUrl',
        'resultUrl',
        'resultImageUrl',
      );
      const immediateResultUrl = rawImmediateUrl
        ? await loadTryOnResultImage(
            rewriteLocalMinioUrl(rawImmediateUrl),
            controller.signal,
          ).catch(() => null)
        : null;
      if (controller.signal.aborted) return;
      if (
        (rawStatus === 'COMPLETED' || rawStatus === 'SYNTHESIZED') &&
        immediateResultUrl
      ) {
        const providerUsed =
          readStringField(data, 'providerUsed', 'provider') ??
          (data.cacheHit === true ? 'CACHE_HIT' : 'SMART_POSE_WARP');
        const cacheHit =
          data.cacheHit === true ||
          providerUsed.toUpperCase() === 'CACHE_HIT';
        const expiresAtIso = readStringField(data, 'purgeAt', 'expiresAt');
        const purgeAtMs = parseExpiryToMs(expiresAtIso);
        setServerResult({
          sessionId:
            readStringField(data, 'sessionId', 'jobId') ?? `synth-${Date.now()}`,
          resultUrl: immediateResultUrl,
          providerUsed,
          providerDisplayBadge:
            readStringField(data, 'providerDisplayBadge', 'providerBadge') ??
            (cacheHit
              ? '⚡ Kết quả tức thì · Không trừ lượt'
              : '✦ Thử Ảnh Chuẩn HD'),
          cacheHit,
          expiresAtIso,
          purgeAtMs,
          remainingQuota,
          durationMs: readNumberField(data, 'durationMs', 'totalDurationMs'),
          usedSynthesizeFallback: true,
        });
        setServerPurgeSeconds(
          Math.max(0, Math.floor((purgeAtMs - Date.now()) / 1000)),
        );
        setServerRunning(false);
        setServerProgress(null);
        void fetchServerVtonQuota();
        return;
      }

      const jobId = readStringField(data, 'jobId', 'sessionId');
      if (jobId) {
        monitorServerVtonSession({
          sessionId: jobId,
          pollEndpoint: `/bff/v1/tryon/jobs/${encodeURIComponent(jobId)}`,
          totalSteps: expectedSteps,
          usedSynthesizeFallback: true,
          controller,
        });
        return;
      }

      setServerRunning(false);
      setServerProgress(null);
      setServerErrorBanner({
        code: 'GENERATIVE_PROVIDER_UNAVAILABLE',
        message:
          'Hệ thống thử đồ AI đang bận, vui lòng thử lại sau giây lát (0 lượt bị trừ).',
        quotaRefunded: false,
        remainingQuota: serverQuota?.remainingQuota ?? null,
      });
    };

    try {
      let tempImageId = serverPortrait.uploadedTempImageId;
      let objectKey = serverPortrait.uploadedObjectKey;
      const reuseExistingUpload = Boolean(
        tempImageId &&
          objectKey &&
          serverPortrait.uploadedPurgeAtMs &&
          serverPortrait.uploadedPurgeAtMs - Date.now() > 60_000,
      );

      if (!reuseExistingUpload) {
        // Step 1: Upload through the BFF so the server strips EXIF/GPS before anything is stored
        setServerProgress({
          status: 'QUEUED',
          progressPct: 16,
          stageLabel:
            'Đang tải ảnh lên không gian riêng tư bảo mật 15 phút...',
          stepCurrent: 1,
          stepTotal: expectedSteps,
        });
        const uploadForm = new FormData();
        uploadForm.append('privacyConsent', 'true');
        uploadForm.append('source', serverPortrait.source);
        uploadForm.append(
          'file',
          new Blob([new Uint8Array(serverPortrait.bytes)], {
            type: serverPortrait.contentType,
          }),
          'portrait',
        );
        const uploadRes = await apiFetch<{
          tempImageId: string;
          objectKey: string;
          expiresAt: string;
          remainingQuota: number;
        }>('/bff/v1/storefront/tryon/upload', {
          method: 'POST',
          headers: getGuestHeader(),
          skipAuthRefresh: true,
          timeoutMs: 60_000,
          signal: controller.signal,
          body: uploadForm,
        });

        if (controller.signal.aborted) return;

        if (!uploadRes.ok || !uploadRes.data) {
          const networkUnreachable = isNetworkUnreachableError(
            uploadRes.status,
            uploadRes.error?.code,
            uploadRes.error?.message,
          );
          if (networkUnreachable) {
            markTryOnBffReachability('offline');
            setBffReachability('offline');
            setServerRunning(false);
            setServerProgress(null);
            setServerErrorBanner({
              code: 'BFF_UNREACHABLE',
              message: BFF_OFFLINE_GUIDANCE,
              quotaRefunded: false,
              remainingQuota: serverQuota?.remainingQuota ?? null,
            });
            return;
          }
          if ([400, 413, 429].includes(uploadRes.status)) {
            setServerRunning(false);
            setServerProgress(null);
            setServerErrorBanner({
              code: uploadRes.error?.code ?? 'UPLOAD_REJECTED',
              message:
                uploadRes.error?.message ||
                'Không thể tải ảnh lên (vui lòng kiểm tra định dạng ảnh hoặc hạn mức lượt thử trong ngày).',
              quotaRefunded: false,
              remainingQuota: serverQuota?.remainingQuota ?? null,
            });
            void fetchServerVtonQuota(true);
            return;
          }
          await runSynthesizeFallback('Chuyển kênh dự phòng.');
          return;
        }

        const uploaded = uploadRes.data;
        tempImageId = uploaded.tempImageId;
        objectKey = uploaded.objectKey;
        setServerQuota((prev) =>
          prev
            ? { ...prev, remainingQuota: uploaded.remainingQuota }
            : prev,
        );
        setServerPortrait((prev) =>
          prev
            ? {
                ...prev,
                uploadedTempImageId: uploaded.tempImageId,
                uploadedObjectKey: uploaded.objectKey,
                uploadedPurgeAtMs: parseExpiryToMs(uploaded.expiresAt),
              }
            : null,
        );
      }

      // Step 2: Create Server VTON Session (`POST /bff/v1/storefront/tryon/sessions`)
      const firstServerStepLabel =
        outfitTryOnRunMode === 'full_outfit' && outfitTryOnSteps.length > 0
          ? outfitTryOnSteps[0]?.stageLabelVi
          : undefined;
      setServerProgress({
        status: 'QUEUED',
        progressPct: 24,
        stageLabel:
          firstServerStepLabel || 'Đang chuẩn bị ảnh thử đồ AI chuẩn HD...',
        stepCurrent: 1,
        stepTotal: expectedSteps,
      });

      const sessionVisionHints = buildSynthesisVisionHints(
        portraitVisionResultRef.current,
        garmentVisionResultRef.current,
        synthesisGarments,
      );

      const sessionPayload: Record<string, unknown> = {
        tempImageId,
        objectKey,
        sha256Hash: serverPortrait.sha256Hash,
        mode: sessionMode,
        priorityClass,
        garmentCategory: activeGarmentCategory,
        requiresFullBodyFraming: needsFullBodyFraming,
        privacyConsent: true,
        ...(serverPortrait.poseLandmarks
          ? { poseLandmarks: serverPortrait.poseLandmarks }
          : {}),
        ...(sessionVisionHints ? { visionHints: sessionVisionHints } : {}),
        garments: synthesisGarments.map((g) => ({
          productId: g.productId,
          variantId: g.variantId,
          slot: g.slot,
          ...(g.garmentCategory ? { garmentCategory: g.garmentCategory } : {}),
          name: g.name,
          garmentImageUrl: g.garmentImageUrl,
          cleanGarmentUrl768x1024: g.garmentImageUrl,
          colorHex: g.colorHex,
          colorName: g.colorName,
        })),
      };

      if (onePieceSpec) {
        sessionPayload.onePieceProductId = onePieceSpec.productId;
        sessionPayload.onePieceVariantId = onePieceSpec.variantId;
      }
      if (upperSpec) {
        sessionPayload.upperProductId = upperSpec.productId;
        sessionPayload.upperVariantId = upperSpec.variantId;
      } else if (!onePieceSpec && !lowerSpec && outerwearSpec) {
        // Backwards compatibility when solo outerwear is submitted to legacy session handler
        sessionPayload.upperProductId = outerwearSpec.productId;
        sessionPayload.upperVariantId = outerwearSpec.variantId;
      }
      if (lowerSpec) {
        sessionPayload.lowerProductId = lowerSpec.productId;
        sessionPayload.lowerVariantId = lowerSpec.variantId;
      }
      if (outerwearSpec) {
        sessionPayload.outerwearProductId = outerwearSpec.productId;
        sessionPayload.outerwearVariantId = outerwearSpec.variantId;
      }

      const sessionRes = await apiFetch<Record<string, unknown>>(
        '/bff/v1/storefront/tryon/sessions',
        {
          method: 'POST',
          headers: getGuestHeader(),
          skipAuthRefresh: true,
          timeoutMs: 30_000,
          signal: controller.signal,
          body: JSON.stringify(sessionPayload),
        },
      );

      if (controller.signal.aborted) return;

      if (!sessionRes.ok || !sessionRes.data) {
        if (sessionRes.status === 404 && reuseExistingUpload) {
          // Cached tempImageId expired/purged on server — clear cached keys and retry fallback
          setServerPortrait((prev) =>
            prev
              ? {
                  ...prev,
                  uploadedTempImageId: undefined,
                  uploadedObjectKey: undefined,
                  uploadedPurgeAtMs: undefined,
                }
              : null,
          );
          await runSynthesizeFallback('Ảnh tạm đã hết hạn 15 phút.');
          return;
        }

        const errCode = (sessionRes.error?.code ?? 'SESSION_FAILED').toUpperCase();
        setServerRunning(false);
        setServerProgress(null);
        setServerErrorBanner({
          code: errCode,
          message:
            sessionRes.error?.message ||
            'Hệ thống thử đồ AI đang bận, vui lòng thử lại sau giây lát.',
          quotaRefunded: errCode === 'POSE_TOO_CLOSE',
          remainingQuota: serverQuota?.remainingQuota ?? null,
        });
        void fetchServerVtonQuota();
        return;
      }

      const sData = sessionRes.data;
      const remainingQuota = readNumberField(
        sData,
        'remainingQuota',
        'quotaRemaining',
      );
      if (remainingQuota !== null) {
        setServerQuota((prev) =>
          prev
            ? { ...prev, remainingQuota }
            : { remainingQuota, dailyLimit: Math.max(5, remainingQuota) },
        );
      }

      const sessionId =
        readStringField(sData, 'sessionId', 'jobId') ?? `sess-${Date.now()}`;
      const rawStatus = (readStringField(sData, 'status') ?? '').toUpperCase();
      const cacheHit =
        sData.cacheHit === true ||
        (readStringField(sData, 'providerUsed') ?? '').toUpperCase() ===
          'CACHE_HIT';
      const rawImmediateUrl = readStringField(
        sData,
        'sanitizedMinioPresignedUrl',
        'resultUrl',
        'resultImageUrl',
      );
      const immediateResultUrl = rawImmediateUrl
        ? await loadTryOnResultImage(rawImmediateUrl, controller.signal).catch(() => null)
        : null;
      if (controller.signal.aborted) return;

      // Immediate HTTP 200 CACHE_HIT (0đ, ZERO quota deduction!)
      if (rawStatus === 'COMPLETED' && immediateResultUrl) {
        const providerUsed =
          readStringField(sData, 'providerUsed') ??
          (cacheHit ? 'CACHE_HIT' : 'SMART_POSE_WARP');
        const expiresAtIso = readStringField(sData, 'purgeAt', 'expiresAt');
        const purgeAtMs = parseExpiryToMs(expiresAtIso);
        setServerResult({
          sessionId,
          resultUrl: immediateResultUrl,
          providerUsed,
          providerDisplayBadge:
            readStringField(sData, 'providerDisplayBadge', 'providerBadge') ??
            (cacheHit
              ? '⚡ Kết quả tức thì · Không trừ lượt'
              : '✦ Thử Ảnh Chuẩn HD'),
          cacheHit,
          expiresAtIso,
          purgeAtMs,
          remainingQuota,
          durationMs: readNumberField(sData, 'durationMs', 'totalDurationMs'),
          usedSynthesizeFallback: false,
        });
        setServerPurgeSeconds(
          Math.max(0, Math.floor((purgeAtMs - Date.now()) / 1000)),
        );
        setServerRunning(false);
        setServerProgress(null);
        void fetchServerVtonQuota();
        return;
      }

      // HTTP 202 QUEUED -> Authenticated Socket.io + HTTP Polling (`GET /bff/v1/storefront/tryon/sessions/:id`)
      monitorServerVtonSession({
        sessionId,
        pollEndpoint: `/bff/v1/storefront/tryon/sessions/${encodeURIComponent(sessionId)}`,
        totalSteps:
          Math.max(
            1,
            Math.round(readNumberField(sData, 'totalSteps') ?? expectedSteps),
          ),
        usedSynthesizeFallback: false,
        controller,
      });
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted) return;
      await runSynthesizeFallback('Kết nối tải trực tiếp tạm gián đoạn.');
    }
  }, [
    activeGarmentCategory,
    activeGarmentSpecs,
    cleanupServerVtonTransport,
    fetchServerVtonQuota,
    garmentVisionAbortRef,
    garmentVisionPromiseRef,
    garmentVisionResultRef,
    getGuestHeader,
    lightingPreset,
    monitorServerVtonSession,
    needsFullBodyFraming,
    outfitTryOnRunMode,
    outfitTryOnSteps,
    portraitVisionAbortRef,
    portraitVisionPromiseRef,
    portraitVisionResultRef,
    priorityClass,
    serverPortrait,
    serverPrivacyConsent,
    serverQuota?.remainingQuota,
    setBffReachability,
    setGarmentVisionLoading,
    setPortraitVisionLoading,
    setViewingSavedLook,
    synthesisGarments,
    tryOnMode,
  ]);

  return {
    serverQuota,
    setServerQuota,
    serverQuotaLoading,
    serverPortrait,
    setServerPortrait,
    serverFileError,
    setServerFileError,
    serverRunning,
    serverProgress,
    serverResult,
    setServerResult,
    serverErrorBanner,
    setServerErrorBanner,
    serverPurgeSeconds,
    serverPurgedNotice,
    setServerPurgedNotice,
    serverFileInputRef,
    cleanupServerVtonTransport,
    resetServerVtonSession,
    fetchServerVtonQuota,
    handleServerVtonSelectFile,
    handleServerVtonImportCurrentFrame,
    handleCancelServerVton,
    handleRunServerVton,
  };
}
