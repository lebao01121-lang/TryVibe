import { asRecord } from '@atelier/contracts';
import type { createLogger } from '@atelier/observability';

export const toStringArr = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];

/**
 * Fail-safe internal service call (`x-internal-secret`, JSON, abort timeout).
 * Returns the unwrapped `{ data }` envelope, or `null` when unconfigured, non-2xx, offline or timed out.
 */
export async function callInternalAssetLock(opts: {
  baseUrl: string | undefined;
  path: string;
  method: 'GET' | 'POST';
  body?: Record<string, unknown>;
  secret: string;
  correlationId?: string;
  timeoutMs: number;
  assetId: string;
  label: string;
  logger: ReturnType<typeof createLogger>;
}): Promise<Record<string, unknown> | null> {
  const baseUrl = opts.baseUrl?.trim().replace(/\/+$/, '');
  if (!baseUrl) return null;

  const url = `${baseUrl}${opts.path}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), opts.timeoutMs);
  try {
    const response = await fetch(url, {
      method: opts.method,
      headers: {
        ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
        Accept: 'application/json',
        'x-internal-secret': opts.secret,
        ...(opts.correlationId ? { 'x-correlation-id': opts.correlationId } : {}),
      },
      ...(opts.body ? { body: JSON.stringify(opts.body) } : {}),
      signal: controller.signal,
    });
    if (!response.ok) {
      opts.logger.warn(
        { assetId: opts.assetId, url, status: response.status },
        `${opts.label} returned non-2xx status`,
      );
      return null;
    }
    const rec = asRecord(await response.json()) ?? {};
    return asRecord(rec.data) ?? rec;
  } catch (err: unknown) {
    opts.logger.warn(
      { assetId: opts.assetId, url, err: err instanceof Error ? err.message : String(err) },
      `Failed to contact ${opts.label}`,
    );
    return null;
  } finally {
    clearTimeout(timeout);
  }
}
