import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  EVENT_NAMES,
  ProductStatus,
  SizeCode,
} from '@atelier/contracts';
import { createIsolatedPgClient, type AtelierDbClient } from '@atelier/db-client';
import type { CatalogLookbookConfig } from './config/env';
import type { CatalogDbService } from './db/catalog-db.service';
import { CatalogService } from './catalog/catalog.service';
import type { MeilisearchService } from './search/meilisearch.service';

function createCatalogTestConfig(): CatalogLookbookConfig {
  return {
    serviceName: '@atelier/catalog-lookbook',
    boundedContext: 'catalog-lookbook',
    port: 4002,
    nodeEnv: 'test',
    database: {
      envVar: 'CATALOG_DATABASE_URL',
      url: 'postgresql://svc_catalog:test@127.0.0.1:5432/catalog_s8_test',
      configured: false,
      targetDatabase: 'catalog_s8_test',
      host: '127.0.0.1',
      port: 5432,
    },
    ragDatabase: {
      envVar: 'RAG_VECTOR_DATABASE_URL',
      url: 'postgresql://svc_rag:test@127.0.0.1:5432/rag_vector_db',
      targetDatabase: 'rag_vector_db',
    },
    infra: {
      meilisearchHost: 'http://127.0.0.1:7700',
      meilisearchMasterKey: 'test-key',
      meilisearchConfigured: false,
      minioEndpoint: '127.0.0.1',
      minioPort: 9000,
      minioRootUser: 'minio',
      minioRootPassword: 'secret',
      minioBucketPublic: 'atelier-public',
      minioBucketGarments: 'atelier-garments',
      minioPublicBaseUrl: 'http://127.0.0.1:9000',
      mediaServiceUrl: 'http://127.0.0.1:4003',
      notifyReviewServiceUrl: '', // Empty so tests do not make external HTTP calls
      aiTryOnServiceUrl: 'http://127.0.0.1:4009',
      storefrontUrl: 'http://127.0.0.1:3000',
      revalidateSecret: 'test-revalidate',
      internalServiceSecret: 'test-internal',
      redisUrl: 'redis://127.0.0.1:6379',
      rabbitmqConfigured: false,
    },
  };
}

describe('Stage 8 Catalog-Lookbook — B12 Color Family/Facets/Sort/Pagination, SEO 2.0, Price-Drop Outbox & Social Feeds (Real PGlite)', () => {
  let db: AtelierDbClient;
  let dataDir: string;
  let catalogService: CatalogService;
  let searchProductsSpy: ReturnType<typeof vi.fn>;

  const catDressId = crypto.randomUUID();
  const catTopId = crypto.randomUUID();
  const seasonId = crypto.randomUUID();
  const occasionId = crypto.randomUUID();

  const prodKemNgaId = crypto.randomUUID();
  const prodKemSuaId = crypto.randomUUID();
  const prodDenHuyenId = crypto.randomUUID();
  const prodDraftId = crypto.randomUUID();
  const prodArchivedId = crypto.randomUUID();

  const skuKemNgaId = crypto.randomUUID();

  beforeAll(async () => {
    const uniqueDbName = `catalog_s8_${crypto.randomBytes(4).toString('hex')}`;
    const tempBase = path.resolve(__dirname, '../../../.project-data/tmp');
    fs.mkdirSync(tempBase, { recursive: true });

    db = await createIsolatedPgClient({
      databaseUrl: `postgresql://svc_catalog:test@127.0.0.1:5432/${uniqueDbName}`,
      dbName: uniqueDbName,
      forcePglite: true,
      dataDirRoot: tempBase,
    });
    dataDir = db.dataDir ?? path.join(tempBase, uniqueDbName);

    const schemaSql = fs.readFileSync(path.resolve(__dirname, './db/schema.sql'), 'utf8');
    // Execute schema.sql TWICE to verify 100% DDL idempotency
    await db.exec(schemaSql);
    await db.exec(schemaSql);

    // Seed categories, seasonal collection, occasion lookbook
    await db.query(
      `INSERT INTO categories (id, slug, name, description, sort_order, is_active)
       VALUES ($1, 'ao-so-mi', 'Áo Sơ Mi Nam', 'Áo sơ mi Oxford', 1, TRUE),
              ($2, 'quan-tay', 'Quần Tây Nam', 'Quần tây công sở', 2, TRUE)`,
      [catTopId, catDressId],
    );

    await db.query(
      `INSERT INTO seasonal_collections (id, slug, code, months, title, season_tag, short_name, material_headline, subtitle, is_current, sort_order)
       VALUES ($1, 'gu-don-gian', 'gu-don-gian', 'T1–T2', 'Gu Đơn Giản Nam', 'Gu Đơn Giản', 'Gu Đơn Giản', 'Cotton Coolmax 210gsm', 'Non Branded', TRUE, 1)`,
      [seasonId],
    );

    await db.query(
      `INSERT INTO occasion_lookbooks (id, slug, title, subtitle, sort_order, is_active)
       VALUES ($1, 'cong-so', 'Công Sở Thanh Lịch', 'Trang phục công sở tinh giản', 1, TRUE)`,
      [occasionId],
    );

    // Seed 3 PUBLISHED products + 1 DRAFT + 1 ARCHIVED
    await db.query(
      `INSERT INTO products (
         id, category_id, slug, name, description, fabric_composition,
         min_price_vnd, stock_status_summary, status, is_active,
         occasion_slugs, season_slugs, fit_stats_jsonb, created_at
       ) VALUES
         ($1, $6, 'ao-so-mi-nam-oxford-kem-nga', 'Áo Sơ Mi Nam Oxford Kem Ngà', 'Lụa 22 momme', '100% Cotton Oxford Easy-Care',
          2200000, 'IN_STOCK', 'PUBLISHED', TRUE,
          '["cong-so"]'::jsonb, '["gu-don-gian"]'::jsonb,
          '{"averageRating":4.9,"totalReviews":42,"runsSmallPct":5,"trueToSizePct":90,"runsLargePct":5}'::jsonb,
          NOW() - INTERVAL '3 days'),
         ($2, $7, 'quan-tay-nam-kem-sua', 'Quần Tây Nam Xếp Ly Kem Sữa', 'Quần tây xếp ly thanh lịch', '100% Tencel Lụa',
          1450000, 'IN_STOCK', 'PUBLISHED', TRUE,
          '["cong-so"]'::jsonb, '["gu-don-gian"]'::jsonb,
          '{"averageRating":4.6,"totalReviews":18,"runsSmallPct":10,"trueToSizePct":85,"runsLargePct":5}'::jsonb,
          NOW() - INTERVAL '1 day'),
         ($3, $7, 'ao-blazer-nam-den-huyen', 'Áo Blazer Nam Đen Huyền', 'Satin đen cao cấp', '100% Lụa Satin',
          3800000, 'OUT_OF_STOCK', 'PUBLISHED', TRUE,
          '["da-tiec"]'::jsonb, '["atelier-di-san"]'::jsonb,
          '{"averageRating":4.2,"totalReviews":8,"runsSmallPct":10,"trueToSizePct":80,"runsLargePct":10}'::jsonb,
          NOW() - INTERVAL '2 days'),
         ($4, $7, 'san-pham-nhap-draft', 'Sản Phẩm Bản Nháp', 'Không hiển thị feed', '100% Linen',
          1990000, 'IN_STOCK', 'DRAFT', TRUE,
          '["cong-so"]'::jsonb, '[]'::jsonb, NULL, NOW()),
         ($5, $7, 'san-pham-da-luu-tru', 'Sản Phẩm Đã Ẩn', 'Không hiển thị feed', '100% Linen',
          1990000, 'IN_STOCK', 'ARCHIVED', FALSE,
          '["cong-so"]'::jsonb, '[]'::jsonb, NULL, NOW())`,
      [
        prodKemNgaId,
        prodKemSuaId,
        prodDenHuyenId,
        prodDraftId,
        prodArchivedId,
        catTopId,
        catDressId,
      ],
    );

    const varKemNgaId = crypto.randomUUID();
    const varKemSuaId = crypto.randomUUID();
    const varDenId = crypto.randomUUID();
    const varDraftId = crypto.randomUUID();
    const varArchivedId = crypto.randomUUID();

    // Leave color_family NULL initially so ensureStage8CatalogBackfill proves backfill works!
    await db.query(
      `INSERT INTO product_variants (id, product_id, color_name, color_hex, lookbook_main_url)
       VALUES
         ($1, $6, 'Kem Ngà', '#F4EFE6', '/images/products/kem-nga.webp'),
         ($2, $7, 'Kem Sữa', '#EDE3D1', '/images/products/kem-sua.webp'),
         ($3, $8, 'Đen Huyền', '#171615', '/images/products/den-huyen.webp'),
         ($4, $9, 'Trắng Sữa', '#FFFFFF', '/images/products/draft.webp'),
         ($5, $10, 'Xanh Rêu', '#4A5546', '/images/products/archived.webp')`,
      [
        varKemNgaId,
        varKemSuaId,
        varDenId,
        varDraftId,
        varArchivedId,
        prodKemNgaId,
        prodKemSuaId,
        prodDenHuyenId,
        prodDraftId,
        prodArchivedId,
      ],
    );

    await db.query(
      `INSERT INTO skus (id, variant_id, sku_code, size_code, base_price_vnd, sale_price_vnd, cost_price_vnd, in_stock, is_active)
       VALUES
         ($1, $2, 'AT-KEM-NGA-M', 'M', 2200000, NULL, 750000, TRUE, TRUE),
         ($3, $4, 'AT-KEM-SUA-S', 'S', 1650000, 1450000, 520000, TRUE, TRUE),
         ($5, $6, 'AT-DEN-HUYEN-M', 'M', 3800000, NULL, 1200000, FALSE, TRUE),
         ($7, $8, 'AT-DRAFT-M', 'M', 1990000, NULL, 600000, TRUE, TRUE),
         ($9, $10, 'AT-ARCHIVED-M', 'M', 1990000, NULL, 600000, TRUE, TRUE)`,
      [
        skuKemNgaId,
        varKemNgaId,
        crypto.randomUUID(),
        varKemSuaId,
        crypto.randomUUID(),
        varDenId,
        crypto.randomUUID(),
        varDraftId,
        crypto.randomUUID(),
        varArchivedId,
      ],
    );

    await db.query(
      `INSERT INTO occasion_lookbook_items (id, occasion_id, product_id, slot_label, sort_order)
       VALUES ($1, $3, $4, 'TOP', 1), ($2, $3, $5, 'BOTTOM', 2)`,
      [crypto.randomUUID(), crypto.randomUUID(), occasionId, prodKemNgaId, prodKemSuaId],
    );

    const mockDbService = {
      getClient: async () => db,
    } as unknown as CatalogDbService;

    searchProductsSpy = vi.fn(async () => ({
      usedMeilisearch: false,
      hitIds: [] as string[],
      totalHits: 0,
      processingTimeMs: 0,
    }));

    const mockMeili = {
      isHealthy: () => false,
      syncProducts: vi.fn(async () => true),
      searchProducts: searchProductsSpy,
    } as unknown as MeilisearchService;

    catalogService = new CatalogService(
      createCatalogTestConfig(),
      mockDbService,
      mockMeili,
    );

    await catalogService.ensureStage8CatalogBackfill();
  }, 90_000);

  afterAll(async () => {
    await catalogService.onModuleDestroy().catch(() => undefined);
    await db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('B12 — backfills colorFamily cleanly so filtering "Kem" matches BOTH "Kem Ngà" & "Kem Sữa", returns rich facetDistribution, sorting, inStock, pagination & similar products', async () => {
    // 1. Verify colorFamily="Kem" matches BOTH Kem Ngà AND Kem Sữa (excludes Đen Huyền)
    const kemResult = await catalogService.listProducts({
      colorFamily: 'Kem',
      page: 1,
      pageSize: 10,
    });
    expect(kemResult.total).toBe(2);
    const kemSlugs = kemResult.items.map((p) => p.slug).sort();
    expect(kemSlugs).toEqual([
      'ao-so-mi-nam-oxford-kem-nga',
      'quan-tay-nam-kem-sua',
    ]);
    expect(kemResult.items.every((p) => p.variants[0]?.colorFamily === 'Kem')).toBe(true);

    // 2. Verify facetDistribution includes colorFamilies (with hex & count), categories, occasions, seasons, priceRange
    expect(kemResult.facetDistribution.colorFamilies.length).toBeGreaterThanOrEqual(2);
    const kemFacet = kemResult.facetDistribution.colorFamilies.find((f) => f.slug === 'kem');
    expect(kemFacet?.label).toBe('Kem');
    expect(kemFacet?.count).toBe(2);
    expect(kemFacet?.hex).toMatch(/^#/);
    expect(kemResult.facetDistribution.priceRange).toEqual({
      minVnd: 1_450_000,
      maxVnd: 3_800_000,
    });

    // 3. Verify sorting: price_asc, price_desc, rating, bestseller, newest
    const priceAsc = await catalogService.listProducts({ sort: 'price_asc', pageSize: 10 });
    expect(priceAsc.items.map((p) => p.minPriceVnd)).toEqual([1_450_000, 2_200_000, 3_800_000]);

    const priceDesc = await catalogService.listProducts({ sort: 'price_desc', pageSize: 10 });
    expect(priceDesc.items.map((p) => p.minPriceVnd)).toEqual([3_800_000, 2_200_000, 1_450_000]);

    const byRating = await catalogService.listProducts({ sort: 'rating', pageSize: 10 });
    expect(byRating.items[0]?.slug).toBe('ao-so-mi-nam-oxford-kem-nga');

    const byBestseller = await catalogService.listProducts({ sort: 'bestseller', pageSize: 10 });
    expect(byBestseller.items[0]?.slug).toBe('ao-so-mi-nam-oxford-kem-nga');

    // 4. Verify inStock filter excludes OUT_OF_STOCK product
    const inStockOnly = await catalogService.listProducts({ inStock: true, pageSize: 10 });
    expect(inStockOnly.total).toBe(2);
    expect(inStockOnly.items.some((p) => p.slug === 'ao-blazer-nam-den-huyen')).toBe(false);

    // 5. Verify pagination metadata
    const page1 = await catalogService.listProducts({ page: 1, pageSize: 2, sort: 'price_asc' });
    expect(page1.items).toHaveLength(2);
    expect(page1.total).toBe(3);
    expect(page1.totalPages).toBe(2);
    const page2 = await catalogService.listProducts({ page: 2, pageSize: 2, sort: 'price_asc' });
    expect(page2.items).toHaveLength(1);
    expect(page2.items[0]?.slug).toBe('ao-blazer-nam-den-huyen');

    // 6. Verify Similar Products returns active related items excluding self & DRAFT/ARCHIVED
    const similar = await catalogService.getSimilarProducts('ao-so-mi-nam-oxford-kem-nga', 4);
    expect(similar.items.length).toBe(2);
    expect(similar.items[0]?.slug).toBe('quan-tay-nam-kem-sua'); // shares occasion & season
    expect(similar.items.some((p) => p.status !== ProductStatus.PUBLISHED)).toBe(false);
  });

  it('persists SEO 2.0 metadata and emits catalog.price.dropped into outbox_events when SKU sale price drops', async () => {
    const updatedProd = await catalogService.updateAdminProduct(prodKemNgaId, {
      seoTitle: 'Áo Sơ Mi Nam Oxford Cao Cấp | TryVibe Fashion Store',
      seoDescription: 'Thiết kế sơ mi Oxford chống nhăn chuẩn phom nam Việt.',
      ogImageUrl: '/images/og/ao-so-mi-oxford.webp',
    });
    expect(updatedProd.seoTitle).toBe('Áo Sơ Mi Nam Oxford Cao Cấp | TryVibe Fashion Store');
    expect(updatedProd.seoDescription).toBe('Thiết kế sơ mi Oxford chống nhăn chuẩn phom nam Việt.');
    expect(updatedProd.ogImageUrl).toBe('/images/og/ao-so-mi-oxford.webp');

    const updatedCat = await catalogService.updateCategory(catTopId, {
      seoTitle: 'Áo Sơ Mi Lụa Thủ Công | TryVibe',
      seoDescription: 'BST áo sơ mi lụa cao cấp.',
    });
    expect(updatedCat.seoTitle).toBe('Áo Sơ Mi Lụa Thủ Công | TryVibe');

    // Drop SKU effective price from 2,200,000 -> 1,760,000 (-20%)
    await catalogService.updateAdminSku(skuKemNgaId, {
      salePriceVnd: 1_760_000,
    });

    const outboxRes = await db.query<{
      event_name: string;
      routing_key: string;
      payload_jsonb: Record<string, unknown>;
    }>(
      `SELECT event_name, routing_key, payload_jsonb
       FROM outbox_events
       WHERE event_name = $1`,
      [EVENT_NAMES.CATALOG_PRICE_DROPPED],
    );
    expect(outboxRes.rows).toHaveLength(1);
    expect(outboxRes.rows[0]?.routing_key).toBe(EVENT_NAMES.CATALOG_PRICE_DROPPED);
    const payload = outboxRes.rows[0]?.payload_jsonb ?? {};
    expect(payload.productId).toBe(prodKemNgaId);
    expect(payload.skuId).toBe(skuKemNgaId);
    expect(payload.previousPriceVnd).toBe(2_200_000);
    expect(payload.newPriceVnd).toBe(1_760_000);
    expect(payload.dropPct).toBe(20);
  });

  it('Social Product Feeds Source returns 100% ACTIVE products only with Layer-5 clean DTOs (0 DRAFT, 0 ARCHIVED, 0 cost/supplier fields)', async () => {
    // Also create a new product via createAdminProduct to verify color_family auto-populated on create
    const created = await catalogService.createAdminProduct({
      categoryId: catDressId,
      name: 'Áo Sơ Mi Nam Hồng Phấn',
      description: 'Áo sơ mi nam hồng pastel nhẹ nhàng',
      fabricComposition: '100% Cotton Poplin',
      status: ProductStatus.PUBLISHED,
      variants: [
        {
          colorName: 'Hồng Phấn',
          colorHex: '#DFC5BE',
          lookbookMainUrl: '/images/products/hong-phan.webp',
          skus: [
            {
              skuCode: 'AT-HONG-PHAN-M',
              sizeCode: SizeCode.M,
              basePriceVnd: 2_600_000,
              costPriceVnd: 890_000,
              inStock: true,
            },
          ],
        },
      ],
    });
    expect(created.variants[0]?.colorFamily).toBe('Hồng');
    // Stage 5.2 (v9.0): new products start as DRAFT until explicitly published
    expect(created.status).toBe(ProductStatus.DRAFT);
    await catalogService.publishAdminProduct(created.id);

    const feed = await catalogService.getSocialFeedProducts();
    expect(feed.totalActiveProducts).toBe(4); // 3 seeded PUBLISHED + 1 newly created PUBLISHED
    expect(feed.items).toHaveLength(4);

    // Strictly 0 DRAFT and 0 ARCHIVED products
    const feedSlugs = feed.items.map((item) => item.slug);
    expect(feedSlugs).not.toContain('san-pham-nhap-draft');
    expect(feedSlugs).not.toContain('san-pham-da-luu-tru');

    // Verify clean social feed fields & zero Layer-5 cost/supplier leakage
    const kemNgaFeedItem = feed.items.find((i) => i.sku === 'AT-KEM-NGA-M');
    expect(kemNgaFeedItem).toBeDefined();
    expect(kemNgaFeedItem?.canonicalPath).toBe('/san-pham/ao-so-mi-nam-oxford-kem-nga');
    expect(kemNgaFeedItem?.priceVnd).toBe(2_200_000);
    expect(kemNgaFeedItem?.salePriceVnd).toBe(1_760_000);
    expect(kemNgaFeedItem?.effectivePriceVnd).toBe(1_760_000);
    expect(kemNgaFeedItem?.availability).toBe('in_stock');
    expect(kemNgaFeedItem?.colorFamily).toBe('Kem');

    const denItem = feed.items.find((i) => i.sku === 'AT-DEN-HUYEN-M');
    expect(denItem?.availability).toBe('out_of_stock');

    const serialized = JSON.stringify(feed);
    expect(serialized).not.toContain('costPriceVnd');
    expect(serialized).not.toContain('supplierId');
  });

  it('serves warm Meilisearch search hits from cached storefront snapshot with 0 redundant SQL queries (< 50ms SLA)', async () => {
    // Warm the published storefront snapshot via a single listProducts call
    await catalogService.listProducts({ page: 1, pageSize: 10 });

    searchProductsSpy.mockResolvedValueOnce({
      usedMeilisearch: true,
      hitIds: [prodKemNgaId, prodKemSuaId],
      totalHits: 2,
      processingTimeMs: 3,
    });

    const querySpy = vi.spyOn(db, 'query');
    const t0 = performance.now();
    const res = await catalogService.listProducts({
      q: 'ao so mi',
      page: 1,
      pageSize: 10,
    });
    const elapsedMs = performance.now() - t0;

    expect(res.usedMeilisearch).toBe(true);
    expect(res.total).toBe(2);
    expect(res.items.map((p) => p.id)).toEqual([prodKemNgaId, prodKemSuaId]);
    expect(res.facetDistribution.colorFamilies.length).toBeGreaterThanOrEqual(2);
    expect(querySpy).toHaveBeenCalledTimes(0);
    expect(elapsedMs).toBeLessThan(50);
    querySpy.mockRestore();
  });
});
