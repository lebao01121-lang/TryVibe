import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EVENT_NAMES } from '@atelier/contracts';
import {
  createIsolatedPgClient,
  ensureOutboxAndProcessedEventsSchema,
  insertOutboxEvent,
  type AtelierDbClient,
  type AtelierDbExecutor,
  type OutboxPublishMessage,
} from '@atelier/db-client';
import type { NotifyReviewConfig } from '../config/env';
import type { NotifyDbService } from '../db/notify-db.service';
import { NotifyMessagingLifecycleService } from '../messaging/notify-messaging.service';
import { NotificationService } from './notification.service';
import type { NotifyDlqService } from './notify-dlq.service';
import type { ZaloZnsClient } from './zalo-zns.client';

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

describe('Stage 5 Notify-Review Idempotent Consumers & Outbox Relay (Real PGlite)', () => {
  let pgClient: AtelierDbClient;
  let tempRoot: string;
  let notificationService: NotificationService;
  let messaging: NotifyMessagingLifecycleService;
  let sendMailSpy: ReturnType<typeof vi.fn>;

  beforeAll(async () => {
    tempRoot = path.resolve(
      __dirname,
      `../../../../.project-data/tmp/pglite-notify-s5-${randomUUID().slice(0, 8)}`,
    );
    pgClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://localhost/notify_db_s5',
      dbName: 'notify_db_s5',
      dataDirRoot: tempRoot,
      forcePglite: true,
    });

    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../db/schema.sql'), 'utf8');
    // Execute TWICE to prove idempotency on existing DBs
    await pgClient.exec(schemaSql);
    await ensureOutboxAndProcessedEventsSchema(pgClient);
    await pgClient.exec(schemaSql);
    await ensureOutboxAndProcessedEventsSchema(pgClient);

    const config = createNotifyConfig();
    const dbService = wrapNotifyDb(pgClient);
    const znsClient = {
      sendTemplateMessage: vi.fn(async () => ({
        ok: true,
        status: 'SKIPPED',
        deliveryMode: 'MOCK',
        providerMessageId: null,
        errorCode: null,
        errorMessage: null,
      })),
    } as unknown as ZaloZnsClient;
    const dlqService = {
      enqueueFailedNotification: vi.fn(async () => undefined),
    } as unknown as NotifyDlqService;

    notificationService = new NotificationService(config, dbService, znsClient, dlqService);
    sendMailSpy = vi.fn(async () => ({ messageId: `msg-${randomUUID().slice(0, 6)}` }));
    (
      notificationService as unknown as {
        transporter: { sendMail: ReturnType<typeof vi.fn> };
      }
    ).transporter = { sendMail: sendMailSpy };

    messaging = new NotifyMessagingLifecycleService(config, dbService, notificationService);
  });

  afterAll(async () => {
    await messaging.shutdown();
    await pgClient.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('DoD #4: consumes payment.succeeded, order.cancelled_paid & rma.refund_approved strictly once via processed_events (0 duplicate emails/logs)', async () => {
    // 1. Order confirmation event (`payment.succeeded`)
    const payEventId = `VIETQR:NOTIFY-${randomUUID().slice(0, 8)}`;
    const firstConfirm = await messaging.consumeDomainEvent(
      EVENT_NAMES.PAYMENT_SUCCEEDED,
      payEventId,
      {
        orderCode: 'TX-NTF-001',
        customerEmail: 'minhanh@atelier.vn',
        customerName: 'Minh Anh',
        amountVnd: 1_500_000,
        provider: 'VIETQR',
      },
      'corr-ntf-1',
    );
    expect(firstConfirm.processed).toBe(true);
    expect(firstConfirm.duplicate).toBe(false);
    expect(firstConfirm.dispatchResult?.emailStatus).toBe('SENT');
    expect(sendMailSpy).toHaveBeenCalledTimes(1);

    // Exact duplicate delivery -> suppressed cleanly by processed_events!
    const dupConfirm = await messaging.consumeDomainEvent(
      EVENT_NAMES.PAYMENT_SUCCEEDED,
      payEventId,
      {
        orderCode: 'TX-NTF-001',
        customerEmail: 'minhanh@atelier.vn',
        amountVnd: 1_500_000,
      },
      'corr-ntf-1-dup',
    );
    expect(dupConfirm.processed).toBe(false);
    expect(dupConfirm.duplicate).toBe(true);
    expect(sendMailSpy).toHaveBeenCalledTimes(1);

    // 2. Paid-cancel refund event (`order.cancelled_paid`)
    const cancelEventId = `order.cancelled_paid:${randomUUID()}`;
    const cancelRes = await messaging.consumeDomainEvent(
      EVENT_NAMES.ORDER_CANCELLED_PAID,
      cancelEventId,
      {
        orderId: randomUUID(),
        orderCode: 'TX-NTF-002',
        customerEmail: 'minhanh@atelier.vn',
        refundAmountVnd: 1_200_000,
        reason: 'Hủy đơn trước giao',
      },
      'corr-ntf-2',
    );
    expect(cancelRes.processed).toBe(true);
    expect(cancelRes.dispatchResult?.templateCode).toBe('ORDER_CANCELLED_REFUND_VI');
    expect(sendMailSpy).toHaveBeenCalledTimes(2);

    const dupCancel = await messaging.consumeDomainEvent(
      EVENT_NAMES.ORDER_CANCELLED_PAID,
      cancelEventId,
      { orderCode: 'TX-NTF-002', customerEmail: 'minhanh@atelier.vn', refundAmountVnd: 1_200_000 },
      'corr-ntf-2-dup',
    );
    expect(dupCancel.duplicate).toBe(true);
    expect(sendMailSpy).toHaveBeenCalledTimes(2);

    // 3. RMA refund approved event (`rma.refund_approved`)
    const rmaEventId = `rma.refund_approved:${randomUUID()}`;
    const rmaRes = await messaging.consumeDomainEvent(
      EVENT_NAMES.RMA_REFUND_APPROVED,
      rmaEventId,
      {
        rmaId: randomUUID(),
        orderId: randomUUID(),
        orderCode: 'TX-NTF-003',
        customerEmail: 'minhanh@atelier.vn',
        refundAmountVnd: 850_000,
      },
      'corr-ntf-3',
    );
    expect(rmaRes.processed).toBe(true);
    expect(rmaRes.dispatchResult?.templateCode).toBe('RMA_REFUND_APPROVED_VI');
    expect(sendMailSpy).toHaveBeenCalledTimes(3);

    // Verify processed_events & notification_logs counts are exact (3 unique events, 0 duplicates!)
    const procCount = await pgClient.query<{ cnt: string }>(
      `SELECT COUNT(*)::int AS cnt FROM processed_events WHERE consumer_group = 'notify-review'`,
    );
    expect(Number(procCount.rows[0]?.cnt)).toBe(3);

    const logCount = await pgClient.query<{ cnt: string }>(
      `SELECT COUNT(*)::int AS cnt FROM notification_logs`,
    );
    expect(Number(logCount.rows[0]?.cnt)).toBe(3);

    // 4. Outbox relay flush verification
    await insertOutboxEvent(pgClient, {
      eventId: `review.fit_stats.aggregated:${randomUUID()}`,
      eventType: EVENT_NAMES.REVIEW_FIT_STATS_AGGREGATED,
      routingKey: EVENT_NAMES.REVIEW_FIT_STATS_AGGREGATED,
      aggregateType: 'review',
      aggregateId: randomUUID(),
      payload: { productId: randomUUID(), reviewCount: 5 },
    });
    const published: OutboxPublishMessage[] = [];
    const flush = await messaging.flushOutboxOnce(async (msg) => {
      published.push(msg);
    });
    expect(flush.published).toBe(1);
    expect(published[0]?.routingKey).toBe(EVENT_NAMES.REVIEW_FIT_STATS_AGGREGATED);
  });

  it('does NOT prematurely commit processed_events when dispatch throws, allowing safe retry', async () => {
    const retryEventId = `retry-evt:${randomUUID()}`;
    const sendSpy = vi
      .spyOn(notificationService, 'sendOrderConfirmed')
      .mockRejectedValueOnce(new Error('simulated transient crash'));

    await expect(
      messaging.consumeDomainEvent(
        EVENT_NAMES.PAYMENT_SUCCEEDED,
        retryEventId,
        {
          orderCode: 'TX-NTF-RETRY',
          customerEmail: 'retry@atelier.vn',
          amountVnd: 990_000,
          provider: 'VIETQR',
        },
        'corr-ntf-retry-1',
      ),
    ).rejects.toThrow('simulated transient crash');

    sendSpy.mockRestore();

    // Retry MUST NOT be treated as duplicate and MUST succeed cleanly!
    const retryOutcome = await messaging.consumeDomainEvent(
      EVENT_NAMES.PAYMENT_SUCCEEDED,
      retryEventId,
      {
        orderCode: 'TX-NTF-RETRY',
        customerEmail: 'retry@atelier.vn',
        amountVnd: 990_000,
        provider: 'VIETQR',
      },
      'corr-ntf-retry-2',
    );
    expect(retryOutcome.processed).toBe(true);
    expect(retryOutcome.duplicate).toBe(false);

    // Subsequent duplicate IS suppressed now that processed_events was recorded post-success
    const dupAfterSuccess = await messaging.consumeDomainEvent(
      EVENT_NAMES.PAYMENT_SUCCEEDED,
      retryEventId,
      {
        orderCode: 'TX-NTF-RETRY',
        customerEmail: 'retry@atelier.vn',
        amountVnd: 990_000,
        provider: 'VIETQR',
      },
      'corr-ntf-retry-3',
    );
    expect(dupAfterSuccess.duplicate).toBe(true);
  });
});
