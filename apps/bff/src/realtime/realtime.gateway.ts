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
  ADMIN_PORTAL_ROLES,
  CHAT_ADMIN_QUEUE_ROOM,
  CHAT_SOCKET_EVENTS,
  ChatChannel,
  ChatSenderType,
  ChatTypingEventPayloadSchema,
  getChatSessionRoom,
  hasPermission,
  isLoginAllowedForRoles,
  isMfaRequiredForRoles,
  Permission,
  Role,
  TRYON_STREAM_MAX_SECONDS,
  TryOnStreamHotSwapSchema,
  TryOnStreamIceCandidateSchema,
  TryOnStreamOfferSchema,
  type ChatBroadcastEventName,
  type ChatSubscribePayload,
  type ChatTypingEventPayload,
  type JwtAccessPayload,
  type TryOnStreamHotSwap,
  type TryOnStreamIceCandidate,
  type TryOnStreamOffer,
} from '@atelier/contracts';
import { createLogger, type Logger } from '@atelier/observability';
import Redis, { type RedisOptions } from 'ioredis';
import { Server, Socket } from 'socket.io';
import { HttpProxyService } from '../common/http-proxy.service';
import { BffRedisService } from '../common/redis.service';
import {
  BFF_CONFIG_TOKEN,
  BFF_SERVICE_NAME,
  DEFAULT_CORS_ORIGINS,
  resolveCorsAllowedOrigins,
  type BffConfig,
} from '../config/env';
import { extractTrustedClientIp } from '../security/client-ip';
import { JwtVerifierService } from '../security/jwt-verifier.service';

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
  if (store.size > 150) {
    for (const [k, list] of store.entries()) {
      const last = list[list.length - 1];
      if (!last || now - last.recordedAtMs > REPLAY_TTL_MS) {
        store.delete(k);
      }
    }
  }
  const existing = store.get(key) ?? [];
  existing.push({ event, data, recordedAtMs });
  if (existing.length > maxItems) {
    existing.splice(0, existing.length - maxItems);
  }
  store.set(key, existing);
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

export async function recordChatEventForReplay(
  sessionId: string,
  event: ChatRealtimeEventName,
  payload: Record<string, unknown>,
  options?: {
    notifyAdminQueue?: boolean;
    redisOverride?: BffRedisService;
  },
): Promise<Record<string, unknown>> {
  const trimmedSessionId = sessionId.trim();
  const data: Record<string, unknown> = {
    sessionId: trimmedSessionId,
    event,
    ...payload,
  };
  const recordedAtMs = Date.now();
  const entry: BufferedEvent = { event, data, recordedAtMs };
  const serialized = JSON.stringify(entry);
  const redis = options?.redisOverride ?? sharedRedisService;

  const sessionPersisted = redis
    ? await redis.pushReplayEventSafe(
        `${CHAT_REPLAY_KEY_PREFIX}${trimmedSessionId}`,
        serialized,
        MAX_BUFFERED_CHAT_EVENTS_PER_KEY,
        REPLAY_TTL_MS,
      )
    : false;
  if (!sessionPersisted) {
    pushBufferedEvent(
      recentChatEvents,
      trimmedSessionId,
      event,
      data,
      recordedAtMs,
      MAX_BUFFERED_CHAT_EVENTS_PER_KEY,
    );
  }

  if (options?.notifyAdminQueue) {
    const queuePersisted = redis
      ? await redis.pushReplayEventSafe(
          CHAT_ADMIN_QUEUE_REPLAY_KEY,
          serialized,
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

function timingSafeOwnerMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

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

function extractGuestSessionFromHandshake(client: Socket): string | null {
  const authRecord =
    client.handshake?.auth && typeof client.handshake.auth === 'object'
      ? (client.handshake.auth as Record<string, unknown>)
      : {};

  const fromAuth = normalizeGuestSessionId(
    authRecord.guestSessionId ?? authRecord['x-guest-session-id'],
  );
  if (fromAuth) {
    return fromAuth;
  }

  const fromHeader = normalizeGuestSessionId(
    readHandshakeHeader(client, 'x-guest-session-id'),
  );
  if (fromHeader) {
    return fromHeader;
  }

  const rawCookieHeader = client.handshake?.headers?.cookie;
  const cookieStr = Array.isArray(rawCookieHeader)
    ? rawCookieHeader.join('; ')
    : (rawCookieHeader ?? readHandshakeHeader(client, 'cookie') ?? undefined);
  const fromCookie = normalizeGuestSessionId(
    extractHandshakeCookie(cookieStr, ['atelier_guest_session', 'atelier_guest_session_id']),
  );
  return fromCookie;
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
  return (
    user.permissions.includes(Permission.CHATBOT_SESSION_READ) ||
    user.permissions.includes(Permission.CHATBOT_SESSION_HANDOVER) ||
    hasPermission(user.roles, Permission.CHATBOT_SESSION_READ) ||
    hasPermission(user.roles, Permission.CHATBOT_SESSION_HANDOVER)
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
  if (!access || access.exists === false || !auth.isAuthenticated || !auth.user) {
    return false;
  }

  const channel = String(access.channel ?? ChatChannel.STOREFRONT)
    .trim()
    .toUpperCase();

  // Enforce ORDER_STAFF STOREFRONT-only boundary unconditionally
  if (isOrderStaffStorefrontOnly(auth.user) && channel !== ChatChannel.STOREFRONT) {
    return false;
  }

  if (isChatAdminUser(auth.user)) {
    return true;
  }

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

  // STOREFRONT authenticated customer ownership verification (Zero-Trust: guest sockets rejected)
  if (ownerUserId) {
    return Boolean(
      auth.user &&
        timingSafeOwnerMatch(auth.user.sub.toLowerCase(), ownerUserId.toLowerCase()),
    );
  }

  if (ownerGuestSessionId) {
    return false;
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

abstract class BaseRealtimeGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect, OnModuleDestroy
{
  @WebSocketServer()
  server!: Server;

  protected readonly logger: Logger = createLogger(BFF_SERVICE_NAME);
  protected abstract readonly namespaceLabel: string;
  protected readonly activeStreamSessions = new Map<string, ActiveTryOnStreamSession>();
  protected readonly socketStreamSessions = new Map<string, Set<string>>();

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

  handleConnection(client: Socket): void {
    void this.resolveSocketAuth(client).then((auth) => {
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

  protected async resolveSocketAuth(client: Socket): Promise<RealtimeSocketAuthContext> {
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
        typeof auth.user.exp === 'number' && Number.isFinite(auth.user.exp) && nowSeconds >= auth.user.exp;
      const roleBlocked = !isLoginAllowedForRoles(auth.user.roles);
      if (tokenExpired || roleBlocked) {
        const revokedContext: RealtimeSocketAuthContext = {
          isAuthenticated: false,
          user: null,
          guestSessionId: auth.guestSessionId,
          isAdmin: false,
          clientIp: auth.clientIp,
        };
        data.auth = revokedContext;
        data.user = null;
        data.isAdmin = false;
        data.isAuthenticated = false;
        data._authPromise = Promise.resolve(revokedContext);
        return revokedContext;
      }
    }

    return auth;
  }

  private async authenticateSocket(client: Socket): Promise<RealtimeSocketAuthContext> {
    const bearerToken = extractBearerTokenFromHandshake(client);
    const guestSessionId = extractGuestSessionFromHandshake(client);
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
    if (!auth.isAuthenticated) {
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
    if (!auth.isAuthenticated) {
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

    if (!order || !this.isAuthorizedForOrder(order, auth)) {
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
      const res = await this.proxy.request({
        method: 'GET',
        url: `${this.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(candidate)}`,
        timeoutMs: UPSTREAM_AUTHZ_TIMEOUT_MS,
        extraHeaders: {
          'x-internal-secret': this.config.internalServiceSecret,
        },
      });
      if (res.ok) {
        const orderObj = extractUpstreamDataObject(res.body);
        if (orderObj && (typeof orderObj.id === 'string' || typeof orderObj.orderCode === 'string')) {
          return orderObj;
        }
      }
      if (res.status !== 404) {
        return null;
      }
    }
    return null;
  }

  private isAuthorizedForOrder(
    order: Record<string, unknown>,
    auth: RealtimeSocketAuthContext,
  ): boolean {
    if (!auth.isAuthenticated || !auth.user) {
      return false;
    }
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
  // Stage 9A: Chatbot Session Rooms (`chat:<sessionId>` & `admin:chat-queue`)
  // and 7 Realtime Events (`chat:subscribe`, `chat:message`, `chat:typing`,
  // `chat:handover:requested`, `chat:handover:taken`, `chat:handover:released`,
  // `chat:session:closed`)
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
      payloadGuestSessionId = normalizeGuestSessionId(payload.guestSessionId);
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
      if (!effectiveAuth.isAuthenticated || !effectiveAuth.user) {
        this.logger.warn(
          { socketId: client.id, namespace: this.namespaceLabel, sessionId },
          'Blocked unauthenticated chat:subscribe attempt',
        );
        return {
          ok: false,
          channel: 'chat',
          targetId: sessionId,
          error: 'AUTH_REQUIRED_FOR_SERVICE: Authentication required for chat room.',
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
      for (const item of sessionBuffered) {
        client.emit(item.event, item.data);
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
      !hasPermission(effectiveAuth.user!.roles, Permission.CHATBOT_SESSION_HANDOVER)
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
    if (!auth.isAuthenticated) {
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

    if (!res.ok) {
      return {
        authorized: false,
        error:
          res.status === 404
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
    options?: { notifyAdminQueue?: boolean },
  ): void {
    if (!this.server) {
      return;
    }
    const sessionRoom = getChatSessionRoom(sessionId.trim());
    if (options?.notifyAdminQueue) {
      const normalizedChannel = String(data.channel ?? ChatChannel.STOREFRONT)
        .trim()
        .toUpperCase();
      const targetAdminQueueRoom =
        normalizedChannel === ChatChannel.STOREFRONT
          ? CHAT_ADMIN_QUEUE_ROOM
          : CHAT_ADMIN_QUEUE_PRIVILEGED_ROOM;
      this.server.to(sessionRoom).to(targetAdminQueueRoom).emit(event, data);
      return;
    }
    this.server.to(sessionRoom).emit(event, data);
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
    callback(null, allowedSet.has(normalized));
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
