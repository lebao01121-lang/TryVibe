import { createLogger, type Logger } from './logger';

export const DEFAULT_RUNTIME_SNAPSHOT_PATH = '/v1/internal/agency-settings/runtime-snapshot';

export function asObjectRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Unwraps `{ snapshot }`, `{ data: { snapshot } }`, `{ data }`, or direct snapshot payloads. */
export function unwrapRuntimeSnapshotCandidate(raw: unknown): Record<string, unknown> | null {
  const top = asObjectRecord(raw);
  if (!top) return null;
  const nestedSnapshot = asObjectRecord(top.snapshot);
  if (nestedSnapshot) return nestedSnapshot;
  const nestedData = asObjectRecord(top.data);
  return nestedData ? (asObjectRecord(nestedData.snapshot) ?? nestedData) : top;
}

/** Merges runtime base + snapshot slice + candidate payload, keeping existing secrets when blank strings are submitted. */
export function mergeRuntimeCandidatePayload(
  base: Record<string, unknown>,
  snapshotSection: Record<string, unknown> | null | undefined,
  candidatePayload: Record<string, unknown> | null | undefined,
  preserveBlankSecretKeys: readonly string[] = [],
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base, ...(snapshotSection ?? {}) };
  if (!candidatePayload) return merged;
  const blankSecrets = new Set(preserveBlankSecretKeys);
  for (const [key, val] of Object.entries(candidatePayload)) {
    if (val === undefined) continue;
    if (blankSecrets.has(key) && typeof val === 'string' && val.trim() === '') continue;
    merged[key] = val;
  }
  return merged;
}

export interface RuntimeConfigProbeContext {
  rawInput: unknown;
  rawObject: Record<string, unknown>;
  snapshot: Record<string, unknown> | null;
  startedAt: number;
  checkedAt: string;
}

export interface RuntimeConfigSyncStatus {
  serviceName: string;
  polling: boolean;
  lastSyncedAt: string | null;
  lastError: string | null;
  consecutiveFailures: number;
  currentBackoffMs: number;
}

export interface RuntimeConfigSyncEngineOptions<TSnapshot, TApplyResult = TSnapshot, TProbeResult = unknown> {
  serviceName: string;
  authBaseUrl?: string | (() => string | undefined);
  snapshotPath?: string;
  internalSecret: string | (() => string);
  nodeEnv?: string;
  fetchTimeoutMs?: number;
  pollIntervalMs?: number;
  maxBackoffMs?: number;
  skipInTest?: boolean;
  fetchImpl?: typeof fetch;
  logger?: Pick<Logger, 'info' | 'warn' | 'error'>;
  invalidSnapshotError?: () => Error;
  parseSnapshot: (candidate: Record<string, unknown>, raw: unknown) => TSnapshot;
  onApply: (snapshot: TSnapshot) => TApplyResult | Promise<TApplyResult>;
  onProbe?: (ctx: RuntimeConfigProbeContext) => TProbeResult | Promise<TProbeResult>;
}

/** Generic runtime-config sync engine for snapshot fetch, exponential-backoff polling, and apply/probe lifecycles. */
export class RuntimeConfigSyncEngine<TSnapshot, TApplyResult = TSnapshot, TProbeResult = unknown> {
  private readonly logger: Pick<Logger, 'info' | 'warn' | 'error'>;
  private readonly fetchImpl: typeof fetch;
  private readonly snapshotPath: string;
  private readonly fetchTimeoutMs: number;
  private readonly maxBackoffMs: number;
  private readonly skipInTest: boolean;

  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private pollIntervalMs: number;
  private polling = false;
  private lastSyncedAt: string | null = null;
  private lastError: string | null = null;
  private consecutiveFailures = 0;
  private currentBackoffMs = 0;

  constructor(private readonly options: RuntimeConfigSyncEngineOptions<TSnapshot, TApplyResult, TProbeResult>) {
    this.logger = options.logger ?? createLogger(`${options.serviceName}:runtime-config`);
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.snapshotPath = options.snapshotPath ?? DEFAULT_RUNTIME_SNAPSHOT_PATH;
    this.fetchTimeoutMs = Math.max(250, options.fetchTimeoutMs ?? 3500);
    this.pollIntervalMs = Math.max(0, options.pollIntervalMs ?? 0);
    this.maxBackoffMs = Math.max(1000, options.maxBackoffMs ?? 60_000);
    this.skipInTest = options.skipInTest ?? true;
  }

  isTestRuntime(): boolean {
    return Boolean(process.env.VITEST || process.env.NODE_ENV === 'test' || this.options.nodeEnv === 'test');
  }

  async fetchSnapshot(): Promise<unknown | null> {
    const rawBase = typeof this.options.authBaseUrl === 'function' ? this.options.authBaseUrl() : this.options.authBaseUrl;
    const authBaseUrl = (rawBase ?? '').trim().replace(/\/+$/, '');
    if (!authBaseUrl) return null;
    const secret = (typeof this.options.internalSecret === 'function' ? this.options.internalSecret() : this.options.internalSecret).trim();

    try {
      const response = await this.fetchImpl(`${authBaseUrl}${this.snapshotPath}`, {
        method: 'GET',
        headers: { Accept: 'application/json', 'x-internal-secret': secret, 'x-internal-service-secret': secret },
        signal: AbortSignal.timeout(this.fetchTimeoutMs),
      });
      if (!response.ok) {
        this.lastError = `HTTP ${response.status}`;
        this.logger.warn({ status: response.status }, `Skipped runtime snapshot apply in ${this.options.serviceName} (auth-customer returned non-200)`);
        return null;
      }
      return (await response.json()) as unknown;
    } catch (error: unknown) {
      this.lastError = error instanceof Error ? error.message : String(error);
      this.logger.warn({ err: this.lastError }, `Skipped runtime snapshot apply in ${this.options.serviceName} (auth-customer unreachable)`);
      return null;
    }
  }

  async applySnapshot(rawInput: unknown): Promise<TApplyResult> {
    const candidate = unwrapRuntimeSnapshotCandidate(rawInput);
    if (!candidate) {
      throw this.options.invalidSnapshotError?.() ?? new Error(`Invalid runtime config snapshot payload in ${this.options.serviceName}.`);
    }
    const result = await this.options.onApply(this.options.parseSnapshot(candidate, rawInput));
    this.lastSyncedAt = new Date().toISOString();
    this.lastError = null;
    this.consecutiveFailures = 0;
    this.currentBackoffMs = 0;
    return result;
  }

  async syncOnce(): Promise<TApplyResult | null> {
    const payload = await this.fetchSnapshot();
    if (payload === null) {
      this.consecutiveFailures += 1;
      return null;
    }
    try {
      return await this.applySnapshot(payload);
    } catch (error: unknown) {
      this.consecutiveFailures += 1;
      this.lastError = error instanceof Error ? error.message : String(error);
      this.logger.warn({ err: this.lastError }, `Failed to apply fetched runtime snapshot in ${this.options.serviceName}`);
      return null;
    }
  }

  async init(): Promise<TApplyResult | null> {
    if (this.skipInTest && this.isTestRuntime()) return null;
    const applied = await this.syncOnce();
    if (this.pollIntervalMs > 0) this.startPolling(this.pollIntervalMs);
    return applied;
  }

  async probe(rawInput: unknown): Promise<TProbeResult> {
    if (!this.options.onProbe) throw new Error(`Probe handler is not configured for ${this.options.serviceName}.`);
    const rawObject = asObjectRecord(rawInput) ?? {};
    return this.options.onProbe({
      rawInput,
      rawObject,
      snapshot: unwrapRuntimeSnapshotCandidate(rawObject.snapshot),
      startedAt: Date.now(),
      checkedAt: new Date().toISOString(),
    });
  }

  startPolling(intervalMs = this.pollIntervalMs): void {
    const baseMs = Math.max(0, Math.floor(intervalMs));
    if (baseMs <= 0) return;
    this.stopPolling();
    this.pollIntervalMs = baseMs;
    this.polling = true;
    this.scheduleNextPoll();
  }

  stopPolling(): void {
    this.polling = false;
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private scheduleNextPoll(): void {
    if (!this.polling || this.pollIntervalMs <= 0) return;
    const delayMs =
      this.consecutiveFailures > 0
        ? Math.min(this.maxBackoffMs, this.pollIntervalMs * 2 ** Math.min(this.consecutiveFailures, 5))
        : this.pollIntervalMs;
    this.currentBackoffMs = this.consecutiveFailures > 0 ? delayMs : 0;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.syncOnce().finally(() => this.scheduleNextPoll());
    }, delayMs);
    this.pollTimer.unref?.();
  }

  getStatus(): RuntimeConfigSyncStatus {
    return {
      serviceName: this.options.serviceName,
      polling: this.polling,
      lastSyncedAt: this.lastSyncedAt,
      lastError: this.lastError,
      consecutiveFailures: this.consecutiveFailures,
      currentBackoffMs: this.currentBackoffMs,
    };
  }
}
