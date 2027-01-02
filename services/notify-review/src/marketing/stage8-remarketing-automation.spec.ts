import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EVENT_NAMES } from '@atelier/contracts';
import {
  createIsolatedPgClient,
  ensureOutboxAndProcessedEventsSchema,
  type AtelierDbClient,
  type AtelierDbExecutor,
} from '@atelier/db-client';
import type { NotifyReviewConfig } from '../config/env';
import type { NotifyDbService } from '../db/notify-db.service';
import { NotifyMessagingLifecycleService } from '../messaging/notify-messaging.service';
import { NotificationService } from '../notifications/notification.service';
import type { NotifyDlqService } from '../notifications/notify-dlq.service';
import type { ZaloZnsClient } from '../notifications/zalo-zns.client';
import { validateAndSanitizeReviewPhotoUrls } from '../reviews/reviews.service';
import {
  evaluateVietnamQuietHours,
  MarketingPolicyGuard,
} from './marketing-policy.guard';
import {
  AUTOMATION_FLOW_CODES,
  RemarketingAutomationService,
} from './remarketing-automation.service';

function createNotifyConfig(): NotifyReviewConfig {
  return {
    serviceName: '@atelier/notify-review',
    boundedContext: 'notify-review',
    port: 4008,
    nodeEnv: 'test',
    internalServiceSecret: 'test-internal',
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
      timeoutMs: 3_000,
      templates: {
        orderConfirmed: 'TPL_CONFIRM',
        orderPacked: 'TPL_PACK',
        orderShipped: 'TPL_SHIP',
        rmaUpdate: 'TPL_RMA',
        poSubmitted: 'TPL_PO',
      },
    },
    infra: {
      smtpHost: '127.0.0.1',
      smtpPort: 1025,
      smtpSecure: false,
      mailpitUiPort: 8025,
      smtpFrom: 'TryVibe Fashion Store <noreply@tryvibe.local>',
      mailpitConfigured: false,
      rabbitmqUrl: 'amqp://localhost:5672',
      rabbitmqConfigured: false,
      catalogServiceUrl: 'http://127.0.0.1:4002',
      orderRmaServiceUrl: 'http://127.0.0.1:4006',
      storefrontUrl: 'http://localhost:3000',
      bffUrl: 'http://localhost:4000',
      authCustomerServiceUrl: 'http://127.0.0.1:4001',
      inventoryServiceUrl: 'http://127.0.0.1:4004',
      cartOutfitServiceUrl: 'http://127.0.0.1:4005',
      marketingTickIntervalMs: 60_000,
    },
    ollama: {
      baseUrl: 'http://127.0.0.1:11434',
      fastModel: 'qwen2.5:3b',
      keepAlive: '5m',
      sentimentTimeoutMs: 5_000,
    },
  };
}

function wrapNotifyDb(client: AtelierDbClient): NotifyDbService {
  return {
    isReady: () => true,
    query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
      client.query<T>(sql, params),
    exec: (sql: string) => client.exec(sql),
    transaction: <T>(fn: (tx: AtelierDbExecutor) => Promise<T>) => client.transaction(fn),
  } as unknown as NotifyDbService;
}

describe('Stage 8 Remarketing Automation — 6 Flows, Zero-PII Scarcity, MarketingPolicyGuard & Quiet Hours (Real PGlite — DoD #2)', () => {
  let pgClient: AtelierDbClient;
  let tempRoot: string;
  let policyGuard: MarketingPolicyGuard;
  let notificationService: NotificationService;
  let remarketing: RemarketingAutomationService;
  let messaging: NotifyMessagingLifecycleService;
  let sendMailSpy: ReturnType<typeof vi.fn>;
  let sendZnsSpy: ReturnType<typeof vi.fn>;

  // Daytime UTC+7 reference clock: 2026-08-15 10:00:00+07:00 = 2026-08-15T03:00:00.000Z
  const DAYTIME_VN = new Date('2026-08-15T03:00:00.000Z');

  beforeAll(async () => {
    tempRoot = path.resolve(
      __dirname,
      `../../../../.project-data/tmp/pglite-notify-s8-${randomUUID().slice(0, 8)}`,
    );
    pgClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://localhost/notify_db_s8',
      dbName: 'notify_db_s8',
      dataDirRoot: tempRoot,
      forcePglite: true,
    });

    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../db/schema.sql'), 'utf8');
    // Execute schema.sql TWICE to verify 100% DDL + seed idempotency
    await pgClient.exec(schemaSql);
    await ensureOutboxAndProcessedEventsSchema(pgClient);
    await pgClient.exec(schemaSql);

    const config = createNotifyConfig();
    const dbService = wrapNotifyDb(pgClient);

    sendZnsSpy = vi.fn(async () => ({
      ok: true,
      status: 'SENT',
      deliveryMode: 'MOCK',
      providerMessageId: `zns-${randomUUID().slice(0, 6)}`,
      errorCode: null,
      errorMessage: null,
      retryCount: 0,
      shouldDeadLetter: false,
    }));
    const znsClient = {
      sendTemplateMessage: sendZnsSpy,
    } as unknown as ZaloZnsClient;

    const dlqService = {
      publishFailedZnsToDlq: vi.fn(async () => false),
    } as unknown as NotifyDlqService;

    notificationService = new NotificationService(config, dbService, znsClient, dlqService);
    sendMailSpy = vi.fn(async () => ({ messageId: `msg-${randomUUID().slice(0, 6)}` }));
    (
      notificationService as unknown as {
        transporter: { sendMail: ReturnType<typeof vi.fn> };
      }
    ).transporter = { sendMail: sendMailSpy };

    policyGuard = new MarketingPolicyGuard(dbService);
    remarketing = new RemarketingAutomationService(
      config,
      dbService,
      policyGuard,
      notificationService,
    );
    messaging = new NotifyMessagingLifecycleService(
      config,
      dbService,
      notificationService,
      remarketing,
    );
  }, 90_000);

  afterAll(async () => {
    remarketing.stopScheduler();
    await messaging.shutdown();
    await pgClient.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('seeds all 6 default remarketing flows idempotently with expected delays', async () => {
    const flows = await remarketing.listAutomationFlows();
    expect(flows.map((f) => f.flowCode)).toEqual([...AUTOMATION_FLOW_CODES]);

    const byCode = new Map(flows.map((f) => [f.flowCode, f]));
    expect(byCode.get('ABANDONED_CART')?.delayMinutes).toBe(60);
    expect(byCode.get('TRYON_SCARCITY_2H')?.delayMinutes).toBe(120);
    expect(byCode.get('BACK_IN_STOCK')?.delayMinutes).toBe(0);
    expect(byCode.get('WISHLIST_PRICE_DROP')?.delayMinutes).toBe(0);
    expect(byCode.get('POST_DELIVERY_REVIEW')?.delayMinutes).toBe(4320);
    expect(byCode.get('VIP_WINBACK')?.delayMinutes).toBe(64800);
  });

  it('DoD #2 — executes all 6 remarketing flows cleanly with Zero-PII TRYON_SCARCITY_2H (stock 1..3), conversion tracking & 0 duplicates across repeated ticks', async () => {
    sendMailSpy.mockClear();
    sendZnsSpy.mockClear();

    // ------------------------------------------------------------------------
    // Flow 1: ABANDONED_CART (>1h Email w/ thumbnail; >24h ZNS if opt-in; CONVERTED on order)
    // ------------------------------------------------------------------------
    const cartUser1 = randomUUID();
    const cartUser2 = randomUUID();
    await remarketing.updateCustomerPreferences(cartUser2, {
      email: 'cart-zns@atelier.local',
      phone: '0909123456',
      marketingEmailOptIn: true,
      marketingZnsOptIn: true,
      maxMktPerWeek: 5,
    });

    const cartId1 = `cart-${randomUUID().slice(0, 8)}`;
    const cartId2 = `cart-${randomUUID().slice(0, 8)}`;

    const cartTick1 = await remarketing.runTick({
      now: DAYTIME_VN,
      flowCodes: ['ABANDONED_CART'],
      abandonedCarts: [
        {
          cartId: cartId1,
          userId: cartUser1,
          email: 'cart-1h@atelier.local',
          customerName: 'Nguyễn Minh Anh',
          updatedAt: new Date(DAYTIME_VN.getTime() - 90 * 60_000).toISOString(), // 1.5h ago
          subtotalVnd: 2_450_000,
          items: [
            {
              productName: 'Áo Sơ Mi Lụa Tơ Tằm Bảo Lộc',
              productSlug: 'ao-so-mi-lua-to-tam-bao-loc',
              imageUrl: 'http://127.0.0.1:9000/atelier-public/silk-shirt.webp',
              unitPriceVnd: 2_450_000,
            },
          ],
        },
        {
          cartId: cartId2,
          userId: cartUser2,
          email: 'cart-zns@atelier.local',
          phone: '0909123456',
          customerName: 'Trần Lan Phương',
          updatedAt: new Date(DAYTIME_VN.getTime() - 26 * 3600_000).toISOString(), // 26h ago
          subtotalVnd: 3_200_000,
          items: [{ productName: 'Đầm Midi Linen Phối Đai', unitPriceVnd: 3_200_000 }],
        },
      ],
    });

    expect(cartTick1.enrolledCount).toBe(3); // cart1 1h email + cart2 1h email + cart2 24h ZNS
    expect(cartTick1.dispatchedCount).toBe(3);
    expect(sendMailSpy).toHaveBeenCalledTimes(2);
    expect(sendZnsSpy).toHaveBeenCalledTimes(1);

    const firstCartHtml = String(sendMailSpy.mock.calls[0]?.[0]?.html ?? '');
    expect(firstCartHtml).toContain('http://127.0.0.1:9000/atelier-public/silk-shirt.webp');

    // Repeated tick with IDENTICAL abandoned carts MUST send ZERO duplicates!
    const cartTickRepeat = await remarketing.runTick({
      now: DAYTIME_VN,
      flowCodes: ['ABANDONED_CART'],
      abandonedCarts: [
        {
          cartId: cartId1,
          userId: cartUser1,
          email: 'cart-1h@atelier.local',
          updatedAt: new Date(DAYTIME_VN.getTime() - 90 * 60_000).toISOString(),
        },
      ],
    });
    expect(cartTickRepeat.enrolledCount).toBe(0);
    expect(cartTickRepeat.deduplicatedCount).toBeGreaterThanOrEqual(1);
    expect(cartTickRepeat.dispatchedCount).toBe(0);
    expect(sendMailSpy).toHaveBeenCalledTimes(2);

    // Order confirmation marks Flow 1 enrollment as CONVERTED
    const conv = await remarketing.handleOrderConversion({
      orderCode: 'AT-2026-8801',
      userId: cartUser1,
      customerEmail: 'cart-1h@atelier.local',
      now: DAYTIME_VN,
    });
    expect(conv.convertedEnrollments).toBe(1);
    const convertedRows = await remarketing.listEnrollments({
      flowCode: 'ABANDONED_CART',
      status: 'CONVERTED',
      userId: cartUser1,
    });
    expect(convertedRows.items).toHaveLength(1);
    expect(convertedRows.items[0]?.conversionOrderCode).toBe('AT-2026-8801');

    // ------------------------------------------------------------------------
    // Flow 2: TRYON_SCARCITY_2H (Zero-PII demand signal + stock 1..3)
    // ------------------------------------------------------------------------
    sendMailSpy.mockClear();
    const scarcityUser = randomUUID();
    const scarcityProductId = randomUUID();
    const scarceSkuId = randomUUID();
    const abundantSkuId = randomUUID();
    const oosSkuId = randomUUID();
    const tooRecentSkuId = randomUUID();

    const scarcityTick = await remarketing.runTick({
      now: DAYTIME_VN,
      flowCodes: ['TRYON_SCARCITY_2H'],
      tryonDemandEvents: [
        {
          userId: scarcityUser,
          productId: scarcityProductId,
          skuId: scarceSkuId,
          skuCode: 'AT-SILK-IVORY-M',
          productName: 'Đầm Dự Tiệc Lụa Satin Cổ Đổ',
          sizeCode: 'M',
          recipientEmail: 'scarcity@atelier.local',
          recipientName: 'Lê Thu Hà',
          triedAt: new Date(DAYTIME_VN.getTime() - 150 * 60_000).toISOString(), // 2.5h ago
        },
        {
          userId: randomUUID(),
          productId: scarcityProductId,
          skuId: abundantSkuId,
          sizeCode: 'L',
          recipientEmail: 'abundant@atelier.local',
          triedAt: new Date(DAYTIME_VN.getTime() - 180 * 60_000).toISOString(),
        },
        {
          userId: randomUUID(),
          productId: scarcityProductId,
          skuId: oosSkuId,
          sizeCode: 'S',
          recipientEmail: 'oos@atelier.local',
          triedAt: new Date(DAYTIME_VN.getTime() - 180 * 60_000).toISOString(),
        },
        {
          userId: randomUUID(),
          productId: scarcityProductId,
          skuId: tooRecentSkuId,
          sizeCode: 'S',
          recipientEmail: 'recent@atelier.local',
          triedAt: new Date(DAYTIME_VN.getTime() - 30 * 60_000).toISOString(), // only 30m ago
        },
      ],
      stockLevels: {
        [scarceSkuId]: 2, // eligible (1 <= 2 <= 3)
        [abundantSkuId]: 12, // ineligible (> 3)
        [oosSkuId]: 0, // ineligible (< 1)
        [tooRecentSkuId]: 1, // ineligible (< 2h)
      },
    });

    expect(scarcityTick.enrolledCount).toBe(1);
    expect(scarcityTick.dispatchedCount).toBe(1);
    expect(sendMailSpy).toHaveBeenCalledTimes(1);

    const scarcityMail = sendMailSpy.mock.calls[0]?.[0] as { text?: string; html?: string };
    expect(scarcityMail.text).toContain(
      'Thiết kế bạn vừa thử tại Phòng Thử Đồ AI hiện chỉ còn 2 chiếc size M',
    );
    expect(scarcityMail.html).toContain(
      'Thiết kế bạn vừa thử tại Phòng Thử Đồ AI hiện chỉ còn 2 chiếc size M',
    );

    // Repeating TRYON_SCARCITY_2H tick -> 0 duplicates
    const scarcityRepeat = await remarketing.runTick({
      now: DAYTIME_VN,
      flowCodes: ['TRYON_SCARCITY_2H'],
      stockLevels: { [scarceSkuId]: 2 },
    });
    expect(scarcityRepeat.enrolledCount).toBe(0);
    expect(scarcityRepeat.dispatchedCount).toBe(0);

    // ------------------------------------------------------------------------
    // Flow 3: BACK_IN_STOCK (via NotifyMessagingLifecycleService inventory.stock.replenished)
    // ------------------------------------------------------------------------
    sendMailSpy.mockClear();
    const bisSkuId = randomUUID();
    const bisProdId = randomUUID();
    const bisSub = await remarketing.subscribeBackInStock({
      skuId: bisSkuId,
      productId: bisProdId,
      skuCode: 'AT-BLAZER-KEM-S',
      productName: 'Áo Blazer Linen Dáng Suông',
      sizeCode: 'S',
      email: 'backinstock@atelier.local',
      customerName: 'Phạm Bảo Ngọc',
    });
    expect(bisSub.status).toBe('ACTIVE');

    const bisEventRes = await messaging.consumeDomainEvent(
      EVENT_NAMES.INVENTORY_STOCK_REPLENISHED,
      `inv.replenished:${randomUUID()}`,
      {
        skuId: bisSkuId,
        productId: bisProdId,
        skuCode: 'AT-BLAZER-KEM-S',
        sizeCode: 'S',
        availableQty: 8,
        warehouseCode: 'HN_ATELIER',
        source: 'GRN',
        now: DAYTIME_VN.toISOString(),
      },
      `corr-bis-${randomUUID().slice(0, 6)}`,
    );
    expect(bisEventRes.processed).toBe(true);
    expect(sendMailSpy).toHaveBeenCalledTimes(1);
    expect(String(sendMailSpy.mock.calls[0]?.[0]?.subject)).toContain('đã có hàng trở lại');

    const bisRowAfter = await pgClient.query<{ status: string }>(
      'SELECT status FROM back_in_stock_subscriptions WHERE id = $1::uuid',
      [bisSub.id],
    );
    expect(bisRowAfter.rows[0]?.status).toBe('NOTIFIED');

    // ------------------------------------------------------------------------
    // Flow 4: WISHLIST_PRICE_DROP (catalog.price.dropped + flash_sale.activated)
    // ------------------------------------------------------------------------
    sendMailSpy.mockClear();
    const pdUser1 = randomUUID();
    const pdUser2 = randomUUID();
    const pdProduct1 = randomUUID();
    const pdProduct2 = randomUUID();

    const pdSub1 = await remarketing.subscribePriceDrop({
      userId: pdUser1,
      productId: pdProduct1,
      productSlug: 'dam-satin-co-do',
      productName: 'Đầm Satin Cổ Đổ',
      email: 'pricedrop@atelier.local',
      baselinePriceVnd: 2_800_000,
    });
    const pdSub2 = await remarketing.subscribePriceDrop({
      userId: pdUser2,
      productId: pdProduct2,
      productSlug: 'ao-khoac-tweed',
      productName: 'Áo Khoác Tweed Dệt Thủ Công',
      email: 'flashdrop@atelier.local',
      baselinePriceVnd: 4_200_000,
    });

    await messaging.consumeDomainEvent(
      EVENT_NAMES.CATALOG_PRICE_DROPPED,
      `cat.price.dropped:${randomUUID()}`,
      {
        productId: pdProduct1,
        productSlug: 'dam-satin-co-do',
        productName: 'Đầm Satin Cổ Đổ',
        previousPriceVnd: 2_800_000,
        newPriceVnd: 2_100_000,
        now: DAYTIME_VN.toISOString(),
      },
      `corr-pd-${randomUUID().slice(0, 6)}`,
    );

    await messaging.consumeDomainEvent(
      EVENT_NAMES.FLASH_SALE_ACTIVATED,
      `flash.activated:${randomUUID()}`,
      {
        flashSaleId: randomUUID(),
        name: 'Flash Sale Cuối Tuần',
        items: [
          {
            productId: pdProduct2,
            productName: 'Áo Khoác Tweed Dệt Thủ Công',
            originalPriceVnd: 4_200_000,
            flashPriceVnd: 3_150_000,
          },
        ],
        now: DAYTIME_VN.toISOString(),
      },
      `corr-fs-${randomUUID().slice(0, 6)}`,
    );

    expect(sendMailSpy).toHaveBeenCalledTimes(2);
    const pdAfter = await pgClient.query<{ id: string; status: string }>(
      'SELECT id, status FROM price_drop_subscriptions WHERE id = ANY($1::uuid[])',
      [[pdSub1.id, pdSub2.id]],
    );
    expect(pdAfter.rows.every((r) => r.status === 'NOTIFIED')).toBe(true);

    // ------------------------------------------------------------------------
    // Flow 5: POST_DELIVERY_REVIEW (order.delivered -> deliveredAt + 3 days)
    // ------------------------------------------------------------------------
    sendMailSpy.mockClear();
    const reviewUserId = randomUUID();
    const deliveredAt = new Date('2026-08-15T03:00:00.000Z'); // 10:00 UTC+7
    await messaging.consumeDomainEvent(
      'order.delivered',
      `order.delivered:${randomUUID()}`,
      {
        orderId: randomUUID(),
        orderCode: 'AT-2026-9901',
        userId: reviewUserId,
        customerEmail: 'postdelivery@atelier.local',
        customerName: 'Hoàng Thảo Vy',
        deliveredAt: deliveredAt.toISOString(),
      },
      `corr-deliv-${randomUUID().slice(0, 6)}`,
    );

    // Day +1: MUST NOT send yet
    const day1Tick = await remarketing.runTick({
      now: new Date(deliveredAt.getTime() + 24 * 3600_000),
      flowCodes: ['POST_DELIVERY_REVIEW'],
    });
    expect(day1Tick.dispatchedCount).toBe(0);
    expect(sendMailSpy).toHaveBeenCalledTimes(0);

    // Day +3 + 1 minute: MUST send with Loyalty bonus CTA
    const day3Tick = await remarketing.runTick({
      now: new Date(deliveredAt.getTime() + 3 * 86_400_000 + 60_000),
      flowCodes: ['POST_DELIVERY_REVIEW'],
    });
    expect(day3Tick.dispatchedCount).toBe(1);
    expect(sendMailSpy).toHaveBeenCalledTimes(1);
    expect(String(sendMailSpy.mock.calls[0]?.[0]?.text)).toContain('+50 điểm Loyalty');

    // ------------------------------------------------------------------------
    // Flow 6: VIP_WINBACK (AT_RISK / HIBERNATING >= 45 days)
    // ------------------------------------------------------------------------
    sendMailSpy.mockClear();
    const vipTick = await remarketing.runTick({
      now: DAYTIME_VN,
      flowCodes: ['VIP_WINBACK'],
      vipCandidates: [
        {
          userId: randomUUID(),
          email: 'vip-atrisk@atelier.local',
          customerName: 'Đặng Minh Thư',
          rfmSegment: 'AT_RISK',
          recencyDays: 50,
          loyaltyTier: 'GOLD',
        },
        {
          userId: randomUUID(),
          email: 'vip-hibernating@atelier.local',
          customerName: 'Vũ Khánh Linh',
          rfmSegment: 'HIBERNATING',
          recencyDays: 95,
          loyaltyTier: 'DIAMOND',
        },
        {
          userId: randomUUID(),
          email: 'active-champion@atelier.local',
          rfmSegment: 'CHAMPIONS',
          recencyDays: 10,
        },
      ],
    });
    expect(vipTick.enrolledCount).toBe(2);
    expect(vipTick.dispatchedCount).toBe(2);
    expect(sendMailSpy).toHaveBeenCalledTimes(2);
  });

  it('enforces MarketingPolicyGuard: OPTED_OUT suppression, WEEKLY_CAP_REACHED (<=2/7d), and Vietnam Quiet Hours (22:00-08:00 UTC+7 -> 08:05 UTC+7)', async () => {
    sendMailSpy.mockClear();

    // 1) Opt-out suppression
    const optedOutUser = randomUUID();
    await remarketing.updateCustomerPreferences(optedOutUser, {
      email: 'optout@atelier.local',
      marketingEmailOptIn: false,
      marketingZnsOptIn: false,
    });
    await remarketing.enrollIdempotently({
      flowCode: 'ABANDONED_CART',
      dedupeKey: `policy-optout:${optedOutUser}`,
      userId: optedOutUser,
      recipientEmail: 'optout@atelier.local',
      channel: 'EMAIL',
      scheduledFor: DAYTIME_VN,
      payload: { productName: 'Test Opt-out' },
    });

    const optOutTick = await remarketing.runTick({
      now: DAYTIME_VN,
      flowCodes: ['ABANDONED_CART'],
    });
    expect(optOutTick.suppressedCount).toBe(1);
    expect(sendMailSpy).toHaveBeenCalledTimes(0);

    const optOutEnrollment = await remarketing.listEnrollments({
      userId: optedOutUser,
      status: 'SUPPRESSED',
    });
    expect(optOutEnrollment.items[0]?.suppressionReason).toBe('OPTED_OUT');

    // 2) Weekly frequency cap (default max_mkt_per_week = 2 in past 7 days)
    const capUser = randomUUID();
    await remarketing.updateCustomerPreferences(capUser, {
      email: 'weeklycap@atelier.local',
      marketingEmailOptIn: true,
      maxMktPerWeek: 2,
    });
    for (let i = 1; i <= 3; i += 1) {
      await remarketing.enrollIdempotently({
        flowCode: 'VIP_WINBACK',
        dedupeKey: `policy-cap:${capUser}:${i}`,
        userId: capUser,
        recipientEmail: 'weeklycap@atelier.local',
        channel: 'EMAIL',
        scheduledFor: new Date(DAYTIME_VN.getTime() + i * 1000),
        payload: { inactivityBucketDays: 45, loyaltyTier: 'GOLD' },
      });
    }

    const capTick = await remarketing.runTick({
      now: new Date(DAYTIME_VN.getTime() + 10_000),
      flowCodes: ['VIP_WINBACK'],
    });
    expect(capTick.dispatchedCount).toBe(2);
    expect(capTick.suppressedCount).toBe(1);
    expect(sendMailSpy).toHaveBeenCalledTimes(2);

    const capSuppressed = await remarketing.listEnrollments({
      userId: capUser,
      status: 'SUPPRESSED',
    });
    expect(capSuppressed.items).toHaveLength(1);
    expect(capSuppressed.items[0]?.suppressionReason).toBe('WEEKLY_CAP_REACHED');

    // 3) Vietnam Quiet Hours (22:00 – 08:00 UTC+7): NEVER sends during quiet window; reschedules to 08:05 UTC+7
    sendMailSpy.mockClear();

    // Verify pure helper for both late-night (23:30 UTC+7) and pre-dawn (03:00 UTC+7)
    const lateNightVn = new Date('2026-08-15T16:30:00.000Z'); // 2026-08-15 23:30+07:00
    const lateEval = evaluateVietnamQuietHours(lateNightVn, '22:00', '08:00');
    expect(lateEval.inQuietHours).toBe(true);
    expect(lateEval.nextAllowedAt.toISOString()).toBe('2026-08-16T01:05:00.000Z'); // 08:05 UTC+7 next day

    const preDawnVn = new Date('2026-08-16T20:00:00.000Z'); // 2026-08-17 03:00+07:00
    const preDawnEval = evaluateVietnamQuietHours(preDawnVn, '22:00', '08:00');
    expect(preDawnEval.inQuietHours).toBe(true);
    expect(preDawnEval.nextAllowedAt.toISOString()).toBe('2026-08-17T01:05:00.000Z'); // 08:05 UTC+7 same Vietnam morning

    const quietUser = randomUUID();
    await remarketing.enrollIdempotently({
      flowCode: 'BACK_IN_STOCK',
      dedupeKey: `policy-quiet:${quietUser}`,
      userId: quietUser,
      recipientEmail: 'quiet@atelier.local',
      channel: 'EMAIL',
      scheduledFor: lateNightVn,
      payload: { productName: 'Áo Lụa Quiet Hours', sizeCode: 'M', availableQty: 5 },
    });

    const quietTick = await remarketing.runTick({
      now: lateNightVn,
      flowCodes: ['BACK_IN_STOCK'],
    });
    expect(quietTick.dispatchedCount).toBe(0);
    expect(quietTick.rescheduledQuietCount).toBe(1);
    expect(sendMailSpy).toHaveBeenCalledTimes(0);

    const rescheduledRows = await remarketing.listEnrollments({
      userId: quietUser,
      status: 'SCHEDULED',
    });
    expect(rescheduledRows.items).toHaveLength(1);
    expect(rescheduledRows.items[0]?.scheduledFor).toBe('2026-08-16T01:05:00.000Z');
    expect(rescheduledRows.items[0]?.suppressionReason).toBe('QUIET_HOURS_DEFERRED');

    // Once clock reaches 08:05 UTC+7 (01:05Z), tick dispatches cleanly!
    const morningTick = await remarketing.runTick({
      now: new Date('2026-08-16T01:05:00.000Z'),
      flowCodes: ['BACK_IN_STOCK'],
    });
    expect(morningTick.dispatchedCount).toBe(1);
    expect(sendMailSpy).toHaveBeenCalledTimes(1);
  });

  it('executes marketing broadcasts respecting MarketingPolicyGuard, subscribes newsletter, and validates review photo URLs', async () => {
    sendMailSpy.mockClear();

    const okUser = randomUUID();
    const optOutUser = randomUUID();
    await remarketing.updateCustomerPreferences(optOutUser, {
      email: 'bcast-optout@atelier.local',
      marketingEmailOptIn: false,
    });

    const broadcast = await remarketing.createBroadcast({
      title: 'Bộ Sưu Tập Thu Đông Private Preview',
      subject: 'Mời riêng Thành viên TryVibe khám phá Thu Đông',
      bodyHtml: '<p>Ưu đãi riêng dành cho Quý khách.</p>',
      channel: 'EMAIL',
      targetRfmSegments: ['CHAMPIONS', 'LOYAL'],
    });

    const sendRes = await remarketing.sendBroadcast(broadcast.id, {
      now: DAYTIME_VN,
      recipients: [
        { userId: okUser, email: 'bcast-ok@atelier.local', name: 'Ngọc Hân' },
        { userId: optOutUser, email: 'bcast-optout@atelier.local', name: 'Opted Out' },
      ],
    });
    expect(sendRes.sentCount).toBe(1);
    expect(sendRes.suppressedCount).toBe(1);
    expect(sendRes.broadcast.status).toBe('SENT');
    expect(sendMailSpy).toHaveBeenCalledTimes(1);

    const nl1 = await remarketing.subscribeNewsletter({
      email: 'Editorial.Guest@Atelier.Local',
      fullName: 'Khách VIP',
      source: 'STOREFRONT_FOOTER',
    });
    const nl2 = await remarketing.subscribeNewsletter({
      email: 'editorial.guest@atelier.local',
      source: 'POPUP',
    });
    expect(nl1.email).toBe('editorial.guest@atelier.local');
    expect(nl2.id).toBe(nl1.id);
    expect(nl2.status).toBe('SUBSCRIBED');

    // Photo review URL validation
    const safeUrls = validateAndSanitizeReviewPhotoUrls([
      'https://cdn.atelier.local/reviews/fit-1.webp',
      '/media/atelier-public/reviews/fit-2.webp',
    ]);
    expect(safeUrls).toHaveLength(2);

    expect(() =>
      validateAndSanitizeReviewPhotoUrls(['javascript:alert(1)']),
    ).toThrow();
    expect(() =>
      validateAndSanitizeReviewPhotoUrls([
        'https://a.test/1.jpg',
        'https://a.test/2.jpg',
        'https://a.test/3.jpg',
        'https://a.test/4.jpg',
        'https://a.test/5.jpg',
        'https://a.test/6.jpg',
      ]),
    ).toThrow();
  });

  it('audit regression: counts CONVERTED enrollments toward 7-day marketing cap & handles EMAIL_AND_ZNS + quiet-hours scheduled_for on broadcasts', async () => {
    sendMailSpy.mockClear();

    // 1) CONVERTED enrollments must still count toward <= 2 MKT/7d weekly cap!
    const convUser = randomUUID();
    await remarketing.updateCustomerPreferences(convUser, {
      email: 'converted-cap@atelier.local',
      marketingEmailOptIn: true,
      maxMktPerWeek: 2,
    });
    for (let i = 1; i <= 2; i += 1) {
      await remarketing.enrollIdempotently({
        flowCode: 'VIP_WINBACK',
        dedupeKey: `conv-cap:${convUser}:${i}`,
        userId: convUser,
        recipientEmail: 'converted-cap@atelier.local',
        channel: 'EMAIL',
        scheduledFor: new Date(DAYTIME_VN.getTime() + i * 1000),
        payload: { inactivityBucketDays: 60 },
      });
    }
    const firstBatch = await remarketing.runTick({
      now: new Date(DAYTIME_VN.getTime() + 5_000),
      flowCodes: ['VIP_WINBACK'],
    });
    expect(firstBatch.dispatchedCount).toBe(2);

    // Transition both SENT rows to CONVERTED (simulating customer purchased after marketing email)
    await pgClient.query(
      `UPDATE automation_enrollments
       SET status = 'CONVERTED', updated_at = NOW()
       WHERE user_id = $1::uuid AND status = 'SENT'`,
      [convUser],
    );

    // 3rd marketing message within 7 days MUST still be suppressed with WEEKLY_CAP_REACHED!
    await remarketing.enrollIdempotently({
      flowCode: 'VIP_WINBACK',
      dedupeKey: `conv-cap:${convUser}:3`,
      userId: convUser,
      recipientEmail: 'converted-cap@atelier.local',
      channel: 'EMAIL',
      scheduledFor: new Date(DAYTIME_VN.getTime() + 6_000),
      payload: { inactivityBucketDays: 60 },
    });
    const thirdTick = await remarketing.runTick({
      now: new Date(DAYTIME_VN.getTime() + 10_000),
      flowCodes: ['VIP_WINBACK'],
    });
    expect(thirdTick.dispatchedCount).toBe(0);
    expect(thirdTick.suppressedCount).toBe(1);

    // 2) EMAIL_AND_ZNS broadcast dispatches both Email and ZNS when opted-in, and persists scheduled_for during Quiet Hours
    const dualUser = randomUUID();
    await remarketing.updateCustomerPreferences(dualUser, {
      email: 'dual-bcast@atelier.local',
      phone: '0908887766',
      marketingEmailOptIn: true,
      marketingZnsOptIn: true,
      maxMktPerWeek: 5,
    });
    const dualBroadcast = await remarketing.createBroadcast({
      title: 'Private Trunk Show Dual Channel',
      subject: 'Thư mời Private Trunk Show',
      bodyHtml: '<p>Trân trọng kính mời.</p>',
      channel: 'EMAIL_AND_ZNS',
      targetRfmSegments: ['CHAMPIONS'],
    });
    const dualRes = await remarketing.sendBroadcast(dualBroadcast.id, {
      now: DAYTIME_VN,
      recipients: [
        {
          userId: dualUser,
          email: 'dual-bcast@atelier.local',
          phone: '0908887766',
          name: 'VIP Dual',
        },
      ],
    });
    expect(dualRes.sentCount).toBe(2);
    expect(dualRes.details.map((d) => d.channel).sort()).toEqual(['EMAIL', 'ZALO_ZNS']);

    const quietBroadcast = await remarketing.createBroadcast({
      title: 'Late Night Test Broadcast',
      subject: 'Deferred to 08:05',
      bodyHtml: '<p>Quiet hours test.</p>',
      channel: 'EMAIL',
      targetRfmSegments: ['CHAMPIONS'],
    });
    const lateNightVn = new Date('2026-08-15T16:30:00.000Z'); // 23:30 UTC+7
    const quietRes = await remarketing.sendBroadcast(quietBroadcast.id, {
      now: lateNightVn,
      recipients: [{ userId: dualUser, email: 'dual-bcast@atelier.local', name: 'VIP Dual' }],
    });
    expect(quietRes.sentCount).toBe(0);
    expect(quietRes.scheduledQuietCount).toBe(1);
    expect(quietRes.broadcast.status).toBe('SCHEDULED');
    expect(quietRes.broadcast.scheduledFor).toBe('2026-08-16T01:05:00.000Z');
  });

  it('Stage 8.5 DoD #3 (v9.0): Quick Direct GRN inventory.stock.replenished triggers BACK_IN_STOCK email immediately', async () => {
    sendMailSpy.mockClear();
    const qUserId = randomUUID();
    const qSkuId = randomUUID();
    const qProductId = randomUUID();
    const qGrnId = randomUUID();

    await remarketing.subscribeBackInStock({
      userId: qUserId,
      email: 'quick-grn-bis@atelier.local',
      productId: qProductId,
      skuId: qSkuId,
      sizeCode: 'M',
      productName: 'Đầm Lụa Nhập Sỉ Nhanh',
    });

    await messaging.consumeDomainEvent(
      EVENT_NAMES.INVENTORY_STOCK_REPLENISHED,
      `quick-grn-replenish:${qGrnId}`,
      {
        grnId: qGrnId,
        warehouseCode: 'CENTRAL_WH',
        source: 'QUICK_DIRECT_GRN',
        skuId: qSkuId,
        productId: qProductId,
        skuCode: 'AT-QUICK-M',
        sizeCode: 'M',
        availableQty: 12,
        items: [
          {
            skuId: qSkuId,
            productId: qProductId,
            skuCode: 'AT-QUICK-M',
            sizeCode: 'M',
            receivedQty: 12,
            availableQty: 12,
          },
        ],
        replenishedAt: DAYTIME_VN.toISOString(),
      },
      'corr-quick-grn-bis',
    );

    // Real-time event dispatch inside consumeDomainEvent sends BACK_IN_STOCK email immediately!
    expect(sendMailSpy).toHaveBeenCalledTimes(1);
    expect(String(sendMailSpy.mock.calls[0]?.[0]?.to ?? '')).toBe('quick-grn-bis@atelier.local');
    const subAfter = await pgClient.query<{ status: string }>(
      `SELECT status FROM back_in_stock_subscriptions WHERE sku_id = $1::uuid AND email = $2 LIMIT 1`,
      [qSkuId, 'quick-grn-bis@atelier.local'],
    );
    expect(subAfter.rows[0]?.status).toBe('NOTIFIED');
  });

  it('Stage 8 Marketing 2.0: attaches campaign_id backbone on broadcasts & automations, attaches active campaign promo to ABANDONED_CART, enforces Zero-PII hard-reject on TRYON_SCARCITY_2H, and aggregates campaign stats', async () => {
    sendMailSpy.mockClear();
    const campaignId = randomUUID();

    // 1) Zero-PII guard hard-rejects private try-on media references
    await expect(
      remarketing.recordTryonDemandSignal({
        userId: randomUUID(),
        productId: randomUUID(),
        skuId: randomUUID(),
        productName: 'atelier-private-tryon/user-selfie.jpg',
        triedAt: DAYTIME_VN.toISOString(),
      }),
    ).rejects.toThrow(/Zero-PII/i);

    await expect(
      remarketing.recordTryonDemandSignal({
        userId: randomUUID(),
        productId: randomUUID(),
        skuId: randomUUID(),
        triedAt: DAYTIME_VN.toISOString(),
        ...({ userPhotoUrl: 'https://minio.local/temp_user_images/abc.png' } as Record<string, unknown>),
      }),
    ).rejects.toThrow(/Zero-PII/i);

    // 2) Flow 1 ABANDONED_CART attaches active campaign voucher & campaign_id
    const cartUser = randomUUID();
    const cartTick = await remarketing.runTick({
      now: DAYTIME_VN,
      flowCodes: ['ABANDONED_CART'],
      activeCampaignPromo: {
        campaignId,
        campaignName: 'Hè Rực Rỡ 2026',
        voucherCode: 'HE2026VIP',
      },
      abandonedCarts: [
        {
          cartId: `cart-camp-${randomUUID().slice(0, 8)}`,
          userId: cartUser,
          email: 'camp-cart@atelier.local',
          customerName: 'Trần Ngọc Diệp',
          updatedAt: new Date(DAYTIME_VN.getTime() - 75 * 60_000).toISOString(),
          subtotalVnd: 1_950_000,
          items: [{ productName: 'Đầm Lụa Tơ Tằm Kem', unitPriceVnd: 1_950_000 }],
        },
      ],
    });
    expect(cartTick.enrolledCount).toBe(1);
    expect(cartTick.dispatchedCount).toBe(1);
    expect(sendMailSpy).toHaveBeenCalledTimes(1);
    expect(String(sendMailSpy.mock.calls[0]?.[0]?.html ?? '')).toContain('HE2026VIP');
    expect(String(sendMailSpy.mock.calls[0]?.[0]?.text ?? '')).toContain('HE2026VIP');

    const campEnrollments = await remarketing.listEnrollments({ campaignId });
    expect(campEnrollments.total).toBe(1);
    expect(campEnrollments.items[0]?.campaignId).toBe(campaignId);

    // 3) Marketing Broadcast with campaignId + RFM 6-segment filter
    sendMailSpy.mockClear();
    const broadcast = await remarketing.createBroadcast({
      campaignId,
      title: 'Chiến dịch Hè 2026 — Ưu đãi Champions & New VIP',
      subject: 'Mở bán Bộ sưu tập Hè 2026',
      bodyHtml: '<p>Dành riêng cho Champions và New VIP.</p>',
      channel: 'EMAIL',
      targetRfmSegments: ['CHAMPIONS', 'NEW_VIP'],
      voucherCode: 'HE2026VIP',
    });
    expect(broadcast.campaignId).toBe(campaignId);

    const sendRes = await remarketing.sendBroadcast(broadcast.id, {
      now: DAYTIME_VN,
      recipients: [
        { userId: randomUUID(), email: 'champ-rfm@atelier.local', name: 'Champ', rfmSegment: 'CHAMPIONS' },
        { userId: randomUUID(), email: 'newvip-rfm@atelier.local', name: 'NewVIP', rfmSegment: 'NEW_VIP' },
        { userId: randomUUID(), email: 'hiber-rfm@atelier.local', name: 'Hibernating', rfmSegment: 'HIBERNATING' },
      ],
    });
    // HIBERNATING recipient filtered out because targetRfmSegments is ['CHAMPIONS', 'NEW_VIP']
    expect(sendRes.sentCount).toBe(2);
    expect(sendRes.broadcast.campaignId).toBe(campaignId);
    expect(sendMailSpy).toHaveBeenCalledTimes(2);

    const campBroadcasts = await remarketing.listBroadcasts({ campaignId });
    expect(campBroadcasts).toHaveLength(1);
    expect(campBroadcasts[0]?.id).toBe(broadcast.id);

    const stats = await remarketing.getCampaignMarketingStats(campaignId);
    expect(stats.campaignId).toBe(campaignId);
    expect(stats.broadcasts.totalCount).toBe(1);
    expect(stats.broadcasts.sentCount).toBe(2);
    expect(stats.automations.totalEnrollments).toBe(1);
    expect(stats.automations.sentCount).toBe(1);
  });
});
