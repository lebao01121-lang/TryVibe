import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import {
  JwtAccessPayloadSchema,
  type JwtAccessPayload,
  type LoyaltyTier,
  type Permission,
  type Role,
} from '@atelier/contracts';
import { createLogger } from '@atelier/observability';
import { AUTH_CONFIG_TOKEN, type AuthCustomerConfig } from '../config/env';

export interface PublicRsaJwk {
  kty: 'RSA';
  use: 'sig';
  alg: 'RS256';
  kid: string;
  n: string;
  e: string;
}

export interface JwksDocument {
  keys: PublicRsaJwk[];
}

export interface SignAccessTokenInput {
  sub: string;
  email: string;
  roles: Role[];
  permissions: Permission[];
  permissionVersion: number;
  mfaVerified: boolean;
  mfaRequired?: boolean;
  supplierId: string | null;
  loyaltyTier: LoyaltyTier;
}

export interface SignedAccessTokenResult {
  token: string;
  payload: JwtAccessPayload;
}

export interface JwksRotationResult {
  previousKid: string;
  currentKid: string;
  previousExpiresAt: string;
  activeKeyCount: number;
}

const MIN_DEFAULT_GRACE_WINDOW_SECONDS = 3600;
const PRIVATE_KEY_FILENAME = 'private.pem';
const PUBLIC_KEY_FILENAME = 'public.pem';
const KID_FILENAME = 'kid.txt';
const PREVIOUS_PUBLIC_KEY_FILENAME = 'previous-public.pem';
const PREVIOUS_KID_FILENAME = 'previous-kid.txt';
const PREVIOUS_EXPIRES_AT_FILENAME = 'previous-expires-at.txt';

function exportPublicRsaJwk(publicKey: crypto.KeyObject, kid: string): PublicRsaJwk {
  const exportedJwk = publicKey.export({ format: 'jwk' }) as {
    kty?: string;
    n?: string;
    e?: string;
  };

  if (exportedJwk.kty !== 'RSA' || !exportedJwk.n || !exportedJwk.e) {
    throw new Error('Failed to export valid RSA public JWK.');
  }

  return {
    kty: 'RSA',
    use: 'sig',
    alg: 'RS256',
    kid,
    n: exportedJwk.n,
    e: exportedJwk.e,
  };
}

function writeFileAtomic(targetPath: string, content: string, mode: number): void {
  const tmpPath = `${targetPath}.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
    fs.renameSync(tmpPath, targetPath);
    try {
      fs.chmodSync(targetPath, mode);
    } catch {
      // Ignore chmod limitations on non-POSIX filesystems
    }
  } catch (error) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup error
    }
    throw error;
  }
}

function parseExpiresAtMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (/^\d+$/.test(trimmed)) {
    const numeric = Number(trimmed);
    if (!Number.isFinite(numeric) || numeric <= 0) {
      return null;
    }
    return numeric < 1e12 ? numeric * 1000 : numeric;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function generateRsaKeyPairMaterial(): {
  privatePem: string;
  publicPem: string;
  kid: string;
  privateKey: crypto.KeyObject;
  publicKey: crypto.KeyObject;
  publicJwk: PublicRsaJwk;
} {
  const pair = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: {
      type: 'spki',
      format: 'pem',
    },
    privateKeyEncoding: {
      type: 'pkcs8',
      format: 'pem',
    },
  });

  const privatePem = pair.privateKey.replace(/\r\n/g, '\n');
  const publicPem = pair.publicKey.replace(/\r\n/g, '\n');
  const kid = `atelier-rs256-${sha256Hex(publicPem).slice(0, 16)}`;
  const privateKey = crypto.createPrivateKey(privatePem);
  const publicKey = crypto.createPublicKey(publicPem);
  const publicJwk = exportPublicRsaJwk(publicKey, kid);

  return { privatePem, publicPem, kid, privateKey, publicKey, publicJwk };
}

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64url');
}

function base64UrlDecodeToBuffer(input: string): Buffer {
  return Buffer.from(input, 'base64url');
}

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function generateOpaqueToken(byteLength: number = 48): string {
  return crypto.randomBytes(byteLength).toString('base64url');
}

export function generateCsrfToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

export function constantTimeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

@Injectable()
export class JwksService implements OnModuleInit {
  private readonly logger = createLogger('@atelier/auth-customer:jwks');
  private privateKey!: crypto.KeyObject;
  private publicKey!: crypto.KeyObject;
  private publicPem!: string;
  private kid!: string;
  private publicJwk!: PublicRsaJwk;
  private previousPublicKey: crypto.KeyObject | null = null;
  private previousKid: string | null = null;
  private previousPublicJwk: PublicRsaJwk | null = null;
  private previousExpiresAtMs: number | null = null;
  private initialized = false;

  constructor(@Inject(AUTH_CONFIG_TOKEN) private readonly config: AuthCustomerConfig) {}

  onModuleInit(): void {
    this.ensureKeysLoaded();
  }

  private getKeyPaths(): {
    keyDir: string;
    privatePemPath: string;
    publicPemPath: string;
    kidPath: string;
    previousPublicPemPath: string;
    previousKidPath: string;
    previousExpiresAtPath: string;
  } {
    const keyDir = this.config.jwt.keyDir;
    return {
      keyDir,
      privatePemPath: path.join(keyDir, PRIVATE_KEY_FILENAME),
      publicPemPath: path.join(keyDir, PUBLIC_KEY_FILENAME),
      kidPath: path.join(keyDir, KID_FILENAME),
      previousPublicPemPath: path.join(keyDir, PREVIOUS_PUBLIC_KEY_FILENAME),
      previousKidPath: path.join(keyDir, PREVIOUS_KID_FILENAME),
      previousExpiresAtPath: path.join(keyDir, PREVIOUS_EXPIRES_AT_FILENAME),
    };
  }

  private removePreviousKeyFiles(): void {
    const { previousPublicPemPath, previousKidPath, previousExpiresAtPath } = this.getKeyPaths();
    for (const filePath of [previousPublicPemPath, previousKidPath, previousExpiresAtPath]) {
      try {
        fs.rmSync(filePath, { force: true });
      } catch {
        // Ignore cleanup failures
      }
    }
  }

  private resolveGraceWindowSeconds(overrideSeconds?: number): number {
    if (overrideSeconds !== undefined) {
      if (!Number.isFinite(overrideSeconds) || overrideSeconds <= 0) {
        throw new Error('JWKS rotation graceWindowSeconds must be a positive finite number.');
      }
      return overrideSeconds;
    }

    const envRaw = process.env.JWT_JWKS_GRACE_WINDOW_SECONDS?.trim();
    if (envRaw) {
      const parsed = Number(envRaw);
      if (Number.isFinite(parsed) && parsed > 0) {
        return parsed;
      }
    }

    return Math.max(this.config.jwt.accessTtlSeconds, MIN_DEFAULT_GRACE_WINDOW_SECONDS);
  }

  private pruneExpiredPreviousKey(nowMs: number = Date.now()): boolean {
    if (
      this.previousPublicKey === null &&
      this.previousKid === null &&
      this.previousPublicJwk === null &&
      this.previousExpiresAtMs === null
    ) {
      return false;
    }

    if (this.previousExpiresAtMs !== null && nowMs < this.previousExpiresAtMs) {
      return false;
    }

    const expiredKid = this.previousKid;
    this.previousPublicKey = null;
    this.previousKid = null;
    this.previousPublicJwk = null;
    this.previousExpiresAtMs = null;
    this.removePreviousKeyFiles();

    if (expiredKid) {
      this.logger.info({ expiredKid }, 'Pruned expired previous RS256 JWKS public key');
    }
    return true;
  }

  private loadPreviousKeyIfValid(): void {
    const { keyDir, previousPublicPemPath, previousKidPath, previousExpiresAtPath } =
      this.getKeyPaths();

    const anyExists =
      fs.existsSync(previousPublicPemPath) ||
      fs.existsSync(previousKidPath) ||
      fs.existsSync(previousExpiresAtPath);

    if (!anyExists) {
      this.previousPublicKey = null;
      this.previousKid = null;
      this.previousPublicJwk = null;
      this.previousExpiresAtMs = null;
      return;
    }

    if (
      !fs.existsSync(previousPublicPemPath) ||
      !fs.existsSync(previousKidPath) ||
      !fs.existsSync(previousExpiresAtPath)
    ) {
      this.logger.warn(
        { keyDir },
        'Incomplete previous RS256 JWKS key metadata detected; pruning stale files',
      );
      this.previousPublicKey = null;
      this.previousKid = null;
      this.previousPublicJwk = null;
      this.previousExpiresAtMs = null;
      this.removePreviousKeyFiles();
      return;
    }

    try {
      const prevPublicPem = fs.readFileSync(previousPublicPemPath, 'utf8').replace(/\r\n/g, '\n');
      const prevKid = fs.readFileSync(previousKidPath, 'utf8').trim();
      const prevExpiresRaw = fs.readFileSync(previousExpiresAtPath, 'utf8').trim();
      const expiresAtMs = parseExpiresAtMs(prevExpiresRaw);

      if (!prevKid || prevKid === this.kid || expiresAtMs === null) {
        throw new Error('Invalid previous JWKS metadata');
      }

      if (Date.now() >= expiresAtMs) {
        this.previousPublicKey = null;
        this.previousKid = null;
        this.previousPublicJwk = null;
        this.previousExpiresAtMs = null;
        this.removePreviousKeyFiles();
        this.logger.info(
          { expiredKid: prevKid, keyDir },
          'Pruned already-expired previous RS256 JWKS public key on load',
        );
        return;
      }

      const prevPublicKey = crypto.createPublicKey(prevPublicPem);
      const prevPublicJwk = exportPublicRsaJwk(prevPublicKey, prevKid);

      this.previousPublicKey = prevPublicKey;
      this.previousKid = prevKid;
      this.previousPublicJwk = prevPublicJwk;
      this.previousExpiresAtMs = expiresAtMs;

      this.logger.info(
        {
          previousKid: prevKid,
          previousExpiresAt: new Date(expiresAtMs).toISOString(),
          keyDir,
        },
        'Loaded active previous RS256 JWKS public key (dual-kid grace window)',
      );
    } catch (error) {
      this.logger.warn(
        { err: error, keyDir },
        'Previous RS256 JWKS public key invalid; pruning stale files',
      );
      this.previousPublicKey = null;
      this.previousKid = null;
      this.previousPublicJwk = null;
      this.previousExpiresAtMs = null;
      this.removePreviousKeyFiles();
    }
  }

  ensureKeysLoaded(): void {
    if (this.initialized) {
      this.pruneExpiredPreviousKey();
      return;
    }

    const configuredPrivateKeyFile =
      this.config.jwt.privateKeyFile?.trim() || process.env.JWT_PRIVATE_KEY_FILE?.trim() || '';
    if (configuredPrivateKeyFile) {
      // V-24: Honor Docker/mounted secret private key file fail-fast (never silently auto-generate).
      const filePrivatePem = fs
        .readFileSync(configuredPrivateKeyFile, 'utf8')
        .replace(/\r\n/g, '\n')
        .trim();
      if (!filePrivatePem) {
        throw new Error(`JWT_PRIVATE_KEY_FILE is empty: ${configuredPrivateKeyFile}`);
      }
      this.privateKey = crypto.createPrivateKey(filePrivatePem);
      this.publicKey = crypto.createPublicKey(this.privateKey);
      this.publicPem = this.publicKey
        .export({ type: 'spki', format: 'pem' })
        .toString()
        .replace(/\r\n/g, '\n');
      this.kid =
        process.env.JWT_KEY_ID?.trim() ||
        `atelier-rs256-${sha256Hex(this.publicPem).slice(0, 16)}`;
      this.publicJwk = exportPublicRsaJwk(this.publicKey, this.kid);
      this.loadPreviousKeyIfValid();
      this.initialized = true;
      this.logger.info(
        { kid: this.kid, privateKeyFile: configuredPrivateKeyFile },
        'Loaded RS256 JWT private key from JWT_PRIVATE_KEY_FILE',
      );
      return;
    }

    const { keyDir, privatePemPath, publicPemPath, kidPath } = this.getKeyPaths();

    fs.mkdirSync(keyDir, { recursive: true });

    let privatePem: string | null = null;
    let publicPem: string | null = null;
    let loadedKid: string | null = null;

    if (fs.existsSync(privatePemPath) && fs.existsSync(publicPemPath) && fs.existsSync(kidPath)) {
      try {
        privatePem = fs.readFileSync(privatePemPath, 'utf8').replace(/\r\n/g, '\n');
        publicPem = fs.readFileSync(publicPemPath, 'utf8').replace(/\r\n/g, '\n');
        loadedKid = fs.readFileSync(kidPath, 'utf8').trim();
        this.privateKey = crypto.createPrivateKey(privatePem);
        this.publicKey = crypto.createPublicKey(publicPem);
        if (!loadedKid) {
          throw new Error('Empty kid.txt');
        }
        this.publicPem = publicPem;
        this.kid = loadedKid;
        this.publicJwk = exportPublicRsaJwk(this.publicKey, this.kid);
      } catch (error) {
        this.logger.warn(
          { err: error, keyDir },
          'Existing RS256 keypair invalid; regenerating 2048-bit RSA keypair',
        );
        privatePem = null;
        publicPem = null;
        loadedKid = null;
      }
    }

    if (!privatePem || !publicPem || !loadedKid) {
      const material = generateRsaKeyPairMaterial();

      writeFileAtomic(privatePemPath, material.privatePem, 0o600);
      writeFileAtomic(publicPemPath, material.publicPem, 0o644);
      writeFileAtomic(kidPath, `${material.kid}\n`, 0o644);

      this.privateKey = material.privateKey;
      this.publicKey = material.publicKey;
      this.publicPem = material.publicPem;
      this.kid = material.kid;
      this.publicJwk = material.publicJwk;

      this.logger.info({ kid: this.kid, keyDir }, 'Generated persistent RS256 2048-bit JWT keypair');
    } else {
      this.logger.info({ kid: this.kid, keyDir }, 'Loaded persistent RS256 2048-bit JWT keypair');
    }

    this.loadPreviousKeyIfValid();
    this.initialized = true;
  }

  getKid(): string {
    this.ensureKeysLoaded();
    return this.kid;
  }

  getPreviousKid(): string | null {
    this.ensureKeysLoaded();
    this.pruneExpiredPreviousKey();
    return this.previousKid;
  }

  getJwksDocument(): JwksDocument {
    this.ensureKeysLoaded();
    this.pruneExpiredPreviousKey();
    const keys: PublicRsaJwk[] = this.previousPublicJwk
      ? [this.publicJwk, this.previousPublicJwk]
      : [this.publicJwk];
    return { keys };
  }

  getJwks(): JwksDocument {
    return this.getJwksDocument();
  }

  rotateKeyPair(graceWindowSeconds?: number): JwksRotationResult {
    this.ensureKeysLoaded();

    const effectiveGraceSeconds = this.resolveGraceWindowSeconds(graceWindowSeconds);
    const graceMs = Math.max(1, Math.round(effectiveGraceSeconds * 1000));
    const previousExpiresAtMs = Date.now() + graceMs;
    const previousExpiresAt = new Date(previousExpiresAtMs).toISOString();

    const oldPublicKey = this.publicKey;
    const oldPublicPem = this.publicPem;
    const oldKid = this.kid;
    const oldPublicJwk = this.publicJwk;

    const next = generateRsaKeyPairMaterial();
    const {
      keyDir,
      privatePemPath,
      publicPemPath,
      kidPath,
      previousPublicPemPath,
      previousKidPath,
      previousExpiresAtPath,
    } = this.getKeyPaths();

    fs.mkdirSync(keyDir, { recursive: true });

    // Persist previous public key + metadata FIRST so a crash cannot lose the retiring key
    writeFileAtomic(previousPublicPemPath, oldPublicPem, 0o644);
    writeFileAtomic(previousKidPath, `${oldKid}\n`, 0o644);
    writeFileAtomic(previousExpiresAtPath, `${previousExpiresAt}\n`, 0o644);

    // Persist new current keypair atomically with strict 0o600 on private.pem
    writeFileAtomic(privatePemPath, next.privatePem, 0o600);
    writeFileAtomic(publicPemPath, next.publicPem, 0o644);
    writeFileAtomic(kidPath, `${next.kid}\n`, 0o644);

    // Atomically swap in-memory references
    this.previousPublicKey = oldPublicKey;
    this.previousKid = oldKid;
    this.previousPublicJwk = oldPublicJwk;
    this.previousExpiresAtMs = previousExpiresAtMs;

    this.privateKey = next.privateKey;
    this.publicKey = next.publicKey;
    this.publicPem = next.publicPem;
    this.kid = next.kid;
    this.publicJwk = next.publicJwk;

    const activeKeyCount = this.getJwksDocument().keys.length;

    this.logger.info(
      {
        previousKid: oldKid,
        currentKid: next.kid,
        previousExpiresAt,
        graceWindowSeconds: effectiveGraceSeconds,
        activeKeyCount,
        keyDir,
      },
      'Rotated RS256 JWKS keypair with dual-kid zero-downtime grace window',
    );

    return {
      previousKid: oldKid,
      currentKid: next.kid,
      previousExpiresAt,
      activeKeyCount,
    };
  }

  signAccessToken(input: SignAccessTokenInput): SignedAccessTokenResult {
    this.ensureKeysLoaded();

    const nowSec = Math.floor(Date.now() / 1000);
    const payload: JwtAccessPayload = {
      sub: input.sub,
      email: input.email,
      roles: [...input.roles],
      permissions: [...input.permissions],
      permissionVersion: input.permissionVersion,
      mfaVerified: input.mfaVerified,
      mfaRequired: Boolean(input.mfaRequired && !input.mfaVerified),
      supplierId: input.supplierId,
      loyaltyTier: input.loyaltyTier,
      jti: crypto.randomUUID(),
      iat: nowSec,
      exp: nowSec + this.config.jwt.accessTtlSeconds,
    };

    const header = {
      alg: 'RS256',
      typ: 'JWT',
      kid: this.kid,
    };

    const encodedHeader = base64UrlEncode(JSON.stringify(header));
    const encodedPayload = base64UrlEncode(JSON.stringify(payload));
    const signingInput = `${encodedHeader}.${encodedPayload}`;

    const signature = crypto.sign('RSA-SHA256', Buffer.from(signingInput, 'utf8'), this.privateKey);
    const token = `${signingInput}.${base64UrlEncode(signature)}`;

    return { token, payload };
  }

  verifyAccessToken(token: string): JwtAccessPayload {
    this.ensureKeysLoaded();
    this.pruneExpiredPreviousKey();

    const segments = token.split('.');
    if (segments.length !== 3) {
      throw new Error('Malformed JWT structure');
    }

    const [encodedHeader, encodedPayload, encodedSignature] = segments;
    const headerRaw = base64UrlDecodeToBuffer(encodedHeader).toString('utf8');
    const header = JSON.parse(headerRaw) as { alg?: string; kid?: string };

    if (header.alg !== 'RS256') {
      throw new Error(`Unsupported JWT algorithm: ${String(header.alg)}`);
    }

    if (!header.kid || typeof header.kid !== 'string') {
      throw new Error('Missing JWT signing kid');
    }

    let verifyingKey: crypto.KeyObject | null = null;
    if (header.kid === this.kid) {
      verifyingKey = this.publicKey;
    } else if (this.previousPublicKey && this.previousKid && header.kid === this.previousKid) {
      verifyingKey = this.previousPublicKey;
    }

    if (!verifyingKey) {
      throw new Error(`Unknown or expired JWT signing kid: ${header.kid}`);
    }

    const signingInput = `${encodedHeader}.${encodedPayload}`;
    const signature = base64UrlDecodeToBuffer(encodedSignature);

    const valid = crypto.verify(
      'RSA-SHA256',
      Buffer.from(signingInput, 'utf8'),
      verifyingKey,
      signature,
    );
    if (!valid) {
      throw new Error('Invalid RS256 JWT signature');
    }

    const payloadRaw = base64UrlDecodeToBuffer(encodedPayload).toString('utf8');
    const parsedPayload = JwtAccessPayloadSchema.parse(JSON.parse(payloadRaw));

    const nowSec = Math.floor(Date.now() / 1000);
    if (parsedPayload.exp <= nowSec) {
      throw new Error('JWT access token expired');
    }

    return parsedPayload;
  }
}
