'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { clamp, type TryOnCapabilitiesDTO } from '@atelier/contracts';
import { AnywearSilhouetteGate } from './AnywearSilhouetteGate';
import {
  createVideoPoseLandmarkerSafe,
  type LightweightPoseHandle,
  type RawMediaPipeLandmark,
} from './lib/poseLandmarkerLoader';
import { PrivacyConsentGate } from './PrivacyConsentGate';
import {
  computeSha256Hex,
  hasFullBodyPoseLandmarks,
} from './vton/sessionPersonStore';
import type {
  NormalizedPoseLandmark,
  SessionPersonFrame,
} from './vton/types';

export interface SmartMirrorGarmentPreview {
  productId: string;
  name: string;
  imageUrl: string;
  colorName?: string;
}

export interface SmartMirrorCameraProps {
  selectedGarments: SmartMirrorGarmentPreview[];
  privacyConsent: boolean;
  onPrivacyConsentChange: (checked: boolean) => void;
  fullBodyRequired?: boolean;
  capabilities?: TryOnCapabilitiesDTO | null;
  onFrameCaptured: (frame: SessionPersonFrame) => void;
  onFallbackToUpload: () => void;
  onCameraActiveChange?: (active: boolean) => void;
}

const TARGET_WIDTH = 768 as const;
const TARGET_HEIGHT = 1024 as const;
const TARGET_ASPECT = TARGET_WIDTH / TARGET_HEIGHT; // 0.75 (3:4)
const SESSION_TTL_MS = 15 * 60 * 1000;

const DETECT_INTERVAL_MS = 100;
const STABILITY_HOLD_MS = 650;
const MAX_JITTER_RATIO = 0.018;

// Real-time 160x214 portrait scan quality thresholds
const PROBE_WIDTH = 160;
const PROBE_HEIGHT = 214;
const MIN_LUMINANCE = 45;
const MIN_LAPLACIAN_VARIANCE = 135;
const MAX_HAZE_P5 = 45;
const MIN_CONTRAST_STD = 40;
const MAX_CEILING_BLOWOUT_RATIO = 0.22;
const BLOWOUT_LUMA_THRESHOLD = 245;
const MAX_SHOULDER_TILT_DEG = 10;

const DARK_QUALITY_HINT =
  'Ánh sáng hơi tối — hãy hướng mặt về phía nguồn sáng để AI lên màu vải chuẩn nhất';
const BLUR_QUALITY_HINT =
  'Ảnh hơi mờ · Giữ đứng yên / lau nhẹ ống kính';
const HAZE_QUALITY_HINT =
  'Ngược sáng / mờ sương · Tránh đèn trần chiếu thẳng camera';
const FULL_BODY_ANKLE_HINT =
  'Quần dài / Set phối cần thấy toàn thân đến mắt cá · Lùi thêm 1–1.5m';

type MirrorPhase = 'consent' | 'starting' | 'live' | 'error';
type GuideTone = 'neutral' | 'amber' | 'gold';

interface FrameQualityMetrics {
  centerLuminance: number;
  laplacianVariance: number;
  p5: number;
  contrastStd: number;
  ceilingBlowoutRatio: number;
  isTooDark: boolean;
  isBlurry: boolean;
  isHazyOrBacklit: boolean;
  qualityScore: number;
  warningMessage: string | null;
}

interface GateEvaluation {
  allPassed: boolean;
  isTooClose?: boolean;
  tone: GuideTone;
  hint: string;
  qualityWarning?: string | null;
  framingWarning?: string | null;
  shoulderMidX?: number;
  shoulderMidY?: number;
  shoulderWidthRatio?: number;
}

function stopStreamTracks(stream: MediaStream | null): void {
  if (!stream || typeof stream.getTracks !== 'function') return;
  stream.getTracks().forEach((track) => {
    try {
      track.stop();
    } catch {
      // Ignore already stopped hardware tracks
    }
  });
}

function buildFallback33Landmarks(): NormalizedPoseLandmark[] {
  const landmarks: NormalizedPoseLandmark[] = Array.from({ length: 33 }, () => ({
    x: 0.5,
    y: 0.5,
    z: 0,
    visibility: 0.2,
  }));

  landmarks[0] = { x: 0.5, y: 0.21, z: -0.05, visibility: 0.94 };
  landmarks[7] = { x: 0.43, y: 0.2, z: 0.02, visibility: 0.88 };
  landmarks[8] = { x: 0.57, y: 0.2, z: 0.02, visibility: 0.88 };
  landmarks[9] = { x: 0.475, y: 0.25, z: -0.04, visibility: 0.9 };
  landmarks[10] = { x: 0.525, y: 0.25, z: -0.04, visibility: 0.9 };
  landmarks[11] = { x: 0.33, y: 0.37, z: 0, visibility: 0.95 };
  landmarks[12] = { x: 0.67, y: 0.37, z: 0, visibility: 0.95 };
  landmarks[13] = { x: 0.27, y: 0.56, z: 0.01, visibility: 0.88 };
  landmarks[14] = { x: 0.73, y: 0.56, z: 0.01, visibility: 0.88 };
  landmarks[15] = { x: 0.28, y: 0.74, z: -0.02, visibility: 0.82 };
  landmarks[16] = { x: 0.72, y: 0.74, z: -0.02, visibility: 0.82 };
  landmarks[23] = { x: 0.39, y: 0.75, z: 0.01, visibility: 0.9 };
  landmarks[24] = { x: 0.61, y: 0.75, z: 0.01, visibility: 0.9 };

  return landmarks;
}

function computeProbeCrop(srcW: number, srcH: number) {
  const srcAspect = srcW / Math.max(1, srcH);
  const cropH =
    srcAspect > TARGET_ASPECT ? srcH : Math.round(srcW / TARGET_ASPECT);
  const cropW =
    srcAspect > TARGET_ASPECT ? Math.round(srcH * TARGET_ASPECT) : srcW;
  const cropX = Math.max(0, Math.round((srcW - cropW) * 0.5));
  const cropY = Math.max(0, Math.round((srcH - cropH) * 0.5));
  return { cropX, cropY, cropW, cropH };
}

function mapProbeLandmarksToVideoSpace(
  probeLandmarks: ReadonlyArray<RawMediaPipeLandmark>,
  srcW: number,
  srcH: number,
): RawMediaPipeLandmark[] {
  const { cropX, cropY, cropW, cropH } = computeProbeCrop(srcW, srcH);
  const safeW = Math.max(1, srcW);
  const safeH = Math.max(1, srcH);
  const zScale = cropW / safeW;
  return probeLandmarks.map((lm) => ({
    x: (cropX + lm.x * cropW) / safeW,
    y: (cropY + lm.y * cropH) / safeH,
    z: typeof lm.z === 'number' ? lm.z * zScale : undefined,
    visibility: lm.visibility,
  }));
}

function projectRawToMirrored3x4(
  rawX: number,
  rawY: number,
  videoW: number,
  videoH: number,
): { x: number; y: number } {
  const srcAspect = videoW / Math.max(1, videoH);
  let vx = rawX;
  let vy = rawY;

  if (srcAspect > TARGET_ASPECT) {
    const visibleFrac = TARGET_ASPECT / srcAspect;
    const offset = (1 - visibleFrac) * 0.5;
    vx = (rawX - offset) / visibleFrac;
  } else if (srcAspect < TARGET_ASPECT) {
    const visibleFrac = srcAspect / TARGET_ASPECT;
    const offset = (1 - visibleFrac) * 0.5;
    vy = (rawY - offset) / visibleFrac;
  }

  return { x: 1 - vx, y: vy };
}

function createDefaultQualityMetrics(): FrameQualityMetrics {
  return {
    centerLuminance: 120,
    laplacianVariance: 240,
    p5: 18,
    contrastStd: 56,
    ceilingBlowoutRatio: 0.04,
    isTooDark: false,
    isBlurry: false,
    isHazyOrBacklit: false,
    qualityScore: 90,
    warningMessage: null,
  };
}

function measureFrameQuality(
  video: HTMLVideoElement,
  probeCanvas: HTMLCanvasElement,
  grayBuffer: Float32Array,
  histogram: Uint32Array,
): FrameQualityMetrics {
  const ctx = probeCanvas.getContext('2d', { willReadFrequently: true });
  if (!ctx || video.videoWidth <= 0 || video.videoHeight <= 0) {
    return createDefaultQualityMetrics();
  }

  const srcW = video.videoWidth;
  const srcH = video.videoHeight;
  // Sample the exact 3:4 portrait center slice so sharpness & haze match captured framing
  const { cropX, cropY, cropW, cropH } = computeProbeCrop(srcW, srcH);

  const w = probeCanvas.width;
  const h = probeCanvas.height;
  ctx.drawImage(video, cropX, cropY, cropW, cropH, 0, 0, w, h);

  const data = ctx.getImageData(0, 0, w, h).data;
  const totalPixels = w * h;
  histogram.fill(0);

  const cxMin = Math.floor(w * 0.22);
  const cxMax = Math.floor(w * 0.78);
  const cyMin = Math.floor(h * 0.18);
  const cyMax = Math.floor(h * 0.8);
  const ceilingEndY = Math.floor(h * 0.3);

  let fullSum = 0;
  let fullSqSum = 0;
  let centerLumSum = 0;
  let centerCount = 0;
  let upperBlowoutCount = 0;
  let upperCount = 0;
  let fullBlowoutCount = 0;

  for (let y = 0; y < h; y += 1) {
    const rowOffset = y * w;
    for (let x = 0; x < w; x += 1) {
      const idx = rowOffset + x;
      const p = idx * 4;
      const lum =
        0.299 * (data[p] ?? 0) +
        0.587 * (data[p + 1] ?? 0) +
        0.114 * (data[p + 2] ?? 0);
      grayBuffer[idx] = lum;

      const bin = clamp(Math.round(lum), 0, 255);
      histogram[bin] = (histogram[bin] ?? 0) + 1;
      fullSum += lum;
      fullSqSum += lum * lum;

      const isBlownOut = lum > BLOWOUT_LUMA_THRESHOLD;
      if (isBlownOut) {
        fullBlowoutCount += 1;
      }
      if (y < ceilingEndY) {
        upperCount += 1;
        if (isBlownOut) {
          upperBlowoutCount += 1;
        }
      }

      if (x >= cxMin && x < cxMax && y >= cyMin && y < cyMax) {
        centerLumSum += lum;
        centerCount += 1;
      }
    }
  }

  const centerLuminance = centerCount > 0 ? centerLumSum / centerCount : 120;
  const fullMean = totalPixels > 0 ? fullSum / totalPixels : 120;
  const contrastStd =
    totalPixels > 0
      ? Math.sqrt(Math.max(0, fullSqSum / totalPixels - fullMean * fullMean))
      : 55;

  // 5th percentile luminance (detects milky black-floor lift from haze / glare)
  const p5Target = Math.max(1, Math.floor(totalPixels * 0.05));
  let cumulative = 0;
  let p5 = 0;
  for (let bin = 0; bin < 256; bin += 1) {
    cumulative += histogram[bin] ?? 0;
    if (cumulative >= p5Target) {
      p5 = bin;
      break;
    }
  }

  const ceilingBlowoutRatio = Math.max(
    upperCount > 0 ? upperBlowoutCount / upperCount : 0,
    totalPixels > 0 ? fullBlowoutCount / totalPixels : 0,
  );

  // Discrete 4-neighbor Laplacian variance on central face & upper-body ROI
  const roiX0 = Math.max(1, Math.floor(w * 0.24));
  const roiX1 = Math.min(w - 2, Math.floor(w * 0.76));
  const roiY0 = Math.max(1, Math.floor(h * 0.08));
  const roiY1 = Math.min(h - 2, Math.floor(h * 0.56));

  let lapSum = 0;
  let lapSqSum = 0;
  let lapCount = 0;

  for (let y = roiY0; y <= roiY1; y += 1) {
    const row = y * w;
    for (let x = roiX0; x <= roiX1; x += 1) {
      const idx = row + x;
      const lap =
        (grayBuffer[idx - w] ?? 0) +
        (grayBuffer[idx + w] ?? 0) +
        (grayBuffer[idx - 1] ?? 0) +
        (grayBuffer[idx + 1] ?? 0) -
        4 * (grayBuffer[idx] ?? 0);
      lapSum += lap;
      lapSqSum += lap * lap;
      lapCount += 1;
    }
  }

  const lapMean = lapCount > 0 ? lapSum / lapCount : 0;
  const laplacianVariance =
    lapCount > 0 ? Math.max(0, lapSqSum / lapCount - lapMean * lapMean) : 240;

  const isTooDark = centerLuminance < MIN_LUMINANCE;
  const isHazyOrBacklit =
    p5 > MAX_HAZE_P5 ||
    contrastStd < MIN_CONTRAST_STD ||
    ceilingBlowoutRatio > MAX_CEILING_BLOWOUT_RATIO;
  const isBlurry = laplacianVariance < MIN_LAPLACIAN_VARIANCE;

  const sharpnessPts = clamp((laplacianVariance / 300) * 45, 0, 45);
  const contrastPts =
    clamp((contrastStd / 62) * 20, 0, 20) +
    clamp((1 - Math.max(0, p5 - 12) / 55) * 10, 0, 10) +
    clamp((1 - ceilingBlowoutRatio / 0.32) * 10, 0, 10);
  const exposurePts = isTooDark
    ? clamp((centerLuminance / MIN_LUMINANCE) * 10, 0, 10)
    : centerLuminance > 215
      ? clamp((1 - (centerLuminance - 215) / 50) * 15, 4, 15)
      : 15;
  const qualityScore = Math.round(
    clamp(sharpnessPts + contrastPts + exposurePts, 0, 100),
  );

  const warningMessage = isTooDark
    ? DARK_QUALITY_HINT
    : isHazyOrBacklit
      ? HAZE_QUALITY_HINT
      : isBlurry
        ? BLUR_QUALITY_HINT
        : null;

  return {
    centerLuminance,
    laplacianVariance,
    p5,
    contrastStd,
    ceilingBlowoutRatio,
    isTooDark,
    isBlurry,
    isHazyOrBacklit,
    qualityScore,
    warningMessage,
  };
}

function evaluatePoseGates(
  rawLandmarks: RawMediaPipeLandmark[] | undefined,
  videoW: number,
  videoH: number,
  quality: FrameQualityMetrics,
  fullBodyRequired: boolean,
): GateEvaluation {
  if (quality.isTooDark) {
    return {
      allPassed: false,
      tone: 'amber',
      hint: DARK_QUALITY_HINT,
      qualityWarning: DARK_QUALITY_HINT,
    };
  }

  if (!rawLandmarks || rawLandmarks.length < 25) {
    return {
      allPassed: false,
      tone: quality.warningMessage ? 'amber' : 'neutral',
      hint:
        quality.warningMessage ??
        (fullBodyRequired
          ? FULL_BODY_ANKLE_HINT
          : 'Đứng chính diện vào giữa khung dáng để hiện rõ đầu, hai vai và phần eo'),
      qualityWarning: quality.warningMessage,
    };
  }

  const nose = rawLandmarks[0];
  const ls = rawLandmarks[11];
  const rs = rawLandmarks[12];
  const le = rawLandmarks[13];
  const re = rawLandmarks[14];
  const lw = rawLandmarks[15];
  const rw = rawLandmarks[16];
  const lh = rawLandmarks[23];
  const rh = rawLandmarks[24];
  const lk = rawLandmarks[25];
  const rk = rawLandmarks[26];
  const la = rawLandmarks[27];
  const ra = rawLandmarks[28];

  const coreVisible =
    Boolean(nose && ls && rs) &&
    (nose?.visibility ?? 0) >= 0.72 &&
    (ls?.visibility ?? 0) >= 0.72 &&
    (rs?.visibility ?? 0) >= 0.72;

  if (!coreVisible || !nose || !ls || !rs) {
    return {
      allPassed: false,
      isTooClose: true,
      tone: 'amber',
      hint: fullBodyRequired
        ? FULL_BODY_ANKLE_HINT
        : 'Bạn đang đứng hơi gần camera — hãy lùi nhẹ ra khoảng 80cm–1m để lấy trọn hai vai & dáng lưng',
      framingWarning: fullBodyRequired ? FULL_BODY_ANKLE_HINT : null,
      qualityWarning: quality.warningMessage,
    };
  }

  const pLs = projectRawToMirrored3x4(ls.x, ls.y, videoW, videoH);
  const pRs = projectRawToMirrored3x4(rs.x, rs.y, videoW, videoH);
  const pNose = projectRawToMirrored3x4(nose.x, nose.y, videoW, videoH);

  const leftX = Math.min(pLs.x, pRs.x);
  const rightX = Math.max(pLs.x, pRs.x);
  const leftY = pLs.x <= pRs.x ? pLs.y : pRs.y;
  const rightY = pLs.x <= pRs.x ? pRs.y : pLs.y;

  const shoulderWidthRatio = Math.hypot(
    rightX - leftX,
    (rightY - leftY) * (4 / 3),
  );
  const shoulderMidX = (leftX + rightX) * 0.5;
  const shoulderMidY = (leftY + rightY) * 0.5;

  const elbowsVisible =
    Boolean(le && re) &&
    (le?.visibility ?? 0) >= 0.5 &&
    (re?.visibility ?? 0) >= 0.5 &&
    projectRawToMirrored3x4(le!.x, le!.y, videoW, videoH).y <= 0.98 &&
    projectRawToMirrored3x4(re!.x, re!.y, videoW, videoH).y <= 0.98;

  const hipsVisible =
    Boolean(lh && rh) &&
    (lh?.visibility ?? 0) >= 0.45 &&
    (rh?.visibility ?? 0) >= 0.45 &&
    projectRawToMirrored3x4(lh!.x, lh!.y, videoW, videoH).y <= 0.98 &&
    projectRawToMirrored3x4(rh!.x, rh!.y, videoW, videoH).y <= 0.98;

  // Strict Full-Body Ankle/Knee Gate for OVERALL / LOWER Men's garments
  if (fullBodyRequired) {
    const pLk = lk ? projectRawToMirrored3x4(lk.x, lk.y, videoW, videoH) : null;
    const pRk = rk ? projectRawToMirrored3x4(rk.x, rk.y, videoW, videoH) : null;
    const pLa = la ? projectRawToMirrored3x4(la.x, la.y, videoW, videoH) : null;
    const pRa = ra ? projectRawToMirrored3x4(ra.x, ra.y, videoW, videoH) : null;

    const kneesVisible =
      Boolean(lk && rk && pLk && pRk) &&
      (lk?.visibility ?? 0) >= 0.45 &&
      (rk?.visibility ?? 0) >= 0.45 &&
      pLk!.y >= 0.35 &&
      pRk!.y >= 0.35 &&
      pLk!.y <= 0.96 &&
      pRk!.y <= 0.96;

    const maxAnkleY = pLa && pRa ? Math.max(pLa.y, pRa.y) : 1.5;
    const minAnkleY = pLa && pRa ? Math.min(pLa.y, pRa.y) : -1;
    const maxKneeY = pLk && pRk ? Math.max(pLk.y, pRk.y) : 1.5;

    const anklesVisible =
      Boolean(la && ra && pLa && pRa) &&
      (la?.visibility ?? 0) >= 0.45 &&
      (ra?.visibility ?? 0) >= 0.45 &&
      maxAnkleY <= 0.97 &&
      minAnkleY > maxKneeY * 0.98;

    const fullBodyPassed =
      hipsVisible &&
      kneesVisible &&
      anklesVisible &&
      pNose.y >= 0.05 &&
      shoulderWidthRatio <= 0.36;

    if (!fullBodyPassed) {
      return {
        allPassed: false,
        isTooClose: true,
        tone: 'amber',
        hint: FULL_BODY_ANKLE_HINT,
        framingWarning: FULL_BODY_ANKLE_HINT,
        qualityWarning: quality.warningMessage,
        shoulderMidX,
        shoulderMidY,
        shoulderWidthRatio,
      };
    }
  }

  if (
    shoulderWidthRatio > 0.52 ||
    (!elbowsVisible && !hipsVisible) ||
    leftX < 0.04 ||
    rightX > 0.96
  ) {
    return {
      allPassed: false,
      isTooClose: true,
      tone: 'amber',
      hint: 'Bạn đang đứng hơi gần camera — hãy lùi nhẹ ra khoảng 80cm–1m để lấy trọn hai vai & dáng lưng',
      qualityWarning: quality.warningMessage,
      shoulderMidX,
      shoulderMidY,
      shoulderWidthRatio,
    };
  }

  if (shoulderWidthRatio < 0.14) {
    return {
      allPassed: false,
      tone: 'amber',
      hint: 'Hãy tiến lại gần hơn một chút để AI nhận rõ chi tiết dáng người',
      qualityWarning: quality.warningMessage,
      shoulderMidX,
      shoulderMidY,
      shoulderWidthRatio,
    };
  }

  if (!fullBodyRequired && shoulderWidthRatio < 0.22) {
    return {
      allPassed: false,
      tone: 'amber',
      hint: 'Hãy tiến thêm một bước nhỏ để hai vai khớp khung dáng',
      qualityWarning: quality.warningMessage,
      shoulderMidX,
      shoulderMidY,
      shoulderWidthRatio,
    };
  }

  const dxPx = Math.max(0.01, (rightX - leftX) * TARGET_WIDTH);
  const dyPx = (rightY - leftY) * TARGET_HEIGHT;
  const tiltDeg = Math.abs((Math.atan2(dyPx, dxPx) * 180) / Math.PI);

  if (tiltDeg > MAX_SHOULDER_TILT_DEG) {
    return {
      allPassed: false,
      tone: 'amber',
      hint: 'Hãy giữ thẳng hai vai cân bằng trong khung dáng',
      qualityWarning: quality.warningMessage,
      shoulderMidX,
      shoulderMidY,
      shoulderWidthRatio,
    };
  }

  const chestTopY = pNose.y + (shoulderMidY - pNose.y) * 0.45;
  const chestBottomY = shoulderMidY + shoulderWidthRatio * 0.9;
  const chestMinX = leftX + (rightX - leftX) * 0.12;
  const chestMaxX = rightX - (rightX - leftX) * 0.12;

  for (const wrist of [lw, rw]) {
    if (!wrist || (wrist.visibility ?? 0) < 0.55) continue;
    const pw = projectRawToMirrored3x4(wrist.x, wrist.y, videoW, videoH);
    if (
      pw.x >= chestMinX &&
      pw.x <= chestMaxX &&
      pw.y >= chestTopY &&
      pw.y <= chestBottomY
    ) {
      return {
        allPassed: false,
        tone: 'amber',
        hint: 'Vui lòng hạ tay khỏi vùng cổ và ngực để AI Tạo Sinh dựng dáng vải chuẩn xác',
        qualityWarning: quality.warningMessage,
        shoulderMidX,
        shoulderMidY,
        shoulderWidthRatio,
      };
    }
  }

  // Real-time Haze / Backlit Glare & Sharpness Gate (never auto-capture blurry/backlit frames!)
  if (quality.isHazyOrBacklit) {
    return {
      allPassed: false,
      tone: 'amber',
      hint: HAZE_QUALITY_HINT,
      qualityWarning: HAZE_QUALITY_HINT,
      shoulderMidX,
      shoulderMidY,
      shoulderWidthRatio,
    };
  }

  if (quality.isBlurry) {
    return {
      allPassed: false,
      tone: 'amber',
      hint: BLUR_QUALITY_HINT,
      qualityWarning: BLUR_QUALITY_HINT,
      shoulderMidX,
      shoulderMidY,
      shoulderWidthRatio,
    };
  }

  return {
    allPassed: true,
    tone: 'gold',
    hint: 'Giữ nguyên tư thế trong giây lát...',
    qualityWarning: null,
    framingWarning: null,
    shoulderMidX,
    shoulderMidY,
    shoulderWidthRatio,
  };
}

function sampleCapturedAmbientRgb(
  ctx: CanvasRenderingContext2D,
): [number, number, number] {
  const sx = Math.floor(TARGET_WIDTH * 0.25);
  const sy = Math.floor(TARGET_HEIGHT * 0.24);
  const sw = Math.floor(TARGET_WIDTH * 0.5);
  const sh = Math.floor(TARGET_HEIGHT * 0.5);
  const data = ctx.getImageData(sx, sy, sw, sh).data;

  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  let count = 0;
  for (let i = 0; i < data.length; i += 64) {
    rSum += data[i] ?? 185;
    gSum += data[i + 1] ?? 176;
    bSum += data[i + 2] ?? 165;
    count += 1;
  }
  if (count === 0) return [192, 182, 170];
  return [
    Math.round(rSum / count),
    Math.round(gSum / count),
    Math.round(bSum / count),
  ];
}

function SelectedGarmentPip({
  garments,
}: {
  garments: SmartMirrorGarmentPreview[];
}) {
  const primary = garments[0] ?? null;
  const secondary = garments[1] ?? null;
  const extraCount = Math.max(0, garments.length - 1);

  return (
    <div
      data-testid="selected-garment-pip"
      aria-label={
        primary
          ? `Trang phục đang chọn thử: ${primary.name}`
          : 'Trang phục đang chọn thử'
      }
      className="pointer-events-none absolute top-3 right-3 z-20 flex flex-col items-end"
    >
      <div className="relative h-[100px] w-[76px]">
        {secondary ? (
          <div className="absolute top-1 -left-2 h-[92px] w-[68px] -rotate-6 overflow-hidden rounded-xl border border-[#FFFFFF]/35 bg-[#111214]/85 shadow-lg">
            <img
              src={secondary.imageUrl}
              alt={secondary.name}
              className="h-full w-full object-cover opacity-80"
            />
          </div>
        ) : null}

        <div className="relative h-[100px] w-[76px] overflow-hidden rounded-xl border border-[#FFFFFF]/55 bg-[#111214]/82 shadow-[0_12px_30px_-8px_rgba(0,0,0,0.85)] backdrop-blur-md">
          {primary ? (
            <>
              <img
                src={primary.imageUrl}
                alt={primary.name}
                className="h-full w-full object-cover"
              />
              <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-[#111214]/96 via-[#111214]/70 to-transparent px-1.5 pt-4 pb-1">
                <p className="truncate text-[8px] font-medium leading-tight text-[#FFFFFF]">
                  {primary.name}
                </p>
                {primary.colorName ? (
                  <p className="truncate text-[7px] text-[#FFFFFF]">
                    {primary.colorName}
                  </p>
                ) : null}
              </div>
            </>
          ) : (
            <div className="flex h-full w-full flex-col items-center justify-center px-1.5 text-center">
              <span className="font-editorial text-sm text-[#FFFFFF]">✦</span>
              <span className="mt-1 text-[8px] leading-tight text-[#FFFFFF]/70">
                Chọn trang phục
              </span>
            </div>
          )}

          {extraCount > 0 ? (
            <span className="absolute top-1 right-1 rounded-full border border-[#FFFFFF]/70 bg-[#111214]/92 px-1.5 py-0.5 font-mono text-[8px] font-semibold text-[#FFFFFF]">
              +{extraCount}
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/**
 * Clean Generative-Ready Smart Mirror Camera.
 * Renders ONLY the crisp, unobstructed real webcam video feed + subtle Atelier framing/distance
 * alignment guide (NEVER any 2D/3D garment sticker/mesh overlaid on top of live webcam video).
 * Requires explicit 15-minute `privacyConsent`, adapts silhouette & distance guidance for
 * `OVERALL`/`LOWER` full-body garments, and immediately stops hardware webcam tracks on capture/close.
 */
export function SmartMirrorCamera({
  selectedGarments,
  privacyConsent,
  onPrivacyConsentChange,
  fullBodyRequired = false,
  capabilities,
  onFrameCaptured,
  onFallbackToUpload,
  onCameraActiveChange,
}: SmartMirrorCameraProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const landmarkerRef = useRef<LightweightPoseHandle | null>(null);
  const probeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const probeGrayRef = useRef<Float32Array | null>(null);
  const probeHistRef = useRef<Uint32Array | null>(null);
  const latestQualityRef = useRef<FrameQualityMetrics | null>(null);
  const rafIdRef = useRef<number>(0);
  const countdownTimerRef = useRef<number | null>(null);
  const unmountedRef = useRef(false);
  const capturingRef = useRef(false);
  const fullBodyRequiredRef = useRef(fullBodyRequired);
  fullBodyRequiredRef.current = fullBodyRequired;

  const lastDetectMsRef = useRef<number>(0);
  const lastDetectTsRef = useRef<number>(0);
  const lastVideoTimeRef = useRef<number>(-1);
  const latestLandmarksRef = useRef<RawMediaPipeLandmark[] | null>(null);
  const stableStartMsRef = useRef<number | null>(null);
  const anchorPosRef = useRef<{ x: number; y: number; w: number } | null>(null);
  const countdownActiveRef = useRef<boolean>(false);

  const onFrameCapturedRef = useRef(onFrameCaptured);
  onFrameCapturedRef.current = onFrameCaptured;
  const onCameraActiveChangeRef = useRef(onCameraActiveChange);
  onCameraActiveChangeRef.current = onCameraActiveChange;

  const initialHint = fullBodyRequired
    ? FULL_BODY_ANKLE_HINT
    : 'Đứng chính diện vào giữa khung dáng để hiện rõ hai vai và phần eo';
  const [phase, setPhase] = useState<MirrorPhase>('consent');
  const [videoReady, setVideoReady] = useState(false);
  const [errorReason, setErrorReason] = useState<string | null>(null);
  const [guideTone, setGuideTone] = useState<GuideTone>('neutral');
  const [guideHint, setGuideHint] = useState<string>(initialHint);
  const [poseLocked, setPoseLocked] = useState(false);
  const [isTooClose, setIsTooClose] = useState(false);
  const [gatePassed, setGatePassed] = useState(false);
  const [qualityWarning, setQualityWarning] = useState<string | null>(null);
  const [framingWarning, setFramingWarning] = useState<string | null>(null);
  const [isHazyOrBacklit, setIsHazyOrBacklit] = useState(false);
  const [showBacklitConfirm, setShowBacklitConfirm] = useState(false);
  const [countdownValue, setCountdownValue] = useState<number | null>(null);
  const [capturing, setCapturing] = useState(false);

  // Ref snapshot guards per-frame React state updates so identical frames cause 0 re-renders
  const uiRef = useRef({
    guideTone: 'neutral' as GuideTone,
    guideHint: initialHint,
    poseLocked: false,
    isTooClose: false,
    gatePassed: false,
    qualityWarning: null as string | null,
    framingWarning: null as string | null,
    isHazyOrBacklit: false,
    showBacklitConfirm: false,
  });

  const applyUiPatch = useCallback(
    (patch: Partial<typeof uiRef.current>) => {
      const cur = uiRef.current;
      if (patch.guideTone !== undefined && cur.guideTone !== patch.guideTone) {
        cur.guideTone = patch.guideTone;
        setGuideTone(patch.guideTone);
      }
      if (patch.guideHint !== undefined && cur.guideHint !== patch.guideHint) {
        cur.guideHint = patch.guideHint;
        setGuideHint(patch.guideHint);
      }
      if (patch.poseLocked !== undefined && cur.poseLocked !== patch.poseLocked) {
        cur.poseLocked = patch.poseLocked;
        setPoseLocked(patch.poseLocked);
      }
      if (patch.isTooClose !== undefined && cur.isTooClose !== patch.isTooClose) {
        cur.isTooClose = patch.isTooClose;
        setIsTooClose(patch.isTooClose);
      }
      if (patch.gatePassed !== undefined && cur.gatePassed !== patch.gatePassed) {
        cur.gatePassed = patch.gatePassed;
        setGatePassed(patch.gatePassed);
      }
      if ('qualityWarning' in patch) {
        const next = patch.qualityWarning ?? null;
        if (cur.qualityWarning !== next) {
          cur.qualityWarning = next;
          setQualityWarning(next);
        }
      }
      if ('framingWarning' in patch) {
        const next = patch.framingWarning ?? null;
        if (cur.framingWarning !== next) {
          cur.framingWarning = next;
          setFramingWarning(next);
        }
      }
      if (
        patch.isHazyOrBacklit !== undefined &&
        cur.isHazyOrBacklit !== patch.isHazyOrBacklit
      ) {
        cur.isHazyOrBacklit = patch.isHazyOrBacklit;
        setIsHazyOrBacklit(patch.isHazyOrBacklit);
      }
      if (
        patch.showBacklitConfirm !== undefined &&
        cur.showBacklitConfirm !== patch.showBacklitConfirm
      ) {
        cur.showBacklitConfirm = patch.showBacklitConfirm;
        setShowBacklitConfirm(patch.showBacklitConfirm);
      }
    },
    [],
  );

  const clearCountdownTimer = useCallback(() => {
    if (countdownTimerRef.current !== null) {
      window.clearInterval(countdownTimerRef.current);
      countdownTimerRef.current = null;
    }
    countdownActiveRef.current = false;
    setCountdownValue(null);
  }, []);

  const stopCameraHardware = useCallback(
    (notifyInactive = true) => {
      if (rafIdRef.current) {
        window.cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = 0;
      }
      clearCountdownTimer();
      stableStartMsRef.current = null;
      anchorPosRef.current = null;

      if (streamRef.current) {
        stopStreamTracks(streamRef.current);
        streamRef.current = null;
      }
      if (videoRef.current) {
        try {
          videoRef.current.pause();
          videoRef.current.srcObject = null;
        } catch {
          // Ignore detach errors
        }
      }
      setVideoReady(false);
      if (notifyInactive) {
        onCameraActiveChangeRef.current?.(false);
      }
    },
    [clearCountdownTimer],
  );

  // Strict cleanup on unmount or page navigation: stop every MediaStream track immediately
  useEffect(() => {
    unmountedRef.current = false;
    const handlePageHide = () => {
      stopCameraHardware(true);
    };
    window.addEventListener('pagehide', handlePageHide);
    return () => {
      unmountedRef.current = true;
      window.removeEventListener('pagehide', handlePageHide);
      stopCameraHardware(true);
      try {
        landmarkerRef.current?.close?.();
      } catch {
        // Ignore landmarker close errors
      }
      landmarkerRef.current = null;
    };
  }, [stopCameraHardware]);

  // If user revokes consent while camera is open, shut down webcam immediately
  useEffect(() => {
    if (!privacyConsent && phase !== 'consent') {
      stopCameraHardware(true);
      setPhase('consent');
    }
  }, [phase, privacyConsent, stopCameraHardware]);

  // Reset framing lock immediately whenever garment framing mode switches (upper <-> full-body)
  useEffect(() => {
    if (capturingRef.current) return;
    clearCountdownTimer();
    stableStartMsRef.current = null;
    anchorPosRef.current = null;
    applyUiPatch({
      poseLocked: false,
      gatePassed: false,
      framingWarning: fullBodyRequired ? FULL_BODY_ANKLE_HINT : null,
      guideHint: fullBodyRequired
        ? FULL_BODY_ANKLE_HINT
        : 'Đứng chính diện vào giữa khung dáng để hiện rõ hai vai và phần eo',
    });
  }, [applyUiPatch, clearCountdownTimer, fullBodyRequired]);

  const captureAndEmitFrame = useCallback(async () => {
    if (capturingRef.current || !privacyConsent) return;
    const video = videoRef.current;
    if (!video || video.videoWidth <= 0 || video.videoHeight <= 0) return;

    capturingRef.current = true;
    setCapturing(true);
    clearCountdownTimer();

    try {
      const srcW = video.videoWidth;
      const srcH = video.videoHeight;
      const rawLandmarks = latestLandmarksRef.current;

      // Capture fresh scan quality metrics right before freezing the video frame
      if (!probeCanvasRef.current) {
        const c = document.createElement('canvas');
        c.width = PROBE_WIDTH;
        c.height = PROBE_HEIGHT;
        probeCanvasRef.current = c;
      }
      if (!probeGrayRef.current) {
        probeGrayRef.current = new Float32Array(PROBE_WIDTH * PROBE_HEIGHT);
      }
      if (!probeHistRef.current) {
        probeHistRef.current = new Uint32Array(256);
      }
      const captureQuality = measureFrameQuality(
        video,
        probeCanvasRef.current,
        probeGrayRef.current,
        probeHistRef.current,
      );
      latestQualityRef.current = captureQuality;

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

      // Reduce top headroom above nose in full-body mode (0.11 vs 0.20) so full gowns & legs fit cleanly
      const headroomRatio = fullBodyRequiredRef.current ? 0.11 : 0.2;
      let rawCenterX = srcW * 0.5;
      let cropY = Math.max(0, Math.round((srcH - cropH) * headroomRatio));

      if (rawLandmarks && rawLandmarks.length >= 25) {
        const nose = rawLandmarks[0];
        const ls = rawLandmarks[11];
        const rs = rawLandmarks[12];
        if (
          ls &&
          rs &&
          (ls.visibility ?? 0) >= 0.5 &&
          (rs.visibility ?? 0) >= 0.5
        ) {
          rawCenterX = ((ls.x + rs.x) * 0.5) * srcW;
          const shMidY = ((ls.y + rs.y) * 0.5) * srcH;
          const noseY =
            nose && (nose.visibility ?? 0) >= 0.5
              ? nose.y * srcH
              : shMidY - cropH * 0.16;
          cropY = clamp(
            Math.round(noseY - cropH * headroomRatio),
            0,
            Math.max(0, srcH - cropH),
          );
        }
      }

      const rawCropX = clamp(
        Math.round(rawCenterX - cropW * 0.5),
        0,
        Math.max(0, srcW - cropW),
      );

      const canvas = document.createElement('canvas');
      canvas.width = TARGET_WIDTH;
      canvas.height = TARGET_HEIGHT;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) {
        throw new Error('Canvas 2D context unavailable');
      }

      // Un-mirrored capture for AI: live <video> stays mirrored via CSS for natural posing,
      // while the captured image & pose landmarks remain true left/right orientation!
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(
        video,
        rawCropX,
        cropY,
        cropW,
        cropH,
        0,
        0,
        TARGET_WIDTH,
        TARGET_HEIGHT,
      );

      // Turn off webcam hardware LED immediately right after grabbing the frame
      stopCameraHardware(true);

      const ambientRgb = sampleCapturedAmbientRgb(ctx);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.92);
      const frameHash = await computeSha256Hex(dataUrl);

      if (unmountedRef.current) return;

      let poseLandmarks: NormalizedPoseLandmark[];
      if (rawLandmarks && rawLandmarks.length >= 25) {
        poseLandmarks = Array.from({ length: 33 }, (_, idx) => {
          const lm = rawLandmarks[idx];
          if (!lm) {
            return { x: 0.5, y: 0.5, z: 0, visibility: 0.1 };
          }
          const outX = (lm.x * srcW - rawCropX) / Math.max(1, cropW);
          const outY = (lm.y * srcH - cropY) / Math.max(1, cropH);
          return {
            x: clamp(outX, -0.15, 1.15),
            y: clamp(outY, -0.15, 1.15),
            z: Number.isFinite(lm.z) ? (lm.z as number) : 0,
            visibility: clamp(lm.visibility ?? 0.9, 0, 1),
          };
        });
      } else {
        poseLandmarks = buildFallback33Landmarks();
      }

      const isFullBodyCaptured = hasFullBodyPoseLandmarks(poseLandmarks);
      const now = Date.now();
      const retentionMs = (capabilities?.retentionSeconds ?? 900) * 1000;
      const frame: SessionPersonFrame = {
        frameId: `cam-${now}-${frameHash.slice(0, 8)}`,
        frameHash,
        dataUrl,
        width: TARGET_WIDTH,
        height: TARGET_HEIGHT,
        source: 'camera',
        label: 'Chân dung Gương Căn Dáng',
        poseLandmarks,
        isPoseGuessed: !(rawLandmarks && rawLandmarks.length >= 25),
        ambientRgb,
        isFullBodyCaptured,
        qualityScore: captureQuality.qualityScore,
        hazeWarning: captureQuality.warningMessage,
        capturedAt: now,
        expiresAt: now + Math.max(60_000, retentionMs || SESSION_TTL_MS),
      };

      onFrameCapturedRef.current(frame);
    } catch {
      stopCameraHardware(true);
      if (!unmountedRef.current) {
        setErrorReason(
          'Không thể chụp khung hình từ camera — vui lòng thử lại hoặc tải ảnh có sẵn.',
        );
        setPhase('error');
      }
    } finally {
      capturingRef.current = false;
      if (!unmountedRef.current) {
        setCapturing(false);
      }
    }
  }, [
    capabilities?.retentionSeconds,
    clearCountdownTimer,
    privacyConsent,
    stopCameraHardware,
  ]);

  const beginAutoCountdown = useCallback(() => {
    if (countdownActiveRef.current || capturingRef.current) return;
    countdownActiveRef.current = true;
    applyUiPatch({ poseLocked: true, guideTone: 'gold' });
    setCountdownValue(3);

    let remaining = 3;
    countdownTimerRef.current = window.setInterval(() => {
      remaining -= 1;
      if (remaining > 0) {
        setCountdownValue(remaining);
      } else {
        clearCountdownTimer();
        void captureAndEmitFrame();
      }
    }, 950);
  }, [applyUiPatch, captureAndEmitFrame, clearCountdownTimer]);

  const startTrackingLoop = useCallback(() => {
    if (!probeCanvasRef.current) {
      const c = document.createElement('canvas');
      c.width = PROBE_WIDTH;
      c.height = PROBE_HEIGHT;
      probeCanvasRef.current = c;
    }
    if (!probeGrayRef.current) {
      probeGrayRef.current = new Float32Array(PROBE_WIDTH * PROBE_HEIGHT);
    }
    if (!probeHistRef.current) {
      probeHistRef.current = new Uint32Array(256);
    }

    const step = (nowMs: number) => {
      if (unmountedRef.current || capturingRef.current || !streamRef.current) {
        return;
      }

      const video = videoRef.current;
      if (
        video &&
        video.readyState >= 2 &&
        video.videoWidth > 0 &&
        nowMs - lastDetectMsRef.current >= DETECT_INTERVAL_MS
      ) {
        lastDetectMsRef.current = nowMs;
        const probeCanvas = probeCanvasRef.current!;
        const quality = measureFrameQuality(
          video,
          probeCanvas,
          probeGrayRef.current!,
          probeHistRef.current!,
        );
        latestQualityRef.current = quality;
        applyUiPatch({
          isHazyOrBacklit: quality.isHazyOrBacklit,
          ...(quality.isHazyOrBacklit ? {} : { showBacklitConfirm: false }),
        });

        let rawLandmarks: RawMediaPipeLandmark[] | undefined;
        const landmarker = landmarkerRef.current;
        if (landmarker && video.currentTime !== lastVideoTimeRef.current) {
          lastVideoTimeRef.current = video.currentTime;
          const detectTs = Math.max(
            lastDetectTsRef.current + 1,
            Math.round(nowMs),
          );
          lastDetectTsRef.current = detectTs;
          try {
            const res = landmarker.detectForVideo(probeCanvas, detectTs);
            if (res?.landmarks?.[0] && res.landmarks[0].length >= 25) {
              rawLandmarks = mapProbeLandmarksToVideoSpace(
                res.landmarks[0],
                video.videoWidth,
                video.videoHeight,
              );
              latestLandmarksRef.current = rawLandmarks;
            }
          } catch {
            // Skip transient detection frame
          }
        } else if (latestLandmarksRef.current) {
          rawLandmarks = latestLandmarksRef.current;
        }

        if (!landmarker) {
          applyUiPatch({
            isTooClose: false,
            gatePassed: false,
            framingWarning: fullBodyRequiredRef.current
              ? FULL_BODY_ANKLE_HINT
              : null,
            qualityWarning: quality.warningMessage,
            guideTone: quality.warningMessage ? 'amber' : 'neutral',
            guideHint:
              quality.warningMessage ??
              (fullBodyRequiredRef.current
                ? `${FULL_BODY_ANKLE_HINT} hoặc nhấn "Chụp ngay"`
                : 'Căn vai vào khung hoặc nhấn "Chụp ngay" bất cứ lúc nào'),
          });
        } else {
          const gate = evaluatePoseGates(
            rawLandmarks,
            video.videoWidth,
            video.videoHeight,
            quality,
            fullBodyRequiredRef.current,
          );

          if (!gate.allPassed) {
            if (countdownActiveRef.current) {
              clearCountdownTimer();
            }
            stableStartMsRef.current = null;
            anchorPosRef.current = null;
            applyUiPatch({
              isTooClose: Boolean(gate.isTooClose),
              gatePassed: false,
              qualityWarning: gate.qualityWarning ?? null,
              framingWarning: gate.framingWarning ?? null,
              poseLocked: false,
              guideTone: gate.tone,
              guideHint: gate.hint,
            });
          } else if (
            typeof gate.shoulderMidX === 'number' &&
            typeof gate.shoulderMidY === 'number' &&
            typeof gate.shoulderWidthRatio === 'number'
          ) {
            const prevAnchor = anchorPosRef.current;
            const jitter = prevAnchor
              ? Math.max(
                  Math.hypot(
                    gate.shoulderMidX - prevAnchor.x,
                    gate.shoulderMidY - prevAnchor.y,
                  ),
                  Math.abs(gate.shoulderWidthRatio - prevAnchor.w),
                )
              : 0;

            if (!prevAnchor || jitter >= MAX_JITTER_RATIO) {
              anchorPosRef.current = {
                x: gate.shoulderMidX,
                y: gate.shoulderMidY,
                w: gate.shoulderWidthRatio,
              };
              if (!countdownActiveRef.current) {
                stableStartMsRef.current = nowMs;
                applyUiPatch({
                  isTooClose: Boolean(gate.isTooClose),
                  gatePassed: true,
                  qualityWarning: gate.qualityWarning ?? null,
                  framingWarning: gate.framingWarning ?? null,
                  poseLocked: false,
                  guideTone: 'neutral',
                  guideHint:
                    'Giữ yên cơ thể trong giây lát để khóa khung dáng...',
                });
              } else if (jitter > 0.065) {
                clearCountdownTimer();
                stableStartMsRef.current = nowMs;
                applyUiPatch({
                  isTooClose: Boolean(gate.isTooClose),
                  gatePassed: true,
                  qualityWarning: gate.qualityWarning ?? null,
                  framingWarning: gate.framingWarning ?? null,
                  poseLocked: false,
                });
              } else {
                applyUiPatch({
                  isTooClose: Boolean(gate.isTooClose),
                  gatePassed: true,
                  qualityWarning: gate.qualityWarning ?? null,
                  framingWarning: gate.framingWarning ?? null,
                });
              }
            } else {
              anchorPosRef.current = {
                x: prevAnchor.x * 0.8 + gate.shoulderMidX * 0.2,
                y: prevAnchor.y * 0.8 + gate.shoulderMidY * 0.2,
                w: prevAnchor.w * 0.8 + gate.shoulderWidthRatio * 0.2,
              };

              const heldMs =
                stableStartMsRef.current !== null
                  ? nowMs - stableStartMsRef.current
                  : 0;

              if (heldMs >= STABILITY_HOLD_MS) {
                applyUiPatch({
                  isTooClose: Boolean(gate.isTooClose),
                  gatePassed: true,
                  qualityWarning: gate.qualityWarning ?? null,
                  framingWarning: gate.framingWarning ?? null,
                  poseLocked: true,
                  guideTone: 'gold',
                  guideHint: 'Đã khóa chuẩn khung dáng — giữ nguyên tư thế',
                });
                if (!countdownActiveRef.current) {
                  beginAutoCountdown();
                }
              } else {
                applyUiPatch({
                  isTooClose: Boolean(gate.isTooClose),
                  gatePassed: true,
                  qualityWarning: gate.qualityWarning ?? null,
                  framingWarning: gate.framingWarning ?? null,
                  guideTone: 'neutral',
                  guideHint: 'Rất tốt — giữ ổn định để tự động chụp 3–2–1',
                });
              }
            }
          } else {
            applyUiPatch({
              isTooClose: Boolean(gate.isTooClose),
              gatePassed: Boolean(gate.allPassed),
              qualityWarning: gate.qualityWarning ?? null,
              framingWarning: gate.framingWarning ?? null,
            });
          }
        }
      }

      rafIdRef.current = window.requestAnimationFrame(step);
    };

    rafIdRef.current = window.requestAnimationFrame(step);
  }, [applyUiPatch, beginAutoCountdown, clearCountdownTimer]);

  const startCamera = useCallback(async () => {
    if (!privacyConsent) {
      setPhase('consent');
      return;
    }

    setErrorReason(null);
    setPhase('starting');
    setVideoReady(false);
    applyUiPatch({
      poseLocked: false,
      isTooClose: false,
      gatePassed: false,
      qualityWarning: null,
      framingWarning: null,
      isHazyOrBacklit: false,
      showBacklitConfirm: false,
      guideTone: 'neutral',
    });
    lastVideoTimeRef.current = -1;
    latestLandmarksRef.current = null;
    latestQualityRef.current = null;
    stableStartMsRef.current = null;
    anchorPosRef.current = null;

    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== 'function'
    ) {
      setErrorReason(
        'Thiết bị hoặc trình duyệt hiện không hỗ trợ truy cập Camera trực tiếp.',
      );
      setPhase('error');
      onCameraActiveChangeRef.current?.(false);
      return;
    }

    try {
      let stream: MediaStream;
      try {
        // Request native 16:9 720p UVC feed so 3:4 portrait crop stays crisp without 1080p decode overhead
        stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: 'user',
            width: { ideal: 1280 },
            height: { ideal: 720 },
          },
          audio: false,
        });
      } catch (primaryErr) {
        const primaryErrName =
          primaryErr instanceof DOMException ? primaryErr.name : '';
        if (
          primaryErrName === 'OverconstrainedError' ||
          primaryErrName === 'ConstraintNotSatisfiedError'
        ) {
          stream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: 'user' },
            audio: false,
          });
        } else {
          throw primaryErr;
        }
      }

      if (unmountedRef.current) {
        stopStreamTracks(stream);
        return;
      }

      streamRef.current = stream;
      onCameraActiveChangeRef.current?.(true);
      setPhase('live');
    } catch (err) {
      if (unmountedRef.current) return;
      onCameraActiveChangeRef.current?.(false);

      const errName = err instanceof DOMException ? err.name : '';
      if (errName === 'NotAllowedError' || errName === 'PermissionDeniedError') {
        setErrorReason(
          'Trình duyệt chưa được cấp quyền Camera. Bạn có thể cấp quyền hoặc thử ngay bằng ảnh tải lên / dáng mẫu.',
        );
      } else if (
        errName === 'NotFoundError' ||
        errName === 'DevicesNotFoundError'
      ) {
        setErrorReason(
          'Không tìm thấy thiết bị Camera kết nối. Hãy dùng ảnh của bạn hoặc Dáng Mẫu Thử Nhanh.',
        );
      } else {
        setErrorReason(
          'Không thể khởi động Camera lúc này (có thể đang được ứng dụng khác sử dụng).',
        );
      }
      setPhase('error');
    }
  }, [applyUiPatch, privacyConsent]);

  useEffect(() => {
    if (phase !== 'live') return undefined;
    const video = videoRef.current;
    const stream = streamRef.current;
    if (!video || !stream) return undefined;

    let cancelled = false;
    video.srcObject = stream;
    void video
      .play()
      .catch(() => {
        // Autoplay may settle via onLoadedData
      })
      .finally(() => {
        if (cancelled || unmountedRef.current || !streamRef.current) return;
        setVideoReady(true);

        if (!landmarkerRef.current) {
          void createVideoPoseLandmarkerSafe({
            minConfidence: 0.5,
            timeoutMs: 6500,
          }).then((inst) => {
            if (unmountedRef.current) {
              inst?.close?.();
              return;
            }
            landmarkerRef.current = inst;
          });
        }

        startTrackingLoop();
      });

    return () => {
      cancelled = true;
    };
  }, [phase, startTrackingLoop]);

  const handleConsentAccept = useCallback(() => {
    if (!privacyConsent) return;
    void startCamera();
  }, [privacyConsent, startCamera]);

  return (
    <div
      data-testid="smart-mirror-camera"
      className="flex h-full w-full flex-col items-center justify-center"
    >
      <div className="relative aspect-[3/4] h-full max-h-full max-w-full overflow-hidden rounded-2xl border border-[#FFFFFF]/42 bg-[#111214] shadow-[0_24px_64px_-24px_rgba(0,0,0,0.88)]">
        {/* Top-Right 76×100px Selected Garment Reference Card (never overlaid onto body) */}
        <SelectedGarmentPip garments={selectedGarments} />

        {/* Phase 1: Explicit 15-Minute Privacy Consent Gate */}
        {phase === 'consent' ? (
          <div className="relative z-10 flex h-full w-full items-center justify-center overflow-y-auto bg-[radial-gradient(circle_at_50%_24%,#27272A_0%,#18181B_62%,#111214_100%)] px-4 pt-14 pb-4">
            <PrivacyConsentGate
              accepted={privacyConsent}
              compact={false}
              retentionSeconds={capabilities?.retentionSeconds ?? 900}
              fullBodyRequired={fullBodyRequired}
              capabilities={capabilities}
              onAccept={handleConsentAccept}
              onChange={onPrivacyConsentChange}
              onSwitchToUpload={onFallbackToUpload}
            />
          </div>
        ) : null}

        {/* Phase 2: Starting Camera */}
        {phase === 'starting' ? (
          <div className="relative z-10 flex h-full w-full flex-col items-center justify-center gap-3 bg-[#111214] p-6 text-center text-[#FFFFFF]">
            <span className="h-9 w-9 animate-spin rounded-full border-2 border-[#FFFFFF]/25 border-t-[#FFFFFF]" />
            <p className="font-editorial text-xl text-[#FFFFFF]">
              Đang kích hoạt Gương Căn Dáng...
            </p>
            <p className="max-w-[260px] text-xs text-[#FFFFFF]/68">
              Vui lòng chọn <strong className="text-[#FFFFFF]">Cho phép</strong>{' '}
              truy cập Camera trên thanh trình duyệt.
            </p>
          </div>
        ) : null}

        {/* Phase 3: Camera Error / Denied Fallback Card */}
        {phase === 'error' ? (
          <div
            data-testid="smart-mirror-error-fallback"
            className="relative z-10 flex h-full w-full items-center justify-center bg-[radial-gradient(circle_at_50%_24%,#27272A_0%,#18181B_62%,#111214_100%)] p-5"
          >
            <div className="flex w-full max-w-[340px] flex-col items-center rounded-2xl border border-[#FFFFFF]/40 bg-[#111214]/92 px-5 py-6 text-center text-[#FFFFFF] shadow-2xl">
              <span className="flex h-11 w-11 items-center justify-center rounded-full border border-[#FFFFFF]/30 bg-[#27272A] text-lg text-[#FFFFFF]">
                ✦
              </span>
              <h3 className="mt-3 font-editorial text-2xl text-[#FFFFFF]">
                Camera chưa sẵn sàng
              </h3>
              <p className="mt-2 text-xs leading-relaxed text-[#FFFFFF]/75">
                {errorReason ||
                  'Không thể mở camera — bạn vẫn có thể tải ảnh cá nhân lên để ướm thử AI ngay.'}
              </p>

              <div className="mt-5 flex w-full flex-col gap-2">
                <button
                  type="button"
                  data-testid="smart-mirror-fallback-upload"
                  onClick={onFallbackToUpload}
                  className="w-full cursor-pointer rounded-full bg-[#FFFFFF] hover:bg-[#E5E5E5] px-4 py-2.5 text-xs font-semibold tracking-[0.12em] uppercase text-[#111111] transition-all hover:brightness-105"
                >
                  Tải Ảnh Của Bạn
                </button>
                <button
                  type="button"
                  data-testid="smart-mirror-retry-camera"
                  onClick={() => void startCamera()}
                  className="mt-1 cursor-pointer text-[11px] text-[#E5E5E5]/75 underline decoration-[#FFFFFF]/45 underline-offset-4 hover:text-[#FFFFFF]"
                >
                  Thử bật lại Camera
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {/* Phase 4: Clean Generative-Ready Live Webcam Feed (ZERO 2D/3D garment overlay!) */}
        {phase === 'live' ? (
          <>
            <video
              ref={videoRef}
              data-testid="smart-mirror-video"
              autoPlay
              playsInline
              muted
              onLoadedData={() => setVideoReady(true)}
              style={{ transform: 'scaleX(-1)' }}
              className="block h-full w-full object-cover"
            />

            {/* Top-left live status pill + Full-body reminder when OVERALL / LOWER */}
            <div className="pointer-events-none absolute top-3 left-3 z-20 flex max-w-[70%] flex-col items-start gap-1.5">
              <span className="inline-flex items-center gap-1.5 rounded-full border border-[#FFFFFF]/40 bg-[#111214]/82 px-2.5 py-1 text-[10px] font-medium tracking-[0.1em] uppercase text-[#E5E5E5] backdrop-blur-md">
                <span
                  className={`h-1.5 w-1.5 animate-pulse rounded-full ${
                    poseLocked && gatePassed
                      ? 'bg-emerald-400'
                      : qualityWarning || isTooClose || framingWarning
                        ? 'bg-amber-400'
                        : 'bg-[#FFFFFF]'
                  }`}
                />
                <span>Cổng AI Tạo Sinh · Gương Căn Dáng</span>
              </span>

              {fullBodyRequired ? (
                <span
                  data-testid="tryon-fullbody-framing-reminder"
                  className="inline-flex items-center gap-1 rounded-full border border-[#FFFFFF]/35 bg-[#18181B]/92 px-2.5 py-0.5 text-[10px] font-medium text-[#E5E5E5] backdrop-blur-md"
                >
                  <span>↔</span>
                  <span>Toàn thân đến mắt cá · Lùi 1.5m–2m</span>
                </span>
              ) : null}

              {qualityWarning ? (
                <span
                  data-testid="smart-mirror-quality-warning-badge"
                  className="inline-flex items-center gap-1 rounded-full border border-[#C81E1E]/70 bg-[#18181B]/94 px-2.5 py-0.5 text-[10px] font-medium text-[#E5E5E5] backdrop-blur-md"
                >
                  <span aria-hidden="true">⚠</span>
                  <span>{qualityWarning}</span>
                </span>
              ) : null}

              {poseLocked && gatePassed ? (
                <span
                  data-testid="smart-mirror-pose-locked-badge"
                  className="inline-flex items-center gap-1 rounded-full border border-[#FFFFFF] bg-[#111214]/88 px-2.5 py-1 text-[10px] font-semibold text-[#FFFFFF] shadow-[0_0_20px_rgba(255,255,255,0.28)] backdrop-blur-md"
                >
                  <span>✓ Đã khóa chuẩn khung dáng</span>
                </span>
              ) : null}
            </div>

            {/* Anywear Inverted Translucent Silhouette Gate ("Step back · Lùi lại 1 bước", dissolves ONLY when framing + quality pass) */}
            <AnywearSilhouetteGate
              fullBodyRequired={fullBodyRequired}
              isTooClose={isTooClose}
              gatePassed={gatePassed}
              guideTone={guideTone}
              hint={guideHint}
              qualityWarning={qualityWarning}
              framingWarning={framingWarning}
            />

            {/* Centered 3 — 2 — 1 Auto Countdown */}
            {countdownValue !== null ? (
              <div
                data-testid="smart-mirror-countdown"
                className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center"
              >
                <div className="flex h-24 w-24 items-center justify-center rounded-full border-2 border-[#FFFFFF] bg-[#111214]/78 font-editorial text-5xl font-semibold text-[#FFFFFF] shadow-[0_0_48px_rgba(255,255,255,0.35)] backdrop-blur-md">
                  {countdownValue}
                </div>
              </div>
            ) : null}

            {/* Bottom Guidance Hint + Manual Capture + Stop Camera Action */}
            <div className="absolute inset-x-3 bottom-3 z-20 flex flex-col items-center gap-2">
              {showBacklitConfirm ? (
                <div
                  role="alertdialog"
                  aria-label="Cảnh báo ngược sáng khi chụp thủ công"
                  data-testid="smart-mirror-backlit-confirm-prompt"
                  className="w-full max-w-[360px] rounded-2xl border border-[#C81E1E]/70 bg-[#111214]/95 p-3 text-center text-[11px] leading-snug text-[#E5E5E5] shadow-[0_20px_48px_rgba(0,0,0,0.85)] backdrop-blur-xl"
                >
                  <p className="font-medium text-[#FFFFFF]">
                    Phát hiện nguồn sáng chói phía sau lưng làm mờ thân trên — nên xoay góc đứng hoặc bấm Vẫn chụp ngay để tiếp tục
                  </p>
                  <div className="mt-2.5 flex flex-wrap items-center justify-center gap-2">
                    <button
                      type="button"
                      data-testid="smart-mirror-backlit-adjust-btn"
                      onClick={() => {
                        applyUiPatch({
                          showBacklitConfirm: false,
                          guideTone: 'amber',
                          guideHint:
                            'Hãy xoay nhẹ hướng đứng tránh cửa sổ hoặc đèn rọi sau lưng để thân trên rõ nét.',
                        });
                      }}
                      className="cursor-pointer rounded-full border border-[#FFFFFF]/65 bg-[#27272A] px-3.5 py-1.5 text-[10.5px] font-semibold text-[#FFFFFF] transition-colors hover:bg-[#3F3F46]"
                    >
                      Đổi góc sáng
                    </button>
                    <button
                      type="button"
                      data-testid="smart-mirror-backlit-force-capture-btn"
                      disabled={!videoReady || capturing}
                      onClick={() => {
                        applyUiPatch({ showBacklitConfirm: false });
                        void captureAndEmitFrame();
                      }}
                      className="cursor-pointer rounded-full bg-[#FFFFFF] hover:bg-[#E5E5E5] px-3.5 py-1.5 text-[10.5px] font-semibold text-[#111111] transition-all hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      Vẫn chụp ngay
                    </button>
                  </div>
                </div>
              ) : (
                <p
                  data-testid="smart-mirror-hint"
                  role="status"
                  aria-live="polite"
                  className={`max-w-full rounded-xl border px-3 py-1.5 text-center text-[11px] leading-snug shadow-lg backdrop-blur-md ${
                    guideTone === 'gold'
                      ? 'border-[#FFFFFF]/70 bg-[#111214]/88 text-[#FFFFFF]'
                      : guideTone === 'amber'
                        ? 'border-[#C81E1E]/65 bg-[#18181B]/92 text-[#E5E5E5]'
                        : 'border-[#FFFFFF]/35 bg-[#111214]/84 text-[#FFFFFF]/90'
                  }`}
                >
                  {guideHint}
                </p>
              )}

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  data-testid="smart-mirror-capture-now-btn"
                  disabled={!videoReady || capturing}
                  onClick={() => {
                    const currentlyBacklit =
                      isHazyOrBacklit ||
                      Boolean(latestQualityRef.current?.isHazyOrBacklit);
                    if (currentlyBacklit && !showBacklitConfirm) {
                      clearCountdownTimer();
                      applyUiPatch({ showBacklitConfirm: true });
                      return;
                    }
                    applyUiPatch({ showBacklitConfirm: false });
                    void captureAndEmitFrame();
                  }}
                  className="cursor-pointer rounded-full bg-[#FFFFFF] hover:bg-[#E5E5E5] px-5 py-2 text-xs font-semibold tracking-[0.14em] uppercase text-[#111111] shadow-[0_12px_28px_-10px_rgba(255,255,255,0.35)] transition-all hover:brightness-105 active:translate-y-px disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {capturing ? 'Đang lưu khung hình...' : 'Chụp ngay'}
                </button>
                <button
                  type="button"
                  data-testid="smart-mirror-stop-camera-btn"
                  onClick={() => {
                    applyUiPatch({ showBacklitConfirm: false });
                    stopCameraHardware(true);
                    setPhase('consent');
                  }}
                  className="cursor-pointer rounded-full border border-[#FFFFFF]/45 bg-[#111214]/86 px-3.5 py-2 text-[11px] font-medium text-[#E5E5E5] backdrop-blur-md transition-colors hover:border-[#FFFFFF] hover:text-[#FFFFFF]"
                >
                  Tắt Camera
                </button>
              </div>
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
}
