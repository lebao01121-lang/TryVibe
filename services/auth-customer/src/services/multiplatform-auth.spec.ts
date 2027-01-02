import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Request, Response } from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  encodeIsoQrMatrix,
  ErrorCode,
  HTTP_HEADERS,
  OAuthPortal,
  OAuthProvider,
  Role,
} from '@atelier/contracts';
import { createIsolatedPgClient, type AtelierDbClient } from '@atelier/db-client';
import {
  DEFAULT_ALLOWED_ORIGINS,
  DEFAULT_MOBILE_ORIGINS,
  loadAuthCustomerConfig,
  type AuthCustomerConfig,
} from '../config/env';
import { JwksService, sha256Hex } from '../crypto/jwks.service';
import { buildOtpAuthUri, buildQrSvgDataUrl, generateTotpCode } from '../crypto/totp';
import type { DatabaseService } from '../infra/database.service';
import type { MailService } from '../infra/mail.service';
import type { AuthRedisService } from '../infra/redis.service';
import { AuditService } from './audit.service';
import { AuthService, CSRF_COOKIE_NAME, REFRESH_COOKIE_NAME } from './auth.service';
import {
  MOBILE_OAUTH_CALLBACK_URI,
  OAuthService,
  isAllowedMobileOAuthCallbackUri,
  sanitizeOAuthReturnTo,
} from './oauth.service';

class MultiPlatformRedisStub {
  readonly permVersions = new Map<string, number>();
  readonly lockedUsers = new Set<string>();
  readonly revokedJtis = new Set<string>();
  readonly revokedFamilies = new Set<string>();
  readonly oauthStates = new Map<string, string>();
  readonly oauthTickets = new Map<string, string>();
  readonly totpLastSteps = new Map<string, number>();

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
  async setLastTotpCounter(stepKey: string, counter: number): Promise<void> {
    this.totpLastSteps.set(stepKey, counter);
  }
  async getLastTotpCounter(stepKey: string): Promise<number | null> {
    return this.totpLastSteps.get(stepKey) ?? null;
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
      'user-agent': 'multiplatform-auth-spec/1.0',
      ...(overrides.headers ?? {}),
    },
    body: overrides.body ?? {},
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

describe('Auth-Customer Zero-Trust Dual-Mode Mobile Auth & Deep-Link Security', () => {
  let pgClient: AtelierDbClient;
  let tempRoot: string;
  let redisStub: MultiPlatformRedisStub;
  let jwks: JwksService;
  let authService: AuthService;
  let oauthService: OAuthService;

  beforeAll(async () => {
    tempRoot = path.resolve(
      __dirname,
      `../../../../.project-data/tmp/pglite-mp-auth-${crypto.randomUUID().slice(0, 8)}`,
    );
    fs.mkdirSync(tempRoot, { recursive: true });

    pgClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://127.0.0.1:5432/auth_db_mp_test',
      dbName: 'auth_db_mp_test',
      dataDirRoot: tempRoot,
      forcePglite: true,
    });

    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../db/schema.sql'), 'utf8');
    await pgClient.exec(schemaSql);

    await pgClient.query(
      'INSERT INTO roles (id, code, name, description) VALUES ($1, $2, $3, $4)',
      [crypto.randomUUID(), Role.CUSTOMER, Role.CUSTOMER, 'Customer'],
    );

    const dbShim = {
      isReady: () => true,
      query: pgClient.query.bind(pgClient),
      exec: pgClient.exec.bind(pgClient),
      transaction: pgClient.transaction.bind(pgClient),
    } as unknown as DatabaseService;

    redisStub = new MultiPlatformRedisStub();

    const baseConfig = loadAuthCustomerConfig({ NODE_ENV: 'test' });
    const testConfig: AuthCustomerConfig = {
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
        adminExceptionEmails: [],
      },
    };

    jwks = new JwksService(testConfig);
    jwks.onModuleInit();

    const mailStub = {
      sendPasswordResetEmail: async () => undefined,
      sendEmailOtp: async () => undefined,
    } as unknown as MailService;

    const auditService = new AuditService(dbShim);
    authService = new AuthService(
      testConfig,
      dbShim,
      redisStub as unknown as AuthRedisService,
      jwks,
      mailStub,
      auditService,
    );
    oauthService = new OAuthService(
      testConfig,
      dbShim,
      redisStub as unknown as AuthRedisService,
      authService,
      auditService,
    );
  }, 90_000);

  afterAll(async () => {
    await pgClient.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('includes mobile origins in non-prod defaults and keeps production CORS allowlist strict', () => {
    for (const origin of DEFAULT_MOBILE_ORIGINS) {
      expect(DEFAULT_ALLOWED_ORIGINS).toContain(origin);
    }

    const devCfg = loadAuthCustomerConfig({ NODE_ENV: 'development' });
    expect(devCfg.security.allowedOrigins).toContain('capacitor://localhost');
    expect(devCfg.security.allowedOrigins).toContain('ionic://localhost');
    expect(devCfg.security.allowedOrigins).toContain('http://localhost');

    const prodCfg = loadAuthCustomerConfig({
      NODE_ENV: 'production',
      MFA_ENCRYPTION_KEY: 'prod-mfa-encryption-key-32-bytes-minimum',
      INTERNAL_SERVICE_SECRET: 'prod-internal-service-secret-strong',
      AUTH_DATABASE_URL: 'postgresql://prod_auth:StrongProdDbPass!@db.internal:5432/auth_db',
      REDIS_URL: 'redis://:StrongProdRedisPass!@redis.internal:6379',
      CORS_ALLOWED_ORIGINS: 'https://tryvibe.vn, capacitor://localhost, *',
    });
    expect(prodCfg.security.allowedOrigins).toEqual(['https://tryvibe.vn', 'capacitor://localhost']);
    expect(prodCfg.security.allowedOrigins).not.toContain('http://localhost:3000');
  });

  it('returns refreshToken ONLY for mobile clients on register/login/OAuth exchange, NEVER for Web', async () => {
    const email = 'dual-mode-customer@tryvibe.vn';
    const password = 'StrongPassword123!';

    // 1. Web register (no x-client-platform header) -> NO refreshToken in JSON, cookies still set
    const webRegRes = createMockRes();
    const webReg = await authService.register(
      { email, password, fullName: 'Dual Mode Customer' },
      createMockReq({ headers: { origin: 'http://localhost:3000' } }),
      webRegRes.res,
    );
    expect(webReg.accessToken).toBeTruthy();
    expect(webReg.csrfToken).toBeTruthy();
    expect('refreshToken' in webReg).toBe(false);
    expect(webReg.refreshToken).toBeUndefined();
    expect(webRegRes.cookies.some((c) => c.name === REFRESH_COOKIE_NAME)).toBe(true);
    expect(webRegRes.cookies.some((c) => c.name === CSRF_COOKIE_NAME)).toBe(true);

    // 2. Web login (explicit x-client-platform: web) -> STILL NO refreshToken in JSON
    const webLogin = await authService.login(
      { email, password },
      createMockReq({
        headers: {
          origin: 'http://localhost:3000',
          [HTTP_HEADERS.CLIENT_PLATFORM]: 'web',
        },
      }),
      createMockRes().res,
    );
    expect('refreshToken' in webLogin).toBe(false);
    expect(webLogin.refreshToken).toBeUndefined();

    // 3. Mobile login (x-client-platform: mobile-capacitor) -> returns refreshToken AND sets cookies
    const mobileLoginRes = createMockRes();
    const mobileLogin = await authService.login(
      { email, password },
      createMockReq({
        headers: {
          origin: 'capacitor://localhost',
          [HTTP_HEADERS.CLIENT_PLATFORM]: 'mobile-capacitor',
        },
      }),
      mobileLoginRes.res,
    );
    expect(mobileLogin.refreshToken).toBeTruthy();
    expect(mobileLogin.refreshToken!.length).toBeGreaterThanOrEqual(32);
    expect(mobileLoginRes.cookies.some((c) => c.name === REFRESH_COOKIE_NAME)).toBe(true);

    // 4. OAuth ticket exchange returns refreshToken for mobile, omits for Web
    const oauthResolved = await oauthService.resolveOAuthProfileLogin({
      provider: OAuthProvider.GOOGLE,
      providerAccountId: 'google-sub-mobile-1',
      email: 'mobile-oauth-user@tryvibe.vn',
      emailVerified: true,
      fullName: 'Mobile OAuth Customer',
      portal: OAuthPortal.STOREFRONT,
    });
    const webTicket = await oauthService.createOneTimeTicket(oauthResolved);
    const webExchanged = await oauthService.exchangeOAuthTicket(
      webTicket,
      createMockReq({ headers: { origin: 'http://localhost:3000' } }),
      createMockRes().res,
    );
    expect('refreshToken' in webExchanged).toBe(false);

    const mobileTicket = await oauthService.createOneTimeTicket(oauthResolved);
    const mobileExchanged = await oauthService.exchangeOAuthTicket(
      mobileTicket,
      createMockReq({
        headers: {
          [HTTP_HEADERS.CLIENT_PLATFORM]: 'mobile-native',
        },
      }),
      createMockRes().res,
    );
    expect(mobileExchanged.refreshToken).toBe(oauthResolved.refreshToken);
  });

  it('rotates mobile refreshToken atomically, revokes entire family on reuse attack, rejects evil Origin, and revokes on logout', async () => {
    const email = 'mobile-rotation-user@tryvibe.vn';
    const password = 'RotatePassword123!';

    const reg = await authService.register(
      { email, password, fullName: 'Mobile Rotation User' },
      createMockReq({
        headers: {
          [HTTP_HEADERS.CLIENT_PLATFORM]: 'mobile-native',
        },
      }),
      createMockRes().res,
    );
    expect(reg.refreshToken).toBeTruthy();
    const rt1 = reg.refreshToken!;

    // Hostile Origin trying to use mobile refresh -> HARD-REJECTED 403 CSRF_INVALID
    await expect(
      authService.refresh(
        createMockReq({
          headers: {
            origin: 'https://evil.com',
            [HTTP_HEADERS.CLIENT_PLATFORM]: 'mobile-native',
          },
          body: { refreshToken: rt1 },
        }),
        createMockRes().res,
      ),
    ).rejects.toMatchObject({
      status: 403,
      code: ErrorCode.CSRF_INVALID,
    });

    // Legitimate mobile refresh (capacitor://localhost origin, no cookies, body refreshToken) -> atomic rotation!
    const refreshed = await authService.refresh(
      createMockReq({
        headers: {
          origin: 'capacitor://localhost',
          [HTTP_HEADERS.CLIENT_PLATFORM]: 'mobile-capacitor',
        },
        body: { refreshToken: rt1 },
      }),
      createMockRes().res,
    );
    expect(refreshed.accessToken).toBeTruthy();
    expect(refreshed.refreshToken).toBeTruthy();
    expect(refreshed.refreshToken).not.toBe(rt1);
    const rt2 = refreshed.refreshToken!;

    // Replaying old rotated rt1 -> MUST trigger TOKEN_REUSE_DETECTED & revoke ENTIRE token family!
    await expect(
      authService.refresh(
        createMockReq({
          headers: {
            [HTTP_HEADERS.CLIENT_PLATFORM]: 'mobile-native',
          },
          body: { refreshToken: rt1 },
        }),
        createMockRes().res,
      ),
    ).rejects.toMatchObject({
      status: 401,
      code: ErrorCode.TOKEN_REUSE_DETECTED,
    });

    // Even the newer rt2 in the same compromised family MUST now be rejected!
    const rt2Session = await pgClient.query<{ revoked: boolean; token_family_id: string }>(
      'SELECT revoked, token_family_id FROM auth_sessions WHERE refresh_token_hash = $1',
      [sha256Hex(rt2)],
    );
    expect(rt2Session.rows[0]?.revoked).toBe(true);
    expect(redisStub.revokedFamilies.has(rt2Session.rows[0]!.token_family_id)).toBe(true);

    await expect(
      authService.refresh(
        createMockReq({
          headers: {
            [HTTP_HEADERS.CLIENT_PLATFORM]: 'mobile-native',
          },
          body: { refreshToken: rt2 },
        }),
        createMockRes().res,
      ),
    ).rejects.toMatchObject({
      status: 401,
      code: ErrorCode.TOKEN_REUSE_DETECTED,
    });

    // Fresh mobile login + mobile logout revokes family & access JTI cleanly
    const freshLogin = await authService.login(
      { email, password },
      createMockReq({
        headers: {
          [HTTP_HEADERS.CLIENT_PLATFORM]: 'mobile-native',
        },
      }),
      createMockRes().res,
    );
    const freshRt = freshLogin.refreshToken!;
    const freshJwt = jwks.verifyAccessToken(freshLogin.accessToken);

    // Hostile Origin on mobile logout -> 403 CSRF_INVALID
    await expect(
      authService.logout(
        createMockReq({
          headers: {
            origin: 'https://evil.com',
            [HTTP_HEADERS.CLIENT_PLATFORM]: 'mobile-native',
            authorization: `Bearer ${freshLogin.accessToken}`,
          },
          body: { refreshToken: freshRt },
        }),
        createMockRes().res,
      ),
    ).rejects.toMatchObject({
      status: 403,
      code: ErrorCode.CSRF_INVALID,
    });

    // Valid mobile logout (no Origin, body refreshToken + Bearer) -> revokes family + JTI
    const logoutOut = await authService.logout(
      createMockReq({
        headers: {
          [HTTP_HEADERS.CLIENT_PLATFORM]: 'mobile-native',
          authorization: `Bearer ${freshLogin.accessToken}`,
        },
        body: { refreshToken: freshRt },
      }),
      createMockRes().res,
    );
    expect(logoutOut).toEqual({ loggedOut: true });
    expect(redisStub.revokedJtis.has(freshJwt.jti)).toBe(true);

    const loggedOutRow = await pgClient.query<{ revoked: boolean; token_family_id: string }>(
      'SELECT revoked, token_family_id FROM auth_sessions WHERE refresh_token_hash = $1',
      [sha256Hex(freshRt)],
    );
    expect(loggedOutRow.rows[0]?.revoked).toBe(true);
    expect(redisStub.revokedFamilies.has(loggedOutRow.rows[0]!.token_family_id)).toBe(true);
  });

  it('[SEC-AUTH-04] NEVER echoes refreshToken in JSON body on cookie-authenticated refresh even when X-Client-Platform: mobile-capacitor is supplied', async () => {
    const email = 'sec-auth-04-cookie-refresh@tryvibe.vn';
    const password = 'CookieRefreshPass123!';

    const webLoginRes = createMockRes();
    const webLogin = await authService.register(
      { email, password, fullName: 'Cookie Refresh User' },
      createMockReq({ headers: { origin: 'http://localhost:3000' } }),
      webLoginRes.res,
    );
    const refreshCookie = webLoginRes.cookies.find((c) => c.name === REFRESH_COOKIE_NAME);
    expect(refreshCookie?.value).toBeTruthy();

    // Same-origin XSS supplies X-Client-Platform: mobile-capacitor + X-CSRF-Token + HttpOnly cookie,
    // WITHOUT body.refreshToken -> cookie-authenticated refresh MUST NOT leak refreshToken in JSON!
    const refreshed = await authService.refresh(
      createMockReq({
        headers: {
          origin: 'http://localhost:3000',
          'x-csrf-token': webLogin.csrfToken,
          [HTTP_HEADERS.CLIENT_PLATFORM]: 'mobile-capacitor',
        },
        cookies: {
          [REFRESH_COOKIE_NAME]: refreshCookie!.value!,
          [CSRF_COOKIE_NAME]: webLogin.csrfToken,
        },
        body: {},
      }),
      createMockRes().res,
    );
    expect(refreshed.accessToken).toBeTruthy();
    expect('refreshToken' in refreshed).toBe(false);
    expect(refreshed.refreshToken).toBeUndefined();
  });

  it('enforces strict mobile OAuth deep-link allowlist (tryvibe://auth/callback only) and blocks Open Redirect / XSS schemes', () => {
    // Exact allowed deep link
    expect(isAllowedMobileOAuthCallbackUri(MOBILE_OAUTH_CALLBACK_URI)).toBe(true);
    expect(sanitizeOAuthReturnTo('tryvibe://auth/callback', OAuthPortal.STOREFRONT)).toBe(
      'tryvibe://auth/callback',
    );

    // Build mobile ticket redirect URL: preserves exact scheme+host+path with single-use oauthTicket only
    const mobileRedirect = oauthService.buildPortalTicketRedirectUrl(
      OAuthPortal.STOREFRONT,
      'ticket_abc_123',
      'tryvibe://auth/callback',
    );
    expect(mobileRedirect).toBe('tryvibe://auth/callback?oauthTicket=ticket_abc_123');

    // Admin portal MUST NEVER redirect to mobile deep link
    expect(sanitizeOAuthReturnTo('tryvibe://auth/callback', OAuthPortal.ADMIN)).toBe('/');

    // Malicious / unsafe targets MUST ALL be blocked and fall back safely to /tai-khoan
    const maliciousTargets = [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'https://evil.com',
      'https://evil.com/auth/callback',
      '//evil.com/steal',
      'tryvibe://evil.com/callback',
      'tryvibe://auth/other-path',
      'tryvibe://auth/callback?injected=1',
      'tryvibe://auth/callback#frag',
      'tryvibe://user@auth/callback',
      'evilscheme://auth/callback',
    ];

    for (const badTarget of maliciousTargets) {
      expect(isAllowedMobileOAuthCallbackUri(badTarget)).toBe(false);
      expect(sanitizeOAuthReturnTo(badTarget, OAuthPortal.STOREFRONT)).toBe('/tai-khoan');

      const ticketUrl = oauthService.buildPortalTicketRedirectUrl(
        OAuthPortal.STOREFRONT,
        'ticket_xyz',
        badTarget,
      );
      expect(ticketUrl.startsWith('http://localhost:3000/dang-nhap?')).toBe(true);
      expect(ticketUrl).not.toContain('evil.com');
      expect(ticketUrl).not.toContain('javascript:');
    }
  });

  it('Phase 3C: buildQrSvgDataUrl encodes scannable ISO/IEC 18004 QR matrix and mobile 2FA verify rotates targeted session + returns refreshToken without hijacking concurrent web session', async () => {
    // 1. Verify buildQrSvgDataUrl encodes the exact ISO/IEC 18004 QR matrix from @atelier/contracts
    const sampleUri = buildOtpAuthUri('totp-qr@tryvibe.vn', 'JBSWY3DPEHPK3PXP');
    const expectedMatrix = encodeIsoQrMatrix(sampleUri);
    const dataUrl = buildQrSvgDataUrl(sampleUri, 'JBSWY3DPEHPK3PXP');
    expect(dataUrl.startsWith('data:image/svg+xml;base64,')).toBe(true);
    const svg = Buffer.from(dataUrl.slice('data:image/svg+xml;base64,'.length), 'base64').toString(
      'utf8',
    );
    const cell = 8;
    const quiet = 4;
    const expectedPx = (expectedMatrix.size + quiet * 2) * cell;
    expect(svg).toContain(`viewBox="0 0 ${expectedPx} ${expectedPx}"`);
    let expectedDarkCount = 0;
    for (let r = 0; r < expectedMatrix.size; r += 1) {
      for (let c = 0; c < expectedMatrix.size; c += 1) {
        if (expectedMatrix.modules[r]?.[c]) {
          expectedDarkCount += 1;
        }
      }
    }
    const renderedDarkCommands = svg.match(/M\d+,\d+h8v8h-8z/g) ?? [];
    expect(renderedDarkCommands).toHaveLength(expectedDarkCount);
    // Top-left finder corner (0,0) -> quiet=4 * cell=8 => M32,32h8v8h-8z
    expect(svg).toContain('M32,32h8v8h-8z');

    // 2. Mobile 2FA verify: targets exact mobile session (not newer web session) and returns rotated refreshToken
    const email = 'mobile-2fa-user@tryvibe.vn';
    const password = 'Mobile2FaPassword123!';
    const enrolled = await authService.register(
      { email, password, fullName: 'Mobile 2FA User' },
      createMockReq({ headers: { [HTTP_HEADERS.CLIENT_PLATFORM]: 'ios' } }),
      createMockRes().res,
    );
    const enrollJwt = jwks.verifyAccessToken(enrolled.accessToken);
    const setup = await authService.setupTotp(enrollJwt);
    const firstVerify = await authService.verifyTotp(
      enrollJwt,
      generateTotpCode(setup.secret),
      createMockReq({
        headers: { [HTTP_HEADERS.CLIENT_PLATFORM]: 'ios' },
        body: { refreshToken: enrolled.refreshToken },
      }),
      createMockRes().res,
      enrolled.refreshToken,
    );
    expect(firstVerify.mfaVerified).toBe(true);
    expect(firstVerify.refreshToken).toBeTruthy();
    expect(firstVerify.refreshToken).not.toBe(enrolled.refreshToken);

    // Advance 30s step so next TOTP login + verify doesn't hit replay guard on same 30s counter
    const nextStepCode = generateTotpCode(setup.secret, Date.now() + 30_000);

    // Mobile logs in first (pre-MFA session A), then a concurrent Web browser logs in AFTER (session B is newer!)
    const mobilePreMfa = await authService.login(
      { email, password },
      createMockReq({ headers: { [HTTP_HEADERS.CLIENT_PLATFORM]: 'android' } }),
      createMockRes().res,
    );
    expect(mobilePreMfa.mfaRequired).toBe(true);
    expect(mobilePreMfa.refreshToken).toBeTruthy();

    const webRes = createMockRes();
    const webPreMfa = await authService.login(
      { email, password },
      createMockReq({ headers: { origin: 'http://localhost:3000' } }),
      webRes.res,
    );
    const webRefreshCookie = webRes.cookies.find((c) => c.name === REFRESH_COOKIE_NAME)!.value!;
    expect(webPreMfa.mfaRequired).toBe(true);

    // Mobile completes 2FA verify -> must rotate ONLY mobilePreMfa session (NOT webRefreshCookie!) and return new refreshToken
    const mobilePreJwt = jwks.verifyAccessToken(mobilePreMfa.accessToken);
    const mobileVerified = await authService.verifyTotp(
      mobilePreJwt,
      nextStepCode,
      createMockReq({
        headers: { [HTTP_HEADERS.CLIENT_PLATFORM]: 'android' },
      }),
      createMockRes().res,
    );
    expect(mobileVerified.mfaVerified).toBe(true);
    expect(mobileVerified.refreshToken).toBeTruthy();
    expect(mobileVerified.refreshToken).not.toBe(mobilePreMfa.refreshToken);

    // Web session B's cookie MUST remain unrevoked (no cross-device session hijacking)
    const webSessionCheck = await pgClient.query<{ revoked: boolean }>(
      'SELECT revoked FROM auth_sessions WHERE refresh_token_hash = $1',
      [sha256Hex(webRefreshCookie)],
    );
    expect(webSessionCheck.rows[0]?.revoked).toBe(false);

    // Mobile uses its newly rotated refreshToken on /v1/auth/refresh -> succeeds cleanly without TokenReuseAttack!
    const mobileNextRefresh = await authService.refresh(
      createMockReq({
        headers: { [HTTP_HEADERS.CLIENT_PLATFORM]: 'android' },
        body: { refreshToken: mobileVerified.refreshToken },
      }),
      createMockRes().res,
    );
    expect(mobileNextRefresh.accessToken).toBeTruthy();
    expect(mobileNextRefresh.refreshToken).toBeTruthy();

    // Web 2FA verify (cookie-authenticated) MUST NOT leak refreshToken in JSON body
    const webPreJwt = jwks.verifyAccessToken(webPreMfa.accessToken);
    const recoveryCode = setup.recoveryCodes[0]!;
    const webVerified = await authService.verifyTotp(
      webPreJwt,
      recoveryCode,
      createMockReq({
        headers: { origin: 'http://localhost:3000' },
        cookies: { [REFRESH_COOKIE_NAME]: webRefreshCookie },
      }),
      createMockRes().res,
    );
    expect(webVerified.mfaVerified).toBe(true);
    expect('refreshToken' in webVerified).toBe(false);
    expect(webVerified.refreshToken).toBeUndefined();
  });
});
