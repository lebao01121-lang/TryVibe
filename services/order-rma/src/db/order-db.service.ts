import * as fs from 'node:fs';
import * as path from 'node:path';
import { Inject, Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import {
  createIsolatedPgClient,
  ensureOutboxAndProcessedEventsSchema,
  type AtelierDbClient,
  type AtelierDbExecutor,
  type AtelierDbMode,
  type AtelierQueryResult,
} from '@atelier/db-client';
import { createLogger } from '@atelier/observability';
import { ORDER_CONFIG_TOKEN, type OrderRmaConfig } from '../config/env';

@Injectable()
export class OrderDbService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = createLogger('@atelier/order-rma:db');
  private client: AtelierDbClient | null = null;
  private ready = false;

  constructor(@Inject(ORDER_CONFIG_TOKEN) private readonly config: OrderRmaConfig) {}

  async onModuleInit(): Promise<void> {
    this.client = await createIsolatedPgClient({
      databaseUrl: this.config.database.url,
      dbName: this.config.database.targetDatabase || 'order_db',
    });

    const schemaSql = this.loadSchemaSql();
    await this.client.exec(schemaSql);
    await this.ensureStage7OrderVatColumns(this.client);
    await this.ensureStageU1ExternalOrderColumns(this.client);
    await ensureOutboxAndProcessedEventsSchema(this.client);

    this.ready = true;

    this.logger.info(
      {
        mode: this.client.mode,
        dbName: this.client.dbName,
        ...(this.client.dataDir ? { dataDir: this.client.dataDir } : {}),
      },
      'Isolated order_db migrated cleanly (zero auto-seed)',
    );
  }

  async onModuleDestroy(): Promise<void> {
    this.ready = false;
    if (this.client) {
      await this.client.close();
      this.client = null;
    }
  }

  get mode(): AtelierDbMode | 'uninitialized' {
    return this.client?.mode ?? 'uninitialized';
  }

  isReady(): boolean {
    return this.ready && this.client !== null;
  }

  private getClient(): AtelierDbClient {
    if (!this.client) {
      throw new Error('OrderDbService is not initialized yet.');
    }
    return this.client;
  }

  async query<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<AtelierQueryResult<T>> {
    return this.getClient().query<T>(sql, params);
  }

  async exec(sql: string): Promise<void> {
    return this.getClient().exec(sql);
  }

  async transaction<T>(fn: (tx: AtelierDbExecutor) => Promise<T>): Promise<T> {
    return this.getClient().transaction(fn);
  }

  async ping(): Promise<boolean> {
    if (!this.client) {
      return false;
    }
    try {
      await this.client.query('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }

  private async ensureStage7OrderVatColumns(client: AtelierDbClient): Promise<void> {
    await client.exec(`
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS vat_invoice_requested BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS buyer_vat_info_jsonb JSONB NULL;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS vat_request_deadline_at TIMESTAMPTZ NULL;
    `);
  }

  private async ensureStageU1ExternalOrderColumns(client: AtelierDbClient): Promise<void> {
    await client.exec(`
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS external_order_sn VARCHAR(64) NULL;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS external_buyer_hash VARCHAR(64) NULL;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS external_metadata_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_channel_external_sn
        ON orders (order_channel, external_order_sn)
        WHERE external_order_sn IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_orders_external_order_sn_lookup
        ON orders (external_order_sn)
        WHERE external_order_sn IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_orders_upper_external_order_sn_lookup
        ON orders (UPPER(external_order_sn))
        WHERE external_order_sn IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_orders_external_buyer_hash_created
        ON orders (external_buyer_hash, created_at DESC)
        WHERE external_buyer_hash IS NOT NULL;
    `);
  }

  private loadSchemaSql(): string {
    const candidates = [
      path.resolve(__dirname, './schema.sql'),
      path.resolve(__dirname, '../../src/db/schema.sql'),
      path.resolve(process.cwd(), 'src/db/schema.sql'),
      path.resolve(process.cwd(), 'services/order-rma/src/db/schema.sql'),
    ];
    const found = candidates.find((candidate) => fs.existsSync(candidate));
    if (!found) {
      throw new Error(`Unable to locate order-rma schema.sql in: ${candidates.join(', ')}`);
    }
    return fs.readFileSync(found, 'utf8');
  }
}
