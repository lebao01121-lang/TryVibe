import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type nodemailer from 'nodemailer';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createIsolatedPgClient,
  ensureOutboxAndProcessedEventsSchema,
  verifySignedEmailOrderViewToken,
  type AtelierDbClient,
  type AtelierDbExecutor,
} from '@atelier/db-client';
import type { NotifyReviewConfig } from '../config/env';
import type { NotifyDbService } from '../db/notify-db.service';
import { MarketingPolicyGuard } from '../marketing/marketing-policy.guard';
import { RemarketingAutomationService } from '../marketing/remarketing-automation.service';
import { InternalNotifyController } from './internal-notify.controller';
import {
  isCskhInternalWhisperMessage,
  NotificationService,
} from './notification.service';
import type { NotifyDlqService } from './notify-dlq.service';
import { RuntimeNotifyConfigSyncService } from './runtime-notify-config-sync.service';
import { RuntimeNotifyConfigController } from './runtime-notify-config.controller';
import type { ZaloZnsClient } from './zalo-zns.client';

const FORBIDDEN_ENGLISH_EYEBROWS = [
  'Order Confirmed',
  'Pack Photo Proof',
  'RMA Update',
  'B2B Procurement',
  'Official Receipt',
  'Order Cancellation Refund',
  'RMA Refund Approved',
  'Private Editorial',
  'Flash Sale Alert',
  'Price Drop',
  'Back In Stock',
  'Verified Fit Review',
  'VIP Private Offer',
];

describe('Notify-Review Transactional, CSKH Anti-Spam & Live Broadcast Email Workflows', () => {
  let pg: AtelierDbClient;
  let tempRoot: string;
  let config: NotifyReviewConfig;
  let notifications: NotificationService;
  let remarketing: RemarketingAutomationService;
  let controller: InternalNotifyController;
  let runtimeConfigController: RuntimeNotifyConfigController;
  let sentMails: nodemailer.SendMailOptions[];

  beforeAll(async () => {
    tempRoot = path.resolve(
      __dirname,
      `../../../../.project-data/tmp/pglite-notify-a2a3-${randomUUID().slice(0, 8)}`,
    );
    pg = await createIsolatedPgClient({
      databaseUrl: 'postgresql://localhost/notify_db_a2a3',
      dbName: 'notify_db_a2a3',
      dataDirRoot: tempRoot,
      forcePglite: true,
    });
    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../db/schema.sql'), 'utf8');
    await pg.exec(schemaSql);
    await ensureOutboxAndProcessedEventsSchema(pg);

    config = {
      serviceName: '@atelier/notify-review',
      boundedContext: 'notify-review',
      port: 4008,
      nodeEnv: 'test',
      internalServiceSecret: 'test-internal-secret',
      database: {
        envVar: 'NOTIFY_DATABASE_URL',
        url: 'postgresql://localhost/notify_db',
        configured: false,
        targetDatabase: 'notify_db',
        host: '127.0.0.1',
        port: 5432,
      },
      redis: { url: 'redis://localhost:6379', configured: false },
      zaloZns: {
        appId: null,
        secretKey: null,
        refreshToken: null,
        accessToken: null,
        apiUrl: 'https://zalo.test',
        oauthUrl: 'https://oauth.zalo.test',
        timeoutMs: 3000,
        templates: {
          orderConfirmed: 'T1',
          orderPacked: 'T2',
          orderShipped: 'T3',
          rmaUpdate: 'T4',
          poSubmitted: 'T5',
        },
      },
      infra: {
        smtpHost: '127.0.0.1',
        smtpPort: 1025,
        smtpSecure: false,
        mailpitUiPort: 8025,
        smtpFrom: 'TryVibe Fashion Store <lebao01121@gmail.com>',
        mailpitConfigured: true,
        rabbitmqUrl: 'amqp://localhost:5672',
        rabbitmqConfigured: false,
        catalogServiceUrl: 'http://127.0.0.1:4002',
        orderRmaServiceUrl: 'http://127.0.0.1:4006',
        authCustomerServiceUrl: 'http://auth.mock.local:4001',
        storefrontUrl: 'http://localhost:3000',
        bffUrl: 'http://localhost:4000',
      },
      ollama: {
        baseUrl: 'http://127.0.0.1:11434',
        fastModel: 'qwen3.5:4b',
        keepAlive: '5m',
        sentimentTimeoutMs: 5000,
      },
    };

    const dbService = {
      isReady: () => true,
      query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
        pg.query<T>(sql, params),
      exec: (sql: string) => pg.exec(sql),
      transaction: <T>(fn: (tx: AtelierDbExecutor) => Promise<T>) => pg.transaction(fn),
    } as unknown as NotifyDbService;

    const znsClient = {
      sendTemplateMessage: vi.fn(async () => ({
        status: 'LOCAL_SANDBOX',
        deliveryMode: 'LOCAL_SANDBOX_DRYRUN',
        providerMessageId: 'zns-mock-1',
        errorCode: null,
        errorMessage: null,
        retryCount: 0,
        shouldDeadLetter: false,
        normalizedPhone: '84901234567',
        templateId: 'T1',
        formattedPayload: {},
      })),
    } as unknown as ZaloZnsClient;

    const dlqService = {
      publishFailedZnsToDlq: vi.fn(async () => false),
    } as unknown as NotifyDlqService;

    sentMails = [];
    notifications = new NotificationService(config, dbService, znsClient, dlqService);
    notifications.applyRuntimeSmtpConfig(
      {
        emailMode: 'LOCAL_MAILBOX',
        smtpHost: '127.0.0.1',
        smtpPort: 1025,
        smtpSecure: false,
        smtpFromName: 'TryVibe Fashion Store',
        smtpFromEmail: 'lebao01121@gmail.com',
      },
      (() =>
        ({
          sendMail: vi.fn(async (opts: nodemailer.SendMailOptions) => {
            sentMails.push(opts);
            return { messageId: `<${randomUUID()}@tryvibe>` };
          }),
          close: vi.fn(),
        }) as unknown as nodemailer.Transporter) as unknown as typeof nodemailer.createTransport,
    );

    const policyGuard = new MarketingPolicyGuard(dbService);
    remarketing = new RemarketingAutomationService(config, dbService, policyGuard, notifications);
    controller = new InternalNotifyController(config, notifications, remarketing);
    const runtimeSync = new RuntimeNotifyConfigSyncService(config, notifications, znsClient);
    runtimeConfigController = new RuntimeNotifyConfigController(config, runtimeSync);
  });

  afterAll(async () => {
    remarketing?.onModuleDestroy?.();
    await pg?.close?.();
    fs.rmSync(tempRoot, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  const headers = { 'x-internal-secret': 'test-internal-secret' };

  it('dispatches all 6 Order & RMA lifecycle emails idempotently with 100% Vietnamese eyebrows', async () => {
    sentMails.length = 0;

    const pending = await controller.notifyOrderPaymentPending(
      {
        orderCode: 'TV-ORD-9001',
        customerEmail: 'buyer@tryvibe.vn',
        customerName: 'Lê Hoàng Nam',
        grandTotalVnd: 1290000,
        paymentMethod: 'VIETQR',
        items: [{ productName: 'Áo Polo Pique Nam', sizeCode: 'L', qty: 1, unitPriceVnd: 1290000 }],
      },
      headers,
    );
    expect(pending.data?.templateCode).toBe('ORDER_PAYMENT_PENDING_VI');
    expect(pending.data?.emailStatus).toBe('SENT');

    const pendingDup = await controller.notifyOrderPaymentPending(
      {
        orderCode: 'TV-ORD-9001',
        customerEmail: 'buyer@tryvibe.vn',
        grandTotalVnd: 1290000,
      },
      headers,
    );
    expect(pendingDup.data?.emailStatus).toBe('DEDUPLICATED');

    const shipped = await controller.notifyOrderShipped(
      {
        orderCode: 'TV-ORD-9001',
        customerEmail: 'buyer@tryvibe.vn',
        carrier: 'Giao Hàng Nhanh (GHN)',
        trackingCode: 'GHN888999',
      },
      headers,
    );
    expect(shipped.data?.templateCode).toBe('ORDER_SHIPPED_VI');
    expect(shipped.data?.emailStatus).toBe('SENT');

    const delivered = await controller.notifyOrderDelivered(
      {
        orderCode: 'TV-ORD-9001',
        customerEmail: 'buyer@tryvibe.vn',
        customerName: 'Lê Hoàng Nam',
        deliveredAt: '2026-12-29T09:00:00.000Z',
      },
      headers,
    );
    expect(delivered.data?.enrolled).toBe(true);
    expect(delivered.data?.deliveryEmailStatus).toBe('SENT');

    const rmaReq = await controller.notifyRmaRequested(
      {
        rmaId: randomUUID(),
        rmaCode: 'RMA-9001',
        orderCode: 'TV-ORD-9001',
        rmaType: 'EXCHANGE',
        customerEmail: 'buyer@tryvibe.vn',
        reason: 'Đổi từ size L sang XL',
      },
      headers,
    );
    expect(rmaReq.data?.templateCode).toBe('RMA_REQUESTED_VI');
    expect(rmaReq.data?.emailStatus).toBe('SENT');

    const rmaApp = await controller.notifyRmaApproved(
      {
        rmaId: randomUUID(),
        rmaCode: 'RMA-9001',
        orderCode: 'TV-ORD-9001',
        exchangeMode: 'INSTANT_SWAP',
        returnTrackingCode: 'RET-123',
        exchangeTrackingCode: 'EXC-456',
        customerEmail: 'buyer@tryvibe.vn',
      },
      headers,
    );
    expect(rmaApp.data?.templateCode).toBe('RMA_APPROVED_VI');
    expect(rmaApp.data?.emailStatus).toBe('SENT');

    const refund = await controller.notifyOrderRefund(
      {
        orderCode: 'TV-ORD-9001',
        rmaId: 'RMA-9001',
        customerEmail: 'buyer@tryvibe.vn',
        refundAmountVnd: 1290000,
        sourceEvent: 'rma.refund_approved',
      },
      headers,
    );
    expect(refund.data?.emailStatus).toBe('SENT');

    expect(sentMails.length).toBe(6);
    for (const mail of sentMails) {
      const html = String(mail.html ?? '');
      for (const eng of FORBIDDEN_ENGLISH_EYEBROWS) {
        expect(html).not.toContain(eng);
      }
    }
  });

  it('blocks CSKH @TryVibe AI / INTERNAL_WHISPER messages and enforces 15-minute session reply cooldown', async () => {
    expect(isCskhInternalWhisperMessage('@TryVibe AI tóm tắt đơn hàng giúp tôi')).toBe(true);
    expect(isCskhInternalWhisperMessage('Ghi chú [INTERNAL_WHISPER] kiểm kho')).toBe(true);
    expect(isCskhInternalWhisperMessage('Dạ shop đã kiểm tra đơn giúp anh ạ')).toBe(false);

    sentMails.length = 0;

    // 1. Internal whisper MUST be completely suppressed (0 emails sent)
    const whisperRes = await controller.notifyCskhSupport(
      {
        sessionId: 'sess-cskh-01',
        eventType: 'AGENT_REPLIED',
        customerEmail: 'chat.guest@tryvibe.vn',
        agentName: 'Chuyên viên Lan',
        messagePreview: '@TryVibe AI gợi ý mã đền bù cho khách này',
      },
      headers,
    );
    expect(whisperRes.data?.emailStatus).toBe('SKIPPED');
    expect(sentMails).toHaveLength(0);

    // 2. First public reply sends 1 email; immediate 2nd public reply in same 15m window deduplicates
    const reply1 = await controller.notifyCskhSupport(
      {
        sessionId: 'sess-cskh-01',
        eventType: 'AGENT_REPLIED',
        customerEmail: 'chat.guest@tryvibe.vn',
        agentName: 'Chuyên viên Lan',
        messagePreview: 'Dạ em đã kiểm tra kiện hàng của anh đang ở bưu cục Quận 1 ạ.',
      },
      headers,
    );
    expect(reply1.data?.emailStatus).toBe('SENT');
    expect(reply1.data?.eventId).toMatch(/^cskh-reply:sess-cskh-01:\d+$/);

    const reply2 = await controller.notifyCskhSupport(
      {
        sessionId: 'sess-cskh-01',
        eventType: 'AGENT_REPLIED',
        customerEmail: 'chat.guest@tryvibe.vn',
        agentName: 'Chuyên viên Lan',
        messagePreview: 'Bưu tá sẽ gọi anh trước 15 giờ chiều nay nhé ạ!',
      },
      headers,
    );
    expect(reply2.data?.emailStatus).toBe('DEDUPLICATED');
    expect(sentMails).toHaveLength(1);

    // 3. Handover, Compensation & Resolved milestones each deliver cleanly
    const comp = await controller.notifyCskhSupport(
      {
        sessionId: 'sess-cskh-01',
        eventType: 'COMPENSATION_GRANTED',
        customerEmail: 'chat.guest@tryvibe.vn',
        voucherCode: 'CARE50K',
        discountLabel: 'Giảm 50.000₫',
        loyaltyPoints: 30,
      },
      headers,
    );
    expect(comp.data?.emailStatus).toBe('SENT');
    expect(String(sentMails[1]?.html)).toContain('CARE50K');
  });

  it('previews dryRunCountOnly and dispatches Flash Sale & Promotion broadcasts with tier filter and idempotency', async () => {
    const mockCustomers = [
      { userId: randomUUID(), email: 'c1@tryvibe.vn', phone: null, fullName: 'Khách 1', loyaltyTier: 'MEMBER' },
      { userId: randomUUID(), email: 'c2@tryvibe.vn', phone: null, fullName: 'Khách 2', loyaltyTier: 'MEMBER' },
      { userId: randomUUID(), email: 'vip1@tryvibe.vn', phone: null, fullName: 'VIP Bạc 1', loyaltyTier: 'SILVER' },
    ];

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (urlInput) => {
      const urlStr = String(urlInput);
      const parsedUrl = new URL(urlStr);
      const minTier = parsedUrl.searchParams.get('minLoyaltyTier');
      const filtered =
        minTier === 'SILVER'
          ? mockCustomers.filter((c) => c.loyaltyTier === 'SILVER')
          : minTier === 'DIAMOND'
            ? []
            : mockCustomers;
      return new Response(JSON.stringify({ success: true, data: filtered }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    try {
      sentMails.length = 0;

      // 1. Dry-run Flash Sale preview -> exact count 3, 0 emails sent
      const fsPreview = await controller.notifyFlashSaleBroadcast(
        {
          flashSaleId: 'fs-tet-2027',
          code: 'FS-TET',
          name: 'Flash Sale Đón Xuân',
          startsAt: '2026-12-29T10:00:00.000Z',
          endsAt: '2026-12-30T10:00:00.000Z',
          bypassQuietHours: true,
          dryRunCountOnly: true,
          items: [
            {
              productName: 'Áo Khoác Bomber Nam',
              imageUrl: '/storage/atelier-public/products/bomber.webp',
              regularPriceVnd: 890000,
              flashPriceVnd: 590000,
            },
          ],
        },
        headers,
      );
      expect(fsPreview.data?.totalTargeted).toBe(3);
      expect(fsPreview.data?.sentCount).toBe(0);
      expect(sentMails).toHaveLength(0);

      // 2. Live Flash Sale send -> 3 emails sent; immediate replay -> 0 duplicate emails
      const fsLive = await controller.notifyFlashSaleBroadcast(
        {
          flashSaleId: 'fs-tet-2027',
          code: 'FS-TET',
          name: 'Flash Sale Đón Xuân',
          startsAt: '2026-12-29T10:00:00.000Z',
          endsAt: '2026-12-30T10:00:00.000Z',
          bypassQuietHours: true,
          dryRunCountOnly: false,
          items: [
            {
              productName: 'Áo Khoác Bomber Nam',
              imageUrl: '/storage/atelier-public/products/bomber.webp',
              regularPriceVnd: 890000,
              flashPriceVnd: 590000,
            },
          ],
        },
        headers,
      );
      expect(fsLive.data?.totalTargeted).toBe(3);
      expect(fsLive.data?.sentCount).toBe(3);
      expect(sentMails).toHaveLength(3);

      const fsReplay = await controller.notifyFlashSaleBroadcast(
        {
          flashSaleId: 'fs-tet-2027',
          code: 'FS-TET',
          name: 'Flash Sale Đón Xuân',
          startsAt: '2026-12-29T10:00:00.000Z',
          endsAt: '2026-12-30T10:00:00.000Z',
          bypassQuietHours: true,
          items: [],
        },
        headers,
      );
      expect(fsReplay.data?.sentCount).toBe(0);
      expect(fsReplay.data?.suppressedCount).toBe(3);

      // 3. Promotion broadcast filtered to SILVER -> targets 1 SILVER user; DIAMOND -> targets 0
      const promoSilverPreview = await controller.notifyPromotionBroadcast(
        {
          promotionId: 'promo-silver-15',
          code: 'VIPSILVER15',
          name: 'Đặc quyền Thành viên VIP Bạc',
          discountLabelVi: 'Giảm 15% (tối đa 150.000₫)',
          minOrderVnd: 500000,
          minLoyaltyTier: 'SILVER',
          bypassQuietHours: true,
          dryRunCountOnly: true,
        },
        headers,
      );
      expect(promoSilverPreview.data?.totalTargeted).toBe(1);
      expect(promoSilverPreview.data?.sentCount).toBe(0);

      const promoDiamondPreview = await controller.notifyPromotionBroadcast(
        {
          promotionId: 'promo-diamond-25',
          code: 'DIAMOND25',
          name: 'Đặc quyền Kim Cương',
          discountLabelVi: 'Giảm 25%',
          minLoyaltyTier: 'DIAMOND',
          bypassQuietHours: true,
          dryRunCountOnly: true,
        },
        headers,
      );
      expect(promoDiamondPreview.data?.totalTargeted).toBe(0);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('learns HTTPS Dev Tunnel public-origin (-3001 -> -3000), honors vault publicStorefrontUrl, and embeds verifiable HMAC signed /don-hang/<code>?t= links in all order & RMA emails without 127.0.0.1:3000', async () => {
    // 1. Auto-learn public origin from Admin Dev Tunnel (-3001 -> -3000)
    const learnedRes = runtimeConfigController.applyPublicOrigin(
      { origin: 'https://tryvibe-demo-3001.asse.devtunnels.ms' },
      headers,
    );
    expect(learnedRes.data?.applied).toBe(true);
    expect(learnedRes.data?.learnedPublicOrigin).toBe(
      'https://tryvibe-demo-3000.asse.devtunnels.ms',
    );
    expect(notifications.resolveStorefrontBaseUrl()).toBe(
      'https://tryvibe-demo-3000.asse.devtunnels.ms',
    );

    // 2. Build signed customer order link & verify HMAC signature + anti-IDOR rejection
    const signedUrl = notifications.buildCustomerOrderEmailUrl(
      'TX-20264190F3',
      'lebao01121@gmail.com',
      { action: 'review' },
    );
    expect(signedUrl).toMatch(
      /^https:\/\/tryvibe-demo-3000\.asse\.devtunnels\.ms\/don-hang\/TX-20264190F3\?t=[0-9a-z]+\.[0-9a-f]{32}&action=review$/,
    );
    expect(signedUrl).not.toContain('127.0.0.1:3000');

    const parsedSigned = new URL(signedUrl);
    const token = parsedSigned.searchParams.get('t');
    expect(
      verifySignedEmailOrderViewToken({
        token,
        orderCode: 'TX-20264190F3',
        customerEmail: 'lebao01121@gmail.com',
        secret: config.internalServiceSecret,
      }),
    ).toBe(true);
    // Different orderCode (IDOR check) -> false
    expect(
      verifySignedEmailOrderViewToken({
        token,
        orderCode: 'TX-2026F24CDA',
        customerEmail: 'lebao01121@gmail.com',
        secret: config.internalServiceSecret,
      }),
    ).toBe(false);

    // 3. Dispatch order-confirmed, order-packed, rma-rejected & order-delivered and assert every email HTML contains /don-hang/<code>?t=
    sentMails.length = 0;
    await controller.notifyOrderConfirmed(
      {
        orderCode: 'TX-20264190F3',
        customerEmail: 'lebao01121@gmail.com',
        grandTotalVnd: 890000,
      },
      headers,
    );
    await controller.notifyOrderPacked(
      {
        orderCode: 'TX-20264190F3',
        customerEmail: 'lebao01121@gmail.com',
        packPhotoUrl: '/storage/atelier-public/orders/pack-1.webp',
      },
      headers,
    );
    await controller.notifyRmaRejected(
      {
        rmaId: randomUUID(),
        rmaCode: 'RMA-4190',
        orderCode: 'TX-20264190F3',
        customerEmail: 'lebao01121@gmail.com',
        reason: 'Quá hạn đổi trả',
      },
      headers,
    );
    await controller.notifyOrderDelivered(
      {
        eventId: 'order-delivered:TX-20264190F3:deeplink-check',
        orderCode: 'TX-20264190F3',
        customerEmail: 'lebao01121@gmail.com',
        deliveredAt: '2026-12-29T10:00:00.000Z',
      },
      headers,
    );

    expect(sentMails).toHaveLength(4);
    for (const m of sentMails) {
      const html = String(m.html ?? '');
      expect(html).toContain(
        'https://tryvibe-demo-3000.asse.devtunnels.ms/don-hang/TX-20264190F3?t=',
      );
      expect(html).not.toContain('127.0.0.1:3000');
    }
    expect(String(sentMails[2]?.html)).toContain('section=rma');
    expect(String(sentMails[3]?.html)).toContain('action=review');
  });
});
