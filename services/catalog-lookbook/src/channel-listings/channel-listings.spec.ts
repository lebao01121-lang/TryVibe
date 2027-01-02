import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CatalogChannelListingSchema,
  ChannelListingLookupResponseSchema,
  ChannelShortlinkStatsSchema,
  ChannelShortlinkTargetChannel,
  O2OInteractionChannel,
} from '@atelier/contracts';
import { createIsolatedPgClient, type AtelierDbClient } from '@atelier/db-client';
import type { CatalogLookbookConfig } from '../config/env';
import type { CatalogDbService } from '../db/catalog-db.service';
import { ChannelListingsController } from './channel-listings.controller';
import { ChannelListingsService } from './channel-listings.service';

const TEST_INTERNAL_SECRET = 'test-channel-listings-secret-2026';

function createTestConfig(): CatalogLookbookConfig {
  return {
    serviceName: '@atelier/catalog-lookbook',
    boundedContext: 'catalog-lookbook',
    port: 4002,
    nodeEnv: 'test',
    database: {
      envVar: 'CATALOG_DATABASE_URL',
      url: 'postgresql://svc_catalog:test@127.0.0.1:5432/catalog_channel_listings_test',
      configured: false,
      targetDatabase: 'catalog_channel_listings_test',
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
      mediaServiceUrl: '',
      notifyReviewServiceUrl: '',
      aiTryOnServiceUrl: 'http://127.0.0.1:4009',
      storefrontUrl: 'http://127.0.0.1:3000',
      revalidateSecret: 'test-revalidate',
      internalServiceSecret: TEST_INTERNAL_SECRET,
      redisUrl: 'redis://127.0.0.1:6379',
      rabbitmqConfigured: false,
    },
  };
}

describe('UPG-01 Channel Listings & Shortlink Deep-Links (Isolated PGlite)', () => {
  let db: AtelierDbClient;
  let tempRoot: string;
  let service: ChannelListingsService;
  let controller: ChannelListingsController;

  const categoryId = crypto.randomUUID();
  const product1Id = crypto.randomUUID();
  const product2Id = crypto.randomUUID();
  const product3Id = crypto.randomUUID();

  const variant1Id = crypto.randomUUID();
  const variant2Id = crypto.randomUUID();
  const variant3Id = crypto.randomUUID();

  const sku1MId = crypto.randomUUID();
  const sku1XLId = crypto.randomUUID();
  const sku2SId = crypto.randomUUID();
  const sku3MId = crypto.randomUUID();

  const authHeaders = { 'x-internal-secret': TEST_INTERNAL_SECRET };
  const altAuthHeaders = { 'x-internal-service-secret': TEST_INTERNAL_SECRET };

  beforeAll(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tryvibe-ch-listings-'));
    const uniqueDbName = `catalog_ch_${crypto.randomBytes(4).toString('hex')}`;

    db = await createIsolatedPgClient({
      databaseUrl: `postgresql://svc_catalog:test@127.0.0.1:5432/${uniqueDbName}`,
      dbName: uniqueDbName,
      forcePglite: true,
      dataDirRoot: tempRoot,
    });

    const schemaSql = fs.readFileSync(
      path.resolve(__dirname, '../db/schema.sql'),
      'utf8',
    );
    // Execute schema.sql TWICE to verify 100% idempotent DDL
    await db.exec(schemaSql);
    await db.exec(schemaSql);

    await db.query(
      `INSERT INTO categories (id, slug, name, description, sort_order, is_active)
       VALUES ($1, 'ao-so-mi-linen', 'Áo Sơ Mi Linen', 'Danh mục kiểm thử UPG-01', 1, TRUE)`,
      [categoryId],
    );

    const seedProducts = [
      {
        id: product1Id,
        slug: 'ao-so-mi-linen-trang-tryvibe',
        name: 'Áo Sơ Mi Linen Trắng TryVibe',
        price: 1_850_000,
        variantId: variant1Id,
        colorName: 'Trắng Ngà',
      },
      {
        id: product2Id,
        slug: 'dam-lua-satin-co-do',
        name: 'Đầm Lụa Satin Cổ Đổ',
        price: 3_290_000,
        variantId: variant2Id,
        colorName: 'Vàng Champagne',
      },
      {
        id: product3Id,
        slug: 'quan-culottes-linen-kem',
        name: 'Quần Culottes Linen Kem',
        price: 1_590_000,
        variantId: variant3Id,
        colorName: 'Kem Cát',
      },
    ];

    for (const p of seedProducts) {
      await db.query(
        `INSERT INTO products (
           id, category_id, slug, name, subtitle, description, fabric_composition,
           min_price_vnd, stock_status_summary, status, is_active
         ) VALUES (
           $1, $2, $3, $4, 'Thiết kế cao cấp', 'Mô tả sản phẩm kiểm thử',
           '100% Linen hữu cơ', $5, 'IN_STOCK', 'PUBLISHED', TRUE
         )`,
        [p.id, categoryId, p.slug, p.name, p.price],
      );

      await db.query(
        `INSERT INTO product_variants (id, product_id, color_name, color_hex)
         VALUES ($1, $2, $3, '#EFE7DA')`,
        [p.variantId, p.id, p.colorName],
      );
    }

    await db.query(
      `INSERT INTO skus (
         id, variant_id, sku_code, size_code, base_price_vnd, cost_price_vnd, in_stock
       ) VALUES
         ($1, $5, 'TV-LN-TRG-M', 'M', 1850000, 620000, TRUE),
         ($2, $5, 'TV-LN-TRG-XL', 'XL', 1850000, 620000, TRUE),
         ($3, $6, 'TV-SLK-CHP-S', 'S', 3290000, 1150000, TRUE),
         ($4, $7, 'TV-CL-KEM-M', 'M', 1590000, 510000, TRUE)`,
      [sku1MId, sku1XLId, sku2SId, sku3MId, variant1Id, variant2Id, variant3Id],
    );

    const mockDbService = {
      getClient: async () => db,
    } as unknown as CatalogDbService;

    const config = createTestConfig();
    service = new ChannelListingsService(config, mockDbService);
    controller = new ChannelListingsController(config, service);
  }, 120_000);

  afterAll(async () => {
    await db.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('supports idempotent CRUD upserts by (product_id, sku_id), hydrates metadata without Layer-5 cost fields, and deletes cleanly', async () => {
    // 1. Product-level upsert (skuId = null)
    const createdSpu = await service.upsertChannelListing(
      {
        productId: product1Id,
        storefrontUrl: '/san-pham/ao-so-mi-linen-trang-tryvibe',
        shopeeUrl: 'https://shopee.vn/ao-so-mi-linen-trang-i.1001.2002',
        lazadaUrl: 'https://www.lazada.vn/products/ao-so-mi-linen-i9988.html',
        tiktokShopProductId: '1729384756000001',
        isActive: true,
      },
      'ops-admin@tryvibe.vn',
    );
    CatalogChannelListingSchema.parse(createdSpu);
    expect(createdSpu.productId).toBe(product1Id);
    expect(createdSpu.skuId).toBeNull();
    expect(createdSpu.productName).toBe('Áo Sơ Mi Linen Trắng TryVibe');
    expect(createdSpu.updatedBy).toBe('ops-admin@tryvibe.vn');

    // Layer-5 strict guard: ZERO cost/supplier fields
    const serialized = JSON.stringify(createdSpu);
    expect(serialized).not.toContain('costPriceVnd');
    expect(serialized).not.toContain('cost_price_vnd');
    expect(serialized).not.toContain('supplierId');

    // 2. Idempotent re-upsert for same (product1Id, skuId: null) updates in place
    const updatedSpu = await service.upsertChannelListing(
      {
        productId: product1Id,
        storefrontUrl: 'https://tryvibe.vn/san-pham/ao-so-mi-linen-trang-tryvibe',
        shopeeUrl: 'https://shopee.vn/ao-so-mi-linen-trang-v2-i.1001.2003',
        lazadaUrl: 'https://www.lazada.vn/products/ao-so-mi-linen-v2-i9988.html',
        tiktokShopProductId: '1729384756000002',
        isActive: true,
      },
      'catalog-lead@tryvibe.vn',
    );
    expect(updatedSpu.id).toBe(createdSpu.id);
    expect(updatedSpu.shopeeUrl).toBe(
      'https://shopee.vn/ao-so-mi-linen-trang-v2-i.1001.2003',
    );
    expect(updatedSpu.updatedBy).toBe('catalog-lead@tryvibe.vn');

    // 3. SKU-level upsert coexists alongside product-level listing and auto-resolves variantId
    const createdSku = await service.upsertChannelListing(
      {
        productId: product1Id,
        skuId: sku1MId,
        storefrontUrl: '/san-pham/ao-so-mi-linen-trang-tryvibe?size=M',
        shopeeUrl: 'https://shopee.vn/ao-so-mi-linen-trang-size-m-i.1001.3001',
        lazadaUrl: null,
        tiktokShopProductId: '1729384756000010',
        isActive: true,
      },
      'ops-admin@tryvibe.vn',
    );
    expect(createdSku.id).not.toBe(createdSpu.id);
    expect(createdSku.skuId).toBe(sku1MId);
    expect(createdSku.variantId).toBe(variant1Id);
    expect(createdSku.skuCode).toBe('TV-LN-TRG-M');
    expect(createdSku.sizeCode).toBe('M');
    expect(createdSku.colorName).toBe('Trắng Ngà');

    // Re-upsert same (product1Id, sku1MId) keeps same ID
    const updatedSku = await service.upsertChannelListing({
      productId: product1Id,
      skuId: sku1MId,
      storefrontUrl: '/san-pham/ao-so-mi-linen-trang-tryvibe?size=M',
      shopeeUrl: 'https://shopee.vn/ao-so-mi-linen-trang-size-m-i.1001.3001',
      lazadaUrl: 'https://www.lazada.vn/products/ao-so-mi-linen-size-m.html',
      tiktokShopProductId: '1729384756000010',
      isActive: true,
    });
    expect(updatedSku.id).toBe(createdSku.id);
    expect(updatedSku.lazadaUrl).toBe(
      'https://www.lazada.vn/products/ao-so-mi-linen-size-m.html',
    );

    // 4. Rejects mismatched SKU belonging to another product
    await expect(
      service.upsertChannelListing({
        productId: product1Id,
        skuId: sku2SId,
        storefrontUrl: '/san-pham/wrong',
      }),
    ).rejects.toThrow(BadRequestException);

    // 5. Create temporary listing & delete it cleanly
    const tempListing = await service.upsertChannelListing({
      productId: product3Id,
      skuId: sku3MId,
      storefrontUrl: '/san-pham/quan-culottes-linen-kem',
      isActive: false,
    });
    const deleted = await service.deleteChannelListing(tempListing.id);
    expect(deleted).toEqual({ deleted: true, id: tempListing.id });

    await expect(service.deleteChannelListing(tempListing.id)).rejects.toThrow(
      NotFoundException,
    );
  });

  it('rejects Open-Redirect and disallowed URLs with 400 BadRequestException', async () => {
    // Disallowed external Shopee host
    await expect(
      service.upsertChannelListing({
        productId: product1Id,
        shopeeUrl: 'https://evil.example/phish',
      }),
    ).rejects.toThrow(BadRequestException);

    // Subdomain spoofing attack
    await expect(
      service.upsertChannelListing({
        productId: product1Id,
        shopeeUrl: 'https://shopee.vn.attacker.com/product',
      }),
    ).rejects.toThrow(BadRequestException);

    // Embedded credentials in URL
    await expect(
      service.upsertChannelListing({
        productId: product1Id,
        lazadaUrl: 'https://user:pass@lazada.vn/item',
      }),
    ).rejects.toThrow(BadRequestException);

    // javascript: protocol
    await expect(
      service.upsertChannelListing({
        productId: product1Id,
        storefrontUrl: 'javascript:alert(1)',
      }),
    ).rejects.toThrow(BadRequestException);

    // Protocol-relative redirect
    await expect(
      service.upsertChannelListing({
        productId: product1Id,
        storefrontUrl: '//evil.example/steal',
      }),
    ).rejects.toThrow(BadRequestException);

    // Backslash path confusion redirect
    await expect(
      service.upsertChannelListing({
        productId: product1Id,
        storefrontUrl: '/\\evil.example/steal',
      }),
    ).rejects.toThrow(BadRequestException);

    // Disallowed absolute storefront domain
    await expect(
      service.upsertChannelListing({
        productId: product1Id,
        storefrontUrl: 'https://phishing-tryvibe.com/san-pham/ao',
      }),
    ).rejects.toThrow(BadRequestException);

    // External URL stuffed into tiktokShopProductId
    await expect(
      service.upsertChannelListing({
        productId: product1Id,
        tiktokShopProductId: 'https://tiktok.com/shop/12345',
      }),
    ).rejects.toThrow(BadRequestException);

    // Disallowed publicBaseUrl in lookup
    await expect(
      service.lookupAvailableChannelLinks({
        productIds: [product1Id],
        publicBaseUrl: 'https://evil.example',
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('supports server-side pagination, search, productId filter, activeOnly filter, and safe page clamping', async () => {
    await service.upsertChannelListing({
      productId: product2Id,
      skuId: sku2SId,
      storefrontUrl: '/san-pham/dam-lua-satin-co-do',
      shopeeUrl: 'https://shopee.vn/dam-lua-satin-co-do-i.2001.9001',
      tiktokShopProductId: '1729384756000222',
      isActive: true,
    });
    await service.upsertChannelListing({
      productId: product3Id,
      storefrontUrl: '/san-pham/quan-culottes-linen-kem',
      isActive: false,
    });

    // Total listings currently: product1 SPU, product1 sku1M, product2 sku2S, product3 SPU = 4
    const page1 = await service.listChannelListings({ page: 1, limit: 2 });
    expect(page1.total).toBe(4);
    expect(page1.page).toBe(1);
    expect(page1.limit).toBe(2);
    expect(page1.totalPages).toBe(2);
    expect(page1.items).toHaveLength(2);

    const page2 = await service.listChannelListings({ page: 2, limit: 2 });
    expect(page2.items).toHaveLength(2);
    expect(page2.items[0]!.id).not.toBe(page1.items[0]!.id);

    // Out-of-bounds page clamps cleanly to last valid page (no phantom empty page)
    const clamped = await service.listChannelListings({ page: 99, limit: 2 });
    expect(clamped.page).toBe(2);
    expect(clamped.items).toHaveLength(2);

    // activeOnly filter excludes product3 inactive listing
    const activeOnly = await service.listChannelListings({
      activeOnly: true,
      limit: 20,
    });
    expect(activeOnly.total).toBe(3);
    expect(activeOnly.items.every((i) => i.isActive)).toBe(true);

    // productId filter
    const byProduct = await service.listChannelListings({
      productId: product1Id,
    });
    expect(byProduct.total).toBe(2);
    expect(byProduct.items.every((i) => i.productId === product1Id)).toBe(true);

    // skuId filter (valid UUID and non-UUID safe empty page)
    const bySku = await service.listChannelListings({ skuId: sku1MId });
    expect(bySku.total).toBe(1);
    expect(bySku.items[0]!.skuId).toBe(sku1MId);

    const byInvalidSku = await service.listChannelListings({
      skuId: 'not-a-valid-sku-uuid',
    });
    expect(byInvalidSku.total).toBe(0);
    expect(byInvalidSku.items).toEqual([]);

    // isActive boolean filter (both true and false)
    const isActiveTrue = await service.listChannelListings({ isActive: true });
    expect(isActiveTrue.total).toBe(3);
    expect(isActiveTrue.items.every((i) => i.isActive)).toBe(true);

    const isActiveFalse = await service.listChannelListings({
      isActive: false,
    });
    expect(isActiveFalse.total).toBe(1);
    expect(isActiveFalse.items[0]!.productId).toBe(product3Id);
    expect(isActiveFalse.items[0]!.isActive).toBe(false);

    // search filter by SKU code or product name
    const bySearch = await service.listChannelListings({
      search: 'TV-SLK-CHP-S',
    });
    expect(bySearch.total).toBe(1);
    expect(bySearch.items[0]!.skuId).toBe(sku2SId);

    // Invalid UUID productId returns empty safely without 500
    const invalidFilter = await service.listChannelListings({
      productId: 'not-a-uuid',
    });
    expect(invalidFilter.total).toBe(0);
    expect(invalidFilter.items).toEqual([]);
  });

  it('hides links automatically for out-of-stock SKUs, creates/reuses deterministic shortlinks for STOREFRONT/SHOPEE/LAZADA, and enforces TIKTOK_SHOP no-external-URL policy', async () => {
    // Request sku1M (in stock = 5) AND sku1XL (out of stock = 0, falls back to product1 SPU listing)
    const lookup = await service.lookupAvailableChannelLinks({
      skuIds: [sku1MId, sku1XLId],
      stockBySkuId: {
        [sku1MId]: 5,
        [sku1XLId]: 0,
      },
      sourceChannel: 'zalo oa',
      sourceSessionId: 'sess-zalo-001',
      publicBaseUrl: 'https://tryvibe.vn',
    });

    ChannelListingLookupResponseSchema.parse(lookup);
    expect(lookup.sourceChannel).toBe(O2OInteractionChannel.ZALO_OA);
    expect(lookup.totalRequestedSkus).toBe(2);
    expect(lookup.inStockCount).toBe(1);
    expect(lookup.hiddenOutOfStockCount).toBe(1);
    expect(lookup.externalUrlsStripped).toBe(false);

    const inStockItem = lookup.items.find((i) => i.skuId === sku1MId)!;
    expect(inStockItem.inStock).toBe(true);
    expect(inStockItem.availableQty).toBe(5);
    expect(inStockItem.linksHiddenDueToOutOfStock).toBe(false);
    expect(inStockItem.storefrontUrl).toBe(
      '/san-pham/ao-so-mi-linen-trang-tryvibe?size=M',
    );
    expect(inStockItem.shopeeUrl).toBe(
      'https://shopee.vn/ao-so-mi-linen-trang-size-m-i.1001.3001',
    );
    expect(inStockItem.lazadaUrl).toBe(
      'https://www.lazada.vn/products/ao-so-mi-linen-size-m.html',
    );
    // TikTok Shop product ID returned cleanly WITHOUT generating a shortlink for TIKTOK_SHOP
    expect(inStockItem.tiktokShopProductId).toBe('1729384756000010');
    expect(inStockItem.shortlinks).toHaveLength(3);
    expect(inStockItem.shortlinks.map((s) => s.targetChannel).sort()).toEqual([
      ChannelShortlinkTargetChannel.LAZADA,
      ChannelShortlinkTargetChannel.SHOPEE,
      ChannelShortlinkTargetChannel.STOREFRONT,
    ]);
    const storefrontSl = inStockItem.shortlinks.find(
      (s) => s.targetChannel === ChannelShortlinkTargetChannel.STOREFRONT,
    )!;
    expect(storefrontSl.targetUrl).toBe(
      'https://tryvibe.vn/san-pham/ao-so-mi-linen-trang-tryvibe?size=M',
    );
    expect(storefrontSl.shortUrl).toBe(`https://tryvibe.vn/go/${storefrontSl.code}`);

    // Out-of-stock SKU has ALL links & shortlinks hidden
    const outOfStockItem = lookup.items.find((i) => i.skuId === sku1XLId)!;
    expect(outOfStockItem.inStock).toBe(false);
    expect(outOfStockItem.availableQty).toBe(0);
    expect(outOfStockItem.linksHiddenDueToOutOfStock).toBe(true);
    expect(outOfStockItem.storefrontUrl).toBeNull();
    expect(outOfStockItem.shopeeUrl).toBeNull();
    expect(outOfStockItem.lazadaUrl).toBeNull();
    expect(outOfStockItem.tiktokShopProductId).toBeNull();
    expect(outOfStockItem.shortlinks).toEqual([]);

    // Re-calling lookup returns the EXACT same deterministic shortlink codes
    const lookupRepeat = await service.lookupAvailableChannelLinks({
      skuIds: [sku1MId],
      stockBySkuId: { [sku1MId]: 3 },
      sourceChannel: O2OInteractionChannel.ZALO_OA,
      publicBaseUrl: 'https://tryvibe.vn',
    });
    expect(
      lookupRepeat.items[0]!.shortlinks.map((s) => s.code).sort(),
    ).toEqual(inStockItem.shortlinks.map((s) => s.code).sort());

    // TIKTOK_SHOP sourceChannel strictly strips external URLs & shortlinks while preserving tiktokShopProductId
    const tiktokLookup = await service.lookupAvailableChannelLinks({
      skuIds: [sku1MId],
      stockBySkuId: { [sku1MId]: 5 },
      sourceChannel: 'tiktok',
    });
    ChannelListingLookupResponseSchema.parse(tiktokLookup);
    expect(tiktokLookup.sourceChannel).toBe(O2OInteractionChannel.TIKTOK_SHOP);
    expect(tiktokLookup.externalUrlsStripped).toBe(true);
    expect(tiktokLookup.items[0]!.storefrontUrl).toBeNull();
    expect(tiktokLookup.items[0]!.shopeeUrl).toBeNull();
    expect(tiktokLookup.items[0]!.lazadaUrl).toBeNull();
    expect(tiktokLookup.items[0]!.shortlinks).toEqual([]);
    expect(tiktokLookup.items[0]!.tiktokShopProductId).toBe('1729384756000010');

    // SHOPEE_SHOP sourceChannel also enforces zero external URLs
    const shopeeLookup = await service.lookupAvailableChannelLinks({
      skuIds: [sku1MId],
      stockBySkuId: { [sku1MId]: 5 },
      sourceChannel: 'shopee',
    });
    expect(shopeeLookup.sourceChannel).toBe(O2OInteractionChannel.SHOPEE_SHOP);
    expect(shopeeLookup.externalUrlsStripped).toBe(true);
    expect(shopeeLookup.items[0]!.shortlinks).toEqual([]);
    expect(shopeeLookup.items[0]!.storefrontUrl).toBeNull();
  });

  it('resolves shortlinks with atomic click counting, blocks tampered Open-Redirect rows, and aggregates analytics', async () => {
    const messengerLookup = await service.lookupAvailableChannelLinks({
      skuIds: [sku2SId],
      stockBySkuId: { [sku2SId]: 8 },
      sourceChannel: 'messenger',
      sourceSessionId: 'sess-fb-777',
    });
    const shopeeShortlink = messengerLookup.items[0]!.shortlinks.find(
      (s) => s.targetChannel === ChannelShortlinkTargetChannel.SHOPEE,
    )!;
    expect(shopeeShortlink.shortUrl).toBe(`/go/${shopeeShortlink.code}`);
    expect(shopeeShortlink.clickCount).toBe(0);

    // Concurrent resolution atomically increments click_count 5 times without lost updates
    const resolvedBatch = await Promise.all(
      Array.from({ length: 5 }, () =>
        service.resolveShortlink(shopeeShortlink.code),
      ),
    );
    const counts = resolvedBatch.map((r) => r.clickCount).sort((a, b) => a - b);
    expect(counts).toEqual([1, 2, 3, 4, 5]);
    expect(resolvedBatch[0]!.targetUrl).toBe(
      'https://shopee.vn/dam-lua-satin-co-do-i.2001.9001',
    );
    expect(resolvedBatch[0]!.sourceChannel).toBe(
      O2OInteractionChannel.FACEBOOK_MESSENGER,
    );
    expect(resolvedBatch[0]!.lastClickedAt).toBeTruthy();

    // Re-running lookup preserves accumulated click_count!
    const afterClicksLookup = await service.lookupAvailableChannelLinks({
      skuIds: [sku2SId],
      stockBySkuId: { [sku2SId]: 8 },
      sourceChannel: O2OInteractionChannel.FACEBOOK_MESSENGER,
    });
    const reused = afterClicksLookup.items[0]!.shortlinks.find(
      (s) => s.code === shopeeShortlink.code,
    )!;
    expect(reused.clickCount).toBe(5);

    // Unknown or malformed shortlink codes
    await expect(service.resolveShortlink('ab')).rejects.toThrow(
      BadRequestException,
    );
    await expect(service.resolveShortlink('tv_nonexistent99')).rejects.toThrow(
      NotFoundException,
    );

    // Defense-in-depth: directly inject a tampered Open-Redirect row in DB -> resolve MUST reject with 400 and NOT increment clicks!
    const poisonedCode = 'tv_evilRedir01';
    await db.query(
      `INSERT INTO channel_shortlinks (
         code, product_id, sku_id, target_channel, target_url, source_channel, click_count
       ) VALUES ($1, $2::uuid, $3::uuid, 'SHOPEE', 'https://evil.example/phish', 'WEB_STOREFRONT', 0)`,
      [poisonedCode, product2Id, sku2SId],
    );
    await expect(service.resolveShortlink(poisonedCode)).rejects.toThrow(
      BadRequestException,
    );
    const poisonedCheck = await db.query<{ click_count: number }>(
      'SELECT click_count FROM channel_shortlinks WHERE code = $1',
      [poisonedCode],
    );
    expect(Number(poisonedCheck.rows[0]?.click_count)).toBe(0);
    await db.query('DELETE FROM channel_shortlinks WHERE code = $1', [
      poisonedCode,
    ]);

    // Analytics aggregation + pagination + filters
    const allStats = await service.getShortlinkStats({ page: 1, limit: 2 });
    ChannelShortlinkStatsSchema.parse(allStats);
    expect(allStats.totalShortlinks).toBeGreaterThanOrEqual(5);
    expect(allStats.totalClicks).toBe(5);
    expect(
      allStats.clicksBySourceChannel[O2OInteractionChannel.FACEBOOK_MESSENGER],
    ).toBe(5);
    expect(
      allStats.clicksByTargetChannel[ChannelShortlinkTargetChannel.SHOPEE],
    ).toBe(5);
    expect(allStats.items).toHaveLength(2);
    expect(allStats.topShortlinks[0]!.code).toBe(shopeeShortlink.code);
    expect(allStats.topShortlinks[0]!.clickCount).toBe(5);

    const filteredStats = await service.getShortlinkStats({
      sourceChannel: 'messenger',
      targetChannel: 'SHOPEE',
      productId: product2Id,
      page: 1,
      limit: 10,
    });
    expect(filteredStats.totalShortlinks).toBe(1);
    expect(filteredStats.totalClicks).toBe(5);
    expect(
      filteredStats.items.every(
        (s) =>
          s.productId === product2Id &&
          s.sourceChannel === O2OInteractionChannel.FACEBOOK_MESSENGER &&
          s.targetChannel === ChannelShortlinkTargetChannel.SHOPEE,
      ),
    ).toBe(true);

    const storefrontOnlyStats = await service.getShortlinkStats({
      targetChannel: 'STOREFRONT',
      productId: product2Id,
    });
    expect(storefrontOnlyStats.totalShortlinks).toBe(1);
    expect(storefrontOnlyStats.totalClicks).toBe(0);
    expect(storefrontOnlyStats.items[0]!.targetChannel).toBe(
      ChannelShortlinkTargetChannel.STOREFRONT,
    );

    const unknownTargetStats = await service.getShortlinkStats({
      targetChannel: 'UNKNOWN_CHANNEL',
    });
    expect(unknownTargetStats.totalShortlinks).toBe(0);
    expect(unknownTargetStats.items).toEqual([]);
  });

  it('enforces constant-time internal secret on controller routes (supporting both x-internal-secret and x-internal-service-secret)', async () => {
    // Missing or invalid secret -> 403 Forbidden
    await expect(controller.listChannelListings({}, {})).rejects.toThrow(
      ForbiddenException,
    );
    await expect(
      controller.listChannelListings({}, { 'x-internal-secret': 'wrong-secret' }),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      controller.resolveShortlink('tv_12345678', {
        'x-internal-service-secret': 'wrong-secret',
      }),
    ).rejects.toThrow(ForbiddenException);

    // Valid x-internal-secret works (including skuId & isActive query forwarding)
    const listRes = await controller.listChannelListings(
      { page: '1', limit: '10', activeOnly: 'true' },
      authHeaders,
    );
    expect(listRes.success).toBe(true);
    expect(listRes.data!.total).toBe(3);

    const inactiveViaController = await controller.listChannelListings(
      { page: '1', limit: '10', isActive: 'false' },
      altAuthHeaders,
    );
    expect(inactiveViaController.success).toBe(true);
    expect(inactiveViaController.data!.total).toBe(1);
    expect(inactiveViaController.data!.items[0]!.isActive).toBe(false);

    const skuViaController = await controller.listChannelListings(
      { skuId: sku1MId },
      altAuthHeaders,
    );
    expect(skuViaController.success).toBe(true);
    expect(skuViaController.data!.total).toBe(1);
    expect(skuViaController.data!.items[0]!.skuId).toBe(sku1MId);

    // Valid x-internal-service-secret (used by BFF) works for PUT, lookup, resolve, stats, DELETE
    const putRes = await controller.upsertChannelListing(
      {
        productId: product3Id,
        skuId: sku3MId,
        storefrontUrl: '/san-pham/quan-culottes-linen-kem',
        shopeeUrl: 'https://shopee.vn/quan-culottes-linen-kem-i.3001.4001',
        lazadaUrl: '',
        tiktokShopProductId: '',
        isActive: true,
      },
      { ...altAuthHeaders, 'x-user-email': 'bff-operator@tryvibe.vn' },
    );
    expect(putRes.success).toBe(true);
    expect(putRes.data!.lazadaUrl).toBeNull();
    expect(putRes.data!.tiktokShopProductId).toBeNull();
    expect(putRes.data!.updatedBy).toBe('bff-operator@tryvibe.vn');

    const lookupRes = await controller.lookupAvailableChannelLinks(
      {
        skuIds: [sku3MId],
        stockBySkuId: { [sku3MId]: 4 },
        sourceChannel: 'WEB_STOREFRONT',
      },
      altAuthHeaders,
    );
    expect(lookupRes.success).toBe(true);
    const code = lookupRes.data!.items[0]!.shortlinks[0]!.code;

    const resolveRes = await controller.resolveShortlink(code, altAuthHeaders);
    expect(resolveRes.success).toBe(true);
    expect(resolveRes.data!.clickCount).toBe(1);

    const statsRes = await controller.getShortlinkStats(
      {
        productId: product3Id,
        targetChannel: 'STOREFRONT',
        page: '1',
        limit: '10',
      },
      altAuthHeaders,
    );
    expect(statsRes.success).toBe(true);
    expect(statsRes.data!.totalShortlinks).toBe(1);
    expect(statsRes.data!.totalClicks).toBe(1);
    expect(statsRes.data!.items[0]!.targetChannel).toBe(
      ChannelShortlinkTargetChannel.STOREFRONT,
    );

    const deleteRes = await controller.deleteChannelListing(
      putRes.data!.id,
      altAuthHeaders,
    );
    expect(deleteRes.success).toBe(true);
    expect(deleteRes.data!.deleted).toBe(true);
  });

  it('persists shopeeItemId/shopeeModelId/tiktokShopSkuId and resolves marketplace lookup via IDs, productUrl, and case-insensitive skuCode fallback', async () => {
    await db.query(
      `UPDATE product_variants SET lookbook_main_url = 'https://cdn.tryvibe.vn/lookbook/linen-white.webp' WHERE id = $1::uuid`,
      [variant1Id],
    );

    const upserted = await controller.upsertChannelListing(
      {
        productId: product1Id,
        skuId: sku1MId,
        storefrontUrl: '/san-pham/ao-so-mi-linen-trang-tryvibe?size=M',
        shopeeUrl: 'https://shopee.vn/ao-so-mi-linen-trang-size-m-i.1001.3001',
        shopeeItemId: '3001',
        shopeeModelId: '990011',
        tiktokShopProductId: '1729384756000010',
        tiktokShopSkuId: '880022',
        isActive: true,
      },
      authHeaders,
    );
    expect(upserted.data).toMatchObject({
      productId: product1Id,
      skuId: sku1MId,
      shopeeItemId: '3001',
      shopeeModelId: '990011',
      tiktokShopProductId: '1729384756000010',
      tiktokShopSkuId: '880022',
    });

    const filteredList = await controller.listChannelListings(
      { shopeeItemId: '3001', shopeeModelId: '990011' },
      authHeaders,
    );
    expect(filteredList.data!.total).toBe(1);
    expect(filteredList.data!.items[0]!.tiktokShopSkuId).toBe('880022');

    // 1. Lookup by Shopee item + model ID
    const byShopee = await controller.lookupAvailableChannelLinks(
      { shopeeItemId: '3001', shopeeModelId: '990011' },
      authHeaders,
    );
    expect(byShopee.data).toMatchObject({
      matched: true,
      matchedBy: 'SHOPEE_MODEL_ID',
      productId: product1Id,
      productName: 'Áo Sơ Mi Linen Trắng TryVibe',
      categoryId,
      variantId: variant1Id,
      colorName: 'Trắng Ngà',
      skuId: sku1MId,
      skuCode: 'TV-LN-TRG-M',
      sizeCode: 'M',
      salePriceVnd: 1_850_000,
      unitCostVnd: 620_000,
      imageUrl: 'https://cdn.tryvibe.vn/lookbook/linen-white.webp',
    });

    // 2. Lookup by TikTok Shop product + SKU ID
    const byTiktok = await controller.lookupAvailableChannelLinks(
      { tiktokShopProductId: '1729384756000010', tiktokShopSkuId: '880022' },
      authHeaders,
    );
    expect(byTiktok.data).toMatchObject({
      matched: true,
      matchedBy: 'TIKTOK_SKU_ID',
      skuId: sku1MId,
      skuCode: 'TV-LN-TRG-M',
    });

    // 3. Fallback to case-insensitive seller SKU match when marketplace IDs are absent/unmapped
    const bySkuFallback = await controller.lookupAvailableChannelLinks(
      { shopeeItemId: '99999999', skuCode: 'tv-slk-chp-s' },
      authHeaders,
    );
    expect(bySkuFallback.data).toMatchObject({
      matched: true,
      matchedBy: 'SKU_CODE',
      productId: product2Id,
      variantId: variant2Id,
      skuId: sku2SId,
      skuCode: 'TV-SLK-CHP-S',
      sizeCode: 'S',
      salePriceVnd: 3_290_000,
      unitCostVnd: 1_150_000,
    });
  });
});
