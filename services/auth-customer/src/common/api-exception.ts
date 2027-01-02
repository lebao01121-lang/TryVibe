import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { ZodError, type ZodTypeAny, type z } from 'zod';
import {
  createApiErrorResponse,
  ErrorCode,
  extractTrustedClientIp,
  isIpInCidr as isSharedIpInCidr,
  isIpInTrustedProxies,
  normalizeIpAddress as normalizeSharedIpAddress,
  parseTrustProxyCidrs,
  type ErrorCode as ErrorCodeType,
} from '@atelier/contracts';
import {
  assertValidInternalSecret,
  createLogger,
  getOrCreateCorrelationId,
  hasValidInternalSecret,
  mapHttpStatusToErrorCode,
  type HeaderBag,
} from '@atelier/observability';
import { DEFAULT_TRUST_PROXY_CIDRS, SERVICE_NAME } from '../config/env';

export type AuthDomainErrorCode = ErrorCodeType | 'MFA_ALREADY_ENABLED';

export class ApiDomainException extends HttpException {
  readonly code: AuthDomainErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    status: HttpStatus,
    code: AuthDomainErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super({ code, message, details }, status);
    this.code = code;
    this.details = details;
  }
}

export function parseWithZod<S extends ZodTypeAny>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
      code: issue.code,
    }));
    throw new ApiDomainException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      issues[0]?.message || 'Dữ liệu đầu vào không hợp lệ.',
      { issues },
    );
  }
  return result.data as z.output<S>;
}

export function getCorrelationIdFromRequest(req: Request): string {
  const existing = (req as Request & { correlationId?: string }).correlationId;
  if (existing && existing.trim().length > 0) {
    return existing.trim();
  }
  return getOrCreateCorrelationId(req.headers as HeaderBag);
}

export function extractBearerToken(req: Request): string | null {
  const raw = req.headers.authorization;
  if (!raw || typeof raw !== 'string') {
    return null;
  }
  const match = raw.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

export function hasAuthInternalSecret(
  req: Request,
  expectedSecret: string | undefined,
): boolean {
  return hasValidInternalSecret(req.headers as HeaderBag, expectedSecret);
}

export function assertAuthInternalSecret(
  req: Request,
  expectedSecret: string | undefined,
): void {
  assertValidInternalSecret(req.headers as HeaderBag, expectedSecret, {
    createError: (msg) =>
      new ApiDomainException(HttpStatus.FORBIDDEN, ErrorCode.FORBIDDEN, msg),
  });
}

export function normalizeIpAddress(raw: string): string {
  const normalized = normalizeSharedIpAddress(raw);
  if (normalized) {
    return normalized;
  }
  const cleaned = raw.trim().replace(/^\[|\]$/g, '');
  const zoneIdx = cleaned.indexOf('%');
  return zoneIdx >= 0 ? cleaned.slice(0, zoneIdx) : cleaned;
}

export function isIpInCidr(rawIp: string, rawCidr: string): boolean {
  return isSharedIpInCidr(rawIp, rawCidr);
}

export function getTrustedProxyCidrsFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const parsed = parseTrustProxyCidrs(env.TRUST_PROXY_CIDRS);
  return parsed.length > 0 ? parsed : [...DEFAULT_TRUST_PROXY_CIDRS];
}

export function isTrustedProxyIp(
  rawIp: string,
  trustedCidrs: readonly string[] = getTrustedProxyCidrsFromEnv(),
): boolean {
  return isIpInTrustedProxies(rawIp, trustedCidrs);
}

function getPeerIpFromRequest(req: Request): string {
  const rawPeer = req.socket?.remoteAddress || req.ip || '';
  return normalizeIpAddress(rawPeer);
}

export function extractCookieFromRequest(req: Request, name: string): string | null {
  const cookies = (req as Request & { cookies?: Record<string, unknown> }).cookies;
  const fromParsed = cookies?.[name];
  if (typeof fromParsed === 'string' && fromParsed.trim().length > 0) {
    return fromParsed.trim();
  }

  const rawHeader = req.headers.cookie;
  if (typeof rawHeader === 'string' && rawHeader.length > 0) {
    for (const pair of rawHeader.split(';')) {
      const idx = pair.indexOf('=');
      if (idx <= 0) {
        continue;
      }
      const key = pair.slice(0, idx).trim();
      if (key === name) {
        try {
          return decodeURIComponent(pair.slice(idx + 1).trim());
        } catch {
          return pair.slice(idx + 1).trim();
        }
      }
    }
  }

  return null;
}

export function extractClientIp(
  req: Request,
  trustedCidrs: readonly string[] = getTrustedProxyCidrsFromEnv(),
): string {
  return extractTrustedClientIp(req, trustedCidrs);
}

export function isHttpsRequest(
  req: Request,
  trustedCidrs: readonly string[] = getTrustedProxyCidrsFromEnv(),
): boolean {
  if (req.secure) {
    return true;
  }

  const peerIp = getPeerIpFromRequest(req);
  if (!isTrustedProxyIp(peerIp, trustedCidrs)) {
    return false;
  }

  const proto = req.headers['x-forwarded-proto'];
  const rawProto = Array.isArray(proto)
    ? proto.join(',')
    : typeof proto === 'string'
      ? proto
      : '';
  if (rawProto.trim().length > 0) {
    const parts = rawProto
      .split(',')
      .map((part) => part.trim().toLowerCase())
      .filter(Boolean);
    if (parts.length > 0) {
      return parts[parts.length - 1] === 'https';
    }
  }

  return false;
}

@Catch()
export class AtelierExceptionFilter implements ExceptionFilter {
  private readonly logger = createLogger('@atelier/auth-customer:http');

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request>();
    const correlationId = getCorrelationIdFromRequest(req);

    if (exception instanceof ApiDomainException) {
      const status = exception.getStatus();
      res
        .status(status)
        .json(
          createApiErrorResponse(
            exception.code as ErrorCodeType,
            exception.message,
            exception.details,
            {
              correlationId,
              service: SERVICE_NAME,
            },
          ),
        );
      return;
    }

    if (exception instanceof ZodError) {
      const issues = exception.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      }));
      res
        .status(HttpStatus.BAD_REQUEST)
        .json(
          createApiErrorResponse(
            ErrorCode.VALIDATION_ERROR,
            issues[0]?.message || 'Dữ liệu không hợp lệ.',
            { issues },
            { correlationId, service: SERVICE_NAME },
          ),
        );
      return;
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const rawResponse = exception.getResponse();
      const message =
        typeof rawResponse === 'string'
          ? rawResponse
          : typeof rawResponse === 'object' &&
              rawResponse !== null &&
              'message' in rawResponse &&
              typeof (rawResponse as { message: unknown }).message === 'string'
            ? (rawResponse as { message: string }).message
            : exception.message;

      const mappedCode: ErrorCodeType = mapHttpStatusToErrorCode(status);

      res
        .status(status)
        .json(
          createApiErrorResponse(mappedCode, message, undefined, {
            correlationId,
            service: SERVICE_NAME,
          }),
        );
      return;
    }

    this.logger.error({ err: exception, correlationId, path: req.url }, 'Unhandled exception');
    res
      .status(HttpStatus.INTERNAL_SERVER_ERROR)
      .json(
        createApiErrorResponse(
          ErrorCode.INTERNAL_ERROR,
          'Đã xảy ra lỗi hệ thống trong quá trình xử lý yêu cầu.',
          undefined,
          { correlationId, service: SERVICE_NAME },
        ),
      );
  }
}
