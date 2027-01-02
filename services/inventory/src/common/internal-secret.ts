import { HttpStatus } from '@nestjs/common';
import type { Request } from 'express';
import { ErrorCode, readSingleHeader } from '@atelier/contracts';
import {
  assertValidInternalSecret,
  hasValidInternalSecret,
  isProductionRuntime,
  verifyInternalSecretToken,
  type HeaderBag,
  type InternalSecretHeadersInput,
} from '@atelier/observability';
import { ApiDomainException } from './api-exception';

type HeadersInput = Request | InternalSecretHeadersInput;

export { hasValidInternalSecret, verifyInternalSecretToken as timingSafeSecretEqual };

export function readHeaderValue(input: HeadersInput, key: string): string | undefined {
  const bag: HeaderBag | undefined =
    input && typeof input === 'object' && 'headers' in input && input.headers
      ? (input.headers as HeaderBag)
      : (input as HeaderBag | undefined);
  return readSingleHeader(bag, key) ?? undefined;
}

export function assertInternalSecret(input: HeadersInput, expectedSecret: string): void {
  assertValidInternalSecret(input as InternalSecretHeadersInput, expectedSecret, {
    message: 'Thiếu hoặc sai mã xác thực nội bộ (x-internal-secret / x-internal-service-secret).',
    createError: (msg) => new ApiDomainException(HttpStatus.FORBIDDEN, ErrorCode.FORBIDDEN, msg),
  });
}

export function resolveExpectedInternalSecret(configSecret?: string): string {
  const configured = configSecret?.trim() || process.env.INTERNAL_SERVICE_SECRET?.trim();
  if (configured) return configured;
  return isProductionRuntime() ? '' : 'Atelier_Internal_Svc_2026!';
}
