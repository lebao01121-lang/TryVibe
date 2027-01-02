import { DbCircuitOpenError, DbPoolCircuitBreaker, type DbCircuitState } from '@atelier/db-client';

export type CircuitState = DbCircuitState;

export interface CircuitBreakerOptions {
  name?: string;
  failureThreshold?: number;
  cooldownMs?: number;
  halfOpenMaxAttempts?: number;
}

export interface CircuitBreakerSnapshot {
  name: string;
  state: CircuitState;
  consecutiveFailures: number;
  failureThreshold: number;
  cooldownMs: number;
  openedAt: number | null;
  totalSuccesses: number;
  totalFailures: number;
}

export class CircuitBreakerOpenError extends Error {
  public readonly circuitName: string;
  public readonly retryAfterMs: number;

  constructor(circuitName: string, retryAfterMs: number) {
    super(`Circuit breaker "${circuitName}" is OPEN. Retry after ${Math.max(0, retryAfterMs)}ms.`);
    this.name = 'CircuitBreakerOpenError';
    this.circuitName = circuitName;
    this.retryAfterMs = Math.max(0, retryAfterMs);
  }
}

/** Thin adapter reusing `@atelier/db-client`'s canonical `DbPoolCircuitBreaker` state machine. */
export class CircuitBreaker {
  private readonly inner: DbPoolCircuitBreaker;

  constructor(options: CircuitBreakerOptions = {}) {
    this.inner = new DbPoolCircuitBreaker({
      name: options.name ?? 'default-circuit',
      maxConcurrent: Number.MAX_SAFE_INTEGER,
      failureThreshold: Math.max(1, Math.floor(options.failureThreshold ?? 3)),
      resetTimeoutMs: Math.max(100, Math.floor(options.cooldownMs ?? 30_000)),
      halfOpenMaxProbes: Math.max(1, Math.floor(options.halfOpenMaxAttempts ?? 1)),
    });
  }

  public getState(now = Date.now()): CircuitState { return this.inner.getState(now); }

  public getSnapshot(now = Date.now()): CircuitBreakerSnapshot {
    const s = this.inner.getSnapshot(now);
    return {
      name: s.name, state: s.state, consecutiveFailures: s.consecutiveFailures,
      failureThreshold: s.failureThreshold, cooldownMs: s.resetTimeoutMs,
      openedAt: s.openedAtMs, totalSuccesses: s.totalSucceeded, totalFailures: s.totalFailed,
    };
  }

  public async execute<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await this.inner.execute(operation);
    } catch (error) {
      if (error instanceof DbCircuitOpenError) {
        throw new CircuitBreakerOpenError(this.inner.name, error.retryAfterMs > 0 ? error.retryAfterMs : this.inner.resetTimeoutMs);
      }
      throw error;
    }
  }

  public recordSuccess(): void { this.inner.recordSuccess(); }
  public recordFailure(now = Date.now()): void { this.inner.recordFailure(now); }
  public forceOpen(now = Date.now()): void { this.inner.forceOpen(now); }
  public reset(): void { this.inner.reset(); }
}
