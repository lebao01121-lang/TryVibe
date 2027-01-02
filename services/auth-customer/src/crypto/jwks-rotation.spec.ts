import 'reflect-metadata';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Request } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ErrorCode, Role } from '@atelier/contracts';
import { ApiDomainException } from '../common/api-exception';
import {
  DEFAULT_INTERNAL_SERVICE_SECRET,
  loadAuthCustomerConfig,
  type AuthCustomerConfig,
} from '../config/env';
import { InternalAuthController } from '../controllers/internal-auth.controller';
import type { MailService } from '../infra/mail.service';
import type { AuditService } from '../services/audit.service';
import type { CustomerService } from '../services/customer.service';
import { JwksService } from './jwks.service';

function decodeJwtHeader(token: string): { alg?: string; typ?: string; kid?: string } {
  const [encodedHeader] = token.split('.');
  return JSON.parse(Buffer.from(encodedHeader, 'base64url').toString('utf8')) as {
    alg?: string;
    typ?: string;
    kid?: string;
  };
}

describe('P1.1 Dual-kid Zero-Downtime JWKS Rotation (JwksService & POST /internal/jwks/rotate)', () => {
  let tempDir: string;
  let config: AuthCustomerConfig;
  const origGraceEnv = process.env.JWT_JWKS_GRACE_WINDOW_SECONDS;

  beforeEach(() => {
    delete process.env.JWT_JWKS_GRACE_WINDOW_SECONDS;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atelier-jwks-rot-'));
    const base = loadAuthCustomerConfig({ NODE_ENV: 'test' });
    config = {
      ...base,
      nodeEnv: 'test',
      jwt: {
        ...base.jwt,
        keyDir: tempDir,
        accessTtlSeconds: 900,
      },
      security: {
        ...base.security,
        internalServiceSecret: 'p11-rotation-internal-secret-2026',
      },
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    if (origGraceEnv === undefined) {
      delete process.env.JWT_JWKS_GRACE_WINDOW_SECONDS;
    } else {
      process.env.JWT_JWKS_GRACE_WINDOW_SECONDS = origGraceEnv;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('verifies pre-rotation token via previous kid, signs post-rotation token with new current kid, and drops previous key once grace window expires', () => {
    vi.useFakeTimers();
    const baseTime = new Date('2026-12-18T10:00:00.000Z');
    vi.setSystemTime(baseTime);

    const jwks = new JwksService(config);
    jwks.onModuleInit();

    const initialKid = jwks.getKid();
    expect(jwks.getJwksDocument().keys).toHaveLength(1);
    expect(jwks.getJwksDocument().keys[0]?.kid).toBe(initialKid);

    // 1. Sign a token BEFORE rotation
    const preRotation = jwks.signAccessToken({
      sub: '11111111-1111-4111-8111-111111111101',
      email: 'customer-pre@tryvibe.vn',
      roles: [Role.CUSTOMER],
      permissions: [],
      permissionVersion: 1,
      mfaVerified: false,
      supplierId: null,
      loyaltyTier: 'GOLD',
    });
    expect(decodeJwtHeader(preRotation.token).kid).toBe(initialKid);
    expect(jwks.verifyAccessToken(preRotation.token).sub).toBe(
      '11111111-1111-4111-8111-111111111101',
    );

    // 2. Rotate keypair with a 600s grace window
    const rotation = jwks.rotateKeyPair(600);
    expect(rotation.previousKid).toBe(initialKid);
    expect(rotation.currentKid).not.toBe(initialKid);
    expect(rotation.activeKeyCount).toBe(2);
    expect(Date.parse(rotation.previousExpiresAt)).toBe(baseTime.getTime() + 600_000);

    // Verify all 6 persisted files exist inside keyDir
    for (const fname of [
      'private.pem',
      'public.pem',
      'kid.txt',
      'previous-public.pem',
      'previous-kid.txt',
      'previous-expires-at.txt',
    ]) {
      expect(fs.existsSync(path.join(tempDir, fname)), `Missing ${fname}`).toBe(true);
    }

    // 3. During grace window: JWKS exposes BOTH current and previous kids
    const dualDoc = jwks.getJwksDocument();
    expect(dualDoc.keys).toHaveLength(2);
    expect(dualDoc.keys.map((k) => k.kid)).toEqual([rotation.currentKid, rotation.previousKid]);
    expect(jwks.getJwks().keys.map((k) => k.kid)).toEqual([
      rotation.currentKid,
      rotation.previousKid,
    ]);

    // 4. Pre-rotation token STILL verifies cleanly AFTER rotation via previous kid
    const verifiedPre = jwks.verifyAccessToken(preRotation.token);
    expect(verifiedPre.sub).toBe('11111111-1111-4111-8111-111111111101');
    expect(verifiedPre.email).toBe('customer-pre@tryvibe.vn');

    // 5. New token signed AFTER rotation uses the new current kid and verifies cleanly
    const postRotation = jwks.signAccessToken({
      sub: '22222222-2222-4222-8222-222222222202',
      email: 'customer-post@tryvibe.vn',
      roles: [Role.CUSTOMER],
      permissions: [],
      permissionVersion: 1,
      mfaVerified: false,
      supplierId: null,
      loyaltyTier: 'DIAMOND',
    });
    expect(decodeJwtHeader(postRotation.token).kid).toBe(rotation.currentKid);
    expect(jwks.verifyAccessToken(postRotation.token).sub).toBe(
      '22222222-2222-4222-8222-222222222202',
    );

    // 6. Unknown kid is strictly rejected even during grace window
    const fakeHeader = Buffer.from(
      JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'atelier-rs256-unknown9999' }),
    ).toString('base64url');
    const [, payloadSeg, sigSeg] = postRotation.token.split('.');
    expect(() => jwks.verifyAccessToken(`${fakeHeader}.${payloadSeg}.${sigSeg}`)).toThrow(
      /Unknown or expired JWT signing kid/,
    );

    // 7. A fresh JwksService restarted from disk loads both current + previous keys
    const restarted = new JwksService(config);
    restarted.onModuleInit();
    expect(restarted.getJwksDocument().keys.map((k) => k.kid)).toEqual([
      rotation.currentKid,
      rotation.previousKid,
    ]);
    expect(restarted.verifyAccessToken(preRotation.token).sub).toBe(
      '11111111-1111-4111-8111-111111111101',
    );
    expect(restarted.verifyAccessToken(postRotation.token).sub).toBe(
      '22222222-2222-4222-8222-222222222202',
    );

    // 8. Advance past the 600s grace window (while tokens themselves are still within 900s accessTtl)
    vi.setSystemTime(new Date(baseTime.getTime() + 601_000));

    // getJwksDocument() automatically prunes the expired previous key!
    const afterExpiryDoc = jwks.getJwksDocument();
    expect(afterExpiryDoc.keys).toHaveLength(1);
    expect(afterExpiryDoc.keys[0]?.kid).toBe(rotation.currentKid);
    expect(fs.existsSync(path.join(tempDir, 'previous-public.pem'))).toBe(false);
    expect(fs.existsSync(path.join(tempDir, 'previous-kid.txt'))).toBe(false);
    expect(fs.existsSync(path.join(tempDir, 'previous-expires-at.txt'))).toBe(false);

    // Old token signed with expired previous kid is now rejected!
    expect(() => jwks.verifyAccessToken(preRotation.token)).toThrow(
      /Unknown or expired JWT signing kid/,
    );
    // New token signed with current kid still verifies cleanly!
    expect(jwks.verifyAccessToken(postRotation.token).sub).toBe(
      '22222222-2222-4222-8222-222222222202',
    );
  });

  it('defaults grace window to Math.max(accessTtlSeconds, 3600) and honors JWT_JWKS_GRACE_WINDOW_SECONDS', () => {
    vi.useFakeTimers();
    const baseTime = new Date('2026-12-18T11:00:00.000Z');
    vi.setSystemTime(baseTime);

    const jwks = new JwksService(config);
    jwks.onModuleInit();

    // Default: accessTtlSeconds=900 -> Math.max(900, 3600) = 3600s
    const defaultRot = jwks.rotateKeyPair();
    expect(Date.parse(defaultRot.previousExpiresAt)).toBe(baseTime.getTime() + 3_600_000);

    // Env override: JWT_JWKS_GRACE_WINDOW_SECONDS=7200
    process.env.JWT_JWKS_GRACE_WINDOW_SECONDS = '7200';
    const envRot = jwks.rotateKeyPair();
    expect(Date.parse(envRot.previousExpiresAt)).toBe(baseTime.getTime() + 7_200_000);
  });

  it('exposes POST /internal/jwks/rotate guarded by timing-safe x-internal-secret while preserving /internal/auth/* routes', () => {
    const jwks = new JwksService(config);
    jwks.onModuleInit();
    const initialKid = jwks.getKid();

    // Verify NestJS route metadata matches POST /internal/jwks/rotate & /internal/auth/*
    expect(Reflect.getMetadata('path', InternalAuthController)).toBe('internal');
    expect(Reflect.getMetadata('path', InternalAuthController.prototype.rotateJwks)).toBe(
      'jwks/rotate',
    );
    expect(Reflect.getMetadata('path', InternalAuthController.prototype.grantTryOnQuotaBonus)).toBe(
      'auth/tryon-quota/bonus',
    );
    expect(Reflect.getMetadata('path', InternalAuthController.prototype.sendGuestOrderOtpEmail)).toBe(
      'auth/guest-order-otp-email',
    );

    const controller = new InternalAuthController(
      config,
      {} as unknown as CustomerService,
      {} as unknown as AuditService,
      {} as unknown as MailService,
      jwks,
    );

    const makeReq = (secret?: string): Request =>
      ({
        headers: secret ? { 'x-internal-secret': secret } : {},
        ip: '127.0.0.1',
        socket: { remoteAddress: '127.0.0.1' },
      }) as unknown as Request;

    // Missing secret -> 403 FORBIDDEN
    expect(() => controller.rotateJwks({}, makeReq())).toThrow(ApiDomainException);
    try {
      controller.rotateJwks({}, makeReq());
    } catch (err) {
      expect(err).toMatchObject({ status: 403, code: ErrorCode.FORBIDDEN });
    }

    // Wrong secret (including default dev secret) -> 403 FORBIDDEN
    expect(() =>
      controller.rotateJwks({}, makeReq(DEFAULT_INTERNAL_SERVICE_SECRET)),
    ).toThrow(ApiDomainException);

    // Valid x-internal-secret -> rotates keypair and returns dual-kid summary
    const res = controller.rotateJwks(
      { graceWindowSeconds: 1800 },
      makeReq(config.security.internalServiceSecret),
    );
    expect(res.success).toBe(true);
    expect(res.data).not.toBeNull();
    expect(res.data?.previousKid).toBe(initialKid);
    expect(res.data?.currentKid).not.toBe(initialKid);
    expect(res.data?.activeKeyCount).toBe(2);
    expect(jwks.getJwksDocument().keys).toHaveLength(2);

    // Ensure key generation used real 2048-bit RSA material
    const pubKey = crypto.createPublicKey({
      key: jwks.getJwksDocument().keys[0] as unknown as crypto.JsonWebKey,
      format: 'jwk',
    });
    expect(pubKey.asymmetricKeyDetails?.modulusLength).toBe(2048);
  });
});
