import * as crypto from 'node:crypto';
import { HttpException, HttpStatus, Inject, Injectable } from '@nestjs/common';
import {
  createApiErrorResponse,
  ErrorCode,
  ExternalMarketplacePlatform,
  NormalizedInboundChannelEventSchema,
  OmnichannelAttachmentHint,
  OmnichannelPlatform,
  type ExternalMarketplacePlatform as ExternalMarketplacePlatformValue,
  type NormalizedInboundChannelEvent,
  type OmnichannelAttachmentHint as OmnichannelAttachmentHintValue,
  type OmnichannelMediaAttachmentInput,
} from '@atelier/contracts';
import { verifyInternalSecretToken } from '@atelier/observability';
import {
  BFF_CONFIG_TOKEN,
  DEV_DEFAULT_OMNICHANNEL_META_APP_SECRET,
  DEV_DEFAULT_OMNICHANNEL_META_VERIFY_TOKEN,
  DEV_DEFAULT_OMNICHANNEL_SHOPEE_PARTNER_KEY,
  DEV_DEFAULT_OMNICHANNEL_TIKTOK_APP_KEY,
  DEV_DEFAULT_OMNICHANNEL_TIKTOK_APP_SECRET,
  DEV_DEFAULT_OMNICHANNEL_ZALO_APP_ID,
  DEV_DEFAULT_OMNICHANNEL_ZALO_OA_SECRET,
  isProductionRuntime,
  type BffConfig,
} from '../config/env';

// ============================================================================
// Stage U2 (CHK-05): Cryptographic 4-Platform HMAC-SHA256 Webhook Verifier,
// Timestamp Replay Guard (<= 300s), Admin Sandbox Signer & Event Normalizer
// ============================================================================

export const MAX_WEBHOOK_TIMESTAMP_SKEW_SECONDS = 300;
export const SOCIAL_OA_REPLY_WINDOW_HOURS = 24;
export const MARKETPLACE_REPLY_WINDOW_HOURS = 48;

export interface SignedWebhookPayloadHeaders {
  platform: ExternalMarketplacePlatformValue;
  routeSlug: 'facebook-messenger' | 'zalo-oa' | 'shopee' | 'tiktok-shop';
  signatureHeaderName: string;
  signatureHeaderValue: string;
  timestampSec: number;
  headers: Record<string, string>;
}

export interface VerifyPlatformWebhookInput {
  platformSlug: string;
  rawBody: Buffer | undefined;
  headers: Record<string, string | string[] | undefined>;
  webhookUrl?: string;
  nowMs?: number;
  correlationId?: string;
}

export interface NormalizeInboundWebhookOptions {
  nowMs?: number;
  forceSandboxSimulation?: boolean;
}

const SLUG_TO_EXTERNAL_PLATFORM: Readonly<
  Record<string, ExternalMarketplacePlatformValue>
> = {
  'facebook-messenger': ExternalMarketplacePlatform.FACEBOOK_MESSENGER,
  facebook_messenger: ExternalMarketplacePlatform.FACEBOOK_MESSENGER,
  facebook: ExternalMarketplacePlatform.FACEBOOK_MESSENGER,
  messenger: ExternalMarketplacePlatform.FACEBOOK_MESSENGER,
  meta: ExternalMarketplacePlatform.FACEBOOK_MESSENGER,
  'zalo-oa': ExternalMarketplacePlatform.ZALO_OA,
  zalo_oa: ExternalMarketplacePlatform.ZALO_OA,
  zalo: ExternalMarketplacePlatform.ZALO_OA,
  shopee: ExternalMarketplacePlatform.SHOPEE_SHOP,
  'shopee-shop': ExternalMarketplacePlatform.SHOPEE_SHOP,
  shopee_shop: ExternalMarketplacePlatform.SHOPEE_SHOP,
  'tiktok-shop': ExternalMarketplacePlatform.TIKTOK_SHOP,
  tiktok_shop: ExternalMarketplacePlatform.TIKTOK_SHOP,
  tiktok: ExternalMarketplacePlatform.TIKTOK_SHOP,
  tts: ExternalMarketplacePlatform.TIKTOK_SHOP,
};

const PLATFORM_TO_CANONICAL_SLUG: Readonly<
  Record<
    ExternalMarketplacePlatformValue,
    'facebook-messenger' | 'zalo-oa' | 'shopee' | 'tiktok-shop'
  >
> = {
  [ExternalMarketplacePlatform.FACEBOOK_MESSENGER]: 'facebook-messenger',
  [ExternalMarketplacePlatform.ZALO_OA]: 'zalo-oa',
  [ExternalMarketplacePlatform.SHOPEE_SHOP]: 'shopee',
  [ExternalMarketplacePlatform.TIKTOK_SHOP]: 'tiktok-shop',
};

const DAMAGE_TEXT_HINT_RE =
  /\b(?:rách|rach|bục\s*chỉ|bung\s*chỉ|bung\s*chi|sứt\s*chỉ|ố\s*vàng|vết\s*bẩn|vet\s*ban|lỗi|loi|hỏng|hong|xước|xuoc|thủng|thung|phai\s*màu|sai\s*màu|lệch\s*màu|damage|defect|torn|stain)\b/iu;

const RECEIPT_TEXT_HINT_RE =
  /\b(?:chuyển\s*khoản|chuyen\s*khoan|biên\s*lai|bien\s*lai|bill|unc|vietqr|sepay|thanh\s*toán|thanh\s*toan|receipt|bank\s*transfer)\b/iu;

const INLINE_ORDER_SN_RE =
  /\b((?:SHP|TTS|ZLO|FBM|ORD)-[A-Z0-9-]{4,40}|2[4-9]\d{4}[A-Z0-9]{6,16}|57\d{14,20})\b/i;

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readHeaderCaseInsensitive(
  headers: Record<string, string | string[] | undefined>,
  lowerName: string,
): string | undefined {
  const direct = headers[lowerName];
  if (typeof direct === 'string' && direct.trim().length > 0) {
    return direct.trim();
  }
  if (Array.isArray(direct) && direct.length === 1 && typeof direct[0] === 'string') {
    return direct[0].trim();
  }
  for (const [key, val] of Object.entries(headers)) {
    if (key.toLowerCase() !== lowerName) {
      continue;
    }
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
    if (Array.isArray(val) && val.length === 1 && typeof val[0] === 'string') {
      return val[0].trim();
    }
  }
  return undefined;
}

const timingSafeUtf8Equal = verifyInternalSecretToken;

function timingSafeHexDigestEqual(providedHexRaw: string, expectedHexRaw: string): boolean {
  const cleanProvided = providedHexRaw.trim().toLowerCase();
  const cleanExpected = expectedHexRaw.trim().toLowerCase();
  if (
    cleanProvided.length !== 64 ||
    cleanExpected.length !== 64 ||
    !/^[0-9a-f]{64}$/.test(cleanProvided) ||
    !/^[0-9a-f]{64}$/.test(cleanExpected)
  ) {
    return false;
  }
  const bufA = Buffer.from(cleanProvided, 'hex');
  const bufB = Buffer.from(cleanExpected, 'hex');
  if (bufA.length !== bufB.length || bufA.length !== 32) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function hmacSha256Hex(secret: string, parts: readonly (Buffer | string)[]): string {
  const hmac = crypto.createHmac('sha256', Buffer.from(secret, 'utf8'));
  for (const part of parts) {
    if (Buffer.isBuffer(part)) {
      hmac.update(part);
    } else {
      hmac.update(part, 'utf8');
    }
  }
  return hmac.digest('hex');
}

function matchSignatureCandidates(
  providedHex: string,
  candidates: ReadonlyArray<{ digest: string; timestampBound: boolean }>,
): { matched: boolean; timestampBoundInSignature: boolean } {
  let matched = false;
  let timestampBoundInSignature = false;
  for (const candidate of candidates) {
    if (timingSafeHexDigestEqual(providedHex, candidate.digest)) {
      matched = true;
      if (candidate.timestampBound) {
        timestampBoundInSignature = true;
      }
    }
  }
  return { matched, timestampBoundInSignature };
}

function parseTimestampSeconds(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d{9,16}$/.test(trimmed)) {
    return null;
  }
  const num = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(num) || num <= 0) {
    return null;
  }
  // Convert millisecond epochs (13+ digits) to Unix seconds
  return num > 10_000_000_000 ? Math.floor(num / 1000) : num;
}

function parseUnknownTimestampSeconds(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const truncated = Math.floor(raw);
    if (truncated < 100_000_000) {
      return null;
    }
    return truncated > 10_000_000_000 ? Math.floor(truncated / 1000) : truncated;
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const numeric = parseTimestampSeconds(raw);
    if (numeric !== null) {
      return numeric;
    }
    const parsedMs = Date.parse(raw.trim());
    if (Number.isFinite(parsedMs) && parsedMs > 0) {
      return Math.floor(parsedMs / 1000);
    }
  }
  return null;
}

/**
 * Extracts embedded event timestamps (Unix seconds) from a signed JSON webhook body
 * across Meta (`entry[].time`, `entry[].messaging[].timestamp`, `entry[].changes[].value.created_time`),
 * Zalo (`timestamp`), Shopee/TikTok (`timestamp`, `data.created_timestamp`, `data.create_time`),
 * and canonical `{ events: [{ timestamp | receivedAt }] }` envelopes.
 */
export function extractEmbeddedWebhookPayloadTimestampsSec(rawBody: Buffer): number[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return [];
  }
  const root = asPlainRecord(parsed);
  if (!root) {
    return [];
  }

  const timestamps: number[] = [];
  const pushIfValid = (raw: unknown): void => {
    const ts = parseUnknownTimestampSeconds(raw);
    if (ts !== null) {
      timestamps.push(ts);
    }
  };

  pushIfValid(root.timestamp);
  pushIfValid(root.receivedAt);
  pushIfValid(root.create_time);
  pushIfValid(root.created_timestamp);

  const dataRec = asPlainRecord(root.data);
  if (dataRec) {
    pushIfValid(dataRec.timestamp);
    pushIfValid(dataRec.create_time);
    pushIfValid(dataRec.created_timestamp);
  }

  if (Array.isArray(root.events)) {
    for (const rawEv of root.events) {
      const ev = asPlainRecord(rawEv);
      if (!ev) continue;
      pushIfValid(ev.timestamp);
      pushIfValid(ev.receivedAt);
    }
  }

  if (Array.isArray(root.entry)) {
    for (const rawEntry of root.entry) {
      const entry = asPlainRecord(rawEntry);
      if (!entry) continue;
      pushIfValid(entry.time);
      if (Array.isArray(entry.messaging)) {
        for (const rawMsg of entry.messaging) {
          const msg = asPlainRecord(rawMsg);
          if (!msg) continue;
          pushIfValid(msg.timestamp);
        }
      }
      if (Array.isArray(entry.changes)) {
        for (const rawChange of entry.changes) {
          const change = asPlainRecord(rawChange);
          const value = asPlainRecord(change?.value);
          if (value) {
            pushIfValid(value.created_time);
            pushIfValid(value.timestamp);
          }
        }
      }
    }
  }

  return timestamps;
}

function stripSignaturePrefix(raw: string): string {
  const trimmed = raw.trim();
  const prefixed = /^(?:sha256=|mac=|hmac-sha256=|bearer\s+)([0-9a-fA-F]{64})$/i.exec(trimmed);
  if (prefixed?.[1]) {
    return prefixed[1].toLowerCase();
  }
  return trimmed.toLowerCase();
}

function parseTikTokStructuredHeader(
  raw: string,
): { timestampSec: number | null; signatureHex: string } | null {
  // Supports TikTok `t=1766400000,s=<64hex>` format
  if (!raw.includes('=') || !raw.includes(',')) {
    return null;
  }
  let tsRaw: string | null = null;
  let sigRaw: string | null = null;
  for (const pair of raw.split(',')) {
    const eqIdx = pair.indexOf('=');
    if (eqIdx <= 0) continue;
    const k = pair.slice(0, eqIdx).trim().toLowerCase();
    const v = pair.slice(eqIdx + 1).trim();
    if (k === 't' || k === 'timestamp') {
      tsRaw = v;
    } else if (k === 's' || k === 'sig' || k === 'signature' || k === 'v1') {
      sigRaw = v;
    }
  }
  if (!sigRaw) {
    return null;
  }
  return {
    timestampSec: tsRaw ? parseTimestampSeconds(tsRaw) : null,
    signatureHex: sigRaw.toLowerCase(),
  };
}

function computeDefaultReplyWindowExpiresAt(
  platform: ExternalMarketplacePlatformValue,
  receivedAtMs: number,
): string {
  const windowHours =
    platform === ExternalMarketplacePlatform.SHOPEE_SHOP ||
    platform === ExternalMarketplacePlatform.TIKTOK_SHOP
      ? MARKETPLACE_REPLY_WINDOW_HOURS
      : SOCIAL_OA_REPLY_WINDOW_HOURS;
  return new Date(receivedAtMs + windowHours * 3600 * 1000).toISOString();
}

function inferAttachmentHintFromText(
  explicitHint: unknown,
  messageText: string,
): OmnichannelAttachmentHintValue {
  if (typeof explicitHint === 'string') {
    const upper = explicitHint.trim().toUpperCase();
    if (
      upper === OmnichannelAttachmentHint.BANK_RECEIPT ||
      upper === OmnichannelAttachmentHint.DAMAGE_PROOF ||
      upper === OmnichannelAttachmentHint.AUTO
    ) {
      return upper;
    }
  }
  if (DAMAGE_TEXT_HINT_RE.test(messageText)) {
    return OmnichannelAttachmentHint.DAMAGE_PROOF;
  }
  if (RECEIPT_TEXT_HINT_RE.test(messageText)) {
    return OmnichannelAttachmentHint.BANK_RECEIPT;
  }
  return OmnichannelAttachmentHint.AUTO;
}

function normalizeIsoTimestamp(raw: unknown, fallbackMs: number): { iso: string; ms: number } {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const ms = raw < 10_000_000_000 ? raw * 1000 : raw;
    return { iso: new Date(ms).toISOString(), ms };
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const trimmed = raw.trim();
    if (/^\d{9,16}$/.test(trimmed)) {
      const num = Number.parseInt(trimmed, 10);
      const ms = num < 10_000_000_000 ? num * 1000 : num;
      return { iso: new Date(ms).toISOString(), ms };
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) {
      return { iso: new Date(parsed).toISOString(), ms: parsed };
    }
  }
  return { iso: new Date(fallbackMs).toISOString(), ms: fallbackMs };
}

@Injectable()
export class OmnichannelSignatureService {
  constructor(@Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig) {}

  resolveExternalPlatformSlug(rawSlug: string): ExternalMarketplacePlatformValue {
    const cleaned = (rawSlug ?? '').trim().toLowerCase();
    const matched = SLUG_TO_EXTERNAL_PLATFORM[cleaned];
    if (!matched) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          `Unsupported omnichannel webhook platform "${rawSlug}". Expected facebook-messenger, zalo-oa, shopee, or tiktok-shop.`,
          { supportedPlatforms: Object.keys(PLATFORM_TO_CANONICAL_SLUG) },
          { service: this.config.serviceName },
        ),
        HttpStatus.BAD_REQUEST,
      );
    }
    return matched;
  }

  /**
   * Meta Graph Webhook `GET /webhooks/omnichannel/facebook-messenger` challenge verifier.
   * Throws HTTP 401 on missing/mismatched `hub.verify_token` or invalid `hub.mode`.
   */
  verifyMetaWebhookChallenge(
    query: Record<string, unknown>,
    correlationId?: string,
  ): string {
    const nestedHub = asPlainRecord(query.hub);
    const modeRaw = query['hub.mode'] ?? nestedHub?.mode;
    const tokenRaw = query['hub.verify_token'] ?? nestedHub?.verify_token;
    const challengeRaw = query['hub.challenge'] ?? nestedHub?.challenge;

    const mode = typeof modeRaw === 'string' ? modeRaw.trim() : '';
    const providedToken = typeof tokenRaw === 'string' ? tokenRaw.trim() : '';
    const challenge =
      typeof challengeRaw === 'string'
        ? challengeRaw
        : typeof challengeRaw === 'number'
          ? String(challengeRaw)
          : '';

    const expectedToken = this.resolveMetaVerifyToken();
    if (
      mode !== 'subscribe' ||
      !expectedToken ||
      !providedToken ||
      !challenge ||
      !timingSafeUtf8Equal(providedToken, expectedToken)
    ) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.UNAUTHORIZED,
          'Invalid or missing Meta webhook hub.verify_token / hub.mode.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.UNAUTHORIZED,
      );
    }

    return challenge;
  }

  /**
   * Signs a raw webhook payload Buffer using the exact configured platform secret so
   * Admin Sandbox simulations pass 100% real HMAC-SHA256 verification.
   */
  signPlatformWebhookPayload(
    platformInput: ExternalMarketplacePlatformValue | string,
    rawBody: Buffer | string,
    timestampSecInput?: number,
    webhookUrl?: string,
  ): SignedWebhookPayloadHeaders {
    const platform = this.resolveExternalPlatformSlug(String(platformInput));
    const routeSlug = PLATFORM_TO_CANONICAL_SLUG[platform];
    const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8');
    const timestampSec =
      typeof timestampSecInput === 'number' && Number.isFinite(timestampSecInput)
        ? Math.floor(timestampSecInput)
        : Math.floor(Date.now() / 1000);

    switch (platform) {
      case ExternalMarketplacePlatform.FACEBOOK_MESSENGER: {
        const secret = this.resolvePlatformSecret(platform);
        const digest = hmacSha256Hex(secret, [bodyBuf]);
        const headerVal = `sha256=${digest}`;
        return {
          platform,
          routeSlug,
          signatureHeaderName: 'x-hub-signature-256',
          signatureHeaderValue: headerVal,
          timestampSec,
          headers: {
            'x-hub-signature-256': headerVal,
            'x-timestamp': String(timestampSec),
          },
        };
      }
      case ExternalMarketplacePlatform.ZALO_OA: {
        const secret = this.resolvePlatformSecret(platform);
        const appId = this.resolveZaloAppId();
        const digest = hmacSha256Hex(secret, [`${appId}:${timestampSec}:`, bodyBuf]);
        const headerVal = `mac=${digest}`;
        return {
          platform,
          routeSlug,
          signatureHeaderName: 'x-zevent-signature',
          signatureHeaderValue: headerVal,
          timestampSec,
          headers: {
            'x-zevent-signature': headerVal,
            'x-timestamp': String(timestampSec),
          },
        };
      }
      case ExternalMarketplacePlatform.SHOPEE_SHOP: {
        const secret = this.resolvePlatformSecret(platform);
        const parts: (Buffer | string)[] = webhookUrl
          ? [`${webhookUrl}|`, bodyBuf]
          : [bodyBuf];
        const digest = hmacSha256Hex(secret, parts);
        return {
          platform,
          routeSlug,
          signatureHeaderName: 'x-shopee-signature',
          signatureHeaderValue: digest,
          timestampSec,
          headers: {
            authorization: digest,
            'x-shopee-signature': digest,
            'x-timestamp': String(timestampSec),
          },
        };
      }
      case ExternalMarketplacePlatform.TIKTOK_SHOP: {
        const secret = this.resolvePlatformSecret(platform);
        const appKey = this.resolveTiktokAppKey();
        const digest = hmacSha256Hex(secret, [appKey, bodyBuf]);
        return {
          platform,
          routeSlug,
          signatureHeaderName: 'x-tts-signature',
          signatureHeaderValue: digest,
          timestampSec,
          headers: {
            authorization: digest,
            'x-tts-signature': digest,
            'x-timestamp': String(timestampSec),
          },
        };
      }
    }
  }

  /**
   * Cryptographically verifies platform HMAC-SHA256 signatures on raw `Buffer` bytes via
   * `crypto.timingSafeEqual` and enforces a strict `<= 300s` timestamp replay window.
   * Throws HTTP 401 on missing, malformed, tampered, or stale signatures.
   */
  verifyPlatformWebhookSignature(
    input: VerifyPlatformWebhookInput,
  ): ExternalMarketplacePlatformValue {
    const platform = this.resolveExternalPlatformSlug(input.platformSlug);
    const correlationId = input.correlationId;

    if (!Buffer.isBuffer(input.rawBody) || input.rawBody.length === 0) {
      throw this.unauthorized(
        'Missing raw webhook request body buffer for HMAC verification.',
        correlationId,
      );
    }

    const secret = this.resolvePlatformSecret(platform);
    if (!secret) {
      throw this.unauthorized(
        `Webhook signing secret is not configured for platform ${platform}.`,
        correlationId,
      );
    }

    const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
    const rawTimestampHeader =
      readHeaderCaseInsensitive(input.headers, 'x-timestamp') ??
      readHeaderCaseInsensitive(input.headers, 'x-tts-timestamp') ??
      readHeaderCaseInsensitive(input.headers, 'x-shopee-timestamp') ??
      readHeaderCaseInsensitive(input.headers, 'x-zevent-timestamp') ??
      readHeaderCaseInsensitive(input.headers, 'timestamp');

    let headerTimestampSec: number | null = null;
    if (rawTimestampHeader !== undefined) {
      headerTimestampSec = parseTimestampSeconds(rawTimestampHeader);
      if (
        headerTimestampSec === null ||
        Math.abs(nowSec - headerTimestampSec) > MAX_WEBHOOK_TIMESTAMP_SKEW_SECONDS
      ) {
        throw this.unauthorized(
          `Webhook timestamp outside allowed ${MAX_WEBHOOK_TIMESTAMP_SKEW_SECONDS}s replay window.`,
          correlationId,
        );
      }
    }

    switch (platform) {
      case ExternalMarketplacePlatform.FACEBOOK_MESSENGER: {
        const rawSig = readHeaderCaseInsensitive(input.headers, 'x-hub-signature-256');
        if (!rawSig || !/^sha256=[0-9a-fA-F]{64}$/.test(rawSig)) {
          throw this.unauthorized(
            'Missing or malformed Meta x-hub-signature-256 header.',
            correlationId,
          );
        }
        const providedHex = rawSig.slice('sha256='.length).toLowerCase();
        const expectedHex = hmacSha256Hex(secret, [input.rawBody]);
        if (!timingSafeHexDigestEqual(providedHex, expectedHex)) {
          throw this.unauthorized(
            'Invalid Meta x-hub-signature-256 HMAC digest.',
            correlationId,
          );
        }
        // Meta x-hub-signature-256 covers rawBody only; an unsigned x-timestamp header never binds freshness
        this.assertEmbeddedPayloadTimestampFresh(input.rawBody, nowSec, correlationId);
        return platform;
      }

      case ExternalMarketplacePlatform.ZALO_OA: {
        const rawSig =
          readHeaderCaseInsensitive(input.headers, 'x-zevent-signature') ??
          readHeaderCaseInsensitive(input.headers, 'mac') ??
          readHeaderCaseInsensitive(input.headers, 'x-zalo-signature');
        if (!rawSig) {
          throw this.unauthorized(
            'Missing Zalo OA x-zevent-signature / mac header.',
            correlationId,
          );
        }
        const providedHex = stripSignaturePrefix(rawSig);
        const appId = this.resolveZaloAppId();
        const candidates: Array<{ digest: string; timestampBound: boolean }> = [
          { digest: hmacSha256Hex(secret, [input.rawBody]), timestampBound: false },
        ];
        if (headerTimestampSec !== null) {
          candidates.push(
            {
              digest: hmacSha256Hex(secret, [`${appId}:${headerTimestampSec}:`, input.rawBody]),
              timestampBound: true,
            },
            {
              digest: crypto
                .createHash('sha256')
                .update(appId, 'utf8')
                .update(input.rawBody)
                .update(String(headerTimestampSec), 'utf8')
                .update(secret, 'utf8')
                .digest('hex'),
              timestampBound: true,
            },
          );
        }
        const { matched, timestampBoundInSignature } = matchSignatureCandidates(
          providedHex,
          candidates,
        );
        if (!matched) {
          throw this.unauthorized('Invalid Zalo OA webhook HMAC signature.', correlationId);
        }
        if (!timestampBoundInSignature) {
          this.assertEmbeddedPayloadTimestampFresh(input.rawBody, nowSec, correlationId);
        }
        return platform;
      }

      case ExternalMarketplacePlatform.SHOPEE_SHOP: {
        const rawSig =
          readHeaderCaseInsensitive(input.headers, 'x-shopee-signature') ??
          readHeaderCaseInsensitive(input.headers, 'authorization');
        if (!rawSig) {
          throw this.unauthorized(
            'Missing Shopee authorization / x-shopee-signature header.',
            correlationId,
          );
        }
        const providedHex = stripSignaturePrefix(rawSig);
        const candidates: Array<{ digest: string; timestampBound: boolean }> = [
          { digest: hmacSha256Hex(secret, [input.rawBody]), timestampBound: false },
        ];
        if (input.webhookUrl) {
          candidates.push({
            digest: hmacSha256Hex(secret, [`${input.webhookUrl}|`, input.rawBody]),
            timestampBound: false,
          });
        }
        if (headerTimestampSec !== null) {
          candidates.push({
            digest: hmacSha256Hex(secret, [`${headerTimestampSec}.`, input.rawBody]),
            timestampBound: true,
          });
        }
        const { matched, timestampBoundInSignature } = matchSignatureCandidates(
          providedHex,
          candidates,
        );
        if (!matched) {
          throw this.unauthorized('Invalid Shopee webhook HMAC signature.', correlationId);
        }
        if (!timestampBoundInSignature) {
          this.assertEmbeddedPayloadTimestampFresh(input.rawBody, nowSec, correlationId);
        }
        return platform;
      }

      case ExternalMarketplacePlatform.TIKTOK_SHOP: {
        const rawSig =
          readHeaderCaseInsensitive(input.headers, 'x-tts-signature') ??
          readHeaderCaseInsensitive(input.headers, 'authorization');
        if (!rawSig) {
          throw this.unauthorized(
            'Missing TikTok Shop authorization / x-tts-signature header.',
            correlationId,
          );
        }

        const structured = parseTikTokStructuredHeader(rawSig);
        if (structured) {
          if (
            structured.timestampSec === null ||
            Math.abs(nowSec - structured.timestampSec) >
              MAX_WEBHOOK_TIMESTAMP_SKEW_SECONDS
          ) {
            throw this.unauthorized(
              `TikTok Shop signature timestamp outside ${MAX_WEBHOOK_TIMESTAMP_SKEW_SECONDS}s replay window.`,
              correlationId,
            );
          }
          const expectedStructured = hmacSha256Hex(secret, [
            `${structured.timestampSec}.`,
            input.rawBody,
          ]);
          const appKey = this.resolveTiktokAppKey();
          const expectedAppKeyStructured = hmacSha256Hex(secret, [
            `${appKey}:${structured.timestampSec}:`,
            input.rawBody,
          ]);
          if (
            !timingSafeHexDigestEqual(structured.signatureHex, expectedStructured) &&
            !timingSafeHexDigestEqual(structured.signatureHex, expectedAppKeyStructured)
          ) {
            throw this.unauthorized(
              'Invalid TikTok Shop structured webhook HMAC signature.',
              correlationId,
            );
          }
          return platform;
        }

        const providedHex = stripSignaturePrefix(rawSig);
        const appKey = this.resolveTiktokAppKey();
        const candidates: Array<{ digest: string; timestampBound: boolean }> = [
          { digest: hmacSha256Hex(secret, [input.rawBody]), timestampBound: false },
          { digest: hmacSha256Hex(secret, [appKey, input.rawBody]), timestampBound: false },
        ];
        if (headerTimestampSec !== null) {
          candidates.push({
            digest: hmacSha256Hex(secret, [`${headerTimestampSec}.`, input.rawBody]),
            timestampBound: true,
          });
        }
        const { matched, timestampBoundInSignature } = matchSignatureCandidates(
          providedHex,
          candidates,
        );
        if (!matched) {
          throw this.unauthorized(
            'Invalid TikTok Shop webhook HMAC signature.',
            correlationId,
          );
        }
        if (!timestampBoundInSignature) {
          this.assertEmbeddedPayloadTimestampFresh(input.rawBody, nowSec, correlationId);
        }
        return platform;
      }
    }
  }

  private assertEmbeddedPayloadTimestampFresh(
    rawBody: Buffer,
    nowSec: number,
    correlationId?: string,
  ): void {
    const embeddedTimestamps = extractEmbeddedWebhookPayloadTimestampsSec(rawBody);
    if (embeddedTimestamps.length === 0) {
      throw this.unauthorized(
        `Missing webhook timestamp header and embedded payload event timestamp (required for ${MAX_WEBHOOK_TIMESTAMP_SKEW_SECONDS}s replay guard).`,
        correlationId,
      );
    }
    const hasStale = embeddedTimestamps.some(
      (tsSec) => Math.abs(nowSec - tsSec) > MAX_WEBHOOK_TIMESTAMP_SKEW_SECONDS,
    );
    if (hasStale) {
      throw this.unauthorized(
        `Webhook payload event timestamp outside allowed ${MAX_WEBHOOK_TIMESTAMP_SKEW_SECONDS}s replay window.`,
        correlationId,
      );
    }
  }

  /**
   * Normalizes platform-native or canonical JSON webhook payloads into validated
   * `NormalizedInboundChannelEvent` items (`+24h` Meta/Zalo, `+48h` Shopee/TikTok).
   */
  normalizeInboundWebhookPayload(
    platformInput: ExternalMarketplacePlatformValue | string,
    payload: unknown,
    options: NormalizeInboundWebhookOptions = {},
  ): NormalizedInboundChannelEvent[] {
    const platform = this.resolveExternalPlatformSlug(String(platformInput));
    const nowMs = options.nowMs ?? Date.now();
    const root = asPlainRecord(payload);
    if (!root) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Webhook JSON payload must be an object.',
          undefined,
          { service: this.config.serviceName },
        ),
        HttpStatus.BAD_REQUEST,
      );
    }

    // 1. Canonical / Sandbox envelope (single event or `{ events: [...] }`)
    if (Array.isArray(root.events)) {
      return root.events
        .map((item, idx) =>
          this.normalizeSingleGenericRecord(
            platform,
            asPlainRecord(item) ?? {},
            nowMs,
            idx,
            options.forceSandboxSimulation,
          ),
        )
        .filter((item): item is NormalizedInboundChannelEvent => item !== null);
    }

    if (
      typeof root.externalThreadId === 'string' &&
      typeof root.externalSenderId === 'string'
    ) {
      const single = this.normalizeSingleGenericRecord(
        platform,
        root,
        nowMs,
        0,
        options.forceSandboxSimulation,
      );
      return single ? [single] : [];
    }

    // 2. Native Facebook Messenger Graph webhook `{ object: 'page', entry: [...] }`
    if (
      platform === ExternalMarketplacePlatform.FACEBOOK_MESSENGER &&
      Array.isArray(root.entry)
    ) {
      return this.normalizeFacebookNativePayload(
        root,
        nowMs,
        options.forceSandboxSimulation,
      );
    }

    // 3. Native Zalo OA webhook `{ event_name: 'user_send_*', sender: { id }, message: ... }`
    if (
      platform === ExternalMarketplacePlatform.ZALO_OA &&
      (typeof root.event_name === 'string' || asPlainRecord(root.sender))
    ) {
      const zaloEvent = this.normalizeZaloNativePayload(
        root,
        nowMs,
        options.forceSandboxSimulation,
      );
      return zaloEvent ? [zaloEvent] : [];
    }

    // 4. Native Shopee Open Platform v2 Push `{ shop_id, code, data: { conversation_id, ... } }`
    if (
      platform === ExternalMarketplacePlatform.SHOPEE_SHOP &&
      asPlainRecord(root.data)
    ) {
      const shopeeEvent = this.normalizeShopeeNativePayload(
        root,
        nowMs,
        options.forceSandboxSimulation,
      );
      return shopeeEvent ? [shopeeEvent] : [];
    }

    // 5. Native TikTok Shop Partner webhook `{ type, shop_id, data: { conversation_id, ... } }`
    if (
      platform === ExternalMarketplacePlatform.TIKTOK_SHOP &&
      asPlainRecord(root.data)
    ) {
      const tiktokEvent = this.normalizeTikTokNativePayload(
        root,
        nowMs,
        options.forceSandboxSimulation,
      );
      return tiktokEvent ? [tiktokEvent] : [];
    }

    // Fallback generic mapper
    const fallback = this.normalizeSingleGenericRecord(
      platform,
      root,
      nowMs,
      0,
      options.forceSandboxSimulation,
    );
    return fallback ? [fallback] : [];
  }

  private normalizeFacebookNativePayload(
    root: Record<string, unknown>,
    nowMs: number,
    forceSandbox?: boolean,
  ): NormalizedInboundChannelEvent[] {
    const out: NormalizedInboundChannelEvent[] = [];
    const entries = Array.isArray(root.entry) ? root.entry : [];

    for (const rawEntry of entries) {
      const entry = asPlainRecord(rawEntry);
      if (!entry) continue;
      const pageId = String(entry.id ?? 'fb-page').trim();
      const messagingList = Array.isArray(entry.messaging) ? entry.messaging : [];

      for (const rawMsgItem of messagingList) {
        const item = asPlainRecord(rawMsgItem);
        if (!item) continue;
        const message = asPlainRecord(item.message);
        // Ignore outbound echoes and pure read/delivery receipts
        if (!message || message.is_echo === true) {
          continue;
        }
        const sender = asPlainRecord(item.sender);
        const senderId = String(sender?.id ?? '').trim();
        if (!senderId) continue;

        const { iso: receivedAt, ms: receivedMs } = normalizeIsoTimestamp(
          item.timestamp ?? entry.time,
          nowMs,
        );
        const text = typeof message.text === 'string' ? message.text.trim() : '';
        const mid =
          typeof message.mid === 'string' && message.mid.trim()
            ? message.mid.trim()
            : `fbm-${pageId}-${senderId}-${receivedMs}`;

        const attachments = this.extractNativeAttachments(
          message.attachments,
          mid,
          text,
        );
        if (!text && attachments.length === 0) {
          continue;
        }

        const externalOrderSn = this.extractOrderSnFromRecordOrText(item, text);
        out.push(
          NormalizedInboundChannelEventSchema.parse({
            eventId: mid,
            platform: OmnichannelPlatform.FACEBOOK_MESSENGER,
            externalThreadId: `fbm:${pageId}:${senderId}`,
            externalSenderId: senderId,
            senderDisplayName:
              typeof sender?.name === 'string' ? sender.name.trim() : null,
            externalOrderSn,
            text,
            mediaAttachments: attachments,
            receivedAt,
            replyWindowExpiresAt: computeDefaultReplyWindowExpiresAt(
              ExternalMarketplacePlatform.FACEBOOK_MESSENGER,
              receivedMs,
            ),
            isSandboxSimulation: Boolean(forceSandbox || root.isSandboxSimulation),
            rawMetadata: { pageId, mid },
          }),
        );
      }

      // Support Meta Page / Livestream feed comment changes (`entry[].changes[]`)
      const changesList = Array.isArray(entry.changes) ? entry.changes : [];
      for (const rawChange of changesList) {
        const change = asPlainRecord(rawChange);
        if (!change) continue;
        const field = typeof change.field === 'string' ? change.field.trim().toLowerCase() : '';
        if (field !== 'feed' && field !== 'live_videos') {
          continue;
        }
        const value = asPlainRecord(change.value);
        if (!value) continue;
        const itemType = typeof value.item === 'string' ? value.item.trim().toLowerCase() : '';
        const verb = typeof value.verb === 'string' ? value.verb.trim().toLowerCase() : 'add';
        if (itemType !== 'comment' || verb === 'remove') {
          continue;
        }
        const fromRec = asPlainRecord(value.from);
        const senderId = String(fromRec?.id ?? value.sender_id ?? '').trim();
        if (!senderId || senderId === pageId) {
          continue;
        }
        const postId = String(
          value.post_id ?? value.video_id ?? value.live_video_id ?? '',
        ).trim();
        if (!postId) {
          continue;
        }
        const text = typeof value.message === 'string' ? value.message.trim() : '';
        if (!text) {
          continue;
        }
        const { iso: receivedAt, ms: receivedMs } = normalizeIsoTimestamp(
          value.created_time ?? entry.time,
          nowMs,
        );
        const commentId =
          typeof value.comment_id === 'string' && value.comment_id.trim()
            ? value.comment_id.trim()
            : `fbcmt-${postId}-${senderId}-${receivedMs}`;
        const externalOrderSn = this.extractOrderSnFromRecordOrText(value, text);
        out.push(
          NormalizedInboundChannelEventSchema.parse({
            eventId: commentId,
            platform: OmnichannelPlatform.FACEBOOK_MESSENGER,
            externalThreadId: `fbm:${pageId}:${senderId}`,
            externalSenderId: senderId,
            senderDisplayName:
              typeof fromRec?.name === 'string' ? fromRec.name.trim() : null,
            externalOrderSn,
            text,
            mediaAttachments: [],
            receivedAt,
            replyWindowExpiresAt: computeDefaultReplyWindowExpiresAt(
              ExternalMarketplacePlatform.FACEBOOK_MESSENGER,
              receivedMs,
            ),
            isSandboxSimulation: Boolean(forceSandbox || root.isSandboxSimulation),
            rawMetadata: {
              pageId,
              postId,
              commentId,
              eventType: 'livestream_comment',
              isLivestreamComment: true,
            },
          }),
        );
      }
    }

    return out;
  }

  private normalizeZaloNativePayload(
    root: Record<string, unknown>,
    nowMs: number,
    forceSandbox?: boolean,
  ): NormalizedInboundChannelEvent | null {
    const eventName = typeof root.event_name === 'string' ? root.event_name.trim() : '';
    if (eventName && eventName.startsWith('oa_send_')) {
      return null;
    }
    const sender = asPlainRecord(root.sender);
    const recipient = asPlainRecord(root.recipient);
    const message = asPlainRecord(root.message) ?? {};
    const senderId = String(sender?.id ?? root.user_id_by_app ?? '').trim();
    if (!senderId) {
      return null;
    }
    const oaId = String(recipient?.id ?? root.oa_id ?? root.app_id ?? 'zalo-oa').trim();
    const { iso: receivedAt, ms: receivedMs } = normalizeIsoTimestamp(
      root.timestamp,
      nowMs,
    );
    const text = typeof message.text === 'string' ? message.text.trim() : '';
    const msgId =
      typeof message.msg_id === 'string' && message.msg_id.trim()
        ? message.msg_id.trim()
        : `zlo-${oaId}-${senderId}-${receivedMs}`;

    const attachments = this.extractNativeAttachments(
      message.attachments,
      msgId,
      text,
    );
    if (!text && attachments.length === 0) {
      return null;
    }

    const externalOrderSn = this.extractOrderSnFromRecordOrText(root, text);
    return NormalizedInboundChannelEventSchema.parse({
      eventId: msgId,
      platform: OmnichannelPlatform.ZALO_OA,
      externalThreadId:
        typeof root.conversation_id === 'string' && root.conversation_id.trim()
          ? root.conversation_id.trim()
          : `zlo:${oaId}:${senderId}`,
      externalSenderId: senderId,
      senderDisplayName:
        typeof sender?.name === 'string'
          ? sender.name.trim()
          : typeof root.sender_name === 'string'
            ? root.sender_name.trim()
            : null,
      externalOrderSn,
      text,
      mediaAttachments: attachments,
      receivedAt,
      replyWindowExpiresAt: computeDefaultReplyWindowExpiresAt(
        ExternalMarketplacePlatform.ZALO_OA,
        receivedMs,
      ),
      isSandboxSimulation: Boolean(forceSandbox || root.isSandboxSimulation),
      rawMetadata: { eventName: eventName || 'user_send_message', oaId },
    });
  }

  private normalizeShopeeNativePayload(
    root: Record<string, unknown>,
    nowMs: number,
    forceSandbox?: boolean,
  ): NormalizedInboundChannelEvent | null {
    const data = asPlainRecord(root.data) ?? {};
    const content = asPlainRecord(data.content) ?? {};
    const senderId = String(
      data.from_id ?? data.buyer_id ?? data.sender_id ?? '',
    ).trim();
    const conversationId = String(
      data.conversation_id ?? (senderId ? `shp-conv-${senderId}` : ''),
    ).trim();
    if (!senderId || !conversationId) {
      return null;
    }

    const { iso: receivedAt, ms: receivedMs } = normalizeIsoTimestamp(
      data.created_timestamp ?? root.timestamp,
      nowMs,
    );
    const text =
      typeof content.text === 'string'
        ? content.text.trim()
        : typeof data.text === 'string'
          ? data.text.trim()
          : '';
    const eventId = String(
      root.msg_id ?? data.message_id ?? `shp-${conversationId}-${receivedMs}`,
    ).trim();

    const rawAttachments: unknown[] = [];
    if (Array.isArray(data.attachments)) {
      rawAttachments.push(...data.attachments);
    }
    const imageUrl =
      typeof content.image_url === 'string'
        ? content.image_url.trim()
        : typeof content.url === 'string' && data.message_type === 'image'
          ? content.url.trim()
          : typeof data.image_url === 'string'
            ? data.image_url.trim()
            : '';
    if (imageUrl) {
      rawAttachments.push({ url: imageUrl, attachmentHint: data.attachment_hint });
    }

    const attachments = this.extractNativeAttachments(rawAttachments, eventId, text);
    const externalOrderSn =
      this.extractOrderSnFromRecordOrText(data, text) ??
      this.extractOrderSnFromRecordOrText(content, '');

    return NormalizedInboundChannelEventSchema.parse({
      eventId,
      platform: OmnichannelPlatform.SHOPEE_SHOP,
      externalThreadId: conversationId,
      externalSenderId: senderId,
      senderDisplayName:
        typeof data.from_user_name === 'string'
          ? data.from_user_name.trim()
          : typeof data.buyer_name === 'string'
            ? data.buyer_name.trim()
            : null,
      externalOrderSn,
      text,
      mediaAttachments: attachments,
      receivedAt,
      replyWindowExpiresAt: computeDefaultReplyWindowExpiresAt(
        ExternalMarketplacePlatform.SHOPEE_SHOP,
        receivedMs,
      ),
      isSandboxSimulation: Boolean(forceSandbox || root.isSandboxSimulation),
      rawMetadata: {
        shopId: root.shop_id ?? data.shop_id ?? null,
        ...(asPlainRecord(data.externalMetadata) ?? {}),
        ...(Array.isArray(data.items) ? { items: data.items } : {}),
      },
    });
  }

  private normalizeTikTokNativePayload(
    root: Record<string, unknown>,
    nowMs: number,
    forceSandbox?: boolean,
  ): NormalizedInboundChannelEvent | null {
    const data = asPlainRecord(root.data) ?? {};
    const senderId = String(
      data.buyer_user_id ?? data.sender_im_user_id ?? data.sender_id ?? '',
    ).trim();
    const conversationId = String(
      data.conversation_id ?? (senderId ? `tts-conv-${senderId}` : ''),
    ).trim();
    if (!senderId || !conversationId) {
      return null;
    }

    const { iso: receivedAt, ms: receivedMs } = normalizeIsoTimestamp(
      data.create_time ?? root.timestamp,
      nowMs,
    );

    let text = '';
    let contentImageUrl = '';
    if (typeof data.text === 'string') {
      text = data.text.trim();
    } else if (typeof data.content === 'string') {
      const trimmedContent = data.content.trim();
      if (trimmedContent.startsWith('{')) {
        try {
          const parsedContent = asPlainRecord(JSON.parse(trimmedContent));
          if (typeof parsedContent?.text === 'string') {
            text = parsedContent.text.trim();
          }
          if (typeof parsedContent?.image_url === 'string') {
            contentImageUrl = parsedContent.image_url.trim();
          }
        } catch {
          text = trimmedContent;
        }
      } else {
        text = trimmedContent;
      }
    }

    const eventId = String(
      root.tts_notification_id ??
        data.message_id ??
        `tts-${conversationId}-${receivedMs}`,
    ).trim();

    const rawAttachments: unknown[] = [];
    if (Array.isArray(data.attachments)) {
      rawAttachments.push(...data.attachments);
    }
    const directImg =
      typeof data.image_url === 'string' ? data.image_url.trim() : contentImageUrl;
    if (directImg) {
      rawAttachments.push({ url: directImg, attachmentHint: data.attachment_hint });
    }

    const attachments = this.extractNativeAttachments(rawAttachments, eventId, text);
    const externalOrderSn = this.extractOrderSnFromRecordOrText(data, text);

    return NormalizedInboundChannelEventSchema.parse({
      eventId,
      platform: OmnichannelPlatform.TIKTOK_SHOP,
      externalThreadId: conversationId,
      externalSenderId: senderId,
      senderDisplayName:
        typeof data.buyer_name === 'string'
          ? data.buyer_name.trim()
          : typeof data.sender_name === 'string'
            ? data.sender_name.trim()
            : null,
      externalOrderSn,
      text,
      mediaAttachments: attachments,
      receivedAt,
      replyWindowExpiresAt: computeDefaultReplyWindowExpiresAt(
        ExternalMarketplacePlatform.TIKTOK_SHOP,
        receivedMs,
      ),
      isSandboxSimulation: Boolean(forceSandbox || root.isSandboxSimulation),
      rawMetadata: {
        shopId: root.shop_id ?? data.shop_id ?? null,
        ...(asPlainRecord(data.externalMetadata) ?? {}),
        ...(Array.isArray(data.items) ? { items: data.items } : {}),
      },
    });
  }

  private normalizeSingleGenericRecord(
    platform: ExternalMarketplacePlatformValue,
    rec: Record<string, unknown>,
    nowMs: number,
    index: number,
    forceSandbox?: boolean,
  ): NormalizedInboundChannelEvent | null {
    const externalSenderId = String(
      rec.externalSenderId ?? rec.senderId ?? rec.fromId ?? '',
    ).trim();
    const externalThreadId = String(
      rec.externalThreadId ??
        rec.threadId ??
        rec.conversationId ??
        (externalSenderId ? `${platform.toLowerCase()}:${externalSenderId}` : ''),
    ).trim();

    if (!externalSenderId || !externalThreadId) {
      return null;
    }

    const { iso: receivedAt, ms: receivedMs } = normalizeIsoTimestamp(
      rec.receivedAt ?? rec.timestamp,
      nowMs,
    );
    const text =
      typeof rec.text === 'string'
        ? rec.text.trim()
        : typeof rec.message === 'string'
          ? rec.message.trim()
          : '';
    const eventId = String(
      rec.eventId ??
        rec.messageId ??
        `${platform.toLowerCase()}-${externalThreadId}-${receivedMs}-${index}`,
    ).trim();

    const attachments = this.extractNativeAttachments(
      rec.mediaAttachments ?? rec.attachments,
      eventId,
      text,
    );
    const externalOrderSn = this.extractOrderSnFromRecordOrText(rec, text);
    const explicitWindow =
      typeof rec.replyWindowExpiresAt === 'string' && rec.replyWindowExpiresAt.trim()
        ? rec.replyWindowExpiresAt.trim()
        : computeDefaultReplyWindowExpiresAt(platform, receivedMs);

    return NormalizedInboundChannelEventSchema.parse({
      eventId,
      platform,
      externalThreadId,
      externalSenderId,
      senderDisplayName:
        typeof rec.senderDisplayName === 'string' && rec.senderDisplayName.trim()
          ? rec.senderDisplayName.trim()
          : null,
      externalOrderSn,
      text,
      mediaAttachments: attachments,
      receivedAt,
      replyWindowExpiresAt: explicitWindow,
      isSandboxSimulation: Boolean(forceSandbox || rec.isSandboxSimulation),
      rawMetadata: asPlainRecord(rec.rawMetadata) ?? {},
    });
  }

  private extractNativeAttachments(
    rawList: unknown,
    eventId: string,
    messageText: string,
  ): OmnichannelMediaAttachmentInput[] {
    if (!Array.isArray(rawList) || rawList.length === 0) {
      return [];
    }
    const out: OmnichannelMediaAttachmentInput[] = [];
    for (let idx = 0; idx < rawList.length && out.length < 10; idx += 1) {
      const item = asPlainRecord(rawList[idx]);
      if (!item) continue;
      const typeStr = typeof item.type === 'string' ? item.type.toLowerCase() : 'image';
      if (
        typeStr &&
        typeStr !== 'image' &&
        item.mediaType !== 'IMAGE' &&
        !item.sourceUrl &&
        !item.url
      ) {
        continue;
      }
      const nestedPayload = asPlainRecord(item.payload);
      const sourceUrl = String(
        item.sourceUrl ??
          item.url ??
          item.imageUrl ??
          item.image_url ??
          nestedPayload?.url ??
          '',
      ).trim();
      if (!sourceUrl) continue;

      const mediaId = String(
        item.mediaId ?? item.id ?? `${eventId}-att-${idx + 1}`,
      ).trim();
      const mimeType =
        typeof item.mimeType === 'string' && item.mimeType.trim()
          ? item.mimeType.trim()
          : sourceUrl.startsWith('data:image/png')
            ? 'image/png'
            : sourceUrl.startsWith('data:image/webp')
              ? 'image/webp'
              : 'image/jpeg';

      out.push({
        mediaId,
        mediaType: 'IMAGE',
        sourceUrl,
        mimeType,
        attachmentHint: inferAttachmentHintFromText(
          item.attachmentHint ?? item.attachment_hint,
          messageText,
        ),
        byteSize:
          typeof item.byteSize === 'number' &&
          Number.isInteger(item.byteSize) &&
          item.byteSize >= 0
            ? item.byteSize
            : null,
        fileName:
          typeof item.fileName === 'string' && item.fileName.trim()
            ? item.fileName.trim()
            : null,
      });
    }
    return out;
  }

  private extractOrderSnFromRecordOrText(
    rec: Record<string, unknown>,
    text: string,
  ): string | null {
    for (const candidate of [
      rec.externalOrderSn,
      rec.external_order_sn,
      rec.order_sn,
      rec.orderSn,
      rec.order_id,
      rec.orderCode,
    ]) {
      if (typeof candidate === 'string' && candidate.trim().length >= 3) {
        return candidate.trim();
      }
    }
    if (text) {
      const matched = INLINE_ORDER_SN_RE.exec(text);
      if (matched?.[1]) {
        return matched[1].trim();
      }
    }
    return null;
  }

  private resolveMetaVerifyToken(): string {
    if (this.config.omnichannelMetaVerifyToken !== undefined) {
      return this.config.omnichannelMetaVerifyToken;
    }
    return isProductionRuntime(this.config.nodeEnv, this.config.appEnv)
      ? ''
      : DEV_DEFAULT_OMNICHANNEL_META_VERIFY_TOKEN;
  }

  private resolveZaloAppId(): string {
    if (this.config.omnichannelZaloAppId !== undefined) {
      return this.config.omnichannelZaloAppId;
    }
    return isProductionRuntime(this.config.nodeEnv, this.config.appEnv)
      ? ''
      : DEV_DEFAULT_OMNICHANNEL_ZALO_APP_ID;
  }

  private resolveTiktokAppKey(): string {
    if (this.config.omnichannelTiktokAppKey !== undefined) {
      return this.config.omnichannelTiktokAppKey;
    }
    return isProductionRuntime(this.config.nodeEnv, this.config.appEnv)
      ? ''
      : DEV_DEFAULT_OMNICHANNEL_TIKTOK_APP_KEY;
  }

  private resolvePlatformSecret(platform: ExternalMarketplacePlatformValue): string {
    const isProd = isProductionRuntime(this.config.nodeEnv, this.config.appEnv);
    switch (platform) {
      case ExternalMarketplacePlatform.FACEBOOK_MESSENGER:
        return (
          this.config.omnichannelMetaAppSecret ??
          (isProd ? '' : DEV_DEFAULT_OMNICHANNEL_META_APP_SECRET)
        );
      case ExternalMarketplacePlatform.ZALO_OA:
        return (
          this.config.omnichannelZaloOaSecret ??
          (isProd ? '' : DEV_DEFAULT_OMNICHANNEL_ZALO_OA_SECRET)
        );
      case ExternalMarketplacePlatform.SHOPEE_SHOP:
        return (
          this.config.omnichannelShopeePartnerKey ??
          (isProd ? '' : DEV_DEFAULT_OMNICHANNEL_SHOPEE_PARTNER_KEY)
        );
      case ExternalMarketplacePlatform.TIKTOK_SHOP:
        return (
          this.config.omnichannelTiktokAppSecret ??
          (isProd ? '' : DEV_DEFAULT_OMNICHANNEL_TIKTOK_APP_SECRET)
        );
    }
  }

  private unauthorized(message: string, correlationId?: string): HttpException {
    return new HttpException(
      createApiErrorResponse(ErrorCode.UNAUTHORIZED, message, undefined, {
        correlationId,
        service: this.config.serviceName,
      }),
      HttpStatus.UNAUTHORIZED,
    );
  }
}
