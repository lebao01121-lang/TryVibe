import { Inject, Injectable } from '@nestjs/common';
import { createApiErrorResponse, ErrorCode, HTTP_HEADERS } from '@atelier/contracts';
import {
  createChildTraceparent,
  createLogger,
  getOrCreateCorrelationId,
  getOrCreateTraceparent,
  TRACEPARENT_HEADER,
  type HeaderBag,
  type Logger,
} from '@atelier/observability';
import type { Request, Response } from 'express';
import { BFF_CONFIG_TOKEN, BFF_SERVICE_NAME, type BffConfig } from '../config/env';
import { extractTrustedClientIp } from '../security/client-ip';

export interface ProxyRequestOptions {
  method: string;
  url: string;
  req?: Request;
  body?: unknown;
  rawBody?: Buffer;
  contentType?: string;
  extraHeaders?: Record<string, string | undefined>;
  timeoutMs?: number;
  correlationId?: string;
  redirect?: 'follow' | 'manual' | 'error';
  disableRetry?: boolean;
  /** When true, preserves raw binary responses (e.g., application/pdf, image/svg+xml) without UTF-8 text corruption. */
  binary?: boolean;
}

export interface ProxyResponseResult<T = unknown> {
  status: number;
  ok: boolean;
  body: T;
  rawText: string;
  rawBuffer?: Buffer;
  contentType: string;
  contentDisposition?: string | null;
  setCookies: string[];
  location?: string | null;
}

const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
export const MAX_MEDIA_VIDEO_UPLOAD_BYTES = 26 * 1024 * 1024; // 25 MB video + multipart framing overhead
export const PAYLOAD_TOO_LARGE_ERROR_CODE = 'PAYLOAD_TOO_LARGE';
export const UPLOAD_STREAM_ABORTED_ERROR_CODE = 'UPLOAD_STREAM_ABORTED';

export function isPayloadTooLargeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const rec = err as { code?: unknown; message?: unknown };
  if (rec.code === PAYLOAD_TOO_LARGE_ERROR_CODE) {
    return true;
  }
  if (typeof rec.message === 'string') {
    return (
      rec.message.includes(PAYLOAD_TOO_LARGE_ERROR_CODE) ||
      /exceeds maximum limit/i.test(rec.message)
    );
  }
  return false;
}

export async function collectRawRequestBody(
  req: Request,
  maxBytes: number = MAX_UPLOAD_BYTES,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;

  return new Promise<Buffer>((resolve, reject) => {
    let settled = false;

    const cleanup = (): void => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAborted);
      req.removeListener('close', onClose);
    };

    const settleResolve = (buf: Buffer): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(buf);
    };

    const settleReject = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onData = (chunk: Buffer | string): void => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        if (typeof req.pause === 'function') {
          req.pause();
        }
        settleReject(
          Object.assign(
            new Error(`Request payload exceeds maximum limit of ${maxBytes} bytes.`),
            { code: PAYLOAD_TOO_LARGE_ERROR_CODE },
          ),
        );
        return;
      }
      chunks.push(buf);
    };

    const onEnd = (): void => {
      settleResolve(Buffer.concat(chunks));
    };

    const onError = (err: unknown): void => {
      settleReject(err instanceof Error ? err : new Error(String(err)));
    };

    const onAborted = (): void => {
      settleReject(
        Object.assign(new Error('Request stream was aborted before completion.'), {
          code: UPLOAD_STREAM_ABORTED_ERROR_CODE,
        }),
      );
    };

    const onClose = (): void => {
      if (!settled && !(req as { readableEnded?: boolean }).readableEnded) {
        settleReject(
          Object.assign(new Error('Request stream closed prematurely before completion.'), {
            code: UPLOAD_STREAM_ABORTED_ERROR_CODE,
          }),
        );
      }
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
    req.on('close', onClose);
  });
}

@Injectable()
export class HttpProxyService {
  private readonly logger: Logger = createLogger(BFF_SERVICE_NAME);

  constructor(@Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig) {}

  async request<T = unknown>(options: ProxyRequestOptions): Promise<ProxyResponseResult<T>> {
    const reqHeaders = (options.req?.headers ?? {}) as HeaderBag;
    const correlationId =
      options.correlationId ?? getOrCreateCorrelationId(reqHeaders);
    const parentTraceparent = getOrCreateTraceparent(reqHeaders);
    const childTraceparent = createChildTraceparent(parentTraceparent);

    const headers = new Headers();
    headers.set(HTTP_HEADERS.CORRELATION_ID, correlationId);
    headers.set(TRACEPARENT_HEADER, childTraceparent);

    if (options.req) {
      this.copyHeaderIfPresent(reqHeaders, headers, 'authorization', HTTP_HEADERS.AUTHORIZATION);
      this.copyHeaderIfPresent(reqHeaders, headers, 'cookie', 'Cookie');
      this.copyHeaderIfPresent(reqHeaders, headers, 'x-csrf-token', HTTP_HEADERS.CSRF_TOKEN);
      this.copyHeaderIfPresent(reqHeaders, headers, 'origin', 'Origin');
      this.copyHeaderIfPresent(reqHeaders, headers, 'referer', 'Referer');
      this.copyHeaderIfPresent(reqHeaders, headers, 'x-forwarded-proto', 'X-Forwarded-Proto');
      this.copyHeaderIfPresent(reqHeaders, headers, 'x-forwarded-host', 'X-Forwarded-Host');
      this.copyHeaderIfPresent(reqHeaders, headers, 'user-agent', 'User-Agent');
      this.copyHeaderIfPresent(
        reqHeaders,
        headers,
        'idempotency-key',
        HTTP_HEADERS.IDEMPOTENCY_KEY,
      );
      this.copyHeaderIfPresent(
        reqHeaders,
        headers,
        'x-guest-session-id',
        HTTP_HEADERS.GUEST_SESSION_ID,
      );
      this.copyHeaderIfPresent(
        reqHeaders,
        headers,
        'x-client-platform',
        HTTP_HEADERS.CLIENT_PLATFORM,
      );

      const clientIp = this.extractClientIp(options.req);
      if (clientIp) {
        headers.set('X-Forwarded-For', clientIp);
      }
    }

    // Strict IDOR scrubbing: never allow client-supplied privileged headers to pass through
    headers.delete('x-user-id');
    headers.delete('x-user-roles');
    headers.delete('x-user-role');
    headers.delete('x-actor-roles');
    headers.delete('x-portal-scope');
    headers.delete('x-mfa-verified');
    headers.delete('x-supplier-id');
    headers.delete('x-internal-secret');
    headers.delete('x-internal-service-secret');
    headers.delete('x-user-email');
    headers.delete('x-user-name');
    headers.delete('x-loyalty-tier');
    headers.delete('x-verified-order-code');

    if (options.extraHeaders) {
      for (const [key, value] of Object.entries(options.extraHeaders)) {
        if (value !== undefined) {
          headers.set(key, value);
        }
      }
    }

    if (!headers.has('x-internal-secret') && this.shouldAttachInternalSecret(options.url)) {
      headers.set('x-internal-secret', this.config.internalServiceSecret);
    }

    const method = options.method.toUpperCase();
    let fetchBody: NonNullable<Parameters<typeof fetch>[1]>['body'];

    if (options.rawBody !== undefined) {
      fetchBody = new Uint8Array(options.rawBody);
      if (options.contentType) {
        headers.set('Content-Type', options.contentType);
      }
    } else if (
      options.body !== undefined &&
      method !== 'GET' &&
      method !== 'HEAD'
    ) {
      headers.set('Content-Type', options.contentType ?? 'application/json');
      fetchBody =
        typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
    }

    const timeoutMs = options.timeoutMs ?? 15_000;
    const redirectMode = options.redirect ?? 'follow';
    const canRetryConnectionFailure =
      !options.disableRetry &&
      redirectMode !== 'manual' &&
      this.isRetryableSafeRequest(method, options.url);
    const maxAttempts = canRetryConnectionFailure ? 2 : 1;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const response = await fetch(options.url, {
          method,
          headers,
          body: fetchBody,
          redirect: redirectMode,
          signal: controller.signal,
        });

        const contentType = response.headers.get('content-type') ?? 'application/json';
        const contentDisposition = response.headers.get('content-disposition');
        const setCookies = this.extractSetCookies(response.headers);
        const location = response.headers.get('location');

        if (options.binary && !contentType.toLowerCase().includes('application/json')) {
          const rawBuffer = Buffer.from(await response.arrayBuffer());
          const isTextual =
            contentType.toLowerCase().includes('svg') ||
            contentType.toLowerCase().startsWith('text/');
          const rawText = isTextual ? rawBuffer.toString('utf8') : '';
          return {
            status: response.status,
            ok: response.ok,
            body: (isTextual ? rawText : rawBuffer) as unknown as T,
            rawText,
            rawBuffer,
            contentType,
            contentDisposition,
            setCookies,
            location,
          };
        }

        const rawText = await response.text();

        let parsedBody: unknown = null;
        if (rawText.length > 0) {
          try {
            parsedBody = JSON.parse(rawText);
          } catch {
            parsedBody = rawText;
          }
        }

        return {
          status: response.status,
          ok: response.ok,
          body: parsedBody as T,
          rawText,
          contentType,
          contentDisposition,
          setCookies,
          location,
        };
      } catch (error) {
        const isTimeout = this.isUpstreamTimeoutError(error);
        const shouldRetry = !isTimeout && attempt < maxAttempts;

        if (shouldRetry) {
          this.logger.warn(
            {
              url: options.url,
              method,
              correlationId,
              attempt,
              err: error instanceof Error ? error.message : String(error),
            },
            'Transient downstream network error on safe read call; retrying once after 250ms',
          );
          await new Promise<void>((resolve) => setTimeout(resolve, 250));
          continue;
        }

        this.logger.warn(
          {
            url: options.url,
            method,
            correlationId,
            timeout: isTimeout,
            attempt,
            err: error instanceof Error ? error.message : String(error),
          },
          'Downstream proxy request failed',
        );

        const errPayload = isTimeout
          ? {
              success: false,
              code: 'UPSTREAM_TIMEOUT',
              errorCode: 'UPSTREAM_TIMEOUT',
              data: null,
              error: {
                code: 'UPSTREAM_TIMEOUT',
                message: 'Downstream service timed out. Please retry shortly.',
              },
              meta: {
                timestamp: new Date().toISOString(),
                correlationId,
                service: this.config.serviceName,
              },
            }
          : createApiErrorResponse(
              ErrorCode.DEPENDENCY_UNAVAILABLE,
              'Downstream service is temporarily unavailable. Please retry shortly.',
              undefined,
              { correlationId, service: this.config.serviceName },
            );

        return {
          status: isTimeout ? 504 : 503,
          ok: false,
          body: errPayload as T,
          rawText: JSON.stringify(errPayload),
          contentType: 'application/json',
          setCookies: [],
        };
      } finally {
        clearTimeout(timer);
      }
    }

    // Unreachable defensively; satisfies TypeScript return type
    const fallbackErr = createApiErrorResponse(
      ErrorCode.DEPENDENCY_UNAVAILABLE,
      'Downstream service is temporarily unavailable. Please retry shortly.',
      undefined,
      { correlationId, service: this.config.serviceName },
    );
    return {
      status: 503,
      ok: false,
      body: fallbackErr as T,
      rawText: JSON.stringify(fallbackErr),
      contentType: 'application/json',
      setCookies: [],
    };
  }

  private isUpstreamTimeoutError(error: unknown): boolean {
    if (!(error instanceof Error)) {
      return false;
    }
    if (error.name === 'AbortError' || error.name === 'TimeoutError') {
      return true;
    }
    const errWithMeta = error as Error & { code?: unknown; cause?: unknown };
    const directCode = typeof errWithMeta.code === 'string' ? errWithMeta.code : '';
    const cause =
      errWithMeta.cause && typeof errWithMeta.cause === 'object'
        ? (errWithMeta.cause as { name?: unknown; code?: unknown })
        : null;
    const causeName = typeof cause?.name === 'string' ? cause.name : '';
    const causeCode = typeof cause?.code === 'string' ? cause.code : '';
    return (
      causeName === 'AbortError' ||
      causeName === 'TimeoutError' ||
      directCode === 'UND_ERR_HEADERS_TIMEOUT' ||
      directCode === 'UND_ERR_BODY_TIMEOUT' ||
      directCode === 'ABORT_ERR' ||
      causeCode === 'UND_ERR_HEADERS_TIMEOUT' ||
      causeCode === 'UND_ERR_BODY_TIMEOUT' ||
      causeCode === 'ABORT_ERR'
    );
  }

  private isRetryableSafeRequest(method: string, rawUrl: string): boolean {
    if (method === 'GET' || method === 'HEAD') {
      return true;
    }
    if (method === 'POST') {
      try {
        const pathname = new URL(rawUrl).pathname.replace(/\/+$/, '');
        return (
          pathname.endsWith('/inventory/availability/batch') ||
          pathname.endsWith('/inventory/batch-availability') ||
          pathname.endsWith('/outfits/preview') ||
          pathname.endsWith('/outfit-studio/preview')
        );
      } catch {
        return false;
      }
    }
    return false;
  }

  sendProxyResponse(
    res: Response,
    upstream: ProxyResponseResult,
    transformBody?: (body: unknown) => unknown,
  ): void {
    if (upstream.setCookies.length > 0) {
      res.setHeader('Set-Cookie', upstream.setCookies);
    }

    if (upstream.contentDisposition) {
      res.setHeader('Content-Disposition', upstream.contentDisposition);
    }

    if (upstream.location && upstream.status >= 300 && upstream.status < 400) {
      res.setHeader('Location', upstream.location);
      res.setHeader('Cache-Control', 'no-store');
      res.status(upstream.status).send();
      return;
    }

    if (Buffer.isBuffer(upstream.body)) {
      res.status(upstream.status).type(upstream.contentType).send(upstream.body);
      return;
    }

    const finalBody = transformBody ? transformBody(upstream.body) : upstream.body;

    if (finalBody === null || finalBody === undefined) {
      res.status(upstream.status).send();
      return;
    }

    if (Buffer.isBuffer(finalBody)) {
      res.status(upstream.status).type(upstream.contentType).send(finalBody);
      return;
    }

    if (typeof finalBody === 'string') {
      res.status(upstream.status).type(upstream.contentType).send(finalBody);
      return;
    }

    res.status(upstream.status).json(finalBody);
  }

  extractClientIp(req: Request): string {
    return extractTrustedClientIp(req, this.config.trustProxyCidrs);
  }

  private shouldAttachInternalSecret(rawUrl: string): boolean {
    if (!this.config.internalServiceSecret) {
      return false;
    }
    let targetOrigin: string;
    try {
      const parsed = new URL(rawUrl);
      targetOrigin = parsed.origin;
    } catch {
      return false;
    }

    const matchesBase = (baseUrl: string | undefined): boolean => {
      if (!baseUrl) {
        return false;
      }
      try {
        return new URL(baseUrl).origin === targetOrigin;
      } catch {
        return false;
      }
    };

    const internalServiceBases: Array<string | undefined> = [
      this.config.upstreams?.catalogLookbookUrl,
      this.config.notifyReviewServiceUrl,
      this.config.upstreams?.notifyReviewUrl,
      this.config.upstreams?.mediaPipelineUrl,
      this.config.inventoryServiceUrl,
      this.config.upstreams?.inventoryUrl,
      this.config.orderRmaServiceUrl,
      this.config.upstreams?.orderRmaUrl,
      this.config.paymentPromoServiceUrl,
      this.config.upstreams?.paymentPromoUrl,
      this.config.cartOutfitServiceUrl,
      this.config.upstreams?.cartOutfitUrl,
      this.config.aiTryonServiceUrl,
      this.config.upstreams?.aiTryOnUrl,
      this.config.mcpCopilotUrl,
      this.config.upstreams?.mcpCopilotUrl,
    ];

    return internalServiceBases.some((baseUrl) => matchesBase(baseUrl));
  }

  private copyHeaderIfPresent(
    source: HeaderBag,
    target: Headers,
    lowerKey: string,
    canonicalKey: string,
  ): void {
    const raw = source[lowerKey];
    if (typeof raw === 'string' && raw.length > 0) {
      target.set(canonicalKey, raw);
    } else if (Array.isArray(raw) && raw.length > 0) {
      target.set(canonicalKey, raw.join('; '));
    }
  }

  private extractSetCookies(headers: Headers): string[] {
    const maybeHeaders = headers as Headers & { getSetCookie?: () => string[] };
    if (typeof maybeHeaders.getSetCookie === 'function') {
      return maybeHeaders.getSetCookie();
    }
    const single = headers.get('set-cookie');
    return single ? [single] : [];
  }
}
