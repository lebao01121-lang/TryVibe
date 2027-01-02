import * as crypto from 'node:crypto';
import { Inject, type OnModuleDestroy } from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { createAdapter } from '@socket.io/redis-adapter';
import {
  ADMIN_ONLY_CHAT_SOCKET_EVENTS,
  ADMIN_PORTAL_ROLES,
  AUTH_PERMISSIONS_UPDATED_EVENT,
  boundedMapSet,
  CHAT_ADMIN_QUEUE_ROOM,
  CHAT_SOCKET_EVENTS,
  ChatChannel,
  ChatMessageVisibility,
  ChatSenderType,
  ChatTypingEventPayloadSchema,
  getAdminUserRealtimeRoom,
  getChatSessionRoom,
  InternalStaffSocketPresenceRequestSchema,
  isLoginAllowedForRoles,
  isMfaRequiredForRoles,
  ModelStylingSocketEvents,
  Permission,
  Role,
  TRYON_STREAM_MAX_SECONDS,
  TryOnStreamHotSwapSchema,
  TryOnStreamIceCandidateSchema,
  TryOnStreamOfferSchema,
  type AuthPermissionsUpdatedEventPayload,
  type ChatBroadcastEventName,
  type ChatSubscribePayload,
  type ChatTypingEventPayload,
  type JwtAccessPayload,
  type ModelStylingComboUpdatedEvent,
  type TryOnStreamHotSwap,
  type TryOnStreamIceCandidate,
  type TryOnStreamOffer,
} from '@atelier/contracts';
import {
  createLogger,
  verifyInternalSecretToken,
  type Logger,
} from '@atelier/observability';
import Redis, { type RedisOptions } from 'ioredis';
import { Server, Socket } from 'socket.io';
import { HttpProxyService } from '../common/http-proxy.service';
import {
  ADMIN_RAW_STORAGE_STRIP_KEYS,
  maskStaffAddressWardDistrictProvince,
  maskStaffBankAccountLast4,
  maskStaffPhoneMiddle,
  PARTIAL_STAFF_ACCOUNT_KEYS,
  PARTIAL_STAFF_ADDRESS_KEYS,
  PARTIAL_STAFF_PHONE_KEYS,
  UNMASKED_CRYPTO_PII_STRIP_KEYS,
} from '../common/pii-projection';
import { isAllowedNonProdRemotePortalOrigin } from '../common/http-compression.middleware';
import { BffRedisService } from '../common/redis.service';
import { stripStorefrontSensitiveFields } from '../common/sanitize';
import {
  BFF_CONFIG_TOKEN,
  BFF_SERVICE_NAME,
  DEFAULT_CORS_ORIGINS,
  isProductionRuntime,
  resolveCorsAllowedOrigins,
  type BffConfig,
} from '../config/env';
import { extractTrustedClientIp } from '../security/client-ip';
import { JwtVerifierService } from '../security/jwt-verifier.service';
import { sanitizePublicModelStylingPayload } from '../storefront/model-styling-inventory.service';

export { getAdminUserRealtimeRoom };

export function getUserRealtimeRoom(userId: string): string {
  return `user:${userId.trim()}`;
}

export interface TryOnSubscribePayload {
  jobId?: string;
  sessionId?: string;
}

export interface OrderSubscribePayload {
  orderId?: string;
  orderCode?: string;
}

export interface TryOnStreamStartPayload {
  sessionId?: string;
  privacyConsent?: boolean;
  garmentProductId?: string;
  garmentVariantId?: string;
  garmentCategory?: string;
  maxDurationSeconds?: number;
}

export interface TryOnStreamIcePayload {
  sessionId?: string;
  candidate?: TryOnStreamIceCandidate;
}

export interface TryOnStreamStopPayload {
  sessionId?: string;
  reason?: string;
}

export interface TryOnStreamAck {
  ok: boolean;
  sessionId?: string;
  room?: string;
  event?: string;
  streamMaxSeconds: number;
  remainingSeconds?: number;
  startedAt?: string;
  expiresAt?: string;
  answer?: Record<string, unknown> | null;
  code?: string;
  fallbackMode?: string;
  error?: string;
  timestamp: string;
}

export interface ActiveTryOnStreamSession {
  sessionId: string;
  room: string;
  ownerKey: string;
  socketId: string;
  client: Socket;
  startedAtMs: number;
  expiresAtMs: number;
  maxDurationMs: number;
  activeGarment?: {
    productId?: string;
    variantId?: string;
    garmentCategory?: string;
  };
  expiryTimer: NodeJS.Timeout;
}

export const TRYON_STREAM_HARD_CAP_MS = TRYON_STREAM_MAX_SECONDS * 1000;
const STREAM_OFFER_UPSTREAM_TIMEOUT_MS = 12_000;

const STREAM_SECRET_KEYS = new Set([
  'workersecret',
  'internalsecret',
  'x-tryon-worker-secret',
  'x_tryon_worker_secret',
  'x-internal-secret',
  'x_internal_secret',
  'remotestreamtoken',
  'remote_stream_token',
  'workerendpoint',
  'worker_endpoint',
  'internalurl',
  'internal_url',
  'apikey',
  'api_key',
  'secret',
  'authorization',
]);

function scrubStreamPayloadSecrets(value: unknown, depth = 0): unknown {
  if (depth > 8 || value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubStreamPayloadSecrets(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const lower = k.trim().toLowerCase();
    if (STREAM_SECRET_KEYS.has(lower) || lower.endsWith('secret')) {
      continue;
    }
    out[k] = scrubStreamPayloadSecrets(v, depth + 1);
  }
  return out;
}

function resolveStreamOwnerKey(auth: RealtimeSocketAuthContext): string | null {
  if (auth.user?.sub) {
    return `user:${auth.user.sub.trim().toLowerCase()}`;
  }
  return null;
}

export interface RealtimeSocketAuthContext {
  isAuthenticated: boolean;
  user: JwtAccessPayload | null;
  guestSessionId: string | null;
  isAdmin: boolean;
  clientIp: string;
}

export type TryOnRealtimeEventName = 'tryon:progress' | 'tryon:completed' | 'tryon:failed';
export type OrderRealtimeEventName =
  | 'order:paid'
  | 'order:updated'
  | 'order:packed'
  | 'order:shipped'
  | 'order:delivered'
  | 'payment:late-alert';
export type ChatRealtimeEventName = ChatBroadcastEventName;

export interface RoomSubscriptionResult {
  ok: boolean;
  room?: string;
  rooms?: string[];
  channel?: 'tryon' | 'order' | 'chat';
  targetId?: string;
  replayedCount?: number;
  error?: string;
  timestamp: string;
}

export interface ChatTypingAck {
  ok: boolean;
  event: typeof CHAT_SOCKET_EVENTS.TYPING;
  sessionId?: string;
  room?: string;
  error?: string;
  timestamp: string;
}

interface BufferedEvent {
  event: string;
  data: Record<string, unknown>;
  recordedAtMs: number;
}

const REPLAY_TTL_MS = 60_000;
const MAX_BUFFERED_EVENTS_PER_KEY = 10;
const MAX_BUFFERED_CHAT_EVENTS_PER_KEY = 25;
const UPSTREAM_AUTHZ_TIMEOUT_MS = 3_000;
const STAFF_SOCKET_PRESENCE_TIMEOUT_MS = 2_500;
const TRYON_REPLAY_KEY_PREFIX = 'atelier:ws:replay:tryon:';
const ORDER_REPLAY_KEY_PREFIX = 'atelier:ws:replay:order:';
export const CHAT_REPLAY_KEY_PREFIX = 'atelier:ws:replay:chat:';
export const CHAT_ADMIN_QUEUE_REPLAY_KEY = 'atelier:ws:replay:admin:chat-queue';
export const CHAT_ADMIN_QUEUE_PRIVILEGED_ROOM = 'admin:chat-queue:privileged';
const REDIS_ADAPTER_CONNECT_TIMEOUT_MS = 2_000;

// In-memory replay buffers used STRICTLY as fallback when Redis is disconnected
const recentTryOnEvents = new Map<string, BufferedEvent[]>();
const recentOrderEvents = new Map<string, BufferedEvent[]>();
const recentChatEvents = new Map<string, BufferedEvent[]>();
const recentAdminChatQueueEvents = new Map<string, BufferedEvent[]>();

// Shared Socket.io Redis Adapter coordinator across /realtime and / namespaces
let sharedRedisService: BffRedisService | null = null;
let sharedPubClient: Redis | null = null;
let sharedSubClient: Redis | null = null;
let sharedRedisAdapterAttached = false;
let sharedAdapterInitPromise: Promise<void> | null = null;
const attachedIoServers = new WeakSet<object>();

function sanitizeRedisUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    return `${parsed.protocol}//${parsed.hostname}:${parsed.port || '6379'}`;
  } catch {
    return 'redis://127.0.0.1:6379';
  }
}

function buildSocketIoRedisOptions(redisUrl: string): RedisOptions {
  let host = '127.0.0.1';
  let port = 6379;
  let password: string | undefined;
  let db = 0;

  try {
    const parsed = new URL(redisUrl);
    host = parsed.hostname || '127.0.0.1';
    port = parsed.port ? Number(parsed.port) : 6379;
    if (parsed.password) {
      password = decodeURIComponent(parsed.password);
    }
    const pathDb = parsed.pathname.replace(/^\//, '');
    if (pathDb && /^\d+$/.test(pathDb)) {
      db = Number(pathDb);
    }
  } catch {
    // Keep defaults if URL is malformed
  }

  if (!password && process.env.REDIS_PASSWORD) {
    password = process.env.REDIS_PASSWORD;
  }

  return {
    host,
    port,
    db,
    ...(password ? { password } : {}),
    lazyConnect: true,
    connectTimeout: REDIS_ADAPTER_CONNECT_TIMEOUT_MS,
    maxRetriesPerRequest: 2,
    enableReadyCheck: false,
    retryStrategy(times: number): number | null {
      if (times > 5) {
        return null;
      }
      return Math.min(times * 250, 1500);
    },
  };
}

function resolveIoServer(serverOrNamespace: unknown): Server | null {
  if (!serverOrNamespace || typeof serverOrNamespace !== 'object') {
    return null;
  }
  const candidate = serverOrNamespace as Record<string, unknown>;
  if (typeof candidate.adapter === 'function') {
    return serverOrNamespace as Server;
  }
  if (
    candidate.server &&
    typeof candidate.server === 'object' &&
    typeof (candidate.server as Record<string, unknown>).adapter === 'function'
  ) {
    return candidate.server as Server;
  }
  return null;
}

function isRedisClientLive(client: Redis | null): boolean {
  return Boolean(client && (client.status === 'ready' || client.status === 'connect'));
}

export function isSocketIoRedisAdapterActive(): boolean {
  return (
    sharedRedisAdapterAttached &&
    isRedisClientLive(sharedPubClient) &&
    isRedisClientLive(sharedSubClient)
  );
}

async function safelyCloseRedisClient(client: Redis | null): Promise<void> {
  if (!client) {
    return;
  }
  try {
    if (client.status === 'ready' || client.status === 'connect') {
      await client.quit();
    } else {
      client.disconnect();
    }
  } catch {
    try {
      client.disconnect();
    } catch {
      // Ignore shutdown disconnect error
    }
  }
}

function pushBufferedEvent(
  store: Map<string, BufferedEvent[]>,
  key: string,
  event: string,
  data: Record<string, unknown>,
  recordedAtMs = Date.now(),
  maxItems = MAX_BUFFERED_EVENTS_PER_KEY,
): void {
  const now = Date.now();
  const existing = store.get(key) ?? [];
  existing.push({ event, data, recordedAtMs });
  if (existing.length > maxItems) {
    existing.splice(0, existing.length - maxItems);
  }
  boundedMapSet(store, key, existing, 500, (list) => {
    const last = list[list.length - 1];
    return !last || now - last.recordedAtMs > REPLAY_TTL_MS;
  });
}

function getFreshBufferedEvents(
  store: Map<string, BufferedEvent[]>,
  key: string,
): BufferedEvent[] {
  const list = store.get(key);
  if (!list || list.length === 0) {
    return [];
  }
  const now = Date.now();
  const fresh = list.filter((item) => now - item.recordedAtMs <= REPLAY_TTL_MS);
  if (fresh.length === 0) {
    store.delete(key);
    return [];
  }
  return fresh;
}

function parseFreshRedisReplayEntries(rawEntries: string[]): BufferedEvent[] {
  const now = Date.now();
  const parsed: BufferedEvent[] = [];
  for (const raw of rawEntries) {
    try {
      const item = JSON.parse(raw) as Partial<BufferedEvent>;
      if (
        item &&
        typeof item.event === 'string' &&
        item.data &&
        typeof item.data === 'object' &&
        !Array.isArray(item.data) &&
        typeof item.recordedAtMs === 'number' &&
        now - item.recordedAtMs <= REPLAY_TTL_MS
      ) {
        parsed.push({
          event: item.event,
          data: item.data as Record<string, unknown>,
          recordedAtMs: item.recordedAtMs,
        });
      }
    } catch {
      // Skip malformed entry
    }
  }
  return parsed;
}

export async function recordTryOnEventForReplay(
  sessionId: string,
  event: TryOnRealtimeEventName,
  payload: Record<string, unknown>,
  redisOverride?: BffRedisService,
): Promise<Record<string, unknown>> {
  const data: Record<string, unknown> = {
    sessionId,
    event,
    ...payload,
  };
  const recordedAtMs = Date.now();
  const entry: BufferedEvent = { event, data, recordedAtMs };
  const redis = redisOverride ?? sharedRedisService;
  const persisted = redis
    ? await redis.pushReplayEventSafe(
        `${TRYON_REPLAY_KEY_PREFIX}${sessionId}`,
        JSON.stringify(entry),
        MAX_BUFFERED_EVENTS_PER_KEY,
        REPLAY_TTL_MS,
      )
    : false;

  if (!persisted) {
    pushBufferedEvent(recentTryOnEvents, sessionId, event, data, recordedAtMs);
  }
  return data;
}

export async function recordOrderEventForReplay(
  keys: string[],
  event: OrderRealtimeEventName,
  payload: Record<string, unknown>,
  redisOverride?: BffRedisService,
): Promise<Record<string, unknown>> {
  const data: Record<string, unknown> = {
    event,
    ...payload,
  };
  const recordedAtMs = Date.now();
  const entry: BufferedEvent = { event, data, recordedAtMs };
  const serialized = JSON.stringify(entry);
  const redis = redisOverride ?? sharedRedisService;
  const uniqueKeys = Array.from(new Set(keys.map((k) => k.trim()).filter((k) => k.length > 0)));

  await Promise.all(
    uniqueKeys.map(async (key) => {
      const persisted = redis
        ? await redis.pushReplayEventSafe(
            `${ORDER_REPLAY_KEY_PREFIX}${key}`,
            serialized,
            MAX_BUFFERED_EVENTS_PER_KEY,
            REPLAY_TTL_MS,
          )
        : false;
      if (!persisted) {
        pushBufferedEvent(recentOrderEvents, key, event, data, recordedAtMs);
      }
    }),
  );

  return data;
}

/**
 * Transient chat events (token-level `chat:stream` chunks) are forwarded live to the
 * `chat:<sessionId>` room ONLY. They are never written into the Redis/in-memory replay
 * buffers (`atelier:ws:replay:chat:*` / admin queue), so reconnect replay only contains
 * complete, persisted messages and chunk floods can never evict real `chat:message` entries.
 */
export function isTransientChatRealtimeEvent(event: string): boolean {
  return event === CHAT_SOCKET_EVENTS.STREAM;
}

const SAFE_REALTIME_ORIGINAL_PROOF_KEY_RE =
  /^chat-proofs\/original\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\.(?:webp|png)$/;
const REALTIME_RELATIVE_MEDIA_URL_KEYS: ReadonlySet<string> = new Set([
  'imageurl',
  'image_url',
  'redactedurl',
  'redacted_url',
]);

export function isSafeRelativeRealtimeMediaUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed === '') {
    return true;
  }
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) {
    return false;
  }
  if (/[\r\n\0\\]/.test(trimmed)) {
    return false;
  }
  return true;
}

function isRealtimeAttachmentCandidate(rec: Record<string, unknown>): boolean {
  return Boolean(
    (typeof rec.id === 'string' || typeof rec.attachmentId === 'string') &&
      (rec.attachmentType !== undefined ||
        rec.imageCategory !== undefined ||
        rec.category !== undefined ||
        rec.imageUrl !== undefined ||
        rec.redactedUrl !== undefined ||
        rec.originalPrivateObjectKey !== undefined ||
        rec.original_private_object_key !== undefined ||
        rec.hasOriginalProof !== undefined),
  );
}

const REALTIME_CUSTOMER_STRIP_ADMIN_INBOX_KEYS: ReadonlySet<string> = new Set([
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
]);

const REALTIME_CUSTOMER_STRIP_CITATION_ARRAY_KEYS: ReadonlySet<string> = new Set([
  'ragcitations',
  'rag_citations',
  'citations',
  'appliedruleids',
  'applied_rule_ids',
]);

function hasRagCitationsRealtimeMetadata(
  value: unknown,
  seen: WeakSet<object> = new WeakSet<object>(),
): boolean {
  if (value === null || value === undefined || typeof value !== 'object') {
    return false;
  }
  if (seen.has(value)) {
    return false;
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.some((item) => hasRagCitationsRealtimeMetadata(item, seen));
    }
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const lower = key.toLowerCase();
      if (
        (REALTIME_CUSTOMER_STRIP_CITATION_ARRAY_KEYS.has(lower) ||
          lower === 'rag_citations_jsonb') &&
        ((Array.isArray(entry) && entry.length > 0) ||
          (entry !== undefined && entry !== null && !Array.isArray(entry)))
      ) {
        return true;
      }
      if (hasRagCitationsRealtimeMetadata(entry, seen)) {
        return true;
      }
    }
    return false;
  } finally {
    seen.delete(value);
  }
}

export function isAdminOnlyChatSocketEvent(event: string): boolean {
  const lower = typeof event === 'string' ? event.trim().toLowerCase() : '';
  if (!lower) {
    return false;
  }
  return (
    lower === CHAT_SOCKET_EVENTS.SLA_WARNING ||
    lower === CHAT_SOCKET_EVENTS.INTERNAL_WHISPER ||
    lower === CHAT_SOCKET_EVENTS.SESSION_UNREAD_UPDATED ||
    lower === CHAT_SOCKET_EVENTS.SESSION_RESOLVED ||
    lower === CHAT_SOCKET_EVENTS.SESSION_AUTO_ASSIGNED ||
    (ADMIN_ONLY_CHAT_SOCKET_EVENTS as readonly string[]).includes(lower)
  );
}

function hasAdminInboxRealtimeMetadata(
  value: unknown,
  seen: WeakSet<object> = new WeakSet<object>(),
): boolean {
  if (value === null || value === undefined || typeof value !== 'object') {
    return false;
  }
  if (seen.has(value)) {
    return false;
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.some((item) => hasAdminInboxRealtimeMetadata(item, seen));
    }
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (
        REALTIME_CUSTOMER_STRIP_ADMIN_INBOX_KEYS.has(key.toLowerCase()) &&
        entry !== undefined
      ) {
        return true;
      }
      if (hasAdminInboxRealtimeMetadata(entry, seen)) {
        return true;
      }
    }
    return false;
  } finally {
    seen.delete(value);
  }
}

export function isInternalWhisperChatPayload(
  event: string,
  data: Record<string, unknown> | null | undefined,
): boolean {
  const normalizedEvent = typeof event === 'string' ? event.trim() : '';
  const lowerEvent = normalizedEvent.toLowerCase();
  const upperEvent = normalizedEvent.toUpperCase();
  if (
    lowerEvent === CHAT_SOCKET_EVENTS.INTERNAL_WHISPER ||
    lowerEvent === 'chat:internal_whisper' ||
    lowerEvent === 'chat:whisper' ||
    upperEvent === 'INTERNAL_WHISPER' ||
    (ADMIN_ONLY_CHAT_SOCKET_EVENTS as readonly string[]).includes(lowerEvent)
  ) {
    return true;
  }
  if (!data || typeof data !== 'object') {
    return false;
  }
  const checkRec = (rec: unknown): boolean => {
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return false;
    const obj = rec as Record<string, unknown>;
    const vis = String(obj.visibility ?? '').trim().toUpperCase();
    const mType = String(obj.messageType ?? obj.message_type ?? '').trim().toUpperCase();
    const sType = String(obj.senderType ?? obj.sender_type ?? '').trim().toUpperCase();
    return (
      vis === ChatMessageVisibility.INTERNAL_WHISPER ||
      mType === ChatMessageVisibility.INTERNAL_WHISPER ||
      sType === ChatMessageVisibility.INTERNAL_WHISPER ||
      obj.isInternalWhisper === true ||
      obj.is_internal_whisper === true
    );
  };
  if (
    checkRec(data) ||
    checkRec(data.message) ||
    checkRec(data.payload) ||
    checkRec(data.promptMessage) ||
    checkRec(data.whisperMessage)
  ) {
    return true;
  }
  if (Array.isArray(data.messages) && data.messages.some((entry) => checkRec(entry))) {
    return true;
  }
  return false;
}

function stripWhisperRawStorageKeys(
  value: unknown,
  seen: WeakSet<object> = new WeakSet<object>(),
): unknown {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (value instanceof Date) {
    return new Date(value.getTime());
  }
  if (seen.has(value)) {
    return undefined;
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => stripWhisperRawStorageKeys(item, seen));
    }
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      const lower = key.toLowerCase();
      if (
        ADMIN_RAW_STORAGE_STRIP_KEYS.has(lower) ||
        UNMASKED_CRYPTO_PII_STRIP_KEYS.has(lower)
      ) {
        continue;
      }
      out[key] = stripWhisperRawStorageKeys(val, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function sanitizeSharedChatRealtimePayload(
  _sessionId: string,
  rawPayload: Record<string, unknown>,
  options?: {
    stripInternalNote?: boolean;
    stripAdminInboxMetadata?: boolean;
    stripRagCitations?: boolean;
  },
): Record<string, unknown> {
  const seen = new WeakSet<object>();
  const stripInternalNote = options?.stripInternalNote === true;
  const stripAdminInboxMetadata = options?.stripAdminInboxMetadata === true;
  const stripRagCitations = options?.stripRagCitations === true;

  const visit = (value: unknown): unknown => {
    if (value === null || value === undefined || typeof value !== 'object') {
      return value;
    }
    if (value instanceof Date) {
      return new Date(value.getTime());
    }
    if (seen.has(value)) {
      return undefined;
    }
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        return value.map((item) => visit(item));
      }
      const rec = value as Record<string, unknown>;
      const isAtt = isRealtimeAttachmentCandidate(rec);
      const rawCat = String(rec.imageCategory ?? rec.category ?? '')
        .trim()
        .toUpperCase();
      const isSensitiveId = rawCat === 'SENSITIVE_ID_CARD';
      const rawOrigKey =
        (typeof rec.originalPrivateObjectKey === 'string' &&
          rec.originalPrivateObjectKey.trim()) ||
        (typeof rec.original_private_object_key === 'string' &&
          rec.original_private_object_key.trim()) ||
        '';
      const isShredded =
        rec.minioObjectKey === '__SHREDDED__' ||
        rec.minio_object_key === '__SHREDDED__' ||
        (typeof rec.imageUrl === 'string' && rec.imageUrl.trim() === '');
      const hasValidOriginal =
        isAtt &&
        !isSensitiveId &&
        !isShredded &&
        (SAFE_REALTIME_ORIGINAL_PROOF_KEY_RE.test(rawOrigKey) ||
          rec.hasOriginalProof === true ||
          rec.hasOriginalForSuperAdmin === true);

      const out: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(rec)) {
        const lower = key.toLowerCase();
        if (
          ADMIN_RAW_STORAGE_STRIP_KEYS.has(lower) ||
          UNMASKED_CRYPTO_PII_STRIP_KEYS.has(lower) ||
          lower === 'originalimageurl' ||
          lower === 'original_image_url'
        ) {
          continue;
        }
        if (REALTIME_RELATIVE_MEDIA_URL_KEYS.has(lower)) {
          if (typeof val === 'string') {
            if (isSafeRelativeRealtimeMediaUrl(val)) {
              out[key] = val.trim();
            }
          } else if (val === null) {
            out[key] = null;
          }
          continue;
        }
        if (stripInternalNote && (lower === 'internalnote' || lower === 'internal_note')) {
          continue;
        }
        if (stripAdminInboxMetadata && REALTIME_CUSTOMER_STRIP_ADMIN_INBOX_KEYS.has(lower)) {
          continue;
        }
        if (stripRagCitations && lower === 'rag_citations_jsonb') {
          continue;
        }
        if (stripRagCitations && REALTIME_CUSTOMER_STRIP_CITATION_ARRAY_KEYS.has(lower)) {
          out[key] = [];
          continue;
        }
        if (PARTIAL_STAFF_PHONE_KEYS.has(lower)) {
          out[key] = maskStaffPhoneMiddle(val);
          continue;
        }
        if (PARTIAL_STAFF_ADDRESS_KEYS.has(lower)) {
          out[key] =
            typeof val === 'string'
              ? maskStaffAddressWardDistrictProvince(val)
              : visit(val);
          continue;
        }
        if (PARTIAL_STAFF_ACCOUNT_KEYS.has(lower)) {
          out[key] = maskStaffBankAccountLast4(val);
          continue;
        }
        out[key] = visit(val);
      }

      if (isAtt) {
        if (isSensitiveId) {
          out.hasOriginalProof = false;
          delete out.hasOriginalForSuperAdmin;
        } else if (hasValidOriginal) {
          out.hasOriginalProof = true;
        }
        if (out.viewLevel === 'FULL_UNREDACTED') {
          out.viewLevel = 'PARTIAL_STAFF_REDACTED';
          out.isRedactedForViewer = true;
        }
      }

      return out;
    } finally {
      seen.delete(value);
    }
  };

  const visited = visit(rawPayload);
  return stripStorefrontSensitiveFields(
    visited && typeof visited === 'object' && !Array.isArray(visited)
      ? (visited as Record<string, unknown>)
      : {},
  );
}

export async function recordChatEventForReplay(
  sessionId: string,
  event: ChatRealtimeEventName,
  payload: Record<string, unknown>,
  options?: {
    notifyAdminQueue?: boolean;
    broadcastToSessionRoom?: boolean;
    redisOverride?: BffRedisService;
  },
): Promise<Record<string, unknown>> {
  const trimmedSessionId = sessionId.trim();
  const rawCombined: Record<string, unknown> = {
    sessionId: trimmedSessionId,
    event,
    ...payload,
  };
  if (isTransientChatRealtimeEvent(event)) {
    return rawCombined;
  }
  const isWhisper = isInternalWhisperChatPayload(event, rawCombined);
  const isAdminOnly = isWhisper || isAdminOnlyChatSocketEvent(event);
  const data = sanitizeSharedChatRealtimePayload(trimmedSessionId, rawCombined);
  const sessionSafeData = sanitizeSharedChatRealtimePayload(trimmedSessionId, rawCombined, {
    stripInternalNote: true,
    stripAdminInboxMetadata: true,
    stripRagCitations: true,
  });
  const recordedAtMs = Date.now();
  const adminEntry: BufferedEvent = { event, data, recordedAtMs };
  const sessionEntry: BufferedEvent = { event, data: sessionSafeData, recordedAtMs };
  const redis = options?.redisOverride ?? sharedRedisService;
  const shouldRecordSessionReplay =
    !isAdminOnly && options?.broadcastToSessionRoom !== false;
  const shouldRecordAdminQueueReplay =
    isAdminOnly || options?.notifyAdminQueue === true;

  if (shouldRecordSessionReplay) {
    const sessionPersisted = redis
      ? await redis.pushReplayEventSafe(
          `${CHAT_REPLAY_KEY_PREFIX}${trimmedSessionId}`,
          JSON.stringify(sessionEntry),
          MAX_BUFFERED_CHAT_EVENTS_PER_KEY,
          REPLAY_TTL_MS,
        )
      : false;
    if (!sessionPersisted) {
      pushBufferedEvent(
        recentChatEvents,
        trimmedSessionId,
        event,
        sessionSafeData,
        recordedAtMs,
        MAX_BUFFERED_CHAT_EVENTS_PER_KEY,
      );
    }
  }

  if (shouldRecordAdminQueueReplay) {
    const queuePersisted = redis
      ? await redis.pushReplayEventSafe(
          CHAT_ADMIN_QUEUE_REPLAY_KEY,
          JSON.stringify(adminEntry),
          MAX_BUFFERED_CHAT_EVENTS_PER_KEY,
          REPLAY_TTL_MS,
        )
      : false;
    if (!queuePersisted) {
      pushBufferedEvent(
        recentAdminChatQueueEvents,
        CHAT_ADMIN_QUEUE_ROOM,
        event,
        data,
        recordedAtMs,
        MAX_BUFFERED_CHAT_EVENTS_PER_KEY,
      );
    }
  }

  return data;
}

export function clearChatReplayMemoryForTests(): void {
  recentChatEvents.clear();
  recentAdminChatQueueEvents.clear();
}

function extractTargetId(
  payload: TryOnSubscribePayload | OrderSubscribePayload | string | undefined,
  keys: readonly ('sessionId' | 'jobId' | 'orderId' | 'orderCode')[],
): string {
  if (typeof payload === 'string') {
    return payload.trim();
  }
  if (!payload || typeof payload !== 'object') {
    return '';
  }
  const record = payload as Record<string, unknown>;
  for (const key of keys) {
    const raw = record[key];
    if (typeof raw === 'string' && raw.trim().length > 0) {
      return raw.trim();
    }
  }
  return '';
}

function extractHandshakeCookie(cookieHeader: string | undefined, cookieNames: readonly string[]): string | null {
  if (!cookieHeader || typeof cookieHeader !== 'string') {
    return null;
  }
  const wanted = new Set(cookieNames);
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) {
      continue;
    }
    const name = part.slice(0, idx).trim();
    if (wanted.has(name)) {
      try {
        const val = decodeURIComponent(part.slice(idx + 1).trim()).trim();
        if (val.length > 0) {
          return val;
        }
      } catch {
        const raw = part.slice(idx + 1).trim();
        if (raw.length > 0) {
          return raw;
        }
      }
    }
  }
  return null;
}

function normalizeGuestSessionId(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length < 4 || trimmed.length > 128) {
    return null;
  }
  return trimmed;
}

function readHandshakeHeader(client: Socket, lowerName: string): string | null {
  const headers = client.handshake?.headers;
  if (!headers || typeof headers !== 'object') {
    return null;
  }
  const direct = headers[lowerName];
  if (typeof direct === 'string' && direct.trim().length > 0) {
    return direct;
  }
  if (Array.isArray(direct) && typeof direct[0] === 'string' && direct[0].trim().length > 0) {
    return direct[0];
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lowerName) {
      if (typeof v === 'string' && v.trim().length > 0) {
        return v;
      }
      if (Array.isArray(v) && typeof v[0] === 'string' && v[0].trim().length > 0) {
        return v[0];
      }
    }
  }
  return null;
}

const timingSafeOwnerMatch = verifyInternalSecretToken;

const VALID_TRYON_TARGET_ID_RE = /^[A-Za-z0-9._-]{3,128}$/;

function extractBearerTokenFromHandshake(client: Socket): string | null {
  const authRecord =
    client.handshake?.auth && typeof client.handshake.auth === 'object'
      ? (client.handshake.auth as Record<string, unknown>)
      : {};

  const authToken = authRecord.token;
  if (typeof authToken === 'string' && authToken.trim().length > 0) {
    const trimmed = authToken.trim();
    return trimmed.toLowerCase().startsWith('bearer ') ? trimmed.slice(7).trim() || null : trimmed;
  }

  const authHeader = readHandshakeHeader(client, 'authorization');
  if (typeof authHeader === 'string' && authHeader.trim().toLowerCase().startsWith('bearer ')) {
    const token = authHeader.trim().slice(7).trim();
    return token.length > 0 ? token : null;
  }

  return null;
}

const REALTIME_GUEST_SESSION_HMAC_DOMAIN = 'atelier:guest_session:v1:';
const REALTIME_VALID_GUEST_SESSION_ID_RE = /^[A-Za-z0-9_-]{4,96}$/;
const REALTIME_VALID_ORDER_GUEST_SESSION_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;

function extractOrderGuestSessionCandidate(
  client: Socket,
  payload: OrderSubscribePayload | string | undefined,
  verifiedGuestSessionId: string | null | undefined,
  signingSecret?: string,
): string | null {
  if (
    typeof verifiedGuestSessionId === 'string' &&
    verifiedGuestSessionId.trim().length >= 8
  ) {
    return verifiedGuestSessionId.trim();
  }

  const authRecord =
    client.handshake?.auth && typeof client.handshake.auth === 'object'
      ? (client.handshake.auth as Record<string, unknown>)
      : {};
  const payloadRec =
    payload && typeof payload === 'object'
      ? (payload as Record<string, unknown>)
      : {};

  const candidates: unknown[] = [
    authRecord.guestSessionId,
    authRecord['x-guest-session-id'],
    readHandshakeHeader(client, 'x-guest-session-id'),
    payloadRec.guestSessionId,
  ];

  for (const raw of candidates) {
    const verified = verifySignedRealtimeGuestCookie(raw, signingSecret);
    if (verified && REALTIME_VALID_ORDER_GUEST_SESSION_ID_RE.test(verified)) {
      return verified;
    }
  }
  return null;
}

function verifySignedRealtimeGuestCookie(
  rawCookieValue: unknown,
  signingSecret: string | undefined,
): string | null {
  if (typeof rawCookieValue !== 'string' || !signingSecret) {
    return null;
  }
  const trimmed = rawCookieValue.trim();
  const dotIdx = trimmed.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx >= trimmed.length - 1) {
    return null;
  }
  const guestId = trimmed.slice(0, dotIdx);
  const providedSig = trimmed.slice(dotIdx + 1);
  if (
    !REALTIME_VALID_GUEST_SESSION_ID_RE.test(guestId) ||
    !/^[A-Za-z0-9_-]{32,64}$/.test(providedSig)
  ) {
    return null;
  }
  const expectedSig = crypto
    .createHmac('sha256', signingSecret)
    .update(`${REALTIME_GUEST_SESSION_HMAC_DOMAIN}${guestId}`, 'utf8')
    .digest('base64url');
  if (!timingSafeOwnerMatch(providedSig, expectedSig)) {
    return null;
  }
  return guestId;
}

function extractGuestSessionFromHandshake(
  client: Socket,
  signingSecret?: string,
): string | null {
  const rawCookieHeader = client.handshake?.headers?.cookie;
  const cookieStr = Array.isArray(rawCookieHeader)
    ? rawCookieHeader.join('; ')
    : (rawCookieHeader ?? readHandshakeHeader(client, 'cookie') ?? undefined);
  const rawCookieVal = extractHandshakeCookie(cookieStr, [
    'atelier_guest_session',
    'atelier_guest_session_id',
  ]);
  const verifiedCookie = verifySignedRealtimeGuestCookie(rawCookieVal, signingSecret);
  if (verifiedCookie) {
    return verifiedCookie;
  }

  const authRecord =
    client.handshake?.auth && typeof client.handshake.auth === 'object'
      ? (client.handshake.auth as Record<string, unknown>)
      : {};
  const verifiedAuth = verifySignedRealtimeGuestCookie(
    authRecord.guestSessionId ?? authRecord['x-guest-session-id'],
    signingSecret,
  );
  if (verifiedAuth) {
    return verifiedAuth;
  }

  const verifiedHeader = verifySignedRealtimeGuestCookie(
    readHandshakeHeader(client, 'x-guest-session-id'),
    signingSecret,
  );
  return verifiedHeader;
}

function extractClientIpFromHandshake(
  client: Socket,
  trustedCidrs?: readonly string[],
): string {
  return extractTrustedClientIp(
    {
      socket: { remoteAddress: client.handshake?.address },
      headers: client.handshake?.headers as Record<string, unknown> | undefined,
    },
    trustedCidrs,
  );
}

function isMfaSatisfiedForUser(user: JwtAccessPayload): boolean {
  if (user.mfaRequired === true && user.mfaVerified !== true) {
    return false;
  }
  return !isMfaRequiredForRoles(user.roles) || user.mfaVerified === true;
}

function isVerifiedAdminUser(user: JwtAccessPayload | null): boolean {
  if (!user) {
    return false;
  }
  const hasAdminRole = user.roles.some((role) => ADMIN_PORTAL_ROLES.includes(role));
  return hasAdminRole && isMfaSatisfiedForUser(user);
}

function isOrderAdminOrStaff(user: JwtAccessPayload | null): boolean {
  if (!user || !isMfaSatisfiedForUser(user)) {
    return false;
  }
  return (
    user.roles.includes(Role.SUPER_ADMIN) ||
    user.roles.includes(Role.ORDER_STAFF) ||
    user.roles.includes(Role.WAREHOUSE_MANAGER)
  );
}

function isTryOnAdminUser(user: JwtAccessPayload | null): boolean {
  if (!user || !isMfaSatisfiedForUser(user)) {
    return false;
  }
  return (
    user.roles.includes(Role.SUPER_ADMIN) ||
    user.roles.includes(Role.CATALOG_AI_OPERATOR)
  );
}

export function isChatAdminUser(user: JwtAccessPayload | null): boolean {
  if (!user || !isVerifiedAdminUser(user)) {
    return false;
  }
  if (user.roles.includes(Role.SUPER_ADMIN)) {
    return true;
  }
  const perms = Array.isArray(user.permissions) ? user.permissions : [];
  return (
    perms.includes(Permission.CHATBOT_SESSION_READ) ||
    perms.includes(Permission.CHATBOT_SESSION_HANDOVER)
  );
}

export function isOrderStaffStorefrontOnly(user: JwtAccessPayload | null): boolean {
  if (!user) {
    return false;
  }
  return (
    user.roles.includes(Role.ORDER_STAFF) &&
    !user.roles.includes(Role.SUPER_ADMIN) &&
    !user.roles.includes(Role.CATALOG_AI_OPERATOR) &&
    !user.roles.includes(Role.WAREHOUSE_MANAGER)
  );
}

export interface ChatSessionAccessRecord {
  exists?: boolean;
  authorized?: boolean;
  sessionId?: string;
  channel?: string;
  status?: string;
  aiMuted?: boolean;
  ownerUserId?: string | null;
  userId?: string | null;
  user_id?: string | null;
  ownerGuestSessionId?: string | null;
  guestSessionId?: string | null;
  guest_session_id?: string | null;
  supplierId?: string | null;
  supplier_id?: string | null;
  [key: string]: unknown;
}

/**
 * Verifies Socket.io `chat:<sessionId>` room authorization:
 * - Rejects non-existent sessions (`exists === false`) and unauthenticated callers.
 * - `ORDER_STAFF` (without higher admin roles) is STRICTLY limited to `channel = 'STOREFRONT'`.
 * - Authorized Admin users (`chatbot.session.read` / `chatbot.session.handover`, MFA verified)
 *   may join permitted session rooms.
 * - `PARTNER` sessions require `Role.SUPPLIER` + 2FA + matching `supplierId`.
 * - `STOREFRONT` sessions require exact `ownerUserId` (JWT `sub`) OR `ownerGuestSessionId` match.
 */
export function isAuthorizedForChatSession(
  access: ChatSessionAccessRecord | null,
  auth: RealtimeSocketAuthContext,
): boolean {
  if (!access || access.exists === false) {
    return false;
  }

  const channel = String(access.channel ?? ChatChannel.STOREFRONT)
    .trim()
    .toUpperCase();

  const ownerUserId = readOptionalOwnerId(access, [
    'ownerUserId',
    'userId',
    'user_id',
    'owner_user_id',
  ]);
  const ownerGuestSessionId = readOptionalOwnerId(access, [
    'ownerGuestSessionId',
    'guestSessionId',
    'guest_session_id',
    'owner_guest_session_id',
  ]);

  // Guest Socket.io path (SafeCSKH): STRICTLY scoped to STOREFRONT sessions owned by
  // matching guestSessionId with NO registered userId (claimed sessions reject guest sockets).
  if (!auth.isAuthenticated || !auth.user) {
    if (channel !== ChatChannel.STOREFRONT) {
      return false;
    }
    if (!auth.guestSessionId || ownerUserId || !ownerGuestSessionId) {
      return false;
    }
    if (access.authorized === false) {
      return false;
    }
    return timingSafeOwnerMatch(auth.guestSessionId, ownerGuestSessionId);
  }

  // Enforce ORDER_STAFF STOREFRONT-only boundary unconditionally
  if (isOrderStaffStorefrontOnly(auth.user) && channel !== ChatChannel.STOREFRONT) {
    return false;
  }

  if (isChatAdminUser(auth.user)) {
    return true;
  }

  if (channel === ChatChannel.PARTNER) {
    // Architecture v9.0 (2 Portals :3000 & :3001): Partner Portal & PARTNER chat channel retired
    return false;
  }

  if (channel === ChatChannel.ADMIN_MCP) {
    // Non-admin or admin without chatbot permission cannot join ADMIN_MCP rooms
    if (!isVerifiedAdminUser(auth.user) || !auth.user) {
      return false;
    }
    if (ownerUserId) {
      return timingSafeOwnerMatch(auth.user.sub.toLowerCase(), ownerUserId.toLowerCase());
    }
    return false;
  }

  // STOREFRONT authenticated customer ownership verification
  if (ownerUserId) {
    return Boolean(
      auth.user &&
        timingSafeOwnerMatch(auth.user.sub.toLowerCase(), ownerUserId.toLowerCase()),
    );
  }

  if (ownerGuestSessionId) {
    return Boolean(
      auth.guestSessionId && timingSafeOwnerMatch(auth.guestSessionId, ownerGuestSessionId),
    );
  }

  return Boolean(access.authorized === true && auth.user?.sub);
}

function extractUpstreamDataObject(body: unknown): Record<string, unknown> | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return null;
  }
  const rec = body as Record<string, unknown>;
  if (rec.data && typeof rec.data === 'object' && !Array.isArray(rec.data)) {
    return rec.data as Record<string, unknown>;
  }
  return rec;
}

function readOptionalOwnerId(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | null {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return null;
}

/**
 * Shield 4 (`PrivacyConsentAndRoomAuthGuard`) Socket.io room owner verifier.
 * Enforces strict defense-in-depth owner binding for `tryon:*` rooms:
 * - Authenticated user resources (`userId`) MUST match caller JWT `sub`.
 * - Guest resources (`guestSessionId`) MUST match caller `X-Guest-Session-Id` / handshake `guestSessionId`.
 * - Blocks cross-session eavesdropping (Guest A CANNOT join Guest B's try-on room).
 */
export function isAuthorizedForTryOnResource(
  resource: Record<string, unknown> | null,
  auth: RealtimeSocketAuthContext,
  expectedTargetId?: string,
): boolean {
  if (!resource || !auth.isAuthenticated || !auth.user) {
    return false;
  }
  if (isTryOnAdminUser(auth.user)) {
    return true;
  }

  const ownerUserId = readOptionalOwnerId(resource, [
    'userId',
    'user_id',
    'ownerUserId',
    'owner_user_id',
  ]);
  const ownerGuestSessionId = readOptionalOwnerId(resource, [
    'guestSessionId',
    'guest_session_id',
    'ownerGuestSessionId',
    'owner_guest_session_id',
  ]);

  if (ownerUserId) {
    return Boolean(
      auth.user &&
        timingSafeOwnerMatch(
          auth.user.sub.toLowerCase(),
          ownerUserId.toLowerCase(),
        ),
    );
  }

  if (ownerGuestSessionId) {
    return false;
  }

  const resourceId = readOptionalOwnerId(resource, [
    'sessionId',
    'session_id',
    'jobId',
    'job_id',
    'id',
  ]);
  if (expectedTargetId && resourceId && resourceId !== expectedTargetId) {
    return false;
  }
  return Boolean(resourceId && auth.user?.sub);
}

interface TrackedStaffPresenceSocket {
  staffUserId: string;
  staffDisplayName: string;
  staffRole: typeof Role.ORDER_STAFF | typeof Role.SUPER_ADMIN;
}

function resolveTrackableStaffPresenceRole(
  auth: RealtimeSocketAuthContext,
): typeof Role.SUPER_ADMIN | typeof Role.ORDER_STAFF | null {
  if (!auth.isAuthenticated || !auth.isAdmin || !auth.user?.sub) {
    return null;
  }
  if (auth.user.roles.includes(Role.SUPER_ADMIN)) {
    return Role.SUPER_ADMIN;
  }
  if (auth.user.roles.includes(Role.ORDER_STAFF)) {
    return Role.ORDER_STAFF;
  }
  return null;
}

function extractAssignedAgentIdForRealtimeTarget(
  data: Record<string, unknown>,
): string | null {
  const candidates: unknown[] = [
    data.assignedAgentId,
    data.assigned_agent_id,
    data.session && typeof data.session === 'object' && !Array.isArray(data.session)
      ? (data.session as Record<string, unknown>).assignedAgentId
      : undefined,
    data.payload && typeof data.payload === 'object' && !Array.isArray(data.payload)
      ? (data.payload as Record<string, unknown>).assignedAgentId
      : undefined,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return null;
}

abstract class BaseRealtimeGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect, OnModuleDestroy
{
  @WebSocketServer()
  server!: Server;

  protected readonly logger: Logger = createLogger(BFF_SERVICE_NAME);
  protected abstract readonly namespaceLabel: string;
  protected readonly activeStreamSessions = new Map<string, ActiveTryOnStreamSession>();
  protected readonly socketStreamSessions = new Map<string, Set<string>>();
  protected readonly trackedStaffPresenceSockets = new Map<string, TrackedStaffPresenceSocket>();
  protected readonly socketExpiryTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    protected readonly config: BffConfig,
    protected readonly jwtVerifier: JwtVerifierService,
    protected readonly proxy: HttpProxyService,
    protected readonly redis: BffRedisService,
  ) {
    sharedRedisService = redis;
  }

  afterInit(server: Server): void {
    const ioServer = resolveIoServer(server);
    if (!ioServer) {
      this.logger.warn(
        { namespace: this.namespaceLabel },
        'Could not resolve root Socket.io Server instance for Redis adapter attachment',
      );
      return;
    }

    if (!this.config.socketIoRedisEnabled) {
      this.logger.info(
        { namespace: this.namespaceLabel },
        'SOCKET_IO_REDIS_ENABLED=false — Socket.io running on default in-memory adapter',
      );
      return;
    }

    if (attachedIoServers.has(ioServer)) {
      return;
    }
    attachedIoServers.add(ioServer);

    sharedAdapterInitPromise = this.attachRedisAdapterOnce(ioServer);
    void sharedAdapterInitPromise;
  }

  private async attachRedisAdapterOnce(ioServer: Server): Promise<void> {
    const options = buildSocketIoRedisOptions(this.config.redisUrl);
    const pubClient = new Redis(options);
    const subClient = pubClient.duplicate();

    const onClientError = (role: 'pub' | 'sub') => (err: Error) => {
      this.logger.warn(
        {
          role,
          redisUrl: sanitizeRedisUrl(this.config.redisUrl),
          err: err.message,
        },
        'Socket.io Redis adapter client error',
      );
    };

    pubClient.on('error', onClientError('pub'));
    subClient.on('error', onClientError('sub'));

    let connectTimer: NodeJS.Timeout | null = null;
    try {
      await Promise.race([
        Promise.all([pubClient.connect(), subClient.connect()]).then(async () => {
          const pong = await pubClient.ping();
          if (pong !== 'PONG') {
            throw new Error(`Unexpected Redis PING reply: ${String(pong)}`);
          }
        }),
        new Promise<never>((_, reject) => {
          connectTimer = setTimeout(
            () => reject(new Error(`Redis adapter connect timeout (${REDIS_ADAPTER_CONNECT_TIMEOUT_MS}ms)`)),
            REDIS_ADAPTER_CONNECT_TIMEOUT_MS + 500,
          );
        }),
      ]);

      ioServer.adapter(createAdapter(pubClient, subClient));
      sharedPubClient = pubClient;
      sharedSubClient = subClient;
      sharedRedisAdapterAttached = true;

      this.logger.info(
        {
          redisUrl: sanitizeRedisUrl(this.config.redisUrl),
          namespaces: ['/realtime', '/'],
        },
        'Socket.io @socket.io/redis-adapter attached (multi-instance pub/sub active)',
      );
    } catch (error) {
      sharedRedisAdapterAttached = false;
      await Promise.all([
        safelyCloseRedisClient(pubClient),
        safelyCloseRedisClient(subClient),
      ]);
      this.logger.warn(
        {
          redisUrl: sanitizeRedisUrl(this.config.redisUrl),
          err: error instanceof Error ? error.message : String(error),
        },
        'Redis unreachable for @socket.io/redis-adapter — staying gracefully on default in-memory Socket.io adapter',
      );
    } finally {
      if (connectTimer) {
        clearTimeout(connectTimer);
      }
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.clearAllActiveStreamSessions('GATEWAY_SHUTDOWN');
    this.trackedStaffPresenceSockets.clear();
    for (const timer of this.socketExpiryTimers.values()) {
      clearTimeout(timer);
    }
    this.socketExpiryTimers.clear();
    if (sharedAdapterInitPromise) {
      await sharedAdapterInitPromise.catch(() => undefined);
    }
    const pub = sharedPubClient;
    const sub = sharedSubClient;
    sharedPubClient = null;
    sharedSubClient = null;
    sharedRedisAdapterAttached = false;
    sharedAdapterInitPromise = null;

    if (pub || sub) {
      await Promise.all([safelyCloseRedisClient(pub), safelyCloseRedisClient(sub)]);
      this.logger.info('Closed Socket.io Redis adapter pub/sub clients cleanly');
    }
  }

  isRedisAdapterActive(): boolean {
    return isSocketIoRedisAdapterActive();
  }

  protected async readTryOnReplayEvents(sessionId: string): Promise<BufferedEvent[]> {
    const rawList = await this.redis.getReplayEventsSafe(`${TRYON_REPLAY_KEY_PREFIX}${sessionId}`);
    if (rawList !== null) {
      return parseFreshRedisReplayEntries(rawList);
    }
    return getFreshBufferedEvents(recentTryOnEvents, sessionId);
  }

  protected async readOrderReplayEvents(key: string): Promise<BufferedEvent[]> {
    const rawList = await this.redis.getReplayEventsSafe(`${ORDER_REPLAY_KEY_PREFIX}${key}`);
    if (rawList !== null) {
      return parseFreshRedisReplayEntries(rawList);
    }
    return getFreshBufferedEvents(recentOrderEvents, key);
  }

  protected async readChatReplayEvents(sessionId: string): Promise<BufferedEvent[]> {
    const rawList = await this.redis.getReplayEventsSafe(
      `${CHAT_REPLAY_KEY_PREFIX}${sessionId}`,
    );
    if (rawList !== null) {
      return parseFreshRedisReplayEntries(rawList);
    }
    return getFreshBufferedEvents(recentChatEvents, sessionId);
  }

  protected async readAdminChatQueueReplayEvents(): Promise<BufferedEvent[]> {
    const rawList = await this.redis.getReplayEventsSafe(CHAT_ADMIN_QUEUE_REPLAY_KEY);
    if (rawList !== null) {
      return parseFreshRedisReplayEntries(rawList);
    }
    return getFreshBufferedEvents(recentAdminChatQueueEvents, CHAT_ADMIN_QUEUE_ROOM);
  }

  protected clearSocketExpiryTimer(socketId: string): void {
    const existing = this.socketExpiryTimers.get(socketId);
    if (existing) {
      clearTimeout(existing);
      this.socketExpiryTimers.delete(socketId);
    }
  }

  protected scheduleSocketExpiryTimer(client: Socket, expSeconds: number): void {
    this.clearSocketExpiryTimer(client.id);
    const socketData =
      client.data && typeof client.data === 'object'
        ? (client.data as Record<string, unknown>)
        : null;
    if (client.disconnected === true || socketData?._disconnectedBeforePresence === true) {
      return;
    }
    const delayMs = Math.min(2_147_483_647, Math.max(1_000, expSeconds * 1000 - Date.now()));
    const timer = setTimeout(() => {
      this.socketExpiryTimers.delete(client.id);
      if (client.data && typeof client.data === 'object') {
        const d = client.data as Record<string, unknown>;
        delete d._authPromise;
        d.user = null;
        d.isAdmin = false;
        d.isAuthenticated = false;
        delete d.authorizedChatRooms;
      }
      this.logger.info(
        { socketId: client.id, namespace: this.namespaceLabel },
        'Disconnecting realtime socket due to JWT access token expiration',
      );
      if (typeof client.disconnect === 'function') {
        client.disconnect(true);
      }
    }, delayMs);
    timer.unref?.();
    this.socketExpiryTimers.set(client.id, timer);
    if (typeof client.once === 'function') {
      client.once('disconnect', () => {
        this.clearSocketExpiryTimer(client.id);
      });
    }
  }

  private async readLiveRedisKeySafe(key: string): Promise<string | null> {
    if (!this.redis || typeof this.redis.getSafe !== 'function') {
      return null;
    }
    try {
      const value = await this.redis.getSafe(key);
      return typeof value === 'string' ? value : null;
    } catch {
      return null;
    }
  }

  private async isLiveSocketUserRevokedOrLocked(user: JwtAccessPayload): Promise<boolean> {
    const isProd =
      isProductionRuntime(this.config.nodeEnv, this.config.appEnv) ||
      isProductionRuntime('', process.env.APP_ENV);
    const isAdminToken = user.roles.some((role) => ADMIN_PORTAL_ROLES.includes(role));
    const requireStrictAdminCheck = isProd && isAdminToken;

    if (!this.redis) {
      return requireStrictAdminCheck;
    }

    const userRec = user as unknown as Record<string, unknown>;
    const tokenFamilyId =
      typeof userRec.tokenFamilyId === 'string' && userRec.tokenFamilyId.trim().length > 0
        ? userRec.tokenFamilyId.trim()
        : typeof userRec.familyId === 'string' && userRec.familyId.trim().length > 0
          ? userRec.familyId.trim()
          : typeof userRec.token_family_id === 'string' &&
              userRec.token_family_id.trim().length > 0
            ? userRec.token_family_id.trim()
            : null;
    const jti = typeof user.jti === 'string' && user.jti.trim().length > 0 ? user.jti.trim() : null;

    let revokedJti: string | null;
    let revokedFamily: string | null;
    let lockedFlag: string | null;
    let permVerRaw: string | null;

    if (requireStrictAdminCheck) {
      // V-14: Fail-closed for Admin sockets in production if Redis revocation store is unavailable.
      try {
        const readStrict = (key: string): Promise<string | null> => {
          if (typeof this.redis.getStrict === 'function') {
            return this.redis.getStrict(key);
          }
          if (typeof this.redis.isConnected === 'function' && !this.redis.isConnected()) {
            throw new Error('Redis revocation store disconnected');
          }
          if (typeof this.redis.getSafe === 'function') {
            return this.redis.getSafe(key);
          }
          throw new Error('Redis revocation reader unavailable');
        };
        [revokedJti, revokedFamily, lockedFlag, permVerRaw] = await Promise.all([
          jti ? readStrict(`revoked_jti:${jti}`) : Promise.resolve(null),
          tokenFamilyId ? readStrict(`revoked_family:${tokenFamilyId}`) : Promise.resolve(null),
          readStrict(`user:locked:${user.sub}`),
          readStrict(`user:perm_ver:${user.sub}`),
        ]);
      } catch (error) {
        this.logger.error(
          {
            sub: user.sub,
            roles: user.roles,
            err: error instanceof Error ? error.message : String(error),
          },
          'Redis revocation store unavailable in production — failing closed for Admin Socket.io session',
        );
        return true;
      }
    } else {
      if (typeof this.redis.getSafe !== 'function') {
        return false;
      }
      [revokedJti, revokedFamily, lockedFlag, permVerRaw] = await Promise.all([
        jti ? this.readLiveRedisKeySafe(`revoked_jti:${jti}`) : Promise.resolve(null),
        tokenFamilyId
          ? this.readLiveRedisKeySafe(`revoked_family:${tokenFamilyId}`)
          : Promise.resolve(null),
        this.readLiveRedisKeySafe(`user:locked:${user.sub}`),
        this.readLiveRedisKeySafe(`user:perm_ver:${user.sub}`),
      ]);
    }

    if (revokedJti !== null && revokedJti !== '0' && revokedJti !== 'false') {
      return true;
    }
    if (revokedFamily !== null && revokedFamily !== '0' && revokedFamily !== 'false') {
      return true;
    }
    if (lockedFlag === '1' || lockedFlag === 'true') {
      return true;
    }
    if (permVerRaw !== null) {
      const redisPermVer = Number.parseInt(permVerRaw, 10);
      if (Number.isFinite(redisPermVer) && redisPermVer !== user.permissionVersion) {
        return true;
      }
    }
    return false;
  }

  handleConnection(client: Socket): void {
    void this.resolveSocketAuth(client).then(async (auth) => {
      if (!auth) {
        return;
      }
      if (
        auth.isAuthenticated &&
        auth.user &&
        typeof auth.user.exp === 'number' &&
        Number.isFinite(auth.user.exp)
      ) {
        this.scheduleSocketExpiryTimer(client, auth.user.exp);
      }
      if (auth.isAuthenticated && auth.user?.sub && typeof client.join === 'function') {
        try {
          await client.join(getUserRealtimeRoom(auth.user.sub));
          if (auth.isAdmin) {
            await client.join(getAdminUserRealtimeRoom(auth.user.sub));
          }
        } catch (error) {
          this.logger.warn(
            {
              socketId: client.id,
              namespace: this.namespaceLabel,
              userId: auth.user.sub,
              isAdmin: auth.isAdmin,
              err: error instanceof Error ? error.message : String(error),
            },
            'Failed to auto-join authenticated user realtime room',
          );
        }
      }

      const staffRole = resolveTrackableStaffPresenceRole(auth);
      const socketData =
        client.data && typeof client.data === 'object'
          ? (client.data as Record<string, unknown>)
          : null;
      const alreadyDisconnected =
        client.disconnected === true || socketData?._disconnectedBeforePresence === true;
      if (
        staffRole &&
        auth.user?.sub &&
        !alreadyDisconnected &&
        !this.trackedStaffPresenceSockets.has(client.id)
      ) {
        const tracked: TrackedStaffPresenceSocket = {
          staffUserId: auth.user.sub,
          staffDisplayName: auth.user.email || auth.user.sub,
          staffRole,
        };
        this.trackedStaffPresenceSockets.set(client.id, tracked);
        void this.notifyStaffSocketPresenceNonFatal({ ...tracked, delta: 1 });
      }

      this.logger.info(
        {
          socketId: client.id,
          namespace: this.namespaceLabel,
          isAuthenticated: auth.isAuthenticated,
          userId: auth.user?.sub ?? null,
          hasGuestSession: Boolean(auth.guestSessionId),
          isAdmin: auth.isAdmin,
        },
        'Realtime client connected',
      );
    });
  }

  handleDisconnect(client: Socket): void {
    this.clearSocketExpiryTimer(client.id);
    if (client.data && typeof client.data === 'object') {
      (client.data as Record<string, unknown>)._disconnectedBeforePresence = true;
    }
    const trackedStaff = this.trackedStaffPresenceSockets.get(client.id);
    if (trackedStaff) {
      this.trackedStaffPresenceSockets.delete(client.id);
      void this.notifyStaffSocketPresenceNonFatal({ ...trackedStaff, delta: -1 });
    }
    const ownedSessions = this.socketStreamSessions.get(client.id);
    if (ownedSessions && ownedSessions.size > 0) {
      for (const sessionId of Array.from(ownedSessions)) {
        this.teardownStreamSession(sessionId, 'CLIENT_DISCONNECTED', true);
      }
      this.socketStreamSessions.delete(client.id);
    }
    this.logger.info(
      { socketId: client.id, namespace: this.namespaceLabel },
      'Realtime client disconnected',
    );
  }

  protected async notifyStaffSocketPresenceNonFatal(
    params: TrackedStaffPresenceSocket & { delta: 1 | -1 },
  ): Promise<void> {
    if (!this.proxy || typeof this.proxy.request !== 'function') {
      return;
    }
    const mcpBaseUrl =
      this.config.upstreams?.mcpCopilotUrl || this.config.mcpCopilotUrl;
    if (!mcpBaseUrl) {
      return;
    }
    try {
      const body = InternalStaffSocketPresenceRequestSchema.parse({
        staffUserId: params.staffUserId,
        staffDisplayName: params.staffDisplayName,
        staffRole: params.staffRole,
        delta: params.delta,
      });
      await this.proxy.request({
        method: 'POST',
        url: `${mcpBaseUrl}/internal/chatbot/admin/agents/socket-presence`,
        body,
        timeoutMs: STAFF_SOCKET_PRESENCE_TIMEOUT_MS,
        disableRetry: true,
        extraHeaders: {
          'x-internal-secret': this.config.internalServiceSecret,
          'x-user-id': params.staffUserId,
          'x-actor-id': params.staffUserId,
          'x-actor-roles': params.staffRole,
        },
      });
    } catch {
      // Non-fatal: Socket.io connection/disconnection lifecycle must never block or throw
    }
  }

  protected async resolveSocketAuth(client: Socket): Promise<RealtimeSocketAuthContext | null> {
    if (!client.data || typeof client.data !== 'object') {
      client.data = {};
    }
    const data = client.data as Record<string, unknown>;
    let promise = data._authPromise as Promise<RealtimeSocketAuthContext> | undefined;
    if (!promise) {
      promise = this.authenticateSocket(client);
      data._authPromise = promise;
    }

    const auth = await promise;
    if (auth.user) {
      const nowSeconds = Math.floor(Date.now() / 1000);
      const tokenExpired =
        typeof auth.user.exp === 'number' &&
        Number.isFinite(auth.user.exp) &&
        nowSeconds >= auth.user.exp;
      const roleBlocked = !isLoginAllowedForRoles(auth.user.roles);
      const redisRevokedOrLocked =
        tokenExpired || roleBlocked
          ? false
          : await this.isLiveSocketUserRevokedOrLocked(auth.user);

      if (tokenExpired || roleBlocked || redisRevokedOrLocked) {
        this.clearSocketExpiryTimer(client.id);
        delete data._authPromise;
        delete data.auth;
        delete data.authorizedChatRooms;
        data.user = null;
        data.isAdmin = false;
        data.isAuthenticated = false;
        if (typeof client.disconnect === 'function') {
          client.disconnect(true);
        }
        return null;
      }
    }

    return auth;
  }

  private async authenticateSocket(client: Socket): Promise<RealtimeSocketAuthContext> {
    const bearerToken = extractBearerTokenFromHandshake(client);
    const guestSessionId = extractGuestSessionFromHandshake(
      client,
      this.config.guestOrderTokenSecret?.trim() || this.config.internalServiceSecret,
    );
    const clientIp = extractClientIpFromHandshake(client, this.config.trustProxyCidrs);

    let user: JwtAccessPayload | null = null;
    if (bearerToken) {
      try {
        const verified = await this.jwtVerifier.verifyAccessToken(bearerToken);
        const nowSeconds = Math.floor(Date.now() / 1000);
        if (!isLoginAllowedForRoles(verified.roles)) {
          this.logger.warn(
            {
              socketId: client.id,
              namespace: this.namespaceLabel,
              roles: verified.roles,
            },
            'Rejected disallowed role during Socket.io handshake',
          );
          user = null;
        } else if (verified.mfaRequired === true && verified.mfaVerified !== true) {
          this.logger.warn(
            {
              socketId: client.id,
              namespace: this.namespaceLabel,
              sub: verified.sub,
              roles: verified.roles,
            },
            'Rejected pre-MFA JWT (mfaRequired=true) during Socket.io handshake',
          );
          user = null;
        } else if (
          typeof verified.exp === 'number' &&
          Number.isFinite(verified.exp) &&
          nowSeconds >= verified.exp
        ) {
          this.logger.warn(
            {
              socketId: client.id,
              namespace: this.namespaceLabel,
            },
            'Rejected expired JWT during Socket.io handshake',
          );
          user = null;
        } else {
          user = verified;
        }
      } catch (error) {
        this.logger.warn(
          {
            socketId: client.id,
            namespace: this.namespaceLabel,
            err: error instanceof Error ? error.message : String(error),
          },
          'Rejected invalid JWT during Socket.io handshake',
        );
        user = null;
      }
    }

    const isAdmin = isVerifiedAdminUser(user);
    // Zero-Trust Socket.io Policy: ONLY valid RS256 JWT users with allowed roles are authenticated.
    // Anonymous guest_session_id connections CANNOT subscribe to tryon:*, order:*, or chat:* rooms.
    const isAuthenticated = Boolean(user);
    const authContext: RealtimeSocketAuthContext = {
      isAuthenticated,
      user,
      guestSessionId,
      isAdmin,
      clientIp,
    };

    const data = client.data as Record<string, unknown>;
    data.auth = authContext;
    data.user = user;
    data.guestSessionId = guestSessionId;
    data.isAdmin = isAdmin;
    data.isAuthenticated = isAuthenticated;

    return authContext;
  }

  @SubscribeMessage('tryon:subscribe')
  async handleTryOnSubscribe(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: TryOnSubscribePayload | string | undefined,
  ): Promise<RoomSubscriptionResult> {
    const targetId = extractTargetId(payload, ['sessionId', 'jobId']);

    if (!targetId || !VALID_TRYON_TARGET_ID_RE.test(targetId)) {
      return {
        ok: false,
        channel: 'tryon',
        error: 'A valid sessionId or jobId is required to subscribe to try-on updates.',
        timestamp: new Date().toISOString(),
      };
    }

    const auth = await this.resolveSocketAuth(client);
    if (!auth || !auth.isAuthenticated) {
      this.logger.warn(
        { socketId: client.id, namespace: this.namespaceLabel, targetId },
        'Blocked unauthenticated tryon:subscribe attempt',
      );
      return {
        ok: false,
        channel: 'tryon',
        targetId,
        error: 'FORBIDDEN: Unauthorized try-on subscription.',
        timestamp: new Date().toISOString(),
      };
    }

    const authorized = await this.verifyTryOnOwnership(targetId, auth);
    if (!authorized) {
      this.logger.warn(
        {
          socketId: client.id,
          namespace: this.namespaceLabel,
          targetId,
          userId: auth.user?.sub ?? null,
          hasGuestSession: Boolean(auth.guestSessionId),
        },
        'Blocked unauthorized cross-user tryon:subscribe attempt',
      );
      return {
        ok: false,
        channel: 'tryon',
        targetId,
        error: 'FORBIDDEN: Unauthorized try-on subscription.',
        timestamp: new Date().toISOString(),
      };
    }

    const room = `tryon:${targetId}`;
    await client.join(room);

    const buffered = await this.readTryOnReplayEvents(targetId);
    for (const item of buffered) {
      client.emit(item.event, item.data);
    }

    this.logger.info(
      {
        socketId: client.id,
        namespace: this.namespaceLabel,
        room,
        userId: auth.user?.sub ?? null,
        replayedCount: buffered.length,
      },
      'Client joined AI Try-On realtime room',
    );

    return {
      ok: true,
      channel: 'tryon',
      room,
      targetId,
      replayedCount: buffered.length,
      timestamp: new Date().toISOString(),
    };
  }

  // ============================================================================
  // Stage 4: Room-Authenticated WebRTC Signaling & 0:40 Server Circuit Breaker
  // ============================================================================

  @SubscribeMessage('tryon:stream:start')
  async handleTryOnStreamStart(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: TryOnStreamStartPayload | undefined,
  ): Promise<TryOnStreamAck> {
    const sessionId =
      payload && typeof payload.sessionId === 'string' ? payload.sessionId.trim() : '';

    if (!sessionId || !VALID_TRYON_TARGET_ID_RE.test(sessionId)) {
      return this.buildStreamErrorAck(
        'A valid sessionId is required to start a live try-on stream.',
        sessionId || undefined,
      );
    }

    if (payload?.privacyConsent !== true) {
      return this.buildStreamErrorAck(
        'PRIVACY_CONSENT_REQUIRED: privacyConsent=true is required to start a live try-on stream.',
        sessionId,
        'PRIVACY_CONSENT_REQUIRED',
      );
    }

    const auth = await this.resolveSocketAuth(client);
    if (!auth) {
      return this.buildStreamErrorAck(
        'FORBIDDEN: Unauthorized try-on stream signaling attempt.',
        sessionId,
        'FORBIDDEN',
      );
    }
    const ownership = await this.verifyTryOnStreamOwnership(sessionId, auth, true);
    if (!ownership.ok) {
      this.logger.warn(
        {
          socketId: client.id,
          namespace: this.namespaceLabel,
          sessionId,
          userId: auth.user?.sub ?? null,
          hasGuestSession: Boolean(auth.guestSessionId),
        },
        'Blocked unauthorized tryon:stream:start attempt',
      );
      return this.buildStreamErrorAck(ownership.error, sessionId, 'FORBIDDEN');
    }

    const room = `tryon:${sessionId}`;
    await client.join(room);

    const requestedMaxSeconds =
      typeof payload?.maxDurationSeconds === 'number' &&
      Number.isFinite(payload.maxDurationSeconds) &&
      payload.maxDurationSeconds > 0
        ? Math.min(Math.floor(payload.maxDurationSeconds), TRYON_STREAM_MAX_SECONDS)
        : TRYON_STREAM_MAX_SECONDS;

    const session = this.ensureActiveStreamSession({
      sessionId,
      room,
      ownerKey: ownership.ownerKey,
      client,
      maxDurationMs: requestedMaxSeconds * 1000,
      activeGarment: {
        ...(payload.garmentProductId ? { productId: payload.garmentProductId } : {}),
        ...(payload.garmentVariantId ? { variantId: payload.garmentVariantId } : {}),
        ...(payload.garmentCategory ? { garmentCategory: payload.garmentCategory } : {}),
      },
    });

    const remainingSeconds = this.computeRemainingStreamSeconds(session);
    const startedPayload = {
      sessionId,
      room,
      streamMaxSeconds: TRYON_STREAM_MAX_SECONDS,
      remainingSeconds,
      startedAt: new Date(session.startedAtMs).toISOString(),
      expiresAt: new Date(session.expiresAtMs).toISOString(),
    };
    this.emitToTryOnRoomOrClient(room, client, 'tryon:stream:started', startedPayload);

    this.logger.info(
      {
        socketId: client.id,
        namespace: this.namespaceLabel,
        room,
        streamMaxSeconds: TRYON_STREAM_MAX_SECONDS,
        expiresAt: startedPayload.expiresAt,
      },
      'Started Try-On WebRTC stream session with 40s hard server circuit breaker',
    );

    return {
      ok: true,
      sessionId,
      room,
      event: 'tryon:stream:started',
      streamMaxSeconds: TRYON_STREAM_MAX_SECONDS,
      remainingSeconds,
      startedAt: startedPayload.startedAt,
      expiresAt: startedPayload.expiresAt,
      timestamp: new Date().toISOString(),
    };
  }

  @SubscribeMessage('tryon:stream:offer')
  async handleTryOnStreamOffer(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: TryOnStreamOffer | undefined,
  ): Promise<TryOnStreamAck> {
    const parsed = TryOnStreamOfferSchema.safeParse(payload);
    if (!parsed.success || !VALID_TRYON_TARGET_ID_RE.test(parsed.data.sessionId)) {
      return this.buildStreamErrorAck(
        'Invalid WebRTC stream offer payload (sessionId and SDP offer are required).',
        payload && typeof payload.sessionId === 'string' ? payload.sessionId : undefined,
        'VALIDATION_ERROR',
      );
    }

    const { sessionId } = parsed.data;
    const auth = await this.resolveSocketAuth(client);
    if (!auth) {
      return this.buildStreamErrorAck(
        'FORBIDDEN: Unauthorized try-on stream signaling attempt.',
        sessionId,
        'FORBIDDEN',
      );
    }
    const existingSession = this.activeStreamSessions.get(sessionId);

    if (!existingSession && parsed.data.privacyConsent !== true) {
      return this.buildStreamErrorAck(
        'PRIVACY_CONSENT_REQUIRED: Start stream or provide privacyConsent=true before sending an SDP offer.',
        sessionId,
        'PRIVACY_CONSENT_REQUIRED',
      );
    }

    const ownership = await this.verifyTryOnStreamOwnership(
      sessionId,
      auth,
      !existingSession,
    );
    if (!ownership.ok) {
      this.logger.warn(
        {
          socketId: client.id,
          namespace: this.namespaceLabel,
          sessionId,
          userId: auth.user?.sub ?? null,
        },
        'Blocked unauthorized tryon:stream:offer attempt',
      );
      return this.buildStreamErrorAck(ownership.error, sessionId, 'FORBIDDEN');
    }

    const room = `tryon:${sessionId}`;
    await client.join(room);

    const requestedMaxSeconds = parsed.data.maxDurationSeconds
      ? Math.min(parsed.data.maxDurationSeconds, TRYON_STREAM_MAX_SECONDS)
      : TRYON_STREAM_MAX_SECONDS;

    const session = this.ensureActiveStreamSession({
      sessionId,
      room,
      ownerKey: ownership.ownerKey,
      client,
      maxDurationMs: requestedMaxSeconds * 1000,
      activeGarment: {
        ...(parsed.data.garmentProductId ? { productId: parsed.data.garmentProductId } : {}),
        ...(parsed.data.garmentVariantId ? { variantId: parsed.data.garmentVariantId } : {}),
        ...(parsed.data.garmentCategory ? { garmentCategory: parsed.data.garmentCategory } : {}),
      },
    });

    const remainingSeconds = this.computeRemainingStreamSeconds(session);
    if (remainingSeconds <= 0) {
      this.expireStreamSession(sessionId);
      return this.buildStreamErrorAck(
        'Live Try-On stream reached the 40-second hard limit.',
        sessionId,
        'STREAM_EXPIRED',
      );
    }

    const callerHeaders: Record<string, string | undefined> = {
      ...(auth.user ? { 'x-user-id': auth.user.sub } : {}),
      ...(auth.user ? { 'x-actor-roles': auth.user.roles.join(',') } : {}),
      ...(auth.guestSessionId ? { 'x-guest-session-id': auth.guestSessionId } : {}),
      'x-client-ip': auth.clientIp,
    };

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.aiTryonServiceUrl}/v1/tryon/stream/offer`,
      body: {
        ...parsed.data,
        type: parsed.data.type ?? 'offer',
        privacyConsent: true,
        maxDurationSeconds: Math.min(remainingSeconds, TRYON_STREAM_MAX_SECONDS),
        streamMaxSeconds: TRYON_STREAM_MAX_SECONDS,
      },
      extraHeaders: callerHeaders,
      timeoutMs: STREAM_OFFER_UPSTREAM_TIMEOUT_MS,
    });

    const scrubbed = scrubStreamPayloadSecrets(upstream.body);
    const bodyObj =
      scrubbed && typeof scrubbed === 'object' && !Array.isArray(scrubbed)
        ? (scrubbed as Record<string, unknown>)
        : null;

    if (!upstream.ok) {
      const code =
        typeof bodyObj?.code === 'string' && bodyObj.code.trim().length > 0
          ? bodyObj.code.trim()
          : 'REMOTE_STREAM_GPU_REQUIRED';
      const fallbackMode =
        typeof bodyObj?.fallbackMode === 'string' && bodyObj.fallbackMode.trim().length > 0
          ? bodyObj.fallbackMode.trim()
          : 'SELF_HOSTED_OFFLINE_HD';
      const message =
        typeof bodyObj?.message === 'string' && bodyObj.message.trim().length > 0
          ? bodyObj.message.trim()
          : 'Live WebRTC video mirror requires a dedicated self-hosted GPU (16–24 GB VRAM). Falling back cleanly to RTX 3050 Ti offline HD mode.';

      this.emitToTryOnRoomOrClient(room, client, 'tryon:stream:error', {
        sessionId,
        code,
        message,
        fallbackMode,
        streamMaxSeconds: TRYON_STREAM_MAX_SECONDS,
      });

      return {
        ok: false,
        sessionId,
        room,
        event: 'tryon:stream:error',
        streamMaxSeconds: TRYON_STREAM_MAX_SECONDS,
        remainingSeconds,
        expiresAt: new Date(session.expiresAtMs).toISOString(),
        code,
        fallbackMode,
        error: message,
        timestamp: new Date().toISOString(),
      };
    }

    const answerPayload = {
      ...(bodyObj ?? {}),
      sessionId,
      streamMaxSeconds: TRYON_STREAM_MAX_SECONDS,
      remainingSeconds,
      expiresAt: new Date(session.expiresAtMs).toISOString(),
    };
    this.emitToTryOnRoomOrClient(room, client, 'tryon:stream:answer', answerPayload);

    return {
      ok: true,
      sessionId,
      room,
      event: 'tryon:stream:answer',
      streamMaxSeconds: TRYON_STREAM_MAX_SECONDS,
      remainingSeconds,
      startedAt: new Date(session.startedAtMs).toISOString(),
      expiresAt: new Date(session.expiresAtMs).toISOString(),
      answer: answerPayload,
      timestamp: new Date().toISOString(),
    };
  }

  @SubscribeMessage('tryon:stream:ice')
  async handleTryOnStreamIce(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: TryOnStreamIcePayload | undefined,
  ): Promise<TryOnStreamAck> {
    const sessionId =
      payload && typeof payload.sessionId === 'string' ? payload.sessionId.trim() : '';
    if (!sessionId || !VALID_TRYON_TARGET_ID_RE.test(sessionId)) {
      return this.buildStreamErrorAck(
        'A valid sessionId is required for ICE candidate signaling.',
        sessionId || undefined,
      );
    }

    const candidateParsed = TryOnStreamIceCandidateSchema.safeParse(payload?.candidate);
    if (!candidateParsed.success) {
      return this.buildStreamErrorAck(
        'Invalid WebRTC ICE candidate payload.',
        sessionId,
        'VALIDATION_ERROR',
      );
    }

    const auth = await this.resolveSocketAuth(client);
    if (!auth) {
      return this.buildStreamErrorAck(
        'FORBIDDEN: Unauthorized try-on stream signaling attempt.',
        sessionId,
        'FORBIDDEN',
      );
    }
    const ownership = await this.verifyTryOnStreamOwnership(sessionId, auth, false);
    if (!ownership.ok) {
      return this.buildStreamErrorAck(ownership.error, sessionId, 'FORBIDDEN');
    }

    const session = this.activeStreamSessions.get(sessionId);
    if (!session) {
      return this.buildStreamErrorAck(
        'No active try-on stream session found for ICE candidate relay.',
        sessionId,
        'STREAM_NOT_ACTIVE',
      );
    }

    const remainingSeconds = this.computeRemainingStreamSeconds(session);
    if (remainingSeconds <= 0) {
      this.expireStreamSession(sessionId);
      return this.buildStreamErrorAck(
        'Live Try-On stream reached the 40-second hard limit.',
        sessionId,
        'STREAM_EXPIRED',
      );
    }

    const room = `tryon:${sessionId}`;
    const iceEventPayload = {
      sessionId,
      candidate: candidateParsed.data,
      remainingSeconds,
      timestamp: new Date().toISOString(),
    };
    if (typeof client.to === 'function') {
      client.to(room).emit('tryon:stream:ice', iceEventPayload);
    }

    return {
      ok: true,
      sessionId,
      room,
      event: 'tryon:stream:ice',
      streamMaxSeconds: TRYON_STREAM_MAX_SECONDS,
      remainingSeconds,
      expiresAt: new Date(session.expiresAtMs).toISOString(),
      timestamp: iceEventPayload.timestamp,
    };
  }

  @SubscribeMessage('tryon:stream:hotswap')
  async handleTryOnStreamHotSwap(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: TryOnStreamHotSwap | undefined,
  ): Promise<TryOnStreamAck> {
    const parsed = TryOnStreamHotSwapSchema.safeParse(payload);
    if (!parsed.success || !VALID_TRYON_TARGET_ID_RE.test(parsed.data.sessionId)) {
      return this.buildStreamErrorAck(
        'Invalid garment hot-swap payload (sessionId and productId are required).',
        payload && typeof payload.sessionId === 'string' ? payload.sessionId : undefined,
        'VALIDATION_ERROR',
      );
    }

    const { sessionId } = parsed.data;
    const auth = await this.resolveSocketAuth(client);
    if (!auth) {
      return this.buildStreamErrorAck(
        'FORBIDDEN: Unauthorized try-on stream signaling attempt.',
        sessionId,
        'FORBIDDEN',
      );
    }
    const ownership = await this.verifyTryOnStreamOwnership(sessionId, auth, false);
    if (!ownership.ok) {
      return this.buildStreamErrorAck(ownership.error, sessionId, 'FORBIDDEN');
    }

    const session = this.activeStreamSessions.get(sessionId);
    if (!session) {
      return this.buildStreamErrorAck(
        'No active try-on stream session found for garment hot-swap.',
        sessionId,
        'STREAM_NOT_ACTIVE',
      );
    }

    const remainingSeconds = this.computeRemainingStreamSeconds(session);
    if (remainingSeconds <= 0) {
      this.expireStreamSession(sessionId);
      return this.buildStreamErrorAck(
        'Live Try-On stream reached the 40-second hard limit.',
        sessionId,
        'STREAM_EXPIRED',
      );
    }

    // Hot-swap updates garment in-flight WITHOUT extending the 40-second hard circuit breaker
    session.activeGarment = {
      productId: parsed.data.productId,
      variantId: parsed.data.variantId,
      garmentCategory: parsed.data.garmentCategory,
    };

    const room = `tryon:${sessionId}`;
    const hotSwapEvent = {
      ...parsed.data,
      room,
      streamMaxSeconds: TRYON_STREAM_MAX_SECONDS,
      remainingSeconds,
      expiresAt: new Date(session.expiresAtMs).toISOString(),
      timestamp: new Date().toISOString(),
    };
    this.emitToTryOnRoomOrClient(room, client, 'tryon:stream:hotswap', hotSwapEvent);

    return {
      ok: true,
      sessionId,
      room,
      event: 'tryon:stream:hotswap',
      streamMaxSeconds: TRYON_STREAM_MAX_SECONDS,
      remainingSeconds,
      startedAt: new Date(session.startedAtMs).toISOString(),
      expiresAt: hotSwapEvent.expiresAt,
      timestamp: hotSwapEvent.timestamp,
    };
  }

  @SubscribeMessage('tryon:stream:stop')
  async handleTryOnStreamStop(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: TryOnStreamStopPayload | undefined,
  ): Promise<TryOnStreamAck> {
    const sessionId =
      payload && typeof payload.sessionId === 'string' ? payload.sessionId.trim() : '';
    if (!sessionId || !VALID_TRYON_TARGET_ID_RE.test(sessionId)) {
      return this.buildStreamErrorAck(
        'A valid sessionId is required to stop a try-on stream.',
        sessionId || undefined,
      );
    }

    const auth = await this.resolveSocketAuth(client);
    if (!auth) {
      return this.buildStreamErrorAck(
        'FORBIDDEN: Unauthorized try-on stream signaling attempt.',
        sessionId,
        'FORBIDDEN',
      );
    }
    const ownership = await this.verifyTryOnStreamOwnership(sessionId, auth, false);
    if (!ownership.ok) {
      return this.buildStreamErrorAck(ownership.error, sessionId, 'FORBIDDEN');
    }

    const reason =
      payload && typeof payload.reason === 'string' && payload.reason.trim().length > 0
        ? payload.reason.trim()
        : 'USER_STOPPED';
    const room = `tryon:${sessionId}`;
    this.teardownStreamSession(sessionId, reason, true, client);

    return {
      ok: true,
      sessionId,
      room,
      event: 'tryon:stream:stopped',
      streamMaxSeconds: TRYON_STREAM_MAX_SECONDS,
      remainingSeconds: 0,
      timestamp: new Date().toISOString(),
    };
  }

  getActiveTryOnStreamSession(sessionId: string): ActiveTryOnStreamSession | undefined {
    return this.activeStreamSessions.get(sessionId);
  }

  protected buildStreamErrorAck(
    error: string,
    sessionId?: string,
    code?: string,
  ): TryOnStreamAck {
    return {
      ok: false,
      ...(sessionId ? { sessionId } : {}),
      streamMaxSeconds: TRYON_STREAM_MAX_SECONDS,
      ...(code ? { code } : {}),
      error,
      timestamp: new Date().toISOString(),
    };
  }

  protected computeRemainingStreamSeconds(session: ActiveTryOnStreamSession): number {
    return Math.max(0, Math.ceil((session.expiresAtMs - Date.now()) / 1000));
  }

  protected emitToTryOnRoomOrClient(
    room: string,
    client: Socket | undefined,
    event: string,
    data: Record<string, unknown>,
  ): void {
    if (this.server && typeof this.server.to === 'function') {
      this.server.to(room).emit(event, data);
      return;
    }
    if (client && typeof client.emit === 'function') {
      client.emit(event, data);
    }
  }

  protected ensureActiveStreamSession(params: {
    sessionId: string;
    room: string;
    ownerKey: string;
    client: Socket;
    maxDurationMs: number;
    activeGarment?: {
      productId?: string;
      variantId?: string;
      garmentCategory?: string;
    };
  }): ActiveTryOnStreamSession {
    const existing = this.activeStreamSessions.get(params.sessionId);
    if (existing) {
      if (params.activeGarment?.productId) {
        existing.activeGarment = {
          ...existing.activeGarment,
          ...params.activeGarment,
        };
      }
      return existing;
    }

    const hardCappedMs = Math.min(
      Math.max(1_000, params.maxDurationMs),
      TRYON_STREAM_HARD_CAP_MS,
    );
    const startedAtMs = Date.now();
    const expiresAtMs = startedAtMs + hardCappedMs;

    const expiryTimer = setTimeout(() => {
      this.expireStreamSession(params.sessionId);
    }, hardCappedMs);

    const session: ActiveTryOnStreamSession = {
      sessionId: params.sessionId,
      room: params.room,
      ownerKey: params.ownerKey,
      socketId: params.client.id,
      client: params.client,
      startedAtMs,
      expiresAtMs,
      maxDurationMs: hardCappedMs,
      activeGarment: params.activeGarment,
      expiryTimer,
    };

    this.activeStreamSessions.set(params.sessionId, session);
    const socketSet = this.socketStreamSessions.get(params.client.id) ?? new Set<string>();
    socketSet.add(params.sessionId);
    this.socketStreamSessions.set(params.client.id, socketSet);
    return session;
  }

  protected expireStreamSession(sessionId: string): void {
    const session = this.activeStreamSessions.get(sessionId);
    if (!session) {
      return;
    }
    clearTimeout(session.expiryTimer);
    this.activeStreamSessions.delete(sessionId);
    const socketSet = this.socketStreamSessions.get(session.socketId);
    if (socketSet) {
      socketSet.delete(sessionId);
      if (socketSet.size === 0) {
        this.socketStreamSessions.delete(session.socketId);
      }
    }

    const expiredPayload = {
      sessionId,
      room: session.room,
      reason: 'MAX_STREAM_DURATION_EXCEEDED',
      maxStreamSeconds: TRYON_STREAM_MAX_SECONDS,
      startedAt: new Date(session.startedAtMs).toISOString(),
      expiredAt: new Date().toISOString(),
    };

    this.emitToTryOnRoomOrClient(
      session.room,
      session.client,
      'tryon:stream:expired',
      expiredPayload,
    );

    this.logger.info(
      {
        sessionId,
        room: session.room,
        namespace: this.namespaceLabel,
        maxStreamSeconds: TRYON_STREAM_MAX_SECONDS,
      },
      'Try-On WebRTC stream automatically expired by 40s server circuit breaker',
    );
  }

  protected teardownStreamSession(
    sessionId: string,
    reason: string,
    emitStoppedEvent: boolean,
    fallbackClient?: Socket,
  ): void {
    const session = this.activeStreamSessions.get(sessionId);
    if (session) {
      clearTimeout(session.expiryTimer);
      this.activeStreamSessions.delete(sessionId);
      const socketSet = this.socketStreamSessions.get(session.socketId);
      if (socketSet) {
        socketSet.delete(sessionId);
        if (socketSet.size === 0) {
          this.socketStreamSessions.delete(session.socketId);
        }
      }
      if (emitStoppedEvent) {
        this.emitToTryOnRoomOrClient(
          session.room,
          fallbackClient ?? session.client,
          'tryon:stream:stopped',
          {
            sessionId,
            room: session.room,
            reason,
            stoppedAt: new Date().toISOString(),
          },
        );
      }
      return;
    }

    if (emitStoppedEvent && fallbackClient) {
      this.emitToTryOnRoomOrClient(
        `tryon:${sessionId}`,
        fallbackClient,
        'tryon:stream:stopped',
        {
          sessionId,
          room: `tryon:${sessionId}`,
          reason,
          stoppedAt: new Date().toISOString(),
        },
      );
    }
  }

  protected clearAllActiveStreamSessions(reason: string): void {
    for (const sessionId of Array.from(this.activeStreamSessions.keys())) {
      this.teardownStreamSession(sessionId, reason, false);
    }
    this.socketStreamSessions.clear();
  }

  protected async verifyTryOnStreamOwnership(
    sessionId: string,
    auth: RealtimeSocketAuthContext,
    allowNewSession: boolean,
  ): Promise<{ ok: true; ownerKey: string } | { ok: false; error: string }> {
    const callerOwnerKey = resolveStreamOwnerKey(auth);
    if (!auth.isAuthenticated || !callerOwnerKey) {
      return {
        ok: false,
        error: 'FORBIDDEN: Unauthorized try-on stream signaling attempt.',
      };
    }

    const existing = this.activeStreamSessions.get(sessionId);
    if (existing) {
      if (
        isTryOnAdminUser(auth.user) ||
        timingSafeOwnerMatch(existing.ownerKey, callerOwnerKey)
      ) {
        return { ok: true, ownerKey: existing.ownerKey };
      }
      return {
        ok: false,
        error: 'FORBIDDEN: Unauthorized cross-session try-on stream access.',
      };
    }

    const callerHeaders: Record<string, string | undefined> = {
      ...(auth.user ? { 'x-user-id': auth.user.sub } : {}),
      ...(isTryOnAdminUser(auth.user) && auth.user
        ? { 'x-actor-roles': auth.user.roles.join(',') }
        : {}),
      ...(auth.guestSessionId ? { 'x-guest-session-id': auth.guestSessionId } : {}),
      'x-internal-secret': this.config.internalServiceSecret,
      'x-client-ip': auth.clientIp,
    };

    const sessionRes = await this.proxy.request({
      method: 'GET',
      url: `${this.config.aiTryonServiceUrl}/v1/tryon/sessions/${encodeURIComponent(sessionId)}`,
      timeoutMs: UPSTREAM_AUTHZ_TIMEOUT_MS,
      extraHeaders: callerHeaders,
    });

    if (sessionRes.ok) {
      const sessionObj = extractUpstreamDataObject(sessionRes.body);
      if (isAuthorizedForTryOnResource(sessionObj, auth, sessionId)) {
        return { ok: true, ownerKey: callerOwnerKey };
      }
      return {
        ok: false,
        error: 'FORBIDDEN: Unauthorized cross-user try-on stream access.',
      };
    }

    if (sessionRes.status === 401 || sessionRes.status === 403) {
      return {
        ok: false,
        error: 'FORBIDDEN: Unauthorized try-on stream session.',
      };
    }

    // FAIL-CLOSED: never allow stream ownership checks to fall open on upstream 5xx/timeout/errors.
    if (sessionRes.status !== 404) {
      return {
        ok: false,
        error:
          'FORBIDDEN: Try-on stream session ownership verification failed upstream (fail-closed).',
      };
    }

    const jobRes = await this.proxy.request({
      method: 'GET',
      url: `${this.config.aiTryonServiceUrl}/v1/tryon/jobs/${encodeURIComponent(sessionId)}`,
      timeoutMs: UPSTREAM_AUTHZ_TIMEOUT_MS,
      extraHeaders: callerHeaders,
    });
    if (jobRes.ok) {
      const jobObj = extractUpstreamDataObject(jobRes.body);
      if (isAuthorizedForTryOnResource(jobObj, auth, sessionId)) {
        return { ok: true, ownerKey: callerOwnerKey };
      }
      return {
        ok: false,
        error: 'FORBIDDEN: Unauthorized cross-user try-on stream job access.',
      };
    }
    if (jobRes.status === 401 || jobRes.status === 403) {
      return {
        ok: false,
        error: 'FORBIDDEN: Unauthorized try-on stream job.',
      };
    }
    if (jobRes.status === 404 && allowNewSession) {
      return { ok: true, ownerKey: callerOwnerKey };
    }

    return {
      ok: false,
      error:
        jobRes.status === 404
          ? 'FORBIDDEN: Try-on stream session does not exist or is not owned by caller.'
          : 'FORBIDDEN: Try-on stream job ownership verification failed upstream (fail-closed).',
    };
  }

  @SubscribeMessage('order:subscribe')
  async handleOrderSubscribe(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: OrderSubscribePayload | string | undefined,
  ): Promise<RoomSubscriptionResult> {
    const targetId = extractTargetId(payload, ['orderCode', 'orderId']);

    if (!targetId || targetId.length > 128) {
      return {
        ok: false,
        channel: 'order',
        error: 'A valid orderId or orderCode is required to subscribe to order updates.',
        timestamp: new Date().toISOString(),
      };
    }

    const auth = await this.resolveSocketAuth(client);
    const orderGuestSessionId = extractOrderGuestSessionCandidate(
      client,
      payload,
      auth?.guestSessionId,
      this.config.guestOrderTokenSecret?.trim() || this.config.internalServiceSecret,
    );
    const hasValidGuestSession =
      typeof orderGuestSessionId === 'string' && orderGuestSessionId.length >= 8;
    if (!auth || (!auth.isAuthenticated && !hasValidGuestSession)) {
      this.logger.warn(
        { socketId: client.id, namespace: this.namespaceLabel, targetId },
        'Blocked unauthenticated order:subscribe attempt',
      );
      return {
        ok: false,
        channel: 'order',
        targetId,
        error: 'FORBIDDEN: Unauthorized order subscription.',
        timestamp: new Date().toISOString(),
      };
    }

    const orderAuth: RealtimeSocketAuthContext = orderGuestSessionId
      ? { ...auth, guestSessionId: orderGuestSessionId }
      : auth;

    const altTargetId =
      payload && typeof payload === 'object'
        ? extractTargetId(payload, ['orderId', 'orderCode'])
        : '';
    const order = await this.fetchOrderForAuthorization(
      targetId,
      altTargetId && altTargetId !== targetId && altTargetId.length <= 128
        ? altTargetId
        : undefined,
    );

    if (!order || !this.isAuthorizedForOrder(order, orderAuth)) {
      this.logger.warn(
        {
          socketId: client.id,
          namespace: this.namespaceLabel,
          targetId,
          userId: auth.user?.sub ?? null,
          hasGuestSession: Boolean(auth.guestSessionId),
        },
        'Blocked unauthorized order:subscribe attempt',
      );
      return {
        ok: false,
        channel: 'order',
        targetId,
        error: 'FORBIDDEN: Unauthorized order subscription.',
        timestamp: new Date().toISOString(),
      };
    }

    const verifiedOrderCode =
      typeof order.orderCode === 'string' && order.orderCode.trim().length > 0
        ? order.orderCode.trim()
        : targetId;
    const verifiedOrderId =
      typeof order.id === 'string' && order.id.trim().length > 0
        ? order.id.trim()
        : null;

    const verifiedKeys = Array.from(
      new Set([verifiedOrderCode, ...(verifiedOrderId ? [verifiedOrderId] : [])]),
    );
    const primaryRoom = `order:${verifiedOrderCode}`;
    for (const key of verifiedKeys) {
      await client.join(`order:${key}`);
    }

    const seenReplay = new Set<string>();
    let replayedCount = 0;
    for (const key of verifiedKeys) {
      const buffered = await this.readOrderReplayEvents(key);
      for (const item of buffered) {
        const dedupeKey = `${item.event}:${item.recordedAtMs}`;
        if (seenReplay.has(dedupeKey)) {
          continue;
        }
        seenReplay.add(dedupeKey);
        client.emit(item.event, item.data);
        replayedCount += 1;
      }
    }

    this.logger.info(
      {
        socketId: client.id,
        namespace: this.namespaceLabel,
        room: primaryRoom,
        userId: auth.user?.sub ?? null,
        replayedCount,
      },
      'Client joined Order realtime room',
    );

    return {
      ok: true,
      channel: 'order',
      room: primaryRoom,
      targetId: verifiedOrderCode,
      replayedCount,
      timestamp: new Date().toISOString(),
    };
  }

  private async fetchOrderForAuthorization(
    primaryId: string,
    fallbackId?: string,
  ): Promise<Record<string, unknown> | null> {
    const candidates = fallbackId ? [primaryId, fallbackId] : [primaryId];
    for (const candidate of candidates) {
      const res = await Promise.resolve(
        this.proxy.request({
          method: 'GET',
          url: `${this.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(candidate)}`,
          timeoutMs: UPSTREAM_AUTHZ_TIMEOUT_MS,
          extraHeaders: {
            'x-internal-secret': this.config.internalServiceSecret,
          },
        }),
      ).catch(() => null);
      if (res?.ok) {
        const orderObj = extractUpstreamDataObject(res.body);
        if (orderObj && (typeof orderObj.id === 'string' || typeof orderObj.orderCode === 'string')) {
          return orderObj;
        }
      }
      if (res?.status !== 404) {
        return null;
      }
    }
    return null;
  }

  private isAuthorizedForOrder(
    order: Record<string, unknown>,
    auth: RealtimeSocketAuthContext,
  ): boolean {
    if (auth.isAuthenticated && auth.user) {
      if (isOrderAdminOrStaff(auth.user)) {
        return true;
      }

      const orderUserId =
        typeof order.userId === 'string' && order.userId.trim().length > 0
          ? order.userId.trim()
          : null;

      if (orderUserId) {
        return auth.user.sub.toLowerCase() === orderUserId.toLowerCase();
      }

      return false;
    }

    const socketGuestId =
      typeof auth.guestSessionId === 'string' ? auth.guestSessionId.trim() : '';
    const rawOrderGuestId = order.guestSessionId ?? order.guest_session_id;
    const orderGuestId =
      typeof rawOrderGuestId === 'string' ? rawOrderGuestId.trim() : '';
    const rawOrderUserId = order.userId ?? order.user_id;
    const orderUserId =
      typeof rawOrderUserId === 'string' ? rawOrderUserId.trim() : '';

    if (
      !orderUserId &&
      socketGuestId.length >= 8 &&
      orderGuestId.length >= 8 &&
      timingSafeOwnerMatch(socketGuestId, orderGuestId)
    ) {
      return true;
    }

    return false;
  }

  private async verifyTryOnOwnership(
    targetId: string,
    auth: RealtimeSocketAuthContext,
  ): Promise<boolean> {
    if (!auth.isAuthenticated || !auth.user?.sub) {
      return false;
    }

    const callerHeaders: Record<string, string | undefined> = {
      ...(auth.user ? { 'x-user-id': auth.user.sub } : {}),
      ...(isTryOnAdminUser(auth.user) && auth.user
        ? { 'x-actor-roles': auth.user.roles.join(',') }
        : {}),
      ...(auth.guestSessionId ? { 'x-guest-session-id': auth.guestSessionId } : {}),
      'x-client-ip': auth.clientIp,
    };

    const sessionRes = await this.proxy.request({
      method: 'GET',
      url: `${this.config.aiTryonServiceUrl}/v1/tryon/sessions/${encodeURIComponent(targetId)}`,
      timeoutMs: UPSTREAM_AUTHZ_TIMEOUT_MS,
      extraHeaders: callerHeaders,
    });

    if (sessionRes.ok) {
      const sessionObj = extractUpstreamDataObject(sessionRes.body);
      return isAuthorizedForTryOnResource(sessionObj, auth, targetId);
    }
    if (sessionRes.status === 403 || sessionRes.status === 401) {
      return false;
    }

    if (sessionRes.status === 404) {
      const jobRes = await this.proxy.request({
        method: 'GET',
        url: `${this.config.aiTryonServiceUrl}/v1/tryon/jobs/${encodeURIComponent(targetId)}`,
        timeoutMs: UPSTREAM_AUTHZ_TIMEOUT_MS,
        extraHeaders: callerHeaders,
      });
      if (!jobRes.ok) {
        return false;
      }
      const jobObj = extractUpstreamDataObject(jobRes.body);
      return isAuthorizedForTryOnResource(jobObj, auth, targetId);
    }

    return false;
  }

  emitTryOnEvent(
    sessionId: string,
    event: TryOnRealtimeEventName,
    data: Record<string, unknown>,
  ): void {
    if (!this.server) {
      return;
    }
    const room = `tryon:${sessionId}`;
    this.server.to(room).emit(event, data);
  }

  /**
   * Emits `model-styling:combo-updated` directly to the authenticated customer's
   * `user:<userId>` room across `/realtime` and `/` namespaces.
   * Deliberately NOT written into `atelier:ws:replay:*` buffers.
   */
  emitModelStylingComboUpdated(
    userId: string,
    payload: ModelStylingComboUpdatedEvent,
  ): void {
    const trimmedUserId = userId.trim();
    if (!this.server || !trimmedUserId) {
      return;
    }
    const room = getUserRealtimeRoom(trimmedUserId);
    const sanitized = sanitizePublicModelStylingPayload({
      ...payload,
      event: ModelStylingSocketEvents.COMBO_UPDATED,
    });
    this.server.to(room).emit(ModelStylingSocketEvents.COMBO_UPDATED, sanitized);
  }

  emitOrderEvent(
    keys: string[],
    event: OrderRealtimeEventName,
    data: Record<string, unknown>,
  ): void {
    if (!this.server) {
      return;
    }
    const uniqueRooms = Array.from(
      new Set(keys.filter((k) => k.trim().length > 0).map((k) => `order:${k.trim()}`)),
    );
    if (uniqueRooms.length === 0) {
      return;
    }
    let broadcaster = this.server.to(uniqueRooms[0]);
    for (let i = 1; i < uniqueRooms.length; i += 1) {
      broadcaster = broadcaster.to(uniqueRooms[i]);
    }
    broadcaster.emit(event, data);
  }

  // ============================================================================
  // Stage 9A + P2.7: Chatbot Session Rooms (`chat:<sessionId>` & `admin:chat-queue`)
  // and 8 Realtime Events (`chat:subscribe`, `chat:message`, `chat:typing`,
  // `chat:handover:requested`, `chat:handover:taken`, `chat:handover:released`,
  // `chat:session:closed`, `chat:sla:warning` [admin-queue-only])
  // ============================================================================

  @SubscribeMessage(CHAT_SOCKET_EVENTS.SUBSCRIBE)
  async handleChatSubscribe(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: ChatSubscribePayload | string | undefined,
  ): Promise<RoomSubscriptionResult> {
    let sessionId = '';
    let requestedAdminQueue = false;
    let payloadGuestSessionId: string | null = null;

    if (typeof payload === 'string') {
      const trimmed = payload.trim();
      if (trimmed === CHAT_ADMIN_QUEUE_ROOM) {
        requestedAdminQueue = true;
      } else if (trimmed.startsWith('chat:')) {
        sessionId = trimmed.slice(5).trim();
      } else {
        sessionId = trimmed;
      }
    } else if (payload && typeof payload === 'object') {
      const roomRaw = typeof payload.room === 'string' ? payload.room.trim() : '';
      if (
        roomRaw === CHAT_ADMIN_QUEUE_ROOM ||
        payload.adminQueue === true ||
        payload.joinAdminQueue === true
      ) {
        requestedAdminQueue = true;
      }
      if (typeof payload.sessionId === 'string' && payload.sessionId.trim().length > 0) {
        sessionId = payload.sessionId.trim();
      } else if (roomRaw.startsWith('chat:')) {
        sessionId = roomRaw.slice(5).trim();
      }
      const signingSecret =
        this.config.guestOrderTokenSecret?.trim() || this.config.internalServiceSecret;
      payloadGuestSessionId = verifySignedRealtimeGuestCookie(
        payload.guestSessionId,
        signingSecret,
      );
    }

    if (!requestedAdminQueue && (!sessionId || !VALID_TRYON_TARGET_ID_RE.test(sessionId))) {
      return {
        ok: false,
        channel: 'chat',
        error:
          'A valid sessionId or admin:chat-queue target is required for chat:subscribe.',
        timestamp: new Date().toISOString(),
      };
    }

    if (sessionId && !VALID_TRYON_TARGET_ID_RE.test(sessionId)) {
      return {
        ok: false,
        channel: 'chat',
        targetId: sessionId,
        error: 'Invalid chat sessionId format.',
        timestamp: new Date().toISOString(),
      };
    }

    const baseAuth = await this.resolveSocketAuth(client);
    if (!baseAuth) {
      return {
        ok: false,
        channel: 'chat',
        ...(sessionId ? { targetId: sessionId } : {}),
        error: 'FORBIDDEN: Revoked or expired socket authentication.',
        timestamp: new Date().toISOString(),
      };
    }
    // Reject spoofed guestSessionId mismatch when handshake already bound a guest session
    if (
      !baseAuth.user &&
      baseAuth.guestSessionId &&
      payloadGuestSessionId &&
      !timingSafeOwnerMatch(baseAuth.guestSessionId, payloadGuestSessionId)
    ) {
      return {
        ok: false,
        channel: 'chat',
        ...(sessionId ? { targetId: sessionId } : {}),
        error: 'FORBIDDEN: Mismatched guestSessionId for chat subscription.',
        timestamp: new Date().toISOString(),
      };
    }

    const effectiveGuestSessionId = baseAuth.guestSessionId ?? payloadGuestSessionId;
    const effectiveAuth: RealtimeSocketAuthContext = {
      ...baseAuth,
      guestSessionId: effectiveGuestSessionId,
      isAuthenticated: Boolean(baseAuth.user),
    };

    const joinedRooms: string[] = [];
    let replayedCount = 0;

    if (requestedAdminQueue) {
      if (!isChatAdminUser(effectiveAuth.user)) {
        this.logger.warn(
          {
            socketId: client.id,
            namespace: this.namespaceLabel,
            userId: effectiveAuth.user?.sub ?? null,
            roles: effectiveAuth.user?.roles ?? [],
          },
          'Blocked unauthorized admin:chat-queue subscription attempt',
        );
        return {
          ok: false,
          channel: 'chat',
          room: CHAT_ADMIN_QUEUE_ROOM,
          error:
            'FORBIDDEN: Only authorized Admin users with chatbot.session.read or chatbot.session.handover may subscribe to admin:chat-queue.',
          timestamp: new Date().toISOString(),
        };
      }

      const restrictToStorefront = isOrderStaffStorefrontOnly(effectiveAuth.user);
      await client.join(CHAT_ADMIN_QUEUE_ROOM);
      joinedRooms.push(CHAT_ADMIN_QUEUE_ROOM);
      if (!restrictToStorefront) {
        // Privileged admin roles (SUPER_ADMIN, CATALOG_AI_OPERATOR, WAREHOUSE_MANAGER) also join
        // the privileged admin queue room for ADMIN_MCP & PARTNER live broadcasts while ORDER_STAFF
        // stays strictly isolated to STOREFRONT queue events.
        await client.join(CHAT_ADMIN_QUEUE_PRIVILEGED_ROOM);
      }

      const queueBuffered = await this.readAdminChatQueueReplayEvents();
      for (const item of queueBuffered) {
        const itemChannel = String(item.data.channel ?? ChatChannel.STOREFRONT)
          .trim()
          .toUpperCase();
        if (restrictToStorefront && itemChannel !== ChatChannel.STOREFRONT) {
          continue;
        }
        client.emit(item.event, item.data);
        replayedCount += 1;
      }
    }

    if (sessionId) {
      const hasCustomerOrAdminAuth = Boolean(effectiveAuth.isAuthenticated && effectiveAuth.user);
      const hasGuestChatIdentity = Boolean(effectiveAuth.guestSessionId);
      if (!hasCustomerOrAdminAuth && !hasGuestChatIdentity) {
        this.logger.warn(
          { socketId: client.id, namespace: this.namespaceLabel, sessionId },
          'Blocked unauthenticated chat:subscribe attempt',
        );
        return {
          ok: false,
          channel: 'chat',
          targetId: sessionId,
          error: 'AUTH_REQUIRED_FOR_SERVICE: Authentication or guestSessionId required for chat room.',
          timestamp: new Date().toISOString(),
        };
      }

      const accessCheck = await this.verifyChatSessionAccess(sessionId, effectiveAuth);
      if (!accessCheck.authorized) {
        this.logger.warn(
          {
            socketId: client.id,
            namespace: this.namespaceLabel,
            sessionId,
            userId: effectiveAuth.user?.sub ?? null,
            hasGuestSession: Boolean(effectiveAuth.guestSessionId),
            channel: accessCheck.channel ?? null,
          },
          'Blocked unauthorized chat:subscribe attempt',
        );
        return {
          ok: false,
          channel: 'chat',
          targetId: sessionId,
          error: accessCheck.error ?? 'FORBIDDEN: Unauthorized chat room subscription.',
          timestamp: new Date().toISOString(),
        };
      }

      const room = getChatSessionRoom(sessionId);
      await client.join(room);
      joinedRooms.push(room);

      const socketData = client.data as Record<string, unknown>;
      const authorizedRooms =
        socketData.authorizedChatRooms instanceof Set
          ? (socketData.authorizedChatRooms as Set<string>)
          : new Set<string>();
      authorizedRooms.add(room);
      socketData.authorizedChatRooms = authorizedRooms;
      if (effectiveGuestSessionId && !socketData.guestSessionId) {
        socketData.guestSessionId = effectiveGuestSessionId;
      }

      const sessionBuffered = await this.readChatReplayEvents(sessionId);
      const isSubscriberChatAdmin = isChatAdminUser(effectiveAuth.user);
      for (const item of sessionBuffered) {
        // Zero-Trust defense-in-depth: internal SLA warnings, INTERNAL_WHISPER,
        // SESSION_UNREAD_UPDATED, and SESSION_RESOLVED must NEVER leak to customer session rooms
        if (isAdminOnlyChatSocketEvent(item.event)) {
          continue;
        }
        if (!isSubscriberChatAdmin && isInternalWhisperChatPayload(item.event, item.data)) {
          continue;
        }
        client.emit(
          item.event,
          sanitizeSharedChatRealtimePayload(sessionId, item.data, {
            stripInternalNote: !isSubscriberChatAdmin,
            stripAdminInboxMetadata: !isSubscriberChatAdmin,
            stripRagCitations: !isSubscriberChatAdmin,
          }),
        );
        replayedCount += 1;
      }
    }

    const primaryRoom = joinedRooms[joinedRooms.length - 1] ?? CHAT_ADMIN_QUEUE_ROOM;
    this.logger.info(
      {
        socketId: client.id,
        namespace: this.namespaceLabel,
        rooms: joinedRooms,
        userId: effectiveAuth.user?.sub ?? null,
        replayedCount,
      },
      'Client subscribed to Chatbot realtime room(s)',
    );

    return {
      ok: true,
      channel: 'chat',
      room: primaryRoom,
      rooms: joinedRooms,
      targetId: sessionId || CHAT_ADMIN_QUEUE_ROOM,
      replayedCount,
      timestamp: new Date().toISOString(),
    };
  }

  @SubscribeMessage(CHAT_SOCKET_EVENTS.TYPING)
  async handleChatTyping(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: ChatTypingEventPayload | undefined,
  ): Promise<ChatTypingAck> {
    const parsed = ChatTypingEventPayloadSchema.safeParse(payload);
    if (!parsed.success || !VALID_TRYON_TARGET_ID_RE.test(parsed.data.sessionId)) {
      return {
        ok: false,
        event: CHAT_SOCKET_EVENTS.TYPING,
        error: 'Invalid chat:typing payload (sessionId and boolean isTyping are required).',
        timestamp: new Date().toISOString(),
      };
    }

    const sessionId = parsed.data.sessionId.trim();
    const room = getChatSessionRoom(sessionId);
    const baseAuth = await this.resolveSocketAuth(client);
    if (!baseAuth) {
      return {
        ok: false,
        event: CHAT_SOCKET_EVENTS.TYPING,
        sessionId,
        error: 'FORBIDDEN: Revoked or expired socket authentication.',
        timestamp: new Date().toISOString(),
      };
    }
    const socketData = client.data as Record<string, unknown>;
    const authorizedRooms =
      socketData.authorizedChatRooms instanceof Set
        ? (socketData.authorizedChatRooms as Set<string>)
        : null;
    const effectiveAuth: RealtimeSocketAuthContext = {
      ...baseAuth,
      guestSessionId:
        baseAuth.guestSessionId ??
        normalizeGuestSessionId(socketData.guestSessionId),
      isAuthenticated: Boolean(baseAuth.user),
    };

    if (!authorizedRooms?.has(room)) {
      const accessCheck = await this.verifyChatSessionAccess(sessionId, effectiveAuth);
      if (!accessCheck.authorized) {
        return {
          ok: false,
          event: CHAT_SOCKET_EVENTS.TYPING,
          sessionId,
          error: 'FORBIDDEN: Unauthorized chat:typing event.',
          timestamp: new Date().toISOString(),
        };
      }
      const nextSet = authorizedRooms ?? new Set<string>();
      nextSet.add(room);
      socketData.authorizedChatRooms = nextSet;
    }

    if (
      isChatAdminUser(effectiveAuth.user) &&
      !effectiveAuth.user!.roles.includes(Role.SUPER_ADMIN) &&
      !(
        Array.isArray(effectiveAuth.user!.permissions) &&
        effectiveAuth.user!.permissions.includes(Permission.CHATBOT_SESSION_HANDOVER)
      )
    ) {
      return {
        ok: false,
        event: CHAT_SOCKET_EVENTS.TYPING,
        sessionId,
        error:
          'FORBIDDEN: Read-only admin role (missing chatbot.session.handover) cannot emit chat:typing.',
        timestamp: new Date().toISOString(),
      };
    }

    const senderType = isChatAdminUser(effectiveAuth.user)
      ? ChatSenderType.HUMAN_AGENT
      : ChatSenderType.USER;
    const timestamp = new Date().toISOString();
    const typingPayload: Record<string, unknown> = {
      event: CHAT_SOCKET_EVENTS.TYPING,
      sessionId,
      senderType,
      senderId: effectiveAuth.user?.sub ?? effectiveAuth.guestSessionId ?? null,
      senderName:
        parsed.data.senderName ??
        (isChatAdminUser(effectiveAuth.user)
          ? effectiveAuth.user?.email ?? 'Nhân viên tư vấn'
          : 'Khách hàng'),
      isTyping: parsed.data.isTyping,
      timestamp,
    };

    if (typeof client.to === 'function') {
      client.to(room).emit(CHAT_SOCKET_EVENTS.TYPING, typingPayload);
    } else if (this.server && typeof this.server.to === 'function') {
      this.server.to(room).emit(CHAT_SOCKET_EVENTS.TYPING, typingPayload);
    }

    return {
      ok: true,
      event: CHAT_SOCKET_EVENTS.TYPING,
      sessionId,
      room,
      timestamp,
    };
  }

  protected async verifyChatSessionAccess(
    sessionId: string,
    auth: RealtimeSocketAuthContext,
  ): Promise<{ authorized: boolean; channel?: string; error?: string }> {
    if (!auth.isAuthenticated && !auth.guestSessionId) {
      return {
        authorized: false,
        error: 'FORBIDDEN: Unauthenticated chat subscription.',
      };
    }

    const params = new URLSearchParams();
    if (auth.user?.sub) {
      params.set('userId', auth.user.sub);
    }
    if (auth.guestSessionId) {
      params.set('guestSessionId', auth.guestSessionId);
    }
    if (auth.user?.supplierId) {
      params.set('supplierId', auth.user.supplierId);
    }
    const qs = params.toString();

    const res = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.mcpCopilotUrl}/internal/chatbot/sessions/${encodeURIComponent(sessionId)}/access-check${qs ? `?${qs}` : ''}`,
      timeoutMs: UPSTREAM_AUTHZ_TIMEOUT_MS,
      extraHeaders: {
        'x-internal-secret': this.config.internalServiceSecret,
        ...(auth.user ? { 'x-user-id': auth.user.sub } : {}),
        ...(auth.user ? { 'x-actor-roles': auth.user.roles.join(',') } : {}),
        ...(auth.user?.supplierId ? { 'x-supplier-id': auth.user.supplierId } : {}),
        ...(auth.guestSessionId ? { 'x-guest-session-id': auth.guestSessionId } : {}),
        'x-client-ip': auth.clientIp,
      },
    });

    if (!res || !res.ok) {
      return {
        authorized: false,
        error:
          res?.status === 404
            ? 'NOT_FOUND: Chat session not found.'
            : 'FORBIDDEN: Unauthorized chat room subscription.',
      };
    }

    const accessObj = extractUpstreamDataObject(res.body) as ChatSessionAccessRecord | null;
    const channel =
      typeof accessObj?.channel === 'string'
        ? accessObj.channel.trim().toUpperCase()
        : undefined;

    if (!isAuthorizedForChatSession(accessObj, auth)) {
      return {
        authorized: false,
        channel,
        error: 'FORBIDDEN: Unauthorized chat room subscription.',
      };
    }

    return { authorized: true, channel };
  }

  emitChatEvent(
    sessionId: string,
    event: ChatRealtimeEventName,
    data: Record<string, unknown>,
    options?: { notifyAdminQueue?: boolean; broadcastToSessionRoom?: boolean },
  ): void {
    if (!this.server) {
      return;
    }
    const trimmedSessionId = sessionId.trim();
    if (isTransientChatRealtimeEvent(event)) {
      // `chat:stream` token chunks: customer session room only (never admin queues).
      this.server.to(getChatSessionRoom(trimmedSessionId)).emit(event, data);
      return;
    }
    const isWhisper = isInternalWhisperChatPayload(event, data);
    const isAdminOnly = isAdminOnlyChatSocketEvent(event);
    const isAdminOnlyEvent =
      isWhisper || isAdminOnly || options?.broadcastToSessionRoom === false;
    const shouldNotifyAdminQueue =
      isWhisper || isAdminOnly || options?.notifyAdminQueue === true;
    const normalizedChannel = String(data.channel ?? ChatChannel.STOREFRONT)
      .trim()
      .toUpperCase();
    const targetAdminQueueRoom =
      normalizedChannel === ChatChannel.STOREFRONT
        ? CHAT_ADMIN_QUEUE_ROOM
        : CHAT_ADMIN_QUEUE_PRIVILEGED_ROOM;

    const safeAdminQueueData = sanitizeSharedChatRealtimePayload(trimmedSessionId, data);

    if (isAdminOnlyEvent) {
      if (shouldNotifyAdminQueue) {
        const targetedAssignedAgentId =
          event === CHAT_SOCKET_EVENTS.SESSION_AUTO_ASSIGNED
            ? extractAssignedAgentIdForRealtimeTarget(safeAdminQueueData)
            : null;
        if (targetedAssignedAgentId) {
          this.server
            .to(targetAdminQueueRoom)
            .to(getAdminUserRealtimeRoom(targetedAssignedAgentId))
            .emit(event, safeAdminQueueData);
        } else {
          this.server.to(targetAdminQueueRoom).emit(event, safeAdminQueueData);
        }
      }
      return;
    }

    const safeSessionRoomData = sanitizeSharedChatRealtimePayload(trimmedSessionId, data, {
      stripInternalNote: true,
      stripAdminInboxMetadata: true,
      stripRagCitations: true,
    });
    const sessionRoom = getChatSessionRoom(trimmedSessionId);
    if (shouldNotifyAdminQueue) {
      if (hasAdminInboxRealtimeMetadata(data) || hasRagCitationsRealtimeMetadata(data)) {
        this.server.to(sessionRoom).emit(event, safeSessionRoomData);
        this.server.to(targetAdminQueueRoom).emit(event, safeAdminQueueData);
        return;
      }
      this.server.to(sessionRoom).to(targetAdminQueueRoom).emit(event, safeSessionRoomData);
      return;
    }
    this.server.to(sessionRoom).emit(event, safeSessionRoomData);
  }

  /**
   * Role-Isolated Internal Whisper Socket.io Emitter (`chat:internal_whisper`):
   * - Emits full role-projected `actorPayload` ONLY to the requesting actor's authenticated
   *   admin socket room (`admin:user:<actorId>`).
   * - Emits a staff-safe, PII-redacted / metadata-only notification to `admin:chat-queue`
   *   (STOREFRONT) or `admin:chat-queue:privileged` (non-STOREFRONT) so `SUPER_ADMIN`'s
   *   unmasked PII NEVER leaks to an `ORDER_STAFF` socket.
   * - NEVER emits to the customer room `chat:<sessionId>` under any circumstances!
   */
  emitAdminInternalWhisper(
    actorId: string,
    sessionId: string,
    actorPayload: Record<string, unknown>,
    staffSafeNotification?: Record<string, unknown> | null,
    options?: { channel?: string; notifyAdminQueue?: boolean },
  ): { actorRoom: string | null; adminQueueRoom: string | null } {
    if (!this.server) {
      return { actorRoom: null, adminQueueRoom: null };
    }

    const trimmedActorId = actorId.trim();
    const trimmedSessionId = sessionId.trim();
    if (!trimmedSessionId) {
      return { actorRoom: null, adminQueueRoom: null };
    }

    const eventName = CHAT_SOCKET_EVENTS.INTERNAL_WHISPER;
    const normalizedChannel = String(
      options?.channel ??
        actorPayload.channel ??
        staffSafeNotification?.channel ??
        ChatChannel.STOREFRONT,
    )
      .trim()
      .toUpperCase();

    let actorRoom: string | null = null;
    if (trimmedActorId) {
      actorRoom = getAdminUserRealtimeRoom(trimmedActorId);
      const cleanedActorPayload = stripWhisperRawStorageKeys({
        ...actorPayload,
        event: eventName,
        sessionId: trimmedSessionId,
        channel: normalizedChannel,
        visibility: ChatMessageVisibility.INTERNAL_WHISPER,
        actorId: trimmedActorId,
      }) as Record<string, unknown>;
      this.server.to(actorRoom).emit(eventName, cleanedActorPayload);
    }

    let adminQueueRoom: string | null = null;
    if (options?.notifyAdminQueue !== false && staffSafeNotification) {
      adminQueueRoom =
        normalizedChannel === ChatChannel.STOREFRONT
          ? CHAT_ADMIN_QUEUE_ROOM
          : CHAT_ADMIN_QUEUE_PRIVILEGED_ROOM;

      const safeQueuePayload = sanitizeSharedChatRealtimePayload(
        trimmedSessionId,
        {
          ...staffSafeNotification,
          event: eventName,
          sessionId: trimmedSessionId,
          channel: normalizedChannel,
          visibility: ChatMessageVisibility.INTERNAL_WHISPER,
          notificationOnly: staffSafeNotification.notificationOnly ?? true,
        },
        { stripInternalNote: true },
      );
      this.server.to(adminQueueRoom).emit(eventName, safeQueuePayload);
    }

    return { actorRoom, adminQueueRoom };
  }

  private emitToRoomsSafe(
    rooms: readonly string[],
    event: string,
    payload: unknown,
  ): void {
    if (!this.server || rooms.length === 0) {
      return;
    }
    type RoomOperator = {
      to?: (r: string) => unknown;
      emit: (ev: string, data: unknown) => unknown;
    };
    let operator: RoomOperator | undefined;
    for (const room of rooms) {
      if (!room) continue;
      if (!operator) {
        operator = this.server.to(room) as unknown as RoomOperator;
      } else if (typeof operator.to === 'function') {
        operator = operator.to(room) as RoomOperator;
      } else {
        this.server.to(room).emit(event, payload);
      }
    }
    operator?.emit(event, payload);
  }

  private disconnectRoomsSafe(rooms: readonly string[], reason: string): void {
    if (!this.server || rooms.length === 0) {
      return;
    }
    const srv = this.server as unknown as {
      in?: (room: string | readonly string[]) => {
        disconnectSockets?: (close?: boolean) => void;
      };
      sockets?: unknown;
    };
    if (typeof srv.in === 'function') {
      try {
        srv.in(rooms)?.disconnectSockets?.(true);
      } catch (error) {
        this.logger.warn(
          { rooms, reason, err: error instanceof Error ? error.message : String(error) },
          'Failed to disconnect realtime sockets via server.in()',
        );
      }
      return;
    }

    // Fallback for lightweight unit-test mock servers exposing only `sockets: Map<string, Socket>`
    const rawSockets = srv.sockets;
    const socketMap: Map<string, Socket> | null =
      rawSockets instanceof Map
        ? rawSockets
        : rawSockets &&
            typeof rawSockets === 'object' &&
            (rawSockets as { sockets?: unknown }).sockets instanceof Map
          ? (rawSockets as { sockets: Map<string, Socket> }).sockets
          : null;
    if (!socketMap) {
      return;
    }
    const roomSet = new Set(rooms);
    for (const sock of socketMap.values()) {
      const data =
        sock?.data && typeof sock.data === 'object'
          ? (sock.data as Record<string, unknown>)
          : null;
      const sockUser =
        data?.user && typeof data.user === 'object'
          ? (data.user as { sub?: unknown; roles?: unknown })
          : null;
      const uid = typeof sockUser?.sub === 'string' ? sockUser.sub.trim() : '';
      const matchesUserRoom =
        uid.length > 0 &&
        (roomSet.has(getUserRealtimeRoom(uid)) || roomSet.has(getAdminUserRealtimeRoom(uid)));
      if (matchesUserRoom && typeof sock.disconnect === 'function') {
        sock.disconnect(true);
      }
    }
  }

  disconnectUserSockets(userId: string, reason: string = 'SESSION_REVOKED'): void {
    const trimmedUserId = typeof userId === 'string' ? userId.trim() : '';
    if (!trimmedUserId || !this.server) {
      return;
    }
    this.disconnectRoomsSafe(
      [getUserRealtimeRoom(trimmedUserId), getAdminUserRealtimeRoom(trimmedUserId)],
      reason,
    );
  }

  emitAuthPermissionsUpdated(payload: AuthPermissionsUpdatedEventPayload): void {
    if (!this.server) {
      return;
    }
    const normalizedPayload: AuthPermissionsUpdatedEventPayload = {
      ...payload,
      updatedAt: payload.updatedAt || new Date().toISOString(),
    };
    const trimmedUserId =
      typeof payload.userId === 'string' ? payload.userId.trim() : '';
    if (trimmedUserId) {
      const userRooms = [
        getUserRealtimeRoom(trimmedUserId),
        getAdminUserRealtimeRoom(trimmedUserId),
      ];
      this.emitToRoomsSafe(userRooms, AUTH_PERMISSIONS_UPDATED_EVENT, normalizedPayload);
      // V-14: Immediately evict active sockets on lock/demotion/role change so passive listeners cannot keep receiving events.
      const shouldDisconnect =
        payload.reason === 'ROLES_UPDATED' ||
        (payload.reason === 'STATUS_UPDATED' &&
          String((payload as unknown as { status?: unknown }).status ?? '').toUpperCase() !==
            'ACTIVE');
      if (shouldDisconnect) {
        this.disconnectRoomsSafe(userRooms, payload.reason);
      }
      return;
    }

    if (payload.reason === 'ROLE_PERMISSIONS_UPDATED') {
      const targetRooms = new Set<string>([
        CHAT_ADMIN_QUEUE_ROOM,
        CHAT_ADMIN_QUEUE_PRIVILEGED_ROOM,
      ]);
      for (const tracked of this.trackedStaffPresenceSockets.values()) {
        if (tracked.staffUserId) {
          targetRooms.add(getUserRealtimeRoom(tracked.staffUserId));
          targetRooms.add(getAdminUserRealtimeRoom(tracked.staffUserId));
        }
      }
      const rawSockets = (this.server as unknown as { sockets?: unknown }).sockets;
      const socketMap: Map<string, Socket> | null =
        rawSockets instanceof Map
          ? rawSockets
          : rawSockets &&
              typeof rawSockets === 'object' &&
              (rawSockets as { sockets?: unknown }).sockets instanceof Map
            ? ((rawSockets as { sockets: Map<string, Socket> }).sockets)
            : null;
      if (socketMap) {
        for (const sock of socketMap.values()) {
          const data =
            sock?.data && typeof sock.data === 'object'
              ? (sock.data as Record<string, unknown>)
              : null;
          const sockUser =
            data?.user && typeof data.user === 'object'
              ? (data.user as { sub?: unknown })
              : null;
          if (
            data?.isAuthenticated === true &&
            typeof sockUser?.sub === 'string' &&
            sockUser.sub.trim().length > 0
          ) {
            targetRooms.add(getUserRealtimeRoom(sockUser.sub));
            if (data.isAdmin === true) {
              targetRooms.add(getAdminUserRealtimeRoom(sockUser.sub));
            }
          }
        }
      }
      const rooms = Array.from(targetRooms);
      this.emitToRoomsSafe(rooms, AUTH_PERMISSIONS_UPDATED_EVENT, normalizedPayload);
      this.disconnectRoomsSafe(rooms, payload.reason);
    }
  }
}

export function createRealtimeCorsOriginValidator(
  allowedOriginsProvider: () => readonly string[] = () =>
    resolveCorsAllowedOrigins(
      process.env.CORS_ALLOWED_ORIGINS,
      process.env.NODE_ENV ?? 'development',
      DEFAULT_CORS_ORIGINS,
    ),
): (
  origin: string | undefined,
  callback: (err: Error | null, allow?: boolean) => void,
) => void {
  return (origin, callback) => {
    if (!origin) {
      callback(null, true);
      return;
    }
    const normalized = origin.trim().replace(/\/+$/, '');
    const allowedSet = new Set(
      allowedOriginsProvider()
        .map((item) => item.trim().replace(/\/+$/, ''))
        .filter((item) => item.length > 0 && item !== '*'),
    );
    const nodeEnvLower = (process.env.NODE_ENV ?? 'development').trim().toLowerCase();
    const appEnvLower = (process.env.APP_ENV ?? '').trim().toLowerCase();
    const isExplicitDev =
      nodeEnvLower === 'development' &&
      !isProductionRuntime(process.env.NODE_ENV, process.env.APP_ENV) &&
      appEnvLower !== 'staging';
    callback(
      null,
      allowedSet.has(normalized) ||
        (isExplicitDev && isAllowedNonProdRemotePortalOrigin(normalized, 'development')),
    );
  };
}

@WebSocketGateway({
  namespace: '/realtime',
  cors: {
    origin: createRealtimeCorsOriginValidator(),
    credentials: true,
  },
})
export class RealtimeGateway extends BaseRealtimeGateway {
  protected readonly namespaceLabel = '/realtime';

  constructor(
    @Inject(BFF_CONFIG_TOKEN) config: BffConfig,
    @Inject(JwtVerifierService) jwtVerifier: JwtVerifierService,
    @Inject(HttpProxyService) proxy: HttpProxyService,
    @Inject(BffRedisService) redis: BffRedisService,
  ) {
    super(config, jwtVerifier, proxy, redis);
  }
}

@WebSocketGateway({
  namespace: '/',
  cors: {
    origin: createRealtimeCorsOriginValidator(),
    credentials: true,
  },
})
export class RootRealtimeGateway extends BaseRealtimeGateway {
  protected readonly namespaceLabel = '/';

  constructor(
    @Inject(BFF_CONFIG_TOKEN) config: BffConfig,
    @Inject(JwtVerifierService) jwtVerifier: JwtVerifierService,
    @Inject(HttpProxyService) proxy: HttpProxyService,
    @Inject(BffRedisService) redis: BffRedisService,
  ) {
    super(config, jwtVerifier, proxy, redis);
  }
}
