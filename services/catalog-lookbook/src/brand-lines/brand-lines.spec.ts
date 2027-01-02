import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { NotFoundException } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  BrandCopyrightStatus,
  BrandDtoSchema,
  BrandProductLineDtoSchema,
  BrandProductLineStatus,
  BrandType,
  CopyrightReadinessStatus,
  DEFAULT_ATELIER_BRAND_ID,
  DEFAULT_ATELIER_BRAND_SLUG,
  DEFAULT_YAME_NON_BRANDED_LINE_ID,
  DEFAULT_YAME_NON_BRANDED_LINE_SLUG,
  DEFAULT_YAME_SEVENTY_SEVEN_LINE_ID,
  DEFAULT_YAME_SEVENTY_SEVEN_LINE_SLUG,
  DEFAULT_YAME_THE_CEO_LINE_ID,
  DEFAULT_YAME_THE_CEO_LINE_SLUG,
  DEFAULT_YAME_Y2010_LINE_ID,
  DEFAULT_YAME_Y2010_LINE_SLUG,
  ProductLineMerchandisingReadinessDtoSchema,
  SizeCode,
  StorefrontBrandLineDetailDtoSchema,
  StorefrontBrandOverviewDtoSchema,
  TryOnGarmentCategory,
} from '@atelier/contracts';
import { createIsolatedPgClient, type AtelierDbClient } from '@atelier/db-client';
import type { CatalogLookbookConfig } from '../config/env';
import type { CatalogDbService } from '../db/catalog-db.service';
import { CatalogService } from '../catalog/catalog.service';
import {
  toMeiliDocument,
  type MeilisearchService,
} from '../search/meilisearch.service';
import { ensureBrandsAndProductLinesSeeded } from '../seed/catalog-seed';
import { BrandLinesController } from './brand-lines.controller';
import { BrandLinesService } from './brand-lines.service';

function createTestConfig(): CatalogLookbookConfig {
  return {
    serviceName: '@atelier/catalog-lookbook',
    boundedContext: 'catalog-lookbook',
    port: 4002,
    nodeEnv: 'test',
    database: {
      envVar: 'CATALOG_DATABASE_URL',
      url: 'postgresql://svc_catalog:test@127.0.0.1:5432/catalog_brand_lines_test',
      configured: false,
      targetDatabase: 'catalog_brand_lines_test',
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
      internalServiceSecret: 'test-internal-secret',
      redisUrl: 'redis://127.0.0.1:6379',
      rabbitmqConfigured: false,
    },
  };
}

interface SeedProductRowInput {
  id: string;
  slug: string;
  name: string;
  fabricComposition: string;
  isTryonEnabled: boolean;
  tryonCategory: TryOnGarmentCategory;
  priceVnd: number;
  costVnd: number;
}

describe('Brand & Product Line Merchandising + Copyright Licensing + Public Vitrine (Real PGlite)', () => {
  let db: AtelierDbClient;
  let dataDir: string;
  let catalogService: CatalogService;
  let brandLinesService: BrandLinesService;
  let brandLinesController: BrandLinesController;
  let syncProductsSpy: ReturnType<typeof vi.fn>;

  const catId = crypto.randomUUID();
  const seededProducts: SeedProductRowInput[] = [
    // 6 Non Branded Men's VTON-enabled designs
    {
      id: crypto.randomUUID(),
      slug: 'ao-thun-nam-coolmax-co-tron',
      name: 'Áo Thun Nam Cổ Tròn Coolmax',
      fabricComposition: '65% Compact Cotton · 30% Coolmax · 5% Spandex',
      isTryonEnabled: true,
      tryonCategory: TryOnGarmentCategory.UPPER,
      priceVnd: 177_000,
      costVnd: 68_000,
    },
    {
      id: crypto.randomUUID(),
      slug: 'quan-short-nam-kaki-co-gian',
      name: 'Quần Short Nam Kaki Cotton Co Giãn',
      fabricComposition: '97% Cotton Twill · 3% Spandex',
      isTryonEnabled: true,
      tryonCategory: TryOnGarmentCategory.LOWER,
      priceVnd: 197_000,
      costVnd: 74_000,
    },
    {
      id: crypto.randomUUID(),
      slug: 'ao-thun-nam-basic-supima',
      name: 'Áo Thun Nam Supima Minimal',
      fabricComposition: '100% Supima Cotton 220gsm',
      isTryonEnabled: true,
      tryonCategory: TryOnGarmentCategory.UPPER,
      priceVnd: 197_000,
      costVnd: 75_000,
    },
    {
      id: crypto.randomUUID(),
      slug: 'ao-thun-nam-longsleeve-essential',
      name: 'Áo Thun Nam Tay Dài Essential',
      fabricComposition: '100% Compact Cotton 230gsm',
      isTryonEnabled: true,
      tryonCategory: TryOnGarmentCategory.UPPER,
      priceVnd: 257_000,
      costVnd: 96_000,
    },
    {
      id: crypto.randomUUID(),
      slug: 'quan-kaki-nam-ong-suong-basic',
      name: 'Quần Kaki Nam Ống Suông Basic',
      fabricComposition: '98% Cotton Twill · 2% Spandex',
      isTryonEnabled: true,
      tryonCategory: TryOnGarmentCategory.LOWER,
      priceVnd: 327_000,
      costVnd: 124_000,
    },
    {
      id: crypto.randomUUID(),
      slug: 'ao-polo-nam-minimal-pique',
      name: 'Áo Polo Nam Minimal Pique',
      fabricComposition: '95% Cotton Pique · 5% Spandex',
      isTryonEnabled: true,
      tryonCategory: TryOnGarmentCategory.UPPER,
      priceVnd: 257_000,
      costVnd: 95_000,
    },
    // 2 Seventy Seven Active/Tech designs
    {
      id: crypto.randomUUID(),
      slug: 'ao-khoac-gio-nam-truot-nuoc',
      name: 'Áo Khoác Gió Nam 2 Lớp Trượt Nước',
      fabricComposition: '100% Taslan Nylon Water-Repellent',
      isTryonEnabled: true,
      tryonCategory: TryOnGarmentCategory.UPPER,
      priceVnd: 397_000,
      costVnd: 152_000,
    },
    {
      id: crypto.randomUUID(),
      slug: 'quan-dai-nam-jogger-tech-flex',
      name: 'Quần Dài Nam Jogger Tech-Flex',
      fabricComposition: '86% Nylon Tech-Flex · 14% Spandex',
      isTryonEnabled: true,
      tryonCategory: TryOnGarmentCategory.LOWER,
      priceVnd: 277_000,
      costVnd: 105_000,
    },
    // 2 The CEO Office designs
    {
      id: crypto.randomUUID(),
      slug: 'ao-so-mi-nam-oxford-tay-dai',
      name: 'Áo Sơ Mi Nam Oxford Tay Dài',
      fabricComposition: '70% Cotton Oxford · 27% Cool-Poly · 3% Spandex',
      isTryonEnabled: true,
      tryonCategory: TryOnGarmentCategory.UPPER,
      priceVnd: 297_000,
      costVnd: 112_000,
    },
    {
      id: crypto.randomUUID(),
      slug: 'ao-blazer-linen-dang-suong',
      name: 'Áo Khoác Blazer Nam Smart-Casual',
      fabricComposition: '68% Polyester · 29% Rayon · 3% Spandex',
      isTryonEnabled: true,
      tryonCategory: TryOnGarmentCategory.UPPER,
      priceVnd: 547_000,
      costVnd: 245_000,
    },
    // 2 #Y2010 Streetwear designs
    {
      id: crypto.randomUUID(),
      slug: 'ao-khoac-bomber-nam-du-2-lop',
      name: 'Áo Khoác Bomber Nam Khóa YKK',
      fabricComposition: '100% Poly-Twill 275gsm',
      isTryonEnabled: true,
      tryonCategory: TryOnGarmentCategory.UPPER,
      priceVnd: 497_000,
      costVnd: 185_000,
    },
    {
      id: crypto.randomUUID(),
      slug: 'quan-dai-nam-cargo-ripstop',
      name: 'Quần Dài Nam Cargo Ripstop',
      fabricComposition: '97% Cotton Ripstop · 3% Spandex',
      isTryonEnabled: true,
      tryonCategory: TryOnGarmentCategory.LOWER,
      priceVnd: 327_000,
      costVnd: 125_000,
    },
  ];

  beforeAll(async () => {
    const uniqueDbName = `catalog_bl_${crypto.randomBytes(4).toString('hex')}`;
    const tempBase = path.resolve(__dirname, '../../../../.project-data/tmp');
    fs.mkdirSync(tempBase, { recursive: true });

    db = await createIsolatedPgClient({
      databaseUrl: `postgresql://svc_catalog:test@127.0.0.1:5432/${uniqueDbName}`,
      dbName: uniqueDbName,
      forcePglite: true,
      dataDirRoot: tempBase,
    });
    dataDir = db.dataDir ?? path.join(tempBase, uniqueDbName);

    const schemaSql = fs.readFileSync(
      path.resolve(__dirname, '../db/schema.sql'),
      'utf8',
    );
    // Execute schema.sql TWICE to prove 100% DDL + seed idempotency
    await db.exec(schemaSql);
    await db.exec(schemaSql);

    await db.query(
      `INSERT INTO categories (id, slug, name, description, sort_order, is_active)
       VALUES ($1, 'thiet-ke-tryvibe', 'Thiết Kế TryVibe', 'Danh mục kiểm thử dòng sản phẩm', 1, TRUE)`,
      [catId],
    );

    for (let i = 0; i < seededProducts.length; i += 1) {
      const p = seededProducts[i]!;
      const variantId = crypto.randomUUID();
      const skuSId = crypto.randomUUID();
      const skuMId = crypto.randomUUID();

      await db.query(
        `INSERT INTO products (
           id, category_id, slug, name, subtitle, description, fabric_composition,
           is_tryon_enabled, tryon_garment_category, tryon_flat_asset_url,
           min_price_vnd, stock_status_summary, status, is_active
         ) VALUES (
           $1, $2, $3, $4, 'Thiết kế may sẵn chuẩn phom Việt', 'Mô tả sản phẩm TryVibe', $5,
           $6, $7, $8,
           $9, 'IN_STOCK', 'PUBLISHED', TRUE
         )`,
        [
          p.id,
          catId,
          p.slug,
          p.name,
          p.fabricComposition,
          p.isTryonEnabled,
          p.tryonCategory,
          `/images/garments/${p.slug}-flat.webp`,
          p.priceVnd,
        ],
      );

      await db.query(
        `INSERT INTO product_variants (
           id, product_id, color_name, color_family, color_hex,
           lookbook_main_url, tryon_flat_preview_url, rack_front_url
         ) VALUES ($1, $2, 'Kem Ngà', 'Kem', '#EFE7DA', $3, $4, $5)`,
        [
          variantId,
          p.id,
          `/images/lookbook/${p.slug}.webp`,
          `/images/garments/${p.slug}-flat.webp`,
          `/images/rack/${p.slug}-front.webp`,
        ],
      );

      await db.query(
        `INSERT INTO skus (
           id, variant_id, sku_code, size_code, base_price_vnd, sale_price_vnd,
           cost_price_vnd, supplier_id, weight_grams, in_stock, is_returnable
         ) VALUES
           ($1, $3, $4, 'S', $6, NULL, $7, '11111111-1111-4111-8111-111111111101', 320, TRUE, TRUE),
           ($2, $3, $5, 'M', $6, NULL, $7, '11111111-1111-4111-8111-111111111101', 320, TRUE, TRUE)`,
        [
          skuSId,
          skuMId,
          variantId,
          `TV-BL-${i + 1}-S`,
          `TV-BL-${i + 1}-M`,
          p.priceVnd,
          p.costVnd,
        ],
      );
    }

    const mockDbService = {
      getClient: async () => db,
    } as unknown as CatalogDbService;

    syncProductsSpy = vi.fn(async () => true);
    const mockMeili = {
      isHealthy: () => false,
      syncProducts: syncProductsSpy,
      searchProducts: vi.fn(async () => ({
        usedMeilisearch: false,
        hitIds: [],
        totalHits: 0,
        processingTimeMs: 0,
      })),
    } as unknown as MeilisearchService;

    const cfg = createTestConfig();
    catalogService = new CatalogService(cfg, mockDbService, mockMeili);
    brandLinesService = new BrandLinesService(mockDbService, catalogService);
    brandLinesController = new BrandLinesController(cfg, brandLinesService);
  }, 120_000);

  afterAll(async () => {
    await catalogService.onModuleDestroy().catch(() => undefined);
    await db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('seeds primary store brand & 4 YaMe Men’s product lines idempotently and auto-links >= 6 VTON products to non-branded', async () => {
    const firstPass = await ensureBrandsAndProductLinesSeeded(db);
    expect(firstPass.brandsSeeded).toBe(1);
    expect(firstPass.linesSeeded).toBe(7);
    expect(firstPass.productsLinkedToBrand).toBe(seededProducts.length);
    expect(firstPass.productsLinkedToLines).toBe(seededProducts.length);

    // Second pass MUST be 100% idempotent (0 newly linked products, no duplicates)
    const secondPass = await ensureBrandsAndProductLinesSeeded(db);
    expect(secondPass.productsLinkedToBrand).toBe(0);

    const brandsList = await brandLinesService.listAdminBrands();
    const atelierBrand = brandsList.items.find((b) => b.id === DEFAULT_ATELIER_BRAND_ID);
    expect(atelierBrand).toBeDefined();
    expect(atelierBrand?.slug).toBe(DEFAULT_ATELIER_BRAND_SLUG);
    expect(atelierBrand?.brandType).toBe(BrandType.IN_HOUSE_ATELIER);
    expect(BrandDtoSchema.parse(atelierBrand).name).toBe('TryVibe Fashion Store');

    const linesList = await brandLinesService.listAdminProductLines({
      brandId: DEFAULT_ATELIER_BRAND_ID,
    });
    expect(linesList.items.map((l) => l.id)).toEqual(
      expect.arrayContaining([
        DEFAULT_YAME_NON_BRANDED_LINE_ID,
        DEFAULT_YAME_SEVENTY_SEVEN_LINE_ID,
        DEFAULT_YAME_THE_CEO_LINE_ID,
        DEFAULT_YAME_Y2010_LINE_ID,
      ]),
    );

    const nonBrandedLine = linesList.items.find((l) => l.id === DEFAULT_YAME_NON_BRANDED_LINE_ID)!;
    expect(nonBrandedLine.slug).toBe(DEFAULT_YAME_NON_BRANDED_LINE_SLUG);
    expect(nonBrandedLine.code).toBe('YAME-NON-BRANDED');
    expect(nonBrandedLine.copyrightStatus).toBe(CopyrightReadinessStatus.IN_HOUSE_EXEMPT);
    expect(nonBrandedLine.publishedProductCount).toBe(6);
    expect(nonBrandedLine.tryonProductCount).toBe(6);
    BrandProductLineDtoSchema.parse(nonBrandedLine);

    const seventySevenLine = linesList.items.find(
      (l) => l.id === DEFAULT_YAME_SEVENTY_SEVEN_LINE_ID,
    )!;
    expect(seventySevenLine.slug).toBe(DEFAULT_YAME_SEVENTY_SEVEN_LINE_SLUG);
    expect(seventySevenLine.publishedProductCount).toBe(2);

    const ceoLine = linesList.items.find(
      (l) => l.id === DEFAULT_YAME_THE_CEO_LINE_ID,
    )!;
    expect(ceoLine.slug).toBe(DEFAULT_YAME_THE_CEO_LINE_SLUG);
    expect(ceoLine.publishedProductCount).toBe(2);

    const y2010Line = linesList.items.find(
      (l) => l.id === DEFAULT_YAME_Y2010_LINE_ID,
    )!;
    expect(y2010Line.slug).toBe(DEFAULT_YAME_Y2010_LINE_SLUG);
    expect(y2010Line.publishedProductCount).toBe(2);
  });

  it('creates Brand, Copyright, ProductLine (with auto-upsert copyright), assigns products, tracks slugChanged, filters catalog/rack, and populates Meilisearch doc fields', async () => {
    // 1. Create a PARTNER_BRAND
    const partnerBrand = await brandLinesService.createBrand({
      slug: 'gom-bat-trang-studio',
      name: 'Gốm Bát Tràng Studio',
      originCountry: 'Việt Nam',
      brandType: BrandType.PARTNER_BRAND,
      storyVi: 'Thương hiệu hợp tác di sản thủ công Việt Nam.',
      isActive: true,
      sortOrder: 10,
    });
    expect(partnerBrand.slug).toBe('gom-bat-trang-studio');
    expect(partnerBrand.brandType).toBe(BrandType.PARTNER_BRAND);

    // 2. Create a product for this partner brand via CatalogService.createAdminProduct with brandId
    const newProd = await catalogService.createAdminProduct({
      categoryId: catId,
      brandId: partnerBrand.id,
      name: 'Áo Lụa Họa Tiết Lam Ngọc',
      description: 'Thiết kế giới hạn cảm hứng men lam Bát Tràng.',
      fabricComposition: '100% Lụa tơ tằm in thủ công',
      isTryonEnabled: true,
      tryonGarmentCategory: TryOnGarmentCategory.UPPER,
      tryonFlatAssetUrl: '/images/garments/lam-ngoc-flat.webp',
      tryonFlatAspectRatio: '3:4',
      variants: [
        {
          colorName: 'Lam Ngọc',
          colorHex: '#3B5C78',
          lookbookMainUrl: '/images/lookbook/lam-ngoc.webp',
          tryonFlatPreviewUrl: '/images/garments/lam-ngoc-flat.webp',
          rackFrontUrl: '/images/rack/lam-ngoc-front.webp',
          skus: [
            {
              skuCode: 'TV-GBT-LN-M',
              sizeCode: SizeCode.M,
              basePriceVnd: 3_190_000,
              costPriceVnd: 1_050_000,
              inStock: true,
            },
          ],
        },
      ],
    });
    expect(newProd.brandId).toBe(partnerBrand.id);
    expect(newProd.brandSlug).toBe('gom-bat-trang-studio');
    expect(newProd.brandName).toBe('Gốm Bát Tràng Studio');

    // Mark SKU in_stock & publish product so it appears in public queries
    await db.query(
      `UPDATE skus SET in_stock = TRUE
       WHERE variant_id IN (SELECT id FROM product_variants WHERE product_id = $1::uuid)`,
      [newProd.id],
    );
    await catalogService.publishAdminProduct(newProd.id);

    // 3. Create Product Line WITH ngayHetHan and WITHOUT licenseId -> auto-upserts copyright!
    const validExpiry = new Date(Date.now() + 60 * 24 * 60 * 60 * 1000).toISOString();
    const partnerLine = await brandLinesService.createProductLine({
      brandId: partnerBrand.id,
      code: 'GBT-MEN-LAM',
      slug: 'bst-men-lam-di-san',
      nameVi: 'Dòng Lụa Men Lam Di Sản',
      taglineVi: 'Họa tiết lam ngọc độc bản',
      signatureMaterial: '100% Lụa tơ tằm in men lam',
      lookbookMoodPreset: 'ATELIER_GOLD',
      enable3dRack: true,
      status: BrandProductLineStatus.ACTIVE,
      sortOrder: 1,
      ngayHetHan: validExpiry,
      licensorName: 'Nghệ Nhân Bát Tràng',
      productIds: [newProd.id],
    });
    expect(partnerLine.licenseId).toBeTruthy();
    expect(partnerLine.copyrightStatus).toBe(CopyrightReadinessStatus.VALID);
    expect(partnerLine.publishedProductCount).toBe(1);
    expect(syncProductsSpy).toHaveBeenCalled();

    // 4. Verify CatalogService product hydration & Meilisearch document fields
    const listFiltered = await catalogService.listProducts({
      brandSlug: 'gom-bat-trang-studio',
      productLineSlug: 'bst-men-lam-di-san',
      page: 1,
      pageSize: 10,
    });
    expect(listFiltered.total).toBe(1);
    const hydrated = listFiltered.items[0]!;
    expect(hydrated.id).toBe(newProd.id);
    expect(hydrated.brandId).toBe(partnerBrand.id);
    expect(hydrated.brandSlug).toBe('gom-bat-trang-studio');
    expect(hydrated.brandName).toBe('Gốm Bát Tràng Studio');
    expect(hydrated.productLineId).toBe(partnerLine.id);
    expect(hydrated.productLineSlug).toBe('bst-men-lam-di-san');
    expect(hydrated.productLineName).toBe('Dòng Lụa Men Lam Di Sản');

    const meiliDoc = toMeiliDocument(hydrated);
    expect(meiliDoc.brandSlug).toBe('gom-bat-trang-studio');
    expect(meiliDoc.brandName).toBe('Gốm Bát Tràng Studio');
    expect(meiliDoc.productLineId).toBe(partnerLine.id);
    expect(meiliDoc.productLineSlug).toBe('bst-men-lam-di-san');
    expect(meiliDoc.productLineName).toBe('Dòng Lụa Men Lam Di Sản');

    // 5. Verify rack filter by productLineId and productLineSlug
    const rackByLine = await catalogService.getRackShowcase({
      productLineId: partnerLine.id,
    });
    expect(rackByLine.total).toBe(1);
    expect(rackByLine.items[0]?.productId).toBe(newProd.id);

    // 6. Verify PATCH product-line detects slugChanged + resyncs Meilisearch
    syncProductsSpy.mockClear();
    const renamedLine = await brandLinesService.updateProductLine(partnerLine.id, {
      slug: 'dong-lua-men-lam-2026',
    });
    expect(renamedLine.slugChanged).toBe(true);
    expect(renamedLine.previousSlug).toBe('bst-men-lam-di-san');
    expect(renamedLine.slug).toBe('dong-lua-men-lam-2026');
    expect(syncProductsSpy).toHaveBeenCalled();

    // 7. Verify assignProductsToLine ADD & REMOVE modes
    const extraProdId = seededProducts[seededProducts.length - 1]!.id;
    const afterAdd = await brandLinesService.assignProductsToLine(partnerLine.id, {
      productIds: [extraProdId],
      mode: 'ADD',
    });
    expect(afterAdd.assignedProductIds).toContain(newProd.id);
    expect(afterAdd.assignedProductIds).toContain(extraProdId);

    const afterRemove = await brandLinesService.assignProductsToLine(partnerLine.id, {
      productIds: [extraProdId],
      mode: 'REMOVE',
    });
    expect(afterRemove.assignedProductIds).toEqual([newProd.id]);

    // Restore extra product back to #Y2010 line for cleanliness
    await brandLinesService.assignProductsToLine(DEFAULT_YAME_Y2010_LINE_ID, {
      productIds: [extraProdId],
      mode: 'ADD',
    });
  });

  it('computes readiness-base copyrightStatus accurately across IN_HOUSE_EXEMPT / VALID / EXPIRING_SOON / EXPIRED and enforces ZERO cost leakage', async () => {
    const inHouseReadiness = await brandLinesService.getProductLineReadinessBase(
      DEFAULT_YAME_NON_BRANDED_LINE_ID,
    );
    expect(inHouseReadiness.copyrightStatus).toBe(
      CopyrightReadinessStatus.IN_HOUSE_EXEMPT,
    );
    expect(inHouseReadiness.licenseId).toBeNull();
    expect(inHouseReadiness.ngayHetHan).toBeNull();
    expect(inHouseReadiness.daysUntilExpiry).toBeNull();
    expect(inHouseReadiness.canPublishOnHero).toBe(true);
    expect(inHouseReadiness.publishedCount).toBe(6);
    expect(inHouseReadiness.tryonEnabledCount).toBe(6);
    expect(inHouseReadiness.canonicalUrl).toBe(
      `/thuong-hieu/${DEFAULT_ATELIER_BRAND_SLUG}/${DEFAULT_YAME_NON_BRANDED_LINE_SLUG}`,
    );
    expect(inHouseReadiness.products[0]?.variants.length).toBeGreaterThan(0);
    expect(inHouseReadiness.products[0]?.skuIds.length).toBeGreaterThan(0);

    // Layer-5 strict cost guard: ZERO cost/supplier fields anywhere in readiness-base
    const serializedInHouse = JSON.stringify(inHouseReadiness);
    expect(serializedInHouse).not.toContain('costPriceVnd');
    expect(serializedInHouse).not.toContain('cost_price_vnd');
    expect(serializedInHouse).not.toContain('supplierId');
    expect(serializedInHouse).not.toContain('weightedAvgCostVnd');

    // Verify readiness-base products cleanly map into strict ProductLineMerchandisingReadinessDtoSchema
    const strictReady = ProductLineMerchandisingReadinessDtoSchema.parse({
      ...inHouseReadiness,
      products: inHouseReadiness.products.map(({ variants: _v, skuIds: _s, ...item }) => item),
    });
    expect(strictReady.canPublishOnHero).toBe(true);

    // 2. Partner line: VALID -> EXPIRING_SOON -> EXPIRED (by date) -> EXPIRED (by REVOKED status)
    const partnerLines = await brandLinesService.listAdminProductLines({
      brandSlug: 'gom-bat-trang-studio',
    });
    const partnerLine = partnerLines.items[0]!;
    expect(partnerLine.licenseId).toBeTruthy();
    const licenseId = partnerLine.licenseId!;

    // 2a. VALID (+60 days)
    const validReadiness = await brandLinesService.getProductLineReadinessBase(
      partnerLine.id,
    );
    expect(validReadiness.copyrightStatus).toBe(CopyrightReadinessStatus.VALID);
    expect(validReadiness.canPublishOnHero).toBe(true);
    expect(validReadiness.daysUntilExpiry).toBeGreaterThan(14);
    expect(JSON.stringify(validReadiness)).not.toContain('costPriceVnd');
    expect(JSON.stringify(validReadiness)).not.toContain('cost_price_vnd');

    // 2b. EXPIRING_SOON (+7 days <= 14 days)
    await brandLinesService.updateCopyright(licenseId, {
      ngayHetHan: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      status: BrandCopyrightStatus.ACTIVE,
    });
    const expiringReadiness = await brandLinesService.getProductLineReadinessBase(
      partnerLine.id,
    );
    expect(expiringReadiness.copyrightStatus).toBe(
      CopyrightReadinessStatus.EXPIRING_SOON,
    );
    expect(expiringReadiness.canPublishOnHero).toBe(true);
    expect(expiringReadiness.daysUntilExpiry).toBeLessThanOrEqual(14);
    expect(expiringReadiness.daysUntilExpiry).toBeGreaterThanOrEqual(0);
    expect(expiringReadiness.warnings.length).toBeGreaterThan(0);

    // 2c. EXPIRED (ngayHetHan < NOW)
    await brandLinesService.updateCopyright(licenseId, {
      ngayHetHan: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
      status: BrandCopyrightStatus.ACTIVE,
    });
    const expiredByDate = await brandLinesService.getProductLineReadinessBase(
      partnerLine.id,
    );
    expect(expiredByDate.copyrightStatus).toBe(CopyrightReadinessStatus.EXPIRED);
    expect(expiredByDate.canPublishOnHero).toBe(false);
    expect(expiredByDate.daysUntilExpiry).toBeLessThan(0);

    // 2d. EXPIRED by REVOKED status (even with future date)
    await brandLinesService.updateCopyright(licenseId, {
      ngayHetHan: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString(),
      status: BrandCopyrightStatus.REVOKED,
    });
    const revokedReadiness = await brandLinesService.getProductLineReadinessBase(
      partnerLine.id,
    );
    expect(revokedReadiness.copyrightStatus).toBe(CopyrightReadinessStatus.EXPIRED);
    expect(revokedReadiness.canPublishOnHero).toBe(false);

    // Restore valid active copyright for subsequent public endpoint tests
    await brandLinesService.updateCopyright(licenseId, {
      ngayHetHan: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString(),
      status: BrandCopyrightStatus.ACTIVE,
    });
  });

  it('serves Public Storefront Brand/Line Vitrine (200) when valid and auto-returns 404 + hides products when copyright expires or is revoked', async () => {
    // 1. Public TryVibe Atelier overview & Silk/Linen line detail
    const publicBrands = await brandLinesService.listStorefrontBrands();
    expect(publicBrands.total).toBeGreaterThanOrEqual(2);

    const atelierOverview = await brandLinesService.getStorefrontBrandBySlug(
      DEFAULT_ATELIER_BRAND_SLUG,
    );
    StorefrontBrandOverviewDtoSchema.parse(atelierOverview);
    expect(atelierOverview.brand.name).toBe('TryVibe Fashion Store');
    expect(atelierOverview.lines).toHaveLength(7);
    expect(atelierOverview.copyrightVerified).toBe(true);

    // Zero-404 Legacy Brand Slug Alias check (`tryvibe-atelier` -> resolves cleanly!)
    const legacyAliasOverview =
      await brandLinesService.getStorefrontBrandBySlug('tryvibe-atelier');
    expect(legacyAliasOverview.brand.id).toBe(atelierOverview.brand.id);
    expect(legacyAliasOverview.brand.slug).toBe('tryvibe-fashion-store');
    const legacyAliasLineDetail =
      await brandLinesService.getStorefrontBrandLineDetail(
        'tryvibe-atelier',
        DEFAULT_YAME_NON_BRANDED_LINE_SLUG,
      );
    expect(legacyAliasLineDetail.brand.id).toBe(atelierOverview.brand.id);
    expect(legacyAliasLineDetail.line.slug).toBe(DEFAULT_YAME_NON_BRANDED_LINE_SLUG);

    const silkLineDetail = await brandLinesService.getStorefrontBrandLineDetail(
      DEFAULT_ATELIER_BRAND_SLUG,
      DEFAULT_YAME_NON_BRANDED_LINE_SLUG,
    );
    StorefrontBrandLineDetailDtoSchema.parse(silkLineDetail);
    expect(silkLineDetail.copyrightVerified).toBe(true);
    expect(silkLineDetail.products).toHaveLength(6);
    expect(silkLineDetail.rackItems).toHaveLength(6);
    expect(silkLineDetail.tryonProducts).toHaveLength(6);
    expect(
      silkLineDetail.products.every(
        (p) => p.productLineId === DEFAULT_YAME_NON_BRANDED_LINE_ID,
      ),
    ).toBe(true);
    expect(JSON.stringify(silkLineDetail)).not.toContain('costPriceVnd');

    // 2. Partner line is 200 when copyright is valid & ACTIVE
    const partnerRes = await brandLinesController.getStorefrontBrandLineDetail(
      'gom-bat-trang-studio',
      'dong-lua-men-lam-2026',
      {},
    );
    expect(partnerRes.success).toBe(true);
    const partnerData = partnerRes.data!;
    expect(partnerData).toBeTruthy();
    expect(partnerData.copyrightVerified).toBe(true);
    expect(partnerData.products).toHaveLength(1);
    expect(partnerData.rackItems).toHaveLength(1);

    const partnerLineId = partnerData.line.id;
    const partnerLicenseId = partnerData.line.licenseId!;
    const partnerProductSlug = partnerData.products[0]!.slug;

    // Public catalog lists the partner product while valid
    const visibleBefore = await catalogService.listProducts({
      brandSlug: 'gom-bat-trang-studio',
      page: 1,
      pageSize: 10,
    });
    expect(visibleBefore.total).toBe(1);

    // 3. Expire copyright (ngayHetHan < NOW) -> Public line MUST return 404 & hide product from storefront!
    await brandLinesService.updateCopyright(partnerLicenseId, {
      ngayHetHan: new Date(Date.now() - 60_000).toISOString(),
      status: BrandCopyrightStatus.ACTIVE,
    });

    await expect(
      brandLinesService.getStorefrontBrandLineDetail(
        'gom-bat-trang-studio',
        'dong-lua-men-lam-2026',
      ),
    ).rejects.toThrow(NotFoundException);

    // Expired line also omitted from brand overview & public brands list
    const brandAfterExpiry = await brandLinesService.getStorefrontBrandBySlug(
      'gom-bat-trang-studio',
    );
    expect(brandAfterExpiry.lines).toHaveLength(0);

    // Product in expired line is automatically hidden from public listProducts, rack, and getProductBySlug
    const visibleAfterExpiry = await catalogService.listProducts({
      brandSlug: 'gom-bat-trang-studio',
      page: 1,
      pageSize: 10,
    });
    expect(visibleAfterExpiry.total).toBe(0);

    const rackAfterExpiry = await catalogService.getRackShowcase({
      brandSlug: 'gom-bat-trang-studio',
    });
    expect(rackAfterExpiry.total).toBe(0);

    await expect(
      catalogService.getProductBySlug(partnerProductSlug, false),
    ).rejects.toThrow(NotFoundException);

    // Admin view STILL sees the product so operators can manage/renew it
    const adminListAfterExpiry = await catalogService.listProducts({
      brandSlug: 'gom-bat-trang-studio',
      includeCostFields: true,
      page: 1,
      pageSize: 10,
    });
    expect(adminListAfterExpiry.total).toBe(1);

    // 4. Verify non-ACTIVE line (DRAFT) and hidden brand (isActive = false) also return 404
    await brandLinesService.updateCopyright(partnerLicenseId, {
      ngayHetHan: new Date(Date.now() + 60 * 24 * 60 * 60 * 1000).toISOString(),
      status: BrandCopyrightStatus.ACTIVE,
    });
    await brandLinesService.updateProductLine(partnerLineId, {
      status: BrandProductLineStatus.DRAFT,
    });
    await expect(
      brandLinesService.getStorefrontBrandLineDetail(
        'gom-bat-trang-studio',
        'dong-lua-men-lam-2026',
      ),
    ).rejects.toThrow(NotFoundException);

    await brandLinesService.updateProductLine(partnerLineId, {
      status: BrandProductLineStatus.ACTIVE,
    });
    await brandLinesService.updateBrand('gom-bat-trang-studio', {
      isActive: false,
    });
    await expect(
      brandLinesService.getStorefrontBrandBySlug('gom-bat-trang-studio'),
    ).rejects.toThrow(NotFoundException);
    await expect(
      brandLinesService.getStorefrontBrandLineDetail(
        'gom-bat-trang-studio',
        'dong-lua-men-lam-2026',
      ),
    ).rejects.toThrow(NotFoundException);
  });

  it('resolves canonical & legacy YaMe design-line aliases and rolls up parent/child categories', async () => {
    const ceoCanonical = await catalogService.listProducts({
      productLineSlug: 'the-ceo',
      page: 1,
      pageSize: 20,
    });
    const ceoLegacyAlias = await catalogService.listProducts({
      productLineSlug: 'the-ceo-lich-lam',
      page: 1,
      pageSize: 20,
    });
    expect(ceoCanonical.total).toBe(2);
    expect(ceoLegacyAlias.total).toBe(2);

    const ceoDetailViaAlias = await brandLinesService.getStorefrontBrandLineDetail(
      DEFAULT_ATELIER_BRAND_SLUG,
      'the-ceo-lich-lam',
    );
    expect(ceoDetailViaAlias.line.slug).toBe('the-ceo');

    const parentCatId = crypto.randomUUID();
    const childCatId = crypto.randomUUID();
    await db.query(
      `INSERT INTO categories (id, parent_id, slug, name, sort_order, is_active)
       VALUES
         ($1, NULL, 'ao-thun', 'Áo Thun & Polo Nam', 10, TRUE),
         ($2, $1, 'ao-polo-henley', 'Áo Polo & Henley Nam', 11, TRUE)`,
      [parentCatId, childCatId],
    );
    const poloProd = seededProducts.find((p) => p.slug === 'ao-polo-nam-minimal-pique')!;
    await catalogService.updateAdminProduct(poloProd.id, {
      categoryId: childCatId,
    });

    const categories = await catalogService.listCategories();
    const parentCat = categories.find((c) => c.slug === 'ao-thun');
    const childCat = categories.find((c) => c.slug === 'ao-polo-henley');
    expect(parentCat?.productCount).toBe(1);
    expect(childCat?.parentSlug).toBe('ao-thun');

    const byParent = await catalogService.listProducts({
      categorySlug: 'ao-thun',
      page: 1,
      pageSize: 10,
    });
    expect(byParent.total).toBe(1);
    expect(byParent.items[0]?.categorySlug).toBe('ao-polo-henley');
    expect(byParent.items[0]?.parentCategorySlug).toBe('ao-thun');
    expect(byParent.items[0]?.categorySlugs).toEqual(['ao-polo-henley', 'ao-thun']);
  });
});
