import { Socket } from 'node:net';
import { ContentHashCache } from '@atelier/ai-harness';
import { boundedMapSet } from '@atelier/contracts';
import { parseSafeConnectionTarget } from './config.js';

export const COPILOT_CACHE_KEY_PREFIX = 'copilot:cache:';
export const STOREFRONT_FAQ_CACHE_SUBPREFIX = 'storefront:faq:';
export const HANDOVER_ONE_WAY_LOCK_KEY_PREFIX = 'chat:handover:locked:';
export const HANDOVER_ONE_WAY_LOCK_TTL_SECONDS = 2_592_000; // 30 days
export const DEFAULT_COPILOT_CACHE_TTL_SECONDS = 300;

// P2.7 Agent Workload Balancing & Distributed Lifecycle Scheduler Keys
// Strictly outside `copilot:cache:*` so `flushByPrefix()` NEVER clears active WIP, presence, locks, or delayed jobs.
export const CHAT_AGENT_PRESENCE_PREFIX = 'chat:agent:presence:';
export const CHAT_AGENT_PRESENCE_TTL_SECONDS = 300;
export const CHAT_AGENT_WIP_PREFIX = 'chat:agent:wip:';
export const CHAT_AGENT_WIP_TTL_SECONDS = 86_400;
export const CHAT_AGENT_ROSTER_KEY = 'chat:agent:roster';
export const CHAT_JOBS_DELAYED_ZSET_PREFIX = 'chat:jobs:delayed:';
export const CHAT_JOBS_LOCK_PREFIX = 'chat:jobs:lock:';

export interface AgentPresenceRedisEntry {
  agentId: string;
  agentName: string;
  agentEmail?: string | null;
  role?: string | null;
  status: 'ONLINE' | 'AWAY' | 'OFFLINE';
  wipCap: number;
  channelScope: 'STOREFRONT_ONLY' | 'ALL_CHANNELS';
  lastAssignedAt?: string | null;
  lastHeartbeatAt: string;
}

type RespValue = string | null | RespValue[];
interface ParsedRespValue {
  value: RespValue;
  nextOffset: number;
}

export interface CopilotCacheFlushResult {
  prefix: string;
  memoryCleared: number;
  redisCleared: number;
  redisReachable: boolean;
}

function prefixKey(raw: string, prefix: string): string {
  const clean = raw.trim();
  return clean.startsWith(prefix) ? clean : `${prefix}${clean}`;
}

function getFreshFallback<V extends { expiresAt: number }>(
  map: Map<string, V>,
  key: string,
  nowMs = Date.now(),
): V | null {
  const entry = map.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= nowMs) {
    map.delete(key);
    return null;
  }
  return entry;
}

function parseJsonSafe<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

// shortcut: lightweight raw-socket RESP client because @atelier/db-client (ioredis) is not yet a dependency of @atelier/mcp-copilot; switch to createRedisClient when @atelier/db-client is added
function encodeRespCommand(args: readonly string[]): Buffer {
  const parts: Buffer[] = [Buffer.from(`*${args.length}\r\n`, 'utf8')];
  for (const arg of args) {
    const buf = Buffer.from(arg, 'utf8');
    parts.push(Buffer.from(`$${buf.length}\r\n`, 'utf8'), buf, Buffer.from('\r\n', 'utf8'));
  }
  return Buffer.concat(parts);
}

function tryParseOneRespValue(buf: Buffer, offset: number): ParsedRespValue | null {
  if (offset >= buf.length) return null;
  const prefix = buf[offset];
  const lineEnd = buf.indexOf('\r\n', offset);
  if (lineEnd === -1) return null;
  const header = buf.subarray(offset + 1, lineEnd).toString('utf8');

  if (prefix === 0x2b || prefix === 0x2d || prefix === 0x3a) {
    return { value: prefix === 0x2d ? null : header, nextOffset: lineEnd + 2 };
  }
  if (prefix === 0x24) {
    const byteLen = Number.parseInt(header, 10);
    if (Number.isNaN(byteLen)) return null;
    if (byteLen < 0) return { value: null, nextOffset: lineEnd + 2 };
    const dataStart = lineEnd + 2;
    const dataEnd = dataStart + byteLen;
    if (dataEnd + 2 > buf.length) return null;
    return { value: buf.subarray(dataStart, dataEnd).toString('utf8'), nextOffset: dataEnd + 2 };
  }
  if (prefix === 0x2a) {
    const count = Number.parseInt(header, 10);
    if (Number.isNaN(count)) return null;
    if (count < 0) return { value: null, nextOffset: lineEnd + 2 };
    const items: RespValue[] = [];
    let cursor = lineEnd + 2;
    for (let i = 0; i < count; i += 1) {
      const el = tryParseOneRespValue(buf, cursor);
      if (!el) return null;
      items.push(el.value);
      cursor = el.nextOffset;
    }
    return { value: items, nextOffset: cursor };
  }
  return null;
}

const RELEASE_LOCK_LUA =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

export class RedisSemanticCache {
  private readonly host: string | null;
  private readonly port: number;
  private readonly password?: string;
  private readonly ttlSeconds: number;
  private readonly memoryFallback: ContentHashCache<string>;
  private readonly handoverLockFallback = new Map<
    string,
    { reason: string; lockedAt: string; expiresAt: number }
  >();
  private readonly distributedLockFallback = new Map<
    string,
    { ownerToken: string; expiresAt: number }
  >();
  private readonly delayedJobsFallback = new Map<string, Map<string, number>>();
  private readonly agentPresenceFallback = new Map<
    string,
    { entry: AgentPresenceRedisEntry; expiresAt: number }
  >();
  private readonly agentWipFallback = new Map<string, { count: number; expiresAt: number }>();
  private readonly agentLastAssignedFallback = new Map<string, string>();

  constructor(redisUrl: string, ttlSeconds = DEFAULT_COPILOT_CACHE_TTL_SECONDS) {
    const target = parseSafeConnectionTarget(redisUrl);
    this.host = target?.host ?? null;
    this.port = target?.port ?? 6379;
    this.password = target?.password;
    this.ttlSeconds = Math.max(10, ttlSeconds);
    this.memoryFallback = new ContentHashCache<string>({
      defaultTtlMs: this.ttlSeconds * 1000,
      maxEntries: 256,
    });
  }

  public formatKey(rawHash: string): string {
    return rawHash.startsWith(COPILOT_CACHE_KEY_PREFIX)
      ? rawHash
      : `${COPILOT_CACHE_KEY_PREFIX}${rawHash}`;
  }
  public formatHandoverLockKey(sessionId: string): string {
    return prefixKey(sessionId, HANDOVER_ONE_WAY_LOCK_KEY_PREFIX);
  }
  public formatStorefrontFaqKey(rawHash: string): string {
    return prefixKey(rawHash, `${COPILOT_CACHE_KEY_PREFIX}${STOREFRONT_FAQ_CACHE_SUBPREFIX}`);
  }
  public formatDistributedLockKey(lockKey: string): string {
    return prefixKey(lockKey, CHAT_JOBS_LOCK_PREFIX);
  }
  public formatDelayedQueueKey(queueName: string): string {
    return prefixKey(queueName, CHAT_JOBS_DELAYED_ZSET_PREFIX);
  }
  public formatAgentPresenceKey(agentId: string): string {
    return prefixKey(agentId, CHAT_AGENT_PRESENCE_PREFIX);
  }
  public formatAgentWipKey(agentId: string): string {
    return prefixKey(agentId, CHAT_AGENT_WIP_PREFIX);
  }

  private socket: Socket | null = null;
  private socketReady = false;
  private connectPromise: Promise<boolean> | null = null;
  private recvBuffer: Buffer = Buffer.alloc(0);
  private readonly pendingQueue: Array<{
    resolve: (res: { ok: boolean; value: RespValue }) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  public close(): void {
    this.teardownSocket();
  }

  public disconnect(): void {
    this.teardownSocket();
  }

  private teardownSocket(): void {
    const sock = this.socket;
    this.socket = null;
    this.socketReady = false;
    this.connectPromise = null;
    this.recvBuffer = Buffer.alloc(0);
    if (sock) {
      sock.removeAllListeners();
      sock.destroy();
    }
    while (this.pendingQueue.length > 0) {
      const waiter = this.pendingQueue.shift()!;
      clearTimeout(waiter.timer);
      waiter.resolve({ ok: false, value: null });
    }
  }

  private onSocketData(chunk: Buffer | string): void {
    this.recvBuffer = Buffer.concat([
      this.recvBuffer,
      Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk),
    ]);
    let cursor = 0;
    while (this.pendingQueue.length > 0) {
      const parsed = tryParseOneRespValue(this.recvBuffer, cursor);
      if (!parsed) break;
      cursor = parsed.nextOffset;
      const waiter = this.pendingQueue.shift()!;
      clearTimeout(waiter.timer);
      waiter.resolve({ ok: true, value: parsed.value });
    }
    if (cursor > 0) {
      this.recvBuffer =
        cursor >= this.recvBuffer.length
          ? Buffer.alloc(0)
          : Buffer.from(this.recvBuffer.subarray(cursor));
    }
    if (this.pendingQueue.length === 0) {
      this.socket?.unref();
    }
  }

  private enqueueOnOpenSocket(
    sock: Socket,
    args: readonly string[],
    timeoutMs: number,
  ): Promise<{ ok: boolean; value: RespValue }> {
    return new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        this.teardownSocket();
        resolvePromise({ ok: false, value: null });
      }, timeoutMs);
      timer.unref();
      sock.ref();
      this.pendingQueue.push({ resolve: resolvePromise, timer });
      sock.write(encodeRespCommand(args), (err) => {
        if (err) {
          this.teardownSocket();
        }
      });
    });
  }

  private ensureSocket(timeoutMs: number): Promise<boolean> {
    if (!this.host) return Promise.resolve(false);
    if (this.socket && this.socketReady && !this.socket.destroyed) {
      return Promise.resolve(true);
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    const host = this.host;
    const port = this.port;
    const task = new Promise<boolean>((resolveConnect) => {
      const sock = new Socket();
      let settled = false;
      const connectTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.teardownSocket();
        resolveConnect(false);
      }, timeoutMs);
      connectTimer.unref();

      const failConnect = (): void => {
        if (!settled) {
          settled = true;
          clearTimeout(connectTimer);
          this.teardownSocket();
          resolveConnect(false);
          return;
        }
        this.teardownSocket();
      };

      this.socket = sock;
      this.socketReady = false;
      this.recvBuffer = Buffer.alloc(0);

      sock.setNoDelay(true);
      sock.setKeepAlive(true, 15_000);
      sock.on('data', (chunk: Buffer | string) => this.onSocketData(chunk));
      sock.once('error', failConnect);
      sock.once('close', failConnect);
      sock.once('connect', () => {
        clearTimeout(connectTimer);
        if (!this.password) {
          settled = true;
          this.socketReady = true;
          if (this.pendingQueue.length === 0) sock.unref();
          resolveConnect(true);
          return;
        }
        void this.enqueueOnOpenSocket(sock, ['AUTH', this.password], timeoutMs).then(
          (authRes) => {
            if (settled) return;
            settled = true;
            if (!authRes.ok || authRes.value === null || this.socket !== sock) {
              this.teardownSocket();
              resolveConnect(false);
              return;
            }
            this.socketReady = true;
            if (this.pendingQueue.length === 0) sock.unref();
            resolveConnect(true);
          },
        );
      });
      sock.connect(port, host);
    }).finally(() => {
      if (this.connectPromise === task) {
        this.connectPromise = null;
      }
    });

    this.connectPromise = task;
    return task;
  }

  private async execRedisRaw(
    args: readonly string[],
    timeoutMs = 350,
  ): Promise<{ ok: boolean; value: RespValue }> {
    if (!this.host) return { ok: false, value: null };
    const ready = await this.ensureSocket(timeoutMs);
    if (!ready || !this.socket || this.socket.destroyed) {
      return { ok: false, value: null };
    }
    return this.enqueueOnOpenSocket(this.socket, args, timeoutMs);
  }

  private async execRedisCommand(
    args: readonly string[],
    timeoutMs = 350,
  ): Promise<{ ok: boolean; value: string | null }> {
    const res = await this.execRedisRaw(args, timeoutMs);
    return { ok: res.ok, value: typeof res.value === 'string' ? res.value : null };
  }

  public async ping(): Promise<{ reachable: boolean; latencyMs: number }> {
    const startedAt = Date.now();
    const res = await this.execRedisCommand(['PING'], 300);
    return { reachable: res.ok && res.value === 'PONG', latencyMs: Date.now() - startedAt };
  }

  public async getJson<T>(
    rawKey: string,
  ): Promise<{ value: T | null; backend: 'redis' | 'memory' | 'miss' }> {
    const key = this.formatKey(rawKey);
    const redisRes = await this.execRedisCommand(['GET', key]);
    if (redisRes.ok && redisRes.value) {
      const parsed = parseJsonSafe<T>(redisRes.value);
      return parsed !== null ? { value: parsed, backend: 'redis' } : { value: null, backend: 'miss' };
    }
    const mem = this.memoryFallback.get(key);
    if (mem) {
      const parsed = parseJsonSafe<T>(mem);
      return parsed !== null ? { value: parsed, backend: 'memory' } : { value: null, backend: 'miss' };
    }
    return { value: null, backend: 'miss' };
  }

  public async setJson<T>(
    rawKey: string,
    value: T,
    ttlSeconds = this.ttlSeconds,
  ): Promise<void> {
    const key = this.formatKey(rawKey);
    const serialized = JSON.stringify(value);
    const effectiveTtl = Math.max(10, Math.floor(ttlSeconds));
    this.memoryFallback.set(key, serialized, effectiveTtl * 1000);
    await this.execRedisCommand(['SET', key, serialized, 'EX', String(effectiveTtl)]);
  }

  public async getStorefrontFaqJson<T>(
    rawHash: string,
  ): Promise<{ value: T | null; backend: 'redis' | 'memory' | 'miss' }> {
    return this.getJson<T>(this.formatStorefrontFaqKey(rawHash));
  }

  public async setStorefrontFaqJson<T>(
    rawHash: string,
    value: T,
    ttlSeconds = this.ttlSeconds,
  ): Promise<void> {
    await this.setJson(this.formatStorefrontFaqKey(rawHash), value, ttlSeconds);
  }

  /** Mirrors One-Way Handover Lock to Redis (`chat:handover:locked:<sessionId>`) + bounded memory fallback. */
  public async setHandoverOneWayLock(sessionId: string, reason: string): Promise<boolean> {
    const cleanId = sessionId.trim();
    if (!cleanId) return false;
    const key = this.formatHandoverLockKey(cleanId);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const cleanReason =
      reason.trim().slice(0, 500) ||
      'One-way handover lock active — AI permanently muted for this session.';
    boundedMapSet(
      this.handoverLockFallback,
      key,
      { reason: cleanReason, lockedAt: nowIso, expiresAt: nowMs + HANDOVER_ONE_WAY_LOCK_TTL_SECONDS * 1000 },
      2_048,
      (entry) => entry.expiresAt <= nowMs,
    );
    await this.execRedisCommand([
      'SET',
      key,
      JSON.stringify({ locked: true, sessionId: cleanId, reason: cleanReason, lockedAt: nowIso }),
      'EX',
      String(HANDOVER_ONE_WAY_LOCK_TTL_SECONDS),
    ]);
    return true;
  }

  public async isHandoverOneWayLocked(sessionId: string): Promise<boolean> {
    const cleanId = sessionId.trim();
    if (!cleanId) return false;
    const key = this.formatHandoverLockKey(cleanId);
    const redisRes = await this.execRedisCommand(['GET', key]);
    if (redisRes.ok && redisRes.value) {
      if (!this.handoverLockFallback.has(key)) {
        const nowMs = Date.now();
        boundedMapSet(
          this.handoverLockFallback,
          key,
          { reason: redisRes.value, lockedAt: new Date(nowMs).toISOString(), expiresAt: nowMs + HANDOVER_ONE_WAY_LOCK_TTL_SECONDS * 1000 },
          2_048,
          (entry) => entry.expiresAt <= nowMs,
        );
      }
      return true;
    }
    return getFreshFallback(this.handoverLockFallback, key) !== null;
  }

  public async clearHandoverOneWayLock(sessionId: string): Promise<void> {
    const cleanId = sessionId.trim();
    if (!cleanId) return;
    const key = this.formatHandoverLockKey(cleanId);
    this.handoverLockFallback.delete(key);
    await this.execRedisCommand(['DEL', key]);
  }

  /** Distributed NX lock (`SET key token NX EX ttl`) with bounded in-memory fallback. */
  public async acquireDistributedLock(
    lockKey: string,
    ownerToken: string,
    ttlSeconds: number,
  ): Promise<boolean> {
    const cleanKey = lockKey.trim();
    const cleanToken = ownerToken.trim();
    if (!cleanKey || !cleanToken) return false;

    const fullKey = this.formatDistributedLockKey(cleanKey);
    const effectiveTtl = Math.max(1, Math.floor(ttlSeconds));
    const redisRes = await this.execRedisCommand([
      'SET',
      fullKey,
      cleanToken,
      'NX',
      'EX',
      String(effectiveTtl),
    ]);
    if (redisRes.ok) return redisRes.value === 'OK';

    const nowMs = Date.now();
    if (getFreshFallback(this.distributedLockFallback, fullKey, nowMs)) return false;
    boundedMapSet(
      this.distributedLockFallback,
      fullKey,
      { ownerToken: cleanToken, expiresAt: nowMs + effectiveTtl * 1000 },
      4_096,
      (entry) => entry.expiresAt <= nowMs,
    );
    return true;
  }

  public async releaseDistributedLock(lockKey: string, ownerToken: string): Promise<void> {
    const cleanKey = lockKey.trim();
    const cleanToken = ownerToken.trim();
    if (!cleanKey || !cleanToken) return;

    const fullKey = this.formatDistributedLockKey(cleanKey);
    const local = this.distributedLockFallback.get(fullKey);
    if (local?.ownerToken === cleanToken) this.distributedLockFallback.delete(fullKey);

    const evalRes = await this.execRedisCommand(['EVAL', RELEASE_LOCK_LUA, '1', fullKey, cleanToken]);
    if (evalRes.ok && evalRes.value !== null) return;
    const getRes = await this.execRedisCommand(['GET', fullKey]);
    if (getRes.ok && getRes.value === cleanToken) {
      await this.execRedisCommand(['DEL', fullKey]);
    }
  }

  public async scheduleDelayedJob(queueName: string, jobId: string, runAtMs: number): Promise<void> {
    const cleanQueue = queueName.trim();
    const cleanJobId = jobId.trim();
    if (!cleanQueue || !cleanJobId || !Number.isFinite(runAtMs)) return;

    const key = this.formatDelayedQueueKey(cleanQueue);
    const score = Math.floor(runAtMs);
    let localZset = this.delayedJobsFallback.get(key);
    if (!localZset) {
      localZset = new Map<string, number>();
      boundedMapSet(this.delayedJobsFallback, key, localZset, 64);
    }
    boundedMapSet(localZset, cleanJobId, score, 10_000);
    await this.execRedisCommand(['ZADD', key, String(score), cleanJobId]);
  }

  public async cancelDelayedJob(queueName: string, jobId: string): Promise<void> {
    const cleanQueue = queueName.trim();
    const cleanJobId = jobId.trim();
    if (!cleanQueue || !cleanJobId) return;
    const key = this.formatDelayedQueueKey(cleanQueue);
    this.delayedJobsFallback.get(key)?.delete(cleanJobId);
    await this.execRedisCommand(['ZREM', key, cleanJobId]);
  }

  public async pollDueDelayedJobs(queueName: string, nowMs: number, limit = 100): Promise<string[]> {
    const cleanQueue = queueName.trim();
    if (!cleanQueue || !Number.isFinite(nowMs)) return [];
    const key = this.formatDelayedQueueKey(cleanQueue);
    const effectiveLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    const scoreMax = Math.floor(nowMs);

    const redisRes = await this.execRedisRaw(
      ['ZRANGEBYSCORE', key, '-inf', String(scoreMax), 'LIMIT', '0', String(effectiveLimit)],
      500,
    );
    if (redisRes.ok && Array.isArray(redisRes.value)) {
      return redisRes.value.filter((item): item is string => typeof item === 'string' && item.length > 0);
    }

    const localZset = this.delayedJobsFallback.get(key);
    if (!localZset || localZset.size === 0) return [];
    return Array.from(localZset.entries())
      .filter(([, runAt]) => runAt <= scoreMax)
      .sort((a, b) => (a[1] !== b[1] ? a[1] - b[1] : a[0].localeCompare(b[0])))
      .slice(0, effectiveLimit)
      .map(([jobId]) => jobId);
  }

  public async upsertAgentPresence(
    entry: AgentPresenceRedisEntry,
    ttlSeconds = CHAT_AGENT_PRESENCE_TTL_SECONDS,
  ): Promise<AgentPresenceRedisEntry> {
    const cleanId = entry.agentId.trim();
    if (!cleanId) throw new Error('agentId is required for upsertAgentPresence');

    const existing = await this.getAgentPresence(cleanId);
    const normalized: AgentPresenceRedisEntry = {
      agentId: cleanId,
      agentName: entry.agentName.trim() || cleanId,
      agentEmail: entry.agentEmail ?? existing?.agentEmail ?? null,
      role: entry.role ?? existing?.role ?? null,
      status: entry.status,
      wipCap: Math.max(1, Math.min(20, Math.floor(entry.wipCap))),
      channelScope: entry.channelScope,
      lastAssignedAt:
        entry.lastAssignedAt !== undefined
          ? entry.lastAssignedAt
          : (existing?.lastAssignedAt ?? this.agentLastAssignedFallback.get(cleanId) ?? null),
      lastHeartbeatAt: entry.lastHeartbeatAt || new Date().toISOString(),
    };

    if (normalized.lastAssignedAt) {
      boundedMapSet(this.agentLastAssignedFallback, cleanId, normalized.lastAssignedAt, 1_024);
    }
    if (normalized.status === 'OFFLINE') {
      await this.removeAgentPresence(cleanId);
      return normalized;
    }

    const effectiveTtl = Math.max(10, Math.floor(ttlSeconds));
    const nowMs = Date.now();
    boundedMapSet(
      this.agentPresenceFallback,
      cleanId,
      { entry: normalized, expiresAt: nowMs + effectiveTtl * 1000 },
      1_024,
      (rec) => rec.expiresAt <= nowMs,
    );

    await this.execRedisCommand([
      'SET',
      this.formatAgentPresenceKey(cleanId),
      JSON.stringify(normalized),
      'EX',
      String(effectiveTtl),
    ]);
    await this.execRedisCommand(['SADD', CHAT_AGENT_ROSTER_KEY, cleanId]);
    return normalized;
  }

  public async removeAgentPresence(agentId: string): Promise<void> {
    const cleanId = agentId.trim();
    if (!cleanId) return;
    this.agentPresenceFallback.delete(cleanId);
    await this.execRedisCommand(['DEL', this.formatAgentPresenceKey(cleanId)]);
    await this.execRedisCommand(['SREM', CHAT_AGENT_ROSTER_KEY, cleanId]);
  }

  public async getAgentPresence(
    agentId: string,
    nowMs = Date.now(),
  ): Promise<AgentPresenceRedisEntry | null> {
    const cleanId = agentId.trim();
    if (!cleanId) return null;
    const redisRes = await this.execRedisCommand(['GET', this.formatAgentPresenceKey(cleanId)]);
    if (redisRes.ok) {
      if (!redisRes.value) return null;
      const parsed = parseJsonSafe<AgentPresenceRedisEntry>(redisRes.value);
      return parsed && typeof parsed.agentId === 'string' ? parsed : null;
    }
    const local = getFreshFallback(this.agentPresenceFallback, cleanId, nowMs);
    return local ? { ...local.entry } : null;
  }

  public async listAllAgentPresences(nowMs = Date.now()): Promise<AgentPresenceRedisEntry[]> {
    const rosterRes = await this.execRedisRaw(['SMEMBERS', CHAT_AGENT_ROSTER_KEY], 500);
    if (rosterRes.ok && Array.isArray(rosterRes.value)) {
      const entries: AgentPresenceRedisEntry[] = [];
      for (const id of rosterRes.value) {
        if (typeof id !== 'string' || !id.trim()) continue;
        const getRes = await this.execRedisCommand(['GET', this.formatAgentPresenceKey(id)]);
        if (!getRes.ok) continue;
        if (!getRes.value) {
          await this.execRedisCommand(['SREM', CHAT_AGENT_ROSTER_KEY, id]);
          continue;
        }
        const parsed = parseJsonSafe<AgentPresenceRedisEntry>(getRes.value);
        if (parsed && typeof parsed.agentId === 'string' && parsed.status !== 'OFFLINE') {
          entries.push(parsed);
        }
      }
      return entries;
    }

    const result: AgentPresenceRedisEntry[] = [];
    for (const [agentId, record] of this.agentPresenceFallback.entries()) {
      if (record.expiresAt <= nowMs || record.entry.status === 'OFFLINE') {
        this.agentPresenceFallback.delete(agentId);
        continue;
      }
      result.push({ ...record.entry });
    }
    return result;
  }

  public async listOnlineAgentPresences(nowMs = Date.now()): Promise<AgentPresenceRedisEntry[]> {
    return (await this.listAllAgentPresences(nowMs)).filter((e) => e.status === 'ONLINE');
  }

  public async setAgentWipCount(agentId: string, count: number): Promise<void> {
    const cleanId = agentId.trim();
    if (!cleanId) return;
    const safeCount = Math.max(0, Math.floor(Number.isFinite(count) ? count : 0));
    const nowMs = Date.now();
    boundedMapSet(
      this.agentWipFallback,
      cleanId,
      { count: safeCount, expiresAt: nowMs + CHAT_AGENT_WIP_TTL_SECONDS * 1000 },
      1_024,
      (rec) => rec.expiresAt <= nowMs,
    );
    await this.execRedisCommand([
      'SET',
      this.formatAgentWipKey(cleanId),
      String(safeCount),
      'EX',
      String(CHAT_AGENT_WIP_TTL_SECONDS),
    ]);
  }

  public async getAgentWipCount(agentId: string): Promise<number | null> {
    const cleanId = agentId.trim();
    if (!cleanId) return null;
    const redisRes = await this.execRedisCommand(['GET', this.formatAgentWipKey(cleanId)]);
    if (redisRes.ok) {
      if (redisRes.value === null) return null;
      const parsed = Number.parseInt(redisRes.value, 10);
      return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
    }
    return getFreshFallback(this.agentWipFallback, cleanId)?.count ?? null;
  }

  public async markAgentAssignedNow(agentId: string, assignedAtIso: string): Promise<void> {
    const cleanId = agentId.trim();
    const cleanIso = assignedAtIso.trim();
    if (!cleanId || !cleanIso) return;
    boundedMapSet(this.agentLastAssignedFallback, cleanId, cleanIso, 1_024);
    const existing = await this.getAgentPresence(cleanId);
    if (existing && existing.status !== 'OFFLINE') {
      await this.upsertAgentPresence({ ...existing, lastAssignedAt: cleanIso });
    }
  }

  public async flushByPrefix(
    prefix = COPILOT_CACHE_KEY_PREFIX,
  ): Promise<CopilotCacheFlushResult> {
    const memoryCleared = this.memoryFallback.getStats().size;
    this.memoryFallback.clear();
    if (!this.host) {
      return { prefix, memoryCleared, redisCleared: 0, redisReachable: false };
    }

    let cursor = '0';
    let redisCleared = 0;
    let redisReachable = false;
    const matchPattern = prefix.endsWith('*') ? prefix : `${prefix}*`;

    for (let iter = 0; iter < 100; iter += 1) {
      const scanRes = await this.execRedisRaw(
        ['SCAN', cursor, 'MATCH', matchPattern, 'COUNT', '200'],
        600,
      );
      if (!scanRes.ok || !Array.isArray(scanRes.value) || scanRes.value.length < 2) break;
      redisReachable = true;
      const nextCursor = typeof scanRes.value[0] === 'string' ? scanRes.value[0] : '0';
      const keys = (Array.isArray(scanRes.value[1]) ? scanRes.value[1] : []).filter(
        (k): k is string => typeof k === 'string' && k.length > 0,
      );

      for (let i = 0; i < keys.length; i += 100) {
        const batch = keys.slice(i, i + 100);
        const delRes = await this.execRedisCommand(['DEL', ...batch], 600);
        if (delRes.ok) {
          const deletedCount = Number.parseInt(delRes.value ?? '0', 10);
          redisCleared += Number.isFinite(deletedCount) ? deletedCount : batch.length;
        }
      }

      cursor = nextCursor;
      if (cursor === '0') break;
    }

    return { prefix, memoryCleared, redisCleared, redisReachable };
  }
}
