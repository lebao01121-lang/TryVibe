import { Inject, Injectable, OnApplicationShutdown, OnModuleDestroy } from '@nestjs/common';
import { RABBITMQ_EXCHANGES } from '@atelier/contracts';
import { AmqpEventBusClient } from '@atelier/db-client';
import { createLogger } from '@atelier/observability';
import { INVENTORY_CONFIG_TOKEN, type InventoryConfig } from '../config/env';

@Injectable()
export class InventoryRabbitMqService implements OnModuleDestroy, OnApplicationShutdown {
  private readonly logger = createLogger('@atelier/inventory:rabbitmq');
  private readonly bus: AmqpEventBusClient;
  private outboxWakeupHook: (() => void) | null = null;

  constructor(@Inject(INVENTORY_CONFIG_TOKEN) private readonly config: InventoryConfig) {
    this.bus = new AmqpEventBusClient({
      url: this.config.rabbitmq.configured ? this.config.rabbitmq.url : '',
      exchange: RABBITMQ_EXCHANGES.DOMAIN_TOPIC,
      connectTimeoutMs: 1500,
      reconnectCooldownMs: 15_000,
      onError: (err, context) => {
        this.logger.warn({ err, context }, 'InventoryRabbitMqService AMQP warning');
      },
    });
  }

  registerOutboxWakeup(hook: (() => void) | null): void {
    this.outboxWakeupHook = hook;
  }

  notifyOutboxNewEvent(): void {
    this.outboxWakeupHook?.();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.onModuleDestroy();
  }

  async onModuleDestroy(): Promise<void> {
    await this.bus.close();
  }

  isConnected(): boolean {
    return this.bus.isConnected();
  }

  async publishDomainEvent(routingKey: string, envelope: Record<string, unknown>): Promise<boolean> {
    return this.bus.publish(routingKey, envelope);
  }
}
