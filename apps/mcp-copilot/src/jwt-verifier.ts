import { createPublicKey, verify, type JsonWebKey, type KeyObject } from 'node:crypto';
import { Role } from '@atelier/contracts';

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

export interface VerifiedJwtResult {
  valid: boolean;
  payload: Record<string, unknown> | null;
  reason?: string;
}

const JWKS_CACHE_TTL_MS = 5 * 60 * 1000;
const VALID_ROLE_SET: ReadonlySet<string> = new Set(Object.values(Role));

function decodeBase64Url(segment: string): Buffer {
  const base64 = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=');
  return Buffer.from(padded, 'base64');
}

function parseJsonSegment<T>(segment: string): T | null {
  try {
    const json = decodeBase64Url(segment).toString('utf8');
    const parsed: unknown = JSON.parse(json);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as T;
    }
    return null;
  } catch {
    return null;
  }
}

export function inspectRawJwtStructure(rawToken: string): {
  isThreePartJwt: boolean;
  header: JwtHeader | null;
  payload: Record<string, unknown> | null;
  signatureSegment: string;
  claimedRoles: Role[];
  claimsPrivilegedRole: boolean;
} {
  const raw = rawToken.replace(/^Bearer\s+/i, '').trim();
  const segments = raw.split('.');
  if (segments.length !== 3) {
    return {
      isThreePartJwt: false,
      header: null,
      payload: null,
      signatureSegment: '',
      claimedRoles: [],
      claimsPrivilegedRole: false,
    };
  }
  const header = segments[0] ? parseJsonSegment<JwtHeader>(segments[0]) : null;
  const payload = segments[1] ? parseJsonSegment<Record<string, unknown>>(segments[1]) : null;
  const signatureSegment = segments[2] ?? '';

  const rawRoles = Array.isArray(payload?.roles)
    ? payload.roles
    : typeof payload?.role === 'string'
      ? [payload.role]
      : [];
  const claimedRoles = rawRoles
    .map((item) => String(item).trim().toUpperCase())
    .filter((item): item is Role => VALID_ROLE_SET.has(item));

  const claimsPrivilegedRole = claimedRoles.some((role) => role !== Role.CUSTOMER);

  return {
    isThreePartJwt: true,
    header,
    payload,
    signatureSegment,
    claimedRoles,
    claimsPrivilegedRole,
  };
}

export class McpJwtVerifier {
  private readonly keyCache = new Map<string, KeyObject>();
  private defaultKey: KeyObject | null = null;
  private lastFetchedAtMs = 0;
  private inflightFetch: Promise<void> | null = null;
  private readonly jwksUrl: string | null;

  constructor(options: {
    authServiceUrl?: string;
    staticPublicKeys?: Record<string, KeyObject | string>;
  }) {
    const trimmedUrl = options.authServiceUrl?.trim().replace(/\/+$/, '');
    this.jwksUrl = trimmedUrl ? `${trimmedUrl}/.well-known/jwks.json` : null;

    if (options.staticPublicKeys) {
      for (const [kid, keyOrPem] of Object.entries(options.staticPublicKeys)) {
        const keyObj =
          typeof keyOrPem === 'string' ? createPublicKey(keyOrPem) : keyOrPem;
        if (!this.defaultKey) {
          this.defaultKey = keyObj;
        }
        this.keyCache.set(kid, keyObj);
      }
      this.lastFetchedAtMs = Date.now();
    }
  }

  isConfigured(): boolean {
    return Boolean(this.jwksUrl || this.defaultKey || this.keyCache.size > 0);
  }

  async verifyBearerJwt(
    rawToken: string,
    correlationId?: string,
  ): Promise<VerifiedJwtResult> {
    const raw = rawToken.replace(/^Bearer\s+/i, '').trim();
    const segments = raw.split('.');
    if (segments.length !== 3 || !segments[0] || !segments[1] || !segments[2]) {
      return { valid: false, payload: null, reason: 'MALFORMED_JWT' };
    }

    const [headerB64, payloadB64, signatureB64] = segments;
    const header = parseJsonSegment<JwtHeader>(headerB64);
    if (!header || header.alg !== 'RS256') {
      return { valid: false, payload: null, reason: 'UNSUPPORTED_JWT_ALG' };
    }

    const publicKey = await this.resolvePublicKey(header.kid, correlationId);
    if (!publicKey) {
      return { valid: false, payload: null, reason: 'JWKS_KEY_UNAVAILABLE' };
    }

    const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'utf8');
    let signatureValid = false;
    try {
      const signature = decodeBase64Url(signatureB64);
      signatureValid = verify('RSA-SHA256', signingInput, publicKey, signature);
    } catch {
      signatureValid = false;
    }

    if (!signatureValid) {
      return { valid: false, payload: null, reason: 'INVALID_JWT_SIGNATURE' };
    }

    const payload = parseJsonSegment<Record<string, unknown>>(payloadB64);
    if (!payload) {
      return { valid: false, payload: null, reason: 'MALFORMED_JWT_PAYLOAD' };
    }

    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
      return { valid: false, payload: null, reason: 'JWT_MISSING_EXP' };
    }
    const nowSeconds = Math.floor(Date.now() / 1000);
    if (nowSeconds >= payload.exp) {
      return { valid: false, payload: null, reason: 'JWT_EXPIRED' };
    }

    return { valid: true, payload };
  }

  private async resolvePublicKey(
    kid: string | undefined,
    correlationId?: string,
  ): Promise<KeyObject | null> {
    if (!this.jwksUrl) {
      return kid ? (this.keyCache.get(kid) ?? this.defaultKey) : this.defaultKey;
    }

    const cacheExpired = Date.now() - this.lastFetchedAtMs > JWKS_CACHE_TTL_MS;
    const needsFetch =
      cacheExpired || (kid ? !this.keyCache.has(kid) : !this.defaultKey);

    if (needsFetch) {
      const joinedExisting = this.inflightFetch !== null;
      await this.refreshJwks(correlationId);
      const found = kid ? this.keyCache.get(kid) : this.defaultKey;
      if (found) {
        return found;
      }
      if (joinedExisting) {
        await this.refreshJwks(correlationId);
      }
    }

    return kid ? (this.keyCache.get(kid) ?? null) : this.defaultKey;
  }

  private async refreshJwks(correlationId?: string): Promise<void> {
    if (!this.jwksUrl) {
      return;
    }
    if (this.inflightFetch) {
      await this.inflightFetch;
      return;
    }

    const url = this.jwksUrl;
    this.inflightFetch = (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3000);
      try {
        const res = await fetch(url, {
          method: 'GET',
          headers: correlationId ? { 'X-Correlation-Id': correlationId } : undefined,
          signal: controller.signal,
        });
        if (!res.ok) {
          return;
        }
        const doc = (await res.json()) as JwksDocument;
        const keys = Array.isArray(doc.keys) ? doc.keys : [];
        const nextMap = new Map<string, KeyObject>();
        let nextDefault: KeyObject | null = null;
        for (const jwk of keys) {
          if (jwk.kty !== 'RSA' || !jwk.n || !jwk.e) {
            continue;
          }
          const keyObj = createPublicKey({
            key: jwk as JsonWebKey,
            format: 'jwk',
          });
          if (!nextDefault) {
            nextDefault = keyObj;
          }
          if (jwk.kid) {
            nextMap.set(jwk.kid, keyObj);
          }
        }
        if (nextMap.size > 0 || nextDefault !== null) {
          this.keyCache.clear();
          for (const [k, v] of nextMap.entries()) {
            this.keyCache.set(k, v);
          }
          this.defaultKey = nextDefault;
          this.lastFetchedAtMs = Date.now();
        }
      } catch {
        // Fail-closed: caller receives null key if cache is empty
      } finally {
        clearTimeout(timer);
        this.inflightFetch = null;
      }
    })();

    await this.inflightFetch;
  }
}
