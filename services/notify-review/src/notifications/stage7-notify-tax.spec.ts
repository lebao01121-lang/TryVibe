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
      storefrontUrl: 'http://localhost:3000',
      bffUrl: 'http://localhost:4000',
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

describe('Stage 7 Notify-Review Receipt & E-Invoice Vietnamese Templates & Idempotent Consumers (Real PGlite)', () => {
  let pgClient: AtelierDbClient;
  let tempRoot: string;
  let notificationService: NotificationService;
  let messaging: NotifyMessagingLifecycleService;
  let sendMailSpy: ReturnType<typeof vi.fn>;

  beforeAll(async () => {
    tempRoot = path.resolve(
      __dirname,
      `../../../../.project-data/tmp/pglite-notify-s7-${randomUUID().slice(0, 8)}`,
    );
    pgClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://localhost/notify_db_s7',
      dbName: 'notify_db_s7',
      dataDirRoot: tempRoot,
      forcePglite: true,
    });

    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../db/schema.sql'), 'utf8');
    await pgClient.exec(schemaSql);
    await ensureOutboxAndProcessedEventsSchema(pgClient);
    await pgClient.exec(schemaSql);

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
        retryCount: 0,
        shouldDeadLetter: false,
      })),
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

    messaging = new NotifyMessagingLifecycleService(config, dbService, notificationService);
  }, 90_000);

  afterAll(async () => {
    await messaging.shutdown();
    await pgClient.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('consumes receipt.issued, einvoice.issued & einvoice.adjusted idempotently and renders all required Vietnamese HTML/text fields', async () => {
    // 1. receipt.issued -> RECEIPT_ISSUED_VI
    const receiptEventId = `receipt.issued:${randomUUID()}`;
    const receiptRes = await messaging.consumeDomainEvent(
      EVENT_NAMES.RECEIPT_ISSUED,
      receiptEventId,
      {
        receiptId: randomUUID(),
        receiptNumber: 'BL-2026-000042',
        receiptType: 'PAYMENT',
        orderId: randomUUID(),
        orderCode: 'TX-2026-S701',
        amountVnd: 2_890_000,
        paymentMethod: 'VIETQR',
        buyerEmail: 'khach.s7@atelier.vn',
        buyerName: 'Nguyễn Thanh Hà',
        publicVerifyToken: 'rec-id-42.hmacsig789',
        publicVerifyUrl: 'http://localhost:3000/bien-lai/rec-id-42.hmacsig789',
        pdfUrl: 'http://localhost:4000/bff/v1/storefront/receipts/verify/rec-id-42.hmacsig789/pdf',
        paidAt: '2026-12-01T09:30:00.000Z',
        issuedAt: '2026-12-01T09:30:01.000Z',
      },
      'corr-s7-rec',
    );
    expect(receiptRes.processed).toBe(true);
    expect(receiptRes.duplicate).toBe(false);
    expect(receiptRes.dispatchResult?.templateCode).toBe('RECEIPT_ISSUED_VI');
    expect(receiptRes.dispatchResult?.emailStatus).toBe('SENT');
    expect(sendMailSpy).toHaveBeenCalledTimes(1);

    const receiptMail = sendMailSpy.mock.calls[0]?.[0] as {
      to: string;
      subject: string;
      html: string;
      text: string;
    };
    expect(receiptMail.to).toBe('khach.s7@atelier.vn');
    expect(receiptMail.subject).toContain('BL-2026-000042');
    expect(receiptMail.html).toContain('BL-2026-000042');
    expect(receiptMail.html).toContain('TX-2026-S701');
    expect(receiptMail.html).toContain('/bien-lai/rec-id-42.hmacsig789');
    expect(receiptMail.html).toContain('/pdf');
    expect(receiptMail.text).toContain('BL-2026-000042');
    expect(receiptMail.text).toContain('/bien-lai/rec-id-42.hmacsig789');

    // Duplicate delivery -> suppressed cleanly by processed_events(consumer_group='notify-review', event_id)
    const dupReceipt = await messaging.consumeDomainEvent(
      EVENT_NAMES.RECEIPT_ISSUED,
      receiptEventId,
      { receiptNumber: 'BL-2026-000042', orderCode: 'TX-2026-S701' },
      'corr-s7-rec-dup',
    );
    expect(dupReceipt.processed).toBe(false);
    expect(dupReceipt.duplicate).toBe(true);
    expect(sendMailSpy).toHaveBeenCalledTimes(1);

    // 2. einvoice.issued -> EINVOICE_ISSUED_VI
    const einvEventId = `einvoice.issued:${randomUUID()}`;
    const einvRes = await messaging.consumeDomainEvent(
      EVENT_NAMES.EINVOICE_ISSUED,
      einvEventId,
      {
        einvoiceId: randomUUID(),
        orderId: randomUUID(),
        orderCode: 'TX-2026-S701',
        formCode: '1',
        symbol: '1C26TTR',
        invoiceNumber: '00000001',
        cqtCode: 'M1-26-A8B9C-00000000001',
        lookupCode: 'TVA-LOOKUP-0001',
        buyerCompanyName: 'Công ty TNHH Lụa Việt',
        buyerTaxCode: '0109998888',
        buyerEmail: 'ketoan@luaviet.vn',
        subtotalBeforeVatVnd: 2_675_926,
        vatRatePct: 8,
        vatAmountVnd: 214_074,
        grandTotalVnd: 2_890_000,
        pdfUrl: 'http://localhost:4000/bff/v1/customers/me/orders/TX-2026-S701/einvoice/pdf',
        xmlUrl: 'http://localhost:4000/bff/v1/customers/me/orders/TX-2026-S701/einvoice/xml',
        issuedAt: '2026-12-01T09:31:00.000Z',
      },
      'corr-s7-einv',
    );
    expect(einvRes.processed).toBe(true);
    expect(einvRes.dispatchResult?.templateCode).toBe('EINVOICE_ISSUED_VI');
    expect(sendMailSpy).toHaveBeenCalledTimes(2);

    const einvMail = sendMailSpy.mock.calls[1]?.[0] as {
      to: string;
      subject: string;
      html: string;
      text: string;
    };
    expect(einvMail.to).toBe('ketoan@luaviet.vn');
    expect(einvMail.subject).toContain('TryVibe Fashion Store');
    expect(einvMail.subject).not.toContain('TryVibe Atelier');
    expect(einvMail.html).toContain('TryVibe Fashion Store');
    expect(einvMail.html).not.toContain('TryVibe Atelier');
    expect(einvMail.html).toContain('1C26TTR');
    expect(einvMail.html).toContain('00000001');
    expect(einvMail.html).toContain('M1-26-A8B9C-00000000001');
    expect(einvMail.html).toContain('TVA-LOOKUP-0001');
    expect(einvMail.html).toContain('Công ty TNHH Lụa Việt');
    expect(einvMail.html).toContain('0109998888');
    expect(einvMail.html).toContain('/einvoice/xml');
    expect(einvMail.html).toContain('/einvoice/pdf');

    const dupEinv = await messaging.consumeDomainEvent(
      EVENT_NAMES.EINVOICE_ISSUED,
      einvEventId,
      { orderCode: 'TX-2026-S701', symbol: '1C26TTR', invoiceNumber: '00000001' },
      'corr-s7-einv-dup',
    );
    expect(dupEinv.duplicate).toBe(true);
    expect(sendMailSpy).toHaveBeenCalledTimes(2);

    // 3. einvoice.adjusted -> EINVOICE_ADJUSTED_VI
    const adjEventId = `einvoice.adjusted:${randomUUID()}`;
    const adjRes = await messaging.consumeDomainEvent(
      EVENT_NAMES.EINVOICE_ADJUSTED,
      adjEventId,
      {
        einvoiceId: randomUUID(),
        parentEinvoiceId: randomUUID(),
        parentSymbol: '1C26TTR',
        parentInvoiceNumber: '00000001',
        parentIssuedDate: '2026-12-01',
        orderId: randomUUID(),
        orderCode: 'TX-2026-S701',
        invoiceKind: 'ADJUSTMENT_DECREASE',
        formCode: '1',
        symbol: '1C26TTR',
        invoiceNumber: '00000002',
        cqtCode: 'M1-26-A8B9C-00000000002',
        lookupCode: 'TVA-LOOKUP-0002',
        buyerCompanyName: 'Công ty TNHH Lụa Việt',
        buyerTaxCode: '0109998888',
        buyerEmail: 'ketoan@luaviet.vn',
        adjustmentAmountVnd: -1_000_000,
        grandTotalVnd: -1_000_000,
        adjustmentReason: 'Điều chỉnh giảm theo hoàn tiền RMA một phần',
        pdfUrl: 'http://localhost:4000/bff/v1/customers/me/orders/TX-2026-S701/einvoice/pdf?einvoiceId=adj2',
        xmlUrl: 'http://localhost:4000/bff/v1/customers/me/orders/TX-2026-S701/einvoice/xml?einvoiceId=adj2',
        issuedAt: '2026-12-01T10:00:00.000Z',
      },
      'corr-s7-adj',
    );
    expect(adjRes.processed).toBe(true);
    expect(adjRes.dispatchResult?.templateCode).toBe('EINVOICE_ADJUSTED_VI');
    expect(sendMailSpy).toHaveBeenCalledTimes(3);

    const adjMail = sendMailSpy.mock.calls[2]?.[0] as {
      to: string;
      subject: string;
      html: string;
      text: string;
    };
    expect(adjMail.html).toContain('00000002');
    expect(adjMail.html).toContain('1C26TTR');
    expect(adjMail.html).toContain('00000001');
    expect(adjMail.html).toContain('2026-12-01');
    expect(adjMail.html).toContain('Điều chỉnh giảm theo hoàn tiền RMA một phần');
    expect(adjMail.html).toContain('einvoiceId=adj2');

    const dupAdj = await messaging.consumeDomainEvent(
      EVENT_NAMES.EINVOICE_ADJUSTED,
      adjEventId,
      { orderCode: 'TX-2026-S701', symbol: '1C26TTR', invoiceNumber: '00000002' },
      'corr-s7-adj-dup',
    );
    expect(dupAdj.duplicate).toBe(true);
    expect(sendMailSpy).toHaveBeenCalledTimes(3);

    // Exact SQL counts: 3 unique processed_events & 3 notification_logs
    const procCount = await pgClient.query<{ cnt: string }>(
      `SELECT COUNT(*)::int AS cnt FROM processed_events WHERE consumer_group = 'notify-review'`,
    );
    expect(Number(procCount.rows[0]?.cnt)).toBe(3);

    const logRows = await pgClient.query<{ template_code: string }>(
      `SELECT template_code FROM notification_logs ORDER BY created_at ASC`,
    );
    expect(logRows.rows.map((r) => r.template_code)).toEqual([
      'RECEIPT_ISSUED_VI',
      'EINVOICE_ISSUED_VI',
      'EINVOICE_ADJUSTED_VI',
    ]);
  });
});
