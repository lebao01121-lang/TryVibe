import { Inject, Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import {
  createEventEnvelope,
  EVENT_NAMES,
  RABBITMQ_EXCHANGES,
  type MediaAssetProcessedPayload,
} from '@atelier/contracts';
import {
  AmqpEventBusClient,
  createAmqpEventBusClient,
} from '@atelier/db-client';
import { createLogger } from '@atelier/observability';
import {
  MEDIA_CONFIG_TOKEN,
  SERVICE_NAME,
  type MediaPipelineConfig,
} from '../config/env';

@Injectable()
export class MediaEventPublisherService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = createLogger(SERVICE_NAME);
  private readonly amqp: AmqpEventBusClient;

  constructor(@Inject(MEDIA_CONFIG_TOKEN) private readonly config: MediaPipelineConfig) {
    this.amqp = createAmqpEventBusClient({
      url: this.config.infra.rabbitmqUrl,
      exchange: RABBITMQ_EXCHANGES.DOMAIN_TOPIC,
      connectTimeoutMs: 750,
      onError: (err, context) => {
        this.logger.warn(
          { context, err: err instanceof Error ? err.message : String(err) },
          'RabbitMQ event bus warning in media-pipeline (non-fatal)',
        );
      },
    });
  }

  async onModuleInit(): Promise<void> {
    await this.amqp.connect();
  }

  async onModuleDestroy(): Promise<void> {
    await this.amqp.close();
  }

  isConnected(): boolean {
    return this.amqp.isConnected();
  }

  async publishMediaAssetProcessed(
    payload: MediaAssetProcessedPayload,
    correlationId: string,
  ): Promise<boolean> {
    const envelope = createEventEnvelope<MediaAssetProcessedPayload>({
      eventName: EVENT_NAMES.MEDIA_ASSET_PROCESSED,
      producer: SERVICE_NAME,
      correlationId,
      idempotencyKey: `media.asset.processed:${payload.assetId}`,
      payload,
    });

    const published = await this.amqp.publish(
      EVENT_NAMES.MEDIA_ASSET_PROCESSED,
      envelope,
      {
        exchange: RABBITMQ_EXCHANGES.DOMAIN_TOPIC,
        messageId: envelope.eventId,
        correlationId,
        persistent: true,
      },
    );
    if (!published) {
      this.logger.warn(
        {
          eventId: envelope.eventId,
          eventName: envelope.eventName,
          assetId: payload.assetId,
          correlationId,
        },
        'RabbitMQ unavailable — skipped publishing media.asset.processed event',
      );
      return false;
    }

    this.logger.info(
      {
        eventId: envelope.eventId,
        assetId: payload.assetId,
        bucket: payload.bucket,
        correlationId,
      },
      'Published media.asset.processed domain event',
    );
    return true;
  }
}
