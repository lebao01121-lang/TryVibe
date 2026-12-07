import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  EditorialArticleStatus,
  EditorialBlockType,
  ProductStatus,
} from '@atelier/contracts';
import { createIsolatedPgClient, type AtelierDbClient } from '@atelier/db-client';
import { CatalogService } from './catalog/catalog.service';
import {
  formatGoogleShoppingXml,
  formatMetaCatalogCsv,
  formatTikTokCatalogJson,
} from './catalog/social-feeds.formatter';
import type { CatalogLookbookConfig } from './config/env';
import type { CatalogDbService } from './db/catalog-db.service';
import { EditorialArticlesService } from './editorial/editorial-articles.service';
import { LookbookHotspotsService } from './lookbooks/lookbook-hotspots.service';
import type { MeilisearchService } from './search/meilisearch.service';

function createTestConfig(): CatalogLookbookConfig {
  return {
    serviceName: '@atelier/catalog-lookbook',
    boundedContext: 'catalog-lookbook',
    port: 4002,
    nodeEnv: 'test',
    database: {
      envVar: 'CATALOG_DATABASE_URL',
      url: 'postgresql://svc_catalog:test@127.0.0.1:5432/catalog_s8_editorial',
      configured: false,
      targetDatabase: 'catalog_s8_editorial',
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
      notifyReviewServiceUrl: '',
      aiTryOnServiceUrl: 'http://127.0.0.1:4009',
      storefrontUrl: 'https://tryvibe.vn',
      revalidateSecret: 'test-revalidate',
      internalServiceSecret: 'test-internal',
      redisUrl: 'redis://127.0.0.1:6379',
      rabbitmqConfigured: false,
    },
  };
}

describe('Stage 8 Catalog-Lookbook — Shoppable Editorial CMS, Auto-Expire, Scheduler & 3 Social Feeds (XML/CSV/JSON)', () => {
  let db: AtelierDbClient;
  let dataDir: string;
  let hotspotsService: LookbookHotspotsService;
  let editorialService: EditorialArticlesService;
  let catalogService: CatalogService;

  const catId = crypto.randomUUID();
  const prodSilkId = crypto.randomUUID();
  const prodLinenId = crypto.randomUUID();
  const prodDraftId = crypto.randomUUID();
  const skuSilkS = crypto.randomUUID();
  const skuSilkM = crypto.randomUUID();

  beforeAll(async () => {
    const uniqueDbName = `catalog_ed_${crypto.randomBytes(4).toString('hex')}`;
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
    await db.exec(schemaSql);
    await db.exec(schemaSql);

    await db.query(
      `INSERT INTO categories (id, slug, name, description, sort_order, is_active)
       VALUES ($1, 'ao-so-mi-lua', 'Áo Sơ Mi & Đầm Lụa', 'Lụa Bảo Lộc', 1, TRUE)`,
      [catId],
    );

    await db.query(
      `INSERT INTO products (
         id, category_id, slug, name, description, fabric_composition,
         min_price_vnd, stock_status_summary, status, is_active, is_tryon_enabled
       ) VALUES
         ($1, $4, 'ao-lua-kem-nga-special', 'Áo Lụa "Kem Ngà" & Cắt May <Thủ Công>', 'Mô tả có dấu phẩy, ngoặc "kép" & ký tự <XML>', '100% Lụa Bảo Lộc',
          1850000, 'IN_STOCK', 'PUBLISHED', TRUE, TRUE),
         ($2, $4, 'chan-vay-kem-sua-midi', 'Chân Váy Kem Sữa Midi', 'Váy xếp ly thanh lịch', '100% Linen Hữu Cơ',
          1450000, 'IN_STOCK', 'PUBLISHED', TRUE, TRUE),
         ($3, $4, 'san-pham-nhap-khong-feed', 'Bản Nháp Nội Bộ', 'Không được xuất feed', '100% Cotton',
          990000, 'IN_STOCK', 'DRAFT', TRUE, FALSE)`,
      [prodSilkId, prodLinenId, prodDraftId, catId],
    );

    const varSilkId = crypto.randomUUID();
    const varLinenId = crypto.randomUUID();
    const varDraftId = crypto.randomUUID();

    await db.query(
      `INSERT INTO product_variants (id, product_id, color_name, color_family, color_hex, lookbook_main_url)
       VALUES
         ($1, $4, 'Kem Ngà', 'Kem', '#F4EFE6', '/images/products/ao-lua-kem-nga.webp'),
         ($2, $5, 'Kem Sữa', 'Kem', '#EDE3D1', '/images/products/chan-vay-kem-sua.webp'),
         ($3, $6, 'Đen Nháp', 'Đen', '#111111', '/images/products/draft.webp')`,
      [varSilkId, varLinenId, varDraftId, prodSilkId, prodLinenId, prodDraftId],
    );

    await db.query(
      `INSERT INTO skus (id, variant_id, sku_code, size_code, base_price_vnd, sale_price_vnd, cost_price_vnd, in_stock, is_active)
       VALUES
         ($1, $3, 'TV-KEM-NGA-S', 'S', 2200000, 1850000, 680000, TRUE, TRUE),
         ($2, $3, 'TV-KEM-NGA-M', 'M', 2200000, 1850000, 680000, FALSE, TRUE),
         ($4, $5, 'TV-KEM-SUA-M', 'M', 1450000, NULL, 450000, TRUE, TRUE),
         ($6, $7, 'TV-DRAFT-M', 'M', 990000, NULL, 300000, TRUE, TRUE)`,
      [
        skuSilkS,
        skuSilkM,
        varSilkId,
        crypto.randomUUID(),
        varLinenId,
        crypto.randomUUID(),
        varDraftId,
      ],
    );

    const mockDbService = {
      getClient: async () => db,
    } as unknown as CatalogDbService;

    const mockMeili = {
      isHealthy: () => false,
      syncProducts: vi.fn(async () => true),
      searchProducts: vi.fn(async () => ({
        usedMeilisearch: false,
        hitIds: [],
        totalHits: 0,
        processingTimeMs: 0,
      })),
    } as unknown as MeilisearchService;

    const config = createTestConfig();
    hotspotsService = new LookbookHotspotsService(mockDbService);
    editorialService = new EditorialArticlesService(config, mockDbService, hotspotsService);
    catalogService = new CatalogService(config, mockDbService, mockMeili, hotspotsService);
  }, 90_000);

  afterAll(async () => {
    editorialService.stopScheduler();
    await catalogService.onModuleDestroy().catch(() => undefined);
    await db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('supports Shoppable Editorial CMS CRUD, hydrates embedded products & hotspots with sizes/try-on/prices, and maintains Layer-5 cleanliness', async () => {
    const campaignId = crypto.randomUUID();
    const created = await editorialService.createArticle(
      {
        slug: 'tap-chi-lua-thu-dong-2026',
        campaignId,
        title: 'Tạp Chí Lụa Bảo Lộc Thu Đông 2026',
        summary: 'Khám phá chất liệu lụa 22 momme và cách phối đồ công sở thanh lịch.',
        coverImageUrl: '/images/editorial/lua-thu-dong.webp',
        coverVideoUrl: 'http://localhost:4003/v1/media/public/atelier-public/raw/hero-video/demo.mp4',
        blocks: [
          {
            type: EditorialBlockType.HERO_TEXT,
            headingVi: 'Nghệ Thuật Dệt Lụa',
            bodyVi: 'Tinh hoa thủ công từ cao nguyên Bảo Lộc.',
            productIds: [],
            hotspots: [],
            sortOrder: 0,
          },
          {
            type: EditorialBlockType.PRODUCT_GRID,
            headingVi: 'Sản Phẩm Trong Lookbook',
            productIds: [prodLinenId],
            hotspots: [],
            sortOrder: 1,
          },
        ],
        embeddedProductIds: [prodSilkId],
        hotspots: [
          {
            productId: prodSilkId,
            pinXPct: 42.5,
            pinYPct: 35.0,
            labelVi: 'Áo Lụa Kem Ngà 22 Momme',
            slotLabel: 'TOP',
            sortOrder: 0,
          },
        ],
        autoExpireWithCampaign: true,
        status: EditorialArticleStatus.PUBLISHED,
        seoTitle: 'Tạp Chí Lụa Thu Đông 2026 | TryVibe',
        seoDescription: 'Lookbook shoppable Thu Đông 2026.',
      },
      'admin-editor-1',
    );

    expect(created.id).toBeTruthy();
    expect(created.status).toBe(EditorialArticleStatus.PUBLISHED);
    expect(created.publishedAt).toBeTruthy();

    // Fetch public article by slug
    const fetched = await editorialService.getArticleBySlugOrId('tap-chi-lua-thu-dong-2026', {
      publicOnly: true,
    });
    expect(fetched.embeddedProducts).toHaveLength(2);
    const silkSummary = fetched.embeddedProducts?.find((p) => p.productId === prodSilkId);
    expect(silkSummary?.isTryonEnabled).toBe(true);
    expect(silkSummary?.salePriceVnd).toBe(1_850_000);
    expect(silkSummary?.originalPriceVnd).toBe(2_200_000);
    expect(silkSummary?.sizes).toHaveLength(2);
    expect(silkSummary?.sizes.find((s) => s.sizeCode === 'S')?.inStock).toBe(true);
    expect(silkSummary?.sizes.find((s) => s.sizeCode === 'M')?.inStock).toBe(false);

    // Hotspots hydrated with labelVi & availableSizes
    expect(fetched.hotspots).toHaveLength(1);
    expect(fetched.hotspots?.[0]?.labelVi).toBe('Áo Lụa Kem Ngà 22 Momme');
    expect(fetched.hotspots?.[0]?.pinXPct).toBe(42.5);
    expect(fetched.hotspots?.[0]?.availableSizes).toHaveLength(2);

    // Strictly zero Layer-5 cost/supplier fields in editorial response
    const jsonStr = JSON.stringify(fetched);
    expect(jsonStr).not.toContain('costPriceVnd');
    expect(jsonStr).not.toContain('cost_price_vnd');
    expect(jsonStr).not.toContain('supplierId');

    // Also create a second article in the same campaign with autoExpireWithCampaign = FALSE
    const evergreen = await editorialService.createArticle({
      slug: 'cam-nang-bao-quan-lua',
      campaignId,
      title: 'Cẩm Nang Bảo Quản Lụa Tơ Tằm',
      autoExpireWithCampaign: false,
      status: EditorialArticleStatus.PUBLISHED,
    });

    // Expire by campaign -> hides ONLY autoExpireWithCampaign=true article
    const expRes = await editorialService.expireByCampaign(campaignId);
    expect(expRes.expiredCount).toBe(1);
    expect(expRes.expiredArticleIds).toEqual([created.id]);

    // Expired article is hidden from public storefront lookup
    await expect(
      editorialService.getArticleBySlugOrId('tap-chi-lua-thu-dong-2026', { publicOnly: true }),
    ).rejects.toThrow();

    // Evergreen article remains PUBLISHED and visible
    const stillLive = await editorialService.getArticleBySlugOrId(evergreen.slug, {
      publicOnly: true,
    });
    expect(stillLive.status).toBe(EditorialArticleStatus.PUBLISHED);
  });

  it('in-process scheduler auto-publishes SCHEDULED articles at publishAt and auto-expires at unpublishAt', async () => {
    const pastPublish = new Date(Date.now() - 60_000).toISOString();
    const futureUnpublish = new Date(Date.now() + 3_600_000).toISOString();
    const pastUnpublish = new Date(Date.now() - 30_000).toISOString();

    const scheduledReady = await editorialService.createArticle({
      slug: 'bai-hen-gio-xuat-ban',
      title: 'Bài Hẹn Giờ Xuất Bản Tự Động',
      status: EditorialArticleStatus.SCHEDULED,
      publishAt: pastPublish,
      unpublishAt: futureUnpublish,
    });

    const overduePublished = await editorialService.createArticle({
      slug: 'bai-het-han-tu-dong',
      title: 'Bài Hết Hạn Tự Động',
      status: EditorialArticleStatus.PUBLISHED,
      unpublishAt: pastUnpublish,
    });

    const transitions = await editorialService.runScheduledTransitions(new Date());
    expect(transitions.publishedIds).toContain(scheduledReady.id);
    expect(transitions.expiredIds).toContain(overduePublished.id);

    const nowPublished = await editorialService.getArticleBySlugOrId(scheduledReady.id);
    expect(nowPublished.status).toBe(EditorialArticleStatus.PUBLISHED);
    expect(nowPublished.publishedAt).toBeTruthy();

    const nowExpired = await editorialService.getArticleBySlugOrId(overduePublished.id);
    expect(nowExpired.status).toBe(EditorialArticleStatus.EXPIRED);
  });

  it('filters color_family "Kem" -> matches "Kem Ngà" & "Kem Sữa" and renders valid Google Shopping XML, Meta CSV, and TikTok JSON feeds', async () => {
    // 1. Color family "Kem" matches BOTH "Kem Ngà" and "Kem Sữa"
    const kemRes = await catalogService.listProducts({ colorFamily: 'Kem', page: 1, pageSize: 10 });
    expect(kemRes.total).toBe(2);
    expect(kemRes.items.every((p) => p.status === ProductStatus.PUBLISHED)).toBe(true);

    // 2. Get active social feed products
    const feed = await catalogService.getSocialFeedProducts();
    expect(feed.totalActiveProducts).toBe(2);
    expect(feed.items.some((i) => i.slug === 'san-pham-nhap-khong-feed')).toBe(false);

    // 3. Google Shopping XML: valid RSS 2.0 + XML escaping + prices + stock + absolute image links
    const xml = formatGoogleShoppingXml(feed, 'https://tryvibe.vn');
    expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(xml).toContain('<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">');
    expect(xml).toContain('&amp;');
    expect(xml).toContain('&lt;Thủ Công&gt;');
    expect(xml).toContain('&quot;Kem Ngà&quot;');
    expect(xml).toContain('<g:price>2200000 VND</g:price>');
    expect(xml).toContain('<g:sale_price>1850000 VND</g:sale_price>');
    expect(xml).toContain('<g:availability>in_stock</g:availability>');
    expect(xml).toContain('<g:image_link>https://tryvibe.vn/images/products/ao-lua-kem-nga.webp</g:image_link>');
    expect(xml).not.toContain('san-pham-nhap-khong-feed');

    // 4. Meta Catalog CSV: RFC 4180 escaping for quotes & commas + required header
    const csv = formatMetaCatalogCsv(feed, 'https://tryvibe.vn');
    const lines = csv.split('\r\n');
    expect(lines[0]).toBe(
      'id,title,description,availability,condition,price,link,image_link,brand,sale_price,item_group_id',
    );
    expect(lines.length).toBe(1 + feed.items.length);
    // Double-quotes inside title/description must be doubled per RFC 4180
    expect(csv).toContain('""Kem Ngà""');
    expect(csv).toContain('""kép""');
    expect(csv).toContain('1850000 VND');
    expect(csv).not.toContain('san-pham-nhap-khong-feed');

    // 5. TikTok Catalog JSON: 100% PUBLISHED active items, absolute URLs, zero Layer-5 leakage
    const tiktok = formatTikTokCatalogJson(feed, 'https://tryvibe.vn');
    expect(tiktok.totalActiveProducts).toBe(2);
    expect(tiktok.currency).toBe('VND');
    expect(tiktok.items.length).toBe(feed.items.length);
    const silkItem = tiktok.items.find((i) => i.id === 'TV-KEM-NGA-S');
    expect(silkItem?.link).toBe('https://tryvibe.vn/san-pham/ao-lua-kem-nga-special');
    expect(silkItem?.imageLink).toBe('https://tryvibe.vn/images/products/ao-lua-kem-nga.webp');
    expect(silkItem?.salePriceVnd).toBe(1_850_000);
    expect(silkItem?.availability).toBe('in_stock');
    const serialized = JSON.stringify(tiktok);
    expect(serialized).not.toContain('costPriceVnd');
    expect(serialized).not.toContain('supplierId');
  });
});
