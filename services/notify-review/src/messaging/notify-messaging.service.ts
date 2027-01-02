import {
  Inject,
  Injectable,
  Optional,
  type OnApplicationShutdown,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import {
  EVENT_NAMES,
  RABBITMQ_DLQ_QUEUES,
  RABBITMQ_EXCHANGES,
  V10_OUTBOX_EVENT_NAMES,
} from '@atelier/contracts';
import {
  AmqpEventBusClient,
  OutboxRelayRunner,
  type LocalHttpOutboxRelayOptions,
  type OutboxFlushResult,
  type OutboxPublishFn,
} from '@atelier/db-client';
import { createLogger } from '@atelier/observability';
import {
  NOTIFY_CONFIG_TOKEN,
  SERVICE_NAME,
  type NotifyReviewConfig,
} from '../config/env';
import { NotifyDbService } from '../db/notify-db.service';
import { RemarketingAutomationService } from '../marketing/remarketing-automation.service';
import {
  NotificationService,
  type NotificationDispatchResult,
} from '../notifications/notification.service';
import {
  OmnichannelOrderCardDispatcher,
  type OmnichannelOrderCardDispatchInput,
} from '../notifications/omnichannel-order-card.dispatcher';

const NOTIFY_CONSUMER_GROUP = 'notify-review';
const NOTIFY_CONSUMER_QUEUE = 'notify-review.events';
const NOTIFY_SUBSCRIBED_ROUTING_KEYS = [
  EVENT_NAMES.ORDER_CREATED,
  V10_OUTBOX_EVENT_NAMES.ORDER_RESERVED_IN_STORE,
  EVENT_NAMES.PAYMENT_SUCCEEDED,
  EVENT_NAMES.ORDER_CANCELLED_PAID,
  EVENT_NAMES.RMA_REFUND_APPROVED,
  EVENT_NAMES.ORDER_SHIPPED,
  EVENT_NAMES.SHIPPING_STATUS_UPDATED,
  'order.delivered',
  EVENT_NAMES.RECEIPT_ISSUED,
  EVENT_NAMES.EINVOICE_ISSUED,
  EVENT_NAMES.EINVOICE_ADJUSTED,
  EVENT_NAMES.INVENTORY_STOCK_REPLENISHED,
  EVENT_NAMES.CATALOG_PRICE_DROPPED,
  EVENT_NAMES.FLASH_SALE_ACTIVATED,
] as const;

function extractEventPayload(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const obj = raw as Record<string, unknown>;
  if (obj.payload && typeof obj.payload === 'object' && !Array.isArray(obj.payload)) {
    return obj.payload as Record<string, unknown>;
  }
  return obj;
}

function readString(obj: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function readNumber(obj: Record<string, unknown>, ...keys: string[]): number {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isFinite(val)) {
      return val;
    }
    if (typeof val === 'string' && val.trim().length > 0) {
      const parsed = Number(val);
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
  }
  return 0;
}

function readOptionalNumber(
  obj: Record<string, unknown>,
  ...keys: string[]
): number | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isFinite(val)) {
      return val;
    }
    if (typeof val === 'string' && val.trim().length > 0) {
      const parsed = Number(val);
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
  }
  return undefined;
}

export interface NotifyConsumeResult {
  processed: boolean;
  duplicate: boolean;
  ignored?: boolean;
  routingKey: string;
  eventId: string;
  dispatchResult?: NotificationDispatchResult;
}

@Injectable()
export class NotifyMessagingLifecycleService
  implements OnModuleInit, OnApplicationShutdown, OnModuleDestroy
{
  private readonly logger = createLogger(`${SERVICE_NAME}:messaging`);
  private amqpClient: AmqpEventBusClient | null = null;
  private outboxRelay: OutboxRelayRunner | null = null;
  private stopped = false;
  private readonly inFlightEventKeys = new Set<string>();

  constructor(
    @Inject(NOTIFY_CONFIG_TOKEN) private readonly config: NotifyReviewConfig,
    private readonly db: NotifyDbService,
    private readonly notificationService: NotificationService,
    @Optional() private readonly remarketing?: RemarketingAutomationService,
    @Optional() private readonly orderCardDispatcher?: OmnichannelOrderCardDispatcher,
  ) {}

  async onModuleInit(): Promise<void> {
    if (this.config.nodeEnv === 'test') {
      return;
    }

    this.stopped = false;
    this.amqpClient = new AmqpEventBusClient({
      url: this.config.infra.rabbitmqConfigured ? this.config.infra.rabbitmqUrl : '',
      exchange: RABBITMQ_EXCHANGES.EVENTS_TOPIC,
      onError: (err, ctx) => {
        this.logger.warn(
          { context: ctx, err: err instanceof Error ? err.message : String(err) },
          'notify-review AMQP bus error (non-fatal)',
        );
      },
    });

    this.outboxRelay = new OutboxRelayRunner({
      db: this.db,
      amqpClient: this.amqpClient,
      exchange: RABBITMQ_EXCHANGES.EVENTS_TOPIC,
      pollIntervalMs: 1_500,
      batchSize: 25,
      localHttpRelay: this.buildLocalHttpRelayOptions(),
      onError: (err, ctx) => {
        this.logger.warn(
          { context: ctx, err: err instanceof Error ? err.message : String(err) },
          'notify-review outbox relay error',
        );
      },
    });

    const subscribed = await this.amqpClient.subscribe({
      queueName: NOTIFY_CONSUMER_QUEUE,
      routingKeys: NOTIFY_SUBSCRIBED_ROUTING_KEYS,
      exchange: RABBITMQ_EXCHANGES.EVENTS_TOPIC,
      prefetch: 10,
      dlqQueue: RABBITMQ_DLQ_QUEUES.NOTIFY_ZNS,
      requeueOnError: false,
      onMessage: async (event) => {
        const innerPayload = extractEventPayload(event.payload);
        await this.consumeDomainEvent(
          event.routingKey,
          event.eventId,
          innerPayload,
          event.correlationId ?? event.eventId,
          event.traceparent,
        );
      },
    });

    if (this.amqpClient.isConfigured() || this.outboxRelay.hasLocalHttpRelay()) {
      this.outboxRelay.start();
    }

    this.logger.info(
      {
        exchange: RABBITMQ_EXCHANGES.EVENTS_TOPIC,
        queue: NOTIFY_CONSUMER_QUEUE,
        subscribed,
        relayRunning: this.outboxRelay.isRunning(),
        localHttpRelayEnabled: this.outboxRelay.hasLocalHttpRelay(),
      },
      'notify-review in-process Outbox Relay & RabbitMQ consumers initialized',
    );
  }

  public buildLocalHttpRelayOptions(
    overrides?: Partial<LocalHttpOutboxRelayOptions>,
  ): LocalHttpOutboxRelayOptions {
    const catalogBase = (
      this.config.infra.catalogServiceUrl?.trim() || 'http://127.0.0.1:4002'
    ).replace(/\/+$/, '');
    const catalogOutboxUrl = `${catalogBase}/internal/events/outbox`;

    return {
      enabled: true,
      routes: {
        [EVENT_NAMES.REVIEW_FIT_STATS_AGGREGATED]: catalogOutboxUrl,
        'review.*': catalogOutboxUrl,
      },
      internalServiceSecret: this.config.internalServiceSecret,
      ...overrides,
    };
  }

  async onApplicationShutdown(): Promise<void> {
    await this.shutdown();
  }

  async onModuleDestroy(): Promise<void> {
    await this.shutdown();
  }

  async shutdown(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;

    if (this.outboxRelay) {
      await this.outboxRelay.stop();
      this.outboxRelay = null;
    }

    if (this.amqpClient) {
      await this.amqpClient.close();
      this.amqpClient = null;
    }
  }

  async flushOutboxOnce(
    publishFn?: OutboxPublishFn,
    localHttpRelayOverrides?: Partial<LocalHttpOutboxRelayOptions>,
  ): Promise<OutboxFlushResult> {
    const runner =
      publishFn || localHttpRelayOverrides
        ? new OutboxRelayRunner({
            db: this.db,
            ...(publishFn ? { publishFn } : {}),
            exchange: RABBITMQ_EXCHANGES.EVENTS_TOPIC,
            localHttpRelay: this.buildLocalHttpRelayOptions(localHttpRelayOverrides),
          })
        : this.outboxRelay;
    if (!runner) {
      return { claimed: 0, published: 0, retried: 0, deadLettered: 0 };
    }
    return runner.flushOnce();
  }

  /**
   * Consumes order confirmation / paid-cancellation / RMA refund events idempotently via
   * `processed_events(consumer_group = 'notify-review', event_id)`.
   * Duplicate deliveries return `{ processed: false, duplicate: true }` with 0 duplicate
   * emails/ZNS/logs!
   */
  async consumeDomainEvent(
    routingKey: string,
    eventId: string,
    payload: Record<string, unknown>,
    correlationId = 'outbox-consumer',
    traceparent?: string,
  ): Promise<NotifyConsumeResult> {
    const normalizedKey = routingKey.trim().toLowerCase();
    const isSupported =
      normalizedKey === EVENT_NAMES.ORDER_CREATED ||
      normalizedKey === V10_OUTBOX_EVENT_NAMES.ORDER_RESERVED_IN_STORE ||
      normalizedKey === EVENT_NAMES.PAYMENT_SUCCEEDED ||
      normalizedKey === 'order.confirmed' ||
      normalizedKey === EVENT_NAMES.ORDER_CANCELLED_PAID ||
      normalizedKey === EVENT_NAMES.RMA_REFUND_APPROVED ||
      normalizedKey === EVENT_NAMES.ORDER_SHIPPED ||
      normalizedKey === EVENT_NAMES.SHIPPING_STATUS_UPDATED ||
      normalizedKey === 'order.delivered' ||
      normalizedKey === EVENT_NAMES.RECEIPT_ISSUED ||
      normalizedKey === EVENT_NAMES.EINVOICE_ISSUED ||
      normalizedKey === EVENT_NAMES.EINVOICE_ADJUSTED ||
      normalizedKey === EVENT_NAMES.INVENTORY_STOCK_REPLENISHED ||
      normalizedKey === EVENT_NAMES.CATALOG_PRICE_DROPPED ||
      normalizedKey === EVENT_NAMES.FLASH_SALE_ACTIVATED;

    if (!isSupported) {
      return {
        processed: false,
        duplicate: false,
        ignored: true,
        routingKey,
        eventId,
      };
    }

    // Fast pre-check + in-process concurrency guard: do NOT commit `processed_events` before
    // durable persistence / dispatch completes, so transient crashes or failures remain retryable
    // instead of silently dropping events.
    const existingRes = await this.db.query<{ event_id: string }>(
      `SELECT event_id FROM processed_events
       WHERE consumer_group = $1 AND event_id = $2
       LIMIT 1`,
      [NOTIFY_CONSUMER_GROUP, eventId],
    );
    if (existingRes.rows.length > 0) {
      return {
        processed: false,
        duplicate: true,
        routingKey,
        eventId,
      };
    }

    const inFlightKey = `${NOTIFY_CONSUMER_GROUP}:${eventId}`;
    if (this.inFlightEventKeys.has(inFlightKey)) {
      return {
        processed: false,
        duplicate: true,
        routingKey,
        eventId,
      };
    }

    this.inFlightEventKeys.add(inFlightKey);
    try {
      const outcome = await this.executeSupportedDomainEvent(
        normalizedKey,
        routingKey,
        eventId,
        payload,
        correlationId,
        traceparent,
      );

      // Record processed_events strictly AFTER side-effects / durable DB writes succeed!
      await this.db.query(
        `INSERT INTO processed_events (consumer_group, event_id, event_name)
         VALUES ($1, $2, $3)
         ON CONFLICT (consumer_group, event_id) DO NOTHING`,
        [NOTIFY_CONSUMER_GROUP, eventId, normalizedKey],
      );

      return outcome;
    } finally {
      this.inFlightEventKeys.delete(inFlightKey);
    }
  }

  private async executeSupportedDomainEvent(
    normalizedKey: string,
    routingKey: string,
    eventId: string,
    payload: Record<string, unknown>,
    correlationId: string,
    traceparent?: string,
  ): Promise<NotifyConsumeResult> {

    const orderCode =
      readString(payload, 'orderCode', 'order_code') ??
      readString(payload, 'orderId', 'order_id') ??
      'ORDER';
    const orderId = readString(payload, 'orderId', 'order_id');
    const customerEmail =
      readString(payload, 'buyerEmail', 'buyer_email', 'customerEmail', 'customer_email', 'email') ??
      `${orderCode.toLowerCase().replace(/[^a-z0-9]/g, '') || 'order'}@customer.tryvibe.local`;
    const customerPhone = readString(payload, 'customerPhone', 'customer_phone', 'phone');
    const customerName = readString(
      payload,
      'buyerName',
      'buyer_name',
      'customerName',
      'customer_name',
    );

    if (normalizedKey === V10_OUTBOX_EVENT_NAMES.ORDER_RESERVED_IN_STORE) {
      if (this.orderCardDispatcher) {
        await this.orderCardDispatcher.dispatchOrderCard(
          payload as unknown as OmnichannelOrderCardDispatchInput,
          {
            idempotencyKey: eventId,
            correlationId,
          },
        );
      }
      return {
        processed: true,
        duplicate: false,
        routingKey,
        eventId,
      };
    }

    if (normalizedKey === EVENT_NAMES.RECEIPT_ISSUED) {
      const receiptNumber =
        readString(payload, 'receiptNumber', 'receipt_number') ?? `BL-${orderCode}`;
      const dispatchResult = await this.notificationService.sendReceiptIssued(
        {
          eventId,
          receiptId: readString(payload, 'receiptId', 'receipt_id'),
          receiptNumber,
          receiptType: readString(payload, 'receiptType', 'receipt_type'),
          parentReceiptNumber: readString(payload, 'parentReceiptNumber', 'parent_receipt_number'),
          verificationShortCode: readString(
            payload,
            'verificationShortCode',
            'verification_short_code',
          ),
          orderCode,
          customerEmail,
          customerPhone,
          customerName,
          amountVnd: readNumber(payload, 'amountVnd', 'amount_vnd', 'grandTotalVnd'),
          amountInWordsVi: readString(payload, 'amountInWordsVi', 'amount_in_words_vi'),
          paymentMethod: readString(payload, 'paymentMethod', 'payment_method', 'provider'),
          paidAt: readString(payload, 'paidAt', 'paid_at', 'issuedAt', 'issued_at'),
          publicVerifyToken: readString(payload, 'publicVerifyToken', 'public_verify_token'),
          verifyUrl: readString(payload, 'publicVerifyUrl', 'verifyUrl', 'verify_url'),
          pdfUrl: readString(payload, 'pdfUrl', 'pdf_url'),
        },
        correlationId,
        traceparent,
      );
      return {
        processed: true,
        duplicate: false,
        routingKey,
        eventId,
        dispatchResult,
      };
    }

    if (normalizedKey === EVENT_NAMES.EINVOICE_ISSUED) {
      const symbol = readString(payload, 'symbol') ?? '1C26TTR';
      const invoiceNumber =
        readString(payload, 'invoiceNumber', 'invoice_number') ?? '00000001';
      const cqtCode = readString(payload, 'cqtCode', 'cqt_code') ?? 'PENDING-CQT';
      const lookupCode = readString(payload, 'lookupCode', 'lookup_code') ?? cqtCode;
      const dispatchResult = await this.notificationService.sendEInvoiceIssued(
        {
          eventId,
          einvoiceId: readString(payload, 'einvoiceId', 'einvoice_id'),
          orderCode,
          formCode: readString(payload, 'formCode', 'form_code'),
          symbol,
          invoiceNumber,
          cqtCode,
          lookupCode,
          buyerCompanyName: readString(payload, 'buyerCompanyName', 'buyer_company_name'),
          buyerFullName:
            readString(payload, 'buyerFullName', 'buyer_full_name') ?? customerName,
          buyerTaxCode: readString(payload, 'buyerTaxCode', 'buyer_tax_code'),
          buyerEmail: customerEmail,
          customerPhone,
          subtotalBeforeVatVnd: readOptionalNumber(
            payload,
            'subtotalBeforeVatVnd',
            'subtotal_before_vat_vnd',
          ),
          vatAmountVnd: readOptionalNumber(payload, 'vatAmountVnd', 'vat_amount_vnd'),
          grandTotalVnd: readNumber(payload, 'grandTotalVnd', 'grand_total_vnd', 'amountVnd'),
          issuedAt: readString(payload, 'issuedAt', 'issued_at'),
          xmlUrl: readString(payload, 'xmlUrl', 'xml_url'),
          pdfUrl: readString(payload, 'pdfUrl', 'pdf_url'),
        },
        correlationId,
        traceparent,
      );
      return {
        processed: true,
        duplicate: false,
        routingKey,
        eventId,
        dispatchResult,
      };
    }

    if (normalizedKey === EVENT_NAMES.EINVOICE_ADJUSTED) {
      const symbol = readString(payload, 'symbol') ?? '1C26TTR';
      const invoiceNumber =
        readString(payload, 'invoiceNumber', 'invoice_number') ?? '00000002';
      const parentSymbol = readString(payload, 'parentSymbol', 'parent_symbol') ?? symbol;
      const parentInvoiceNumber =
        readString(payload, 'parentInvoiceNumber', 'parent_invoice_number') ?? '00000001';
      const parentIssuedDate =
        readString(payload, 'parentIssuedDate', 'parent_issued_date') ??
        new Date().toISOString().slice(0, 10);
      const adjustmentReason =
        readString(payload, 'adjustmentReason', 'adjustment_reason', 'reason') ??
        'Điều chỉnh hóa đơn điện tử theo phát sinh hoàn trả';
      const dispatchResult = await this.notificationService.sendEInvoiceAdjusted(
        {
          eventId,
          einvoiceId: readString(payload, 'einvoiceId', 'einvoice_id'),
          orderCode,
          invoiceKind: readString(payload, 'invoiceKind', 'invoice_kind'),
          symbol,
          invoiceNumber,
          cqtCode: readString(payload, 'cqtCode', 'cqt_code'),
          lookupCode: readString(payload, 'lookupCode', 'lookup_code'),
          parentSymbol,
          parentInvoiceNumber,
          parentIssuedDate,
          adjustmentReason,
          adjustmentAmountVnd: readNumber(
            payload,
            'adjustmentAmountVnd',
            'adjustment_amount_vnd',
            'grandTotalVnd',
            'grand_total_vnd',
          ),
          buyerCompanyName: readString(payload, 'buyerCompanyName', 'buyer_company_name'),
          buyerFullName:
            readString(payload, 'buyerFullName', 'buyer_full_name') ?? customerName,
          buyerTaxCode: readString(payload, 'buyerTaxCode', 'buyer_tax_code'),
          buyerEmail: customerEmail,
          customerPhone,
          xmlUrl: readString(payload, 'xmlUrl', 'xml_url'),
          pdfUrl: readString(payload, 'pdfUrl', 'pdf_url'),
        },
        correlationId,
        traceparent,
      );
      return {
        processed: true,
        duplicate: false,
        routingKey,
        eventId,
        dispatchResult,
      };
    }

    if (normalizedKey === EVENT_NAMES.INVENTORY_STOCK_REPLENISHED) {
      if (this.remarketing) {
        const rawItems = Array.isArray(payload.items)
          ? (payload.items as Array<Record<string, unknown>>)
          : undefined;
        await this.remarketing.handleStockReplenished(
          {
            skuId: readString(payload, 'skuId', 'sku_id'),
            productId: readString(payload, 'productId', 'product_id'),
            skuCode: readString(payload, 'skuCode', 'sku_code'),
            sizeCode: readString(payload, 'sizeCode', 'size_code'),
            availableQty: readOptionalNumber(payload, 'availableQty', 'available_qty'),
            warehouseCode: readString(payload, 'warehouseCode', 'warehouse_code'),
            source: readString(payload, 'source'),
            items: rawItems?.map((item) => ({
              skuId: readString(item, 'skuId', 'sku_id'),
              productId: readString(item, 'productId', 'product_id'),
              skuCode: readString(item, 'skuCode', 'sku_code'),
              sizeCode: readString(item, 'sizeCode', 'size_code'),
              availableQty: readOptionalNumber(item, 'availableQty', 'available_qty', 'receivedQty'),
              receivedQty: readOptionalNumber(item, 'receivedQty', 'received_qty'),
            })),
            now: readString(payload, 'now', 'replenishedAt', 'replenished_at'),
          },
          correlationId,
          traceparent,
        );
      }
      return {
        processed: true,
        duplicate: false,
        routingKey,
        eventId,
      };
    }

    if (normalizedKey === EVENT_NAMES.CATALOG_PRICE_DROPPED) {
      if (this.remarketing) {
        await this.remarketing.handlePriceDropOrFlashSale(
          {
            source: 'PRICE_DROP',
            campaignId: readString(payload, 'campaignId', 'campaign_id'),
            productId: readString(payload, 'productId', 'product_id'),
            skuId: readString(payload, 'skuId', 'sku_id'),
            productSlug: readString(payload, 'productSlug', 'product_slug'),
            productName: readString(payload, 'productName', 'product_name'),
            previousPriceVnd: readOptionalNumber(payload, 'previousPriceVnd', 'previous_price_vnd'),
            newPriceVnd: readOptionalNumber(payload, 'newPriceVnd', 'new_price_vnd'),
            imageUrl: readString(payload, 'imageUrl', 'image_url') ?? null,
            now: readString(payload, 'now', 'replenishedAt', 'replenished_at'),
          },
          correlationId,
          traceparent,
        );
      }
      return {
        processed: true,
        duplicate: false,
        routingKey,
        eventId,
      };
    }

    if (normalizedKey === EVENT_NAMES.FLASH_SALE_ACTIVATED) {
      if (this.remarketing) {
        const rawItems = Array.isArray(payload.items)
          ? (payload.items as Array<Record<string, unknown>>)
          : [];
        await this.remarketing.handlePriceDropOrFlashSale(
          {
            source: 'FLASH_SALE',
            campaignId: readString(payload, 'campaignId', 'campaign_id'),
            flashSaleId: readString(payload, 'flashSaleId', 'flash_sale_id'),
            flashSaleTitle: readString(payload, 'name', 'title'),
            items: rawItems.map((item) => ({
              productId: readString(item, 'productId', 'product_id'),
              skuId: readString(item, 'skuId', 'sku_id'),
              productName: readString(item, 'productName', 'product_name'),
              previousPriceVnd: readOptionalNumber(item, 'originalPriceVnd', 'regularPriceVnd'),
              newPriceVnd: readOptionalNumber(item, 'flashPriceVnd', 'newPriceVnd'),
            })),
            now: readString(payload, 'now', 'replenishedAt', 'replenished_at'),
          },
          correlationId,
          traceparent,
        );
      }
      return {
        processed: true,
        duplicate: false,
        routingKey,
        eventId,
      };
    }

    if (
      normalizedKey === 'order.delivered' ||
      (normalizedKey === EVENT_NAMES.SHIPPING_STATUS_UPDATED &&
        (readString(payload, 'mappedStatus', 'status') ?? '').toUpperCase() === 'DELIVERED')
    ) {
      if (this.remarketing) {
        await this.remarketing.handleOrderDelivered({
          orderId,
          orderCode,
          userId: readString(payload, 'userId', 'user_id', 'customerId', 'customer_id'),
          customerEmail: readString(
            payload,
            'buyerEmail',
            'buyer_email',
            'customerEmail',
            'customer_email',
            'email',
          ),
          customerPhone,
          customerName,
          deliveredAt: readString(payload, 'deliveredAt', 'delivered_at', 'occurredAt'),
          productName: readString(payload, 'productName', 'product_name'),
          productSlug: readString(payload, 'productSlug', 'product_slug'),
        });
      }
      return {
        processed: true,
        duplicate: false,
        routingKey,
        eventId,
      };
    }

    if (normalizedKey === EVENT_NAMES.ORDER_CREATED) {
      if (this.remarketing) {
        await this.remarketing.handleOrderConversion({
          orderCode,
          userId: readString(payload, 'userId', 'user_id', 'customerId', 'customer_id'),
          customerEmail: readString(
            payload,
            'buyerEmail',
            'buyer_email',
            'customerEmail',
            'customer_email',
            'email',
          ),
        });
      }
      return {
        processed: true,
        duplicate: false,
        routingKey,
        eventId,
      };
    }

    if (normalizedKey === EVENT_NAMES.SHIPPING_STATUS_UPDATED) {
      return {
        processed: true,
        duplicate: false,
        routingKey,
        eventId,
      };
    }

    if (normalizedKey === EVENT_NAMES.PAYMENT_SUCCEEDED || normalizedKey === 'order.confirmed') {
      if (this.remarketing) {
        await this.remarketing
          .handleOrderConversion({
            orderCode,
            userId: readString(payload, 'userId', 'user_id', 'customerId', 'customer_id'),
            customerEmail: readString(
              payload,
              'buyerEmail',
              'buyer_email',
              'customerEmail',
              'customer_email',
              'email',
            ),
          })
          .catch(() => undefined);
      }
      const dispatchResult = await this.notificationService.sendOrderConfirmed(
        {
          eventId,
          orderCode,
          customerEmail,
          customerPhone,
          customerName,
          grandTotalVnd: readNumber(payload, 'amountVnd', 'grandTotalVnd', 'grand_total_vnd'),
          paymentMethod: readString(payload, 'provider', 'paymentMethod', 'payment_method'),
          trackingCode: readString(payload, 'trackingCode', 'tracking_code'),
          shippingMethod: readString(payload, 'shippingMethod', 'shipping_method'),
        },
        correlationId,
        traceparent,
      );
      return {
        processed: true,
        duplicate: false,
        routingKey,
        eventId,
        dispatchResult,
      };
    }

    if (
      normalizedKey === EVENT_NAMES.ORDER_CANCELLED_PAID ||
      normalizedKey === EVENT_NAMES.RMA_REFUND_APPROVED
    ) {
      const dispatchResult = await this.notificationService.sendOrderRefunded(
        {
          eventId,
          orderId,
          orderCode,
          rmaId: readString(payload, 'rmaId', 'rma_id'),
          customerEmail,
          customerPhone,
          customerName,
          refundAmountVnd: readNumber(payload, 'refundAmountVnd', 'refund_amount_vnd', 'amountVnd'),
          reason: readString(payload, 'reason'),
          sourceEvent:
            normalizedKey === EVENT_NAMES.ORDER_CANCELLED_PAID
              ? 'order.cancelled_paid'
              : 'rma.refund_approved',
        },
        correlationId,
        traceparent,
      );
      return {
        processed: true,
        duplicate: false,
        routingKey,
        eventId,
        dispatchResult,
      };
    }

    // `order.shipped` notification via sendOrderConfirmed/shipment confirmation template
    const trackingCode = readString(payload, 'trackingCode', 'tracking_code');
    const dispatchResult = await this.notificationService.sendOrderConfirmed(
      {
        eventId,
        orderCode,
        customerEmail,
        customerPhone,
        customerName,
        trackingCode,
        shippingMethod: readString(payload, 'carrier', 'shippingMethod'),
      },
      correlationId,
      traceparent,
    );
    return {
      processed: true,
      duplicate: false,
      routingKey,
      eventId,
      dispatchResult,
    };
  }
}
