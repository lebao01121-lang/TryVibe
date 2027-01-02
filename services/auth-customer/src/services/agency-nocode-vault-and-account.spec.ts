import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Request, Response } from 'express';
import type nodemailer from 'nodemailer';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgencyConnectionHealthMode,
  ErrorCode,
  OAuthPortal,
  Role,
  UserStatus,
} from '@atelier/contracts';
import {
  createIsolatedPgClient,
  type AtelierDbClient,
  type AtelierDbExecutor,
} from '@atelier/db-client';
import { ApiDomainException } from '../common/api-exception';
import {
  DEFAULT_INTERNAL_SERVICE_SECRET,
  DEFAULT_MFA_ENCRYPTION_KEY,
  loadAuthCustomerConfig,
  type AuthCustomerConfig,
} from '../config/env';
import { AgencySettingsController } from '../controllers/agency-settings.controller';
import { AuthController } from '../controllers/auth.controller';
import { IamController } from '../controllers/iam.controller';
import { JwksService } from '../crypto/jwks.service';
import type { DatabaseService } from '../infra/database.service';
import { MailService } from '../infra/mail.service';
import type { AuthRedisService } from '../infra/redis.service';
import {
  AgencySettingsVaultService,
  type AgencySystemSettingRow,
} from './agency-settings-vault.service';
import { AuditService } from './audit.service';
import { AuthService } from './auth.service';
import { CustomerService } from './customer.service';
import { IamService } from './iam.service';
import { OAuthService } from './oauth.service';

class InMemoryAuthRedisStub {
  readonly permVersions = new Map<string, number>();
  readonly lockedUsers = new Set<string>();
  readonly revokedJtis = new Set<string>();
  readonly revokedFamilies = new Set<string>();
  readonly emailOtps = new Map<string, string>();
  readonly emailOtpAttempts = new Map<string, number>();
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
  async resetEmailOtpAttempts(userId: string): Promise<void> {
    this.emailOtpAttempts.delete(userId);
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

function createMockReq(overrides: {
  headers?: Record<string, string | undefined>;
  cookies?: Record<string, string>;
} = {}): Request {
  return {
    headers: {
      'user-agent': 'agency-nocode-vault-spec/1.0',
      origin: 'http://localhost:3001',
      ...(overrides.headers ?? {}),
    },
    ip: '127.0.0.1',
    socket: { remoteAddress: '127.0.0.1' } as Request['socket'],
    secure: false,
    cookies: overrides.cookies ?? {},
  } as unknown as Request;
}

function createMockRes(): {
  res: Response;
  cookies: Map<string, string>;
} {
  const cookies = new Map<string, string>();
  const res = {
    cookie(name: string, value: string) {
      cookies.set(name, value);
      return res;
    },
    clearCookie(name: string) {
      cookies.delete(name);
      return res;
    },
    setHeader() {
      return res;
    },
    redirect() {
      return res;
    },
  } as unknown as Response;
  return { res, cookies };
}

async function expectDomainError(
  promise: Promise<unknown>,
  expectedStatus: number,
  expectedCode: string,
): Promise<ApiDomainException> {
  try {
    await promise;
    throw new Error(`Expected ApiDomainException(${expectedStatus}, ${expectedCode}) but succeeded.`);
  } catch (err) {
    expect(err).toBeInstanceOf(ApiDomainException);
    const domainErr = err as ApiDomainException;
    expect(domainErr.getStatus()).toBe(expectedStatus);
    expect(domainErr.code).toBe(expectedCode);
    return domainErr;
  }
}

describe('No-Code Agency Account Lifecycle & AES-256-GCM Settings Vault (auth-customer :4001)', () => {
  let pgClient: AtelierDbClient;
  let dbService: DatabaseService;
  let redisStub: InMemoryAuthRedisStub;
  let config: AuthCustomerConfig;
  let jwksService: JwksService;
  let mailService: MailService;
  let auditService: AuditService;
  let authService: AuthService;
  let oauthService: OAuthService;
  let vaultService: AgencySettingsVaultService;
  let customerService: CustomerService;
  let iamService: IamService;
  let authController: AuthController;
  let iamController: IamController;
  let agencyController: AgencySettingsController;
  let tmpDir: string;

  beforeAll(async () => {
    const baseTmp =
      process.env.TEMP || path.resolve(process.cwd(), '.project-data/tmp/swarm-nocode-auth');
    tmpDir = path.join(baseTmp, `nocode-vault-spec-${process.pid}-${Date.now()}`);
    fs.mkdirSync(path.join(tmpDir, 'jwt'), { recursive: true });

    pgClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://svc_auth:test@127.0.0.1:59999/auth_nocode_test',
      dbName: 'auth_nocode_test',
      forcePglite: true,
      dataDirRoot: path.join(tmpDir, 'pglite'),
    });

    const schemaPath = path.resolve(__dirname, '../db/schema.sql');
    await pgClient.exec(fs.readFileSync(schemaPath, 'utf8'));

    config = loadAuthCustomerConfig({
      NODE_ENV: 'test',
      MFA_ENCRYPTION_KEY: DEFAULT_MFA_ENCRYPTION_KEY,
      INTERNAL_SERVICE_SECRET: DEFAULT_INTERNAL_SERVICE_SECRET,
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: '1025',
      GOOGLE_OAUTH_CLIENT_ID: '',
      GOOGLE_OAUTH_CLIENT_SECRET: '',
      GITHUB_OAUTH_CLIENT_ID: '',
      GITHUB_OAUTH_CLIENT_SECRET: '',
    });
    config.jwt.keyDir = path.join(tmpDir, 'jwt');

    redisStub = new InMemoryAuthRedisStub();
    dbService = {
      mode: 'pglite',
      isReady: () => true,
      query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
        pgClient.query<T>(sql, params),
      exec: (sql: string) => pgClient.exec(sql),
      transaction: <T>(fn: (tx: AtelierDbExecutor) => Promise<T>) => pgClient.transaction(fn),
      ping: async () => true,
    } as unknown as DatabaseService;

    jwksService = new JwksService(config);
    jwksService.onModuleInit();
    mailService = new MailService(config);
    auditService = new AuditService(dbService);
    authService = new AuthService(
      config,
      dbService,
      redisStub as unknown as AuthRedisService,
      jwksService,
      mailService,
      auditService,
    );
    oauthService = new OAuthService(
      config,
      dbService,
      redisStub as unknown as AuthRedisService,
      authService,
      auditService,
    );
    vaultService = new AgencySettingsVaultService(
      config,
      dbService,
      auditService,
      mailService,
      oauthService,
      authService,
    );
    await vaultService.onModuleInit();

    customerService = new CustomerService(dbService, auditService);
    iamService = new IamService(
      dbService,
      redisStub as unknown as AuthRedisService,
      authService,
      auditService,
    );

    authController = new AuthController(authService, customerService, oauthService);
    iamController = new IamController(
      config,
      authService,
      iamService,
      auditService,
      customerService,
    );
    agencyController = new AgencySettingsController(config, authService, vaultService);
  });

  afterAll(async () => {
    if (pgClient) {
      await pgClient.close();
    }
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  let ownerAccessToken = '';
  let ownerUserId = '';
  let ownerCurrentPassword = 'OwnerInitialPassword2026!';
  let ownerRecoveryCodes: string[] = [];

  it('1. opens First-Run Owner Claim Gate on clean DB, claims SUPER_ADMIN + 8 TV-XXXX-XXXX codes, seeds legal vault, and permanently locks second claim with 403 OWNER_ALREADY_CLAIMED', async () => {
    const initialStatus = await authController.getFirstRunStatus(createMockReq());
    expect(initialStatus.success).toBe(true);
    expect(initialStatus.data?.needsOwnerSetup).toBe(true);
    expect(initialStatus.data?.ownerClaimed).toBe(false);

    const { res } = createMockRes();
    const claimResp = await authController.claimFirstRunOwner(
      {
        fullName: 'Nguyễn Minh Châu',
        email: 'owner@minhchau-supply.vn',
        phone: '0909888777',
        agencyDisplayName: 'Chuỗi Thời Trang Minh Châu',
        sellerLegalName: 'CÔNG TY TNHH CHUỖI CUNG ỨNG MINH CHÂU',
        password: ownerCurrentPassword,
      },
      createMockReq(),
      res,
    );

    expect(claimResp.success).toBe(true);
    expect(claimResp.data?.session.user.roles).toContain(Role.SUPER_ADMIN);
    expect(claimResp.data?.session.mfaRequired).toBe(false);
    expect(claimResp.data?.session.user.mustChangePassword).toBe(false);
    expect(claimResp.data?.emergencyRecoveryCodes).toHaveLength(8);
    for (const code of claimResp.data!.emergencyRecoveryCodes) {
      expect(code).toMatch(/^TV-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    }

    ownerAccessToken = claimResp.data!.session.accessToken;
    ownerUserId = claimResp.data!.session.user.id;
    ownerRecoveryCodes = [...claimResp.data!.emergencyRecoveryCodes];

    // Verify raw SQL stores ONLY SHA-256 hashes, zero plaintext TV-XXXX-XXXX codes
    const rawTfa = await pgClient.query<{ recovery_codes_jsonb: unknown }>(
      'SELECT recovery_codes_jsonb FROM two_factor_auth WHERE user_id = $1',
      [ownerUserId],
    );
    const rawTfaJson = JSON.stringify(rawTfa.rows[0]?.recovery_codes_jsonb ?? []);
    for (const plainCode of ownerRecoveryCodes) {
      expect(rawTfaJson).not.toContain(plainCode);
    }

    // Public agency profile immediately reflects claimed agency legal/display name
    const publicProfile = await agencyController.getPublicAgencyProfile(createMockReq());
    expect(publicProfile.data?.agencyDisplayName).toBe('Chuỗi Thời Trang Minh Châu');
    expect(publicProfile.data?.sellerLegalName).toBe('CÔNG TY TNHH CHUỖI CUNG ỨNG MINH CHÂU');
    expect(publicProfile.data?.hotlinePhone).toBe('0909888777');

    // First-run status is now permanently closed
    const afterStatus = await authController.getFirstRunStatus(createMockReq());
    expect(afterStatus.data?.needsOwnerSetup).toBe(false);
    expect(afterStatus.data?.ownerClaimed).toBe(true);
    expect(afterStatus.data?.agencyDisplayName).toBe('Chuỗi Thời Trang Minh Châu');

    // Second claim attempt fails closed with 403 OWNER_ALREADY_CLAIMED
    await expectDomainError(
      authController.claimFirstRunOwner(
        {
          fullName: 'Attacker',
          email: 'attacker@evil.test',
          password: 'AttackerPassword2026!',
        },
        createMockReq(),
        createMockRes().res,
      ),
      403,
      ErrorCode.OWNER_ALREADY_CLAIMED,
    );
  });

  it('2. enforces Step-Up password on sensitive groups, encrypts secrets with HKDF+AES-256-GCM+AAD on disk, supports partial merge & clearSecretFields, and masks as ••••last4', async () => {
    const ownerHeaders = { authorization: `Bearer ${ownerAccessToken}` };

    // Missing currentPassword on payment_banking -> 403 STEP_UP_AUTH_REQUIRED
    await expectDomainError(
      agencyController.updateAgencySettingsGroup(
        'payment_banking',
        {
          payload: {
            livePaymentEnabled: true,
            bankCode: 'VCB',
            bankAccountNo: '001100999888',
            sepayApiToken: 'sepay_live_secret_token_9876',
          },
        },
        createMockReq({ headers: ownerHeaders }),
      ),
      403,
      ErrorCode.STEP_UP_AUTH_REQUIRED,
    );

    // Wrong currentPassword -> 401 STEP_UP_AUTH_REQUIRED
    await expectDomainError(
      agencyController.updateAgencySettingsGroup(
        'payment_banking',
        {
          currentPassword: 'WrongPassword999!',
          payload: {
            livePaymentEnabled: true,
            bankCode: 'VCB',
          },
        },
        createMockReq({ headers: ownerHeaders }),
      ),
      401,
      ErrorCode.STEP_UP_AUTH_REQUIRED,
    );

    // Valid Step-Up password saves encrypted payment_banking secrets
    const rawSepayToken = 'sepay_live_secret_token_9876';
    const rawPayosChecksum = 'payos_checksum_secret_5432';
    const savedPayment = await agencyController.updateAgencySettingsGroup(
      'payment_banking',
      {
        currentPassword: ownerCurrentPassword,
        payload: {
          livePaymentEnabled: true,
          vietqrProvider: 'sepay',
          bankCode: 'vcb',
          bankAccountNo: '001100999888',
          bankAccountName: 'CONG TY MINH CHAU',
          sepayApiToken: rawSepayToken,
          payosClientId: 'payos-client-1',
          payosChecksumKey: rawPayosChecksum,
        },
      },
      createMockReq({ headers: ownerHeaders }),
    );

    expect(savedPayment.success).toBe(true);
    expect(savedPayment.data?.healthMode).toBe(AgencyConnectionHealthMode.NEEDS_VERIFICATION);
    expect(savedPayment.data?.maskedHints.sepayApiToken).toBe('••••9876');
    expect(savedPayment.data?.maskedHints.payosChecksumKey).toBe('••••5432');
    expect((savedPayment.data?.display as Record<string, unknown>).bankCode).toBe('VCB');
    expect((savedPayment.data?.display as Record<string, unknown>).bankBin).toBe('970436');
    expect('sepayApiToken' in (savedPayment.data?.display ?? {})).toBe(false);

    // Inspect raw SQL table: encrypted_payload & public_summary_jsonb MUST NOT contain plaintext secrets
    const rawVaultRes = await pgClient.query<AgencySystemSettingRow>(
      'SELECT * FROM agency_system_settings WHERE setting_group = $1',
      ['payment_banking'],
    );
    const rawRow = rawVaultRes.rows[0]!;
    const serializedRow = JSON.stringify(rawRow);
    expect(serializedRow).not.toContain(rawSepayToken);
    expect(serializedRow).not.toContain(rawPayosChecksum);

    // Verify AAD binding (`${group}:v${versionSeq}`): tampering version_seq or group fails AES-GCM auth
    expect(() =>
      vaultService.decryptRowPayload({
        ...rawRow,
        version_seq: Number(rawRow.version_seq) + 1,
      }),
    ).toThrow();

    // Partial merge: omitting sepayApiToken & sending blank/masked hint preserves existing secret,
    // while clearSecretFields clears payosChecksumKey!
    const mergedPayment = await agencyController.updateAgencySettingsGroup(
      'payment_banking',
      {
        currentPassword: ownerCurrentPassword,
        clearSecretFields: ['payosChecksumKey'],
        payload: {
          bankAccountName: 'CONG TY TNHH MINH CHAU',
          sepayApiToken: '   ',
        },
      },
      createMockReq({ headers: ownerHeaders }),
    );
    expect(mergedPayment.data?.maskedHints.sepayApiToken).toBe('••••9876');
    expect(mergedPayment.data?.maskedHints.payosChecksumKey).toBeNull();
    expect(mergedPayment.data?.configuredSecrets.sepayApiToken).toBe(true);
    expect(mergedPayment.data?.configuredSecrets.payosChecksumKey).toBe(false);

    // Non-step-up group (`shipping_warehouse`) updates without currentPassword
    const savedShipping = await agencyController.updateAgencySettingsGroup(
      'shipping_warehouse',
      {
        payload: {
          originWarehouseName: 'Kho Tổng Minh Châu Quận 7',
          ghnEnabled: true,
          ghnShopId: '556677',
          ghnToken: 'ghn_live_tok_abcd',
        },
      },
      createMockReq({ headers: ownerHeaders }),
    );
    expect(savedShipping.data?.maskedHints.ghnToken).toBe('••••abcd');

    // Internal endpoints enforce x-internal-secret
    await expectDomainError(
      agencyController.getInternalRuntimeSnapshot(createMockReq()),
      403,
      ErrorCode.FORBIDDEN,
    );

    const internalHeaders = { 'x-internal-secret': DEFAULT_INTERNAL_SERVICE_SECRET };
    const markVerified = await agencyController.markInternalGroupVerification(
      'payment_banking',
      { ok: true },
      createMockReq({ headers: internalHeaders }),
    );
    expect(markVerified.data?.healthMode).toBe(AgencyConnectionHealthMode.LIVE_CONNECTED);

    const snapshot = await agencyController.getInternalRuntimeSnapshot(
      createMockReq({ headers: internalHeaders }),
    );
    expect(snapshot.data?.payment_banking.sepayApiToken).toBe(rawSepayToken);
    expect(snapshot.data?.payment_banking.payosChecksumKey).toBe('');
    expect(snapshot.data?.shipping_warehouse.ghnToken).toBe('ghn_live_tok_abcd');

    // Internal step-up endpoint works cleanly
    const stepUpOk = await agencyController.verifyInternalStepUp(
      { userId: ownerUserId, currentPassword: ownerCurrentPassword },
      createMockReq({ headers: internalHeaders }),
    );
    expect(stepUpOk.data?.verified).toBe(true);
  });

  it('3. hot-applies email_oauth to MailService & OAuthService in 0ms and verifies test emails safely without leaking smtpPass', async () => {
    const ownerHeaders = { authorization: `Bearer ${ownerAccessToken}` };

    expect(oauthService.getProvidersStatus().google.enabled).toBe(false);

    // Unconfigured OAuth message has zero `.env` technical jargon
    const unconfiguredStart = await oauthService.startOAuth({
      providerRaw: 'google',
      portalRaw: OAuthPortal.ADMIN,
    });
    const oauthErrorMsg =
      new URL(unconfiguredStart.redirectUrl).searchParams.get('oauthError') ?? '';
    expect(oauthErrorMsg).not.toContain('.env');
    expect(oauthErrorMsg).toContain('Cài đặt & Kết nối Đại lý');

    // Save email_oauth -> immediately hot-applies SMTP & Google OAuth in 0ms
    const rawSmtpAppPass = 'abcd1234efgh5678';
    const rawGoogleSecret = 'GOCSPX_live_google_secret_7788';
    const savedEmailOAuth = await agencyController.updateAgencySettingsGroup(
      'email_oauth',
      {
        currentPassword: ownerCurrentPassword,
        skipLiveVerify: true,
        payload: {
          emailMode: 'LIVE_SMTP',
          smtpPreset: 'GMAIL',
          smtpUser: 'notify@minhchau-supply.vn',
          smtpPass: rawSmtpAppPass,
          smtpFromName: 'Chuỗi Thời Trang Minh Châu',
          smtpFromEmail: 'notify@minhchau-supply.vn',
          googleOAuthEnabled: true,
          googleClientId: '123456789-minhchau.apps.googleusercontent.com',
          googleClientSecret: rawGoogleSecret,
          oauthAdminExceptionEmails: ['owner@minhchau-supply.vn'],
        },
      },
      createMockReq({ headers: ownerHeaders }),
    );

    expect(savedEmailOAuth.data?.maskedHints.smtpPass).toBe('••••5678');
    expect(savedEmailOAuth.data?.maskedHints.googleClientSecret).toBe('••••7788');
    expect((savedEmailOAuth.data?.display as Record<string, unknown>).smtpHost).toBe(
      'smtp.gmail.com',
    );
    expect((savedEmailOAuth.data?.display as Record<string, unknown>).smtpPort).toBe(465);

    // 0ms hot-reload verified in OAuthService & MailService config
    const oauthStatus = oauthService.getProvidersStatus();
    expect(oauthStatus.google.enabled).toBe(true);
    expect(oauthStatus.adminExceptionConfigured).toBe(true);
    expect(config.smtp.host).toBe('smtp.gmail.com');
    expect(config.smtp.user).toBe('notify@minhchau-supply.vn');
    expect(config.smtp.from).toBe('Chuỗi Thời Trang Minh Châu <notify@minhchau-supply.vn>');

    // Verify MailService.verifyAndSendTestEmail with mock transport (both success & scrubbed error)
    const sentMessages: Array<Record<string, unknown>> = [];
    const mockSuccessFactory = (() =>
      ({
        verify: async () => true,
        sendMail: async (mailOpts: Record<string, unknown>) => {
          sentMessages.push(mailOpts);
          return { messageId: 'test-msg-1' };
        },
        close: () => undefined,
      }) as unknown as nodemailer.Transporter) as unknown as typeof nodemailer.createTransport;

    const probeOk = await mailService.verifyAndSendTestEmail({
      recipientEmail: 'owner@minhchau-supply.vn',
      transportFactory: mockSuccessFactory,
    });
    expect(probeOk.ok).toBe(true);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]?.to).toBe('owner@minhchau-supply.vn');

    const mockFailFactory = (() =>
      ({
        verify: async () => {
          throw new Error(`535 Authentication failed for secret ${rawSmtpAppPass}`);
        },
        sendMail: async () => ({ messageId: 'never' }),
        close: () => undefined,
      }) as unknown as nodemailer.Transporter) as unknown as typeof nodemailer.createTransport;

    const probeFail = await mailService.verifyAndSendTestEmail({
      recipientEmail: 'owner@minhchau-supply.vn',
      candidateConfig: {
        emailMode: 'LIVE_SMTP',
        smtpHost: 'smtp.gmail.com',
        smtpPort: 465,
        smtpSecure: true,
        smtpUser: 'notify@minhchau-supply.vn',
        smtpPass: rawSmtpAppPass,
      },
      transportFactory: mockFailFactory,
    });
    expect(probeFail.ok).toBe(false);
    expect(probeFail.errorDetail).not.toContain(rawSmtpAppPass);
    expect(probeFail.errorDetail).toContain('[REDACTED]');
  });

  it('4. handles Staff temporary password reset (12-char readable, session revocation, mustChangePassword lifecycle), non-admin RBAC block, and profile update', async () => {
    const ownerHeaders = { authorization: `Bearer ${ownerAccessToken}` };

    // Owner creates an ORDER_STAFF employee
    const createdStaffResp = await iamController.createUser(
      {
        email: 'cskh.ca1@minhchau-supply.vn',
        fullName: 'Trần Thu Hà (CSKH Ca 1)',
        password: 'InitialStaffPass2026!',
        roles: [Role.ORDER_STAFF],
        phone: '0911222333',
        status: UserStatus.ACTIVE,
      },
      createMockReq({ headers: ownerHeaders }),
    );
    const staffId = createdStaffResp.data!.id;

    // Staff logs in -> gets active session 1
    const staffLogin1 = await authController.login(
      {
        email: 'cskh.ca1@minhchau-supply.vn',
        password: 'InitialStaffPass2026!',
      },
      createMockReq(),
      createMockRes().res,
    );
    const staffOldToken = staffLogin1.data!.accessToken;
    expect(staffLogin1.data?.user.mustChangePassword).toBe(false);

    // ORDER_STAFF is strictly blocked (403) from accessing Admin Agency Settings Hub
    await expectDomainError(
      agencyController.getMaskedAgencySettingsOverview(
        createMockReq({ headers: { authorization: `Bearer ${staffOldToken}` } }),
      ),
      403,
      ErrorCode.FORBIDDEN,
    );

    // SUPER_ADMIN resets staff password (auto-generated 12-char readable password)
    const staffResetResp = await iamController.adminResetStaffPassword(
      staffId,
      {},
      createMockReq({ headers: ownerHeaders }),
    );
    expect(staffResetResp.success).toBe(true);
    const tempPassword = staffResetResp.data!.temporaryPassword;
    expect(tempPassword).toHaveLength(12);
    expect(staffResetResp.data?.autoGenerated).toBe(true);
    expect(staffResetResp.data?.mustChangePassword).toBe(true);
    expect(staffResetResp.data?.revokedSessionsCount).toBeGreaterThanOrEqual(1);

    // Staff's old JWT is immediately revoked!
    await expectDomainError(
      authController.getMe(
        createMockReq({ headers: { authorization: `Bearer ${staffOldToken}` } }),
      ),
      401,
      ErrorCode.UNAUTHORIZED,
    );

    // Staff logs in with the temporary password -> mustChangePassword is TRUE
    const staffLogin2 = await authController.login(
      {
        email: 'cskh.ca1@minhchau-supply.vn',
        password: tempPassword,
      },
      createMockReq(),
      createMockRes().res,
    );
    expect(staffLogin2.data?.user.mustChangePassword).toBe(true);
    const staffTempToken = staffLogin2.data!.accessToken;

    const staffMeBefore = await authController.getMe(
      createMockReq({ headers: { authorization: `Bearer ${staffTempToken}` } }),
    );
    expect(staffMeBefore.data?.mustChangePassword).toBe(true);

    // Staff changes password -> mustChangePassword automatically clears to FALSE
    const staffChanged = await authController.changePassword(
      {
        currentPassword: tempPassword,
        newPassword: 'StaffPersonalPass2026!',
      },
      createMockReq({ headers: { authorization: `Bearer ${staffTempToken}` } }),
      createMockRes().res,
    );
    expect(staffChanged.data?.changed).toBe(true);
    expect(staffChanged.data?.user.mustChangePassword).toBe(false);

    // SUPER_ADMIN updates staff contact details
    const updatedStaffProfile = await iamController.adminUpdateStaffProfile(
      staffId,
      {
        fullName: 'Trần Thu Hà (Trưởng Ca CSKH)',
        phone: '0911222444',
      },
      createMockReq({ headers: ownerHeaders }),
    );
    expect(updatedStaffProfile.data?.fullName).toBe('Trần Thu Hà (Trưởng Ca CSKH)');
    expect(updatedStaffProfile.data?.phone).toBe('0911222444');
  });

  it('5. supports self-service MyAccount profile update, 1-time Emergency Recovery Code password reset, recovery code regeneration, and preserves intact zero-leak audit hash chain', async () => {
    const ownerHeaders = { authorization: `Bearer ${ownerAccessToken}` };

    // Self-service update fullName without currentPassword
    const updatedName = await authController.updateMyProfile(
      { fullName: 'Nguyễn Minh Châu (Chủ Đại Lý)' },
      createMockReq({ headers: ownerHeaders }),
    );
    expect(updatedName.data?.fullName).toBe('Nguyễn Minh Châu (Chủ Đại Lý)');

    // Self-service changing email WITHOUT currentPassword fails 403 STEP_UP_AUTH_REQUIRED
    await expectDomainError(
      authController.updateMyProfile(
        { email: 'ceo@minhchau-supply.vn' },
        createMockReq({ headers: ownerHeaders }),
      ),
      403,
      ErrorCode.STEP_UP_AUTH_REQUIRED,
    );

    // Self-service changing email WITH currentPassword succeeds
    const updatedEmail = await authController.updateMyProfile(
      {
        email: 'ceo@minhchau-supply.vn',
        currentPassword: ownerCurrentPassword,
      },
      createMockReq({ headers: ownerHeaders }),
    );
    expect(updatedEmail.data?.email).toBe('ceo@minhchau-supply.vn');

    // Emergency Recovery Code password reset (works offline without Gmail, case/dash-insensitive)
    const firstCode = ownerRecoveryCodes[0]!;
    const compactLowerCode = firstCode.toLowerCase().replace(/-/g, '');
    const nextOwnerPassword = 'RecoveredOwnerPass2026!';

    const resetByCode = await authController.resetPasswordWithRecoveryCode(
      {
        email: 'ceo@minhchau-supply.vn',
        recoveryCode: compactLowerCode,
        newPassword: nextOwnerPassword,
      },
      createMockReq(),
      createMockRes().res,
    );
    expect(resetByCode.data?.reset).toBe(true);
    expect(resetByCode.data?.remainingRecoveryCodes).toBe(7);
    ownerCurrentPassword = nextOwnerPassword;

    // Re-using the SAME consumed recovery code fails closed with 401 RECOVERY_CODE_INVALID
    await expectDomainError(
      authController.resetPasswordWithRecoveryCode(
        {
          email: 'ceo@minhchau-supply.vn',
          recoveryCode: firstCode,
          newPassword: 'AnotherPassword2026!',
        },
        createMockReq(),
        createMockRes().res,
      ),
      401,
      ErrorCode.RECOVERY_CODE_INVALID,
    );

    // Owner logs back in with new password + 2nd recovery code as 2FA code to get MFA-verified session
    const secondCode = ownerRecoveryCodes[1]!;
    const ownerRelogin = await authController.login(
      {
        email: 'ceo@minhchau-supply.vn',
        password: ownerCurrentPassword,
        totpCode: secondCode,
      },
      createMockReq(),
      createMockRes().res,
    );
    expect(ownerRelogin.data?.mfaRequired).toBe(false);
    expect(ownerRelogin.data?.user.mfaVerified).toBe(true);
    ownerAccessToken = ownerRelogin.data!.accessToken;

    // Regenerate 8 fresh emergency recovery codes
    const regenerated = await authController.regenerateMyRecoveryCodes(
      { currentPassword: ownerCurrentPassword },
      createMockReq({ headers: { authorization: `Bearer ${ownerAccessToken}` } }),
    );
    expect(regenerated.data?.emergencyRecoveryCodes).toHaveLength(8);
    expect(regenerated.data?.emergencyRecoveryCodes).not.toEqual(ownerRecoveryCodes);

    // Old unused code (#3) is now invalidated
    await expectDomainError(
      authController.resetPasswordWithRecoveryCode(
        {
          email: 'ceo@minhchau-supply.vn',
          recoveryCode: ownerRecoveryCodes[2]!,
          newPassword: 'ShouldNotWork2026!',
        },
        createMockReq(),
        createMockRes().res,
      ),
      401,
      ErrorCode.RECOVERY_CODE_INVALID,
    );

    // Verify SHA-256 audit hash chain integrity & zero secret leakage across all audit_logs
    const chainCheck = await auditService.verifyChainIntegrity();
    expect(chainCheck.valid).toBe(true);
    expect(chainCheck.checkedCount).toBeGreaterThanOrEqual(8);

    const allAudits = await pgClient.query('SELECT * FROM audit_logs');
    const serializedAudits = JSON.stringify(allAudits.rows);
    expect(serializedAudits).not.toContain('sepay_live_secret_token_9876');
    expect(serializedAudits).not.toContain('payos_checksum_secret_5432');
    expect(serializedAudits).not.toContain('abcd1234efgh5678');
    expect(serializedAudits).not.toContain('GOCSPX_live_google_secret_7788');
    expect(serializedAudits).not.toContain('ghn_live_tok_abcd');
    for (const code of regenerated.data!.emergencyRecoveryCodes) {
      expect(serializedAudits).not.toContain(code);
    }
  });
});
