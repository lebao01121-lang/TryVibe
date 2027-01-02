import type { Socket } from 'socket.io-client';
import {
  DECART_DEFAULT_VTON_MODEL,
  DECART_FREE_SETUP_URL,
  HTTP_HEADERS,
  TRYON_DEFAULT_MAX_STREAM_SECONDS,
  TRYON_DEFAULT_RETENTION_SECONDS,
  TRYON_STREAM_MAX_SECONDS,
  TRYON_ZERO_TRUST_SHIELDS,
  TryOnProviderTier,
  isSanitizedTryOnResultUrl,
  type LiveVideoProvider,
  type ParseMultilayerRequest,
  type ParseMultilayerResponse,
  type TryOnAnchorPoint,
  type TryOnCapabilitiesDTO,
  type TryOnDepthMapResponse,
  type TryOnGarmentAnchorRig,
  type TryOnLiveGarmentRigLayer,
  type TryOnLiveGarmentRigResponse,
  type TryOnSignalType,
  type TryOnStreamAnswer,
  type TryOnStreamOffer,
  type TryOnStreamTokenRequest,
  type TryOnStreamTokenResponse,
} from '@atelier/contracts';
import { apiFetch, getStoredSession } from '@/lib/api-client';
import { getOrCreateGuestSessionId } from '@/lib/guest-session';
import { rewriteLocalMinioUrl } from '@/lib/media-url';
import { createStorefrontSocket } from '@/lib/realtime';
import {
  computeTryOnCacheKey,
  sessionPersonStore,
} from './sessionPersonStore';
import { normalizeGarmentLuminanceMean } from './liveGarmentMeshRenderer';
import type {
  BffTryOnJobStatusResponse,
  BffTryOnSynthesizeResponse,
  ExtractFittedLayerRequest,
  ExtractFittedLayerResponse,
  GarmentSleeveStyle,
  NormalizedGarmentBounds,
  ScanPhysicalGarmentRequest,
  ScanPhysicalGarmentResponse,
  SynthesizeTryOnParams,
  TryOnGarmentSlot,
  TryOnProviderId,
  TryOnSynthesisGarmentInput,
  TryOnSynthesisJobStatus,
  TryOnSynthesisMode,
  TryOnSynthesisProgress,
  TryOnSynthesisResult,
} from './types';

const CAPABILITIES_ENDPOINT = '/bff/v1/storefront/tryon/capabilities';
const SYNTHESIZE_ENDPOINT = '/bff/v1/tryon/synthesize';
const LIVE_FRAME_ENDPOINT = '/bff/v1/storefront/tryon/live-frame';
const LIVE_GARMENT_RIG_ENDPOINT = '/bff/v1/storefront/tryon/live-garment-rig';
const DEPTH_MAP_ENDPOINT = '/bff/v1/storefront/tryon/depth-map';
const JOBS_BASE_ENDPOINT = '/bff/v1/tryon/jobs';
const MULTILAYER_PARSE_ENDPOINT =
  '/bff/v1/storefront/tryon/garment/parse-multilayer';
const GARMENT_SCAN_ENDPOINT = '/bff/v1/storefront/tryon/garment/scan';
const EXTRACT_FITTED_LAYER_ENDPOINT =
  '/bff/v1/storefront/tryon/garment/extract-fitted-layer';
const ANIMATE_STILL_ENDPOINT = '/bff/v1/storefront/tryon/animate-still';
const STREAM_OFFER_ENDPOINT = '/bff/v1/storefront/tryon/stream/offer';
const STREAM_TOKEN_ENDPOINT = '/bff/v1/storefront/tryon/stream/token';
const TRYON_SIGNALS_ENDPOINT = '/bff/v1/storefront/tryon/signals';

export type TryOnBffReachability = 'unknown' | 'online' | 'offline';

export type StorefrontTryOnCapabilities = TryOnCapabilitiesDTO & {
  offlineMotionReelReady?: boolean;
  cloudI2vReady?: boolean;
  inProcessCpuEngine?: boolean;
};

/**
 * Only skip silent JWT refresh when the browser has neither a stored customer session
 * nor an `atelier_csrf_token` cookie (anonymous guest / Node test environment).
 * Authenticated customers with an expired short-lived access token seamlessly refresh
 * via their HttpOnly refresh cookie instead of hitting spurious 401 failures!
 */
export function shouldSkipAuthRefreshForTryOn(): boolean {
  if (typeof window === 'undefined') {
    return true;
  }
  if (getStoredSession()?.accessToken) {
    return false;
  }
  if (
    typeof document !== 'undefined' &&
    /(?:^|;\s*)atelier_csrf_token=[^;]+/.test(document.cookie ?? '')
  ) {
    return false;
  }
  return true;
}

let cachedCapabilitiesSnapshot: StorefrontTryOnCapabilities | null = null;
let lastBffReachability: TryOnBffReachability = 'unknown';
let inFlightCapabilitiesPromise: Promise<StorefrontTryOnCapabilities> | null = null;
let lastCapabilitiesNetworkFailAt = 0;

const CAPABILITIES_OFFLINE_BACKOFF_MS = 4_000;

export function getCachedTryOnCapabilities(): StorefrontTryOnCapabilities | null {
  return cachedCapabilitiesSnapshot;
}

export function getTryOnBffReachability(): TryOnBffReachability {
  return lastBffReachability;
}

export function markTryOnBffReachability(state: TryOnBffReachability): void {
  lastBffReachability = state;
  if (state === 'offline') {
    lastCapabilitiesNetworkFailAt = Date.now();
  } else if (state === 'online') {
    lastCapabilitiesNetworkFailAt = 0;
  }
}

export const BFF_OFFLINE_BADGE = 'Hệ thống thử đồ AI đang bận';
export const BFF_OFFLINE_GUIDANCE =
  'Hệ thống thử đồ AI đang bận, vui lòng thử lại sau giây lát.';
export const LOCAL_WORKER_OFFLINE_BADGE = 'Phòng thử AI tạm gián đoạn';
export const LOCAL_WORKER_OFFLINE_GUIDANCE =
  'Kiểm tra tiến trình AI Try-On Worker (cổng 4019) đang hoạt động rồi nhấn Thử lại ngay.';

const INITIAL_REQUEST_TIMEOUT_MS = 28_000;
const POLL_INTERVAL_MS = 1_200;
const POLL_REQUEST_TIMEOUT_MS = 6_000;
export const JOB_MAX_WAIT_MS = 165_000;
export const OUTFIT_JOB_MAX_WAIT_MS = 240_000;

export function resolveTryOnJobMaxWaitMs(stepTotal?: number): number {
  return typeof stepTotal === 'number' &&
    Number.isFinite(stepTotal) &&
    stepTotal >= 2
    ? OUTFIT_JOB_MAX_WAIT_MS
    : JOB_MAX_WAIT_MS;
}

export const INSTANT_CACHE_BADGE = '⚡ Kết quả tức thì';
export const AI_VTON_BADGE = '✦ Thử Ảnh Chuẩn HD';
export const GENERATIVE_VTON_BADGE = '✦ Thử Đồ AI TryVibe';

const NON_NETWORK_TRYON_ERROR_CODES = new Set([
  'TRYON_REQUEST_TIMEOUT',
  'TRYON_JOB_TIMEOUT',
  'LOCAL_VTON_TIMEOUT',
  'UPSTREAM_TIMEOUT',
  'GATEWAY_TIMEOUT',
  'LOCAL_VTON_WORKER_BUSY',
  'LOCAL_VTON_CIRCUIT_OPEN',
  'LOCAL_VTON_INFERENCE_FAILED',
  'LOCAL_VTON_WEIGHTS_NOT_INSTALLED',
  'LOCAL_VTON_CANCELLED',
  'LOCAL_VTON_WORKER_OFFLINE',
  'AUTH_REQUIRED_FOR_SERVICE',
  'UNAUTHORIZED',
]);

export function isNetworkUnreachableError(
  statusCode: number | undefined,
  errorCode?: string,
  rawMessage?: string,
): boolean {
  const code = (errorCode ?? '').trim().toUpperCase();
  const msg = (rawMessage ?? '').toLowerCase();

  if (code && NON_NETWORK_TRYON_ERROR_CODES.has(code)) {
    return false;
  }
  if (statusCode === 504) {
    return false;
  }
  if (statusCode === 0 || code === 'BFF_UNREACHABLE') {
    return true;
  }
  if (
    msg.includes('failed to fetch') ||
    msg.includes('err_connection_refused') ||
    msg.includes('networkerror') ||
    msg.includes('load failed')
  ) {
    return true;
  }
  // Next.js `/bff/:path*` rewrite returns bare non-JSON 502 (or bare HTML 500 -> `Yêu cầu thất bại`)
  // when upstream BFF :4000 refuses connections.
  if (
    statusCode === 502 &&
    (!code || code === 'INTERNAL_ERROR' || code === 'DEPENDENCY_UNAVAILABLE')
  ) {
    return true;
  }
  if (
    statusCode === 500 &&
    code === 'INTERNAL_ERROR' &&
    (rawMessage ?? '').startsWith('Yêu cầu thất bại')
  ) {
    return true;
  }
  return false;
}

export class TryOnSynthesisError extends Error {
  public readonly code: string;
  public readonly statusCode: number | undefined;
  public readonly isNetworkUnreachable: boolean;
  public readonly quotaRefunded: boolean | undefined;

  constructor(
    message: string,
    code = 'TRYON_SYNTHESIS_FAILED',
    options?: {
      statusCode?: number;
      isNetworkUnreachable?: boolean;
      quotaRefunded?: boolean;
    },
  ) {
    super(message);
    this.name = 'TryOnSynthesisError';
    this.code = code;
    this.statusCode = options?.statusCode;
    this.isNetworkUnreachable =
      typeof options?.isNetworkUnreachable === 'boolean'
        ? options.isNetworkUnreachable
        : Boolean(options?.statusCode === 0 || code === 'BFF_UNREACHABLE');
    this.quotaRefunded = options?.quotaRefunded;
  }
}

export function createAbortError(
  message = 'Người dùng đã hủy tác vụ thử đồ AI.',
): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException(message, 'AbortError');
  }
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { name?: unknown };
  return candidate.name === 'AbortError';
}

function nowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function pickString(
  obj: Record<string, unknown>,
  ...keys: string[]
): string | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function pickNumber(
  obj: Record<string, unknown>,
  ...keys: string[]
): number | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isFinite(val)) {
      return val;
    }
    if (typeof val === 'string' && val.trim().length > 0) {
      const parsed = Number(val);
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
  }
  return undefined;
}

function pickBoolean(
  obj: Record<string, unknown>,
  ...keys: string[]
): boolean | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'boolean') {
      return val;
    }
  }
  return undefined;
}

function normalizeJobStatus(
  rawStatus: string | undefined,
): TryOnSynthesisJobStatus {
  const upper = (rawStatus ?? '').trim().toUpperCase();
  if (upper === 'COMPLETED' || upper === 'SYNTHESIZED' || upper === 'DONE') {
    return 'COMPLETED';
  }
  if (upper === 'FAILED' || upper === 'ERROR') {
    return 'FAILED';
  }
  if (upper === 'CANCELLED' || upper === 'CANCELED') {
    return 'CANCELLED';
  }
  if (upper === 'QUEUED' || upper === 'PENDING') {
    return 'QUEUED';
  }
  return 'PROCESSING';
}

function mapProgressToStageIndex(progressPct: number): number {
  if (progressPct >= 90) return 3;
  if (progressPct >= 60) return 2;
  if (progressPct >= 25) return 1;
  return 0;
}

function resolveSafeResultUrl(raw: Record<string, unknown>): string | undefined {
  const candidate = pickString(
    raw,
    'sanitizedMinioPresignedUrl',
    'sanitized_minio_presigned_url',
    'resultUrl',
    'result_url',
    'resultImageUrl',
    'result_image_url',
  );
  if (!candidate) return undefined;
  if (candidate.startsWith('/') || candidate.startsWith('data:image/')) {
    return candidate;
  }
  if (!isSanitizedTryOnResultUrl(candidate)) {
    return undefined;
  }
  // Rewrite local MinIO presigned URLs (`http://127.0.0.1:9000/...`) to same-origin
  // `/storage/...` so Safari never hits cross-origin fetch/download restrictions.
  return rewriteLocalMinioUrl(candidate);
}

export function resolveProviderBadge(
  provider: TryOnProviderId | undefined,
  rawBadge: string | undefined,
  cacheHit: boolean,
): string {
  if (cacheHit) {
    return rawBadge && rawBadge.trim().length > 0
      ? rawBadge.trim()
      : INSTANT_CACHE_BADGE;
  }
  if (rawBadge && rawBadge.trim().length > 0) {
    return rawBadge.trim();
  }
  const normalized = (provider ?? '').toLowerCase();
  if (
    normalized.includes('local_gpu') ||
    normalized.includes('local_catvton') ||
    normalized === 'catvton'
  ) {
    return '✦ Thử Ảnh Chuẩn HD';
  }
  if (normalized.includes('fashn')) {
    return '✦ Thử Ảnh Chuẩn HD';
  }
  if (normalized.includes('fal') || normalized.includes('catvton')) {
    return '✦ Thử Ảnh Chuẩn HD';
  }
  if (normalized.includes('hf_gradio') || normalized.includes('zerogpu')) {
    return '✦ Thử Ảnh Chuẩn HD';
  }
  if (normalized.includes('decart') || normalized.includes('webrtc') || normalized.includes('stream')) {
    return '✦ Gương Video Trực Tiếp';
  }
  return AI_VTON_BADGE;
}

function normalizeLiveVideoProvider(raw: unknown): LiveVideoProvider {
  if (
    raw === 'decart_lucy' ||
    raw === 'fal_lucy' ||
    raw === 'remote_gpu' ||
    raw === 'none'
  ) {
    return raw;
  }
  return 'none';
}

export interface EmitTryOnDemandSignalParams {
  productId: string;
  signalType: TryOnSignalType;
  skuId?: string;
  skuCode?: string;
  sizeCode?: string;
  sessionId?: string;
  headers?: Record<string, string>;
}

/**
 * Fires a non-blocking, privacy-safe Try-On telemetry event
 * (`LIVE_VIDEO_HOTSWAP`, `LIVE_VIDEO_SNAPSHOT`, etc.) to
 * `POST /bff/v1/storefront/tryon/signals`. Never throws or blocks rendering.
 */
export function emitTryOnDemandSignal(params: EmitTryOnDemandSignalParams): void {
  const productId = params.productId?.trim();
  if (!productId) return;

  const guestHeaders: Record<string, string> =
    typeof window !== 'undefined'
      ? { [HTTP_HEADERS.GUEST_SESSION_ID]: getOrCreateGuestSessionId() }
      : {};

  void apiFetch<unknown>(TRYON_SIGNALS_ENDPOINT, {
    method: 'POST',
    headers: {
      ...guestHeaders,
      ...(params.headers ?? {}),
    },
    skipAuthRefresh: true,
    timeoutMs: 3500,
    keepalive: true,
    body: JSON.stringify({
      productId,
      ...(params.skuId ? { skuId: params.skuId } : {}),
      ...(params.skuCode ? { skuCode: params.skuCode } : {}),
      ...(params.sizeCode ? { sizeCode: params.sizeCode } : {}),
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      signalType: params.signalType,
      eventType: params.signalType,
    }),
  }).catch(() => {
    // Strictly non-blocking telemetry
  });
}

function buildFallbackCapabilities(): StorefrontTryOnCapabilities {
  return {
    activeTier: TryOnProviderTier.UNCONFIGURED,
    realtimeVideoAvailable: false,
    hdImageVtonAvailable: false,
    activeProviders: [],
    maxStreamSeconds: TRYON_DEFAULT_MAX_STREAM_SECONDS,
    retentionSeconds: TRYON_DEFAULT_RETENTION_SECONDS,
    requiresPrivacyConsent: true,
    securityShieldsActive: [...TRYON_ZERO_TRUST_SHIELDS],
    localWorkerOnline: false,
    weightsReady: false,
    offlineMotionReelReady: false,
    cloudI2vReady: false,
    smoothLiveMirror60Fps: false,
    depth3dVideoReady: false,
    deviceBackend: undefined,
    loraLoaded: false,
    vramFreeMb: 0,
    gpuName: undefined,
    streamVtonAvailable: false,
    streamMaxSeconds: TRYON_STREAM_MAX_SECONDS,
    liveVideoProvider: 'none',
    liveVideoModel: DECART_DEFAULT_VTON_MODEL,
    liveVideoFreeSetupUrl: DECART_FREE_SETUP_URL,
  };
}

function normalizeActiveTier(raw: unknown): TryOnProviderTier {
  if (
    raw === TryOnProviderTier.TIER3_REALTIME_VIDEO_WEBRTC ||
    raw === TryOnProviderTier.TIER2_CLOUD_HD_IMAGE ||
    raw === TryOnProviderTier.TIER1_ZEROGPU_FREE ||
    raw === TryOnProviderTier.UNCONFIGURED
  ) {
    return raw;
  }
  return TryOnProviderTier.UNCONFIGURED;
}

/**
 * Fetches live Zero-Trust Generative VTON capabilities from
 * `GET /bff/v1/storefront/tryon/capabilities` including real Local GPU Worker `:4019`
 * health telemetry (`localWorkerOnline`, `gpuName`, `weightsReady`, `loraLoaded`, `vramFreeMb`)
 * and Stage 4 WebRTC readiness (`streamVtonAvailable`, `streamMaxSeconds`).
 */
export async function fetchTryOnCapabilities(
  headers?: Record<string, string>,
  options?: { force?: boolean },
): Promise<StorefrontTryOnCapabilities> {
  if (inFlightCapabilitiesPromise) {
    return inFlightCapabilitiesPromise;
  }
  if (
    !options?.force &&
    lastBffReachability === 'offline' &&
    Date.now() - lastCapabilitiesNetworkFailAt < CAPABILITIES_OFFLINE_BACKOFF_MS
  ) {
    return buildFallbackCapabilities();
  }

  let runPromise: Promise<StorefrontTryOnCapabilities> | null = null;
  runPromise = (async (): Promise<StorefrontTryOnCapabilities> => {
    try {
      const res = await apiFetch<Record<string, unknown>>(CAPABILITIES_ENDPOINT, {
        method: 'GET',
        headers,
        skipAuthRefresh: shouldSkipAuthRefreshForTryOn(),
        timeoutMs: 7_000,
      });
      if (!res.ok || !res.data || typeof res.data !== 'object') {
        if (
          isNetworkUnreachableError(
            res.status,
            res.error?.code,
            res.error?.message,
          )
        ) {
          markTryOnBffReachability('offline');
        } else {
          markTryOnBffReachability('online');
        }
        return buildFallbackCapabilities();
      }
      markTryOnBffReachability('online');
      const raw = asRecord(res.data);
      const activeProviders = Array.isArray(raw.activeProviders)
        ? raw.activeProviders.filter(
            (p): p is string => typeof p === 'string' && p.trim().length > 0,
          )
        : [];
      const securityShieldsActive = Array.isArray(raw.securityShieldsActive)
        ? raw.securityShieldsActive.filter(
            (s): s is string => typeof s === 'string' && s.trim().length > 0,
          )
        : [...TRYON_ZERO_TRUST_SHIELDS];

      const localWorkerOnline = pickBoolean(
        raw,
        'localWorkerOnline',
        'local_worker_online',
      );
      const weightsReady = pickBoolean(raw, 'weightsReady', 'weights_ready');
      const offlineMotionReelReady = pickBoolean(
        raw,
        'offlineMotionReelReady',
        'offline_motion_reel_ready',
      );
      const cloudI2vReady =
        pickBoolean(raw, 'cloudI2vReady', 'cloud_i2v_ready') ?? false;
      const inProcessCpuEngine =
        pickBoolean(raw, 'inProcessCpuEngine', 'in_process_cpu_engine') ?? false;
      const smoothLiveMirror60Fps = pickBoolean(
        raw,
        'smoothLiveMirror60Fps',
        'smooth_live_mirror_60fps',
      );
      const depth3dVideoReady = pickBoolean(
        raw,
        'depth3dVideoReady',
        'depth_3d_video_ready',
      );
      const rawDeviceBackend = pickString(
        raw,
        'deviceBackend',
        'device_backend',
      )?.toLowerCase();
      const deviceBackend: 'cuda' | 'mps' | 'cpu' | undefined =
        rawDeviceBackend === 'cuda' ||
        rawDeviceBackend === 'mps' ||
        rawDeviceBackend === 'cpu'
          ? rawDeviceBackend
          : undefined;
      const loraLoaded = pickBoolean(raw, 'loraLoaded', 'lora_loaded');
      const vramFreeMb = pickNumber(raw, 'vramFreeMb', 'vram_free_mb');
      const gpuName = pickString(raw, 'gpuName', 'gpu_name');
      const rawLiveProvider = pickString(
        raw,
        'liveVideoProvider',
        'live_video_provider',
      );
      const liveVideoModel =
        pickString(raw, 'liveVideoModel', 'live_video_model') ??
        DECART_DEFAULT_VTON_MODEL;
      const liveVideoFreeSetupUrl =
        pickString(raw, 'liveVideoFreeSetupUrl', 'live_video_free_setup_url') ??
        DECART_FREE_SETUP_URL;
      const streamVtonAvailable =
        pickBoolean(raw, 'streamVtonAvailable', 'stream_vton_available') ??
        Boolean(raw.realtimeVideoAvailable);
      const liveVideoProvider: LiveVideoProvider = rawLiveProvider
        ? normalizeLiveVideoProvider(rawLiveProvider)
        : streamVtonAvailable
          ? 'decart_lucy'
          : 'none';
      const streamMaxSeconds =
        pickNumber(
          raw,
          'streamMaxSeconds',
          'stream_max_seconds',
          'maxStreamSeconds',
        ) ?? TRYON_STREAM_MAX_SECONDS;

      const capabilities: StorefrontTryOnCapabilities = {
        activeTier: normalizeActiveTier(raw.activeTier),
        realtimeVideoAvailable: Boolean(
          raw.realtimeVideoAvailable || streamVtonAvailable,
        ),
        hdImageVtonAvailable: Boolean(raw.hdImageVtonAvailable),
        activeProviders,
        maxStreamSeconds:
          pickNumber(raw, 'maxStreamSeconds') ?? TRYON_DEFAULT_MAX_STREAM_SECONDS,
        retentionSeconds:
          pickNumber(raw, 'retentionSeconds') ?? TRYON_DEFAULT_RETENTION_SECONDS,
        requiresPrivacyConsent: true,
        securityShieldsActive:
          securityShieldsActive.length > 0
            ? securityShieldsActive
            : [...TRYON_ZERO_TRUST_SHIELDS],
        ...(typeof localWorkerOnline === 'boolean' ? { localWorkerOnline } : {}),
        ...(typeof weightsReady === 'boolean' ? { weightsReady } : {}),
        ...(typeof offlineMotionReelReady === 'boolean'
          ? { offlineMotionReelReady }
          : {}),
        cloudI2vReady,
        ...(inProcessCpuEngine ? { inProcessCpuEngine: true } : {}),
        ...(typeof smoothLiveMirror60Fps === 'boolean'
          ? { smoothLiveMirror60Fps }
          : {}),
        ...(typeof depth3dVideoReady === 'boolean' ? { depth3dVideoReady } : {}),
        ...(deviceBackend ? { deviceBackend } : {}),
        ...(typeof loraLoaded === 'boolean' ? { loraLoaded } : {}),
        ...(typeof vramFreeMb === 'number' ? { vramFreeMb } : {}),
        ...(gpuName ? { gpuName } : {}),
        streamVtonAvailable,
        streamMaxSeconds,
        liveVideoProvider,
        liveVideoModel,
        liveVideoFreeSetupUrl,
      };
      cachedCapabilitiesSnapshot = capabilities;
      return capabilities;
    } catch {
      markTryOnBffReachability('offline');
      return buildFallbackCapabilities();
    } finally {
      if (inFlightCapabilitiesPromise === runPromise) {
        inFlightCapabilitiesPromise = null;
      }
    }
  })();

  inFlightCapabilitiesPromise = runPromise;
  return runPromise;
}

/**
 * Calls `POST /bff/v1/storefront/tryon/garment/parse-multilayer` to split any dropped/pasted
 * multi-layer garment or editorial photo into discrete wearable layers (`UPPER`, `LOWER`,
 * `OUTERWEAR`, `OVERALL`, `AO_DAI`) with dominant color swatches and in-stock TryVibe catalog suggestions.
 */
export async function parseMultilayerGarment(
  payload: ParseMultilayerRequest,
  headers?: Record<string, string>,
): Promise<ParseMultilayerResponse> {
  const res = await apiFetch<ParseMultilayerResponse>(MULTILAYER_PARSE_ENDPOINT, {
    method: 'POST',
    headers,
    skipAuthRefresh: shouldSkipAuthRefreshForTryOn(),
    timeoutMs: 18_000,
    body: JSON.stringify({
      ...(payload.imageDataUrl ? { imageDataUrl: payload.imageDataUrl } : {}),
      ...(payload.imageUrl ? { imageUrl: payload.imageUrl } : {}),
      maxSuggestions: payload.maxSuggestions ?? 3,
    }),
  });

  if (!res.ok || !res.data) {
    return {
      ok: false,
      backend: 'unavailable',
      latencyMs: 0,
      layers: [],
      errorCode: res.error?.code ?? 'MULTILAYER_PARSE_FAILED',
      message:
        res.error?.message ||
        'Không thể tách lớp trang phục lúc này — hãy thử kéo thả trực tiếp sản phẩm từ Tủ đồ TryVibe.',
    };
  }

  return {
    ok: Boolean(res.data.ok),
    backend: res.data.backend || 'segformer_onnx',
    latencyMs: typeof res.data.latencyMs === 'number' ? res.data.latencyMs : 0,
    layers: Array.isArray(res.data.layers) ? res.data.layers : [],
    errorCode: res.data.errorCode ?? null,
    message: res.data.message ?? null,
  };
}

function normalizeDetectedSlot(
  raw: unknown,
  fallback: TryOnGarmentSlot = 'upper',
): TryOnGarmentSlot {
  if (
    raw === 'upper' ||
    raw === 'lower' ||
    raw === 'onePiece' ||
    raw === 'outerwear'
  ) {
    return raw;
  }
  if (typeof raw === 'string') {
    const upper = raw.trim().toUpperCase();
    if (upper === 'LOWER' || upper === 'BOTTOM') return 'lower';
    if (upper === 'OVERALL' || upper === 'ONE_PIECE' || upper === 'ONEPIECE' || upper === 'DRESS' || upper === 'AO_DAI') {
      return 'onePiece';
    }
    if (upper === 'OUTERWEAR') return 'outerwear';
    if (upper === 'UPPER' || upper === 'TOP') return 'upper';
  }
  return fallback;
}

function normalizeSleeveStyle(raw: unknown): GarmentSleeveStyle {
  if (
    raw === 'short_sleeve' ||
    raw === 'long_sleeve' ||
    raw === 'sleeveless'
  ) {
    return raw;
  }
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase();
    if (lower.includes('sleeveless') || lower.includes('tank')) return 'sleeveless';
    if (lower.includes('long')) return 'long_sleeve';
  }
  return 'short_sleeve';
}

function normalizeGarmentBounds(raw: unknown): NormalizedGarmentBounds {
  const obj = asRecord(raw);
  const clamp01 = (v: number | undefined, def: number): number =>
    typeof v === 'number' && Number.isFinite(v)
      ? Math.max(0, Math.min(1, v))
      : def;
  const x0 = clamp01(pickNumber(obj, 'x0'), 0.12);
  const y0 = clamp01(pickNumber(obj, 'y0'), 0.08);
  const x1 = clamp01(pickNumber(obj, 'x1'), 0.88);
  const y1 = clamp01(pickNumber(obj, 'y1'), 0.92);
  return {
    x0: Math.min(x0, x1 - 0.02),
    y0: Math.min(y0, y1 - 0.02),
    x1: Math.max(x1, x0 + 0.02),
    y1: Math.max(y1, y0 + 0.02),
  };
}

export interface ScanPhysicalGarmentClientResult {
  ok: boolean;
  status: number;
  data: ScanPhysicalGarmentResponse | null;
  errorCode: string | null;
  message: string | null;
}

/**
 * Calls `POST /bff/v1/storefront/tryon/garment/scan` to segment a physical garment
 * held in front of the camera (or a dropped/pasted lookbook photo), removing hands
 * and room background completely into `garmentRgbaDataUrl` + `garmentStudioDataUrl`.
 */
export async function scanPhysicalGarmentDetailed(
  payload: ScanPhysicalGarmentRequest,
  headers?: Record<string, string>,
  signal?: AbortSignal,
): Promise<ScanPhysicalGarmentClientResult> {
  const linked = createLinkedSignal(signal, 18_000);
  try {
    const res = await apiFetch<Record<string, unknown>>(GARMENT_SCAN_ENDPOINT, {
      method: 'POST',
      headers,
      skipAuthRefresh: shouldSkipAuthRefreshForTryOn(),
      timeoutMs: 18_000,
      signal: linked.signal,
      body: JSON.stringify({
        imageBase64: payload.imageBase64,
        ...(payload.hintSlot ? { hintSlot: payload.hintSlot } : {}),
      }),
    });

    if (!res.ok || !res.data || typeof res.data !== 'object') {
      return {
        ok: false,
        status: res.status,
        data: null,
        errorCode: res.error?.code ?? 'GARMENT_SCAN_FAILED',
        message:
          res.error?.message ||
          (res.status === 422
            ? 'Chưa nhận diện rõ đường viền trang phục — hãy giơ phẳng chiếc áo/quần vào giữa khung đủ sáng.'
            : 'Máy chủ tách nền trang phục tạm bận — bạn có thể quét lại hoặc dùng ảnh tách nhanh trên trình duyệt.'),
      };
    }

    const raw = asRecord(res.data);
    const garmentRgbaDataUrl = pickString(
      raw,
      'garmentRgbaDataUrl',
      'garment_rgba_data_url',
    );
    const garmentStudioDataUrl =
      pickString(raw, 'garmentStudioDataUrl', 'garment_studio_data_url') ??
      garmentRgbaDataUrl;

    if (!garmentRgbaDataUrl || !garmentStudioDataUrl) {
      return {
        ok: false,
        status: 422,
        data: null,
        errorCode: 'EMPTY_GARMENT_CUTOUT',
        message:
          'Không tìm thấy vùng trang phục rõ nét trong khung hình — vui lòng giơ áo/quần gần hơn một chút.',
      };
    }

    const parsedData: ScanPhysicalGarmentResponse = {
      garmentRgbaDataUrl,
      garmentStudioDataUrl,
      detectedSlot: normalizeDetectedSlot(
        raw.detectedSlot ?? raw.detected_slot,
        payload.hintSlot ?? 'upper',
      ),
      sleeveStyle: normalizeSleeveStyle(raw.sleeveStyle ?? raw.sleeve_style),
      sharpnessScore:
        pickNumber(raw, 'sharpnessScore', 'sharpness_score') ?? 100,
      coverageRatio:
        pickNumber(raw, 'coverageRatio', 'coverage_ratio') ?? 0.35,
      garmentBounds: normalizeGarmentBounds(
        raw.garmentBounds ?? raw.garment_bounds,
      ),
    };

    return {
      ok: true,
      status: res.status,
      data: parsedData,
      errorCode: null,
      message: null,
    };
  } catch (err) {
    if (isAbortError(err) || signal?.aborted) {
      return {
        ok: false,
        status: 0,
        data: null,
        errorCode: 'ABORTED',
        message: 'Đã hủy tác vụ quét trang phục.',
      };
    }
    return {
      ok: false,
      status: 0,
      data: null,
      errorCode: 'GARMENT_SCAN_UNREACHABLE',
      message:
        'Đang chuyển sang chuẩn hóa nhanh trang phục ngay trên trình duyệt.',
    };
  } finally {
    linked.cleanup();
  }
}

export async function scanPhysicalGarment(
  payload: ScanPhysicalGarmentRequest,
  headers?: Record<string, string>,
  signal?: AbortSignal,
): Promise<ScanPhysicalGarmentResponse | null> {
  const res = await scanPhysicalGarmentDetailed(payload, headers, signal);
  return res.ok ? res.data : null;
}

/**
 * Converts a `data:image/...` string, relative `/...` path, or presigned MinIO URL
 * into a clean `data:image/...;base64,...` payload suitable for `extractFittedGarmentLayer`.
 */
export async function convertImageSourceToBase64DataUrl(
  sourceUrl: string,
  signal?: AbortSignal,
): Promise<string> {
  const trimmed = sourceUrl.trim();
  if (!trimmed) {
    throw new Error('Thiếu dữ liệu ảnh đầu vào để tách lớp nếp vải AI.');
  }
  if (trimmed.startsWith('data:image/')) {
    return trimmed;
  }

  const headers = new Headers();
  if (trimmed.startsWith('/bff/')) {
    headers.set(HTTP_HEADERS.GUEST_SESSION_ID, getOrCreateGuestSessionId());
    const token = getStoredSession()?.accessToken;
    if (token) headers.set(HTTP_HEADERS.AUTHORIZATION, `Bearer ${token}`);
  }
  const resp = await fetch(trimmed, {
    mode: 'cors',
    credentials: trimmed.startsWith('/') ? 'include' : 'omit',
    headers,
    signal,
  });
  if (!resp.ok) {
    throw new Error(`Không thể tải ảnh kết quả thử đồ AI (HTTP ${resp.status}).`);
  }
  const blob = await resp.blob();

  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string' && reader.result.startsWith('data:')) {
        resolve(reader.result);
      } else {
        reject(new Error('Không thể mã hóa base64 ảnh kết quả AI.'));
      }
    };
    reader.onerror = () =>
      reject(new Error('Lỗi đọc luồng ảnh kết quả AI trên trình duyệt.'));
    reader.readAsDataURL(blob);
  });
}

/** Results are stored encrypted: load them once as the signed-in owner, `<img src>` cannot send a token. */
export async function loadTryOnResultImage(
  resultUrl: string,
  signal?: AbortSignal,
): Promise<string> {
  return resultUrl.startsWith('/bff/')
    ? convertImageSourceToBase64DataUrl(resultUrl, signal)
    : resultUrl;
}

/**
 * Calls `POST /bff/v1/storefront/tryon/garment/extract-fitted-layer` to isolate the
 * neural-draped garment RGBA layer (`768x1024`) from a Stage 2 CatVTON synthesized portrait
 * so `LocalLiveMirrorEngine` can bind Mode B (`Neural Anchor Rig`) at 30–60 FPS.
 */
export async function extractFittedGarmentLayer(
  payload: ExtractFittedLayerRequest,
  headers?: Record<string, string>,
  signal?: AbortSignal,
): Promise<ExtractFittedLayerResponse | null> {
  const linked = createLinkedSignal(signal, 22_000);
  try {
    const imageBase64 = await convertImageSourceToBase64DataUrl(
      payload.imageBase64,
      linked.signal,
    );
    const res = await apiFetch<Record<string, unknown>>(
      EXTRACT_FITTED_LAYER_ENDPOINT,
      {
        method: 'POST',
        headers,
        skipAuthRefresh: shouldSkipAuthRefreshForTryOn(),
        timeoutMs: 22_000,
        signal: linked.signal,
        body: JSON.stringify({
          imageBase64,
          slot: payload.slot,
        }),
      },
    );

    if (!res.ok || !res.data || typeof res.data !== 'object') {
      return null;
    }

    const raw = asRecord(res.data);
    const fittedRgbaDataUrl = pickString(
      raw,
      'fittedRgbaDataUrl',
      'fitted_rgba_data_url',
      'garmentRgbaDataUrl',
    );
    if (!fittedRgbaDataUrl) {
      return null;
    }

    return {
      fittedRgbaDataUrl,
      detectedSlot: normalizeDetectedSlot(
        raw.detectedSlot ?? raw.detected_slot,
        payload.slot,
      ),
      sleeveStyle: normalizeSleeveStyle(raw.sleeveStyle ?? raw.sleeve_style),
      coverageRatio: pickNumber(raw, 'coverageRatio', 'coverage_ratio') ?? 0.3,
      garmentBounds: normalizeGarmentBounds(
        raw.garmentBounds ?? raw.garment_bounds,
      ),
    };
  } catch {
    return null;
  } finally {
    linked.cleanup();
  }
}

export type MotionReelPreset =
  | 'editorial_sway'
  | 'runway_zoom'
  | 'gentle_breeze'
  | 'depth_orbit';

export type MotionReelClothType =
  | 'upper'
  | 'lower'
  | 'overall'
  | 'outerwear'
  | 'ao_dai';

export type MotionReelMode = 'offline_2_5d' | 'cloud_i2v' | 'auto';

export interface MotionReelRequestParams {
  imageDataUrl: string;
  clothType?: MotionReelClothType;
  preset?: MotionReelPreset;
  durationSeconds?: number;
  fps?: number;
  outputFormat?: 'webp' | 'mp4';
  mode?: MotionReelMode;
  motionPrompt?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export interface MotionReelResponse {
  ok: boolean;
  motionDataUrl: string;
  contentType: string;
  format: 'webp' | 'mp4';
  width: number;
  height: number;
  frameCount: number;
  fps: number;
  durationSeconds: number;
  preset: MotionReelPreset;
  depthBackend: string;
  engine?: string;
  mode?: MotionReelMode;
  vramPeakMb?: number;
  latencyMs: number;
  zeroPiiRamOnly: boolean;
}

function normalizeMotionReelPreset(
  raw: string | undefined,
  fallback: MotionReelPreset,
): MotionReelPreset {
  if (
    raw === 'editorial_sway' ||
    raw === 'runway_zoom' ||
    raw === 'gentle_breeze' ||
    raw === 'depth_orbit'
  ) {
    return raw;
  }
  return fallback;
}

/**
 * Stage 2A 100% Offline 0-VND 2.5D Lookbook Motion Reel client.
 * Converts any HTTP/relative/presigned try-on still result into an in-memory `data:` URL
 * (Zero-PII RAM-only) and calls `POST /bff/v1/storefront/tryon/animate-still`.
 */
export async function requestOfflineMotionReel(
  params: MotionReelRequestParams,
): Promise<MotionReelResponse> {
  const {
    imageDataUrl,
    clothType = 'upper',
    preset = 'editorial_sway',
    durationSeconds = 3.0,
    mode,
    motionPrompt,
    headers,
    signal,
  } = params;

  const isCloudRequest = mode === 'cloud_i2v' || mode === 'auto';
  const fps = params.fps ?? (mode === 'cloud_i2v' ? 12 : 18);
  const outputFormat: 'webp' | 'mp4' =
    params.outputFormat ?? (mode === 'cloud_i2v' ? 'mp4' : 'webp');
  const timeoutMs = isCloudRequest ? 98_000 : 48_000;

  if (signal?.aborted) {
    throw createAbortError('Đã hủy tạo Ảnh Động 2.5D.');
  }

  const linked = createLinkedSignal(signal, timeoutMs);
  try {
    const imageBase64 = await convertImageSourceToBase64DataUrl(
      imageDataUrl,
      linked.signal,
    );

    if (signal?.aborted) {
      throw createAbortError('Đã hủy tạo Ảnh Động 2.5D.');
    }

    const guestHeaders: Record<string, string> =
      typeof window !== 'undefined'
        ? { [HTTP_HEADERS.GUEST_SESSION_ID]: getOrCreateGuestSessionId() }
        : {};

    const trimmedPrompt = motionPrompt?.trim();
    const res = await apiFetch<Record<string, unknown>>(ANIMATE_STILL_ENDPOINT, {
      method: 'POST',
      headers: {
        ...guestHeaders,
        ...(headers ?? {}),
      },
      skipAuthRefresh: shouldSkipAuthRefreshForTryOn(),
      signal: linked.signal,
      timeoutMs,
      body: JSON.stringify({
        imageBase64,
        clothType,
        preset,
        durationSeconds,
        fps,
        outputFormat,
        ...(mode ? { mode } : {}),
        ...(trimmedPrompt ? { motionPrompt: trimmedPrompt } : {}),
      }),
    });

    if (signal?.aborted) {
      throw createAbortError('Đã hủy tạo Ảnh Động 2.5D.');
    }

    if (linked.didTimeout() && !res.ok && res.status === 0) {
      throw new TryOnSynthesisError(
        mapVietnameseErrorMessage(504, 'TRYON_REQUEST_TIMEOUT', undefined),
        'TRYON_REQUEST_TIMEOUT',
        { statusCode: 504, isNetworkUnreachable: false, quotaRefunded: false },
      );
    }

    if (!res.ok || !res.data || typeof res.data !== 'object') {
      const networkUnreachable = isNetworkUnreachableError(
        res.status,
        res.error?.code,
        res.error?.message,
      );
      const code: string = networkUnreachable
        ? 'BFF_UNREACHABLE'
        : String(
            res.error?.code ??
              (res.status === 503
                ? mode === 'cloud_i2v'
                  ? 'REMOTE_STREAM_GPU_REQUIRED'
                  : 'LOCAL_VTON_UNAVAILABLE'
                : 'ANIMATE_STILL_FAILED'),
          );
      const message =
        mode === 'cloud_i2v' &&
        (res.status === 503 ||
          code === 'VIDEO_WEIGHTS_NOT_INSTALLED' ||
          code === 'REMOTE_GPU_INSUFFICIENT_VRAM' ||
          code === 'REMOTE_STREAM_GPU_REQUIRED')
          ? 'Cloud GPU tạo Video AI Thật (:4029) chưa sẵn sàng. Bạn có thể chuyển sang chế độ 2.5D Offline (0₫) ngay bên cạnh.'
          : res.status === 503 || code === 'LOCAL_VTON_UNAVAILABLE'
            ? 'Worker tạo Ảnh Động 2.5D Offline (:4019) tạm thời chưa sẵn sàng. Ảnh tĩnh HD của bạn vẫn được giữ nguyên.'
            : mapVietnameseErrorMessage(
                res.status,
                res.error?.code,
                res.error?.message,
              );
      throw new TryOnSynthesisError(message, code, {
        statusCode: res.status,
        isNetworkUnreachable: networkUnreachable,
      });
    }

    const raw = asRecord(res.data);
    const motionDataUrl = pickString(raw, 'motionDataUrl', 'motion_data_url');
    if (
      !motionDataUrl ||
      (!motionDataUrl.startsWith('data:image/') &&
        !motionDataUrl.startsWith('data:video/'))
    ) {
      throw new TryOnSynthesisError(
        'Dữ liệu Ảnh Động / Video AI trả về không hợp lệ. Vui lòng thử lại.',
        'ANIMATE_STILL_INVALID_OUTPUT',
        { statusCode: res.status },
      );
    }

    const contentType =
      pickString(raw, 'contentType', 'content_type') ??
      (motionDataUrl.startsWith('data:video/') ? 'video/mp4' : 'image/webp');
    const rawFormat = pickString(raw, 'format')?.toLowerCase();
    const resolvedFormat: 'webp' | 'mp4' =
      rawFormat === 'mp4' || contentType.startsWith('video/') ? 'mp4' : 'webp';
    const rawMode = pickString(raw, 'mode');
    const resolvedMode: MotionReelMode | undefined =
      rawMode === 'cloud_i2v' || rawMode === 'offline_2_5d' || rawMode === 'auto'
        ? rawMode
        : mode;

    return {
      ok: pickBoolean(raw, 'ok') ?? true,
      motionDataUrl,
      contentType,
      format: resolvedFormat,
      width: pickNumber(raw, 'width') ?? 576,
      height: pickNumber(raw, 'height') ?? 768,
      frameCount:
        pickNumber(raw, 'frameCount', 'frame_count') ??
        Math.round(durationSeconds * fps),
      fps: pickNumber(raw, 'fps') ?? fps,
      durationSeconds:
        pickNumber(raw, 'durationSeconds', 'duration_seconds') ??
        durationSeconds,
      preset: normalizeMotionReelPreset(pickString(raw, 'preset'), preset),
      depthBackend:
        pickString(raw, 'depthBackend', 'depth_backend', 'engine') ??
        'segformer_silhouette_2_5d',
      engine: pickString(raw, 'engine'),
      mode: resolvedMode,
      vramPeakMb: pickNumber(raw, 'vramPeakMb', 'vram_peak_mb'),
      latencyMs: pickNumber(raw, 'latencyMs', 'latency_ms') ?? 0,
      zeroPiiRamOnly:
        pickBoolean(raw, 'zeroPiiRamOnly', 'zero_pii_ram_only') ?? true,
    };
  } catch (err) {
    if (signal?.aborted) {
      throw createAbortError('Đã hủy tạo Ảnh Động 2.5D.');
    }
    if (linked.didTimeout()) {
      throw new TryOnSynthesisError(
        mapVietnameseErrorMessage(504, 'TRYON_REQUEST_TIMEOUT', undefined),
        'TRYON_REQUEST_TIMEOUT',
        { statusCode: 504, isNetworkUnreachable: false, quotaRefunded: false },
      );
    }
    if (isAbortError(err)) {
      throw createAbortError('Đã hủy tạo Ảnh Động 2.5D.');
    }
    if (err instanceof TryOnSynthesisError) {
      throw err;
    }
    const rawMsg = err instanceof Error ? err.message : String(err ?? '');
    throw new TryOnSynthesisError(
      rawMsg && !/failed to fetch|networkerror/i.test(rawMsg)
        ? rawMsg
        : 'Không thể kết nối dịch vụ tạo Ảnh Động 2.5D Offline lúc này. Ảnh tĩnh HD của bạn vẫn được giữ nguyên.',
      'LOCAL_VTON_UNAVAILABLE',
    );
  } finally {
    linked.cleanup();
  }
}

/**
 * Negotiates a Stage 4 WebRTC Live Video Mirror session via
 * `POST /bff/v1/storefront/tryon/stream/offer`. Gracefully preserves honest
 * `503 REMOTE_STREAM_GPU_REQUIRED` fallback responses on 4 GB laptop GPUs.
 */
export async function requestLiveStreamOffer(
  payload: TryOnStreamOffer,
  headers?: Record<string, string>,
): Promise<TryOnStreamAnswer> {
  const res = await apiFetch<TryOnStreamAnswer>(STREAM_OFFER_ENDPOINT, {
    method: 'POST',
    headers,
    skipAuthRefresh: true,
    timeoutMs: 12_000,
    body: JSON.stringify(payload),
  });

  if (res.data && typeof res.data === 'object') {
    return {
      ok: Boolean(res.ok && res.data.ok),
      sessionId: res.data.sessionId ?? payload.sessionId,
      sdp: res.data.sdp ?? null,
      type: res.data.type,
      iceServers: res.data.iceServers,
      streamMaxSeconds:
        typeof res.data.streamMaxSeconds === 'number' && res.data.streamMaxSeconds > 0
          ? Math.min(TRYON_STREAM_MAX_SECONDS, res.data.streamMaxSeconds)
          : TRYON_STREAM_MAX_SECONDS,
      expiresAt: res.data.expiresAt ?? null,
      code: res.data.code ?? res.error?.code ?? null,
      message: res.data.message ?? res.error?.message ?? null,
      fallbackMode: res.data.fallbackMode ?? null,
    };
  }

  return {
    ok: false,
    sessionId: payload.sessionId,
    sdp: null,
    streamMaxSeconds: TRYON_STREAM_MAX_SECONDS,
    code:
      res.error?.code ??
      (res.status === 503 ? 'REMOTE_STREAM_GPU_REQUIRED' : 'STREAM_OFFER_UNAVAILABLE'),
    message:
      res.error?.message ||
      'Gương Video Trực Tiếp hiện đang tạm bận. Bạn có thể chuyển sang chế độ Thử Ảnh Chuẩn HD ngay bên cạnh.',
    fallbackMode: 'OFFLINE_CATVTON_4GB',
  };
}

export interface LiveStreamTokenResult extends TryOnStreamTokenResponse {
  status: number;
}

/**
 * Mints a short-lived ephemeral WebRTC Live Video client token from
 * `POST /bff/v1/storefront/tryon/stream/token` while keeping master provider
 * credentials strictly server-side. Preserves structured `503` setup guidance
 * and `429` daily Free-Credit Saver cap payloads cleanly.
 */
export async function requestLiveStreamToken(
  payload: TryOnStreamTokenRequest,
  headers?: Record<string, string>,
  endpoint: string = STREAM_TOKEN_ENDPOINT,
): Promise<LiveStreamTokenResult> {
  const reqHeaders = new Headers({
    Accept: 'application/json',
    'Content-Type': 'application/json',
  });

  if (typeof window !== 'undefined') {
    const session = getStoredSession();
    if (session?.accessToken) {
      reqHeaders.set(HTTP_HEADERS.AUTHORIZATION, `Bearer ${session.accessToken}`);
    }
    if (session?.csrfToken) {
      reqHeaders.set(HTTP_HEADERS.CSRF_TOKEN, session.csrfToken);
    }
    reqHeaders.set(HTTP_HEADERS.GUEST_SESSION_ID, getOrCreateGuestSessionId());
  }

  if (headers) {
    Object.entries(headers).forEach(([k, v]) => {
      if (v) reqHeaders.set(k, v);
    });
  }

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      credentials: 'include',
      headers: reqHeaders,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });

    let parsedJson: Record<string, unknown> = {};
    try {
      const raw = (await response.json()) as unknown;
      parsedJson = asRecord(raw);
    } catch {
      parsedJson = {};
    }

    const nestedData = asRecord(parsedJson.data);
    const nestedError = asRecord(parsedJson.error);
    const body =
      Object.keys(nestedData).length > 0
        ? { ...parsedJson, ...nestedData }
        : parsedJson;

    const okFlag = Boolean(
      response.ok &&
        (pickBoolean(body, 'ok') ?? pickBoolean(parsedJson, 'success') ?? true),
    );
    const apiKey = pickString(body, 'apiKey', 'api_key', 'token');
    const provider = normalizeLiveVideoProvider(
      pickString(body, 'provider') ?? (okFlag && apiKey ? 'decart_lucy' : 'none'),
    );
    const model =
      pickString(body, 'model', 'liveVideoModel') ?? DECART_DEFAULT_VTON_MODEL;
    const streamMaxSeconds = Math.min(
      TRYON_STREAM_MAX_SECONDS,
      Math.max(
        10,
        pickNumber(body, 'streamMaxSeconds', 'stream_max_seconds') ??
          TRYON_STREAM_MAX_SECONDS,
      ),
    );
    const expiresAt = pickString(body, 'expiresAt', 'expires_at');
    const freeSetupUrl =
      pickString(body, 'freeSetupUrl', 'free_setup_url') ?? DECART_FREE_SETUP_URL;
    const fallbackMode = pickString(body, 'fallbackMode', 'fallback_mode');
    const code =
      pickString(body, 'code') ?? pickString(nestedError, 'code');
    const message =
      pickString(body, 'message') ?? pickString(nestedError, 'message');
    const dailyRemaining = pickNumber(
      body,
      'dailyRemaining',
      'daily_remaining',
    );
    const dailyLimit = pickNumber(body, 'dailyLimit', 'daily_limit');

    return {
      ok: Boolean(okFlag && apiKey),
      status: response.status,
      provider,
      model,
      ...(apiKey ? { apiKey } : {}),
      ...(expiresAt ? { expiresAt } : {}),
      streamMaxSeconds,
      freeSetupUrl,
      ...(fallbackMode ? { fallbackMode } : {}),
      ...(code ? { code } : {}),
      ...(message ? { message } : {}),
      ...(typeof dailyRemaining === 'number' ? { dailyRemaining } : {}),
      ...(typeof dailyLimit === 'number' ? { dailyLimit } : {}),
    };
  } catch {
    return {
      ok: false,
      status: 0,
      provider: 'none',
      model: DECART_DEFAULT_VTON_MODEL,
      streamMaxSeconds: TRYON_STREAM_MAX_SECONDS,
      freeSetupUrl: DECART_FREE_SETUP_URL,
      fallbackMode: 'SELF_HOSTED_OFFLINE_HD',
      code: 'STREAM_TOKEN_NETWORK_ERROR',
      message:
        'Hệ thống Gương Video Trực Tiếp đang bận. Bạn có thể chuyển sang chế độ Thử Ảnh Chuẩn HD ngay bên cạnh.',
    };
  }
}

function createLinkedSignal(
  externalSignal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; didTimeout: () => boolean; cleanup: () => void } {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const onExternalAbort = () => {
    controller.abort();
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    },
  };
}

function sendFireAndForgetCancel(jobId: string): void {
  const url = `${JOBS_BASE_ENDPOINT}/${encodeURIComponent(jobId)}/cancel`;
  void apiFetch<unknown>(url, {
    method: 'POST',
    timeoutMs: 4000,
    skipAuthRefresh: true,
    keepalive: true,
    body: JSON.stringify({ reason: 'USER_CANCELLED' }),
  }).catch(() => {
    // Ignore cancel network errors
  });
}

export function mapVietnameseErrorMessage(
  statusCode: number,
  errorCode: string | undefined,
  rawMessage: string | undefined,
): string {
  const code = (errorCode ?? '').trim().toUpperCase();
  if (
    code === 'LOCAL_VTON_TIMEOUT' ||
    code === 'TRYON_JOB_TIMEOUT' ||
    code === 'UPSTREAM_TIMEOUT' ||
    code === 'TRYON_REQUEST_TIMEOUT' ||
    code === 'GATEWAY_TIMEOUT'
  ) {
    return 'Phiên thử đồ AI mất nhiều thời gian hơn dự kiến.';
  }
  if (code === 'LOCAL_VTON_WORKER_BUSY' || code === 'LOCAL_VTON_CIRCUIT_OPEN') {
    return 'Phòng thử đồ AI đang xử lý phiên khác, vui lòng thử lại sau vài giây.';
  }
  if (code === 'LOCAL_VTON_INFERENCE_FAILED') {
    return 'GPU gặp sự cố tạm thời khi dựng ảnh thử đồ AI.';
  }
  if (code === 'LOCAL_VTON_WEIGHTS_NOT_INSTALLED') {
    return 'Mô hình AI thử đồ cục bộ chưa được cài đặt đầy đủ trọng số.';
  }
  if (code === 'LOCAL_VTON_CANCELLED') {
    return 'Phiên thử đồ AI đã được hủy.';
  }
  if (
    code === 'LOCAL_VTON_WORKER_OFFLINE' ||
    (statusCode === 503 && code.includes('WORKER_OFFLINE'))
  ) {
    return 'Không thể kết nối tới máy chủ xử lý thử đồ AI.';
  }
  if (statusCode === 504) {
    return 'Phiên thử đồ AI mất nhiều thời gian hơn dự kiến.';
  }
  if (isNetworkUnreachableError(statusCode, errorCode, rawMessage)) {
    return BFF_OFFLINE_GUIDANCE;
  }
  if (
    statusCode === 401 ||
    code === 'AUTH_REQUIRED_FOR_SERVICE' ||
    code === 'UNAUTHORIZED'
  ) {
    return 'Vui lòng đăng nhập thành viên TryVibe để sử dụng Phòng Thử Đồ AI.';
  }
  if (code === 'INVALID_IMAGE_MAGIC_BYTES') {
    return 'Định dạng ảnh không hợp lệ. Hệ thống chỉ chấp nhận ảnh JPEG, PNG hoặc WebP dưới 10MB.';
  }
  if (code === 'PRIVACY_CONSENT_REQUIRED') {
    return 'Vui lòng tích chọn đồng ý bảo mật riêng tư 15 phút trước khi bắt đầu thử đồ AI.';
  }
  if (code === 'UNTRUSTED_AI_PROVIDER_BLOCKED') {
    return 'Hệ thống thử đồ AI đang bận, vui lòng thử lại sau giây lát.';
  }
  if (code === 'SSRF_URL_BLOCKED') {
    return 'Đường dẫn ảnh không hợp lệ. Vui lòng chọn ảnh khác để thử đồ.';
  }
  if (code === 'POSE_TOO_CLOSE') {
    return 'Bạn đang đứng quá gần khung hình. Vui lòng lùi lại nhẹ để thấy rõ vai và thân người (lượt thử đã được hoàn lại).';
  }
  if (code === 'NO_PERSON_DETECTED') {
    return 'Không nhận diện được dáng người rõ ràng trong ảnh. Vui lòng chọn ảnh đủ sáng (lượt thử đã được hoàn lại).';
  }
  if (statusCode === 429 || code.includes('QUOTA') || code.includes('RATE_LIMIT')) {
    return rawMessage && !rawMessage.startsWith('Yêu cầu thất bại')
      ? rawMessage
      : 'Bạn đã dùng hết lượt thử đồ AI trong ngày. Vui lòng thử lại sau hoặc xem các ảnh đã lưu trong bộ nhớ đệm.';
  }
  if (
    rawMessage &&
    !rawMessage.startsWith('Yêu cầu thất bại') &&
    !/failed to fetch|err_connection_refused/i.test(rawMessage)
  ) {
    return rawMessage;
  }
  return 'Hệ thống thử đồ AI đang bận, vui lòng thử lại sau giây lát.';
}

export interface ClassifiedTryOnSynthesisError {
  code: string;
  message: string;
  statusCode?: number;
  isNetworkUnreachable: boolean;
  isLocalWorkerOffline: boolean;
  quotaRefunded: boolean;
}

export interface TryOnErrorStatusBadge {
  isHealthy: boolean;
  label: string;
  guidanceDetail: string;
}

export function classifyTryOnSynthesisError(
  err: unknown,
): ClassifiedTryOnSynthesisError {
  if (err instanceof TryOnSynthesisError) {
    const code = (err.code || 'TRYON_SYNTHESIS_FAILED').trim().toUpperCase();
    const isNetworkUnreachable =
      err.isNetworkUnreachable ||
      isNetworkUnreachableError(err.statusCode, code, err.message);
    const isTimeout =
      code === 'LOCAL_VTON_TIMEOUT' ||
      code === 'TRYON_JOB_TIMEOUT' ||
      code === 'UPSTREAM_TIMEOUT' ||
      code === 'TRYON_REQUEST_TIMEOUT' ||
      code === 'GATEWAY_TIMEOUT' ||
      err.statusCode === 504;
    const isWorkerBusy =
      code === 'LOCAL_VTON_WORKER_BUSY' || code === 'LOCAL_VTON_CIRCUIT_OPEN';
    const isInferenceFailed = code === 'LOCAL_VTON_INFERENCE_FAILED';
    const isWeightsMissing = code === 'LOCAL_VTON_WEIGHTS_NOT_INSTALLED';
    const isLocalWorkerOffline =
      !isNetworkUnreachable &&
      !isTimeout &&
      !isWorkerBusy &&
      !isInferenceFailed &&
      !isWeightsMissing &&
      (code === 'LOCAL_VTON_WORKER_OFFLINE' ||
        code.includes('WORKER_OFFLINE') ||
        (err.statusCode === 503 &&
          (code === 'DEPENDENCY_UNAVAILABLE' ||
            code === 'GENERATIVE_PROVIDER_UNAVAILABLE' ||
            code === 'LOCAL_VTON_UNAVAILABLE')));

    const quotaRefunded =
      typeof err.quotaRefunded === 'boolean'
        ? err.quotaRefunded
        : !isNetworkUnreachable &&
          !isLocalWorkerOffline &&
          !isWeightsMissing &&
          code !== 'TRYON_REQUEST_TIMEOUT' &&
          (code === 'POSE_TOO_CLOSE' ||
            code === 'NO_PERSON_DETECTED' ||
            code === 'TRYON_JOB_FAILED' ||
            code === 'TRYON_JOB_TIMEOUT' ||
            code === 'LOCAL_VTON_TIMEOUT' ||
            code === 'LOCAL_VTON_INFERENCE_FAILED' ||
            (err.statusCode !== 400 &&
              err.statusCode !== 429 &&
              err.statusCode !== 503 &&
              code !== 'QUOTA_EXCEEDED' &&
              code !== 'VALIDATION_ERROR' &&
              code !== 'PRIVACY_CONSENT_REQUIRED' &&
              code !== 'INVALID_IMAGE_MAGIC_BYTES' &&
              code !== 'UNCONFIGURED'));

    return {
      code: isNetworkUnreachable ? 'BFF_UNREACHABLE' : code,
      message: isNetworkUnreachable
        ? BFF_OFFLINE_GUIDANCE
        : err.message.trim() ||
          mapVietnameseErrorMessage(err.statusCode ?? 500, code, undefined),
      statusCode: err.statusCode,
      isNetworkUnreachable,
      isLocalWorkerOffline,
      quotaRefunded,
    };
  }

  const rawMsg = err instanceof Error ? err.message.trim() : '';
  const isNetworkUnreachable =
    err instanceof TypeError ||
    isNetworkUnreachableError(undefined, undefined, rawMsg);
  if (isNetworkUnreachable) {
    return {
      code: 'BFF_UNREACHABLE',
      message: BFF_OFFLINE_GUIDANCE,
      statusCode: 0,
      isNetworkUnreachable: true,
      isLocalWorkerOffline: false,
      quotaRefunded: false,
    };
  }

  return {
    code: 'TRYON_SYNTHESIS_FAILED',
    message:
      rawMsg ||
      'Không thể hoàn tất ướm thử AI. Lượt thử đã được hoàn trả (+1).',
    isNetworkUnreachable: false,
    isLocalWorkerOffline: false,
    quotaRefunded: true,
  };
}

export function resolveTryOnErrorStatusBadge(
  synthesisError: ClassifiedTryOnSynthesisError | null,
  bffReachability: TryOnBffReachability,
  fallbackBadge: TryOnErrorStatusBadge,
): TryOnErrorStatusBadge {
  if (synthesisError?.isNetworkUnreachable || bffReachability === 'offline') {
    return {
      isHealthy: false,
      label: BFF_OFFLINE_BADGE,
      guidanceDetail:
        'Kiểm tra kết nối mạng hoặc dịch vụ BFF (cổng 4000) rồi nhấn Thử lại ngay.',
    };
  }

  const code = (synthesisError?.code ?? '').trim().toUpperCase();

  if (
    code === 'AUTH_REQUIRED_FOR_SERVICE' ||
    code === 'UNAUTHORIZED' ||
    synthesisError?.statusCode === 401
  ) {
    return {
      isHealthy: false,
      label: 'Cần đăng nhập thành viên',
      guidanceDetail:
        'Đăng nhập tài khoản thành viên TryVibe để kích hoạt Phòng Thử Đồ AI rồi nhấn Thử lại ngay.',
    };
  }

  if (
    code === 'LOCAL_VTON_TIMEOUT' ||
    code === 'TRYON_JOB_TIMEOUT' ||
    code === 'UPSTREAM_TIMEOUT' ||
    code === 'TRYON_REQUEST_TIMEOUT' ||
    code === 'GATEWAY_TIMEOUT' ||
    synthesisError?.statusCode === 504
  ) {
    return {
      isHealthy: false,
      label: 'Xử lý quá thời gian',
      guidanceDetail:
        'Lần khởi động mô hình GPU đầu tiên có thể chậm hơn bình thường. Nhấn Thử lại ngay — các lần sau sẽ nhanh hơn đáng kể.',
    };
  }

  if (code === 'LOCAL_VTON_WORKER_BUSY' || code === 'LOCAL_VTON_CIRCUIT_OPEN') {
    return {
      isHealthy: false,
      label: 'Phòng thử AI đang bận',
      guidanceDetail:
        'Phiên xử lý trước đang giải phóng bộ nhớ GPU. Đợi vài giây rồi nhấn Thử lại ngay.',
    };
  }

  if (code === 'LOCAL_VTON_INFERENCE_FAILED') {
    return {
      isHealthy: false,
      label: 'Lỗi xử lý GPU AI',
      guidanceDetail:
        'Thử chụp lại ảnh chân dung sáng rõ hơn hoặc nhấn Thử lại ngay để hệ thống tự dựng lại.',
    };
  }

  if (code === 'LOCAL_VTON_WEIGHTS_NOT_INSTALLED') {
    return {
      isHealthy: false,
      label: 'Thiếu trọng số mô hình AI',
      guidanceDetail:
        'Kiểm tra bộ trọng số CatVTON trong AI Try-On Worker (cổng 4019) rồi nhấn Thử lại ngay.',
    };
  }

  if (
    code === 'LOCAL_VTON_WORKER_OFFLINE' ||
    synthesisError?.isLocalWorkerOffline
  ) {
    return {
      isHealthy: false,
      label: LOCAL_WORKER_OFFLINE_BADGE,
      guidanceDetail: LOCAL_WORKER_OFFLINE_GUIDANCE,
    };
  }

  return fallbackBadge;
}

export function shouldRenderTryOnErrorGuidance(
  message: string | null | undefined,
  guidanceDetail: string | null | undefined,
): boolean {
  const trimmedGuidance = (guidanceDetail ?? '').trim();
  if (trimmedGuidance.length === 0) return false;
  const trimmedMessage = (message ?? '').trim();
  return trimmedGuidance.toLowerCase() !== trimmedMessage.toLowerCase();
}

interface AsyncJobWaitParams {
  jobId: string;
  sessionId?: string;
  initialProgressPct: number;
  initialStageLabel: string;
  initialStepCurrent: number;
  initialStepTotal: number;
  cacheKey: string;
  startedAt: number;
  onStageChange?: (stageIndex: number) => void;
  onProgress?: (update: TryOnSynthesisProgress) => void;
  signal?: AbortSignal;
}

function waitForAsyncTryOnJob(
  params: AsyncJobWaitParams,
): Promise<TryOnSynthesisResult> {
  const {
    jobId,
    sessionId,
    initialProgressPct,
    initialStageLabel,
    initialStepCurrent,
    initialStepTotal,
    cacheKey,
    startedAt,
    onStageChange,
    onProgress,
    signal,
  } = params;

  return new Promise<TryOnSynthesisResult>((resolve, reject) => {
    let settled = false;
    let socket: Socket | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    let pollInFlight = false;
    let loadingResult = false;

    let highestPct = Math.max(1, Math.min(99, initialProgressPct));
    let lastStepCurrent = Math.max(1, initialStepCurrent);
    let lastStepTotal = Math.max(1, initialStepTotal);
    let lastStageLabel = initialStageLabel;
    let activeMaxWaitMs = resolveTryOnJobMaxWaitMs(lastStepTotal);

    const scheduleWaitTimeout = (budgetMs: number) => {
      if (timeoutTimer !== null) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      const elapsedMs = Math.max(0, Math.round(nowMs() - startedAt));
      const remainingMs = Math.max(1_000, budgetMs - elapsedMs);
      timeoutTimer = setTimeout(() => {
        if (settled) return;
        sendFireAndForgetCancel(jobId);
        finishReject(
          new TryOnSynthesisError(
            mapVietnameseErrorMessage(504, 'TRYON_JOB_TIMEOUT', undefined),
            'TRYON_JOB_TIMEOUT',
            { statusCode: 504, isNetworkUnreachable: false, quotaRefunded: true },
          ),
        );
      }, remainingMs);
    };

    const cleanup = () => {
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (timeoutTimer !== null) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (socket) {
        try {
          socket.removeAllListeners();
          socket.disconnect();
        } catch {
          // Ignore socket disconnect cleanup errors
        }
        socket = null;
      }
      signal?.removeEventListener('abort', handleAbort);
    };

    const finishResolve = (result: TryOnSynthesisResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const handleAbort = () => {
      if (settled) return;
      sendFireAndForgetCancel(jobId);
      finishReject(createAbortError());
    };

    if (signal?.aborted) {
      handleAbort();
      return;
    }
    signal?.addEventListener('abort', handleAbort, { once: true });

    const emitUpdate = (
      status: TryOnSynthesisJobStatus,
      pctCandidate: number | undefined,
      labelCandidate: string | undefined,
      stepCurrCandidate: number | undefined,
      stepTotalCandidate: number | undefined,
    ) => {
      if (settled) return;
      if (typeof stepTotalCandidate === 'number' && stepTotalCandidate >= 1) {
        const nextTotal = Math.max(1, Math.round(stepTotalCandidate));
        lastStepTotal = nextTotal;
        const nextBudgetMs = resolveTryOnJobMaxWaitMs(nextTotal);
        if (nextBudgetMs > activeMaxWaitMs) {
          activeMaxWaitMs = nextBudgetMs;
          scheduleWaitTimeout(activeMaxWaitMs);
        }
      }
      if (typeof stepCurrCandidate === 'number' && stepCurrCandidate >= 1) {
        lastStepCurrent = Math.max(
          1,
          Math.min(lastStepTotal, Math.round(stepCurrCandidate)),
        );
      }
      const prevHighestPct = highestPct;
      let isRegressiveTick = false;
      if (typeof pctCandidate === 'number' && Number.isFinite(pctCandidate)) {
        const clamped = Math.max(0, Math.min(100, Math.round(pctCandidate)));
        if (status !== 'COMPLETED' && status !== 'FAILED' && clamped < prevHighestPct) {
          isRegressiveTick = true;
        }
        highestPct = status === 'COMPLETED' ? 100 : Math.max(highestPct, clamped);
      } else if (status === 'COMPLETED') {
        highestPct = 100;
      }
      if (
        labelCandidate &&
        labelCandidate.trim().length > 0 &&
        (!isRegressiveTick || status === 'COMPLETED' || status === 'FAILED')
      ) {
        lastStageLabel = labelCandidate.trim();
      }

      onStageChange?.(mapProgressToStageIndex(highestPct));
      onProgress?.({
        jobId,
        status,
        progressPct: highestPct,
        stageLabel: lastStageLabel,
        stepCurrent: lastStepCurrent,
        stepTotal: lastStepTotal,
      });
    };

    const handlePayload = (
      rawInput: unknown,
      forcedStatus?: TryOnSynthesisJobStatus,
    ) => {
      if (settled) return;
      const data = asRecord(rawInput);

      const evtJobId = pickString(data, 'jobId', 'job_id');
      const evtSessionId = pickString(data, 'sessionId', 'session_id');
      const matchesJob =
        (!evtJobId && !evtSessionId) ||
        evtJobId === jobId ||
        evtSessionId === jobId ||
        (Boolean(sessionId) && (evtJobId === sessionId || evtSessionId === sessionId));
      if (!matchesJob) {
        return;
      }

      const rawStatusStr = pickString(data, 'status');
      const status = forcedStatus ?? normalizeJobStatus(rawStatusStr);
      const pct = pickNumber(data, 'progressPct', 'progress_pct', 'progress');
      const stageLabel = pickString(
        data,
        'stageLabel',
        'stage_label',
        'stepMessage',
        'step_message',
        'message',
      );
      const stepCurrent = pickNumber(
        data,
        'stepCurrent',
        'step_current',
        'stepOrder',
        'step_order',
      );
      const stepTotal = pickNumber(
        data,
        'stepTotal',
        'step_total',
        'totalSteps',
        'total_steps',
      );

      if (status === 'CANCELLED') {
        finishReject(createAbortError());
        return;
      }

      if (status === 'FAILED') {
        const errorCode = pickString(data, 'errorCode', 'error_code', 'code');
        const rawErrMsg = pickString(
          data,
          'errorMessage',
          'error_message',
          'error',
          'message',
        );
        const serverQuotaRefunded = pickBoolean(
          data,
          'quotaRefunded',
          'quota_refunded',
        );
        const resolvedCode = errorCode
          ? errorCode.trim().toUpperCase()
          : 'TRYON_JOB_FAILED';
        const friendly = mapVietnameseErrorMessage(500, resolvedCode, rawErrMsg);
        emitUpdate('FAILED', highestPct, friendly, stepCurrent, stepTotal);
        finishReject(
          new TryOnSynthesisError(friendly, resolvedCode, {
            isNetworkUnreachable: false,
            ...(typeof serverQuotaRefunded === 'boolean'
              ? { quotaRefunded: serverQuotaRefunded }
              : {}),
          }),
        );
        return;
      }

      const resultUrl = resolveSafeResultUrl(data);
      if (status === 'COMPLETED' && resultUrl) {
        if (loadingResult) return;
        loadingResult = true;
        const provider = (pickString(data, 'providerUsed', 'provider_used', 'provider') ??
          'hf_gradio') as TryOnProviderId;
        const cacheHit = pickBoolean(data, 'cacheHit', 'cache_hit') ?? false;
        const rawBadge = pickString(
          data,
          'providerBadge',
          'provider_badge',
          'providerDisplayBadge',
          'provider_display_badge',
        );
        const providerBadge = resolveProviderBadge(provider, rawBadge, cacheHit);
        const serverCacheKey = pickString(data, 'cacheKey', 'cache_key');
        const expiresInSeconds = pickNumber(
          data,
          'expiresInSeconds',
          'expires_in_seconds',
          'retentionSeconds',
          'privacyTtlSeconds',
        );
        const quotaRemaining = pickNumber(
          data,
          'quotaRemaining',
          'quota_remaining',
          'remainingQuota',
        );
        const finalStepTotal =
          typeof stepTotal === 'number' && stepTotal >= 1
            ? Math.round(stepTotal)
            : lastStepTotal;

        loadTryOnResultImage(resultUrl, signal).then(
          (resultDataUrl) => {
            if (settled) return;
            emitUpdate(
              'COMPLETED',
              100,
              stageLabel || 'Hoàn tất ướm thử AI Tạo Sinh',
              finalStepTotal,
              finalStepTotal,
            );

            const completedResult: TryOnSynthesisResult = {
              cacheKey: serverCacheKey || cacheKey,
              cacheHit,
              provider,
              providerBadge,
              activeTier: normalizeActiveTier(data.activeTier),
              resultDataUrl,
              latencyMs: Math.max(1, Math.round(nowMs() - startedAt)),
              cleanCollarApplied: true,
              jobId,
              expiresInSeconds,
              quotaRemaining,
              stepTotal: finalStepTotal,
            };
            sessionPersonStore.setCachedResult(cacheKey, completedResult);
            finishResolve(completedResult);
          },
          () => {
            loadingResult = false; // The next poll tries again
          },
        );
        return;
      }

      emitUpdate(
        status === 'COMPLETED' ? 'PROCESSING' : status,
        pct,
        stageLabel,
        stepCurrent,
        stepTotal,
      );
    };

    emitUpdate(
      'QUEUED',
      initialProgressPct,
      initialStageLabel,
      initialStepCurrent,
      initialStepTotal,
    );

    if (typeof window !== 'undefined') {
      try {
        socket = createStorefrontSocket({
          reconnection: true,
          reconnectionAttempts: 2,
          reconnectionDelay: 800,
          timeout: 6000,
        });

        const subscribeRoom = () => {
          if (!socket || settled) return;
          socket.emit('tryon:subscribe', { jobId, sessionId: jobId });
          if (sessionId && sessionId !== jobId) {
            socket.emit('tryon:subscribe', { jobId, sessionId });
          }
        };

        socket.on('connect', subscribeRoom);
        socket.on('tryon:progress', (payload: unknown) =>
          handlePayload(payload, 'PROCESSING'),
        );
        socket.on('tryon:completed', (payload: unknown) =>
          handlePayload(payload, 'COMPLETED'),
        );
        socket.on('tryon:failed', (payload: unknown) =>
          handlePayload(payload, 'FAILED'),
        );
        socket.on('connect_error', () => {
          // Silently rely on parallel 1200ms HTTP polling fallback
        });
      } catch {
        // Socket.io init failed -> 1200ms HTTP polling handles completion seamlessly
      }
    }

    const pollOnce = async () => {
      if (settled || pollInFlight || signal?.aborted) return;
      pollInFlight = true;
      const linked = createLinkedSignal(signal, POLL_REQUEST_TIMEOUT_MS);
      try {
        const res = await apiFetch<BffTryOnJobStatusResponse>(
          `${JOBS_BASE_ENDPOINT}/${encodeURIComponent(jobId)}`,
          {
            method: 'GET',
            skipAuthRefresh: shouldSkipAuthRefreshForTryOn(),
            timeoutMs: POLL_REQUEST_TIMEOUT_MS,
            signal: linked.signal,
          },
        );
        if (settled) return;
        if (signal?.aborted) {
          handleAbort();
          return;
        }
        if (res.ok && res.data) {
          handlePayload(res.data);
        }
      } catch {
        // Transient poll error — next tick will retry
      } finally {
        linked.cleanup();
        pollInFlight = false;
      }
    };

    pollTimer = setInterval(() => {
      void pollOnce();
    }, POLL_INTERVAL_MS);

    scheduleWaitTimeout(activeMaxWaitMs);
  });
}

export interface VtonProviderAdapter {
  synthesize(params: SynthesizeTryOnParams): Promise<TryOnSynthesisResult>;
}

/**
 * Zero-Trust Generative VTON synthesis client (ZERO local 2D/3D garment sticker fallback!).
 * 1. Requires explicit `privacyConsent === true` before touching the network.
 * 2. Client-side SHA-256 LRU cache (`sessionPersonStore`) -> instant return (`⚡ Tức thì từ bộ nhớ đệm`).
 * 3. `POST /bff/v1/tryon/synthesize` -> owner-checked image route (`sanitizedMinioPresignedUrl`)
 *    either synchronously (`200 OK` cache hit) or asynchronously (`202 Accepted` + Socket.io/polling).
 * 4. If Generative VTON is temporarily unavailable or unconfigured, fails honestly without pasting
 *    distorted 2D/3D clothes over the customer's real portrait.
 */
export async function synthesizeTryOn(
  params: SynthesizeTryOnParams,
): Promise<TryOnSynthesisResult> {
  const startedAt = nowMs();
  const {
    personFrame,
    garments,
    lightingPreset,
    privacyConsent,
    garmentCategory,
    requiresFullBodyFraming,
    mode,
    visionHints,
    qualityMode,
    onStageChange,
    onProgress,
    signal,
  } = params;

  if (signal?.aborted) {
    throw createAbortError();
  }

  if (!privacyConsent) {
    throw new TryOnSynthesisError(
      'Vui lòng tích chọn đồng ý bảo mật 15 phút trước khi gửi ảnh tới Cổng AI Tạo Sinh.',
      'PRIVACY_CONSENT_REQUIRED',
    );
  }

  const resolvedMode: TryOnSynthesisMode =
    mode ?? (garments.length >= 2 ? 'OUTFIT' : 'SINGLE');
  const defaultStepTotal =
    resolvedMode === 'OUTFIT' ? Math.max(1, garments.length) : 1;

  // Client-side photometric lighting presets are applied instantaneously via CSS (0ms),
  // so normalize cache key lighting to 'atelier' to avoid redundant GPU synthesis on lighting toggle.
  const cacheKey = await computeTryOnCacheKey(
    personFrame.frameHash,
    garments,
    'atelier',
    qualityMode,
  );

  if (signal?.aborted) {
    throw createAbortError();
  }

  // Fast path: Client-side SHA-256 LRU cache hit (< 150ms)
  const cached = sessionPersonStore.getCachedResult(cacheKey);
  if (cached) {
    onStageChange?.(3);
    onProgress?.({
      jobId: cached.jobId,
      status: 'COMPLETED',
      progressPct: 100,
      stageLabel: 'Tức thì từ bộ nhớ đệm',
      stepCurrent: cached.stepTotal ?? defaultStepTotal,
      stepTotal: cached.stepTotal ?? defaultStepTotal,
    });
    return {
      ...cached,
      cacheKey,
      cacheHit: true,
      providerBadge: INSTANT_CACHE_BADGE,
      latencyMs: Math.max(1, Math.round(nowMs() - startedAt)),
    };
  }

  onStageChange?.(0);
  onProgress?.({
    status: 'QUEUED',
    progressPct: 12,
    stageLabel: 'Đang chuẩn bị ảnh thử đồ AI chuẩn HD...',
    stepCurrent: 1,
    stepTotal: defaultStepTotal,
  });

  const clamp01 = (v: number): number =>
    Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0.5;

  // Forward ALL 33 MediaPipe pose landmarks (0 nose, 9-10 mouth, 11-16 shoulders/elbows/wrists,
  // 23-28 hips/knees/ankles) with explicit indices — never truncate to 6 landmarks!
  const serializedPoseLandmarks =
    Array.isArray(personFrame.poseLandmarks) &&
    personFrame.poseLandmarks.length > 0
      ? personFrame.poseLandmarks.map((pt, index) => ({
          index,
          x: clamp01(pt.x),
          y: clamp01(pt.y),
          z: Number.isFinite(pt.z) ? pt.z : 0,
          visibility: clamp01(pt.visibility ?? 0),
        }))
      : undefined;

  const resolvedGarmentCategory =
    garmentCategory ?? garments[0]?.garmentCategory;
  const resolvedRequiresFullBodyFraming =
    typeof requiresFullBodyFraming === 'boolean'
      ? requiresFullBodyFraming
      : resolvedGarmentCategory === 'OVERALL' ||
        resolvedGarmentCategory === 'LOWER';

  const requestBody = {
    personImageDataUrl: personFrame.dataUrl,
    personFrameHash: personFrame.frameHash,
    mode: resolvedMode,
    lightingPreset,
    privacyConsent: true as const,
    ...(resolvedGarmentCategory
      ? { garmentCategory: resolvedGarmentCategory }
      : {}),
    requiresFullBodyFraming: resolvedRequiresFullBodyFraming,
    ...(serializedPoseLandmarks
      ? { poseLandmarks: serializedPoseLandmarks }
      : {}),
    ...(visionHints ? { visionHints } : {}),
    ...(qualityMode ? { qualityMode } : {}),
    garments: garments.map((g) => {
      const studioOrPrimaryUrl = g.garmentStudioDataUrl ?? g.garmentImageUrl;
      return {
        productId: g.productId,
        variantId: g.variantId,
        slot: g.slot,
        ...(g.garmentCategory ? { garmentCategory: g.garmentCategory } : {}),
        name: g.name,
        garmentImageUrl: studioOrPrimaryUrl,
        cleanGarmentUrl768x1024: studioOrPrimaryUrl,
        colorHex: g.colorHex,
        colorName: g.colorName,
      };
    }),
  };

  const linked = createLinkedSignal(signal, INITIAL_REQUEST_TIMEOUT_MS);
  try {
    const res = await apiFetch<BffTryOnSynthesizeResponse>(SYNTHESIZE_ENDPOINT, {
      method: 'POST',
      skipAuthRefresh: shouldSkipAuthRefreshForTryOn(),
      timeoutMs: INITIAL_REQUEST_TIMEOUT_MS,
      signal: linked.signal,
      body: JSON.stringify(requestBody),
    });
    const requestTimedOut = linked.didTimeout();
    linked.cleanup();

    if (signal?.aborted) {
      throw createAbortError();
    }

    if (requestTimedOut && !res.ok && res.status === 0) {
      throw new TryOnSynthesisError(
        mapVietnameseErrorMessage(504, 'TRYON_REQUEST_TIMEOUT', undefined),
        'TRYON_REQUEST_TIMEOUT',
        {
          statusCode: 504,
          isNetworkUnreachable: false,
          quotaRefunded: false,
        },
      );
    }

    if (!res.ok) {
      const rawErrorCode = res.error?.code?.trim().toUpperCase();
      const networkUnreachable = isNetworkUnreachableError(
        res.status,
        rawErrorCode,
        res.error?.message,
      );
      markTryOnBffReachability(networkUnreachable ? 'offline' : 'online');
      const resolvedCode = networkUnreachable
        ? 'BFF_UNREACHABLE'
        : rawErrorCode && rawErrorCode !== 'INTERNAL_ERROR'
          ? rawErrorCode
          : res.status === 429
            ? 'QUOTA_EXCEEDED'
            : res.status === 400
              ? 'VALIDATION_ERROR'
              : res.status === 504
                ? 'UPSTREAM_TIMEOUT'
                : res.status === 503
                  ? 'LOCAL_VTON_WORKER_OFFLINE'
                  : rawErrorCode || 'GENERATIVE_PROVIDER_UNAVAILABLE';
      const message = mapVietnameseErrorMessage(
        res.status,
        resolvedCode,
        res.error?.message,
      );
      const errRecord = asRecord(res.error);
      const errDetails = asRecord(errRecord.details);
      const dataRecord = asRecord(res.data);
      const serverQuotaRefunded =
        pickBoolean(dataRecord, 'quotaRefunded', 'quota_refunded') ??
        pickBoolean(errRecord, 'quotaRefunded', 'quota_refunded') ??
        pickBoolean(errDetails, 'quotaRefunded', 'quota_refunded');
      throw new TryOnSynthesisError(message, resolvedCode, {
        statusCode: res.status,
        isNetworkUnreachable: networkUnreachable,
        quotaRefunded:
          typeof serverQuotaRefunded === 'boolean' ? serverQuotaRefunded : false,
      });
    }

    markTryOnBffReachability('online');

    const raw = asRecord(res.data);
    const rawStatus = (pickString(raw, 'status') ?? '').toUpperCase();
    const resultUrl = resolveSafeResultUrl(raw);
    const jobId = pickString(raw, 'jobId', 'job_id', 'sessionId', 'session_id');
    const sessionId = pickString(raw, 'sessionId', 'session_id');
    const stepTotal = Math.max(
      1,
      Math.round(
        pickNumber(raw, 'stepTotal', 'step_total', 'totalSteps') ??
          defaultStepTotal,
      ),
    );
    const stepCurrent = Math.max(
      1,
      Math.round(pickNumber(raw, 'stepCurrent', 'step_current') ?? 1),
    );

    if ((rawStatus === 'COMPLETED' || rawStatus === 'SYNTHESIZED') && resultUrl) {
      const provider = (pickString(raw, 'providerUsed', 'provider_used', 'provider') ??
        'hf_gradio') as TryOnProviderId;
      const cacheHit =
        pickBoolean(raw, 'cacheHit', 'cache_hit') ?? res.status === 200;
      const rawBadge = pickString(
        raw,
        'providerBadge',
        'provider_badge',
        'providerDisplayBadge',
        'provider_display_badge',
      );
      const providerBadge = resolveProviderBadge(
        provider,
        rawBadge || (cacheHit ? INSTANT_CACHE_BADGE : undefined),
        cacheHit,
      );
      const serverCacheKey = pickString(raw, 'cacheKey', 'cache_key');
      const expiresInSeconds = pickNumber(
        raw,
        'expiresInSeconds',
        'expires_in_seconds',
        'retentionSeconds',
        'privacyTtlSeconds',
      );
      const quotaRemaining = pickNumber(
        raw,
        'quotaRemaining',
        'quota_remaining',
        'remainingQuota',
      );

      onStageChange?.(3);
      onProgress?.({
        jobId,
        status: 'COMPLETED',
        progressPct: 100,
        stageLabel:
          pickString(raw, 'stageLabel', 'stage_label') || 'Tức thì từ bộ nhớ đệm',
        stepCurrent: stepTotal,
        stepTotal,
      });

      const instantResult: TryOnSynthesisResult = {
        cacheKey: serverCacheKey || cacheKey,
        cacheHit,
        provider,
        providerBadge,
        activeTier: normalizeActiveTier(raw.activeTier),
        resultDataUrl: await loadTryOnResultImage(resultUrl, signal),
        latencyMs: Math.max(1, Math.round(nowMs() - startedAt)),
        cleanCollarApplied: true,
        jobId,
        expiresInSeconds,
        quotaRemaining,
        stepTotal,
      };
      sessionPersonStore.setCachedResult(cacheKey, instantResult);
      return instantResult;
    }

    if (
      jobId &&
      (res.status === 202 || rawStatus === 'QUEUED' || rawStatus === 'PROCESSING')
    ) {
      const initialPct = pickNumber(raw, 'progressPct', 'progress_pct') ?? 12;
      const initialLabel =
        pickString(
          raw,
          'stageLabel',
          'stage_label',
          'stepMessage',
          'step_message',
        ) || 'Đang chuẩn bị ảnh thử đồ AI chuẩn HD...';

      return await waitForAsyncTryOnJob({
        jobId,
        sessionId,
        initialProgressPct: initialPct,
        initialStageLabel: initialLabel,
        initialStepCurrent: stepCurrent,
        initialStepTotal: stepTotal,
        cacheKey,
        startedAt,
        onStageChange,
        onProgress,
        signal,
      });
    }

    throw new TryOnSynthesisError(
      'Hệ thống thử đồ AI đang bận, vui lòng thử lại sau giây lát.',
      rawStatus === 'UNCONFIGURED'
        ? 'UNCONFIGURED'
        : 'GENERATIVE_PROVIDER_UNAVAILABLE',
      { quotaRefunded: false },
    );
  } catch (err) {
    const requestTimedOut = linked.didTimeout();
    linked.cleanup();
    if (signal?.aborted) {
      throw createAbortError();
    }
    if (requestTimedOut) {
      throw new TryOnSynthesisError(
        mapVietnameseErrorMessage(504, 'TRYON_REQUEST_TIMEOUT', undefined),
        'TRYON_REQUEST_TIMEOUT',
        {
          statusCode: 504,
          isNetworkUnreachable: false,
          quotaRefunded: false,
        },
      );
    }
    if (isAbortError(err)) {
      throw createAbortError();
    }
    if (err instanceof TryOnSynthesisError) {
      throw err;
    }
    const rawErrMessage = err instanceof Error ? err.message : String(err ?? '');
    const networkLike =
      err instanceof TypeError ||
      isNetworkUnreachableError(undefined, undefined, rawErrMessage);
    if (networkLike) {
      markTryOnBffReachability('offline');
      throw new TryOnSynthesisError(BFF_OFFLINE_GUIDANCE, 'BFF_UNREACHABLE', {
        statusCode: 0,
        isNetworkUnreachable: true,
      });
    }
    throw new TryOnSynthesisError(
      'Không thể kết nối Cổng AI Tạo Sinh lúc này. Ảnh chân dung gốc của bạn được giữ nguyên (0 lượt bị trừ).',
      'GENERATIVE_PROVIDER_UNAVAILABLE',
    );
  }
}

export interface LiveMirrorFrameRequestParams {
  personImageDataUrl: string;
  garments: TryOnSynthesisGarmentInput[];
  lightingPreset?: 'morning' | 'atelier' | 'evening';
  privacyConsent: boolean;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export interface LiveMirrorFrameResponse {
  ok: boolean;
  frameDataUrl: string;
  width: number;
  height: number;
  latencyMs: number;
  engine: string;
  zeroPiiRamOnly: boolean;
}

/**
 * Interactive local/CPU live mirror frame synthesis via
 * `POST /bff/v1/storefront/tryon/live-frame` (Zero-PII RAM-only, 0 MinIO writes).
 * Used cleanly on macOS Apple Silicon / non-CUDA machines when Cloud WebRTC isn't configured.
 */
export async function synthesizeLiveMirrorFrame(
  params: LiveMirrorFrameRequestParams,
): Promise<LiveMirrorFrameResponse> {
  const {
    personImageDataUrl,
    garments,
    lightingPreset = 'atelier',
    privacyConsent,
    headers,
    signal,
  } = params;

  if (!privacyConsent) {
    throw new TryOnSynthesisError(
      'Vui lòng tích đồng ý bảo mật trước khi kích hoạt Gương Trực Tiếp.',
      'PRIVACY_CONSENT_REQUIRED',
    );
  }

  const timeoutMs = 22_000;
  const linked = createLinkedSignal(signal, timeoutMs);
  try {
    const res = await apiFetch<Record<string, unknown>>(LIVE_FRAME_ENDPOINT, {
      method: 'POST',
      headers,
      skipAuthRefresh: shouldSkipAuthRefreshForTryOn(),
      timeoutMs,
      signal: linked.signal,
      body: JSON.stringify({
        personImageDataUrl,
        lightingPreset,
        privacyConsent: true as const,
        garments: garments.slice(0, 3).map((g) => {
          const studioOrPrimaryUrl = g.garmentStudioDataUrl ?? g.garmentImageUrl;
          return {
            productId: g.productId,
            variantId: g.variantId,
            slot: g.slot,
            ...(g.garmentCategory ? { garmentCategory: g.garmentCategory } : {}),
            name: g.name,
            garmentImageUrl: studioOrPrimaryUrl,
            cleanGarmentUrl768x1024: studioOrPrimaryUrl,
            colorHex: g.colorHex,
            colorName: g.colorName,
          };
        }),
      }),
    });

    if (signal?.aborted) {
      throw createAbortError('Đã dừng cập nhật khung hình Gương Trực Tiếp.');
    }

    if (!res.ok || !res.data || typeof res.data !== 'object') {
      const code = (res.error?.code ?? '').trim().toUpperCase() || 'LIVE_FRAME_FAILED';
      const netDown = isNetworkUnreachableError(
        res.status,
        code,
        res.error?.message,
      );
      throw new TryOnSynthesisError(
        mapVietnameseErrorMessage(res.status, code, res.error?.message),
        netDown ? 'BFF_UNREACHABLE' : code,
        { statusCode: res.status, isNetworkUnreachable: netDown },
      );
    }

    const raw = asRecord(res.data);
    const frameDataUrl = pickString(raw, 'frameDataUrl', 'frame_data_url');
    if (!frameDataUrl || !frameDataUrl.startsWith('data:image/')) {
      throw new TryOnSynthesisError(
        'Không nhận được khung hình thử đồ hợp lệ từ Gương Trực Tiếp.',
        'LIVE_FRAME_INVALID_OUTPUT',
      );
    }

    return {
      ok: true,
      frameDataUrl,
      width: pickNumber(raw, 'width') ?? 576,
      height: pickNumber(raw, 'height') ?? 768,
      latencyMs: pickNumber(raw, 'latencyMs', 'latency_ms') ?? 0,
      engine: pickString(raw, 'engine') ?? 'SELF_HOSTED_ONNX_CPU_LIVE',
      zeroPiiRamOnly:
        pickBoolean(raw, 'zeroPiiRamOnly', 'zero_pii_ram_only') ?? true,
    };
  } finally {
    linked.cleanup();
  }
}

export interface FetchLiveGarmentRigParams {
  garments: TryOnSynthesisGarmentInput[];
  privacyConsent: boolean;
  ambientFrameBase64?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export interface FetchTryOnDepthMapParams {
  imageDataUrl: string;
  clothType?: MotionReelClothType;
  privacyConsent?: boolean;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

function normalizeAnchorPoint(
  raw: unknown,
  fallbackX: number,
  fallbackY: number,
): TryOnAnchorPoint {
  const obj = asRecord(raw);
  const x = pickNumber(obj, 'x');
  const y = pickNumber(obj, 'y');
  return {
    x: typeof x === 'number' ? Math.max(0, Math.min(1, x)) : fallbackX,
    y: typeof y === 'number' ? Math.max(0, Math.min(1, y)) : fallbackY,
  };
}

function normalizeGarmentAnchorRig(raw: unknown): TryOnGarmentAnchorRig {
  const obj = asRecord(raw);
  const bounds = normalizeGarmentBounds(obj.garmentBounds ?? obj.garment_bounds);
  return {
    shoulderLeft: normalizeAnchorPoint(
      obj.shoulderLeft ?? obj.shoulder_left,
      bounds.x0 + (bounds.x1 - bounds.x0) * 0.24,
      bounds.y0 + (bounds.y1 - bounds.y0) * 0.14,
    ),
    shoulderRight: normalizeAnchorPoint(
      obj.shoulderRight ?? obj.shoulder_right,
      bounds.x0 + (bounds.x1 - bounds.x0) * 0.76,
      bounds.y0 + (bounds.y1 - bounds.y0) * 0.14,
    ),
    hipLeft: normalizeAnchorPoint(
      obj.hipLeft ?? obj.hip_left,
      bounds.x0 + (bounds.x1 - bounds.x0) * 0.28,
      bounds.y1 - (bounds.y1 - bounds.y0) * 0.08,
    ),
    hipRight: normalizeAnchorPoint(
      obj.hipRight ?? obj.hip_right,
      bounds.x0 + (bounds.x1 - bounds.x0) * 0.72,
      bounds.y1 - (bounds.y1 - bounds.y0) * 0.08,
    ),
    neckCenter: normalizeAnchorPoint(
      obj.neckCenter ?? obj.neck_center,
      (bounds.x0 + bounds.x1) * 0.5,
      bounds.y0 + (bounds.y1 - bounds.y0) * 0.08,
    ),
    sleeveLeftTip: normalizeAnchorPoint(
      obj.sleeveLeftTip ?? obj.sleeve_left_tip,
      bounds.x0,
      bounds.y0 + (bounds.y1 - bounds.y0) * 0.48,
    ),
    sleeveRightTip: normalizeAnchorPoint(
      obj.sleeveRightTip ?? obj.sleeve_right_tip,
      bounds.x1,
      bounds.y0 + (bounds.y1 - bounds.y0) * 0.48,
    ),
    garmentBounds: bounds,
  };
}

const LIVE_RIG_Z_ORDER: Record<TryOnGarmentSlot, number> = {
  lower: 1,
  onePiece: 2,
  upper: 3,
  outerwear: 4,
};

function normalizeRigLayer(
  rawItem: unknown,
  fallbackSlot: TryOnGarmentSlot,
): TryOnLiveGarmentRigLayer | null {
  const obj = asRecord(rawItem);
  const garmentRgbaDataUrl = pickString(
    obj,
    'garmentRgbaDataUrl',
    'garment_rgba_data_url',
  );
  if (!garmentRgbaDataUrl) return null;

  const slot = normalizeDetectedSlot(obj.slot, fallbackSlot);
  const meshRaw = asRecord(obj.meshGrid ?? obj.mesh_grid);
  const cols = Math.max(
    4,
    Math.min(20, Math.round(pickNumber(meshRaw, 'cols') ?? 10)),
  );
  const rows = Math.max(
    4,
    Math.min(28, Math.round(pickNumber(meshRaw, 'rows') ?? 14)),
  );
  const productId = pickString(obj, 'productId', 'product_id');
  const variantId = pickString(obj, 'variantId', 'variant_id');
  const name = pickString(obj, 'name');

  return {
    ...(productId ? { productId } : {}),
    ...(variantId ? { variantId } : {}),
    ...(name ? { name } : {}),
    slot,
    zOrder: pickNumber(obj, 'zOrder', 'z_order') ?? LIVE_RIG_Z_ORDER[slot],
    sleeveStyle: normalizeSleeveStyle(obj.sleeveStyle ?? obj.sleeve_style),
    garmentRgbaDataUrl,
    anchorRig: normalizeGarmentAnchorRig(obj.anchorRig ?? obj.anchor_rig ?? obj),
    meshGrid: { cols, rows },
    luminanceMean: normalizeGarmentLuminanceMean(
      pickNumber(obj, 'luminanceMean', 'luminance_mean'),
    ),
  };
}

/**
 * Fetches clean EXIF-free 768x1024 RGBA garment cutouts + anatomical anchor rigs
 * from `POST /bff/v1/storefront/tryon/live-garment-rig` (Zero-PII RAM-only, 25s timeout)
 * for smooth 30–60 FPS AR Live Mirror mesh deformation.
 */
export async function fetchLiveGarmentRig(
  params: FetchLiveGarmentRigParams,
): Promise<TryOnLiveGarmentRigResponse> {
  const { garments, privacyConsent, ambientFrameBase64, headers, signal } =
    params;

  if (!privacyConsent) {
    throw new TryOnSynthesisError(
      'Vui lòng tích đồng ý bảo mật trước khi kích hoạt Gương AR 60 FPS.',
      'PRIVACY_CONSENT_REQUIRED',
    );
  }

  const timeoutMs = 25_000;
  const linked = createLinkedSignal(signal, timeoutMs);
  try {
    const guestHeaders: Record<string, string> =
      typeof window !== 'undefined'
        ? { [HTTP_HEADERS.GUEST_SESSION_ID]: getOrCreateGuestSessionId() }
        : {};

    const res = await apiFetch<Record<string, unknown>>(
      LIVE_GARMENT_RIG_ENDPOINT,
      {
        method: 'POST',
        headers: {
          ...guestHeaders,
          ...(headers ?? {}),
        },
        skipAuthRefresh: shouldSkipAuthRefreshForTryOn(),
        timeoutMs,
        signal: linked.signal,
        body: JSON.stringify({
          privacyConsent: true as const,
          ...(ambientFrameBase64 ? { ambientFrameBase64 } : {}),
          garments: garments.slice(0, 3).map((g) => ({
            productId: g.productId,
            variantId: g.variantId,
            slot: g.slot,
            ...(g.garmentCategory ? { garmentCategory: g.garmentCategory } : {}),
            name: g.name,
            garmentImageUrl: g.garmentStudioDataUrl ?? g.garmentImageUrl,
            ...(g.garmentRgbaDataUrl
              ? { garmentRgbaDataUrl: g.garmentRgbaDataUrl }
              : {}),
            ...(g.sleeveStyle ? { sleeveStyle: g.sleeveStyle } : {}),
            colorHex: g.colorHex,
            colorName: g.colorName,
          })),
        }),
      },
    );

    if (signal?.aborted) {
      throw createAbortError('Đã hủy nạp bộ khung trang phục Gương AR 60 FPS.');
    }

    if (linked.didTimeout() && !res.ok && res.status === 0) {
      throw new TryOnSynthesisError(
        mapVietnameseErrorMessage(504, 'TRYON_REQUEST_TIMEOUT', undefined),
        'TRYON_REQUEST_TIMEOUT',
        { statusCode: 504, isNetworkUnreachable: false, quotaRefunded: false },
      );
    }

    if (!res.ok || !res.data || typeof res.data !== 'object') {
      const code =
        (res.error?.code ?? '').trim().toUpperCase() || 'LIVE_GARMENT_RIG_FAILED';
      const netDown = isNetworkUnreachableError(
        res.status,
        code,
        res.error?.message,
      );
      throw new TryOnSynthesisError(
        mapVietnameseErrorMessage(res.status, code, res.error?.message),
        netDown ? 'BFF_UNREACHABLE' : code,
        { statusCode: res.status, isNetworkUnreachable: netDown },
      );
    }

    const raw = asRecord(res.data);
    const rawLayers = Array.isArray(raw.layers) ? raw.layers : [];
    const normalizedLayers = rawLayers
      .map((item, idx) =>
        normalizeRigLayer(item, garments[idx]?.slot ?? 'upper'),
      )
      .filter((layer): layer is TryOnLiveGarmentRigLayer => layer !== null)
      .sort((a, b) => a.zOrder - b.zOrder);

    const parsedPrimary =
      normalizeRigLayer(
        raw.primaryRig ?? raw.primary_rig,
        garments[0]?.slot ?? 'upper',
      ) ??
      normalizedLayers[0] ??
      null;

    return {
      ok: pickBoolean(raw, 'ok') ?? normalizedLayers.length > 0,
      layers: normalizedLayers,
      primaryRig: parsedPrimary,
      latencyMs: pickNumber(raw, 'latencyMs', 'latency_ms') ?? 0,
      engine: pickString(raw, 'engine') ?? 'SELF_HOSTED_CPU_RIG',
      zeroPiiRamOnly:
        pickBoolean(raw, 'zeroPiiRamOnly', 'zero_pii_ram_only') ?? true,
    };
  } finally {
    linked.cleanup();
  }
}

/**
 * Computes a real `Depth-Anything-V2` 3D depth map + `SegFormer` cloth-only & person masks
 * via `POST /bff/v1/storefront/tryon/depth-map` (Zero-PII RAM-only, 30s timeout)
 * to power the real-time 60 FPS WebGL2 `DepthMotionVideoPlayer`.
 */
export async function fetchTryOnDepthMap(
  params: FetchTryOnDepthMapParams,
): Promise<TryOnDepthMapResponse> {
  const {
    imageDataUrl,
    clothType = 'upper',
    privacyConsent = true,
    headers,
    signal,
  } = params;

  if (!privacyConsent) {
    throw new TryOnSynthesisError(
      'Vui lòng tích đồng ý bảo mật trước khi tạo bản đồ chiều sâu 3D.',
      'PRIVACY_CONSENT_REQUIRED',
    );
  }

  if (signal?.aborted) {
    throw createAbortError('Đã hủy tạo bản đồ chiều sâu 3D.');
  }

  const timeoutMs = 30_000;
  const linked = createLinkedSignal(signal, timeoutMs);
  try {
    const imageBase64 = await convertImageSourceToBase64DataUrl(
      imageDataUrl,
      linked.signal,
    );

    if (signal?.aborted) {
      throw createAbortError('Đã hủy tạo bản đồ chiều sâu 3D.');
    }

    const guestHeaders: Record<string, string> =
      typeof window !== 'undefined'
        ? { [HTTP_HEADERS.GUEST_SESSION_ID]: getOrCreateGuestSessionId() }
        : {};

    const res = await apiFetch<Record<string, unknown>>(DEPTH_MAP_ENDPOINT, {
      method: 'POST',
      headers: {
        ...guestHeaders,
        ...(headers ?? {}),
      },
      skipAuthRefresh: shouldSkipAuthRefreshForTryOn(),
      timeoutMs,
      signal: linked.signal,
      body: JSON.stringify({
        imageBase64,
        clothType,
        privacyConsent: true as const,
      }),
    });

    if (signal?.aborted) {
      throw createAbortError('Đã hủy tạo bản đồ chiều sâu 3D.');
    }

    if (linked.didTimeout() && !res.ok && res.status === 0) {
      throw new TryOnSynthesisError(
        mapVietnameseErrorMessage(504, 'TRYON_REQUEST_TIMEOUT', undefined),
        'TRYON_REQUEST_TIMEOUT',
        { statusCode: 504, isNetworkUnreachable: false, quotaRefunded: false },
      );
    }

    if (!res.ok || !res.data || typeof res.data !== 'object') {
      const code =
        (res.error?.code ?? '').trim().toUpperCase() || 'DEPTH_MAP_FAILED';
      const netDown = isNetworkUnreachableError(
        res.status,
        code,
        res.error?.message,
      );
      throw new TryOnSynthesisError(
        mapVietnameseErrorMessage(res.status, code, res.error?.message),
        netDown ? 'BFF_UNREACHABLE' : code,
        { statusCode: res.status, isNetworkUnreachable: netDown },
      );
    }

    const raw = asRecord(res.data);
    const depthMapDataUrl = pickString(
      raw,
      'depthMapDataUrl',
      'depth_map_data_url',
    );
    const clothMaskDataUrl = pickString(
      raw,
      'clothMaskDataUrl',
      'cloth_mask_data_url',
    );
    const personMaskDataUrl =
      pickString(raw, 'personMaskDataUrl', 'person_mask_data_url') ??
      clothMaskDataUrl;

    if (
      !depthMapDataUrl ||
      !depthMapDataUrl.startsWith('data:image/') ||
      !clothMaskDataUrl ||
      !clothMaskDataUrl.startsWith('data:image/') ||
      !personMaskDataUrl
    ) {
      throw new TryOnSynthesisError(
        'Dữ liệu bản đồ chiều sâu 3D trả về không hợp lệ.',
        'DEPTH_MAP_INVALID_OUTPUT',
        { statusCode: res.status },
      );
    }

    return {
      ok: pickBoolean(raw, 'ok') ?? true,
      depthMapDataUrl,
      clothMaskDataUrl,
      personMaskDataUrl,
      width: pickNumber(raw, 'width') ?? 384,
      height: pickNumber(raw, 'height') ?? 512,
      depthBackend:
        pickString(raw, 'depthBackend', 'depth_backend') ??
        'depth_anything_v2_onnx',
      latencyMs: pickNumber(raw, 'latencyMs', 'latency_ms') ?? 0,
      zeroPiiRamOnly:
        pickBoolean(raw, 'zeroPiiRamOnly', 'zero_pii_ram_only') ?? true,
    };
  } finally {
    linked.cleanup();
  }
}

export const defaultVtonProviderAdapter: VtonProviderAdapter = {
  synthesize: synthesizeTryOn,
};
