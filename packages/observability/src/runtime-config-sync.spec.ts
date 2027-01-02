import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  extractInternalSecretHeader,
  hasValidInternalSecret,
  isProductionRuntime,
  mergeRuntimeCandidatePayload,
  RuntimeConfigSyncEngine,
  unwrapRuntimeSnapshotCandidate,
  verifyInternalSecretToken,
} from './index';

describe('@atelier/observability — internal-secret helpers', () => {
  it('detects production runtime from nodeEnv or appEnv case-insensitively', () => {
    expect(isProductionRuntime('production', '')).toBe(true);
    expect(isProductionRuntime('development', ' PRODUCTION ')).toBe(true);
    expect(isProductionRuntime('development', 'staging')).toBe(false);
    expect(isProductionRuntime('test', '')).toBe(false);
  });

  it('verifies internal secret tokens with constant-time SHA-256 digest matching', () => {
    expect(verifyInternalSecretToken('s3cr3t-token', 's3cr3t-token')).toBe(true);
    expect(verifyInternalSecretToken('s3cr3t-token', 'different-length-secret')).toBe(false);
    expect(verifyInternalSecretToken('', 'expected')).toBe(false);
    expect(verifyInternalSecretToken('provided', '')).toBe(false);
    expect(verifyInternalSecretToken(undefined, 'expected')).toBe(false);
  });

  it('extracts case-insensitive headers, unwraps request objects, and fails closed on mismatched dual headers', () => {
    expect(extractInternalSecretHeader({ 'X-Internal-Secret': ' tok-1 ' })).toBe('tok-1');
    expect(extractInternalSecretHeader({ 'x-internal-service-secret': ['tok-2'] })).toBe('tok-2');
    expect(extractInternalSecretHeader({ headers: { 'x-internal-secret': 'tok-3' } })).toBe('tok-3');
    expect(
      extractInternalSecretHeader({
        'x-internal-secret': 'same',
        'x-internal-service-secret': 'same',
      }),
    ).toBe('same');
    // Mismatched pair MUST fail closed (SEC-COM-07 invariant)
    expect(
      extractInternalSecretHeader({
        'x-internal-secret': 'good',
        'x-internal-service-secret': 'evil',
      }),
    ).toBeUndefined();

    expect(hasValidInternalSecret({ 'x-internal-secret': 'secret-abc' }, 'secret-abc')).toBe(true);
    expect(
      hasValidInternalSecret(
        { 'x-internal-secret': 'secret-abc', 'x-internal-service-secret': 'tampered' },
        'secret-abc',
      ),
    ).toBe(false);
  });
});

describe('@atelier/observability — RuntimeConfigSyncEngine', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('unwraps nested snapshot envelopes and merges probe payloads preserving blank secrets', () => {
    expect(unwrapRuntimeSnapshotCandidate({ a: 1 })).toEqual({ a: 1 });
    expect(unwrapRuntimeSnapshotCandidate({ snapshot: { a: 2 } })).toEqual({ a: 2 });
    expect(unwrapRuntimeSnapshotCandidate({ data: { a: 3 } })).toEqual({ a: 3 });
    expect(unwrapRuntimeSnapshotCandidate({ data: { snapshot: { a: 4 } } })).toEqual({ a: 4 });
    expect(unwrapRuntimeSnapshotCandidate(null)).toBeNull();
    expect(unwrapRuntimeSnapshotCandidate(['bad'])).toBeNull();

    const merged = mergeRuntimeCandidatePayload(
      { host: 'old', smtpPass: 'keep-me', port: 587 },
      { host: 'snap-host' },
      { host: 'probe-host', smtpPass: '   ', port: 465, ignored: undefined },
      ['smtpPass'],
    );
    expect(merged).toEqual({ host: 'probe-host', smtpPass: 'keep-me', port: 465 });
  });

  it('skips startup fetch in test mode by default and applies fetched snapshots when enabled', async () => {
    const applied: Array<{ mode: string }> = [];
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ data: { snapshot: { mode: 'LIVE' } } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    ) as unknown as typeof fetch;

    const silentLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const testSkippedEngine = new RuntimeConfigSyncEngine({
      serviceName: 'order-rma',
      authBaseUrl: 'http://127.0.0.1:4001',
      internalSecret: 'svc-secret',
      fetchImpl: fetchMock,
      logger: silentLogger,
      parseSnapshot: (c) => ({ mode: String(c.mode) }),
      onApply: (snap) => {
        applied.push(snap);
        return snap;
      },
    });
    expect(await testSkippedEngine.init()).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    const activeEngine = new RuntimeConfigSyncEngine({
      serviceName: 'order-rma',
      authBaseUrl: 'http://127.0.0.1:4001/',
      internalSecret: 'svc-secret',
      skipInTest: false,
      fetchImpl: fetchMock,
      logger: silentLogger,
      invalidSnapshotError: () => new RangeError('custom-invalid'),
      parseSnapshot: (c) => ({ mode: String(c.mode) }),
      onApply: (snap) => {
        applied.push(snap);
        return snap;
      },
      onProbe: ({ snapshot }) => ({ ok: Boolean(snapshot?.mode), mode: snapshot?.mode }),
    });

    const res = await activeEngine.init();
    expect(res).toEqual({ mode: 'LIVE' });
    expect(applied).toEqual([{ mode: 'LIVE' }]);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:4001/v1/internal/agency-settings/runtime-snapshot',
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({
          'x-internal-secret': 'svc-secret',
          'x-internal-service-secret': 'svc-secret',
        }),
      }),
    );

    await expect(activeEngine.applySnapshot('not-an-object')).rejects.toThrow('custom-invalid');
    expect(await activeEngine.probe({ snapshot: { mode: 'SANDBOX' } })).toEqual({
      ok: true,
      mode: 'SANDBOX',
    });
  });

  it('applies exponential backoff on polling failures and resets on recovery', async () => {
    vi.useFakeTimers();
    let attempt = 0;
    const fetchMock = vi.fn(async () => {
      attempt += 1;
      if (attempt <= 2) {
        return new Response('unavailable', { status: 503 });
      }
      return new Response(JSON.stringify({ snapshot: { version: attempt } }), { status: 200 });
    }) as unknown as typeof fetch;

    const engine = new RuntimeConfigSyncEngine({
      serviceName: 'payment-promo',
      authBaseUrl: 'http://127.0.0.1:4001',
      internalSecret: 'sec',
      pollIntervalMs: 1000,
      maxBackoffMs: 8000,
      skipInTest: false,
      fetchImpl: fetchMock,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      parseSnapshot: (c) => ({ version: Number(c.version) }),
      onApply: (snap) => snap,
    });

    // Attempt 1 (init) fails -> consecutiveFailures = 1, backoff = 2000ms
    expect(await engine.init()).toBeNull();
    expect(engine.getStatus()).toMatchObject({
      polling: true,
      consecutiveFailures: 1,
      currentBackoffMs: 2000,
    });

    // Advance 1999ms -> still waiting
    await vi.advanceTimersByTimeAsync(1999);
    expect(attempt).toBe(1);

    // At 2000ms -> attempt 2 fails -> consecutiveFailures = 2, backoff = 4000ms
    await vi.advanceTimersByTimeAsync(1);
    expect(attempt).toBe(2);
    expect(engine.getStatus()).toMatchObject({
      consecutiveFailures: 2,
      currentBackoffMs: 4000,
    });

    // At +4000ms -> attempt 3 succeeds -> resets failure count & backoff
    await vi.advanceTimersByTimeAsync(4000);
    expect(attempt).toBe(3);
    expect(engine.getStatus()).toMatchObject({
      consecutiveFailures: 0,
      currentBackoffMs: 0,
    });
    expect(engine.getStatus().lastSyncedAt).toBeTruthy();

    engine.stopPolling();
    expect(engine.getStatus().polling).toBe(false);
  });
});
