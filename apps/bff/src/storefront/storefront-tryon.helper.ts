import { createHash, randomBytes } from 'node:crypto';
import {
  boundedMapSet,
  createApiErrorResponse,
  DECART_DEFAULT_VTON_MODEL,
  DECART_FREE_SETUP_URL,
  ErrorCode,
  FAL_BILLING_SETUP_URL,
  FAL_DEFAULT_REALTIME_VTON_MODEL,
  isSanitizedTryOnResultUrl,
  TRYON_DEFAULT_MAX_STREAM_SECONDS,
  TRYON_DEFAULT_RETENTION_SECONDS,
  TRYON_STREAM_MAX_SECONDS,
  TRYON_ZERO_TRUST_SHIELDS,
  TryOnCapabilitiesSchema,
  TryOnProviderTier,
  type LiveVideoProvider,
  type TryOnCapabilitiesDTO,
  type TryOnDeviceBackend,
  type TryOnMotionReelPreset,
  type TryOnStreamTokenResponse,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import type { Response } from 'express';
import type { HttpProxyService, ProxyResponseResult } from '../common/http-proxy.service';
import { isProductionRuntime, type BffConfig } from '../config/env';
import type { AuthenticatedRequest } from '../security/auth-types';
import type { BufferedTryOnRequest } from '../security/guards';

const ALLOWED_HTTPS_TUNNEL_SUFFIXES = [
  '.trycloudflare.com',
  '.modal.run',
  '.ngrok-free.app',
  '.ngrok.app',
] as const;

const SUBDOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export type TunnelUrlValidationResult =
  | { ok: true; normalizedUrl: string }
  | { ok: false; reason: string };

function isBlockedPrivateOrInternalHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (
    lower === '0.0.0.0' ||
    lower === '[::]' ||
    lower === '[::1]' ||
    lower === '::' ||
    lower === '::1' ||
    lower === 'metadata.google.internal'
  ) {
    return true;
  }
  const ipv4Match = lower.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4Match) return false;
  const octets = [
    Number.parseInt(ipv4Match[1] ?? '0', 10),
    Number.parseInt(ipv4Match[2] ?? '0', 10),
    Number.parseInt(ipv4Match[3] ?? '0', 10),
    Number.parseInt(ipv4Match[4] ?? '0', 10),
  ];
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a = 0, b = 0] = octets;
  if (a === 127 || a === 0 || a === 10) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return true; // Reject all raw IPv4 literals on HTTPS tunnel URLs
}

export function validateLiveVideoTunnelUrl(
  rawUrl: string,
  options?: { nodeEnv?: string; appEnv?: string },
): TunnelUrlValidationResult {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { ok: false, reason: 'URL tunnel không được để trống.' };

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'Định dạng REMOTE_STREAM_VTON_URL không hợp lệ.' };
  }

  if (parsed.username !== '' || parsed.password !== '') {
    return {
      ok: false,
      reason: 'REMOTE_STREAM_VTON_URL không được chứa thông tin xác thực (username/password) trong URL.',
    };
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    return {
      ok: false,
      reason: 'REMOTE_STREAM_VTON_URL không được chứa query string hoặc hash fragment.',
    };
  }
  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    return {
      ok: false,
      reason: 'REMOTE_STREAM_VTON_URL chỉ chấp nhận origin gốc (không chấp nhận đường dẫn con).',
    };
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!hostname || hostname.endsWith('.')) {
    return { ok: false, reason: 'Hostname của tunnel không hợp lệ.' };
  }

  const isProd =
    isProductionRuntime(
      options?.nodeEnv ?? process.env.NODE_ENV,
      options?.appEnv ?? process.env.APP_ENV,
    ) || isProductionRuntime('', process.env.APP_ENV);

  if (parsed.protocol === 'http:') {
    if (isProd) {
      return {
        ok: false,
        reason:
          'Chặn SSRF (Production): Không cho phép kết nối HTTP loopback (127.0.0.1:4029 / localhost:4029) trong môi trường production; bắt buộc dùng HTTPS tunnel hợp lệ.',
      };
    }
    if ((hostname === '127.0.0.1' || hostname === 'localhost') && parsed.port === '4029') {
      return { ok: true, normalizedUrl: `http://${hostname}:4029` };
    }
    return {
      ok: false,
      reason:
        'Giao thức HTTP chỉ cho phép duy nhất cổng local video worker http://127.0.0.1:4029 hoặc http://localhost:4029 (chặn toàn bộ cổng nội bộ DB/Redis/MinIO/Ollama và IP nội bộ).',
    };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, reason: 'REMOTE_STREAM_VTON_URL bắt buộc dùng giao thức https://.' };
  }
  if (parsed.port !== '' && parsed.port !== '443') {
    return { ok: false, reason: 'Tunnel HTTPS công khai không được chỉ định cổng nội bộ tùy chỉnh.' };
  }
  if (hostname === 'localhost' || hostname.startsWith('[') || isBlockedPrivateOrInternalHost(hostname)) {
    return {
      ok: false,
      reason: 'Chặn SSRF: Không cho phép trỏ tunnel vào địa chỉ IP nội bộ, loopback hoặc cloud metadata.',
    };
  }

  const matchedSuffix = ALLOWED_HTTPS_TUNNEL_SUFFIXES.find((suffix) => hostname.endsWith(suffix));
  if (!matchedSuffix) {
    return {
      ok: false,
      reason:
        'Chặn SSRF: Chỉ chấp nhận domain tunnel thuộc *.trycloudflare.com, *.modal.run, *.ngrok-free.app, *.ngrok.app hoặc local dev http://127.0.0.1:4029.',
    };
  }

  const prefix = hostname.slice(0, hostname.length - matchedSuffix.length);
  const labels = prefix.split('.');
  if (!prefix || labels.length === 0 || labels.some((label) => !SUBDOMAIN_LABEL_RE.test(label))) {
    return { ok: false, reason: 'Subdomain của tunnel không hợp lệ.' };
  }

  return { ok: true, normalizedUrl: `https://${hostname}` };
}

export type TryOnLightingPreset = 'morning' | 'atelier' | 'evening';
export type TryOnQualityMode = 'fast' | 'hd';
export type TryOnGarmentScanSlot = 'upper' | 'lower' | 'onePiece' | 'outerwear';
export type TryOnMotionReelClothType = 'upper' | 'lower' | 'overall' | 'outerwear' | 'ao_dai';
export type TryOnMotionReelMode = 'offline_2_5d' | 'cloud_i2v' | 'auto';

export interface TryOnConversionSignalMetadata {
  productId: string;
  skuId?: string;
  variantId?: string;
  skuCode?: string;
  sizeCode?: string;
  sessionId?: string;
}

export interface TryOnSynthesizeGarmentPayload {
  productId: string;
  variantId: string;
  slot: string;
  cleanGarmentUrl768x1024?: string;
  colorHex?: string;
}

export interface TryOnSynthesizeRequestPayload {
  personFrameHash: string;
  lightingPreset: TryOnLightingPreset;
  poseLandmarks?: unknown[];
  garments: TryOnSynthesizeGarmentPayload[];
  personImageDataUrl?: string;
  qualityMode?: TryOnQualityMode;
}

const TRYON_QUALITY_MODES: ReadonlySet<TryOnQualityMode> = new Set(['fast', 'hd']);
const TRYON_LIGHTING_PRESETS: ReadonlySet<TryOnLightingPreset> = new Set([
  'morning',
  'atelier',
  'evening',
]);
const TRYON_GARMENT_SCAN_SLOTS: ReadonlySet<TryOnGarmentScanSlot> = new Set([
  'upper',
  'lower',
  'onePiece',
  'outerwear',
]);
const TRYON_MOTION_REEL_PRESETS: ReadonlySet<TryOnMotionReelPreset> = new Set([
  'editorial_sway',
  'runway_zoom',
  'gentle_breeze',
  'depth_orbit',
]);
const TRYON_MOTION_REEL_MODES: ReadonlySet<TryOnMotionReelMode> = new Set([
  'offline_2_5d',
  'cloud_i2v',
  'auto',
]);
const TRYON_SLOT_TO_OUTFIT_SLOT: Record<string, string> = {
  upper: 'TOP',
  top: 'TOP',
  lower: 'BOTTOM',
  bottom: 'BOTTOM',
  onepiece: 'ONE_PIECE',
  one_piece: 'ONE_PIECE',
  outerwear: 'OUTERWEAR',
  accessory: 'ACCESSORY',
};

const TRYON_REMOTE_GPU_HEALTH_TIMEOUT_MS = 4_000;
const TRYON_STREAM_TOKEN_TTL_SECONDS = 60;
const TRYON_STREAM_DEFAULT_DAILY_LIMIT = 12;
const TRYON_SIGNAL_TIMEOUT_MS = 5_000;

const SECRET_RESPONSE_KEYS = new Set([
  'workersecret',
  'internalsecret',
  'x-tryon-worker-secret',
  'x_tryon_worker_secret',
  'x-internal-secret',
  'x_internal_secret',
  'remotestreamtoken',
  'remote_stream_token',
  'remotestreamvtonsecret',
  'remote_stream_vton_secret',
  'remotestreamvtonurl',
  'remote_stream_vton_url',
  'workerendpoint',
  'worker_endpoint',
  'internalurl',
  'internal_url',
  'apikey',
  'api_key',
  'masterapikey',
  'master_api_key',
  'decartapikey',
  'decart_api_key',
  'falkey',
  'fal_key',
  'secret',
  'authorization',
]);

const STREAM_TOKEN_SECRET_RESPONSE_KEYS = new Set([
  'workersecret',
  'internalsecret',
  'x-tryon-worker-secret',
  'x_tryon_worker_secret',
  'x-internal-secret',
  'x_internal_secret',
  'remotestreamtoken',
  'remote_stream_token',
  'remotestreamvtonsecret',
  'remote_stream_vton_secret',
  'remotestreamvtonurl',
  'remote_stream_vton_url',
  'workerendpoint',
  'worker_endpoint',
  'internalurl',
  'internal_url',
  'masterapikey',
  'master_api_key',
  'decartapikey',
  'decart_api_key',
  'falkey',
  'fal_key',
  'secret',
  'authorization',
]);

/**
 * Resolve optional `qualityMode` / `quality_mode` from a synthesize body.
 * `undefined`/`null`/empty -> `{ ok: true, value: undefined }` (legacy callers);
 * `'fast' | 'hd'` (case-insensitive) -> normalized; anything else -> `{ ok: false }`.
 */
export function resolveTryOnQualityMode(
  raw: unknown,
): { ok: true; value: TryOnQualityMode | undefined } | { ok: false } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: true, value: undefined };
  }
  const record = raw as Record<string, unknown>;
  const candidate = record.qualityMode ?? record.quality_mode;
  if (candidate === undefined || candidate === null) {
    return { ok: true, value: undefined };
  }
  if (typeof candidate !== 'string') {
    return { ok: false };
  }
  const normalized = candidate.trim().toLowerCase();
  if (normalized.length === 0) {
    return { ok: true, value: undefined };
  }
  return TRYON_QUALITY_MODES.has(normalized as TryOnQualityMode)
    ? { ok: true, value: normalized as TryOnQualityMode }
    : { ok: false };
}

export function normalizeBffGarmentScanSlot(
  rawSlot: unknown,
): TryOnGarmentScanSlot | null | 'INVALID' {
  if (rawSlot === undefined || rawSlot === null) {
    return null;
  }
  if (typeof rawSlot !== 'string') {
    return 'INVALID';
  }
  const trimmed = rawSlot.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (TRYON_GARMENT_SCAN_SLOTS.has(trimmed as TryOnGarmentScanSlot)) {
    return trimmed as TryOnGarmentScanSlot;
  }
  const lower = trimmed.toLowerCase().replace(/-/g, '_');
  if (lower === 'upper' || lower === 'top') return 'upper';
  if (lower === 'lower' || lower === 'bottom' || lower === 'pants' || lower === 'skirt') {
    return 'lower';
  }
  if (lower === 'onepiece' || lower === 'one_piece' || lower === 'overall' || lower === 'dress') {
    return 'onePiece';
  }
  if (lower === 'outerwear' || lower === 'jacket' || lower === 'coat' || lower === 'blazer') {
    return 'outerwear';
  }
  return 'INVALID';
}

export function normalizeBffMotionReelMode(
  rawMode: unknown,
): TryOnMotionReelMode | null | 'INVALID' {
  if (rawMode === undefined || rawMode === null) return null;
  if (typeof rawMode !== 'string') return 'INVALID';
  const cleaned = rawMode.trim().toLowerCase().replace(/-/g, '_');
  if (cleaned.length === 0) return null;
  return TRYON_MOTION_REEL_MODES.has(cleaned as TryOnMotionReelMode)
    ? (cleaned as TryOnMotionReelMode)
    : 'INVALID';
}

export function normalizeBffMotionReelPreset(
  rawPreset: unknown,
): TryOnMotionReelPreset | 'INVALID' {
  if (rawPreset === undefined || rawPreset === null) return 'editorial_sway';
  if (typeof rawPreset !== 'string') return 'INVALID';
  const cleaned = rawPreset.trim().toLowerCase().replace(/-/g, '_');
  if (cleaned.length === 0) return 'editorial_sway';
  return TRYON_MOTION_REEL_PRESETS.has(cleaned as TryOnMotionReelPreset)
    ? (cleaned as TryOnMotionReelPreset)
    : 'INVALID';
}

export function normalizeBffMotionReelClothType(
  rawClothType: unknown,
): TryOnMotionReelClothType | 'INVALID' {
  if (rawClothType === undefined || rawClothType === null) return 'upper';
  if (typeof rawClothType !== 'string') return 'INVALID';
  const cleaned = rawClothType.trim().toLowerCase().replace(/-/g, '_');
  if (cleaned.length === 0) return 'upper';
  if (cleaned === 'upper' || cleaned === 'top' || cleaned === 'tops') return 'upper';
  if (cleaned === 'lower' || cleaned === 'bottom' || cleaned === 'pants' || cleaned === 'skirt') {
    return 'lower';
  }
  if (
    cleaned === 'overall' ||
    cleaned === 'onepiece' ||
    cleaned === 'one_piece' ||
    cleaned === 'dress'
  ) {
    return 'overall';
  }
  if (
    cleaned === 'outerwear' ||
    cleaned === 'jacket' ||
    cleaned === 'coat' ||
    cleaned === 'blazer'
  ) {
    return 'outerwear';
  }
  if (cleaned === 'ao_dai' || cleaned === 'aodai') return 'ao_dai';
  return 'INVALID';
}

export function scrubSecretText(
  raw: string,
  secrets: readonly (string | undefined)[],
): string {
  let sanitized = raw;
  for (const secret of secrets) {
    const trimmed = secret?.trim();
    if (trimmed && trimmed.length >= 6) {
      sanitized = sanitized.split(trimmed).join('[REDACTED]');
    }
  }
  return sanitized
    .replace(/Bearer\s+[A-Za-z0-9._\-+/=]{8,}/gi, 'Bearer [REDACTED]')
    .replace(/x-api-key['":\s=]+[A-Za-z0-9._\-+/=]{8,}/gi, 'x-api-key=[REDACTED]');
}

export function stripStreamTokenSecrets(
  value: unknown,
  masterSecrets: readonly (string | undefined)[],
  depth = 0,
): unknown {
  if (depth > 8 || value === null || value === undefined) return value;
  if (typeof value === 'string') return scrubSecretText(value, masterSecrets);
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => stripStreamTokenSecrets(item, masterSecrets, depth + 1));
  }
  const output: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    const normalized = key.trim().toLowerCase();
    if (
      STREAM_TOKEN_SECRET_RESPONSE_KEYS.has(normalized) ||
      normalized.endsWith('secret')
    ) {
      continue;
    }
    if ((normalized === 'apikey' || normalized === 'api_key') && typeof val === 'string') {
      const trimmedVal = val.trim();
      const matchesMaster = masterSecrets.some((secret) => {
        const s = secret?.trim();
        return Boolean(s && s.length >= 6 && (trimmedVal === s || trimmedVal.includes(s)));
      });
      if (matchesMaster) continue;
    }
    output[key] = stripStreamTokenSecrets(val, masterSecrets, depth + 1);
  }
  return output;
}

export function stripInternalWorkerSecrets(value: unknown, depth = 0): unknown {
  if (depth > 8 || value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripInternalWorkerSecrets(item, depth + 1));
  }
  const output: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    const normalized = key.trim().toLowerCase();
    if (SECRET_RESPONSE_KEYS.has(normalized) || normalized.endsWith('secret')) {
      continue;
    }
    output[key] = stripInternalWorkerSecrets(val, depth + 1);
  }
  return output;
}

export function wrapTryOnSuccessEnvelopeIfNeeded(payload: unknown, isOk: boolean): unknown {
  if (!isOk || !payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return payload;
  }
  const rec = payload as Record<string, unknown>;
  if (typeof rec.success === 'boolean' && 'data' in rec) {
    return rec;
  }
  const inner =
    rec.data && typeof rec.data === 'object' && !Array.isArray(rec.data)
      ? (rec.data as Record<string, unknown>)
      : rec;
  return {
    ...inner,
    success: rec.ok !== false,
    data: inner,
    error: null,
  };
}

export function enforceMaxTryOnJsonPayloadSize(params: {
  req: BufferedTryOnRequest;
  body: unknown;
  maxBytes: number;
  res: Response;
  message: string;
  serviceName: string;
}): boolean {
  const rawLenHeader = params.req.headers?.['content-length'];
  const parsedContentLength =
    typeof rawLenHeader === 'string'
      ? Number.parseInt(rawLenHeader, 10)
      : Array.isArray(rawLenHeader) && rawLenHeader[0]
        ? Number.parseInt(rawLenHeader[0], 10)
        : Number.NaN;

  const bufferedBytes =
    params.req._collectedRawBody?.byteLength ?? params.req.rawBody?.byteLength ?? 0;

  let effectiveBytes = Math.max(
    bufferedBytes,
    Number.isFinite(parsedContentLength) && parsedContentLength > 0 ? parsedContentLength : 0,
  );

  if (effectiveBytes <= params.maxBytes && params.body !== undefined && params.body !== null) {
    try {
      const serialized =
        typeof params.body === 'string' ? params.body : JSON.stringify(params.body);
      effectiveBytes = Math.max(effectiveBytes, Buffer.byteLength(serialized, 'utf8'));
    } catch {
      // Schema validation handles malformed bodies downstream
    }
  }

  if (effectiveBytes > params.maxBytes) {
    const correlationId = getOrCreateCorrelationId((params.req.headers ?? {}) as HeaderBag);
    params.res.status(413).json(
      createApiErrorResponse(
        ErrorCode.VALIDATION_ERROR,
        params.message,
        { maxBytes: params.maxBytes, actualBytes: effectiveBytes },
        { correlationId, service: params.serviceName },
      ),
    );
    return false;
  }

  return true;
}

export function resolveLiveVideoProviderPref():
  | 'auto'
  | 'decart_lucy'
  | 'fal_lucy'
  | 'remote_gpu'
  | 'disabled' {
  const raw = (process.env.TRYON_LIVE_VIDEO_PROVIDER ?? 'auto').trim().toLowerCase();
  if (raw === 'disabled' || raw === 'none' || raw === 'off' || raw === 'false') {
    return 'disabled';
  }
  if (raw === 'decart_lucy' || raw === 'decart') return 'decart_lucy';
  if (raw === 'fal_lucy' || raw === 'fal_realtime' || raw === 'fal') return 'fal_lucy';
  if (raw === 'remote_gpu') return 'remote_gpu';
  return 'auto';
}

export function resolveDecartVtonModel(): string {
  return process.env.DECART_VTON_MODEL?.trim() || DECART_DEFAULT_VTON_MODEL;
}

export function resolveFalRealtimeVtonModel(): string {
  return process.env.FAL_REALTIME_VTON_MODEL?.trim() || FAL_DEFAULT_REALTIME_VTON_MODEL;
}

export function resolveRemoteGpuLiveModel(): string {
  return process.env.REMOTE_STREAM_VTON_MODEL?.trim() || 'catvton-lcm-dual-t4-live';
}

export function resolveEffectiveRemoteStreamVtonUrl(config: BffConfig): string {
  const raw = (process.env.REMOTE_STREAM_VTON_URL ?? '').trim();
  if (!raw) return '';
  const check = validateLiveVideoTunnelUrl(raw, {
    nodeEnv: config.nodeEnv,
    appEnv: config.appEnv,
  });
  return check.ok ? check.normalizedUrl : '';
}

export function resolveStreamMaxSeconds(): number {
  const raw = process.env.TRYON_STREAM_MAX_SECONDS?.trim();
  if (!raw) return TRYON_STREAM_MAX_SECONDS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 1) return TRYON_STREAM_MAX_SECONDS;
  return Math.min(parsed, TRYON_STREAM_MAX_SECONDS);
}

export function resolveStreamDailyLimit(): number {
  const raw = process.env.TRYON_STREAM_DAILY_LIMIT?.trim();
  if (!raw) return TRYON_STREAM_DEFAULT_DAILY_LIMIT;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 1) return TRYON_STREAM_DEFAULT_DAILY_LIMIT;
  return Math.min(parsed, 1_000);
}

export function secondsUntilNextUtcMidnight(nowMs: number): number {
  const now = new Date(nowMs);
  const nextMidnightMs = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + 1,
    0,
    0,
    0,
    0,
  );
  return Math.max(1, Math.ceil((nextMidnightMs - nowMs) / 1000));
}

export function getDailyStreamUsage(
  usageStore: Map<string, { dayKey: string; count: number }>,
  callerKey: string,
  nowMs: number,
): number {
  const dayKey = new Date(nowMs).toISOString().slice(0, 10);
  const existing = usageStore.get(callerKey);
  return existing && existing.dayKey === dayKey ? existing.count : 0;
}

export function incrementDailyStreamUsage(
  usageStore: Map<string, { dayKey: string; count: number }>,
  callerKey: string,
  nowMs: number,
): number {
  const dayKey = new Date(nowMs).toISOString().slice(0, 10);
  const existing = usageStore.get(callerKey);
  const nextCount = existing && existing.dayKey === dayKey ? existing.count + 1 : 1;
  boundedMapSet(
    usageStore,
    callerKey,
    { dayKey, count: nextCount },
    2_000,
    (entry) => entry.dayKey !== dayKey,
  );
  return nextCount;
}

export async function mintOrVerifyRemoteGpuStreamToken(params: {
  config: BffConfig;
  usageStore: Map<string, { dayKey: string; count: number }>;
  res: Response;
  correlationId: string;
  remoteTunnelUrl: string;
  streamMaxSeconds: number;
  dailyLimit: number;
  usedToday: number;
  callerQuotaKey: string;
  nowMs: number;
}): Promise<void> {
  const remoteModel = resolveRemoteGpuLiveModel();
  const currentRemaining = Math.max(0, params.dailyLimit - params.usedToday);

  if (!params.remoteTunnelUrl) {
    const unconfMessage =
      'Chưa kết nối Kaggle Dual-T4 Video Tunnel (REMOTE_STREAM_VTON_URL). Vui lòng dán cấu hình tunnel trong Admin AI Ops hoặc dùng ngay Ảnh HD Offline RTX 3050 Ti 0đ.';
    params.res.status(503).json({
      ok: false,
      provider: 'none' satisfies LiveVideoProvider,
      model: remoteModel,
      code: 'REMOTE_STREAM_GPU_REQUIRED',
      fallbackMode: 'SELF_HOSTED_OFFLINE_HD',
      streamMaxSeconds: params.streamMaxSeconds,
      dailyRemaining: currentRemaining,
      dailyLimit: params.dailyLimit,
      message: unconfMessage,
      success: false,
      data: null,
      error: {
        code: 'REMOTE_STREAM_GPU_REQUIRED',
        message: unconfMessage,
      },
      meta: {
        correlationId: params.correlationId,
        timestamp: new Date().toISOString(),
        service: params.config.serviceName,
      },
    });
    return;
  }

  let tunnelHealthy = false;
  try {
    const healthResp = await fetch(`${params.remoteTunnelUrl}/health`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'ngrok-skip-browser-warning': 'true',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(TRYON_REMOTE_GPU_HEALTH_TIMEOUT_MS),
    });
    if (healthResp.ok) {
      const rawText = (await healthResp.text()).trim();
      if (!rawText) {
        tunnelHealthy = true;
      } else {
        try {
          const parsed = JSON.parse(rawText) as Record<string, unknown>;
          tunnelHealthy = parsed?.ok !== false && parsed?.healthy !== false;
        } catch {
          tunnelHealthy = true;
        }
      }
    }
  } catch {
    tunnelHealthy = false;
  }

  if (!tunnelHealthy) {
    const offlineMessage =
      'Kaggle Dual-T4 Video Tunnel hiện đang ngoại tuyến hoặc đã hết phiên. Vui lòng cập nhật link tunnel mới trong Admin AI Ops hoặc dùng ngay Ảnh HD Offline RTX 3050 Ti 0đ.';
    params.res.status(503).json({
      ok: false,
      provider: 'none' satisfies LiveVideoProvider,
      model: remoteModel,
      code: 'REMOTE_STREAM_GPU_REQUIRED',
      fallbackMode: 'SELF_HOSTED_OFFLINE_HD',
      streamMaxSeconds: params.streamMaxSeconds,
      dailyRemaining: currentRemaining,
      dailyLimit: params.dailyLimit,
      message: offlineMessage,
      success: false,
      data: null,
      error: {
        code: 'REMOTE_STREAM_GPU_REQUIRED',
        message: offlineMessage,
      },
      meta: {
        correlationId: params.correlationId,
        timestamp: new Date().toISOString(),
        service: params.config.serviceName,
      },
    });
    return;
  }

  const newUsedToday = incrementDailyStreamUsage(
    params.usageStore,
    params.callerQuotaKey,
    params.nowMs,
  );
  const dailyRemaining = Math.max(0, params.dailyLimit - newUsedToday);
  params.res.setHeader('X-TryOn-Stream-Daily-Remaining', String(dailyRemaining));

  const ephemeralSessionToken = `rtk_${randomBytes(16).toString('hex')}`;
  const expiresAt = new Date(
    params.nowMs + TRYON_STREAM_TOKEN_TTL_SECONDS * 1000,
  ).toISOString();

  const payload: TryOnStreamTokenResponse = {
    ok: true,
    provider: 'remote_gpu',
    model: remoteModel,
    apiKey: ephemeralSessionToken,
    expiresAt,
    streamMaxSeconds: params.streamMaxSeconds,
    dailyRemaining,
    dailyLimit: params.dailyLimit,
  };

  params.res.status(200).json({
    ...payload,
    success: true,
    data: payload,
    error: null,
    meta: {
      correlationId: params.correlationId,
      timestamp: new Date().toISOString(),
      service: params.config.serviceName,
    },
  });
}

export function mergeBffLiveVideoCapabilities(
  base: TryOnCapabilitiesDTO,
  config: BffConfig,
): TryOnCapabilitiesDTO {
  const liveProviderPref = resolveLiveVideoProviderPref();
  const resolvedModel = resolveDecartVtonModel();
  const streamMaxSeconds = Math.min(
    base.streamMaxSeconds ?? TRYON_STREAM_MAX_SECONDS,
    resolveStreamMaxSeconds(),
  );
  const maxStreamSeconds = Math.min(
    base.maxStreamSeconds ?? TRYON_DEFAULT_MAX_STREAM_SECONDS,
    streamMaxSeconds,
  );
  const hasBffDecartKey = Boolean(process.env.DECART_API_KEY?.trim());
  const hasBffFalKey = Boolean(process.env.FAL_KEY?.trim());
  const resolvedFalModel = resolveFalRealtimeVtonModel();

  if (liveProviderPref === 'disabled') {
    const nextTier =
      base.activeTier === TryOnProviderTier.TIER3_REALTIME_VIDEO_WEBRTC
        ? base.hdImageVtonAvailable
          ? TryOnProviderTier.TIER2_CLOUD_HD_IMAGE
          : TryOnProviderTier.UNCONFIGURED
        : base.activeTier;
    return {
      ...base,
      activeTier: nextTier,
      realtimeVideoAvailable: false,
      streamVtonAvailable: false,
      maxStreamSeconds,
      streamMaxSeconds,
      liveVideoProvider: 'none',
      liveVideoModel: base.liveVideoModel || resolvedModel,
      liveVideoFreeSetupUrl: base.liveVideoFreeSetupUrl || DECART_FREE_SETUP_URL,
    };
  }

  const hasRemoteGpuConfigured = resolveEffectiveRemoteStreamVtonUrl(config).length > 0;
  const upstreamRemoteGpuLive =
    base.liveVideoProvider === 'remote_gpu' &&
    Boolean(base.streamVtonAvailable || base.realtimeVideoAvailable);

  if (
    liveProviderPref === 'remote_gpu' ||
    (liveProviderPref === 'auto' && hasRemoteGpuConfigured) ||
    (liveProviderPref === 'fal_lucy' && !hasBffFalKey && hasRemoteGpuConfigured)
  ) {
    if (hasRemoteGpuConfigured || upstreamRemoteGpuLive) {
      const cleanedProviders = base.activeProviders.filter(
        (provider) => provider !== 'fal_lucy' && provider !== 'decart_lucy',
      );
      const mergedProviders = cleanedProviders.includes('remote_gpu')
        ? cleanedProviders
        : ['remote_gpu', ...cleanedProviders];
      const remoteModel =
        base.liveVideoModel &&
        base.liveVideoModel !== FAL_DEFAULT_REALTIME_VTON_MODEL &&
        base.liveVideoModel !== DECART_DEFAULT_VTON_MODEL
          ? base.liveVideoModel
          : resolveRemoteGpuLiveModel();

      return {
        ...base,
        activeTier: TryOnProviderTier.TIER3_REALTIME_VIDEO_WEBRTC,
        realtimeVideoAvailable: true,
        streamVtonAvailable: true,
        activeProviders: mergedProviders,
        maxStreamSeconds,
        streamMaxSeconds,
        liveVideoProvider: 'remote_gpu',
        liveVideoModel: remoteModel,
        liveVideoFreeSetupUrl: base.liveVideoFreeSetupUrl || DECART_FREE_SETUP_URL,
      };
    }

    const nextTier =
      base.activeTier === TryOnProviderTier.TIER3_REALTIME_VIDEO_WEBRTC
        ? base.hdImageVtonAvailable
          ? TryOnProviderTier.TIER2_CLOUD_HD_IMAGE
          : TryOnProviderTier.UNCONFIGURED
        : base.activeTier;
    return {
      ...base,
      activeTier: nextTier,
      realtimeVideoAvailable: false,
      streamVtonAvailable: false,
      activeProviders: base.activeProviders.filter(
        (provider) =>
          provider !== 'fal_lucy' &&
          provider !== 'decart_lucy' &&
          provider !== 'remote_gpu',
      ),
      maxStreamSeconds,
      streamMaxSeconds,
      liveVideoProvider: 'none',
      liveVideoModel: resolveRemoteGpuLiveModel(),
      liveVideoFreeSetupUrl: base.liveVideoFreeSetupUrl || DECART_FREE_SETUP_URL,
    };
  }

  if (liveProviderPref === 'fal_lucy' && hasBffFalKey) {
    const mergedProviders = base.activeProviders.includes('fal_lucy')
      ? [...base.activeProviders]
      : ['fal_lucy', ...base.activeProviders];
    return {
      ...base,
      activeTier: TryOnProviderTier.TIER3_REALTIME_VIDEO_WEBRTC,
      realtimeVideoAvailable: true,
      streamVtonAvailable: true,
      activeProviders: mergedProviders,
      maxStreamSeconds,
      streamMaxSeconds,
      liveVideoProvider: 'fal_lucy',
      liveVideoModel: resolvedFalModel,
      liveVideoFreeSetupUrl: FAL_BILLING_SETUP_URL,
    };
  }

  if (hasBffDecartKey && liveProviderPref !== 'fal_lucy') {
    const mergedProviders = base.activeProviders.includes('decart_lucy')
      ? [...base.activeProviders]
      : ['decart_lucy', ...base.activeProviders];
    return {
      ...base,
      activeTier: TryOnProviderTier.TIER3_REALTIME_VIDEO_WEBRTC,
      realtimeVideoAvailable: true,
      streamVtonAvailable: true,
      activeProviders: mergedProviders,
      maxStreamSeconds,
      streamMaxSeconds,
      liveVideoProvider: 'decart_lucy',
      liveVideoModel: base.liveVideoModel || resolvedModel,
      liveVideoFreeSetupUrl: base.liveVideoFreeSetupUrl || DECART_FREE_SETUP_URL,
    };
  }

  const upstreamLiveAvailable = Boolean(
    base.streamVtonAvailable || base.realtimeVideoAvailable,
  );
  const inferredProvider: LiveVideoProvider =
    base.liveVideoProvider ??
    (upstreamLiveAvailable
      ? base.activeProviders.includes('decart_lucy')
        ? 'decart_lucy'
        : 'remote_gpu'
      : 'none');

  return {
    ...base,
    streamVtonAvailable: base.streamVtonAvailable ?? upstreamLiveAvailable,
    maxStreamSeconds,
    streamMaxSeconds,
    liveVideoProvider: inferredProvider,
    liveVideoModel: base.liveVideoModel || resolvedModel,
    liveVideoFreeSetupUrl: base.liveVideoFreeSetupUrl || DECART_FREE_SETUP_URL,
  };
}

export function buildUnconfiguredCapabilities(): TryOnCapabilitiesDTO {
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
    loraLoaded: false,
    vramFreeMb: 0,
    gpuName: '',
    streamVtonAvailable: false,
    streamMaxSeconds: TRYON_STREAM_MAX_SECONDS,
    liveVideoProvider: 'none',
    liveVideoModel: resolveDecartVtonModel(),
    liveVideoFreeSetupUrl: DECART_FREE_SETUP_URL,
    smoothLiveMirror60Fps: false,
    depth3dVideoReady: false,
    deviceBackend: 'cpu',
  };
}

export function extractValidCapabilities(body: unknown): TryOnCapabilitiesDTO | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const rec = body as Record<string, unknown>;
  const candidate =
    rec.data && typeof rec.data === 'object' && !Array.isArray(rec.data)
      ? (rec.data as Record<string, unknown>)
      : rec;

  const parsed = TryOnCapabilitiesSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export function buildMergedTryOnCapabilitiesResponse(params: {
  upstreamOk: boolean;
  upstreamBody: unknown;
  config: BffConfig;
  correlationId: string;
}): Record<string, unknown> {
  const parsedUpstream = params.upstreamOk
    ? extractValidCapabilities(params.upstreamBody)
    : null;

  if (parsedUpstream) {
    const merged = mergeBffLiveVideoCapabilities(parsedUpstream, params.config);
    const upstreamRaw =
      params.upstreamBody &&
      typeof params.upstreamBody === 'object' &&
      !Array.isArray(params.upstreamBody)
        ? (params.upstreamBody as Record<string, unknown>)
        : {};
    const upstreamData =
      upstreamRaw.data &&
      typeof upstreamRaw.data === 'object' &&
      !Array.isArray(upstreamRaw.data)
        ? (upstreamRaw.data as Record<string, unknown>)
        : upstreamRaw;
    const offlineMotionReelReady =
      typeof upstreamData.offlineMotionReelReady === 'boolean'
        ? upstreamData.offlineMotionReelReady
        : typeof upstreamRaw.offlineMotionReelReady === 'boolean'
          ? upstreamRaw.offlineMotionReelReady
          : Boolean(merged.localWorkerOnline && merged.weightsReady);
    const cloudI2vReady =
      typeof upstreamData.cloudI2vReady === 'boolean'
        ? upstreamData.cloudI2vReady
        : typeof upstreamRaw.cloudI2vReady === 'boolean'
          ? upstreamRaw.cloudI2vReady
          : false;
    const inProcessCpuEngine =
      typeof upstreamData.inProcessCpuEngine === 'boolean'
        ? upstreamData.inProcessCpuEngine
        : typeof upstreamRaw.inProcessCpuEngine === 'boolean'
          ? upstreamRaw.inProcessCpuEngine
          : false;
    const smoothLiveMirror60Fps =
      typeof merged.smoothLiveMirror60Fps === 'boolean'
        ? merged.smoothLiveMirror60Fps
        : typeof upstreamData.smoothLiveMirror60Fps === 'boolean'
          ? upstreamData.smoothLiveMirror60Fps
          : typeof upstreamRaw.smoothLiveMirror60Fps === 'boolean'
            ? upstreamRaw.smoothLiveMirror60Fps
            : undefined;
    const depth3dVideoReady =
      typeof merged.depth3dVideoReady === 'boolean'
        ? merged.depth3dVideoReady
        : typeof upstreamData.depth3dVideoReady === 'boolean'
          ? upstreamData.depth3dVideoReady
          : typeof upstreamRaw.depth3dVideoReady === 'boolean'
            ? upstreamRaw.depth3dVideoReady
            : undefined;
    const rawDeviceBackend =
      merged.deviceBackend ?? upstreamData.deviceBackend ?? upstreamRaw.deviceBackend;
    const deviceBackend: TryOnDeviceBackend | undefined =
      rawDeviceBackend === 'cuda' ||
      rawDeviceBackend === 'mps' ||
      rawDeviceBackend === 'cpu'
        ? rawDeviceBackend
        : undefined;
    const payloadWithMotion = {
      ...merged,
      offlineMotionReelReady,
      cloudI2vReady,
      ...(inProcessCpuEngine ? { inProcessCpuEngine: true } : {}),
      ...(smoothLiveMirror60Fps !== undefined ? { smoothLiveMirror60Fps } : {}),
      ...(depth3dVideoReady !== undefined ? { depth3dVideoReady } : {}),
      ...(deviceBackend !== undefined ? { deviceBackend } : {}),
    };
    return {
      ...payloadWithMotion,
      success: true,
      data: payloadWithMotion,
      error: null,
      meta: {
        correlationId: params.correlationId,
        timestamp: new Date().toISOString(),
        service: params.config.serviceName,
      },
    };
  }

  const fallback = {
    ...mergeBffLiveVideoCapabilities(buildUnconfiguredCapabilities(), params.config),
    offlineMotionReelReady: false,
    cloudI2vReady: false,
  };
  return {
    ...fallback,
    success: true,
    data: fallback,
    error: null,
    meta: {
      correlationId: params.correlationId,
      timestamp: new Date().toISOString(),
      service: params.config.serviceName,
      upstreamDegraded: true,
    },
  };
}

export function sanitizeTryOnPayload(payload: unknown): unknown {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return payload;
  }

  const sanitizeRecord = (rec: Record<string, unknown>): Record<string, unknown> => {
    const copy: Record<string, unknown> = { ...rec };
    const urlKeys = ['sanitizedMinioPresignedUrl', 'resultUrl', 'resultImageUrl'] as const;

    for (const key of urlKeys) {
      const val = copy[key];
      if (
        typeof val === 'string' &&
        val.trim().length > 0 &&
        /^https?:\/\//i.test(val.trim()) &&
        !isSanitizedTryOnResultUrl(val.trim())
      ) {
        copy[key] = null;
      }
    }

    const cleanCandidate =
      (typeof copy.sanitizedMinioPresignedUrl === 'string' &&
      copy.sanitizedMinioPresignedUrl.trim().length > 0
        ? copy.sanitizedMinioPresignedUrl.trim()
        : null) ??
      (typeof copy.resultUrl === 'string' && copy.resultUrl.trim().length > 0
        ? copy.resultUrl.trim()
        : null) ??
      (typeof copy.resultImageUrl === 'string' && copy.resultImageUrl.trim().length > 0
        ? copy.resultImageUrl.trim()
        : null);

    if (
      copy.sanitizedMinioPresignedUrl === undefined &&
      cleanCandidate &&
      (/^https?:\/\//i.test(cleanCandidate) ? isSanitizedTryOnResultUrl(cleanCandidate) : true)
    ) {
      copy.sanitizedMinioPresignedUrl = cleanCandidate;
    }

    return copy;
  };

  const top = sanitizeRecord(payload as Record<string, unknown>);
  if (top.data && typeof top.data === 'object' && !Array.isArray(top.data)) {
    top.data = sanitizeRecord(top.data as Record<string, unknown>);
  }
  return top;
}

export function prepareTryOnSynthesizeBody(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const input = raw as Record<string, unknown>;
  const prepared: Record<string, unknown> = { ...input };

  const quality = resolveTryOnQualityMode(input);
  delete prepared.quality_mode;
  if (quality.ok && quality.value) {
    prepared.qualityMode = quality.value;
  } else {
    delete prepared.qualityMode;
  }

  if (
    prepared.personImageDataUrl === undefined &&
    typeof input.personImageBase64 === 'string' &&
    input.personImageBase64.trim().length > 0
  ) {
    prepared.personImageDataUrl = input.personImageBase64.trim();
  }

  if (Array.isArray(input.garments)) {
    prepared.garments = input.garments.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
      const record = item as Record<string, unknown>;
      const garmentCopy: Record<string, unknown> = { ...record };
      const hasGarmentImageUrl =
        typeof record.garmentImageUrl === 'string' &&
        record.garmentImageUrl.trim().length > 0;
      const hasCleanUrl =
        typeof record.cleanGarmentUrl768x1024 === 'string' &&
        record.cleanGarmentUrl768x1024.trim().length > 0;

      if (!hasGarmentImageUrl && hasCleanUrl) {
        garmentCopy.garmentImageUrl = (record.cleanGarmentUrl768x1024 as string).trim();
      } else if (!hasCleanUrl && hasGarmentImageUrl) {
        garmentCopy.cleanGarmentUrl768x1024 = (record.garmentImageUrl as string).trim();
      }
      return garmentCopy;
    });
  }

  return prepared;
}

export function extractUpstreamCacheKey(body: unknown): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  if (typeof record.cacheKey === 'string' && record.cacheKey.trim().length > 0) {
    return record.cacheKey.trim();
  }
  if (record.data && typeof record.data === 'object' && !Array.isArray(record.data)) {
    const dataRecord = record.data as Record<string, unknown>;
    if (typeof dataRecord.cacheKey === 'string' && dataRecord.cacheKey.trim().length > 0) {
      return dataRecord.cacheKey.trim();
    }
  }
  return null;
}

export function isUpstreamTryOnTimeout(
  upstream: ProxyResponseResult,
  serviceName: string,
): boolean {
  if (
    upstream.status !== 504 ||
    !upstream.body ||
    typeof upstream.body !== 'object' ||
    Array.isArray(upstream.body)
  ) {
    return false;
  }
  const record = upstream.body as Record<string, unknown>;
  const err =
    record.error && typeof record.error === 'object'
      ? (record.error as Record<string, unknown>)
      : undefined;
  const meta =
    record.meta && typeof record.meta === 'object'
      ? (record.meta as Record<string, unknown>)
      : undefined;
  return (
    (err?.code === 'UPSTREAM_TIMEOUT' || record.code === 'UPSTREAM_TIMEOUT') &&
    meta?.service === serviceName
  );
}

export function isUpstreamTryOnUnreachable(
  upstream: ProxyResponseResult,
  serviceName: string,
): boolean {
  if (
    upstream.status !== 503 ||
    !upstream.body ||
    typeof upstream.body !== 'object' ||
    Array.isArray(upstream.body)
  ) {
    return false;
  }
  const record = upstream.body as Record<string, unknown>;
  const err =
    record.error && typeof record.error === 'object'
      ? (record.error as Record<string, unknown>)
      : undefined;
  const meta =
    record.meta && typeof record.meta === 'object'
      ? (record.meta as Record<string, unknown>)
      : undefined;
  return err?.code === 'DEPENDENCY_UNAVAILABLE' && meta?.service === serviceName;
}

export function readNonEmptyTryOnString(
  record: Record<string, unknown>,
  ...keys: readonly string[]
): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function hasExplicitTryOnFlag(record: Record<string, unknown>): boolean {
  return (
    record.fromAiTryOn === true ||
    record.tuPhongThuDoAi === true ||
    record.fromAiTryon === true
  );
}

function indexCartItemsBySku(cartResponseBody: unknown): Map<string, Record<string, unknown>> {
  const map = new Map<string, Record<string, unknown>>();
  if (
    !cartResponseBody ||
    typeof cartResponseBody !== 'object' ||
    Array.isArray(cartResponseBody)
  ) {
    return map;
  }
  const root = cartResponseBody as Record<string, unknown>;
  const payload =
    root.data && typeof root.data === 'object' && !Array.isArray(root.data)
      ? (root.data as Record<string, unknown>)
      : root;
  if (!Array.isArray(payload.items)) return map;

  for (const rawItem of payload.items) {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue;
    const item = rawItem as Record<string, unknown>;
    const skuId = readNonEmptyTryOnString(item, 'skuId');
    if (skuId) map.set(skuId, item);
  }
  return map;
}

export function extractTryOnConversionSignals(
  rawBody: unknown,
  cartResponseBody: unknown,
  isBundle: boolean,
): TryOnConversionSignalMetadata[] {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) return [];
  const input = rawBody as Record<string, unknown>;
  const cartBySku = indexCartItemsBySku(cartResponseBody);
  const topLevelSessionId = readNonEmptyTryOnString(
    input,
    'sessionId',
    'tryOnSessionId',
    'tryonSessionId',
  );
  const candidates: Record<string, unknown>[] = [];

  if (isBundle) {
    if (!Array.isArray(input.items)) return [];
    const bundleFlag = hasExplicitTryOnFlag(input);
    for (const rawItem of input.items) {
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue;
      const itemRecord = rawItem as Record<string, unknown>;
      if (bundleFlag || hasExplicitTryOnFlag(itemRecord)) {
        candidates.push(itemRecord);
      }
    }
  } else if (hasExplicitTryOnFlag(input)) {
    candidates.push(input);
  }

  const signals: TryOnConversionSignalMetadata[] = [];
  const seen = new Set<string>();

  for (const item of candidates) {
    const skuId = readNonEmptyTryOnString(item, 'skuId');
    const matchedCartItem = skuId ? cartBySku.get(skuId) : undefined;
    const variantId =
      readNonEmptyTryOnString(item, 'variantId') ??
      (matchedCartItem ? readNonEmptyTryOnString(matchedCartItem, 'variantId') : undefined);
    const productId =
      readNonEmptyTryOnString(item, 'productId') ??
      (matchedCartItem ? readNonEmptyTryOnString(matchedCartItem, 'productId') : undefined) ??
      variantId ??
      skuId;
    if (!productId) continue;

    const skuCode =
      readNonEmptyTryOnString(item, 'skuCode') ??
      (matchedCartItem ? readNonEmptyTryOnString(matchedCartItem, 'skuCode') : undefined);
    const sizeCode =
      readNonEmptyTryOnString(item, 'sizeCode') ??
      (matchedCartItem ? readNonEmptyTryOnString(matchedCartItem, 'sizeCode') : undefined);
    const sessionId =
      readNonEmptyTryOnString(item, 'sessionId', 'tryOnSessionId', 'tryonSessionId') ??
      topLevelSessionId;

    const dedupeKey = `${productId}|${skuId ?? ''}|${variantId ?? ''}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    signals.push({
      productId,
      ...(skuId ? { skuId } : {}),
      ...(variantId ? { variantId } : {}),
      ...(skuCode ? { skuCode } : {}),
      ...(sizeCode ? { sizeCode } : {}),
      ...(sessionId ? { sessionId } : {}),
    });
  }

  return signals;
}

export function fireTryOnConversionSignals(params: {
  signals: readonly TryOnConversionSignalMetadata[];
  req: AuthenticatedRequest;
  extraHeaders: Record<string, string | undefined>;
  proxy: HttpProxyService;
  aiTryonServiceUrl: string;
}): void {
  void Promise.allSettled(
    params.signals.map(async (signal) => {
      const anonymousPayload: Record<string, unknown> = {
        productId: signal.productId,
        ...(signal.skuId ? { skuId: signal.skuId } : {}),
        ...(signal.variantId ? { variantId: signal.variantId } : {}),
        ...(signal.skuCode ? { skuCode: signal.skuCode } : {}),
        ...(signal.sizeCode ? { sizeCode: signal.sizeCode } : {}),
        ...(signal.sessionId ? { sessionId: signal.sessionId } : {}),
      };

      const primaryRes = await params.proxy.request({
        method: 'POST',
        url: `${params.aiTryonServiceUrl}/v1/tryon/signals`,
        req: params.req,
        body: {
          ...anonymousPayload,
          eventType: 'THEM_GIO_SAU_THU',
        },
        extraHeaders: params.extraHeaders,
        timeoutMs: TRYON_SIGNAL_TIMEOUT_MS,
      });

      if (!primaryRes.ok && (primaryRes.status === 400 || primaryRes.status === 422)) {
        await params.proxy.request({
          method: 'POST',
          url: `${params.aiTryonServiceUrl}/v1/tryon/signals`,
          req: params.req,
          body: {
            ...anonymousPayload,
            signalType: 'ADD_TO_CART_AFTER_TRYON',
            eventType: 'ADD_TO_CART_AFTER_TRYON',
          },
          extraHeaders: params.extraHeaders,
          timeoutMs: TRYON_SIGNAL_TIMEOUT_MS,
        });
      }
    }),
  );
}

export function normalizeCartItemBody(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const input = raw as Record<string, unknown>;
  const normalized: Record<string, unknown> = { ...input };

  const hasTryOnFlag =
    'fromAiTryon' in input || 'fromAiTryOn' in input || 'tuPhongThuDoAi' in input;
  if (hasTryOnFlag) {
    normalized.fromAiTryon =
      Boolean(input.fromAiTryon) ||
      Boolean(input.fromAiTryOn) ||
      Boolean(input.tuPhongThuDoAi);
  }
  delete normalized.fromAiTryOn;
  delete normalized.tuPhongThuDoAi;

  if (normalized.qty === undefined && input.quantity !== undefined) {
    const parsedQty =
      typeof input.quantity === 'number'
        ? input.quantity
        : Number.parseInt(String(input.quantity), 10);
    if (Number.isInteger(parsedQty) && parsedQty >= 1 && parsedQty <= 99) {
      normalized.qty = parsedQty;
    }
  }
  delete normalized.quantity;

  if (typeof input.slot === 'string') {
    const mappedSlot = TRYON_SLOT_TO_OUTFIT_SLOT[input.slot.trim().toLowerCase()];
    if (mappedSlot) normalized.slot = mappedSlot;
  }

  return normalized;
}

export function normalizeOutfitBundleBody(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const input = raw as Record<string, unknown>;
  if (!Array.isArray(input.items)) return raw;

  const topLevelTryOn = hasExplicitTryOnFlag(input);
  const normalized: Record<string, unknown> = {
    ...input,
    items: input.items.map((item) => {
      if (topLevelTryOn && item && typeof item === 'object' && !Array.isArray(item)) {
        return normalizeCartItemBody({
          ...(item as Record<string, unknown>),
          fromAiTryon: true,
        });
      }
      return normalizeCartItemBody(item);
    }),
  };
  delete normalized.fromAiTryOn;
  delete normalized.tuPhongThuDoAi;
  delete normalized.fromAiTryon;
  return normalized;
}

export function normalizeSynthesizeRequest(raw: unknown): TryOnSynthesizeRequestPayload {
  const body =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};

  const personFrameHash =
    typeof body.personFrameHash === 'string' && body.personFrameHash.trim().length > 0
      ? body.personFrameHash.trim()
      : 'anonymous';

  const rawPreset =
    typeof body.lightingPreset === 'string'
      ? body.lightingPreset.trim().toLowerCase()
      : 'atelier';
  const lightingPreset: TryOnLightingPreset = TRYON_LIGHTING_PRESETS.has(
    rawPreset as TryOnLightingPreset,
  )
    ? (rawPreset as TryOnLightingPreset)
    : 'atelier';

  const poseLandmarks = Array.isArray(body.poseLandmarks) ? body.poseLandmarks : undefined;

  const rawGarments = Array.isArray(body.garments) ? body.garments : [];
  const garments: TryOnSynthesizeGarmentPayload[] = rawGarments
    .filter(
      (item): item is Record<string, unknown> =>
        Boolean(item) && typeof item === 'object' && !Array.isArray(item),
    )
    .map((item) => {
      const cleanUrl =
        typeof item.cleanGarmentUrl768x1024 === 'string' &&
        item.cleanGarmentUrl768x1024.trim().length > 0
          ? item.cleanGarmentUrl768x1024.trim()
          : typeof item.garmentImageUrl === 'string' &&
              item.garmentImageUrl.trim().length > 0
            ? item.garmentImageUrl.trim()
            : undefined;
      const colorHex =
        typeof item.colorHex === 'string' && item.colorHex.trim().length > 0
          ? item.colorHex.trim()
          : undefined;

      return {
        productId: typeof item.productId === 'string' ? item.productId.trim() : '',
        variantId: typeof item.variantId === 'string' ? item.variantId.trim() : '',
        slot: typeof item.slot === 'string' ? item.slot.trim() : 'upper',
        ...(cleanUrl ? { cleanGarmentUrl768x1024: cleanUrl } : {}),
        ...(colorHex ? { colorHex } : {}),
      };
    });

  const personImageDataUrl =
    typeof body.personImageDataUrl === 'string' && body.personImageDataUrl.trim().length > 0
      ? body.personImageDataUrl.trim()
      : typeof body.personImageBase64 === 'string' &&
          body.personImageBase64.trim().length > 0
        ? body.personImageBase64.trim()
        : undefined;

  const quality = resolveTryOnQualityMode(body);
  const qualityMode = quality.ok ? quality.value : undefined;

  return {
    personFrameHash,
    lightingPreset,
    ...(poseLandmarks ? { poseLandmarks } : {}),
    garments,
    ...(personImageDataUrl ? { personImageDataUrl } : {}),
    ...(qualityMode ? { qualityMode } : {}),
  };
}

export function computeSynthesizeCacheKey(payload: TryOnSynthesizeRequestPayload): string {
  const sortedGarments = payload.garments
    .map((item) => ({
      productId: item.productId,
      variantId: item.variantId,
      slot: item.slot.toLowerCase(),
      cleanGarmentUrl768x1024: item.cleanGarmentUrl768x1024 ?? '',
      colorHex: (item.colorHex ?? '').toLowerCase(),
    }))
    .sort((a, b) =>
      `${a.slot}|${a.productId}|${a.variantId}|${a.colorHex}|${a.cleanGarmentUrl768x1024}`.localeCompare(
        `${b.slot}|${b.productId}|${b.variantId}|${b.colorHex}|${b.cleanGarmentUrl768x1024}`,
      ),
    );

  return createHash('sha256')
    .update(
      JSON.stringify({
        personFrameHash: payload.personFrameHash,
        garments: sortedGarments,
        lightingPreset: payload.lightingPreset,
        ...(payload.qualityMode === 'fast' ? { qualityMode: 'fast' } : {}),
      }),
    )
    .digest('hex');
}
