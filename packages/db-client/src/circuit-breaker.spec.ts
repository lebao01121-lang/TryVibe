import { describe, expect, it, vi } from 'vitest';
import {
  DbCircuitOpenError,
  DbConcurrencyLimitError,
  DbPoolCircuitBreaker,
  withDbCircuitBreaker,
  type AtelierDbClient,
} from './index';

function createDeferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('@atelier/db-client — DbPoolCircuitBreaker', () => {
  it('transitions CLOSED -> OPEN -> HALF_OPEN -> CLOSED using injectable clock and tracks metrics', async () => {
    let now = 1_000_000;
    const breaker = new DbPoolCircuitBreaker({
      name: 'inventory-db-fallback',
      maxConcurrent: 8,
      failureThreshold: 3,
      resetTimeoutMs: 15_000,
      halfOpenMaxProbes: 2,
      nowMs: () => now,
    });

    expect(breaker.getState()).toBe('CLOSED');

    // Two failures followed by a success resets consecutiveFailures
    await expect(breaker.execute(() => Promise.reject(new Error('pg timeout 1')))).rejects.toThrow(
      'pg timeout 1',
    );
    await expect(breaker.execute(() => Promise.reject(new Error('pg timeout 2')))).rejects.toThrow(
      'pg timeout 2',
    );
    expect(breaker.getSnapshot().consecutiveFailures).toBe(2);
    expect(breaker.getState()).toBe('CLOSED');

    const okRes = await breaker.execute(async () => 'ok');
    expect(okRes).toBe('ok');
    expect(breaker.getSnapshot().consecutiveFailures).toBe(0);

    // Three consecutive failures trip CLOSED -> OPEN
    for (let i = 1; i <= 3; i += 1) {
      now += 100;
      await expect(
        breaker.execute(() => Promise.reject(new Error(`pg conn refused ${i}`))),
      ).rejects.toThrow(`pg conn refused ${i}`);
    }

    expect(breaker.getState()).toBe('OPEN');
    const openSnap = breaker.getSnapshot();
    expect(openSnap.tripCount).toBe(1);
    expect(openSnap.openedAtMs).toBe(now);
    expect(openSnap.retryAfterMs).toBe(15_000);
    expect(openSnap.totalFailed).toBe(5);
    expect(openSnap.totalSucceeded).toBe(1);

    // Requests arriving before resetTimeoutMs fail fast with DbCircuitOpenError (HTTP 503)
    now += 5_000;
    let caughtOpen: unknown;
    try {
      await breaker.execute(async () => 'should-not-run');
    } catch (err) {
      caughtOpen = err;
    }
    expect(caughtOpen).toBeInstanceOf(DbCircuitOpenError);
    const openErr = caughtOpen as DbCircuitOpenError;
    expect(openErr.statusCode).toBe(503);
    expect(openErr.code).toBe('DB_POOL_CIRCUIT_OPEN');
    expect(openErr.breakerName).toBe('inventory-db-fallback');
    expect(openErr.retryAfterMs).toBe(10_000);
    expect(breaker.getSnapshot().rejectedCircuitOpen).toBe(1);

    // Advance clock to resetTimeoutMs -> transitions OPEN -> HALF_OPEN
    now += 10_000;
    expect(breaker.getState()).toBe('HALF_OPEN');

    // First probe succeeds -> stays HALF_OPEN until halfOpenMaxProbes (2) succeed
    expect(await breaker.execute(async () => 'probe-1')).toBe('probe-1');
    expect(breaker.getState()).toBe('HALF_OPEN');
    expect(breaker.getSnapshot().halfOpenSuccesses).toBe(1);

    // Second probe succeeds -> transitions HALF_OPEN -> CLOSED
    expect(await breaker.execute(async () => 'probe-2')).toBe('probe-2');
    expect(breaker.getState()).toBe('CLOSED');

    const closedSnap = breaker.getSnapshot();
    expect(closedSnap.consecutiveFailures).toBe(0);
    expect(closedSnap.openedAtMs).toBeNull();
    expect(closedSnap.retryAfterMs).toBe(0);
    expect(closedSnap.totalExecuted).toBe(8);
    expect(closedSnap.totalSucceeded).toBe(3);
    expect(closedSnap.totalFailed).toBe(5);
    expect(closedSnap.activeConcurrent).toBe(0);
  });

  it('re-opens immediately on HALF_OPEN probe failure and enforces HALF_OPEN probe budget', async () => {
    let now = 50_000;
    const breaker = new DbPoolCircuitBreaker({
      name: 'order-db',
      failureThreshold: 2,
      resetTimeoutMs: 10_000,
      halfOpenMaxProbes: 2,
      nowMs: () => now,
    });

    await expect(breaker.execute(() => Promise.reject(new Error('err-1')))).rejects.toThrow();
    await expect(breaker.execute(() => Promise.reject(new Error('err-2')))).rejects.toThrow();
    expect(breaker.getState()).toBe('OPEN');

    // Move into HALF_OPEN
    now += 10_000;
    expect(breaker.getState()).toBe('HALF_OPEN');

    // Start 2 concurrent probes (fills halfOpenMaxProbes=2)
    const p1 = createDeferred<string>();
    const p2 = createDeferred<string>();
    const run1 = breaker.execute(() => p1.promise);
    const run2 = breaker.execute(() => p2.promise);

    expect(breaker.getSnapshot().halfOpenInFlight).toBe(2);

    // A 3rd concurrent request in HALF_OPEN must be rejected fast with DbCircuitOpenError
    await expect(breaker.execute(async () => 'excess-probe')).rejects.toMatchObject({
      statusCode: 503,
      code: 'DB_POOL_CIRCUIT_OPEN',
    });

    // Probe 1 fails -> circuit immediately re-opens to OPEN
    now += 250;
    p1.reject(new Error('db still down'));
    await expect(run1).rejects.toThrow('db still down');
    expect(breaker.getState()).toBe('OPEN');
    expect(breaker.getSnapshot().tripCount).toBe(2);

    // Stale probe 2 resolving afterward must NOT corrupt the newly OPEN circuit
    p2.resolve('late-success');
    expect(await run2).toBe('late-success');
    expect(breaker.getState()).toBe('OPEN');
    expect(breaker.getSnapshot().activeConcurrent).toBe(0);
    expect(breaker.getSnapshot().halfOpenInFlight).toBe(0);
  });

  it('enforces maxConcurrent cap with DbConcurrencyLimitError (503) and releases slots on both resolve and reject', async () => {
    const breaker = new DbPoolCircuitBreaker({
      name: 'flash-sale-pool',
      maxConcurrent: 2,
      failureThreshold: 5,
    });

    const d1 = createDeferred<string>();
    const d2 = createDeferred<string>();

    const task1 = breaker.execute(() => d1.promise);
    const task2 = breaker.execute(() => d2.promise);

    expect(breaker.getSnapshot().activeConcurrent).toBe(2);
    expect(breaker.getSnapshot().peakConcurrent).toBe(2);

    // 3rd concurrent request must be rejected immediately with 503 DB_POOL_CONCURRENCY_EXCEEDED
    let caughtLimit: unknown;
    try {
      await breaker.execute(async () => 'overflow');
    } catch (err) {
      caughtLimit = err;
    }
    expect(caughtLimit).toBeInstanceOf(DbConcurrencyLimitError);
    const limitErr = caughtLimit as DbConcurrencyLimitError;
    expect(limitErr.statusCode).toBe(503);
    expect(limitErr.code).toBe('DB_POOL_CONCURRENCY_EXCEEDED');
    expect(limitErr.activeConcurrent).toBe(2);
    expect(limitErr.maxConcurrent).toBe(2);
    expect(limitErr.breakerName).toBe('flash-sale-pool');

    // Concurrency rejection must NOT increment consecutiveFailures or trip circuit
    expect(breaker.getSnapshot().rejectedConcurrency).toBe(1);
    expect(breaker.getSnapshot().consecutiveFailures).toBe(0);
    expect(breaker.getState()).toBe('CLOSED');

    // Reject task 1 -> slot must be released cleanly so a new task can enter
    d1.reject(new Error('statement timeout'));
    await expect(task1).rejects.toThrow('statement timeout');
    expect(breaker.getSnapshot().activeConcurrent).toBe(1);

    const task3 = await breaker.execute(async () => 'recovered-slot');
    expect(task3).toBe('recovered-slot');
    expect(breaker.getSnapshot().activeConcurrent).toBe(1);

    // Resolve task 2 -> activeConcurrent returns to 0
    d2.resolve('done-2');
    expect(await task2).toBe('done-2');
    expect(breaker.getSnapshot().activeConcurrent).toBe(0);
  });

  it('supports custom isFailure filter so business domain errors do not trip the DB circuit', async () => {
    class OutOfStockError extends Error {
      readonly statusCode = 409;
    }

    const breaker = new DbPoolCircuitBreaker({
      failureThreshold: 2,
      isFailure: (err) => !(err instanceof OutOfStockError),
    });

    for (let i = 0; i < 5; i += 1) {
      await expect(
        breaker.execute(() => Promise.reject(new OutOfStockError('sold out'))),
      ).rejects.toThrow('sold out');
    }

    expect(breaker.getState()).toBe('CLOSED');
    expect(breaker.getSnapshot().consecutiveFailures).toBe(0);
    expect(breaker.getSnapshot().totalFailed).toBe(0);
  });

  it('validates constructor options and supports manual reset()', async () => {
    expect(() => new DbPoolCircuitBreaker({ maxConcurrent: 0 })).toThrow(RangeError);
    expect(() => new DbPoolCircuitBreaker({ failureThreshold: 0 })).toThrow(RangeError);
    expect(() => new DbPoolCircuitBreaker({ resetTimeoutMs: -1 })).toThrow(RangeError);
    expect(() => new DbPoolCircuitBreaker({ halfOpenMaxProbes: 0 })).toThrow(RangeError);

    const breaker = new DbPoolCircuitBreaker({ failureThreshold: 1 });
    await expect(breaker.execute(() => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(breaker.getState()).toBe('OPEN');

    breaker.reset();
    expect(breaker.getState()).toBe('CLOSED');
    expect(breaker.getSnapshot().consecutiveFailures).toBe(0);
    expect(await breaker.execute(async () => 42)).toBe(42);
  });

  it('wraps AtelierDbClient via withDbCircuitBreaker to guard query, exec, and transaction', async () => {
    const mockClient: AtelierDbClient = {
      mode: 'postgres',
      dbName: 'inventory_db',
      query: vi.fn().mockRejectedValueOnce(new Error('pool exhausted')).mockResolvedValue({
        rows: [{ ok: 1 }],
        rowCount: 1,
      }),
      exec: vi.fn().mockResolvedValue(undefined),
      transaction: vi.fn().mockImplementation(async (fn) =>
        fn({
          query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }),
          exec: vi.fn().mockResolvedValue(undefined),
        }),
      ),
      close: vi.fn().mockResolvedValue(undefined),
    };

    const breaker = new DbPoolCircuitBreaker({
      name: 'inventory_db',
      failureThreshold: 1,
      resetTimeoutMs: 5_000,
    });
    const guarded = withDbCircuitBreaker(mockClient, breaker);

    await expect(guarded.query('SELECT 1')).rejects.toThrow('pool exhausted');
    expect(breaker.getState()).toBe('OPEN');

    // Subsequent exec and transaction fail fast without hitting underlying client
    await expect(guarded.exec('SELECT 1')).rejects.toBeInstanceOf(DbCircuitOpenError);
    await expect(guarded.transaction(async () => 'tx')).rejects.toBeInstanceOf(DbCircuitOpenError);
    expect(mockClient.exec).not.toHaveBeenCalled();
    expect(mockClient.transaction).not.toHaveBeenCalled();

    // close() bypasses breaker cleanly so graceful shutdown always works
    await guarded.close();
    expect(mockClient.close).toHaveBeenCalledTimes(1);
  });
});
