'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  CUSTOM_GARMENT_ID_PREFIX,
  mapSlotToTryOnCategory,
} from './lib/outfitCollage';
import {
  scanPhysicalGarmentDetailed,
  type GarmentSleeveStyle,
  type ScanPhysicalGarmentResponse,
  type TryOnDragGarmentPayload,
  type TryOnGarmentSlot,
} from './vton';

const PORTRAIT_STAGE_WIDTH = 768;
const PORTRAIT_STAGE_HEIGHT = 1024;
const PORTRAIT_STAGE_ASPECT = PORTRAIT_STAGE_WIDTH / PORTRAIT_STAGE_HEIGHT;

function computeObjectCover3x4Crop(
  videoWidth: number,
  videoHeight: number,
): { cropX: number; cropY: number; cropW: number; cropH: number } {
  const srcW = Math.max(1, videoWidth);
  const srcH = Math.max(1, videoHeight);
  const srcAspect = srcW / srcH;

  let cropW = srcW;
  let cropH = srcH;
  if (srcAspect > PORTRAIT_STAGE_ASPECT) {
    cropW = Math.round(srcH * PORTRAIT_STAGE_ASPECT);
  } else if (srcAspect < PORTRAIT_STAGE_ASPECT) {
    cropH = Math.round(srcW / PORTRAIT_STAGE_ASPECT);
  }

  const cropX = Math.max(0, Math.round((srcW - cropW) * 0.5));
  const cropY = Math.max(0, Math.round((srcH - cropH) * 0.5));
  return { cropX, cropY, cropW, cropH };
}

export interface CameraGarmentScannerOverlayProps {
  open: boolean;
  onClose: () => void;
  onGarmentScanned: (payload: TryOnDragGarmentPayload) => void;
  /** Optional active webcam MediaStream from parent mirror so Windows webcam hardware is shared seamlessly */
  sharedStream?: MediaStream | null;
  hintSlot?: TryOnGarmentSlot;
  headers?: Record<string, string>;
}

type ScannerPhase = 'framing' | 'burst_scanning' | 'preview' | 'error';

const AUTO_SCAN_HOLD_MS = 1500;
const INITIAL_SETTLE_MS = 650;
const BURST_FRAME_COUNT = 3;
const BURST_INTERVAL_MS = 120;

const SLOT_BADGE_LABELS: Record<TryOnGarmentSlot, string> = {
  upper: 'Áo thân trên',
  lower: 'Quần Nam',
  onePiece: 'Set phối đồng bộ',
  outerwear: 'Áo khoác ngoài',
};

const SLEEVE_STYLE_LABELS: Record<GarmentSleeveStyle, string> = {
  short_sleeve: 'Tay ngắn',
  long_sleeve: 'Tay dài',
  sleeveless: 'Sát nách',
};

const SLOT_DEFAULT_NAMES: Record<TryOnGarmentSlot, string> = {
  upper: 'Áo Nam quét qua Cam',
  lower: 'Quần Nam quét qua Cam',
  onePiece: 'Set phối Nam quét qua Cam',
  outerwear: 'Áo khoác Nam quét qua Cam',
};

interface BurstFrameCandidate {
  dataUrl: string;
  gradientSharpness: number;
}

/**
 * Computes Sobel gradient energy variance across the central garment framing window.
 */
function computeGradientSharpness(canvas: HTMLCanvasElement): number {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return 0;

  const sampleW = 144;
  const sampleH = 192;
  const probe = document.createElement('canvas');
  probe.width = sampleW;
  probe.height = sampleH;
  const pCtx = probe.getContext('2d', { willReadFrequently: true });
  if (!pCtx) return 0;

  pCtx.drawImage(canvas, 0, 0, sampleW, sampleH);
  const rgba = pCtx.getImageData(0, 0, sampleW, sampleH).data;
  const gray = new Float32Array(sampleW * sampleH);

  for (let i = 0; i < gray.length; i += 1) {
    const p = i * 4;
    gray[i] =
      0.299 * (rgba[p] ?? 0) +
      0.587 * (rgba[p + 1] ?? 0) +
      0.114 * (rgba[p + 2] ?? 0);
  }

  let gradSum = 0;
  let count = 0;
  const xMin = Math.floor(sampleW * 0.14);
  const xMax = Math.floor(sampleW * 0.86);
  const yMin = Math.floor(sampleH * 0.12);
  const yMax = Math.floor(sampleH * 0.88);

  for (let y = yMin; y < yMax; y += 1) {
    const row = y * sampleW;
    for (let x = xMin; x < xMax; x += 1) {
      const idx = row + x;
      const gx = (gray[idx + 1] ?? 0) - (gray[idx - 1] ?? 0);
      const gy = (gray[idx + sampleW] ?? 0) - (gray[idx - sampleW] ?? 0);
      gradSum += gx * gx + gy * gy;
      count += 1;
    }
  }

  return count > 0 ? gradSum / count : 0;
}

function captureGarmentBurstFrame(
  videoEl: HTMLVideoElement | null,
  mirrorHorizontal: boolean,
): BurstFrameCandidate | null {
  if (
    typeof document === 'undefined' ||
    !videoEl ||
    videoEl.videoWidth <= 0 ||
    videoEl.videoHeight <= 0
  ) {
    return null;
  }

  const canvas = document.createElement('canvas');
  canvas.width = PORTRAIT_STAGE_WIDTH;
  canvas.height = PORTRAIT_STAGE_HEIGHT;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;

  const { cropX, cropY, cropW, cropH } = computeObjectCover3x4Crop(
    videoEl.videoWidth,
    videoEl.videoHeight,
  );

  if (mirrorHorizontal) {
    ctx.save();
    ctx.translate(PORTRAIT_STAGE_WIDTH, 0);
    ctx.scale(-1, 1);
    ctx.drawImage(
      videoEl,
      cropX,
      cropY,
      cropW,
      cropH,
      0,
      0,
      PORTRAIT_STAGE_WIDTH,
      PORTRAIT_STAGE_HEIGHT,
    );
    ctx.restore();
  } else {
    ctx.drawImage(
      videoEl,
      cropX,
      cropY,
      cropW,
      cropH,
      0,
      0,
      PORTRAIT_STAGE_WIDTH,
      PORTRAIT_STAGE_HEIGHT,
    );
  }

  const gradientSharpness = computeGradientSharpness(canvas);
  const dataUrl = canvas.toDataURL('image/jpeg', 0.92);
  if (!dataUrl || dataUrl.length < 64) return null;

  return { dataUrl, gradientSharpness };
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

/**
 * `"📷 Quét Áo Thật Qua Cam"` (Camera Garment Scan-to-Wear) Overlay:
 * - Framing brackets + 1.5s steady auto-capture countdown + manual `"Quét ngay"` button
 * - 3-frame rapid burst (`120ms` apart) -> selects frame with highest Sobel gradient sharpness
 * - Sends to `POST /bff/v1/storefront/tryon/garment/scan` to strip hands & room background 100%
 * - Displays clean RGBA garment preview + detected slot badge (`Áo thân trên` / `Quần Nam` / `Set phối đồng bộ`)
 *   and equips directly onto the active Live Mirror or Static Mirror!
 */
export function CameraGarmentScannerOverlay({
  open,
  onClose,
  onGarmentScanned,
  sharedStream,
  hintSlot = 'upper',
  headers,
}: CameraGarmentScannerOverlayProps) {
  const [mounted, setMounted] = useState(false);
  const [phase, setPhase] = useState<ScannerPhase>('framing');
  const [selectedSlot, setSelectedSlot] = useState<TryOnGarmentSlot>(hintSlot);
  const [autoScanEnabled, setAutoScanEnabled] = useState(true);
  const [autoHoldPct, setAutoHoldPct] = useState(0);
  const [burstProgressText, setBurstProgressText] = useState<string>(
    'Đang chụp 3 khung liên tiếp (120ms)...',
  );
  const [mirrorView, setMirrorView] = useState(true);
  const [cameraReady, setCameraReady] = useState(false);
  const [scanResult, setScanResult] =
    useState<ScanPhysicalGarmentResponse | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const ownedStreamRef = useRef<MediaStream | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const scanningLockRef = useRef(false);
  const camScanSequenceRef = useRef(0);

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    if (open) {
      setSelectedSlot(hintSlot);
      setPhase('framing');
      setAutoHoldPct(0);
      setScanResult(null);
      setErrorMessage(null);
      scanningLockRef.current = false;
    }
  }, [hintSlot, open]);

  const stopOwnedStream = useCallback(() => {
    if (ownedStreamRef.current) {
      ownedStreamRef.current.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch {
          // Ignore track stop errors
        }
      });
      ownedStreamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setCameraReady(false);
  }, []);

  // Acquire webcam stream (reusing sharedStream when live so Windows webcam never conflicts)
  useEffect(() => {
    if (!open || !mounted) {
      abortRef.current?.abort();
      stopOwnedStream();
      return undefined;
    }

    let cancelled = false;

    const attachStream = async () => {
      const canReuseShared = Boolean(
        sharedStream &&
          sharedStream
            .getVideoTracks()
            .some((track) => track.readyState === 'live'),
      );

      if (canReuseShared && sharedStream) {
        if (videoRef.current) {
          videoRef.current.srcObject = sharedStream;
          await videoRef.current.play().catch(() => {});
        }
        if (!cancelled) {
          setCameraReady(true);
        }
        return;
      }

      if (
        typeof navigator === 'undefined' ||
        !navigator.mediaDevices?.getUserMedia
      ) {
        if (!cancelled) {
          setPhase('error');
          setErrorMessage(
            'Trình duyệt hiện chưa hỗ trợ truy cập Camera trực tiếp.',
          );
        }
        return;
      }

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: {
            width: { ideal: 1280 },
            height: { ideal: 960 },
            facingMode: 'user',
          },
          audio: false,
        });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        ownedStreamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play().catch(() => {});
        }
        setCameraReady(true);
      } catch {
        if (!cancelled) {
          setPhase('error');
          setErrorMessage(
            'Không thể bật camera quét áo — vui lòng cấp quyền Camera cho trình duyệt.',
          );
        }
      }
    };

    void attachStream();

    return () => {
      cancelled = true;
      abortRef.current?.abort();
      stopOwnedStream();
    };
  }, [mounted, open, sharedStream, stopOwnedStream]);

  const executeBurstScan = useCallback(async () => {
    if (scanningLockRef.current) return;
    const videoEl = videoRef.current;
    if (!videoEl || videoEl.videoWidth <= 0) {
      setErrorMessage('Camera đang khởi động — vui lòng đợi 1 giây rồi quét lại.');
      return;
    }

    scanningLockRef.current = true;
    setErrorMessage(null);
    setPhase('burst_scanning');
    setAutoHoldPct(100);

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const candidates: BurstFrameCandidate[] = [];
      for (let i = 0; i < BURST_FRAME_COUNT; i += 1) {
        if (controller.signal.aborted) return;
        setBurstProgressText(
          `Đang chụp liên tiếp khung ${i + 1}/${BURST_FRAME_COUNT} (chọn khung nét nhất)...`,
        );
        const snap = captureGarmentBurstFrame(videoEl, mirrorView);
        if (snap) {
          candidates.push(snap);
        }
        if (i < BURST_FRAME_COUNT - 1) {
          await sleepMs(BURST_INTERVAL_MS);
        }
      }

      if (candidates.length === 0) {
        setPhase('error');
        setErrorMessage('Chưa thu được khung hình rõ nét từ Camera — hãy thử lại.');
        scanningLockRef.current = false;
        return;
      }

      candidates.sort((a, b) => b.gradientSharpness - a.gradientSharpness);
      const sharpest = candidates[0]!;

      setBurstProgressText(
        'Đang tách nền gọn gàng & chuẩn hóa hình ảnh trang phục bằng AI...',
      );

      const res = await scanPhysicalGarmentDetailed(
        {
          imageBase64: sharpest.dataUrl,
          hintSlot: selectedSlot,
        },
        headers,
        controller.signal,
      );

      if (controller.signal.aborted) return;

      if (
        !res.ok ||
        !res.data ||
        !res.data.garmentRgbaDataUrl ||
        res.data.coverageRatio < 0.03
      ) {
        setPhase('error');
        setErrorMessage(
          res.message ||
            'Không nhận diện thấy áo/quần trong khung — hãy giơ phẳng một chiếc áo hoặc quần thật trước camera (không chụp khuôn mặt hay người ở trần).',
        );
        scanningLockRef.current = false;
        return;
      }

      setScanResult(res.data);
      setSelectedSlot(res.data.detectedSlot);
      setPhase('preview');
    } catch (err) {
      if (!controller.signal.aborted) {
        setPhase('error');
        setErrorMessage(
          err instanceof Error
            ? err.message
            : 'Không thể hoàn tất quét trang phục lúc này.',
        );
      }
    } finally {
      scanningLockRef.current = false;
    }
  }, [headers, mirrorView, selectedSlot]);

  // 1.5s steady frame detector for hands-free automatic garment scan
  useEffect(() => {
    if (
      !open ||
      phase !== 'framing' ||
      !cameraReady ||
      !autoScanEnabled ||
      typeof document === 'undefined'
    ) {
      setAutoHoldPct(0);
      return undefined;
    }

    const probeW = 48;
    const probeH = 64;
    const probeCanvas = document.createElement('canvas');
    probeCanvas.width = probeW;
    probeCanvas.height = probeH;
    const pCtx = probeCanvas.getContext('2d', { willReadFrequently: true });
    let prevLuma: Float32Array | null = null;
    let steadyStartMs: number | null = null;
    const openedAtMs = Date.now();

    const timer = window.setInterval(() => {
      if (scanningLockRef.current || !pCtx) return;
      const videoEl = videoRef.current;
      if (!videoEl || videoEl.readyState < 2 || videoEl.videoWidth <= 0) return;

      if (Date.now() - openedAtMs < INITIAL_SETTLE_MS) {
        return;
      }

      const { cropX, cropY, cropW, cropH } = computeObjectCover3x4Crop(
        videoEl.videoWidth,
        videoEl.videoHeight,
      );
      pCtx.drawImage(videoEl, cropX, cropY, cropW, cropH, 0, 0, probeW, probeH);
      const rgba = pCtx.getImageData(0, 0, probeW, probeH).data;
      const curLuma = new Float32Array(probeW * probeH);

      let lumSum = 0;
      let motionDiffSum = 0;
      for (let i = 0; i < curLuma.length; i += 1) {
        const p = i * 4;
        const lum =
          0.299 * (rgba[p] ?? 0) +
          0.587 * (rgba[p + 1] ?? 0) +
          0.114 * (rgba[p + 2] ?? 0);
        curLuma[i] = lum;
        lumSum += lum;
        if (prevLuma) {
          motionDiffSum += Math.abs(lum - (prevLuma[i] ?? lum));
        }
      }

      const meanLum = lumSum / curLuma.length;
      const meanMotion = prevLuma ? motionDiffSum / curLuma.length : 99;
      prevLuma = curLuma;

      // Require non-dark frame and steady hold (mean pixel delta <= 9.5)
      if (meanLum >= 36 && meanMotion <= 9.5) {
        if (steadyStartMs === null) {
          steadyStartMs = Date.now();
        }
        const elapsed = Date.now() - steadyStartMs;
        const pct = Math.min(100, Math.round((elapsed / AUTO_SCAN_HOLD_MS) * 100));
        setAutoHoldPct(pct);
        if (elapsed >= AUTO_SCAN_HOLD_MS) {
          window.clearInterval(timer);
          void executeBurstScan();
        }
      } else {
        steadyStartMs = null;
        setAutoHoldPct(0);
      }
    }, 140);

    return () => {
      window.clearInterval(timer);
    };
  }, [autoScanEnabled, cameraReady, executeBurstScan, open, phase]);

  // Escape key closes overlay cleanly
  useEffect(() => {
    if (!open || typeof window === 'undefined') return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, open]);

  const handleEquipScannedGarment = useCallback(() => {
    if (!scanResult) return;
    camScanSequenceRef.current += 1;
    const uniqueId = `${CUSTOM_GARMENT_ID_PREFIX}camscan-${Date.now()}-${camScanSequenceRef.current.toString(36)}`;
    const payload: TryOnDragGarmentPayload = {
      productId: uniqueId,
      variantId: `${uniqueId}-v1`,
      name: SLOT_DEFAULT_NAMES[selectedSlot],
      imageUrl: scanResult.garmentStudioDataUrl || scanResult.garmentRgbaDataUrl,
      garmentRgbaDataUrl: scanResult.garmentRgbaDataUrl,
      garmentStudioDataUrl: scanResult.garmentStudioDataUrl,
      sleeveStyle: scanResult.sleeveStyle,
      garmentBounds: scanResult.garmentBounds,
      colorName: `${SLOT_BADGE_LABELS[selectedSlot]} · ${SLEEVE_STYLE_LABELS[scanResult.sleeveStyle]}`,
      colorHex: '#E5E5E5',
      slot: selectedSlot,
      garmentCategory: mapSlotToTryOnCategory(selectedSlot),
    };
    onGarmentScanned(payload);
    onClose();
  }, [onClose, onGarmentScanned, scanResult, selectedSlot]);

  if (!open || !mounted || typeof document === 'undefined') {
    return null;
  }

  return createPortal(
    <div
      data-testid="camera-garment-scanner-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Quét Áo Thật Qua Camera"
      className="fixed inset-0 z-[1300] flex items-center justify-center bg-[#09090B]/85 p-3 backdrop-blur-md sm:p-5"
    >
      <div className="relative flex max-h-[92svh] w-full max-w-[440px] flex-col overflow-hidden rounded-3xl border border-[#FFFFFF]/55 bg-[#18181B] text-[#FFFFFF] shadow-[0_32px_90px_rgba(0,0,0,0.92)]">
        {/* Luxury Atelier Header */}
        <div className="flex items-center justify-between gap-2 border-b border-[#FFFFFF]/28 bg-[#18181B] px-4 py-3">
          <div className="min-w-0">
            <p className="text-[9.5px] font-semibold tracking-[0.18em] uppercase text-[#FFFFFF]">
              TryVibe AI · Quét Trang Phục
            </p>
            <h3 className="truncate font-editorial text-lg font-light text-[#FFFFFF]">
              📷 Quét Áo / Quần Thật Qua Cam
            </h3>
          </div>

          <div className="flex items-center gap-1.5">
            {phase === 'framing' ? (
              <button
                type="button"
                onClick={() => setMirrorView((m) => !m)}
                title="Đảo chiều gương nếu áo có chữ in trước ngực"
                className="cursor-pointer rounded-full border border-[#FFFFFF]/40 bg-[#27272A] px-2.5 py-1 text-[10px] text-[#E5E5E5] transition-colors hover:border-[#FFFFFF] hover:text-[#FFFFFF]"
              >
                {mirrorView ? '⇄ Lật chữ' : '⇄ Gương'}
              </button>
            ) : null}
            <button
              type="button"
              data-testid="camera-garment-scanner-close-btn"
              onClick={onClose}
              aria-label="Đóng cửa sổ quét áo"
              className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border border-[#FFFFFF]/40 bg-[#27272A] text-xs text-[#FFFFFF]/85 transition-colors hover:border-[#FFFFFF] hover:bg-[#FFFFFF] hover:text-[#111111]"
            >
              ✕
            </button>
          </div>
        </div>

        {/* 3:4 Framing / Extracted RGBA Preview Stage */}
        <div className="relative mx-auto aspect-[3/4] w-full max-h-[60svh] overflow-hidden bg-[#111214]">
          {/* Live Camera Feed */}
          <video
            ref={videoRef}
            data-testid="camera-garment-scanner-video"
            autoPlay
            playsInline
            muted
            style={{ transform: mirrorView ? 'scaleX(-1)' : 'none' }}
            className={`absolute inset-0 h-full w-full object-cover transition-opacity duration-300 ${
              phase === 'preview' ? 'opacity-10 blur-md' : 'opacity-100'
            }`}
          />

          {/* Framing Reticles & Guidance when in 'framing' or 'burst_scanning' */}
          {phase === 'framing' || phase === 'burst_scanning' ? (
            <div className="pointer-events-none absolute inset-0 z-10 flex flex-col justify-between p-4">
              {/* SVG Atelier Corner Brackets */}
              <svg
                viewBox="0 0 300 400"
                preserveAspectRatio="none"
                className="pointer-events-none absolute inset-3 h-[calc(100%-24px)] w-[calc(100%-24px)]"
              >
                <path
                  d="M28 56 V24 H60 M240 24 H272 V56 M28 344 V376 H60 M240 376 H272 V344"
                  fill="none"
                  stroke="#FFFFFF"
                  strokeWidth="2.4"
                  strokeLinecap="round"
                />
                <rect
                  x="28"
                  y="24"
                  width="244"
                  height="352"
                  rx="16"
                  fill="none"
                  stroke="rgba(255, 255, 255, 0.24)"
                  strokeWidth="1"
                  strokeDasharray="5 6"
                />
              </svg>

              {/* Top Instruction Pill */}
              <div className="relative z-10 mx-auto max-w-[340px] rounded-2xl border border-[#FFFFFF]/50 bg-[#111214]/88 px-3.5 py-2 text-center shadow-xl backdrop-blur-md">
                <p className="text-[11px] leading-snug font-medium text-[#FFFFFF]">
                  Giơ phẳng chiếc áo / quần thật (hoặc ảnh trên điện thoại) vào
                  khung — Tự động tách nền sau 1.5s
                </p>
              </div>

              {/* Center Burst Scanning Spinner or Auto-Hold Progress */}
              {phase === 'burst_scanning' ? (
                <div
                  data-testid="camera-garment-scanner-loading"
                  className="relative z-10 mx-auto my-auto flex max-w-[300px] flex-col items-center gap-2.5 rounded-2xl border border-[#FFFFFF]/60 bg-[#111214]/92 px-5 py-4 text-center shadow-2xl backdrop-blur-md"
                >
                  <span className="h-7 w-7 animate-spin rounded-full border-2 border-[#FFFFFF]/25 border-t-[#FFFFFF]" />
                  <p className="text-xs font-medium text-[#FFFFFF]">
                    {burstProgressText}
                  </p>
                </div>
              ) : autoScanEnabled && autoHoldPct > 0 ? (
                <div className="relative z-10 mx-auto mt-auto mb-2 flex items-center gap-2 rounded-full border border-[#FFFFFF]/70 bg-[#111214]/90 px-3.5 py-1 text-[10.5px] font-medium text-[#FFFFFF] shadow-lg backdrop-blur-md">
                  <span className="h-2 w-2 animate-ping rounded-full bg-emerald-400" />
                  <span>Giữ yên trang phục... {autoHoldPct}%</span>
                </div>
              ) : null}
            </div>
          ) : null}

          {/* Clean Extracted RGBA Preview Stage */}
          {phase === 'preview' && scanResult ? (
            <div
              data-testid="camera-garment-scanner-preview"
              className="relative z-20 flex h-full w-full flex-col items-center justify-between bg-[radial-gradient(circle_at_50%_38%,#27272A_0%,#18181B_68%,#111214_100%)] p-4"
            >
              <div className="flex w-full flex-wrap items-center justify-between gap-1.5">
                <span
                  data-testid="camera-garment-detected-slot-badge"
                  className="inline-flex items-center gap-1.5 rounded-full border border-[#FFFFFF] bg-[#27272A]/95 px-3 py-1 text-[10.5px] font-semibold text-[#FFFFFF] shadow-md"
                >
                  <span>✦</span>
                  <span>{SLOT_BADGE_LABELS[selectedSlot]}</span>
                </span>

                <span className="rounded-full border border-emerald-400/45 bg-emerald-950/70 px-2.5 py-0.5 font-mono text-[9.5px] text-emerald-200">
                  ✓ Đã khử nền &amp; bàn tay · {SLEEVE_STYLE_LABELS[scanResult.sleeveStyle]}
                </span>
              </div>

              <div className="relative my-2 flex min-h-0 flex-1 items-center justify-center p-2">
                <img
                  src={scanResult.garmentRgbaDataUrl}
                  alt="Trang phục đã tách nền RGBA"
                  data-testid="camera-garment-rgba-img"
                  className="max-h-full max-w-full object-contain drop-shadow-[0_18px_36px_rgba(0,0,0,0.75)]"
                />
              </div>

              {/* Quick Slot Override Pills */}
              <div className="flex flex-wrap items-center justify-center gap-1">
                {(
                  ['upper', 'lower', 'onePiece', 'outerwear'] as const
                ).map((slotOpt) => {
                  const active = selectedSlot === slotOpt;
                  return (
                    <button
                      key={slotOpt}
                      type="button"
                      onClick={() => setSelectedSlot(slotOpt)}
                      className={`cursor-pointer rounded-full border px-2.5 py-0.5 text-[10px] transition-colors ${
                        active
                          ? 'border-[#FFFFFF] bg-[#FFFFFF] font-semibold text-[#111111]'
                          : 'border-[#FFFFFF]/35 bg-[#18181B] text-[#E5E5E5] hover:border-[#FFFFFF]'
                      }`}
                    >
                      {SLOT_BADGE_LABELS[slotOpt]}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}

          {/* Honest Error / Retry Overlay */}
          {phase === 'error' ? (
            <div className="relative z-20 flex h-full w-full flex-col items-center justify-center gap-3 bg-[#111214]/92 p-5 text-center backdrop-blur-md">
              <span className="flex h-11 w-11 items-center justify-center rounded-full border border-[#C81E1E]/60 bg-[#C81E1E]/20 text-lg text-[#FCA5A5]">
                !
              </span>
              <p className="max-w-[310px] text-xs leading-relaxed text-[#E5E5E5]">
                {errorMessage ||
                  'Chưa nhận diện rõ chiếc áo/quần — hãy giơ phẳng vào giữa khung hình đủ sáng.'}
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setErrorMessage(null);
                    setPhase('framing');
                  }}
                  className="cursor-pointer rounded-full bg-[#FFFFFF] hover:bg-[#E5E5E5] px-4 py-2 text-xs font-semibold text-[#111111]"
                >
                  Quét lại ngay
                </button>
              </div>
            </div>
          ) : null}
        </div>

        {/* Footer Action Bar */}
        <div className="flex flex-col gap-2 border-t border-[#FFFFFF]/28 bg-[#18181B] px-4 py-3">
          {phase === 'preview' && scanResult ? (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setScanResult(null);
                  setPhase('framing');
                }}
                className="cursor-pointer rounded-full border border-[#FFFFFF]/45 bg-[#27272A] px-3.5 py-2 text-xs font-medium text-[#E5E5E5] transition-colors hover:border-[#FFFFFF] hover:text-[#FFFFFF]"
              >
                ↺ Quét lại
              </button>
              <button
                type="button"
                data-testid="camera-garment-equip-btn"
                onClick={handleEquipScannedGarment}
                className="flex-1 cursor-pointer rounded-full bg-[#FFFFFF] hover:bg-[#E5E5E5] px-4 py-2 text-xs font-semibold tracking-[0.06em] uppercase text-[#111111] shadow-lg transition-all hover:brightness-105"
              >
                ✦ Mặc ngay lên Gương AI
              </button>
            </div>
          ) : (
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                aria-pressed={autoScanEnabled}
                onClick={() => setAutoScanEnabled((v) => !v)}
                className={`cursor-pointer rounded-full border px-3 py-1.5 font-mono text-[10px] transition-colors ${
                  autoScanEnabled
                    ? 'border-[#FFFFFF]/60 bg-[#27272A] text-[#FFFFFF]'
                    : 'border-[#FFFFFF]/30 bg-[#111214] text-[#E5E5E5]/70'
                }`}
              >
                {autoScanEnabled ? '✓ Tự chụp 1.5s: Bật' : 'Tự chụp 1.5s: Tắt'}
              </button>

              <button
                type="button"
                data-testid="camera-garment-scan-now-btn"
                disabled={!cameraReady || phase === 'burst_scanning'}
                onClick={() => void executeBurstScan()}
                className="flex-1 cursor-pointer rounded-full bg-[#FFFFFF] hover:bg-[#E5E5E5] px-5 py-2 text-xs font-semibold tracking-[0.08em] uppercase text-[#111111] shadow-md transition-all hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-50"
              >
                📷 Quét ngay
              </button>
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
