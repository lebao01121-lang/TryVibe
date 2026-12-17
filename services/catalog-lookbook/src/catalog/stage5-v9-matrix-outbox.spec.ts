import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  EVENT_NAMES,
  ProductStatus,
  SizeCode,
  StockStatusSummary,
} from '@atelier/contracts';
import { createIsolatedPgClient, type AtelierDbClient } from '@atelier/db-client';
import { loadCatalogLookbookConfig } from '../config/env';
import type { CatalogDbService } from '../db/catalog-db.service';
import type { MeilisearchService } from '../search/meilisearch.service';
import { CatalogWacSyncConsumer } from './catalog-wac-sync.consumer';
import { CatalogService } from './catalog.service';

describe('Stage 5 (v9.0) DoD #2 — Product Matrix DRAFT -> Outbox (catalog.variants.created) -> 3:4 Try-On Publish Guard & in_stock Sync', () => {
  let db: AtelierDbClient;
  let tmpDir: string;
  let catalogService: CatalogService;
  let consumer: CatalogWacSyncConsumer;
  let categoryId: string;
  const syncProductsSpy = vi.fn(async () => undefined);

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tryvibe-stage5-v9-catalog-'));
    db = await createIsolatedPgClient({
      databaseUrl: 'postgresql://127.0.0.1:5432/catalog_stage5_v9_test',
      dbName: 'catalog_stage5_v9_test',
      dataDirRoot: tmpDir,
      forcePglite: true,
    });

    const schemaSql = fs.readFileSync(
      path.resolve(__dirname, '../db/schema.sql'),
      'utf8',
    );
    await db.exec(schemaSql);

    categoryId = randomUUID();
    await db.query(
      `INSERT INTO categories (id, slug, name, description, sort_order)
       VALUES ($1, 'ao-so-mi', 'Áo Sơ Mi', 'Danh mục test Stage 5 v9', 1)`,
      [categoryId],
    );

    const dbServiceStub = {
      getClient: async () => db,
      query: db.query.bind(db),
      transaction: db.transaction.bind(db),
    } as unknown as CatalogDbService;

    const meiliStub = {
      syncProducts: syncProductsSpy,
      searchProducts: vi.fn(async () => ({ hits: [], totalHits: 0 })),
      isConnected: () => true,
    } as unknown as MeilisearchService;

    const cfg = {
      ...loadCatalogLookbookConfig(),
      nodeEnv: 'test',
    };

    catalogService = new CatalogService(cfg, dbServiceStub, meiliStub);
    consumer = new CatalogWacSyncConsumer(cfg, dbServiceStub);
  }, 90_000);

  afterAll(async () => {
    await db?.close();
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('creates product matrix atomically as DRAFT (in_stock=false) with catalog.variants.created Outbox event and rejects expired license', async () => {
    // 1. Expired license must be rejected cleanly
    await expect(
      catalogService.createAdminProduct({
        categoryId,
        name: 'Áo Bản Quyền Hết Hạn',
        description: 'Sản phẩm test bản quyền hết hạn',
        fabricComposition: '100% Cotton',
        licenseId: 'LIC-EXPIRED-01',
        licenseExpiresAt: '2020-01-01T00:00:00.000Z',
      }),
    ).rejects.toThrow(/hết hạn/i);

    // 2. Self-designed product (licenseId = null) with 2 Colors x 2 Sizes matrix -> DRAFT + in_stock=false + Outbox
    const created = await catalogService.createAdminProduct({
      categoryId,
      name: 'Áo Blazer Lụa Tự Thiết Kế v9',
      description: 'Thiết kế may sẵn cao cấp TryVibe Stage 5 v9',
      fabricComposition: '100% Lụa tơ tằm Bảo Lộc',
      allowTryon: true,
      licenseId: null,
      licenseExpiresAt: null,
      variants: [
        {
          colorName: 'Kem Ngà',
          colorHex: '#EFE7DA',
          skus: [
            { skuCode: 'TV-V9-KEM-S', sizeCode: SizeCode.S, basePriceVnd: 2_490_000, costPriceVnd: 0 },
            { skuCode: 'TV-V9-KEM-M', sizeCode: SizeCode.M, basePriceVnd: 2_490_000, costPriceVnd: 0 },
          ],
        },
        {
          colorName: 'Đen Tuyền',
          colorHex: '#1C1410',
          skus: [
            { skuCode: 'TV-V9-DEN-S', sizeCode: SizeCode.S, basePriceVnd: 2_490_000, costPriceVnd: 0 },
            { skuCode: 'TV-V9-DEN-M', sizeCode: SizeCode.M, basePriceVnd: 2_490_000, costPriceVnd: 0 },
          ],
        },
      ],
    });

    expect(created.status).toBe(ProductStatus.DRAFT);
    expect(created.stockStatusSummary).toBe(StockStatusSummary.OUT_OF_STOCK);
    expect(created.isTryonEnabled).toBe(true);
    const allSkus = created.variants.flatMap((v) => v.skus);
    expect(allSkus).toHaveLength(4);
    expect(allSkus.every((s) => s.inStock === false)).toBe(true);

    // Verify atomic outbox_events row for `catalog.variants.created`
    const outboxRes = await db.query<{
      event_id: string;
      event_name: string;
      routing_key: string;
      payload_jsonb: {
        productId: string;
        status: string;
        variants: Array<{ skus: Array<{ skuId: string; skuCode: string }> }>;
      };
    }>(
      `SELECT event_id, event_name, routing_key, payload_jsonb
       FROM outbox_events
       WHERE aggregate_id = $1 AND routing_key = $2`,
      [created.id, EVENT_NAMES.CATALOG_VARIANTS_CREATED],
    );
    expect(outboxRes.rows).toHaveLength(1);
    const outbox = outboxRes.rows[0]!;
    expect(outbox.routing_key).toBe(EVENT_NAMES.CATALOG_VARIANTS_CREATED);
    expect(outbox.payload_jsonb.productId).toBe(created.id);
    expect(outbox.payload_jsonb.status).toBe(ProductStatus.DRAFT);
    expect(outbox.payload_jsonb.variants.flatMap((v) => v.skus)).toHaveLength(4);

    // 3. Guard: DRAFT -> PUBLISHED MUST fail when allow_tryon=true and 3:4 flat asset is missing
    await expect(catalogService.publishAdminProduct(created.id)).rejects.toThrow(/3:4/);
    await expect(
      catalogService.updateAdminProduct(created.id, { status: ProductStatus.PUBLISHED }),
    ).rejects.toThrow(/3:4/);

    // 4. Guard: Non-3:4 aspect ratio MUST also fail
    await catalogService.updateAdminProduct(created.id, {
      tryonFlatAssetUrl: '/images/garments/blazer-square.webp',
      tryonFlatAspectRatio: '1:1',
    });
    await expect(catalogService.publishAdminProduct(created.id)).rejects.toThrow(/3:4/);

    // 5. Attach valid processed 3:4 flat-lay asset -> Publish succeeds & syncs Meilisearch
    await catalogService.updateAdminProduct(created.id, {
      tryonFlatAssetUrl: '/images/garments/blazer-flat-3x4.webp',
      tryonFlatAspectRatio: '3:4',
    });
    const published = await catalogService.publishAdminProduct(created.id);
    expect(published.status).toBe(ProductStatus.PUBLISHED);
    expect(syncProductsSpy).toHaveBeenCalled();

    // 6. Idempotent `inventory.stock.availability_changed` toggles skus.in_stock 0 -> >0 -> 0
    const firstSku = allSkus[0]!;
    const availUp = await consumer.handleStockAvailabilityChanged({
      eventId: 'evt-avail-up-001',
      payload: {
        skuId: firstSku.id,
        skuCode: firstSku.skuCode,
        availableQty: 10,
        inStock: true,
        occurredAt: new Date().toISOString(),
      },
    });
    expect(availUp.processed).toBe(true);
    expect(availUp.updatedCount).toBe(1);

    // Duplicate delivery suppressed by processed_events
    const dupUp = await consumer.handleStockAvailabilityChanged({
      eventId: 'evt-avail-up-001',
      payload: {
        skuId: firstSku.id,
        skuCode: firstSku.skuCode,
        availableQty: 10,
        inStock: true,
        occurredAt: new Date().toISOString(),
      },
    });
    expect(dupUp.processed).toBe(false);
    expect(dupUp.duplicate).toBe(true);

    const afterUp = await catalogService.getAdminProductByIdOrSlug(created.id);
    expect(afterUp.stockStatusSummary).toBe(StockStatusSummary.IN_STOCK);
    expect(afterUp.variants.flatMap((v) => v.skus).find((s) => s.id === firstSku.id)?.inStock).toBe(
      true,
    );

    // Transition back >0 -> 0 sets in_stock=false & OUT_OF_STOCK
    const availDown = await consumer.handleStockAvailabilityChanged({
      eventId: 'evt-avail-down-002',
      payload: {
        skuId: firstSku.id,
        skuCode: firstSku.skuCode,
        availableQty: 0,
        inStock: false,
        occurredAt: new Date().toISOString(),
      },
    });
    expect(availDown.processed).toBe(true);
    const afterDown = await catalogService.getAdminProductByIdOrSlug(created.id);
    expect(afterDown.stockStatusSummary).toBe(StockStatusSummary.OUT_OF_STOCK);
    expect(afterDown.variants.flatMap((v) => v.skus).find((s) => s.id === firstSku.id)?.inStock).toBe(
      false,
    );
  });
});
