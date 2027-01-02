import os from 'node:os';

/**
 * 4-tier priority levels for single-instance local Ollama scheduling
 * (protecting realtime customer chat on constrained 16 GB Unified RAM hosts).
 *
 * Lower numeric value = strictly higher priority:
 * `P0_REALTIME_CHAT > P1_AGENT_WHISPER > P2_VISION_AND_BI > P3_SHADOW_LEARNING`.
 */
export const OllamaRequestPriority = {
  P0_REALTIME_CHAT: 0,
  P1_AGENT_WHISPER: 1,
  P2_VISION_AND_BI: 2,
  P3_SHADOW_LEARNING: 3,
} as const;

export type OllamaRequestPriority =
  (typeof OllamaRequestPriority)[keyof typeof OllamaRequestPriority];

export const OLLAMA_PRIORITY_LEVELS: readonly OllamaRequestPriority[] = [
  OllamaRequestPriority.P0_REALTIME_CHAT,
  OllamaRequestPriority.P1_AGENT_WHISPER,
  OllamaRequestPriority.P2_VISION_AND_BI,
  OllamaRequestPriority.P3_SHADOW_LEARNING,
] as const;

export const DEFAULT_OLLAMA_QUEUE_MAX_SIZE = 32;
export const OLLAMA_CONSTRAINED_RAM_GIB = 16.5;

export type OllamaQueueOverloadedReason =
  | 'QUEUE_FULL'
  | 'WAIT_TIMEOUT'
  | 'CLEARED';

export interface OllamaQueueOverloadedErrorDetails {
  priority: OllamaRequestPriority;
  reason: OllamaQueueOverloadedReason;
  queuedTotal: number;
  maxQueueSize: number;
  waitMs?: number;
  message?: string;
}

export class OllamaQueueOverloadedError extends Error {
  public readonly code = 'OLLAMA_QUEUE_OVERLOADED' as const;
  public readonly priority: OllamaRequestPriority;
  public readonly reason: OllamaQueueOverloadedReason;
  public readonly queuedTotal: number;
  public readonly maxQueueSize: number;
  public readonly waitMs?: number;

  constructor(details: OllamaQueueOverloadedErrorDetails) {
    const defaultMessage =
      details.reason === 'WAIT_TIMEOUT'
        ? `Ollama priority queue wait timed out after ${details.waitMs ?? 0}ms (priority=P${details.priority}, queued=${details.queuedTotal}/${details.maxQueueSize}).`
        : details.reason === 'CLEARED'
          ? `Ollama priority queue was cleared while task was waiting (priority=P${details.priority}).`
          : `Ollama priority queue is overloaded (${details.queuedTotal}/${details.maxQueueSize} waiting, rejected priority=P${details.priority}).`;

    super(details.message ?? defaultMessage);
    this.name = 'OllamaQueueOverloadedError';
    this.priority = details.priority;
    this.reason = details.reason;
    this.queuedTotal = details.queuedTotal;
    this.maxQueueSize = details.maxQueueSize;
    this.waitMs = details.waitMs;
  }
}

export interface OllamaPriorityQueueOptions {
  /**
   * Maximum concurrent in-flight Ollama requests.
   * Defaults to `OLLAMA_MAX_CONCURRENT_REQUESTS` env, or `1` when `os.totalmem() <= 16.5 GiB`
   * and `2` when `> 16.5 GiB`.
   */
  maxConcurrency?: number;
  /** Maximum waiting tasks across all priority levels (default: 32). */
  maxQueueSize?: number;
  /** Optional default wait timeout in milliseconds for queued tasks. */
  defaultMaxWaitMs?: number;
}

export interface OllamaQueueEnqueueOptions {
  /** Priority tier (defaults to `OllamaRequestPriority.P0_REALTIME_CHAT`). */
  priority?: OllamaRequestPriority;
  /** Maximum milliseconds this task may wait in the queue before rejecting with `OllamaQueueOverloadedError`. */
  maxWaitMs?: number;
  /** Optional `AbortSignal` to cancel this task while queued. */
  signal?: AbortSignal;
}

export interface OllamaQueueLease {
  readonly priority: OllamaRequestPriority;
  readonly waitMs: number;
  /** Idempotently releases the acquired concurrency slot back to the queue. */
  release(): void;
}

export interface OllamaPriorityQueueStats {
  maxConcurrency: number;
  active: number;
  queuedTotal: number;
  queuedByPriority: Record<OllamaRequestPriority, number>;
  completed: number;
  rejected: number;
  avgWaitMs: number;
}

interface PendingQueueEntry {
  readonly priority: OllamaRequestPriority;
  readonly enqueuedAt: number;
  readonly resolve: (lease: OllamaQueueLease) => void;
  readonly reject: (error: Error) => void;
  settled: boolean;
  timer?: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
}

/**
 * Resolves the safe default concurrency cap for local Ollama:
 * - Explicit valid `OLLAMA_MAX_CONCURRENT_REQUESTS` env (`>= 1`) wins.
 * - Otherwise `1` when host total memory is `<= 16.5 GiB` (prevents KV-cache thrashing on 16 GB RAM).
 * - Otherwise `2` when host total memory is `> 16.5 GiB`.
 */
export function resolveDefaultOllamaMaxConcurrency(
  totalMemBytes: number = os.totalmem(),
  envValue: string | undefined = process.env.OLLAMA_MAX_CONCURRENT_REQUESTS,
): number {
  const rawEnv = (envValue ?? '').trim();
  if (rawEnv) {
    const parsed = Number(rawEnv);
    if (Number.isFinite(parsed) && parsed >= 1) {
      return Math.floor(parsed);
    }
  }
  const totalRamGib = totalMemBytes / (1024 * 1024 * 1024);
  return totalRamGib <= OLLAMA_CONSTRAINED_RAM_GIB ? 1 : 2;
}

function normalizePriority(
  priority: OllamaRequestPriority | undefined,
): OllamaRequestPriority {
  if (
    priority === OllamaRequestPriority.P0_REALTIME_CHAT ||
    priority === OllamaRequestPriority.P1_AGENT_WHISPER ||
    priority === OllamaRequestPriority.P2_VISION_AND_BI ||
    priority === OllamaRequestPriority.P3_SHADOW_LEARNING
  ) {
    return priority;
  }
  if (typeof priority === 'number' && Number.isFinite(priority)) {
    const clamped = Math.min(3, Math.max(0, Math.trunc(priority)));
    return clamped as OllamaRequestPriority;
  }
  return OllamaRequestPriority.P0_REALTIME_CHAT;
}

function createAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  const message =
    typeof signal.reason === 'string' && signal.reason.trim()
      ? signal.reason.trim()
      : 'Ollama priority queue task was aborted while waiting.';
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

/**
 * Strict 4-tier priority bulkhead & queue for single-instance local Ollama inference.
 *
 * Guarantees:
 * - Strict priority ordering (`P0 > P1 > P2 > P3`) with FIFO ordering within each tier.
 * - Strict idle-only gate for `P3_SHADOW_LEARNING`: a `P3` task only starts when
 *   `active === 0` AND zero `P0..P2` tasks are waiting (never runs concurrently with `P0..P2`
 *   or another `P3` even when `maxConcurrency > 1`).
 * - Cooperative yielding via `hasHigherPriorityPending(priority)`.
 * - Bounded queue size (`maxQueueSize`), per-task `maxWaitMs`, and `AbortSignal` cancellation.
 */
export class OllamaPriorityQueue {
  private readonly maxConcurrency: number;
  private readonly maxQueueSize: number;
  private readonly defaultMaxWaitMs?: number;

  private readonly buckets: Record<OllamaRequestPriority, PendingQueueEntry[]> = {
    [OllamaRequestPriority.P0_REALTIME_CHAT]: [],
    [OllamaRequestPriority.P1_AGENT_WHISPER]: [],
    [OllamaRequestPriority.P2_VISION_AND_BI]: [],
    [OllamaRequestPriority.P3_SHADOW_LEARNING]: [],
  };

  private readonly activeByPriority: Record<OllamaRequestPriority, number> = {
    [OllamaRequestPriority.P0_REALTIME_CHAT]: 0,
    [OllamaRequestPriority.P1_AGENT_WHISPER]: 0,
    [OllamaRequestPriority.P2_VISION_AND_BI]: 0,
    [OllamaRequestPriority.P3_SHADOW_LEARNING]: 0,
  };

  private active = 0;
  private completed = 0;
  private rejected = 0;
  private dispatchedCount = 0;
  private totalWaitMs = 0;
  private drainWaiters: Array<() => void> = [];

  constructor(options: OllamaPriorityQueueOptions = {}) {
    this.maxConcurrency =
      typeof options.maxConcurrency === 'number' &&
      Number.isFinite(options.maxConcurrency)
        ? Math.max(1, Math.floor(options.maxConcurrency))
        : resolveDefaultOllamaMaxConcurrency();

    this.maxQueueSize =
      typeof options.maxQueueSize === 'number' &&
      Number.isFinite(options.maxQueueSize)
        ? Math.max(0, Math.floor(options.maxQueueSize))
        : DEFAULT_OLLAMA_QUEUE_MAX_SIZE;

    this.defaultMaxWaitMs =
      typeof options.defaultMaxWaitMs === 'number' &&
      Number.isFinite(options.defaultMaxWaitMs) &&
      options.defaultMaxWaitMs >= 0
        ? options.defaultMaxWaitMs
        : undefined;
  }

  public getMaxConcurrency(): number {
    return this.maxConcurrency;
  }

  public getMaxQueueSize(): number {
    return this.maxQueueSize;
  }

  /**
   * Returns `true` if any task with strictly higher priority (`p < priority`) is currently
   * queued OR actively executing, allowing long-running background jobs (such as P3 Shadow
   * Learning batches) to cooperatively yield before starting their next inference step.
   */
  public hasHigherPriorityPending(priority: OllamaRequestPriority): boolean {
    const normalized = normalizePriority(priority);
    for (let p = 0; p < normalized; p += 1) {
      const level = p as OllamaRequestPriority;
      if (this.buckets[level].length > 0 || this.activeByPriority[level] > 0) {
        return true;
      }
    }
    return false;
  }

  /**
   * Acquires an execution lease according to strict priority scheduling and the P3 idle-only gate.
   * Callers MUST invoke `lease.release()` in a `finally` block (used by streaming calls).
   */
  public acquire(
    options: OllamaQueueEnqueueOptions = {},
  ): Promise<OllamaQueueLease> {
    const priority = normalizePriority(options.priority);
    if (options.signal?.aborted) {
      this.rejected += 1;
      return Promise.reject(createAbortError(options.signal));
    }

    const immediate = this.tryAcquireImmediate(priority);
    if (immediate) {
      return Promise.resolve(immediate);
    }

    return this.enqueueDeferred(priority, options);
  }

  /**
   * Executes `task` once a priority slot is granted, automatically releasing the slot
   * when `task` resolves or rejects.
   */
  public enqueue<T>(
    task: () => Promise<T> | T,
    options: OllamaQueueEnqueueOptions = {},
  ): Promise<T> {
    const priority = normalizePriority(options.priority);
    if (options.signal?.aborted) {
      this.rejected += 1;
      return Promise.reject(createAbortError(options.signal));
    }

    const immediate = this.tryAcquireImmediate(priority);
    if (immediate) {
      return this.runWithLease(task, immediate);
    }

    return this.enqueueDeferred(priority, options).then((lease) =>
      this.runWithLease(task, lease),
    );
  }

  public getStats(): OllamaPriorityQueueStats {
    const p0 = this.buckets[OllamaRequestPriority.P0_REALTIME_CHAT].length;
    const p1 = this.buckets[OllamaRequestPriority.P1_AGENT_WHISPER].length;
    const p2 = this.buckets[OllamaRequestPriority.P2_VISION_AND_BI].length;
    const p3 = this.buckets[OllamaRequestPriority.P3_SHADOW_LEARNING].length;

    return {
      maxConcurrency: this.maxConcurrency,
      active: this.active,
      queuedTotal: p0 + p1 + p2 + p3,
      queuedByPriority: {
        [OllamaRequestPriority.P0_REALTIME_CHAT]: p0,
        [OllamaRequestPriority.P1_AGENT_WHISPER]: p1,
        [OllamaRequestPriority.P2_VISION_AND_BI]: p2,
        [OllamaRequestPriority.P3_SHADOW_LEARNING]: p3,
      },
      completed: this.completed,
      rejected: this.rejected,
      avgWaitMs:
        this.dispatchedCount === 0
          ? 0
          : Number((this.totalWaitMs / this.dispatchedCount).toFixed(2)),
    };
  }

  /**
   * Resolves once all currently active and queued tasks have finished (`active === 0 && queuedTotal === 0`).
   */
  public drain(): Promise<void> {
    if (this.active === 0 && this.getQueuedTotal() === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.drainWaiters.push(resolve);
    });
  }

  /**
   * Rejects and removes all queued (not-yet-started) tasks with `OllamaQueueOverloadedError`.
   * In-flight tasks are allowed to finish normally. Returns the number of cleared tasks.
   */
  public clear(reason?: string): number {
    const queuedBeforeClear = this.getQueuedTotal();
    let clearedCount = 0;

    for (const level of OLLAMA_PRIORITY_LEVELS) {
      const bucket = this.buckets[level];
      while (bucket.length > 0) {
        const entry = bucket.shift()!;
        if (entry.settled) {
          continue;
        }
        this.cleanupEntry(entry);
        entry.settled = true;
        this.rejected += 1;
        clearedCount += 1;
        entry.reject(
          new OllamaQueueOverloadedError({
            priority: entry.priority,
            reason: 'CLEARED',
            queuedTotal: queuedBeforeClear,
            maxQueueSize: this.maxQueueSize,
            message: reason,
          }),
        );
      }
    }

    this.maybeResolveDrainWaiters();
    return clearedCount;
  }

  private getQueuedTotal(): number {
    return (
      this.buckets[OllamaRequestPriority.P0_REALTIME_CHAT].length +
      this.buckets[OllamaRequestPriority.P1_AGENT_WHISPER].length +
      this.buckets[OllamaRequestPriority.P2_VISION_AND_BI].length +
      this.buckets[OllamaRequestPriority.P3_SHADOW_LEARNING].length
    );
  }

  private hasWaitingNonIdle(): boolean {
    return (
      this.buckets[OllamaRequestPriority.P0_REALTIME_CHAT].length > 0 ||
      this.buckets[OllamaRequestPriority.P1_AGENT_WHISPER].length > 0 ||
      this.buckets[OllamaRequestPriority.P2_VISION_AND_BI].length > 0
    );
  }

  private canStartImmediately(priority: OllamaRequestPriority): boolean {
    if (priority === OllamaRequestPriority.P3_SHADOW_LEARNING) {
      return (
        this.active === 0 &&
        this.maxConcurrency > 0 &&
        this.getQueuedTotal() === 0
      );
    }

    if (this.active >= this.maxConcurrency) {
      return false;
    }

    for (let p = 0; p <= priority; p += 1) {
      if (this.buckets[p as OllamaRequestPriority].length > 0) {
        return false;
      }
    }
    return true;
  }

  private tryAcquireImmediate(
    priority: OllamaRequestPriority,
  ): OllamaQueueLease | null {
    if (!this.canStartImmediately(priority)) {
      return null;
    }
    return this.grantSlot(priority, 0);
  }

  private enqueueDeferred(
    priority: OllamaRequestPriority,
    options: OllamaQueueEnqueueOptions,
  ): Promise<OllamaQueueLease> {
    const queuedTotal = this.getQueuedTotal();
    if (queuedTotal >= this.maxQueueSize) {
      this.rejected += 1;
      return Promise.reject(
        new OllamaQueueOverloadedError({
          priority,
          reason: 'QUEUE_FULL',
          queuedTotal,
          maxQueueSize: this.maxQueueSize,
        }),
      );
    }

    const effectiveMaxWaitMs =
      typeof options.maxWaitMs === 'number' && Number.isFinite(options.maxWaitMs)
        ? options.maxWaitMs
        : this.defaultMaxWaitMs;

    if (effectiveMaxWaitMs !== undefined && effectiveMaxWaitMs <= 0) {
      this.rejected += 1;
      return Promise.reject(
        new OllamaQueueOverloadedError({
          priority,
          reason: 'WAIT_TIMEOUT',
          queuedTotal,
          maxQueueSize: this.maxQueueSize,
          waitMs: 0,
        }),
      );
    }

    return new Promise<OllamaQueueLease>((resolve, reject) => {
      const entry: PendingQueueEntry = {
        priority,
        enqueuedAt: Date.now(),
        resolve,
        reject,
        settled: false,
        signal: options.signal,
      };

      if (effectiveMaxWaitMs !== undefined) {
        entry.timer = setTimeout(() => {
          if (entry.settled) {
            return;
          }
          this.removeEntry(entry);
          this.cleanupEntry(entry);
          entry.settled = true;
          this.rejected += 1;
          const waitedMs = Math.max(0, Date.now() - entry.enqueuedAt);
          entry.reject(
            new OllamaQueueOverloadedError({
              priority: entry.priority,
              reason: 'WAIT_TIMEOUT',
              queuedTotal: this.getQueuedTotal(),
              maxQueueSize: this.maxQueueSize,
              waitMs: waitedMs,
            }),
          );
          this.dispatch();
          this.maybeResolveDrainWaiters();
        }, effectiveMaxWaitMs);
      }

      if (options.signal) {
        const onAbort = () => {
          if (entry.settled) {
            return;
          }
          this.removeEntry(entry);
          this.cleanupEntry(entry);
          entry.settled = true;
          this.rejected += 1;
          entry.reject(createAbortError(options.signal!));
          this.dispatch();
          this.maybeResolveDrainWaiters();
        };
        entry.onAbort = onAbort;
        options.signal.addEventListener('abort', onAbort, { once: true });
      }

      this.buckets[priority].push(entry);
      this.dispatch();
    });
  }

  private removeEntry(entry: PendingQueueEntry): void {
    const bucket = this.buckets[entry.priority];
    const idx = bucket.indexOf(entry);
    if (idx !== -1) {
      bucket.splice(idx, 1);
    }
  }

  private cleanupEntry(entry: PendingQueueEntry): void {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener('abort', entry.onAbort);
      entry.onAbort = undefined;
    }
  }

  private grantSlot(
    priority: OllamaRequestPriority,
    waitMs: number,
  ): OllamaQueueLease {
    this.active += 1;
    this.activeByPriority[priority] += 1;
    this.dispatchedCount += 1;
    this.totalWaitMs += Math.max(0, waitMs);

    let released = false;
    return {
      priority,
      waitMs: Math.max(0, waitMs),
      release: () => {
        if (released) {
          return;
        }
        released = true;
        this.active = Math.max(0, this.active - 1);
        this.activeByPriority[priority] = Math.max(
          0,
          this.activeByPriority[priority] - 1,
        );
        this.completed += 1;
        this.dispatch();
        this.maybeResolveDrainWaiters();
      },
    };
  }

  private dequeueNextNonIdle(): PendingQueueEntry | undefined {
    for (const level of [
      OllamaRequestPriority.P0_REALTIME_CHAT,
      OllamaRequestPriority.P1_AGENT_WHISPER,
      OllamaRequestPriority.P2_VISION_AND_BI,
    ] as const) {
      const bucket = this.buckets[level];
      while (bucket.length > 0) {
        const entry = bucket.shift()!;
        if (!entry.settled) {
          return entry;
        }
      }
    }
    return undefined;
  }

  private dispatch(): void {
    // 1. Always dispatch P0 -> P1 -> P2 first while concurrency slots are open.
    while (this.active < this.maxConcurrency) {
      const next = this.dequeueNextNonIdle();
      if (!next) {
        break;
      }
      this.startEntry(next);
    }

    // 2. Strict idle-only gate for P3_SHADOW_LEARNING:
    //    only start when active === 0 AND zero P0..P2 tasks are waiting.
    if (
      this.active === 0 &&
      this.maxConcurrency > 0 &&
      !this.hasWaitingNonIdle()
    ) {
      const p3Bucket = this.buckets[OllamaRequestPriority.P3_SHADOW_LEARNING];
      while (p3Bucket.length > 0) {
        const nextP3 = p3Bucket.shift()!;
        if (!nextP3.settled) {
          this.startEntry(nextP3);
          break;
        }
      }
    }
  }

  private startEntry(entry: PendingQueueEntry): void {
    this.cleanupEntry(entry);
    entry.settled = true;
    const waitMs = Math.max(0, Date.now() - entry.enqueuedAt);
    const lease = this.grantSlot(entry.priority, waitMs);
    entry.resolve(lease);
  }

  private runWithLease<T>(
    task: () => Promise<T> | T,
    lease: OllamaQueueLease,
  ): Promise<T> {
    let result: Promise<T> | T;
    try {
      result = task();
    } catch (error) {
      lease.release();
      return Promise.reject(error);
    }
    return Promise.resolve(result).finally(() => {
      lease.release();
    });
  }

  private maybeResolveDrainWaiters(): void {
    if (
      this.active === 0 &&
      this.getQueuedTotal() === 0 &&
      this.drainWaiters.length > 0
    ) {
      const waiters = this.drainWaiters;
      this.drainWaiters = [];
      for (const resolve of waiters) {
        resolve();
      }
    }
  }
}

let sharedOllamaPriorityQueue: OllamaPriorityQueue | null = null;

/**
 * Returns an optional process-wide shared `OllamaPriorityQueue` instance for applications
 * that instantiate multiple `OllamaModelClient` objects targeting the same local Ollama daemon.
 */
export function getSharedOllamaPriorityQueue(): OllamaPriorityQueue {
  if (!sharedOllamaPriorityQueue) {
    sharedOllamaPriorityQueue = new OllamaPriorityQueue();
  }
  return sharedOllamaPriorityQueue;
}

/** Resets the optional process-wide shared queue (primarily for tests). */
export function resetSharedOllamaPriorityQueue(): void {
  if (sharedOllamaPriorityQueue) {
    sharedOllamaPriorityQueue.clear('Shared Ollama priority queue reset.');
    sharedOllamaPriorityQueue = null;
  }
}
