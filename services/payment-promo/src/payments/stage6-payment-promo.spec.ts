import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  EVENT_NAMES,
  PaymentProvider,
  PaymentTransactionStatus,
} from '@atelier/contracts';
import {
  createIsolatedPgClient,
  ensureOutboxAndProcessedEventsSchema,
  type AtelierDbClient,
  type AtelierDbExecutor,
} from '@atelier/db-client';
import type { PaymentPromoConfig } from '../config/env';
import type { PaymentDbService } from '../db/payment-db.service';
import type { PaymentEventPublisherService } from '../messaging/payment-event-publisher.service';
import { PaymentMessagingLifecycleService } from '../messaging/payment-messaging.service';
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

describe('Stage 6 Payment-Promo Integration (Real PGlite: POS CASH/POS_CARD, Partial Item Refund, COD Settlement)', () => {
  let pgClient: AtelierDbClient;
  let tempRoot: string;
  let payments: PaymentsService;
  let messaging: PaymentMessagingLifecycleService;

  beforeAll(async () => {
    tempRoot = path.resolve(
      __dirname,
      `../../../../.project-data/tmp/pglite-pay-s6-${randomUUID().slice(0, 8)}`,
    );
    pgClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://localhost/payment_db_s6',
      dbName: 'payment_db_s6',
      dataDirRoot: tempRoot,
      forcePglite: true,
    });

    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../db/schema.sql'), 'utf8');
    await pgClient.exec(schemaSql);
    await ensureOutboxAndProcessedEventsSchema(pgClient);
    await pgClient.exec(schemaSql);

    const config = createConfig();
    const db = wrapPaymentDb(pgClient);
    const publisher = {
      publishPaymentSucceeded: vi.fn(async () => undefined),
      publishPaymentLateDetected: vi.fn(async () => undefined),
    } as unknown as PaymentEventPublisherService;

    payments = new PaymentsService(
      config,
      db,
      publisher,
      new PayOsAdapter(config),
      new VnpayAdapter(config),
      new MomoAdapter(config),
      new SePayAdapter(config),
    );
    messaging = new PaymentMessagingLifecycleService(config, db, payments);
  }, 90_000);

  afterAll(async () => {
    await messaging.shutdown();
    await pgClient.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('settles SHOWROOM_POS CASH (0% fee) and POS_CARD (1.2% fee) intents immediately as SUCCEEDED and redeems locked vouchers', async () => {
    const cashOrderId = randomUUID();
    const promoId = randomUUID();
    await pgClient.query(
      `INSERT INTO promotions (id, code, name, promo_type, discount_value, max_discount_vnd, min_order_vnd, status)
       VALUES ($1, 'POS100', 'POS VIP Voucher', 'FIXED', 100000, 100000, 500000, 'ACTIVE')`,
      [promoId],
    );
    await pgClient.query(
      `INSERT INTO voucher_redemptions (id, promotion_id, user_id, order_id, status, expires_at)
       VALUES ($1, $2, 'walkin-user', $3, 'LOCKED', NOW() + INTERVAL '1 hour')`,
      [randomUUID(), promoId, cashOrderId],
    );

    const cashIntent = await payments.createPaymentIntent(
      {
        orderId: cashOrderId,
        orderCode: 'TX-2026POSCASH1',
        provider: PaymentProvider.CASH,
        amountVnd: 1_500_000,
      },
      `pos-cash:${cashOrderId}`,
      'corr-pos-cash',
    );
    expect(cashIntent.provider).toBe(PaymentProvider.CASH);

    const cashRow = (
      await pgClient.query<{
        status: string;
        gateway_fee_vnd: string;
        net_settled_vnd: string;
        paid_at: string | null;
      }>(`SELECT status, gateway_fee_vnd, net_settled_vnd, paid_at FROM payment_transactions WHERE id = $1`, [
        cashIntent.transactionId,
      ])
    ).rows[0]!;
    expect(cashRow.status).toBe(PaymentTransactionStatus.SUCCEEDED);
    expect(Number(cashRow.gateway_fee_vnd)).toBe(0);
    expect(Number(cashRow.net_settled_vnd)).toBe(1_500_000);
    expect(cashRow.paid_at).not.toBeNull();

    // Voucher unlocked -> REDEEMED immediately on POS instant settle
    const voucherRow = (
      await pgClient.query<{ status: string }>(
        `SELECT status FROM voucher_redemptions WHERE order_id = $1`,
        [cashOrderId],
      )
    ).rows[0]!;
    expect(voucherRow.status).toBe('REDEEMED');

    // Idempotent replay returns exact same transaction
    const cashReplay = await payments.createPaymentIntent(
      {
        orderId: cashOrderId,
        orderCode: 'TX-2026POSCASH1',
        provider: PaymentProvider.CASH,
        amountVnd: 1_500_000,
      },
      `pos-cash:${cashOrderId}`,
      'corr-pos-cash-2',
    );
    expect(cashReplay.transactionId).toBe(cashIntent.transactionId);

    // POS_CARD (1.2% fee)
    const cardOrderId = randomUUID();
    const cardIntent = await payments.createPaymentIntent(
      {
        orderId: cardOrderId,
        orderCode: 'TX-2026POSCARD1',
        provider: PaymentProvider.POS_CARD,
        amountVnd: 2_000_000,
      },
      `pos-card:${cardOrderId}`,
      'corr-pos-card',
    );
    const expectedFee = computeGatewayFeeVnd(PaymentProvider.POS_CARD, 2_000_000);
    expect(expectedFee).toBe(24_000);

    const cardRow = (
      await pgClient.query<{
        status: string;
        gateway_fee_vnd: string;
        net_settled_vnd: string;
        paid_at: string | null;
      }>(`SELECT status, gateway_fee_vnd, net_settled_vnd, paid_at FROM payment_transactions WHERE id = $1`, [
        cardIntent.transactionId,
      ])
    ).rows[0]!;
    expect(cardRow.status).toBe(PaymentTransactionStatus.SUCCEEDED);
    expect(Number(cardRow.gateway_fee_vnd)).toBe(24_000);
    expect(Number(cardRow.net_settled_vnd)).toBe(1_976_000);
    expect(cardRow.paid_at).not.toBeNull();
  });

  it('processes order.item_cancelled_paid idempotently for partial refunds while keeping parent CHARGE SUCCEEDED until full refund', async () => {
    const orderId = randomUUID();
    const item1Id = randomUUID();
    const item2Id = randomUUID();
    const chargeId = randomUUID();

    await pgClient.query(
      `INSERT INTO payment_transactions (
         id, order_id, order_code, provider, tx_type, amount_vnd,
         gateway_fee_vnd, net_settled_vnd, status, provider_tx_id,
         idempotency_key, signature_verified, paid_at
       )
       VALUES (
         $1, $2, 'TX-2026PARTIAL1', 'VIETQR', 'CHARGE', 3000000,
         0, 3000000, 'SUCCEEDED', 'SEPAY-TX-PARTIAL',
         $3, TRUE, NOW()
       )`,
      [chargeId, orderId, `charge:${orderId}`],
    );

    const event1Id = `order.item_cancelled_paid:${orderId}:${item1Id}:1`;
    const firstRes = await messaging.consumeDomainEvent(
      EVENT_NAMES.ORDER_ITEM_CANCELLED_PAID,
      event1Id,
      {
        orderId,
        orderCode: 'TX-2026PARTIAL1',
        orderItemId: item1Id,
        skuId: randomUUID(),
        cancelledQty: 1,
        refundAmountVnd: 1_000_000,
        reason: 'Hết size kho HCM',
        cancelledBy: 'admin@atelier.vn',
        cancelledAt: new Date().toISOString(),
      },
      'corr-partial-1',
    );
    expect(firstRes).toMatchObject({
      processed: true,
      duplicate: false,
      refunded: true,
      refundAmountVnd: 1_000_000,
    });

    // Partial refund recorded; parent CHARGE still SUCCEEDED (not REFUNDED yet)
    const afterFirst = await pgClient.query<{
      tx_type: string;
      status: string;
      amount_vnd: string;
      idempotency_key: string;
    }>(
      `SELECT tx_type, status, amount_vnd, idempotency_key FROM payment_transactions WHERE order_id = $1 ORDER BY created_at ASC`,
      [orderId],
    );
    expect(afterFirst.rows).toHaveLength(2);
    expect(afterFirst.rows[0]!.status).toBe(PaymentTransactionStatus.SUCCEEDED);
    expect(afterFirst.rows[1]!.tx_type).toBe('REFUND');
    expect(afterFirst.rows[1]!.status).toBe(PaymentTransactionStatus.SUCCEEDED);
    expect(Number(afterFirst.rows[1]!.amount_vnd)).toBe(1_000_000);
    expect(afterFirst.rows[1]!.idempotency_key).toBe(`item-cancel-refund:${orderId}:${item1Id}:1`);

    // Duplicate event replay -> suppressed cleanly
    const dupRes = await messaging.consumeDomainEvent(
      EVENT_NAMES.ORDER_ITEM_CANCELLED_PAID,
      event1Id,
      {
        orderId,
        orderCode: 'TX-2026PARTIAL1',
        orderItemId: item1Id,
        skuId: randomUUID(),
        cancelledQty: 1,
        refundAmountVnd: 1_000_000,
        reason: 'Hết size kho HCM',
        cancelledBy: 'admin@atelier.vn',
        cancelledAt: new Date().toISOString(),
      },
      'corr-partial-1-dup',
    );
    expect(dupRes).toMatchObject({ processed: false, duplicate: true, refunded: false });

    const countAfterDup = await pgClient.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM payment_transactions WHERE order_id = $1 AND tx_type = 'REFUND'`,
      [orderId],
    );
    expect(Number(countAfterDup.rows[0]!.cnt)).toBe(1);

    // Second line cancelled for remaining 2_000_000 -> parent CHARGE flips to REFUNDED
    await messaging.consumeDomainEvent(
      EVENT_NAMES.ORDER_ITEM_CANCELLED_PAID,
      `order.item_cancelled_paid:${orderId}:${item2Id}:2`,
      {
        orderId,
        orderCode: 'TX-2026PARTIAL1',
        orderItemId: item2Id,
        skuId: randomUUID(),
        cancelledQty: 2,
        refundAmountVnd: 2_000_000,
        reason: 'Khách hủy phần còn lại',
        cancelledBy: 'admin@atelier.vn',
        cancelledAt: new Date().toISOString(),
      },
      'corr-partial-2',
    );

    const parentAfterFull = (
      await pgClient.query<{ status: string }>(
        `SELECT status FROM payment_transactions WHERE id = $1`,
        [chargeId],
      )
    ).rows[0]!;
    expect(parentAfterFull.status).toBe(PaymentTransactionStatus.REFUNDED);
  });

  it('reconciles COD settlement order.cod_collected events to SUCCEEDED with actual carrier remittance fee & netSettledVnd', async () => {
    const orderId = randomUUID();
    const codIntent = await payments.createPaymentIntent(
      {
        orderId,
        orderCode: 'TX-2026CODSET1',
        provider: PaymentProvider.COD,
        amountVnd: 1_800_000,
      },
      `cod-intent:${orderId}`,
      'corr-cod-intent',
    );
    const initialRow = (
      await pgClient.query<{ status: string }>(
        `SELECT status FROM payment_transactions WHERE id = $1`,
        [codIntent.transactionId],
      )
    ).rows[0]!;
    expect(initialRow.status).toBe(PaymentTransactionStatus.PENDING);

    // Step 1: Delivery event marks COD SUCCEEDED with estimated fee
    await messaging.consumeDomainEvent(
      EVENT_NAMES.ORDER_COD_COLLECTED,
      `cod-collected:${orderId}:delivered`,
      {
        orderId,
        orderCode: 'TX-2026CODSET1',
        amountVnd: 1_800_000,
        carrier: 'VIETTEL_POST',
        collectedAt: new Date().toISOString(),
      },
      'corr-cod-deliv',
    );

    const afterDelivered = (
      await pgClient.query<{ status: string; paid_at: string | null }>(
        `SELECT status, paid_at FROM payment_transactions WHERE id = $1`,
        [codIntent.transactionId],
      )
    ).rows[0]!;
    expect(afterDelivered.status).toBe(PaymentTransactionStatus.SUCCEEDED);
    expect(afterDelivered.paid_at).not.toBeNull();

    // Step 2: Carrier COD settlement batch event updates actual carrier remittance fee & netSettledVnd
    const batchId = randomUUID();
    await messaging.consumeDomainEvent(
      EVENT_NAMES.ORDER_COD_COLLECTED,
      `cod-collected:${orderId}:settlement:${batchId}`,
      {
        orderId,
        orderCode: 'TX-2026CODSET1',
        amountVnd: 1_800_000,
        gatewayFeeVnd: 32_000,
        netSettledVnd: 1_768_000,
        carrier: 'VIETTEL_POST',
        collectedAt: new Date().toISOString(),
      },
      'corr-cod-settle',
    );

    const afterSettlement = (
      await pgClient.query<{
        status: string;
        gateway_fee_vnd: string;
        net_settled_vnd: string;
        raw_payload_jsonb: Record<string, unknown>;
      }>(
        `SELECT status, gateway_fee_vnd, net_settled_vnd, raw_payload_jsonb FROM payment_transactions WHERE id = $1`,
        [codIntent.transactionId],
      )
    ).rows[0]!;
    expect(afterSettlement.status).toBe(PaymentTransactionStatus.SUCCEEDED);
    expect(Number(afterSettlement.gateway_fee_vnd)).toBe(32_000);
    expect(Number(afterSettlement.net_settled_vnd)).toBe(1_768_000);
    expect(afterSettlement.raw_payload_jsonb.codRemitted).toBe(true);
  });
});
