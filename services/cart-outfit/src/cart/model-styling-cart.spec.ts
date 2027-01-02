import 'reflect-metadata';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { APP_FILTER } from '@nestjs/core';
import { Module } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AddOutfitBundleResponseDtoSchema,
  computeModelComboHash,
  CustomerSavedOutfitDtoSchema,
  ModelGender,
  OutfitOccasion,
  OutfitSlot,
} from '@atelier/contracts';
import {
  createIsolatedPgClient,
  type AtelierDbClient,
} from '@atelier/db-client';
import { CartRedisService } from '../cache/cart-redis.service';
import { UpstreamClientService } from '../clients/upstream.client';
import { ApiExceptionFilter } from '../common/cart-api.exception';
import {
  CART_CONFIG_TOKEN,
  FREE_SHIP_THRESHOLD_VND,
  SERVICE_NAME,
  type CartOutfitConfig,
} from '../config/env';
import { CartDbService } from '../db/cart-db.service';
import { CartOutfitService } from './cart-outfit.service';
import { CartController } from './cart.controller';
import { ModelStylingCartController } from './model-styling-cart.controller';
import { ModelStylingCartService } from './model-styling-cart.service';
import { OutfitsController } from './outfits.controller';

function createTestConfig(): CartOutfitConfig {
  return {
    serviceName: SERVICE_NAME,
    boundedContext: 'cart-outfit',
    port: 0,
    nodeEnv: 'test',
    cartRedisTtlSeconds: 2_592_000,
    freeShipThresholdVnd: FREE_SHIP_THRESHOLD_VND,
    internalServiceSecret: 'test-cart-internal-secret-2026',
    corsAllowedOrigins: ['http://localhost:3000'],
    database: {
      envVar: 'CART_DATABASE_URL',
      url: 'postgresql://svc_cart:test@127.0.0.1:5432/cart_model_styling_test',
      configured: false,
      targetDatabase: 'cart_model_styling_test',
      host: '127.0.0.1',
      port: 5432,
    },
    infra: {
      redisUrl: 'redis://127.0.0.1:6379',
      redisConfigured: false,
      rabbitmqConfigured: false,
    },
    upstreams: {
      catalogServiceUrl: 'http://127.0.0.1:4002',
      inventoryServiceUrl: 'http://127.0.0.1:4004',
      paymentPromoServiceUrl: 'http://127.0.0.1:4007',
    },
  };
}

interface Envelope<T> {
  success: boolean;
  data: T;
  error: { code: string; message: string } | null;
  code?: string;
}

describe('Chặng 1.3 — Cart & Model Styling Saved Outfits + Outfit Bundle (Real PGlite + NestJS HTTP)', () => {
  let dbClient: AtelierDbClient;
  let tempRoot: string;
  let app: NestExpressApplication;
  let baseUrl: string;
  let schemaSql: string;
  let redisSetSpy: ReturnType<typeof vi.fn>;
  let fetchSkusSpy: ReturnType<typeof vi.fn>;
  let fetchAvailSpy: ReturnType<typeof vi.fn>;

  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();
  const studioModelFemaleId = crypto.randomUUID();
  const studioModelMaleId = crypto.randomUUID();
  const sourcePresetId = crypto.randomUUID();

  const topProductId = crypto.randomUUID();
  const topVariantId = crypto.randomUUID();
  const topSkuId = crypto.randomUUID();

  const bottomProductId = crypto.randomUUID();
  const bottomVariantId = crypto.randomUUID();
  const bottomSkuId = crypto.randomUUID();

  const accessoryProductId = crypto.randomUUID();
  const accessorySkuId = crypto.randomUUID();

  const replacementAccessoryProductId = crypto.randomUUID();
  const replacementAccessorySkuId = crypto.randomUUID();

  beforeAll(async () => {
    const tmpBase =
      process.env.TEMP ??
      path.resolve(process.cwd(), '../../.project-data/tmp');
    fs.mkdirSync(tmpBase, { recursive: true });
    tempRoot = fs.mkdtempSync(path.join(tmpBase, 'cart-outfit-pglite-'));

    dbClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://svc_cart:test@127.0.0.1:5432/cart_model_styling_test',
      dbName: 'cart_model_styling_test',
      dataDirRoot: tempRoot,
      forcePglite: true,
    });

    schemaSql = fs.readFileSync(
      path.resolve(__dirname, '../db/schema.sql'),
      'utf8',
    );
    await dbClient.exec(schemaSql);

    const testConfig = createTestConfig();
    const fakeDbService = {
      query: dbClient.query.bind(dbClient),
      exec: dbClient.exec.bind(dbClient),
      transaction: dbClient.transaction.bind(dbClient),
      getMode: () => dbClient.mode,
    } as unknown as CartDbService;

    redisSetSpy = vi.fn().mockResolvedValue(undefined);
    const fakeRedisService = {
      getJson: vi.fn().mockResolvedValue(null),
      setJson: redisSetSpy,
      del: vi.fn().mockResolvedValue(undefined),
      checkHealth: vi
        .fn()
        .mockResolvedValue({ ok: false, latencyMs: 0, detail: 'test stub' }),
    } as unknown as CartRedisService;

    fetchSkusSpy = vi
      .fn()
      .mockResolvedValue({ reachable: false, map: new Map() });
    fetchAvailSpy = vi
      .fn()
      .mockResolvedValue({ reachable: false, map: new Map() });
    const fakeUpstreamService = {
      fetchSkusSnapshot: fetchSkusSpy,
      fetchBatchAvailability: fetchAvailSpy,
      resolvePackagingOption: vi.fn().mockResolvedValue(null),
    } as unknown as UpstreamClientService;

    @Module({
      controllers: [CartController, OutfitsController, ModelStylingCartController],
      providers: [
        { provide: CART_CONFIG_TOKEN, useValue: testConfig },
        { provide: APP_FILTER, useClass: ApiExceptionFilter },
        { provide: CartDbService, useValue: fakeDbService },
        { provide: CartRedisService, useValue: fakeRedisService },
        { provide: UpstreamClientService, useValue: fakeUpstreamService },
        CartOutfitService,
        ModelStylingCartService,
      ],
    })
    class TestModelStylingCartModule {}

    app = await NestFactory.create<NestExpressApplication>(
      TestModelStylingCartModule,
      { logger: false },
    );
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address();
    if (!address || typeof address === 'string') {
      throw new Error('Failed to bind ephemeral test HTTP server');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
    if (dbClient) {
      await dbClient.close();
    }
    if (tempRoot && fs.existsSync(tempRoot)) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  async function requestJson<T>(
    method: string,
    pathname: string,
    options?: {
      body?: unknown;
      headers?: Record<string, string>;
      omitInternalSecret?: boolean;
    },
  ): Promise<{ status: number; json: Envelope<T> }> {
    const defaultAuth: Record<string, string> = options?.omitInternalSecret
      ? {}
      : { 'x-internal-secret': 'test-cart-internal-secret-2026' };
    const res = await fetch(`${baseUrl}${pathname}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...defaultAuth,
        ...(options?.headers ?? {}),
      },
      ...(options?.body !== undefined
        ? { body: JSON.stringify(options.body) }
        : {}),
    });
    const json = (await res.json()) as Envelope<T>;
    return { status: res.status, json };
  }

  // ==========================================================================
  // DoD 3: Idempotent DDL Migration (2 consecutive executions -> 0 SQL errors)
  // ==========================================================================
  it('executes cart_db schema.sql twice consecutively with 0 SQL errors and creates all tables & indexes', async () => {
    await expect(dbClient.exec(schemaSql)).resolves.toBeUndefined();
    await expect(dbClient.exec(schemaSql)).resolves.toBeUndefined();

    const tablesRes = await dbClient.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public'`,
    );
    const tableNames = tablesRes.rows.map((r) => r.tablename);

    expect(tableNames).toContain('carts');
    expect(tableNames).toContain('cart_items');
    expect(tableNames).toContain('saved_outfits');
    expect(tableNames).toContain('customer_saved_outfits');

    const idxRes = await dbClient.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'customer_saved_outfits'`,
    );
    const indexNames = idxRes.rows.map((r) => r.indexname);
    expect(indexNames).toContain('idx_customer_saved_outfits_user_updated');
    expect(indexNames).toContain('idx_customer_saved_outfits_combo_hash');

    // Verify CHECK constraint on model_gender enforces ('FEMALE', 'MALE')
    await expect(
      dbClient.query(
        `
        INSERT INTO customer_saved_outfits (
          id, user_id, title_vi, studio_model_id, model_gender, combo_hash, slots_jsonb
        ) VALUES ($1, $2, 'Test Invalid Gender', $3, 'UNKNOWN', $4, '{}'::jsonb)
        `,
        [
          crypto.randomUUID(),
          userA,
          studioModelFemaleId,
          '0'.repeat(64),
        ],
      ),
    ).rejects.toThrow();
  });

  // ==========================================================================
  // CRUD customer_saved_outfits + Strict Anti-IDOR
  // ==========================================================================
  it('validates userId, persists customer_saved_outfits, lists scoped by userId, and blocks cross-user IDOR delete with 403', async () => {
    // Missing / malformed userId -> 400
    const badList1 = await requestJson('GET', '/internal/saved-outfits');
    expect(badList1.status).toBe(400);

    const badList2 = await requestJson(
      'GET',
      '/internal/saved-outfits?userId=not-a-uuid',
    );
    expect(badList2.status).toBe(400);

    // Wrong x-internal-secret -> 403
    const badSecret = await requestJson(
      'GET',
      `/internal/saved-outfits?userId=${userA}`,
      { headers: { 'x-internal-secret': 'wrong-secret' } },
    );
    expect(badSecret.status).toBe(403);

    // Create saved outfit #1 for userA (CreateSavedOutfitRequestDto shape)
    const expectedHash1 = computeModelComboHash({
      studioModelId: studioModelFemaleId,
      topProductId,
      bottomProductId,
    });

    const create1 = await requestJson<{ outfit: Record<string, unknown> }>(
      'POST',
      '/internal/saved-outfits',
      {
        body: {
          userId: userA,
          titleVi: 'Set Công Sở Nam The CEO',
          occasion: OutfitOccasion.CONG_SO,
          sourcePresetId,
          studioModelId: studioModelFemaleId,
          modelGender: ModelGender.FEMALE,
          isGenderPinned: true,
          comboHash: expectedHash1,
          previewImageUrl: '/studio-looks/preset-cong-so-female.jpg',
          slots: {
            topProductId,
            bottomProductId,
            accessoryProductId,
            items: [
              {
                slot: OutfitSlot.TOP,
                productId: topProductId,
                skuId: topSkuId,
                sizeCode: 'M',
                colorName: 'Trắng Ngà',
                selectedForPurchase: true,
              },
              {
                slot: OutfitSlot.BOTTOM,
                productId: bottomProductId,
                skuId: bottomSkuId,
                sizeCode: 'M',
                colorName: 'Đen Tuyền',
                selectedForPurchase: true,
              },
            ],
          },
        },
      },
    );

    expect(create1.status).toBe(201);
    const outfit1 = create1.json.data.outfit;
    expect(CustomerSavedOutfitDtoSchema.safeParse(outfit1).success).toBe(true);
    expect(outfit1.userId).toBe(userA);
    expect(outfit1.sourcePresetId).toBe(sourcePresetId);
    expect(outfit1.modelGender).toBe(ModelGender.FEMALE);
    expect(outfit1.isGenderPinned).toBe(true);
    expect(outfit1.comboHash).toBe(expectedHash1);

    // Create saved outfit #2 for userA (array slots input + auto-computed comboHash excluding ACCESSORY)
    const expectedHash2 = computeModelComboHash({
      studioModelId: studioModelMaleId,
      topProductId,
    });

    const create2 = await requestJson<{ outfit: Record<string, unknown> }>(
      'POST',
      '/internal/saved-outfits',
      {
        body: {
          userId: userA,
          titleVi: 'Set Dạo Phố Nam Tối Giản',
          studioModelId: studioModelMaleId,
          modelGender: ModelGender.MALE,
          slots: [
            {
              slot: OutfitSlot.TOP,
              productId: topProductId,
              skuId: topSkuId,
              sizeCode: 'L',
              colorName: 'Be Cát',
              selectedForPurchase: true,
            },
            {
              slot: OutfitSlot.ACCESSORY,
              productId: accessoryProductId,
              skuId: accessorySkuId,
              sizeCode: 'ONE',
              colorName: 'Nâu Da',
              selectedForPurchase: false,
            },
          ],
        },
      },
    );

    expect(create2.status).toBe(201);
    const outfit2 = create2.json.data.outfit;
    expect(CustomerSavedOutfitDtoSchema.safeParse(outfit2).success).toBe(true);
    expect(outfit2.comboHash).toBe(expectedHash2);
    expect(outfit2.modelGender).toBe(ModelGender.MALE);

    // Create saved outfit for userB to verify isolation
    const createUserB = await requestJson<{ outfit: Record<string, unknown> }>(
      'POST',
      '/internal/saved-outfits',
      {
        body: {
          userId: userB,
          titleVi: 'Set Tiệc Tối Của User B',
          studioModelId: studioModelFemaleId,
          modelGender: ModelGender.FEMALE,
          slots: { topProductId },
        },
      },
    );
    expect(createUserB.status).toBe(201);

    // List userA's saved outfits -> only userA's 2 rows, ordered updated_at DESC
    const listA = await requestJson<{ items: Array<Record<string, unknown>> }>(
      'GET',
      `/internal/saved-outfits?userId=${userA}`,
    );
    expect(listA.status).toBe(200);
    expect(listA.json.data.items).toHaveLength(2);
    expect(listA.json.data.items.every((item) => item.userId === userA)).toBe(true);

    const outfit1Id = String(outfit1.id);

    // Anti-IDOR: userB tries to delete userA's saved outfit -> 403 Forbidden
    const idorDelete = await requestJson(
      'DELETE',
      `/internal/saved-outfits/${outfit1Id}?userId=${userB}`,
    );
    expect(idorDelete.status).toBe(403);

    // Verify record was NOT deleted
    const stillExists = await dbClient.query<{ id: string }>(
      'SELECT id FROM customer_saved_outfits WHERE id = $1',
      [outfit1Id],
    );
    expect(stillExists.rows).toHaveLength(1);

    // Non-existent ID -> 404 Not Found
    const notFoundDelete = await requestJson(
      'DELETE',
      `/internal/saved-outfits/${crypto.randomUUID()}?userId=${userA}`,
    );
    expect(notFoundDelete.status).toBe(404);

    // Owner userA deletes successfully -> 200 { deleted: true, id }
    const ownerDelete = await requestJson<{ deleted: boolean; id: string }>(
      'DELETE',
      `/internal/saved-outfits/${outfit1Id}?userId=${userA}`,
    );
    expect(ownerDelete.status).toBe(200);
    expect(ownerDelete.json.data).toEqual({ deleted: true, id: outfit1Id });

    // Confirm userA now has 1 saved outfit left
    const listAAfter = await requestJson<{ items: Array<Record<string, unknown>> }>(
      'GET',
      `/internal/saved-outfits?userId=${userA}`,
    );
    expect(listAAfter.status).toBe(200);
    expect(listAAfter.json.data.items).toHaveLength(1);
    expect(listAAfter.json.data.items[0].id).toBe(outfit2.id);
  });

  // ==========================================================================
  // DoD 4: POST /internal/cart/outfit-bundle (Partial Stock + Qty Accumulation)
  // ==========================================================================
  it('adds in-stock items atomically, accumulates qty on repeat calls, preserves skippedUnavailableItems suggestions, and handles empty items safely', async () => {
    const comboHash = computeModelComboHash({
      studioModelId: studioModelFemaleId,
      topProductId,
      bottomProductId,
    });

    const skippedAccessory = {
      slot: OutfitSlot.ACCESSORY,
      productId: accessoryProductId,
      skuId: accessorySkuId,
      productName: 'Ví Da Nam RFID Đen',
      sizeCode: 'ONE',
      requestedQty: 1,
      availableQty: 0,
      reasonCode: 'OUT_OF_STOCK' as const,
      reasonVi: 'Phụ kiện tạm hết hàng — gợi ý thay thế cùng phong cách.',
      suggestions: [
        {
          slot: OutfitSlot.ACCESSORY,
          productId: replacementAccessoryProductId,
          slug: 'vi-cam-tay-da-be-ivory',
          title: 'Ví Cầm Tay Da Bê Ivory',
          skuId: replacementAccessorySkuId,
          sizeCode: 'ONE',
          priceVnd: 1_250_000,
          imageUrl: '/studio-looks/clutch-ivory.png',
          availableQty: 6,
        },
      ],
    };

    const bundlePayload = {
      userId: userA,
      studioModelId: studioModelFemaleId,
      comboHash,
      items: [
        {
          productId: topProductId,
          skuId: topSkuId,
          variantId: topVariantId,
          sizeCode: 'M',
          colorName: 'Trắng Ngà',
          slot: OutfitSlot.TOP,
          qty: 1,
          unitPriceVnd: 1_850_000,
          titleSnapshot: 'Áo Sơ Mi Oxford Nam The CEO',
          imageUrl: '/studio-looks/top-silk.jpg',
        },
        {
          productId: bottomProductId,
          skuId: bottomSkuId,
          variantId: bottomVariantId,
          sizeCode: 'M',
          colorName: 'Đen Tuyền',
          slot: OutfitSlot.BOTTOM,
          qty: 1,
          unitPriceVnd: 1_590_000,
          titleSnapshot: 'Quần Tây Ống Suông Xếp Ly',
          imageUrl: '/studio-looks/bottom-trouser.jpg',
        },
      ],
      skippedUnavailableItems: [skippedAccessory],
    };

    // Call 1: Adds 2 in-stock items + preserves 1 skipped accessory with replacement suggestions
    const firstCall = await requestJson<{
      bundleGroupId: string | null;
      addedItems: Array<{
        slot: string;
        skuId: string;
        qty: number;
        unitPriceVnd: number;
        lineTotalVnd: number;
      }>;
      skippedUnavailableItems: Array<{
        skuId: string;
        reasonCode: string;
        suggestions: Array<{ productId: string; skuId: string }>;
      }>;
      cartSummary: {
        cartId: string;
        cartKey: string;
        totalItemCount: number;
        totalQuantity: number;
        totalQty: number;
        subtotalVnd: number;
        comboDiscountPct: number;
        comboDiscountVnd: number;
        totalVnd: number;
      };
    }>('POST', '/internal/cart/outfit-bundle', { body: bundlePayload });

    expect(firstCall.status).toBe(200);
    const data1 = firstCall.json.data;
    expect(AddOutfitBundleResponseDtoSchema.safeParse(data1).success).toBe(true);
    expect(data1.addedItems).toHaveLength(2);
    expect(data1.skippedUnavailableItems).toHaveLength(1);
    expect(data1.skippedUnavailableItems[0].skuId).toBe(accessorySkuId);
    expect(data1.skippedUnavailableItems[0].reasonCode).toBe('OUT_OF_STOCK');
    expect(data1.skippedUnavailableItems[0].suggestions).toHaveLength(1);
    expect(data1.skippedUnavailableItems[0].suggestions[0].skuId).toBe(
      replacementAccessorySkuId,
    );

    // Subtotal = 1,850,000 + 1,590,000 = 3,440,000; 2 distinct slots -> 5% combo discount (172,000)
    expect(data1.cartSummary.cartKey).toBe(`cart:user:${userA}`);
    expect(data1.cartSummary.totalItemCount).toBe(2);
    expect(data1.cartSummary.totalQuantity).toBe(2);
    expect(data1.cartSummary.totalQty).toBe(2);
    expect(data1.cartSummary.subtotalVnd).toBe(3_440_000);
    expect(data1.cartSummary.comboDiscountPct).toBe(5);
    expect(data1.cartSummary.comboDiscountVnd).toBe(172_000);
    expect(data1.cartSummary.totalVnd).toBe(3_268_000);

    // Call 2: Repeat call accumulates qty (1 -> 2 each) without creating duplicate rows
    const secondCall = await requestJson<typeof data1>(
      'POST',
      '/internal/cart/outfit-bundle',
      { body: bundlePayload },
    );

    expect(secondCall.status).toBe(200);
    const data2 = secondCall.json.data;
    expect(AddOutfitBundleResponseDtoSchema.safeParse(data2).success).toBe(true);
    expect(data2.addedItems).toHaveLength(2);
    expect(data2.skippedUnavailableItems).toHaveLength(1);
    expect(data2.cartSummary.cartId).toBe(data1.cartSummary.cartId);
    expect(data2.cartSummary.totalItemCount).toBe(2);
    expect(data2.cartSummary.totalQuantity).toBe(4);
    expect(data2.cartSummary.totalQty).toBe(4);
    expect(data2.cartSummary.subtotalVnd).toBe(6_880_000);
    expect(data2.cartSummary.comboDiscountPct).toBe(5);
    expect(data2.cartSummary.comboDiscountVnd).toBe(344_000);
    expect(data2.cartSummary.totalVnd).toBe(6_536_000);

    // Verify exact DB state in cart_items
    const persistedRows = await dbClient.query<{ sku_id: string; qty: number }>(
      `SELECT sku_id, qty FROM cart_items WHERE cart_id = $1 ORDER BY created_at ASC`,
      [data1.cartSummary.cartId],
    );
    expect(persistedRows.rows).toHaveLength(2);
    expect(persistedRows.rows.map((r) => Number(r.qty))).toEqual([2, 2]);
    expect(redisSetSpy).toHaveBeenCalled();

    // Call 3: All items out-of-stock at BFF -> items: [] MUST succeed (200) and preserve skippedUnavailableItems
    const emptyItemsCall = await requestJson<typeof data1>(
      'POST',
      '/internal/cart/outfit-bundle',
      {
        body: {
          userId: userB,
          items: [],
          skippedUnavailableItems: [skippedAccessory],
        },
      },
    );

    expect(emptyItemsCall.status).toBe(200);
    const data3 = emptyItemsCall.json.data;
    expect(AddOutfitBundleResponseDtoSchema.safeParse(data3).success).toBe(true);
    expect(data3.bundleGroupId).toBeNull();
    expect(data3.addedItems).toHaveLength(0);
    expect(data3.skippedUnavailableItems).toHaveLength(1);
    expect(data3.cartSummary.totalItemCount).toBe(0);
    expect(data3.cartSummary.totalQuantity).toBe(0);
    expect(data3.cartSummary.subtotalVnd).toBe(0);
    expect(data3.cartSummary.totalVnd).toBe(0);
  });

  // ==========================================================================
  // Fix #8: Unconditional x-internal-secret enforcement (no fail-open, blocks x-user-id spoofing)
  // ==========================================================================
  it('blocks unauthenticated x-user-id spoofing and missing/wrong x-internal-secret across Cart, private Outfits, and ModelStyling routes even outside production', async () => {
    const spoofHeaders = { 'x-user-id': userA };
    const wrongSecretHeaders = {
      'x-user-id': userA,
      'x-internal-secret': 'wrong-secret',
    };
    const fakeItemId = crypto.randomUUID();

    // All 6 CartController routes + private OutfitsController routes + ModelStylingCartController routes MUST fail closed (403) in non-prod (test) mode
    const protectedRequests: Array<[string, string, unknown?]> = [
      ['GET', '/v1/cart'],
      ['POST', '/v1/cart/items', { skuId: topSkuId, qty: 1 }],
      ['POST', '/v1/cart/outfit-bundle', { items: [] }],
      ['PATCH', `/v1/cart/items/${fakeItemId}`, { qty: 2 }],
      ['DELETE', `/v1/cart/items/${fakeItemId}`],
      ['PUT', '/v1/cart/packaging', { packagingOptionId: null }],
      ['POST', '/v1/outfits', { title: 'Spoofed Outfit', slots: [] }],
      ['GET', '/v1/outfits/me'],
      ['GET', `/internal/saved-outfits?userId=${userA}`],
      ['POST', '/internal/saved-outfits', { userId: userA }],
      ['DELETE', `/internal/saved-outfits/${fakeItemId}?userId=${userA}`],
      ['POST', '/internal/cart/outfit-bundle', { userId: userA, items: [] }],
    ];

    for (const [method, pathname, body] of protectedRequests) {
      const noSecret = await requestJson(method, pathname, {
        body,
        headers: spoofHeaders,
        omitInternalSecret: true,
      });
      expect(noSecret.status, `${method} ${pathname} without secret`).toBe(403);

      const badSecret = await requestJson(method, pathname, {
        body,
        headers: wrongSecretHeaders,
        omitInternalSecret: true,
      });
      expect(badSecret.status, `${method} ${pathname} with wrong secret`).toBe(403);
    }

    // Valid x-internal-secret succeeds on Cart, private Outfits, and ModelStyling routes
    const validCart = await requestJson('GET', '/v1/cart', { headers: spoofHeaders });
    expect(validCart.status).toBe(200);

    const validOutfits = await requestJson('GET', '/v1/outfits/me', { headers: spoofHeaders });
    expect(validOutfits.status).toBe(200);

    const validSaved = await requestJson('GET', `/internal/saved-outfits?userId=${userA}`);
    expect(validSaved.status).toBe(200);

    // Public share route remains accessible without x-internal-secret (404 not 403)
    const publicShare = await requestJson('GET', '/v1/outfits/share/NONEXISTENT', {
      omitInternalSecret: true,
    });
    expect(publicShare.status).toBe(404);
  });

  it('Phase 2D: GET /v1/outfits/me deduplicates unique SKUs across all saved outfits instead of N+1 sequential upstream calls', async () => {
    const dedicatedUser = crypto.randomUUID();
    for (let i = 0; i < 12; i += 1) {
      await requestJson('POST', '/v1/outfits', {
        headers: { 'x-user-id': dedicatedUser },
        body: {
          title: `Bộ phối lưu #${i + 1}`,
          slots: [
            {
              slot: OutfitSlot.TOP,
              productId: topProductId,
              variantId: topVariantId,
              skuId: topSkuId,
            },
            {
              slot: OutfitSlot.BOTTOM,
              productId: bottomProductId,
              variantId: bottomVariantId,
              skuId: bottomSkuId,
            },
          ],
        },
      });
    }

    fetchSkusSpy.mockClear();
    fetchAvailSpy.mockClear();

    const listRes = await requestJson<Array<{ id: string; slots: unknown[] }>>(
      'GET',
      '/v1/outfits/me',
      { headers: { 'x-user-id': dedicatedUser } },
    );
    expect(listRes.status).toBe(200);
    expect(listRes.json.data).toHaveLength(12);
    // 12 saved outfits sharing 2 unique SKUs -> 1 batched catalog call + 1 batched inventory call (instead of 24 sequential calls)
    expect(fetchSkusSpy).toHaveBeenCalledTimes(1);
    expect(fetchAvailSpy).toHaveBeenCalledTimes(1);
  });
});
