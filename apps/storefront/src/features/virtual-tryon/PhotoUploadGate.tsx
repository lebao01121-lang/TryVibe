'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { clamp } from '@atelier/contracts';
import {
  YAME_REAL_MENS_LOOKBOOK_PRESETS,
  type RealMensLookbookPresetAsset,
} from '@/features/outfit-studio/presets';
import { detectImageMimeFromFile } from '@/lib/image-binary-guard';
import { installMediaPipeConsoleGuard } from './lib/mediapipeConsoleGuard';
import {
  computeSha256Hex,
  hasFullBodyPoseLandmarks,
} from './vton/sessionPersonStore';
import type {
  NormalizedPoseLandmark,
  SessionPersonFrame,
} from './vton/types';

export interface PhotoUploadGateProps {
  privacyConsent: boolean;
  onPrivacyConsentChange: (checked: boolean) => void;
  fullBodyRequired?: boolean;
  retentionSeconds?: number;
  onFrameCaptured: (frame: SessionPersonFrame) => void;
}

const TARGET_WIDTH = 768 as const;
const TARGET_HEIGHT = 1024 as const;
const TARGET_ASPECT = TARGET_WIDTH / TARGET_HEIGHT; // 0.75 (3:4)
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB
const SESSION_TTL_MS = 15 * 60 * 1000; // 15 minutes

const LOCAL_MODEL_URL = '/models/pose_landmarker_lite.task';
const LOCAL_WASM_URL = '/models/wasm';

interface RawLandmark {
  x: number;
  y: number;
  z?: number;
  visibility?: number;
}

interface ImagePoseLandmarkerHandle {
  detect: (
    image: HTMLImageElement | HTMLCanvasElement | ImageBitmap,
  ) => { landmarks?: RawLandmark[][] };
  close?: () => void;
}

function buildHeuristic33Landmarks(): NormalizedPoseLandmark[] {
  const landmarks: NormalizedPoseLandmark[] = Array.from({ length: 33 }, () => ({
    x: 0.5,
    y: 0.5,
    z: 0,
    visibility: 0.2,
  }));

  landmarks[0] = { x: 0.5, y: 0.2, z: -0.05, visibility: 0.94 };
  landmarks[7] = { x: 0.43, y: 0.19, z: 0.02, visibility: 0.88 };
  landmarks[8] = { x: 0.57, y: 0.19, z: 0.02, visibility: 0.88 };
  landmarks[9] = { x: 0.475, y: 0.24, z: -0.04, visibility: 0.9 };
  landmarks[10] = { x: 0.525, y: 0.24, z: -0.04, visibility: 0.9 };
  landmarks[11] = { x: 0.34, y: 0.35, z: 0, visibility: 0.95 };
  landmarks[12] = { x: 0.66, y: 0.35, z: 0, visibility: 0.95 };
  landmarks[13] = { x: 0.27, y: 0.55, z: 0.01, visibility: 0.88 };
  landmarks[14] = { x: 0.73, y: 0.55, z: 0.01, visibility: 0.88 };
  landmarks[15] = { x: 0.28, y: 0.73, z: -0.02, visibility: 0.82 };
  landmarks[16] = { x: 0.72, y: 0.73, z: -0.02, visibility: 0.82 };
  landmarks[23] = { x: 0.39, y: 0.74, z: 0.01, visibility: 0.9 };
  landmarks[24] = { x: 0.61, y: 0.74, z: 0.01, visibility: 0.9 };

  return landmarks;
}

async function createImageLandmarkerSafe(): Promise<ImagePoseLandmarkerHandle | null> {
  if (typeof window === 'undefined') return null;
  installMediaPipeConsoleGuard();

  let timedOut = false;
  let timerId: number | null = null;

  const task = (async (): Promise<ImagePoseLandmarkerHandle | null> => {
    try {
      const vision = await import('@mediapipe/tasks-vision');
      const fileset = await vision.FilesetResolver.forVisionTasks(LOCAL_WASM_URL);
      if (timedOut) return null;

      for (const delegate of ['GPU', 'CPU'] as const) {
        try {
          const inst = await vision.PoseLandmarker.createFromOptions(fileset, {
            baseOptions: { modelAssetPath: LOCAL_MODEL_URL, delegate },
            runningMode: 'IMAGE',
            numPoses: 1,
            minPoseDetectionConfidence: 0.45,
            minPosePresenceConfidence: 0.45,
          });
          if (timedOut) {
            inst.close?.();
            return null;
          }
          return inst as unknown as ImagePoseLandmarkerHandle;
        } catch {
          // Retry with CPU delegate when GPU WebGL delegate is unavailable
        }
      }
      return null;
    } catch {
      return null;
    } finally {
      if (timerId !== null) window.clearTimeout(timerId);
    }
  })();

  const timeout = new Promise<null>((resolve) => {
    timerId = window.setTimeout(() => {
      timedOut = true;
      resolve(null);
    }, 4500);
  });

  return Promise.race([task, timeout]);
}

function loadImageElementFromFile(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => {
      URL.revokeObjectURL(objectUrl);
      if (img.naturalWidth < 64 || img.naturalHeight < 64) {
        reject(new Error('Kích thước ảnh quá nhỏ (tối thiểu 64×64px).'));
        return;
      }
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('Không thể đọc dữ liệu ảnh — tệp có thể đã bị hỏng.'));
    };
    img.src = objectUrl;
  });
}

function computeSmartPortraitCrop(
  srcW: number,
  srcH: number,
  rawLandmarks: RawLandmark[] | null,
  fullBodyRequired = false,
): { cropX: number; cropY: number; cropW: number; cropH: number } {
  const srcAspect = srcW / Math.max(1, srcH);
  let cropW: number;
  let cropH: number;

  if (srcAspect > TARGET_ASPECT) {
    cropH = srcH;
    cropW = Math.round(srcH * TARGET_ASPECT);
  } else {
    cropW = srcW;
    cropH = Math.round(srcW / TARGET_ASPECT);
  }

  let centerX = srcW * 0.5;
  let topY = Math.max(0, (srcH - cropH) * (fullBodyRequired ? 0.11 : 0.22));

  if (rawLandmarks && rawLandmarks.length >= 25) {
    const nose = rawLandmarks[0];
    const ls = rawLandmarks[11];
    const rs = rawLandmarks[12];
    const lh = rawLandmarks[23];
    const rh = rawLandmarks[24];
    const la = rawLandmarks[27];
    const ra = rawLandmarks[28];

    if (
      ls &&
      rs &&
      (ls.visibility ?? 0.9) >= 0.45 &&
      (rs.visibility ?? 0.9) >= 0.45
    ) {
      const shMidX = ((ls.x + rs.x) * 0.5) * srcW;
      const shMidY = ((ls.y + rs.y) * 0.5) * srcH;
      const shSpanPx = Math.hypot((ls.x - rs.x) * srcW, (ls.y - rs.y) * srcH);
      const hasAnkles =
        Boolean(la && ra) &&
        (la?.visibility ?? 0) >= 0.45 &&
        (ra?.visibility ?? 0) >= 0.45;

      // Never crop in tightly onto upper body when full-body framing is needed or ankles are present
      if (!fullBodyRequired && !hasAnkles && shSpanPx / Math.max(1, cropW) < 0.24) {
        const idealCropW = clamp(shSpanPx / 0.34, cropW * 0.52, cropW);
        const idealCropH = idealCropW / TARGET_ASPECT;
        if (idealCropW <= srcW && idealCropH <= srcH) {
          cropW = Math.round(idealCropW);
          cropH = Math.round(idealCropH);
        }
      }

      centerX = shMidX;
      const noseY =
        nose && (nose.visibility ?? 0.8) > 0.4
          ? nose.y * srcH
          : shMidY - shSpanPx * 0.55;
      const hipY =
        lh && rh && (lh.visibility ?? 0) > 0.45 && (rh.visibility ?? 0) > 0.45
          ? ((lh.y + rh.y) * 0.5) * srcH
          : shMidY + shSpanPx * 1.4;

      if (fullBodyRequired || hasAnkles) {
        topY = noseY - cropH * 0.11;
      } else {
        const idealTopFromNose = noseY - cropH * 0.19;
        const idealTopFromTorso = (shMidY + hipY) * 0.5 - cropH * 0.54;
        topY = idealTopFromNose * 0.65 + idealTopFromTorso * 0.35;
      }
    }
  }

  const cropX = clamp(
    Math.round(centerX - cropW * 0.5),
    0,
    Math.max(0, srcW - cropW),
  );
  const cropY = clamp(Math.round(topY), 0, Math.max(0, srcH - cropH));

  return { cropX, cropY, cropW, cropH };
}

function sampleAmbientRgb(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
): [number, number, number] {
  const sampleX = Math.floor(width * 0.25);
  const sampleY = Math.floor(height * 0.22);
  const sampleW = Math.max(16, Math.floor(width * 0.5));
  const sampleH = Math.max(16, Math.floor(height * 0.52));
  const data = ctx.getImageData(sampleX, sampleY, sampleW, sampleH).data;

  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  let count = 0;

  for (let i = 0; i < data.length; i += 64) {
    rSum += data[i] ?? 180;
    gSum += data[i + 1] ?? 170;
    bSum += data[i + 2] ?? 160;
    count += 1;
  }

  if (count === 0) return [192, 182, 170];
  return [
    Math.round(rSum / count),
    Math.round(gSum / count),
    Math.round(bSum / count),
  ];
}

/**
 * Quiet Luxury portrait upload gate for Generative VTON.
 * Enforces explicit 15-minute `privacyConsent`, validates real JPEG/PNG/WebP magic bytes <= 10MB,
 * strips EXIF on canvas re-encode to 768×1024 (3:4), and computes SHA-256 frameHash.
 */
export function PhotoUploadGate({
  privacyConsent,
  onPrivacyConsentChange,
  fullBodyRequired = false,
  retentionSeconds = 900,
  onFrameCaptured,
}: PhotoUploadGateProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const landmarkerRef = useRef<ImagePoseLandmarkerHandle | null>(null);
  const unmountedRef = useRef(false);

  const [dragActive, setDragActive] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const retentionMinutes = Math.max(1, Math.round(retentionSeconds / 60));

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      try {
        landmarkerRef.current?.close?.();
      } catch {
        // Ignore WASM close errors
      }
      landmarkerRef.current = null;
    };
  }, []);

  const processSelectedFile = useCallback(
    async (file: File) => {
      if (!privacyConsent) {
        setErrorMessage(
          `Vui lòng tích chọn đồng ý bảo mật ${retentionMinutes} phút trước khi tải ảnh lên Cổng AI Tạo Sinh.`,
        );
        return;
      }

      setErrorMessage(null);
      setProcessing(true);
      setStatusMessage('Đang kiểm tra định dạng ảnh (Magic Bytes)...');

      try {
        if (file.size <= 0) {
          throw new Error('Tệp ảnh rỗng — vui lòng chọn ảnh chân dung hợp lệ.');
        }
        if (file.size > MAX_UPLOAD_BYTES) {
          throw new Error(
            'Ảnh vượt quá giới hạn 10MB — vui lòng chọn ảnh dung lượng nhẹ hơn.',
          );
        }

        const realMime = await detectImageMimeFromFile(file);
        if (!realMime) {
          throw new Error(
            'Magic Bytes không hợp lệ — vui lòng tải lên ảnh JPEG, PNG hoặc WebP thực.',
          );
        }

        setStatusMessage('Đang giải mã ảnh & định vị khung dáng...');
        const img = await loadImageElementFromFile(file);
        if (unmountedRef.current) return;

        let rawLandmarks: RawLandmark[] | null = null;
        try {
          if (!landmarkerRef.current) {
            landmarkerRef.current = await createImageLandmarkerSafe();
          }
          if (landmarkerRef.current && !unmountedRef.current) {
            const res = landmarkerRef.current.detect(img);
            if (res?.landmarks?.[0] && res.landmarks[0].length >= 25) {
              rawLandmarks = res.landmarks[0];
            }
          }
        } catch {
          rawLandmarks = null;
        }

        if (unmountedRef.current) return;
        setStatusMessage('Đang chuẩn hóa khung 768×1024 & xóa EXIF...');

        const { cropX, cropY, cropW, cropH } = computeSmartPortraitCrop(
          img.naturalWidth,
          img.naturalHeight,
          rawLandmarks,
          fullBodyRequired,
        );

        const canvas = document.createElement('canvas');
        canvas.width = TARGET_WIDTH;
        canvas.height = TARGET_HEIGHT;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) {
          throw new Error('Trình duyệt không hỗ trợ dựng ảnh Canvas 2D.');
        }

        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.fillStyle = '#111214';
        ctx.fillRect(0, 0, TARGET_WIDTH, TARGET_HEIGHT);
        ctx.drawImage(
          img,
          cropX,
          cropY,
          cropW,
          cropH,
          0,
          0,
          TARGET_WIDTH,
          TARGET_HEIGHT,
        );

        const ambientRgb = sampleAmbientRgb(ctx, TARGET_WIDTH, TARGET_HEIGHT);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.92);
        const frameHash = await computeSha256Hex(dataUrl);

        if (unmountedRef.current) return;

        let poseLandmarks: NormalizedPoseLandmark[];
        if (rawLandmarks && rawLandmarks.length >= 25) {
          poseLandmarks = Array.from({ length: 33 }, (_, idx) => {
            const lm = rawLandmarks?.[idx];
            if (!lm) {
              return { x: 0.5, y: 0.5, z: 0, visibility: 0.1 };
            }
            return {
              x: clamp(
                (lm.x * img.naturalWidth - cropX) / Math.max(1, cropW),
                -0.15,
                1.15,
              ),
              y: clamp(
                (lm.y * img.naturalHeight - cropY) / Math.max(1, cropH),
                -0.15,
                1.15,
              ),
              z: Number.isFinite(lm.z) ? (lm.z as number) : 0,
              visibility: clamp(lm.visibility ?? 0.9, 0, 1),
            };
          });
        } else {
          poseLandmarks = buildHeuristic33Landmarks();
        }

        const now = Date.now();
        const cleanName = file.name
          .replace(/\.[^.]+$/, '')
          .replace(/[^\p{L}\p{N}\s_-]/gu, ' ')
          .trim()
          .slice(0, 40);

        const isFullBodyCaptured = hasFullBodyPoseLandmarks(poseLandmarks);

        const frame: SessionPersonFrame = {
          frameId: `upload-${now}-${frameHash.slice(0, 8)}`,
          frameHash,
          dataUrl,
          width: TARGET_WIDTH,
          height: TARGET_HEIGHT,
          source: 'upload',
          label: cleanName || 'Ảnh chân dung của bạn',
          poseLandmarks,
          isPoseGuessed: !rawLandmarks,
          ambientRgb,
          isFullBodyCaptured,
          capturedAt: now,
          expiresAt: now + SESSION_TTL_MS,
        };

        setProcessing(false);
        setStatusMessage(null);
        onFrameCaptured(frame);
      } catch (err) {
        if (unmountedRef.current) return;
        setProcessing(false);
        setStatusMessage(null);
        setErrorMessage(
          err instanceof Error
            ? err.message
            : 'Không thể xử lý ảnh tải lên — vui lòng thử ảnh khác.',
        );
      }
    },
    [fullBodyRequired, onFrameCaptured, privacyConsent, retentionMinutes],
  );

  const handleClipboardPasteItems = useCallback(
    (items: DataTransferItemList | null | undefined): boolean => {
      if (!items) return false;
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (item && item.kind === 'file' && item.type.startsWith('image/')) {
          const pastedFile = item.getAsFile();
          if (pastedFile) {
            void processSelectedFile(pastedFile);
            return true;
          }
        }
      }
      return false;
    },
    [processSelectedFile],
  );

  const handleSelectRealLookbookPreset = useCallback(
    async (preset: RealMensLookbookPresetAsset) => {
      if (!privacyConsent) {
        setErrorMessage(
          `Vui lòng tích chọn đồng ý bảo mật ${retentionMinutes} phút trước khi chọn mẫu Lookbook Nam.`,
        );
        return;
      }
      try {
        setErrorMessage(null);
        setProcessing(true);
        setStatusMessage(`Đang nạp mẫu ${preset.labelVi}...`);
        const res = await fetch(preset.frontImageUrl);
        if (!res.ok) throw new Error('Không thể tải ảnh mẫu Lookbook Nam.');
        const blob = await res.blob();
        const file = new File([blob], `${preset.labelVi}.webp`, {
          type: blob.type || 'image/webp',
        });
        await processSelectedFile(file);
      } catch (err) {
        setProcessing(false);
        setStatusMessage(null);
        setErrorMessage(
          err instanceof Error ? err.message : 'Không thể nạp ảnh mẫu Lookbook Nam.',
        );
      }
    },
    [privacyConsent, processSelectedFile, retentionMinutes],
  );

  // Allow direct Ctrl+V clipboard image paste whenever PhotoUploadGate is open
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onWindowPaste = (event: ClipboardEvent) => {
      const active = document.activeElement as HTMLElement | null;
      if (
        active &&
        (active.tagName === 'INPUT' ||
          active.tagName === 'TEXTAREA' ||
          active.isContentEditable)
      ) {
        return;
      }
      if (handleClipboardPasteItems(event.clipboardData?.items)) {
        event.preventDefault();
      }
    };
    window.addEventListener('paste', onWindowPaste);
    return () => window.removeEventListener('paste', onWindowPaste);
  }, [handleClipboardPasteItems]);

  return (
    <div
      data-testid="photo-upload-gate"
      tabIndex={0}
      onPaste={(event) => {
        if (handleClipboardPasteItems(event.clipboardData?.items)) {
          event.preventDefault();
        }
      }}
      className="flex h-full w-full flex-col items-center justify-center outline-none"
    >
      <div
        onDragEnter={(event) => {
          event.preventDefault();
          event.stopPropagation();
          setDragActive(true);
        }}
        onDragOver={(event) => {
          event.preventDefault();
          event.stopPropagation();
          setDragActive(true);
        }}
        onDragLeave={(event) => {
          event.preventDefault();
          event.stopPropagation();
          setDragActive(false);
        }}
        onDrop={(event) => {
          event.preventDefault();
          event.stopPropagation();
          setDragActive(false);
          const dropped = event.dataTransfer.files?.[0];
          if (dropped) {
            void processSelectedFile(dropped);
          }
        }}
        className={`relative flex aspect-[3/4] h-full max-h-full max-w-full flex-col items-center justify-between overflow-y-auto rounded-2xl border px-5 py-5 text-center text-[#FFFFFF] shadow-[0_24px_64px_-24px_rgba(0,0,0,0.85)] transition-colors ${
          dragActive
            ? 'border-[#FFFFFF] bg-[#27272A]/95'
            : 'border-dashed border-[#E5E5E3]/35 bg-[#18181B]/95'
        }`}
      >
        <input
          ref={inputRef}
          type="file"
          data-testid="tryon-photo-upload-input"
          accept="image/jpeg,image/png,image/webp"
          className="sr-only"
          onChange={(event) => {
            const picked = event.target.files?.[0];
            event.target.value = '';
            if (picked) {
              void processSelectedFile(picked);
            }
          }}
        />

        <span className="inline-flex items-center gap-1.5 rounded-full border border-[#E5E5E3]/25 bg-[#27272A] px-3 py-1 text-[10px] font-medium tracking-[0.16em] uppercase text-[#FFFFFF]">
          <span aria-hidden="true">🔒</span>
          <span>TỰ ĐỘNG XÓA ẢNH SAU {retentionMinutes} PHÚT</span>
        </span>

        <div className="my-auto flex w-full max-w-[332px] flex-col items-center py-2">
          <div className="flex h-14 w-14 items-center justify-center rounded-full border border-[#E5E5E3]/30 bg-[#27272A] text-2xl text-[#FFFFFF] shadow-inner">
            {processing ? (
              <span className="inline-block h-6 w-6 animate-spin rounded-full border-2 border-[#FFFFFF]/30 border-t-[#FFFFFF]" />
            ) : (
              <svg
                width="26"
                height="26"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M12 16V4" />
                <path d="m7 9 5-5 5 5" />
                <path d="M4 16v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
              </svg>
            )}
          </div>

          <h3 className="mt-3 font-editorial text-2xl font-medium text-[#FFFFFF]">
            {processing ? 'Đang xử lý ảnh chân dung' : 'Tải Ảnh Của Bạn'}
          </h3>

          <p className="mt-1 text-xs leading-relaxed text-[#E5E5E3]/75">
            {processing && statusMessage
              ? statusMessage
              : fullBodyRequired
                ? 'Kéo thả, dán Ctrl+V hoặc chọn ảnh toàn thân chính diện (rõ từ vai tới ống quần) để AI Tạo Sinh dựng trọn dáng Set phối / Quần Nam.'
                : 'Kéo thả ảnh chân dung, dán Ctrl+V hoặc chọn từ thiết bị. Hệ thống kiểm tra Magic Bytes, xóa EXIF và chuẩn hóa tỷ lệ 3:4.'}
          </p>

          {fullBodyRequired ? (
            <p
              data-testid="tryon-fullbody-framing-reminder"
              className="mt-2.5 w-full rounded-xl border border-[#E5E5E3]/25 bg-[#27272A]/85 px-3 py-1.5 text-left text-[10.5px] leading-snug text-[#E5E5E3]"
            >
              <strong className="text-[#FFFFFF]">Lưu ý toàn thân:</strong> Mẫu
              đang chọn là Set phối đồng bộ hoặc Quần Nam — nên dùng ảnh toàn thân để AI tạo
              sinh chuẩn phom.
            </p>
          ) : null}

          <label
            className={`mt-3 flex w-full cursor-pointer items-start gap-2.5 rounded-xl border p-2.5 text-left text-[10.5px] leading-snug transition-colors ${
              privacyConsent
                ? 'border-[#FFFFFF]/65 bg-[#27272A] text-[#FFFFFF]'
                : 'border-[#27272A] bg-[#111214]/90 text-[#E5E5E3]/85 hover:border-[#E5E5E3]/45'
            }`}
          >
            <input
              type="checkbox"
              data-testid="tryon-upload-privacy-checkbox"
              checked={privacyConsent}
              onChange={(event) => {
                onPrivacyConsentChange(event.target.checked);
                if (event.target.checked) setErrorMessage(null);
              }}
              className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer accent-[#FFFFFF]"
            />
            <span>
              Tôi đồng ý gửi ảnh qua{' '}
              <strong className="text-[#FFFFFF]">Cổng AI Tạo Sinh</strong> và
              xác nhận ảnh được xóa sạch EXIF, tự hủy sau{' '}
              <strong className="text-[#FFFFFF]">
                {retentionMinutes} phút
              </strong>
              .
            </span>
          </label>

          <button
            type="button"
            disabled={processing || !privacyConsent}
            data-testid="tryon-photo-upload-btn"
            onClick={() => inputRef.current?.click()}
            className="mt-3.5 w-full cursor-pointer rounded-full bg-[#FFFFFF] px-5 py-2.5 text-xs font-semibold tracking-[0.14em] uppercase text-[#111111] shadow-sm transition-all hover:bg-[#E5E5E3] disabled:cursor-not-allowed disabled:opacity-45"
          >
            {processing
              ? 'Đang phân tích...'
              : privacyConsent
                ? 'Chọn ảnh từ thiết bị'
                : 'Tích đồng ý bảo mật để chọn ảnh'}
          </button>

          <p className="mt-2 text-[10px] tracking-[0.1em] text-[#E5E5E3]/65">
            Hỗ trợ JPEG · PNG · WebP · Tối đa 10MB
          </p>

          {errorMessage ? (
            <div
              data-testid="tryon-photo-upload-error"
              role="alert"
              className="mt-2.5 w-full rounded-xl border border-[#C81E1E]/60 bg-[#C81E1E]/18 px-3 py-2 text-[11px] leading-snug text-[#FFFFFF]"
            >
              {errorMessage}
            </div>
          ) : null}
        </div>

        <div className="w-full space-y-2">
          <div
            data-testid="tryon-real-lookbook-quick-picks"
            className="rounded-xl border border-[#27272A] bg-[#111214]/90 p-2 text-left"
          >
            <p className="mb-1.5 text-[9.5px] font-medium uppercase tracking-[0.12em] text-[#E5E5E3]/75">
              Hoặc thử nhanh trên 4 mẫu Lookbook Nam thực tế
            </p>
            <div className="grid grid-cols-4 gap-1.5">
              {YAME_REAL_MENS_LOOKBOOK_PRESETS.map((preset) => (
                <button
                  key={preset.code}
                  type="button"
                  disabled={processing}
                  onClick={() => void handleSelectRealLookbookPreset(preset)}
                  title={`Chọn mẫu ${preset.labelVi}`}
                  className="group flex cursor-pointer flex-col overflow-hidden rounded-lg border border-[#27272A] bg-[#18181B] text-left transition-colors hover:border-[#FFFFFF] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <span className="block aspect-[3/4] w-full overflow-hidden bg-[#27272A]">
                    <img
                      src={preset.thumbnailUrl}
                      alt={preset.labelVi}
                      loading="lazy"
                      className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-105"
                    />
                  </span>
                  <span className="block truncate px-1 py-0.5 text-center text-[8.5px] font-medium text-[#E5E5E3]">
                    {preset.labelVi}
                  </span>
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-3 gap-1.5 rounded-xl border border-[#27272A] bg-[#111214]/85 p-2 text-[10px] text-[#E5E5E3]/80">
            <span>Chụp chính diện</span>
            <span>{fullBodyRequired ? 'Rõ toàn thân' : 'Rõ hai vai & eo'}</span>
            <span>Ánh sáng đều</span>
          </div>
        </div>
      </div>
    </div>
  );
}
