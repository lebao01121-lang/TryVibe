import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Request, Response } from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ErrorCode,
  OAuthPortal,
  OAuthProvider,
  Role,
} from '@atelier/contracts';
import {
  createIsolatedPgClient,
  type AtelierDbClient,
  type AtelierDbExecutor,
} from '@atelier/db-client';
import {
  ApiDomainException,
  extractClientIp,
  isHttpsRequest,
} from '../common/api-exception';
import {
  DEFAULT_INTERNAL_SERVICE_SECRET,
  DEFAULT_MFA_ENCRYPTION_KEY,
  DEFAULT_SMTP_FROM,
  loadAuthCustomerConfig,
  type AuthCustomerConfig,
} from '../config/env';
import { AuthController } from '../controllers/auth.controller';
import { IamController } from '../controllers/iam.controller';
import { JwksService, sha256Hex } from '../crypto/jwks.service';
import { hashPassword } from '../crypto/password';
import { generateTotpCode } from '../crypto/totp';
import {
  SEED_PASSWORD_PLAIN,
  SUPER_ADMIN_EMAIL,
} from '../../test/fixtures/seed';
import type { DatabaseService } from '../infra/database.service';
import { MailService } from '../infra/mail.service';
import {
  AuthRedisService,
  MAX_REDIS_FALLBACK_MAP_ENTRIES,
} from '../infra/redis.service';
import { CrmGrowthController } from '../loyalty/crm-growth.controller';
import type { LoyaltyService } from '../loyalty/loyalty.service';
import type { RfmSegmentationService } from '../loyalty/rfm.service';
import type { WishlistService } from '../loyalty/wishlist.service';
import { AuditService } from './audit.service';
import { AuthService, CSRF_COOKIE_NAME, REFRESH_COOKIE_NAME } from './auth.service';
import type { CustomerService } from './customer.service';
import { IamService } from './iam.service';
import { OAUTH_STATE_COOKIE_NAME, OAuthService } from './oauth.service';
import type nodemailer from 'nodemailer';

class SecurityTestRedisStub {
  readonly permVersions = new Map<string, number>();
  readonly lockedUsers = new Set<string>();
  readonly revokedJtis = new Set<string>();
  readonly revokedFamilies = new Set<string>();
  readonly emailOtps = new Map<string, string>();
  readonly emailOtpAttempts = new Map<string, number>();
  readonly emailOtpCooldowns = new Map<string, number>();
  readonly totpFailedAttempts = new Map<string, number>();
  readonly totpLastSteps = new Map<string, number>();
  readonly passwordResetKeys = new Map<string, string>();
  readonly passwordResetAttempts = new Map<string, number>();
  readonly oauthStates = new Map<string, string>();
  readonly oauthTickets = new Map<string, string>();

  async ping(): Promise<boolean> {
    return true;
  }
  async setUserPermissionVersion(userId: string, version: number): Promise<void> {
    this.permVersions.set(userId, version);
  }
  async getUserPermissionVersion(userId: string): Promise<number | null> {
    return this.permVersions.get(userId) ?? null;
  }
  async setUserLocked(userId: string, locked: boolean): Promise<void> {
    if (locked) this.lockedUsers.add(userId);
    else this.lockedUsers.delete(userId);
  }
  async isUserLocked(userId: string): Promise<boolean> {
    return this.lockedUsers.has(userId);
  }
  async revokeJti(jti: string): Promise<void> {
    this.revokedJtis.add(jti);
  }
  async isJtiRevoked(jti: string): Promise<boolean> {
    return this.revokedJtis.has(jti);
  }
  async revokeTokenFamily(familyId: string): Promise<void> {
    this.revokedFamilies.add(familyId);
  }
  async isTokenFamilyRevoked(familyId: string): Promise<boolean> {
    return this.revokedFamilies.has(familyId);
  }
  async setEmailOtp(userId: string, code: string): Promise<void> {
    this.emailOtps.set(userId, code);
    this.emailOtpAttempts.delete(userId);
  }
  async getEmailOtp(userId: string): Promise<string | null> {
    return this.emailOtps.get(userId) ?? null;
  }
  async deleteEmailOtp(userId: string): Promise<void> {
    this.emailOtps.delete(userId);
  }
  async incrementEmailOtpAttempts(userId: string): Promise<number> {
    const next = (this.emailOtpAttempts.get(userId) ?? 0) + 1;
    this.emailOtpAttempts.set(userId, next);
    return next;
  }
  async getEmailOtpAttempts(userId: string): Promise<number> {
    return this.emailOtpAttempts.get(userId) ?? 0;
  }
  async resetEmailOtpAttempts(userId: string): Promise<void> {
    this.emailOtpAttempts.delete(userId);
  }
  async setEmailOtpCooldown(userId: string, ttlSeconds: number = 60): Promise<void> {
    this.emailOtpCooldowns.set(userId, Date.now() + ttlSeconds * 1000);
  }
  async getEmailOtpCooldownRemainingSeconds(userId: string): Promise<number> {
    const expiresAt = this.emailOtpCooldowns.get(userId);
    if (!expiresAt || expiresAt <= Date.now()) {
      this.emailOtpCooldowns.delete(userId);
      return 0;
    }
    return Math.max(1, Math.ceil((expiresAt - Date.now()) / 1000));
  }
  async clearEmailOtpCooldown(userId: string): Promise<void> {
    this.emailOtpCooldowns.delete(userId);
  }
  async incrementTotpFailedAttempts(userId: string): Promise<number> {
    const next = (this.totpFailedAttempts.get(userId) ?? 0) + 1;
    this.totpFailedAttempts.set(userId, next);
    return next;
  }
  async getTotpFailedAttempts(userId: string): Promise<number> {
    return this.totpFailedAttempts.get(userId) ?? 0;
  }
  async resetTotpFailedAttempts(userId: string): Promise<void> {
    this.totpFailedAttempts.delete(userId);
  }
  async setLastTotpCounter(stepKey: string, counter: number): Promise<void> {
    this.totpLastSteps.set(stepKey, counter);
  }
  async getLastTotpCounter(stepKey: string): Promise<number | null> {
    return this.totpLastSteps.has(stepKey) ? this.totpLastSteps.get(stepKey)! : null;
  }
  async setPasswordResetKey(k: string, v: string): Promise<void> {
    this.passwordResetKeys.set(k, v);
  }
  async getPasswordResetKey(k: string): Promise<string | null> {
    return this.passwordResetKeys.get(k) ?? null;
  }
  async deletePasswordResetKey(k: string): Promise<void> {
    this.passwordResetKeys.delete(k);
  }
  async incrementPasswordResetAttempts(emailHash: string): Promise<number> {
    const next = (this.passwordResetAttempts.get(emailHash) ?? 0) + 1;
    this.passwordResetAttempts.set(emailHash, next);
    return next;
  }
  async getPasswordResetAttempts(emailHash: string): Promise<number> {
    return this.passwordResetAttempts.get(emailHash) ?? 0;
  }
  async resetPasswordResetAttempts(emailHash: string): Promise<void> {
    this.passwordResetAttempts.delete(emailHash);
  }
  async setOAuthState(state: string, payloadJson: string): Promise<void> {
    this.oauthStates.set(state, payloadJson);
  }
  async consumeOAuthState(state: string): Promise<string | null> {
    const val = this.oauthStates.get(state) ?? null;
    this.oauthStates.delete(state);
    return val;
  }
  async setOAuthTicket(ticket: string, payloadJson: string): Promise<void> {
    this.oauthTickets.set(ticket, payloadJson);
  }
  async consumeOAuthTicket(ticket: string): Promise<string | null> {
    const val = this.oauthTickets.get(ticket) ?? null;
    this.oauthTickets.delete(ticket);
    return val;
  }
}

interface CapturedCookie {
  name: string;
  value?: string;
  options: Record<string, unknown>;
}

function createMockReq(overrides: Partial<Request> = {}): Request {
  return {
    headers: {
      'user-agent': 'auth-security-hardening-spec/1.0',
      origin: 'http://localhost:3000',
      ...(overrides.headers ?? {}),
    },
    ip: overrides.ip ?? '127.0.0.1',
    socket: overrides.socket ?? ({ remoteAddress: '127.0.0.1' } as Request['socket']),
    secure: overrides.secure ?? false,
    cookies: overrides.cookies ?? {},
  } as unknown as Request;
}

function createMockRes(): {
  res: Response;
  cookies: CapturedCookie[];
  clearedCookies: CapturedCookie[];
} {
  const cookies: CapturedCookie[] = [];
  const clearedCookies: CapturedCookie[] = [];
  const res = {
    cookie(name: string, value: string, options: Record<string, unknown> = {}) {
      cookies.push({ name, value, options });
      return res;
    },
    clearCookie(name: string, options: Record<string, unknown> = {}) {
      clearedCookies.push({ name, options });
      return res;
    },
    setHeader() {
      return res;
    },
    redirect() {
      return res;
    },
  } as unknown as Response;
  return { res, cookies, clearedCookies };
}

function createTrackedDb(client: AtelierDbClient): {
  db: DatabaseService;
  txSqlLog: string[];
} {
  const txSqlLog: string[] = [];
  const db = {
    isReady: () => true,
    query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
      client.query<T>(sql, params),
    exec: (sql: string) => client.exec(sql),
    transaction: <T>(fn: (tx: AtelierDbExecutor) => Promise<T>) =>
      client.transaction(async (rawTx) => {
        const wrappedTx: AtelierDbExecutor = {
          query: <R = Record<string, unknown>>(sql: string, params?: unknown[]) => {
            txSqlLog.push(sql);
            return rawTx.query<R>(sql, params);
          },
          exec: (sql: string) => rawTx.exec(sql),
        };
        return fn(wrappedTx);
      }),
  } as unknown as DatabaseService;

  return { db, txSqlLog };
}

describe('Auth-Customer P0–P2 Defensive Security Hardening', () => {
  let pgClient: AtelierDbClient;
  let tempRoot: string;
  let dbService: DatabaseService;
  let txSqlLog: string[];
  let redisStub: SecurityTestRedisStub;
  let jwks: JwksService;
  let auditService: AuditService;
  let authService: AuthService;
  let oauthService: OAuthService;
  let authController: AuthController;
  let devConfig: AuthCustomerConfig;
  let sentResetOtps: Array<{ to: string; otpCode: string; resetLink: string }>;
  let sentEmailOtps: Array<{ to: string; otpCode: string; purpose: string }>;

  beforeAll(async () => {
    tempRoot = path.resolve(
      __dirname,
      `../../../../.project-data/tmp/pglite-auth-sec-${crypto.randomUUID().slice(0, 8)}`,
    );
    fs.mkdirSync(tempRoot, { recursive: true });

    pgClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://127.0.0.1:5432/auth_db_sec_test',
      dbName: 'auth_db_sec_test',
      dataDirRoot: tempRoot,
      forcePglite: true,
    });

    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../db/schema.sql'), 'utf8');
    await pgClient.exec(schemaSql);

    // Lightweight deterministic seed (SUPER_ADMIN, WAREHOUSE_MANAGER, CUSTOMER) for fast isolated PGlite startup
    const roleIds: Record<string, string> = {
      [Role.SUPER_ADMIN]: crypto.randomUUID(),
      [Role.WAREHOUSE_MANAGER]: crypto.randomUUID(),
      [Role.CUSTOMER]: crypto.randomUUID(),
    };
    for (const [roleCode, roleId] of Object.entries(roleIds)) {
      await pgClient.query(
        'INSERT INTO roles (id, code, name, description) VALUES ($1, $2, $3, $4)',
        [roleId, roleCode, roleCode, roleCode],
      );
    }

    const seedHash = hashPassword(SEED_PASSWORD_PLAIN);
    const superAdminId = crypto.randomUUID();
    await pgClient.query(
      `INSERT INTO users (
         id, email, password_hash, full_name, auth_provider, status,
         is_active, mfa_enabled, permission_version, loyalty_tier, cod_trust_score
       ) VALUES ($1, $2, $3, 'Super Admin', 'LOCAL', 'ACTIVE', TRUE, FALSE, 1, 'DIAMOND', 100)`,
      [superAdminId, SUPER_ADMIN_EMAIL.toLowerCase(), seedHash],
    );
    await pgClient.query('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [
      superAdminId,
      roleIds[Role.SUPER_ADMIN],
    ]);

    const warehouseMgrId = crypto.randomUUID();
    await pgClient.query(
      `INSERT INTO users (
         id, email, password_hash, full_name, auth_provider, status,
         is_active, mfa_enabled, permission_version, loyalty_tier, cod_trust_score
       ) VALUES ($1, $2, $3, 'Warehouse Manager', 'LOCAL', 'ACTIVE', TRUE, FALSE, 1, 'GOLD', 100)`,
      [warehouseMgrId, 'warehouse-mgr-prod@example.com', seedHash],
    );
    await pgClient.query('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [
      warehouseMgrId,
      roleIds[Role.WAREHOUSE_MANAGER],
    ]);

    const tracked = createTrackedDb(pgClient);
    dbService = tracked.db;
    txSqlLog = tracked.txSqlLog;
    redisStub = new SecurityTestRedisStub();
    sentResetOtps = [];
    sentEmailOtps = [];

    const baseConfig = loadAuthCustomerConfig({ NODE_ENV: 'test' });
    devConfig = {
      ...baseConfig,
      nodeEnv: 'test',
      jwt: {
        ...baseConfig.jwt,
        keyDir: path.join(tempRoot, 'jwt-keys'),
      },
      oauth: {
        ...baseConfig.oauth,
        google: {
          clientId: 'test-google-client-id',
          clientSecret: 'test-google-client-secret',
          callbackUrl: 'http://localhost:4000/api/v1/auth/oauth/google/callback',
          enabled: true,
        },
        github: {
          clientId: 'test-github-client-id',
          clientSecret: 'test-github-client-secret',
          callbackUrl: 'http://localhost:4000/api/v1/auth/oauth/github/callback',
          enabled: true,
        },
        adminExceptionEmails: [],
      },
    };

    jwks = new JwksService(devConfig);
    jwks.onModuleInit();

    const mailStub = {
      sendPasswordResetEmail: async (params: {
        to: string;
        otpCode: string;
        resetLink: string;
      }) => {
        sentResetOtps.push({
          to: params.to,
          otpCode: params.otpCode,
          resetLink: params.resetLink,
        });
      },
      sendEmailOtp: async (params: { to: string; otpCode: string; purpose: string }) => {
        sentEmailOtps.push({
          to: params.to,
          otpCode: params.otpCode,
          purpose: params.purpose,
        });
      },
    } as unknown as MailService;

    auditService = new AuditService(dbService);
    authService = new AuthService(
      devConfig,
      dbService,
      redisStub as unknown as AuthRedisService,
      jwks,
      mailStub,
      auditService,
    );
    oauthService = new OAuthService(
      devConfig,
      dbService,
      redisStub as unknown as AuthRedisService,
      authService,
      auditService,
    );
    authController = new AuthController(
      authService,
      {} as CustomerService,
      oauthService,
    );
  }, 90_000);

  afterAll(async () => {
    await pgClient.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  // =========================================================================
  // 1. P0 CRITICAL — Block 2FA/TOTP Re-Enrollment Bypass
  // =========================================================================
  it('[P0] blocks POST /v1/auth/2fa/totp/setup with 403 MFA_ALREADY_ENABLED when 2FA is active and caller has mfaVerified=false, without resetting verified_at', async () => {
    // Password-only login for SUPER_ADMIN (initially mfa_enabled=false, no two_factor_auth row)
    const firstLogin = await authService.login(
      { email: SUPER_ADMIN_EMAIL, password: SEED_PASSWORD_PLAIN },
      createMockReq(),
      createMockRes().res,
    );
    expect(firstLogin.mfaRequired).toBe(true);
    const unverifiedPayload = jwks.verifyAccessToken(firstLogin.accessToken);
    expect(unverifiedPayload.mfaVerified).toBe(false);

    // First-time TOTP enrollment succeeds when neither mfa_enabled nor verified_at is set
    const initialSetup = await authService.setupTotp(unverifiedPayload, {
      mfaVerified: unverifiedPayload.mfaVerified,
    });
    expect(initialSetup.secret.length).toBeGreaterThan(10);
    expect(initialSetup.recoveryCodes.length).toBe(8);

    // Verify initial TOTP -> sets users.mfa_enabled=TRUE and two_factor_auth.verified_at=NOW() atomically
    const validTotp = generateTotpCode(initialSetup.secret);
    const verifiedSession = await authService.verifyTotp(
      unverifiedPayload,
      validTotp,
      createMockReq(),
      createMockRes().res,
    );
    expect(verifiedSession.mfaVerified).toBe(true);

    const beforeAttackRow = await pgClient.query<{
      totp_secret_encrypted: string;
      verified_at: string | null;
    }>('SELECT totp_secret_encrypted, verified_at FROM two_factor_auth WHERE user_id = $1', [
      unverifiedPayload.sub,
    ]);
    expect(beforeAttackRow.rows[0]?.verified_at).toBeTruthy();
    const originalEncryptedSecret = beforeAttackRow.rows[0]!.totp_secret_encrypted;

    // Attacker obtains password-only session (mfaVerified=false)
    const attackerLogin = await authService.login(
      { email: SUPER_ADMIN_EMAIL, password: SEED_PASSWORD_PLAIN },
      createMockReq(),
      createMockRes().res,
    );
    const attackerJwt = jwks.verifyAccessToken(attackerLogin.accessToken);
    expect(attackerJwt.mfaVerified).toBe(false);

    // Attack via controller endpoint POST /v1/auth/2fa/totp/setup MUST be rejected with 403 MFA_ALREADY_ENABLED
    await expect(
      authController.setupTotp(
        createMockReq({
          headers: { authorization: `Bearer ${attackerLogin.accessToken}` },
        }),
      ),
    ).rejects.toMatchObject({
      status: 403,
      code: 'MFA_ALREADY_ENABLED',
    });

    // Confirm victim's secret and verified_at were NOT overwritten or reset to NULL
    const afterAttackRow = await pgClient.query<{
      totp_secret_encrypted: string;
      verified_at: string | null;
    }>('SELECT totp_secret_encrypted, verified_at FROM two_factor_auth WHERE user_id = $1', [
      unverifiedPayload.sub,
    ]);
    expect(afterAttackRow.rows[0]?.totp_secret_encrypted).toBe(originalEncryptedSecret);
    expect(afterAttackRow.rows[0]?.verified_at).toBeTruthy();

    // Even if users.mfa_enabled drifted to FALSE while two_factor_auth.verified_at IS NOT NULL, STILL block!
    await pgClient.query('UPDATE users SET mfa_enabled = FALSE WHERE id = $1', [
      unverifiedPayload.sub,
    ]);
    await expect(
      authService.setupTotp(attackerJwt),
    ).rejects.toMatchObject({
      status: 403,
      code: 'MFA_ALREADY_ENABLED',
    });
    await pgClient.query('UPDATE users SET mfa_enabled = TRUE WHERE id = $1', [
      unverifiedPayload.sub,
    ]);

    // Legitimate caller with mfaVerified=true IS permitted to rotate TOTP
    const verifiedJwt = jwks.verifyAccessToken(verifiedSession.accessToken);
    expect(verifiedJwt.mfaVerified).toBe(true);
    const rotatedSetup = await authService.setupTotp(verifiedJwt, {
      mfaVerified: verifiedJwt.mfaVerified,
    });
    expect(rotatedSetup.secret).not.toBe(initialSetup.secret);

    // Re-verify the rotated TOTP so SUPER_ADMIN remains cleanly verified for downstream tests
    await authService.verifyTotp(
      verifiedJwt,
      generateTotpCode(rotatedSetup.secret),
      createMockReq(),
      createMockRes().res,
    );
  });

  // =========================================================================
  // 2. P1 HIGH — Password Reset & Email OTP Brute-Force / Lockout Bypass
  // =========================================================================
  it('[P1] binds password-reset OTP to (normalizedEmail, sha256(code)), requires email, and enforces 5-attempt lockout BEFORE validation errors', async () => {
    const victimEmail = 'reset-lockout-victim@example.com';
    const otherEmail = 'reset-lockout-other@example.com';

    await authService.register(
      { email: victimEmail, password: 'InitialPassword123!', fullName: 'Victim User' },
      createMockReq(),
      createMockRes().res,
    );
    await authService.register(
      { email: otherEmail, password: 'OtherPassword123!', fullName: 'Other User' },
      createMockReq(),
      createMockRes().res,
    );

    sentResetOtps.length = 0;
    await authService.forgotPassword({ email: victimEmail }, createMockReq());
    expect(sentResetOtps).toHaveLength(1);
    const validOtp = sentResetOtps[0]!.otpCode;
    const victimEmailHash = sha256Hex(victimEmail);
    const otpHash = sha256Hex(validOtp);

    // Must bind to (normalizedEmail, sha256(code)) and NEVER write global `code:<hash>`
    expect(redisStub.passwordResetKeys.has(`code:${otpHash}`)).toBe(false);
    expect(redisStub.passwordResetKeys.has(`email_code:${victimEmailHash}:${otpHash}`)).toBe(true);

    // Omitting email MUST be rejected with 400 VALIDATION_ERROR
    await expect(
      authService.resetPassword(
        { code: validOtp, newPassword: 'NewStrongPassword123!' },
        createMockReq(),
        createMockRes().res,
      ),
    ).rejects.toMatchObject({
      status: 400,
      code: ErrorCode.VALIDATION_ERROR,
    });

    // Using victim's valid OTP with another user's email MUST fail
    await expect(
      authService.resetPassword(
        { email: otherEmail, code: validOtp, newPassword: 'NewStrongPassword123!' },
        createMockReq(),
        createMockRes().res,
      ),
    ).rejects.toMatchObject({
      status: 400,
      code: ErrorCode.VALIDATION_ERROR,
    });

    // 4 failed attempts (including attempts with weak/invalid newPassword) MUST increment attempts BEFORE password validation errors!
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      await expect(
        authService.resetPassword(
          {
            email: victimEmail,
            code: `00000${attempt}`,
            newPassword: 'weak', // intentionally weak to prove attempt counter increments BEFORE password validation
          },
          createMockReq(),
          createMockRes().res,
        ),
      ).rejects.toMatchObject({
        status: 400,
        code: ErrorCode.VALIDATION_ERROR,
      });
    }

    // 5th failed attempt triggers strict 429 RATE_LIMITED lockout & invalidates reset keys
    await expect(
      authService.resetPassword(
        { email: victimEmail, code: '999999', newPassword: 'weak' },
        createMockReq(),
        createMockRes().res,
      ),
    ).rejects.toMatchObject({
      status: 429,
      code: ErrorCode.RATE_LIMITED,
    });

    // 6th attempt EVEN WITH THE ACTUALLY VALID OTP is still locked out with 429 RATE_LIMITED
    await expect(
      authService.resetPassword(
        { email: victimEmail, code: validOtp, newPassword: 'ValidPassword123!' },
        createMockReq(),
        createMockRes().res,
      ),
    ).rejects.toMatchObject({
      status: 429,
      code: ErrorCode.RATE_LIMITED,
    });
    expect(redisStub.passwordResetKeys.has(`email_code:${victimEmailHash}:${otpHash}`)).toBe(false);
  });

  it('[P1] enforces strict 5-attempt lockout on verifyEmailOtp BEFORE returning errors and wraps MFA activation in a transaction', async () => {
    const email = 'email-otp-lockout@example.com';
    const reg = await authService.register(
      { email, password: 'OtpUserPass123!', fullName: 'Email OTP User' },
      createMockReq(),
      createMockRes().res,
    );
    const jwtPayload = jwks.verifyAccessToken(reg.accessToken);

    sentEmailOtps.length = 0;
    await authService.sendEmailOtp(jwtPayload, 'MFA_LOGIN');
    expect(sentEmailOtps).toHaveLength(1);
    const validOtp = sentEmailOtps[0]!.otpCode;

    // 4 invalid guesses -> 401 UNAUTHORIZED
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      await expect(
        authService.verifyEmailOtp(
          jwtPayload,
          `11111${attempt}`,
          createMockReq(),
          createMockRes().res,
        ),
      ).rejects.toMatchObject({
        status: 401,
        code: ErrorCode.UNAUTHORIZED,
      });
    }

    // 5th invalid guess -> 429 RATE_LIMITED & deletes OTP from Redis
    await expect(
      authService.verifyEmailOtp(jwtPayload, '222222', createMockReq(), createMockRes().res),
    ).rejects.toMatchObject({
      status: 429,
      code: ErrorCode.RATE_LIMITED,
    });

    // 6th attempt EVEN WITH VALID OTP is rejected with 429 RATE_LIMITED
    await expect(
      authService.verifyEmailOtp(jwtPayload, validOtp, createMockReq(), createMockRes().res),
    ).rejects.toMatchObject({
      status: 429,
      code: ErrorCode.RATE_LIMITED,
    });

    // Immediate resend within 60s cooldown MUST be blocked with 429 RATE_LIMITED (SEC-AUTH-02)
    await expect(
      authService.sendEmailOtp(jwtPayload, 'MFA_LOGIN'),
    ).rejects.toMatchObject({
      status: 429,
      code: ErrorCode.RATE_LIMITED,
    });

    // After the 60s cooldown expires, requesting a fresh Email OTP resets attempts and succeeds atomically
    await redisStub.clearEmailOtpCooldown(jwtPayload.sub);
    sentEmailOtps.length = 0;
    await authService.sendEmailOtp(jwtPayload, 'MFA_LOGIN');
    const freshOtp = sentEmailOtps[0]!.otpCode;

    txSqlLog.length = 0;
    const verified = await authService.verifyEmailOtp(
      jwtPayload,
      freshOtp,
      createMockReq(),
      createMockRes().res,
    );
    expect(verified.mfaVerified).toBe(true);
    expect(txSqlLog.some((sql) => /INSERT INTO two_factor_auth/i.test(sql))).toBe(true);
    expect(txSqlLog.some((sql) => /UPDATE users SET mfa_enabled = TRUE/i.test(sql))).toBe(true);
  });

  // =========================================================================
  // 3. P1 HIGH — Empty Default Admin Exception Email, Neutral SMTP_FROM,
  //              Fail-Closed Production Secrets & No Prod OAuth MFA Bypass
  // =========================================================================
  it('[P1] defaults OAUTH_ADMIN_EXCEPTION_EMAILS to [] and SMTP_FROM to neutral address, and fails closed in production for missing/default secrets', () => {
    const devCfg = loadAuthCustomerConfig({ NODE_ENV: 'development' });
    expect(devCfg.oauth.adminExceptionEmails).toEqual([]);
    expect(devCfg.smtp.from).toBe(DEFAULT_SMTP_FROM);
    expect(devCfg.smtp.from).toBe('TryVibe Fashion Store <lebao01121@gmail.com>');
    expect(devCfg.security.mfaEncryptionKey).toBe(DEFAULT_MFA_ENCRYPTION_KEY);
    expect(devCfg.security.internalServiceSecret).toBe(DEFAULT_INTERNAL_SERVICE_SECRET);

    // Production with missing secrets MUST throw
    expect(() =>
      loadAuthCustomerConfig({
        NODE_ENV: 'production',
      }),
    ).toThrow(/MFA_ENCRYPTION_KEY/);

    // Production with dev placeholder MFA_ENCRYPTION_KEY MUST throw
    expect(() =>
      loadAuthCustomerConfig({
        NODE_ENV: 'production',
        MFA_ENCRYPTION_KEY: DEFAULT_MFA_ENCRYPTION_KEY,
        INTERNAL_SERVICE_SECRET: 'prod-internal-secret-999999',
        AUTH_DATABASE_URL: 'postgresql://prod_auth:StrongProdDbPass!@db.internal:5432/auth_db',
        REDIS_URL: 'redis://:StrongProdRedisPass!@redis.internal:6379',
      }),
    ).toThrow(/MFA_ENCRYPTION_KEY/);

    // Production with dev placeholder INTERNAL_SERVICE_SECRET MUST throw
    expect(() =>
      loadAuthCustomerConfig({
        NODE_ENV: 'production',
        MFA_ENCRYPTION_KEY: 'prod-mfa-encryption-key-32-bytes-minimum',
        INTERNAL_SERVICE_SECRET: DEFAULT_INTERNAL_SERVICE_SECRET,
        AUTH_DATABASE_URL: 'postgresql://prod_auth:StrongProdDbPass!@db.internal:5432/auth_db',
        REDIS_URL: 'redis://:StrongProdRedisPass!@redis.internal:6379',
      }),
    ).toThrow(/INTERNAL_SERVICE_SECRET/);

    // Production with all real non-default secrets loads cleanly
    const prodCfg = loadAuthCustomerConfig({
      NODE_ENV: 'production',
      MFA_ENCRYPTION_KEY: 'prod-mfa-encryption-key-32-bytes-minimum',
      INTERNAL_SERVICE_SECRET: 'prod-internal-service-secret-strong',
      AUTH_DATABASE_URL: 'postgresql://prod_auth:StrongProdDbPass!@db.internal:5432/auth_db',
      REDIS_URL: 'redis://:StrongProdRedisPass!@redis.internal:6379',
    });
    expect(prodCfg.nodeEnv).toBe('production');
    expect(prodCfg.oauth.adminExceptionEmails).toEqual([]);
  });

  it('[P1] never auto-mints mfaVerified=true from OAuth login in NODE_ENV=production for SUPER_ADMIN or WAREHOUSE_MANAGER', async () => {
    const warehouseEmail = 'warehouse-mgr-prod@example.com';
    const prodConfig: AuthCustomerConfig = {
      ...devConfig,
      nodeEnv: 'production',
      oauth: {
        ...devConfig.oauth,
        adminExceptionEmails: [SUPER_ADMIN_EMAIL.toLowerCase(), warehouseEmail],
      },
    };
    const prodAuthService = new AuthService(
      prodConfig,
      dbService,
      redisStub as unknown as AuthRedisService,
      jwks,
      {
        sendPasswordResetEmail: async () => undefined,
        sendEmailOtp: async () => undefined,
      } as unknown as MailService,
      auditService,
    );
    const prodOAuthService = new OAuthService(
      prodConfig,
      dbService,
      redisStub as unknown as AuthRedisService,
      prodAuthService,
      auditService,
    );

    const prodAdminLogin = await prodOAuthService.resolveOAuthProfileLogin({
      provider: OAuthProvider.GOOGLE,
      providerAccountId: 'google-prod-admin-sub',
      email: SUPER_ADMIN_EMAIL,
      emailVerified: true,
      fullName: 'Prod Super Admin',
      portal: OAuthPortal.ADMIN,
    });

    expect(prodAdminLogin.outcome).toBe('ADMIN_EXCEPTION_LOGIN');
    expect(prodAdminLogin.loginResponse.mfaRequired).toBe(true);
    expect(prodAdminLogin.loginResponse.user.mfaVerified).toBe(false);
    const decodedAdmin = jwks.verifyAccessToken(prodAdminLogin.loginResponse.accessToken);
    expect(decodedAdmin.mfaVerified).toBe(false);
    expect(decodedAdmin.roles).toContain(Role.SUPER_ADMIN);

    const prodWarehouseLogin = await prodOAuthService.resolveOAuthProfileLogin({
      provider: OAuthProvider.GITHUB,
      providerAccountId: 'github-prod-warehouse-sub',
      email: warehouseEmail,
      emailVerified: true,
      fullName: 'Prod Warehouse Manager',
      portal: OAuthPortal.ADMIN,
    });

    expect(prodWarehouseLogin.outcome).toBe('ADMIN_EXCEPTION_LOGIN');
    expect(prodWarehouseLogin.loginResponse.mfaRequired).toBe(true);
    expect(prodWarehouseLogin.loginResponse.user.mfaVerified).toBe(false);
    const decodedWarehouse = jwks.verifyAccessToken(prodWarehouseLogin.loginResponse.accessToken);
    expect(decodedWarehouse.mfaVerified).toBe(false);
    expect(decodedWarehouse.roles).toContain(Role.WAREHOUSE_MANAGER);
  });

  // =========================================================================
  // 4. P2 MEDIUM — Transactional Recovery-Code FOR UPDATE Lock
  // =========================================================================
  it('[P2] locks two_factor_auth FOR UPDATE inside a transaction when consuming recovery codes so concurrent replay succeeds at most once', async () => {
    const email = 'recovery-lock-user@example.com';
    const reg = await authService.register(
      { email, password: 'RecoveryPass123!', fullName: 'Recovery Lock User' },
      createMockReq(),
      createMockRes().res,
    );
    const jwtPayload = jwks.verifyAccessToken(reg.accessToken);

    const setup = await authService.setupTotp(jwtPayload);
    const singleUseRecoveryCode = setup.recoveryCodes[0]!;

    // Activate TOTP first
    await authService.verifyTotp(
      jwtPayload,
      generateTotpCode(setup.secret),
      createMockReq(),
      createMockRes().res,
    );

    txSqlLog.length = 0;

    // Fire two concurrent verifications using the EXACT SAME single-use recovery code
    const results = await Promise.allSettled([
      authService.verifyTotp(
        jwtPayload,
        singleUseRecoveryCode,
        createMockReq(),
        createMockRes().res,
      ),
      authService.verifyTotp(
        jwtPayload,
        singleUseRecoveryCode,
        createMockReq(),
        createMockRes().res,
      ),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(ApiDomainException);
    expect(
      txSqlLog.some((sql) =>
        /SELECT \* FROM two_factor_auth WHERE user_id = \$1 FOR UPDATE/i.test(sql),
      ),
    ).toBe(true);

    // Reusing the same recovery code again afterwards must fail
    await expect(
      authService.verifyTotp(
        jwtPayload,
        singleUseRecoveryCode,
        createMockReq(),
        createMockRes().res,
      ),
    ).rejects.toMatchObject({
      status: 401,
      code: ErrorCode.UNAUTHORIZED,
    });
  });

  // =========================================================================
  // 5. P2 MEDIUM — OAuth Browser-Bound State Cookie + PKCE S256
  // =========================================================================
  it('[P2] enforces HttpOnly SameSite=Lax browser-bound OAuth state cookie and PKCE S256 code_challenge/code_verifier', async () => {
    const startMock = createMockRes();
    const started = await oauthService.startOAuth({
      providerRaw: 'google',
      portalRaw: 'storefront',
      returnToRaw: '/tai-khoan',
      req: createMockReq(),
      res: startMock.res,
    });

    const authUrl = new URL(started.redirectUrl);
    const state = authUrl.searchParams.get('state');
    const codeChallenge = authUrl.searchParams.get('code_challenge');
    const codeChallengeMethod = authUrl.searchParams.get('code_challenge_method');
    expect(state).toBeTruthy();
    expect(codeChallengeMethod).toBe('S256');
    expect(codeChallenge).toBeTruthy();

    const stateCookie = startMock.cookies.find((c) => c.name === OAUTH_STATE_COOKIE_NAME);
    expect(stateCookie).toBeDefined();
    expect(stateCookie!.options.httpOnly).toBe(true);
    expect(stateCookie!.options.sameSite).toBe('lax');

    // Callback WITHOUT state cookie -> rejected with OAUTH_STATE_INVALID (Login CSRF blocked)
    const missingCookieRes = await oauthService.handleOAuthCallback({
      providerRaw: 'google',
      state: state!,
      code: 'auth-code-123',
      req: createMockReq({ cookies: {} }),
    });
    expect(new URL(missingCookieRes.redirectUrl).searchParams.get('oauthErrorCode')).toBe(
      ErrorCode.OAUTH_STATE_INVALID,
    );

    // Start a fresh flow and verify PKCE code_verifier is transmitted in token exchange
    const startMock2 = createMockRes();
    const started2 = await oauthService.startOAuth({
      providerRaw: 'google',
      portalRaw: 'storefront',
      returnToRaw: '/tai-khoan',
      req: createMockReq(),
      res: startMock2.res,
    });
    const authUrl2 = new URL(started2.redirectUrl);
    const state2 = authUrl2.searchParams.get('state')!;
    const expectedChallenge = authUrl2.searchParams.get('code_challenge')!;
    const stateCookie2 = startMock2.cookies.find((c) => c.name === OAUTH_STATE_COOKIE_NAME)!;

    let capturedCodeVerifier = '';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com/token')) {
        const params = new URLSearchParams(String(init?.body ?? ''));
        capturedCodeVerifier = params.get('code_verifier') ?? '';
        return new globalThis.Response(JSON.stringify({ access_token: 'mock-google-token' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new globalThis.Response(
        JSON.stringify({
          sub: 'pkce-google-sub-01',
          email: 'pkce-verified-user@example.com',
          email_verified: true,
          name: 'PKCE Verified User',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    try {
      const callbackMockRes = createMockRes();
      const cbResult = await oauthService.handleOAuthCallback({
        providerRaw: 'google',
        state: state2,
        code: 'valid-auth-code',
        req: createMockReq({
          cookies: { [OAUTH_STATE_COOKIE_NAME]: stateCookie2.value },
        }),
        res: callbackMockRes.res,
      });

      expect(new URL(cbResult.redirectUrl).searchParams.get('oauthTicket')).toBeTruthy();
      expect(capturedCodeVerifier.length).toBeGreaterThanOrEqual(43);
      const recomputedChallenge = crypto
        .createHash('sha256')
        .update(capturedCodeVerifier, 'ascii')
        .digest('base64url');
      expect(recomputedChallenge).toBe(expectedChallenge);
      expect(
        callbackMockRes.clearedCookies.some((c) => c.name === OAUTH_STATE_COOKIE_NAME),
      ).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  // =========================================================================
  // 6. P2 MEDIUM — Cookie Secure Flag in Production & Trusted Proxy CIDRs
  // =========================================================================
  it('[P2] forces Secure cookies in production and only trusts X-Forwarded-For / X-Forwarded-Proto from trusted proxy CIDRs', async () => {
    // Untrusted peer IP spoofing X-Forwarded-For & X-Forwarded-Proto MUST be ignored
    const spoofedReq = createMockReq({
      socket: { remoteAddress: '198.51.100.77' } as Request['socket'],
      ip: '198.51.100.77',
      secure: false,
      headers: {
        'x-forwarded-for': '203.0.113.9, 127.0.0.1',
        'x-forwarded-proto': 'https',
      },
    });
    expect(extractClientIp(spoofedReq)).toBe('198.51.100.77');
    expect(isHttpsRequest(spoofedReq)).toBe(false);

    // Loopback trusted proxy (default 127.0.0.1 / ::1): reads right-most untrusted IP & honors X-Forwarded-Proto
    const loopbackProxiedReq = createMockReq({
      socket: { remoteAddress: '::ffff:127.0.0.1' } as Request['socket'],
      ip: '::ffff:127.0.0.1',
      secure: false,
      headers: {
        'x-forwarded-for': '1.2.3.4, 203.0.113.42, 127.0.0.1',
        'x-forwarded-proto': 'https',
      },
    });
    expect(extractClientIp(loopbackProxiedReq)).toBe('203.0.113.42');
    expect(isHttpsRequest(loopbackProxiedReq)).toBe(true);

    // Custom TRUST_PROXY_CIDRS (e.g., 10.0.0.0/8)
    const corpProxyReq = createMockReq({
      socket: { remoteAddress: '10.24.0.15' } as Request['socket'],
      ip: '10.24.0.15',
      secure: false,
      headers: {
        'x-forwarded-for': '198.51.100.25',
        'x-forwarded-proto': 'https',
      },
    });
    expect(extractClientIp(corpProxyReq, ['127.0.0.1/32', '::1/128'])).toBe('10.24.0.15');
    expect(extractClientIp(corpProxyReq, ['10.0.0.0/8'])).toBe('198.51.100.25');
    expect(isHttpsRequest(corpProxyReq, ['10.0.0.0/8'])).toBe(true);

    // Production auth cookies ALWAYS force secure=true even over plain HTTP / untrusted X-Forwarded-Proto=http
    const prodConfig: AuthCustomerConfig = {
      ...devConfig,
      nodeEnv: 'production',
    };
    const prodAuthService = new AuthService(
      prodConfig,
      dbService,
      redisStub as unknown as AuthRedisService,
      jwks,
      {
        sendPasswordResetEmail: async () => undefined,
        sendEmailOtp: async () => undefined,
      } as unknown as MailService,
      auditService,
    );
    const prodResMock = createMockRes();
    await prodAuthService.register(
      {
        email: 'prod-secure-cookie@example.com',
        password: 'SecureCookie123!',
        fullName: 'Prod Cookie User',
      },
      createMockReq({
        socket: { remoteAddress: '198.51.100.88' } as Request['socket'],
        ip: '198.51.100.88',
        secure: false,
        headers: { 'x-forwarded-proto': 'http' },
      }),
      prodResMock.res,
    );
    const refreshCookie = prodResMock.cookies.find((c) => c.name === REFRESH_COOKIE_NAME);
    const csrfCookie = prodResMock.cookies.find((c) => c.name === CSRF_COOKIE_NAME);
    expect(refreshCookie?.options.secure).toBe(true);
    expect(refreshCookie?.options.httpOnly).toBe(true);
    expect(csrfCookie?.options.secure).toBe(true);
  });

  // =========================================================================
  // 7. SEC-AUTH-01 — Block Pre-MFA Profile/Email Takeover, Password Change
  //                  (except must_change_password) & TOTP -> EMAIL_OTP Downgrade
  // =========================================================================
  it('[SEC-AUTH-01] blocks pre-MFA updateMyProfile, changePassword (unless must_change_password=true), and TOTP->EMAIL_OTP downgrade with 403 MFA_REQUIRED', async () => {
    // Password-only login for SUPER_ADMIN (mfa_enabled=true & TOTP verified from test 1)
    const preMfaLogin = await authService.login(
      { email: SUPER_ADMIN_EMAIL, password: SEED_PASSWORD_PLAIN },
      createMockReq(),
      createMockRes().res,
    );
    expect(preMfaLogin.mfaRequired).toBe(true);
    const preMfaHeaders = { authorization: `Bearer ${preMfaLogin.accessToken}` };
    const preMfaJwt = jwks.verifyAccessToken(preMfaLogin.accessToken);
    expect(preMfaJwt.mfaVerified).toBe(false);

    // 1. Pre-MFA SUPER_ADMIN calling PATCH /v1/auth/me/profile (email takeover) -> 403 MFA_REQUIRED
    await expect(
      authController.updateMyProfile(
        { email: 'attacker-takeover@evil.test', currentPassword: SEED_PASSWORD_PLAIN },
        createMockReq({ headers: preMfaHeaders }),
      ),
    ).rejects.toMatchObject({
      status: 403,
      code: ErrorCode.MFA_REQUIRED,
    });

    // Defense-in-depth direct service call also rejects pre-MFA SUPER_ADMIN
    await expect(
      authService.updateMyProfile(
        preMfaJwt.sub,
        { email: 'attacker-direct@evil.test', currentPassword: SEED_PASSWORD_PLAIN },
        createMockReq(),
        false,
      ),
    ).rejects.toMatchObject({
      status: 403,
      code: ErrorCode.MFA_REQUIRED,
    });

    // 2. Pre-MFA SUPER_ADMIN calling POST /v1/auth/change-password -> 403 MFA_REQUIRED
    await expect(
      authController.changePassword(
        { currentPassword: SEED_PASSWORD_PLAIN, newPassword: 'AttackerLockedPass2026!' },
        createMockReq({ headers: preMfaHeaders }),
        createMockRes().res,
      ),
    ).rejects.toMatchObject({
      status: 403,
      code: ErrorCode.MFA_REQUIRED,
    });

    // 3. Pre-MFA TOTP-enrolled account cannot downgrade to EMAIL_OTP via sendEmailOtp or verifyEmailOtp
    await expect(
      authController.sendEmailOtp({}, createMockReq({ headers: preMfaHeaders })),
    ).rejects.toMatchObject({
      status: 403,
      code: ErrorCode.MFA_REQUIRED,
    });
    await redisStub.setEmailOtp(preMfaJwt.sub, '654321');
    await expect(
      authController.verifyEmailOtp(
        { code: '654321' },
        createMockReq({ headers: preMfaHeaders }),
        createMockRes().res,
      ),
    ).rejects.toMatchObject({
      status: 403,
      code: ErrorCode.MFA_REQUIRED,
    });

    // 4. Pre-MFA MFA-enabled CUSTOMER also rejected on profile update & password change
    const mfaCustEmail = 'mfa-enabled-customer@example.com';
    const mfaCustReg = await authService.register(
      { email: mfaCustEmail, password: 'CustomerPass123!', fullName: 'MFA Customer' },
      createMockReq(),
      createMockRes().res,
    );
    const mfaCustJwt = jwks.verifyAccessToken(mfaCustReg.accessToken);
    const mfaCustSetup = await authService.setupTotp(mfaCustJwt);
    await authService.verifyTotp(
      mfaCustJwt,
      generateTotpCode(mfaCustSetup.secret),
      createMockReq(),
      createMockRes().res,
    );
    const mfaCustPreLogin = await authService.login(
      { email: mfaCustEmail, password: 'CustomerPass123!' },
      createMockReq(),
      createMockRes().res,
    );
    expect(mfaCustPreLogin.mfaRequired).toBe(true);
    await expect(
      authController.updateMyProfile(
        { email: 'hijacked-customer@evil.test', currentPassword: 'CustomerPass123!' },
        createMockReq({ headers: { authorization: `Bearer ${mfaCustPreLogin.accessToken}` } }),
      ),
    ).rejects.toMatchObject({
      status: 403,
      code: ErrorCode.MFA_REQUIRED,
    });
    await expect(
      authController.changePassword(
        { currentPassword: 'CustomerPass123!', newPassword: 'HijackedPass123!' },
        createMockReq({ headers: { authorization: `Bearer ${mfaCustPreLogin.accessToken}` } }),
        createMockRes().res,
      ),
    ).rejects.toMatchObject({
      status: 403,
      code: ErrorCode.MFA_REQUIRED,
    });

    // 5. Exception: when must_change_password=true, pre-MFA changePassword IS allowed (first-login forced rotation)
    await pgClient.query('UPDATE users SET must_change_password = TRUE WHERE id = $1', [
      mfaCustJwt.sub,
    ]);
    const forcedRotated = await authController.changePassword(
      { currentPassword: 'CustomerPass123!', newPassword: 'RotatedCustomerPass456!' },
      createMockReq({ headers: { authorization: `Bearer ${mfaCustPreLogin.accessToken}` } }),
      createMockRes().res,
    );
    expect(forcedRotated.data?.changed).toBe(true);
    expect(forcedRotated.data?.user.mustChangePassword).toBe(false);
    // Still CANNOT mutate email pre-MFA even if must_change_password were true
    await pgClient.query('UPDATE users SET must_change_password = TRUE WHERE id = $1', [
      mfaCustJwt.sub,
    ]);
    await expect(
      authController.updateMyProfile(
        { email: 'still-blocked@evil.test', currentPassword: 'RotatedCustomerPass456!' },
        createMockReq({
          headers: { authorization: `Bearer ${forcedRotated.data!.accessToken}` },
        }),
      ),
    ).rejects.toMatchObject({
      status: 403,
      code: ErrorCode.MFA_REQUIRED,
    });
    await pgClient.query('UPDATE users SET must_change_password = FALSE WHERE id = $1', [
      mfaCustJwt.sub,
    ]);
  });

  // =========================================================================
  // 8. SEC-AUTH-02 — Per-User TOTP Brute-Force Lockout (5/15m -> 429) & Replay Rejection
  // =========================================================================
  it('[SEC-AUTH-02] enforces per-user TOTP lockout across rotating IPs (429) and rejects same-step TOTP replay (401)', async () => {
    const totpUserEmail = 'totp-lockout-replay@example.com';
    const reg = await authService.register(
      { email: totpUserEmail, password: 'TotpStrongPass123!', fullName: 'TOTP Guard User' },
      createMockReq(),
      createMockRes().res,
    );
    const jwtPayload = jwks.verifyAccessToken(reg.accessToken);
    const setup = await authService.setupTotp(jwtPayload);

    // 1. Valid TOTP succeeds the FIRST time
    const validCode = generateTotpCode(setup.secret);
    const firstVerify = await authService.verifyTotp(
      jwtPayload,
      validCode,
      createMockReq({ ip: '198.51.100.1' }),
      createMockRes().res,
    );
    expect(firstVerify.mfaVerified).toBe(true);

    // 2. Replaying the EXACT same valid 6-digit TOTP code within the same 30s window MUST fail with 401!
    await expect(
      authService.verifyTotp(
        jwtPayload,
        validCode,
        createMockReq({ ip: '198.51.100.2' }),
        createMockRes().res,
      ),
    ).rejects.toMatchObject({
      status: 401,
      code: ErrorCode.UNAUTHORIZED,
    });

    // Reset failures to test clean 5-failure lockout from rotating IPs
    await redisStub.resetTotpFailedAttempts(jwtPayload.sub);
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      await expect(
        authService.verifyTotp(
          jwtPayload,
          `00000${attempt}`,
          createMockReq({
            ip: `198.51.100.${attempt + 10}`,
            socket: { remoteAddress: `198.51.100.${attempt + 10}` } as Request['socket'],
          }),
          createMockRes().res,
        ),
      ).rejects.toMatchObject({
        status: 401,
        code: ErrorCode.UNAUTHORIZED,
      });
    }

    // 5th consecutive failure triggers 429 lockout
    await expect(
      authService.verifyTotp(
        jwtPayload,
        '000005',
        createMockReq({
          ip: '198.51.100.55',
          socket: { remoteAddress: '198.51.100.55' } as Request['socket'],
        }),
        createMockRes().res,
      ),
    ).rejects.toMatchObject({
      status: 429,
      code: ErrorCode.RATE_LIMITED,
    });

    // 6th attempt from yet another IP MUST STILL be locked out with 429!
    await expect(
      authService.verifyTotp(
        jwtPayload,
        '000006',
        createMockReq({
          ip: '198.51.100.99',
          socket: { remoteAddress: '198.51.100.99' } as Request['socket'],
        }),
        createMockRes().res,
      ),
    ).rejects.toMatchObject({
      status: 429,
      code: ErrorCode.RATE_LIMITED,
    });
  });

  it('[SEC-AUTH-04] enforces 5-attempt TOTP lockout in login(totpCode), blocks bypass of verifyTotp lockout, and resets counter on valid login', async () => {
    const email = 'login-totp-lockout@example.com';
    const password = 'LoginTotpPass123!';
    const reg = await authService.register(
      { email, password, fullName: 'Login TOTP Lockout User' },
      createMockReq(),
      createMockRes().res,
    );
    const jwtPayload = jwks.verifyAccessToken(reg.accessToken);
    const setup = await authService.setupTotp(jwtPayload);
    await authService.verifyTotp(
      jwtPayload,
      generateTotpCode(setup.secret),
      createMockReq(),
      createMockRes().res,
    );

    // (a) 4 wrong totpCode attempts via login() increment attempts and keep mfaRequired=true; 5th triggers 429 lockout
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const res = await authService.login(
        { email, password, totpCode: `10000${attempt}` },
        createMockReq(),
        createMockRes().res,
      );
      expect(res.mfaRequired).toBe(true);
      expect(res.user.mfaVerified).toBe(false);
    }
    await expect(
      authService.login(
        { email, password, totpCode: '100005' },
        createMockReq(),
        createMockRes().res,
      ),
    ).rejects.toMatchObject({
      status: 429,
      code: ErrorCode.RATE_LIMITED,
    });
    // Subsequent attempt even with valid recovery code remains locked out (429)
    await expect(
      authService.login(
        { email, password, totpCode: setup.recoveryCodes[0]! },
        createMockReq(),
        createMockRes().res,
      ),
    ).rejects.toMatchObject({
      status: 429,
      code: ErrorCode.RATE_LIMITED,
    });

    // (b) Account locked out via verifyTotp CANNOT bypass lockout via login(totpCode)
    await redisStub.resetTotpFailedAttempts(jwtPayload.sub);
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      await expect(
        authService.verifyTotp(jwtPayload, `20000${attempt}`, createMockReq(), createMockRes().res),
      ).rejects.toMatchObject({ status: 401, code: ErrorCode.UNAUTHORIZED });
    }
    await expect(
      authService.verifyTotp(jwtPayload, '200005', createMockReq(), createMockRes().res),
    ).rejects.toMatchObject({ status: 429, code: ErrorCode.RATE_LIMITED });
    await expect(
      authService.login(
        { email, password, totpCode: setup.recoveryCodes[0]! },
        createMockReq(),
        createMockRes().res,
      ),
    ).rejects.toMatchObject({ status: 429, code: ErrorCode.RATE_LIMITED });

    // (c) Valid recovery code via login() succeeds and resets failed-attempt counter
    await redisStub.resetTotpFailedAttempts(jwtPayload.sub);
    await authService.login(
      { email, password, totpCode: '300001' },
      createMockReq(),
      createMockRes().res,
    );
    expect(await redisStub.getTotpFailedAttempts(jwtPayload.sub)).toBe(1);
    const okLogin = await authService.login(
      { email, password, totpCode: setup.recoveryCodes[0]! },
      createMockReq(),
      createMockRes().res,
    );
    expect(okLogin.mfaRequired).toBe(false);
    expect(okLogin.user.mfaVerified).toBe(true);
    expect(await redisStub.getTotpFailedAttempts(jwtPayload.sub)).toBe(0);
  });

  it('[SEC-AUTH-06] enforces production fail-closed secrets, CORS, cookies, and OAuth 2FA guard when APP_ENV=production with NODE_ENV=development', async () => {
    expect(() =>
      loadAuthCustomerConfig({
        NODE_ENV: 'development',
        APP_ENV: 'production',
      }),
    ).toThrow(/MFA_ENCRYPTION_KEY/);

    const appEnvProdCfg = loadAuthCustomerConfig({
      NODE_ENV: 'development',
      APP_ENV: 'production',
      MFA_ENCRYPTION_KEY: 'prod-mfa-encryption-key-32-bytes-minimum',
      INTERNAL_SERVICE_SECRET: 'prod-internal-service-secret-strong',
      AUTH_DATABASE_URL: 'postgresql://prod_auth:StrongProdDbPass!@db.internal:5432/auth_db',
      REDIS_URL: 'redis://:StrongProdRedisPass!@redis.internal:6379',
    });
    expect(appEnvProdCfg.appEnv).toBe('production');
    expect(appEnvProdCfg.security.allowedOrigins).toEqual([]);

    const splitBrainConfig: AuthCustomerConfig = {
      ...devConfig,
      nodeEnv: 'development',
      appEnv: 'production',
      oauth: {
        ...devConfig.oauth,
        adminExceptionEmails: [SUPER_ADMIN_EMAIL.toLowerCase()],
      },
    };
    const splitAuthService = new AuthService(
      splitBrainConfig,
      dbService,
      redisStub as unknown as AuthRedisService,
      jwks,
      {
        sendPasswordResetEmail: async () => undefined,
        sendEmailOtp: async () => undefined,
      } as unknown as MailService,
      auditService,
    );
    const splitOAuthService = new OAuthService(
      splitBrainConfig,
      dbService,
      redisStub as unknown as AuthRedisService,
      splitAuthService,
      auditService,
    );

    const adminOAuth = await splitOAuthService.resolveOAuthProfileLogin({
      provider: OAuthProvider.GOOGLE,
      providerAccountId: 'google-app-env-prod-admin',
      email: SUPER_ADMIN_EMAIL,
      emailVerified: true,
      fullName: 'Split Brain Prod Admin',
      portal: OAuthPortal.ADMIN,
    });
    expect(adminOAuth.loginResponse.mfaRequired).toBe(true);
    expect(adminOAuth.loginResponse.user.mfaVerified).toBe(false);

    const cookieRes = createMockRes();
    await splitAuthService.register(
      {
        email: 'app-env-prod-cookie@example.com',
        password: 'SecureCookie123!',
        fullName: 'AppEnv Prod Cookie User',
      },
      createMockReq({ secure: false, headers: { 'x-forwarded-proto': 'http' } }),
      cookieRes.res,
    );
    expect(cookieRes.cookies.find((c) => c.name === REFRESH_COOKIE_NAME)?.options.secure).toBe(
      true,
    );
  });

  // =========================================================================
  // 9. SEC-AUTH-03 — Require MFA on Direct IAM /v1/customers & CRM Endpoints
  // =========================================================================
  it('[SEC-AUTH-03] rejects pre-MFA SUPER_ADMIN on GET /v1/customers and CRM loyalty/RFM endpoints with 403 MFA_REQUIRED', async () => {
    const preMfaLogin = await authService.login(
      { email: SUPER_ADMIN_EMAIL, password: SEED_PASSWORD_PLAIN },
      createMockReq(),
      createMockRes().res,
    );
    const preMfaReq = createMockReq({
      headers: { authorization: `Bearer ${preMfaLogin.accessToken}` },
    });

    const iamController = new IamController(
      devConfig,
      authService,
      {} as IamService,
      auditService,
      {
        listCustomersAdmin: vi.fn(async () => ({ items: [], total: 0, page: 1, limit: 20 })),
      } as unknown as CustomerService,
    );
    const crmController = new CrmGrowthController(
      devConfig,
      authService,
      {
        getCustomerLoyalty: vi.fn(async () => ({ availablePoints: 0 })),
      } as unknown as LoyaltyService,
      {
        listRfmSegments: vi.fn(async () => ({ segments: [] })),
      } as unknown as RfmSegmentationService,
      {} as WishlistService,
    );

    // Direct GET /v1/customers -> 403 MFA_REQUIRED
    await expect(
      iamController.listCustomersAdmin(
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        preMfaReq,
      ),
    ).rejects.toMatchObject({
      status: 403,
      code: ErrorCode.MFA_REQUIRED,
    });

    // Direct GET /v1/customers/:otherId/loyalty -> 403 MFA_REQUIRED
    await expect(
      crmController.getCustomerLoyaltyById('other-customer-id', undefined, preMfaReq),
    ).rejects.toMatchObject({
      status: 403,
      code: ErrorCode.MFA_REQUIRED,
    });

    // Direct GET /v1/admin/crm/rfm-segments -> 403 MFA_REQUIRED
    await expect(
      crmController.getAdminRfmSegments(undefined, undefined, preMfaReq),
    ).rejects.toMatchObject({
      status: 403,
      code: ErrorCode.MFA_REQUIRED,
    });
  });

  // =========================================================================
  // 10. P2-05 — MailService Non-Production Fallback to Local Mailpit (127.0.0.1:1025)
  // =========================================================================
  it('[P2-05] falls back to local Mailpit (127.0.0.1:1025) when external SMTP fails in non-prod, and fails closed in production', async () => {
    const deliveredTargets: Array<{ host: string; port: number; to: string }> = [];
    const seenAuthPasses: string[] = [];
    const mockFactory = ((opts: { host?: string; port?: number; auth?: { pass?: string } }) => {
      if (opts.auth?.pass) seenAuthPasses.push(opts.auth.pass);
      return ({
        verify: async () => {
          throw new Error('535-5.7.8 Username and Password not accepted');
        },
        sendMail: async (mail: { to?: string }) => {
          const host = String(opts.host ?? '');
          const port = Number(opts.port ?? 0);
          if (host === 'smtp.gmail.com') {
            throw new Error('ECONNREFUSED smtp.gmail.com:587 (offline dev)');
          }
          deliveredTargets.push({ host, port, to: String(mail.to ?? '') });
          return { messageId: 'mailpit-fallback-ok' };
        },
        close: () => undefined,
      }) as unknown as nodemailer.Transporter;
    }) as unknown as typeof nodemailer.createTransport;

    // 1. Development env with external Gmail SMTP configured -> falls back cleanly to 127.0.0.1:1025
    const devMailCfg: AuthCustomerConfig = {
      ...devConfig,
      nodeEnv: 'development',
      smtp: {
        ...devConfig.smtp,
        host: '127.0.0.1',
        port: 1025,
      },
    };
    const devMailService = new MailService(devMailCfg);
    devMailService.applyRuntimeSmtpConfig(
      {
        emailMode: 'LIVE_SMTP',
        smtpHost: 'smtp.gmail.com',
        smtpPort: 587,
        smtpSecure: false,
        smtpUser: 'dev@tryvibe.vn',
        smtpPass: 'abcd efgh ijkl mnop',
      },
      mockFactory,
    );
    expect(seenAuthPasses[0]).toBe('abcdefghijklmnop');

    const badGoogleProbe = await devMailService.verifyAndSendTestEmail({
      recipientEmail: 'admin@tryvibe.vn',
      transportFactory: mockFactory,
    });
    expect(badGoogleProbe.ok).toBe(false);
    expect(badGoogleProbe.summaryVi).toContain('535-5.7.8');

    await devMailService.sendEmailOtp({
      to: 'admin@tryvibe.vn',
      fullName: 'Dev Admin',
      otpCode: '123456',
      purpose: 'MFA_LOGIN',
    });
    expect(deliveredTargets).toEqual([
      { host: '127.0.0.1', port: 1025, to: 'admin@tryvibe.vn' },
    ]);

    // 2. Production env with external Gmail SMTP failing -> MUST NOT fall back to Mailpit (throws!)
    const prodMailCfg: AuthCustomerConfig = {
      ...devConfig,
      nodeEnv: 'production',
      smtp: {
        ...devConfig.smtp,
        host: '127.0.0.1',
        port: 1025,
      },
    };
    const prodMailService = new MailService(prodMailCfg);
    prodMailService.applyRuntimeSmtpConfig(
      {
        emailMode: 'LIVE_SMTP',
        smtpHost: 'smtp.gmail.com',
        smtpPort: 587,
        smtpSecure: false,
        smtpUser: 'prod@tryvibe.vn',
        smtpPass: 'prod-secret-app-pass',
      },
      mockFactory,
    );

    await expect(
      prodMailService.sendEmailOtp({
        to: 'prod-admin@tryvibe.vn',
        fullName: 'Prod Admin',
        otpCode: '654321',
        purpose: 'MFA_LOGIN',
      }),
    ).rejects.toThrow(/ECONNREFUSED/);
  });

  it('[#15-bff-auth] fails closed with 503 DEPENDENCY_UNAVAILABLE on Redis revocation outage in production (NODE_ENV & APP_ENV) while failing open in test/dev', async () => {
    const customerEmail = `rev-failclosed-${crypto.randomUUID().slice(0, 8)}@example.com`;
    const regReq = createMockReq();
    const regRes = createMockRes();
    const reg = await authService.register(
      {
        email: customerEmail,
        password: 'ValidPassword2026!',
        fullName: 'Revocation FailClosed User',
      },
      regReq,
      regRes.res,
    );

    const authReq = createMockReq({
      headers: { authorization: `Bearer ${reg.accessToken}` },
    });

    const failingRedisStub = {
      ...redisStub,
      isJtiRevoked: vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:6379')),
      isUserLocked: vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:6379')),
      getUserPermissionVersion: vi.fn().mockResolvedValue(1),
      setUserPermissionVersion: vi.fn().mockResolvedValue(undefined),
      setUserLocked: vi.fn().mockResolvedValue(undefined),
    } as unknown as AuthRedisService;

    // 1. Non-prod (test) fails open cleanly
    const testAuthSvc = new AuthService(
      { ...devConfig, nodeEnv: 'test', appEnv: '' },
      dbService,
      failingRedisStub,
      jwks,
      { sendPasswordResetEmail: async () => undefined, sendEmailOtp: async () => undefined } as unknown as MailService,
      auditService,
    );
    const verifiedInTest = await testAuthSvc.authenticateRequest(authReq);
    expect(verifiedInTest.email).toBe(customerEmail);

    // 2. Production (NODE_ENV=production & APP_ENV=production) fails closed with 503 DEPENDENCY_UNAVAILABLE
    for (const prodCfg of [
      { ...devConfig, nodeEnv: 'production', appEnv: '' },
      { ...devConfig, nodeEnv: 'development', appEnv: 'production' },
    ]) {
      const prodAuthSvc = new AuthService(
        prodCfg,
        dbService,
        failingRedisStub,
        jwks,
        { sendPasswordResetEmail: async () => undefined, sendEmailOtp: async () => undefined } as unknown as MailService,
        auditService,
      );
      await expect(prodAuthSvc.authenticateRequest(authReq)).rejects.toMatchObject({
        status: 503,
        code: ErrorCode.DEPENDENCY_UNAVAILABLE,
      });

      // Also verify real AuthRedisService.isJtiRevoked / isUserLocked fail closed when Redis is disconnected
      const realRedisSvc = new AuthRedisService({
        ...prodCfg,
        redis: { url: 'redis://127.0.0.1:1', configured: true },
      });
      await expect(realRedisSvc.isJtiRevoked('jti-outage-1')).rejects.toMatchObject({
        status: 503,
        code: ErrorCode.DEPENDENCY_UNAVAILABLE,
      });
      await expect(realRedisSvc.isUserLocked('user-outage-1')).rejects.toMatchObject({
        status: 503,
        code: ErrorCode.DEPENDENCY_UNAVAILABLE,
      });
      await realRedisSvc.onModuleDestroy();
    }
  });

  it('Phase 2D: IamService.listUsers batches role & permission lookups in <= 3 SQL queries (eliminating 2N+1) with limit/page clamping, and AuthRedisService caps fallback Map entries', async () => {
    const iamSvc = new IamService(
      dbService,
      redisStub as unknown as AuthRedisService,
      authService,
      auditService,
    );

    const querySpy = vi.spyOn(dbService, 'query');
    const allUsers = await iamSvc.listUsers({ limit: 50, page: 1 });
    expect(allUsers.length).toBeGreaterThanOrEqual(2);
    // 1 query for users + 2 parallel batched queries (roles + permissions) = 3 queries total regardless of user count
    expect(querySpy.mock.calls.length).toBeLessThanOrEqual(3);

    const paged1 = await iamSvc.listUsers({ limit: 1, page: 1 });
    const paged2 = await iamSvc.listUsers({ limit: 1, page: 2 });
    expect(paged1).toHaveLength(1);
    expect(paged2).toHaveLength(1);
    expect(paged1[0]?.id).not.toBe(paged2[0]?.id);
    querySpy.mockRestore();

    // Verify AuthRedisService bounded in-memory fallback cap & FIFO eviction when Redis is offline
    const offlineRedis = new AuthRedisService({
      ...loadAuthCustomerConfig({ NODE_ENV: 'test' }),
      redis: { url: 'redis://127.0.0.1:1', configured: false },
    });
    vi.spyOn(
      (offlineRedis as unknown as { client: { set: () => Promise<void>; get: () => Promise<string | null>; del: () => Promise<number> } }).client,
      'set',
    ).mockRejectedValue(new Error('redis down'));
    vi.spyOn(
      (offlineRedis as unknown as { client: { get: () => Promise<string | null> } }).client,
      'get',
    ).mockRejectedValue(new Error('redis down'));

    for (let i = 0; i < MAX_REDIS_FALLBACK_MAP_ENTRIES + 25; i += 1) {
      await offlineRedis.setOAuthTicket(`ticket-${i}`, `{"i":${i}}`, 120);
    }
    // Earliest 25 entries evicted; newest entries retained; map size capped strictly at MAX_REDIS_FALLBACK_MAP_ENTRIES
    expect(await offlineRedis.consumeOAuthTicket('ticket-0')).toBeNull();
    expect(
      await offlineRedis.consumeOAuthTicket(`ticket-${MAX_REDIS_FALLBACK_MAP_ENTRIES + 24}`),
    ).toBe(`{"i":${MAX_REDIS_FALLBACK_MAP_ENTRIES + 24}}`);
    await offlineRedis.onModuleDestroy();
  });
});
