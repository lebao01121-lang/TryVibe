import {
  Inject,
  Injectable,
  OnApplicationShutdown,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import {
  asRecord,
  EVENT_NAMES,
  InventoryStockAvailabilityChangedPayloadSchema,
  InventoryWacUpdatedPayloadSchema,
  isValidUuid,
  RABBITMQ_DLQ_QUEUES,
  RABBITMQ_EXCHANGES,
  StockStatusSummary,
} from '@atelier/contracts';
import {
  AmqpEventBusClient,
  consumeEventIdempotently,
  OutboxRelayRunner,
  type AmqpReceivedEvent,
  type LocalHttpOutboxRelayOptions,
} from '@atelier/db-client';
import { createLogger } from '@atelier/observability';
import {
  CATALOG_CONFIG_TOKEN,
  SERVICE_NAME,
  type CatalogLookbookConfig,
} from '../config/env';
import { CatalogDbService } from '../db/catalog-db.service';
import { CatalogService } from './catalog.service';

export const CATALOG_WAC_CONSUMER_GROUP = 'catalog-lookbook.wac-sync' as const;
export const CATALOG_WAC_QUEUE_NAME = 'catalog-lookbook.wac.sync' as const;

function unwrapPayload(raw: unknown): Record<string, unknown> {
  const initial = asRecord(raw);
  if (!initial) {
    return {};
  }
  let current = initial;
  for (let depth = 0; depth < 3; depth += 1) {
    const nested = current.payload;
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      current = nested as Record<string, unknown>;
    } else {
      break;
    }
  }
  return current;
}

export interface CatalogWacSyncResult {
  processed: boolean;
  duplicate: boolean;
  updatedCount: number;
  skuId: string;
  weightedAvgCostVnd: number;
}

export interface CatalogStockAvailabilitySyncResult {
  processed: boolean;
  duplicate: boolean;
  updatedCount: number;
  skuId: string;
  inStock: boolean;
}

@Injectable()
export class CatalogWacSyncConsumer
  implements OnModuleInit, OnModuleDestroy, OnApplicationShutdown
{
  private readonly logger = createLogger(`${SERVICE_NAME}:wac-sync`);
  private amqpClient: AmqpEventBusClient | null = null;
  private relayRunner: OutboxRelayRunner | null = null;
  private shutDown = false;

  constructor(
    @Inject(CATALOG_CONFIG_TOKEN)
    private readonly config: CatalogLookbookConfig,
    private readonly dbService: CatalogDbService,
    @Optional()
    private readonly catalogService?: CatalogService,
  ) {}

  /**
   * Builds P0-02 Local HTTP Outbox Relay routes so `catalog.variants.created` (and
   * `catalog.price.dropped`) are delivered cleanly in `LOCAL_DEV_HARNESS` when AMQP :5672 is offline.
   */
  public buildLocalHttpRelayOptions(): LocalHttpOutboxRelayOptions {
    const inventoryUrl = (
      this.config.infra.inventoryServiceUrl ||
      process.env.INVENTORY_SERVICE_URL?.trim() ||
      'http://127.0.0.1:4004'
    ).replace(/\/+$/, '');
    const notifyUrl = (
      this.config.infra.notifyReviewServiceUrl ||
      process.env.NOTIFY_REVIEW_SERVICE_URL?.trim() ||
      'http://127.0.0.1:4008'
    ).replace(/\/+$/, '');

    const routes: Record<string, string> = {};
    if (inventoryUrl) {
      routes[EVENT_NAMES.CATALOG_VARIANTS_CREATED] = `${inventoryUrl}/internal/events/outbox`;
    }
    if (notifyUrl) {
      routes[EVENT_NAMES.CATALOG_PRICE_DROPPED] = `${notifyUrl}/internal/events/outbox`;
    }

    return {
      enabled: true,
      routes,
      internalServiceSecret: this.config.infra.internalServiceSecret,
      timeoutMs: 5_000,
    };
  }

  async onModuleInit(): Promise<void> {
    if (this.config.nodeEnv === 'test') {
      return;
    }

    const db = await this.dbService.getClient();
    const amqpUrl = this.config.infra.rabbitmqConfigured
      ? (process.env.RABBITMQ_URL?.trim() || '')
      : '';

    if (amqpUrl) {
      this.amqpClient = new AmqpEventBusClient({
        url: amqpUrl,
        exchange: RABBITMQ_EXCHANGES.EVENTS_TOPIC,
        onError: (err, context) => {
          this.logger.warn({ err, context }, 'Catalog AMQP event bus warning');
        },
      });
    }

    const localHttpRelay = this.buildLocalHttpRelayOptions();
    this.relayRunner = new OutboxRelayRunner({
      db,
      amqpClient: this.amqpClient,
      exchange: RABBITMQ_EXCHANGES.EVENTS_TOPIC,
      pollIntervalMs: 2000,
      batchSize: 25,
      localHttpRelay,
      onError: (err, context) => {
        this.logger.warn({ err, context }, 'Catalog OutboxRelayRunner warning');
      },
    });
    this.relayRunner.start();

    if (!this.amqpClient) {
      return;
    }

    await this.amqpClient
      .subscribe({
        queueName: CATALOG_WAC_QUEUE_NAME,
        routingKeys: [
          EVENT_NAMES.INVENTORY_WAC_UPDATED,
          EVENT_NAMES.INVENTORY_STOCK_AVAILABILITY_CHANGED,
        ],
        exchange: RABBITMQ_EXCHANGES.EVENTS_TOPIC,
        dlqQueue: RABBITMQ_DLQ_QUEUES.ORDER_SAGA,
        prefetch: 10,
        onMessage: async (msg: AmqpReceivedEvent) => {
          if (msg.routingKey === EVENT_NAMES.INVENTORY_STOCK_AVAILABILITY_CHANGED) {
            await this.handleStockAvailabilityChanged({
              eventId: msg.eventId,
              payload: msg.payload,
            });
            return;
          }
          await this.handleInventoryWacUpdated({
            eventId: msg.eventId,
            payload: msg.payload,
          });
        },
      })
      .catch((err) => {
        this.logger.warn(
          { err },
          'Catalog RabbitMQ inventory.wac.updated subscribe skipped (broker offline)',
        );
      });
  }

  async onModuleDestroy(): Promise<void> {
    await this.shutdown();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.shutdown();
  }

  async shutdown(): Promise<void> {
    if (this.shutDown) {
      return;
    }
    this.shutDown = true;

    if (this.relayRunner) {
      const runner = this.relayRunner;
      this.relayRunner = null;
      await runner.stop();
    }

    if (this.amqpClient) {
      const client = this.amqpClient;
      this.amqpClient = null;
      await client.close();
    }
  }

  /**
   * Idempotently consumes `inventory.wac.updated` and updates `catalog_db.skus.cost_price_vnd`
   * inside a single PostgreSQL transaction protected by `processed_events(consumer_group, event_id)`.
   */
  async handleInventoryWacUpdated(event: {
    eventId: string;
    payload: unknown;
  }): Promise<CatalogWacSyncResult> {
    const parsed = InventoryWacUpdatedPayloadSchema.parse(
      unwrapPayload(event.payload),
    );
    const db = await this.dbService.getClient();

    const outcome = await consumeEventIdempotently(
      db,
      CATALOG_WAC_CONSUMER_GROUP,
      event.eventId,
      async (tx) => {
        let updatedCount = 0;

        if (isValidUuid(parsed.skuId)) {
          const res = await tx.query<{ id: string }>(
            `UPDATE skus
             SET cost_price_vnd = $1
             WHERE id = $2::uuid
             RETURNING id`,
            [parsed.weightedAvgCostVnd, parsed.skuId],
          );
          updatedCount = res.rows.length;
        }

        if (updatedCount === 0 && parsed.skuCode && parsed.skuCode.trim()) {
          const res = await tx.query<{ id: string }>(
            `UPDATE skus
             SET cost_price_vnd = $1
             WHERE UPPER(sku_code) = UPPER($2)
             RETURNING id`,
            [parsed.weightedAvgCostVnd, parsed.skuCode.trim()],
          );
          updatedCount = res.rows.length;
        }

        return updatedCount;
      },
    );

    return {
      processed: outcome.processed,
      duplicate: outcome.duplicate,
      updatedCount: outcome.result ?? 0,
      skuId: parsed.skuId,
      weightedAvgCostVnd: parsed.weightedAvgCostVnd,
    };
  }

  /**
   * Idempotently consumes `inventory.stock.availability_changed` (0 <-> >0 transition)
   * and updates `catalog_db.skus.in_stock` plus parent `products.stock_status_summary`.
   */
  async handleStockAvailabilityChanged(event: {
    eventId: string;
    payload: unknown;
  }): Promise<CatalogStockAvailabilitySyncResult> {
    const parsed = InventoryStockAvailabilityChangedPayloadSchema.parse(
      unwrapPayload(event.payload),
    );
    const db = await this.dbService.getClient();

    const outcome = await consumeEventIdempotently(
      db,
      CATALOG_WAC_CONSUMER_GROUP,
      event.eventId,
      async (tx) => {
        let updatedSkuRows: Array<{ id: string; variant_id: string }> = [];

        if (isValidUuid(parsed.skuId)) {
          const res = await tx.query<{ id: string; variant_id: string }>(
            `UPDATE skus
             SET in_stock = $1
             WHERE id = $2::uuid
             RETURNING id, variant_id`,
            [parsed.inStock, parsed.skuId],
          );
          updatedSkuRows = res.rows;
        }

        if (updatedSkuRows.length === 0 && parsed.skuCode && parsed.skuCode.trim()) {
          const res = await tx.query<{ id: string; variant_id: string }>(
            `UPDATE skus
             SET in_stock = $1
             WHERE UPPER(sku_code) = UPPER($2)
             RETURNING id, variant_id`,
            [parsed.inStock, parsed.skuCode.trim()],
          );
          updatedSkuRows = res.rows;
        }

        let affectedProductId: string | null = null;
        if (updatedSkuRows.length > 0) {
          const variantId = updatedSkuRows[0].variant_id;
          const prodRes = await tx.query<{ product_id: string }>(
            'SELECT product_id FROM product_variants WHERE id = $1::uuid LIMIT 1',
            [variantId],
          );
          const productId = prodRes.rows[0]?.product_id;
          if (productId) {
            affectedProductId = productId;
            const anyInStockRes = await tx.query<{ any_in_stock: boolean }>(
              `SELECT EXISTS(
                 SELECT 1
                 FROM skus s
                 JOIN product_variants pv ON pv.id = s.variant_id
                 WHERE pv.product_id = $1::uuid AND s.in_stock = TRUE
               ) AS any_in_stock`,
              [productId],
            );
            const nextSummary = anyInStockRes.rows[0]?.any_in_stock
              ? StockStatusSummary.IN_STOCK
              : StockStatusSummary.OUT_OF_STOCK;
            await tx.query(
              `UPDATE products
               SET stock_status_summary = $2, updated_at = NOW()
               WHERE id = $1::uuid`,
              [productId, nextSummary],
            );
          }
        }

        return { updatedCount: updatedSkuRows.length, productId: affectedProductId };
      },
    );

    if (
      outcome.processed &&
      outcome.result?.productId &&
      this.catalogService
    ) {
      await this.catalogService
        .handleInventoryChanged({
          items: [{ productId: outcome.result.productId }],
        })
        .catch((err) => {
          this.logger.warn(
            { err, productId: outcome.result?.productId },
            'Best-effort Meilisearch refresh after stock availability event failed',
          );
        });
    }

    return {
      processed: outcome.processed,
      duplicate: outcome.duplicate,
      updatedCount: outcome.result?.updatedCount ?? 0,
      skuId: parsed.skuId,
      inStock: parsed.inStock,
    };
  }
}
