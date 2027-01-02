import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  BadRequestException,
  ForbiddenException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EVENT_NAMES, ProductStatus, StockStatusSummary } from '@atelier/contracts';
import {
  createIsolatedPgClient,
  insertOutboxEvent,
  OutboxRelayRunner,
  type AtelierDbClient,
  type LocalHttpOutboxFetchFn,
} from '@atelier/db-client';
import { BrandLinesController } from '../brand-lines/brand-lines.controller';
import { BrandLinesService } from '../brand-lines/brand-lines.service';
import type { CatalogLookbookConfig } from '../config/env';
import type { CatalogDbService } from '../db/catalog-db.service';
import { ModelStylingController } from '../model-styling/model-styling.controller';
import {
  ModelStylingService,
  validatePublicStudioAssetUrl,
  validateSafeModel3dGlbUrl,
} from '../model-styling/model-styling.service';
import type { MeilisearchService } from '../search/meilisearch.service';
import { CatalogController } from './catalog.controller';
import { CatalogOutboxController } from './catalog-outbox.controller';
import { CatalogService } from './catalog.service';
import { CatalogWacSyncConsumer } from './catalog-wac-sync.consumer';
import { escapeCsvField, formatMetaCatalogCsv } from './social-feeds.formatter';

const TEST_INTERNAL_SECRET = 'catalog-sec-remediation-secret-2026';

function createConfig(nodeEnv = 'test'): CatalogLookbookConfig {
  return {
    serviceName: '@atelier/catalog-lookbook',
    boundedContext: 'catalog-lookbook',
    port: 4002,
    nodeEnv,
    database: {
      envVar: 'CATALOG_DATABASE_URL',
      url: 'postgresql://svc_catalog:test@127.0.0.1:5432/catalog_sec_test',
      configured: false,
      targetDatabase: 'catalog_sec_test',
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
      inventoryServiceUrl: 'http://127.0.0.1:4004',
      notifyReviewServiceUrl: 'http://127.0.0.1:4008',
      aiTryOnServiceUrl: 'http://127.0.0.1:4009',
      storefrontUrl: 'https://tryvibe.vn',
      revalidateSecret: 'test-revalidate',
      internalServiceSecret: TEST_INTERNAL_SECRET,
      redisUrl: 'redis://127.0.0.1:6379',
      rabbitmqConfigured: false,
    },
  };
}

describe('Catalog-Lookbook Remediations (SEC-COM-06, SEC-COM-07, SEC-COM-14, P0-02, P1-03)', () => {
  let db: AtelierDbClient;
  let dataDir: string;
  let catalogService: CatalogService;
  let catalogController: CatalogController;
  let wacConsumer: CatalogWacSyncConsumer;
  let outboxController: CatalogOutboxController;
  let brandLinesController: BrandLinesController;
  let modelStylingController: ModelStylingController;
  let syncProductsSpy: ReturnType<typeof vi.fn>;

  const catId = crypto.randomUUID();
  const prodId = crypto.randomUUID();
  const varId = crypto.randomUUID();
  const skuId = crypto.randomUUID();

  beforeAll(async () => {
    const uniqueDbName = `catalog_sec_${crypto.randomBytes(4).toString('hex')}`;
    const tempBase = path.resolve(__dirname, '../../../../.project-data/tmp');
    fs.mkdirSync(tempBase, { recursive: true });

    db = await createIsolatedPgClient({
      databaseUrl: `postgresql://svc_catalog:test@127.0.0.1:5432/${uniqueDbName}`,
      dbName: uniqueDbName,
      forcePglite: true,
      dataDirRoot: tempBase,
    });
    dataDir = db.dataDir ?? path.join(tempBase, uniqueDbName);

    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../db/schema.sql'), 'utf8');
    await db.exec(schemaSql);

    await db.query(
      `INSERT INTO categories (id, slug, name, sort_order, is_active) VALUES ($1, 'ao-so-mi', 'Áo Sơ Mi', 1, TRUE)`,
      [catId],
    );
    await db.query(
      `INSERT INTO products (
         id, category_id, slug, name, description, fabric_composition,
         min_price_vnd, stock_status_summary, status, is_active
       ) VALUES ($1, $2, 'ao-so-mi-sec-test', 'Áo Sơ Mi Sec Test', 'Mô tả', '100% Lụa', 1800000, 'IN_STOCK', 'PUBLISHED', TRUE)`,
      [prodId, catId],
    );
    await db.query(
      `INSERT INTO product_variants (id, product_id, color_name, color_hex) VALUES ($1, $2, 'Kem', '#F5EFE6')`,
      [varId, prodId],
    );
    await db.query(
      `INSERT INTO skus (id, variant_id, sku_code, size_code, base_price_vnd, cost_price_vnd, in_stock, is_active)
       VALUES ($1, $2, 'TV-SEC-01-M', 'M', 1800000, 600000, TRUE, TRUE)`,
      [skuId, varId],
    );

    const cfg = createConfig('test');
    const dbServiceStub = {
      getClient: async () => db,
      query: db.query.bind(db),
      transaction: db.transaction.bind(db),
    } as unknown as CatalogDbService;

    syncProductsSpy = vi.fn(async () => true);
    const meiliStub = {
      isHealthy: () => true,
      syncProducts: syncProductsSpy,
      searchProducts: vi.fn(async () => ({
        usedMeilisearch: false,
        hitIds: [],
        totalHits: 0,
        processingTimeMs: 0,
      })),
    } as unknown as MeilisearchService;

    catalogService = new CatalogService(cfg, dbServiceStub, meiliStub);
    catalogController = new CatalogController(cfg, catalogService);
    wacConsumer = new CatalogWacSyncConsumer(cfg, dbServiceStub, catalogService);
    outboxController = new CatalogOutboxController(cfg, wacConsumer);

    const brandLinesService = new BrandLinesService(dbServiceStub, catalogService);
    brandLinesController = new BrandLinesController(cfg, brandLinesService);

    const modelStylingService = new ModelStylingService(dbServiceStub, cfg);
    modelStylingController = new ModelStylingController(cfg, modelStylingService);
  }, 90_000);

  afterAll(async () => {
    await wacConsumer?.shutdown();
    await catalogService?.onModuleDestroy().catch(() => undefined);
    await db?.close();
    if (dataDir) {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('SEC-COM-06: validatePublicStudioAssetUrl strictly allowlists safe public studio origins & minio://public|garments and rejects atelier-documents, loopback, RFC1918, metadata, and file://', () => {
    // Allowed safe values
    expect(validatePublicStudioAssetUrl('/studio-looks/female-01.webp', 'baseFrontImageUrl')).toBe(
      '/studio-looks/female-01.webp',
    );
    expect(
      validatePublicStudioAssetUrl('minio://atelier-public/presets/look-1.webp', 'baseFrontImageUrl'),
    ).toBe('minio://atelier-public/presets/look-1.webp');
    expect(
      validatePublicStudioAssetUrl('minio://atelier-garments/garments/flat-1.webp', 'flatUrl'),
    ).toBe('minio://atelier-garments/garments/flat-1.webp');
    expect(
      validatePublicStudioAssetUrl('https://cdn.tryvibe.vn/studio/model-1.webp', 'baseFrontImageUrl'),
    ).toBe('https://cdn.tryvibe.vn/studio/model-1.webp');

    // Blocked SSRF / private bucket / dangerous scheme URLs
    const blocked = [
      'minio://atelier-documents/bank-proof.png',
      'minio://atelier-private-tryon/user-selfie.webp',
      'file:///etc/passwd',
      'http://169.254.169.254/latest/meta-data/iam/security-credentials/',
      'http://10.0.0.1/internal',
      'http://172.16.0.5:4001/health',
      'http://192.168.1.10/admin',
      'http://127.0.0.1:4001/v1/auth/jwks',
      'http://localhost:6379/',
      'http://[::1]:9000/atelier-public/test.webp',
      'http://127.0.0.1:9000/atelier-documents/secret.png',
      'http://127.0.0.1:9000/minio/health/live',
      'https://evil.attacker.example/ssrf.png',
    ];
    for (const url of blocked) {
      expect(() => validatePublicStudioAssetUrl(url, 'baseFrontImageUrl')).toThrow(
        UnprocessableEntityException,
      );
    }

    // In production mode, even local MinIO loopback URL is rejected
    expect(() =>
      validatePublicStudioAssetUrl(
        'http://127.0.0.1:9000/atelier-assets/studio/model.webp',
        'baseFrontImageUrl',
        'INVALID_ASSET_URL',
        { nodeEnv: 'production' },
      ),
    ).toThrow(UnprocessableEntityException);
  });

  it('SEC-COM-07: ModelStylingController, BrandLinesController, and CatalogController fail closed when x-internal-secret is omitted while keeping public reads open', async () => {
    // Missing secret MUST throw ForbiddenException (no longer fail-open!)
    await expect(modelStylingController.listAdminModels({})).rejects.toThrow(ForbiddenException);
    await expect(
      modelStylingController.checkMediaLock({ objectKey: 'a.webp' }, {}),
    ).rejects.toThrow(ForbiddenException);

    await expect(brandLinesController.listAdminBrands({}, {})).rejects.toThrow(ForbiddenException);
    await expect(brandLinesController.createBrand({ name: 'X' }, {})).rejects.toThrow(
      ForbiddenException,
    );
    await expect(
      brandLinesController.getProductLineReadinessBase('id-1', {}),
    ).rejects.toThrow(ForbiddenException);

    await expect(catalogController.listAdminProducts({}, {})).rejects.toThrow(ForbiddenException);
    await expect(
      catalogController.updateAdminSku(skuId, { basePriceVnd: 100 }, {}),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      catalogController.createCategory({ name: 'Hack' }, {}),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      catalogController.listProductLookbooks(prodId, {}),
    ).rejects.toThrow(ForbiddenException);

    // Public storefront read endpoints still work without x-internal-secret
    const publicProducts = await catalogController.listStorefrontProducts({}, {});
    expect(publicProducts.success).toBe(true);
    const publicBrands = await brandLinesController.listStorefrontBrands({}, {});
    expect(publicBrands.success).toBe(true);
  });

  it('SEC-COM-14: neutralizes CSV formula injection payloads (=, +, -, @, \\t, \\r) with leading single quote before quoting', () => {
    expect(escapeCsvField('=HYPERLINK("http://evil.example","Click")')).toBe(
      `"'=HYPERLINK(""http://evil.example"",""Click"")"`,
    );
    expect(escapeCsvField('+1+1')).toBe("'+1+1");
    expect(escapeCsvField('-2+3')).toBe("'-2+3");
    expect(escapeCsvField('@SUM(1+1)')).toBe("'@SUM(1+1)");
    expect(escapeCsvField('\t=CMD()')).toBe("'\t=CMD()");
    expect(escapeCsvField('\r=CMD()')).toBe(`"'\r=CMD()"`);
    expect(escapeCsvField('Áo Sơ Mi Lụa')).toBe('Áo Sơ Mi Lụa');

    const csv = formatMetaCatalogCsv(
      {
        generatedAt: new Date().toISOString(),
        totalActiveProducts: 1,
        totalFeedItems: 1,
        currency: 'VND',
        items: [
          {
            id: 'TV-CSV-1',
            skuId,
            productId: prodId,
            sku: 'TV-CSV-1',
            itemGroupId: prodId,
            slug: 'test',
            canonicalPath: '/san-pham/test',
            title: '=IMPORTXML("http://evil","//a")',
            description: '+cmd|\' /C calc\'!A0',
            brand: '@EvilBrand',
            mpn: 'TV-CSV-1',
            gtin: null,
            category: 'Áo',
            categorySlug: 'ao',
            color: 'Kem',
            colorFamily: 'Kem',
            colorHex: '#F5EFE6',
            size: 'M',
            imageUrl: '/images/test.webp',
            additionalImageUrls: [],
            availability: 'in_stock',
            condition: 'new',
            priceVnd: 1_000_000,
            salePriceVnd: null,
            effectivePriceVnd: 1_000_000,
            currency: 'VND',
          },
        ],
      },
      'https://tryvibe.vn',
    );
    expect(csv).toContain(`"'=IMPORTXML(""http://evil"",""//a"")"`);
    expect(csv).toContain("'+cmd|' /C calc'!A0");
    expect(csv).toContain("'@EvilBrand");
  });

  it('P0-02: wires localHttpRelay for catalog.variants.created -> inventory:4004/internal/events/outbox AND receives inventory.wac.updated via POST /internal/events/outbox', async () => {
    // 1. Verify localHttpRelay route mapping & actual HTTP relay delivery when AMQP is offline
    const relayOpts = wacConsumer.buildLocalHttpRelayOptions();
    expect(relayOpts.routes?.[EVENT_NAMES.CATALOG_VARIANTS_CREATED]).toBe(
      'http://127.0.0.1:4004/internal/events/outbox',
    );
    expect(relayOpts.internalServiceSecret).toBe(TEST_INTERNAL_SECRET);

    const dispatched: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const mockFetch: LocalHttpOutboxFetchFn = vi.fn(async (input, init) => {
      const hdrs: Record<string, string> = {};
      if (init?.headers && !Array.isArray(init.headers)) {
        for (const [k, v] of Object.entries(init.headers as Record<string, unknown>)) {
          hdrs[k.toLowerCase()] = Array.isArray(v) ? v.join(',') : String(v);
        }
      }
      dispatched.push({
        url: String(input),
        headers: hdrs,
        body: typeof init?.body === 'string' ? init.body : '',
      });
      return { ok: true, status: 200, text: async () => '{"ok":true}' };
    });

    await insertOutboxEvent(db, {
      aggregateType: 'product',
      aggregateId: prodId,
      eventType: EVENT_NAMES.CATALOG_VARIANTS_CREATED,
      routingKey: EVENT_NAMES.CATALOG_VARIANTS_CREATED,
      payload: { productId: prodId, status: ProductStatus.DRAFT, variants: [] },
    });

    const relay = new OutboxRelayRunner({
      db,
      amqpClient: null,
      localHttpRelay: {
        ...relayOpts,
        fetchFn: mockFetch,
      },
    });
    const flush = await relay.flushOnce();
    expect(flush.published).toBeGreaterThanOrEqual(1);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.url).toBe('http://127.0.0.1:4004/internal/events/outbox');
    expect(dispatched[0]?.headers['x-internal-secret']).toBe(TEST_INTERNAL_SECRET);

    // 2. POST /internal/events/outbox rejects missing/wrong secret with 403
    await expect(
      outboxController.receiveOutboxEvent({ routingKey: EVENT_NAMES.INVENTORY_WAC_UPDATED }, {}),
    ).rejects.toThrow(ForbiddenException);

    // 3. POST /internal/events/outbox delegates inventory.wac.updated idempotently to handleInventoryWacUpdated
    const wacEventId = crypto.randomUUID();
    const wacRes = await outboxController.receiveOutboxEvent(
      {
        eventId: wacEventId,
        routingKey: EVENT_NAMES.INVENTORY_WAC_UPDATED,
        payload: {
          skuId,
          skuCode: 'TV-SEC-01-M',
          weightedAvgCostVnd: 725_000,
          onHandQty: 15,
          totalInventoryValueVnd: 10_875_000,
          updatedAt: new Date().toISOString(),
        },
      },
      { 'x-internal-secret': TEST_INTERNAL_SECRET },
    );
    expect(wacRes.success).toBe(true);
    expect(wacRes.data?.processed).toBe(true);

    const skuCostAfter = await db.query<{ cost_price_vnd: number | string }>(
      'SELECT cost_price_vnd FROM skus WHERE id = $1::uuid',
      [skuId],
    );
    expect(Number(skuCostAfter.rows[0]?.cost_price_vnd)).toBe(725_000);
  });

  it('P1-03: POST /v1/catalog/internal/inventory-changed enforces x-internal-secret, updates skus.in_stock & products.stock_status_summary, and syncs Meilisearch', async () => {
    await expect(
      catalogController.inventoryChanged({ alerts: [{ skuId, totalAvailable: 0 }] }, {}),
    ).rejects.toThrow(ForbiddenException);

    syncProductsSpy.mockClear();
    const outRes = await catalogController.inventoryChanged(
      {
        alerts: [{ skuId, totalAvailable: 0, safetyThreshold: 3 }],
      },
      { 'x-internal-secret': TEST_INTERNAL_SECRET },
    );
    expect(outRes.success).toBe(true);
    expect(outRes.data?.updatedSkuCount).toBe(1);
    expect(outRes.data?.updatedProductIds).toContain(prodId);
    expect(syncProductsSpy).toHaveBeenCalledTimes(1);

    const afterOut = await catalogService.getAdminProductByIdOrSlug(prodId);
    expect(afterOut.stockStatusSummary).toBe(StockStatusSummary.OUT_OF_STOCK);
    expect(afterOut.variants[0]?.skus[0]?.inStock).toBe(false);

    // Transition back > 0 restores in_stock=true and re-syncs Meilisearch
    syncProductsSpy.mockClear();
    const backRes = await catalogController.inventoryChanged(
      {
        alerts: [{ skuId, totalAvailable: 12, safetyThreshold: 3 }],
      },
      { 'x-internal-secret': TEST_INTERNAL_SECRET },
    );
    expect(backRes.data?.updatedSkuCount).toBe(1);
    expect(syncProductsSpy).toHaveBeenCalledTimes(1);

    const afterBack = await catalogService.getAdminProductByIdOrSlug(prodId);
    expect(afterBack.variants[0]?.skus[0]?.inStock).toBe(true);
    expect(afterBack.stockStatusSummary).not.toBe(StockStatusSummary.OUT_OF_STOCK);
  });

  it('3D GLB model3dUrl: validates safe .glb URLs and persists model3dUrl across create, update, detail, list, and brand-lines responses', async () => {
    expect(validateSafeModel3dGlbUrl(null)).toBeNull();
    expect(validateSafeModel3dGlbUrl('   ')).toBeNull();
    expect(
      validateSafeModel3dGlbUrl('/storage/atelier-public/models3d/asset-1/dress.glb'),
    ).toBe('/storage/atelier-public/models3d/asset-1/dress.glb');
    expect(
      validateSafeModel3dGlbUrl('/storage/atelier-garments/models3d/asset-2/coat.glb'),
    ).toBe('/storage/atelier-garments/models3d/asset-2/coat.glb');
    expect(
      validateSafeModel3dGlbUrl('https://cdn.tryvibe.vn/models3d/asset-3/gown.glb'),
    ).toBe('https://cdn.tryvibe.vn/models3d/asset-3/gown.glb');
    expect(
      validateSafeModel3dGlbUrl(
        'http://localhost:4003/v1/media/public/atelier-public/models3d/asset-1/dress.glb',
        {
          nodeEnv: 'development',
          mediaServiceUrl: 'http://127.0.0.1:4003',
          minioPublicBaseUrl: 'http://127.0.0.1:9000',
          storefrontUrl: 'http://127.0.0.1:3000',
        },
      ),
    ).toBe(
      'http://localhost:4003/v1/media/public/atelier-public/models3d/asset-1/dress.glb',
    );
    expect(
      validateSafeModel3dGlbUrl(
        'http://localhost:3000/storage/atelier-public/models3d/asset-1/dress.glb',
        {
          nodeEnv: 'development',
          storefrontUrl: 'http://127.0.0.1:3000',
        },
      ),
    ).toBe(
      'http://localhost:3000/storage/atelier-public/models3d/asset-1/dress.glb',
    );
    expect(() =>
      validateSafeModel3dGlbUrl('http://localhost:6379/evil.glb', {
        nodeEnv: 'development',
        mediaServiceUrl: 'http://127.0.0.1:4003',
      }),
    ).toThrow(BadRequestException);
    expect(() =>
      validateSafeModel3dGlbUrl(
        'http://localhost:4003/v1/media/public/atelier-public/models3d/asset-1/dress.glb',
        {
          nodeEnv: 'production',
          mediaServiceUrl: 'http://127.0.0.1:4003',
        },
      ),
    ).toThrow(BadRequestException);

    const unsafeGlbUrls = [
      'javascript:alert(1)//.glb',
      'data:model/gltf-binary;base64,AAAA/.glb',
      'https://evil.attacker.example/trojan.glb',
      'http://169.254.169.254/latest/meta-data/iam.glb',
      '/storage/atelier-public/../atelier-private-tryon/secret.glb',
      '/storage/atelier-public/%2e%2e/secret.glb',
      '/storage/atelier-private-tryon/models3d/secret.glb',
      '/storage/atelier-public/models3d/not-a-glb.webp',
      'https://cdn.tryvibe.vn/evil.html?f=fake.glb',
    ];
    for (const bad of unsafeGlbUrls) {
      expect(() => validateSafeModel3dGlbUrl(bad)).toThrow(BadRequestException);
    }

    const secretHeaders = { 'x-internal-secret': TEST_INTERNAL_SECRET };

    // Reject unsafe model3dUrl at createAdminProduct
    await expect(
      catalogController.createAdminProduct(
        {
          categoryId: catId,
          name: 'Áo Khoác Nam 3D Evil',
          description: 'Mô tả áo khoác 3D',
          fabricComposition: '100% Taslan Nylon',
          model3dUrl: 'javascript:alert(1)//.glb',
        },
        secretHeaders,
      ),
    ).rejects.toThrow(BadRequestException);

    // Create brand + line + product with valid model3dUrl
    const brandRes = await brandLinesController.createBrand(
      { name: 'TryVibe Couture 3D', slug: 'tryvibe-couture-3d' },
      secretHeaders,
    );
    const brandId = brandRes.data!.id;
    const lineRes = await brandLinesController.createProductLine(
      {
        brandId,
        code: 'LINE3D01',
        slug: 'dong-da-hoi-3d',
        nameVi: 'Dòng Dạ Hội 3D',
        status: 'ACTIVE',
      },
      secretHeaders,
    );
    const lineId = lineRes.data!.id;

    const initialGlb = '/storage/atelier-public/models3d/glb-01/blazer-nam-3d.glb';
    const createdRes = await catalogController.createAdminProduct(
      {
        categoryId: catId,
        brandId,
        productLineId: lineId,
        name: 'Áo Khoác Blazer Nam Smart-Casual 3D',
        description: 'Thiết kế blazer nam 3D volumetric',
        fabricComposition: '68% Polyester · 29% Rayon · 3% Spandex',
        isTryonEnabled: true,
        tryonGarmentCategory: 'UPPER',
        tryonFlatAssetUrl: '/images/garments/blazer-nam-flat-3x4.webp',
        tryonFlatAspectRatio: '3:4',
        model3dUrl: initialGlb,
      },
      secretHeaders,
    );
    expect(createdRes.data?.model3dUrl).toBe(initialGlb);
    const createdId = createdRes.data!.id;
    const createdSlug = createdRes.data!.slug;

    // Publish and verify product detail, product list, and brand-lines responses
    const publishedRes = await catalogController.publishAdminProduct(createdId, secretHeaders);
    expect(publishedRes.data?.model3dUrl).toBe(initialGlb);

    const detailRes = await catalogController.getStorefrontProduct(createdSlug, {});
    expect(detailRes.data?.model3dUrl).toBe(initialGlb);

    const listRes = await catalogController.listStorefrontProducts({ q: 'Cổ Đổ 3D' }, {});
    const listed = listRes.data?.items.find((p) => p.id === createdId);
    expect(listed?.model3dUrl).toBe(initialGlb);

    const lineDetailRes = await brandLinesController.getStorefrontBrandLineDetail(
      'tryvibe-couture-3d',
      'dong-da-hoi-3d',
      {},
    );
    expect(
      lineDetailRes.data?.products?.find((p) => p.id === createdId)?.model3dUrl,
    ).toBe(initialGlb);

    const readinessRes = await brandLinesController.getProductLineReadinessBase(
      lineId,
      secretHeaders,
    );
    expect(
      readinessRes.data?.products.find((p) => p.productId === createdId)?.model3dUrl,
    ).toBe(initialGlb);

    // Update model3dUrl to CDN .glb, then clear to null
    const updatedGlb = 'https://cdn.tryvibe.vn/models3d/glb-02/dam-satin-v2.glb';
    const updRes = await catalogController.updateAdminProduct(
      createdId,
      { model3dUrl: updatedGlb },
      secretHeaders,
    );
    expect(updRes.data?.model3dUrl).toBe(updatedGlb);

    const clearedRes = await catalogController.updateAdminProduct(
      createdId,
      { model3dUrl: null },
      secretHeaders,
    );
    expect(clearedRes.data?.model3dUrl).toBeNull();
  });

  it('SEC-XSVC-05 & Public Draft/Archived Guard: storefront product & model-styling endpoints never leak DRAFT/ARCHIVED/inactive records even when BFF forwards x-internal-secret, while admin endpoints preserve full matrix visibility', async () => {
    const secretHeaders = { 'x-internal-secret': TEST_INTERNAL_SECRET };

    const lookbooksOk = await catalogController.listProductLookbooks(prodId, secretHeaders);
    expect(lookbooksOk.success).toBe(true);

    const draftProdRes = await catalogController.createAdminProduct(
      {
        categoryId: catId,
        name: 'Áo Sơ Mi Bản Nháp Bí Mật 2027',
        description: 'Sản phẩm chưa phát hành',
        fabricComposition: '100% Cotton',
      },
      secretHeaders,
    );
    const draftProductId = draftProdRes.data!.id;

    const toArchiveRes = await catalogController.createAdminProduct(
      {
        categoryId: catId,
        name: 'Áo Khoác Đã Thu Hồi Lưu Trữ',
        description: 'Sản phẩm đã lưu trữ',
        fabricComposition: '100% Nylon',
      },
      secretHeaders,
    );
    const archivedProductId = toArchiveRes.data!.id;
    await catalogController.publishAdminProduct(archivedProductId, secretHeaders);
    await catalogController.archiveAdminProductPost(archivedProductId, secretHeaders);

    // Public Storefront endpoint ignores ?status=DRAFT and ?includeArchived=true both without and WITH x-internal-secret (BFF proxy)
    for (const hdrs of [{}, secretHeaders]) {
      const leakDraftAttempt = await catalogController.listStorefrontProducts(
        { status: 'DRAFT', includeArchived: 'true', pageSize: '100' },
        hdrs,
      );
      const ids = leakDraftAttempt.data!.items.map((p) => p.id);
      expect(ids).not.toContain(draftProductId);
      expect(ids).not.toContain(archivedProductId);
    }

    // Admin Catalog Matrix endpoint (/v1/catalog/admin/products) continues to return DRAFT & ARCHIVED properly
    const adminDraftList = await catalogController.listAdminProducts(
      { status: 'DRAFT', pageSize: '100' },
      secretHeaders,
    );
    expect(adminDraftList.data!.items.map((p) => p.id)).toContain(draftProductId);

    const adminWithArchived = await catalogController.listAdminProducts(
      { includeArchived: 'true', pageSize: '100' },
      secretHeaders,
    );
    expect(adminWithArchived.data!.items.map((p) => p.id)).toContain(archivedProductId);

    // Model-styling public endpoints never leak inactive models or DRAFT presets
    const activeModelRes = await modelStylingController.createAdminModel(
      {
        code: 'ACTIVE_TEST_MODEL_01',
        displayNameVi: 'Người Mẫu Đang Hoạt Động',
        gender: 'MALE',
        heightCm: 178,
        weightKg: 70,
        statsLabelVi: '178cm · 70kg',
        baseFrontImageUrl: '/studio-looks/model-male-base.webp',
        isActive: true,
        isDefault: true,
        sortOrder: 1,
      },
      secretHeaders,
    );
    const activeModelId = activeModelRes.data!.studioModel.id;

    const inactiveModelRes = await modelStylingController.createAdminModel(
      {
        code: 'INACTIVE_TEST_MODEL_01',
        displayNameVi: 'Người Mẫu Tạm Ẩn',
        gender: 'MALE',
        heightCm: 176,
        weightKg: 68,
        statsLabelVi: '176cm · 68kg',
        baseFrontImageUrl: '/studio-looks/model-male-base.webp',
        isActive: false,
        isDefault: false,
        sortOrder: 99,
      },
      secretHeaders,
    );
    const inactiveModelId = inactiveModelRes.data!.studioModel.id;

    const activeModelsList = await modelStylingController.getModels(
      { includeInactive: 'true' },
      secretHeaders,
    );
    expect(activeModelsList.data!.studioModels.map((m) => m.id)).toContain(activeModelId);
    expect(activeModelsList.data!.studioModels.map((m) => m.id)).not.toContain(
      inactiveModelId,
    );

    const draftPresetRes = await modelStylingController.createAdminPreset(
      {
        slug: 'bo-phoi-nhap-bi-mat-2027',
        code: 'PRESET_DRAFT_SECRET_2027',
        titleVi: 'Bộ Phối Nháp Chưa Công Bố',
        occasion: 'CONG_SO',
        studioModelId: activeModelId,
        heroImageUrl: '/studio-looks/preset-cong-so-ceo.webp',
        slots: { topProductId: draftProductId },
        status: 'DRAFT',
      },
      secretHeaders,
    );
    const draftPresetId = draftPresetRes.data!.preset.id;

    for (const st of ['DRAFT', 'ALL']) {
      const publicPresets = await modelStylingController.getPresets(
        { status: st },
        secretHeaders,
      );
      expect(publicPresets.data!.presets.map((p) => p.id)).not.toContain(draftPresetId);
    }

    await expect(
      modelStylingController.resolveSlots(
        {
          action: 'APPLY_PRESET',
          activeStudioModelId: activeModelId,
          currentSlots: {},
          presetId: draftPresetId,
        },
        secretHeaders,
      ),
    ).rejects.toThrow();

    await expect(
      modelStylingController.resolveSlots(
        {
          action: 'SELECT_GARMENT',
          activeStudioModelId: activeModelId,
          currentSlots: {},
          targetSlot: 'TOP',
          targetProductId: draftProductId,
        },
        secretHeaders,
      ),
    ).rejects.toThrow();
  });

  it('Phase D GAP-02: SKU get/patch, variant create, media attach/processed (assetId lookup), and styling-meta patch all return direct productId & productSlug without page-1 list scanning', async () => {
    const secretHeaders = { 'x-internal-secret': TEST_INTERNAL_SECRET };

    // Enforce internal secret on GET /v1/catalog/admin/skus/:id
    await expect(catalogController.getAdminSku(skuId, {})).rejects.toThrow(ForbiddenException);

    const getSkuRes = await catalogController.getAdminSku(skuId, secretHeaders);
    expect(getSkuRes.success).toBe(true);
    expect(getSkuRes.data?.productId).toBe(prodId);
    expect(getSkuRes.data?.productSlug).toBe('ao-so-mi-sec-test');

    const patchSkuRes = await catalogController.updateAdminSku(
      skuId,
      { basePriceVnd: 1_950_000, salePriceVnd: 1_750_000, status: 'INACTIVE' },
      secretHeaders,
    );
    expect(patchSkuRes.success).toBe(true);
    expect(patchSkuRes.data?.productId).toBe(prodId);
    expect(patchSkuRes.data?.productSlug).toBe('ao-so-mi-sec-test');
    expect((patchSkuRes.data?.beforeSku as { id?: string } | undefined)?.id).toBe(skuId);
    expect(patchSkuRes.data?.salePriceVnd).toBe(1_750_000);
    expect(patchSkuRes.data?.isActive).toBe(false);
    expect(patchSkuRes.data?.status).toBe('INACTIVE');

    const restoreSkuRes = await catalogController.updateAdminSku(
      skuId,
      { status: 'ACTIVE', inStock: true },
      secretHeaders,
    );
    expect(restoreSkuRes.data?.isActive).toBe(true);
    expect(restoreSkuRes.data?.status).toBe('ACTIVE');

    const addVarRes = await catalogController.addAdminProductVariant(
      prodId,
      {
        colorName: 'Đen Tuyền',
        colorHex: '#111111',
        sizeCode: 'L',
        skuCode: 'TV-SEC-01-BLACK-L',
        basePriceVnd: 1_950_000,
      },
      secretHeaders,
    );
    expect(addVarRes.success).toBe(true);
    expect(addVarRes.data?.productId).toBe(prodId);
    expect(addVarRes.data?.productSlug).toBe('ao-so-mi-sec-test');

    const rackAssetId = `asset-rack-${crypto.randomUUID().slice(0, 8)}`;
    const attachMediaRes = await catalogController.attachAdminProductMedia(
      prodId,
      {
        variantId: addVarRes.data!.variant.id,
        slot: 'RACK_FRONT',
        assetId: rackAssetId,
        url: '/storage/atelier-public/rack/sec-black-front.webp',
      },
      secretHeaders,
    );
    expect(attachMediaRes.success).toBe(true);
    expect(attachMediaRes.data?.productId).toBe(prodId);
    expect(attachMediaRes.data?.productSlug).toBe('ao-so-mi-sec-test');

    // Media-processed hook resolves variantId + productId + productSlug directly from assetId alone (O(1) SQL, even for product #101+)
    const mediaHookRes = await catalogController.mediaProcessed(
      {
        assetId: rackAssetId,
        spatialMetadata: { hangerOffsetY: 14, scaleFactor: 0.96 },
      },
      secretHeaders,
    );
    expect(mediaHookRes.success).toBe(true);
    expect(mediaHookRes.data?.updated).toBe(true);
    expect(mediaHookRes.data?.productId).toBe(prodId);
    expect(mediaHookRes.data?.productSlug).toBe('ao-so-mi-sec-test');
    expect(mediaHookRes.data?.variantId).toBe(addVarRes.data!.variant.id);

    const stylingMetaRes = await modelStylingController.updateProductStylingMeta(
      prodId,
      { outfitSlot: 'TOP', genderAffinity: 'UNISEX' },
      secretHeaders,
    );
    expect(stylingMetaRes.success).toBe(true);
    expect(stylingMetaRes.data?.productId).toBe(prodId);
    expect(stylingMetaRes.data?.productSlug).toBe('ao-so-mi-sec-test');
    expect(stylingMetaRes.data?.product.productSlug).toBe('ao-so-mi-sec-test');

    // Operational Upgrade Phase 1: Quick-Create SPU preserves user-entered prices, policy, packQty/volumeMl, and primary media (never overwrites with 1,950,000 / 650,000)
    const quickCreated = await catalogController.createAdminProduct(
      {
        categoryId: catId,
        name: 'Áo Polo Nam Coolmax 289K',
        basePriceVnd: 289_000,
        salePriceVnd: 249_000,
        costPriceVnd: 120_000,
        packQty: 2,
        warrantyPolicy: 'WARRANTY_365D',
        warrantyDays: 365,
        exchangePolicy: 'EXCHANGE_14D_FULL',
        lookbookMainUrl: '/storage/atelier-public/products/polo-289k-main.webp',
        rackFrontUrl: '/storage/atelier-public/products/polo-289k-rack.webp',
        tryonFlatAssetUrl: '/storage/atelier-public/products/polo-289k-flat.webp',
      },
      secretHeaders,
    );
    const createdSpu = quickCreated.data!;
    expect(createdSpu.minPriceVnd).toBe(249_000);
    expect(createdSpu.packQty).toBe(2);
    expect(createdSpu.warrantyPolicy).toBe('WARRANTY_365D');
    expect(createdSpu.warrantyDays).toBe(365);
    expect(createdSpu.ogImageUrl).toBe('/storage/atelier-public/products/polo-289k-main.webp');
    expect(createdSpu.variants[0]?.lookbookMainUrl).toBe(
      '/storage/atelier-public/products/polo-289k-main.webp',
    );
    expect(createdSpu.variants[0]?.skus.every((s) => s.basePriceVnd === 289_000)).toBe(true);
    expect(createdSpu.variants[0]?.skus.every((s) => s.salePriceVnd === 249_000)).toBe(true);
    expect(createdSpu.variants[0]?.skus.every((s) => s.costPriceVnd === 120_000)).toBe(true);

    const quickUpdated = await catalogController.updateAdminProduct(
      createdSpu.id,
      {
        basePriceVnd: 319_000,
        salePriceVnd: null,
        costPriceVnd: 135_000,
        packQty: 3,
        volumeMl: 100,
      },
      secretHeaders,
    );
    expect(quickUpdated.data?.minPriceVnd).toBe(319_000);
    expect(quickUpdated.data?.packQty).toBe(3);
    expect(quickUpdated.data?.volumeMl).toBe(100);
    expect(quickUpdated.data?.variants[0]?.skus.every((s) => s.basePriceVnd === 319_000)).toBe(true);
  });
});
