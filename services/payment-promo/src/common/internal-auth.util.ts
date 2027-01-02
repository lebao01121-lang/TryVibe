import { HttpStatus } from '@nestjs/common';
import {
  createApiResponse,
  ErrorCode,
  readSingleHeader,
  type ApiResponse,
} from '@atelier/contracts';
import {
  assertValidInternalSecret,
  getOrCreateCorrelationId,
  getOrCreateTraceparent,
  verifyInternalSecretToken,
  type HeaderBag,
} from '@atelier/observability';
import { SERVICE_NAME, type PaymentPromoConfig } from '../config/env';
import { PaymentApiException } from './payment-api.exception';

export function timingSafeEqualSecret(candidate: string, expected: string): boolean {
  return verifyInternalSecretToken(candidate, expected);
}

export function assertInternalSecret(
  headers: HeaderBag | undefined,
  config?: PaymentPromoConfig,
): void {
  assertValidInternalSecret(
    headers,
    config?.internalServiceSecret?.trim() || process.env.INTERNAL_SERVICE_SECRET?.trim(),
    {
      nodeEnv: config?.nodeEnv,
      devFallbackSecret: 'Atelier_Internal_Svc_2026!',
      message: 'Thiếu hoặc sai mã xác thực nội bộ (x-internal-secret).',
      createError: (msg) => new PaymentApiException(HttpStatus.FORBIDDEN, ErrorCode.FORBIDDEN, msg),
    },
  );
}

export function readActorHeader(headers: HeaderBag): string | null {
  return readSingleHeader(headers, 'x-user-email') ?? readSingleHeader(headers, 'x-user-id');
}

export function readRoleHeader(headers: HeaderBag): string | null {
  const raw =
    readSingleHeader(headers, 'x-user-role') ?? readSingleHeader(headers, 'x-actor-roles');
  if (!raw) return null;
  const roles = raw
    .split(',')
    .map((r) => r.trim().toUpperCase())
    .filter(Boolean);
  return roles.includes('SUPER_ADMIN') ? 'SUPER_ADMIN' : (roles[0] ?? null);
}

export function readIncludeCostFlag(
  query: Record<string, unknown> | undefined,
  headers: HeaderBag,
): boolean {
  const qVal = query?.includeCostDetails;
  if (qVal === true || qVal === 'true' || qVal === '1') return true;
  const hVal = readSingleHeader(headers, 'x-include-cost-details');
  return hVal === 'true' || hVal === '1';
}

export function assertSuperAdminMfaForVipPerk(headers: HeaderBag): void {
  const raw = readSingleHeader(headers, 'x-actor-roles') ?? readSingleHeader(headers, 'x-user-role') ?? '';
  const isSuperAdmin = raw
    .split(',')
    .map((r) => r.trim().toUpperCase())
    .includes('SUPER_ADMIN');
  const mfaVerified = (readSingleHeader(headers, 'x-mfa-verified') ?? '').toLowerCase() === 'true';
  if (!isSuperAdmin || !mfaVerified) {
    throw new PaymentApiException(
      HttpStatus.FORBIDDEN,
      !isSuperAdmin ? ErrorCode.FORBIDDEN : ErrorCode.MFA_REQUIRED,
      'Chỉ SUPER_ADMIN đã xác thực 2FA mới được phép cấp đặc quyền KOL DIAMOND.',
    );
  }
}

export async function runInternalApi<T>(
  headers: HeaderBag | undefined,
  config: PaymentPromoConfig | undefined,
  fn: (ctx: { correlationId: string; traceparent: string }) => Promise<T> | T,
): Promise<ApiResponse<T>> {
  assertInternalSecret(headers, config);
  const bag = (headers ?? {}) as HeaderBag;
  const correlationId = getOrCreateCorrelationId(bag);
  const traceparent = getOrCreateTraceparent(bag);
  const data = await fn({ correlationId, traceparent });
  return createApiResponse(data, { correlationId, service: SERVICE_NAME });
}
