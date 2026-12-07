'use client';

import {
  DECART_DEFAULT_VTON_MODEL,
  DECART_FREE_SETUP_URL,
  FAL_DEFAULT_REALTIME_VTON_MODEL,
  TRYON_STREAM_MAX_SECONDS,
  type LiveVideoProvider,
  type TryOnStreamTokenResponse,
} from '@atelier/contracts';
import {
  createDecartClient,
  isRealtimeModel,
  models,
  type ConnectionState,
  type DecartSDKError,
  type ModelDefinition,
  type RealTimeClient,
  type RealTimeModels,
  type SessionEnded,
} from '@decartai/sdk';
import { createFalClient } from '@fal-ai/client';
import { lucyRealtime } from '@fal-ai/client/realtime';
import { requestLiveStreamToken } from './tryOnSynthesisClient';
import type { TryOnGarmentSlot } from './types';

export const LIVE_VIDEO_TOKEN_ENDPOINT = '/bff/v1/storefront/tryon/stream/token';
export const DEFAULT_LIVE_VTON_MODEL: RealTimeModels = isRealtimeModel(
  DECART_DEFAULT_VTON_MODEL,
)
  ? DECART_DEFAULT_VTON_MODEL
  : 'lucy-vton-latest';
export const LIVE_VIDEO_FREE_SETUP_URL =
  DECART_FREE_SETUP_URL || 'https://platform.decart.ai';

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
    this.freeSetupUrl = params.freeSetupUrl || LIVE_VIDEO_FREE_SETUP_URL;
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
 * Resolves a verified `@decartai/sdk` realtime model definition, safely defaulting
 * to `'lucy-vton-latest'` when an unknown model string is supplied.
 */
export function resolveDecartRealtimeModel(
  candidate?: string | null,
): ModelDefinition<RealTimeModels> {
  const trimmed = candidate?.trim();
  if (trimmed && isRealtimeModel(trimmed)) {
    return models.realtime(trimmed);
  }
  return models.realtime(DEFAULT_LIVE_VTON_MODEL);
}

/**
 * Fetches a short-lived ephemeral client token from TryVibe BFF
 * (`POST /bff/v1/storefront/tryon/stream/token`). Master provider credentials
 * stay strictly server-side and never touch storefront code or bundles.
 */
export async function fetchEphemeralToken(
  endpoint: string = LIVE_VIDEO_TOKEN_ENDPOINT,
  payload: {
    privacyConsent: true;
    sessionId?: string;
    clothType?: string;
  },
  headers?: Record<string, string>,
  onTokenMeta?: (meta: DecartTokenMeta) => void,
): Promise<string> {
  const res = await requestLiveStreamToken(
    {
      privacyConsent: payload.privacyConsent,
      ...(payload.sessionId ? { sessionId: payload.sessionId } : {}),
      ...(payload.clothType ? { clothType: payload.clothType } : {}),
    },
    headers,
    endpoint,
  );

  if (!res.ok || !res.apiKey) {
    const code = (res.code || '').toUpperCase();
    const isNotConfigured =
      res.status === 503 ||
      res.provider === 'none' ||
      code.endsWith('NOT_CONFIGURED') ||
      code === 'FAL_BALANCE_EXHAUSTED' ||
      code === 'REMOTE_STREAM_GPU_REQUIRED';
    const isRateLimited =
      res.status === 429 ||
      code.includes('LIMIT') ||
      code.includes('QUOTA') ||
      code.includes('RATE');

    throw new DecartLiveTokenError({
      message:
        res.message ||
        (isRateLimited
          ? 'Bạn đã dùng hết lượt Gương Video Trực Tiếp hôm nay. Bạn có thể chuyển sang Thử Ảnh Chuẩn HD.'
          : 'Gương Video Trực Tiếp đang tạm bận. Bạn có thể chuyển sang chế độ Thử Ảnh Chuẩn HD ngay bên cạnh.'),
      code: res.code || (isNotConfigured ? 'LIVE_VIDEO_NOT_CONFIGURED' : 'STREAM_TOKEN_ERROR'),
      status: res.status || (isNotConfigured ? 503 : 500),
      isNotConfigured,
      isRateLimited,
      freeSetupUrl: res.freeSetupUrl || LIVE_VIDEO_FREE_SETUP_URL,
      fallbackMode: res.fallbackMode || 'SELF_HOSTED_OFFLINE_HD',
    });
  }

  onTokenMeta?.({
    provider: res.provider,
    model: res.model || DEFAULT_LIVE_VTON_MODEL,
    streamMaxSeconds: Math.min(
      TRYON_STREAM_MAX_SECONDS,
      Math.max(10, res.streamMaxSeconds || TRYON_STREAM_MAX_SECONDS),
    ),
    expiresAt: res.expiresAt ?? undefined,
    dailyRemaining: res.dailyRemaining ?? undefined,
    dailyLimit: res.dailyLimit ?? undefined,
  });

  return res.apiKey;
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
 * JPEG `Blob` resized to `<= 1024px` so `@decartai/sdk` `realtimeClient.set`
 * hot-swaps rapidly over WebRTC without oversized base64 payloads.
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
 * Builds a concise, high-fidelity English garment wearing prompt for Decart Lucy VTON.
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
    return `Put on this ${colorPart}${namePart} dress from the reference image with natural fabric drape and tailored fit, preserving face, hair, hands and room background.`;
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
  onConnectionChange?: (state: ConnectionState) => void;
  onError?: (error: DecartSDKError | Error) => void;
  onDisconnect?: (reason?: string) => void;
  onTokenMeta?: (meta: DecartTokenMeta) => void;
}

export interface DecartLiveMirrorHandle {
  client?: RealTimeClient;
  provider: LiveVideoProvider;
  modelName: string;
  hotSwapGarment: (garment: DecartGarmentDescriptor) => Promise<void>;
  disconnect: () => void;
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      if (typeof reader.result === 'string' && reader.result.length > 0) {
        resolve(reader.result);
      } else {
        reject(new Error('Không thể chuyển ảnh trang phục sang data URL.'));
      }
    };
    reader.onerror = () =>
      reject(new Error('Không thể đọc dữ liệu ảnh trang phục.'));
    reader.readAsDataURL(blob);
  });
}

function mapSlotToClothType(slot?: TryOnGarmentSlot): string {
  if (slot === 'onePiece') return 'overall';
  if (slot === 'lower') return 'lower';
  if (slot === 'outerwear') return 'outerwear';
  return 'upper';
}

/**
 * Establishes a real WebRTC Live Video Try-On stream using short-lived ephemeral
 * tokens from TryVibe BFF (`POST /bff/v1/storefront/tryon/stream/token`),
 * supporting BOTH:
 * - `'decart_lucy'`: official `@decartai/sdk` (`lucy-vton-latest`)
 * - `'fal_lucy'`: official `@fal-ai/client` + `lucyRealtime` (`decart/lucy2-vton/realtime`)
 * with zero-drop live Hot-Swap and zero master-key exposure.
 */
export async function connectDecartLiveMirror(
  options: ConnectDecartLiveMirrorOptions,
): Promise<DecartLiveMirrorHandle> {
  const {
    localStream,
    sessionId,
    liveVideoModel,
    initialGarment,
    headers,
    tokenEndpoint = LIVE_VIDEO_TOKEN_ENDPOINT,
    onRemoteStream,
    onConnectionChange,
    onError,
    onDisconnect,
    onTokenMeta,
  } = options;

  const clothType = mapSlotToClothType(initialGarment?.slot);

  // Pre-mint the first short-lived token once so we know the exact active provider
  // (`decart_lucy` vs `fal_lucy`) without double-consuming the daily quota!
  let initialMeta: DecartTokenMeta = {
    provider: 'decart_lucy',
    model: liveVideoModel || DEFAULT_LIVE_VTON_MODEL,
    streamMaxSeconds: TRYON_STREAM_MAX_SECONDS,
  };
  let prefetchedToken: string | null = await fetchEphemeralToken(
    tokenEndpoint,
    {
      privacyConsent: true,
      sessionId,
      clothType,
    },
    headers,
    (meta) => {
      initialMeta = meta;
      onTokenMeta?.(meta);
    },
  );

  let disconnectNotified = false;
  const emitDisconnectOnce = (reason?: string) => {
    if (disconnectNotified) return;
    disconnectNotified = true;
    onDisconnect?.(reason);
  };

  // Branch A: fal.ai Lucy Realtime WebRTC (`decart/lucy2-vton/realtime`)
  if (initialMeta.provider === 'fal_lucy') {
    const activeEndpoint =
      initialMeta.model || liveVideoModel || FAL_DEFAULT_REALTIME_VTON_MODEL;

    const buildFalGarmentInput = async (
      garment?: DecartGarmentDescriptor | null,
    ): Promise<Record<string, unknown>> => {
      if (!garment) {
        return {
          prompt:
            'Keep the person wearing their outfit naturally with realistic studio lighting, preserving face, hair, hands and room background.',
        };
      }
      const prompt = buildDecartVtonPrompt(garment);
      try {
        const garmentBlob = await prepareGarmentBlob(garment.imageSource, 1024);
        const garmentDataUrl = await blobToDataUrl(garmentBlob);
        return {
          prompt,
          image_url: garmentDataUrl,
        };
      } catch {
        return { prompt };
      }
    };

    const initialInput = await buildFalGarmentInput(initialGarment);
    const falClient = createFalClient({});
    const allowedEndpoints = Array.from(
      new Set([
        activeEndpoint,
        FAL_DEFAULT_REALTIME_VTON_MODEL,
        'decart/lucy-2-5/realtime',
        'decart/lucy-2/realtime',
      ]),
    );
    const lucyExt = lucyRealtime<Record<string, unknown>>({
      endpoints: allowedEndpoints,
    });

    const managedSession = falClient.realtime.open(lucyExt, {
      endpointId: activeEndpoint,
      localStream,
      input: initialInput,
      tokenExpirationSeconds: 55,
      tokenProvider: async () => {
        if (prefetchedToken) {
          const tok = prefetchedToken;
          prefetchedToken = null;
          return tok;
        }
        return fetchEphemeralToken(
          tokenEndpoint,
          {
            privacyConsent: true,
            sessionId,
            clothType,
          },
          headers,
          (meta) => onTokenMeta?.(meta),
        );
      },
      onMedia: (remoteStream) => {
        onRemoteStream(remoteStream);
        onConnectionChange?.('generating');
      },
      onState: (state) => {
        if (state === 'opening') {
          onConnectionChange?.('connecting');
        } else if (state === 'live') {
          onConnectionChange?.('connected');
        } else if (state === 'closed') {
          onConnectionChange?.('disconnected');
          emitDisconnectOnce('closed');
        } else if (state === 'failed') {
          onConnectionChange?.('disconnected');
          emitDisconnectOnce('failed');
        }
      },
      onError: (err) => {
        onError?.(err instanceof Error ? err : new Error(String(err)));
      },
    });

    await managedSession.ready;

    return {
      provider: 'fal_lucy',
      modelName: activeEndpoint,
      hotSwapGarment: async (garment: DecartGarmentDescriptor) => {
        const nextPayload = await buildFalGarmentInput(garment);
        managedSession.send(nextPayload);
      },
      disconnect: () => {
        disconnectNotified = true;
        void managedSession.close().catch(() => {
          // Ignore close errors during unmount
        });
      },
    };
  }

  // Branch B: Direct Decart Lucy VTON (`@decartai/sdk`, `lucy-vton-latest`)
  let resolvedModelDef = resolveDecartRealtimeModel(
    initialMeta.model || liveVideoModel,
  );

  const decartClient = createDecartClient({
    apiKeyProvider: async () => {
      if (prefetchedToken) {
        const tok = prefetchedToken;
        prefetchedToken = null;
        return tok;
      }
      return fetchEphemeralToken(
        tokenEndpoint,
        {
          privacyConsent: true,
          sessionId,
          clothType,
        },
        headers,
        (meta) => {
          resolvedModelDef = resolveDecartRealtimeModel(
            meta.model || liveVideoModel,
          );
          onTokenMeta?.(meta);
        },
      );
    },
  });

  let initialState:
    | {
        prompt?: { text: string; enhance: boolean };
        image?: Blob;
      }
    | undefined;

  if (initialGarment) {
    try {
      const garmentBlob = await prepareGarmentBlob(initialGarment.imageSource, 1024);
      initialState = {
        prompt: {
          text: buildDecartVtonPrompt(initialGarment),
          enhance: false,
        },
        image: garmentBlob,
      };
    } catch {
      initialState = {
        prompt: {
          text: buildDecartVtonPrompt(initialGarment),
          enhance: false,
        },
      };
    }
  }

  const realtimeClient = await decartClient.realtime.connect(localStream, {
    model: resolvedModelDef,
    mirror: 'auto',
    retries: 0,
    onRemoteStream,
    onConnectionChange: (state) => {
      onConnectionChange?.(state);
      if (state === 'disconnected') {
        emitDisconnectOnce('disconnected');
      }
    },
    ...(initialState ? { initialState } : {}),
  });

  const handleSdkError = (err: DecartSDKError) => {
    onError?.(err);
  };
  const handleSessionEnded = (evt: SessionEnded) => {
    emitDisconnectOnce(evt.reason || 'session_ended');
  };

  realtimeClient.on('error', handleSdkError);
  realtimeClient.on('sessionEnded', handleSessionEnded);

  return {
    client: realtimeClient,
    provider: 'decart_lucy',
    modelName: resolvedModelDef.name,
    hotSwapGarment: async (garment: DecartGarmentDescriptor) => {
      const garmentBlob = await prepareGarmentBlob(garment.imageSource, 1024);
      await realtimeClient.set({
        prompt: buildDecartVtonPrompt(garment),
        image: garmentBlob,
        enhance: false,
      });
    },
    disconnect: () => {
      disconnectNotified = true;
      try {
        realtimeClient.off('error', handleSdkError);
        realtimeClient.off('sessionEnded', handleSessionEnded);
      } catch {
        // Ignore listener removal errors
      }
      try {
        realtimeClient.disconnect();
      } catch {
        // Ignore disconnect teardown errors
      }
    },
  };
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
