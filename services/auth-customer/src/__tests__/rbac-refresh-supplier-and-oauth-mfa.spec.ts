import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Request, Response } from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AuthProvider,
  ErrorCode,
  LoyaltyTier,
  OAuthPortal,
  OAuthProvider,
  Role,
} from '@atelier/contracts';
import { createIsolatedPgClient, type AtelierDbClient, type AtelierDbExecutor } from '@atelier/db-client';
import { loadAuthCustomerConfig } from '../config/env';
import { hashPassword } from '../crypto/password';
import { JwksService } from '../crypto/jwks.service';
import {
  pruneRedundantSupplierLinksFromMixedAccounts,
  syncRbacRolesAndPermissions,
} from '../db/bootstrap';
import type { DatabaseService } from '../infra/database.service';
import type { MailService } from '../infra/mail.service';
import type { AuthRedisService } from '../infra/redis.service';
import { AuditService } from '../services/audit.service';
import { AuthService, CSRF_COOKIE_NAME, REFRESH_COOKIE_NAME } from '../services/auth.service';
import { IamService } from '../services/iam.service';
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
  cookies?: Map<string, string>;
  csrfToken?: string;
  origin?: string;
}): Request {
  const cookieHeader = params?.cookies
    ? [...params.cookies.entries()].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; ')
    : '';
  return {
    headers: {
      origin: params?.origin ?? 'http://localhost:3001',
      ...(cookieHeader ? { cookie: cookieHeader } : {}),
      ...(params?.csrfToken ? { 'x-csrf-token': params.csrfToken } : {}),
      'user-agent': 'Vitest-Auth-RBAC',
    },
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as Request;
}

describe('RBAC Live Refresh mfaRequired, SUPPLIER Cleanup & Internal Staff Google OAuth 2FA', () => {
  let pg: AtelierDbClient;
  let tempRoot: string;
  let dbService: DatabaseService;
  let authService: AuthService;
  let iamService: IamService;
  let oauthService: OAuthService;
  let jwks: JwksService;
  const permVersions = new Map<string, number>();

  beforeAll(async () => {
    tempRoot = path.resolve(
      __dirname,
      `../../../../.project-data/tmp/pglite-auth-rbac-${randomUUID().slice(0, 8)}`,
    );
    pg = await createIsolatedPgClient({
      databaseUrl: 'postgresql://localhost/auth_db_rbac_spec',
      dbName: 'auth_db_rbac_spec',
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

    const config = loadAuthCustomerConfig({
      NODE_ENV: 'test',
      OAUTH_ADMIN_EXCEPTION_EMAILS: '',
    });
    jwks = new JwksService(config);

    const redisStub = {
      ping: async () => true,
      setUserPermissionVersion: async (uid: string, ver: number) => {
        permVersions.set(uid, ver);
      },
      getUserPermissionVersion: async (uid: string) => permVersions.get(uid) ?? null,
      setUserLocked: async () => undefined,
      isUserLocked: async () => false,
      revokeJti: async () => undefined,
      isJtiRevoked: async () => false,
      revokeTokenFamily: async () => undefined,
      isTokenFamilyRevoked: async () => false,
      setEmailOtp: async () => undefined,
      getEmailOtp: async () => null,
      deleteEmailOtp: async () => undefined,
      incrementEmailOtpAttempts: async () => 1,
      resetEmailOtpAttempts: async () => undefined,
    } as unknown as AuthRedisService;

    const mailStub = {
      sendEmailOtp: async () => undefined,
      sendPasswordResetEmail: async () => undefined,
      sendPasswordChangedConfirmationEmail: async () => undefined,
    } as unknown as MailService;

    const auditService = new AuditService(dbService);
    authService = new AuthService(config, dbService, redisStub, jwks, mailStub, auditService);
    iamService = new IamService(dbService, redisStub, authService, auditService);
    oauthService = new OAuthService(config, dbService, redisStub, authService, auditService);
  });

  afterAll(async () => {
    await pg?.close?.();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const superAdminActor = {
    sub: randomUUID(),
    email: 'owner@tryvibe.vn',
    roles: [Role.SUPER_ADMIN],
    permissions: [],
    permissionVersion: 1,
    mfaVerified: true,
    supplierId: null,
    loyaltyTier: LoyaltyTier.DIAMOND,
    jti: randomUUID(),
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 900,
  };

  it('prunes redundant SUPPLIER role from mixed-role ACTIVE accounts while keeping pure SUPPLIER accounts blocked, and rejects assigning Role.SUPPLIER', async () => {
    const pwHash = hashPassword('StrongPass#2026!');
    const mixedUserId = randomUUID();
    const pureSupplierId = randomUUID();

    await pg.query(
      `INSERT INTO users (id, email, password_hash, full_name, status, is_active, permission_version)
       VALUES
         ($1, 'mixed.staff@tryvibe.vn', $3, 'Mixed Staff', 'ACTIVE', TRUE, 1),
         ($2, 'pure.supplier@tryvibe.vn', $3, 'Pure Supplier', 'ACTIVE', TRUE, 1)`,
      [mixedUserId, pureSupplierId, pwHash],
    );
    await pg.query(
      `INSERT INTO user_roles (user_id, role_id)
       SELECT $1, id FROM roles WHERE code IN ('CUSTOMER', 'ORDER_STAFF', 'SUPPLIER')`,
      [mixedUserId],
    );
    await pg.query(
      `INSERT INTO user_roles (user_id, role_id)
       SELECT $1, id FROM roles WHERE code = 'SUPPLIER'`,
      [pureSupplierId],
    );

    const pruned = await pruneRedundantSupplierLinksFromMixedAccounts(pg, {
      setUserPermissionVersion: async (uid, ver) => {
        permVersions.set(uid, ver);
      },
    });
    expect(pruned.map((p) => p.email)).toEqual(['mixed.staff@tryvibe.vn']);
    expect(pruned[0]?.permissionVersion).toBe(2);
    expect(permVersions.get(mixedUserId)).toBe(2);

    // Second run is 100% idempotent (0 rows mutated)
    const prunedAgain = await pruneRedundantSupplierLinksFromMixedAccounts(pg);
    expect(prunedAgain).toHaveLength(0);

    // Mixed account can now log in cleanly without SUPPLIER
    const loginMixed = await authService.login(
      { email: 'mixed.staff@tryvibe.vn', password: 'StrongPass#2026!' },
      createMockReq(),
      createMockRes().res,
    );
    expect(loginMixed.user.roles).not.toContain(Role.SUPPLIER);
    expect(loginMixed.user.roles).toContain(Role.ORDER_STAFF);

    // Pure SUPPLIER account remains strictly blocked from login
    await expect(
      authService.login(
        { email: 'pure.supplier@tryvibe.vn', password: 'StrongPass#2026!' },
        createMockReq(),
        createMockRes().res,
      ),
    ).rejects.toMatchObject({ status: 403, code: ErrorCode.FORBIDDEN });

    // IAM updateUserRoles rejects assigning Role.SUPPLIER (400 VALIDATION_ERROR)
    await expect(
      iamService.updateUserRoles(
        superAdminActor,
        mixedUserId,
        { roles: [Role.ORDER_STAFF, Role.SUPPLIER] },
        createMockReq(),
      ),
    ).rejects.toMatchObject({ status: 400, code: ErrorCode.VALIDATION_ERROR });
  });

  it('re-issues RS256 JWT on /v1/auth/refresh with updated roles, permissionVersion, and mfaRequired=true after promoting ORDER_STAFF -> WAREHOUSE_MANAGER', async () => {
    const staffId = randomUUID();
    const pass = 'OrderStaff#2026!';
    await pg.query(
      `INSERT INTO users (id, email, password_hash, full_name, status, is_active, permission_version)
       VALUES ($1, 'promo.staff@tryvibe.vn', $2, 'Nhân viên Đơn hàng', 'ACTIVE', TRUE, 1)`,
      [staffId, hashPassword(pass)],
    );
    await pg.query(
      `INSERT INTO user_roles (user_id, role_id)
       SELECT $1, id FROM roles WHERE code = 'ORDER_STAFF'`,
      [staffId],
    );

    const loginMock = createMockRes();
    const initialLogin = await authService.login(
      { email: 'promo.staff@tryvibe.vn', password: pass },
      createMockReq(),
      loginMock.res,
    );
    expect(initialLogin.mfaRequired).toBe(false);
    expect(initialLogin.user.mfaVerified).toBe(false);

    // Promote ORDER_STAFF -> WAREHOUSE_MANAGER via IamService (increments permission_version, keeps session alive)
    const promoted = await iamService.updateUserRoles(
      superAdminActor,
      staffId,
      { roles: [Role.WAREHOUSE_MANAGER] },
      createMockReq(),
    );
    expect(promoted.roles).toEqual([Role.WAREHOUSE_MANAGER]);
    expect(promoted.permissionVersion).toBe(2);

    // Silent refresh with existing cookie seamlessly mints new JWT + flags mfaRequired: true!
    const refreshMock = createMockRes();
    const refreshed = await authService.refresh(
      createMockReq({
        cookies: loginMock.cookies,
        csrfToken: loginMock.cookies.get(CSRF_COOKIE_NAME),
      }),
      refreshMock.res,
    );
    expect(refreshed.user?.roles).toEqual([Role.WAREHOUSE_MANAGER]);
    expect(refreshed.user?.permissionVersion).toBe(2);
    expect(refreshed.user?.mfaVerified).toBe(false);
    expect(refreshed.mfaRequired).toBe(true);
    expect(refreshMock.cookies.get(REFRESH_COOKIE_NAME)).toBeTruthy();

    const decoded = jwks.verifyAccessToken(refreshed.accessToken);
    expect(decoded.roles).toEqual([Role.WAREHOUSE_MANAGER]);
    expect(decoded.permissionVersion).toBe(2);
    expect(decoded.mfaVerified).toBe(false);
  });

  it('allows ACTIVE ADMIN_PORTAL_ROLES staff to log in via Google on :3001 (preserving LOCAL password) while strictly enforcing 2FA for SUPER_ADMIN / WAREHOUSE_MANAGER and blocking CUSTOMER', async () => {
    const pass = 'StaffLocal#2026!';
    const orderStaffId = randomUUID();
    const warehouseId = randomUUID();
    const customerId = randomUUID();

    await pg.query(
      `INSERT INTO users (id, email, password_hash, full_name, status, is_active, auth_provider)
       VALUES
         ($1, 'google.orderstaff@tryvibe.vn', $4, 'Order Staff Google', 'ACTIVE', TRUE, 'LOCAL'),
         ($2, 'google.warehouse@tryvibe.vn', $4, 'Warehouse Google', 'ACTIVE', TRUE, 'LOCAL'),
         ($3, 'local.customer@tryvibe.vn', $4, 'Customer Local', 'ACTIVE', TRUE, 'LOCAL')`,
      [orderStaffId, warehouseId, customerId, hashPassword(pass)],
    );
    await pg.query(
      `INSERT INTO user_roles (user_id, role_id) SELECT $1, id FROM roles WHERE code = 'ORDER_STAFF'`,
      [orderStaffId],
    );
    await pg.query(
      `INSERT INTO user_roles (user_id, role_id) SELECT $1, id FROM roles WHERE code = 'WAREHOUSE_MANAGER'`,
      [warehouseId],
    );
    await pg.query(
      `INSERT INTO user_roles (user_id, role_id) SELECT $1, id FROM roles WHERE code = 'CUSTOMER'`,
      [customerId],
    );

    // 1. ORDER_STAFF Google login on ADMIN portal succeeds without OAUTH_ADMIN_EXCEPTION_EMAILS, keeps LOCAL authProvider
    const staffOAuth = await oauthService.resolveOAuthProfileLogin({
      provider: OAuthProvider.GOOGLE,
      providerAccountId: 'g-sub-orderstaff',
      email: 'google.orderstaff@tryvibe.vn',
      emailVerified: true,
      fullName: 'Order Staff Google',
      portal: OAuthPortal.ADMIN,
    });
    expect(staffOAuth.loginResponse.user.roles).toEqual([Role.ORDER_STAFF]);
    expect(staffOAuth.loginResponse.user.authProvider).toBe(AuthProvider.LOCAL);
    expect(staffOAuth.loginResponse.mfaRequired).toBe(false);
    expect(staffOAuth.loginResponse.user.mfaVerified).toBe(false);

    // Password login still works for that staff account!
    const staffPwd = await authService.login(
      { email: 'google.orderstaff@tryvibe.vn', password: pass },
      createMockReq(),
      createMockRes().res,
    );
    expect(staffPwd.user.authProvider).toBe(AuthProvider.LOCAL);

    // 2. WAREHOUSE_MANAGER Google login on ADMIN portal MUST require 2FA (mfaRequired=true, mfaVerified=false)
    const whOAuth = await oauthService.resolveOAuthProfileLogin({
      provider: OAuthProvider.GOOGLE,
      providerAccountId: 'g-sub-warehouse',
      email: 'google.warehouse@tryvibe.vn',
      emailVerified: true,
      fullName: 'Warehouse Google',
      portal: OAuthPortal.ADMIN,
    });
    expect(whOAuth.loginResponse.user.roles).toEqual([Role.WAREHOUSE_MANAGER]);
    expect(whOAuth.loginResponse.mfaRequired).toBe(true);
    expect(whOAuth.loginResponse.user.mfaVerified).toBe(false);
    expect(jwks.verifyAccessToken(whOAuth.loginResponse.accessToken).mfaVerified).toBe(false);

    // 3. Regular LOCAL CUSTOMER is blocked with 403 ADMIN_OAUTH_FORBIDDEN on :3001 and 409 OAUTH_LOCAL_ACCOUNT_CONFLICT on :3000
    await expect(
      oauthService.resolveOAuthProfileLogin({
        provider: OAuthProvider.GOOGLE,
        providerAccountId: 'g-sub-cust-admin',
        email: 'local.customer@tryvibe.vn',
        emailVerified: true,
        fullName: 'Customer Local',
        portal: OAuthPortal.ADMIN,
      }),
    ).rejects.toMatchObject({ status: 403, code: ErrorCode.ADMIN_OAUTH_FORBIDDEN });

    await expect(
      oauthService.resolveOAuthProfileLogin({
        provider: OAuthProvider.GOOGLE,
        providerAccountId: 'g-sub-cust-sf',
        email: 'local.customer@tryvibe.vn',
        emailVerified: true,
        fullName: 'Customer Local',
        portal: OAuthPortal.STOREFRONT,
      }),
    ).rejects.toMatchObject({ status: 409, code: ErrorCode.OAUTH_LOCAL_ACCOUNT_CONFLICT });
  });
});
