import * as crypto from 'node:crypto';
import { HttpStatus } from '@nestjs/common';
import { ErrorCode } from '@atelier/contracts';
import type { HeaderBag } from '@atelier/observability';
import type { PaymentPromoConfig } from '../config/env';
import { PaymentApiException } from './payment-api.exception';

/**
 * Constant-time string comparison using SHA-256 digests so even mismatched
 * secret lengths never leak timing information.
 */
export function timingSafeEqualSecret(candidate: string, expected: string): boolean {
  if (!candidate || !expected) {
    return false;
  }
  const digestA = crypto.createHash('sha256').update(candidate, 'utf8').digest();
  const digestB = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

export function assertInternalSecret(
  headers: HeaderBag | undefined,
  config?: PaymentPromoConfig,
): void {
  const safeHeaders = headers ?? {};
  const raw = safeHeaders['x-internal-secret'] ?? safeHeaders['X-Internal-Secret'];
  const candidate = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? '';

  const nodeEnv = (config?.nodeEnv ?? process.env.NODE_ENV ?? 'development').trim().toLowerCase();
  const configuredSecret =
    config?.internalServiceSecret?.trim() || process.env.INTERNAL_SERVICE_SECRET?.trim() || '';
  const expected =
    configuredSecret || (nodeEnv === 'production' ? '' : 'Atelier_Internal_Svc_2026!');

  if (!candidate || !expected || !timingSafeEqualSecret(candidate, expected)) {
    throw new PaymentApiException(
      HttpStatus.FORBIDDEN,
      ErrorCode.FORBIDDEN,
      'Thiếu hoặc sai mã xác thực nội bộ (x-internal-secret).',
    );
  }
}
