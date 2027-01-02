import * as crypto from 'node:crypto';
import * as path from 'node:path';
import { HttpException, HttpStatus, Inject, Injectable } from '@nestjs/common';
import {
  ADMIN_PORTAL_ROLES,
  createApiErrorResponse,
  ErrorCode,
  isMfaRequiredForRoles,
  JwtAccessPayloadSchema,
  type JwtAccessPayload,
} from '@atelier/contracts';
import {
  createLogger,
  getOrCreateCorrelationId,
  type HeaderBag,
  type Logger,
} from '@atelier/observability';
import { BffRedisService } from '../common/redis.service';
import {
  BFF_CONFIG_TOKEN,
  BFF_SERVICE_NAME,
  isProductionRuntime,
  type BffConfig,
} from '../config/env';
import type { AuthenticatedRequest } from './auth-types';

interface JsonWebKeyEntry {
  kty: string;
  kid?: string;
  use?: string;
  alg?: string;
  n?: string;
  e?: string;
  [key: string]: unknown;
}

interface JwksDocument {
  keys?: JsonWebKeyEntry[];
}

interface JwtHeader {
  alg?: string;
  typ?: string;
  kid?: string;
}

export interface VerifyAccessTokenOptions {
  requireStrictRevocation?: boolean;
  requestPath?: string;
  allowPendingMfa?: boolean;
}

export const SENSITIVE_CUSTOMER_PATH_PATTERNS: readonly string[] = [
  '/payments',
  '/orders',
  '/checkout',
  '/rma',
  '/password',
  '/auth/change-password',
  '/auth/2fa',
  '/auth/me',
  '/recovery-codes',
  '/customers',
  '/account',
  '/chat/sessions',
  '/attachments',
  '/einvoice',
  '/wallet',
  '/refund',
];

export function decodeNormalizedPathname(requestPath?: string): string | null {
  if (!requestPath) {
    return '';
  }
  const raw = (requestPath.split(/[?#]/)[0] ?? '').trim();
  if (!raw) {
    return '';
  }
  try {
    const decoded = decodeURIComponent(raw).replace(/\/{2,}/g, '/');
    return path.posix.normalize(decoded.startsWith('/') ? decoded : `/${decoded}`);
  } catch {
    return null;
  }
}

export function isSensitiveCustomerPath(requestPath?: string): boolean {
  const decoded = decodeNormalizedPathname(requestPath);
  if (decoded === null) {
    return true;
  }
  const cleanPath = decoded.toLowerCase();
  if (!cleanPath) {
    return false;
  }
  return SENSITIVE_CUSTOMER_PATH_PATTERNS.some((pattern) => cleanPath.includes(pattern));
}

const JWKS_CACHE_TTL_MS = 5 * 60 * 1000;

function decodeBase64Url(segment: string): Buffer {
  const base64 = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=');
  return Buffer.from(padded, 'base64');
}

function parseJsonSegment<T>(segment: string): T | null {
  try {
    const decoded = decodeBase64Url(segment).toString('utf8');
    return JSON.parse(decoded) as T;
  } catch {
    return null;
  }
}

@Injectable()
export class JwtVerifierService {
  private readonly logger: Logger = createLogger(BFF_SERVICE_NAME);
  private readonly keyCache = new Map<string, crypto.KeyObject>();
  private defaultKey: crypto.KeyObject | null = null;
  private lastFetchedAtMs = 0;
  private inflightFetch: Promise<void> | null = null;

  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(BffRedisService) private readonly redis: BffRedisService,
  ) {}

  async verifyRequest(
    req: AuthenticatedRequest,
    options?: VerifyAccessTokenOptions,
  ): Promise<JwtAccessPayload> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const authHeader = req.headers.authorization;

    if (!authHeader || typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
      throw this.buildAuthError(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.UNAUTHORIZED,
        'Missing or malformed Authorization Bearer token.',
        correlationId,
      );
    }

    const token = authHeader.slice(7).trim();
    if (!token) {
      throw this.buildAuthError(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.UNAUTHORIZED,
        'Empty Bearer token.',
        correlationId,
      );
    }

    const requestPath = options?.requestPath ?? (req.originalUrl || req.url);
    const payload = await this.verifyAccessToken(token, correlationId, {
      ...options,
      requestPath,
    });
    req.user = payload;
    return payload;
  }

  async verifyRequestOptional(
    req: AuthenticatedRequest,
    options?: VerifyAccessTokenOptions,
  ): Promise<JwtAccessPayload | null> {
    const authHeader = req.headers.authorization;
    if (!authHeader || typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
      return null;
    }
    const token = authHeader.slice(7).trim();
    if (!token) {
      return null;
    }
    try {
      const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
      const requestPath = options?.requestPath ?? (req.originalUrl || req.url);
      const payload = await this.verifyAccessToken(token, correlationId, {
        ...options,
        requestPath,
      });
      if (
        !options?.allowPendingMfa &&
        (isMfaRequiredForRoles(payload.roles) || payload.mfaRequired === true) &&
        payload.mfaVerified !== true
      ) {
        throw this.buildAuthError(
          HttpStatus.FORBIDDEN,
          ErrorCode.MFA_REQUIRED,
          'Two-factor authentication (2FA) verification is required before accessing this endpoint.',
          correlationId,
        );
      }
      req.user = payload;
      return payload;
    } catch (err) {
      if (err instanceof HttpException) {
        const status = err.getStatus();
        if (status === HttpStatus.FORBIDDEN || status === HttpStatus.SERVICE_UNAVAILABLE) {
          throw err;
        }
      }
      return null;
    }
  }

  async verifyAccessToken(
    token: string,
    correlationId?: string,
    options?: VerifyAccessTokenOptions,
  ): Promise<JwtAccessPayload> {
    const segments = token.split('.');
    if (segments.length !== 3 || !segments[0] || !segments[1] || !segments[2]) {
      throw this.buildAuthError(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.UNAUTHORIZED,
        'Malformed JWT token structure.',
        correlationId,
      );
    }

    const [headerB64, payloadB64, signatureB64] = segments;
    const header = parseJsonSegment<JwtHeader>(headerB64);
    if (!header || header.alg !== 'RS256') {
      throw this.buildAuthError(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.UNAUTHORIZED,
        'Only RS256 signed access tokens are accepted.',
        correlationId,
      );
    }

    const publicKey = await this.resolvePublicKey(header.kid, correlationId);
    const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'utf8');
    const signature = decodeBase64Url(signatureB64);

    let signatureValid = false;
    try {
      signatureValid = crypto.verify('RSA-SHA256', signingInput, publicKey, signature);
    } catch {
      signatureValid = false;
    }

    if (!signatureValid) {
      throw this.buildAuthError(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.UNAUTHORIZED,
        'Invalid RS256 JWT signature.',
        correlationId,
      );
    }

    const rawPayload = parseJsonSegment<Record<string, unknown>>(payloadB64);
    if (!rawPayload) {
      throw this.buildAuthError(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.UNAUTHORIZED,
        'Malformed JWT payload.',
        correlationId,
      );
    }

    const normalizedRaw: Record<string, unknown> = {
      ...rawPayload,
      supplierId:
        typeof rawPayload.supplierId === 'string' && rawPayload.supplierId.trim().length > 0
          ? rawPayload.supplierId.trim()
          : null,
      permissions: Array.isArray(rawPayload.permissions) ? rawPayload.permissions : [],
    };

    const parsed = JwtAccessPayloadSchema.safeParse(normalizedRaw);
    if (!parsed.success) {
      throw this.buildAuthError(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.UNAUTHORIZED,
        'Access token claims failed schema validation.',
        correlationId,
      );
    }

    const payload = parsed.data;
    const nowSeconds = Math.floor(Date.now() / 1000);
    if (nowSeconds >= payload.exp) {
      throw this.buildAuthError(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.UNAUTHORIZED,
        'Access token has expired.',
        correlationId,
      );
    }

    // Immediate Redis revocation & permissionVersion check (< 1ms)
    // In production, ALL Admin JWTs AND sensitive Customer routes (or CUSTOMER_JWT_STRICT_REVOCATION=true)
    // MUST fail-closed with 503 DEPENDENCY_UNAVAILABLE if Redis is unavailable.
    const isProduction =
      isProductionRuntime(this.config.nodeEnv, this.config.appEnv ?? '') ||
      isProductionRuntime('', process.env.APP_ENV);
    const isAdminToken = payload.roles.some((role) => ADMIN_PORTAL_ROLES.includes(role));
    const customerStrictEnv =
      (process.env.CUSTOMER_JWT_STRICT_REVOCATION ?? '').trim().toLowerCase() === 'true';
    const isSensitiveCustomerRoute =
      options?.requireStrictRevocation === true ||
      isSensitiveCustomerPath(options?.requestPath) ||
      customerStrictEnv;
    const requireStrictRevocationCheck =
      isProduction && (isAdminToken || isSensitiveCustomerRoute);

    let lockedFlag: string | null;
    let redisPermVerRaw: string | null;
    let revokedJtiFlag: string | null;

    if (requireStrictRevocationCheck) {
      try {
        if (typeof this.redis.getStrict === 'function') {
          [lockedFlag, redisPermVerRaw, revokedJtiFlag] = await Promise.all([
            this.redis.getStrict(`user:locked:${payload.sub}`),
            this.redis.getStrict(`user:perm_ver:${payload.sub}`),
            this.redis.getStrict(`revoked_jti:${payload.jti}`),
          ]);
        } else {
          if (typeof this.redis.isConnected === 'function' && !this.redis.isConnected()) {
            throw new Error('Redis revocation store disconnected');
          }
          [lockedFlag, redisPermVerRaw, revokedJtiFlag] = await Promise.all([
            this.redis.getSafe(`user:locked:${payload.sub}`),
            this.redis.getSafe(`user:perm_ver:${payload.sub}`),
            this.redis.getSafe(`revoked_jti:${payload.jti}`),
          ]);
        }
      } catch (error) {
        this.logger.error(
          {
            sub: payload.sub,
            roles: payload.roles,
            requestPath: options?.requestPath,
            isAdminToken,
            correlationId,
            err: error instanceof Error ? error.message : String(error),
          },
          isAdminToken
            ? 'Redis revocation store unavailable in production — failing closed for Admin JWT'
            : 'Redis revocation store unavailable in production — failing closed for sensitive Customer route',
        );
        throw this.buildAuthError(
          HttpStatus.SERVICE_UNAVAILABLE,
          ErrorCode.DEPENDENCY_UNAVAILABLE,
          isAdminToken
            ? 'Authentication revocation store unavailable; admin access blocked fail-closed in production.'
            : 'Authentication revocation store unavailable; sensitive customer access blocked fail-closed in production.',
          correlationId,
        );
      }
    } else {
      [lockedFlag, redisPermVerRaw, revokedJtiFlag] = await Promise.all([
        this.redis.getSafe(`user:locked:${payload.sub}`),
        this.redis.getSafe(`user:perm_ver:${payload.sub}`),
        this.redis.getSafe(`revoked_jti:${payload.jti}`),
      ]);
    }

    if (lockedFlag === '1' || lockedFlag === 'true') {
      throw this.buildAuthError(
        HttpStatus.FORBIDDEN,
        ErrorCode.PERMISSION_REVOKED,
        'Account is locked. Access denied immediately.',
        correlationId,
      );
    }

    if (redisPermVerRaw !== null) {
      const redisPermVer = Number.parseInt(redisPermVerRaw, 10);
      if (Number.isFinite(redisPermVer) && redisPermVer !== payload.permissionVersion) {
        throw this.buildAuthError(
          HttpStatus.FORBIDDEN,
          ErrorCode.PERMISSION_REVOKED,
          'Role or permission version has been revoked. Please re-authenticate.',
          correlationId,
        );
      }
    }

    if (revokedJtiFlag !== null) {
      throw this.buildAuthError(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.UNAUTHORIZED,
        'Access token has been revoked.',
        correlationId,
      );
    }

    return payload;
  }

  private async resolvePublicKey(
    kid: string | undefined,
    correlationId?: string,
  ): Promise<crypto.KeyObject> {
    const cacheExpired = Date.now() - this.lastFetchedAtMs > JWKS_CACHE_TTL_MS;
    const needsFetch =
      cacheExpired || (kid ? !this.keyCache.has(kid) : !this.defaultKey);

    if (needsFetch) {
      const joinedExistingInflight = this.inflightFetch !== null;
      await this.refreshJwks(correlationId);
      const foundAfterFetch = kid ? this.keyCache.get(kid) : this.defaultKey;
      if (foundAfterFetch) {
        return foundAfterFetch;
      }
      // If we coalesced onto an in-flight JWKS refresh started before key rotation,
      // perform one forced fresh fetch for the newly rotated kid.
      if (joinedExistingInflight) {
        await this.refreshJwks(correlationId);
      }
    }

    const resolved = kid ? this.keyCache.get(kid) : this.defaultKey;
    if (!resolved) {
      throw this.buildAuthError(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.UNAUTHORIZED,
        `Signing key "${kid ?? 'default'}" not found in auth JWKS.`,
        correlationId,
      );
    }

    return resolved;
  }

  private async refreshJwks(correlationId?: string): Promise<void> {
    if (this.inflightFetch) {
      await this.inflightFetch;
      return;
    }

    const jwksUrl = `${this.config.upstreams.authCustomerUrl}/.well-known/jwks.json`;

    this.inflightFetch = (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3000);
      try {
        const res = await fetch(jwksUrl, {
          method: 'GET',
          headers: correlationId ? { 'X-Correlation-Id': correlationId } : undefined,
          signal: controller.signal,
        });
        if (!res.ok) {
          throw new Error(`JWKS endpoint returned HTTP ${res.status}`);
        }
        const doc = (await res.json()) as JwksDocument;
        const keys = Array.isArray(doc.keys) ? doc.keys : [];

        const nextKeyCache = new Map<string, crypto.KeyObject>();
        let nextDefaultKey: crypto.KeyObject | null = null;

        for (const jwk of keys) {
          if (jwk.kty !== 'RSA' || !jwk.n || !jwk.e) {
            continue;
          }
          const keyObject = crypto.createPublicKey({
            key: jwk as crypto.JsonWebKey,
            format: 'jwk',
          });
          if (!nextDefaultKey) {
            nextDefaultKey = keyObject;
          }
          if (jwk.kid) {
            nextKeyCache.set(jwk.kid, keyObject);
          }
        }

        if (nextKeyCache.size > 0 || nextDefaultKey !== null) {
          this.keyCache.clear();
          for (const [k, v] of nextKeyCache.entries()) {
            this.keyCache.set(k, v);
          }
          this.defaultKey = nextDefaultKey;
        }

        this.lastFetchedAtMs = Date.now();
        this.logger.info({ keyCount: this.keyCache.size }, 'Refreshed RS256 JWKS public keys');
      } catch (error) {
        this.logger.warn(
          { jwksUrl, err: error instanceof Error ? error.message : String(error) },
          'Failed to fetch RS256 JWKS from auth-customer',
        );
        if (!this.defaultKey && this.keyCache.size === 0) {
          throw this.buildAuthError(
            HttpStatus.SERVICE_UNAVAILABLE,
            ErrorCode.DEPENDENCY_UNAVAILABLE,
            'Authentication JWKS service is unavailable.',
            correlationId,
          );
        }
      } finally {
        clearTimeout(timer);
        this.inflightFetch = null;
      }
    })();

    await this.inflightFetch;
  }

  private buildAuthError(
    status: HttpStatus,
    code: ErrorCode,
    message: string,
    correlationId?: string,
  ): HttpException {
    return new HttpException(
      createApiErrorResponse(code, message, undefined, {
        correlationId,
        service: this.config.serviceName,
      }),
      status,
    );
  }
}
