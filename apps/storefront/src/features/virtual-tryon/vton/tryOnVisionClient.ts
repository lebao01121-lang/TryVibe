import {
  HTTP_HEADERS,
  TryOnGarmentCategory,
  TryOnMultiLayerScanResponseSchema,
  TryOnVisionInspectResponseSchema,
  type TryOnMultiLayerScanRequest,
  type TryOnMultiLayerScanResponse,
  type TryOnMultiLayerScanSlot,
  type TryOnVisionInspectRequest,
  type TryOnVisionInspectResponse,
} from '@atelier/contracts';
import {
  getBffBaseUrl,
  getStoredSession,
  restoreSessionFromRefreshCookie,
} from '../../../lib/api-client';
import { getOrCreateGuestSessionId } from '../../../lib/guest-session';
import type { TryOnDragGarmentPayload } from './types';

export const TRYON_VISION_INSPECT_ENDPOINT =
  '/bff/v1/storefront/tryon/vision-inspect';

export const TRYON_MULTILAYER_SCAN_ENDPOINT =
  '/bff/v1/storefront/tryon/scan-garment-set';

const DEFAULT_VISION_TIMEOUT_MS = 24_000;
const DEFAULT_MULTILAYER_SCAN_TIMEOUT_MS = 26_000;
const INLINE_DATA_URL_FAST_THRESHOLD = 350_000;
const MAX_VISION_DATA_URL_LENGTH = 14_000_000;
const MAX_CUSTOM_VISION_FILE_BYTES = 10 * 1024 * 1024;

export interface InspectTryOnVisionOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

function resolveBffEndpointUrl(endpoint: string): string {
  if (typeof window !== 'undefined') {
    return endpoint;
  }
  return `${getBffBaseUrl()}${endpoint}`;
}

function createLinkedVisionAbort(
  externalSignal?: AbortSignal,
  timeoutMs = DEFAULT_VISION_TIMEOUT_MS,
  timeoutReason = 'Try-On Vision inspect timed out',
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason);
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    controller.abort(new Error(timeoutReason));
  }, timeoutMs);

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    },
  };
}

function readBrowserCsrfToken(): string | null {
  if (typeof document === 'undefined' || typeof document.cookie !== 'string') {
    return null;
  }
  try {
    const match = document.cookie.match(/(?:^|;\s*)atelier_csrf_token=([^;]*)/);
    return match?.[1] ? decodeURIComponent(match[1]) : null;
  } catch {
    return null;
  }
}

function buildVisionRequestHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };

  const guestSessionId = getOrCreateGuestSessionId();
  if (guestSessionId) {
    headers[HTTP_HEADERS.GUEST_SESSION_ID] = guestSessionId;
  }

  const session = getStoredSession();
  if (session?.accessToken) {
    headers[HTTP_HEADERS.AUTHORIZATION] = `Bearer ${session.accessToken}`;
  }

  const csrfToken = readBrowserCsrfToken() || session?.csrfToken || null;
  if (csrfToken) {
    headers[HTTP_HEADERS.CSRF_TOKEN] = csrfToken;
  }

  return headers;
}

async function fetchVisionWithAuthRefresh(
  url: string,
  body: string,
  signal: AbortSignal,
): Promise<Response> {
  let response = await fetch(url, {
    method: 'POST',
    credentials: 'include',
    headers: buildVisionRequestHeaders(),
    signal,
    body,
  });

  if (response.status === 401 && !signal.aborted && readBrowserCsrfToken()) {
    const refreshed = await restoreSessionFromRefreshCookie();
    if (refreshed?.accessToken && !signal.aborted) {
      response = await fetch(url, {
        method: 'POST',
        credentials: 'include',
        headers: buildVisionRequestHeaders(),
        signal,
        body,
      });
    }
  }

  return response;
}

function unwrapVisionPayload(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  if ('success' in record && record.success === false) {
    return null;
  }
  if (
    'data' in record &&
    record.data &&
    typeof record.data === 'object' &&
    !Array.isArray(record.data)
  ) {
    return record.data;
  }
  return record;
}

/**
 * Calls `POST /bff/v1/storefront/tryon/vision-inspect` (backed by local Qwen3.5-VL
 * with deterministic CV fallback) to inspect portraits, custom garments, or Try-On results.
 *
 * Strictly non-blocking: catches network, 401/403/5xx, timeout, AbortError, and invalid payloads
 * and resolves `null` without throwing into the UI.
 */
export async function inspectTryOnVision(
  req: TryOnVisionInspectRequest,
  opts?: InspectTryOnVisionOptions,
): Promise<TryOnVisionInspectResponse | null> {
  if (!req?.imageDataUrl || req.imageDataUrl.trim().length < 32) {
    return null;
  }
  if (opts?.signal?.aborted) {
    return null;
  }

  const timeoutMs = opts?.timeoutMs ?? DEFAULT_VISION_TIMEOUT_MS;
  const linked = createLinkedVisionAbort(opts?.signal, timeoutMs);

  try {
    const response = await fetchVisionWithAuthRefresh(
      resolveBffEndpointUrl(TRYON_VISION_INSPECT_ENDPOINT),
      JSON.stringify(req),
      linked.signal,
    );

    if (!response.ok) {
      return null;
    }

    let rawJson: unknown;
    try {
      rawJson = await response.json();
    } catch {
      return null;
    }

    const candidate = unwrapVisionPayload(rawJson);
    if (!candidate) {
      return null;
    }

    const parsed = TryOnVisionInspectResponseSchema.safeParse(candidate);
    if (!parsed.success || !parsed.data.ok) {
      return null;
    }

    return parsed.data;
  } catch {
    return null;
  } finally {
    linked.cleanup();
  }
}

/**
 * Calls `POST /bff/v1/storefront/tryon/scan-garment-set` (backed by Qwen3.5 Vision
 * `GARMENT_ANALYZE` + SegFormer-B2 multi-slot isolation on `:4009`/`:4019`) to split
 * an editorial / Pinterest outfit image into discrete studio garment layers (`upper`,
 * `outerwear`, `lower`, `onePiece`).
 *
 * Strictly non-blocking: attaches `x-guest-session-id` + optional `Authorization: Bearer`,
 * unwraps `{ data }` or flat JSON, validates with `TryOnMultiLayerScanResponseSchema`,
 * and resolves `null` on network/HTTP/timeout/AbortError/schema failure.
 */
export async function scanMultiLayerGarmentSet(
  req: TryOnMultiLayerScanRequest,
  opts?: InspectTryOnVisionOptions,
): Promise<TryOnMultiLayerScanResponse | null> {
  if (!req?.imageDataUrl || req.imageDataUrl.trim().length < 32) {
    return null;
  }
  if (opts?.signal?.aborted) {
    return null;
  }

  const timeoutMs = opts?.timeoutMs ?? DEFAULT_MULTILAYER_SCAN_TIMEOUT_MS;
  const linked = createLinkedVisionAbort(
    opts?.signal,
    timeoutMs,
    'Try-On multi-layer garment scan timed out',
  );

  try {
    const response = await fetchVisionWithAuthRefresh(
      resolveBffEndpointUrl(TRYON_MULTILAYER_SCAN_ENDPOINT),
      JSON.stringify(req),
      linked.signal,
    );

    if (!response.ok) {
      return null;
    }

    let rawJson: unknown;
    try {
      rawJson = await response.json();
    } catch {
      return null;
    }

    const candidate = unwrapVisionPayload(rawJson);
    if (!candidate) {
      return null;
    }

    const parsed = TryOnMultiLayerScanResponseSchema.safeParse(candidate);
    if (!parsed.success || !parsed.data.ok) {
      return null;
    }

    return parsed.data;
  } catch {
    return null;
  } finally {
    linked.cleanup();
  }
}

function drawImageSourceToJpegDataUrl(
  src: string,
  maxSidePx: number,
): Promise<string | null> {
  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    return Promise.resolve(null);
  }

  return new Promise<string | null>((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';

    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    img.onload = () => {
      try {
        const naturalW = img.naturalWidth || img.width;
        const naturalH = img.naturalHeight || img.height;
        if (!naturalW || !naturalH) {
          finish(null);
          return;
        }
        const scale = Math.min(1, maxSidePx / Math.max(naturalW, naturalH));
        const targetW = Math.max(1, Math.round(naturalW * scale));
        const targetH = Math.max(1, Math.round(naturalH * scale));

        const canvas = document.createElement('canvas');
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          finish(null);
          return;
        }
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, targetW, targetH);
        ctx.drawImage(img, 0, 0, targetW, targetH);
        const encoded = canvas.toDataURL('image/jpeg', 0.82);
        finish(encoded.startsWith('data:image/') ? encoded : null);
      } catch {
        finish(null);
      }
    };

    img.onerror = () => finish(null);
    img.src = src;
  });
}

async function readBlobAsDataUrl(blob: Blob): Promise<string | null> {
  if (typeof FileReader !== 'undefined') {
    return new Promise<string | null>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => {
        resolve(
          typeof reader.result === 'string' &&
            reader.result.startsWith('data:image/')
            ? reader.result
            : null,
        );
      };
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    });
  }

  try {
    const buffer = await blob.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(
        ...bytes.subarray(i, Math.min(bytes.length, i + chunkSize)),
      );
    }
    const base64 = typeof btoa === 'function' ? btoa(binary) : '';
    if (!base64) return null;
    const mime =
      blob.type && blob.type.startsWith('image/') ? blob.type : 'image/jpeg';
    return `data:${mime};base64,${base64}`;
  } catch {
    return null;
  }
}

/**
 * Normalizes any `data:image/...` string, relative `/...` asset, or `http(s)://` URL
 * into a lightweight JPEG/image `data:image/...;base64,...` payload sized for Vision inspect
 * (`maxSidePx` defaults to 640px). Returns `null` safely on any error.
 */
export async function prepareVisionDataUrlFromImageSource(
  src: string,
  maxSidePx = 640,
): Promise<string | null> {
  const trimmed = typeof src === 'string' ? src.trim() : '';
  if (!trimmed) {
    return null;
  }

  const safeMaxSide =
    Number.isFinite(maxSidePx) && maxSidePx >= 64
      ? Math.round(maxSidePx)
      : 640;

  if (trimmed.startsWith('data:image/')) {
    if (trimmed.length < INLINE_DATA_URL_FAST_THRESHOLD) {
      return trimmed;
    }
    const compressed = await drawImageSourceToJpegDataUrl(trimmed, safeMaxSide);
    if (compressed && compressed.length <= MAX_VISION_DATA_URL_LENGTH) {
      return compressed;
    }
    return trimmed.length <= MAX_VISION_DATA_URL_LENGTH ? trimmed : null;
  }

  const canvasEncoded = await drawImageSourceToJpegDataUrl(
    trimmed,
    safeMaxSide,
  );
  if (canvasEncoded && canvasEncoded.length <= MAX_VISION_DATA_URL_LENGTH) {
    return canvasEncoded;
  }

  try {
    const response = await fetch(trimmed, {
      mode: 'cors',
      credentials: trimmed.startsWith('/') ? 'include' : 'omit',
    });
    if (!response.ok) {
      return null;
    }
    const blob = await response.blob();
    const fetchedDataUrl = await readBlobAsDataUrl(blob);
    if (!fetchedDataUrl) {
      return null;
    }
    if (fetchedDataUrl.length >= INLINE_DATA_URL_FAST_THRESHOLD) {
      const recompressed = await drawImageSourceToJpegDataUrl(
        fetchedDataUrl,
        safeMaxSide,
      );
      if (recompressed && recompressed.length <= MAX_VISION_DATA_URL_LENGTH) {
        return recompressed;
      }
    }
    return fetchedDataUrl.length <= MAX_VISION_DATA_URL_LENGTH
      ? fetchedDataUrl
      : null;
  } catch {
    return null;
  }
}

/**
 * Prepares a compact Vision data URL from either a dropped/uploaded `File` or an
 * external `imageUrl` (e.g. Pinterest / editorial web image), returning `null` safely
 * on invalid files or cross-origin fetch errors.
 */
export async function prepareVisionDataUrlFromCustomInput(
  input: { file?: File; imageUrl?: string },
  maxSidePx = 768,
): Promise<string | null> {
  if (input.file) {
    if (
      input.file.size <= 0 ||
      input.file.size > MAX_CUSTOM_VISION_FILE_BYTES ||
      !input.file.type.startsWith('image/')
    ) {
      return null;
    }
    const rawDataUrl = await readBlobAsDataUrl(input.file);
    if (!rawDataUrl) {
      return null;
    }
    return prepareVisionDataUrlFromImageSource(rawDataUrl, maxSidePx);
  }

  if (input.imageUrl) {
    return prepareVisionDataUrlFromImageSource(input.imageUrl, maxSidePx);
  }

  return null;
}

const DEFAULT_MULTILAYER_SLOT_LABEL_VI: Record<TryOnMultiLayerScanSlot, string> = {
  upper: 'Áo sơ mi / Áo thun Nam AI',
  outerwear: 'Áo khoác Nam AI',
  lower: 'Quần Nam AI',
  onePiece: 'Set phối đồng bộ Nam AI',
};

const MULTILAYER_SLOT_CATEGORY: Record<
  TryOnMultiLayerScanSlot,
  TryOnGarmentCategory
> = {
  upper: TryOnGarmentCategory.UPPER,
  outerwear: TryOnGarmentCategory.UPPER,
  lower: TryOnGarmentCategory.LOWER,
  onePiece: TryOnGarmentCategory.OVERALL,
};

/**
 * Converts a validated `TryOnMultiLayerScanResponse` into deduplicated per-slot
 * `TryOnDragGarmentPayload` items ready to populate `VirtualTryOnModal` & `LiveVideoMirrorSlot`.
 */
export function mapMultiLayerScanToGarmentPayloads(
  scanRes: TryOnMultiLayerScanResponse | null | undefined,
  fallbackBaseName?: string,
): TryOnDragGarmentPayload[] {
  if (!scanRes?.ok || !Array.isArray(scanRes.layers) || scanRes.layers.length === 0) {
    return [];
  }

  const bySlot = new Map<
    TryOnMultiLayerScanSlot,
    TryOnMultiLayerScanResponse['layers'][number]
  >();
  for (const layer of scanRes.layers) {
    if (!layer?.cleanGarmentDataUrl || layer.cleanGarmentDataUrl.trim().length < 32) {
      continue;
    }
    if (!bySlot.has(layer.slot)) {
      bySlot.set(layer.slot, layer);
    }
  }

let visionBatchSequence = 0;

  // Keep anatomically compatible slot combinations (e.g. upper + outerwear + lower, or onePiece + outerwear)
  if (bySlot.has('onePiece') && (bySlot.has('upper') || bySlot.has('lower'))) {
    if (bySlot.has('upper') && bySlot.has('lower')) {
      bySlot.delete('onePiece');
    } else {
      bySlot.delete('upper');
      bySlot.delete('lower');
    }
  }

  visionBatchSequence += 1;
  const batchId = `${Date.now()}-${visionBatchSequence.toString(36)}`;
  const cleanBase = fallbackBaseName
    ?.replace(/\.(jpe?g|png|webp|avif|gif)$/i, '')
    .replace(/[-_]+/g, ' ')
    .trim()
    .slice(0, 32);

  const payloads: TryOnDragGarmentPayload[] = [];
  let idx = 0;
  for (const [slot, layer] of bySlot.entries()) {
    const productId = `custom-garment-set-${batchId}-${idx}-${slot}`;
    const defaultLabel = DEFAULT_MULTILAYER_SLOT_LABEL_VI[slot];
    const resolvedName =
      layer.labelVi?.trim() ||
      (cleanBase ? `${defaultLabel} · ${cleanBase}` : defaultLabel);

    payloads.push({
      productId,
      variantId: `${productId}-v1`,
      name: resolvedName.slice(0, 64),
      imageUrl: layer.cleanGarmentDataUrl,
      garmentStudioDataUrl: layer.cleanGarmentDataUrl,
      ...(layer.sleeveStyle ? { sleeveStyle: layer.sleeveStyle } : {}),
      colorName: layer.colorNameVi?.trim() || 'Tách lớp AI sạch',
      colorHex: '#EBCF8F',
      slot,
      garmentCategory: MULTILAYER_SLOT_CATEGORY[slot],
    });
    idx += 1;
  }

  return payloads;
}
