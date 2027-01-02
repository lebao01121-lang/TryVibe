import {
  Inject,
  Injectable,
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
  type OutboxFlushResult,
  type OutboxPublishFn,
} from '@atelier/db-client';
import { createLogger } from '@atelier/observability';
import { ORDER_CONFIG_TOKEN, SERVICE_NAME, type OrderRmaConfig } from '../config/env';
import { OrderDbService } from '../db/order-db.service';
import { OrderRabbitMqService } from './rabbitmq.service';
import { OrderRmaService } from '../services/order-rma.service';
import type { TraceContext } from '../clients/upstream-services.client';

const ORDER_CONSUMER_QUEUE = 'order-rma.events';
const ORDER_SUBSCRIBED_ROUTING_KEYS = [
  EVENT_NAMES.PAYMENT_SUCCEEDED,
  EVENT_NAMES.PAYMENT_LATE_SUCCEEDED,
  EVENT_NAMES.SHIPPING_STATUS_UPDATED,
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
export class OrderMessagingLifecycleService
  implements OnModuleInit, OnApplicationShutdown, OnModuleDestroy
{
  private readonly logger = createLogger(`${SERVICE_NAME}:messaging`);
  private amqpClient: AmqpEventBusClient | null = null;
  private outboxRelay: OutboxRelayRunner | null = null;
  private stopped = false;

  constructor(
    @Inject(ORDER_CONFIG_TOKEN) private readonly config: OrderRmaConfig,
    private readonly db: OrderDbService,
    private readonly orderRmaService: OrderRmaService,
    private readonly rabbitmq?: OrderRabbitMqService,
  ) {}

  async onModuleInit(): Promise<void> {
    if (this.config.nodeEnv === 'test') {
      return;
    }

    this.stopped = false;
    this.amqpClient = new AmqpEventBusClient({
      url: this.config.rabbitmq.configured ? this.config.rabbitmq.url : '',
      exchange: RABBITMQ_EXCHANGES.EVENTS_TOPIC,
      onError: (err, ctx) => {
        this.logger.warn(
          { context: ctx, err: err instanceof Error ? err.message : String(err) },
          'order-rma AMQP bus error (non-fatal)',
        );
      },
    });

    const paymentPromoOutboxUrl = `${this.config.upstreams.paymentPromoServiceUrl}/internal/events/outbox`;
    const notifyReviewOutboxUrl = `${this.config.upstreams.notifyReviewServiceUrl}/internal/events/outbox`;
    const inventoryOutboxUrl = `${this.config.upstreams.inventoryServiceUrl}/internal/events/outbox`;

    this.outboxRelay = new OutboxRelayRunner({
      db: this.db,
      amqpClient: this.amqpClient,
      exchange: RABBITMQ_EXCHANGES.EVENTS_TOPIC,
      pollIntervalMs: 1_500,
      batchSize: 25,
      localHttpRelay: {
        enabled: true,
        internalServiceSecret: this.config.internalServiceSecret,
        routes: {
          [EVENT_NAMES.ORDER_CANCELLED_PAID]: paymentPromoOutboxUrl,
          [EVENT_NAMES.ORDER_ITEM_CANCELLED_PAID]: paymentPromoOutboxUrl,
          [EVENT_NAMES.ORDER_COD_COLLECTED]: paymentPromoOutboxUrl,
          [EVENT_NAMES.RMA_REFUND_APPROVED]: paymentPromoOutboxUrl,
          [EVENT_NAMES.PAYMENT_LATE_DETECTED]: paymentPromoOutboxUrl,
          [V10_OUTBOX_EVENT_NAMES.ORDER_RESERVED_IN_STORE]: notifyReviewOutboxUrl,
          'order.confirmed': notifyReviewOutboxUrl,
          'order.delivered': notifyReviewOutboxUrl,
          'order.cancelled': [notifyReviewOutboxUrl, inventoryOutboxUrl],
          'order.completed': notifyReviewOutboxUrl,
        },
      },
      onError: (err, ctx) => {
        this.logger.warn(
          { context: ctx, err: err instanceof Error ? err.message : String(err) },
          'order-rma outbox relay error',
        );
      },
    });

    const subscribed = await this.amqpClient.subscribe({
      queueName: ORDER_CONSUMER_QUEUE,
      routingKeys: ORDER_SUBSCRIBED_ROUTING_KEYS,
      exchange: RABBITMQ_EXCHANGES.EVENTS_TOPIC,
      prefetch: 10,
      dlqQueue: RABBITMQ_DLQ_QUEUES.ORDER_SAGA,
      requeueOnError: false,
      onMessage: async (event) => {
        const innerPayload = extractEventPayload(event.payload);
        await this.consumeDomainEvent(event.routingKey, event.eventId, innerPayload, {
          correlationId: event.correlationId ?? event.eventId,
          traceparent: event.traceparent,
        });
      },
    });

    if (this.amqpClient.isConfigured() || this.outboxRelay.hasLocalHttpRelay()) {
      this.outboxRelay.start();
      this.rabbitmq?.registerOutboxWakeup(() => {
        this.outboxRelay?.notifyNewEvent();
      });
    }

    this.logger.info(
      {
        exchange: RABBITMQ_EXCHANGES.EVENTS_TOPIC,
        queue: ORDER_CONSUMER_QUEUE,
        subscribed,
        relayRunning: this.outboxRelay.isRunning(),
      },
      'order-rma in-process Outbox Relay & RabbitMQ consumers initialized',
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
    this.rabbitmq?.registerOutboxWakeup(null);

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
   * Idempotent domain event consumer entrypoint for `payment.succeeded`,
   * `payment.late_succeeded`, and `shipping.status_updated`.
   */
  async consumeDomainEvent(
    routingKey: string,
    eventId: string,
    payload: Record<string, unknown>,
    trace: TraceContext,
  ): Promise<Record<string, unknown>> {
    const normalizedKey = routingKey.trim().toLowerCase();

    if (normalizedKey === EVENT_NAMES.PAYMENT_SUCCEEDED) {
      return this.orderRmaService.handlePaymentSucceededEvent(
        {
          ...payload,
          eventId:
            typeof payload.eventId === 'string' && payload.eventId.trim().length > 0
              ? payload.eventId
              : eventId,
        },
        trace,
      );
    }

    if (
      normalizedKey === EVENT_NAMES.PAYMENT_LATE_SUCCEEDED ||
      normalizedKey === EVENT_NAMES.PAYMENT_LATE_DETECTED
    ) {
      return this.orderRmaService.handlePaymentSucceededEvent(
        {
          ...payload,
          eventId:
            typeof payload.eventId === 'string' && payload.eventId.trim().length > 0
              ? payload.eventId
              : eventId,
          simulateLate: true,
        },
        trace,
      );
    }

    if (normalizedKey === EVENT_NAMES.SHIPPING_STATUS_UPDATED) {
      return this.orderRmaService.handleShippingStatusUpdatedEvent(eventId, payload, trace);
    }

    return { ignored: true, routingKey, eventId };
  }
}
