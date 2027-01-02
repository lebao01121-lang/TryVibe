import type { JwtPassThroughContext } from '@atelier/ai-harness';
import { asRecord, ErrorCode, type Permission } from '@atelier/contracts';
import {
  TRACEPARENT_HEADER,
  createChildTraceparent,
  type Logger,
} from '@atelier/observability';

export interface BffRequestResult<T> {
  ok: boolean;
  status: number;
  data: T | null;
  rawBody: unknown;
  errorCode?: string;
  errorMessage?: string;
  errorDetails?: Record<string, unknown>;
  offlineFallback: boolean;
}

export class BffHttpError extends Error {
  public readonly status: number;
  public readonly code: ErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    code: ErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'BffHttpError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function unwrapApiEnvelope<T>(parsed: unknown): {
  data: T | null;
  errorCode?: string;
  errorMessage?: string;
  errorDetails?: Record<string, unknown>;
} {
  const record = asRecord(parsed);
  if (record) {
    if ('success' in record) {
      const errObj = asRecord(record.error);
      return {
        data: (record.data as T | null) ?? null,
        errorCode: typeof errObj?.code === 'string' ? errObj.code : undefined,
        errorMessage: typeof errObj?.message === 'string' ? errObj.message : undefined,
        errorDetails: asRecord(errObj?.details) ?? undefined,
      };
    }
    if (typeof record.message === 'string' && 'statusCode' in record) {
      return {
        data: null,
        errorCode: typeof record.code === 'string' ? record.code : undefined,
        errorMessage: record.message,
      };
    }
  }
  return { data: parsed as T };
}

export class BffPassThroughClient {
  constructor(
    private readonly bffUrl: string,
    private readonly jwtContext: JwtPassThroughContext,
    private readonly logger: Logger,
    private readonly timeoutMs = 8_000,
  ) {}

  public getCurrentCallerPermissions(): readonly Permission[] | undefined {
    return this.jwtContext.get()?.permissions;
  }

  private async executeHttpJson<T>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH',
    path: string,
    headers: Record<string, string>,
    body: unknown,
    timeoutOverrideMs: number | undefined,
    warnMessage: string,
  ): Promise<BffRequestResult<T>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutOverrideMs ?? this.timeoutMs);

    try {
      const response = await fetch(`${this.bffUrl}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });

      const rawText = await response.text();
      let parsed: unknown = null;
      if (rawText) {
        try {
          parsed = JSON.parse(rawText) as unknown;
        } catch {
          parsed = rawText;
        }
      }

      const unwrapped = unwrapApiEnvelope<T>(parsed);
      if (!response.ok) {
        return {
          ok: false,
          status: response.status,
          data: unwrapped.data,
          rawBody: parsed,
          errorCode:
            unwrapped.errorCode ??
            (response.status === 403
              ? ErrorCode.FORBIDDEN
              : response.status === 401
                ? ErrorCode.UNAUTHORIZED
                : ErrorCode.INTERNAL_ERROR),
          errorMessage:
            unwrapped.errorMessage ?? `BFF returned HTTP ${response.status} for ${method} ${path}`,
          errorDetails: unwrapped.errorDetails,
          offlineFallback: false,
        };
      }

      return {
        ok: true,
        status: response.status,
        data: unwrapped.data,
        rawBody: parsed,
        offlineFallback: false,
      };
    } catch (error) {
      this.logger.warn(
        { method, path, bffUrl: this.bffUrl, err: error instanceof Error ? error.message : String(error) },
        warnMessage,
      );
      return {
        ok: false,
        status: 0,
        data: null,
        rawBody: null,
        errorCode: ErrorCode.DEPENDENCY_UNAVAILABLE,
        errorMessage: error instanceof Error ? error.message : String(error),
        offlineFallback: true,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private async requestJson<T>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH',
    path: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
    timeoutOverrideMs?: number,
  ): Promise<BffRequestResult<T>> {
    const baseHeaders: Record<string, string> = {
      Accept: 'application/json',
      ...extraHeaders,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    };
    // Layer 5 strict JWT pass-through via AsyncLocalStorage (ZERO superuser tokens) + W3C traceparent
    const forwardHeaders = this.jwtContext.buildForwardHeaders(baseHeaders);
    if (!forwardHeaders[TRACEPARENT_HEADER]) {
      forwardHeaders[TRACEPARENT_HEADER] = createChildTraceparent(this.jwtContext.get()?.traceparent);
    }
    return this.executeHttpJson<T>(
      method,
      path,
      forwardHeaders,
      body,
      timeoutOverrideMs,
      'BFF upstream unreachable during MCP tool HTTP pass-through',
    );
  }

  public async getJson<T>(
    path: string,
    extraHeaders?: Record<string, string>,
    timeoutMs?: number,
  ): Promise<BffRequestResult<T>> {
    return this.requestJson<T>('GET', path, undefined, extraHeaders, timeoutMs);
  }

  public async postJson<T>(
    path: string,
    body: unknown,
    extraHeaders?: Record<string, string>,
    timeoutMs?: number,
  ): Promise<BffRequestResult<T>> {
    return this.requestJson<T>('POST', path, body, extraHeaders, timeoutMs);
  }

  /**
   * Read-only / customer Storefront BFF client (`/bff/v1/storefront/*` ONLY).
   * Forwards caller JWT when active; otherwise sends public headers + traceparent only.
   */
  private async requestStorefrontJson<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
    timeoutOverrideMs?: number,
  ): Promise<BffRequestResult<T>> {
    if (!path.startsWith('/bff/v1/storefront/')) {
      throw new BffHttpError(
        403,
        ErrorCode.FORBIDDEN,
        `Storefront client strictly forbids non-storefront path "${path}".`,
      );
    }
    if (this.jwtContext.get()?.bearerToken) {
      return this.requestJson<T>(method, path, body, extraHeaders, timeoutOverrideMs);
    }
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...extraHeaders,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    };
    if (!headers[TRACEPARENT_HEADER]) {
      headers[TRACEPARENT_HEADER] = createChildTraceparent(undefined);
    }
    return this.executeHttpJson<T>(
      method,
      path,
      headers,
      body,
      timeoutOverrideMs,
      'Storefront BFF upstream unreachable during read-only tool call',
    );
  }

  public async getStorefrontJson<T>(
    path: string,
    extraHeaders?: Record<string, string>,
    timeoutMs?: number,
  ): Promise<BffRequestResult<T>> {
    return this.requestStorefrontJson<T>('GET', path, undefined, extraHeaders, timeoutMs);
  }

  public async postStorefrontJson<T>(
    path: string,
    body: unknown,
    extraHeaders?: Record<string, string>,
    timeoutMs?: number,
  ): Promise<BffRequestResult<T>> {
    return this.requestStorefrontJson<T>('POST', path, body, extraHeaders, timeoutMs);
  }
}
