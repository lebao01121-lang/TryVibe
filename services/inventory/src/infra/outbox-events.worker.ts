import * as crypto from 'node:crypto';
import {
  Inject,
  Injectable,
  OnApplicationShutdown,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import {
  CatalogVariantsCreatedPayloadSchema,
  ErrorCode,
  EVENT_NAMES,
  InventoryLedgerReason,
  OrderCancelledPayloadSchema,
  OrderShippedPayloadSchema,
  RABBITMQ_DLQ_QUEUES,
  RABBITMQ_EXCHANGES,
  RmaQcCompletedPayloadSchema,
} from '@atelier/contracts';
import {
  AmqpEventBusClient,
  consumeEventIdempotently,
  OutboxRelayRunner,
  type AmqpReceivedEvent,
  type LocalHttpOutboxRelayOptions,
  type OutboxFlushResult,
} from '@atelier/db-client';
import { createLogger } from '@atelier/observability';
import { ApiDomainException } from '../common/api-exception';
import { INVENTORY_CONFIG_TOKEN, type InventoryConfig } from '../config/env';
import { unwrapDomainEventPayload } from '../services/inventory-accounting.util';
import { InventoryService } from '../services/inventory.service';
import { InventoryDatabaseService } from './database.service';
import { InventoryRabbitMqService } from './rabbitmq.service';

export const INVENTORY_CONSUMER_GROUP = 'inventory.stage5-consumer' as const;
export const INVENTORY_EVENTS_QUEUE = 'inventory.stage5.events' as const;

export interface InventoryDomainEventInput {
  eventId: string;
  routingKey: string;
  payload: unknown;
  correlationId?: string;
  traceparent?: string;
}

export interface InventoryDomainEventOutcome {
  processed: boolean;
  duplicate: boolean;
  ignored?: boolean;
  routingKey: string;
}

@Injectable()
export class InventoryOutboxEventsWorker
  implements OnModuleInit, OnModuleDestroy, OnApplicationShutdown
{
  private readonly logger = createLogger('@atelier/inventory:outbox-worker');
  private amqpClient: AmqpEventBusClient | null = null;
  private relayRunner: OutboxRelayRunner | null = null;
  private shutDown = false;

  constructor(
    @Inject(INVENTORY_CONFIG_TOKEN) private readonly config: InventoryConfig,
    private readonly db: InventoryDatabaseService,
    private readonly inventoryService: InventoryService,
    private readonly rabbitmq?: InventoryRabbitMqService,
  ) {}

  async onModuleInit(): Promise<void> {
    if (this.config.nodeEnv === 'test') {
      return;
    }

    const amqpUrl = this.config.rabbitmq.configured ? this.config.rabbitmq.url : '';
    this.amqpClient = new AmqpEventBusClient({
      url: amqpUrl,
      exchange: RABBITMQ_EXCHANGES.EVENTS_TOPIC,
      onError: (err, context) => {
        this.logger.warn({ err, context }, 'Inventory AMQP event bus warning');
      },
    });

    this.relayRunner = new OutboxRelayRunner({
      db: this.db,
      amqpClient: this.amqpClient,
      exchange: RABBITMQ_EXCHANGES.EVENTS_TOPIC,
      pollIntervalMs: 1500,
      batchSize: 25,
      localHttpRelay: this.buildLocalHttpRelayOptions(),
      onError: (err, context) => {
        this.logger.warn({ err, context }, 'Inventory OutboxRelayRunner warning');
      },
    });

    if (this.config.rabbitmq.configured || this.relayRunner.hasLocalHttpRelay()) {
      this.relayRunner.start();
      this.rabbitmq?.registerOutboxWakeup(() => {
        this.relayRunner?.notifyNewEvent();
      });
    }

    if (this.config.rabbitmq.configured) {
      await this.amqpClient
        .subscribe({
          queueName: INVENTORY_EVENTS_QUEUE,
          routingKeys: [
            EVENT_NAMES.CATALOG_VARIANTS_CREATED,
            EVENT_NAMES.ORDER_SHIPPED,
            EVENT_NAMES.ORDER_CANCELLED,
            EVENT_NAMES.RMA_QC_COMPLETED,
          ],
          exchange: RABBITMQ_EXCHANGES.EVENTS_TOPIC,
          dlqQueue: RABBITMQ_DLQ_QUEUES.ORDER_SAGA,
          prefetch: 10,
          onMessage: async (msg: AmqpReceivedEvent) => {
            await this.handleDomainEvent({
              eventId: msg.eventId,
              routingKey: msg.routingKey,
              payload: msg.payload,
              correlationId: msg.correlationId,
              traceparent: msg.traceparent,
            });
          },
        })
        .catch((err) => {
          this.logger.warn({ err }, 'Inventory RabbitMQ subscribe skipped (broker offline)');
        });
    }
  }

  public buildLocalHttpRelayOptions(
    overrides?: Partial<LocalHttpOutboxRelayOptions>,
  ): LocalHttpOutboxRelayOptions {
    const catalogBase = (
      this.config.catalogServiceUrl?.trim() || 'http://127.0.0.1:4002'
    ).replace(/\/+$/, '');
    const notifyBase = (
      this.config.notifyReviewServiceUrl?.trim() || 'http://127.0.0.1:4008'
    ).replace(/\/+$/, '');
    const catalogOutboxUrl = `${catalogBase}/internal/events/outbox`;
    const notifyOutboxUrl = `${notifyBase}/internal/events/outbox`;

    return {
      enabled: true,
      routes: {
        [EVENT_NAMES.INVENTORY_WAC_UPDATED]: catalogOutboxUrl,
        [EVENT_NAMES.INVENTORY_STOCK_REPLENISHED]: [catalogOutboxUrl, notifyOutboxUrl],
        'inventory.stock.*': [catalogOutboxUrl, notifyOutboxUrl],
        'inventory.availability.*': catalogOutboxUrl,
      },
      internalServiceSecret: this.config.internalServiceSecret,
      ...overrides,
    };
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
    this.rabbitmq?.registerOutboxWakeup(null);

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

  async flushOutboxOnce(
    localHttpRelayOverrides?: Partial<LocalHttpOutboxRelayOptions>,
  ): Promise<OutboxFlushResult> {
    if (localHttpRelayOverrides) {
      const runner = new OutboxRelayRunner({
        db: this.db,
        exchange: RABBITMQ_EXCHANGES.EVENTS_TOPIC,
        localHttpRelay: this.buildLocalHttpRelayOptions(localHttpRelayOverrides),
      });
      return runner.flushOnce();
    }
    if (!this.relayRunner) {
      return { claimed: 0, published: 0, retried: 0, deadLettered: 0 };
    }
    return this.relayRunner.flushOnce();
  }

  /**
   * Idempotently processes inbound Stage 5 domain events (`order.shipped`, `order.cancelled`,
   * `rma.qc_completed`) inside a single PostgreSQL transaction using `processed_events`.
   */
  async handleDomainEvent(
    event: InventoryDomainEventInput,
  ): Promise<InventoryDomainEventOutcome> {
    const routingKey = event.routingKey.trim();
    const correlationId = event.correlationId?.trim() || crypto.randomUUID();
    const rawPayload = unwrapDomainEventPayload(event.payload);

    if (routingKey === EVENT_NAMES.CATALOG_VARIANTS_CREATED) {
      const parsed = CatalogVariantsCreatedPayloadSchema.parse(rawPayload);
      const outcome = await consumeEventIdempotently(
        this.db,
        INVENTORY_CONSUMER_GROUP,
        event.eventId,
        async (tx) => {
          const whRes = await tx.query<{ id: string }>(
            'SELECT id FROM warehouses ORDER BY code ASC',
          );
          const warehouseIds = whRes.rows.map((r) => r.id);
          if (warehouseIds.length === 0) {
            return;
          }

          const allSkus = parsed.variants.flatMap((v) => v.skus);
          // Lock/insert strictly sorted by normalized ASCII skuId ASC to preserve deadlock-free ordering invariant
          const sortedSkus = [...allSkus].sort((a, b) => {
            const al = a.skuId.toLowerCase();
            const bl = b.skuId.toLowerCase();
            return al < bl ? -1 : al > bl ? 1 : a.skuId < b.skuId ? -1 : a.skuId > b.skuId ? 1 : 0;
          });

          for (const sku of sortedSkus) {
            for (const warehouseId of warehouseIds) {
              await tx.query(
                `INSERT INTO stock_levels (
                   sku_id, warehouse_id, product_id, sku_code, available_qty, reserved_qty,
                   committed_qty, damaged_qty, in_transit_qty, updated_at
                 )
                 VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 0, 0, 0, 0, 0, NOW())
                 ON CONFLICT (sku_id, warehouse_id) DO NOTHING`,
                [sku.skuId, warehouseId, parsed.productId, sku.skuCode],
              );
            }
          }
        },
      );
      return {
        processed: outcome.processed,
        duplicate: outcome.duplicate,
        routingKey,
      };
    }

    if (routingKey === EVENT_NAMES.ORDER_SHIPPED) {
      const parsed = OrderShippedPayloadSchema.parse(rawPayload);
      const outcome = await consumeEventIdempotently(
        this.db,
        INVENTORY_CONSUMER_GROUP,
        event.eventId,
        async (tx) => {
          await this.inventoryService.outboundShip(
            {
              orderId: parsed.orderId,
              orderCode: parsed.orderCode,
              shipmentId: parsed.shipmentId,
              warehouseId: parsed.warehouseId,
              warehouseCode: parsed.warehouseCode,
              idempotencyKey: parsed.idempotencyKey,
              actorId: parsed.actorId,
              items: parsed.items.map((item) => ({
                skuId: item.skuId,
                qty: item.qty,
                orderItemId: item.orderItemId,
                warehouseId: item.warehouseId,
                warehouseCode: item.warehouseCode,
              })),
            },
            { correlationId, traceparent: event.traceparent },
            tx,
          );
        },
      );
      return {
        processed: outcome.processed,
        duplicate: outcome.duplicate,
        routingKey,
      };
    }

    if (routingKey === EVENT_NAMES.ORDER_CANCELLED) {
      const parsed = OrderCancelledPayloadSchema.parse(rawPayload);
      const restoredSkuIds: string[] = [];

      const outcome = await consumeEventIdempotently(
        this.db,
        INVENTORY_CONSUMER_GROUP,
        event.eventId,
        async (tx) => {
          const targetRef = parsed.reservationId ?? parsed.orderId;
          try {
            const released = await this.inventoryService.releaseReservation(
              targetRef,
              {
                referenceId: parsed.orderId,
                ...(parsed.reservationId ? { reservationId: parsed.reservationId } : {}),
                reason: InventoryLedgerReason.CANCEL_RELEASE,
              },
              correlationId,
              tx,
            );
            for (const item of released.items) {
              restoredSkuIds.push(item.skuId);
            }
          } catch (error: unknown) {
            if (
              error instanceof ApiDomainException &&
              error.code === ErrorCode.RESERVATION_NOT_FOUND
            ) {
              return;
            }
            throw error;
          }
        },
      );

      if (outcome.processed && restoredSkuIds.length > 0) {
        await this.inventoryService.resyncSkuRedisCounters([...new Set(restoredSkuIds)]);
      }

      return {
        processed: outcome.processed,
        duplicate: outcome.duplicate,
        routingKey,
      };
    }

    if (routingKey === EVENT_NAMES.RMA_QC_COMPLETED) {
      const parsed = RmaQcCompletedPayloadSchema.parse(rawPayload);
      const outcome = await consumeEventIdempotently(
        this.db,
        INVENTORY_CONSUMER_GROUP,
        event.eventId,
        async (tx) => {
          await this.inventoryService.rmaRestock(
            {
              rmaId: parsed.rmaId,
              orderId: parsed.orderId,
              skuId: parsed.skuId,
              qty: parsed.qty,
              restockable: parsed.restockable,
              warehouseId: parsed.warehouseId,
              warehouseCode: parsed.warehouseCode,
              unitCostSnapshotVnd: parsed.unitCostSnapshotVnd,
              supplierBatchCode: parsed.supplierBatchCode ?? undefined,
              referenceId: parsed.rmaId,
              actorId: parsed.inspectorId,
              note: parsed.note,
              ...(typeof rawPayload.orderItemId === 'string' && rawPayload.orderItemId.trim()
                ? { orderItemId: rawPayload.orderItemId.trim() }
                : {}),
            },
            correlationId,
            event.traceparent,
            tx,
          );
        },
      );

      if (outcome.processed && parsed.restockable) {
        await this.inventoryService.resyncSkuRedisCounters([parsed.skuId]);
      }

      return {
        processed: outcome.processed,
        duplicate: outcome.duplicate,
        routingKey,
      };
    }

    return {
      processed: false,
      duplicate: false,
      ignored: true,
      routingKey,
    };
  }
}
