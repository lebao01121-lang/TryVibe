'use client';

import {
  DECART_DEFAULT_VTON_MODEL,
  DECART_FREE_SETUP_URL,
  TRYON_STREAM_MAX_SECONDS,
  type LiveVideoProvider,
  type TryOnStreamTokenResponse,
} from '@atelier/contracts';
import type { TryOnGarmentSlot } from './types';

export type LiveConnectionState =
  | 'connecting'
  | 'connected'
  | 'generating'
  | 'reconnecting'
  | 'disconnected';

export interface LocalRealtimeModelDefinition {
  name: string;
  width: number;
  height: number;
  fps: number;
}

export const LIVE_VIDEO_TOKEN_ENDPOINT = '/bff/v1/storefront/tryon/stream/token';
export const DEFAULT_LIVE_VTON_MODEL: string =
  DECART_DEFAULT_VTON_MODEL || 'local-ai-vton-hd';
export const LIVE_VIDEO_FREE_SETUP_URL = DECART_FREE_SETUP_URL || '';

const LOCAL_AI_ONLY_MESSAGE =
  'TryVibe đang vận hành ở chế độ Local AI 0đ (không dùng dịch vụ đám mây trả phí). Bạn có thể chuyển sang chế độ Thử Ảnh Chuẩn HD nội bộ ngay bên cạnh.';

export interface DecartGarmentDescriptor {
  productId?: string;
  name: string;
  colorName?: string;
  slot?: TryOnGarmentSlot;
  imageSource: string | Blob | File;
  /** Optional holistic prompt override (used by multi-garment 768x1024 Outfit Collage Sheet) */
  promptOverride?: string;
}

export interface DecartTokenMeta {
  provider: TryOnStreamTokenResponse['provider'];
  model: string;
  streamMaxSeconds: number;
  expiresAt?: string;
  dailyRemaining?: number;
  dailyLimit?: number;
}

export class DecartLiveTokenError extends Error {
  public readonly code: string;
  public readonly status: number;
  public readonly isNotConfigured: boolean;
  public readonly isRateLimited: boolean;
  public readonly freeSetupUrl: string;
  public readonly fallbackMode: string;

  constructor(params: {
    message: string;
    code: string;
    status: number;
    isNotConfigured?: boolean;
    isRateLimited?: boolean;
    freeSetupUrl?: string;
    fallbackMode?: string;
  }) {
    super(params.message);
    this.name = 'DecartLiveTokenError';
    this.code = params.code;
    this.status = params.status;
    this.isNotConfigured = Boolean(params.isNotConfigured);
    this.isRateLimited = Boolean(params.isRateLimited);
    this.freeSetupUrl = params.freeSetupUrl ?? LIVE_VIDEO_FREE_SETUP_URL;
    this.fallbackMode = params.fallbackMode || 'SELF_HOSTED_OFFLINE_HD';
  }
}

export function isDecartLiveTokenError(
  err: unknown,
): err is DecartLiveTokenError {
  return (
    err instanceof DecartLiveTokenError ||
    (Boolean(err) &&
      typeof err === 'object' &&
      (err as { name?: unknown }).name === 'DecartLiveTokenError')
  );
}

/**
 * Resolves camera capture dimensions for the Local AI 0đ live mirror preview
 * without loading any external paid cloud SDK.
 */
export function resolveDecartRealtimeModel(
  candidate?: string | null,
): LocalRealtimeModelDefinition {
  const trimmed = candidate?.trim();
  return {
    name: trimmed && trimmed.length > 0 ? trimmed : DEFAULT_LIVE_VTON_MODEL,
    width: 1280,
    height: 720,
    fps: 25,
  };
}

/**
 * Local AI 0đ mode guard: external paid cloud live-video token minting is disabled
 * in `@atelier/storefront` so zero paid cloud SDK or external API calls are made.
 */
export async function fetchEphemeralToken(
  _endpoint: string = LIVE_VIDEO_TOKEN_ENDPOINT,
  _payload?: {
    privacyConsent: true;
    sessionId?: string;
    clothType?: string;
  },
  _headers?: Record<string, string>,
  onTokenMeta?: (meta: DecartTokenMeta) => void,
): Promise<string> {
  onTokenMeta?.({
    provider: 'none',
    model: DEFAULT_LIVE_VTON_MODEL,
    streamMaxSeconds: TRYON_STREAM_MAX_SECONDS,
  });

  throw new DecartLiveTokenError({
    message: LOCAL_AI_ONLY_MESSAGE,
    code: 'LOCAL_AI_ONLY_MODE',
    status: 503,
    isNotConfigured: true,
    isRateLimited: false,
    freeSetupUrl: '',
    fallbackMode: 'SELF_HOSTED_OFFLINE_HD',
  });
}

const GARMENT_BLOB_CACHE = new Map<string, Blob>();
const MAX_GARMENT_BLOB_CACHE = 12;

function cacheGarmentBlob(key: string, blob: Blob): void {
  if (GARMENT_BLOB_CACHE.has(key)) {
    GARMENT_BLOB_CACHE.delete(key);
  } else if (GARMENT_BLOB_CACHE.size >= MAX_GARMENT_BLOB_CACHE) {
    const oldest = GARMENT_BLOB_CACHE.keys().next().value;
    if (oldest !== undefined) GARMENT_BLOB_CACHE.delete(oldest);
  }
  GARMENT_BLOB_CACHE.set(key, blob);
}

function loadHtmlImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    if (!src.startsWith('data:') && !src.startsWith('blob:')) {
      img.crossOrigin = 'anonymous';
    }
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Không thể tải ảnh trang phục cho Hot-Swap.'));
    img.src = src;
  });
}

async function renderBlobToResizedJpeg(
  rawBlob: Blob,
  maxDimension: number,
): Promise<Blob> {
  if (typeof document === 'undefined') {
    return rawBlob;
  }

  let bitmap: ImageBitmap | null = null;
  let objectUrl: string | null = null;

  try {
    let srcW = 0;
    let srcH = 0;
    let drawSource: CanvasImageSource;

    if (typeof createImageBitmap === 'function') {
      bitmap = await createImageBitmap(rawBlob);
      srcW = bitmap.width;
      srcH = bitmap.height;
      drawSource = bitmap;
    } else {
      objectUrl = URL.createObjectURL(rawBlob);
      const img = await loadHtmlImage(objectUrl);
      srcW = img.naturalWidth || img.width;
      srcH = img.naturalHeight || img.height;
      drawSource = img;
    }

    if (srcW <= 0 || srcH <= 0) {
      return rawBlob;
    }

    const scale = Math.min(1, maxDimension / Math.max(srcW, srcH));
    const dstW = Math.max(64, Math.round(srcW * scale));
    const dstH = Math.max(64, Math.round(srcH * scale));

    const canvas = document.createElement('canvas');
    canvas.width = dstW;
    canvas.height = dstH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return rawBlob;

    // Clean warm-ivory studio backdrop when flattening transparent flat-lays
    ctx.fillStyle = '#F7F3EC';
    ctx.fillRect(0, 0, dstW, dstH);
    ctx.drawImage(drawSource, 0, 0, dstW, dstH);

    const outBlob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.9);
    });

    return outBlob && outBlob.size > 0 ? outBlob : rawBlob;
  } catch {
    return rawBlob;
  } finally {
    if (bitmap) {
      try {
        bitmap.close();
      } catch {
        // Ignore bitmap cleanup errors
      }
    }
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl);
    }
  }
}

/**
 * Converts a garment URL, data URL, `File`, or `Blob` into a clean EXIF-free
 * JPEG `Blob` resized to `<= 1024px` for local Virtual Try-On processing
 * without oversized base64 payloads.
 */
export async function prepareGarmentBlob(
  source: string | Blob | File,
  maxDimension = 1024,
): Promise<Blob> {
  if (typeof source !== 'string') {
    return renderBlobToResizedJpeg(source, maxDimension);
  }

  const trimmed = source.trim();
  if (!trimmed) {
    throw new Error('Thiếu ảnh trang phục để chuyển vào Gương Video Động.');
  }

  const cacheKey = `${maxDimension}:${trimmed}`;
  const cached = GARMENT_BLOB_CACHE.get(cacheKey);
  if (cached) {
    return cached;
  }

  let rawBlob: Blob;
  if (trimmed.startsWith('data:') || trimmed.startsWith('blob:')) {
    const resp = await fetch(trimmed);
    rawBlob = await resp.blob();
  } else {
    const resp = await fetch(trimmed, {
      mode: 'cors',
      credentials: trimmed.startsWith('/') ? 'same-origin' : 'omit',
    });
    if (!resp.ok) {
      throw new Error(`Không thể nạp ảnh trang phục (HTTP ${resp.status}).`);
    }
    rawBlob = await resp.blob();
  }

  const cleaned = await renderBlobToResizedJpeg(rawBlob, maxDimension);
  if (!trimmed.startsWith('data:') && cleaned.size > 0) {
    cacheGarmentBlob(cacheKey, cleaned);
  }
  return cleaned;
}

/**
 * Builds a concise, high-fidelity English garment wearing prompt for VTON synthesis.
 */
export function buildDecartVtonPrompt(garment: DecartGarmentDescriptor): string {
  if (garment.promptOverride && garment.promptOverride.trim().length > 0) {
    return garment.promptOverride.trim();
  }
  const colorPart =
    garment.colorName && garment.colorName.trim().length > 0
      ? `${garment.colorName.trim()} `
      : '';
  const namePart = garment.name.trim() || 'atelier garment';
  if (garment.slot === 'onePiece') {
    return `Put on this ${colorPart}${namePart} coordinated menswear set from the reference image with natural fabric drape and tailored fit, preserving face, hair, hands and room background.`;
  }
  if (garment.slot === 'lower') {
    return `Put on these ${colorPart}${namePart} bottoms from the reference image with realistic tailoring and folds, preserving face, upper top, hands and room background.`;
  }
  if (garment.slot === 'outerwear') {
    return `Layer this ${colorPart}${namePart} outerwear jacket from the reference image naturally over shoulders and arms, preserving face, hair, hands and room background.`;
  }
  return `Put on this ${colorPart}${namePart} top from the reference image with natural sleeve drape and exact neckline, preserving face, hair, hands and room background.`;
}

export interface ConnectDecartLiveMirrorOptions {
  localStream: MediaStream;
  sessionId: string;
  liveVideoModel?: string | null;
  initialGarment?: DecartGarmentDescriptor | null;
  headers?: Record<string, string>;
  tokenEndpoint?: string;
  onRemoteStream: (stream: MediaStream) => void;
  onConnectionChange?: (state: LiveConnectionState) => void;
  onError?: (error: Error) => void;
  onDisconnect?: (reason?: string) => void;
  onTokenMeta?: (meta: DecartTokenMeta) => void;
}

export interface DecartLiveMirrorHandle {
  provider: LiveVideoProvider;
  modelName: string;
  hotSwapGarment: (garment: DecartGarmentDescriptor) => Promise<void>;
  disconnect: () => void;
}

/**
 * Local AI 0đ mode guard: TryVibe storefront does not bundle or invoke paid
 * external cloud live-video SDKs. Calling this function cleanly transitions
 * the mirror UI into Local AI 0đ / Self-Hosted Offline HD fallback mode.
 */
export async function connectDecartLiveMirror(
  options: ConnectDecartLiveMirrorOptions,
): Promise<DecartLiveMirrorHandle> {
  const { liveVideoModel, onConnectionChange, onTokenMeta } = options;
  const resolvedModel = resolveDecartRealtimeModel(liveVideoModel);

  onTokenMeta?.({
    provider: 'none',
    model: resolvedModel.name,
    streamMaxSeconds: TRYON_STREAM_MAX_SECONDS,
  });
  onConnectionChange?.('disconnected');

  throw new DecartLiveTokenError({
    message: LOCAL_AI_ONLY_MESSAGE,
    code: 'LOCAL_AI_ONLY_MODE',
    status: 503,
    isNotConfigured: true,
    isRateLimited: false,
    freeSetupUrl: '',
    fallbackMode: 'SELF_HOSTED_OFFLINE_HD',
  });
}

export interface VideoSnapshotResult {
  dataUrl: string;
  sharpnessScore: number;
  width: 768;
  height: 1024;
  capturedAt: number;
}

/**
 * Computes a fast Laplacian variance edge-sharpness score on a downsampled
 * center-weighted luminance buffer from a 3:4 canvas (higher = sharper frame).
 */
export function measureCanvasSharpness(canvas: HTMLCanvasElement): number {
  try {
    const sampleW = 144;
    const sampleH = 192;
    const probe = document.createElement('canvas');
    probe.width = sampleW;
    probe.height = sampleH;
    const pCtx = probe.getContext('2d', { willReadFrequently: true });
    if (!pCtx) return 0;
    pCtx.drawImage(canvas, 0, 0, sampleW, sampleH);
    const { data } = pCtx.getImageData(0, 0, sampleW, sampleH);

    const gray = new Float32Array(sampleW * sampleH);
    for (let i = 0, p = 0; i < gray.length; i += 1, p += 4) {
      gray[i] =
        0.299 * (data[p] ?? 0) +
        0.587 * (data[p + 1] ?? 0) +
        0.114 * (data[p + 2] ?? 0);
    }

    // Center-torso ROI (avoid noisy room edges)
    const x0 = Math.floor(sampleW * 0.16);
    const x1 = Math.floor(sampleW * 0.84);
    const y0 = Math.floor(sampleH * 0.1);
    const y1 = Math.floor(sampleH * 0.88);
    let sum = 0;
    let sumSq = 0;
    let count = 0;

    for (let y = y0; y < y1; y += 1) {
      const row = y * sampleW;
      for (let x = x0; x < x1; x += 1) {
        const idx = row + x;
        const lap =
          4 * gray[idx]! -
          gray[idx - 1]! -
          gray[idx + 1]! -
          gray[idx - sampleW]! -
          gray[idx + sampleW]!;
        sum += lap;
        sumSq += lap * lap;
        count += 1;
      }
    }
    if (count <= 0) return 0;
    const mean = sum / count;
    return Math.max(0, sumSq / count - mean * mean);
  } catch {
    return 0;
  }
}

/**
 * Captures a clean, EXIF-free 768x1024 (3:4) WebP/JPEG snapshot + sharpness score
 * directly from a live HTMLVideoElement via offscreen canvas (RAM-only).
 */
export function captureScoredVideoSnapshot(
  videoEl: HTMLVideoElement | null,
  options: {
    mirrorHorizontal?: boolean;
    format?: 'image/webp' | 'image/jpeg';
    quality?: number;
  } = {},
): VideoSnapshotResult | null {
  if (
    typeof document === 'undefined' ||
    !videoEl ||
    videoEl.videoWidth <= 0 ||
    videoEl.videoHeight <= 0
  ) {
    return null;
  }

  try {
    const canvas = document.createElement('canvas');
    canvas.width = 768;
    canvas.height = 1024;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    const srcW = videoEl.videoWidth;
    const srcH = videoEl.videoHeight;
    const targetAspect = 768 / 1024;
    const srcAspect = srcW / Math.max(1, srcH);

    let cropW = srcW;
    let cropH = srcH;
    if (srcAspect > targetAspect) {
      cropW = Math.round(srcH * targetAspect);
    } else {
      cropH = Math.round(srcW / targetAspect);
    }

    const cropX = Math.max(0, Math.round((srcW - cropW) / 2));
    const cropY = Math.max(0, Math.round((srcH - cropH) / 4));

    if (options.mirrorHorizontal) {
      ctx.save();
      ctx.translate(768, 0);
      ctx.scale(-1, 1);
      ctx.drawImage(videoEl, cropX, cropY, cropW, cropH, 0, 0, 768, 1024);
      ctx.restore();
    } else {
      ctx.drawImage(videoEl, cropX, cropY, cropW, cropH, 0, 0, 768, 1024);
    }

    const sharpnessScore = measureCanvasSharpness(canvas);
    const targetMime = options.format ?? 'image/webp';
    const quality = options.quality ?? 0.9;
    let dataUrl = canvas.toDataURL(targetMime, quality);
    // Fallback cleanly to EXIF-free JPEG if WebP encoding is unsupported in host browser
    if (!dataUrl || (!dataUrl.startsWith('data:image/webp') && !dataUrl.startsWith('data:image/jpeg'))) {
      dataUrl = canvas.toDataURL('image/jpeg', 0.92);
    }
    if (!dataUrl || dataUrl.length < 64) {
      return null;
    }

    return {
      dataUrl,
      sharpnessScore,
      width: 768,
      height: 1024,
      capturedAt: Date.now(),
    };
  } catch {
    return null;
  }
}

/**
 * Captures a clean, EXIF-free 768x1024 (3:4) WebP/JPEG snapshot directly from a live
 * HTMLVideoElement stream for `CompactCompareBar`.
 */
export function captureCleanVideoSnapshot(
  videoEl: HTMLVideoElement | null,
  options: { mirrorHorizontal?: boolean; format?: 'image/webp' | 'image/jpeg' } = {},
): string | null {
  return captureScoredVideoSnapshot(videoEl, options)?.dataUrl ?? null;
}
