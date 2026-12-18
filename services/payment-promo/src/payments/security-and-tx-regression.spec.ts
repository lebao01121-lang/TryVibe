import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  CampaignStatus,
  CampaignType,
  ErrorCode,
  PaymentProvider,
  PaymentTransactionStatus,
  PromoStatus,
  ReceiptType,
} from '@atelier/contracts';
import {
  createIsolatedPgClient,
  ensureOutboxAndProcessedEventsSchema,
  type AtelierDbClient,
  type AtelierDbExecutor,
} from '@atelier/db-client';
import type { Request } from 'express';
import type { PaymentRedisService } from '../cache/payment-redis.service';
import {
  DEV_DEFAULT_SECRETS,
  loadPaymentPromoConfig,
  type PaymentPromoConfig,
} from '../config/env';
import type { PaymentDbService } from '../db/payment-db.service';
import { DocumentStorageService } from '../documents/document-storage.service';
import { OrderTaxClientService } from '../documents/order-tax-client.service';
import { EInvoiceController } from '../einvoice/einvoice.controller';
import type { EInvoiceService } from '../einvoice/einvoice.service';
import { AffiliateAttributionController } from '../marketing/affiliate-attribution.controller';
import type { AffiliateAttributionService } from '../marketing/affiliate-attribution.service';
import { CampaignsFlashSaleService } from '../marketing/campaigns-flash-sale.service';
import type { HeroStageService } from '../marketing/hero-stage.service';
import type { KolEcosystemService } from '../marketing/kol-ecosystem.service';
import { MarketingInternalController } from '../marketing/marketing-internal.controller';
import { SocialPostsService } from '../marketing/social-posts.service';
import type { PaymentEventPublisherService } from '../messaging/payment-event-publisher.service';
import { PromotionsService } from '../promotions/promotions.service';
import { ReceiptsService } from '../receipts/receipts.service';
import { MomoAdapter } from './adapters/momo.adapter';
import { PayOsAdapter } from './adapters/payos.adapter';
import { SePayAdapter } from './adapters/sepay.adapter';
import { VnpayAdapter } from './adapters/vnpay.adapter';
import { computeHmacSha256Hex } from './payment-helpers';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';

const TEST_INTERNAL_SECRET = 'sec-tx-regression-internal-secret-2026';

function createConfig(tmpDir: string, overrides?: { socialWebhookSecret?: string }): PaymentPromoConfig {
  return {
    serviceName: '@atelier/payment-promo',
    boundedContext: 'payment-promo',
    port: 4007,
    nodeEnv: 'test',
    corsAllowedOrigins: ['http://localhost:3000'],
    internalServiceSecret: TEST_INTERNAL_SECRET,
    storefrontPublicUrl: 'http://localhost:3000',
    bffPublicUrl: 'http://localhost:4000',
    database: {
      envVar: 'PAYMENT_DATABASE_URL',
      url: 'postgresql://localhost/payment_db',
      configured: false,
      targetDatabase: 'payment_db',
      host: '127.0.0.1',
      port: 5432,
    },
    infra: {
      redisUrl: 'redis://localhost:6379',
      redisConfigured: false,
      rabbitmqUrl: 'amqp://localhost:5672',
      rabbitmqConfigured: false,
    },
    upstreams: {
      orderRmaServiceUrl: 'http://127.0.0.1:4006',
      inventoryServiceUrl: 'http://127.0.0.1:4004',
      catalogLookbookServiceUrl: 'http://127.0.0.1:4002',
      authCustomerServiceUrl: 'http://127.0.0.1:4001',
    },
    marketing: {
      previewHmacSecret: 'test-preview-hmac',
      socialWebhookSecret: overrides?.socialWebhookSecret ?? '',
      metaPageId: '',
      metaPageAccessToken: '',
      ollamaBaseUrl: 'http://127.0.0.1:11434',
      ollamaModel: 'qwen3.5:4b',
    },
    webhookSecrets: {
      VIETQR: 'vietqr-test-secret',
      VNPAY: 'vnpay-test-secret',
      MOMO: 'momo-test-secret',
    },
    vietqrProvider: 'sepay',
    vietqr: {
      bankBin: '970422',
      accountNo: '0000000000',
      accountName: 'TRYVIBE ATELIER',
    },
    sepay: {
      bankCode: 'MB',
      bankBin: '970422',
      bankName: 'MB Bank',
      accountNo: '0000000000',
      accountName: 'TRYVIBE ATELIER',
      orderPrefix: 'TRYVIBE',
      qrTemplate: 'compact2',
      webhookApiKey: 'sepay-test-key',
      webhookApiKeyConfigured: true,
      apiToken: '',
      apiTokenConfigured: false,
      apiBaseUrl: 'https://my.sepay.vn/userapi',
      autoPollEnabled: false,
      pollIntervalMs: 15_000,
      isLiveConfigured: false,
    },
    payos: {
      clientId: '',
      apiKey: '',
      checksumKey: 'payos-check',
      baseUrl: 'https://api-merchant.payos.vn',
      isLiveConfigured: false,
    },
    vnpay: {
      tmnCode: 'ATELIER01',
      hashSecret: 'VNPAY_TEST_SECRET',
      paymentUrl: 'https://sandbox.vnpayment.vn/paymentv2/vpcpay.html',
      apiUrl: 'https://sandbox.vnpayment.vn/merchant_webapi/api/transaction',
      returnUrl: 'http://localhost:3000/thanh-toan/ket-qua',
      isLiveConfigured: false,
      liveApiEnabled: false,
    },
    momo: {
      partnerCode: 'MOMO_TEST',
      accessKey: 'MOMO_ACCESS',
      secretKey: 'MOMO_SECRET',
      apiUrl: 'https://test-payment.momo.vn/v2/gateway/api',
      redirectUrl: 'http://localhost:3000/thanh-toan/ket-qua',
      ipnUrl: 'http://localhost:4000/bff/v1/payments/momo/ipn',
      isLiveConfigured: false,
    },
    minio: {
      endpointUrl: 'http://127.0.0.1:19999',
      accessKey: 'test',
      secretKey: 'test',
      documentsBucket: 'atelier-documents',
      localFallbackDir: path.join(tmpDir, 'docs'),
    },
    receipts: {
      hmacSecret: 'receipt-test-hmac-secret',
    },
  };
}

function wrapDb(client: AtelierDbClient): PaymentDbService {
  return {
    isReady: () => true,
    query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
      client.query<T>(sql, params),
    exec: (sql: string) => client.exec(sql),
    transaction: <T>(fn: (tx: AtelierDbExecutor) => Promise<T>) => client.transaction(fn),
  } as unknown as PaymentDbService;
}

describe('Payment-Promo Security & SQL Transaction Concurrency Regressions (P0–P2)', () => {
  let pgClient: AtelierDbClient;
  let dbService: PaymentDbService;
  let tmpRoot: string;
  let config: PaymentPromoConfig;
  let paymentsService: PaymentsService;
  let promotionsService: PromotionsService;
  let campaignsService: CampaignsFlashSaleService;
  let receiptsService: ReceiptsService;
  let socialPostsService: SocialPostsService;
  let sepayAdapter: SePayAdapter;
  let orderTaxClient: OrderTaxClientService;

  beforeAll(async () => {
    const projectTmp =
      process.env.TEMP || path.resolve(__dirname, '../../../../.project-data/tmp');
    fs.mkdirSync(projectTmp, { recursive: true });
    tmpRoot = fs.mkdtempSync(path.join(projectTmp, 'payment-sec-tx-reg-'));
    config = createConfig(tmpRoot);

    pgClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://127.0.0.1:59997/payment_db_sec_tx_reg',
      dbName: `payment_db_sec_tx_${Date.now()}`,
      dataDirRoot: path.join(tmpRoot, 'pgdata'),
      forcePglite: true,
    });

    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../db/schema.sql'), 'utf8');
    await pgClient.exec(schemaSql);
    await ensureOutboxAndProcessedEventsSchema(pgClient);
    await pgClient.exec(schemaSql);

    dbService = wrapDb(pgClient);
    const publisher = {
      publishPaymentSucceeded: vi.fn(async () => undefined),
      publishPaymentLateDetected: vi.fn(async () => undefined),
    } as unknown as PaymentEventPublisherService;

    const redisStub = {
      clearPromotionCaches: vi.fn(async () => 0),
      tryAcquireFlashCounter: vi.fn(async () => ({ allowed: true, available: false })),
      releaseFlashCounter: vi.fn(async () => undefined),
      tryReserveFlashSaleItemLua: vi.fn(
        async (p: { baselineSold: number; baselineUserBought: number }) => ({
          available: false,
          allowed: true,
          reason: 'REDIS_UNAVAILABLE' as const,
          soldCount: p.baselineSold,
          userBoughtCount: p.baselineUserBought,
        }),
      ),
      releaseFlashSaleItemLua: vi.fn(async () => undefined),
      clearFlashSaleCounters: vi.fn(async () => 0),
    } as unknown as PaymentRedisService;

    sepayAdapter = new SePayAdapter(config);
    orderTaxClient = new OrderTaxClientService(config);
    const storage = new DocumentStorageService(config);
    receiptsService = new ReceiptsService(config, dbService, storage, orderTaxClient);

    paymentsService = new PaymentsService(
      config,
      dbService,
      publisher,
      new PayOsAdapter(config),
      new VnpayAdapter(config),
      new MomoAdapter(config),
      sepayAdapter,
      receiptsService,
      undefined,
      orderTaxClient,
    );
    promotionsService = new PromotionsService(dbService, redisStub, config);
    campaignsService = new CampaignsFlashSaleService(dbService, redisStub, config);
    socialPostsService = new SocialPostsService(dbService, config);
  }, 90_000);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await pgClient?.close();
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 90_000);

  it('P0 #1: 2-phase refund prevents concurrent over-refund TOCTOU, handles gateway failure rollback, and writes payment.refunded outbox atomically', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response(JSON.stringify({ data: { status: 'CONFIRMED' } }), { status: 200 }),
    );

    const orderId = randomUUID();
    const orderCode = 'TX-2PH-REF-01';
    const intent = await paymentsService.createPaymentIntent(
      {
        orderId,
        orderCode,
        provider: PaymentProvider.VIETQR,
        amountVnd: 1_000_000,
      },
      `idem-2ph-${orderId}`,
    );
    await paymentsService.devSimulateWebhook({ orderCode }, 'corr-2ph-settle');

    // Slow down external gateway call so two concurrent 700,000 VND refunds overlap in-flight
    let gatewayCallCount = 0;
    const refundSpy = vi.spyOn(sepayAdapter, 'refundTransaction').mockImplementation(async (args) => {
      gatewayCallCount += 1;
      await new Promise((resolve) => setTimeout(resolve, 60));
      return {
        ok: true,
        mode: 'SANDBOX_LOCAL',
        providerRefundId: `SEPAY-REF-DELAYED-${gatewayCallCount}`,
        providerCode: '00',
        message: 'OK',
        rawResponse: { amountVnd: args.amountVnd },
      };
    });

    const [r1, r2] = await Promise.allSettled([
      paymentsService.createRefund(
        { orderId, amountVnd: 700_000, reason: 'Concurrent refund A', idempotencyKey: `ref-a-${orderId}` },
        null,
      ),
      paymentsService.createRefund(
        { orderId, amountVnd: 700_000, reason: 'Concurrent refund B', idempotencyKey: `ref-b-${orderId}` },
        null,
      ),
    ]);

    const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
    const rejected = [r1, r2].filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      errorCode: ErrorCode.REFUND_EXCEEDS_BALANCE,
    });
    // External gateway MUST be called strictly ONCE (never double-invoked!)
    expect(gatewayCallCount).toBe(1);

    // Gateway failure on remaining 300,000 transitions PENDING -> FAILED and releases balance + idempotency key
    refundSpy.mockResolvedValueOnce({
      ok: false,
      mode: 'LIVE',
      providerRefundId: null,
      providerCode: '99',
      message: 'Bank timeout',
      rawResponse: null,
    });
    const retryKey = `ref-final-${orderId}`;
    await expect(
      paymentsService.createRefund(
        { orderId, amountVnd: 300_000, reason: 'Final 300k attempt 1', idempotencyKey: retryKey },
        null,
      ),
    ).rejects.toMatchObject({ errorCode: ErrorCode.DEPENDENCY_UNAVAILABLE });

    // Retry with the EXACT same idempotencyKey now succeeds and flips parent CHARGE -> REFUNDED
    refundSpy.mockResolvedValueOnce({
      ok: true,
      mode: 'SANDBOX_LOCAL',
      providerRefundId: 'SEPAY-REF-FINAL',
      providerCode: '00',
      message: 'OK',
      rawResponse: null,
    });
    const finalRef = await paymentsService.createRefund(
      { orderId, amountVnd: 300_000, reason: 'Final 300k attempt 2', idempotencyKey: retryKey },
      null,
    );
    expect(finalRef.refundedAmountVnd).toBe(1_000_000);
    expect(finalRef.netRefundableVnd).toBe(0);
    expect(finalRef.after.status).toBe(PaymentTransactionStatus.REFUNDED);

    const chargeRow = await pgClient.query<{ status: string }>(
      `SELECT status FROM payment_transactions WHERE id = $1`,
      [intent.transactionId],
    );
    expect(chargeRow.rows[0]?.status).toBe(PaymentTransactionStatus.REFUNDED);

    // Transactional outbox contains payment.refunded event for the completed refund
    const outboxRes = await pgClient.query<{ event_type: string }>(
      `SELECT event_type FROM outbox_events WHERE aggregate_id = $1 AND event_type = 'payment.refunded'`,
      [orderId],
    );
    expect(outboxRes.rows.length).toBeGreaterThanOrEqual(2);
  });

  it('P0 #2: late/racing FAILED webhook NEVER overwrites a SUCCEEDED payment and distinct duplicate SUCCEEDED emits strictly 1 outbox event', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response(JSON.stringify({ data: { status: 'CONFIRMED' } }), { status: 200 }),
    );

    const orderId = randomUUID();
    const orderCode = 'TX-WH-GUARD-01';
    const intent = await paymentsService.createPaymentIntent(
      {
        orderId,
        orderCode,
        provider: PaymentProvider.VIETQR,
        amountVnd: 1_200_000,
      },
      `idem-wh-${orderId}`,
    );

    const okPayload = {
      eventId: `evt-ok-1-${orderId}`,
      orderCode,
      amountVnd: 1_200_000,
      status: 'SUCCEEDED',
    };
    const okRaw = JSON.stringify(okPayload);
    const okSig = computeHmacSha256Hex(okRaw, config.webhookSecrets.VIETQR);
    const settled = await paymentsService.processPaymentWebhook(
      'vietqr',
      okRaw,
      okSig,
      okPayload,
      'corr-wh-ok-1',
    );
    expect(settled.processed).toBe(true);
    expect(settled.status).toBe(PaymentTransactionStatus.SUCCEEDED);

    // Racing/late FAILED callback with a BRAND NEW eventId MUST NOT overwrite SUCCEEDED!
    const failPayload = {
      eventId: `evt-late-fail-${orderId}`,
      orderCode,
      amountVnd: 1_200_000,
      status: 'FAILED',
    };
    const failRaw = JSON.stringify(failPayload);
    const failSig = computeHmacSha256Hex(failRaw, config.webhookSecrets.VIETQR);
    const lateFail = await paymentsService.processPaymentWebhook(
      'vietqr',
      failRaw,
      failSig,
      failPayload,
      'corr-wh-late-fail',
    );
    expect(lateFail.processed).toBe(false);
    expect(lateFail.deduplicated).toBe(true);
    expect(lateFail.status).toBe(PaymentTransactionStatus.SUCCEEDED);

    // Distinct duplicate SUCCEEDED callback (e.g. poller + webhook with distinct eventIds) MUST NOT double-emit outbox!
    const ok2Payload = {
      eventId: `evt-ok-2-${orderId}`,
      orderCode,
      amountVnd: 1_200_000,
      status: 'SUCCEEDED',
    };
    const ok2Raw = JSON.stringify(ok2Payload);
    const ok2Sig = computeHmacSha256Hex(ok2Raw, config.webhookSecrets.VIETQR);
    const dupOk = await paymentsService.processPaymentWebhook(
      'vietqr',
      ok2Raw,
      ok2Sig,
      ok2Payload,
      'corr-wh-ok-2',
    );
    expect(dupOk.processed).toBe(false);
    expect(dupOk.deduplicated).toBe(true);

    const txRow = await pgClient.query<{
      status: string;
      paid_at: string | null;
      net_settled_vnd: string;
    }>(
      `SELECT status, paid_at, net_settled_vnd FROM payment_transactions WHERE id = $1`,
      [intent.transactionId],
    );
    expect(txRow.rows[0]?.status).toBe(PaymentTransactionStatus.SUCCEEDED);
    expect(txRow.rows[0]?.paid_at).not.toBeNull();
    expect(Number(txRow.rows[0]?.net_settled_vnd)).toBe(1_200_000);

    const outboxCount = await pgClient.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM outbox_events WHERE aggregate_id = $1 AND event_type = 'payment.succeeded'`,
      [orderId],
    );
    expect(Number(outboxCount.rows[0]?.cnt)).toBe(1);
  });

  it('P1 #3: enforces voucher per_user_limit & active unique index under concurrency, flash sale release lock order, and concurrent receipt 23505 replay', async () => {
    const userId = randomUUID();
    await promotionsService.createPromotion({
      code: 'CONCUSER1',
      name: 'One per user concurrent test',
      discountType: 'FIXED_AMOUNT',
      discountValue: 100_000,
      minOrderVnd: 200_000,
      usageLimit: 50,
      perUserLimit: 1,
      status: PromoStatus.ACTIVE,
    });

    // 1. Concurrent locks by SAME user across 5 distinct orders -> strictly 1 allowed!
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        promotionsService.lockPromotion({
          voucherCode: 'CONCUSER1',
          orderId: randomUUID(),
          userId,
          subtotalVnd: 500_000,
        }),
      ),
    );
    const okLocks = results.filter((r) => r.status === 'fulfilled');
    const rejLocks = results.filter((r) => r.status === 'rejected');
    expect(okLocks).toHaveLength(1);
    expect(rejLocks).toHaveLength(4);

    // 2. Concurrent locks for SAME (promotion_id, order_id) -> strictly 1 redemption row & used_count increments by 1
    const sameOrderId = randomUUID();
    const otherUserId = randomUUID();
    const sameOrderLocks = await Promise.all(
      Array.from({ length: 4 }, () =>
        promotionsService.lockPromotion({
          voucherCode: 'CONCUSER1',
          orderId: sameOrderId,
          userId: otherUserId,
          subtotalVnd: 500_000,
        }),
      ),
    );
    const uniqueRedemptionIds = new Set(sameOrderLocks.map((r) => r.redemptionId));
    expect(uniqueRedemptionIds.size).toBe(1);

    // 3. Flash sale reserve + release acquires flash_sale_items lock first cleanly
    const camp = await campaignsService.createCampaign({
      slug: `fs-lock-order-${Date.now()}`,
      name: 'Lock Order Test Campaign',
      campaignType: CampaignType.FLASH_SALE,
      status: CampaignStatus.ACTIVE,
      startsAt: new Date(Date.now() - 60_000).toISOString(),
      endsAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    const prodA = randomUUID();
    const prodB = randomUUID();
    const skuA = randomUUID();
    const skuB = randomUUID();
    const fsEvt = await campaignsService.createFlashSale({
      campaignId: camp.id,
      code: `FS-LOCK-${Date.now()}`,
      name: 'Lock Order Flash Sale',
      startsAt: new Date(Date.now() - 60_000).toISOString(),
      endsAt: new Date(Date.now() + 3600_000).toISOString(),
      items: [
        {
          productId: prodA,
          skuId: skuA,
          regularPriceVnd: 2_000_000,
          flashPriceVnd: 1_500_000,
          flashQuota: 10,
          perUserLimit: 5,
        },
        {
          productId: prodB,
          skuId: skuB,
          regularPriceVnd: 2_000_000,
          flashPriceVnd: 1_600_000,
          flashQuota: 10,
          perUserLimit: 5,
        },
      ],
    });
    const fsOrderId = randomUUID();
    await campaignsService.reserveFlashSale({
      flashSaleId: fsEvt.id,
      skuId: skuA,
      orderId: fsOrderId,
      userId: otherUserId,
      qty: 2,
    });
    await campaignsService.reserveFlashSale({
      flashSaleId: fsEvt.id,
      skuId: skuB,
      orderId: fsOrderId,
      userId: otherUserId,
      qty: 1,
    });
    const released = await campaignsService.releaseFlashSale({ orderId: fsOrderId });
    expect(released.releasedCount).toBe(2);

    // 4. Concurrent duplicate issueReceipt retries return idempotent replay (zero 500s, identical receiptNumber)
    const rcptOrderId = randomUUID();
    const rcptTxId = randomUUID();
    const receipts = await Promise.all(
      Array.from({ length: 4 }, () =>
        receiptsService.issueReceipt(
          {
            orderId: rcptOrderId,
            orderCode: 'TX-RCPT-CONC',
            paymentTxId: rcptTxId,
            receiptType: ReceiptType.PAYMENT,
            amountVnd: 990_000,
            paymentMethod: 'VIETQR',
            paidAt: new Date().toISOString(),
          },
          'corr-rcpt-conc',
        ),
      ),
    );
    expect(new Set(receipts.map((r) => r.receiptNumber)).size).toBe(1);
  });

  it('P1 #4a: social-posts blocks SSRF targets, sets redirect:error, omits signature instead of INTERNAL_SERVICE_SECRET fallback, and hides raw upstream error bodies', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const ssrfTargets = [
      'http://127.0.0.1:4006/internal/orders',
      'http://localhost:4001/v1/auth/jwks',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.5:5432/',
      'http://172.16.0.1/admin',
      'http://192.168.1.10/secret',
      'http://[::1]:4007/v1/payments/transactions',
      'http://[::ffff:127.0.0.1]:4007/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'file:///etc/passwd',
      'ftp://hooks.example.com/upload',
    ];

    for (const badUrl of ssrfTargets) {
      await expect(
        socialPostsService.testWebhook({ webhookTargetUrl: badUrl }),
      ).rejects.toMatchObject({ status: 400, errorCode: ErrorCode.VALIDATION_ERROR });
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    // When webhookSecret & SOCIAL_WEBHOOK_HMAC_SECRET are unset, NEVER fall back to INTERNAL_SERVICE_SECRET!
    let capturedHeaders: Record<string, string> = {};
    let capturedRedirect: string | undefined;
    fetchSpy.mockImplementationOnce(async (_url, init) => {
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      capturedRedirect = init?.redirect;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const prevEnvSecret = process.env.SOCIAL_WEBHOOK_HMAC_SECRET;
    delete process.env.SOCIAL_WEBHOOK_HMAC_SECRET;
    try {
      const ping = await socialPostsService.testWebhook({
        webhookTargetUrl: 'https://hooks.example.com/public-endpoint',
      });
      expect(ping.ok).toBe(true);
      expect(ping.signatureHeader).toBeNull();
      expect(capturedHeaders['X-TryVibe-Signature']).toBeUndefined();
      expect(capturedRedirect).toBe('error');

      // Non-2xx response on publishSocialPost MUST NOT reflect raw upstream response body!
      const post = await socialPostsService.createSocialPost({
        platform: 'WEBHOOK_CUSTOM',
        publishMode: 'WEBHOOK_DISPATCH',
        title: 'SSRF Error Sanitization Test',
        captionVi: 'Caption test',
        webhookTargetUrl: 'https://hooks.example.com/fail-endpoint',
      });

      fetchSpy.mockImplementationOnce(async () => {
        return new Response('SENSITIVE_INTERNAL_DB_PASSWORD_BANNER_12345', { status: 502 });
      });
      const failedPublish = await socialPostsService.publishSocialPost(post.id);
      expect(failedPublish.ok).toBe(false);
      expect(failedPublish.signatureHeader).toBeNull();
      expect(failedPublish.error).toBe('Webhook responded HTTP 502');
      expect(failedPublish.error).not.toContain('SENSITIVE_INTERNAL_DB_PASSWORD_BANNER_12345');
      expect(failedPublish.post.lastError).not.toContain('SENSITIVE_INTERNAL_DB_PASSWORD_BANNER_12345');
    } finally {
      if (prevEnvSecret !== undefined) {
        process.env.SOCIAL_WEBHOOK_HMAC_SECRET = prevEnvSecret;
      }
    }
  });

  it('P1 #4b: SePay status enforces order owner check (403 IDOR block) and internal/admin controllers enforce constant-time x-internal-secret', async () => {
    const ownerUserId = randomUUID();
    const attackerUserId = randomUUID();
    const orderId = randomUUID();
    const orderCode = 'TX-SEPAY-OWN-01';

    await paymentsService.createPaymentIntent(
      {
        orderId,
        orderCode,
        provider: PaymentProvider.VIETQR,
        amountVnd: 1_450_000,
      },
      `idem-sepay-own-${orderId}`,
    );

    vi.spyOn(orderTaxClient, 'fetchOrderEInvoicePayload').mockResolvedValue({
      orderId,
      orderCode,
      customerId: ownerUserId,
      customerEmail: 'owner@tryvibe.vn',
      subtotalVnd: 1_450_000,
      totalDiscountVnd: 0,
      shippingFeeVnd: 0,
      grandTotalVnd: 1_450_000,
      vatInvoiceRequested: false,
      items: [],
    });

    const syncSpy = vi.spyOn(paymentsService, 'syncPendingSePayTransactions');
    const paymentsCtrl = new PaymentsController(paymentsService, config);

    // 1. Missing x-internal-secret on SePay status or admin routes -> 403
    await expect(
      paymentsCtrl.getSePayOrderStatus(orderCode, { 'x-user-id': ownerUserId }),
    ).rejects.toMatchObject({ status: 403, errorCode: ErrorCode.FORBIDDEN });
    await expect(
      paymentsCtrl.listTransactions({}, {}),
    ).rejects.toMatchObject({ status: 403, errorCode: ErrorCode.FORBIDDEN });
    await expect(
      paymentsCtrl.syncSePayTransactions({ 'x-internal-secret': 'wrong-secret' }),
    ).rejects.toMatchObject({ status: 403, errorCode: ErrorCode.FORBIDDEN });
    await expect(
      paymentsCtrl.createRefund({}, {}, {} as Request),
    ).rejects.toMatchObject({ status: 403, errorCode: ErrorCode.FORBIDDEN });

    // 2. Different customer x-user-id -> 403 FORBIDDEN (IDOR blocked BEFORE any SePay sync!)
    await expect(
      paymentsCtrl.getSePayOrderStatus(orderCode, {
        'x-internal-secret': TEST_INTERNAL_SECRET,
        'x-user-id': attackerUserId,
        'x-actor-roles': 'CUSTOMER',
        'x-portal-scope': 'STOREFRONT',
      }),
    ).rejects.toMatchObject({ status: 403, errorCode: ErrorCode.FORBIDDEN });
    expect(syncSpy).not.toHaveBeenCalled();

    // 3. Owning customer x-user-id -> 200 OK
    const ownerRes = await paymentsCtrl.getSePayOrderStatus(orderCode, {
      'x-internal-secret': TEST_INTERNAL_SECRET,
      'x-user-id': ownerUserId,
      'x-actor-roles': 'CUSTOMER',
      'x-portal-scope': 'STOREFRONT',
    });
    expect(ownerRes.data?.orderCode).toBe(orderCode);
    expect(ownerRes.data?.amountVnd).toBe(1_450_000);

    // 4. Admin caller (non-STOREFRONT) -> 200 OK
    const adminRes = await paymentsCtrl.getSePayOrderStatus(orderCode, {
      'x-internal-secret': TEST_INTERNAL_SECRET,
      'x-user-id': attackerUserId,
      'x-actor-roles': 'SUPER_ADMIN',
    });
    expect(adminRes.data?.orderCode).toBe(orderCode);

    // 5. MarketingInternalController, EInvoiceController & AffiliateAttributionController enforce x-internal-secret
    const mktCtrl = new MarketingInternalController(
      {} as HeroStageService,
      campaignsService,
      promotionsService,
      socialPostsService,
      {} as KolEcosystemService,
      config,
    );
    await expect(mktCtrl.listHeroSlots({}, {})).rejects.toMatchObject({ status: 403 });
    await expect(mktCtrl.approvePromotionHitl(randomUUID(), {}, {})).rejects.toMatchObject({ status: 403 });
    await expect(mktCtrl.killSwitchCampaign(randomUUID(), {}, {})).rejects.toMatchObject({ status: 403 });
    await expect(mktCtrl.approveKolSettlement(randomUUID(), {})).rejects.toMatchObject({ status: 403 });
    await expect(mktCtrl.testSocialWebhook({}, {})).rejects.toMatchObject({ status: 403 });

    const einvCtrl = new EInvoiceController({} as EInvoiceService, config);
    await expect(
      einvCtrl.handleInternalRmaRefund(
        { orderId, orderCode, rmaId: randomUUID(), refundAmountVnd: 100_000 },
        {},
      ),
    ).rejects.toMatchObject({ status: 403 });

    const affCtrl = new AffiliateAttributionController(
      {} as AffiliateAttributionService,
      promotionsService,
      {} as KolEcosystemService,
      config,
    );
    await expect(affCtrl.recordOrderCommission({}, {})).rejects.toMatchObject({ status: 403 });
  });

  it('P1 #4c: env.ts defaults SePay/VietQR to MB Bank 970422 / 0000000000 / TRYVIBE ATELIER, INVENTORY_SERVICE_URL to :4004, socialWebhookSecret to empty, and fails closed in NODE_ENV=production on default secrets', () => {
    const savedKeys = [
      'NODE_ENV',
      'INVENTORY_SERVICE_URL',
      'SOCIAL_WEBHOOK_HMAC_SECRET',
      'INTERNAL_SERVICE_SECRET',
      'VIETQR_WEBHOOK_SECRET',
      'VNPAY_WEBHOOK_SECRET',
      'MOMO_WEBHOOK_SECRET',
      'SEPAY_WEBHOOK_API_KEY',
      'RECEIPT_HMAC_SECRET',
      'VIETQR_PROVIDER',
      'VIETQR_BANK_BIN',
      'VIETQR_ACCOUNT_NO',
      'VIETQR_ACCOUNT_NAME',
      'SEPAY_BANK_CODE',
      'SEPAY_BANK_BIN',
      'SEPAY_ACCOUNT_NO',
      'SEPAY_ACCOUNT_NAME',
      'SEPAY_API_TOKEN',
      'EINVOICE_SELLER_BANK_ACCOUNT',
    ] as const;
    const backup: Record<string, string | undefined> = {};
    for (const key of savedKeys) {
      backup[key] = process.env[key];
    }

    try {
      process.env.NODE_ENV = 'test';
      process.env.INVENTORY_SERVICE_URL = '';
      process.env.SOCIAL_WEBHOOK_HMAC_SECRET = '';
      process.env.VIETQR_PROVIDER = '';
      process.env.VIETQR_BANK_BIN = '';
      process.env.VIETQR_ACCOUNT_NO = '';
      process.env.VIETQR_ACCOUNT_NAME = '';
      process.env.SEPAY_BANK_CODE = '';
      process.env.SEPAY_BANK_BIN = '';
      process.env.SEPAY_ACCOUNT_NO = '';
      process.env.SEPAY_ACCOUNT_NAME = '';
      process.env.SEPAY_API_TOKEN = '';
      process.env.EINVOICE_SELLER_BANK_ACCOUNT = '';
      const devCfg = loadPaymentPromoConfig();
      expect(devCfg.upstreams.inventoryServiceUrl).toBe('http://127.0.0.1:4004');
      expect(devCfg.marketing?.socialWebhookSecret).toBe('');
      expect(devCfg.marketing?.socialWebhookSecret).not.toBe(devCfg.internalServiceSecret);
      expect(devCfg.vietqrProvider).toBe('sepay');
      expect(devCfg.vietqr).toEqual({
        bankBin: '970422',
        accountNo: '0000000000',
        accountName: 'TRYVIBE ATELIER',
      });
      expect(devCfg.sepay.bankCode).toBe('MB');
      expect(devCfg.sepay.bankBin).toBe('970422');
      expect(devCfg.sepay.bankName).toContain('MB Bank');
      expect(devCfg.sepay.accountNo).toBe('0000000000');
      expect(devCfg.sepay.accountName).toBe('TRYVIBE ATELIER');
      expect(devCfg.einvoice?.sellerBankAccount).toContain('0000000000');
      expect(devCfg.einvoice?.sellerBankAccount).not.toContain('088820269999');

      // Production with dev defaults MUST fail closed!
      process.env.NODE_ENV = 'production';
      process.env.INTERNAL_SERVICE_SECRET = DEV_DEFAULT_SECRETS.INTERNAL_SERVICE_SECRET;
      process.env.VIETQR_WEBHOOK_SECRET = DEV_DEFAULT_SECRETS.VIETQR_WEBHOOK_SECRET;
      process.env.VNPAY_WEBHOOK_SECRET = DEV_DEFAULT_SECRETS.VNPAY_WEBHOOK_SECRET;
      process.env.MOMO_WEBHOOK_SECRET = DEV_DEFAULT_SECRETS.MOMO_WEBHOOK_SECRET;
      process.env.SEPAY_WEBHOOK_API_KEY = DEV_DEFAULT_SECRETS.SEPAY_WEBHOOK_API_KEY;
      process.env.RECEIPT_HMAC_SECRET = DEV_DEFAULT_SECRETS.RECEIPT_HMAC_SECRET;
      expect(() => loadPaymentPromoConfig()).toThrow(/SECURITY FAIL-CLOSED/);

      // Production with real distinct non-default secrets loads cleanly
      process.env.INTERNAL_SERVICE_SECRET = 'prod-strong-internal-secret-99887766';
      process.env.VIETQR_WEBHOOK_SECRET = 'prod-strong-vietqr-secret-99887766';
      process.env.VNPAY_WEBHOOK_SECRET = 'prod-strong-vnpay-secret-99887766';
      process.env.MOMO_WEBHOOK_SECRET = 'prod-strong-momo-secret-99887766';
      process.env.SEPAY_WEBHOOK_API_KEY = 'prod-strong-sepay-key-99887766';
      process.env.RECEIPT_HMAC_SECRET = 'prod-strong-receipt-secret-99887766';
      const prodCfg = loadPaymentPromoConfig();
      expect(prodCfg.nodeEnv).toBe('production');
      expect(prodCfg.upstreams.inventoryServiceUrl).toBe('http://127.0.0.1:4004');
    } finally {
      for (const key of savedKeys) {
        if (backup[key] === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = backup[key];
        }
      }
    }
  });
});
