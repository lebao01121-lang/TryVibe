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
  PAYMENT_CONFIG_TOKEN,
  SERVICE_NAME,
  type PaymentPromoConfig,
} from '../config/env';
import { PaymentDbService } from '../db/payment-db.service';
import { AffiliateAttributionService } from '../marketing/affiliate-attribution.service';
import { PaymentsService } from '../payments/payments.service';

const PAYMENT_CONSUMER_QUEUE = 'payment-promo.events';
const PAYMENT_SUBSCRIBED_ROUTING_KEYS = [
  EVENT_NAMES.ORDER_COD_COLLECTED,
  EVENT_NAMES.ORDER_CANCELLED,
  EVENT_NAMES.ORDER_CANCELLED_PAID,
  EVENT_NAMES.ORDER_ITEM_CANCELLED_PAID,
  EVENT_NAMES.SHIPPING_STATUS_UPDATED,
  EVENT_NAMES.RMA_REFUND_APPROVED,
  'order.delivered',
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

@Injectable()
export class PaymentMessagingLifecycleService
  implements OnModuleInit, OnApplicationShutdown, OnModuleDestroy
{
  private readonly logger = createLogger(`${SERVICE_NAME}:messaging`);
  private amqpClient: AmqpEventBusClient | null = null;
  private outboxRelay: OutboxRelayRunner | null = null;
  private stopped = false;

  constructor(
    @Inject(PAYMENT_CONFIG_TOKEN) private readonly config: PaymentPromoConfig,
    private readonly db: PaymentDbService,
    private readonly paymentsService: PaymentsService,
    @Optional() private readonly affiliateAttributionService?: AffiliateAttributionService,
  ) {}

  buildLocalHttpRelayOptions(): LocalHttpOutboxRelayOptions {
    const notifyReviewServiceUrl = (
      this.config.upstreams.notifyReviewServiceUrl?.trim() ||
      process.env.NOTIFY_REVIEW_SERVICE_URL?.trim() ||
      'http://127.0.0.1:4008'
    ).replace(/\/+$/, '');
    const orderRmaServiceUrl = (
      this.config.upstreams.orderRmaServiceUrl?.trim() ||
      process.env.ORDER_RMA_SERVICE_URL?.trim() ||
      'http://127.0.0.1:4006'
    ).replace(/\/+$/, '');

    const notifyOutboxUrl = `${notifyReviewServiceUrl}/internal/events/outbox`;
    const orderRmaOutboxUrl = `${orderRmaServiceUrl}/internal/events/outbox`;

    return {
      enabled: true,
      internalServiceSecret: this.config.internalServiceSecret,
      routes: {
        'einvoice.*': notifyOutboxUrl,
        'receipt.*': notifyOutboxUrl,
        'flash_sale.*': notifyOutboxUrl,
        'campaign.flash_sale.*': notifyOutboxUrl,
        'payment.*': orderRmaOutboxUrl,
      },
      onFallbackDispatched: (message, meta) => {
        this.logger.info(
          {
            eventId: message.eventId,
            routingKey: message.routingKey,
            targets: meta.targets,
            mode: meta.mode,
          },
          'payment-promo outbox event delivered via local HTTP fallback relay',
        );
      },
    };
  }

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
          'payment-promo AMQP bus error (non-fatal)',
        );
      },
    });

    const localHttpRelay = this.buildLocalHttpRelayOptions();

    this.outboxRelay = new OutboxRelayRunner({
      db: this.db,
      amqpClient: this.amqpClient,
      exchange: RABBITMQ_EXCHANGES.EVENTS_TOPIC,
      pollIntervalMs: 1_500,
      batchSize: 25,
      localHttpRelay,
      onError: (err, ctx) => {
        this.logger.warn(
          { context: ctx, err: err instanceof Error ? err.message : String(err) },
          'payment-promo outbox relay error',
        );
      },
    });

    const subscribed = await this.amqpClient.subscribe({
      queueName: PAYMENT_CONSUMER_QUEUE,
      routingKeys: PAYMENT_SUBSCRIBED_ROUTING_KEYS,
      exchange: RABBITMQ_EXCHANGES.EVENTS_TOPIC,
      prefetch: 10,
      dlqQueue: RABBITMQ_DLQ_QUEUES.PAYMENT_WEBHOOK,
      requeueOnError: false,
      onMessage: async (event) => {
        const innerPayload = extractEventPayload(event.payload);
        await this.consumeDomainEvent(
          event.routingKey,
          event.eventId,
          innerPayload,
          event.correlationId ?? event.eventId,
        );
      },
    });

    if (this.amqpClient.isConfigured() || this.outboxRelay.hasLocalHttpRelay()) {
      this.outboxRelay.start();
    }

    this.logger.info(
      {
        exchange: RABBITMQ_EXCHANGES.EVENTS_TOPIC,
        queue: PAYMENT_CONSUMER_QUEUE,
        subscribed,
        relayRunning: this.outboxRelay.isRunning(),
        localHttpRelayEnabled: this.outboxRelay.hasLocalHttpRelay(),
      },
      'payment-promo in-process Outbox Relay & RabbitMQ consumers initialized',
    );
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

  /**
   * Deterministic helper for tests and on-demand outbox flushing without spawning OS workers.
   */
  async flushOutboxOnce(publishFn?: OutboxPublishFn): Promise<OutboxFlushResult> {
    const runner = publishFn
      ? new OutboxRelayRunner({
          db: this.db,
          publishFn,
          exchange: RABBITMQ_EXCHANGES.EVENTS_TOPIC,
        })
      : this.outboxRelay;
    if (!runner) {
      return { claimed: 0, published: 0, retried: 0, deadLettered: 0 };
    }
    return runner.flushOnce();
  }

  /**
   * Idempotent domain event consumer entrypoint for:
   * - `order.cancelled_paid` -> automatic full REFUND creation (B2)
   * - `order.cod_collected` -> COD PENDING -> SUCCEEDED + gateway fee / net settled (B3)
   * - `rma.refund_approved` -> idempotent RMA refund creation
   */
  async consumeDomainEvent(
    routingKey: string,
    eventId: string,
    payload: Record<string, unknown>,
    correlationId = 'outbox-consumer',
  ): Promise<Record<string, unknown>> {
    const normalizedKey = routingKey.trim().toLowerCase();

    if (normalizedKey === EVENT_NAMES.ORDER_CANCELLED_PAID) {
      return this.paymentsService.handleOrderCancelledPaidEvent(
        eventId,
        payload,
        correlationId,
      );
    }

    if (normalizedKey === EVENT_NAMES.ORDER_ITEM_CANCELLED_PAID) {
      return this.paymentsService.handleOrderItemCancelledPaidEvent(
        eventId,
        payload,
        correlationId,
      );
    }

    if (normalizedKey === EVENT_NAMES.ORDER_COD_COLLECTED) {
      return this.paymentsService.handleOrderCodCollectedEvent(
        eventId,
        payload,
        correlationId,
      );
    }

    if (normalizedKey === EVENT_NAMES.RMA_REFUND_APPROVED) {
      return this.paymentsService.handleRmaRefundApprovedEvent(
        eventId,
        payload,
        correlationId,
      );
    }

    if (
      normalizedKey === 'order.delivered' ||
      (normalizedKey === EVENT_NAMES.SHIPPING_STATUS_UPDATED &&
        String(payload.mappedStatus ?? payload.status ?? payload.shipmentStatus ?? '')
          .trim()
          .toUpperCase() === 'DELIVERED')
    ) {
      if (this.affiliateAttributionService) {
        const orderId = typeof payload.orderId === 'string' ? payload.orderId : undefined;
        const orderCode = typeof payload.orderCode === 'string' ? payload.orderCode : undefined;
        const deliveredAt =
          typeof payload.deliveredAt === 'string'
            ? payload.deliveredAt
            : typeof payload.updatedAt === 'string'
              ? payload.updatedAt
              : undefined;
        if (orderId || orderCode) {
          return this.affiliateAttributionService.markOrderDelivered({
            orderId,
            orderCode,
            deliveredAt,
          });
        }
      }
      return { processed: true, routingKey, eventId };
    }

    if (normalizedKey === EVENT_NAMES.ORDER_CANCELLED) {
      if (this.affiliateAttributionService) {
        const orderId = typeof payload.orderId === 'string' ? payload.orderId : undefined;
        const orderCode = typeof payload.orderCode === 'string' ? payload.orderCode : undefined;
        const reason = typeof payload.reason === 'string' ? payload.reason : undefined;
        if (orderId || orderCode) {
          return this.affiliateAttributionService.cancelOrderCommission({
            orderId,
            orderCode,
            reason,
          });
        }
      }
      return { processed: true, routingKey, eventId };
    }

    return { ignored: true, routingKey, eventId };
  }
}
