import * as net from 'node:net';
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
  type ErrorCode as ErrorCodeType,
} from '@atelier/contracts';
import {
  createLogger,
  getOrCreateCorrelationId,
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

export function normalizeIpAddress(raw: string): string {
  let cleaned = raw.trim();
  if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
    cleaned = cleaned.slice(1, -1);
  }
  const zoneIdx = cleaned.indexOf('%');
  if (zoneIdx >= 0) {
    cleaned = cleaned.slice(0, zoneIdx);
  }
  if (/^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(cleaned)) {
    return cleaned.slice('::ffff:'.length);
  }
  return cleaned;
}

function parseIpv4ToBigInt(ip: string): bigint | null {
  if (!net.isIPv4(ip)) {
    return null;
  }
  const parts = ip.split('.');
  if (parts.length !== 4) {
    return null;
  }
  let value = 0n;
  for (const part of parts) {
    const octet = Number.parseInt(part, 10);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) {
      return null;
    }
    value = (value << 8n) | BigInt(octet);
  }
  return value;
}

function parseIpv6ToBigInt(ip: string): bigint | null {
  if (!net.isIPv6(ip)) {
    return null;
  }
  let normalized = ip.toLowerCase();
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon >= 0 && normalized.slice(lastColon + 1).includes('.')) {
    const v4Part = parseIpv4ToBigInt(normalized.slice(lastColon + 1));
    if (v4Part === null) {
      return null;
    }
    const hi = Number((v4Part >> 16n) & 0xffffn).toString(16);
    const lo = Number(v4Part & 0xffffn).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = normalized.split('::');
  if (halves.length > 2) {
    return null;
  }
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if ((halves.length === 1 && left.length !== 8) || missing < 0) {
    return null;
  }
  const groups =
    halves.length === 2 ? [...left, ...Array<string>(missing).fill('0'), ...right] : left;
  if (groups.length !== 8) {
    return null;
  }

  let value = 0n;
  for (const group of groups) {
    const parsed = Number.parseInt(group, 16);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 0xffff) {
      return null;
    }
    value = (value << 16n) | BigInt(parsed);
  }
  return value;
}

export function isIpInCidr(rawIp: string, rawCidr: string): boolean {
  const ip = normalizeIpAddress(rawIp);
  const trimmedCidr = rawCidr.trim();
  if (!ip || !trimmedCidr) {
    return false;
  }

  const slashIdx = trimmedCidr.indexOf('/');
  const cidrBase = normalizeIpAddress(slashIdx >= 0 ? trimmedCidr.slice(0, slashIdx) : trimmedCidr);
  const ipFamily = net.isIP(ip);
  const cidrFamily = net.isIP(cidrBase);
  if (ipFamily === 0 || ipFamily !== cidrFamily) {
    return false;
  }

  const totalBits = ipFamily === 4 ? 32 : 128;
  const prefixLength =
    slashIdx >= 0 ? Number.parseInt(trimmedCidr.slice(slashIdx + 1).trim(), 10) : totalBits;
  if (!Number.isInteger(prefixLength) || prefixLength < 0 || prefixLength > totalBits) {
    return false;
  }
  if (prefixLength === 0) {
    return true;
  }

  const ipVal = ipFamily === 4 ? parseIpv4ToBigInt(ip) : parseIpv6ToBigInt(ip);
  const cidrVal = cidrFamily === 4 ? parseIpv4ToBigInt(cidrBase) : parseIpv6ToBigInt(cidrBase);
  if (ipVal === null || cidrVal === null) {
    return false;
  }

  const shift = BigInt(totalBits - prefixLength);
  return (ipVal >> shift) === (cidrVal >> shift);
}

export function getTrustedProxyCidrsFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.TRUST_PROXY_CIDRS?.trim();
  if (!raw) {
    return [...DEFAULT_TRUST_PROXY_CIDRS];
  }
  const parsed = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return parsed.length > 0 ? parsed : [...DEFAULT_TRUST_PROXY_CIDRS];
}

export function isTrustedProxyIp(
  rawIp: string,
  trustedCidrs: readonly string[] = getTrustedProxyCidrsFromEnv(),
): boolean {
  const normalized = normalizeIpAddress(rawIp);
  if (!normalized) {
    return false;
  }
  return trustedCidrs.some((cidr) => isIpInCidr(normalized, cidr));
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
  const peerIp = getPeerIpFromRequest(req);
  if (!isTrustedProxyIp(peerIp, trustedCidrs)) {
    return (peerIp || '127.0.0.1').slice(0, 64);
  }

  const xff = req.headers['x-forwarded-for'];
  const rawList = Array.isArray(xff) ? xff.join(',') : typeof xff === 'string' ? xff : '';
  if (rawList.trim().length > 0) {
    const hops = rawList
      .split(',')
      .map((entry) => normalizeIpAddress(entry))
      .filter((entry) => entry.length > 0 && net.isIP(entry) !== 0);

    if (hops.length > 0) {
      // Walk right-to-left skipping trusted proxies to resist client-spoofed left-most XFF entries
      for (let i = hops.length - 1; i >= 0; i -= 1) {
        const candidate = hops[i]!;
        if (!isTrustedProxyIp(candidate, trustedCidrs)) {
          return candidate.slice(0, 64);
        }
      }
      return hops[0]!.slice(0, 64);
    }
  }

  return (peerIp || '127.0.0.1').slice(0, 64);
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

      const mappedCode: ErrorCodeType =
        status === HttpStatus.UNAUTHORIZED
          ? ErrorCode.UNAUTHORIZED
          : status === HttpStatus.FORBIDDEN
            ? ErrorCode.FORBIDDEN
            : status === HttpStatus.NOT_FOUND
              ? ErrorCode.NOT_FOUND
              : status === HttpStatus.CONFLICT
                ? ErrorCode.CONFLICT
                : status === HttpStatus.BAD_REQUEST
                  ? ErrorCode.VALIDATION_ERROR
                  : ErrorCode.INTERNAL_ERROR;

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
