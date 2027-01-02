import { createHash, timingSafeEqual } from 'node:crypto';
import { ErrorCode } from '@atelier/contracts';
import type { HeaderBag } from './correlation';

export type InternalSecretHeadersInput = HeaderBag | { headers?: HeaderBag } | undefined | null;

export const INTERNAL_SECRET_HEADERS = [
  'x-internal-service-secret',
  'x-internal-secret',
] as const;

export function isProductionRuntime(
  nodeEnv: string | undefined = process.env.NODE_ENV,
  appEnv: string | undefined = process.env.APP_ENV,
): boolean {
  return (
    (nodeEnv ?? '').trim().toLowerCase() === 'production' ||
    (appEnv ?? '').trim().toLowerCase() === 'production'
  );
}

/** Constant-time SHA-256 comparison so secret length differences never leak timing. */
export function verifyInternalSecretToken(
  provided: string | undefined | null,
  expected: string | undefined | null,
): boolean {
  if (!provided || !expected) return false;
  return timingSafeEqual(
    createHash('sha256').update(provided, 'utf8').digest(),
    createHash('sha256').update(expected, 'utf8').digest(),
  );
}

function readHeader(bag: HeaderBag, lowerName: string): string | undefined {
  for (const [key, raw] of Object.entries(bag)) {
    if (key.toLowerCase() !== lowerName) continue;
    const val = Array.isArray(raw) ? raw[0] : raw;
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
  }
  return undefined;
}

/** Extracts `x-internal-service-secret`/`x-internal-secret`; returns `undefined` if both are present and differ. */
export function extractInternalSecretHeader(input: InternalSecretHeadersInput): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const bag: HeaderBag =
    'headers' in input && input.headers && typeof input.headers === 'object' && !Array.isArray(input.headers)
      ? (input.headers as HeaderBag)
      : (input as HeaderBag);
  const primary = readHeader(bag, INTERNAL_SECRET_HEADERS[0]);
  const compat = readHeader(bag, INTERNAL_SECRET_HEADERS[1]);
  if (primary && compat && !verifyInternalSecretToken(primary, compat)) return undefined;
  return primary ?? compat;
}

export function hasValidInternalSecret(
  input: InternalSecretHeadersInput,
  expectedSecret: string | undefined | null,
): boolean {
  return verifyInternalSecretToken(extractInternalSecretHeader(input), expectedSecret?.trim() ?? '');
}

export class InvalidInternalSecretError extends Error {
  readonly statusCode = 403;
  readonly code = ErrorCode.FORBIDDEN;

  constructor(message = 'Missing or invalid internal service secret.') {
    super(message);
    this.name = 'InvalidInternalSecretError';
  }
}

export interface AssertValidInternalSecretOptions {
  nodeEnv?: string;
  appEnv?: string;
  devFallbackSecret?: string;
  message?: string;
  createError?: (message: string) => Error;
}

/**
 * Resolves the expected internal service secret (blocking dev fallbacks in production)
 * and throws a 403 error (or custom domain exception via `options.createError`) on mismatch.
 */
export function assertValidInternalSecret(
  input: InternalSecretHeadersInput,
  expectedSecret: string | undefined | null,
  options?: AssertValidInternalSecretOptions,
): void {
  const isProd = isProductionRuntime(options?.nodeEnv, options?.appEnv);
  const configured = expectedSecret?.trim() ?? '';
  const effectiveExpected =
    configured || (!isProd ? (options?.devFallbackSecret?.trim() ?? '') : '');
  if (!hasValidInternalSecret(input, effectiveExpected)) {
    const msg =
      options?.message ?? 'Thiếu hoặc sai mã xác thực nội bộ (x-internal-secret).';
    throw options?.createError ? options.createError(msg) : new InvalidInternalSecretError(msg);
  }
}

/**
 * Maps HTTP status codes to canonical `@atelier/contracts` `ErrorCode` values
 * across NestJS/Express exception filters in BFF and microservices.
 */
export function mapHttpStatusToErrorCode(status: number): ErrorCode {
  switch (status) {
    case 400:
    case 413:
    case 415:
    case 422:
      return ErrorCode.VALIDATION_ERROR;
    case 401:
      return ErrorCode.UNAUTHORIZED;
    case 403:
      return ErrorCode.FORBIDDEN;
    case 404:
      return ErrorCode.NOT_FOUND;
    case 409:
      return ErrorCode.CONFLICT;
    case 429:
      return ErrorCode.RATE_LIMITED;
    case 502:
    case 503:
    case 504:
      return ErrorCode.DEPENDENCY_UNAVAILABLE;
    default:
      return ErrorCode.INTERNAL_ERROR;
  }
}
