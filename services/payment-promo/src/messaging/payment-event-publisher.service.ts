import { Inject, Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import {
  createEventEnvelope,
  EVENT_NAMES,
  RABBITMQ_EXCHANGES,
  type PaymentLateDetectedPayload,
  type PaymentSucceededPayload,
} from '@atelier/contracts';
import { AmqpEventBusClient } from '@atelier/db-client';
import { createLogger } from '@atelier/observability';
import {
  PAYMENT_CONFIG_TOKEN,
  SERVICE_NAME,
  type PaymentPromoConfig,
} from '../config/env';

@Injectable()
export class PaymentEventPublisherService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = createLogger(SERVICE_NAME);
  private readonly bus: AmqpEventBusClient;

  constructor(@Inject(PAYMENT_CONFIG_TOKEN) private readonly config: PaymentPromoConfig) {
    this.bus = new AmqpEventBusClient({
      url: this.config.infra.rabbitmqUrl,
      exchange: RABBITMQ_EXCHANGES.DOMAIN_TOPIC,
      connectTimeoutMs: 750,
      reconnectCooldownMs: 5000,
      onError: (err, context) => {
        this.logger.warn(
          { context, err: err instanceof Error ? err.message : String(err) },
          'Non-fatal RabbitMQ event bus error in payment-promo',
        );
      },
    });
  }

  async onModuleInit(): Promise<void> {
    const connected = await this.bus.connect();
    if (!connected) {
      this.logger.warn(
        { exchange: RABBITMQ_EXCHANGES.DOMAIN_TOPIC },
        'RabbitMQ offline (local harness mode); payment domain events will skip broker gracefully',
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.bus.close();
  }

  isConnected(): boolean {
    return this.bus.isConnected();
  }

  async publishPaymentSucceeded(
    payload: PaymentSucceededPayload,
    correlationId: string,
    idempotencyKey?: string,
  ): Promise<boolean> {
    const envelope = createEventEnvelope<PaymentSucceededPayload>({
      eventName: EVENT_NAMES.PAYMENT_SUCCEEDED,
      producer: SERVICE_NAME,
      correlationId,
      idempotencyKey: idempotencyKey ?? `payment.succeeded:${payload.paymentId}`,
      payload,
    });
    return this.bus.publish(EVENT_NAMES.PAYMENT_SUCCEEDED, envelope, {
      messageId: envelope.eventId,
      correlationId,
    });
  }

  async publishPaymentLateDetected(
    payload: PaymentLateDetectedPayload,
    correlationId: string,
  ): Promise<boolean> {
    const envelope = createEventEnvelope<PaymentLateDetectedPayload>({
      eventName: EVENT_NAMES.PAYMENT_LATE_DETECTED,
      producer: SERVICE_NAME,
      correlationId,
      idempotencyKey: `payment.late.detected:${payload.paymentId}`,
      payload,
    });
    return this.bus.publish(EVENT_NAMES.PAYMENT_LATE_DETECTED, envelope, {
      messageId: envelope.eventId,
      correlationId,
    });
  }
}
