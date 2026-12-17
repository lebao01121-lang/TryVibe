import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EVENT_NAMES } from '@atelier/contracts';
import { createIsolatedPgClient, type AtelierDbClient } from '@atelier/db-client';
import type { CatalogLookbookConfig } from '../config/env';
import type { CatalogDbService } from '../db/catalog-db.service';
import {
  CATALOG_WAC_CONSUMER_GROUP,
  CatalogWacSyncConsumer,
} from './catalog-wac-sync.consumer';

describe('CatalogWacSyncConsumer — Idempotent inventory.wac.updated Sync to catalog_db.skus', () => {
  const openClients: Array<{ client: AtelierDbClient; dataDir: string }> = [];

  afterEach(async () => {
    while (openClients.length > 0) {
      const entry = openClients.pop()!;
      await entry.client.close();
      fs.rmSync(entry.dataDir, { recursive: true, force: true });
    }
  });

  it('syncs catalog_db.skus.cost_price_vnd from inventory.wac.updated and suppresses duplicate eventId via processed_events', async () => {
    const uniqueDbName = `catalog_wac_test_${crypto.randomBytes(4).toString('hex')}`;
    const tempBase =
      process.env.TEMP || path.resolve(__dirname, '../../../../.project-data/tmp');

    const db = await createIsolatedPgClient({
      databaseUrl: `postgresql://svc_catalog:test@127.0.0.1:5432/${uniqueDbName}`,
      dbName: uniqueDbName,
      forcePglite: true,
      dataDirRoot: tempBase,
    });
    const dataDir = db.dataDir ?? path.join(tempBase, uniqueDbName);
    openClients.push({ client: db, dataDir });

    const schemaSql = fs.readFileSync(
      path.resolve(__dirname, '../db/schema.sql'),
      'utf8',
    );
    await db.exec(schemaSql);

    const catId = crypto.randomUUID();
    const prodId = crypto.randomUUID();
    const varId = crypto.randomUUID();
    const skuId = crypto.randomUUID();

    await db.query(
      `INSERT INTO categories (id, slug, name) VALUES ($1, 'ao-blazer', 'Áo Blazer')`,
      [catId],
    );
    await db.query(
      `INSERT INTO products (id, category_id, slug, name, description, fabric_composition)
       VALUES ($1, $2, 'blazer-wac-test', 'Blazer WAC Test', 'Mô tả', '100% Linen')`,
      [prodId, catId],
    );
    await db.query(
      `INSERT INTO product_variants (id, product_id, color_name, color_hex)
       VALUES ($1, $2, 'Kem Ngà', '#F5EFE6')`,
      [varId, prodId],
    );
    await db.query(
      `INSERT INTO skus (id, variant_id, sku_code, size_code, base_price_vnd, cost_price_vnd)
       VALUES ($1, $2, 'AT-WAC-TEST-M', 'M', 3250000, 500000)`,
      [skuId, varId],
    );

    const mockDbService = {
      getClient: async () => db,
    } as unknown as CatalogDbService;

    const mockConfig = {
      nodeEnv: 'test',
      infra: { rabbitmqConfigured: false },
    } as unknown as CatalogLookbookConfig;

    const consumer = new CatalogWacSyncConsumer(mockConfig, mockDbService);

    const eventId = crypto.randomUUID();
    const first = await consumer.handleInventoryWacUpdated({
      eventId,
      payload: {
        eventId,
        eventName: EVENT_NAMES.INVENTORY_WAC_UPDATED,
        payload: {
          skuId,
          skuCode: 'AT-WAC-TEST-M',
          previousWacVnd: 500_000,
          weightedAvgCostVnd: 565_000,
          onHandQty: 20,
          totalInventoryValueVnd: 11_300_000,
          lastGrnUnitCostVnd: 565_000,
          updatedAt: new Date().toISOString(),
        },
      },
    });

    expect(first.processed).toBe(true);
    expect(first.duplicate).toBe(false);
    expect(first.updatedCount).toBe(1);

    const skuAfterFirst = await db.query<{ cost_price_vnd: number | string }>(
      'SELECT cost_price_vnd FROM skus WHERE id = $1',
      [skuId],
    );
    expect(Number(skuAfterFirst.rows[0]?.cost_price_vnd)).toBe(565_000);

    // Duplicate delivery of the EXACT SAME eventId (even with stale cost) MUST be suppressed!
    const dup = await consumer.handleInventoryWacUpdated({
      eventId,
      payload: {
        skuId,
        skuCode: 'AT-WAC-TEST-M',
        weightedAvgCostVnd: 999_999,
        onHandQty: 20,
        totalInventoryValueVnd: 19_999_980,
        updatedAt: new Date().toISOString(),
      },
    });
    expect(dup.processed).toBe(false);
    expect(dup.duplicate).toBe(true);

    const skuAfterDup = await db.query<{ cost_price_vnd: number | string }>(
      'SELECT cost_price_vnd FROM skus WHERE id = $1',
      [skuId],
    );
    expect(Number(skuAfterDup.rows[0]?.cost_price_vnd)).toBe(565_000);

    // Verify processed_events composite key recorded cleanly
    const procRes = await db.query<{ consumer_group: string; event_id: string }>(
      'SELECT consumer_group, event_id FROM processed_events WHERE consumer_group = $1 AND event_id = $2',
      [CATALOG_WAC_CONSUMER_GROUP, eventId],
    );
    expect(procRes.rows).toHaveLength(1);

    // A NEW eventId with updated WAC updates skus.cost_price_vnd cleanly
    const eventId2 = crypto.randomUUID();
    const second = await consumer.handleInventoryWacUpdated({
      eventId: eventId2,
      payload: {
        skuId,
        skuCode: 'AT-WAC-TEST-M',
        weightedAvgCostVnd: 590_000,
        onHandQty: 30,
        totalInventoryValueVnd: 17_700_000,
        updatedAt: new Date().toISOString(),
      },
    });
    expect(second.processed).toBe(true);
    const skuAfterSecond = await db.query<{ cost_price_vnd: number | string }>(
      'SELECT cost_price_vnd FROM skus WHERE id = $1',
      [skuId],
    );
    expect(Number(skuAfterSecond.rows[0]?.cost_price_vnd)).toBe(590_000);

    await consumer.shutdown();
  }, 90_000);
});
