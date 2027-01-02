import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import type * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { Module } from '@nestjs/common';
import { APP_FILTER, NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Request, Response } from 'express';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ErrorCode,
  EVENT_NAMES,
  PaymentProvider,
  PaymentTransactionStatus,
  ReceiptType,
} from '@atelier/contracts';
import {
  createIsolatedPgClient,
  ensureOutboxAndProcessedEventsSchema,
  insertOutboxEvent,
  OutboxRelayRunner,
  type AtelierDbClient,
  type AtelierDbExecutor,
} from '@atelier/db-client';
import { BiPaymentSummaryController } from '../bi/bi-payment-summary.controller';
import { BiPaymentSummaryService } from '../bi/bi-payment-summary.service';
import { PaymentRedisService } from '../cache/payment-redis.service';
import { ApiExceptionFilter } from '../common/payment-api.exception';
import {
  DEV_DEFAULT_SECRETS,
  isInsecureSePayWebhookKey,
  PAYMENT_CONFIG_TOKEN,
  type PaymentPromoConfig,
} from '../config/env';
import { PaymentDbService } from '../db/payment-db.service';
import { DocumentStorageService } from '../documents/document-storage.service';
import { OrderTaxClientService } from '../documents/order-tax-client.service';
import { EInvoiceController } from '../einvoice/einvoice.controller';
import { EInvoiceService } from '../einvoice/einvoice.service';
import {
  MisaMeInvoiceAdapter,
  safeTvanFetch,
  ViettelSInvoiceAdapter,
  VnptInvoiceAdapter,
} from '../einvoice/adapters/tvan-production.adapters';
import { AffiliateAttributionController } from '../marketing/affiliate-attribution.controller';
import { AffiliateAttributionService } from '../marketing/affiliate-attribution.service';
import { CampaignsFlashSaleController } from '../marketing/campaigns-flash-sale.controller';
import { CampaignsFlashSaleService } from '../marketing/campaigns-flash-sale.service';
import { HeroStageService } from '../marketing/hero-stage.service';
import { KolEcosystemService } from '../marketing/kol-ecosystem.service';
import { MarketingInternalController } from '../marketing/marketing-internal.controller';
import { PaymentEventPublisherService } from '../messaging/payment-event-publisher.service';
import { PaymentMessagingLifecycleService } from '../messaging/payment-messaging.service';
import { PaymentOutboxEventsController } from '../messaging/payment-outbox-events.controller';
import { PromotionsController } from '../promotions/promotions.controller';
import { PromotionsService } from '../promotions/promotions.service';
import { ReceiptsController } from '../receipts/receipts.controller';
import { ReceiptsService } from '../receipts/receipts.service';
import { PaymentPromoController } from '../service.controller';
import { MomoAdapter } from './adapters/momo.adapter';
import { PayOsAdapter } from './adapters/payos.adapter';
import { SePayAdapter } from './adapters/sepay.adapter';
import { VnpayAdapter } from './adapters/vnpay.adapter';
import { computeHmacSha256Hex } from './payment-helpers';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { RuntimePaymentConfigSyncService } from './runtime-payment-config-sync.service';

const TEST_INTERNAL_SECRET = 'sec-com-outbox-regression-secret-2026!';

function createTestConfig(tmpDir: string): PaymentPromoConfig {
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
      notifyReviewServiceUrl: 'http://127.0.0.1:4008',
    },
    marketing: {
      previewHmacSecret: 'test-preview-hmac',
      socialWebhookSecret: '',
      metaPageId: '',
      metaPageAccessToken: '',
      ollamaBaseUrl: 'http://127.0.0.1:11434',
      ollamaModel: 'qwen3.5:4b',
    },
    webhookSecrets: {
      VIETQR: 'vietqr-test-secret-2026',
      VNPAY: 'vnpay-test-secret-2026',
      MOMO: 'momo-test-secret-2026',
    },
    vietqrProvider: 'sepay',
    vietqr: {
      bankBin: '970422',
      accountNo: '0000000000',
      accountName: 'TRYVIBE FASHION STORE',
    },
    sepay: {
      bankCode: 'MB',
      bankBin: '970422',
      bankName: 'MB Bank',
      accountNo: '0000000000',
      accountName: 'TRYVIBE FASHION STORE',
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
      hmacSecret: 'receipt-test-hmac-secret-2026',
    },
  };
}

function wrapDb(client: AtelierDbClient): PaymentDbService {
  return {
    isReady: () => true,
    getMode: () => 'pglite',
    ping: async () => ({ ok: true, latencyMs: 1, mode: 'pglite', detail: 'ok' }),
    query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
      client.query<T>(sql, params),
    exec: (sql: string) => client.exec(sql),
    transaction: <T>(fn: (tx: AtelierDbExecutor) => Promise<T>) => client.transaction(fn),
  } as unknown as PaymentDbService;
}

describe('SEC-COM-03, SEC-COM-07, P0-02 (Outbox Relay) & P2-03 (Ollama Timeout) Regressions', () => {
  let pgClient: AtelierDbClient;
  let dbService: PaymentDbService;
  let tmpRoot: string;
  let config: PaymentPromoConfig;
  let receiptsService: ReceiptsService;
  let paymentsService: PaymentsService;
  let promotionsService: PromotionsService;
  let campaignsService: CampaignsFlashSaleService;
  let affiliateService: AffiliateAttributionService;
  let messagingService: PaymentMessagingLifecycleService;
  let vnpayAdapter: VnpayAdapter;
  let sepayAdapter: SePayAdapter;
  let redisReleaseSpy: ReturnType<typeof vi.fn>;
  let app: NestExpressApplication;
  let baseUrl = '';

  beforeAll(async () => {
    const projectTmp =
      process.env.TEMP || path.resolve(__dirname, '../../../../.project-data/tmp');
    fs.mkdirSync(projectTmp, { recursive: true });
    tmpRoot = fs.mkdtempSync(path.join(projectTmp, 'payment-sec-outbox-reg-'));
    config = createTestConfig(tmpRoot);

    pgClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://127.0.0.1:59996/payment_db_sec_outbox_reg',
      dbName: `payment_db_sec_outbox_${Date.now()}`,
      dataDirRoot: path.join(tmpRoot, 'pgdata'),
      forcePglite: true,
    });

    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../db/schema.sql'), 'utf8');
    await pgClient.exec(schemaSql);
    await ensureOutboxAndProcessedEventsSchema(pgClient);
    await pgClient.exec(schemaSql);

    dbService = wrapDb(pgClient);
    const publisher = {
      isConnected: () => false,
      publishPaymentSucceeded: vi.fn(async () => false),
      publishPaymentLateDetected: vi.fn(async () => false),
    } as unknown as PaymentEventPublisherService;

    redisReleaseSpy = vi.fn(async () => undefined);
    const redisStub = {
      checkHealth: async () => ({ ok: false, latencyMs: 0, detail: 'offline' }),
      clearPromotionCaches: vi.fn(async () => 0),
      tryAcquireFlashCounter: vi.fn(async () => ({ allowed: true, available: false })),
      releaseFlashCounter: redisReleaseSpy,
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

    const storage = new DocumentStorageService(config);
    const orderTaxClient = new OrderTaxClientService(config);
    receiptsService = new ReceiptsService(config, dbService, storage, orderTaxClient);
    vnpayAdapter = new VnpayAdapter(config);
    sepayAdapter = new SePayAdapter(config);
    paymentsService = new PaymentsService(
      config,
      dbService,
      publisher,
      new PayOsAdapter(config),
      vnpayAdapter,
      new MomoAdapter(config),
      sepayAdapter,
      receiptsService,
      undefined,
      orderTaxClient,
    );
    promotionsService = new PromotionsService(dbService, redisStub, config);
    campaignsService = new CampaignsFlashSaleService(dbService, redisStub, config);
    affiliateService = new AffiliateAttributionService(dbService);
    messagingService = new PaymentMessagingLifecycleService(
      config,
      dbService,
      paymentsService,
      affiliateService,
    );

    const einvoiceStub = {
      listSeries: async () => [],
      getByOrderCode: async (orderCode: string) => [
        { id: '11111111-1111-4111-8111-111111111111', orderCode, invoiceKind: 'ORIGINAL' },
      ],
      getEInvoicePdf: async (id: string) => ({
        buffer: Buffer.from(`%PDF-1.4\n${id}`),
        filename: `${id}.pdf`,
      }),
      getEInvoiceXml: async (id: string) => ({
        xml: `<HDon id="${id}"/>`,
        filename: `${id}.xml`,
        sha256: 'abc',
      }),
      issueForOrder: async () => ({ id: '11111111-1111-4111-8111-111111111111' }),
      listAdminEInvoices: async () => ({ items: [], total: 0 }),
      getAuditLogs: async () => [],
      getById: async (id: string) => ({ id }),
      rejectDirectMutation: async () => {
        throw new Error('TAX_DOCUMENT_IMMUTABLE');
      },
    } as unknown as EInvoiceService;

    const kolStub = {
      listSeedingShipments: async () => ({ items: [], total: 0 }),
      listSettlements: async () => ({ items: [], total: 0 }),
    } as unknown as KolEcosystemService;

    const biStub = {
      getPaymentEInvoiceSummary: async () => ({ ok: true }),
    } as unknown as BiPaymentSummaryService;

    @Module({
      controllers: [
        PaymentPromoController,
        ReceiptsController,
        EInvoiceController,
        PromotionsController,
        CampaignsFlashSaleController,
        AffiliateAttributionController,
        MarketingInternalController,
        PaymentsController,
        BiPaymentSummaryController,
        PaymentOutboxEventsController,
      ],
      providers: [
        { provide: PAYMENT_CONFIG_TOKEN, useValue: config },
        { provide: APP_FILTER, useClass: ApiExceptionFilter },
        { provide: PaymentDbService, useValue: dbService },
        { provide: PaymentRedisService, useValue: redisStub },
        { provide: PaymentEventPublisherService, useValue: publisher },
        { provide: ReceiptsService, useValue: receiptsService },
        { provide: EInvoiceService, useValue: einvoiceStub },
        { provide: PromotionsService, useValue: promotionsService },
        { provide: CampaignsFlashSaleService, useValue: campaignsService },
        { provide: HeroStageService, useValue: {} as HeroStageService },
        { provide: AffiliateAttributionService, useValue: affiliateService },
        { provide: KolEcosystemService, useValue: kolStub },
        { provide: PaymentsService, useValue: paymentsService },
        { provide: BiPaymentSummaryService, useValue: biStub },
        { provide: PaymentMessagingLifecycleService, useValue: messagingService },
      ],
    })
    class SecComOutboxTestModule {}

    app = await NestFactory.create<NestExpressApplication>(SecComOutboxTestModule, {
      logger: false,
      rawBody: true,
    });
    await app.listen(0, '127.0.0.1');
    const addr = (app.getHttpServer() as http.Server).address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }, 90_000);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
    if (pgClient) {
      await pgClient.close();
    }
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 90_000);

  it('SEC-COM-03: binds receiptId strictly to orderCodeOrId in getReceiptPdfByOrderCode and HTTP /v1/receipts/by-order/:orderCode/pdf', async () => {
    const orderAId = randomUUID();
    const orderBId = randomUUID();
    const receiptA = await receiptsService.issueReceipt(
      {
        orderId: orderAId,
        orderCode: 'ORD-IDOR-A-2026',
        paymentTxId: randomUUID(),
        receiptType: ReceiptType.PAYMENT,
        amountVnd: 1_100_000,
        paymentMethod: 'VIETQR',
        buyerName: 'Customer A',
        buyerEmail: 'a@tryvibe.vn',
        paidAt: new Date().toISOString(),
      },
      'corr-idor-a',
    );
    const receiptB = await receiptsService.issueReceipt(
      {
        orderId: orderBId,
        orderCode: 'ORD-IDOR-B-2026',
        paymentTxId: randomUUID(),
        receiptType: ReceiptType.PAYMENT,
        amountVnd: 2_200_000,
        paymentMethod: 'VIETQR',
        buyerName: 'Victim B',
        buyerEmail: 'victim-b@tryvibe.vn',
        paidAt: new Date().toISOString(),
      },
      'corr-idor-b',
    );

    // Cross-order receiptId MUST fail closed with 404 (both by orderCode and by orderId UUID)
    await expect(
      receiptsService.getReceiptPdfByOrderCode('ORD-IDOR-A-2026', undefined, receiptB.id),
    ).rejects.toMatchObject({ status: 404, errorCode: ErrorCode.NOT_FOUND });

    await expect(
      receiptsService.getReceiptPdfByOrderCode(orderAId, undefined, receiptB.id),
    ).rejects.toMatchObject({ status: 404, errorCode: ErrorCode.NOT_FOUND });

    // Malformed receiptId MUST reject with 400 (never silently ignore)
    await expect(
      receiptsService.getReceiptPdfByOrderCode('ORD-IDOR-A-2026', undefined, 'not-a-uuid'),
    ).rejects.toMatchObject({ status: 400, errorCode: ErrorCode.VALIDATION_ERROR });

    // Own receiptId succeeds by both orderCode and orderId UUID
    const ownByCode = await receiptsService.getReceiptPdfByOrderCode(
      'ORD-IDOR-A-2026',
      undefined,
      receiptA.id,
    );
    expect(ownByCode.buffer.subarray(0, 5).toString('utf8')).toBe('%PDF-');
    expect(ownByCode.filename).toContain(receiptA.receiptNumber);

    const ownByUuid = await receiptsService.getReceiptPdfByOrderCode(
      orderAId,
      undefined,
      receiptA.id,
    );
    expect(ownByUuid.buffer.subarray(0, 5).toString('utf8')).toBe('%PDF-');

    // HTTP route enforces the exact same cross-order binding AND internal secret
    const idorHttpRes = await fetch(
      `${baseUrl}/v1/receipts/by-order/ORD-IDOR-A-2026/pdf?receiptId=${encodeURIComponent(receiptB.id)}`,
      { headers: { 'x-internal-secret': TEST_INTERNAL_SECRET } },
    );
    expect(idorHttpRes.status).toBe(404);

    const ownHttpRes = await fetch(
      `${baseUrl}/v1/receipts/by-order/ORD-IDOR-A-2026/pdf?receiptId=${encodeURIComponent(receiptA.id)}`,
      { headers: { 'x-internal-service-secret': TEST_INTERNAL_SECRET } },
    );
    expect(ownHttpRes.status).toBe(200);
    expect(ownHttpRes.headers.get('content-type')).toContain('application/pdf');
  });

  it('SEC-COM-07: enforces x-internal-secret / x-internal-service-secret consistently (including /v1/attribution/track) while keeping /health, public receipt verify, and signed payment webhooks public', async () => {
    // 1. Public health/readiness endpoints succeed without internal secret
    const healthRes = await fetch(`${baseUrl}/health`);
    expect(healthRes.status).toBe(200);
    const readyRes = await fetch(`${baseUrl}/ready`);
    expect(readyRes.status).toBe(200);

    // 2. Public receipt QR verification endpoints succeed without internal secret
    const verifyOrderId = randomUUID();
    const verifyReceipt = await receiptsService.issueReceipt(
      {
        orderId: verifyOrderId,
        orderCode: 'ORD-PUB-VERIFY-01',
        paymentTxId: randomUUID(),
        receiptType: ReceiptType.PAYMENT,
        amountVnd: 950_000,
        paymentMethod: 'VIETQR',
        paidAt: new Date().toISOString(),
      },
      'corr-pub-verify',
    );
    const verifyRes = await fetch(
      `${baseUrl}/v1/receipts/verify/${encodeURIComponent(verifyReceipt.publicVerifyToken)}`,
    );
    expect(verifyRes.status).toBe(200);
    const verifyPdfRes = await fetch(
      `${baseUrl}/v1/receipts/verify/${encodeURIComponent(verifyReceipt.publicVerifyToken)}/pdf`,
    );
    expect(verifyPdfRes.status).toBe(200);

    // 3. Affiliate attribution click tracking rejects unauthenticated / wrong-secret callers (403) and succeeds with internal secret (SEC-XSVC-05)
    const unauthTrackRes = await fetch(`${baseUrl}/v1/attribution/track`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        utmSource: 'instagram',
        utmCampaign: 'spring-2026',
        landingPath: '/bo-suu-tap',
      }),
    });
    expect(unauthTrackRes.status).toBe(403);

    const wrongTrackRes = await fetch(`${baseUrl}/v1/attribution/track`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-secret': 'wrong-secret',
      },
      body: JSON.stringify({
        utmSource: 'instagram',
        utmCampaign: 'spring-2026',
        landingPath: '/bo-suu-tap',
      }),
    });
    expect(wrongTrackRes.status).toBe(403);

    const trackRes = await fetch(`${baseUrl}/v1/attribution/track`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-secret': TEST_INTERNAL_SECRET,
      },
      body: JSON.stringify({
        utmSource: 'instagram',
        utmCampaign: 'spring-2026',
        landingPath: '/bo-suu-tap',
      }),
    });
    expect(trackRes.status).toBe(200);

    // 4. Signed payment gateway webhook works without internal secret
    const webhookOrderId = randomUUID();
    const webhookOrderCode = 'ORD-SIGNED-WH-01';
    await paymentsService.createPaymentIntent(
      {
        orderId: webhookOrderId,
        orderCode: webhookOrderCode,
        provider: PaymentProvider.VIETQR,
        amountVnd: 1_250_000,
      },
      `idem-wh-pub-${webhookOrderId}`,
    );
    const whPayload = {
      eventId: `evt-pub-wh-${webhookOrderId}`,
      orderCode: webhookOrderCode,
      amountVnd: 1_250_000,
      status: 'SUCCEEDED',
    };
    const whRaw = JSON.stringify(whPayload);
    const whSig = computeHmacSha256Hex(whRaw, config.webhookSecrets.VIETQR);
    const whRes = await fetch(`${baseUrl}/v1/webhooks/payments/vietqr`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-webhook-signature': whSig,
      },
      body: whRaw,
    });
    expect(whRes.status).toBe(200);

    // 5. All guarded routes reject missing & wrong secret with 403 and accept both x-internal-secret & x-internal-service-secret
    const guardedGetRoutes = [
      '/api/v1/payments/meta',
      '/v1/einvoices/series',
      '/v1/einvoices',
      '/v1/einvoices/by-order/ORD-IDOR-A-2026',
      '/v1/einvoices/by-order/ORD-IDOR-A-2026/pdf',
      '/v1/einvoices/by-order/ORD-IDOR-A-2026/xml',
      '/v1/einvoices/11111111-1111-4111-8111-111111111111',
      '/v1/einvoices/11111111-1111-4111-8111-111111111111/pdf',
      '/v1/einvoices/11111111-1111-4111-8111-111111111111/xml',
      '/v1/einvoices/11111111-1111-4111-8111-111111111111/audit-logs',
      '/v1/receipts',
      `/v1/receipts/by-order/${verifyReceipt.orderCode}`,
      `/v1/receipts/${verifyReceipt.id}`,
      `/v1/receipts/${verifyReceipt.id}/pdf`,
      '/v1/promotions',
      '/v1/promotions/active',
      '/v1/promotions/admin',
      '/v1/campaigns/public',
      '/v1/campaigns',
      '/v1/flash-sales/active',
      '/v1/flash-sales',
      '/v1/promo-banners/active',
      '/v1/promo-banners',
      '/v1/analytics/attribution',
      '/v1/affiliates/commissions',
      '/internal/marketing/kol-seedings',
      '/internal/marketing/kol-settlements',
      '/v1/affiliates',
      '/v1/internal/bi/payment-einvoice-summary',
    ];

    for (const route of guardedGetRoutes) {
      const noSecret = await fetch(`${baseUrl}${route}`);
      expect(noSecret.status, `GET ${route} without secret must return 403`).toBe(403);

      const badSecret = await fetch(`${baseUrl}${route}`, {
        headers: { 'x-internal-secret': 'wrong-secret' },
      });
      expect(badSecret.status, `GET ${route} with wrong secret must return 403`).toBe(403);

      const goodSecret = await fetch(`${baseUrl}${route}`, {
        headers: { 'x-internal-service-secret': TEST_INTERNAL_SECRET },
      });
      expect(goodSecret.status, `GET ${route} with x-internal-service-secret must succeed`).toBe(
        200,
      );
    }

    // 6. Guarded mutating routes (including simulators!) reject missing secret with 403
    const guardedPostRoutes = [
      '/v1/attribution/track',
      '/v1/payments/sepay/simulate',
      '/v1/payments/dev-simulate-webhook',
      '/v1/einvoices/issue-for-order',
      '/v1/receipts/issue',
      '/v1/promotions/evaluate',
      '/v1/promotions/lock',
      '/v1/flash-sales/reserve',
      '/v1/affiliates/payouts',
      '/internal/marketing/kol-settlements',
    ];
    for (const route of guardedPostRoutes) {
      const noSecret = await fetch(`${baseUrl}${route}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(noSecret.status, `POST ${route} without secret must return 403`).toBe(403);
    }

    // 7. EInvoice by-order PDF/XML also strictly binds einvoiceId to orderCode (rejecting foreign ID with 404)
    const crossEinvPdf = await fetch(
      `${baseUrl}/v1/einvoices/by-order/ORD-IDOR-A-2026/pdf?einvoiceId=99999999-9999-4999-8999-999999999999`,
      { headers: { 'x-internal-secret': TEST_INTERNAL_SECRET } },
    );
    expect(crossEinvPdf.status).toBe(404);

    // 8. Controller-level direct check: mismatched pair of x-internal-secret + x-internal-service-secret rejects 403
    const ctrl = new PaymentsController(paymentsService, config);
    await expect(
      ctrl.devSimulateWebhook(
        {},
        {
          'x-internal-secret': TEST_INTERNAL_SECRET,
          'x-internal-service-secret': 'tampered-other-header',
        },
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect(ctrl).toBeDefined();
    void (({} as Request), ({} as Response));
  });

  it('P0-02: POST /internal/events/outbox rejects missing/wrong secret (403) and handles order.cancelled_paid & order.cod_collected idempotently', async () => {
    // 1. Missing & wrong secret -> 403
    const missingRes = await fetch(`${baseUrl}/internal/events/outbox`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ routingKey: EVENT_NAMES.ORDER_COD_COLLECTED, eventId: 'evt-unauth' }),
    });
    expect(missingRes.status).toBe(403);

    const wrongRes = await fetch(`${baseUrl}/internal/events/outbox`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-service-secret': 'invalid-secret',
      },
      body: JSON.stringify({ routingKey: EVENT_NAMES.ORDER_COD_COLLECTED, eventId: 'evt-wrong' }),
    });
    expect(wrongRes.status).toBe(403);

    // 2. order.cancelled_paid -> creates REFUND once, replays idempotently as duplicate: true
    const paidOrderId = randomUUID();
    const paidOrderCode = 'ORD-OUTBOX-CANCEL-01';
    await paymentsService.createPaymentIntent(
      {
        orderId: paidOrderId,
        orderCode: paidOrderCode,
        provider: PaymentProvider.VIETQR,
        amountVnd: 1_500_000,
      },
      `idem-cancel-${paidOrderId}`,
    );
    await paymentsService.devSimulateWebhook({ orderCode: paidOrderCode }, 'corr-settle-cancel');

    const cancelEventId = `evt-cancel-paid-${paidOrderId}`;
    const cancelEnvelope = {
      eventId: cancelEventId,
      eventName: EVENT_NAMES.ORDER_CANCELLED_PAID,
      eventType: EVENT_NAMES.ORDER_CANCELLED_PAID,
      routingKey: EVENT_NAMES.ORDER_CANCELLED_PAID,
      aggregateType: 'order',
      aggregateId: paidOrderId,
      correlationId: 'corr-outbox-cancel-1',
      occurredAt: new Date().toISOString(),
      payload: {
        orderId: paidOrderId,
        orderCode: paidOrderCode,
        refundAmountVnd: 1_500_000,
        reason: 'Customer cancelled paid order',
        cancelledAt: new Date().toISOString(),
      },
    };

    const firstCancelRes = await fetch(`${baseUrl}/internal/events/outbox`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-secret': TEST_INTERNAL_SECRET,
      },
      body: JSON.stringify(cancelEnvelope),
    });
    expect(firstCancelRes.status).toBe(200);
    const firstCancelJson = (await firstCancelRes.json()) as {
      ok: boolean;
      handled: boolean;
      duplicate: boolean;
    };
    expect(firstCancelJson.ok).toBe(true);
    expect(firstCancelJson.handled).toBe(true);
    expect(firstCancelJson.duplicate).toBe(false);

    // Replay same eventId via x-internal-service-secret -> duplicate: true, handled: false
    const replayCancelRes = await fetch(`${baseUrl}/internal/events/outbox`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-service-secret': TEST_INTERNAL_SECRET,
      },
      body: JSON.stringify(cancelEnvelope),
    });
    expect(replayCancelRes.status).toBe(200);
    const replayCancelJson = (await replayCancelRes.json()) as {
      ok: boolean;
      handled: boolean;
      duplicate: boolean;
    };
    expect(replayCancelJson.ok).toBe(true);
    expect(replayCancelJson.handled).toBe(false);
    expect(replayCancelJson.duplicate).toBe(true);

    const refundRows = await pgClient.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM payment_transactions WHERE order_id = $1 AND tx_type = 'REFUND'`,
      [paidOrderId],
    );
    expect(Number(refundRows.rows[0]?.cnt)).toBe(1);

    // 3. order.cod_collected -> transitions COD PENDING -> SUCCEEDED once, replays idempotently
    const codOrderId = randomUUID();
    const codOrderCode = 'ORD-OUTBOX-COD-01';
    await paymentsService.createPaymentIntent(
      {
        orderId: codOrderId,
        orderCode: codOrderCode,
        provider: PaymentProvider.COD,
        amountVnd: 1_800_000,
      },
      `idem-cod-${codOrderId}`,
    );

    const codEventId = `evt-cod-collected-${codOrderId}`;
    const codEnvelope = {
      eventId: codEventId,
      eventName: EVENT_NAMES.ORDER_COD_COLLECTED,
      eventType: EVENT_NAMES.ORDER_COD_COLLECTED,
      routingKey: EVENT_NAMES.ORDER_COD_COLLECTED,
      aggregateType: 'order',
      aggregateId: codOrderId,
      correlationId: 'corr-outbox-cod-1',
      occurredAt: new Date().toISOString(),
      payload: {
        orderId: codOrderId,
        orderCode: codOrderCode,
        amountVnd: 1_800_000,
        carrier: 'GHN',
        collectedAt: new Date().toISOString(),
      },
    };

    const firstCodRes = await fetch(`${baseUrl}/internal/events/outbox`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-service-secret': TEST_INTERNAL_SECRET,
      },
      body: JSON.stringify(codEnvelope),
    });
    expect(firstCodRes.status).toBe(200);
    const firstCodJson = (await firstCodRes.json()) as {
      ok: boolean;
      handled: boolean;
      duplicate: boolean;
    };
    expect(firstCodJson.ok).toBe(true);
    expect(firstCodJson.handled).toBe(true);
    expect(firstCodJson.duplicate).toBe(false);

    const codTxRow = await pgClient.query<{ status: string }>(
      `SELECT status FROM payment_transactions WHERE order_id = $1 AND tx_type = 'CHARGE'`,
      [codOrderId],
    );
    expect(codTxRow.rows[0]?.status).toBe(PaymentTransactionStatus.SUCCEEDED);

    const replayCodRes = await fetch(`${baseUrl}/internal/events/outbox`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-secret': TEST_INTERNAL_SECRET,
      },
      body: JSON.stringify(codEnvelope),
    });
    expect(replayCodRes.status).toBe(200);
    const replayCodJson = (await replayCodRes.json()) as {
      ok: boolean;
      handled: boolean;
      duplicate: boolean;
    };
    expect(replayCodJson.ok).toBe(true);
    expect(replayCodJson.handled).toBe(false);
    expect(replayCodJson.duplicate).toBe(true);
  });

  it('P0-02: PaymentMessagingLifecycleService localHttpRelay routes einvoice.*, receipt.*, flash_sale.*, campaign.flash_sale.* -> notify-review and payment.* -> order-rma', async () => {
    // Clear any prior pending outbox rows created by earlier tests
    await pgClient.query(
      `UPDATE outbox_events SET published = TRUE, published_at = NOW() WHERE published_at IS NULL`,
    );

    const calls: Array<{ url: string; headers: Record<string, string>; routingKey: string }> = [];
    const relayOptions = messagingService.buildLocalHttpRelayOptions();
    const runner = new OutboxRelayRunner({
      db: dbService,
      amqpClient: null,
      localHttpRelay: {
        ...relayOptions,
        fetchFn: async (input, init) => {
          const parsedBody = JSON.parse(String(init?.body ?? '{}')) as { routingKey?: string };
          calls.push({
            url: input,
            headers: (init?.headers ?? {}) as Record<string, string>,
            routingKey: parsedBody.routingKey ?? '',
          });
          return { ok: true, status: 200, text: async () => '{"ok":true}' };
        },
      },
    });

    expect(runner.hasLocalHttpRelay()).toBe(true);

    const routingKeysToTest = [
      'einvoice.issued',
      'receipt.issued',
      'flash_sale.activated',
      'campaign.flash_sale.activated',
      'payment.succeeded',
    ];
    for (const rk of routingKeysToTest) {
      await insertOutboxEvent(dbService, {
        eventId: `local-http-test-${rk}-${randomUUID()}`,
        aggregateType: 'test',
        aggregateId: randomUUID(),
        eventType: rk,
        routingKey: rk,
        payload: { routingKey: rk },
      });
    }

    const flush = await runner.flushOnce();
    expect(flush.claimed).toBe(5);
    expect(flush.published).toBe(5);
    expect(flush.retried).toBe(0);

    const byKey = new Map(calls.map((c) => [c.routingKey, c]));
    expect(byKey.get('einvoice.issued')?.url).toBe('http://127.0.0.1:4008/internal/events/outbox');
    expect(byKey.get('receipt.issued')?.url).toBe('http://127.0.0.1:4008/internal/events/outbox');
    expect(byKey.get('flash_sale.activated')?.url).toBe(
      'http://127.0.0.1:4008/internal/events/outbox',
    );
    expect(byKey.get('campaign.flash_sale.activated')?.url).toBe(
      'http://127.0.0.1:4008/internal/events/outbox',
    );
    expect(byKey.get('payment.succeeded')?.url).toBe(
      'http://127.0.0.1:4006/internal/events/outbox',
    );

    for (const call of calls) {
      expect(call.headers['x-internal-service-secret']).toBe(TEST_INTERNAL_SECRET);
      expect(call.headers['x-internal-secret']).toBe(TEST_INTERNAL_SECRET);
    }
  });

  it('Phase 3B #1: order.cancelled_paid invokes real gateway refund adapter (VNPay) and books PENDING manual payout for Live SePay while keeping manual createRefund unlocked', async () => {
    // 1. VNPay paid order -> order.cancelled_paid MUST call vnpayAdapter.refundTransaction
    const vnpOrderId = randomUUID();
    const vnpOrderCode = 'ORD-3B-VNP-CANCEL-01';
    await paymentsService.createPaymentIntent(
      {
        orderId: vnpOrderId,
        orderCode: vnpOrderCode,
        provider: PaymentProvider.VNPAY,
        amountVnd: 1_200_000,
      },
      `idem-3b-vnp-${vnpOrderId}`,
    );
    await paymentsService.devSimulateWebhook(
      { orderCode: vnpOrderCode, provider: 'VNPAY' },
      'corr-3b-vnp-settle',
    );

    const vnpRefundSpy = vi.spyOn(vnpayAdapter, 'refundTransaction');
    const vnpCancelOut = await paymentsService.handleOrderCancelledPaidEvent(
      `evt-3b-vnp-cancel:${vnpOrderId}`,
      {
        orderId: vnpOrderId,
        orderCode: vnpOrderCode,
        provider: 'VNPAY',
        refundAmountVnd: 1_200_000,
        reason: 'Khách hủy đơn VNPay trước khi đóng gói',
        cancelledAt: new Date().toISOString(),
      },
      'corr-3b-vnp-cancel',
    );
    expect(vnpRefundSpy).toHaveBeenCalledTimes(1);
    expect(vnpCancelOut.refunded).toBe(true);
    expect(vnpCancelOut.pendingManual).toBe(false);

    // 2. Live SePay bank transfer -> order.cancelled_paid books PENDING (NOT fake SUCCEEDED) & keeps manual refund open
    const sepayOrderId = randomUUID();
    const sepayOrderCode = 'ORD-3B-SEPAY-LIVE-01';
    await paymentsService.createPaymentIntent(
      {
        orderId: sepayOrderId,
        orderCode: sepayOrderCode,
        provider: PaymentProvider.VIETQR,
        amountVnd: 980_000,
      },
      `idem-3b-sepay-${sepayOrderId}`,
    );
    await paymentsService.devSimulateWebhook(
      { orderCode: sepayOrderCode, provider: 'VIETQR' },
      'corr-3b-sepay-settle',
    );

    vi.spyOn(sepayAdapter, 'refundTransaction').mockResolvedValueOnce({
      ok: true,
      mode: 'LIVE',
      providerRefundId: 'SEPAY-MANUAL-001',
      providerCode: 'PENDING_MANUAL_PAYOUT',
      pendingManualPayout: true,
      message: 'Chờ kế toán chuyển khoản hoàn tiền thủ công',
      rawResponse: { provider: 'SEPAY', mode: 'LIVE' },
    });

    const sepayCancelOut = await paymentsService.handleOrderCancelledPaidEvent(
      `evt-3b-sepay-cancel:${sepayOrderId}`,
      {
        orderId: sepayOrderId,
        orderCode: sepayOrderCode,
        provider: 'VIETQR',
        refundAmountVnd: 980_000,
        reason: 'Khách hủy đơn chuyển khoản SePay Live',
        cancelledAt: new Date().toISOString(),
      },
      'corr-3b-sepay-cancel',
    );
    expect(sepayCancelOut.processed).toBe(true);
    expect(sepayCancelOut.refunded).toBe(false);
    expect(sepayCancelOut.pendingManual).toBe(true);

    const txBeforeManual = await paymentsService.getTransactionsByOrderCode(sepayOrderId);
    const chargeBefore = txBeforeManual.find((t) => t.txType === 'CHARGE');
    const refundBefore = txBeforeManual.find((t) => t.txType === 'REFUND');
    expect(chargeBefore?.status).toBe(PaymentTransactionStatus.SUCCEEDED);
    expect(refundBefore?.status).toBe(PaymentTransactionStatus.PENDING);

    // Finance staff subsequently executes manual refund completion via createRefund -> adopts & settles PENDING -> SUCCEEDED
    const manualDone = await paymentsService.createRefund(
      {
        orderId: sepayOrderId,
        amountVnd: 980_000,
        reason: 'Kế toán đã chuyển khoản hoàn tiền UNC FT263601',
        idempotencyKey: `manual-unc:${sepayOrderId}`,
      },
      null,
    );
    expect(manualDone.status).toBe('COMPLETED');
    expect(manualDone.after.status).toBe(PaymentTransactionStatus.REFUNDED);

    const txAfterManual = await paymentsService.getTransactionsByOrderCode(sepayOrderId);
    const refundAfter = txAfterManual.filter((t) => t.txType === 'REFUND');
    expect(refundAfter).toHaveLength(1);
    expect(refundAfter[0]?.status).toBe(PaymentTransactionStatus.SUCCEEDED);
  });

  it('Phase 3B #2 & #3: enforces /v1/payments/return secret & ownership, T-VAN live cancel/SOAP guards, KOL seeding structured address + settlement lock, and promo Redis release + Freeship budget', async () => {
    // 1. /v1/payments/return rejects missing internal secret (403) and blocks cross-user IDOR
    const ownedOrderId = randomUUID();
    const ownedOrderCode = 'ORD-3B-RET-IDOR-01';
    await paymentsService.createPaymentIntent(
      {
        orderId: ownedOrderId,
        orderCode: ownedOrderCode,
        provider: PaymentProvider.VIETQR,
        amountVnd: 1_450_000,
        userId: 'user-owner-123',
      },
      `idem-ret-${ownedOrderId}`,
    );

    const noSecretRet = await fetch(
      `${baseUrl}/v1/payments/return?orderCode=${encodeURIComponent(ownedOrderCode)}`,
    );
    expect(noSecretRet.status).toBe(403);

    const attackerRet = await fetch(
      `${baseUrl}/v1/payments/return?orderCode=${encodeURIComponent(ownedOrderCode)}`,
      {
        headers: {
          'x-internal-secret': TEST_INTERNAL_SECRET,
          'x-user-id': 'attacker-user-999',
        },
      },
    );
    expect(attackerRet.status).toBe(200);
    const attackerBody = (await attackerRet.json()) as { data: { verified: boolean; status: string; amountVnd: number | null; transactionId: string | null } };
    expect(attackerBody.data.verified).toBe(false);
    expect(attackerBody.data.status).toBe('UNAUTHORIZED');
    expect(attackerBody.data.amountVnd).toBeNull();
    expect(attackerBody.data.transactionId).toBeNull();

    const ownerRet = await fetch(
      `${baseUrl}/v1/payments/return?orderCode=${encodeURIComponent(ownedOrderCode)}`,
      {
        headers: {
          'x-internal-secret': TEST_INTERNAL_SECRET,
          'x-user-id': 'user-owner-123',
        },
      },
    );
    expect(ownerRet.status).toBe(200);
    const ownerBody = (await ownerRet.json()) as { data: { verified: boolean; amountVnd: number; transactionId: string } };
    expect(ownerBody.data.verified).toBe(true);
    expect(ownerBody.data.amountVnd).toBe(1_450_000);
    expect(ownerBody.data.transactionId).toBeTruthy();

    // 2. T-VAN production adapters perform real HTTP/SOAP calls and reject upstream failures (no 0-call fake accepted:true or fake SHA-256 CQT)
    const tvanCfg: PaymentPromoConfig = {
      ...config,
      einvoice: {
        ...config.einvoice!,
        misa: {
          apiUrl: 'https://misa-tvan.example.test',
          appId: 'app-1',
          taxCode: '0101234567',
          username: 'u',
          password: 'p',
        },
        vnpt: {
          apiUrl: 'https://vnpt-tvan.example.test',
          account: 'acc-1',
          acPass: 'acpass-1',
          username: 'srv-user',
          password: 'srv-pass',
        },
        viettel: {
          apiUrl: 'https://viettel-tvan.example.test',
          username: 'vt-u',
          password: 'vt-p',
          supplierTaxCode: '0101234567',
        },
      },
    };
    const misaAdapter = new MisaMeInvoiceAdapter(tvanCfg);
    const vnptAdapter = new VnptInvoiceAdapter(tvanCfg);
    const viettelAdapter = new ViettelSInvoiceAdapter(tvanCfg);

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('Forbidden', { status: 403 }));
    await expect(
      misaAdapter.cancelWithForm04SS({
        einvoiceId: randomUUID(),
        providerInvoiceId: 'MISA-INV-01',
        formCode: '1',
        symbol: 'C26TTR',
        invoiceNumber: '00000001',
        cqtCode: 'M1-26-ABC',
        reason: 'Sai MST',
        form04ssRef: '04SS-001',
        cancelledAtIso: new Date().toISOString(),
      }),
    ).rejects.toMatchObject({ status: 502 });

    let capturedSoapBody = '';
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async (_url, init) => {
      capturedSoapBody = String(init?.body ?? '');
      return new Response(
        '<?xml version="1.0"?><soap:Envelope><soap:Body><ImportAndPublishInvResponse><ImportAndPublishInvResult>ERR:5</ImportAndPublishInvResult></ImportAndPublishInvResponse></soap:Body></soap:Envelope>',
        { status: 200 },
      );
    });
    await expect(
      vnptAdapter.issueAndSign({
        einvoiceId: randomUUID(),
        orderId: randomUUID(),
        orderCode: 'ORD-VNPT-01',
        invoiceKind: 'ORIGINAL' as never,
        formCode: '1',
        symbol: 'C26TTR',
        invoiceNumber: '00000009',
        issuedAtIso: new Date().toISOString(),
        paymentMethodLabel: 'TM/CK',
        seller: { legalName: 'TryVibe', taxCode: '0101234567', address: 'HN' },
        buyer: { buyerType: 'PERSONAL', fullName: 'Khách lẻ', address: 'HN', email: 'a@b.c' },
        items: [
          {
            lineNo: 1,
            itemName: 'Áo Polo',
            unitName: 'Chiếc',
            qty: 1,
            unitPriceBeforeVatVnd: 500_000,
            discountAllocatedVnd: 0,
            lineSubtotalBeforeVatVnd: 500_000,
            vatRatePct: 10,
            vatAmountVnd: 50_000,
            lineTotalVnd: 550_000,
          },
        ],
        subtotalBeforeVatVnd: 500_000,
        discountTotalVnd: 0,
        shippingFeeBeforeVatVnd: 0,
        vatRatePct: 10,
        vatAmountVnd: 50_000,
        grandTotalVnd: 550_000,
        amountInWordsVi: 'Năm trăm năm mươi nghìn đồng',
        storefrontPublicUrl: 'http://localhost:3000',
      }),
    ).rejects.toMatchObject({ status: 502 });
    expect(capturedSoapBody).toContain('<ImportAndPublishInv');
    expect(capturedSoapBody).toContain('<Account>acc-1</Account>');
    expect(capturedSoapBody).toContain('<ACpass>acpass-1</ACpass>');

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ errorCode: 'INV_LOCKED', description: 'Đã kê khai thuế' }), {
        status: 400,
      }),
    );
    await expect(
      viettelAdapter.cancelWithForm04SS({
        einvoiceId: randomUUID(),
        providerInvoiceId: 'VTSI-INV-02',
        formCode: '1',
        symbol: 'C26TTR',
        invoiceNumber: '00000002',
        cqtCode: 'M1-26-DEF',
        reason: 'Hủy nhầm',
        form04ssRef: '04SS-002',
        cancelledAtIso: new Date().toISOString(),
      }),
    ).rejects.toMatchObject({ status: 502 });

    // 3. KOL Seeding sends structured ShippingAddressSnapshot object & concurrent createSettlement locks FOR UPDATE without double-payout
    const realKolService = new KolEcosystemService(
      dbService,
      affiliateService,
      promotionsService,
      campaignsService,
      {} as HeroStageService,
      config,
    );
    const kol = await affiliateService.createAffiliate({
      code: 'KOL3BTEST',
      displayName: 'KOL Phase 3B',
      channel: 'TIKTOK',
      commissionRateBps: 1000,
      fixedCastingFeeVnd: 500_000,
    });

    const capturedPayloads: Array<Record<string, unknown>> = [];
    const seededOrderUuid = randomUUID();
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async (_url, init) => {
      capturedPayloads.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          data: {
            orderId: seededOrderUuid,
            orderCode: 'SEED-2026-REAL01',
            seedingCogsVnd: 640_000,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const seedingCreated = await realKolService.createSeedingShipment(
      {
        affiliateId: kol.id,
        items: [{ skuId: 'sku-3b-1', qty: 2 }],
        recipientPhone: '0909123456',
        shippingAddress: '42 Đồng Khởi, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
      },
      'admin@tryvibe.vn',
      'SUPER_ADMIN',
      true,
    );
    expect(capturedPayloads[0]?.shippingAddress).toMatchObject({
      recipientName: 'KOL Phase 3B',
      phone: '0909123456',
      provinceName: 'TP. Hồ Chí Minh',
      districtName: 'Quận 1',
      wardName: 'Phường Bến Nghé',
      streetLine: '42 Đồng Khởi',
    });
    expect(seedingCreated.orderId).toBe(seededOrderUuid);
    expect(seedingCreated.seedingCogsVnd).toBe(640_000);

    const commOrderId = randomUUID();
    await affiliateService.recordOrderCommission({
      orderId: commOrderId,
      orderCode: 'ORD-3B-KOL-COMM',
      affiliateCode: 'KOL3BTEST',
      netOrderBasisVnd: 3_000_000,
    });
    await affiliateService.markOrderDelivered({
      orderId: commOrderId,
      deliveredAt: '2026-01-01T00:00:00.000Z',
    });
    await affiliateService.unlockMaturedCommissions('2026-02-01T00:00:00.000Z');

    const [st1, st2] = await Promise.allSettled([
      realKolService.createSettlement({ affiliateId: kol.id, castingFeeVnd: 0 }, 'fin@tryvibe.vn'),
      realKolService.createSettlement({ affiliateId: kol.id, castingFeeVnd: 0 }, 'fin@tryvibe.vn'),
    ]);
    const stSuccess = [st1, st2].filter((r) => r.status === 'fulfilled');
    const stRejected = [st1, st2].filter((r) => r.status === 'rejected');
    expect(stSuccess).toHaveLength(1);
    expect(stRejected).toHaveLength(1);

    // 4. reapExpiredLockedRedemptions releases Redis flash counter & stacked Freeship records shippingDiscountVnd against budget_cap_vnd
    const prodPromo = await promotionsService.createPromotion({
      code: 'PROD3B100K',
      name: 'Giảm 100K sản phẩm',
      promoType: 'FIXED',
      discountValue: 100_000,
      maxDiscountVnd: 100_000,
      minOrderVnd: 300_000,
      usageLimit: 10,
      perUserLimit: 5,
      stackingGroup: 'PRODUCT',
      budgetCapVnd: 500_000,
      status: 'ACTIVE',
    });
    const shipPromo = await promotionsService.createPromotion({
      code: 'SHIP3B35K',
      name: 'Freeship 35K',
      promoType: 'FREESHIP',
      discountValue: 35_000,
      maxDiscountVnd: 35_000,
      minOrderVnd: 200_000,
      usageLimit: 10,
      perUserLimit: 5,
      stackingGroup: 'SHIPPING',
      budgetCapVnd: 50_000,
      status: 'ACTIVE',
    });
    expect(prodPromo.code).toBe('PROD3B100K');
    expect(shipPromo.code).toBe('SHIP3B35K');

    const stackedOrder1 = randomUUID();
    await promotionsService.lockPromotion({
      orderId: stackedOrder1,
      voucherCode: 'PROD3B100K',
      shippingPromoCode: 'SHIP3B35K',
      discountVnd: 100_000,
      shippingDiscountVnd: 35_000,
      items: [{ skuId: 'sku-p1', unitPriceVnd: 500_000, qty: 1 }],
      subtotalVnd: 500_000,
    });

    // Second stacked order with 35K shipping discount MUST exceed SHIP3B35K's 50K budget_cap_vnd!
    await expect(
      promotionsService.lockPromotion({
        orderId: randomUUID(),
        voucherCode: 'PROD3B100K',
        shippingPromoCode: 'SHIP3B35K',
        discountVnd: 100_000,
        shippingDiscountVnd: 35_000,
        items: [{ skuId: 'sku-p1', unitPriceVnd: 500_000, qty: 1 }],
        subtotalVnd: 500_000,
      }),
    ).rejects.toMatchObject({ status: 409 });

    // Expire stackedOrder1 and reap -> releases BOTH Redis flash counters ('PROD3B100K' and 'SHIP3B35K')
    redisReleaseSpy.mockClear();
    await pgClient.query(
      `UPDATE voucher_redemptions SET expires_at = NOW() - INTERVAL '20 minutes' WHERE order_id = $1::uuid`,
      [stackedOrder1],
    );
    const reapedCount = await promotionsService.reapExpiredLockedRedemptions();
    expect(reapedCount).toBe(2);
    expect(redisReleaseSpy).toHaveBeenCalledWith('PROD3B100K');
    expect(redisReleaseSpy).toHaveBeenCalledWith('SHIP3B35K');
  });

  it('V-01 & V-19: blocks SePay prod placeholder/runtime dev-default downgrade and blocks T-VAN SSRF targets', async () => {
    expect(isInsecureSePayWebhookKey('your_sepay_webhook_api_key_here')).toBe(true);
    expect(isInsecureSePayWebhookKey(DEV_DEFAULT_SECRETS.SEPAY_WEBHOOK_API_KEY)).toBe(true);
    expect(isInsecureSePayWebhookKey('short_key_123')).toBe(true);
    expect(isInsecureSePayWebhookKey('Prod_SePay_Strong_Key_9f8e7d6c5b4a')).toBe(false);

    const strongProdKey = 'Prod_SePay_Strong_Key_9f8e7d6c5b4a';
    const prodCfg: PaymentPromoConfig = {
      ...config,
      nodeEnv: 'production',
      sepay: {
        ...config.sepay,
        webhookApiKey: strongProdKey,
        webhookApiKeyConfigured: true,
      },
    };
    const syncSvc = new RuntimePaymentConfigSyncService(prodCfg);
    syncSvc.applySnapshot({
      payment_banking: {
        vietqrProvider: 'sepay',
        bankCode: 'MB',
        bankBin: '970422',
        bankAccountNo: '1234567890',
        bankAccountName: 'TRYVIBE PROD',
        sepayOrderPrefix: 'TRYVIBE',
        sepayWebhookApiKey: '',
        livePaymentEnabled: true,
      },
    });
    expect(prodCfg.sepay.webhookApiKey).toBe(strongProdKey);

    // If startup key is also blank/dev-default in prod, runtime sync fails closed ('') and adapter rejects dev key
    prodCfg.sepay.webhookApiKey = DEV_DEFAULT_SECRETS.SEPAY_WEBHOOK_API_KEY;
    syncSvc.applySnapshot({
      payment_banking: {
        vietqrProvider: 'sepay',
        bankCode: 'MB',
        bankBin: '970422',
        bankAccountNo: '1234567890',
        bankAccountName: 'TRYVIBE PROD',
        sepayOrderPrefix: 'TRYVIBE',
        sepayWebhookApiKey: '',
        livePaymentEnabled: true,
      },
    });
    expect(prodCfg.sepay.webhookApiKey).toBe('');
    const prodSePayAdapter = new SePayAdapter(prodCfg);
    expect(
      prodSePayAdapter.verifyWebhookAuth({
        authorization: `Apikey ${DEV_DEFAULT_SECRETS.SEPAY_WEBHOOK_API_KEY}`,
      }).valid,
    ).toBe(false);

    // Even if mutated directly to dev default in production, SePayAdapter MUST fail closed
    prodCfg.sepay.webhookApiKey = DEV_DEFAULT_SECRETS.SEPAY_WEBHOOK_API_KEY;
    expect(
      prodSePayAdapter.verifyWebhookAuth({
        authorization: `Apikey ${DEV_DEFAULT_SECRETS.SEPAY_WEBHOOK_API_KEY}`,
      }).valid,
    ).toBe(false);

    // V-19: T-VAN adapters block loopback / metadata / HTTP-in-prod SSRF targets before fetch()
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const ssrfIssueReq = {
      einvoiceId: randomUUID(),
      orderId: randomUUID(),
      orderCode: 'ORD-SSRF-01',
      invoiceKind: 'ORIGINAL' as never,
      formCode: '1',
      symbol: 'C26TTR',
      invoiceNumber: '00000099',
      issuedAtIso: new Date().toISOString(),
      paymentMethodLabel: 'TM/CK',
      seller: { legalName: 'TryVibe', taxCode: '0101234567', address: 'HN' },
      buyer: { buyerType: 'PERSONAL' as const, fullName: 'Khách lẻ', address: 'HN', email: 'a@b.c' },
      items: [
        {
          lineNo: 1,
          itemName: 'Áo Polo',
          unitName: 'Chiếc',
          qty: 1,
          unitPriceBeforeVatVnd: 500_000,
          discountAllocatedVnd: 0,
          lineSubtotalBeforeVatVnd: 500_000,
          vatRatePct: 10,
          vatAmountVnd: 50_000,
          lineTotalVnd: 550_000,
        },
      ],
      subtotalBeforeVatVnd: 500_000,
      discountTotalVnd: 0,
      shippingFeeBeforeVatVnd: 0,
      vatRatePct: 10,
      vatAmountVnd: 50_000,
      grandTotalVnd: 550_000,
      amountInWordsVi: 'Năm trăm năm mươi nghìn đồng',
      storefrontPublicUrl: 'https://tryvibe.vn',
    };

    const ssrfCfg: PaymentPromoConfig = {
      ...prodCfg,
      einvoice: {
        ...prodCfg.einvoice!,
        misa: {
          apiUrl: 'http://127.0.0.1:4001',
          appId: 'app-1',
          taxCode: '0101234567',
          username: 'u',
          password: 'p',
        },
        vnpt: {
          apiUrl: 'http://169.254.169.254/latest/meta-data',
          account: 'acc-1',
          acPass: 'acpass-1',
          username: 'srv-user',
          password: 'srv-pass',
        },
        viettel: {
          apiUrl: 'http://api-vinvoice.viettel.vn',
          username: 'vt-u',
          password: 'vt-p',
          supplierTaxCode: '0101234567',
        },
      },
    };
    fetchSpy.mockClear();
    await expect(new MisaMeInvoiceAdapter(ssrfCfg).issueAndSign(ssrfIssueReq)).rejects.toMatchObject({
      status: 400,
    });
    await expect(new VnptInvoiceAdapter(ssrfCfg).issueAndSign(ssrfIssueReq)).rejects.toMatchObject({
      status: 400,
    });
    await expect(new ViettelSInvoiceAdapter(ssrfCfg).issueAndSign(ssrfIssueReq)).rejects.toMatchObject({
      status: 400,
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    // R2-M04a: safeTvanFetch pins connection to first resolved IP (prevents DNS-rebinding TOCTOU)
    let lookupCalls = 0;
    const rebindingLookup = async () => {
      lookupCalls += 1;
      if (lookupCalls === 1) {
        return [{ address: '198.51.100.10', family: 4 }]; // TEST-NET-2 blocked -> test public 93.184.216.34 vs rebind
      }
      return [{ address: '127.0.0.1', family: 4 }];
    };
    await expect(
      safeTvanFetch('https://tvan.example.com/api', { method: 'POST' }, 'production', rebindingLookup),
    ).rejects.toMatchObject({ status: 400 });
    expect(lookupCalls).toBe(1);
  });
});
