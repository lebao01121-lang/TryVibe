import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { EVENT_NAMES } from '@atelier/contracts';
import {
  createIsolatedPgClient,
  ensureOutboxAndProcessedEventsSchema,
  insertOutboxEvent,
  LOCAL_HTTP_OUTBOX_HEADERS,
  type AtelierDbClient,
  type AtelierDbExecutor,
  type LocalHttpOutboxFetchFn,
} from '@atelier/db-client';
import {
  assertValidMarketingCtaUrl,
  sanitizeMarketingHtml,
  sanitizePackPhotoUrl,
  sanitizeSafeHttpUrl,
} from '../common/html-sanitize';
import { InternalNotifyController } from '../notifications/internal-notify.controller';
import type { NotifyReviewConfig } from '../config/env';
import type { NotifyDbService } from '../db/notify-db.service';
import { MarketingController } from '../marketing/marketing.controller';
import { MarketingPolicyGuard } from '../marketing/marketing-policy.guard';
import { RemarketingAutomationService } from '../marketing/remarketing-automation.service';
import { InternalEventsOutboxController } from '../messaging/internal-events-outbox.controller';
import { NotifyMessagingLifecycleService } from '../messaging/notify-messaging.service';
import type { ReviewEventPublisherService } from '../messaging/review-event-publisher.service';
import { NotificationService } from '../notifications/notification.service';
import type { NotifyDlqService } from '../notifications/notify-dlq.service';
import type { ZaloZnsClient } from '../notifications/zalo-zns.client';
import { NotifyReviewController } from '../service.controller';
import { ReviewsController } from './reviews.controller';
import { ReviewsService } from './reviews.service';
import type { SentimentService } from './sentiment.service';

const INTERNAL_SECRET = 'test-notify-internal-secret-2026';

function createNotifyConfig(): NotifyReviewConfig {
  return {
    serviceName: '@atelier/notify-review',
    boundedContext: 'notify-review',
    port: 4008,
    nodeEnv: 'test',
    internalServiceSecret: INTERNAL_SECRET,
    database: {
      envVar: 'NOTIFY_DATABASE_URL',
      url: 'postgresql://localhost/notify_db_sec',
      configured: false,
      targetDatabase: 'notify_db_sec',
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
      authCustomerServiceUrl: 'http://127.0.0.1:4001',
      inventoryServiceUrl: 'http://127.0.0.1:4004',
      storefrontUrl: 'http://localhost:3000',
      bffUrl: 'http://localhost:4000',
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
    getMode: () => 'pglite',
    isReady: () => true,
    getClient: async () => client,
    query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
      client.query<T>(sql, params),
    exec: (sql: string) => client.exec(sql),
    transaction: <T>(fn: (tx: AtelierDbExecutor) => Promise<T>) => client.transaction(fn),
  } as unknown as NotifyDbService;
}

describe('Notify-Review Security & Outbox Remediation (SEC-COM-01, SEC-COM-17d, SEC-COM-07, P0-02)', () => {
  let pgClient: AtelierDbClient;
  let tempRoot: string;
  let config: NotifyReviewConfig;
  let dbService: NotifyDbService;
  let reviewsService: ReviewsService;
  let reviewsController: ReviewsController;
  let notificationService: NotificationService;
  let remarketing: RemarketingAutomationService;
  let marketingController: MarketingController;
  let messaging: NotifyMessagingLifecycleService;
  let outboxController: InternalEventsOutboxController;
  let healthController: NotifyReviewController;
  let sendMailSpy: ReturnType<typeof vi.fn>;

  beforeAll(async () => {
    tempRoot = path.resolve(
      __dirname,
      `../../../../.project-data/tmp/pglite-notify-sec-${randomUUID().slice(0, 8)}`,
    );
    pgClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://localhost/notify_db_sec',
      dbName: 'notify_db_sec',
      dataDirRoot: tempRoot,
      forcePglite: true,
    });

    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../db/schema.sql'), 'utf8');
    // Execute schema.sql twice to prove additive idempotency including idx_product_reviews_user_order_product
    await pgClient.exec(schemaSql);
    await ensureOutboxAndProcessedEventsSchema(pgClient);
    await pgClient.exec(schemaSql);

    config = createNotifyConfig();
    dbService = wrapNotifyDb(pgClient);

    const eventPublisher = {
      isConnected: () => false,
      dispatchFitStatsUpdated: vi.fn(),
    } as unknown as ReviewEventPublisherService;

    const sentimentService = {
      analyzeVietnameseSentiment: vi.fn(async () => ({
        sentimentScore: 0.9,
        sentimentLabel: 'POSITIVE' as const,
        model: 'fallback',
        source: 'FALLBACK' as const,
      })),
    } as unknown as SentimentService;

    const znsClient = {
      isLiveConfigured: () => false,
      getStatus: () => ({ mode: 'MOCK' }),
      sendTemplateMessage: vi.fn(async () => ({
        ok: true,
        status: 'SKIPPED',
        deliveryMode: 'MOCK',
        providerMessageId: null,
        errorCode: null,
        errorMessage: null,
        retryCount: 0,
        shouldDeadLetter: false,
      })),
    } as unknown as ZaloZnsClient;

    const dlqService = {
      isConnected: () => false,
      getTopology: () => ({}),
      publishFailedZnsToDlq: vi.fn(async () => false),
    } as unknown as NotifyDlqService;

    notificationService = new NotificationService(config, dbService, znsClient, dlqService);
    sendMailSpy = vi.fn(async () => ({ messageId: `msg-${randomUUID().slice(0, 6)}` }));
    (
      notificationService as unknown as {
        transporter: { sendMail: ReturnType<typeof vi.fn> };
      }
    ).transporter = { sendMail: sendMailSpy };

    const policyGuard = new MarketingPolicyGuard(dbService);
    remarketing = new RemarketingAutomationService(
      config,
      dbService,
      policyGuard,
      notificationService,
    );
    marketingController = new MarketingController(config, remarketing);
    messaging = new NotifyMessagingLifecycleService(
      config,
      dbService,
      notificationService,
      remarketing,
    );
    outboxController = new InternalEventsOutboxController(config, messaging);

    reviewsService = new ReviewsService(config, dbService, eventPublisher, sentimentService);
    reviewsController = new ReviewsController(config, reviewsService);
    healthController = new NotifyReviewController(
      config,
      dbService,
      eventPublisher,
      znsClient,
      dlqService,
    );
  }, 90_000);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await messaging.shutdown();
    await pgClient.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('SEC-COM-01: blocks duplicate POST /v1/reviews without orderItemId with 409 Conflict and mints Loyalty points at most once with earn:review:${userId}:${orderId}:${productId}', async () => {
    const userId = randomUUID();
    const productId = randomUUID();
    const skuId = randomUUID();
    const deliveredOrderId = randomUUID();

    const loyaltyPayloads: Array<Record<string, unknown>> = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/internal/orders/delivered-check')) {
        return new Response(
          JSON.stringify({
            data: {
              eligible: true,
              orderId: deliveredOrderId,
              orderCode: 'TV-DELIV-SEC01',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/v1/internal/loyalty/earn-or-burn')) {
        const parsedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        loyaltyPayloads.push(parsedBody);
        return new Response(JSON.stringify({ data: { credited: true } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    const reviewBody = {
      productId,
      skuId,
      // Explicitly omit orderItemId & orderId!
      rating: 5,
      fitFeedback: 'TRUE_TO_SIZE',
      reviewerHeightCm: 165,
      reviewerWeightKg: 54,
      sizePurchased: 'M',
      comment: 'Vải lụa mềm mịn, chuẩn size M và hoàn thiện đường may rất đẹp.',
      photoUrls: ['https://cdn.tryvibe.local/reviews/sec-com-01-fit.webp'],
    };

    const headers = {
      'x-internal-secret': INTERNAL_SECRET,
      'x-user-id': userId,
      'x-reviewer-name': 'Minh Anh',
    };

    // 1st submission succeeds and persists non-null server-resolved order_id
    const first = await reviewsController.createReview(reviewBody, headers);
    expect(first.data?.review.orderId).toBe(deliveredOrderId);
    expect(first.data?.review.orderItemId).toBeNull();

    // Flush fire-and-forget Loyalty earn callback
    await vi.waitFor(() => {
      expect(loyaltyPayloads).toHaveLength(1);
    });
    expect(loyaltyPayloads[0]?.idempotencyKey).toBe(
      `earn:review:${userId}:${deliveredOrderId}:${productId}`,
    );

    // 2nd consecutive submission (omitting orderItemId) MUST fail with 409 Conflict
    await expect(reviewsController.createReview(reviewBody, headers)).rejects.toMatchObject({
      status: 409,
    });

    // Even attempting to forge a random client orderId MUST still bind to server deliveredOrderId and fail 409!
    await expect(
      reviewsController.createReview({ ...reviewBody, orderId: randomUUID() }, headers),
    ).rejects.toMatchObject({
      status: 409,
    });

    // Wait a beat to confirm Loyalty endpoint was NEVER invoked a second time
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(loyaltyPayloads).toHaveLength(1);

    // Verify DB-level partial unique index idx_product_reviews_user_order_product blocks raw concurrent duplicates
    await expect(
      pgClient.query(
        `INSERT INTO product_reviews (
           id, order_id, order_item_id, product_id, sku_id, user_id,
           reviewer_name, rating, fit_feedback, reviewer_height_cm,
           reviewer_weight_kg, size_purchased, comment
         ) VALUES (
           $1, $2, NULL, $3, $4, $5,
           'Dup', 5, 'TRUE_TO_SIZE', 165, 54, 'M', 'Duplicate row test'
         )`,
        [randomUUID(), deliveredOrderId, productId, skuId, userId],
      ),
    ).rejects.toThrow(/idx_product_reviews_user_order_product|unique/i);

    fetchSpy.mockRestore();
  });

  it('SEC-COM-17d: sanitizes marketing broadcast bodyHtml and strictly restricts ctaUrl to http(s) at create & send time', async () => {
    // 1. Direct sanitizer assertions
    const dirtyHtml = [
      '<p onclick="alert(1)" onmouseover=evil()>Ưu đãi Quiet Luxury</p>',
      '<script>fetch("https://evil.test")</script>',
      '<scr<script>ipt>alert(2)</scr</script>ipt>',
      '<iframe src="https://evil.test/frame"></iframe>',
      '<object data="https://evil.test/a.swf"></object>',
      '<embed src="https://evil.test/b.swf">',
      '<svg onload="alert(3)"><circle /></svg>',
      '<a href="javascript:alert(4)">Bad JS Link</a>',
      '<a href="&#x6a;avascript:alert(5)">Encoded JS Link</a>',
      '<a href="vbscript:msgbox(1)">Bad VB Link</a>',
      '<img src="data:text/html,<script>alert(6)</script>" onerror="alert(7)" />',
      '<a href="https://tryvibe.local/bst-moi">Safe Link</a>',
    ].join('');

    const cleaned = sanitizeMarketingHtml(dirtyHtml);
    expect(cleaned).not.toMatch(/<script/i);
    expect(cleaned).not.toMatch(/<iframe/i);
    expect(cleaned).not.toMatch(/<object/i);
    expect(cleaned).not.toMatch(/<embed/i);
    expect(cleaned).not.toMatch(/<svg/i);
    expect(cleaned).not.toMatch(/\bon(?:click|mouseover|load|error)\s*=/i);
    expect(cleaned).not.toMatch(/javascript:|vbscript:|data:text\/html/i);
    expect(cleaned).toContain('Ưu đãi Quiet Luxury');
    expect(cleaned).toContain('https://tryvibe.local/bst-moi');

    // 2. CTA URL validator assertions
    expect(sanitizeSafeHttpUrl('https://tryvibe.local/promo')).toBe('https://tryvibe.local/promo');
    expect(sanitizeSafeHttpUrl('http://localhost:3000/sale')).toBe('http://localhost:3000/sale');
    expect(sanitizeSafeHttpUrl('javascript:alert(1)')).toBeNull();
    expect(sanitizeSafeHttpUrl('data:text/html,<h1>phish</h1>')).toBeNull();
    expect(sanitizeSafeHttpUrl('vbscript:msgbox(1)')).toBeNull();
    expect(() => assertValidMarketingCtaUrl('javascript:alert(1)')).toThrow();
    expect(() => assertValidMarketingCtaUrl('data:text/html,<script>1</script>')).toThrow();

    // 3. RemarketingAutomationService.createBroadcast rejects unsafe ctaUrl
    await expect(
      remarketing.createBroadcast({
        title: 'Bad CTA Campaign',
        subject: 'Bad CTA',
        bodyHtml: '<p>Hello</p>',
        ctaUrl: 'javascript:alert(document.cookie)',
        ctaLabel: 'Click',
      }),
    ).rejects.toMatchObject({ status: 400 });

    // 4. createBroadcast + sendBroadcast sanitizes bodyHtml and renders clean HTML email
    sendMailSpy.mockClear();
    const okUser = randomUUID();
    await remarketing.updateCustomerPreferences(okUser, {
      email: 'sanitize-test@tryvibe.local',
      marketingEmailOptIn: true,
      maxMktPerWeek: 10,
    });

    const created = await remarketing.createBroadcast({
      title: 'Safe Sanitized Broadcast',
      subject: 'BST Thu Đông 2026',
      bodyHtml: dirtyHtml,
      ctaUrl: 'https://tryvibe.local/thu-dong',
      ctaLabel: 'Khám phá ngay',
      channel: 'EMAIL',
    });
    expect(created.bodyHtml).not.toMatch(/<script|<iframe|<svg|javascript:|onerror=/i);

    const sendRes = await remarketing.sendBroadcast(created.id, {
      now: new Date('2026-08-15T03:00:00.000Z'),
      recipients: [{ userId: okUser, email: 'sanitize-test@tryvibe.local', name: 'Lan' }],
    });
    expect(sendRes.sentCount).toBe(1);
    expect(sendMailSpy).toHaveBeenCalledTimes(1);
    const mailedHtml = String(sendMailSpy.mock.calls[0]?.[0]?.html ?? '');
    expect(mailedHtml).not.toMatch(/<script|<iframe|<object|<embed|<svg|javascript:|vbscript:|data:text\/html|onerror=|onclick=/i);
    expect(mailedHtml).toContain('https://tryvibe.local/thu-dong');

    // 5. Defense-in-depth: sendMarketingEmail strips unsafe ctaUrl even if called directly
    sendMailSpy.mockClear();
    await notificationService.sendMarketingEmail(
      {
        eventId: `mkt-xss-direct:${randomUUID()}`,
        recipientEmail: 'direct-sanitize@tryvibe.local',
        eyebrow: 'TryVibe',
        title: 'Direct Test',
        lead: 'Xin chào',
        bodyHtml: '<p>Safe</p><script>alert(1)</script><img src="x" onerror="alert(2)">',
        text: 'Safe',
        subject: 'Direct Sanitization',
        templateCode: 'MKT_BROADCAST_VI',
        ctaUrl: 'javascript:alert(99)',
        ctaLabel: 'Malicious CTA',
      },
      'corr-xss-direct',
    );
    expect(sendMailSpy).toHaveBeenCalledTimes(1);
    const directHtml = String(sendMailSpy.mock.calls[0]?.[0]?.html ?? '');
    expect(directHtml).not.toContain('javascript:');
    expect(directHtml).not.toContain('Malicious CTA');
    expect(directHtml).not.toMatch(/<script|onerror=/i);
  });

  it('SEC-COM-07: enforces x-internal-secret / x-internal-service-secret on admin & mutation routes while keeping /health public', async () => {
    const emptyHeaders = {};
    const badHeaders = { 'x-internal-secret': 'wrong-secret' };
    const validPrimaryHeaders = { 'x-internal-service-secret': INTERNAL_SECRET };
    const validCompatHeaders = { 'x-internal-secret': INTERNAL_SECRET };

    // Public /health works without secret
    const health = healthController.getHealth();
    expect(health.status).toBe('UP');

    // ReviewsController guarded routes reject missing & wrong secret with 403
    await expect(
      reviewsController.listAdminReviews(
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        emptyHeaders,
      ),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      reviewsController.createReview({}, badHeaders),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      reviewsController.moderateReview(randomUUID(), { isHidden: true }, emptyHeaders),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      reviewsController.deleteReview(randomUUID(), badHeaders),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      reviewsController.listNotificationLogs(
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        emptyHeaders,
      ),
    ).rejects.toMatchObject({ status: 403 });

    await expect(reviewsController.getOpsSummary(emptyHeaders)).rejects.toMatchObject({ status: 403 });
    await expect(reviewsController.analyzeSentiment({ text: 'Đẹp' }, badHeaders)).rejects.toMatchObject({ status: 403 });

    // MarketingController guarded routes reject missing & wrong secret with 403
    await expect(marketingController.listAutomations(emptyHeaders)).rejects.toMatchObject({ status: 403 });
    await expect(marketingController.listBroadcasts(undefined, undefined, badHeaders)).rejects.toMatchObject({ status: 403 });
    await expect(marketingController.createBroadcast({}, emptyHeaders)).rejects.toMatchObject({ status: 403 });
    await expect(marketingController.sendBroadcast(randomUUID(), {}, badHeaders)).rejects.toMatchObject({ status: 403 });
    await expect(
      marketingController.listEnrollments(undefined, undefined, undefined, undefined, undefined, undefined, undefined, emptyHeaders),
    ).rejects.toMatchObject({ status: 403 });
    await expect(marketingController.getPreferences(randomUUID(), emptyHeaders)).rejects.toMatchObject({ status: 403 });
    await expect(marketingController.updatePreferences(randomUUID(), {}, badHeaders)).rejects.toMatchObject({ status: 403 });

    // Both x-internal-service-secret AND x-internal-secret succeed
    const logsRes = await reviewsController.listNotificationLogs(
      '10', undefined, '1', undefined, undefined, undefined, undefined, undefined,
      validPrimaryHeaders,
    );
    expect(Array.isArray(logsRes.data?.items)).toBe(true);

    const flowsRes = await marketingController.listAutomations(validCompatHeaders);
    expect((flowsRes.data?.items ?? []).length).toBeGreaterThanOrEqual(6);
  });

  it('P0-02: exposes x-internal-secret-guarded POST /internal/events/outbox idempotently AND relays outbound review.* via localHttpRelay when AMQP is offline', async () => {
    // 1. Missing secret -> 403
    await expect(
      outboxController.handleOutboxEvent(
        {
          eventId: `outbox-evt-${randomUUID()}`,
          routingKey: EVENT_NAMES.RECEIPT_ISSUED,
          payload: {},
        },
        {},
      ),
    ).rejects.toMatchObject({ status: 403 });

    // 2. Valid secret -> processes receipt.issued once, deduplicates 2nd delivery
    sendMailSpy.mockClear();
    const evtId = `outbox-receipt-${randomUUID()}`;
    const envelope = {
      eventId: evtId,
      eventName: EVENT_NAMES.RECEIPT_ISSUED,
      eventType: EVENT_NAMES.RECEIPT_ISSUED,
      routingKey: EVENT_NAMES.RECEIPT_ISSUED,
      aggregateType: 'receipt',
      aggregateId: 'BL-OUTBOX-001',
      correlationId: 'corr-outbox-1',
      occurredAt: new Date().toISOString(),
      traceparent: null,
      retryCount: 0,
      payload: {
        receiptNumber: 'BL-OUTBOX-001',
        orderCode: 'TV-OUTBOX-001',
        customerEmail: 'outbox-receipt@tryvibe.local',
        customerName: 'Khách Outbox',
        amountVnd: 1_500_000,
      },
    };

    const firstOut = await outboxController.handleOutboxEvent(envelope, {
      'x-internal-service-secret': INTERNAL_SECRET,
    });
    expect(firstOut).toMatchObject({
      ok: true,
      handled: true,
      duplicate: false,
      eventId: evtId,
      routingKey: EVENT_NAMES.RECEIPT_ISSUED,
    });
    expect(sendMailSpy).toHaveBeenCalledTimes(1);

    // Duplicate delivery MUST return duplicate: true with 0 extra emails
    const dupOut = await outboxController.handleOutboxEvent(envelope, {
      'x-internal-secret': INTERNAL_SECRET,
    });
    expect(dupOut).toMatchObject({
      ok: true,
      handled: false,
      duplicate: true,
      eventId: evtId,
    });
    expect(sendMailSpy).toHaveBeenCalledTimes(1);

    // 3. Outbound Local HTTP Outbox Relay (review.* -> catalog /internal/events/outbox)
    const productId = randomUUID();
    const inserted = await insertOutboxEvent(pgClient, {
      aggregateType: 'product_review',
      aggregateId: productId,
      eventType: EVENT_NAMES.REVIEW_FIT_STATS_AGGREGATED,
      routingKey: EVENT_NAMES.REVIEW_FIT_STATS_AGGREGATED,
      payload: { productId, totalVerifiedReviews: 5, averageRating: 4.8 },
    });

    const deliveredRequests: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const mockFetch: LocalHttpOutboxFetchFn = async (input, init) => {
      deliveredRequests.push({
        url: input,
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ok: true, handled: true, duplicate: false }),
      };
    };

    const flush = await messaging.flushOutboxOnce(undefined, { fetchFn: mockFetch });
    expect(flush.published).toBe(1);
    expect(deliveredRequests).toHaveLength(1);
    expect(deliveredRequests[0]?.url).toBe('http://127.0.0.1:4002/internal/events/outbox');
    expect(deliveredRequests[0]?.headers[LOCAL_HTTP_OUTBOX_HEADERS.INTERNAL_SERVICE_SECRET]).toBe(
      INTERNAL_SECRET,
    );
    expect(deliveredRequests[0]?.headers[LOCAL_HTTP_OUTBOX_HEADERS.INTERNAL_SECRET_COMPAT]).toBe(
      INTERNAL_SECRET,
    );
    expect(deliveredRequests[0]?.body.eventId).toBe(inserted.eventId);
    expect(deliveredRequests[0]?.body.routingKey).toBe(EVENT_NAMES.REVIEW_FIT_STATS_AGGREGATED);
  });

  it('Phase 2D #15e: blocks quoted->, <svg/onload>, &#106;avascript:, nested <<script>>, <math>, unquoted attrs, and unsafe packPhotoUrl', async () => {
    const bypassVectors = [
      '<img title=">" src=x onerror=alert(1)>',
      '<a title=">" href="javascript:alert(1)">Breakout Link</a>',
      '<svg/onload=alert(1)>',
      '<math><mtext><script>alert(1)</script></mtext></math>',
      '<style>body{background:url(javascript:alert(1))}</style>',
      '<a href="&#106;avascript:alert(1)">Dec Encoded</a>',
      '<a href="java&#x09;script:alert(1)">Tab Encoded</a>',
      '<<script>alert(1)</script>',
      '<scr<scr<scr<scr<scr<script>alert(9)</script>ipt>ipt>ipt>ipt>ipt>',
      '<a href=javascript:alert(1) onclick=alert(2)>Unquoted</a>',
      '<a href="//evil.example/phish">ProtoRel</a>',
      '<img src="data:image/svg+xml,<svg onload=alert(1)>" />',
      '<p style="color:#1C1410;background:url(javascript:alert(1))">Quiet Luxury</p>',
      '<a href="mailto:care@tryvibe.vn">Care</a>',
      '<img src="/storage/promo/banner.webp" alt="Banner" />',
    ].join('');

    const sanitized = sanitizeMarketingHtml(bypassVectors);
    expect(sanitized).not.toMatch(/<script|<svg|<math|<style/i);
    expect(sanitized).not.toMatch(/\bon(?:load|error|click)\s*=/i);
    expect(sanitized).not.toMatch(/javascript:|data:|\/\/evil\.example/i);
    expect(sanitized).toContain('Quiet Luxury');
    expect(sanitized).toContain('mailto:care@tryvibe.vn');
    expect(sanitized).toContain('/storage/promo/banner.webp');

    // packPhotoUrl validator: allows /storage/, /media/, https:// only
    expect(sanitizePackPhotoUrl('/storage/pack/order-1.jpg')).toBe('/storage/pack/order-1.jpg');
    expect(sanitizePackPhotoUrl('/media/pack/order-2.webp')).toBe('/media/pack/order-2.webp');
    expect(sanitizePackPhotoUrl('https://cdn.tryvibe.vn/pack/3.png')).toBe(
      'https://cdn.tryvibe.vn/pack/3.png',
    );
    for (const badPhoto of [
      'javascript:alert(1)',
      '//evil.example/pack.jpg',
      '/\\evil.example/pack.jpg',
      'data:text/html,<script>alert(1)</script>',
      'http://insecure.example/pack.jpg',
      '/storage/../secret.jpg',
    ]) {
      expect(sanitizePackPhotoUrl(badPhoto)).toBeNull();
    }

    // InternalNotifyController rejects unsafe packPhotoUrl with 400
    const internalNotifyCtrl = new InternalNotifyController(
      createNotifyConfig(),
      notificationService,
      remarketing,
    );
    for (const badPhoto of ['javascript:alert(1)', '//evil.example/x.jpg']) {
      await expect(
        internalNotifyCtrl.notifyOrderPacked(
          {
            orderCode: 'ORD-PACK-BAD-1',
            customerEmail: 'customer@tryvibe.vn',
            packPhotoUrl: badPhoto,
          },
          { 'x-internal-service-secret': INTERNAL_SECRET },
        ),
      ).rejects.toMatchObject({ status: 400 });
    }

    // Defense-in-depth: direct sendOrderPacked strips unsafe packPhotoUrl from email HTML/text
    sendMailSpy.mockClear();
    await notificationService.sendOrderPacked(
      {
        eventId: `pack-bad-${randomUUID()}`,
        orderCode: 'ORD-PACK-DIRECT-1',
        customerEmail: 'customer@tryvibe.vn',
        packPhotoUrl: 'javascript:alert(1)',
      },
      'corr-pack-bad',
    );
    expect(sendMailSpy).toHaveBeenCalledTimes(1);
    const packHtml = String(sendMailSpy.mock.calls[0]?.[0]?.html ?? '');
    const packText = String(sendMailSpy.mock.calls[0]?.[0]?.text ?? '');
    expect(packHtml).not.toContain('javascript:');
    expect(packHtml).not.toContain('<img ');
    expect(packText).not.toContain('javascript:');
  });
});
