import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Optional,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  ADMIN_PORTAL_ROLES,
  AUTH_REQUIRED_FOR_SERVICE_MESSAGE,
  createApiErrorResponse,
  ErrorCode,
  HTTP_HEADERS,
  isLoginAllowedForRoles,
  isMfaRequiredForRoles,
  isMobileClientPlatform,
  readSingleHeader,
  Role,
  type Permission,
} from '@atelier/contracts';
import {
  getOrCreateCorrelationId,
  verifyInternalSecretToken,
  type HeaderBag,
} from '@atelier/observability';
import type { Request } from 'express';
import { isAllowedNonProdRemotePortalOrigin } from '../common/http-compression.middleware';
import { collectRawRequestBody } from '../common/http-proxy.service';
import { BFF_CONFIG_TOKEN, isProductionRuntime, type BffConfig } from '../config/env';
import {
  REQUIRED_ANY_PERMISSIONS_METADATA_KEY,
  REQUIRED_PERMISSIONS_METADATA_KEY,
  type AuthenticatedRequest,
} from './auth-types';
import { decodeNormalizedPathname, JwtVerifierService } from './jwt-verifier.service';

function extractCookieValue(req: Request, cookieName: string): string | undefined {
  const cookies = (req as Request & { cookies?: Record<string, unknown> }).cookies;
  if (cookies && typeof cookies[cookieName] === 'string' && cookies[cookieName]) {
    return cookies[cookieName] as string;
  }
  const rawHeader = req.headers.cookie;
  if (!rawHeader) {
    return undefined;
  }
  for (const part of rawHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) {
      continue;
    }
    const name = part.slice(0, idx).trim();
    if (name === cookieName) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return undefined;
}

const timingSafeStringEqual = verifyInternalSecretToken;

function extractRequestOrigin(req: Request): string | null {
  const originHeader = req.headers.origin;
  if (typeof originHeader === 'string' && originHeader.trim().length > 0) {
    return originHeader.trim().replace(/\/+$/, '');
  }
  const refererHeader = req.headers.referer;
  if (typeof refererHeader === 'string' && refererHeader.trim().length > 0) {
    try {
      return new URL(refererHeader.trim()).origin;
    } catch {
      return null;
    }
  }
  return null;
}

const PENDING_MFA_ALLOWED_EXACT_PATHS: ReadonlySet<string> = new Set([
  '/api/v1/auth/logout',
  '/bff/v1/auth/logout',
  '/bff/v1/storefront/auth/logout',
  '/api/v1/auth/refresh',
  '/bff/v1/auth/refresh',
  '/bff/v1/storefront/auth/refresh',
]);

const PENDING_MFA_ALLOWED_PREFIXES: readonly string[] = [
  '/api/v1/auth/2fa/',
  '/bff/v1/auth/2fa/',
  '/bff/v1/storefront/auth/2fa/',
];

function isPendingMfaAllowedPath(pathname: string | undefined): boolean {
  if (!pathname) return false;
  const decoded = decodeNormalizedPathname(pathname);
  if (!decoded) return false;
  const clean = decoded.replace(/\/+$/, '').toLowerCase();
  return (
    PENDING_MFA_ALLOWED_EXACT_PATHS.has(clean) ||
    PENDING_MFA_ALLOWED_PREFIXES.some((prefix) => clean.startsWith(prefix))
  );
}

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    @Inject(JwtVerifierService) private readonly jwtVerifier: JwtVerifierService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const requestPath = req.originalUrl || req.url;
    const user = await this.jwtVerifier.verifyRequest(req, { requestPath });
    if (!isLoginAllowedForRoles(user.roles)) {
      const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          'Vai trò tài khoản này không còn được phép đăng nhập hoặc truy cập hệ thống (Kiến trúc 2 Portals).',
          { roles: user.roles },
          { correlationId, service: '@atelier/bff' },
        ),
        HttpStatus.FORBIDDEN,
      );
    }
    if (
      user.mfaRequired === true &&
      user.mfaVerified !== true &&
      !isPendingMfaAllowedPath(requestPath)
    ) {
      const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.MFA_REQUIRED,
          'Two-factor authentication (2FA) verification is required before accessing this endpoint.',
          { roles: user.roles },
          { correlationId, service: '@atelier/bff' },
        ),
        HttpStatus.FORBIDDEN,
      );
    }
    return true;
  }
}

export function buildAuthRequiredForServiceException(
  correlationId?: string,
  serviceName = '@atelier/bff',
): HttpException {
  const envelope = createApiErrorResponse(
    ErrorCode.AUTH_REQUIRED_FOR_SERVICE,
    AUTH_REQUIRED_FOR_SERVICE_MESSAGE,
    undefined,
    { correlationId, service: serviceName },
  );
  return new HttpException(
    {
      statusCode: HttpStatus.UNAUTHORIZED,
      code: ErrorCode.AUTH_REQUIRED_FOR_SERVICE,
      message: AUTH_REQUIRED_FOR_SERVICE_MESSAGE,
      ...envelope,
    },
    HttpStatus.UNAUTHORIZED,
  );
}

/**
 * Mandatory Customer Authentication Guard for Storefront Services:
 * - Verifies RS256 JWT signature, expiry, and Redis jti/family revocation via JwtVerifierService.
 * - Rejects unauthenticated / guest / invalid / revoked callers with HTTP 401
 *   and standardized `{ statusCode: 401, code: 'AUTH_REQUIRED_FOR_SERVICE', message: '...' }`.
 */
@Injectable()
export class CustomerAuthGuard implements CanActivate {
  constructor(
    @Inject(JwtVerifierService) private readonly jwtVerifier: JwtVerifierService,
    @Optional() @Inject(BFF_CONFIG_TOKEN) private readonly config?: BffConfig,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const serviceName = this.config?.serviceName ?? '@atelier/bff';

    try {
      const requestPath = req.originalUrl || req.url;
      const user = await this.jwtVerifier.verifyRequest(req, { requestPath });
      if (!user || !user.sub) {
        throw buildAuthRequiredForServiceException(correlationId, serviceName);
      }
      if (!isLoginAllowedForRoles(user.roles)) {
        throw new HttpException(
          createApiErrorResponse(
            ErrorCode.FORBIDDEN,
            'Tài khoản mang vai trò SUPPLIER không được phép truy cập hệ thống (Kiến trúc 2 Portals).',
            { roles: user.roles },
            { correlationId, service: serviceName },
          ),
          HttpStatus.FORBIDDEN,
        );
      }
      if (user.mfaRequired === true && user.mfaVerified !== true) {
        throw new HttpException(
          createApiErrorResponse(
            ErrorCode.MFA_REQUIRED,
            'Tài khoản yêu cầu hoàn tất xác thực 2 lớp (2FA) trước khi truy cập dịch vụ này.',
            { roles: user.roles },
            { correlationId, service: serviceName },
          ),
          HttpStatus.FORBIDDEN,
        );
      }
      return true;
    } catch (err) {
      if (err instanceof HttpException) {
        const status = err.getStatus();
        if (status === HttpStatus.FORBIDDEN || status === HttpStatus.SERVICE_UNAVAILABLE) {
          throw err;
        }
        if (status === HttpStatus.UNAUTHORIZED) {
          throw buildAuthRequiredForServiceException(correlationId, serviceName);
        }
      }
      throw buildAuthRequiredForServiceException(correlationId, serviceName);
    }
  }
}

const EXTERNAL_WEBHOOK_PATH_PREFIXES: readonly string[] = [
  '/bff/v1/payments/webhooks/',
  '/bff/v1/storefront/payments/webhooks/',
  '/bff/v1/payments/vnpay/ipn',
  '/bff/v1/payments/momo/ipn',
  '/bff/v1/payments/payos/webhook',
  '/bff/v1/payments/sepay/webhook',
  '/api/v1/payments/sepay/webhook',
  '/bff/v1/webhooks/shipping/',
  '/webhooks/omnichannel/',
  '/api/v1/webhooks/omnichannel/',
  '/bff/v1/webhooks/omnichannel/',
];

function isExternalWebhookPath(pathname: string): boolean {
  const clean = decodeNormalizedPathname(pathname);
  if (!clean) {
    return false;
  }
  return EXTERNAL_WEBHOOK_PATH_PREFIXES.some((prefix) =>
    prefix.endsWith('/') ? clean.startsWith(prefix) : clean === prefix,
  );
}

const MOBILE_REFRESH_AUTH_PATHS: ReadonlySet<string> = new Set([
  '/bff/v1/auth/refresh',
  '/api/v1/auth/refresh',
]);

const MOBILE_LOGOUT_AUTH_PATHS: ReadonlySet<string> = new Set([
  '/bff/v1/auth/logout',
  '/api/v1/auth/logout',
]);

function readSingleHeaderCaseInsensitive(
  req: Request,
  lowerHeaderName: string,
): string | undefined {
  const headers = req.headers ?? {};
  for (const [key, val] of Object.entries(headers)) {
    if (key.toLowerCase() !== lowerHeaderName) {
      continue;
    }
    if (typeof val === 'string') {
      return val;
    }
    // Reject duplicate multi-value headers to prevent header smuggling
    if (Array.isArray(val) && val.length === 1 && typeof val[0] === 'string') {
      return val[0];
    }
    return undefined;
  }
  return undefined;
}

function hasNonEmptyOriginOrRefererHeader(req: Request): boolean {
  const rawOrigin = readSingleHeaderCaseInsensitive(req, 'origin');
  if (typeof rawOrigin === 'string' && rawOrigin.trim().length > 0) {
    return true;
  }
  const rawReferer = readSingleHeaderCaseInsensitive(req, 'referer');
  if (typeof rawReferer === 'string' && rawReferer.trim().length > 0) {
    return true;
  }
  // Also guard against duplicate origin/referer arrays
  if (Array.isArray(req.headers?.origin) || Array.isArray(req.headers?.referer)) {
    return true;
  }
  return false;
}

export function isAllowedCsrfOrigin(
  origin: string | null | undefined,
  allowedOrigins: readonly string[],
  effectiveNodeEnv: string = 'production',
): boolean {
  if (!origin) {
    return false;
  }
  const normalized = origin.trim().replace(/\/+$/, '');
  if (!normalized) {
    return false;
  }
  if (allowedOrigins.includes(normalized)) {
    return true;
  }
  // V-17: Remote dev origins (LAN/Dev Tunnels/Tailscale) are strictly limited to explicit development.
  return (
    effectiveNodeEnv.trim().toLowerCase() === 'development' &&
    isAllowedNonProdRemotePortalOrigin(normalized, effectiveNodeEnv)
  );
}

/**
 * Zero-Trust Dual-Mode Mobile Bearer Auth detector for CsrfOriginGuard.
 * Strictly limited to `/bff/v1/auth/{refresh,logout}` and `/api/v1/auth/{refresh,logout}`:
 *  1. Requires `x-client-platform` in `MOBILE_CLIENT_PLATFORMS` (`mobile-capacitor` | `mobile-native`).
 *  2. Requires either NO `Origin`/`Referer` (native HTTP client) OR an Origin inside `allowedOrigins`
 *     (or an allowed non-prod Dev Tunnel origin). Hostile browser origins (e.g. `https://evil.com`)
 *     are ALWAYS rejected.
 *  3. On refresh, requires a non-empty JSON body `refreshToken` (length >= 16).
 *     On logout, requires either body `refreshToken` (length >= 16) OR `Authorization: Bearer <token>`.
 */
export function isMobileBearerAuthRequest(
  req: Request,
  allowedOrigins: readonly string[],
  effectiveNodeEnv: string = 'production',
): boolean {
  const decodedPath = decodeNormalizedPathname(req.originalUrl || req.url || '');
  const cleanPath = decodedPath ? decodedPath.replace(/\/+$/, '') : '';
  const isRefreshPath = MOBILE_REFRESH_AUTH_PATHS.has(cleanPath);
  const isLogoutPath = MOBILE_LOGOUT_AUTH_PATHS.has(cleanPath);
  if (!isRefreshPath && !isLogoutPath) {
    return false;
  }

  const clientPlatform = readSingleHeaderCaseInsensitive(req, HTTP_HEADERS.CLIENT_PLATFORM);
  if (!isMobileClientPlatform(clientPlatform)) {
    return false;
  }

  // If browser/WebView sends Origin or Referer, it MUST be in the strict allowlist
  if (hasNonEmptyOriginOrRefererHeader(req)) {
    const origin = extractRequestOrigin(req);
    if (!isAllowedCsrfOrigin(origin, allowedOrigins, effectiveNodeEnv)) {
      return false;
    }
  }

  const bodyObj =
    req.body && typeof req.body === 'object' && !Array.isArray(req.body)
      ? (req.body as Record<string, unknown>)
      : null;
  const hasBodyRefreshToken =
    typeof bodyObj?.refreshToken === 'string' && bodyObj.refreshToken.trim().length >= 16;

  if (isRefreshPath) {
    return hasBodyRefreshToken;
  }

  // Logout allows either body refreshToken OR non-empty Authorization: Bearer <token>
  if (hasBodyRefreshToken) {
    return true;
  }
  const authHeader = readSingleHeaderCaseInsensitive(req, 'authorization');
  return Boolean(authHeader && /^Bearer\s+\S+$/i.test(authHeader.trim()));
}

@Injectable()
export class CsrfOriginGuard implements CanActivate {
  constructor(@Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    if (isExternalWebhookPath(req.originalUrl || req.url || '')) {
      return true;
    }
    const appEnvLower = (this.config.appEnv ?? '').trim().toLowerCase();
    const effectiveNodeEnv = isProductionRuntime(this.config.nodeEnv, this.config.appEnv)
      ? 'production'
      : appEnvLower === 'staging'
        ? 'staging'
        : this.config.nodeEnv;
    if (
      isMobileBearerAuthRequest(req, this.config.csrfAllowedOrigins, effectiveNodeEnv)
    ) {
      return true;
    }
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);

    // 1. Validate Origin (or Referer origin) against strict allowlist (+ non-prod Dev Tunnel origin)
    const origin = extractRequestOrigin(req);
    if (!isAllowedCsrfOrigin(origin, this.config.csrfAllowedOrigins, effectiveNodeEnv)) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.CSRF_INVALID,
          `Missing or disallowed Origin "${origin ?? 'none'}" on state-changing auth endpoint.`,
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.FORBIDDEN,
      );
    }

    // 2. Validate X-CSRF-Token header presence & Double-Submit Cookie match
    const rawCsrfHeader = req.headers['x-csrf-token'];
    const csrfHeader = Array.isArray(rawCsrfHeader)
      ? rawCsrfHeader[0]?.trim()
      : rawCsrfHeader?.trim();

    if (!csrfHeader) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.CSRF_INVALID,
          'Missing required X-CSRF-Token header.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.FORBIDDEN,
      );
    }

    const rawCsrfCookie = extractCookieValue(req, 'atelier_csrf_token');
    const csrfCookie = rawCsrfCookie?.trim();

    if (!csrfCookie) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.CSRF_INVALID,
          'Missing required atelier_csrf_token cookie.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.FORBIDDEN,
      );
    }

    if (!timingSafeStringEqual(csrfHeader, csrfCookie)) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.CSRF_INVALID,
          'X-CSRF-Token header does not match atelier_csrf_token cookie.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.FORBIDDEN,
      );
    }

    return true;
  }
}

@Injectable()
export class AdminPortalGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const user = req.user;

    if (!user) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.UNAUTHORIZED,
          'Authentication required for Admin Portal endpoints.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.UNAUTHORIZED,
      );
    }

    // Hard-reject CUSTOMER and SUPPLIER; permit ONLY ADMIN_PORTAL_ROLES
    const hasAdminRole = user.roles.some((role) => ADMIN_PORTAL_ROLES.includes(role));
    if (!hasAdminRole) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          'Only internal Admin Portal roles may access /api/v1/admin/* endpoints.',
          { roles: user.roles },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.FORBIDDEN,
      );
    }

    // Mandatory 2FA enforcement for MFA-required roles AND opt-in MFA-enabled accounts (V-02)
    if (
      (isMfaRequiredForRoles(user.roles) || user.mfaRequired === true) &&
      user.mfaVerified !== true
    ) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.MFA_REQUIRED,
          'Two-factor authentication (2FA) verification is required before accessing Admin Ledger endpoints.',
          { roles: user.roles },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.FORBIDDEN,
      );
    }

    const userPermissions = Array.isArray(user.permissions) ? user.permissions : [];

    // Fine-grained per-route permission check (ALL required; dynamic JWT permissions only — V-03)
    const requiredPermissions =
      this.reflector.getAllAndOverride<Permission[] | undefined>(
        REQUIRED_PERMISSIONS_METADATA_KEY,
        [context.getHandler(), context.getClass()],
      ) ?? [];

    if (requiredPermissions.length > 0 && !user.roles.includes(Role.SUPER_ADMIN)) {
      const missing = requiredPermissions.filter((perm) => !userPermissions.includes(perm));
      if (missing.length > 0) {
        throw new HttpException(
          createApiErrorResponse(
            ErrorCode.FORBIDDEN,
            `Insufficient permissions: missing [${missing.join(', ')}].`,
            { missingPermissions: missing },
            { correlationId, service: this.config.serviceName },
          ),
          HttpStatus.FORBIDDEN,
        );
      }
    }

    // Fine-grained per-route OR-permission check (ANY one required; dynamic JWT permissions only — V-03)
    const requiredAnyPermissions =
      this.reflector.getAllAndOverride<Permission[] | undefined>(
        REQUIRED_ANY_PERMISSIONS_METADATA_KEY,
        [context.getHandler(), context.getClass()],
      ) ?? [];

    if (requiredAnyPermissions.length > 0 && !user.roles.includes(Role.SUPER_ADMIN)) {
      const hasAny = requiredAnyPermissions.some((perm) => userPermissions.includes(perm));
      if (!hasAny) {
        throw new HttpException(
          createApiErrorResponse(
            ErrorCode.FORBIDDEN,
            `Insufficient permissions: requires at least one of [${requiredAnyPermissions.join(', ')}].`,
            { requiredAnyPermissions },
            { correlationId, service: this.config.serviceName },
          ),
          HttpStatus.FORBIDDEN,
        );
      }
    }

    return true;
  }
}

export type BufferedTryOnRequest = AuthenticatedRequest & {
  rawBody?: Buffer;
  _collectedRawBody?: Buffer;
};

const PRIVACY_CONSENT_FIELD_NAMES = ['privacyConsent', 'privacy_consent'] as const;

function readHeaderString(req: Request, lowerHeaderName: string): string | undefined {
  return readSingleHeader(req.headers, lowerHeaderName) ?? undefined;
}

/**
 * Extracts a plain form-field value from a raw `multipart/form-data` payload buffer
 * without mutating binary file parts.
 */
export function extractMultipartFieldValue(
  rawBody: Buffer,
  contentType: string,
  fieldNames: readonly string[],
): string | null {
  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2];
  if (!boundary || rawBody.length === 0) {
    return null;
  }

  const wanted = new Set(fieldNames);
  const rawLatin1 = rawBody.toString('latin1');
  const delimiter = `--${boundary}`;
  const parts = rawLatin1.split(delimiter);

  // Skip preamble (index 0) and inspect each multipart part
  for (let i = 1; i < parts.length; i += 1) {
    const part = parts[i];
    if (!part || part.startsWith('--')) {
      continue;
    }

    let headerEndIdx = part.indexOf('\r\n\r\n');
    let sepLen = 4;
    if (headerEndIdx === -1) {
      headerEndIdx = part.indexOf('\n\n');
      sepLen = 2;
    }
    if (headerEndIdx === -1) {
      continue;
    }

    const headerSection = part.slice(0, headerEndIdx);
    const dispositionLine = headerSection
      .split(/\r?\n/)
      .find((line) => line.toLowerCase().startsWith('content-disposition:'));
    if (!dispositionLine) {
      continue;
    }

    // Skip uploaded file parts; only match scalar form fields
    if (/;\s*filename=/i.test(dispositionLine)) {
      continue;
    }

    const nameMatch = dispositionLine.match(/;\s*name=(?:"([^"]+)"|([^;\s]+))/i);
    const fieldName = nameMatch?.[1] ?? nameMatch?.[2];
    if (!fieldName || !wanted.has(fieldName)) {
      continue;
    }

    let bodySlice = part.slice(headerEndIdx + sepLen);
    if (bodySlice.endsWith('\r\n')) {
      bodySlice = bodySlice.slice(0, -2);
    } else if (bodySlice.endsWith('\n')) {
      bodySlice = bodySlice.slice(0, -1);
    }

    return Buffer.from(bodySlice, 'latin1').toString('utf8').trim();
  }

  return null;
}

function isMultipartOrFormConsentTrue(value: unknown): boolean {
  if (value === true) {
    return true;
  }
  if (typeof value === 'string') {
    return value.trim().toLowerCase() === 'true';
  }
  return false;
}

/**
 * Shield 4 — `PrivacyConsentAndRoomAuthGuard` HTTP consent evaluator.
 * - JSON requests require strict boolean `privacyConsent === true` (or `privacy_consent === true`).
 * - `multipart/form-data` and `application/x-www-form-urlencoded` requests accept boolean `true`
 *   or case-insensitive `'true'` string from form fields.
 * - Raw `image/*` / `application/octet-stream` uploads require `X-Privacy-Consent: true` or `?privacyConsent=true`.
 */
export function hasValidPrivacyConsent(
  req: BufferedTryOnRequest,
  rawBodyOverride?: Buffer,
): boolean {
  const contentType = (readHeaderString(req, 'content-type') ?? '').toLowerCase();
  const bodyObj =
    req.body && typeof req.body === 'object' && !Array.isArray(req.body)
      ? (req.body as Record<string, unknown>)
      : null;

  if (contentType.includes('multipart/form-data')) {
    if (bodyObj) {
      const parsedVal = bodyObj.privacyConsent ?? bodyObj.privacy_consent;
      if (parsedVal !== undefined) {
        return isMultipartOrFormConsentTrue(parsedVal);
      }
    }
    const buf = rawBodyOverride ?? req._collectedRawBody ?? req.rawBody;
    if (buf && Buffer.isBuffer(buf)) {
      const extracted = extractMultipartFieldValue(
        buf,
        readHeaderString(req, 'content-type') ?? '',
        PRIVACY_CONSENT_FIELD_NAMES,
      );
      return extracted !== null && extracted.toLowerCase() === 'true';
    }
    return false;
  }

  if (contentType.includes('application/x-www-form-urlencoded')) {
    if (!bodyObj) {
      return false;
    }
    const formVal = bodyObj.privacyConsent ?? bodyObj.privacy_consent;
    return isMultipartOrFormConsentTrue(formVal);
  }

  if (
    contentType.startsWith('image/') ||
    contentType.includes('application/octet-stream')
  ) {
    const headerVal = readHeaderString(req, 'x-privacy-consent');
    if (headerVal && headerVal.trim().toLowerCase() === 'true') {
      return true;
    }
    const query = (req.query ?? {}) as Record<string, unknown>;
    const queryVal = query.privacyConsent ?? query.privacy_consent;
    return isMultipartOrFormConsentTrue(queryVal);
  }

  // Default / JSON request: require strict boolean true
  if (!bodyObj) {
    return false;
  }
  return bodyObj.privacyConsent === true || bodyObj.privacy_consent === true;
}

export function buildPrivacyConsentRequiredException(
  req: Request,
  serviceName: string,
): HttpException {
  const correlationId = getOrCreateCorrelationId((req.headers ?? {}) as HeaderBag);
  return new HttpException(
    {
      ...createApiErrorResponse(
        ErrorCode.PRIVACY_CONSENT_REQUIRED,
        'Explicit 15-minute privacy consent (privacyConsent: true) is required before processing any Virtual Try-On request.',
        {
          shield: 'PrivacyConsentAndRoomAuthGuard',
          requiredField: 'privacyConsent',
        },
        { correlationId, service: serviceName },
      ),
      code: ErrorCode.PRIVACY_CONSENT_REQUIRED,
      errorCode: ErrorCode.PRIVACY_CONSENT_REQUIRED,
    },
    HttpStatus.BAD_REQUEST,
  );
}

/**
 * Shield 4 (`PrivacyConsentAndRoomAuthGuard`) for Try-On synthesis, job creation, session creation,
 * and upload endpoints. Rejects requests lacking explicit `privacyConsent: true` with HTTP 400
 * (`PRIVACY_CONSENT_REQUIRED`). Supports both JSON and `multipart/form-data` (`'true'` string).
 */
@Injectable()
export class PrivacyConsentAndRoomAuthGuard implements CanActivate {
  constructor(@Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<BufferedTryOnRequest>();
    const contentType = (readHeaderString(req, 'content-type') ?? '').toLowerCase();

    if (contentType.includes('multipart/form-data')) {
      const bodyObj =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as Record<string, unknown>)
          : null;
      const hasBodyConsentField = Boolean(
        bodyObj &&
          (bodyObj.privacyConsent !== undefined ||
            bodyObj.privacy_consent !== undefined),
      );

      if (
        !hasBodyConsentField &&
        !req._collectedRawBody &&
        !req.rawBody &&
        typeof req.on === 'function' &&
        !req.readableEnded
      ) {
        try {
          req._collectedRawBody = await collectRawRequestBody(req);
        } catch (error) {
          const correlationId = getOrCreateCorrelationId(
            (req.headers ?? {}) as HeaderBag,
          );
          throw new HttpException(
            createApiErrorResponse(
              ErrorCode.VALIDATION_ERROR,
              error instanceof Error
                ? error.message
                : 'Uploaded try-on payload exceeds maximum allowed size.',
              undefined,
              { correlationId, service: this.config.serviceName },
            ),
            HttpStatus.PAYLOAD_TOO_LARGE,
          );
        }
      }
    }

    if (!hasValidPrivacyConsent(req)) {
      throw buildPrivacyConsentRequiredException(req, this.config.serviceName);
    }

    return true;
  }
}
