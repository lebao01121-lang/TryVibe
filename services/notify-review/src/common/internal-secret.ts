import { ForbiddenException } from '@nestjs/common';
import { ErrorCode, readSingleHeader } from '@atelier/contracts';
import {
  assertValidInternalSecret,
  hasValidInternalSecret as hasValidInternalSecretShared,
  verifyInternalSecretToken,
  type HeaderBag,
} from '@atelier/observability';

export function readHeader(headers: HeaderBag, key: string): string | undefined {
  return readSingleHeader(headers, key) ?? undefined;
}

export function timingSafeSecretEqual(provided: string, expected: string): boolean {
  return verifyInternalSecretToken(provided, expected);
}

export function hasValidInternalSecret(headers: HeaderBag, expectedSecret: string): boolean {
  return hasValidInternalSecretShared(headers, expectedSecret);
}

export function assertInternalSecret(headers: HeaderBag, expectedSecret: string): void {
  assertValidInternalSecret(headers, expectedSecret, {
    message: 'Invalid or missing x-internal-service-secret / x-internal-secret header.',
    createError: (message) => new ForbiddenException({ code: ErrorCode.FORBIDDEN, message }),
  });
}
