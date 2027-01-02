import { Inject, Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import {
  createEventEnvelope,
  EVENT_NAMES,
  HTTP_HEADERS,
  RABBITMQ_EXCHANGES,
  type ProductFitStatsDto,
  type ReviewFitStatsAggregatedPayload,
} from '@atelier/contracts';
import { AmqpEventBusClient, isTcpReachable } from '@atelier/db-client';
import {
  createChildTraceparent,
  createLogger,
  TRACEPARENT_HEADER,
} from '@atelier/observability';
import {
  NOTIFY_CONFIG_TOKEN,
  SERVICE_NAME,
  type NotifyReviewConfig,
} from '../config/env';

@Injectable()
export class ReviewEventPublisherService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = createLogger(`${SERVICE_NAME}:events`);
  private readonly bus: AmqpEventBusClient;

  constructor(
    @Inject(NOTIFY_CONFIG_TOKEN)
    private readonly config: NotifyReviewConfig,
  ) {
    this.bus = new AmqpEventBusClient({
      url: this.config.infra.rabbitmqUrl,
      exchange: RABBITMQ_EXCHANGES.DOMAIN_TOPIC,
      connectTimeoutMs: 750,
      reconnectCooldownMs: 5000,
      onError: (err, context) => {
        this.logger.warn(
          { context, err: err instanceof Error ? err.message : String(err) },
          'RabbitMQ event bus warning in notify-review',
        );
      },
    });
  }

  async onModuleInit(): Promise<void> {
    const connected = await this.bus.connect();
    if (!connected) {
      this.logger.warn(
        { exchange: RABBITMQ_EXCHANGES.DOMAIN_TOPIC },
        'RabbitMQ is offline (local harness mode); review.fit_stats.aggregated publishing will skip gracefully',
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.bus.close();
  }

  public isConnected(): boolean {
    return this.bus.isConnected();
  }

  /**
   * Publishes `review.fit_stats.aggregated` on RabbitMQ (non-fatal if offline)
   * AND dispatches a non-blocking HTTP POST to `catalog-lookbook` so fit stats
   * stay synchronized even in local harness mode without RabbitMQ.
   */
  public dispatchFitStatsUpdated(
    fitStats: ProductFitStatsDto,
    correlationId: string,
    traceparent?: string,
  ): void {
    const childTraceparent = createChildTraceparent(traceparent);

    void this.publishToRabbitMq(fitStats, correlationId, childTraceparent).catch(
      (error: unknown) => {
        this.logger.warn(
          {
            productId: fitStats.productId,
            correlationId,
            traceparent: childTraceparent,
            err: error instanceof Error ? error.message : String(error),
          },
          'Non-fatal RabbitMQ dispatch error for review.fit_stats.aggregated',
        );
      },
    );

    void this.notifyCatalogService(fitStats, correlationId, childTraceparent).catch(
      (error: unknown) => {
        this.logger.warn(
          {
            productId: fitStats.productId,
            correlationId,
            traceparent: childTraceparent,
            err: error instanceof Error ? error.message : String(error),
          },
          'Non-fatal HTTP catalog sync error for fit-stats-updated',
        );
      },
    );
  }

  private async publishToRabbitMq(
    fitStats: ProductFitStatsDto,
    correlationId: string,
    traceparent: string,
  ): Promise<boolean> {
    const payload: ReviewFitStatsAggregatedPayload = {
      productId: fitStats.productId,
      totalVerifiedReviews: fitStats.totalReviews,
      averageRating: fitStats.averageRating,
      fitDistribution: {
        runsSmallPct: fitStats.runsSmallPct,
        trueToSizePct: fitStats.trueToSizePct,
        runsLargePct: fitStats.runsLargePct,
      },
      aggregatedAt: new Date().toISOString(),
    };

    const envelope = createEventEnvelope<ReviewFitStatsAggregatedPayload>({
      eventName: EVENT_NAMES.REVIEW_FIT_STATS_AGGREGATED,
      producer: SERVICE_NAME,
      correlationId,
      idempotencyKey: `review.fit_stats.aggregated:${fitStats.productId}:${fitStats.totalReviews}`,
      payload,
    });

    const published = await this.bus.publish(EVENT_NAMES.REVIEW_FIT_STATS_AGGREGATED, envelope, {
      messageId: envelope.eventId,
      correlationId,
      traceparent,
    });
    if (!published) {
      this.logger.warn(
        {
          eventId: envelope.eventId,
          productId: fitStats.productId,
          correlationId,
          traceparent,
        },
        'RabbitMQ unavailable — skipped publishing review.fit_stats.aggregated',
      );
      return false;
    }

    this.logger.info(
      {
        eventId: envelope.eventId,
        productId: fitStats.productId,
        totalReviews: fitStats.totalReviews,
        runsSmallPct: fitStats.runsSmallPct,
        correlationId,
        traceparent,
      },
      'Published review.fit_stats.aggregated domain event',
    );
    return true;
  }

  private async notifyCatalogService(
    fitStats: ProductFitStatsDto,
    correlationId: string,
    traceparent: string,
  ): Promise<boolean> {
    const endpoint = `${this.config.infra.catalogServiceUrl}/v1/catalog/internal/fit-stats-updated`;
    let host = '127.0.0.1';
    let port = 4002;
    try {
      const parsed = new URL(endpoint);
      host = parsed.hostname || '127.0.0.1';
      port = parsed.port ? Number.parseInt(parsed.port, 10) : 4002;
    } catch {
      // use defaults
    }
    const reachable = await isTcpReachable(host, port, 400);
    if (!reachable) {
      return false;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [HTTP_HEADERS.CORRELATION_ID]: correlationId,
          [TRACEPARENT_HEADER]: traceparent,
          'x-internal-secret': this.config.internalServiceSecret,
        },
        body: JSON.stringify({
          productId: fitStats.productId,
          fitStats,
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        this.logger.warn(
          {
            endpoint,
            status: response.status,
            productId: fitStats.productId,
            correlationId,
          },
          'Catalog internal fit-stats-updated returned non-2xx status (non-fatal)',
        );
        return false;
      }

      this.logger.info(
        {
          endpoint,
          productId: fitStats.productId,
          totalReviews: fitStats.totalReviews,
          runsSmallPct: fitStats.runsSmallPct,
          correlationId,
        },
        'Synced fit stats to catalog-lookbook internal endpoint',
      );
      return true;
    } catch (error: unknown) {
      this.logger.warn(
        {
          endpoint,
          productId: fitStats.productId,
          correlationId,
          err: error instanceof Error ? error.message : String(error),
        },
        'Non-fatal error calling catalog-lookbook fit-stats-updated',
      );
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}
