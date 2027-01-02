import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Request, Response } from 'express';
import {
  AuthProvider,
  ErrorCode,
  OAuthPortal,
  OAuthProvider,
  Role,
} from '@atelier/contracts';
import { createIsolatedPgClient, type AtelierDbClient } from '@atelier/db-client';
import { ApiDomainException } from '../src/common/api-exception';
import { loadAuthCustomerConfig, type AuthCustomerConfig } from '../src/config/env';
import { JwksService } from '../src/crypto/jwks.service';
import {
  PARTNER_EMAIL,
  seedAuthDatabase,
  SEED_PASSWORD_PLAIN,
  SUPER_ADMIN_EMAIL,
} from './fixtures/seed';
import type { DatabaseService } from '../src/infra/database.service';
import type { MailService } from '../src/infra/mail.service';
import type { AuthRedisService } from '../src/infra/redis.service';
import { AuditService } from '../src/services/audit.service';
import {
  AuthService,
  CSRF_COOKIE_NAME,
  isAllowedNonProdRemoteAuthOrigin,
  REFRESH_COOKIE_NAME,
} from '../src/services/auth.service';
import {
  OAUTH_STATE_COOKIE_NAME,
  OAuthService,
  sanitizeOAuthReturnTo,
} from '../src/services/oauth.service';

class InMemoryRedisStub {
  private readonly permVersions = new Map<string, number>();
  private readonly lockedUsers = new Set<string>();
  private readonly revokedJtis = new Set<string>();
  private readonly revokedFamilies = new Set<string>();
  private readonly states = new Map<string, string>();
  private readonly tickets = new Map<string, string>();
  private readonly passwordResets = new Map<string, string>();
  private readonly passwordResetAttempts = new Map<string, number>();
  private readonly emailOtps = new Map<string, string>();
  private readonly emailOtpAttempts = new Map<string, number>();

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
  async setOAuthState(state: string, payloadJson: string): Promise<void> {
    this.states.set(state, payloadJson);
  }
  async consumeOAuthState(state: string): Promise<string | null> {
    const val = this.states.get(state) ?? null;
    this.states.delete(state);
    return val;
  }
  async setOAuthTicket(ticket: string, payloadJson: string): Promise<void> {
    this.tickets.set(ticket, payloadJson);
  }
  async consumeOAuthTicket(ticket: string): Promise<string | null> {
    const val = this.tickets.get(ticket) ?? null;
    this.tickets.delete(ticket);
    return val;
  }
  async setPasswordResetKey(k: string, v: string): Promise<void> {
    this.passwordResets.set(k, v);
  }
  async getPasswordResetKey(k: string): Promise<string | null> {
    return this.passwordResets.get(k) ?? null;
  }
  async deletePasswordResetKey(k: string): Promise<void> {
    this.passwordResets.delete(k);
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
}

function createMockReq(overrides: Partial<Request> = {}): Request {
  return {
    headers: {
      'user-agent': 'oauth-policy-test/1.0',
      'x-forwarded-for': '127.0.0.1',
      origin: 'http://localhost:3000',
    },
    ip: '127.0.0.1',
    secure: false,
    cookies: {},
    ...overrides,
  } as unknown as Request;
}

interface CapturedCookie {
  name: string;
  value: string;
  options: Record<string, unknown>;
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
      clearedCookies.push({ name, value: '', options });
      return res;
    },
  } as unknown as Response;
  return { res, cookies, clearedCookies };
}

async function expectApiError(
  fn: () => Promise<unknown>,
  expectedStatus: number,
  expectedCode: string,
): Promise<ApiDomainException> {
  try {
    await fn();
  } catch (err) {
    assert.ok(
      err instanceof ApiDomainException,
      `Expected ApiDomainException (${expectedCode}), got: ${String(err)}`,
    );
    assert.equal(
      err.getStatus(),
      expectedStatus,
      `Expected HTTP ${expectedStatus} for ${expectedCode}, got ${err.getStatus()} (${err.code}: ${err.message})`,
    );
    assert.equal(
      err.code,
      expectedCode,
      `Expected code ${expectedCode}, got ${err.code} (${err.message})`,
    );
    return err;
  }
  assert.fail(`Expected ApiDomainException ${expectedCode} (HTTP ${expectedStatus}), but resolved!`);
}

async function run(): Promise<void> {
  process.env.NODE_ENV = 'test';
  const repoRoot = path.resolve(__dirname, '../../..');
  const tempRoot = path.join(repoRoot, '.project-data', `oauth-policy-test-${Date.now()}`);
  fs.mkdirSync(tempRoot, { recursive: true });

  let pgClient: AtelierDbClient | null = null;

  try {
    const baseConfig = loadAuthCustomerConfig();
    const testConfig: AuthCustomerConfig = {
      ...baseConfig,
      jwt: {
        ...baseConfig.jwt,
        keyDir: path.join(tempRoot, 'jwt-keys'),
      },
      oauth: {
        google: {
          clientId: 'test-google-client-id.apps.googleusercontent.com',
          clientSecret: 'TEST_GOOGLE_SECRET_VALUE_DO_NOT_LEAK',
          callbackUrl: 'http://localhost:4000/api/v1/auth/oauth/google/callback',
          enabled: true,
        },
        github: {
          clientId: '',
          clientSecret: '',
          callbackUrl: 'http://localhost:4000/api/v1/auth/oauth/github/callback',
          enabled: false,
        },
        adminExceptionEmails: [SUPER_ADMIN_EMAIL.toLowerCase()],
        storefrontRedirectBase: 'http://localhost:3000',
        adminRedirectBase: 'http://localhost:3001',
      },
    };

    pgClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://127.0.0.1:5432/oauth_policy_test',
      dbName: 'oauth_policy_test',
      dataDirRoot: tempRoot,
      forcePglite: true,
    });

    // 1. Verify schema.sql is idempotent (run TWICE!) and seed runs cleanly
    const schemaSql = fs.readFileSync(
      path.resolve(__dirname, '../src/db/schema.sql'),
      'utf8',
    );
    await pgClient.exec(schemaSql);
    await pgClient.exec(schemaSql);
    const seedSummary = await seedAuthDatabase(pgClient);
    assert.ok(seedSummary.seededUsersCount >= 2, 'Expected real admin & partner users to be seeded');

    const dbShim = {
      query: pgClient.query.bind(pgClient),
      exec: pgClient.exec.bind(pgClient),
      transaction: pgClient.transaction.bind(pgClient),
    } as unknown as DatabaseService;

    const redisStub = new InMemoryRedisStub();
    const jwks = new JwksService(testConfig);
    jwks.onModuleInit();
    const mailStub = {
      sendPasswordResetEmail: async () => undefined,
      sendEmailOtp: async () => undefined,
    } as unknown as MailService;

    const auditService = new AuditService(dbShim);
    const authService = new AuthService(
      testConfig,
      dbShim,
      redisStub as unknown as AuthRedisService,
      jwks,
      mailStub,
      auditService,
    );
    const oauthService = new OAuthService(
      testConfig,
      dbShim,
      redisStub as unknown as AuthRedisService,
      authService,
      auditService,
    );

    // -------------------------------------------------------------------------
    // TEST 0: Providers status, zero secret leak, redirect generation & state
    // -------------------------------------------------------------------------
    const providersStatus = oauthService.getProvidersStatus();
    assert.equal(providersStatus.google.enabled, true);
    assert.equal(providersStatus.github.enabled, false);
    assert.equal(providersStatus.adminExceptionConfigured, true);
    const serializedStatus = JSON.stringify(providersStatus);
    assert.ok(
      !serializedStatus.includes('TEST_GOOGLE_SECRET_VALUE_DO_NOT_LEAK'),
      'Client secret must NEVER appear in providers status',
    );
    assert.ok(
      !serializedStatus.includes('test-google-client-id'),
      'Client ID should not appear in providers status',
    );

    // Sanitize open redirects
    assert.equal(sanitizeOAuthReturnTo('//evil.com/steal', OAuthPortal.STOREFRONT), '/tai-khoan');
    assert.equal(sanitizeOAuthReturnTo('https://evil.com', OAuthPortal.STOREFRONT), '/tai-khoan');
    assert.equal(sanitizeOAuthReturnTo('/gio-hang', OAuthPortal.STOREFRONT), '/gio-hang');

    // Start Google OAuth without origin (backward compatibility: uses configured callbackUrl)
    const oauthStartMock = createMockRes();
    const googleStart = await oauthService.startOAuth({
      providerRaw: 'google',
      portalRaw: 'storefront',
      returnToRaw: '/tai-khoan',
      req: createMockReq({ headers: { 'user-agent': 'oauth-policy-test/1.0' } }),
      res: oauthStartMock.res,
    });
    const googleUrl = new URL(googleStart.redirectUrl);
    assert.equal(googleUrl.origin, 'https://accounts.google.com');
    assert.equal(googleUrl.pathname, '/o/oauth2/v2/auth');
    assert.equal(googleUrl.searchParams.get('client_id'), testConfig.oauth.google.clientId);
    assert.equal(googleUrl.searchParams.get('redirect_uri'), testConfig.oauth.google.callbackUrl);
    assert.equal(googleUrl.searchParams.get('scope'), 'openid email profile');
    assert.equal(googleUrl.searchParams.get('prompt'), 'select_account');
    assert.equal(googleUrl.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(
      (googleUrl.searchParams.get('code_challenge')?.length ?? 0) >= 43,
      'Expected PKCE S256 code_challenge',
    );
    const stateCookie = oauthStartMock.cookies.find((c) => c.name === OAUTH_STATE_COOKIE_NAME);
    assert.ok(
      stateCookie && stateCookie.options.httpOnly === true && stateCookie.options.sameSite === 'lax',
      'Expected HttpOnly SameSite=Lax browser-bound OAuth state cookie',
    );
    const generatedState = googleUrl.searchParams.get('state');
    assert.ok(generatedState && generatedState.length >= 32, 'Expected random CSRF state');

    // Cancelled callback consumes state once, replay fails with OAUTH_STATE_INVALID
    const cancelRes = await oauthService.handleOAuthCallback({
      providerRaw: 'google',
      state: generatedState,
      error: 'access_denied',
      req: createMockReq({ cookies: { [OAUTH_STATE_COOKIE_NAME]: stateCookie.value } }),
    });
    const cancelUrl = new URL(cancelRes.redirectUrl);
    assert.equal(cancelUrl.pathname, '/dang-nhap');
    assert.equal(cancelUrl.searchParams.get('oauthErrorCode'), ErrorCode.OAUTH_CANCELLED);

    const replayStateRes = await oauthService.handleOAuthCallback({
      providerRaw: 'google',
      state: generatedState,
      code: 'fake-code',
      req: createMockReq({ cookies: { [OAUTH_STATE_COOKIE_NAME]: stateCookie.value } }),
    });
    const replayStateUrl = new URL(replayStateRes.redirectUrl);
    assert.equal(replayStateUrl.searchParams.get('oauthErrorCode'), ErrorCode.OAUTH_STATE_INVALID);

    // Missing browser-bound OAuth state cookie fails with OAUTH_STATE_INVALID (Login CSRF blocked)
    const csrfStartMock = createMockRes();
    const csrfStart = await oauthService.startOAuth({
      providerRaw: 'google',
      portalRaw: 'storefront',
      req: createMockReq(),
      res: csrfStartMock.res,
    });
    const csrfState = new URL(csrfStart.redirectUrl).searchParams.get('state')!;
    const missingCookieRes = await oauthService.handleOAuthCallback({
      providerRaw: 'google',
      state: csrfState,
      code: 'fake-code',
      req: createMockReq({ cookies: {} }),
    });
    assert.equal(
      new URL(missingCookieRes.redirectUrl).searchParams.get('oauthErrorCode'),
      ErrorCode.OAUTH_STATE_INVALID,
    );

    // Unconfigured GitHub redirects cleanly with OAUTH_NOT_CONFIGURED
    const githubStart = await oauthService.startOAuth({
      providerRaw: 'github',
      portalRaw: 'storefront',
    });
    const githubStartUrl = new URL(githubStart.redirectUrl);
    assert.equal(githubStartUrl.pathname, '/dang-nhap');
    assert.equal(githubStartUrl.searchParams.get('oauthErrorCode'), ErrorCode.OAUTH_NOT_CONFIGURED);

    console.log('PASS [0] Providers status, secret hygiene, CSRF state & unconfigured GitHub redirect');

    // -------------------------------------------------------------------------
    // TEST 1: Brand-new Google user on Storefront -> creates OAuth-only CUSTOMER
    // -------------------------------------------------------------------------
    const newGoogleEmail = 'google-fresh-customer@example.com';
    const googleRegResult = await oauthService.resolveOAuthProfileLogin({
      provider: OAuthProvider.GOOGLE,
      providerAccountId: 'google-sub-10001',
      email: newGoogleEmail,
      emailVerified: true,
      fullName: 'Lê Minh Anh Google',
      avatarUrl: 'https://lh3.googleusercontent.com/avatar-1',
      portal: OAuthPortal.STOREFRONT,
      ipAddress: '127.0.0.1',
      userAgent: 'policy-test',
    });
    assert.equal(googleRegResult.outcome, 'OAUTH_REGISTER');
    assert.equal(googleRegResult.loginResponse.mfaRequired, false);
    assert.equal(googleRegResult.loginResponse.user.email, newGoogleEmail);
    assert.equal(googleRegResult.loginResponse.user.authProvider, AuthProvider.GOOGLE);
    assert.deepEqual(googleRegResult.loginResponse.user.roles, [Role.CUSTOMER]);

    const dbNewUser = await pgClient.query<{ auth_provider: string; password_hash: string }>(
      'SELECT auth_provider, password_hash FROM users WHERE email = $1',
      [newGoogleEmail],
    );
    assert.equal(dbNewUser.rows[0]?.auth_provider, AuthProvider.GOOGLE);
    assert.ok(dbNewUser.rows[0]?.password_hash.startsWith('__OAUTH_ONLY__'));

    // Returning Google login succeeds
    const googleRelogin = await oauthService.resolveOAuthProfileLogin({
      provider: OAuthProvider.GOOGLE,
      providerAccountId: 'google-sub-10001',
      email: newGoogleEmail,
      emailVerified: true,
      fullName: 'Lê Minh Anh Google',
      avatarUrl: 'https://lh3.googleusercontent.com/avatar-1',
      portal: OAuthPortal.STOREFRONT,
    });
    assert.equal(googleRelogin.outcome, 'OAUTH_LOGIN');
    assert.equal(googleRelogin.loginResponse.user.authProvider, AuthProvider.GOOGLE);

    // Cross-provider GitHub login for the Google-created email is BLOCKED
    await expectApiError(
      () =>
        oauthService.resolveOAuthProfileLogin({
          provider: OAuthProvider.GITHUB,
          providerAccountId: 'gh-9991',
          email: newGoogleEmail,
          emailVerified: true,
          fullName: 'Lê Minh Anh GitHub',
          portal: OAuthPortal.STOREFRONT,
        }),
      409,
      ErrorCode.OAUTH_PROVIDER_MISMATCH,
    );

    console.log('PASS [1] New Google customer auto-created, repeat login works, GitHub cross-login blocked');

    // -------------------------------------------------------------------------
    // TEST 2: Google customer BLOCKED from password /register (409 EMAIL_BOUND_TO_OAUTH)
    // -------------------------------------------------------------------------
    const regMock = createMockRes();
    const regErr = await expectApiError(
      () =>
        authService.register(
          {
            email: newGoogleEmail,
            password: 'StrongPassword123!',
            fullName: 'Duplicate Attempt',
          },
          createMockReq(),
          regMock.res,
        ),
      409,
      ErrorCode.EMAIL_BOUND_TO_OAUTH,
    );
    assert.ok(regErr.message.includes('Google/GitHub'));

    console.log('PASS [2] Google customer blocked from /register with 409 EMAIL_BOUND_TO_OAUTH');

    // -------------------------------------------------------------------------
    // TEST 3: Google customer BLOCKED from password /login, /forgot-password, /change-password
    // -------------------------------------------------------------------------
    const loginMock = createMockRes();
    await expectApiError(
      () =>
        authService.login(
          { email: newGoogleEmail, password: 'AnyPassword123!' },
          createMockReq(),
          loginMock.res,
        ),
      403,
      ErrorCode.OAUTH_ONLY_ACCOUNT,
    );

    await expectApiError(
      () => authService.forgotPassword({ email: newGoogleEmail }, createMockReq()),
      403,
      ErrorCode.OAUTH_ONLY_ACCOUNT,
    );

    const googleJwtPayload = jwks.verifyAccessToken(googleRegResult.loginResponse.accessToken);
    const changePwdMock = createMockRes();
    await expectApiError(
      () =>
        authService.changePassword(
          googleJwtPayload,
          { currentPassword: 'OldPassword123!', newPassword: 'NewPassword456!' },
          createMockReq(),
          changePwdMock.res,
        ),
      403,
      ErrorCode.OAUTH_ONLY_ACCOUNT,
    );

    console.log('PASS [3] Google customer blocked from /login, /forgot-password, /change-password (403 OAUTH_ONLY_ACCOUNT)');

    // -------------------------------------------------------------------------
    // TEST 4: Existing LOCAL website accounts BLOCKED from Google & GitHub quick-login
    // -------------------------------------------------------------------------
    const localConflictErr = await expectApiError(
      () =>
        oauthService.resolveOAuthProfileLogin({
          provider: OAuthProvider.GOOGLE,
          providerAccountId: 'google-sub-local-conflict',
          email: PARTNER_EMAIL,
          emailVerified: true,
          fullName: 'Local Partner',
          portal: OAuthPortal.STOREFRONT,
        }),
      409,
      ErrorCode.OAUTH_LOCAL_ACCOUNT_CONFLICT,
    );
    assert.ok(localConflictErr.message.includes('Email & Mật khẩu'));

    await expectApiError(
      () =>
        oauthService.resolveOAuthProfileLogin({
          provider: OAuthProvider.GITHUB,
          providerAccountId: 'gh-local-partner',
          email: PARTNER_EMAIL,
          emailVerified: true,
          fullName: 'Local Partner',
          portal: OAuthPortal.ADMIN,
        }),
      409,
      ErrorCode.OAUTH_LOCAL_ACCOUNT_CONFLICT,
    );

    // Newly registered local user also blocked from Google quick-login
    const freshLocalEmail = 'local-registered@example.com';
    await authService.register(
      {
        email: freshLocalEmail,
        password: 'LocalUser2026!',
        fullName: 'Local Registered User',
      },
      createMockReq(),
      createMockRes().res,
    );
    await expectApiError(
      () =>
        oauthService.resolveOAuthProfileLogin({
          provider: OAuthProvider.GOOGLE,
          providerAccountId: 'google-sub-fresh-local',
          email: freshLocalEmail,
          emailVerified: true,
          fullName: 'Local Registered User',
          portal: OAuthPortal.STOREFRONT,
        }),
      409,
      ErrorCode.OAUTH_LOCAL_ACCOUNT_CONFLICT,
    );

    console.log('PASS [4] Existing & newly registered LOCAL accounts blocked from Google/GitHub (409 OAUTH_LOCAL_ACCOUNT_CONFLICT)');

    // -------------------------------------------------------------------------
    // TEST 5: Admin Exception (lebao01121@gmail.com) + Internal ADMIN_PORTAL_ROLES Staff via Google
    // Mandatory 2FA enforced across ALL environments (SUPER_ADMIN / WAREHOUSE_MANAGER -> mfaRequired=true, mfaVerified=false)
    // -------------------------------------------------------------------------
    const adminOAuthResult = await oauthService.resolveOAuthProfileLogin({
      provider: OAuthProvider.GOOGLE,
      providerAccountId: 'google-sub-super-admin',
      email: SUPER_ADMIN_EMAIL,
      emailVerified: true,
      fullName: 'Le Bao Admin',
      avatarUrl: 'https://lh3.googleusercontent.com/admin-avatar',
      portal: OAuthPortal.ADMIN,
      ipAddress: '127.0.0.1',
      userAgent: 'policy-test-admin',
    });

    assert.equal(adminOAuthResult.outcome, 'ADMIN_EXCEPTION_LOGIN');
    assert.equal(adminOAuthResult.loginResponse.mfaRequired, true);
    assert.equal(adminOAuthResult.loginResponse.user.mfaVerified, false);
    assert.ok(adminOAuthResult.loginResponse.user.roles.includes(Role.SUPER_ADMIN));
    assert.equal(adminOAuthResult.loginResponse.user.authProvider, AuthProvider.LOCAL);

    const verifiedAdminJwt = jwks.verifyAccessToken(adminOAuthResult.loginResponse.accessToken);
    assert.equal(verifiedAdminJwt.mfaVerified, false);
    assert.ok(verifiedAdminJwt.roles.includes(Role.SUPER_ADMIN));

    // Confirm audit log AUTH_OAUTH_ADMIN_EXCEPTION_LOGIN written
    const auditRes = await pgClient.query<{ action: string }>(
      `SELECT action FROM audit_logs WHERE action = 'AUTH_OAUTH_ADMIN_EXCEPTION_LOGIN'`,
    );
    assert.equal(auditRes.rows.length, 1);

    // Confirm password login STILL works for lebao01121@gmail.com!
    const adminPwdLogin = await authService.login(
      { email: SUPER_ADMIN_EMAIL, password: SEED_PASSWORD_PLAIN },
      createMockReq(),
      createMockRes().res,
    );
    assert.ok(adminPwdLogin.user.roles.includes(Role.SUPER_ADMIN));
    assert.equal(adminPwdLogin.user.authProvider, AuthProvider.LOCAL);

    // Confirm GitHub IS ALSO covered by the Admin Exception for lebao01121@gmail.com (still requiring 2FA!)
    const adminGithubResult = await oauthService.resolveOAuthProfileLogin({
      provider: OAuthProvider.GITHUB,
      providerAccountId: 'gh-admin-lebao',
      email: SUPER_ADMIN_EMAIL,
      emailVerified: true,
      fullName: 'Le Bao GitHub Admin',
      avatarUrl: 'https://avatars.githubusercontent.com/u/10001',
      portal: OAuthPortal.ADMIN,
      ipAddress: '127.0.0.1',
      userAgent: 'policy-test-admin-gh',
    });
    assert.equal(adminGithubResult.outcome, 'ADMIN_EXCEPTION_LOGIN');
    assert.equal(adminGithubResult.loginResponse.mfaRequired, true);
    assert.equal(adminGithubResult.loginResponse.user.mfaVerified, false);
    assert.ok(adminGithubResult.loginResponse.user.roles.includes(Role.SUPER_ADMIN));
    assert.equal(adminGithubResult.loginResponse.user.authProvider, AuthProvider.LOCAL);

    const auditResAfterGh = await pgClient.query<{ action: string }>(
      `SELECT action FROM audit_logs WHERE action = 'AUTH_OAUTH_ADMIN_EXCEPTION_LOGIN'`,
    );
    assert.equal(auditResAfterGh.rows.length, 2);

    console.log('PASS [5] Admin Exception (lebao01121@gmail.com) Google & GitHub quick-login enforce mandatory 2FA (mfaRequired=true, mfaVerified=false) + keep LOCAL password intact');

    // -------------------------------------------------------------------------
    // TEST 6: Non-admin blocked on portal=admin (ZERO rogue account created) + unverified email blocked
    // -------------------------------------------------------------------------
    const rogueEmail = 'rogue-admin-attempt@example.com';
    await expectApiError(
      () =>
        oauthService.resolveOAuthProfileLogin({
          provider: OAuthProvider.GOOGLE,
          providerAccountId: 'google-sub-rogue',
          email: rogueEmail,
          emailVerified: true,
          fullName: 'Rogue User',
          portal: OAuthPortal.ADMIN,
        }),
      403,
      ErrorCode.ADMIN_OAUTH_FORBIDDEN,
    );

    const rogueCount = await pgClient.query<{ cnt: string | number }>(
      'SELECT COUNT(*)::int AS cnt FROM users WHERE email = $1',
      [rogueEmail],
    );
    assert.equal(Number(rogueCount.rows[0]?.cnt ?? 0), 0, 'Admin portal MUST NEVER auto-create a user');

    // Existing Google CUSTOMER blocked from Admin Portal
    await expectApiError(
      () =>
        oauthService.resolveOAuthProfileLogin({
          provider: OAuthProvider.GOOGLE,
          providerAccountId: 'google-sub-10001',
          email: newGoogleEmail,
          emailVerified: true,
          fullName: 'Lê Minh Anh Google',
          portal: OAuthPortal.ADMIN,
        }),
      403,
      ErrorCode.ADMIN_OAUTH_FORBIDDEN,
    );

    // Unverified email blocked
    await expectApiError(
      () =>
        oauthService.resolveOAuthProfileLogin({
          provider: OAuthProvider.GOOGLE,
          providerAccountId: 'google-sub-unverified',
          email: 'unverified@example.com',
          emailVerified: false,
          fullName: 'Unverified',
          portal: OAuthPortal.STOREFRONT,
        }),
      403,
      ErrorCode.OAUTH_EMAIL_UNVERIFIED,
    );

    console.log('PASS [6] Non-admin blocked on portal=admin (zero rogue account) & unverified email blocked');

    // -------------------------------------------------------------------------
    // TEST 7: Single-use oauthTicket exchange + HttpOnly cookie + zero JWT in URL
    // -------------------------------------------------------------------------
    const ticket = await oauthService.createOneTimeTicket(adminOAuthResult);
    const redirectUrl = oauthService.buildPortalTicketRedirectUrl(OAuthPortal.ADMIN, ticket);
    assert.ok(redirectUrl.includes(`oauthTicket=${ticket}`));
    assert.ok(!redirectUrl.includes(adminOAuthResult.loginResponse.accessToken), 'JWT must NEVER be in URL');
    assert.ok(!redirectUrl.includes('eyJ'), 'JWT prefix must NEVER be in URL');

    const exchangeMock = createMockRes();
    const exchanged = await oauthService.exchangeOAuthTicket(
      ticket,
      createMockReq(),
      exchangeMock.res,
    );
    assert.equal(exchanged.accessToken, adminOAuthResult.loginResponse.accessToken);
    assert.equal(exchanged.user.mfaVerified, false);
    assert.equal(exchanged.mfaRequired, true);
    const refreshCookie = exchangeMock.cookies.find((c) => c.name === REFRESH_COOKIE_NAME);
    const csrfCookie = exchangeMock.cookies.find((c) => c.name === CSRF_COOKIE_NAME);
    assert.ok(refreshCookie && refreshCookie.options.httpOnly === true, 'Expected HttpOnly refresh cookie');
    assert.ok(csrfCookie && csrfCookie.value === exchanged.csrfToken, 'Expected CSRF cookie');

    // Replaying same ticket fails atomically!
    await expectApiError(
      () => oauthService.exchangeOAuthTicket(ticket, createMockReq(), createMockRes().res),
      401,
      ErrorCode.OAUTH_TICKET_INVALID,
    );

    console.log('PASS [7] Single-use oauthTicket exchange sets HttpOnly cookie, zero JWT in URL, replay blocked');

    // -------------------------------------------------------------------------
    // TEST 8: Architecture v9.0 (2 Portals :3000 & :3001) — SUPPLIER Hard-Blocked
    // -------------------------------------------------------------------------
    // SUPPLIER account is hard-blocked on local password login (403 FORBIDDEN)
    await expectApiError(
      () =>
        authService.login(
          { email: PARTNER_EMAIL, password: SEED_PASSWORD_PLAIN },
          createMockReq(),
          createMockRes().res,
        ),
      403,
      ErrorCode.FORBIDDEN,
    );

    // SUPPLIER account is hard-blocked on Google & GitHub OAuth2 for portal=partner (403 PARTNER_OAUTH_FORBIDDEN)
    await expectApiError(
      () =>
        oauthService.resolveOAuthProfileLogin({
          provider: OAuthProvider.GOOGLE,
          providerAccountId: 'google-sub-partner-001',
          email: PARTNER_EMAIL,
          emailVerified: true,
          fullName: 'Atelier Silk Partner',
          avatarUrl: 'https://lh3.googleusercontent.com/partner-avatar.png',
          portal: OAuthPortal.PARTNER,
        }),
      403,
      ErrorCode.PARTNER_OAUTH_FORBIDDEN,
    );

    await expectApiError(
      () =>
        oauthService.resolveOAuthProfileLogin({
          provider: OAuthProvider.GITHUB,
          providerAccountId: 'github-partner-001',
          email: PARTNER_EMAIL,
          emailVerified: true,
          fullName: 'Atelier Silk Partner GitHub',
          portal: OAuthPortal.PARTNER,
        }),
      403,
      ErrorCode.PARTNER_OAUTH_FORBIDDEN,
    );

    // SUPER_ADMIN (lebao01121@gmail.com) is BLOCKED on portal=partner (403 PARTNER_OAUTH_FORBIDDEN)
    await expectApiError(
      () =>
        oauthService.resolveOAuthProfileLogin({
          provider: OAuthProvider.GOOGLE,
          providerAccountId: 'google-sub-admin-try-partner',
          email: SUPER_ADMIN_EMAIL,
          emailVerified: true,
          fullName: 'Admin Trying Partner',
          portal: OAuthPortal.PARTNER,
        }),
      403,
      ErrorCode.PARTNER_OAUTH_FORBIDDEN,
    );

    // Brand-new stranger email is BLOCKED on portal=partner and NEVER creates a rogue supplier
    const roguePartnerEmail = 'rogue-supplier-attempt@example.com';
    await expectApiError(
      () =>
        oauthService.resolveOAuthProfileLogin({
          provider: OAuthProvider.GOOGLE,
          providerAccountId: 'google-sub-rogue-partner',
          email: roguePartnerEmail,
          emailVerified: true,
          fullName: 'Rogue Supplier',
          portal: OAuthPortal.PARTNER,
        }),
      403,
      ErrorCode.PARTNER_OAUTH_FORBIDDEN,
    );
    const rogueCheck = await pgClient.query('SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [
      roguePartnerEmail,
    ]);
    assert.equal(rogueCheck.rows.length, 0, 'Partner OAuth MUST NEVER auto-create rogue supplier accounts');

    // Existing OAuth customer is BLOCKED on portal=partner (403 PARTNER_OAUTH_FORBIDDEN)
    await expectApiError(
      () =>
        oauthService.resolveOAuthProfileLogin({
          provider: OAuthProvider.GOOGLE,
          providerAccountId: 'google-sub-10001',
          email: newGoogleEmail,
          emailVerified: true,
          fullName: 'Customer Trying Partner',
          portal: OAuthPortal.PARTNER,
        }),
      403,
      ErrorCode.PARTNER_OAUTH_FORBIDDEN,
    );

    console.log(
      'PASS [8] Architecture v9.0 (2 Portals): SUPPLIER local login + OAuth2 hard-blocked (403); portal=partner disabled for all roles (0 rogue supplier)',
    );

    // -------------------------------------------------------------------------
    // TEST 9: Cross-OS Dynamic Same-Origin Callback, Origin Guard, Raw-IP & Secure Cookie Parity
    // -------------------------------------------------------------------------
    const prevNodeEnv = testConfig.nodeEnv;
    testConfig.nodeEnv = 'development';
    assert.equal(
      isAllowedNonProdRemoteAuthOrigin('https://win-3000.asse.devtunnels.ms', 'development'),
      true,
    );
    assert.equal(
      isAllowedNonProdRemoteAuthOrigin('https://win-3000.asse.devtunnels.ms', 'staging'),
      false,
    );
    assert.equal(
      isAllowedNonProdRemoteAuthOrigin('http://192.168.1.50:3000', 'staging'),
      false,
    );
    assert.equal(
      isAllowedNonProdRemoteAuthOrigin('https://win-3000.asse.devtunnels.ms', false),
      true,
    );
    assert.equal(
      isAllowedNonProdRemoteAuthOrigin('https://win-3001.asse.devtunnels.ms', false),
      true,
    );
    assert.equal(isAllowedNonProdRemoteAuthOrigin('http://192.168.1.50:3000', false), true);
    assert.equal(isAllowedNonProdRemoteAuthOrigin('http://192.168.1.50.nip.io:3000', false), true);
    assert.equal(
      isAllowedNonProdRemoteAuthOrigin('https://192-168-1-50.sslip.io:3001', false),
      true,
    );
    assert.equal(
      isAllowedNonProdRemoteAuthOrigin('https://winbox.tail1a2b.ts.net', false),
      true,
    );
    assert.equal(
      isAllowedNonProdRemoteAuthOrigin('http://winbox.tail1a2b.ts.net:3001', false),
      true,
    );
    assert.equal(isAllowedNonProdRemoteAuthOrigin('http://atelier-pc.local:3000', false), true);

    for (const badOrigin of [
      'https://evil.com',
      'https://win-3000.asse.devtunnels.ms.evil.com',
      'https://win-4000.asse.devtunnels.ms',
      'http://192.168.1.1.evil.com:3000',
      'http://8.8.8.8.nip.io:3000',
      'http://evil.nip.io:3000',
      'http://192.168-1.50.nip.io:3000',
      'http://192.168.1.50.nip.io:4000',
      'https://user@win-3000.asse.devtunnels.ms',
      'https://win-3000.asse.devtunnels.ms/path',
    ]) {
      assert.equal(
        isAllowedNonProdRemoteAuthOrigin(badOrigin, false),
        false,
        `Expected ${badOrigin} to be rejected in non-prod`,
      );
    }
    // Fail-closed in production
    assert.equal(
      isAllowedNonProdRemoteAuthOrigin('https://win-3000.asse.devtunnels.ms', true),
      false,
    );
    assert.equal(isAllowedNonProdRemoteAuthOrigin('http://192.168.1.50.nip.io:3000', true), false);

    // Dynamic callback resolution across localhost:3000, localhost:3001, Dev Tunnel, and nip.io (no Referer/Origin header!)
    const edgeBareReq = createMockReq({
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Edg/131.0.0.0',
      },
    });
    for (const [portalName, origin, expectedCallback] of [
      ['storefront', 'http://localhost:3000', 'http://localhost:3000/api/v1/auth/oauth/google/callback'],
      ['admin', 'http://localhost:3001', 'http://localhost:3001/api/v1/auth/oauth/google/callback'],
      [
        'storefront',
        'https://win-3000.asse.devtunnels.ms',
        'https://win-3000.asse.devtunnels.ms/api/v1/auth/oauth/google/callback',
      ],
      [
        'storefront',
        'http://192.168.1.50.nip.io:3000',
        'http://192.168.1.50.nip.io:3000/api/v1/auth/oauth/google/callback',
      ],
    ] as const) {
      const resCapture = createMockRes();
      const started = await oauthService.startOAuth({
        providerRaw: 'google',
        portalRaw: portalName,
        returnToRaw: '/tai-khoan',
        portalOriginRaw: origin,
        req: edgeBareReq,
        res: resCapture.res,
      });
      const parsedAuth = new URL(started.redirectUrl);
      assert.equal(parsedAuth.origin, 'https://accounts.google.com');
      assert.equal(parsedAuth.searchParams.get('redirect_uri'), expectedCallback);
      const setStateCookie = resCapture.cookies.find((c) => c.name === OAUTH_STATE_COOKIE_NAME);
      assert.ok(setStateCookie);
      assert.equal(
        setStateCookie.options.secure,
        origin.startsWith('https://'),
        `Expected secure=${origin.startsWith('https://')} for ${origin}`,
      );
    }

    // Hostile portalOrigin attacks are strictly ignored (falls back to default callbackUrl, secure=false)
    for (const hostileOrigin of [
      'https://evil.com',
      'https://win-3000.asse.devtunnels.ms.evil.com',
      'http://8.8.8.8.nip.io:3000',
      'https://localhost:3000@evil.com',
      'http://localhost:3000/evil',
      'http://localhost:3000?steal=1',
    ]) {
      const evilRes = createMockRes();
      const evilStart = await oauthService.startOAuth({
        providerRaw: 'google',
        portalRaw: 'storefront',
        portalOriginRaw: hostileOrigin,
        req: edgeBareReq,
        res: evilRes.res,
      });
      const evilUrl = new URL(evilStart.redirectUrl);
      assert.equal(evilUrl.searchParams.get('redirect_uri'), testConfig.oauth.google.callbackUrl);
      assert.ok(!evilStart.redirectUrl.includes('evil'));
      assert.equal(
        evilRes.cookies.find((c) => c.name === OAUTH_STATE_COOKIE_NAME)?.options.secure,
        false,
      );
    }

    // Raw private LAN IP on Google OAuth immediately returns actionable OAUTH_RAW_IP_ORIGIN_UNSUPPORTED on that origin
    const rawIpStart = await oauthService.startOAuth({
      providerRaw: 'google',
      portalRaw: 'storefront',
      returnToRaw: '/tai-khoan',
      portalOriginRaw: 'http://192.168.1.50:3000',
      req: edgeBareReq,
    });
    const rawIpRedirect = new URL(rawIpStart.redirectUrl);
    assert.equal(rawIpRedirect.origin, 'http://192.168.1.50:3000');
    assert.equal(rawIpRedirect.pathname, '/dang-nhap');
    assert.equal(
      rawIpRedirect.searchParams.get('oauthErrorCode'),
      'OAUTH_RAW_IP_ORIGIN_UNSUPPORTED',
    );

    // End-to-end HTTPS Dev Tunnel callback over plain loopback HTTP proxy:
    // verifies /token receives matching dynamic redirect_uri, clearCookie uses secure=true,
    // ticket redirect targets Dev Tunnel origin, and exchangeOAuthTicket sets Secure auth cookies!
    const tunnelOrigin = 'https://win-3000.asse.devtunnels.ms';
    const tunnelStartRes = createMockRes();
    const tunnelStarted = await oauthService.startOAuth({
      providerRaw: 'google',
      portalRaw: 'storefront',
      returnToRaw: '/gio-hang',
      portalOriginRaw: tunnelOrigin,
      req: edgeBareReq,
      res: tunnelStartRes.res,
    });
    const tunnelState = new URL(tunnelStarted.redirectUrl).searchParams.get('state')!;
    const tunnelStateCookie = tunnelStartRes.cookies.find(
      (c) => c.name === OAUTH_STATE_COOKIE_NAME,
    )!;
    assert.equal(tunnelStateCookie.options.secure, true);

    const originalFetch = globalThis.fetch;
    let postedTokenRedirectUri = '';
    globalThis.fetch = (async (input: string | URL | globalThis.Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com/token')) {
        const bodyParams = new URLSearchParams(String(init?.body ?? ''));
        postedTokenRedirectUri = bodyParams.get('redirect_uri') ?? '';
        return new globalThis.Response(JSON.stringify({ access_token: 'tunnel-google-tok' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new globalThis.Response(
        JSON.stringify({
          sub: 'google-sub-tunnel-win-1',
          email: 'win-tunnel-customer@example.com',
          email_verified: true,
          name: 'Windows Tunnel Customer',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    try {
      const tunnelCbRes = createMockRes();
      const cbOut = await oauthService.handleOAuthCallback({
        providerRaw: 'google',
        code: 'tunnel-auth-code-123',
        state: tunnelState,
        req: createMockReq({
          headers: { 'user-agent': 'Edg/131.0' },
          secure: false,
          cookies: { [OAUTH_STATE_COOKIE_NAME]: tunnelStateCookie.value },
        }),
        res: tunnelCbRes.res,
      });
      assert.equal(
        postedTokenRedirectUri,
        'https://win-3000.asse.devtunnels.ms/api/v1/auth/oauth/google/callback',
      );
      const clearedState = tunnelCbRes.clearedCookies.find(
        (c) => c.name === OAUTH_STATE_COOKIE_NAME,
      );
      assert.ok(clearedState);
      assert.equal(clearedState.options.secure, true, 'clearCookie must match Secure=true');

      const ticketRedirect = new URL(cbOut.redirectUrl);
      assert.equal(ticketRedirect.origin, tunnelOrigin);
      assert.equal(ticketRedirect.pathname, '/dang-nhap');
      assert.equal(ticketRedirect.searchParams.get('returnTo'), '/gio-hang');
      const tunnelTicket = ticketRedirect.searchParams.get('oauthTicket')!;
      assert.ok(tunnelTicket);

      const tunnelExchangeRes = createMockRes();
      await oauthService.exchangeOAuthTicket(
        tunnelTicket,
        createMockReq({
          secure: false,
          headers: { origin: tunnelOrigin, 'user-agent': 'Edg/131.0' },
        }),
        tunnelExchangeRes.res,
      );
      assert.equal(
        tunnelExchangeRes.cookies.find((c) => c.name === REFRESH_COOKIE_NAME)?.options.secure,
        true,
      );
      assert.equal(
        tunnelExchangeRes.cookies.find((c) => c.name === CSRF_COOKIE_NAME)?.options.secure,
        true,
      );

      // Generic fetch exception in callback preserves tunnel portalOrigin on error redirect
      const errStartRes = createMockRes();
      const errStarted = await oauthService.startOAuth({
        providerRaw: 'google',
        portalRaw: 'storefront',
        portalOriginRaw: tunnelOrigin,
        req: edgeBareReq,
        res: errStartRes.res,
      });
      const errState = new URL(errStarted.redirectUrl).searchParams.get('state')!;
      const errCookie = errStartRes.cookies.find((c) => c.name === OAUTH_STATE_COOKIE_NAME)!;
      globalThis.fetch = (async () => {
        throw new Error('simulated network reset');
      }) as typeof fetch;
      const errCbOut = await oauthService.handleOAuthCallback({
        providerRaw: 'google',
        code: 'code-net-err',
        state: errState,
        req: createMockReq({
          headers: { 'user-agent': 'Edg/131.0' },
          cookies: { [OAUTH_STATE_COOKIE_NAME]: errCookie.value },
        }),
      });
      assert.equal(new URL(errCbOut.redirectUrl).origin, tunnelOrigin);
      assert.equal(
        new URL(errCbOut.redirectUrl).searchParams.get('oauthErrorCode'),
        ErrorCode.OAUTH_PROVIDER_ERROR,
      );

      // V-17: Staging runtime strictly rejects Dev Tunnel & LAN portalOrigin
      testConfig.nodeEnv = 'staging';
      const stagingRes = createMockRes();
      const stagingStart = await oauthService.startOAuth({
        providerRaw: 'google',
        portalRaw: 'storefront',
        returnToRaw: '/tai-khoan',
        portalOriginRaw: tunnelOrigin,
        req: edgeBareReq,
        res: stagingRes.res,
      });
      assert.equal(
        new URL(stagingStart.redirectUrl).searchParams.get('redirect_uri'),
        testConfig.oauth.google.callbackUrl,
      );
    } finally {
      testConfig.nodeEnv = prevNodeEnv;
      globalThis.fetch = originalFetch;
    }

    console.log(
      'PASS [9] Cross-OS dynamic callback, strict portalOrigin allowlist, raw LAN IP guard & Secure cookie parity',
    );
    console.log('\nALL 10 OAUTH2 POLICY & SECURITY TEST SUITES PASSED 100%!');
  } finally {
    if (pgClient) {
      await pgClient.close();
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('OAuth2 policy test failed:', err);
  process.exit(1);
});
