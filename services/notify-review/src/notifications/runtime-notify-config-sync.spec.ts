import { describe, expect, it, vi } from 'vitest';
import type nodemailer from 'nodemailer';
import {
  AgencySettingGroup,
  DecryptedAgencyRuntimeSnapshotSchema,
  ErrorCode,
} from '@atelier/contracts';
import { loadNotifyReviewConfig } from '../config/env';
import type { NotifyDbService } from '../db/notify-db.service';
import { NotificationService } from './notification.service';
import type { NotifyDlqService } from './notify-dlq.service';
import { RuntimeNotifyConfigSyncService } from './runtime-notify-config-sync.service';
import { RuntimeNotifyConfigController } from './runtime-notify-config.controller';
import { ZaloZnsClient } from './zalo-zns.client';

describe('RuntimeNotifyConfigSyncService & RuntimeNotifyConfigController (:4008 0s Hot-Reload)', () => {
  function createHarness() {
    const config = loadNotifyReviewConfig();
    config.nodeEnv = 'test';
    config.internalServiceSecret = 'Notify_HotSync_Secret_2026!';
    config.infra.smtpHost = '127.0.0.1';
    config.infra.smtpPort = 1025;
    config.infra.smtpSecure = false;
    delete config.infra.smtpUser;
    delete config.infra.smtpPass;
    config.zaloZns.appId = null;
    config.zaloZns.secretKey = null;
    config.zaloZns.refreshToken = null;
    config.zaloZns.accessToken = null;

    const insertedEmails: Array<{ from: string; to: string; subject: string }> = [];
    const mockDb = {
      query: vi.fn(async () => ({ rows: [{ id: 'log-1' }] })),
    } as unknown as NotifyDbService;
    const mockDlq = {
      publishFailedZnsToDlq: vi.fn(async () => false),
    } as unknown as NotifyDlqService;

    const zaloClient = new ZaloZnsClient(config);
    const notificationService = new NotificationService(
      config,
      mockDb,
      zaloClient,
      mockDlq,
    );
    const syncService = new RuntimeNotifyConfigSyncService(
      config,
      notificationService,
      zaloClient,
    );
    const controller = new RuntimeNotifyConfigController(config, syncService);

    return {
      config,
      zaloClient,
      notificationService,
      syncService,
      controller,
      insertedEmails,
    };
  }

  it('enforces constant-time x-internal-secret and skips startup auto-fetch in test mode', async () => {
    const { syncService, controller } = createHarness();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await syncService.onModuleInit();
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();

    await expect(controller.applyRuntimeConfig({}, {})).rejects.toThrow(
      /x-internal-secret/i,
    );
    await expect(
      controller.applyRuntimeConfig({}, { 'x-internal-secret': 'bad-secret' }),
    ).rejects.toThrow(/x-internal-secret/i);
    await expect(
      controller.probeRuntimeConfig(
        { group: AgencySettingGroup.OMNICHANNEL, provider: 'zalo_zns' },
        { 'x-internal-secret': 'bad-secret' },
      ),
    ).rejects.toThrow(/x-internal-secret/i);
  });

  it('hot-swaps NotificationService SMTP transporter + ZaloZnsClient tokens, and clears ZNS tokens when zaloZnsEnabled === false', async () => {
    const { config, zaloClient, notificationService, syncService } = createHarness();

    const sentWithSwappedTransport: Array<Record<string, unknown>> = [];
    const createdTransportOpts: Array<Record<string, unknown>> = [];
    const closeSpy = vi.fn();
    const fakeTransportFactory = vi.fn((opts: Record<string, unknown>) => {
      createdTransportOpts.push(opts);
      return {
        sendMail: vi.fn(async (mailOpts: Record<string, unknown>) => {
          sentWithSwappedTransport.push(mailOpts);
          return { messageId: 'msg-live-1' };
        }),
        verify: vi.fn(async () => true),
        close: closeSpy,
      };
    }) as unknown as typeof nodemailer.createTransport;

    const liveSnapshot = DecryptedAgencyRuntimeSnapshotSchema.parse({
      legal_einvoice: {},
      payment_banking: {},
      shipping_warehouse: {},
      omnichannel: {
        publicWebhookBaseUrl: 'https://shop.minhanh.vn',
        zaloZnsEnabled: true,
        zaloZnsAppId: '4455667788',
        zaloZnsSecretKey: 'ZaloSecretKey2026!',
        zaloZnsRefreshToken: 'ZaloRefreshToken2026!',
        zaloZnsAccessToken: 'ZaloStaticAccessToken_Live_2026_Valid',
        zaloZnsTemplateOrderConfirmed: 'tmpl_ma_confirmed_01',
        zaloZnsTemplateOrderShipped: 'tmpl_ma_shipped_02',
        zaloZnsTemplateRmaUpdate: 'tmpl_ma_rma_03',
      },
      email_oauth: {
        emailMode: 'LIVE_SMTP',
        smtpPreset: 'GMAIL',
        smtpHost: 'smtp.gmail.com',
        smtpPort: 465,
        smtpSecure: true,
        smtpUser: 'cskh@minhanh.vn',
        smtpPass: 'abcd efgh ijkl mnop',
        smtpFromName: 'Minh Anh Luxury CSKH',
        smtpFromEmail: 'cskh@minhanh.vn',
      },
      generatedAt: new Date().toISOString(),
    });

    const appliedLive = await syncService.applySnapshot(
      { snapshot: liveSnapshot },
      fakeTransportFactory,
    );

    expect(appliedLive.applied).toBe(true);
    expect(config.infra.smtpHost).toBe('smtp.gmail.com');
    expect(config.infra.smtpPort).toBe(465);
    expect(config.infra.smtpSecure).toBe(true);
    expect(config.infra.smtpUser).toBe('cskh@minhanh.vn');
    expect(config.infra.smtpPass).toBe('abcdefghijklmnop');
    expect((createdTransportOpts[0]?.auth as { pass?: string } | undefined)?.pass).toBe(
      'abcdefghijklmnop',
    );
    expect(config.infra.smtpFrom).toBe('Minh Anh Luxury CSKH <cskh@minhanh.vn>');
    expect(zaloClient.isLiveConfigured()).toBe(true);
    expect(zaloClient.resolveTemplateId('ORDER_CONFIRMED_VI')).toBe(
      'tmpl_ma_confirmed_01',
    );

    // Send transactional email -> uses newly hot-swapped transporter & updated From header!
    await notificationService.sendSmtpAndLog({
      eventId: 'evt-hotswap-smtp-1',
      recipient: 'vip@customer.vn',
      subject: 'Xác nhận đơn hàng',
      html: '<p>Xin chào</p>',
      text: 'Xin chào',
      templateCode: 'ORDER_CONFIRMED_VI',
      payload: { orderCode: 'ORD-001' },
      correlationId: 'corr-notify-1',
    });
    expect(sentWithSwappedTransport).toHaveLength(1);
    expect(sentWithSwappedTransport[0]?.from).toBe(
      'Minh Anh Luxury CSKH <cskh@minhanh.vn>',
    );

    // Turn off zaloZnsEnabled & revert emailMode to LOCAL_MAILBOX -> retires live transporter & clears ZNS tokens in memory
    const fallbackSnapshot = DecryptedAgencyRuntimeSnapshotSchema.parse({
      ...liveSnapshot,
      omnichannel: {
        ...liveSnapshot.omnichannel,
        zaloZnsEnabled: false,
      },
      email_oauth: {
        ...liveSnapshot.email_oauth,
        emailMode: 'LOCAL_MAILBOX',
      },
    });

    const appliedFallback = await syncService.applySnapshot(
      fallbackSnapshot,
      fakeTransportFactory,
    );
    expect(closeSpy).toHaveBeenCalled();
    expect(appliedFallback.zaloZns.liveConfigured).toBe(false);
    expect(appliedFallback.zaloZns.deliveryMode).toBe('LOCAL_SANDBOX_DRYRUN');
    expect(config.zaloZns.accessToken).toBeNull();
    expect(config.zaloZns.refreshToken).toBeNull();
    expect(config.zaloZns.secretKey).toBeNull();
    expect(config.infra.smtpHost).toBe('127.0.0.1');
    expect(config.infra.smtpUser).toBeUndefined();
    expect(config.infra.smtpPass).toBeUndefined();
  });

  it('probes zalo_zns and smtp cleanly without mutating live config and scrubs SMTP password from error details', async () => {
    const { config, syncService, controller } = createHarness();

    // 1. Zalo ZNS enabled without tokens -> fails cleanly
    const failedZns = await controller.probeRuntimeConfig(
      {
        group: AgencySettingGroup.OMNICHANNEL,
        provider: 'zalo_zns',
        candidatePayload: {
          zaloZnsEnabled: true,
          zaloZnsAppId: '',
          zaloZnsAccessToken: '',
        },
      },
      { 'x-internal-secret': config.internalServiceSecret },
    );
    expect(failedZns.data?.ok).toBe(false);
    expect(failedZns.data?.errorCode).toBe(ErrorCode.INTEGRATION_VERIFY_FAILED);

    // 2. Zalo ZNS enabled with valid static token & templates -> succeeds without mutating live config
    const okZns = await controller.probeRuntimeConfig(
      {
        group: AgencySettingGroup.OMNICHANNEL,
        provider: 'zalo_zns',
        candidatePayload: {
          zaloZnsEnabled: true,
          zaloZnsAccessToken: 'ZaloValidProbeAccessToken_2026',
          zaloZnsTemplateOrderConfirmed: 'tmpl_1',
          zaloZnsTemplateOrderShipped: 'tmpl_2',
          zaloZnsTemplateRmaUpdate: 'tmpl_3',
        },
      },
      { 'x-internal-secret': config.internalServiceSecret },
    );
    expect(okZns.data?.ok).toBe(true);
    expect(config.zaloZns.accessToken).toBeNull();

    // 3. SMTP probe failure scrubs secret password from errorDetail and keeps live SMTP host untouched
    const secretAppPass = 'SuperSecretAppPass16!';
    const failingFactory = vi.fn(() => ({
      verify: vi.fn(async () => {
        throw new Error(`535 Authentication failed for pass ${secretAppPass}`);
      }),
      sendMail: vi.fn(),
      close: vi.fn(),
    })) as unknown as typeof nodemailer.createTransport;

    const failedSmtp = await syncService.probeIntegration(
      {
        group: AgencySettingGroup.EMAIL_OAUTH,
        provider: 'smtp',
        candidatePayload: {
          emailMode: 'LIVE_SMTP',
          smtpHost: 'smtp.gmail.com',
          smtpPort: 465,
          smtpSecure: true,
          smtpUser: 'owner@agency.vn',
          smtpPass: secretAppPass,
        },
      },
      failingFactory,
    );

    expect(failedSmtp.ok).toBe(false);
    expect(failedSmtp.errorDetail).toBe('SMTP_AUTH_FAILED');
    expect(failedSmtp.errorDetail).not.toContain(secretAppPass);
    expect(failedSmtp.errorDetail).not.toContain('535 Authentication failed');
    expect(config.infra.smtpHost).toBe('127.0.0.1');
  });

  it('V-19: blocks internal/loopback/metadata hosts and disallowed ports on LIVE_SMTP probe in production without leaking raw TCP banners', async () => {
    const { config, syncService } = createHarness();
    config.nodeEnv = 'production';
    const shouldNotConnect = vi.fn(() => {
      throw new Error('Transport factory must not be invoked for SSRF-blocked target');
    }) as unknown as typeof nodemailer.createTransport;

    for (const blockedTarget of [
      { smtpHost: '127.0.0.1', smtpPort: 587 },
      { smtpHost: 'localhost', smtpPort: 465 },
      { smtpHost: '169.254.169.254', smtpPort: 587 },
      { smtpHost: '10.0.0.5', smtpPort: 587 },
      { smtpHost: '::1', smtpPort: 587 },
      { smtpHost: 'smtp.gmail.com', smtpPort: 6379 },
    ]) {
      const res = await syncService.probeIntegration(
        {
          group: AgencySettingGroup.EMAIL_OAUTH,
          provider: 'smtp',
          candidatePayload: {
            emailMode: 'LIVE_SMTP',
            smtpHost: blockedTarget.smtpHost,
            smtpPort: blockedTarget.smtpPort,
            smtpSecure: false,
            smtpUser: 'owner@agency.vn',
            smtpPass: 'AppPassword16Char!',
          },
        },
        shouldNotConnect,
      );
      expect(res.ok).toBe(false);
      expect(shouldNotConnect).not.toHaveBeenCalled();
    }

    // Non-production keeps localhost/127.0.0.1 Mailpit exception for LIVE_SMTP dev testing
    config.nodeEnv = 'development';
    const devMailpitFactory = vi.fn(() => ({
      verify: vi.fn(async () => true),
      sendMail: vi.fn(),
      close: vi.fn(),
    })) as unknown as typeof nodemailer.createTransport;
    const devRes = await syncService.probeIntegration(
      {
        group: AgencySettingGroup.EMAIL_OAUTH,
        provider: 'smtp',
        candidatePayload: {
          emailMode: 'LIVE_SMTP',
          smtpHost: '127.0.0.1',
          smtpPort: 1025,
          smtpSecure: false,
          smtpUser: 'dev@agency.vn',
          smtpPass: 'DevMailpitPass123!',
        },
      },
      devMailpitFactory,
    );
    expect(devRes.ok).toBe(true);
    expect(devMailpitFactory).toHaveBeenCalledTimes(1);
  });

  it('falls back to local Mailpit (127.0.0.1:1025) on external SMTP error in development, and marks FAILED in production', async () => {
    const { config, notificationService } = createHarness();
    const deliveredHosts: string[] = [];
    const mockFactory = vi.fn((opts: { host?: string }) => ({
      sendMail: vi.fn(async () => {
        const host = String(opts.host ?? '');
        if (host === 'smtp.gmail.com') {
          throw new Error('535-5.7.8 Username and Password not accepted');
        }
        deliveredHosts.push(host);
        return { messageId: 'mailpit-dev-ok' };
      }),
      close: vi.fn(),
    })) as unknown as typeof nodemailer.createTransport;

    config.nodeEnv = 'development';
    notificationService.applyRuntimeSmtpConfig(
      {
        emailMode: 'LIVE_SMTP',
        smtpHost: 'smtp.gmail.com',
        smtpPort: 587,
        smtpSecure: false,
        smtpUser: 'owner@tryvibe.vn',
        smtpPass: 'abcd efgh ijkl mnop',
      },
      mockFactory,
    );

    const devRes = await notificationService.sendSmtpAndLog({
      eventId: 'evt-dev-mailpit-fallback',
      recipient: 'buyer@tryvibe.vn',
      subject: 'Đơn hàng mới',
      html: '<p>Cảm ơn</p>',
      text: 'Cảm ơn',
      templateCode: 'ORDER_CONFIRMED_VI',
      payload: { orderCode: 'ORD-DEV-1' },
      correlationId: 'corr-dev-1',
    });
    expect(devRes.emailStatus).toBe('SENT');
    expect(deliveredHosts).toEqual(['127.0.0.1']);

    config.nodeEnv = 'production';
    const prodRes = await notificationService.sendSmtpAndLog({
      eventId: 'evt-prod-strict-fail',
      recipient: 'buyer@tryvibe.vn',
      subject: 'Đơn hàng mới',
      html: '<p>Cảm ơn</p>',
      text: 'Cảm ơn',
      templateCode: 'ORDER_CONFIRMED_VI',
      payload: { orderCode: 'ORD-PROD-1' },
      correlationId: 'corr-prod-1',
    });
    expect(prodRes.emailStatus).toBe('FAILED');
    expect(deliveredHosts).toEqual(['127.0.0.1']);
  });

  it('R2-M01 + R2-M04b: blocks SSRF LIVE_SMTP targets inside applyRuntimeSmtpConfig / applySnapshot and enforces APP_ENV=production fail-closed', async () => {
    const { config, notificationService, syncService } = createHarness();
    config.nodeEnv = 'production';

    expect(() =>
      notificationService.applyRuntimeSmtpConfig({
        emailMode: 'LIVE_SMTP',
        smtpHost: '127.0.0.1',
        smtpPort: 587,
        smtpSecure: false,
        smtpUser: 'u@tryvibe.vn',
        smtpPass: 'pass',
      }),
    ).toThrow(/SSRF_BLOCKED_SMTP/);

    expect(() =>
      notificationService.applyRuntimeSmtpConfig({
        emailMode: 'LIVE_SMTP',
        smtpHost: 'atelier-redis',
        smtpPort: 6379,
        smtpSecure: false,
        smtpUser: 'u@tryvibe.vn',
        smtpPass: 'pass',
      }),
    ).toThrow(/DISALLOWED_SMTP_PORT|SSRF_BLOCKED_SMTP/);

    await expect(
      syncService.applySnapshot({
        snapshot: {
          email_oauth: {
            emailMode: 'LIVE_SMTP',
            smtpPreset: 'CUSTOM',
            smtpHost: '169.254.169.254',
            smtpPort: 587,
            smtpSecure: false,
            smtpUser: 'u@tryvibe.vn',
            smtpPass: 'pass',
            smtpFromName: 'TryVibe',
            smtpFromEmail: 'no-reply@tryvibe.local',
          },
        },
      }),
    ).rejects.toThrow();
  });
});
