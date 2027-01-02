import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Request, Response } from 'express';
import type nodemailer from 'nodemailer';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { LoyaltyTier, Role } from '@atelier/contracts';
import { createIsolatedPgClient, type AtelierDbClient, type AtelierDbExecutor } from '@atelier/db-client';
import {
  DEFAULT_INTERNAL_SERVICE_SECRET,
  DEFAULT_SMTP_FROM,
  loadAuthCustomerConfig,
} from '../config/env';
import { InternalCustomerController } from '../controllers/internal-auth.controller';
import { hashPassword } from '../crypto/password';
import { JwksService } from '../crypto/jwks.service';
import { syncRbacRolesAndPermissions } from '../db/bootstrap';
import type { DatabaseService } from '../infra/database.service';
import { MailService, maskClientIpForSecurityEmail } from '../infra/mail.service';
import type { AuthRedisService } from '../infra/redis.service';
import { LoyaltyService } from '../loyalty/loyalty.service';
import { AuditService } from '../services/audit.service';
import { AuthService } from '../services/auth.service';
import { CustomerService } from '../services/customer.service';

describe('Auth-Customer Email Security & Marketing Recipients', () => {
  let pg: AtelierDbClient;
  let tempRoot: string;
  let dbService: DatabaseService;
  let customerService: CustomerService;
  let internalCustomerController: InternalCustomerController;
  let authService: AuthService;
  let mailService: MailService;
  let sendMailMock: ReturnType<typeof vi.fn>;

  beforeAll(async () => {
    tempRoot = path.resolve(
      __dirname,
      `../../../../.project-data/tmp/pglite-auth-mail-${randomUUID().slice(0, 8)}`,
    );
    pg = await createIsolatedPgClient({
      databaseUrl: 'postgresql://localhost/auth_db_mail_spec',
      dbName: 'auth_db_mail_spec',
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
      INTERNAL_SERVICE_SECRET: DEFAULT_INTERNAL_SERVICE_SECRET,
    });
    expect(DEFAULT_SMTP_FROM).toBe('TryVibe Fashion Store <lebao01121@gmail.com>');

    sendMailMock = vi.fn().mockResolvedValue({ messageId: '<test@tryvibe>' });
    mailService = new MailService(config);
    mailService.applyRuntimeSmtpConfig(
      {
        emailMode: 'LOCAL_MAILBOX',
        smtpHost: '127.0.0.1',
        smtpPort: 1025,
        smtpSecure: false,
      },
      (() => ({ sendMail: sendMailMock, close: vi.fn() }) as unknown as nodemailer.Transporter) as unknown as typeof nodemailer.createTransport,
    );

    const auditService = new AuditService(dbService);
    customerService = new CustomerService(dbService, auditService);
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
      setEmailOtp: async () => undefined,
      getEmailOtp: async () => null,
      deleteEmailOtp: async () => undefined,
      incrementEmailOtpAttempts: async () => 1,
      resetEmailOtpAttempts: async () => undefined,
      setPasswordResetKey: async () => undefined,
      getPasswordResetKey: async () => null,
      deletePasswordResetKey: async () => undefined,
      incrementPasswordResetAttempts: async () => 1,
      resetPasswordResetAttempts: async () => undefined,
    } as unknown as AuthRedisService;

    const loyaltyService = new LoyaltyService(dbService, auditService, config, redisStub);
    internalCustomerController = new InternalCustomerController(
      config,
      loyaltyService,
      customerService,
    );
    const jwksService = new JwksService(config);
    authService = new AuthService(config, dbService, redisStub, jwksService, mailService, auditService);
  });

  afterAll(async () => {
    await pg?.close?.();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('masks IPv4/IPv6 addresses and renders Vietnamese password-changed confirmation email', async () => {
    expect(maskClientIpForSecurityEmail('::ffff:203.113.148.45')).toBe('203.113.148.***');
    expect(maskClientIpForSecurityEmail('2001:ee0:41c1:99::1')).toBe('2001:ee0:****');
    expect(maskClientIpForSecurityEmail('')).toBe('Không xác định');

    sendMailMock.mockClear();
    await mailService.sendPasswordChangedConfirmationEmail({
      to: 'customer@tryvibe.vn',
      fullName: 'Nguyễn Minh Quân',
      changedAtIso: '2026-12-29T08:30:00.000Z',
      maskedIp: maskClientIpForSecurityEmail('113.161.72.19'),
      flowLabelVi: 'Đổi mật khẩu trực tiếp trong Tài khoản',
    });

    expect(sendMailMock).toHaveBeenCalledTimes(1);
    const mailArg = sendMailMock.mock.calls[0]![0] as nodemailer.SendMailOptions;
    expect(mailArg.subject).toContain('Mật khẩu tài khoản đã được thay đổi');
    expect(String(mailArg.html)).toContain('113.161.72.***');
    expect(String(mailArg.html)).toContain('Cảnh báo bảo mật');
    expect(String(mailArg.html)).toContain('/quen-mat-khau');
  });

  it('filters GET /internal/customers/marketing-recipients by active opt-in status and minLoyaltyTier', async () => {
    const pwHash = hashPassword('TryVibe_Strong#2026');
    const uMember = randomUUID();
    const uSilver = randomUUID();
    const uGoldOptOut = randomUUID();
    const uDeleted = randomUUID();

    await pg.query(
      `INSERT INTO users (id, email, phone, password_hash, full_name, status, is_active, deleted_at, loyalty_tier, marketing_email_opt_in)
       VALUES
         ($1, 'member.optin@tryvibe.vn', '0901000001', $5, 'Khách Member', 'ACTIVE', TRUE, NULL, 'MEMBER', TRUE),
         ($2, 'silver.optin@tryvibe.vn', '0901000002', $5, 'Khách Silver', 'ACTIVE', TRUE, NULL, 'MEMBER', TRUE),
         ($3, 'gold.optout@tryvibe.vn', '0901000003', $5, 'Khách OptOut', 'ACTIVE', TRUE, NULL, 'GOLD', FALSE),
         ($4, 'deleted.user@tryvibe.vn', '0901000004', $5, 'Khách Xóa', 'ACTIVE', TRUE, NOW(), 'GOLD', TRUE)`,
      [uMember, uSilver, uGoldOptOut, uDeleted, pwHash],
    );
    await pg.query(
      `INSERT INTO loyalty_wallets (user_id, current_tier) VALUES ($1, 'SILVER')`,
      [uSilver],
    );

    const makeReq = (secret?: string): Request =>
      ({
        headers: secret ? { 'x-internal-secret': secret } : {},
      }) as unknown as Request;

    await expect(
      internalCustomerController.listMarketingRecipients({}, makeReq('wrong-secret')),
    ).rejects.toThrow();

    const allRes = await internalCustomerController.listMarketingRecipients(
      {},
      makeReq(DEFAULT_INTERNAL_SERVICE_SECRET),
    );
    expect((allRes.data ?? []).map((r) => r.email)).toEqual([
      'member.optin@tryvibe.vn',
      'silver.optin@tryvibe.vn',
    ]);

    const silverRes = await internalCustomerController.listMarketingRecipients(
      { minLoyaltyTier: 'SILVER' },
      makeReq(DEFAULT_INTERNAL_SERVICE_SECRET),
    );
    expect(silverRes.data).toHaveLength(1);
    expect(silverRes.data?.[0]?.email).toBe('silver.optin@tryvibe.vn');
    expect(silverRes.data?.[0]?.loyaltyTier).toBe('SILVER');

    const diamondRes = await internalCustomerController.listMarketingRecipients(
      { minLoyaltyTier: 'DIAMOND' },
      makeReq(DEFAULT_INTERNAL_SERVICE_SECRET),
    );
    expect(diamondRes.data).toHaveLength(0);
  });

  it('dispatches password-changed confirmation email non-fatally after changePassword commit', async () => {
    const userId = randomUUID();
    const oldPass = 'OldStrong#Pass2026!';
    const newPass = 'NewStrong#Pass2026!';
    await pg.query(
      `INSERT INTO users (id, email, password_hash, full_name, status, is_active, auth_provider)
       VALUES ($1, 'pwchange@tryvibe.vn', $2, 'Trần Bảo An', 'ACTIVE', TRUE, 'LOCAL')`,
      [userId, hashPassword(oldPass)],
    );
    await pg.query(
      `INSERT INTO user_roles (user_id, role_id)
       SELECT $1, id FROM roles WHERE code = 'CUSTOMER'`,
      [userId],
    );

    sendMailMock.mockClear();
    sendMailMock.mockRejectedValueOnce(new Error('Simulated SMTP outage'));

    const req = {
      headers: { 'x-forwarded-for': '14.161.22.88', 'user-agent': 'Vitest' },
      socket: { remoteAddress: '127.0.0.1' },
    } as unknown as Request;
    const res = {
      cookie: vi.fn(),
      clearCookie: vi.fn(),
    } as unknown as Response;

    const result = await authService.changePassword(
      {
        sub: userId,
        email: 'pwchange@tryvibe.vn',
        roles: [Role.CUSTOMER],
        permissions: [],
        permissionVersion: 1,
        mfaVerified: false,
        supplierId: null,
        loyaltyTier: LoyaltyTier.MEMBER,
        jti: randomUUID(),
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 900,
      },
      { currentPassword: oldPass, newPassword: newPass },
      req,
      res,
    );

    // Even when SMTP fails, password change succeeds non-fatally
    expect(result.changed).toBe(true);
    expect(sendMailMock).toHaveBeenCalled();
  });

  it('builds reachable forgot-password resetLink using publicStorefrontUrl instead of 127.0.0.1:3000', async () => {
    mailService.applyRuntimeSmtpConfig(
      {
        emailMode: 'LOCAL_MAILBOX',
        smtpHost: '127.0.0.1',
        smtpPort: 1025,
        smtpSecure: false,
        publicStorefrontUrl: 'https://tryvibe-3000.asse.devtunnels.ms',
      },
      (() => ({ sendMail: sendMailMock, close: vi.fn() }) as unknown as nodemailer.Transporter) as unknown as typeof nodemailer.createTransport,
    );
    expect(mailService.resolveStorefrontBaseUrl()).toBe('https://tryvibe-3000.asse.devtunnels.ms');

    sendMailMock.mockClear();
    const req = {
      headers: { 'x-forwarded-for': '14.161.22.99', 'user-agent': 'Vitest' },
      socket: { remoteAddress: '127.0.0.1' },
    } as unknown as Request;
    const forgotRes = await authService.forgotPassword({ email: 'pwchange@tryvibe.vn' }, req);
    expect(forgotRes.sent).toBe(true);
    expect(sendMailMock).toHaveBeenCalledTimes(1);
    const mailArg = sendMailMock.mock.calls[0]![0] as nodemailer.SendMailOptions;
    expect(String(mailArg.html)).toContain(
      'https://tryvibe-3000.asse.devtunnels.ms/quen-mat-khau?email=pwchange%40tryvibe.vn&amp;token=',
    );
    expect(String(mailArg.html)).not.toContain('127.0.0.1:3000');
  });
});
