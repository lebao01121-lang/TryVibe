import type { AtelierDbClient, AtelierDbExecutor, AtelierQueryResult } from './pg-client';

export type DbCircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface DbPoolCircuitBreakerOptions {
  /** Logical identifier included in errors and diagnostic snapshots. Default: `'db-pool'`. */
  name?: string;
  /**
   * Maximum concurrent in-flight DB operations permitted through this guard.
   * Default `8` leaves 2 connection slots of headroom on `pg.Pool` (`max=10`)
   * for healthchecks, outbox relays, and administrative queries.
   */
  maxConcurrent?: number;
  /** Consecutive failures required in `CLOSED` state to trip the circuit `OPEN`. Default: `5`. */
  failureThreshold?: number;
  /** Cooldown window in milliseconds before `OPEN` transitions to `HALF_OPEN`. Default: `15_000`. */
  resetTimeoutMs?: number;
  /**
   * Maximum probe executions permitted in `HALF_OPEN` state (and required consecutive successes
   * to close the circuit back to `CLOSED`). Default: `2`.
   */
  halfOpenMaxProbes?: number;
  /** Injectable monotonic/wall clock in milliseconds (for deterministic testing). Default: `Date.now`. */
  nowMs?: () => number;
  /**
   * Optional classifier determining whether a thrown error represents a DB/infrastructure failure
   * that should count toward tripping the breaker. Return `false` for expected domain errors
   * (e.g., 409 insufficient stock) so business rejections do not trip the DB circuit.
   * Default: `() => true`.
   */
  isFailure?: (error: unknown) => boolean;
}

export interface DbPoolCircuitBreakerSnapshot {
  name: string;
  state: DbCircuitState;
  activeConcurrent: number;
  peakConcurrent: number;
  maxConcurrent: number;
  consecutiveFailures: number;
  failureThreshold: number;
  resetTimeoutMs: number;
  halfOpenMaxProbes: number;
  halfOpenInFlight: number;
  halfOpenSuccesses: number;
  totalExecuted: number;
  totalSucceeded: number;
  totalFailed: number;
  rejectedCircuitOpen: number;
  rejectedConcurrency: number;
  tripCount: number;
  openedAtMs: number | null;
  retryAfterMs: number;
  lastFailureAtMs: number | null;
  lastStateChangeAtMs: number;
}

export class DbCircuitOpenError extends Error {
  readonly statusCode = 503 as const;
  readonly code = 'DB_POOL_CIRCUIT_OPEN' as const;
  readonly breakerName: string;
  readonly retryAfterMs: number;

  constructor(breakerName: string, retryAfterMs: number, message?: string) {
    super(
      message ??
        `DB pool circuit breaker "${breakerName}" is OPEN; retry after ${Math.max(0, Math.ceil(retryAfterMs))}ms`,
    );
    this.name = 'DbCircuitOpenError';
    this.breakerName = breakerName;
    this.retryAfterMs = Math.max(0, retryAfterMs);
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class DbConcurrencyLimitError extends Error {
  readonly statusCode = 503 as const;
  readonly code = 'DB_POOL_CONCURRENCY_EXCEEDED' as const;
  readonly breakerName: string;
  readonly activeConcurrent: number;
  readonly maxConcurrent: number;

  constructor(
    breakerName: string,
    activeConcurrent: number,
    maxConcurrent: number,
    message?: string,
  ) {
    super(
      message ??
        `DB pool concurrency limit exceeded for "${breakerName}" (${activeConcurrent}/${maxConcurrent} active)`,
    );
    this.name = 'DbConcurrencyLimitError';
    this.breakerName = breakerName;
    this.activeConcurrent = activeConcurrent;
    this.maxConcurrent = maxConcurrent;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

function assertPositiveInt(value: number, fieldName: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${fieldName} must be an integer >= 1 (received ${String(value)})`);
  }
  return value;
}

function assertNonNegativeInt(value: number, fieldName: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${fieldName} must be an integer >= 0 (received ${String(value)})`);
  }
  return value;
}

/**
 * Concurrency guard + three-state (`CLOSED -> OPEN -> HALF_OPEN`) circuit breaker
 * designed to protect PostgreSQL `pg.Pool` (`max=10`) from Flash Sale / Redis-outage
 * fallback storms by failing fast with HTTP 503 typed errors instead of exhausting connections.
 */
export class DbPoolCircuitBreaker {
  readonly name: string;
  readonly maxConcurrent: number;
  readonly failureThreshold: number;
  readonly resetTimeoutMs: number;
  readonly halfOpenMaxProbes: number;

  private readonly nowMs: () => number;
  private readonly isFailure: (error: unknown) => boolean;

  private state: DbCircuitState = 'CLOSED';
  private stateEpoch = 0;
  private activeConcurrent = 0;
  private peakConcurrent = 0;
  private consecutiveFailures = 0;
  private halfOpenInFlight = 0;
  private halfOpenSuccesses = 0;
  private totalExecuted = 0;
  private totalSucceeded = 0;
  private totalFailed = 0;
  private rejectedCircuitOpen = 0;
  private rejectedConcurrency = 0;
  private tripCount = 0;
  private openedAtMs: number | null = null;
  private lastFailureAtMs: number | null = null;
  private lastStateChangeAtMs: number;

  constructor(options: DbPoolCircuitBreakerOptions = {}) {
    this.name = options.name?.trim() || 'db-pool';
    this.maxConcurrent = assertPositiveInt(options.maxConcurrent ?? 8, 'maxConcurrent');
    this.failureThreshold = assertPositiveInt(options.failureThreshold ?? 5, 'failureThreshold');
    this.resetTimeoutMs = assertNonNegativeInt(options.resetTimeoutMs ?? 15_000, 'resetTimeoutMs');
    this.halfOpenMaxProbes = assertPositiveInt(
      options.halfOpenMaxProbes ?? 2,
      'halfOpenMaxProbes',
    );
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.isFailure = options.isFailure ?? (() => true);
    this.lastStateChangeAtMs = this.nowMs();
  }

  private syncStateFromClock(now = this.nowMs()): void {
    if (this.state !== 'OPEN' || this.openedAtMs === null) {
      return;
    }
    if (now - this.openedAtMs >= this.resetTimeoutMs) {
      this.state = 'HALF_OPEN';
      this.stateEpoch += 1;
      this.halfOpenInFlight = 0;
      this.halfOpenSuccesses = 0;
      this.lastStateChangeAtMs = now;
    }
  }

  private computeRetryAfterMs(now: number): number {
    if (this.state !== 'OPEN' || this.openedAtMs === null) {
      return 0;
    }
    return Math.max(0, this.resetTimeoutMs - (now - this.openedAtMs));
  }

  private tripOpen(now: number): void {
    this.state = 'OPEN';
    this.stateEpoch += 1;
    this.openedAtMs = now;
    this.halfOpenSuccesses = 0;
    this.tripCount += 1;
    this.lastStateChangeAtMs = now;
  }

  private closeCircuit(now: number): void {
    this.state = 'CLOSED';
    this.stateEpoch += 1;
    this.consecutiveFailures = 0;
    this.openedAtMs = null;
    this.halfOpenSuccesses = 0;
    this.lastStateChangeAtMs = now;
  }

  getState(now = this.nowMs()): DbCircuitState {
    this.syncStateFromClock(now);
    return this.state;
  }

  getSnapshot(now = this.nowMs()): DbPoolCircuitBreakerSnapshot {
    this.syncStateFromClock(now);
    return {
      name: this.name,
      state: this.state,
      activeConcurrent: this.activeConcurrent,
      peakConcurrent: this.peakConcurrent,
      maxConcurrent: this.maxConcurrent,
      consecutiveFailures: this.consecutiveFailures,
      failureThreshold: this.failureThreshold,
      resetTimeoutMs: this.resetTimeoutMs,
      halfOpenMaxProbes: this.halfOpenMaxProbes,
      halfOpenInFlight: this.halfOpenInFlight,
      halfOpenSuccesses: this.halfOpenSuccesses,
      totalExecuted: this.totalExecuted,
      totalSucceeded: this.totalSucceeded,
      totalFailed: this.totalFailed,
      rejectedCircuitOpen: this.rejectedCircuitOpen,
      rejectedConcurrency: this.rejectedConcurrency,
      tripCount: this.tripCount,
      openedAtMs: this.openedAtMs,
      retryAfterMs: this.computeRetryAfterMs(now),
      lastFailureAtMs: this.lastFailureAtMs,
      lastStateChangeAtMs: this.lastStateChangeAtMs,
    };
  }

  forceOpen(now = this.nowMs()): void {
    this.tripOpen(now);
    this.halfOpenInFlight = 0;
  }

  recordSuccess(now = this.nowMs()): void {
    this.totalSucceeded += 1;
    this.closeCircuit(now);
    this.halfOpenInFlight = 0;
  }

  recordFailure(now = this.nowMs()): void {
    this.syncStateFromClock(now);
    this.totalFailed += 1;
    this.lastFailureAtMs = now;
    this.consecutiveFailures += 1;
    if (this.state === 'HALF_OPEN' || this.consecutiveFailures >= this.failureThreshold) {
      this.tripOpen(now);
      this.halfOpenInFlight = 0;
    }
  }

  /**
   * Manually resets circuit state and counters back to `CLOSED`.
   * Preserves `activeConcurrent` if called while operations are still draining.
   */
  reset(): void {
    const now = this.nowMs();
    this.state = 'CLOSED';
    this.stateEpoch += 1;
    this.consecutiveFailures = 0;
    this.halfOpenInFlight = 0;
    this.halfOpenSuccesses = 0;
    this.openedAtMs = null;
    this.lastStateChangeAtMs = now;
  }

  async execute<T>(task: () => Promise<T>): Promise<T> {
    this.syncStateFromClock();
    const now = this.nowMs();

    if (this.state === 'OPEN') {
      this.rejectedCircuitOpen += 1;
      throw new DbCircuitOpenError(this.name, this.computeRetryAfterMs(now));
    }

    if (this.activeConcurrent >= this.maxConcurrent) {
      this.rejectedConcurrency += 1;
      throw new DbConcurrencyLimitError(this.name, this.activeConcurrent, this.maxConcurrent);
    }

    let isHalfOpenProbe = false;
    if (this.state === 'HALF_OPEN') {
      if (this.halfOpenInFlight + this.halfOpenSuccesses >= this.halfOpenMaxProbes) {
        this.rejectedCircuitOpen += 1;
        throw new DbCircuitOpenError(
          this.name,
          0,
          `DB pool circuit breaker "${this.name}" is HALF_OPEN and probe budget (${this.halfOpenMaxProbes}) is saturated`,
        );
      }
      isHalfOpenProbe = true;
      this.halfOpenInFlight += 1;
    }

    const entryEpoch = this.stateEpoch;
    this.activeConcurrent += 1;
    if (this.activeConcurrent > this.peakConcurrent) {
      this.peakConcurrent = this.activeConcurrent;
    }
    this.totalExecuted += 1;

    try {
      const result = await task();
      this.totalSucceeded += 1;

      if (isHalfOpenProbe) {
        if (this.state === 'HALF_OPEN' && this.stateEpoch === entryEpoch) {
          this.halfOpenSuccesses += 1;
          if (this.halfOpenSuccesses >= this.halfOpenMaxProbes) {
            this.closeCircuit(this.nowMs());
          }
        }
      } else if (this.state === 'CLOSED' && this.stateEpoch === entryEpoch) {
        this.consecutiveFailures = 0;
      }

      return result;
    } catch (error) {
      const countsAsFailure =
        !(error instanceof DbCircuitOpenError) &&
        !(error instanceof DbConcurrencyLimitError) &&
        this.isFailure(error);

      if (countsAsFailure) {
        const failTime = this.nowMs();
        this.totalFailed += 1;
        this.lastFailureAtMs = failTime;

        if (isHalfOpenProbe) {
          if (this.state === 'HALF_OPEN' && this.stateEpoch === entryEpoch) {
            this.tripOpen(failTime);
          }
        } else if (this.state === 'CLOSED' && this.stateEpoch === entryEpoch) {
          this.consecutiveFailures += 1;
          if (this.consecutiveFailures >= this.failureThreshold) {
            this.tripOpen(failTime);
          }
        }
      } else if (isHalfOpenProbe && this.state === 'HALF_OPEN' && this.stateEpoch === entryEpoch) {
        // Non-infrastructure domain errors still confirm DB pool reachability during recovery probing.
        this.halfOpenSuccesses += 1;
        if (this.halfOpenSuccesses >= this.halfOpenMaxProbes) {
          this.closeCircuit(this.nowMs());
        }
      }

      throw error;
    } finally {
      this.activeConcurrent = Math.max(0, this.activeConcurrent - 1);
      if (isHalfOpenProbe) {
        this.halfOpenInFlight = Math.max(0, this.halfOpenInFlight - 1);
      }
    }
  }
}

/**
 * Wraps an `AtelierDbClient` so `query`, `exec`, and `transaction` calls are protected
 * by the given `DbPoolCircuitBreaker` (preventing pool saturation during fallback spikes).
 */
export function withDbCircuitBreaker(
  client: AtelierDbClient,
  breaker: DbPoolCircuitBreaker,
): AtelierDbClient {
  return {
    mode: client.mode,
    dbName: client.dbName,
    dataDir: client.dataDir,
    query<T = Record<string, unknown>>(
      sql: string,
      params?: unknown[],
    ): Promise<AtelierQueryResult<T>> {
      return breaker.execute(() => client.query<T>(sql, params));
    },
    exec(sql: string): Promise<void> {
      return breaker.execute(() => client.exec(sql));
    },
    transaction<T>(fn: (tx: AtelierDbExecutor) => Promise<T>): Promise<T> {
      return breaker.execute(() => client.transaction(fn));
    },
    close(): Promise<void> {
      return client.close();
    },
  };
}
