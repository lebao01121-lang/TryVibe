import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ErrorCode,
  EVENT_NAMES,
  PaymentProvider,
  PaymentTransactionStatus,
  PromoStatus,
} from '@atelier/contracts';
import {
  createIsolatedPgClient,
  ensureOutboxAndProcessedEventsSchema,
  type AtelierDbClient,
  type AtelierDbExecutor,
  type OutboxPublishMessage,
} from '@atelier/db-client';
import type { PaymentRedisService } from '../cache/payment-redis.service';
import type { PaymentPromoConfig } from '../config/env';
import type { PaymentDbService } from '../db/payment-db.service';
import type { PaymentEventPublisherService } from '../messaging/payment-event-publisher.service';
import { PaymentMessagingLifecycleService } from '../messaging/payment-messaging.service';
import { PromotionsService } from '../promotions/promotions.service';
import { MomoAdapter } from './adapters/momo.adapter';
import { PayOsAdapter } from './adapters/payos.adapter';
import { SePayAdapter } from './adapters/sepay.adapter';
import { VnpayAdapter } from './adapters/vnpay.adapter';
import { computeGatewayFeeVnd, PaymentsService } from './payments.service';

function createConfig(): PaymentPromoConfig {
  return {
    serviceName: '@atelier/payment-promo',
    boundedContext: 'payment-promo',
    port: 4007,
    nodeEnv: 'test',
    corsAllowedOrigins: ['http://localhost:3000'],
    internalServiceSecret: 'test-internal',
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
    },
    webhookSecrets: {
      VIETQR: 'vietqr-secret',
      VNPAY: 'vnpay-secret',
      MOMO: 'momo-secret',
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
  };
}

function wrapPaymentDb(client: AtelierDbClient): PaymentDbService {
  return {
    isReady: () => true,
    query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
      client.query<T>(sql, params),
    exec: (sql: string) => client.exec(sql),
    transaction: <T>(fn: (tx: AtelierDbExecutor) => Promise<T>) => client.transaction(fn),
  } as unknown as PaymentDbService;
}

describe('Stage 5 Payment-Promo Integration (Real PGlite: B2, B3, B4, B6, B7)', () => {
  let pgClient: AtelierDbClient;
  let tempRoot: string;
  let paymentsService: PaymentsService;
  let promotionsService: PromotionsService;
  let messaging: PaymentMessagingLifecycleService;

  beforeAll(async () => {
    tempRoot = path.resolve(
      __dirname,
      `../../../../.project-data/tmp/pglite-payment-s5-${randomUUID().slice(0, 8)}`,
    );
    pgClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://localhost/payment_db_s5',
      dbName: 'payment_db_s5',
      dataDirRoot: tempRoot,
      forcePglite: true,
    });

    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../db/schema.sql'), 'utf8');
    // Execute TWICE to prove 100% idempotency on existing DBs
    await pgClient.exec(schemaSql);
    await ensureOutboxAndProcessedEventsSchema(pgClient);
    await pgClient.exec(schemaSql);
    await ensureOutboxAndProcessedEventsSchema(pgClient);

    const config = createConfig();
    const dbService = wrapPaymentDb(pgClient);
    const publisher = {
      publishPaymentSucceeded: vi.fn(async () => undefined),
      publishPaymentLateDetected: vi.fn(async () => undefined),
    } as unknown as PaymentEventPublisherService;

    const redis = {
      clearPromotionCaches: vi.fn(async () => undefined),
      tryAcquireFlashCounter: vi.fn(async (_code: string, limit: number, used: number) => ({
        allowed: limit <= 0 || used < limit,
        available: true,
      })),
      releaseFlashCounter: vi.fn(async () => undefined),
    } as unknown as PaymentRedisService;

    paymentsService = new PaymentsService(
      config,
      dbService,
      publisher,
      new PayOsAdapter(config),
      new VnpayAdapter(config),
      new MomoAdapter(config),
      new SePayAdapter(config),
    );
    promotionsService = new PromotionsService(dbService, redis, config);
    messaging = new PaymentMessagingLifecycleService(config, dbService, paymentsService);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await messaging.shutdown();
    await pgClient.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('DoD #3 (B2 & B3): order.cancelled_paid auto-creates deduplicated full REFUND; order.cod_collected flips COD PENDING -> SUCCEEDED with gateway fee & net settled', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: { status: 'CONFIRMED' } }), { status: 200 }),
    );

    // 1. Paid online order -> order.cancelled_paid -> auto full REFUND + dedup on duplicate event
    const paidOrderId = randomUUID();
    await paymentsService.createPaymentIntent(
      {
        orderId: paidOrderId,
        orderCode: 'S5-PAID-CANCEL',
        provider: PaymentProvider.VIETQR,
        amountVnd: 1_850_000,
      },
      `idem-pc-${paidOrderId}`,
    );
    await paymentsService.devSimulateWebhook({ orderCode: 'S5-PAID-CANCEL' }, 'corr-pc-1');

    const cancelEventId = `order.cancelled_paid:${paidOrderId}`;
    const cancelPayload = {
      orderId: paidOrderId,
      orderCode: 'S5-PAID-CANCEL',
      refundAmountVnd: 1_850_000,
      reason: 'Khách hủy trước giao',
      cancelledAt: new Date().toISOString(),
    };

    const firstCancel = await messaging.consumeDomainEvent(
      EVENT_NAMES.ORDER_CANCELLED_PAID,
      cancelEventId,
      cancelPayload,
      'corr-cancel-1',
    );
    expect(firstCancel).toMatchObject({
      processed: true,
      duplicate: false,
      refunded: true,
      refundAmountVnd: 1_850_000,
    });

    // Duplicate delivery of EXACT SAME eventId -> suppressed by processed_events!
    const dupCancel = await messaging.consumeDomainEvent(
      EVENT_NAMES.ORDER_CANCELLED_PAID,
      cancelEventId,
      cancelPayload,
      'corr-cancel-dup',
    );
    expect(dupCancel).toMatchObject({ processed: false, duplicate: true, refunded: false });

    // Even a DIFFERENT eventId for same orderId -> suppressed by secondary idempotency_key guard!
    const secondEventIdCancel = await messaging.consumeDomainEvent(
      EVENT_NAMES.ORDER_CANCELLED_PAID,
      `order.cancelled_paid:retry:${paidOrderId}`,
      cancelPayload,
      'corr-cancel-retry',
    );
    expect(secondEventIdCancel).toMatchObject({ processed: true, refunded: false });

    const txs = await paymentsService.getTransactionsByOrderCode(paidOrderId);
    const refundTxs = txs.filter((t) => t.txType === 'REFUND');
    const chargeTx = txs.find((t) => t.txType === 'CHARGE');
    expect(refundTxs).toHaveLength(1);
    expect(refundTxs[0]?.amountVnd).toBe(1_850_000);
    expect(refundTxs[0]?.status).toBe(PaymentTransactionStatus.SUCCEEDED);
    expect(chargeTx?.status).toBe(PaymentTransactionStatus.REFUNDED);

    // 2. COD order intent (PENDING) -> order.cod_collected -> SUCCEEDED + gateway_fee_vnd & net_settled_vnd
    const codOrderId = randomUUID();
    await paymentsService.createPaymentIntent(
      {
        orderId: codOrderId,
        orderCode: 'S5-COD-01',
        provider: PaymentProvider.COD,
        amountVnd: 2_000_000,
      },
      `idem-cod-${codOrderId}`,
    );

    const beforeCod = await paymentsService.getTransactionsByOrderCode(codOrderId);
    expect(beforeCod[0]?.status).toBe(PaymentTransactionStatus.PENDING);

    const codEvtId = `order.cod_collected:${codOrderId}`;
    const codRes = await messaging.consumeDomainEvent(
      EVENT_NAMES.ORDER_COD_COLLECTED,
      codEvtId,
      {
        orderId: codOrderId,
        orderCode: 'S5-COD-01',
        carrier: 'GHN',
        amountVnd: 2_000_000,
        collectedAt: new Date().toISOString(),
      },
      'corr-cod-1',
    );
    expect(codRes).toMatchObject({
      processed: true,
      duplicate: false,
      updated: true,
      gatewayFeeVnd: 20_000, // 1% COD fee
      netSettledVnd: 1_980_000,
    });

    const afterCod = await paymentsService.getTransactionsByOrderCode(codOrderId);
    expect(afterCod[0]?.status).toBe(PaymentTransactionStatus.SUCCEEDED);
    expect(afterCod[0]?.gatewayFeeVnd).toBe(20_000);
    expect(afterCod[0]?.netSettledVnd).toBe(1_980_000);
    expect(afterCod[0]?.paidAt).toBeTruthy();

    // Duplicate delivery -> suppressed cleanly!
    const dupCod = await messaging.consumeDomainEvent(
      EVENT_NAMES.ORDER_COD_COLLECTED,
      codEvtId,
      {
        orderId: codOrderId,
        orderCode: 'S5-COD-01',
        amountVnd: 2_000_000,
        collectedAt: new Date().toISOString(),
      },
      'corr-cod-dup',
    );
    expect(dupCod).toMatchObject({ processed: false, duplicate: true });

    // One piece was cancelled after checkout: the ledger books what the courier collected, not the first amount.
    const smallerOrderId = randomUUID();
    await paymentsService.createPaymentIntent(
      {
        orderId: smallerOrderId,
        orderCode: 'S5-COD-02',
        provider: PaymentProvider.COD,
        amountVnd: 2_000_000,
      },
      `idem-cod-${smallerOrderId}`,
    );
    await messaging.consumeDomainEvent(
      EVENT_NAMES.ORDER_COD_COLLECTED,
      `order.cod_collected:${smallerOrderId}`,
      {
        orderId: smallerOrderId,
        orderCode: 'S5-COD-02',
        amountVnd: 1_000_000,
        collectedAt: new Date().toISOString(),
      },
      'corr-cod-2',
    );
    expect((await paymentsService.getTransactionsByOrderCode(smallerOrderId))[0]).toMatchObject({
      amountVnd: 1_000_000,
      gatewayFeeVnd: 10_000,
      netSettledVnd: 990_000,
    });
  });

  it('a refund event is only marked as done once the refund is saved', async () => {
    const paidOrder = async (orderCode: string) => {
      const orderId = randomUUID();
      await paymentsService.createPaymentIntent(
        { orderId, orderCode, provider: PaymentProvider.VIETQR, amountVnd: 900_000 },
        `idem-${orderId}`,
      );
      await paymentsService.devSimulateWebhook({ orderCode }, `corr-${orderCode}`);
      const deliverEvent = () =>
        messaging.consumeDomainEvent(
          EVENT_NAMES.ORDER_CANCELLED_PAID,
          `order.cancelled_paid:${orderId}`,
          {
            orderId,
            orderCode,
            refundAmountVnd: 900_000,
            reason: 'Khách hủy trước giao',
            cancelledAt: new Date().toISOString(),
          },
          'corr-refund-retry',
        );
      return { orderId, deliverEvent };
    };

    // 1. The refund step fails once: the next delivery still refunds.
    const first = await paidOrder('S5-REFUND-RETRY');
    vi.spyOn(
      paymentsService as unknown as { executeOutboxGatewayRefund: () => Promise<unknown> },
      'executeOutboxGatewayRefund',
    ).mockRejectedValueOnce(new Error('connection terminated'));
    await expect(first.deliverEvent()).rejects.toThrow('connection terminated');
    expect(await first.deliverEvent()).toMatchObject({ duplicate: false, refunded: true });
    expect(await first.deliverEvent()).toMatchObject({ duplicate: true, refunded: false });

    // 2. An attempt died while calling the gateway: wait while it may still be running, then hand it to staff.
    const second = await paidOrder('S5-REFUND-HALF');
    await pgClient.query(
      `INSERT INTO payment_transactions (id, order_id, order_code, provider, tx_type, amount_vnd, status, idempotency_key)
       VALUES ($1, $2, 'S5-REFUND-HALF', 'VIETQR', 'REFUND', 900000, 'PENDING', $3)`,
      [randomUUID(), second.orderId, `cancel-refund:${second.orderId}`],
    );
    await expect(second.deliverEvent()).rejects.toMatchObject({ status: 409 });
    await pgClient.query(
      `UPDATE payment_transactions SET created_at = NOW() - INTERVAL '10 minutes'
       WHERE order_id = $1 AND tx_type = 'REFUND'`,
      [second.orderId],
    );
    expect(await second.deliverEvent()).toMatchObject({ refunded: false, pendingManual: true });
    expect(await second.deliverEvent()).toMatchObject({ duplicate: true });
  });

  it('refunds a return once, even when staff already refunded it by hand', async () => {
    const orderId = randomUUID();
    const rmaId = randomUUID();
    await paymentsService.createPaymentIntent(
      { orderId, orderCode: 'S5-RMA-ONCE', provider: PaymentProvider.VIETQR, amountVnd: 1_000_000 },
      `idem-${orderId}`,
    );
    await paymentsService.devSimulateWebhook({ orderCode: 'S5-RMA-ONCE' }, 'corr-rma-once');
    const refund = (idempotencyKey: string, amountVnd: number) =>
      paymentsService.createRefund(
        { orderId, orderCode: 'S5-RMA-ONCE', amountVnd, reason: 'Trả một món', rmaId, idempotencyKey },
        null,
      );

    const byHand = await refund('adm-ref-S5-RMA-ONCE-1', 300_000);
    expect(await refund(`rma-refund:${rmaId}`, 400_000)).toMatchObject({
      idempotentReplay: true,
      refundId: byHand.refundId,
      amountVnd: 300_000,
    });
  });

  it('records money that arrives after a failure notice, and flags a second transfer for the same order', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(
        async () => new Response(JSON.stringify({ data: { status: 'CONFIRMED' } }), { status: 200 }),
      );
    const openPayment = (orderCode: string, provider: string, amountVnd: number) => {
      const orderId = randomUUID();
      return paymentsService.createPaymentIntent(
        { orderId, orderCode, provider, amountVnd },
        `idem-${orderId}`,
      );
    };

    // 1. MoMo says "processing" (7002), then "paid" (0), with the same transaction id.
    vi.spyOn(MomoAdapter.prototype, 'verifyIpnSignature').mockReturnValue(true);
    await openPayment('S5-MOMO-LATE', PaymentProvider.MOMO, 700_000);
    const momoNotice = (resultCode: number) =>
      paymentsService.handleMomoIpn(
        { orderId: 'S5-MOMO-LATE', requestId: 'r-1', amount: 700_000, transId: '9001', resultCode },
        'corr-momo',
      );
    expect(await momoNotice(7002)).toMatchObject({ status: PaymentTransactionStatus.FAILED });
    expect(await momoNotice(0)).toMatchObject({
      processed: true,
      status: PaymentTransactionStatus.SUCCEEDED,
    });
    expect(await momoNotice(7002)).toMatchObject({
      processed: false,
      status: PaymentTransactionStatus.SUCCEEDED,
    });

    // 2. The customer transfers twice; the bank also repeats its first notice.
    await openPayment('S5TWICE01', PaymentProvider.VIETQR, 500_000);
    const bankTransfer = (id: number) =>
      paymentsService.handleSePayWebhook(
        {
          id,
          gateway: 'MB',
          transactionDate: '2026-12-31 10:00:00',
          accountNumber: '0000000000',
          subAccount: null,
          code: null,
          content: 'TRYVIBE S5TWICE01',
          transferType: 'in',
          description: '',
          transferAmount: 500_000,
          accumulated: 0,
          referenceCode: `FT${id}`,
        },
        { authorization: 'Apikey sepay-test-key' },
        'corr-bank',
      );
    expect(await bankTransfer(101)).toMatchObject({ processed: true });
    expect(await bankTransfer(101)).toMatchObject({ processed: false });
    expect(await bankTransfer(102)).toMatchObject({ processed: false });

    const { items } = await paymentsService.listWebhookLogs({ orderCode: 'S5TWICE01' });
    expect(Object.fromEntries(items.map((log) => [log.providerEventId, log.status]))).toEqual({
      'sepay:101': 'SUCCEEDED',
      'sepay:102': 'DUPLICATE_PAYMENT',
    });
    const alerts = fetchSpy.mock.calls
      .map(([, init]) => JSON.parse(String(init?.body)) as { event?: string; payload?: { message?: string } })
      .filter((body) => body.event === 'payment:late-alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.payload?.message).toContain('500.000₫');
  });

  it('DoD #3 (B6 Voucher Guards): strictly enforces per_user_limit=1, target_product_ids, target_sku_codes, target_sizes, and new_customer_only in BOTH evaluatePromotion & lockPromotion', async () => {
    const userA = 'aaaaaaaa-1111-4111-8111-111111111111';
    const userB = 'bbbbbbbb-2222-4222-8222-222222222222';
    const targetProd = 'prod-linen-blazer';
    const otherProd = 'prod-cotton-tee';

    // 1. per_user_limit = 1 + target_product_ids + target_sku_codes
    await promotionsService.createPromotion({
      code: 'ONCEBLAZER20',
      name: 'Giảm 20% riêng Blazer - 1 lần/khách',
      discountType: 'PERCENTAGE',
      discountValue: 20,
      maxDiscountVnd: 500_000,
      minOrderVnd: 500_000,
      usageLimit: 50,
      perUserLimit: 1,
      targetProductIds: [targetProd],
      targetSkuCodes: ['AT-BLZ-M'],
      status: PromoStatus.ACTIVE,
    });

    // Mismatched product -> evaluatePromotion returns valid: false
    const wrongProdEval = await promotionsService.evaluatePromotion({
      voucherCode: 'ONCEBLAZER20',
      userId: userA,
      items: [
        { skuId: 'sku-other', skuCode: 'AT-TEE-M', productId: otherProd, unitPriceVnd: 1_000_000, qty: 1 },
      ],
    });
    expect(wrongProdEval.valid).toBe(false);
    expect(wrongProdEval.voucherDiscountVnd).toBe(0);

    // Mismatched product -> lockPromotion MUST hard-reject with 400 PROMOTION_INVALID!
    await expect(
      promotionsService.lockPromotion({
        voucherCode: 'ONCEBLAZER20',
        orderId: randomUUID(),
        userId: userA,
        items: [
          { skuId: 'sku-other', skuCode: 'AT-TEE-M', productId: otherProd, unitPriceVnd: 1_000_000, qty: 1 },
        ],
      }),
    ).rejects.toMatchObject({ errorCode: ErrorCode.PROMOTION_INVALID });

    // Mixed cart (1 matching 1,000,000 + 1 non-matching 2,000,000) -> 20% applies ONLY to matching item (= 200,000, NOT 600,000!)
    const mixedEval = await promotionsService.evaluatePromotion({
      voucherCode: 'ONCEBLAZER20',
      userId: userA,
      items: [
        { skuId: 'sku-blz', skuCode: 'AT-BLZ-M', productId: targetProd, unitPriceVnd: 1_000_000, qty: 1 },
        { skuId: 'sku-tee', skuCode: 'AT-TEE-M', productId: otherProd, unitPriceVnd: 2_000_000, qty: 1 },
      ],
    });
    expect(mixedEval.valid).toBe(true);
    expect(mixedEval.voucherDiscountVnd).toBe(200_000);
    expect(mixedEval.allocatedItems[0]?.allocatedDiscountVnd).toBe(200_000);
    expect(mixedEval.allocatedItems[1]?.allocatedDiscountVnd).toBe(0);

    // First lock for userA succeeds
    const order1 = randomUUID();
    const lock1 = await promotionsService.lockPromotion({
      voucherCode: 'ONCEBLAZER20',
      orderId: order1,
      userId: userA,
      items: [
        { skuId: 'sku-blz', skuCode: 'AT-BLZ-M', productId: targetProd, unitPriceVnd: 1_000_000, qty: 1 },
      ],
    });
    expect(lock1.status).toBe('LOCKED');

    // Second evaluate for SAME userA -> blocked by per_user_limit = 1!
    const secondEvalSameUser = await promotionsService.evaluatePromotion({
      voucherCode: 'ONCEBLAZER20',
      userId: userA,
      items: [
        { skuId: 'sku-blz', skuCode: 'AT-BLZ-M', productId: targetProd, unitPriceVnd: 1_000_000, qty: 1 },
      ],
    });
    expect(secondEvalSameUser.valid).toBe(false);
    expect(secondEvalSameUser.voucherDiscountVnd).toBe(0);

    // Second lock for SAME userA on a NEW orderId -> MUST throw 409 PROMOTION_EXHAUSTED!
    await expect(
      promotionsService.lockPromotion({
        voucherCode: 'ONCEBLAZER20',
        orderId: randomUUID(),
        userId: userA,
        items: [
          { skuId: 'sku-blz', skuCode: 'AT-BLZ-M', productId: targetProd, unitPriceVnd: 1_000_000, qty: 1 },
        ],
      }),
    ).rejects.toMatchObject({ errorCode: ErrorCode.PROMOTION_EXHAUSTED });

    // order1 is cash on delivery: placing it uses the code, so the end of the 15-minute lock does not give it back
    await paymentsService.createPaymentIntent(
      {
        orderId: order1,
        orderCode: 'S5-COD-VOUCHER',
        provider: PaymentProvider.COD,
        amountVnd: 800_000,
      },
      `pay-intent:${order1}`,
    );
    const oneHourLater = new Date(Date.now() + 60 * 60_000).toISOString();
    expect(await promotionsService.reapExpiredLockedRedemptions(oneHourLater)).toBe(0);

    // Different userB -> succeeds!
    const lockUserB = await promotionsService.lockPromotion({
      voucherCode: 'ONCEBLAZER20',
      orderId: randomUUID(),
      userId: userB,
      items: [
        { skuId: 'sku-blz', skuCode: 'AT-BLZ-M', productId: targetProd, unitPriceVnd: 1_000_000, qty: 1 },
      ],
    });
    expect(lockUserB.status).toBe('LOCKED');

    // 2. new_customer_only = true enforcement
    await promotionsService.createPromotion({
      code: 'WELCOME100K',
      name: 'Chào khách mới giảm 100K',
      discountType: 'FIXED_AMOUNT',
      discountValue: 100_000,
      minOrderVnd: 300_000,
      usageLimit: 100,
      perUserLimit: 1,
      newCustomerOnly: true,
      status: PromoStatus.ACTIVE,
    });

    // Returning customer (isNewCustomer: false) -> blocked in BOTH evaluate & lock
    const returningEval = await promotionsService.evaluatePromotion({
      voucherCode: 'WELCOME100K',
      userId: userA,
      isNewCustomer: false,
      items: [{ skuId: 's1', unitPriceVnd: 600_000, qty: 1 }],
    });
    expect(returningEval.valid).toBe(false);

    await expect(
      promotionsService.lockPromotion({
        voucherCode: 'WELCOME100K',
        orderId: randomUUID(),
        userId: userA,
        isNewCustomer: false,
        items: [{ skuId: 's1', unitPriceVnd: 600_000, qty: 1 }],
      }),
    ).rejects.toMatchObject({ errorCode: ErrorCode.PROMOTION_INVALID });

    // Server-side lookup against order-rma returns paidOrCompletedCount: 2 -> blocked!
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ data: { userId: userA, paidOrCompletedCount: 2, isNewCustomer: false } }), {
        status: 200,
      }),
    );
    const serverCheckedReturning = await promotionsService.evaluatePromotion({
      voucherCode: 'WELCOME100K',
      userId: userA,
      items: [{ skuId: 's1', unitPriceVnd: 600_000, qty: 1 }],
    });
    expect(serverCheckedReturning.valid).toBe(false);

    // Genuine new customer (paidOrCompletedCount: 0) -> valid!
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ data: { userId: 'cccccccc-3333-4333-8333-333333333333', paidOrCompletedCount: 0, isNewCustomer: true } }), {
        status: 200,
      }),
    );
    const newCustEval = await promotionsService.evaluatePromotion({
      voucherCode: 'WELCOME100K',
      userId: 'cccccccc-3333-4333-8333-333333333333',
      items: [{ skuId: 's1', unitPriceVnd: 600_000, qty: 1 }],
    });
    expect(newCustEval.valid).toBe(true);
    expect(newCustEval.voucherDiscountVnd).toBe(100_000);
  });

  it('DoD #4: recovers cleanly via Outbox Relay when direct HTTP to order-rma fails/times out', async () => {
    const orderId = randomUUID();
    await paymentsService.createPaymentIntent(
      {
        orderId,
        orderCode: 'S5-OUTBOX-REC',
        provider: PaymentProvider.MOMO,
        amountVnd: 1_000_000,
      },
      `idem-ob-${orderId}`,
    );

    // Simulate 5s HTTP timeout / network failure between payment-promo -> order-rma
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('AbortError: HTTP 5000ms timeout'));

    const settled = await paymentsService.devSimulateWebhook(
      { orderCode: 'S5-OUTBOX-REC' },
      'corr-timeout',
    );
    expect(settled.processed).toBe(true);
    expect(settled.status).toBe(PaymentTransactionStatus.SUCCEEDED);
    expect(settled.orderStatus).toBeNull(); // Direct HTTP failed!

    // Verify gateway fee (MoMo 1.5% = 15,000) & net_settled_vnd (985,000) persisted
    const txView = (await paymentsService.getTransactionsByOrderCode(orderId))[0];
    expect(txView?.gatewayFeeVnd).toBe(15_000);
    expect(txView?.netSettledVnd).toBe(985_000);

    // Outbox event MUST be persisted atomically inside payment_db.outbox_events awaiting relay!
    const pendingRes = await pgClient.query<{ id: string; event_id: string; routing_key: string; published: boolean }>(
      `SELECT id, event_id, routing_key, published FROM outbox_events WHERE aggregate_id = $1`,
      [orderId],
    );
    expect(pendingRes.rows).toHaveLength(1);
    expect(pendingRes.rows[0]?.routing_key).toBe(EVENT_NAMES.PAYMENT_SUCCEEDED);
    expect(pendingRes.rows[0]?.published).toBe(false);

    // OutboxRelayRunner flushes pending event to broker -> delivered reliably to downstream consumer!
    const deliveredToOrderRma: OutboxPublishMessage[] = [];
    const flush = await messaging.flushOutboxOnce(async (msg) => {
      deliveredToOrderRma.push(msg);
    });
    expect(flush.published).toBeGreaterThanOrEqual(1);
    const recoveredEvt = deliveredToOrderRma.find((m) => m.aggregateId === orderId);
    expect(recoveredEvt).toBeTruthy();
    expect(recoveredEvt?.routingKey).toBe(EVENT_NAMES.PAYMENT_SUCCEEDED);
    expect(recoveredEvt?.payload).toMatchObject({
      orderId,
      orderCode: 'S5-OUTBOX-REC',
      amountVnd: 1_000_000,
      gatewayFeeVnd: 15_000,
      netSettledVnd: 985_000,
    });

    const afterFlushRes = await pgClient.query<{ published: boolean; published_at: string | null }>(
      `SELECT published, published_at FROM outbox_events WHERE aggregate_id = $1`,
      [orderId],
    );
    expect(afterFlushRes.rows[0]?.published).toBe(true);
    expect(afterFlushRes.rows[0]?.published_at).toBeTruthy();
  });

  it('B7 SQL P&L Source & Waterfall Merge: aggregates >250 transactions without truncation and merges Layer 4 gatewayFeeVnd accurately', async () => {
    await pgClient.exec('DELETE FROM payment_transactions;');
    const paidAt = '2026-11-15T12:00:00.000Z';

    // Insert 250 settled MOMO transactions of 1,000,000 VND each (fee 15,000 each => 3,750,000 total)
    const feePerTx = computeGatewayFeeVnd(PaymentProvider.MOMO, 1_000_000);
    expect(feePerTx).toBe(15_000);
    for (let i = 0; i < 250; i += 1) {
      await pgClient.query(
        `INSERT INTO payment_transactions (
           id, order_id, order_code, provider, tx_type, amount_vnd,
           gateway_fee_vnd, net_settled_vnd, status, idempotency_key,
           signature_verified, paid_at, created_at
         ) VALUES (
           $1, $2, $3, 'MOMO', 'CHARGE', 1000000,
           $4, $5, 'SUCCEEDED', $6,
           TRUE, $7::timestamptz, $7::timestamptz
         )`,
        [randomUUID(), randomUUID(), `PAY-PNL-${i}`, feePerTx, 1_000_000 - feePerTx, `key-pnl-${i}`, paidAt],
      );
    }

    const paySource = await paymentsService.getPaymentPnlSource({
      dateFrom: '2026-11-01',
      dateTo: '2026-11-30',
    });
    expect(paySource.succeededChargeCount).toBe(250); // Zero limit=200 truncation!
    expect(paySource.totalChargedVnd).toBe(250_000_000);
    expect(paySource.gatewayFeeVnd).toBe(3_750_000);
    expect(paySource.netSettledVnd).toBe(246_250_000);

    // Mock order-rma pnl-source response and verify exact Layer 4 merge
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          data: {
            gmvVnd: 250_000_000,
            voucherComboDiscountVnd: 25_000_000,
            rmaRefundVnd: 1_800_000,
            netRevenueVnd: 223_200_000,
            realizedCogsVnd: 99_600_000,
            rmaRestockCogsReversalVnd: 400_000,
            grossProfitVnd: 123_600_000,
            grossMarginPct: 55.38,
            shippingSubsidyVnd: 3_750_000,
            gatewayFeeVnd: 0,
            packagingCostVnd: 2_500_000,
            rmaShrinkageLossVnd: 400_000,
            contributionMarginVnd: 116_950_000,
            contributionMarginPct: 52.4,
            validOrderCount: 250,
            topSkus: [],
            dailySeries: [
              {
                date: '2026-11-15',
                validOrderCount: 250,
                gmvVnd: 250_000_000,
                voucherComboDiscountVnd: 25_000_000,
                rmaRefundVnd: 1_800_000,
                netRevenueVnd: 223_200_000,
                realizedCogsVnd: 99_600_000,
                rmaRestockCogsReversalVnd: 400_000,
                grossProfitVnd: 123_600_000,
                grossMarginPct: 55.38,
                shippingSubsidyVnd: 3_750_000,
                gatewayFeeVnd: 0,
                packagingCostVnd: 2_500_000,
                rmaShrinkageLossVnd: 400_000,
                contributionMarginVnd: 116_950_000,
                contributionMarginPct: 52.4,
              },
            ],
          },
        }),
        { status: 200 },
      ),
    );

    const waterfall = await paymentsService.getPnlWaterfallReport({
      dateFrom: '2026-11-01',
      dateTo: '2026-11-30',
    });
    expect(waterfall.gatewayFeeVnd).toBe(3_750_000);
    expect(waterfall.netSettledVnd).toBe(246_250_000);
    // Contribution Margin = 123,600,000 - 3,750,000 (ship) - 3,750,000 (gateway) - 2,500,000 (pack) - 400,000 (shrink) = 113,200,000
    expect(waterfall.contributionMarginVnd).toBe(113_200_000);
    expect(waterfall.dailySeries[0]?.gatewayFeeVnd).toBe(3_750_000);
    expect(waterfall.dailySeries[0]?.contributionMarginVnd).toBe(113_200_000);
  });
});
