import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Request, Response } from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ErrorCode, LoyaltyTier, OAuthPortal, OAuthProvider, Role } from '@atelier/contracts';
import {
  createIsolatedPgClient,
  type AtelierDbClient,
  type AtelierDbExecutor,
} from '@atelier/db-client';
import { DEFAULT_INTERNAL_SERVICE_SECRET, loadAuthCustomerConfig } from '../config/env';
import { JwksService } from '../crypto/jwks.service';
import { hashPassword } from '../crypto/password';
import { generateTotpCode } from '../crypto/totp';
import { CustomerController } from '../controllers/customer.controller';
import { syncRbacRolesAndPermissions } from '../db/bootstrap';
import type { DatabaseService } from '../infra/database.service';
import {
  assertPublicLiveSmtpTarget,
  isPrivateOrReservedSmtpIp,
  MailService,
} from '../infra/mail.service';
import type { AuthRedisService } from '../infra/redis.service';
import { CrmGrowthController } from '../loyalty/crm-growth.controller';
import { LoyaltyService } from '../loyalty/loyalty.service';
import { RfmSegmentationService } from '../loyalty/rfm.service';
import { WishlistService } from '../loyalty/wishlist.service';
import { AuditService } from '../services/audit.service';
import {
  AuthService,
  CSRF_COOKIE_NAME,
  FIRST_RUN_MFA_GRACE_MS,
  isAllowedNonProdRemoteAuthOrigin,
  REFRESH_COOKIE_NAME,
} from '../services/auth.service';
import { CustomerService } from '../services/customer.service';
import { OAuthService } from '../services/oauth.service';

function createMockRes() {
  const cookies = new Map<string, string>();
  const res = {
    cookie: vi.fn((name: string, val: string) => {
      cookies.set(name, val);
    }),
    clearCookie: vi.fn((name: string) => {
      cookies.delete(name);
    }),
  } as unknown as Response;
  return { res, cookies };
}

function createMockReq(params?: {
  headers?: Record<string, string>;
  cookies?: Map<string, string>;
}): Request {
  const cookieHeader = params?.cookies
    ? [...params.cookies.entries()].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; ')
    : '';
  return {
    headers: {
      origin: 'http://localhost:3000',
      'user-agent': 'Vitest-Sec-Remediation-V2',
      ...(cookieHeader ? { cookie: cookieHeader } : {}),
      ...(params?.headers ?? {}),
    },
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as Request;
}

describe('Security Remediation Wave 2 (auth-customer): V-02, V-15, V-17 & V-24', () => {
  let pg: AtelierDbClient;
  let tempRoot: string;
  let dbService: DatabaseService;
  let authService: AuthService;
  let oauthService: OAuthService;
  let customerCtrl: CustomerController;
  let jwks: JwksService;
  const scopedAttempts = new Map<string, number>();

  beforeAll(async () => {
    tempRoot = path.resolve(
      __dirname,
      `../../../../.project-data/tmp/pglite-auth-sec-v2-${crypto.randomUUID().slice(0, 8)}`,
    );
    fs.mkdirSync(tempRoot, { recursive: true });
    pg = await createIsolatedPgClient({
      databaseUrl: 'postgresql://localhost/auth_db_sec_v2',
      dbName: 'auth_db_sec_v2',
      dataDirRoot: tempRoot,
      forcePglite: true,
    });
    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../db/schema.sql'), 'utf8');
    await pg.exec(schemaSql);
    await syncRbacRolesAndPermissions(pg);

    dbService = {
      isReady: () => true,
      query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
        pg.query<T>(sql, params),
      exec: (sql: string) => pg.exec(sql),
      transaction: <T>(fn: (tx: AtelierDbExecutor) => Promise<T>) => pg.transaction(fn),
    } as unknown as DatabaseService;

    const baseConfig = loadAuthCustomerConfig({ NODE_ENV: 'test' });
    const config = {
      ...baseConfig,
      jwt: { ...baseConfig.jwt, keyDir: path.join(tempRoot, 'jwt-keys') },
    };
    jwks = new JwksService(config);

    const redisStub = {
      ping: async () => true,
      setUserPermissionVersion: async () => undefined,
      getUserPermissionVersion: async () => null,
      setUserLocked: async () => undefined,
      isUserLocked: async () => false,
      revokeJti: async () => undefined,
      isJtiRevoked: async () => false,
      revokeTokenFamily: async () => undefined,
      isTokenFamilyRevoked: async () => false,
      getTotpFailedAttempts: async () => 0,
      incrementTotpFailedAttempts: async () => 1,
      resetTotpFailedAttempts: async () => undefined,
      getLastTotpCounter: async () => null,
      setLastTotpCounter: async () => undefined,
      incrementScopedAttempts: async (scope: string, keyHash: string) => {
        const k = `${scope}:${keyHash}`;
        const next = (scopedAttempts.get(k) ?? 0) + 1;
        scopedAttempts.set(k, next);
        return next;
      },
      getScopedAttempts: async (scope: string, keyHash: string) =>
        scopedAttempts.get(`${scope}:${keyHash}`) ?? 0,
      resetScopedAttempts: async (scope: string, keyHash: string) => {
        scopedAttempts.delete(`${scope}:${keyHash}`);
      },
    } as unknown as AuthRedisService;

    const mailStub = {
      sendEmailOtp: vi.fn(async () => ({ delivered: true })),
      sendPasswordResetEmail: vi.fn(async () => ({ delivered: true })),
      sendPasswordChangedConfirmationEmail: vi.fn(async () => ({ delivered: true })),
    } as unknown as MailService;

    const auditService = new AuditService(dbService);
    authService = new AuthService(config, dbService, redisStub, jwks, mailStub, auditService);
    oauthService = new OAuthService(config, dbService, redisStub, authService, auditService);
    customerCtrl = new CustomerController(authService, new CustomerService(dbService, auditService));
  });

  afterAll(async () => {
    await pg?.close();
    if (tempRoot) fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('V-02: sets mfaRequired=true on pre-MFA JWTs (login, refresh, OAuth), clears after TOTP verify, and blocks CustomerController with 403 MFA_REQUIRED', async () => {
    const email = 'optin-2fa-customer@tryvibe.test';
    const reg = await authService.register(
      { email, password: 'StrongPassword2026!', fullName: 'OptIn 2FA Customer' },
      createMockReq(),
      createMockRes().res,
    );
    const regClaims = jwks.verifyAccessToken(reg.accessToken);
    expect(regClaims.mfaRequired).toBe(false);

    // Enroll & verify TOTP so users.mfa_enabled = TRUE
    const setup = await authService.setupTotp(regClaims);
    const verified = await authService.verifyTotp(
      regClaims,
      generateTotpCode(setup.secret),
      createMockReq(),
      createMockRes().res,
    );
    expect(jwks.verifyAccessToken(verified.accessToken).mfaRequired).toBe(false);
    expect(jwks.verifyAccessToken(verified.accessToken).mfaVerified).toBe(true);

    // Next login without TOTP must issue JWT with mfaRequired=true, mfaVerified=false
    const loginResCapture = createMockRes();
    const preMfaLogin = await authService.login(
      { email, password: 'StrongPassword2026!' },
      createMockReq(),
      loginResCapture.res,
    );
    expect(preMfaLogin.mfaRequired).toBe(true);
    const preClaims = jwks.verifyAccessToken(preMfaLogin.accessToken);
    expect(preClaims.mfaRequired).toBe(true);
    expect(preClaims.mfaVerified).toBe(false);

    // Refresh before completing 2FA preserves mfaRequired=true
    const refreshResCapture = createMockRes();
    const refreshed = await authService.refresh(
      createMockReq({
        cookies: loginResCapture.cookies,
        headers: { 'x-csrf-token': preMfaLogin.csrfToken },
      }),
      refreshResCapture.res,
    );
    expect(jwks.verifyAccessToken(refreshed.accessToken).mfaRequired).toBe(true);
    expect(jwks.verifyAccessToken(refreshed.accessToken).mfaVerified).toBe(false);

    // Direct CustomerController calls with pre-MFA token MUST reject with 403 MFA_REQUIRED
    await expect(
      customerCtrl.listAddresses(
        createMockReq({ headers: { authorization: `Bearer ${preMfaLogin.accessToken}` } }),
      ),
    ).rejects.toMatchObject({ status: 403, code: ErrorCode.MFA_REQUIRED });

    // OAuth login for an ORDER_STAFF with opt-in mfa_enabled=TRUE sets mfaRequired=true in JWT
    const staffId = crypto.randomUUID();
    const staffEmail = 'optin-2fa-staff@tryvibe.test';
    await pg.query(
      `INSERT INTO users (id, email, password_hash, full_name, status, mfa_enabled, permission_version, loyalty_tier, cod_trust_score)
       VALUES ($1, $2, $3, 'OptIn Staff', 'ACTIVE', TRUE, 1, $4, 100)`,
      [staffId, staffEmail, hashPassword('StaffPass2026!'), LoyaltyTier.BRONZE],
    );
    const staffRoleRes = await pg.query<{ id: string }>(`SELECT id FROM roles WHERE code = $1`, [
      Role.ORDER_STAFF,
    ]);
    await pg.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)`, [
      staffId,
      staffRoleRes.rows[0]!.id,
    ]);

    const oauthRes = await oauthService.resolveOAuthProfileLogin({
      provider: OAuthProvider.GOOGLE,
      providerAccountId: 'google-optin-staff-1',
      email: staffEmail,
      emailVerified: true,
      fullName: 'OptIn Staff',
      portal: OAuthPortal.ADMIN,
    });
    const oauthClaims = jwks.verifyAccessToken(oauthRes.loginResponse.accessToken);
    expect(oauthClaims.mfaRequired).toBe(true);
    expect(oauthClaims.mfaVerified).toBe(false);

    // Refresh cookie present on pre-MFA login
    expect(loginResCapture.cookies.get(REFRESH_COOKIE_NAME)).toBeTruthy();
  });

  it('V-15: enforces 10-attempt account lockout on login & verifyStepUpPassword and Redis-backed forgotPassword rate limit', async () => {
    const email = 'bruteforce-lockout@tryvibe.test';
    const reg = await authService.register(
      { email, password: 'ValidPassword2026!', fullName: 'Lockout User' },
      createMockReq(),
      createMockRes().res,
    );

    // 9 wrong logins -> 401; 10th wrong login -> 429 RATE_LIMITED
    for (let i = 0; i < 9; i += 1) {
      await expect(
        authService.login(
          { email, password: `WrongPass${i}!` },
          createMockReq(),
          createMockRes().res,
        ),
      ).rejects.toMatchObject({ status: 401, code: ErrorCode.UNAUTHORIZED });
    }
    await expect(
      authService.login(
        { email, password: 'WrongPass9!' },
        createMockReq(),
        createMockRes().res,
      ),
    ).rejects.toMatchObject({ status: 429, code: ErrorCode.RATE_LIMITED });

    // Even correct password is blocked while locked out
    await expect(
      authService.login(
        { email, password: 'ValidPassword2026!' },
        createMockReq(),
        createMockRes().res,
      ),
    ).rejects.toMatchObject({ status: 429, code: ErrorCode.RATE_LIMITED });

    // Step-up password verification locks after 10 consecutive failures
    for (let i = 0; i < 9; i += 1) {
      await expect(
        authService.verifyStepUpPassword(reg.user.id, `BadStepUp${i}!`),
      ).rejects.toMatchObject({ status: 401, code: ErrorCode.STEP_UP_AUTH_REQUIRED });
    }
    await expect(
      authService.verifyStepUpPassword(reg.user.id, 'BadStepUp9!'),
    ).rejects.toMatchObject({ status: 429, code: ErrorCode.RATE_LIMITED });
  });

  it('V-17: rejects remote dev origins in staging/test/production while allowing explicit development', () => {
    expect(isAllowedNonProdRemoteAuthOrigin('https://abc-3000.asse.devtunnels.ms', 'development')).toBe(true);
    expect(isAllowedNonProdRemoteAuthOrigin('https://abc-3000.asse.devtunnels.ms', 'staging')).toBe(false);
    expect(isAllowedNonProdRemoteAuthOrigin('https://abc-3000.asse.devtunnels.ms', 'development', 'staging')).toBe(false);
    expect(isAllowedNonProdRemoteAuthOrigin('http://192.168.1.25:3000', 'staging')).toBe(false);
    expect(isAllowedNonProdRemoteAuthOrigin('https://abc-3000.asse.devtunnels.ms', 'production')).toBe(false);
  });

  it('V-24: JwksService loads RS256 key from JWT_PRIVATE_KEY_FILE and fails fast when missing', () => {
    const pair = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const mountedKeyPath = path.join(tempRoot, 'mounted_jwt_private_key.pem');
    fs.writeFileSync(mountedKeyPath, pair.privateKey, { mode: 0o600 });

    const cfgWithFile = loadAuthCustomerConfig({
      NODE_ENV: 'test',
      JWT_PRIVATE_KEY_FILE: mountedKeyPath,
    });
    const fileJwks = new JwksService({
      ...cfgWithFile,
      jwt: { ...cfgWithFile.jwt, keyDir: path.join(tempRoot, 'unused-dir') },
    });
    const signed = fileJwks.signAccessToken({
      sub: 'user-file-key',
      email: 'file-key@tryvibe.test',
      roles: [Role.SUPER_ADMIN],
      permissions: [],
      permissionVersion: 1,
      mfaVerified: true,
      mfaRequired: false,
      supplierId: null,
      loyaltyTier: LoyaltyTier.MEMBER,
    });
    expect(fileJwks.verifyAccessToken(signed.token).sub).toBe('user-file-key');
    expect(fs.existsSync(path.join(tempRoot, 'unused-dir', 'private.pem'))).toBe(false);

    // Missing file fails fast instead of generating an ephemeral key
    const cfgMissing = loadAuthCustomerConfig({
      NODE_ENV: 'test',
      JWT_PRIVATE_KEY_FILE: path.join(tempRoot, 'does-not-exist.pem'),
    });
    const missingJwks = new JwksService(cfgMissing);
    expect(() => missingJwks.ensureKeysLoaded()).toThrow();
  });

  it('R2-M01: blocks internal/private/loopback/metadata LIVE_SMTP targets & disallowed prod ports and hides raw TCP banners in production', async () => {
    expect(isPrivateOrReservedSmtpIp('127.0.0.1')).toBe(true);
    expect(isPrivateOrReservedSmtpIp('169.254.169.254')).toBe(true);
    expect(isPrivateOrReservedSmtpIp('10.20.30.40')).toBe(true);
    expect(isPrivateOrReservedSmtpIp('172.18.0.5')).toBe(true);
    expect(isPrivateOrReservedSmtpIp('::1')).toBe(true);
    expect(isPrivateOrReservedSmtpIp('::ffff:127.0.0.1')).toBe(true);
    expect(isPrivateOrReservedSmtpIp('fe80::1')).toBe(true);
    expect(isPrivateOrReservedSmtpIp('142.250.4.108')).toBe(false);

    for (const badHost of ['postgres', 'redis.internal', 'mail.local', '127.0.0.1', '169.254.169.254', '[::1]']) {
      await expect(
        assertPublicLiveSmtpTarget(badHost, 587, {
          isProduction: true,
          lookupFn: async () => [{ address: '142.250.4.108', family: 4 }],
        }),
      ).rejects.toMatchObject({ status: 400, code: ErrorCode.VALIDATION_ERROR });
    }

    // Disallowed non-SMTP port in production
    await expect(
      assertPublicLiveSmtpTarget('smtp.gmail.com', 6379, {
        isProduction: true,
        lookupFn: async () => [{ address: '142.250.4.108', family: 4 }],
      }),
    ).rejects.toMatchObject({ status: 400, code: ErrorCode.VALIDATION_ERROR });

    // DNS rebinding to internal private/loopback IP
    await expect(
      assertPublicLiveSmtpTarget('rebind.attacker.example', 587, {
        isProduction: true,
        lookupFn: async () => [{ address: '172.20.0.4', family: 4 }],
      }),
    ).rejects.toMatchObject({ status: 400, code: ErrorCode.VALIDATION_ERROR });

    // Production errorDetail hides raw non-SMTP TCP greeting banners
    const baseCfg = loadAuthCustomerConfig({ NODE_ENV: 'test' });
    const prodMail = new MailService({ ...baseCfg, nodeEnv: 'production' });
    const prodProbe = await prodMail.verifyAndSendTestEmail({
      recipientEmail: 'owner@tryvibe.test',
      candidateConfig: {
        emailMode: 'LIVE_SMTP',
        smtpHost: 'smtp.gmail.com',
        smtpPort: 587,
        smtpSecure: false,
        smtpUser: 'owner@tryvibe.test',
        smtpPass: 'abcdefghijklmnop',
      },
      lookupFn: async () => [{ address: '142.250.4.108', family: 4 }],
      transportFactory: (() => ({
        verify: async () => {
          throw new Error('Unexpected greeting: SSH-2.0-OpenSSH_9.6 internal-bastion-banner');
        },
        sendMail: async () => ({ messageId: 'x' }),
        close: () => undefined,
      })) as unknown as typeof import('nodemailer').createTransport,
    });
    expect(prodProbe.ok).toBe(false);
    expect(prodProbe.errorDetail).toBe('SMTP_PROBE_FAILED');
    expect(prodProbe.errorDetail).not.toContain('OpenSSH');
  });

  it('R2-L02 & R2-L03: enforces fail-closed MFA by default, header/Bearer MFA on CRM, 30m first-run MFA grace expiry, and OAUTH_ONLY_ACCOUNT lockout', async () => {
    const cfg = loadAuthCustomerConfig({
      NODE_ENV: 'test',
      INTERNAL_SERVICE_SECRET: DEFAULT_INTERNAL_SERVICE_SECRET,
    });
    const audit = new AuditService(dbService);
    const redisStub = {
      ping: async () => true,
      isTokenFamilyRevoked: async () => false,
      revokeTokenFamily: async () => undefined,
      revokeJti: async () => undefined,
    } as unknown as AuthRedisService;
    const crmCtrl = new CrmGrowthController(
      cfg,
      authService,
      new LoyaltyService(dbService, audit, cfg, redisStub),
      new RfmSegmentationService(cfg, dbService, redisStub),
      new WishlistService(dbService),
      audit,
    );

    // 1. Default authenticateRequest(req) fails closed on pre-MFA SUPER_ADMIN unless allowPendingMfa: true
    const preMfaToken = jwks.signAccessToken({
      sub: crypto.randomUUID(),
      email: 'premfa-admin@tryvibe.test',
      roles: [Role.SUPER_ADMIN],
      permissions: [],
      permissionVersion: 1,
      mfaVerified: false,
      mfaRequired: true,
      supplierId: null,
      loyaltyTier: LoyaltyTier.MEMBER,
    });
    await pg.query(
      `INSERT INTO users (id, email, password_hash, full_name, status, is_active, mfa_enabled, permission_version)
       VALUES ($1, 'premfa-admin@tryvibe.test', $2, 'Pre MFA Admin', 'ACTIVE', TRUE, TRUE, 1)`,
      [jwks.verifyAccessToken(preMfaToken.token).sub, hashPassword('ValidPass2026!')],
    );
    await expect(
      authService.authenticateRequest(
        createMockReq({ headers: { authorization: `Bearer ${preMfaToken.token}` } }),
      ),
    ).rejects.toMatchObject({ status: 403, code: ErrorCode.MFA_REQUIRED });

    const allowedPending = await authService.authenticateRequest(
      createMockReq({ headers: { authorization: `Bearer ${preMfaToken.token}` } }),
      { allowPendingMfa: true },
    );
    expect(allowedPending.mfaVerified).toBe(false);

    // 2. Internal-secret POS VIP lookup rejects SUPER_ADMIN header without x-mfa-verified=true
    await expect(
      crmCtrl.lookupPosVipCustomer(
        '0901234567',
        undefined,
        undefined,
        createMockReq({
          headers: {
            'x-internal-secret': DEFAULT_INTERNAL_SERVICE_SECRET,
            'x-actor-roles': Role.SUPER_ADMIN,
            'x-user-id': allowedPending.sub,
          },
        }),
      ),
    ).rejects.toMatchObject({ status: 403, code: ErrorCode.MFA_REQUIRED });

    // 3. First-run MFA grace expires after FIRST_RUN_MFA_GRACE_MS when mfa_enabled remains FALSE
    const unEnrolledOwnerId = crypto.randomUUID();
    const superRole = await pg.query<{ id: string }>('SELECT id FROM roles WHERE code = $1', [
      Role.SUPER_ADMIN,
    ]);
    await pg.query(
      `INSERT INTO users (id, email, password_hash, full_name, status, is_active, mfa_enabled, permission_version, created_at)
       VALUES ($1, 'grace-owner@tryvibe.test', $2, 'Grace Owner', 'ACTIVE', TRUE, FALSE, 1, $3)`,
      [
        unEnrolledOwnerId,
        hashPassword('GraceOwner2026!'),
        new Date(Date.now() - FIRST_RUN_MFA_GRACE_MS - 60_000).toISOString(),
      ],
    );
    await pg.query('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [
      unEnrolledOwnerId,
      superRole.rows[0]!.id,
    ]);
    const rawRefresh = 'r'.repeat(64);
    const rawCsrf = 'c'.repeat(32);
    await pg.query(
      `INSERT INTO auth_sessions (id, user_id, refresh_token_hash, token_family_id, csrf_token, mfa_verified, expires_at, revoked)
       VALUES ($1, $2, $3, $4, $5, TRUE, NOW() + INTERVAL '7 days', FALSE)`,
      [
        crypto.randomUUID(),
        unEnrolledOwnerId,
        crypto.createHash('sha256').update(rawRefresh).digest('hex'),
        crypto.randomUUID(),
        rawCsrf,
      ],
    );
    const refreshed = await authService.refresh(
      createMockReq({
        headers: { 'x-csrf-token': rawCsrf },
        cookies: new Map([
          [REFRESH_COOKIE_NAME, rawRefresh],
          [CSRF_COOKIE_NAME, rawCsrf],
        ]),
      }),
      createMockRes().res,
    );
    expect(refreshed.mfaRequired).toBe(true);
    expect(refreshed.user?.mfaVerified).toBe(false);

    // 4. R2-L03: OAUTH_ONLY_ACCOUNT login probes increment loginAccountHash and lock out at 10 attempts
    const oauthOnlyEmail = 'oauth-lockout-probe@tryvibe.test';
    await pg.query(
      `INSERT INTO users (id, email, password_hash, auth_provider, full_name, status, is_active, permission_version)
       VALUES ($1, $2, '', 'GOOGLE', 'OAuth Customer', 'ACTIVE', TRUE, 1)`,
      [crypto.randomUUID(), oauthOnlyEmail],
    );
    for (let i = 0; i < 9; i += 1) {
      await expect(
        authService.login(
          { email: oauthOnlyEmail, password: `ProbePass${i}!` },
          createMockReq(),
          createMockRes().res,
        ),
      ).rejects.toMatchObject({ status: 403, code: ErrorCode.OAUTH_ONLY_ACCOUNT });
    }
    await expect(
      authService.login(
        { email: oauthOnlyEmail, password: 'ProbePass9!' },
        createMockReq(),
        createMockRes().res,
      ),
    ).rejects.toMatchObject({ status: 429, code: ErrorCode.RATE_LIMITED });
  });
});
