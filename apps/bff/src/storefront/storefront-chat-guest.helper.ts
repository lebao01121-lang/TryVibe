import {
  createHash,
  createHmac,
  randomBytes,
  randomInt,
} from 'node:crypto';
import { HttpStatus } from '@nestjs/common';
import {
  asRecord,
  boundedMapSet,
  createApiErrorResponse,
  createApiResponse,
  ErrorCode,
  GuestOrderOtpSendRequestSchema,
  GuestOrderOtpVerifyRequestSchema,
  HTTP_HEADERS,
  type CustomerOrderProfile,
  type GuestOrderOtpSendResponse,
  type GuestOrderVerifyResponse,
  type JwtAccessPayload,
} from '@atelier/contracts';
import { verifyInternalSecretToken } from '@atelier/observability';
import type { Request, Response } from 'express';
import type { HttpProxyService, ProxyResponseResult } from '../common/http-proxy.service';
import type { BffRedisService } from '../common/redis.service';
import { buildCanonicalQueryString } from '../common/sanitize';
import type { BffConfig } from '../config/env';
import type { AuthenticatedRequest } from '../security/auth-types';
import type { GuestOrderTokenService } from '../security/guest-order-token.service';
import type { ProgressiveAbuseGuardService } from '../security/progressive-abuse-guard.service';
import { extractDataObject } from './storefront-chat-proof.helper';

const GUEST_OTP_TTL_SECONDS = 300;
const GUEST_OTP_COOLDOWN_SECONDS = 60;
const GUEST_OTP_MAX_SEND_PER_WINDOW = 5;
const GUEST_OTP_SEND_WINDOW_SECONDS = 900;
const GUEST_OTP_MAX_VERIFY_ATTEMPTS = 5;
const GUEST_ORDER_TOKEN_TTL_SECONDS = 900;

export const FRIENDLY_CHAT_DB_RECOVERY_ERROR_VI =
  'Hệ thống trợ lý tư vấn TryVibe AI đang tự động đồng bộ lại kho tri thức, Quý khách vui lòng thử lại sau vài giây nhé.';
const RAW_SQL_OR_PGLITE_INTERNAL_ERROR_RE =
  /could not open file[\s\\'"]*base\/|relfilenode|\bPGlite\b|\bpg_catalog\b|\bpg_class\b|\bpg_attribute\b|rag_vector_db_copilot|\.local-pgdata/i;

export function containsRawSqlOrPgliteInternalError(
  body: unknown,
  rawText?: string | null,
): boolean {
  if (typeof rawText === 'string' && RAW_SQL_OR_PGLITE_INTERNAL_ERROR_RE.test(rawText)) {
    return true;
  }
  if (typeof body === 'string') {
    return RAW_SQL_OR_PGLITE_INTERNAL_ERROR_RE.test(body);
  }
  if (body instanceof Error) {
    return RAW_SQL_OR_PGLITE_INTERNAL_ERROR_RE.test(body.message);
  }
  if (body !== null && body !== undefined) {
    try {
      return RAW_SQL_OR_PGLITE_INTERNAL_ERROR_RE.test(JSON.stringify(body));
    } catch {
      return false;
    }
  }
  return false;
}

export function isUpstreamTimeoutFailure(
  res: ProxyResponseResult | null,
  err?: unknown,
): boolean {
  if (err instanceof Error) {
    if (
      err.name === 'AbortError' ||
      err.name === 'TimeoutError' ||
      /timed\s*out|timeout|abort/i.test(err.message)
    ) {
      return true;
    }
  }
  if (!res) {
    return false;
  }
  if (res.status === HttpStatus.GATEWAY_TIMEOUT) {
    return true;
  }
  const bodyRec = asRecord(res.body);
  const errRec = asRecord(bodyRec?.error);
  const code = String(bodyRec?.code ?? errRec?.code ?? '').toUpperCase();
  if (code === 'UPSTREAM_TIMEOUT') {
    return true;
  }
  const msg = String(errRec?.message ?? bodyRec?.message ?? '');
  return /timed\s*out|timeout/i.test(msg);
}

export function isTransientForensicsFailure(
  res: ProxyResponseResult | null,
  err?: unknown,
): boolean {
  if (err !== undefined && err !== null) {
    return true;
  }
  if (!res) {
    return true;
  }
  return res.status === 0 || res.status >= 500 || isUpstreamTimeoutFailure(res);
}

export function attachCustomerOrderProfileToResponse(
  payload: unknown,
  customerOrderProfile: CustomerOrderProfile | null,
): unknown {
  if (!customerOrderProfile) {
    return payload;
  }
  const root = asRecord(payload);
  if (!root) {
    return payload;
  }
  const enrich = (obj: Record<string, unknown>): Record<string, unknown> => {
    const next: Record<string, unknown> = {
      ...obj,
      ...(obj.customerOrderProfile === undefined ? { customerOrderProfile } : {}),
      ...(obj.legitimacyVerdict === undefined
        ? { legitimacyVerdict: customerOrderProfile.legitimacyVerdict }
        : {}),
    };
    const sessionObj = asRecord(next.session);
    if (sessionObj) {
      next.session = {
        ...sessionObj,
        ...(sessionObj.customerOrderProfile === undefined ? { customerOrderProfile } : {}),
        ...(sessionObj.legitimacyVerdict === undefined
          ? { legitimacyVerdict: customerOrderProfile.legitimacyVerdict }
          : {}),
      };
    }
    return next;
  };

  const dataObj = asRecord(root.data);
  if (dataObj) {
    return {
      ...root,
      data: enrich(dataObj),
    };
  }
  return enrich(root);
}

export const PRIVILEGED_SPOOFABLE_HEADERS = [
  'x-user-id',
  'x-user-roles',
  'x-actor-roles',
  'x-actor-id',
  'x-supplier-id',
  'x-internal-secret',
  'x-user-email',
  'x-user-name',
  'x-loyalty-tier',
  'x-mfa-verified',
  'x-verified-order-code',
] as const;

interface StoredGuestOtpRecord {
  hash: string;
  maskedEmail: string;
  sessionId: string;
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export const timingSafeStringEqual = verifyInternalSecretToken;

export function maskEmailSimple(email: string): string {
  const trimmed = email.trim();
  const atIdx = trimmed.indexOf('@');
  if (atIdx <= 0) {
    return '***';
  }
  const local = trimmed.slice(0, atIdx);
  const domain = trimmed.slice(atIdx + 1);
  const visible = local.length <= 2 ? local[0] ?? '*' : `${local[0]}***${local[local.length - 1]}`;
  return `${visible}@${domain}`;
}

export const GUEST_SESSION_COOKIE_NAME = 'atelier_guest_session';
const GUEST_SESSION_COOKIE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
export const VALID_GUEST_SESSION_ID_RE = /^[A-Za-z0-9_-]{4,96}$/;
const GUEST_SESSION_HMAC_DOMAIN = 'atelier:guest_session:v1:';

export function signGuestSessionId(guestSessionId: string, secret: string): string {
  const cleanId = guestSessionId.trim();
  const sig = createHmac('sha256', secret)
    .update(`${GUEST_SESSION_HMAC_DOMAIN}${cleanId}`, 'utf8')
    .digest('base64url');
  return `${cleanId}.${sig}`;
}

export function mintSignedGuestSession(secret: string): {
  guestSessionId: string;
  cookieValue: string;
} {
  const guestSessionId = `guest_${randomBytes(16).toString('hex')}`;
  return {
    guestSessionId,
    cookieValue: signGuestSessionId(guestSessionId, secret),
  };
}

export function verifySignedGuestSessionCookie(
  rawCookieValue: string | null | undefined,
  secret: string,
): string | null {
  if (!rawCookieValue || typeof rawCookieValue !== 'string' || !secret) {
    return null;
  }
  const trimmed = rawCookieValue.trim();
  const dotIdx = trimmed.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx >= trimmed.length - 1) {
    return null;
  }
  const guestSessionId = trimmed.slice(0, dotIdx);
  const providedSig = trimmed.slice(dotIdx + 1);
  if (!VALID_GUEST_SESSION_ID_RE.test(guestSessionId) || !/^[A-Za-z0-9_-]{32,64}$/.test(providedSig)) {
    return null;
  }
  const expectedSig = createHmac('sha256', secret)
    .update(`${GUEST_SESSION_HMAC_DOMAIN}${guestSessionId}`, 'utf8')
    .digest('base64url');
  if (!timingSafeStringEqual(providedSig, expectedSig)) {
    return null;
  }
  return guestSessionId;
}

function isRequestHttpsForCookie(req: Request, isProd: boolean): boolean {
  if (isProd) {
    return true;
  }
  if ((req as Request & { secure?: boolean }).secure === true) {
    return true;
  }
  const rawProto = req.headers['x-forwarded-proto'];
  const proto = Array.isArray(rawProto) ? rawProto[0] : rawProto;
  return typeof proto === 'string' && proto.split(',')[0]?.trim().toLowerCase() === 'https';
}

export function setSignedGuestSessionCookie(
  req: Request,
  res: Response,
  cookieValue: string,
  isProd: boolean,
): void {
  const secure = isRequestHttpsForCookie(req, isProd);
  const parts = [
    `${GUEST_SESSION_COOKIE_NAME}=${encodeURIComponent(cookieValue)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${GUEST_SESSION_COOKIE_MAX_AGE_SECONDS}`,
  ];
  if (secure) {
    parts.push('Secure');
  }
  const cookieHeaderValue = parts.join('; ');
  const existing =
    typeof (res as Response & { getHeader?: (name: string) => unknown }).getHeader === 'function'
      ? res.getHeader('Set-Cookie')
      : undefined;
  if (Array.isArray(existing)) {
    res.setHeader('Set-Cookie', [...existing.map(String), cookieHeaderValue]);
  } else if (typeof existing === 'string' && existing.trim().length > 0) {
    res.setHeader('Set-Cookie', [existing, cookieHeaderValue]);
  } else {
    res.setHeader('Set-Cookie', cookieHeaderValue);
  }
}

export function extractCookieValue(req: Request, names: readonly string[]): string | null {
  const parsedCookies = (req as Request & { cookies?: Record<string, unknown> }).cookies;
  if (parsedCookies && typeof parsedCookies === 'object') {
    for (const name of names) {
      const candidate = parsedCookies[name];
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        return candidate.trim();
      }
    }
  }
  const raw = req.headers.cookie;
  if (!raw || typeof raw !== 'string') {
    return null;
  }
  const wanted = new Set(names);
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    if (!wanted.has(name)) continue;
    try {
      const val = decodeURIComponent(part.slice(idx + 1).trim()).trim();
      if (val.length > 0) return val;
    } catch {
      const rawVal = part.slice(idx + 1).trim();
      if (rawVal.length > 0) return rawVal;
    }
  }
  return null;
}

const STOREFRONT_FORBIDDEN_PRIVATE_STORAGE_KEYS: ReadonlySet<string> = new Set([
  'contentencryptedref',
  'content_encrypted_ref',
  'contentunmasked',
  'content_unmasked',
  'originalprivateobjectkey',
  'original_private_object_key',
  'originalprivatebucket',
  'original_private_bucket',
  'originalimageurl',
  'original_image_url',
  'hasoriginalproof',
  'has_original_proof',
  'hasoriginalforsuperadmin',
  'has_original_for_super_admin',
  'viewlevel',
  'view_level',
  'visibilitylevel',
  'visibility_level',
  'isredactedforviewer',
  'is_redacted_for_viewer',
  'minioobjectkey',
  'minio_object_key',
  'miniobucket',
  'minio_bucket',
  'whispermetadata',
  'whisper_metadata',
  'whisper_metadata_jsonb',
  'whispermessage',
  'whisper_message',
  'internalwhisper',
  'internal_whisper',
  'isinternalwhisper',
  'is_internal_whisper',
  'internalanalysisvi',
  'internal_analysis_vi',
  'suggestedcustomerreplyvi',
  'suggested_customer_reply_vi',
  'unreadstaffcount',
  'unread_staff_count',
  'awaitingstaffreply',
  'awaiting_staff_reply',
  'laststaffreadat',
  'last_staff_read_at',
  'tabcounts',
  'tab_counts',
  'resolvedbyuserid',
  'resolved_by_user_id',
  'resolvedbyrole',
  'resolved_by_role',
  'haspendingmanualreconciliation',
  'has_pending_manual_reconciliation',
  'resolvedarchivedflags',
  'resolved_archived_flags',
  'routingtier',
  'routing_tier',
  'complexityreasons',
  'complexity_reasons',
  'conversationalintent',
  'conversational_intent',
  // Stage 3 Storage Encryption & Hash-Chain Zero-Leak guard (never expose to Storefront :3000)
  'sessionkeysalt',
  'session_key_salt',
  'contentenc',
  'content_enc',
  'titleenc',
  'title_enc',
  'lastmessagepreviewenc',
  'last_message_preview_enc',
  'previntegrityhash',
  'prev_integrity_hash',
  'integrityhash',
  'integrity_hash',
  'searchblindhashes',
  'search_blind_hashes',
  'sessionblindhashes',
  'session_blind_hashes',
  'encryptionversion',
  'encryption_version',
  'cryptoshredded',
  'crypto_shredded',
  'cryptoshreddedat',
  'crypto_shredded_at',
  'storageencrypted',
  'storage_encrypted',
  'whispermetadataenc',
  'whisper_metadata_enc',
  'dekstatus',
  'dek_status',
  'dekshreddedat',
  'dek_shredded_at',
  'keyversion',
  'key_version',
  'rag_citations_jsonb',
]);

const STOREFRONT_STRIP_CITATION_ARRAY_KEYS: ReadonlySet<string> = new Set([
  'ragcitations',
  'rag_citations',
  'citations',
  'appliedruleids',
  'applied_rule_ids',
]);

interface StorefrontInboxUnreadSyncPayload {
  unreadStaffCount?: number;
  awaitingStaffReply?: boolean;
  lastMessagePreview?: string | null;
  lastCustomerMessageAt?: string | null;
  tabCounts?: Record<string, unknown>;
}

export function extractStorefrontInboxUnreadSyncPayload(
  dataObj: Record<string, unknown> | null,
  sessionObj: Record<string, unknown> | null,
): StorefrontInboxUnreadSyncPayload {
  const out: StorefrontInboxUnreadSyncPayload = {};
  const rawUnread = dataObj?.unreadStaffCount ?? sessionObj?.unreadStaffCount;
  if (typeof rawUnread === 'number' && Number.isFinite(rawUnread) && rawUnread >= 0) {
    out.unreadStaffCount = Math.floor(rawUnread);
  }
  const rawAwaiting = dataObj?.awaitingStaffReply ?? sessionObj?.awaitingStaffReply;
  if (typeof rawAwaiting === 'boolean') {
    out.awaitingStaffReply = rawAwaiting;
  }
  const rawPreview = dataObj?.lastMessagePreview ?? sessionObj?.lastMessagePreview;
  if (typeof rawPreview === 'string' || rawPreview === null) {
    out.lastMessagePreview = rawPreview;
  }
  const rawLastCustomerAt =
    dataObj?.lastCustomerMessageAt ?? sessionObj?.lastCustomerMessageAt;
  if (typeof rawLastCustomerAt === 'string' || rawLastCustomerAt === null) {
    out.lastCustomerMessageAt = rawLastCustomerAt;
  }
  const rawTabCounts = asRecord(dataObj?.tabCounts) ?? asRecord(sessionObj?.tabCounts);
  if (rawTabCounts) {
    out.tabCounts = rawTabCounts;
  }
  return out;
}

const STOREFRONT_SINGLE_MESSAGE_KEYS: ReadonlySet<string> = new Set([
  'message',
  'latestmessage',
  'latest_message',
  'lastmessage',
  'last_message',
  'assistantmessage',
  'assistant_message',
  'replymessage',
  'reply_message',
]);

function isStorefrontInternalWhisperRecord(value: unknown): boolean {
  const rec = asRecord(value);
  if (!rec) {
    return false;
  }
  const vis = String(rec.visibility ?? '').trim().toUpperCase();
  const msgType = String(rec.messageType ?? rec.message_type ?? '').trim().toUpperCase();
  const senderType = String(rec.senderType ?? rec.sender_type ?? '').trim().toUpperCase();
  return (
    vis === 'INTERNAL_WHISPER' ||
    msgType === 'INTERNAL_WHISPER' ||
    senderType === 'INTERNAL_WHISPER' ||
    rec.isInternalWhisper === true ||
    rec.is_internal_whisper === true
  );
}

/**
 * Defense-in-depth Storefront Zero-Leak sanitizer:
 * Strips any message with `visibility === 'INTERNAL_WHISPER'` (and any `whisperMetadata`
 * or whisper preview fields) from all customer-facing REST payloads (`GET /sessions`,
 * `GET /sessions/:id`, `POST /sessions/:id/messages`, etc.) even if an upstream response
 * ever failed to filter them in SQL.
 */
export function stripInternalWhisperMessagesForStorefront<T>(
  value: T,
  seen: WeakSet<object> = new WeakSet<object>(),
): T {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (value instanceof Date) {
    return new Date(value.getTime()) as unknown as T;
  }
  if (seen.has(value)) {
    return undefined as unknown as T;
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const filtered: unknown[] = [];
      for (const item of value) {
        if (isStorefrontInternalWhisperRecord(item)) {
          continue;
        }
        filtered.push(stripInternalWhisperMessagesForStorefront(item, seen));
      }
      return filtered as unknown as T;
    }

    const rec = value as Record<string, unknown>;
    if (isStorefrontInternalWhisperRecord(rec)) {
      return null as unknown as T;
    }

    const lastMsgVis = String(
      rec.lastMessageVisibility ?? rec.last_message_visibility ?? '',
    )
      .trim()
      .toUpperCase();
    const lastMsgIsWhisper =
      lastMsgVis === 'INTERNAL_WHISPER' ||
      isStorefrontInternalWhisperRecord(rec.lastMessage ?? rec.last_message);

    let removedMessagesCount = 0;
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(rec)) {
      const lower = key.toLowerCase();
      if (STOREFRONT_FORBIDDEN_PRIVATE_STORAGE_KEYS.has(lower)) {
        continue;
      }
      if (STOREFRONT_STRIP_CITATION_ARRAY_KEYS.has(lower)) {
        out[key] = [];
        continue;
      }
      if (lower === 'lastmessagevisibility' || lower === 'last_message_visibility') {
        continue;
      }
      if (
        lastMsgIsWhisper &&
        (lower === 'lastmessagepreview' || lower === 'last_message_preview')
      ) {
        out[key] = null;
        continue;
      }
      if (STOREFRONT_SINGLE_MESSAGE_KEYS.has(lower) && isStorefrontInternalWhisperRecord(entry)) {
        out[key] = null;
        continue;
      }
      if (lower === 'messages' && Array.isArray(entry)) {
        const cleanedMessages: unknown[] = [];
        for (const msg of entry) {
          if (isStorefrontInternalWhisperRecord(msg)) {
            removedMessagesCount += 1;
            continue;
          }
          cleanedMessages.push(stripInternalWhisperMessagesForStorefront(msg, seen));
        }
        out[key] = cleanedMessages;
        continue;
      }
      out[key] = stripInternalWhisperMessagesForStorefront(entry, seen);
    }

    if (removedMessagesCount > 0) {
      if (typeof out.messageCount === 'number' && Number.isFinite(out.messageCount)) {
        out.messageCount = Math.max(0, out.messageCount - removedMessagesCount);
      }
      if (typeof out.message_count === 'number' && Number.isFinite(out.message_count)) {
        out.message_count = Math.max(0, out.message_count - removedMessagesCount);
      }
      const nestedSession = asRecord(out.session);
      if (nestedSession) {
        if (
          typeof nestedSession.messageCount === 'number' &&
          Number.isFinite(nestedSession.messageCount)
        ) {
          nestedSession.messageCount = Math.max(
            0,
            nestedSession.messageCount - removedMessagesCount,
          );
        }
        if (
          typeof nestedSession.message_count === 'number' &&
          Number.isFinite(nestedSession.message_count)
        ) {
          nestedSession.message_count = Math.max(
            0,
            nestedSession.message_count - removedMessagesCount,
          );
        }
      }
    }

    return out as T;
  } finally {
    seen.delete(value);
  }
}

export function stripPiiUnmaskedKeys(
  value: unknown,
  seen: WeakSet<object> = new WeakSet<object>(),
): unknown {
  return stripInternalWhisperMessagesForStorefront(value, seen);
}

export interface StorefrontIdentityResolution {
  correlationId: string;
  clientIp: string;
  user: JwtAccessPayload | null;
  guestSessionId: string;
  hasValidSignedGuestCookie: boolean;
}

export interface StorefrontChatGuestContext {
  config: BffConfig;
  proxy: HttpProxyService;
  redis: BffRedisService;
  abuseGuard: ProgressiveAbuseGuardService;
  guestOrderTokenService: GuestOrderTokenService;
  fallbackOtpStore: Map<string, { value: string; expiresAtMs: number }>;
  fallbackOtpAttempts: Map<string, { count: number; expiresAtMs: number }>;
  fallbackOtpCooldowns: Map<string, number>;
  fallbackOtpSendCounts: Map<string, { count: number; expiresAtMs: number }>;
  resolveStorefrontIdentity: (
    req: AuthenticatedRequest,
    body?: unknown,
    query?: Record<string, unknown>,
  ) => Promise<StorefrontIdentityResolution>;
}

export function extractGuestOrderToken(req: Request): string | null {
  const raw = req.headers[HTTP_HEADERS.GUEST_ORDER_TOKEN];
  const candidate = Array.isArray(raw) ? raw[0] : raw;
  if (typeof candidate === 'string' && candidate.trim().length > 0) {
    return candidate.trim();
  }
  return null;
}

export async function storeGuestOtpRecord(ctx: StorefrontChatGuestContext, 
  key: string,
  value: string,
  ttlSeconds: number,
): Promise<void> {
  const ok = await ctx.redis.setSafe(key, value, ttlSeconds);
  if (ok) {
    ctx.fallbackOtpStore.delete(key);
  } else {
    const now = Date.now();
    boundedMapSet(
      ctx.fallbackOtpStore,
      key,
      {
        value,
        expiresAtMs: now + ttlSeconds * 1000,
      },
      5_000,
      (entry) => entry.expiresAtMs <= now,
    );
  }
}

export async function readGuestOtpRecord(ctx: StorefrontChatGuestContext, key: string): Promise<string | null> {
  const fromRedis = await ctx.redis.getSafe(key);
  if (fromRedis !== null) {
    return fromRedis;
  }
  const fallback = ctx.fallbackOtpStore.get(key);
  if (!fallback) {
    return null;
  }
  if (fallback.expiresAtMs <= Date.now()) {
    ctx.fallbackOtpStore.delete(key);
    return null;
  }
  return fallback.value;
}

export async function deleteGuestOtpRecord(ctx: StorefrontChatGuestContext, key: string): Promise<void> {
  ctx.fallbackOtpStore.delete(key);
  await ctx.redis.delSafe(key);
}

export async function incrementGuestOtpAttempts(ctx: StorefrontChatGuestContext, key: string, ttlSeconds: number): Promise<number> {
  const res = await ctx.redis.incrWithTtlSafe(key, ttlSeconds);
  if (res !== null) {
    ctx.fallbackOtpAttempts.delete(key);
    return res.count;
  }
  const now = Date.now();
  const existing = ctx.fallbackOtpAttempts.get(key);
  const nextCount = existing && existing.expiresAtMs > now ? existing.count + 1 : 1;
  const expiresAtMs =
    existing && existing.expiresAtMs > now ? existing.expiresAtMs : now + ttlSeconds * 1000;
  boundedMapSet(
    ctx.fallbackOtpAttempts,
    key,
    { count: nextCount, expiresAtMs },
    5_000,
    (entry) => entry.expiresAtMs <= now,
  );
  return nextCount;
}

export async function clearGuestOtpAttempts(ctx: StorefrontChatGuestContext, key: string): Promise<void> {
  ctx.fallbackOtpAttempts.delete(key);
  await ctx.redis.delSafe(key);
}

export async function hasGuestOtpCooldown(ctx: StorefrontChatGuestContext, key: string): Promise<boolean> {
  const fromRedis = await ctx.redis.getSafe(key);
  if (fromRedis !== null) {
    return true;
  }
  const exp = ctx.fallbackOtpCooldowns.get(key);
  if (!exp) {
    return false;
  }
  if (exp <= Date.now()) {
    ctx.fallbackOtpCooldowns.delete(key);
    return false;
  }
  return true;
}

export async function setGuestOtpCooldown(ctx: StorefrontChatGuestContext, key: string, ttlSeconds: number): Promise<void> {
  const ok = await ctx.redis.setSafe(key, '1', ttlSeconds);
  if (ok) {
    ctx.fallbackOtpCooldowns.delete(key);
  } else {
    const now = Date.now();
    boundedMapSet(
      ctx.fallbackOtpCooldowns,
      key,
      now + ttlSeconds * 1000,
      5_000,
      (exp) => exp <= now,
    );
  }
}

export async function deleteGuestOtpCooldown(ctx: StorefrontChatGuestContext, key: string): Promise<void> {
  ctx.fallbackOtpCooldowns.delete(key);
  await ctx.redis.delSafe(key);
}

export async function incrementGuestOtpSendWindow(ctx: StorefrontChatGuestContext, key: string, ttlSeconds: number): Promise<number> {
  const res = await ctx.redis.incrWithTtlSafe(key, ttlSeconds);
  if (res !== null) {
    ctx.fallbackOtpSendCounts.delete(key);
    return res.count;
  }
  const now = Date.now();
  const existing = ctx.fallbackOtpSendCounts.get(key);
  const nextCount = existing && existing.expiresAtMs > now ? existing.count + 1 : 1;
  const expiresAtMs =
    existing && existing.expiresAtMs > now ? existing.expiresAtMs : now + ttlSeconds * 1000;
  boundedMapSet(
    ctx.fallbackOtpSendCounts,
    key,
    { count: nextCount, expiresAtMs },
    5_000,
    (entry) => entry.expiresAtMs <= now,
  );
  return nextCount;
}


export async function executeSendGuestOrderOtp(
  ctx: StorefrontChatGuestContext,
  body: unknown,
  req: AuthenticatedRequest,
  res: Response,
): Promise<void> {
    const { correlationId, clientIp, guestSessionId } =
      await ctx.resolveStorefrontIdentity(req, body);

    const parsed = GuestOrderOtpSendRequestSchema.safeParse(asRecord(body) ?? {});
    if (!parsed.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Vui lòng nhập đầy đủ mã phiên chat, mã đơn hàng và số điện thoại hoặc email đặt hàng.',
          { issues: parsed.error.issues },
          { correlationId, service: ctx.config.serviceName },
        ),
      );
      return;
    }

    const normalizedOrderCode = parsed.data.orderCode.trim().toUpperCase();
    const contact = parsed.data.contact.trim();

    // Cooldown 60s per (guestSessionId, orderCode)
    const cooldownKey = `guest_order_otp_cd:${guestSessionId}:${normalizedOrderCode}`;
    const cooldownActive = await hasGuestOtpCooldown(ctx, cooldownKey);
    if (cooldownActive) {
      res.setHeader('Retry-After', String(GUEST_OTP_COOLDOWN_SECONDS));
      res.status(HttpStatus.TOO_MANY_REQUESTS).json({
        code: ErrorCode.RATE_LIMITED,
        ...createApiErrorResponse(
          ErrorCode.RATE_LIMITED,
          'Bạn vừa yêu cầu mã OTP cho đơn hàng này. Vui lòng chờ 60 giây trước khi gửi lại.',
          { retryAfterSeconds: GUEST_OTP_COOLDOWN_SECONDS },
          { correlationId, service: ctx.config.serviceName },
        ),
      });
      return;
    }

    // Rate limit max 5 sends per 15 min per (ip, orderCode)
    const sendWindowKey = `rl:bff:guest_order_otp_send:${clientIp}:${normalizedOrderCode}`;
    const sendCount = await incrementGuestOtpSendWindow(ctx, 
      sendWindowKey,
      GUEST_OTP_SEND_WINDOW_SECONDS,
    );
    if (sendCount > GUEST_OTP_MAX_SEND_PER_WINDOW) {
      res.setHeader('Retry-After', String(GUEST_OTP_SEND_WINDOW_SECONDS));
      res.status(HttpStatus.TOO_MANY_REQUESTS).json({
        code: ErrorCode.RATE_LIMITED,
        ...createApiErrorResponse(
          ErrorCode.RATE_LIMITED,
          'Bạn đã yêu cầu gửi mã OTP quá số lần cho phép (5 lần / 15 phút). Vui lòng thử lại sau.',
          {
            maxSends: GUEST_OTP_MAX_SEND_PER_WINDOW,
            windowSeconds: GUEST_OTP_SEND_WINDOW_SECONDS,
          },
          { correlationId, service: ctx.config.serviceName },
        ),
      });
      return;
    }

    // Verify orderCode + contact ownership via order-rma public lookup (anti-enumeration)
    const lookupQs = buildCanonicalQueryString({
      orderCode: normalizedOrderCode,
      contact,
      ...(contact.includes('@') ? { email: contact } : { phone: contact }),
    });
    const lookupRes = await ctx.proxy.request({
      method: 'GET',
      url: `${ctx.config.orderRmaServiceUrl}/v1/orders/public/lookup?${lookupQs}`,
      correlationId,
      timeoutMs: 10_000,
    });

    if (!lookupRes.ok) {
      res.status(HttpStatus.BAD_REQUEST).json({
        code: 'ORDER_VERIFICATION_FAILED',
        ...createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thông tin mã đơn hàng và số điện thoại hoặc email đặt hàng không khớp. Vui lòng kiểm tra lại.',
          { reason: 'ORDER_VERIFICATION_FAILED' },
          { correlationId, service: ctx.config.serviceName },
        ),
      });
      return;
    }

    const lookupData = extractDataObject(lookupRes.body) ?? {};
    const lookupMaskedEmail =
      typeof lookupData.maskedEmail === 'string' && lookupData.maskedEmail.trim()
        ? lookupData.maskedEmail.trim()
        : null;

    // Fetch raw buyer email internally via einvoice-payload
    const einvoiceRes = await ctx.proxy.request({
      method: 'GET',
      url: `${ctx.config.orderRmaServiceUrl}/internal/orders/${encodeURIComponent(normalizedOrderCode)}/einvoice-payload`,
      correlationId,
      timeoutMs: 10_000,
      extraHeaders: {
        'x-internal-secret': ctx.config.internalServiceSecret,
      },
    });
    const einvoiceData = einvoiceRes.ok ? (extractDataObject(einvoiceRes.body) ?? {}) : {};
    const buyerObj = asRecord(einvoiceData.buyer);
    const candidateEmails = [
      einvoiceData.buyerEmail,
      einvoiceData.customerEmail,
      buyerObj?.email,
      contact.includes('@') ? contact : null,
    ];
    const resolvedEmail = candidateEmails.find(
      (val): val is string =>
        typeof val === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val.trim()),
    );

    if (!resolvedEmail) {
      res.status(HttpStatus.BAD_REQUEST).json({
        code: 'ORDER_EMAIL_UNAVAILABLE',
        ...createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Đơn hàng này không có địa chỉ email hợp lệ để nhận mã OTP. Vui lòng bấm "Gặp nhân viên" để được hỗ trợ trực tiếp.',
          { reason: 'ORDER_EMAIL_UNAVAILABLE' },
          { correlationId, service: ctx.config.serviceName },
        ),
      });
      return;
    }

    const normalizedEmail = resolvedEmail.trim().toLowerCase();
    const maskedEmail = lookupMaskedEmail ?? maskEmailSimple(normalizedEmail);
    const otp = randomInt(0, 1_000_000).toString().padStart(6, '0');
    const otpKey = `guest_order_otp:${guestSessionId}:${normalizedOrderCode}`;
    const attemptsKey = `guest_order_otp_attempts:${guestSessionId}:${normalizedOrderCode}`;
    const storedRecord: StoredGuestOtpRecord = {
      hash: sha256Hex(otp),
      maskedEmail,
      sessionId: parsed.data.sessionId.trim(),
    };

    await storeGuestOtpRecord(ctx, otpKey, JSON.stringify(storedRecord), GUEST_OTP_TTL_SECONDS);
    await clearGuestOtpAttempts(ctx, attemptsKey);
    await setGuestOtpCooldown(ctx, cooldownKey, GUEST_OTP_COOLDOWN_SECONDS);

    const mailRes = await ctx.proxy.request({
      method: 'POST',
      url: `${ctx.config.upstreams.authCustomerUrl}/internal/auth/guest-order-otp-email`,
      body: {
        email: normalizedEmail,
        orderCode: normalizedOrderCode,
        otp,
        ttlSeconds: GUEST_OTP_TTL_SECONDS,
      },
      correlationId,
      timeoutMs: 12_000,
      extraHeaders: {
        'x-internal-secret': ctx.config.internalServiceSecret,
      },
    });

    if (!mailRes.ok) {
      await deleteGuestOtpRecord(ctx, otpKey);
      await deleteGuestOtpCooldown(ctx, cooldownKey);
      res.status(HttpStatus.SERVICE_UNAVAILABLE).json(
        createApiErrorResponse(
          ErrorCode.DEPENDENCY_UNAVAILABLE,
          'Không thể gửi mã OTP qua email lúc này. Vui lòng thử lại sau ít phút.',
          undefined,
          { correlationId, service: ctx.config.serviceName },
        ),
      );
      return;
    }

    const responseData: GuestOrderOtpSendResponse = {
      sent: true,
      orderCode: normalizedOrderCode,
      maskedEmail,
      expiresInSeconds: GUEST_OTP_TTL_SECONDS,
    };

    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).json(
      createApiResponse(responseData, {
        correlationId,
        service: ctx.config.serviceName,
      }),
    );
}

export async function executeVerifyGuestOrderOtp(
  ctx: StorefrontChatGuestContext,
  body: unknown,
  req: AuthenticatedRequest,
  res: Response,
): Promise<void> {
    const { correlationId, guestSessionId } = await ctx.resolveStorefrontIdentity(req, body);

    const parsed = GuestOrderOtpVerifyRequestSchema.safeParse(asRecord(body) ?? {});
    if (!parsed.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Mã OTP phải gồm đúng 6 chữ số hợp lệ.',
          { issues: parsed.error.issues },
          { correlationId, service: ctx.config.serviceName },
        ),
      );
      return;
    }

    const normalizedOrderCode = parsed.data.orderCode.trim().toUpperCase();
    const trimmedSessionId = parsed.data.sessionId.trim();
    const otpKey = `guest_order_otp:${guestSessionId}:${normalizedOrderCode}`;
    const attemptsKey = `guest_order_otp_attempts:${guestSessionId}:${normalizedOrderCode}`;

    const storedRaw = await readGuestOtpRecord(ctx, otpKey);
    if (!storedRaw) {
      res.status(HttpStatus.BAD_REQUEST).json({
        code: 'OTP_EXPIRED_OR_INVALID',
        ...createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Mã OTP đã hết hạn hoặc đã được sử dụng. Vui lòng yêu cầu gửi lại mã mới.',
          { reason: 'OTP_EXPIRED_OR_INVALID' },
          { correlationId, service: ctx.config.serviceName },
        ),
      });
      return;
    }

    let stored: StoredGuestOtpRecord | null = null;
    try {
      const parsedStored = JSON.parse(storedRaw) as Partial<StoredGuestOtpRecord>;
      if (
        parsedStored &&
        typeof parsedStored.hash === 'string' &&
        typeof parsedStored.maskedEmail === 'string' &&
        typeof parsedStored.sessionId === 'string'
      ) {
        stored = parsedStored as StoredGuestOtpRecord;
      }
    } catch {
      stored = null;
    }

    if (!stored) {
      await deleteGuestOtpRecord(ctx, otpKey);
      res.status(HttpStatus.BAD_REQUEST).json({
        code: 'OTP_EXPIRED_OR_INVALID',
        ...createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Mã OTP không hợp lệ. Vui lòng yêu cầu gửi lại mã mới.',
          { reason: 'OTP_EXPIRED_OR_INVALID' },
          { correlationId, service: ctx.config.serviceName },
        ),
      });
      return;
    }

    const candidateHash = sha256Hex(parsed.data.otp.trim());
    const matchesOtp = timingSafeStringEqual(candidateHash, stored.hash);
    const matchesSession = timingSafeStringEqual(trimmedSessionId, stored.sessionId);

    if (!matchesOtp || !matchesSession) {
      const attempts = await incrementGuestOtpAttempts(ctx, attemptsKey, GUEST_OTP_TTL_SECONDS);
      if (attempts >= GUEST_OTP_MAX_VERIFY_ATTEMPTS) {
        await deleteGuestOtpRecord(ctx, otpKey);
        await clearGuestOtpAttempts(ctx, attemptsKey);
        res.status(HttpStatus.TOO_MANY_REQUESTS).json({
          code: 'OTP_MAX_ATTEMPTS_EXCEEDED',
          ...createApiErrorResponse(
            ErrorCode.RATE_LIMITED,
            'Bạn đã nhập sai mã OTP quá 5 lần. Mã hiện tại đã bị vô hiệu hóa, vui lòng yêu cầu mã mới.',
            { reason: 'OTP_MAX_ATTEMPTS_EXCEEDED', maxAttempts: GUEST_OTP_MAX_VERIFY_ATTEMPTS },
            { correlationId, service: ctx.config.serviceName },
          ),
        });
        return;
      }

      res.status(HttpStatus.BAD_REQUEST).json({
        code: 'OTP_INVALID',
        ...createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Mã OTP không chính xác. Vui lòng kiểm tra email và thử lại.',
          {
            reason: 'OTP_INVALID',
            attemptsRemaining: Math.max(0, GUEST_OTP_MAX_VERIFY_ATTEMPTS - attempts),
          },
          { correlationId, service: ctx.config.serviceName },
        ),
      });
      return;
    }

    // Single-use OTP: delete immediately upon verification
    await Promise.all([
      deleteGuestOtpRecord(ctx, otpKey),
      clearGuestOtpAttempts(ctx, attemptsKey),
    ]);

    const issued = ctx.guestOrderTokenService.issue({
      guestSessionId,
      sessionId: trimmedSessionId,
      orderCode: normalizedOrderCode,
      maskedEmail: stored.maskedEmail,
      ttlSeconds: GUEST_ORDER_TOKEN_TTL_SECONDS,
    });

    const responseData: GuestOrderVerifyResponse = {
      verified: true,
      guestOrderToken: issued.token,
      orderCode: normalizedOrderCode,
      maskedEmail: stored.maskedEmail,
      expiresAt: issued.expiresAt,
    };

    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).json(
      createApiResponse(responseData, {
        correlationId,
        service: ctx.config.serviceName,
      }),
    );
}

